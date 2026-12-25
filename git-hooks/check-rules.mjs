// 通用规则检查（各仓库共用一份）：只查机器能判定的几条（AGENTS.md「规则」；全局坑 G-02、G-07、G-08，其余写进代码才看得出的坑在 line-rules.mjs；项目经验卡的「升级」行；大改动的改前改后对照；产品界面只做电脑版；规则文件的篇幅预算和新规则准入；文档指到的文件和小节要在）。
// 扫哪些目录、允许哪些依赖、关掉哪几条，写在被检查仓库的 scripts/hooks.json（写法见 config.mjs），不在这里改。
// 推送前由 pre-push.mjs 调用；CI 上要跑的仓库检出 agent-kit 的固定提交后跑：node <agent-kit>/git-hooks/check-rules.mjs <仓库根目录>
// 项目长出自己的硬规矩、且能机检的，先问是不是各仓库都适用：适用的照 RULES 的样子往下加，只一个仓库用的写进那个仓库自己的测试。
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, isEntry, readConfig } from './config.mjs';
import { UNTESTED_MIN, branchBase, gitIn, logEvent, parseDiff, untestedChanges } from './change-guard.mjs';
import { newlyDangling } from './doc-refs.mjs';
import { CODE_FILE, REASON as CHROME_REASON, launchesFormalChrome } from '../hooks/lib/formal-chrome.mjs';
import { LINE_RULES, brokenBy, isCode, isTestFile, staleCopies } from './line-rules.mjs';

export const RULES = {
  listen: '本机服务只监听 127.0.0.1（AGENTS.md 规则）',
  deps: `依赖只许白名单里的；要加依赖，先改 ${CONFIG_FILE} 的 checkRules.allowedDeps，并在交接里说明理由（AGENTS.md 规则）`,
  time: '页面上的时间经统一的格式化函数按北京时间显示，不直接截取 ISO 字符串（全局坑 G-02）；截取的确实是北京时间字符串时，在行内注释写「北京时间」',
  origin: '开了本机服务的入口要校验来源（Host 是本机、Origin 同源）再处理写请求，只监听 127.0.0.1 挡不住浏览器里的任意网页（全局坑 G-07）；校验放在别的文件时，在 listen 那一行注释写「来源校验见 xxx」',
  optvar: '带 set -u 的脚本里，可选开关要写成 ${X:-}，裸引用在变量没设时会让整段退出（全局坑 G-08）',
  lessons: 'docs/LESSONS.md 每条坑都要有「- 升级：」一行，开头是〔结构〕〔机检〕〔体检〕〔文字〕〔提醒〕之一，后面写状态和去处，如「- 升级：〔提醒〕未升级。」「- 升级：〔机检〕已升级（2026-11-18，#12）：agent-kit git-hooks/check-rules.mjs 的 xx 规则」；层级从上往下选第一个做得到的：结构是让错误写不出来，机检是执行、提交、合并前自动报错，体检是事后能发现，文字只留机器判不了的，提醒是还没升级',
  bigchange: '一次改动 100 个文件及以上（当前分支相对 origin/main，含未提交和未跟踪的），CURRENT.md 的交接里要新增一节「### 改前改后功能对照」：逐项写原有功能、改后还在不在、怎么核对的（docs/templates/handoff.md）',
  desktop: '产品界面只做电脑版（全局规则「产品界面只做电脑版」）：不新加窄屏断点、先手机后电脑的类、汉堡菜单和底部标签栏。常浩点名要手机版的页面，把文件写进 scripts/hooks.json 的 checkRules.mobileOk（可用 * ** ?），并在「说明」里写哪天点的名；已有的响应式代码不动，这条只查本分支新加的行；项目写明支持手机的，在 scripts/hooks.json 的 checkRules.off 关掉 desktop 并在「说明」里写依据',
  untested: `没有测试保护的代码不许大改结构（改代码的机器兜底，agent-kit#210）：本分支对一个已有代码文件删改了 ${UNTESTED_MIN} 行及以上，而它在本分支第一次被改之前没有任何测试文件提到它。先单独提交一组记录现有行为的测试（测试要在改它之前的提交里），再改结构；确实没法测的（界面、外部系统），只做最小改动，并在提交正文写一行「无法测试：<路径> <原因>」，这一项转成合并前必须送另一家模型审的项`,
  budget: `规则文件有篇幅上限（AGENTS.md、CLAUDE.md 各 20,000 字节，别的文件和别的数字写在 ${CONFIG_FILE} 的 checkRules.budgets）：超了上限的文件不能再比 origin/main 上大，要加先减，把过期、重复、已由机器强制的内容删掉、合并或挪进归档文件（如 docs/history/），腾出地方再加。调高上限要常浩同意，并在 ${CONFIG_FILE} 的「说明」里写哪天同意的`,
  admission: `规则文件（AGENTS.md、CLAUDE.md 和 ${CONFIG_FILE} 的 checkRules.ruleFiles）变大时，本分支每个让它变大的提交都要在提交说明里对应一行，写明新规则靠什么强制执行：「强制：<检查、钩子或测试的名字和位置>」（写漏了，后面补一次提交写上就行）。只能靠 AI 自觉的规则默认不收，确实没法交给机器的写「强制：只靠文字，<为什么机器判不了>，<依据>」，依据是「证据：<实测记录的路径或链接>」或「常浩 YYYY-MM-DD 批」；加的不是规则（事实、导航、说明）写「强制：不适用，<加的是什么>」`,
  docrefs: '文档指到的文件和小节要在：Markdown 链接、入口文档里反引号写的仓库路径、按标题引用的小节（AGENTS.md「某节」）。删了、搬了、改了名，把指过去的地方一起改；说的不是本仓库里的，前面写清是哪的（agent-kit `docs/x.md`、产出的 `x.md`）；说的是已经没有的，前面写「原」。只拦本分支弄断的和新写就断的，查法和不算断的见 agent-kit git-hooks/doc-refs.mjs 开头，要列全部跑：node <agent-kit>/git-hooks/doc-refs.mjs <仓库>',
  chrome: `${CHROME_REASON}。只查本分支新加的代码行，整个仓库都查，不限 checkRules.scan`,
  ...Object.fromEntries(LINE_RULES.map(r => [r.kind, `${r.say}。只查本分支新加的行；确实该这么写的，在那一行注释里写「${r.id}：理由」`])),
  stalecopy: '改了一份写死的取值清单，这里还留着改之前的那一份（全局坑 G-31：三份只改了两份，设置过一会儿自己变回去）。同一组取值只定义一次，别处引用；这一份确实该留旧值的，在这一行或上一行注释里写「G-31：理由」',
  nobase: '找不到本分支的起点：origin/main 存在，但和 HEAD 没有共同提交（常见于浅克隆，或远端历史被改写）。只看本分支改动的几项检查（只做电脑版、改前改后对照、篇幅预算、新规则准入、文档指路、没测试保护的大改、后台启动正式版 Chrome、写进代码就认得出来的坑）没法执行，不能当成通过；浅克隆的先 git fetch --unshallow 再重跑',
};
// 只看本分支改动的检查，共用一个起点
export const BRANCH_ONLY = ['bigchange', 'desktop', 'untested', 'budget', 'admission', 'docrefs', 'chrome', ...LINE_RULES.map(r => r.kind), 'stalecopy'];
// 截取 *At 字段当日期时间显示，或把 ISO 的 T 换成空格：多半把 UTC 当成了北京时间
const TIME = [/\b\w*(?:At|_at)\.slice\(\s*(?:0\s*,\s*1[06]|5\s*,\s*16|11\s*,\s*16)\s*\)/, /\.replace\(\s*["']T["']\s*,\s*["'] ["']\s*\)/];
const TIME_OK = /\/[/*]\s*北京时间/;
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

// G-08 白名单判定：只把能从命令边界直接确认的赋值当作已设置，其他写法都按未设置处理，宁可多报。
// 认可：独立的 NAME=值 命令（包括引号值、命令替换值，及其后接 &&/||）；local/export/readonly/declare/typeset 后的 NAME=值；
// 命令名为 read 时读入的变量；for NAME in / for NAME 的循环变量；while/until 条件首命令为 read 时读入的变量。
// 赋值只在同一块和其内层生效；函数体另认可函数定义之前的文件顶层赋值。
// 另认两种常见写法（真实脚本验证时收进来的）：同一 and-or 串里紧挨在引用前一段的赋值（走到这一段，前一段一定执行过）；
// if 带 else、每个分支顶层都赋过同一变量时，fi 之后。
// 不认：if/while 条件里的普通赋值（紧挨的下一段除外）、and-or 后续段（对串外）、管道/后台命令、普通命令组和子 shell 内的赋值、重定向后的赋值、
// 临时环境变量、命令替换/反引号内部、here-doc 正文、注释和字符串中的内容。块退出不提升赋值（除上面 if/else 全分支一条）。
// 这是有意的保守取舍：不完整识别的写法会照报，通常改成 ${X:-} 即可避免 set -u 下退出。
// 切词层仍有已知局限：$( 后紧跟 # 的注释若含 )，scanShell 可能提前结束替换；对应测试保留当前漏报。
const ASSIGN = /^([A-Za-z_]\w*)=/;
// shell 保留字：出现在命令位置时不是命令名（记录函数的顶层调用时排除）
const RESERVED = new Set(['if', 'then', 'elif', 'else', 'fi', 'case', 'esac', 'while', 'until', 'for', 'select', 'do', 'done', 'function', '!', '{', '}']);

// 一次切词产生带位置的词与运算符；后续块、赋值、and-or、管道均消费同一记号流。
function scanShell(src) {
  const tokens = [];
  const addToken = (type, value, start, end, extra = {}) => tokens.push({ type, value, start, end, ...extra });
  const delimiter = c => !c || /\s/.test(c) || ';|&(){}'.includes(c);
  const skipQuoted = (i, q) => {
    for (i += 1; i < src.length; i += 1) {
      if (src[i] === '\\' && q !== "'") { i += 1; continue; }
      if (src[i] === q) return i + 1;
    }
    return i;
  };
  const skipCommandSub = start => {
    let depth = 1, quote = '', comment = false;
    for (let i = start; i < src.length; i += 1) {
      const c = src[i];
      if (comment) { if (c === '\n') comment = false; continue; }
      if (quote) {
        if (c === '\\' && quote !== "'") { i += 1; continue; }
        if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"') { quote = c; continue; }
      if (c === '#' && (i === 0 || /\s|[;&|]/.test(src[i - 1]))) { comment = true; continue; }
      if (c === '$' && src[i + 1] === '(') { depth += 1; i += 1; continue; }
      if (c === '(') depth += 1;
      if (c === ')' && --depth === 0) return i + 1;
    }
    return src.length;
  };
  let i = 0, pendingHere = null;
  while (i < src.length) {
    const c = src[i], start = i;
    if (pendingHere && c === '\n') {
      addToken('newline', c, i, i + 1); i += 1;
      while (i < src.length) {
        const end = src.indexOf('\n', i), stop = end < 0 ? src.length : end;
        if (src.slice(i, stop).replace(/^\t+/, '') === pendingHere) { i = end < 0 ? src.length : end + 1; break; }
        i = end < 0 ? src.length : end + 1;
      }
      pendingHere = null; continue;
    }
    if (/\s/.test(c)) {
      if (c === '\n') addToken('newline', c, i, i + 1);
      i += 1; continue;
    }
    if (c === '#' && (i === 0 || /\s|[;&|]/.test(src[i - 1]))) {
      const end = src.indexOf('\n', i); i = end < 0 ? src.length : end; continue;
    }
    const op = ['&&', '||', '|&', ';;&', ';;', ';&', '<<-', '>>', '<<', '>&', '<&', '>|'].find(x => src.startsWith(x, i));
    if (op) {
      addToken('op', op, i, i + op.length); i += op.length;
      if (op === '<<' || op === '<<-') {
        while (/\s/.test(src[i] || '') && src[i] !== '\n') i += 1;
        const m = src.slice(i).match(/^(['"]?)([A-Za-z_]\w*)\1/);
        if (m) { pendingHere = m[2]; i += m[0].length; }
      }
      continue;
    }
    if (';|&'.includes(c)) { addToken('op', c, i, i + 1); i += 1; continue; }
    if ('(){}'.includes(c)) { addToken(c === '(' || c === ')' ? 'paren' : 'brace', c, i, i + 1); i += 1; continue; }
    let raw = '', hasSingle = false, hasQuote = false;
    while (i < src.length && !delimiter(src[i])) {
      const x = src[i];
      if (x === "'" || x === '"') {
        hasQuote = true; if (x === "'") hasSingle = true;
        const end = skipQuoted(i, x); raw += src.slice(i, end); i = end; continue;
      }
      if (x === '$' && src[i + 1] === '(') { const end = skipCommandSub(i + 2); raw += '$()'; i = end; continue; }
      if (x === '`') {
        let end = i + 1; while (end < src.length && src[end] !== '`') { if (src[end] === '\\') end += 1; end += 1; }
        raw += '`cmd`'; i = Math.min(src.length, end + 1); continue;
      }
      if (x === '$' && src[i + 1] === '{') {
        let depth = 1, end = i + 2;
        while (end < src.length && depth) { if (src[end] === '{') depth += 1; if (src[end] === '}') depth -= 1; end += 1; }
        raw += src.slice(i, end); i = end; continue;
      }
      if (x === '\\' && i + 1 < src.length) { raw += src.slice(i, i + 2); i += 2; continue; }
      raw += x; i += 1;
    }
    if (i === start) { i += 1; continue; }
    addToken('word', raw, start, i, { hasSingle, hasQuote });
  }
  return tokens;
}

// 不处理 eval/source、别名、算术 (( )) 和 [[ ]] 内的特殊语法；这是保守的静态扫描器。
function shellAssignments(src) {
  const tokens = scanShell(src);
  const blocks = [{ id: '', type: 'root' }];
  const scopeAt = Array(src.length).fill('@root');
  const assignments = [], references = [], commandGroups = [];
  const path = () => blocks.slice(1).map(block => block.id).join('/');
  const push = (type, token, label = '') => blocks.push({ id: `${type}${label ? `:${label}` : ''}@${token.start}`, type, start: token.start });
  const pop = type => { if (blocks.at(-1)?.type === type) blocks.pop(); };
  const isAssignment = token => token?.type === 'word' && ASSIGN.test(token.value);
  const hasRedirect = words => words.some(token => token.type === 'op' && /^(?:<<-?|>>?|>&|<&|>\|)$/.test(token.value)
    || token.type === 'word' && /^(?:\d*)?(?:>>?|<|<>|>&|<&|>\||&>)/.test(token.value));
  const commandName = words => {
    for (const token of words) {
      if (token.type !== 'word' || token.value === '!' || isAssignment(token)) continue;
      if (/^(?:\d*)?(?:>>?|<|<>|>&|<&|>\||&>)/.test(token.value)) continue;
      return token.value;
    }
    return '';
  };
  const readNames = words => {
    const nameIndex = words.findIndex(token => token.type === 'word' && token.value === 'read');
    if (nameIndex < 0 || words.slice(0, nameIndex).some(token => token.type !== 'word' || !isAssignment(token) || !/^IFS=/.test(token.value))) return [];
    const result = [];
    const args = words.slice(nameIndex + 1).filter(token => token.type === 'word');
    for (let i = 0; i < args.length; i += 1) {
      const value = args[i].value;
      if (value.startsWith('-')) {
        if (/^-[adinNptu]$/.test(value)) {
          i += 1;
          if (value === '-a' && NAME.test(args[i]?.value ?? '')) result.push(args[i]);
        }
        continue;
      }
      if (!NAME.test(value)) break;
      result.push(args[i]);
    }
    return result;
  };
  const functions = new Map(), definitionNames = new Set(), skippedFunctionParens = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type === 'word' && tokens[i + 1]?.value === '(' && tokens[i + 2]?.value === ')' && tokens[i + 3]?.value === '{') {
      functions.set(tokens[i + 3].start, { name: tokens[i].value, start: tokens[i + 3].start });
      definitionNames.add(tokens[i].start);
      skippedFunctionParens.add(tokens[i + 1].start); skippedFunctionParens.add(tokens[i + 2].start);
    }
    if (tokens[i].value === 'function' && tokens[i + 1]?.type === 'word') {
      const name = tokens[i + 1], brace = tokens[i + 2]?.value === '(' ? tokens[i + 4] : tokens[i + 2];
      if (brace?.value === '{') {
        functions.set(brace.start, { name: name.value, start: brace.start });
        definitionNames.add(name.start);
        if (tokens[i + 2]?.value === '(') { skippedFunctionParens.add(tokens[i + 2].start); skippedFunctionParens.add(tokens[i + 3].start); }
      }
    }
  }

  let command = [], commandPosition = true;
  let pending = '', condition = null, casePattern = false;
  let loopVariable = null, loopConditionRead = [];
  let groupDepth = 0, subshellDepth = 0, pipeline = false, pipelineHolds = 0;
  let andOrContinuation = false, andOrOpen = false, andOrChain = null;
  // 每条 and-or 串一个唯一编号：用串首命令位置当编号时，紧跟在 fi / done 后的串首命令为空，几条串会撞成同一编号（#176 审查 P1-15）
  let chainSeq = 0;
  const ifFrames = [], caseFrames = [], loopFrames = [];
  const braceKinds = [];

  const commit = (nameToken, scope, pos = nameToken.start) => assignments.push({ name: nameToken.value.match(ASSIGN)?.[1] ?? nameToken.value, pos, scope });
  const flush = (separator, options = {}) => {
    const words = command;
    if (words.length) {
      const visible = words.filter(token => token.type === 'word');
      const currentScope = path();
      const isolated = groupDepth > 0 || subshellDepth > 0 || pipeline || separator === '|' || separator === '|&' || separator === '&';
      const inCondition = Boolean(condition) || openCondition();
      const first = visible[0];
      const assignmentWords = visible.filter(isAssignment);
      const allAssignments = assignmentWords.length > 0 && visible.every(isAssignment);
      const maybeNegatedAssignments = visible[0]?.value === '!' ? visible.slice(1) : visible;
      const andOrNames = maybeNegatedAssignments.length > 0 && maybeNegatedAssignments.every(isAssignment) && !isolated && !hasRedirect(words)
        ? maybeNegatedAssignments.map(token => token.value.match(ASSIGN)[1]) : [];
      const commandAndOr = andOrChain ? { ...andOrChain, ops: [...andOrChain.ops] } : ((separator === '&&' || separator === '||') ? { id: chainSeq + 1, segment: 0, ops: [] } : null);
      commandGroups.push({ words, scope: currentScope, andOr: commandAndOr, andOrNames });
      const local = /^(?:local|export|readonly|declare|typeset)$/.test(first?.value ?? '');
      const localAssignments = local ? visible.slice(1).filter(isAssignment) : [];
      const readCommand = commandName(words) === 'read';
      const readPrefix = readCommand && visible.slice(0, visible.findIndex(token => token.value === 'read')).every(token => isAssignment(token) && /^IFS=/.test(token.value));
      const simpleAllowed = !isolated && !inCondition && !andOrContinuation && !hasRedirect(words) && !options.forceDeny;

      if (simpleAllowed) {
        if (allAssignments) for (const token of assignmentWords) commit(token, currentScope);
        else if (local) for (const token of localAssignments) commit(token, currentScope);
      }
      if (readCommand && readPrefix && !isolated && !inCondition && !andOrContinuation && !options.forceDeny) {
        for (const token of readNames(words)) assignments.push({ name: token.value, pos: token.start, scope: currentScope });
      }
      if (condition?.mode === 'loop' && condition.first && readCommand && readPrefix && groupDepth === 0 && subshellDepth === 0 && !andOrContinuation) {
        loopConditionRead = readNames(words).map(token => token.value);
      }
      if (condition) condition.first = false;
    }
    command = [];
    commandPosition = true;
    if (separator === '&&' || separator === '||') {
      const chain = andOrChain ?? { id: ++chainSeq, segment: 0, ops: [] };
      andOrChain = { id: chain.id, segment: chain.segment + 1, ops: [...chain.ops, separator] };
      andOrContinuation = true; andOrOpen = true; if (!pipelineHolds) pipeline = false;
    }
    else if (separator === '|' || separator === '|&') pipeline = true;
    else if (separator === '&' || separator === ';' || separator === ';;' || separator === ';&' || separator === ';;&') {
      if (!pipelineHolds) pipeline = false;
      andOrContinuation = false; andOrOpen = false; andOrChain = null;
    } else if (separator === 'newline' && (words.length || (!andOrOpen && !pipeline))) {
      if (!pipelineHolds) pipeline = false;
      andOrContinuation = false; andOrOpen = false; andOrChain = null;
    }
  };
  let pendingIfMerge = null;
  // 每个 if、每个 while/until 各自记「自己的条件列表还开着没有」，嵌套时内层的 then / fi / do 不会抹掉外层的状态（#176 审查 P1-14 第 3 轮）
  const openCondition = () => ifFrames.some(frame => frame.inCondition) || loopFrames.some(frame => frame.inCondition);
  const applyIfMerge = ({ frame, start, end }) => {
    const guaranteed = frame.branches.map(scope => new Set(assignments
      .filter(assignment => assignment.scope === scope && assignment.pos < start)
      .map(assignment => assignment.name)));
    for (const name of guaranteed[0] ?? []) {
      if (guaranteed.every(names => names.has(name))) assignments.push({ name, pos: end, scope: frame.parent });
    }
  };
  const addScope = token => { for (let p = token.start; p < token.end; p += 1) scopeAt[p] = path() || '@root'; };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i], value = token.value;
    if (pendingIfMerge) {
      if (token.type === 'newline' || (token.type === 'op' && value === ';')) applyIfMerge(pendingIfMerge);
      pendingIfMerge = null;
    }
    addScope(token);
    if (token.type === 'word') {
      const isPlain = !token.hasQuote && !token.hasSingle;
      const expectedControl = isPlain && ((condition?.mode === 'if' && value === 'then')
        || (condition?.mode === 'loop' && value === 'do')
        || (pending === 'for-header' && value === 'do')
        || (pending === 'case-header' && value === 'in'));
      const keyword = (commandPosition || expectedControl) && isPlain ? value : '';
      if (keyword === 'if') {
        const inPipeline = pipeline;
        // if 命令本身要在当前 shell 一定执行：是一条语句的开头，不在 and-or 后段、管道、命令组、子 shell 里（#176 审查 P1-14）
        // 也不能在别的条件列表里（if / elif / while 的条件可能整段不执行，#176 审查 P1-14 第 2 轮）
        const standalone = !inPipeline && !andOrContinuation && !command.length && groupDepth === 0 && subshellDepth === 0 && !condition && !pending && !openCondition();
        const frame = { pipeline: inPipeline, standalone, parent: path(), branches: [], hasElse: false, inCondition: true };
        if (inPipeline) pipelineHolds += 1;
        flush(';'); if (inPipeline) pipeline = true;
        ifFrames.push(frame); condition = { mode: 'if', first: false }; pending = 'if'; continue;
      }
      if (keyword === 'elif') {
        flush(';', { forceDeny: true }); pop('ifbranch'); condition = { mode: 'if', first: false }; pending = 'elif';
        if (ifFrames.at(-1)) ifFrames.at(-1).inCondition = true;
        continue;
      }
      if (keyword === 'then') {
        flush(';', { forceDeny: true });
        // 按最内层 if 自己的状态认 then，不看会被内层抹掉的 pending
        const frame = ifFrames.at(-1);
        if (frame?.inCondition) {
          push('ifbranch', token);
          frame.branches.push(path());
          frame.inCondition = false;
        }
        condition = null; pending = ''; commandPosition = true;
        continue;
      }
      if (keyword === 'else') {
        flush(';', { forceDeny: true }); pop('ifbranch'); push('ifbranch', token);
        ifFrames.at(-1).hasElse = true;
        ifFrames.at(-1).branches.push(path());
        commandPosition = true; continue;
      }
      if (keyword === 'fi') {
        flush(';', { forceDeny: true }); pop('ifbranch');
        const frame = ifFrames.pop();
        // 全分支合并要等 fi 之后确认整个 if 命令就此结束（下一个记号是换行、; 或文件结尾），
        // fi 后面跟 | & && || 重定向等都不合并（#176 审查 P1-14）
        if (frame?.standalone && frame.hasElse && frame.branches.length >= 2) pendingIfMerge = { frame, start: token.start, end: token.end };
        if (frame?.pipeline) pipelineHolds = Math.max(0, pipelineHolds - 1);
        condition = null; commandPosition = true; continue;
      }
      if (keyword === 'case') {
        const inPipeline = pipeline;
        if (inPipeline) pipelineHolds += 1;
        flush(';'); if (inPipeline) pipeline = true;
        caseFrames.push(inPipeline); push('case', token); pending = 'case-header'; casePattern = false; continue;
      }
      if (pending === 'case-header' && keyword === 'in') { pending = 'case-pattern'; casePattern = true; commandPosition = true; continue; }
      if (keyword === 'esac') {
        flush(';', { forceDeny: true }); pop('casebranch'); pop('case');
        if (caseFrames.pop()) pipelineHolds = Math.max(0, pipelineHolds - 1);
        pending = ''; casePattern = false; continue;
      }
      if (keyword === 'while' || keyword === 'until') {
        const inPipeline = pipeline;
        if (inPipeline) pipelineHolds += 1;
        flush(';'); if (inPipeline) pipeline = true;
        loopFrames.push({ pipeline: inPipeline, inCondition: true }); condition = { mode: 'loop', first: true }; pending = keyword; loopConditionRead = []; continue;
      }
      if (keyword === 'for' || keyword === 'select') {
        const inPipeline = pipeline;
        if (inPipeline) pipelineHolds += 1;
        flush(';'); if (inPipeline) pipeline = true;
        loopFrames.push({ pipeline: inPipeline, inCondition: false }); pending = 'for-header'; loopVariable = null; continue;
      }
      if (keyword === 'do') {
        const loopFrame = loopFrames.at(-1);
        const isLoop = pending === 'for-header' || pending === 'while' || pending === 'until' || Boolean(loopFrame?.inCondition);
        if (loopFrame?.inCondition) loopFrame.inCondition = false;
        const forName = loopVariable;
        flush(';', { forceDeny: true });
        const loopRead = condition?.mode === 'loop' ? loopConditionRead : [];
        if (isLoop) {
          push('loop', token);
          if (forName) assignments.push({ name: forName.name, pos: token.end, scope: path() });
          for (const name of loopRead) assignments.push({ name, pos: token.end, scope: path() });
        }
        condition = null; pending = ''; loopVariable = null; loopConditionRead = []; commandPosition = true; continue;
      }
      if (keyword === 'done') {
        flush(';', { forceDeny: true }); pop('loop');
        if (loopFrames.pop()?.pipeline) pipelineHolds = Math.max(0, pipelineHolds - 1);
        pending = ''; commandPosition = true; continue;
      }

      if (pending === 'case-header') {
        if (value === 'in') { pending = 'case-pattern'; commandPosition = true; }
        else commandPosition = false;
        continue;
      }
      if (pending === 'for-header') {
        if (!loopVariable && NAME.test(value) && value !== 'in') loopVariable = { name: value, pos: token.start };
        commandPosition = false; continue;
      }
      if (pending === 'case-pattern') {
        if (value.endsWith(')')) { push('casebranch', token); pending = ''; casePattern = false; commandPosition = true; }
        continue;
      }
      if (commandPosition && !RESERVED.has(value) && !definitionNames.has(token.start)) {
        if (keyword === 'function') { commandPosition = false; continue; }
      }
      command.push(token); commandPosition = false; continue;
    }

    if (token.type === 'brace' && value === '{') {
      const fn = functions.get(token.start);
      flush(';', { forceDeny: true });
      braceKinds.push(fn ? 'function' : 'group');
      if (fn) push('function', token, fn.name); else groupDepth += 1;
      commandPosition = true; continue;
    }
    if (token.type === 'brace' && value === '}') {
      flush(';', { forceDeny: true });
      if (braceKinds.pop() === 'function') pop('function'); else groupDepth = Math.max(0, groupDepth - 1);
      commandPosition = true; continue;
    }
    if (token.type === 'paren') {
      if (skippedFunctionParens.has(token.start)) continue;
      if (pending === 'case-header' || pending === 'case-pattern') { if (value === ')') { push('casebranch', token); pending = ''; casePattern = false; commandPosition = true; } continue; }
      if (value === '(') { flush(';', { forceDeny: true }); subshellDepth += 1; commandPosition = true; }
      else { flush(';', { forceDeny: true }); subshellDepth = Math.max(0, subshellDepth - 1); commandPosition = false; }
      continue;
    }
    if (token.type === 'newline') { flush('newline'); commandPosition = true; continue; }
    if (token.type === 'op') {
      if (pending === 'for-header' && value === ';') { commandPosition = true; continue; }
      if ((pending === 'case-header' || pending === 'case-pattern') && (value === '|' || value === ';&' || value === ';;' || value === ';;&')) {
        if (value !== '|') { pop('casebranch'); pending = 'case-pattern'; casePattern = true; }
        continue;
      }
      if (value === '|' || value === '|&') { flush(value); commandPosition = true; continue; }
      if (value === '&&' || value === '||') { flush(value); commandPosition = true; continue; }
      if (value === '&') { flush('&', { forceDeny: true }); commandPosition = true; continue; }
      if (value === ';' || value === ';;' || value === ';&' || value === ';;&') {
        flush(value, { forceDeny: value !== ';' });
        if (value !== ';' && blocks.at(-1)?.type === 'casebranch') { pop('casebranch'); pending = 'case-pattern'; casePattern = true; }
        commandPosition = true; continue;
      }
    }
    command.push(token); commandPosition = false;
  }
  if (pendingIfMerge) applyIfMerge(pendingIfMerge);
  flush(';');

  const isAssigned = (name, ref, refScope) => {
    const referenceGroup = commandGroups.find(group => (group.words[0]?.start ?? Infinity) <= ref && (group.words.at(-1)?.end ?? -Infinity) >= ref);
    if (referenceGroup?.andOr?.segment > 0) {
      const previous = commandGroups.find(group => group.andOr?.id === referenceGroup.andOr.id
        && group.andOr.segment === referenceGroup.andOr.segment - 1);
      // 前一段（第 i 段）在引用这一段开始时一定执行过：它是串首（i = 0），或它前面的运算符和引用前面的运算符相同
      // （A && X=1 && 引用、A || X=1 || 引用）；不同时（true || X=1 && 引用）X=1 可能被跳过（#176 审查 P1-13）
      const i = referenceGroup.andOr.segment - 1, ops = referenceGroup.andOr.ops;
      const executed = i === 0 || ops[i - 1] === ops[i];
      if (executed && previous?.andOrNames.includes(name) && previous.scope === referenceGroup.scope) return true;
    }
    return assignments.some(assignment => {
    if (assignment.name !== name || assignment.pos >= ref) return false;
    const assignPath = assignment.scope.split('/').filter(Boolean);
    const referencePath = refScope.split('/').filter(Boolean);
    const functionIndex = referencePath.findIndex(part => part.startsWith('function:'));
    if (functionIndex >= 0) {
      const functionBlock = referencePath[functionIndex];
      const isInsideFunction = assignPath[functionIndex] === functionBlock
        && assignPath.slice(0, functionIndex + 1).every((part, index) => referencePath[index] === part);
      if (isInsideFunction) return assignPath.every((part, index) => referencePath[index] === part);
      if (assignPath.length === 0) {
        const definitionPos = Number(functionBlock.slice(functionBlock.lastIndexOf('@') + 1));
        return assignment.pos < definitionPos;
      }
      return false;
    }
    return assignPath.every((part, index) => referencePath[index] === part);
    });
  };
  for (const group of commandGroups) {
    const words = group.words.filter(token => token.type === 'word');
    if (!words.some(token => token.value === '[' || token.value === '[[')) continue;
    const first = words[0]?.start ?? 0, last = words.at(-1)?.end ?? first;
    for (const match of src.slice(first, last).matchAll(OPTVAR)) references.push({ name: match[1] ?? match[2], pos: first + match.index });
  }
  return { tokens, assignments, references, isAssigned, scopeAt };
}
// 项目 docs/LESSONS.md「升级」行开头的层级词，和 hooks/lessons-remind.mjs 的 LEVELS 一致
const LEVELS = ['结构', '机检', '体检', '文字', '提醒'];
// 改动文件数到这个数就要写改前改后对照
const BIG_CHANGE = 100;
// 「### 改前改后功能对照」小节，或交接里的「- 改前改后功能对照：」一行
const COMPARE = /^(?:#{2,4} |- )改前改后功能对照/gm;
// 新加的窄屏写法（只查 scan 目录里、本分支相对 origin/main 新加的行）：max-width 断点、grid-cols-1 后接 sm/md/lg 前缀、汉堡菜单和底部标签栏组件名
const MOBILE = [/@media[^{]*\(\s*max-width/i, /\bgrid-cols-1\s+(?:sm|md|lg):/, /\b(?:Hamburger|BottomTab|BottomNav)\w*/];
// 「只做电脑版」除了 checkRules.exts，还查样式和模板文件
const UI_EXTRA = ['.css', '.scss', '.less', '.vue', '.svelte', '.html'];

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
    lines.forEach((text, i) => {
      if (TIME.some(r => r.test(text)) && !TIME_OK.test(text)) hit(file, i + 1, 'time', text);
      if (!isTest && text.includes('.listen(') && !LISTEN_OK.test(text)) hit(file, i + 1, 'listen', text);
    });
    const at = lines.findIndex(text => text.includes('.listen('));
    if (!isTest && at >= 0 && !ORIGIN_OK.test(src)) hit(file, at + 1, 'origin', lines[at]);
  }
  for (const file of config.scanSh.flatMap(dir => files(path.join(root, dir), ['.sh'], config.skipDirs))) {
    const src = fs.readFileSync(file, 'utf8');
    if (!SET_U.test(src)) continue;
    const lines = src.split('\n');
    const analysis = shellAssignments(src);
    const lineStarts = [];
    let lineOffset = 0;
    for (const line of lines) { lineStarts.push(lineOffset); lineOffset += line.length + 1; }
    const byLine = new Set();
    for (const ref of analysis.references) {
      const index = upperBound(lineStarts, ref.pos) - 1;
      const refScope = analysis.scopeAt[ref.pos] === '@root' ? '' : (analysis.scopeAt[ref.pos] || '');
      if (index >= 0 && !lines[index].trimStart().startsWith('#') && !analysis.isAssigned(ref.name, ref.pos, refScope)) byLine.add(index);
    }
    for (const i of byLine) hit(file, i + 1, 'optvar', lines[i]);
  }
  const pkgFile = path.join(root, 'package.json');
  if (fs.existsSync(pkgFile)) {
    const text = fs.readFileSync(pkgFile, 'utf8'), pkg = JSON.parse(text), lines = text.split('\n');
    const at = key => lines.findIndex(line => line.includes(`"${key}":`)) + 1;
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(n => !config.allowedDeps.includes(n))) hit(pkgFile, at(name), 'deps', name);
  }
  if (on('lessons')) checkLessons(root, hit);
  // 只看本分支改动的检查共用一个起点；没有 origin/main 跳过，有 origin/main 却找不到起点要报，不能静默当成通过
  if (BRANCH_ONLY.some(on)) {
    const git = gitIn(root);
    const base = branchBase(git);
    if (base === undefined) hit(path.join(root, '.git'), 1, 'nobase', 'git merge-base origin/main HEAD 失败');
    else if (base) {
      if (on('bigchange')) checkBigChange(root, hit, git, base);
      if (on('desktop')) checkDesktopOnly(root, hit, git, base, config);
      if (on('untested')) checkUntested(root, hit, git, base, config);
      if (on('budget')) checkBudget(root, hit, git, base, config);
      if (on('admission')) checkAdmission(root, hit, git, base, config);
      if (on('docrefs')) checkDocRefs(root, hit, git, base);
      if (on('chrome')) checkFormalChrome(root, hit, git, base, config);
      if (LINE_RULES.some(r => on(r.kind))) checkLines(root, hit, git, base, config, on);
      if (on('stalecopy')) checkStaleCopies(root, hit, git, base, config);
    }
  }
  return found;
}

function upperBound(values, target) {
  let low = 0, high = values.length;
  while (low < high) { const mid = (low + high) >>> 1; if (values[mid] <= target) low = mid + 1; else high = mid; }
  return low;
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

const untrackedFiles = git => git('ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(Boolean);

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

// mobileOk 名单的一项（相对仓库根目录）转成正则：* 不跨目录，** 跨任意层目录，? 是一个字符，别的照字面。
// u：? 按字符算（表情等也是一个）；s：** 跨过名字里带换行的目录（#187 审查 P3-03）
export const globRe = pattern => new RegExp(`^${pattern.replace(/^(?:\.\/)+/, '').replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, t => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[t] ?? `\\${t}`)}$`, 'us');

// 本分支新加的行里有窄屏写法就报（全局规则「产品界面只做电脑版」）。范围同别的检查：checkRules.scan 目录（按路径前缀，
// 多层目录如 apps/web/src 也认）、跳过 skipDirs；已有的响应式代码不报；mobileOk 名单里的文件（常浩点名要手机版的）不查
function checkDesktopOnly(root, hit, git, base, { scan, exts, skipDirs, mobileOk }) {
  // 「.」「./」是整个仓库（#187 审查 P1-01），规范成空前缀
  const dirs = scan.map(d => d.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')).map(d => (d === '.' ? '' : d));
  const uiExts = [...new Set([...exts, ...UI_EXTRA])];
  const named = mobileOk.map(globRe);
  const isUi = file => uiExts.includes(path.extname(file)) && dirs.some(d => !d || file.startsWith(`${d}/`)) && !file.split('/').some(part => skipDirs.includes(part)) && !named.some(r => r.test(file));
  const check = (file, line, text) => { if (MOBILE.some(r => r.test(text))) hit(path.join(root, file), line, 'desktop', text); };
  addedLines(root, git, base, isUi, check);
}

// 仓库里写着某个写法的代码文件（含没跟踪的）；没有命中时 git grep 退出码是 1
function codeWith(git, args) {
  try { return git('grep', '-l', '-z', '-I', '--untracked', ...args).split('\0').filter(f => f && isCode(f)); } catch { return []; }
}

// 一行就认得出来的坑（line-rules.mjs）；特别长的行是压缩过的产物，不看
function checkLines(root, hit, git, base, config, on) {
  addedWithSource(root, git, base, config, f => LINE_RULES.some(r => r.files.test(f)), (file, line, text, src, before) => {
    if (text.length > 3000) return;
    const ctx = { file, src, before, has: (re, want = () => true) => codeWith(git, ['-E', '-e', re]).some(f => f !== file && want(f)) };
    for (const r of brokenBy(text, ctx, on)) hit(path.join(root, file), line, r.kind, text);
  });
}

// 改了一份取值清单、别处还留着旧的一份（G-31）。测试文件里的不算：没改对的话测试自己会红
function checkStaleCopies(root, hit, git, base, { skipDirs }) {
  const want = f => isCode(f) && !isTestFile(f) && !f.split('/').some(part => skipDirs.includes(part));
  // 子模块、没落盘的读不出内容，当成空的：没有清单就没有可比的
  const orEmpty = get => { try { return get(); } catch { return ''; } };
  const read = f => orEmpty(() => fs.readFileSync(path.join(root, f), 'utf8'));
  const seen = new Set();
  // -z 的输出：M、文件；改名的是 R 加相似度、旧名、新名
  const changed = git('diff', '--name-status', '-z', '--relative', '--find-renames', '--diff-filter=MR', base).split('\0').filter(Boolean);
  while (changed.length) {
    const [old, file = old] = changed.splice(0, changed[0].startsWith('R') ? 3 : 2).slice(1);
    if (!want(file)) continue;
    const othersWith = value => codeWith(git, ['-w', '-F', '-e', value]).filter(f => f !== file && want(f)).map(f => ({ file: f, src: read(f) }));
    for (const s of staleCopies(file, orEmpty(() => git('show', `${base}:./${old}`)), read(file), othersWith)) {
      if (seen.has(`${s.file}:${s.at}`)) continue;
      seen.add(`${s.file}:${s.at}`);
      hit(path.join(root, s.file), s.at, 'stalecopy', `${s.set.join('、').slice(0, 120)}（改过的那份在 ${file}:${s.line}）`);
    }
  }
}

// 本分支新加的每一行（含没提交的和未跟踪的文件）交给 check(文件, 行号, 文字)；want 决定看哪些文件
function addedLines(root, git, base, want, check) {
  // 改名照认（--find-renames）：用户关了 diff.renames 时，改名的文件会整份显示成新加，把原有的响应式代码也报出来。
  // 前缀写死成 a/ b/：用户开了 diff.noprefix、diff.mnemonicPrefix 也照样按 b/ 切出文件名；文件头和 hunk 的认法见 change-guard 的 parseDiff
  for (const d of parseDiff(git('diff', '-U0', '--relative', '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base)))
    if (d.path && want(d.path)) for (const a of d.added) check(d.path, a.line, a.text);
  // 只读普通文件：符号链接本身不是源码（git 只记它指向哪），不跟过去读（lstat）；读不了的跳过，不让整个检查崩掉、拦下推送
  const isFile = f => { try { return fs.lstatSync(path.join(root, f)).isFile(); } catch { return false; } };
  for (const untracked of untrackedFiles(git).filter(f => want(f) && isFile(f))) {
    let src;
    try { src = fs.readFileSync(path.join(root, untracked), 'utf8'); } catch { continue; }
    src.split('\n').forEach((text, i) => check(untracked, i + 1, text));
  }
}

// 本分支新加的行，连同它所在的整个文件一起给检查。每个文件只读一次；
// 读不了的（符号链接、子模块、稀疏检出没落盘的）只凭新加的行判断，不让整个检查崩掉、拦下推送（#341 审查 P1-03）
function addedWithSource(root, git, base, { skipDirs }, want, check) {
  const added = new Map();
  addedLines(root, git, base, f => want(f) && !f.split('/').some(part => skipDirs.includes(part)), (file, line, text) => {
    if (!added.has(file)) added.set(file, []);
    added.get(file).push({ line, text });
  });
  for (const [file, lines] of added) {
    const at = path.join(root, file);
    let now = '';
    try { if (fs.lstatSync(at).isFile()) now = fs.readFileSync(at, 'utf8'); } catch { /* 只凭新加的行判断 */ }
    const source = `${lines.map(l => l.text).join('\n')}\n${now}`;
    const all = now.split('\n');
    for (const { line, text } of lines) check(file, line, text, source, all[line - 2] ?? '');
  }
}

// 后台启动正式版 Chrome（G-55）：判断一行要看整个文件里有没有启动代码
function checkFormalChrome(root, hit, git, base, config) {
  addedWithSource(root, git, base, config, f => CODE_FILE.test(f), (file, line, text, source) => { if (launchesFormalChrome(text, source)) hit(path.join(root, file), line, 'chrome', text); });
}

// 没有测试保护的已有代码被大改（判定见 change-guard.mjs）。只看已提交的；申明了「无法测试」的不拦，合并前送审。
// 拦下时记一笔，每周汇总数「被拦了几次」
function checkUntested(root, hit, git, base, { skipDirs }) {
  const found = untestedChanges(git, base, 'HEAD', { skipDirs }).filter(u => !u.waived);
  for (const u of found) hit(path.join(root, u.file), 1, 'untested', `本分支删改了 ${u.deleted} 行，改之前没有测试提到它`);
  if (found.length) logEvent({ event: 'untested-blocked', root: path.basename(root), files: found.map(u => u.file) });
}

// 某一版里这个文件多少字节；那一版没有这个文件算 0
const sizeAt = (git, rev, file) => {
  try { return Number(git('cat-file', '-s', `${rev}:./${file}`).trim()); } catch { return 0; }
};

// 篇幅预算和新规则准入都按已提交的那一版判断（默认 HEAD，推的是别的分支时是那个分支，见 checkPushed），不看工作区：
// 推送出去的是提交，工作区里没提交的改动既不能把已提交的增长盖过去，也不该连累一次本来合规的推送（#213 审查 AK209-P1-02）。

// 篇幅预算：超了上限的规则文件只许变小。只在超限时才和起点比，所以存量超限的文件不用先清完才能推送，但再加就得先减。
// 没超限的随便改；没有 origin/main（新项目、浅克隆的 CI）时跳过，和别的看本分支改动的检查一样
function checkBudget(root, hit, git, base, { budgets }, rev = 'HEAD') {
  for (const [file, limit] of Object.entries(budgets)) {
    const size = sizeAt(git, rev, file);
    if (size <= limit) continue;
    const before = sizeAt(git, base, file);
    if (size > before) hit(path.join(root, file), 1, 'budget', `${file} 现在 ${size} 字节，上限 ${limit}，比 origin/main 上（${before} 字节）又大了 ${size - before} 字节`);
  }
}

// 新规则准入：规则文件加起来比起点大了，就看本分支每个让它变大的提交：有几个这样的提交，提交说明里就要有几行写清的「强制：…」。
// 按总量算：把一段话从一个规则文件挪到另一个不算变大；删旧的换新的（一进一出）也不算，合并时也一样只看净增。
// 按提交数对行数，不是「分支里有一行就行」：不然先写一行申报，后面再加多少条规则都放行。
// 前面写漏、写坏的不用改历史，后面补一次提交（可以是空提交）写对就行；记账办法见 checkAdmission。
const ENFORCED = /^强制[：:][ \t]*(.*)$/gm;
const NEEDS_REASON = /^(只靠文字|不适用)(?:[，,：:\s]+(.*))?$/;
// 写的是不是一个找得到的机制：带扩展名的文件名；或者一个英文名字（规则名、工具名，如 desktop、Makefile、lint）加上它是什么（规则、检查、钩子、测试、CI）。
// 只说「检查一遍」「钩子里加一下」不算：没有名字，找不到（#213 审查 AK209-P2-03）。写的机制是不是真的存在，机器不验，靠人看。
const FILE_NAME = /[\w一-鿿./-]+\.(?:mjs|cjs|js|ts|py|sh|ya?ml|json|rules|toml)\b/;
const KIND_CN = /规则|检查|钩子|测试|机检|体检/;
const KIND_EN = new Set(['hook', 'test', 'target', 'check', 'lint']);
// 要有一个名字，再加一个类别，而且是两个不同的词（#213 审查 AK209-P2-03）：
// 名字是不属于类别词的英文词（至少 3 个字符，CI 两个字符也算名字）；类别是上面的中文或英文类别词。
// 单独一个 test、lint，或 check lint、test target 这样两个类别词凑一起，都没说出是哪个检查，不算
const isMechanism = line => {
  if (FILE_NAME.test(line)) return true;
  const words = (line.match(/[A-Za-z][\w.-]*/g) || []).map(w => w.toLowerCase());
  const named = words.some(w => (w.length >= 3 || w === 'ci') && !KIND_EN.has(w));
  return named && (words.some(w => KIND_EN.has(w)) || KIND_CN.test(line));
};
// 原因不能是凑数的：至少 6 个字、4 种不同的字（挡住 xxxx、。。。。这类）
const realReason = text => text.length >= 6 && new Set(text).size >= 4;
// 「只靠文字」光有原因不放行（agent-kit#273，常浩 2026-12-12 批）：一周收了 28 条全是凭一句理由进来的。还要写一样依据：
// 实测证据在哪（路径、链接或 issue 号），或者常浩哪天批的。是不是真的，机器不验，每周清单（tools/bloat.mjs）照样列出来给人看
const BASIS = /[，,；;。\s]*(?:证据[：:]\s*(?:https?:\/\/\S+|[^\s，；。]*\/[^\s，；。]+|[\w./-]*#\d+)|常浩\s*\d{4}-\d{2}-\d{2}\s*批(?:准|的)?)/g;
// 一段提交说明里的「强制：」行：{ ok: 写清的几行, bad: 没写清的那行怎么不对, textOnly: 申报只靠文字的几行，没写依据的也在内 }。
// 代码块里的是示例，不算：``` 和 ~~~ 两种围栏都认
export function admissionLines(message) {
  let ok = 0, bad = '';
  const textOnly = [];
  const text = String(message).split('\n').reduce((acc, line) => {
    const fence = line.match(/^\s*(```|~~~)/)?.[1];
    if (fence && (!acc.fence || acc.fence === fence)) acc.fence = acc.fence ? '' : fence;
    else if (!acc.fence) acc.lines.push(line);
    return acc;
  }, { fence: '', lines: [] }).lines.join('\n');
  for (const [, raw] of text.matchAll(ENFORCED)) {
    const line = raw.trim();
    const m = line.match(NEEDS_REASON);
    const reason = (m?.[2] || '').replace(BASIS, '').trim();
    const reasoned = m ? realReason(reason) : isMechanism(line);
    const byText = m?.[1] === '只靠文字';
    if (reasoned && byText) textOnly.push(line);
    if (reasoned && (!byText || m[2].search(BASIS) >= 0)) ok += 1;
    else if (reasoned && !bad) bad = `「强制：${line}」没写清：「只靠文字」还要写依据：「证据：实测记录的路径或链接」，或「常浩 YYYY-MM-DD 批」。能转成检查、钩子或测试的先转`;
    else if (!bad) bad = `「强制：${line}」没写清：${m ? `「${m[1]}」后面要跟说得清的原因（至少 6 个字）` : '要写出检查、钩子或测试的名字和位置（如 tests/a.test.mjs、check-rules 的 budget 规则）'}`;
  }
  return { ok, bad, textOnly };
}

// 记账只沿「本分支自己的主线」走，是一条直线，不看整张提交图（#213 审查 AK209-P1-01、P1-03）：
// - 主线：从要推送的那个提交往回走，每到一个合并提交，走不在 origin/main 上的那个父提交（都不在就走第一个）。
//   这样把 main 合进分支时不会拐到 main 上去；CI 检出的 PR 合成合并提交（第一个父提交是 main）会走到 PR 自己的提交上。
// - 每个主线提交量一个数：这一版的规则文件，比它和 origin/main 的共同起点多出多少字节（「本分支多出来的」）。
//   这个数比主线上前一个提交大，就欠一行。合并 main 进来，两边一起变，这个数不变，不欠；
//   合并别的分支带进来的规则、解决冲突时净增的规则，都记在这个合并提交头上，由它（或后面的主线提交）申报。
// - 只认主线提交的提交说明。旁支上的申报、旁支把总量带回起点，都不影响主线的账：
//   旁支回到起点不代表主线撤销了增长，旁支多写的申报也不能替主线还账。
// - 申报不能预存：变大之前多写的行不能抵后面新加的规则；写漏的由后面的主线提交补。
// - 主线上某一版已经不比起点多了，之前的账清零：那些加的确实已经从这条线上删掉。
// 按字节总量算，分不出「加了 5 个字节、同时删了 10 个」：一进一出不查是有意的，普通提交和合并提交同一个口径。
function checkAdmission(root, hit, git, base, { ruleFiles }, rev = 'HEAD') {
  const named = ['AGENTS.md', 'CLAUDE.md', ...ruleFiles].map(globRe);
  const isRule = file => named.some(r => r.test(file));
  // 某一版里每个规则文件多少字节（ls-tree -l 直接给出大小）
  const trees = new Map();
  const sizesAt = at => {
    if (!trees.has(at)) trees.set(at, new Map(git('ls-tree', '-r', '-l', '-z', at, '.').split('\0').flatMap(row => {
      const m = row.match(/^\S+ blob \S+\s+(\d+)\t(.*)$/s);
      return m && isRule(m[2]) ? [[m[2], Number(m[1])]] : [];
    })));
    return trees.get(at);
  };
  const totalAt = at => [...sizesAt(at).values()].reduce((a, b) => a + b, 0);
  const total = totalAt(rev);
  if (total <= totalAt(base)) return;
  // 本分支上的提交（不在 origin/main 上的）和各自的父提交
  const parentsOf = new Map(git('rev-list', '--parents', `${base}..${rev}`).split('\n').filter(Boolean).map(l => l.split(' ')).map(([sha, ...ps]) => [sha, ps]));
  const mainline = [];
  for (let at = git('rev-parse', rev).trim(); parentsOf.has(at);) {
    mainline.unshift(at);
    const ps = parentsOf.get(at);
    at = ps.find(p => parentsOf.has(p)) ?? ps[0];
  }
  // 本分支多出来的：这一版比它和 origin/main 的共同起点多多少。起点随合并 main 往前挪，所以每个提交各算各的
  const extra = at => {
    try { return totalAt(at) - totalAt(git('merge-base', 'origin/main', at).trim()); } catch { return totalAt(at) - totalAt(base); }
  };
  let grew = [], ok = 0, bad = '', prev = 0;
  for (const sha of mainline) {
    const [title, body] = git('log', '-1', '--format=%h %s%x1f%B', sha).split('\x1f');
    const lines = admissionLines(body);
    if (lines.bad) bad = lines.bad;
    const now = extra(sha);
    if (now <= 0) [grew, ok] = [[], 0];
    else if (now > prev) {
      ok = Math.min(ok, grew.length);
      grew.push([sha, title]);
    }
    ok += lines.ok;
    prev = now;
  }
  // 主线上没找出是哪个提交（少见），但整条分支确实变大了：至少要一行
  const need = Math.max(grew.length, 1);
  if (ok >= need) return;
  const before = sizesAt(base);
  const bigger = [...sizesAt(rev)].filter(([f, n]) => n > (before.get(f) ?? 0)).map(([f]) => f);
  const where = grew.length ? `本分支有 ${grew.length} 个提交让它变大（${grew.map(g => g[1]).join('；')}）` : '说不清是哪个提交加的';
  hit(path.join(root, bigger[0] ?? 'AGENTS.md'), 1, 'admission', `规则文件（${bigger.join('、')}）比 origin/main 上多了 ${total - totalAt(base)} 字节，${where}，提交说明里写清的「强制：」只有 ${ok} 行${bad ? `（${bad}）` : ''}`);
}

// 文档指路：什么算指路、怎么算断，见 doc-refs.mjs。也按已提交的那一版判断；原来就断的不拦，不然存量没清完的仓库一次都推不出去
function checkDocRefs(root, hit, git, base, rev = 'HEAD') {
  for (const r of newlyDangling(git, base, rev)) hit(path.join(root, r.file), r.line, 'docrefs', `${r.ref}：${r.why}`);
}

// 推送的不是当前检出的分支时（git push origin 别的分支、git push --all），推出去的那个提交也要过篇幅预算、新规则准入和文档指路：
// 别的检查看的是工作区，管不到它（#213 审查 AK209-P1-04）。设置用当前这份；没有 origin/main、或那个提交就在 origin/main 上，跳过
export function checkPushed(root, sha, config = readConfig(root, Object.keys(RULES)).checkRules) {
  if (!config) return [];
  const on = kind => !config.off.includes(kind);
  const found = [];
  const hit = (file, line, kind, text) => on(kind) && found.push({ file: path.relative(root, file), line, kind, rule: RULES[kind], text: text.trim() });
  const git = gitIn(root);
  const base = branchBase(git, 'main', sha);
  if (base === undefined) hit(path.join(root, '.git'), 1, 'nobase', `git merge-base origin/main ${sha} 失败`);
  else if (base) {
    if (on('budget')) checkBudget(root, hit, git, base, config, sha);
    if (on('admission')) checkAdmission(root, hit, git, base, config, sha);
    if (on('docrefs')) checkDocRefs(root, hit, git, base, sha);
  }
  return found;
}

// 设置文件有没提交的改动时不查、直接拦：检查按工作区这份设置跑，推出去的却是已提交的那份。
// 临时把检查关掉、把预算调高、把规则文件名单改短，推完再还原，就能整个绕过去（#213 审查 AK209-P1-02）。
// 返回要报的话；没问题、不在 git 仓库里、还没有提交时返回空串
export function configDrift(root) {
  const git = gitIn(root);
  try { git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}'); } catch { return ''; }
  const dirty = git('status', '--porcelain', '--', CONFIG_FILE).trim();
  return dirty ? `${CONFIG_FILE} 有没提交的改动（${dirty.slice(0, 2).trim()}）：推送前检查按这份设置跑，推出去的却是已提交的那份。先提交或还原它再推` : '';
}

// 打印结果，返回退出码。root 是被检查的仓库根目录
export function report(root, log = console) {
  const drift = configDrift(root);
  if (drift) {
    log.error(drift);
    return 1;
  }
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
