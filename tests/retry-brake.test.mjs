import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { callKey, errorSignature, judge, LIMIT, LOG_FILE, MARK, OFF_FILE, run, turnCalls } from '../hooks/retry-brake.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'retry-brake.mjs');
const SHOT = 'mcp__agent-hud__get_hud_screenshot';
const NEEDS_SCREEN = 'A resting HUD or separate agent panel needs one attached screen';

let n = 0;
const user = text => ({ type: 'user', message: { content: text } });
// 一次调用和它的结果，两条记录
const call = (name, input = {}, { error = false, text = 'ok' } = {}) => {
  const id = `t${++n}`;
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: text }] } },
  ];
};
const fail = (name, input, text = NEEDS_SCREEN) => call(name, input, { error: true, text });
const lines = records => records.flat().map(r => JSON.stringify(r));
const decide = (records, name = SHOT, input = {}) => judge(turnCalls(lines(records)), name, input);

test('同一调用连续 3 次同样的报错：第 4 次拦（真实案例：驿窗截图连败 9 次）', () => {
  const hit = decide([user('截个图'), fail(SHOT), fail(SHOT), fail(SHOT)]);
  assert.equal(LIMIT, 3);
  assert.equal(hit?.count, 3);
  assert.equal(hit.key, SHOT);
});

test('只失败了 2 次：放行', () => {
  assert.equal(decide([user('截个图'), fail(SHOT), fail(SHOT)]), null);
});

test('三次报错不一样：在排查，不算撞墙', () => {
  assert.equal(decide([user('x'), fail(SHOT, {}, '超时'), fail(SHOT, {}, '没有权限'), fail(SHOT)]), null);
});

test('报错只差数字和编号：算一样', () => {
  assert.equal(errorSignature('第 3 次失败 req abc123ef'), errorSignature('第 41 次失败 req 99ff00aa'));
  const hit = decide([user('x'), fail(SHOT, {}, 'busy, retry in 3s'), fail(SHOT, {}, 'busy, retry in 12s'), fail(SHOT, {}, 'busy, retry in 7s')]);
  assert.equal(hit?.count, 3);
});

test('其间成功改过文件：重新计数', () => {
  const recs = [user('x'), fail(SHOT), fail(SHOT), call('Edit', { file_path: '/a/b.js', old_string: 'x', new_string: 'y' }), fail(SHOT)];
  assert.equal(decide(recs), null);
});

test('其间的 Bash 在写文件或改仓库：重新计数；只是读：照样拦', () => {
  const base = [user('x'), fail(SHOT), fail(SHOT)];
  assert.equal(decide([...base, call('Bash', { command: "sed -i '' 's/a/b/' x.js" }), fail(SHOT)]), null);
  assert.equal(decide([...base, call('Bash', { command: 'git commit -qm fix' }), fail(SHOT)]), null);
  assert.equal(decide([...base, call('Bash', { command: 'echo hi > out.txt' }), fail(SHOT)]), null);
  assert.equal(decide([...base, call('Bash', { command: 'cat x.js | grep foo' }), fail(SHOT)])?.count, 3);
  assert.equal(decide([...base, call('Bash', { command: 'ls 2>/dev/null' }), fail(SHOT)])?.count, 3, '只是把错误输出丢掉，不算写文件');
});

test('同一调用成功过一次：重新计数', () => {
  assert.equal(decide([user('x'), fail(SHOT), fail(SHOT), call(SHOT), fail(SHOT)]), null);
});

test('用户新发了消息：新一轮重新计数', () => {
  assert.equal(decide([user('x'), fail(SHOT), fail(SHOT), fail(SHOT), user('再试一次')]), null);
});

test('用户拒绝、打断的不算失败', () => {
  const rejected = "The user doesn't want to proceed with this tool use. The tool use was rejected";
  assert.equal(decide([user('x'), fail(SHOT), fail(SHOT), fail(SHOT, {}, rejected)]), null);
});

test('本钩子自己的拒绝不计数、不打断计数：不改东西就一直拦', () => {
  const denied = `${MARK}：「${SHOT}」本轮已经连续失败 3 次`;
  const hit = decide([user('x'), fail(SHOT), fail(SHOT), fail(SHOT), fail(SHOT, {}, denied)]);
  assert.equal(hit?.count, 3);
});

test('改文件的工具：换了要替换的原文就是换了做法；原样重试 3 次才拦', () => {
  const edit = old => ({ file_path: '/a/b.js', old_string: old, new_string: 'y' });
  const notFound = 'String to replace not found in file.';
  const tried = [user('x'), fail('Edit', edit('a'), notFound), fail('Edit', edit('b'), notFound), fail('Edit', edit('c'), notFound)];
  assert.equal(decide(tried, 'Edit', edit('d')), null, '重放：只按文件名算时 47 次拦截里 37 次是这种');
  const same = [user('x'), fail('Edit', edit('a'), notFound), fail('Edit', edit('a'), notFound), fail('Edit', edit('a'), notFound)];
  assert.equal(decide(same, 'Edit', edit('a'))?.count, 3);
});

test('Bash 按第一段命令的前三个词认同一调用，跳过 cd、环境变量和选项', () => {
  assert.equal(callKey('Bash', { command: 'cd /x && FOO=1 npm test --silent' }), callKey('Bash', { command: 'npm test' }));
  assert.notEqual(callKey('Bash', { command: 'node tests/a.test.mjs' }), callKey('Bash', { command: 'node tests/b.test.mjs' }));
  assert.equal(callKey('Read', { file_path: '/a/b/c.md' }), 'Read: c.md');
});

test('子会话（sidechain）的记录不算', () => {
  const side = fail(SHOT).map(r => ({ ...r, isSidechain: true }));
  assert.equal(decide([user('x'), fail(SHOT), fail(SHOT), side]), null);
});

const setup = records => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-brake-test-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, lines(records).join('\n'));
  return { dir, transcript, env: { ...process.env, AGENT_KIT_STATE_DIR: dir } };
};

test('作为钩子运行：拒绝并写记录（不写报错正文）；有 off 文件不查；输入不全放行', () => {
  const { dir, transcript, env } = setup([user('x'), fail(SHOT), fail(SHOT), fail(SHOT)]);
  try {
    const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: 's-1', transcript_path: transcript, tool_name: SHOT, tool_input: {} }), encoding: 'utf8', env });
    assert.equal(out.status, 0);
    const o = JSON.parse(out.stdout).hookSpecificOutput;
    assert.equal(o.permissionDecision, 'deny');
    assert.match(o.permissionDecisionReason, /连续失败 3 次/);
    const logged = fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(Object.keys(logged[0]).sort(), ['count', 'key', 'session', 'ts']);
    assert.equal(run({ transcript_path: transcript, tool_name: 'Read', tool_input: { file_path: '/x' } }, env), null, '别的调用不拦');
    fs.writeFileSync(path.join(dir, OFF_FILE), '');
    assert.equal(run({ transcript_path: transcript, tool_name: SHOT, tool_input: {} }, env), null, '有 off 文件不查');
    assert.equal(run({ tool_name: SHOT }, env), null);
    const broken = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
