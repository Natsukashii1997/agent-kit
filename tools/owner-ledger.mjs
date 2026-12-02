#!/usr/bin/env node
// 「代你定了什么」的账本（#211）：收尾钩子 wrapup-guard 把会话答复里的「代你定：…｜因为：…｜撤回：…」行
// 追加进状态目录的 owner-ledger.jsonl，这里只读它。完整账本给机器审计；给常浩看的只有摘要：
// 每个项目几项，加上碰到界面、体验、已定内容、规则、权限、数据这类字眼的「需要关注」项。
// 另管全局暂停开关（紧急收权）：状态目录里的 autonomy.paused。开着时 wrapup-guard 不再拦请示，
// 全局规则要求会话在自主执行前先看这个开关（docs/授权分级.md）。合并执行器另有自己的策略开关。
//
//   node tools/owner-ledger.mjs                摘要：近 1 天
//   node tools/owner-ledger.mjs --days 7       摘要：近 7 天
//   node tools/owner-ledger.mjs --sample 10    近 7 天随机抽 10 行，供另一家 AI 抽样审计
//   node tools/owner-ledger.mjs pause <原因>   暂停所有会话的自主执行
//   node tools/owner-ledger.mjs resume         恢复
//   node tools/owner-ledger.mjs status         看开关
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, parseJson, stateDir } from '../hooks/lib/common.mjs';
import { LEDGER_FILE, PAUSE_FILE } from '../hooks/wrapup-guard.mjs';

const WATCH = /界面|样式|视觉|体验|交互|文案|已定|默认值|登记表|规则|授权|权限|数据|对外|发布|上线/;

export function readLedger(dir, { now = Date.now(), days = 1 } = {}) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8');
  } catch {}
  const since = now - days * 864e5;
  return text.split('\n').map(parseJson).filter(r => r?.what && Date.parse(r.ts) >= since && Date.parse(r.ts) <= now);
}

// 项目名：工作目录里 worktree 之前的那一段
export const projectOf = cwd => path.basename(String(cwd || '').split('/.claude/worktrees/')[0]) || '未知';

export function digest(rows, days = 1) {
  if (!rows.length) return [`近 ${days} 天账本里没有代你定的事（或收尾钩子还没装）。`];
  const by = {};
  for (const r of rows) (by[projectOf(r.cwd)] ||= []).push(r);
  const watch = rows.filter(r => WATCH.test(`${r.what}${r.effect || ''}`));
  return [
    `近 ${days} 天代你定了 ${rows.length} 项，涉及 ${Object.keys(by).length} 个项目：${Object.entries(by).sort((a, b) => b[1].length - a[1].length).map(([p, l]) => `${p} ${l.length}`).join('，')}。`,
    `需要关注 ${watch.length} 项（碰到界面、体验、已定内容、规则、权限、数据或发布）：`,
    ...watch.map(r => `- ${projectOf(r.cwd)}｜${r.what}｜因为：${r.why}｜撤回：${r.undo}`),
    '其余是普通技术决定，完整账本在状态目录 owner-ledger.jsonl。',
  ];
}

export function sample(rows, n, random = Math.random) {
  const pool = [...rows];
  const out = [];
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return out;
}

export function pauseState(dir) {
  try {
    return { paused: true, note: fs.readFileSync(path.join(dir, PAUSE_FILE), 'utf8').trim() };
  } catch {
    return { paused: false, note: '' };
  }
}

if (isEntry(import.meta.url)) {
  const dir = stateDir();
  const [cmd, ...rest] = process.argv.slice(2);
  const num = (flag, fallback) => {
    const i = process.argv.indexOf(flag);
    if (i < 0) return fallback;
    const n = Number(process.argv[i + 1]);
    if (!Number.isInteger(n) || n <= 0) {
      console.error(`${flag} 要正整数`);
      process.exit(2);
    }
    return n;
  };
  if (cmd === 'pause') {
    if (!rest.join(' ').trim()) {
      console.error('写上暂停的原因：node tools/owner-ledger.mjs pause <原因>');
      process.exit(2);
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, PAUSE_FILE), `${new Date().toISOString()} ${rest.join(' ')}\n`);
    console.log('已暂停自主执行：会话收尾不再拦请示。合并执行器要一起停，另跑 /usr/bin/python3 ~/.hermes/scripts/merge_policy.py（见《工程流程》第 5 节）。');
  } else if (cmd === 'resume') {
    fs.rmSync(path.join(dir, PAUSE_FILE), { force: true });
    console.log('已恢复自主执行。');
  } else if (cmd === 'status') {
    const s = pauseState(dir);
    console.log(s.paused ? `暂停中：${s.note}` : '没有暂停。');
  } else if (cmd && !cmd.startsWith('--')) {
    console.error(`不认识的命令：${cmd}\n用法：node tools/owner-ledger.mjs [--days N] [--sample N] | pause <原因> | resume | status`);
    process.exit(2);
  } else if (process.argv.includes('--sample')) {
    for (const r of sample(readLedger(dir, { days: num('--days', 7) }), num('--sample', 10))) console.log(JSON.stringify(r));
  } else {
    const days = num('--days', 1);
    console.log(digest(readLedger(dir, { days }), days).join('\n'));
  }
}
