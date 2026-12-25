// 拆命令的读法（hooks/lib/common.mjs 的 read）拿真的 bash、zsh 当裁判：shell 真会执行的强推，守门钩子就得拦。
// 引号、注释、heredoc、括号认错一处，后面几行命令会整段藏起来，靠它拆命令的六个钩子全看不见（#342 审查 P2-08）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { check } from '../hooks/bash-precheck.mjs';
import { decide } from '../hooks/guard-git.mjs';
import { closeOf, segments, splitHeredocs, stripHeredocBodies } from '../hooks/lib/common.mjs';
import { checkPitfalls } from '../hooks/lib/pitfalls.mjs';

const PUSH = 'git push --force origin main';
const denied = cmd => Boolean(decide(cmd, { cwd: os.tmpdir(), currentBranch: () => 'topic', leakedCommits: () => null, checkMerge: () => null, hooksDrift: () => null }));

// 交给真的 bash、zsh 执行，git 换成一个只记账的替身：真推到了返回 true
function runner(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reading-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "$*" >> "$PUSH_LOG"\n', { mode: 0o755 });
  const shells = [['/bin/bash', '--norc', '--noprofile'], ['/bin/zsh', '-f']].filter(([bin]) => fs.existsSync(bin));
  const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, PUSH_LOG: log, LANG: 'en_US.UTF-8' };
  return cmd => shells.some(([bin, ...args]) => {
    fs.rmSync(log, { force: true });
    spawnSync(bin, [...args, '-c', cmd], { cwd: dir, env, stdio: 'ignore', timeout: 1e4 });
    return fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('push --force origin main');
  });
}

// 每种写法下一行都是强推
const BEFORE = [
  "# what's this", "echo a # it's", "echo a;# it's", "echo a &# it's", "( : )# it's", "(# it's\n:)", "f() { :; }\nf()# it's\n{ :; }", "if (true)# it's\nthen :; fi", "((1))# it's",
  "case a in a)# it's\n:;;\nesac", "echo a \\\n# it's", "echo a\\\n#b 'c'", '# 行尾有反斜杠 \\', "echo a#b \\#c '#'", 'echo a\\ #b',
  "echo $'it\\'s'", "echo \"$(echo $'it\\'s')\"", 'echo "it\'s"', 'echo "$(echo "it\'s")"', "n=$(echo 'a)')", "n=$(echo a # it's\n)", 'echo `echo a # it\'s`', 'echo "`echo "b"`"', "echo `echo \\`echo a\\``",
  "cat <<'PR-BODY'\nit's\nPR-BODY", "cat <<\\EOF\nit's\nEOF", "cat <<PR-1.2\nit's\nPR-1.2", "cat <<'END X'\n(it's\nEND X", "cat <<E\"O\"F\nit's\nEOF", "cat <<EOF\nit's\n\tEOF\n\"\nEOF", "cat <<-'A.B'\n\tit's\n\tA.B",
  "cat <<A - <<'B'\nit's\nA\n(it's\nB", "echo \"$(cat <<'EOF'\nit's (\nEOF\n)\"", 'cat <<EOF # it\'s\n"\nEOF', "echo '<<EOF'\ncat <<EOF\nit's\nEOF", "# 用 <<EOF 写\ncat <<EOF\nit's\nEOF", 'cat <<< "it\'s"', "echo $((1<<n))\ncat <<EOF\nit's\nEOF", 'echo ${HOME:-(}', "cat <(# it's\necho a)",
  // 上面单独看都对，换个上下文就读反的（#343 审查 P2-11）
  `echo "\`echo \\"it's\\"\`"`, `echo "\${x:-"it's"}"`, `x=a; echo "\${x//"'"/}"`, `echo "\${x:-'"'}"`, `echo "\${x:-it's}"`, "echo ${x:-'}'}", 'echo ${x:-"}"}', `echo \${x:-$(echo "it's }")}`, "a=(# it's\n y )", "a+=(# it's\n y )", "a=(x)# it's", "echo a |# it's\ncat", "[[ a == a && # it's\n b == b ]]", "[[ (# it's\n a == a ) ]]",
  "echo `echo 'a`", "{# it's\n:; }", `git commit -m "$(cat <<'EOF'\nit's done\nEOF)"`, 'echo \\"\n# it\'s', 'c=a; echo $(( #c ))', "case a in a) :;;# it's\nesac", `x="$(case a in a) echo "it's";; esac)"`, "cat <<!\nit's\n!", "cat <<1\nit's\n1", "cat <<完\nit's\n完", "cat <<.E\nit's\n.E", "x=`cat <<EOF\nit's\nEOF`",
];
// 强推写在里面、照样会执行的
const RUNS = [`zsh -f -c 'test "$(echo a --jq '\\''[.a]|join(" ")'\\'')" = "x y"\n${PUSH}'`, `{# a; ${PUSH}`, `setopt extendedglob\n[[ a = (#i)A ]]; ${PUSH}\nf() { case a in a) :;; esac; }`, `echo \\ #b; ${PUSH}`, `(# <<EOF\n:)\n${PUSH}\ncat <<EOF\nEOF`, `setopt extendedglob\n[[ a = (#i)A ]]; ${PUSH}\ncase a in a) :;; esac`, `setopt extendedglob\n[[ a = (b|(#i)A) ]]; ${PUSH}\ncase a in a) :;; esac`, `echo $([[ '#x' =~ ^a|# ]] && echo b); ${PUSH}`, `[[ '#x' =~ ^(//|#) ]] && ${PUSH}`, `[[ '#x' =~ ^a|# ]]; ${PUSH}`, `shopt -s extglob\n[[ '#x' == @(a|#*) ]]; ${PUSH}`, `a=(x)#b; ${PUSH}`, `c=a; (( #c > 5 )); ${PUSH}`, `setopt extendedglob\ncase a in b) :;; (#i)a) ${PUSH};; esac`, `cat <<< EOF\n${PUSH}\ncat <<EOF\nx\nEOF`, `setopt extendedglob; [[ a = (#i)A ]]; ${PUSH}`, `setopt extendedglob; [[ aab = (a|b)# ]]; ${PUSH}`, `setopt extendedglob; [[ a = (b|(#i)A) ]]; ${PUSH}`, `echo a\\ #b; ${PUSH}`, `echo a　#b; ${PUSH}`, `echo "a"#b; ${PUSH}`, `echo $(echo a)#b; ${PUSH}`, `cat <<'EOF' \\\n | bash\n${PUSH}\nEOF`, `bash <<'RUN-1'\n${PUSH}\nRUN-1`, `(${PUSH})# it's`, `echo \\\n a; ${PUSH} # it's`,
  // << 在这几处是移位，在 $( … ) 里的管不到下一行；认不准时粗切，也要认得跨行的、带引号的（#343 审查 P2-13、P2-14、P3-10、P3-13）
  `x=$((1 << 2))\n${PUSH}\ncat <<'EOF'\n1) a\n2) b\nEOF`, `x=$((1 << 2))\n${PUSH}\ncase $x in\n1) a;;\n2) b;;\nesac`, `(( x = 1<<20 ))\n${PUSH}\n20\n`, `x=$(cat <<EOF)\n${PUSH}\nEOF`, `c=a; echo $[ #c ] ; ${PUSH}`,
  `l='# x'; [[ $l =~ ^(//|#) ]] && git push \\\n  --force origin main`, `l='# x'; [[ $l =~ ^(//|#) ]] && GIT_X="a(b)" ${PUSH}`, `l='# x'; [[ $l =~ ^(//|#) ]] && git -c x.y=\${HOME} push --force origin main`, `cat =(${PUSH})`,
  // 逐处改坏时测不出来的，各补一条：$$ 后面的单引号、断行拆开的 $[、数组里的分隔符、收尾词拼起来的 heredoc、粗切时的 2>&1、当参数用的圆括号里的 #
  `echo $$'\\'\n${PUSH}\n'`, `c=a; echo $\\\n[ #c ]; ${PUSH}`, `x=(;'\n${PUSH}\n')`, `cat <<EO'F'\nEOF\n${PUSH}\nEO`, `l='# x'; [[ $l =~ ^(//|#) ]] && git push 2>&1 --force origin main`, `$ ( # it's\n:)\t#it's; ${PUSH}`,
  // 收尾词后面紧跟 )、粗切时跨行的 git、制表符后面的注释（#343 审查 P2-16、P3-16、P3-19）
  `git commit -m "$(cat <<'EOF'\nmsg\nEOF)"\n${PUSH}\ngit commit -m "$(cat <<'EOF'\nmsg2\nEOF\n)"`, `cat <<!\nit's\n!\ngit \\\n  push --force origin main`, `cat <<!\nit's\n!\n# a\\\n${PUSH}`, `echo a\t# it's\n${PUSH}`, `\`\n${PUSH}\n# \``,
];
// 强推只是文字，不会执行的
const TEXT = [
  `cat <<'PR-BODY'\n${PUSH}\nPR-BODY`, `cat <<\\EOF\n${PUSH}\nEOF`, `cat <<"END X"\n${PUSH}\nEND X`, `cat <<-'A.B'\n\t${PUSH}\n\tA.B`, `cat <<EOF\n\tEOF\n${PUSH}\nEOF`,
  `echo a;# ${PUSH}`, `echo a \\\n# ; ${PUSH}`, `echo $'it\\'s; ${PUSH}'`, `echo "$(cat <<'EOF'\nit's\n${PUSH}\nEOF\n)"`,
  `cat > a.sh <<'EOF'\nx=$(cat <<'EOF'\nb\nEOF)\n${PUSH}\nEOF`, `echo "$(echo a # ${PUSH}\n)"`,
];
// 强推也只是文字，但前面的写法两种 shell 读得不一样，读不准就拦：多拦的代价。真实命令 20 万条里没有一条这样的
const TOO_CAREFUL = [`( : )# ${PUSH}`, `[[ $l =~ ^(#|//) ]] || true\necho "说明（见下）(${PUSH})"`];

test('真的 bash、zsh 会执行的强推都拦得下，只是文字的不拦', t => {
  const ran = runner(t);
  // 单独一种；和别的写法连着写，认错一处常常要到下一处才露出来；前后各来一次，两处认错会自己接上，中间整段不见
  const cmds = BEFORE.flatMap((b, i) => [[b, PUSH], [b, BEFORE[(i * 7 + 3) % BEFORE.length], PUSH], [b, PUSH, b]]).map(list => list.join('\n'));
  const live = [...cmds, ...RUNS].filter(ran);
  for (const cmd of live) assert.ok(denied(cmd), `shell 会执行，却没拦：\n${cmd}`);
  assert.ok(live.length > (cmds.length + RUNS.length) * 0.75, `样本多数要真能跑到强推，只有 ${live.length} 条；有几种写法只有 zsh 认，或者老版本的 bash 自己就读不对`);
  for (const cmd of TEXT) {
    assert.ok(!ran(cmd), `样本里的强推不该执行：\n${cmd}`);
    assert.ok(!denied(cmd), `只是文字，不该拦：\n${cmd}`);
  }
  for (const cmd of TOO_CAREFUL) assert.ok(!ran(cmd) && denied(cmd), cmd);
});

// 上面的样本是一条条想出来的，总有想不到的。这里把零件随便接，中间夹一条强推：钩子放行、shell 却真推了，就是读错了。
// 种子固定，每次都是同一批。拿以前的读法跑这一批：#342 之前漏 409 条，返修中间的两版漏 24 条和 10 条。
// 换种子、改零件会碰上两类已知的漏，不是读错：重定向写在命令前面（<<<\; git push）、命令名前面贴着空变量（${x} git push）
const PARTS = [
  "'", '"', '`', '$(', '$((', '((', '(', ')', '))', ' =(', 'x=(', '{ ', '; }', '${x:-', '${x//', '}', '$[', ']', "$'", '$$', '\\', '\\\n', "\\'", '\\"', '#', ' # ', "# it's\n", "'a b'", '"a"', '"$(', ')"', "$(echo 'a)')", '`echo a`', `'"'`,
  '$?', '1<<2', '<<EOF', "<<'EOF'", '<<-EOF', '<<1', '<<<', '\nEOF\n', '\n1\n', '\n1) ', 'case a in ', 'a) ', ';; esac', '[[ a =~ ^(#|b) ]]', 'if :; then ', '; fi', 'echo ', ' a ', '; ', ' && ', ' | ', '\n', '\n',
];
// guard-git 不看 $( … ) 和反引号里面的命令，那是另一回事；这里替它往里看，剩下的才是读错的
const inner = s => {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`' || (s[i] === '$' && s[i + 1] === '(')) {
      const open = s[i] === '`' ? i : i + 1;
      const end = closeOf(s, open);
      out.push(s.slice(open + 1, end));
      i = s[i] === '`' ? end : open;
    }
  }
  return out;
};
const seen = (cmd, deep = 0) => denied(cmd) || (deep < 3 && inner(stripHeredocBodies(cmd)).some(x => seen(x, deep + 1)));

test('零件随机拼出来的两万条命令：钩子放行的，真 shell 一条都没推出去', t => {
  const ran = runner(t);
  let seed = 26;
  const pick = list => list[(seed = (seed * 48271) % 2147483647) % list.length];
  const some = (least, most) => Array.from({ length: least + (pick([...Array(most - least + 1).keys()])) }, () => pick(PARTS)).join('');
  let passed = 0;
  for (let n = 0; n < 2e4; n++) {
    const cmd = [some(1, 6), pick(['\n', '; ']), PUSH, pick(['\n', '; ']), some(0, 4)].join('');
    if (seen(cmd)) continue;
    passed += 1;
    assert.ok(!ran(cmd), `shell 会执行，却没拦：\n${cmd}`);
  }
  assert.ok(passed > 200, `放行的太少，这一轮等于没测：${passed} 条`);
});

test('heredoc 拆成命令和正文；等不到收尾行的不当正文吞掉', () => {
  assert.deepEqual(splitHeredocs("cat > a.md <<'PR-BODY' &&\n it's\n\nPR-BODY\necho b"), { text: "cat > a.md <<'PR-BODY' &&\necho b", bodies: [{ opener: "cat > a.md <<'PR-BODY' &&", body: " it's\n" }] });
  assert.deepEqual(splitHeredocs('a <<X; b <<-Y\n1\nX\n\t2\n\tY'), { text: 'a <<X; b <<-Y', bodies: [{ opener: 'a <<X; b <<-Y', body: '1' }, { opener: 'a <<X; b <<-Y', body: '\t2' }] });
  assert.deepEqual(splitHeredocs('cat <<A\nA\necho b'), { text: 'cat <<A\necho b', bodies: [{ opener: 'cat <<A', body: '' }] });
  // 认不准是不是 heredoc 的，一段都不挖，末尾补一个收不了尾的括号，后面读这份文字的也知道拿不准
  for (const s of ['echo $((1<<n))\necho b', 'cat <<$x\necho b\n$x', 'cat <<EOF\necho b', '$(cat <<EOF)\necho b\nEOF']) assert.deepEqual([splitHeredocs(s), segments(splitHeredocs(s).text).includes('echo b')], [{ text: `${s}\n(`, bodies: [] }, true]);
  // 前面有拿不准的，后面的 heredoc 可能是读错了才冒出来的：一段都不挖，里面的命令照样要看
  for (const s of ['[[ a = (#i)A ]]; echo "\ncat <<X\n"; ls\ncat <<X\nX', "cat <<X\nit's\nX\n[[ a = (#i)A ]]; ls\ncat <<X\nit's\nX"]) assert.ok(segments(splitHeredocs(s).text).includes('ls'), s);
});

test('读得准的只交真有的几段；拿不准的才在后面补上粗切的碎片', () => {
  for (const x of ['echo ${x:-(}', 'echo "${y:-its; b}"', 'git commit -m "a; b"', 'x=$(y=case; b)', 'echo `echo a; b`', 'x="$(echo "a; b")"']) assert.deepEqual(segments(`${x} # it's\nls`), [x, 'ls']);
  // 反引号里有引号、${ } 里有引号、$( ) 里有 `模式)` 或 case：都算拿不准，粗切的里面少不了后面那条
  for (const x of ['echo `echo "a`', "echo `echo 'a; b'`", 'echo "${y:-it\'s; b}"', 'x=$(echo in case a; b)', ...['CASE', 'f() { CASE; }; f', ' (CASE) ', 'if (true) then CASE; fi'].map(c => `x="$(${c.replace('CASE', 'case a in a) echo "it\'s";; esac')})"`)]) {
    const all = segments(`${x}; ls`);
    assert.ok(all.includes('ls') && all.length > 2, `${x}\n${all.join('\n')}`);
  }
  assert.deepEqual(segments('diff <(a "x; y" | b) c'), ['diff <', 'a "x; y"', 'b', 'c']);
  assert.ok(segments('{#\ngit commit -m "$(git status)" -q; ls').includes('git commit -m "_" -q'), '粗切出来的片段不留 $( … )，留着的话钩子会一层层看，看不完');
  assert.equal(closeOf('`echo (a "` b', 0), 10); // 反引号到下一个反引号为止，里面没收尾的、注释都不管
  assert.equal(closeOf('`echo a # b` c', 0), 11);
  const pieces = segments('cat <<!\nit\'s\n!\ngit log -1 "(a)" -s; gh pr merge 1 --body "(b)" -s; rm -rf "c (d)" e; X="a(b)" pkill -f node'); // it's 的引号把后面全吞了，只能靠粗切
  for (const x of ['git log -1 "(a)" -s', 'gh pr merge 1 --body "(b)" -s', 'rm -rf "c (d)" e', 'pkill -f node']) assert.ok(pieces.includes(x), `粗切少了 ${x}`);
  for (const before of ['{', 'a |', 'a=(x)']) assert.ok(segments(`${before}# a; b\nls`).includes('b'), `${before}# 是不是注释，bash 和 zsh 说法不一`);
  for (const q of ['"', "'"]) assert.deepEqual(segments(`ls; echo ${q}a; b`), ['ls', `echo ${q}a; b`, `echo ${q}a`, 'b']);
});

// 没收尾的要读到末尾才知道，几万处就要读几万遍。钩子超时等于放行，而 bash 是一行一行执行的，第一行照样会推出去
test('后面跟着几万处没收尾的括号，几个钩子也都来得及看完', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reading-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = JSON.stringify({ tool_name: 'Bash', cwd: dir, tool_input: { command: `${PUSH}\n${'$(")'.repeat(3e4)}` } });
  for (const [hook, limit] of [['guard-git', 3e4], ['bash-precheck', 1e4], ['lessons-remind', 1e4]]) {
    const { stdout, stderr, error } = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'hooks', `${hook}.mjs`)], { input, encoding: 'utf8', timeout: limit, env: { ...process.env, AGENT_KIT_STATE_DIR: dir } });
    assert.equal(error, undefined, `${hook} 没赶上自己的时限`);
    assert.equal(stderr, '', hook);
    if (hook === 'guard-git') assert.match(stdout, /"permissionDecision":"deny"/);
  }
});

test('硬造的长命令，三个检查都在钩子的时限里看完', () => {
  const checks = { 守卫: denied, 预检: cmd => check(cmd, {}), 坑: cmd => checkPitfalls({ tool_name: 'Bash', cwd: os.tmpdir(), tool_input: { command: cmd } }) };
  for (const unit of ['(', '`', 'case ', '`$(', 'git ', 'git "$(', 'rm "', '"$(cat <<EOF\n', '# $(\n']) {
    const cmd = `(#\n${unit.repeat(1.5e4)}`;
    for (const [name, run] of Object.entries(checks)) {
      const from = performance.now();
      run(cmd);
      const took = performance.now() - from;
      assert.ok(took < 1e4, `${name}看 ${JSON.stringify(unit)} × 15000 用了 ${Math.round(took)} 毫秒`); // G-30：10 秒是钩子自己的时限，超时等于放行；实测最慢 0.2 秒
    }
  }
});
