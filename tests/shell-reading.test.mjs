// 拆命令的读法（hooks/lib/common.mjs 的 read）拿真的 bash、zsh 当裁判：shell 真会执行的强推，守门钩子就得拦。
// 引号、注释、heredoc、括号认错一处，后面几行命令会整段藏起来，靠它拆命令的六个钩子全看不见（#342 审查 P2-08）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decide } from '../hooks/guard-git.mjs';
import { segments, splitHeredocs } from '../hooks/lib/common.mjs';

const PUSH = 'git push --force origin main';
const denied = cmd => Boolean(decide(cmd, { cwd: os.tmpdir(), currentBranch: () => 'topic', leakedCommits: () => null, checkMerge: () => null, hooksDrift: () => null }));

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
const RUNS = [`{# a; ${PUSH}`, `setopt extendedglob\n[[ a = (#i)A ]]; ${PUSH}\nf() { case a in a) :;; esac; }`, `echo \\ #b; ${PUSH}`, `(# <<EOF\n:)\n${PUSH}\ncat <<EOF\nEOF`, `setopt extendedglob\n[[ a = (#i)A ]]; ${PUSH}\ncase a in a) :;; esac`, `setopt extendedglob\n[[ a = (b|(#i)A) ]]; ${PUSH}\ncase a in a) :;; esac`, `echo $([[ '#x' =~ ^a|# ]] && echo b); ${PUSH}`, `[[ '#x' =~ ^(//|#) ]] && ${PUSH}`, `[[ '#x' =~ ^a|# ]]; ${PUSH}`, `shopt -s extglob\n[[ '#x' == @(a|#*) ]]; ${PUSH}`, `a=(x)#b; ${PUSH}`, `c=a; (( #c > 5 )); ${PUSH}`, `setopt extendedglob\ncase a in b) :;; (#i)a) ${PUSH};; esac`, `cat <<< EOF\n${PUSH}\ncat <<EOF\nx\nEOF`, `setopt extendedglob; [[ a = (#i)A ]]; ${PUSH}`, `setopt extendedglob; [[ aab = (a|b)# ]]; ${PUSH}`, `setopt extendedglob; [[ a = (b|(#i)A) ]]; ${PUSH}`, `echo a\\ #b; ${PUSH}`, `echo a　#b; ${PUSH}`, `echo "a"#b; ${PUSH}`, `echo $(echo a)#b; ${PUSH}`, `cat <<'EOF' \\\n | bash\n${PUSH}\nEOF`, `bash <<'RUN-1'\n${PUSH}\nRUN-1`, `(${PUSH})# it's`, `echo \\\n a; ${PUSH} # it's`];
// 强推只是文字，不会执行的
const TEXT = [
  `cat <<'PR-BODY'\n${PUSH}\nPR-BODY`, `cat <<\\EOF\n${PUSH}\nEOF`, `cat <<"END X"\n${PUSH}\nEND X`, `cat <<-'A.B'\n\t${PUSH}\n\tA.B`, `cat <<EOF\n\tEOF\n${PUSH}\nEOF`,
  `echo a;# ${PUSH}`, `( : )# ${PUSH}`, `echo a \\\n# ; ${PUSH}`, `echo $'it\\'s; ${PUSH}'`, `echo "$(cat <<'EOF'\nit's\n${PUSH}\nEOF\n)"`,
  `cat > a.sh <<'EOF'\nx=$(cat <<'EOF'\nb\nEOF)\n${PUSH}\nEOF`,
];

test('真的 bash、zsh 会执行的强推都拦得下，只是文字的不拦', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reading-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "$*" >> "$PUSH_LOG"\n', { mode: 0o755 });
  const shells = [['/bin/bash', '--norc', '--noprofile'], ['/bin/zsh', '-f']].filter(([bin]) => fs.existsSync(bin));
  const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, PUSH_LOG: log, LANG: 'en_US.UTF-8' };
  const ran = cmd => shells.some(([bin, ...args]) => {
    fs.rmSync(log, { force: true });
    spawnSync(bin, [...args, '-c', cmd], { cwd: dir, env, stdio: 'ignore' });
    return fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('push --force origin main');
  });
  // 单独一种；和别的写法连着写，认错一处常常要到下一处才露出来；前后各来一次，两处认错会自己接上，中间整段不见
  const cmds = BEFORE.flatMap((b, i) => [[b, PUSH], [b, BEFORE[(i * 7 + 3) % BEFORE.length], PUSH], [b, PUSH, b]]).map(list => list.join('\n'));
  const live = [...cmds, ...RUNS].filter(ran);
  for (const cmd of live) assert.ok(denied(cmd), `shell 会执行，却没拦：\n${cmd}`);
  assert.ok(live.length > (cmds.length + RUNS.length) * 0.75, `样本多数要真能跑到强推，只有 ${live.length} 条；有几种写法只有 zsh 认，或者老版本的 bash 自己就读不对`);
  for (const cmd of TEXT) {
    assert.ok(!ran(cmd), `样本里的强推不该执行：\n${cmd}`);
    assert.ok(!denied(cmd), `只是文字，不该拦：\n${cmd}`);
  }
});

test('heredoc 拆成命令和正文；等不到收尾行的不当正文吞掉', () => {
  assert.deepEqual(splitHeredocs("cat > a.md <<'PR-BODY' &&\n it's\n\nPR-BODY\necho b"), { text: "cat > a.md <<'PR-BODY' &&\necho b", bodies: [{ opener: "cat > a.md <<'PR-BODY' &&", body: " it's\n" }] });
  assert.deepEqual(splitHeredocs('a <<X; b <<-Y\n1\nX\n\t2\n\tY'), { text: 'a <<X; b <<-Y', bodies: [{ opener: 'a <<X; b <<-Y', body: '1' }, { opener: 'a <<X; b <<-Y', body: '\t2' }] });
  assert.deepEqual(splitHeredocs('cat <<A\nA\necho b'), { text: 'cat <<A\necho b', bodies: [{ opener: 'cat <<A', body: '' }] });
  assert.deepEqual(splitHeredocs('echo $((1<<n))\necho b'), { text: 'echo $((1<<n))\necho b', bodies: [] });
  // 前面有拿不准的，后面的 heredoc 可能是读错了才冒出来的：一段都不挖，里面的命令照样要看
  for (const s of ['[[ a = (#i)A ]]; echo "\ncat <<X\n"; ls\ncat <<X\nX', "cat <<X\nit's\nX\n[[ a = (#i)A ]]; ls\ncat <<X\nit's\nX"]) assert.ok(segments(splitHeredocs(s).text).includes('ls'), s);
});

test('读得准的只交真有的几段；拿不准的才在后面补上粗切的碎片', () => {
  const sure = ['echo ${x:-(}', 'echo "${y:-it\'s; b}"', 'git commit -m "a; b"', 'x=$(echo in case a; b)', 'x=$(y=case; b)', 'x=$(echo $(a) case; b)', 'echo `echo "a`', "echo `echo 'a; b'`"];
  for (const x of sure) assert.deepEqual(segments(`${x} # it's\nls`), [x, 'ls']);
  // bash 3.2 读到 $( ) 里的 `模式)` 就当成收尾，所以这几种也算拿不准；照新的 bash 和 zsh 读，前两段还是准的
  for (const c of ['CASE', 'f() { CASE; }; f', ' (CASE) ', 'if (true) then CASE; fi']) {
    const x = `x="$(${c.replace('CASE', 'case a in a) echo "it\'s";; esac')})"`;
    const all = segments(`${x}; ls`);
    assert.deepEqual([all.slice(0, 2), all.includes('esac')], [[x, 'ls'], true]);
  }
  for (const before of ['(', '{', 'a |', 'a=(x)']) assert.ok(segments(`${before}# a; b\nls`).includes('b'), `${before}# 是不是注释，bash 和 zsh 说法不一`);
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
