#!/usr/bin/env node
// 改坏验红：把代码故意改坏一处，看测试会不会红。全程在副本里做，真源码一个字不动，中途断了也没有要还原的东西（全局坑 G-40）。
// macOS 上测试关在沙箱里跑：只写得了副本、临时目录和缓存，连不出本机，动不了 launchd 和别的应用。防护被故意改坏之后，
// 原来拦在前面的安装、签发会真的往下跑；只把锁文件指到临时目录的测试，就是这样写进了正式环境（全局坑 G-29）。
//
// 用法（在仓库里跑，目录就是测试该在的目录）：
//   node <agent-kit>/tools/mutate.mjs 'node --test tests/a.test.mjs' <<'EOF'
//   [{ "file": "src/a.mjs", "from": "if (x > 0)", "to": "if (x >= 0)" }]
//   EOF
//   --timeout <秒>：每跑一次测试最多等多久，默认 300；到点没跑完按「测出来了」算
//
// 先跑一遍没改过的，不是绿的就停。from 要在文件里正好出现一次，没找到、有好几处都报错，不会拿没改成的当「没测出来」。
// 全部测出来退出码 0；有没测出来的 1；用法不对、没改之前就是红的 2。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, readStdin } from '../hooks/lib/common.mjs';

// 沙箱里准写的地方。家目录里只放行缓存：工具链要用，写坏了能重建
const WRITABLE = ['/private/tmp', '/private/var/folders', '/dev', ...['Library/Caches', '.cache', '.npm', '.cargo/registry', '.cargo/git', 'go/pkg'].map(d => path.join(os.homedir(), d))];
const SANDBOX = `(version 1)(allow default)
(deny file-write*)(allow file-write* ${WRITABLE.map(d => `(subpath ${JSON.stringify(d)})`).join(' ')})
(deny network-outbound)(allow network-outbound (remote ip "localhost:*") ${['/private/tmp', '/private/var/folders', '/private/var/run'].map(d => `(remote unix-socket (subpath "${d}"))`).join(' ')})
(deny process-exec (literal "/bin/launchctl"))(deny appleevent-send)(deny lsopen)`;
// 套得上才套：别的系统没有 sandbox-exec；Codex 的沙箱里再套一层会失败，外面那层已经管着了
const boxed = () => spawnSync('/usr/bin/sandbox-exec', ['-p', SANDBOX, '/usr/bin/true']).status === 0;

// 仓库整个抄一份（macOS 用写时复制，不占空间）；.claude/worktrees 里是别的检出，不抄
export function copyRepo(root) {
  const to = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutate-')));
  const cp = (from, dest) => execFileSync('cp', [...(process.platform === 'darwin' ? ['-c'] : []), '-Rp', from, dest]);
  for (const name of fs.readdirSync(root)) {
    if (name !== '.claude') cp(path.join(root, name), path.join(to, name));
    else for (const sub of fs.readdirSync(path.join(root, name)).filter(n => n !== 'worktrees')) {
      fs.mkdirSync(path.join(to, name), { recursive: true });
      cp(path.join(root, name, sub), path.join(to, name, sub));
    }
  }
  return to;
}

const BLOCKED = /\bEPERM\b|Operation not permitted|PermissionError|PermissionDenied/;

export function mutate({ cwd, test, mutations, timeout = 300, log = console.log }) {
  if (!test || !Array.isArray(mutations) || !mutations.length || mutations.some(m => !m?.file || !m.from || typeof m.to !== 'string' || m.from === m.to)) {
    log('用法：node mutate.mjs \'<测试命令>\'，要改坏的从标准输入给，写成 JSON：[{"file":"…","from":"原文","to":"改成"}]');
    return 2;
  }
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  const root = top.status === 0 ? top.stdout.trim() : fs.realpathSync(cwd);
  const copy = copyRepo(root);
  const at = path.join(copy, path.relative(root, fs.realpathSync(cwd)));
  const box = boxed();
  const run = () => spawnSync(box ? '/usr/bin/sandbox-exec' : '/bin/sh', [...(box ? ['-p', SANDBOX, '/bin/sh'] : []), '-c', test], { cwd: at, encoding: 'utf8', timeout: timeout * 1000, killSignal: 'SIGKILL', maxBuffer: 1 << 28 });
  try {
    const clean = run();
    if (clean.status !== 0) {
      log(`没改之前测试就不是绿的，先修好再来：\n${`${clean.stdout}${clean.stderr}`.trim().split('\n').slice(-15).join('\n')}`);
      if (box && BLOCKED.test(clean.stdout + clean.stderr)) log('测试想写副本和临时目录外面，或者连外网，被沙箱挡了：说明它碰得到正式环境。先让目录、外部命令能从参数或环境变量换掉，测试一律指到临时目录');
      return 2;
    }
    let missed = 0;
    for (const { file, from, to } of mutations) {
      const target = path.resolve(at, file);
      const name = `${file}「${from.trim().split('\n')[0].slice(0, 60)}」`;
      const src = target.startsWith(`${copy}${path.sep}`) && fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      const times = src === null ? 0 : src.split(from).length - 1;
      if (times !== 1) {
        log(`没改成：${name}${src === null ? '找不到这个文件' : times ? `有 ${times} 处，from 多带几个字` : '文件里没有这段原文'}`);
        return 2;
      }
      fs.writeFileSync(target, src.replace(from, () => to));
      const r = run();
      fs.writeFileSync(target, src);
      if (r.status === 0) missed += 1;
      const text = `${r.stdout}\n${r.stderr}`;
      const why = r.error?.code === 'ETIMEDOUT' ? '跑到时限没结束' : r.status !== 0 && text.split('\n').find(l => /^\s*(?:not ok|✖|✘|×|FAIL|E\s)|\b\w*(?:Error|panicked)\b/.test(l))?.trim().slice(0, 100);
      const notes = [why, box && BLOCKED.test(text) && '它还想往正式环境写，被沙箱挡了：测试该先把那些地方换成临时的'].filter(Boolean).join('；');
      log(`${r.status === 0 ? '没测出来' : '测出来了'}：${name}${notes && `（${notes}）`}`);
    }
    log(missed ? `${mutations.length} 处里有 ${missed} 处改坏了测试还是绿的` : `${mutations.length} 处都测出来了`);
    return missed ? 1 : 0;
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--timeout');
  const timeout = i < 0 ? 300 : Number(args.splice(i, 2)[1]);
  process.exitCode = mutate({ cwd: process.cwd(), test: args[0], mutations: parseJson(readStdin()), timeout });
}
