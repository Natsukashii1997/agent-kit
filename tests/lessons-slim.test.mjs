import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slim, machineView, upgradeCard, EVIDENCE_MARK, UPGRADE_MAX } from '../tools/lessons-slim.mjs';

const ENTRY = `# 头

## G-98 例子坑（2026-11-01 提升）

- 现象：
  - 第一件事坏了。后面还有细节。
  - 第二件事也坏了。
- 根因：只想了正常路径；失败路径没人列。
- 正确做法：先列失败路径。
- 来源：demo L-01（提交 \`abc1234\`；证据在某目录）。
- 出现过的项目：demo（备份在 ~/Library/Application Support/demo/evidence/2026-11-01/x.txt）。
- 升级：〔提醒〕未升级（2026-11-19，积压清单组 3，常浩批）：只有关键词提醒。${'很长的经过。'.repeat(40)}此前：〔文字〕已升级。
- 触发：\`demo-word\`
`;

test('卡片化：来源、长升级、多行现象挪进归档，机器视图不变', () => {
  const { lessons, archive } = slim(ENTRY);
  assert.deepEqual(machineView(lessons), machineView(ENTRY));
  assert.match(lessons, new RegExp(`- 来源：demo L-01${EVIDENCE_MARK}`));
  assert.match(lessons, /- 现象：第一件事坏了。（全文见归档）/);
  assert.match(lessons, /- 根因：只想了正常路径；失败路径没人列。\n/); // 一行且不长的不动
  assert.match(lessons, /- 出现过的项目：demo。/);
  const up = lessons.split('\n').find(l => l.startsWith('- 升级：'));
  assert.ok(Buffer.byteLength(up) <= UPGRADE_MAX + 30, up);
  assert.ok(up.startsWith('- 升级：〔提醒〕未升级：只有关键词提醒。'), up);
  assert.doesNotMatch(lessons, /此前|积压清单组|abc1234/);
  // 归档里原文一字不少
  const a = archive.join('\n');
  for (const s of ['第二件事也坏了', '提交 `abc1234`', '积压清单组 3', '此前：〔文字〕已升级', 'evidence/2026-11-01']) assert.ok(a.includes(s), s);
});

test('重跑不再挪', () => {
  const once = slim(ENTRY).lessons;
  const twice = slim(once);
  assert.equal(twice.lessons, once);
  assert.equal(twice.archive.length, 0);
});

test('短升级行只去掉状态后的日期括号，不截断', () => {
  assert.equal(upgradeCard('- 升级：〔提醒〕不升级（2026-11-07，#15，常浩确认）：个例。'), '- 升级：〔提醒〕不升级：个例。');
  assert.equal(upgradeCard('- 升级：〔机检〕并入 G-46（2026-11-20，瘦身提案 S6）。此前：〔机检〕部分升级'), '- 升级：〔机检〕并入 G-46。');
});
