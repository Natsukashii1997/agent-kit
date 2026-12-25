#!/usr/bin/env node
// 审查闸（agent-kit#326）：派给子 agent 的代码审查，审什么、怎么收尾、什么时候停，由程序管，不靠 AI 记得去翻契约。
// 来由：近 30 天能解析出上一轮结论的复审 124 次，75 次上一轮已经没有未决 P0/P1（人工抽查 14 次，12 次属实）。
//   有一次审了 10 轮：会话只读了契约前 40 行，管收口的条文在第 71 行以后，直到第 10 轮才第一次进上下文。
//   只改文档不管用：2026-12-24 盲测里旧规则那组 3 次都读全了契约，照样在第 1 轮把 4 条小意见全改了；带这道闸的 9 次一次没犯。
//
//   PreToolUse（Agent、Task、SendMessage）：认出是代码审查，就把这一轮的范围和收尾格式写进简报，编上这次派出的号。
//     这一轮派出的都通过了，不放行。真有新要求，简报里写一行「新范围：<原话或 issue 号>，不只是上一轮的 P2/P3」再派；没写后半句的、写着 P2/P3 编号的都不放行。
//     放行的这一轮，叫审查方先看上次受审到现在的差异，只有小意见的补改就不往下审（#338）。
//     常浩点名要再审的，写一行「新范围：常浩点名再审，<原话>」。是不是真点名，由审查方看原话，程序不猜。
//     有人没交结论的，重派仍算这一轮；要补证据、等常浩定的，下一轮按复核走。到轮数上限仍有未决的不放行，交常浩定。
//     给审查方的消息只是追问的（没点新提交号，也没请它再审），原样放过。
//   SubagentStop：审查方的最后一条没给受审版本、未决数、审查出口、作者下一步，或几行自相矛盾，打回补全一次；给齐了记账。
//     已经交过结论、这次是答追问的，不催格式。
//
// 审查契约的执行条文以这里的 scopeText 为准，《审查契约》只写判断标准和人要定的事。经驿窗送 ChatGPT 的，由驿窗自己的审核门管，不归这里。
// 账本：状态目录 review-gate/log.jsonl，只追加，只记编号和计数，不记简报和意见的正文。
//   family 是哪一家在审。2026-12-25 以前记的是 by，按词认的，认错过（#336），不读。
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
const PARALLEL_MS = 6e4; // 一分钟内派出去的算并行；隔得更久又派一次，是顶替前面没回音的那位
const MARK = /〔审查闸 (rg-[0-9a-f]{8}) 第 (\d+) 轮 #([0-9a-f]{4})〕/g; // 审查链、轮次、哪一次派出

// ———— 认审查 ————
const REVIEW = /审查|复审|评审|终审|\breview(?:er|ing)?\b/i;
// 「复核」「复查」也用在核对数字、线上状态上：标题里核的是代码改动才算
const RECHECK = /复核|复查/;
const CHANGE = /代码|返修|改动|修复|增量|提交|\bdiff\b|\bcommit\b/i;
const FACT = /测试结果|正文|数字|数据|口径|线上|版本|状态|截图|文案/;
// 标题没写审查时，开头要明说这次就是来审的；只是提到「审查通过之后」「为全面审查收集证据」的不算
const ROLE = /(?:你是|作为|担任|这次是)[^。\n]{0,24}(?:审查|评审|审核)|(?:请|做)[^。\n]{0,40}(?:审查|复审|评审)|\breview (?:the|this|a|an)\b/i;
const CODE = /代码|\bdiff\b|\bPR\b|提交|commit|分支|改动|返修/i;
// 审的是方案、报告、文案，不是代码：P0/P1 和提交号对它们没有意义
const DOC = /方案|设计稿|文档|报告|文案|清单|教材|课件|规划|需求|计划/;
// 提交号要像提交号：路径、会话号里的十六进制串和纯数字的日期都不算；a..b 两头都算
const SHA = /(?<![\w/.-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/-])/g;
const shasIn = s => (s.replace(/\.{2,3}/g, ' ').match(SHA) || []).map(x => x.slice(0, 7));
const ANCHOR = /\bPR\s*#?\s*\d+|\bPR\s+[\w./-]+#\d+|\/pull\/\d+|\bgit (?:diff|show|log)\b/i;
const READONLY = /只读|不(?:要|许|得|能|准)?(?:改|修改|动)(?:任何|仓库|工作区|代码|文件|它|里)|不要(?:修改|改动|写)|read[- ]only|(?:do not|don't|never) (?:edit|modify|change|write)/i;

// 新派的子 agent：标题或开头说的是审查代码，有版本可对，而且是只读的
export function isReviewDispatch({ title = '', body = '' }) {
  const start = body.slice(0, 300);
  if (DOC.test(title) && !CODE.test(title)) return false;
  const recheck = RECHECK.test(title) && !REVIEW.test(title);
  if (recheck && FACT.test(title) && !CHANGE.test(title)) return false;
  return (REVIEW.test(title) || ROLE.test(start) || (recheck && CHANGE.test(title))) && CODE.test(`${title}\n${start}`) && (shasIn(body).length > 0 || ANCHOR.test(body)) && READONLY.test(body);
}

const SCOPE = /^[\s>*-]*新范围[：:]\s*(\S.{3,})$/m;
// 「请复审」「再审一遍」「只审增量」算；「不用再审」「审查意见里」「重新审视」不算
const AGAIN = /^\s*(?:复审|复核|复查|重审|续审|补审)|(?<!不|不用|不必|不要|不需要|无需|别)(?:请|再|继续|重新|只)(?:你|再|只|继续|重新|独立|只读|帮忙|帮我|做[^。\n]{0,12}|对[^。；\n]{0,30}做[^。\n]{0,12})?(?:再|只|独立|只读)?(?:复审|复核|复查|复看|审查|审核|审(?![视美计批定]))(?![查核]?(?:意见|结论|结果|报告|请求|方|员|人|里|中|的|时|过|了))|\bre-?review\b|\breview (?:round|again|PR\b|the (?:new|last|latest))/i;
// 收口之后再审，「新范围」要写明不只是上一轮的小意见。光有原话、issue 号不算数：他说「先改小毛病」也是原话，是让改，不是让再审（#338）
const MORE = /(?:不只?是|不[仅光单]是?)[^。；;，,\n]{0,3}上一?轮[^。；;，,\n]{0,6}(?:P[23]|意见)/;
// 常浩点名要再审的，会话在引号外面写明这几个字。原话什么意思不靠词去猜：猜过，「没必要再审」被当成要再审，「重新审查一遍」反倒被拦（#339）
const NAMED = /(?:他|常浩|用户|需求方)点名要?再审/;
const unquoted = s => s.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, '');
const CN = '零一二三四五六七八九十';
const roundNo = s => {
  if (/^\d+$/.test(s)) return Number(s);
  const [tens, ones] = s.includes('十') ? s.split('十') : ['零', s];
  return (tens ? CN.indexOf(tens) : 1) * 10 + (ones ? CN.indexOf(ones) : 0);
};
// 给审查方的消息是不是又一轮：写了新范围、请它再审、写着更后面的轮次，或者点了这条链上没出现过的提交号。都不是的就是追问
export function asksAgain(body, st) {
  const start = body.slice(0, 300);
  if (SCOPE.test(body) || AGAIN.test(start)) return true;
  return !!st && ([...start.matchAll(/第\s*(\d+|[一二三四五六七八九十]+)\s*轮/g)].some(m => roundNo(m[1]) > st.n) || shasIn(body).some(x => !st.seen.has(x)));
}

// ———— 是哪条审查链 ————
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
const quiet = fn => {
  try {
    return fn();
  } catch {
    return '';
  }
};

// 目录在哪条工作分支上。主分支和分离头指针认不出是哪件事，算没有
const branchOf = top => {
  const on = quiet(() => git(top, 'rev-parse', '--abbrev-ref', 'HEAD'));
  return /^(?:HEAD|main|master)$/.test(on) ? '' : on;
};

// 简报里写到的 Git 目录，先取在工作分支上的，没有就取第一个。只认目录：简报常以「先读 …/子agent须知.md」开头，那是规矩所在的仓库，不是受审的
function repoIn(body) {
  let first = '';
  for (const m of body.matchAll(/(?:^|[\s（(：:`"'「])((?:~|\/)[^\s`"'「」，。；、（）()]+)/g)) {
    const p = m[1].replace(/^~(?=\/)/, os.homedir());
    const top = quiet(() => fs.statSync(p).isDirectory()) && quiet(() => git(p, 'rev-parse', '--show-toplevel'));
    if (top && branchOf(top)) return top;
    first ||= top;
  }
  return first;
}

// 审的是哪个 PR：标题里写的优先，再看正文；写了仓库名的优先于光写编号的。几个不同的不猜，说了不在范围内、上一个、下层的不算
function prIn(title, body, repo) {
  const target = body.split(/[，,。；;（）()\n]/).filter(s => !/不在|不审|不看|不碰|不管|不归|不属于|下层|上一个|前一个|另一个/.test(s)).join('\n');
  for (const text of [title, target]) {
    const named = [...text.matchAll(/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/g), ...text.matchAll(/\bPR\s+(?:[\w.-]+\/)?([A-Za-z][\w.-]*)#(\d+)/gi)].map(m => `${m[1]}#${m[2]}`);
    const bare = repo ? [...text.matchAll(/\bPR\s*#?\s*(\d+)(?!\d|\s*[个条次份轮处项])/gi)].map(m => `${repo}#${m[1]}`) : [];
    const found = new Set(named.length ? named : bare);
    if (found.size) return found.size === 1 ? [...found][0] : '';
  }
  return '';
}

// 这次审的是哪件事，从准到不准：简报写明的目录在哪条分支（branch）、哪个 PR（pr）、会话自己在哪条分支（near，只作旁证）
export function chainKeys({ title = '', body = '', cwd }) {
  const named = repoIn(body);
  const top = named || quiet(() => git(cwd || '.', 'rev-parse', '--show-toplevel'));
  const common = top && quiet(() => git(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repo = common ? path.basename(path.dirname(common)) : '';
  const on = top && branchOf(top);
  const branch = on && `${repo}:${on}`;
  const pr = prIn(title, body, repo);
  return {
    head: named || branch ? quiet(() => git(top, 'rev-parse', 'HEAD')) : '',
    keys: [named && branch && `branch:${branch}`, pr && `pr:${pr}`, !named && branch && `near:${branch}`].filter(Boolean),
  };
}

// 和已有的一条链是不是同一件事：两边都有分支就比分支，不然都有 PR 就比 PR，对上是 2，对不上是 -1；只有旁证对上是 1；认不出是 0
function relation(st, keys) {
  const has = (mine, theirs = mine) => keys.some(k => k.startsWith(`${mine}:`) && st.keys.has(theirs + k.slice(mine.length)));
  for (const kind of ['branch', 'pr']) {
    if (keys.some(k => k.startsWith(`${kind}:`)) && [...st.keys].some(k => k.startsWith(`${kind}:`))) return has(kind) ? 2 : -1;
  }
  return has('branch', 'near') || has('near', 'branch') || has('near') ? 1 : 0;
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

// 这一位的意见清了：没有未决 P0/P1，也不是在等证据、等常浩定
const settled = v => v.p0 + v.p1 === 0 && !['证据不足暂停', '决策升级'].includes(v.exit);

// 一条链现在的样子。同一轮可以有几个审查方，按派出编号对结论；since 是最近一次基线，上限从它数起
export function fold(events, chain) {
  const st = { chain, n: 0, since: 0, mode: '基线', keys: new Set(), agents: new Set(), family: new Map(), seen: new Set(), sends: [], verdicts: new Map(), late: [], asked: [], from: '' };
  const given = new Set();
  for (const e of events) {
    if (e.chain !== chain) continue;
    if (e.ev === 'send') {
      if (e.n !== st.n) {
        if (e.mode === '基线') st.since = e.n;
        Object.assign(st, { n: e.n, mode: e.mode, sends: [], verdicts: new Map(), late: [], asked: e.open || [], from: e.from || '' });
      }
      st.sends.push({ id: e.id, at: Date.parse(e.t), family: e.family || 'claude' });
      for (const k of e.keys || []) st.keys.add(k);
      for (const x of e.seen || []) st.seen.add(x);
    }
    const sent = st.sends.find(x => x.id === e.id);
    if (e.agent) {
      st.agents.add(e.agent);
      if (e.family) st.family.set(e.agent, e.family);
      if (sent) sent.agent = e.agent;
    }
    if (e.ev === 'unread' && sent) sent.gone = true;
    if (e.ev === 'verdict') {
      if (e.sha) st.seen.add(e.sha.slice(0, 7));
      if (e.n === st.n) st.verdicts.set(e.agent, e);
      else if (!given.has(e.id) && !settled(e)) st.late.push(e); // 前几轮的审查方这时才交结论
      given.add(e.id);
    }
  }
  // 还在等哪几家：没交结论，也没有被后来派的顶替（同一位又收到消息、交回来读不出结论、隔了一会儿又派了一位）
  st.waiting = new Set(st.sends.filter((x, i) => !given.has(x.id) && !st.sends.slice(i + 1).some(y => x.gone || (x.agent && x.agent === y.agent) || y.at - x.at > PARALLEL_MS)).map(x => x.family));
  const unsettled = [...st.verdicts.values(), ...st.late].filter(v => !settled(v));
  st.open = [...new Set(unsettled.flatMap(v => v.open || []))].sort();
  st.blocked = unsettled.some(v => v.p0 + v.p1 > 0);
  st.clear = st.verdicts.size > 0 && !unsettled.length;
  return st;
}

export function findChain(events, { mark, to, keys }) {
  const live = [...new Set(events.map(e => e.chain))].reverse().map(id => fold(events, id));
  const fits = s => relation(s, keys) !== -1;
  const near = live.filter(s => relation(s, keys) > 0).sort((a, b) => relation(b, keys) - relation(a, keys));
  return live.find(s => s.chain === mark && fits(s)) || live.find(s => to && s.agents.has(to) && fits(s)) || near[0] || null;
}

export function limitOf(home = os.homedir()) {
  const cfg = parseJson(quiet(() => fs.readFileSync(path.join(home, 'Library/Application Support/app.postpane.mac/chatgpt/config.json'), 'utf8')));
  if (cfg?.reviewLimit === null) return Infinity; // 驿窗里选了「不限」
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
const ONLY_MINOR = '只有 P2/P3 的补改'; // 审查方核出来不该送审的，「作者下一步」里带这几个字

export function scopeText({ chain, n, id = '0000', mode, open = [], from = '', head = '' }) {
  const lead = `〔审查闸 ${chain} 第 ${n} 轮 #${id}〕${mode}。这一段由程序加上，和上文冲突时以这一段为准。`;
  const level = 'P0/P1 只给不修就不能合入的问题，写出失败路径（什么输入或状态，得到什么错误结果）或违反的约束；写不出的、理论上可能但走不到的，记 P2/P3。P2/P3 是建议，不挡合入。';
  // 上一轮通过之后重新开审的：先核是不是真有新东西，或者真是常浩要再审
  const recheck = `先核一件事：上一轮审到 ${from.slice(0, 12)}，已经通过。「新范围」写着常浩点名再审、引的原话也确实是这个意思的，或者上文点名要审、上一轮没审过的，照常审。其余的看 git diff ${from.slice(0, 12)} ${head.slice(0, 12) || '<这次的受审提交>'}，上一轮提了什么见 PR 正文和提交说明：只有上一轮 P2/P3 的补改，顶多顺带改了说明、截图（产品本身就是文档的，文档照代码看），就不往下审，四行照写，出口写通过，作者下一步写「不再送审：这次${ONLY_MINOR}，PR 里写「补改未复审」和提交号」；有一处不是，或者说不清，就照常审。`;
  if (mode === '基线') return [lead, ...(from ? [recheck] : []), '把阻断问题一次列全。和本次改动无关的优化、命名、措辞不列。', level, '编号写成 P1-01、P2-01，以后各轮不换号。', TAIL(head)].join('\n');
  const diff = from && head ? `（git diff ${from.slice(0, 12)} ${head.slice(0, 12)}）` : '';
  return [
    lead,
    `只看三件事：${open.length ? `上一轮未决的 ${open.join('、')} 修得对不对` : '上一轮没关的事处理得对不对'}；这次返修的改动${diff}和它直接影响的路径，有没有带出新的 P0/P1；上一轮要求补的证据、要定的事，齐了没有。`,
    '不重新全面扫描，不重提已关闭的问题，不因为 P2/P3 要求返修。上文如果要你再找新问题，按这一条收窄。',
    level,
    '新报的 P1 另写一句：是这次返修带出来的，还是以前漏看的。',
    TAIL(head),
  ].join('\n');
}

// 哪一家在审。一家审过、清零了，换另一家再审是流程要求的，不算重复送审。
// 只看子 agent 的类型，不在简报里找 codex、chatgpt 这些词：工作目录就叫 Documents/ChatGPT，找词认错过二十来次（#336）
export const familyOf = input => (/^codex\b/i.test(input.subagent_type || '') ? 'other' : 'claude');
// 重发时去掉上次由程序加的那一段。只认完整的开头，到固定的最后一句为止：引用一下记号的、写在那一段后面的话，都不能丢
const strip = body => body.replace(/\n*〔审查闸 rg-[0-9a-f]{8} 第 \d+ 轮 #[0-9a-f]{4}〕(?:基线|复核)。这一段由程序加上[\s\S]*?(?:还有未决 P0\/P1 时，出口不能是通过。|$)/, '');

// 收口之后怎么办，几处拦截共用
const REOPEN = '常浩说「先改小毛病」「都改了吧」，是让你改，不是让你再审一轮：P2/P3 改完不送审，在 PR 里写明「补改未复审」和提交号，接着往下走。'
  + '下面三种才再派，在简报里单独写一行：真有新要求，或者夹进了别的代码改动（顺带改的说明、截图不算；产品本身就是文档的，文档照代码看）的，写「新范围：<常浩原话或 issue 号，改了什么>，不只是上一轮的 P2/P3」；'
  + '通过之后又改了 P0/P1 那几处的，写「新范围：<P0/P1 编号，改了什么>」；常浩点名要再审的，写「新范围：常浩点名再审，<原话>」。审查方开审前先核这一行，对不上就不往下审。';

// 派审查之前。返回钩子输出；不归这里管的返回 null
export function dispatch(d, { dir, home, now = Date.now() } = {}) {
  const input = d.tool_input || {};
  const field = d.tool_name === 'SendMessage' ? 'message' : 'prompt';
  if (typeof input[field] !== 'string') return null;
  const events = readLog(dir, now);
  const to = d.tool_name === 'SendMessage' ? String(input.to || '') : '';
  const title = String(input.description || '');
  const body = strip(input[field]);
  if (to ? !events.some(e => e.agent === to) : !isReviewDispatch({ title, body })) return null;
  const { head, keys } = chainKeys({ title, body, cwd: d.cwd });
  const st = findChain(events, { mark: [...input[field].matchAll(MARK)].at(-1)?.[1], to, keys });
  if (to && !asksAgain(body, st)) return null;
  const deny = (why, reason) => {
    append(dir, { ev: 'deny', chain: st.chain, n: st.n, why, session: d.session_id || null });
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  };
  const scope = body.match(SCOPE)?.[1];
  const family = to ? st?.family.get(to) || 'claude' : familyOf(input);
  let [n, mode, open, from] = [1, '基线', [], ''];
  if (st) {
    const verdicts = [...st.verdicts.values()];
    const mine = verdicts.some(v => (v.family || 'claude') === family);
    // 这一家审过、清零了，再审要有新东西：「新范围」写明不只是小意见，或者点了又改过的 P0/P1（照契约第 4 节重审），或者常浩点名。还有人没交结论的不算收口
    const cleared = st.clear && mine && !st.waiting.has(family);
    if (cleared && scope && !/\bP[01]-\d+/.test(scope) && !NAMED.test(unquoted(scope))) {
      const minor = [...new Set(scope.match(/\bP[23]-\d+/g))];
      if (minor.length) return deny('minor', `已拦下：「新范围」写的是 ${minor.join('、')}。${REOPEN}`);
      if (!MORE.test(scope)) return deny('vague', `已拦下：上一轮已经收口，「新范围」没写明这次不只是上一轮的 P2/P3。${REOPEN}`);
    }
    if (scope && (verdicts.length || st.late.length)) {
      n = st.n + 1;
      const last = verdicts.map(v => v.sha).filter(Boolean).at(-1) || '';
      if (cleared && last !== head) from = last; // 没有新提交的没东西可比，照常审
    } else if (st.clear && !mine) n = st.n; // 另一家还没审过这一版
    else if (st.clear && !st.waiting.has(family)) {
      return deny('cleared', `已拦下：这条审查链第 ${st.n} 轮未决 P0 0、P1 0，已经收口，不再送审。P2/P3 写进 PR 的遗留栏，想顺手改的直接改。${REOPEN}`);
    } else if (st.blocked || (verdicts.length && !st.clear && !st.waiting.size)) {
      // 有未决的，或者都交了结论但在等证据、等常浩定：下一轮复核。这一轮还没人交结论时，它要核的照样没核完
      [n, mode] = [st.n + 1, '复核'];
      open = verdicts.length ? st.open : [...new Set([...st.asked, ...st.open])].sort();
      from = verdicts.map(v => v.sha).filter(Boolean).at(-1) || st.from;
    } else [n, mode, open, from] = [st.n, st.mode, st.asked, st.from]; // 还有人没交结论：并行的审查方，或重派
    const limit = limitOf(home);
    if (mode === '复核' && n > st.n && n - st.since >= limit) {
      return deny('limit', `已拦下：这条审查链到了 ${limit} 轮上限，还有未决的 ${open.join('、') || '事项'}。停下来交常浩定，只写三项：没关闭的 P0/P1 和各试过什么修法；剩几条 P2/P3；现在合入风险多大。他同意再审，简报里写一行「新范围：<他的原话>」。`);
    }
  }
  // 链的编号从分支或 PR 算出来：同时派两个审查方时，两边各跑一个钩子，也要落到同一条链上
  const chain = st?.chain || `rg-${keys.length ? crypto.createHash('sha256').update(keys[0]).digest('hex').slice(0, 8) : crypto.randomBytes(4).toString('hex')}`;
  const id = crypto.randomBytes(2).toString('hex');
  const seen = [...new Set([head.slice(0, 7), ...shasIn(body)].filter(Boolean))];
  append(dir, { ev: 'send', id, chain, n, mode, keys, ...(to && { agent: to }), ...(scope && { scope: true }), family, head, open, from, seen, session: d.session_id || null });
  const text = `${body.trimEnd()}\n\n${scopeText({ chain, n, id, mode, open, from, head })}`;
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
  const events = readLog(dir);
  const sends = events.filter(e => e.ev === 'send' && e.session === (d.session_id || null));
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
  const send = mark && sends.find(e => e.chain === mark[1] && e.id === mark[3]);
  if (!send) return null;
  const { chain, n, id } = send;
  const family = send.family || 'claude';
  const v = parseVerdict(d.last_assistant_message);
  const problems = verdictProblems(v);
  // 这次派出的结论已经交过：现在是答追问，不催格式。同一位重发了完整结尾的，按新的算
  const given = events.findLast(e => e.ev === 'verdict' && e.chain === chain && e.id === id);
  if (given && (given.agent !== d.agent_id || problems.length)) return null;
  if (problems.length && !d.stop_hook_active) {
    append(dir, { ev: 'format', chain, n, id, agent: d.agent_id });
    return { decision: 'block', reason: `审查闸：${problems.join('；')}。把整份审查意见连同改好的结尾四行重新完整发一遍，作者只看得到你最后这一条。` };
  }
  // 打回过一次还不全的照样放行。未决数读不出来的不记结论，只记是谁审的：下一次派审查仍算这一轮，不会误拦
  if (v.p0 === null) {
    append(dir, { ev: 'unread', chain, n, id, agent: d.agent_id, family });
    return null;
  }
  const { next, ...rest } = v;
  append(dir, { ev: 'verdict', chain, n, id, agent: d.agent_id, family, ...rest, ...(next.includes(ONLY_MINOR) && { needless: true }), session: d.session_id || null });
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
