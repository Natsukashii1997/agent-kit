#!/usr/bin/env node
// 收尾检查（Stop）。本轮最后一条消息写了「**当前状态**：〔状态词〕」时查两件事，各自命中就拦一次；另外把「代你定」记进账本。
//   1.〔已结束〕却自认没做完（#254）：同一条消息里写着「未验证」「没修」「替身通过」等。来由：2026-12-07 企微数字人报告自认三处没修、没逐屏对比，
//     状态却写〔已结束〕，被常浩整份作废。引号、反引号、代码块里的字是引用，不算；同一小句里说已经补完的也不算。
//     推断、顺带发现、范围外、已开 issue 的问题和「代你定」行，说的不是本次交付，也不算：规则要求把这些照实写出来，不能因为写了就拦（见 unfinishedClaim）。
//   2. 改过稿子却没列改动清单（#305）：本轮成功用 Edit / MultiEdit 改过已有的界面文件（html、css、vue、jsx、tsx 等），改过已发布的 Artifact，或用 lark-cli docs +update 改过飞书文档，
//     消息里没有「本轮改动：」这一行。来由：2026-12-08～12-21 复盘里 5 次纠正是改稿时动了没点名的术语、配色、图表，被要求改回。
//     不拦：本轮用 Write 新建的文件、本轮新发布的 Artifact（分不清哪个是新建的，本轮有新发布就整类不查）、本轮用 docs +create 新建过飞书文档（同理整类不查）。
//     只查有没有列，不判断清单内容对不对。飞书命令按 shell 拆段分词认，不认 echo 里的文字和 --help。
//   3. 代你定的账本（#211）：消息里每一行「代你定：…｜因为：…｜撤回：…」（可再带「｜影响：…」「｜守着：…」「｜证据：PR 或提交号」）
//     追加进状态目录的 owner-ledger.jsonl，供每天摘要和每周抽样审计用（tools/owner-ledger.mjs）。没有收尾状态的消息也记。
// 被拦下后只要补发一小段（含「当前状态」那一行），不用重发整条答复；补过一次（stop_hook_active）就放行。
// 消息取 Stop 输入的 last_assistant_message，没有才用会话记录里本轮最后一段文字。
// 一轮：从最后一条不是工具结果的 user 记录开始（文字、图片、附件都算），会话记录整份读，不截断。
// 2026-12-23 拆掉的（#314，登记见 docs/DECIDED.md）：「有没有按钮框」「问你的依据」两项是常浩选的；
// 「把跑测试交给本人」一项和判词里的「没跑测试」「没来得及」是会话代定。
// 用本机规则判断，不调模型、不外发；记录只写时间、会话、状态词、结论，不写正文。
// 出任何错都静默放行（退出 0、不输出）。状态目录里有 wrapup-guard.off 就整个不查（卸载不删它，重装后仍生效）。
// AGENT_KIT_NO_LOG=1 不写记录。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readStdin, segments, splitHeredocs, stateDir, stripWrappers, tokenize } from './lib/common.mjs';

export const LOG_FILE = 'wrapup-guard.jsonl';
export const OFF_FILE = 'wrapup-guard.off';
export const LEDGER_FILE = 'owner-ledger.jsonl';
const LEDGER_LINE = /^[\s>*•-]*代你定[：:]\s*(.+)$/gm;
const STATES = ['已结束', '等你决定', '等你操作', '后台进行中', '受阻'];
const STATUS = /\*\*当前状态\*\*[：:]\s*〔([^〕]+)〕/g;
const NEXT = /\*\*下一步\*\*[：:]([\s\S]*)/;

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

// 〔已结束〕= 交代的事全部做完、验证过。返回消息里自认没做完的词，没有返回 null
const UNFINISHED = /(?:尚?未经?|还?没有?)验证(?!码)|没验过|(?:尚?未|还?没有?)修(?![改订饰])|没改完|没对比|没逐屏|替身通过/;
// 同一小句里说的是「已经解决了」：否定（没有未验证的、无未修项）、补完（已补验、已修复）。
// 小句按标点切，也按转折词（但、不过、然而、可是、却、仍）和并列词（并且、同时、另外、此外、而且）切：
// 「本地已验证但线上未验证」要拦，一件事做完不能替另一件事销掉「未验证」（#255 审查 P2-02）
const RESOLVED = /没有未|无未|不存在未|没有没|已(?:经)?(?:全部|都)?(?:补|修复|修好|修完|验证|验过|通过|处理|关闭)|补齐|补上|补完/;
const CLAUSE = /[，,]|但是|但|不过|然而|可是|却|仍然|仍|并且|同时|另外|此外|而且/;
// 说的不是本次交付，不看（#314）：「代你定」行、括号里的推断、带 issue 链接的句子、拿「推断」「推测」「顺带发现」「范围外」开头的句子。
// 这几个词只在当标签用时才算：「根因推断是时区换算，已改，线上未验证」说的就是本次交付，要拦
const LEDGER_ROW = /^[\s>*•-]*代你定[：:].*$/gm;
const ASIDE = /[（(](?:推断|推测|范围外)[^）)]*/g;
const NOT_OURS = /issues\/\d+|^[\s>*#|•\d.、-]*我?(?:推断|推测|顺带发现|范围外)/;
const QUOTED_TEXT = /```[\s\S]*?```|`[^`\n]*`|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"/g;
export function unfinishedClaim(text) {
  if (closing(text)?.status !== '已结束') return null;
  for (const sentence of String(text).replace(LEDGER_ROW, '').replace(QUOTED_TEXT, '').replace(ASIDE, '').split(/[。；;！!？?\n]/)) {
    if (NOT_OURS.test(sentence)) continue;
    for (const clause of sentence.split(CLAUSE)) {
      const m = clause.match(UNFINISHED);
      if (m && !RESOLVED.test(clause)) return m[0];
    }
  }
  return null;
}

export function endedReason(word) {
  return [
    `wrapup-guard（agent-kit#254，按词判断，可能误判）：状态写的是〔已结束〕，答复里却写着「${word}」。〔已结束〕只用在交代的事全部做完并验证过的时候。`,
    '能现在补完的（验证、修好、对比）先补完；补不完的换成实际的状态词：要常浩看或操作用〔等你操作〕，卡住了用〔受阻〕并写明卡在哪。',
    '然后补发一小段：补了什么、结果怎样，末尾写「当前状态」那一行。这个词说的不是本次交付的东西（误判），就只重发「当前状态」那一行。',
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

export function changeListReason(drafts) {
  return [
    `wrapup-guard（agent-kit#305，按规则判断，可能误判）：本轮改过 ${drafts.slice(0, 5).join('、')}，答复里没有「本轮改动：」这一行。`,
    '补发一小段：「本轮改动：」单独一行，逐处写改了什么；常浩没点名的文字、配色、布局、图表有没有动也写明，动了的说明原因，没必要动的先改回去。末尾写「当前状态」那一行。',
    '如果这些是本轮新做的东西、不是改已有的稿子（误判），这一行写「本轮改动：新做，无原稿」。',
  ].join('\n');
}

function log(dir, entry, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${JSON.stringify(entry)}\n`);
  } catch {}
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

export function run(input, env = process.env) {
  if (!input) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return null;
  const turn = lastTurn(fs.readFileSync(input.transcript_path, 'utf8').split('\n'));
  const text = input.last_assistant_message || turn?.texts.at(-1) || '';
  // 记账在「补过一次就放行」之前：被拦下后补发的那条消息里也可能写着代你定的行
  recordLedger(dir, input, ledgerEntries(text), turn?.id ?? null, env);
  const status = closing(text)?.status;
  if (input.stop_hook_active || !status) return null;
  const unfinished = unfinishedClaim(text);
  // 认改稿的那段要解析各种工具参数，出错时不能吃掉前一条已经得出的结论（AK305-P2-03）
  let drafts = null;
  try {
    drafts = missingChangeList(turn, text);
  } catch {}
  const reasons = [];
  if (unfinished) reasons.push(['block:ended-unfinished', endedReason(unfinished)]);
  if (drafts) reasons.push(['block:no-change-list', changeListReason(drafts)]);
  for (const verdict of reasons.length ? reasons.map(r => r[0]) : ['pass']) log(dir, { ts: new Date().toISOString(), session: input.session_id || null, status, verdict }, env);
  if (!reasons.length) return null;
  const both = reasons.length > 1 ? ['上面两件事一起办完，合成一段补发，「当前状态」按办完后的实际情况写。'] : [];
  return { decision: 'block', reason: [...reasons.map(r => r[1]), ...both].join('\n\n') };
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
