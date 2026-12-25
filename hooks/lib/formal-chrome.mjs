// 脚本不许在后台启动用户日常用的正式版 Chrome（全局坑 G-55，agent-kit#340）。
// 后台实例会被 macOS 登记成用户在用的 Chrome；它正要退出时用户点 Chrome，系统把打开请求发给它，弹「应用程序"Google Chrome"已不能再打开」。
//
// 三处共用这一份判断：写文件和执行命令时由 lessons-remind.mjs 拦（Claude、Codex 都挂了它），推送前由 git-hooks/check-rules.mjs 的 chrome 规则拦。
// 只认启动的写法；查进程、识别应用、在前台打开网页（open -a "Google Chrome" <网址>）都不拦。
// 有意要用正式版的，在同一行写明「正式版 Chrome：<理由>，常浩 YYYY-MM-DD 批准」。
import fs from 'node:fs';
import path from 'node:path';
import { closeOf, segments, splitHeredocs, stripWrappers, tokenize } from './common.mjs';

const S = String.raw`(?:\\?\s|\\\\ )`; // 路径里的空格，可能带反斜杠转义
const BINARY = new RegExp(`/Applications/Google${S}Chrome\\.app/Contents/MacOS/Google${S}Chrome(?![\\w ]*for Testing)`);
const CHANNEL = /\bchannel["'`]?\s*[:=]\s*["'`]chrome["'`]|--(?:browser-)?channel[= ]["']?chrome(?![\w-])/;
const OPEN_APP = new RegExp(`\\bopen\\s[^\\n;|&]*-\\w*a\\s*["']?(?:/Applications/)?Google${S}Chrome\\b`);
const HEADLESS = /--(?:headless|remote-debugging-(?:port|pipe)|screenshot|print-to-pdf|dump-dom)\b/;
const APPROVED = /正式版 Chrome[：:].*常浩\s*\d{4}-\d{2}-\d{2}\s*批准/;
// 写启动代码时会出现的词：内联代码、heredoc 里只提到路径（如说明文字）不拦
const LAUNCH = new RegExp(`${HEADLESS.source}|\\b(?:spawn|execFile|exec|launch|launchPersistentContext|Popen|subprocess|executablePath|executable_path|connectOverCDP)\\b`, 'i');

export const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|sh|zsh|bash|command|rb|swift|go|rs|php|pl|applescript|plist)$/i;

export const REASON = '不要在后台启动用户日常用的正式版 Chrome（全局坑 G-55）：macOS 会把它当成用户在用的 Chrome，用户点图标时弹「已不能再打开」。'
  + '改用 chrome-headless-shell：找 `~/Library/Caches/ms-playwright/chromium_headless_shell-<版本>/` 下版本号最大的，没有就先跑 `npx playwright install chromium-headless-shell`；'
  + '用 Playwright 的去掉 channel，直接 `chromium.launch()`，提示缺浏览器就把 executablePath 指到上面那个文件。现成写法见 niuma-home 的 scripts/headless-shell.mjs。'
  + '确实要用正式版的，先问常浩，同意后在同一行写「正式版 Chrome：<理由>，常浩 YYYY-MM-DD 批准」';

// 装机自检和体检拿去问钩子的样本，只判断、不执行。路径拆开写，免得本仓库自己的推送检查把它当成真启动
export const PROBE = `"${['/Applications/Google Chrome', 'app/Contents/MacOS/Google Chrome'].join('.')}" --headless=new --screenshot=/tmp/x.png about:blank`;

// 代码里的一行是不是在指定正式版 Chrome 去启动。source 是这个文件的全文：只写了路径时，文件里要有启动代码才算
// （disk-slim 的测试里有这条路径，只是拿来认进程）
export function launchesFormalChrome(line, source = line) {
  if (APPROVED.test(line)) return false;
  return CHANNEL.test(line) || (OPEN_APP.test(line) && HEADLESS.test(line)) || (BINARY.test(line) && LAUNCH.test(source));
}

const badLine = text => String(text ?? '').split('\n').find(l => launchesFormalChrome(l, text)) ?? null;

// 这些命令里出现路径，只是查找、提到或搬动文件，不是启动；ssh 是在别的机器上跑
const MENTION = new Set(('echo printf git gh grep egrep fgrep rg ugrep ps pgrep pkill kill ls stat file find mdfind mdls codesign spctl xattr defaults log awk sed cat head tail jq diff '
  + 'wc sort uniq cut tr tee cd pwd mkdir touch cp mv rm test [ [[ which type true : sleep date exit return read ssh').split(' '));
const DECLARE = new Set(['export', 'local', 'declare', 'typeset', 'readonly']);
const ASSIGN = /^\s*(?:(?:do|then|else|\{|export|local|declare|typeset|readonly|-\w+)\s+)*([A-Za-z_]\w*)\+?=/;

// 一段命令去掉包装以后的词；xargs 看它后面真正要跑的命令
function wordsOf(seg) {
  let t = stripWrappers(tokenize(seg));
  if (t[0] === 'xargs') {
    t = t.slice(1);
    while (t[0]?.startsWith('-')) t = t.slice(/^-[InPLsEJR]$/.test(t[0]) ? 2 : 1);
  }
  return t;
}
const nameOf = words => path.basename(words[0] ?? '');

// 把 $( … ) 和 ` … ` 换成占位词，里面的命令另外拿出来；单引号里的是普通文字，不拆
function splitSubst(seg) {
  let own = '';
  const inner = [];
  let quote = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '\\' && quote !== "'") { own += ch + (seg[++i] ?? ''); continue; }
    if (quote ? ch === quote : ch === '"' || ch === "'") quote = quote ? null : ch;
    else if (quote !== "'" && ((ch === '$' && seg[i + 1] === '(') || ch === '`')) {
      const open = ch === '`' ? i : i + 1;
      const end = closeOf(seg, open);
      inner.push(seg.slice(open + 1, end));
      own += '_';
      i = end;
      continue;
    }
    own += ch;
  }
  return { own, inner };
}

// sed -i、perl -i 就地改文件：只看换上去的新文字，把旧写法换掉的不拦
const replaced = seg => [...seg.matchAll(/\bs([/|#,@~!])(?:\\.|(?!\1).)*\1((?:\\.|(?!\1).)*)\1/g)].map(m => m[2]).join('\n');

// 命令里真会执行的各段：[{ own: 这一段的文字, words }]。只是查找、提到的去掉
function runsIn(text, depth = 0) {
  return segments(text).flatMap(seg => {
    const { own, inner } = splitSubst(seg);
    const words = wordsOf(own);
    const name = nameOf(words);
    const nested = depth < 5 ? inner.flatMap(t => runsIn(t, depth + 1)) : [];
    if (/^(?:sed|perl)$/.test(name) && words.some(w => /^-(?!-)\w*i|^--in-place/.test(w))) return [{ own: replaced(own), words }, ...nested];
    const mention = name.startsWith('#') || (MENTION.has(name) && !(name === 'find' && /\s-(?:exec|execdir|ok|okdir)\s/.test(own)));
    return mention ? nested : [{ own, words }, ...nested];
  });
}

// heredoc 的正文是不是说明文字：交给 git、gh 的（提交说明、issue 正文），写进文档的。
// 只看接 heredoc 的那一段；同一行前面别的命令提到 .html 不算
function isProse(opener) {
  const segs = segments(opener);
  const i = segs.findIndex(s => s.includes('<<'));
  if (/(?:>|\btee\b)[^<>]*\.(?:md|txt|json|html)["']?(?:\s|$)/.test(segs[i] ?? '')) return true;
  const piped = nameOf(wordsOf(segs[i] ?? '')) === 'cat' && !segs[i].includes('>') ? segs[i + 1] : '';
  return [segs[i], piped].some(s => /^(?:git|gh)$/.test(nameOf(wordsOf(s ?? ''))));
}

function badCommand(command) {
  const { text, bodies } = splitHeredocs(command);
  for (const { opener, body } of bodies) {
    const line = !isProse(opener) && LAUNCH.test(body) && badLine(body);
    if (line) return line;
  }
  if (!/Google|channel/.test(text)) return null;
  // 续行（行尾反斜杠）先接上；整行注释、写明批准的那一行不看
  const lines = text.replace(/\\\n/g, ' ').split('\n').filter(l => !APPROVED.test(l) && !l.trimStart().startsWith('#'));
  const runs = runsIn(lines.join('\n'));
  const isAssign = r => !r.words.length || DECLARE.has(r.words[0]);
  const acts = runs.filter(r => !isAssign(r));
  // 路径存进变量：后面真有命令用到这个变量才算；导出的、写在命令前面的（X=路径 node a.mjs），等于交给那条命令去启动
  const users = new Map(); // 变量名 → 用到它的各段
  for (const o of runs) for (const [, name] of o.own.matchAll(/\$\{?([A-Za-z_]\w*)/g)) users.set(name, (users.get(name) ?? new Set()).add(o));
  const used = r => { const by = users.get(ASSIGN.exec(r.own)?.[1]); return Boolean(by) && by.size > (by.has(r) ? 1 : 0); };
  const handed = r => BINARY.test(r.own) && (r.words[0] === 'export' ? acts.length > 0 : !isAssign(r) && ASSIGN.test(r.own) && BINARY.test(r.own.slice(0, r.own.indexOf(r.words[0]))));
  const live = runs.filter(r => !isAssign(r) || handed(r) || used(r));
  const launching = live.some(r => LAUNCH.test(r.own) || CHANNEL.test(r.own));
  return live.find(r => CHANNEL.test(r.own) || (OPEN_APP.test(r.own) && HEADLESS.test(r.own)) || handed(r) || (launching && BINARY.test(r.own)))?.own ?? null;
}

// 文件现在的内容；还没有、读不了的当空的
function readFile(file, cwd) {
  try { return fs.readFileSync(path.resolve(cwd || '.', file), 'utf8'); } catch { return ''; }
}

// Codex 的 apply_patch：只看代码文件里新加的行
function badPatch(patch, cwd) {
  let code = false;
  let source = '';
  for (const line of String(patch).split('\n')) {
    const file = /^\*\*\* (?:Add|Update) File: (.+)$/.exec(line);
    if (file) [code, source] = [CODE_FILE.test(file[1].trim()), `${patch}\n${readFile(file[1].trim(), cwd)}`];
    else if (code && line.startsWith('+') && launchesFormalChrome(line.slice(1), source)) return line.slice(1);
  }
  return null;
}

// 按 hook 输入判断。命中返回那一行，否则 null
export function checkTool(input) {
  const ti = input?.tool_input;
  if (!ti) return null;
  const command = Array.isArray(ti.command) ? ti.command.join('\n') : ti.command;
  if (typeof command === 'string') return /^\*\*\* Begin Patch/m.test(command) ? badPatch(command, input.cwd) : badCommand(command);
  if (typeof ti.patch === 'string' || typeof ti.input === 'string') return badPatch(ti.patch ?? ti.input, input.cwd);
  if (!CODE_FILE.test(path.basename(String(ti.file_path ?? '')))) return null;
  // Edit 只看新文字：旧文字里本来就有、这次没动的不拦，免得改同一段别的地方也过不去
  const edits = Array.isArray(ti.edits) ? ti.edits : [ti];
  const source = [...edits.map(e => e.new_string ?? e.content ?? ''), typeof ti.content === 'string' ? '' : readFile(ti.file_path, input.cwd)].join('\n');
  for (const e of edits) {
    const before = new Set(String(e.old_string ?? '').split('\n').map(l => l.trim()));
    const line = String(e.new_string ?? e.content ?? '').split('\n').find(l => launchesFormalChrome(l, source) && !before.has(l.trim()));
    if (line) return line;
  }
  return null;
}
