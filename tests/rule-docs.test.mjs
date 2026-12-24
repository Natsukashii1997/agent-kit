// 给 AI 看的文档不许悄悄长回来（agent-kit#326）。
// 来由：2026-12-24 盘点，《工程流程》近 30 天被 417 个会话打开，读完整的 17 个；《审查契约》147 个里 29 个。
// 有一次审了 10 轮，会话只读了契约前 40 行，管收口的条文在第 71 行以后。文档短到一次读得完，才谈得上照做。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const budgets = JSON.parse(fs.readFileSync(path.join(KIT, 'scripts/hooks.json'), 'utf8')).checkRules.budgets;
const docs = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '*.md'], { cwd: KIT, encoding: 'utf8' }).split('\0').filter(f => f && fs.existsSync(path.join(KIT, f)));
// 不是规则的：登记表、当前状态、经验卡的证据归档、PR 模板。全局规则的上限在 tools/global-instructions.mjs
const EXEMPT = /^(?:docs\/DECIDED\.md|CURRENT\.md|docs\/history\/LESSONS-证据\.md|\.github\/pull_request_template\.md|global\/.+)$/;
// 执行中途要查的几份：一次读得完
const ONE_READ = ['工程流程.md', '协同/审查契约.md', '协同/routing.md', '协同/agent-profile.md', 'docs/机器执行层.md', 'docs/子agent须知.md', 'AGENTS.md', 'README.md'];

test('每份给 AI 看的文档都登记了篇幅上限，而且没超；登记了的文件都在', () => {
  assert.deepEqual(docs.filter(f => !EXEMPT.test(f) && !(f in budgets)), [], '新文档先想清楚能不能写成检查；确实要写，在 scripts/hooks.json 的 checkRules.budgets 登记上限');
  for (const [f, max] of Object.entries(budgets)) {
    assert.ok(docs.includes(f), `登记了上限的 ${f} 不在了，把那一行删掉`);
    const size = fs.statSync(path.join(KIT, f)).size;
    assert.ok(size <= max, `${f} 有 ${size} 字节，超过上限 ${max}：先删掉复述代码、讲历史、已经有检查管的`);
  }
});

test('执行中途要查的规则文档一次读得完：不超过 8,200 字节、70 行', () => {
  for (const f of ONE_READ) {
    const text = fs.readFileSync(path.join(KIT, f), 'utf8');
    assert.ok(Buffer.byteLength(text) <= 8200 && text.split('\n').length <= 70, `${f}：${Buffer.byteLength(text)} 字节、${text.split('\n').length} 行`);
  }
});

test('审查闸写进简报的话和《审查契约》说的是同一套：出口四种、级别含义、复核不重新全面扫描', async () => {
  const { scopeText } = await import('../hooks/review-gate.mjs');
  const contract = fs.readFileSync(path.join(KIT, '协同/审查契约.md'), 'utf8');
  const [first, next] = ['基线', '复核'].map(mode => scopeText({ chain: 'rg-00000000', n: mode === '基线' ? 1 : 2, mode, open: ['P1-01'] }));
  for (const exit of ['通过', '返修', '证据不足暂停', '决策升级']) for (const text of [contract, first, next]) assert.ok(text.includes(exit), exit);
  for (const text of [contract, next]) assert.match(text, /不重新全面扫描/);
  for (const text of [contract, first]) assert.match(text, /失败路径[^。]*违反的约束/);
});

test('精简时丢过、又补回来的几条授权和内容边界，再精简不许丢', () => {
  for (const [file, want] of [
    ['工程流程.md', /推本地 main[^\n]*本轮获准[^\n]*检查通过/],
    ['工程流程.md', /CI 全部通过[^\n]*不加 `--admin`/],
    ['工程流程.md', /要装先问；开托管或代批的开关、重签合并策略同理/],
    ['工程流程.md', /写明记录在哪[^\n]*没写的不合并/],
    ['工程流程.md', /被推翻的先查原因，不自动改授权/],
    ['协同/审查契约.md', /每次送出前仍核对外发权限/],
    ['工程流程.md', /公开仓库只写普通内容[^\n]*内部内容只进私有仓库/],
    ['AGENTS.md', /只获准看或交副本时[^\n]*不登记、不提交、不推送、不装机/],
  ]) assert.match(fs.readFileSync(path.join(KIT, file), 'utf8'), want, file);
});
