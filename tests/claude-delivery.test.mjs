// 只保护展开后的交付与收尾边界。回答是否符合预期另用同题行为对照验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { expandShared } from '../tools/global-instructions.mjs';

test('Claude 将纯审核、受托起草与实施分开，只有本轮必需的决定才等待', () => {
  const template = readFileSync(new URL('../global/claude/CLAUDE.md', import.meta.url), 'utf8');
  const { text, missing, error } = expandShared(template, 'claude');
  assert.ifError(error);
  assert.deepEqual(missing, []);
  const sections = text.split(/^## /m);
  const scope = sections.find(s => s.startsWith('分工与沟通')) ?? '';
  const ending = sections.find(s => s.includes('每轮答复以「收尾三项」结束')) ?? '';
  assert.ok(scope.includes('仅当本轮要求起草、改写或交候选时才给成稿'), '缺少成稿触发条件');
  assert.ok(scope.includes('仅允许附稿或说明存放位置，不算要求起草'), '区分许可和委托');
  assert.ok(scope.includes('明确要求实施的照办，仍守授权'), '实施仍按授权执行');
  assert.ok(ending.includes('独立的纯咨询、审核答完用〔已结束〕'), '未请求的工作不阻止本轮结束');
  assert.ok(ending.includes('主线中的插问答完，按主线实际进度和状态收尾'), '不把插问结束当成整条主线结束');
  assert.ok(ending.includes('不把建议变成待办或索要后续授权'), '不代用户创建后续任务');
  assert.ok(ending.includes('仅当完成本轮请求确需本人拍板时才用〔等你决定〕'), '保留必要决定');
});
