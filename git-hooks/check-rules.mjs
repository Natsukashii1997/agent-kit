// 通用规则检查（各仓库共用一份）：只查机器能判定的几条（AGENTS.md「规则」；全局坑 G-02、G-07、G-08；LESSONS「升级」行；大改动的改前改后对照）。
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
    const op = ['&&', '||', '|&', ';;', ';&', '>>', '<<', '>&', '<&', '>|'].find(x => src.startsWith(x, i));
    if (op) {
      addToken('op', op, i, i + op.length); i += op.length;
      if (op === '<<') {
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
    const readAt = words.findIndex(t => t.value === 'read' && !t.hasSingle);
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
    } else if (terminator === ';' || terminator === 'newline' || terminator === '&') { andor = null; pipeline = null; }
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
    t.scope = scopeFor();
    t.commandPosition = commandPosition;
    for (let p = t.start; p < t.end; p += 1) scopeAt[p] = t.scope || '@root';
    if (t.type === 'word') {
      const kw = (commandPosition || (pending === 'loop-header' && w === 'do')) && plainWord(t) ? w : '';
      if (commandPosition && !RESERVED.has(w) && !definitionNames.has(t.start) && t.scope === '' && /^[A-Za-z_]\w*$/.test(w)) {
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
      if (kw === 'esac') { recordCommand(';'); if (stack.at(-1)?.type === 'casebranch') pop('casebranch'); pop('case'); continue; }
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
      recordCommand(';');
      const fnName = functionDefinitions.get(t.start);
      if (fnName) { push('function', t, fnName); command = []; }
      commandPosition = true; continue;
    }
    if (t.type === 'brace' && w === '}') { recordCommand(';'); if (stack.at(-1)?.type === 'function') pop('function'); commandPosition = true; continue; }
    if (t.type === 'paren') {
      if (skippedFunctionParens.has(t.start)) continue;
      if (w === ')' && pending === 'case' && stack.some(b => b.type === 'case')) { recordCommand(';'); push('casebranch', t); pending = null; commandPosition = true; continue; }
      if (w === '(') { recordCommand(';'); push('subshell', t); commandPosition = true; }
      else { recordCommand(';'); pop('subshell'); commandPosition = false; }
      continue;
    }
    if (t.type === 'newline') { recordCommand('newline'); commandPosition = true; continue; }
    if (t.type === 'op') {
      if (w === '|') { recordCommand('|'); commandPosition = true; continue; }
      if (w === '|&') { recordCommand('|&'); commandPosition = true; continue; }
      if (w === '&&' || w === '||') { recordCommand(w); commandPosition = true; continue; }
      if (w === '&') { recordCommand('&', true); commandPosition = true; continue; }
      if (w === ';' || w === ';;' || w === ';&') { recordCommand(w); if (w === ';;' && stack.at(-1)?.type === 'casebranch') pop('casebranch'); commandPosition = true; continue; }
      if (w === '<<') { command.push(t); commandPosition = false; continue; }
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
      const readCommands = commandGroups.filter(g => g.words[0]?.start >= c.start && g.words.at(-1)?.end <= c.end && g.words.some(t => t.value === 'read'));
      for (const group of readCommands) {
        const at = group.words.findIndex(t => t.value === 'read');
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
      const directSets = c.frame.branches.map(b => new Set(assignments.filter(a => a.scope === b.idPath).map(a => a.name)));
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
      // 顶层调用：顶层命令位置上出现的函数名（echo check 里的 check 不算），取定义之后的第一次
      const firstCall = topLevelCalls.get(name)?.find(pos => pos > Number(fn.slice(fn.lastIndexOf('@') + 1)));
      if (assignPath.length === 0) {
        // 找不到文件顶层调用时按库脚本回退到全文件顶层赋值；无法推断外部 source 后的调用顺序，可能把调用前赋值视为已执行。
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
  if (on('bigchange')) checkBigChange(root, hit);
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

// 当前分支相对 origin/main 改了很多文件时，CURRENT.md 要比 origin/main 上多一节改前改后对照。
// 只看项目目录（项目在仓库子目录里时只数子目录）；不在 git 仓库、没有 origin/main 或还没有提交时跳过
function checkBigChange(root, hit) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  let base;
  try { base = git('merge-base', 'origin/main', 'HEAD').trim(); } catch { return; }
  const changed = new Set([...git('diff', '--name-only', '--relative', base).split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')].filter(Boolean));
  if (changed.size < BIG_CHANGE) return;
  const count = text => (text.match(COMPARE) ?? []).length;
  let before = '';
  try { before = git('show', `${base}:./CURRENT.md`); } catch { /* origin/main 上还没有 CURRENT.md */ }
  const file = path.join(root, 'CURRENT.md');
  if (count(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') > count(before)) return;
  hit(file, 1, 'bigchange', `本分支相对 origin/main 改了 ${changed.size} 个文件（阈值 ${BIG_CHANGE}），CURRENT.md 没有新增「改前改后功能对照」一节`);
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
