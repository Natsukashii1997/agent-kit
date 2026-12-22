#!/usr/bin/env node
// 拿本机真实会话记录回放收尾检查（hooks/wrapup-guard.mjs）的两条拦截，估算会拦多少（agent-kit#254、#305）。只读，不调模型、不外发，
// 只打印计数，不打印会话内容。
//   node tools/hook-replay.mjs [--since YYYY-MM-DD] [--root <目录>]
//     --since  只看修改时间在这天（本机时区 0 点）之后的会话记录，默认 14 天前
//     --root   会话记录根目录，默认 ~/.claude/projects（跳过 subagents 子目录）
// 收尾检查：每一轮最后一条助手文字，状态是〔已结束〕的里面数 unfinishedClaim 命中几次。真实钩子优先用 Stop 输入里的
//   last_assistant_message，历史记录里没有它，这里用会话记录里本轮最后一段文字代替，所以是估算，不是逐次等价。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson } from '../hooks/lib/common.mjs';
import { closing, editedDrafts, lastTurn, missingChangeList, unfinishedClaim } from '../hooks/wrapup-guard.mjs';

function files(root, since) {
  const out = [];
  const walk = dir => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'subagents') walk(p);
      } else if (e.name.endsWith('.jsonl')) {
        try {
          if (fs.statSync(p).mtimeMs >= since) out.push(p);
        } catch {}
      }
    }
  };
  walk(root);
  return out.sort();
}

// 和真实钩子同一口径：每一轮只看最后一条助手文字（wrapup-guard 取 last_assistant_message 或本轮最后一段文字）。
// 不跨会话去重：两个会话用同样的收尾模板，算两次（#255 审查 P2-03 第 2 轮）
export function replayEnded(lines) {
  const stats = { ended: 0, blocked: 0 };
  let last = null;
  const finish = () => {
    if (last && closing(last)?.status === '已结束') {
      stats.ended += 1;
      if (unfinishedClaim(last)) stats.blocked += 1;
    }
    last = null;
  };
  for (const line of lines) {
    const d = parseJson(line);
    if (!d || d.isSidechain) continue;
    if (isTurnStart(d)) {
      finish();
      continue;
    }
    if (d.type !== 'assistant') continue;
    for (const x of d.message?.content || []) if (x?.type === 'text' && x.text) last = x.text;
  }
  finish();
  return stats;
}

// 改动清单检查（#305）：每一轮结束时用和真实钩子相同的判断函数（lastTurn 加本轮最后一段文字）判一次。
// closings = 有收尾状态的轮，edited = 其中改过稿子的，blocked = 改过稿子、最终收尾里没有「本轮改动」的。
// 这是估算，不等于真实拦截次数（AK305-P2-01）：会话记录里认不出 Stop 补发的边界，只能看每轮最后一段文字。
// 第一次缺清单、被拦后补上的轮，这里算 0（真实拦了 1 次）；第一次列了、因别的拦截重发时丢了的轮，这里算 1（真实没拦）。
// 真实拦截次数看状态目录 wrapup-guard.jsonl 里 verdict 为 block:no-change-list 的条数。
export function replayChangeList(lines) {
  const stats = { closings: 0, edited: 0, blocked: 0 };
  const check = end => {
    const turn = lastTurn(lines.slice(0, end));
    const text = turn?.texts.at(-1) || '';
    if (!closing(text)) return;
    stats.closings += 1;
    if (editedDrafts(turn).length) stats.edited += 1;
    if (missingChangeList(turn, text)) stats.blocked += 1;
  };
  let open = false;
  lines.forEach((line, i) => {
    if (!line.includes('"user"') || !isTurnStart(parseJson(line))) return;
    if (open) check(i);
    open = true;
  });
  if (open) check(lines.length);
  return stats;
}

export function main(argv = process.argv.slice(2)) {
  const arg = name => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
  };
  const since = arg('--since') ? new Date(`${arg('--since')}T00:00:00`).getTime() : Date.now() - 14 * 86400_000;
  const root = arg('--root') || path.join(os.homedir(), '.claude', 'projects');
  const list = files(root, since);
  const ended = { ended: 0, blocked: 0 };
  const changeList = { closings: 0, edited: 0, blocked: 0 };
  for (const f of list) {
    let lines;
    try {
      lines = fs.readFileSync(f, 'utf8').split('\n');
    } catch {
      continue;
    }
    const e = replayEnded(lines);
    ended.ended += e.ended;
    ended.blocked += e.blocked;
    const c = replayChangeList(lines);
    for (const k of Object.keys(changeList)) changeList[k] += c[k];
  }
  return { files: list.length, ended, changeList };
}

if (isEntry(import.meta.url)) {
  const r = main();
  console.log(`会话记录 ${r.files} 份`);
  console.log(`收尾检查：〔已结束〕收尾 ${r.ended.ended} 次（每轮最后一条），会拦 ${r.ended.blocked} 次`);
  console.log(`改动清单（估算，按每轮最终收尾算，真实拦截次数看 wrapup-guard.jsonl）：有收尾状态的轮 ${r.changeList.closings} 次，其中改过界面文件、Artifact 或飞书文档的 ${r.changeList.edited} 次，最终收尾没列清单的 ${r.changeList.blocked} 次`);
}
