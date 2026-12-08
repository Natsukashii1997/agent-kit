#!/usr/bin/env node
// 拿本机真实会话记录回放两个拦截，估算会拦多少、误拦多少（agent-kit#254，审查 #255 P2-03）。只读，不调模型、不外发，
// 只打印计数和工具名，不打印会话内容。
//   node tools/hook-replay.mjs [--since YYYY-MM-DD] [--root <目录>]
//     --since  只看修改时间在这天（本机时区 0 点）之后的会话记录，默认 14 天前
//     --root   会话记录根目录，默认 ~/.claude/projects（跳过 subagents 子目录）
// 连败刹车：按记录顺序走，每遇到一次工具调用，就用它之前的本轮记录问 judge() 拦不拦，再看这次调用实际成没成：
//   拦了而实际成功的算误拦（那次本来能成）。并行发出的几个调用按记录里出现的先后处理，结果没回来的不算在前面。
// 收尾检查：每条带「**本次完成**」的助手文字按结尾 400 字去重，状态是〔已结束〕的里面数 unfinishedClaim 命中几次。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson } from '../hooks/lib/common.mjs';
import { callKey, judge } from '../hooks/retry-brake.mjs';
import { closing, unfinishedClaim } from '../hooks/wrapup-guard.mjs';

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

export function replayBrake(lines) {
  const stats = { calls: 0, denied: 0, deniedButSucceeded: 0, byTool: {} };
  let calls = [];
  const byId = new Map();
  for (const line of lines) {
    const d = parseJson(line);
    if (!d || d.isSidechain) continue;
    if (isTurnStart(d)) {
      calls = [];
      byId.clear();
      continue;
    }
    const content = d.message?.content;
    if (!Array.isArray(content)) continue;
    for (const x of content) {
      if (d.type === 'assistant' && x?.type === 'tool_use' && x.id && !byId.has(x.id)) {
        stats.calls += 1;
        const hit = judge(calls.filter(c => c.done), x.name, x.input || {}).hit;
        const c = { name: x.name, input: x.input || {}, key: callKey(x.name, x.input), done: false, isError: false, text: '', hit };
        byId.set(x.id, c);
        calls.push(c);
      } else if (d.type === 'user' && x?.type === 'tool_result' && byId.has(x.tool_use_id)) {
        const c = byId.get(x.tool_use_id);
        c.done = true;
        c.isError = Boolean(x.is_error);
        c.text = typeof x.content === 'string' ? x.content : (Array.isArray(x.content) ? x.content : []).map(y => y?.text || '').join('\n');
        if (c.hit) {
          stats.denied += 1;
          const t = (stats.byTool[c.name] ||= { denied: 0, succeeded: 0 });
          t.denied += 1;
          if (!c.isError) {
            stats.deniedButSucceeded += 1;
            t.succeeded += 1;
          }
        }
      }
    }
  }
  return stats;
}

export function replayEnded(lines, seen = new Set()) {
  const stats = { ended: 0, blocked: 0 };
  for (const line of lines) {
    if (!line.includes('本次完成')) continue;
    const d = parseJson(line);
    if (!d || d.type !== 'assistant' || d.isSidechain) continue;
    for (const x of d.message?.content || []) {
      if (x?.type !== 'text' || !x.text.includes('**本次完成**')) continue;
      const k = x.text.slice(-400);
      if (seen.has(k)) continue;
      seen.add(k);
      if (closing(x.text)?.status !== '已结束') continue;
      stats.ended += 1;
      if (unfinishedClaim(x.text)) stats.blocked += 1;
    }
  }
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
  const brake = { calls: 0, denied: 0, deniedButSucceeded: 0, byTool: {} };
  const ended = { ended: 0, blocked: 0 };
  const seen = new Set();
  for (const f of list) {
    let lines;
    try {
      lines = fs.readFileSync(f, 'utf8').split('\n');
    } catch {
      continue;
    }
    const b = replayBrake(lines);
    brake.calls += b.calls;
    brake.denied += b.denied;
    brake.deniedButSucceeded += b.deniedButSucceeded;
    for (const [k, v] of Object.entries(b.byTool)) {
      const t = (brake.byTool[k] ||= { denied: 0, succeeded: 0 });
      t.denied += v.denied;
      t.succeeded += v.succeeded;
    }
    const e = replayEnded(lines, seen);
    ended.ended += e.ended;
    ended.blocked += e.blocked;
  }
  return { files: list.length, brake, ended };
}

if (isEntry(import.meta.url)) {
  const r = main();
  console.log(`会话记录 ${r.files} 份`);
  console.log(`连败刹车：工具调用 ${r.brake.calls} 次，会拦 ${r.brake.denied} 次，其中实际会成功（误拦）${r.brake.deniedButSucceeded} 次`);
  for (const [k, v] of Object.entries(r.brake.byTool).sort((a, b) => b[1].denied - a[1].denied)) console.log(`  ${k}：拦 ${v.denied}，误拦 ${v.succeeded}`);
  console.log(`收尾检查：〔已结束〕收尾 ${r.ended.ended} 次（去重后），会拦 ${r.ended.blocked} 次`);
}
