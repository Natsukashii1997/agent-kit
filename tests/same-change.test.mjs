import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare } from '../tools/same-change.mjs';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'same-change.mjs');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

const body = ['    a()', '    b()', '    c()', '    d()', '    e()', '    target()', '    q()', '    r()', '    s()', '    t()', '    u()'];
const BASE_PY = ['def f():', ...body, '', 'def g():', ...body, ''].join('\n');
// 在第 n 个 target() 后面插一行
const insertAfterTarget = (n, line) => {
  let seen = 0;
  return BASE_PY.split('\n').flatMap(l => (l === '    target()' && ++seen === n ? [l, line] : [l])).join('\n');
};

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-change-'));
  const g = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: ENV });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
  const commit = (msg) => { g('add', '-A'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  g('init', '-q', '-b', 'main');
  write('a.py', BASE_PY);
  write('other.txt', 'x\n');
  const base = commit('base');
  g('checkout', '-qb', 'inF');
  write('a.py', insertAfterTarget(1, '    z()'));
  const inF = commit('z in f');
  g('checkout', '-qb', 'inG', base);
  write('a.py', insertAfterTarget(2, '    z()'));
  const inG = commit('z in g');
  g('checkout', '-qb', 'dedent', base);
  write('a.py', insertAfterTarget(1, 'z()'));
  const dedent = commit('z outside f');
  g('checkout', '-q', 'main');
  write('other.txt', 'y\n');
  write('a.py', BASE_PY + '# main 在文件末尾加一行，离分支改动很远：变基后 index 行会变，其余不变\n');
  commit('main moves');
  g('checkout', '-qb', 'inFRebased', 'inF');
  g('rebase', '-q', 'main');
  const inFRebased = g('rev-parse', 'HEAD');
  return { dir, base, inF, inG, dedent, inFRebased };
};

test('只是变基、改动没变：同一份', () => {
  const r = setup();
  assert.equal(compare(r.dir, r.inF, r.inFRebased, 'main').code, 0);
});

test('同一行插进不同函数（patch-id 会算成一样）：不是同一份', () => {
  const r = setup();
  const pid = sha => spawnSync('sh', ['-c', `git -C "${r.dir}" diff ${r.base} ${sha} | git patch-id --verbatim`], { encoding: 'utf8' }).stdout.split(' ')[0];
  assert.equal(pid(r.inF), pid(r.inG), '前提：patch-id --verbatim 分不出这两份');
  assert.equal(compare(r.dir, r.inF, r.inG, 'main').code, 1);
});

test('只差缩进、行为不同：不是同一份', () => {
  const r = setup();
  assert.equal(compare(r.dir, r.inF, r.dedent, 'main').code, 1);
});

test('提交不存在、相对主分支没有改动：算不出，退出码 2', () => {
  const r = setup();
  assert.equal(compare(r.dir, 'deadbeef', r.inF, 'main').code, 2);
  assert.equal(compare(r.dir, r.base, r.base, 'main').code, 2);
  assert.equal(compare(r.dir, r.inF, r.inF, 'no-such-branch').code, 2);
});

test('命令行：退出码和输出', () => {
  const r = setup();
  const run = (...args) => spawnSync(process.execPath, [TOOL, ...args, '--base', 'main', '--repo', r.dir], { encoding: 'utf8', env: ENV });
  const same = run(r.inF, r.inFRebased);
  assert.equal(same.status, 0);
  assert.match(same.stdout, /同一份改动/);
  assert.equal(run(r.inF, r.inG).status, 1);
  assert.equal(run('deadbeef', r.inF).status, 2);
  assert.equal(run(r.inF).status, 2);
});
