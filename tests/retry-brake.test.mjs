import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bashWrites, callKey, codeOnly, decide, errorSignature, judge, LIMIT, LOG_FILE, MARK, OFF_FILE, redirectsToFile, run, turnCalls } from '../hooks/retry-brake.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'retry-brake.mjs');
const SHOT = 'mcp__agent-hud__get_hud_screenshot';
const NEEDS_SCREEN = 'A resting HUD or separate agent panel needs one attached screen';

let n = 0;
const user = text => ({ type: 'user', message: { content: text } });
// 一次调用和它的结果，两条记录
const call = (name, input = {}, { error = false, text = 'ok' } = {}) => {
  const id = `t${++n}`;
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: text }] } },
  ];
};
const fail = (name, input, text = NEEDS_SCREEN) => call(name, input, { error: true, text });
const bash = command => call('Bash', { command });
const lines = records => records.flat().map(r => JSON.stringify(r));
const hitOf = (records, name = SHOT, input = {}) => judge(turnCalls(lines(records)).calls, name, input).hit;

test('同一调用连续 3 次同样的报错：第 4 次拦（真实案例：驿窗截图连败 9 次）', () => {
  const hit = hitOf([user('截个图'), fail(SHOT), fail(SHOT), fail(SHOT)]);
  assert.equal(LIMIT, 3);
  assert.equal(hit?.count, 3);
  assert.equal(hit.key, SHOT, '记录和提示只写工具名，不写参数');
});

test('只失败了 2 次：放行', () => {
  assert.equal(hitOf([user('截个图'), fail(SHOT), fail(SHOT)]), null);
});

test('三次报错不一样：在排查，不算撞墙', () => {
  assert.equal(hitOf([user('x'), fail(SHOT, {}, '超时'), fail(SHOT, {}, '没有权限'), fail(SHOT)]), null);
});

test('报错特征：时间、长编号、长数字算噪声；状态码、退出码这类短数字保留（#255 P2-01）', () => {
  assert.equal(errorSignature('failed at 2026-12-08T10:15:42.123Z req 5f3a9c1e7b2d id 1733650000'), errorSignature('failed at 2026-12-09T01:02:03Z req 0a1b2c3d4e5f id 1733659999'));
  assert.notEqual(errorSignature('HTTP status 401'), errorSignature('HTTP status 403'));
  assert.notEqual(errorSignature('exit code 1'), errorSignature('exit code 2'));
  const hit = hitOf([user('x'), fail(SHOT, {}, 'busy, request 9f8e7d6c5b4a'), fail(SHOT, {}, 'busy, request 1a2b3c4d5e6f'), fail(SHOT, {}, 'busy, request a1b2c3d4e5f6')]);
  assert.equal(hit?.count, 3);
});

test('同一调用 = 工具名加完整参数（去掉 description）：参数不同不算原样重试（#255 P2-01）', () => {
  assert.equal(callKey('Bash', { command: 'ls', description: '甲' }), callKey('Bash', { command: 'ls', description: '乙' }));
  assert.equal(callKey('X', { a: 1, b: 2 }), callKey('X', { b: 2, a: 1 }), '参数顺序不影响');
  assert.notEqual(callKey('Bash', { command: "curl -H 'Authorization: Bearer t' https://a.example/a" }), callKey('Bash', { command: "curl -H 'Authorization: Bearer t' https://a.example/b" }));
  assert.notEqual(callKey('Read', { file_path: '/a/x.md' }), callKey('Read', { file_path: '/b/x.md' }), '同名文件不同路径');
  assert.notEqual(callKey(SHOT, { agent: 'a' }), callKey(SHOT, { agent: 'b' }), '外部工具也按完整参数认，只在报工具状态时按名归并');
  const long = tail => ({ file_path: '/a/b.js', old_string: `${'x'.repeat(5000)}${tail}`, new_string: 'y' });
  assert.notEqual(callKey('Edit', long('1')), callKey('Edit', long('2')), '参数很长、只有后半部分不同也分得开（摘要，不截断）');
  const reads = [user('x'), fail('Read', { file_path: '/a/x.md' }, 'File does not exist.'), fail('Read', { file_path: '/b/x.md' }, 'File does not exist.'), fail('Read', { file_path: '/c/x.md' }, 'File does not exist.')];
  assert.equal(hitOf(reads, 'Read', { file_path: '/d/x.md' }), null, '内置工具换参数是在换做法');
  const same = [user('x'), fail('Read', { file_path: '/a/x.md' }, 'File does not exist.'), fail('Read', { file_path: '/a/x.md' }, 'File does not exist.'), fail('Read', { file_path: '/a/x.md' }, 'File does not exist.')];
  assert.equal(hitOf(same, 'Read', { file_path: '/a/x.md' })?.count, 3);
});

test('外部工具（mcp__）只看工具名：换参数、同样报错照样算撞墙（真实案例：驿窗截图换 7 个参数都报忙）', () => {
  const busy = 'Local tools are busy; try again shortly';
  const recs = [user('x'), fail(SHOT, { agent: 'deepseek' }, busy), fail(SHOT, { agent: 'claude' }, busy), fail(SHOT, { agent: 'codex' }, busy)];
  assert.equal(hitOf(recs, SHOT, { agent: 'chatgpt' })?.count, 3);
  const differ = [user('x'), fail(SHOT, { agent: 'a' }, busy), fail(SHOT, { agent: 'b' }, 'HTTP status 401'), fail(SHOT, { agent: 'c' }, busy)];
  assert.equal(hitOf(differ, SHOT, { agent: 'd' }), null, '报错不一样不算');
  const healed = [user('x'), fail(SHOT, { agent: 'a' }, busy), fail(SHOT, { agent: 'b' }, busy), call(SHOT, { agent: 'c' }), fail(SHOT, { agent: 'd' }, busy)];
  assert.equal(hitOf(healed, SHOT, { agent: 'e' }), null, '同一工具换参数成功了，说明工具好了，重新计数');
});

test('外部工具报的不是工具状态（找不到、参数不对）：换参数是在换做法，不归并（#255 审查 P2-01 第 2 轮）', () => {
  const GH = 'mcp__github__search';
  const nf = 'Resource not found';
  const recs = [user('x'), fail(GH, { query: 'A' }, nf), fail(GH, { query: 'B' }, nf), fail(GH, { query: 'C' }, nf)];
  assert.equal(hitOf(recs, GH, { query: 'D' }), null);
  const down = 'Service temporarily unavailable';
  assert.equal(hitOf([user('x'), fail(GH, { query: 'A' }, down), fail(GH, { query: 'B' }, down), fail(GH, { query: 'C' }, down)], GH, { query: 'D' })?.count, 3, '明确的工具暂时不可用照样归并');
  const noHits = 'No results for this query. Try again with a broader search.';
  assert.equal(hitOf([user('x'), fail(GH, { query: 'A' }, noHits), fail(GH, { query: 'B' }, noHits), fail(GH, { query: 'C' }, noHits)], GH, { query: 'D' }), null, '「try again」不算工具状态（#255 审查 P2-01 第 3 轮）');
  const same = [user('x'), fail(GH, { query: 'A' }, nf), fail(GH, { query: 'A' }, nf), fail(GH, { query: 'A' }, nf)];
  assert.equal(hitOf(same, GH, { query: 'A' })?.count, 3, '原样重试照样拦');
});

test('改文件的工具：换了要替换的原文就是换了做法；原样重试 3 次才拦', () => {
  const edit = old => ({ file_path: '/a/b.js', old_string: old, new_string: 'y' });
  const notFound = 'String to replace not found in file.';
  const tried = [user('x'), fail('Edit', edit('a'), notFound), fail('Edit', edit('b'), notFound), fail('Edit', edit('c'), notFound)];
  assert.equal(hitOf(tried, 'Edit', edit('d')), null, '重放：只按文件名算时 47 次拦截里 37 次是这种');
  const same = [user('x'), fail('Edit', edit('a'), notFound), fail('Edit', edit('a'), notFound), fail('Edit', edit('a'), notFound)];
  assert.equal(hitOf(same, 'Edit', edit('a'))?.count, 3);
});

test('其间成功改过文件：重新计数', () => {
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), call('Edit', { file_path: '/a/b.js', old_string: 'x', new_string: 'y' }), fail(SHOT)]), null);
});

test('Bash 只读命令不重置计数（#255 P1-02）', () => {
  for (const command of ['ls > /dev/null', 'ls 2>/dev/null', 'ls >/dev/null 2>&1', "grep -R 'git commit' docs/", 'cat x.js | grep foo', 'echo "a > b"', "python3 -c 'print(1)'", 'git status', 'git -C /x log --oneline', 'git diff > /dev/null', "node -e 'console.log(1)'", 'npm test', 'curl -s https://x.example/health', "python3 -c 'print(1 > 0)'", 'node -e "console.log([1].map(x => x))"', "python3 - <<'PY'\nprint(len([x for x in range(3) if x > 1]))\nPY", "bash -c 'ls > /dev/null'", "node -e 'const s = \"a > b\"; console.log(s)'", "python3 -c 'import sys; sys.stdout.write(\"hello\")'", "node -e 'process.stdout.write(\"hello\")'", "python3 -c 'import shutil; print(shutil.disk_usage(\".\"))'", "python3 -c 'import json,sys; json.dump({},sys.stdout)'", "python3 -c 'print(\"write_text\")'", "node -e 'console.log(\"writeFileSync\")'", "python3 -c 'print(\"os.remove\")'", "python3 -c 'print(\"open(\'x\', \'w\')\")'", "python3 - <<'PY'\n# os.remove(x)\nprint(1)\nPY", "node -e '// fs.writeFileSync\nconsole.log(1)'", "node -e 'console.log(/writeFileSync/)'", "node -e 'console.log(/write_text/.test(\"x\"))'"]) {
    assert.equal(bashWrites(command), false, command);
    assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), bash(command), fail(SHOT)])?.count, 3, command);
  }
});

test('Bash 真的写文件、改仓库：重置计数（#255 P1-02）', () => {
  const pyWrite = "python3 - <<'PY'\nfrom pathlib import Path\nPath('config.json').write_text('{}')\nPY";
  for (const command of ["sed -i '' 's/a/b/' x.js", 'git commit -qm fix', 'git -C /x add .', 'echo hi > out.txt', 'ls >> log.txt', 'echo x | tee a.txt', 'mkdir -p d', 'cp a b', 'npm install', pyWrite, "node -e \"require('fs').writeFileSync('a','b')\"", 'python3 tools/gen.py', 'node scripts/build.mjs', 'curl -o a.zip https://x.example/a.zip', 'cd /x && FOO=1 rm -f a', "bash -c 'echo a > f'", "bash <<'SH'\ngit commit -qm x\nSH", 'sh scripts/x.sh', "python3 -c \"import shutil; shutil.copy('a','b')\"", "python3 -c \"import json; json.dump({}, open('a.json','w'))\"", "python3 - <<'PY'\ns = \"\"\"open(x, w)\"\"\"\nopen('out', 'ab').close()\nPY"]) {
    assert.equal(bashWrites(command), true, command);
    assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), bash(command), fail(SHOT)]), null, command);
  }
  assert.equal(redirectsToFile("printf '%s' x >&2"), false);
  assert.equal(redirectsToFile('cmd &> all.log'), true);
});

test('codeOnly：字符串换成 S、注释去掉，文件打开模式这类短字符串留下（#255 审查 P1-02 第 4 轮）', () => {
  assert.equal(codeOnly('print("write_text")  # os.remove(x)', 'python3'), 'print(S)  ');
  assert.equal(codeOnly("open(p, 'w').write(s)", 'python3'), "open(p, 'w').write(s)");
  assert.equal(codeOnly('console.log(`a ${b}`) /* fs.rm */ // x', 'node'), 'console.log(S)  ');
  assert.equal(codeOnly('console.log(/writeFileSync/g)', 'node'), 'console.log(R)', 'JavaScript 正则字面量换成 R（#255 审查 P1-02 第 5 轮）');
  assert.equal(codeOnly('x.match(/[/]fs.rm/)', 'node'), 'x.match(R)', '字符类里的 / 不算收尾');
  assert.equal(codeOnly('y = a / b / c', 'node'), 'y = a / b / c', '除号原样留下');
  assert.equal(codeOnly('console.log(await /writeFileSync/.test(x))', 'node'), 'console.log(await R.test(x))', 'await 后面是正则（#255 审查 P2-05）');
  // 循环、条件里的写入：静态看不出跑没跑，按「拿不准的算会写」（宁可少拦，不误拦）。原来以 do、then 开头就认不出，真改了文件也当没改（#270）
  assert.equal(bashWrites('for f in a b; do sed -i "" s/x/y/ $f; done'), true);
  assert.equal(bashWrites('for f in a b; do grep x $f; done'), false);
  assert.equal(bashWrites(`node -e 'const fs = require("fs"); const x = {} / fs.writeFileSync("a", "b") / 2'`), true, '} 后面的 / 是除号，真写入要认出来');
  assert.equal(codeOnly('s = \'\'\'it\'s "w"\'\'\'\nx = 1', 'python3'), 's = S\nx = 1');
});

test('Bash 写操作失败了：不算改过', () => {
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), fail('Bash', { command: 'echo hi > /ro/out.txt' }, 'Permission denied'), fail(SHOT)])?.count, 3);
});

test('同一调用成功过一次：重新计数', () => {
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), call(SHOT), fail(SHOT)]), null);
});

test('用户新发了消息：新一轮重新计数', () => {
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), fail(SHOT), user('再试一次')]), null);
});

test('钩子注入的 isMeta 提醒、压缩摘要不算新一轮（#255 P3-01）', () => {
  const meta = { type: 'user', isMeta: true, message: { content: 'Stop hook feedback: …' } };
  const summary = { type: 'user', isCompactSummary: true, message: { content: '摘要' } };
  assert.equal(hitOf([user('x'), fail(SHOT), meta, fail(SHOT), summary, fail(SHOT)])?.count, 3);
});

test('用户拒绝、打断的不算失败', () => {
  const rejected = "The user doesn't want to proceed with this tool use. The tool use was rejected";
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), fail(SHOT, {}, rejected)]), null);
});

test('本钩子自己的拒绝不计数、不打断计数：不改东西就一直拦', () => {
  const denied = `${MARK}：「${SHOT}」本轮已经用同样的参数连续失败 3 次`;
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), fail(SHOT), fail(SHOT, {}, denied)])?.count, 3);
});

test('子会话（sidechain）的记录不算', () => {
  const side = fail(SHOT).map(r => ({ ...r, isSidechain: true }));
  assert.equal(hitOf([user('x'), fail(SHOT), fail(SHOT), side]), null);
});

const setup = records => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-brake-test-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, lines(records).join('\n'));
  return { dir, transcript, env: { ...process.env, AGENT_KIT_STATE_DIR: dir } };
};

test('从末尾按块往前读：超大工具结果把早先的失败挤出第一块，照样数得到（#255 P1-01）', () => {
  const big = 'x'.repeat(50_000);
  const { dir, transcript } = setup([user('x'), fail(SHOT), call('Read', { file_path: '/a/big.log' }, { text: big }), fail(SHOT), fail(SHOT)]);
  try {
    assert.equal(decide(transcript, SHOT, {}, { chunk: 4096 })?.count, 3, '块比单条记录小也能拼出完整记录');
    assert.equal(decide(transcript, SHOT, {}, { chunk: 4096, maxBytes: 8192 }), null, '超过上限就不再往前读：数不全就放行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('单条失败结果本身超过一块：也数得到（#255 P1-01）', () => {
  const huge = `${NEEDS_SCREEN}\n${'y'.repeat(20_000)}`;
  const { dir, transcript } = setup([user('x'), fail(SHOT, {}, huge), fail(SHOT, {}, huge), fail(SHOT, {}, huge)]);
  try {
    assert.equal(decide(transcript, SHOT, {}, { chunk: 1024 })?.count, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('作为钩子运行：拒绝并写记录（不写报错正文和参数）；有 off 文件不查；输入不全放行', () => {
  const { dir, transcript, env } = setup([user('x'), fail(SHOT, { token: 'secret' }), fail(SHOT, { token: 'secret' }), fail(SHOT, { token: 'secret' })]);
  try {
    const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: 's-1', transcript_path: transcript, tool_name: SHOT, tool_input: { token: 'secret' } }), encoding: 'utf8', env });
    assert.equal(out.status, 0);
    const o = JSON.parse(out.stdout).hookSpecificOutput;
    assert.equal(o.permissionDecision, 'deny');
    assert.match(o.permissionDecisionReason, /连续失败 3 次/);
    assert.doesNotMatch(o.permissionDecisionReason, /secret/);
    const raw = fs.readFileSync(path.join(dir, LOG_FILE), 'utf8');
    assert.doesNotMatch(raw, /secret/);
    assert.deepEqual(Object.keys(JSON.parse(raw.trim().split('\n')[0])).sort(), ['count', 'key', 'session', 'ts']);
    assert.equal(run({ transcript_path: transcript, tool_name: 'Read', tool_input: { file_path: '/x' } }, env), null, '别的调用不拦');
    fs.writeFileSync(path.join(dir, OFF_FILE), '');
    assert.equal(run({ transcript_path: transcript, tool_name: SHOT, tool_input: { token: 'secret' } }, env), null, '有 off 文件不查');
    assert.equal(run({ tool_name: SHOT }, env), null);
    const broken = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
