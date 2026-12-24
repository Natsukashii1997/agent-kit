import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isFollowUp, isReviewDispatch, parseVerdict, scopeText, verdictProblems } from '../hooks/review-gate.mjs';

const HOOK = fileURLToPath(new URL('../hooks/review-gate.mjs', import.meta.url));
const SHA = 'c08aa05d1847388acd55b64fb0242924520d9fd8';

function setup(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-review-gate-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'demo');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'x');
  git('checkout', '-q', '-b', 'claude/1-demo');
  const state = path.join(tmp, 'state');
  const run = (d, env = {}) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: 's1', cwd: repo, ...d }), encoding: 'utf8', env: { ...process.env, AGENT_KIT_STATE_DIR: state, AGENT_KIT_NO_LOG: '', HOME: tmp, ...env } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  const agent = (prompt, extra = {}) => run({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: '独立代码审查', prompt, subagent_type: 'general-purpose', ...extra } });
  const send = (to, message) => run({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to, summary: '复审', message } });
  // 审查方收工：transcript 里带着它收到的简报
  const stop = (id, briefs, last, active = false) => {
    const file = path.join(tmp, `agent-${id}.jsonl`);
    fs.writeFileSync(file, [].concat(briefs).map(b => JSON.stringify({ type: 'user', message: { role: 'user', content: b } })).join('\n'));
    return run({ hook_event_name: 'SubagentStop', agent_id: id, agent_transcript_path: file, last_assistant_message: last, stop_hook_active: active });
  };
  const rows = () => fs.readFileSync(path.join(state, 'review-gate', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  return { tmp, repo, state, run, agent, send, stop, rows };
}

const brief = '请审查 PR #12 的改动，只读，不改文件。受审提交 c08aa05，看 git diff main...HEAD。再独立找找新问题。';
const tail = (p0, p1, exit, next) => `意见正文\n受审版本：${SHA}\n未决：P0 ${p0}，P1 ${p1}\n审查出口：${exit}\n作者下一步：${next}`;
const PASS = tail(0, 0, '通过', '不再送审；P2/P3 写进 PR 遗留栏');
const BACK = tail(0, 2, '返修', '只修 P1-01、P1-02；P2/P3 写进 PR 遗留栏，不改代码');
const prompt = out => out.hookSpecificOutput.updatedInput.prompt;
const denied = out => (out?.hookSpecificOutput?.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null);

test('第 1 轮：简报原文保留，后面写进基线范围和收尾格式；不替用户放行权限', t => {
  const { agent, rows } = setup(t);
  const out = agent(brief);
  assert.ok(prompt(out).startsWith(brief));
  assert.match(prompt(out), /〔审查闸 rg-[0-9a-f]{8} 第 1 轮〕基线/);
  assert.match(prompt(out), /未决：P0 <条数>，P1 <条数>/);
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined, '改写简报不能顺带跳过权限确认');
  assert.equal(out.hookSpecificOutput.updatedInput.subagent_type, 'general-purpose', '别的参数原样带回');
  assert.deepEqual(rows().map(r => [r.ev, r.n, r.mode]), [['send', 1, '基线']]);
  assert.ok(!JSON.stringify(rows()).includes('独立找找'), '账本不记简报正文');
});

test('未决清零：同一个审查方、新派的审查方都不放行；写明新范围才放行，并重新从基线审', t => {
  const { agent, send, stop, rows } = setup(t);
  assert.equal(stop('a1', prompt(agent(brief)), PASS), null);
  assert.match(denied(send('a1', '第 2 轮复审：P2-01、P2-03 都改了，请核对。受审提交 1234abc')), /第 1 轮未决 P0 0、P1 0，已经收口/);
  assert.match(denied(agent('请复审 PR #12 的返修，只读。受审提交 1234abc')), /不再送审/);
  assert.match(denied(agent('请复审这个分支的返修，只读，看 git diff main...HEAD')), /不再送审/, '不写 PR 号，按分支也认得出');
  const next = agent('新范围：issue #15 加导出\n请审查 PR #12 新增的导出代码，只读。受审提交 1234abc');
  assert.match(prompt(next), /第 2 轮〕基线/);
  assert.deepEqual(rows().filter(r => r.ev === 'deny').map(r => r.why), ['cleared', 'cleared', 'cleared']);
});

test('还有未决 P1：下一轮收窄成复核，点名未决编号，盖过简报里「再找新问题」', t => {
  const { agent, send, stop } = setup(t);
  stop('a1', prompt(agent(brief)), BACK);
  const msg = send('a1', '第 2 轮复审，受审提交 1234abc。再独立找新问题，P2 也逐条核对。').hookSpecificOutput.updatedInput.message;
  assert.match(msg, /第 2 轮〕复核/);
  assert.match(msg, /上一轮未决的 P1-01、P1-02 修得对不对/);
  assert.match(msg, /不重新全面扫描.*不因为 P2\/P3 要求返修.*按这一条收窄/s);
  assert.match(msg, /冲突时以这一段为准/);
});

test('审查方没按格式收尾、或几行自相矛盾：打回一次，要求整份重发；第二次放行，不误记成通过', t => {
  const { agent, stop, rows } = setup(t);
  const b = prompt(agent(brief));
  const first = stop('a1', b, '看完了，建议合并前顺手改掉 P2。');
  assert.equal(first.decision, 'block');
  for (const x of ['受审版本', '未决', '审查出口', '作者下一步', '整份审查意见']) assert.ok(first.reason.includes(x), x);
  assert.match(stop('a1', b, tail(0, 0, '返修', '只修 P2-01')).reason, /未决都是 0，出口却是返修/);
  assert.match(stop('a1', b, tail(0, 1, '通过', '不再送审')).reason, /还有 1 条未决 P0\/P1，出口不能是通过/);
  assert.match(stop('a1', b, tail(0, 3, '返修', '只修 P1-01')).reason, /点名了 1 条 P0\/P1，未决写的是 3 条/);
  assert.equal(stop('a1', b, '还是没写', true), null);
  assert.equal(rows().at(-1).ev, 'unread');
  assert.match(prompt(agent('请复审 PR #12，只读，受审提交 1234abc')), /第 1 轮〕基线/, '没有结论就还算这一轮，不拦');
});

test('同一轮并行两个审查方：未决取并集，有一家报 P1 就不算清零', t => {
  const { agent, stop } = setup(t);
  const [a, b] = [prompt(agent(brief)), prompt(agent(brief))];
  assert.equal(a.match(/rg-[0-9a-f]{8}/)[0], b.match(/rg-[0-9a-f]{8}/)[0], '落在同一条链上');
  assert.match(b, /第 1 轮〕基线/);
  stop('a1', a, BACK);
  stop('a2', b, PASS);
  assert.match(prompt(agent('请复审 PR #12，只读，受审提交 1234abc')), /第 2 轮〕复核/);
});

test('一家清零后换另一家模型审同一版，不算重复送审；同一家再审照拦', t => {
  const { agent, stop } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  assert.equal(denied(agent('请让 Codex 只读审查 PR #12，受审提交 1234abc', { subagent_type: 'codex:codex-rescue' })), null);
  assert.ok(denied(agent('请复审 PR #12，只读，受审提交 1234abc')));
});

test('到轮数上限还有未决：不放行，交常浩定；上限读驿窗的设置，读不到按默认', t => {
  const { tmp, agent, send, stop } = setup(t);
  const cfg = path.join(tmp, 'Library/Application Support/app.postpane.mac/chatgpt');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'config.json'), '{"reviewLimit":3}');
  let b = prompt(agent(brief));
  for (let n = 2; n <= 3; n++) {
    stop('a1', b, BACK);
    b = send('a1', `第 ${n} 轮复审，受审提交 1234abc`).hookSpecificOutput.updatedInput.message;
    assert.match(b, new RegExp(`第 ${n} 轮〕复核`));
  }
  stop('a1', b, BACK);
  assert.match(denied(send('a1', '第 4 轮复审，受审提交 1234abc')), /3 轮上限，还有未决的 P1-01、P1-02。停下来交常浩定/);
});

test('不是派代码审查的一概不碰', t => {
  const { agent, send, run, state } = setup(t);
  for (const [description, p] of [
    ['查资料', '找出 tools/ 下谁调用了 readLog，只读，看 git log'],
    ['独立评审落地方案', '请独立评审这份方案，只读，不改文件。背景见 PR #12'],
    ['修第 1 轮审查意见', '按审查意见返修 PR #12 的代码，改完提交，受审提交 1234abc'],
    ['批 1：三项改动', '在仓库里完成已批准的改动，产出一个 PR，审查通过后再合并。只动点名的代码，不改文件名。基线 git diff main...HEAD'],
    ['任务二证据收集', '为全面审查收集证据，只读，不改文件。看 git log 和 PR #12 的代码'],
    ['核对数据', '复核 /tmp/9915ba14-1b87-476c/a.csv 里 20261222 那天的数，只读不改文件'],
  ]) assert.equal(agent(p, { description }), null, description);
  assert.equal(send('local_abc', '请安排审查 PR #12，受审提交 1234abc'), null, '发给别的会话的消息');
  assert.equal(run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git log' } }), null);
  assert.ok(!fs.existsSync(path.join(state, 'review-gate')));
});

test('简报以「先读 …/子agent须知.md」开头，不会把仓库认成规矩所在的那个', t => {
  const { tmp, repo, agent, rows } = setup(t);
  const kit = path.join(tmp, 'kit', 'docs');
  fs.mkdirSync(kit, { recursive: true });
  execFileSync('git', ['-C', path.join(tmp, 'kit'), 'init', '-q']);
  fs.writeFileSync(path.join(kit, '子agent须知.md'), 'x');
  agent(`先读 ${kit}/子agent须知.md。\n审查代码改动，只读，不改文件。工作区：${repo}，PR #12，git diff main...HEAD`);
  assert.deepEqual(rows()[0].keys, ['pr:demo#12', 'branch:demo:claude/1-demo']);
});

test('重发时不叠加程序加的那一段；简报自己引用了记号，后面的正文一个字不丢', t => {
  const { agent } = setup(t);
  const once = prompt(agent(brief));
  const twice = prompt(agent(once));
  assert.equal(twice.match(/这一段由程序加上/g).length, 1);
  const quoted = '上一轮是〔审查闸 rg-0123abcd 第 1 轮〕，结论附后。\n请审查 PR #12 的代码，只读。受审提交 c08aa05。\n重点看：并发写。';
  assert.ok(prompt(agent(quoted)).startsWith(quoted));
});

test('账本坏行、读不到审查记录、开了关闭开关，都放行', t => {
  const { tmp, state, agent, run } = setup(t);
  fs.mkdirSync(path.join(state, 'review-gate'), { recursive: true });
  fs.writeFileSync(path.join(state, 'review-gate', 'log.jsonl'), '{坏的\n\nnull\n{"ev":"send"}\n');
  assert.match(prompt(agent(brief)), /第 1 轮〕基线/);
  assert.equal(run({ hook_event_name: 'SubagentStop', agent_id: 'x', agent_transcript_path: path.join(tmp, '没有'), last_assistant_message: '' }), null);
  fs.writeFileSync(path.join(state, 'review-gate.off'), '');
  assert.equal(agent(brief), null);
});

test('照真实那次的走势重放：清零之后没有新要求的复审都拦，写明新要求的放行', t => {
  const { agent, send, stop } = setup(t);
  const p1 = [0, 0, 3, 1, 1, 1, 0]; // 各轮回信里的 P1 条数；第 3 轮前有新要求，写了新范围
  let b = prompt(agent(brief));
  const blocked = [];
  p1.forEach((c, i) => {
    const ids = Array.from({ length: c }, (_, k) => `P1-0${k + 1}`).join('、');
    stop('a1', b, c ? tail(0, c, '返修', `只修 ${ids}`) : PASS);
    const scope = i === 1 ? '新范围：知识库改成全自动\n' : '';
    const out = send('a1', `${scope}第 ${i + 2} 轮复审，受审提交 1234abc，逐条核对上一轮意见并查新问题`);
    if (denied(out)) blocked.push(i + 2);
    else b = out.hookSpecificOutput.updatedInput.message;
  });
  assert.deepEqual(blocked, [2, 8]);
});

test('认审查和读结论的几处边界', () => {
  assert.ok(isReviewDispatch({ title: 'Review PR', body: 'Review the change. Read-only: do not edit files. git diff main...HEAD' }));
  assert.ok(isReviewDispatch({ title: '独立复查插件改动', body: '请对一处改动做一次只读的代码审查，看 git diff' }));
  assert.ok(!isReviewDispatch({ title: '独立代码审查', body: '审查代码，只读，不改文件' }), '没有版本可对');
  assert.ok(isFollowUp('第 3 轮复审：只看差异'));
  assert.ok(!isFollowUp('把 P2-03 的复现脚本发我'));
  const v = parseVerdict(`**受审版本**：\`${SHA}\`\n**未决**：P0 0 条，P1 1 条\n**审查出口**：返修\n**作者下一步**：只修 P1-04`);
  assert.deepEqual([v.sha, v.p0, v.p1, v.exit, v.open], [SHA, 0, 1, '返修', ['P1-04']]);
  assert.deepEqual(verdictProblems(v), []);
  assert.match(scopeText({ chain: 'rg-00000000', n: 2, mode: '复核', open: ['P1-04'], from: SHA, head: SHA }), /git diff c08aa05d1847 c08aa05d1847/);
});
