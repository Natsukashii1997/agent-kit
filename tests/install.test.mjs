import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { branchProblem, copyRuntime, installLocks, linkedSettings, realDir, RUNTIME_KEEP, releaseInstallLock, takeInstallLock, takeInstallLocks, ensureHandoffConfig, ensureOrganizeConfig, isOurHook, main, mergeHooks, mergeRules, ourHookGroups, ourPromptGroups, ourStartGroups, remindChangedAt, selfTest } from '../tools/install.mjs';

// 收子进程的全部输出（#230）：等 'close'（输出流读完），不等 'exit'（进程退出时输出可能还没读完，CI 上抢锁测试丢过一次「GOT」）。
// 报错和退出码一起收，断言失败时用 brief 带出来，进程真崩了也看得见
const collect = c => new Promise(resolve => {
  let out = '';
  let err = '';
  c.stdout?.on('data', d => (out += d));
  c.stderr?.on('data', d => (err += d));
  c.on('close', (code, signal) => resolve({ out: out.trim(), err: err.trim(), code, signal }));
});
const brief = r => `${r.out || '（空）'}${r.code ? ` 退出码 ${r.code}` : ''}${r.signal ? ` 信号 ${r.signal}` : ''}${r.err ? ` 报错：${r.err.split('\n')[0]}` : ''}`;

const quiet = fn => {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.error = err;
  }
};

test('合并 hook：保留别人的 hook，重复安装不会叠加', () => {
  const theirs = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-check.sh' }] };
  const start = { model: 'x', hooks: { PreToolUse: [theirs], Stop: [{ hooks: [{ type: 'command', command: 'notify' }] }] } };
  const once = mergeHooks(start, ourHookGroups('claude', '/n'));
  const twice = mergeHooks(once, ourHookGroups('claude', '/n'));
  assert.deepEqual(twice, once);
  assert.equal(once.model, 'x');
  assert.deepEqual(once.hooks.Stop, start.hooks.Stop);
  assert.deepEqual(once.hooks.PreToolUse[0], theirs);
  assert.equal(once.hooks.PreToolUse.filter(g => g.hooks.some(h => isOurHook(h))).length, 4, 'guard-git、lessons-remind、bash-precheck、retry-brake（restate-guard 不再挂 PreToolUse）');
  assert.equal(mergeHooks(start, ourHookGroups('codex', '/n')).hooks.PreToolUse.filter(g => g.hooks.some(h => isOurHook(h))).length, 2, 'Codex 没有 thinking-review 和 bash-precheck');
  const removed = mergeHooks(once, [], { remove: true });
  assert.deepEqual(removed, start);
});

test('合并先问规则：去重，卸载只去掉自己加的', () => {
  const start = { permissions: { allow: ['Bash(npm test)'], ask: ['Bash(rm *)'] } };
  const once = mergeRules(start, 'ask', ['Bash(gh pr merge *)', 'Bash(rm *)']);
  assert.deepEqual(once.permissions.ask, ['Bash(rm *)', 'Bash(gh pr merge *)']);
  assert.deepEqual(mergeRules(once, 'ask', ['Bash(gh pr merge *)']), once);
  assert.deepEqual(mergeRules(once, 'ask', ['Bash(gh pr merge *)'], { remove: true }), start);
  const denied = mergeRules(once, 'deny', ['Bash(git push --force * main)']);
  assert.deepEqual(denied.permissions.deny, ['Bash(git push --force * main)']);
  assert.deepEqual(denied.permissions.allow, ['Bash(npm test)']);
});

test('自检能在本机跑通', () => {
  assert.deepEqual(selfTest(), []);
});

test('不在 main 上：预览照常，--apply 拒绝且不写文件', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const env = { AGENT_KIT_STATE_DIR: path.join(home, 'state') };
  if (!branchProblem()) return; // 本仓库此刻就在 main 上时跳过
  assert.equal(quiet(() => main([], home, env)), 0);
  assert.equal(quiet(() => main(['--apply'], home, env)), 1);
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')));
});

test('整套安装：预览不写；--apply 写入、备份到状态目录、hook 指向副本；卸载只删自己加的规则', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const state = path.join(home, 'state');
  const env = { AGENT_KIT_STATE_DIR: state };
  const settings = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  // 用户原本就有一条和 agent-kit 同名的规则
  const original = { permissions: { allow: ['Bash(npm test)'], ask: ['Bash(git reset --hard *)'] }, autoMemoryEnabled: false };
  fs.writeFileSync(settings, JSON.stringify(original));
  const args = extra => [...extra, '--allow-any-branch'];

  assert.equal(quiet(() => main(args([]), home, env)), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), original, '预览不改文件');
  assert.ok(!fs.existsSync(path.join(home, '.codex')));
  assert.ok(!fs.existsSync(path.join(state, 'runtime')));

  assert.equal(quiet(() => main(args(['--apply']), home, env)), 0);
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(after.permissions.allow, ['Bash(npm test)']);
  assert.equal(after.autoMemoryEnabled, false);
  assert.deepEqual(after.permissions.ask, ['Bash(git reset --hard *)'], '#27 起不加先问规则，原有的不动');
  assert.ok(after.permissions.deny.includes('Bash(git push --force * main)'));
  assert.equal(after.hooks.PreToolUse.length, 4);
  assert.ok(!JSON.stringify(after.hooks.PreToolUse).includes('thinking-review-nudge'));
  assert.equal(after.hooks.PreToolUse[2].matcher, 'Bash');
  assert.ok(after.hooks.PreToolUse[2].hooks[0].command.endsWith('bash-precheck.mjs"'));
  assert.equal(after.hooks.PreToolUse[3].matcher, undefined, '连败刹车所有工具都要过');
  assert.ok(after.hooks.PreToolUse[3].hooks[0].command.endsWith('retry-brake.mjs"'));
  assert.equal(after.hooks.PreToolUse.length, 4, '先复述再动手任何时候不在中途拦工具（常浩 2026-12-08 定）');
  assert.ok(!JSON.stringify(after.hooks.PreToolUse).includes('restate-guard'));
  assert.equal(after.hooks.UserPromptSubmit.length, 4, 'thinking-review-nudge、首轮整理、上下文提醒和先复述的开工提醒');
  assert.ok(after.hooks.UserPromptSubmit[0].hooks[0].command.endsWith('thinking-review-nudge.mjs"'));
  // 首轮整理（#65）：两处都指向 runtime 副本，配置和运行记录在状态目录
  const organizeDir = path.join(state, 'session-organize-once');
  const organizeCmd = `"${path.join(state, 'runtime', 'hooks', 'session-organize-once', 'session_organize_once.py')}" --config "${path.join(organizeDir, 'config.json')}" --state-dir "${path.join(organizeDir, 'state')}"`;
  const [promptOrganize] = after.hooks.UserPromptSubmit[1].hooks;
  assert.ok(promptOrganize.command.endsWith(organizeCmd), promptOrganize.command);
  assert.equal(after.hooks.SessionStart.length, 1);
  assert.equal(after.hooks.Stop.length, 2, '收尾按钮框兜底（#150）、先复述再动手（#261）');
  assert.ok(after.hooks.Stop[0].hooks[0].command.endsWith(`${path.join(state, 'runtime', 'hooks', 'wrapup-guard.mjs')}"`), after.hooks.Stop[0].hooks[0].command);
  assert.ok(after.hooks.Stop[1].hooks[0].command.endsWith(`${path.join(state, 'runtime', 'hooks', 'restate-guard.mjs')}"`));
  assert.ok(after.hooks.UserPromptSubmit[3].hooks[0].command.endsWith(`${path.join(state, 'runtime', 'hooks', 'restate-guard.mjs')}"`));
  assert.equal(after.hooks.MessageDisplay, undefined, '第一版挂过的 MessageDisplay 不再挂');
  assert.equal(after.hooks.SessionStart[0].matcher, 'startup|fork');
  assert.deepEqual(after.hooks.SessionStart[0].hooks, [promptOrganize]);
  assert.equal(promptOrganize.timeout, 5);
  assert.equal(promptOrganize.statusMessage, '整理新会话');
  assert.ok(fs.existsSync(path.join(state, 'runtime', 'hooks', 'session-organize-once', 'session_organize_once.py')));
  assert.ok(!fs.existsSync(path.join(state, 'runtime', 'hooks', 'session-organize-once', '__pycache__')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(organizeDir, 'config.json'), 'utf8')), JSON.parse(fs.readFileSync(new URL('../config/session-organize-once.example.json', import.meta.url), 'utf8')), '没有旧配置时拷示例');
  const cmds = after.hooks.PreToolUse.flatMap(g => g.hooks);
  assert.ok(cmds.every(h => h.command.includes(path.join(state, 'runtime', 'hooks')) && h.timeout === (h.command.includes('guard-git.mjs') ? 30 : 10)), '合并前核对要读 PR、重算改动，guard-git 给 30 秒');
  assert.ok(fs.existsSync(path.join(state, 'runtime', 'LESSONS.md')));
  assert.ok(fs.existsSync(path.join(state, 'runtime', 'hooks', 'lib', 'common.mjs')));
  assert.equal(fs.readdirSync(path.dirname(settings)).filter(f => f.includes('bak')).length, 0, '备份不留在 ~/.claude 里');
  assert.equal(fs.readdirSync(path.join(state, 'backups')).length, 1);
  const manifest = JSON.parse(fs.readFileSync(path.join(state, 'install-manifest.json'), 'utf8'));
  assert.ok(!manifest.claude.ask.includes('Bash(git reset --hard *)'), '原有的同名规则不记成自己加的');
  const codexHooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  assert.ok(codexHooks.hooks.PreToolUse[0].hooks[0].command.endsWith('guard-git.mjs"'));
  assert.ok(fs.existsSync(path.join(home, '.codex', 'rules', 'agent-kit.rules')));

  // 装好的 hook 照设置里的命令原样跑得起来
  const guard = spawnSync('/bin/sh', ['-c', cmds[0].command], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push -f origin main' } }), encoding: 'utf8' });
  assert.match(guard.stdout, /"deny"/);
  const nudge = spawnSync('/bin/sh', ['-c', after.hooks.UserPromptSubmit[0].hooks[0].command], { input: JSON.stringify({ session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: '这个思维评审一下' }), encoding: 'utf8', env: { ...process.env, ...env } });
  assert.match(nudge.stdout, /thinking-review/);
  const precheck = spawnSync('/bin/sh', ['-c', cmds.find(c => c.command.includes('bash-precheck.mjs')).command], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cd /x && rm -f "$O"/*.zip' } }), encoding: 'utf8', env: { ...process.env, ...env, AGENT_KIT_NO_LOG: '1' } });
  assert.match(precheck.stdout, /"deny"/);
  // 首轮整理照设置里的命令原样跑：新会话先登记，首条消息再注入整理规则
  const desktop = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: 'local_test-1', CLAUDE_CODE_SESSION_ATTENDED: '1' };
  const runOrganize = event => spawnSync('/bin/sh', ['-c', promptOrganize.command], { input: JSON.stringify(event), encoding: 'utf8', env: desktop });
  assert.equal(runOrganize({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'org-1' }).status, 0);
  const organized = runOrganize({ hook_event_name: 'UserPromptSubmit', session_id: 'org-1', prompt_id: 'p-1', cwd: home, prompt: '做点事' });
  assert.match(organized.stdout, /additionalContext/);
  assert.match(fs.readFileSync(path.join(organizeDir, 'state', 'decisions.log'), 'utf8'), /armed[\s\S]*dispatched/);
  // 上下文提醒（#105）：发消息和工具调用后两处同一条命令，指向 runtime 副本；照设置里的命令原样跑，越过 50% 给提醒
  const handoffDir = path.join(state, 'context-handoff');
  const [promptHandoff] = after.hooks.UserPromptSubmit[2].hooks;
  assert.ok(promptHandoff.command.endsWith(`"${path.join(state, 'runtime', 'hooks', 'context-handoff', 'context_handoff.py')}" --config "${path.join(handoffDir, 'config.json')}" --state-dir "${path.join(handoffDir, 'state')}"`), promptHandoff.command);
  assert.equal(promptHandoff.statusMessage, '检查上下文用量');
  const postHandoff = after.hooks.PostToolUse.at(-1).hooks[0];
  assert.equal(postHandoff.command, promptHandoff.command);
  assert.equal(postHandoff.statusMessage, undefined, '工具调用后不显示状态，免得刷屏');
  const transcript = path.join(home, 't.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 600000 } } })}\n`);
  const reminded = spawnSync('/bin/sh', ['-c', postHandoff.command], { input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'h-1', transcript_path: transcript }), encoding: 'utf8' });
  assert.match(reminded.stdout, /会话自己启动，不等常浩点「开始」/);
  const handoffStateFiles = fs.readdirSync(path.join(handoffDir, 'state'));
  assert.equal(handoffStateFiles.filter(name => name.endsWith('.json')).length, 1, '提醒记录写在状态目录');
  assert.equal(handoffStateFiles.filter(name => name.endsWith('.lock')).length, 1, '会话锁写在状态目录');

  // 先复述的开工提醒照设置里的命令原样跑：常浩的消息注入提醒，驿窗转来的 ChatGPT 回信不注入
  const restateCmd = after.hooks.UserPromptSubmit[3].hooks[0].command;
  const remind = prompt => spawnSync('/bin/sh', ['-c', restateCmd], { input: JSON.stringify({ session_id: 's', hook_event_name: 'UserPromptSubmit', prompt }), encoding: 'utf8', env: { ...process.env, ...env, AGENT_KIT_NO_LOG: '1' } });
  assert.match(remind('改个按钮').stdout, /additionalContext[\s\S]*我的理解/);
  assert.equal(remind('ChatGPT 对「x」的审核意见（第 2 轮）').stdout, '');

  // 第一版把 restate-guard 挂在 PreToolUse 和 MessageDisplay 上：重装要清掉，且不动别人的 hook
  const legacy = JSON.parse(fs.readFileSync(settings, 'utf8'));
  const legacyHook = { hooks: [{ type: 'command', command: `"/n" "${path.join(state, 'runtime', 'hooks', 'restate-guard.mjs')}"`, timeout: 10 }] };
  legacy.hooks.PreToolUse.push(legacyHook);
  const ownNudge = legacy.hooks.UserPromptSubmit[0].hooks[0];
  const otherNudge = { type: 'command', command: '"/n" "/other-project/hooks/thinking-review-nudge.mjs"' };
  legacy.hooks.PreToolUse.push({ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit|ExitPlanMode', hooks: [ownNudge, otherNudge] });
  const lookalike = { hooks: [{ type: 'command', command: '"/n" "/other-project/hooks/restate-guard.mjs"' }] };
  legacy.hooks.MessageDisplay = [legacyHook, { hooks: [{ type: 'command', command: 'my-own-display.sh' }] }, lookalike];
  fs.writeFileSync(settings, JSON.stringify(legacy));
  assert.equal(quiet(() => main(args(['--apply']), home, env)), 0, '带着旧版挂载重装');
  const upgraded = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.ok(!JSON.stringify(upgraded.hooks.PreToolUse).includes('restate-guard'));
  assert.deepEqual(upgraded.hooks.MessageDisplay, [{ hooks: [{ type: 'command', command: 'my-own-display.sh' }] }, lookalike], '旧版挂在 MessageDisplay 的清掉，别人的留着，同名不同路径的也留着（审查 P2-04）');
  delete upgraded.hooks.MessageDisplay;
  assert.deepEqual(upgraded.hooks.PreToolUse.shift(), { matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit|ExitPlanMode', hooks: [otherNudge] }, '同组同名但不同路径的保留');
  assert.deepEqual(upgraded, after);
  fs.writeFileSync(settings, JSON.stringify(after));

  assert.equal(quiet(() => main(args(['--apply']), home, env)), 0, '重复安装');
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), after, '重复安装不改设置');

  assert.equal(quiet(() => main(['--uninstall', '--apply'], home, env)), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), original, '卸载后原有的同名规则还在，SessionStart 和 UserPromptSubmit 也一并去掉');
  assert.ok(fs.existsSync(path.join(organizeDir, 'config.json')), '卸载不删首轮整理配置');
  assert.ok(fs.existsSync(path.join(handoffDir, 'config.json')), '卸载不删上下文提醒配置');
  assert.ok(!fs.existsSync(path.join(home, '.codex', 'rules', 'agent-kit.rules')));
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex', 'rules')), [], '规则目录里不留备份');
  // 共用 git 钩子留着：各仓库的转发还指着它，删了那些仓库连普通提交都会被拦下（#141 审查）
  const runtimeAfter = path.join(state, 'runtime');
  assert.deepEqual(fs.readdirSync(runtimeAfter).sort(), ['git-hooks', 'hooks']);
  assert.deepEqual(fs.readdirSync(path.join(runtimeAfter, 'hooks')), ['lib']);
  assert.deepEqual(fs.readdirSync(path.join(runtimeAfter, 'hooks', 'lib')), ['common.mjs']);
  const load = spawnSync(process.execPath, ['--input-type=module', '-e',
    "await import('./git-hooks/pre-push.mjs'); await import('./git-hooks/commit-msg.mjs')"],
    { cwd: runtimeAfter, encoding: 'utf8' });
  assert.equal(load.status, 0, load.stderr);
  assert.ok(fs.existsSync(path.join(state, 'runtime', 'git-hooks', 'pre-push')));
  assert.ok(!fs.readdirSync(state).some(f => /^runtime\.(new|old)-/.test(f)), '重装用的临时目录不留下');
  assert.ok(!fs.existsSync(path.join(state, 'install-manifest.json')));
});

test('首轮整理：旧路径（~/.claude/hooks 下）的条目重装时换成 runtime 副本，同组里别人的 hook 保留', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const state = path.join(home, 'state');
  const settings = path.join(home, '.claude', 'settings.json');
  const legacy = path.join(home, '.claude', 'hooks', 'session-organize-once');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), JSON.stringify({ schema: 1, mine: true }));
  const legacyCmd = `/usr/bin/python3 "${path.join(legacy, 'session_organize_once.py')}" --config "${path.join(legacy, 'config.json')}" --state-dir "${path.join(legacy, 'state')}"`;
  const handoff = { type: 'command', command: 'node ~/.claude/hooks/context_handoff.mjs' };
  const theirStart = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] };
  fs.writeFileSync(settings, JSON.stringify({ hooks: {
    SessionStart: [theirStart, { matcher: 'startup|fork', hooks: [{ type: 'command', command: legacyCmd, timeout: 5 }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: legacyCmd, timeout: 5 }, handoff] }],
  } }));
  const run = extra => quiet(() => main([...extra, '--only', 'claude', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: state }));

  assert.equal(run(['--apply']), 0);
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  const all = ev => after.hooks[ev].flatMap(g => g.hooks.map(h => h.command));
  for (const ev of ['SessionStart', 'UserPromptSubmit']) {
    assert.ok(!all(ev).some(c => c.includes(legacy)), `${ev} 里旧路径已去掉`);
    assert.equal(all(ev).filter(c => c.includes(path.join(state, 'runtime', 'hooks', 'session-organize-once'))).length, 1, `${ev} 里只有一条新的`);
  }
  assert.deepEqual(after.hooks.SessionStart[0], theirStart, '别人的 SessionStart 保留');
  assert.deepEqual(after.hooks.UserPromptSubmit[0].hooks, [handoff], '同组里的 context_handoff 保留');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'session-organize-once', 'config.json'), 'utf8')), { schema: 1, mine: true }, '真实配置从旧位置迁过来');
  assert.ok(fs.existsSync(path.join(legacy, 'config.json')), '旧配置不删');

  assert.equal(run(['--uninstall', '--apply']), 0);
  const removed = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(removed.hooks.SessionStart, [theirStart], '卸载后 SessionStart 只剩别人的');
  assert.deepEqual(removed.hooks.UserPromptSubmit, [{ hooks: [handoff] }]);
});

test('首轮整理配置：已有不动、从旧位置迁移、拷示例；预览不写', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const sd = path.join(home, 'state');
  const dest = path.join(sd, 'session-organize-once', 'config.json');
  const example = fs.readFileSync(new URL('../config/session-organize-once.example.json', import.meta.url), 'utf8');

  assert.match(ensureOrganizeConfig(sd, home), /拷示例/);
  assert.ok(!fs.existsSync(dest), '预览不写');
  ensureOrganizeConfig(sd, home, { write: true });
  assert.equal(fs.readFileSync(dest, 'utf8'), example);

  fs.writeFileSync(dest, '{"schema":1,"edited":true}');
  const legacy = path.join(home, '.claude', 'hooks', 'session-organize-once');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"schema":1,"legacy":true}');
  assert.match(ensureOrganizeConfig(sd, home, { write: true }), /不动/);
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"schema":1,"edited":true}', '已有的不被旧配置或示例覆盖');

  fs.rmSync(dest);
  assert.match(ensureOrganizeConfig(sd, home, { write: true }), /迁移/);
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"schema":1,"legacy":true}');
});

test('首轮整理只装 Claude；命令带 --config 和 --state-dir', () => {
  assert.deepEqual(ourStartGroups('codex', '/py', '/s/runtime'), []);
  assert.deepEqual(ourPromptGroups('codex', '/n', '/s/runtime', '/py'), []);
  const [start] = ourStartGroups('claude', '/py', '/s/runtime');
  assert.equal(start.hooks[0].command, '"/py" "/s/runtime/hooks/session-organize-once/session_organize_once.py" --config "/s/session-organize-once/config.json" --state-dir "/s/session-organize-once/state"');
  assert.ok(isOurHook(start.hooks[0], { state: '/s' }));
  assert.deepEqual(ourPromptGroups('claude', '/n', '/s/runtime', '/py')[1].hooks, start.hooks);
});

test('Python 换成不随版本变的入口', async () => {
  const { stablePython } = await import('../tools/install.mjs');
  assert.equal(stablePython(p => p.includes('Versions/Current') || p === '/opt/homebrew/bin/python3'), '/Library/Frameworks/Python.framework/Versions/Current/bin/python3');
  assert.equal(stablePython(p => p === '/usr/bin/python3'), '/usr/bin/python3');
  assert.throws(() => stablePython(() => false), /请安装 Python/);
});

// 起真实子进程跑安装器，核对退出码和报错原文；python: false 时预加载一段代码，让 Python 3 的几个固定入口「不存在」
function runInstaller(args, home, state, { python = true } = {}) {
  const preload = `import fs from 'node:fs';
const real = fs.existsSync;
fs.existsSync = p => (/\\/bin\\/python3$/.test(String(p)) ? false : real(p));`;
  const env = { ...process.env, HOME: home, AGENT_KIT_STATE_DIR: state };
  delete env.CODEX_HOME;
  return spawnSync(process.execPath, [...(python ? [] : ['--import', `data:text/javascript,${encodeURIComponent(preload)}`]), path.join(import.meta.dirname, '..', 'tools', 'install.mjs'), ...args], { encoding: 'utf8', env });
}

test('没有 Python 3 固定入口：卸载照样完成并删干净，安装照旧报错、什么都不写（#109）', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-nopy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  const claude = path.join(home, '.claude', 'settings.json');
  const codex = path.join(home, '.codex', 'hooks.json');
  const mine = { model: 'x', permissions: { deny: ['Bash(my-own:*)'] }, hooks: { PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'other.sh' }] }] } };
  const mineCodex = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'theirs.sh' }] }] } };
  for (const [file, value] of [[claude, mine], [codex, mineCodex]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

  const refused = runInstaller(['--apply', '--allow-any-branch'], home, state, { python: false });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /安装中断：找不到 Python 3 的固定入口/);
  assert.deepEqual([read(claude), read(codex)], [mine, mineCodex], '安装报错时设置没改');
  assert.ok(!fs.existsSync(path.join(state, 'runtime')), '安装报错时没拷运行目录');

  const installed = runInstaller(['--apply', '--allow-any-branch'], home, state);
  assert.equal(installed.status, 0, `准备环境时安装失败：${installed.stderr}`);
  assert.notDeepEqual(read(claude), mine);

  const preview = runInstaller(['--uninstall'], home, state, { python: false });
  const removed = runInstaller(['--uninstall', '--apply'], home, state, { python: false });
  assert.deepEqual([preview.status, removed.status], [0, 0], `预览：${preview.stderr}\n卸载：${removed.stderr}`);
  assert.deepEqual(read(claude), mine, 'Claude 设置回到装之前，只剩你自己的');
  assert.deepEqual(read(codex), mineCodex, 'Codex 设置回到装之前');
  assert.ok(!fs.existsSync(path.join(home, '.codex', 'rules', 'agent-kit.rules')), 'Codex 规则文件删掉');
  assert.ok(!fs.existsSync(path.join(state, 'install-manifest.json')), '安装记录删掉');
  const runtime = path.join(state, 'runtime');
  assert.deepEqual(fs.readdirSync(runtime).sort(), ['git-hooks', 'hooks'], '运行目录只留 git 钩子和它依赖的共用模块');
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'hooks')), ['lib']);
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'hooks', 'lib')), ['common.mjs']);
});

test('isOurHook 按规范化后的脚本位置识别，不认别处同名脚本', () => {
  const state = path.join(os.tmpdir(), 'doctor-state');
  const script = path.join(state, 'runtime', 'hooks', 'guard-git.mjs');
  assert.equal(isOurHook({ command: `node "/tmp/other/hooks/guard-git.mjs"` }, { state }), false);
  for (const spelling of [script, script.replace('/runtime/', '/runtime/./'), script.replace('/runtime/hooks/', '/runtime/x/../hooks/'), script.replace('/hooks/', '//hooks/')]) {
    assert.equal(isOurHook({ command: `"/usr/bin/node" "${spelling}"` }, { state }), true, spelling);
  }
  const kit = path.join(os.tmpdir(), 'agent-kit');
  assert.equal(isOurHook({ command: `node "${path.join(kit, '.claude/worktrees/topic/hooks/guard-git.mjs')}"` }, { kit, state }), true);
  assert.equal(isOurHook({ command: `python3 "${path.join(os.tmpdir(), 'home/.claude/hooks/other/guard-git.mjs')}"` }, { home: path.join(os.tmpdir(), 'home'), state }), false);
  assert.equal(isOurHook({ command: `python3 "${path.join(os.tmpdir(), 'home/.claude/hooks/context-handoff/context_handoff.py')}"` }, { home: path.join(os.tmpdir(), 'home'), state }), true);
});

test('重装：以前装时加的、配置里已去掉的先问规则一并去掉，你自己的不动', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const state = path.join(home, 'state');
  const settings = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { ask: ['Bash(rm *)', 'Bash(gh pr merge *)', 'Bash(git clean *)'] } }));
  fs.writeFileSync(path.join(state, 'install-manifest.json'), JSON.stringify({ claude: { deny: [], ask: ['Bash(gh pr merge *)', 'Bash(git clean *)'] } }));
  assert.equal(quiet(() => main(['--apply', '--only', 'claude', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: state })), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).permissions.ask, ['Bash(rm *)']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'install-manifest.json'), 'utf8')).claude.ask, []);
});

test('settings.json 坏了：不写，报错', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{ broken');
  assert.throws(() => quiet(() => main(['--apply', '--only', 'claude', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: path.join(home, 'state') })), /不是合法 JSON/);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), '{ broken');
});

test('Homebrew 的 node 换成不随版本变的入口', async () => {
  const { stableNode } = await import('../tools/install.mjs');
  assert.equal(stableNode('/opt/homebrew/Cellar/node/22.9.0/bin/node', p => p === '/opt/homebrew/bin/node'), '/opt/homebrew/bin/node');
  assert.equal(stableNode('/usr/local/bin/node', () => true), '/usr/local/bin/node');
  assert.equal(stableNode('/opt/homebrew/Cellar/node/22.9.0/bin/node', () => false), '/opt/homebrew/Cellar/node/22.9.0/bin/node');
});

test('复制 hook 副本：仓库路径里有点开头的目录（如 .claude/worktrees）也整份复制，只跳过 hooks 里的隐藏文件和 __pycache__', () => {
  const kit = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-kit-')), '.claude', 'worktrees', 'x');
  fs.mkdirSync(path.join(kit, 'hooks', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'hooks', 'guard-git.mjs'), '');
  fs.writeFileSync(path.join(kit, 'hooks', 'lib', 'common.mjs'), '');
  fs.writeFileSync(path.join(kit, 'hooks', '.DS_Store'), '');
  fs.mkdirSync(path.join(kit, 'hooks', 'session-organize-once', '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'hooks', 'session-organize-once', 'session_organize_once.py'), '');
  fs.writeFileSync(path.join(kit, 'hooks', 'session-organize-once', '__pycache__', 'x.pyc'), '');
  fs.writeFileSync(path.join(kit, 'LESSONS.md'), '');
  // 共用 git 钩子（#133）：整份复制，入口不管原来有没有可执行位都给上
  fs.mkdirSync(path.join(kit, 'git-hooks', 'forward'), { recursive: true });
  for (const f of ['pre-push', 'commit-msg', 'forward/pre-push', 'forward/commit-msg', 'pre-push.mjs']) fs.writeFileSync(path.join(kit, 'git-hooks', f), '', { mode: 0o644 });
  fs.writeFileSync(path.join(kit, 'git-hooks', '.DS_Store'), '');
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-rt-')), 'runtime');
  copyRuntime(dest, kit);
  assert.deepEqual(fs.readdirSync(path.join(dest, 'hooks'), { recursive: true }).sort(), ['guard-git.mjs', 'lib', 'lib/common.mjs', 'session-organize-once', 'session-organize-once/session_organize_once.py']);
  assert.ok(fs.existsSync(path.join(dest, 'LESSONS.md')));
  assert.deepEqual(fs.readdirSync(path.join(dest, 'git-hooks'), { recursive: true }).sort(), ['commit-msg', 'forward', 'forward/commit-msg', 'forward/pre-push', 'pre-push', 'pre-push.mjs']);
  for (const f of ['pre-push', 'commit-msg', 'forward/pre-push', 'forward/commit-msg']) assert.equal(fs.statSync(path.join(dest, 'git-hooks', f)).mode & 0o777, 0o755, f);
});

test('坑提醒规则的变化时间（#133）：LESSONS.md 或 lessons-remind.mjs 和已装副本不同才更新，相同就沿用', () => {
  const kit = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-kit-'));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-rt-'));
  for (const root of [kit, runtime]) {
    fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, 'LESSONS.md'), '- 触发：`/tmp/`\n');
    fs.writeFileSync(path.join(root, 'hooks', 'lessons-remind.mjs'), 'v1');
  }
  const now = '2026-11-27T10:00:00.000Z';
  assert.equal(remindChangedAt(runtime, { remindChangedAt: '2026-11-21T09:00:00.000Z', installedAt: '2026-11-26T00:00:00.000Z' }, now, kit), '2026-11-21T09:00:00.000Z', '没变就沿用');
  assert.equal(remindChangedAt(runtime, { installedAt: '2026-11-26T00:00:00.000Z' }, now, kit), '2026-11-26T00:00:00.000Z', '旧记录没有这一项，退回上次安装时间');
  fs.writeFileSync(path.join(kit, 'LESSONS.md'), '- 触发：无\n');
  assert.equal(remindChangedAt(runtime, { remindChangedAt: '2026-11-21T09:00:00.000Z' }, now, kit), now, 'LESSONS 变了');
  fs.writeFileSync(path.join(kit, 'LESSONS.md'), '- 触发：`/tmp/`\n');
  fs.writeFileSync(path.join(kit, 'hooks', 'lessons-remind.mjs'), 'v2');
  assert.equal(remindChangedAt(runtime, { remindChangedAt: '2026-11-21T09:00:00.000Z' }, now, kit), now, '提醒钩子变了');
  assert.equal(remindChangedAt(path.join(runtime, '没有'), {}, now, kit), now, '第一次装');
});

test('上下文提醒（#105）：旧路径条目重装时换成 runtime 副本；合并记录后旧 state 备份并链接共用', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const state = path.join(home, 'state');
  const settings = path.join(home, '.claude', 'settings.json');
  const legacy = path.join(home, '.claude', 'hooks', 'context-handoff');
  fs.mkdirSync(path.join(legacy, 'state'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"context_window":200000,"thresholds":[0.6]}');
  fs.writeFileSync(path.join(legacy, 'state', 'aaa.json'), '[0.5]');
  fs.writeFileSync(path.join(legacy, 'state', 'bbb.json'), '[0.5, 0.7]');
  const legacyCmd = `/Library/Frameworks/Python.framework/Versions/3.14/bin/python3 ${path.join(legacy, 'context_handoff.py')}`;
  const theirs = { type: 'command', command: 'echo theirs' };
  fs.writeFileSync(settings, JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: legacyCmd, timeout: 5, statusMessage: '检查上下文用量' }, theirs] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: legacyCmd, timeout: 5 }] }],
  } }));
  // 状态目录里已有一条同名记录：与旧位置取阈值并集
  fs.mkdirSync(path.join(state, 'context-handoff', 'state'), { recursive: true });
  fs.writeFileSync(path.join(state, 'context-handoff', 'state', 'bbb.json'), '[0.5]');
  const run = extra => quiet(() => main([...extra, '--only', 'claude', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: state }));

  assert.match(ensureHandoffConfig(state, home), /迁移[\s\S]*2 条提醒记录/);
  assert.equal(run(['--apply']), 0);
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  const all = ev => after.hooks[ev].flatMap(g => g.hooks.map(h => h.command));
  for (const ev of ['UserPromptSubmit', 'PostToolUse']) {
    assert.ok(!all(ev).some(c => c.includes(legacy)), `${ev} 里旧路径已去掉`);
    assert.equal(all(ev).filter(c => c.includes(path.join(state, 'runtime', 'hooks', 'context-handoff'))).length, 1, `${ev} 里只有一条新的`);
  }
  assert.deepEqual(after.hooks.UserPromptSubmit[0].hooks, [theirs], '同组里别人的 hook 保留');
  const dir = path.join(state, 'context-handoff');
  assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), '{"context_window":200000,"thresholds":[0.6]}', '配置从旧位置迁过来');
  assert.equal(fs.readFileSync(path.join(dir, 'state', 'aaa.json'), 'utf8'), '[0.5]', '旧记录拷过来');
  assert.equal(fs.readFileSync(path.join(dir, 'state', 'bbb.json'), 'utf8'), '[0.5,0.7]', '已有同名记录与旧记录取并集');
  assert.ok(fs.lstatSync(path.join(legacy, 'state')).isSymbolicLink(), '旧 state 改成符号链接');
  assert.ok(fs.existsSync(path.join(legacy, 'config.json')), '旧位置的配置不删');
  assert.equal(fs.realpathSync(path.join(legacy, 'state')), fs.realpathSync(path.join(dir, 'state')), '旧位置和新位置共用记录');
  const backupRoot = path.join(state, 'backups');
  assert.ok(fs.readdirSync(backupRoot).some(stamp => fs.existsSync(path.join(backupRoot, stamp, 'context-handoff-state', 'aaa.json'))), '旧记录目录留在备份中');
  fs.writeFileSync(path.join(legacy, 'state', 'written-through-legacy.json'), '[0.6]');
  assert.equal(fs.readFileSync(path.join(dir, 'state', 'written-through-legacy.json'), 'utf8'), '[0.6]', '经旧路径写入，新路径立即可读');
  const target = fs.realpathSync(path.join(legacy, 'state'));
  assert.equal(run(['--apply']), 0);
  assert.equal(fs.realpathSync(path.join(legacy, 'state')), target, '再次安装保持链接目标不变');
  assert.match(ensureHandoffConfig(state, home), /已在[^；]*，不动$/, '再装一次：配置不动，没有要拷的记录');

  assert.equal(run(['--uninstall', '--apply']), 0);
  const removed = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(removed.hooks.UserPromptSubmit, [{ hooks: [theirs] }]);
  assert.equal(removed.hooks.PostToolUse, undefined, '卸载会一并去掉上下文提醒');
});

test('提醒记录迁移：同名记录阈值取并集、排序后写入', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const sd = path.join(home, 'state');
  const legacy = path.join(home, '.claude/hooks/context-handoff/state');
  const current = path.join(sd, 'context-handoff/state');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(current, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'same.json'), '[0.7,0.5]');
  fs.writeFileSync(path.join(current, 'same.json'), '[0.6,0.5]');
  ensureHandoffConfig(sd, home, { write: true });
  assert.equal(fs.readFileSync(path.join(current, 'same.json'), 'utf8'), '[0.5,0.6,0.7]');
});

test('提醒记录迁移：单边坏 JSON 或非数字列表时保留好的一份', () => {
  for (const [oldText, newText, expected] of [['{坏', '[0.6,0.5]', '[0.6,0.5]'], ['["坏"]', '[0.6,0.5]', '[0.6,0.5]'], ['[0.8]', '{坏', '[0.8]']]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
    const sd = path.join(home, 'state');
    const legacy = path.join(home, '.claude/hooks/context-handoff/state');
    const current = path.join(sd, 'context-handoff/state');
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(current, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'same.json'), oldText);
    fs.writeFileSync(path.join(current, 'same.json'), newText);
    ensureHandoffConfig(sd, home, { write: true });
    assert.equal(fs.readFileSync(path.join(current, 'same.json'), 'utf8'), expected);
  }
});

test('提醒记录迁移：新旧两边都坏时保留新位置原样', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const sd = path.join(home, 'state');
  const legacy = path.join(home, '.claude/hooks/context-handoff/state');
  const current = path.join(sd, 'context-handoff/state');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(current, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'same.json'), '{旧坏');
  fs.writeFileSync(path.join(current, 'same.json'), '{新坏');
  ensureHandoffConfig(sd, home, { write: true });
  assert.equal(fs.readFileSync(path.join(current, 'same.json'), 'utf8'), '{新坏');
});

test('提醒记录迁移：新位置没有同名文件时复制并规范化旧记录', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const sd = path.join(home, 'state');
  const legacy = path.join(home, '.claude/hooks/context-handoff/state');
  const current = path.join(sd, 'context-handoff/state');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'only.json'), '[0.7,0.5,0.7]');
  ensureHandoffConfig(sd, home, { write: true });
  assert.equal(fs.readFileSync(path.join(current, 'only.json'), 'utf8'), '[0.5,0.7]');
});

// 旧位置带一条提醒记录的临时 home（真实路径，免得 /var 和 /private/var 混着比）
function legacyHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-legacy-')));
  const sd = path.join(home, 'state');
  const legacyDir = path.join(home, '.claude', 'hooks', 'context-handoff');
  const legacy = path.join(legacyDir, 'state');
  const current = path.join(sd, 'context-handoff', 'state');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'old.json'), '[0.5]');
  t.after(() => {
    fs.chmodSync(fs.existsSync(legacyDir) ? legacyDir : home, 0o755);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, sd, legacyDir, legacy, current };
}
const backupsOf = sd => (fs.existsSync(path.join(sd, 'backups')) ? fs.readdirSync(path.join(sd, 'backups')).map(d => path.join(sd, 'backups', d, 'context-handoff-state')) : []);
const fail = (code, text) => Object.assign(new Error(`${code}: ${text}`), { code });

// 迁移失败时安装照样装完，再卸载回到装之前（#109 审查 P1-01）
function installsDespiteMigration({ home, sd, legacy }, why) {
  const settings = path.join(home, '.claude', 'settings.json');
  const mine = { model: 'x', permissions: { deny: ['Bash(my-own:*)'] } };
  fs.writeFileSync(settings, JSON.stringify(mine));
  const installed = runInstaller(['--apply', '--allow-any-branch'], home, sd);
  assert.equal(installed.status, 0, `安装中断了：${installed.stderr}`);
  assert.ok(fs.existsSync(path.join(sd, 'runtime', 'hooks', 'guard-git.mjs')), 'runtime 脚本在');
  assert.ok(fs.existsSync(path.join(sd, 'install-manifest.json')), '安装记录在');
  assert.match(installed.stdout, /⚠ 旧提醒记录没有迁移完/);
  assert.match(installed.stdout, why, '写明原因');
  assert.match(installed.stdout, /重跑 node tools\/install\.mjs --apply/, '写明怎么重试');
  assert.equal(fs.readFileSync(path.join(legacy, 'old.json'), 'utf8'), '[0.5]', '旧记录原样留着');
  assert.ok(!fs.lstatSync(legacy).isSymbolicLink());
  const removed = runInstaller(['--uninstall', '--apply'], home, sd);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), mine, '卸载零残留');
  assert.ok(!fs.existsSync(path.join(sd, 'install-manifest.json')));
}

test('提醒记录迁移失败不中断安装：旧目录不可写', { skip: process.getuid?.() === 0 && 'root 不受目录权限限制' }, t => {
  const box = legacyHome(t);
  fs.chmodSync(box.legacyDir, 0o555);
  installsDespiteMigration(box, /EACCES|EPERM/);
});

test('提醒记录迁移失败不中断安装：新位置同名的是目录', t => {
  const box = legacyHome(t);
  fs.mkdirSync(path.join(box.current, 'old.json', 'x'), { recursive: true });
  installsDespiteMigration(box, /EISDIR|ENOTEMPTY|EEXIST/);
  assert.deepEqual(fs.readdirSync(box.current), ['old.json'], '不留临时文件');
});

test('提醒记录迁移：移不走（跨卷）时旧目录原样留着', t => {
  const { home, sd, legacy, current } = legacyHome(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === legacy) throw fail('EXDEV', 'cross-device link not permitted');
    return rename(from, to);
  });
  const said = ensureHandoffConfig(sd, home, { write: true });
  assert.match(said, /⚠ 旧提醒记录没有迁移完[\s\S]*EXDEV/);
  assert.match(said, /不在同一个卷/);
  assert.equal(fs.readFileSync(path.join(legacy, 'old.json'), 'utf8'), '[0.5]');
  assert.equal(fs.readFileSync(path.join(current, 'old.json'), 'utf8'), '[0.5]', '已并入的留在新位置');
  assert.deepEqual(fs.readdirSync(path.join(sd, 'backups')), [], '不留空的备份目录');
});

test('提醒记录迁移：建链接失败时把旧目录放回去', t => {
  const { home, sd, legacy } = legacyHome(t);
  t.mock.method(fs, 'symlinkSync', () => { throw fail('EPERM', 'operation not permitted, symlink'); });
  const said = ensureHandoffConfig(sd, home, { write: true });
  assert.match(said, /⚠ 旧提醒记录没有迁移完[\s\S]*EPERM/);
  assert.equal(fs.readFileSync(path.join(legacy, 'old.json'), 'utf8'), '[0.5]', '旧目录放回原处');
  assert.deepEqual(fs.readdirSync(path.join(sd, 'backups')), [], '不留空的备份目录');
});

test('提醒记录迁移：建链接时旧目录被别的会话重建，放不回去就写明备份在哪', t => {
  const { home, sd, legacy } = legacyHome(t);
  t.mock.method(fs, 'symlinkSync', () => {
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'fresh.json'), '[0.7]');
    throw fail('EEXIST', 'file already exists, symlink');
  });
  const said = ensureHandoffConfig(sd, home, { write: true });
  const [backup] = backupsOf(sd);
  assert.ok(said.includes(`旧记录完整留在 ${backup}`), said);
  assert.equal(fs.readFileSync(path.join(backup, 'old.json'), 'utf8'), '[0.5]');
  assert.equal(fs.readFileSync(path.join(legacy, 'fresh.json'), 'utf8'), '[0.7]', '别的会话新写的不动');
  t.mock.restoreAll();
  ensureHandoffConfig(sd, home, { write: true });
  assert.equal(fs.readFileSync(path.join(sd, 'context-handoff', 'state', 'fresh.json'), 'utf8'), '[0.7]', '重试时接着并入');
  assert.ok(fs.lstatSync(legacy).isSymbolicLink());
});

test('提醒记录迁移：新旧位置其实是同一个目录时不动（#109 审查 P2-01）', t => {
  for (const layout of ['旧目录链接到新目录', '新 state 链接到旧 state']) {
    const { home, sd, legacyDir, legacy, current } = legacyHome(t);
    if (layout === '旧目录链接到新目录') {
      fs.mkdirSync(sd);
      fs.renameSync(legacyDir, path.dirname(current));
      fs.symlinkSync(path.dirname(current), legacyDir, 'dir');
    } else {
      fs.mkdirSync(path.dirname(current), { recursive: true });
      fs.symlinkSync(legacy, current, 'dir');
    }
    assert.doesNotMatch(ensureHandoffConfig(sd, home), /待并入|移到/, layout);
    assert.doesNotMatch(ensureHandoffConfig(sd, home, { write: true }), /⚠|已移到/, layout);
    for (const dir of [legacy, current]) assert.equal(fs.readFileSync(path.join(dir, 'old.json'), 'utf8'), '[0.5]', `${layout}：${dir}`);
    assert.deepEqual(backupsOf(sd), [], `${layout}：没有移走`);
  }
});

test('提醒记录迁移：装完写明移到哪里、并入几条；没有记录时预览也说会移走（#109 审查 P3-01）', t => {
  const { home, sd, legacy } = legacyHome(t);
  fs.writeFileSync(path.join(legacy, 'bad.json'), '{坏');
  const done = runInstaller(['--apply', '--allow-any-branch', '--only', 'claude'], home, sd);
  assert.equal(done.status, 0, done.stderr);
  const [backup] = backupsOf(sd).filter(d => fs.existsSync(d));
  assert.ok(done.stdout.includes(`旧位置的提醒记录已并入 1 条（另有 1 条读不出，没并入）；旧 state 已移到 ${backup}`), done.stdout);
  assert.doesNotMatch(done.stdout, /待并入/, '装完不再写成待办');

  const empty = legacyHome(t);
  fs.rmSync(path.join(empty.legacy, 'old.json'));
  assert.match(ensureHandoffConfig(empty.sd, empty.home), /旧位置没有提醒记录[\s\S]*旧 state 会移到/);
});

test('isOurHook 先按 shell 规则展开 ~、$HOME 和 env 写法；重装不重复登记（#109 审查 P2-02）', t => {
  const { home, sd } = legacyHome(t);
  const rel = '.claude/hooks/context-handoff/context_handoff.py';
  const ours = [
    `python3 ~/${rel}`, `python3 $HOME/${rel}`, `python3 "$HOME/${rel}"`, `python3 "\${HOME}/${rel}"`, `python3 "$HOME"/${rel}`,
    `/usr/bin/env python3 ~/${rel}`, `/usr/bin/env python3 "${home}/${rel}"`, `env PYTHONUTF8=1 python3 $HOME/${rel}`,
  ];
  for (const command of ours) assert.equal(isOurHook({ command }, { home, state: sd }), true, command);
  const theirs = [
    `python3 '$HOME/${rel}'`, `python3 "~/${rel}"`, `python3 $HOMEBREW/${rel}`, `python3 ~other/${rel}`, `/usr/bin/env python3 ~/other/context_handoff.py`, `/usr/bin/env python3`, `python3 "没收尾 ${rel}`,
  ];
  for (const command of theirs) assert.equal(isOurHook({ command }, { home, state: sd }), false, command);
  const settings = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: ours.map(command => ({ type: 'command', command })) }] } }));
  assert.equal(quiet(() => main(['--apply', '--only', 'claude', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: sd })), 0);
  const commands = JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.UserPromptSubmit.flatMap(g => g.hooks.map(h => h.command));
  assert.equal(commands.filter(c => c.includes('context_handoff.py')).length, 1, commands.join('\n'));
});

test('上下文提醒配置：没有旧位置时拷示例；预览不写', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const sd = path.join(home, 'state');
  const dest = path.join(sd, 'context-handoff', 'config.json');
  assert.match(ensureHandoffConfig(sd, home), /拷示例/);
  assert.ok(!fs.existsSync(dest), '预览不写');
  ensureHandoffConfig(sd, home, { write: true });
  assert.equal(fs.readFileSync(dest, 'utf8'), fs.readFileSync(new URL('../config/context-handoff.example.json', import.meta.url), 'utf8'));
});

// 一份最小的 agent-kit：copyRuntime 要的 hooks/、LESSONS.md、git-hooks/（入口里写着版本号，方便看换没换上）
function miniKit(version) {
  const kit = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-kit-'));
  fs.mkdirSync(path.join(kit, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'hooks', 'guard-git.mjs'), version);
  fs.writeFileSync(path.join(kit, 'LESSONS.md'), version);
  fs.mkdirSync(path.join(kit, 'git-hooks', 'forward'), { recursive: true });
  for (const f of ['pre-push', 'commit-msg', 'forward/pre-push', 'forward/commit-msg']) fs.writeFileSync(path.join(kit, 'git-hooks', f), `#!/bin/sh\n# ${version}\n`);
  fs.writeFileSync(path.join(kit, 'git-hooks', 'pre-push.mjs'), version);
  return kit;
}

test('运行目录换版本（#141 审查 P1-01）：旧装法的真目录换成符号链接；再装只换链接；拷到一半失败不动旧版本；旧版本只留最近两份', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const runtime = path.join(state, 'runtime');
  // 旧装法留下的真目录
  fs.mkdirSync(path.join(runtime, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'LESSONS.md'), 'legacy');
  copyRuntime(runtime, miniKit('v1'));
  assert.ok(fs.lstatSync(runtime).isSymbolicLink(), '换成符号链接');
  assert.equal(fs.readFileSync(path.join(runtime, 'LESSONS.md'), 'utf8'), 'v1');
  assert.ok(fs.readdirSync(`${runtime}-versions`).some(f => f.startsWith('legacy-')), '旧目录挪进 runtime-versions 当上一版');
  assert.equal(fs.statSync(path.join(runtime, 'git-hooks', 'pre-push')).mode & 0o777, 0o755);

  // 上次安装被杀留下的临时链接，下次装时清掉
  fs.symlinkSync('runtime-versions/没有', `${runtime}.link-99999`);
  copyRuntime(runtime, miniKit('v2'));
  assert.equal(fs.readFileSync(path.join(runtime, 'git-hooks', 'pre-push.mjs'), 'utf8'), 'v2');
  assert.ok(!fs.readdirSync(state).some(f => f.includes('.link-')), '临时链接清掉了');

  // 拷到一半失败（这份 kit 缺 forward/commit-msg，给可执行位时抛错）：runtime 还指着 v2，拷了一半的目录清掉
  const before = fs.readdirSync(`${runtime}-versions`).sort();
  const broken = miniKit('v3');
  fs.rmSync(path.join(broken, 'git-hooks', 'forward', 'commit-msg'));
  assert.throws(() => copyRuntime(runtime, broken));
  assert.throws(() => copyRuntime(runtime, broken), '连着失败两次');
  assert.equal(fs.readFileSync(path.join(runtime, 'git-hooks', 'pre-push.mjs'), 'utf8'), 'v2');
  assert.deepEqual(fs.readdirSync(`${runtime}-versions`).sort(), before, '没留下拷了一半的目录');
  // 就算留下了（比如被 kill -9）：没有完成标记，不占旧版本的名额，切换前那一版（v2）一定留着（#141 审查 P2-06）
  const v2 = fs.readlinkSync(runtime);
  for (const n of ['半截a', '半截b']) fs.mkdirSync(path.join(`${runtime}-versions`, n));
  copyRuntime(runtime, miniKit('v3ok'));
  assert.ok(fs.existsSync(path.join(state, v2, 'LESSONS.md')), '上一版 v2 还在');
  assert.ok(!fs.readdirSync(`${runtime}-versions`).some(f => f.startsWith('半截')), '没完成标记的删掉');

  for (const v of ['v4', 'v5', 'v6']) copyRuntime(runtime, miniKit(v));
  const prevV5 = fs.readdirSync(`${runtime}-versions`).find(f => fs.existsSync(path.join(`${runtime}-versions`, f, 'LESSONS.md')) && fs.readFileSync(path.join(`${runtime}-versions`, f, 'LESSONS.md'), 'utf8') === 'v5');
  assert.ok(prevV5, '切换前那一版 v5 留着');
  assert.equal(fs.readFileSync(path.join(runtime, 'LESSONS.md'), 'utf8'), 'v6');
  assert.equal(fs.readdirSync(`${runtime}-versions`).length, RUNTIME_KEEP + 1, '当前一份加最近两份旧的');
});

test('运行目录换版本时一直有人在读（#141 审查 P1-01）：连换 30 次，读的一方一次都没碰到缺文件', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const runtime = path.join(state, 'runtime');
  copyRuntime(runtime, miniKit('v0'));
  // 和各仓库的转发一样：[ -x .../git-hooks/pre-push ]，再读一份实现文件
  const reader = spawn('sh', ['-c', 'echo READY; n=0; while :; do n=$((n+1)); [ -x "$R/git-hooks/pre-push" ] && [ -f "$R/git-hooks/pre-push.mjs" ] && [ -f "$R/LESSONS.md" ] || echo "MISSING $n"; [ -f "$R.stop" ] && { echo "DONE $n"; exit 0; }; done'], { env: { ...process.env, R: runtime } });
  let out = '';
  reader.stdout.on('data', d => (out += d));
  const done = new Promise(resolve => reader.on('close', resolve)); // 等输出读完再查 DONE（#230）
  // 等读的一方真的跑起来再开始换；等待只看它的输出，不设和机器快慢挂钩的短时限（G-30）
  while (!out.includes('READY')) await new Promise(r => setTimeout(r, 20));
  const kits = Array.from({ length: 30 }, (_, i) => miniKit(`v${i + 1}`));
  for (const kit of kits) copyRuntime(runtime, kit);
  fs.writeFileSync(`${runtime}.stop`, '');
  await done;
  assert.doesNotMatch(out, /MISSING/, out.slice(0, 500));
  assert.match(out, /DONE \d+/);
  assert.equal(fs.readFileSync(path.join(runtime, 'LESSONS.md'), 'utf8'), 'v30');
});

test('安装锁（#141 审查 P1-01、P1-04）：有人在装就拒绝、什么都不写；持锁进程不在了也不自动回收，说清楚让人删；放锁只放自己的', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const state = path.join(home, 'state');
  const env = { AGENT_KIT_STATE_DIR: state };
  const mine = takeInstallLock(state, process.pid);
  assert.ok(mine.token);
  assert.deepEqual(takeInstallLock(state, process.pid), { holder: process.pid, alive: true, complete: true }, '第二个拿不到');
  assert.deepEqual(fs.readdirSync(path.join(state, 'install.lock')).sort(), ['pid', 'token'], '锁里只有进程号和口令，没有临时文件');
  let err = '';
  const log = console.error;
  console.error = m => (err += m);
  try {
    assert.equal(main(['--apply', '--allow-any-branch'], home, env), 1, '本进程持着锁：当成另一个安装在跑');
  } finally {
    console.error = log;
  }
  assert.match(err, /另一个安装正在跑（进程 \d+）/);
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')));
  assert.ok(!fs.existsSync(path.join(state, 'runtime')));
  releaseInstallLock(state, '别人的口令');
  assert.ok(fs.existsSync(path.join(state, 'install.lock')), '口令不对不放');
  releaseInstallLock(state, mine.token);
  assert.ok(!fs.existsSync(path.join(state, 'install.lock')));

  // 上次被杀留下的锁：不自动回收，拒装并说怎么删
  fs.mkdirSync(path.join(state, 'install.lock'));
  fs.writeFileSync(path.join(state, 'install.lock', 'pid'), '99999999');
  fs.writeFileSync(path.join(state, 'install.lock', 'token'), '上次的口令');
  err = '';
  console.error = m => (err += m);
  try {
    assert.equal(main(['--apply', '--allow-any-branch'], home, env), 1);
  } finally {
    console.error = log;
  }
  assert.match(err, /记的进程 99999999 已经不在.*删掉这个目录/);
  assert.ok(fs.existsSync(path.join(state, 'install.lock')), '旧锁原样留着');
  fs.rmSync(path.join(state, 'install.lock'), { recursive: true });
  assert.equal(quiet(() => main(['--apply', '--allow-any-branch'], home, env)), 0);
  assert.ok(fs.lstatSync(path.join(state, 'runtime')).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(state, 'install.lock')), '装完放开锁');
});

test('安装锁（#141 第 3 轮审查 P1-04）：锁目录已在就拿不到，空的、只写了一半的也一样，不会被替换；拒装并说清楚', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const state = path.join(home, 'state');
  const lock = path.join(state, 'install.lock');
  // 旧版安装器「先 mkdir 再写进程号」的那一下：锁目录是空的
  fs.mkdirSync(lock, { recursive: true });
  const before = fs.statSync(lock).ino;
  assert.deepEqual(takeInstallLock(state), { holder: 0, alive: false, complete: false });
  assert.equal(fs.statSync(lock).ino, before, '空锁目录原样留着，没被换掉');
  assert.deepEqual(fs.readdirSync(lock), [], '也没往别人的锁里写东西');
  // 只写了进程号、还没写口令（持锁进程还活着）：照样拿不到
  fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
  assert.deepEqual(takeInstallLock(state), { holder: process.pid, alive: true, complete: false });
  fs.rmSync(path.join(lock, 'pid'));
  let err = '';
  const log = console.error;
  console.error = m => (err += m);
  try {
    assert.equal(main(['--apply', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: state }), 1);
  } finally {
    console.error = log;
  }
  assert.match(err, /里面还没写完.*删掉这个目录/);
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')), '什么都没写');
});

test('安装锁的范围（#141 审查 P1-04）：要写的地方各一把——Claude 设置、Codex 设置和规则目录（含自定义 CODEX_HOME）、状态目录；取真实路径，不跟 AGENT_KIT_STATE_DIR、XDG_STATE_HOME 变', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-')));
  const a = path.join(home, 'state-a');
  const n = 'agent-kit-install.lock';
  const claude = { dir: path.join(home, '.claude'), name: n };
  const codex = { dir: path.join(home, '.codex'), name: n };
  const rules = { dir: path.join(home, '.codex', 'rules'), name: n };
  assert.deepEqual(installLocks(home, { AGENT_KIT_STATE_DIR: a }, {}, 'darwin'), [claude, codex, rules, { dir: a, name: 'install.lock' }]);
  assert.deepEqual(installLocks(home, {}, {}, 'darwin').map(l => l.dir), [claude.dir, codex.dir, rules.dir, path.join(home, 'Library', 'Application Support', 'agent-kit')]);
  // Linux 上 XDG_STATE_HOME 只改状态目录那把，Claude、Codex 那几把不变
  const x = path.join(home, 'xdg-a');
  assert.deepEqual(installLocks(home, { XDG_STATE_HOME: x }, {}, 'linux'), [claude, codex, rules, { dir: path.join(x, 'agent-kit'), name: 'install.lock' }]);
  // 自定义 CODEX_HOME 在 home 外面：锁加在它那里
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-codex-')));
  assert.ok(installLocks(home, { CODEX_HOME: shared }, {}, 'darwin').some(l => l.dir === shared));
  // --only claude 不写 Codex，不锁它
  assert.ok(!installLocks(home, {}, { codex: false }, 'darwin').some(l => l.dir.startsWith(codex.dir)));
  // 走符号链接得到的路径和真实路径算同一把，不会拿两次把自己挡住
  const alias = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-alias-')), 'h');
  fs.symlinkSync(home, alias);
  assert.deepEqual(installLocks(alias, { AGENT_KIT_STATE_DIR: a }, {}, 'darwin'), installLocks(home, { AGENT_KIT_STATE_DIR: a }, {}, 'darwin'));
});

test('设置文件是符号链接就拒装（#141 审查 P1-04）：settings.json、hooks.json、agent-kit.rules 本身是链接（绝对、相对、指向不存在的位置、套在目录链接里），什么都不写；--only 只查要装的那边', () => {
  const tryMain = (home, env, extra = []) => {
    let err = '';
    const log = console.error;
    console.error = m => (err += m);
    try {
      return { code: main(['--apply', '--allow-any-branch', ...extra], home, env), err };
    } finally {
      console.error = log;
    }
  };
  const mk = p => fs.mkdirSync(p, { recursive: true });
  const cases = {
    'settings.json 绝对链接': (h, s) => { mk(path.join(h, '.claude')); fs.writeFileSync(path.join(s, 'settings.json'), '{}\n'); fs.symlinkSync(path.join(s, 'settings.json'), path.join(h, '.claude', 'settings.json')); return 'claude'; },
    'hooks.json 相对链接': (h, s) => { mk(path.join(h, '.codex')); fs.writeFileSync(path.join(s, 'hooks.json'), '{}\n'); fs.symlinkSync(path.relative(path.join(h, '.codex'), path.join(s, 'hooks.json')), path.join(h, '.codex', 'hooks.json')); return 'codex'; },
    'agent-kit.rules 指向还不存在的文件': (h, s) => { mk(path.join(h, '.codex', 'rules')); fs.symlinkSync(path.join(s, 'agent-kit.rules'), path.join(h, '.codex', 'rules', 'agent-kit.rules')); return 'codex'; },
    // 上一轮审查复现的组合：rules 目录是链接，里面的 agent-kit.rules 又是相对链接
    'rules 目录链接里套相对文件链接': (h, s) => { mk(path.join(h, '.codex')); mk(path.join(s, 'rules')); mk(path.join(s, 'real')); fs.symlinkSync(path.join(s, 'rules'), path.join(h, '.codex', 'rules')); try { fs.symlinkSync('../real/agent-kit.rules', path.join(s, 'rules', 'agent-kit.rules')); } catch {} return 'codex'; },
  };
  for (const [label, link] of Object.entries(cases)) {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-shared-'));
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
    const side = link(h, shared);
    const env = { AGENT_KIT_STATE_DIR: path.join(h, 'state') };
    assert.ok(linkedSettings(h, env).length, label);
    const snap = () => fs.readdirSync(shared, { recursive: true }).sort().map(f => [f, fs.statSync(path.join(shared, f), { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(path.join(shared, f), 'utf8') : null]);
    const before = snap();
    const r = tryMain(h, env);
    assert.equal(r.code, 1, label);
    assert.match(r.err, /设置文件是符号链接，安装不支持/, label);
    assert.ok(!fs.existsSync(path.join(h, 'state')), `${label}：没拿锁、没写运行目录`);
    assert.deepEqual(snap(), before, `${label}：链接指向的位置一点没动`);
    // --only 另一边：不查这一边的链接
    const otherSide = side === 'claude' ? 'codex' : 'claude';
    assert.deepEqual(linkedSettings(h, env, { claude: otherSide === 'claude', codex: otherSide === 'codex' }), [], `${label}：--only ${otherSide} 不查`);
  }
});

test('上级目录是符号链接照常装（#141 审查 P1-04）：两个 home 的 rules 目录或 CODEX_HOME 链到同一处，锁加在真实目录上，第一个持锁时第二个拒装', () => {
  const tryMain = (home, env) => {
    let err = '';
    const log = console.error;
    console.error = m => (err += m);
    try {
      return { code: main(['--apply', '--allow-any-branch'], home, env), err };
    } finally {
      console.error = log;
    }
  };
  const mk = p => fs.mkdirSync(p, { recursive: true });
  const cases = {
    'rules 目录链到同一个目录': (h, s) => { mk(path.join(h, '.codex')); mk(path.join(s, 'rules')); fs.symlinkSync(path.join(s, 'rules'), path.join(h, '.codex', 'rules')); return path.join(s, 'rules'); },
    '.codex 相对链接到同一个目录': (h, s) => { mk(path.join(s, 'codex')); fs.symlinkSync(path.relative(h, path.join(s, 'codex')), path.join(h, '.codex')); return path.join(s, 'codex'); },
  };
  for (const [label, link] of Object.entries(cases)) {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-shared-'));
    const [h1, h2] = [0, 1].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-')));
    let target;
    for (const h of [h1, h2]) target = link(h, shared);
    const env = h => ({ AGENT_KIT_STATE_DIR: path.join(h, 'state') });
    assert.ok(installLocks(h1, env(h1)).some(l => l.dir === fs.realpathSync(target)), `${label}：锁加在共享位置`);
    const held = takeInstallLocks(installLocks(h1, env(h1)));
    assert.ok(held.got, label);
    const before = fs.readdirSync(target).sort();
    const r = tryMain(h2, env(h2));
    assert.equal(r.code, 1, label);
    assert.match(r.err, /另一个安装正在跑/, label);
    assert.deepEqual(fs.readdirSync(target).sort(), before, `${label}：共享目录没被第二个安装写`);
    assert.ok(!fs.existsSync(path.join(h2, 'state', 'runtime')), `${label}：第二个安装没进写入阶段`);
    for (const g of held.got) releaseInstallLock(g.dir, g.token, g.name);
  }
});

test('CODEX_HOME 就是 ~/.claude（#141 审查）：两边锁落在同一个目录、只拿一次，自己不挡自己', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-')));
  const env = { CODEX_HOME: path.join(home, '.claude'), AGENT_KIT_STATE_DIR: path.join(home, 'state') };
  const locks = installLocks(home, env, {}, 'darwin');
  assert.equal(locks.filter(l => l.dir === path.join(home, '.claude')).length, 1);
  const held = takeInstallLocks(locks);
  assert.ok(held.got);
  for (const g of held.got) releaseInstallLock(g.dir, g.token, g.name);
});

test('realDir：目录链接取真实路径，还没建的接在最近的已存在上级后面，半路是悬空链接就报错', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-rw-')));
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'dirlink'));
  assert.equal(realDir(path.join(root, 'dirlink')), path.join(root, 'real'), '目录是链接');
  fs.symlinkSync('real', path.join(root, 'rel'));
  assert.equal(realDir(path.join(root, 'rel', 'sub')), path.join(root, 'real', 'sub'), '相对目录链接、下面还没建');
  assert.equal(realDir(path.join(root, 'no', 'such')), path.join(root, 'no', 'such'), '上级还没建');
  fs.symlinkSync(path.join(root, 'gone'), path.join(root, 'dangling'));
  assert.throws(() => realDir(path.join(root, 'dangling', 'rules')), /指向不存在位置的符号链接/);
});

test('安装锁的范围（#141 审查 P1-04）：同一 home 换状态目录或 XDG_STATE_HOME、不同 home 共用 CODEX_HOME 或状态目录，都拿不到；拿不齐时已拿的放掉、什么都不写', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-codex-'));
  const lockFiles = () => [home, other, shared].flatMap(h => spawnSync('find', [h, '-name', '*install.lock'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean));
  const tryMain = env => {
    let err = '';
    const log = console.error;
    console.error = m => (err += m);
    try {
      return { code: main(['--apply', '--allow-any-branch'], home, env), err };
    } finally {
      console.error = log;
    }
  };
  const cases = [
    ['同一 home，AGENT_KIT_STATE_DIR 不同', () => takeInstallLocks(installLocks(home, { AGENT_KIT_STATE_DIR: path.join(home, 'a') })), { AGENT_KIT_STATE_DIR: path.join(home, 'b') }],
    ['不同 home，共用 CODEX_HOME', () => takeInstallLocks(installLocks(other, { CODEX_HOME: shared, AGENT_KIT_STATE_DIR: path.join(other, 's') })), { CODEX_HOME: shared, AGENT_KIT_STATE_DIR: path.join(home, 's') }],
    ['不同 home，共用状态目录', () => takeInstallLocks(installLocks(other, { AGENT_KIT_STATE_DIR: path.join(shared, 'state') })), { AGENT_KIT_STATE_DIR: path.join(shared, 'state') }],
  ];
  for (const [label, hold, env] of cases) {
    const held = hold();
    assert.ok(held.got, label);
    const before = lockFiles();
    const r = tryMain(env);
    assert.equal(r.code, 1, label);
    assert.match(r.err, /另一个安装正在跑/, label);
    assert.deepEqual(lockFiles(), before, `${label}：没拿齐，已拿的放掉了`);
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')), `${label}：什么都没写`);
    for (const g of held.got) releaseInstallLock(g.dir, g.token, g.name);
    assert.deepEqual(lockFiles(), [], label);
  }
  // Linux：同一 home、XDG_STATE_HOME 不同（main 用当前平台，这里直接比两组锁）
  const heldX = takeInstallLocks(installLocks(home, { XDG_STATE_HOME: path.join(home, 'xa') }, {}, 'linux'));
  const r = takeInstallLocks(installLocks(home, { XDG_STATE_HOME: path.join(home, 'xb') }, {}, 'linux'));
  assert.ok(!r.got);
  assert.equal(r.dir, path.join(fs.realpathSync(home), '.claude'));
  for (const g of heldX.got) releaseInstallLock(g.dir, g.token, g.name);
});

test('安装锁并发（#141 审查 P1-04）：20 个进程同一 home、各用不同 XDG_STATE_HOME 抢，或 20 个进程不同 home、共用 CODEX_HOME 抢，各只有一个拿到', async () => {
  const url = new URL('../tools/install.mjs', import.meta.url).href;
  const code = `const m = await import(${JSON.stringify(url)}); const [h, e, p] = JSON.parse(process.argv[1]); const r = m.takeInstallLocks(m.installLocks(h, e, {}, p)); console.log(r.got ? 'GOT' : 'NO');`;
  const race = args => Promise.all(args.map(a => collect(spawn(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(a)]))));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-'));
  const xdg = await race(Array.from({ length: 20 }, (_, i) => [home, { XDG_STATE_HOME: path.join(home, `xdg-${i}`) }, 'linux']));
  assert.equal(xdg.filter(r => r.out === 'GOT').length, 1, xdg.map(brief).join(' / '));
  assert.equal(xdg.filter(r => r.out === 'NO').length, 19, xdg.map(brief).join(' / '));
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-codex-'));
  const homes = Array.from({ length: 20 }, () => fs.mkdtempSync(path.join(os.tmpdir(), 'ak-home-')));
  const cx = await race(homes.map(h => [h, { CODEX_HOME: shared, AGENT_KIT_STATE_DIR: path.join(h, 'state') }, 'darwin']));
  assert.equal(cx.filter(r => r.out === 'GOT').length, 1, cx.map(brief).join(' / '));
  assert.equal(cx.filter(r => r.out === 'NO').length, 19, cx.map(brief).join(' / '));
});

test('安装锁并发（#141 审查 P1-04）：20 个进程同时抢一把锁，只有一个拿到', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const url = new URL('../tools/install.mjs', import.meta.url).href;
  const code = `const { takeInstallLock } = await import(${JSON.stringify(url)}); const r = takeInstallLock(process.argv[1]); console.log(r.token ? 'GOT' : 'NO');`;
  const results = await Promise.all(Array.from({ length: 20 }, () => collect(spawn(process.execPath, ['--input-type=module', '-e', code, state]))));
  assert.equal(results.filter(r => r.out === 'GOT').length, 1, results.map(brief).join(' / '));
  assert.equal(results.filter(r => r.out === 'NO').length, 19, results.map(brief).join(' / '));
});

test('安装前核对版本（#141 审查 P1-03）：本地 main 和 GitHub 上的一致才装；有没推送的提交、落后、连不上、安装器有改动、git status 失败都拒绝', () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-branch-'));
  const origin = path.join(root, 'origin.git');
  const kit = path.join(root, 'kit');
  const other = path.join(root, 'other');
  const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  spawnSync('git', ['clone', '-q', origin, kit], { env });
  git(kit, 'checkout', '-q', '-b', 'main');
  fs.mkdirSync(path.join(kit, 'tools'));
  fs.writeFileSync(path.join(kit, 'tools', 'install.mjs'), 'v1');
  git(kit, 'add', '-A');
  git(kit, 'commit', '-q', '-m', 'v1');
  git(kit, 'push', '-q', 'origin', 'main');
  const check = (g = args => spawnSync('git', ['-C', kit, ...args], { encoding: 'utf8', env })) => branchProblem(kit, g);
  assert.equal(check(), null, '和远端一致');

  fs.writeFileSync(path.join(kit, 'tools', 'install.mjs'), 'v1 改了没提交');
  assert.match(check(), /tools\/.*有没提交的改动/);
  git(kit, 'checkout', '-q', '--', '.');

  git(kit, 'commit', '-q', '--allow-empty', '-m', '没推送');
  assert.match(check(), /不一致.*没推送的提交/);
  git(kit, 'reset', '-q', '--hard', 'origin/main');

  spawnSync('git', ['clone', '-q', origin, other], { env });
  git(other, 'commit', '-q', '--allow-empty', '-m', '远端又进了一个');
  git(other, 'push', '-q', 'origin', 'main');
  assert.match(check(), /不一致.*git pull --ff-only/);
  git(kit, 'pull', '-q', '--ff-only');
  assert.equal(check(), null);

  git(kit, 'remote', 'set-url', 'origin', path.join(root, '没有这个仓库.git'));
  assert.match(check(), /连不上 GitHub 上的 main/);

  const failStatus = args => (args[0] === 'status' ? { status: 128, stdout: '', stderr: 'fatal: 坏了' } : spawnSync('git', ['-C', kit, ...args], { encoding: 'utf8', env }));
  assert.match(check(failStatus), /git status 跑不起来（退出码 128）/);
});

test('收子进程输出等输出流读完（#230）：进程先退出、输出后到也收得到；退出码和报错带进说明', async () => {
  // 子进程派个孙进程：等到测试看见子进程 exit 才放行写 LATE，所以一定是子进程先退出、孙进程还拿着输出管道，不靠睡多久碰运气
  const gate = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gate-')), 'go');
  const child = spawn('sh', ['-c', `(while [ ! -f "${gate}" ]; do sleep 0.05; done; echo LATE) & exit 0`]);
  child.on('exit', () => fs.writeFileSync(gate, ''));
  const late = await collect(child);
  assert.equal(late.out, 'LATE');
  const bad = await collect(spawn(process.execPath, ['-e', "console.error('炸了\\n第二行'); process.exit(3)"]));
  assert.equal(brief(bad), '（空） 退出码 3 报错：炸了');
});

test('自检不受本机开关影响：跨模型审核暂停着、提醒手动关着也能装（#311）', t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-paused-'));
  const old = process.env.AGENT_KIT_STATE_DIR;
  t.after(() => { if (old === undefined) delete process.env.AGENT_KIT_STATE_DIR; else process.env.AGENT_KIT_STATE_DIR = old; fs.rmSync(state, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(state, 'change-guard'));
  fs.writeFileSync(path.join(state, 'change-guard', 'cross-review-paused.json'), '{"since":"2026-12-22T06:00:00.000Z","reason":"额度用完"}');
  fs.writeFileSync(path.join(state, 'thinking-review-nudge.off'), '');
  process.env.AGENT_KIT_STATE_DIR = state;
  assert.deepEqual(selfTest(), []);
});
