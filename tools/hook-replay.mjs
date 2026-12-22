#!/usr/bin/env node
// 拿本机真实会话记录回放两个拦截，估算会拦多少、误拦多少（agent-kit#254，审查 #255 P2-03）。只读，不调模型、不外发，
// 只打印计数和工具名，不打印会话内容。
//   node tools/hook-replay.mjs [--since YYYY-MM-DD] [--root <目录>]
//     --since  只看修改时间在这天（本机时区 0 点）之后的会话记录，默认 14 天前
//     --root   会话记录根目录，默认 ~/.claude/projects（跳过 subagents 子目录）
// 连败刹车：按记录顺序走，每遇到一次工具调用，就用它之前的本轮记录问 judge() 拦不拦，再看这次调用实际成没成：
//   拦了而实际成功的算误拦（那次本来能成）。并行发出的几个调用按记录里出现的先后处理，结果没回来的不算在前面。
// 收尾检查：每一轮最后一条助手文字，状态是〔已结束〕的里面数 unfinishedClaim 命中几次。真实钩子优先用 Stop 输入里的
//   last_assistant_message，历史记录里没有它，这里用会话记录里本轮最后一段文字代替，所以是估算，不是逐次等价。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson } from '../hooks/lib/common.mjs';
import { callKey, judge, MAX_BYTES } from '../hooks/retry-brake.mjs';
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

// 真实钩子最多从末尾往前读 maxBytes：回放时也只把发出位置在这一范围内的调用交给 judge（#255 审查 P2-03 第 3 轮）
export function replayBrake(lines, { maxBytes = MAX_BYTES } = {}) {
  const stats = { calls: 0, denied: 0, deniedButSucceeded: 0, byTool: {} };
  let calls = [];
  const byId = new Map();
  let offset = 0;
  for (const line of lines) {
    const at = offset;
    offset += Buffer.byteLength(line) + 1;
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
        const hit = judge(calls.filter(c => c.done && c.at >= at - maxBytes), x.name, x.input || {}).hit;
        const c = { name: x.name, input: x.input || {}, key: callKey(x.name, x.input), done: false, isError: false, text: '', hit, at };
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
  const brake = { calls: 0, denied: 0, deniedButSucceeded: 0, byTool: {} };
  const ended = { ended: 0, blocked: 0 };
  const changeList = { closings: 0, edited: 0, blocked: 0 };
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
    const e = replayEnded(lines);
    ended.ended += e.ended;
    ended.blocked += e.blocked;
    const c = replayChangeList(lines);
    for (const k of Object.keys(changeList)) changeList[k] += c[k];
  }
  return { files: list.length, brake, ended, changeList };
}

if (isEntry(import.meta.url)) {
  const r = main();
  console.log(`会话记录 ${r.files} 份`);
  console.log(`连败刹车：工具调用 ${r.brake.calls} 次，会拦 ${r.brake.denied} 次，其中实际会成功（误拦）${r.brake.deniedButSucceeded} 次`);
  for (const [k, v] of Object.entries(r.brake.byTool).sort((a, b) => b[1].denied - a[1].denied)) console.log(`  ${k}：拦 ${v.denied}，误拦 ${v.succeeded}`);
  console.log(`收尾检查：〔已结束〕收尾 ${r.ended.ended} 次（每轮最后一条），会拦 ${r.ended.blocked} 次`);
  console.log(`改动清单（估算，按每轮最终收尾算，真实拦截次数看 wrapup-guard.jsonl）：有收尾状态的轮 ${r.changeList.closings} 次，其中改过界面文件、Artifact 或飞书文档的 ${r.changeList.edited} 次，最终收尾没列清单的 ${r.changeList.blocked} 次`);
}
