import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
const use = (id = 'tnow') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } });
const tool = (id = 't1') => [
  use(id),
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
    // 真实场景里这次调用的 tool_use 记录在最后；钩子等它出现才判断
    fs.appendFileSync(transcript, `\n${JSON.stringify(use('tnow'))}`);
    return run({ hook_event_name: 'PreToolUse', transcript_path: transcript, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'tnow', ...extra }, { ...env, AGENT_KIT_RESTATE_WAIT_MS: '0' });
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

test('认格式和位置：开头就是「我的理解」，后面跟「三问」和 ①②③（#262 审查 P1-01）', () => {
  assert.equal(hasRestatement(RESTATED), true);
  assert.equal(hasRestatement('我的理解：x\n三问：① a ② b ③ c'), true, '不加粗也行');
  assert.equal(hasRestatement('  > **我的理解**：x\n\n**三问**：\n1. a\n2. b\n3. c'), true, '前面有空白、引用号，三问分行写 1. 2. 3. 也行');
  assert.equal(hasRestatement('**我的理解**：只写了这一项'), false);
  assert.equal(hasRestatement('先说结论：做完了'), false);
  assert.equal(hasRestatement('结论：已经完成修改。\n\n具体变化如下……\n\n我的理解：你希望完成某项修改。\n三问：① a ② b ③ c'), false, '先写结论、末尾补两个标题不算');
  assert.equal(hasRestatement('我的理解：x\n三问：目标就是目标'), false, '三问要有 ①②③ 三项');
  assert.equal(hasRestatement(`我的理解：${'很长'.repeat(1000)}\n三问：① a ② b ③ c`), false, '三问离开头太远不算紧接着');
});

test('被拦过一次后补写的复述在后面那段：照样认，不会锁死', () => {
  assert.equal(pre([owner('改个按钮'), said('好的，我来改。'), said(RESTATED)]), null);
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
    fs.appendFileSync(transcript, `\n${JSON.stringify(use('tnow'))}`);
    const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: transcript, tool_name: 'Bash', tool_input: {}, tool_use_id: 'tnow' }), encoding: 'utf8', env });
    assert.equal(out.status, 0);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim())).sort(), ['event', 'session', 'ts', 'verdict']);
    fs.writeFileSync(path.join(dir, OFF_FILE), '');
    assert.equal(run({ hook_event_name: 'PreToolUse', transcript_path: transcript, tool_use_id: 'tnow' }, env), null);
    const broken = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 会话记录异步写入（#262 审查 P1-02）：钩子运行时记录还没跟上
const later = (file, records, ms) => setTimeout(() => fs.appendFileSync(file, `\n${records.flat().map(r => JSON.stringify(r)).join('\n')}`), ms);
const runAsync = (input, env) => new Promise(resolve => {
  const p = spawn(process.execPath, [HOOK], { env });
  let out = '';
  p.stdout.on('data', d => (out += d));
  p.on('close', () => resolve(out));
  p.stdin.end(JSON.stringify(input));
});

test('记录滞后：复述和这次调用晚 300 毫秒才写进去，等到了再判，不误拦', async () => {
  const { dir, transcript, env } = setup([owner('改个按钮')]);
  try {
    later(transcript, [said(RESTATED), use('tlate')], 300);
    const out = await runAsync({ hook_event_name: 'PreToolUse', transcript_path: transcript, tool_name: 'Bash', tool_input: {}, tool_use_id: 'tlate' }, env);
    assert.equal(out, '', '等到记录跟上，看到复述，放行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记录滞后：没写复述、这次调用晚 300 毫秒才写进去，等到了照样拦', async () => {
  const { dir, transcript, env } = setup([owner('改个按钮')]);
  try {
    later(transcript, [use('tlate2')], 300);
    const out = await runAsync({ hook_event_name: 'PreToolUse', transcript_path: transcript, tool_name: 'Bash', tool_input: {}, tool_use_id: 'tlate2' }, env);
    assert.match(out, /"deny"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记录一直没跟上（连本轮开头都没有）：等满上限判不了，放行并记「判不了」，不瞎拦', () => {
  const { dir, transcript } = setup([]);
  const env = { ...process.env, AGENT_KIT_STATE_DIR: dir, AGENT_KIT_RESTATE_WAIT_MS: '200' };
  try {
    const t0 = Date.now();
    assert.equal(run({ hook_event_name: 'PreToolUse', transcript_path: transcript, tool_name: 'Bash', tool_input: {}, tool_use_id: 'never' }, env), null);
    assert.ok(Date.now() - t0 >= 200, '等满了上限');
    assert.match(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8'), /pass:transcript-lag/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
