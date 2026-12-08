import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasRestatement, LOG_FILE, OFF_FILE, ownerOpened, run } from '../hooks/restate-guard.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'restate-guard.mjs');
const RESTATED = '**我的理解**：你要把按钮改成蓝色，改完在页面上看得到。\n**三问**：① 目标还是手段：目标 ② 原因还是症状：没有 ③ 更值得解决的问题：没有';
const owner = text => ({ type: 'user', origin: { kind: 'human' }, turnOrigin: 'human', entrypoint: 'claude-desktop', message: { content: text } });
const hud = text => ({ type: 'user', origin: { kind: 'plugin', name: 'agent-hud' }, turnOrigin: 'system', pluginPrompt: { text }, message: { content: `The agent-hud plugin sent a message:\n${text}\n\nThis is how Claude Code surfaces …` } });
const said = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const tool = (id = 't1') => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } },
];

function setup(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-restate-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, records.flat().map(r => JSON.stringify(r)).join('\n'));
  return { dir, transcript, env: { ...process.env, AGENT_KIT_STATE_DIR: dir, AGENT_KIT_NO_LOG: '1' } };
}
const pre = (records, extra = {}) => {
  const { dir, transcript, env } = setup(records);
  try {
    return run({ hook_event_name: 'PreToolUse', transcript_path: transcript, tool_name: 'Bash', tool_input: { command: 'ls' }, ...extra }, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const stop = (records, extra = {}) => {
  const { dir, transcript, env } = setup(records);
  try {
    return run({ hook_event_name: 'Stop', transcript_path: transcript, ...extra }, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test('认得出两项：「我的理解」「三问」都要有，加粗与否都行', () => {
  assert.equal(hasRestatement(RESTATED), true);
  assert.equal(hasRestatement('我的理解：x\n三问：y'), true);
  assert.equal(hasRestatement('**我的理解**：只写了这一项'), false);
  assert.equal(hasRestatement('先说结论：做完了'), false);
});

test('谁开的这一轮：常浩在输入框、驿窗侧栏打的字算；驿窗转来的审查回信、通知、claude -p 不算', () => {
  assert.equal(ownerOpened(owner('改个按钮')), true);
  assert.equal(ownerOpened(hud('都按推荐')), true, '驿窗侧栏里常浩打的字');
  assert.equal(ownerOpened(hud('ChatGPT 对「x」的审核意见（第 2 轮）')), false);
  assert.equal(ownerOpened(hud('驿窗接力「x」出错：…')), false);
  assert.equal(ownerOpened(hud('[Agent HUD · 来自 codex] 你好')), false);
  assert.equal(ownerOpened({ type: 'user', origin: { kind: 'task-notification' }, message: { content: 'done' } }), false);
  assert.equal(ownerOpened({ type: 'user', entrypoint: 'sdk-cli', message: { content: '派单' } }), false);
  assert.equal(ownerOpened({ type: 'user', message: { content: '旧记录没有来源字段' } }), true);
  assert.equal(ownerOpened({ type: 'user', isMeta: true, origin: { kind: 'human' }, message: { content: 'x' } }), false);
});

test('动手前没复述：拒绝第一个工具调用', () => {
  const out = pre([owner('改个按钮')]);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /我的理解/);
});

test('先写了复述（同一条回复里文字在前）：放行；之后的工具调用也放行', () => {
  assert.equal(pre([owner('改个按钮'), said(RESTATED)]), null);
  assert.equal(pre([owner('改个按钮'), said(RESTATED), tool('a'), said('继续'), tool('b')]), null);
});

test('只在本轮看：上一轮写过不算这一轮', () => {
  assert.notEqual(pre([owner('一'), said(RESTATED), tool('a'), owner('二')]), null);
});

test('不是常浩亲手发的一轮：不查', () => {
  assert.equal(pre([hud('ChatGPT 对「x」的审核意见（第 3 轮）')]), null);
  assert.equal(stop([hud('ChatGPT 对「x」的审核意见（第 3 轮）'), said('改完了')]), null);
});

test('Stop：整轮没写拦一次；写了、补过一次、Stop 输入里的最后一条写了，都放行', () => {
  assert.equal(stop([owner('这是什么意思'), said('意思是……')])?.decision, 'block');
  assert.equal(stop([owner('这是什么意思'), said(RESTATED)]), null);
  assert.equal(stop([owner('这是什么意思'), said('意思是……')], { stop_hook_active: true }), null);
  assert.equal(stop([owner('这是什么意思')], { last_assistant_message: RESTATED }), null);
});

test('isMeta 提醒、压缩摘要不算新一轮', () => {
  const meta = { type: 'user', isMeta: true, message: { content: 'Stop hook feedback' } };
  assert.equal(pre([owner('改个按钮'), said(RESTATED), meta]), null);
});

test('作为钩子运行：拒绝并写记录（不写正文）；有 off 文件不查；坏输入放行', () => {
  const { dir, transcript } = setup([owner('改个按钮')]);
  const env = { ...process.env, AGENT_KIT_STATE_DIR: dir };
  try {
    const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: transcript, tool_name: 'Bash', tool_input: {} }), encoding: 'utf8', env });
    assert.equal(out.status, 0);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim())).sort(), ['event', 'session', 'ts', 'verdict']);
    fs.writeFileSync(path.join(dir, OFF_FILE), '');
    assert.equal(run({ hook_event_name: 'PreToolUse', transcript_path: transcript }, env), null);
    const broken = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
