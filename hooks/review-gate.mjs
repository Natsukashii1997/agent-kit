#!/usr/bin/env node
// 审查闸（agent-kit#326）：派给子 agent 的代码审查，审什么、怎么收尾、什么时候停，由程序管，不靠 AI 记得去翻契约。
// 来由：近 30 天能解析出上一轮结论的复审 124 次，75 次上一轮已经没有未决 P0/P1（人工抽查 14 次，12 次属实）。
//   有一次审了 10 轮：会话只读了契约前 40 行，管收口的条文在第 71 行以后，直到第 10 轮才第一次进上下文。
//
//   PreToolUse（Agent、Task、SendMessage）：认出是代码审查，就把这一轮的范围和收尾格式写进简报。
//     上一轮未决 P0/P1 已清零的不放行；要审的是新要求，简报里写一行「新范围：<原话或 issue 号>」再派。
//     到轮数上限仍有未决的不放行，交常浩定。
//   SubagentStop：审查方的最后一条没给受审版本、未决数、审查出口、作者下一步，或几行自相矛盾，打回补全一次；给齐了记账。
//
// 审查契约的执行条文以这里的 scopeText 为准，《审查契约》只写判断标准和人要定的事。经驿窗送 ChatGPT 的，由驿窗自己的审核门管，不归这里。
// 账本：状态目录 review-gate/log.jsonl，只追加，只记编号和计数，不记简报和意见的正文。
// 出任何错都放行（退出 0），原因写到 stderr。状态目录里有 review-gate.off 就整个不管。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, readStdin, stateDir } from './lib/common.mjs';

export const OFF_FILE = 'review-gate.off';
export const DEFAULT_LIMIT = 10;
const KEEP_DAYS = 45; // 更早的记录不看：分支名、PR 早就换了事
const EXITS = ['通过', '返修', '证据不足暂停', '决策升级'];
const MARK = /〔审查闸 (rg-[0-9a-f]{8}) 第 (\d+) 轮〕/g;

// ———— 认审查 ————
const REVIEW = /审查|复审|复核|复查|评审|终审|\breview(?:er|ing)?\b/i;
// 标题没写审查时，开头要明说这次就是来审的；只是提到「审查通过之后」「为全面审查收集证据」的不算
const ROLE = /(?:你是|作为|担任)[^。\n]{0,24}(?:审查|评审|复核|审核)|(?:请|做)[^。\n]{0,40}(?:代码审查|审查|复审|复核|复查|评审)|\breview (?:the|this|a|an)\b/i;
const CODE = /代码|\bdiff\b|\bPR\b|提交|commit|分支|改动|返修/i;
// 审的是方案、报告、文案，不是代码：P0/P1 和提交号对它们没有意义
const DOC = /方案|设计稿|文档|报告|文案|清单|教材|课件|规划|需求|计划/;
// 提交号要像提交号：路径、会话号里的十六进制串和纯数字的日期都不算
const SHA = /(?<![\w/.-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/-])/;
const ANCHOR = /\bPR\s*#?\s*\d+|\bPR\s+[\w./-]+#\d+|\/pull\/\d+|\bgit (?:diff|show|log)\b/i;
const READONLY = /只读|不(?:要|许|得|能|准)?(?:改|修改|动)(?:任何|仓库|工作区|代码|文件|它|里)|不要(?:修改|改动|写)|read[- ]only|(?:do not|don't|never) (?:edit|modify|change|write)/i;

// 新派的子 agent：标题或开头说的是审查代码，有版本可对，而且是只读的
export function isReviewDispatch({ title = '', body = '' }) {
  const head = `${title}\n${body.slice(0, 300)}`;
  if (DOC.test(title) && !CODE.test(title)) return false;
  return (REVIEW.test(title) || ROLE.test(body.slice(0, 300))) && CODE.test(head) && (SHA.test(body) || ANCHOR.test(body)) && READONLY.test(body);
}
// 给已经审过这条链的子 agent 追加的消息：说到审查，并且给了版本或轮次。发给别的会话、别的子 agent 的不看
export const isFollowUp = body => REVIEW.test(body.slice(0, 300)) && (SHA.test(body) || ANCHOR.test(body) || /第\s*\S{1,3}\s*轮/.test(body));

// ———— 是哪条审查链 ————
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
const quiet = fn => {
  try {
    return fn();
  } catch {
    return '';
  }
};

// 简报里写到的第一个 Git 目录，没有就用会话所在目录。只认目录：简报常以「先读 …/子agent须知.md」开头，那是规矩所在的仓库，不是受审的
function repoDir(body, cwd) {
  for (const m of body.matchAll(/(?:^|[\s（(：:`"'「])((?:~|\/)[^\s`"'「」，。；）)]+)/g)) {
    const p = m[1].replace(/^~(?=\/)/, os.homedir());
    const top = quiet(() => fs.statSync(p).isDirectory()) && quiet(() => git(p, 'rev-parse', '--show-toplevel'));
    if (top) return top;
  }
  return quiet(() => git(cwd || '.', 'rev-parse', '--show-toplevel'));
}

// 同一个验收目标的几种认法，对上一种就是同一条链：PR、分支、审查方。主分支和分离头指针认不出是哪件事，不用
export function chainKeys(body, cwd) {
  const top = repoDir(body, cwd);
  const common = top && quiet(() => git(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repo = common ? path.basename(path.dirname(common)) : '';
  const branch = top ? quiet(() => git(top, 'rev-parse', '--abbrev-ref', 'HEAD')) : '';
  // PR 写了仓库名的以写的为准，没写的才用目录所在的仓库
  const named = body.match(/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/) || body.match(/\bPR\s+(?:[\w.-]+\/)?([\w.-]+)#(\d+)/i);
  const bare = body.match(/\bPR\s*#?\s*(\d+)/i);
  const pr = named ? `${named[1]}#${named[2]}` : bare && repo && `${repo}#${bare[1]}`;
  return {
    head: top ? quiet(() => git(top, 'rev-parse', 'HEAD')) : '',
    keys: [pr && `pr:${pr}`, branch && !/^(?:HEAD|main|master)$/.test(branch) && `branch:${repo}:${branch}`].filter(Boolean),
  };
}

// ———— 账本 ————
const logFile = dir => path.join(dir, 'review-gate', 'log.jsonl');
export function readLog(dir, now = Date.now()) {
  return quiet(() => fs.readFileSync(logFile(dir), 'utf8')).split('\n').map(parseJson).filter(e => e?.chain && now - Date.parse(e.t) < KEEP_DAYS * 864e5);
}
export function append(dir, event) {
  const row = { t: new Date().toISOString(), ...event };
  if (process.env.AGENT_KIT_NO_LOG === '1') return row;
  fs.mkdirSync(path.dirname(logFile(dir)), { recursive: true });
  fs.appendFileSync(logFile(dir), `${JSON.stringify(row)}\n`);
  return row;
}

// 一条链现在的样子。同一轮可以有几个审查方，未决问题取并集；since 是最近一次基线，上限从它数起，total 一直累计
export function fold(events, chain) {
  const st = { chain, n: 0, since: 0, keys: new Set(), agents: new Set(), by: new Map(), verdicts: [], last: '' };
  for (const e of events) {
    if (e.chain !== chain) continue;
    st.last = e.t;
    if (e.ev === 'send') {
      if (e.n !== st.n) st.verdicts = [];
      if (e.mode === '基线' && e.n !== st.n) st.since = e.n;
      st.n = e.n;
      for (const k of e.keys || []) st.keys.add(k);
    }
    if (e.agent) {
      st.agents.add(e.agent);
      if (e.by) st.by.set(e.agent, e.by);
    }
    if (e.ev === 'verdict' && e.n === st.n) {
      st.verdicts = [...st.verdicts.filter(v => v.agent !== e.agent), e];
    }
  }
  st.open = [...new Set(st.verdicts.flatMap(v => v.open || []))].sort();
  st.cleared = st.verdicts.length > 0 && !st.open.length && st.verdicts.every(v => v.p0 + v.p1 === 0) && !st.verdicts.some(v => v.exit === '证据不足暂停');
  return st;
}

export function findChain(events, { mark, to, keys }) {
  const live = [...new Set(events.map(e => e.chain))].reverse().map(id => fold(events, id));
  return live.find(s => s.chain === mark) || live.find(s => to && s.agents.has(to)) || live.find(s => keys.some(k => s.keys.has(k))) || null;
}

export function limitOf(home = os.homedir()) {
  const cfg = parseJson(quiet(() => fs.readFileSync(path.join(home, 'Library/Application Support/app.postpane.mac/chatgpt/config.json'), 'utf8')));
  const n = Number(cfg?.reviewLimit);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_LIMIT;
}

// ———— 写进简报的话 ————
const TAIL = head => `结尾给这四行，每行单独写：
受审版本：<实际审过的完整 40 位提交号>${head ? `（工作区现在是 ${head}，不一样就写你实际审的）` : ''}
未决：P0 <条数>，P1 <条数>
审查出口：<通过、返修、证据不足暂停、决策升级，选一个>
作者下一步：<通过写「不再送审；P2/P3 写进 PR 遗留栏」；返修写「只修 P1-01、P1-02；P2/P3 写进 PR 遗留栏，不改代码」，换成实际未决的编号；证据不足暂停写「只补 …」；决策升级写「交常浩定 …」>
未决都是 0 时，出口不能是返修；还有未决 P0/P1 时，出口不能是通过。`;

export function scopeText({ chain, n, mode, open = [], from = '', head = '' }) {
  const lead = `〔审查闸 ${chain} 第 ${n} 轮〕${mode}。这一段由程序加上，和上文冲突时以这一段为准。`;
  const level = 'P0/P1 只给不修就不能合入的问题，写出失败路径（什么输入或状态，得到什么错误结果）或违反的约束；写不出的、理论上可能但走不到的，记 P2/P3。P2/P3 是建议，不挡合入。';
  if (mode === '基线') return [lead, '把阻断问题一次列全。和本次改动无关的优化、命名、措辞不列。', level, '编号写成 P1-01、P2-01，以后各轮不换号。', TAIL(head)].join('\n');
  const diff = from && head ? `（git diff ${from.slice(0, 12)} ${head.slice(0, 12)}）` : '';
  return [
    lead,
    `只看三件事：上一轮未决的 ${open.join('、') || '问题'} 修得对不对；这次返修的改动${diff}和它直接影响的路径，有没有带出新的 P0/P1；上一轮要求补的证据齐了没有。`,
    '不重新全面扫描，不重提已关闭的问题，不因为 P2/P3 要求返修。上文如果要你再找新问题，按这一条收窄。',
    level,
    '新报的 P1 另写一句：是这次返修带出来的，还是以前漏看的。',
    TAIL(head),
  ].join('\n');
}

const SCOPE = /^[\s>*-]*新范围[：:]\s*(\S.{3,})$/m;
// 哪一家在审。一家审过、清零了，换另一家再审是流程要求的，不算重复送审
export const familyOf = input => (/^codex\b/i.test(input.subagent_type || '') || /\b(?:codex|chatgpt|gpt|gemini)\b/i.test(`${input.description || ''}\n${String(input.prompt || '').slice(0, 200)}`) ? 'other' : 'claude');
// 重发时去掉上次由程序加的那一段。只认完整的开头：简报里引用一下记号的，后面的正文不能跟着丢
const strip = body => body.replace(/\n*〔审查闸 rg-[0-9a-f]{8} 第 \d+ 轮〕(?:基线|复核)。这一段由程序加上[\s\S]*$/, '');

// 派审查之前。返回钩子输出；不归这里管的返回 null
export function dispatch(d, { dir, home, now = Date.now() } = {}) {
  const input = d.tool_input || {};
  const field = d.tool_name === 'SendMessage' ? 'message' : 'prompt';
  if (typeof input[field] !== 'string') return null;
  const events = readLog(dir, now);
  const to = d.tool_name === 'SendMessage' ? String(input.to || '') : '';
  const body = strip(input[field]);
  if (to ? !events.some(e => e.agent === to) || !isFollowUp(body) : !isReviewDispatch({ title: String(input.description || ''), body })) return null;
  const { head, keys } = chainKeys(body, d.cwd);
  const st = findChain(events, { mark: [...input[field].matchAll(MARK)].at(-1)?.[1], to, keys });
  const deny = (why, reason) => {
    append(dir, { ev: 'deny', chain: st.chain, n: st.n, why, session: d.session_id || null });
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  };
  const scope = body.match(SCOPE)?.[1];
  const by = to ? st?.by.get(to) || 'claude' : familyOf(input);
  let n = 1;
  let mode = '基线';
  if (st) {
    if (scope && st.verdicts.length) n = st.n + 1;
    else if (st.cleared && !st.verdicts.some(v => (v.by || 'claude') === by)) n = st.n; // 另一家还没审过这一版
    else if (st.cleared) {
      return deny('cleared', `已拦下：这条审查链第 ${st.n} 轮未决 P0 0、P1 0，已经收口，不再送审。P2/P3 写进 PR 的遗留栏；想顺手改的直接改，在 PR 里写明「补改未复审」和提交号。`
        + '要审的是新要求或新增功能（不是上一轮意见的返修），在简报里单独写一行「新范围：<常浩原话或 issue 号>」再派。');
    } else if (!st.verdicts.length) [n, mode] = [st.n, st.n === st.since ? '基线' : '复核']; // 这一轮还没出结论：并行的审查方，或重派
    else [n, mode] = [st.n + 1, '复核'];
    const limit = limitOf(home);
    if (mode === '复核' && n > st.n && n - st.since >= limit) {
      return deny('limit', `已拦下：这条审查链到了 ${limit} 轮上限，还有未决的 ${st.open.join('、')}。停下来交常浩定，只写三项：没关闭的 P0/P1 和各试过什么修法；剩几条 P2/P3；现在合入风险多大。他同意再审，简报里写一行「新范围：<他的原话>」。`);
    }
  }
  // 编号从 PR 或分支算出来：同时派两个审查方时，两边各跑一个钩子，也要落到同一条链上
  const chain = st?.chain || `rg-${keys.length ? crypto.createHash('sha256').update(keys[0]).digest('hex').slice(0, 8) : crypto.randomBytes(4).toString('hex')}`;
  const from = st?.verdicts.map(v => v.sha).filter(Boolean).at(-1) || '';
  append(dir, { ev: 'send', chain, n, mode, keys, ...(to && { agent: to }), ...(scope && { scope: true }), by, head, session: d.session_id || null });
  const text = `${body.trimEnd()}\n\n${scopeText({ chain, n, mode, open: st?.open, from, head })}`;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input, [field]: text } } };
}

// ———— 收审查方的结论 ————
const plain = s => String(s || '').replace(/[*`_]/g, '');
export function parseVerdict(text) {
  const s = plain(text);
  const last = re => [...s.matchAll(re)].at(-1);
  const count = last(/未决[：:]\s*P0\s*[：:]?\s*(\d+)\s*条?\s*[，,、；;]?\s*P1\s*[：:]?\s*(\d+)/g);
  const next = last(/^[\s>-]*作者下一步[：:]\s*(.+)$/gm)?.[1]?.trim() || '';
  return {
    sha: last(/受审(?:版本|提交)[：:]\s*([0-9a-f]{40})\b/gi)?.[1]?.toLowerCase() || '',
    p0: count ? Number(count[1]) : null,
    p1: count ? Number(count[2]) : null,
    exit: last(new RegExp(`审查出口[：:]\\s*(${EXITS.join('|')})`, 'g'))?.[1] || '',
    next,
    open: [...new Set(next.match(/P[01]-\d+/g) || [])],
    minor: new Set(s.match(/\bP[23]-\d+/g) || []).size,
  };
}

export function verdictProblems(v) {
  const out = [];
  if (!v.sha) out.push('缺「受审版本：<完整 40 位提交号>」');
  if (v.p0 === null) out.push('缺「未决：P0 n，P1 n」');
  if (!v.exit) out.push('缺「审查出口：通过 / 返修 / 证据不足暂停 / 决策升级」');
  if (!v.next) out.push('缺「作者下一步：…」');
  if (v.p0 === null || !v.exit) return out;
  const open = v.p0 + v.p1;
  if (!open && v.exit === '返修') out.push('未决都是 0，出口却是返修：P2/P3 不挡合入，改成通过；确实不修就不能合入的，升为 P1 并写出失败路径');
  if (open && v.exit === '通过') out.push(`还有 ${open} 条未决 P0/P1，出口不能是通过`);
  if (v.exit === '返修' && v.next && v.open.length !== open) out.push(`「作者下一步」点名了 ${v.open.length} 条 P0/P1，未决写的是 ${open} 条，对不上`);
  return out;
}

// 子 agent 收工时。简报里没有审查闸的记号，就不归这里管
export function finish(d, { dir } = {}) {
  // 绝大多数子 agent 不是来审查的：这个会话没派过审查，就不去读它的记录
  const sends = readLog(dir).filter(e => e.ev === 'send' && e.session === (d.session_id || null));
  const file = d.agent_transcript_path;
  if (!sends.length || !file || !fs.existsSync(file)) return null;
  let mark = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('审查闸 rg-') || !line.includes('"user"')) continue;
    const m = parseJson(line);
    if (m?.type !== 'user') continue;
    const c = m.message?.content;
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter(x => x?.type === 'text').map(x => x.text).join('\n') : '');
    mark = [...text.matchAll(MARK)].at(-1) || mark;
  }
  if (!mark) return null;
  const [, chain, n] = mark;
  const by = sends.findLast(e => e.chain === chain && e.n === Number(n))?.by || 'claude';
  const v = parseVerdict(d.last_assistant_message);
  const problems = verdictProblems(v);
  if (problems.length && !d.stop_hook_active) {
    append(dir, { ev: 'format', chain, n: Number(n), agent: d.agent_id });
    return { decision: 'block', reason: `审查闸：${problems.join('；')}。把整份审查意见连同改好的结尾四行重新完整发一遍，作者只看得到你最后这一条。` };
  }
  // 打回过一次还不全的照样放行。未决数读不出来的不记结论，只记是谁审的：下一次派审查仍算这一轮，不会误拦
  if (v.p0 === null) {
    append(dir, { ev: 'unread', chain, n: Number(n), agent: d.agent_id, by });
    return null;
  }
  const { next, ...rest } = v;
  append(dir, { ev: 'verdict', chain, n: Number(n), agent: d.agent_id, by, ...rest, session: d.session_id || null });
  return null;
}

export function run(d, env = process.env) {
  if (!d) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  const home = env.HOME || os.homedir();
  if (d.hook_event_name === 'SubagentStop') return finish(d, { dir });
  if (d.hook_event_name === 'PreToolUse' && /^(?:Agent|Task|SendMessage)$/.test(d.tool_name || '')) return dispatch(d, { dir, home });
  return null;
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (err) {
    process.stderr.write(`agent-kit review-gate 出错，本次未检查：${err.message}\n`);
  }
  process.exitCode = 0;
}
