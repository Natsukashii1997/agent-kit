import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chainKeys, isReviewDispatch, limitOf, parseVerdict, scopeText, verdictProblems } from '../hooks/review-gate.mjs';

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
  const agent = (prompt, extra = {}, cwd = repo) => run({ cwd, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: '独立代码审查', prompt, subagent_type: 'general-purpose', ...extra } });
  const send = (to, message) => run({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to, summary: '复审', message } });
  // 审查方收工：transcript 里带着它收到的简报
  const stop = (id, briefs, last, active = false) => {
    const file = path.join(tmp, `agent-${id}.jsonl`);
    fs.writeFileSync(file, [].concat(briefs).map(b => JSON.stringify({ type: 'user', message: { role: 'user', content: b } })).join('\n'));
    return run({ hook_event_name: 'SubagentStop', agent_id: id, agent_transcript_path: file, last_assistant_message: last, stop_hook_active: active });
  };
  const log = path.join(state, 'review-gate', 'log.jsonl');
  const rows = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  // 把已有记录往前挪：模拟过了一会儿
  const later = minutes => fs.writeFileSync(log, rows().map(r => `${JSON.stringify({ ...r, t: new Date(Date.parse(r.t) - minutes * 6e4).toISOString() })}\n`).join(''));
  // 同一个仓库另开一个工作树、另一条分支
  const worktree = (name, branch) => {
    git('worktree', 'add', '-q', '-b', branch, path.join(tmp, name));
    return path.join(tmp, name);
  };
  return { tmp, repo, state, run, agent, send, stop, rows, later, worktree, git };
}

const brief = '请审查 PR #12 的改动，只读，不改文件。受审提交 c08aa05，看 git diff main...HEAD。再独立找找新问题。';
const tail = (p0, p1, exit, next) => `意见正文\n受审版本：${SHA}\n未决：P0 ${p0}，P1 ${p1}\n审查出口：${exit}\n作者下一步：${next}`;
const PASS = tail(0, 0, '通过', '不再送审；P2/P3 写进 PR 遗留栏');
const BACK = tail(0, 2, '返修', '只修 P1-01、P1-02；P2/P3 写进 PR 遗留栏，不改代码');
const prompt = out => out.hookSpecificOutput.updatedInput.prompt;
const denied = out => (out?.hookSpecificOutput?.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null);
const message = out => out.hookSpecificOutput.updatedInput.message;

test('第 1 轮：简报原文保留，后面写进基线范围和收尾格式；不替用户放行权限', t => {
  const { agent, rows } = setup(t);
  const out = agent(brief);
  assert.ok(prompt(out).startsWith(brief));
  assert.match(prompt(out), /〔审查闸 rg-[0-9a-f]{8} 第 1 轮 #[0-9a-f]{4}〕基线/);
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
  assert.match(denied(agent('请复审这个分支的返修，只读，看 git diff main...HEAD')), /夹进了别的代码改动.*不只是上一轮的 P2\/P3.*又改了 P0\/P1 那几处的，写「新范围：<P0\/P1 编号/s, '不写 PR 号，按分支也认得出；契约第 4 节要重审的给出路');
  const next = agent('新范围：issue #15 加导出，不只是上一轮的 P2/P3\n请审查 PR #12 新增的导出代码，只读。受审提交 1234abc');
  assert.match(prompt(next), /第 2 轮 #[0-9a-f]{4}〕基线/);
  assert.deepEqual(rows().filter(r => r.ev === 'deny').map(r => r.why), ['cleared', 'cleared', 'cleared']);
});

test('还有未决 P1：下一轮收窄成复核，点名未决编号，盖过简报里「再找新问题」', t => {
  const { agent, send, stop } = setup(t);
  stop('a1', prompt(agent(brief)), BACK);
  const msg = send('a1', '第 2 轮复审，受审提交 1234abc。再独立找新问题，P2 也逐条核对。').hookSpecificOutput.updatedInput.message;
  assert.match(msg, /第 2 轮 #[0-9a-f]{4}〕复核/);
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
  assert.match(prompt(agent('请复审 PR #12，只读，受审提交 1234abc')), /第 1 轮 #[0-9a-f]{4}〕基线/, '没有结论就还算这一轮，不拦');
});

test('同一轮并行两个审查方：未决取并集，有一家报 P1 就不算清零', t => {
  const { agent, stop } = setup(t);
  const [a, b] = [prompt(agent(brief)), prompt(agent(brief))];
  assert.equal(a.match(/rg-[0-9a-f]{8}/)[0], b.match(/rg-[0-9a-f]{8}/)[0], '落在同一条链上');
  assert.match(b, /第 1 轮 #[0-9a-f]{4}〕基线/);
  stop('a1', a, BACK);
  stop('a2', b, PASS);
  assert.match(prompt(agent('请复审 PR #12，只读，受审提交 1234abc')), /第 2 轮 #[0-9a-f]{4}〕复核/);
});

test('一家清零后换另一家模型审同一版，不算重复送审；同一家再审照拦', t => {
  const { agent, stop } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  assert.equal(denied(agent('请让 Codex 只读审查 PR #12，受审提交 1234abc', { subagent_type: 'codex:codex-rescue' })), null);
  assert.ok(denied(agent('请复审 PR #12，只读，受审提交 1234abc')));
});

// 工作目录就叫 Documents/ChatGPT，按词认会把 Claude 的审查记成另一家，清零后多放一轮（#336）
const WHERE = '工作树：/Users/x/Documents/ChatGPT/个人/work/demo';
test('谁在审只看子 agent 的类型：路径里有 ChatGPT、简报提到别家停用，清零后都照拦', t => {
  for (const [name, first, second] of [
    ['后派的写了路径', brief, `${WHERE}\n${brief}`],
    ['先派的写了路径', `${WHERE}\n${brief}`, brief],
    ['提到别家停用', brief, `Codex 和 ChatGPT 停用中，由你来审。${brief}`],
  ]) {
    const { agent, stop } = setup(t);
    stop('a1', prompt(agent(first)), PASS);
    assert.match(denied(agent(second)) || '', /已经收口/, name);
  }
});

test('以前按词认错、写进日志的标签不作数：升级前派出的、交过结论的、还没交的，都按 Claude 算', t => {
  const old = ({ state, rows }) => fs.writeFileSync(path.join(state, 'review-gate', 'log.jsonl'), rows().map(({ family, ...r }) => `${JSON.stringify({ ...r, by: 'other' })}\n`).join(''));
  const a = setup(t); // 旧闸派出、旧闸收工
  a.stop('a1', prompt(a.agent(brief)), PASS);
  old(a);
  assert.match(denied(a.agent(brief)) || '', /已经收口/, '新派一位');
  assert.match(denied(a.send('a1', '第 2 轮复审，受审提交 1234abc')) || '', /已经收口/, '找原来那位续审');
  const b = setup(t); // 旧闸派出、新闸收工
  const sent = prompt(b.agent(brief));
  old(b);
  b.stop('a1', sent, PASS);
  assert.equal(b.rows().at(-1).family, 'claude');
  assert.match(denied(b.agent(brief)) || '', /已经收口/);
  const c = setup(t); // 旧闸并行派了两位，只回来一位
  const [first] = [prompt(c.agent(brief)), prompt(c.agent(brief))];
  old(c);
  c.stop('a1', first, PASS);
  assert.equal(denied(c.agent(brief)), null, '还有一位没交结论，重派仍算这一轮');
});

test('收口之后拿上一轮的 P2/P3 当新范围：拦下，叫它直接改；写的是新要求就放行', t => {
  const { agent, send, stop, rows } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  const why = denied(send('a1', '新范围：他说「先改小毛病」，指你报的 P2-01 和 P3-02，归在 #15。受审提交 1234abc'));
  assert.match(why || '', /P2-01、P3-02.*补改未复审/s);
  assert.ok(denied(agent('新范围：改了 PP12-P2-01\n请审查 PR #12 的改动，只读。受审提交 1234abc')), '编号带前缀的也认');
  assert.deepEqual(rows().filter(r => r.ev === 'deny').map(r => r.why), ['minor', 'minor']);
  assert.match(prompt(agent('新范围：issue #15 加导出，不只是上一轮的 P2/P3\n请审查 PR #12 新增的导出代码，只读。P2-01 已写进遗留栏。受审提交 1234abc')), /第 2 轮 #[0-9a-f]{4}〕基线/, '只看「新范围」那一行');
});

test('通过之后又改了 P1 那处、顺手带上 P2 的，照契约第 4 节重审；换另一家头一次审，也不算拿小意见再审', t => {
  const { agent, stop } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  assert.equal(denied(agent('新范围：改了 P2-01\n请 Codex 只读审查 PR #12。受审提交 1234abc', { subagent_type: 'codex:codex-rescue' })), null);
  const again = setup(t);
  again.stop('a1', prompt(again.agent(brief)), PASS);
  assert.match(prompt(again.agent('新范围：通过之后又改了 P1-01 那处，还改了 P2-03\n请审查 PR #12，只读。受审提交 1234abc')), /第 2 轮 #[0-9a-f]{4}〕基线/);
});

// 真实那次：他说「先改小毛病」，是让它改；它拿这句原话当新范围，又审了一轮（#338）
test('收口之后，「新范围」没写明不只是小意见的一律拦下，怎么措辞都一样', t => {
  const { agent, send, stop, rows } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  const vague = ['常浩原话「先改小毛病」，归在 issue #15', '都改了吧', '按审查意见调整了几处（#15）', '#15，补审两处小修，提交 1234abc', 'issue #15 加导出', '只有上一轮的 P2/P3', '先改小毛病\n只有上一轮的 P2-01、P2-02'];
  for (const s of vague) {
    const why = denied(send('a1', `请再补审一处小增量，只读。\n新范围：${s}\n受审提交 1234abc`)) || '';
    assert.match(why, /「先改小毛病」.*是让你改，不是让你再审.*补改未复审.*不只是上一轮的 P2\/P3/s, s);
  }
  assert.ok(denied(agent('新范围：常浩原话「先改小毛病」\n请审查 PR #12 的改动，只读。受审提交 1234abc')), '新派一位也一样');
  assert.ok(denied(send('a1', '新范围：先改小毛病，归在 #15\n你上次报的都改了，不只是上一轮的 P2/P3，请再审一遍。受审提交 1234abc')), '那句话要写在「新范围」这一行');
  assert.deepEqual([...new Set(rows().filter(r => r.ev === 'deny').map(r => r.why))], ['vague']);
  for (const s of ['issue #15 加导出，不只是上一轮的 P2/P3', '#15 通过后多加了一句，不是上一轮的意见', '夹进了别的改动（不仅是上轮 P2、P3）']) {
    const x = setup(t);
    x.stop('a1', prompt(x.agent(brief)), PASS);
    assert.match(message(x.send('a1', `新范围：${s}\n受审提交 1234abc`)), /第 2 轮 #[0-9a-f]{4}〕基线/, s);
  }
});

test('收口后重新开审：先让审查方看上次受审到现在的差异，只有小意见的补改就不往下审，账本记一笔', t => {
  const { repo, agent, stop, rows, git } = setup(t);
  const first = prompt(agent(brief));
  assert.doesNotMatch(first, /不往下审/, '第 1 轮没有上一轮可比');
  stop('a1', first, PASS);
  git('commit', '-q', '--allow-empty', '-m', 'y');
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).slice(0, 12);
  const again = '新范围：issue #15 加导出，不只是上一轮的 P2/P3\n请审查 PR #12，只读。受审提交 1234abc';
  const p = prompt(agent(again));
  assert.match(p, new RegExp(`git diff ${SHA.slice(0, 12)} ${head}`));
  assert.match(p, /只有上一轮 P2\/P3 的补改.*不往下审.*有一处不是，或者说不清，就照常审/s);
  assert.match(p, /上文点名要审、上一轮没审过的.*照常审.*产品本身就是文档的，文档照代码看/s, '只审过一部分的、产品就是文档的，不能照字面跳过（#339 第 1 轮 P2-01）');
  assert.match(prompt(agent(again)), /不往下审/, '审查方断了重派，这句还在');
  assert.equal(stop('a2', p, tail(0, 0, '通过', '不再送审：这次只有 P2/P3 的补改，PR 里写「补改未复审」和提交号')), null);
  assert.equal(rows().at(-1).needless, true);
  stop('a2', p, PASS);
  assert.equal(rows().at(-1).needless, undefined);
  const same = setup(t); // 没有新提交：上一轮只审了一部分的，照常审
  const at = execFileSync('git', ['-C', same.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  same.stop('a1', prompt(same.agent(brief)), PASS.replace(SHA, at));
  assert.doesNotMatch(prompt(same.agent(again)), /不往下审/);
});

// 原话是什么意思不靠词去猜：猜过，「没必要再审」被当成要再审，「重新审查一遍」反倒被拦（#339 第 1 轮 P1-01、P1-02）
test('常浩点名要再审的：引号外面写明「常浩点名再审」就放行，原话怎么引都行；是不是真点名，叫审查方看原话', t => {
  for (const s of ['常浩点名再审，先改小毛病，改完再审一轮', '常浩点名再审，“改完重新审查一遍”', '常浩点名要再审：「P2-01 改完再看一遍」', '用户点名再审，「授权继续审」']) {
    const { agent, stop } = setup(t);
    stop('a1', prompt(agent(brief)), PASS);
    const p = prompt(agent(`新范围：${s}\n请审查 PR #12 的改动，只读。受审提交 1234abc`));
    assert.match(p, /第 2 轮 #[0-9a-f]{4}〕基线/, s);
    assert.match(p, /先核一件事.*写着常浩点名再审、引的原话也确实是这个意思的，.*照常审.*只有上一轮 P2\/P3 的补改.*不往下审/, s);
  }
  const { agent, stop } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  for (const s of [
    'P2-01、P2-02 已改，按「补改未复审」登记，请核对', '常浩说「P2-01、P2-02 改掉就行，没必要再审一轮」', '常浩说「复审报的 P2-01、P2-02 先改了」',
    '常浩说「跳过送审，合并 PR #12」，先改小毛病', '常浩说「先改小毛病，不用再审」', '常浩说「先改小毛病」，我想再审一轮',
    '常浩没点名再审，先改小毛病', '常浩说「别写常浩点名再审」，先改小毛病',
  ]) assert.match(denied(agent(`新范围：${s}\n请审查 PR #12 的改动，只读。受审提交 1234abc`)) || '', /已拦下/, s);
  assert.ok(denied(agent('新范围：先改小毛病\n常浩点名再审。请审查 PR #12 的改动，只读。受审提交 1234abc')), '这几个字要写在「新范围」这一行');
});

test('照拦下来的提示写，三种出路都走得通', t => {
  const { agent, stop } = setup(t);
  stop('a1', prompt(agent(brief)), PASS);
  const ways = [...denied(agent(brief)).matchAll(/写「(新范围：[^」]*)」/g)].map(m => m[1]);
  assert.equal(ways.length, 3);
  for (const way of ways) {
    const x = setup(t);
    x.stop('a1', prompt(x.agent(brief)), PASS);
    const line = way.replace(/<([^>]*)>/, (_, what) => (what.includes('P0/P1') ? 'P1-01 那处又改了' : '先改小毛病，改完再看一遍'));
    assert.match(prompt(x.agent(`${line}\n${brief}`)), /第 2 轮 #[0-9a-f]{4}〕基线/, line);
  }
});

test('没收口的不用写明那句：同一轮还有审查方没交结论的、还有未决 P1 的，带着「新范围」再派照常放行', t => {
  const a = setup(t);
  const [one] = [prompt(a.agent(brief)), prompt(a.agent(brief))];
  a.stop('a1', one, PASS);
  a.later(10);
  assert.equal(denied(a.agent(`新范围：常浩原话「可以了，打开看看」（issue #15）\n${brief}`)), null);
  const b = setup(t);
  b.stop('a1', prompt(b.agent(brief)), BACK);
  assert.equal(denied(b.send('a1', '新范围：常浩说「行，再给一轮」。受审提交 1234abc')), null);
});

test('还没收口时、另一家头一次审：不用写那句，也不叫审查方拿旧提交去比', t => {
  const back = setup(t);
  back.stop('a1', prompt(back.agent(brief)), BACK);
  assert.doesNotMatch(message(back.send('a1', '新范围：他说「P1-01 再审一轮」。受审提交 1234abc')), /不往下审/);
  const other = setup(t);
  other.stop('a1', prompt(other.agent(brief)), PASS);
  assert.doesNotMatch(prompt(other.agent('新范围：先改小毛病\n请 Codex 只读审查 PR #12。受审提交 1234abc', { subagent_type: 'codex:codex-rescue' })), /不往下审/);
});

test('还没收口时，他同意再审的原话里带着 P2 编号，照常放行', t => {
  const { agent, send, stop } = setup(t);
  stop('a1', prompt(agent(brief)), BACK);
  assert.match(message(send('a1', '新范围：他说「P1-01 再审一轮，P2-03 不管」。受审提交 1234abc')), /第 2 轮 #[0-9a-f]{4}〕基线/);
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
    assert.match(b, new RegExp(`第 ${n} 轮 #[0-9a-f]{4}〕复核`));
  }
  stop('a1', b, BACK);
  assert.match(denied(send('a1', '第 4 轮复审，受审提交 1234abc')), /3 轮上限，还有未决的 P1-01、P1-02。停下来交常浩定/);
  assert.equal(limitOf(tmp), 3);
  fs.writeFileSync(path.join(cfg, 'config.json'), '{"reviewLimit":null}');
  assert.equal(limitOf(tmp), Infinity, '驿窗里选「不限」存的是 null');
  assert.equal(limitOf(path.join(tmp, '没有')), 10);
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
  assert.deepEqual(rows()[0].keys, ['branch:demo:claude/1-demo', 'pr:demo#12']);
});

test('重发时不叠加程序加的那一段；简报自己引用了记号，后面的正文一个字不丢', t => {
  const { agent } = setup(t);
  const once = prompt(agent(brief));
  const twice = prompt(agent(once));
  assert.equal(twice.match(/这一段由程序加上/g).length, 1);
  assert.match(prompt(agent(`${once}\n补充：并发写那段重点看。`)), /补充：并发写那段重点看。[\s\S]*这一段由程序加上/, '写在那一段后面的话不能丢');
  const quoted = '上一轮是〔审查闸 rg-0123abcd 第 1 轮 #0a1b〕，结论附后。\n请审查 PR #12 的代码，只读。受审提交 c08aa05。\n重点看：并发写。';
  assert.ok(prompt(agent(quoted)).startsWith(quoted));
});

test('账本坏行、读不到审查记录、开了关闭开关，都放行', t => {
  const { tmp, state, agent, run } = setup(t);
  fs.mkdirSync(path.join(state, 'review-gate'), { recursive: true });
  fs.writeFileSync(path.join(state, 'review-gate', 'log.jsonl'), '{坏的\n\nnull\n{"ev":"send"}\n');
  assert.match(prompt(agent(brief)), /第 1 轮 #[0-9a-f]{4}〕基线/);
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
    const scope = i === 1 ? '新范围：知识库改成全自动，不只是上一轮的 P2/P3\n' : '';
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
  const v = parseVerdict(`**受审版本**：\`${SHA}\`\n**未决**：P0 0 条，P1 1 条\n**审查出口**：返修\n**作者下一步**：只修 P1-04`);
  assert.deepEqual([v.sha, v.p0, v.p1, v.exit, v.open], [SHA, 0, 1, '返修', ['P1-04']]);
  assert.deepEqual(verdictProblems(v), []);
  assert.match(scopeText({ chain: 'rg-00000000', n: 2, mode: '复核', open: ['P1-04'], from: SHA, head: SHA }), /git diff c08aa05d1847 c08aa05d1847/);
});

// ———— 第 1 轮独立审查提出的 P1（#326），一条一个 ————

test('并行两位，一位通过、另一位没交结论就断了：不算收口，补派放行、仍是这一轮；补派的也通过才收口', t => {
  for (const alive of [0, 1]) {
    const { agent, stop, later } = setup(t);
    const both = [prompt(agent(brief)), prompt(agent(brief))];
    stop('a1', both[alive], PASS);
    later(10);
    const again = agent(brief);
    assert.equal(denied(again), null, `第 ${alive ? 1 : 2} 位的结论还没回来，不能当成已经收口`);
    assert.match(prompt(again), /第 1 轮 #[0-9a-f]{4}〕基线/);
    stop('a3', prompt(again), PASS);
    assert.match(denied(agent(brief)), /已经收口/, '补派的顶替断掉的那位，不再等它');
  }
});

test('上一轮的审查方晚到的结论不丢：它报的 P1 并进下一轮要核的清单，在那之前不算收口', t => {
  const { agent, send, stop } = setup(t);
  const [a, b] = [prompt(agent(brief)), prompt(agent(brief))];
  stop('a1', a, BACK);
  const second = message(send('a1', '第 2 轮复审，受审提交 1234abc'));
  stop('b1', b, tail(0, 1, '返修', '只修 P1-07'));
  stop('a1', [a, second], PASS);
  const next = prompt(agent('请复审 PR #12 的返修，只读。受审提交 5678def'));
  assert.match(next, /第 3 轮 #[0-9a-f]{4}〕复核/);
  assert.match(next, /上一轮未决的 P1-07 /);
});

test('决策升级、证据不足暂停，未决写 0 也不算收口：下一轮按复核走，写明核什么', t => {
  for (const [exit, next] of [['决策升级', '交常浩定要不要保留旧接口'], ['证据不足暂停', '只补并发写的复现记录']]) {
    const { agent, stop } = setup(t);
    stop('a1', prompt(agent(brief)), tail(0, 0, exit, next));
    const out = agent('请复审 PR #12，只读，受审提交 1234abc');
    assert.equal(denied(out), null, exit);
    assert.match(prompt(out), /第 2 轮 #[0-9a-f]{4}〕复核/);
    assert.match(prompt(out), /上一轮要求补的证据、要定的事/);
  }
});

test('这一轮的审查方断了重派，要核的未决编号照样带上', t => {
  const { agent, send, stop } = setup(t);
  const a = prompt(agent(brief));
  stop('a1', a, BACK);
  send('a1', '第 2 轮复审，受审提交 1234abc');
  assert.match(prompt(agent('请复审 PR #12，只读，受审提交 1234abc')), /第 2 轮 #[0-9a-f]{4}〕复核[\s\S]*上一轮未决的 P1-01、P1-02 /);
});

test('简报顺带提到别的 PR，不会并到那个 PR 的审查链上；分支认得出时以分支为准', t => {
  const { agent, stop, rows, worktree, repo, git } = setup(t);
  stop('a1', prompt(agent('请审查 PR #325 的改动，只读，看 git diff main...HEAD')), PASS);
  const other = worktree('w2', 'claude/2-next');
  const out = agent(`请审查 ${other} 的代码改动，只读。上一个 PR #325 不在这次范围内。受审提交 1234abc`);
  assert.equal(denied(out), null);
  assert.match(prompt(out), /第 1 轮 #[0-9a-f]{4}〕基线/);
  assert.ok(!rows().at(-1).keys.some(k => k.includes('325')), '不在范围内的 PR 不能记成这条链的编号');
  git('checkout', '-q', 'main');
  agent(`主目录 ${repo} 别碰。请审查 ${other} 的代码改动，只读，受审提交 1234abc`);
  assert.deepEqual(rows().at(-1).keys, ['branch:demo:claude/2-next'], '先写到的主目录在 main 上，要认后面那个工作分支');
});

test('分支和 PR 说法不一致时以分支为准：两条分支都提到同一个 PR，不并成一条链', t => {
  const { repo, agent, stop, worktree } = setup(t);
  stop('a1', prompt(agent(`请审查 ${repo} 的代码改动，PR #12，只读，受审提交 1234abc`)), PASS);
  assert.match(prompt(agent(`请审查 ${worktree('w2', 'claude/2-next')} 的代码改动，和 PR #12 合起来看，只读，受审提交 5678def`)), /第 1 轮 #[0-9a-f]{4}〕基线/);
  assert.ok(denied(agent(`请复审 ${repo} 的返修，PR #13，只读，受审提交 9abcde1`)), '分支没变，换了 PR 号还是同一件事');
});

test('在同一个目录里轮流审几个 PR：各是各的链，一个收口不挡另一个', t => {
  const { agent, stop } = setup(t);
  stop('a1', prompt(agent('请审查 PR #12 的改动，只读，受审提交 1234abc')), PASS);
  assert.match(prompt(agent('请审查 PR #13 的改动，只读，受审提交 5678def')), /第 1 轮 #[0-9a-f]{4}〕基线/);
  assert.ok(denied(agent('请复审 PR #12 的改动，只读，受审提交 9abcde1')));
});

test('PR 编号怎么认：标题里的优先；「PR 3 个提交」不是编号；几个不同的编号又没有标题，就不猜', t => {
  const { repo } = setup(t);
  const pr = (body, title = '') => chainKeys({ title, body, cwd: repo }).keys.filter(k => k.startsWith('pr:'));
  assert.deepEqual(pr('这个 PR 3 个提交，只读'), []);
  assert.deepEqual(pr('PR #12，只读'), ['pr:demo#12']);
  assert.deepEqual(pr('改动来自 PR #12，和 PR #9 有重叠'), []);
  assert.deepEqual(pr('改动来自 PR #12，和 PR #9 有重叠', '独立审查 PR 12'), ['pr:demo#12']);
  assert.deepEqual(pr('PR：https://github.com/me/other/pull/7 ，不碰 PR 200'), ['pr:other#7']);
  assert.deepEqual(pr('下层 PR #210 的不审'), []);
});

test('追问已经交了结论的审查方：不改写、不拦、不催格式；它重发完整结尾，按新的算', t => {
  const { agent, send, stop, rows } = setup(t);
  const a = prompt(agent(brief));
  stop('a1', a, BACK);
  const ask = `第 1 轮审查里 P1-02 的失败路径，我在 ${SHA} 上复现不出来，给出命令和输出`;
  assert.equal(send('a1', ask), null);
  assert.equal(stop('a1', [a, ask], '命令是 node repro.mjs，输出如下。'), null, '答追问不用再写结尾四行');
  assert.equal(rows().filter(r => r.ev === 'format').length, 0);
  stop('a1', [a, ask], tail(0, 0, '通过', '不再送审；P2/P3 写进 PR 遗留栏'));
  assert.match(denied(agent('请复审 PR #12，只读，受审提交 1234abc')), /已经收口/, '复现不出来、改判成通过的，按改判算');
  for (const m of ['审查意见里 P2-03 说的是哪个文件？', 'P2 不用再审，只告诉我 P2-03 是哪个文件', '请重新审视一下 P1-02 的级别，还是 P1 吗']) assert.equal(send('a1', m), null, `收口之后也能追问：${m}`);
});

test('给审查方的消息，真的是又一轮的都认得出：点了新提交号、写了下一轮、请它再审', t => {
  const real = [
    '第 2 轮：分支已变基到最新 main，请核对新 HEAD 7e90c6a，只看增量',
    '你提的 P1-01、P1-02 都改了，新受审版本是 376d9a5ef496d11308c3d128f01ad260b02f4f14。请只审增量：git diff 4dd7063 376d9a5',
    'PR #12 已按你上一轮的意见返修，新 HEAD af9a20398964ff89a7a21a28587c3a7566e45ed3',
    '第二轮，风险级 L1，受审版本取当前 git rev-parse HEAD，仍然只读',
    '请复核一处小改动：处理你上一轮提的 P1。改动尚未提交，用 git diff 查看',
    '请只复审最后一段：git diff b5a7e8f..62b0ef4',
    'Please re-review PR #12 (read-only). Only the last commit changed.',
  ];
  for (const m of real) {
    const { agent, send, stop } = setup(t);
    stop('a1', prompt(agent(brief)), BACK);
    assert.match(message(send('a1', m)), /第 2 轮 #[0-9a-f]{4}〕复核/, m);
  }
});

test('「复核」「复查」用在核对数字、线上状态上的不归这里管；审返修、审改动的照管', () => {
  const body = '你是独立的核对员。只读，不改文件。看 PR #12 的提交 c08aa05。';
  for (const title of ['复核测试结果', '复查线上版本', '复核 PR 正文数字', '独立复核数据口径', '复核截图和文案']) {
    assert.ok(!isReviewDispatch({ title, body }), title);
    assert.ok(!isReviewDispatch({ title, body: `你是独立审查员。${body}` }), `${title}（写了审查员也一样）`);
  }
  const role = '你是只读代码审查员。不改任何文件，不 commit。受审提交 c08aa05，看 git diff main...HEAD。';
  for (const title of ['第八轮只读复核 P1 修复', '第四轮只读复核派单逻辑', '复核 #782 最后一处返修', '独立复核 L3 返修', '补审派单技能后两次提交', '独立复查插件改动', '第十轮独立复查领航员', '第二轮只读复核 #110 1b']) assert.ok(isReviewDispatch({ title, body: role }), title);
  assert.ok(isReviewDispatch({ title: '独立复核 L3 返修', body: '只读，不改任何文件。git diff main...HEAD' }), '没写角色，标题说的是代码改动');
});
