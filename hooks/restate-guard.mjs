// 先复述再动手（只装 Claude Code，agent-kit#261）：全局第 13 节，回常浩亲手发的每条消息，答复第一段固定写
// 「我的理解」「三问」两项，写完接着做、不停下等确认。常浩 2026-12-08 定「这个写死」，所以由机器查。
//
// 三个事件：
//   MessageDisplay：助手文字显示时，按 session_id + prompt_id 把这条消息的文字记进状态目录（不拦，只记）。
//   PreToolUse：这一轮是常浩亲手发的消息开的头，而本轮第一段助手文字不是以这两项开头，就拒绝这次调用。
//     被拒过一次后，后面另起一段以这两项开头的也算（不然补写永远过不去）；没被拒过时后面补的不算。
//   Stop：整轮都没写（纯问答没调工具），拦一次；stop_hook_active 时放行。
// 文字从哪看：状态目录里 MessageDisplay 记下的（实测在 PreToolUse 前约 60ms 触发、带同一个 prompt_id），
//   和会话记录里的（会话记录异步写、可能落后，见 Claude Code 钩子文档「Common input fields」；实测 PreToolUse 时
//   这次调用本身还没写进记录，但它前面的文字已经在）。两边任一边看到就算写了；Stop 另看输入里的 last_assistant_message。
// 「常浩亲手发的」：桌面输入框（origin.kind=human，旧记录没有 origin 的按真人算）和驿窗侧栏里他打的字；
//   驿窗转来的 ChatGPT 审查回信、接力出错通知、别的 agent 经驿窗发来的话，应用代发的事件、后台任务通知、
//   claude -p 和定时任务（entrypoint=sdk-cli）都不算（口径同 session-retro 的 claude_channel）。
// 不调模型、不外发。出任何错都静默放行。状态目录里有 restate-guard.off 就整个不查。
// AGENT_KIT_NO_LOG=1 不写记录（记录只有时间、会话、事件和结论；状态文件里有助手文字，只留最近 10 轮，仅本人可读）。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readBackward, readStdin, stateDir } from './lib/common.mjs';

export const OFF_FILE = 'restate-guard.off';
export const LOG_FILE = 'restate-guard.jsonl';
export const STATE_DIR = 'restate-guard';
export const MARK = '先复述再动手（全局第 13 节';
const KEEP_PROMPTS = 10;

// 格式和位置（#262 审查 P1-01）：答复的第一段开头就是「我的理解：」（允许空白、加粗、引用号）；「三问：」在第一段里，
// 或者是紧接着的第二段的开头；①②③（或分行的 1. 2. 3.）都在「三问」所在的那一段里。复述得对不对机器判不了
const LEAD = /^\s*(?:[>#*\-•]\s*)*我的理解\**\s*[：:]/;
const THREE = /三问\**\s*[：:]/;
const THREE_LEAD = /^\s*(?:[>#*\-•]\s*)*三问\**\s*[：:]/;
const ITEMS = /①[\s\S]*②[\s\S]*③|(?:^|\n)\s*1[.、．][\s\S]*\n\s*2[.、．][\s\S]*\n\s*3[.、．]/;

export function hasRestatement(text) {
  const paras = String(text || '').split(/\n[ \t]*\n/);
  if (!LEAD.test(paras[0] || '')) return false;
  const at = paras[0].search(THREE);
  const block = at >= 0 ? paras[0].slice(at) : THREE_LEAD.test(paras[1] || '') ? paras[1] : '';
  return ITEMS.test(block);
}

// 驿窗侧栏这一路里不是常浩打的
const HUD_RELAY = /^(?:ChatGPT 对「|驿窗接力「[^」]*」出错|\[Agent HUD · 来自 )/;
const HUD_WRAPPER = /^The agent-hud plugin sent a message:\n([\s\S]*?)\n\nThis is how Claude Code surfaces/;

function userText(d) {
  const c = d.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map(x => {
    if (x?.type === 'text') return x.text || '';
    if (x?.type === 'tool_result') return typeof x.content === 'string' ? x.content : (Array.isArray(x.content) ? x.content : []).map(y => y?.text || '').join('\n');
    return '';
  }).join('\n');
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

// 按顺序给出的若干段助手文字，判断写没写：第一段以两项开头；或本钩子拒过之后**新写的**某段以两项开头。
// deniedAt = 第一次拒绝时已经有几段文字（没拒过是 null）：拒绝之前就有的段落不算补写（#262 审查 P1-01 第 3 轮）
export function restatedIn(texts, deniedAt = null) {
  const list = texts.map(t => String(t || '')).filter(t => t.trim());
  if (!list.length) return false;
  if (hasRestatement(list[0])) return true;
  return deniedAt !== null && list.slice(Math.max(1, deniedAt)).some(hasRestatement);
}

const parseRecord = line => (line.includes('"user"') || line.includes('"text"') ? parseJson(line) : null);

// 会话记录里本轮的情况：{ owner, texts（本轮助手文字，按顺序）, deniedAt（第一次拒绝时已有几段文字，没拒过是 null） }。
// 有 promptId 时按它找本轮开头那条用户消息（记录里的 promptId，和钩子输入的 prompt_id 是同一个），不拿最近一条凑数：
// 记录落后时最近一条可能是上一轮（#262 审查 P1-02 第 3 轮）。找不到返回 null
export function turnState(records, promptId = null) {
  let start = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const d = records[i];
    if (d?.type !== 'user' || !isTurnStart(d)) continue;
    if (promptId && d.promptId !== promptId) continue;
    start = i;
    break;
  }
  if (start < 0) return null;
  const texts = [];
  let deniedAt = null;
  for (const d of records.slice(start + 1)) {
    if (!d || d.isSidechain) continue;
    if (d.type === 'user' && isTurnStart(d)) break;
    if (d.type === 'assistant') {
      for (const x of d.message?.content || []) if (x?.type === 'text' && x.text?.trim()) texts.push(x.text);
    } else if (d.type === 'user' && deniedAt === null && userText(d).includes(MARK)) {
      deniedAt = texts.length;
    }
  }
  return { owner: ownerOpened(records[start]), texts, deniedAt };
}

// ---- 状态目录：<state>/restate-guard/<session>.json = { prompts: { <prompt_id>: { msgs: [{ id, text }], denied, t } } }
const safe = s => String(s || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
const stateFile = (dir, session) => path.join(dir, STATE_DIR, `${safe(session)}.json`);

export function loadState(dir, session) {
  try {
    const j = JSON.parse(fs.readFileSync(stateFile(dir, session), 'utf8'));
    return j && j.prompts && typeof j.prompts === 'object' ? j : { prompts: {} };
  } catch {
    return { prompts: {} };
  }
}

function saveState(dir, session, state) {
  const file = stateFile(dir, session);
  const keep = Object.entries(state.prompts).sort((a, b) => (b[1].t || 0) - (a[1].t || 0)).slice(0, KEEP_PROMPTS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ prompts: Object.fromEntries(keep) }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function promptEntry(state, promptId) {
  return (state.prompts[promptId] ||= { msgs: [], deniedAt: null, t: Date.now() });
}

// MessageDisplay：交互模式下一条消息分批显示，index 是批次序号，最后一批可能是空 delta、final=true；
// claude -p 和 SDK 一条消息只调一次（index 0、final true）。按 index 放批次，重复的以后到的为准；
// 只用从 0 开始连续的部分拼文字（中间缺批就只用缺口前面的），复述在开头，前面这段够判（#262 审查 P1-02 第 3 轮）
export function recordDisplay(dir, input) {
  if (!input.session_id || !input.prompt_id || !input.message_id || typeof input.delta !== 'string') return;
  const index = Number.isInteger(input.index) && input.index >= 0 ? input.index : 0;
  const state = loadState(dir, input.session_id);
  const entry = promptEntry(state, input.prompt_id);
  let msg = entry.msgs.find(m => m.id === input.message_id);
  if (!msg) entry.msgs.push((msg = { id: input.message_id, parts: [] }));
  msg.parts[index] = input.delta;
  if (input.final === true) msg.final = true;
  entry.t = Date.now();
  saveState(dir, input.session_id, state);
}

export function shownText(msg) {
  const parts = Array.isArray(msg?.parts) ? msg.parts : [];
  let out = '';
  for (let i = 0; i < parts.length && typeof parts[i] === 'string'; i++) out += parts[i];
  return out;
}

function markDenied(dir, input) {
  if (!input.session_id || !input.prompt_id) return;
  try {
    const state = loadState(dir, input.session_id);
    const entry = promptEntry(state, input.prompt_id);
    if (entry.deniedAt === null || entry.deniedAt === undefined) entry.deniedAt = entry.msgs.length;
    entry.t = Date.now();
    saveState(dir, input.session_id, state);
  } catch {}
}

function log(dir, entry, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${JSON.stringify(entry)}\n`);
  } catch {}
}

const REASON = [
  `${MARK}，agent-kit#261）：这一轮是常浩亲手发的消息，答复第一段要先写这两项，再调用工具或往下写：`,
  '**我的理解**：用你自己的话说他要的结果、要解决的问题、怎样算做到',
  '**三问**：① 目标还是手段：… ② 原因还是症状：… ③ 更值得解决的问题：…（没有写「没有」）',
  '另起一段，以这两项开头写，写完接着做，不停下等他确认。小事每项一句即可。',
].join('\n');

// 等本轮开头那条用户消息写进会话记录：它在常浩发出时就写，远早于工具调用，通常不用等
export const WAIT_MS = 2000;
const waitMs = env => {
  const n = Number(env.AGENT_KIT_RESTATE_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : WAIT_MS;
};
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function run(input, env = process.env) {
  if (!input) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  const event = input.hook_event_name;
  if (event === 'MessageDisplay') {
    recordDisplay(dir, input);
    return null;
  }
  if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return null;
  const stop = event === 'Stop';
  if (stop && input.stop_hook_active) return null;
  const promptId = input.prompt_id || null;
  let turn = null;
  const deadline = Date.now() + waitMs(env);
  for (;;) {
    readBackward(input.transcript_path, parseRecord, records => (turn = turnState(records, promptId)) !== null);
    if (turn || !promptId || Date.now() >= deadline) break;
    pause(100);
  }
  if (!turn) {
    // 本轮开头那条用户消息等了也没在记录里：判不了是不是常浩发的，放行并记一笔
    if (promptId) log(dir, { ts: new Date().toISOString(), session: input.session_id || null, event, verdict: 'pass:prompt-not-in-transcript' }, env);
    return null;
  }
  if (!turn.owner) return null;
  const shown = promptId ? loadState(dir, input.session_id).prompts[promptId] : null;
  const shownDeniedAt = Number.isInteger(shown?.deniedAt) ? shown.deniedAt : null;
  const last = stop ? [String(input.last_assistant_message || '')] : [];
  const ok = restatedIn((shown?.msgs || []).map(shownText), shownDeniedAt)
    || restatedIn(turn.texts, turn.deniedAt)
    // Stop 时记录可能还没写到最后一条：把最后一条接在记录里的文字后面再判一次（记录里还没文字时它就是第一段）
    || (stop && restatedIn([...turn.texts, ...last], turn.deniedAt));
  if (ok) return null;
  markDenied(dir, input);
  log(dir, { ts: new Date().toISOString(), session: input.session_id || null, event, verdict: 'block' }, env);
  if (stop) return { decision: 'block', reason: `${REASON}\n这一轮已经答完却没写：另起一段把这两项写在最前面，再把答复原样重发一遍。` };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON } };
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
