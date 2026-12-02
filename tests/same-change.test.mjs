// tools/same-change.mjs：agent-kit#201 四轮审查找到的反例都固化在这里。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare, parseArgs } from '../tools/same-change.mjs';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'same-change.mjs');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

// 一个临时仓库：main 上一个基准提交，从它开分支做各种改动
const repo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-change-'));
  const g = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: ENV });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), data);
  };
  const commit = msg => {
    g('add', '-A');
    g('commit', '-qm', msg);
    return g('rev-parse', 'HEAD');
  };
  // 从 from 开一个分支，files 里的文件写进去，提交
  const branch = (name, from, files) => {
    g('checkout', '-q', '-b', name, from);
    for (const [f, d] of Object.entries(files)) write(f, d);
    return commit(name);
  };
  g('init', '-q', '-b', 'main');
  return { dir, g, write, commit, branch };
};

const lines = (...ls) => ls.join('\n') + '\n';
const BODY = ['    a()', '    b()', '    c()', '    d()', '    e()', '    target()', '    q()', '    r()', '    s()', '    t()', '    u()'];
const PY = lines('def f():', ...BODY, '', 'def g():', ...BODY);
const afterTarget = (src, n, line) => {
  let seen = 0;
  return src.split('\n').flatMap(l => (l === '    target()' && ++seen === n ? [l, line] : [l])).join('\n');
};

test('主分支动的是 PR 没碰的文件，也要重送审（1）', () => {
  const r = repo();
  r.write('a.py', PY);
  r.write('other.txt', 'x\n');
  const base = r.commit('base');
  const pr = r.branch('pr', base, { 'a.py': afterTarget(PY, 1, '    z()') });
  r.g('checkout', '-q', 'main');
  r.write('other.txt', 'y\n');
  r.commit('main moves other.txt');
  r.g('checkout', '-q', '-b', 'rebased', pr);
  r.g('rebase', '-q', 'main');
  assert.equal(compare(r.dir, pr, r.g('rev-parse', 'HEAD'), 'main').code, 1);
});

test('主分支改了 PR 依赖、但 PR 没改的文件（check() 从 true 变 false）：重送审（1）', () => {
  const r = repo();
  r.write('lib/check.js', 'export const check = () => true;\n');
  const base = r.commit('base');
  const app = "import { check } from './lib/check.js';\nexport const run = () => { if (!check()) throw new Error('blocked'); return true; };\n";
  const pr = r.branch('pr', base, { 'app.js': app });
  r.g('checkout', '-q', 'main');
  r.write('lib/check.js', 'export const check = () => false;\n');
  r.commit('main: check false');
  r.g('checkout', '-q', '-b', 'rebased', pr);
  r.g('rebase', '-q', 'main');
  assert.equal(compare(r.dir, pr, r.g('rev-parse', 'HEAD'), 'main').code, 1);
});

test('内容一点没变、只是历史变了：算数（0）', () => {
  const r = repo();
  r.write('f', '0\n');
  const base = r.commit('base');
  // 受审版本是两个提交
  r.branch('two', base, { f: '1\n' });
  r.write('g', 'g\n');
  const two = r.commit('second');
  // 压成一个提交、改了提交说明
  r.g('checkout', '-q', '-b', 'squashed', base);
  r.g('merge', '-q', '--squash', two);
  r.g('commit', '-qm', 'squashed with another message');
  assert.equal(compare(r.dir, two, r.g('rev-parse', 'HEAD'), 'main').code, 0);
  // 主分支只加了一个空提交（内容没变），变基上去
  r.g('checkout', '-q', 'main');
  r.g('commit', '-q', '--allow-empty', '-m', 'empty');
  r.g('checkout', '-q', '-b', 'rebasedOnEmpty', two);
  r.g('rebase', '-q', 'main');
  assert.equal(compare(r.dir, two, r.g('rev-parse', 'HEAD'), 'main').code, 0);
});

test('多一个空目录（ls-tree -r 看不出来，只能用底层命令造）：不算数（1）', () => {
  const r = repo();
  r.write('a', '0\n');
  const base = r.commit('base');
  const plain = r.branch('plain', base, { a: '1\n' });
  const blob = r.g('rev-parse', `${plain}:a`);
  const empty = r.g('mktree', '--missing');
  const tree = spawnSync('git', ['-C', r.dir, 'mktree'], { input: `100644 blob ${blob}\ta\n040000 tree ${empty}\tempty\n`, encoding: 'utf8', env: ENV }).stdout.trim();
  const commit = spawnSync('git', ['-C', r.dir, 'commit-tree', tree, '-p', base, '-m', 'with empty dir'], { encoding: 'utf8', env: ENV }).stdout.trim();
  const ls = sha => r.g('ls-tree', '-r', sha);
  assert.equal(ls(plain), ls(commit), '前提：ls-tree -r 分不出这两份');
  assert.equal(compare(r.dir, plain, commit, 'main').code, 1);
});

test('主分支动过 PR 改的文件（哪怕离改动很远）：不是同一份（1）', () => {
  const r = repo();
  r.write('a.py', PY);
  const base = r.commit('base');
  const pr = r.branch('pr', base, { 'a.py': afterTarget(PY, 1, '    z()') });
  r.g('checkout', '-q', 'main');
  r.write('a.py', PY + '# 末尾加一行\n');
  r.commit('main moves a.py');
  r.g('checkout', '-q', '-b', 'rebased', pr);
  r.g('rebase', '-q', 'main');
  assert.equal(compare(r.dir, pr, r.g('rev-parse', 'HEAD'), 'main').code, 1);
});

test('变基后改动周围的条件变了（if (a) → if (b)，diff 去掉 index 行后一模一样）：不是同一份（1）', () => {
  const r = repo();
  const js = cond => lines('function f() {', `  if (${cond}) {`, '    p1();', '    p2();', '    p3();', '    p4();', '    p5();', '    target();', '  }', '}');
  r.write('a.js', js('a'));
  const base = r.commit('base');
  const insert = src => src.replace('    target();', '    z();\n    target();');
  const pr = r.branch('pr', base, { 'a.js': insert(js('a')) });
  r.g('checkout', '-q', 'main');
  r.write('a.js', js('b'));
  const main2 = r.commit('main: a → b');
  const now = r.branch('now', main2, { 'a.js': insert(js('b')) });
  assert.equal(compare(r.dir, pr, now, 'main').code, 1);
});

test('改完的文件一模一样，但主分支在变基期间改过同一处（现在等于把主分支的改动改回去）：不是同一份（1）', () => {
  const r = repo();
  r.write('a.js', lines('if (a) {', '  go();', '}'));
  const base = r.commit('base');
  const final = lines('if (c) {', '  go();', '}');
  const pr = r.branch('pr', base, { 'a.js': final });
  r.g('checkout', '-q', 'main');
  r.write('a.js', lines('if (b) {', '  go();', '}'));
  const main2 = r.commit('main: a → b');
  const now = r.branch('now', main2, { 'a.js': final });
  assert.equal(compare(r.dir, pr, now, 'main').code, 1);
});

test('同一行插进不同函数（patch-id 分不出）：不是同一份（1）', () => {
  const r = repo();
  r.write('a.py', PY);
  const base = r.commit('base');
  const inF = r.branch('inF', base, { 'a.py': afterTarget(PY, 1, '    z()') });
  const inG = r.branch('inG', base, { 'a.py': afterTarget(PY, 2, '    z()') });
  const pid = sha => spawnSync('sh', ['-c', `git -C "${r.dir}" diff ${base} ${sha} | git patch-id --verbatim`], { encoding: 'utf8' }).stdout.split(' ')[0];
  assert.equal(pid(inF), pid(inG), '前提：patch-id --verbatim 分不出这两份');
  assert.equal(compare(r.dir, inF, inG, 'main').code, 1);
});

test('只差缩进、行为不同：不是同一份（1）', () => {
  const r = repo();
  r.write('a.py', PY);
  const base = r.commit('base');
  const a = r.branch('in', base, { 'a.py': afterTarget(PY, 1, '    z()') });
  const b = r.branch('out', base, { 'a.py': afterTarget(PY, 1, 'z()') });
  assert.equal(compare(r.dir, a, b, 'main').code, 1);
});

test('非 UTF-8 字节 0x80 和 0x81（解码成文字会都变成 �）：不是同一份（1）', () => {
  const r = repo();
  r.write('bytes.txt', 'x\n');
  const base = r.commit('base');
  const a = r.branch('b80', base, { 'bytes.txt': Buffer.from([0x78, 0x0a, 0x80, 0x0a]) });
  const b = r.branch('b81', base, { 'bytes.txt': Buffer.from([0x78, 0x0a, 0x81, 0x0a]) });
  assert.equal(compare(r.dir, a, b, 'main').code, 1);
});

test('子模块指针不同，仓库配置 diff.ignoreSubmodules=all：不是同一份（1）', () => {
  const r = repo();
  r.write('other', 'x\n');
  const base = r.commit('base');
  r.g('config', 'diff.ignoreSubmodules', 'all');
  r.g('checkout', '-q', '-b', 'withSub', base);
  r.write('new', 'same\n');
  r.g('add', 'new');
  r.g('update-index', '--add', '--cacheinfo', `160000,${base},sub`);
  r.g('commit', '-qm', 'sub pointer + new');
  const a = r.g('rev-parse', 'HEAD');
  const b = r.branch('noSub', base, { new: 'same\n' });
  assert.equal(compare(r.dir, a, b, 'main').code, 1);
});

test('从子目录调用、仓库配置 diff.relative=true，子目录外有差异：不是同一份（1）', () => {
  const r = repo();
  r.write('outside', 'o\n');
  r.write('sub/inside', 'i\n');
  const base = r.commit('base');
  r.g('config', 'diff.relative', 'true');
  const a = r.branch('a', base, { outside: 'A\n', 'sub/inside': 'same\n' });
  const b = r.branch('b', base, { outside: 'B\n', 'sub/inside': 'same\n' });
  assert.equal(compare(path.join(r.dir, 'sub'), a, b, 'main').code, 1);
});

test('只改文件权限：和不改权限的不是同一份（1）', () => {
  const r = repo();
  r.write('run.sh', 'echo\n');
  const base = r.commit('base');
  const a = r.branch('plain', base, { 'run.sh': 'echo hi\n' });
  r.g('checkout', '-q', '-b', 'exec', base);
  r.write('run.sh', 'echo hi\n');
  fs.chmodSync(path.join(r.dir, 'run.sh'), 0o755);
  const b = r.commit('exec');
  assert.equal(compare(r.dir, a, b, 'main').code, 1);
});

test('算不出一律 2：提交不存在、没有改动、主分支名不存在、分叉点不唯一', () => {
  const r = repo();
  r.write('f', '0\n');
  const base = r.commit('base');
  const a = r.branch('a', base, { f: 'a\n' });
  assert.equal(compare(r.dir, 'deadbeef', a, 'main').code, 2);
  assert.equal(compare(r.dir, base, base, 'main').code, 2);
  assert.equal(compare(r.dir, a, a, 'no-such-branch').code, 2);
  // 交叉合并：原始的 x、y 各自合并对方原始的那个提交，分叉点有两个
  const x = r.branch('x', base, { x: '1\n' });
  const y = r.branch('y', base, { y: '1\n' });
  r.g('checkout', '-q', '-b', 'xm', x);
  r.g('merge', '-q', '--no-ff', '--no-edit', y);
  r.write('xm-only', '1\n');
  const xm = r.commit('xm change');
  r.g('checkout', '-q', '-b', 'ym', y);
  r.g('merge', '-q', '--no-ff', '--no-edit', x);
  const ym = r.g('rev-parse', 'HEAD');
  assert.equal(r.g('merge-base', '--all', xm, ym).split('\n').length, 2, '前提：真的有两个分叉点');
  assert.equal(compare(r.dir, xm, xm, ym).code, 2);
});

test('参数缺值、多余、不认识：报错，不用默认值', () => {
  assert.throws(() => parseArgs(['a', 'b', '--base']));
  assert.throws(() => parseArgs(['a', 'b', '--repo']));
  assert.throws(() => parseArgs(['a', 'b', '--base', '--repo', 'x']));
  assert.throws(() => parseArgs(['a', 'b', '--base', '']));
  assert.throws(() => parseArgs(['a']));
  assert.throws(() => parseArgs(['a', 'b', 'c']));
  assert.throws(() => parseArgs(['a', 'b', '--bse', 'main']));
  assert.deepEqual(parseArgs(['a', 'b', '--base', 'main', '--repo', '/r']), { base: 'main', repo: '/r', reviewed: 'a', head: 'b' });
});

test('命令行：退出码和输出；经符号链接启动也照样执行', () => {
  const r = repo();
  r.write('f', '0\n');
  const base = r.commit('base');
  const a = r.branch('a', base, { f: 'a\n' });
  const b = r.branch('b', base, { f: 'b\n' });
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'same-change-link-')), 'same-change.mjs');
  fs.symlinkSync(TOOL, link);
  for (const entry of [TOOL, link]) {
    const run = (...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', env: ENV });
    const same = run(a, a, '--base', 'main', '--repo', r.dir);
    assert.equal(same.status, 0, entry);
    assert.match(same.stdout, /照样有效/);
    assert.equal(run(a, b, '--base', 'main', '--repo', r.dir).status, 1, entry);
    assert.equal(run('deadbeef', a, '--base', 'main', '--repo', r.dir).status, 2, entry);
    assert.equal(run(a, b, '--base').status, 2, entry);
    assert.equal(run(a).status, 2, entry);
  }
});
