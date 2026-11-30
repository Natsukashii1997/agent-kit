// 通用规则检查（各仓库共用一份）：只查机器能判定的几条（AGENTS.md「规则」；全局坑 G-02、G-07、G-08；LESSONS「升级」行；大改动的改前改后对照；产品界面只做电脑版）。
// 扫哪些目录、允许哪些依赖、关掉哪几条，写在被检查仓库的 scripts/hooks.json（写法见 config.mjs），不在这里改。
// 推送前由 pre-push.mjs 调用；CI 上要跑的仓库检出 agent-kit 的固定提交后跑：node <agent-kit>/git-hooks/check-rules.mjs <仓库根目录>
// 项目长出自己的硬规矩、且能机检的，先问是不是各仓库都适用：适用的照 RULES 的样子往下加，只一个仓库用的写进那个仓库自己的测试。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, isEntry, readConfig } from './config.mjs';

export const RULES = {
  listen: '本机服务只监听 127.0.0.1（AGENTS.md 规则）',
  deps: `依赖只许白名单里的；要加依赖，先改 ${CONFIG_FILE} 的 checkRules.allowedDeps，并在交接里说明理由（AGENTS.md 规则）`,
  time: '页面上的时间经统一的格式化函数按北京时间显示，不直接截取 ISO 字符串（全局坑 G-02）；截取的确实是北京时间字符串时，在行内注释写「北京时间」',
  origin: '开了本机服务的入口要校验来源（Host 是本机、Origin 同源）再处理写请求，只监听 127.0.0.1 挡不住浏览器里的任意网页（全局坑 G-07）；校验放在别的文件时，在 listen 那一行注释写「来源校验见 xxx」',
  optvar: '带 set -u 的脚本里，可选开关要写成 ${X:-}，裸引用在变量没设时会让整段退出（全局坑 G-08）',
  lessons: 'docs/LESSONS.md 每条坑都要有「- 升级：」一行，开头是〔结构〕〔机检〕〔体检〕〔文字〕〔提醒〕之一，后面写状态和去处，如「- 升级：〔提醒〕未升级。」「- 升级：〔机检〕已升级（2026-11-18，#12）：agent-kit git-hooks/check-rules.mjs 的 xx 规则」；层级怎么选见全局 LESSONS「怎么升级」',
  bigchange: '一次改动 100 个文件及以上（当前分支相对 origin/main，含未提交和未跟踪的），CURRENT.md 的交接里要新增一节「### 改前改后功能对照」：逐项写原有功能、改后还在不在、怎么核对的（docs/templates/handoff.md）',
  desktop: '产品界面只做电脑版（全局规则「产品界面只做电脑版」）：不新加窄屏断点、先手机后电脑的类、汉堡菜单和底部标签栏。常浩点名要手机版的页面，在那一行注释写「手机版已点名」；已有的响应式代码不动，这条只查本分支新加的行；项目写明支持手机的，在 scripts/hooks.json 的 checkRules.off 关掉 desktop 并在「说明」里写依据',
  nobase: '找不到本分支的起点：origin/main 存在，但和 HEAD 没有共同提交（常见于浅克隆，或远端历史被改写）。只看本分支改动的两项检查（只做电脑版、改前改后对照）没法执行，不能当成通过；浅克隆的先 git fetch --unshallow 再重跑',
};
// 截取 *At 字段当日期时间显示，或把 ISO 的 T 换成空格：多半把 UTC 当成了北京时间
const TIME = [/\b\w*(?:At|_at)\.slice\(\s*(?:0\s*,\s*1[06]|5\s*,\s*16|11\s*,\s*16)\s*\)/, /\.replace\(\s*["']T["']\s*,\s*["'] ["']\s*\)/];
// 这一行的注释正文以「北京时间」开头的放行（// 北京时间、/* 北京时间 */；.vue、.svelte 模板里用 <!-- 北京时间 -->）；写在字符串里不算。
// bodies 是 commentScanner 给出的这一行的注释正文
const timeOk = bodies => bodies.some(c => c.trimStart().startsWith('北京时间'));
const LISTEN_OK = /\.listen\(\s*[\w.]+\s*,\s*['"]127\.0\.0\.1['"]/;
// 测试文件里临时起的服务（server.listen(0, '127.0.0.1')）不是入口，G-07 的 listen、origin 两条不查（常浩 2026-11-27 定）：
// 文件名带 .test. / .spec.，或在 test/、tests/、__tests__/ 目录下。时间显示等别的规则照查
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
// 同一文件里有这些写法之一，就当做了来源校验（G-07）
const ORIGIN_OK = /headers\s*(?:\.\s*(?:origin|host)\b|\[\s*['"](?:origin|host)['"]\s*\])|getHeader\(\s*['"](?:origin|host)['"]|来源校验见/i;
// set -u / set -eu / set -euo pipefail 之类（G-08）
const SET_U = /^\s*set\s+-[a-z]*u[a-z]*\b/m;
// [ -n "$X" ]、[[ -z $X ]]：判断可选开关是否设置，却没写 ${X:-}
const OPTVAR = /\[\[?\s+-[nz]\s+"?\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))"?/g;
const NAME = /^[A-Za-z_]\w*$/;

// 脚本自己赋过值的变量（不是可选开关，G-08 不报；agent-autoloop 带回，#141 审查后收紧）。只认能确定落在当前 shell、
// 而且会留下来的赋值（宁可多报，不漏报）：
// - 一段命令全是 X=… 的（X=1、A=1 B=2、X=$(cmd)；含 if ! X=$(…)、then / do 之后）；
// - local / export / readonly / declare / typeset 后的每个 X=…；for X in；read 读进的变量。
// 不算：注释、引号里的字符串（echo "x && DEBUG=1"）、只给一条命令设的 X=1 cmd 和 env X=1 cmd、
// 命令替换 $(…) 和反引号里的、子 shell ( … ) 里的、here-doc 正文（#141 审查第 1、2 轮 P2-01）。
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until']);
const ASSIGN = /^([A-Za-z_]\w*)=/;

// 一行 shell 切成一段段命令，每段是按引号切好的词。引号、$( )、反引号里的分隔符不切；子 shell ( … ) 整个跳过
export function shellCommands(line) {
  const cmds = [];
  let words = [];
  let word = '';
  let quote = '';
  let depth = 0; // 在 $( … ) 里几层
  const endWord = () => {
    if (word) words.push(word);
    word = '';
  };
  const endCmd = () => {
    endWord();
    while (words.length && KEYWORDS.has(words[0])) words.shift();
    if (words.length) cmds.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') {
        word += c + (line[i + 1] ?? '');
        i += 1;
        continue;
      }
      if (c === quote) quote = '';
      word += c;
    } else if (c === '\\') {
      word += c + (line[i + 1] ?? '');
      i += 1;
    } else if (c === "'" || c === '"') {
      quote = c;
      word += c;
    } else if (depth) {
      if (c === '(') depth += 1;
      if (c === ')') depth -= 1;
      word += c;
    } else if (c === '$' && line[i + 1] === '(') {
      depth = 1;
      word += '$(';
      i += 1;
    } else if (c === '`') {
      const close = line.indexOf('`', i + 1);
      const j = close < 0 ? line.length - 1 : close;
      word += line.slice(i, j + 1);
      i = j;
    } else if (c === '#' && !word) break;
    else if (/\s/.test(c)) endWord();
    else if (c === '(') {
      // 子 shell：里面的赋值留不到外面，整个跳过
      endCmd();
      let d = 1;
      let q = '';
      for (i += 1; i < line.length && d; i += 1) {
        const x = line[i];
        if (q) {
          if (x === q) q = '';
        } else if (x === "'" || x === '"') q = x;
        else if (x === '(') d += 1;
        else if (x === ')') d -= 1;
      }
      i -= 1;
    } else if (';&|{}!)'.includes(c)) endCmd();
    else word += c;
  }
  endCmd();
  return cmds;
}

// here-doc 的开头：<<EOF、<<-EOF、<<'EOF'、<<"EOF"（<<< 是 here-string，不算）
const HEREDOC = /(?<!<)<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2/;

export function assignedNames(src) {
  const names = new Set();
  const lines = src.split('\n');
  for (let n = 0; n < lines.length; n += 1) {
    const line = lines[n];
    for (const words of shellCommands(line)) {
      if (/^(?:local|export|readonly|declare|typeset)$/.test(words[0])) {
        for (const w of words.slice(1)) if (ASSIGN.test(w)) names.add(w.match(ASSIGN)[1]);
        continue;
      }
      // 全是 X=… 才是当前 shell 的赋值；X=1 cmd 只给 cmd 设
      if (words.every(w => ASSIGN.test(w))) {
        for (const w of words) names.add(w.match(ASSIGN)[1]);
        continue;
      }
      if ((words[0] === 'for' || words[0] === 'select') && NAME.test(words[1] || '') && words[2] === 'in') names.add(words[1]);
      let k = 0;
      while (k < words.length && ASSIGN.test(words[k])) k += 1;
      if (words[k] !== 'read') continue;
      const rest = words.slice(k + 1);
      for (let i = 0; i < rest.length; i++) {
        const w = rest[i];
        if (w.startsWith('-')) {
          // 这几个选项后面跟一个参数；-a 的参数是数组名，也算赋值
          if (/^-[adinNptu]$/.test(w)) {
            i += 1;
            if (w === '-a' && NAME.test(rest[i] || '')) names.add(rest[i]);
          }
          continue;
        }
        if (!NAME.test(w)) break;
        names.add(w);
      }
    }
    // here-doc 正文是输入文本，不是命令：跳到结束标记那一行
    const hd = line.match(HEREDOC);
    if (hd) {
      while (n + 1 < lines.length && lines[n + 1].trim() !== hd[3]) n += 1;
      n += 1;
    }
  }
  return names;
}
// LESSONS「升级」行开头的层级词，口径同全局 LESSONS「怎么升级」（hooks/lessons-remind.mjs 的 LEVELS）
const LEVELS = ['结构', '机检', '体检', '文字', '提醒'];
// 改动文件数到这个数就要写改前改后对照
const BIG_CHANGE = 100;
// 「### 改前改后功能对照」小节，或交接里的「- 改前改后功能对照：」一行
const COMPARE = /^(?:#{2,4} |- )改前改后功能对照/gm;
// 新加的窄屏写法（只查 scan 目录里、本分支相对 origin/main 新加的行）：max-width 断点、grid-cols-1 后接 sm/md/lg 前缀、汉堡菜单和底部标签栏组件名
const MOBILE = [/@media[^{]*\(\s*max-width/i, /\bgrid-cols-1\s+(?:sm|md|lg):/, /\b(?:Hamburger|BottomTab|BottomNav)\w*/];
// 放行标记要写在这一行的注释里（//、/* */、JSX 的 {/* */}、<!-- -->），写在字符串、变量里不算
const mobileOk = bodies => bodies.some(c => c.includes('手机版已点名'));
// 「只做电脑版」除了 checkRules.exts，还查样式和模板文件
const UI_EXTRA = ['.css', '.scss', '.less', '.vue', '.svelte', '.html'];

// 按语言认真注释（#187 审查 P2-01、P2-05）：commentScanner(文件名) 返回一个函数，按顺序一行行喂进去，每行返回这一行的注释正文。
// 跨行的块注释、.vue/.svelte/.html 里 <script>、<style> 区域、js 的模板字符串跨行，都记着状态接着认。
// - js（.js .ts .jsx .tsx 等，和 <script> 里）：引号外的 // 和 /* */。同一行前面有 JSX 标签、注释又紧跟在标签或文字后面的，
//   在 JSX 正文里是文字不是注释，不认；JSX 里点名写 {/* 手机版已点名 */}。
// - css（.css 和 <style> 里）：引号外的 /* */；url(https://…) 的 // 不是注释。scss、less 再认行首或空白后、括号外的 //。
// - html（.html .vue .svelte 的模板部分）：<!-- -->；标签里（属性、网址）的不算。
// 认不准的宁可不认，结果是多报、不会漏报：正则字面量、模板字符串里的 ${…}、JSX 正文里的撇号不细分。
const LANG = { '.css': 'css', '.scss': 'scss', '.less': 'scss', '.sass': 'scss', '.html': 'html', '.htm': 'html', '.vue': 'html', '.svelte': 'html' };
// js 注释前面同一行的代码：没有 JSX 标签就认；有标签的，紧跟在 { 或 ; , ( ) [ ] = : ? & | 这些 JS 符号后面才认
const jsCommentOk = code => {
  const before = code.trimEnd();
  return !/<\/?[A-Za-z]|\/>/.test(before) || /[{;,()[\]=:?&|]$/.test(before);
};
export function commentScanner(file) {
  const home = LANG[path.extname(file).toLowerCase()] ?? 'js';
  const st = { mode: home, block: '', quote: '', tag: null };
  return line => {
    const out = [];
    let code = '', paren = 0, i = 0;
    // 收一段注释正文，返回注释后面的下标；这一行没关上的记进 st.block，下一行接着收
    const take = (from, close) => {
      const end = line.indexOf(close, from);
      out.push(line.slice(from, end < 0 ? line.length : end));
      if (end < 0) { st.block = close; return line.length; }
      return end + close.length;
    };
    if (st.block) { const close = st.block; st.block = ''; i = take(0, close); }
    while (i < line.length) {
      const c = line[i];
      if (st.mode === 'html') {
        if (st.tag) {
          st.tag.text += c;
          if (st.tag.quote) { if (c === st.tag.quote) st.tag.quote = ''; }
          else if (c === '"' || c === "'") st.tag.quote = c;
          else if (c === '>') {
            const { name, text } = st.tag;
            st.tag = null;
            if (name === 'script') st.mode = 'js';
            else if (name === 'style') st.mode = /\blang\s*=\s*["']?(?:scss|less|sass)\b/i.test(text) ? 'scss' : 'css';
          }
          i += 1;
          continue;
        }
        if (line.startsWith('<!--', i)) { i = take(i + 4, '-->'); continue; }
        const m = c === '<' && /^<(\/?)([A-Za-z][\w-]*)/.exec(line.slice(i, i + 40));
        if (m) { st.tag = { name: m[1] ? '' : m[2].toLowerCase(), quote: '', text: '' }; i += m[0].length; continue; }
        i += 1;
        continue;
      }
      if (st.quote) {
        if (c === '\\') i += 1;
        else if (c === st.quote) st.quote = '';
        i += 1;
        continue;
      }
      // .vue/.svelte/.html 的 <script>、<style> 到 </script>、</style> 为止，回到模板
      if (home === 'html' && c === '<' && /^<\/(?:script|style)\b/i.test(line.slice(i, i + 10))) { st.mode = 'html'; continue; }
      if (c === '"' || c === "'" || (c === '`' && st.mode === 'js')) { st.quote = c; i += 1; continue; }
      if (line.startsWith('/*', i) && (st.mode !== 'js' || jsCommentOk(code))) { i = take(i + 2, '*/'); continue; }
      if (line.startsWith('//', i)) {
        const ok = st.mode === 'js' ? jsCommentOk(code) : st.mode === 'scss' && paren === 0 && (i === 0 || /\s/.test(line[i - 1]));
        if (ok) { out.push(line.slice(i + 2)); break; }
      }
      if (c === '(') paren += 1;
      else if (c === ')') paren = Math.max(0, paren - 1);
      code += c;
      i += 1;
    }
    // 单引号、双引号不跨行；js 的模板字符串可以
    if (st.quote !== '`') st.quote = '';
    return out;
  };
}

function files(dir, exts, skipDirs) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return skipDirs.includes(entry.name) ? [] : files(file, exts, skipDirs);
    return exts.includes(path.extname(entry.name)) ? [file] : [];
  });
}

// config 不传就读 <root>/scripts/hooks.json 的 checkRules；checkRules 为 false 时什么都不查
export function checkRules(root, config = readConfig(root, Object.keys(RULES)).checkRules) {
  if (!config) return [];
  const on = kind => !config.off.includes(kind);
  const found = [];
  const hit = (file, line, kind, text) => on(kind) && found.push({ file: path.relative(root, file), line, kind, rule: RULES[kind], text: text.trim() });
  for (const file of config.scan.flatMap(dir => files(path.join(root, dir), config.exts, config.skipDirs))) {
    const src = fs.readFileSync(file, 'utf8');
    const lines = src.split('\n');
    const isTest = TEST_FILE.test(path.relative(root, file).split(path.sep).join('/'));
    const scanComments = commentScanner(file);
    lines.forEach((text, i) => {
      const bodies = scanComments(text);
      if (TIME.some(r => r.test(text)) && !timeOk(bodies)) hit(file, i + 1, 'time', text);
      if (!isTest && text.includes('.listen(') && !LISTEN_OK.test(text)) hit(file, i + 1, 'listen', text);
    });
    const at = lines.findIndex(text => text.includes('.listen('));
    if (!isTest && at >= 0 && !ORIGIN_OK.test(src)) hit(file, at + 1, 'origin', lines[at]);
  }
  for (const file of config.scanSh.flatMap(dir => files(path.join(root, dir), ['.sh'], config.skipDirs))) {
    const src = fs.readFileSync(file, 'utf8');
    if (!SET_U.test(src)) continue;
    const assigned = assignedNames(src);
    src.split('\n').forEach((text, i) => {
      if (text.trimStart().startsWith('#')) return;
      // 同一行有几个判断时逐个查，同一行只报一次
      if ([...text.matchAll(OPTVAR)].some(m => !assigned.has(m[1] ?? m[2]))) hit(file, i + 1, 'optvar', text);
    });
  }
  const pkgFile = path.join(root, 'package.json');
  if (fs.existsSync(pkgFile)) {
    const text = fs.readFileSync(pkgFile, 'utf8'), pkg = JSON.parse(text), lines = text.split('\n');
    const at = key => lines.findIndex(line => line.includes(`"${key}":`)) + 1;
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(n => !config.allowedDeps.includes(n))) hit(pkgFile, at(name), 'deps', name);
  }
  if (on('lessons')) checkLessons(root, hit);
  // 只看本分支改动的检查共用一个起点；没有 origin/main 跳过，有 origin/main 却找不到起点要报，不能静默当成通过
  if (on('bigchange') || on('desktop')) {
    const git = gitIn(root);
    const base = branchBase(git);
    if (base === undefined) hit(path.join(root, '.git'), 1, 'nobase', 'git merge-base origin/main HEAD 失败');
    else if (base) {
      if (on('bigchange')) checkBigChange(root, hit, git, base);
      if (on('desktop')) checkDesktopOnly(root, hit, git, base, config);
    }
  }
  return found;
}

// LESSONS 每条 L-xx 都要有以层级词开头的「升级」行；代码块里的格式样例和标题带 <占位> 的不算条目。
// 反引号里的尖括号是真实内容不是占位（如剪藏插件 L-02 标题里的 `<all_urls>`），先去掉再判断
function checkLessons(root, hit) {
  const file = path.join(root, 'docs', 'LESSONS.md');
  if (!fs.existsSync(file)) return;
  let fence = false, cur = null;
  const close = () => { if (cur && !cur.up) hit(file, cur.line, 'lessons', `${cur.id} 缺「- 升级：」一行`); cur = null; };
  fs.readFileSync(file, 'utf8').split('\n').forEach((text, i) => {
    if (/^\s*```/.test(text)) { fence = !fence; return; }
    if (fence) return;
    const head = text.match(/^## (L-\d+) (.*)$/);
    if (head || text.startsWith('## ')) {
      close();
      if (head && !/<[^>]+>/.test(head[2].replace(/`[^`]*`/g, ''))) cur = { id: head[1], line: i + 1, up: false };
      return;
    }
    const up = cur && text.match(/^- 升级：(.*)$/);
    if (!up) return;
    cur.up = true;
    if (!LEVELS.some(level => up[1].startsWith(`〔${level}〕`))) hit(file, i + 1, 'lessons', `${cur.id} 的「升级」没以层级词开头：${text}`);
  });
  close();
}

// core.quotePath=false：中文文件名照原样输出，不转成八进制转义（否则认不出扩展名，整个文件被跳过）。
// 文件名带引号、反斜杠、控制字符的 git 仍会加引号转义：列文件用 -z，diff 文件头用 unquote 解开（#187 审查 P2-02）
const gitIn = root => (...args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });

const untrackedFiles = git => git('ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(Boolean);

// git 的 C 风格引号文件名："b/a\"b.css" → b/a"b.css；\ooo 是 UTF-8 的一个字节。没加引号的原样返回
export function unquote(name) {
  if (!name.startsWith('"') || !name.endsWith('"')) return name;
  const ESC = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  const chars = [...name.slice(1, -1)];
  const bytes = [];
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] !== '\\') { bytes.push(...Buffer.from(chars[i])); continue; }
    const next = chars[i + 1] ?? '';
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(chars.slice(i + 1, i + 4).join(''), 8));
      i += 3;
    } else {
      bytes.push(...(next in ESC ? [ESC[next]] : Buffer.from(next)));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// 本分支相对 origin/main 的起点。不在 git 仓库、没有 origin/main、还没有提交：返回 null（新项目还没有远端，跳过）；
// 有 origin/main 却找不到共同提交（浅克隆、历史不相连）：返回 undefined，由调用方报出来
function branchBase(git) {
  for (const ref of ['origin/main^{commit}', 'HEAD^{commit}']) {
    try { git('rev-parse', '--verify', '--quiet', ref); } catch { return null; }
  }
  try { return git('merge-base', 'origin/main', 'HEAD').trim(); } catch { return undefined; }
}

// 当前分支相对 origin/main 改了很多文件时，CURRENT.md 要比 origin/main 上多一节改前改后对照。
// 只看项目目录（项目在仓库子目录里时只数子目录）；起点怎么取见 branchBase
function checkBigChange(root, hit, git, base) {
  const changed = new Set([...git('diff', '--name-only', '-z', '--relative', base).split('\0'), ...untrackedFiles(git)].filter(Boolean));
  if (changed.size < BIG_CHANGE) return;
  const count = text => (text.match(COMPARE) ?? []).length;
  let before = '';
  try { before = git('show', `${base}:./CURRENT.md`); } catch { /* origin/main 上还没有 CURRENT.md */ }
  const file = path.join(root, 'CURRENT.md');
  if (count(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') > count(before)) return;
  hit(file, 1, 'bigchange', `本分支相对 origin/main 改了 ${changed.size} 个文件（阈值 ${BIG_CHANGE}），CURRENT.md 没有新增「改前改后功能对照」一节`);
}

// 本分支新加的行里有窄屏写法就报（全局规则「产品界面只做电脑版」）。范围同别的检查：checkRules.scan 目录（按路径前缀，
// 多层目录如 apps/web/src 也认）、跳过 skipDirs；已有的响应式代码不报
function checkDesktopOnly(root, hit, git, base, { scan, exts, skipDirs }) {
  // 「.」「./」是整个仓库（#187 审查 P1-01），规范成空前缀
  const dirs = scan.map(d => d.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')).map(d => (d === '.' ? '' : d));
  const uiExts = [...new Set([...exts, ...UI_EXTRA])];
  const isUi = file => uiExts.includes(path.extname(file)) && dirs.some(d => !d || file.startsWith(`${d}/`)) && !file.split('/').some(part => skipDirs.includes(part));
  // 新加的行先按文件收齐，再整份读进来按顺序认注释（这一行在 .vue 的哪个区域、是不是在跨行注释里，要看前面的行）
  const added = new Map();
  const add = (file, line, text) => { if (MOBILE.some(r => r.test(text))) added.set(file, [...(added.get(file) ?? []), [line, text]]); };
  // 文件头（diff --git / --- / +++）只在 hunk 外认；进了 @@ 以后，+ 开头的都是新加的源码行，哪怕源码本身以「++ 」开头。
  // 前缀写死成 a/ b/：用户开了 diff.noprefix、diff.mnemonicPrefix 也照样按 b/ 切出文件名
  let file = null, line = 0, inHunk = false;
  // 改名照认（--find-renames）：用户关了 diff.renames 时，改名的文件会整份显示成新加，把原有的响应式代码也报出来
  for (const text of git('diff', '-U0', '--relative', '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base).split('\n')) {
    if (text.startsWith('diff --git ')) { file = null; inHunk = false; continue; }
    if (!inHunk) {
      // 文件名带空格时 git 在行尾补一个制表符；带引号、反斜杠的整个加引号转义
      if (text.startsWith('+++ ')) {
        const name = unquote(text.slice(4).replace(/\t$/, ''));
        file = name === '/dev/null' ? null : name.slice(2);
      }
      const hunk = text.match(/^@@ -\S+ \+(\d+)/);
      if (hunk) [line, inHunk] = [Number(hunk[1]), true];
      continue;
    }
    const hunk = text.match(/^@@ -\S+ \+(\d+)/);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (!file || !isUi(file)) continue;
    if (text.startsWith('+')) add(file, line++, text.slice(1));
    else if (!text.startsWith('-') && !text.startsWith('\\')) line++;
  }
  // 只读普通文件：符号链接本身不是源码（git 只记它指向哪），不跟过去读（lstat）；读不了的跳过，不让整个检查崩掉、拦下推送
  const isFile = f => { try { return fs.lstatSync(path.join(root, f)).isFile(); } catch { return false; } };
  const read = f => { try { return isFile(f) ? fs.readFileSync(path.join(root, f), 'utf8').split('\n') : null; } catch { return null; } };
  for (const untracked of untrackedFiles(git).filter(f => isUi(f) && isFile(f))) (read(untracked) ?? []).forEach((text, i) => add(untracked, i + 1, text));
  for (const [file, rows] of added) {
    const scanComments = commentScanner(file);
    // diff 比的是工作区，行号和工作区的文件对得上；读不了（符号链接、权限）的退回只看这一行
    const lines = read(file);
    const bodies = lines ? lines.map(scanComments) : null;
    for (const [line, text] of rows) if (!mobileOk(bodies ? bodies[line - 1] ?? [] : commentScanner(file)(text))) hit(path.join(root, file), line, 'desktop', text);
  }
}

// 打印结果，返回退出码。root 是被检查的仓库根目录
export function report(root, log = console) {
  const config = readConfig(root, Object.keys(RULES)).checkRules;
  if (!config) {
    log.log(`本仓库在 ${CONFIG_FILE} 里关掉了规则检查`);
    return 0;
  }
  const found = checkRules(root, config);
  for (const v of found) log.error(`${v.file}:${v.line}  ${v.text}\n  ↳ ${v.rule}`);
  if (found.length) {
    log.error(`通用规则检查未通过：${found.length} 处`);
    return 1;
  }
  log.log('通用规则检查通过');
  return 0;
}

if (isEntry(import.meta.url)) {
  try {
    process.exitCode = report(path.resolve(process.argv[2] || '.'));
  } catch (err) {
    console.error(`规则检查跑不起来：${err.message}`);
    process.exitCode = 1;
  }
}
