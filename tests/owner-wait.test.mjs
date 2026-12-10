import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collect, formatSummary, parseCli, readLines, reasonOf, replyClass, SHOULD_ASK, summarize, turnOpener, waitsOf, windowOf } from '../tools/owner-wait.mjs';

const T0 = Date.parse('2026-11-20T02:00:00Z');
const at = min => new Date(T0 + min * 6e4).toISOString();
const say = (min, text, extra = []) => JSON.stringify({ type: 'assistant', uuid: `a${min}`, timestamp: at(min), message: { content: [...extra, { type: 'text', text }] } });
const wrap = (ask, labels) => ({ type: 'tool_use', id: `w${ask}`, name: 'mcp__ccd_turn__wrap_up', input: { recap: 'r', ask, actions: labels.map(label => ({ label })) } });
const human = (min, text) => JSON.stringify({ type: 'user', uuid: `u${min}`, timestamp: at(min), origin: { kind: 'human' }, message: { content: [{ type: 'text', text }] } });
const closing = (status, next) => `做完了。\n\n**本次完成**：x\n**当前状态**：〔${status}〕y\n**下一步**：${next}`;

test('收尾等待：到常浩下一条消息为止，回的是第一个按钮算按推荐', () => {
  const lines = [
    human(0, '做这件事'),
    say(5, closing('等你决定', '回复『合并』'), [wrap('PR #1 要合并吗？', ['合并', '先不合并'])]),
    human(35, '合并'),
    say(40, closing('已结束', '本任务已结束，下一步无需任何动作。')),
    human(50, '再看看别的'),
  ];
  const [e, ...rest] = waitsOf(lines, 'f');
  assert.equal(rest.length, 0);
  assert.deepEqual([e.status, e.reason, e.ended, e.replyClass, e.end - e.start], ['等你决定', '合并装机发布', 'owner', 'recommended', 30 * 6e4]);
});

test('被别的会话的消息接走的不算他回的；还没人回的没有结束时间', () => {
  const other = JSON.stringify({ type: 'user', uuid: 'x', timestamp: at(20), origin: { kind: 'session' }, message: { content: [{ type: 'text', text: '子会话回报' }] } });
  const lines = [human(0, 'a'), say(5, closing('等你决定', '回复『按方案改』')), other, say(25, closing('受阻', '等登录，回复『已登录』'))];
  const [first, second] = waitsOf(lines, 'f');
  assert.equal(first.ended, 'other');
  assert.equal(second.end, undefined);
  assert.equal(second.reason, '本人动作');
});

test('问答框：全选第一个选项算按推荐，选了别的算另选', () => {
  const q = { question: '用哪种？', options: [{ label: '甲 (Recommended)' }, { label: '乙' }] };
  const use = JSON.stringify({ type: 'assistant', uuid: 'q', timestamp: at(1), message: { content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: { questions: [q] } }] } });
  const result = pick => JSON.stringify({ type: 'user', uuid: 'r', timestamp: at(9), toolUseResult: { answers: { '用哪种？': pick } }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  assert.equal(waitsOf([use, result('甲 (Recommended)')], 'f')[0].replyClass, 'recommended');
  const e = waitsOf([use, result('乙')], 'f')[0];
  assert.deepEqual([e.replyClass, e.ended, e.end - e.start], ['alternative', 'owner', 8 * 6e4]);
});

test('谁开的头：驿窗侧栏打的字算常浩，驿窗转来的 ChatGPT 回信、工具结果、派单不算', () => {
  const hud = text => ({ type: 'user', origin: { kind: 'plugin', name: 'agent-hud' }, pluginPrompt: { text }, message: { content: 'The agent-hud plugin sent a message:\n…' } });
  assert.deepEqual(turnOpener(hud('开 PR')), { who: 'owner', text: '开 PR' });
  assert.equal(turnOpener(hud('ChatGPT 对「x」的审核意见')).who, 'other');
  assert.equal(turnOpener({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } }), null);
  assert.equal(turnOpener({ type: 'user', entrypoint: 'sdk-cli', origin: { kind: 'human' }, message: { content: '派单' } }).who, 'other');
  assert.equal(turnOpener({ type: 'user', origin: { kind: 'human' }, message: { content: '<system-reminder>x</system-reminder>' } }), null);
});

test('归类：原因按第一个命中的算；回话分推荐、放行、另选、自己说', () => {
  assert.equal(reasonOf('要删数据吗'), '不可撤回或碰外部');
  assert.equal(reasonOf('选哪一版？'), '品味');
  assert.equal(reasonOf('这个改动确认你回一下'), '已定内容');
  // 已定内容整栏算该问（AK215-P2-01）：锁定内容必须等他，关键词分不出档位时不能算进「可以不问」
  for (const q of ['这个改动确认你回一下', '已验收的界面要改，回复「改」', '侧栏说法是你定过的，要改吗']) assert.ok(SHOULD_ASK.has(reasonOf(q)), q);
  assert.equal(reasonOf('按这个计划开工吗'), '其他');
  assert.equal(replyClass('都按推荐', ['a', 'b']), 'recommended');
  assert.equal(replyClass('继续', []), 'release');
  assert.equal(replyClass('b', ['a', 'b']), 'alternative');
  assert.equal(replyClass('不对，换个思路，先查清楚数据从哪来', ['a']), 'own');
});

test('汇总：按窗口、按 uuid 去重，该问和可不问分开，摘要里有每天次数', () => {
  const lines = [
    human(0, 'a'), say(5, closing('等你决定', '回复『合并』'), [wrap('合并吗', ['合并'])]), human(65, '合并'),
    say(70, closing('等你决定', '选哪一版，回复『方案 A』'), [wrap('选哪一版？', ['方案 A', '方案 B'])]), human(80, '方案 B'),
  ];
  const events = [...waitsOf(lines, 'f1'), ...waitsOf(lines, 'f2')];
  const win = windowOf({ days: 1, end: '2026-11-21' });
  const s = summarize(events, win, T0 + 864e5);
  assert.equal(s.answered.count, 2);
  assert.deepEqual([s.avoidable.count, s.avoidable.rubberStampPct, s.avoidable.waitHours], [1, 100, 1]);
  assert.deepEqual([s.shouldAsk.count, s.shouldAsk.rubberStampPct], [1, 0]);
  assert.deepEqual(s.byDay, { '2026-11-20': 2 });
  assert.match(formatSummary(s), /他回过话的等待 2 次（每天 2\.0 次）/);
  assert.equal(summarize(events, windowOf({ days: 1, end: '2026-11-20' })).answered.count, 0);
});

test('逐块读大文件、按修改时间跳过旧文件；参数不认识就报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-owner-wait-'));
  fs.mkdirSync(path.join(root, 'p'));
  const file = path.join(root, 'p', 's.jsonl');
  const lines = [human(0, 'a'), say(5, closing('等你决定', '回复『好』')), human(6, '好')];
  fs.writeFileSync(file, lines.join('\n'));
  assert.deepEqual([...readLines(file, 16)], lines);
  assert.equal(collect({ root, win: { start: 0 } }).events.length, 1);
  assert.equal(collect({ root, win: { start: Date.now() + 1e6 } }).events.length, 0);
  assert.deepEqual(parseCli(['--days', '7', '--json']), { days: 7, json: true });
  assert.throws(() => parseCli(['--nope']), /不认识的参数/);
  assert.throws(() => parseCli(['--days', '0']), /正整数/);
});
