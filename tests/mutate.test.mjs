// 改坏验红（tools/mutate.mjs，agent-kit#342）
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('../tools/mutate.mjs', import.meta.url));

function repo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutate-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  put('src/a.sh', 'x=1\ny=1\n[ $x = 1 ] || exit 3\n');
  put('check.sh', '. src/a.sh\npwd > ran-in.txt\n');
  put('.claude/worktrees/other/big.txt', 'x');
  put('.claude/settings.json', '{}');
  execFileSync('git', ['init', '-q', root]);
  const run = (mutations, { test: cmd = 'sh check.sh', cwd = root, extra = [], env = {} } = {}) =>
    spawnSync(process.execPath, [TOOL, cmd, ...extra], { cwd, encoding: 'utf8', input: typeof mutations === 'string' ? mutations : JSON.stringify(mutations), env: { ...process.env, ...env } });
  return { root, put, run };
}

test('在副本里改、在副本里测：报哪处没测出来，真源码不动，副本用完就删', t => {
  const { root, run } = repo(t);
  const before = fs.readFileSync(path.join(root, 'src/a.sh'), 'utf8');
  const left = () => fs.readdirSync(os.tmpdir()).filter(n => /^mutate-\w{6}$/.test(n));
  const had = left();
  const r = run([{ file: 'src/a.sh', from: 'x=1', to: 'x=2' }, { file: 'src/a.sh', from: 'y=1', to: 'y=2' }]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^测出来了：src\/a\.sh「x=1」/m);
  assert.match(r.stdout, /^没测出来：src\/a\.sh「y=1」/m);
  assert.match(r.stdout, /2 处里有 1 处改坏了测试还是绿的/);
  assert.equal(fs.readFileSync(path.join(root, 'src/a.sh'), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(root, 'ran-in.txt')), '测试在副本里跑');
  assert.deepEqual(left().filter(n => !had.includes(n)), []);
  assert.equal(run([{ file: 'src/a.sh', from: 'x=1', to: 'x=2' }]).status, 0, '都测出来了退出码是 0');
});

test('子目录里跑：路径按当前目录算；抄仓库时带上 .claude 的设置，不带里面的 worktree', t => {
  const { root, run } = repo(t);
  const r = run([{ file: 'a.sh', from: 'x=1', to: 'x=2' }], { cwd: path.join(root, 'src'), test: 'test -f ../.claude/settings.json && test ! -e ../.claude/worktrees && . ./a.sh' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('没改成的不当「没测出来」：找不到原文、有好几处、文件不在或在仓库外，都停下说清', t => {
  const { run } = repo(t);
  for (const [m, why] of [
    [{ file: 'src/a.sh', from: 'zzz', to: 'q' }, /没有这段原文/],
    [{ file: 'src/a.sh', from: '=1\n', to: '=2\n' }, /有 2 处/],
    [{ file: 'src/none.sh', from: 'a', to: 'b' }, /找不到这个文件/],
    [{ file: '../../etc/hosts', from: 'localhost', to: 'b' }, /找不到这个文件/],
  ]) {
    const r = run([m]);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, why);
  }
});

test('没改之前就是红的、输入不对：退出码 2；跑到时限没结束算测出来了', t => {
  const { run } = repo(t);
  assert.match(run([{ file: 'src/a.sh', from: 'x=1', to: 'x=2' }], { test: 'echo 早就坏了; exit 1' }).stdout, /没改之前测试就不是绿的[\s\S]*早就坏了/);
  for (const bad of ['', 'not json', '[]', '[{"file":"src/a.sh","from":"x=1"}]']) assert.equal(run(bad).status, 2, bad);
  const hang = run([{ file: 'src/a.sh', from: 'y=1', to: 'sleep 30' }], { extra: ['--timeout', '1'] });
  assert.equal(hang.status, 0, hang.stdout);
  assert.match(hang.stdout, /跑到时限没结束/);
});

// digital-twin 出过的事：三道前置检查逐个改坏，测试只把锁文件指到了临时目录，安装一路跑完，往正式目录写了配置、签了一把真钥匙
const sandboxed = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
test('防护改坏以后，后面的安装写不进正式环境：家目录、launchd、外网都碰不到，并且说出来（G-29）', { skip: !sandboxed && '这里套不上 macOS 沙箱' }, t => {
  const { put, run } = repo(t);
  const real = path.join(os.homedir(), `.mutate-probe-${process.pid}`);
  t.after(() => fs.rmSync(real, { recursive: true, force: true }));
  put('install.sh', `[ -e "$LOCK" ] && exit 3\nmkdir "${real}" && echo key > "${real}/key"\nlaunchctl list > /dev/null || echo 'launchd 动不了'\nnode -e 'require("net").connect(443, "1.1.1.1").on("connect", () => { console.log("连出去了"); process.exit() }).on("error", e => console.log(e.code))'\nexit 0\n`);
  put('test.sh', 'touch lock; LOCK=lock sh install.sh > out.txt 2>&1; code=$?; cat out.txt; [ $code = 3 ]\n');
  const r = run([{ file: 'install.sh', from: 'exit 3', to: ':' }], { test: 'sh test.sh' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /测出来了：install\.sh/);
  assert.match(r.stdout, /想往正式环境写，被沙箱挡了/);
  assert.ok(!fs.existsSync(real), '正式环境里什么都不该多出来');
  const escape = run([{ file: 'install.sh', from: 'exit 3', to: ':' }], { test: 'LOCK=none sh install.sh; [ ! -s out.txt ] && exit 1' });
  assert.equal(escape.status, 2);
  assert.match(escape.stdout, /launchd 动不了/);
  assert.doesNotMatch(escape.stdout, /连出去了/);
  assert.match(escape.stdout, /没改之前测试就不是绿的[\s\S]*碰得到正式环境/);
});

test('拿旧代码跑新测试：几个文件一起换成那个提交里的样子；提交里没有的、和现在一样的说清', t => {
  const { root, put, run } = repo(t);
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  put('src/b.sh', 'z=old\n');
  git('add', 'src', 'check.sh');
  git('commit', '-qm', 'old');
  put('src/a.sh', 'x=1\n. src/b.sh\n[ $z = new ] || exit 3\n');
  put('src/b.sh', 'z=new\n');
  const strict = 'sh check.sh && grep -q b.sh src/a.sh';
  const both = run([{ files: ['src/a.sh', 'src/b.sh'], rev: 'HEAD' }], { test: strict });
  assert.equal(both.status, 0, both.stdout + both.stderr);
  assert.match(both.stdout, /测出来了：src\/a\.sh、src\/b\.sh 换成 HEAD 里的样子/);
  const sub = run([{ files: ['b.sh'], rev: 'HEAD' }], { test: 'cd .. && sh check.sh', cwd: path.join(root, 'src') });
  assert.equal(sub.status, 0, sub.stdout + sub.stderr);
  assert.match(run([{ files: ['src/none.sh'], rev: 'HEAD' }]).stdout, /没改成：.*HEAD 里没有 src\/none\.sh/);
  assert.match(run([{ files: ['check.sh'], rev: 'HEAD' }]).stdout, /没改成：.*一模一样/);
  assert.match(fs.readFileSync(path.join(root, 'src/b.sh'), 'utf8'), /new/, '真源码不动');
});

// #343 审查 P1-01：真实项目的测试要用 ps、swift 自己还要套一层沙箱，被挡住就报「测试不是绿的」，AI 会去修没坏的测试
test('沙箱里 ps 跑得起来、能再套一层沙箱；本机代理不给，它通着外网', { skip: !sandboxed && '这里套不上 macOS 沙箱' }, t => {
  const { run } = repo(t);
  const m = [{ file: 'src/a.sh', from: 'x=1', to: 'x=2' }];
  const tools = run(m, { test: 'ps -o ppid= -p $$ && /usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true && sh check.sh' });
  assert.equal(tools.status, 0, tools.stdout);
  const proxy = { HTTPS_PROXY: 'http://127.0.0.1:1', http_proxy: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1' };
  assert.equal(run(m, { test: '[ -z "$HTTPS_PROXY$http_proxy$ALL_PROXY" ] && sh check.sh', env: proxy }).status, 0);
  const stopped = run(m, { test: `touch "${path.join(os.homedir(), `.mutate-probe-${process.pid}`)}" && sh check.sh` });
  assert.equal(stopped.status, 2);
  assert.match(stopped.stdout, /沙箱挡下了这几处：\n.*mutate-probe[\s\S]*直接跑同一条命令也红，先修好；是绿的[\s\S]*--no-sandbox/);
});

const alive = mark => spawnSync('ps', ['-Ao', 'command='], { encoding: 'utf8' }).stdout.split('\n').filter(l => l.includes(mark) && !l.includes('mutate.mjs'));
test('到点没跑完：连它另起的进程一起停；没改之前就跑不完的，说是时间不够', t => {
  const { put, run } = repo(t);
  const mark = `61.${process.pid}`;
  put('hang.cjs', `require('child_process').spawn('sleep', ['${mark}'], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1e3);`);
  const r = run([{ file: 'src/a.sh', from: 'y=1', to: `exec "${process.execPath}" hang.cjs` }], { extra: ['--timeout', '2'] });
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(alive(`sleep ${mark}`), []);
  const slow = run([{ file: 'src/a.sh', from: 'x=1', to: 'x=2' }], { test: 'echo 跑到一半; sleep 9', extra: ['--timeout', '1'] });
  assert.equal(slow.status, 2);
  assert.match(slow.stdout, /没改之前就跑不完，1 秒到点了：加 --timeout[\s\S]*跑到一半/);
  assert.doesNotMatch(slow.stdout, /不是绿的/);
});

test('工具自己被停掉：测试跟着停，副本也删掉', async t => {
  const { root } = repo(t);
  const mark = `62.${process.pid}`;
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutate-stop-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const p = spawn(process.execPath, [TOOL, `sleep ${mark}`], { cwd: root, env: { ...process.env, TMPDIR: tmp }, stdio: ['pipe', 'ignore', 'ignore'] });
  p.stdin.end(JSON.stringify([{ file: 'src/a.sh', from: 'x=1', to: 'x=2' }]));
  const until = async ok => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 100)); return ok(); };
  assert.ok(await until(() => alive(`sleep ${mark}`).length), '测试先跑起来');
  p.kill('SIGTERM');
  assert.ok(await until(() => p.exitCode !== null || p.signalCode), '工具停下');
  assert.deepEqual([alive(`sleep ${mark}`), fs.readdirSync(tmp)], [[], []]);
});
