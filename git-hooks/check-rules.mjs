// 通用规则检查（各仓库共用一份）：只查机器能判定的几条（AGENTS.md「规则」；全局坑 G-02、G-07、G-08；LESSONS「升级」行；大改动的改前改后对照；产品界面只做电脑版；规则文件的篇幅预算和新规则准入）。
// 扫哪些目录、允许哪些依赖、关掉哪几条，写在被检查仓库的 scripts/hooks.json（写法见 config.mjs），不在这里改。
// 推送前由 pre-push.mjs 调用；CI 上要跑的仓库检出 agent-kit 的固定提交后跑：node <agent-kit>/git-hooks/check-rules.mjs <仓库根目录>
// 项目长出自己的硬规矩、且能机检的，先问是不是各仓库都适用：适用的照 RULES 的样子往下加，只一个仓库用的写进那个仓库自己的测试。
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, isEntry, readConfig } from './config.mjs';
import { UNTESTED_MIN, branchBase, gitIn, logEvent, parseDiff, untestedChanges } from './change-guard.mjs';

export const RULES = {
  listen: '本机服务只监听 127.0.0.1（AGENTS.md 规则）',
  deps: `依赖只许白名单里的；要加依赖，先改 ${CONFIG_FILE} 的 checkRules.allowedDeps，并在交接里说明理由（AGENTS.md 规则）`,
  time: '页面上的时间经统一的格式化函数按北京时间显示，不直接截取 ISO 字符串（全局坑 G-02）；截取的确实是北京时间字符串时，在行内注释写「北京时间」',
  origin: '开了本机服务的入口要校验来源（Host 是本机、Origin 同源）再处理写请求，只监听 127.0.0.1 挡不住浏览器里的任意网页（全局坑 G-07）；校验放在别的文件时，在 listen 那一行注释写「来源校验见 xxx」',
  optvar: '带 set -u 的脚本里，可选开关要写成 ${X:-}，裸引用在变量没设时会让整段退出（全局坑 G-08）',
  lessons: 'docs/LESSONS.md 每条坑都要有「- 升级：」一行，开头是〔结构〕〔机检〕〔体检〕〔文字〕〔提醒〕之一，后面写状态和去处，如「- 升级：〔提醒〕未升级。」「- 升级：〔机检〕已升级（2026-11-18，#12）：agent-kit git-hooks/check-rules.mjs 的 xx 规则」；层级怎么选见全局 LESSONS「怎么升级」',
  bigchange: '一次改动 100 个文件及以上（当前分支相对 origin/main，含未提交和未跟踪的），CURRENT.md 的交接里要新增一节「### 改前改后功能对照」：逐项写原有功能、改后还在不在、怎么核对的（docs/templates/handoff.md）',
  desktop: '产品界面只做电脑版（全局规则「产品界面只做电脑版」）：不新加窄屏断点、先手机后电脑的类、汉堡菜单和底部标签栏。常浩点名要手机版的页面，把文件写进 scripts/hooks.json 的 checkRules.mobileOk（可用 * ** ?），并在「说明」里写哪天点的名；已有的响应式代码不动，这条只查本分支新加的行；项目写明支持手机的，在 scripts/hooks.json 的 checkRules.off 关掉 desktop 并在「说明」里写依据',
  untested: `没有测试保护的代码不许大改结构（全局规则「代码库归你」，agent-kit#210）：本分支对一个已有代码文件删改了 ${UNTESTED_MIN} 行及以上，而它在本分支第一次被改之前没有任何测试文件提到它。先单独提交一组记录现有行为的测试（测试要在改它之前的提交里），再改结构；确实没法测的（界面、外部系统），只做最小改动，并在提交正文写一行「无法测试：<路径> <原因>」，这一项转成合并前必须送另一家模型审的项`,
  budget: `规则文件有篇幅上限（AGENTS.md、CLAUDE.md 各 20,000 字节，别的文件和别的数字写在 ${CONFIG_FILE} 的 checkRules.budgets）：超了上限的文件不能再比 origin/main 上大，要加先减，把过期、重复、已由机器强制的内容删掉、合并或挪进归档文件（如 docs/history/），腾出地方再加。调高上限要常浩同意，并在 ${CONFIG_FILE} 的「说明」里写哪天同意的`,
  admission: `规则文件（AGENTS.md、CLAUDE.md 和 ${CONFIG_FILE} 的 checkRules.ruleFiles）变大时，本分支每个让它变大的提交都要在提交说明里对应一行，写明新规则靠什么强制执行：「强制：<检查、钩子或测试的名字和位置>」（写漏了，后面补一次提交写上就行）。只能靠 AI 自觉的规则默认不收，确实没法交给机器的写「强制：只靠文字，<为什么机器判不了>」；加的不是规则（事实、导航、说明）写「强制：不适用，<加的是什么>」`,
  nobase: '找不到本分支的起点：origin/main 存在，但和 HEAD 没有共同提交（常见于浅克隆，或远端历史被改写）。只看本分支改动的几项检查（只做电脑版、改前改后对照、篇幅预算、新规则准入、没测试保护的大改）没法执行，不能当成通过；浅克隆的先 git fetch --unshallow 再重跑',
};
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

// 脚本自己赋过值的变量（不是可选开关，G-08 不报；agent-autoloop 带回，#141 审查后收紧）。只认能确定落在当前 shell、
// 而且会留下来的赋值（宁可多报，不漏报）：
// - 一段命令全是 X=… 的（X=1、A=1 B=2、X=$(cmd)；含 if ! X=$(…)、then / do 之后）；
// - local / export / readonly / declare / typeset 后的每个 X=…；for X in；read 读进的变量。
// 不算：注释、引号里的字符串（echo "x && DEBUG=1"）、只给一条命令设的 X=1 cmd 和 env X=1 cmd、
// 命令替换 $(…) 和反引号里的、子 shell ( … ) 里的、here-doc 正文（#141 审查第 1、2 轮 P2-01）。
// 管道任一段、& 放后台的命令里的赋值和 read 也不算（在子 shell 里，#176 审查 P1-03）；管道里的 while read 只对它自己的循环体有效。
// 已知不支持（真实脚本里没出现过，2026-12-07 统计；测试钉住当前结果，真实情况应为所述行为，改扫描器时同步改测试）：
// - DEBUG='0' 后引用：当前报（多报，写 ${DEBUG:-} 可绕开）。
// - $(# ) comment 中的 )：当前不报（漏报）；Y=1 check 不记为顶层调用：当前不报（漏报）。
// - X=1 >/dev/null 后引用：当前报（多报）。
// - 管道某一段本身是判断（f() { DEBUG=0; printf x | [ -n "$DEBUG" ]; }）：当前报（多报，#176 审查 P1-08）。
//   管道前缀只加在管道开始时那一段的赋值上，引用一侧带前缀、外层赋值不带。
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
  const root = { id: '', type: 'root', parent: null };
  const stack = [root];
  const scopeAt = Array(src.length).fill('');
  const assignments = [], references = [], commandGroups = [];
  const ordinaryGroups = [];
  // 每个 { 是函数体还是普通命令组，} 按它弹：普通组不进块栈，只看栈顶会把函数里的组的 } 当成函数结尾
  const braces = [];
  let pendingClosedGroup = null;
  let pipeline = null;
  const path = () => stack.slice(1).map(b => b.id).join('/');
  const scopeFor = () => [pipeline?.id, path()].filter(Boolean).join('/');
  let command = [], commandPosition = true, pending = null, pendingCondition = null;
  let ifFrames = [], control = [], andor = null;
  const makeBlock = (type, token, label = '') => {
    const id = `${type}${label ? `:${label}` : ''}@${token.start}`;
    return { id, idPath: [path(), id].filter(Boolean).join('/'), type, parent: path(), label };
  };
  const push = (type, token, label = '') => stack.push(makeBlock(type, token, label));
  const pop = type => { const at = stack.map(x => x.type).lastIndexOf(type); if (at > 0) stack.splice(at); };
  const assignmentTokens = words => words.filter(t => t.type === 'word' && !t.hasSingle && ASSIGN.test(t.value));
  const commandName = words => {
    const redirect = /^(?:<<-?|>>?|>&|<&|>\|)$/;
    for (let i = 0; i < words.length; i += 1) {
      const token = words[i], value = token.value;
      if (token.type === 'op' && redirect.test(value)) { i += 1; continue; }
      if (token.type !== 'word') continue;
      if (value === '!' || ASSIGN.test(value)) continue;
      if (/^\d+$/.test(value) && redirect.test(words[i + 1]?.value || '')) continue;
      if (/^(?:\d+)?(?:>>?|<|<>|>&|<&|>\||&>)\S/.test(value)) continue;
      if (/^(?:\d+)?(?:>>?|<|<>|>&|<&|>\||&>)$/.test(value)) { i += 1; continue; }
      return value;
    }
    return '';
  };
  const isolateGroup = group => {
    if (!group || group.isolated) return;
    group.isolated = true;
    // 组节点插在它真实的词法位置：组外路径（{ 所在的作用域）之后，组内更深的路径之前。
    // 放在整条路径最前面的话，函数、if 里的组会连外层的赋值也认不出（#176 审查 P1-08 指出的同类问题）
    const node = `group@${group.start}`;
    const base = scopeAt[group.start] === '@root' ? '' : scopeAt[group.start];
    const insert = scope => {
      if (!base) return [node, scope].filter(Boolean).join('/');
      if (scope === base) return `${base}/${node}`;
      if (scope.startsWith(`${base}/`)) return `${base}/${node}/${scope.slice(base.length + 1)}`;
      return [node, scope].filter(Boolean).join('/');
    };
    for (let p = group.start + 1; p < group.end; p += 1) scopeAt[p] = insert(scopeAt[p] === '@root' ? '' : scopeAt[p]);
    for (const a of assignments) if (a.pos > group.start && a.pos < group.end) a.scope = insert(a.scope);
  };
  const recordCommand = (terminator, background = false) => {
    if (!command.length) {
      // 运算符后的换行是续行，保留同一条 and-or / 管道串的编号与段序。
      if (terminator === ';' || terminator === '&' || (terminator === 'newline' && !andor && !pipeline)) { andor = null; pipeline = null; }
      return;
    }
    const words = command;
    const effectiveWords = words.filter(t => !(t.type === 'word' && t.value === '!' && t.commandPosition));
    const names = assignmentTokens(effectiveWords);
    const first = effectiveWords.find(t => t.type === 'word');
    const readAt = commandName(words) === 'read' ? words.findIndex(t => t.type === 'word' && t.value === 'read' && !t.hasSingle) : -1;
    const allAssignments = names.length > 0 && effectiveWords.every(t => t.type !== 'word' || names.includes(t));
    const localCommand = first && /^(?:local|export|readonly|declare|typeset)$/.test(first.value);
    const scope = scopeFor();
    const inLoopCondition = pendingCondition?.mode === 'loop';
    if (!background) {
      if (localCommand) for (const t of names) assignments.push({ name: t.value.match(ASSIGN)[1], pos: t.start, scope, andor: andor ? { id: andor.id, ops: andor.ops, segment: andor.segment } : null });
      else if (allAssignments) for (const t of names) assignments.push({ name: t.value.match(ASSIGN)[1], pos: t.start, scope, andor: andor ? { id: andor.id, ops: andor.ops, segment: andor.segment } : null });
      else if (readAt >= 0 && !inLoopCondition) {
        const flags = words.slice(readAt + 1);
        for (let j = 0; j < flags.length; j += 1) {
          const t = flags[j];
          if (t.value.startsWith('-')) { if (/^-[adinNptu]$/.test(t.value)) { j += 1; if (t.value === '-a' && flags[j]?.type === 'word') assignments.push({ name: flags[j].value, pos: flags[j].start, scope, andor: andor ? { id: andor.id, ops: andor.ops, segment: andor.segment } : null }); } continue; }
          if (t.type !== 'word' || !NAME.test(t.value)) break;
          assignments.push({ name: t.value, pos: t.start, scope, andor: andor ? { id: andor.id, ops: andor.ops, segment: andor.segment } : null });
        }
      }
    }
    commandGroups.push({ words, background, andor: andor ? { id: andor.id, ops: [...andor.ops], segment: andor.segment } : null, terminator });
    command = []; commandPosition = true;
    if (terminator === '&&' || terminator === '||') {
      if (!andor) andor = { id: words[0]?.start ?? 0, ops: [], segment: 0 };
      andor.ops.push(terminator); andor.segment += 1; pipeline = null;
    } else if (terminator === '|' || terminator === '|&') {
      if (!pipeline) {
        pipeline = { id: `pipeline@${words[0]?.start ?? 0}` };
        for (const a of assignments) if (a.pos >= (words[0]?.start ?? 0) && a.pos <= (words.at(-1)?.end ?? 0)) a.scope = [pipeline.id, a.scope].filter(Boolean).join('/');
      }
    } else if (terminator === ';' || terminator === 'newline' || terminator === '&' || terminator === ';;' || terminator === ';&' || terminator === ';;&') { andor = null; pipeline = null; }
    if (background) { andor = null; pipeline = null; }
  };
  const plainWord = token => token.type === 'word' && !token.hasSingle && !token.hasQuote && token.value;
  const functionDefinitions = new Map(), definitionNames = new Set(), skippedFunctionParens = new Set();
  const topLevelCalls = new Map();
  for (let k = 0; k < tokens.length; k += 1) {
    if (tokens[k].type === 'word' && tokens[k + 1]?.value === '(' && tokens[k + 2]?.value === ')' && tokens[k + 3]?.value === '{') {
      functionDefinitions.set(tokens[k + 3].start, tokens[k].value); definitionNames.add(tokens[k].start);
      skippedFunctionParens.add(tokens[k + 1].start); skippedFunctionParens.add(tokens[k + 2].start);
    }
    if (tokens[k].value === 'function' && tokens[k + 1]?.type === 'word') {
      const nameToken = tokens[k + 1];
      const brace = tokens[k + 2]?.value === '(' ? tokens[k + 4] : tokens[k + 2];
      if (brace?.value === '{') {
        functionDefinitions.set(brace.start, nameToken.value); definitionNames.add(nameToken.start);
        if (tokens[k + 2]?.value === '(') { skippedFunctionParens.add(tokens[k + 2].start); skippedFunctionParens.add(tokens[k + 3].start); }
      }
    }
  }
  for (let ti = 0; ti < tokens.length; ti += 1) {
    const t = tokens[ti], w = t.value;
    if (pendingClosedGroup && t.type !== 'newline' && !(t.type === 'op' && ['|', '|&', '&'].includes(w))) pendingClosedGroup = null;
    t.scope = scopeFor();
    t.commandPosition = commandPosition;
    for (let p = t.start; p < t.end; p += 1) scopeAt[p] = t.scope || '@root';
    if (t.type === 'word') {
      const kw = (commandPosition || (pending === 'loop-header' && w === 'do')) && plainWord(t) ? w : '';
      if (commandPosition && !RESERVED.has(w) && !definitionNames.has(t.start) && !t.scope.split('/').some(part => part.startsWith('function:')) && /^[A-Za-z_]\w*$/.test(w)) {
        if (!topLevelCalls.has(w)) topLevelCalls.set(w, []);
        topLevelCalls.get(w).push(t.start);
      }
      if (kw === 'if') { recordCommand(';'); pending = 'if'; ifFrames.push({ parent: path(), branches: [], hasElse: false, end: 0 }); pendingCondition = { mode: 'if', start: t.end, scope: path() }; continue; }
      if (kw === 'elif') { recordCommand(';'); if (stack.at(-1)?.type === 'if') pop('if'); pending = 'elif'; pendingCondition = { mode: 'elif', start: t.end, frame: ifFrames.at(-1) }; continue; }
      if (kw === 'then') {
        recordCommand(';'); push('if', t); const frame = ifFrames.at(-1); frame?.branches.push(stack.at(-1));
        if (pendingCondition) { control.push({ start: pendingCondition.start, end: t.start, mode: pendingCondition.mode, scope: pendingCondition.mode === 'elif' ? stack.at(-1).idPath : pendingCondition.scope }); }
        pendingCondition = null; pending = null; continue;
      }
      if (kw === 'else') { recordCommand(';'); if (stack.at(-1)?.type === 'if') pop('if'); push('if', t); ifFrames.at(-1)?.branches.push(stack.at(-1)); ifFrames.at(-1).hasElse = true; continue; }
      if (kw === 'fi') { recordCommand(';'); if (stack.at(-1)?.type === 'if') pop('if'); const frame = ifFrames.pop(); if (frame) { frame.end = t.end; control.push({ mode: 'fi', frame }); } continue; }
      if (kw === 'case') { recordCommand(';'); push('case', t); pending = 'case'; continue; }
      if (kw === 'esac') { recordCommand(';'); if (stack.at(-1)?.type === 'casebranch') pop('casebranch'); pop('case'); pending = null; continue; }
      if (kw === 'while' || kw === 'until') { const activePipeline = pipeline; recordCommand(';'); pipeline = activePipeline; pending = kw; pendingCondition = { mode: 'loop', start: t.end }; continue; }
      if (kw === 'for' || kw === 'select') { recordCommand(';'); pending = kw; continue; }
      if (kw === 'do') { const activePipeline = pipeline; recordCommand(';'); pipeline = activePipeline; push('loop', t); const loopScope = scopeFor(); if (pendingCondition?.mode === 'loop') control.push({ start: pendingCondition.start, end: t.start, mode: 'loop', scope: loopScope }); for (const item of control) if (item.mode === 'forvar' && item.scope === undefined && item.pos < t.start) item.scope = loopScope; pendingCondition = null; pending = null; commandPosition = true; continue; }
      if (kw === 'done') { recordCommand(';'); pop('loop'); continue; }
      if (pending === 'case' && w.endsWith(')')) { push('casebranch', t); pending = null; }
      else if (pending === 'for' || pending === 'select') {
        const next = tokens[ti + 1];
        if (NAME.test(w) && (next?.value === 'in' || next?.value === ';' || next?.value === 'do')) control.push({ mode: 'forvar', name: w, pos: t.start, pending: true });
        pending = 'loop-header';
      }
      command.push(t); commandPosition = false;
      continue;
    }
    if (t.type === 'brace' && w === '{') {
      const activePipeline = pipeline;
      // 接在 && / || 后面（串的第 2 段起）的命令组不一定执行：组内赋值只对组内有效（#176 审查 P1-10 同一口径）
      const conditional = !command.length && Boolean(andor && andor.segment >= 1);
      recordCommand(';');
      if (activePipeline) pipeline = activePipeline;
      const fnName = functionDefinitions.get(t.start);
      braces.push(fnName ? 'function' : 'group');
      if (fnName) { push('function', t, fnName); command = []; }
      else ordinaryGroups.push({ start: t.start, end: 0, pipelineAtOpen: Boolean(activePipeline), conditional, isolated: false });
      commandPosition = true; continue;
    }
    if (t.type === 'brace' && w === '}') {
      const activePipeline = pipeline;
      recordCommand(';');
      if (activePipeline) pipeline = activePipeline;
      if (braces.pop() === 'function') pop('function');
      else {
        const group = ordinaryGroups.pop();
        if (group) {
          group.end = t.end;
          if (group.pipelineAtOpen || group.conditional) isolateGroup(group);
          pendingClosedGroup = group;
        }
      }
      commandPosition = true; continue;
    }
    if (t.type === 'paren') {
      if (skippedFunctionParens.has(t.start)) continue;
      if (w === '(' && pending === 'case') { command.push(t); commandPosition = false; continue; }
      if (w === ')' && pending === 'case' && stack.some(b => b.type === 'case')) { recordCommand(';'); push('casebranch', t); pending = null; commandPosition = true; continue; }
      if (w === '(') { recordCommand(';'); push('subshell', t); commandPosition = true; }
      else { recordCommand(';'); pop('subshell'); commandPosition = false; }
      continue;
    }
    if (t.type === 'newline') { recordCommand('newline'); commandPosition = true; continue; }
    if (t.type === 'op') {
      if (w === '|' && pending === 'case') { command.push(t); commandPosition = false; continue; }
      if (w === '|' || w === '|&') {
        if (pendingClosedGroup) {
          isolateGroup(pendingClosedGroup);
          pipeline = { id: `pipeline@${pendingClosedGroup.start}` };
          pendingClosedGroup = null;
        } else recordCommand(w);
        commandPosition = true; continue;
      }
      if (w === '&&' || w === '||') { recordCommand(w); commandPosition = true; continue; }
      if (w === '&') {
        if (pendingClosedGroup) { isolateGroup(pendingClosedGroup); pendingClosedGroup = null; recordCommand('&', true); }
        else recordCommand('&', true);
        commandPosition = true; continue;
      }
      if (w === ';' || w === ';;' || w === ';&' || w === ';;&') {
        pendingClosedGroup = null;
        recordCommand(w);
        if ((w === ';;' || w === ';&' || w === ';;&') && stack.at(-1)?.type === 'casebranch') { pop('casebranch'); pending = 'case'; }
        commandPosition = true; continue;
      }
      if (w === '<<' || w === '<<-') { command.push(t); commandPosition = false; continue; }
      command.push(t); commandPosition = false;
    }
  }
  recordCommand(';');
  for (const c of control) {
    if (c.mode === 'if' || c.mode === 'elif') {
      // if 的首个条件无条件执行；elif 条件仅在对应分支执行，因此把该条件的简单赋值留在 then 分支。
      if (c.mode === 'elif') for (const a of assignments) if (a.pos >= c.start && a.pos < c.end) a.scope = c.scope;
    } else if (c.mode === 'loop') {
      // while/until 的 read 只保证在循环体开始时发生，循环之后不算已赋值。
      const readCommands = commandGroups.filter(g => g.words[0]?.start >= c.start && g.words.at(-1)?.end <= c.end && commandName(g.words) === 'read');
      for (const group of readCommands) {
        const at = group.words.findIndex(t => t.type === 'word' && t.value === 'read' && !t.hasSingle);
        for (const t of group.words.slice(at + 1)) {
          if (t.value.startsWith('-')) continue;
          if (t.type === 'word' && NAME.test(t.value)) assignments.push({ name: t.value, pos: t.start, scope: c.scope ?? '', andor: null });
        }
      }
    } else if (c.mode === 'forvar') {
      const loop = tokens.find(t => t.type === 'word' && t.value === 'do' && t.start > c.pos);
      const bodyToken = tokens.find(t => t.start >= (loop?.end ?? c.pos));
      assignments.push({ name: c.name, pos: c.pos, scope: c.scope ?? bodyToken?.scope ?? '', andor: null });
    } else if (c.mode === 'fi' && c.frame.hasElse) {
      const directSets = c.frame.branches.map(b => new Set(assignments.filter(a => a.scope === b.idPath && (!a.andor || a.andor.segment === 0)).map(a => a.name)));
      for (const name of directSets[0] || []) if (directSets.every(set => set.has(name))) assignments.push({ name, pos: c.frame.end, scope: c.frame.parent, andor: null });
    }
  }
  const chainFor = pos => {
    const group = commandGroups.find(g => g.words[0]?.start <= pos && g.words.at(-1)?.end >= pos);
    return group?.andor ?? null;
  };
  const isAssigned = (name, ref, refScope) => assignments.some(a => {
    if (a.name !== name) return false;
    const refPath = refScope.split('/').filter(Boolean);
    const assignPath = a.scope.split('/').filter(Boolean);
    const isAncestor = assignPath.every((part, i) => refPath[i] === part);
    if (!isAncestor) return false;
    if (refPath.some(part => part.startsWith('function:'))) {
      const fn = refPath.find(part => part.startsWith('function:'));
      const name = fn.slice(fn.indexOf(':') + 1, fn.lastIndexOf('@'));
      // 顶层调用：不在任何函数体内、命令位置上出现的函数名（echo check 里的 check 不算），取定义之后的第一次。
      const firstCall = topLevelCalls.get(name)?.find(pos => pos > Number(fn.slice(fn.lastIndexOf('@') + 1)));
      if (assignPath.length === 0) {
        // 找不到文件顶层调用时按库脚本回退到全文件顶层赋值；无法推断外部 source 后的调用顺序，可能把调用前赋值视为已执行。
        if (a.andor && a.andor.segment !== 0) return false; // 不一定执行的顶层赋值不算（#176 审查 P1-11）
        return firstCall !== undefined ? a.pos < firstCall : true;
      }
    }
    const ac = a.andor, rc = chainFor(ref);
    if (ac && rc && ac.id === rc.id) {
      if (ac.segment === rc.segment) return a.pos < ref;
      if (ac.segment > rc.segment) return false;
      if (ac.segment === 0) return true;
      const ops = ac.ops.slice(ac.segment - 1, rc.segment);
      return ops.length > 0 && ops.every(op => op === ops[0]);
    }
    return a.pos < ref && (!ac || ac.segment === 0);
  });
  for (const group of commandGroups) {
    const words = group.words.filter(t => t.type === 'word');
    if (!words.some(t => t.value === '[' || t.value === '[[')) continue;
    const first = words[0]?.start ?? 0, last = words.at(-1)?.end ?? first;
    const text = src.slice(first, last);
    for (const m of text.matchAll(OPTVAR)) references.push({ name: m[1] ?? m[2], pos: first + m.index });
  }
  return { tokens, assignments, references, isAssigned, scopeAt };
}
// LESSONS「升级」行开头的层级词，口径同全局 LESSONS「怎么升级」（hooks/lessons-remind.mjs 的 LEVELS）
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
  if (on('bigchange') || on('desktop') || on('untested') || on('budget') || on('admission')) {
    const git = gitIn(root);
    const base = branchBase(git);
    if (base === undefined) hit(path.join(root, '.git'), 1, 'nobase', 'git merge-base origin/main HEAD 失败');
    else if (base) {
      if (on('bigchange')) checkBigChange(root, hit, git, base);
      if (on('desktop')) checkDesktopOnly(root, hit, git, base, config);
      if (on('untested')) checkUntested(root, hit, git, base, config);
      if (on('budget')) checkBudget(root, hit, git, base, config);
      if (on('admission')) checkAdmission(root, hit, git, base, config);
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
  // 改名照认（--find-renames）：用户关了 diff.renames 时，改名的文件会整份显示成新加，把原有的响应式代码也报出来。
  // 前缀写死成 a/ b/：用户开了 diff.noprefix、diff.mnemonicPrefix 也照样按 b/ 切出文件名；文件头和 hunk 的认法见 change-guard 的 parseDiff
  for (const d of parseDiff(git('diff', '-U0', '--relative', '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base)))
    if (d.path && isUi(d.path)) for (const a of d.added) check(d.path, a.line, a.text);
  // 只读普通文件：符号链接本身不是源码（git 只记它指向哪），不跟过去读（lstat）；读不了的跳过，不让整个检查崩掉、拦下推送
  const isFile = f => { try { return fs.lstatSync(path.join(root, f)).isFile(); } catch { return false; } };
  for (const untracked of untrackedFiles(git).filter(f => isUi(f) && isFile(f))) {
    let src;
    try { src = fs.readFileSync(path.join(root, untracked), 'utf8'); } catch { continue; }
    src.split('\n').forEach((text, i) => check(untracked, i + 1, text));
  }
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
// 一段提交说明里的「强制：」行：{ ok: 写清的几行, bad: 没写清的那行怎么不对, textOnly: 申报只靠文字的原因 }。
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
    if (m ? realReason((m[2] || '').trim()) : isMechanism(line)) {
      ok += 1;
      if (m?.[1] === '只靠文字') textOnly.push(line);
    } else if (!bad) bad = `「强制：${line}」没写清：${m ? `「${m[1]}」后面要跟说得清的原因（至少 6 个字）` : '要写出检查、钩子或测试的名字和位置（如 tests/a.test.mjs、check-rules 的 budget 规则）'}`;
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

// 推送的不是当前检出的分支时（git push origin 别的分支、git push --all），推出去的那个提交也要过篇幅预算和新规则准入：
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
