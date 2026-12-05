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

// 全局暂停自主执行的开关（#211）：状态目录里的 autonomy.paused，内容是「时间 原因」。
// 在就返回里面的说明（空文件返回空串），确实不存在返回 null。那个位置有东西但读不出（权限变了、成了目录、
// 被换成指向空处的符号链接、状态目录本身成了文件）时没法确认有没有暂停，按暂停处理，返回一句说明：
// 紧急开关宁可多拦，不能读失败就放行。guard-git 据此拦落地动作，wrapup-guard 据此拦「代你定」。
export const PAUSE_FILE = 'autonomy.paused';
export function pauseNote(dir = stateDir()) {
  const file = path.join(dir, PAUSE_FILE);
  const broken = err => `暂停开关读不出（${err}），没法确认有没有暂停，按暂停处理`;
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT') return broken(err.code || err.message);
  }
  // 读到 ENOENT：往上找最近一个确实存在的路径。它是正常目录，才说明开关确实不在；
  // 是指向空处的符号链接（开关本身或状态目录被换成了空链接）、或不是目录，说明路径坏了，按暂停算
  for (let p = path.resolve(file); ; p = path.dirname(p)) {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      if (p === path.dirname(p)) return null;
      continue;
    }
    if (p === path.resolve(file)) return broken('开关是指向空处的符号链接');
    if (st.isSymbolicLink()) {
      try {
        if (fs.statSync(p).isDirectory()) return null;
      } catch {}
      return broken(`${p} 是指向空处的符号链接`);
    }
    return st.isDirectory() ? null : broken(`${p} 不是目录`);
  }
}

export function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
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
  if (pending.length) bodies.push({ opener: pending[0].opener, body: cur.join('\n') });
  return { text: out.join('\n'), bodies };
}

export const stripHeredocBodies = command => splitHeredocs(command).text;

// 按 shell 分隔符（; 换行 | & && || 括号）切成几段命令。引号里的分隔符不切，
// $( … )、${ … }、` … ` 整段算在当前这个词里，不在里面切；否则提交说明、python -c "a; b" 里的内容会被当成命令。
export function segments(command) {
  command = String(command || '');
  const segs = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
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
      segs.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  segs.push(cur);
  return segs.map(s => s.trim()).filter(Boolean);
}

// 从 open（指向 ( { 或 `）找到配对的收尾位置；找不到就到末尾。
// 引号里的括号不算（$(printf ')'; x) 的第一个 ) 是文字），反斜杠转义的不算，里面再套的 $( … ) 和 ` … ` 整段跳过。
export function closeOf(s, open) {
  const o = s[open];
  if (o === '`') {
    for (let j = open + 1; j < s.length; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === '`') return j;
    }
    return s.length - 1;
  }
  const c = o === '(' ? ')' : '}';
  let depth = 0;
  let quote = null;
  for (let j = open; j < s.length; j++) {
    const ch = s[j];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      j++;
      continue;
    }
    if (ch === '`') {
      j = closeOf(s, j);
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '$' && (s[j + 1] === '(' || s[j + 1] === '{')) j = closeOf(s, j + 1);
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === o) depth++;
    else if (ch === c && --depth === 0) return j;
  }
  return s.length - 1;
}

// 粗略的 shell 分词：认单引号、双引号和反斜杠转义（a\ b 是一个词），不展开变量。
export function tokenize(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let has = false;
  const s = String(segment || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && '"\\$`'.includes(s[i + 1] ?? ' ')) cur += s[++i];
      else cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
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

// 一段命令里会先被 shell 执行的命令替换：$( … ) 和 ` … ` 里面的内容。单引号里的是文字，不算；双引号里的照样执行。
export function substitutions(segment) {
  const s = String(segment || '');
  const out = [];
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    // 单引号里反斜杠也只是文字（'foo\' 到第二个单引号就结束了），先看单引号再看转义
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') quote = quote ? null : '"';
    else if (ch === "'" && !quote) quote = "'";
    else if ((ch === '$' && s[i + 1] === '(') || ch === '`') {
      const open = ch === '`' ? i : i + 1;
      const end = closeOf(s, open);
      out.push(s.slice(open + 1, s[end] === (ch === '`' ? '`' : ')') ? end : end + 1));
      i = end;
    }
  }
  return out;
}

// 去掉开头的环境变量赋值（FOO=bar）和常见包装命令（timeout 30、nohup、command、sudo 等）。包装命令写成绝对路径（/usr/bin/env）也认。
export function stripWrappers(tokens) {
  const t = [...tokens];
  for (;;) {
    if (!t.length) return t;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) {
      t.shift();
      continue;
    }
    const w = path.basename(t[0]);
    if (['nohup', 'command', 'builtin', 'noglob', 'time', 'sudo', 'exec'].includes(w)) {
      t.shift();
      continue;
    }
    if (w === 'env') {
      t.shift();
      while (t.length && (/^-/.test(t[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]))) {
        const opt = t.shift();
        if (opt === '-u' || opt === '--unset' || opt === '-C' || opt === '--chdir') t.shift();
      }
      continue;
    }
    if (w === 'timeout' || w === 'nice') {
      t.shift();
      while (t.length && /^-|^\d/.test(t[0])) t.shift();
      continue;
    }
    return t;
  }
}
