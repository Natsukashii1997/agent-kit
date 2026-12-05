import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { slim, run, machineView, upgradeCard, briefCard, clauses, EVIDENCE_MARK, UPGRADE_MAX, ARCHIVE, GAP } from '../tools/lessons-slim.mjs';
import { parseLessons } from '../hooks/lessons-remind.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = `# 头

## G-98 例子坑（2026-11-01 提升）

- 现象：
  - 第一件事坏了。后面还有细节。
  - 第二件事也坏了。
- 根因：只想了正常路径；失败路径没人列。
- 正确做法：先列失败路径。
  - 来源：这是正确做法里的子项，不是并入条目，不能动（2026-11-01）。
- 来源：demo L-01（提交 \`abc1234\`；证据在某目录）。
- 出现过的项目：demo（备份在 ~/Library/Application Support/demo/evidence/2026-11-01/x.txt）。
- 升级：〔提醒〕未升级（2026-11-19，积压清单组 3，常浩批）：只有关键词提醒。${'很长的经过。'.repeat(40)}此前：〔文字〕已升级。
- 触发：\`demo-word\`

## G-97 被并入的旧条目（2026-11-01 新增，2026-11-20 并入 G-98）

已并入 G-98。
- 触发：无（已并入 G-98）
- 升级：〔机检〕并入 G-98（2026-11-20，瘦身提案 S6）。此前：〔机检〕部分升级（2026-11-20，my-skills#116）
`;

test('卡片化：来源、长升级、多行现象挪进归档，机器视图不变；别的块里缩进的「来源」不动', () => {
  const { lessons, archive, manual } = slim(ENTRY);
  assert.deepEqual(manual, []);
  assert.deepEqual(machineView(lessons), machineView(ENTRY));
  assert.match(lessons, new RegExp(`\n- 来源：demo L-01${EVIDENCE_MARK}`));
  assert.match(lessons, /- 现象：第一件事坏了。（全文见归档）/);
  assert.match(lessons, /- 根因：只想了正常路径；失败路径没人列。\n/, '一行且不长的不动');
  assert.match(lessons, /- 出现过的项目：demo。/);
  assert.match(lessons, /\n {2}- 来源：这是正确做法里的子项，不是并入条目，不能动（2026-11-01）。\n/);
  const up = lessons.split('\n').find(l => l.startsWith('- 升级：〔提醒〕'));
  assert.ok(Buffer.byteLength(up) <= UPGRADE_MAX, up);
  assert.ok(up.startsWith('- 升级：〔提醒〕未升级：只有关键词提醒。'), up);
  assert.doesNotMatch(lessons.split('## G-97')[0], /此前|积压清单组|abc1234/);
  const a = archive.map(x => x.text).join('\n');
  for (const s of ['第二件事也坏了', '提交 `abc1234`', '积压清单组 3', '此前：〔文字〕已升级', 'evidence/2026-11-01']) assert.ok(a.includes(s), s);
});

test('没有来源字段的并入条目：升级记录照样挪，只留「并入 G-xx」（#227 审查 P2-02）', () => {
  const { lessons, archive } = slim(ENTRY);
  assert.match(lessons, /\n- 升级：〔机检〕并入 G-98。\n/);
  assert.ok(archive.find(x => x.id === 'G-97').text.includes('此前：〔机检〕部分升级（2026-11-20，my-skills#116）'));
  assert.equal(parseLessons(lessons).find(e => e.id === 'G-97').mergedInto, 'G-98');
});

test('升级行上限硬执行：单句就超长、找不到断点的不硬截，交人手写（#227 审查 P2-03）', () => {
  const long = `- 升级：〔体检〕部分升级：${'一段没有句号也没有分号的很长说明，'.repeat(20)}结束。`;
  assert.equal(upgradeCard(long), null);
  const text = ENTRY.replace(/^- 升级：〔提醒〕.*$/m, long);
  assert.deepEqual(slim(text).manual, ['G-98']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  fs.writeFileSync(path.join(root, 'LESSONS.md'), text);
  const r = run({ root, apply: true });
  assert.equal(r.code, 1);
  assert.match(r.message, /请手写卡片.*G-98/);
  assert.equal(fs.readFileSync(path.join(root, 'LESSONS.md'), 'utf8'), text, '没写');
  assert.ok(!fs.existsSync(path.join(root, ARCHIVE)), '归档也没写');
  // 真实 LESSONS 里每条升级行（含并入条目下缩进的）都在上限内（#227 审查 P2-03 第 2 轮）
  for (const l of fs.readFileSync(path.join(KIT, 'LESSONS.md'), 'utf8').split('\n').filter(x => /^\s*- 升级：/.test(x))) assert.ok(Buffer.byteLength(l.trim()) <= UPGRADE_MAX, l);
});

test('断句：括号、引号、反引号里的句号分号不算（#227 审查 P2-04，G-44 的根因）', () => {
  const s = '西文字体自带一套窄版全角标点（，。：等），就把中文的标点挡住了。后面一句。';
  assert.equal(clauses(s)[0], '西文字体自带一套窄版全角标点（，。：等），就把中文的标点挡住了。');
  assert.equal(clauses('说「先停。再看」；然后`a;b。c`做完。')[0], '说「先停。再看」；');
});

test('写到一半失败后重跑：归档按原文去重，不重复追加（#227 审查 P2-05）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  const file = path.join(root, 'LESSONS.md');
  fs.writeFileSync(file, ENTRY);
  assert.equal(run({ root, apply: true }).code, 0);
  const archived = fs.readFileSync(path.join(root, ARCHIVE), 'utf8');
  fs.writeFileSync(file, ENTRY); // 模拟上一次写完归档、LESSONS 没写成
  const r = run({ root, apply: true });
  assert.equal(r.code, 0);
  assert.match(r.message, /归档新增或补充 0 节/);
  assert.equal(fs.readFileSync(path.join(root, ARCHIVE), 'utf8'), archived);
  assert.equal((archived.match(/^## G-98 /gm) || []).length, 1);
  assert.match(run({ root }).message, /^0 条要挪/, '再跑一次没东西可挪');
});

test('真实 G-03：归档留着批准出处、覆盖范围和缺口；每条「部分升级」卡片都写明缺口（#227 审查 P1-01、P2-06）', () => {
  const archive = fs.readFileSync(path.join(KIT, ARCHIVE), 'utf8');
  const g03 = archive.split(/\n(?=## G-)/).find(s => s.startsWith('## G-03 '));
  for (const s of ['2026-11-27 批阅单第 7 项', '常浩批', '#135', '覆盖 13 个仓库', 'multi-agent 去掉', 'agent-autoloop', '`~/.hermes` 下不在仓库里的脚本', '纯文档直推 main']) assert.ok(g03.includes(s), s);
  const lessons = fs.readFileSync(path.join(KIT, 'LESSONS.md'), 'utf8');
  const partial = parseLessons(lessons).filter(e => e.status === '部分升级');
  assert.ok(partial.length >= 5); // G-37 2026-12-05 改为已升级
  for (const e of partial) {
    const up = lessons.split(/\n(?=## G-)/).find(s => s.startsWith(`## ${e.id} `)).split('\n').find(l => l.startsWith('- 升级：'));
    assert.match(up, /缺口/, `${e.id} 的部分升级卡片没写缺口`);
  }
  // 并入条目下缩进的「部分升级」也要写明缺口（G-46 里的 G-47）
  for (const l of lessons.split('\n').filter(x => /^\s+- 升级：.*部分升级/.test(x))) assert.match(l, GAP, l);
  const g19 = lessons.split(/\n(?=## G-)/).find(s => s.startsWith('## G-19 '));
  for (const s of ['只核对 plist 里的变量名', '不读变量值和实际进程环境', '不验证代理通不通', '`proxy_labels`', '第二天巡检']) assert.ok(g19.includes(s), `G-19 缺口缺：${s}`);
  const g03card = lessons.split(/\n(?=## G-)/).find(s => s.startsWith('## G-03 '));
  for (const s of ['`~/.hermes`', '推送前和普通 PR 的 CI 只跑快测试', '纯文档直推 main']) assert.ok(g03card.includes(s), s);
  // agent-autoloop 有 prePushTests 和必需检查，但两处都只跑快测试：必须留在缺口里，不能因为「有钩子」就算完整覆盖（#227 第 3 轮 AK227-P1-02）
  const gap = g03card.split('\n').find(l => l.startsWith('- 升级：')).split('缺口：')[1];
  assert.match(gap, /agent-autoloop 有钩子和必需检查，也是这样/, 'agent-autoloop 要留在快测试缺口里');
  // 「已覆盖」的名单是归档里原来的 13 个，不含 agent-autoloop；不能写成「含 agent-autoloop」把部分覆盖说成完整覆盖（第 4 轮 AK227-P1-02）
  const covered = g03card.split('\n').find(l => l.startsWith('- 升级：')).split('缺口：')[0];
  assert.match(covered, /归档列 13 个，不含 agent-autoloop/);
  assert.doesNotMatch(covered, /(?<!不)含 agent-autoloop|包括 agent-autoloop/);
  const note = archive.split(/\n(?=## G-)/).find(x => x.startsWith('## G-03、G-46'));
  assert.ok(note.includes('npm run test:quick') && note.includes('ci-scope.sh'), '归档要写清 CI 分范围、普通 PR 只跑快测试');
  assert.ok(!note.includes('通过，CI 跑全量测试'), '上一版的错误说法不能留在核对记录的正文里');
});

// 真实结构：并入父块的字段名很长（「并入的 G-47「标题」（日期）：」），下面缩进挂着来源和升级
const MERGED = `# 头

## G-96 父条目（2026-11-20 新增，同日并入 G-95）

- 现象：父条目现象。
- 正确做法：先做 A。
- 来源：父来源（提交 abc）。
- 并入的 G-95「一个明显超过十个字的并入条目标题，带「引号」和（括号）」（2026-11-20 新增）：
  - 现象：并入的现象。
  - 正确做法：并入的做法。
  - 来源：并入的来源 L-09（提交 \`def5678\`）。
  - 升级：〔机检〕部分升级（2026-11-20，demo#1）：已做成测试里的用例。不覆盖：装回时检查各处版本，这一步只能靠文字。${'补充说明很长。'.repeat(30)}
- 升级：〔文字〕已升级（2026-11-20，批）：某句话。
- 触发：\`demo-merged\`
`;

test('并入父块的识别：超过 10 字的字段名也认；嵌套的来源和升级都进归档，缺口留着（#227 审查 P2-02）', () => {
  const { lessons, archive, manual } = slim(MERGED);
  assert.deepEqual(manual, [], '嵌套升级截断后缺口还在，不用手写');
  assert.deepEqual(machineView(lessons), machineView(MERGED));
  assert.match(lessons, /\n {2}- 来源：并入的来源 L-09（证据见归档）\n/);
  const nested = lessons.split('\n').find(l => /^\s+- 升级：/.test(l));
  assert.ok(Buffer.byteLength(nested.trim()) <= UPGRADE_MAX, nested);
  assert.match(nested, /不覆盖：装回时检查各处版本/);
  assert.doesNotMatch(nested, /demo#1/);
  const a = archive.find(x => x.id === 'G-96').text;
  assert.ok(a.includes('- 并入的 G-95 的升级：〔机检〕部分升级（2026-11-20，demo#1）'));
  assert.ok(a.includes('- 并入的 G-95 的来源：并入的来源 L-09（提交 `def5678`）'));
  assert.match(lessons, /\n- 升级：〔文字〕已升级：某句话。\n/);
});

test('「部分升级」的缺口放不进上限时不自动截，交人手写（#227 审查 P1-01 第 2 轮）', () => {
  const covered = `已覆盖：${'一段已经做到的说明。'.repeat(30)}`;
  const line = `- 升级：〔体检〕部分升级：${covered}缺口：只有这一句缺口。`;
  assert.equal(upgradeCard(line), null, '截断后缺口没了，必须返回 null');
  const ok = `- 升级：〔体检〕部分升级：已覆盖：甲。缺口：${'乙乙乙乙，'.repeat(10)}丙。${'很长。'.repeat(80)}`;
  const c = upgradeCard(ok);
  assert.ok(c && GAP.test(c) && Buffer.byteLength(c) <= UPGRADE_MAX, c);
  // 非「部分升级」仍可截断
  const full = `- 升级：〔文字〕已升级：${'一句说明。'.repeat(80)}`;
  assert.ok(Buffer.byteLength(upgradeCard(full)) <= UPGRADE_MAX);
});

test('断句：ASCII 引号、转义、没闭合或配错的括号引号（#227 审查 P2-04 第 2 轮）', () => {
  assert.equal(clauses('原因是 "先停。再试" 后继续。')[0], '原因是 "先停。再试" 后继续。');
  assert.equal(clauses("说 'a。b' 然后做完。")[0], "说 'a。b' 然后做完。");
  assert.equal(clauses('转义 "他说\\"好。\\"然后" 结束。')[0], '转义 "他说\\"好。\\"然后" 结束。');
  assert.equal(clauses("it's fine。下一句。")[0], "it's fine。", '英文撇号不算引号');
  assert.throws(() => clauses('括号没闭合（后面全是括号内。还有。'), /没闭合/);
  assert.throws(() => clauses('引号没闭合 "后面。'), /没闭合/);
  assert.throws(() => clauses('括号配错（甲」乙。'), /没配对/);
  // 断不准的整条交人手写，不默默生成超长摘要
  const text = ENTRY.replace('第一件事坏了。', '第一件事坏了（括号没闭合。');
  assert.deepEqual(slim(text).manual, ['G-98']);
});

test('归档去重按编号：不同编号共享相同原文，各自都要归档（#227 审查 P2-05 第 2 轮）', () => {
  const twin = id => `## ${id} 条目（2026-11-01 新增）

- 现象：现象。
- 正确做法：做法。
- 来源：同一个来源全文（提交 abc）。
- 升级：〔文字〕未升级。
- 触发：\`w-${id}\`
`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  fs.writeFileSync(path.join(root, 'LESSONS.md'), `# 头\n\n${twin('G-91')}`);
  assert.equal(run({ root, apply: true }).code, 0);
  // 第二次：G-92 的来源原文和已归档的 G-91 完全相同，仍要进 G-92 自己的节
  fs.writeFileSync(path.join(root, 'LESSONS.md'), `# 头\n\n${twin('G-92')}`);
  const r = run({ root, apply: true });
  assert.equal(r.code, 0, r.message);
  const archive = fs.readFileSync(path.join(root, ARCHIVE), 'utf8');
  for (const id of ['G-91', 'G-92']) {
    const sec = archive.split(/\n(?=## G-)/).find(x => x.startsWith(`## ${id} `));
    assert.ok(sec && sec.includes('同一个来源全文（提交 abc）'), `${id} 的来源没进归档`);
  }
});

test('归档里已有同编号的节：只补缺的行，不新开一节（#227 审查 P2-05 第 2 轮）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  fs.writeFileSync(path.join(root, 'LESSONS.md'), MERGED.replace(/^  - 升级：.*\n/m, '').replace('- 升级：〔文字〕已升级（2026-11-20，批）：某句话。', '- 升级：〔文字〕已升级。'));
  assert.equal(run({ root, apply: true }).code, 0);
  fs.writeFileSync(path.join(root, 'LESSONS.md'), fs.readFileSync(path.join(root, 'LESSONS.md'), 'utf8').replace('  - 来源：并入的来源 L-09（证据见归档）', '  - 来源：并入的来源 L-09（证据见归档）\n  - 升级：〔机检〕部分升级（2026-11-20，demo#1）：已做成用例。不覆盖：装回时检查。'));
  const r = run({ root, apply: true });
  assert.equal(r.code, 0, r.message);
  const archive = fs.readFileSync(path.join(root, ARCHIVE), 'utf8');
  assert.equal((archive.match(/^## G-96 /gm) || []).length, 1);
  assert.ok(archive.includes('并入的 G-95 的升级：〔机检〕部分升级（2026-11-20，demo#1）'));
});

test('真实 LESSONS：现象、根因（含并入条目下缩进的）都是一句话或已挪进归档（#227 第 3 轮 P2-08）', () => {
  const lessons = fs.readFileSync(path.join(KIT, 'LESSONS.md'), 'utf8');
  for (const l of lessons.split('\n').filter(x => /^\s*- (现象|根因)：./.test(x))) {
    const body = l.replace(/^\s*- (现象|根因)：/, '');
    if (body.endsWith('（全文见归档）')) continue;
    assert.ok(Buffer.byteLength(l.trim()) <= 200 && clauses(body, '。').length <= 1, `不止一句或超长：${l.slice(0, 60)}`);
  }
});

test('并入条目下缩进的现象、根因也只留第一句，原文进归档；一行不长但有两句的同样处理（#227 第 3 轮 P2-08）', () => {
  const text = MERGED.replace('  - 现象：并入的现象。', '  - 现象：并入的现象第一句。并入的现象第二句。').replace('- 现象：父条目现象。', '- 现象：父条目现象第一句。父条目现象第二句。');
  const { lessons, archive, manual } = slim(text);
  assert.deepEqual(manual, []);
  assert.match(lessons, /\n- 现象：父条目现象第一句。（全文见归档）\n/);
  assert.match(lessons, /\n {2}- 现象：并入的现象第一句。（全文见归档）\n/);
  const a = archive.find(x => x.id === 'G-96').text;
  assert.ok(a.includes('- 并入的 G-95 的现象：并入的现象第一句。并入的现象第二句。'));
  assert.ok(a.includes('父条目现象第二句'));
  assert.deepEqual(machineView(lessons), machineView(text));
});

test('断句：多出来的右括号也抛错（#227 第 3 轮 P2-04）', () => {
  assert.throws(() => clauses('文本多了一个）。后面。'), /多出一个/);
  assert.throws(() => clauses('先闭合了」再说。'), /多出一个/);
  const text = ENTRY.replace('第一件事坏了。', '第一件事坏了）。');
  assert.deepEqual(slim(text).manual, ['G-98']);
});

test('归档里同一编号有多节：查重看并集，补的行写进第一节，联合记录不算任何编号的节（#227 第 3 轮 P2-09）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  const lessons = MERGED.replace(/^  - 升级：.*\n/m, '  - 升级：〔机检〕部分升级（2026-11-20，demo#1）：已做成用例。不覆盖：装回时检查。\n');
  fs.writeFileSync(path.join(root, 'LESSONS.md'), lessons);
  fs.mkdirSync(path.join(root, path.dirname(ARCHIVE)), { recursive: true });
  const nestedLine = '- 并入的 G-95 的升级：〔机检〕部分升级（2026-11-20，demo#1）：已做成用例。不覆盖：装回时检查。';
  const seed = [
    '# 归档头', '',
    '## G-96 父条目（2026-11-20 新增，同日并入 G-95）', '', '- 主节里的一行。', '',
    '## G-96、G-95 联合核对记录（2026-12-05）', '', '- 联合说明。', '',
    '## G-96 父条目（2026-11-20 新增，同日并入 G-95）（并入部分）', '', nestedLine, ''].join('\n');
  fs.writeFileSync(path.join(root, ARCHIVE), seed);
  const r = run({ root, apply: true });
  assert.equal(r.code, 0, r.message);
  const archive = fs.readFileSync(path.join(root, ARCHIVE), 'utf8');
  const secs = archive.split(/\n(?=## G-)/);
  assert.equal(secs.length, 4, '节数不变：头、主节、联合记录、并入部分');
  assert.equal(archive.split(nestedLine).length - 1, 1, '第二节里已有的行不重复追加');
  const main = secs.find(x => x.startsWith('## G-96 ') && !x.includes('（并入部分）'));
  assert.ok(main.includes('父来源（提交 abc）') && main.includes('并入的来源 L-09'), '缺的行补进第一节');
  const joint = secs.find(x => x.startsWith('## G-96、G-95'));
  assert.equal(joint.trim().split('\n').length, 3, '联合记录没被补行');
});

test('取第一句和判断几句用同一个边界：分号连起来的是同一句，不截后半（#227 第 4 轮 P2-11）', () => {
  const one = '前半部分；后半部分。第三句。';
  assert.equal(briefCard('根因', [`- 根因：${one}`]), '- 根因：前半部分；后半部分。（全文见归档）');
  // 一行不长、只有一个带分号的句子：不动
  assert.equal(briefCard('根因', ['- 根因：前半部分；后半部分。']), null);
  // 这一句本身超过 200 字节才退到分号分句
  const long = `- 根因：${'很长的前半部分，'.repeat(20)}结束；${'后半部分，'.repeat(20)}结束。`;
  const c = briefCard('根因', [long]);
  assert.ok(c.endsWith('结束。（全文见归档）') && !c.includes('后半部分'), c);
  // 真实走一遍：LESSONS 里带分号的单句根因不被截
  const text = ENTRY.replace('- 根因：只想了正常路径；失败路径没人列。', '- 根因：只想了正常路径；失败路径没人列。另一句。');
  assert.match(slim(text).lessons, /- 根因：只想了正常路径；失败路径没人列。（全文见归档）/);
});

test('并入块的嵌套多行字段按直接子字段整组处理；正确做法里更深缩进的同名子项不动（#227 第 4 轮 P2-08）', () => {
  const text = `# 头

## G-94 父条目（2026-11-20 新增，同日并入 G-93）

- 现象：父现象。
- 正确做法：先做 A。
- 来源：父来源（提交 abc）。
- 并入的 G-93「并入条目的标题」（2026-11-20 新增）：
  - 现象：并入现象第一句。
    - 并入现象的续行。
  - 根因：并入根因。
  - 正确做法：
    - 现象：这是正确做法里的同名子项，不能动。
    - 来源：这也是正确做法里的子项，不能动（2026-11-01）。
  - 来源：并入来源 L-10（提交 \`aaa1111\`）
    - 续行：来源的补充说明。
- 触发：\`demo-nested\`
`;
  const { lessons, archive, manual } = slim(text);
  assert.deepEqual(manual, []);
  assert.match(lessons, /\n {2}- 现象：并入现象第一句。（全文见归档）\n {2}- 根因：并入根因。\n/, '续行跟着整组走，不留在 LESSONS 里');
  assert.doesNotMatch(lessons, /并入现象的续行/);
  assert.match(lessons, /\n {4}- 现象：这是正确做法里的同名子项，不能动。\n {4}- 来源：这也是正确做法里的子项，不能动（2026-11-01）。\n/);
  assert.match(lessons, /\n {2}- 来源：并入来源 L-10（证据见归档）\n- 触发/, '来源的续行也一起挪');
  const a = archive.find(x => x.id === 'G-94').lines;
  assert.ok(a.includes('- 并入的 G-93 的现象：并入现象第一句。') && a.includes('  - 并入现象的续行。'), '多行字段原文完整进归档');
  assert.ok(a.includes('  - 续行：来源的补充说明。'));
  assert.ok(!a.some(l => l.includes('正确做法里')), '正确做法里的子项不进归档');
  assert.deepEqual(machineView(lessons), machineView(text));
});

test('归档查重按整行：旧行以新行开头不算已归档（#227 第 4 轮 P2-09）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
  fs.writeFileSync(path.join(root, 'LESSONS.md'), `# 头

## G-93 条目（2026-11-01 新增）

- 现象：现象。
- 正确做法：做法。
- 来源：work-desk L-06
- 升级：〔文字〕未升级。
- 触发：\`w-93\`
`);
  fs.mkdirSync(path.join(root, path.dirname(ARCHIVE)), { recursive: true });
  const old = '- 来源：work-desk L-06（旧提交 abc）';
  fs.writeFileSync(path.join(root, ARCHIVE), `# 归档头\n\n## G-93 条目（2026-11-01 新增）\n\n${old}\n`);
  const r = run({ root, apply: true });
  assert.equal(r.code, 0, r.message);
  const lines = fs.readFileSync(path.join(root, ARCHIVE), 'utf8').split('\n');
  assert.ok(lines.includes(old) && lines.includes('- 来源：work-desk L-06'), '旧行和完整的新行都要在');
});

test('并入块结构异常时不猜：缩进不一致、字段被空行切断，整条交人手写，不写任何文件（#227 第 5 轮 P2-08）', () => {
  const head = `# 头

## G-93 父条目（2026-11-20 新增，同日并入 G-92）

- 现象：父现象。
- 正确做法：先做 A。
- 来源：父来源（提交 abc）。
`;
  const tail = '- 触发：`demo-odd`\n';
  const cases = {
    '第一个子字段缩进 4 格、第二个 2 格': `- 并入的 G-92「并入条目的标题」（2026-11-20 新增）：\n    - 现象：第一句。\n  - 根因：根因字段。\n`,
    '字段被空行切断': `- 并入的 G-92「并入条目的标题」（2026-11-20 新增）：\n  - 现象：第一句。\n\n  - 根因：根因字段。\n`,
    '没有「- 」开头的子字段': `- 并入的 G-92「并入条目的标题」（2026-11-20 新增）：\n  现象写成了普通文字。\n`,
  };
  for (const [name, block] of Object.entries(cases)) {
    const text = head + block + tail;
    assert.deepEqual([...new Set(slim(text).manual)], ['G-93'], name);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-slim-'));
    fs.writeFileSync(path.join(root, 'LESSONS.md'), text);
    const r = run({ root, apply: true });
    assert.equal(r.code, 1, name);
    assert.match(r.message, /请手写卡片.*G-93/, name);
    assert.equal(fs.readFileSync(path.join(root, 'LESSONS.md'), 'utf8'), text, `${name}：LESSONS 没写`);
    assert.ok(!fs.existsSync(path.join(root, ARCHIVE)), `${name}：归档也没写`);
  }
  // 正常结构不受影响（子字段统一 2 格，正确做法里有更深缩进）
  assert.deepEqual(slim(MERGED).manual, []);
});
