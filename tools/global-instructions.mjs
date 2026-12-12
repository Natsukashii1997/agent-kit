#!/usr/bin/env node
// 全局指令进 git（#13）：~/.claude/CLAUDE.md 和 ~/.codex/AGENTS.md 由「仓库版 + 本机个人段」拼成。
//   仓库版：global/claude/CLAUDE.md、global/codex/AGENTS.md，改动走 PR。
//   个人段：状态目录 personal/claude.md、personal/codex.md，不进仓库（《工程流程》第 7 节）。
//     仓库版里写占位 <!-- personal:名字 -->，个人段文件里用
//       <!-- personal:名字 -->
//       正文（可多行）
//       <!-- /personal:名字 -->
//     包起来；拼装时把占位换成正文。占位找不到对应正文就报错，不装半截。
//   node tools/global-instructions.mjs                 只预览会不会变、哪几行变
//   node tools/global-instructions.mjs --apply         写入（先备份到状态目录 backups/<时间>/）
//   --only claude | --only codex                       只处理一边
//   --allow-any-branch                                 允许不在 main 上装（只给测试和有意为之时用）
// 共用部分（瘦身 H 节）：两份都有的规则只写一份，放 global/shared/<名字>.md，按 Claude 那份的说法写（「我」指常浩）。
//   仓库版里写占位 <!-- shared:名字 -->，拼装时换成正文；拼 Codex 那份时按 global/shared/replace.json 的顺序替换
//   （keep 里的片段不换；先换 Claude 专有的节号和说法，最后「我」→「常浩」）。占位找不到文件、替换表缺或不合法，都报错，不装半截。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry, stateDir } from '../hooks/lib/common.mjs';
import { branchProblem } from './install.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARK = /<!-- personal:([\w-]+) -->/g;
const SHARED = /<!-- shared:([\w-]+) -->/g;
export const SHARED_DIR = path.join(KIT, 'global', 'shared');

// 全局规则篇幅上限（常浩 2026-12-05 定，docs/DECIDED.md）：两份共用一个数，量的是工具实际读到的那份（拼装后、含本机个人段）。
// 登记的是公式，每个工具用自己的可读范围和分词换算（两家分词不同，不能混用）：
//   上限 = min(5% × Codex 最小常用可读范围 × Codex 字节/token, 5% × Claude 最小常用可读范围 × Claude 字节/token, Codex 默认 project_doc_max_bytes)，往下取整到千字节。
// 2026-12-05 实测：Codex 258,400 × 5% × 3.549 ≈ 45,853；Claude 1,000,000（近 30 天主会话和子会话用到的模型都是 100 万）× 5% × 2.44 = 122,000；Codex 0.166.0 默认 32,768。
// 起决定作用的是 Codex 默认预算，取整得 32,000。5% 是 Claude Code 判定指令文件过大的系数。
// 2026-12-12 收紧（agent-kit#272，常浩批「上限收到删后实际大小加一成」）：盲法消融里全量规则没比删掉通用做法的那档做得更好，
//   删掉后两份装机版是 Claude 18,772、Codex 27,515 字节；目标取较大的那份往上取整到百字节，27,600，上沿 30,300。
//   上面的公式算出的是能放多少，不是该放多少；以后只在这个数以下找地方，公式变小时取两者中小的。
// 每 90 天按 docs/机器执行层.md「全局规则篇幅上限」重算一次：算出来变小直接收紧，变大交常浩批。
// calibrated 按 UTC 日期算天数（Date.parse('YYYY-MM-DD') 是 UTC 零点）。
// 目标加容许范围（常浩 2026-12-08：「规则的字数上限改成一个范围，可以稍微多或者少，而不是严格的字数，不要因为这个界限导致影响正常使用」）：
//   target 是按上面公式算出的目标，bytes 是容许范围上沿 = target × (1 + TOLERANCE)，往下取整到百字节。
//   超过 target、没超 bytes：只提示，照常合并、装机；超过 bytes：仓库版不让合并（tests/anti-bloat.test.mjs），要加先减。
export const GLOBAL_RULES_TOLERANCE = 0.1;
const GLOBAL_RULES_TARGET = 27_600;
export const GLOBAL_RULES_LIMIT = { target: GLOBAL_RULES_TARGET, bytes: Math.floor(GLOBAL_RULES_TARGET * (1 + GLOBAL_RULES_TOLERANCE) / 100) * 100, calibrated: '2026-12-12', everyDays: 90 };

// 装机预览里篇幅那一行：没超目标不打；超目标没超上沿打 ℹ（不用处理）；超上沿打 ⚠（照常可装）
export function sizeNote(tool, size, limit = GLOBAL_RULES_LIMIT) {
  const n = x => x.toLocaleString('en-US');
  if (size > limit.bytes) return `⚠ ${tool}：装上后 ${n(size)} 字节，超过篇幅上限 ${n(limit.bytes)}（目标 ${n(limit.target)}，容许到 ${n(limit.bytes)}；照常可装，要减回范围内，见 docs/机器执行层.md「全局规则篇幅上限」）`;
  if (size > limit.target) return `ℹ ${tool}：装上后 ${n(size)} 字节，比目标 ${n(limit.target)} 多 ${n(size - limit.target)}，在容许范围（到 ${n(limit.bytes)}）内，不用处理`;
  return '';
}

export function targets(home = os.homedir(), env = process.env) {
  return {
    claude: { base: path.join(KIT, 'global', 'claude', 'CLAUDE.md'), personal: 'claude.md', dest: path.join(home, '.claude', 'CLAUDE.md') },
    codex: { base: path.join(KIT, 'global', 'codex', 'AGENTS.md'), personal: 'codex.md', dest: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'AGENTS.md') },
  };
}

export function parsePersonal(text) {
  const blocks = {};
  const re = /<!-- personal:([\w-]+) -->\n([\s\S]*?)\n<!-- \/personal:\1 -->/g;
  for (const m of String(text || '').matchAll(re)) blocks[m[1]] = m[2];
  return blocks;
}

// 返回 { text, missing[] }；missing 非空时 text 不可用
export function compose(base, personalText) {
  const blocks = parsePersonal(personalText);
  const missing = [];
  const text = base.replace(MARK, (all, name) => {
    if (!(name in blocks)) {
      missing.push(name);
      return all;
    }
    return blocks[name];
  });
  return { text, missing: [...new Set(missing)] };
}

// 读 Codex 的替换表。缺文件、不是合法 JSON、codex 表为空、有不合法的项，都返回 error，拼装不能用（不静默降级）
export function loadReplace(dir = SHARED_DIR) {
  const file = path.join(dir, 'replace.json');
  const text = readText(file);
  if (text === null) return { error: `${file} 不存在` };
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { error: `${file} 不是合法 JSON：${err.message}` };
  }
  const isText = v => typeof v === 'string' && v.length > 0;
  if (!Array.isArray(data?.codex) || !data.codex.length) return { error: `${file} 缺 codex 替换表，或替换表是空的` };
  const bad = data.codex.findIndex(p => !Array.isArray(p) || p.length !== 2 || !isText(p[0]) || typeof p[1] !== 'string');
  if (bad >= 0) return { error: `${file} 的 codex 第 ${bad + 1} 项不合法：要写成 ["原文", "替换成"]，原文不能为空` };
  // keep 保护 AI 自己说的「我」，不是可选项：缺了、空了都不装（#181 审查 P2-05）
  const keep = data.keep;
  if (!Array.isArray(keep) || !keep.length || !keep.every(isText)) return { error: `${file} 的 keep 缺了、是空的，或有不是非空字符串的项` };
  return { pairs: data.codex, keep };
}

// 按替换表顺序替换，但 keep 里的片段原样保留（这些片段里的「我」是 AI 自己）。
// 正文切成「keep 片段」和「普通段」，只替换普通段再按原顺序拼回；不用占位记号，替换表写什么都改不坏 keep（#181 审查 P3-01）
export function replaceOutsideKeep(body, pairs, keep) {
  const swap = seg => pairs.reduce((t, [from, to]) => t.split(from).join(to), seg);
  const out = [];
  let i = 0;
  for (;;) {
    // 从 i 起最早出现的 keep 片段；同一位置取最长的
    let at = -1;
    let hit = '';
    for (const k of keep) {
      const j = body.indexOf(k, i);
      if (j >= 0 && (at < 0 || j < at || (j === at && k.length > hit.length))) [at, hit] = [j, k];
    }
    if (at < 0) break;
    out.push(swap(body.slice(i, at)), hit);
    i = at + hit.length;
  }
  out.push(swap(body.slice(i)));
  return out.join('');
}

// 共用部分展开；返回 { text, missing[], error }，missing 非空或有 error 时 text 不可用
export function expandShared(base, tool, dir = SHARED_DIR) {
  const missing = [];
  let rules = { pairs: [], keep: [] };
  if (tool === 'codex' && base.includes('<!-- shared:')) {
    rules = loadReplace(dir);
    if (rules.error) return { text: base, missing, error: rules.error };
  }
  const text = base.replace(SHARED, (all, name) => {
    let body = readText(path.join(dir, `${name}.md`));
    if (body === null) {
      missing.push(name);
      return all;
    }
    return replaceOutsideKeep(body.replace(/\n+$/, ''), rules.pairs, rules.keep);
  });
  // 占位写坏了（比如少了空格）正则认不出，会原样留在装好的文件里：展开后还剩「<!-- shared:」就报错（#181 审查 P2-06）
  if (!missing.length && text.includes('<!-- shared:')) {
    const line = text.split('\n').findIndex(l => l.includes('<!-- shared:')) + 1;
    return { text, missing: [], error: `第 ${line} 行有认不出的共用部分占位（要写成 <!-- shared:名字 -->）` };
  }
  return { text, missing: [...new Set(missing)], error: null };
}

// 第一处不同的行，给预览和体检用
export function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  const i = la.findIndex((l, k) => l !== lb[k]);
  const at = i < 0 ? Math.min(la.length, lb.length) : i;
  if (i < 0 && la.length === lb.length) return null;
  return { line: at + 1, installed: lb[at] ?? '（没有这一行）', composed: la[at] ?? '（没有这一行）' };
}

const readText = file => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

// 每一边的状态：{ tool, dest, status: same|changed|missing-personal|no-base, composed, diff, missing }
export function inspect({ home = os.homedir(), env = process.env, dir = stateDir(env, process.platform, home), only = null, sharedDir = SHARED_DIR } = {}) {
  return Object.entries(targets(home, env))
    .filter(([tool]) => !only || only === tool)
    .map(([tool, t]) => {
      const base = readText(t.base);
      if (base === null) return { tool, dest: t.dest, status: 'no-base' };
      const shared = expandShared(base, tool, sharedDir);
      if (shared.error) return { tool, dest: t.dest, status: 'bad-shared', error: shared.error };
      if (shared.missing.length) return { tool, dest: t.dest, status: 'missing-shared', missing: shared.missing };
      const { text, missing } = compose(shared.text, readText(path.join(dir, 'personal', t.personal)));
      if (missing.length) return { tool, dest: t.dest, status: 'missing-personal', missing, personal: path.join(dir, 'personal', t.personal) };
      const installed = readText(t.dest);
      const diff = installed === null ? { line: 1, installed: '（文件不存在）', composed: text.split('\n')[0] } : firstDiff(text, installed);
      return { tool, dest: t.dest, status: diff ? 'changed' : 'same', composed: text, diff };
    });
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function main(argv = process.argv.slice(2), home = os.homedir(), env = process.env, sharedDir = SHARED_DIR) {
  const apply = argv.includes('--apply');
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;
  const dir = stateDir(env, process.platform, home);
  const why = branchProblem();
  const out = [];
  if (why && !argv.includes('--allow-any-branch')) {
    if (apply) {
      console.error(`不能从这里安装：${why}\n请在 agent-kit 主目录、main 分支、拉到最新后再装。什么都没改。`);
      return 1;
    }
    out.push(`⚠ 不在可安装的状态：${why}（预览照常显示，--apply 会被拒绝）`);
  }
  const rows = inspect({ home, env, dir, only, sharedDir });
  let bad = false;
  const writes = [];
  for (const r of rows) {
    if (r.status === 'no-base') {
      out.push(`✗ ${r.tool}：仓库里没有仓库版文件`);
      bad = true;
    } else if (r.status === 'bad-shared') {
      out.push(`✗ ${r.tool}：共用部分有问题：${r.error}`);
      bad = true;
    } else if (r.status === 'missing-shared') {
      out.push(`✗ ${r.tool}：共用部分缺 ${r.missing.join('、')}（应在 ${SHARED_DIR}）`);
      bad = true;
    } else if (r.status === 'missing-personal') {
      out.push(`✗ ${r.tool}：个人段缺 ${r.missing.join('、')}（应在 ${r.personal}）`);
      bad = true;
    } else if (r.status === 'same') out.push(`✓ ${r.tool}：${r.dest} 已和「仓库版 + 个人段」一致`);
    else {
      out.push(`→ ${r.tool}：${r.dest} 会变，第 ${r.diff.line} 行起不同`, `    现在：${r.diff.installed}`, `    装后：${r.diff.composed}`);
      writes.push(r);
    }
    const size = r.composed === undefined ? 0 : Buffer.byteLength(r.composed);
    const note = sizeNote(r.tool, size);
    if (note) out.push(note);
  }
  if (bad) {
    console.error(`${out.join('\n')}\n有问题，什么都没改。`);
    return 1;
  }
  if (!apply || !writes.length) {
    console.log(`${out.join('\n')}${writes.length ? '\n\n以上只是预览，没有改任何文件。确认后加 --apply 再跑一次。' : ''}`);
    return 0;
  }
  const backups = path.join(dir, 'backups', stamp());
  for (const r of writes) {
    if (fs.existsSync(r.dest)) {
      fs.mkdirSync(backups, { recursive: true });
      const bak = path.join(backups, r.dest.replace(home, '~').replace(/[/\\]/g, '__'));
      // 软链接按内容备份，写入时换成普通文件
      fs.writeFileSync(bak, fs.readFileSync(r.dest));
      out.push(`  已备份 ${r.dest} → ${bak}`);
      fs.rmSync(r.dest);
    }
    fs.mkdirSync(path.dirname(r.dest), { recursive: true });
    fs.writeFileSync(r.dest, r.composed);
  }
  console.log(`${out.join('\n')}\n\n已写入 ${writes.length} 个文件。新开的 Claude Code / Codex 会话才读到新版本；然后跑 node tools/doctor.mjs 核对。`);
  return 0;
}

if (isEntry(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`安装全局指令中断：${err.message}`);
    process.exitCode = 1;
  }
}
