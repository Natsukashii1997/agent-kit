// 经验卡（LESSONS.md）和它指向的检查对得上；机器判不了的卡，盲测证明有用才许留正文（agent-kit#342）
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RULES } from '../git-hooks/check-rules.mjs';
import { LINE_RULES } from '../git-hooks/line-rules.mjs';
import { LESSONS_FILE, parseLessons, run } from '../hooks/lessons-remind.mjs';
import { CARDS } from '../hooks/lib/card-triggers.mjs';
import { PITFALLS } from '../hooks/lib/pitfalls.mjs';
import { earns } from '../tools/card-eval.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const source = fs.readFileSync(LESSONS_FILE, 'utf8');
const cards = parseLessons(source);
const byId = new Map(cards.map(c => [c.id, c]));
const written = cards.filter(c => c.fix); // 有正文的
// 每张有正文的卡：{ scenario, trap, rubric, none: [三次得分], card: [三次得分], example: 写进项目代码就该提醒的内容 }，由 tools/card-eval.mjs 写
const SCORES = JSON.parse(read('tests/fixtures/lesson-cards.json'));

test('编号不重复，按行定位得到；没有正文的条目写明了归谁管，并入的指向已有条目', () => {
  assert.deepEqual([...source.matchAll(/^## (G-\d+)\s+/gm)].map(m => m[1]), cards.map(c => c.id));
  assert.equal(byId.size, cards.length);
  for (const c of cards) {
    assert.ok(source.split('\n')[c.line - 1].startsWith(`## ${c.id} `), c.id);
    if (!c.fix) assert.ok(c.guards.length || ['关闭', '并入'].includes(c.status), `${c.id} 没有正文，括号里要写「改由检查守：…」「删」或「并入 G-xx」`);
    if (c.status === '并入') assert.notEqual(byId.get(c.mergedInto)?.status ?? '并入', '并入', c.id);
  }
});

// 「执行前」「推送前」后面写检查的名字，别处写文件路径
const KINDS = {
  执行前: [...PITFALLS.map(p => p.kind), ...[...read('hooks/bash-precheck.mjs').matchAll(/\bkind: '([\w-]+)'/g)].map(m => m[1])],
  推送前: Object.keys(RULES),
};
// 别的仓库里的检查：那边的代码要写着本条编号，或者本条写明守不到什么。不在这台电脑上的（CI）核对不了，跳过
const ELSEWHERE = /^(?:digital-twin|my-skills)\//;
const WORK = path.resolve(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).trim(), '../..');
const cites = (g, id) => !fs.existsSync(path.join(WORK, g.split('/')[0], '.git')) || spawnSync('grep', ['-rqw', id, path.join(WORK, g)]).status === 0;

test('写着归检查守的，那几项检查真的在', () => {
  for (const c of cards) for (const g of c.guards) {
    const [where, kinds = ''] = g.split(' ');
    if (!KINDS[where]) {
      if (ELSEWHERE.test(g)) assert.ok(c.gap || cites(g, c.id), `${c.id}：${g} 里没提到本条，守没守住说不准；只守一部分的写「守不到：…」`);
      else assert.ok(fs.existsSync(path.join(ROOT, g)), `${c.id}：没有 ${g}`);
      continue;
    }
    for (const k of kinds.split('、')) assert.ok(KINDS[where].includes(k), `${c.id}：${where}没有「${k}」这项检查`);
  }
});

test('反过来：每条检查都登记在自己的编号下；代码、规则里提到的编号都查得到', () => {
  for (const [where, list] of [['执行前', PITFALLS], ['推送前', LINE_RULES]])
    for (const { id, kind } of list) assert.ok(byId.get(id)?.guards.some(g => g.startsWith(`${where} `) && g.slice(4).split('、').includes(kind)), `${where} ${kind} 没登记在 ${id} 下`);
  const cited = execFileSync('git', ['grep', '-hoE', 'G-[0-9]{2}', '--', 'hooks', 'git-hooks', 'tools', 'global', 'docs/*.md', '*.md'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual([...new Set(cited)].filter(id => !byId.has(id)), []);
});

test('有正文的卡都有盲测成绩：有卡的中位数比没卡高 2 分以上', () => {
  assert.deepEqual(Object.keys(SCORES).sort(), written.map(c => c.id).sort(), '加卡先跑 tools/card-eval.mjs，成绩写进 tests/fixtures/lesson-cards.json；删卡连成绩一起删');
  for (const [id, s] of Object.entries(SCORES)) {
    assert.ok(s.none.length >= 3 && s.card.length >= 3 && s.scenario && s.trap && s.rubric.length, id);
    assert.ok(earns(s), `${id}：没看过 ${s.none.join('、')}，看过 ${s.card.join('、')}，中位数高不到 2 分，删掉`);
  }
});

test('有正文的卡：写下样例那种代码就送出本卡的做法，用命令写也送；改文档不提醒；只提醒，不放行也不拒绝', () => {
  assert.deepEqual(Object.keys(CARDS).sort(), written.map(c => c.id).sort(), '什么时候送写在 hooks/lib/card-triggers.mjs，和有正文的卡一一对应');
  const env = process.env.AGENT_KIT_NO_LOG;
  process.env.AGENT_KIT_NO_LOG = '1';
  try {
    for (const c of written) {
      const { example } = SCORES[c.id];
      const byTool = name => run({ tool_name: 'Write', cwd: ROOT, tool_input: { file_path: path.join(ROOT, name), content: example } }, () => source);
      const byShell = name => run({ tool_name: 'Bash', cwd: ROOT, tool_input: { command: `cat > ${name} <<'EOF'\n${example}\nEOF` } }, () => source);
      for (const write of [byTool, byShell]) {
        assert.equal(write('a.md'), '', c.id);
        const ctx = JSON.parse(write('a.js') || '{}').hookSpecificOutput;
        assert.equal(ctx?.permissionDecision, undefined);
        assert.ok(ctx?.additionalContext.includes(`- ${c.id} ${c.title}：${c.fix}`), `${c.id} 没送出本卡做法`);
      }
      assert.match(c.fix, /^[^。]{10,200}。$/u, `${c.id} 只写一句话，200 字以内：提醒送出去的就是这一句，多写的没人看`);
    }
  } finally {
    if (env === undefined) delete process.env.AGENT_KIT_NO_LOG;
    else process.env.AGENT_KIT_NO_LOG = env;
  }
});
