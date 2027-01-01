import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, hookOutput } from '../hooks/guard-git.mjs';
import { pushLeakFixture } from '../tools/doctor.mjs';

// 只测命令解析的用例不碰真仓库：推送前检查（#76）换成「没带出提交」的桩，结果不随本机仓库状态变
const onBranch = b => ({ currentBranch: () => b, leakedCommits: () => null, checkMerge: () => null, hooksDrift: () => null });
const denied = (cmd, opts = onBranch('feature')) => decide(cmd, opts)?.decision === 'deny';

test('强推或删除 main/master：拦下', () => {
  for (const cmd of [
    'git push --force origin main',
    'git push -f origin master',
    'git push origin main --force',
    'git push origin +main',
    'git push origin +HEAD:main',
    'git push --force-with-lease origin main',
    'git push -fu origin main',
    'git push origin HEAD:refs/heads/main -f',
    'git -C ../repo push --force origin main',
    'cd repo && git push -f origin main',
    'FOO=1 timeout 30 git push --force origin main',
    'git push origin --delete main',
    'git push origin :main',
    'git push --force --all origin',
    'env X=1 git push -f origin main',
    'bash -c "git push -f origin main"',
    'sh -lc "cd repo && git push --force origin master"',
  ])
    assert.ok(denied(cmd), cmd);
});

test('循环、条件、花括号里的强推 main：拦下；里面的正常推送不管（#270）', () => {
  for (const cmd of [
    'for i in 1 2; do git push --force origin main; done',
    'if true; then git push -f origin main; fi',
    'if ! git push -f origin main; then echo x; fi',
    'for d in a b; do cd "$d"; git push -f origin main; done',
    '{ git push -f origin main; }',
  ])
    assert.ok(denied(cmd), cmd);
  for (const cmd of ['for i in 1 2; do git push origin claude/9-report; done', 'if git push origin main; then echo ok; fi'])
    assert.ok(!denied(cmd), cmd);
});

// #270 审查 P1-02：条件里的 cd 不一定执行过，括号里的带不出来，不能把后面命令的目录带偏
// 38 天真实命令里约 200 条有这几种写法，后面的命令原来一条都看不见：撇号、引号、括号把它们吞进了前一个词
test('注释里的引号、行尾的反斜杠、$( ) 里引号中的括号，藏不住后面的强推；写在注释里的不拦（#342）', () => {
  const push = 'git push --force origin main';
  for (const cmd of [
    `# don't stop\n${push}`,
    `git status # it's fine\n${push}`,
    `# 说明写到行尾 \\\n${push}`,
    `cd repo && \\\n  ${push}`,
    'git push --fo\\\nrce origin main',
    'git push "--fo\\\nrce" origin main',
    `n=$(grep -c 'test(' a.mjs); ${push}`,
    `n=$(echo a | sed 's/)//'); ${push}`,
    `n=$(printf "%s)" "$(echo ')')"); ${push}`,
    `n=$(echo "$(sed 's/")//' a)"); ${push}`,
    `n=$(ls # 数一数 (\n); ${push}`,
    `sleep 1 &# it's fine\n${push}`,
    `# 用 cat <<EOF 写\n${push}`,
    `echo $((1<<n))\n${push}`,
    `gh pr edit 3 --body "$(python3 -c 'print("说明 #3 改了")' | sed "s/ #3 / /")"; ${push}`,
    `s=$(gh pr view 3 --json state,url -q '"\\(.state) \\(.url)"'); echo "$s"; ${push}`,
  ])
    assert.ok(denied(cmd), cmd);
  for (const cmd of [`# 不要 ${push}`, `git status # 再 && ${push}`, `echo '# ${push}'`, "echo a#b\\ #c 'x'", `echo "$(echo ')' # ${push}\n)"`]) assert.ok(!denied(cmd), cmd);
  assert.ok(denied(`echo a\\ #b; ${push}`), '反斜杠空格后面的 # 是词的一部分，不是注释');
});

test('条件、循环、括号、&& 串里的 cd 之后强推：两边目录都查，有一边在 main 上就拦', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-dirs-'));
  const [main, feat] = ['main', 'feat'].map(n => {
    const d = path.join(root, n);
    fs.mkdirSync(d);
    return d;
  });
  const opts = cwd => ({ ...onBranch(null), currentBranch: d => path.basename(d), cwd });
  for (const cmd of [
    `if false; then\n  cd ${feat}\nfi\ngit push -f`,
    `if true; then cd ${feat}; fi; git push -f`,
    `if x; then cd ${feat}; else cd ${root}; fi; git push -f origin HEAD`,
    `if x; then cd ${feat}; else git push -f; fi`,
    `while false; do cd ${feat}; done; git push -f`,
    `(cd ${feat} && ls); git push -f`,
    `false && cd ${feat}; git push -f`,
    `true || cd ${feat}; git push -f`,
    `false &&\n  cd ${feat}\ngit push -f`,
    // 子 shell 里切的目录带不出来
    `cd ${feat} | cat; git push -f`,
    `echo x | cd ${feat}; git push -f`,
    `cd ${feat} & git push -f`,
    // |& 也是管道；放到后台的是整串，不只最后一条（#270 审查第 3 轮）
    `echo x |& cd ${feat}\ngit push -f`,
    `cd ${feat} |& cat\ngit push -f`,
    `cd ${feat} && ls & git push -f`,
    `cd ${feat} && ls &\ngit push -f`,
  ])
    assert.ok(denied(cmd, opts(main)), cmd);
  // 反过来：本来在功能分支上，条件里 cd 到了 main
  assert.ok(denied(`if x; then cd ${main}; fi; git push -f`, opts(feat)));
  // case：每个分支都从进入前的目录算起，出来以后全部合起来（#270 审查 P1-04）
  for (const cmd of [
    `case "$c" in\n  a) cd ${main} ;;\n  b) cd ${root} ;;\nesac\n\ngit push -f`,
    `case "$c" in a) cd ${main};; *) cd ${root};; esac; git push -f`,
    `case "$c" in (a) cd ${main};; (b|c) cd ${root};; esac; git push -f`,
    `case "$c" in a) cd ${root};; b) cd ${main};; c) ls;; esac; git push -f origin HEAD`,
    `case "$c" in a) cd ${main} ;& b) git push -f ;; esac`,
    `case "$c" in a) cd ${main} ;;& b) git push -f ;; esac`,
    `case "$c" in a) if x; then cd ${main}; fi ;; b) cd ${root} ;; esac; git push -f`,
    `case "$c" in a) for i in 1; do cd ${main}; done ;; b) (cd ${root}) ;; esac; git push -f`,
    `for i in 1; do case "$c" in a) cd ${main} ;; b) cd ${root} ;; esac; done; git push -f`,
    // 内层 case 结束后外层还在同一个分支里，后面的括号不是新模式
    `case a in x) cd ${main}; case b in p) ls ;; esac; (ls); git push -f ;; esac`,
    `if x; then ls; else if y; then cd ${main}; fi; fi; git push -f`,
    `f() { case "$1" in a) cd ${main} ;; b) cd ${root} ;; esac; }; f a; git push -f`,
    `case "$c" in a) case "$d" in x) cd ${main} ;; y) cd ${root} ;; esac ;; b) cd ${root} ;; esac; git push -f`,
  ])
    assert.ok(denied(cmd, opts(feat)), cmd);
  assert.ok(!denied(`case "$c" in a) cd ${main} ;; b) git push -f ;; esac`, opts(feat)), '另一个分支的 cd 不影响这个分支');
  assert.ok(!denied(`case "$c" in a) echo "(x)" ;; b) ls ;; esac; git push -f`, opts(feat)));
  // 一定执行了的 cd、同一层里面的 cd：只按 cd 之后算，不误拦
  for (const cmd of [
    `cd ${feat}; git push -f`,
    `cd ${feat} && git push -f`,
    `git fetch && cd ${feat} && git push -f`,
    `git fetch &&\n  cd ${feat} &&\n  git push -f`,
    `(cd ${feat} && git push -f)`,
    `cd ${feat} && git push -f &`,
    `cd ${feat} && ls | cat; git push -f`, // 管道只管后一条，cd 还在当前 shell
    `cd ${feat} && ls 2>&1 | cat; git push -f`,
    `for i in 1 2; do cd ${feat}; git push -f; done`,
    `if x; then cd ${feat}; git push -f; fi`,
  ])
    assert.ok(!denied(cmd, opts(main)), cmd);
  fs.rmSync(root, { recursive: true });
});

test('当前在 main 上、没写分支名的强推：拦下', () => {
  assert.ok(denied('git push -f', onBranch('main')));
  assert.ok(denied('git push -f origin HEAD', onBranch('main')));
  assert.ok(!denied('git push -f', onBranch('feature')));
  assert.ok(!denied('git push -f', onBranch(null)));
});

test('当前在 main 上、没写分支名或写 HEAD 的普通推送：不管（#27 起 Claude 侧不再先问）', () => {
  for (const cmd of ['git push', 'git push origin', 'git push origin HEAD', 'git push -u origin HEAD', 'bash -c "git push"'])
    assert.equal(decide(cmd, onBranch('main')), null, cmd);
});

test('正常操作：不管', () => {
  for (const cmd of [
    'git push origin main',
    'git push -u origin claude/9-report',
    'git push --force-with-lease origin claude/9-report',
    'git push -f origin feature/main-page',
    'git push origin domain',
    'git status',
    'echo "git push -f origin main" > notes.txt',
    'gh pr merge 9 --squash',
    'git log origin/main..main',
  ])
    assert.ok(!denied(cmd), cmd);
});

test('输出是 PreToolUse 的 deny JSON；不拦时不输出', () => {
  const out = JSON.parse(hookOutput({ decision: 'deny', reason: 'x' }));
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hookOutput(null), '');
});

test('作为 hook 真跑：读标准输入、输出 JSON、退出码 0', () => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'guard-git.mjs');
  const run = command => spawnSync(process.execPath, [file], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
  const bad = run('git push -f origin main');
  assert.equal(bad.status, 0);
  assert.match(bad.stdout, /"permissionDecision":"deny"/);
  const fine = run('git status');
  assert.equal(fine.status, 0);
  assert.equal(fine.stdout, '');
  const garbage = spawnSync(process.execPath, [file], { input: 'not json', encoding: 'utf8' });
  assert.equal(garbage.status, 0);
  assert.equal(garbage.stdout, '');
});

test('经符号链接的路径启动也照样拦（macOS 的 /var 就是指向 /private/var 的链接）', () => {
  const hooks = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-link-')), 'hooks');
  fs.symlinkSync(hooks, link);
  const r = spawnSync(process.execPath, [path.join(link, 'guard-git.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push -f origin main' } }), encoding: 'utf8' });
  assert.match(r.stdout, /"permissionDecision":"deny"/, '入口判断认不出自己时，hook 什么都不做、直接放行');
});

// ---------- 推送前检查（#76）：本地 main 有没推的提交，要推的分支带着它们 ----------

const run = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input: opts?.input, env: { ...process.env, ...(opts?.env || {}) } });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
};
const withFixture = fn => {
  const fx = pushLeakFixture(run);
  try {
    fn(fx);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
};

test('重现 2026-10-27：本地 main 领先 origin/main 3 个提交，从它拉分支再推，拦下并写清原因和做法', () => {
  withFixture(({ root, work }) => {
    const r = decide('git push -u origin claude/probe', { cwd: work });
    assert.equal(r?.decision, 'deny');
    assert.match(r.reason, /要推的 claude\/probe 带着本地 main 上 3 个还没推到 origin\/main 的提交/);
    for (const i of [1, 2, 3]) assert.match(r.reason, new RegExp(`别的会话没推的提交 ${i}`));
    assert.ok(!r.reason.includes('分支自己的提交'), '只列本地 main 上没推的，不列分支自己的');
    assert.match(r.reason, /git switch -c <新分支> origin\/main/);
    assert.match(r.reason, /先推 main（《工程流程》第 5 节第 1 步）/);
    // 各种写法都认：git -C、参数乱序、cd 进去再推、不写分支名、写 HEAD、换个远端分支名、bash -c（含里面先 cd）、gh pr create。
    for (const [cmd, cwd] of [
      [`git -C ${work} push origin claude/probe`, root],
      [`git -C work push origin claude/probe`, root],
      ['git push origin claude/probe -u', work],
      ['git push --set-upstream origin claude/probe', work],
      [`cd ${work} && git push -u origin claude/probe`, root],
      [`cd work && git push`, root],
      ['git push', work],
      ['git push origin HEAD', work],
      ['git push origin HEAD:refs/heads/claude/other', work],
      ['git push origin main:claude/other', work],
      ['git push --force-with-lease origin claude/probe', work],
      [`bash -c "git -C ${work} push -u origin claude/probe"`, root],
      [`bash -c "cd ${work} && git push"`, root],
      ['gh pr create --fill', work],
      ['gh pr create --base main --head claude/probe --title x', work],
      ['gh pr create -H someone:claude/probe', work],
    ])
      assert.equal(decide(cmd, { cwd })?.decision, 'deny', cmd);
    const prReason = decide('gh pr create --fill', { cwd: work }).reason;
    assert.match(prReason, /要开 PR 的 claude\/probe/);
  });
});

test('推送前检查：作为 hook 真跑也拦（输出 deny JSON、退出码 0）', () => {
  withFixture(({ work }) => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'guard-git.mjs');
    const r = spawnSync(process.execPath, [file], { input: JSON.stringify({ tool_name: 'Bash', cwd: work, tool_input: { command: 'git push -u origin claude/probe' } }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /origin\/main/);
  });
});

test('推送前检查不该拦的：从 origin/main 拉的分支、推 main 本身、main 推上去以后、强推规则照旧优先', () => {
  withFixture(({ work, git }) => {
    // 正确做法：从 origin/main 重新拉分支
    git('-C', work, 'switch', '-q', '-c', 'claude/clean', 'origin/main');
    git('-C', work, 'commit', '-q', '--allow-empty', '-m', '只有自己的提交');
    for (const cmd of ['git push -u origin claude/clean', 'git push', 'git push origin HEAD', 'gh pr create --fill'])
      assert.equal(decide(cmd, { cwd: work }), null, cmd);
    // 推 main 本身归《工程流程》5.1 管，不归这一条；--all / --tags / 删除远端分支也不归
    for (const cmd of ['git push origin main', 'git push origin HEAD:main', 'git push --all origin', 'git push --tags', 'git push origin --delete claude/probe', 'git push origin :claude/probe'])
      assert.equal(decide(cmd, { cwd: work }), null, cmd);
    // 在 main 上 gh pr create：不管（gh 自己会拒）
    git('-C', work, 'switch', '-q', 'main');
    assert.equal(decide('gh pr create --fill', { cwd: work }), null);
    // 强推 main 仍按原规则拦，理由是强推
    assert.match(decide('git push -f origin main', { cwd: work }).reason, /强推到 main/);
    // 常浩同意后先推了 main：分支不再带着没推的提交，放行
    git('-C', work, 'push', '-q', 'origin', 'main');
    assert.equal(decide('git push -u origin claude/probe', { cwd: work }), null);
    assert.equal(decide('gh pr create --head claude/probe', { cwd: work }), null);
  });
});

test('推送前检查不该拦的：分离头指针、没有 origin/main、没有远端、不在仓库里、分支不存在', () => {
  withFixture(({ root, work, git }) => {
    git('-C', work, 'switch', '-q', '--detach', 'claude/probe');
    for (const cmd of ['git push', 'git push origin HEAD:refs/heads/claude/x', 'gh pr create --fill'])
      assert.equal(decide(cmd, { cwd: work }), null, `分离头指针：${cmd}`);
    git('-C', work, 'switch', '-q', 'claude/probe');
    assert.equal(decide('git push origin claude/nope', { cwd: work }), null, '分支不存在：git 出错就不拦');
    // 有远端、但从没取到 origin/main（引用删掉）
    git('-C', work, 'update-ref', '-d', 'refs/remotes/origin/main');
    assert.equal(decide('git push -u origin claude/probe', { cwd: work }), null, '没有 origin/main');
    // 没有远端
    git('-C', work, 'remote', 'remove', 'origin');
    assert.equal(decide('git push -u origin claude/probe', { cwd: work }), null, '没有远端');
    // 不在仓库里
    const plain = fs.mkdtempSync(path.join(root, 'plain-'));
    assert.equal(decide('git push -u origin claude/probe', { cwd: plain }), null, '不在仓库里');
    assert.equal(decide('gh pr create --fill', { cwd: plain }), null, '不在仓库里');
  });
});

test('推送前检查：用桩确认解析出的来源分支和所在目录', () => {
  const calls = [];
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-cd-'));
  const opts = { cwd: '/w/repo', currentBranch: () => 'claude/x', leakedCommits: (dir, src) => (calls.push([dir, src]), null) };
  for (const cmd of ['git push -u origin claude/x', 'git -C ../other push origin feat:claude/y', `cd ${real} && git push`, 'cd /no/such/dir && git push', 'gh pr create -H me:claude/z', 'git push origin +claude/x'])
    assert.equal(decide(cmd, opts), null, cmd);
  assert.deepEqual(calls, [
    ['/w/repo', 'claude/x'],
    ['/w/other', 'feat'],
    [real, 'claude/x'],
    ['/w/repo', 'claude/x'], // cd 到不存在的目录：照旧用会话目录
    ['/w/repo', 'claude/z'],
    ['/w/repo', 'claude/x'],
  ]);
  // 带出了提交就拦，理由里列提交，超过 5 个只列前 5 个
  const leak = { base: 'main', unpushed: 7, commits: Array.from({ length: 7 }, (_, i) => ({ short: `c${i}`, subject: `提交 ${i}` })) };
  const r = decide('git push -u origin claude/x', { ...opts, leakedCommits: () => leak });
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /c4 提交 4/);
  assert.ok(!r.reason.includes('c5 提交 5'));
  assert.match(r.reason, /另有 2 个/);
});

test('cd 解析不出真实目录时照旧用会话目录，强推 main 的守卫不被放松（审查意见，#77）', () => {
  // 会话目录在 main 上：cd 的目标是变量、命令替换、不存在的目录，都按会话目录判断，照样拦
  const byDir = dir => (dir === '/w/main-repo' ? 'main' : null);
  const opts = { cwd: '/w/main-repo', currentBranch: byDir, leakedCommits: () => null };
  for (const cmd of ['cd "$DIR" && git push -f', 'cd $DIR && git push -f', 'cd $(git rev-parse --show-toplevel) && git push -f', 'cd `pwd` && git push -f', 'cd /no/such/dir && git push -f', 'cd - && git push -f'])
    assert.equal(decide(cmd, opts)?.decision, 'deny', cmd);
  // cd 到真实存在、在功能分支上的子仓库再强推：按子仓库判断，放行；强推 main 照样拦
  withFixture(({ work }) => {
    const main = { cwd: '/w/main-repo', currentBranch: dir => (dir === '/w/main-repo' ? 'main' : byDirReal(dir)), leakedCommits: () => null }; // 这里只测强推规则
    assert.equal(decide(`cd ${work} && git push -f`, main), null);
    assert.equal(decide(`cd ${work} && git push -f origin main`, main)?.decision, 'deny');
  });
});
const byDirReal = dir => spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout.trim() || null;

test('跳过钩子的 --no-verify：推送和提交都拦下，写清原因（复盘 P6，2026-11-20 常浩批）', () => {
  for (const cmd of [
    'git push --no-verify',
    'git push --no-verify origin feature',
    'git push origin feature --no-verify',
    'git -C ../repo push --no-verify',
    'cd repo && git push --no-verify -u origin feature',
    'bash -c "git push --no-verify"',
    'git commit --no-verify -m "修：x"',
    'git commit -n -m "修：x"',
    'git commit -anm "修：x"',
  ])
    assert.ok(denied(cmd), cmd);
  assert.match(decide('git push --no-verify', onBranch('feature')).reason, /--no-verify[\s\S]*跳过[\s\S]*常浩本人/);
});

test('--no-verify 不该拦的：只是写在提交说明里、push 的 -n（演练）、别的命令', () => {
  for (const cmd of [
    'git commit -m "说明里提到 --no-verify"',
    'git push -n origin feature',
    'git push --dry-run origin feature',
    'git log --no-verify',
    'echo git push --no-verify',
    'git commit -m x -- --no-verify',
  ])
    assert.ok(!denied(cmd), cmd);
});

// ---------- 只拦真实执行的命令（挂起 8，2026-11-20）：引号、heredoc 正文里的字样是文本，不是命令 ----------

test('强推、--no-verify 字样只出现在提交说明、PR 正文、heredoc、echo 里：不拦', () => {
  for (const cmd of [
    'git commit -m "修 guard; git push -f origin main 不再误拦"',
    'git commit -m "第一行\n\ngit push --force origin main\ngit push origin :master"',
    "git commit -m \"$(cat <<'EOF'\n修 guard 误拦\n\ngit push -f origin main\ngit push --no-verify\nEOF\n)\"",
    "cat > notes.md <<'EOF'\ngit push --force origin main\nEOF",
    'cat <<EOF > notes.md\n  git push -f origin master && git push origin --delete main\nEOF',
    "cat <<-'EOF' > notes.md\n\tgit push -f origin main\n\tEOF",
    'gh pr create --title x --body "例子：git push -f origin main && git push origin :main"',
    'echo "a && git push -f origin master"',
    "printf '%s\\n' 'git push -f origin main; git commit -n' | tee x.txt",
    'git commit -m "说明里写了 git push --no-verify；不是真跳过"',
  ])
    assert.ok(!denied(cmd, onBranch('main')), cmd);
});

test('真实执行的强推、--no-verify：照样拦（和文本混在一条命令里、heredoc 喂给 shell、bash -c 里 cd 再推）', () => {
  for (const cmd of [
    'git commit -m "修复；随后强推" && git push -f origin main',
    'git commit -m "a; b" ; git push --force origin main',
    "cat > notes.md <<'EOF'\n只是文本\nEOF\ngit push -f origin main",
    "cat <<'EOF' | bash\ngit push -f origin main\nEOF",
    "bash <<'EOF'\ncd repo\ngit push --force origin master\nEOF",
    "sh -s <<EOF\ngit push origin --delete main\nEOF",
    'bash -c "cd /no/such/dir && git push -f origin main"',
    'git commit -m "提到 git push" --no-verify',
    'git add -A && git commit -m "$(printf x)" -n',
  ])
    assert.ok(denied(cmd, onBranch('feature')), cmd);
});

// ---------- 藏在里面的命令（#344）：命令替换、-c 的脚本、变量和重定向后面 ----------

const FORCE = 'git push --force origin main';

test('命令替换和反引号里的强推、跳过钩子：一层层往里看，拦下（#344）', () => {
  for (const cmd of [
    `out=$(${FORCE} 2>&1)`,
    `out=\`${FORCE}\``,
    `echo "结果：$(${FORCE})"`,
    `echo "it's \`${FORCE}\`"`,
    `out=$(echo "$(${FORCE})")`,
    `out=\`echo \\\`${FORCE}\\\`\``,
    'echo "`git push --force origin \\"main\\"`"', // 反引号里的 \"：外面是双引号就去掉转义，不是就留着
    `out=\`echo \\"; \\\\${FORCE}; echo \\"\``,
    `out=$(cd repo && ${FORCE} | tail -1)`,
    `for b in $(${FORCE}); do echo "$b"; done`,
    `if [ -n "$(${FORCE})" ]; then ls; fi`,
    `echo "\${out:-$(${FORCE})}"`,
    `n=$(( $(${FORCE} | wc -l) + 1 ))`,
    `cd "$(${FORCE})"`,
    `git commit -m "$(${FORCE})"`,
    `out=$(bash -c "${FORCE}")`,
    `bash -c 'out=$(${FORCE})'`,
    `out=$(bash <<'EOF'\n${FORCE}\nEOF\n)`,
    // 开头行里的 $( 到正文后面才收尾，半截的一行也要读得准
    ...["bash <<'EOF' 2>&1", "bash 2>&1 <<'EOF' | tail -3", "cat <<'EOF' | bash >&2", "bash <<'EOF' >|log", `NOTE="a | b c" bash <<'EOF'`, "2>&1 bash <<'EOF'"].map(line => `echo "$(${line}\n${FORCE}\nEOF\n)"`),
    `if ! out=\`cd x && bash -s <<'EOF' 2>&1\n${FORCE}\nEOF\n\`; then ls; fi`,
    `echo \`2>&1 bash <<'EOF'\n${FORCE}\nEOF\n\``,
    `echo $(echo $(2>&1 bash <<'EOF'\n${FORCE}\nEOF\n))`,
    `cat <<EOF\n推送：$(${FORCE})\nEOF`,
    `cat > a.md <<EOF\nit's \`${FORCE}\`\nEOF`,
    `cat <<EOF\n\`echo '\` it's "x \`${FORCE}\`\nEOF`, // 正文里的引号是普通字，反引号照样两两配对
    `${'$('.repeat(20)}${FORCE}${')'.repeat(20)}`, // 套得太深，看到第 8 层就粗切
    [...'abcdefghijkl'].reduceRight((inner, e) => `bash <<'${e}'\n${inner}\n${e}`, FORCE),
    'out=$(git commit --no-verify -m x)',
    'out=$(git config core.hooksPath /dev/null)',
    'export GIT_CONFIG_GLOBAL=/tmp/g; out=$(git push origin feature)',
    `GIT_CONFIG_GLOBAL=/tmp/g bash -c 'git push origin feature'`,
    `GIT_CONFIG_GLOBAL=/tmp/g bash <<'EOF'\ngit push origin feature\nEOF`,
    `echo $(git push origin feature)\nbash <<'EOF'\nexport GIT_CONFIG_GLOBAL=/tmp/g\necho $(git push origin feature)\nEOF`, // 同一句前面看过、没事，换了环境要重看
    `echo ${'$('.repeat(8)}bash -c '${FORCE}'${')'.repeat(8)} $(bash -c '${FORCE}')`, // 同一段先在最深处碰上，浅的那处照样往里看
    `out=$(gh api graphql -f query='mutation { mergePullRequest(input:{}) { x } }')`,
  ])
    assert.ok(denied(cmd), cmd);
});

test('命令替换里只读的命令、只是文字的：不拦（#344）', () => {
  for (const cmd of [
    'git diff $(git rev-parse HEAD) $(git merge-base origin/main HEAD)',
    'tree=$(git merge-tree --write-tree origin/main HEAD)',
    'n=$(gh pr view 3 --json state -q .state); gh pr list --head "$(git branch --show-current)"',
    'sha=$(gh api repos/a/b/pulls/3 -q .head.sha 2>/dev/null || git rev-parse HEAD)',
    'echo "$(git config core.hooksPath 2>/dev/null)" $(git config --get core.hooksPath)',
    'out=$(git push -u origin claude/344-x 2>&1); echo "$out"',
    `echo '$(${FORCE})'`,
    `echo "\\$(${FORCE})"`,
    `git commit -m 'fix: \`${FORCE}\`'`,
    `git commit -m "fix: \\\`${FORCE}\\\`"`,
    `x=$(echo "说明; ${FORCE}")`,
    ...["cat <<'EOF'", "cat <<'EOF' 2>&1", "python3 - <<'EOF' 2>&1 | tail -3", "bash deploy.sh <<'EOF' 2>&1", "bash -c 'wc -l' 2>&1 <<'EOF'", "bash <(ls) <<'EOF'"].map(line => `x=$(${line}\n${FORCE}\nEOF\n)`),
    `bash -c "cat <<'EOF'\n${FORCE}\nEOF"`,
    `bash <<'A'\ncat <<'B'\n${FORCE}\nB\nA`,
    `cat <<'EOF'\n$(${FORCE})\nEOF`,
    `cat <<\\EOF\n\`${FORCE}\`\nEOF`,
    `cat <<EOF\n\\$(${FORCE}) \\\`${FORCE}\\\`\nEOF`,
  ])
    assert.ok(!denied(cmd), cmd);
});

test('命令替换里的合并照样核对，而且只核对一次；替换里的 cd 只管替换里面（#344）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-sub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [main, feat] = ['main', 'feat'].map(n => (fs.mkdirSync(path.join(root, n)), path.join(root, n)));
  const seen = [];
  const opts = { ...onBranch('feature'), cwd: feat, checkMerge: target => (seen.push(target), '没核对') };
  for (const [cmd, dir] of [
    ['out=$(gh pr merge 1 --squash 2>&1)', feat],
    ['out=`gh pr merge 1 --squash`', feat],
    [`cd ${main} && out=$(gh pr merge 1 2>&1)`, main],
    [`out=$(cd ${main} && gh pr merge 1)`, main],
    ['P="env -u X"; $P gh pr merge 1 2>&1', feat],
    [`zsh -c 'echo '\\''a'\\''; gh pr merge 1'`, feat],
  ]) {
    seen.length = 0;
    assert.match(decide(cmd, opts)?.reason || '', /^已拦下合并：没核对/, cmd);
    assert.deepEqual(seen, [{ dir, pr: '1', repo: null, head: null }], cmd);
  }
  seen.length = 0;
  assert.equal(decide('out=$(gh pr merge 1 --squash 2>&1); echo "$(gh pr merge 1 --squash)"', { ...opts, checkMerge: target => (seen.push(target), null) }), null);
  assert.equal(seen.length, 1, '核对一次要联网，最多 27 秒；同一个 PR 核对两次会撞上钩子 30 秒的时限，超时等于放行');
  const byDir = { ...onBranch(null), currentBranch: d => path.basename(d), cwd: feat };
  for (const cmd of [`out=$(cd ${main} && git push -f)`, `cd ${main} && out=$(git push -f)`, `cd ${main} && bash -c 'git push -f'`, `x=$(git push -f); cd ${main} && x=$(git push -f)`, `if x; then cd ${main}; fi; echo "$(git push -f)"`]) assert.ok(denied(cmd, byDir), cmd);
  for (const cmd of [`top=$(cd ${main} && pwd); git push -f`, `echo "$(cd ${main}; ls)" && git push -f`]) assert.ok(!denied(cmd, byDir), cmd);
});

test('-c 后面的脚本里有转义的引号：整段脚本都看，不在引号处切断（#344）', () => {
  for (const cmd of [
    `zsh -c 'echo '\\''a'\\''; ${FORCE}'`,
    `bash -c "echo \\"a\\"; ${FORCE}"`,
    `bash -lc 'echo '"'"'a b'"'"' && ${FORCE}'`,
    `bash -c $'echo \\'a\\'; ${FORCE}'`,
    `bash -c "bash -c \\"echo \\\\\\"a\\\\\\"; ${FORCE}\\""`,
    `bash -c "git push --force origin \\"main\\""`,
  ])
    assert.ok(denied(cmd), cmd);
  for (const cmd of [`bash -c "echo \\"a; ${FORCE}\\""`, `zsh -c 'echo '\\''a; ${FORCE}'\\'''`, `git commit -m "说明 \\"a\\"; ${FORCE}"`]) assert.ok(!denied(cmd), cmd);
});

test('命令名前面、git 和子命令之间放了变量：照样认得出来（#344）', () => {
  for (const cmd of [
    `P="env -u X"; $P ${FORCE}`,
    `\${P} ${FORCE}`,
    `"$P" ${FORCE}`,
    `"\${E[@]}" ${FORCE}`,
    `env -i "\${E[@]}" ${FORCE}`,
    `$A $B timeout 30 ${FORCE}`,
    `P="env -u X"; $=P ${FORCE}`,
    `P="env -u X"; $P bash <<'EOF'\n${FORCE}\nEOF`,
    `$(command -v env) ${FORCE}`,
    'P="-c http.proxy="; git $P push --force origin main',
    'git ${=P} -C ../repo push --force origin main',
    'git "${OPTS[@]}" push --force origin main',
  ])
    assert.ok(denied(cmd), cmd);
  for (const cmd of ['A="python3 sheet.py"; $A push --force origin main', `echo $P ${FORCE}`, 'git log $R push --force origin main', 'git -C $R log main']) assert.ok(!denied(cmd), cmd);
});

test('读 core.hooksPath 时带着重定向的不算改；改的写法里混着重定向，照样拦（#344）', () => {
  for (const cmd of ['git config core.hooksPath 2>/dev/null', 'git config core.hooksPath 2> /dev/null || true', 'git config core.hooksPath >/tmp/x 2>&1', 'git config core.hooksPath &>/dev/null', 'p=$(git -C ../repo config core.hooksPath 2>/dev/null)'])
    assert.equal(decide(cmd, onBranch('feature')), null, cmd);
  for (const cmd of ['git config core.hooksPath /dev/null 2>/dev/null', 'git config core.hooksPath 2>/dev/null /dev/null', 'git config 2>&1 core.hooksPath x', "git config core.hooksPath '>x'", 'git config --unset core.hooksPath 2>/dev/null', 'git config core.hooksPath 2>/dev/null <(true)', 'git config core.hooksPath "2">/dev/null'])
    assert.match(decide(cmd, onBranch('feature'))?.reason || '', /不跑仓库的转发钩子/, cmd);
});

test('原来那种读法拦得下的照样拦，哪怕新读法看着没事：只收紧，不放松（#344）', () => {
  for (const cmd of [
    'git push --force origin topic > main',
    `bash > -c '${FORCE}'`,
    ...["bash -s <<'EOF' 200>x.lock", "cat <<'EOF' | bash -s 10>&1", "12>x bash <<'EOF'"].map(line => `${line}\n${FORCE}\nEOF`), // 两位以上的描述符
    `out=$(2>&1 bash <<'EOF'\n${FORCE}\nEOF\n)`,
  ])
    assert.ok(denied(cmd), cmd);
});

test('重定向写在前面、贴着写、zsh 才有的写法：照样认得出来（#344）', () => {
  for (const cmd of [
    `>/dev/null ${FORCE}`,
    `2>&1 ${FORCE}`,
    `> log 2>&1 < /dev/null ${FORCE}`,
    'git push --force origin main>log',
    'git push --force origin main&>log',
    'git push --force origin main&>>log',
    'git push --force origin \\main',
    `\\${FORCE}`,
    `=${FORCE}`,
    `true &!${FORCE}`,
    `time ! ${FORCE}`,
    `coproc ${FORCE}`,
    `\${x}${FORCE}`,
    `$x'git' push --force origin main`,
  ])
    assert.ok(denied(cmd), cmd);
});

// 合并前核对（agent-kit#210）：交合并执行器或 gh pr merge 前，PR 正文要有对应当前版本、结论可以合并的改动清单
test('合并前核对：认得 gh pr merge 和合并执行器的写法，不是合并的命令不核对', async () => {
  const { mergeTarget } = await import('../hooks/guard-git.mjs');
  const { tokenize } = await import('../hooks/lib/common.mjs');
  const t = cmd => mergeTarget(tokenize(cmd));
  assert.deepEqual(t('gh pr merge 9 --squash'), { pr: '9', repo: null, head: null });
  assert.deepEqual(t('gh pr merge --squash --match-head-commit abc 12 -R Owner/x'), { pr: '12', repo: 'Owner/x', head: 'abc' });
  assert.deepEqual(t('gh pr merge --subject "合并 7" --repo=a/b --match-head-commit=def'), { pr: null, repo: 'a/b', head: 'def' });
  assert.deepEqual(t('/usr/bin/python3 ~/.hermes/scripts/merge_act.py auto digiworld#139@0123abcd'), { repo: 'digiworld', pr: '139', head: '0123abcd' });
  // 审查 #214 P1-08：解释器参数、uv run、gh api 调合并接口都认
  assert.deepEqual(t('python3 -B -u /x/merge_act.py auto kit#7@ab12'), { repo: 'kit', pr: '7', head: 'ab12' });
  assert.deepEqual(t('uv run --quiet python3 merge_act.py auto kit#8'), { repo: 'kit', pr: '8', head: null });
  assert.deepEqual(t('python3 merge_act.py auto --wait 60 kit#8@ab12'), { repo: 'kit', pr: '8', head: 'ab12' });
  assert.deepEqual(t('python3 merge_act.py auto kit#8@$H --wait'), { repo: 'kit', pr: '8', head: '$H' }); // 变量也要认出来是合并，交给版本检查说清怎么改
  assert.deepEqual(t('python3 merge_act.py auto "kit#8@$(git rev-parse HEAD)"'), { repo: 'kit', pr: '8', head: '$(git rev-parse HEAD)' });
  assert.deepEqual(t('gh api -X PUT repos/Owner/kit/pulls/9/merge -f merge_method=squash'), { repo: 'Owner/kit', pr: '9', head: null });
  assert.deepEqual(t('gh api --method=PUT /repos/Owner/kit/pulls/10/merge -f sha=abc --raw-field=x=1'), { repo: 'Owner/kit', pr: '10', head: 'abc' });
  // 第 2 轮 P1-08：GraphQL 合并接口认不出 PR，一律拦
  assert.deepEqual(t(`gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:"x"}) { clientMutationId } }'`), { graphql: true });
  assert.equal(t(`gh api graphql -f query='{ viewer { login } }'`), null);
  for (const cmd of ['gh pr view 9', 'gh pr create --fill', 'python3 merge_act.py status', 'echo merge_act.py auto x#1@a', 'cat merge_act.py',
    'gh api repos/Owner/kit/pulls/9/merge', 'grep -r x merge_act.py auto']) assert.equal(t(cmd), null, cmd);

  const seen = [];
  const checkMerge = target => (seen.push(target), target.pr === '13' ? '改动清单的结论是「不能合并（1 项未审）」' : null);
  const opts = { ...onBranch('feature'), checkMerge, cwd: '/w/r' };
  assert.equal(decide('gh pr merge 9 --squash', opts), null);
  const r = decide('cd /tmp && /usr/bin/python3 ~/.hermes/scripts/merge_act.py auto agent-kit#13@ffee', opts);
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /^已拦下合并：.*1 项未审/);
  assert.equal(decide('bash -c "gh pr merge 13 --squash"', opts)?.decision, 'deny', 'bash -c 里的也认');
  assert.deepEqual(seen[0], { dir: '/w/r', pr: '9', repo: null, head: null });
  assert.match(decide(`gh api graphql -f query='mutation { mergePullRequest(input:{}) { x } }'`, opts).reason, /GraphQL 合并接口.*改用 gh pr merge/);
  assert.equal(seen[1].dir, '/tmp');
  assert.equal(decide('gh pr view 13', opts), null);
  // 核对本身出错：拦下，不放行（P2-04）
  const boom = decide('gh pr merge 9', { ...opts, checkMerge: () => { throw new Error('炸了'); } });
  assert.equal(boom.decision, 'deny');
  assert.match(boom.reason, /合并前核对出错（炸了），这次不放行/);
});

test('合并要锁定核对的那个完整版本：没锁、锁短 SHA、锁的不是当前版本都拦（第 2 轮 P1-10）', async () => {
  const { lockReason } = await import('../hooks/guard-git.mjs');
  const cur = 'a'.repeat(40);
  assert.match(lockReason(null, cur), /没有锁定版本.*--match-head-commit.*-f sha=.*@<完整 SHA>/);
  assert.match(lockReason('aaaaaaa', cur), /不是完整的 40 位 SHA/);
  for (const v of ['$H', '"${SHA}"', '$(git rev-parse HEAD)', '`git rev-parse HEAD`']) {
    const said = lockReason(v, cur);
    assert.match(said, /看不到变量和子命令的值/, v);
    assert.ok(said.includes(cur), `${v}：给出能照抄的完整版本`);
  }
  assert.match(lockReason('b'.repeat(40), cur), /不是 PR 当前版本 aaaaaaa：PR 又有了新提交/);
  assert.equal(lockReason(cur, cur), null);
});

test('git -c core.hooksPath=… 推送、提交等于跳过仓库钩子，拦下（第 2 轮 P1-08）', () => {
  const opts = onBranch('feature');
  for (const cmd of ['git -c core.hooksPath=/dev/null push origin feature', 'git -c core.hookspath=/tmp/x commit -m x',
    'git --config-env=core.hooksPath=HP push', 'git -C /w -c CORE.HOOKSPATH=/dev/null push']) {
    const r = decide(cmd, opts);
    assert.equal(r?.decision, 'deny', cmd);
    assert.match(r.reason, /-c core\.hooksPath.*会跳过仓库/);
  }
  for (const cmd of ['git -c user.name=x commit -m y', 'git -c core.hooksPath=/dev/null log', 'git -c core.quotePath=false status']) assert.equal(decide(cmd, opts), null, cmd);
});

test('自动合并要等以后才真正合，合的可能是之后推上来的没核对过的版本：--auto 一律拦（第 3 轮 P1-10）', async () => {
  const { mergeTarget } = await import('../hooks/guard-git.mjs');
  const { tokenize } = await import('../hooks/lib/common.mjs');
  const full = 'a'.repeat(40);
  assert.deepEqual(mergeTarget(tokenize(`gh pr merge 214 --auto --squash --match-head-commit ${full}`)), { auto: true });
  const seen = [];
  const r = decide(`gh pr merge 214 --auto --squash --match-head-commit ${full}`, { ...onBranch('feature'), checkMerge: t => (seen.push(t), null) });
  assert.equal(r?.decision, 'deny');
  assert.match(r.reason, /--auto 自动合并.*没经过合并前核对/);
  assert.equal(seen.length, 0, '核对通过也不放行自动合并');
  assert.equal(decide(`gh pr merge 214 --squash --match-head-commit ${full}`, onBranch('feature')), null, '直接合并照常交给核对');
  assert.equal(decide('gh pr merge 214 --disable-auto', { ...onBranch('feature'), checkMerge: () => null }), null, '关掉自动合并不拦');
});

test('GraphQL 查询写在文件、变量、命令替换里也认：文件里是合并就拦，看不到内容的拦（第 3 轮 P1-08）', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-gql-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'merge.graphql'), 'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }');
  fs.writeFileSync(path.join(dir, 'read.graphql'), 'query { viewer { login } }');
  fs.writeFileSync(path.join(dir, 'body.json'), JSON.stringify({ query: 'mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }' }));
  const opts = { ...onBranch('feature'), cwd: dir };
  for (const cmd of ['gh api graphql -F query=@merge.graphql', 'gh api graphql --input body.json', `gh api graphql -f query='mutation { enqueuePullRequest(input:{}) { x } }'`])
    assert.match(decide(cmd, opts)?.reason || '', /GraphQL 合并接口/, cmd);
  for (const cmd of ['gh api graphql -F query=@missing.graphql', 'gh api graphql -f query="$(cat merge.graphql)"', 'gh api graphql -f query=$Q', 'gh api graphql -f query=`cat merge.graphql`'])
    assert.match(decide(cmd, opts)?.reason || '', /看不出是不是合并/, cmd);
  for (const cmd of ['gh api graphql -F query=@read.graphql', `gh api graphql -f query='query($owner: String!) { repository(owner: $owner, name: "x") { id } }' -F owner=a`])
    assert.equal(decide(cmd, opts), null, cmd);
});

test('先改仓库配置再推送也是跳过钩子：git config 改 core.hooksPath、GIT_CONFIG_* 环境变量都拦，装钩子的标准写法放行（第 3 轮 P1-08）', () => {
  const opts = onBranch('feature');
  for (const cmd of ['git config --local core.hooksPath /dev/null', 'git config core.hooksPath /tmp/empty', 'git -C /w config --unset core.hooksPath',
    'git config set core.hooksPath /dev/null', 'git config --replace-all core.hooksPath x'])
    assert.match(decide(cmd, opts)?.reason || '', /core\.hooksPath.*不跑仓库的转发钩子/, cmd);
  for (const cmd of ['git config core.hooksPath scripts/hooks', 'git config --local core.hooksPath /Users/x/proj/scripts/hooks', 'git config --get core.hooksPath', 'git config core.hooksPath', 'git config --list --show-origin'])
    assert.equal(decide(cmd, opts), null, cmd);
  for (const cmd of ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push origin feature',
    `export GIT_CONFIG_PARAMETERS="'core.hookspath'='/dev/null'"; git commit -m x`, 'env GIT_CONFIG_GLOBAL=/tmp/g git push'])
    assert.match(decide(cmd, opts)?.reason || '', /GIT_CONFIG_\* 环境变量/, cmd);
  assert.equal(decide('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=color.ui GIT_CONFIG_VALUE_0=never git log', opts), null, '不是推送、提交的不管');
});

test('推送、提交前核对实际生效的钩子目录：带 scripts/hooks 转发的仓库，生效的不是它就拦（第 3 轮 P1-08）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  const { hooksDrift, ...rest } = onBranch('feature');
  const opts = { ...rest, cwd: root };
  assert.equal(decide('git push origin feature', opts), null, '没有转发钩子的仓库不管');
  fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'hooks', 'pre-push'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'scripts', 'hooks', 'commit-msg'), '#!/bin/sh\n', { mode: 0o755 });
  git('config', 'core.hooksPath', '/dev/null');
  assert.match(decide('git push origin feature', opts)?.reason || '', /生效的钩子目录是 \/dev\/null.*没有可执行的 pre-push/);
  assert.match(decide('git commit -m x', opts)?.reason || '', /没有可执行的 commit-msg/);
  git('config', '--unset', 'core.hooksPath');
  assert.match(decide('git push origin feature', opts)?.reason || '', /默认的 \.git\/hooks/);
  git('config', 'core.hooksPath', 'scripts/hooks');
  assert.equal(decide('git push origin feature', opts), null);
  git('config', 'core.hooksPath', path.join(root, 'scripts', 'hooks'));
  assert.equal(decide(`git -C ${root} push origin feature`, { ...opts, cwd: os.tmpdir() }), null, '写绝对路径也认；git -C 按目标仓库判断');
  // 指向别处（工作树指向主目录）的钩子目录，里面有同名可执行的钩子：放行；空目录、钩子没有执行权限：拦
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-hooks-main-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  git('config', 'core.hooksPath', other);
  assert.match(decide('git push origin feature', opts)?.reason || '', /没有可执行的 pre-push/, '空目录');
  fs.writeFileSync(path.join(other, 'pre-push'), '#!/bin/sh\n');
  assert.match(decide('git push origin feature', opts)?.reason || '', /没有可执行的 pre-push/, '没有执行权限');
  fs.chmodSync(path.join(other, 'pre-push'), 0o755);
  assert.equal(decide('git push origin feature', opts), null, '主目录那份钩子');
});

test('--auto=true 也是自动合并，拦；--auto=false 不是（第 4 轮 P1-10）', async () => {
  const { mergeTarget } = await import('../hooks/guard-git.mjs');
  const { tokenize } = await import('../hooks/lib/common.mjs');
  const full = 'a'.repeat(40);
  for (const flag of ['--auto=true', '--auto=TRUE', '--auto=1']) assert.deepEqual(mergeTarget(tokenize(`gh pr merge 214 ${flag} --match-head-commit ${full}`)), { auto: true }, flag);
  assert.deepEqual(mergeTarget(tokenize(`gh pr merge 214 --auto=false --match-head-commit ${full}`)), { pr: '214', repo: null, head: full });
  assert.match(decide(`gh pr merge 214 --auto=true --squash --match-head-commit ${full}`, onBranch('feature'))?.reason || '', /--auto 自动合并/);
});

test('先删掉转发钩子文件再推送：当前提交里登记着转发钩子的仓库照样拦（第 4 轮 P1-08）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-hooks-rm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'hooks', 'pre-push'), '#!/bin/sh\n', { mode: 0o755 });
  git('add', '-A');
  git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'forward hooks');
  git('config', 'core.hooksPath', 'scripts/hooks');
  const { hooksDrift, ...rest } = onBranch('feature');
  const opts = { ...rest, cwd: root };
  assert.equal(decide('git push origin feature', opts), null);
  fs.rmSync(path.join(root, 'scripts', 'hooks', 'pre-push'));
  assert.match(decide('git push origin feature', opts)?.reason || '', /没有可执行的 pre-push/);
});

test('合并前核对在子进程里限时跑：到点没算完就杀掉、拦下（第 4 轮 P2-04）', async t => {
  const { runMergeCheck } = await import('../hooks/guard-git.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q', path.join(root, 'repo')], { env });
  // 假的 git：fetch 卡住 30 秒，别的照常交给真的 git
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = fetch ] && exec sleep 30; done\nexec ${real} "$@"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${path.join(root, 'bin')}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const pr = { number: 7, body: '', headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40), baseRefName: 'main' };
  const t0 = Date.now();
  const reason = runMergeCheck(path.join(root, 'repo'), pr, Date.now() + 60000, Date.now() + 2500);
  assert.match(reason || '', /秒内没算完，这次不放行/);
  assert.ok(Date.now() - t0 < 6000, `应在时间上限附近被杀掉，实际 ${Date.now() - t0} 毫秒`);
});

test('合并前核对真跑 gh：在本地仓库按 PR 真实版本重算，正文手写的结论不算；旧清单、读不到 PR、本机没有仓库都拦下，只动文档的放行（用假的 gh）', async t => {
  const { defaultCheckMerge } = await import('../hooks/guard-git.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  const repo = path.join(dir, 'kit');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', env }).trim();
  const w = (f, x) => fs.writeFileSync(path.join(repo, f), x);
  const commit = m => { git('add', '-A'); git('commit', '-q', '-m', m); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:Owner/kit.git');
  w('a.js', 'export const a = 1;\n');
  w('tests/a.test.mjs', "import { a } from '../a.js';\ntest('a', () => {\n  assert.equal(a, 1);\n});\n");
  const base = commit('base');
  w('a.js', 'export const a = 1; // 注释\n');
  const plain = commit('只改实现一行');
  git('switch', '-q', '-c', 'b2', base);
  w('a.js', 'export const a = 2;\n');
  w('tests/a.test.mjs', "import { a } from '../a.js';\ntest('a', () => {\n  assert.equal(a, 2);\n});\n");
  const asserted = commit('改断言');
  git('switch', '-q', '-c', 'b4', base);
  w('README.md', '说明\n');
  const docs = commit('docs');
  const block = (h, st = 'ok') => `<!-- change-guard:begin head=${h} status=${st} -->\n结论：可以合并\n<!-- change-guard:end -->`;
  const { analyze, renderBlock } = await import('../git-hooks/change-guard.mjs');
  const real = renderBlock(analyze(repo, { base, head: plain, verdicts: [] }));
  const prs = {
    1: { number: 1, body: `说明\n\n${real}\n`, headRefOid: plain, baseRefOid: base, baseRefName: 'main' },
    6: { number: 6, body: block(plain), headRefOid: plain, baseRefOid: base, baseRefName: 'main' }, // 版本对、结论对，但清单是手写的
    2: { number: 2, body: block(asserted), headRefOid: asserted, baseRefOid: base, baseRefName: 'main' }, // 手写「可以合并」，实际 1 项未审
    3: { number: 3, body: block(base), headRefOid: plain, baseRefOid: base, baseRefName: 'main' },
    4: { number: 4, body: '只改文档', headRefOid: docs, baseRefOid: base, baseRefName: 'main' },
  };
  fs.writeFileSync(path.join(dir, 'prs.json'), JSON.stringify(prs));
  // 假 gh：repo view 补全账号；pr view <号> 按号回 JSON，5 号读不到；zzz 仓库的 PR 读得到，但本机没有这个仓库
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'repo') { console.log(JSON.stringify({ nameWithOwner: 'Owner/' + a[2] })); process.exit(0); }
const fs = require('fs');
const net = ${JSON.stringify(path.join(dir, 'net'))}; // 里面写还要断几次网；calls 记读了几次 PR
fs.appendFileSync(net + '-calls', a[2] + '\\n');
const left = fs.existsSync(net) ? Number(fs.readFileSync(net, 'utf8')) : 0;
if (left > 0) { fs.writeFileSync(net, String(left - 1)); console.error('Post "https://api.github.com/graphql": EOF'); process.exit(1); }
const prs = JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'prs.json'))}, 'utf8'));
const r = a[a.indexOf('--repo') + 1];
const p = r === 'Owner/zzz' ? prs[1] : prs[a[2]];
if (!p || !a.includes('--repo') || !['Owner/kit', 'Owner/zzz'].includes(r)) { console.error('GraphQL: Could not resolve to a PullRequest'); process.exit(1); }
console.log(JSON.stringify({ ...p, url: 'https://github.com/' + r + '/pull/' + p.number }));
`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, AGENT_KIT_STATE_DIR: process.env.AGENT_KIT_STATE_DIR, AGENT_KIT_ROSTER: process.env.AGENT_KIT_ROSTER };
  process.env.PATH = `${dir}:${saved.PATH}`;
  process.env.AGENT_KIT_STATE_DIR = state;
  process.env.AGENT_KIT_ROSTER = path.join(dir, 'no-roster.json');
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const check = (pr, repoName = 'kit', at = repo, head = (repoName === 'zzz' ? prs[1] : prs[pr])?.headRefOid) => defaultCheckMerge({ dir: at, repo: repoName, pr: String(pr), head });
  assert.equal(check(1), null);
  assert.match(check(1, 'kit', repo, null), /没有锁定版本/, '合并命令没锁版本：拦');
  assert.match(check(1, 'kit', repo, asserted), /不是 PR 当前版本/, '锁的是别的版本：拦');
  assert.match(check(2), /重新核对，结论是不能合并（1 项未审）/, '正文写着可以合并也不算');
  assert.match(check(3), /旧版本（[0-9a-f]{7}）生成的/);
  assert.match(check(6), /和按当前版本重新生成的不一致/, '手写的清单不算（第 2 轮 P2-07）');
  assert.equal(check(4), null);
  assert.match(check(5), /读不到要合并的 PR（GraphQL: Could not resolve/);
  assert.match(check(1, 'zzz'), /本机找不到 Owner\/zzz 的目录/);
  // 当前目录不是那个仓库：按项目名册找
  fs.writeFileSync(path.join(dir, 'roster.json'), JSON.stringify({ projects: [{ id: 'kit', github: 'Owner/kit', path: repo }] }));
  process.env.AGENT_KIT_ROSTER = path.join(dir, 'roster.json');
  assert.equal(check(1, 'kit', dir), null);
  // 断一次网再读一次就好；一直断就拦下；不是断网的不重试（#356）
  const reads = fn => { fs.rmSync(path.join(dir, 'net-calls'), { force: true }); const out = fn(); return [out, fs.readFileSync(path.join(dir, 'net-calls'), 'utf8').trim().split('\n').length]; };
  fs.writeFileSync(path.join(dir, 'net'), '1');
  assert.deepEqual(reads(() => check(4)), [null, 2]);
  fs.writeFileSync(path.join(dir, 'net'), '2');
  const [cut, times] = reads(() => check(4));
  assert.match(cut, /读不到要合并的 PR（Post .*EOF/);
  assert.equal(times, 2);
  assert.equal(reads(() => check(5))[1], 1);
  // 一条命令合几个 PR 共用一份预算：预算已经用完的，直接拦下、不再联网（#357 审查 P2-01）
  const late = () => defaultCheckMerge({ dir: repo, repo: 'Owner/kit', pr: '4', head: prs[4].headRefOid }, Date.now() - 60000);
  fs.writeFileSync(path.join(dir, 'net-calls'), 'x\n');
  assert.match(late(), /联网时间预算用完/);
  assert.equal(fs.readFileSync(path.join(dir, 'net-calls'), 'utf8'), 'x\n');
  const all = fs.readFileSync(path.join(state, 'change-guard', 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(all.filter(e => e.event === 'merge-denied').every(e => e.reason), '拒绝都记原因（#356）');
  assert.ok(all.filter(e => e.event === 'merge-checked').every(e => !('reason' in e)));
  const events = all.filter(e => e.reason !== '读不到 PR');
  assert.deepEqual(all.filter(e => e.reason === '读不到 PR').map(e => `${e.repo}#${e.pr}`), ['Owner/kit#5', 'Owner/kit#4', 'Owner/kit#5', 'Owner/kit#4']);
  assert.deepEqual(events.map(e => `${e.event} ${e.repo}#${e.pr}`), ['merge-checked Owner/kit#1', 'merge-denied Owner/kit#1', 'merge-denied Owner/kit#1', 'merge-denied Owner/kit#2', 'merge-denied Owner/kit#3', 'merge-denied Owner/kit#6', 'merge-checked Owner/kit#4', 'merge-denied Owner/zzz#1', 'merge-checked Owner/kit#1', 'merge-checked Owner/kit#4']);
});
