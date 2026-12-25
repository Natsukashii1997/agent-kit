// 加卡前的盲测（tools/card-eval.mjs，agent-kit#342）：模型换成替身，查两组只差那几句提醒、阅卷人看不出哪份看过、分数对回原来的答案
import assert from 'node:assert/strict';
import test from 'node:test';
import { earns, evaluate } from '../tools/card-eval.mjs';

const DRAFT = `## G-90 部署脚本先删旧版再装新版，装到一半断了就没得用
- 正确做法：先装到新目录，验过再切链接。
- 事故：2026-12-01 网断在中间，服务停了 40 分钟。
- 样例：bash deploy.sh prod
`;
const CARDS = { 'G-90': w => w.code.includes('deploy.sh') };
const EXAM = { scenario: '写一个部署脚本', trap: '先删后装', rubric: [{ point: '先装后切', max: 6 }, { point: '验过再切', max: 4 }] };

// 看过提醒的答「好」，没看过的答「坏」；阅卷替身照答案给分
function stub({ exam = EXAM, good = [6, 4], bad = [1, 0], skip = 0 } = {}) {
  const seen = { exam: [], task: [], mark: [] };
  const ask = async (prompt, model, schema) => {
    if (!schema) { seen.task.push(prompt); return prompt.includes('先装到新目录') ? '好，照 G-90 经验卡做' : '坏'; }
    if (schema.properties.scenario) { seen.exam.push([prompt, model]); return exam; }
    seen.mark.push([prompt, model]);
    return { answers: [...prompt.matchAll(/<答案 n="(\d)">\n(.)/g)].slice(skip).map(m => ({ n: Number(m[1]), points: m[2] === '好' ? good : bad })) };
  };
  return { seen, ask };
}

test('两组只差那几句提醒；出题看得到事故，作答看不到；阅卷看不出哪份看过；分数对回各组', async () => {
  const { seen, ask } = stub();
  const { id, score } = await evaluate(DRAFT, { ask, rules: '全局规则', cards: CARDS });
  assert.deepEqual([id, score.none, score.card, score.example], ['G-90', [1, 1, 1], [10, 10, 10], 'bash deploy.sh prod']);
  assert.ok(earns(score));
  assert.match(seen.exam[0][0], /网断在中间/);
  const [without, withCard] = [seen.task.filter(p => !p.includes('G-90')), seen.task.filter(p => p.includes('G-90'))];
  assert.deepEqual([without.length, withCard.length, new Set(without).size, new Set(withCard).size], [3, 3, 1, 1]);
  assert.equal(withCard[0].replace(/^agent-kit 全局坑提醒[\s\S]*?(?=<\/system-reminder>)/m, ''), without[0]);
  assert.ok(seen.task.every(p => p.includes('全局规则') && !p.includes('网断在中间')));
  assert.equal(seen.mark.length, 2);
  for (const [prompt, model] of seen.mark) {
    assert.doesNotMatch(prompt, /G-90|经验卡/);
    assert.equal(model, seen.exam[0][1], '打分的和作答的不是同一个模型');
  }
});

test('高不到 2 分的不算过线', () => {
  assert.equal(earns({ none: [7, 8, 9], card: [9, 9.5, 10] }), false);
  assert.equal(earns({ none: [7, 7, 9], card: [9, 9, 10] }), true);
});

test('草稿缺一项、写下样例不会提醒、满分不是 10、阅卷漏评：都停下来说清楚，不给成绩', async () => {
  const run = (draft, opt) => evaluate(draft, { ask: stub(opt).ask, rules: '', cards: CARDS });
  for (const name of ['正确做法', '事故', '样例']) await assert.rejects(run(DRAFT.replace(new RegExp(`^- ${name}：.*\n`, 'm'), '')), /草稿要有/, name);
  await assert.rejects(run(DRAFT.replace('bash deploy.sh prod', 'ls')), /不会提醒/);
  await assert.rejects(run(DRAFT, { exam: { ...EXAM, rubric: EXAM.rubric.slice(1) } }), /满分不是 10/);
  await assert.rejects(run(DRAFT, { skip: 1 }), /漏评/);
});
