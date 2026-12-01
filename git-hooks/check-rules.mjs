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

// 为 G-08 建立按源码位置和词法块划分的赋值记录。这里故意只做轻量 shell 扫描，
// 不执行脚本；命令替换、反引号和子 shell 的内容会被屏蔽，跨行引号也保持在同一词中。
function shellAssignments(src) {
  const lines = src.split('\n');
  const masked = src.split('');
  const scopes = [{ id: '', type: 'root', start: 0 }];
  let quote = '', escaped = false, cmdSub = 0, subShell = 0, comment = false;
  let heredoc = null;
  // 屏蔽非当前 shell 的正文，同时按行保留位置供报告使用。
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i], n = src[i + 1];
    if (comment) { if (c === '\n') comment = false; else masked[i] = ' '; continue; }
    if (heredoc) {
      masked[i] = c === '\n' ? '\n' : ' ';
      if (c === '\n') {
        const line = src.slice(0, i).split('\n').length;
        if (lines[line]?.trim() === heredoc) heredoc = null;
      }
      continue;
    }
    if (cmdSub) {
      masked[i] = c === '\n' ? '\n' : ' ';
      if (c === '(') cmdSub += 1;
      if (c === ')') cmdSub -= 1;
      continue;
    }
    if (escaped) { masked[i] = ' '; escaped = false; continue; }
    if (c === '\\' && quote !== "'") { masked[i] = ' '; escaped = true; continue; }
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '$' && n === '(') { cmdSub += 1; masked[i] = masked[i + 1] = ' '; i += 1; continue; }
      if (cmdSub) {
        masked[i] = c === '\n' ? '\n' : ' ';
        if (c === '(') cmdSub += 1;
        if (c === ')') cmdSub -= 1;
      }
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '#' && (i === 0 || /\s|[;&|]/.test(src[i - 1]))) { comment = true; masked[i] = ' '; continue; }
    if (c === '$' && n === '(') { cmdSub = 1; masked[i] = masked[i + 1] = ' '; i += 1; continue; }
    if (c === '`') { quote = '`'; continue; }
    if (c === '(') { subShell += 1; masked[i] = ' '; continue; }
    if (c === ')' && subShell) { subShell -= 1; masked[i] = ' '; continue; }
    if (subShell) { masked[i] = c === '\n' ? '\n' : ' '; continue; }
    if (c === '<' && n === '<') {
      const m = src.slice(i).match(/^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/);
      if (m) heredoc = m[2];
    }
  }
  // 逐行识别控制块边界，记录每个源码位置所处的块。分支各自独立，因此
  // case/if 的条件赋值生效于分支，但分支赋值不会泄漏到块外。
  const clean = masked.join('');
  // 再屏蔽引号内文字供命令识别使用；原文仍保留给 optvar 的引用扫描。
  const commandText = clean.split('');
  let commandQuote = '', commandEscape = false;
  for (let i = 0; i < commandText.length; i += 1) {
    const c = commandText[i];
    if (commandEscape) { if (c !== '\n') commandText[i] = ' '; commandEscape = false; continue; }
    if (commandQuote) {
      if (c === commandQuote) { commandText[i] = ' '; commandQuote = ''; }
      else if (c === '\\' && commandQuote !== "'") commandEscape = true;
      else if (c !== '\n') commandText[i] = ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { commandQuote = c; commandText[i] = ' '; }
  }
  const commands = commandText.join('');
  // 已知局限：块记号目前由净化文本上的正则提取，参数展开中的 ${…} 也会出现花括号记号；
  // 成对参数展开不改变块栈。赋值仍按行复用 shellCommands，and-or 上下文按引用位置回看，
  // 尚未合并为一次词法记号流；完整切词重构留待后续，避免在本次只修优先缺陷时半途替换接口。
  const tokens = [...commands.matchAll(/\b(?:if|then|elif|else|fi|case|esac|while|until|for|select|do|done)\b|\b[A-Za-z_]\w*\s*\(\s*\)|[{}()]|;;|&&|\|\||;|\n/g)];
  const stack = [scopes[0]];
  const scopeAt = Array(src.length).fill('@root');
  const push = (type, pos) => { const s = { id: `${type}@${pos}`, type, start: pos }; scopes.push(s); stack.push(s); };
  const pop = type => { const ix = stack.map(s => s.type).lastIndexOf(type); if (ix > 0) return stack.splice(ix)[0]; return null; };
  let pending = null, pendingCondition = null;
  const conditionAssignments = [];
  const ifFrames = [], completedIfs = [];
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const m = tokens[tokenIndex];
    const word = m[0].trim(), pos = m.index;
    if (word === 'if') {
      pending = 'if';
      const parent = stack.slice(1).map(s => s.id).join('/');
      ifFrames.push({ parent, branches: [], hasElse: false, end: 0 });
      pendingCondition = { start: pos + word.length, kind: 'if', scope: parent || '@root' };
    }
    else if (word === 'then' && (pending === 'if' || pending === 'elif')) {
      push('if', pos);
      ifFrames.at(-1)?.branches.push(stack.at(-1).id);
      if (pendingCondition) {
        if (pendingCondition.kind === 'elif') pendingCondition.scope = [ifFrames.at(-1)?.parent, ifFrames.at(-1)?.branches.at(-1)].filter(Boolean).join('/');
        conditionAssignments.push({ ...pendingCondition, end: pos });
      }
      pendingCondition = null; pending = null;
    }
    else if (word === 'elif') { if (stack.at(-1)?.type === 'if') pop('if'); pending = 'elif'; pendingCondition = { start: pos + word.length, kind: 'elif', scope: '' }; }
    else if (word === 'else') { if (stack.at(-1)?.type === 'if') pop('if'); push('if', pos); ifFrames.at(-1).branches.push(stack.at(-1).id); ifFrames.at(-1).hasElse = true; }
    else if (word === 'fi') { if (stack.at(-1)?.type === 'if') pop('if'); const frame = ifFrames.pop(); if (frame) { frame.end = pos + 2; completedIfs.push(frame); } }
    else if (word === 'case') push('case', pos);
    else if (word === ')' && stack.some(s => s.type === 'case')) { if (stack.at(-1)?.type === 'casebranch') pop('casebranch'); push('casebranch', pos); }
    else if (word === ';;' && stack.at(-1)?.type === 'casebranch') pop('casebranch');
    else if (word === 'esac') pop('case');
    else if (['while', 'until', 'for', 'select'].includes(word)) { pending = word; if (word === 'while' || word === 'until') pendingCondition = { start: pos + word.length, kind: 'loop', scope: '' }; }
    else if (word === 'do' && pending) {
      push('loop', pos);
      if (pendingCondition?.kind === 'loop') conditionAssignments.push({ ...pendingCondition, end: pos, scope: stack.slice(1).map(s => s.id).join('/') });
      pendingCondition = null; pending = null;
    }
    else if (word === 'done') pop('loop');
    else if (word === '{') push('function', pos);
    else if (word === '}') pop('function');
    const next = tokens[tokenIndex + 1]?.index ?? commands.length;
    const id = stack.map(s => s.id).filter(Boolean).join('/') || '@root';
    for (let p = pos; p < next; p += 1) scopeAt[p] = id;
  }
  // 未被控制词覆盖的字符继承当前位置所在的块。
  let current = '@root';
  for (let i = 0; i < scopeAt.length; i += 1) { if (scopeAt[i]) current = scopeAt[i]; else scopeAt[i] = current; }
  const assignments = [];
  const add = (name, pos, scope = scopeAt[pos] || '@root') => {
    // elif 条件不是必经路径；稍后按对应 elif 的 then 范围，以分支块记录。
    if (conditionAssignments.some(c => c.kind === 'elif' && pos >= c.start && pos < c.end)) return;
    assignments.push({ name, pos, scope: scope === '@root' ? '' : scope });
  };
  let offset = 0;
  for (const line of commands.split('\n')) {
    const words = shellCommands(line);
    for (const group of words) {
      const first = group[0];
      if (/^(?:local|export|readonly|declare|typeset)$/.test(first)) {
        for (const w of group.slice(1)) { const a = w.match(ASSIGN); if (a) add(a[1], offset + line.indexOf(w)); }
      } else if (group.every(w => ASSIGN.test(w))) {
        for (const w of group) { const a = w.match(ASSIGN); if (a) add(a[1], offset + line.indexOf(w)); }
      } else {
        if ((first === 'for' || first === 'select') && NAME.test(group[1] || '') && group[2] === 'in') {
          const after = commands.slice(offset).match(/\bdo\b/);
          const bodyScope = after ? (scopeAt[offset + after.index + after[0].length] || '@root') : (scopeAt[offset + line.indexOf(group[1])] || '@root');
          add(group[1], offset + line.indexOf(group[1]), bodyScope);
        }
        let k = 0; while (k < group.length && ASSIGN.test(group[k])) k += 1;
        if (group[k] === 'read') {
          const rest = group.slice(k + 1);
          for (let j = 0; j < rest.length; j += 1) {
            if (rest[j].startsWith('-')) { if (/^-[adinNptu]$/.test(rest[j])) { j += 1; if (rest[j - 1] === '-a' && NAME.test(rest[j] || '')) add(rest[j], offset + line.indexOf(rest[j])); } continue; }
            if (!NAME.test(rest[j])) break;
            const isLoopRead = /^\s*(?:while|until)\b/.test(line);
            const after = isLoopRead ? commands.slice(offset).match(/\bdo\b/) : null;
            const bodyScope = after ? (scopeAt[offset + after.index + after[0].length] || '@root') : undefined;
            add(rest[j], offset + line.indexOf(rest[j]), bodyScope);
          }
        }
      }
    }
    // 多行切词器会把命令替换正文屏蔽；仍需保留外层纯赋值命令的变量名。
    const assignmentOnly = line.trim().match(/^((?:[A-Za-z_]\w*=\S*\s*)+)$/);
    if (assignmentOnly) for (const a of assignmentOnly[1].matchAll(/\b([A-Za-z_]\w*)=/g)) add(a[1], offset + a.index);
    offset += line.length + 1;
  }
  // 条件范围由控制关键字记号到 then/do 记号确定，支持换行续接。
  for (const condition of conditionAssignments) {
    const text = commands.slice(condition.start, condition.end);
    for (const a of text.matchAll(/\b([A-Za-z_]\w*)=/g)) {
      const pos = condition.kind === 'elif' ? condition.end : condition.start + a.index;
      add(a[1], pos, condition.scope || '@root');
    }
  }
  for (const frame of completedIfs) {
    if (!frame.hasElse || frame.branches.length < 2) continue;
    const branchSets = frame.branches.map(id => new Set(assignments.filter(a => a.scope === [frame.parent, id].filter(Boolean).join('/')).map(a => a.name)));
    for (const name of branchSets[0]) if (branchSets.every(set => set.has(name))) add(name, frame.end, frame.parent || '@root');
  }
  // and-or 串按左结合判断执行前提；换行仅在操作符续接时属于同一串。
  const chainContext = pos => {
    let start = pos;
    while (start > 0) {
      const ch = commands[start - 1];
      if (ch === ';') break;
      if (ch === '\n') {
        const before = commands.slice(0, start - 1).trimEnd();
        if (!before.endsWith('&&') && !before.endsWith('||')) break;
      }
      start -= 1;
    }
    let end = pos;
    while (end < commands.length) {
      if (commands[end] === ';') break;
      if (commands[end] === '\n') {
        const before = commands.slice(start, end).trimEnd();
        if (!before.endsWith('&&') && !before.endsWith('||')) break;
      }
      end += 1;
    }
    const ops = [];
    for (let i = start; i < end; i += 1) {
      if (commands[i] === '&' && commands[i + 1] === '&') { ops.push({ op: '&&', pos: i }); i += 1; }
      else if (commands[i] === '|' && commands[i + 1] === '|') { ops.push({ op: '||', pos: i }); i += 1; }
    }
    return { start, end, ops, segment: ops.filter(op => op.pos < pos).length };
  };
  const isAssigned = (name, ref, refScope) => assignments.some(a => {
    if (a.name !== name) return false;
    const refInFunction = refScope.split('/').some(s => s.startsWith('function@'));
    if (refInFunction && !a.scope) return true;
    if (a.scope !== refScope && !(a.scope && refScope.startsWith(`${a.scope}/`))) return false;
    const left = chainContext(a.pos), right = chainContext(ref);
    if (left.start === right.start && left.end === right.end) {
      if (a.pos < ref && left.segment === right.segment) return true;
      if (left.segment >= right.segment) return false;
      if (left.segment === 0) return true;
      const required = right.ops.slice(left.segment - 1, right.segment);
      return required.length > 0 && required.every(op => op.op === required[0].op);
    }
    return a.pos < ref && left.segment === 0;
  });
  return { assignments, scopeAt, clean, isAssigned };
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
    lines.forEach((text, i) => {
      if (text.trimStart().startsWith('#')) return;
      // 同一行有几个判断时逐个查，同一行只报一次
      const lineStart = lineStarts[i];
      if ([...text.matchAll(OPTVAR)].some(m => {
        const name = m[1] ?? m[2], ref = lineStart + m.index;
        const refScope = analysis.scopeAt[ref] === '@root' ? '' : (analysis.scopeAt[ref] || '');
        return !analysis.isAssigned(name, ref, refScope);
      })) hit(file, i + 1, 'optvar', text);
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
