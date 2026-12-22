import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { changeListReason, closing, editedDrafts, endedReason, hasChangeList, larkDocsActions, lastTurn, ledgerEntries, LEDGER_FILE, LOG_FILE, missingChangeList, OFF_FILE, run, substitutions, unfinishedClaim } from '../hooks/wrapup-guard.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'wrapup-guard.mjs');
const EDIT_ARTIFACT = 'mcp__claude-artifacts__edit_version';
const PUBLISH = 'mcp__claude-artifacts__publish_version';

const user = (content, extra = {}) => ({ type: 'user', message: { content }, ...extra });
const said = (text, id = 'm-text') => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
const used = (name, input = {}, id = `u-${name}`) => ({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
const result = (id = 'u-x', isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: isError }] } });
const lines = records => records.map(r => JSON.stringify(r));
const status = (word, text = 'y') => `**当前状态**：〔${word}〕${text}`;
const ended = body => `${body}\n\n${status('已结束', '都做完了')}`;
const edit = (file, id = 'u-edit', name = 'Edit') => [used(name, { file_path: file }, id), result(id)];

function setup(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-wrapup-test-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, lines(records).join('\n'));
  return { dir, transcript, env: { ...process.env, AGENT_KIT_STATE_DIR: dir } };
}
const logged = dir => fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('只认最后一个收尾状态：正文里引用的不算；「下一步」可以没有（#151-P2-01）', () => {
  const next = '\n**下一步**：回复「合并」';
  assert.deepEqual(closing(`上一轮写的是 ${status('已结束')}\n\n${status('等你决定')}${next}`), { status: '等你决定', next: '回复「合并」' });
  assert.deepEqual(closing(`子会话写的是 ${status('等你决定')}${next}\n\n${status('已结束')}`), { status: '已结束', next: '' });
  assert.equal(closing('**当前状态**：〔差不多了〕'), null, '状态词不在名单里');
  assert.equal(closing('没写收尾'), null);
});

test('纯图片、纯附件也开一轮，工具结果不开（#151-P1-02）', () => {
  const prev = [user('a', { uuid: 't1' }), said('前一轮', 'p1')];
  const image = user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }], { uuid: 't2' });
  const file = user([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }], { uuid: 't3' });
  assert.equal(lastTurn(lines([...prev, image, said('x', 'n1')])).id, 't2', '只发图片');
  assert.equal(lastTurn(lines([...prev, file, said('x', 'n1')])).id, 't3', '只发附件');
  assert.equal(lastTurn(lines([...prev, result('u-1'), said('x', 'n1')])).id, 't1', '工具结果不切开本轮');
  assert.equal(lastTurn(lines([said('没有开头')])), null);
});

test('同一次回复里并行两个工具调用：各写一行、共用 message.id、序号都是 0，两个都要算', () => {
  // 真实记录长这样：Claude Code 把同一次回复的每个内容块各写一行（会话 8ea5dcae 17:09:20 被误拦）
  const block = (uuid, x) => ({ type: 'assistant', uuid, message: { id: 'm-same', content: [x] } });
  const turn = lastTurn(lines([
    user('x'),
    block('a1', { type: 'tool_use', id: 'u-1', name: 'Bash', input: { command: 'ls' } }),
    block('a2', { type: 'tool_use', id: 'u-2', name: 'Edit', input: {} }),
    result('u-1'), result('u-2'),
    block('t1', { type: 'text', text: '先说一句' }),
    block('t2', { type: 'text', text: ended('改好了') }),
  ]));
  assert.deepEqual(turn.tools.map(t => t.name), ['Bash', 'Edit']);
  assert.deepEqual(turn.texts, ['先说一句', ended('改好了')]);
});

test('去重的边界：同一行重写、单行多块、没有 uuid、工具缺 id（#158-R2）', () => {
  const rec = (x, extra = {}) => ({ type: 'assistant', message: { id: 'm-same', content: Array.isArray(x) ? x : [x] }, ...extra });
  const turnOf = records => lastTurn(lines([user('x'), ...records]));
  const text = t => ({ type: 'text', text: t });
  // 同一行（同一 uuid）写了两遍：文字只算一次
  const once = rec(text('收尾'), { uuid: 'a1' });
  assert.deepEqual(turnOf([once, once]).texts, ['收尾']);
  // 单行多块：按序号区分，两块都留
  assert.deepEqual(turnOf([rec([text('一'), text('二')], { uuid: 'a1' })]).texts, ['一', '二']);
  // 没有 uuid、分行写、共用 message.id、序号都是 0：不同的块都留，最后一段仍是收尾
  assert.deepEqual(turnOf([rec(text('正文')), rec(text(ended('x')))]).texts, ['正文', ended('x')]);
  // 没有 uuid、同一行一字不差写了两遍：只算一次
  assert.deepEqual(turnOf([rec(text('收尾')), rec(text('收尾'))]).texts, ['收尾']);
  // 工具调用缺 id、没有 uuid、分行写：两个都留
  const noId = name => rec({ type: 'tool_use', name, input: {} });
  assert.deepEqual(turnOf([noId('Bash'), noId('Edit')]).tools.map(t => t.name), ['Bash', 'Edit']);
});

test('没命中的收尾：各种状态词都放行，只记一行；要他拍板的不再要求按钮框和依据（#314）', () => {
  for (const [word, next] of [['已结束', ''], ['等你决定', '\n**下一步**：回复「合并」'], ['等你操作', '\n**下一步**：你在桌面登录后回我「好了」'], ['后台进行中', ''], ['受阻', '\n**下一步**：你在本机跑一下测试']]) {
    const { dir, transcript, env } = setup([user('x'), said(`做了这些。\n${status(word)}${next}`)]);
    try {
      assert.equal(run({ session_id: 's', transcript_path: transcript }, env), null, word);
      assert.deepEqual(logged(dir).map(l => [l.status, l.verdict]), [[word, 'pass']]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('整个钩子：命中时输出 block 和补法，记一行，不写正文；补过一次就放行', () => {
  const { dir, transcript, env } = setup([user('改个页面'), said(ended('改好了，线上未验证。'))]);
  const stop = extra => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's-1', transcript_path: transcript, ...extra }), encoding: 'utf8', env });
  const out = stop();
  assert.equal(out.status, 0);
  const res = JSON.parse(out.stdout);
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /agent-kit#254[\s\S]*「未验证」/);
  assert.deepEqual(logged(dir).map(l => [l.session, l.status, l.verdict]), [['s-1', '已结束', 'block:ended-unfinished']]);
  assert.ok(!JSON.stringify(logged(dir)).includes('线上'), '记录不写正文');
  const again = stop({ stop_hook_active: true });
  assert.equal(again.status, 0);
  assert.equal(again.stdout, '', '补过一次就不再拦');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('只看最后一条消息：last_assistant_message 优先，中间消息的收尾不拿来判断（#151-P2-01）', () => {
  const { dir, transcript, env } = setup([user('x'), said(ended('线上未验证。'), 'a1'), said('补一句说明，没有收尾', 'a2')]);
  const opts = { ...env, AGENT_KIT_NO_LOG: '1' };
  assert.equal(run({ transcript_path: transcript }, opts), null);
  assert.equal(run({ transcript_path: transcript, last_assistant_message: ended('线上未验证。') }, opts)?.decision, 'block');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('本轮很长（超过 16MB）：整份读，开头不丢（#151-P2-03）', () => {
  const big = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u-big', content: 'x'.repeat(1024 * 1024) }] } };
  const { dir, transcript, env } = setup([user('跑个大的'), ...edit('/p/a.html'), ...Array.from({ length: 17 }, () => big), said(ended('改好了'))]);
  assert.ok(fs.statSync(transcript).size > 16 * 1024 * 1024);
  assert.match(run({ session_id: 's-big', transcript_path: transcript }, { ...env, AGENT_KIT_NO_LOG: '1' })?.reason, /a\.html/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关掉开关、记录读不到、输入坏了：都静默放行', () => {
  const { dir, transcript, env } = setup([user('x'), said(ended('线上未验证。'))]);
  fs.writeFileSync(path.join(dir, OFF_FILE), '');
  assert.equal(run({ transcript_path: transcript }, env), null, '有 off 文件不查');
  fs.rmSync(path.join(dir, OFF_FILE));
  assert.equal(run({ transcript_path: path.join(dir, 'nope.jsonl') }, env), null);
  const bad = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.ok(!fs.existsSync(path.join(dir, LOG_FILE)), '没判出状态词的不记');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('代你定的账本（#211）：答复里的「代你定」行入账，缺因为或撤回的不入；不要求有收尾状态', () => {
  const text = '做完了。\n\n- 代你定：缓存改用内存表｜因为：数据量小，少一个依赖｜撤回：git revert abc123｜守着：全量测试｜证据：agent-kit#9\n- 代你定：顺手删了旧脚本｜因为：没人引用\n代你定: 日志按天切 | 因为: 好查 | 撤回: 改回配置里的 rotate';
  assert.deepEqual(ledgerEntries(text), [
    { what: '缓存改用内存表', why: '数据量小，少一个依赖', undo: 'git revert abc123', guard: '全量测试', evidence: 'agent-kit#9' },
    { what: '日志按天切', why: '好查', undo: '改回配置里的 rotate' },
  ]);
  const { dir, transcript, env } = setup([user('x'), said(text)]);
  assert.equal(run({ session_id: 's-l', cwd: '/w/proj', transcript_path: transcript }, env), null);
  const rows = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => [r.session, r.cwd, r.what]), [['s-l', '/w/proj', '缓存改用内存表'], ['s-l', '/w/proj', '日志按天切']]);
  // 被拦下后补发的那一轮（stop_hook_active）也记账；同一会话同一件事不重复记，别的会话的同名事照记
  assert.equal(run({ session_id: 's-l', cwd: '/w/proj', transcript_path: transcript, stop_hook_active: true }, env), null);
  assert.equal(run({ session_id: 's-m', cwd: '/w/proj', transcript_path: transcript, stop_hook_active: true }, env), null);
  const after = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l).session);
  assert.deepEqual(after, ['s-l', 's-l', 's-m', 's-m']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('压缩摘要和只给人看的记录不算新一轮（AK215-P2-03）：轮次编号不变，同一件事不重复记', () => {
  const line = '代你定：缓存改用内存表｜因为：少一个依赖｜撤回：git revert abc';
  const before = [user('一件事', { uuid: 'turn-1' }), said(line)];
  const after = [...before, user('（压缩后的摘要）', { isCompactSummary: true, uuid: 'sum-1' }), user('（只给人看）', { isVisibleInTranscriptOnly: true, uuid: 'vis-1' }), said(line, 'm-2')];
  assert.equal(lastTurn(lines(after)).id, 'turn-1');
  const { dir, transcript, env } = setup(before);
  run({ session_id: 's-c', cwd: '/w/proj', transcript_path: transcript }, env);
  fs.writeFileSync(transcript, lines(after).join('\n'));
  run({ session_id: 's-c', cwd: '/w/proj', transcript_path: transcript }, env);
  const rows = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => r.turn), ['turn-1']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('账本的幂等键是会话加轮次（AK215-P2-03）：同一轮被拦后重发不重复记，后面的轮里再定一次同名的事照记', () => {
  const line = '代你定：缓存改用内存表｜因为：少一个依赖｜撤回：git revert abc';
  const first = [user('第一件事', { uuid: 'turn-1' }), said(line)];
  // 钩子拦下后的提示是 isMeta 的 user 记录，不算新一轮；会话原样重发
  const replay = [...first, user('Stop hook feedback: …', { isMeta: true, uuid: 'meta-1' }), said(line, 'm-2')];
  const later = [...replay, user('第二件事', { uuid: 'turn-2' }), said(line, 'm-3')];
  const { dir, transcript, env } = setup(first);
  const stop = (records, extra = {}) => {
    fs.writeFileSync(transcript, lines(records).join('\n'));
    run({ session_id: 's-t', cwd: '/w/proj', transcript_path: transcript, ...extra }, env);
  };
  stop(first);
  stop(replay, { stop_hook_active: true });
  stop(later);
  const rows = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => r.turn), ['turn-1', 'turn-2']);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('〔已结束〕却自认没做完：看整条消息，拦一次（#254）', () => {
  assert.equal(unfinishedClaim(ended('页面改好了，线上页面因要登录未验证。')), '未验证');
  assert.equal(unfinishedClaim(ended('报告发了，三处和规范不一致没修。')), '没修');
  assert.equal(unfinishedClaim(ended('| 测试 | 替身通过 |')), '替身通过', '表格里的也算');
  assert.equal(unfinishedClaim(ended('改好并在真实页面上验过。')), null);
  assert.equal(unfinishedClaim(`线上未验证。\n${status('等你操作', '请你验收')}\n**下一步**：回复「验收」`), null, '状态词如实写了就不拦');
  // 中文否定、引用、已解决的说法不拦；自然说法要认出来（#255 P2-02）
  assert.equal(unfinishedClaim(ended('历史未验证项已经全部补验，没有未验证的内容。')), null);
  assert.equal(unfinishedClaim(ended('已修复之前报告中标记为「未验证」的问题，并在真实页面上验过。')), null);
  assert.equal(unfinishedClaim(ended('日志原文：\n```\n3 项未验证\n```\n已经逐项处理。`未修` 是字段名。')), null, '代码块和行内代码是引用');
  assert.equal(unfinishedClaim(ended('其他文件没修改，也未修订文案。')), null, '「没修改」不是「没修」');
  assert.equal(unfinishedClaim(ended('相关页面还没有验证。')), '还没有验证');
  assert.equal(unfinishedClaim(ended('导出功能尚未修。')), '尚未修');
  assert.equal(unfinishedClaim(ended('登录问题没修复。')), '没修');
  assert.equal(unfinishedClaim(ended('本地已验证，线上未验证。')), '未验证', '逗号隔开的另一句照样认');
  assert.equal(unfinishedClaim(ended('本地已验证但线上未验证。')), '未验证', '转折词隔开的照样认（#255 审查 P2-02 第 2 轮）');
  assert.equal(unfinishedClaim(ended('现已发现线上仍未验证。')), '未验证', '「现已」不代表已解决');
  assert.equal(unfinishedClaim(ended('页面改好了，不过导出还没有验证。')), '还没有验证');
  // 并列：一件事做完不能替另一件事销掉「未验证」（#255 审查 P2-02 第 3 轮）
  assert.equal(unfinishedClaim(ended('本地已验证并且线上未验证。')), '未验证');
  assert.equal(unfinishedClaim(ended('前端已修复同时后端还没有验证。')), '还没有验证');
  assert.equal(unfinishedClaim(ended('测试已经通过另外线上尚未验证。')), '尚未验证');
  // 说的不是本次交付：照实写出来不该被拦（#314 审查 P2-01）
  assert.equal(unfinishedClaim(ended('我推测它扛得住断网，但没验证过。')), null, '推断');
  assert.equal(unfinishedClaim(ended('## 还要留意的两点（推断，未验证）')), null, '推断');
  assert.equal(unfinishedClaim(ended('线上未验证，推断没问题。')), '未验证', '「推断」不在句首，不是标签');
  assert.equal(unfinishedClaim(ended('根因推断是时区换算，已改，线上未验证。')), '未验证', '说的是本次的修复（#314 审查 P2-03）');
  assert.equal(unfinishedClaim(ended('顺带说一句，详情页那处对齐没修。')), '没修', '只认「顺带发现」');
  assert.equal(unfinishedClaim(ended('顺带发现自检报告统计错了，没修。')), null, '顺带发现');
  assert.equal(unfinishedClaim(ended('导出还没有验证。顺带发现统计错了。')), '还没有验证', '只管同一句');
  assert.equal(unfinishedClaim(ended('还没修的：[#744](https://github.com/o/r/issues/744) 收件箱锁。')), null, '已经开单');
  assert.equal(unfinishedClaim(`代你定：关掉 #717｜因为：挂着会让人误以为没修；已生效｜撤回：重新打开\n${ended('修好了，线上验过。')}`), null, '账本行');
  assert.equal(unfinishedClaim(ended('登录页没有验证码输入框。')), null, '「验证码」不是「验证」');
  assert.equal(unfinishedClaim(ended('只读审查，按要求没跑测试。')), null, '没跑测试不在判词里');
  assert.match(endedReason('未验证'), /〔已结束〕只用在交代的事全部做完并验证过的时候/);
  assert.match(endedReason('未验证'), /误判），就只重发「当前状态」那一行/, '误判时不用重发整条答复');
});

test('改过界面文件或 Artifact 却没列「本轮改动」：拦一次（#305）', () => {
  const turnOf = records => lastTurn(lines([user('把标题改大'), ...records]));
  // 认哪些算改稿
  assert.deepEqual(editedDrafts(turnOf(edit('/p/web/index.html'))), ['index.html']);
  assert.deepEqual(editedDrafts(turnOf(edit('/p/src/App.tsx', 'u-m', 'MultiEdit'))), ['App.tsx']);
  assert.deepEqual(editedDrafts(turnOf([used(EDIT_ARTIFACT, { slug: 'abc', edits: [] }, 'u-a'), result('u-a')])), ['Artifact']);
  assert.deepEqual(editedDrafts(turnOf([used(PUBLISH, { slug: 'abc', content: 'x' }, 'u-p'), result('u-p')])), ['Artifact'], '带 slug 的发布是改已有的');
  assert.deepEqual(editedDrafts(turnOf([...edit('/p/a.html', 'u-1'), ...edit('/p/a.html', 'u-2')])), ['a.html'], '同一个文件只列一次');
  // 不算改稿
  assert.deepEqual(editedDrafts(turnOf(edit('/p/hooks/guard.mjs'))), [], '不是界面文件');
  assert.deepEqual(editedDrafts(turnOf([used('Edit', { file_path: '/p/a.html' }, 'u-f'), result('u-f', true)])), [], '改失败了');
  assert.deepEqual(editedDrafts(turnOf([used('Edit', { file_path: '/p/a.html' }, 'u-n')])), [], '没有结果的调用不算');
  assert.deepEqual(editedDrafts(turnOf([used('Write', { file_path: '/p/new.html' }, 'u-w'), result('u-w'), ...edit('/p/new.html')])), [], '本轮新建的文件');
  assert.deepEqual(editedDrafts(turnOf([used(PUBLISH, { title: 't', content: 'x' }, 'u-c'), result('u-c'), used(EDIT_ARTIFACT, { slug: 'abc' }, 'u-a'), result('u-a')])), [], '本轮新发布过 Artifact 就整类不查');
  // 不带 slug 的 edit_version 不算新建（AK305-P3-01）
  assert.deepEqual(editedDrafts(turnOf([used(EDIT_ARTIFACT, {}, 'a1'), result('a1'), used(EDIT_ARTIFACT, { slug: 'abc' }, 'a2'), result('a2')])), ['Artifact']);
  const bash = (command, id) => [used('Bash', { command }, id), result(id)];
  assert.deepEqual(editedDrafts(turnOf(bash('D=abc; lark-cli docs +update --doc "$D" --mode replace', 'u-l'))), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(bash('lark-cli docs +fetch --doc abc', 'u-l'))), [], '只读飞书文档不算');
  assert.deepEqual(editedDrafts(turnOf([...bash('lark-cli docs +create --title t', 'u-lc'), ...bash('lark-cli docs +update --doc abc', 'u-lu')])), [], '本轮新建过飞书文档就整类不查');
  assert.deepEqual(editedDrafts(turnOf([...bash('lark-cli docs +update --doc abc', 'b4'), ...bash('lark-cli docs +create --help', 'b5')])), ['飞书文档'], '看新建的帮助不算新建');
  assert.deepEqual(editedDrafts(turnOf([used('Bash', { command: 'lark-cli docs +update --doc abc' }, 'u-le'), result('u-le', true)])), [], '命令失败不算');
  assert.deepEqual(editedDrafts(null), []);
  // 有没有列
  const turn = turnOf(edit('/p/web/index.html'));
  assert.deepEqual(missingChangeList(turn, ended('改好了')), ['index.html']);
  assert.equal(missingChangeList(turn, ended('本轮改动：标题字号 20 改 24，其余没动')), null);
  assert.equal(missingChangeList(turn, '改好了'), null, '没有收尾状态的不查');
  assert.match(changeListReason(['index.html', 'Artifact']), /本轮改过 index\.html、Artifact/);
  // 整个钩子：单独命中、补过放行、记录
  const { dir, transcript, env } = setup([user('把标题改大'), ...edit('/p/web/index.html'), said(ended('改好并在真实页面上验过'))]);
  try {
    const out = run({ session_id: 's-c', transcript_path: transcript }, env);
    assert.equal(out?.decision, 'block');
    assert.match(out.reason, /agent-kit#305/);
    assert.equal(run({ session_id: 's-c', transcript_path: transcript, stop_hook_active: true }, env), null, '补过一次就放行');
    assert.deepEqual(logged(dir).map(l => l.verdict), ['block:no-change-list']);
    assert.ok(!JSON.stringify(logged(dir)).includes('index.html'), '记录里不写文件名');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('「本轮改动：」标签要独占一行且有内容（AK305-P1-02）', () => {
  assert.equal(hasChangeList('本轮改动：'), false);
  assert.equal(hasChangeList('**本轮改动：**'), false, '空的加粗标签不算');
  assert.equal(hasChangeList('**本轮改动**：'), false);
  assert.equal(hasChangeList('- **本轮改动：** 。'), false, '只有标点不算');
  assert.equal(hasChangeList('正文里只提到「本轮改动：」这一行。'), false, '不在行首不算');
  assert.equal(hasChangeList('我会补上本轮改动：标题改大'), false);
  assert.equal(hasChangeList('**本轮改动**：标题改大'), true);
  assert.equal(hasChangeList('**本轮改动：** 标题改大'), true);
  assert.equal(hasChangeList('前文\n- 本轮改动：标题改大，其余没动\n后文'), true, '列表项');
  assert.equal(hasChangeList('> 1. 本轮改动: 新做，无原稿'), true, '引用、编号、半角冒号');
});

test('两条同时命中：合成一次拦截，写明一起办；怪参数不抛错、不吃掉另一条（AK305-P1-01、P2-03）', () => {
  const both = setup([user('改一下'), ...edit('/p/A.tsx'), said(ended('页面改好了，线上未验证。'))]);
  try {
    const out = run({ session_id: 's-r', transcript_path: both.transcript }, both.env);
    assert.match(out.reason, /agent-kit#254[\s\S]*agent-kit#305[\s\S]*一起办完，合成一段补发/);
    assert.deepEqual(logged(both.dir).map(l => l.verdict), ['block:ended-unfinished', 'block:no-change-list']);
  } finally {
    fs.rmSync(both.dir, { recursive: true, force: true });
  }
  const odd = { file_path: { toString: 1 }, slug: { toString: 1 }, command: { toString: 1 } };
  const weird = [used('mcp__x__y', odd, 'o1'), result('o1'), used('Edit', odd, 'o2'), result('o2'), used('Bash', odd, 'o3'), result('o3')];
  assert.deepEqual(editedDrafts(lastTurn(lines([user('x'), ...weird]))), []);
  const { dir, transcript, env } = setup([user('x'), ...weird, said(ended('线上未验证。'))]);
  try {
    assert.match(run({ session_id: 's-o', transcript_path: transcript }, { ...env, AGENT_KIT_NO_LOG: '1' })?.reason, /agent-kit#254/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('飞书命令在命令替换或嵌套 shell 里执行也要认（AK305-P1-03）', () => {
  const acts = command => [...larkDocsActions(command)].sort();
  const U = 'lark-cli docs +update --doc abc --mode replace';
  const C = 'lark-cli docs +create --title t';
  // 会执行的
  assert.deepEqual(acts(U), ['+update']);
  assert.deepEqual(acts(`out=$(${U})`), ['+update'], '命令替换');
  assert.deepEqual(acts(`out="$(${U})"`), ['+update'], '双引号里的命令替换照样展开');
  assert.deepEqual(acts(`out=\`${U}\``), ['+update'], '反引号');
  assert.deepEqual(acts(`bash -c '${U}'`), ['+update'], 'bash -c');
  assert.deepEqual(acts(`zsh -lc "${U}"`), ['+update'], '合写的 -lc');
  assert.deepEqual(acts(`echo "$(echo "$(${U})")"`), ['+update'], '嵌套两层');
  assert.deepEqual(acts(`bash -c 'x=$(${U}); echo $x'`), ['+update'], 'shell 脚本里再套命令替换');
  assert.deepEqual(acts(`doc=$(${C}); ${U}`), ['+create', '+update'], '新建和更新同一口径');
  assert.deepEqual(acts(`cd /p && D=abc ${U}`), ['+update']);
  // 不会执行的
  assert.deepEqual(acts("printf 'lark-cli docs +update'"), [], '只是打印');
  assert.deepEqual(acts(`echo '$(${U})'`), [], '单引号里的命令替换不展开');
  assert.deepEqual(acts(`cat <<EOF\n${U}\nEOF`), [], '普通 heredoc 正文');
  assert.deepEqual(acts('lark-cli docs +update --help'), [], '只看帮助');
  assert.deepEqual(acts(`out=$(lark-cli docs +update -h)`), [], '命令替换里只看帮助');
  assert.deepEqual(acts('echo $((1 + 2))'), [], '算术展开不是命令替换');
  assert.deepEqual(acts('echo "$(lark-cli docs +fetch'), ['+fetch'], '括号没配上也不抛错');
  assert.deepEqual(substitutions("a $(b $(c)) 'x $(d)' `e`"), ['b $(c)', 'e']);
  // 接到钩子的判断上：审查复现的那张表
  const turnOf = command => lastTurn(lines([user('x'), used('Bash', { command }, 'b'), result('b')]));
  assert.deepEqual(editedDrafts(turnOf(`out=$(${U})`)), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(`out="$(${U})"`)), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(`bash -c '${U}'`)), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(`doc=$(${C}); ${U}`)), [], '本轮新建过就整类不查');
  assert.deepEqual(editedDrafts(turnOf("printf 'lark-cli docs +update'")), []);
});
