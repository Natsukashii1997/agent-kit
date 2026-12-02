import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { format, parseDecided, scan } from '../tools/decided-triage.mjs';

const TABLE = `# 已定内容登记表

| 日期 | 定了什么（页面或功能） | 提交号 | 基线截图 | 在哪定的 | 备注 |
|---|---|---|---|---|---|
| 2026-11-04 | 侧栏按钮用常规说法 | \`abc\` | \`evidence/a.png\` | PR #1 | 无 |
| 2026-11-05 | 回信排序按时间 | \`abd\` | 无截图（行为） | PR #2 | 无 |
| 2026-11-06 | 收费方式按月 | \`abe\` | 无截图 | 会话 | 无 |
| 2026-11-07 | 导出格式固定为 PDF | \`abf\` | 无截图 | 会话 | 🔒 常浩点名锁定 |
`;

test('有基线截图或写了 🔒 的是锁定，其余是默认值；默认值里提到收费、定位的列为候选', () => {
  const rows = parseDecided(TABLE);
  assert.deepEqual(rows.map(r => r.tier), ['锁定', '默认值', '默认值', '锁定']);
  assert.deepEqual(rows.map(r => r.candidate), [false, false, true, false]);
});

test('没有截图列的登记表整表算默认值；表头之前的行不算', () => {
  const rows = parseDecided('| 2026-01-01 | 表头之前 | x |\n| 日期 | 定了什么 | 备注 |\n|---|---|---|\n| 2026-11-01 | 用 A 做法 | 无 |');
  assert.deepEqual(rows.map(r => [r.what, r.tier]), [['用 A 做法', '默认值']]);
});

test('扫项目目录：只认 .git 是文件夹的仓库，worktree 不重复算；汇总带每个项目的两档行数', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-decided-'));
  for (const [name, git] of [['a', 'dir'], ['a-wt', 'file']]) {
    fs.mkdirSync(path.join(root, name, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'docs', 'DECIDED.md'), TABLE);
    if (git === 'dir') fs.mkdirSync(path.join(root, name, '.git'));
    else fs.writeFileSync(path.join(root, name, '.git'), 'gitdir: x');
  }
  const projects = scan(root);
  assert.deepEqual(projects.map(p => p.project), ['a']);
  const text = format(projects);
  assert.match(text, /共 4 行；锁定 2 行，默认值 2 行/);
  assert.match(text, /\| a \| 2 \| 2 \|/);
  assert.match(text, /候选（现在算默认值，他点名才锁定）：1 行\n- a｜2026-11-06｜收费方式按月/);
});
