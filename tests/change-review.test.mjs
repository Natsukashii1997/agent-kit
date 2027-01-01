import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// tools/change-review.mjs（agent-kit#210）：送另一家模型审、把改动清单写进 PR 正文。审查方和 gh 换成桩，记录写到临时状态目录
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'change-review-state-'));
process.env.AGENT_KIT_STATE_DIR = STATE;
process.on('exit', () => fs.rmSync(STATE, { recursive: true, force: true }));
const { authorOf, codexReviewArgs, main, parseVerdicts, pickReviewer, pr, review, reviewPrompt } = await import('../tools/change-review.mjs');
const { mergeCheck, parseBlock, readVerdicts } = await import('../git-hooks/change-guard.mjs');

const quiet = () => {
  const out = [];
  return { out, log: { log: m => out.push(m), error: m => out.push(`! ${m}`) } };
};

// 一次「改了原有断言的重构」：价格从 ×100 改成 ×90，测试的断言跟着改
function priceRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'change-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:Owner/shop.git');
  write('src/price.js', 'export const price = n => n * 100;\n');
  write('tests/price.test.mjs', "test('price', () => {\n  assert.equal(price(2), 200);\n});\n");
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-q', '-c', 'claude/3-price');
  write('src/price.js', 'export const price = n => n * 90;\n');
  write('tests/price.test.mjs', "test('price', () => {\n  assert.equal(price(2), 180);\n});\n");
  git('add', '-A'); git('commit', '-q', '-m', 'feat: 价格打九折', '-m', '需求：全场九折');
  return { root, git, head: git('rev-parse', 'HEAD').trim(), base: git('rev-parse', 'origin/main').trim() };
}

test('谁来审：Claude 写的交 Codex，Codex 写的交 Claude，指定了就按指定；不许指定成写代码的那一家', t => {
  assert.equal(authorOf({ CLAUDECODE: '1' }), 'claude');
  assert.equal(authorOf({ CODEX_THREAD_ID: 'x' }), 'codex');
  assert.equal(authorOf({ CODEX_HOME: '/h' }), null, '人在终端里跑');
  const { root } = priceRepo(t);
  const q = quiet();
  assert.equal(review(root, { env: { CLAUDECODE: '1' }, reviewer: 'claude', dir: path.join(STATE, 'case-self'), run: () => assert.fail('不该送审'), log: q.log }), 2);
  assert.match(q.out.join('\n'), /不能让写代码的 claude 自己审/);
  assert.equal(pickReviewer({ CLAUDECODE: '1' }), 'codex');
  assert.equal(pickReviewer({ CODEX_THREAD_ID: 'x', CODEX_HOME: '/h' }), 'claude');
  assert.equal(pickReviewer({ CODEX_HOME: '/h' }), 'codex', '只有 CODEX_HOME 不算在 Codex 里');
  assert.equal(pickReviewer({ CLAUDECODE: '1' }, 'claude'), 'claude');
});

test('读审查结论：认几种常见写法，没给结论的项按不通过算', () => {
  const v = parseVerdicts('好的，结论如下：\n1 通过 需求写明九折\n- 2、不通过：删了边界断言\n第3项 【通过】 只是改名\n', 4);
  assert.deepEqual(v.map(x => x.verdict), ['通过', '不通过', '通过', '不通过']);
  assert.equal(v[1].reason, '删了边界断言');
  assert.match(v[3].reason, /没有这一项的结论/);
});

test('送审：未审的项交给审查方，结论记下来，清单变成可以合并；审过的不再送；审查方改了文件就作废', t => {
  const { root, head, git } = priceRepo(t);
  // 写代码的工作树有单独配置（Claude Code 开的工作树都有）：git 会抄给新工作树，审查用的临时工作树里不能带着
  git('config', 'extensions.worktreeConfig', 'true');
  git('config', '--worktree', 'core.untrackedCache', 'true');
  const dir = path.join(STATE, 'case-review');
  const calls = [];
  const stub = reply => ({ reviewer, dir: wt, prompt, out }) => {
    calls.push({ reviewer, wt, prompt });
    assert.ok(fs.existsSync(path.join(wt, 'src', 'price.js')), '审查方读得到临时工作树');
    const admin = execFileSync('git', ['-C', wt, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
    assert.ok(!fs.existsSync(path.join(admin, 'config.worktree')), '临时工作树不带写代码一方的单独配置');
    assert.equal(execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head);
    fs.writeFileSync(out, reply);
    return { ok: true };
  };
  const q = quiet();
  assert.equal(main(['report'], { cwd: root, log: q.log }), 1, '未审时清单结论是不能合并');
  assert.match(q.out.join('\n'), /\*\*未审\*\*/);

  const failQ = quiet();
  assert.equal(review(root, { env: { CLAUDECODE: '1' }, dir, run: stub('1 不通过 九折没写进需求'), log: failQ.log }), 1);
  assert.match(failQ.out.join('\n'), /不通过 {2}tests\/price\.test\.mjs:2 断言或用例被删改：九折没写进需求/);
  assert.match(calls[0].prompt, /〔断言或用例被删改〕tests\/price\.test\.mjs:2：assert\.equal\(price\(2\), 200\);/);
  assert.match(calls[0].prompt, /需求：全场九折/, '提交说明交给审查方');

  const okQ = quiet();
  assert.equal(review(root, { env: {}, reviewer: 'codex', dir, run: stub('1 通过 需求要求九折，提交说明写明了'), log: okQ.log }), 0, '不通过的项可以重新送审');
  assert.equal(calls.length, 2);
  assert.equal(review(root, { env: {}, reviewer: 'codex', dir, run: stub('x'), log: quiet().log }), 0);
  assert.equal(calls.length, 2, '审过通过的不再送');
  // 临时工作树和分支都收拾掉了
  assert.equal(fs.readdirSync(path.join(dir, 'worktrees')).length, 0);
  assert.doesNotMatch(execFileSync('git', ['-C', root, 'branch'], { encoding: 'utf8' }), /change-review/);
  const verdicts = fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(verdicts.map(v => `${v.verdict} ${v.reviewer} ${v.author} ${v.repo} ${v.branch}`), ['不通过 codex claude Owner/shop claude/3-price', '通过 codex null Owner/shop claude/3-price']);

  // 审查方改了文件：结论作废、不记
  const { root: r2 } = priceRepo(t);
  const dir2 = path.join(STATE, 'case-dirty');
  const dirty = ({ dir: wt, out }) => { fs.writeFileSync(path.join(wt, 'src', 'price.js'), 'x'); fs.writeFileSync(out, '1 通过 改好了'); return { ok: true }; };
  const dq = quiet();
  assert.equal(review(r2, { env: {}, reviewer: 'codex', dir: dir2, run: dirty, log: dq.log }), 2);
  assert.match(dq.out.join('\n'), /审查方改了工作树里的文件或提交，这次结论作废/);
  assert.ok(!fs.existsSync(path.join(dir2, 'verdicts.jsonl')));
});

test('写 PR 正文：本地版本要和 PR 对上；写进去的清单合并核对认得；没有 PR、版本不一致都报出来', t => {
  const { root, head, base } = priceRepo(t);
  const dir = path.join(STATE, 'case-pr');
  let body = 'Closes #3\n\n## 做了什么\n九折';
  const edits = [];
  const gh = args => {
    if (args[1] === 'view') return JSON.stringify({ number: 3, body, headRefOid: head, baseRefOid: base, baseRefName: 'main' });
    if (args[1] === 'edit') { body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'); edits.push(args[2]); return ''; }
    throw new Error(`没想到的调用 ${args.join(' ')}`);
  };
  const q = quiet();
  assert.equal(pr(root, { dir, gh, log: q.log }), 1, '有未审的项：写进去了，但结论是不能合并');
  assert.deepEqual(edits, ['3']);
  assert.match(body, /^Closes #3\n\n## 做了什么\n九折\n\n<!-- change-guard:begin/);
  assert.equal(parseBlock(body).head, head);
  const check = () => mergeCheck({ dir: root, pr: { repo: 'Owner/shop', number: 3, body, headRefOid: head, baseRefOid: base }, verdicts: readVerdicts(dir) });
  assert.match(check(), /不能合并（1 项未审）/);
  assert.match(q.out.join('\n'), /1 项未审或不通过：跑 review/);

  review(root, { env: {}, reviewer: 'codex', dir, run: ({ out }) => (fs.writeFileSync(out, '1 通过 九折是需求'), { ok: true }), log: quiet().log });
  assert.equal(pr(root, { dir, gh, log: quiet().log }), 0);
  assert.equal(check(), null);
  assert.match(body, /审查：通过（codex）：九折是需求/);

  const stale = quiet();
  assert.equal(pr(root, { dir, gh: args => JSON.stringify({ number: 3, body, headRefOid: 'c'.repeat(40), baseRefOid: base, baseRefName: 'main' }), log: stale.log }), 2);
  const noBase = quiet();
  assert.equal(pr(root, { dir, gh: args => JSON.stringify({ number: 3, body, headRefOid: head, baseRefOid: 'd'.repeat(40), baseRefName: 'nope' }), log: noBase.log }), 2, '取不到 PR 的基线就不生成（P1-09）');
  assert.match(noBase.out.join('\n'), /本地取不到 PR 的基线 ddddddd/);
  assert.match(stale.out.join('\n'), /和 PR 的 ccccccc 不一致：先推送/);
  const none = quiet();
  assert.equal(pr(root, { dir, gh: () => { throw Object.assign(new Error('x'), { stderr: 'no pull requests found for branch' }); }, log: none.log }), 2);
  assert.match(none.out.join('\n'), /找不到当前分支的 PR（no pull requests found/);
  // 本地分支名和远端不同：按本地 HEAD 找；正好一个才认（#356）
  const me = { number: 3, body, headRefOid: head, baseRefOid: base, baseRefName: 'main' };
  const byHead = rows => args => {
    if (args[1] === 'view') throw Object.assign(new Error('x'), { stderr: 'no pull requests found for branch' });
    return args[1] === 'list' ? JSON.stringify(rows) : gh(args);
  };
  edits.length = 0;
  assert.equal(pr(root, { dir, gh: byHead([{ ...me, number: 9, headRefOid: 'c'.repeat(40) }, me]), log: quiet().log }), 0);
  assert.deepEqual(edits, ['3']);
  for (const rows of [[], [me, { ...me, number: 4 }]]) assert.equal(pr(root, { dir, gh: byHead(rows), log: quiet().log }), 2);
  assert.deepEqual(edits, ['3']);
});

test('命令行：不认识的子命令和参数直接报错；送审提示词写明只读', t => {
  const q = quiet();
  assert.equal(main(['nope'], { log: q.log }), 2);
  assert.equal(main(['review', '--reviewer', 'gpt'], { log: quiet().log }), 2);
  assert.equal(main(['report', '--timeout', '3'], { log: quiet().log }), 2);
  const p = reviewPrompt({ repo: 'o/r', branch: 'b', base: 'a1', head: 'b2' }, [{ kind: 'waived', file: 'web/a.vue', line: 0, text: '删改 30 行' }], '');
  assert.match(p, /只读不改/);
  assert.match(p, /1\. 〔申明无法测试〕web\/a\.vue：删改 30 行/);
});

test('送审提示词写明不跑整个测试文件（#358）', () => {
  const p = reviewPrompt({ repo: 'o/r', branch: 'b', base: 'a1', head: 'b2' }, [], '');
  assert.match(p, /只跑和这几项有关的单条用例，不跑整个测试文件/);
});

test('送 Codex 审查默认用 gpt-6.3-astra、high 强度（agent-kit#282、#284）', () => {
  const args = codexReviewArgs({ out: '/o.md', timeoutMin: 20, dir: '/wt' });
  assert.deepEqual(args, ['--out', '/o.md', '--timeout', '20', '--model', 'gpt-6.3-astra', '--effort', 'high', '/wt', '-']);
});

const { clearPause, setPause } = await import('../tools/change-review.mjs');
const { validVerdict } = await import('../git-hooks/change-guard.mjs');

test('跨模型审核暂停（#311）：另开的 Claude 可以审 Claude 写的，写明同一家；恢复后作废；不送 Codex', t => {
  const { root, head, base } = priceRepo(t);
  const dir = path.join(STATE, 'case-pause');
  const claude = { CLAUDECODE: '1' };
  const seen = [];
  const pass = ({ reviewer, prompt, out }) => { seen.push({ reviewer, prompt }); fs.writeFileSync(out, '1 通过 需求写明九折'); return { ok: true }; };
  const never = () => assert.fail('不该送审');

  assert.equal(review(root, { env: claude, reviewer: 'claude', dir, run: never, log: quiet().log }), 2, '没暂停时照旧不许自审');
  assert.equal(setPause('额度用完', { dir, log: quiet().log }), 0);
  assert.equal(setPause('再来一次', { dir, log: quiet().log }), 2, '已经暂停不重复开');

  const cq = quiet();
  assert.equal(review(root, { env: claude, reviewer: 'codex', dir, run: never, log: cq.log }), 2);
  assert.match(cq.out.join('\n'), /暂停，不送 Codex/);
  assert.equal(review(root, { env: { CODEX_THREAD_ID: 'x' }, reviewer: 'codex', dir, run: never, log: quiet().log }), 2, 'Codex 自审照旧不许');

  assert.equal(review(root, { env: claude, dir, run: pass, log: quiet().log }), 0);
  assert.equal(seen[0].reviewer, 'claude');
  assert.match(seen[0].prompt, /写这次改动的也是 Claude，你是另开的会话/);

  let body = 'Closes #3';
  const gh = args => (args[1] === 'view' ? JSON.stringify({ number: 3, body, headRefOid: head, baseRefOid: base, baseRefName: 'main' }) : ((body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')), ''));
  const check = () => mergeCheck({ dir: root, pr: { repo: 'Owner/shop', number: 3, body, headRefOid: head, baseRefOid: base }, verdicts: readVerdicts(dir) });
  assert.equal(pr(root, { dir, gh, log: quiet().log }), 0);
  assert.match(body, /审查：通过（claude，同一家模型审，跨模型审核暂停期间）：需求写明九折/);
  assert.equal(check(), null);

  assert.equal(clearPause({ dir, log: quiet().log }), 0);
  assert.match(check(), /不能合并（1 项未审）/, '恢复后同一家的结论作废');
  assert.equal(setPause('又停了', { dir, log: quiet().log, now: new Date(Date.now() + 5000) }), 0);
  assert.match(check(), /不能合并（1 项未审）/, '上一次暂停的结论不带进下一次');
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).event);
  assert.deepEqual(events, ['cross-review-paused', 'reviewed', 'cross-review-resumed', 'cross-review-paused']);
});

test('跨模型审核暂停（#311）：Codex 判过不通过的，代码没变不能由 Claude 改判，改了代码可以重审', t => {
  const { root, git } = priceRepo(t);
  const dir = path.join(STATE, 'case-pause-held');
  const claude = { CLAUDECODE: '1' };
  const reply = text => ({ out }) => { fs.writeFileSync(out, text); return { ok: true }; };
  assert.equal(review(root, { env: claude, dir, run: reply('1 不通过 九折没写进需求'), log: quiet().log }), 1);
  setPause('额度用完', { dir, log: quiet().log });
  const q = quiet();
  assert.equal(review(root, { env: claude, dir, run: () => assert.fail('不该送审'), log: q.log }), 2);
  assert.match(q.out.join('\n'), /1 项已由 codex 判不通过，代码没变，不能由同一家模型改判.*九折没写进需求/);
  fs.appendFileSync(path.join(root, 'src/price.js'), '// 九折\n');
  git('commit', '-qam', 'fix: 写明九折');
  assert.equal(review(root, { env: claude, dir, run: reply('1 通过 已写明'), log: quiet().log }), 0);
});

test('跨模型审核暂停（#311）：开关文件坏了按没暂停算；手写的同家结论没有暂停记录不算数；命令行要写原因', t => {
  const { root } = priceRepo(t);
  const dir = path.join(STATE, 'case-pause-bad');
  fs.mkdirSync(dir, { recursive: true });
  for (const bad of ['', 'x', '{}', '{"since":1}', 'null', '{"since":"abc","reason":"x"}', '{"since":"2026-12-22T06:00:00.000Z"}']) {
    fs.writeFileSync(path.join(dir, 'cross-review-paused.json'), bad);
    assert.equal(review(root, { env: { CLAUDECODE: '1' }, reviewer: 'claude', dir, run: () => assert.fail('不该送审'), log: quiet().log }), 2, bad);
  }
  assert.equal(validVerdict({ reviewer: 'claude', author: 'claude' }), false);
  assert.equal(validVerdict({ reviewer: 'codex', author: 'codex', pause: 'x' }), false);
  assert.equal(pickReviewer({ CLAUDECODE: '1' }, null, { since: 'x' }), 'claude');
  assert.equal(pickReviewer({}, null, { since: 'x' }), 'claude');
  assert.equal(main(['pause'], { log: quiet().log }), 2);
  assert.equal(main(['resume', '--reason', 'x'], { log: quiet().log }), 2);
  assert.equal(main(['pause', '--reason', '测试'], { log: quiet().log }), 0);
  assert.ok(fs.existsSync(path.join(STATE, 'change-guard', 'cross-review-paused.json')));
  assert.equal(main(['resume'], { log: quiet().log }), 0);
  assert.ok(!fs.existsSync(path.join(STATE, 'change-guard', 'cross-review-paused.json')));
});

test('跨模型审核暂停（#311）：在终端里跑认不出写代码的是谁，也按同一家算：带标记、恢复后作废、不能改判；Codex 写的不受影响', t => {
  const { root } = priceRepo(t);
  const reply = text => ({ out }) => { fs.writeFileSync(out, text); return { ok: true }; };
  const saved = dir => fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

  const dir = path.join(STATE, 'case-pause-terminal');
  setPause('额度用完', { dir, log: quiet().log });
  assert.equal(review(root, { env: {}, dir, run: reply('1 通过 可以'), log: quiet().log }), 0);
  assert.ok(saved(dir)[0].pause);
  assert.equal(readVerdicts(dir).size, 1);
  clearPause({ dir, log: quiet().log });
  assert.equal(readVerdicts(dir).size, 0);

  const heldDir = path.join(STATE, 'case-pause-terminal-held');
  assert.equal(review(root, { env: { CLAUDECODE: '1' }, dir: heldDir, run: reply('1 不通过 九折没写进需求'), log: quiet().log }), 1);
  setPause('额度用完', { dir: heldDir, log: quiet().log });
  for (const reviewer of [undefined, 'claude']) assert.equal(review(root, { env: {}, reviewer, dir: heldDir, run: () => assert.fail('不该送审'), log: quiet().log }), 2);

  const codexDir = path.join(STATE, 'case-pause-codex-author');
  setPause('额度用完', { dir: codexDir, log: quiet().log });
  assert.equal(review(root, { env: { CODEX_THREAD_ID: 'x' }, dir: codexDir, run: reply('1 通过 可以'), log: quiet().log }), 0);
  assert.equal(saved(codexDir)[0].pause, undefined);
  clearPause({ dir: codexDir, log: quiet().log });
  assert.equal(readVerdicts(codexDir).size, 1, '两家审的，恢复后照样算数');
});

test('跨模型审核暂停（#311）：「无法测试」只改理由、代码没变，不能由 Claude 改判；补了改动可以重审', t => {
  const { root, git } = priceRepo(t);
  git('switch', '-q', 'main');
  fs.writeFileSync(path.join(root, 'src/ui.js'), Array.from({ length: 40 }, (_, i) => `export const a${i} = ${i};\n`).join(''));
  git('add', '-A'); git('commit', '-qm', 'ui'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-qc', 'claude/4-ui');
  fs.writeFileSync(path.join(root, 'src/ui.js'), Array.from({ length: 40 }, (_, i) => `export const b${i} = ${i};\n`).join(''));
  git('commit', '-qam', '改界面', '-m', '无法测试：src/ui.js 懒得写');
  const dir = path.join(STATE, 'case-pause-waived');
  const claude = { CLAUDECODE: '1' };
  const reply = text => ({ out }) => { fs.writeFileSync(out, text); return { ok: true }; };
  assert.equal(review(root, { env: claude, dir, run: reply('1 不通过 理由不成立'), log: quiet().log }), 1);
  setPause('额度用完', { dir, log: quiet().log });
  git('commit', '-q', '--amend', '-m', '改界面', '-m', '无法测试：src/ui.js 界面没法跑单元测试');
  const q = quiet();
  assert.equal(review(root, { env: claude, dir, run: () => assert.fail('不该送审'), log: q.log }), 2);
  assert.match(q.out.join('\n'), /不能由同一家模型改判.*理由不成立/);
  fs.appendFileSync(path.join(root, 'src/ui.js'), '// 改了\n');
  git('commit', '-q', '-a', '--amend', '--no-edit');
  assert.equal(review(root, { env: claude, dir, run: reply('1 通过 可以'), log: quiet().log }), 0);
});

test('跨模型审核暂停（#311）：审的过程中另一家写进了「不通过」，这次的结论不写入；开关文件坏了也能恢复并留记录', t => {
  const { root } = priceRepo(t);
  const claude = { CLAUDECODE: '1' };
  const probe = path.join(STATE, 'case-pause-race-probe');
  review(root, { env: claude, dir: probe, run: ({ out }) => { fs.writeFileSync(out, '1 不通过 改坏了'); return { ok: true }; }, log: quiet().log });
  const late = fs.readFileSync(path.join(probe, 'verdicts.jsonl'), 'utf8');
  const dir = path.join(STATE, 'case-pause-race');
  setPause('额度用完', { dir, log: quiet().log });
  const run = ({ out }) => { fs.appendFileSync(path.join(dir, 'verdicts.jsonl'), late); fs.writeFileSync(out, '1 通过 可以'); return { ok: true }; };
  assert.equal(review(root, { env: claude, dir, run, log: quiet().log }), 2);
  assert.deepEqual([...readVerdicts(dir).values()].map(v => v.verdict), ['不通过']);

  fs.writeFileSync(path.join(dir, 'cross-review-paused.json'), '坏了');
  assert.equal(clearPause({ dir, log: quiet().log }), 0);
  assert.ok(!fs.existsSync(path.join(dir, 'cross-review-paused.json')));
  assert.match(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), /cross-review-resumed.*开关文件坏了/);
});
