// 用原拼装器检查两个真正出口。只验证装配与机器读取的字样，不推断授权、内容质量或用户接受。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandShared, compose } from '../tools/global-instructions.mjs';
import { BASIS_KINDS, basisProblem } from '../hooks/wrapup-guard.mjs';
import { hasRestatement } from '../hooks/restate-guard.mjs';
const root = fileURLToPath(new URL('../global/', import.meta.url));
const names = { claude: 'claude/CLAUDE.md', codex: 'codex/AGENTS.md' };
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const role = '本人角色样本<!-- literal -->';
const blocks = '<!-- personal:role -->\n' + role + '\n<!-- /personal:role -->';
function assembled(tool, base = read(names[tool])) {
  const shared = expandShared(base, tool);
  assert.equal(shared.error, null);
  assert.deepEqual(shared.missing, []);
  const result = compose(shared.text, blocks);
  assert.deepEqual(result.missing, []);
  assert.doesNotMatch(result.text, /<!--\s*(?:shared|personal)\s*:/);
  assert.equal(result.text.split(role).length - 1, tool === 'codex' ? 1 : 0);
  return result.text;
}
function checkPair(tool, text) {
  const codex = tool === 'codex';
  for (const kind of BASIS_KINDS) {
    const how = text.split('\n').find(s => s.includes('问你的依据：类别｜依据'));
    assert.ok(how && how.includes(kind), '提问模板缺原因类别 ' + kind);
  }
  const ask = text.split('**只有这些事找')[1]?.split('**授权看原话')[0] || '';
  const list = [...ask.matchAll(/^(\d+)\. .+$/gm)].map(m => Number(m[1]));
  assert.deepEqual(list, Array.from({length: codex ? 9 : 8}, (_,i) => i + 1));
  assert.equal(text.includes('安装、更新或启用第三方能力'), codex);
  const marked = text.match(/^\*\*本次完成\*\*：.+\n\*\*当前状态\*\*：〔状态词〕.+\n\*\*下一步\*\*：.+$/gm);
  assert.equal(marked?.length, 1, '收尾模板断开、缺失或重复');
  const kinds = [...new Set([...text.matchAll(/〔([^〕]+)〕/g)].map(m => m[1]))].sort();
  assert.deepEqual(kinds, ['状态词','等你决定','等你操作','后台进行中','受阻','已结束'].sort());
}
for (const tool of Object.keys(names)) {
  test(tool + ' 真实拼装的提问分类、本人操作和收尾模板与接收端一致', () => {
    const text = assembled(tool);
    checkPair(tool, text);
    assert.throws(() => checkPair(tool, text.replaceAll('给不出推荐', '缺类别')), /提问模板缺原因类别/);
    assert.throws(() => checkPair(tool, text.replace('**下一步**：', '**下一步** ')), /收尾模板/);
    assert.throws(() => assembled(tool, read(names[tool])+'\n<!--personal:role-->'));
  });
}
test('复述标签按端拼装，复述检查只接 Claude，本人验收归本人操作', () => {
  const c = assembled('claude'), x = assembled('codex');
  assert.ok(c.includes('「我的理解」「三问」'));
  assert.ok(x.includes('「常浩的理解」「三问」'));
  const sample = x.match(/^\*\*常浩的理解\*\*：.+\n\*\*三问\*\*：.+$/m)?.[0];
  assert.ok(sample);
  assert.ok(hasRestatement(sample.replace('常浩的理解', '我的理解')));
  assert.equal(basisProblem('回复『验收』。问你的依据：本人操作｜本人验收方可确认'), 'ok');
});
test('已定内容未登记仍要日期和项名，避免给本人发一条注定被打回的提问', () => {
  const proposal = '问你的依据：锁定内容｜未登记，对话里选定';
  assert.notEqual(basisProblem(proposal, {decided:''}), 'ok');
  assert.equal(basisProblem(proposal+' 2026-12-10「样例标题」',{decided:''}), 'ok');
  assert.notEqual(basisProblem(proposal+' 2026-12-10「样例标题」',{decided:'| 2026-12-10 | 样例标题 |'}), 'ok');
  for(const tool of Object.keys(names)) assert.match(assembled(tool), /锁定必写日期和「登记项名字」，没登记再写「未登记」及出处/);
});
