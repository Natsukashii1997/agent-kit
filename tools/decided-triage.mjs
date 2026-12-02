#!/usr/bin/env node
// 已定内容分拣（#211）：读各项目 docs/DECIDED.md 的登记表，按一条规则把每行分成「锁定」和「默认值」，
// 并挑出要常浩看一眼的候选。只读，不改任何登记表。
//
// 规则（docs/授权分级.md「已定内容分两档」）：
//   锁定   = 这一行有基线截图（界面定稿，由截图对比守着），或备注里写了「🔒」（常浩点名锁定）；改之前照旧先发改动确认。
//   默认值 = 其余全部（行为、流程、技术做法、按 AI 推荐定的取舍）；可以改，改完记进「代你定了什么」。
//   候选   = 默认值里提到目标用户、定位、收费、对外、业务流程这类字眼的，列出来请常浩决定要不要点名锁定。
//
//   node tools/decided-triage.mjs            每个项目一行汇总，后面列候选
//   node tools/decided-triage.mjs --rows     另外逐行列出档位
//   node tools/decided-triage.mjs --json     机器可读
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry } from '../hooks/lib/common.mjs';

const NO_SHOT = /^(?:无|没有|—|-|n\/a)?$|^无截图|^无（|^无\(/i;
const CANDIDATE = /目标用户|定位|收费|定价|对外|业务流程|核心流程|产品方向/;

// 一份登记表 → 行：{ date, what, shot, note, tier, candidate }。按表头找「基线截图」「备注」在第几列，找不到截图列的整表按没有截图算
export function parseDecided(text) {
  const rows = [];
  let cols = null;
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(c => c.trim());
    if (cells.some(c => /^定了什么/.test(c))) {
      cols = { what: cells.findIndex(c => /^定了什么/.test(c)), shot: cells.findIndex(c => /截图/.test(c)), note: cells.findIndex(c => /^备注/.test(c)) };
      continue;
    }
    if (!cols || !/^\d{4}-\d{2}-\d{2}/.test(cells[0] || '')) continue;
    const shot = cols.shot >= 0 ? cells[cols.shot] || '' : '';
    const note = cols.note >= 0 ? cells[cols.note] || '' : '';
    const what = cells[cols.what] || '';
    const tier = !NO_SHOT.test(shot) || line.includes('🔒') ? '锁定' : '默认值';
    rows.push({ date: cells[0].slice(0, 10), what, shot, note, tier, candidate: tier === '默认值' && CANDIDATE.test(what) });
  }
  return rows;
}

// 项目目录下每个带 docs/DECIDED.md 的仓库（.git 是文件的是 worktree，不重复算）
export function scan(root) {
  const out = [];
  for (const d of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    const file = path.join(dir, 'docs', 'DECIDED.md');
    try {
      if (!fs.statSync(path.join(dir, '.git')).isDirectory()) continue;
      out.push({ project: d.name, rows: parseDecided(fs.readFileSync(file, 'utf8')) });
    } catch {}
  }
  return out;
}

export function format(projects, { rows = false } = {}) {
  const count = (p, tier) => p.rows.filter(r => r.tier === tier).length;
  const total = tier => projects.reduce((n, p) => n + count(p, tier), 0);
  const lines = [
    `已定内容分拣：${projects.length} 个项目，共 ${total('锁定') + total('默认值')} 行；锁定 ${total('锁定')} 行，默认值 ${total('默认值')} 行。`,
    '',
    '| 项目 | 锁定 | 默认值 |',
    '|---|---|---|',
    ...projects.map(p => `| ${p.project} | ${count(p, '锁定')} | ${count(p, '默认值')} |`),
  ];
  const cands = projects.flatMap(p => p.rows.filter(r => r.candidate).map(r => `- ${p.project}｜${r.date}｜${r.what.slice(0, 80)}`));
  lines.push('', `要常浩看一眼的候选（现在算默认值，他点名才锁定）：${cands.length} 行`, ...cands);
  if (rows) for (const p of projects) lines.push('', `## ${p.project}`, ...p.rows.map(r => `- 〔${r.tier}〕${r.date} ${r.what.slice(0, 80)}`));
  return lines.join('\n');
}

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const unknown = args.filter(a => !['--rows', '--json'].includes(a));
  if (unknown.length) {
    console.error(`不认识的参数：${unknown.join(' ')}\n用法：node tools/decided-triage.mjs [--rows] [--json]`);
    process.exit(2);
  }
  const root = process.env.AGENT_KIT_WORK_ROOT || path.join(os.homedir(), 'Documents', 'ChatGPT', '个人', 'work');
  const projects = scan(root);
  console.log(args.includes('--json') ? JSON.stringify(projects) : format(projects, { rows: args.includes('--rows') }));
}
