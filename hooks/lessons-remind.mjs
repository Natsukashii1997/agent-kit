#!/usr/bin/env node
// 执行前拦坑、送提醒（执行命令、写文件、发网页前的 hook，Claude Code 与 Codex 共用）。
// 拦：lib/pitfalls.mjs 里执行前就认得出来的坑，命中就拒绝并说清怎么改。
// 提醒：机器判不了、在 LESSONS.md 里留着正文的卡片，各在什么时候送由 lib/card-triggers.mjs 定；只送那一句话，不拦，同一会话同一条只送一次。
// 每次命中都追加一行到状态目录的 lessons-hits.jsonl，供每周整理统计「哪条坑被碰到了几次」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CARDS } from './lib/card-triggers.mjs';
import { isEntry, parseJson, readStdin, stateDir } from './lib/common.mjs';
import { checkPitfalls } from './lib/pitfalls.mjs';
import { writing } from './lib/writing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LESSONS_FILE = path.resolve(HERE, '..', 'LESSONS.md');

// 各项目 docs/LESSONS.md「升级」一行开头的层级词，从强到弱（#57）
export const LEVELS = ['结构', '机检', '体检', '文字', '提醒'];

// 「升级」一行标签后面的状态词；不是这几个开头的都算「已升级」。
// 「关闭」：坑本身已被代码消除，不再需要升级。
// 「并入」：条目合并进了另一条（「并入 G-xx」），编号留着，旧的「再犯：G-xx」照样能对上（瘦身提案 S3、S5、S6）。
const STATUSES = ['未升级', '不升级', '部分升级', '关闭', '并入'];

// 没有正文的条目只剩标题一行，括号里写它现在归谁管（agent-kit#342）。编号留着：别的项目按编号引用，再犯也按编号统计。
// 「执行前」是 lib/pitfalls.mjs 和 bash-precheck.mjs，「推送前」是 git-hooks/，其余写文件路径；只守住一部分的，后面写「守不到：…」。
// tests/lesson-contract.test.mjs 核对写的那几项真的在。
const FATES = [
  [/^改由检查守：(.+?)(?:；守不到：(.+))?$/, m => ({ level: '机检', status: m[2] ? '部分升级' : '已升级', guards: m[1].split('；'), gap: m[2] ?? '' })],
  [/^删(?:：|$)/, () => ({ status: '关闭' })],
  [/^并入 (G-\d+)$/, m => ({ status: '并入', mergedInto: m[1] })],
];

// 解析 LESSONS.md：每条 { id, title, line, fix（没有正文的是空串）, level: LEVELS 之一或 null, status, mergedInto, guards, gap }
export function parseLessons(text) {
  const entries = [];
  let cur = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    const head = raw.match(/^## (G-\d+) (.+?)(?:（\d{4}-\d{2}-\d{2} ?([^）]*)）)?\s*$/);
    if (head) {
      cur = { id: head[1], title: head[2].trim(), line: i + 1, fix: '', level: null, status: null, mergedInto: null, guards: [], gap: '' };
      for (const [re, fate] of FATES) { const m = re.exec(head[3] || ''); if (m) Object.assign(cur, fate(m)); }
      entries.push(cur);
      return;
    }
    if (!cur) return;
    const fix = raw.match(/^- 正确做法：(.+)$/);
    if (fix) cur.fix = fix[1].trim();
    const up = raw.match(/^- 升级：(?:〔(.+?)〕)?\s*(.*)$/);
    if (up) {
      if (LEVELS.includes(up[1])) cur.level = up[1];
      cur.status = STATUSES.find(s => up[2].startsWith(s)) || '已升级';
      if (cur.status === '并入') cur.mergedInto = up[2].match(/^并入\s*(G-\d+)/)?.[1] || null;
    }
  });
  // 有正文、没写「升级」行的，就是还在靠提醒的
  for (const e of entries) if (e.fix && !e.level && !e.status) Object.assign(e, { level: '提醒', status: '未升级' });
  return entries;
}

// 这次操作碰到了哪几张卡
export function findHits(entries, input, cards = CARDS) {
  const now = writing(input);
  return entries.filter(e => e.fix && cards[e.id]?.(now));
}

// 一张卡就一句话，原样送出（tests/lesson-contract.test.mjs 管着长短）
export function formatReminder(entries) {
  return `agent-kit 全局坑提醒（自动匹配，可能误报），对得上就照做：\n${entries.map(e => `- ${e.id} ${e.title}：${e.fix}`).join('\n')}`;
}

// 「本会话已提醒过哪几条」记在状态目录 remind-sessions/ 下（不放 /tmp，G-01），7 天前的顺手清掉
function seenFile(sessionId) {
  return path.join(stateDir(), 'remind-sessions', `${String(sessionId).replace(/[^\w.-]/g, '_')}.json`);
}

function prune(dir) {
  try {
    const cutoff = Date.now() - 7 * 864e5;
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full);
    }
  } catch {}
}

function filterUnseen(sessionId, hits) {
  if (!sessionId || process.env.AGENT_KIT_NO_DEDUPE) return hits;
  const file = seenFile(sessionId);
  let seen = [];
  try {
    seen = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    prune(path.dirname(file));
  }
  const fresh = hits.filter(h => !seen.includes(h.id));
  if (fresh.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...seen, ...fresh.map(h => h.id)]));
  }
  return fresh;
}

function logHits(input, found, reminded, denied) {
  if (process.env.AGENT_KIT_NO_LOG) return;
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  const row = {
    time: new Date().toISOString(),
    session: input.session_id || null,
    tool: input.tool_name || null,
    cwd: input.cwd || null,
    ids: found.map(h => h.id),
    reminded: reminded.map(h => h.id),
    ...(denied && { denied: `${denied.id} ${denied.kind}` }),
  };
  fs.appendFileSync(path.join(dir, 'lessons-hits.jsonl'), `${JSON.stringify(row)}\n`);
}

// readLessons 只在没拦下时才调用：LESSONS.md 读不了、写坏了，不影响拦
export function run(input, readLessons) {
  const pitfall = checkPitfalls(input);
  if (pitfall) {
    try {
      logHits(input, [], [], pitfall);
    } catch {}
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: pitfall.reason },
    });
  }
  const found = findHits(parseLessons(readLessons()), input);
  if (!found.length) return '';
  const fresh = filterUnseen(input.session_id, found);
  try {
    logHits(input, found, fresh);
  } catch {}
  if (!fresh.length) return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: formatReminder(fresh) },
  });
}

if (isEntry(import.meta.url)) {
  try {
    const input = parseJson(readStdin()) || {};
    const out = run(input, () => fs.readFileSync(LESSONS_FILE, 'utf8'));
    if (out) process.stdout.write(out);
  } catch (err) {
    process.stderr.write(`agent-kit lessons-remind 出错，本次未提醒：${err.message}\n`);
    process.exitCode = 1;
  }
}
