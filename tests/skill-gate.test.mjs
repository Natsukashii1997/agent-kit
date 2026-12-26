// skill 自带的闸，会话重开以后接着管（#354）：照条子叫闸，没有条子的会话不启动 Python
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ourHookGroups, selfTest, skillGateProblems } from '../tools/install.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'skill-gate.sh');

function desk(t, code = 'import sys\nsys.stdout.write("判：" + sys.stdin.read())\n') {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gate-')), "it's 家");
  t.after(() => fs.rmSync(path.dirname(home), { recursive: true, force: true }));
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const gate = put(path.join(home, '.claude', 'skills', '体检', '闸 1.py'), code);
  const note = (session, text = gate) => put(path.join(home, 'Library', 'Application Support', 'my-skills', 'gates', session), text);
  const run = (input, python = 'python3') => {
    const r = spawnSync('sh', [HOOK, python], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HOME: home, PYTHONIOENCODING: 'utf-8' } });
    return [r.status, r.stdout, r.stderr];
  };
  return { home, note, put, run };
}

const call = (session_id, command = 'launchctl stop x') => ({ session_id, transcript_path: '/t.jsonl', tool_name: 'Bash', tool_input: { command } });

test('没有条子、只有别的会话的条子：放过，也不启动 Python', t => {
  const { note, run } = desk(t);
  const quiet = input => assert.deepEqual(run(input, '/没有/这个/python3'), [0, '', '']);
  quiet(call('mine'));
  note('other');
  quiet(call('mine'));
  quiet(call('mine', 'echo "other"')); // 命令里提到别的会话号，不算
  quiet({ ...call('mine', 'x'.repeat(600)), description: 'other' }); // 只看开头那一截
  quiet('');
});

test('这个会话留过条子：同一份输入原样交给闸，闸怎么判就怎么算', t => {
  const { note, run } = desk(t);
  note('aaa');
  note('mine');
  for (const command of ['launchctl stop x  # 他说：「处理 3」', `echo '%s \\n $HOME' && ${'x'.repeat(3000)}`]) {
    const input = JSON.stringify(call('mine', command));
    assert.deepEqual(run(input), [0, `判：${input}`, '']);
  }
  const refusing = desk(t, 'import sys\nsys.exit("不行") if False else (sys.stderr.write("不行"), sys.exit(2))\n');
  refusing.note('mine');
  assert.deepEqual(refusing.run(call('mine')), [2, '', '不行'], '用退出码 2 拦的也照算');
});

test('条子上的脚本已经不在、读不了，或不在 ~/.claude/skills 里：不跑它，也不报错', t => {
  const { home, note, put, run } = desk(t);
  const elsewhere = put(path.join(home, 'gate.py'), 'print("跑了")\n');
  const locked = put(path.join(home, '.claude', 'skills', '体检', '读不了.py'), 'print("跑了")\n');
  fs.chmodSync(locked, 0);
  for (const text of [path.join(home, '.claude', 'skills', '没有这个.py'), locked, elsewhere, `${home}/.claude/skills/../../gate.py`, '']) {
    note('mine', text);
    assert.deepEqual(run(call('mine')), [0, '', ''], text);
  }
});

test('挂的工具和体检 skill 自己声明的一样，命令里带着 Python 的位置', () => {
  const [group] = ourHookGroups('claude').filter(g => g.hooks[0].command.includes('skill-gate.sh'));
  assert.equal(group.matcher, 'Bash|Monitor|Edit|Write|mcp__terminal__run_in_terminal|mcp__plugin_desktop-commander_desktop-commander__start_process');
  assert.match(group.hooks[0].command, /^sh "\/.*\/hooks\/skill-gate\.sh" "\/.*python3?[\d.]*"$/);
});

test('装机自检：闸叫不起来、把别的会话也交给闸，都不让装', t => {
  assert.deepEqual(skillGateProblems(input => ({ status: 0, stdout: input.includes('"noted"') ? '拦 noted' : '' })), []);
  assert.match(skillGateProblems(() => ({ status: 0, stdout: '' })).join(), /没照条子叫闸/);
  assert.match(skillGateProblems(() => ({ status: 0, stdout: '拦 noted' })).join(), /没放过没有条子的会话/);
  assert.match(skillGateProblems(input => ({ status: 2, stdout: input.includes('"noted"') ? '拦 noted' : '' })).join(), /没放过没有条子的会话（退出码 2/);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gate-base-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.cpSync(path.resolve(path.dirname(HOOK), '..'), base, { recursive: true, filter: from => !/\/(\.git|\.claude|node_modules)(\/|$)/.test(from.slice(path.resolve(path.dirname(HOOK), '..').length)) });
  fs.writeFileSync(path.join(base, 'hooks', 'skill-gate.sh'), 'exit 0\n');
  assert.match(selfTest(base).join(), /skill-gate 没照条子叫闸/);
});
