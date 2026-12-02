// 改代码的机器兜底（全局规则第 3 节「代码库归你」，agent-kit#210）：AI 可以放手重构，改坏已有功能由检查拦下，
// 不靠闯祸的一方自己报告，也不靠常浩审代码。这里只做分析，各处共用：
// - 推送前（pre-push.mjs → check-rules.mjs 的 untested 规则）：没有测试保护的已有代码，不许大改结构；
// - 推送前提示、合并前核对（hooks/guard-git.mjs、数字分身的合并执行器）：认出动了原有测试或检查的地方；
// - tools/change-review.mjs：把这些地方送另一家模型审，把改动清单写进 PR 正文。
//
// 两种结论，都只看已提交的内容（base..head），工作区里没提交的不算：
// 1. 动了原有测试（behavior，必须送审）：原有测试文件被删；断言或用例被删改；原有测试的其他内容（参数表、辅助函数、
//    测试目录下的数据文件）被删改；新加跳过；快照被改；scripts/hooks.json 关掉规则或换掉推送前测试。同样的行在测试里
//    原样出现、只是挪了位置的不算。测试是已有行为的记录，削弱它就可能放过改坏的行为。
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
import { isEntry, stateDir } from '../hooks/lib/common.mjs';
import { DEFAULTS } from './config.mjs';

export const UNTESTED_MIN = 20;
// 认得的代码文件（不止 JS：各仓库技术栈不同，Python、Go、Swift、shell 都有）
export const CODE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.svelte', '.py', '.go', '.rb', '.rs', '.swift', '.kt', '.java', '.sh', '.bash', '.zsh', '.bats'];
// 测试文件：tests/、test/、__tests__/、spec/ 目录下的，或按各语言习惯命名的；快照目录单算
export const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rb)$|\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$|\.bats$/;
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
const NARROW = /\b(?:test|it|describe|suite)\.only\s*\(|\bf(?:it|describe)\s*\(|\bpytest\.mark\.(?:skip|xfail)|^\s*(?:if\b.*)?\breturn\b\s*;?\s*\}?\s*$/;
const SKIP = /\b(?:test|it|describe|suite)\.(?:skip|todo)\s*\(|\bx(?:it|describe|test)\s*\(|\{\s*skip\s*:\s*(?!false)|@pytest\.mark\.(?:skip|xfail)|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.skip|\.skipTest\s*\(|\bt\.Skip\w*\s*\(|\bskip\s+["']|\bXCTSkip/;
const WAIVER = /^\s*无法测试[：:]\s*(\S+)\s*(.*)$/;
// 太泛的文件名用上一级目录名去认（index.js 认成它所在目录的名字）
const GENERIC = new Set(['index', 'main', '__init__', 'mod', 'lib', 'app']);

const norm = s => s.trim().replace(/\s+/g, ' ');
export const isTest = file => SNAPSHOT.test(file) || (TEST_FILE.test(file) && CODE_EXTS.includes(path.extname(file)));
export const isSnapshot = file => SNAPSHOT.test(file);
export const isCode = file => CODE_EXTS.includes(path.extname(file));
export const isDoc = file => DOC_EXTS.includes(path.extname(file).toLowerCase()) || (DOC_MEDIA.includes(path.extname(file).toLowerCase()) && DOC_DIR.test(file));
// 测试文件，加上测试目录下的数据文件（夹具、期望值表）
export const isTestAsset = file => !isDoc(file) && (isTest(file) || TEST_DIR.test(file));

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

// 解析 git diff -U0：[{ old, path, removed: [{ line, text }], added: [{ line, text }] }]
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
  }
  return out;
}

const diffOf = (git, base, head, files) => parseDiff(git('diff', '-U0', '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base, head, '--', ...files));

// 动了原有测试的地方。返回 [{ kind, file, line, text }]，
// kind：deleted-test | assertion | test-change | skip | snapshot | rule-off
export function behaviorChanges(git, base, head, files = changedFiles(git, base, head)) {
  const items = [...ruleChanges(git, base, head, files), ...infraChanges(git, base, head, files)];
  const tests = files.filter(f => [f.old, f.path].some(p => p && isTestAsset(p)));
  if (!tests.length) return items;
  const diffs = diffOf(git, base, head, [...new Set(tests.flatMap(f => [f.old, f.path].filter(Boolean)))]);
  // 挪了位置的不算：删掉的行在测试文件里新加的行中原样出现（忽略缩进和多余空格）。按次数抵，一条新行只抵一条删掉的行；
  // 只认会跑的测试里的新行：原有的测试文件，或新建的、里面写了用例的测试文件；写进辅助文件、数据文件的不算挪（#214 第 2 轮 P2-02）
  const moved = new Map();
  const runs = d => d.path && isTest(d.path) && (d.old || d.added.some(a => CASE.test(a.text)));
  for (const d of diffs) if (runs(d)) for (const a of d.added) moved.set(norm(a.text), (moved.get(norm(a.text)) || 0) + 1);
  const take = text => {
    const k = norm(text);
    if (!k) return true;
    if (!moved.get(k)) return false;
    moved.set(k, moved.get(k) - 1);
    return true;
  };
  for (const d of diffs) {
    const file = d.path || d.old;
    if (!d.old) continue; // 新建的测试文件谈不上改已有行为
    if (!d.path) {
      const n = d.removed.filter(r => ASSERT.test(r.text) || CASE.test(r.text)).length;
      const left = d.removed.filter(r => !take(r.text));
      if (left.length || !d.removed.length) items.push({ kind: 'deleted-test', file: d.old, line: 0, text: `删除测试文件（含 ${n} 条断言或用例）` });
      continue;
    }
    if (isSnapshot(file)) {
      const changed = d.removed.filter(r => !take(r.text));
      if (changed.length) items.push({ kind: 'snapshot', file, line: changed[0].line, text: `快照改了 ${changed.length} 行` });
      continue;
    }
    const other = [];
    for (const r of d.removed) {
      if (take(r.text)) continue;
      if (ASSERT.test(r.text) || CASE.test(r.text)) items.push({ kind: 'assertion', file: d.old, line: r.line, text: norm(r.text) });
      else if (!COMMENT.test(r.text) && /[\p{L}\p{N}]/u.test(r.text)) other.push(r); // 只剩括号、标点的行（});）不算
    }
    if (other.length) items.push({ kind: 'test-change', file: d.old, line: other[0].line, text: `删改原有测试内容 ${other.length} 行，第一行：${norm(other[0].text)}` });
    for (const a of d.added) if (SKIP.test(a.text) || NARROW.test(a.text)) items.push({ kind: 'skip', file, line: a.line, text: norm(a.text) });
  }
  return items;
}

// scripts/hooks.json（共用钩子的仓库设置）：关掉规则检查、缩小检查范围、换掉推送前测试，都算削弱检查，要送审。
// 按生效值比（没写的键取默认值）：清单类的键，往哪个方向改算削弱见 WEAKEN（多跳过的目录、少扫的目录）；其他键改了就算
function hooksConfig(git, rev) {
  try { return JSON.parse(git('show', `${rev}:${HOOKS_JSON}`)); } catch { return {}; }
}
const WEAKEN = { off: 'add', skipDirs: 'add', allowedDeps: 'add', mobileOk: 'add', scan: 'remove', scanSh: 'remove', exts: 'remove' };
export function ruleChanges(git, base, head, files) {
  if (!files.some(f => f.path === HOOKS_JSON || f.old === HOOKS_JSON)) return [];
  const [before, after] = [hooksConfig(git, base), hooksConfig(git, head)];
  const item = text => ({ kind: 'rule-off', file: HOOKS_JSON, line: 0, text });
  const items = [];
  if (before.checkRules !== false && after.checkRules === false) items.push(item('关掉了规则检查：全部规则检查'));
  else if (after.checkRules !== false) {
    const eff = c => ({ ...DEFAULTS.checkRules, ...(c.checkRules && typeof c.checkRules === 'object' ? c.checkRules : {}) });
    const [b, a] = [eff(before), eff(after)];
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (key === '说明' || JSON.stringify(b[key]) === JSON.stringify(a[key])) continue;
      const dir = WEAKEN[key];
      if (dir && Array.isArray(b[key]) && Array.isArray(a[key])) {
        const moved = dir === 'add' ? a[key].filter(x => !b[key].includes(x)) : b[key].filter(x => !a[key].includes(x));
        if (moved.length) items.push(item(key === 'off' ? `关掉了规则检查：${moved.join('、')}` : `规则检查的 ${key} ${dir === 'add' ? '加了' : '去掉了'}：${moved.join('、')}`));
      } else items.push(item(`规则检查的 ${key} 从 ${JSON.stringify(b[key])} 改成 ${JSON.stringify(a[key])}`));
    }
  }
  if ((before.prePushTests ?? null) !== (after.prePushTests ?? null))
    items.push(item(`推送前测试从 ${JSON.stringify(before.prePushTests ?? '默认')} 改成 ${JSON.stringify(after.prePushTests ?? '默认')}`));
  return items;
}

// 决定跑哪些测试、怎么跑的地方被改了（#214 第 2 轮 P1-07）：CI 工作流、测试框架配置的原有文件被改或删；
// package.json 里原有的脚本被改或删；pyproject.toml 的 [tool.pytest…] 段变了。新加的不算（不削弱原有检查）
const TEST_CONFIG = /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|(?:jest|vitest|playwright|karma|cypress|ava|nyc)\.config\.\w+|\.mocharc(?:\.\w+)?|\.c8rc(?:\.json)?|pytest\.ini|tox\.ini|setup\.cfg|noxfile\.py|conftest\.py)$/;
const showAt = (git, rev, file) => { try { return git('show', `${rev}:${file}`); } catch { return null; } };
export function infraChanges(git, base, head, files) {
  const items = [];
  for (const f of files) {
    const file = f.old || f.path;
    if (!f.old) continue;
    const gone = f.status === '删除';
    const item = text => items.push({ kind: 'test-infra', file, line: 0, text });
    if (TEST_CONFIG.test(file) && !isTestAsset(file)) item(gone ? '测试或 CI 配置被删除' : f.path !== f.old ? `测试或 CI 配置改名成 ${f.path}` : '测试或 CI 配置被修改');
    else if (path.basename(file) === 'package.json') {
      const scripts = rev => { try { return JSON.parse(showAt(git, rev, rev === base ? f.old : f.path) ?? '{}').scripts || {}; } catch { return {}; } };
      const [b, a] = [scripts(base), gone ? {} : scripts(head)];
      const changed = Object.keys(b).filter(k => a[k] !== b[k]);
      if (changed.length) item(`package.json 原有脚本被改或删：${changed.join('、')}`);
    } else if (path.basename(file) === 'pyproject.toml') {
      const pytest = text => (String(text ?? '').match(/^\[tool\.pytest[^\]]*\][\s\S]*?(?=^\[(?!tool\.pytest)|(?![\s\S]))/gm) || []).join('\n').trim();
      const [b, a] = [pytest(showAt(git, base, f.old)), gone ? '' : pytest(showAt(git, head, f.path))];
      if (b && b !== a) item('pyproject.toml 的 pytest 设置被改');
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
    if (!isCode(f.old) || isTest(f.old) || isTest(f.path) || (f.deleted ?? 0) < min) continue;
    if (f.old.split('/').some(p => skipDirs.includes(p))) continue;
    if (covered(git, base, head, f)) continue;
    const w = waiverFor(list, f.path) || waiverFor(list, f.old);
    out.push({ file: f.path, deleted: f.deleted, waived: w ? w.reason || '（没写原因）' : null });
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
  return hits.split('\n').map(l => l.slice(at.length + 1)).filter(p => p && p !== f.old && isTest(p))
    .some(p => { try { return refersTo(git('show', `${at}:${p}`), f.old, p); } catch { return false; } });
}

// 测试文件 from（仓库里的路径）有没有引用代码文件 file。注释、用例描述里提到名字不算；
// 按引用的真实路径认，别的目录里同名的模块不算（#214 第 2 轮 P1-05）。认不准的写法不算有保护，宁可拦错
const SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])([^'"`\n]+)\1/g;
const noExt = p => p.slice(0, p.length - path.posix.extname(p).length);
const tail = (p, n) => p.split('/').slice(-n).join('/');
export function refersTo(text, file, from) {
  const ext = path.extname(file);
  const lines = text.split('\n').filter(l => !COMMENT.test(l));
  const dir = path.posix.dirname(file);
  if (JS_EXTS.has(ext)) {
    const index = path.basename(file, ext) === 'index'; // index.js 认的是目录：'./src'、'./src/index.js'
    const want = new Set([noExt(file), ...(index ? [dir] : [])]);
    const hit = spec => {
      if (spec.startsWith('.')) return want.has(noExt(path.posix.join(path.posix.dirname(from), spec))) || want.has(path.posix.join(path.posix.dirname(from), spec));
      // 别名、包路径（@/billing/price）：至少对上「上一级目录/文件名」两段
      return [...want].some(w => w.includes('/') && (noExt(spec) === w || noExt(spec).endsWith(`/${tail(w, 2)}`)));
    };
    const imports = lines.some(l => [...l.matchAll(SPEC)].some(m => hit(m[2])));
    // 也认带扩展名的路径字面量：按路径起子进程跑它的测试（path.join(ROOT, 'tools', 'x.mjs')）。同一行里还要有上一级目录名，
    // 免得别处同名文件也算；不带扩展名的名字（describe('x')）不算
    const q = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const literal = new RegExp(`[/'"\`]${q(path.basename(file))}['"\`]`);
    const parent = dir === '.' ? null : new RegExp(`[/'"\`]${q(path.posix.basename(dir))}[/'"\`]`);
    return imports || lines.some(l => literal.test(l) && (!parent || parent.test(l)));
  }
  if (ext === '.py') {
    const mod = noExt(file).split('/');
    const fromDir = path.posix.dirname(from);
    const hit = name => {
      const dots = name.match(/^\.*/)[0].length;
      if (dots) { // 相对导入：from .price import x、from ..shop.price import x
        const up = fromDir.split('/').slice(0, fromDir === '.' ? 0 : fromDir.split('/').length - (dots - 1));
        return [...up, ...name.slice(dots).split('.').filter(Boolean)].join('/') === noExt(file);
      }
      const parts = name.split('.');
      if (parts.length > mod.length || parts.join('/') !== mod.slice(-parts.length).join('/')) return false;
      // 只写了一段（import price）：测试要在这个模块所在目录或它的子目录里（同目录或 tests/ 子目录，靠 sys.path 导入）
      return parts.length >= 2 || dir === '.' || fromDir === dir || fromDir.startsWith(`${dir}/`);
    };
    return lines.some(l => {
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

// 审查结论算不算数：要有审查方，且审查方不是写代码的那一家（author 记的是送审时所在的工具；没记的是人在终端里送的）
export const validVerdict = v => Boolean(v && v.reviewer && v.reviewer !== v.author);

// 送审结论：verdicts.jsonl 每行一条 { key, verdict: 通过|不通过, reason, reviewer, at, ... }，同一项以最后一条为准
export function readVerdicts(dir = guardDir()) {
  const map = new Map();
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    try { const v = JSON.parse(line); if (v.key) map.set(v.key, v); } catch {}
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
    const v = r.verdict ? `${r.verdict.verdict}（${r.verdict.reviewer}）：${r.verdict.reason}` : '**未审**';
    lines.push(`- ${code(`${r.file}${r.line ? `:${r.line}` : ''}`)} ${KIND[r.kind]}：${code(r.text.slice(0, 160))} — 审查：${v}`);
  }
  if (a.review.length > ITEM_ROWS) lines.push(`- 另有 ${a.review.length - ITEM_ROWS} 项，见 \`tools/change-review.mjs report\``);
  lines.push('', '#### 没有测试保护的结构改动', '');
  if (!a.untested.length) lines.push('- 无。');
  for (const u of a.untested) lines.push(`- ${code(u.file)} 删改 ${u.deleted} 行，改之前没有测试提到它：${u.waived ? `申明无法测试（${u.waived}），已转入上一栏送审` : '**拦下**，先单独提交一组记录现有行为的测试再改'}`);
  lines.push('', `结论：${conclusion(a)}`, END);
  return lines.join('\n');
}

export function parseBlock(body) {
  const text = String(body || '');
  const m = text.match(BEGIN);
  if (!m || !text.includes(END, m.index)) return null;
  const attrs = Object.fromEntries([...m[1].matchAll(/(\w+)=(\S+)/g)].map(x => [x[1], x[2]]));
  return { head: attrs.head || '', status: attrs.status || '', text: text.slice(m.index, text.indexOf(END, m.index) + END.length) };
}

// 把块写进 PR 正文：已有就原地换掉，没有就接在最后
export function upsertBlock(body, block) {
  const old = parseBlock(body);
  const text = String(body || '');
  return old ? text.replace(old.text, () => block) : `${text.trimEnd()}${text.trim() ? '\n\n' : ''}${block}\n`;
}

// 合并前核对 PR（hooks/guard-git.mjs 和数字分身的合并执行器用）。不信 PR 正文写的结论：在本地仓库 dir 里按 PR 的真实基线
// （baseRefOid 和 PR 版本的共同提交）和当前版本 headRefOid 重算一遍，审查结论从本机记录里现读。正文里的清单只要求在、
// 而且和按当前版本重新生成的一字不差（给人看的清单不能手写）。只动文档的不要求。pr：{ repo, number, body, headRefOid, baseRefOid, baseRefName }。
// 返回 null（放行）或拒绝的原因
export function mergeCheck({ dir, pr, verdicts = readVerdicts() }) {
  const how = '在这个 PR 的分支上跑 node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs pr（有未审的项先跑同目录的 review）';
  if (!/^[0-9a-f]{40}$/.test(String(pr?.headRefOid)) || !/^[0-9a-f]{40}$/.test(String(pr?.baseRefOid))) return '读不到 PR 的基线和当前版本，没法核对改动';
  const git = gitIn(dir);
  const local = repoId(git, dir);
  if (pr.repo && local.toLowerCase() !== String(pr.repo).toLowerCase()) return `本地目录 ${dir} 是 ${local} 的，不是 PR 所在的 ${pr.repo}，没法核对改动`;
  const has = oid => { try { git('cat-file', '-e', `${oid}^{commit}`); return true; } catch { return false; } };
  // 取对象限 10 秒：卡住的 fetch 会让钩子被宿主超时杀掉，那时命令照常执行（#214 第 2 轮 P2-04）
  const fetch = ref => { try { execFileSync('git', ['fetch', '-q', '--no-tags', 'origin', ref], { cwd: dir, stdio: 'ignore', timeout: 10000 }); } catch {} };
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
  if (block.head !== pr.headRefOid) return `PR 正文的改动清单是旧版本（${block.head.slice(0, 7) || '没写版本'}）生成的，PR 现在是 ${pr.headRefOid.slice(0, 7)}。${how}`;
  // 整块要和按当前版本、当前审查结论重新生成的一字不差：手写或改过的清单、生成后又有新审查结论的，都要重新生成（#214 第 2 轮 P2-07）
  const tidy = t => t.replace(/\r\n/g, '\n').split('\n').map(l => l.trimEnd()).join('\n').trim();
  if (tidy(block.text) !== tidy(renderBlock(a))) return `PR 正文的改动清单和按当前版本重新生成的不一致（被改过，或生成之后又有了新的审查结论）。${how}`;
  return null;
}

// 命令行（数字分身 hermes/scripts/merge_act.py 合并前调用，它不在 Claude / Codex 的钩子里）：
//   node change-guard.mjs merge-check --dir <本地仓库目录> < PR.json
// PR.json：gh pr view --json number,body,headRefOid,baseRefOid,baseRefName 的输出，另加 repo（owner/name）。
// 退出码：0 可以合并；1 不能合并，原因打在标准输出；2 用法或输入不对（调用方按不能合并处理）
if (isEntry(import.meta.url)) {
  let code = 2;
  try {
    const [cmd, flag, dir, ...extra] = process.argv.slice(2);
    if (cmd !== 'merge-check' || flag !== '--dir' || !dir || extra.length) throw new Error('用法：node change-guard.mjs merge-check --dir <本地仓库目录> < PR.json');
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    const reason = mergeCheck({ dir, pr: p });
    logEvent({ event: reason ? 'merge-denied' : 'merge-checked', via: 'merge-check', repo: p.repo, pr: p.number, head: p.headRefOid });
    if (reason) process.stdout.write(`${reason}\n`);
    code = reason ? 1 : 0;
  } catch (err) {
    process.stderr.write(`change-guard merge-check：${err.message}\n`);
  }
  process.exitCode = code;
}
