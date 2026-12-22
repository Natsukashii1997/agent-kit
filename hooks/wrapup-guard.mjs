#!/usr/bin/env node
// 收尾按钮框兜底（#150）：Claude 桌面应用里，收尾要常浩在本会话拍板或回话，却没有带按钮的 wrap_up，就让模型补一次。
//   Stop：取本轮最后一条助手消息（Stop 输入的 last_assistant_message 优先，没有才用会话记录里本轮最后一段文字），
//     只看其中最后一个「**当前状态**：〔…〕」：〔等你决定〕，或〔等你操作〕〔受阻〕且「下一步」里写了「回复『X』」，
//     而本轮没有合格且调用成功的 mcp__ccd_turn__wrap_up（ask 非空、actions 1–2 个、每个都有按钮文字或应用动作，工具结果不是错误），
//     就返回 decision=block，让模型补调 wrap_up、再把收尾三项原样重发（收尾三项仍是最后一条消息，驿窗照常读）。
//   一轮：从最后一条不是工具结果的 user 记录开始（文字、图片、附件都算），会话记录整份读，不截断。
//   放行：stop_hook_active（补过一次，不来回）；会话没有 wrap_up 工具（记录里看不到它的定义或对它本身的调用，
//        例如 claude -p、Hermes 派单的 SDK 会话，即使继承了 claude-desktop 入口变量）；「下一步」指向别的会话
//        （local_ 会话链接：按钮会把话发回本会话，第 12 节写明这种不放按钮）；本轮成功出了【交接】卡（第 5 节）。
// 来由：近 14 天〔等你决定〕只有约 67%、〔等你操作〕只有约 23% 带按钮框，一条命令都没跑的轮带 wrap_up 的只有约 10% 和 2%
//   （2026-11-28 修去重后重算；原报 53%、20%、17%、6% 用的是同一个去重错误，#158）。
// 问你的依据（#211）：要常浩在本会话拍板或回话的收尾，「下一步」里还要有一行「问你的依据：<类别>｜<依据>」，
//   类别只有七种（硬清单、锁定内容、本人操作、品味、业务方向、授权边界、给不出推荐），依据要能核对：
//   锁定内容写登记表里那一行的日期和「登记项名字」（会话所在项目有 docs/DECIDED.md 时，要真能在里面找到同一天、含这个名字的行；
//   没登记过的写「未登记」和在哪定的），品味写「预览：链接」（飞书卡片写「飞书卡片」），随手贴一个不相干的链接不算。没有这一行、类别不在名单里、
//   依据缺要素的，和缺按钮框一样拦下一次，让会话重新判断：该等的补依据照旧等，满足自主执行五条的自己做并记账，
//   说不清的不做也不硬凑。这一行只决定能不能停下来问，不产生任何执行权限；缺依据也不等于可以直接做。
// 代你定的账本（#211）：最后一条消息里每一行「代你定：…｜因为：…｜撤回：…」（可再带「｜影响：…」「｜守着：…」「｜证据：PR 或提交号」）
//   追加进状态目录的 owner-ledger.jsonl，供每天摘要和每周抽样审计用（tools/owner-ledger.mjs）。
// 〔已结束〕却自认没做完（#254）：最后一条消息状态是〔已结束〕，而「本次完成」里写着「未验证」「没修」「没对比」等，拦一次，
//   让会话补完或改成实际状态词（见 unfinishedClaim）。
// 改过稿子却没列改动清单（#305）：本轮成功用 Edit / MultiEdit 改过已有的界面文件（html、css、vue、jsx、tsx 等），改过已发布的 Artifact，或用 lark-cli docs +update 改过飞书文档，
//   最后一条消息有收尾状态却没有「本轮改动：」这一行，拦一次，让会话逐处列出改了什么、没点名的地方有没有动。
//   来由：2026-12-08～12-21 复盘里 5 次纠正是改稿时动了没点名的术语、配色、图表，被要求改回；文字规则（已定内容先确认）没被遵守。
//   不拦：本轮用 Write 新建的文件、本轮新发布的 Artifact（分不清哪个是新建的，本轮有新发布就整类不查）、本轮用 docs +create 新建过飞书文档（同理整类不查）、没有收尾状态的会话。
//   只查有没有列，不判断清单内容对不对。和别的拦截同时命中时并进同一次拦截的理由里，写明先办完别的那条、重发时只多这一行；
//   别的检查照旧，新检查出错时原有结论照常返回。飞书命令按 shell 拆段分词认，不认 echo 里的文字和 --help。
// 用本机规则判断，不调模型、不外发；记录只写时间、会话、状态词、结论，不写正文。
// 出任何错都静默放行（退出 0、不输出）。状态目录里有 wrapup-guard.off 就整个不查（卸载不删它，重装后仍生效）。
// AGENT_KIT_NO_LOG=1 不写记录。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readStdin, segments, splitHeredocs, stateDir, stripWrappers, tokenize } from './lib/common.mjs';

export const LOG_FILE = 'wrapup-guard.jsonl';
export const OFF_FILE = 'wrapup-guard.off';
export const LEDGER_FILE = 'owner-ledger.jsonl';
export const BASIS_KINDS = ['硬清单', '锁定内容', '本人操作', '品味', '业务方向', '授权边界', '给不出推荐'];
const BASIS = /问你的依据\*{0,2}[：:]\s*([^｜|\n]+?)\s*[｜|]\s*([^\n]+)/;
const DATE = /\d{4}-\d{2}-\d{2}/;
const QUOTED = /[「『]([^」』\n]{2,})[」』]/;
// 英文来源词要整词匹配（preview 里的 pr、currently 里的 current 不算）
const UNREGISTERED_SOURCE = /会话|对话|记忆|飞书|验收|邮件|#\d+|\bPR\b|\b[Ii]ssue\b|\bCURRENT(?:\.md)?\b|\bVault\b/;
const PREVIEW = /预览[：:]\s*https?:\/\/\S+|飞书卡片/;
const LEDGER_LINE = /^[\s>*•-]*代你定[：:]\s*(.+)$/gm;
const WRAP = 'mcp__ccd_turn__wrap_up';
const START = 'mcp__ccd_session__start_session';
const STATES = ['已结束', '等你决定', '等你操作', '后台进行中', '受阻'];

const STATUS = /\*\*当前状态\*\*[：:]\s*〔([^〕]+)〕/g;
const NEXT = /\*\*下一步\*\*[：:]([\s\S]*)/;
// 「回复『X』」「回我『X』」「回复我『X』」，后面可带量词（一句 / 一个 / 一下 / 一条 / 一声 / 一段 / 个 / 句话）、冒号，
// 或括号举例（「回（比如『X』）」「回一句（例如『X』）」「回复（可以写『X』）」）；也认「回到这里说一声『X』」「回来说『X』」。
// 「回它」「回信」「回到首页」不算。否定要直接管着这个「回」：否定词和「回」之间只许隔「你」「再」
// 和一个「在……」地点状语（「不要再回复」「无需你回复」「不要在这个会话回复」「不希望你在这里回复」）；
// 「别忘了回复」「不要忘了回复」中间隔着别的动词，「分别回复」「区别」里的「别」不是否定，都算要回话。
// 双重否定（「不是不要回复」）也算要回话。只看「回」所在小句（按标点切）
const REPLY = /(?:回(?:复)?我?(?:[一两几]?[句声个下条段]|一句话)?话?|(?:回到这里|回到本会话|回来)(?:跟我)?说(?:一声|一句)?)\s*(?:[（(]\s*(?:比如|例如|可以写|如)?\s*)?[：:]?\s*[「『“"][^」』”"\n]+[」』”"]/g;
const NEGATED = /(?:不要|不用|不必|无需|无须|不需要|没必要|不想|不希望|勿|(?<![分区特个告离类差识辨级性派])别)你?再?(?:在[^，。；！？,.;!?\n]{1,8})?$/;
const DOUBLE_NEGATION = /不是不|并非不|不能不|不得不|没有不/;
const CLAUSE_END = /[，。；！？,.;!?\n]/;
const OTHER_SESSION = /local_[0-9a-f]{8}/;

// 这个会话能不能用 wrap_up：提示词快照的工具列表（attachment.tools）里有它的定义，或调用过 wrap_up 本身。
// 快照的 systemPrompt 正文里提到工具名不算
export function hasWrapTool(lines) {
  return lines.some(l => {
    if (l.includes('"prompt_snapshot"') && l.includes(WRAP)) {
      const a = parseJson(l)?.attachment;
      if (a?.type === 'prompt_snapshot' && Array.isArray(a.tools) && a.tools.some(t => t?.name === WRAP)) return true;
    }
    if (!l.includes(`"name":"${WRAP}"`)) return false;
    const d = parseJson(l);
    return d?.type === 'assistant' && (d.message?.content || []).some(x => x?.type === 'tool_use' && x.name === WRAP);
  });
}

// 「回」所在小句里、它前面那一段
function clauseBefore(text, index) {
  let i = index;
  while (i > 0 && !CLAUSE_END.test(text[i - 1])) i--;
  return text.slice(i, index);
}

// 「下一步」里有没有要常浩在这里回的话（否定说法的不算，双重否定算）
export function asksReply(next) {
  const text = String(next || '');
  return [...text.matchAll(REPLY)].some(m => {
    const before = clauseBefore(text, m.index);
    return DOUBLE_NEGATION.test(before) || !NEGATED.test(before);
  });
}

// 「下一步」要他回的话里，把只为「开始」那张交接卡写的（回复「开始」「你自己启动」）去掉后，还有没有别的要他回的话
const START_WORDS = new Set(['开始', '你自己启动']);
const REPLY_LIST = new RegExp(REPLY.source + '(?:\\s*[、，,或和及/]\\s*[「『“"][^」』”"\\n]+[」』”"])*', 'g');
export function asksReplyBeyondStart(next) {
  const text = String(next || '');
  // 并列写法「回复『开始』或『合并』」：REPLY 只认第一个引号，后面用「或、和、/」连着的引号话也算同一句回话，全是「开始」类才去掉
  const rest = text.replace(REPLY_LIST, m => ([...m.matchAll(/[「『“"]([^」』”"\n]+)[」』”"]/g)].every(q => START_WORDS.has(q[1].trim())) ? '' : m));
  return asksReply(rest);
}

// 从会话记录里取本轮：{ id（开头那条用户消息的 uuid）, texts[], tools[{id,name,input}], results{id:{isError}} }；找不到开头返回 null
export function lastTurn(lines) {
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"user"')) continue;
    if (isTurnStart(parseJson(lines[i]))) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  const turn = { id: parseJson(lines[start])?.uuid || null, texts: [], tools: [], results: {} };
  const seen = new Set();
  for (const line of lines.slice(start + 1)) {
    const d = parseJson(line);
    if (!d || d.isSidechain) continue;
    const content = d.message?.content;
    if (!Array.isArray(content)) continue;
    if (d.type === 'user') {
      for (const x of content) if (x?.type === 'tool_result' && x.tool_use_id) turn.results[x.tool_use_id] = { isError: Boolean(x.is_error) };
      continue;
    }
    if (d.type !== 'assistant') continue;
    // 同一次回复的每个内容块各写一行、共用 message.id、序号都是 0，不能拿它去重：
    // 工具调用按自己的 id；其他块（和缺 id 的工具调用）按这一行的 uuid 加序号加块内容。
    // 没有 uuid 时退回 message.id，带上块内容后，分行写的不同块不会撞键，一字不差的重写仍只算一次
    content.forEach((x, i) => {
      const key = x?.type === 'tool_use' && x.id ? `tool|${x.id}` : `${d.uuid || d.message?.id}|${i}|${JSON.stringify(x)}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (x?.type === 'tool_use') turn.tools.push({ id: x.id, name: x.name, input: x.input || {} });
      else if (x?.type === 'text' && x.text) turn.texts.push(x.text);
    });
  }
  return turn;
}

// 最后一条消息里最后一个合法的收尾状态：{ status, next } 或 null
export function closing(text) {
  const all = [...String(text || '').matchAll(STATUS)].filter(m => STATES.includes(m[1].trim()));
  const m = all.at(-1);
  if (!m) return null;
  const rest = text.slice(m.index);
  return { status: m[1].trim(), next: (rest.match(NEXT)?.[1] || '').trim() };
}

function goodActions(actions) {
  let list = actions;
  if (typeof list === 'string') list = parseJson(list);
  return Array.isArray(list) && list.length >= 1 && list.length <= 2 && list.every(a => String(a?.label || a?.action || '').trim());
}

// 判断本轮：返回 { status, verdict }，verdict 为 'block' / 'pass:<原因>'
export function judge(turn, { lastMessage, capable = true } = {}) {
  const text = lastMessage || turn?.texts.at(-1);
  const c = closing(text);
  if (!c) return { status: null, verdict: 'pass:no-status' };
  const { status, next } = c;
  const needs = status === '等你决定' || ((status === '等你操作' || status === '受阻') && asksReply(next));
  if (!needs) return { status, verdict: 'pass:not-needed' };
  if (!capable) return { status, verdict: 'pass:no-wrap-tool' };
  if (OTHER_SESSION.test(next)) return { status, verdict: 'pass:other-session' };
  if (!turn) return { status, verdict: 'pass:indeterminate' };
  // 工具调用要有结果且不是错误，才算按钮框或交接卡真的出来了
  const ok = t => turn.results[t.id] && !turn.results[t.id].isError;
  if (turn.tools.some(t => t.name === WRAP && String(t.input?.ask || '').trim() && goodActions(t.input?.actions) && ok(t))) return { status, verdict: 'pass:has-buttons' };
  // 只有「出了一张待点击的交接卡」才算收尾的出口（自动启动失败后的退路：initiation 不是 user_asked）。
  // initiation=user_asked 是会话已经自己启动了新会话，不是待点击的卡：它不代替要常浩回话的按钮框，
  // 同轮还有别的要他回的事，照样要 wrap_up 带 ask 和按钮；出卡的退路也只豁免「开始」那一个按钮，「下一步」里还有别的要回的话，同样要按钮框（2026-12-02，agent-kit#203 审查）
  if (turn.tools.some(t => t.name === START && String(t.input?.title || '').trim().startsWith('【交接】') && t.input?.initiation !== 'user_asked' && ok(t)) && status === '等你操作' && !asksReplyBeyondStart(next)) return { status, verdict: 'pass:handoff-card' };
  return { status, verdict: 'block' };
}

// 只读出自述的类别，未核验授权或项目登记。多次填写或格式不合格单列。
export function declaredBasis(next) {
  const text = String(next || '');
  const n = [...text.matchAll(/问你的依据\*{0,2}[：:]/g)].length;
  if (!n) return 'missing';
  if (n !== 1 || basisProblem(text) !== 'ok') return 'invalid';
  return text.match(BASIS)[1].trim();
}

// 「问你的依据」这一行合不合格：'ok'，或一句说明缺什么
// decided：会话所在项目 docs/DECIDED.md 的全文（没有这个文件传 null，有但读不出传 false），用来核对「锁定内容」的依据真指到登记表里的一行
export function basisProblem(next, { decided = null } = {}) {
  const m = String(next || '').match(BASIS);
  if (!m) return '没有「问你的依据：<类别>｜<依据>」这一行';
  const kind = m[1].trim();
  const detail = m[2].replace(/[*。\s]+$/, '').trim();
  if (!BASIS_KINDS.includes(kind)) return `类别「${kind}」不在名单里（${BASIS_KINDS.join('、')}）`;
  if (detail.length < 4) return '依据太短，写出具体是哪个动作、哪个对象或哪一步';
  if (kind === '品味' && !PREVIEW.test(detail)) return '「品味」的依据要写「预览：链接」（飞书卡片写「飞书卡片」），只贴一个链接看不出是不是这次的预览';
  if (kind === '锁定内容') {
    const date = detail.match(DATE)?.[0];
    const name = detail.match(QUOTED)?.[1].trim();
    if (!date || !name) return '「锁定内容」的依据要写登记表里那一行的日期和「登记项名字」（没登记过的写「未登记」和在哪定的）';
    if (decided === false) return '本项目的 docs/DECIDED.md 读不出，没法核对这条依据；先查清登记表为什么读不了';
    const rows = decided === null ? [] : decided.split('\n');
    if (detail.includes('未登记')) {
      // 「未登记」只在登记表里确实没有这一项时能用，而且要写在哪定的
      if (rows.some(l => l.includes(name))) return `登记表里有含「${name}」的行，不能写「未登记」；照那一行的日期和名字写`;
      if (!UNREGISTERED_SOURCE.test(detail.replace(name, ''))) return '「未登记」的锁定内容要写在哪定的，认这些来源：会话、对话、验收、PR、issue 或 #编号、CURRENT、记忆、Vault、飞书、邮件';
    } else if (decided !== null && !rows.some(l => l.includes(date) && l.includes(name)))
      return `本项目 docs/DECIDED.md 里找不到 ${date} 且含「${name}」的行；名字照登记表原文写，确实没登记过的写「未登记」和在哪定的`;
  }
  return 'ok';
}

// 最后一条消息里的「代你定」行 → [{ what, why, undo, effect?, guard? }]；缺「因为」或「撤回」的不入账
export function ledgerEntries(text) {
  const keys = { 因为: 'why', 撤回: 'undo', 影响: 'effect', 守着: 'guard', 证据: 'evidence' };
  const out = [];
  for (const m of String(text || '').matchAll(LEDGER_LINE)) {
    const [what, ...rest] = m[1].split(/[｜|]/).map(x => x.trim());
    const e = { what };
    for (const part of rest) {
      const kv = part.match(/^([^：:]{1,4})[：:]\s*(.+)$/);
      if (kv && keys[kv[1]]) e[keys[kv[1]]] = kv[2];
    }
    if (e.what && e.why && e.undo) out.push(e);
  }
  return out;
}

export function basisReason(status, problem) {
  return [
    `wrapup-guard（agent-kit#211，按规则判断，可能误判）：本轮收尾是〔${status}〕，要常浩拍板或回话，但${problem}。`,
    `只有七类事可以停下来问他：${BASIS_KINDS.join('、')}。这次请示先不算数，重新判断这件事属于哪种，缺依据不等于可以直接做：`,
    '- 属于七类之一（尤其是硬清单动作、锁定内容，或说不清实际影响的）：照旧等他。在「下一步」里补一行「问你的依据：<类别>｜<能核对的依据>」（硬清单写哪个动作作用在哪个对象；锁定内容写登记表那一行的日期和「登记项名字」，没登记过的写「未登记」和在哪定的；本人操作写哪一步；品味写「预览：链接」，飞书卡片写「飞书卡片」；业务方向写改的是目标用户、定位、收费还是核心流程；授权边界写要扩大或收回的是哪项授权；给不出推荐写查过什么仍定不了），再把收尾三项原样重发，作为本轮最后一条消息。',
    '- 不属于七类，而且实际要做的动作同时满足五条（在已授权的项目和资源范围内；不碰硬清单；没有未授权的外部副作用，合并、装机、发布之后会自动触发什么查过了；恢复办法验证过；改偏了有测试、截图对比或线上核对能发现）：不要问，自己做完，在答复里逐项写「代你定：做了什么｜因为：为什么｜撤回：怎么撤｜证据：PR 或提交号」，收尾状态改成实际状态，wrap_up 只写 recap。',
    '- 五条里有一条答不上来：不做这个动作，也不硬凑依据；照实写卡在哪一条，按「给不出推荐」或对应类别问他。',
    '这一行只决定能不能停下来问，不代表可以做任何事。',
  ].join('\n');
}

// 〔已结束〕却在「本次完成」里自认没做完（agent-kit#254）：全局规则第 12 节写明〔已结束〕= 交代的事全部做完、验证过。
// 自己写着「未验证」「没修」「没对比」还标〔已结束〕，等于用状态词把没做完的事收掉（2026-12-07 企微数字人报告：自认三处没修、
// 没逐屏对比就交付，被常浩整份作废）。只看最后一个「本次完成」到「当前状态」之间那段；返回命中的词，没有返回 null
const DONE_PART = /\*\*本次完成\*\*[：:]([\s\S]*?)(?=\*\*当前状态\*\*)/g;
const UNFINISHED = /(?:尚未|未|还?没有?)(?:跑|运行|执行)(?:过)?(?:任何)?(?:自动化|单元|回归|集成)?测试(?!版|环境|服)|测试(?:尚未|未|还?没有?)(?:跑|运行|执行)(?:过)?(?!到)|未验证|没验证|没验过|未经验证|尚未验证|还没有?验证|没有验证|未修|没修|尚未修|还没有?修|没改完|没对比|没逐屏|替身通过|没来得及/;
// 同一小句里说的是「已经解决了」：否定（没有未验证的、无未修项）、补完（已补验、已修复）。引号里的字是在引用，不算。
// 小句按标点，也按转折词（但、不过、然而、可是、却、仍）和并列词切开：「本地已验证但线上未验证」「现已发现线上仍未验证」要拦（#255 审查 P2-02 第 2 轮）
const RESOLVED = /没有未|无未|不存在未|没有没|已(?:经)?(?:全部|都)?(?:补|修复|修好|修完|验证|验过|通过|处理|关闭)|补齐|补上|补完/;
// 并列连接（并且、同时、另外、此外、而且）也切开：一件事做完不能替另一件事销掉「未验证」（#255 审查 P2-02 第 3 轮）。
// 按词判断有边界，判不准的地方 Stop 只拦一次，代价是多写一次收尾
const CLAUSE = /[。；;！!？?，,\n]|但是|但|不过|然而|可是|却|仍然|仍|并且|同时|另外|此外|而且/;
const QUOTED_TEXT = /`[^`\n]*`|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"/g;
export function unfinishedClaim(text) {
  if (closing(text)?.status !== '已结束') return null;
  const part = [...String(text).matchAll(DONE_PART)].at(-1)?.[1] || '';
  for (const clause of part.replace(QUOTED_TEXT, '').split(CLAUSE)) {
    const m = clause.match(UNFINISHED);
    if (m && !RESOLVED.test(clause)) return m[0];
  }
  return null;
}

// 无论状态词如何，检查下一步中明确把技术测试交给本人的要求。只提示一次。
// 允许引号标记测试命令。普通引用（包括复述要求）不当作操作。
const COMMAND = /(?:npm|pnpm|yarn)(?:\s+run)?\s+test\b|node\s+--test\b|pytest\b|cargo\s+test\b|go\s+test\b/i;
const TEST_COMMAND = new RegExp('^(?:' + COMMAND.source + ')', 'i');
// 先找动作归谁，称呼之前的客气话不影响判断。没有称呼时只认明确请求。
const SUBJECT = /你|您|常浩|本人|我|助手|执行方|AI\b/i;
const REQUEST = /^(?:能否|可否|可以请|是否可以请|还请|劳驾|请|麻烦|辛苦|劳烦|帮忙)/;
function directed(clause) {
  const who = SUBJECT.exec(clause);
  if (!who) return REQUEST.test(clause);
  const prefix = who.input.slice(0,who.index);
  if (/(?:不|别|无需|无须|免于|不用|不要|不能|不必|不需要)(?:再|请|麻烦|劳烦|辛苦|让|由|交给|\s)*$/.test(prefix)) return false;
  return /^(?:你|您|常浩|本人)$/.test(who[0]);
}
const NOT_REQUESTED = /(?:不必|不用|无须|无需|不要|不需要|别|不让|不能|不应|不再|免于)(?:你|您|常浩|亲自|自己|再|手动|在本机|在本地|直接|把|用|请|这条|\s){0,8}$/;
const WORKER = /(?:由|交给|让|换成|允许|授权|同意|可以请|请)\s*(?:我|执行方|助手|AI|另一个会话)|(?:^|之后|后|[，,])\s*(?:我|助手|执行方|AI)/i;
// 把命令折成一个测试对象。动词和对象按两种词序配对，限制中间的词，避免把看结果、验收或查看执行日志认成代跑。
const OBJECT = /测试(?!版|服|环境|报告|结果|截图|日志)|用例|命令(?!的)|指令|§/;
const ACT = /(?:执行|运行|补跑|跑|写)(?!时间|结果|记录|情况|截图|日志)/;
const MODIFIER = /(?:一下|一遍|几组|项目的?|现有的|这个|这条|这组|以下|下面的?|上述|所有|个|单元|本地|回归|命令行|自动化|集成|[:：])/;
const FORWARD = new RegExp(ACT.source + '\\s*(?:' + MODIFIER.source + '\\s*){0,6}(?:' + OBJECT.source + '|node\\b|npm\\b|pnpm\\b|yarn\\b)', 'iu');
const REVERSE = new RegExp('(?:' + OBJECT.source + ')' +
  /\s*(?:(?:测试|用例|命令|这条|在本机|在本地|先|再|手动|亲自|自己|全部|都)\s*){0,5}/.source +
  '(?:' + ACT.source + '|验证|复验)(?!日志|结果|截图|报告|时间|记录)', 'iu');
function testRequest(user) {
  const normalized = user.replace(new RegExp(COMMAND.source, 'gi'), '§')
    .replace(/§(?:\s+[.\/-][\w.\/-]*)+/g, '§');
  for (const pattern of [FORWARD, REVERSE]) {
    for (const match of normalized.matchAll(new RegExp(pattern.source, 'giu'))) {
      if (!NOT_REQUESTED.test(normalized.slice(0,match.index))) return true;
    }
  }
  return false;
}
export function delegatedTest(text) {
  const c = closing(text);
  if (!c?.next) return false;
  const next = c.next.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|`[^`\n]+`|'[^'\n]*'/g, token => {
    const inner = token.slice(1,-1).trim();
    return TEST_COMMAND.test(inner) ? '§' : '';
  });
  for (const sentence of next.split(/[。！？;；\n]/)) {
    let toUser = false, environment = false;
    for (const part of sentence.split(/[，,]/)) {
      const first = part.trim().slice(0,240).replace(/能不能/g,'能否')
        .replace(/^我(?:这边)?(?:还)?(?:需要|想|希望|要)?(?:请|麻烦)?(?=你|您|常浩)/, '');
      // 逗号后未重新指定执行人的短语沿用前一句的主语。
      if (SUBJECT.test(first) || (!toUser && REQUEST.test(first))) toUser = directed(first);
      if (!toUser) { environment = false; continue; }
      const user = first.split(WORKER,1)[0];
      if (user.length < first.length) toUser = false;
      if (testRequest(user)) return true;
      // 保留原试验中“用记录喂给函数跑一遍”和指定环境、组数的表达。
      environment ||= /执行命令|跑命令|工作副本|用\s*node/i.test(user);
      if (!environment) continue;
      const run = /跑(?:一遍|一次|.{0,20}(?:测试(?!版|环境|服)|用例|种情况))/.exec(user);
      if (run && !NOT_REQUESTED.test(user.slice(0,run.index))) return true;
    }
  }
  return false;
}

export function endedReason(word) {
  return [
    `wrapup-guard（agent-kit#254，按规则判断，可能误判）：收尾写的是〔已结束〕，可「本次完成」里自己写着「${word}」。全局规则第 12 节：〔已结束〕= 交代的事全部做完、验证过，没有任何人还要做任何事。`,
    '二选一：能现在补完的（验证、修好、对比），现在就做完，再如实重写收尾三项；做不完的，状态词改成实际的（要常浩验收用〔等你操作〕，卡住了用〔受阻〕写卡在哪），不要用〔已结束〕把没做完的事收掉。',
    '如果「本次完成」里这个词说的不是本次交付的东西（钩子误判），原样重发收尾三项即可。',
  ].join('\n');
}

export function reason(status) {
  return [
    `wrapup-guard（agent-kit#150，按规则判断，可能误判）：本轮收尾是〔${status}〕，要常浩在本会话拍板或回话，但没有带按钮框的 wrap_up。`,
    '现在调用 mcp__ccd_turn__wrap_up：ask 写要他定的那一件事；actions 给 1–2 个按钮，按钮文字取「下一步」里的『X』，一字不差，推荐的放第一个；一次要定几件事就写「都按推荐」。',
    '调完把收尾三项（有主线时连主线行）原样再发一遍，作为本轮最后一条消息，前后不加别的话。',
    '如果这一轮其实不需要他回话（钩子误判），wrap_up 只写 recap，再原样重发收尾三项。',
  ].join('\n');
}

// 本轮改过的稿子：返回要在理由里点名的东西（界面文件名、「Artifact」、「飞书文档」），没有就是空数组
const UI_FILE = /\.(?:html?|css|scss|less|vue|svelte|[jt]sx)$/i;
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit']);
const ARTIFACT_PUBLISH = new Set(['mcp__claude-artifacts__publish_version', 'mcp__claude-artifacts__publish_files']);
const ARTIFACT_EDIT = 'mcp__claude-artifacts__edit_version';
const str = v => (typeof v === 'string' ? v : '');

// 命令里真正执行的 lark-cli docs 子命令（+update、+create）：按 shell 拆段分词后看命令本身，
// 不认 echo / printf 里的文字、普通 heredoc 正文和只看帮助的调用（AK305-P2-02）。
// 会被执行的嵌套内容也要看（AK305-P1-03），+update 和 +create 同一口径：
//   命令替换 $(…) 和反引号（单引号里的不展开，不算）；bash / sh / zsh -c '…' 的那段脚本。
// 不做完整的 shell 解释：最多嵌套 3 层，eval、管道喂给 shell 的 heredoc、脚本文件里的命令看不到。
const SHELLS = new Set(['bash', 'sh', 'zsh']);

// 取出命令里会执行的命令替换正文：$(…) 按括号配对，`…` 到下一个反引号；单引号里的原样跳过，$((…)) 是算术不算
export function substitutions(command) {
  const out = [];
  const s = String(command);
  let single = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (single) {
      if (ch === "'") single = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'") {
      single = true;
      continue;
    }
    if (ch === '`') {
      const end = s.indexOf('`', i + 1);
      if (end < 0) break;
      out.push(s.slice(i + 1, end));
      i = end;
      continue;
    }
    if (ch === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < s.length && depth > 0; j++) {
        if (s[j] === '(') depth += 1;
        else if (s[j] === ')') depth -= 1;
      }
      // 整段正文跳过，里面再嵌套的替换由调用方递归处理；括号没配上就取到末尾
      const end = depth === 0 ? j - 1 : s.length;
      out.push(s.slice(i + 2, end));
      i = end;
    }
  }
  return out;
}

export function larkDocsActions(command, depth = 0) {
  const out = new Set();
  const text = splitHeredocs(String(command)).text;
  const nested = depth < 3 ? substitutions(text) : [];
  for (const seg of segments(text)) {
    const tokens = stripWrappers(tokenize(seg));
    const [cmd = '', group = '', action = '', ...rest] = tokens;
    const name = cmd.split('/').pop();
    if (SHELLS.has(name) && depth < 3) {
      const i = tokens.findIndex((t, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(t));
      if (i > 0 && typeof tokens[i + 1] === 'string') nested.push(tokens[i + 1]);
      continue;
    }
    if (name !== 'lark-cli' || group !== 'docs') continue;
    if (rest.includes('--help') || rest.includes('-h')) continue;
    out.add(action);
  }
  for (const inner of nested) for (const action of larkDocsActions(inner, depth + 1)) out.add(action);
  return out;
}

export function editedDrafts(turn) {
  if (!turn) return [];
  const ok = t => turn.results[t.id] && !turn.results[t.id].isError;
  const done = turn.tools.filter(ok);
  const slug = t => str(t.input?.slug).trim();
  const created = new Set(done.filter(t => t.name === 'Write').map(t => str(t.input?.file_path)).filter(Boolean));
  // 只有发布工具不带 slug 才是新建；edit_version 一定是改已有的（AK305-P3-01）
  const newArtifact = done.some(t => ARTIFACT_PUBLISH.has(t.name) && !slug(t));
  const lark = new Set(done.filter(t => t.name === 'Bash').flatMap(t => [...larkDocsActions(str(t.input?.command))]));
  const out = new Set();
  for (const t of done) {
    if (EDIT_TOOLS.has(t.name)) {
      const file = str(t.input?.file_path);
      if (UI_FILE.test(file) && !created.has(file)) out.add(path.basename(file));
    } else if (!newArtifact && (t.name === ARTIFACT_EDIT || ARTIFACT_PUBLISH.has(t.name)) && slug(t)) out.add('Artifact');
  }
  if (lark.has('+update') && !lark.has('+create')) out.add('飞书文档');
  return [...out];
}

// 「本轮改动：」要独占一行开头（前面只能有列表符、引用符、加粗符），标签后面去掉格式符还得有字（AK305-P1-02）：
// 正文里顺口提到这几个字、只有空标签「**本轮改动：**」都不算列了
const CHANGE_LABEL = /^[\s>*•·\-–—\d.、)）]*(?:\*\*|__)?本轮改动(?:\*\*|__)?\s*[：:](.*)$/;
export function hasChangeList(text) {
  return String(text || '').split('\n').some(line => {
    const m = CHANGE_LABEL.exec(line);
    return Boolean(m) && /[^\s*_`~「」『』“”"'：:。.，,；;、\-–—]/.test(m[1]);
  });
}

// 有收尾状态、改过稿子、没列「本轮改动：」→ 返回改过的东西；否则 null
export function missingChangeList(turn, text) {
  if (!closing(text) || hasChangeList(text)) return null;
  const drafts = editedDrafts(turn);
  return drafts.length ? drafts : null;
}

// combined：和别的拦截同时命中。两段提示不能各说各的（AK305-P1-01）：别的拦截要求「原样重发、前后不加别的话」，
// 或要求先补验、改状态词，这里就得写明先办完那一条，重发时只多这一行
export function changeListReason(drafts, { combined = false } = {}) {
  const head = `wrapup-guard（agent-kit#305，按规则判断，可能误判）：本轮改过 ${drafts.slice(0, 5).join('、')}，收尾里没有「本轮改动：」这一行。`;
  const what = '「本轮改动：」单独一行，逐处写改了什么；常浩没点名的文字、配色、布局、图表有没有动也写明，动了的说明原因，没必要动的先改回去。';
  const mistaken = '如果这些是本轮新做的东西、不是改已有的稿子（钩子误判），这一行写「本轮改动：新做，无原稿」。';
  if (combined) return [
    head,
    '两件事一起办，顺序是：先把上面那条要求办完（该补验的补验、该改状态词的改状态词、该补按钮框和依据的补上），收尾三项按办完后的实际情况写。',
    `然后在重发的收尾三项前面加${what}`,
    '上面那条里写的「原样重发」「前后不加别的话」，在这里以本条为准：重发的消息只允许比原来多「本轮改动：」这一行，以及上面那条要求改的地方，不加别的话。',
    mistaken,
  ].join('\n');
  return [head, `在收尾三项前面补${what}然后把收尾三项原样重发，作为本轮最后一条消息。`, mistaken].join('\n');
}

function log(dir, entry, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${JSON.stringify(entry)}\n`);
  } catch {}
}

// 会话所在项目的已定内容登记表：从工作目录往上找 docs/DECIDED.md。找不到返回 null；找到了但读不出返回 false（不能当成没有）
function decidedText(cwd) {
  let dir = cwd;
  for (let i = 0; dir && i < 8; i++) {
    try {
      return fs.readFileSync(path.join(dir, 'docs', 'DECIDED.md'), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return false;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

// 把本轮最后一条消息里的「代你定」行记进账本。幂等键是「会话 + 本轮开头那条用户消息 + 这件事」：
// 被拦下后原样重发还在同一轮（钩子的提示是 isMeta 记录，不算新一轮），不重复记；之后别的轮里再独立定一次同名的事，照记
function recordLedger(dir, input, entries, turnId, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  if (!entries.length) return;
  try {
    const file = path.join(dir, LEDGER_FILE);
    const seen = new Set();
    if (fs.existsSync(file)) for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      const r = parseJson(l);
      if (r) seen.add(`${r.session}|${r.turn ?? null}|${r.what}`);
    }
    const session = input.session_id || null;
    const key = e => `${session}|${turnId}|${e.what}`;
    const rows = entries.filter(e => !seen.has(key(e)) && seen.add(key(e))).map(e => ({ ts: new Date().toISOString(), session, turn: turnId, cwd: input.cwd || null, ...e }));
    if (rows.length) {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(file, rows.map(r => `${JSON.stringify(r)}\n`).join(''));
    }
  } catch {}
}

function runBase(input, env, dir, lines, turn, text) {
  if (delegatedTest(text)) {
    log(dir, { ts: new Date().toISOString(), session: input.session_id || null, status: closing(text).status, verdict: 'block:test-handoff' }, env);
    return { decision:'block', reason:'下一步似乎把跑测试交给了常浩。请自行补验，缺执行条件写受阻和由哪个环境补验。明确要求本人操作或误判可照原文重发一次。' };
  }
  const unfinished = unfinishedClaim(text);
  if (unfinished) {
    log(dir, { ts: new Date().toISOString(), session: input.session_id || null, status: '已结束', verdict: 'block:ended-unfinished' }, env);
    return { decision: 'block', reason: endedReason(unfinished) };
  }
  const { status, verdict } = judge(turn, { lastMessage: input.last_assistant_message, capable: hasWrapTool(lines) });
  if (!status) return null;
  // 要他回话的收尾（缺按钮框的和带了按钮框的）都要有合格的「问你的依据」
  const asking = verdict === 'block' || verdict === 'pass:has-buttons';
  const problem = asking ? basisProblem(closing(text)?.next, { decided: decidedText(input.cwd) }) : 'ok';
  const final = problem === 'ok' ? verdict : verdict === 'block' ? 'block:no-buttons-no-basis' : 'block:no-basis';
  log(dir, { ts: new Date().toISOString(), session: input.session_id || null, status, verdict: final }, env);
  if (problem !== 'ok') return { decision: 'block', reason: verdict === 'block' ? `${basisReason(status, problem)}\n\n确实属于该问的事时，还要补按钮框：\n${reason(status)}` : basisReason(status, problem) };
  return verdict === 'block' ? { decision: 'block', reason: reason(status) } : null;
}

export function run(input, env = process.env) {
  if (!input) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return null;
  const lines = fs.readFileSync(input.transcript_path, 'utf8').split('\n');
  const turn = lastTurn(lines);
  const text = input.last_assistant_message || turn?.texts.at(-1) || '';
  // 记账在「补过一次就放行」之前：被拦下后改成自己做的那一轮，代你定的行正是写在补发的这条消息里
  recordLedger(dir, input, ledgerEntries(text), turn?.id ?? null, env);
  if (input.stop_hook_active) return null;
  const base = runBase(input, env, dir, lines, turn, text);
  // 新检查出任何错都不能吃掉原有检查已经得出的结论（AK305-P2-03）
  let drafts = null;
  try {
    drafts = missingChangeList(turn, text);
  } catch {}
  if (!drafts) return base;
  log(dir, { ts: new Date().toISOString(), session: input.session_id || null, status: closing(text)?.status ?? null, verdict: 'block:no-change-list' }, env);
  return { decision: 'block', reason: base ? `${base.reason}\n\n另外：${changeListReason(drafts, { combined: true })}` : changeListReason(drafts) };
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
