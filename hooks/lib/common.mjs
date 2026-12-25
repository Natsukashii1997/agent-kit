// agent-kit 的 hook 和工具共用的小函数：状态目录、读标准输入、拆 heredoc、按分隔符切 shell 命令、分词。
// 不依赖任何第三方包，Claude Code 和 Codex 的 hook 都用同一份。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 这个文件是不是被 node 直接运行的入口。两边都取真实路径再比：经符号链接启动时（macOS 的 /var → /private/var），
// 只比字面路径会认不出自己，hook 就什么都不做、等于放行。
export function isEntry(metaUrl) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

// 持久状态目录（不放 /tmp，见全局坑 G-01）。测试和特殊情况用 AGENT_KIT_STATE_DIR 覆盖。
export function stateDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.AGENT_KIT_STATE_DIR) return env.AGENT_KIT_STATE_DIR;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'agent-kit');
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'agent-kit');
}

export function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

// 跨模型审核暂停开关（agent-kit#311）：状态目录 change-guard/ 下的一个文件，由 tools/change-review.mjs pause / resume 开关。
// 返回 { since, reason }；没开、读不了、内容不对都返回 null，按没暂停处理（检查照常从严）
export const PAUSE_FILE = 'cross-review-paused.json';
export function readPause(guardDir) {
  let p = null;
  try { p = parseJson(fs.readFileSync(path.join(guardDir, PAUSE_FILE), 'utf8')); } catch {}
  return p && typeof p.since === 'string' && Number.isFinite(Date.parse(p.since)) && typeof p.reason === 'string' && p.reason ? p : null;
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// heredoc 的开头：<<EOF、<<-EOF、<<'EOF'、<<"EOF"；<<< 是 here-string，不算
const HEREDOC = /(?<!<)<<-?(?!<)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g;

// 拆出 heredoc：text 是去掉正文（含收尾行）后的命令，bodies 是每段正文和它的开头那一行。
// 正文是给 cat、python 的输入，不是命令；喂给 shell 的（cat <<EOF | bash、bash <<EOF）由调用方自己再判断。
export function splitHeredocs(command) {
  const out = [];
  const bodies = [];
  let pending = [];
  let cur = null;
  for (const line of String(command || '').split('\n')) {
    if (pending.length) {
      if (line.replace(/^\t+/, '') === pending[0].end) {
        bodies.push({ opener: pending[0].opener, body: cur.join('\n') });
        pending.shift();
        cur = [];
      } else cur.push(line);
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(HEREDOC)) pending.push({ end: m[2], opener: line });
    cur = [];
  }
  if (pending.length) {
    bodies.push({ opener: pending[0].opener, body: cur.join('\n') });
    out.push(...cur); // 等不到收尾行的，多半是注释、引号或 $((1<<n)) 里的 <<：后面照样是命令，不能当正文吞掉（#342）
  }
  return { text: out.join('\n'), bodies };
}

export const stripHeredocBodies = command => splitHeredocs(command).text;

// 按 shell 分隔符（; 换行 | & && || 括号）切成几段命令。引号里的分隔符不切，
// $( … )、${ … }、` … ` 整段算在当前这个词里，不在里面切；否则提交说明、python -c "a; b" 里的内容会被当成命令。
export const segments = command => flow(command).filter(e => e.type === 'cmd').map(e => e.seg);

const OPENERS = new Set(['if', 'for', 'while', 'until', 'case', 'select']);
const CLOSERS = new Set(['fi', 'done']);

// 同样切段，另外交出每一段在哪一层：{ type: 'cmd', seg, op, depth } 和 { type: 'open' | 'branch' | 'close', kind }。
// op 是这一段前面的分隔符（开头是空串），next 是后面的（结尾是空串）；kind 是 '('、'{'、'ctl'（if / for / while / until）或 'case'。
// `|&` 就是管道，op / next 一律记成 `|`。bg：这一段所在的整串（a && b || c &）放到后台跑，里面改的目录和变量带不出来。
// branch 是换到另一个分支：else、elif，和 case 的每个 `模式)`。through 表示上一个分支以 ;& 或 ;;& 结尾，会接着往下跑。
// 在一层里面执行的命令不一定真执行过：循环可能一次不跑，条件可能不成立，子 shell 里改的变量和目录不带出来（#270 审查 P1-01、P1-02）。
export function flow(command) {
  command = String(command || '');
  const events = [];
  const stack = [];
  let op = '';
  let last = null; // 刚交出的那一段，等着填 next
  let pattern = false; // 在 case 里、正等着下一个 `模式)`
  let through = false;
  let list = []; // 当前这一串 && || | 里的命令，遇到 & 整串算后台
  const lists = [];
  const open = kind => {
    stack.push(kind);
    lists.push(list);
    list = [];
    events.push({ type: 'open', kind });
  };
  const close = kind => {
    if (stack.at(-1) !== kind) return; // 没配对的括号：不当成收尾
    stack.pop();
    list = lists.pop();
    // 出了 case，外面要么不是 case，要么正在某个分支里：都不在等模式
    if (kind === 'case') [pattern, through] = [false, false];
    events.push({ type: 'close', kind });
  };
  const flush = () => {
    const seg = cur.trim();
    cur = '';
    if (!seg) return false;
    // 段首可以叠几个控制词：`do case …`、`else if …`、`then for …`
    const words = seg.split(/\s+/);
    const lead = words.findIndex(w => !CONTROL.has(w) || OPENERS.has(w));
    const word = words[Math.max(lead, 0)];
    if (CLOSERS.has(word)) close('ctl');
    if ((words[0] === 'else' || words[0] === 'elif') && stack.at(-1) === 'ctl') events.push({ type: 'branch', kind: 'ctl' });
    if (word === 'esac') close('case');
    if (OPENERS.has(word)) open(word === 'case' ? 'case' : 'ctl');
    if (word === 'case') [pattern, through] = [true, false];
    last = { type: 'cmd', seg, op, next: '', bg: false, depth: stack.length };
    events.push(last);
    list.push(last);
    return true;
  };
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    // 行尾的反斜杠是接着写：shell 连同换行一起去掉，单引号里除外
    if (ch === '\\' && command[i + 1] === '\n' && quote !== "'") {
      i++;
      continue;
    }
    if (quote === '"' && ch === '$' && command[i + 1] === '(') {
      const end = closeOf(command, i + 1); // "$( … )" 里面的引号另算，和外面这一对不相干
      cur += command.slice(i, end + 1);
      i = end;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"') cur += command[++i] ?? '';
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      cur += ch + (command[++i] ?? '');
      continue;
    }
    if (startsComment(command, i)) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ((ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) || ch === '`') {
      const end = closeOf(command, ch === '`' ? i : i + 1);
      cur += command.slice(i, end + 1);
      i = end;
      continue;
    }
    // 2>&1、&> 这类重定向里的 & 不是分隔符
    if (ch === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) {
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      const flushed = flush();
      if (ch === '\n' && !flushed && ['&&', '||', '|'].includes(op)) continue; // `a &&` 换行接着写，还是同一串
      const inCase = stack.at(-1) === 'case';
      op = (ch === '|' || ch === '&') && command[i + 1] === ch ? ch + command[++i] : ch;
      if (op === '|' && command[i + 1] === '&') i++;
      if (flushed) last.next = op;
      if (op === '&') for (const e of list) e.bg = true;
      if (op === '&' || op === ';' || op === '\n') list = [];
      if (inCase && ch === ';' && /[;&]/.test(command[i + 1] ?? '')) {
        // ;;、;&、;;& 结束一个分支
        const end = /^;(?:;&|;|&)/.exec(command.slice(i))[0];
        i += end.length - 1;
        [pattern, through] = [true, end !== ';;'];
      } else if (inCase && pattern && ch === '(') continue; // 模式前面可以带一个左括号：`(a) …`
      else if (inCase && pattern && ch === ')') {
        events.push({ type: 'branch', kind: 'case', through });
        [pattern, through] = [false, false];
      } else if (ch === '(' || ch === '{') open(ch);
      else if (ch === ')') close('(');
      else if (ch === '}') close('{');
      continue;
    }
    cur += ch;
  }
  flush();
  return events;
}

// 注释从这里开始，到行尾都不执行。不跳过，`# don't` 的撇号会被当成引号开头，后面几行命令全被吞掉，哪个钩子都看不见（#342）。
// 括号后面的 # 不算，zsh 的 (#i) 是通配开关；`\ #` 的空格是转义过的，# 还在词里
const startsComment = (s, i) => s[i] === '#' && (i === 0 || (/[\s;&|]/.test(s[i - 1]) && s[i - 2] !== '\\'));

// 从 open（指向 ( { 或 `）找到配对的收尾位置；找不到就到末尾。
// 圆括号里引号中的括号不算数：$(sed 's/)//')、$(grep -c 'f(' x)。不认引号，前一种早收尾、后一种收不了尾，都会吞掉后面的命令（#342）
export function closeOf(s, open) {
  const end = s[open] === '(' ? closeParen(s, open) : -1;
  return end < 0 ? closePlain(s, open) : end;
}

function closeParen(s, open) {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\\') j++;
    else if (ch === "'") {
      j = s.indexOf("'", j + 1);
      if (j < 0) return -1;
    } else if (ch === '"') {
      for (j++; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\') j++;
        else if (s[j] === '$' && s[j + 1] === '(') {
          j = closeParen(s, j + 1);
          if (j < 0) return -1;
        }
      }
    } else if (startsComment(s, j)) {
      j = s.indexOf('\n', j);
      if (j < 0) return -1;
    } else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return j;
  }
  return -1;
}

function closePlain(s, open) {
  const o = s[open];
  if (o === '`') {
    const j = s.indexOf('`', open + 1);
    return j === -1 ? s.length - 1 : j;
  }
  const c = o === '(' ? ')' : '}';
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === '\\') {
      j++;
      continue;
    }
    if (s[j] === o) depth++;
    else if (s[j] === c && --depth === 0) return j;
  }
  return s.length - 1;
}

// 粗略的 shell 分词：认单引号、双引号，不展开变量。
export function tokenize(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || cur) tokens.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) tokens.push(cur);
  return tokens;
}

// 去掉段首的控制词。segments 按 ; 和换行切，`for …; do git push …` 里真正的命令那一段以 do 开头；
// 不去掉的话，循环、条件、花括号里的命令谁都认不出来，强推和危险 rm 都会漏过（#270，2026-12-10）。
const CONTROL = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
export function stripControl(tokens) {
  const i = tokens.findIndex(w => !CONTROL.has(w));
  return i < 0 ? [] : tokens.slice(i);
}

// 去掉开头的控制词、环境变量赋值（FOO=bar）和常见包装命令（timeout 30、nohup、command、sudo 等）。
export function stripWrappers(tokens) {
  const t = stripControl(tokens);
  for (;;) {
    if (!t.length) return t;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) {
      t.shift();
      continue;
    }
    if (['nohup', 'command', 'builtin', 'noglob', 'time', 'sudo', 'exec'].includes(t[0])) {
      t.shift();
      continue;
    }
    if (t[0] === 'env') {
      t.shift();
      while (t.length && (/^-/.test(t[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]))) {
        const opt = t.shift();
        if (opt === '-u' || opt === '--unset' || opt === '-C' || opt === '--chdir') t.shift();
      }
      continue;
    }
    if (t[0] === 'timeout' || t[0] === 'nice') {
      t.shift();
      while (t.length && /^-|^\d/.test(t[0])) t.shift();
      continue;
    }
    return t;
  }
}

// 一轮的开头：不是工具结果的 user 记录（文字、图片、附件都算）
export function isTurnStart(d) {
  // 压缩摘要和只给人看的记录是应用合成的 user 记录，不是新一轮（和 tools/owner-wait.mjs 的 turnOpener 同一口径）
  if (d?.type !== 'user' || d.isSidechain || d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return false;
  const c = d.message?.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.length > 0 && c.some(x => x?.type !== 'tool_result');
}
