// 改代码的机器兜底（全局规则第 3 节「代码库归你」，agent-kit#210）：AI 可以放手重构，改坏已有功能由检查拦下，
// 不靠闯祸的一方自己报告，也不靠常浩审代码。这里只做分析，各处共用：
// - 推送前（pre-push.mjs → check-rules.mjs 的 untested 规则）：没有测试保护的已有代码，不许大改结构；
// - 推送前提示、合并前核对（hooks/guard-git.mjs）：认出改变了已有行为的地方；
// - tools/change-review.mjs：把这些地方送另一家模型审，把改动清单写进 PR 正文。
//
// 两种结论，都只看已提交的内容（base..head），工作区里没提交的不算：
// 1. 改变了已有行为（behavior）：原有测试文件被删；测试里的断言或用例被删改（同样的行在别的测试里原样出现、只是挪了位置的不算）；
//    测试里新加跳过标记；快照被改。测试是已有行为的记录，动它就是改行为。
// 2. 没有测试保护的结构改动（untested）：一个已有代码文件在本分支删改了 UNTESTED_MIN 行及以上，而它在本分支第一次被改之前，
//    仓库里没有任何测试文件提到它（按文件名认）。要先单独提交一组记录现有行为的测试，再动结构；
//    确实没法测的（界面、外部系统），在提交正文写一行「无法测试：<路径> <原因>」，不拦，转成必须送审的一项。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isEntry, stateDir } from '../hooks/lib/common.mjs';

export const UNTESTED_MIN = 20;
// 认得的代码文件（不止 JS：各仓库技术栈不同，Python、Go、Swift、shell 都有）
export const CODE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.svelte', '.py', '.go', '.rb', '.rs', '.swift', '.kt', '.java', '.sh', '.bash', '.zsh', '.bats'];
// 测试文件：tests/、test/、__tests__/、spec/ 目录下的，或按各语言习惯命名的；快照目录单算
export const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rb)$|\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$|\.bats$/;
const SNAPSHOT = /(?:^|\/)__snapshots__\/|\.snap$/;
// 断言和用例声明：node:test / assert、Jest / Vitest、pytest / unittest、Go、XCTest、bats
const ASSERT = /\bassert\w*\s*[.(]|\bexpect\s*\(|\.(?:not\.)?to(?!String|Fixed|LowerCase|UpperCase|ISOString|JSON|Locale|Precision|Sorted|Reversed|Spliced|Array)[A-Z]\w*\s*\(|\.to\.(?:be|equal|eql|have|deep|include|match|throw|not)\b|\.should\b|\bself\.assert\w*\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail)\w*\s*\(|\bXCTAssert\w*\s*\(|\bassert\s|\[\s*"?\$status"?\s*-eq/;
const CASE = /^\s*(?:(?:test|it|describe|suite)(?:\.\w+)?\s*\(|(?:async\s+)?def\s+test_\w*|func\s+Test\w*\s*\(|func\s+test\w*\s*\(|@test\s)/;
const SKIP = /\b(?:test|it|describe|suite)\.(?:skip|todo)\s*\(|\bx(?:it|describe|test)\s*\(|\{\s*skip\s*:\s*(?!false)|@pytest\.mark\.(?:skip|xfail)|@unittest\.skip|\bt\.Skip\w*\s*\(|\bskip\s+["']|\bXCTSkip/;
const WAIVER = /^\s*无法测试[：:]\s*(\S+)\s*(.*)$/;
// 太泛的文件名用上一级目录名去认（index.js 认成它所在目录的名字）
const GENERIC = new Set(['index', 'main', '__init__', 'mod', 'lib', 'app']);

const norm = s => s.trim().replace(/\s+/g, ' ');
export const isTest = file => SNAPSHOT.test(file) || (TEST_FILE.test(file) && CODE_EXTS.includes(path.extname(file)));
export const isSnapshot = file => SNAPSHOT.test(file);
export const isCode = file => CODE_EXTS.includes(path.extname(file));

export const gitIn = root => (...args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });

// 本分支相对 origin/<主分支> 的起点。没有远端主分支、还没有提交：null；有却找不到共同提交（浅克隆）：undefined
export function branchBase(git, main = 'main') {
  for (const ref of [`origin/${main}^{commit}`, 'HEAD^{commit}']) {
    try { git('rev-parse', '--verify', '--quiet', ref); } catch { return null; }
  }
  try { return git('merge-base', `origin/${main}`, 'HEAD').trim(); } catch { return undefined; }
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

// 改变了已有行为的地方。返回 [{ kind, file, line, text }]，kind：deleted-test | assertion | skip | snapshot
export function behaviorChanges(git, base, head, files = changedFiles(git, base, head)) {
  const tests = files.filter(f => isTest(f.old || f.path) || (f.path && isTest(f.path)));
  if (!tests.length) return [];
  const diffs = diffOf(git, base, head, [...new Set(tests.flatMap(f => [f.old, f.path].filter(Boolean)))]);
  // 挪了位置的不算：删掉的行在测试文件新加的行里原样出现（忽略缩进和多余空格），就当是挪走了
  const moved = new Map();
  for (const d of diffs) for (const a of d.added) moved.set(norm(a.text), (moved.get(norm(a.text)) || 0) + 1);
  const items = [];
  for (const d of diffs) {
    const file = d.path || d.old;
    if (!d.path && d.old) {
      const n = d.removed.filter(r => ASSERT.test(r.text) || CASE.test(r.text)).length;
      const movedAll = d.removed.every(r => !norm(r.text) || moved.get(norm(r.text)));
      if (!movedAll || !d.removed.length) items.push({ kind: 'deleted-test', file: d.old, line: 0, text: `删除测试文件（含 ${n} 条断言或用例）` });
      continue;
    }
    if (isSnapshot(file)) {
      const changed = d.removed.filter(r => norm(r.text) && !moved.get(norm(r.text)));
      if (changed.length) items.push({ kind: 'snapshot', file, line: changed[0].line, text: `快照改了 ${changed.length} 行` });
      continue;
    }
    for (const r of d.removed) {
      if (!(ASSERT.test(r.text) || CASE.test(r.text))) continue;
      const k = norm(r.text);
      if (moved.get(k)) { moved.set(k, moved.get(k) - 1); continue; }
      items.push({ kind: 'assertion', file: d.old || file, line: r.line, text: k });
    }
    // 新加跳过只查原有的测试文件：新建的测试文件谈不上改已有行为
    if (d.old) for (const a of d.added) if (SKIP.test(a.text)) items.push({ kind: 'skip', file, line: a.line, text: norm(a.text) });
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

// 这个文件在本分支第一次被改之前，仓库里有没有测试文件提到它
function covered(git, base, head, f) {
  const first = git('rev-list', '--reverse', '--no-merges', `${base}..${head}`, '--', ...new Set([f.old, f.path])).split('\n').filter(Boolean)[0];
  const at = first ? `${first}^` : base;
  let hits = '';
  try { hits = git('grep', '-l', '-w', '-F', '-e', probeName(f.old), at, '--'); } catch { return false; } // 没有命中时 git grep 退出 1
  return hits.split('\n').map(l => l.slice(at.length + 1)).some(p => p && p !== f.old && isTest(p));
}

// ---- 结论记在哪、送审结果怎么认 ----

export const guardDir = (env = process.env) => path.join(stateDir(env), 'change-guard');

// 每一项的指纹：仓库、分支、种类、文件、内容。行号不算（前面加几行就会变）
export function itemKey(repo, branch, item) {
  return crypto.createHash('sha1').update([repo, branch, item.kind, item.file, item.text].join('\0')).digest('hex').slice(0, 16);
}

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
  const review = [
    ...behavior,
    ...untested.filter(u => u.waived).map(u => ({ kind: 'waived', file: u.file, line: 0, text: `删改 ${u.deleted} 行、没有测试保护，申明无法测试：${u.waived}` })),
  ].map(item => {
    const key = itemKey(repo, branch, item);
    return { ...item, key, verdict: verdicts.get(key) || null };
  });
  const blocked = untested.filter(u => !u.waived);
  const pending = review.filter(r => !r.verdict);
  const failed = review.filter(r => r.verdict && r.verdict.verdict !== '通过');
  return { repo, branch, base: git('rev-parse', from).trim(), head: to, files, behavior, untested, review, blocked, pending, failed, ok: !blocked.length && !pending.length && !failed.length };
}

// ---- PR 正文里的改动清单（脚本生成，AI 不手写） ----

const BEGIN = /<!-- change-guard:begin ([^>]*)-->/;
const END = '<!-- change-guard:end -->';
const FILE_ROWS = 150;
const ITEM_ROWS = 60;
const code = s => `\`${String(s).replace(/`/g, "'")}\``;
const KIND = { 'deleted-test': '测试文件被删', assertion: '断言或用例被删改', skip: '新加跳过', snapshot: '快照被改', waived: '申明无法测试' };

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
  lines.push('', '#### 改变了已有行为（机器识别，须另一家模型审过）', '');
  if (!a.review.length) lines.push('- 无：没有删改原有测试、断言、快照，也没有申明无法测试的改动。');
  for (const r of a.review.slice(0, ITEM_ROWS)) {
    const v = r.verdict ? `${r.verdict.verdict}（${r.verdict.reviewer}）：${r.verdict.reason}` : '**未审**';
    lines.push(`- ${code(`${r.file}${r.line ? `:${r.line}` : ''}`)} ${KIND[r.kind]}：${code(r.text.slice(0, 160))} — 审查：${v}`);
  }
  if (a.review.length > ITEM_ROWS) lines.push(`- 另有 ${a.review.length - ITEM_ROWS} 项，见 \`tools/change-review.mjs report\``);
  lines.push('', '#### 没有测试保护的结构改动', '');
  if (!a.untested.length) lines.push('- 无。');
  for (const u of a.untested) lines.push(`- ${code(u.file)} 删改 ${u.deleted} 行，改之前没有测试提到它：${u.waived ? `申明无法测试（${u.waived}），已转入上一栏送审` : '**拦下**，先单独提交一组记录现有行为的测试再改'}`);
  lines.push('', `结论：${a.ok ? '可以合并' : '不能合并'}${a.ok ? '' : `（${[a.blocked.length && `${a.blocked.length} 处没测试保护`, a.pending.length && `${a.pending.length} 项未审`, a.failed.length && `${a.failed.length} 项审查不通过`].filter(Boolean).join('，')}）`}`, END);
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

// 合并前核对 PR（hooks/guard-git.mjs 和数字分身的合并执行器用）：files 是 PR 改到的文件名，changedFiles 是 GitHub
// 报的改动文件总数。只动文档、没有代码和测试的 PR 不要求；gh 最多列 100 个文件，没列全时不能据此判「只动文档」。
// 返回 null（放行）或拒绝的原因
export function mergeProblem({ body, headRefOid, files, changedFiles }) {
  const listed = !(changedFiles > files.length);
  if (listed && !files.some(f => isCode(f) || isTest(f) || isSnapshot(f))) return null;
  const block = parseBlock(body);
  const how = '在这个 PR 的分支上跑 node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs pr（有未审的项先跑同目录的 review）';
  if (!block) return `PR 正文没有脚本生成的改动清单。${how}`;
  if (block.head !== headRefOid) return `PR 正文的改动清单是旧版本（${block.head.slice(0, 7) || '没写版本'}）生成的，PR 现在是 ${String(headRefOid).slice(0, 7)}。${how}`;
  if (block.status !== 'ok') {
    const verdict = (block.text.match(/结论：(.*)/) || [])[1] || '不能合并';
    return `改动清单的结论是「${verdict}」：没有测试保护的结构改动要先补测试，改变了已有行为的项要另一家模型审过且通过。${how}`;
  }
  return null;
}

// 命令行（数字分身 hermes/scripts/merge_act.py 合并前调用，它不在 Claude / Codex 的钩子里）：
//   node change-guard.mjs merge-check < PR.json
// PR.json 是 gh pr view --json body,headRefOid,files,changedFiles 的输出。退出码：0 可以合并；1 不能合并，原因打在标准输出；
// 2 用法或输入不对
if (isEntry(import.meta.url)) {
  let code = 2;
  try {
    if (process.argv[2] !== 'merge-check' || process.argv.length !== 3) throw new Error('用法：node change-guard.mjs merge-check < PR.json');
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (typeof p?.headRefOid !== 'string' || !Array.isArray(p.files)) throw new Error('输入要有 headRefOid 和 files（gh pr view --json body,headRefOid,files,changedFiles）');
    const files = p.files.map(f => (typeof f === 'string' ? f : f?.path)).filter(Boolean);
    const reason = mergeProblem({ body: p.body, headRefOid: p.headRefOid, files, changedFiles: p.changedFiles });
    logEvent({ event: reason ? 'merge-denied' : 'merge-checked', via: 'merge-check', repo: p.repo, pr: p.number, head: p.headRefOid });
    if (reason) process.stdout.write(`${reason}\n`);
    code = reason ? 1 : 0;
  } catch (err) {
    process.stderr.write(`change-guard merge-check：${err.message}\n`);
  }
  process.exitCode = code;
}
