import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasRestatement, LOG_FILE, OFF_FILE, ownerOpened, promptFromOwner, REMINDER, run } from '../hooks/restate-guard.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'restate-guard.mjs');
const RESTATED = '**我的理解**：你要把按钮改成蓝色，改完在页面上看得到。\n**三问**：① 目标还是手段：目标 ② 原因还是症状：没有 ③ 更值得解决的问题：没有';
const owner = (text, promptId = 'p') => ({ type: 'user', promptId, origin: { kind: 'human' }, turnOrigin: 'human', entrypoint: 'claude-desktop', message: { content: text } });
const hud = (text, promptId = 'p') => ({ type: 'user', promptId, origin: { kind: 'plugin', name: 'agent-hud' }, turnOrigin: 'system', pluginPrompt: { text }, message: { content: `The agent-hud plugin sent a message:\n${text}\n\nThis is how Claude Code surfaces …` } });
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
const hook = (records, input) => {
  const { dir, transcript, env } = setup(records);
  try {
    return run({ session_id: 's', prompt_id: 'p', transcript_path: transcript, ...input }, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const stop = (records, extra) => hook(records, { hook_event_name: 'Stop', ...extra });

test('格式：一段以「我的理解」开头，「三问」在这一段或紧接的下一段开头，①②③ 都在三问那段；Stop 补查宽松，不管是第几段', () => {
  assert.equal(hasRestatement(RESTATED), true);
  assert.equal(hasRestatement('我的理解：x\n三问：① a ② b ③ c'), true, '不加粗也行');
  assert.equal(hasRestatement('  > **我的理解**：x\n\n**三问**：\n1. a\n2. b\n3. c'), true, '三问是紧接的下一段、分行 1. 2. 3. 也行');
  assert.equal(hasRestatement('先说一句废话。\n\n' + RESTATED), true, '前面有别的段落也行（收尾补查宽松）');
  assert.equal(hasRestatement('**我的理解**：只写了这一项'), false);
  assert.equal(hasRestatement('先说结论：做完了'), false);
  assert.equal(hasRestatement('我的理解：x\n三问：目标就是目标'), false, '三问要有 ①②③');
  assert.equal(hasRestatement('我的理解：你希望修改页面。\n\n这里先写一大段其他说明……\n\n三问：① 目标还是手段？\n\n下面先写正文……\n\n② 原因还是症状？\n③ 更值得解决的问题？'), false, '三问隔了一段正文、①②③ 跨段落不算');
  assert.equal(hasRestatement('结论：已经完成修改。我的理解：你希望完成某项修改。三问：① a ② b ③ c'), false, '复述要在段首，夹在句子里不算');
});

test('谁开的这一轮（看会话记录）：常浩在输入框、驿窗侧栏打的字算；驿窗转来的审查回信、通知、claude -p 不算', () => {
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

test('开工提醒（UserPromptSubmit）：常浩的消息注入提醒；驿窗转来的回信、后台通知不注入；认不出的多提醒无害', () => {
  const out = run({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt_id: 'p', prompt: '改个按钮' }, { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_STATE_DIR: os.tmpdir() });
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.equal(out.hookSpecificOutput.additionalContext, REMINDER);
  const submit = prompt => run({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt_id: 'p', prompt }, { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_STATE_DIR: os.tmpdir() });
  assert.equal(submit('ChatGPT 对「x」的审核意见（第 2 轮）'), null, '驿窗转来的回信：走完整钩子也不注入');
  assert.equal(submit('<task-notification>\n<task-id>x</task-id>'), null);
  assert.match(REMINDER, /写完紧接着做[\s\S]*我的理解[\s\S]*三问/);
  assert.equal(promptFromOwner('改个按钮'), true);
  assert.equal(promptFromOwner('ChatGPT 对「x」的审核意见（第 2 轮）'), false);
  assert.equal(promptFromOwner('驿窗接力「x」出错：…'), false);
  assert.equal(promptFromOwner('[Agent HUD · 来自 codex] 你好'), false);
  assert.equal(promptFromOwner('The agent-hud plugin sent a message:\nChatGPT 对「x」的审核意见\n\nThis is how Claude Code surfaces a prompt'), false, '带外壳的转发也认');
  assert.equal(promptFromOwner('The agent-hud plugin sent a message:\n先停\n\nThis is how Claude Code surfaces a prompt'), true, '驿窗侧栏里常浩打的字');
  assert.equal(promptFromOwner('<task-notification>\n<task-id>x</task-id>'), false);
  assert.equal(promptFromOwner('  '), false);
});

test('任何时候不在中途拦工具调用：PreToolUse、MessageDisplay 都静默放行，哪怕这一轮是常浩发的、一个字没写', () => {
  const records = [owner('改个按钮'), ...tool('a'), ...tool('b'), ...tool('c')];
  for (const event of ['PreToolUse', 'MessageDisplay', 'PostToolUse', 'SessionStart', 'SubagentStop']) {
    assert.equal(hook(records, { hook_event_name: event, tool_name: 'Bash', tool_input: {}, delta: '好的', message_id: 'm', index: 0, final: true }), null, event);
  }
});

test('Stop：常浩发的一轮整轮没写复述，拦一次；写了（哪一段都行）放行', () => {
  const out = stop([owner('这是什么意思'), said('意思是……')]);
  assert.equal(out?.decision, 'block');
  assert.match(out.reason, /我的理解[\s\S]*三问/);
  assert.equal(stop([owner('这是什么意思'), said(RESTATED)]), null);
  assert.equal(stop([owner('改个按钮'), said('好的我来改'), ...tool('a'), said(RESTATED), ...tool('b'), said('改完了')]), null, '中途补写也行：开工时没写、后面写了，收尾不再拦');
  assert.equal(stop([owner('改个按钮'), said(RESTATED), ...tool('a'), said('改完了')]), null);
});

test('Stop：只拦一次，stop_hook_active 放行，不锁死', () => {
  assert.equal(stop([owner('这是什么意思'), said('意思是……')], { stop_hook_active: true }), null);
});

test('Stop：会话记录异步写、落后时，输入里的 last_assistant_message 也算', () => {
  assert.equal(stop([owner('这是什么意思')], { last_assistant_message: RESTATED }), null, '记录里还没文字，最后一条就是复述');
  assert.equal(stop([owner('这是什么意思'), said('先说一句')], { last_assistant_message: RESTATED }), null, '记录落后一条：最后一条里有复述也算，不误拦');
  assert.equal(stop([owner('这是什么意思'), said('意思是……')], { last_assistant_message: '意思是……' })?.decision, 'block');
});

test('Stop：不是常浩亲手发的一轮不查；只看本轮，上一轮写过不算；找不到本轮开头判不了就放行', () => {
  assert.equal(stop([hud('ChatGPT 对「x」的审核意见（第 3 轮）'), said('改完了')]), null);
  assert.equal(stop([{ type: 'user', origin: { kind: 'task-notification' }, message: { content: 'done' } }, said('收到')]), null);
  assert.equal(stop([owner('一', 'p1'), said(RESTATED), ...tool('a'), owner('二', 'p'), said('好的')])?.decision, 'block', '上一轮写过不算这一轮');
  assert.equal(stop([owner('上一轮', 'pold'), said('好的')]), null, '按 prompt_id 找不到本轮开头那条：不拿上一轮凑数，放行');
  assert.equal(stop([owner('上一轮', 'pold'), said('好的')], { prompt_id: undefined }), null, '输入里没有 prompt_id：判不了本轮是谁开的，放行，不退回最近一轮（审查 P2-03）');
  assert.equal(stop([owner('一', 'p1'), said('好的')], { prompt_id: '' }), null);
  assert.equal(stop([{ type: 'user', message: { content: '旧记录没有 promptId' } }, said('好的')], { prompt_id: undefined }), null, '记录里的用户消息也没有 promptId：两边都是 undefined 不能当成对上了');
});

test('isMeta 提醒、压缩摘要不算新一轮', () => {
  const meta = { type: 'user', isMeta: true, message: { content: 'Stop hook feedback' } };
  assert.equal(stop([owner('改个按钮'), said(RESTATED), meta, said('收到')]), null);
});

test('作为钩子运行：收尾拦并写记录（不写正文）；有 off 文件不查；坏输入放行', () => {
  const { dir, transcript } = setup([owner('改个按钮'), said('好的')]);
  const env = { ...process.env, AGENT_KIT_STATE_DIR: dir };
  try {
    const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's', prompt_id: 'p', transcript_path: transcript, last_assistant_message: '好的' }), encoding: 'utf8', env });
    assert.equal(out.status, 0);
    assert.equal(JSON.parse(out.stdout).decision, 'block');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim())).sort(), ['event', 'session', 'ts', 'verdict']);
    fs.writeFileSync(path.join(dir, OFF_FILE), '');
    assert.equal(run({ hook_event_name: 'Stop', transcript_path: transcript }, env), null);
    assert.equal(run({ hook_event_name: 'UserPromptSubmit', prompt: '改个按钮' }, env), null, 'off 文件连开工提醒也关');
    const broken = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
