// 执行命令、发网页那一刻就认得出来的坑：一条一项，Claude 和 Codex 共用（agent-kit#342）。
// hooks/lessons-remind.mjs 在执行前逐项过一遍，命中就拦下，说清怎么改。以前这些是 LESSONS.md 里的卡片，靠关键词提醒：
// 提醒和命令结果一起回到模型，命令已经跑完了，拦不住当下那一次（2026-12-25 查了 629 条，条条如此）。
//
// 每项的真实错误样本和照着改的写法在 tests/fixtures/pitfalls.json，tests/pitfalls.test.mjs 逐项真跑，没有样本的测试会红。
// 认不准的一律放行：误拦一次就打断一次活。目录、变量推不出来的，当认不准。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkEnv, checkKill, reasonFor } from '../bash-precheck.mjs';
import { REASON as CHROME_REASON, checkTool as checkChrome } from './formal-chrome.mjs';
import { RUNS_CODE, absolute, checkout, inOrder, inside, isScratch, nearby, sources, writing, writtenBy } from './writing.mjs';

const KIT = path.join(os.homedir(), 'Documents/ChatGPT/个人/work/agent-kit');
const HOUR = 3600;

const GIT_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
function gitCall({ words, dir }) {
  if (path.basename(words[0] ?? '') !== 'git') return null;
  let i = 1;
  let at = dir;
  while (words[i]?.startsWith('-')) {
    if (words[i] === '-C' && words[i + 1]) at = absolute(words[i + 1], at);
    i += GIT_VALUE.has(words[i]) ? 2 : 1;
  }
  return { sub: words[i], args: words.slice(i + 1), dir: at };
}

const EVERYTHING = ['.', ':/', '*'];
const isBroadAdd = ({ sub, args }) =>
  sub === 'add'
    ? !args.some(a => a === '-n' || a === '--dry-run') && args.some(a => ['-A', '--all', '-u', '--update', ...EVERYTHING].includes(a)) && args.every(a => a.startsWith('-') || EVERYTHING.includes(a))
    : sub === 'commit' && args.some(a => a === '--all' || /^-[^-mFCct]*a/.test(a));

const isBareStash = ({ sub, args: [verb, ...rest] }) => {
  if (sub !== 'stash') return false;
  if (verb === 'clear') return true;
  if (['pop', 'apply', 'drop'].includes(verb)) return rest.every(a => a.startsWith('-'));
  if (!verb || verb.startsWith('-') || verb === 'push') return ![verb, ...rest].some(a => /^(?:-\w*m|--message)/.test(a ?? ''));
  return verb === 'save' && rest.every(a => a.startsWith('-'));
};

// 「改坏、测、还原」写在一条命令里，返回被改的那个文件；在副本、临时目录里改的不算。
// 按先后记账：同一个文件改过、改过之后测过，才轮到还原。前面先改了别的、先跑过测试，都不影响（#343 审查 P1-02）。
// 认四种还原：备份拷回原处；拿临时目录里的一份盖掉刚改过的；git checkout / restore；sed、perl 再改一次正好改回去
const TESTS = /(?:^|\s)--test(?:[\s=]|$)|\btest\.sh\b|\b(?:npm|pnpm|yarn|bun|cargo|swift|go|make)\s+(?:(?:--prefix|--dir|--cwd|--filter|-C|-w|-F)\s+\S+\s+|-\S+\s+)*(?:run\s+)?(?:-\S+\s+)*test\b|\b(?:pytest|unittest|vitest|jest|playwright test)\b/;
const SUBST = /(?:^|[^\w\\])s([|/#,@!%~:])((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1/s;
const plain = x => x.replace(/\\(.)/gs, '$1').replace(/^\^|\$$/g, '');
const undoes = (e, [, , was, now] = []) => Boolean(e.sub && was) && plain(e.sub[3]).replace(plain(was), () => plain(now)) === plain(e.sub[2]);
const isDir = p => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
function mutatedInPlace({ cmds, command }) {
  const backups = new Map(); // 备份 → 原文件
  const clean = new Map(); // 文件 → 第几步还是原样：刚备份、刚还原
  const edits = []; // { at, file }。用完就扔的脚本改的，不知道是哪个文件，file 是 null，seen 指脚本内容在不在这条命令里
  let testedAt = -1;
  let at = -1;
  const real = f => Boolean(f) && !isScratch(f) && !f.startsWith('/dev/');
  const tried = (file, match) => real(file) && edits.some(e => e.at > (clean.get(file) ?? -1) && e.at < testedAt && match(e));
  const backUp = (file, copy, when) => {
    if (backups.get(copy) === file) return;
    backups.set(copy, file);
    clean.set(file, when);
  };
  for (const s of inOrder(cmds)) {
    at += 1;
    const name = path.basename(s.words[0] ?? '');
    const args = s.words.slice(1).filter((w, i, all) => !/^-|^\d*[<>]/.test(w) && !/^\d*[<>]{1,2}$/.test(all[i - 1] ?? ''));
    const files = args.map(w => absolute(w, s.dir));
    const git = gitCall(s);
    if (/^(?:cp|mv)$/.test(name) && files.length > 1) {
      const to = files.pop();
      const into = files.length > 1 || args.at(-1).endsWith('/') || (to && isDir(to));
      for (const from of files.filter(f => f && to)) {
        const dest = into ? path.join(to, path.basename(from)) : to;
        if (backups.get(from) === dest) {
          if (tried(dest, e => !e.file || e.file === dest)) return dest;
          clean.set(dest, at);
        } else {
          if (isScratch(from) && tried(dest, e => e.file === dest && !e.swap)) return dest;
          backUp(from, dest, at);
          edits.push({ at, file: dest, swap: true });
        }
      }
    } else if (/^(?:g?sed|perl)$/.test(name) && s.words.some(w => /^-\w*i/.test(w))) {
      const sub = s.words.map(w => SUBST.exec(w)).find(Boolean);
      const kept = s.words.map(w => /^-i(\.\S+)$/.exec(w)?.[1]).find(Boolean);
      for (const file of files.filter(Boolean)) {
        if (tried(file, e => e.file === file && undoes(e, sub))) return file;
        if (kept) backUp(file, `${file}${kept}`, at - 1);
        edits.push({ at, file, sub });
      }
    } else if (git && /^(?:checkout|restore)$/.test(git.sub)) {
      const cut = git.args.indexOf('--');
      const from = cut < 0 ? [] : git.args.slice(0, cut).filter(a => !a.startsWith('-') && a !== 'HEAD');
      const other = from.length > 0 || git.args.some(a => /^(?:-s|--source)/.test(a)); // 换成别的提交里的样子，是改，不是还原
      const rest = command.replace(/\\\n/g, '').replace(s.seg, '');
      for (const file of git.args.slice(cut + 1).filter(a => !/^-|^\d*[<>]/.test(a)).map(a => absolute(a, git.dir)).filter(Boolean)) {
        if (other && tried(file, e => e.file === file)) return file; // 换成旧版、测、再换到另一个提交：中途断了一样回不来
        if (other) edits.push({ at, file });
        else if (git.args.includes('--staged')) continue;
        else if (tried(file, e => (e.file ? inside(e.file, file) : (cut >= 0 || git.sub === 'restore') && (!e.seen || rest.includes(path.basename(file)))))) return file;
        else clean.set(file, at);
      }
    } else if (TESTS.test(s.seg)) testedAt = at;
    else if (RUNS_CODE.test(name)) {
      const seen = /<</.test(s.seg) || s.words.some(w => /^-(?:c|e|-eval)?$/.test(w));
      if (seen || (args.length && !real(files[0]))) edits.push({ at, file: null, seen });
    } else edits.push(...writtenBy([s], []).map(file => ({ at, file })));
  }
  return null;
}

const isLaunchctl = (s, verb) => s.words[0] === 'launchctl' && s.words[1] === verb;
// 同一个任务 bootout 之后没等就 bootstrap；中间睡过、查过（launchctl print）的不算，装的明摆着是另一个任务的也不算
function bootstrapTooSoon(cmds) {
  const name = w => (/[$`]/.test(w ?? '$') ? null : path.basename(w, '.plist'));
  let out = null;
  for (const s of cmds) {
    if (isLaunchctl(s, 'bootout')) out = { label: name(s.words.findLast(w => !/^\d*[<>]/.test(w))) };
    else if (out && isLaunchctl(s, 'bootstrap')) {
      const label = name(s.words.find(w => w.endsWith('.plist')));
      if (!label || !out.label || label === out.label) return s.seg;
    } else if (/^(?:sleep|until|while|for)$/.test(path.basename(s.words[0] ?? '')) || /\bselect\(undef/.test(s.seg) || isLaunchctl(s, 'print')) out = null;
  }
  return null;
}

// 等一小时以上才往下走。只认写死的时长和时刻，算出来的（$end 之类）不认
function waitsPastAnHour(text, now) {
  for (const m of text.matchAll(/(?:^|[;&|(]|\bdo)[ \t]*sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?=[\s;&|)]|$)(?!\s*&(?!&))/gm)) if (Number(m[1]) * { '': 1, s: 1, m: 60, h: HOUR, d: 24 * HOUR }[m[2]] >= HOUR) return m[0];
  for (const m of text.matchAll(/\b(?:until|while)\s+(\[[^\n]*?\]|\(\([^\n]*?\)\)|test\s[^\n;]*);?\s*do\b/g)) {
    if (!/\bdate\b/.test(m[1])) continue;
    const stamp = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(m[1]);
    const epoch = /(?:^|\D)(1[6-9]\d{8}|2\d{9})(?:\D|$)/.exec(m[1]);
    const at = stamp ? Date.parse(`${stamp[1]}T${stamp[2]}`) : epoch ? Number(epoch[1]) * 1000 : 0;
    if (at - now >= HOUR * 1000) return m[0];
  }
  return null;
}

// 网页脚本的最外层声明了 claude。粗略去掉字符串、注释后数花括号，只看深度 0；type=module 的脚本有自己的作用域
function declaresClaude(html) {
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\btype\s*=\s*["']?(?:module|application\/|text\/(?!javascript))/i.test(attrs)) continue;
    const code = body.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, ' ');
    let depth = 0;
    for (const [token] of code.matchAll(/[{}]|\b(?:const|let|var|function|class)\s+claude\b/g)) {
      if (token === '{') depth += 1;
      else if (token === '}') depth -= 1;
      else if (depth === 0) return token;
    }
  }
  return null;
}

// 要装进 launchd 的任务里，用 shell 直接跑「文稿」「桌面」「下载」下脚本的那一份
const PROTECTED = ['Documents', 'Desktop', 'Downloads'].map(d => path.join(os.homedir(), d));
function shellReadsProtected(cmds) {
  const files = cmds.filter(s => isLaunchctl(s, 'bootstrap') || isLaunchctl(s, 'load')).flatMap(s => s.words.slice(2).filter(w => w.endsWith('.plist')).map(w => absolute(w, s.dir)));
  return files.filter(f => f && fs.existsSync(f)).find(file => {
    const list = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? '';
    const [bin = '', ...rest] = [...list.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(m => m[1]);
    return /\/(?:ba|z|da)?sh$/.test(bin) && rest.some(a => PROTECTED.some(d => a.includes(`${d}/`)));
  });
}

// 往 Safari「添加到程序坞」的应用包里写图标：cp 之类看最后一个参数，iconutil、sips 看 -o、--out 后面那个
const WEBAPP_ICON = /\/Contents\/Resources\/ApplicationIcon\.icns$/;
const writesWebappIcon = ({ words }) => {
  const out = words.findIndex(w => /^(?:-o|--output|--out)$/.test(w));
  const to = out > 0 ? words[out + 1] : /^(?:cp|mv|ditto|install|rsync)$/.test(path.basename(words[0] ?? '')) ? words.findLast(w => !/^\d*[<>]/.test(w)) : '';
  return WEBAPP_ICON.test(to ?? '');
};

// 直接往系统发鼠标事件，却没查锁屏
const MOUSE = /\b(?:left|right|other)Mouse(?:Down|Up|Dragged)\b|\bmouseMoved\b|\bkCGEvent\w*Mouse\w*|\bCGEventCreateMouseEvent\b/;
const LOCKED = /CGSSessionScreenIsLocked|CGSessionCopyCurrentDictionary/;
const clicksBlind = c => {
  const post = /\.post\(\s*tap:[^)]*\)|\bCGEventPost\([^)]*/.exec(c.code)?.[0];
  return post && MOUSE.test(c.code) && !LOCKED.test(c.code) && !LOCKED.test(nearby(c)) && post;
};

// 注入 WKWebView 的脚本在 MutationObserver 回调里改页面。写在 Rust、Swift 里的网页脚本就是拿去注入的。
// 回调写在括号里的才看得到，传函数名的认不准
const INJECTS = /\binitialization_script\b|\bWKUserScript\b|\baddUserScript\b/;
const isInjected = c => sources(c).some(f => /\.(?:rs|swift)$/.test(f)) || INJECTS.test(c.code) || INJECTS.test(nearby(c));
const CHANGES_PAGE = /\.click\(\)|\.style(?:\.\w+)?\s*=(?!=)|\.(?:setAttribute|removeAttribute|append|prepend|appendChild|insertBefore|insertAdjacent\w+|replaceWith|replaceChildren|remove)\(|\.classList\.(?:add|remove|toggle)\(|\.(?:innerHTML|outerHTML|textContent|innerText|className|hidden|title)\s*=(?!=)/;
function observerChangesPage(c) {
  for (const { 0: open, index } of c.code.matchAll(/new MutationObserver\(/g)) {
    let end = index + open.length;
    for (let depth = 1; depth && end < c.code.length; end += 1) depth += { '(': 1, ')': -1 }[c.code[end]] ?? 0;
    const change = CHANGES_PAGE.exec(c.code.slice(index + open.length, end))?.[0];
    if (change && isInjected(c)) return `new MutationObserver(… ${change}`;
  }
  return null;
}

const gitHit = (cmds, bad, where) => cmds.find(s => { const g = gitCall(s); return g && bad(g) && where(checkout(g.dir)); })?.seg;
const onClaude = input => /\/\.claude\//.test(input.transcript_path ?? '');

// 拿编出来的模型名跑 hermes、写进它的配置。自己起了 HERMES_HOME 的是另一套身份，记不到真凭证上，不算
// fake、dummy 后面还跟着别的词的，是真模型的名字（fake-news-detector），不算
const MADE_UP = /(?:^|[-_./:])(?:(?:fake|bogus|dummy|invalid)(?:$|[-_./:]?(?:\d|(?:model|name|test|gpt|llm)(?![a-z])))|(?:missing-?model|no-?such|not-?exist\w*|non-?exist\w*|does-?not-?exist)(?=$|[-_./:\d]))|不存在|假模型/i;
const modelsNamed = ({ words }) => {
  const set = words.indexOf('set');
  const [key = '', value] = words[set - 1] === 'config' ? words.slice(set + 1).filter(w => !w.startsWith('-')) : [];
  return [...words.flatMap((w, i) => (/^(?:-m|--model)$/.test(w) ? [words[i + 1]] : [/^(?:-m|--model=)(.+)/.exec(w)?.[1]])), /model/.test(key) ? value : ''];
};
const triesFakeModel = cmds =>
  !cmds.some(s => s.raw.some(w => w.startsWith('HERMES_HOME='))) && cmds.find(s => path.basename(s.words[0] ?? '') === 'hermes' && modelsNamed(s).some(m => MADE_UP.test(m ?? '')))?.seg;

// find(c) 命中时返回出问题的那段文字。c 是 { input, command: 命令原文, script: 命令加上写进 shell 脚本的内容, code: 正在写的代码（命令、内联脚本、写进文件的内容，文档不算）, file: 正在改的文件, cmds: steps() 的结果, now }
export const PITFALLS = [
  {
    id: 'G-04', kind: 'shared-add',
    find: c => gitHit(c.cmds, isBroadAdd, at => at?.shared && !at.worktree),
    say: '这里是主目录，同一个仓库还有别的会话在用；整个目录一起加，会把别人没提交的改动带进你的提交。\n怎么改：只写自己的文件，`git add <文件…>` 或 `git commit -- <文件…>`；同一个文件里也有别人的改动，用 `git apply --cached` 只暂存自己的那几块。改代码的活开自己的 worktree',
  },
  {
    id: 'G-04', kind: 'bare-stash',
    find: c => gitHit(c.cmds, isBareStash, at => at?.shared),
    say: '同一个仓库的 worktree 共用一个 stash 栈，不带标记的存取会拿走、弄丢别的会话的改动。\n怎么改：先提交一个 WIP 最省事；一定要 stash，用 `git stash push -u -m <唯一标记>`，再从 `git stash list --format=\'%H %gs\'` 记下自己那条的编号，`git stash apply <编号>` 取回',
  },
  {
    id: 'G-04', kind: 'foreign-target',
    find: c => c.cmds.find(s => {
      const to = absolute(s.raw.map(w => /^CARGO_TARGET_DIR=(.+)$/.exec(w)?.[1]).find(Boolean) ?? '$', s.dir);
      const [here, there] = [checkout(s.dir), to && checkout(path.dirname(to))]; // 构建目录第一次编译前还不存在
      return here && there && there.root !== here.root;
    })?.seg,
    say: 'CARGO_TARGET_DIR 指到了另一个检出的构建目录，测试会跑到别的分支编出来的程序。\n怎么改：去掉它，用本 worktree 自己的 target；想省编译时间，指到 `~/Library/Caches/` 下按 worktree 分开的目录',
  },
  {
    id: 'G-05', kind: 'launchd-protected',
    find: c => shellReadsProtected(c.cmds),
    say: 'launchd 直接起的 shell 没有「文稿」「桌面」「下载」的权限，这个任务一跑就是退出码 126，终端里手动跑看不出来。\n怎么改：把要跑的脚本装到 `~/Library/Application Support/<项目>/`，plist 指那里；装好后用 `launchctl kickstart` 真触发一次，再看日志',
  },
  {
    id: 'G-18', kind: 'bootstrap-too-soon',
    find: c => bootstrapTooSoon(c.cmds),
    say: 'bootout 返回时旧任务可能还没卸完，紧接着 bootstrap 会报 `Bootstrap failed: 5`，任务就没装回去。\n怎么改：中间等它真的卸完，`for i in $(seq 50); do launchctl print "$T" >/dev/null 2>&1 || break; sleep 0.2; done`，再 bootstrap，然后用 `launchctl print` 核对装回去了',
  },
  {
    id: 'G-12', kind: 'long-wait',
    find: c => waitsPastAnHour(c.script, c.now),
    say: '会话里起的后台任务活不过重启，到点没跑也没人知道。\n怎么改：等一小时以上的，登记成 launchd 或 Hermes 定时任务；这个会话自己要回来接着看的，用应用的定时唤醒',
  },
  {
    id: 'G-11', kind: 'blind-screenshot',
    find: c => c.cmds.find(s => ['--virtual-time-budget', '--screenshot'].every(o => s.words.some(w => w.startsWith(o))))?.seg,
    say: '`--virtual-time-budget` 不等样式、字体和图片到齐就截，同一条命令两次截出来能不一样。\n怎么改：用项目的 Playwright，`page.goto()` 之后等 `document.fonts.ready` 和每张图的 `complete`，再 `page.screenshot()`',
  },
  {
    id: 'G-28', kind: 'artifact-claude', tools: /^(?:Artifact|mcp__claude-artifacts__publish_files)$/,
    find: ({ input: { cwd, tool_input: ti } }) => [ti.file_path, ...(ti.files ?? []).map(f => f?.path)].filter(f => /\.html?$/i.test(f ?? '')).map(f => declaresClaude(fs.readFileSync(absolute(f, cwd), 'utf8'))).find(Boolean),
    say: '网页脚本最外层声明了 `claude`，和 claude.ai 的宿主重名：本机打开正常，发布后整段脚本不执行，只剩空框。\n怎么改：换个名字，或把整段脚本包进 `(() => { … })();`',
  },
  {
    id: 'G-40', kind: 'mutate-in-place',
    find: mutatedInPlace,
    say: `在真源码上改坏（或换回旧版）、测、再还原，写在一条命令里：中途超时会转到后台，源码就停在改过的状态（38 天 490 次里有 11 次）。\n怎么改：用 \`node ${KIT}/tools/mutate.mjs '<测试命令>'\`，要改坏的写成 JSON 从标准输入给它：\`[{"file":"…","from":"原文","to":"改成"}]\`；拿旧代码跑新测试写 \`[{"files":["…"],"rev":"origin/main"}]\`。它在副本里逐条改、逐条测，报哪条没测出来，真源码不动`,
  },
  {
    id: 'G-13', kind: 'fake-model',
    find: c => triesFakeModel(c.cmds),
    say: 'Hermes 会把「没有这个模型」记在真凭证上，一记一年：主对话照常，标题生成、上下文压缩从此全走备用（2026-10-26 一天多没人发现）。\n怎么改：让主模型连不上就行，只对这一条命令生效，`HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 NO_PROXY=127.0.0.1,<备用模型的域名> no_proxy=<同上> hermes -z "…"`；非要用假名字，先 `HERMES_HOME=<空目录>` 换一套身份。试完分别核对主对话和辅助任务都回到主模型',
  },
  {
    id: 'G-51', kind: 'eval-in-home',
    find: c => c.cmds.find(s => /(?:^|\/)claude$/.test(s.words[0] ?? '') && s.words.some(w => w === '-p' || w === '--print') && s.words.some(w => w.startsWith('--append-system-prompt')) && s.dir && inside(s.dir, os.homedir()))?.seg,
    say: '评测的运行目录在用户目录里，`claude -p` 会一路往上读到真实的全局规则，几组之间的差别就没了。\n怎么改：运行目录放到用户目录外（`/private/tmp/<名字>`），开跑前先问一句「列出上下文里所有 ## 标题」，核对这组该有的规则',
  },
  {
    id: 'G-53', kind: 'half-isolated-app',
    find: c => c.cmds.find(s => s.raw.some(w => /^\w*DATA_DIR=/.test(w)) && /\.app\/Contents\/MacOS\//.test(s.words[0] ?? '') && !s.raw.some(w => w.startsWith('HOME=')))?.seg,
    say: '只换了数据目录：应用启动时还会从真实主目录找别家工具的配置，顺手改掉。\n怎么改：连主目录一起换，`env -i HOME=<空文件夹> PATH=/usr/bin:/bin <变量>=<目录> <主程序>`；确实要用真实主目录，就显式写上 `HOME="$HOME"`',
  },
  {
    id: 'G-15', kind: 'webapp-icon',
    find: c => c.cmds.find(writesWebappIcon)?.seg,
    say: 'Safari「添加到程序坞」的应用，换掉包里的图标再重签就打不开了，`codesign --verify` 通过也一样。\n怎么改：不动包，在 Finder「显示简介」里贴新图，或用 `NSWorkspace` 的 `setIcon(_:forFile:options:)`；贴上去的图系统不切圆角，先做成 1024 画布、824 圆角方形居中、四周留边。换完打开一次；要撤销，在「显示简介」里选中图标按删除键',
  },
  {
    id: 'G-37', kind: 'blind-mouse', find: clicksBlind,
    say: '往系统里直接发鼠标事件，不管锁没锁屏、窗口还在不在，都点到当时光标底下的东西上（2026-11-06 点进了别的应用）。\n怎么改：动真实鼠标先要常浩同意。脚本里每组点击前查两样，不符就停：`CGSessionCopyCurrentDictionary()` 里的 `CGSSessionScreenIsLocked` 为空；目标窗口的位置用 `CGWindowListCopyWindowInfo` 当场取，不写死。点没点中看窗口位置、前台应用或应用日志，不看截图。电脑控制走的是无障碍接口，自绘按钮、悬停面板上点不动不说明按钮坏了',
  },
  {
    id: 'G-33', kind: 'observer-dom', find: observerChangesPage,
    say: '注入到 WKWebView 的脚本在 MutationObserver 回调里改了页面：WebKit 要投递到没有新记录才往下走，改一次又触发一次，页面空白或卡死，Chrome 里测不出来。\n怎么改：回调里只看、只记状态、只通知壳。要藏元素，开头往 `document.adoptedStyleSheets` 加一条按类名生效的规则，不写行内样式；要页面做事，由壳在回调外面调页面自己的接口。合并前在真的 WKWebView 里跑一次',
  },
  // 下面两条 Claude 那边 bash-precheck 已经拦了，不说两遍
  { id: 'G-32', kind: 'broad-pkill', skip: onClaude, find: c => checkKill(c.command) },
  { id: 'G-42', kind: 'read-process-env', skip: onClaude, find: c => checkEnv(c.command) },
  { id: 'G-55', kind: 'formal-chrome', find: c => checkChrome(c.input), say: CHROME_REASON },
];

// 按 hook 输入逐项查，命中返回 { id, kind, reason }
export function checkPitfalls(input, now = Date.now()) {
  const ti = input?.tool_input;
  if (!ti) return null;
  const tool = input.tool_name || 'Bash';
  const c = { ...writing(input), input, now };
  for (const p of PITFALLS) {
    if (p.tools ? !p.tools.test(tool) : /^(?:Artifact$|mcp__)/.test(tool)) continue;
    let hit = null;
    try {
      hit = !p.skip?.(input) && p.find(c);
    } catch {} // 一项自己出错（文件读不了之类），不拦人，也不连累别的项
    if (!hit) continue;
    if (!p.say) return { id: p.id, kind: p.kind, reason: reasonFor(hit) };
    return { id: p.id, kind: p.kind, reason: `agent-kit 已拦下（${p.id}）：\`${String(hit).trim().replace(/\s+/g, ' ').slice(0, 160)}\`。${p.say}。` };
  }
  return null;
}
