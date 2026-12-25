// 执行前就认得出来的坑（hooks/lib/pitfalls.mjs，agent-kit#342）：每一项拿真实出过事的命令真跑一遍
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROBE } from '../hooks/lib/formal-chrome.mjs';
import { PITFALLS, checkPitfalls } from '../hooks/lib/pitfalls.mjs';

const HOOK = fileURLToPath(new URL('../hooks/lessons-remind.mjs', import.meta.url));
const { 说明: _, ...SAMPLES } = JSON.parse(fs.readFileSync(new URL('./fixtures/pitfalls.json', import.meta.url), 'utf8'));

// 一个带 worktree 的仓库，把样本里的占位符换成真路径，换成钩子收到的输入
function inputs(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pitfalls-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const [repo, tree] = [path.join(tmp, 'repo'), path.join(tmp, 'tree')];
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'x');
  git('worktree', 'add', '-q', '--detach', tree);
  const real = { $REPO: repo, $TREE: tree, $TMP: tmp, $CHROME: PROBE.replaceAll('"', '\\"') };
  return sample => {
    const text = Object.entries(real).reduce((s, [k, v]) => s.replaceAll(k, v), JSON.stringify(sample));
    const { tool = 'Bash', tool_input, command, cwd = '/w', transcript, files = {} } = JSON.parse(text);
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), body.replaceAll('$HOME', os.homedir()));
    return { session_id: 's', tool_name: tool, cwd: cwd.replace('$HOME', os.homedir()), transcript_path: transcript, tool_input: tool_input ?? { command } };
  };
}

test('每一项都有真实样本：出过事的写法拦下并报对编号，照着改的写法放行', t => {
  assert.deepEqual(Object.keys(SAMPLES).sort(), PITFALLS.map(p => p.kind).sort(), '加一项要带样本，删一项要删样本');
  const input = inputs(t);
  for (const { id, kind } of PITFALLS) {
    const { from, bad, ok } = SAMPLES[kind];
    assert.ok(from && bad.length && ok.length, `${kind} 要写出处、出过事的写法和照着改的写法`);
    for (const s of bad) {
      const hit = checkPitfalls(input(s));
      assert.equal(hit?.kind, kind, `该拦没拦：${JSON.stringify(s)}`);
      assert.match(hit.reason, new RegExp(id));
      assert.match(hit.reason, /怎么改|不要/);
    }
    for (const s of ok) assert.equal(checkPitfalls(input(s)), null, `不该拦：${JSON.stringify(s)}`);
  }
});

test('真跑钩子：拦下并记一行（不记命令内容）；Codex 改文件的补丁里写到这些命令不拦', t => {
  const input = inputs(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitfalls-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = i => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(i), encoding: 'utf8', env: { ...process.env, AGENT_KIT_STATE_DIR: dir } });
  const r = run(input(SAMPLES['bare-stash'].bad[0]));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const [row] = fs.readFileSync(path.join(dir, 'lessons-hits.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual([row.denied, JSON.stringify(row).includes('npm test')], ['G-04 bare-stash', false]);
  const patch = '*** Begin Patch\n*** Update File: a.sh\n+git stash pop\n*** End Patch';
  assert.doesNotMatch(run({ session_id: 's2', tool_name: 'apply_patch', cwd: input({ command: '', cwd: '$TREE' }).cwd, tool_input: { command: patch } }).stdout, /"deny"/);
});

test('缺字段、读不了的输入：不拦、不报错；某一项检查自己出错，也不连累后面的提醒（#341 P2-02）', () => {
  const holed = { tool_name: 'MultiEdit', tool_input: { file_path: '/x/a.mjs', edits: [null, { new_string: 'x' }] } }; // Chrome 那项碰到 null 会抛错
  for (const i of [holed, null, {}, { tool_input: {} }, { tool_input: { command: 5 } }, { tool_name: 'Artifact', tool_input: { file_path: '/没有/x.html' } }, { tool_name: 'Bash', tool_input: { command: 'git add -A' } }]) assert.equal(checkPitfalls(i), null, JSON.stringify(i));
});
