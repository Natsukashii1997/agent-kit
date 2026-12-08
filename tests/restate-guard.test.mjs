import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasRestatement, loadState, LOG_FILE, MARK, OFF_FILE, ownerOpened, restatedIn, run, shownText } from '../hooks/restate-guard.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'restate-guard.mjs');
const RESTATED = '**我的理解**：你要把按钮改成蓝色，改完在页面上看得到。\n**三问**：① 目标还是手段：目标 ② 原因还是症状：没有 ③ 更值得解决的问题：没有';
const owner = (text, promptId = 'p') => ({ type: 'user', promptId, origin: { kind: 'human' }, turnOrigin: 'human', entrypoint: 'claude-desktop', message: { content: text } });
const hud = (text, promptId = 'p') => ({ type: 'user', promptId, origin: { kind: 'plugin', name: 'agent-hud' }, turnOrigin: 'system', pluginPrompt: { text }, message: { content: `The agent-hud plugin sent a message:\n${text}\n\nThis is how Claude Code surfaces …` } });
const said = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const tool = (id = 't1', result = 'ok', isError = false) => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }] } },
];
const denied = (id = 'td') => tool(id, `${MARK}，agent-kit#261）：…`, true);

function setup(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-restate-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, records.flat().map(r => JSON.stringify(r)).join('\n'));
  return { dir, transcript, env: { ...process.env, AGENT_KIT_STATE_DIR: dir, AGENT_KIT_NO_LOG: '1', AGENT_KIT_RESTATE_WAIT_MS: '0' } };
}
const hook = (records, input, before) => {
  const { dir, transcript, env } = setup(records);
  try {
    if (before) before(dir, env);
    return run({ session_id: 's', prompt_id: 'p', transcript_path: transcript, ...input }, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const pre = (records, extra, before) => hook(records, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, tool_use_id: 'tnow', ...extra }, before);
const stop = (records, extra, before) => hook(records, { hook_event_name: 'Stop', ...extra }, before);
const display = (dir, env, message_id, delta, index = 0, final = true, prompt_id = 'p') => run({ hook_event_name: 'MessageDisplay', session_id: 's', prompt_id, message_id, index, final, delta }, env);

test('格式和位置：第一段开头是「我的理解」，「三问」在第一段或紧接的第二段开头，①②③ 都在三问那段（#262 审查 P1-01）', () => {
  assert.equal(hasRestatement(RESTATED), true);
  assert.equal(hasRestatement('我的理解：x\n三问：① a ② b ③ c'), true, '不加粗也行');
  assert.equal(hasRestatement('  > **我的理解**：x\n\n**三问**：\n1. a\n2. b\n3. c'), true, '三问是紧接的第二段、分行 1. 2. 3. 也行');
  assert.equal(hasRestatement('**我的理解**：只写了这一项'), false);
  assert.equal(hasRestatement('先说结论：做完了'), false);
  assert.equal(hasRestatement('结论：已经完成修改。\n\n具体变化如下……\n\n我的理解：你希望完成某项修改。\n三问：① a ② b ③ c'), false, '先写结论、末尾补两项不算');
  assert.equal(hasRestatement('我的理解：x\n三问：目标就是目标'), false, '三问要有 ①②③');
  assert.equal(hasRestatement('我的理解：你希望修改页面。\n\n这里先写一大段其他说明……\n\n三问：① 目标还是手段？\n\n下面先写正文……\n\n② 原因还是症状？\n③ 更值得解决的问题？'), false, '三问隔了一段正文、①②③ 跨段落不算（审查第 2 轮例子）');
  assert.equal(hasRestatement('我的理解：x\n三问：① a\n\n正文\n\n② b ③ c'), false, '①②③ 要在同一段');
});

test('第一段不是复述：没被拦过时后面补的不算；只认拦了之后新写的（#262 审查 P1-01 第 2、3 轮）', () => {
  assert.equal(restatedIn(['结论：已经完成。', RESTATED], null), false, '没拦过');
  assert.equal(restatedIn(['结论：已经完成。', RESTATED], 1), true, '拦的时候只有第一段，复述是之后新写的');
  assert.equal(restatedIn(['结论：已经完成。', RESTATED], 2), false, '拦之前复述那段就已经在了，不算补写');
  assert.notEqual(pre([owner('改个按钮'), said('结论：已经完成。'), said(RESTATED)]), null, '没被拦过：照样拦');
  assert.equal(pre([owner('改个按钮'), said('好的我来改'), denied(), said(RESTATED)]), null, '被拦过之后补写：放行');
  assert.notEqual(pre([owner('改个按钮'), said('结论：已经完成。'), said(RESTATED), denied()]), null, '审查第 3 轮反例：拦之前就有的合格段落、拦后没新写，再调用照样拦');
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

test('动手前没复述：拒绝；先写了（会话记录里看得到）：放行，之后的调用也放行', () => {
  const out = pre([owner('改个按钮')]);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /我的理解/);
  assert.equal(pre([owner('改个按钮'), said(RESTATED)]), null);
  assert.equal(pre([owner('改个按钮'), said(RESTATED), tool('a'), said('继续'), tool('b')]), null);
});

test('会话记录还没跟上（实测 PreToolUse 时记录可能落后）：MessageDisplay 记下的文字照样算（#262 审查 P1-02）', () => {
  assert.equal(pre([owner('改个按钮')], {}, (dir, env) => display(dir, env, 'm1', RESTATED)), null, '记录里没有复述，状态里有：放行');
  assert.notEqual(pre([owner('改个按钮')], {}, (dir, env) => display(dir, env, 'm1', '好的我来改')), null, '状态里第一段不是复述：拦');
  assert.equal(pre([owner('改个按钮')], {}, (dir, env) => {
    display(dir, env, 'm1', '**我的理解**：你要把按钮改成蓝色。\n', 0, false);
    display(dir, env, 'm1', '**三问**：① 目标 ② 没有 ③ 没有', 1, true);
  }), null, '分批显示的文字按顺序拼起来再判');
  assert.notEqual(pre([owner('改个按钮', 'other')], { prompt_id: 'other' }, (dir, env) => display(dir, env, 'm1', RESTATED)), null, '只认同一个 prompt_id：别的 prompt 记下的复述不算');
});

test('桌面交互模式分批显示：按 index 拼，乱序照样拼对，最后一批空 delta 不影响；中间缺批只用缺口前面的（#262 审查 P1-02 第 3 轮）', () => {
  const head = '**我的理解**：你要把按钮改成蓝色。\n';
  const three = '**三问**：① 目标 ② 没有 ③ 没有';
  assert.equal(pre([owner('改个按钮')], {}, (dir, env) => {
    display(dir, env, 'm1', head, 0, false);
    display(dir, env, 'm1', three, 1, false);
    display(dir, env, 'm1', '', 2, true);
  }), null, '顺序到达');
  assert.equal(pre([owner('改个按钮')], {}, (dir, env) => {
    display(dir, env, 'm1', three, 1, false);
    display(dir, env, 'm1', head, 0, false);
  }), null, '乱序到达');
  assert.notEqual(pre([owner('改个按钮')], {}, (dir, env) => {
    display(dir, env, 'm1', head, 0, false);
    display(dir, env, 'm1', three, 2, true);
  }), null, '缺了第 1 批：只用第 0 批，三问不全，不算');
  assert.equal(shownText({ parts: ['a', 'b', , 'd'] }), 'ab');
});

test('这一轮是不是常浩发的，按 prompt_id 找那条消息；记录落后时等它写进来，不拿上一轮凑数（#262 审查 P1-02 第 3 轮）', async () => {
  const runAsync = (input, env) => new Promise(resolve => {
    const p = spawn(process.execPath, [HOOK], { env });
    let out = '';
    p.stdout.on('data', d => (out += d));
    p.on('close', () => resolve(out));
    p.stdin.end(JSON.stringify(input));
  });
  const later = (file, records, ms) => setTimeout(() => fs.appendFileSync(file, `\n${records.map(r => JSON.stringify(r)).join('\n')}`), ms);
  const base = { hook_event_name: 'PreToolUse', session_id: 's', prompt_id: 'pnew', tool_name: 'Bash', tool_input: {} };
  {
    const { dir, transcript, env } = setup([hud('ChatGPT 对「x」的审核意见', 'pold')]);
    try {
      later(transcript, [owner('改个按钮', 'pnew')], 300);
      assert.match(await runAsync({ ...base, transcript_path: transcript }, { ...env, AGENT_KIT_RESTATE_WAIT_MS: '2000' }), /"deny"/, '上一轮是驿窗回信、这一轮常浩的消息晚到：等到后照样拦，不静默放行');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    const { dir, transcript, env } = setup([owner('上一轮', 'pold')]);
    try {
      later(transcript, [hud('ChatGPT 对「x」的审核意见', 'pnew')], 300);
      assert.equal(await runAsync({ ...base, transcript_path: transcript }, { ...env, AGENT_KIT_RESTATE_WAIT_MS: '2000' }), '', '上一轮是常浩、这一轮是驿窗回信晚到：不误拦');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    const { dir, transcript } = setup([owner('上一轮', 'pold')]);
    try {
      const env = { ...process.env, AGENT_KIT_STATE_DIR: dir, AGENT_KIT_RESTATE_WAIT_MS: '200' };
      assert.equal(run({ ...base, transcript_path: transcript }, env), null, '等满了也没出现：判不了，放行');
      assert.match(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8'), /pass:prompt-not-in-transcript/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('拦过一次会记进状态：之后显示的另起一段复述算数', () => {
  const { dir, transcript, env } = setup([owner('改个按钮')]);
  try {
    const input = { session_id: 's', prompt_id: 'p', transcript_path: transcript, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} };
    display(dir, env, 'm1', '好的我来改');
    assert.notEqual(run(input, env), null);
    assert.equal(loadState(dir, 's').prompts.p.deniedAt, 1, '拦的时候已有 1 段');
    display(dir, env, 'm2', RESTATED);
    assert.equal(run(input, env), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('只在本轮看：上一轮写过不算这一轮', () => {
  assert.notEqual(pre([owner('一', 'p1'), said(RESTATED), tool('a'), owner('二', 'p')]), null);
});

test('不是常浩亲手发的一轮：不查', () => {
  assert.equal(pre([hud('ChatGPT 对「x」的审核意见（第 3 轮）')]), null);
  assert.equal(stop([hud('ChatGPT 对「x」的审核意见（第 3 轮）'), said('改完了')]), null);
});

test('Stop：整轮没写拦一次；写了、补过一次放行；记录没跟上时看 last_assistant_message', () => {
  assert.equal(stop([owner('这是什么意思'), said('意思是……')])?.decision, 'block');
  assert.equal(stop([owner('这是什么意思'), said(RESTATED)]), null);
  assert.equal(stop([owner('这是什么意思'), said('意思是……')], { stop_hook_active: true }), null);
  assert.equal(stop([owner('这是什么意思')], { last_assistant_message: RESTATED }), null, '记录里还没文字，最后一条就是第一段');
  assert.equal(stop([owner('这是什么意思'), said('意思是……')], { last_assistant_message: RESTATED })?.decision, 'block', '第一段不是复述、又没被拦过，最后补的不算');
});

test('isMeta 提醒、压缩摘要不算新一轮', () => {
  const meta = { type: 'user', isMeta: true, message: { content: 'Stop hook feedback' } };
  assert.equal(pre([owner('改个按钮'), said(RESTATED), meta]), null);
});

test('作为钩子运行：拒绝并写记录（不写正文）；状态文件仅本人可读；有 off 文件不查；坏输入放行', () => {
  const { dir, transcript } = setup([owner('改个按钮')]);
  const env = { ...process.env, AGENT_KIT_STATE_DIR: dir, AGENT_KIT_RESTATE_WAIT_MS: '0' };
  try {
    const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', prompt_id: 'p', transcript_path: transcript, tool_name: 'Bash', tool_input: {}, tool_use_id: 't' }), encoding: 'utf8', env });
    assert.equal(out.status, 0);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim())).sort(), ['event', 'session', 'ts', 'verdict']);
    assert.equal(fs.statSync(path.join(dir, 'restate-guard', 's.json')).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(dir, OFF_FILE), '');
    assert.equal(run({ hook_event_name: 'PreToolUse', transcript_path: transcript }, env), null);
    const broken = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
