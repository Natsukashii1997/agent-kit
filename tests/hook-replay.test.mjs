import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, replayBrake, replayEnded } from '../tools/hook-replay.mjs';

const SHOT = 'mcp__agent-hud__get_hud_screenshot';
let n = 0;
const user = text => ({ type: 'user', message: { content: text } });
const call = (name, { error = false, text = 'ok' } = {}) => {
  const id = `r${++n}`;
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: text }] } },
  ];
};
const busy = () => call(SHOT, { error: true, text: 'busy' });
const lines = records => records.flat().map(r => JSON.stringify(r));
const ended = done => ({ type: 'assistant', message: { content: [{ type: 'text', text: `**本次完成**：${done}\n**当前状态**：〔已结束〕x\n**下一步**：无` }] } });

test('回放连败刹车：第 4 次起按「会拦」计，实际成功的算误拦', () => {
  const s = replayBrake(lines([user('x'), busy(), busy(), busy(), busy(), call(SHOT)]));
  assert.equal(s.calls, 5);
  assert.equal(s.denied, 2, '第 4、5 次都会被拦');
  assert.equal(s.deniedButSucceeded, 1, '第 5 次实际成功了');
  assert.deepEqual(s.byTool[SHOT], { denied: 2, succeeded: 1 });
});

test('回放收尾检查：只数〔已结束〕，按结尾去重', () => {
  const seen = new Set();
  assert.deepEqual(replayEnded(lines([ended('线上未验证。'), ended('线上未验证。'), ended('都验过了。')]), seen), { ended: 2, blocked: 1 });
});

test('整体跑一遍：按目录找会话记录，跳过 subagents，只出计数', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-replay-'));
  try {
    fs.mkdirSync(path.join(root, 'p', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(root, 'p', 'a.jsonl'), lines([user('x'), busy(), busy(), busy(), busy()]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'subagents', 'b.jsonl'), lines([user('x'), busy(), busy(), busy(), busy()]).join('\n'));
    const r = main(['--root', root, '--since', '2000-01-01']);
    assert.equal(r.files, 1);
    assert.equal(r.brake.denied, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
