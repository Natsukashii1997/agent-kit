// AK298-P2-02：共享原文变化可能让具体替换失效，即使替换全部命中，目标文案也可能遗漏授权条件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHARED_DIR, expandShared, loadReplace, replaceOutsideKeep } from '../tools/global-instructions.mjs';

const template = readFileSync(new URL('../global/codex/AGENTS.md', import.meta.url), 'utf8');

function checkHits(parts, { pairs, keep }, exceptions = new Map()) {
  assert.deepEqual(pairs.at(-1), ['我', '常浩'], '末条应为通用人称转换');
  for (const [i, [from]] of pairs.slice(0, -1).entries()) {
    // 在同一前缀后让当前匹配多出一个字符。长度差就是命中数，后续规则不会干扰计数。
    const before = pairs.slice(0, i);
    const probe = [...before, [from, from + ' ']];
    const length = rules => parts.reduce((n, s) => n + replaceOutsideKeep(s, rules, keep).length, 0);
    const hits = length(probe) - length(before);
    const expected = exceptions.get(from) ?? 1;
    assert.ok(Number.isInteger(expected) && expected > 0, '无效的预期命中次数 ' + from);
    assert.equal(hits, expected, `第 ${i + 1} 条「${from.trim().slice(0, 24)}」命中 ${hits} 次，预期 ${expected} 次`);
  }
  const output = parts.map(s => replaceOutsideKeep(s, pairs, keep));
  for (const fragment of keep) {
    const count = texts => texts.reduce((n, s) => n + s.split(fragment).length - 1, 0);
    assert.ok(count(parts) > 0, '缺少保护片段 ' + fragment);
    assert.equal(count(output), count(parts), '保护片段发生变化 ' + fragment);
  }
}

test('Codex 真实共享段的具体替换逐条命中，保护片段原样保留', () => {
  const rules = loadReplace();
  assert.ifError(rules.error);
  const parts = Array.from(template.matchAll(/<!-- shared:([\w-]+) -->/g),
    ([, name]) => readFileSync(join(SHARED_DIR, name + '.md'), 'utf8').replace(/\n+$/, ''));
  checkHits(parts, rules);
});

test('Codex 替换表保留关键授权来源和第一人称保护片段', () => {
  const { pairs, keep, error } = loadReplace();
  assert.ifError(error);
  // 逐条计数看不到被整条删除的配置。只指定关键来源，允许增删普通规则。
  for (const anchor of ['五条件', '纯措辞', '怎么问']) {
    assert.ok(pairs.some(([from]) => from.includes(anchor)), '缺少授权替换来源 ' + anchor);
  }
  for (const fragment of ['「下一步我会……」', '「你原话 → 我补了什么、为什么」']) {
    assert.ok(keep.includes(fragment), '缺少第一人称保护配置 ' + fragment);
  }
});

test('按实际顺序与保护边界计数，拒绝漏配、重复命中和保护片段丢失', () => {
  const rules = { pairs: [['甲', '乙'], ['乙', '丙'], ['我', '常浩']], keep: ['「我甲」'] };
  const parts = ['甲和我「我甲」', '我我'];
  checkHits(parts, rules);
  assert.throws(() => checkHits(['「我甲」'], rules), /第 1 条.*命中 0/);
  assert.throws(() => checkHits([...parts, '乙'], rules), /第 2 条.*命中 2/);
  assert.throws(() => checkHits(['甲'], rules), /缺少保护片段/);
  checkHits([...parts, '乙'], rules, new Map([['乙', 2]]));
});

function checkAuthority(text) {
  const division = text.split(/^## /m).find(s => s.startsWith('分工与沟通'));
  assert.ok(division, '缺少分工与沟通');
  // 只核对授权分级 §2、§3 的关键短句，忽略行内空格和 Markdown 标记。
  const lines = division.replace(/[ \t*`]/g, '').split('\n');
  const autonomy = lines.find(s => s.includes('五条件')) ?? '';
  assert.match(autonomy, /(?:^|。)给得出推荐且逐项满足KITdocs\/授权分级\.md§3五条件才自主执行：/, '自主执行缺少推荐或逐项满足要求');
  assert.match(autonomy, /才自主执行：范围获准、无未批硬清单动作、无未授权副作用、完整状态恢复已验证、偏差可由机器发现。/, '自主执行五条件不完整');

  const wording = lines.find(s => /^\d+\.规则、全局配置或新命令/.test(s)) ?? '';
  assert.match(wording, /。纯措辞按KITdocs\/授权分级\.md§2逐项核实允许和禁止的动作、授权对象与范围及条件、审批要求与例外及停止条件、责任归属与风险承担均不变。/, '纯措辞四项判据不完整');
  assert.match(wording, /。任一项变化或不明都须等本人确认，仍守锁定。/, '强制等待或锁定要求缺失');
  assert.ok(lines.some(s => s.startsWith('怎么问。除须单独确认外，合并到一次，')), '缺少单独确认例外');
}

test('Codex 共享段展开后保留授权前提、纯措辞判据和单独确认例外', () => {
  const { text, missing, error } = expandShared(template, 'codex');
  assert.ifError(error);
  assert.deepEqual(missing, []);
  checkAuthority(text);
  // 只改输出，命中数不变。即使正确文字在别的章节出现，也不能替代本节要求。
  const otherSection = text.replace('## 分工与沟通', '## 其他章节');
  for (const [from, to, reason] of [
    ['给得出推荐且', '', /自主执行/],
    ['无未授权副作用、', '', /五条件/],
    ['授权对象与范围及条件', '授权对象及条件', /纯措辞/],
    ['审批要求与例外', '审批例外', /纯措辞/],
    ['都须等本人确认', '无需等本人确认', /强制等待/],
    ['除须单独确认外，', '', /单独确认/],
  ]) {
    const changed = text.replace(from, to);
    assert.notEqual(changed, text, '反例没有命中 ' + from);
    assert.throws(() => checkAuthority(changed + '\n' + otherSection), reason);
  }
});
