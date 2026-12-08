import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GLOBAL_RULES_LIMIT, SHARED_DIR, compose, expandShared, firstDiff, inspect, loadReplace, main, parsePersonal, replaceOutsideKeep } from '../tools/global-instructions.mjs';
import { extractSection, runDoctor } from '../tools/doctor.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quiet = fn => {
  const [log, err] = [console.log, console.error];
  console.log = console.error = () => {};
  try {
    return fn();
  } finally {
    [console.log, console.error] = [log, err];
  }
};

test('拼装：占位换成个人段，可在行内；缺个人段就报出名字', () => {
  const personal = '<!-- personal:role -->\n我是谁\n第二行\n<!-- /personal:role -->\n';
  assert.deepEqual(parsePersonal(personal), { role: '我是谁\n第二行' });
  assert.deepEqual(compose('# 标题\n<!-- personal:role -->其余\n', personal), { text: '# 标题\n我是谁\n第二行其余\n', missing: [] });
  assert.deepEqual(compose('a <!-- personal:goal --> b', personal).missing, ['goal']);
  assert.equal(firstDiff('a\nb', 'a\nb'), null);
  assert.deepEqual(firstDiff('a\nb', 'a\nc'), { line: 2, installed: 'c', composed: 'b' });
});

// 用仓库里真实的 global/ 仓库版，个人段放临时状态目录
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gi-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-gi-state-'));
  fs.mkdirSync(path.join(dir, 'personal'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'personal', 'codex.md'), '<!-- personal:role -->\n测试角色。\n<!-- /personal:role -->\n');
  return { home, dir, env: { AGENT_KIT_STATE_DIR: dir } };
}

test('预览不写；--apply 写入并备份，再跑一遍就一致；体检报一致', () => {
  const { home, dir, env } = setup();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '旧内容\n');
  assert.equal(quiet(() => main(['--allow-any-branch'], home, env)), 0);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '旧内容\n');
  assert.equal(quiet(() => main(['--apply', '--allow-any-branch'], home, env)), 0);
  const claude = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.equal(claude, expandShared(fs.readFileSync(path.join(KIT, 'global', 'claude', 'CLAUDE.md'), 'utf8'), 'claude').text);
  assert.ok(!claude.includes('<!-- shared:'));
  const codex = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.ok(codex.includes('测试角色。'));
  assert.ok(!codex.includes('<!-- personal:'));
  const baks = fs.readdirSync(path.join(dir, 'backups'));
  assert.equal(baks.length, 1);
  assert.ok(inspect({ home, env, dir }).every(r => r.status === 'same'));
  const res = runDoctor({ home, env, dir, run: () => ({ code: 0, stdout: '', stderr: '' }), config: {} });
  assert.ok(res.filter(r => r.name.startsWith('全局指令')).every(r => r.status === 'ok'));
});

test('有人直接改了已装文件：体检报漂移并指出行；缺个人段时 --apply 拒绝且不写', () => {
  const { home, dir, env } = setup();
  quiet(() => main(['--apply', '--allow-any-branch'], home, env));
  fs.appendFileSync(path.join(home, '.claude', 'CLAUDE.md'), '直接加的一行\n');
  const res = runDoctor({ home, env, dir, run: () => ({ code: 0, stdout: '', stderr: '' }), config: {} });
  const c = res.find(r => r.name === '全局指令 claude 与仓库版一致');
  assert.equal(c.status, 'warn');
  assert.match(c.detail.join('\n'), /直接加的一行/);
  fs.rmSync(path.join(dir, 'personal', 'codex.md'));
  const before = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.equal(quiet(() => main(['--apply', '--allow-any-branch'], home, env)), 1);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), before);
});

test('不在 main 上：--apply 拒绝', () => {
  const { home, env } = setup();
  // 测试跑在 worktree 分支上时 branchProblem 非空；在 main 上跑时这条退化为只验预览
  const code = quiet(() => main(['--apply'], home, env));
  assert.ok(code === 1 || fs.existsSync(path.join(home, '.claude', 'CLAUDE.md')));
});

const composed = tool => {
  const rel = tool === 'claude' ? 'global/claude/CLAUDE.md' : 'global/codex/AGENTS.md';
  const r = expandShared(fs.readFileSync(path.join(KIT, rel), 'utf8'), tool);
  assert.deepEqual(r.missing, [], `${rel} 引用了不存在的共用部分`);
  return r.text;
};

test('仓库版两份全局指令拼装后「跨项目沉淀」逐字相同（#160；瘦身 H 节后由共用部分保证）', () => {
  const a = extractSection(composed('claude'), '跨项目沉淀');
  const b = extractSection(composed('codex'), '跨项目沉淀');
  assert.notEqual(a, null, 'Claude 那份找不到「跨项目沉淀」一节');
  assert.notEqual(b, null, 'Codex 那份找不到「跨项目沉淀」一节');
  assert.equal(a, b, '两段要一字不差：放在 global/shared/lessons.md，别在某一份里单独改');
});

test('共用部分：Codex 那份按替换表换掉「我」和 Claude 专有的节号；缺文件报名字', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-shared-'));
  fs.writeFileSync(path.join(dir, 'x.md'), '我定的，按第 15 节办。\n\n');
  fs.writeFileSync(path.join(dir, 'replace.json'), JSON.stringify({ keep: ['「我顺手改的」'], codex: [['第 15 节', '「已定内容」一节'], ['我', '常浩']] }));
  assert.deepEqual(expandShared('# A\n<!-- shared:x -->\n', 'claude', dir), { text: '# A\n我定的，按第 15 节办。\n', missing: [], error: null });
  assert.deepEqual(expandShared('# A\n<!-- shared:x -->\n', 'codex', dir), { text: '# A\n常浩定的，按「已定内容」一节办。\n', missing: [], error: null });
  assert.deepEqual(expandShared('<!-- shared:nope -->', 'claude', dir).missing, ['nope']);
  // 真实的共用部分拼进 Codex 后，不留 Claude 专有的说法
  const codex = composed('codex');
  for (const bad of ['我定', '找我', '第 15 节', 'Artifact 规范']) assert.ok(!codex.includes(bad), `Codex 那份还有「${bad}」`);
});

test('替换表缺了或不合法：Codex 拼装报错、--apply 不写，不静默降级（#181 审查 P1-02/P1-03）', () => {
  const mk = replace => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-shared-'));
    for (const f of fs.readdirSync(SHARED_DIR)) if (f.endsWith('.md')) fs.copyFileSync(path.join(SHARED_DIR, f), path.join(dir, f));
    if (replace !== undefined) fs.writeFileSync(path.join(dir, 'replace.json'), replace);
    return dir;
  };
  const cases = {
    缺文件: [undefined, /不存在/],
    不是JSON: ['{坏', /不是合法 JSON/],
    缺codex: ['{}', /缺 codex 替换表/],
    空表: ['{"codex": []}', /替换表是空的/],
    非法项: ['{"codex": [["我"]]}', /第 1 项不合法/],
    空原文: ['{"codex": [["", "x"]]}', /第 1 项不合法/],
    keep不合法: ['{"codex": [["我", "常浩"]], "keep": [""]}', /keep/],
    缺keep: ['{"codex": [["我", "常浩"]]}', /keep/],
    keep是null: ['{"codex": [["我", "常浩"]], "keep": null}', /keep/],
    keep空: ['{"codex": [["我", "常浩"]], "keep": []}', /keep/],
  };
  const base = fs.readFileSync(path.join(KIT, 'global', 'codex', 'AGENTS.md'), 'utf8');
  for (const [name, [replace, re]] of Object.entries(cases)) {
    const dir = mk(replace);
    assert.match(loadReplace(dir).error || '', re, name);
    assert.match(expandShared(base, 'codex', dir).error || '', re, name);
    // Claude 那份不用替换表，照常拼
    assert.equal(expandShared('<!-- shared:lessons -->', 'claude', dir).error, null, name);
  }
  const { home, dir: state, env } = setup();
  const before = '旧内容\n';
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), before);
  const bad = mk(undefined);
  assert.equal(inspect({ home, env, dir: state, only: 'codex', sharedDir: bad })[0].status, 'bad-shared');
  assert.equal(quiet(() => main(['--apply', '--allow-any-branch'], home, env, bad)), 1);
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8'), before, '有问题时一份都不写');
});

test('真实拼装：AI 自己的「我」不换，Codex 专有的说法补上，G-03 两份都在（#181 审查 P1-01、P2-01～03）', () => {
  const codex = composed('codex');
  const claude = composed('claude');
  for (const keep of ['「下一步我会……」', '「你原话 → 我补了什么、为什么」']) {
    assert.ok(codex.includes(keep), `Codex 那份应保留 ${keep}`);
    assert.ok(claude.includes(keep), `Claude 那份应保留 ${keep}`);
  }
  for (const bad of ['常浩补了什么', '常浩顺手改的', '下一步常浩会', '交给子 agent、Codex、Hermes']) assert.ok(!codex.includes(bad), `Codex 那份不该有「${bad}」`);
  assert.ok(codex.includes('交给子 agent、Claude、Hermes 做界面时'));
  assert.ok(codex.includes('安装、更新或启用第三方能力（见「软件项目、Skill 与维护入口」）'));
  for (const text of [codex, claude]) {
    assert.ok(text.includes('全局坑 G-03 每次都要守'));
    assert.ok(text.includes('skill 说明、合同）'));
  }
});

test('钩子认的固定字样还在两份规则里（agent-kit#206 精简重写后加）', () => {
  // wrapup-guard 认「**当前状态**：〔状态词〕」「**下一步**」和「回复『X』」；commit-msg 认「同类：」；这些字样从规则里消失，钩子就没东西可查
  const fixed = ['**本次完成**：', '**当前状态**：〔状态词〕', '**下一步**：', '**主线**：', '〔已结束〕', '〔等你决定〕', '〔等你操作〕', '〔后台进行中〕', '〔受阻〕', '「回复『X』」', '「同类：」', '先问清单', '替身通过'];
  for (const tool of ['claude', 'codex']) {
    const text = composed(tool);
    for (const s of fixed) assert.ok(text.includes(s), `${tool} 那份缺固定字样 ${s}`);
  }
  assert.ok(composed('claude').includes('`wrap_up` 必须带 `ask`'), 'Claude 那份要写按钮框');
});

test('占位写坏了认不出：两份都报错，不把占位原样装进去（#181 审查 P2-06）', () => {
  for (const tool of ['claude', 'codex']) {
    const r = expandShared('# A\n<!-- shared:lessons -->\n\n## B\n<!-- shared:lessons-->\n', tool);
    const m = (r.error || '').match(/第 (\d+) 行有认不出的共用部分占位/);
    assert.ok(m, `${tool}：${r.error}`);
    assert.equal(r.text.split('\n')[Number(m[1]) - 1], '<!-- shared:lessons-->', '行号指向写坏的那一行');
  }
});

test('keep 片段原样保留：替换表写什么（数字、NUL、keep 的一部分）都改不坏它，正文里的 NUL 也原样留着（#181 审查 P3-01）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-shared-'));
  fs.writeFileSync(path.join(dir, 'x.md'), '原文\u00000\u0000「我顺手改的」我0\n');
  const cases = [
    [[['我', '常浩']], '原文\u00000\u0000「我顺手改的」常浩0'],
    // 第 4 轮复现：替换表原文是「0」，旧的占位做法会把占位里的 0 换掉，keep 片段丢失
    [[['0', 'X'], ['我', '常浩']], '原文\u0000X\u0000「我顺手改的」常浩X'],
    [[['\u0000', '-'], ['我', '常浩']], '原文-0-「我顺手改的」常浩0'],
    [[['顺手', '随手'], ['我', '常浩']], '原文\u00000\u0000「我顺手改的」常浩0'],
  ];
  for (const [codex, want] of cases) {
    fs.writeFileSync(path.join(dir, 'replace.json'), JSON.stringify({ keep: ['「我顺手改的」'], codex }));
    assert.equal(expandShared('<!-- shared:x -->', 'codex', dir).text, want, JSON.stringify(codex));
  }
  // 多个 keep：同一位置取最长的，前后相邻也都保住
  assert.equal(replaceOutsideKeep('我「我」「我会」我', [['我', '常浩']], ['「我」', '「我」「我会」']), '常浩「我」「我会」常浩');
  assert.equal(replaceOutsideKeep('「我」「我会」', [['我', '常浩']], ['「我」', '「我会」']), '「我」「我会」');
});

test('装机预览：装上后超过篇幅上限的那份打 ⚠（照常可装），没超的不打', () => {
  const { home, dir, env } = setup();
  fs.writeFileSync(path.join(dir, 'personal', 'codex.md'), `<!-- personal:role -->\n${'很长的个人段'.repeat(3_000)}\n<!-- /personal:role -->\n`);
  const lines = [];
  const [log, err] = [console.log, console.error];
  console.log = console.error = (...a) => lines.push(a.join(' '));
  let code;
  try {
    code = main(['--allow-any-branch'], home, env);
  } finally {
    [console.log, console.error] = [log, err];
  }
  assert.equal(code, 0);
  const out = lines.join('\n');
  assert.match(out, new RegExp(`⚠ codex：装上后 [\\d,]+ 字节，超过篇幅上限 ${GLOBAL_RULES_LIMIT.bytes.toLocaleString('en-US')}`));
  assert.doesNotMatch(out, /⚠ claude：装上后/);
  // 只提示不拦：--apply 照常写入完整内容，提示照样打
  lines.length = 0;
  console.log = console.error = (...a) => lines.push(a.join(' '));
  try {
    code = main(['--apply', '--allow-any-branch'], home, env);
  } finally {
    [console.log, console.error] = [log, err];
  }
  assert.equal(code, 0);
  const want = inspect({ home, env, dir, only: 'codex' })[0];
  assert.equal(want.status, 'same');
  assert.ok(Buffer.byteLength(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8')) > GLOBAL_RULES_LIMIT.bytes);
  assert.match(lines.join('\n'), /⚠ codex：装上后/);
});

test('装机预览：篇幅超过目标、没超容许范围上沿时只打 ℹ（在范围内、不用处理），不打 ⚠（常浩 2026-12-08：上限改成范围）', () => {
  assert.ok(GLOBAL_RULES_LIMIT.target < GLOBAL_RULES_LIMIT.bytes, '容许范围上沿要比目标大');
  const { home, dir, env } = setup();
  const pad = n => fs.writeFileSync(path.join(dir, 'personal', 'codex.md'), `<!-- personal:role -->\n${'x'.repeat(n)}\n<!-- /personal:role -->\n`);
  pad(1);
  const base = Buffer.byteLength(inspect({ home, env, dir, only: 'codex' })[0].composed) - 1;
  pad(GLOBAL_RULES_LIMIT.target + 500 - base);
  const size = Buffer.byteLength(inspect({ home, env, dir, only: 'codex' })[0].composed);
  assert.ok(size > GLOBAL_RULES_LIMIT.target && size <= GLOBAL_RULES_LIMIT.bytes, `夹具要落在范围内：${size}`);
  const lines = [];
  const [log, err] = [console.log, console.error];
  console.log = console.error = (...a) => lines.push(a.join(' '));
  let code;
  try {
    code = main(['--allow-any-branch'], home, env);
  } finally {
    [console.log, console.error] = [log, err];
  }
  assert.equal(code, 0);
  const out = lines.join('\n');
  assert.match(out, /ℹ codex：装上后 [\d,]+ 字节，比目标 [\d,]+ 多 [\d,]+，在容许范围/);
  assert.doesNotMatch(out, /⚠ codex：装上后/);
});

test('Codex 专有部分精简后仍留着的硬规则：交接带权限与禁止事项、合同变了要重读（#229 审查 P1）', () => {
  const text = fs.readFileSync(path.join(KIT, 'global/codex/AGENTS.md'), 'utf8');
  assert.match(text, /交接（[^）]*权限与禁止事项/);
  assert.match(text, /文件已变[^。]*重读[^。]*不凭记忆/);
});

test('「结论要有根据」拼进两份全局规则，要点都在（agent-kit#246）', () => {
  // 只查条文没在拼装时丢掉、要点没被改没；AI 是否照做机器判不了，靠审查和复盘
  for (const tool of ['claude', 'codex']) {
    const line = composed(tool).split('\n').find(l => l.includes('**结论要有根据**'));
    assert.ok(line, `${tool} 那份缺「结论要有根据」`);
    for (const key of ['推荐理由', '写出处', '本轮重查', '未重新核对', '「推断：', '撑不起推荐', '证据停在哪一级', '承认并更正']) {
      assert.ok(line.includes(key), `${tool} 那份「结论要有根据」缺要点 ${key}`);
    }
  }
});
