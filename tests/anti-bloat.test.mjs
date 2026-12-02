import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES } from '../git-hooks/check-rules.mjs';
import { readConfig } from '../git-hooks/config.mjs';
import { expandShared } from '../tools/global-instructions.mjs';

// 防臃肿（#209，常浩 2026-12-02「彻底解决只加不减」）里只管 agent-kit 自己的部分。
// 各仓库共用的预算和准入规则的用例在 check-rules.test.mjs，每周清理清单的在 bloat.test.mjs。
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 拼装后的 Codex 全局规则的上限。和 Claude 那条（global-instructions.test.mjs 的 CLAUDE_LIMIT）不同，这条不留余量：
// 余量就是下一轮变胖的空间。要加先减；这个数字只许往下调。
const CODEX_LIMIT = 48_200; // 2026-12-02 全局规则精简重写（#206）合并后实际 48,129 字节，取整到百；精简前是 55,918
test('篇幅预算：拼装后的 Codex 全局规则不超过上限', () => {
  const r = expandShared(fs.readFileSync(path.join(KIT, 'global', 'codex', 'AGENTS.md'), 'utf8'), 'codex');
  assert.deepEqual(r.missing, []);
  const size = Buffer.byteLength(r.text);
  assert.ok(size <= CODEX_LIMIT, `Codex 全局规则 ${size} 字节，超过上限 ${CODEX_LIMIT}：要加先减，把过期、重复、已由机器强制的内容删掉或合并`);
});

test('本仓库的规则检查设置读得出来：ruleFiles 每一项都对得上真实文件，LESSONS.md 有上限', () => {
  const { checkRules } = readConfig(KIT, Object.keys(RULES));
  assert.ok(checkRules.budgets['LESSONS.md'] > 0);
  for (const pattern of checkRules.ruleFiles) {
    const dir = path.join(KIT, path.dirname(pattern.replace(/\*\*\/.*$/, 'x')));
    assert.ok(fs.existsSync(pattern.includes('*') ? dir : path.join(KIT, pattern)), `${pattern} 对不上任何文件：改了名字要同步改 scripts/hooks.json`);
  }
});
