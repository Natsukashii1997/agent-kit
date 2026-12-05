import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditSheet, digest, pauseState, projectOf, readLedger, recentCommits, sample } from '../tools/owner-ledger.mjs';
import { LEDGER_FILE } from '../hooks/wrapup-guard.mjs';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'owner-ledger.mjs');
const NOW = Date.parse('2026-12-03T04:00:00Z');
const row = (hoursAgo, cwd, what) => ({ ts: new Date(NOW - hoursAgo * 36e5).toISOString(), session: 's', cwd, what, why: '理由', undo: 'git revert x' });

test('摘要：只读窗口内的行，按项目计数，碰到界面、已定内容这类字眼的单列为需要关注', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-ledger-'));
  const rows = [row(2, '/w/niuma-home/.claude/worktrees/a', '缓存改用内存表'), row(3, '/w/niuma-home', '首页界面的空状态换了说法'), row(5, '/w/postpane', '日志按天切'), row(30, '/w/postpane', '昨天以前的')];
  fs.writeFileSync(path.join(dir, LEDGER_FILE), rows.map(r => JSON.stringify(r)).join('\n') + '\n坏行\n');
  const got = readLedger(dir, { now: NOW, days: 1 });
  assert.deepEqual(got.map(r => r.what), ['缓存改用内存表', '首页界面的空状态换了说法', '日志按天切']);
  const text = digest(got, 1);
  assert.equal(text[0], '近 1 天代你定了 3 项，涉及 2 个项目：niuma-home 2，postpane 1。');
  assert.equal(text[1], '需要关注 1 项（碰到界面、体验、已定内容、规则、权限、数据或发布，或是在全局暂停期间定的）：');
  assert.equal(text[2], '- niuma-home｜首页界面的空状态换了说法｜因为：理由｜撤回：git revert x');
  assert.match(digest([{ ...row(1, '/w/postpane', '日志按天切'), paused: true }], 1)[2], /^- 【暂停期间】postpane｜日志按天切/);
  assert.match(digest([], 7)[0], /近 7 天账本里没有/);
  // 账本在但读不出（这里做成目录）：不能显示成「没有代你定的事」（AK215-P2-09）；账本还不存在才算没有
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-ledger-'));
  assert.equal(readLedger(bad, { now: NOW }).unreadable, undefined);
  fs.mkdirSync(path.join(bad, LEDGER_FILE));
  assert.equal(readLedger(bad, { now: NOW }).unreadable, 'EISDIR');
  assert.deepEqual(digest(readLedger(bad, { now: NOW }), 1).map(l => /账本读不出（EISDIR）.*这不等于没有/.test(l)), [true]);
  const cli = spawnSync(process.execPath, [TOOL], { encoding: 'utf8', env: { ...process.env, AGENT_KIT_STATE_DIR: bad } });
  assert.match(cli.stdout, /账本读不出（EISDIR）/);
  assert.equal(projectOf('/w/niuma-home/.claude/worktrees/a'), 'niuma-home');
  assert.equal(sample(got, 2, () => 0).length, 2);
  assert.equal(sample(got, 9).length, 3);
});

test('暂停开关：pause 要写原因，写了之后 status 看得到，resume 删掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-ledger-'));
  const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env: { ...process.env, AGENT_KIT_STATE_DIR: dir } });
  assert.equal(run('pause').status, 2);
  assert.equal(pauseState(dir).paused, false);
  assert.equal(run('pause', '发现界面被改偏').status, 0);
  assert.match(pauseState(dir).note, /发现界面被改偏/);
  assert.match(run('status').stdout, /暂停中/);
  assert.equal(run('resume').status, 0);
  assert.equal(pauseState(dir).paused, false);
  assert.equal(run('nope').status, 2);
});

test('审计单：以实际提交为入口，按 PR 号或提交号对账本；对不上的标出来；worktree 不算仓库', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-ledger-'));
  fs.mkdirSync(path.join(root, 'a', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'a-wt'));
  fs.writeFileSync(path.join(root, 'a-wt', '.git'), 'gitdir: x');
  const log = 'abc1234\t缓存改用内存表 (#12)\ndef5678\t修首页空状态 (#123)\n';
  // 假 git：remote 是不是 origin、本地 main 和远端 main 各指到哪
  const fake = ({ remotes = 'origin\n', local = 'aaaaaaa1', remote = 'aaaaaaa1\trefs/heads/main\n' } = {}) => (dir, args) =>
    args[0] === 'remote' ? remotes : args[0] === 'rev-parse' ? `${local}\n` : args[0] === 'ls-remote' ? remote : log;
  const { commits, incomplete } = recentCommits(root, 7, fake());
  assert.deepEqual(commits.map(c => [c.project, c.sha]), [['a', 'abc1234'], ['a', 'def5678']]);
  assert.deepEqual(incomplete, []);
  // 本地 main 落后于远端、问不到远端：都记成范围不完整，审计单开头写出来；没有 origin 的本地仓库不算
  const behind = recentCommits(root, 7, fake({ remote: 'bbbbbbb2\trefs/heads/main\n' })).incomplete;
  assert.match(behind[0].why, /本地 main（aaaaaaa）和远端（bbbbbbb）对不上/);
  assert.match(recentCommits(root, 7, fake({ remote: '' })).incomplete[0].why, /问不到远端/);
  assert.deepEqual(recentCommits(root, 7, fake({ remotes: '', remote: '' })).incomplete, []);
  // git 命令本身失败（返回 null）不能当成「没有 origin」或「没有提交」（第 3 轮 AK215-P2-04）
  const broken = recentCommits(root, 7, (dir, args) => (args[0] === 'remote' ? null : log)).incomplete;
  assert.match(broken[0].why, /读不了这个仓库的远端配置（git remote 失败）/);
  const noLog = recentCommits(root, 7, (dir, args) => (args[0] === 'log' ? null : fake()(dir, args)));
  assert.deepEqual([noLog.commits, noLog.incomplete.map(x => x.why)], [[], ['读不了本地 main 的提交记录（git log 失败），这个仓库一个提交都没抽到']]);
  // 真跑默认的 git：目录看着像仓库（有 .git 文件夹）但其实是坏的，命令失败，记成范围不完整
  assert.equal(recentCommits(root, 7).incomplete[0].project, 'a');
  assert.match(auditSheet(commits, [], behind), /## 审计范围不完整\n.*不能当作它们的完整审计：\n- a：本地 main/);
  assert.doesNotMatch(auditSheet(commits, []), /审计范围不完整/);
  const rows = [{ ...row(1, '/w/a', '缓存改用内存表'), evidence: 'a#12' }, { ...row(1, '/w/b', '别的项目'), evidence: 'b#123' }];
  const text = auditSheet(commits, rows);
  assert.match(text, /## a abc1234 缓存改用内存表 \(#12\)\n- 账本：缓存改用内存表/);
  assert.match(text, /## a def5678 修首页空状态 \(#123\)\n- 账本里没有对应的行/);
});
