// 脚本不许在后台启动用户日常用的正式版 Chrome（全局坑 G-55，agent-kit#340）。
// 后台实例会被 macOS 登记成用户在用的 Chrome；它正要退出时用户点 Chrome，系统把打开请求发给它，弹「应用程序"Google Chrome"已不能再打开」。
//
// 三处共用这一份判断：写文件和执行命令时由 lessons-remind.mjs 拦（Claude、Codex 都挂了它），推送前由 git-hooks/check-rules.mjs 的 chrome 规则拦。
// 只认启动的写法；查进程、识别应用、在前台打开网页（open -a "Google Chrome" <网址>）都不拦。
// 有意要用正式版的，在同一行写明「正式版 Chrome：<理由>，常浩 YYYY-MM-DD 批准」。
import fs from 'node:fs';
import path from 'node:path';
import { splitHeredocs } from './common.mjs';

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

// 命令开头是这些的，路径只是被查找或提到，不是启动
const MENTION = /^\s*(?:(?:sudo|command|time)\s+)*(?:echo|printf|git|gh|grep|egrep|rg|ugrep|ps|pgrep|pkill|ls|stat|file|find|mdfind|mdls|codesign|spctl|xattr|defaults|log|awk|sed|cat|head|tail|jq|diff)\b/;

function badCommand(command) {
  const { text, bodies } = splitHeredocs(command);
  for (const { opener, body } of bodies) {
    // 提交说明、issue 正文，写进文档的，都是说明文字
    if (/^\s*(?:git|gh)\b/.test(opener) || /\.(?:md|txt|json|html)["']?(?:\s|$)/.test(opener)) continue;
    const line = LAUNCH.test(body) && badLine(body);
    if (line) return line;
  }
  // 逐行看；续行（行尾反斜杠）先接上
  const lines = text.replace(/\\\n/g, ' ').split('\n');
  const starts = lines.filter(l => !APPROVED.test(l) && !l.trimStart().startsWith('#') && !MENTION.test(l));
  // 路径先存进变量、下一行再用，也算：整条命令里有启动参数或启动代码就拦
  if (!starts.some(l => LAUNCH.test(l) || CHANNEL.test(l))) return null;
  return starts.find(l => BINARY.test(l) || CHANNEL.test(l) || (OPEN_APP.test(l) && HEADLESS.test(l))) ?? null;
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
