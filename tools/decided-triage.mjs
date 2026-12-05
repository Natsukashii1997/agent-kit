#!/usr/bin/env node
// 已定内容分拣（#211）：读各项目 docs/DECIDED.md 的登记表，给每行算出「当前有效档位」，并列一张「建议降为默认值」的名单。
// 只读，不改任何登记表；名单只是建议，常浩批了、登记表里那一行写上「档位：默认值」才生效。
//
// 规则（docs/授权分级.md 第 4 节）：
//   当前有效档位 = 备注栏开头写了「档位：锁定」或「档位：默认值」的照它（别处出现的不算；备注里还有说法不同或认不出的档位声明的按锁定）；没写的（历史登记都没写）一律锁定。
//   建议降级     = 没写档位、没有基线截图、也没有「🔒」的行：多半是行为、流程、技术做法，建议降为默认值。有截图的是界面定稿，不建议降。
//   要看一眼     = 建议降级的行里提到目标用户、定位、收费、对外、业务流程这类字眼的，降之前请常浩单独看。
//
//   node tools/decided-triage.mjs            每个项目一行汇总，后面列要看一眼的行
//   node tools/decided-triage.mjs --rows     另外逐行列出档位和建议
//   node tools/decided-triage.mjs --json     机器可读
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry } from '../hooks/lib/common.mjs';

const NO_SHOT = /^(?:无|没有|—|-|n\/a)?$|^无截图|^无（|^无\(/i;
const CANDIDATE = /目标用户|定位|收费|定价|对外|业务流程|核心流程|产品方向/;

// 正式登记的档位：只认备注栏开头的「档位：锁定」或「档位：默认值」；别处出现的（定了什么里讨论档位格式、备注中间提到）不算。
// 备注里每一处「档位：」都要认得、而且说法一样才生效：有第二处说法不同、或值认不出（档位：待定）的，按锁定，而且不列为建议降级
const DECL = /档位\s*[：:]\s*([^\s，,。．.；;、（(）)]*)/g;
function explicitTier(note) {
  if (!/^档位\s*[：:]/.test(note)) return undefined;
  const values = [...note.matchAll(DECL)].map(m => m[1]);
  const first = values[0];
  // 写了档位、但值认不出（档位：待定）：算明确写了锁定，不当成没写，也就不进建议降级名单
  if (first !== '锁定' && first !== '默认值') return '锁定';
  return values.every(v => v === first) ? first : '锁定';
}

// 一份登记表 → 行：{ date, what, shot, note, tier, suggest, candidate }。tier 是当前有效档位，suggest 是不是建议降为默认值（只是建议）。
// 按表头找「基线截图」「备注」在第几列，找不到截图列的整表按没有截图算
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
    const explicit = explicitTier(note);
    const tier = explicit || '锁定';
    const suggest = !explicit && NO_SHOT.test(shot) && !line.includes('🔒');
    rows.push({ date: cells[0].slice(0, 10), what, shot, note, tier, suggest, candidate: suggest && CANDIDATE.test(what) });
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
  const suggested = p => p.rows.filter(r => r.suggest).length;
  const total = f => projects.reduce((n, p) => n + f(p), 0);
  const locked = total(p => count(p, '锁定'));
  const def = total(p => count(p, '默认值'));
  const lines = [
    `已定内容分拣：${projects.length} 个项目，共 ${locked + def} 行。当前有效：锁定 ${locked} 行，默认值 ${def} 行（没写档位的一律锁定）。`,
    `建议降为默认值：${total(suggested)} 行。只是建议，常浩批了、登记表里写上「档位：默认值」才生效，没批的保持锁定。`,
    '',
    '| 项目 | 锁定 | 默认值 | 建议降级 |',
    '|---|---|---|---|',
    ...projects.map(p => `| ${p.project} | ${count(p, '锁定')} | ${count(p, '默认值')} | ${suggested(p)} |`),
  ];
  const cands = projects.flatMap(p => p.rows.filter(r => r.candidate).map(r => `- ${p.project}｜${r.date}｜${r.what.slice(0, 80)}`));
  lines.push('', `建议降级里要常浩单独看一眼的（提到收费、定位、对外这类字眼）：${cands.length} 行`, ...cands);
  if (rows) for (const p of projects) lines.push('', `## ${p.project}`, ...p.rows.map(r => `- 〔${r.tier}${r.suggest ? '，建议降为默认值' : ''}〕${r.date} ${r.what.slice(0, 80)}`));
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
