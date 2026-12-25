#!/usr/bin/env node
// 第 4 件的一部分：每周整理的输入材料。把几样只有 agent-kit 有的数据汇成一份 Markdown，存在状态目录 weekly/ 下：
//   1. agent-kit 自检结果（tools/doctor.mjs）；
//   2. 近 7 天哪几条全局坑被 hook 提醒了几次、关键词匹配了几次（lessons-hits.jsonl），附在哪些项目、几个会话；
//   3. 再犯（#13）：各项目 docs/LESSONS.md、LESSONS.md、CURRENT.md 里写了「再犯：G-xx」的条目，按坑汇总，附该坑的层级（#57），
//      〔文字〕〔提醒〕层又再犯的单列为升级首选。这是规则写回后的效果数据，
//      每周一份留在 weekly/，前后几期对比就是「改进前后对比」。项目目录默认 ~/Documents/ChatGPT/个人/work，可用 AGENT_KIT_WORK_ROOT 覆盖；
//      worktree 目录（.git 是文件）不算单独的项目，免得同一份 LESSONS 算两遍（#76）。
//   7. 改坏已有功能（agent-kit#210）：各仓库 main 上的回滚、事后修复改坏已有功能的次数和比例，加上机器兜底（推送拦下、送审、合并核对）
//      的记录，按实际数字决定 AI 改代码的放手程度放宽还是收紧。
//   4. 等批的提升（#76）：各项目 LESSONS 里「升级」行写着「可提议提升 / 提议提升 / 未升级」、还没提升为全局 G-xx 的条目，
//      按项目列出；没有「升级」行的单独计数。给「提案 7 天收口」（《工程流程》8.2）当清单用。
//   5. 建议删除或合并（#209）：超预算的规则文件、过大的 CURRENT 和 LESSONS、已关闭的全局坑、没人用的技能、很久没动的记忆、
//      只靠文字的规则。数据和口径在 tools/bloat.mjs，这里只是把它列进每周汇总和 --json 的 cleanup，不删任何东西。
//   9. 卡在常浩那里（#211）：近 7 个整天会话停下等他的次数、等了多久、为什么等、他回的是不是推荐（tools/owner-wait.mjs）。
//      会话记录目录默认 ~/.claude/projects，可用 AGENT_KIT_SESSIONS_ROOT 覆盖。
//   10. 审查闸（#326）：近 7 天派了几轮审查、拦了几次、写「新范围」放行几次（hooks/review-gate.mjs 的账本）。
// 会话复盘本身用 my-skills 的 session-retro（my-skills#28），这里不重复做。
// 它只汇总、不下结论，也不写任何规则；「哪条该升级、哪个是新坑」由每周整理的人来判断，照 LESSONS「怎么升级」。
// 自己不带调度。第 3、4 节另有机器可读输出 --json（#80）：数字分身每周提案收口（digital-twin proposal_digest.py）
// 每周一调起它，把「再犯」和〔提议〕的条目列进待决提案卡片；怎么认这两种条目只在这里做一份，那边只消费结果。
//   node tools/weekly-review.mjs            生成并打印文件路径
//   node tools/weekly-review.mjs --stdout   直接打印内容
//   node tools/weekly-review.mjs --json     只打印第 3、4 节的 JSON（只读：不跑自检、不写 weekly/）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, stateDir } from '../hooks/lib/common.mjs';
import { readLog as readGateLog } from '../hooks/review-gate.mjs';
import { parseLessons, LESSONS_FILE } from '../hooks/lessons-remind.mjs';
import { cleanupItems, formatCleanup, measure } from './bloat.mjs';
import { formatReport, runDoctor, summarizeLessonHits } from './doctor.mjs';
import { collect as collectWaits, formatSummary as formatWaits, summarize as summarizeWaits, windowOf } from './owner-wait.mjs';
import { isCode, isTest, parseDiff } from '../git-hooks/change-guard.mjs';

// 命中读取、切点与计数由 doctor 的 summarizeLessonHits 共用；周报只负责呈现项目列。
export function summarizeHits(now, titles = {}, dir = stateDir()) {
  const { after, head, beforeLine } = summarizeLessonHits({ dir, now });
  const { list: rows, total, sessions, perSession, blocks } = after;
  const blocked = blocks.length ? ['', '执行前拦下的：', '', '| 检查 | 次数（会话数） | 项目 |', '|---|---|---|', ...blocks.map(([what, e]) => `| ${what} | ${e.times}（${e.sessions.size}） | ${[...e.projects].join('、') || '—'} |`)] : [];
  if (!rows.length) return [`${head}近 7 天没有${blocks.length ? '提醒' : '命中（或 hook 还没装）'}。`, ...(beforeLine ? [beforeLine] : []), ...blocked];
  return [
    `${head}一共提醒 ${total} 次，${sessions} 个会话，平均每会话 ${perSession} 条。同一会话同一条只提醒一次；匹配是关键词比对上的次数，常见词会被放大。`,
    ...(beforeLine ? [beforeLine] : []),
    '',
    '| 坑 | 提醒次数（会话数） | 匹配次数 | 项目 |',
    '|---|---|---|---|',
    ...rows.map(([id, v]) => `| ${id} ${titles[id] || ''} | ${v.reminded}（${v.sessions.size}） | ${v.matched} | ${[...v.projects].join('、') || '—'} |`),
    '',
    '看法提示：同一条在两个以上项目被碰到，按 LESSONS「怎么升级」考虑升级；匹配次数远大于提醒次数、又从没真出过事的，可能是提醒的条件太宽，到 hooks/lib/card-triggers.mjs 收窄。',
    ...blocked,
  ];
}

// 一行里认两种写法：「再犯：G-04」「再犯：G-04、G-11」，或「G-04 再犯」
export function findRecurrences(text) {
  const ids = [];
  for (const line of String(text || '').split('\n')) {
    const a = line.match(/再犯[：:]\s*((?:G-\d{2}[\s、，,]*)+)/);
    if (a) ids.push(...a[1].match(/G-\d{2}/g));
    for (const m of line.matchAll(/(G-\d{2})\s*再犯/g)) ids.push(m[1]);
  }
  return ids;
}

// 每个项目要读的文件：LESSONS 两种放法都认（有的仓库放根目录），CURRENT.md 只用来找「再犯」（#76）。
const PROJECT_FILES = ['docs/LESSONS.md', 'LESSONS.md', 'CURRENT.md'];
const isLessons = name => name.endsWith('LESSONS.md');

export function projectFiles(root) {
  let names = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
      .filter(d => !isWorktree(path.join(root, d.name)))
      .map(d => d.name);
  } catch {
    return [];
  }
  return names.flatMap(project =>
    PROJECT_FILES.map(name => ({ project, name, file: path.join(root, project, name) }))
      .filter(f => fs.existsSync(f.file))
      .map(f => ({ project: f.project, name: f.name, text: fs.readFileSync(f.file, 'utf8') })),
  );
}

// worktree 的 .git 是一个文件（指回主仓库），主目录的是文件夹
function isWorktree(dir) {
  try {
    return fs.statSync(path.join(dir, '.git')).isFile();
  } catch {
    return false;
  }
}

const scanned = files => {
  const projects = new Set(files.map(f => f.project));
  const names = [...new Set(files.map(f => f.name))];
  return `扫了 ${projects.size} 个项目的 ${files.length} 份文件（${names.join('、') || '无'}）。`;
};

// levels：坑 → 层级词（「升级」一行开头，#57；没有正文的看标题括号）。〔文字〕〔提醒〕层又再犯的单列为升级首选；
// 「关闭」的坑（已被代码消除，或盲测后删了正文）不进首选，又再犯时单列，先核实当时的理由。
const WEAK = ['文字', '提醒'];
const isPrime = (level, status) => WEAK.includes(level) && status !== '关闭';
const statusMark = status => (status === '部分升级' ? '部分' : status === '关闭' ? '关闭' : '');

// 按坑汇总再犯：[[坑, { n: 再犯条目数, projects: Set }]]，条目数多的在前。Markdown 和 --json 共用（#80）。
// merged：坑 → 并入的坑（LESSONS「并入 G-xx」）；项目里写的旧编号算到合并后的条目上（瘦身提案 S3、S5、S6）。
export function recurrenceRows(files, merged = {}) {
  const by = {};
  for (const f of files) for (const raw of findRecurrences(f.text)) {
    const id = merged[raw] || raw;
    by[id] ||= { n: 0, projects: new Set() };
    by[id].n += 1;
    by[id].projects.add(f.project);
  }
  return Object.entries(by).sort((a, b) => b[1].n - a[1].n);
}

// statuses：坑 → 状态词；「部分升级」在层级列里显示「部分」，提醒读者这一层没管全（审查 P2-02）；「关闭」显示「关闭」。
export function summarizeRecurrence(files, titles = {}, levels = {}, statuses = {}, merged = {}) {
  const rows = recurrenceRows(files, merged);
  const head = scanned(files);
  if (!rows.length) return [`${head}没有标「再犯：G-xx」的条目。`, '', '口径：踩到已有全局坑时，在项目 LESSONS 的新条目（或 CURRENT.md 的记录）里写「再犯：G-xx」才算；没标的不计，所以这里是下限。'];
  const prime = rows.filter(([id]) => isPrime(levels[id], statuses[id])).map(([id]) => id);
  const reopened = rows.filter(([id]) => statuses[id] === '关闭').map(([id]) => id);
  return [
    head,
    '',
    '| 坑 | 层级 | 再犯条目数 | 项目 |',
    '|---|---|---|---|',
    ...rows.map(([id, v]) => `| ${id} ${titles[id] || ''} | ${levels[id] ? `〔${levels[id]}〕${statusMark(statuses[id])}` : '—'} | ${v.n} | ${[...v.projects].join('、')} |`),
    '',
    ...(prime.length ? [`升级首选（〔文字〕〔提醒〕层又再犯）：${prime.join('、')}。按 LESSONS「怎么升级」写成检查。`, ''] : []),
    ...(reopened.length ? [`已关闭又再犯：${reopened.join('、')}。先核实关闭的依据（已被代码消除，或盲测说不看卡也会避开）还成不成立，不成立就按「怎么升级」写成检查。`, ''] : []),
    '看法提示：〔结构〕〔机检〕〔体检〕层的坑还在再犯，说明那一层没拦住，要改检查或换层；〔文字〕〔提醒〕层的再犯，就是文字没被遵守，往上升。',
  ];
}

// 项目 LESSONS 的条目：「## L-01 标题」这类带编号的二级标题，到下一个二级标题为止；代码块里的格式样例不算。
// G-xx 是全局条目（agent-kit 自己的 LESSONS.md），本来就在全局，不算等批。
const PENDING = /提议提升|未升级/; // 「可提议提升」也含「提议提升」
// 「关闭」的条目（坑已被代码消除）不算等批，哪怕后面保留的旧记录里写着「未升级」
const CLOSED = /^\s*-\s*升级[：:]\s*(?:〔[^〕]*〕)?\s*关闭/;
const PROMOTED = /提升[：:]\s*已提升/;

export function findPromotions(text) {
  const entries = [];
  let cur = null;
  let fence = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence) continue;
    const h = line.match(/^## (.+)$/);
    if (h) {
      const m = h[1].match(/^([A-Z][A-Za-z]*-\d+)\s+(.*)$/);
      cur = m && !m[1].startsWith('G-') ? { id: m[1], title: m[2].replace(/（\d{4}-\d{2}-\d{2}[^）]*）\s*$/, '').trim(), upgrades: [], promoted: false } : null;
      if (cur) entries.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^\s*-\s*升级[：:]/.test(line)) cur.upgrades.push(line);
    if (PROMOTED.test(line)) cur.promoted = true;
  }
  const open = entries.filter(e => !e.promoted && !e.upgrades.some(l => CLOSED.test(l)));
  return {
    pending: open.filter(e => e.upgrades.some(l => PENDING.test(l))).map(e => ({
      id: e.id,
      title: e.title,
      proposed: e.upgrades.some(l => /提议提升/.test(l)),
      upgrade: e.upgrades.map(l => l.replace(/^\s*-\s*升级[：:]\s*/, '')).join(' / '),
    })),
    noLine: open.filter(e => !e.upgrades.length).map(e => ({ id: e.id, title: e.title })),
  };
}

// 每份项目 LESSONS 的等批和没有「升级」行的条目。Markdown 和 --json 共用（#80）。
export function promotionsByFile(files) {
  return files.filter(f => isLessons(f.name)).map(f => ({ ...f, ...findPromotions(f.text) }));
}

export function summarizePromotions(files) {
  const lessons = files.filter(f => isLessons(f.name));
  const by = promotionsByFile(files);
  const total = by.reduce((n, f) => n + f.pending.length, 0);
  const noLine = by.reduce((n, f) => n + f.noLine.length, 0);
  const lines = [
    `${scanned(lessons)}等批 ${total} 条，另有 ${noLine} 条没有「升级」行。`,
    '',
    '口径：项目 LESSONS 里「升级」行写着「可提议提升」「提议提升」「未升级」、并且没有「提升：已提升为全局 G-xx」、没有标「关闭」的条目；〔提议〕是升级行里明确写了提议提升的。',
    '',
  ];
  for (const f of by.filter(f => f.pending.length).sort((a, b) => b.pending.length - a.pending.length)) {
    lines.push(`### ${f.project}（${f.name}，${f.pending.length} 条）`, '');
    lines.push(...f.pending.map(e => `- ${e.id} ${e.title}${e.proposed ? ' 〔提议〕' : ''}`), '');
  }
  const missing = by.filter(f => f.noLine.length);
  if (missing.length) lines.push(`没有「升级」行：${missing.map(f => `${f.project} ${f.noLine.length} 条（${f.noLine.map(e => e.id).join('、')}）`).join('；')}。`, '');
  lines.push('看法提示：这里只是清单，哪条换个项目也成立、该提议提升为全局 G-xx，由每周整理的人判断；已经写了〔提议〕的，按《工程流程》8.2 要在 7 天内有结论。');
  return lines;
}

// ---- 同一处修到第三次（复盘 A1，常浩 2026-11-28 定：先只读看两周，不拦提交）----
// 修复类提交的认法和提交检查同口径（git-hooks/commit-msg.mjs 的 checkMessage，agent-kit#133）：
// 标题以 fix 或「修」开头（「修改」「修订」不算），或任意位置有返修、返工、回滚、热修、修复、修正、hotfix、bugfix；
// Merge、Revert、fixup!、squash! 和写明别的类型的（feat:、docs: 等）、以 CURRENT、交接、记录、文档开头的不算。
const FIX_WORDS = /返修|返工|回滚|热修|修复|修正|hotfix|bugfix/i;
const NOT_FIX = /^(feat|docs|chore|test|style|ci|build|refactor|perf)(\([^)]*\))?!?:|^(CURRENT|交接|记录|文档)/i;
export function isFixSubject(subject) {
  const s = String(subject).trim();
  if (!s || /^(Merge|Revert|fixup!|squash!)/.test(s)) return false;
  return /^fix\b/i.test(s) || (/^修/.test(s) && !/^修(改|订)/.test(s)) || (!NOT_FIX.test(s) && FIX_WORDS.test(s));
}

// 只看代码：文档（.md）每次返修都跟着改，测试文件跟着被测的代码改，锁文件是生成的，都不算「同一处」。
// 锁文件按文件名逐个列，不按「名字里带 lock」排除，免得误伤 lock.js 这类真代码。
const LOCK_FILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'pdm.lock', 'Gemfile.lock', 'composer.lock', 'go.sum', 'flake.lock', 'Podfile.lock', 'Package.resolved'];
const HOTSPOT_SKIP = new RegExp(`\\.md$|(^|/)(tests?|__tests__|fixtures)/|\\.(test|spec)\\.[a-z]+$|(^|/)(${LOCK_FILES.map(f => f.replace(/\./g, '\\.')).join('|')})$`, 'i');
export const HOTSPOT_MIN = 3;
const HOTSPOT_DAYS = 7;

// 解析 `git log --format=%x1e%H%x1f%at%x1f%s --name-only` 的输出（%at 是作者时间，变基后不变）
export function parseFixLog(text) {
  return String(text)
    .split('\x1e')
    .filter(Boolean)
    .map(chunk => {
      const [head, ...rest] = chunk.split('\n');
      const [hash, at, subject = ''] = head.split('\x1f');
      return { hash, time: Number(at) * 1000, subject, files: rest.map(l => l.trim()).filter(Boolean) };
    })
    .filter(c => c.hash);
}

// 一个文件被几个修复类提交改过；还没合进 main 的分支上的返修提交也算，合并提交不算（取提交时已用 --no-merges 去掉）
export function hotspotsOf(commits) {
  const byFile = new Map();
  // 同一个提交变基、挑拣后会以不同的哈希出现在几条分支上：按「作者时间 + 标题 + 改到的文件」只算一次。
  // 带上文件，是为了同一秒、同标题但改了不同文件的两个真实提交不被并成一个。
  const seen = new Set();
  for (const c of commits) {
    if (!isFixSubject(c.subject)) continue;
    const key = `${c.time}\x1f${c.subject}\x1f${[...new Set(c.files)].sort().join('\x1f')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const f of new Set(c.files)) {
      if (HOTSPOT_SKIP.test(f)) continue;
      const cur = byFile.get(f) || { file: f, count: 0, latest: null };
      cur.count += 1;
      if (!cur.latest || c.time > cur.latest.time) cur.latest = { time: c.time, subject: c.subject };
      byFile.set(f, cur);
    }
  }
  return [...byFile.values()].filter(x => x.count >= HOTSPOT_MIN);
}

// 读不了项目目录时返回 null，和「目录里没有仓库」（空数组）分开
function gitRepos(root) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  return entries
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
    .map(d => ({ project: d.name, dir: path.join(root, d.name) }))
    .filter(r => fs.existsSync(path.join(r.dir, '.git')) && !isWorktree(r.dir));
}

const defaultGit = (dir, args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout || '' };
};

// 时间窗口严格按作者时间算（变基过来的旧提交，提交时间是新的，作者时间才是它真正写的时候）。
// git 的 --since 系列只认提交时间，先用它粗筛会漏掉提交时间比作者时间早的提交（时钟不准、导入的历史），
// 所以不让 git 筛时间：取各分支的全部提交，再按作者时间筛（常浩 2026-11-28 定「改成严格」，#163-P2-03）。
// 本机 18 个仓库全历史最大的一个约 0.6 秒、35 万字节，远在 30 秒超时和 64MB 上限之内。

export function summarizeHotspots(root, now, git = defaultGit) {
  const repos = gitRepos(root);
  if (repos === null) return [`读不了项目目录 ${root}，这一节没算。`];
  const sinceMs = now - HOTSPOT_DAYS * 86400000;
  const rows = [];
  const failed = [];
  for (const { project, dir } of repos) {
    // --branches --remotes：只看本地和远端分支，不用 --all（--all 还带标签和别的引用，删掉的分支留下的标签也会被数进来）。
    const r = git(dir, ['log', '--branches', '--remotes', '--no-merges', '--format=%x1e%H%x1f%at%x1f%s', '--name-only']);
    if (r.code !== 0) {
      failed.push(project);
      continue;
    }
    const recent = parseFixLog(r.stdout).filter(c => c.time >= sinceMs && c.time <= now);
    for (const h of hotspotsOf(recent)) rows.push({ project, ...h });
  }
  rows.sort((a, b) => b.count - a.count || b.latest.time - a.latest.time || a.file.localeCompare(b.file));
  const lines = [`扫了 ${repos.length} 个仓库近 ${HOTSPOT_DAYS} 天的提交（本地和远端分支上的，按作者时间算，不含合并提交；只看代码，文档、测试、锁文件不算）。只是提示，不拦提交。`, ''];
  if (failed.length) lines.push(`读不了提交记录、没算进来的：${failed.join('、')}。`, '');
  if (!rows.length) lines.push(`近 ${HOTSPOT_DAYS} 天没有被修复类提交改过 ${HOTSPOT_MIN} 次以上的文件。`);
  else {
    lines.push(`被修复类提交改过 ${HOTSPOT_MIN} 次以上的文件共 ${rows.length} 个，列前 ${Math.min(5, rows.length)} 个。动它们之前先想：是不是该先收成一个入口、把状态列全，再修。`, '');
    for (const x of rows.slice(0, 5)) lines.push(`- ${x.project} \`${x.file}\`：${x.count} 个修复类提交，最近一条「${x.latest.subject.slice(0, 60)}」`);
  }
  return lines;
}

// ---- 改坏已有功能（agent-kit#210，改代码的机器兜底的效果数据）----
// 只看各仓库 main（有 origin/main 用它）上的第一父链：squash 合并后一个 PR 是一个提交，合进来之前在分支上修掉的不算。
// - 分母：改动了已有代码的提交（代码文件有删改的行；测试、文档、锁文件不算）。
// - 回滚：标题以 Revert 开头或「回滚」「撤回」开头、而且动了代码的提交（只动文档、测试的回滚不算）。
// - 事后修复改坏已有功能：修复类提交（认法同提交检查）删改的行，逐行追到写下它的提交 X；X 在修复之前 BREAK_DAYS 天内、
//   而且 X 写这几行时替换掉了原有的代码（不是新加的），就算 X 改坏了已有功能。新功能自己的 bug 不算。
// 局限：没按修复类写标题的修复数不到；一次修复追到几个 X 只算一次。
export const BREAK_DAYS = 30;
const REVERT = /^(?:Revert\b|回滚|撤回)/;

// 解析 git log --first-parent --diff-merges=first-parent --numstat 的输出
export function parseNumstatLog(text) {
  return String(text).split('\x1e').filter(Boolean).map(chunk => {
    const [head, ...rest] = chunk.split('\n');
    const [hash, at, subject = ''] = head.split('\x1f');
    const files = rest.map(l => l.split('\t')).filter(x => x.length >= 3).map(([a, d, f]) => ({ file: f, added: Number(a) || 0, deleted: Number(d) || 0 }));
    return { hash, time: Number(at) * 1000, subject, files };
  }).filter(c => c.hash);
}
const codeOnly = f => isCode(f) && !isTest(f) && !HOTSPOT_SKIP.test(f);

// git blame --line-porcelain 的输出：每行一段，段首是「<提交> <原行号> <现行号>」，以制表符开头的源码行结束
export function blameEntries(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const head = line.match(/^([0-9a-f]{40}) (\d+) \d+/);
    if (head) { cur = { sha: head[1], orig: Number(head[2]), time: 0, file: '', summary: '' }; out.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('author-time ')) cur.time = Number(line.slice(12)) * 1000;
    else if (line.startsWith('filename ')) cur.file = line.slice(9);
    else if (line.startsWith('summary ')) cur.summary = line.slice(8);
  }
  return out;
}

// 一个仓库在 [since, until] 内的数字。git(dir, args) 返回 { code, stdout }
export function breakageOf(dir, since, until, git = defaultGit) {
  const ref = ['origin/main', 'main'].find(r => git(dir, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]).code === 0);
  if (!ref) return null;
  const log = git(dir, ['log', ref, '--first-parent', '--diff-merges=first-parent', '--format=%x1e%H%x1f%at%x1f%s', '--numstat']);
  if (log.code !== 0) return null;
  const all = parseNumstatLog(log.stdout);
  const byHash = new Map(all.map(c => [c.hash, c]));
  const inWindow = all.filter(c => c.time >= since && c.time <= until);
  const changed = inWindow.filter(c => c.files.some(f => codeOnly(f.file) && f.deleted > 0));
  const reverts = inWindow.filter(c => REVERT.test(c.subject) && c.files.some(f => codeOnly(f.file)));
  const diffCache = new Map();
  const hunksOf = (sha, file) => {
    const k = `${sha}\0${file}`;
    if (!diffCache.has(k)) {
      const r = git(dir, ['diff', '-U0', '--no-color', '--no-ext-diff', `${sha}^1`, sha, '--', file]);
      diffCache.set(k, r.code === 0 ? [...r.stdout.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(m => ({ oldCount: m[1] === undefined ? 1 : Number(m[1]), start: Number(m[2]), count: m[3] === undefined ? 1 : Number(m[3]) })) : []);
    }
    return diffCache.get(k);
  };
  const regressions = [];
  for (const fix of inWindow.filter(c => isFixSubject(c.subject) && !REVERT.test(c.subject))) {
    const culprits = new Map();
    for (const f of fix.files.filter(x => codeOnly(x.file) && x.deleted > 0)) {
      const d = git(dir, ['diff', '-U0', '--no-color', '--no-ext-diff', `${fix.hash}^1`, fix.hash, '--', f.file]);
      if (d.code !== 0) continue;
      // 删改的行按连续段一次追溯（--line-porcelain 每行都带完整的提交信息）
      const lines = parseDiff(d.stdout).flatMap(x => x.removed.map(r => r.line));
      const ranges = [];
      for (const n of lines) {
        const last = ranges[ranges.length - 1];
        if (last && n === last[1] + 1) last[1] = n;
        else ranges.push([n, n]);
      }
      for (const [from, to] of ranges) {
        const b = git(dir, ['blame', '--line-porcelain', '-L', `${from},${to}`, `${fix.hash}^1`, '--', f.file]);
        if (b.code !== 0) continue;
        for (const e of blameEntries(b.stdout)) {
          if (e.sha === fix.hash || !e.file || !(e.time < fix.time && fix.time - e.time <= BREAK_DAYS * 864e5)) continue;
          if (hunksOf(e.sha, e.file).some(h => h.oldCount > 0 && e.orig >= h.start && e.orig < h.start + h.count))
            culprits.set(e.sha, byHash.get(e.sha)?.subject || e.summary);
        }
      }
    }
    if (culprits.size) regressions.push({ fix, culprits: [...culprits].map(([hash, subject]) => ({ hash, subject })) });
  }
  return { changed: changed.length, reverts, regressions };
}

// 机器兜底自己的记录（状态目录 change-guard/events.jsonl）：推送拦下、送审、合并核对各几次
export function summarizeGuard(dir, now, days = 7) {
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'change-guard', 'events.jsonl'), 'utf8'); } catch {}
  const since = now - days * 864e5;
  const rows = text.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(e => e && Date.parse(e.time) >= since && Date.parse(e.time) <= now);
  const n = kind => rows.filter(e => e.event === kind);
  const reviewed = n('reviewed');
  return `机器兜底近 ${days} 天的记录：推送拦下没有测试保护的大改 ${n('untested-blocked').length} 次；送审 ${reviewed.length} 次、${reviewed.reduce((k, e) => k + (e.items || 0), 0)} 项，不通过 ${reviewed.reduce((k, e) => k + (e.failed || 0), 0)} 项，送审没成 ${n('review-failed').length} 次；合并核对 ${n('merge-checked').length + n('merge-denied').length} 次，拦下 ${n('merge-denied').length} 次。`;
}

export function summarizeBreakage(root, now, { git = defaultGit, days = 7, dir = stateDir() } = {}) {
  const repos = gitRepos(root);
  if (repos === null) return [`读不了项目目录 ${root}，这一节没算。`];
  const since = now - days * 864e5;
  let changed = 0;
  const reverts = [], regressions = [], skipped = [];
  for (const { project, dir: repo } of repos) {
    const r = breakageOf(repo, since, now, git);
    if (!r) { skipped.push(project); continue; }
    changed += r.changed;
    reverts.push(...r.reverts.map(c => ({ project, ...c })));
    regressions.push(...r.regressions.map(x => ({ project, ...x })));
  }
  const broken = reverts.length + regressions.length;
  const rate = changed ? `${((broken / changed) * 100).toFixed(1)}%` : '无从算起（分母为 0）';
  const lines = [
    `近 ${days} 天（按作者时间），${repos.length - skipped.length} 个仓库的 main：改动了已有代码的提交 ${changed} 次；回滚 ${reverts.length} 次，事后修复改坏已有功能 ${regressions.length} 次，改坏率 ${rate}。对照：官方在 Fable 5.2 上测的是约每 6～10 次一次（10%–17%）。`,
    `认法：修复类提交删改的行追到写下它的提交，那次提交在 ${BREAK_DAYS} 天内、而且是替换原有代码（不是新加的）才算改坏已有功能；没按修复类写标题的修复数不到。`,
    '',
  ];
  if (skipped.length) lines.push(`没有 main、没算进来的：${skipped.join('、')}。`, '');
  for (const c of reverts.slice(0, 10)) lines.push(`- ${c.project} 回滚 \`${c.hash.slice(0, 7)}\`「${c.subject.slice(0, 60)}」`);
  for (const x of regressions.slice(0, 10)) lines.push(`- ${x.project} 修复 \`${x.fix.hash.slice(0, 7)}\`「${x.fix.subject.slice(0, 50)}」改的是 ${x.culprits.slice(0, 3).map(c => `\`${c.hash.slice(0, 7)}\`「${c.subject.slice(0, 40)}」`).join('、')}${x.culprits.length > 3 ? ` 等 ${x.culprits.length} 次改动` : ''}重写过的旧代码`);
  if (broken > 20) lines.push(`- 另有 ${broken - 20} 次没列出`);
  lines.push('', summarizeGuard(dir, now, days), '', '怎么用这个数：是探索性的代理指标（正常回滚、多次修同一处会高估，修复没写清、超过 30 天才修会低估），只看趋势；先攒够几周实际数据，再拿它当提案材料（照「提案 7 天收口」定），不据它直接调整授权。');
  return lines;
}

const defaultWorkRoot = () => process.env.AGENT_KIT_WORK_ROOT || path.join(os.homedir(), 'Documents', 'ChatGPT', '个人', 'work');

// 全局 LESSONS 里每条坑的标题、层级、状态
function globalLessons(text = fs.readFileSync(LESSONS_FILE, 'utf8')) {
  const lessons = parseLessons(text);
  return {
    titles: Object.fromEntries(lessons.map(e => [e.id, e.title])),
    levels: Object.fromEntries(lessons.filter(e => e.level).map(e => [e.id, e.level])),
    statuses: Object.fromEntries(lessons.map(e => [e.id, e.status])),
    merged: Object.fromEntries(lessons.filter(e => e.mergedInto).map(e => [e.id, e.mergedInto])),
  };
}

// --json：第 3、4 节的机器可读版（#80），字段改了要把 schema 加一，消费方（digital-twin proposal_digest.py）按 schema 认。
//   recurrences：按坑汇总的再犯，升级首选（〔文字〕〔提醒〕层又再犯）在前，其余按再犯条目数；
//   promotions：项目 LESSONS 里等批的条目，proposed 为 true 的是升级行明确写了「提议提升」的（Markdown 里的〔提议〕）。
//   cleanup：建议删除或合并的（#209），每项 { kind, target, why, undo }。这是新加的字段，原有字段没动，所以 schema 没加一：
//   消费方按 schema 等于 1 认，加一会让它整段不认；它要用 cleanup 时两边再一起改。
// 只读：不跑自检、不写文件。
// 审查闸（#326）：近 7 天派了多少轮、拦了多少次、写「新范围」放行多少次。后者是留的口子，用得多就要去看是不是在绕
export function summarizeReviewGate(dir, now, days = 7) {
  const rows = readGateLog(dir, now).filter(e => now - Date.parse(e.t) < days * 864e5);
  if (!rows.length) return ['没有记录。'];
  const n = f => rows.filter(f).length;
  const rounds = new Set(rows.filter(e => e.ev === 'send').map(e => `${e.chain}|${e.n}`));
  const longest = Math.max(0, ...rows.filter(e => e.ev === 'send').map(e => e.n));
  return [
    `- ${new Set(rows.map(e => e.chain)).size} 条审查链，派了 ${rounds.size} 轮，最长的一条到第 ${longest} 轮。`,
    `- 拦下 ${n(e => e.ev === 'deny' && e.why === 'cleared')} 次清零之后的复审，${n(e => e.ev === 'deny' && e.why === 'minor')} 次拿 P2/P3 当新范围，${n(e => e.ev === 'deny' && e.why === 'vague')} 次「新范围」没写明不只是小意见，${n(e => e.ev === 'deny' && e.why === 'limit')} 次到上限；打回 ${n(e => e.ev === 'format')} 次没写全的结论，${n(e => e.ev === 'unread')} 次打回后仍读不出。`,
    `- 写「新范围」重新开审 ${n(e => e.ev === 'send' && e.scope)} 次，其中 ${n(e => e.ev === 'verdict' && e.needless)} 次审查方一看只有小意见的补改，没往下审。`,
  ];
}

export function buildJson({ now = Date.now(), workRoot = defaultWorkRoot(), lessonsText, home = os.homedir(), dir = stateDir() } = {}) {
  const { titles, levels, statuses, merged } = globalLessons(lessonsText);
  const files = projectFiles(workRoot);
  const recurrences = recurrenceRows(files, merged)
    .map(([id, v]) => ({ id, title: titles[id] || '', level: levels[id] || null, status: statuses[id] || null, prime: isPrime(levels[id], statuses[id]), count: v.n, projects: [...v.projects] }))
    .sort((a, b) => b.prime - a.prime || b.count - a.count);
  const byFile = promotionsByFile(files);
  return {
    schema: 1,
    day: new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    scanned: { projects: new Set(files.map(f => f.project)).size, files: files.length },
    recurrences,
    promotions: byFile.flatMap(f => f.pending.map(e => ({ project: f.project, file: f.name, ...e }))),
    noUpgradeLine: byFile.reduce((n, f) => n + f.noLine.length, 0),
    cleanup: cleanupItems(measure({ now, home, dir, workRoot })),
  };
}

const defaultSessionsRoot = () => process.env.AGENT_KIT_SESSIONS_ROOT || path.join(os.homedir(), '.claude', 'projects');

export function build({ now = Date.now(), dir = stateDir(), workRoot = defaultWorkRoot(), home = os.homedir(), sessionsRoot = defaultSessionsRoot() } = {}) {
  const day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const lines = [`# 每周整理输入（${day}）`, '', '自动汇总，只是材料，不是结论。新坑、升级都按 LESSONS 只出提案。', ''];

  lines.push('## 1. agent-kit 自检', '', '```', ...formatReport(runDoctor({ dir }), new Date(now).toISOString()), '```', '');

  const { titles, levels, statuses, merged } = globalLessons();
  lines.push('## 2. 近 7 天全局坑提醒', '', ...summarizeHits(now, titles, dir), '');

  const files = projectFiles(workRoot);
  lines.push('## 3. 再犯', '', ...summarizeRecurrence(files, titles, levels, statuses, merged), '');

  lines.push('## 4. 等批的提升', '', ...summarizePromotions(files), '');

  lines.push('## 5. 会话复盘', '', '用 my-skills 的 session-retro（my-skills#28）：纯本地、只出提案。把它的提案和上面第 2 部分对照着看：被 hook 提醒过、复盘里又出了事的坑，是升级的首选。', '');

  lines.push('## 6. 同一处修到第三次', '', ...summarizeHotspots(workRoot, now), '');

  lines.push('## 7. 建议删除或合并', '', ...formatCleanup(measure({ now, home, dir, workRoot })), '');
  lines.push('## 8. 改坏已有功能', '', ...summarizeBreakage(workRoot, now, { dir }), '');
  const win = windowOf({ days: 7, now });
  const scan = collectWaits({ root: sessionsRoot, win });
  const waits = formatWaits(summarizeWaits(scan.events, win, now, scan)).split('\n').slice(2);
  lines.push('## 9. 卡在常浩那里', '', ...waits, '', '先抽查是否真的需要本人，区分本人验收、越权风险、无谓追问。只看短回复或关键词无法判断。结果不得用来自动批准。', '');
  lines.push('## 10. 审查闸', '', ...summarizeReviewGate(dir, now), '');
  return { day, text: `${lines.join('\n')}\n` };
}

export const USAGE = `用法：node tools/weekly-review.mjs [--stdout | --json | --help]
  不带参数  生成本周汇总，写到状态目录的 weekly/<日期>.md，打印文件路径
  --stdout  只打印汇总，不写文件
  --json    打印结构化数据，不写文件
  --help    只打印这段用法，不生成任何东西`;

// 不认识的参数直接报错退出，不当成没传（复盘 B1：2026-11-26 传 --help 被忽略，整套跑了一遍并写了文件）
export function parseCli(argv) {
  const known = new Set(['--stdout', '--json', '--help', '-h']);
  const unknown = argv.filter(a => !known.has(a));
  if (unknown.length) return { error: `不认识的参数：${unknown.join(' ')}` };
  if (argv.includes('--stdout') && argv.includes('--json')) return { error: '--stdout 和 --json 只能选一个' };
  return { help: argv.includes('--help') || argv.includes('-h'), json: argv.includes('--json'), stdout: argv.includes('--stdout') };
}

if (isEntry(import.meta.url)) {
  const cli = parseCli(process.argv.slice(2));
  if (cli.error) {
    console.error(`${cli.error}\n${USAGE}`);
    process.exitCode = 2;
  } else if (cli.help) console.log(USAGE);
  else try {
    // --json 不用 process.exit 收尾：macOS 上写管道是异步的，提前退出会截断输出
    if (cli.json) process.stdout.write(`${JSON.stringify(buildJson(), null, 2)}\n`);
    else {
      const dir = stateDir();
      const { day, text } = build({ dir });
      if (cli.stdout) process.stdout.write(text);
      else {
        const out = path.join(dir, 'weekly');
        fs.mkdirSync(out, { recursive: true });
        const file = path.join(out, `${day}.md`);
        fs.writeFileSync(file, text);
        console.log(file);
      }
    }
  } catch (err) {
    console.error(`每周汇总中断：${err.message}`);
    process.exitCode = 1;
  }
}
