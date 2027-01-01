// 改代码的机器兜底（agent-kit#210）：AI 可以放手重构，改坏已有功能由检查拦下，
// 不靠闯祸的一方自己报告，也不靠常浩审代码。这里只做分析，各处共用：
// - 推送前（pre-push.mjs → check-rules.mjs 的 untested 规则）：没有测试保护的已有代码，不许大改结构；
// - 推送前提示、合并前核对（hooks/guard-git.mjs、数字分身的合并执行器）：认出动了原有测试或检查的地方；
// - tools/change-review.mjs：把这些地方送另一家模型审，把改动清单写进 PR 正文。
//
// 两种结论，都只看已提交的内容（base..head），工作区里没提交的不算：
// 1. 动了原有测试（behavior，必须送审）：原有测试文件被删；断言或用例被删改；原有测试的其他内容（参数表、辅助函数、
//    测试目录下的数据文件）被删改；新加跳过；快照被改；scripts/hooks.json 关掉规则或换掉推送前测试。同样的行在测试里
//    原样出现、只是挪了位置的不算。测试是已有行为的记录，削弱它就可能放过改坏的行为。
//    Rust 的测试多半写在源文件里，只看测试那几段，其余照旧算产品代码；认法和边界见 rust-tests.mjs（agent-kit#347）。
//    边界：只改实现、测试一行没动的，这里认不出，靠原有测试（CI）和下面第 2 条兜。
// 2. 没有测试保护的结构改动（untested）：一个已有代码文件在本分支删改了 UNTESTED_MIN 行及以上，而它在本分支第一次被改之前，
//    没有测试引用它（JS / TS 看 import、require，Python 看 import，Go 看同目录有没有 _test.go，其他语言看非注释行里的名字）。
//    要先单独提交一组记录现有行为的测试，再动结构；确实没法测的（界面、外部系统），在提交正文写一行「无法测试：<路径> <原因>」，
//    不拦，转成必须送审的一项。整个删掉的文件不查（清理死代码是规则要求的；还有人用它，测试和构建会坏）。
// 合并前不信 PR 正文写的结论：按 PR 的真实基线和当前版本重算一遍（mergeCheck）。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, readPause, stateDir } from '../hooks/lib/common.mjs';
import { DEFAULTS, isBudget } from './config.mjs';
import { RUST_CASE, RUST_TEST_FILE, hasRustTests, memo, rustCompare, rustFiles, rustView } from './rust-tests.mjs';

export const UNTESTED_MIN = 20;
// 认得的代码文件（不止 JS：各仓库技术栈不同，Python、Go、Swift、shell 都有）
export const CODE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.svelte', '.py', '.go', '.rb', '.rs', '.swift', '.kt', '.java', '.sh', '.bash', '.zsh', '.bats'];
// 测试文件：tests/、test/、__tests__/、spec/ 目录下的，或按各语言习惯命名的；快照目录单算
export const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rb)$|\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$|\.bats$/;
// 运行器按文件名发现的测试文件（不含「在测试目录里」这一条）
const RUNNER = /(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rb)$|\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$|\.bats$/;
const SNAPSHOT = /(?:^|\/)__snapshots__\/|\.snap$/;
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|specs?)\//;
// 只有这些算文档：只动它们的 PR 合并前不要求改动清单。JSON、YAML、配置、样式、SQL 都不算文档
const DOC_EXTS = ['.md', '.markdown', '.txt', '.rst'];
// 图片、PDF 只在文档目录里才算文档；public/、src/assets/ 里的是产品界面素材（#214 第 2 轮 P2-09）
const DOC_MEDIA = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf'];
const DOC_DIR = /(?:^|\/)docs?\//;
const COMMENT = /^\s*(?:\/\/|#|\/\*|\*|--\s|<!--)/;
const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.svelte']);
export const HOOKS_JSON = 'scripts/hooks.json';
// 断言和用例声明：node:test / assert、Jest / Vitest、pytest / unittest、Go、XCTest、bats
const ASSERT = /\bassert\w*\s*[.(]|\bexpect\s*\(|\.(?:not\.)?to(?!String|Fixed|LowerCase|UpperCase|ISOString|JSON|Locale|Precision|Sorted|Reversed|Spliced|Array)[A-Z]\w*\s*\(|\.to\.(?:be|equal|eql|have|deep|include|match|throw|not)\b|\.should\b|\bself\.assert\w*\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail)\w*\s*\(|\bXCTAssert\w*\s*\(|\bassert\s|\[\s*"?\$status"?\s*-eq/;
const CASE = /^\s*(?:(?:test|it|describe|suite)(?:\.\w+)?\s*\(|(?:async\s+)?def\s+test_\w*|func\s+Test\w*\s*\(|func\s+test\w*\s*\(|@test\s)/;
// 新加的行让原有测试少跑或不跑：只跑某一个（.only、fit）、整个模块跳过（pytestmark = pytest.mark.skip）、测试里提前返回
// 新加的行让原有测试不跑（#214 第 2、3 轮 P1-04）：FOCUS 让运行器只跑被聚焦的用例，新建的测试文件里写也算；
// NARROW 只在原有测试文件里算（pytest 标记、测试里提前返回）。Python、Go 的 return 按所在函数认：只有写在 test_ / Test 函数里的才算
// JS 的聚焦按整个文件数（跨行写的 test\n  .only( 也算）：改后比改前多就算，新建文件里有就算（第 4 轮 P1-04）
const FOCUS = /\b(?:test|it|describe|suite|context)\s*\.\s*only\s*\(|\bf(?:it|describe|context)\s*\(/g;
const focusAt = text => {
  const c = text.split('\n').map(jsCode).join('\n');
  return [...c.matchAll(FOCUS)].map(m => {
    const line = c.slice(0, m.index).split('\n').length;
    return { line, text: norm(m[0].includes('\n') ? m[0] : text.split('\n')[line - 1]) }; // 跨行的写匹配到的那段，单行的写整行
  });
};
// JS 提前返回：return;、if (…) return;、else return;、} else if (…) return;（第 5 轮 P1-04）
const NARROW = /\bpytest\.mark\.(?:skip|xfail)|^\s*(?:\}\s*)?(?:(?:else\s+)?if\b.*|else\b)?\s*\breturn\b\s*;?\s*\}?\s*$/;
const PY_RETURN = /^\s*(?:\S[^#]*:\s*)?return\b/; // return、if …: return、else: return、for …: return
// JS 一行里去掉字符串内容和行尾注释，只看代码：测试数据里写着 "test.only(" 的字符串不算
const jsCode = line => line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '$1$1').replace(/\/\/.*$/, '');
const GO_RETURN = /^\s*(?:if\b.*\{\s*)?return\b/;
const SKIP = /\b(?:test|it|describe|suite)\.(?:skip|todo)\s*\(|\bx(?:it|describe|test)\s*\(|\{\s*skip\s*:\s*(?!false)|@pytest\.mark\.(?:skip|xfail)|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.skip|\.skipTest\s*\(|\bt\.Skip\w*\s*\(|\bskip\s+["']|\bXCTSkip/;
// Rust 多认的写法，只用在 .rs 上：带感叹号的断言（assert_eq!），用例和跳过见 rust-tests.mjs；# 开头的是属性，*x = 1 是赋值，都不算注释
const RUST_ASSERT = /assert\w*!/;
const RUST_COMMENT = /^\s*(?:\/\/|\/\*|\*(?:[\s/]|$))/;
const WAIVER = /^\s*无法测试[：:]\s*(\S+)\s*(.*)$/;
// 太泛的文件名用上一级目录名去认（index.js 认成它所在目录的名字）
const GENERIC = new Set(['index', 'main', '__init__', 'mod', 'lib', 'app']);

const norm = s => s.trim().replace(/\s+/g, ' ');
const isRust = file => Boolean(file) && path.extname(file) === '.rs';
// agent-kit#347 之前就认得的测试文件。「没有测试保护」那条（untested）只看这一套：Rust 写在 src/ 里的测试以前不算保护，算进来等于放宽
const isGuardTest = file => SNAPSHOT.test(file) || (TEST_FILE.test(file) && CODE_EXTS.includes(path.extname(file)));
export const isTest = file => isGuardTest(file) || RUST_TEST_FILE.test(file);
export const isSnapshot = file => SNAPSHOT.test(file);
export const isCode = file => CODE_EXTS.includes(path.extname(file));
export const isDoc = file => DOC_EXTS.includes(path.extname(file).toLowerCase()) || (DOC_MEDIA.includes(path.extname(file).toLowerCase()) && DOC_DIR.test(file));
// 测试文件，加上测试目录下的数据文件（夹具、期望值表）
export const isTestAsset = file => !isDoc(file) && (isTest(file) || TEST_DIR.test(file));
const isGuardAsset = file => !isDoc(file) && (isGuardTest(file) || TEST_DIR.test(file)); // 同上，只算 #347 之前就在看的
const either = test => f => [f.old, f.path].some(p => p && test(p));

export const gitIn = root => (...args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });

// 本分支（rev，默认 HEAD；推的是别的分支时是那个提交）相对 origin/<主分支> 的起点。没有远端主分支、还没有提交：null；有却找不到共同提交（浅克隆）：undefined
export function branchBase(git, main = 'main', rev = 'HEAD') {
  for (const ref of [`origin/${main}^{commit}`, `${rev}^{commit}`]) {
    try { git('rev-parse', '--verify', '--quiet', ref); } catch { return null; }
  }
  try { return git('merge-base', `origin/${main}`, rev).trim(); } catch { return undefined; }
}

// git 的 C 风格引号文件名："a\"b" → a"b；\ooo 是 UTF-8 的一个字节。没加引号的原样返回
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

// 改了哪些文件：[{ path, old, status: 新增|修改|删除|改名, added, deleted }]（二进制文件行数记 null）
export function changedFiles(git, base, head) {
  const status = git('diff', '--name-status', '-z', '--find-renames', base, head).split('\0');
  const files = [];
  for (let i = 0; i < status.length && status[i];) {
    const code = status[i];
    if (code.startsWith('R') || code.startsWith('C')) {
      files.push({ old: status[i + 1], path: status[i + 2], status: code.startsWith('R') ? '改名' : '新增' });
      i += 3;
    } else {
      files.push({ old: code === 'A' ? null : status[i + 1], path: status[i + 1], status: { A: '新增', D: '删除', M: '修改', T: '修改' }[code] || '修改' });
      i += 2;
    }
  }
  const nums = git('diff', '--numstat', '-z', '--find-renames', base, head).split('\0');
  const byPath = new Map(files.map(f => [f.path, f]));
  for (let i = 0; i < nums.length && nums[i];) {
    const [a, d, name] = nums[i].split('\t');
    let file = name;
    if (!name) { file = nums[i + 2]; i += 3; } else i += 1;
    const f = byPath.get(file);
    if (f) [f.added, f.deleted] = [a === '-' ? null : Number(a), d === '-' ? null : Number(d)];
  }
  return files;
}

// 解析 git diff -U0：[{ old, path, removed: [{ line, text }], added: [{ line, text }] }]；带上下文的 diff 另有 kept: [{ old, line, text }]（没改的行，改前改后各在第几行）
export function parseDiff(text) {
  const out = [];
  let cur = null, inHunk = false, oldLine = 0, newLine = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { cur = { old: null, path: null, removed: [], added: [] }; out.push(cur); inHunk = false; continue; }
    if (!cur) continue;
    if (!inHunk) {
      const name = l => unquote(l.slice(4).replace(/\t$/, ''));
      if (line.startsWith('--- ')) { const n = name(line); cur.old = n === '/dev/null' ? null : n.slice(2); }
      if (line.startsWith('+++ ')) { const n = name(line); cur.path = n === '/dev/null' ? null : n.slice(2); }
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    if (hunk) { [oldLine, newLine, inHunk] = [Number(hunk[1]), Number(hunk[2]), true]; continue; }
    if (!inHunk) continue;
    if (line.startsWith('-')) cur.removed.push({ line: oldLine++, text: line.slice(1) });
    else if (line.startsWith('+')) cur.added.push({ line: newLine++, text: line.slice(1) });
    else if (line.startsWith(' ')) (cur.kept ??= []).push({ old: oldLine++, line: newLine++, text: line.slice(1) });
  }
  return out;
}

// files 是 changedFiles 的项；extra 是另外的 git diff 参数
// 看 Rust 要全文，标成二进制的（.gitattributes）也按文字看：不然 diff 里没有内容，删了测试也看不见
const WHOLE_TEXT = ['-U100000000', '--text', '--no-textconv'];
const diffOf = (git, base, head, files, extra = ['-U0']) => {
  const names = [...new Set(files.flatMap(f => [f.old, f.path].filter(Boolean)))];
  if (!names.length) return []; // 不写文件名会变成整个仓库的 diff
  return parseDiff(git('-c', 'diff.suppressBlankEmpty=false', 'diff', ...extra, '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base, head, '--', ...names));
};

// 动了原有测试的地方。返回 [{ kind, file, line, text }]，
// kind：deleted-test | assertion | test-change | skip | snapshot | rule-off
export function behaviorChanges(git, base, head, files = changedFiles(git, base, head)) {
  // Rust 的新认法只收紧（agent-kit#347）：以前就在看的文件，tests/ 这类目录里的 Rust 也在内，先照原来的规则看，一个不少，算不出来的照旧报错、合不了；
  // 再用新认法看一遍 Rust。同一个文件两边都报的留新的（写得细），新的没报的留原来的。要放开得所有者定
  const before = testChanges(git, base, head, files.filter(either(isGuardAsset)));
  const rust = testChanges(git, base, head, files.filter(either(isRust)), true);
  return [
    ...ruleChanges(git, base, head, files), ...infraChanges(git, base, head, files),
    ...before.filter(i => !rust.some(r => r.file === i.file)), ...rust,
  ];
}

// files 里的测试改了什么。asRust：全是 .rs，照 rust-tests.mjs 的认法看；不带是 #347 之前的规则
function testChanges(git, base, head, files, asRust = false) {
  const items = [];
  const report = i => { if (!items.some(x => x.kind === i.kind && x.file === i.file && x.line === i.line)) items.push(i); };
  const [whole, known] = [either(isTestAsset), either(isGuardAsset)];
  // Rust 的测试可能写在源文件里，每个 .rs 都要看；一次取全，不逐个文件读
  const diffs = asRust ? diffOf(git, base, head, files, WHOLE_TEXT).map(d => rustView(d, whole(d))).filter(d => d.old || d.path) : diffOf(git, base, head, files);
  // 挪了位置的不算：删掉的行在测试文件里新加的行中原样出现（忽略缩进和多余空格）。按次数抵，一条新行只抵一条删掉的行；
  // 只认会跑的测试里的新行：原有的测试文件，或新建的、里面写了用例的测试文件；写进辅助文件、数据文件的不算挪（#214 第 2 轮 P2-02）
  // 「会跑」按运行器的发现规则认：文件名是测试文件的写法（x.test.js、test_x.py、x_test.go…），或者文件里写着用例；
  // 测试目录里没有用例的辅助文件、数据文件不算，原来就有的也不算（#214 第 3 轮 P2-02）
  const moved = new Map(); // 行内容 → [{ to, gate, left }]：新加在哪一项改动里、在什么条件下编译（只有 Rust 有）、还没抵掉的是哪几行
  const read = memo((rev, file) => showAt(git, rev, file) ?? '');
  const textOf = d => d.text ?? read(head, d.path);
  const isCase = line => CASE.test(line) || (asRust && RUST_CASE.test(line));
  const isCheck = line => ASSERT.test(line) || (asRust && RUST_ASSERT.test(line)) || isCase(line);
  const runs = d => d.path && (asRust ? d.part || isTest(d.path) : isGuardTest(d.path)) && (RUNNER.test(d.path) || textOf(d).split('\n').some(l => isCase(l)));
  for (const d of diffs) if (runs(d)) for (const a of d.added) {
    const k = norm(a.text);
    if (!moved.has(k)) moved.set(k, []);
    const same = moved.get(k).find(t => t.to === d && t.gate === a.gate);
    if (same) same.left.push(a); else moved.get(k).push({ to: d, gate: a.gate, left: [a] });
  }
  // 只在同一个目录里抵：挪到别的目录（tests/sub/x.test.mjs）的，项目的测试命令未必跑得到（如 node --test tests/*.test.mjs），
  // 本地不解析各项目的测试命令，按删掉算、交给审查（第 4 轮 P2-02）。
  // Rust 写在 src/ 里的测试，x.rs 和 x/ 目录（连同里面的）是同一个模块，互相拆、并也算同一处；tests/ 这类目录里的一直是挪了就报，照旧
  const under = (file, of) => file.startsWith(`${noExt(of)}/`);
  const near = (d, to) => path.posix.dirname(d.old) === path.posix.dirname(to) || (asRust && (under(to, d.old) || under(d.old, to)));
  // Rust 的测试挪过去还得照样编译：所在模块、函数的条件不能变严；挪进别的文件的，那个文件要有人声明、声明上的条件也不能变严。
  // 不满足的，测试还写着、却不跑了，按删掉算
  const crate = rustFiles(git, read);
  const eased = (now, was) => now === '' || (now !== null && now === was);
  const built = (r, d, to, gate) => !known(d) && eased(gate, r.gate) && (to === d.path || eased(crate.gate(head, to), crate.gate(base, d.old)));
  // 带测试的文件改了名也一样：新名字没人声明、条件变严，内容一字没改也等于删掉（查不出原来怎么编译的，也要审）。
  // 别的文件增删太多时 changedFiles 认不出改名，这份 diff 只比 .rs 又认得出，所以它自己配的对也看
  const renamed = asRust ? [...files.filter(f => f.status === '改名'), ...diffs.filter(d => d.old && d.path && d.old !== d.path)] : [];
  for (const f of renamed) {
    if (!whole(f) && !hasRustTests(read(base, f.old))) continue;
    const [now, was] = [crate.gate(head, f.path), crate.gate(base, f.old)];
    if (!eased(now, was)) report({ kind: 'deleted-test', file: f.old, line: 0, text: `改名成 ${f.path}，${now === null ? '没人声明它' : `只在 ${now} 时编译`}，里面的测试不再照原样跑` });
  }
  const take = (r, d) => {
    const k = norm(r.text);
    if (!k) return true;
    const fits = t => t.left.length && near(d, t.to.path) && (!asRust || built(r, d, t.to.path, t.gate));
    const all = moved.get(k) ?? [];
    const t = all.find(t => t.to === d && fits(t)) ?? all.find(fits); // 先在同一个文件里找
    if (!t) return false;
    const a = t.left.shift();
    if (d.units) (d.went ??= new Map()).set(r.line, { view: t.to, line: a.line });
    return true;
  };
  for (const d of diffs) {
    const file = d.path || d.old;
    const js = JS_EXTS.has(path.extname(file));
    const code = text => (js ? jsCode(text) : text);
    if (js && d.path) { // 聚焦：.only 会让原有测试全不跑
      const now = focusAt(textOf(d));
      const before = d.old ? focusAt(showAt(git, base, d.old) ?? '').length : 0;
      if (now.length > before) {
        const added = new Set(d.added.map(a => a.line));
        const hit = now.find(f => added.has(f.line)) ?? now[0];
        items.push({ kind: 'skip', file, line: hit.line, text: hit.text });
      }
    }
    if (!d.old) continue; // 新建的测试文件只查聚焦：新用例自己跳过、提前返回不影响原有测试
    if (!d.path) {
      const n = d.removed.filter(r => isCheck(r.text)).length;
      const left = d.removed.filter(r => !take(r, d));
      if (left.length || !d.removed.length) items.push(d.part ? { kind: 'test-change', file: d.old, line: 0, text: `删掉源文件里的测试模块（含 ${n} 条断言或用例）` }
        : { kind: 'deleted-test', file: d.old, line: 0, text: `删除测试文件（含 ${n} 条断言或用例）` });
      continue;
    }
    if (isSnapshot(file)) {
      const changed = d.removed.filter(r => !take(r, d));
      if (changed.length) items.push({ kind: 'snapshot', file, line: changed[0].line, text: `快照改了 ${changed.length} 行` });
      continue;
    }
    const other = [];
    const comment = asRust ? RUST_COMMENT : COMMENT;
    for (const r of d.removed) {
      if (take(r, d)) continue;
      if (isCheck(r.text)) items.push({ kind: 'assertion', file: d.old, line: r.line, text: norm(r.text) });
      else if (!comment.test(r.text) && /[\p{L}\p{N}]/u.test(r.text)) other.push(r); // 只剩括号、标点的行（});）不算
    }
    if (other.length) items.push({ kind: 'test-change', file: d.old, line: other[0].line, text: `删改原有测试内容 ${other.length} 行，第一行：${norm(other[0].text)}` });
    if (asRust && !known(d)) continue; // 写在 src/ 里的，新用例多半加在原有文件里，按行分不出是谁的跳过：下面逐个函数对
    const ext = path.extname(file);
    const lines = ['.py', '.go'].includes(ext) ? textOf(d).split('\n') : null;
    for (const a of d.added) {
      const ret = lines ? (ext === '.py' ? PY_RETURN : GO_RETURN).test(a.text) && inTestFunc(lines, a.line, ext) : false;
      const c = code(a.text);
      const narrow = lines ? ret || (NARROW.test(c) && !/\breturn\b/.test(c)) : NARROW.test(c);
      if (SKIP.test(c) || narrow) items.push({ kind: 'skip', file, line: a.line, text: norm(a.text) });
    }
  }
  // Rust 原来的函数、模块、声明，改后逐个对（#347 第 1 轮 P1-01）：#[test]、#[ignore]、return; 每条用例都一样，光按行抵，别处新加的同样一行
  // 会盖住这一条被关掉。连 fn、mod 那一行都删了、又没在别处原样出现的，上面已经按行报了；新写的函数自己先跳过，不影响原有测试
  for (const d of diffs) for (const unit of d.units ?? []) {
    const to = d.at.has(unit.at) ? { view: d, line: d.at.get(unit.at) } : d.went?.get(unit.at);
    if (!to) continue;
    const { item, more } = rustCompare(unit, to.view, to.line);
    if (unit.test && !unit.mod && !item?.test) { report({ kind: 'assertion', file: d.old, ...unit.attrs.find(a => RUST_CASE.test(a.text)) }); continue; }
    for (const s of more) report({ kind: 'skip', file: to.view.file, line: s.line, text: s.text });
    // `mod x;` 挪了地方、换了属性的，看原来指的那个文件还有没有人声明：同样一行写在别的文件里，指的是另一个文件
    const same = item && to.view === d && item.attrs.map(a => a.text).join() === unit.attrs.map(a => a.text).join();
    const file = unit.mod && !unit.block && !same && !more.length ? crate.target(base, d.old, unit) : null;
    if (!file || !read(head, file) || !crate.holds(base, file)) continue;
    const [now, was] = [crate.gate(head, file), crate.gate(base, file)];
    if (!eased(now, was)) report({ kind: 'test-change', file: d.old, line: unit.at, text: `mod ${unit.mod}; 指的 ${file} ${now === null ? '没人声明了' : `只在 ${now} 时编译了`}，里面的测试不再${now === null ? '跑' : '照原样跑'}` });
  }
  return items;
}

// 第 line 行（从 1 起）所在的函数是不是测试函数：Python 往上找缩进更浅的 def，Go 往上找最近的 func
function inTestFunc(lines, line, ext) {
  const indent = l => l.match(/^\s*/)[0].length;
  let width = indent(lines[line - 1] ?? '');
  for (let i = line - 2; i >= 0; i--) {
    const l = lines[i];
    if (!l.trim()) continue;
    if (ext === '.go') { if (/^func\b/.test(l)) return /^func\s+Test\w*\s*\(/.test(l); continue; }
    if (indent(l) >= width) continue;
    const def = l.match(/^\s*(?:async\s+)?def\s+(\w+)/);
    if (def) return def[1].startsWith('test');
    width = indent(l);
  }
  return false;
}

// scripts/hooks.json（共用钩子的仓库设置）：关掉规则检查、缩小检查范围、换掉推送前测试，都算削弱检查，要送审。
// 按生效值比（没写的键取默认值）：清单类的键，往哪个方向改算削弱见 WEAKEN（多跳过的目录、少扫的目录）；
// 篇幅上限（budgets）逐个文件比，见 budgetChanges；其他键改了就算
function hooksConfig(git, rev) {
  try { return JSON.parse(git('show', `${rev}:${HOOKS_JSON}`)); } catch { return {}; }
}
const WEAKEN = { off: 'add', skipDirs: 'add', allowedDeps: 'add', mobileOk: 'add', scan: 'remove', scanSh: 'remove', exts: 'remove' };
// 篇幅上限放松的地方（#330）：调高，或去掉一个原来有的上限。调低、给原来没有上限的文件新加是收紧，不算。
// 写法不对的（config.mjs 读到会报错）比不出高低，改了就算
const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function budgetChanges(before, after) {
  const [b, a] = [new Map(Object.entries(before)), new Map(Object.entries(after))];
  const show = n => (n === undefined ? '没有上限' : JSON.stringify(n));
  return [...new Set([...b.keys(), ...a.keys()])].flatMap(file => {
    const [from, to] = [b.get(file), a.get(file)];
    const tighter = isBudget(file, to) && (from === undefined || (isBudget(file, from) && to < from));
    if (tighter || show(from) === show(to)) return [];
    const what = to === undefined ? '去掉了' : isBudget(file, from) && isBudget(file, to) ? '调高了' : '写法不对';
    return [`规则检查的 budgets ${what}：${file} ${show(from)} → ${show(to)}`];
  });
}
export function ruleChanges(git, base, head, files) {
  if (!files.some(f => f.path === HOOKS_JSON || f.old === HOOKS_JSON)) return [];
  const [before, after] = [hooksConfig(git, base), hooksConfig(git, head)];
  const item = text => ({ kind: 'rule-off', file: HOOKS_JSON, line: 0, text });
  const items = [];
  if (before.checkRules !== false && after.checkRules === false) items.push(item('关掉了规则检查：全部规则检查'));
  else if (after.checkRules !== false) {
    const eff = c => {
      const all = { ...DEFAULTS.checkRules, ...(c.checkRules && typeof c.checkRules === 'object' ? c.checkRules : {}) };
      if (isObject(all.budgets)) all.budgets = { ...DEFAULTS.checkRules.budgets, ...all.budgets }; // 和 config.mjs 的 readConfig 一样合并
      return all;
    };
    const [b, a] = [eff(before), eff(after)];
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (key === '说明' || JSON.stringify(b[key]) === JSON.stringify(a[key])) continue;
      const dir = WEAKEN[key];
      if (dir && Array.isArray(b[key]) && Array.isArray(a[key])) {
        const moved = dir === 'add' ? a[key].filter(x => !b[key].includes(x)) : b[key].filter(x => !a[key].includes(x));
        if (moved.length) items.push(item(key === 'off' ? `关掉了规则检查：${moved.join('、')}` : `规则检查的 ${key} ${dir === 'add' ? '加了' : '去掉了'}：${moved.join('、')}`));
      } else if (key === 'budgets' && isObject(b[key]) && isObject(a[key])) items.push(...budgetChanges(b[key], a[key]).map(item));
      else items.push(item(`规则检查的 ${key} 从 ${JSON.stringify(b[key])} 改成 ${JSON.stringify(a[key])}`));
    }
  }
  if ((before.prePushTests ?? null) !== (after.prePushTests ?? null))
    items.push(item(`推送前测试从 ${JSON.stringify(before.prePushTests ?? '默认')} 改成 ${JSON.stringify(after.prePushTests ?? '默认')}`));
  return items;
}

// 决定跑哪些测试、怎么跑的地方被改了（#214 第 2、3 轮 P1-07）：CI 工作流、测试框架配置的原有文件被改或删；
// 新加的测试框架配置（会被运行器自动读到，可能改变原有测试的发现范围或把它们全部跳过，如新加 conftest.py 给每个用例打 skip）；
// package.json 里原有的脚本、测试框架设置（jest、mocha、ava、c8、nyc 键）被加、改或删；pyproject.toml 的 [tool.pytest…] 段变了。
// 新加的 CI 工作流、新加的 package.json 脚本不算（不改变原有检查怎么跑）
const TEST_CONFIG = /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|(?:jest|vitest|vite|playwright|karma|cypress|ava|nyc)\.config\.\w+|\.mocharc(?:\.\w+)?|\.c8rc(?:\.json)?|pytest\.ini|tox\.ini|setup\.cfg|noxfile\.py|conftest\.py)$/;
const WORKFLOW = /(?:^|\/)\.github\/workflows\//;
const PKG_TEST_KEYS = ['jest', 'mocha', 'ava', 'c8', 'nyc'];
const showAt = (git, rev, file) => { try { return git('show', `${rev}:${file}`); } catch { return null; } };
export function infraChanges(git, base, head, files) {
  const items = [];
  for (const f of files) {
    const file = f.old || f.path;
    const item = text => items.push({ kind: 'test-infra', file, line: 0, text });
    if (!f.old) {
      if (TEST_CONFIG.test(f.path) && !WORKFLOW.test(f.path)) item('新加测试框架配置，会改变原有测试的发现或运行方式');
      else if (path.basename(f.path) === 'pyproject.toml' && /^\[tool\.pytest/m.test(showAt(git, head, f.path) ?? '')) item('新加 pyproject.toml 带 pytest 设置');
      continue;
    }
    const gone = f.status === '删除';
    if (/(?:^|\/)scripts\/hooks\/[^/]+$/.test(file) && (gone || f.path !== f.old || f.status === '修改')) item(gone ? '仓库钩子转发被删除，推送前检查不再跑' : '仓库钩子转发被改'); // 第 4 轮 P1-08
    else if (TEST_CONFIG.test(file) && (!isTestAsset(file) || path.basename(file) === 'conftest.py')) item(gone ? '测试或 CI 配置被删除' : f.path !== f.old ? `测试或 CI 配置改名成 ${f.path}` : '测试或 CI 配置被修改');
    else if (path.basename(file) === 'package.json') {
      const pkg = rev => { try { return JSON.parse(showAt(git, rev, rev === base ? f.old : f.path) ?? '{}'); } catch { return {}; } };
      const [b, a] = [pkg(base), gone ? {} : pkg(head)];
      const changed = Object.keys(b.scripts || {}).filter(k => (a.scripts || {})[k] !== b.scripts[k]);
      if (changed.length) item(`package.json 原有脚本被改或删：${changed.join('、')}`);
      const keys = PKG_TEST_KEYS.filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      if (keys.length) item(`package.json 的测试框架设置被加、改或删：${keys.join('、')}`);
    } else if (path.basename(file) === 'pyproject.toml') {
      const pytest = text => (String(text ?? '').match(/^\[tool\.pytest[^\]]*\][\s\S]*?(?=^\[(?!tool\.pytest)|(?![\s\S]))/gm) || []).join('\n').trim();
      const [b, a] = [pytest(showAt(git, base, f.old)), gone ? '' : pytest(showAt(git, head, f.path))];
      if (b !== a) item(!b ? 'pyproject.toml 新加了 pytest 设置' : a ? 'pyproject.toml 的 pytest 设置被改' : 'pyproject.toml 的 pytest 设置被删'); // 没有 → 新加也算（第 4 轮 P1-07）
    }
  }
  return items;
}

// 提交正文里的「无法测试：<路径> <原因>」
export function waivers(git, base, head) {
  const out = [];
  for (const line of git('log', '--format=%B', `${base}..${head}`).split('\n')) {
    const m = line.match(WAIVER);
    if (m) out.push({ path: m[1].replace(/^\.\//, '').replace(/\/+$/, ''), reason: m[2].trim() });
  }
  return out;
}
const waiverFor = (list, file) => list.find(w => file === w.path || file.startsWith(`${w.path}/`));

// 按文件名认测试：去掉扩展名；index.js 这类太泛的用上一级目录名
export function probeName(file) {
  const stem = path.basename(file, path.extname(file));
  return GENERIC.has(stem) && path.dirname(file) !== '.' ? path.basename(path.dirname(file)) : stem;
}

// 没有测试保护的结构改动。返回 [{ file, deleted, waived: null | 原因 }]
export function untestedChanges(git, base, head, { files = changedFiles(git, base, head), skipDirs = ['node_modules'], min = UNTESTED_MIN } = {}) {
  const list = waivers(git, base, head);
  const out = [];
  for (const f of files) {
    if (!f.old || f.status === '删除' || f.status === '新增') continue;
    if (!isCode(f.old) || isGuardTest(f.old) || isGuardTest(f.path) || (f.deleted ?? 0) < min) continue;
    if (f.old.split('/').some(p => skipDirs.includes(p))) continue;
    if (covered(git, base, head, f)) continue;
    const w = waiverFor(list, f.path) || waiverFor(list, f.old);
    out.push({ file: f.path, deleted: f.deleted, waived: w ? w.reason || '（没写原因）' : null });
  }
  return out;
}

// 项目的路径映射：根目录 tsconfig.json / jsconfig.json 的 compilerOptions.paths（按 baseUrl 解析）。
// 返回 [{ prefix, star, targets }]，如 "@/*": ["src/*"] → { prefix: '@/', star: true, targets: ['src/'] }。读不到、写坏了返回 []
export function readAliases(read) {
  const out = [];
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    let c;
    try { c = JSON.parse(String(read(name) ?? '').replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')); } catch { continue; }
    const o = c?.compilerOptions || {};
    const baseUrl = path.posix.normalize(o.baseUrl || '.');
    for (const [k, v] of Object.entries(o.paths || {})) {
      if (!Array.isArray(v)) continue;
      const star = k.endsWith('*');
      const target = t => { const j = path.posix.join(baseUrl, star ? String(t).replace(/\*$/, '') : String(t)); return star && String(t).endsWith('/*') && !j.endsWith('/') ? `${j}/` : j; };
      out.push({ prefix: star ? k.slice(0, -1) : k, star, targets: v.map(target) });
    }
  }
  return out;
}

// 这个文件在本分支第一次被改之前，有没有测试引用它
function covered(git, base, head, f) {
  const first = git('rev-list', '--reverse', '--no-merges', `${base}..${head}`, '--', ...new Set([f.old, f.path])).split('\n').filter(Boolean)[0];
  const at = first ? `${first}^` : base;
  if (path.extname(f.old) === '.go') { // Go 的测试和代码在同一个包里，不按名字引用：同目录有 _test.go 就算
    const dir = path.dirname(f.old);
    try { return git('ls-tree', '--name-only', at, '--', dir === '.' ? '.' : `${dir}/`).split('\n').some(p => /_test\.go$/.test(p)); } catch { return false; }
  }
  const probe = probeName(f.old);
  let hits = '';
  try { hits = git('grep', '-l', '-w', '-F', '-e', probe, at, '--'); } catch { return false; } // 没有命中时 git grep 退出 1
  let all = [];
  try { all = git('ls-tree', '-r', '--name-only', at).split('\n').filter(Boolean); } catch {}
  const aliases = readAliases(name => showAt(git, at, name));
  return hits.split('\n').map(l => l.slice(at.length + 1)).filter(p => p && p !== f.old && isGuardTest(p))
    .some(p => { try { return refersTo(git('show', `${at}:${p}`), f.old, p, all, aliases); } catch { return false; } });
}

// JS/TS 源码里真正的模块引用：import … from 'x'、import 'x'、export … from 'x'、import('x')、require('x')。
// 按词法扫：跳过注释、字符串、模板字符串和正则字面量，只认写在代码里的关键字后面紧跟的字符串（#214 第 3 轮 P1-05：
// 字符串里写着 "import '../src/x.js'" 不算）。扫不准时宁可少认（少认 = 算没有测试保护，拦下）
// ) ] } 后面的 / 分不清是除号还是正则（if (x) /re/.test(s) 是正则，(a) / 2 是除号）：两种读法各扫一遍，只认两种读法都认出的引用，
// 扫错只会少认、不会多认（第 4 轮 P1-05）
export function jsImports(text) {
  const a = scanImports(text, false);
  const b = new Set(scanImports(text, true));
  return a.filter(x => b.has(x));
}
function scanImports(text, closeIsRegex) {
  const out = [];
  const n = text.length;
  let i = 0;
  let prev = ''; // 上一个有意义的记号，用来分辨 / 是除号还是正则
  const readString = q => {
    let j = i + 1;
    for (; j < n && text[j] !== q; j++) {
      if (text[j] === '\\') j++;
      else if (text[j] === '\n' && q !== '`') break;
    }
    const v = text.slice(i + 1, j);
    i = j + 1;
    return v;
  };
  const skipWs = () => {
    for (;;) {
      while (i < n && /\s/.test(text[i])) i++;
      if (text.startsWith('//', i)) while (i < n && text[i] !== '\n') i++;
      else if (text.startsWith('/*', i)) { const e = text.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; }
      else return;
    }
  };
  const REGEX_BEFORE = /^(?:[(,=:[!&|?{;+\-*%<>~^]|return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;
  while (i < n) {
    skipWs();
    if (i >= n) break;
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') { readString(c); prev = 'str'; continue; }
    if (c === '/' && (!prev || REGEX_BEFORE.test(prev) || (closeIsRegex && /^[)\]}]$/.test(prev)))) { // 正则字面量
      let j = i + 1, cls = false;
      for (; j < n && text[j] !== '\n'; j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '[') cls = true;
        else if (text[j] === ']') cls = false;
        else if (text[j] === '/' && !cls) break;
      }
      i = j + 1;
      while (i < n && /\w/.test(text[i])) i++;
      prev = 're';
      continue;
    }
    const w = text.slice(i, i + 64).match(/^[A-Za-z_$][\w$]*/);
    if (!w) { prev = c; i++; continue; }
    const word = w[0];
    i += word.length;
    if (prev !== '.' && (word === 'from' || word === 'import' || word === 'require')) {
      const save = i;
      skipWs();
      if (word !== 'from' && text[i] === '(') { i++; skipWs(); }
      const q = text[i];
      if (q === '"' || q === "'" || (q === '`' && word !== 'from')) { out.push(readString(q)); prev = 'str'; continue; }
      i = save;
    }
    prev = word;
  }
  return out.filter(x => !x.includes('${'));
}

// 测试文件 from（仓库里的路径）有没有引用代码文件 file。注释、字符串、用例描述里提到名字不算；
// 按引用的真实路径认，别的目录里同名的模块不算（#214 第 2、3 轮 P1-05）。认不准的写法不算有保护，宁可拦错。
// files：仓库里的文件清单；aliases：项目的路径映射（readAliases 从 tsconfig / jsconfig 读）。别名（@/billing/price）有映射的按映射认，
// 没有映射的按路径末尾对上段数最多、而且唯一的那个文件认；不给 files 就只拿 file 自己比
const noExt = p => p.slice(0, p.length - path.posix.extname(p).length);
const SPAWN = /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|fork)\s*\(|\bsubprocess\.\w+\s*\(/;
const suffixLen = (a, b) => { let k = 0; while (k < a.length && k < b.length && a[a.length - 1 - k] === b[b.length - 1 - k]) k++; return k; };
// Python 并列布局（agent-kit#241；#242 审查 AK242-P1-01）：<父>/tests/ 里的测试用 sys.path 把同级目录 <父>/<目录>/ 加进去再导入。
// 只认白名单里的写法，认不出的一律不算（宁可拦下，不误放行）：
//   调用：模块顶层的 sys.path.insert(下标, 路径) / sys.path.append(路径)：行首、不在任何括号里、上一行不是反斜杠续行；
//         字符串、注释里的不算（pyScan 跨行认字符串，含反斜杠续行）。认不准生效范围的调用（缩进里、括号续行里）出现就整体不算。
//   锚点：只认从 __file__ 推出来的两级。tests/：Path(__file__)[.resolve()].parent、os.path.dirname([os.path.abspath(]__file__)；
//         <父>/：tests 锚点.parent、Path(__file__)[.resolve()].parents[1]。也可以是变量，取这次调用之前、模块顶层、最后一次单行
//         赋值，右边要是同一级的锚点。
//   路径：可外包一层 str(...)：tests 锚点本身；① <父> / "目录"；② os.path.join(tests, "..", "目录")；仓库根目录布局只写 "目录"；
//         ③ 变量（右边是 ① ②）或 变量.parent（右边是 <父> / "目录" / "x.py"）。"目录" 必须正好一段，不能是 . 或 ..。
//   变量：赋值之后、调用之前的每一行都要是认得的安全语句（空行、sys.path 调用、别的单行普通赋值、不带 * 的单行导入），否则旧值作废。
//   代码里（字符串、注释以外）有分号的文件整个不认：一行里可能不止一条语句。
// 返回：目标模块所在的同级目录被加进了 sys.path，而且加进去的其他目录（含 tests/）里没有同名模块；有认不出的调用也不算；
//   导入这个模块的语句要在所有 sys.path 调用之后。exec、importlib、改 sys.modules 这类动态手段不在这道检查的防线内。
function pyScan(text) {
  // 字符串内容换成空白、# 注释去掉，换行保留；同时记下每个字符串字面量的位置和值。反斜杠续行的字符串跨行接着认
  const out = text.split(''), lits = [];
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '#') { while (i < text.length && text[i] !== '\n') out[i++] = ' '; continue; }
    if (c !== '"' && c !== "'") { i++; continue; }
    let j = i + 1, value = '';
    while (j < text.length && text[j] !== c && text[j] !== '\n') {
      if (text[j] === '\\' && j + 1 < text.length) { if (text[j + 1] !== '\n') value += text[j + 1]; j += 2; continue; }
      value += text[j++];
    }
    for (let k = i + 1; k < j && k < text.length; k++) if (out[k] !== '\n') out[k] = ' ';
    lits.push({ start: i, end: j + 1, value });
    i = j + 1;
  }
  return { skeleton: out.join(''), lits };
}
function siblingDirsOnPath(code, parent, files, file) {
  const text = code.join('\n');
  const { skeleton, lits } = pyScan(text);
  // 分号能把几条语句塞进一行，逐行判断就看不全（赋值行、sys.path 调用行、锚点赋值行后面都能接 from x import *）：
  // 字符串、注释以外出现分号，整个文件都不认
  if (skeleton.includes(';')) return false;
  // 一段源码换成「代码骨架 + 字面量占位 \u0001序号\u0002」，便于按写法匹配
  const norm = (from, to) => {
    let s = '', at = from;
    for (const [n, l] of lits.entries()) {
      if (l.start < from || l.end > to) continue;
      s += skeleton.slice(at, l.start) + `\u0001${n}\u0002`;
      at = l.end;
    }
    return (s + skeleton.slice(at, to)).trim();
  };
  const assigns = [...skeleton.matchAll(/^([A-Za-z_]\w*)[ \t]*=(?!=)([^\n]*)$/gm)]
    .map(m => ({ name: m[1], at: m.index, rhs: norm(m.index + m[0].length - m[2].length, m.index + m[0].length) }));
  // 赋值和这次调用之间的每一行都要是认得的「不会改它」的语句，否则旧值作废：空行（注释已去掉）、模块顶层的 sys.path 调用、
  // 模块顶层单行普通赋值（右边没有别的等号和 :=、括号配平）、不带 * 也不绑定这个名字的单行 import / from-import。
  // 其他任何语句（match/case、增强赋值、for/with/def、from x import *、globals()[...] = …、跨行表达式……）都可能改它。
  // 白名单列「哪些行安全」，不列「怎么改」：改的写法列不全，名字也可能根本不出现在改它的那一行
  const rebound = (name, from, to) => skeleton.slice(from, to).split('\n').slice(1).some(l => {
    const word = new RegExp(`\\b${name}\\b`);
    if (!l.trim() || /^sys\.path\.(?:insert|append)\s*\(/.test(l)) return false;
    const m = l.match(/^([A-Za-z_]\w*)[ \t]*=(?!=)(.*)$/);
    if (m) return /(?<![=!<>])=(?!=)|:=/.test(m[2]) || !balanced(m[2]); // 左边是它自己的不会落在这里：lastAssign 取的就是最后一次
    const imp = /^(?:import[ \t]+[\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*|from[ \t]+[\w.]+[ \t]+import[ \t]+\w+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*\w+(?:[ \t]+as[ \t]+\w+)?)*)[ \t]*$/;
    return !imp.test(l) || word.test(l);
  });
  const lastAssign = (name, before) => {
    const d = assigns.filter(x => x.name === name && x.at < before).pop();
    return d && !rebound(name, d.at, before) ? d : undefined;
  };
  const balanced = s => [...s].reduce((d, ch) => (d < 0 ? d : d + (ch === '(') - (ch === ')')), 0) === 0;
  const unwrap = e => { const m = e.match(/^str\(([\s\S]*)\)$/); return m && balanced(m[1]) ? m[1].trim() : e; };
  const byVar = (e, before, test) => { // 变量：取调用之前、模块顶层最后一次单行赋值，右边要满足 test
    const d = /^[A-Za-z_]\w*$/.test(e) && lastAssign(e, before);
    return Boolean(d) && balanced(d.rhs) && test(d.rhs, d.at);
  };
  // 锚点只认从 __file__ 推出来的两级：测试所在目录（tests/）和它的上一级（<父>/）
  const testsDir = (e, before) => /^(?:(?:pathlib\.)?Path\(__file__\)(?:\.resolve\(\))?\.parent|os\.path\.dirname\((?:os\.path\.(?:abs|real)path\()?__file__\)?\))$/.test(e)
    && balanced(e) || byVar(e, before, testsDir);
  const parentDir = (e, before) => /^(?:pathlib\.)?Path\(__file__\)(?:\.resolve\(\))?\.parents\[1\]$/.test(e)
    || (/\.parent$/.test(e) && testsDir(e.slice(0, -'.parent'.length), before)) || byVar(e, before, parentDir);
  const lit = s => { const m = s.match(/^\u0001(\d+)\u0002$/); return m ? lits[Number(m[1])].value : null; };
  const oneDir = v => (v && /^[^/\\]+$/.test(v) && v !== '.' && v !== '..' ? v : null);
  // 写法 ① <父> / "目录"、② os.path.join(tests, "..", "目录")、只写 "目录"（仓库根目录布局）；fileToo 时 ① 后面多一段 "x.py"
  const shape = (expr, before, fileToo) => {
    const e = unwrap(expr);
    let m = e.match(fileToo ? /^(.+?)\s*\/\s*(\u0001\d+\u0002)\s*\/\s*(\u0001\d+\u0002)$/ : /^(.+?)\s*\/\s*(\u0001\d+\u0002)$/);
    if (m && parentDir(m[1].trim(), before)) {
      if (fileToo && !/^[\w.-]+\.py$/.test(lit(m[3]) || '')) return null;
      return oneDir(lit(m[2]));
    }
    if (fileToo) return null;
    m = e.match(/^os\.path\.join\(([^,\u0001]+),\s*(\u0001\d+\u0002)\s*,\s*(\u0001\d+\u0002)\s*,?\s*\)$/);
    if (m && lit(m[2]) === '..' && testsDir(m[1].trim(), before)) return oneDir(lit(m[3]));
    return parent === '.' ? oneDir(lit(e)) : null;
  };
  // 一次调用加进去的目录：同级目录名，'tests' 表示测试所在目录，null 表示认不出
  const dirOf = (expr, before) => {
    const e = unwrap(expr);
    if (testsDir(e, before)) return 'tests';
    const direct = shape(e, before, false);
    if (direct) return direct;
    const v = e.match(/^([A-Za-z_]\w*)(\.parent)?$/);
    const d = v && lastAssign(v[1], before);
    if (!d || !balanced(d.rhs)) return null;
    return shape(d.rhs, d.at, Boolean(v[2]));
  };
  const dirs = new Set();
  let lastCall = -1;
  for (const call of skeleton.matchAll(/\bsys\.path\.(insert|append)\s*\(/g)) {
    // 模块顶层：行首、不在任何括号里、上一行不是反斜杠续行；缩进里、括号续行里、同一行前面还有别的，都认不准生效范围
    const before = skeleton.slice(0, call.index);
    const depth0 = [...before].reduce((d, ch) => d + ('([{'.includes(ch)) - (')]}'.includes(ch)), 0);
    if ((call.index > 0 && before.at(-1) !== '\n') || depth0 !== 0 || /\\[ \t]*\n$/.test(before)) return false;
    const open = call.index + call[0].length - 1;
    let depth = 0, close = -1, comma = -1;
    for (let k = open; k < skeleton.length; k++) {
      if (skeleton[k] === '(') depth++;
      else if (skeleton[k] === ')' && --depth === 0) { close = k; break; }
      else if (skeleton[k] === ',' && depth === 1 && comma < 0) comma = k;
    }
    if (close < 0 || (call[1] === 'insert' && comma < 0)) return false;
    let expr = norm(call[1] === 'insert' ? comma + 1 : open + 1, close);
    if (expr.endsWith(',')) expr = expr.slice(0, -1).trim();
    const dir = dirOf(expr, call.index);
    if (dir === null) return false;
    dirs.add(dir);
    lastCall = call.index;
  }
  const sibling = path.posix.basename(path.posix.dirname(file));
  if (!dirs.has(sibling)) return false;
  // 导入要在所有 sys.path 调用之后：先 import 后加路径，导入的不一定是这个模块（已加载的不会因为路径变了重新导入）
  const mod = path.posix.basename(file, '.py');
  const firstImport = skeleton.search(new RegExp(`^[ \\t]*(?:import[ \\t][^\\n]*\\b${mod}\\b|from[ \\t]+${mod}\\b)`, 'm'));
  if (firstImport >= 0 && firstImport < lastCall) return false;
  const base = path.posix.basename(file);
  const at = d => (parent === '.' ? `${d}/${base}` : `${parent}/${d}/${base}`);
  return ![...dirs].some(d => d !== sibling && files.includes(at(d)));
}

export function refersTo(text, file, from, files = [file], aliases = []) {
  const ext = path.extname(file);
  const lines = text.split('\n').filter(l => !COMMENT.test(l));
  const dir = path.posix.dirname(file);
  if (JS_EXTS.has(ext)) {
    // 一个代码文件能被哪些写法指到：去掉扩展名的路径；index.js 还有它的目录（'./src'）
    const names = f => [noExt(f), ...(path.basename(f, path.extname(f)) === 'index' ? [path.posix.dirname(f)] : [])];
    const want = new Set(names(file));
    const others = [...new Set([file, ...files])].filter(f => JS_EXTS.has(path.extname(f)));
    const hit = spec => {
      if (spec.startsWith('.')) {
        const to = path.posix.join(path.posix.dirname(from), spec);
        return want.has(noExt(to)) || want.has(to);
      }
      const mapped = aliases.filter(a => (a.star ? spec.startsWith(a.prefix) : spec === a.prefix));
      if (mapped.length) return mapped.some(a => a.targets.some(t => { const to = path.posix.normalize(a.star ? t + spec.slice(a.prefix.length) : t); return want.has(noExt(to)) || want.has(to); }));
      // 没有映射的别名、包路径：按路径末尾对上段数最多的那个文件认，至少两段，而且只能是 file 一个。
      // @/other/billing/price 和 src/other/billing/price.js 对上三段，就不算引用 src/billing/price.js
      const segs = noExt(spec).split('/');
      const score = others.map(f => ({ f, k: Math.max(...names(f).map(x => suffixLen(segs, x.split('/')))) }));
      const top = Math.max(...score.map(b => b.k));
      const winners = score.filter(b => b.k === top);
      return top >= 2 && winners.length === 1 && winners[0].f === file;
    };
    if (jsImports(text).some(hit)) return true;
    // 也认按路径起子进程跑它的测试（execFileSync('node', [path.join(ROOT, 'tools', 'x.mjs')])）：文件里要真有起子进程的调用，
    // 带扩展名的文件名字面量同一行还要有上一级目录名；不带扩展名的名字（describe('x')）不算
    if (!SPAWN.test(text)) return false;
    const q = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const literal = new RegExp(`[/'"\`]${q(path.basename(file))}['"\`]`);
    const parent = dir === '.' ? null : new RegExp(`[/'"\`]${q(path.posix.basename(dir))}[/'"\`]`);
    return lines.some(l => literal.test(l) && (!parent || parent.test(l)));
  }
  if (ext === '.py') {
    const mod = noExt(file).split('/');
    // 三引号字符串（文档字符串）里写的 import 不算
    const code = text.replace(/("""|''')[\s\S]*?\1/g, m => m.replace(/[^\n]/g, ' ')).split('\n').filter(l => !COMMENT.test(l));
    const fromDir = path.posix.dirname(from);
    const hit = name => {
      const dots = name.match(/^\.*/)[0].length;
      if (dots) { // 相对导入：from .price import x、from ..shop.price import x
        const up = fromDir.split('/').slice(0, fromDir === '.' ? 0 : fromDir.split('/').length - (dots - 1));
        return [...up, ...name.slice(dots).split('.').filter(Boolean)].join('/') === noExt(file);
      }
      const parts = name.split('.');
      if (parts.length > mod.length || parts.join('/') !== mod.slice(-parts.length).join('/')) return false;
      // 只写了一段（import price）：测试要在这个模块所在目录或它的子目录里（同目录或 tests/ 子目录，靠 sys.path 导入），
      // 或者是并列布局（agent-kit#241）：测试直接在 <父>/tests/ 下、模块在 <父>/<同级目录>/ 下，测试里真实的 sys.path 调用
      // 把那个同级目录加了进去（见 siblingDirsOnPath；my-skills 的 skills/<名字>/tests/ 与 scripts/ 就是这样）
      return parts.length >= 2 || dir === '.' || fromDir === dir || fromDir.startsWith(`${dir}/`) || siblingOnPath;
    };
    const siblingOnPath = path.posix.basename(fromDir) === 'tests' && path.posix.dirname(fromDir) === path.posix.dirname(dir)
      && siblingDirsOnPath(code, path.posix.dirname(fromDir), files, file);
    return code.some(l => {
      const m = l.match(/^\s*from\s+([\w.]+)\s+import\s+(.+)$/);
      if (m) return hit(m[1]) || m[2].split(',').some(n => hit(`${m[1]}${m[1].endsWith('.') ? '' : '.'}${n.trim().split(/\s+/)[0].replace(/[()]/g, '')}`));
      const im = l.match(/^\s*import\s+(.+)$/);
      return Boolean(im) && im[1].split(',').some(n => hit(n.trim().split(/\s+/)[0]));
    });
  }
  // 其他语言（shell、Swift、Ruby…）引用写法各异：非注释行里出现名字就算
  const esc = probeName(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return lines.some(l => new RegExp(`(?:^|[^\\w-])${esc}(?:$|[^\\w-])`).test(l));
}

// ---- 结论记在哪、送审结果怎么认 ----

export const guardDir = (env = process.env) => path.join(stateDir(env), 'change-guard');

// 每一项的指纹：仓库、种类、文件、内容、同样内容的第几处，再加上整个改动（文档以外）的摘要 digest。
// 行号不算（前面加几行就会变）；改动有任何变化（实现改了、测试又改了），之前的审查结论就不再算数，要重审
export function itemKey(repo, item, digest = '') {
  return crypto.createHash('sha1').update([repo, item.kind, item.file, item.text, item.n || 0, digest].join('\0')).digest('hex').slice(0, 16);
}

// 文档以外的全部改动的摘要：审查结论绑在它上面
export function changeDigest(git, base, head, files) {
  const paths = [...new Set(files.flatMap(f => [f.old, f.path]).filter(p => p && !isDoc(p)))];
  const diff = paths.length ? git('diff', '--no-color', '--no-ext-diff', '--find-renames', base, head, '--', ...paths) : '';
  return crypto.createHash('sha1').update(diff).digest('hex');
}

// 审查结论算不算数：要有审查方，且审查方不是写代码的那一家（author 记的是送审时所在的工具；没记的是人在终端里送的）。
// 例外（agent-kit#311）：跨模型审核暂停期间，另开的 Claude 审 Claude 写的（或认不出是谁写的）改动，记录带 pause（那次暂停的开始时间）；readVerdicts 只在同一次暂停还开着时认它
export const validVerdict = v => Boolean(v && v.reviewer && (v.reviewer !== v.author || (v.pause && v.author === 'claude')));

// 送审结论：verdicts.jsonl 每行一条 { key, verdict: 通过|不通过, reason, reviewer, at, ... }，同一项以最后一条为准。
// 暂停期间由同一家模型审的（带 pause），暂停一结束就不再算数：没合并的要重新送另一家审
export function readVerdicts(dir = guardDir()) {
  const map = new Map();
  const since = readPause(dir)?.since;
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    try { const v = JSON.parse(line); if (v.key && (!v.pause || v.pause === since)) map.set(v.key, v); } catch {}
  }
  return map;
}

// 拦下、送审、合并核对的记录（每周汇总读它）；写不进去不影响检查本身
export function logEvent(event, dir = guardDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`);
  } catch {}
}

// 仓库的名字：origin 的 owner/name；没有 origin 用目录名
export function repoId(git, root) {
  try {
    const url = git('remote', 'get-url', 'origin').trim();
    const m = url.match(/[/:]([^/:]+\/[^/]+?)(?:\.git)?$/);
    if (m) return m[1];
  } catch {}
  return path.basename(root);
}

// 一次完整分析：改动清单、行为变化、未测改动，附上每项要不要送审、审过没有
export function analyze(root, { base, head = 'HEAD', main = 'main', skipDirs, verdicts = readVerdicts() } = {}) {
  const git = gitIn(root);
  const from = base ?? branchBase(git, main);
  if (!from) return { error: from === undefined ? `找不到本分支和 origin/${main} 的共同提交（浅克隆的先 git fetch --unshallow）` : `没有 origin/${main}，没法算本分支改了什么` };
  const to = git('rev-parse', head).trim();
  const repo = repoId(git, root);
  let branch = '';
  try { branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim(); } catch {}
  const files = changedFiles(git, from, to);
  const behavior = behaviorChanges(git, from, to, files);
  const untested = untestedChanges(git, from, to, { files, skipDirs });
  const digest = changeDigest(git, from, to, files);
  const seen = new Map();
  const review = [
    ...behavior,
    ...untested.filter(u => u.waived).map(u => ({ kind: 'waived', file: u.file, line: 0, text: `删改 ${u.deleted} 行、没有测试保护，申明无法测试：${u.waived}` })),
  ].map(item => {
    const same = [item.kind, item.file, item.text].join('\0');
    const n = seen.get(same) || 0;
    seen.set(same, n + 1);
    const key = itemKey(repo, { ...item, n }, digest);
    const v = verdicts.get(key);
    return { ...item, n, key, verdict: validVerdict(v) ? v : null };
  });
  const blocked = untested.filter(u => !u.waived);
  const pending = review.filter(r => !r.verdict);
  const failed = review.filter(r => r.verdict && r.verdict.verdict !== '通过');
  return { repo, branch, base: git('rev-parse', from).trim(), head: to, digest, files, behavior, untested, review, blocked, pending, failed, ok: !blocked.length && !pending.length && !failed.length };
}

// 结论的一句话（PR 正文和合并核对共用）
export function conclusion(a) {
  if (a.ok) return '可以合并';
  return `不能合并（${[a.blocked.length && `${a.blocked.length} 处没测试保护`, a.pending.length && `${a.pending.length} 项未审`, a.failed.length && `${a.failed.length} 项审查不通过`].filter(Boolean).join('，')}）`;
}

// ---- PR 正文里的改动清单（脚本生成，AI 不手写） ----

const BEGIN = /<!-- change-guard:begin ([^>]*)-->/;
const END = '<!-- change-guard:end -->';
const FILE_ROWS = 150;
const ITEM_ROWS = 60;
const code = s => `\`${String(s).replace(/`/g, "'")}\``;
export const KIND = { 'deleted-test': '测试文件被删', assertion: '断言或用例被删改', 'test-change': '原有测试内容被删改', skip: '新加跳过或缩小测试范围', snapshot: '快照被改', 'rule-off': '削弱检查', 'test-infra': '测试或 CI 配置被改', waived: '申明无法测试' };

export function renderBlock(a) {
  const add = a.files.reduce((n, f) => n + (f.added || 0), 0);
  const del = a.files.reduce((n, f) => n + (f.deleted || 0), 0);
  const lines = [`<!-- change-guard:begin head=${a.head} status=${a.ok ? 'ok' : 'blocked'} -->`, '### 改动清单（脚本生成，勿手改）', ''];
  lines.push(`由 agent-kit \`tools/change-review.mjs pr\` 从改动内容生成：基线 ${code(a.base.slice(0, 7))} → ${code(a.head.slice(0, 7))}，${a.files.length} 个文件，+${add} −${del}。说明写在这一块外面。`, '');
  lines.push('| 文件 | 改动 | 行数 |', '|---|---|---|');
  for (const f of a.files.slice(0, FILE_ROWS)) {
    const name = f.status === '改名' ? `${code(f.old)} → ${code(f.path)}` : code(f.path);
    lines.push(`| ${name} | ${f.status} | ${f.added == null ? '二进制' : `+${f.added} −${f.deleted}`} |`);
  }
  if (a.files.length > FILE_ROWS) lines.push(`| 另有 ${a.files.length - FILE_ROWS} 个文件 | | |`);
  lines.push('', '#### 动了原有测试或检查（机器识别，须另一家模型审过）', '');
  if (!a.review.length) lines.push('- 无：没有删改原有测试、断言、测试数据、快照，没有关检查，也没有申明无法测试的改动。');
  for (const r of a.review.slice(0, ITEM_ROWS)) {
    const v = r.verdict ? `${r.verdict.verdict}（${r.verdict.reviewer}${r.verdict.pause ? '，同一家模型审，跨模型审核暂停期间' : ''}）：${r.verdict.reason}` : '**未审**';
    lines.push(`- ${code(`${r.file}${r.line ? `:${r.line}` : ''}`)} ${KIND[r.kind]}：${code(r.text.slice(0, 160))} — 审查：${v}`);
  }
  if (a.review.length > ITEM_ROWS) lines.push(`- 另有 ${a.review.length - ITEM_ROWS} 项，见 \`tools/change-review.mjs report\``);
  lines.push('', '#### 没有测试保护的结构改动', '');
  if (!a.untested.length) lines.push('- 无。');
  for (const u of a.untested) lines.push(`- ${code(u.file)} 删改 ${u.deleted} 行，改之前没有测试提到它：${u.waived ? `申明无法测试（${u.waived}），已转入上一栏送审` : '**拦下**，先单独提交一组记录现有行为的测试再改'}`);
  lines.push('', `结论：${conclusion(a)}`, END);
  return lines.join('\n');
}

// 读正文里的清单块。count：开头标记出现几次（合并核对要求正好一块，多出来的手写块会误导看的人，#214 第 3 轮 P2-07）
export function parseBlock(body) {
  const text = String(body || '');
  const m = text.match(BEGIN);
  if (!m || !text.includes(END, m.index)) return null;
  const attrs = Object.fromEntries([...m[1].matchAll(/(\w+)=(\S+)/g)].map(x => [x[1], x[2]]));
  const count = Math.max(text.split('<!-- change-guard:begin').length, text.split(END).length) - 1;
  return { head: attrs.head || '', status: attrs.status || '', count, text: text.slice(m.index, text.indexOf(END, m.index) + END.length) };
}

// 把块写进 PR 正文：已有就换掉第一块、删掉多出来的（连同落单的标记），没有就接在最后
const BLOCKS = /<!-- change-guard:begin [^>]*-->[\s\S]*?<!-- change-guard:end -->|<!-- change-guard:(?:begin [^>]*|end )-->/g;
export function upsertBlock(body, block) {
  const text = String(body || '');
  if (!parseBlock(text)) return `${text.trimEnd()}${text.trim() ? '\n\n' : ''}${block}\n`;
  let first = true;
  return text.replace(BLOCKS, m => (m.includes(END) && m.startsWith('<!-- change-guard:begin') && first ? ((first = false), block) : '')).replace(/\n{3,}/g, '\n\n');
}

// 合并前核对 PR（hooks/guard-git.mjs 和数字分身的合并执行器用）。不信 PR 正文写的结论：在本地仓库 dir 里按 PR 的真实基线
// （baseRefOid 和 PR 版本的共同提交）和当前版本 headRefOid 重算一遍，审查结论从本机记录里现读。正文里的清单只要求在、
// 而且和按当前版本重新生成的一字不差（给人看的清单不能手写）。只动文档的不要求。pr：{ repo, number, body, headRefOid, baseRefOid, baseRefName }。
// 返回 null（放行）或拒绝的原因
// deadline：调用方给的截止时刻（毫秒时间戳）。取对象和读 PR 共用这一个时间预算，到点前没取完就拦下（#214 第 3 轮 P2-04）
export function mergeCheck({ dir, pr, verdicts = readVerdicts(), deadline = Date.now() + 20000 }) {
  const how = '在这个 PR 的分支上跑 node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs pr（有未审的项先跑同目录的 review）';
  if (!/^[0-9a-f]{40}$/.test(String(pr?.headRefOid)) || !/^[0-9a-f]{40}$/.test(String(pr?.baseRefOid))) return '读不到 PR 的基线和当前版本，没法核对改动';
  const git = gitIn(dir);
  const local = repoId(git, dir);
  if (pr.repo && local.toLowerCase() !== String(pr.repo).toLowerCase()) return `本地目录 ${dir} 是 ${local} 的，不是 PR 所在的 ${pr.repo}，没法核对改动`;
  const has = oid => { try { git('cat-file', '-e', `${oid}^{commit}`); return true; } catch { return false; } };
  // 取对象用剩下的时间预算：卡住的 fetch 会让钩子被宿主超时杀掉，那时命令照常执行（#214 第 2、3 轮 P2-04）
  const fetch = ref => { const left = deadline - Date.now(); if (left < 500) return; try { execFileSync('git', ['fetch', '-q', '--no-tags', 'origin', ref], { cwd: dir, stdio: 'ignore', timeout: left }); } catch {} };
  if (!has(pr.headRefOid) && pr.number) fetch(`refs/pull/${pr.number}/head`);
  if (!has(pr.baseRefOid)) fetch(pr.baseRefName ? `refs/heads/${pr.baseRefName}` : pr.baseRefOid);
  const missing = [pr.headRefOid, pr.baseRefOid].filter(o => !has(o));
  if (missing.length) return `本地仓库取不到 PR 的版本 ${missing.map(o => o.slice(0, 7)).join('、')}，没法核对改动：先在 ${dir} 里 git fetch origin`;
  const base = git('merge-base', pr.baseRefOid, pr.headRefOid).trim();
  const a = analyze(dir, { base, head: pr.headRefOid, verdicts });
  if (a.files.every(f => [f.path, f.old].every(p => !p || isDoc(p)))) return null;
  if (!a.ok) return `按 PR 当前版本 ${pr.headRefOid.slice(0, 7)} 重新核对，结论是${conclusion(a)}：没有测试保护的结构改动要先补测试，动了原有测试或检查的项要另一家模型审过且通过。${how}`;
  const block = parseBlock(pr.body);
  if (!block) return `PR 正文没有脚本生成的改动清单。${how}`;
  if (block.count !== 1) return `PR 正文里有 ${block.count} 处改动清单标记，只能有脚本生成的一块。${how}`;
  if (block.head !== pr.headRefOid) return `PR 正文的改动清单是旧版本（${block.head.slice(0, 7) || '没写版本'}）生成的，PR 现在是 ${pr.headRefOid.slice(0, 7)}。${how}`;
  // 整块要和按当前版本、当前审查结论重新生成的一字不差：手写或改过的清单、生成后又有新审查结论的，都要重新生成（#214 第 2 轮 P2-07）
  const tidy = t => t.replace(/\r\n/g, '\n').split('\n').map(l => l.trimEnd()).join('\n').trim();
  if (tidy(block.text) !== tidy(renderBlock(a))) return `PR 正文的改动清单和按当前版本重新生成的不一致（被改过，或生成之后又有了新的审查结论）。${how}`;
  return null;
}

// 命令行（数字分身 hermes/scripts/merge_act.py 合并前调用，它不在 Claude / Codex 的钩子里）：
//   node change-guard.mjs merge-check --dir <本地仓库目录> [--deadline <毫秒时间戳>] < PR.json（guard-git 也走这个入口，放在子进程里限时）
// PR.json：gh pr view --json number,body,headRefOid,baseRefOid,baseRefName 的输出，另加 repo（owner/name）。
// 退出码：0 可以合并；1 不能合并，原因打在标准输出；2 用法或输入不对（调用方按不能合并处理）
if (isEntry(import.meta.url)) {
  let code = 2;
  try {
    const [cmd, flag, dir, ...extra] = process.argv.slice(2);
    const deadline = extra[0] === '--deadline' && extra.length === 2 && /^\d+$/.test(extra[1]) ? Number(extra[1]) : undefined;
    if (cmd !== 'merge-check' || flag !== '--dir' || !dir || (extra.length && deadline === undefined)) throw new Error('用法：node change-guard.mjs merge-check --dir <本地仓库目录> [--deadline <联网截止的毫秒时间戳>] < PR.json');
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    const reason = mergeCheck({ dir, pr: p, ...(deadline ? { deadline } : {}) });
    logEvent({ event: reason ? 'merge-denied' : 'merge-checked', via: 'merge-check', repo: p.repo, pr: p.number, head: p.headRefOid, ...(reason ? { reason: reason.slice(0, 200) } : {}) });
    if (reason) process.stdout.write(`${reason}\n`);
    code = reason ? 1 : 0;
  } catch (err) {
    process.stderr.write(`change-guard merge-check：${err.message}\n`);
  }
  process.exitCode = code;
}
