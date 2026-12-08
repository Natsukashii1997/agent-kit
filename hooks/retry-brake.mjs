// 连败刹车（只装 Claude Code，agent-kit#254）：本轮里同一个调用已经连续失败 3 次、三次报错特征一样、
// 其间没有成功改过任何东西，第 4 次当场拒绝，让会话停下来换思路，而不是接着撞。
//
// 为什么要有：全局规则第 5 节「同一个问题两次修复没解决，先写下共同前提」只靠文字，没被执行。
// 2026-11-10～12-08 的会话复盘扫出 19 组同一操作连败 ≥3 次，如驿窗截图工具报「忙」后换着参数连试 7 次、
// 应用明确回「这种轮次不能开会话」后又连试 3 次。
//
// 怎么算「同一个调用」：工具名加完整参数（去掉 description）；外部工具报工具本身的状态（忙、没连上）时只看工具名，见 TOOL_STATE。
// 报错特征：报错开头 300 字，只把长编号、长数字、时间这类每次都变的噪声抹掉，状态码、退出码这类短数字保留。
// 怎么算「改过东西」（见 bashWrites）：其间有一次成功的 Edit / Write / MultiEdit / NotebookEdit，或一次成功的、
// 按 shell 语义看得出会写文件或改仓库的 Bash；拿不准的（跑一个脚本文件）也算改过：宁可少拦，不误拦。
// 不算失败：用户拒绝、被打断的调用（那是人在管，不是撞墙）；本钩子自己的拒绝不计数也不打断计数，改了才放行。
// 新一轮（用户发了新消息）重新计数：他看过之后让再试，就照他的办。
//
// 读法：从会话记录末尾按块往前读，直到判得出结论、读到本轮开头或文件开头，最多读 MAX_BYTES。
// 不调模型、不外发。出任何错都静默放行。状态目录里有 retry-brake.off 就整个不查。
// AGENT_KIT_NO_LOG=1 不写记录（记录只有时间、会话、工具名和次数，不写报错正文和参数）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, isTurnStart, parseJson, readStdin, segments, splitHeredocs, stateDir, stripWrappers, tokenize } from './lib/common.mjs';

export const LIMIT = 3;
export const OFF_FILE = 'retry-brake.off';
export const LOG_FILE = 'retry-brake.jsonl';
export const MARK = '连败刹车';
export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_BYTES = 64 * 1024 * 1024;
const CHANGERS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const REJECTED = /doesn't want to proceed|was rejected|Request interrupted by user/i;

// ---- 会不会写文件、改仓库（按 shell 语义，引号里的字不算命令）
const WRITE_CMDS = new Set(['mv', 'cp', 'rm', 'rmdir', 'mkdir', 'touch', 'ln', 'chmod', 'chown', 'install', 'tee', 'rsync', 'dd', 'truncate', 'patch', 'unzip', 'wget']);
const GIT_WRITES = new Set(['commit', 'apply', 'am', 'checkout', 'switch', 'restore', 'reset', 'merge', 'rebase', 'cherry-pick', 'revert', 'stash', 'add', 'rm', 'mv', 'pull', 'clone', 'init', 'worktree', 'tag', 'branch']);
const PKG = new Set(['npm', 'pnpm', 'yarn', 'pip', 'pip3', 'brew', 'cargo', 'bun', 'uv']);
const PKG_WRITES = new Set(['i', 'install', 'add', 'ci', 'remove', 'rm', 'uninstall', 'update', 'upgrade', 'link']);
const INTERP = /^(?:python[\d.]*|node|ruby|perl|deno|bun|osascript)$/;
const SHELLS = /^(?:bash|sh|zsh)$/;
// 编程语言脚本正文里看得出在写文件、删文件、改目录的调用。只认明确的文件 API：不认 >（比较、箭头函数里也有），
// 不认单独的 .write( / json.dump(（写标准输出也是这样写；真写文件时 open(..., 'w') 会被认出），shutil 只认会改东西的函数；
// 喂给 bash、sh 的脚本按 shell 命令再判断一遍（#255 审查 P1-02 第 2 轮）
const SCRIPT_WRITES = /write_text|write_bytes|\bopen\([^)]*['"][wax]b?\+?['"]|\bshutil\.(?:copy\w*|move|rmtree|make_archive|unpack_archive|chown)\(|\bos\.(?:rename|replace|remove|unlink|makedirs|mkdir|rmdir)|\bPath\([^)]*\)\.(?:unlink|mkdir|rename|touch)|writeFileSync|appendFileSync|\bwriteFile\(|\bappendFile\(|\bfs\.(?:rm|rmSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|cp|cpSync|copyFile|copyFileSync)\b|createWriteStream/;
const HASH_COMMENT = /^(?:python[\d.]*|ruby|perl)$/;
const MODE = /^[rwaxbt+]{1,3}$/;
// } 不算：`{} / fs.writeFileSync(...) / 2` 是除号，当成正则会漏认真写入；块后面紧跟正则的写法少见，漏认只是少拦（#255 审查 P2-05）
const REGEX_BEFORE = /(?:^|[(,=:[!&|?{;+\-*%<>~^]|\b(?:return|typeof|in|of|case|delete|void|throw|new|await|yield))$/;

// 只留真正会执行的代码，再拿 SCRIPT_WRITES 去认（#255 审查 P1-02 第 4 轮：print("write_text")、console.log("writeFileSync") 不是写文件）：
// 字符串换成 S，注释去掉；像文件打开模式的短字符串（'w'、'ab'）原样留下，open(p, 'w') 才认得出。
// Python、Ruby、Perl 认 # 注释，其余认 // 和 /* */ 以及 JavaScript 正则字面量（换成 R）；三引号字符串、反引号模板字符串、转义都按字符串处理
export function codeOnly(src, base = '') {
  const s = String(src || '');
  const hash = HASH_COMMENT.test(base);
  let out = '';
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if ((hash && ch === '#') || (!hash && ch === '/' && s[i + 1] === '/')) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (!hash && ch === '/' && s[i + 1] === '*') {
      const j = s.indexOf('*/', i + 2);
      i = j < 0 ? s.length : j + 2;
      continue;
    }
    // JavaScript 正则字面量：/ 前面是运算符、括号、逗号或 return 这类关键字时，是正则不是除号（#255 审查 P1-02 第 5 轮）。
    // 一直扫到同一行里没转义、不在 [...] 里的 /，再跳过标志；同一行找不到收尾就当除号原样留下
    if (!hash && ch === '/' && REGEX_BEFORE.test(out.trimEnd())) {
      let j = i + 1;
      let cls = false;
      while (j < s.length && s[j] !== '\n' && (cls || s[j] !== '/')) {
        if (s[j] === '\\') j++;
        else if (s[j] === '[') cls = true;
        else if (s[j] === ']') cls = false;
        j++;
      }
      if (s[j] === '/') {
        j++;
        while (/[a-z]/i.test(s[j] || '')) j++;
        out += 'R';
        i = j;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = ch !== '`' && s.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      let j = i + end.length;
      let body = '';
      while (j < s.length && !s.startsWith(end, j)) {
        if (s[j] === '\\') {
          body += s.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (end === ch && ch !== '`' && s[j] === '\n') break;
        body += s[j++];
      }
      out += MODE.test(body) ? `${ch}${body}${ch}` : 'S';
      i = j + end.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const NULL_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

// 这一段命令里有没有把输出写进文件的重定向（> file、>> file、&> file；2>&1、>&2、> /dev/null 不算）。引号里的 > 不算
export function redirectsToFile(segment) {
  const s = String(segment || '');
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== '>') continue;
    let j = i + 1;
    if (s[j] === '>' || s[j] === '|') j++;
    if (s[j] === '&') {
      i = j;
      continue;
    }
    while (s[j] === ' ' || s[j] === '\t') j++;
    let target = '';
    while (j < s.length && !/[\s;&|<>]/.test(s[j])) target += s[j++];
    target = target.replace(/^['"]|['"]$/g, '');
    if (target && !NULL_TARGETS.has(target)) return true;
    i = j - 1;
  }
  return false;
}

function gitSub(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-C' || args[i] === '-c' || args[i] === '--git-dir' || args[i] === '--work-tree') i++;
    else if (!args[i].startsWith('-')) return args[i];
  }
  return null;
}

// 这条 Bash 命令会不会写文件或改仓库。拿不准的（跑脚本文件）算会：宁可少拦，不误拦
export function bashWrites(command) {
  const { text, bodies } = splitHeredocs(command);
  const bodyText = bodies.map(b => b.body).join('\n');
  for (const seg of segments(text)) {
    if (redirectsToFile(seg)) return true;
    const [cmd = '', ...args] = stripWrappers(tokenize(seg));
    const base = path.basename(cmd);
    if (WRITE_CMDS.has(base)) return true;
    if (base === 'sed' && args.some(a => /^(?:-[a-zA-Z]*i|--in-place)/.test(a))) return true;
    if (base === 'git' && GIT_WRITES.has(gitSub(args))) return true;
    if (PKG.has(base) && PKG_WRITES.has(args.find(a => !a.startsWith('-')))) return true;
    if (base === 'curl' && args.some(a => /^(?:-[a-zA-Z]*[oO]|--output|--remote-name)/.test(a))) return true;
    if (base === 'perl' && args.some(a => /^-[a-zA-Z]*i/.test(a))) return true;
    if (SHELLS.test(base)) {
      const inline = args.indexOf('-c');
      if (inline >= 0) {
        if (bashWrites(args[inline + 1] || '')) return true;
        continue;
      }
      if (/<</.test(seg)) {
        if (bashWrites(bodyText)) return true;
        continue;
      }
      if (args.some(a => !a.startsWith('-'))) return true;
      continue;
    }
    if (INTERP.test(base)) {
      const inline = args.findIndex(a => a === '-c' || a === '-e' || a === '--eval' || a === '-p');
      if (inline >= 0) {
        if (SCRIPT_WRITES.test(codeOnly(args[inline + 1], base))) return true;
        continue;
      }
      if (/<</.test(seg)) {
        if (SCRIPT_WRITES.test(codeOnly(bodyText, base))) return true;
        continue;
      }
      if (args.some(a => !a.startsWith('-'))) return true;
    }
  }
  return false;
}

function changed(call) {
  if (call.isError) return false;
  if (CHANGERS.has(call.name)) return true;
  return call.name === 'Bash' && bashWrites(String(call.input?.command || ''));
}

// ---- 同一调用、同样报错
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

// 同一个调用：工具名加完整参数（去掉只是说明用的 description）的摘要，参数一字不差才算原样重试
export function callKey(name, input) {
  const args = input && typeof input === 'object' ? { ...input } : {};
  delete args.description;
  return `${name}: ${createHash('sha1').update(stable(args)).digest('hex')}`;
}

// 外部工具（mcp__）报的是工具本身的状态（忙、没连上、这一轮不许用）时，换参数也一样：这类失败按工具名一起算，
// 同一工具换参数成功了就说明工具好了、重新计数（重放 2026-11-24～12-08：驿窗截图换 7 个参数都报「Local tools are busy」）。
// 报别的错（找不到、参数不对）仍按完整参数算：换个查询对象是在换做法（#255 审查 P2-01 第 2 轮）
// 只认明确的工具级故障，不认「try again」「temporarily」这类泛化词（搜索没结果也会说 try again，#255 审查 P2-01 第 3 轮）
const TOOL_STATE = /\bbusy\b|not connected|disconnected|service unavailable|temporarily unavailable|is unavailable|rate.?limit(?:ed)?|too many requests|attached screen|this turn/i;
const external = name => String(name).startsWith('mcp__');

// 抹掉每次都变的噪声：时间、UUID、带字母的 8 位以上十六进制编号、5 位以上数字；HTTP 状态码、退出码这类短数字保留
export function errorSignature(text) {
  return String(text || '')
    .slice(0, 300)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/g, '#time')
    .replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, '#time')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#id')
    .replace(/\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, '#id')
    .replace(/\d{5,}/g, '#n')
    .replace(/\s+/g, ' ')
    .trim();
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(x => (typeof x === 'string' ? x : x?.type === 'text' ? x.text || '' : '')).join('\n');
}

// 只解析可能有用的行（用户消息、工具调用和结果），其余返回 null
const parseRecord = line => (line.includes('"user"') || line.includes('tool_') ? parseJson(line) : null);

// 本轮已完成的调用，按发出顺序：{ calls: [{ name, input, key, isError, text }], complete: 找到了本轮开头 }
export function turnCalls(lines) {
  return callsOf(lines.map(parseRecord));
}

function callsOf(records) {
  let start = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.type === 'user' && isTurnStart(records[i])) {
      start = i;
      break;
    }
  }
  const calls = [];
  const byId = new Map();
  for (const d of records.slice(start + 1)) {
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
  return { calls: calls.filter(c => c.done), complete: start >= 0 };
}

// 判断下一次调用：{ hit: { key, count, signature } 或 null, decided: 不用再往前读也能定 }
export function judge(calls, name, input) {
  const key = callKey(name, input);
  const fails = [];
  const mixed = () => fails.slice(0, LIMIT).some(s => s !== fails[0]);
  let decided = false;
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    if (c.isError && c.text.includes(MARK)) continue;
    const sameTool = external(name) && c.name === name;
    if (changed(c) || (c.key === key && (!c.isError || REJECTED.test(c.text))) || (sameTool && !c.isError)) {
      decided = true;
      break;
    }
    if (c.key !== key && !(sameTool && TOOL_STATE.test(c.text))) continue;
    fails.push(errorSignature(c.text));
    if (fails.length >= LIMIT && mixed()) {
      decided = true;
      break;
    }
  }
  if (fails.length < LIMIT || mixed()) return { hit: null, decided };
  let count = 0;
  for (const s of fails) {
    if (s !== fails[0]) break;
    count += 1;
  }
  return { hit: { key: name, count, signature: fails[0] }, decided: true };
}

export function reasonFor(hit) {
  return [
    `${MARK}：「${hit.key}」本轮已经连续失败 ${hit.count} 次，报错一样（开头是：${hit.signature.slice(0, 120)}），其间没有改过任何东西，再试一次结果也一样。`,
    '先停下：按全局规则第 5 节，写下这几次共同依赖的前提，设计一个「前提不成立时结果会不同」的观察去测；或者换一条路。',
    '确实要再试这个调用，先改点什么（参数、文件、环境）；外部原因要等的，说明在等什么，交给后台或定时任务，不在这里反复撞。',
  ].join('\n');
}

// 从末尾按块往前读，直到判得出、读到本轮开头或文件开头，最多 maxBytes。每行只解析一次：
// 新读进来的一块和上一块开头那半行拼起来，解析后接在已有记录前面
export function decide(file, name, input, { chunk = CHUNK_BYTES, maxBytes = MAX_BYTES } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let pos = size;
    let head = Buffer.alloc(0);
    let records = [];
    for (;;) {
      const len = Math.min(chunk, pos);
      const part = Buffer.alloc(len);
      fs.readSync(fd, part, 0, len, pos - len);
      pos -= len;
      const buf = Buffer.concat([part, head]);
      const cut = pos > 0 ? buf.indexOf(0x0a) : -1;
      if (pos > 0 && cut < 0) {
        head = buf;
      } else {
        head = cut >= 0 ? buf.subarray(0, cut) : Buffer.alloc(0);
        const lines = buf.subarray(cut + 1).toString('utf8').split('\n');
        records = [...lines.map(parseRecord), ...records];
      }
      const { calls, complete } = callsOf(pos === 0 && head.length ? [parseRecord(head.toString('utf8')), ...records] : records);
      const v = judge(calls, name, input);
      if (v.decided || complete || pos === 0 || size - pos >= maxBytes) return v.hit;
    }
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
  const hit = decide(input.transcript_path, input.tool_name, input.tool_input || {});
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
