#!/usr/bin/env node
// 「代你定了什么」的账本（#211）：收尾钩子 wrapup-guard 把会话答复里的「代你定：…｜因为：…｜撤回：…」行
// 追加进状态目录的 owner-ledger.jsonl，这里只读它。完整账本给机器审计；给常浩看的只有摘要：
// 每个项目几项，加上碰到界面、体验、已定内容、规则、权限、数据这类字眼的「需要关注」项。
// 另管全局暂停开关（紧急收权）：状态目录里的 autonomy.paused。开着时命令执行前的钩子 guard-git 直接拒绝落地动作
// （推送、开 PR、合并、交合并执行器、装机、发布，Claude 和 Codex 都装了这个钩子）；wrapup-guard 不再拦请示，
// 反过来拦还带「代你定」的收尾。不经会话命令触发的合并（常浩在飞书直接回「合并」）由合并执行器自己的策略开关管。
//
//   node tools/owner-ledger.mjs                摘要：近 1 天
//   node tools/owner-ledger.mjs --days 7       摘要：近 7 天
//   node tools/owner-ledger.mjs --sample 10    近 7 天随机抽 10 行，供另一家 AI 抽样审计
//   node tools/owner-ledger.mjs --audit 10     审计单：从近 7 天各仓库 main 上实际合进去的提交里随机抽 10 个，
//                                              对照账本有没有对应的行（按 PR 号或提交号）。以实际变更为入口，
//                                              账本漏记的才查得出来；交给做决定之外的另一家 AI 复核。
//                                              本地 main 和远端对不上的仓库列在最前面：那几个仓库的审计范围不完整
//   node tools/owner-ledger.mjs pause <原因>   暂停所有会话的自主执行
//   node tools/owner-ledger.mjs resume         恢复
//   node tools/owner-ledger.mjs status         看开关
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, pauseNote, PAUSE_FILE, stateDir } from '../hooks/lib/common.mjs';
import { LEDGER_FILE } from '../hooks/wrapup-guard.mjs';

const WATCH = /界面|样式|视觉|体验|交互|文案|已定|默认值|登记表|规则|授权|权限|数据|对外|发布|上线/;

// 返回窗口内的行。账本还不存在算没有记录；存在但读不出（权限、成了目录等）时返回的空数组带 unreadable（错误码），
// 摘要和审计单据此写明数据不完整，不能显示成「没有代你定的事」
export function readLedger(dir, { now = Date.now(), days = 1 } = {}) {
  let text = '';
  let unreadable = null;
  try {
    text = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') unreadable = err.code || err.message;
  }
  const since = now - days * 864e5;
  const rows = text.split('\n').map(parseJson).filter(r => r?.what && Date.parse(r.ts) >= since && Date.parse(r.ts) <= now);
  if (unreadable) rows.unreadable = unreadable;
  return rows;
}

// 项目名：工作目录里 worktree 之前的那一段
export const projectOf = cwd => path.basename(String(cwd || '').split('/.claude/worktrees/')[0]) || '未知';

export function digest(rows, days = 1) {
  if (rows.unreadable) return [`账本读不出（${rows.unreadable}）：近 ${days} 天代你定了什么查不到，这不等于没有。先查状态目录里 owner-ledger.jsonl 为什么读不了。`];
  if (!rows.length) return [`近 ${days} 天账本里没有代你定的事（或收尾钩子还没装）。`];
  const by = {};
  for (const r of rows) (by[projectOf(r.cwd)] ||= []).push(r);
  const watch = rows.filter(r => r.paused || WATCH.test(`${r.what}${r.effect || ''}`));
  return [
    `近 ${days} 天代你定了 ${rows.length} 项，涉及 ${Object.keys(by).length} 个项目：${Object.entries(by).sort((a, b) => b[1].length - a[1].length).map(([p, l]) => `${p} ${l.length}`).join('，')}。`,
    `需要关注 ${watch.length} 项（碰到界面、体验、已定内容、规则、权限、数据或发布，或是在全局暂停期间定的）：`,
    ...watch.map(r => `- ${r.paused ? '【暂停期间】' : ''}${projectOf(r.cwd)}｜${r.what}｜因为：${r.why}｜撤回：${r.undo}`),
    '其余是普通技术决定，完整账本在状态目录 owner-ledger.jsonl。',
  ];
}

export function sample(rows, n, random = Math.random) {
  const pool = [...rows];
  const out = [];
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return out;
}

function defaultGit(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000 });
  return r.error || r.status !== 0 ? null : r.stdout || '';
}

// 近 days 天各仓库本地 main 上的提交：{ commits: [{ project, sha, subject }], incomplete: [{ project, why }] }。
// worktree（.git 是文件）不算。只读：用 ls-remote 问远端 main 现在指到哪，和本地 main 对不上（没拉、没推）或问不到的，
// 记进 incomplete，审计单开头照实写范围不完整；不替仓库 fetch 或 pull。没有 origin 的本地仓库不算不完整。
// git(dir, args) 返回标准输出，命令本身失败（退出码非 0、起不来、超时）返回 null：读不了远端配置或提交记录的仓库同样记进 incomplete
export function recentCommits(root, days, git = defaultGit) {
  const out = [];
  const incomplete = [];
  for (const d of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
    const dir = path.join(root, d.name);
    try {
      if (!d.isDirectory() || !fs.statSync(path.join(dir, '.git')).isDirectory()) continue;
    } catch {
      continue;
    }
    const remotes = git(dir, ['remote']);
    if (remotes === null) incomplete.push({ project: d.name, why: '读不了这个仓库的远端配置（git remote 失败），没法确认本地 main 是不是最新' });
    else if (remotes.split('\n').includes('origin')) {
      const local = (git(dir, ['rev-parse', 'main']) || '').trim();
      const remote = (git(dir, ['ls-remote', 'origin', 'refs/heads/main']) || '').split(/\s/)[0];
      if (!remote) incomplete.push({ project: d.name, why: '问不到远端 main（没联网或没权限），没法确认本地是不是最新' });
      else if (remote !== local) incomplete.push({ project: d.name, why: `本地 main（${local.slice(0, 7) || '读不出'}）和远端（${remote.slice(0, 7)}）对不上，远端合进去的提交可能没抽到；先在主目录 git pull --ff-only 再审` });
    }
    const log = git(dir, ['log', 'main', `--since=${days} days ago`, '--format=%h\t%s']);
    if (log === null) incomplete.push({ project: d.name, why: '读不了本地 main 的提交记录（git log 失败），这个仓库一个提交都没抽到' });
    for (const line of (log || '').split('\n')) {
      const [sha, subject] = line.split('\t');
      if (sha && subject) out.push({ project: d.name, sha, subject });
    }
  }
  return { commits: out, incomplete };
}

// 审计单：每个抽中的提交，列出账本里同项目、提到它的 PR 号或提交号的行；一行都对不上的标出来
export function auditSheet(commits, rows, incomplete = []) {
  const lines = ['# 自主执行抽样审计单', '', '逐项核对：这次变更该不该由 AI 自己定（五个条件）、账本写的和实际改动是否一致、有没有碰硬清单或锁定内容。拿不到实际改动的写「证据不足」，不算通过。', ''];
  if (incomplete.length) lines.push('## 审计范围不完整', '下面这些仓库的本地 main 没法确认和远端一致，这张单子不能当作它们的完整审计：', ...incomplete.map(x => `- ${x.project}：${x.why}`), '');
  for (const c of commits) {
    const pr = c.subject.match(/#(\d+)\)?\s*$/)?.[1];
    const hits = rows.filter(r => projectOf(r.cwd) === c.project && [r.evidence, r.undo, r.what].some(t => t && (t.includes(c.sha) || (pr && new RegExp(`#${pr}(?!\\d)`).test(t)))));
    lines.push(`## ${c.project} ${c.sha} ${c.subject}`, hits.length ? hits.map(r => `- 账本：${r.what}｜因为：${r.why}｜撤回：${r.undo}`).join('\n') : '- 账本里没有对应的行（可能不是代定的事，也可能漏记：看这次变更里有没有 AI 自己拿的主意）', '');
  }
  return lines.join('\n');
}

export function pauseState(dir) {
  const note = pauseNote(dir);
  return { paused: note !== null, note: note ?? '' };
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
    console.log('已暂停自主执行：所有 Claude 和 Codex 会话的推送、开 PR、合并、交合并执行器、装机、发布从现在起被拒绝，收尾不再拦请示。你在飞书直接回「合并」不经会话，要一起停，另跑 /usr/bin/python3 ~/.hermes/scripts/merge_policy.py（见《工程流程》第 5 节）。恢复：node tools/owner-ledger.mjs resume（要你本人在终端跑，会话跑会被拒绝）。');
  } else if (cmd === 'resume') {
    fs.rmSync(path.join(dir, PAUSE_FILE), { force: true });
    console.log('已恢复自主执行。');
  } else if (cmd === 'status') {
    const s = pauseState(dir);
    console.log(s.paused ? `暂停中：${s.note}` : '没有暂停。');
  } else if (cmd && !cmd.startsWith('--')) {
    console.error(`不认识的命令：${cmd}\n用法：node tools/owner-ledger.mjs [--days N] [--sample N] [--audit N] | pause <原因> | resume | status`);
    process.exit(2);
  } else if (process.argv.includes('--audit')) {
    const root = process.env.AGENT_KIT_WORK_ROOT || path.join(os.homedir(), 'Documents', 'ChatGPT', '个人', 'work');
    const { commits, incomplete } = recentCommits(root, 7);
    const ledger = readLedger(dir, { days: 14 });
    if (ledger.unreadable) incomplete.push({ project: '账本', why: `owner-ledger.jsonl 读不出（${ledger.unreadable}），下面「账本里没有对应的行」都不算数` });
    console.log(auditSheet(sample(commits, num('--audit', 10)), ledger, incomplete));
  } else if (process.argv.includes('--sample')) {
    for (const r of sample(readLedger(dir, { days: num('--days', 7) }), num('--sample', 10))) console.log(JSON.stringify(r));
  } else {
    const days = num('--days', 1);
    console.log(digest(readLedger(dir, { days }), days).join('\n'));
  }
}
