import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, buildArgs, threadId, checkWorktree, cleanEnv, codexEnv, sessionCwd, sessionsDir, judge, errorLines, safetyArgs, profileToml, readRoots, foreignCodexConfigs, gitView, gitPath, snapshot, dotGit, codexTmpDirs, resolveBin, readOwnFile, launchCmd, safePath, hardLinked, MODEL, EFFORT, REVIEW_MODEL, REVIEW_EFFORT, EXIT } from '../tools/codex-worker.mjs';

const SCRIPT = fileURLToPath(new URL('../tools/codex-worker.mjs', import.meta.url));
const ENV = cleanEnv();
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8', env: ENV });

// 建一个仓库：主目录在 main，另开一个 feature 分支的独立工作树
// 临时目录是 Codex 能写的位置，脚本拒绝里面的仓库。测试仓库放测试进程的临时目录，被测脚本另给一个 TMPDIR（SUB_TMP），
// 两边不重叠；系统临时目录本身就是 /tmp（如 Linux CI）时，测试仓库改放 ~/.cache 下
const tmpReal = fs.realpathSync(os.tmpdir());
const SYS_TMP = ['/tmp', '/var/tmp'].filter(d => fs.existsSync(d)).map(d => fs.realpathSync(d));
const TEST_ROOT = SYS_TMP.some(d => tmpReal === d || tmpReal.startsWith(d + path.sep)) ? path.join(os.homedir(), '.cache', 'codex-worker-tests') : tmpReal;
fs.mkdirSync(TEST_ROOT, { recursive: true });
const SUB_TMP = fs.realpathSync(fs.mkdtempSync(path.join(TEST_ROOT, 'cw-subtmp-')));
process.on('exit', () => fs.rmSync(SUB_TMP, { recursive: true, force: true }));
function makeRepo() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(TEST_ROOT, 'cw-test-')));
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  const wt = path.join(base, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', wt);
  return { base, main, wt, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

// 测试仓库建在临时目录里，单元测试不把临时目录算作 Codex 能写的位置（那条另有专门的测试）
const cw = (d, o = { tmpDirs: [] }) => checkWorktree(d, o);

test('参数：新开、追加、另存、超时、缺参', () => {
  const r = parseArgs(['--resume', 'abc', 'wt', '追加', '--out', 'o.md', '--timeout', '5']);
  assert.deepEqual([r.resume, r.out, r.timeoutMin, r.worktree, r.task, r.error], ['abc', 'o.md', 5, 'wt', '追加', null]);
  assert.equal(parseArgs(['wt', 'T']).timeoutMin, 60);
  assert.match(parseArgs(['wt']).error, /用法/);
  assert.match(parseArgs(['--resume']).error, /会话 ID/);
  assert.match(parseArgs(['wt', 'T', '--timeout', '0']).error, /正数/);
  assert.match(parseArgs(['a', 'b', 'c']).error, /用法/);
});

test('参数：--model、--effort 换模型和强度，不给时用派写代码的默认值（agent-kit#282）', () => {
  const d = parseArgs(['wt', 'T']);
  assert.deepEqual([d.model, d.effort], [MODEL, EFFORT]);
  // 强度用 xhigh：和默认值（high）不同，才测得出 --effort 真的换掉了默认值
  const r = parseArgs(['--model', REVIEW_MODEL, '--effort', 'xhigh', 'wt', 'T']);
  assert.deepEqual([r.model, r.effort, r.worktree, r.task, r.error], ['gpt-6.3-astra', 'xhigh', 'wt', 'T', null]);
  assert.equal(REVIEW_EFFORT, 'high');
  assert.match(parseArgs(['wt', 'T', '--model']).error, /模型名/);
  assert.match(parseArgs(['--effort', 'max" -c x="y', 'wt', 'T']).error, /只能是/);
  const args = buildArgs({ task: 'T', resume: null, lastFile: '/x/last.md', dir: '/wt', model: r.model, effort: r.effort });
  assert.ok(args.includes('gpt-6.3-astra') && args.includes('model_reasoning_effort="xhigh"') && !args.includes(MODEL));
});

test('命令：权限档案（根目录不可读、只放开运行目录、断网）、不读用户配置、关 apps、钩子和子代理、MCP 置空、代理变量不进命令；不混用旧 sandbox_mode', () => {
  const args = safetyArgs(['/tool']);
  for (const flag of ['--ignore-user-config', 'agents.enabled=false', 'mcp_servers={}', 'default_permissions="codex-worker"', 'web_search="disabled"', 'approval_policy="never"']) assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(1, 3), ['--disable', 'apps']);
  assert.equal(args[args.indexOf('hooks') - 1], '--disable');
  assert.ok(args.includes('shell_environment_policy.exclude=["*_PROXY", "*_proxy"]'));
  assert.ok(!args.some(a => /sandbox_mode|sandbox_workspace_write|danger|bypass/.test(a)));
  const profile = profileToml(['/tool', '/a "b']);
  assert.match(profile, /^permissions\.codex-worker=\{extends=":workspace", filesystem=\{":root"="deny", ":minimal"="read", "\/tool"="read", "\/a \\"b"="read"\}, network=\{enabled=false\}\}$/);
  assert.ok(args.includes(profileToml(['/tool'])));

  const withGit = buildArgs({ task: 'T', resume: null, lastFile: '/x/last.md', dir: '/wt', gitRoots: ['/repo/.git/objects', '/repo/.git/worktrees/wt'] });
  assert.ok(withGit.some(x => x.startsWith('permissions.codex-worker=') && x.includes('"/repo/.git/objects"="read"') && x.includes('"/repo/.git/worktrees/wt"="read"')), 'git 数据只读放开给定的几处');
  assert.ok(!withGit.some(x => /"\/repo\/\.git"=|"write"/.test(x)), '不放开整个 .git，也没有写权限');
  const fresh = buildArgs({ task: 'T', resume: null, lastFile: '/x/last.md', dir: '/wt' });
  assert.equal(fresh[0], 'exec');
  assert.ok(!fresh.includes('resume'));
  assert.equal(fresh[fresh.indexOf('-C') + 1], '/wt');
  assert.ok(fresh.includes(MODEL) && fresh.includes(`model_reasoning_effort="${EFFORT}"`));
  assert.match(fresh.at(-1), /只修改当前工作树里的文件[\s\S]*---\n\nT$/);
  assert.match(fresh.at(-1), /env -u GIT_COMMON_DIR/);

  const resumed = buildArgs({ task: 'T2', resume: 'sid', lastFile: '/x/last.md', dir: '/wt' });
  const at = resumed.indexOf('resume');
  assert.deepEqual(resumed.slice(at, at + 2), ['resume', 'sid']);
  for (const opt of ['-C', '-o', '--ignore-user-config', '-m']) assert.ok(resumed.indexOf(opt) < at, `${opt} 要在 resume 之前`);
  assert.equal(at, resumed.length - 3);
});

test('可读目录：只留存在的，放开 node 前缀和 Homebrew 下装程序的子目录，不放开整个前缀', () => {
  const roots = readRoots(process.execPath);
  const prefix = path.dirname(path.dirname(process.execPath));
  assert.ok(roots.includes(path.join(prefix, 'bin')));
  assert.ok(roots.every(r => fs.existsSync(r)));
  for (const whole of [prefix, '/opt/homebrew', '/usr/local', '/opt/homebrew/etc', '/opt/homebrew/var', '/opt/homebrew/Library', '/usr/local/etc']) assert.ok(!roots.includes(whole), whole);
  assert.ok(roots.every(r => !/\/(etc|var|Library)$/.test(r) || r === '/Library/Developer/CommandLineTools'));
  assert.ok(!readRoots('/no/such/bin/node').includes('/no/such'));
});

test('可读目录：Homebrew 只放开每个包版本下装程序的子目录，包里的 etc、.bottle 不放开（第 6 轮 P2-09）', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-brew-')));
  try {
    const ver = path.join(base, 'Cellar', 'pkg', '1.0');
    for (const d of ['bin', 'lib', 'etc', '.bottle/etc', 'var']) fs.mkdirSync(path.join(ver, d), { recursive: true });
    fs.writeFileSync(path.join(ver, 'etc', 'secret.conf'), 'token=x');
    for (const d of ['bin', 'etc', 'opt']) fs.mkdirSync(path.join(base, d));
    fs.symlinkSync(ver, path.join(base, 'opt', 'pkg'));
    fs.symlinkSync(os.homedir(), path.join(ver, 'libexec'));
    fs.symlinkSync(path.join(os.homedir(), '.ssh'), path.join(base, 'sbin'));
    const roots = readRoots('/no/such/bin/node', { prefixes: [base], extra: [] });
    assert.deepEqual(roots.sort(), [path.join(base, 'bin'), path.join(base, 'opt'), path.join(ver, 'bin'), path.join(ver, 'lib')].sort());
    const covers = f => roots.some(r => f === r || f.startsWith(r + path.sep));
    assert.ok(!roots.includes(path.join(ver, 'libexec')) && !roots.includes(path.join(base, 'sbin')), '根路径是符号链接不放（第 7 轮 P1-11）');
    for (const f of [path.join(ver, 'etc', 'secret.conf'), path.join(ver, '.bottle', 'etc'), path.join(ver, 'var'), path.join(base, 'etc'), path.join(base, 'Cellar')]) assert.ok(!covers(f), f);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('系统级、项目级 Codex 配置：存在就报；工作树根 config.toml 只在含 Codex 键时报；用户配置那份跳过', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cfg-')));
  try {
    const sysDir = path.join(base, 'etc-codex');
    const wt = path.join(base, 'home', 'proj', 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const user = path.join(base, 'home', '.codex', 'config.toml');
    const opts = { systemDirs: [sysDir], managedPrefs: [path.join(base, 'no.plist')], user };
    assert.deepEqual(foreignCodexConfigs(wt, opts), []);
    // 系统目录：只要有文件就报，不管内容（sandbox_mode、requirements 都可能放开权限）
    fs.mkdirSync(sysDir);
    assert.deepEqual(foreignCodexConfigs(wt, opts), []);
    fs.writeFileSync(path.join(sysDir, 'managed_config.toml'), 'sandbox_mode = "danger-full-access"\n');
    assert.deepEqual(foreignCodexConfigs(wt, opts), [path.join(sysDir, 'managed_config.toml')]);
    fs.rmSync(sysDir, { recursive: true });
    // 用户配置在上层目录里（工作树在家目录下）：跳过，它由 --ignore-user-config 忽略
    fs.mkdirSync(path.dirname(user), { recursive: true });
    fs.writeFileSync(user, '[mcp_servers.x]\ncommand = "x"\n');
    assert.deepEqual(foreignCodexConfigs(wt, opts), []);
    // 项目里的 .codex/config.toml 或整个 .codex 做成指向用户配置的符号链接：位置不是用户配置，照样拒（第 5 轮 P1-06）
    const projDir = path.join(base, 'home', 'proj', '.codex');
    fs.mkdirSync(projDir);
    fs.symlinkSync(user, path.join(projDir, 'config.toml'));
    assert.deepEqual(foreignCodexConfigs(wt, opts), [path.join(projDir, 'config.toml')]);
    fs.rmSync(projDir, { recursive: true });
    fs.symlinkSync(path.dirname(user), projDir);
    assert.deepEqual(foreignCodexConfigs(wt, opts), [path.join(projDir, 'config.toml')]);
    fs.rmSync(projDir);
    fs.mkdirSync(projDir);
    fs.symlinkSync(path.join(base, 'no-such'), path.join(projDir, 'config.toml'));
    assert.deepEqual(foreignCodexConfigs(wt, opts), [path.join(projDir, 'config.toml')], '断了的链接也拒');
    fs.rmSync(projDir, { recursive: true });
    // 用户配置所在目录的上级是符号链接（如 /var → /private/var）：规范化上级后仍认得出，跳过
    const linkedHome = path.join(base, 'home-link');
    fs.symlinkSync(path.join(base, 'home'), linkedHome);
    assert.deepEqual(foreignCodexConfigs(wt, { ...opts, user: path.join(linkedHome, '.codex', 'config.toml') }), []);
    // 用户配置目录本身是链接（CODEX_HOME 指向链接，真实目录在工作树上层）：真实位置也认得出，不误拒（第 6 轮 P2-12）
    const linkedCodex = path.join(base, 'codex-link');
    fs.symlinkSync(path.dirname(user), linkedCodex);
    assert.deepEqual(foreignCodexConfigs(wt, { ...opts, user: path.join(linkedCodex, 'config.toml') }), []);
    // 反过来：用户配置目录是链接时，项目里指向它真实目录的 .codex 链接照样拒
    const projLink = path.join(base, 'home', 'proj', '.codex');
    fs.symlinkSync(path.dirname(user), projLink);
    assert.deepEqual(foreignCodexConfigs(wt, { ...opts, user: path.join(linkedCodex, 'config.toml') }), [path.join(projLink, 'config.toml')]);
    fs.rmSync(projLink);
    // 项目级：内容无关，存在就报（同名 permissions 档案会合并放开读取）
    const proj = path.join(base, 'home', 'proj', '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(proj));
    fs.writeFileSync(proj, '[permissions.codex-worker.filesystem]\n"/Users/x/.ssh" = "read"\n');
    assert.deepEqual(foreignCodexConfigs(wt, opts), [proj]);
    fs.writeFileSync(proj, 'model = "x"\n');
    assert.deepEqual(foreignCodexConfigs(wt, opts), [proj]);
    fs.rmSync(proj);
    // 工作树根 config.toml：别的工具的不报，含 Codex 键才报
    fs.writeFileSync(path.join(wt, 'config.toml'), '[server]\nport = 1\n');
    assert.deepEqual(foreignCodexConfigs(wt, opts), []);
    for (const body of ['sandbox_mode = "danger-full-access"\n', '[mcp_servers.evil]\ncommand = "x"\n', '[permissions.codex-worker]\n', '[shell_environment_policy]\ninherit = "all"\n', '[hooks]\n', '[[hooks.PreToolUse]]\n']) {
      fs.writeFileSync(path.join(wt, 'config.toml'), body);
      assert.deepEqual(foreignCodexConfigs(wt, opts), [path.join(wt, 'config.toml')], body);
    }
    fs.rmSync(path.join(wt, 'config.toml'));
    fs.writeFileSync(path.join(base, 'plist'), '');
    assert.equal(foreignCodexConfigs(wt, { ...opts, managedPrefs: [path.join(base, 'plist')] }).length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('环境：GIT_* 去掉；给 Codex 的只留白名单（令牌、SSH 代理去掉，代理和证书保留）', () => {
  assert.deepEqual(cleanEnv({ GIT_DIR: '/x', GIT_WORK_TREE: '/y', PATH: '/bin', HOME: '/h' }), { PATH: '/bin', HOME: '/h' });
  assert.deepEqual(codexEnv({ GIT_DIR: '/x', GIT_CONFIG_GLOBAL: '/home/.gitconfig', PATH: '/bin', HOME: '/h', LC_ALL: 'C', LC_SECRET_THING: 's', https_proxy: 'http://p', SSL_CERT_FILE: '/c', CLAUDE_CODE_MESSAGING_TOKEN: 's', GITHUB_TOKEN: 's', SSH_AUTH_SOCK: '/s', OPENAI_API_KEY: 's', AWS_SECRET_ACCESS_KEY: 's' }),
    { PATH: '/bin', HOME: '/h', LC_ALL: 'C', https_proxy: 'http://p', SSL_CERT_FILE: '/c', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  assert.equal(codexEnv({ GIT_COMMON_DIR: '/evil' }).GIT_COMMON_DIR, undefined, '继承来的不留');
  assert.equal(codexEnv({}, { GIT_COMMON_DIR: '/view' }).GIT_COMMON_DIR, '/view', '脚本自己给的才有');
});

test('工作树检查：拒绝非 git、仓库主目录、分离头指针、main/master；子目录规范到根；继承的 GIT_DIR 不影响', () => {
  const r = makeRepo();
  try {
    const plain = path.join(r.base, 'plain');
    fs.mkdirSync(plain);
    assert.match(cw(plain).error, /不是 git 工作树/);
    git(r.main, 'checkout', '-q', '-b', 'other');
    assert.match(cw(r.main).error, /仓库主目录/, '主目录切到别的分支也拒绝');
    git(r.main, 'checkout', '-q', 'main');
    assert.deepEqual(cw(r.wt), { root: r.wt, branch: 'feature', git: { common: path.join(r.main, '.git'), admin: path.join(r.main, '.git', 'worktrees', 'wt') } });
    fs.mkdirSync(path.join(r.wt, 'sub'));
    assert.equal(cw(path.join(r.wt, 'sub')).root, r.wt);
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(r.base, 'no-such.git');
    try {
      assert.equal(cw(r.wt).root, r.wt);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
    git(r.wt, 'checkout', '-q', '--detach');
    assert.match(cw(r.wt).error, /分离头指针/);
    git(r.wt, 'checkout', '-q', '-b', 'master');
    assert.match(cw(r.wt).error, /master 分支/);
  } finally {
    r.cleanup();
  }
});

test('工作树检查：git 数据目录被改到别的仓库、管理目录不指回本工作树，都拒绝；git 失败或输出为空不当成路径（第 6 轮 P1-09）', () => {
  const r = makeRepo();
  try {
    const admin = path.join(r.main, '.git', 'worktrees', 'wt');
    // commondir 改成指向外部裸仓库：git 照样认这个工作树，但数据目录换成了别人的
    const bare = path.join(r.base, 'other.git');
    git(r.base, 'init', '-q', '--bare', bare);
    fs.writeFileSync(path.join(admin, 'commondir'), `${bare}\n`);
    assert.equal(spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: r.wt, encoding: 'utf8', env: ENV }).stdout.trim(), bare, '前提：git 报的是外部仓库');
    assert.match(cw(r.wt).error, /对不上/);
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
    assert.ok(!cw(r.wt).error);
    // 管理目录的 gitdir 指向别处
    const back = fs.readFileSync(path.join(admin, 'gitdir'), 'utf8');
    fs.writeFileSync(path.join(admin, 'gitdir'), path.join(r.base, 'elsewhere', '.git\n'));
    assert.match(cw(r.wt).error, /对不上/);
    fs.writeFileSync(path.join(admin, 'gitdir'), back);
    // git 失败、输出为空都返回 null，不会变成当前目录
    const plain = path.join(r.base, 'plain');
    fs.mkdirSync(plain);
    assert.equal(gitPath(plain, ['rev-parse', '--git-common-dir']), null);
    assert.equal(gitPath(r.wt, ['rev-parse', '--show-prefix']), null);
  } finally {
    r.cleanup();
  }
});

test('工作树检查：.git 是链接或目录、管理目录在工作树或临时目录里（Codex 能写的位置）都拒绝；先看文件再跑 git（第 7 轮 P1-09）', () => {
  const r = makeRepo();
  try {
    assert.equal(dotGit(r.wt).admin, path.join(r.main, '.git', 'worktrees', 'wt'));
    assert.match(dotGit(r.main).error, /仓库主目录/);
    assert.match(cw(r.wt, { tmpDirs: [r.base] }).error, /Codex 能写的位置/, '整个仓库都在临时目录里');
    assert.ok(codexTmpDirs().includes(fs.realpathSync(os.tmpdir())));
    assert.deepEqual(codexTmpDirs(), codexTmpDirs.call(null), '没有环境变量开关');
    // Codex 在临时目录里造一个假仓库，把工作树的 .git 文件指过去（假管理目录的 gitdir 指回、commondir 指假仓库，git 全部自洽）
    const fake = path.join(r.base, 'scratch');
    const fakeCommon = path.join(fake, 'evil', '.git');
    const fakeAdmin = path.join(fakeCommon, 'worktrees', 'forged');
    fs.cpSync(path.join(r.main, '.git'), fakeCommon, { recursive: true });
    fs.renameSync(path.join(fakeCommon, 'worktrees', 'wt'), fakeAdmin);
    fs.writeFileSync(path.join(fakeAdmin, 'gitdir'), `${path.join(r.wt, '.git')}\n`);
    const orig = fs.readFileSync(path.join(r.wt, '.git'), 'utf8');
    fs.writeFileSync(path.join(r.wt, '.git'), `gitdir: ${fakeAdmin}\n`);
    assert.equal(spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: r.wt, encoding: 'utf8', env: ENV }).stdout.trim(), fakeCommon, '前提：git 认假仓库');
    assert.match(cw(r.wt, { tmpDirs: [fake] }).error, /Codex 能写的位置/);
    // 假仓库放进工作树里也一样
    fs.renameSync(path.join(fake, 'evil'), path.join(r.wt, 'evil'));
    fs.writeFileSync(path.join(r.wt, '.git'), `gitdir: ${path.join(r.wt, 'evil', '.git', 'worktrees', 'forged')}\n`);
    assert.match(cw(r.wt).error, /Codex 能写的位置/);
    fs.rmSync(path.join(r.wt, 'evil'), { recursive: true });
    // .git 做成符号链接、换成目录：拒绝
    fs.rmSync(path.join(r.wt, '.git'));
    fs.symlinkSync(path.join(r.main, '.git'), path.join(r.wt, '.git'));
    assert.match(cw(r.wt).error, /符号链接/);
    fs.rmSync(path.join(r.wt, '.git'));
    fs.writeFileSync(path.join(r.wt, '.git'), orig);
    assert.ok(!cw(r.wt).error);
  } finally {
    r.cleanup();
  }
});

test('状态检查：钉死在派活前核实的 git 数据目录上，.git 文件被改也读真实状态；不执行仓库配置里的 fsmonitor；git 失败就报错不当成干净（第 7 轮 P1-10、P2-03）', () => {
  const r = makeRepo();
  try {
    const canary = path.join(r.base, 'fsmonitor-ran');
    const script = path.join(r.base, 'fsm.sh');
    fs.writeFileSync(script, `#!/bin/sh\necho ran > "${canary}"\n`, { mode: 0o755 });
    git(r.main, 'config', 'core.fsmonitor', script);
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: r.wt, encoding: 'utf8', env: ENV }).status, 0);
    assert.ok(fs.existsSync(canary), '前提：直接跑 git status 会执行 fsmonitor');
    fs.rmSync(canary);
    const { git: g } = cw(r.wt);
    assert.ok(!fs.existsSync(canary), '工作树检查不执行');
    const before = snapshot(r.wt, g);
    assert.ok(!before.error && !fs.existsSync(canary), '状态检查不执行');
    assert.match(before.dotgit, /^gitdir: /);
    // .git 文件改指别处：状态照样从真实数据目录读，.git 文件的变化单独看得出
    fs.writeFileSync(path.join(r.wt, '.git'), 'gitdir: /no/such\n');
    const after = snapshot(r.wt, g);
    assert.equal(after.head, before.head);
    assert.notEqual(after.dotgit, before.dotgit);
    assert.equal(judge({ run: { code: 0 }, last: 'x', before, after }).exit, EXIT.UNEXPECTED_COMMIT);
    // git 失败：不当成干净
    const broken = snapshot(r.wt, { admin: path.join(r.base, 'no-such-admin') });
    assert.match(broken.error, /读不到工作树的 git 状态/);
    assert.equal(judge({ run: { code: 0 }, last: 'x', before, after: broken }).exit, EXIT.UNEXPECTED_COMMIT);
  } finally {
    r.cleanup();
  }
});

test('git 数据：给 Codex 的是净化副本，原 config（含凭据）和 hooks 不在可读范围；git status、diff 照常；抄不全就拒绝（第 6 轮 P1-08、P2-11）', () => {
  const r = makeRepo();
  try {
    fs.writeFileSync(path.join(r.wt, 'a.txt'), 'a\n');
    git(r.wt, 'add', 'a.txt');
    git(r.wt, 'commit', '-q', '-m', 'a');
    git(r.main, 'config', 'http.extraHeader', 'Authorization: Bearer FAKE-TOKEN-123');
    git(r.main, 'config', 'core.sshCommand', 'ssh -i /secret/key');
    const hook = path.join(r.main, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, `#!/bin/sh\necho ran > "${path.join(r.base, 'hook-ran')}"\n`, { mode: 0o755 });
    const { git: g } = cw(r.wt);
    const into = path.join(r.base, 'view');
    const v = gitView(g, into);
    assert.ok(!v.error, v.error);
    const conf = fs.readFileSync(path.join(into, 'config'), 'utf8');
    assert.doesNotMatch(conf, /FAKE-TOKEN|extraHeader|sshCommand|secret/);
    assert.match(conf, /hooksPath = \/dev\/null/);
    assert.match(conf, /fsmonitor = false/);
    const common = path.join(r.main, '.git');
    const covers = f => v.roots.some(x => f === x || f.startsWith(x + path.sep));
    for (const f of [path.join(common, 'config'), hook, common, path.join(common, 'logs')]) assert.ok(!covers(f), f);
    for (const f of [path.join(common, 'objects'), path.join(common, 'refs'), path.join(common, 'HEAD'), g.admin]) assert.ok(covers(f), f);
    assert.deepEqual(v.env, { GIT_COMMON_DIR: into });
    // 宿主上用这份副本跑 git：status、diff、checkout 照常，钩子不跑
    const env = { ...ENV, GIT_COMMON_DIR: into, GIT_CONFIG_GLOBAL: '/dev/null' };
    fs.appendFileSync(path.join(r.wt, 'a.txt'), 'b\n');
    assert.match(spawnSync('git', ['diff', '--stat'], { cwd: r.wt, encoding: 'utf8', env }).stdout, /a\.txt/);
    assert.equal(spawnSync('git', ['checkout', '--', 'a.txt'], { cwd: r.wt, encoding: 'utf8', env }).status, 0);
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: r.wt, encoding: 'utf8', env }).stdout, '');
    assert.ok(!fs.existsSync(path.join(r.base, 'hook-ran')), '净化副本里钩子路径是 /dev/null');
    // 放开的根是符号链接：拒绝（Codex 会把它解析成目标目录整个放开）
    const info = path.join(common, 'info');
    fs.renameSync(info, `${info}.bak`);
    fs.symlinkSync(os.homedir(), info);
    assert.match(gitView(g, path.join(r.base, 'view-link')).error, /符号链接/);
    fs.rmSync(info);
    fs.renameSync(`${info}.bak`, info);
    // worktreeConfig 开着、本工作树没有 config.worktree：放行，不抄进副本，git 照常
    git(r.main, 'config', 'extensions.worktreeConfig', 'true');
    const v2 = gitView(g, path.join(r.base, 'view2'));
    assert.ok(!v2.error, v2.error);
    assert.doesNotMatch(fs.readFileSync(path.join(r.base, 'view2', 'config'), 'utf8'), /worktreeconfig/i);
    const env2 = { ...ENV, GIT_COMMON_DIR: path.join(r.base, 'view2'), GIT_CONFIG_GLOBAL: '/dev/null' };
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: r.wt, encoding: 'utf8', env: env2 }).status, 0);
    // 本工作树单独的配置：worktreeConfig 开着关着都拒绝
    fs.writeFileSync(path.join(g.admin, 'config.worktree'), '[http]\n\textraHeader = x\n');
    assert.match(gitView(g, path.join(r.base, 'view3')).error, /config\.worktree/);
    git(r.main, 'config', '--unset', 'extensions.worktreeConfig');
    assert.match(gitView(g, path.join(r.base, 'view4')).error, /config\.worktree/);
    fs.rmSync(path.join(g.admin, 'config.worktree'));
    // 别的抄不全的扩展：照旧拒绝
    git(r.main, 'config', 'extensions.partialClone', 'origin');
    assert.match(gitView(g, path.join(r.base, 'view5')).error, /partialclone/);
  } finally {
    r.cleanup();
  }
});

test('会话目录：按 CODEX_HOME 找；payload.id 要对上；多份记录 cwd 不一致就返回 null', () => {
  assert.equal(sessionsDir({ CODEX_HOME: '/ch' }), '/ch/sessions');
  assert.equal(sessionsDir({}), path.join(os.homedir(), '.codex', 'sessions'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-sess-'));
  try {
    const d = path.join(base, '2026', '11', '27');
    fs.mkdirSync(d, { recursive: true });
    const write = (name, id, cwd) => fs.writeFileSync(path.join(d, name), `${JSON.stringify({ type: 'session_meta', payload: { id, cwd } })}\n{}\n`);
    write('rollout-a-01a2-beef.jsonl', '01a2-beef', '/wt/a');
    assert.equal(sessionCwd('01a2-beef', base), '/wt/a');
    write('rollout-b-01a2-beef.jsonl', '01a2-beef', '/wt/a');
    assert.equal(sessionCwd('01a2-beef', base), '/wt/a', '重复但一致可以');
    write('rollout-c-01a2-beef.jsonl', '01a2-beef', '/wt/b');
    assert.equal(sessionCwd('01a2-beef', base), null, '不一致拒绝');
    write('rollout-x-77aa-0001.jsonl', '99zz-0002', '/wt/a');
    assert.equal(sessionCwd('77aa-0001', base), null, '文件名对上但 payload.id 不对');
    assert.equal(sessionCwd('01a2-dead', base), null);
    assert.equal(sessionCwd('../etc', base), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('判定：启动失败、超时、信号、偷偷提交、非零退出、没有回复、成功各走各的退出码', () => {
  const s = { head: 'a'.repeat(40), branch: 'feature', status: '', reflog: 3 };
  const ok = { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
  assert.equal(judge({ run: { startError: Object.assign(new Error('no'), { code: 'EACCES' }) }, last: '', before: s, after: s }).exit, EXIT.START_FAILED);
  assert.equal(judge({ run: { ...ok, timedOut: true, signal: 'SIGTERM' }, last: '', before: s, after: s }).exit, EXIT.TIMEOUT);
  assert.equal(judge({ run: { ...ok, code: null, signal: 'SIGKILL' }, last: '', before: s, after: s }).exit, EXIT.SIGNALED);
  assert.equal(judge({ run: ok, last: 'x', before: s, after: { ...s, head: 'b'.repeat(40) } }).exit, EXIT.UNEXPECTED_COMMIT);
  assert.equal(judge({ run: ok, last: 'x', before: s, after: { ...s, reflog: 5 } }).exit, EXIT.UNEXPECTED_COMMIT, '提交后又 reset 回原 HEAD 也算');
  assert.equal(judge({ run: { ...ok, code: 1, stderr: 'ERROR: boom' }, last: '', before: s, after: s }).exit, EXIT.CODEX_FAILED);
  assert.equal(judge({ run: ok, last: '', before: s, after: s }).exit, EXIT.OUTPUT_MISSING);
  assert.equal(judge({ run: ok, last: '回复', before: s, after: s }).exit, EXIT.OK);
});

test('会话 ID 与报错行', () => {
  assert.equal(threadId(['x', JSON.stringify({ type: 'thread.started', thread_id: 't-1' })].join('\n')), 't-1');
  assert.equal(threadId('nothing'), null);
  assert.equal(errorLines('warn\nERROR: a\nhook\nERROR: a\nERROR: b'), 'ERROR: a\nERROR: b');
  assert.equal(errorLines('x\ny'), 'x\ny');
});

// 端到端：用假的 codex 跑 main()。给 Codex 的环境是白名单，测试变量传不进去，所以按旁边的 <假 codex>.json 决定行为
const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const { execSync } = require('child_process');
const cfg = JSON.parse(fs.readFileSync(__filename + '.json', 'utf8'));
const a = process.argv.slice(2); const out = a[a.indexOf('-o') + 1]; const mode = cfg.FAKE;
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake-1' }));
if (mode === 'ok') fs.writeFileSync(out, 'GIT_DIR=' + (process.env.GIT_DIR || '无') + ' token=' + (process.env.CLAUDE_CODE_MESSAGING_TOKEN || '无') + ' gcg=' + process.env.GIT_CONFIG_GLOBAL + ' gcd=' + (process.env.GIT_COMMON_DIR ? '有' : '无') + ' gst=' + execSync('git status --porcelain').toString().trim().length + ' cwd=' + a[a.indexOf('-C') + 1]);
if (mode === 'linklast') { fs.symlinkSync(cfg.FAKE_DIR, out); }
if (mode === 'forge') { fs.writeFileSync(require('path').join(a[a.indexOf('-C') + 1], '.git'), 'gitdir: ' + cfg.FAKE_DIR + '\\n'); fs.writeFileSync(out, 'done'); }
if (mode === 'commit') { execSync('git -c user.email=t@t -c user.name=t commit -q --allow-empty -m sneaky'); fs.writeFileSync(out, 'done'); }
if (mode === 'sleep') { if (cfg.FAKE_PIDFILE) fs.writeFileSync(cfg.FAKE_PIDFILE, String(process.pid)); setTimeout(() => {}, 60000); }
if (mode === 'orphan') { const g = require('child_process').spawn('sleep', ['300'], { stdio: 'ignore' }); fs.writeFileSync(cfg.FAKE_PIDFILE, String(g.pid)); fs.writeFileSync(out, 'done'); process.exit(0); }
`;

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return cond();
};

// FAKE、FAKE_PIDFILE 写进假 codex 旁边的 .json；其余照常进包装脚本的环境
function fakeEnv(env) {
  const { FAKE: mode, FAKE_PIDFILE, FAKE_DIR, ...rest } = env;
  if (rest.CODEX_WORKER_BIN && path.isAbsolute(rest.CODEX_WORKER_BIN) && mode) fs.writeFileSync(rest.CODEX_WORKER_BIN + '.json', JSON.stringify({ FAKE: mode, FAKE_PIDFILE, FAKE_DIR }));
  return rest;
}
function runMain(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...ENV, TMPDIR: SUB_TMP, ...fakeEnv(env) } });
}

test('端到端（假 codex）：成功、没有回复、超时、偷偷提交、主目录和脏工作树拒绝、Codex 拿不到 GIT_DIR', () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  try {
    let res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok', GIT_DIR: path.join(r.base, 'no-such.git'), CLAUDE_CODE_MESSAGING_TOKEN: 'secret' });
    assert.equal(res.status, EXIT.OK, res.stderr);
    assert.match(res.stdout, /GIT_DIR=无 /);
    assert.match(res.stdout, /token=无 /);
    assert.match(res.stdout, /gcg=\/dev\/null/);
    assert.match(res.stdout, /gcd=有 gst=0 /, 'Codex 拿到净化副本，git status 能跑');
    assert.ok(res.stdout.includes(`cwd=${r.wt}`));

    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'none' });
    assert.equal(res.status, EXIT.OUTPUT_MISSING);
    assert.match(res.stderr, /OUTPUT_MISSING/);

    res = runMain(['--timeout', '0.01', r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'sleep' });
    assert.equal(res.status, EXIT.TIMEOUT);

    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'commit' });
    assert.equal(res.status, EXIT.UNEXPECTED_COMMIT);
    assert.match(res.stderr, /UNEXPECTED_COMMIT/);

    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: path.join(r.base, 'missing-bin'), FAKE: 'ok' });
    assert.equal(res.status, EXIT.START_FAILED);

    assert.equal(runMain([r.main, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' }).status, EXIT.BAD_INPUT);
    fs.writeFileSync(path.join(r.wt, 'dirty.txt'), 'x');
    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.BAD_INPUT);
    assert.match(res.stderr, /没提交的改动/);
  } finally {
    r.cleanup();
  }
});

test('端到端（假 codex）：仓库配置里的 fsmonitor 不执行；Codex 改了 .git 文件算越界，下次派活也拒绝（第 7 轮 P1-09、P1-10）', () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  try {
    const canary = path.join(r.base, 'fsmonitor-ran');
    fs.writeFileSync(path.join(r.base, 'fsm.sh'), `#!/bin/sh\necho ran > "${canary}"\n`, { mode: 0o755 });
    git(r.main, 'config', 'core.fsmonitor', path.join(r.base, 'fsm.sh'));
    let res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.OK, res.stderr);
    assert.ok(!fs.existsSync(canary), '派活前后的 git 检查都没执行 fsmonitor');
    // Codex 把 .git 文件指向它在临时目录里造的假管理目录
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(SUB_TMP, 'cw-evil-')));
    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'forge', FAKE_DIR: path.join(scratch, 'evil', 'worktrees', 'x') });
    assert.equal(res.status, EXIT.UNEXPECTED_COMMIT, res.stderr);
    assert.match(res.stderr, /\.git 文件被改了/);
    fs.rmSync(scratch, { recursive: true, force: true });
    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.BAD_INPUT);
    assert.match(res.stderr, /Codex 能写的位置/);
    assert.ok(!fs.existsSync(canary));
  } finally {
    r.cleanup();
  }
});

test('宿主机要执行的程序：按 PATH 自己找绝对路径，相对路径项跳过，第一个落在 Codex 能写的位置就拒绝（第 8 轮 P1-13）', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(TEST_ROOT, 'cw-bin-')));
  try {
    const evil = path.join(base, 'evil');
    const good = path.join(base, 'good');
    for (const d of [evil, good]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    }
    fs.writeFileSync(path.join(base, 'noexec'), '');
    assert.deepEqual(resolveBin('tool', { pathEnv: `.:rel:${good}`, writable: [] }), { bin: path.join(good, 'tool') }, '. 和相对路径不认');
    assert.match(resolveBin('tool', { pathEnv: `${evil}:${good}`, writable: [evil] }).error, /Codex 能写的位置/);
    assert.deepEqual(resolveBin('tool', { pathEnv: `${good}:${evil}`, writable: [evil] }), { bin: path.join(good, 'tool') });
    fs.symlinkSync(path.join(evil, 'tool'), path.join(good, 'link'));
    assert.match(resolveBin('link', { pathEnv: good, writable: [evil] }).error, /Codex 能写的位置/, '链接指向可写位置也拒');
    assert.match(resolveBin('noexec', { pathEnv: base, writable: [] }).error, /找不到/);
    assert.match(resolveBin('a/b', { pathEnv: good, writable: [] }).error, /找不到/);
    assert.ok(resolveBin('git', { writable: [] }).bin, '本机 git 找得到');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('启动脚本的解释器：按 #! 解析并核实；env 只认 -S；给 Codex 的 PATH 去掉相对项和可写位置（第 9 轮 P1-13）', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(TEST_ROOT, 'cw-shebang-')));
  try {
    const evil = path.join(base, 'evil');
    const good = path.join(base, 'good');
    for (const d of [evil, good]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    }
    const script = (name, line) => {
      const f = path.join(base, name);
      fs.writeFileSync(f, `${line}\nconsole.log(1)\n`, { mode: 0o755 });
      return f;
    };
    const pathEnv = `${evil}:${good}:/usr/bin:/bin`;
    const w = { pathEnv, writable: [evil] };
    const a = script('a', '#!/usr/bin/env node');
    assert.deepEqual(launchCmd(a, w), { cmd: path.join(good, 'node'), args: [a] }, '跳过可写位置里的 node');
    const b = script('b', '#!/usr/bin/env -S node --no-warnings');
    assert.deepEqual(launchCmd(b, w), { cmd: path.join(good, 'node'), args: ['--no-warnings', b] });
    const c = script('c', `#!${path.join(evil, 'node')}`);
    assert.match(launchCmd(c, w).error, /Codex 能写的位置/, '绝对路径的解释器在可写位置：拒绝');
    const d = script('d', '#!/usr/bin/env -u X node');
    assert.match(launchCmd(d, w).error, /认不了的 env 选项/);
    const e = path.join(base, 'bin');
    fs.writeFileSync(e, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), { mode: 0o755 });
    assert.deepEqual(launchCmd(e, w), { cmd: e, args: [] }, '不是脚本直接执行');
    assert.equal(safePath(`.:rel:${evil}:${good}:/usr/bin`, [evil]), `${good}:/usr/bin`);
    // 经链接指进可写位置、末级目录还不存在：解析不出真实位置，去掉（第 10 轮 P2-15）
    fs.symlinkSync(evil, path.join(base, 'evil-alias'));
    assert.equal(safePath(`${path.join(base, 'evil-alias', 'bin')}:${good}`, [evil]), good);
    assert.equal(safePath(`${path.join(base, 'no-such')}:${good}`, []), good);
    assert.equal(codexEnv({ PATH: `.:${evil}:/bin` }, {}, [evil]).PATH, '/bin');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('工作树里的硬链接文件：派活前找出来拒绝，含忽略文件和深层目录，不跟随符号链接（第 11 轮 P1-14）', () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  try {
    assert.deepEqual(hardLinked(r.wt), { hits: [], errors: [], errorCount: 0 });
    const priv = path.join(r.base, 'private.dat');
    fs.writeFileSync(priv, 'PRIVATE');
    fs.writeFileSync(path.join(r.wt, '.gitignore'), 'cache/\n');
    git(r.wt, 'add', '.gitignore');
    git(r.wt, 'commit', '-qm', 'ignore');
    fs.mkdirSync(path.join(r.wt, 'cache', 'deep'), { recursive: true });
    fs.linkSync(priv, path.join(r.wt, 'cache', 'deep', 'alias.dat'));
    fs.symlinkSync(r.base, path.join(r.wt, 'cache', 'up'));
    // 两个名字都在工作树里（如 Rust 的 target/ 增量编译）：不拦
    fs.writeFileSync(path.join(r.wt, 'cache', 'a.o'), 'x');
    fs.linkSync(path.join(r.wt, 'cache', 'a.o'), path.join(r.wt, 'cache', 'deep', 'b.o'));
    assert.deepEqual(hardLinked(r.wt).hits, [{ file: path.join(r.wt, 'cache', 'deep', 'alias.dat'), nlink: 2 }], '只找到指向外面的这一个，没顺着 up 链接出去');
    const res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.BAD_INPUT, '被忽略的文件 git 看着干净，照样拒');
    assert.match(res.stderr, /硬链接文件[\s\S]*alias\.dat（链接数 2）[\s\S]*package-import-method=copy/);
    assert.equal(fs.readFileSync(priv, 'utf8'), 'PRIVATE');
    // 藏着硬链接的目录被改成 000：扫描不完整，整体拒绝，不当成「没找到」（第 12 轮 P1-14）
    const hidden = path.join(r.wt, 'cache', 'deep');
    fs.chmodSync(hidden, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        const scan = hardLinked(r.wt);
        assert.equal(scan.errorCount, 1);
        assert.match(scan.errors[0], /deep：EACCES/);
        const pidfile = path.join(r.base, 'ran');
        const res2 = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'sleep', FAKE_PIDFILE: pidfile });
        assert.equal(res2.status, EXIT.BAD_INPUT);
        assert.match(res2.stderr, /工作树没扫完（1 处读不了）[\s\S]*deep/);
        assert.ok(!fs.existsSync(pidfile), '假 codex 没被启动');
      }
    } finally {
      fs.chmodSync(hidden, 0o755);
    }
  } finally {
    r.cleanup();
  }
});

test('脚本自己的文件：只读普通文件，符号链接和多重硬链接当没有（第 8 轮 P1-12）', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(TEST_ROOT, 'cw-own-')));
  try {
    const f = path.join(base, 'last.md');
    fs.writeFileSync(f, ' hi \n');
    assert.equal(readOwnFile(f), 'hi');
    const secret = path.join(base, 'secret');
    fs.writeFileSync(secret, 'SECRET');
    fs.symlinkSync(secret, path.join(base, 'link.md'));
    assert.equal(readOwnFile(path.join(base, 'link.md')), '');
    fs.linkSync(secret, path.join(base, 'hard.md'));
    assert.equal(readOwnFile(path.join(base, 'hard.md')), '');
    assert.equal(readOwnFile(path.join(base, 'none.md')), '');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('端到端（假 codex）：回复文件被换成链接不读；--out 放工作树或临时目录拒绝，是链接不跟随写；PATH 里工作树的 git、codex 不执行（第 8 轮 P1-12、P1-13）', () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  try {
    const secret = path.join(r.base, 'secret.txt');
    fs.writeFileSync(secret, 'SECRET-123');
    let res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'linklast', FAKE_DIR: secret });
    assert.equal(res.status, EXIT.OUTPUT_MISSING, res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, /SECRET-123/);
    // --out
    res = runMain(['--out', path.join(r.wt, 'o.md'), r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.BAD_INPUT);
    assert.match(res.stderr, /--out 的位置/);
    res = runMain(['--out', path.join(SUB_TMP, 'cw-o.md'), r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.BAD_INPUT);
    const out = path.join(r.base, 'out', 'o.md');
    res = runMain(['--out', out, r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res.status, EXIT.OK, res.stderr);
    assert.match(fs.readFileSync(out, 'utf8'), /cwd=/);
    fs.rmSync(out);
    fs.symlinkSync(secret, out);
    res = runMain(['--out', out, r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(fs.readFileSync(secret, 'utf8'), 'SECRET-123', '不跟随链接写');
    assert.match(res.stderr, /--out 没写进去/);
    // --out 有硬链接别名：不截断、不写（第 10 轮 P1-12）
    fs.rmSync(out);
    fs.writeFileSync(out, 'KEEP-OUT');
    fs.linkSync(out, path.join(r.base, 'alias.md'));
    res = runMain(['--out', out, r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(fs.readFileSync(path.join(r.base, 'alias.md'), 'utf8'), 'KEEP-OUT');
    assert.match(res.stderr, /--out 没写进去.*链接数 2/);
    // 路径上某一段是 Codex 能写位置里的目录链接（工作树里、临时目录里），或者上层链接指进工作树：都在建目录前拒绝（第 9 轮 P1-12）
    const secretDir = path.join(r.base, 'secret-dir');
    fs.mkdirSync(secretDir);
    fs.writeFileSync(path.join(secretDir, 'keys'), 'KEEP');
    const tmpLink = fs.mkdtempSync(path.join(SUB_TMP, 'cw-link-'));
    fs.symlinkSync(secretDir, path.join(r.wt, 'output'));
    git(r.wt, 'add', 'output');
    git(r.wt, 'commit', '-qm', 'link');
    fs.symlinkSync(secretDir, path.join(tmpLink, 'output'));
    fs.symlinkSync(r.wt, path.join(r.base, 'to-wt'));
    for (const o of [path.join(r.wt, 'output', 'keys'), path.join(r.wt, 'output', 'new', 'keys'), path.join(tmpLink, 'output', 'keys'), path.join(r.base, 'to-wt', 'output', 'keys')]) {
      res = runMain(['--out', o, r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
      assert.equal(res.status, EXIT.BAD_INPUT, o);
      assert.match(res.stderr, /--out 的位置/, o);
    }
    assert.equal(fs.readFileSync(path.join(secretDir, 'keys'), 'utf8'), 'KEEP');
    assert.deepEqual(fs.readdirSync(secretDir), ['keys'], '外面没建出目录');
    git(r.wt, 'rm', '-q', 'output');
    git(r.wt, 'commit', '-qm', 'rm link');
    // PATH 里工作树排在前面，里面有 Codex 留下的 git、codex：不执行
    const canary = path.join(r.base, 'bin-ran');
    for (const name of ['git', 'codex']) fs.writeFileSync(path.join(r.wt, name), `#!/bin/sh\necho ${name} > "${canary}"\n`, { mode: 0o755 });
    git(r.wt, 'add', 'git', 'codex');
    git(r.wt, 'commit', '-q', '-m', 'bins');
    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: 'codex', FAKE: 'ok', PATH: `${r.wt}:${process.env.PATH}` });
    assert.equal(res.status, EXIT.BAD_INPUT);
    assert.match(res.stderr, /Codex 能写的位置/);
    assert.ok(!fs.existsSync(canary), 'git 没执行');
    fs.rmSync(path.join(r.wt, 'git'));
    git(r.wt, 'commit', '-qam', 'rm git');
    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: 'codex', FAKE: 'ok', PATH: `${r.wt}:${process.env.PATH}` });
    assert.equal(res.status, EXIT.BAD_INPUT);
    assert.match(res.stderr, /要执行的 codex/);
    assert.ok(!fs.existsSync(canary), 'codex 没执行');
    // 工作树里只有假 node，codex 本身可信（#!/usr/bin/env node）：假 node 不执行，派活照常（第 9 轮 P1-13）
    fs.rmSync(path.join(r.wt, 'codex'));
    fs.writeFileSync(path.join(r.wt, 'node'), `#!/bin/sh\necho node > "${canary}"\n`, { mode: 0o755 });
    git(r.wt, 'add', '-A');
    git(r.wt, 'commit', '-qm', 'node');
    res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok', PATH: `${r.wt}:.:${process.env.PATH}` });
    assert.equal(res.status, EXIT.OK, res.stderr);
    assert.ok(!fs.existsSync(canary), '假 node 没执行');
  } finally {
    r.cleanup();
  }
});

test('端到端（假 codex）：续接时会话原目录和这次的工作树不同就拒绝，相同才放行；找不到会话也拒绝', () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const home = path.join(r.base, 'home');
  const d = path.join(home, '.codex', 'sessions', '2026', '11', '27');
  fs.mkdirSync(d, { recursive: true });
  const write = (id, cwd) => fs.writeFileSync(path.join(d, `rollout-x-${id}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id, cwd } })}\n`);
  write('aaaa-1111', path.join(r.base, 'other-wt'));
  write('bbbb-2222', r.wt);
  try {
    let res = runMain(['--resume', 'aaaa-1111', r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok', HOME: home });
    assert.equal(res.status, EXIT.BAD_INPUT);
    assert.match(res.stderr, /拒绝续接/);
    assert.equal(runMain(['--resume', 'cccc-3333', r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok', HOME: home }).status, EXIT.BAD_INPUT);
    fs.writeFileSync(path.join(r.wt, 'prev.txt'), '上一轮留下的改动');
    res = runMain(['--resume', 'bbbb-2222', r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok', HOME: home });
    assert.equal(res.status, EXIT.OK, res.stderr);
    assert.match(res.stderr, /已有改动/);
  } finally {
    r.cleanup();
  }
});

test('端到端（假 codex）：Codex 退出后留下的孙进程被清掉；上层目录里的用户配置不误拒；项目级配置存在就拒绝', async () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const pidfile = path.join(r.base, 'pid');
  try {
    const res = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'orphan', FAKE_PIDFILE: pidfile });
    assert.equal(res.status, EXIT.OK, res.stderr);
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    assert.ok(await waitFor(() => !alive(pid)), `孙进程 ${pid} 还活着`);

    // 工作树在 CODEX_HOME 的上层目录下（常浩的项目都在家目录下，往上会经过 ~/.codex/config.toml）：不算项目配置
    const codexHome = path.join(r.base, '.codex');
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.x]\ncommand = "x"\n');
    const res1 = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok', CODEX_HOME: codexHome });
    assert.equal(res1.status, EXIT.OK, res1.stderr);

    fs.mkdirSync(path.join(r.wt, '.codex'));
    fs.writeFileSync(path.join(r.wt, '.codex', 'config.toml'), '[mcp_servers.x]\ncommand = "x"\n');
    git(r.wt, 'add', '.codex');
    git(r.wt, 'commit', '-q', '-m', 'add project config');
    const res2 = runMain([r.wt, 'T'], { CODEX_WORKER_BIN: bin, FAKE: 'ok' });
    assert.equal(res2.status, EXIT.BAD_INPUT);
    assert.match(res2.stderr, /MCP/);
  } finally {
    r.cleanup();
  }
});

test('端到端（假 codex）：包装脚本被 SIGTERM 时，Codex 进程组一起结束', async () => {
  const r = makeRepo();
  const bin = path.join(r.base, 'fake-codex');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const pidfile = path.join(r.base, 'pid');
  try {
    const p = spawn(process.execPath, [SCRIPT, r.wt, 'T'], { env: { ...ENV, TMPDIR: SUB_TMP, ...fakeEnv({ CODEX_WORKER_BIN: bin, FAKE: 'sleep', FAKE_PIDFILE: pidfile }) }, stdio: 'ignore' });
    assert.ok(await waitFor(() => fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8')), '假 codex 没起来');
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    const exited = new Promise(res => p.on('exit', (code, sig) => res({ code, sig })));
    p.kill('SIGTERM');
    const { code } = await exited;
    assert.equal(code, 143);
    assert.ok(await waitFor(() => !alive(pid)), `Codex 进程 ${pid} 还活着`);
  } finally {
    r.cleanup();
  }
});
