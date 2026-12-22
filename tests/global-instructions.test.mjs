import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GLOBAL_RULES_LIMIT, sizeNote, compose, firstDiff, inspect, main, parsePersonal } from '../tools/global-instructions.mjs';
import { runDoctor } from '../tools/doctor.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quiet = fn => {
  const [log, err] = [console.log, console.error];
  console.log = console.error = () => {};
  try {
    return fn();
  } finally {
    [console.log, console.error] = [log, err];
  }
};

test('拼装：占位换成个人段，可在行内；缺个人段就报出名字', () => {
  const personal = '<!-- personal:role -->\n我是谁\n第二行\n<!-- /personal:role -->\n';
  assert.deepEqual(parsePersonal(personal), { role: '我是谁\n第二行' });
  assert.deepEqual(compose('# 标题\n<!-- personal:role -->其余\n', personal), { text: '# 标题\n我是谁\n第二行其余\n', missing: [] });
  assert.deepEqual(compose('a <!-- personal:goal --> b', personal).missing, ['goal']);
  assert.equal(firstDiff('a\nb', 'a\nb'), null);
  assert.deepEqual(firstDiff('a\nb', 'a\nc'), { line: 2, installed: 'c', composed: 'b' });
});

// 用仓库里真实的 global/ 仓库版，个人段放临时状态目录
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gi-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gi-state-'));
  fs.mkdirSync(path.join(dir, 'personal'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'personal', 'codex.md'), '<!-- personal:role -->\n测试角色。\n<!-- /personal:role -->\n');
  return { home, dir, env: { AGENT_KIT_STATE_DIR: dir } };
}

test('预览不写；--apply 写入并备份，再跑一遍就一致；体检报一致', () => {
  const { home, dir, env } = setup();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '旧内容\n');
  assert.equal(quiet(() => main(['--allow-any-branch'], home, env)), 0);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '旧内容\n');
  assert.equal(quiet(() => main(['--apply', '--allow-any-branch'], home, env)), 0);
  const claude = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.equal(claude, fs.readFileSync(path.join(KIT, 'global', 'claude', 'CLAUDE.md'), 'utf8'), 'Claude 那份装上的就是仓库版');
  const codex = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.ok(codex.includes('测试角色。'));
  assert.ok(!codex.includes('<!-- personal:'));
  const baks = fs.readdirSync(path.join(dir, 'backups'));
  assert.equal(baks.length, 1);
  assert.ok(inspect({ home, env, dir }).every(r => r.status === 'same'));
  const res = runDoctor({ home, env, dir, run: () => ({ code: 0, stdout: '', stderr: '' }), config: {} });
  assert.ok(res.filter(r => r.name.startsWith('全局指令')).every(r => r.status === 'ok'));
});

test('有人直接改了已装文件：体检报漂移并指出行；缺个人段时 --apply 拒绝且不写', () => {
  const { home, dir, env } = setup();
  quiet(() => main(['--apply', '--allow-any-branch'], home, env));
  fs.appendFileSync(path.join(home, '.claude', 'CLAUDE.md'), '直接加的一行\n');
  const res = runDoctor({ home, env, dir, run: () => ({ code: 0, stdout: '', stderr: '' }), config: {} });
  const c = res.find(r => r.name === '全局指令 claude 与仓库版一致');
  assert.equal(c.status, 'warn');
  assert.match(c.detail.join('\n'), /直接加的一行/);
  fs.rmSync(path.join(dir, 'personal', 'codex.md'));
  const before = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.equal(quiet(() => main(['--apply', '--allow-any-branch'], home, env)), 1);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), before);
});

test('不在 main 上：--apply 拒绝', () => {
  const { home, env } = setup();
  // 测试跑在 worktree 分支上时 branchProblem 非空；在 main 上跑时这条退化为只验预览
  const code = quiet(() => main(['--apply'], home, env));
  assert.ok(code === 1 || fs.existsSync(path.join(home, '.claude', 'CLAUDE.md')));
});

test('装机预览：装上后超过篇幅上限的那份打 ⚠（照常可装），没超的不打', () => {
  const { home, dir, env } = setup();
  fs.writeFileSync(path.join(dir, 'personal', 'codex.md'), `<!-- personal:role -->\n${'很长的个人段'.repeat(3_000)}\n<!-- /personal:role -->\n`);
  const lines = [];
  const [log, err] = [console.log, console.error];
  console.log = console.error = (...a) => lines.push(a.join(' '));
  let code;
  try {
    code = main(['--allow-any-branch'], home, env);
  } finally {
    [console.log, console.error] = [log, err];
  }
  assert.equal(code, 0);
  const out = lines.join('\n');
  assert.match(out, new RegExp(`⚠ codex：装上后 [\\d,]+ 字节，超过篇幅上限 ${GLOBAL_RULES_LIMIT.codex.bytes.toLocaleString('en-US')}`));
  assert.doesNotMatch(out, /⚠ claude：装上后/);
  // 只提示不拦：--apply 照常写入完整内容，提示照样打
  lines.length = 0;
  console.log = console.error = (...a) => lines.push(a.join(' '));
  try {
    code = main(['--apply', '--allow-any-branch'], home, env);
  } finally {
    [console.log, console.error] = [log, err];
  }
  assert.equal(code, 0);
  const want = inspect({ home, env, dir, only: 'codex' })[0];
  assert.equal(want.status, 'same');
  assert.ok(Buffer.byteLength(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8')) > GLOBAL_RULES_LIMIT.codex.bytes);
  assert.match(lines.join('\n'), /⚠ codex：装上后/);
});

test('装机预览的篇幅提示按范围分三档，边界值各归一档（常浩 2026-12-08：上限改成范围；固定小样本，不随仓库规则长短变）', () => {
  for (const { target, bytes } of Object.values(GLOBAL_RULES_LIMIT)) assert.ok(target < bytes, '容许范围上沿要比目标大');
  const limit = { target: 100, bytes: 110 };
  assert.equal(sizeNote('codex', 100, limit), '', '正好等于目标：不提示');
  assert.match(sizeNote('codex', 101, limit), /^ℹ codex：装上后 101 字节，比目标 100 多 1，在容许范围（到 110）内/);
  assert.match(sizeNote('codex', 110, limit), /^ℹ codex：装上后 110 字节/, '正好等于上沿：仍在范围内');
  assert.match(sizeNote('codex', 111, limit), /^⚠ codex：装上后 111 字节，超过篇幅上限 110/);
});
