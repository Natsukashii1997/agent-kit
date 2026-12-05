import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { slim, run, machineView, upgradeCard, clauses, EVIDENCE_MARK, UPGRADE_MAX, ARCHIVE } from '../tools/lessons-slim.mjs';
import { parseLessons } from '../hooks/lessons-remind.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = `# 头

## G-98 例子坑（2026-11-01 提升）

- 现象：
  - 第一件事坏了。后面还有细节。
  - 第二件事也坏了。
- 根因：只想了正常路径；失败路径没人列。
- 正确做法：先列失败路径。
  - 来源：这是正确做法里的子项，不是并入条目，不能动（2026-11-01）。
- 来源：demo L-01（提交 \`abc1234\`；证据在某目录）。
- 出现过的项目：demo（备份在 ~/Library/Application Support/demo/evidence/2026-11-01/x.txt）。
- 升级：〔提醒〕未升级（2026-11-19，积压清单组 3，常浩批）：只有关键词提醒。${'很长的经过。'.repeat(40)}此前：〔文字〕已升级。
- 触发：\`demo-word\`

## G-97 被并入的旧条目（2026-11-01 新增，2026-11-20 并入 G-98）

已并入 G-98。
- 触发：无（已并入 G-98）
- 升级：〔机检〕并入 G-98（2026-11-20，瘦身提案 S6）。此前：〔机检〕部分升级（2026-11-20，my-skills#116）
`;

test('卡片化：来源、长升级、多行现象挪进归档，机器视图不变；别的块里缩进的「来源」不动', () => {
  const { lessons, archive, manual } = slim(ENTRY);
  assert.deepEqual(manual, []);
  assert.deepEqual(machineView(lessons), machineView(ENTRY));
  assert.match(lessons, new RegExp(`\n- 来源：demo L-01${EVIDENCE_MARK}`));
  assert.match(lessons, /- 现象：第一件事坏了。（全文见归档）/);
  assert.match(lessons, /- 根因：只想了正常路径；失败路径没人列。\n/, '一行且不长的不动');
  assert.match(lessons, /- 出现过的项目：demo。/);
  assert.match(lessons, /\n {2}- 来源：这是正确做法里的子项，不是并入条目，不能动（2026-11-01）。\n/);
  const up = lessons.split('\n').find(l => l.startsWith('- 升级：〔提醒〕'));
  assert.ok(Buffer.byteLength(up) <= UPGRADE_MAX, up);
  assert.ok(up.startsWith('- 升级：〔提醒〕未升级：只有关键词提醒。'), up);
  assert.doesNotMatch(lessons.split('## G-97')[0], /此前|积压清单组|abc1234/);
  const a = archive.map(x => x.text).join('\n');
  for (const s of ['第二件事也坏了', '提交 `abc1234`', '积压清单组 3', '此前：〔文字〕已升级', 'evidence/2026-11-01']) assert.ok(a.includes(s), s);
});

test('没有来源字段的并入条目：升级记录照样挪，只留「并入 G-xx」（#227 审查 P2-02）', () => {
  const { lessons, archive } = slim(ENTRY);
  assert.match(lessons, /\n- 升级：〔机检〕并入 G-98。\n/);
  assert.ok(archive.find(x => x.id === 'G-97').text.includes('此前：〔机检〕部分升级（2026-11-20，my-skills#116）'));
  assert.equal(parseLessons(lessons).find(e => e.id === 'G-97').mergedInto, 'G-98');
});

test('升级行上限硬执行：单句就超长、找不到断点的不硬截，交人手写（#227 审查 P2-03）', () => {
  const long = `- 升级：〔体检〕部分升级：${'一段没有句号也没有分号的很长说明，'.repeat(20)}结束。`;
  assert.equal(upgradeCard(long), null);
  const text = ENTRY.replace(/^- 升级：〔提醒〕.*$/m, long);
  assert.deepEqual(slim(text).manual, ['G-98']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  fs.writeFileSync(path.join(root, 'LESSONS.md'), text);
  const r = run({ root, apply: true });
  assert.equal(r.code, 1);
  assert.match(r.message, /请手写卡片.*G-98/);
  assert.equal(fs.readFileSync(path.join(root, 'LESSONS.md'), 'utf8'), text, '没写');
  assert.ok(!fs.existsSync(path.join(root, ARCHIVE)), '归档也没写');
  // 真实 LESSONS 里每条升级行都在上限内
  for (const l of fs.readFileSync(path.join(KIT, 'LESSONS.md'), 'utf8').split('\n').filter(x => x.startsWith('- 升级：'))) assert.ok(Buffer.byteLength(l) <= UPGRADE_MAX, l);
});

test('断句：括号、引号、反引号里的句号分号不算（#227 审查 P2-04，G-44 的根因）', () => {
  const s = '西文字体自带一套窄版全角标点（，。：等），就把中文的标点挡住了。后面一句。';
  assert.equal(clauses(s)[0], '西文字体自带一套窄版全角标点（，。：等），就把中文的标点挡住了。');
  assert.equal(clauses('说「先停。再看」；然后`a;b。c`做完。')[0], '说「先停。再看」；');
});

test('写到一半失败后重跑：归档按原文去重，不重复追加（#227 审查 P2-05）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  const file = path.join(root, 'LESSONS.md');
  fs.writeFileSync(file, ENTRY);
  assert.equal(run({ root, apply: true }).code, 0);
  const archived = fs.readFileSync(path.join(root, ARCHIVE), 'utf8');
  fs.writeFileSync(file, ENTRY); // 模拟上一次写完归档、LESSONS 没写成
  const r = run({ root, apply: true });
  assert.equal(r.code, 0);
  assert.match(r.message, /归档新增 0 节/);
  assert.equal(fs.readFileSync(path.join(root, ARCHIVE), 'utf8'), archived);
  assert.equal((archived.match(/^## G-98 /gm) || []).length, 1);
  assert.match(run({ root }).message, /^0 条要挪/, '再跑一次没东西可挪');
});

test('真实 G-03：归档留着批准出处、覆盖范围和缺口；每条「部分升级」卡片都写明缺口（#227 审查 P1-01、P2-06）', () => {
  const archive = fs.readFileSync(path.join(KIT, ARCHIVE), 'utf8');
  const g03 = archive.split(/\n(?=## G-)/).find(s => s.startsWith('## G-03 '));
  for (const s of ['2026-11-27 批阅单第 7 项', '常浩批', '#135', '覆盖 13 个仓库', 'multi-agent 去掉', 'agent-autoloop', '`~/.hermes` 下不在仓库里的脚本', '纯文档直推 main']) assert.ok(g03.includes(s), s);
  const lessons = fs.readFileSync(path.join(KIT, 'LESSONS.md'), 'utf8');
  const partial = parseLessons(lessons).filter(e => e.status === '部分升级');
  assert.ok(partial.length >= 5); // G-37 2026-12-05 改为已升级
  for (const e of partial) {
    const up = lessons.split(/\n(?=## G-)/).find(s => s.startsWith(`## ${e.id} `)).split('\n').find(l => l.startsWith('- 升级：'));
    assert.match(up, /缺口/, `${e.id} 的部分升级卡片没写缺口`);
  }
  const g03card = lessons.split(/\n(?=## G-)/).find(s => s.startsWith('## G-03 '));
  for (const s of ['agent-autoloop', '`~/.hermes`', '纯文档直推 main']) assert.ok(g03card.includes(s), s);
});
