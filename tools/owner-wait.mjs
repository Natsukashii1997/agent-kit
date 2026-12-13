#!/usr/bin/env node
// 「卡在常浩那里」的度量：读本机 Claude Code 会话记录，数一段时间里会话停下来等常浩的次数、等了多久、
// 为什么等、他最后回的是不是推荐。只读，不调模型、不外发；明细含会话原话，只写状态目录 owner-wait/，不进仓库。
//
// 一次等待 = 下面两种之一：
//   收尾等待：一轮的最后一条助手消息里，最后一个「**当前状态**：〔等你决定 / 等你操作 / 受阻〕」；
//   问答框：调了 AskUserQuestion（提问到回答之间就是等待）。
// 等待在常浩亲手发下一条消息时结束（桌面输入框或驿窗侧栏）；别的会话、子会话、CI 事件先把会话叫醒的，
// 记为「被别的事件接走」，不算他回的。到统计时还没人回的记为「还在等」。
// 窗口按等待开始的时间算（北京时间整天）。跨文件按停下那条记录的 uuid 去重（分叉、恢复的会话会带着同一段历史）。
//
// 明示依据和关键词独立统计。都不能证明授权、送达、本人投入时长或是否本可免问。
//   node tools/owner-wait.mjs                 近 14 个整天，摘要打印到屏幕，明细写状态目录
//   node tools/owner-wait.mjs --days 7        近 7 个整天
//   node tools/owner-wait.mjs --end 2026-12-02  窗口到这一天 00:00（北京时间，不含）为止
//   node tools/owner-wait.mjs --json          打印机器可读结果（不写文件）
//   node tools/owner-wait.mjs --sample 20     另外随机打印 20 条明细，供人工抽样核对归类
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, stateDir } from '../hooks/lib/common.mjs';
import { closing, declaredBasis } from '../hooks/wrapup-guard.mjs';

const WRAP = 'mcp__ccd_turn__wrap_up';
const ASK = 'AskUserQuestion';
const WAITING = new Set(['等你决定', '等你操作', '受阻']);
const TZ_MS = 8 * 3600e3;
const HUD_WRAPPER = /^The agent-hud plugin sent a message:\n([\s\S]*?)\n\nThis is how Claude Code surfaces/;
const HUD_RELAY = /^(?:ChatGPT 对「[\s\S]*?」的|驿窗接力「[\s\S]*?」出错|\[Agent HUD · 来自 )/;
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

// 原因归类：顺序就是优先级。前五类为旧版兼容标记，不表示确实应问。已定内容分锁定和默认值两档（docs/授权分级.md），关键词分不出档位；
// 历史登记在降级名单批下来之前一律按锁定算，所以整栏算该问，宁可少报可以不问的次数。
export const REASONS = [
  ['本人动作', /登录|密码|两步验证|验证码|扫码|全屏|接管(?:真实)?鼠标|重签|刷新插件|重启(?:应用|驿窗|电脑)|亲手|本人(?:去|在|做)/],
  ['不可撤回或碰外部', /删(?:除|掉)?(?:数据|库|仓库|远端|分支)|停服|停掉|下线|花钱|付费|购买|续费|对外发|群发|发(?:给|到)(?:同事|领导|群|团队|客户)|发群|密钥|轮换|修改权限|改权限|公开|真实业务数据|外部系统/],
  ['品味', /视觉方向|三版|方案 ?[ABC]\b|样稿|观感|配色|调性|好不好看|风格|看图|截图(?:里|上)?(?:看|判|回)|哪一版|哪版/],
  ['业务方向', /目标用户|定位|收费|产品方向|业务流程|核心流程|要不要做这个(?:产品|项目)|方向(?:要|由)你/],
  ['已定内容', /改动确认|已定内容|你定过|定过的|DECIDED|登记表|验收过的|已验收|定稿|锁定/],
  ['规则和配置', /规则文件|CLAUDE\.md|AGENTS\.md|全局(?:规则|配置|指令)|钩子|LESSONS|新增命令|提案|批阅/],
  ['合并装机发布', /合并|装机|回复?[「『]装[」』]|发布|上线|[「『]推[」』]|部署/],
  ['验收', /验收|实测|看一眼|实机|试一下/],
  ['交接启动', /【交接】|交接卡|[「『]开始[」』]|你自己启动/],
];
export const SHOULD_ASK = new Set(['本人动作', '不可撤回或碰外部', '品味', '业务方向', '已定内容']);

export function reasonOf(text) {
  for (const [name, re] of REASONS) if (re.test(text)) return name;
  return '其他';
}

const norm = s => String(s || '').replace(/[\s「」『』“”"'。，,.!！~～]/g, '').toLowerCase();
const RECOMMEND = /^(?:都?(?:按|照|用|选|听)(?:你说的|你的?)?推荐|按建议|都按建议|按你说的|按计划|同上)$/;
const RELEASE = /^(?:好的?|行|可以|继续|开始|开工|合并|都合并|装|确认|同意|做吧?|ok|okay|yes|是的?|嗯|验收|通过|推|授权|你自己启动|没问题|去做|搞|干|发|改)+$/;

// 他回的话算哪种：recommended（等于第一个按钮，或「按推荐」类）、release（一句放行短话）、
// alternative（等于别的按钮）、own（他自己说了别的，算他做了判断）
export function replyClass(reply, labels = []) {
  if (/[?？]/.test(String(reply))) return 'own';
  const r = norm(reply);
  if (!r) return 'own';
  const ls = labels.map(norm).filter(Boolean);
  if (ls[0] && r === ls[0]) return 'recommended';
  if (ls.slice(1).includes(r)) return 'alternative';
  if (r.length <= 20 && RECOMMEND.test(r)) return 'recommended';
  if (r.length <= 12 && RELEASE.test(r)) return 'release';
  return 'own';
}

// 这条 user 记录是谁开的头：'owner'（常浩亲手）、'other'（别的会话、应用事件、派单）、null（工具结果等，不是一轮的开头）
export function turnOpener(d) {
  if (d?.type !== 'user' || d.isSidechain || d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return null;
  const c = d.message?.content;
  const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
  if (!blocks.length || blocks.every(x => x?.type === 'tool_result')) return null;
  let text = blocks.filter(x => x?.type === 'text').map(x => x.text || '').join('\n');
  let who = 'other';
  if (d.entrypoint === 'sdk-cli') who = 'other';
  else if (d.origin && typeof d.origin === 'object') {
    if (d.origin.kind === 'human') who = 'owner';
    else if (d.origin.kind === 'plugin' && d.origin.name === 'agent-hud') {
      text = typeof d.pluginPrompt?.text === 'string' ? d.pluginPrompt.text : text.match(HUD_WRAPPER)?.[1] || '';
      who = text.trim() && !HUD_RELAY.test(text.trim()) ? 'owner' : 'other';
    }
  } else if (d.origin == null && (d.turnOrigin == null || d.turnOrigin === 'human')) who = 'owner';
  text = text.replace(REMINDER, '').trim();
  if (who === 'owner' && (!text || /^\[Request interrupted/.test(text) || /^<(?:local-command|command-name|task-notification)/.test(text))) return null;
  return { who, text };
}

// 一份会话记录 → 等待事件列表
export function waitsOf(lines, file = '') {
  const out = [];
  let turn = null; // 当前这一轮：{ lastText, lastTs, lastUuid, ask, labels }
  let pending = null; // 上一轮收尾留下的等待
  const asks = new Map(); // 问答框：tool_use_id → 事件
  const close = () => {
    if (!turn?.lastText) return;
    const c = closing(turn.lastText);
    if (!c || !WAITING.has(c.status)) return;
    pending = {
      kind: '收尾', file, uuid: turn.lastUuid, basis: declaredBasis(c.next), start: turn.lastTs, status: c.status,
      ask: turn.ask, labels: turn.labels, reason: reasonOf(`${turn.ask}\n${c.next}`), next: c.next.slice(0, 300),
    };
    out.push(pending);
  };
  for (const line of lines) {
    // 会话记录很大（两周约 10 GB），先按字面筛掉用不上的行再解析：只要助手的文字、wrap_up、问答框，和 user 记录；
    // user 的工具结果行只在有问答框等回答时才解析
    if (!line) continue;
    if (!line.trim()) continue;
    const d = parseJson(line);
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('无法解析会话记录');
    if (!d || d.isSidechain) continue;
    const ts = Date.parse(d.timestamp);
    if (d.type === 'assistant') {
      turn ||= { ask: '', labels: [] };
      for (const x of Array.isArray(d.message?.content) ? d.message.content : []) {
        if (x?.type === 'text' && x.text?.trim()) Object.assign(turn, { lastText: x.text, lastTs: ts, lastUuid: d.uuid });
        else if (x?.type === 'tool_use' && x.name === WRAP) {
          let actions = x.input?.actions;
          if (typeof actions === 'string') actions = parseJson(actions);
          turn.ask = String(x.input?.ask || '');
          turn.labels = (Array.isArray(actions) ? actions : []).map(a => String(a?.label || '').trim()).filter(Boolean);
        } else if (x?.type === 'tool_use' && x.name === ASK) {
          const qs = Array.isArray(x.input?.questions) ? x.input.questions : [];
          const e = { kind: '问答框', file, uuid: x.id, start: ts, status: '问答框', ask: qs.map(q => q?.question || '').join('；'), labels: [], reason: reasonOf(qs.map(q => `${q?.question}\n${(q?.options || []).map(o => o?.label).join(' ')}`).join('\n')), questions: qs };
          asks.set(x.id, e);
          out.push(e);
        }
      }
      continue;
    }
    if (d.type !== 'user') continue;
    for (const x of Array.isArray(d.message?.content) ? d.message.content : []) {
      const e = x?.type === 'tool_result' && asks.get(x.tool_use_id);
      if (!e) continue;
      asks.delete(x.tool_use_id);
      const answers = d.toolUseResult?.answers;
      if (x.is_error || !answers || typeof answers !== 'object' || Array.isArray(answers) ||
          !e.questions.length || e.questions.some(q => typeof q?.question !== 'string' || !q.question.trim() ||
            !Object.hasOwn(answers,q.question) || typeof answers[q.question] !== 'string' || !answers[q.question].trim())) {
        e.end = ts;
        e.ended = 'unknown';
        continue;
      }
      e.end = ts;
      e.ended = 'owner';
      e.reply = Object.values(answers).join('；');
      const firsts = e.questions.map(q => norm(q?.options?.[0]?.label));
      const picked = e.questions.map(q => norm(answers[q?.question]));
      e.replyClass = picked.every((p, i) => p && p === firsts[i]) ? 'recommended' : picked.some((p, i) => p && p !== firsts[i] && !(e.questions[i].options || []).some(o => norm(o?.label) === p)) ? 'own' : 'alternative';
    }
    const opener = turnOpener(d);
    if (!opener) continue;
    close();
    turn = null;
    if (pending && pending.end == null) {
      // close() 刚生成的等待从这条消息结束；更早留下的已经处理过
      pending.end = ts;
      pending.ended = opener.who;
      if (opener.who === 'owner') {
        pending.reply = opener.text.slice(0, 200);
        pending.replyClass = replyClass(opener.text, pending.labels);
      }
    }
    pending = null;
  }
  close();
  for (const e of out) delete e.questions;
  return out;
}

export function windowOf({ days = 14, end, now = Date.now() } = {}) {
  const endMs = end ? Date.parse(`${end}T00:00:00+08:00`) : Math.floor((now + TZ_MS) / 864e5) * 864e5 - TZ_MS;
  return { start: endMs - days * 864e5, end: endMs, days };
}

const median = xs => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : 0);
const hours = ms => Math.round(ms / 36e4) / 10;

// 汇总：只算窗口里开始的等待；还在等的等待时长算到 now
export function summarize(events, win, now = Date.now(), scan = {}) {
  const byId = new Map(), conflict = new Set();
  const evidence = {
    errors: scan.errors || 0, files: scan.files ?? null, badRecords: 0, conflicts: 0, duplicates: 0,
    declared: {}, invalid: 0, missing: 0, noField: 0, answeredByStatus: {},
  };
  for (const e of events) {
    if (e.start < win.start || e.start >= win.end) continue;
    if (!e.uuid || !Number.isFinite(e.start) || e.start > now ||
        (e.end != null && (!Number.isFinite(e.end) || e.end < e.start || e.end > now)) ||
        (e.end == null ? !!e.ended : !['owner','other'].includes(e.ended))) {
      evidence.badRecords++; continue;
    }
    const key = e.kind + ':' + e.uuid;
    const {file, ...facts} = e;
    if (!byId.has(key)) { byId.set(key, {facts, e}); continue; }
    if (JSON.stringify(byId.get(key).facts) !== JSON.stringify(facts)) conflict.add(key);
    else evidence.duplicates++;
  }
  evidence.conflicts = conflict.size;
  const rows = [...byId].filter(([k]) => !conflict.has(k)).map(([,v]) => v.e);
  const answered = rows.filter(e => e.ended === 'owner');
  const add = (map, k) => { map[k] = (map[k] || 0) + 1; };
  for (const e of answered) {
    add(evidence.answeredByStatus, e.status);
    if (e.kind !== '收尾') { evidence.noField++; continue; }
    if (!e.basis || e.basis === 'missing') evidence.missing++;
    else if (e.basis === 'invalid') evidence.invalid++;
    else add(evidence.declared, e.basis);
  }
  const group = list => {
    const waits = list.map(e => e.end - e.start);
    const by = k => list.filter(e => e.replyClass === k).length;
    return {
      count: list.length, waitHours: hours(waits.reduce((a, b) => a + b, 0)), medianMinutes: Math.round(median(waits) / 6e4),
      recommended: by('recommended'), release: by('release'), alternative: by('alternative'), own: by('own'),
      rubberStampPct: list.length ? Math.round(((by('recommended') + by('release')) / list.length) * 100) : 0,
    };
  };
  const byReason = {};
  for (const name of [...REASONS.map(r => r[0]), '其他']) {
    const list = answered.filter(e => e.reason === name);
    if (list.length) byReason[name] = { ...group(list), shouldAsk: SHOULD_ASK.has(name) };
  }
  const byDay = {};
  for (const e of answered) {
    const day = new Date(e.start + TZ_MS).toISOString().slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
  }
  const open = rows.filter(e => e.end == null);
  return {
    evidence,
    interpretation: 'v2：旧 avoidable、shouldAsk 仅作关键词兼容统计，禁止据此放权。明示类别为自述。',
    window: { start: new Date(win.start + TZ_MS).toISOString().slice(0, 10), end: new Date(win.end + TZ_MS).toISOString().slice(0, 10), days: win.days },
    answered: group(answered),
    avoidable: group(answered.filter(e => (!e.basis || e.basis === 'missing') && !SHOULD_ASK.has(e.reason))),
    shouldAsk: group(answered.filter(e => SHOULD_ASK.has(e.reason))),
    byReason, byDay,
    takenOver: rows.filter(e => e.ended === 'other').length,
    open: { count: open.length, waitHours: hours(open.reduce((a, e) => a + (now - e.start), 0)) },
    rows,
  };
}

export function formatSummary(s) {
  const line = (name, g) => `| ${name} | ${g.count} | ${g.waitHours} | ${g.medianMinutes} | ${g.rubberStampPct}% | ${g.own + g.alternative} |`;
  const v = s.evidence;
  const counts = obj => Object.entries(obj).map(([k,n])=>k+' '+n).join('、') || '无';
  const incomplete = v.errors || v.badRecords || v.conflicts;
  const perDay = (s.answered.count / s.window.days).toFixed(1);
  return [
    `# 卡在常浩那里：${s.window.start} 至 ${s.window.end}（不含），${s.window.days} 天`,
    '',
    `他回过话的等待 ${s.answered.count} 次（每天 ${perDay} 次），合计等了 ${s.answered.waitHours} 小时，中位 ${s.answered.medianMinutes} 分钟；其中 ${s.answered.rubberStampPct}% 与首项或简短肯定词一致。`,
    `扫描${incomplete ? '不完整，仅列可解析部分，不作趋势判断' : '未发现解析异常'}。文件 ${v.files ?? '未提供'}，读取异常 ${v.errors}，异常事件 ${v.badRecords}，冲突排除 ${v.conflicts}，相同记录去重 ${v.duplicates}。`,
    `有后续回复的记录按来源分为 ${counts(v.answeredByStatus)}。`,
    `其中收尾自报依据为 ${counts(v.declared)}。缺项 ${v.missing}，格式异常 ${v.invalid}，问答框无此字段 ${v.noField}。`,
    `被别的事件接走 ${s.takenOver} 次；到统计时还在等的 ${s.open.count} 次（已等 ${s.open.waitHours} 小时，含早就没人管的旧会话）。`,
    '',
    '| 关键词估计 | 次数 | 等待小时 | 中位分钟 | 首项或短语 | 其余回复 |',
    '|---|---|---|---|---|---|',
    ...Object.entries(s.byReason).map(([name, g]) => line(name, g)),
    line('合计', s.answered),
    '',
    `按天：${Object.entries(s.byDay).sort().map(([d, n]) => `${d.slice(5)} ${n}`).join('，')}`,
    '',
    '口径按会话中下一条推定本人消息或问答框结果计算。后续回复未必针对这次提问，也不能证明送达或授权。区间可能重叠，等待时间不计作本人用时。',
  ].join('\n');
}

// 逐块读、逐行吐：单份记录可以超过 Node 一个字符串的上限，不能整份读进来
export function* readLines(file, chunkSize = 8 << 20) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkSize);
    let rest = Buffer.alloc(0);
    for (let n; (n = fs.readSync(fd, buf, 0, chunkSize, null)) > 0; ) {
      let data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      let from = 0;
      for (let nl; (nl = data.indexOf(10, from)) >= 0; from = nl + 1) yield data.toString('utf8', from, nl);
      rest = Buffer.from(data.subarray(from));
    }
    if (rest.length) yield rest.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function collect({ root = path.join(os.homedir(), '.claude', 'projects'), win }) {
  const events = [];
  let files = 0, errors = 0;
  const list = dir => {
    try { return fs.readdirSync(dir, {withFileTypes:true}); }
    catch { errors++; return []; }
  };
  for (const project of list(root)) {
    if (!project.isDirectory()) continue;
    const dir = path.join(root, project.name);
    for (const x of list(dir)) {
      if (!x.name.endsWith('.jsonl')) continue;
      if (!x.isFile()) { errors++; continue; }
      const file = path.join(dir, x.name);
      try {
        if (fs.statSync(file).mtimeMs < win.start) continue;
        files++;
        events.push(...waitsOf(readLines(file), file));
      } catch { errors++; }
    }
  }
  return { events, files, errors };
}

export const USAGE = '用法：node tools/owner-wait.mjs [--days N] [--end YYYY-MM-DD] [--root 目录] [--json] [--sample N] [--help]';

export function parseCli(argv) {
  const opt = { days: 14 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} 后面缺值`);
      return argv[++i];
    };
    if (a === '--json') opt.json = true;
    else if (a === '--help' || a === '-h') opt.help = true;
    else if (a === '--days' || a === '--sample') {
      const n = Number(value());
      if (!Number.isInteger(n) || n <= 0) throw new Error(`${a} 要正整数`);
      opt[a.slice(2)] = n;
    } else if (a === '--end') {
      opt.end = value();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(opt.end)) throw new Error('--end 要 YYYY-MM-DD');
    } else if (a === '--root') opt.root = value();
    else throw new Error(`不认识的参数：${a}`);
  }
  return opt;
}

if (isEntry(import.meta.url)) {
  let opt;
  try {
    opt = parseCli(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  if (opt.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const win = windowOf(opt);
  const { events, files, errors } = collect({ root: opt.root, win });
  const s = summarize(events, win, Date.now(), {files, errors});
  const { rows, ...publicPart } = s;
  if (opt.json) {
    // 旧函数调用者保留关键词统计，禁止把带有判断色彩的旧字段传入新报表。
    const {avoidable,shouldAsk,byReason,interpretation,...report}=publicPart;
    const keywords=Object.fromEntries(Object.entries(byReason).map(([k,{shouldAsk,...v}])=>[k,v]));
    console.log(JSON.stringify({version:2, files, ...report, keywords}));
  }
  else {
    const text = formatSummary(s);
    const dir = path.join(stateDir(), 'owner-wait');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = path.join(dir, `${s.window.start}_${s.window.end}`);
    fs.writeFileSync(`${base}.md`, `${text}\n`, { mode: 0o600 });
    fs.writeFileSync(`${base}.rows.jsonl`, rows.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    console.log(text);
    console.log(`\n读了 ${files} 份会话记录。摘要和明细（含原话，只给常浩本人）：${base}.md / .rows.jsonl`);
  }
  if (opt.sample && !opt.json) {
    const pool = rows.filter(e => e.ended === 'owner');
    for (let i = 0; i < opt.sample && pool.length; i++) {
      const e = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
      console.log(`\n[${e.reason}｜${e.replyClass}｜${e.status}] 问：${(e.ask || e.next || '').slice(0, 160)}\n  按钮：${e.labels.join(' / ') || '—'}　他回：${(e.reply || '').slice(0, 80)}`);
    }
  }
}
