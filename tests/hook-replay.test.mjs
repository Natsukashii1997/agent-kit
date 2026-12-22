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

test('回放连败刹车套用真实钩子的读取上限：发出位置在上限之外的失败不算（#255 审查 P2-03 第 3 轮）', () => {
  const pad = call('Read', { text: 'z'.repeat(3000) });
  const recs = lines([user('x'), busy(), busy(), busy(), pad, busy()]);
  assert.equal(replayBrake(recs).denied, 1, '默认 64MB 内都看得到，第 4 次失败被拦');
  assert.equal(replayBrake(recs, { maxBytes: 2000 }).denied, 0, '上限 2000 字节时早先三次在范围外，和真实钩子一样放行');
});

test('回放收尾检查：每轮只看最后一条助手文字，只数〔已结束〕，不跨会话去重（#255 审查 P2-03 第 2 轮）', () => {
  assert.deepEqual(replayEnded(lines([user('a'), ended('线上未验证。'), user('b'), ended('都验过了。'), user('c'), ended('线上未验证。')])), { ended: 3, blocked: 2 });
  assert.deepEqual(replayEnded(lines([user('a'), ended('线上未验证。'), ended('补完了，都验过了。')])), { ended: 1, blocked: 0 }, '同一轮中间那条不算，真实钩子只看最后一条');
  const one = lines([user('a'), ended('线上未验证。')]);
  assert.equal(replayEnded(one).blocked + replayEnded(one).blocked, 2, '两个会话用同样的收尾模板，各算各的');
});

test('整体跑一遍：按目录找会话记录，跳过 subagents，只出计数', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-replay-'));
  try {
    fs.mkdirSync(path.join(root, 'p', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(root, 'p', 'a.jsonl'), lines([user('x'), busy(), busy(), busy(), busy()]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'subagents', 'b.jsonl'), lines([user('x'), busy(), busy(), busy(), busy()]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'c.jsonl'), lines([user('a'), ended('线上未验证。')]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'd.jsonl'), lines([user('a'), ended('线上未验证。')]).join('\n'));
    const r = main(['--root', root, '--since', '2000-01-01']);
    assert.equal(r.files, 3);
    assert.equal(r.brake.denied, 1);
    assert.deepEqual(r.ended, { ended: 2, blocked: 2 }, '两份会话收尾一模一样，各算各的');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('回放改动清单检查：按轮判，改过稿子没列清单的才算会拦（#305）', async () => {
  const { replayChangeList } = await import('../tools/hook-replay.mjs');
  const edit = (file, id) => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: file } }] } }, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }];
  const records = [
    user('a'), ...edit('/p/a.html', 'e1'), ended('都验过了。'),
    user('b'), ...edit('/p/a.html', 'e2'), { type: 'assistant', message: { content: [{ type: 'text', text: '本轮改动：标题改大\n**本次完成**：x\n**当前状态**：〔已结束〕y\n**下一步**：无' }] } },
    user('c'), ended('都验过了。'),
    user('d'), ...edit('/p/a.html', 'e3'), { type: 'assistant', message: { content: [{ type: 'text', text: '改好了' }] } },
  ];
  assert.deepEqual(replayChangeList(lines(records)), { closings: 3, edited: 2, blocked: 1 });
});
