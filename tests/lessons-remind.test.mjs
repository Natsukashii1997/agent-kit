// 坑提醒（hooks/lessons-remind.mjs）：读卡片、按触发词匹配。用自造的卡片测，不看 LESSONS.md 现在留了哪几张；真卡片由 lesson-contract.test.mjs 查
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findHits, haystackOf, LESSONS_FILE, parseLessons, run } from '../hooks/lessons-remind.mjs';

test('跨行做法取第一条，不把来源当成做法', () => {
  const rows = parseLessons('## G-01 标题\n- 正确做法：\n  - 检查对象\n- 来源：a\n## G-02 标题\n- 正确做法：\n- 来源：b');
  assert.equal(rows[0].fix, '检查对象');
  assert.equal(rows[1].fix, '');
});

test('只剩标题一行的条目：括号里读出归哪几条检查守、已删还是并入（#342）', () => {
  const [guarded, removed, merged, card] = parseLessons([
    '## G-01 甲（2026-12-25 改由检查守：执行前 a、b；tools/c.mjs）',
    '## G-02 乙（带括号）的标题（2026-12-25 删：盲测不看卡也会避开）',
    '## G-03 丙（2026-11-20 并入 G-01）',
    '## G-04 丁（2026-12-25 盲测保留）',
    '- 正确做法：做对。',
    '- 触发：`x`',
  ].join('\n'));
  assert.deepEqual([guarded.title, guarded.level, guarded.status, guarded.guards, guarded.triggers], ['甲', '机检', '已升级', ['执行前 a、b', 'tools/c.mjs'], null]);
  assert.deepEqual([removed.title, removed.status, removed.guards], ['乙（带括号）的标题', '关闭', []]);
  assert.deepEqual([merged.status, merged.mergedInto], ['并入', 'G-01']);
  assert.deepEqual([card.title, card.level, card.status, card.fix, card.triggers.length], ['丁', '提醒', '未升级', '做对。', 1], '有正文的就是还靠提醒的');
});

test('项目里的旧写法照样读：「升级」一行的层级词和状态词（#57）', () => {
  assert.equal(parseLessons('## G-99 例子\n- 升级：已升级。\n')[0].level, null);
  assert.equal(parseLessons('## G-99 例子\n- 升级：〔机检〕起步骨架。\n')[0].level, '机检');
  // 状态：未升级 / 不升级 / 部分升级 / 关闭 照词取，其余算已升级；新旧写法都认（审查 P2-01、P2-02）
  const st = s => parseLessons(`## G-99 例子\n- 升级：${s}\n`)[0].status;
  assert.equal(st('〔提醒〕未升级。'), '未升级');
  assert.equal(st('〔提醒〕不升级（常浩确认）'), '不升级');
  assert.equal(st('〔体检〕部分升级：缺一项'), '部分升级');
  assert.equal(st('〔机检〕机器拦截'), '已升级');
  // 关闭：坑本身已被代码消除，不再需要升级；层级写现在靠什么守住，后面保留的旧记录不影响状态
  assert.equal(st('〔提醒〕关闭（2026-11-19，积压清单组 15）：核实坑已被代码消除。此前：〔提醒〕未升级。'), '关闭');
  assert.equal(parseLessons('## G-99 例子\n- 升级：〔结构〕关闭（2026-11-19，积压清单组 15）：只留一种做法。\n')[0].level, '结构');
  assert.equal(st('未升级。'), '未升级');
});

test('平常命令、平常写法：整个钩子一声不吭', () => {
  const real = () => fs.readFileSync(LESSONS_FILE, 'utf8');
  for (const command of [
    'git status', 'npm test', 'ls -la', 'node --test tests/', 'git push -u origin claude/x', 'cat README.md', 'git checkout main', 'git checkout -b claude/x origin/main',
    'ps aux | grep node', 'ps -ef', 'ps -o pid,command -p 1', 'rm -rf node_modules', 'cat ~/.codex/AGENTS.md', 'npm run build', 'sed -i "" "s/a/b/" README.md',
    'launchctl list | grep hermes', 'hermes cron list', 'codesign --force --sign - build/Postpane.app', 'const fake = makeFakeHost()',
  ])
    assert.equal(run({ tool_name: 'Bash', cwd: '/w/repo', tool_input: { command } }, real), '', command);
});

test('改文件类工具：拿路径和新内容来比', () => {
  const h = haystackOf({ tool_name: 'Edit', tool_input: { file_path: '/p/src/time.js', old_string: 'a', new_string: 'x.updatedAt.slice(0, 16)' } });
  assert.ok(h.includes('/p/src/time.js') && h.includes('updatedAt.slice'));
  assert.equal(haystackOf({}), '');
});

test('作为 hook 真跑：同一会话同一条只提醒一次，并记一行命中日志', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-remind-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // 装好的样子：LESSONS.md 在 hooks/ 旁边
  fs.cpSync(path.resolve(import.meta.dirname, '../hooks'), path.join(tmp, 'kit/hooks'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'kit/LESSONS.md'), '## G-90 例子\n- 正确做法：先看清楚。\n- 触发：`deploy now`\n');
  const dir = path.join(tmp, 'state');
  const hook = command =>
    spawnSync(process.execPath, [path.join(tmp, 'kit/hooks/lessons-remind.mjs')], {
      input: JSON.stringify({ session_id: 's1', tool_name: 'Bash', cwd: '/x/work-desk', tool_input: { command } }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_KIT_STATE_DIR: dir },
    });
  const first = hook('deploy now com.x');
  assert.equal(first.status, 0, first.stderr);
  const ctx = JSON.parse(first.stdout).hookSpecificOutput;
  assert.equal(ctx.hookEventName, 'PreToolUse');
  assert.match(ctx.additionalContext, /G-90 例子.*先看清楚。/);
  assert.equal(ctx.permissionDecision, undefined, '只提醒，不做放行或拦截的决定');
  assert.equal(hook('deploy now com.y').stdout, '', '同一会话第二次不再提醒');
  const log = fs.readFileSync(path.join(dir, 'lessons-hits.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(fs.existsSync(path.join(dir, 'remind-sessions')), '去重记录放在状态目录，不放 /tmp');
  assert.equal(log.length, 2);
  assert.deepEqual(log[1].reminded, []);
  // M3：日志记下是哪个触发词命中的（瘦身提案 M3），只记触发词本身，不记命令内容
  assert.deepEqual(log[0].words, { 'G-90': ['deploy now'] });
  assert.ok(!JSON.stringify(log).includes('com.x'));
  assert.equal(hook('git status').stdout, '');
  // 卡片读不了：提醒没了，该拦的照样拦
  fs.rmSync(path.join(tmp, 'kit/LESSONS.md'));
  assert.equal(JSON.parse(hook("pkill -f 'pnpm test'").stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(hook('deploy now').stderr, /本次未提醒/);
});

// ---------- 瘦身提案（2026-11-20 常浩批 M1、M2、M5） ----------

const sample = parseLessons([
  '## G-98 例子',
  '- 触发（改文件）：`editonly`',
  '- 触发（主目录）：`mainonly`',
  '- 触发：`anywhere`',
  '- 升级：〔提醒〕未升级',
  '## G-97 并入的例子',
  '- 触发：无（已并入 G-98）',
  '- 升级：〔提醒〕并入 G-98（2026-11-20，瘦身提案）。此前：〔提醒〕未升级。',
].join('\n'));
const hitIds = (input, entries = sample) => findHits(entries, input).map(h => h.entry.id);
const bash = (command, cwd = '/w/repo') => ({ tool_name: 'Bash', cwd, tool_input: { command } });
const write = (file_path, content, cwd = '/w/repo') => ({ tool_name: 'Write', cwd, tool_input: { file_path, content } });

test('触发行可以限定范围：「改文件」只在写文件时匹配（M1）', () => {
  assert.deepEqual(hitIds(bash('run editonly')), []);
  assert.deepEqual(hitIds(write('/w/repo/a.sh', 'editonly')), ['G-98']);
  for (const tool of ['Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'])
    assert.deepEqual(hitIds({ tool_name: tool, cwd: '/w/repo', tool_input: { file_path: '/w/repo/a.sh', new_string: 'editonly' } }), ['G-98'], tool);
});

test('「主目录」只在不是 worktree 的目录匹配（M2）', () => {
  assert.deepEqual(hitIds(bash('mainonly', '/w/repo')), ['G-98']);
  assert.deepEqual(hitIds(bash('mainonly', '/w/repo/.claude/worktrees/x')), []);
  assert.deepEqual(hitIds(bash('mainonly', '/Users/n/Sandbox/worktrees/repo-x')), []);
  assert.deepEqual(hitIds(bash('anywhere', '/w/repo/.claude/worktrees/x')), ['G-98'], '没限定范围的照常匹配');
});

test('改 .md 文件不匹配（M5）；代码文件、apply_patch 里混着代码文件照常匹配', () => {
  assert.deepEqual(hitIds(write('/w/repo/docs/x.md', 'anywhere editonly')), []);
  assert.deepEqual(hitIds(write('/w/repo/x.mjs', 'anywhere')), ['G-98']);
  const patch = files => ({ tool_name: 'apply_patch', cwd: '/w/repo', tool_input: { command: `*** Begin Patch\n${files.map(f => `*** Update File: ${f}\n+anywhere`).join('\n')}\n*** End Patch` } });
  assert.deepEqual(hitIds(patch(['docs/a.md'])), []);
  assert.deepEqual(hitIds(patch(['docs/a.md', 'src/b.js'])), ['G-98']);
  assert.deepEqual(hitIds(bash('cat README.md | grep anywhere')), ['G-98'], 'Bash 命令不看文件后缀');
});

test('命中结果带上是哪个触发词（M3）', () => {
  const h = findHits(sample, bash('anywhere mainonly'));
  assert.deepEqual(h.map(x => x.words), [['mainonly', 'anywhere']]);
});

test('「并入」的条目：状态是并入，记下并到哪条，没有触发词', () => {
  const merged = sample.find(e => e.id === 'G-97');
  assert.equal(merged.status, '并入');
  assert.equal(merged.mergedInto, 'G-98');
  assert.deepEqual(merged.triggers, []);
});
