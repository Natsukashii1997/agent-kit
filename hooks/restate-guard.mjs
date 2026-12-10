// 先复述再动手（只装 Claude Code，agent-kit#261）：全局第 13 节，回常浩亲手发的每条消息，答复第一段固定写
// 「我的理解」「三问」两项，写完接着做、不停下等确认。常浩 2026-12-08 定「这个写死」。
//
// 设计（2026-12-08 改，常浩原话「按推荐改」）：只在开工时提醒、收尾时补查一次，任何时候不在中途拦工具调用。
// 原因：第一版在 PreToolUse 里拦「没先写复述就调工具」，桌面版会话记录异步写、文字和工具调用的先后看不准，
//   会话 23bfd89c 里模型连撞 11 次、写了复述还被误拦一次，把正事卡死（见 docs/机器执行层.md「先复述再动手」）。
// 两个事件：
//   UserPromptSubmit：消息进来时往上下文里注入一条提醒（additionalContext），写清两项格式和「写完接着做」。
//     这里会话记录还没有本轮那条消息，认不出 origin，只按 prompt 文字排除已知的非本人来源（驿窗转来的 ChatGPT 回信、
//     接力出错通知、别的 agent 经驿窗发的话、后台任务通知）；认不出的多提醒一次，无害。
//   Stop：本轮是常浩亲手发的（查会话记录里这一轮开头那条消息的 origin），而整轮（会话记录里本轮助手文字加
//     last_assistant_message）没有任何一段以「我的理解」开头并带「三问」①②③，就拦一次让他补；stop_hook_active 放行，不锁死。
// 「常浩亲手发的」：桌面输入框（origin.kind=human，旧记录没有 origin 的按真人算）和驿窗侧栏里他打的字；
//   应用代发的事件、后台任务通知、claude -p 和定时任务（entrypoint=sdk-cli）都不算（口径同 session-retro 的 claude_channel）。
// 不调模型、不外发。出任何错都静默放行。状态目录里有 restate-guard.off 就整个不查。
// AGENT_KIT_NO_LOG=1 不写记录（记录只有时间、会话、事件和结论）。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readBackward, readStdin, stateDir } from './lib/common.mjs';

export const OFF_FILE = 'restate-guard.off';
export const LOG_FILE = 'restate-guard.jsonl';
export const MARK = '先复述再动手（全局第 13 节';

// 格式：一段以「我的理解：」开头（允许空白、加粗、引用号）；「三问：」在这一段里，或者是紧接着的下一段的开头；
// ①②③（或分行的 1. 2. 3.）都在「三问」所在的那一段里。复述得对不对机器判不了
const LEAD = /^\s*(?:[>#*\-•]\s*)*我的理解\**\s*[：:]/;
const THREE = /三问\**\s*[：:]/;
const THREE_LEAD = /^\s*(?:[>#*\-•]\s*)*三问\**\s*[：:]/;
const ITEMS = /①[\s\S]*②[\s\S]*③|(?:^|\n)\s*1[.、．][\s\S]*\n\s*2[.、．][\s\S]*\n\s*3[.、．]/;

const paragraphs = text => String(text || '').split(/\n[ \t]*\n/);

function startsWithRestatement(paras, i) {
  if (!LEAD.test(paras[i] || '')) return false;
  const at = paras[i].search(THREE);
  const block = at >= 0 ? paras[i].slice(at) : THREE_LEAD.test(paras[i + 1] || '') ? paras[i + 1] : '';
  return ITEMS.test(block);
}

// 这段文字里任何一个自然段以复述开头就算（Stop 补查用，宽松：不管它是不是第一段）
export function hasRestatement(text) {
  const paras = paragraphs(text);
  return paras.some((_, i) => startsWithRestatement(paras, i));
}

// 驿窗侧栏这一路里不是常浩打的
const HUD_RELAY = /^(?:ChatGPT 对「|驿窗接力「[^」]*」出错|\[Agent HUD · 来自 )/;
const HUD_WRAPPER = /^The agent-hud plugin sent a message:\n([\s\S]*?)\n\nThis is how Claude Code surfaces/;
const NOTIFICATION = /^\s*<(?:task-notification|system-reminder)\b/;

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

// 这一轮的开头是不是常浩亲手发的（看会话记录里的那条用户消息）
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

// UserPromptSubmit 时只有 prompt 文字：已知的非本人来源不提醒，其余都提醒
export function promptFromOwner(prompt) {
  const raw = String(prompt || '');
  if (!raw.trim()) return false;
  const text = (raw.match(HUD_WRAPPER)?.[1] || raw).trim();
  return !HUD_RELAY.test(text) && !NOTIFICATION.test(text);
}

const parseRecord = line => (line.includes('"user"') || line.includes('"text"') ? parseJson(line) : null);

// 会话记录里本轮的情况：{ owner, texts（本轮助手文字，按顺序） }。
// 按 promptId 找本轮开头那条用户消息（记录里的 promptId 和钩子输入的 prompt_id 是同一个），不拿最近一条凑数。找不到返回 null
export function turnState(records, promptId) {
  let start = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const d = records[i];
    if (d?.type !== 'user' || !isTurnStart(d)) continue;
    if (d.promptId !== promptId) continue;
    start = i;
    break;
  }
  if (start < 0) return null;
  const texts = [];
  for (const d of records.slice(start + 1)) {
    if (!d || d.isSidechain) continue;
    if (d.type === 'user' && isTurnStart(d)) break;
    if (d.type === 'assistant') for (const x of d.message?.content || []) if (x?.type === 'text' && x.text?.trim()) texts.push(x.text);
  }
  return { owner: ownerOpened(records[start]), texts };
}

function log(dir, entry, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${JSON.stringify(entry)}\n`);
  } catch {}
}

const FORMAT = [
  '**我的理解**：用你自己的话说他要的结果、要解决的问题、怎样算做到',
  '**三问**：① 目标还是手段：… ② 原因还是症状：… ③ 更值得解决的问题：…（没有写「没有」）',
].join('\n');

export const REMINDER = [
  `${MARK}，agent-kit#261）：这条消息如果是常浩亲手发的，答复第一段先写下面两项，写完紧接着做，不停下等他确认；小事每项一句即可。`,
  FORMAT,
  '（驿窗转来的 ChatGPT 回信、后台通知不用写。）',
].join('\n');

const BLOCK_REASON = [
  `${MARK}，agent-kit#261）：这一轮是常浩亲手发的消息，整轮答复里没有以这两项开头的段落。另起一段把这两项写在最前面，再把答复原样重发一遍：`,
  FORMAT,
].join('\n');

export function run(input, env = process.env) {
  if (!input) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  const event = input.hook_event_name;
  const entry = verdict => ({ ts: new Date().toISOString(), session: input.session_id || null, event, verdict });
  if (event === 'UserPromptSubmit') {
    if (!promptFromOwner(input.prompt)) return null;
    log(dir, entry('remind'), env);
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: REMINDER } };
  }
  if (event !== 'Stop' || input.stop_hook_active) return null;
  if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return null;
  // Stop 输入实测带 prompt_id；缺了就判不了本轮是谁开的（记录落后时最近一条可能是上一轮），放行，不拿最近一条凑数（#262 审查 P2-03）
  if (!input.prompt_id) return null;
  let turn = null;
  readBackward(input.transcript_path, parseRecord, records => (turn = turnState(records, input.prompt_id)) !== null);
  if (!turn || !turn.owner) return null;
  // 记录是异步写的、最后一条可能还没写进去：把输入里的最后一条一起看
  if ([...turn.texts, String(input.last_assistant_message || '')].some(hasRestatement)) return null;
  log(dir, entry('block'), env);
  return { decision: 'block', reason: BLOCK_REASON };
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
