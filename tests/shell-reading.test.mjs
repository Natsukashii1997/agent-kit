// 拆命令的读法（hooks/lib/common.mjs 的 read）拿真的 bash、zsh 当裁判：shell 真会执行的强推，守门钩子就得拦。
// 引号、注释、heredoc、括号认错一处，后面几行命令会整段藏起来，靠它拆命令的六个钩子全看不见（#342 审查 P2-08）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decide } from '../hooks/guard-git.mjs';
import { splitHeredocs } from '../hooks/lib/common.mjs';

const PUSH = 'git push --force origin main';
const denied = cmd => Boolean(decide(cmd, { cwd: os.tmpdir(), currentBranch: () => 'topic', leakedCommits: () => null, checkMerge: () => null, hooksDrift: () => null }));

// 每种写法下一行都是强推
const BEFORE = [
  "# what's this", "echo a # it's", "echo a;# it's", "echo a &# it's", "( : )# it's", "(# it's\n:)", "f() { :; }\nf()# it's\n{ :; }", "if (true)# it's\nthen :; fi", "((1))# it's",
  "case a in a)# it's\n:;;\nesac", "echo a \\\n# it's", "echo a\\\n#b 'c'", '# 行尾有反斜杠 \\', "echo a#b \\#c '#'", 'echo a\\ #b',
  "echo $'it\\'s'", "echo \"$(echo $'it\\'s')\"", 'echo "it\'s"', 'echo "$(echo "it\'s")"', "n=$(echo 'a)')", "n=$(echo a # it's\n)", 'echo `echo a # it\'s`', 'echo "`echo "b"`"', "echo `echo \\`echo a\\``",
  "cat <<'PR-BODY'\nit's\nPR-BODY", "cat <<\\EOF\nit's\nEOF", "cat <<PR-1.2\nit's\nPR-1.2", "cat <<'END X'\n(it's\nEND X", "cat <<E\"O\"F\nit's\nEOF", "cat <<EOF\nit's\n\tEOF\n\"\nEOF", "cat <<-'A.B'\n\tit's\n\tA.B",
  "cat <<A - <<'B'\nit's\nA\n(it's\nB", "echo \"$(cat <<'EOF'\nit's (\nEOF\n)\"", 'cat <<EOF # it\'s\n"\nEOF', "echo '<<EOF'\ncat <<EOF\nit's\nEOF", "# 用 <<EOF 写\ncat <<EOF\nit's\nEOF", 'cat <<< "it\'s"', "echo $((1<<n))\ncat <<EOF\nit's\nEOF", 'echo ${HOME:-(}', "cat <(# it's\necho a)",
];
// 强推写在里面、照样会执行的
const RUNS = [`cat <<< EOF\n${PUSH}\ncat <<EOF\nx\nEOF`, `setopt extendedglob; [[ a = (#i)A ]]; ${PUSH}`, `setopt extendedglob; [[ aab = (a|b)# ]]; ${PUSH}`, `setopt extendedglob; [[ a = (b|(#i)A) ]]; ${PUSH}`, `echo a\\ #b; ${PUSH}`, `echo a　#b; ${PUSH}`, `echo "a"#b; ${PUSH}`, `echo $(echo a)#b; ${PUSH}`, `cat <<'EOF' \\\n | bash\n${PUSH}\nEOF`, `bash <<'RUN-1'\n${PUSH}\nRUN-1`, `(${PUSH})# it's`, `echo \\\n a; ${PUSH} # it's`];
// 强推只是文字，不会执行的
const TEXT = [
  `cat <<'PR-BODY'\n${PUSH}\nPR-BODY`, `cat <<\\EOF\n${PUSH}\nEOF`, `cat <<"END X"\n${PUSH}\nEND X`, `cat <<-'A.B'\n\t${PUSH}\n\tA.B`, `cat <<EOF\n\tEOF\n${PUSH}\nEOF`,
  `echo a;# ${PUSH}`, `( : )# ${PUSH}`, `echo a \\\n# ; ${PUSH}`, `echo $'it\\'s; ${PUSH}'`, `echo "$(cat <<'EOF'\nit's\n${PUSH}\nEOF\n)"`,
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
  // 单独一种，再和别的写法连着写：认错一处常常要到下一处才露出来
  const cmds = BEFORE.flatMap((b, i) => [[b], [b, BEFORE[(i * 7 + 3) % BEFORE.length]]]).map(list => [...list, PUSH].join('\n'));
  const live = [...cmds, ...RUNS].filter(ran);
  for (const cmd of live) assert.ok(denied(cmd), `shell 会执行，却没拦：\n${cmd}`);
  assert.ok(live.length > (cmds.length + RUNS.length) * 0.9, `样本多数要真能跑到强推，只有 ${live.length} 条；有几种写法老版本的 bash 自己就读不对`);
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
});
