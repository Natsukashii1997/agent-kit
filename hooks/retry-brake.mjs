// 连败刹车（只装 Claude Code，agent-kit#254）：本轮里同一个调用已经连续失败 3 次、三次报错特征一样、
// 其间没有成功改过任何东西，第 4 次当场拒绝，让会话停下来换思路，而不是接着撞。
//
// 为什么要有：全局规则第 5 节「同一个问题两次修复没解决，先写下共同前提」只靠文字，没被执行。
// 2026-11-10～12-08 的会话复盘扫出 19 组同一操作连败 ≥3 次，如驿窗截图连败 9 次（报错一字不差）、
// 应用明确回「这种轮次不能开会话」后又连试 3 次。
//
// 怎么算「同一个调用」：工具名加上能区分对象的那部分参数（Bash 取第一段命令的前三个词，文件类工具取文件名，
// 其余工具只看工具名）；粗一点没关系，还要三次报错特征一样才算，报错特征是报错开头去掉数字、编号后的样子。
// 怎么算「改过东西」：其间有一次成功的 Edit / Write / MultiEdit / NotebookEdit，或一次成功的、看得出在写文件或
// 改仓库的 Bash（sed -i、重定向写文件、git commit / apply / checkout、mv、cp、rm、安装依赖等）。改过就重新计数。
// 不算失败：用户拒绝、被打断的调用（那是人在管，不是撞墙）；本钩子自己的拒绝不计数也不打断计数，改了才放行。
// 新一轮（用户发了新消息）重新计数：他看过之后让再试，就照他的办。
//
// 只读会话记录末尾一段（TAIL_BYTES），不调模型、不外发。出任何错都静默放行。
// 状态目录里有 retry-brake.off 就整个不查。AGENT_KIT_NO_LOG=1 不写记录（记录只有时间、会话、调用名和次数，不写报错正文）。
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readStdin, stateDir } from './lib/common.mjs';

export const LIMIT = 3;
export const OFF_FILE = 'retry-brake.off';
export const LOG_FILE = 'retry-brake.jsonl';
export const MARK = '连败刹车';
const TAIL_BYTES = 4 * 1024 * 1024;
const CHANGERS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const WRITES = /\bsed\s+-i|\bperl\s+-[a-z]*i|(?:^|[^>&0-9])>>?\s*[^\s&|>]|\btee\b|\bgit\s+(?:commit|apply|checkout|switch|restore|reset|merge|rebase|cherry-pick|stash|add|rm|mv)\b|(?:^|[;&|\s])(?:mv|cp|rm|mkdir|touch|ln|chmod|install)\s|\b(?:npm|pnpm|yarn|pip3?|brew|cargo)\s+(?:i|install|add|ci)\b/;
const REJECTED = /doesn't want to proceed|was rejected|Request interrupted by user/i;

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(x => (typeof x === 'string' ? x : x?.type === 'text' ? x.text || '' : '')).join('\n');
}

// Bash 命令的对象：第一段命令（跳过 cd / export / source / set）去掉环境变量和选项后的前三个词
function commandKey(command) {
  const parts = String(command || '').split(/&&|\|\||;|\n/).map(s => s.trim()).filter(Boolean);
  const first = parts.find(s => !/^(?:cd|export|source|set)\b/.test(s)) || parts[0] || '';
  const words = [];
  for (const w of first.split(/\s+/)) {
    if (/^[A-Z_][A-Z0-9_]*=/.test(w) || ['sudo', 'time', 'env', 'timeout'].includes(w) || /^\d+$/.test(w) || w.startsWith('-')) continue;
    words.push(w.replace(/^['"]|['"]$/g, ''));
    if (words.length === 3) break;
  }
  return words.join(' ').slice(0, 120);
}

export function callKey(name, input) {
  const args = input && typeof input === 'object' ? input : {};
  // 改文件的工具：换了要替换的原文就是换了做法，不是原样重试（重放 2026-11-24～12-08：只按文件名算，
  // 47 次拦截里 37 次拦的是换了原文后会成功的 Edit），所以连内容一起算
  if (CHANGERS.has(name)) return `${name}: ${JSON.stringify(args).slice(0, 2000)}`;
  if (typeof args.command === 'string') return `${name}: ${commandKey(args.command) || args.command.trim().slice(0, 200)}`;
  for (const f of ['file_path', 'notebook_path', 'path']) if (typeof args[f] === 'string') return `${name}: ${path.basename(args[f].replace(/\/+$/, ''))}`;
  return String(name || 'tool');
}

// 报错特征：开头 300 个字，去掉数字、长编号、多余空白。报错一样才算在撞同一堵墙
export function errorSignature(text) {
  return String(text || '')
    .slice(0, 300)
    .replace(/\b[0-9a-f]{6,}\b/gi, '#')
    .replace(/[0-9]+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

function changed(call) {
  if (call.isError) return false;
  if (CHANGERS.has(call.name)) return true;
  return call.name === 'Bash' && WRITES.test(String(call.input?.command || ''));
}

// 本轮已完成的调用，按发出顺序：[{ name, input, key, isError, text }]
export function turnCalls(lines) {
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"user"')) continue;
    if (isTurnStart(parseJson(lines[i]))) {
      start = i;
      break;
    }
  }
  const calls = [];
  const byId = new Map();
  for (const line of lines.slice(start + 1)) {
    if (!line.includes('tool_')) continue;
    const d = parseJson(line);
    if (!d || d.isSidechain || !Array.isArray(d.message?.content)) continue;
    for (const x of d.message.content) {
      if (d.type === 'assistant' && x?.type === 'tool_use' && x.id && !byId.has(x.id)) {
        const call = { name: x.name, input: x.input || {}, key: callKey(x.name, x.input), done: false, isError: false, text: '' };
        byId.set(x.id, call);
        calls.push(call);
      } else if (d.type === 'user' && x?.type === 'tool_result' && byId.has(x.tool_use_id)) {
        const call = byId.get(x.tool_use_id);
        call.done = true;
        call.isError = Boolean(x.is_error);
        call.text = resultText(x.content);
      }
    }
  }
  return calls.filter(c => c.done);
}

// 判断下一次调用：返回 { count, signature } 表示要拦，null 表示放行
export function judge(calls, name, input) {
  const key = callKey(name, input);
  const fails = [];
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    if (c.isError && c.text.includes(MARK)) continue;
    if (changed(c)) break;
    if (c.key !== key) continue;
    if (!c.isError) break;
    if (REJECTED.test(c.text)) break;
    fails.push(errorSignature(c.text));
  }
  if (fails.length < LIMIT) return null;
  const recent = fails.slice(0, LIMIT);
  if (!recent.every(s => s === recent[0])) return null;
  let count = 0;
  for (const s of fails) {
    if (s !== recent[0]) break;
    count += 1;
  }
  return { key, count, signature: recent[0] };
}

export function reasonFor(hit) {
  return [
    `${MARK}：「${hit.key}」本轮已经连续失败 ${hit.count} 次，报错一样（开头是：${hit.signature.slice(0, 120)}），其间没有改过任何东西，再试一次结果也一样。`,
    '先停下：按全局规则第 5 节，写下这几次共同依赖的前提，设计一个「前提不成立时结果会不同」的观察去测；或者换一条路。',
    '确实要再试这个调用，先改点什么（参数、文件、环境）；外部原因要等的，说明在等什么，交给后台或定时任务，不在这里反复撞。',
  ].join('\n');
}

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (size > len) lines.shift();
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

function log(dir, entry, env) {
  if (env.AGENT_KIT_NO_LOG === '1') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, LOG_FILE), `${JSON.stringify(entry)}\n`);
  } catch {}
}

export function run(input, env = process.env) {
  if (!input?.tool_name || !input.transcript_path) return null;
  const dir = stateDir(env);
  if (fs.existsSync(path.join(dir, OFF_FILE))) return null;
  if (!fs.existsSync(input.transcript_path)) return null;
  const hit = judge(turnCalls(readTail(input.transcript_path)), input.tool_name, input.tool_input || {});
  if (!hit) return null;
  log(dir, { ts: new Date().toISOString(), session: input.session_id || null, key: hit.key, count: hit.count }, env);
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reasonFor(hit) } };
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
