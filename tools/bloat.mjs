#!/usr/bin/env node
// 防臃肿的盘点（#209，常浩 2026-12-02「彻底解决只加不减」）：量出规则、坑、技能、记忆现在各有多大，
// 再列出建议删除或合并的。只读、只出清单，不删任何东西；每周汇总（tools/weekly-review.mjs）的「建议删除或合并」一节用的就是这里。
//   node tools/bloat.mjs          打印现状和清单（Markdown）
//   node tools/bloat.mjs --json   打印结构化数据
// 拦截不在这里：规则文件超预算、新规则没写靠什么强制，由 git-hooks/check-rules.mjs 的 budget、admission 两条在推送前和 CI 拦。
// 这里管的是拦不了的那一半：已经在那儿、没人再看的东西，靠每周列出来删。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { admissionLines, globRe } from '../git-hooks/check-rules.mjs';
import { DEFAULTS, readConfig } from '../git-hooks/config.mjs';
import { isEntry, stateDir } from '../hooks/lib/common.mjs';
import { GLOBAL_RULES_LIMIT, compose, expandShared } from './global-instructions.mjs';
import { parseLessons } from '../hooks/lessons-remind.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 864e5;

// 不进推送前检查、只在清单里提的大小线：CURRENT.md 和项目 LESSONS 每个会话都要写，拦推送会卡住交接，所以只提醒归档
export const SOFT_LIMITS = { 'CURRENT.md': 100_000, 'docs/LESSONS.md': 50_000 };
// 记忆索引：Claude Code 只读 MEMORY.md 的前 200 行，留一半余量
export const MEMORY_LIMIT = { lines: 100, bytes: 10_000 };
export const SKILL_IDLE_DAYS = 30;
export const LESSON_IDLE_DAYS = 30;
export const MEMORY_IDLE_DAYS = 90;

const readText = file => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};
const bytesOf = file => {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
};
const dirsIn = root => {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_')).map(d => d.name);
  } catch {
    return [];
  }
};
const jsonl = text => String(text || '').split('\n').flatMap(line => {
  try {
    return line.trim() ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
});
// 记录从哪天开始有：不够一个观察期的，不下「没人用」的结论
const coverageDays = (rows, now) => {
  const first = Math.min(...rows.map(r => Date.parse(r.time)).filter(Number.isFinite));
  return Number.isFinite(first) ? Math.floor((now - first) / DAY) : 0;
};
// worktree 的 .git 是文件，不算单独的项目（同 weekly-review）
const isRepoCopy = dir => {
  try {
    return fs.statSync(path.join(dir, '.git')).isFile();
  } catch {
    return false;
  }
};

// 「规则 → 由谁强制」对照表里写着「只靠文字」的行数（表头含「由谁强制」，LESSONS「怎么升级」要求每个项目维护）
export function textOnlyRules(text) {
  const rows = [];
  let inTable = false;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim().startsWith('|')) {
      inTable = false;
      continue;
    }
    if (line.includes('由谁强制')) {
      inTable = true;
      continue;
    }
    if (!inTable || /^\|[\s:|-]+\|$/.test(line.trim())) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    if (/^只靠文字/.test(cells.at(-1) || '')) rows.push(cells[0]);
  }
  return rows;
}

function measureProjects(workRoot, git, now) {
  const since = new Date(now - 7 * DAY).toISOString();
  return dirsIn(workRoot).filter(name => !isRepoCopy(path.join(workRoot, name))).map(project => {
    const dir = path.join(workRoot, project);
    let budgets = DEFAULTS.checkRules.budgets;
    let ruleFiles = [];
    // 仓库自己把防臃肿的检查关了（整个规则检查关掉，或 off 里写了 budget、admission）：机器拦不住这一步，每周摆出来看
    let off = [];
    try {
      const config = readConfig(dir).checkRules;
      if (config) ({ budgets, ruleFiles } = config);
      off = config ? config.off.filter(k => k === 'budget' || k === 'admission') : ['budget', 'admission'];
    } catch { /* 设置写坏了由推送前检查报，这里按默认值量 */ }
    // 准入管的全部规则文件（AGENTS.md、CLAUDE.md 加 ruleFiles），不只是有预算的那几个（#213 审查 AK209-P2-06）
    const named = ['AGENTS.md', 'CLAUDE.md', ...ruleFiles].map(globRe);
    const listed = git(dir, ['ls-files', '-z']);
    const tracked = listed.code === 0 ? listed.stdout.split('\0').filter(Boolean) : ['AGENTS.md', 'CLAUDE.md'];
    const rules = tracked.filter(f => named.some(r => r.test(f))).flatMap(name => {
      const bytes = bytesOf(path.join(dir, name));
      return bytes === null ? [] : [{ name, bytes }];
    }).sort((a, b) => b.bytes - a.bytes);
    const names = [...new Set([...Object.keys(budgets), ...Object.keys(SOFT_LIMITS), 'LESSONS.md'])];
    const files = names.flatMap(name => {
      const bytes = bytesOf(path.join(dir, name));
      if (bytes === null) return [];
      const hard = budgets[name] ?? null;
      const limit = hard ?? SOFT_LIMITS[name] ?? (name === 'LESSONS.md' ? SOFT_LIMITS['docs/LESSONS.md'] : null);
      return [{ name, bytes, limit, hard: hard !== null, over: limit !== null && bytes > limit }];
    });
    // 和默认值不一样的预算一直列着，不只在改的那一周：默认有上限的调高了；默认没有上限的文件是仓库自己定的数，
    // 以后再调高机器分不出来，所以也摆着让人对一眼（#213 审查 AK209-P2-02）
    const raised = Object.entries(budgets).flatMap(([name, n]) => {
      const def = DEFAULTS.checkRules.budgets[name] ?? null;
      return def === null || n > def ? [{ name, limit: n, def }] : [];
    });
    const textOnly = ['AGENTS.md', 'docs/LESSONS.md'].flatMap(name => textOnlyRules(readText(path.join(dir, name))));
    // 这一周谁动过检查设置：上限调高、规则文件名单变短、检查被关，都在这个文件里。机器分不清改得对不对，每周摆出来看（#213 审查 AK209-P2-02）
    const log = git(dir, ['log', `--since=${since}`, '--format=%h %s', '--', 'scripts/hooks.json']);
    const configChanged = log.code === 0 ? log.stdout.split('\n').filter(Boolean) : [];
    return { project, files, raised, textOnly, rules, off, configChanged };
    // 只登记了 ruleFiles、没有任何带预算文件的项目也要留下（#213 审查 AK209-P2-06）
  }).filter(p => p.files.length || p.rules.length || p.off.length || p.configChanged.length);
}

// 全局 LESSONS：每条多大、什么状态；已关闭的可以归档，触发词一个观察期没响过的可能过期
function measureLessons(kit, dir, now, globalText) {
  const text = readText(path.join(kit, 'LESSONS.md')) || '';
  const entries = parseLessons(text);
  const lines = text.split('\n');
  const sized = entries.map((e, i) => ({ ...e, bytes: Buffer.byteLength(lines.slice(e.line - 1, (entries[i + 1]?.line ?? lines.length + 1) - 1).join('\n')) }));
  const hits = jsonl(readText(path.join(dir, 'lessons-hits.jsonl')));
  // 和技能记录同一个口径：最近 7 天没在记的，不下「没响过」的结论（#213 审查 AK209-P2-05）
  const coverage = hits.some(r => now - Date.parse(r.time) <= 7 * DAY) ? coverageDays(hits, now) : 0;
  const reminded = new Set(hits.filter(r => now - Date.parse(r.time) <= LESSON_IDLE_DAYS * DAY).flatMap(r => r.reminded || []));
  const brief = e => ({ id: e.id, title: e.title, bytes: e.bytes, level: e.level, status: e.status });
  const live = sized.filter(e => !['关闭', '并入'].includes(e.status));
  return {
    bytes: Buffer.byteLength(text),
    entries: entries.length,
    coverage,
    closed: sized.filter(e => e.status === '关闭').map(brief),
    silent: coverage >= LESSON_IDLE_DAYS ? live.filter(e => e.triggers?.length && !reminded.has(e.id)).map(brief) : [],
    // 机器已经在强制的坑，全局规则里还提到它的编号：可能已经是一行指针，也可能还整句写着，要人看一眼（#213 审查 AK209-P2-04）
    pointerable: live.filter(e => ['结构', '机检'].includes(e.level) && e.status === '已升级' && globalText.includes(e.id)).map(brief),
  };
}

// 自建技能（my-skills/skills）近一个观察期用了几次。只有 Claude 的调用有记录（hooks/skill-usage.mjs），Codex 的不在里面
function measureSkills(workRoot, dir, home, now) {
  const root = path.join(workRoot, 'my-skills', 'skills');
  const rows = jsonl(readText(path.join(dir, 'skill-usage.jsonl')));
  // 记录要够长，而且最近 7 天还在记：只凭最早一条算天数，钩子中途坏了也会被当成「一直没人用」（#213 审查 AK209-P2-05）
  const alive = rows.some(r => now - Date.parse(r.time) <= 7 * DAY);
  const coverage = alive ? coverageDays(rows, now) : 0;
  const own = dirsIn(root).map(name => {
    const mine = rows.filter(r => r.skill === name || String(r.skill).endsWith(`:${name}`));
    const recent = mine.filter(r => now - Date.parse(r.time) <= SKILL_IDLE_DAYS * DAY).length;
    const last = mine.map(r => r.time).sort().at(-1) || null;
    let born = now;
    try {
      born = fs.statSync(path.join(root, name)).birthtimeMs;
    } catch {}
    return { name, recent, total: mine.length, last, isNew: now - born < SKILL_IDLE_DAYS * DAY };
  });
  const count = d => dirsIn(d).length + (() => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isSymbolicLink() && !e.name.startsWith('.')).length;
    } catch {
      return 0;
    }
  })();
  return {
    own,
    coverage,
    idle: coverage >= SKILL_IDLE_DAYS ? own.filter(s => !s.recent && !s.isNew) : [],
    installed: { claude: count(path.join(home, '.claude', 'skills')), agents: count(path.join(home, '.agents', 'skills')), codex: count(path.join(home, '.codex', 'skills')) },
  };
}

// Claude Code 各项目的记忆（~/.claude/projects/<项目>/memory/）：索引多大、哪些记忆很久没动
function measureMemory(home, now) {
  const root = path.join(home, '.claude', 'projects');
  const out = { dirs: 0, files: 0, largest: null, overIndex: [], stale: [] };
  for (const project of dirsIn(root)) {
    const dir = path.join(root, project, 'memory');
    let names;
    try {
      names = fs.readdirSync(dir).filter(n => n.endsWith('.md'));
    } catch {
      continue;
    }
    out.dirs += 1;
    const index = readText(path.join(dir, 'MEMORY.md'));
    if (index !== null) {
      const row = { project, bytes: Buffer.byteLength(index), lines: index.split('\n').length };
      if (!out.largest || row.bytes > out.largest.bytes) out.largest = row;
      if (row.lines > MEMORY_LIMIT.lines || row.bytes > MEMORY_LIMIT.bytes) out.overIndex.push(row);
    }
    for (const name of names.filter(n => n !== 'MEMORY.md')) {
      out.files += 1;
      const days = Math.floor((now - fs.statSync(path.join(dir, name)).mtimeMs) / DAY);
      if (days >= MEMORY_IDLE_DAYS) out.stale.push({ project, file: name, days });
    }
  }
  return out;
}

const defaultGit = (dir, args, input) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, input });
  return { code: r.status, stdout: r.stdout || '' };
};

// 一个提交相对第一个父提交的补丁指纹（git patch-id --verbatim）：变基、拣选之后提交号变了，指纹不变；合并提交也按第一个父提交算。
// 用 --verbatim 不用 --stable：--stable 不看空白，Markdown 里缩进不同就是不同的结构（#213 审查 AK209-P3-02）。
// 没有父提交的（仓库第一个提交）用 git show 的补丁。算不出来、或补丁是空的（空提交，patch-id 正常退出但没有输出）时退回提交号：
// 宁可多列一条，不把两个提交并成一条
function patchId(git, dir, sha) {
  let diff = git(dir, ['diff', `${sha}^1`, sha]);
  if (diff.code !== 0) diff = git(dir, ['show', '--format=', '-p', sha]);
  const id = diff.code === 0 ? git(dir, ['patch-id', '--verbatim'], diff.stdout) : { code: 1, stdout: '' };
  return (id.code === 0 && id.stdout.trim().split(' ')[0]) || sha;
}

// 近 7 天提交说明里申报「强制：只靠文字」的：准入放进来的文字规则，每周摆出来看一眼
function textOnlyAdmissions(workRoot, now, git) {
  const since = new Date(now - 7 * DAY).toISOString();
  const seen = new Set();
  const out = [];
  for (const project of dirsIn(workRoot)) {
    const dir = path.join(workRoot, project);
    if (isRepoCopy(dir) || !fs.existsSync(path.join(dir, '.git'))) continue;
    const r = git(dir, ['log', '--branches', '--remotes', `--since=${since}`, '--format=%x1e%s%x1f%at%x1f%ae%x1f%H%x1f%B']);
    if (r.code !== 0) continue;
    for (const chunk of r.stdout.split('\x1e').filter(Boolean)) {
      const [subject, at = '', author = '', sha = '', message = ''] = chunk.split('\x1f');
      let patch = null;
      // 认法和准入检查用同一个函数，合并提交里写的申报也算（准入认它）。不按提交号去重：同一个提交变基后会以不同的提交号出现在几条分支上，
      // 作者、作者时间、补丁内容都不变，按「标题 + 作者 + 作者时间 + 补丁指纹 + 申报」只算一次；
      // 两个不同的提交碰巧同标题同理由、同一秒、连改动行数都一样的，只要改的内容不同就不会被并掉（#213 审查 AK209-P3-02）
      for (const reason of admissionLines(message).textOnly) {
        patch ??= patchId(git, dir, sha);
        const key = [project, subject.trim(), at, author, patch, reason].join('\x1f');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ project, subject: subject.trim(), reason });
      }
    }
  }
  return out;
}

// 仓库里拼装后的大小（不含本机个人段），和已装的是不是正好等于「仓库版 + 本机个人段」：
// 用来分清超上限是仓库规则太长、本机个人段太长，还是已装的根本不是当前这一版（没重装或被直接改过）
const repoState = (kit, rel, tool, dir, installed) => {
  const base = readText(path.join(kit, rel));
  if (base === null) return { repoBytes: null, inSync: null };
  const r = expandShared(base, tool, path.join(kit, 'global', 'shared'));
  if (r.error || r.missing.length) return { repoBytes: null, inSync: null };
  const c = compose(r.text, readText(path.join(dir, 'personal', `${tool}.md`)));
  return { repoBytes: Buffer.byteLength(r.text), inSync: installed !== null && !c.missing.length && c.text === installed };
};

const defaultWorkRoot = () => process.env.AGENT_KIT_WORK_ROOT || path.join(os.homedir(), 'Documents', 'ChatGPT', '个人', 'work');

export function measure({ now = Date.now(), home = os.homedir(), env = process.env, dir = stateDir(env, process.platform, home), workRoot = defaultWorkRoot(), kit = KIT, git = defaultGit, limit = GLOBAL_RULES_LIMIT } = {}) {
  const installed = [
    { name: 'Claude 全局规则', tool: 'claude', file: path.join(home, '.claude', 'CLAUDE.md'), repo: path.join('global', 'claude', 'CLAUDE.md') },
    { name: 'Codex 全局规则', tool: 'codex', file: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'AGENTS.md'), repo: path.join('global', 'codex', 'AGENTS.md') },
  ].map(({ repo, ...g }) => ({ ...g, bytes: bytesOf(g.file), ...repoState(kit, repo, g.tool, dir, readText(g.file)), limit: limit.bytes }));
  const globalText = installed.map(g => readText(g.file) || '').join('\n');
  return {
    day: new Date(now).toISOString().slice(0, 10),
    global: installed,
    calibration: { day: limit.calibrated, days: Math.floor((now - Date.parse(limit.calibrated)) / DAY), everyDays: limit.everyDays },
    lessons: measureLessons(kit, dir, now, globalText),
    projects: measureProjects(workRoot, git, now),
    skills: measureSkills(workRoot, dir, home, now),
    memory: measureMemory(home, now),
    admissions: textOnlyAdmissions(workRoot, now, git),
  };
}

const n = x => (x ?? 0).toLocaleString('en-US');

// 清单的每一项：{ kind, target, why, undo }。undo 写不出来的不该进清单（删除一律可撤回）
export function cleanupItems(data) {
  const items = [];
  const add = (kind, target, why, undo) => items.push({ kind, target, why, undo });
  for (const g of data.global.filter(x => x.bytes > x.limit)) {
    const repoOk = g.repoBytes !== null && g.repoBytes <= g.limit;
    const undo = !repoOk ? '删掉或合并 global/ 里过期、重复、已由机器强制的内容，走 PR 再装机；回滚那次提交就恢复'
      : !g.inSync ? '仓库版没超，但已装的不等于「仓库版 + 本机个人段」（没重装，或有人直接改了已装文件）：先跑 node tools/doctor.mjs 核对，在 main 上重装后再看还超不超；这一步不改任何文件'
        : `仓库版没超，已装的就是当前这一版，是本机个人段（状态目录 personal/${g.tool}.md）让它超了：在本机精简个人段，再跑 node tools/global-instructions.mjs --apply；改前的文件在 backups/ 里，拷回来就恢复`;
    add('全局规则超上限', `${g.name}（已装）`, `${n(g.bytes)} 字节，上限 ${n(g.limit)}，超 ${n(g.bytes - g.limit)}${g.repoBytes === null ? '' : `；其中仓库拼装版 ${n(g.repoBytes)}`}`, undo);
  }
  const c = data.calibration;
  if (c && c.days > c.everyDays) add('全局规则上限该校准了', 'tools/global-instructions.mjs 的 GLOBAL_RULES_LIMIT', `上次校准 ${c.day}，已过 ${c.days} 天（每 ${c.everyDays} 天一次）`, '按 docs/机器执行层.md「全局规则篇幅上限」量三个输入重算；数变了改常量和日期走 PR（变大要常浩批），回滚那次提交就恢复');
  for (const p of data.projects) for (const f of p.files.filter(x => x.over)) {
    add(f.hard ? '规则文件超预算' : '文件过大', `${p.project} ${f.name}`, `${n(f.bytes)} 字节，${f.hard ? '上限' : '提醒线'} ${n(f.limit)}，超 ${n(f.bytes - f.limit)}`,
      f.hard ? '删掉或合并过期、重复、已由机器强制的内容；是一次提交，回滚那次提交就恢复' : '把旧的部分挪进 docs/history/ 下的归档文件，原文件留指针；挪回来就恢复');
  }
  for (const e of data.lessons.closed) add('全局坑已关闭', `${e.id} ${e.title}`, `坑已被代码消除，条目还占 ${n(e.bytes)} 字节`, '整条挪进 docs/history/LESSONS-归档.md，编号保留；挪回来就恢复');
  for (const e of data.lessons.pointerable) add('机器已强制的坑全局规则里还提到', `${e.id} ${e.title}`, `〔${e.level}〕已升级，全局规则里出现了它的编号：看一眼是一行指针还是整句`, '还整句写着的缩成一行指针（LESSONS「升上去之后」），已经是指针的不动；回滚那次提交就恢复');
  for (const e of data.lessons.silent) add('全局坑触发词没响过', `${e.id} ${e.title}`, `近 ${LESSON_IDLE_DAYS} 天一次提醒都没有：可能过期，也可能触发词写得不对`, '先核对触发词；确认过期再归档，办法同「全局坑已关闭」');
  for (const s of data.skills.idle) add('技能 Claude 没调用过（Codex 用没用不知道）', s.name, `近 ${SKILL_IDLE_DAYS} 天 Claude 没调用过（${s.last ? `上次 ${s.last.slice(0, 10)}` : '有记录以来没用过'}）；Codex 的调用没有记录，先问一句再动`, '从 my-skills 的 links.tsv 去掉链接、目录挪进 my-skills/archive/；挪回来重新链接就恢复');
  for (const m of data.memory.overIndex) add('记忆索引超预算', `${m.project} MEMORY.md`, `${m.lines} 行、${n(m.bytes)} 字节，上限 ${MEMORY_LIMIT.lines} 行、${n(MEMORY_LIMIT.bytes)} 字节`, '合并重复的记忆、删掉过期的；删之前把文件挪进同目录的 _archive/');
  for (const m of data.memory.stale) add('记忆很久没改（待核对）', `${m.project} ${m.file}`, `${m.days} 天没改过；没改不等于没用，只是提醒核对`, '核对还成不成立；不成立的挪进同目录的 _archive/，并从 MEMORY.md 去掉那一行');
  for (const p of data.projects.filter(x => x.textOnly.length)) add('只靠文字的规则', p.project, `「规则 → 由谁强制」表里 ${p.textOnly.length} 条写着「只靠文字」：${p.textOnly.slice(0, 3).join('；')}${p.textOnly.length > 3 ? ' 等' : ''}`, '能交给机器的做成检查，做不成又没人违反过的删掉；回滚那次提交就恢复');
  for (const a of data.admissions) add('本周新收的文字规则', `${a.project}「${a.subject.slice(0, 40)}」`, a.reason, '看一眼理由站不站得住；站不住就回滚那次提交');
  for (const p of data.projects) for (const r of p.raised) add(r.def === null ? '仓库自己定的预算' : '预算被调高', `${p.project} ${r.name}`, r.def === null ? `上限 ${n(r.limit)} 字节（这个文件默认没有上限，数是仓库自己定的，每周都列）` : `上限调到 ${n(r.limit)} 字节（默认 ${n(r.def)}）`, '核对 scripts/hooks.json「说明」里有没有写常浩哪天同意的；没有就改回默认');
  for (const p of data.projects) for (const c of p.configChanged) add('本周改过检查设置', `${p.project}「${c.slice(0, 60)}」`, 'scripts/hooks.json 这周有提交：上限、规则文件名单、开关都在这个文件里', '看一眼那次提交改了什么；上限调高、名单变短、检查被关而没写常浩哪天同意的，回滚那次提交');
  for (const p of data.projects.filter(x => x.off.length)) add('防臃肿检查被关掉', p.project, `scripts/hooks.json 里关了 ${p.off.join('、')}`, '核对「说明」里有没有写常浩哪天同意的；没有就打开');
  return items;
}

// 每周汇总里的一节：按种类分组，没有的种类不出现
export function formatCleanup(data) {
  const items = cleanupItems(data);
  const lines = ['只是建议，不自动删；每条都写了怎么撤回。拦新增的归推送前检查（篇幅预算、新规则准入），这里管已经在那儿的。', ''];
  const waiting = [];
  if (data.skills.coverage < SKILL_IDLE_DAYS) waiting.push(`技能调用记录只有 ${data.skills.coverage} 天（或最近 7 天没在记），满 ${SKILL_IDLE_DAYS} 天才列没调用过的技能`);
  if (data.lessons.coverage < LESSON_IDLE_DAYS) waiting.push(`全局坑提醒记录只有 ${data.lessons.coverage} 天（或最近 7 天没在记），满 ${LESSON_IDLE_DAYS} 天才列「触发词没响过」的坑`);
  if (waiting.length) lines.push(`还不能下结论的：${waiting.join('；')}。`, '');
  if (!items.length) return [...lines, '这一周没有建议删除或合并的。'];
  const kinds = [...new Set(items.map(i => i.kind))];
  lines.push(`一共 ${items.length} 项：${kinds.map(k => `${k} ${items.filter(i => i.kind === k).length}`).join('、')}。`, '');
  for (const kind of kinds) {
    const group = items.filter(i => i.kind === kind);
    lines.push(`### ${kind}（${group.length}）`, '', ...group.map(i => `- ${i.target}：${i.why}`), '', `怎么做、怎么撤回：${group[0].undo}。`, '');
  }
  return lines;
}

// 现状：每类东西现在多大，给前后对比用
export function formatBaseline(data) {
  const lines = ['| 类别 | 现在 | 上限 |', '|---|---|---|'];
  for (const g of data.global) lines.push(`| ${g.name}（已装） | ${g.bytes === null ? '没装' : `${n(g.bytes)} 字节`} | ${n(g.limit)} |`);
  lines.push(`| 全局坑 LESSONS.md | ${n(data.lessons.bytes)} 字节，${data.lessons.entries} 条（已关闭 ${data.lessons.closed.length}） | 见 scripts/hooks.json |`);
  const by = name => data.projects.flatMap(p => p.files.filter(f => f.name === name).map(f => ({ ...f, project: p.project })));
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'CURRENT.md', 'docs/LESSONS.md']) {
    const files = by(name).sort((a, b) => b.bytes - a.bytes);
    if (!files.length) continue;
    const over = files.filter(f => f.over);
    lines.push(`| 项目 ${name} | ${files.length} 份，共 ${n(files.reduce((s, f) => s + f.bytes, 0))} 字节；最大 ${files[0].project} ${n(files[0].bytes)}；超线 ${over.length} 份 | ${n(files[0].limit)}${files[0].hard ? '' : '（只提醒）'} |`);
  }
  const rules = data.projects.flatMap(p => p.rules.map(r => ({ ...r, project: p.project }))).sort((a, b) => b.bytes - a.bytes);
  lines.push(`| 准入管的规则文件（全部） | ${rules.length} 份，共 ${n(rules.reduce((s, r) => s + r.bytes, 0))} 字节；前三：${rules.slice(0, 3).map(r => `${r.project} ${r.name} ${n(r.bytes)}`).join('、') || '无'} | 变大要申报 |`);
  lines.push(`| 自建技能 | ${data.skills.own.length} 个；已装目录 ~/.claude/skills ${data.skills.installed.claude}、~/.agents/skills ${data.skills.installed.agents}、~/.codex/skills ${data.skills.installed.codex} | 不设上限，按使用记录清 |`);
  lines.push(`| 记忆 | ${data.memory.dirs} 个项目目录、${data.memory.files} 条；最大的索引 ${data.memory.largest ? `${data.memory.largest.lines} 行、${n(data.memory.largest.bytes)} 字节` : '无'}；${MEMORY_IDLE_DAYS} 天没动 ${data.memory.stale.length} 条 | 索引 ${MEMORY_LIMIT.lines} 行、${n(MEMORY_LIMIT.bytes)} 字节（只提醒） |`);
  lines.push(`| 只靠文字的规则 | ${data.projects.reduce((s, p) => s + p.textOnly.length, 0)} 条（各项目「规则 → 由谁强制」表里） | 新增要过准入 |`);
  return lines;
}

if (isEntry(import.meta.url)) {
  const argv = process.argv.slice(2);
  const unknown = argv.filter(a => a !== '--json');
  if (unknown.length) {
    console.error(`不认识的参数：${unknown.join(' ')}\n用法：node tools/bloat.mjs [--json]`);
    process.exitCode = 2;
  } else {
    const data = measure();
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify({ ...data, cleanup: cleanupItems(data) }, null, 2)}\n`);
    else process.stdout.write(`# 防臃肿盘点（${data.day}）\n\n## 现状\n\n${formatBaseline(data).join('\n')}\n\n## 建议删除或合并\n\n${formatCleanup(data).join('\n')}\n`);
  }
}
