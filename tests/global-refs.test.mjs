// 现行文件里引用的全局规则章节必须存在（agent-kit#280）。
// 全局规则改名、删节后，别处指向旧章节的说法没人搜：#145、#121、#277（删节后十几处指向已删章节，#279 补了仍漏 2 处）。
// 扫本仓库现行文件里「全局规则 / 指令第 N 节」「全局规则 / 指令「节名」」「CLAUDE.md 第 N 节」三种写法，
// 节号要在 Claude 那份的标题里有，节名（或「先问清单」这类节内说法）要在 global/ 的规则原文里出现。写成「原全局规则……」的是历史说明，放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 历史记录、提案、交接、登记表、来由写的是当时的章节，不查。
const SKIP = /^(docs\/(history|proposals|research|thinking-review|reviews)\/|CURRENT\.md$|docs\/DECIDED\.md$|global\/来由\.md$|.*CHANGELOG\.md$)/;
const REF = /(原)?(?:全局(?:规则|指令)?的?\s*第\s*(\d+)\s*节|全局(?:规则|指令)的?\s*「([^」]{2,30})」|CLAUDE\.md`?\s*第\s*(\d+)\s*节)/g;

function headings(text) {
  return text.split('\n').filter(l => l.startsWith('## ')).map(l => l.slice(3).trim());
}

export function validSections(claude, ...others) {
  return {
    numbers: new Set(headings(claude).map(h => h.match(/^(\d+)\./)?.[1]).filter(Boolean)),
    text: [claude, ...others].join('\n'),
  };
}

export function staleRefs(text, valid) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(REF)) {
      if (m[1]) continue;
      const num = m[2] || m[4];
      const ok = num ? valid.numbers.has(num) : valid.text.includes(m[3]);
      if (!ok) out.push({ line: i + 1, ref: m[0] });
    }
  });
  return out;
}

const read = f => fs.readFileSync(path.join(KIT, f), 'utf8');
const SHARED = fs.readdirSync(path.join(KIT, 'global/shared')).filter(f => f.endsWith('.md')).map(f => read(`global/shared/${f}`));
const VALID = validSections(read('global/claude/CLAUDE.md'), read('global/codex/AGENTS.md'), ...SHARED);

test('认得出指向已删章节的三种写法，现有章节和写明「原」的历史说明放行', () => {
  const valid = validSections('## 0. 回复语言\n## 12. 每轮答复以「收尾三项」结束\n## 15. 已定内容要改，先单独确认\n', '## 先校准问题，再解决问题\n', '**只有这些事找我**：先问清单里的动作');
  const sample = [
    '按全局规则第 5 节，换思路',              // 已删的节号
    '全局指令「代码库归你」一节',               // 已删的节名
    '（`~/.claude/CLAUDE.md` 第 3 节）处理',    // 路径加节号
    '全局第 13 节：回常浩亲手发的每条消息',     // 不带「规则」二字
    '照全局规则第 12 节写收尾',                 // 现有节号
    '全局规则「已定内容要改」',                 // 现有节名（Claude）
    '全局指令「先校准问题」',                   // 现有节名（只在 Codex 那份）
    '全局规则的「先问清单」',                   // 节内说法（在共用段里）
    '原全局规则第 3 节「代码库归你」2026-12-12 退出', // 历史说明
    '全局规则第 16 节',                         // 不存在的节号
  ].join('\n');
  assert.deepEqual(staleRefs(sample, valid).map(r => r.line), [1, 2, 3, 4, 10]);
});

test('本仓库现行文件里引用的全局规则章节都存在', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: KIT, encoding: 'utf8' })
    .split('\0').filter(f => /\.(md|mjs|js|py|json|sh)$/.test(f) && !SKIP.test(f) && f !== 'tests/global-refs.test.mjs');
  const bad = files.flatMap(f => staleRefs(read(f), VALID).map(r => `${f}:${r.line} ${r.ref}`));
  assert.deepEqual(bad, [], '这些地方指向的全局规则章节已经不在了：改成现在的出处，或写成「原全局规则……」的历史说明');
});
