import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractSection, runDoctor } from '../tools/doctor.mjs';
import { main as install } from '../tools/install.mjs';

test('取一节正文：标题编号不同也能比', () => {
  const a = '# 全局\n\n## 7. 跨项目沉淀\n\n第一行\n第二行  \n\n## 8. 其他\nx';
  const b = '## 跨项目沉淀\n第一行\n第二行\n';
  assert.equal(extractSection(a, '跨项目沉淀'), extractSection(b, '跨项目沉淀'));
  assert.equal(extractSection(a, '不存在'), null);
  assert.equal(extractSection(null, 'x'), null);
});

// 返回假的家目录；状态目录固定在 <home>/state，安装和体检用同一个
const stateOf = home => path.join(home, 'state');
function fakeHome({ claudeSection = '内容 A', codexSection = '内容 A', installed = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-doc-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), `## 7. 跨项目沉淀\n${claudeSection}\n## 8. 别的\n`);
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), `## 跨项目沉淀\n${codexSection}\n`);
  if (installed) {
    const log = console.log;
    console.log = () => {};
    install(['--apply', '--allow-any-branch'], home, { AGENT_KIT_STATE_DIR: stateOf(home) });
    console.log = log;
  }
  return home;
}

const realRun = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input: opts?.input, env: { ...process.env, ...(opts?.env || {}) } });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
};
const byName = (results, prefix) => results.find(r => r.name.startsWith(prefix));

test('装好、两份指令一致：hook 检查和指令比对都通过', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const res = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  assert.equal(byName(res, 'Claude 权限规则').status, 'ok');
  assert.equal(byName(res, '已装的 hook 与仓库一致').status, 'ok');
  assert.equal(byName(res, 'Codex hook').status, 'ok');
  assert.equal(byName(res, 'hook 实跑自检').status, 'ok');
  assert.equal(byName(res, '两份全局指令').status, 'ok');
  assert.equal(byName(res, 'Claude 自动记忆').status, 'info');
});

test('没装、两份指令不一致：分别报警告和失败，并指出哪一行不同', () => {
  const home = fakeHome({ codexSection: '内容 B', installed: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const res = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  assert.equal(byName(res, 'Claude 权限规则').status, 'warn');
  assert.equal(byName(res, 'Codex hook').status, 'warn');
  const sync = byName(res, '两份全局指令');
  assert.equal(sync.status, 'fail');
  assert.ok(sync.detail.some(d => d.includes('内容 B')));
});

test('仓库：本地 main 有没推的提交要报；读不了的目录指向 G-05', () => {
  const home = fakeHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const run = (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('fetch')) return args[1].includes('locked') ? { code: 128, stdout: '', stderr: 'fatal: Operation not permitted' } : { code: 0, stdout: '', stderr: '' };
    if (cmd === 'git' && args.includes('log')) return args[1].includes('clean') ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: 'abc123 别的会话的提交\n', stderr: '' };
    if (cmd === 'git' && args.includes('status')) return { code: 0, stdout: '', stderr: '' };
    return realRun(cmd, args, opts);
  };
  const res = runDoctor({ home, env: {}, dir, run, config: { repos: ['/r/agent-kit', '/r/locked', '/r/clean'] } });
  const repo = byName(res, '仓库 agent-kit');
  assert.equal(repo.status, 'warn');
  assert.ok(repo.detail.some(d => d.includes('别的会话的提交')));
  assert.ok(byName(res, '仓库 locked').detail[0].includes('G-05'));
  assert.equal(byName(res, '仓库 clean').status, 'ok');
});

test('已装的副本落后于仓库：提示重装', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  fs.appendFileSync(path.join(dir, 'runtime', 'LESSONS.md'), '\n旧版本\n');
  const res = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  const r = byName(res, '已装的 hook 与仓库一致');
  assert.equal(r.status, 'warn');
  assert.ok(r.detail[0].includes('LESSONS.md'));
});

test('只留上下文提醒钩子、别的都删了：运行目录里的交接卡格式缺了照样报（#181 审查 P2-04 第 2 轮）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const file = path.join(home, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const ev of Object.keys(s.hooks)) {
    s.hooks[ev] = s.hooks[ev].map(g => ({ ...g, hooks: g.hooks.filter(h => h.command.includes('context-handoff')) })).filter(g => g.hooks.length);
    if (!s.hooks[ev].length) delete s.hooks[ev];
  }
  fs.writeFileSync(file, JSON.stringify(s));
  fs.rmSync(path.join(dir, 'runtime', 'hooks', 'context-handoff', '交接卡格式.md'));
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), '已装的 hook 与仓库一致');
  assert.equal(r?.status, 'warn');
  assert.ok(r.detail[0].includes('交接卡格式.md'));
});

test('只剩 Codex 的钩子、Claude 的都删了，运行目录也删了：照样报（#181 审查 P2-04 第 3 轮）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const file = path.join(home, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete s.hooks;
  fs.writeFileSync(file, JSON.stringify(s));
  assert.ok(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8').includes('hooks/guard-git.mjs'));
  fs.rmSync(path.join(dir, 'runtime'), { recursive: true });
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), '已装的 hook 与仓库一致');
  assert.equal(r?.status, 'warn');
});

test('Claude 上下文提醒只剩工具调用后一处、别的都删了，运行目录也删了：照样报（#181 审查 P2-04 第 3 轮）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const file = path.join(home, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  s.hooks = { PostToolUse: s.hooks.PostToolUse.map(g => ({ ...g, hooks: g.hooks.filter(h => h.command.includes('context-handoff')) })).filter(g => g.hooks.length) };
  assert.equal(s.hooks.PostToolUse.length, 1);
  fs.writeFileSync(file, JSON.stringify(s));
  fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), '{}');
  fs.rmSync(path.join(dir, 'runtime'), { recursive: true });
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), '已装的 hook 与仓库一致');
  assert.equal(r?.status, 'warn');
});

test('钩子读的 .md（交接卡格式）在运行目录里缺了或过期：也提示重装（#181 审查 P2-04）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const fmt = path.join(dir, 'runtime', 'hooks', 'context-handoff', '交接卡格式.md');
  fs.rmSync(fmt);
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), '已装的 hook 与仓库一致');
  assert.equal(r.status, 'warn');
  assert.ok(r.detail[0].includes('交接卡格式.md'));
});

test('命令行跑一次：存报告，第一行开始时间，最后一行 exit N', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const r = spawnSync(process.execPath, [path.resolve('tools/doctor.mjs')], { encoding: 'utf8', env: { ...process.env, AGENT_KIT_STATE_DIR: dir, HOME: home } });
  assert.ok([0, 1].includes(r.status), r.stderr);
  const files = fs.readdirSync(path.join(dir, 'doctor'));
  assert.equal(files.length, 1);
  const lines = fs.readFileSync(path.join(dir, 'doctor', files[0]), 'utf8').trim().split('\n');
  assert.match(lines[0], /^开始 \d{4}-/);
  assert.match(lines.at(-1), /^exit [01]$/);
});

test('首轮整理（#65）：还指向 ~/.claude/hooks 旧位置、或状态目录没有配置，都要报', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const file = path.join(home, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const legacy = path.join(home, '.claude', 'hooks');
  for (const g of s.hooks.SessionStart) for (const h of g.hooks) h.command = h.command.replace(path.join(dir, 'runtime', 'hooks'), legacy);
  fs.writeFileSync(file, JSON.stringify(s));
  fs.rmSync(path.join(dir, 'session-organize-once', 'config.json'));
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'Claude 权限规则');
  assert.equal(r.status, 'warn');
  assert.ok(r.detail.some(d => d.includes('首轮整理钩子没装，或还指向')));
  assert.ok(r.detail.some(d => d.includes('session-organize-once/config.json')));
});

test('实跑自检含推送前检查（#76）：装的是新版就通过；装的还是旧副本只给 ⚠ 提示重装', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const ok = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'hook 实跑自检');
  assert.equal(ok.status, 'ok', ok.detail.join('；'));
  assert.match(ok.detail[0], /带着本地 main 没推的提交推分支被拦下/);
  // 换成推送前检查之前的 guard-git（只拦强推和删除 main/master）
  const old = fs.readFileSync(path.join(dir, 'runtime', 'hooks', 'guard-git.mjs'), 'utf8').replace(/const leak = leakedCommits\([^)]*\);/g, 'const leak = null;');
  assert.ok(old.includes('const leak = null;'));
  fs.writeFileSync(path.join(dir, 'runtime', 'hooks', 'guard-git.mjs'), old);
  const res = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  assert.equal(byName(res, '已装的 hook 与仓库一致').status, 'warn');
  const stale = byName(res, 'hook 实跑自检');
  assert.equal(stale.status, 'warn', stale.detail.join('；'));
  assert.ok(stale.detail.some(d => d.includes('旧副本') && d.includes('install.mjs --apply')));
});

test('同一毫秒连跑两次体检：实跑自检都通过，不被「本会话已提醒过」吞掉 G-05（#162）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const now = Date.now;
  Date.now = () => 1764300000000;
  try {
    const a = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'hook 实跑自检');
    const b = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'hook 实跑自检');
    assert.equal(a.status, 'ok', a.detail.join('；'));
    assert.equal(b.status, 'ok', b.detail.join('；'));
  } finally {
    Date.now = now;
  }
});

test('设置里的 hook 命令失效（node 路径没了）：实跑自检报失败', () => {
  const home = fakeHome();
  const file = path.join(home, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const g of s.hooks.PreToolUse) for (const h of g.hooks) h.command = h.command.replace(/^"[^"]+"/, '"/no/such/node"');
  fs.writeFileSync(file, JSON.stringify(s));
  const dir = stateOf(home);
  const res = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  assert.equal(byName(res, 'hook 实跑自检').status, 'fail');
});

test('wrapup-guard（#150）：装好实跑通过；Stop 命令指向别处只报未装；node 路径失效实跑报失败（#151-P2-06）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  assert.equal(byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'wrapup-guard 实跑').status, 'ok');
  const file = path.join(home, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const original = structuredClone(s);
  s.hooks.Stop[0].hooks[0].command = '"/usr/bin/node" "/old/repo/hooks/wrapup-guard.mjs"';
  fs.writeFileSync(file, JSON.stringify(s));
  const moved = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  assert.equal(byName(moved, 'Claude 权限规则').status, 'warn', '不在 runtime 副本的不算装好');
  assert.ok(byName(moved, 'Claude 权限规则').detail.some(d => d.includes('wrapup-guard')));
  assert.equal(byName(moved, 'wrapup-guard 实跑'), undefined);
  fs.writeFileSync(file, JSON.stringify(original));
  fs.writeFileSync(path.join(dir, 'wrapup-guard.off'), '');
  const off = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'wrapup-guard 实跑');
  assert.equal(off.status, 'warn', '真实状态目录里有关闭开关（第 2 轮 #151-P2-06）');
  assert.ok(off.detail.some(d => d.includes('wrapup-guard.off')));
  fs.rmSync(path.join(dir, 'wrapup-guard.off'));
  const echo = structuredClone(original);
  echo.hooks.Stop[0].hooks[0].command = `echo '{"decision":"block"}' # ${path.join(dir, 'runtime', 'hooks', 'wrapup-guard.mjs')}`;
  fs.writeFileSync(file, JSON.stringify(echo));
  const forged = runDoctor({ home, env: {}, dir, run: realRun, config: {} });
  assert.equal(byName(forged, 'wrapup-guard 实跑'), undefined, '脚本路径只在注释里、没被执行：不认作已装，不实跑（第 3 轮 #151-P2-06）');
  assert.equal(byName(forged, 'Claude 权限规则').status, 'warn');
  original.hooks.Stop[0].hooks[0].command = original.hooks.Stop[0].hooks[0].command.replace(/^"[^"]+"/, '"/no/such/node"');
  fs.writeFileSync(file, JSON.stringify(original));
  assert.equal(byName(runDoctor({ home, env: {}, dir, run: realRun, config: {} }), 'wrapup-guard 实跑').status, 'fail');
});

test('思维评审三层分开计数：提醒的会话、其中调用 skill 的、其中发起接力的', () => {
  const home = fakeHome({ installed: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const now = Date.parse('2026-11-07T12:00:00Z');
  const t = h => new Date(now - h * 3600e3).toISOString();
  const jsonl = rows => `${rows.map(r => JSON.stringify(r)).join('\n')}\n`;
  fs.writeFileSync(path.join(dir, 'thinking-review-nudges.jsonl'), jsonl([
    { time: t(1), session: 'a', event: 'prompt', signal: 'handoff', nudged: true },
    { time: t(1), session: 'a', event: 'edit', signal: 'first-edit', nudged: false, skip: 'judged' },
    { time: t(2), session: 'b', event: 'edit', signal: 'first-edit', nudged: true },
    { time: t(3), session: 'c', event: 'prompt', signal: 'asked', nudged: true },
    { time: t(24 * 9), session: 'old', event: 'prompt', signal: 'handoff', nudged: true },
  ]));
  fs.writeFileSync(path.join(dir, 'skill-usage.jsonl'), jsonl([
    { time: t(1), session: 'a', skill: 'thinking-review' },
    { time: t(3), session: 'c', skill: 'thinking-review' },
    { time: t(3), session: 'd', skill: 'other' },
  ]));
  const handoffs = path.join(dir, 'handoffs.json');
  fs.writeFileSync(handoffs, JSON.stringify([
    { title: '思维评审｜x｜y', claudeSession: 'a', createdAt: String(now - 3600e3) },
    { title: '驿窗｜工程审查', claudeSession: 'b', createdAt: String(now - 3600e3) },
  ]));
  const r = byName(runDoctor({ home, env: { POSTPANE_HANDOFFS: handoffs }, dir, run: realRun, config: {}, now }), '近 7 天思维评审触发');
  assert.equal(r.status, 'info');
  assert.match(r.detail[0], /钩子提醒 3 个会话（handoff×1、first-edit×1、asked×1）；其中调用了 thinking-review 2 个，发起接力 1 个/);
  assert.match(r.detail[1], /调用 thinking-review 2 个，发起「思维评审｜」接力 1 个/);

  fs.writeFileSync(path.join(dir, 'thinking-review-nudge.off'), '');
  const off = byName(runDoctor({ home, env: { POSTPANE_HANDOFFS: handoffs }, dir, run: realRun, config: {}, now }), '近 7 天思维评审触发');
  assert.match(off.detail[0], /已手动关闭/);
});

test('仓库钩子：带 scripts/hooks 的仓库没装 core.hooksPath 要报，并给安装命令；装了的、不带钩子的不报（复盘 P6，2026-11-20）', () => {
  const home = fakeHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-work-'));
  const repo = (name, { hooks = true, hooksPath } = {}) => {
    const r = path.join(work, name);
    spawnSync('git', ['init', '-q', r]);
    if (hooks) {
      fs.mkdirSync(path.join(r, 'scripts', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(r, 'scripts', 'hooks', 'pre-push'), '#!/bin/sh\n');
    }
    if (hooksPath) spawnSync('git', ['-C', r, 'config', 'core.hooksPath', hooksPath]);
  };
  repo('装好了', { hooksPath: 'scripts/hooks' });
  repo('没装');
  repo('指向别处', { hooksPath: '/dev/null' });
  repo('不带钩子', { hooks: false });
  fs.mkdirSync(path.join(work, '不是仓库'));
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: { workRoot: work } }), '仓库钩子已装');
  assert.equal(r.status, 'warn');
  const text = r.detail.join('\n');
  assert.match(text, /没装[\s\S]*指向别处|指向别处[\s\S]*没装/);
  assert.doesNotMatch(text, /装好了|不带钩子|不是仓库/);
  assert.match(text, /git -C .*没装.* config core\.hooksPath scripts\/hooks/);

  for (const name of ['没装', '指向别处']) spawnSync('git', ['-C', path.join(work, name), 'config', 'core.hooksPath', 'scripts/hooks']);
  const ok = byName(runDoctor({ home, env: {}, dir, run: realRun, config: { workRoot: work } }), '仓库钩子已装');
  assert.equal(ok.status, 'ok');
  assert.match(ok.detail[0], /3 个仓库/);
});

test('近 7 天坑提醒：分开数真正提醒和关键词匹配，按提醒次数排（瘦身提案 M4）', () => {
  const home = fakeHome();
  const dir = stateOf(home);
  const now = Date.parse('2026-11-20T12:00:00Z');
  const t = h => new Date(now - h * 3600e3).toISOString();
  const rows = [
    { time: t(1), session: 'a', ids: ['G-03'], reminded: ['G-03'] },
    { time: t(1), session: 'a', ids: ['G-03'], reminded: [] },
    { time: t(1), session: 'a', ids: ['G-03'], reminded: [] },
    { time: t(2), session: 'b', ids: ['G-03', 'G-04'], reminded: ['G-04'] },
    { time: t(2), session: 'c', ids: ['G-04'], reminded: ['G-04'] },
    { time: t(24 * 9), session: 'old', ids: ['G-03'], reminded: ['G-03'] },
  ];
  fs.writeFileSync(path.join(dir, 'lessons-hits.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: {}, now }), '近 7 天坑提醒');
  assert.equal(r.status, 'info');
  assert.equal(r.detail[0], '一共提醒 3 次，3 个会话，平均每会话 1.0 条');
  assert.equal(r.detail[1], 'G-04 提醒 2 次（2 个会话）/ 匹配 2 次、G-03 提醒 1 次（1 个会话）/ 匹配 4 次');
});

test('驿窗「以我的身份发送」：只有明确读到关着才通过；开着、读不懂、空文件、字段缺失或不是布尔值都报 ⚠；没有设置文件只提示没查（#154）', () => {
  const dirOf = home => path.join(home, 'Library', 'Application Support', 'app.postpane.mac');
  const check = home => byName(runDoctor({ home, env: {}, dir: stateOf(home), run: realRun, config: {} }), '驿窗「以我的身份发送」');
  const withSettings = text => {
    const home = fakeHome();
    fs.mkdirSync(dirOf(home), { recursive: true });
    fs.writeFileSync(path.join(dirOf(home), 'settings.json'), text);
    return check(home);
  };

  const none = check(fakeHome());
  assert.equal(none.status, 'info');
  assert.match(none.detail.join('\n'), /按开着处理/);

  const on = withSettings(JSON.stringify({ settings: { agentMessages: true, agentMessagesAsUser: true } }));
  assert.equal(on.status, 'warn');
  assert.match(on.detail.join('\n'), /问答框/);

  assert.equal(withSettings(JSON.stringify({ settings: { agentMessagesAsUser: false } })).status, 'ok');
  assert.equal(withSettings(JSON.stringify({ agentMessagesAsUser: false })).status, 'ok');

  for (const [label, text] of [
    ['读不懂', '{ 不是 json'],
    ['空文件', '  \n'],
    ['字段缺失', JSON.stringify({ settings: { agentMessages: true } })],
    ['字符串', JSON.stringify({ settings: { agentMessagesAsUser: 'false' } })],
    ['数字', JSON.stringify({ settings: { agentMessagesAsUser: 0 } })],
    ['null', JSON.stringify({ settings: { agentMessagesAsUser: null } })],
    ['settings 不是对象', JSON.stringify({ settings: 'x' })],
    ['settings 不是对象、顶层却写着关', JSON.stringify({ settings: 'x', agentMessagesAsUser: false })],
    ['settings 是 null、顶层却写着关', JSON.stringify({ settings: null, agentMessagesAsUser: false })],
    ['settings 是数组', JSON.stringify({ settings: [], agentMessagesAsUser: false })],
    ['字段只在顶层、settings 里没有', JSON.stringify({ settings: {}, agentMessagesAsUser: false })],
    ['顶层不是对象', '[]'],
  ]) {
    const r = withSettings(text);
    assert.equal(r.status, 'warn', label);
    assert.match(r.detail.join('\n'), /按开着处理/, label);
  }

  // 父目录没权限时查不了文件：不能当成「没有设置文件」
  if (process.getuid?.() !== 0) {
    const locked = fakeHome();
    fs.mkdirSync(dirOf(locked), { recursive: true });
    fs.writeFileSync(path.join(dirOf(locked), 'settings.json'), JSON.stringify({ settings: { agentMessagesAsUser: false } }));
    fs.chmodSync(dirOf(locked), 0o000);
    try {
      const r = check(locked);
      assert.equal(r.status, 'warn');
      assert.match(r.detail.join('\n'), /EACCES/);
    } finally {
      fs.chmodSync(dirOf(locked), 0o755);
    }
  }
});

test('合并了没拉：主目录落后远端 main 的仓库列出来并写落后几个提交；不落后的、不是仓库的、worktree 不列（#163）', () => {
  const home = fakeHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-state-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-work-'));
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  const commit = (cwd, msg) => git(cwd, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', msg);
  // 一个裸仓库当远端；本地克隆后，远端再多 n 个提交并 fetch，本地 main 就落后 n 个
  const make = (name, behind) => {
    const bare = path.join(work, `.${name}.git`);
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-seed-'));
    spawnSync('git', ['init', '-q', '-b', 'main', seed]);
    commit(seed, '第一个');
    git(seed, 'push', '-q', bare, 'main');
    const r = path.join(work, name);
    spawnSync('git', ['clone', '-q', bare, r]);
    for (let i = 0; i < behind; i++) commit(seed, `远端新提交 ${i}`);
    git(seed, 'push', '-q', bare, 'main');
    git(r, 'fetch', '-q', 'origin');
    return r;
  };
  const up = make('跟上了', 0);
  make('落后两个', 2);
  make('落后五个', 5);
  fs.mkdirSync(path.join(work, '不是仓库'));
  spawnSync('git', ['init', '-q', '-b', 'trunk', path.join(work, '没有main')]);
  spawnSync('git', ['-C', up, 'worktree', 'add', '-q', path.join(work, '一个worktree'), '-b', 'wt']);

  const r = byName(runDoctor({ home, env: {}, dir, run: realRun, config: { workRoot: work } }), '合并了没拉');
  assert.equal(r.status, 'info');
  const text = r.detail.join('\n');
  assert.match(text, /2 个仓库的主目录落后/);
  assert.match(text, /落后五个：落后 5 个提交[\s\S]*落后两个：落后 2 个提交/);
  assert.doesNotMatch(text, /跟上了|不是仓库|一个worktree/);
  assert.match(text, /查不了的仓库：[^\n]*没有main（[^）]+）/);

  // 都跟上了，但还有一个查不了：不能给 ✓（#163-P2-01）
  for (const name of ['落后两个', '落后五个']) git(path.join(work, name), 'merge', '-q', '--ff-only', 'origin/main');
  const mixed = byName(runDoctor({ home, env: {}, dir, run: realRun, config: { workRoot: work } }), '合并了没拉');
  assert.equal(mixed.status, 'info');
  assert.match(mixed.detail[0], /3 个仓库的主目录都不落后/);
  assert.match(mixed.detail.join('\n'), /查不了的仓库：[^\n]*没有main/);

  // 查不了的那个去掉以后，全部查到且都不落后，才给 ✓
  fs.rmSync(path.join(work, '没有main'), { recursive: true, force: true });
  const ok = byName(runDoctor({ home, env: {}, dir, run: realRun, config: { workRoot: work } }), '合并了没拉');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.detail.length, 1);

  // git 超时或没有输出：归到查不了，不猜成缺分支，也不当成不落后（#163-P3-01）
  const hung = (cmd, args, opts) => (args.includes('rev-list') ? { code: null, stdout: '', stderr: 'spawnSync git ETIMEDOUT' } : realRun(cmd, args, opts));
  const timedOut = byName(runDoctor({ home, env: {}, dir, run: hung, config: { workRoot: work } }), '合并了没拉');
  assert.equal(timedOut.status, 'info');
  assert.match(timedOut.detail.join('\n'), /查不了的仓库：[^\n]*ETIMEDOUT/);
  assert.doesNotMatch(timedOut.detail.join('\n'), /没有 main 或/);
});
