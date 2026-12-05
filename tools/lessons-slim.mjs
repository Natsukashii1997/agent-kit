#!/usr/bin/env node
// LESSONS 卡片化（2026-12-05 常浩批「都按推荐」，规则文件简写方案第 ①②③ 项）：
// 每条 G-xx 只留卡片；来源全文、升级的完整记录、多行或过长的现象根因、带长括注的出现过的项目，原文挪进
// docs/history/LESSONS-证据.md。各字段分开判断要不要挪，挪过的不再挪（看卡片自己的标记和长度）。
// 挪前挪后用提醒钩子的 parseLessons 比对：编号、标题、正确做法、层级、状态、触发词必须完全相同，不同就不写。
// 升级行超过 UPGRADE_MAX、又找不到合适断点的，不硬截：列出编号，请人手写卡片（「部分升级」要写明缺口）。
// 写文件：先写归档、再写 LESSONS，都用临时文件加改名；归档按编号和原文去重，中途失败重跑不会重复追加。
//
// 用法：node tools/lessons-slim.mjs          只比对、打印会省多少，不写
//       node tools/lessons-slim.mjs --apply  写 LESSONS.md 和归档
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLessons } from '../hooks/lessons-remind.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVIDENCE_MARK = '（证据见归档）';
export const UPGRADE_MARK = '（完整记录见归档）';
export const BRIEF_MARK = '（全文见归档）';
export const UPGRADE_MAX = 400;
export const GAP = /缺口|不覆盖/;
export const BRIEF_MAX = 200;
export const ARCHIVE = 'docs/history/LESSONS-证据.md';
const ARCHIVE_HEAD = `# 全局坑的来源与升级记录（归档）

LESSONS.md 里每条 G-xx 只留卡片；「来源」全文、「升级」的完整记录，以及多行或过长的「现象」「根因」、带长括注的「出现过的项目」原文挪到这里，按编号查（2026-12-05，tools/lessons-slim.mjs）。
这里只存档，不进提醒钩子，也不进每周汇总。
`;
const bytes = s => Buffer.byteLength(s);

// 条目里一行字段连同它下面缩进的续行，算一块
function blocks(lines) {
  const out = [];
  for (const line of lines) {
    if (/^\s+\S/.test(line) && out.length && out.at(-1).field) out.at(-1).lines.push(line);
    else out.push({ field: line.match(/^- (并入的)[^：]*：/)?.[1] || line.match(/^- ([^：]{1,10})：/)?.[1] || null, lines: [line] });
  }
  return out;
}

// 按句读切开：括号、引号、反引号里的句号分号不算（G-44 的根因里列举了「，。」）。
// 括号或引号没配对、配错时抛错，不默默切出超长的摘要，由调用方交人手写。
const OPEN = { '（': '）', '(': ')', '「': '」', '“': '”', '『': '』' };
const CLOSE = new Set(Object.values(OPEN));
export function clauses(text, ends = '。；') {
  const stack = [];
  const out = [];
  let cur = '';
  let code = false;
  let quote = '';
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    cur += ch;
    if (code) {
      if (ch === '`') code = false;
    } else if (quote) {
      if (ch === '\\' && i + 1 < chars.length) cur += chars[++i];
      else if (ch === quote) quote = '';
    } else if (ch === '`') code = true;
    else if (ch === '"' || (ch === "'" && !(/[A-Za-z]/.test(chars[i - 1] || '') && /[A-Za-z]/.test(chars[i + 1] || '')))) quote = ch;
    else if (OPEN[ch]) stack.push(OPEN[ch]);
    else if (CLOSE.has(ch)) {
      if (!stack.length) throw new Error(`括号没配对：多出一个 ${ch}`);
      if (ch !== stack.at(-1)) throw new Error(`括号没配对：期望 ${stack.at(-1)}，遇到 ${ch}`);
      stack.pop();
    } else if (!stack.length && !quote && ends.includes(ch)) {
      out.push(cur);
      cur = '';
    }
  }
  if (code || quote || stack.length) throw new Error('括号或引号没闭合');
  if (cur.trim()) out.push(cur);
  return out;
}

// 来源只留出处名：取到第一个「（ ( ； 。」之前
const sourceCard = text => `- 来源：${text.replace(/^- 来源：/, '').split(/[（(；。]/)[0].trim()}${EVIDENCE_MARK}`;

// 升级行要不要挪：有「此前」、状态词后紧跟日期括号，或超长
const STATUS = '(?:未升级|不升级|部分升级|已升级|关闭|并入(?:\\s*G-\\d+)?)';
const upgradeNeedsWork = line => /此前[：:]/.test(line) || new RegExp(`^- 升级：(〔[^〕]+〕)?\\s*${STATUS}（`).test(line) || bytes(line) > UPGRADE_MAX;

// 返回卡片；单句就超长、找不到断点、「部分升级」截完没了缺口的返回 null，要人手写
export function upgradeCard(line) {
  const m = line.match(/^- 升级：(〔[^〕]+〕)?\s*(.*)$/);
  let body = m[2].replace(/\s*此前[：:].*$/, '');
  body = body.replace(new RegExp(`^(${STATUS})（[^）]*）`), '$1');
  const head = `- 升级：${m[1] || ''}`;
  if (bytes(head + body) <= UPGRADE_MAX) return head + body;
  const partial = /^部分升级/.test(body);
  for (const ends of ['。', '。；']) {
    let kept = '';
    for (const c of clauses(body, ends)) {
      if (bytes(head + kept + c + UPGRADE_MARK) > UPGRADE_MAX) break;
      kept += c;
    }
    // 「部分升级」的缺口不许被截掉：缺口放不进上限就交人手写
    if (kept && (!partial || GAP.test(kept))) return `${head}${kept.replace(/；$/, '。')}${UPGRADE_MARK}`;
  }
  return null;
}

// 现象、根因：多行、超长或不止一句的，只留第一句（括号引号里的句号不算）
export function briefCard(field, lines) {
  const text = lines.join(' ').replace(new RegExp(`^- ${field}：`), '').replace(/\s+-\s+/g, ' ').trim();
  // 一行、不长、只有一个句子（分号隔开的算同一句）的不动；多行、超长、或有两个以上句子的只留第一句
  if (lines.length === 1 && (lines[0].endsWith(BRIEF_MARK) || (bytes(lines[0]) <= BRIEF_MAX && clauses(text, '。').length <= 1))) return null;
  // 第一句以句号为界（和上面判断「几句」用同一套边界）；只有这一句本身就超长，才退到第一个分号分句
  const sentence = clauses(text, '。')[0].trim();
  const first = bytes(sentence) <= BRIEF_MAX ? sentence : clauses(text)[0].trim();
  return `- ${field}：${first.replace(/；$/, '。')}${BRIEF_MARK}`;
}

// 出现过的项目：只留项目名和次数，长括注（备份路径、PR 号等）进归档
export const projectsCard = line => line.replace(/（[^（）]*）/g, p => (bytes(p) > 30 ? '' : p));

export function slim(text) {
  const parts = text.split(/\n(?=## G-\d+ )/);
  const head = parts.shift();
  const archive = [];
  const manual = [];
  const cards = parts.map(entry => {
    const lines = entry.split('\n');
    const title = lines[0];
    const id = title.match(/^## (G-\d+)/)[1];
    const bs = blocks(lines.slice(1));
    const moved = [];
    const swap = (b, card) => {
      moved.push(...b.lines);
      b.lines = [card];
    };
    // 并入块后面隔着空行又出现缩进的行：blocks() 会把它们切成没有字段的块，不会被处理，也不能默默留着
    let afterMerged = false;
    for (const b of bs) {
      if (b.field === '并入的') afterMerged = true;
      else if (b.lines.every(l => !l.trim())) continue;
      else {
        if (afterMerged && /^\s+\S/.test(b.lines[0])) manual.push(id);
        afterMerged = false;
      }
    }
    for (const b of bs) {
      try {
        if (b.field === '来源') {
          if (!b.lines[0].endsWith(EVIDENCE_MARK)) swap(b, sourceCard(b.lines.join(' ')));
        } else if (b.field === '现象' || b.field === '根因') {
          const c = briefCard(b.field, b.lines);
          if (c) swap(b, c);
        } else if (b.field === '出现过的项目') {
          const c = projectsCard(b.lines.join(' '));
          if (c !== b.lines.join(' ')) swap(b, c);
        } else if (b.field === '升级') {
          if (!upgradeNeedsWork(b.lines.join(' '))) continue;
          const c = upgradeCard(b.lines.join(' '));
          if (c === null) manual.push(id);
          else swap(b, c);
        } else if (b.field === '并入的') {
          // 并入的条目挂在下面的直接子字段（缩进最浅的一层，连同更深缩进的续行算一组）：来源、升级、现象、根因同样卡片化。
          // 只认并入块的直接子字段：别的块（正确做法）里更深缩进的同名子项不动。
          const tag = b.lines[0].match(/^- (并入的 G-\d+)/)?.[1] || '并入的条目';
          const ind = b.lines.slice(1).find(l => /^\s+- /.test(l))?.match(/^(\s+)/)[1];
          // 结构不符合假设就不猜：没有「- 」开头的直接子字段，或有行比直接子字段缩进还浅，整条交人手写
          if (b.lines.length > 1 && (ind === undefined || b.lines.slice(1).some(l => l.match(/^\s*/)[0].length < ind.length))) throw new Error('并入块的缩进不一致，认不出字段归属');
          const groups = [];
          for (const l of b.lines.slice(1)) {
            if (groups.length && !(l.startsWith(`${ind}- `) && !l.startsWith(`${ind} `))) groups.at(-1).push(l);
            else groups.push([l]);
          }
          b.lines = [
            b.lines[0],
            ...groups.flatMap(g => {
              const field = g[0].trim().match(/^- (来源|升级|现象|根因)：/)?.[1];
              const t = g.map(x => x.trim());
              const text = t.join(' ');
              if (!field || (g.length === 1 && (g[0].endsWith(EVIDENCE_MARK) || g[0].endsWith(BRIEF_MARK)))) return g;
              let card;
              if (field === '来源') card = sourceCard(text);
              else if (field === '现象' || field === '根因') {
                card = briefCard(field, t);
                if (card === null) return g;
              } else if (!upgradeNeedsWork(text)) return g;
              else card = upgradeCard(text);
              if (card === null) {
                manual.push(id);
                return g;
              }
              moved.push(`- ${tag} 的${g[0].trim().slice(2)}`, ...g.slice(1).map(x => x.slice(ind.length)));
              return [`${ind}${card}`];
            }),
          ];
        }
      } catch (e) {
        manual.push(id); // 括号或引号没配对：不自动切，交人手写
      }
    }
    if (!moved.length) return entry;
    archive.push({ id, text: [title, '', ...moved, ''].join('\n'), lines: moved });
    return [title, ...bs.flatMap(b => b.lines)].join('\n');
  });
  return { lessons: [head, ...cards].join('\n'), archive, manual };
}

// 机器看到的部分（提醒钩子、每周汇总用的）
export const machineView = text =>
  parseLessons(text).map(({ id, title, fix, level, status, mergedInto, triggers }) =>
    JSON.stringify({ id, title, fix, level, status, mergedInto, triggers: (triggers || []).map(t => [t.word, t.scopes]) }));

const writeAtomic = (file, text) => {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
};

// 返回 { code, message }；apply 时先写归档（按原文去重）、再写 LESSONS
export function run({ root = ROOT, apply = false } = {}) {
  const file = path.join(root, 'LESSONS.md');
  const archiveFile = path.join(root, ARCHIVE);
  const before = fs.readFileSync(file, 'utf8');
  const { lessons, archive, manual } = slim(before);
  const a = machineView(before);
  const b = machineView(lessons);
  const diff = a.filter((x, i) => x !== b[i]);
  if (a.length !== b.length || diff.length) return { code: 1, message: `机器视图变了，不写：\n${diff.join('\n')}` };
  if (manual.length) return { code: 1, message: `这些条目不能自动改卡片（升级行超过 ${UPGRADE_MAX} 字节又找不到断点、截掉了「部分升级」的缺口，或括号引号没配对），请手写卡片（「部分升级」写明已覆盖和缺口）再跑：${[...new Set(manual)].join('、')}` };
  let message = `${archive.length} 条要挪；LESSONS ${bytes(before)} → ${bytes(lessons)} 字节；机器视图 ${a.length} 条一致`;
  if (apply && archive.length) {
    fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
    const old = fs.existsSync(archiveFile) ? fs.readFileSync(archiveFile, 'utf8') : ARCHIVE_HEAD;
    // 归档里一个编号可以有多节（主节、「（并入部分）」补充节、状态变更节），「## G-03、G-46 …」这类联合记录不属于任何一个编号。
    // 查重看该编号所有节的并集；新补的行写进该编号的第一节。
    const [head, ...sections] = old.trimEnd().split(/\n(?=## G-\d)/).map(x => x.trimEnd());
    const owner = sec => sec.match(/^## (G-\d+) /)?.[1];
    let fresh = 0;
    for (const x of archive) {
      const mine = sections.filter(sec => owner(sec) === x.id);
      const archived = new Set(mine.flatMap(sec => sec.split('\n'))); // 整行相等才算已归档，旧行以新行开头不算
      const missing = x.lines.filter(l => !archived.has(l));
      if (!missing.length) continue;
      fresh++;
      if (!mine.length) sections.push(x.text.trimEnd());
      else sections[sections.indexOf(mine[0])] = `${mine[0].trimEnd()}\n\n${missing.join('\n')}`;
    }
    if (fresh) writeAtomic(archiveFile, `${[head, ...sections].join('\n\n').trimEnd()}\n`);
    writeAtomic(file, lessons);
    message += `\n已写 LESSONS.md；归档新增或补充 ${fresh} 节（${archive.length - fresh} 节原文已在归档里）`;
  }
  return { code: 0, message };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = run({ apply: process.argv.includes('--apply') });
  (r.code ? console.error : console.log)(r.message);
  process.exit(r.code);
}
