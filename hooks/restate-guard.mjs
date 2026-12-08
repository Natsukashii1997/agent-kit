// 先复述再动手（只装 Claude Code，agent-kit#261）：全局第 13 节，回常浩亲手发的每条消息，答复第一段固定写
// 「我的理解」「三问」两项，写完接着做、不停下等确认。常浩 2026-12-08 定「这个写死」，所以由机器查：
//   PreToolUse：这一轮是常浩亲手发的消息开的头，而本轮还没有哪段助手文字同时写了这两项，就拒绝这次调用，
//     让模型先写复述再动手（同一条回复里文字在工具调用前面就算写过）。
//   Stop：这一轮整轮都没写（纯问答没调工具时 PreToolUse 管不到），拦一次；stop_hook_active 时放行。
// 「常浩亲手发的」：桌面输入框（origin.kind=human，旧记录没有 origin 的按真人算）和驿窗侧栏里他打的字；
//   驿窗转来的 ChatGPT 审查回信、接力出错通知、别的 agent 经驿窗发来的话，应用代发的事件、后台任务通知、
//   claude -p 和定时任务（entrypoint=sdk-cli）都不算（口径同 session-retro 的 claude_channel）。
// 会话记录是异步写的：PreToolUse 先等这次调用的 tool_use_id 出现在记录里（最多 WAIT_MS），等不到就放行并记「判不了」；
//   Stop 先看输入里的 last_assistant_message。所以这是尽力检查，不是绝对保证（#262 审查 P1-02）。
// 只读会话记录，不调模型、不外发。出任何错都静默放行。状态目录里有 restate-guard.off 就整个不查。
// AGENT_KIT_NO_LOG=1 不写记录（记录只有时间、会话、事件和结论，不写正文）。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readBackward, readStdin, stateDir } from './lib/common.mjs';

export const OFF_FILE = 'restate-guard.off';
export const LOG_FILE = 'restate-guard.jsonl';
// 一段文字开头就是「我的理解：」（允许前面有空白、加粗、引用号），之后 1500 字内有「三问：」，三问后面有 ①②③（或分行的 1. 2. 3.）。
// 先写结论、末尾再补两个标题的不算（#262 审查 P1-01）。只查格式和位置，复述得对不对机器判不了
const LEAD = /^\s*(?:[>#*\-•]\s*)*我的理解\**\s*[：:]/;
const THREE = /三问\**\s*[：:]/;
const ITEMS = /①[\s\S]*②[\s\S]*③|(?:^|\n)\s*1[.、．][\s\S]*\n\s*2[.、．][\s\S]*\n\s*3[.、．]/;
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

export function hasRestatement(text) {
  const t = String(text || '');
  if (!LEAD.test(t)) return false;
  const head = t.slice(0, 1500);
  const at = head.search(THREE);
  return at >= 0 && ITEMS.test(t.slice(at, at + 1500));
}

const parseRecord = line => (line.includes('"user"') || line.includes('"text"') ? parseJson(line) : null);

// 本轮的情况：{ owner: 开头是常浩亲手发的, restated: 本轮已有一段助手文字以这两项开头 }；找不到开头返回 null。
// 认本轮任何一段，不只认第一段：被拦过一次后模型新写的复述在后面，只认第一段就永远过不去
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

export const WAIT_MS = 3000;
const waitMs = env => {
  const n = Number(env.AGENT_KIT_RESTATE_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : WAIT_MS;
};
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 会话记录末尾 4 MB 里出现了这段文字没有；每 100 毫秒看一次，最多等 ms 毫秒
export function waitFor(file, needle, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, 4 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        if (buf.includes(needle)) return true;
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
    if (Date.now() >= deadline) return false;
    pause(100);
  }
}

export function run(input, env = process.env) {
  if (!input?.transcript_path) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  if (!fs.existsSync(input.transcript_path)) return null;
  const stop = input.hook_event_name === 'Stop';
  if (stop && input.stop_hook_active) return null;
  // Stop 时最后一条消息可能还没写进记录，先看 Stop 输入里的
  if (stop && hasRestatement(String(input.last_assistant_message || ''))) return null;
  const event = stop ? 'Stop' : 'PreToolUse';
  // 会话记录是异步写的，可能落后于对话（Claude Code 钩子文档「Common input fields」）。PreToolUse 先等这次调用的
  // tool_use_id 出现在记录里：同一条回复里文字写在工具调用前面（本机会话记录里观察到的顺序，文档没写这个保证），
  // 它出现了，前面的文字和这一轮的开头也都在了。等不到就判不了，放行并记一笔，不瞎拦（#262 审查 P1-02）
  if (!stop) {
    if (!input.tool_use_id) return null;
    if (!waitFor(input.transcript_path, input.tool_use_id, waitMs(env))) {
      log(dir, { ts: new Date().toISOString(), session: input.session_id || null, event, verdict: 'pass:transcript-lag' }, env);
      return null;
    }
  }
  let state = null;
  readBackward(input.transcript_path, parseRecord, records => (state = turnState(records)) !== null);
  if (!state?.owner || state.restated) return null;
  log(dir, { ts: new Date().toISOString(), session: input.session_id || null, event, verdict: 'block' }, env);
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
