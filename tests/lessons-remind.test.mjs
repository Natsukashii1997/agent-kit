// 坑提醒（hooks/lessons-remind.mjs）：读卡片、送提醒、记日志。真卡片由 lesson-contract.test.mjs 查，什么时候送由 card-triggers.test.mjs 查
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LESSONS_FILE, parseLessons, run } from '../hooks/lessons-remind.mjs';

test('只剩标题一行的条目：括号里读出归哪几条检查守、已删还是并入（#342）', () => {
  const [guarded, removed, merged, card] = parseLessons([
    '## G-01 甲（2026-12-25 改由检查守：执行前 a、b；tools/c.mjs）',
    '## G-02 乙（带括号）的标题（2026-12-25 删：盲测不看卡也会避开）',
    '## G-03 丙（2026-11-20 并入 G-01）',
    '## G-04 丁（2026-12-25 盲测保留）',
    '- 正确做法：做对。',
  ].join('\n'));
  assert.deepEqual([guarded.title, guarded.level, guarded.status, guarded.guards, guarded.fix], ['甲', '机检', '已升级', ['执行前 a、b', 'tools/c.mjs'], '']);
  const [part] = parseLessons('## G-05 戊（2026-12-25 改由检查守：执行前 a；git-hooks/b.mjs；守不到：丙；丁）');
  assert.deepEqual([part.status, part.guards, part.gap], ['部分升级', ['执行前 a', 'git-hooks/b.mjs'], '丙；丁'], '只守住一部分的写明缺口');
  assert.deepEqual([removed.title, removed.status, removed.guards], ['乙（带括号）的标题', '关闭', []]);
  assert.deepEqual([merged.status, merged.mergedInto], ['并入', 'G-01']);
  assert.deepEqual([card.title, card.level, card.status, card.fix], ['丁', '提醒', '未升级', '做对。'], '有正文的就是还靠提醒的');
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

test('作为 hook 真跑：同一会话同一条只提醒一次，并记一行命中日志', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-remind-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // 装好的样子：LESSONS.md 在 hooks/ 旁边
  fs.cpSync(path.resolve(import.meta.dirname, '../hooks'), path.join(tmp, 'kit/hooks'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'kit/LESSONS.md'), '## G-24 例子\n- 正确做法：先看清楚。\n');
  const dir = path.join(tmp, 'state');
  const hook = command =>
    spawnSync(process.execPath, [path.join(tmp, 'kit/hooks/lessons-remind.mjs')], {
      input: JSON.stringify({ session_id: 's1', tool_name: 'Bash', cwd: '/x/work-desk', tool_input: { command } }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_KIT_STATE_DIR: dir },
    });
  const first = hook('open claude://com.x');
  assert.equal(first.status, 0, first.stderr);
  const ctx = JSON.parse(first.stdout).hookSpecificOutput;
  assert.equal(ctx.hookEventName, 'PreToolUse');
  assert.match(ctx.additionalContext, /G-24 例子.*先看清楚。/);
  assert.equal(ctx.permissionDecision, undefined, '只提醒，不做放行或拦截的决定');
  assert.equal(hook('open claude://com.y').stdout, '', '同一会话第二次不再提醒');
  const log = fs.readFileSync(path.join(dir, 'lessons-hits.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(fs.existsSync(path.join(dir, 'remind-sessions')), '去重记录放在状态目录，不放 /tmp');
  assert.equal(log.length, 2);
  assert.deepEqual([log[0].reminded, log[1].ids, log[1].reminded], [['G-24'], ['G-24'], []]);
  assert.ok(!JSON.stringify(log).includes('com.x'), '不记命令内容');
  assert.equal(hook('git status').stdout, '');
  // 卡片读不了：提醒没了，该拦的照样拦
  fs.rmSync(path.join(tmp, 'kit/LESSONS.md'));
  assert.equal(JSON.parse(hook("pkill -f 'pnpm test'").stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(hook('open claude://x').stderr, /本次未提醒/);
});

// #343 审查 P2-05：catch 里一行 40 个斜杠，正则就算到钩子超时，那一次的检查全部跳过。没修好时下面这几样半分钟都算不完
test('怪内容也算得完：一长串斜杠、没有断点的长词、几万字挤在一行、成片的空白', async () => {
  const read = 'const load = () => { try { return JSON.parse(fs.readFileSync(p)); } catch {\n';
  const odd = [
    `${read}${'/'.repeat(80)}\nthrow x; } }`,
    `${read}${'// a\n'.repeat(5000)}throw x; } }`,
    `${read}${' '.repeat(60000)}throw x; } }`,
    'x'.repeat(300000),
    'a.b/'.repeat(60000),
    `s = open(p)${'(a)'.repeat(80000)}`,
    'open(a)'.repeat(40000),
  ];
  const hook = (tool_name, tool_input) => new Promise(done => {
    const p = execFile(process.execPath, [path.resolve(import.meta.dirname, '../hooks/lessons-remind.mjs')], { timeout: 30_000, env: { ...process.env, AGENT_KIT_NO_LOG: '1' } }, e => done(e ? `${e.signal ?? e.code}` : 'ok'));
    p.stdin.end(JSON.stringify({ session_id: 's', cwd: path.resolve(import.meta.dirname, '..'), tool_name, tool_input }));
  });
  for (const content of odd) {
    const got = await Promise.all([
      hook('Write', { file_path: path.resolve(import.meta.dirname, '../odd.js'), content }),
      hook('Bash', { command: `cat > odd.py <<'EOF'\n${content}\nEOF\n` }),
      hook('Bash', { command: `python3 - <<'EOF'\nopen('odd.txt', 'w')\n${content}\nEOF\n` }),
    ]);
    assert.deepEqual(got, ['ok', 'ok', 'ok'], content.slice(0, 90));
  }
});
