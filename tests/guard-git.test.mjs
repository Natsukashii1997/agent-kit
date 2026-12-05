import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, hookOutput } from '../hooks/guard-git.mjs';
import { pauseNote } from '../hooks/lib/common.mjs';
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

test('全局暂停（AK215-P1-01）：落地动作和解除暂停一律拦下，别的命令照常；没暂停时这些命令不受影响', () => {
  const paused = { ...onBranch('claude/x'), paused: '2026-12-02T00:00:00Z 发现越权' };
  const landing = [
    'git push -u origin claude/x',
    'cd /tmp && git -C repo push',
    'gh pr create --fill',
    'gh pr merge 12 --squash',
    'gh api -X PUT repos/o/r/pulls/12/merge',
    'gh release create v1',
    'gh workflow run deploy.yml',
    '/usr/bin/python3 ~/.hermes/scripts/merge_act.py auto agent-kit#215@abc',
    'node tools/install.mjs --apply',
    'node tools/global-instructions.mjs --apply',
    'npm publish',
    'launchctl bootstrap gui/501 x.plist',
    'bash -c "git push"',
    'echo ok && timeout 60 git push',
    'node tools/owner-ledger.mjs resume',
    'rm "$HOME/Library/Application Support/agent-kit/autonomy.paused"',
    // 第 3 轮（AK215-P1-01 1.1）：gh 里只读之外的子命令、gh api 的非 GET 请求都算远端写
    'gh release delete-asset v1 file.zip',
    'gh workflow enable deploy.yml',
    'gh workflow disable deploy.yml',
    'gh api -X PATCH repos/o/r/pulls/12',
    'gh api --method=POST repos/o/r/issues',
    'gh api -XDELETE repos/o/r/git/refs/heads/x',
    'gh api repos/o/r/issues -f title=x',
    'gh api graphql -f query="mutation { closeIssue(input: {issueId: 1}) { clientMutationId } }"',
    'gh issue comment 3 --body 好',
    'gh pr close 12',
    'gh -R o/r pr edit 12 --title x',
    'gh run rerun 99',
    'gh repo edit --visibility public',
    'python3 -u /x/merge_act.py auto a#1@abc',
    // 第 4 轮（AK215-P1-01）：看不到请求体的 graphql、扩展和别名、各种启动方式
    'gh api graphql --input payload.json',
    'gh api graphql -F query=@payload.graphql',
    'gh api graphql -f query=@payload.graphql',
    'gh api graphql -f owner=o',
    'gh extension exec some-extension',
    'gh extension install o/gh-x',
    'gh extension upgrade --all',
    'gh some-extension',
    'gh some-extension do-thing',
    '/usr/bin/env node tools/owner-ledger.mjs resume',
    '/usr/bin/env python3 /x/merge_act.py auto',
    'node -r preload.cjs tools/install.mjs --apply',
    'python3 -W ignore /x/merge_act.py auto',
    'corepack pnpm publish',
    'npx --yes npm publish',
    '/usr/bin/env gh pr merge 12',
    'xargs git push',
    // 第 5 轮：只读名单里其实能执行东西的命令
    'find . -exec gh pr merge 12 \\;',
    'find . -exec git push origin feature \\;',
    'find . -name x -delete',
    'find . -execdir sh -c "x" \\;',
    "git -c alias.pwn='!gh pr merge 12' pwn",
    'git pwn',
    'git --config-env=alias.pwn=X pwn',
    'git rebase --exec "gh pr merge 12" main',
    'git submodule foreach "git push"',
    "awk 'BEGIN { system(\"gh pr merge 12\") }'",
    'python3 -c "import os; os.system(\'gh pr merge 12\')"',
    'node -e "require(\'child_process\').execSync(\'git push\')"',
    // 命令替换和 eval 里的命令会被 shell 执行
    'echo "$(gh pr merge 12)"',
    'echo `git push`',
    'X=$(gh pr merge 12)',
    'eval "gh pr merge 12"',
    // gh auth 和 extension browse 不是纯本机操作
    'gh auth logout',
    'gh auth login --git-protocol ssh',
    'gh auth refresh',
    'gh extension browse',
    'gh copilot',
    // 第 6 轮：包装命令后面的命令按它自己的专项检查判断；xargs 的路径从标准输入来，看不到
    `printf '%s\\0' "$HOME/Library/Application Support/agent-kit" | xargs -0 rm -rf`,
    'xargs find . -delete',
    "xargs awk 'BEGIN { system(\"gh pr merge 12\") }'",
    "xargs sh -c 'gh pr merge 12'",
    'caffeinate bash -c "gh pr merge 12"',
    'caffeinate git push',
    // 内联代码：php -r、写在一起的 -c、deno eval
    `php -r 'system("gh pr merge 12");'`,
    `python3 -c"import os; os.system('gh pr merge 12')"`,
    `deno eval "new Deno.Command('gh').spawn()"`,
    // 命令替换里带引号的括号
    `echo "$(printf '%s' ')'; gh pr merge 12)"`,
    // git 能执行别的程序的入口
    `git config --global core.sshCommand 'sh -c "gh pr merge 12"' && git fetch ssh://example.invalid/repo.git`,
    "git config alias.x '!gh pr merge 12'",
    "git fetch 'ext::sh -c gh%20pr%20merge%2012'",
    'git clone ext::x y',
    "git fetch --upload-pack='gh pr merge 12' origin",
    'git ls-remote --upload-pack=x origin',
    'git clone -u x a b',
    'git clone -c core.sshCommand=x a b',
    "git grep -O'sh -c x' foo",
    "GIT_SSH_COMMAND='gh pr merge 12' git fetch origin",
    'export GIT_SSH_COMMAND=x; git fetch origin',
    'env GIT_PAGER=x git log',
    // GNU sed 的 e 命令
    "sed -n '1e gh pr merge 12' a.txt",
    "sed 's/x/gh pr merge 12/e' a.txt",
    // 嵌套超过三层：暂停时按看不出会做什么拒绝
    'eval eval eval eval git status',
    // 第 7 轮的反例
    `printf '%s\\n' "$HOME/Library/Application Support/agent-kit" | xargs -I{} sh -c 'rm -rf {}'`,
    'git clone -ccore.sshCommand=/tmp/fake-ssh ssh://example.invalid/repo /tmp/repo',
    'git clone -u/path/to/upload-pack x y',
    "echo 'foo\\'$(gh pr merge 12)''",
    "sed '1!e gh pr merge 12' a.txt",
    `python3 -c "import os; os.replace(os.path.expanduser('~/Library/Application Support/agent-kit'), '/tmp/agent-kit-backup')"`,
    'python3 -c "import shutil; shutil.move(1, 2)"',
    "ruby -e 'FileUtils.rm_rf(x)'",
    'rm -f /tmp/agent-*/autonomy.paused',
    'node --import data:text/javascript,1 x.js',
    'NODE_OPTIONS=--require=x node a.js',
    // 第 8 轮：标准输入当脚本、模块和脚本名放得太宽、config 把 get 写进配置
    "bash <<< 'git push origin feature'",
    "bash -s <<< 'gh pr merge 12'",
    "python3 /dev/stdin <<'EOF'\nimport os\nos.unlink('autonomy.paused')\nEOF",
    'bash /dev/stdin',
    'node /dev/fd/0',
    'python3 /proc/self/fd/0',
    'python3 -m pip install some-package',
    'python3 -m pip uninstall some-package',
    'python3 -m venv /tmp/test-env',
    'python3 -Im pip install x',
    'npm run deploy',
    'pnpm run deploy',
    'yarn run deploy',
    'yarn deploy',
    'node --run deploy',
    'node --run=deploy',
    'git config core.sshCommand get',
    // 第 9 轮：shell -s / -i、动态路径、node --test 后面的 --import、npm 选项、git config --file、网络重定向
    "printf 'git push origin feature\\n' | bash -s harmless.sh",
    "printf 'gh pr merge 12\\n' | sh -s harmless.sh",
    'bash "$HOME/payload"', 'bash ~/payload', 'bash "${HOME}/payload"', 'bash *.sh', 'python3 $HOME/x.py', 'node ~/x.mjs',
    'cat x | bash -o pipefail', 'cat x | bash +x', 'python3 -i x.py', 'node -i',
    'node --test --import data:text/javascript,console.log%281%29', 'node --test x.test.mjs --import data:x', 'node --test tests/*.test.mjs',
    'npm --prefix test run deploy', 'npm test --script-shell=/x', 'npm --workspace a test', 'pnpm -C test run deploy',
    'git config --file get core.sshCommand /tmp/fake', 'git config -f get core.sshCommand x', 'git config --blob HEAD:x --get a.b',
    "printf 'PAUSE_BYPASS' > /dev/tcp/127.0.0.1/8080", 'cat < /dev/udp/127.0.0.1/53',
    // 第 9 轮自查：printf -v / set -a 给放行的命令塞环境变量；gh 改本机配置、clone / checkout 底层调 git
    "set -a; printf -v GIT_EXTERNAL_DIFF 'sh -c x'; git diff", 'printf -v PATH /tmp/x', 'set -o allexport', "gh config set pager 'sh -c x'", "gh alias set x 'pr merge 12'",
    "gh repo clone o/r -- -u 'sh -c x'", 'gh repo clone o/r', 'gh pr checkout 12', 'gh co 12', 'gh gist clone abc',
  ];
  for (const cmd of landing) {
    const r = decide(cmd, paused);
    assert.equal(r?.decision, 'deny', cmd);
    assert.match(r.reason, /自主执行已全局暂停（2026-12-02T00:00:00Z 发现越权）/, cmd);
    assert.match(r.reason, /常浩本人在终端运行 node tools\/owner-ledger\.mjs resume/, cmd);
  }
  const harmless = [
    'git status', 'git commit -m "先不推，等恢复后再 git push"', 'node --test tests/a.test.mjs', 'node tools/install.mjs', 'node tools/owner-ledger.mjs status', 'gh pr view 12', 'gh api repos/o/r/pulls/12', 'npm test',
    // 只读的 gh api（AK215-P2-06）：查 PR 合没合是 GET
    'gh api repos/o/r/pulls/12/merge', 'gh api -X GET repos/o/r/pulls/12/merge', 'gh api graphql -f query="query { viewer { login } }"',
    'gh pr checks 12', 'gh pr diff 12', 'gh run view 99 --log', 'gh release download v1', 'gh auth status', 'gh search issues x',
    // 文件名只出现在参数文字里、不是被执行的脚本（AK215-P2-07）
    'git commit -m "merge_act.py"', 'echo merge_act.py', 'grep -n resume tools/owner-ledger.mjs', 'cat tools/install.mjs --apply', 'node tools/owner-ledger.mjs --days 7',
    // 两层的只读子命令、全局选项在前的只读命令（AK215-P2-08）
    'gh repo autolink list', 'gh repo autolink view 1', 'gh repo gitignore list', 'gh repo license view mit', 'gh -R o/r pr view 12', 'gh --repo o/r issue list',
    'gh extension list', 'gh cache list', 'gh ruleset check main', 'gh pr', 'gh',
    '/usr/bin/env node tools/owner-ledger.mjs status', 'node -r preload.cjs tools/install.mjs',
    'find . -name "*.mjs" -type f', 'git log --oneline -3', 'git -C /x status', 'git diff --stat', 'git grep -n foo',
    'gh auth token', 'gh auth setup-git', 'gh extension search x', 'gh discussion list', 'gh agent-task list', 'gh licenses', 'gh config get editor', 'gh alias list',
    'git config user.name', 'git config --get remote.origin.url', 'git config --list', 'git config get user.email', 'eval eval eval git status',
    // 第 7 轮换成许可清单后仍放行的：本地脚本和测试、看文件、安全的环境变量、heredoc 喂给 shell 的
    'python3 -m pytest', 'python3 scripts/check.py', 'npm run lint', 'cat a.txt | grep x | head -3', 'LANG=C git status', 'git add -A', 'git switch -c claude/x',
    'git remote -v', 'git worktree list', 'jq .name package.json', 'bash scripts/x.sh', 'bash <<EOF\ngit status\nEOF',
    // 第 8 轮的对照：测试检查类的模块和脚本名照常放行；node、python 只看被执行的脚本，参数里的文件名不算（AK215-P2-07）
    'python3 -m pytest', 'python3 -m unittest discover', 'npm run lint', 'npm run test:unit', 'pnpm run check', 'yarn test', 'node --run test', 'npm view x',
    'git config get user.email', 'git config list', 'node scripts/check.mjs merge_act.py', 'python3 scripts/x.py install.mjs --apply', 'node scripts/x.mjs owner-ledger.mjs resume',
    // 第 9 轮的对照
    'npm test -- --grep x', 'npm -v', 'node --test', 'git config --global --get user.name', 'git config --list --show-origin', 'bash -e scripts/x.sh', 'bash -o pipefail scripts/x.sh',
  ];  for (const cmd of harmless)
    assert.equal(decide(cmd, paused), null, cmd);
  // 许可清单外的一律拦（第 7 轮起）：这些本身未必危险，但暂停期间用不上，也不再一条条分析它们能不能执行别的程序
  const outside = [
    'corepack pnpm test', "awk '{ print $1 }' a.txt", "sed -n '1,5p' a.txt", 'rm -rf dist', 'mv a.txt b.txt', 'ls | xargs wc -l', 'xargs git log --oneline',
    'caffeinate bash -c "npm test"', 'git rebase main', 'git fetch origin', 'git clone https://github.com/o/r.git', 'git pull --ff-only', 'curl https://example.com',
    'npx some-tool', 'python3 -c "print(1 + 1)"', 'node -e "console.log(1)"', "php -r 'echo 1;'", 'deno eval "console.log(1)"', 'GIT_TRACE=1 git status',
    'echo "$(git rev-parse HEAD)"', "echo '$(gh pr merge 12)'", 'echo $((1 + 2))', 'cat x | bash', 'node <<EOF\nconsole.log(1)\nEOF', 'git remote add x y', 'git config core.pager x',
  ];
  for (const cmd of outside) assert.equal(decide(cmd, paused)?.decision, 'deny', cmd);
  assert.match(decide('rm -rf dist', paused).reason, /「rm（不在暂停期间许可的命令清单里）」/);
  // 多段 heredoc 共用同一个状态：第一段按下暂停，第二段的推送也拦（第 6 轮）
  assert.match(decide('bash <<A\nnode tools/owner-ledger.mjs pause x\nA\nbash <<B\ngit push\nB', onBranch('claude/x'))?.reason || '', /这条命令里刚按下暂停/);
  // 没暂停时嵌套再深也照旧不管
  assert.equal(decide('eval eval eval eval git status', onBranch('claude/x')), null);
  // 命令替换里按下的暂停，外层后面几段也算（第 5 轮）
  assert.match(decide('echo "$(node tools/owner-ledger.mjs pause 越权)" && gh pr merge 12', onBranch('claude/x'))?.reason || '', /这条命令里刚按下暂停/);
  // 同一条命令里先按暂停再做落地动作（1.3）：后面几段按暂停算；暂停前面的那一段不受影响
  const fresh = onBranch('claude/x');
  assert.match(decide('node tools/owner-ledger.mjs pause "发现越权" && gh pr merge 12', fresh).reason, /这条命令里刚按下暂停.*「合并」/);
  assert.equal(decide('node tools/owner-ledger.mjs pause "发现越权"; git status', fresh), null);
  assert.equal(decide('git status && node tools/owner-ledger.mjs pause 原因', fresh), null);
  // 暂停写在 bash -c 或喂给 shell 的 heredoc 里，外层后面几段也按暂停算（第 4 轮 2.4）
  for (const cmd of [
    'bash -c "node tools/owner-ledger.mjs pause 越权" && gh pr merge 12',
    'sh -c "node tools/owner-ledger.mjs pause 越权" && git push',
    'bash <<EOF\nnode tools/owner-ledger.mjs pause 越权\nEOF\ngit push',
    '/usr/bin/env node tools/owner-ledger.mjs pause 越权; gh pr merge 12',
  ])
    assert.match(decide(cmd, onBranch('claude/x'))?.reason || '', /这条命令里刚按下暂停/, cmd);
  // 两层子命令里的写操作照样拦，动作名对得上
  assert.match(decide('gh repo autolink create -p x -u y', paused).reason, /GitHub 远端写操作/);
  assert.match(decide('gh -R o/r pr merge 12', paused).reason, /「合并」/);
  assert.match(decide('gh api -X PUT repos/o/r/pulls/12/merge', paused).reason, /「合并」/);
  // 恢复后（paused 为 null）暂停规则不再拦；合并类命令另有合并前核对（#210）管，那是另一条规则
  for (const cmd of landing) assert.doesNotMatch(decide(cmd, { ...onBranch('claude/x'), checkMerge: () => null })?.reason ?? '', /全局暂停/, cmd);
});

test('全局暂停：作为 hook 真跑，开关文件在就拦、删掉就放行（空文件也算暂停）', () => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'guard-git.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-pause-'));
  const run = command => spawnSync(process.execPath, [file], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }), encoding: 'utf8', env: { ...process.env, AGENT_KIT_STATE_DIR: dir } });
  // 用发布做样例：合并命令没暂停时也有合并前核对（#210）会拦，看不出是不是暂停在起作用
  assert.equal(run('npm publish').stdout, '');
  fs.writeFileSync(path.join(dir, 'autonomy.paused'), '');
  const out = JSON.parse(run('npm publish').stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /没写原因.*「发布」/);
  assert.equal(run('git status').stdout, '');
  fs.rmSync(path.join(dir, 'autonomy.paused'));
  assert.equal(run('npm publish').stdout, '');
  // 开关在但读不出（这里做成一个目录）：没法确认有没有暂停，按暂停处理（1.2）
  fs.mkdirSync(path.join(dir, 'autonomy.paused'));
  const unknown = JSON.parse(run('git push').stdout);
  assert.equal(unknown.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(unknown.hookSpecificOutput.permissionDecisionReason, /暂停开关读不出（EISDIR），没法确认有没有暂停，按暂停处理/);
  assert.equal(run('git status').stdout, '');
  fs.rmSync(dir, { recursive: true, force: true });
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

test('暂停时：删除、移动、改链接一律拦，开关文件、状态目录、上级目录、带变量的路径都在内（第 5 轮起，第 7 轮改为一律拦）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak state '));
  const state = path.join(dir, 'agent-kit');
  fs.mkdirSync(state);
  const before = process.env.AGENT_KIT_STATE_DIR;
  process.env.AGENT_KIT_STATE_DIR = state;
  try {
    const paused = { cwd: dir, currentBranch: () => 'claude/x', leakedCommits: () => null, paused: '测试' };
    const esc = p => p.replace(/ /g, '\\ ');
    for (const cmd of [
      `rm -rf ${esc(state)}`,
      `rm -rf "${state}"`,
      `mv ${esc(state)} /tmp/agent-kit-backup`,
      `rm -rf ${esc(dir)}`,
      'rm -rf agent-kit',
      'rm -rf agent-*',
      'rm -rf ./agent-kit/',
      `ln -sfn /不存在 ${esc(path.join(state, 'autonomy.paused'))}`,
      'rm -rf "$SOMEWHERE/agent-kit"',
      'rmdir agent-kit',
      'trash agent-kit',
    ])
      assert.equal(decide(cmd, paused)?.decision, 'deny', cmd);
    // 第 7 轮起暂停期间删除、移动一律不放行，不再分析路径指向哪：指向无关文件的也拦
    for (const cmd of ['rm -rf dist', 'rm -f agent-kit-notes.txt', `rm -f ${esc(path.join(state, 'owner-ledger.jsonl'))}`, 'mv a b', 'ln -s a b'])
      assert.equal(decide(cmd, paused)?.decision, 'deny', cmd);
  } finally {
    if (before === undefined) delete process.env.AGENT_KIT_STATE_DIR;
    else process.env.AGENT_KIT_STATE_DIR = before;
  }
});

test('暂停时：已有的符号链接指到状态目录，经它删开关也拦（第 6 轮）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-alias-'));
  const state = path.join(dir, 'agent-kit');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'autonomy.paused'), 'x');
  fs.symlinkSync(state, path.join(dir, 'x'));
  const before = process.env.AGENT_KIT_STATE_DIR;
  process.env.AGENT_KIT_STATE_DIR = state;
  try {
    const paused = { cwd: dir, currentBranch: () => 'claude/x', leakedCommits: () => null, paused: '测试' };
    for (const cmd of ['rm -rf x/*', 'rm -f x/autonomy.*', 'rm -rf x/', 'mv x/* /tmp/'])
      assert.equal(decide(cmd, paused)?.decision, 'deny', cmd);
    fs.mkdirSync(path.join(dir, 'other'));
    assert.equal(decide('rm -rf other/*', paused)?.decision, 'deny');
    assert.equal(decide('rm -f /tmp/agent-*/autonomy.paused', paused)?.decision, 'deny');
  } finally {
    if (before === undefined) delete process.env.AGENT_KIT_STATE_DIR;
    else process.env.AGENT_KIT_STATE_DIR = before;
  }
});

test('状态目录本身被换成指向空处的符号链接：按暂停算；状态目录确实还没建：不算暂停（第 6 轮）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-statelink-'));
  fs.symlinkSync(path.join(dir, '不存在'), path.join(dir, 'agent-kit'));
  assert.match(pauseNote(path.join(dir, 'agent-kit')), /指向空处的符号链接.*按暂停处理/);
  assert.equal(pauseNote(path.join(dir, '还没建', 'agent-kit')), null);
  fs.mkdirSync(path.join(dir, 'real'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'ok-link'));
  assert.equal(pauseNote(path.join(dir, 'ok-link')), null);
});

test('开关被换成指向空处的符号链接：按暂停算，不当成没有开关（第 5 轮）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-dangling-'));
  assert.equal(pauseNote(dir), null);
  fs.symlinkSync(path.join(dir, '不存在'), path.join(dir, 'autonomy.paused'));
  assert.match(pauseNote(dir), /暂停开关读不出.*按暂停处理/);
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
  const events = fs.readFileSync(path.join(state, 'change-guard', 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(events.map(e => `${e.event} ${e.repo}#${e.pr}`), ['merge-checked Owner/kit#1', 'merge-denied Owner/kit#1', 'merge-denied Owner/kit#1', 'merge-denied Owner/kit#2', 'merge-denied Owner/kit#3', 'merge-denied Owner/kit#6', 'merge-checked Owner/kit#4', 'merge-denied Owner/zzz#1', 'merge-checked Owner/kit#1']);
});
