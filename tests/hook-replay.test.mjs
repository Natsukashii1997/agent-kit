import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, replayChangeList, replayEnded } from '../tools/hook-replay.mjs';

const user = text => ({ type: 'user', message: { content: text } });
const lines = records => records.flat().map(r => JSON.stringify(r));
const ended = done => ({ type: 'assistant', message: { content: [{ type: 'text', text: `**本次完成**：${done}\n**当前状态**：〔已结束〕x\n**下一步**：无` }] } });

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
    fs.writeFileSync(path.join(root, 'p', 'a.jsonl'), lines([user('x'), ended('都验过了。')]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'subagents', 'b.jsonl'), lines([user('x'), ended('都验过了。')]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'c.jsonl'), lines([user('a'), ended('线上未验证。')]).join('\n'));
    fs.writeFileSync(path.join(root, 'p', 'd.jsonl'), lines([user('a'), ended('线上未验证。')]).join('\n'));
    const r = main(['--root', root, '--since', '2000-01-01']);
    assert.equal(r.files, 3);
    assert.deepEqual(r.ended, { ended: 3, blocked: 2 }, '两份会话收尾一模一样，各算各的');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('回放改动清单检查：按轮判，改过稿子没列清单的才算会拦（#305）', () => {
  const edit = (file, id) => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: file } }] } }, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }];
  const records = [
    user('a'), ...edit('/p/a.html', 'e1'), ended('都验过了。'),
    user('b'), ...edit('/p/a.html', 'e2'), { type: 'assistant', message: { content: [{ type: 'text', text: '本轮改动：标题改大\n**本次完成**：x\n**当前状态**：〔已结束〕y\n**下一步**：无' }] } },
    user('c'), ended('都验过了。'),
    user('d'), ...edit('/p/a.html', 'e3'), { type: 'assistant', message: { content: [{ type: 'text', text: '改好了' }] } },
  ];
  assert.deepEqual(replayChangeList(lines(records)), { closings: 3, edited: 2, blocked: 1 });
});
