#!/usr/bin/env node
// 改坏验红：把代码故意改坏一处，或者换回旧版，看测试会不会红。全程在副本里做，真源码一个字不动，中途断了也没有要还原的东西（全局坑 G-40）。
// macOS 上测试关在沙箱里跑：只写得了副本、临时目录和缓存，连不出本机，动不了 launchd 和别的应用。防护被故意改坏之后，
// 原来拦在前面的安装、签发会真的往下跑；只把锁文件指到临时目录的测试，就是这样写进了正式环境（全局坑 G-29）。
//
// 用法（在仓库里跑，目录就是测试该在的目录）：
//   node <agent-kit>/tools/mutate.mjs 'node --test tests/a.test.mjs' <<'EOF'
//   [{ "file": "src/a.mjs", "from": "if (x > 0)", "to": "if (x >= 0)" },
//    { "files": ["src/a.mjs", "src/b.mjs"], "rev": "origin/main" }]
//   EOF
//   from / to 改坏一处；files / rev 把这几个文件一起换成那个提交里的样子，拿旧代码跑新测试用
//   --timeout <秒>：每跑一次测试最多等多久，默认 300；到点没跑完按「测出来了」算
//   --no-sandbox：平时跑得过、套上沙箱就红的测试才用，前提是看过它不会装东西、写家目录、动正式服务
//
// 沙箱防的是失手，不防存心绕：测试自己再调一次 sandbox-exec 就跑到外面去了（swift 要用，只能放行），ps 也在外面跑。
//
// 先跑一遍没改过的，不是绿的就停。from 要在文件里正好出现一次，没找到、有好几处都报错，不会拿没改成的当「没测出来」。
// 全部测出来退出码 0；有没测出来的 1；用法不对、没改之前就跑不过的 2。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, readStdin } from '../hooks/lib/common.mjs';

// 沙箱里准写的地方。家目录里只放行缓存：工具链要用，写坏了能重建
const WRITABLE = ['/private/tmp', '/private/var/folders', '/dev', ...['Library/Caches', '.cache', '.npm', '.cargo/registry', '.cargo/git', '.cargo/build', 'go/pkg'].map(d => path.join(os.homedir(), d))];
// ps 带特权位，沙箱里一律起不来；swift 自己还要套一层沙箱，套在里面会失败。两样都不写东西，放到外面跑
const SANDBOX = `(version 1)(allow default)
(deny file-write*)(allow file-write* ${WRITABLE.map(d => `(subpath ${JSON.stringify(d)})`).join(' ')} (regex #"^${os.homedir()}/\\.cargo/\\.(package-cache|global-cache)"))
(deny network-outbound)(allow network-outbound (remote ip "localhost:*") ${['/private/tmp', '/private/var/folders', '/private/var/run'].map(d => `(remote unix-socket (subpath "${d}"))`).join(' ')})
(deny process-exec (literal "/bin/launchctl"))(deny appleevent-send)(deny lsopen)
(allow process-exec (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/sandbox-exec"))`;
// 套得上才套：别的系统没有 sandbox-exec；Codex 的沙箱里再套一层会失败，外面那层已经管着了
const boxed = () => spawnSync('/usr/bin/sandbox-exec', ['-p', SANDBOX, '/usr/bin/true']).status === 0;

// 仓库整个抄一份（macOS 用写时复制，不占空间）；.claude/worktrees 里是别的检出，不抄。
// 目录一次克隆：cp -c 是一个文件一个文件克隆，postpane 1.9 万个文件要半分钟，整个克隆不到 1 秒。克隆不了的（跨磁盘、别的系统）再用 cp
const CLONE = `import ctypes, os, sys
c = ctypes.CDLL(None)
for a, b in zip(sys.argv[1::2], sys.argv[2::2]): c.clonefile(os.fsencode(a), os.fsencode(b), 1)`;
export function copyRepo(root, to) {
  const mac = process.platform === 'darwin';
  const pairs = dir => fs.readdirSync(path.join(root, dir)).map(name => [path.join(root, dir, name), path.join(to, dir, name)]);
  const all = pairs('').filter(([from]) => path.basename(from) !== '.claude');
  if (fs.statSync(path.join(root, '.claude'), { throwIfNoEntry: false })?.isDirectory()) {
    fs.mkdirSync(path.join(to, '.claude'));
    all.push(...pairs('.claude').filter(([from]) => path.basename(from) !== 'worktrees'));
  }
  if (mac) spawnSync('/usr/bin/python3', ['-c', CLONE, ...all.flat()]);
  for (const [from, dest] of all) if (!fs.lstatSync(dest, { throwIfNoEntry: false })) execFileSync('cp', [...(mac ? ['-c'] : []), '-Rp', from, dest]);
}

// 连它起的子进程一起停。只停最外面那个，测试和它开的浏览器就成了没人管的进程，接着跑
function stopTree(pid) {
  if (!pid) return; // 没起来的没有进程号，拿它去配父进程会配上全机的进程
  const rows = spawnSync('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8' }).stdout?.split('\n').map(l => l.trim().split(/\s+/).map(Number)) ?? [];
  const all = [pid];
  for (const p of all) all.push(...rows.filter(([, parent]) => parent === p).map(([id]) => id));
  for (const p of [-pid, ...all]) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {}
  }
}

// 跑一遍测试：{ ok, late, out }。late 是到点没跑完
let running = null;
const OFFLINE = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:https?|all)_proxy$/i.test(k))); // 本机代理通着外网，沙箱里不给
const runTest = (test, cwd, timeout, box) => new Promise(done => {
  const child = spawn(box ? '/usr/bin/sandbox-exec' : '/bin/sh', [...(box ? ['-p', SANDBOX, '/bin/sh'] : []), '-c', test], { cwd, env: box ? OFFLINE : process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  running = child.pid;
  let out = '';
  let late = false;
  for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', d => { out += d; });
  const end = code => {
    clearTimeout(timer);
    stopTree(child.pid); // 测完还留在后台的，也不留
    running = null;
    done({ ok: code === 0 && !late, late, out });
  };
  const timer = setTimeout(() => {
    late = true;
    stopTree(child.pid);
  }, timeout * 1000);
  child.on('error', e => { out += e.message; end(1); });
  child.on('exit', code => {
    const quiet = setTimeout(end, 1000, code); // 后台进程攥着输出不放时，不一直等
    child.on('close', () => { clearTimeout(quiet); end(code); });
  });
});

const BLOCKED = /\bEPERM\b|Operation not permitted|PermissionError|PermissionDenied/;
const tail = out => out.trim().split('\n').slice(-15).join('\n');
const isOne = m => typeof m?.file === 'string' && Boolean(m.from) && typeof m.to === 'string' && m.from !== m.to;
const isOld = m => Array.isArray(m?.files) && m.files.length > 0 && typeof m.rev === 'string' && /^[^-]/.test(m.rev);

// 这一条要把哪些文件改成什么：{ name, write: [[文件, 新内容]] }，改不成的给 error
function plan(m, { copy, at }) {
  const inCopy = f => (path.resolve(at, f).startsWith(`${copy}${path.sep}`) ? path.resolve(at, f) : null);
  if (isOld(m)) {
    const name = `${m.files.join('、')} 换成 ${m.rev} 里的样子`;
    const write = m.files.map(f => [inCopy(f), spawnSync('git', ['show', `${m.rev}:./${path.relative(at, path.resolve(at, f))}`], { cwd: at, maxBuffer: 1 << 28 })]);
    const bad = m.files.filter((f, i) => !write[i][0] || write[i][1].status !== 0);
    if (bad.length) return { name, error: `${m.rev} 里没有 ${bad.join('、')}` };
    const changed = write.map(([f, r]) => [f, r.stdout]).filter(([f, text]) => !fs.existsSync(f) || !fs.readFileSync(f).equals(text));
    return changed.length ? { name, write: changed } : { name, error: '和现在一模一样' };
  }
  const name = `${m.file}「${m.from.trim().split('\n')[0].slice(0, 60)}」`;
  const target = inCopy(m.file);
  if (!target || !fs.existsSync(target)) return { name, error: '找不到这个文件' };
  const src = fs.readFileSync(target, 'utf8');
  const times = src.split(m.from).length - 1;
  return times === 1 ? { name, write: [[target, src.replace(m.from, () => m.to)]] } : { name, error: times ? `有 ${times} 处，from 多带几个字` : '文件里没有这段原文' };
}

export async function mutate({ cwd, test, mutations, timeout = 300, sandbox = true, log = console.log }) {
  if (!test || !Array.isArray(mutations) || !mutations.length || !mutations.every(m => isOne(m) || isOld(m)) || !(timeout > 0)) {
    log('用法：node mutate.mjs \'<测试命令>\'，要改坏的从标准输入给，写成 JSON：[{"file":"…","from":"原文","to":"改成"}]；拿旧代码跑新测试写 [{"files":["…"],"rev":"origin/main"}]');
    return 2;
  }
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  const root = top.status === 0 ? top.stdout.trim() : fs.realpathSync(cwd);
  const copy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutate-')));
  const clear = () => fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const quit = () => {
    if (running) stopTree(running);
    clear();
    process.exit(130);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, quit);
  try {
    copyRepo(root, copy);
    const at = path.join(copy, path.relative(root, fs.realpathSync(cwd)));
    const box = sandbox && boxed();
    const first = await runTest(test, at, timeout, box);
    if (first.late) {
      log(`没改之前就跑不完，${timeout} 秒到点了：加 --timeout <秒>，或者只跑相关的那个测试文件。停在：\n${tail(first.out)}`);
      return 2;
    }
    if (!first.ok) {
      const stopped = box && first.out.split('\n').filter(l => BLOCKED.test(l)).slice(0, 5).join('\n');
      log(`没改之前测试就不是绿的：\n${tail(first.out)}`);
      if (stopped) log(`沙箱挡下了这几处：\n${stopped}\n说明它碰得到正式环境（家目录、外网、launchd）：先让目录、外部命令能从参数或环境变量换掉，测试一律指到临时目录`);
      if (box) log('在仓库里直接跑同一条命令也红，先修好；是绿的，就是沙箱的缘故：看过它不会装东西、写家目录、动正式服务，加 --no-sandbox 再跑');
      return 2;
    }
    let missed = 0;
    for (const m of mutations) {
      const { name, write, error } = plan(m, { copy, at });
      if (error) {
        log(`没改成：${name}${error}`);
        return 2;
      }
      const before = write.map(([f]) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]);
      for (const [f, text] of write) fs.writeFileSync(f, text);
      const r = await runTest(test, at, timeout, box);
      for (const [f, text] of before) text === null ? fs.rmSync(f, { force: true }) : fs.writeFileSync(f, text);
      if (r.ok) missed += 1;
      const why = r.late ? '跑到时限没结束' : !r.ok && r.out.split('\n').find(l => /^\s*(?:not ok|✖|✘|×|FAIL|E\s)|\b\w*(?:Error|panicked)\b/.test(l))?.trim().slice(0, 100);
      const notes = [why, box && BLOCKED.test(r.out) && '它还想往正式环境写，被沙箱挡了：测试该先把那些地方换成临时的'].filter(Boolean).join('；');
      log(`${r.ok ? '没测出来' : '测出来了'}：${name}${notes && `（${notes}）`}`);
    }
    log(missed ? `${mutations.length} 处里有 ${missed} 处改坏了测试还是绿的` : `${mutations.length} 处都测出来了`);
    return missed ? 1 : 0;
  } finally {
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(s, quit);
    clear();
  }
}

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--timeout');
  const timeout = i < 0 ? 300 : Number(args.splice(i, 2)[1]);
  const free = args.indexOf('--no-sandbox');
  if (free >= 0) args.splice(free, 1);
  process.exitCode = await mutate({ cwd: process.cwd(), test: args[0], mutations: parseJson(readStdin()), timeout, sandbox: free < 0 });
}
