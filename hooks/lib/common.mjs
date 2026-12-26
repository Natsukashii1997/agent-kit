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

// 引号、转义、注释、括号、heredoc 的认法只写在 read 一处。以前几处各认各的，总有一种写法让某一处认错，
// 后面几行命令整段藏起来，哪个钩子都看不见（#342）。
// 只有常见写法才算读得准。bash、zsh 读法不一的，这里读得不细的，一律记 into.doubt，由 flow 不管引号再粗切一遍：
// 宁可多拦，不照着怪写法一种种补。tests/shell-reading.test.mjs 随机拼写法，拿真的 bash、zsh 当裁判。

// heredoc 的开头：<<EOF、<<-EOF、<<'PR-BODY'、<<\EOF。收尾词写得更怪的，算拿不准
const HEREDOC = /<<(-?)[ \t]*(?:\\?([\w.-]+)|'([^'\n\\]+)'|"([^"\n\\$`]+)")(?=[ \t\n;&|<>)]|$)/y;
const SEPARATOR = /[;&|(){}\n]/;

// 从 i 起读 shell 代码，读到末尾；one 为真时只读从 i 开始的那一对引号或括号，返回它收尾的位置，没收尾的返回末尾。
// into 里给了哪个就记哪个：cuts 是注释和行尾接着写的反斜杠，docs 是 heredoc，都带着要挖掉的起止位置；
// seps 是分隔符的位置，引号、$( … )、${ … }、` … ` 里面的不算；subs 是最外层的 $( … )、` … ` 里面那一截的起止。
// 读完记下 rest：没收尾的 $(、(、` 里最里面那一层从哪开始
function read(s, i, into = {}, one = false) {
  const levels = []; // 套着的双引号、反引号、圆括号、${，一层一个
  const waiting = []; // 这一行开了头、正文在下一行的 heredoc
  let tick = -1; // 正开着的反引号是第几层；没开是 -1
  let note = 1; // # 写在这里是不是注释：1 是，0 不是，2 说不准
  const keep = (from, to, escaped) => { // 收掉一处替换：里面套着的先收掉、已经记过，去掉
    while (into.subs?.at(-1)?.[0] > from) into.subs.pop();
    if (from) into.subs?.push([from, to, escaped]);
  };
  for (; i < s.length; i++) {
    if (into.docs && into.doubt) return s.length; // 拿不准就一段正文都不挖，不用往下读了
    const ch = s[i];
    const top = levels.at(-1);
    if (ch === '\\') {
      if (s[++i] === '\n') into.cuts?.push([i - 1, i + 1]); // 接着写：连同换行一起去掉，前后不断开
      else note = 0;
      continue;
    }
    const next = ch === '$' ? s[i + 1] : '';
    const was = note;
    let shut = false; // 刚收掉一对
    note = Number(ch === ' ' || ch === '\t');
    // $[ … ] 是老式算术；反引号里的引号，shell 先去掉一层转义再读；${ … } 里的单引号，在不在双引号里读法不同；
    // 数组里有分隔符是语法错，老的 bash 报完错接着跑下一行
    into.doubt ||= next === '[' || (tick >= 0 && /['"]/.test(ch)) || (top?.kind === '{' && /['\n]/.test(ch)) || (top?.kind === '=(' && /[;&|<>]/.test(ch));
    if (next === '$') i++; // $$ 是进程号，跟后面的引号、括号不相干
    else if (next === '(' || next === '{') {
      levels.push({ kind: next, from: i + 2 });
      note = Number(next === '(');
      i++;
    } else if (ch === '`' && into.subs) { // 要拿出来接着看的：配对不管里面的引号，拿出来先去掉一层转义，和 shell 一样
      const from = i + 1;
      i = closeTick(s, i);
      if (i < s.length) keep(from, i, top?.kind === '"' ? /\\([$`\\"])/g : /\\([$`\\])/g);
    } else if (ch === '`') {
      shut = tick >= 0;
      if (shut) levels.splice(tick); // 里面没收尾的跟着一起收掉
      tick = shut ? -1 : levels.push({ kind: ch, at: i + 1 }) - 1;
    } else if (ch === '"' || (ch === '}' && top?.kind === '{')) {
      shut = ch === '}' || top?.kind === ch;
      if (shut) levels.pop();
      else levels.push({ kind: ch });
    } else if (top?.kind === '"') continue; // 双引号里别的都是普通文字
    else if (ch === "'" || next === "'") {
      i = closeSingle(s, i);
      shut = i < s.length;
    } else if (top?.kind === '{') continue;
    else if (ch === '#' && was) {
      let stop = i;
      while (stop < s.length && s[stop] !== '\n' && !(tick >= 0 && s[stop] === '`')) stop++; // 反引号里的注释到收尾的反引号为止
      into.doubt ||= was === 2 || (levels.length > 0 && /['"`()\\]/.test(s.slice(i, stop + 1))); // bash 3.2 不认 $( ) 里的注释
      into.cuts?.push([i, stop]);
      i = stop - 1;
    } else {
      const open = !top || top.open; // 外面没有引号、$( 这些
      if (open && SEPARATOR.test(ch)) into.seps?.push(i);
      if (ch === '(') {
        levels.push({ kind: was || /[<>]/.test(s[i - 1]) ? '(' : '=(', open, at: i + 1 }); // '=(' 是紧贴着字的：数组、函数、通配
        note = 1;
      } else if (ch === ')') {
        shut = /\($/.test(top?.kind); // 没有配对的，是 case 的 `模式)`
        if (shut) keep(levels.pop().from, i);
        note = shut ? 2 : 1;
      } else if (/[{;&|\n]/.test(ch)) {
        note = /[{|]/.test(ch) ? 2 : 1;
        if (ch === '\n' && waiting.length) i = passBodies(s, i, waiting.splice(0), levels, into);
      } else if (into.docs && ch === '<' && s[i + 1] === '<') {
        HEREDOC.lastIndex = i;
        const m = s[i + 2] === '<' ? ['<<<'] : HEREDOC.exec(s); // <<< 是 here-string
        into.doubt ||= !m;
        if (m?.length > 1) waiting.push({ word: m[2] ?? m[3] ?? m[4], dash: Boolean(m[1]), from: s.lastIndexOf('\n', i) + 1, top });
        i += (m?.[0].length ?? 2) - 1;
      } else if (was && top?.kind === '(' && s.startsWith('case', i)) into.doubt = true; // 里面的 `模式)` 会被当成收尾
    }
    if (shut && one && !levels.length) return i;
  }
  into.doubt ||= levels.length > 0 || waiting.length > 0 || i > s.length; // 走过了头的，是单引号没收尾
  const left = levels.findLast(l => /[(`]/.test(l.kind));
  into.rest = left?.from ?? left?.at;
  return s.length;
}

// i 指向换行，后面是 docs 的正文：逐段跳过，返回最后一段收尾行的最后一个字符。
// 开头所在的括号这时已经收掉了的，等不到收尾行的，都拿不准：后面照样是命令，不能当正文吞掉
function passBodies(s, i, docs, levels, into) {
  const opener = i;
  for (const { word, dash, from, top } of docs) {
    let start = i + 1;
    let end = i;
    for (let line; line !== word; ) {
      if (end === s.length || (top && !levels.includes(top))) {
        into.doubt = true;
        return i;
      }
      start = end + 1;
      end = s.indexOf('\n', start) < 0 ? s.length : s.indexOf('\n', start);
      line = s.slice(start, end);
      if (dash) line = line.replace(/^\t+/, '');
      into.doubt ||= levels.length > 0 && line.startsWith(word) && /[)`]/.test(line[word.length]); // $( … ) 里写成 `EOF)` 的，bash 3.2 当收尾，zsh 不当
    }
    into.docs.push({ opener: s.slice(from, opener), body: s.slice(i + 1, Math.max(start - 1, i + 1)), cut: [i, end] });
    i = end;
  }
  return i - 1;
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

// i 指向反引号，返回下一个没转义的反引号在哪
function closeTick(s, i) {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '`') return j;
    if (s[j] === '\\') j++;
  }
  return s.length;
}

// 从 open（指向 ( 或 `）找到配对的收尾位置；找不到就到末尾
export const closeOf = (s, open) => read(s, open, {}, true);

// 把 $( … ) 和 ` … ` 整段换成一个占位词，免得里面的词被当成外面那条命令的参数
export function blankSubst(seg, mark = '_') {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    if ((seg[i] === '$' && seg[i + 1] === '(') || seg[i] === '`') {
      i = closeOf(seg, seg[i] === '`' ? i : i + 1);
      out += mark;
    } else out += seg[i];
  }
  return out;
}

// 最外层的 $( … ) 和 ` … ` 里面的命令，再往里的由调用方接着看
export function substitutions(s) {
  const seen = { subs: [] };
  read(s, 0, seen);
  return seen.subs.map(([from, to, escaped]) => (escaped ? s.slice(from, to).replace(escaped, '$1') : s.slice(from, to)));
}

// 没收尾的 $(、(、` 里面那一截，取最里层的；都收了尾是空串。heredoc 的开头行常常只有半截：`out=$(bash <<'EOF' 2>&1` 要从 bash 起才读得准
export function unclosed(s) {
  const seen = {};
  read(s, 0, seen);
  return seen.rest ? s.slice(seen.rest) : '';
}

// heredoc 的收尾词没加引号时，正文里的 $( … ) 和 ` … ` 照样执行：整处原样交出来，读不准的由 flow 粗切。
// 引号在正文里是普通字，所以不能把正文整段交给 read
export function heredocSubstitutions({ opener, body }) {
  const out = [];
  for (let i = /<<-?[ \t]*[\w.-]/.test(opener) ? 0 : body.length; i < body.length; i++) {
    if (body[i] === '\\') i++;
    else if (body[i] === '`' || (body[i] === '$' && body[i + 1] === '(')) {
      const end = (body[i] === '`' ? closeTick : closeOf)(body, i);
      out.push(body.slice(i, end + 1));
      i = end;
    }
  }
  return out;
}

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
  const seen = { docs: [] };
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
const plainAmp = (s, i) => s[i] === '&' && (s[i - 1] === '>' || s[i + 1] === '>'); // 2>&1、&> 里的 & 不是分隔符

// 同样切段，另外交出每一段在哪一层：{ type: 'cmd', seg, op, depth } 和 { type: 'open' | 'branch' | 'close', kind }。
// op 是这一段前面的分隔符（开头是空串），next 是后面的（结尾是空串）；kind 是 '('、'{'、'ctl'（if / for / while / until）或 'case'。
// `|&` 就是管道，op / next 一律记成 `|`。bg：这一段所在的整串（a && b || c &）放到后台跑，里面改的目录和变量带不出来。
// branch 是换到另一个分支：else、elif，和 case 的每个 `模式)`。through 表示上一个分支以 ;& 或 ;;& 结尾，会接着往下跑。
// 在一层里面执行的命令不一定真执行过：循环可能一次不跑，条件可能不成立，子 shell 里改的变量和目录不带出来（#270 审查 P1-01、P1-02）。
// 拿不准的，粗切出来的接在最后。只会多交、不会少交：少交一段，后面的钩子就整段看不见
export function flow(command) {
  const s = String(command || '');
  const seen = { cuts: [] };
  read(s, 0, seen);
  const text = without(s, seen.cuts);
  seen.seps = [];
  read(text, 0, seen);
  const events = split(text, seen.seps);
  if (!seen.doubt) return events;
  const known = new Set(events.map(e => e.seg));
  for (const seg of rough(s)) if (seg && !known.has(seg)) events.push({ type: 'cmd', seg, op: ';', next: '', bg: false, depth: 0 });
  return events;
}

// 不管引号、括号、注释，每个分隔符后面都当成一条命令的开头，前面剩半截引号的去掉；再从每个 git、gh、rm（只看前 200 处，再多就慢了）起，
// 认着引号切一遍。行尾反斜杠接着写的，接上和不接各算一遍：注释里的反斜杠不接行。
// 后一种里的 $( … ) 换成占位词：有的钩子会往里一层层看，这些片段又互相重叠，层层相乘会跑不完
const HEAD = /(?<![\w.-])(?:git|gh|rm)(?=\s)/g;
function rough(s) {
  const out = new Set();
  for (const text of new Set([s, s.replaceAll('\\\n', '')])) {
    for (const seg of text.split(/[;&|(){}\n`]+/)) out.add(seg.replace(/^[^\s'"]*['"]\s+/, '').trim());
    for (const { index } of [...text.matchAll(HEAD)].slice(0, 200)) {
      const rest = text.slice(index, index + 2000);
      const found = { seps: [] };
      read(rest, 0, found);
      out.add(blankSubst(rest.slice(0, found.seps.find(i => !plainAmp(rest, i)))).trim());
    }
  }
  return out;
}

function split(s, seps) {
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
  const flush = text => {
    const seg = text.trim();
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
  let from = 0;
  for (const i of seps) {
    if (i < from || plainAmp(s, i)) continue; // 小于 from 的，是 &&、;; 的第二个字
    const ch = s[i];
    const flushed = flush(s.slice(from, i));
    from = i + 1;
    if (ch === '\n' && !flushed && ['&&', '||', '|'].includes(op)) continue; // `a &&` 换行接着写，还是同一串
    const inCase = stack.at(-1) === 'case';
    op = (ch === '|' || ch === '&') && s[i + 1] === ch ? ch + ch : ch;
    if (op.length > 1 || (op === '|' && s[i + 1] === '&')) from++;
    if (flushed) last.next = op;
    if (op === '&') for (const e of list) e.bg = true;
    if (op === '&' || op === ';' || op === '\n') list = [];
    if (inCase && ch === ';' && /[;&]/.test(s[i + 1] ?? '')) {
      // ;;、;&、;;& 结束一个分支
      const end = /^;(?:;&|;|&)/.exec(s.slice(i, i + 3))[0];
      from = i + end.length;
      [pattern, through] = [true, end !== ';;'];
    } else if (inCase && pattern && ch === '(') continue; // 模式前面可以带一个左括号：`(a) …`
    else if (inCase && pattern && ch === ')') {
      events.push({ type: 'branch', kind: 'case', through });
      [pattern, through] = [false, false];
    } else if (ch === '(' || ch === '{') open(ch);
    else if (ch === ')') close('(');
    else if (ch === '}') close('{');
  }
  flush(s.slice(from));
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

// 照 shell 的规矩拆成参数：反斜杠、$'…' 都认，没加引号的重定向连同目标去掉；$( … )、` … `、${ … }、$x 不展开，原样留着。
// bare 是去掉这些以后剩下的字：它们展开出来可能是空的，`${x}git push` 执行的就是 git
const REDIRECT = /(?:&>>?|<<<|<<-?|<>|>>|[<>])&?/y;
const VARIABLE = /\$(?:[=~^]*(?:[A-Za-z_]\w*|\d)|[@*#?!$-])/y;
const matchAt = (re, s, i) => ((re.lastIndex = i), re.exec(s)?.[0]);
function words(seg) {
  const out = [];
  let cur = null;
  let at = 0; // 正在看的字从哪开始
  let quoted = false; // 在双引号里
  let target = false; // 下一个词是重定向的目标
  const add = (text, bare = text) => {
    cur ??= { text: '', bare: '', at };
    cur.text += text;
    cur.bare += bare;
  };
  const end = () => {
    if (cur && !target) out.push(cur);
    if (cur) target = false;
    cur = null;
  };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    const next = seg[i + 1];
    let found;
    at = i;
    if (ch === '\\') {
      i++;
      if (next !== undefined && next !== '\n') add(quoted && !/[$`"\\]/.test(next) ? ch + next : next);
    } else if (ch === '"') {
      quoted = !quoted;
      add('');
    } else if (ch === '`' || (ch === '$' && (next === '(' || next === '{'))) {
      const stop = closeOf(seg, i);
      add(seg.slice(i, stop + 1), '');
      i = stop;
    } else if (ch === '$' && (found = matchAt(VARIABLE, seg, i))) {
      add(found, '');
      i += found.length - 1;
    } else if (quoted) add(ch);
    else if (ch === "'" || (ch === '$' && next === "'")) {
      const stop = closeSingle(seg, i);
      add(ch === "'" ? seg.slice(i + 1, stop) : seg.slice(i + 2, stop).replace(/\\(.)/gs, (_, c) => ({ n: '\n', t: '\t' })[c] ?? c));
      i = stop;
    } else if (/[ \t\n]/.test(ch)) end();
    else if ((found = matchAt(REDIRECT, seg, i)) && i + found.length < seg.length) { // 落在末尾的是 <( … )、>( … )，切掉了括号，算参数
      if (cur && !/^\d$/.test(seg.slice(cur.at, i))) end(); // 紧贴着的一位数字是文件描述符，不是参数；加了引号就是参数
      cur = null;
      target = true;
      i += found.length - 1;
    } else add(ch);
  }
  end();
  return out;
}

// 一段命令执行的是什么，两种读法都给，一样的只给一份。先是 tokenize 那种：不认反斜杠，把重定向也当参数。读得不准，但守授权的钩子
// 靠它拦下的，换了读法也得照旧拦下。后一种照 shell 的规矩读，命令名前面的变量、`!`、zsh 的 `=`、coproc 一并去掉（#344）
export function readings(seg) {
  const old = stripWrappers(tokenize(seg));
  const all = words(seg);
  let i = 0;
  let name = '';
  while (!name && i < all.length) {
    const some = all.slice(i, i + 99).map(w => w.text); // 一次剥一截：变量和包装交替写几万个时，不用反复抄整段
    const left = stripWrappers(some).length;
    i += some.length - left;
    if (left) name = all[i++].bare.replace(/^[!=]+|^coproc$/g, '');
  }
  const now = name ? [name, ...all.slice(i).map(w => w.text)] : [];
  return JSON.stringify(old) === JSON.stringify(now) ? [now] : [old, now];
}

// 同样的参数只算一次。钩子一层层往里看时，同一处会从几条路走到
export const once = fn => {
  const known = new Map();
  return (...args) => {
    const key = JSON.stringify(args);
    if (!known.has(key)) known.set(key, fn(...args));
    return known.get(key);
  };
};

// 一轮的开头：不是工具结果的 user 记录（文字、图片、附件都算）
export function isTurnStart(d) {
  // 压缩摘要和只给人看的记录是应用合成的 user 记录，不是新一轮（和 tools/owner-wait.mjs 的 turnOpener 同一口径）
  if (d?.type !== 'user' || d.isSidechain || d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return false;
  const c = d.message?.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.length > 0 && c.some(x => x?.type !== 'tool_result');
}
