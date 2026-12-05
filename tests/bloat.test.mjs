import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanupItems, formatBaseline, formatCleanup, measure, textOnlyRules } from '../tools/bloat.mjs';
import { build, buildJson } from '../tools/weekly-review.mjs';

// 防臃肿的盘点和每周清理清单（#209）。全部在临时目录里搭：一个 home、一个项目目录、一个状态目录、一份假的 agent-kit。
const DAY = 864e5;
const NOW = Date.now() + 40 * DAY; // 往后拨 40 天：刚建的技能目录就不算「新建的」
const ago = days => new Date(NOW - days * DAY).toISOString();

function fixture(t) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'bloat-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
    fs.writeFileSync(path.join(top, file), text);
  };
  const at = name => path.join(top, name);
  const opts = { now: NOW, home: at('home'), env: {}, dir: at('state'), workRoot: at('work'), kit: at('kit'), git: () => ({ code: 0, stdout: '' }), limit: { bytes: 32_000, calibrated: new Date(NOW).toISOString().slice(0, 10), everyDays: 90 } };
  return { write, at, opts };
}

test('对照表里「只靠文字」的行：只认表头带「由谁强制」的表，别的表和代码不算', () => {
  const text = '| 规则 | 由谁强制 |\n|---|---|\n| 不写凭据 | 只靠文字 |\n| 跑全量测试 | CI `ci.yml` |\n| 先出提案 | 只靠文字（判断题） |\n\n| 文件 | 说明 |\n|---|---|\n| a | 只靠文字 |\n';
  assert.deepEqual(textOnlyRules(text), ['不写凭据', '先出提案']);
  assert.deepEqual(textOnlyRules(''), []);
});

test('清单：超预算的规则文件、过大的 CURRENT、调高的预算、只靠文字的规则；没超的不列', t => {
  const { write, opts } = fixture(t);
  // 真实样本的形状：digital-twin AGENTS.md 150,406 字节（上限 20,000）、CURRENT.md 562,827 字节
  write('work/big/AGENTS.md', `| 规则 | 由谁强制 |\n|---|---|\n| 不写凭据 | 只靠文字 |\n${'x'.repeat(150_406)}`);
  write('work/big/CURRENT.md', 'x'.repeat(562_827));
  write('work/big/docs/LESSONS.md', 'x'.repeat(50_000));
  write('work/small/AGENTS.md', 'x'.repeat(20_000));
  write('work/raised/AGENTS.md', 'x'.repeat(25_000));
  // 默认没有上限的文件（LESSONS.md）自己定的数也一直列着：过了改的那一周也看得见
  write('work/raised/scripts/hooks.json', JSON.stringify({ checkRules: { budgets: { 'AGENTS.md': 30_000, 'LESSONS.md': 100_000 } } }));
  write('work/.hidden/AGENTS.md', 'x'.repeat(99_999));
  // 自己把检查关掉的仓库；ruleFiles 里的规则文件也要量到（#213 审查 AK209-P2-02、P2-06）
  write('work/offrepo/AGENTS.md', 'x');
  write('work/offrepo/scripts/hooks.json', JSON.stringify({ checkRules: { off: ['admission', 'time'] } }));
  write('work/kit/AGENTS.md', 'x'.repeat(10));
  write('work/kit/global/shared/a.md', 'x'.repeat(24_000));
  write('work/kit/docs/guide.md', 'x'.repeat(90_000));
  write('work/kit/scripts/hooks.json', JSON.stringify({ checkRules: { ruleFiles: ['global/**/*.md'] } }));
  // 没有 AGENTS.md、只在 ruleFiles 里登记了规则文件的项目：也要量到，不能整个丢掉
  write('work/onlyrules/rules/a.md', 'x'.repeat(7_000));
  write('work/onlyrules/scripts/hooks.json', JSON.stringify({ checkRules: { ruleFiles: ['rules/*.md'] } }));
  const git = (dir, args) => ({ code: 0, stdout: args[0] !== 'ls-files' ? '' : dir.endsWith('kit') ? 'AGENTS.md\0global/shared/a.md\0docs/guide.md\0' : dir.endsWith('onlyrules') ? 'rules/a.md\0' : 'AGENTS.md\0' });
  const data = measure({ ...opts, git });
  const items = cleanupItems(data);
  assert.deepEqual(items.map(i => `${i.kind}｜${i.target}`), [
    '规则文件超预算｜big AGENTS.md',
    '文件过大｜big CURRENT.md',
    '只靠文字的规则｜big',
    '预算被调高｜raised AGENTS.md',
    '仓库自己定的预算｜raised LESSONS.md',
    '防臃肿检查被关掉｜offrepo',
  ]);
  assert.deepEqual(data.projects.find(p => p.project === 'kit').rules, [{ name: 'global/shared/a.md', bytes: 24_000 }, { name: 'AGENTS.md', bytes: 10 }]);
  assert.deepEqual(data.projects.find(p => p.project === 'onlyrules').rules, [{ name: 'rules/a.md', bytes: 7_000 }]);
  assert.match(formatBaseline(data).join('\n'), /准入管的规则文件（全部） \| 7 份，共 [\d,]+ 字节；前三：big AGENTS\.md [\d,]+、raised AGENTS\.md 25,000、kit global\/shared\/a\.md 24,000/);
  assert.match(items[0].why, /150,\d{3} 字节，上限 20,000/);
  assert.ok(items.every(i => i.undo), '每一项都要写得出怎么撤回');
});

test('清单：没人用的技能、没响过的坑要等记录满 30 天才列；已关闭的坑、机器已强制的文字规则随时列', t => {
  const { write, opts } = fixture(t);
  for (const name of ['used', 'idle', 'plugin-used']) write(`work/my-skills/skills/${name}/SKILL.md`, 'x');
  const lessons = [
    '## G-01 还在响（2026-10-24 提升）', '- 升级：〔提醒〕未升级。', '- 触发：`/tmp/`', '',
    '## G-02 没响过', '- 升级：〔提醒〕未升级。', '- 触发：`slice`', '',
    '## G-03 已由机器强制', '- 升级：〔机检〕已升级（2026-11-07）：check-rules 的 time 规则。', '- 触发：`replace`', '',
    '## G-04 坑没了', '- 升级：〔结构〕关闭（2026-11-20，接口已删）：见提交。', '- 触发：无', '',
  ].join('\n');
  write('kit/LESSONS.md', lessons);
  write('home/.claude/CLAUDE.md', '全局坑 G-03 每次都要守。\n');
  const usage = days => [
    { time: ago(days), skill: 'used' },
    { time: ago(3), skill: 'used' },
    { time: ago(2), skill: 'mine:plugin-used' },
  ].map(r => JSON.stringify(r)).join('\n');
  const hits = days => [{ time: ago(days), ids: ['G-01'], reminded: ['G-01'] }, { time: ago(1), ids: ['G-01', 'G-02', 'G-03'], reminded: ['G-01', 'G-03'] }].map(r => JSON.stringify(r)).join('\n');
  const kinds = () => cleanupItems(measure(opts)).map(i => `${i.kind}｜${i.target}`);
  // 记录只有 20 天：不下「没人用」「没响过」的结论，清单里写明在等
  write('state/skill-usage.jsonl', usage(20));
  write('state/lessons-hits.jsonl', hits(20));
  assert.deepEqual(kinds(), ['全局坑已关闭｜G-04 坑没了', '机器已强制的坑全局规则里还提到｜G-03 已由机器强制']);
  assert.match(formatCleanup(measure(opts)).join('\n'), /技能调用记录只有 20 天.*满 30 天才列.*全局坑提醒记录只有 20 天/);
  // 记录满 35 天：列出来
  write('state/skill-usage.jsonl', usage(35));
  write('state/lessons-hits.jsonl', hits(35));
  assert.deepEqual(kinds(), ['全局坑已关闭｜G-04 坑没了', '机器已强制的坑全局规则里还提到｜G-03 已由机器强制', '全局坑触发词没响过｜G-02 没响过', '技能 Claude 没调用过（Codex 用没用不知道）｜idle']);
  assert.doesNotMatch(formatCleanup(measure(opts)).join('\n'), /还不能下结论/);
  // 记录够长，但最近 7 天一条都没有（钩子可能坏了）：不下结论
  write('state/skill-usage.jsonl', [{ time: ago(35), skill: 'used' }, { time: ago(9), skill: 'used' }].map(r => JSON.stringify(r)).join('\n'));
  assert.ok(!kinds().some(k => k.startsWith('技能')));
  // 坑的提醒记录同理：最近 7 天没在记，不说「没响过」
  write('state/lessons-hits.jsonl', [{ time: ago(35), ids: ['G-01'], reminded: ['G-01'] }, { time: ago(9), ids: ['G-01'], reminded: ['G-01'] }].map(r => JSON.stringify(r)).join('\n'));
  assert.ok(!kinds().some(k => k.startsWith('全局坑触发词没响过')));
  assert.match(formatCleanup(measure(opts)).join('\n'), /全局坑提醒记录只有 0 天（或最近 7 天没在记）/);
});

test('清单：记忆索引超预算、记忆 90 天没动；本周申报「只靠文字」的新规则', t => {
  const { write, at, opts } = fixture(t);
  write('home/.claude/projects/p1/memory/MEMORY.md', Array.from({ length: 101 }, (_, i) => `- [m${i}](m${i}.md)`).join('\n'));
  write('home/.claude/projects/p1/memory/old.md', 'x');
  write('home/.claude/projects/p1/memory/fresh.md', 'x');
  write('home/.claude/projects/p2/memory/MEMORY.md', '- [a](a.md)\n');
  const old = new Date(NOW - 91 * DAY);
  fs.utimesSync(at('home/.claude/projects/p1/memory/old.md'), old, old);
  const recent = new Date(NOW - 89 * DAY);
  fs.utimesSync(at('home/.claude/projects/p1/memory/fresh.md'), recent, recent);
  write('work/repo/.git/HEAD', 'ref: refs/heads/main\n');
  write('work/repo/AGENTS.md', 'x');
  const calls = [];
  const git = function (dir, args) {
    // 去重用的补丁指纹：c 开头的提交号改的内容和别的不一样
    if (args[0] === 'diff') return { code: 0, stdout: args.at(-1).startsWith('c') ? '+丙\n' : '+甲\n' };
    if (args[0] === 'patch-id') return { code: 0, stdout: `${Buffer.from(arguments[2]).toString('hex')} 0000\n` };
    if (args[0] !== 'log') return { code: 0, stdout: 'AGENTS.md\0' };
    // 这一周动过检查设置的提交另查一次，只看 scripts/hooks.json
    if (args.at(-1) === 'scripts/hooks.json') return { code: 0, stdout: 'abc1234 把 AGENTS.md 上限调到 99999\n' };
    calls.push([path.basename(dir), args.find(a => a.startsWith('--since=')), args.includes('--no-merges')]);
    // 同一个提交变基后在两条分支上各出现一次（提交号不同，作者、作者时间、改动都相同）：只算一次；两个不同的提交碰巧同标题同理由：
    // 作者时间不同的各算一次，同一秒但改的内容不一样的也各算一次；没写清原因的不算收进来的
    const one = (at, sha = 'a1') => `\x1e加一条规则\x1f${at}\x1fa@x\x1f${sha}\x1f加一条规则\n\n正文\n强制：只靠文字，行为变没变要读懂需求才能判\n`;
    return { code: 0, stdout: `${one(100)}${one(100, 'a2')}${one(200)}${one(200, 'c1')}\x1e加检查\x1f300\x1fa@x\x1fa3\x1f加检查\n\n强制：tests/a.test.mjs\n\x1e凑数\x1f400\x1fa@x\x1fa4\x1f凑数\n\n强制：只靠文字\n\x1eMerge side\x1f500\x1fa@x\x1fa5\x1fMerge side\n\n强制：只靠文字，合并提交里申报的也要列出来给人看\n` };
  };
  const data = measure({ ...opts, git });
  assert.deepEqual(cleanupItems(data).map(i => `${i.kind}｜${i.target}｜${i.why}`), [
    '记忆索引超预算｜p1 MEMORY.md｜101 行、1,597 字节，上限 100 行、10,000 字节',
    '记忆很久没改（待核对）｜p1 old.md｜91 天没改过；没改不等于没用，只是提醒核对',
    '本周新收的文字规则｜repo「加一条规则」｜只靠文字，行为变没变要读懂需求才能判',
    '本周新收的文字规则｜repo「加一条规则」｜只靠文字，行为变没变要读懂需求才能判',
    '本周新收的文字规则｜repo「加一条规则」｜只靠文字，行为变没变要读懂需求才能判',
    '本周新收的文字规则｜repo「Merge side」｜只靠文字，合并提交里申报的也要列出来给人看',
    '本周改过检查设置｜repo「abc1234 把 AGENTS.md 上限调到 99999」｜scripts/hooks.json 这周有提交：上限、规则文件名单、开关都在这个文件里',
  ]);
  assert.deepEqual(calls, [['repo', `--since=${ago(7)}`, false]], '合并提交也要查，不带 --no-merges');
  assert.match(formatBaseline(data).join('\n'), /\| 记忆 \| 2 个项目目录、2 条；最大的索引 101 行/);
});

test('本周新收的文字规则在真仓库里去重：同一个补丁出现在几条分支上只算一次，同秒同标题同理由同行数但内容不同（只差缩进也算）的各算一次，空提交不并，合并提交照算（#213 审查 AK209-P3-02）', t => {
  const { write, at, opts } = fixture(t);
  const dir = at('work/real');
  fs.mkdirSync(dir, { recursive: true });
  const when = new Date(Date.now() - DAY).toISOString();
  const env = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x', GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
  const declared = '加一条规则\n\n强制：只靠文字，行为变没变要读懂需求才能判\n';
  const commit = (text, message) => {
    write('work/real/AGENTS.md', text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'main');
  commit('base\n', 'base');
  // 两个不同的提交：同作者、同一秒、同标题、同理由，都是 AGENTS.md 加 1 行删 1 行，只有内容不同
  commit('alpha\n', declared);
  commit('bravo\n', declared);
  // 第二个提交换个提交时间重做一遍放到另一条分支上：提交号不同、补丁相同（变基、拣选后的样子）
  git('switch', '-q', '-c', 'copy');
  execFileSync('git', ['-C', dir, 'commit', '-q', '--amend', '--no-edit'], { env: { ...env, GIT_COMMITTER_DATE: new Date(Date.now() - DAY / 2).toISOString() } });
  assert.notEqual(git('rev-parse', 'copy').trim(), git('rev-parse', 'main').trim());
  // 合并提交里写的申报
  git('switch', '-q', '-c', 'side', 'main');
  write('work/real/other.md', 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'side');
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge side\n\n强制：只靠文字，合并带进来的也是判断题读不懂\n', 'side');
  // 两条分支从同一处各加一行，只差缩进（Markdown 里是不同的列表层级）：补丁指纹要看空白，各算一次
  for (const [branch, line] of [['flat', '- item\n'], ['nested', '  - item\n']]) {
    git('switch', '-q', '-c', branch, 'main');
    commit(`bravo\n${line}`, '加一条列表\n\n强制：只靠文字，列表层级对不对要读懂内容才能判\n');
  }
  // 两个空提交：没有补丁、算不出指纹，退回提交号，不能因为指纹都是空的被并成一条
  git('switch', '-q', 'main');
  for (const n of [1, 2]) execFileSync('git', ['-C', dir, 'commit', '-q', '--allow-empty', '-m', '空提交\n\n强制：只靠文字，这一条只是占位说明没有改动\n'], { env: { ...env, GIT_COMMITTER_DATE: new Date(Date.now() - DAY / n / 4).toISOString() } });
  const { admissions } = measure({ ...opts, now: Date.now(), git: undefined });
  assert.deepEqual(admissions.map(a => a.subject).sort(), ['Merge side', '加一条列表', '加一条列表', '加一条规则', '加一条规则', '空提交', '空提交']);
});

test('什么都没有时：清单写「没有建议」，不报错', t => {
  const { opts } = fixture(t);
  const data = measure(opts);
  assert.deepEqual(cleanupItems(data), []);
  assert.match(formatCleanup(data).join('\n'), /这一周没有建议删除或合并的/);
});

test('每周汇总带「建议删除或合并」一节；--json 多一个 cleanup 字段，schema 仍是 1（消费方按 1 认）', t => {
  const { write, at, opts } = fixture(t);
  write('work/big/AGENTS.md', 'x'.repeat(20_001));
  const { text } = build({ now: NOW, dir: at('state'), workRoot: at('work'), home: at('home') });
  assert.match(text, /## 7\. 建议删除或合并\n\n只是建议，不自动删/);
  assert.match(text, /### 规则文件超预算（1）\n\n- big AGENTS\.md：20,001 字节，上限 20,000，超 1\n/);
  const j = buildJson({ now: NOW, workRoot: at('work'), lessonsText: '', home: at('home'), dir: at('state') });
  assert.equal(j.schema, 1);
  assert.deepEqual(j.cleanup.map(i => [i.kind, i.target]), [['规则文件超预算', 'big AGENTS.md']]);
  assert.ok(opts);
});

test('全局规则篇幅上限：已装的超了列出来，上限过了校准周期也列出来；都没到不列', t => {
  const { write, opts } = fixture(t);
  write('home/.claude/CLAUDE.md', 'x'.repeat(32_000));
  write('home/.codex/AGENTS.md', 'x'.repeat(32_001));
  const day = d => new Date(NOW - d * DAY).toISOString().slice(0, 10);
  const items = limit => cleanupItems(measure({ ...opts, limit })).map(i => `${i.kind}｜${i.target}｜${i.why}`);
  assert.deepEqual(items({ bytes: 32_000, calibrated: day(90), everyDays: 90 }), ['全局规则超上限｜Codex 全局规则（已装）｜32,001 字节，上限 32,000，超 1']);
  assert.match(cleanupItems(measure(opts))[0].undo, /global\//, '仓库版量不出来时按仓库规则处理');
  // 仓库版没超、已装的却不是当前这一版（旧版没重装）：不归因，先核对安装状态
  write('kit/global/codex/AGENTS.md', 'y'.repeat(100));
  const [stale] = cleanupItems(measure(opts));
  assert.equal(stale.why, '32,001 字节，上限 32,000，超 1；其中仓库拼装版 100');
  assert.match(stale.undo, /已装的不等于「仓库版 \+ 本机个人段」.*doctor/);
  assert.doesNotMatch(stale.undo, /精简个人段|删掉或合并 global/);
  // 仓库版没超、已装的正好是「仓库版 + 个人段」：是本机个人段的事，指引改个人段，不叫人改 global/
  write('kit/global/codex/AGENTS.md', `${'y'.repeat(100)}\n<!-- personal:role -->\n`);
  write('state/personal/codex.md', `<!-- personal:role -->\n${'z'.repeat(32_000)}\n<!-- /personal:role -->\n`);
  write('home/.codex/AGENTS.md', `${'y'.repeat(100)}\n${'z'.repeat(32_000)}\n`);
  const [item] = cleanupItems(measure(opts));
  assert.match(item.why, /^32,102 字节，上限 32,000，超 102；其中仓库拼装版 124$/);
  assert.match(item.undo, /本机个人段（状态目录 personal\/codex\.md）/);
  assert.doesNotMatch(item.undo, /global\//);
  // 仓库版自己就超了：指引改 global/
  write('kit/global/codex/AGENTS.md', 'y'.repeat(32_001));
  assert.match(cleanupItems(measure(opts))[0].undo, /^删掉或合并 global\//);
  assert.deepEqual(items({ bytes: 40_000, calibrated: day(91), everyDays: 90 }), [`全局规则上限该校准了｜tools/global-instructions.mjs 的 GLOBAL_RULES_LIMIT｜上次校准 ${day(91)}，已过 91 天（每 90 天一次）`]);
  assert.match(formatBaseline(measure(opts)).join('\n'), /\| Codex 全局规则（已装） \| 32,102 字节 \| 32,000 \|/);
});
