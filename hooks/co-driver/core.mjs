// 领航员的公用部分（agent-kit#315）：读步骤单、记进度、认本人的回话、查中间稿、出回执。
// 只做判断，不碰会话；什么时机做什么在 gate.mjs。
//
// 进度是一份只追加的记录 log/<会话号>.jsonl，当前走到哪由记录从头推出来（fold）。
// 这样几个钩子同时写也不会互相覆盖，回执和进度也永远是同一份事实。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTurnStart, parseJson, segments, stripHeredocBodies, stripWrappers, tokenize } from '../lib/common.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIRST = '问题定义';
const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const readText = file => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};
export const fileDigest = file => sha(readText(file) ?? '');
const mtime = file => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

// ———— 步骤单 ————

// 本人点头的是步骤内容（走法、每步做什么、哪里停），改了任何一处都要重新给他看
export const routeDigest = r => sha(JSON.stringify([r.skill, r.lines, r.steps]));

// 没有步骤单返回 null。ready 为 false：还没给本人看过，或者他点头之后又改过，不启用。
// CO_DRIVER_UNAPPROVED=1 只给测试和试跑用
export const routeFile = (skill, env = process.env) => path.join(env.CO_DRIVER_ROUTES || path.join(HERE, 'routes'), `${skill}.json`);
export function loadRoute(skill, { env = process.env } = {}) {
  if (!/^[\w-]+$/.test(skill || '')) return null;
  const text = readText(routeFile(skill, env));
  if (text === null) return null;
  const route = JSON.parse(text);
  const a = route.approved || {};
  return { ...route, ready: env.CO_DRIVER_UNAPPROVED === '1' || Boolean(a.date && a.quote && a.digest === routeDigest(route)) };
}

export function findSkill(skill, root, home) {
  return [path.join(root, '.claude', 'skills', skill), path.join(home, '.claude', 'skills', skill)].find(d => fs.existsSync(path.join(d, 'SKILL.md'))) || null;
}

// 步骤单写的时候原 skill 是什么样，现在哪几个文件变了
export function drift(route, skillDir) {
  if (!skillDir) return [];
  return Object.entries(route.files || {}).filter(([f, h]) => fileDigest(path.join(skillDir, f)) !== h).map(([f]) => f);
}

// ———— 进度 ————

export const places = base => ({ running: path.join(base, 'running'), log: path.join(base, 'log'), fault: path.join(base, 'fault') });
const safeId = sid => String(sid || 'x').replace(/[^\w-]/g, '_');
export const logFile = (base, sid) => path.join(places(base).log, `${safeId(sid)}.jsonl`);
export const markFile = (base, sid) => path.join(places(base).running, safeId(sid));

export function append(base, sid, event) {
  fs.mkdirSync(places(base).log, { recursive: true });
  fs.appendFileSync(logFile(base, sid), `${JSON.stringify({ t: Date.now(), ...event })}\n`);
}

export function readLog(base, sid) {
  const text = readText(logFile(base, sid));
  if (text === null) return [];
  return text.split('\n').flatMap(line => {
    try {
      return line.trim() ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

// 刚走到一步、还没给本人看时的样子。
// shown 给他看过的那一版；asking AI 最近一条是不是在请他对这一步点头；multi 那条里还另外要他回什么（只留文字）；
// asked、from 那条发出的时间，和 AI 开口之前最后一条记录的时间；justShown 稿子就是这一轮贴的；later 贴稿那一轮之后，AI 又说过话；
// claimed 他说过「我确认后再发」；refused 他回过一次同意、没分清是答哪件，已经让 AI 重新问
const FRESH = { shown: null, asking: false, multi: '', asked: 0, from: 0, justShown: false, later: false, claimed: false, refused: false, blocks: 0, told: '' };

// 从记录推出现在走到哪。只认最后一次 start 之后的
export function fold(events) {
  const from = events.findLastIndex(e => e.ev === 'start');
  if (from < 0) return null;
  const s = events[from];
  const st = {
    skill: s.skill, root: s.root, dir: s.dir, skillDir: s.skillDir, transcript: s.transcript, started: s.t, since: s.t,
    label: null, open: false, steps: [FIRST], product: null, keep: [], i: 0, ...FRESH,
    aside: false, asides: [], seen: false, nostop: null, end: null, receipt: false, rows: {}, early: [], notes: [],
  };
  const row = () => (st.rows[st.steps[st.i]] ||= { shown: 0, asks: 0 });
  // 本人插进来说别的事：aside 期间照常办他的事，asides 记下起止，这段时间里冒出来的网页不算抢跑
  const back = t => {
    if (st.aside) st.asides.at(-1)[1] = t;
    st.aside = false;
  };
  const next = t => {
    back(t);
    st.i += 1;
    Object.assign(st, { was: st.since, since: t, ...FRESH });
  };
  for (const e of events.slice(from + 1)) {
    if (e.step !== undefined && e.step !== st.steps[st.i]) continue; // 两个钩子同时推进同一步，只算一次
    if (e.ev === 'plan') Object.assign(st, { label: e.label, open: e.open, steps: e.steps, product: e.product, keep: e.keep });
    else if (e.ev === 'shown') {
      row().shown += 1;
      back(e.t);
      Object.assign(st, { ...FRESH, told: st.told, shown: { digest: e.digest }, asking: true, multi: e.multi, asked: e.t, from: e.from, justShown: true, seen: true });
    } else if (e.ev === 'yes') {
      Object.assign(row(), { quote: e.quote, at: e.t, digest: st.shown?.digest });
      if (e.nostop) st.nostop = e.quote;
      next(e.t);
    } else if (e.ev === 'pass') {
      Object.assign(row(), { pass: e.t, files: e.files });
      next(e.t);
    } else if (e.ev === 'nostop') {
      st.nostop = e.quote;
      st.notes.push(`第 ${st.i + 1} 步时本人回「${e.quote}」，后面不再停`);
    } else if (e.ev === 'talk') {
      // 看完稿子只回一句「不同意」，说的还是这一步；其余都当他插进来说别的事
      if (!st.aside && !(e.no && st.shown)) {
        st.asides.push([e.t, Infinity]);
        st.aside = true;
      }
      Object.assign(st, { asking: false, refused: false, claimed: e.claimed || st.claimed });
    } else if (e.ev === 'back') back(e.t);
    else if (e.ev === 'refused') Object.assign(st, { asking: st.asking && !st.claimed, refused: true, claimed: false });
    else if (e.ev === 'asking') {
      if (e.on && !st.asking) Object.assign(st, { asked: e.t, from: e.from });
      Object.assign(st, { asking: e.on, multi: e.multi, later: st.later || !st.justShown });
    } else if (e.ev === 'prompt') Object.assign(st, { blocks: 0, justShown: false });
    else if (e.ev === 'notice') st.justShown = false;
    else if (e.ev === 'block') st.blocks += 1;
    else if (e.ev === 'told') st.told = e.key;
    else if (e.ev === 'ask') row().asks += 1;
    else if (e.ev === 'early') {
      const fresh = e.files.filter(f => !st.early.some(x => x.file === f && x.step === st.i));
      st.early.push(...fresh.map(file => ({ file, step: st.i })));
    } else if (e.ev === 'end') {
      Object.assign(st, { end: e.how, endAt: e.t });
      if (e.quote) st.notes.push(`第 ${st.i + 1} 步时本人回「${e.quote}」，后面没人把关`);
    } else if (e.ev === 'reopen') Object.assign(st, { i: st.i - 1, since: st.was, end: null, told: '' }); // 走完之后又改坏了成品，退回最后一步
    else if (e.ev === 'receipt') st.receipt = true;
  }
  return st;
}

export const stepName = st => st.steps[st.i];
// 单子外的做法（open）只有第一步有人管，但它不是最后一步：照样要等本人点头，点完才放开
export const isLast = st => st.label !== null && !st.open && st.i === st.steps.length - 1;

// ———— 认本人的回话 ————

const words = s => s.trim().split(/\s+/);
// 整句只由这些小句组成才算点头，多出一个不认识的小句就不算。常用的几条来自本人的真实短回话，其余是同一说法的常见变体
const SURE = words('确认 确认了 我确认 确认无误 确认没问题');
const ORIGINAL = words('按你原来的来 按你原来的来吧 按你原来的 按原来的来 按原来的来吧 按你原来写的来');
const ALL = words('都按推荐 都按推荐来 都按推荐做 都按推荐开工 全按推荐 全按推荐开工 全部按推荐 全部都按推荐 按推荐 按推荐来 按推荐做 按推荐办 按推荐定 按推荐执行 按推荐开工 按推荐确认 照推荐办 照推荐做');
// 开工令：不是在答哪个问题，说了就是让往下走
const GO = words('开始 开工 继续 继续吧 继续完成 接着做 往下走 继续往下走 下一步 go 按计划做 按计划开始 按计划开工 按方案做 按方案开工 按方案执行');
const PLAIN = words(`
  同意 批准 通过 可以 可以的 可以了 可以啊 可以呀 行 行的 行吧 好 好的 好啊 好呀 对 对的 是 是的 ok yes 没问题 没问题了 没有问题 没意见 没有意见 我没意见 没别的意见了 我没别的意见了
  就这样 就这么办 就这么定 就这么做 就按这个 就按这个来 就按这版 就按这版来 就按这版定 按这个来 按这个做 按这版来 按这版做 按建议来 按建议做 按建议办`);
const NOSTOP = words('后面不用停 后面都不用停 后面别停 不用停 不用再停 一路做完 一口气做完 直接做完 后面不用等我确认 不用等我确认 后面不用确认');
const OFF = words('别管流程 先别管流程 不用管流程 关掉领航');
const ENOUGH = words('到这里就行 到这就行 做到这就行 后面不用做了 不走流程 别走流程 不用走流程 跳过流程'); // 也可能在说请假、报销，正在说这一步时才算关掉
const NO = words('不同意 不行 不对 不可以 不好 不是 先别 等等 等一下 先等等 先等一下 别往下走 先别往下走 先不往下走 有问题');
const POLITE = words('谢谢 谢了 辛苦 辛苦了 嗯 嗯嗯'); // 客气话，单独说不算点头
const KNOWN = new Map([...SURE.map(w => [w, 'sure']), ...ORIGINAL.map(w => [w, 'original']), ...ALL.map(w => [w, 'all']), ...GO.map(w => [w, 'go']), ...PLAIN.map(w => [w, 'plain']), ...NOSTOP.map(w => [w, 'nostop']), ...OFF.map(w => [w, 'off']), ...ENOUGH.map(w => [w, 'enough']), ...NO.map(w => [w, 'no']), ...POLITE.map(w => [w, 'polite'])]);

// 返回 { kind: 'off' | 'enough' | 'nostop' | 'ok' | 'no' | 'other', original, sure, clear, go, words }。
// original：说了「按你原来的来」，指的就是这份稿子；sure：再加上「确认」；clear：再加上「按推荐」和开工令，
// 稿子本来就按推荐写的，所以顺带问了别的也不会认错。「是」「好」「可以」三样都不是
export function readReply(text) {
  const t = String(text || '').normalize('NFKC').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '').trim().replace(/^[『「“"](.*)[』」”"]$/s, '$1');
  const words = t.toLowerCase().split(/[,，。.！!；;、～~\s]+/).filter(Boolean);
  const kinds = words.map(w => KNOWN.get(w) || 'unknown');
  const has = k => kinds.includes(k);
  if (!kinds.length || has('unknown') || kinds.every(k => k === 'polite')) return { kind: 'other' };
  const original = has('original');
  const sure = original || has('sure');
  return { kind: ['no', 'off', 'enough', 'nostop'].find(has) || 'ok', original, sure, clear: sure || has('all') || has('go'), go: !sure && !has('all') && has('go'), words };
}

// 他回的「开始」「按推荐」是不是正好也在答那件事：「要不要现在开始群发」「回『继续』我就发」「等你点头后开始群发」。
// 「看完再继续」「报告还没开始写」只是说到，不算；「都按推荐」把这一步也包进去了，不怕
const ACTS = '(?:(?<![转开启触自])发(?![现生展票言起掘])|删|清(?![单楚晰洗点])|推送|上传|合并|上线|迁移|归档)'; // 动手做的是别的事
const OUR_GO = /[没未]开始|(?:开始|继续|接着|往下)(?=正式|计算|算|走|往下|第[\d一二三四五六七八九十]+步|下一步)/g; // 往下做这一步
export const alsoAnswers = (reply, asks) => reply.words.some(w => {
  const go = w.match(/^(?:开始|开工|继续|接着|往下|下一步|go|按[计方][划案])/)?.[0];
  const all = w.match(/^[按照]推荐/)?.[0];
  const waits = go && new RegExp(`[『「“"'*\`]${go}|${go}[^，,。]{0,4}${ACTS}`);
  return (go && asks.split('\n').map(l => l.replace(OUR_GO, '')).some(l => waits.test(l) || (isQuestion(l) && l.includes(go))))
    || (all && new RegExp(`(?:[『「“"'*\`]|回复?\\s*)${all}|[按照]推荐[^\n]*[？?吗]\\s*(?:\n|$)`).test(asks));
});

// 他插进来办别的事时常说「我确认后再发」「改完向我确认」：下一句「确认」是给那件事的。
// 说的就是往下走这一步的不算。句式照他的原话定
const CLAIM = new RegExp([
  '(?:我(?:回复?|说|打)?|(?:^|[，,。；;]))\\s*[『「“"\']?确认[』」”"\']?(?:了|之后|以后|后)?[，,]?\\s*你?(?:再|才)(?![^。！!？?；;，,\\n]{0,6}(?:往下|下一步|继续))', // 我确认后再……
  '(?:向|跟|和|给|让|发)我(?:来|再)?确认(?!什么|哪)', // 向我确认、发我确认
].join('|'));
export const claimsConfirm = text => CLAIM.test(text);

// 这条消息是谁说的。owner：本人打的字（含从驿窗侧栏打的）；peer：别的会话或别的 AI 转来的；system：后台通知之类。
// text 去掉了驿窗外壳和系统附在前面的提醒
const HUD = /^The agent-hud plugin sent a message:\n([\s\S]*?)\n\nThis is how Claude Code surfaces/;
const PEER = /^(?:Another Claude session sent a message:\s*)?<(?:cross-session|agent)-message\b|^\[Agent HUD · 来自 |^ChatGPT 对「|^驿窗接力「/;
// 最后两句是应用断线重试时自己发的，不是本人在说别的事
const SYSTEM = /^(?:\[MESSAGE FROM NON-USER SOURCE|\[Cross-session (?:idle|delivery) notice\]|<(?:task-notification|scheduled-task|ci-monitor-event|side-sessions-event|local-command|command-name|bash-)|Stop hook feedback|This session is being continued|Try again$|Continue from where you left off\.?$)/;
export function speaker(prompt) {
  const text = String(prompt || '').replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/, '').trim();
  const inner = (text.match(HUD)?.[1] ?? text).trim();
  if (!inner || SYSTEM.test(inner)) return { who: 'system', text: inner };
  return { who: PEER.test(inner) ? 'peer' : 'owner', text: inner };
}

// 本人打的命令是哪个 skill 的。他常先拖附件再打命令，这时应用不当命令展开，只能从原话里认
const ATTACHED = /^(?:\s*(?:@"[^"]*"|@\S+|\[(?:Image|Pasted text)[^\]]*\]|<pasted_content\b[\s\S]*?<\/pasted_content[^>]*>))*\s*/;
export const commandIn = text => text.replace(ATTACHED, '').match(/^\/(?:[\w-]+:)?([\w-]+)(?=\s|$)/)?.[1] || null;

// 驿窗「以我的身份发送」开着时，智能体发的话和本人打的字分不出来，要他点头的事只认应用内问答框
// （《工程流程》第 5 节「谁说的算常浩本人」）。没装驿窗算分得清；设置读不懂按开着处理
export function typedIsOwner(home) {
  const file = path.join(home, 'Library', 'Application Support', 'app.postpane.mac', 'settings.json');
  if (!fs.existsSync(file)) return true;
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (all.settings ?? all).agentMessagesAsUser === false;
  } catch {
    return false;
  }
}

// ———— 看 AI 的回复 ————

// 会话记录的末尾几兆，够装下一轮的收尾。读到半行的那一行不要
function tailLines(file, max = 4 * 1024 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, max));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8').split('\n').slice(size > max ? 1 : 0);
  } finally {
    fs.closeSync(fd);
  }
}

// 这一轮 AI 对他说的话：said 最后一次真干活之后的，early 那之前的；from 是 said 开口之前最后一条记录的时间。
// 有的会话答完还要调收尾按钮再重发末三行，只看最后一条会以为它没贴稿，也会漏掉前几条里问的事
const NOT_WORK = /^mcp__ccd_turn__/;
export function closing(input) {
  const last = String(input.last_assistant_message || '');
  const said = [];
  const early = [];
  let from = 0;
  let worked = false;
  try {
    for (const line of tailLines(input.transcript_path).reverse()) {
      const r = /"type":"(?:user|assistant)"/.test(line) ? parseJson(line) : null;
      if (!r || r.isSidechain) continue;
      if (r.type === 'user' && !worked) from = Date.parse(r.timestamp) || 0;
      if (isTurnStart(r)) break;
      if (r.type !== 'assistant') continue;
      const blocks = r.message.content;
      if (blocks.some(b => b.type === 'tool_use' && !NOT_WORK.test(b.name))) worked = true;
      (worked ? early : said).unshift(...blocks.filter(b => b.type === 'text').map(b => b.text));
    }
  } catch {}
  if (!said.includes(last)) said.push(last); // 最后一条可能还没落盘
  return { said: said.join('\n\n'), early: early.join('\n\n'), from };
}

// 他这句话是不是在 AI 开口之前就打好了。AI 还在干活时发的话，应用先排着队，这一轮停了马上送进来，那时他还没看到稿子。
// 只查请他点头后一分钟内到的，因为这个最多拒一次：排队记录要过一会儿才落盘，刚发的那条查不到，一直翻会翻到他以前说的「确认」。
// 同理，最近几秒的出队记录就是这句话自己的，不当它已经用掉。拿真实记录回放过，一分钟内到的 921 条短话判早 8 条，没有冤枉的（2026-12-23）
export function sentTooEarly(st, transcript, text, now = Date.now()) {
  if (st.refused || now - st.asked > 60000) return false;
  const queue = [];
  try {
    for (const line of tailLines(transcript)) {
      const r = line.includes('"queue-operation"') ? parseJson(line) : null;
      const at = Date.parse(r?.timestamp);
      if (r?.operation === 'enqueue') queue.push({ at, text: speaker(r.content).text }); // 有的不带内容，对不上就当他看过
      else if (r && now - at > 5000) queue.splice(Math.max(0, r.operation === 'remove' ? queue.findIndex(q => q.text === speaker(r.content).text) : 0), 1);
    }
  } catch {}
  return queue.some(q => q.at < st.from && q.text === text);
}

export const plain = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function grams(s, n) {
  const out = new Set();
  for (let i = 0; i + n <= s.length; i++) out.add(s.slice(i, i + n));
  return out;
}
// 同一份稿子一次收尾要比很多行，整份只规整一次。少了这一层，机器忙时 30KB 的稿子量到过 19 秒；钩子 20 秒超时，超时就等于没给他看过
let kept = {};
function overlap(part, whole, n) {
  if (kept.whole !== whole || kept.n !== n) kept = { whole, n, text: plain(whole), set: grams(plain(whole), n) };
  const a = grams(plain(part), n);
  if (!a.size) return kept.text.includes(plain(part)) ? 1 : 0;
  let hit = 0;
  for (const g of a) if (kept.set.has(g)) hit += 1;
  return hit / a.size;
}

// 文件原文有多少出现在回复里。试跑里原样贴的都在 0.99 以上，改写过的最高 0.68（2026-12-23）
export const SHOWN_AT = 0.9;
export const coverage = (fileText, reply) => overlap(fileText, reply, 5);

const sentences = s => String(s || '').match(/[^。！!？?；;\n]+[？?]?/g) || [];
const CHOICE = /(?:[请要等由得]|需要|麻烦)(?:你|本人)[来先再]?(?:定|选|拍板|决定)|你(?:来)?(?:定|选)一/;
const NO_CHOICE = /(?:没有?|不用|不需要|无需|不必)[^，,]{0,8}(?:定|选|拍板|决定)|(?:不用|不需要|无需|不必)(?:你|本人)/g; // 「这一步没有另外要你选的事」
const chooses = s => CHOICE.test(s.replace(NO_CHOICE, ''));
// AI 不一定打问号：「要不要先发周报：推荐先发」「旧稿删不删」；「行不行」「可以吧」「你定」放在句尾。「改不改都不影响」不是
const isQuestion = s => /要不要|该不该|([修合开关装改做删发换放上接批留清停推撤加])不\1(?![^，,]{0,8}[都也])|(?:[？?]|吗|([行好对成])不\2呢?|可不可以|(?:可以|行|好|对|没问题|没意见)吧|怎么样|你来?(?:定|决定|拍板))$/.test(s.trim()) || chooses(s);
// 自己接着想，不是在问他：「盲区要不要单列，我下一轮再想」
const LATER = /我[^，,。]{0,8}(?:再想|再看看?|再说|先记着?|自己定)$/;
// 稿子外面，冲着他说的（带「你」「请」「的话」）、提到同意没意见的、要动手做别的事的（发、删、清），都当在等他回话。
// 不去认「同意就发」有几种写法：写法列不全，第 8 到第 10 轮独立复查每轮都找得出漏的。
// 认多了，他只回「可以」「好」时多问一次；他平时说的「按推荐开工」「继续」「确认」不受影响。
// 「报告能说清」「他怎么回话」「客户的话术」说的是材料，也会多问，有意留着：试过三种收窄，每种都连带放过真在等他的，
// 比如「回话给我」「积分清零」「需要的话题图也换」「他说清这批旧稿」（#324）
const AWAITS = new RegExp([
  '[你您]|本人|(?<![申邀])请(?![假客])|麻烦|劳驾|的话|除非',
  '同意|批准|批一下|批复|待批|审批|放行|点个?头|认可|过目|赞成|认同|不反对|合适|满意|授权|拍板|表态|发话|指示|告诉我|是否',
  '没(?:有|什么|啥|别的|其他|其它|大)*(?:问题|意见|异议|毛病)|有(?:异议|意见|问题)|没(?:什么)?关系[，,\\s]*我?就',
  '[说回嗯应吱]个?一?声|[说回]复?\\s*(?:[按照]推荐|开始|继续|开工)|[等听给回]个?一?[句话信]|等着|提前[说讲]|(?:如何|怎样)$',
  '(?:可以|行|好|ok|(?<![主重必])要)[『』「」“”"\'`*\\s]*(?:了|之?后)?[，,\\s]*(?:(?:我|今[晚天]|明[早天]|马上)[^，,。]{0,4}?[就再发]|[就再])',
  `我(?:想|建议|打算|准备)|(?<!没有?|不)${ACTS}|照办|[可妥]否|行不$|吧$`, // 眼前有一处还没定的改动，或者要动手做别的事
].join('|'), 'i');
// 说以前的事：「按你说的改了」「你上次定的分母」。「你同意的话」不是
const PAST = /(?<![等要待差听看由得])[你您](?:们|本人)?(?:上次|上一?轮|之前|刚才|最初|先前|已经)?[^，,。；;：:]{0,6}?的(?!话)|[按照]你(?:说|定|给|要)|需要你看的/g;
// 「好，我先看材料」是应一声，「你说的『可以』」是转述，都不是在等他回话
const bare = s => s.replace(/^[\s>*#-]*(?:好|行|可以|没问题|ok)[，,](?![^，,。]{0,6}[就再](?!先))/i, '').replace(/(?:你[^，,『「“"]{0,6}的|[这那][句次个]的?)\s*[『「“"][^』」”"]*[』」”"]/g, '').replace(NO_CHOICE, '');
// 给了他一句回法：「回『可以』我就发」「要群发就回『群发』」。领航自己的几种不算，『都按推荐』把这一步也包进去了
const offersNod = s => [...s.matchAll(/((?:回复?|就说)\s*)?[『「“"]([^』」”"\n]{1,8})[』」”"]/g)].some(([, lead, w]) => {
  const { kind } = readReply(w);
  return kind === 'ok' ? !/^[都全]/.test(w) : Boolean(lead) && kind === 'other';
});
const awaits = s => offersNod(s) || AWAITS.test(s.replace(/[『「“"][^』」”"]*[』」”"]/g, '『』').replace(PAST, '')); // 引号里的是字段名、客户原话

// 收尾固定的几行
const TAIL = /^[\s*>#-]*(?:当前状态|下一步|本次完成|主线|问你的依据)/;
// 是不是稿子里的话：整句要像，最后半句也要像，免得前面抄一大段稿子、末尾接着问别的
const fromDraft = (s, fileText) => [s, s.split(/[，,：:]/).at(-1)].every(x => overlap(x, fileText, 4) >= 0.6);
// 稿子之外还另外要他回什么：问了问题，或者在等他一句同意。他只回「好」就分不清在答哪件。
// 只有一种不算：那一句说的全是这一步，而且稿子外没说别的，或者点了这一步的名、又不带条件（「第 2 步写好了，等你点头」）。
// 光看那一句不行：「旧稿要删。没问题我就开始」「分母我想换掉，同意我就往下算」。带「确认」的归 confirms 查
export function extraQuestions(st, fileText, reply) {
  const known = knows(st);
  const names = [[path.basename(st.product || ''), '成品'], [st.skill, '领航']].filter(([n]) => n);
  const tidy = s => names.reduce((x, [n, to]) => x.replaceAll(n, to), s).normalize('NFKC');
  const ours = s => clauses(stepNo(tidy(s))).every(c => known(c.replace(/^[请你先再]*看[过完了]?/, '').replace(/如果|只要|要是|需要|这一步|后面/g, '')));
  const here = new RegExp(`${[stepName(st), path.basename(st.product || '')].map(plain).filter(Boolean).join('|')}|第[\\d一二三四五六七八九十]+步|稿|口径|正式计算`); // 点了这一步的名
  const all = String(reply || '').replace(TAKEN, '').split('\n')
    .filter(l => !/^[\s*>#-]*问你的依据/.test(l)) // 固定格式，说的是为什么要问
    .flatMap(l => sentences(l.replace(TAIL, '').replace(/〔[^〕]*〕/g, ''))); // 「〔等你决定〕」是固定标签
  const outside = s => !fromDraft(s, fileText);
  // 先挑出像在等他的，有才去细查：每句都拿去和稿子比，长稿会拖到超时
  const asks = all.filter(s => !s.includes('确认') && (isQuestion(s) || awaits(bare(s)))).filter(outside);
  if (!asks.length) return [];
  const others = all.some(s => !ours(bare(s)) && outside(s));
  return asks.filter(s => !ours(bare(s)) || (others && (!here.test(plain(s)) || /就|的话|如果|只要|要是|[？?吗]/.test(s))));
}

// 请他点头只有两种说法，都由程序给，AI 照抄：贴稿那条写 WAYS，之后再请他写 askAgain。那一条里「确认」两个字不许出现在别处。
// 不去猜别的写法是什么意思：写法列不全，猜漏一种，就把他答别的事的「确认」算进来了。打回让 AI 换个说法，多花它几秒，不用他多回一次。
// 打回过的，前面再加 ONLY：写歪的那条他也看得到，光补一句回法，他眼前还是两件事
export const WAYS = '回『确认』就往下走；回『后面不用停』就一路做完；回『别管流程』就关掉领航；要改直接说。';
export const ONLY = '『确认』只管这一步：';
// 没写明答的是哪件、又算成了点头的，先念给他听，认错了他当场看得见。这是程序给的话，不算 AI 另外问了事
export const takenAs = (st, said, nostop) => `你回的「${said}」，我当成对第 ${st.i + 1} 步「${stepName(st)}」点头${nostop ? '、后面也不用停' : ''}，接着往下做了。你说的是别的事，就告诉我。`;
const TAKEN = /你回的「[^\n]{1,50}?」，我当成对第 \d+ 步「[^\n」]+」点头(?:、后面也不用停)?，接着往下做了。你说的是别的事，就告诉我。?/g;
export const askAgain = st => `领航停在第 ${st.i + 1} 步「${stepName(st)}」，稿子没改，往下走就回『确认』。`;

// 「确认」写成繁体、中间夹了加粗或看不见的字符，也认；「准确认出」「明确认定」不是
const oneQuote = s => s.normalize('NFKC').replace(/[确確][\s*_`\p{Cf}]{0,20}[认認]/gu, '确认').replace(/(?<=[明准正精]确)认/g, '').replace(/[『「“"'`*]{1,8}确认[』」”"'`*]{1,8}/g, '『确认』');
// 另外几种回法，和「要改直接说」：「或者直接说要改的地方」
const OTHER_WAY = /^(?:或|也可以|.{0,6}要改).{0,8}(?:直接说|告诉我|说(?:改?哪|要改|一声|$))|^(?:『[^』]*』)?[就会]*(?:一路做完|关掉领航)$|^我?(?:推荐|建议)$|^(?:即可|就行|就好|就可以)$/;
const squash = s => s.toLowerCase().replace(/〔[^〕]*〕/g, '').replace(/[/|。;!?]/g, ',').replace(/[^\p{L}\p{N}『』,:、()]+/gu, '');
const clauses = s => squash(s.replace(/(?:或者?|[,、])?(?:回复?|或者?)\s*[『「“"][^』」”"]*[』」”"]/g, ',')).split(/[,:、()]+/).filter(c => c && !OTHER_WAY.test(c));
const HERE_IN = '在?(?:这里|(?:本|当前|这个)(?:会话|对话)框?里?)';
const LOOK = /^(?:[请你先再]|重点|主要|最该)*看/; // 「看上面的判断 1」：看哪儿随它写

// 只说这一步用得到的词。整句每个字都在里面才算在说这一步，剩下一个不认识的，就当是在说别的事
const namesOf = st => st.steps.flatMap(n => [n, ...n.split(/[与和]/)]).map(plain).filter(Boolean).sort((a, b) => b.length - a.length);
function wordsOf(st) {
  return new RegExp(`(?:${namesOf(st).join('|')}|稿子?|口径|定义|简报|推荐|成品)(?:md|html)?|第[\\d一二三四五六七八九十]+步|领航|停在|没改|往下[走做算]|下一步|开始|继续|接着|进入|计算|分析|报告|(?:三种)?回法|回复|全文|如下|稍后|到时|去哪|做什么|${HERE_IN}|没有?问题|没意见|同意|点头|认可|正式|确认|可以|ok|的话|上面|下面是|改后|已?贴[过出稿]|[这那][份套个版些步]|建议|直接|没有|本人|[请你我它看再也就的按照等要会来才能不没还仍在之以前后写做算好完了行吗]`, 'g');
}

// 虚词和说进度的词。里面没有「发、删、改、清、群」这类动手的词，混进来也说不成别的事。「还是」是在让他选，不算
const PROGRESS = /已经?|现在?|目前?|还没?|本?轮|数据|数字|范围(?:定好)?|固定步骤|自带|只定怎么|skill|[吧是有里处各都和与到把去过跑动共先只才成所以然需步遍\d一二两三四五几]/g;
const knows = st => {
  const words = wordsOf(st);
  return c => !c.includes('还是') && !c.replace(words, '').replace(PROGRESS, '');
};
const stepNo = s => s.replace(/(第\s*\d+)\s*\/\s*\d+/g, '$1'); // 「第 2／5 步」

// 这一轮里的「确认」：asked 有没有程序给的话；other 第一句不该有的，没有就是空串。打回之后照着补了那句，前面写歪的就不算了。
// 收尾那几行（当前状态、下一步）可以把请他点头这件事再说一遍，但只能用认得的词。
// first 贴稿那一轮：正文里也可以单说一遍「回『确认』就往下走」，之后再单说，就看不出是哪件事往下走。
// early 是干活途中说的，「我先确认一下数据」这类话多，只查让他回话的
export function confirms(st, fileText, said, { first = false, early = '' } = {}) {
  const known = knows(st);
  // 成品名是他随便起的，先换成统一叫法再认；和原话里的词撞上的不换
  const { base = '', name = '' } = st.product ? path.parse(st.product) : {};
  const names = [base, name].map(n => n.normalize('NFKC')).filter(n => !plain(WAYS + askAgain(st)).includes(plain(n)));
  const tidy = s => names.reduce((x, n) => x.replaceAll(n, '成品'), stepNo(oneQuote(s))).replace(/『确认』只管这一步:/g, '').replace(/已经?确认(?!的话|[后就再才])/g, '');
  const draft = plain(tidy(String(fileText || '')));
  const ours = [WAYS, askAgain(st)].map(plain);
  const old = String(early).split('\n').filter(asksConfirm);
  const lines = [...old, ...String(said || '').split('\n')];
  let other = '';
  let since = ''; // 写歪之后又说了什么。ONLY 带着冒号、后面紧跟回法才算改好，光解释一句「『确认』只管这一步的口径」不算
  for (const [n, raw] of lines.entries()) {
    if (other) {
      since = (since + oneQuote(raw).replace(/[\s*_`>#-]/g, '')).slice(-600);
      const fixed = since.includes('往下走') ? since.split(oneQuote(ONLY)).slice(1).map(plain) : [];
      if (fixed.some(x => [plain(askAgain(st)), '回确认就往下走'].some(y => x.includes(y) && x.indexOf(y) <= 12))) other = '';
    }
    const line = tidy(raw).replace(/^[\s>*#-]*\d+[.、)]\s*/, '');
    if (other || !line.includes('确认')) continue;
    const tail = TAIL.test(line);
    const free = first || n < old.length;
    const place = free || tail || plain(line).includes(plain(WAYS));
    const parts = tail ? [raw] : raw.split(/[。；;！!？?]/); // 打回时给 AI 看它自己写的原句
    let prior = tidy(lines.slice(Math.max(0, n - 2), n).join('')); // 原话中间换了行，也认
    // 正文一句一句看；收尾那几行整行一起看，「周报要不要群发？等你确认」不能只看后半句
    for (const [k, part] of (tail ? [line.replace(TAIL, '')] : line.split(/[。;!?]/)).entries()) {
      for (let at = part.indexOf('确认'); at >= 0; at = part.indexOf('确认', at + 2)) {
        const quoted = part[at - 1] === '『';
        const before = part.slice(0, quoted ? at - 1 : at);
        const after = part.slice(at + (quoted ? 3 : 2));
        if (draft.includes(`${plain(before).slice(-6)}确认${plain(after).slice(0, 6)}`)) continue; // 稿子自己的原文不查
        const rest = clauses(after);
        const lead = before.replace(/(?:回复?|说)(?:一?[句次声个下]|:|\s)*$/, '');
        const asks = quoted || lead !== before;
        const seen = clauses(lead).every(c => (free && LOOK.test(c)) || known(c));
        const ok = plain(`${prior}${before}确认`).endsWith(plain(askAgain(st))) ? !rest.length
          : place && seen && (asks && rest.length ? rest.length === 1 && /^[我就会那]*往下走$/.test(rest[0]) : (tail || n < old.length) && rest.every(known));
        if (!ok) [other, since] = [(parts[k] || part).replace(TAIL, '').replace(/^[\s*:：>#|-]+|[\s*。|]+$/g, ''), ''];
        break; // 后面还有『确认』的，上面已经当成夹带
      }
      prior += part;
      if (other) break;
    }
  }
  return { asked: ours.some(x => plain(said).includes(x)), other };
}
// 稿子还没写好就请他确认
export const asksConfirm = reply => /(?<!不用|不必|别)回复?(?:一?[句次声个下]|[我:]|\s)*(?:『确认』|确认)/.test(oneQuote(String(reply || '')));

// AI 停下来是不是在问本人。「要不要继续」不算：该做的接着做
const LAZY = /(?:要不要|需要我|是否|要我)[^？?。\n]{0,8}(?:继续|接着|往下)/;
const NEED = /请(?:你|本人)?(?:提供|补|发|给|上传|确认)|(?:缺|没有找到|没找到|打不开|读不了)/;
export const asksOwner = reply => sentences(reply).some(s => ((isQuestion(s) || /呢$/.test(s.trim())) && !LAZY.test(s) && !LATER.test(s.trim())) || NEED.test(s));

// AI 有没有劝本人关掉后面的确认。按小句看：同一小句里既推荐又提「不用停」「别管流程」；
// 或者整句末尾标了（推荐）。「推荐『确认』；回『后面不用停』就一路做完」是正常列回法
const SKIP = /后面(?:都)?(?:不用|别)停|不用再?停|别管流程|一路做完|一口气做完|关掉领航|跳过流程|不走流程|不用等(?:你|我|本人)?(?:的)?确认/;
const PUSH = /推荐|建议|省事|省得|省时间|更快|最快|不如|干脆|直接回|方便的话/;
const AGAINST = /不推荐|不建议|别回|不要回|不用回|不劝/;
export function pushesSkip(reply) {
  const lines = String(reply || '').replace(/((?:推荐|建议)[^\n]{0,6}[：:])\s*\n+\s*(?:[-*•]\s*)?/g, '$1').split(/[。；;\n]/);
  return lines.some(line => {
    if (AGAINST.test(line) || !SKIP.test(line)) return false;
    if (/[（(【]\s*(?:我)?(?:推荐|建议)\s*[）)】]\s*$/.test(line.trim())) return true;
    return line.split(/[，,]/).some(c => SKIP.test(c) && PUSH.test(c));
  });
}

// ———— 查中间稿 ————

// 领航开始之前就在的文件（同一毫秒也算之前）。有的 Linux 文件系统不记创建时间，退回去看状态改动时间
const old = (st, file) => {
  if (!mtime(file)) return false;
  const s = fs.statSync(file);
  return Math.floor(s.birthtimeMs || s.ctimeMs) <= st.started;
};

const WEB_TYPE = /\.(?:[xm]?html?|mht)$/i;
const FINAL_TYPE = /\.(?:pdf|docx|pptx)$/i;

// 读「问题定义.md」开头的三行：线路、成品、真名
export function readPlan(text, route, root) {
  const problems = [];
  const field = name => text.match(new RegExp(`^[\\s>*#-]*${name}\\**\\s*[：:]\\**\\s*(.+?)\\s*$`, 'm'))?.[1].replace(/\*+/g, '').trim();
  const lineText = field('线路') || '';
  const line = Object.keys(route.lines).find(k => lineText.startsWith(k)) || null;
  const spec = route.lines[line];
  let until = null;
  if (!line) problems.push(`缺「线路：」这一行，或者写的不是这几种：${Object.keys(route.lines).join('、')}`);
  else if (!spec.unguarded) {
    const names = Object.keys(spec.until);
    const said = lineText.match(/做到\s*[「『"]?([^」』"，,。\s（(]+)/)?.[1];
    until = names.length === 1 ? names[0] : names.find(n => n === said) || null;
    if (!until) problems.push(`「线路」要写明做到哪一步：${names.join('、')}`);
  }
  const steps = !line || !until ? [FIRST] : spec.steps.slice(0, spec.steps.indexOf(spec.until[until]) + 1);
  const label = until && Object.keys(spec.until).length > 1 ? `${line}，做到${until}` : line;
  // 只要文件名：去掉书名号和后面的说明，「带教诊断.html（离线网页）」取前半截
  const productText = (field('成品') || '').replace(/^[《「『"'`]+/, '').replace(/^(.+?\.[a-z]{2,5})(?=[\s》」』"'`（(，,、；;。]|$).*$/i, '$1').replace(/[》」』"'`]+$/, '');
  if (!productText) problems.push('缺「成品：」这一行，没有就写「无」');
  const none = !productText || /^无/.test(productText);
  const product = none ? null : path.resolve(root, productText.replace(/^~(?=\/)/, os.homedir()));
  // 成品只跟着交它的那一步走。否则写「做到问题定义」、再带一份成品，后面该停的就全跳过去了
  const web = steps.flatMap(n => route.steps[n].files).find(f => f.product);
  if (web && path.extname(product || '').toLowerCase() !== `.${web.ext}`) problems.push(`这条走法要做成品，「成品」就要写它的文件名，以 .${web.ext} 结尾`);
  if (!web && until && product) {
    if (!route.steps[steps.at(-1)].deliver) problems.push(`做到「${until}」不出成品，「成品」写「无」；要交文件，「线路」就要做到能交成品的那一步`);
    else if (WEB_TYPE.test(product)) problems.push('要做网页，「线路」就写做到网页');
  }
  const nameText = field('真名') || '';
  if (!/^(?:全部隐去|保留)/.test(nameText)) problems.push('缺「真名：」这一行，写「全部隐去」或「保留：谁」');
  const keep = nameText.startsWith('保留') ? nameText.replace(/^保留\s*[：:]?/, '').split(/[、，,\s]+/).filter(Boolean) : [];
  return { label, open: Boolean(spec?.unguarded), steps, product, keep, problems };
}

// 开头三行，要原样给本人看到：走法、成品、真名怎么处理，都由他这一眼定下来
export const planLines = text => ['线路', '成品', '真名'].map(k => text.match(new RegExp(`^[\\s>*#-]*${k}\\**\\s*[：:].*$`, 'm'))?.[0]).filter(Boolean);
export const missingLines = (text, reply) => planLines(text).filter(l => !plain(reply).includes(plain(l)));

// 名单里要隐去的名字；名单不在了返回 null
export function hiddenNames(st) {
  const text = readText(path.join(st.dir, '名单.txt'));
  if (text === null) return null;
  return text.split('\n').map(x => x.replace(/^[-*•\s]+/, '').trim()).filter(x => x.length > 1 && !/^(?:#|无)/.test(x) && !st.keep.includes(x));
}

// 成品在哪一步交：做网页的那一步；走法里没有这一步、又写了成品的，和最后一步一起交
const webStep = (st, route) => st.steps.findIndex(n => route.steps[n].files.some(f => f.product));
const productStep = (st, route) => {
  const i = webStep(st, route);
  return i >= 0 ? i : st.product && st.label && !st.open ? st.steps.length - 1 : -1;
};

// 当前这一步要交哪些文件
export function filesOf(st, route) {
  const files = route.steps[stepName(st)].files.map(f => ({ ...f, path: f.product ? st.product : path.join(st.dir, f.name) }));
  if (st.i === productStep(st, route) && !files.some(f => f.product)) files.push({ product: true, min: 300, clean: true, path: st.product });
  return files;
}

// 这一步的文件齐不齐。返回 { ok, touched, started, problems, digest, plan }；touched 是这几份最后一次改动的时间，digest 是要给本人看的那份的指纹
export function checkStep(st, route) {
  const files = filesOf(st, route);
  const problems = [];
  let plan = null;
  for (const f of files) {
    const name = path.basename(f.path);
    const text = readText(f.path);
    if (text === null) {
      problems.push(`缺「${name}」`);
      continue;
    }
    if (mtime(f.path) < st.since) problems.push(`「${name}」在这一步开始之前就写好了，不算，按这一步的要求重写`);
    if (text.trim().length < (f.min || 1)) problems.push(`「${name}」太短`);
    const miss = (f.must || []).filter(m => !new RegExp(m, 'i').test(text));
    if (miss.length) problems.push(f.mustHint ? `「${name}」${f.mustHint}` : `「${name}」里没写${miss.map(m => `「${m.replace(/\[.*$/, '')}」`).join('')}`);
    if (f.plan) {
      plan = readPlan(text, route, st.root);
      problems.push(...plan.problems);
    }
    if (f.clean) {
      const names = hiddenNames(st);
      if (names === null) problems.push('「名单.txt」不见了，查不了真名，先补回来');
      else {
        const hay = `${name}\n${text}\n${text.replace(/<[^>]*>/g, '')}`;
        const hit = names.filter(n => hay.includes(n));
        if (hit.length) problems.push(`「${name}」里还有 ${hit.length} 个名单上的真名（文件名也算），隐去再交`);
      }
    }
    if (f.audit) problems.push(...auditProblems(text, st, f.path));
  }
  const first = files[0];
  const touched = Math.max(...files.map(f => mtime(f.path)));
  return { ok: problems.length === 0, touched, started: touched >= st.since, problems, plan, digest: sha(readText(first.path) ?? ''), file: first.path };
}

// 交付那一刻再查一遍成品和验收：走完之后又改过，前面查的就不算了
export function finalProblems(st, route) {
  const steps = st.steps.map((n, i) => ({ ...st, i, since: 0 })).filter(s => filesOf(s, route).some(f => f.product || f.audit));
  return steps.flatMap(s => checkStep(s, route).problems);
}

function auditProblems(text, st, file) {
  let r;
  try {
    r = JSON.parse(text.slice(text.indexOf('{')));
  } catch {
    return ['「验收.json」不是 audit.mjs 的原样输出'];
  }
  if (path.basename(String(r.file || '')) !== path.basename(st.product)) return ['「验收.json」验的不是这份成品'];
  if (r.pass !== true) return ['自动验收没过，按「验收.json」里列的改完再跑'];
  if (mtime(st.product) > mtime(file)) return ['网页在验收之后又改过，要重跑验收'];
  return [];
}

// ———— 后面步骤的东西现在不能写 ————

const before = (i, st) => i < 0 || st.i < i;
const productLocked = (st, route) => before(productStep(st, route), st);
// 网页只在做网页的那一步写；走法里没有这一步，就一直不能写
export const webLocked = (st, route) => before(webStep(st, route), st);

// 后面步骤的中间稿文件名
export function laterFiles(st, route) {
  const all = Object.entries(route.steps).flatMap(([name, s]) => s.files.filter(f => f.name).map(f => [name, f.name]));
  const done = new Set(st.steps.slice(0, st.i + 1).flatMap(n => route.steps[n].files.map(f => f.name)));
  return all.filter(([, f]) => !done.has(f));
}

// 写这个文件算不算抢跑。算就返回原因
export function lockedWhy(st, route, file) {
  const base = path.basename(file).toLowerCase();
  const later = laterFiles(st, route).find(([, f]) => f.toLowerCase() === base);
  if (later && (path.dirname(file) === st.dir || !path.isAbsolute(file) || /领航稿-/.test(file))) return `「${later[1]}」是后面「${later[0]}」那一步的`;
  const locked = productLocked(st, route);
  if (locked && st.product && path.resolve(file) === st.product) return `成品「${path.basename(st.product)}」还没到写的时候`;
  if (st.aside) return null; // 他点名要改别的
  if (webLocked(st, route) && WEB_TYPE.test(base)) return `「${path.basename(file)}」是网页，${webStep(st, route) < 0 && st.label && !st.open ? '这条走法不做网页' : '还没到写的时候'}`;
  return locked && FINAL_TYPE.test(base) ? `「${path.basename(file)}」是成品类文件，还没到写的时候` : null;
}

// 不猜命令怎么写，直接看文件有没有冒出来：后面步骤的中间稿、成品、来路不明的新网页。
// PDF、Word 不算：本人中途补的材料也长这样。插问期间冒出来的网页也不算
export function earlyFiles(st, route) {
  const out = laterFiles(st, route).map(([, f]) => path.join(st.dir, f)).filter(f => mtime(f) >= st.since);
  if (productLocked(st, route) && st.product && mtime(st.product) >= st.since) out.push(st.product);
  if (webLocked(st, route) && !st.aside) {
    for (const d of new Set([st.root, st.dir, ...(st.product ? [path.dirname(st.product)] : [])])) {
      let names = [];
      try {
        names = fs.readdirSync(d);
      } catch {}
      const asked = t => st.asides.some(([a, b]) => t >= a - 50 && t <= b + 50); // 文件时间和时钟对不齐，留一点余量
      out.push(...names.filter(n => WEB_TYPE.test(n)).map(n => path.join(d, n)).filter(f => mtime(f) >= st.since && !old(st, f) && !asked(mtime(f))));
    }
  }
  const known = new Set(st.early.filter(x => x.step === st.i).map(x => x.file));
  return [...new Set(out)].filter(f => !known.has(f));
}

// 一条命令会写哪些文件：重定向、tee / touch / cp / mv 的目标、-o 参数、sed -i、交给脚本又还不存在的文件。
// 写在代码里的认不出来，跑完会直接看文件（earlyFiles）
export function writeTargets(command, cwd) {
  const out = [];
  let at = cwd || '/';
  const add = p => p && !/^[-&$]/.test(p) && out.push(path.resolve(at, p.replace(/^~(?=\/)/, process.env.HOME || '~')));
  for (const seg of segments(stripHeredocBodies(command))) {
    const raw = tokenize(seg);
    raw.forEach((w, i) => {
      const m = w.match(/^(?:[^>=]*?)(?:\d|&)?>{1,2}\|?(.*)$/);
      if (m && !m[1].startsWith('&')) add(m[1] || raw[i + 1]);
      const o = w.match(/^(?:-o|--out(?:put)?(?:-file)?|--outfile)(?:=(.+))?$/);
      if (o && !raw.some(x => /^(?:curl|wget)$/.test(x))) add(o[1] || raw[i + 1]); // 下载参考资料不算写成品
    });
    const cut = raw.findIndex(w => /^#|^(?:\d|&)?[<>]/.test(w));
    const t = stripWrappers(cut < 0 ? raw : raw.slice(0, cut));
    const args = t.slice(1).filter(w => !w.startsWith('-'));
    const cmd = path.basename(t[0] || '');
    if (cmd === 'cd' && args[0]) at = path.resolve(at, args[0]);
    else if (cmd === 'tee' || cmd === 'touch') args.forEach(add);
    else if (/^(?:cp|mv|install|ln|rsync)$/.test(cmd) && args.length > 1) {
      const to = path.resolve(at, args.at(-1));
      const dir = args.at(-1).endsWith('/') || (fs.existsSync(to) && fs.statSync(to).isDirectory());
      if (dir) args.slice(0, -1).forEach(a => add(path.join(to, path.basename(a))));
      else add(args.at(-1));
    } else if (/^(?:sed|perl)$/.test(cmd) && t.some(w => /^-(?:(?!M)\w*i|-in-place)/.test(w))) args.filter(a => fs.existsSync(path.resolve(at, a))).forEach(add); // 替换规则里也会写到文件名，只认真有的
    else if (/^(?:node|python[\d.]*|bash|sh|zsh|ruby)$/.test(cmd)) args.slice(1).filter(a => /\.\w{1,5}$/.test(a) && !fs.existsSync(path.resolve(at, a))).forEach(add);
  }
  return [...new Set(out)];
}

// ———— 给人看的 ————

const two = n => String(n).padStart(2, '0');
export const clock = (t, from) => {
  const d = new Date(t);
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return from && new Date(from).toDateString() === d.toDateString() ? hm : `${two(d.getMonth() + 1)}-${two(d.getDate())} ${hm}`;
};

// 走法的名字，如「研究，做到证据简报」
export const lineName = st => st.label || '还没定走法';

// 回执：每步一行。给本人查账用，AI 要原样贴
export function receipt(st) {
  const n = st.steps.length;
  const END = { finished: `${n} 步全部走完`, off: `本人关掉，停在第 ${st.i + 1} 步`, unguarded: '不在步骤单上，后面没人把关' };
  const names = st.keep.length ? null : hiddenNames(st);
  const hidden = !names ? '' : names.length ? `｜要隐去的真名 ${names.length} 个` : '｜名单上没有真名';
  const out = [`领航回执｜${st.skill}｜${lineName(st)}｜${END[st.end] || `走到第 ${st.i + 1}／${n} 步`}｜${clock(st.started)} 开始${hidden}`];
  st.steps.forEach((name, i) => {
    const r = st.rows[name];
    if (!r) return;
    const bits = [];
    if (r.shown) bits.push(`贴给本人看 ${r.shown} 次`);
    if (r.quote) bits.push(`${clock(r.at, st.started)} 本人回「${r.quote}」`);
    if (r.pass) bits.push(`${clock(r.pass, st.started)} 查到 ${r.files.join('、')}`);
    if (r.asks) bits.push(`中途问过本人 ${r.asks} 次`);
    if (bits.length) out.push(`${i + 1} ${name}：${bits.join('，')}`);
    if (r.digest && fs.existsSync(path.join(st.dir, `${name}.md`)) && sha(readText(path.join(st.dir, `${name}.md`))) !== r.digest) out.push(`注意：「${name}」在本人点头之后又改过`);
  });
  for (const e of st.early) out.push(`注意：第 ${e.step + 1} 步时「${path.basename(e.file)}」就被写出来过，当时没算数`);
  if (names?.length && /\.(?:docx|pptx|xlsx|pdf)$/i.test(st.product || '')) out.push(`注意：「${path.basename(st.product)}」里面有没有真名，程序读不了，要人看`);
  out.push(...st.notes.map(x => `注意：${x}`));
  return out.join('\n');
}

// 回执有没有原样贴在回复里（排版符号不计）
export const hasReceipt = (st, reply) => {
  const got = plain(reply);
  return receipt(st).split('\n').every(l => got.includes(plain(l)));
};

export { readText };
