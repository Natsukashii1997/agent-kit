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
| 2026-12-02 | 授权分级的边界 | \`abg\` | 无截图 | 会话 | 档位：锁定（授权边界） |
| 2026-12-03 | 日志保留 30 天 | \`abh\` | 无截图 | 会话 | 档位：默认值。常浩 12-03 批准降级 |
`;

test('当前有效档位：写了档位的照它，没写的一律锁定；没截图、没 🔒、没写档位的只是「建议降级」，不改有效档位（AK215-P1-02）', () => {
  const rows = parseDecided(TABLE);
  assert.deepEqual(rows.map(r => r.tier), ['锁定', '锁定', '锁定', '锁定', '锁定', '默认值']);
  assert.deepEqual(rows.map(r => r.suggest), [false, true, true, false, false, false]);
  assert.deepEqual(rows.map(r => r.candidate), [false, false, true, false, false, false]);
});

test('没有截图列的登记表：整表仍是锁定，只列为建议降级；表头之前的行不算', () => {
  const rows = parseDecided('| 2026-01-01 | 表头之前 | x |\n| 日期 | 定了什么 | 备注 |\n|---|---|---|\n| 2026-11-01 | 用 A 做法 | 无 |');
  assert.deepEqual(rows.map(r => [r.what, r.tier, r.suggest]), [['用 A 做法', '锁定', true]]);
});

test('档位只认备注栏开头：定了什么里讨论档位、备注中间提到、没有备注栏、两处说法冲突，都保持锁定（第 6 轮）', () => {
  const head = '| 日期 | 定了什么 | 基线截图 | 备注 |\n|---|---|---|---|\n';
  const rows = parseDecided(head + [
    '| 2026-12-06 | 讨论「档位：默认值」字段的格式，尚未批准 | 无截图 | 等待常浩确认 |',
    '| 2026-12-06 | 日志格式 | 无截图 | 等批准后改成档位：默认值 |',
    '| 2026-12-06 | 日志保留 | 无截图 | 档位：默认值。后来改回档位：锁定 |',
    '| 2026-12-06 | 日志轮转 | 无截图 | 档位：默认值值得商量 |',
    '| 2026-12-06 | 日志位置 | 无截图 | 档位:默认值 |',
    '| 2026-12-06 | 日志压缩 | 无截图 | 档位：默认值。后来改成档位：待定 |',
    '| 2026-12-06 | 日志格式二 | 无截图 | 档位：默认值，常浩 12-06 批；档位：默认值 |',
    '| 2026-12-06 | 日志级别 | 无截图 | 档位：待定 |',
  ].join('\n'));
  assert.deepEqual(rows.map(r => r.tier), ['锁定', '锁定', '锁定', '锁定', '默认值', '锁定', '默认值', '锁定']);
  // 没写档位的才列为建议降级；写了但认不出（默认值值得商量、档位：待定）的是明确锁定，不建议降
  assert.deepEqual(rows.map(r => r.suggest), [true, true, false, false, false, false, false, false]);
  assert.deepEqual(parseDecided('| 日期 | 定了什么 |\n|---|---|\n| 2026-12-06 | 档位：默认值 |').map(r => r.tier), ['锁定']);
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
  assert.match(text, /共 6 行。当前有效：锁定 5 行，默认值 1 行/);
  assert.match(text, /建议降为默认值：2 行。只是建议/);
  assert.match(text, /\| a \| 5 \| 1 \| 2 \|/);
  assert.match(text, /要常浩单独看一眼的（提到收费、定位、对外这类字眼）：1 行\n- a｜2026-11-06｜收费方式按月/);
  assert.doesNotMatch(text, /现在算默认值/);
});
