import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyRuntime, main, ourHookGroups, ourPromptGroups, removeRuntimeKeepGitHooks } from '../tools/install.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const temp = t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kit binding-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state'), runtime = path.join(state, 'runtime');
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, CODEX_HOME: path.join(home, '.codex'), GIT_ALLOW_PROTOCOL: 'file',
    AGENT_KIT_STATE_DIR: state, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const run = (cmd, args, input = '') => spawnSync(cmd, args, { cwd: home, env, input, encoding: 'utf8', timeout: 15000 });
  return { home, env, state, runtime, run };
};

test('装到隔离目录后，Codex 两个命令按配置匹配，普通查看不拦，强推拒绝，改 plist 提醒，文档不提醒', t => {
  const { home, env, run, runtime } = temp(t);
  // 不读用户配置，不向 shell 传待测命令。测试数据只从标准输入交给两个 hook。
  const setup = run(process.execPath, [path.join(kit, 'tools/install.mjs'), '--apply', '--only', 'codex', '--allow-any-branch']);
  assert.equal(setup.status, 0, setup.stderr);
  const hooks = JSON.parse(fs.readFileSync(path.join(env.CODEX_HOME, 'hooks.json'))).hooks.PreToolUse;
  assert.deepEqual(hooks.map(g => g.matcher), ['Bash', 'Bash|apply_patch|Edit|Write']);
  const call = (tool_name, tool_input) => hooks.flatMap(group => {
    if (!group.matcher.split('|').includes(tool_name)) return [];
    assert.equal(group.hooks.length, 1);
    const [, node, script] = /^"([^"]+)" "([^"]+)"$/.exec(group.hooks[0].command);
    assert.equal(fs.realpathSync(node), fs.realpathSync(process.execPath));
    assert.equal(script, path.join(runtime, 'hooks', group.matcher === 'Bash' ? 'guard-git.mjs' : 'lessons-remind.mjs'));
    const result = run(node, [script], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: home }));
    assert.equal(result.status, 0, result.stderr);
    return [result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null];
  });
  assert.deepEqual(call('Bash', { command: 'git status' }), [null, null]);
  assert.equal(call('Bash', { command: 'git push -f origin main' })[0].permissionDecision, 'deny');
  assert.equal(call('Bash', { command: 'git -C . push origin main --force' })[0].permissionDecision, 'deny');
  const patch = name => ({ input: ['*** Begin Patch', '*** Add File: ' + name, '+LaunchAgents', '*** End Patch'].join('\n') });
  assert.match(call('apply_patch', patch('local.plist'))[0].additionalContext, /G-05/);
  assert.deepEqual(call('apply_patch', patch('notes.md')), [null]);
  assert.equal(fs.readFileSync(path.join(env.CODEX_HOME, 'rules/agent-kit.rules'), 'utf8'),
    fs.readFileSync(path.join(kit, 'config/codex/agent-kit.rules'), 'utf8'));
});

test('思维提醒只挂发消息时，工具调用不再启动，点名或质疑才提醒，明确不用时静默', t => {
  const { run, runtime } = temp(t);
  copyRuntime(runtime, kit);
  const script = path.join(runtime, 'hooks/thinking-review-nudge.mjs');
  const count = groups => groups.flatMap(g => g.hooks).filter(h => h.command.includes(script)).length;
  assert.equal(count(ourHookGroups('claude', process.execPath, runtime)), 0);
  assert.equal(count(ourPromptGroups('claude', process.execPath, runtime)), 1);
  const fire = (hook_event_name, prompt, tool_name) => {
    const r = run(process.execPath, [script], JSON.stringify({ hook_event_name, prompt, tool_name }));
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  for (const tool of ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'ExitPlanMode'])
    assert.equal(fire('PreToolUse', '先思维评审', tool), '');
  assert.match(fire('UserPromptSubmit', '先思维评审'), /thinking-review/);
  assert.match(fire('UserPromptSubmit', '这个方向对吗'), /thinking-review/);
  assert.equal(fire('UserPromptSubmit', '不用思维评审'), '');
});

test('整套卸载两次，推送与提交说明检查都能真跑、都仍能拦住不合格输入', t => {
  const { home, run, runtime } = temp(t);
  const install = (...args) => run(process.execPath, [path.join(kit, 'tools/install.mjs'), ...args, '--apply', '--allow-any-branch']);
  const setup = install();
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(run('git', ['init', '-q', '-b', 'main']).status, 0);
  fs.mkdirSync(path.join(home, 'scripts'));
  const forward = (file, ...rest) => run(path.join(runtime, 'git-hooks/forward', file), rest);
  for (let pass = 1; pass <= 2; pass++) {
    const removed = install('--uninstall');
    assert.equal(removed.status, 0, removed.stderr);
    assert.deepEqual(fs.readdirSync(runtime).sort(), ['git-hooks', 'hooks']);
    assert.deepEqual(fs.readdirSync(path.join(runtime, 'hooks'), { recursive: true }).sort(), ['lib', 'lib/common.mjs']);
    // 不提交、不推送。未提交过文件的夹具仓库里，让测试命令返回 0 或 7，证明非零状态原样传到转发入口。
    for (const code of [0, 7]) {
      fs.writeFileSync(path.join(home, 'scripts/hooks.json'), JSON.stringify({ checkRules: false, prePushTests: 'exit ' + code }));
      const r = forward('pre-push');
      assert.equal(r.status, code, r.stderr);
      assert.match(r.stderr, /测试：exit/);
    }
    for (const [text, code] of [['fix: 示例\n', 1], ['fix: 示例\n\n同类：已核对\n', 0]]) {
      const msg = path.join(home, 'msg');
      fs.writeFileSync(msg, text);
      const r = forward('commit-msg', msg);
      assert.equal(r.status, code, r.stderr);
      if (code) assert.match(r.stderr, /同类/);
    }
  }
});

test('运行目录链接异常或模块缺失，先拒绝卸载，不改设置、不碰链接目标', t => {
  const { home, env, runtime } = temp(t);
  copyRuntime(runtime, kit);
  const target = path.join(home, 'elsewhere');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), 'original');
  const common = path.join(runtime, 'hooks/lib/common.mjs');
  fs.unlinkSync(common);
  const settings = path.join(home, '.claude/settings.json');
  fs.mkdirSync(path.dirname(settings));
  const original = JSON.stringify({ hooks: { PreToolUse: ourHookGroups('claude', process.execPath, runtime) } });
  fs.writeFileSync(settings, original);
  const assertUnchanged = () => {
    assert.throws(() => removeRuntimeKeepGitHooks(runtime));
    const noisy = console.error;
    try {
      console.error = () => {};
      assert.equal(main(['--uninstall', '--apply'], home, env), 1);
    } finally { console.error = noisy; }
    assert.equal(fs.readFileSync(settings, 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(target, 'keep'), 'utf8'), 'original');
  };
  assertUnchanged();
  fs.symlinkSync(path.join(target, 'keep'), common);
  assertUnchanged();
  fs.rmSync(path.join(runtime, 'hooks/lib'), { recursive: true });
  fs.symlinkSync(target, path.join(runtime, 'hooks/lib'));
  assertUnchanged();
  fs.unlinkSync(runtime);
  fs.symlinkSync(target, runtime);
  assertUnchanged();
});
