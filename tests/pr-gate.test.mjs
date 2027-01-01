import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bodyProblems, prCommand, prCommands } from '../hooks/pr-gate.mjs';

const HOOK = fileURLToPath(new URL('../hooks/pr-gate.mjs', import.meta.url));
const TEMPLATE = 'Closes #\n\n## 做了什么\n<!-- 写目的 -->\n\n## 测试\n<!-- 命令和原样结果 -->\n\n## 遗留 / 范围外发现\n\n## 要常浩定的事\n<!-- 没有就写「无」 -->\n';
const GOOD = 'Closes #12\n\n## 做了什么\n修好。\n\n## 测试\nnode --test：3 过\n\n## 遗留\n无\n\n## 要常浩定的事\n无\n';

function setup(t, template = TEMPLATE) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-pr-gate-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'claude/12-demo']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x']);
  if (template) {
    fs.mkdirSync(path.join(dir, '.github'));
    fs.writeFileSync(path.join(dir, '.github', 'pull_request_template.md'), template);
  }
  const run = (command, extra = {}) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir, ...extra }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  return { dir, run };
}

test('按仓库自己的模板核对：缺 Closes、缺栏、空栏都说清楚；写全的放行', () => {
  assert.deepEqual(bodyProblems(GOOD, TEMPLATE), []);
  const bad = bodyProblems('Refs #12\n\n## 做了什么\n<!-- 写目的 -->\n\n## 测试\nok\n', TEMPLATE).join('｜');
  assert.match(bad, /第一行要写「Closes #/);
  assert.match(bad, /「## 做了什么」是空的/);
  assert.match(bad, /缺「## 遗留 \/ 范围外发现」一栏/);
  assert.match(bad, /缺「## 要常浩定的事」一栏/);
  assert.doesNotMatch(bad, /测试/);
  assert.match(bodyProblems('Closes #\n' + GOOD.slice(10), TEMPLATE)[0], /真实的 issue 号/, '模板原样没填号');
  assert.deepEqual(bodyProblems(GOOD.replace('Closes #12', 'Closes owner/repo#12'), TEMPLATE), []);
  assert.deepEqual(bodyProblems('## 验证\n过了\n', '## 验证\n'), [], '模板不要求 Closes 的不查');
});

test('正文的几种给法都读得到：--body、heredoc、文件、同一条命令里先写文件、cd 之后的相对路径', t => {
  const { dir, run } = setup(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'ok.md'), GOOD);
  fs.writeFileSync(path.join(dir, 'bad.md'), 'Refs #1\n');
  const deny = c => assert.equal(run(c)?.permissionDecision, 'deny', c);
  const pass = c => assert.equal(run(c), null, c);
  deny('gh pr create --title x --body "只写一句"');
  deny('gh pr create --title x -F bad.md');
  deny('gh pr create --fill');
  deny("gh pr create -t x --body \"$(cat <<'EOF'\nRefs #1\nEOF\n)\"");
  deny("cat > b.md <<'EOF'\nRefs #1\nEOF\ngit push -u origin HEAD && gh pr create --title x --body-file b.md");
  deny('gh pr edit 3 --body "改短"');
  pass(`gh pr create -t x --body "$(cat <<'EOF'\n${GOOD}EOF\n)"`);
  pass(`cat > b.md <<'EOF'\n${GOOD}EOF\ngh pr create --title x --body-file=b.md`);
  pass('cd sub && gh pr create --title x --body-file ok.md');
  pass(`cd ${dir}/sub; gh pr create --title "a & b" --body "$(cat ok.md)" --base main`);
});

test('读不到正文、不改正文、不是开 PR、仓库没有模板的，都不拦', t => {
  const { run } = setup(t);
  for (const c of ['gh pr create --title x --body "$BODY"', 'gh pr create --title x --body-file "$TMP/b.md"', 'gh pr create -t x --body-file 没有这个文件.md', 'gh pr edit 3 --add-label bug', 'gh pr view 3', 'echo "gh pr create --fill"', 'gh issue create --body x']) assert.equal(run(c), null, c);
  assert.equal(setup(t, null).run('gh pr create --fill'), null);
});

test('PR 开成之后给出下一步：审查、改动清单、交合并的命令、要先问的几类；没开成不说话', t => {
  const { run } = setup(t);
  const after = stdout => run('gh pr create --title x --body-file b.md', { hook_event_name: 'PostToolUse', tool_response: { stdout, stderr: '' } });
  const text = after('https://github.com/me/demo/pull/7\n').additionalContext;
  assert.match(text, /merge_act\.py auto demo#7@<完整 HEAD> --wait，放后台跑/);
  for (const x of ['change-review.mjs pr', '未决 P0/P1 清零就停', 'git pull --ff-only', '删数据', '改权限', '写真实业务数据']) assert.ok(text.includes(x), x);
  assert.equal(after('error: no commits'), null);
  assert.equal(run('gh pr edit 7 --body-file b.md', { hook_event_name: 'PostToolUse', tool_response: { stdout: 'https://github.com/me/demo/pull/7' } }), null);
});

test('开 PR 时查分支名：不合命名的给出改名办法；写了 --head 的看它；改正文时不查', t => {
  const { dir, run } = setup(t);
  fs.writeFileSync(path.join(dir, 'ok.md'), GOOD);
  assert.equal(run('gh pr create -t x -F ok.md'), null);
  assert.match(run('gh pr create -t x -F ok.md --head feat/12-x').permissionDecisionReason, /feat\/12-x 要改成 claude\/<issue号>-<短名>.*git branch -m/);
  assert.equal(run('gh pr create -t x -F ok.md -H me:codex/12-x'), null);
  execFileSync('git', ['-C', dir, 'checkout', '-q', '-b', 'fix-something']);
  assert.match(run('gh pr create -t x -F ok.md').permissionDecisionReason, /fix-something/);
  assert.match(run('gh pr create -t x -b 短').permissionDecisionReason, /没写全.*另外，分支名/s);
  assert.equal(run('gh pr edit 3 -F ok.md'), null);
  execFileSync('git', ['-C', dir, 'checkout', '-q', '-b', 'main']);
  const onMain = run('gh pr create -t x -F ok.md').permissionDecisionReason;
  assert.match(onMain, /现在在 main 上.*git switch -c claude\/<issue号>-<短名>/);
  assert.doesNotMatch(onMain, /branch -m/, '不能让人把 main 改名');
});

test('别人的仓库（模板不要求 Closes）：不管分支名，不给下一步，模板要求的标题照查', t => {
  const { dir, run } = setup(t, '## Summary\n\n## Test plan\n');
  execFileSync('git', ['-C', dir, 'checkout', '-q', '-b', 'fix-typo']);
  assert.equal(run('gh pr create -t x -b "## Summary\nx\n\n## Test plan\ny"'), null);
  assert.match(run('gh pr create -t x -b "## Summary\nx"').permissionDecisionReason, /缺「## Test plan」一栏/);
  assert.equal(run('gh pr create -t x -b y', { hook_event_name: 'PostToolUse', tool_response: { stdout: 'https://github.com/other/lib/pull/7' } }), null);
});

test('命令拆解：带空格的标题、短参数、等号写法不会把别的参数当正文', () => {
  assert.deepEqual(prCommand('gh pr create -t "加 -b 参数" -H x -b "正文"', '/').body, '正文');
  assert.equal(prCommand('GH_TOKEN=x gh pr create --title=a --body=b', '/').body, 'b');
  assert.equal(prCommand('git log | grep "gh pr create"', '/'), null);
});

test('写在命令替换里、变量后面的 gh pr create：正文照样核对，开成了照样给下一步（#344）', t => {
  const { dir, run } = setup(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'ok.md'), GOOD);
  fs.writeFileSync(path.join(dir, 'ok.md'), '只有一句\n');
  for (const c of [
    'url=$(gh pr create --title x --body "只写一句")',
    'url=`gh pr create --title x --fill`',
    'echo "开好了：$(gh pr create -t x -F ok.md 2>&1 | tail -1)"',
    'url=$(echo "$(gh pr create -t x -b 短)")',
    "url=$(gh pr create -t x --body \"$(cat <<'EOF'\nRefs #1\nEOF\n)\" 2>&1)",
    'out=$(gh pr edit 3 --body "改短" 2>&1)',
    'top=$(cd sub && pwd); url=$(gh pr create -t x -F ok.md)', // 替换里的 cd 带不出来
    'P="env -u X"; $P gh pr create -t x -b 短',
    '>/dev/null gh pr create -t x -b 短',
    'gh pr edit 3 --add-label a; url=$(gh pr create -t x -b 短)', // 每一条都查，不只头一条
  ]) assert.equal(run(c)?.permissionDecision, 'deny', c);
  for (const c of [
    `url=$(gh pr create -t x --body "$(cat <<'EOF'\n${GOOD}EOF\n)" 2>&1)`,
    `cat > b.md <<'EOF'\n${GOOD}EOF\nurl=$(gh pr create -t x --body-file b.md)`,
    'url=$(cd sub && gh pr create -t x -F ok.md)',
    'cd sub && url=$(gh pr create -t x -F ok.md)',
    'url=$(gh pr create -t x --body "$BODY")',
    'n=$(gh pr view 3 --json body); m=$(gh pr list)',
    `echo '$(gh pr create --fill)'`,
  ]) assert.equal(run(c), null, c);
  assert.equal(prCommands('echo "$(echo "$(gh pr create -t x -b 短)")"', dir).length, 1);
  assert.equal(prCommand('url=$(gh pr create -t x -b 短)', dir)?.body, '短');
  const made = run('gh pr edit 3 --add-label a; url=$(gh pr create -t x -F b.md); echo "$url"', { hook_event_name: 'PostToolUse', tool_response: { stdout: 'https://github.com/me/demo/pull/7\n', stderr: '' } });
  assert.match(made?.additionalContext || '', /merge_act\.py auto demo#7@/);
});

test('下一步只给主会话：子 agent 开的 PR 不说话；只获准开 PR 的写明到此为止', t => {
  const { run } = setup(t);
  const made = { hook_event_name: 'PostToolUse', tool_response: { stdout: 'https://github.com/me/demo/pull/7', stderr: '' } };
  assert.equal(run('gh pr create -t x -F b.md', { ...made, agent_id: 'a1', agent_type: 'general-purpose' }), null);
  assert.match(run('gh pr create -t x -F b.md', made).additionalContext, /只让开 PR、不让合并或装机的，到这里为止/);
});
