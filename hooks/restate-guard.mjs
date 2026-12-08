// 先复述再动手（只装 Claude Code，agent-kit#261）：全局第 13 节，回常浩亲手发的每条消息，答复第一段固定写
// 「我的理解」「三问」两项，写完接着做、不停下等确认。常浩 2026-12-08 定「这个写死」，所以由机器查：
//   PreToolUse：这一轮是常浩亲手发的消息开的头，而本轮还没有哪段助手文字同时写了这两项，就拒绝这次调用，
//     让模型先写复述再动手（同一条回复里文字在工具调用前面就算写过）。
//   Stop：这一轮整轮都没写（纯问答没调工具时 PreToolUse 管不到），拦一次；stop_hook_active 时放行。
// 「常浩亲手发的」：桌面输入框（origin.kind=human，旧记录没有 origin 的按真人算）和驿窗侧栏里他打的字；
//   驿窗转来的 ChatGPT 审查回信、接力出错通知、别的 agent 经驿窗发来的话，应用代发的事件、后台任务通知、
//   claude -p 和定时任务（entrypoint=sdk-cli）都不算（口径同 session-retro 的 claude_channel）。
// 只读会话记录，不调模型、不外发。出任何错都静默放行。状态目录里有 restate-guard.off 就整个不查。
// AGENT_KIT_NO_LOG=1 不写记录（记录只有时间、会话、事件和结论，不写正文）。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readBackward, readStdin, stateDir } from './lib/common.mjs';

export const OFF_FILE = 'restate-guard.off';
export const LOG_FILE = 'restate-guard.jsonl';
const UNDERSTAND = /我的理解\**\s*[：:]/;
const THREE = /三问\**\s*[：:]/;
// 驿窗侧栏这一路里不是常浩打的
const HUD_RELAY = /^(?:ChatGPT 对「|驿窗接力「[^」]*」出错|\[Agent HUD · 来自 )/;
const HUD_WRAPPER = /^The agent-hud plugin sent a message:\n([\s\S]*?)\n\nThis is how Claude Code surfaces/;

function userText(d) {
  const c = d.message?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter(x => x?.type === 'text').map(x => x.text || '').join('\n') : '';
}

// 这一轮的开头是不是常浩亲手发的
export function ownerOpened(d) {
  if (!isTurnStart(d) || d.entrypoint === 'sdk-cli') return false;
  const origin = d.origin;
  if (origin && typeof origin === 'object') {
    if (origin.kind === 'human') return true;
    if (origin.kind === 'plugin' && origin.name === 'agent-hud') {
      const text = typeof d.pluginPrompt?.text === 'string' ? d.pluginPrompt.text : (userText(d).match(HUD_WRAPPER)?.[1] || '');
      return !HUD_RELAY.test(text.trim());
    }
    return false;
  }
  if (origin !== undefined) return false;
  return d.turnOrigin === undefined || d.turnOrigin === 'human';
}

export const hasRestatement = text => UNDERSTAND.test(text) && THREE.test(text);

const parseRecord = line => (line.includes('"user"') || line.includes('"text"') ? parseJson(line) : null);

// 本轮的情况：{ owner: 开头是常浩亲手发的, restated: 本轮已有助手文字写了两项 }；找不到开头返回 null
export function turnState(records) {
  let start = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.type === 'user' && isTurnStart(records[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  let restated = false;
  for (const d of records.slice(start + 1)) {
    if (!d || d.isSidechain || d.type !== 'assistant') continue;
    for (const x of d.message?.content || []) if (x?.type === 'text' && hasRestatement(x.text || '')) restated = true;
  }
  return { owner: ownerOpened(records[start]), restated };
}

function log(dir, entry, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${JSON.stringify(entry)}\n`);
  } catch {}
}

const REASON = [
  '先复述再动手（全局第 13 节，agent-kit#261）：这一轮是常浩亲手发的消息，答复第一段要先写这两项，再调用工具或往下写：',
  '**我的理解**：用你自己的话说他要的结果、要解决的问题、怎样算做到',
  '**三问**：① 目标还是手段：… ② 原因还是症状：… ③ 更值得解决的问题：…（没有写「没有」）',
  '写完接着做，不停下等他确认。小事每项一句即可。',
].join('\n');

export function run(input, env = process.env) {
  if (!input?.transcript_path) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  if (!fs.existsSync(input.transcript_path)) return null;
  const stop = input.hook_event_name === 'Stop';
  if (stop && input.stop_hook_active) return null;
  // Stop 时最后一条消息可能还没写进记录，先看 Stop 输入里的
  if (stop && hasRestatement(String(input.last_assistant_message || ''))) return null;
  let state = null;
  readBackward(input.transcript_path, parseRecord, records => (state = turnState(records)) !== null);
  if (!state?.owner || state.restated) return null;
  log(dir, { ts: new Date().toISOString(), session: input.session_id || null, event: stop ? 'Stop' : 'PreToolUse', verdict: 'block' }, env);
  if (stop) return { decision: 'block', reason: `${REASON}\n这一轮已经答完却没写：把这两项补在答复最前面，再把答复原样重发一遍。` };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON } };
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
