#!/usr/bin/env node
// LESSONS 卡片化（2026-12-05 常浩批「都按推荐」，规则文件简写方案第 ① 项）：
// 把每条 G-xx 的「来源」全文和「升级」完整记录原样挪进 docs/history/LESSONS-证据.md，
// 条目里只留卡片：来源留出处名，升级留层级词、状态和去处（不超过 UPGRADE_MAX 字节）。
// 挪前挪后用提醒钩子的 parseLessons 比对：编号、标题、触发词、正确做法、层级、状态必须完全相同，
// 不同就不写任何文件。能重跑：已经挪过的条目（来源行以 EVIDENCE_MARK 结尾）跳过。
//
// 用法：node tools/lessons-slim.mjs          只比对、打印会省多少，不写
//       node tools/lessons-slim.mjs --apply  写 LESSONS.md 和归档
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLessons } from '../hooks/lessons-remind.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVIDENCE_MARK = '（证据见归档）';
export const UPGRADE_MAX = 260;
const ARCHIVE_HEAD = `# 全局坑的来源与升级记录（归档）

LESSONS.md 里每条 G-xx 只留卡片；「来源」全文、「升级」的完整记录，以及多行或过长的「现象」「根因」、带长括注的「出现过的项目」原文挪到这里，按编号查（2026-12-05，tools/lessons-slim.mjs）。
这里只存档，不进提醒钩子，也不进每周汇总。
`;

// 条目里一行字段连同它下面缩进的续行，算一块
function blocks(lines) {
  const out = [];
  for (const line of lines) {
    if (/^\s+\S/.test(line) && out.length && out.at(-1).field) out.at(-1).lines.push(line);
    else out.push({ field: line.match(/^- ([^：]{1,10})：/)?.[1] || null, lines: [line] });
  }
  return out;
}

const sourceCard = text => `- 来源：${text.replace(/^- 来源：/, '').split(/[（(；。]/)[0].trim()}${EVIDENCE_MARK}`;

export function upgradeCard(line) {
  const m = line.match(/^- 升级：(〔[^〕]+〕)?\s*(.*)$/);
  let body = m[2].replace(/\s*此前[：:].*$/, '');
  // 状态词后面紧跟的括号是日期和出处，挪进归档
  body = body.replace(/^((?:未升级|不升级|部分升级|已升级|关闭|并入(?:\s*G-\d+)?))（[^）]*）/, '$1');
  let card = `- 升级：${m[1] || ''}${body}`;
  if (Buffer.byteLength(card) > UPGRADE_MAX) {
    const cut = card.split('。');
    let kept = cut[0];
    for (const s of cut.slice(1)) if (Buffer.byteLength(`${kept}。${s}。`) <= UPGRADE_MAX) kept += `。${s}`; else break;
    card = `${kept}。（完整记录见归档）`;
  }
  return card;
}

// 现象、根因只留第一句；超过 BRIEF_MAX 字节或有多行的，全文进归档
export const BRIEF_MAX = 200;
export function briefCard(field, lines) {
  if (lines.length === 1 && Buffer.byteLength(lines[0]) <= BRIEF_MAX) return null;
  const text = lines.join(' ').replace(new RegExp(`^- ${field}：`), '').replace(/\s+-\s+/g, ' ').trim();
  const first = text.match(/^.*?[。；]/)?.[0] || text;
  return `- ${field}：${first.replace(/；$/, '。')}（全文见归档）`;
}

// 出现过的项目：只留项目名和次数，长括注（备份路径、PR 号等）进归档
export const projectsCard = line => line.replace(/（[^（）]*）/g, p => (Buffer.byteLength(p) > 30 ? '' : p));

export function slim(text) {
  const parts = text.split(/\n(?=## G-\d+ )/);
  const head = parts.shift();
  const archive = [];
  const cards = parts.map(entry => {
    const lines = entry.split('\n');
    const title = lines[0];
    const bs = blocks(lines.slice(1));
    // 并入的条目挂在下面的「来源」（缩进的一行）同样只留出处名
    const hung = [];
    for (const b of bs) b.lines = b.lines.map(l => {
      const m = l.match(/^(\s+)- 来源：/);
      if (!m || l.endsWith(EVIDENCE_MARK)) return l;
      hung.push(l.trim());
      return `${m[1]}${sourceCard(l.trim())}`;
    });
    if (hung.length) archive.push([`${title}（并入部分）`, '', ...hung, ''].join('\n'));
    const src = bs.find(b => b.field === '来源');
    if (!src || src.lines[0].endsWith(EVIDENCE_MARK)) return hung.length ? [title, ...bs.flatMap(b => b.lines)].join('\n') : entry;
    const up = bs.find(b => b.field === '升级');
    const briefs = bs.filter(b => ['现象', '根因'].includes(b.field)).map(b => [b, briefCard(b.field, b.lines)]).filter(([, c]) => c);
    const proj = bs.find(b => b.field === '出现过的项目');
    const projCard = proj && projectsCard(proj.lines.join(' '));
    const projMoved = proj && projCard !== proj.lines.join(' ');
    archive.push([title, '', ...briefs.flatMap(([b]) => b.lines), ...src.lines, ...(projMoved ? proj.lines : []), ...(up ? up.lines : []), ''].join('\n'));
    for (const [b, c] of briefs) b.lines = [c];
    if (projMoved) proj.lines = [projCard];
    src.lines = [sourceCard(src.lines.join(' '))];
    if (up) up.lines = [upgradeCard(up.lines.join(' '))];
    return [title, ...bs.flatMap(b => b.lines)].join('\n');
  });
  return { lessons: [head, ...cards].join('\n'), archive };
}

// 机器看到的部分（提醒钩子、每周汇总用的）
export const machineView = text =>
  parseLessons(text).map(({ id, title, fix, level, status, mergedInto, triggers }) =>
    JSON.stringify({ id, title, fix, level, status, mergedInto, triggers: (triggers || []).map(t => [t.word, t.scopes]) }));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = path.join(ROOT, 'LESSONS.md');
  const archiveFile = path.join(ROOT, 'docs/history/LESSONS-证据.md');
  const before = fs.readFileSync(file, 'utf8');
  const { lessons, archive } = slim(before);
  const a = machineView(before), b = machineView(lessons);
  const diff = a.filter((x, i) => x !== b[i]);
  if (a.length !== b.length || diff.length) {
    console.error(`机器视图变了，不写：\n${diff.join('\n')}`);
    process.exit(1);
  }
  console.log(`${archive.length} 条要挪；LESSONS ${Buffer.byteLength(before)} → ${Buffer.byteLength(lessons)} 字节；机器视图 ${a.length} 条一致`);
  if (process.argv.includes('--apply') && archive.length) {
    fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
    const old = fs.existsSync(archiveFile) ? fs.readFileSync(archiveFile, 'utf8') : ARCHIVE_HEAD;
    fs.writeFileSync(archiveFile, `${old.trimEnd()}\n\n${archive.join('\n').trimEnd()}\n`);
    fs.writeFileSync(file, lessons);
    console.log(`已写 ${path.relative(ROOT, file)}、${path.relative(ROOT, archiveFile)}`);
  }
}
