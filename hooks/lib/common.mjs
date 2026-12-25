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

// 引号、转义、注释、括号、heredoc 的认法只写在 read 一处。以前三处各认各的，总有一种写法让某一处认错，
// 后面几行命令整段藏起来，哪个钩子都看不见（#342）。写法清单在 tests/shell-reading.test.mjs，那里拿真的 bash、zsh 对。

// heredoc 的开头：<<EOF、<<-EOF、<<'PR-BODY'、<<\EOF；<<< 是 here-string
const HEREDOC = /<<(-?)[ \t]*((?:\\.|'[^'\n]*'|"[^"\n]*"|[^\s;&|<>()'"\\`#])(?:\\.|'[^'\n]*'|"[^"\n]*"|[^\s;&|<>()'"\\`])*)/y;
const unquote = w => w.replace(/\\(.)|'([^']*)'|"([^"]*)"/g, (_, a, b, c) => a ?? b ?? c);
// 这截里还没有命令名：空的，或者只有 if、then、赋值、time 这些
const leads = text => !stripWrappers(tokenize(text)).length;

// 从 i 起读 shell 代码，读到末尾；one 为真时只读从 i 开始的那一对引号或括号，返回它收尾的位置，没收尾的返回末尾。
// into.cuts 收注释和行尾接着写的反斜杠，into.docs 收 heredoc，都带着要挖掉的起止位置；into.lines 是每行内容在哪几处。
// into.doubt：读到了 bash 和 zsh 正好相反的写法，或者读完还没收尾，多半是哪里读错了。调用方碰到它就整条粗切着再看一遍
function read(s, i, into = {}, one = false) {
  const levels = []; // 套着的双引号、反引号、圆括号、${，一层一个
  const waiting = []; // 这一行开了头、正文在下一行的 heredoc
  let note = 1; // # 写在这里是不是注释：1 是，0 不是，2 说不准
  let at = i; // 当前这条命令从哪里开始
  for (; i < s.length; i++) {
    const ch = s[i];
    const top = levels.at(-1);
    if (ch === '\\') {
      if (s[++i] === '\n') into.cuts?.push([i - 1, i + 1]); // 接着写：连同换行一起去掉，前后不断开
      else note = 0;
      continue;
    }
    const next = ch === '$' ? s[i + 1] : '';
    const was = note;
    const quoted = top?.kind === '"' || (top?.kind === '{' && top.quoted);
    let shut = false; // 刚收掉一对
    note = Number(ch === ' ' || ch === '\t');
    if (next === '(') {
      levels.push({ kind: '(', at });
      note = 1;
      at = ++i + 1;
    } else if (next === '{') {
      levels.push({ kind: '{', quoted });
      i++;
    } else if (ch === '`') {
      const k = levels.findLastIndex(l => l.kind === ch); // 里面的括号没配对也一样收
      shut = k >= 0;
      if (shut) levels.splice(k);
      else levels.push({ kind: ch });
      if (!shut) [note, at] = [1, i + 1];
    } else if (ch === '"' || (ch === '}' && top?.kind === '{')) {
      shut = ch === '}' || top?.kind === ch;
      if (shut) levels.pop();
      else levels.push({ kind: ch });
    } else if (quoted) continue; // 双引号里别的都是普通文字，"${x:-it's}" 里的单引号也是
    else if (ch === "'" || next === "'") {
      const from = i;
      i = closeSingle(s, i);
      shut = i < s.length;
      into.doubt ||= s.slice(from, i).includes('`') && levels.some(l => l.kind === '`'); // 真 shell 先认反引号，单引号管不住它
    } else if (top?.kind === '{') continue;
    else if (ch === '#' && was) {
      into.doubt ||= was === 2;
      const stops = [s.indexOf('\n', i), levels.some(l => l.kind === '`') ? s.indexOf('`', i) : -1].filter(n => n >= 0);
      const stop = Math.min(s.length, ...stops);
      into.cuts?.push([i, stop]);
      i = stop - 1;
    } else if (ch === '(') {
      levels.push({ kind: ch });
      [note, at] = [2, i + 1];
    } else if (ch === ')') {
      shut = top?.kind === '(' && !top.cases; // 没有配对的、还在 case 里的，是 `模式)`
      if (shut) levels.pop();
      into.doubt ||= Boolean(top?.cases); // bash 3.2 读到 $( ) 里的 `模式)` 就当成收尾
      [note, at] = shut ? [2, top.at ?? i + 1] : [1, i + 1]; // $( ) 出来还在原来那条命令里
    } else if (/[{;&|\n]/.test(ch)) {
      [note, at] = [/[{|]/.test(ch) ? 2 : 1, i + 1];
      if (ch === '\n' && waiting.length) i = passBodies(s, i, waiting.splice(0), into);
    } else if (ch === '<' && s[i + 1] === '<' && into.docs) {
      HEREDOC.lastIndex = i;
      const m = s[i + 2] === '<' ? null : HEREDOC.exec(s);
      if (m) waiting.push({ word: unquote(m[2]), dash: Boolean(m[1]), from: s.lastIndexOf('\n', i) + 1, inside: levels.length > 0 });
      i += m ? m[0].length - 1 : 1;
    } else if (was && top?.kind === '(' && /^(?:case|esac)\b/.test(s.slice(i, i + 5)) && leads(s.slice(at, i))) {
      top.cases = (top.cases ?? 0) + (ch === 'c' ? 1 : -1);
    }
    if (shut && one && !levels.length) return i;
  }
  into.doubt ||= levels.length > 0 || i > s.length; // 走过了头的，是单引号没收尾
  return s.length;
}

// i 指向换行，后面是 docs 的正文：逐段跳过，返回最后一段收尾行的最后一个字符。
// 等不到收尾行的不算 heredoc，比如 $((1<<n)) 里的移位：后面照样是命令，不能当正文吞掉
function passBodies(s, i, docs, into) {
  const line = i;
  for (const { word, dash, from, inside } of docs) {
    const stop = into.lines.get(word)?.find(l => l.from > i && (dash || !l.tabs) && (inside || !l.more));
    if (!stop) continue;
    into.docs.push({ opener: s.slice(from, line), body: s.slice(i + 1, Math.max(stop.from - 1, i + 1)), cut: [i, stop.to] });
    i = stop.to;
  }
  return i > line ? i - 1 : i;
}

// 单引号里没有转义；$'it\'s' 认反斜杠
function closeSingle(s, i) {
  const ansi = s[i] === '$';
  for (let j = i + (ansi ? 2 : 1); j < s.length; j++) {
    if (s[j] === "'") return j;
    if (ansi && s[j] === '\\') j++;
  }
  return s.length;
}

// 从 open（指向 ( 或 `）找到配对的收尾位置；找不到就到末尾
export const closeOf = (s, open) => read(s, open, {}, true);

const without = (s, cuts) => {
  let from = 0;
  const kept = cuts.map(([a, b]) => {
    const part = s.slice(from, a);
    from = b;
    return part;
  });
  return kept.join('') + s.slice(from);
};

// 拆出 heredoc：text 是去掉正文（含收尾行）后的命令，bodies 是每段正文和它的开头那一行。
// 正文是给 cat、python 的输入，不是命令；喂给 shell 的（cat <<EOF | bash、bash <<EOF）由调用方自己再判断。
export function splitHeredocs(command) {
  const s = String(command || '');
  if (!s.includes('<<')) return { text: s, bodies: [] };
  const lines = new Map();
  let from = 0;
  for (const line of s.split('\n')) {
    // 写在 $( ) 里的，收尾那行后面可以紧跟 )
    for (const end of new Set([line.length, line.indexOf(')')])) {
      if (end < 0) continue;
      const text = line.slice(0, end).replace(/^\t+/, '');
      if (!lines.has(text)) lines.set(text, []);
      lines.get(text).push({ from, to: from + end, tabs: line.startsWith('\t'), more: end < line.length });
    }
    from += line.length + 1;
  }
  const seen = { docs: [], lines };
  read(s, 0, seen);
  // 拿不准的一段都不挖；末尾补一个收不了尾的括号，让 flow 也按拿不准的办
  const text = seen.doubt ? `${s}\n(` : without(s, seen.docs.map(d => d.cut));
  return { text, bodies: seen.docs.map(({ opener, body }) => ({ opener, body })) };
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
// 拿不准的，再不管引号、按换行和分隔符粗切一遍，多出来的接在最后。只会多交、不会少交：少交一段，后面的钩子就整段看不见
export function flow(command) {
  const s = String(command || '');
  const seen = { cuts: [] };
  read(s, 0, seen);
  const events = split(without(s, seen.cuts));
  const known = new Set(events.map(e => e.seg));
  const rough = seen.doubt ? s.split(/[\n;&|(){}`]+/).map(seg => seg.trim()) : [];
  for (const seg of new Set(rough)) if (seg && !known.has(seg)) events.push({ type: 'cmd', seg, op: ';', next: '', bg: false, depth: 0 });
  return events;
}

// 引号、反引号、$( )、${ } 整段跳过，不在里面切
const SPAN = /['"`]|\$['({]/y;
function split(command) {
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
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    SPAN.lastIndex = i;
    const end = ch === '\\' ? i + 1 : SPAN.test(command) ? read(command, i, {}, true) : -1;
    if (end >= 0) {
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
