import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES } from '../git-hooks/check-rules.mjs';
import { readConfig } from '../git-hooks/config.mjs';
import { GLOBAL_RULES_LIMIT, expandShared } from '../tools/global-instructions.mjs';

// 防臃肿（#209，常浩 2026-12-02「彻底解决只加不减」）里只管 agent-kit 自己的部分。
// 各仓库共用的预算和准入规则的用例在 check-rules.test.mjs，每周清理清单的在 bloat.test.mjs。
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 两份全局规则共用一个篇幅上限 GLOBAL_RULES_LIMIT（tools/global-instructions.mjs，怎么算的写在那里）。
// 这里量仓库里拼装后的版本；含本机个人段的装机版由装机预览和每周清单（tools/bloat.mjs）量。
// 过渡：Codex 那份 2026-12-05 还是 48,129 字节，缩减合并前先按 12-02 的实际大小只许变小。缩到上限以内后删掉这一行，下面有测试提醒。
const CODEX_TRANSITION_LIMIT = 48_200;
const composed = tool => {
  const rel = tool === 'claude' ? 'global/claude/CLAUDE.md' : 'global/codex/AGENTS.md';
  const r = expandShared(fs.readFileSync(path.join(KIT, rel), 'utf8'), tool);
  assert.deepEqual(r.missing, []);
  return Buffer.byteLength(r.text);
};
for (const tool of ['claude', 'codex']) {
  test(`篇幅上限：拼装后的 ${tool} 全局规则不超过上限`, () => {
    const limit = tool === 'codex' ? CODEX_TRANSITION_LIMIT : GLOBAL_RULES_LIMIT.bytes;
    const size = composed(tool);
    assert.ok(size <= limit, `${tool} 全局规则 ${size} 字节，超过上限 ${limit}：要加先减，把过期、重复、已由机器强制的内容删掉或合并`);
  });
}
test('过渡线还该不该留：Codex 缩到统一上限以内后，删掉 CODEX_TRANSITION_LIMIT', () => {
  const size = composed('codex');
  assert.ok(size > GLOBAL_RULES_LIMIT.bytes, `Codex 全局规则已缩到 ${size} 字节（上限 ${GLOBAL_RULES_LIMIT.bytes}）：删掉 CODEX_TRANSITION_LIMIT 和这条测试，两份都按 GLOBAL_RULES_LIMIT 查`);
});

test('本仓库的规则检查设置读得出来：ruleFiles 每一项都对得上真实文件，LESSONS.md 有上限', () => {
  const { checkRules } = readConfig(KIT, Object.keys(RULES));
  assert.ok(checkRules.budgets['LESSONS.md'] > 0);
  for (const pattern of checkRules.ruleFiles) {
    const dir = path.join(KIT, path.dirname(pattern.replace(/\*\*\/.*$/, 'x')));
    assert.ok(fs.existsSync(pattern.includes('*') ? dir : path.join(KIT, pattern)), `${pattern} 对不上任何文件：改了名字要同步改 scripts/hooks.json`);
  }
});
