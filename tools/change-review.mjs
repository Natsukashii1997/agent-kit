#!/usr/bin/env node
// 改代码的机器兜底（agent-kit#210）的两个动作，在要合并的分支所在的仓库里跑：
//   node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs report   打印本分支的改动清单（不联网、不写东西）
//   node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs review   把动了原有测试或检查、还没审过的项送另一家模型审
//       选项：--reviewer codex|claude（默认：Claude 写的交 Codex，Codex 写的交 Claude；指定成写代码的那一家会被拒）；--timeout <分钟>，默认 20
//       交 Codex 审用 gpt-6.3-astra、high 强度（codex-worker.mjs 的 REVIEW_MODEL / REVIEW_EFFORT）
//   node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs pr       把改动清单写进当前分支 PR 的正文（原地刷新）
//   node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs pause --reason <为什么>   暂停跨模型审核：不送 Codex，改由另开的只读 Claude 审
//   node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs resume   恢复跨模型审核（暂停和恢复都只在常浩明确说了才跑）
// 暂停期间（agent-kit#311）：同一家审的结论写明「同一家模型审」，恢复后作废、没合并的重新送审；Codex 判过不通过的，代码没变不能由 Claude 改判。
// 判定都在 git-hooks/change-guard.mjs。合并前 hooks/guard-git.mjs 和合并执行器按 PR 的真实版本重算，不信正文写的结论；
// 审查结论绑在整个改动的摘要上，改动再变（实现或测试又改了）就要重审。
// 送审在状态目录 change-guard/worktrees/ 下临时开一个工作树给审查方读，审完删掉；审查方改了文件、提交了，这次结论作废。
// 结论记在 change-guard/verdicts.jsonl，审查原文留在 change-guard/reviews/。审查时间几分钟，放后台跑。
// 退出码：0 可以合并 / 都审过通过；1 还有拦下、未审或不通过的项；2 参数或环境不对。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAUSE_FILE, isEntry, parseJson, readPause } from '../hooks/lib/common.mjs';
import { REVIEW_MODEL, REVIEW_EFFORT } from './codex-worker.mjs';
import { KIND, analyze, gitIn, guardDir, itemKey, logEvent, readVerdicts, renderBlock, upsertBlock, validVerdict } from '../git-hooks/change-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 写代码的是哪一家：在 Claude Code 里跑（CLAUDECODE=1）是 claude；在 Codex 里跑（有 CODEX_ 开头的环境变量，CODEX_HOME 除外）是 codex；
// 都不是（人在终端里跑）返回 null
export function authorOf(env = process.env) {
  if (env.CLAUDECODE === '1') return 'claude';
  if (Object.keys(env).some(k => k.startsWith('CODEX_') && k !== 'CODEX_HOME')) return 'codex';
  return null;
}

// 谁来审：和写代码的不是同一家；跨模型审核暂停期间一律交 Claude
export function pickReviewer(env = process.env, flag = null, pause = null) {
  if (flag) return flag;
  if (pause) return 'claude';
  return authorOf(env) === 'codex' ? 'claude' : 'codex';
}

export function reviewPrompt(a, items, log, sameModel = false) {
  return [
    '你是独立审查方，只读不改：不要修改任何文件，不要提交。',
    ...(sameModel ? ['写这次改动的也是 Claude，你是另开的会话，没有参与写。同一家模型容易漏看同样的问题：每一项都自己读代码核对，不要因为提交说明讲得通就放行，拿不准的判不通过。'] : []),
    `仓库 ${a.repo}，分支 ${a.branch}，本次改动从 ${a.base} 到 ${a.head}。可以用 git diff ${a.base} ${a.head}、git log ${a.base}..${a.head} 看完整改动。`,
    '全量测试由 CI 跑，这里以读代码为准。要实际验证的，只跑和这几项有关的单条用例，不跑整个测试文件或整套测试：机器忙时会跑到超时，这次审查就作废了。没跑就在那一项的理由里写没跑；读代码和单条用例都确认不了的，判不通过。',
    '',
    '下面每一项是机器认出来的「动了原有测试或检查」：原有测试的断言或用例被删改、原有测试的其他内容或测试数据被删改、测试文件被删、新加跳过或缩小测试范围（.only、提前返回、整个模块跳过）、快照被改、关掉或缩小了规则检查、换了推送前测试、改了 CI 或测试框架配置，或者作者申明「无法测试」、没有测试保护的改动。逐项判断：',
    '- 通过：是这次改动有意的行为变化，和提交说明写的目的一致、改法合理；或者只是测试写法调整，实际校验的行为没有变弱。',
    '- 不通过：疑似改坏了原有功能；为了让测试通过而放宽或删掉断言；「无法测试」的理由不成立，或者改动超出了最小改动。',
    '',
    '提交说明：',
    log.trim() || '（没有）',
    '',
    '要审的项：',
    ...items.map((r, i) => `${i + 1}. 〔${KIND[r.kind]}〕${r.file}${r.line ? `:${r.line}` : ''}：${r.text}`),
    '',
    '回复格式（只认这个）：每项一行「编号 通过|不通过 一句理由」，例如「1 通过 需求要求价格打九折，提交说明写明了」。',
  ].join('\n');
}

// 从审查回复里读出每项的结论；没给结论的项按「不通过」算
export function parseVerdicts(text, n) {
  const got = new Map();
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(?:[-*]\s*)?(?:第\s*)?(\d+)\s*(?:项)?\s*[.、:：)）]?\s*[〔[【]?(不通过|通过)[〕\]】]?[\s：:，,。-]*(.*)$/);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= n && !got.has(Number(m[1]))) got.set(Number(m[1]), { verdict: m[2], reason: m[3].trim() || '（没写理由）' });
  }
  return Array.from({ length: n }, (_, i) => got.get(i + 1) || { verdict: '不通过', reason: '审查回复里没有这一项的结论' });
}

// 送 Codex 审查时交给 codex-worker 的参数：模型和强度用审查专用的默认值（agent-kit#282），不用派写代码的那组
export const codexReviewArgs = ({ out, timeoutMin, dir }) => ['--out', out, '--timeout', String(timeoutMin), '--model', REVIEW_MODEL, '--effort', REVIEW_EFFORT, dir, '-'];

// 真正调审查方：结果写进 out 文件。返回 { ok, error }
function runReviewer({ reviewer, dir, prompt, out, timeoutMin }) {
  if (reviewer === 'codex') {
    const r = spawnSync(process.execPath, [path.join(HERE, 'codex-worker.mjs'), ...codexReviewArgs({ out, timeoutMin, dir })], { input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? { ok: true } : { ok: false, error: `codex-worker 退出码 ${r.status}：${(r.stderr || '').trim().split('\n').slice(-3).join(' / ')}` };
  }
  const r = spawnSync('claude', ['-p', '--output-format', 'text', '--permission-mode', 'plan', '--allowedTools', 'Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'], { cwd: dir, input: prompt, encoding: 'utf8', timeout: timeoutMin * 60000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, error: `claude 退出码 ${r.status}${r.error ? `（${r.error.message}）` : ''}：${(r.stderr || '').trim().split('\n').slice(-3).join(' / ')}` };
  fs.writeFileSync(out, r.stdout);
  return { ok: true };
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');

// 这一项最近一次跨模型审查的结论，是「不通过」且代码没变就返回它。判断代码没变：用当前改动的摘要重算那条记录的指纹，对得上才算。
// 「申明无法测试」的指纹带着提交说明里的理由，只改理由也会变，所以这一类按文件找，不要求理由一样
function crossFail(dir, a, r) {
  let last = null;
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    const v = parseJson(line);
    if (!v?.key || v.pause || !validVerdict(v)) continue;
    const waived = r.kind === 'waived' && v.repo === a.repo && v.item?.kind === 'waived' && v.item.file === r.file && v.key === itemKey(v.repo, v.item, a.digest);
    if (v.key === r.key || waived) last = v;
  }
  return last && last.verdict !== '通过' ? last : null;
}

// 送审。run 可以换成桩（测试用）
export function review(root, { env = process.env, reviewer: asked, timeoutMin = 20, dir = guardDir(), run = runReviewer, log = console } = {}) {
  const author = authorOf(env);
  const pause = readPause(dir);
  const reviewer = asked ?? pickReviewer(env, null, pause);
  if (pause && reviewer === 'codex') return fail(log, `跨模型审核从 ${pause.since} 起暂停，不送 Codex：去掉 --reviewer；恢复要常浩说了再跑 resume`);
  if (!pause && reviewer === author) return fail(log, `不能让写代码的 ${author} 自己审：去掉 --reviewer，或换成另一家`);
  // 暂停期间 Claude 审的，除非认得出是 Codex 写的，一律按同一家算：在终端里跑认不出写代码的是谁，不能因此漏掉标记
  const sameModel = Boolean(pause) && author !== 'codex';
  const a = analyze(root, { verdicts: readVerdicts(dir) });
  if (a.error) return fail(log, a.error);
  const items = a.review.filter(r => r.verdict?.verdict !== '通过');
  if (!items.length) {
    log.log(a.review.length ? `动了原有测试或检查的 ${a.review.length} 项都已审过通过` : '没有动原有测试或检查的项，不用送审');
    return 0;
  }
  // 另一家判过不通过的，代码没变就不能由同一家改判
  const held = () => {
    const bad = sameModel ? items.flatMap(r => { const v = crossFail(dir, a, r); return v ? [{ r, v }] : []; }) : [];
    return bad.length ? `${bad.length} 项已由 ${bad[0].v.reviewer} 判不通过，代码没变，不能由同一家模型改判：先改代码再送审，或等跨模型审核恢复。${bad.map(({ r, v }) => `${r.file}${r.line ? `:${r.line}` : ''}（${v.reason}）`).join('；')}` : '';
  };
  const before = held();
  if (before) return fail(log, before);
  const git = gitIn(root);
  const id = `${stamp()}-${process.pid}`;
  const wt = path.join(dir, 'worktrees', id);
  const branch = `change-review/${id}`;
  const out = path.join(dir, 'reviews', `${id}-${a.repo.replace(/\//g, '_')}.md`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  git('worktree', 'add', '-q', '-b', branch, wt, a.head);
  // 仓库开着 worktreeConfig 时，git 会把当前工作树的 config.worktree 抄给新工作树（Claude Code 开的工作树里都有一份）。
  // 审查用的临时工作树不该带写代码一方的单独配置，codex-worker 见到它也会拒绝派活，所以去掉。
  fs.rmSync(path.join(gitIn(wt)('rev-parse', '--absolute-git-dir').trim(), 'config.worktree'), { force: true });
  let res;
  try {
    log.log(`把 ${items.length} 项交给${sameModel ? '另开的' : ''} ${reviewer} 审（几分钟）……`);
    res = run({ reviewer, dir: wt, prompt: reviewPrompt(a, items, git('log', '--format=%h %s%n%n%b', `${a.base}..${a.head}`), sameModel), out, timeoutMin });
    // 审查方只许读：改了文件或提交，这次结论作废
    if (res.ok) {
      const w = gitIn(wt);
      if (w('status', '--porcelain').trim() || w('rev-parse', 'HEAD').trim() !== a.head) res = { ok: false, error: '审查方改了工作树里的文件或提交，这次结论作废' };
    }
  } finally {
    try { git('worktree', 'remove', '--force', wt); } catch {}
    try { git('branch', '-D', branch); } catch {}
  }
  // 审的这几分钟里，暂停前送出去的那次审查可能刚写进「不通过」：写结论前再查一次
  const during = res.ok ? held() : '';
  if (during) res = { ok: false, error: during };
  if (!res.ok) {
    logEvent({ event: 'review-failed', repo: a.repo, branch: a.branch, head: a.head, reviewer, error: res.error }, dir);
    return fail(log, `送审没成：${res.error}`);
  }
  const text = fs.readFileSync(out, 'utf8');
  const verdicts = parseVerdicts(text, items.length);
  const at = new Date().toISOString();
  fs.appendFileSync(path.join(dir, 'verdicts.jsonl'), items.map((r, i) => `${JSON.stringify({ key: r.key, ...verdicts[i], reviewer, author, ...(sameModel ? { pause: pause.since } : {}), at, repo: a.repo, branch: a.branch, head: a.head, item: { kind: r.kind, file: r.file, line: r.line, text: r.text }, record: out })}\n`).join(''));
  const bad = verdicts.filter(v => v.verdict !== '通过').length;
  logEvent({ event: 'reviewed', repo: a.repo, branch: a.branch, head: a.head, reviewer, ...(sameModel ? { sameModel } : {}), items: items.length, failed: bad }, dir);
  items.forEach((r, i) => log.log(`${verdicts[i].verdict}  ${r.file}${r.line ? `:${r.line}` : ''} ${KIND[r.kind]}：${verdicts[i].reason}`));
  log.log(`审查原文：${out}`);
  if (bad) log.error(`${bad} 项不通过：恢复被改坏的行为，或者在提交说明里写清为什么要改，再重新送审`);
  return bad ? 1 : 0;
}

function fail(log, msg) {
  log.error(msg);
  return 2;
}

// 跨模型审核的开关（agent-kit#311）。只在常浩明确说了才跑；开、关都记进 events.jsonl
export function setPause(reason, { dir = guardDir(), log = console, now = new Date() } = {}) {
  const p = readPause(dir);
  if (p) return fail(log, `跨模型审核已经从 ${p.since} 起暂停（${p.reason}）`);
  const since = now.toISOString();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, PAUSE_FILE), `${JSON.stringify({ since, reason })}\n`);
  logEvent({ event: 'cross-review-paused', since, reason }, dir);
  log.log(`跨模型审核已暂停（${since}）：Claude 写的改动由另开的只读 Claude 审`);
  return 0;
}

export function clearPause({ dir = guardDir(), log = console } = {}) {
  const file = path.join(dir, PAUSE_FILE);
  if (!fs.existsSync(file)) { log.log('跨模型审核本来就开着'); return 0; }
  const since = readPause(dir)?.since ?? '（开关文件坏了，读不出时间）';
  fs.rmSync(file);
  logEvent({ event: 'cross-review-resumed', since }, dir);
  log.log(`跨模型审核已恢复：${since} 起由同一家模型审的结论不再算数，没合并的 PR 要重新送审`);
  return 0;
}

export function report(root, { dir = guardDir(), log = console } = {}) {
  const a = analyze(root, { verdicts: readVerdicts(dir) });
  if (a.error) return fail(log, a.error);
  log.log(renderBlock(a));
  return a.ok ? 0 : 1;
}

// 把清单写进当前分支 PR 的正文。gh 可以换成桩（测试用）
export function pr(root, { dir = guardDir(), log = console, gh = defaultGh(root) } = {}) {
  const git = gitIn(root);
  const local = git('rev-parse', 'HEAD').trim();
  const fields = 'number,body,headRefOid,baseRefOid,baseRefName';
  let p;
  try { p = JSON.parse(gh(['pr', 'view', '--json', fields])); } catch (err) {
    // 本地分支名和远端不一样时，gh 按分支名找不到：改按本地 HEAD 认，只认正好一个开着的 PR（#356）
    let same = [];
    try { same = JSON.parse(gh(['pr', 'list', '--state', 'open', '--limit', '100', '--json', fields])).filter(x => x.headRefOid === local); } catch {}
    if (same.length !== 1) return fail(log, `找不到当前分支的 PR（${String(err.stderr || err.message).trim().split('\n')[0]}）：先开 PR 再跑`);
    [p] = same;
  }
  if (local !== p.headRefOid) return fail(log, `本地 HEAD ${local.slice(0, 7)} 和 PR 的 ${String(p.headRefOid).slice(0, 7)} 不一致：先推送（或拉齐）再跑`);
  // 基线按 PR 自己的 baseRefOid 算（不按本地 origin/<分支名>：fork 的 origin 不是 PR 的目标仓库，本地引用也可能是旧的）
  const has = oid => { try { git('cat-file', '-e', `${oid}^{commit}`); return true; } catch { return false; } };
  if (!has(p.baseRefOid)) try { git('fetch', '-q', '--no-tags', 'origin', p.baseRefName ? `refs/heads/${p.baseRefName}` : p.baseRefOid); } catch {}
  if (!/^[0-9a-f]{40}$/.test(String(p.baseRefOid)) || !has(p.baseRefOid)) return fail(log, `本地取不到 PR 的基线 ${String(p.baseRefOid).slice(0, 7)}：先 git fetch 到 PR 的目标仓库再跑`);
  const a = analyze(root, { base: git('merge-base', p.baseRefOid, local).trim(), verdicts: readVerdicts(dir) });
  if (a.error) return fail(log, a.error);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `pr-body-${process.pid}.md`);
  fs.writeFileSync(file, upsertBlock(p.body, renderBlock(a)));
  try { gh(['pr', 'edit', String(p.number), '--body-file', file]); } finally { fs.rmSync(file, { force: true }); }
  log.log(`已把改动清单写进 PR #${p.number} 的正文：${a.files.length} 个文件，动了原有测试或检查 ${a.review.length} 项，没有测试保护的大改 ${a.untested.length} 处，结论「${a.ok ? '可以合并' : '不能合并'}」`);
  if (!a.ok) log.error(`${a.blocked.length ? `${a.blocked.length} 处没有测试保护：先单独提交记录现有行为的测试。` : ''}${a.pending.length + a.failed.length ? `${a.pending.length + a.failed.length} 项未审或不通过：跑 review。` : ''}处理完再跑一次 pr`);
  return a.ok ? 0 : 1;
}

const defaultGh = root => args => {
  const r = spawnSync('gh', args, { cwd: root, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw Object.assign(new Error(`gh ${args.slice(0, 2).join(' ')} 失败`), { stderr: r.stderr });
  return r.stdout;
};

export const USAGE = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 13).map(l => l.replace(/^\/\/ ?/, '')).join('\n');

export function main(argv, { cwd = process.cwd(), log = console } = {}) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--reviewer' && ['codex', 'claude'].includes(rest[i + 1])) opts.reviewer = rest[++i];
    else if (rest[i] === '--reason' && cmd === 'pause' && rest[i + 1]?.trim()) opts.reason = rest[++i].trim();
    else if (rest[i] === '--timeout' && Number(rest[i + 1]) > 0) opts.timeoutMin = Number(rest[++i]);
    else return fail(log, `不认识的参数：${rest[i]}\n${USAGE}`);
  }
  if (cmd === 'pause' && opts.reason && Object.keys(opts).length === 1) return setPause(opts.reason, { log });
  if (cmd === 'resume' && !rest.length) return clearPause({ log });
  if (!['report', 'review', 'pr'].includes(cmd)) return fail(log, USAGE);
  if (cmd !== 'review' && Object.keys(opts).length) return fail(log, `${cmd} 不带选项\n${USAGE}`);
  let root;
  try { root = gitIn(cwd)('rev-parse', '--show-toplevel').trim(); } catch { return fail(log, `不在 git 仓库里：${cwd}`); }
  if (cmd === 'report') return report(root, { log });
  if (cmd === 'pr') return pr(root, { log });
  return review(root, { ...opts, log });
}

if (isEntry(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`change-review 中断：${err.message}`);
    process.exitCode = 2;
  }
}
