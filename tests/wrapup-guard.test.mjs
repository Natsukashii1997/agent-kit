import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { asksReply, asksReplyBeyondStart, basisProblem, closing, hasWrapTool, judge, lastTurn, ledgerEntries, LEDGER_FILE, LOG_FILE, OFF_FILE, run } from '../hooks/wrapup-guard.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'wrapup-guard.mjs');
const WRAP = 'mcp__ccd_turn__wrap_up';
const START = 'mcp__ccd_session__start_session';

// 桌面应用会话开头的提示词快照里带着 wrap_up 的定义
const snapshot = { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: ['…'], tools: [{ name: 'mcp__ccd_turn__update_plan' }, { name: WRAP }] } };
const user = (content, extra = {}) => ({ type: 'user', entrypoint: 'claude-desktop', message: { content }, ...extra });
const said = (text, id = 'm-text') => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
const used = (name, input = {}, id = `u-${name}`) => ({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
const result = (id = 'u-x', isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: isError }] } });
const close = (status, next = '回复「合并」') => `正文\n\n**本次完成**：x\n**当前状态**：〔${status}〕y\n**下一步**：${next}`;
const buttons = (actions = [{ label: '合并' }]) => used(WRAP, { recap: 'r', ask: '合并吗？', actions }, 'u-wrap');
const lines = records => records.map(r => JSON.stringify(r));
const verdict = (records, opts = {}) => {
  const ls = lines(opts.snapshot === false ? records : [snapshot, ...records]);
  return judge(lastTurn(ls), { capable: hasWrapTool(ls), ...opts }).verdict;
};

test('〔等你决定〕没调 wrap_up：要补', () => {
  assert.equal(verdict([user('合并吗'), said(close('等你决定'))]), 'block');
});

test('wrap_up 要有 ask 和 1–2 个按钮才算（#151-P1-01）', () => {
  const v = input => verdict([user('x'), used(WRAP, input, 'u-wrap'), result('u-wrap'), said(close('等你决定'))]);
  assert.equal(v({ recap: 'r' }), 'block', '没有 ask');
  assert.equal(v({ recap: 'r', ask: '合并吗？' }), 'block', '有 ask 没有 actions');
  assert.equal(v({ recap: 'r', ask: '合并吗？', actions: [] }), 'block', 'actions 是空数组');
  assert.equal(v({ recap: 'r', ask: '合并吗？', actions: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] }), 'block', '超过两个按钮');
  assert.equal(v({ recap: 'r', ask: '合并吗？', actions: [{ label: '  ' }] }), 'block', '按钮没有文字');
  assert.equal(v({ recap: 'r', ask: '合并吗？', actions: [{ label: '合并' }] }), 'pass:has-buttons');
  assert.equal(v({ recap: 'r', ask: '开 PR 吗？', actions: [{ action: 'create_pr' }, { label: '先不开' }] }), 'pass:has-buttons', '应用动作没有文字也算');
  assert.equal(v({ recap: 'r', ask: '合并吗？', actions: JSON.stringify([{ label: '合并' }]) }), 'pass:has-buttons', 'actions 以字符串传入');
});

test('wrap_up 要调用成功才算：报错或没有工具结果都要补（第 2 轮 #151-P1-01）', () => {
  assert.equal(verdict([user('x'), buttons(), result('u-wrap'), said(close('等你决定'))]), 'pass:has-buttons');
  assert.equal(verdict([user('x'), buttons(), result('u-wrap', true), said(close('等你决定'))]), 'block', '工具报错');
  assert.equal(verdict([user('x'), buttons(), said(close('等你决定'))]), 'block', '没有工具结果');
});

test('〔等你操作〕〔受阻〕：写了回话才要按钮；否定说法、长回话（#151-P2-02）', () => {
  assert.equal(verdict([user('x'), said(close('等你操作', '在 chrome://extensions 点刷新，然后回我「已刷新」'))]), 'block');
  assert.equal(verdict([user('x'), said(close('受阻', '回复「先不做」'))]), 'block');
  assert.equal(verdict([user('x'), said(close('等你操作', '开完回我一句「权限开好了」，我重跑自测'))]), 'block', '「回我一句」也认（续审 #151-P2-02）');
  assert.equal(verdict([user('x'), said(close('等你操作', '跑完把最后十几行拍照发我'))]), 'pass:not-needed');
  assert.equal(verdict([user('x'), said(close('受阻', '等 GitHub 恢复后我再推'))]), 'pass:not-needed');
  assert.equal(verdict([user('x'), said(close('等你操作', '在终端跑完就行，不用回复「好了」'))]), 'pass:not-needed', '否定说法不算');
  for (const n of ['不要回复「X」', '不用回一句「X」', '不要再回复「X」', '不必再回我「X」', '无需你回复「X」', '不需要再回复「X」', '跑完别回复「好了」',
    '不要在这个会话回复「X」', '不想回复「X」', '不希望你在这里回复「X」', '无须回复「X」', '不要回复我「X」', '不用回我一句「X」', '不用回复：「好了」', '回它「可以换」', '回协调会话一句「先不换」', '不要回我一个「X」', '回信说「通过」', '回到首页「设置」里看', '回 #368「修完不再审」', '不用回到这里说一声「好了」'])
    assert.equal(asksReply(n), false, n);
  for (const n of ['回复「合并」', '我推荐回复「先做班主任版」', '都不做就回复「先不做」', '到别的地方看完后回复「看过了」', '不用等我，你回复「开始」就行',
    '不是不要回复「X」，是要你现在回', '跑完不用截图。回复「已跑完」', '不要回复「A」；要合并就回复「合并」',
    '别忘了回复「X」', '别忘了回我「X」', '分别回复「X」', '不要回复「A」；别忘了回复「B」', '不要忘了回复「X」', '看完区别再回复「X」',
    '请回复我「X」', '请回我一句「X」', '回复我一句「X」', '回一句话「X」', '回个「X」', '回我一声「X」', '不要回复「A」；请回复我「B」', '开完回我一句「权限开好了」', '你看完回我一句：「已经回了」', '回复：「合并」',
    '回我一个「X」', '开完回我一个「权限开好了」', '回我一下「X」', '回我一条「X」', '回复一下「X」', '回我一段「X」',
    '回（比如「合并」）', '回一句（例如「先不做」）', '回复（可以写「都按推荐」）',
    '收到通知后，回到这里说一声「上游回了」', '回来跟我说一声「好了」', '回到本会话说「已刷新」', '回复：定了就回「定 B′」'])
    assert.equal(asksReply(n), true, n);
  const long = '同意按第二种做法改，P1 两条都按修法返修，改完不再送审，直接交 Hermes 合并并装机，装完把截图发我看一眼';
  assert.ok(long.length > 40);
  assert.equal(verdict([user('x'), said(close('等你操作', `回复「${long}」`))]), 'block', '回话超过 40 字也认');
});

test('〔后台进行中〕〔已结束〕和没写收尾：不管', () => {
  assert.equal(verdict([user('x'), said(close('后台进行中', '回复「好」'))]), 'pass:not-needed');
  assert.equal(verdict([user('x'), said(close('已结束', '本任务已结束，下一步无需任何动作。'))]), 'pass:not-needed');
  assert.equal(verdict([user('x'), said('好的，改完了。')]), 'pass:no-status');
  assert.equal(verdict([user('x'), said('**当前状态**：〔差不多了〕\n**下一步**：回复「好」')]), 'pass:no-status', '不是五个状态词之一');
});

test('只认最后一个收尾状态：正文里引用的不算（#151-P2-01）', () => {
  const quoted = `上一轮写的是 **当前状态**：〔已结束〕\n\n${close('等你决定')}`;
  assert.equal(verdict([user('x'), said(quoted)]), 'block', '正文引用了〔已结束〕，实际收尾是〔等你决定〕');
  const reverse = `子会话写的是 **当前状态**：〔等你决定〕\n\n${close('已结束', '本任务已结束，下一步无需任何动作。')}`;
  assert.equal(verdict([user('x'), said(reverse)]), 'pass:not-needed', '正文引用了〔等你决定〕，实际收尾是〔已结束〕');
  assert.deepEqual(closing(quoted), { status: '等你决定', next: '回复「合并」' });
});

test('只看最后一条消息：中间消息的收尾不拿来判断（#151-P2-01）', () => {
  assert.equal(verdict([user('x'), said(close('等你决定'), 'a1'), said('补一句说明，没有收尾', 'a2')]), 'pass:no-status');
  const turn = lastTurn(lines([snapshot, user('x'), said(close('等你决定'))]));
  assert.equal(judge(turn, { lastMessage: '最后一条没有收尾' }).verdict, 'pass:no-status', 'last_assistant_message 优先，不往前找');
  assert.equal(judge(lastTurn(lines([user('x'), said('中间的话')])), { lastMessage: close('等你决定') }).verdict, 'block');
});

test('只看本轮：上一轮带过按钮，这一轮没带，照样要补', () => {
  const prev = [user('a'), buttons(), result('u-wrap'), said(close('等你决定'), 'p2')];
  assert.equal(verdict([...prev, user('b'), said(close('等你决定'), 'n1')]), 'block');
});

test('纯图片、纯附件也开一轮，工具结果不开（#151-P1-02）', () => {
  const prev = [user('a'), buttons(), result('u-wrap'), said(close('等你决定'), 'p2')];
  const image = user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
  const file = user([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }]);
  assert.equal(verdict([...prev, image, said(close('等你决定'), 'n1')]), 'block', '只发图片');
  assert.equal(verdict([...prev, file, said(close('等你决定'), 'n1')]), 'block', '只发附件');
  assert.equal(verdict([user('a'), buttons(), result('u-wrap'), said(close('等你决定'), 'n1')]), 'pass:has-buttons', '工具结果不切开本轮');
});

test('子会话回报、驿窗转话开头的轮也算一轮（零工具轮最常漏）', () => {
  const report = user('<system-reminder>\nThe session "x" you started finished a turn…</system-reminder>');
  assert.equal(verdict([user('a'), said('前一轮'), report, said(close('等你决定', '你回复「先不做」，主线到此收住'))]), 'block');
  const relayed = user('The agent-hud plugin sent a message:\n都按推荐');
  assert.equal(verdict([relayed, said(close('等你决定'))]), 'block');
});

test('要去别的会话回话的：本会话不放按钮（#151-P1-03）', () => {
  const next = '到 [托管单接手会话](#local_e96b10a3-2c64-4fae-b133-726914ae5954) 回「修完再送审」';
  assert.equal(verdict([user('x'), said(close('等你决定', next))]), 'pass:other-session');
  assert.equal(verdict([user('x'), said(close('等你操作', '去新协调会话 `local_6ac33625` 回「380 直接合」'))]), 'pass:other-session');
});

test('交接卡：待点击的卡成功创建才放行；自动启动失败后的退路（#151-P2-04，2026-12-02）', () => {
  const card = used(START, { title: '【交接】驿窗｜收尾', initiation: 'own_initiative' }, 'u-card');
  const next = '回复「开始」';
  assert.equal(verdict([user('x'), card, result('u-card'), said(close('等你操作', next))]), 'pass:handoff-card');
  assert.equal(verdict([user('x'), card, result('u-card', true), said(close('等你操作', next))]), 'block', '工具报错，卡没出来');
  assert.equal(verdict([user('x'), card, said(close('等你操作', next))]), 'block', '没有工具结果');
  const other = used(START, { title: '驿窗｜新任务' }, 'u-other');
  assert.equal(verdict([user('x'), other, result('u-other'), said(close('等你决定'))]), 'block', '不是【交接】卡');
});

test('待点击的交接卡只豁免「开始」的按钮：别的要回的事仍要按钮框（2026-12-02）', () => {
  const card = used(START, { title: '【交接】驿窗｜收尾', initiation: 'own_initiative' }, 'u-card');
  assert.equal(asksReplyBeyondStart('回复「开始」'), false);
  assert.equal(asksReplyBeyondStart('回复「开始」或「你自己启动」'), false);
  assert.equal(asksReplyBeyondStart('回复「开始」；另外 PR #12 要不要合并，回复「合并」'), true);
  assert.equal(verdict([user('x'), card, result('u-card'), said(close('等你决定', '回复「开始」；另外 PR #12 要不要合并，回复「合并」'))]), 'block', '卡不能替代别的批准按钮');
  assert.equal(verdict([user('x'), card, result('u-card'), buttons(), result('u-wrap'), said(close('等你决定', '回复「开始」；另外回复「合并」'))]), 'pass:has-buttons');
  assert.equal(verdict([user('x'), card, result('u-card', true), said(close('受阻', '回复「开始」'))]), 'block', '出卡也失败：不放行，要按实际结果带按钮框');
  // 退路只在〔等你操作〕且只要求回「开始」时放行；〔等你决定〕、〔受阻〕、并列回话都不放行
  assert.equal(verdict([user('x'), card, result('u-card'), said(close('等你决定', '回复「开始」'))]), 'block', '〔等你决定〕不放行');
  assert.equal(verdict([user('x'), card, result('u-card'), said(close('受阻', '回复「开始」'))]), 'block', '〔受阻〕不放行');
  assert.equal(asksReplyBeyondStart('回复『开始』或『合并』'), true, '并列写法');
  assert.equal(asksReplyBeyondStart('回复「开始」或「你自己启动」'), false);
  assert.equal(verdict([user('x'), card, result('u-card'), said(close('等你操作', '回复『开始』或『合并』'))]), 'block', '并列回话不放行');
  assert.equal(verdict([user('x'), card, result('u-card'), said(close('等你操作', '回复『开始』'))]), 'pass:handoff-card');
});

test('交接会话已自己启动（user_asked）不是待点击的卡：不代替要常浩回话的按钮框（2026-12-02）', () => {
  const started = used(START, { title: '【交接】驿窗｜收尾', initiation: 'user_asked' }, 'u-card');
  const tail = '另有一件事要他定，回复「合并」';
  assert.equal(verdict([user('x'), started, result('u-card'), said(close('等你决定', tail))]), 'block', '同轮另有要回话的事，没带按钮框');
  assert.equal(verdict([user('x'), started, result('u-card'), buttons(), result('u-wrap'), said(close('等你决定', tail))]), 'pass:has-buttons');
  assert.equal(verdict([user('x'), started, result('u-card'), said(close('后台进行中', '新会话已自动启动，接着做收尾'))]), 'pass:not-needed', '只启动了新会话、没有要他回的事：不拦');
});

test('会话里没有 wrap_up：放行，即使继承了 claude-desktop 入口（#151-P2-05）', () => {
  const records = [user('x', { entrypoint: 'claude-desktop' }), said(close('等你决定'))];
  assert.equal(verdict(records, { snapshot: false }), 'pass:no-wrap-tool');
  assert.equal(verdict([used('mcp__ccd_turn__update_plan', {}, 'u-plan'), ...records], { snapshot: false }), 'pass:no-wrap-tool', '只调用过同族别的工具不算（第 2 轮 #151-P2-05）');
  assert.equal(verdict([used(WRAP, { recap: 'r' }, 'u-old'), result('u-old'), ...records], { snapshot: false }), 'block', '调用过 wrap_up 本身就算有');
  assert.equal(hasWrapTool(lines([user(`常浩贴的一段话里提到 ${WRAP}`)])), false, '只是正文里提到工具名不算');
  const mention = { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: [`此环境不可用 ${WRAP}`], tools: [{ name: 'Bash' }] } };
  assert.equal(hasWrapTool(lines([mention])), false, '快照正文提到工具名、工具列表里没有它：不算（第 3 轮 #151-P2-05）');
  assert.equal(hasWrapTool(lines([{ type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: [WRAP] } }])), false, '快照没有工具列表：不算');
  assert.equal(hasWrapTool(lines([snapshot])), true, '工具列表里有 wrap_up 的定义');
});

test('找不到本轮开头：记为 indeterminate，不当成正常放行（#151-P2-03）', () => {
  assert.equal(judge(null, { lastMessage: close('等你决定') }).verdict, 'pass:indeterminate');
});

test('同一条消息分块重复写进记录：只算一次，不影响判断', () => {
  const w = buttons();
  assert.equal(verdict([user('x'), w, w, result('u-wrap'), said(close('等你决定'))]), 'pass:has-buttons');
});

test('同一次回复里并行两个工具调用：各写一行、共用 message.id、序号都是 0，两个都要算', () => {
  // 真实记录长这样：Claude Code 把同一次回复的每个内容块各写一行（会话 8ea5dcae 17:09:20 被误拦）
  const block = (uuid, x) => ({ type: 'assistant', uuid, message: { id: 'm-same', content: [x] } });
  const bash = block('a1', { type: 'tool_use', id: 'u-bash', name: 'Bash', input: { command: 'ls' } });
  const wrap = block('a2', { type: 'tool_use', id: 'u-wrap', name: WRAP, input: { recap: 'r', ask: '合并吗？', actions: [{ label: '合并' }] } });
  assert.equal(verdict([user('x'), bash, wrap, result('u-bash'), result('u-wrap'), said(close('等你决定'))]), 'pass:has-buttons');
  // 同一次回复里两段文字（各一行、序号都是 0）：最后那段才是收尾
  const t1 = block('t1', { type: 'text', text: '先说一句' });
  const t2 = block('t2', { type: 'text', text: close('等你决定') });
  const turn = lastTurn(lines([snapshot, user('x'), t1, t2]));
  assert.deepEqual(turn.texts, ['先说一句', close('等你决定')]);
});

test('去重的边界：同一行重写、单行多块、没有 uuid、工具缺 id（#158-R2）', () => {
  const rec = (x, extra = {}) => ({ type: 'assistant', message: { id: 'm-same', content: Array.isArray(x) ? x : [x] }, ...extra });
  const turnOf = records => lastTurn(lines([snapshot, user('x'), ...records]));
  const text = t => ({ type: 'text', text: t });
  // 同一行（同一 uuid）写了两遍：文字只算一次
  const once = rec(text('收尾'), { uuid: 'a1' });
  assert.deepEqual(turnOf([once, once]).texts, ['收尾']);
  // 单行多块：按序号区分，两块都留
  assert.deepEqual(turnOf([rec([text('一'), text('二')], { uuid: 'a1' })]).texts, ['一', '二']);
  // 没有 uuid、分行写、共用 message.id、序号都是 0：不同的块都留，最后一段仍是收尾
  const split = turnOf([rec(text('正文')), rec(text(close('等你决定')))]);
  assert.deepEqual(split.texts, ['正文', close('等你决定')]);
  // 没有 uuid、同一行一字不差写了两遍：只算一次
  assert.deepEqual(turnOf([rec(text('收尾')), rec(text('收尾'))]).texts, ['收尾']);
  // 工具调用缺 id、没有 uuid、分行写：两个都留
  const noId = name => rec({ type: 'tool_use', name, input: {} });
  assert.deepEqual(turnOf([noId('Bash'), noId(WRAP)]).tools.map(t => t.name), ['Bash', WRAP]);
});

function setup(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-wrapup-test-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, lines([snapshot, ...records]).join('\n'));
  return { dir, transcript, env: { ...process.env, AGENT_KIT_STATE_DIR: dir } };
}

test('整个钩子：要补时输出 block 和补法，记一行；stop_hook_active 时放行', () => {
  const { dir, transcript, env } = setup([user('合并吗'), said(close('等你决定'))]);
  const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's-1', transcript_path: transcript }), encoding: 'utf8', env });
  assert.equal(out.status, 0);
  const res = JSON.parse(out.stdout);
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /mcp__ccd_turn__wrap_up/);
  assert.match(res.reason, /收尾三项/);
  const logged = fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(logged.map(l => [l.session, l.status, l.verdict]), [['s-1', '等你决定', 'block:no-buttons-no-basis']]);
  assert.ok(!JSON.stringify(logged).includes('正文'), '记录不写正文');

  const again = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's-1', transcript_path: transcript, stop_hook_active: true }), encoding: 'utf8', env });
  assert.equal(again.status, 0);
  assert.equal(again.stdout, '', '补过一次就不再拦');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('本轮很长（超过 16MB）：整份读，开头不丢（#151-P2-03）', () => {
  const big = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u-big', content: 'x'.repeat(1024 * 1024) }] } };
  const { dir, transcript, env } = setup([user('跑个大的'), ...Array.from({ length: 17 }, () => big), said(close('等你决定'))]);
  assert.ok(fs.statSync(transcript).size > 16 * 1024 * 1024);
  assert.equal(run({ session_id: 's-big', transcript_path: transcript }, { ...env, AGENT_KIT_NO_LOG: '1' })?.decision, 'block');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关掉开关、记录读不到、输入坏了：都静默放行', () => {
  const { dir, transcript, env } = setup([user('x'), said(close('等你决定'))]);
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

test('问你的依据（#211）：类别要在名单里，依据要能核对；锁定内容要日期和登记项名字并对得上登记表，品味要标明的预览链接', () => {
  assert.match(basisProblem('回复「合并」'), /没有「问你的依据/);
  assert.match(basisProblem('回复「合并」。问你的依据：技术选型｜两种写法都行'), /不在名单里/);
  assert.match(basisProblem('回复「删」。问你的依据：硬清单｜删'), /依据太短/);
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜侧栏按钮的说法'), /日期/);
  assert.match(basisProblem('回复「方案 A」。问你的依据：品味｜三版你挑一个'), /预览：链接/);
  assert.match(basisProblem('回复「方案 A」。问你的依据：品味｜参考了 https://example.com/blog 的做法'), /预览：链接/, '不相干的链接不算预览');
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜2026-11-04 侧栏按钮的说法'), /登记项名字/, '只有日期、没有登记项名字');
  const decided = '| 日期 | 定了什么 |\n| 2026-11-04 | 侧栏按钮的说法：「回这句话」 |\n| 2026-11-09 | 首页空状态 |';
  assert.equal(basisProblem('回复「改」。问你的依据：锁定内容｜2026-11-04「侧栏按钮的说法」', { decided }), 'ok');
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜2026-11-05「侧栏按钮的说法」', { decided }), /找不到 2026-11-05 且含「侧栏按钮的说法」/, '日期对不上登记表');
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜2026-11-04「首页空状态」', { decided }), /找不到/, '名字和日期不在同一行');
  assert.equal(basisProblem('回复「改」。问你的依据：锁定内容｜未登记，2026-11-20 你在对话里定的「导出只留 PDF」', { decided }), 'ok');
  // 第 3 轮（AK215-P2-02）：登记表里明明有的不能写「未登记」；「未登记」要写在哪定的；登记表读不出不能当成没有
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜未登记，2026-12-02「侧栏按钮的说法」在对话里定的', { decided }), /不能写「未登记」/);
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜未登记，2026-11-20「导出只留 PDF」', { decided }), /要写在哪定的/);
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜2026-11-04「侧栏按钮的说法」', { decided: false }), /读不出，没法核对/);
  // 第 4 轮：英文来源词整词匹配，preview 里的 pr、currently 里的 current 不算来源
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜未登记，2026-12-02「导出只留 PDF」，我在 preview 页面里看到的', { decided }), /要写在哪定的/);
  assert.match(basisProblem('回复「改」。问你的依据：锁定内容｜未登记，2026-12-02「导出只留 PDF」，currently in use', { decided }), /要写在哪定的/);
  for (const src of ['PR #12 里定的', '见 issue 里的结论', 'CURRENT.md 主线里写着', 'Vault 笔记里记的', '你在邮件里定的', '在agent-kit的PR里定的'])
    assert.equal(basisProblem(`回复「改」。问你的依据：锁定内容｜未登记，2026-12-02「导出只留 PDF」，${src}`, { decided }), 'ok', src);
  assert.equal(basisProblem('回复「删」。问你的依据：硬清单｜删除 niuma-home 线上库里 2025 年的日报记录'), 'ok');
  assert.equal(basisProblem('回复「改」。问你的依据：锁定内容｜2026-11-04「侧栏按钮的说法」'), 'ok', '项目没有登记表时只查写法');
  assert.equal(basisProblem('回复「方案 A」。问你的依据：品味｜预览：https://claude.ai/artifact/abc'), 'ok');
  assert.equal(basisProblem('回复「方案 A」。问你的依据：品味｜三张飞书卡片已私发'), 'ok');
  assert.equal(basisProblem('回复「已登录」。**问你的依据**：本人操作｜登录飞书开放平台后台'), 'ok');
});

test('整个钩子（#211）：带了按钮框但没有依据也拦一次；依据合格放行', () => {
  const withButtons = next => [user('x'), buttons(), result('u-wrap'), said(close('等你决定', next))];
  const go = records => {
    const { dir, transcript, env } = setup(records);
    const res = run({ session_id: 's-b', transcript_path: transcript }, env);
    const logged = fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l).verdict);
    fs.rmSync(dir, { recursive: true, force: true });
    return { res, logged };
  };
  const bare = go(withButtons('回复「合并」'));
  assert.equal(bare.res.decision, 'block');
  assert.match(bare.res.reason, /代你定：做了什么｜因为：为什么｜撤回：怎么撤/);
  assert.match(bare.res.reason, /缺依据不等于可以直接做/);
  assert.match(bare.res.reason, /五条里有一条答不上来：不做这个动作/);
  assert.deepEqual(bare.logged, ['block:no-basis']);
  const ok = go(withButtons('回复「删」。问你的依据：硬清单｜删除线上库里 2025 年的日报记录'));
  assert.deepEqual([ok.res, ok.logged], [null, ['pass:has-buttons']]);
  const noAsk = go([user('x'), said(close('后台进行中', '我接着做'))]);
  assert.deepEqual([noAsk.res, noAsk.logged], [null, ['pass:not-needed']]);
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
  fs.writeFileSync(transcript, lines([snapshot, ...after]).join('\n'));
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
    fs.writeFileSync(transcript, [snapshot, ...records].map(r => JSON.stringify(r)).join('\n'));
    run({ session_id: 's-t', cwd: '/w/proj', transcript_path: transcript, ...extra }, env);
  };
  stop(first);
  stop(replay, { stop_hook_active: true });
  stop(later);
  const rows = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => r.turn), ['turn-1', 'turn-2']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('〔已结束〕却在「本次完成」里自认没做完：拦一次（#254）', async () => {
  const { unfinishedClaim, endedReason } = await import('../hooks/wrapup-guard.mjs');
  const ended = done => `正文\n\n**本次完成**：${done}\n**当前状态**：〔已结束〕都做完了\n**下一步**：本任务已结束，下一步无需任何动作。`;
  assert.equal(unfinishedClaim(ended('页面改好了，线上页面因要登录未验证。')), '未验证');
  assert.equal(unfinishedClaim(ended('报告发了，三处和规范不一致没修。')), '没修');
  assert.equal(unfinishedClaim(ended('改好并在真实页面上验过。')), null);
  assert.equal(unfinishedClaim(`**本次完成**：x 未验证\n**当前状态**：〔等你操作〕请你验收\n**下一步**：回复「验收」`), null, '状态词如实写了就不拦');
  assert.equal(unfinishedClaim(`**本次完成**：都验过\n**当前状态**：〔已结束〕x\n**下一步**：以后有空再看未验证的旧页面`), null, '只看「本次完成」那段');
  assert.match(endedReason('未验证'), /〔已结束〕= 交代的事全部做完、验证过/);
  // 中文否定、引用、已解决的说法不拦；自然说法要认出来（#255 P2-02）
  assert.equal(unfinishedClaim(ended('历史未验证项已经全部补验，没有未验证的内容。')), null);
  assert.equal(unfinishedClaim(ended('已修复之前报告中标记为「未验证」的问题，并在真实页面上验过。')), null);
  assert.equal(unfinishedClaim(ended('补齐之前没来得及做的测试，现已全部通过。')), null);
  assert.equal(unfinishedClaim(ended('相关页面还没有验证。')), '还没有验证');
  assert.equal(unfinishedClaim(ended('导出功能尚未修。')), '尚未修');
  assert.equal(unfinishedClaim(ended('本地已验证，线上未验证。')), '未验证', '逗号隔开的另一句照样认');
  assert.equal(unfinishedClaim(ended('本地已验证但线上未验证。')), '未验证', '转折词隔开的照样认（#255 审查 P2-02 第 2 轮）');
  assert.equal(unfinishedClaim(ended('现已发现线上仍未验证。')), '未验证', '「现已」不代表已解决');
  assert.equal(unfinishedClaim(ended('页面改好了，不过导出还没有验证。')), '还没有验证');
  // 并列：一件事做完不能替另一件事销掉「未验证」（#255 审查 P2-02 第 3 轮）
  assert.equal(unfinishedClaim(ended('本地已验证并且线上未验证。')), '未验证');
  assert.equal(unfinishedClaim(ended('前端已修复同时后端还没有验证。')), '还没有验证');
  assert.equal(unfinishedClaim(ended('测试已经通过另外线上尚未验证。')), '尚未验证');
  const { dir, transcript, env } = setup([user('改个页面'), said(ended('线上未验证。'))]);
  try {
    assert.equal(run({ session_id: 's-e', transcript_path: transcript }, { ...env, AGENT_KIT_NO_LOG: '1' })?.decision, 'block');
    assert.equal(run({ session_id: 's-e', transcript_path: transcript, stop_hook_active: true }, { ...env, AGENT_KIT_NO_LOG: '1' }), null, '补过一次就放行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('改过界面文件或 Artifact 却没列「本轮改动」：拦一次（#305）', async () => {
  const { editedDrafts, missingChangeList, changeListReason } = await import('../hooks/wrapup-guard.mjs');
  const ended = (extra = '') => `正文\n${extra}\n**本次完成**：改好并在真实页面上验过\n**当前状态**：〔已结束〕都做完了\n**下一步**：本任务已结束，下一步无需任何动作。`;
  const turnOf = records => lastTurn(lines([snapshot, user('把标题改大'), ...records]));
  const edit = (file, id = 'u-edit', name = 'Edit') => [used(name, { file_path: file }, id), result(id)];
  const EDIT_ARTIFACT = 'mcp__claude-artifacts__edit_version';
  const PUBLISH = 'mcp__claude-artifacts__publish_version';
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
  const bash = (command, id) => [used('Bash', { command }, id), result(id)];
  assert.deepEqual(editedDrafts(turnOf(bash('D=abc; lark-cli docs +update --doc "$D" --mode replace', 'u-l'))), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(bash('lark-cli docs +fetch --doc abc', 'u-l'))), [], '只读飞书文档不算');
  assert.deepEqual(editedDrafts(turnOf([...bash('lark-cli docs +create --title t', 'u-lc'), ...bash('lark-cli docs +update --doc abc', 'u-lu')])), [], '本轮新建过飞书文档就整类不查');
  assert.deepEqual(editedDrafts(turnOf([used('Bash', { command: 'lark-cli docs +update --doc abc' }, 'u-le'), result('u-le', true)])), [], '命令失败不算');
  assert.deepEqual(editedDrafts(null), []);
  // 有没有列
  const turn = turnOf(edit('/p/web/index.html'));
  assert.deepEqual(missingChangeList(turn, ended()), ['index.html']);
  assert.equal(missingChangeList(turn, ended('本轮改动：标题字号 20 改 24，其余没动')), null);
  assert.equal(missingChangeList(turn, ended('**本轮改动**：标题字号 20 改 24')), null, '加粗的也认');
  assert.deepEqual(missingChangeList(turn, ended('本轮改动：')), ['index.html'], '只有标签没有内容不算');
  assert.equal(missingChangeList(turn, '改好了'), null, '没有收尾状态的不查');
  assert.match(changeListReason(['index.html', 'Artifact']), /本轮改过 index\.html、Artifact/);
  // 整个钩子：单独命中、补过放行、记录
  const { dir, transcript, env } = setup([user('把标题改大'), ...edit('/p/web/index.html'), said(ended())]);
  try {
    const out = run({ session_id: 's-c', transcript_path: transcript }, env);
    assert.equal(out?.decision, 'block');
    assert.match(out.reason, /agent-kit#305/);
    assert.equal(run({ session_id: 's-c', transcript_path: transcript, stop_hook_active: true }, env), null, '补过一次就放行');
    const logged = fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(logged.map(l => l.verdict), ['pass:not-needed', 'block:no-change-list'], '原有判断照记，另记一行改动清单');
    assert.ok(!JSON.stringify(logged).includes('index.html'), '记录里不写文件名');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('改动清单和别的拦截同时命中：并进同一次拦截，原有理由不丢（#305）', () => {
  const edit = [used('Edit', { file_path: '/p/web/index.html' }, 'u-edit'), result('u-edit')];
  const { dir, transcript, env } = setup([user('合并吗'), ...edit, said(close('等你决定'))]);
  try {
    const out = run({ session_id: 's-d', transcript_path: transcript }, { ...env, AGENT_KIT_NO_LOG: '1' });
    assert.equal(out?.decision, 'block');
    assert.match(out.reason, /问你的依据/, '原有的依据检查还在');
    assert.match(out.reason, /另外：wrapup-guard（agent-kit#305/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const listed = setup([user('合并吗'), ...edit, said(`本轮改动：标题改大，其余没动\n${close('等你决定')}`)]);
  try {
    const out = run({ session_id: 's-d', transcript_path: listed.transcript }, { ...listed.env, AGENT_KIT_NO_LOG: '1' });
    assert.doesNotMatch(out.reason, /#305/, '列了清单就只剩原有的拦截');
  } finally {
    fs.rmSync(listed.dir, { recursive: true, force: true });
  }
});

test('改动清单第 1 轮审查返修（#305）：标签要独占行且有内容；同时命中时两段要求能一起执行；异常输入不吃掉原结论', async () => {
  const { editedDrafts, hasChangeList, changeListReason } = await import('../hooks/wrapup-guard.mjs');
  // AK305-P1-02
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
  // AK305-P1-01：单独命中保留原行为；同时命中写明顺序，并收回「原样重发」
  assert.match(changeListReason(['a.tsx']), /把收尾三项原样重发/);
  const combined = changeListReason(['a.tsx'], { combined: true });
  assert.match(combined, /先把上面那条要求办完/);
  assert.match(combined, /以本条为准/);
  assert.doesNotMatch(combined, /把收尾三项原样重发/);
  const edit = [used('Edit', { file_path: '/p/A.tsx' }, 'u-edit'), result('u-edit')];
  const basis = '回复「合并」\n问你的依据：硬清单｜对外发消息，作用在客户群';
  const cases = [
    ['依据合格、缺按钮框和清单', said(close('等你决定', basis)), /agent-kit#150/],
    ['〔已结束〕却写着未验证、缺清单', said('正文\n\n**本次完成**：页面改好了，线上未验证。\n**当前状态**：〔已结束〕都做完了\n**下一步**：本任务已结束，下一步无需任何动作。'), /agent-kit#254/],
  ];
  for (const [name, last, original] of cases) {
    const { dir, transcript, env } = setup([user('改一下'), ...edit, last]);
    try {
      const out = run({ session_id: 's-r', transcript_path: transcript }, env);
      assert.equal(out?.decision, 'block', name);
      assert.match(out.reason, original, `${name}：原有理由还在`);
      assert.match(out.reason, /另外：wrapup-guard（agent-kit#305/, name);
      assert.match(out.reason, /先把上面那条要求办完/, name);
      assert.match(out.reason, /以本条为准/, name);
      const verdicts = fs.readFileSync(path.join(dir, LOG_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l).verdict);
      assert.equal(verdicts.length, 2, `${name}：原有记录一行，改动清单一行`);
      assert.equal(verdicts[1], 'block:no-change-list', name);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // AK305-P2-02：飞书命令按 shell 认
  const turnOf = records => lastTurn(lines([snapshot, user('x'), ...records]));
  const bash = (command, id) => [used('Bash', { command }, id), result(id)];
  assert.deepEqual(editedDrafts(turnOf(bash("printf 'lark-cli docs +update'", 'b1'))), [], '只是打印这几个字');
  assert.deepEqual(editedDrafts(turnOf(bash('cat <<EOF\nlark-cli docs +update --doc abc\nEOF', 'b2'))), [], 'heredoc 正文');
  assert.deepEqual(editedDrafts(turnOf(bash('lark-cli docs +update --help', 'b3'))), [], '只看帮助');
  assert.deepEqual(editedDrafts(turnOf([...bash('lark-cli docs +update --doc abc', 'b4'), ...bash('lark-cli docs +create --help', 'b5')])), ['飞书文档'], '看新建的帮助不算新建');
  assert.deepEqual(editedDrafts(turnOf(bash('cd /p && D=abc lark-cli docs +update --doc "$D"', 'b6'))), ['飞书文档'], '前面有 cd 和环境变量');
  // AK305-P3-01：不带 slug 的 edit_version 不算新建
  const EDIT_ARTIFACT = 'mcp__claude-artifacts__edit_version';
  assert.deepEqual(editedDrafts(turnOf([used(EDIT_ARTIFACT, {}, 'a1'), result('a1'), used(EDIT_ARTIFACT, { slug: 'abc' }, 'a2'), result('a2')])), ['Artifact']);
  // AK305-P2-03：别的工具带着奇怪的参数，不抛错，原有结论照常返回
  const odd = { file_path: { toString: 1 }, slug: { toString: 1 }, command: { toString: 1 } };
  assert.deepEqual(editedDrafts(turnOf([used('mcp__x__y', odd, 'o1'), result('o1'), used('Edit', odd, 'o2'), result('o2'), used('Bash', odd, 'o3'), result('o3')])), []);
  const { dir, transcript, env } = setup([user('合并吗'), used('Edit', odd, 'o2'), result('o2'), said(close('等你决定'))]);
  try {
    assert.match(run({ session_id: 's-o', transcript_path: transcript }, { ...env, AGENT_KIT_NO_LOG: '1' })?.reason, /问你的依据/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('飞书命令在命令替换或嵌套 shell 里执行也要认（AK305-P1-03）', async () => {
  const { editedDrafts, larkDocsActions, substitutions } = await import('../hooks/wrapup-guard.mjs');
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
  const turnOf = command => lastTurn(lines([snapshot, user('x'), used('Bash', { command }, 'b'), result('b')]));
  assert.deepEqual(editedDrafts(turnOf(`out=$(${U})`)), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(`out="$(${U})"`)), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(`bash -c '${U}'`)), ['飞书文档']);
  assert.deepEqual(editedDrafts(turnOf(`doc=$(${C}); ${U}`)), [], '本轮新建过就整类不查');
  assert.deepEqual(editedDrafts(turnOf("printf 'lark-cli docs +update'")), []);
});
