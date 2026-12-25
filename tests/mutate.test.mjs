// 改坏验红（tools/mutate.mjs，agent-kit#342）
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
  const run = (mutations, { test: cmd = 'sh check.sh', cwd = root, extra = [] } = {}) =>
    spawnSync(process.execPath, [TOOL, cmd, ...extra], { cwd, encoding: 'utf8', input: typeof mutations === 'string' ? mutations : JSON.stringify(mutations) });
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
