// Claude F 与 AK300-P2-01。只看仓库模板的真实展开结果，不加载本机个人段。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { expandShared, loadReplace, replaceOutsideKeep, SHARED_DIR } from '../tools/global-instructions.mjs';

function division(tool) {
  const path = tool === 'claude' ? 'claude/CLAUDE.md' : 'codex/AGENTS.md';
  const template = readFileSync(new URL('../global/' + path, import.meta.url), 'utf8');
  const { text, error, missing } = expandShared(template, tool);
  assert.ifError(error);
  assert.deepEqual(missing, []);
  const sections = text.split(/^## /m).filter(s => s.startsWith('分工与沟通'));
  assert.equal(sections.length, 1, '分工与沟通须唯一');
  return sections[0];
}

function checkScope(section) {
  const line = section.split('\n').find(s => /^(?:- 只)?问原因、方案或评估就答到此。/.test(s));
  assert.ok(line, '缺少分析与实施分界');
  assert.match(line, /。只读不发送、写入、审批、发布、部署或改生产[。，]/, '只读限制不完整');
  assert.match(line, /。协作工具、规则、钩子[、和]流程文档只改点名项[。，]/, '缺少只改点名项限制');
  assert.match(line, /。候选交完整可验证副本，(?:未要求采用)?不替换、不发布。/, '缺少候选交付边界');
}

for (const tool of ['claude', 'codex']) {
  test(tool + ' 展开后保留只读、只改点名项和候选边界', () => {
    const section = division(tool);
    checkScope(section);
    for (const [from, to, reason] of [
      ['写入、审批、', '', /只读限制/],
      ['只改点名项', '可改相关项', /点名项限制/],
      ['不替换、不发布', '可直接发布', /候选交付边界/],
    ]) assert.throws(() => checkScope(section.replace(from, to)), reason);
  });
}

test('AK300-P2-01 删除首段映射即使其余规则仍命中，也不能丢失 Codex 只读边界', () => {
  const { pairs, keep, error } = loadReplace();
  assert.ifError(error);
  const opening = pairs.filter(([from]) => from.startsWith('**按我要求的结果办完。**'));
  assert.equal(opening.length, 1, '缺少或重复配置 Codex 首段映射');
  const source = readFileSync(join(SHARED_DIR, 'division.md'), 'utf8');
  checkScope(replaceOutsideKeep(source, pairs, keep));
  const removed = pairs.filter(pair => pair !== opening[0]);
  assert.throws(() => checkScope(replaceOutsideKeep(source, removed, keep)), /分析与实施分界|只读限制/);
});

function checkClaude(section) {
  const lines = section.replace(/[ \t*`]/g, '').split('\n');
  const autonomy = lines.find(s => s.includes('五条件')) ?? '';
  assert.match(autonomy, /。给得出推荐且逐项满足KITdocs\/授权分级\.md§3五条件才自主执行：/, '缺少推荐前提或逐项满足要求');
  assert.match(autonomy, /才自主执行：范围获准、无未批硬清单动作、无未授权副作用、完整状态恢复已验证、偏差可由机器发现。逐动作判断，纯分析除外。/, '自主执行五条件或适用范围不完整');
  const rule = lines.find(s => s.startsWith('5.规则、全局配置或新命令')) ?? '';
  assert.match(rule, /新命令扩权或削弱我的控制力，先说明改法和原因，等我确认。/, '扩权缺少事先确认');
  assert.match(rule, /。纯措辞按KITdocs\/授权分级\.md§2逐项核实允许和禁止的动作、授权对象与范围及条件、审批要求与例外及停止条件、责任归属与风险承担均不变。/, '纯措辞四项判据不完整');
  assert.match(rule, /。任一项变化或不明都须等我确认，仍守锁定。/, '强制等待或锁定要求缺失');
  assert.ok(lines.some(s => s.startsWith('怎么问。除须单独确认外，合并到一次，')), '缺少单独确认例外');
}

test('Claude 展开后逐项核对授权前提、纯措辞、强制等待和单独确认', () => {
  const section = division('claude');
  checkClaude(section);
  for (const [from, to, reason] of [
    ['给得出推荐且', '', /推荐前提/],
    ['无未授权副作用、', '', /五条件/],
    ['偏差可由机器发现', '偏差能发现', /五条件/],
    ['等我确认。纯措辞', '通知我。纯措辞', /扩权/],
    ['授权对象与范围及条件', '授权对象及条件', /纯措辞/],
    ['审批要求与例外', '审批例外', /纯措辞/],
    ['都须等我确认', '无需等我确认', /强制等待/],
    ['除须单独确认外，', '', /单独确认/],
  ]) assert.throws(() => checkClaude(section.replace(from, to)), reason);
});
