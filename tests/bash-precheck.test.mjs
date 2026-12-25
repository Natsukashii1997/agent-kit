import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, hookOutput, run } from '../hooks/bash-precheck.mjs';
import { segments, splitHeredocs, stripHeredocBodies } from '../hooks/lib/common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, '..', 'hooks', 'bash-precheck.mjs');
// 钩子和 Claude Code 共用环境变量；测试固定一份，免得跟着跑测试的机器变
const ENV = { HOME: '/Users/me', PWD: '/w', TMPDIR: '/var/folders/x/T/' };
const kindOf = cmd => check(cmd, ENV)?.kind ?? null;

test('2026-11-09 让会话断开的 6 条真实命令：全部拦下', () => {
  const { cases } = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'bash-precheck-stalls-2026-11-09.json'), 'utf8'));
  assert.equal(cases.length, 6);
  for (const c of cases) assert.ok(kindOf(c.command), c.what);
});

test('做这个钩子的会话自己也卡了一次：提交说明的 heredoc 里写了 $$( 和 \\\\$(，同样拦下', () => {
  const cmd = "git add -A && git commit -q -F - <<'MSG'\n- 以及 `$$(`、`\\\\$(` 两种解析不了的写法\nMSG\ngit log --oneline -1";
  assert.equal(kindOf(cmd), 'parse-dollar-dollar');
});

// 下面两组用真实的 Claude Code 2.1.317（桌面版自带）在 bypass、不挂任何钩子时实测过：
// 「会被拦」的那组，Claude Code 回「requires explicit approval」；「改写后」的那组都直接跑了。
test('实测会被安全检查拦下的写法：拦下', () => {
  const cases = {
    'cd /elsewhere && O="w7"; mkdir -p "$O"; rm -f "$O"/*.zip; echo done': 'rm-var-glob',
    'cd /elsewhere && mkdir -p shots && rm -f shots/* && echo done': 'rm-whole-dir',
    'source ~/.zshenv; L="$PWD/w9" && mkdir -p $L && rm -f $L/*.log && echo done': 'rm-var-glob',
    'mkdir -p "$TMPDIR/ck" && rm -rf "$TMPDIR/ck/"* && echo done': 'rm-whole-dir',
    "python3 -I - <<'EOF'\ns='''  $$(\".p\").forEach(x => x)'''\nprint(len(s))\nEOF": 'parse-dollar-dollar',
    'printf "x\\n" | grep -c "a\\|\\\\$(" ; echo done': 'parse-escaped-subst',
  };
  for (const [cmd, kind] of Object.entries(cases)) assert.equal(kindOf(cmd), kind, cmd);
});

test('钩子建议的改写写法：放行（否则会被反复拦住）', () => {
  for (const cmd of [
    'cd /elsewhere && O="w7"; mkdir -p "$O"; rm -f "${O:?}"/*.zip; echo done',
    'cd /elsewhere && mkdir -p shots && rm -f shots/*.png && echo done',
    'source ~/.zshenv; L="$PWD/w9" && mkdir -p "$L" && rm -f "${L:?}"/*.log && echo done',
    'L=/x/w5 && mkdir -p "$L" && rm -f "${L:?}"/*.log && echo done',
    'mkdir -p w4/st && rm -rf w4/st && mkdir w4/st && echo done',
    'touch "$TMPDIR/pk.bak" && rm -f "$TMPDIR/pk.bak" && echo done',
    'rm -f "${R:?}"/*/probe.out',
    'python3 -I /path/to/scratchpad/edit.py',
  ])
    assert.equal(kindOf(cmd), null, cmd);
});

test('常见的正常命令：不管', () => {
  for (const cmd of [
    'ls -la',
    'rm -f a.txt b.txt',
    'rm -rf node_modules dist',
    'rm -f shots/*.png',
    'rm -rf "$HOME/Library/Caches/foo"',
    'git rm --cached secret.txt',
    'X=/tmp/a; rm -f "$X"',
    'for f in a b; do rm -f "$f.log"; done',
    'echo "rm -rf $UNSET/*"',
    "cat > s.sh <<'EOF'\nrm -rf $UNSET/*\nEOF",
    'node -e "await p.$$(\'.card\')"',
    'grep -n "\\$(date" run.sh',
    'echo $(date) && rm -f out.txt',
    'cmd 2>&1 | tee log && rm -f tmp.txt',
  ])
    assert.equal(kindOf(cmd), null, cmd);
});

test('变量为空的判断：命令里赋过值、环境里有值、循环和 read 读进来的，都不算可能为空', () => {
  assert.equal(kindOf('rm -rf "$NOPE/x"'), 'rm-unset-var');
  assert.equal(kindOf('rm -rf "${NOPE:?}/x"'), null);
  assert.equal(kindOf('NOPE=/a && rm -rf "$NOPE/x"'), null);
  assert.equal(kindOf('export NOPE=/a; rm -rf "$NOPE/x"'), null);
  assert.equal(kindOf('for d in a b; do rm -rf "$d/x"; done'), null);
  assert.equal(kindOf('ls | while read -r d; do rm -rf "$d/x"; done'), null);
  assert.equal(kindOf('while IFS= read -r d; do rm -rf -- "$d"; done < list.txt'), null);
  assert.equal(kindOf('rm -rf "$HOME/x"'), null);
  assert.equal(check('rm -rf "$HOME/x"', {})?.kind, 'rm-unset-var', '环境里没有 HOME 时也算可能为空');
});

test('rm 的目标里有命令替换：拦下', () => {
  assert.equal(kindOf('rm -rf "$(mktemp -d)"/x'), 'rm-substitution');
  assert.equal(kindOf('rm -rf `pwd`/x'), 'rm-substitution');
});

// 2026-12-10 磁盘清理会话连断三次（每次 22～27 分钟）：路径前两段都是变量，内置检查按「变量为空就是根目录」要求批准。
// 下面两组用真实的 Claude Code 2.1.335 在 bypass、不挂任何钩子时逐条实测过（28 条，只删临时目录里现造的空文件夹）。
test('路径前两段都是变量、推不到写死的值：实测会被拦，拦下', () => {
  for (const cmd of [
    'D=/w/a; for n in x y; do p="$D/$n"; [ -e "$p" ] || continue; find "$p" -type d -exec chmod u+w {} +; rm -rf -- "$p"; done',
    'D=/w/b; for n in x y; do p="$D/$n"; rm -rf -- "$p"; done; echo done',
    'D=/w/d; for n in x y; do rm -rf "$D/$n"; done',
    'D=/w/f; for n in x y; do p="$D/$n"; rm -rf -- "${p:?}"; done',
    'D=/w/h; for n in x; do p="$D/$n"; rm -f -- "$p"; done',
    'D=/w/m; for n in x; do rm -rf "$D/$n/nm"; done',
    'D=$(mktemp -d /w/w.XXXX); n=x; rm -rf "$D/$n"',
    'D=$(mktemp -d /w/z.XXXX); n=$(echo x); rm -rf "$D/$n"',
    'D=$(mktemp -d /w/2.XXXX); n=x; p="$D/$n"; mkdir "$p"; rm -rf "$p"',
    'D=/w/x; for n in x; do rm -rf "$D/${n:?}"; done',
    'for n in x; do rm -rf "$TMPDIR/$n"; done',
    'D=/w/c; for n in x; do rm -rf "${D}/${n}"; done',
    'D=/w/h; for n in x; do rm -rf /w/h/zz "$D/$n"; done',
    'D=/w/i; for n in x; do rm -f "$D/$n.log"; done',
    'D=/w/j; for n in x; do rm -rf $D/$n; done',
    'D=/w/k; for n in x; do rmdir "$D/$n"; done',
    'D=/w/v; echo x | while read -r n; do rm -rf "$D/$n"; done',
    // 赋值不一定执行过、或带不出来的，不能当成写死的值（#270 审查 P1-01，第二轮实测 15 条）
    'if true; then D=/w/y1; fi; n=x; rm -rf "$D/$n"',
    'for i in 1; do D=/w/y2; n=x; rm -rf "$D/$n"; done',
    '{ D=/w/x4; n=x; }; rm -rf "$D/$n"',
    'true && D=/w/x6; n=x; rm -rf "$D/$n"',
    'true &&\n  D=/w/x6; n=x; rm -rf "$D/$n"',
    // 变量后面只剩斜杠（审查 P2-03）
    'for d in /w/y5; do rm -rf "$d/"; done',
    'for d in /w/y6; do p="$d/"; rm -rf "$p"; done',
    'D=$(mktemp -d /w/y7.XXXX); p="$D/"; rm -rf "$p"',
    'D=/w/y8; p="$D/"; rm -rf "$p"',
    'D="$TMPDIR/pbx3"; rm -rf "$D/"',
  ])
    assert.equal(kindOf(cmd), 'rm-var-path', cmd);
});

test('路径前两段都是变量，但推得到写死的值、第一段有守护、或中间夹着固定名字：实测放行，不管', () => {
  for (const cmd of [
    'for p in /w/c/x /w/c/y; do rm -rf -- "$p"; done',
    'D=/w/e; p="$D/x"; rm -rf -- "$p"',
    'D=/w/g; for n in x y; do rm -rf -- "${D:?}/${n:?}"; done',
    'p=$(mktemp -d /w/i.XXXX); rm -rf "$p"',
    'D=/w/n; for n in x; do rm -rf "$D/pre-$n"; done',
    'D=/w/o; b=x; rm -rf "$D/$b"',
    'D=$(mktemp -d /w/p.XXXX); rm -rf "$D/x"',
    'D=/w/q; for n in x; do rm -rf "$D/s/$n"; done',
    'for n in x; do rm -rf "/w/r/$n"; done',
    'D=/w/s; for n in x; do p="$D/s/$n"; rm -rf "$p"; done',
    'D=/w/t; for n in x; do p="${D:?}/${n:?}"; rm -rf -- "$p"; done',
    'D=/w/u; f(){ rm -rf "$D/$1"; }; f x',
    'D=/w/y; for n in x; do rm -rf "${D:?}/$n"; done',
    'for n in x; do rm -rf "$TMPDIR/pbz/$n"; done',
    'D=/w/ab; for n in x; do p="$D/$n"; rm -rf "$p/s"; done',
    'D="$TMPDIR/pbd"; n=x; rm -rf "$D/$n"',
    'A=/w; D="$A/af"; n=x; rm -rf "$D/$n"',
    'D=$(mktemp -d /w/g.XXXX); n=x; rm -rf "${D:?}/$n"',
    'D=/w/al; for n in x; do p="${D:?}/$n"; rm -rf "$p/s"; done',
    'D=/w/x1; rm -rf "$D/"',
    'for d in /w/x2; do rm -rf "${d:?}/"; done',
    'D=/w/x5; n=x; for i in 1; do rm -rf "$D/$n"; done',
  ])
    assert.equal(kindOf(cmd), null, cmd);
});

test('循环、条件、花括号里的 rm 也查（原来以 do、then 开头就整段放过）：实测会被拦，拦下', () => {
  const cases = {
    'D=/w/1; for n in "$D/x"; do rm -f "$n"/*.png; done': 'rm-var-glob',
    'D=/w/2; for n in "$D/x"; do rm -rf "$n"/*; done': 'rm-whole-dir',
    'D=/w/4; for n in x; do rm -rf "$(echo $D/x)"; done': 'rm-substitution',
    'D=/w/5; for n in x; do { rm -rf "$D/$n"; }; done': 'rm-var-path',
    'if true; then rm -rf "$NOPE/x"; fi': 'rm-unset-var',
  };
  for (const [cmd, kind] of Object.entries(cases)) assert.equal(kindOf(cmd), kind, cmd);
});

test('unset 过的变量当没赋过值，子 shell 里赋的带不出来：拦下（#270 审查 P1-01）', () => {
  assert.equal(kindOf('D=/safe; n=x; unset D n; rm -rf "$D/$n"'), 'rm-unset-var');
  assert.equal(kindOf('D=/safe\nunset D\nrm -rf "$D"'), 'rm-unset-var');
  assert.equal(kindOf('(D=/safe; n=x); rm -rf "$D/$n"'), 'rm-var-path');
  assert.equal(kindOf('D=/safe; unset D; D=/w; n=x; rm -rf "$D/$n"'), null, '重新赋过值的照常');
});

test('临时赋值、管道和后台里的赋值留不下来，当没赋过（#270 审查 P1-05）', () => {
  for (const cmd of [
    'D=/safe env true\nn=x\nrm -rf "$D/$n"',
    'D=/safe make build; rm -rf "$D/out"',
    'D=/safe | cat\nn=x\nrm -rf "$D/$n"',
    'D=/safe & n=x; rm -rf "$D/$n"',
    'D=/safe |& cat\nn=x\nrm -rf "$D/$n"',
    'D=/safe && ls & n=x; rm -rf "$D/$n"',
    'if x; then D=/safe cmd; fi; rm -rf "$D/out"',
  ])
    assert.equal(kindOf(cmd), 'rm-unset-var', cmd);
  assert.equal(kindOf('n=x\ntrue |& D=/safe\nrm -rf "$D/$n"'), 'rm-var-path', '|& 右边也在子 shell 里');
  // 前面真赋过值的，临时赋值盖不掉它
  assert.equal(kindOf('D=/w; n=x; D=/tmp env true; rm -rf "$D/$n"'), null);
  // 独立赋值、一行赋几个、值里带命令替换或重定向的：照常算赋过
  for (const cmd of [
    'D=/safe\nn=x\nrm -rf "$D/$n"',
    'D=/safe n=x; rm -rf "$D/$n"',
    'export D=/safe n=x; rm -rf "$D/$n"',
    'D=$(mktemp -d "/w/a b.XXXX"); rm -rf "$D/x"',
    'D="$(git rev-parse --show-toplevel 2>/dev/null)"; rm -rf "$D/x"',
    'D=/safe 2>/dev/null; rm -rf "$D/x"',
    'E=~/Library/Application\\ Support/x/evidence; rm -rf "$E/snap2"', // 真实命令，回放时发现误拦
  ])
    assert.equal(kindOf(cmd), null, cmd);
});

test('第一段有守护不等于后面的通配符安全：还有没守护的变量就拦，全守护的放行（#270 审查 P1-03）', () => {
  assert.equal(kindOf('D=/; for n in ""; do rm -rf "${D:?}/$n"/*/; done'), 'rm-var-glob');
  assert.equal(kindOf('D=/w/7; for n in x; do rm -f "${D:?}/$n"/*.png; done'), 'rm-var-glob');
  assert.equal(kindOf('D=/w/7; for n in x; do rm -f "${D:?}/${n:?}"/*.png; done'), null);
  // 只有 :? 是守护；${S%/home/*} 这类裁剪里的星号照旧算通配（真实卡过的一条）
  assert.equal(kindOf('S=/w/home/x; rm -rf "${S%/home/*}"'), 'rm-var-glob');
});

test('单引号里的 $ 是普通字符，不当变量推（#270 审查 P2-02）', () => {
  assert.equal(kindOf("p='$D/$n'; rm -rf \"$p\""), null);
  assert.equal(kindOf('for n in x; do p="$D/$n"; rm -rf "$p"; done'), 'rm-var-path', '双引号照常推');
});

test('rm-var-path 的说明：守护要写在拼路径那一步，写在 rm 那一步没用', () => {
  const hit = check('D=/w/b; for n in x y; do p="$D/$n"; rm -rf -- "$p"; done', ENV);
  const reason = JSON.parse(hookOutput(hit)).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /"\$D\/\$n"/);
  assert.match(reason, /\$\{D:\?\}/);
  assert.match(reason, /拼路径/);
});

test('分段：引号、$( )、${ } 里的分隔符不切；2>&1 不算分隔符', () => {
  assert.deepEqual(segments('a "x; y" && b'), ['a "x; y"', 'b']);
  assert.deepEqual(segments('rm -f "${S:?}"/*.png; c'), ['rm -f "${S:?}"/*.png', 'c']);
  assert.deepEqual(segments('rm -f ${S:?}/x | d'), ['rm -f ${S:?}/x', 'd']);
  assert.deepEqual(segments('echo $(a; b) && c 2>&1'), ['echo $(a; b)', 'c 2>&1']);
});

test('heredoc 正文不当命令看', () => {
  assert.equal(stripHeredocBodies("cat > a <<'EOF'\nrm -rf $X/*\nEOF\necho ok"), "cat > a <<'EOF'\necho ok");
  assert.equal(stripHeredocBodies('cat <<-END\n\trm x\n\tEND\nls'), 'cat <<-END\nls');
  // <<< 是 here-string，后面几行还是命令（原来会被当成 heredoc 正文吞掉，2026-11-20）
  assert.equal(stripHeredocBodies('cat <<<EOF\nrm -rf $X/*'), 'cat <<<EOF\nrm -rf $X/*');
  // 正文连同开头那一行一起交回，调用方可以判断是不是喂给 shell 的
  assert.deepEqual(splitHeredocs("cat <<'A' | bash\ngit push\nA\nls").bodies, [{ opener: "cat <<'A' | bash", body: 'git push' }]);
});

test('拒绝说明：写明类别、命中的写法和怎么改', () => {
  const out = JSON.parse(hookOutput(check('cd /x && rm -f "$O"/*.zip', ENV)));
  const h = out.hookSpecificOutput;
  assert.equal(h.hookEventName, 'PreToolUse');
  assert.equal(h.permissionDecision, 'deny');
  assert.match(h.permissionDecisionReason, /rm-var-glob/);
  assert.match(h.permissionDecisionReason, /\$O\/\*\.zip/);
  assert.match(h.permissionDecisionReason, /\$\{变量:\?\}/);
  assert.match(h.permissionDecisionReason, /不是绕过检查/);
  assert.equal(hookOutput(null), '');
});

test('只管 Bash；没有命令时不管', () => {
  process.env.AGENT_KIT_NO_LOG = '1';
  try {
    assert.equal(run({ tool_name: 'Write', tool_input: { command: 'rm -f "$X"/*' } }), '');
    assert.equal(run({ tool_name: 'Bash', tool_input: {} }), '');
    assert.match(run({ tool_name: 'Bash', tool_input: { command: 'rm -f "$X"/*' } }), /"deny"/);
  } finally {
    delete process.env.AGENT_KIT_NO_LOG;
  }
});

test('真跑一次：命中时输出 deny、记一行日志（不记命令内容）；不命中时什么都不输出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-'));
  const go = command =>
    spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ session_id: 's1', cwd: '/w', tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_KIT_STATE_DIR: dir },
    });
  const hit = go('cd /x && rm -f "$O"/*.zip');
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /"permissionDecision":"deny"/);
  const miss = go('ls -la');
  assert.equal(miss.status, 0, miss.stderr);
  assert.equal(miss.stdout, '');
  const rows = fs.readFileSync(path.join(dir, 'bash-precheck-hits.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['cwd', 'kind', 'session', 'time']);
  assert.equal(rows[0].kind, 'rm-var-glob');
});

test('输入坏了：不报错、不拦', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env: { ...process.env, AGENT_KIT_NO_LOG: '1' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

// ---- kill：pkill -f（全局坑 G-32，2026-11-19）----

test('驿窗 L-33、L-37 的原命令：拦下', () => {
  // L-33（#261）：停自己的基线测试，把 #264、#265 正在跑的全量测试也杀了
  assert.equal(kindOf("pkill -f 'pnpm test'; pkill -f 'cargo test'"), 'kill-pkill-broad');
  // L-37（#282）：全量测试那条 Bash 前面先停旧测试，包着命令的 shell 也匹配上
  assert.equal(kindOf("pkill -f 'cargo test --workspace'; cd /w && pnpm run check && pnpm test > /w/t.log 2>&1"), 'kill-pkill-broad');
});

test('宽泛的 pkill -f 各种写法：拦下', () => {
  for (const cmd of [
    'pkill -9f node',
    'pkill -9 -f "vitest run"',
    'pkill -KILL -f vitest',
    'sudo pkill --full chrome',
    'nohup pkill -lf x',
    'pkill -u me -f "cargo test"',
    'sleep 1 && pkill -f -- -weird',
    'for i in 1 2; do pkill -f "cargo test"; done',
  ])
    assert.equal(kindOf(cmd), 'kill-pkill-broad', cmd);
});

test('不带 -f、模式里有路径或端口或文件名、只是提到 pkill 的命令：不管', () => {
  for (const cmd of [
    'kill 12345',
    // 近 14 天真实记录里按端口、脚本名、路径精确重启自己服务的写法
    'pkill -f "http.server 8791" ; sleep 0.5; echo done',
    'pkill -f "wb_server.py --port 8766"',
    'pkill -f "vite.*--port 5173" 2>/dev/null',
    'pkill -f "/Users/me/Sandbox/worktrees/x/target/debug/postpane"',
    'kill %1',
    'pgrep -fl "/Users/me/Sandbox/worktrees/x/target"',
    'pkill node',
    'pkill -u me -t ttys001 node',
    'pkill -F /w/server.pid',
    'echo "不要用 pkill -f"',
    'git commit -m "拦下 pkill -f"',
    "cat > /w/note.md <<'EOF'\npkill -f 'pnpm test'\nEOF",
  ])
    assert.equal(kindOf(cmd), null, cmd);
});

test('pkill -f 的拒绝说明：讲清为什么、给出 TaskStop 和 pgrep 看清再 kill 的改法', () => {
  const out = JSON.parse(hookOutput(check("pkill -f 'pnpm test'", ENV)));
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason, /G-32/);
  assert.match(reason, /TaskStop/);
  assert.match(reason, /pgrep -fl/);
  assert.doesNotMatch(reason, /危险 rm/);
});

// ---- env：读别的进程的环境变量（全局坑 G-42，2026-11-19）----

test('磁盘瘦身 L-13 第②点的原命令：拦下', () => {
  // 2026-11-18 磁盘瘦身会话（claude/memory 分支）原样：想把会话进程对上桌面版会话，输出里带出了登录令牌明文
  const cmd = `ps eww -o command= -p 1551 | tr ' ' '\\n' | grep -i -E "session|local_|CLAUDE" | cut -c1-160 | head -20`;
  assert.equal(kindOf(cmd), 'env-ps-environment');
});

test('ps 显示环境变量的各种写法、读 /proc/<pid>/environ：拦下', () => {
  for (const cmd of [
    'ps eww -p 3998',
    'ps e -p 1',
    'ps auxe',
    'ps axeww',
    'ps Eww 1',
    'ps -E -o command= -p 94974',
    'ps -axE -ww -o pid,ppid,command | grep abc',
    'ps -wwE -p 1',
    'ps -o command= -E -p 1',
    'sudo ps eww 1',
    '/bin/ps -Eww -p 1',
    'LC_ALL=C ps eww -p 1',
    'PID=$(pgrep -f gateway | head -1); ps eww -p $PID',
    'X=$(ps eww -p 1 | grep -c PATH); echo $X',
    'echo "$(echo "$(ps eww -p 1)")"',
    'echo $(echo a; X=$(ps eww -p 1)', // 外面那层没收尾，里面的也要看
    '# 找 $( 的写法\nX=$(ps eww -p 1)', // 注释、引号里提到的，不耽误看后面的
    '# 找 ` 的写法\nX=$(ps eww -p 1)',
    "grep -c '$(' a.sh; X=$(ps eww -p 1)",
    '# 一个 `\n# 又一个 `\ny=`ps eww -p 1`', // 反引号里的注释，到收尾的反引号为止（#343 审查 P2-17）
    'cat /proc/1/environ',
    "tr '\\0' '\\n' < /proc/$PID/environ",
    'xargs -0 -n1 </proc/self/environ',
    'for p in 1 2; do ps eww -p $p; done',
    'if true; then ps -E -p 1; fi',
  ])
    assert.match(kindOf(cmd) ?? '', /^env-/, cmd);
});

test('平常看进程的写法、只是提到的命令：不管', () => {
  for (const cmd of [
    'ps aux',
    'ps -ef', // macOS 的 -e 是「所有进程」，不是环境变量
    'ps -e -o pid,comm',
    'ps -A | grep electron',
    'ps -axww -o pid,command',
    'ps axo pid,ppid,stat,etime,command',
    'ps -o etime= -p 89175',
    'ps -O etime -p 1',
    'ps -p 1 -o comm=',
    'ps -o pid,lstart,command -p $(pgrep -f "MacOS/PostPane$" | tail -1)',
    'ps -o lstart= -p $(pgrep -x PostPane | head -1)',
    'LC_ALL=en_US.UTF-8 ps -p 1 -o comm=',
    'ps -u me',
    'ps -U root -o pid,command',
    'ps -t ttys001',
    'env | cut -d= -f1',
    'echo "不要用 ps eww"',
    "echo '$('; echo '不要用 ps eww'",
    '# 说明里写了 ` 又写 $(ps eww\nls', // 注释里没收尾的，后面跟着什么都只是文字
    'git commit -m "拦下 ps eww 和 /proc/1/environ"',
    'grep -n environ notes.md',
    "cat > /w/note.md <<'EOF'\nps eww -p 1\nEOF",
  ])
    assert.equal(kindOf(cmd), null, cmd);
});

test('读环境变量的拒绝说明：讲清为什么、给出只核指定名称的改法，不提危险 rm', () => {
  const out = JSON.parse(hookOutput(check('ps eww -p 1', ENV)));
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason, /env-ps-environment/);
  assert.match(reason, /G-42/);
  assert.match(reason, /登录令牌/);
  assert.doesNotMatch(reason, /env\s*\|\s*cut/);
  assert.ok(reason.includes(`node -p 'Object.hasOwn(process.env,"NAME")'`));
  assert.doesNotMatch(reason, /危险 rm/);
  const proc = JSON.parse(hookOutput(check('cat /proc/1/environ', ENV))).hookSpecificOutput.permissionDecisionReason;
  assert.match(proc, /env-proc-environ/);
  assert.match(proc, /\/proc\/1\/environ/);
});

test('G-42 真实多行假数据：排障建议只回名称存在性，不能把下一行值当成变量名', () => {
  const marker = 'SYNTHETIC_CONTINUATION';
  const probe = 'Object.hasOwn(process.env,"NAME")';
  // 只执行固定表达式，不执行从钩子或 Markdown 中提取的任何代码。
  const reason = JSON.parse(hookOutput(check('ps eww', ENV))).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes("node -p '" + probe + "'"));
  assert.doesNotMatch(reason, /\benv\s*\|\s*(?:cut|grep)/);
  for (const [env, expected] of [[{NAME:'line1\n'+marker}, 'true'], [{},'false'], [{NAME:''},'true']]) {
    const p = spawnSync(process.execPath, ['-p', probe], {env,encoding:'utf8'});
    assert.equal(p.status, 0);
    assert.equal(p.stdout.trim(), expected);
    assert.ok(!(p.stdout + p.stderr).includes(marker));
  }
});
