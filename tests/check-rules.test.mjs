import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RULES, admissionLines, checkPushed, checkRules, configDrift, report } from '../git-hooks/check-rules.mjs';
import { pushedElsewhere } from '../git-hooks/pre-push.mjs';
import { DEFAULTS, readConfig } from '../git-hooks/config.mjs';

// 共用的规则检查（git-hooks/check-rules.mjs，agent-kit#133）：用例从 my-skills 骨架 0.5.2 搬来，加上各仓库差异改由 scripts/hooks.json 配置的用例。

function tempRoot(t, prefix = 'check-rules-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  return { root, write };
}
const kinds = root => checkRules(root).map(v => `${v.file}:${v.line} ${v.kind}`);

test('通用规则能抓到违规样本，合规样本不误报', t => {
  const { root, write } = tempRoot(t);
  write('src/a.js', 'show(item.createdAt.slice(0, 16));\nshow(beijingTime(item.createdAt));\nshow(item.updatedAt.slice(11, 16)); // 北京时间\n');
  write('server/index.mjs', "server.listen(port);\nserver.listen(port, '127.0.0.1');\n");
  write('server/safe.mjs', "const ok = req => req.headers.origin === undefined;\nserver.listen(port, '127.0.0.1');\n");
  write('scripts/run.sh', 'set -euo pipefail\nif [ -n "$DRY_RUN" ]; then echo dry; fi\nif [ -n "${VERBOSE:-}" ]; then echo v; fi\n# [ -z "$X" ] 注释不算\n');
  write('scripts/loose.sh', 'if [ -z "$X" ]; then echo x; fi\n');
  write('package.json', JSON.stringify({ dependencies: { 'left-pad': '1.0.0' } }, null, 2));
  assert.deepEqual(kinds(root), ['src/a.js:1 time', 'server/index.mjs:1 listen', 'server/index.mjs:1 origin', 'scripts/run.sh:2 optvar', 'package.json:3 deps']);
});

test('G-07：测试文件里临时起的服务不查 listen、origin，别的规则照查（常浩 2026-11-27 定）', t => {
  const { root, write } = tempRoot(t);
  const server = "await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));\n";
  // postpane src/apps/chrome-extension/test/chromium.test.mjs、trainee-hub server/src/*.test.ts 的写法
  write('src/apps/ext/test/chromium.test.mjs', server);
  write('server/src/auth.test.ts', server);
  write('server/src/views/views.spec.tsx', server);
  write('src/__tests__/a.js', server);
  write('server/src/tests/helper.ts', `${server}show(item.createdAt.slice(0, 16));\n`);
  // 真入口照查；名字里带 test 但不是测试文件的也照查
  write('server/src/index.ts', "server.listen(port, '127.0.0.1');\n");
  write('src/latest.js', 'app.listen(port);\n');
  write('src/contest/main.js', "app.listen(port, '127.0.0.1'); // 来源校验见 app.js\n");
  assert.deepEqual(kinds(root), ['src/latest.js:1 listen', 'src/latest.js:1 origin', 'server/src/index.ts:1 origin', 'server/src/tests/helper.ts:2 time']);
});

test('G-08 白名单判定：条件里的赋值不算赋过，现在照报（agent-autoloop 带回）', t => {
  const { root, write } = tempRoot(t);
  // agent-autoloop scripts/install-smoke.sh 的写法：骨架 0.5.2 会把这两行都报出来
  write('scripts/smoke.sh', 'set -eu\nup_pid=""\nif [ -n "$up_pid" ]; then kill "$up_pid"; fi\nif ! files=$(git diff) || [ -z "$files" ]; then echo none; fi\nlocal_x() { local mode=a; [ -n "$mode" ]; }\n[ -z "$OPT" ] && echo opt\n');
  assert.deepEqual(kinds(root), ['scripts/smoke.sh:6 optvar']);
});

test('G-08：注释、字符串、env X=1 cmd 里的「X=」不算赋过值；for、read 读进的变量不报；同一行几个判断逐个查（#141 审查）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -eu',
    '# 用法：DRY_RUN=1 ./a.sh',
    'if [ -n "$DRY_RUN" ]; then echo dry; fi',
    'echo "设 DEBUG=1 看细节"',
    '[[ -n $DEBUG ]] && echo debug',
    'env FOO=1 node x.mjs',
    '[ -z "$FOO" ] && echo foo',
    'for f in *.txt; do [ -n "$f" ] && echo "$f"; done',
    'while IFS= read -r line; do [ -z "$line" ] && continue; done < list',
    'read -r -a parts first <<< "a b"; [ -n "$first" ] && [ -n "$parts" ]',
    'export A=1 B=2; [ -n "$B" ]',
    '[ -n "${A:-}" ] && [ -n "$OTHER" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:7 optvar', 'scripts/a.sh:12 optvar']);
});

test('G-08：引号里的 && ; # 不切、不当注释（#141 审查 P2-01）：echo "x && DEBUG=1" 不算给 DEBUG 赋过值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -eu',
    'echo "dummy && DEBUG=1"',
    '[ -n "$DEBUG" ]',
    "echo 'a; QUIET=1'",
    '[ -z "$QUIET" ]',
    'echo "价格 #1"; REAL=1',
    '[ -n "$REAL" ]',
    'echo "转义 \\" && ESC=1"',
    '[ -n "$ESC" ]',
    'echo "跨行文字开始',
    'MULTILINE=1',
    '文字结束"',
    '[ -n "$MULTILINE" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:9 optvar', 'scripts/a.sh:13 optvar']);
});

test('G-08 白名单：替换内部不认，包含替换值的独立赋值仍认（#141 审查第 2 轮 P2-01）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'DEBUG=1 true',
    '[ -n "$DEBUG" ]',
    'echo $(QUIET=1 true)',
    '[ -n "$QUIET" ]',
    "cat <<'EOF'",
    'TRACE=1',
    'EOF',
    '[ -n "$TRACE" ]',
    '( SUB=1 )',
    '[ -n "$SUB" ]',
    'OUT=$(date +%s) A=1',
    '[ -n "$OUT" ] && [ -n "$A" ]',
    'V=`date`; [ -n "$V" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:9 optvar', 'scripts/a.sh:11 optvar']);
});

test('G-08：跨行命令替换、case、未调用函数和先引用后赋值均不算已赋值（#176）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'OUT=$(', 'DEBUG=1', 'printf x', ')', '[ -n "$DEBUG" ]',
    'case "$mode" in', 'fast) TRACE=1 ;;', 'esac', '[ -n "$TRACE" ]',
    'setup() { DEBUG=1; }', '[ -n "$DEBUG" ]',
    '[ -n "$LATE" ]', 'LATE=1',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:6 optvar', 'scripts/a.sh:10 optvar', 'scripts/a.sh:12 optvar', 'scripts/a.sh:13 optvar']);
});

test('G-08：块内先赋后用有效，&& 右侧赋值无效（#176）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'f() { local X=1; [ -n "$X" ]; }',
    'case "$mode" in',
    'fast) Y=1; [ -n "$Y" ] ;;',
    'slow) [ -n "$Y" ] ;;',
    'esac',
    'for Z in a b; do [ -n "$Z" ]; done',
    'while IFS= read -r line; do [ -n "$line" ]; done',
    'cond && MAYBE=1',
    '[ -n "$MAYBE" ]',
    'cond || MAYBE_OR=1',
    '[ -n "$MAYBE_OR" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:5 optvar', 'scripts/a.sh:10 optvar', 'scripts/a.sh:12 optvar']);
});

test('G-08 白名单判定：分支退出和 if 条件赋值现在照报（#176）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'if test -n "$mode"; then A=1; elif test -n "$other"; then A=2; else A=3; fi',
    '[ -n "$A" ]',
    'if test -n "$mode"; then B=1; fi',
    '[ -n "$B" ]',
    'if ! C=$(cmd); then echo failed; fi',
    '[ -n "$C" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:5 optvar', 'scripts/a.sh:7 optvar']);
});

test('G-08 白名单判定：函数只继承定义前的顶层赋值，定义后的赋值现在照报（#176）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'check() { [ -n "$LATER" ]; }',
    'LATER=1',
    'DEBUG=0',
    '[ -n "$DEBUG" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar']);
});

test('G-08：屏蔽命令替换与 here-doc 中的嵌套赋值；保留外层赋值（#176 返修）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'OUT=$(', 'DEBUG=$(date)', ')', '[ -n "$DEBUG" ]',
    'cat <<EOF', 'DEBUG=$(date)', 'EOF', '[ -n "$DEBUG" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:5 optvar', 'scripts/a.sh:9 optvar']);
});

test('G-08 白名单判定：if 条件赋值和 and-or 后续段现在照报（#176 返修）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'echo ${A:-x}; B=1', '[ -n "$B" ]',
    'if [ "${GITHUB_EVENT_NAME:-}" != pull_request ] ||',
    '  ! files=$(git diff) || [ -z "$files" ]; then echo skip; fi',
    // 赋值前是 &&、引用前是 ||：前面为假时 X=1 被跳过、引用照样执行，要报（#176 审查 P1-13）
    'false || true && X=1 || [ -n "$X" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:6 optvar']);
});

test('G-08：and-or 串第一段赋值对串外有效，后续段赋值无效（#176 返修第 2 次）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'X=$(cmd) || exit 1', '[ -n "$X" ]',
    'Y=$(cmd) && echo ok', '[ -n "$Y" ]',
    'cond && Z=1', '[ -n "$Z" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:7 optvar']);
});

test('G-08 白名单判定：elif 条件赋值和分支外引用现在照报（#176 返修第 2 次）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'if a; then :; elif X=$(cmd); then [ -n "$X" ]; fi',
    '[ -n "$X" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar', 'scripts/a.sh:3 optvar']);
});

test('G-08 白名单判定：跨行 if 条件里的赋值和之后引用都照报（#176 返修第 2 次）', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'if a ||',
    '  ! X=$(cmd) || [ -z "$X" ]; then echo skip; fi',
    '[ -n "$X" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:4 optvar']);
});

test('AGK193-P1-01：顶层赋值继承到 if、case、while、for 内部', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'DEBUG=0',
    'if true; then [ -n "$DEBUG" ]; fi',
    'case x in x) [ -n "$DEBUG" ] ;; esac',
    'while false; do [ -n "$DEBUG" ]; done',
    'for arg; do [ -n "$DEBUG" ]; done',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), []);
});

test('AGK193-P1-02：条件命令的临时环境赋值不算当前 shell 赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'if X=1 sh -c ":"; then :; fi', '[ -n "$X" ]',
    'while X=1 sh -c ":"; do [ -n "$X" ]; done',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:4 optvar']);
});

test('G-08 白名单判定：管道循环体的 read 不记为赋值，普通循环体仍有效', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'X=1 | cat', '[ -n "$X" ]',
    'printf x | read X', '[ -n "$X" ]',
    'X=1 &', '[ -n "$X" ]',
    'cmd | while read -r L; do [ -n "$L" ]; done', '[ -n "$L" ]',
    'while read -r L; do [ -n "$L" ]; done < file',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:7 optvar', 'scripts/a.sh:9 optvar']);
});

test('G-08 白名单：and-or 串里紧挨前一段的赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'if [ "${GITHUB_EVENT_NAME:-}" != pull_request ] ||',
    '  ! files=$(git diff --no-renames --name-only HEAD^1 HEAD 2>/dev/null) || [ -z "$files" ]; then :; fi',
    'P=$(cmd) || [ -z "$P" ]',
    'false || X=1 || true && [ -n "$X" ]',
    'if ! C=$(cmd) || [ -z "$C" ]; then :; fi',
    '[ -n "$C" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:5 optvar', 'scripts/a.sh:7 optvar']);
});

test('G-08 白名单：if/else 每个分支都赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'if true; then',
    '  BUILD_ORIGIN=$(bundle_source "$NEW") || { :; exit 1; }',
    'else',
    '  BUILD_ORIGIN=',
    'fi',
    '[ -n "$BUILD_ORIGIN" ]',
    'if true; then X=1; fi',
    '[ -n "$X" ]',
    'if true; then true || Y=1; else Y=1; fi',
    '[ -n "$Y" ]',
    'if a; then A=1; elif b; then A=2; else A=3; fi',
    '[ -n "$A" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:9 optvar', 'scripts/a.sh:11 optvar']);
});

test('G-08 白名单判定：普通命令组内的赋值不认，组内外引用现在照报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', '{ [ -n "$X" ]; }', 'X=1', '[ -n "$X" ]',
    '{ Y=1; }', '[ -n "$Y" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar', 'scripts/a.sh:6 optvar']);
});

test('AGK193-P2-01：賦值位置取記號起點，不取行內首次同名文本', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', 'set -u\necho X=1; [ -n "$X" ]; X=1\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar']);
});

test('AGK193-P2-02：保留字只在命令位置識別，支持位置参数循环', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'while IFS= read -r line; do printf "%s\\n" done; [ -n "$line" ]; done',
    'for arg; do [ -n "$arg" ]; done',
    'for arg do [ -n "$arg" ]; done',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), []);
});

test('AGK193-P2-03：命令替换括号深度尊重注释和引号', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'OUT=$(', '  # ) in comment', '  DEBUG=1', ')', '[ -n "$DEBUG" ]',
    'OUT=$(printf "%s" "a)b"; HIDDEN=1)', '[ -n "$HIDDEN" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:6 optvar', 'scripts/a.sh:8 optvar']);
});

test('G-08 白名单判定：函数定义后的顶层赋值不继承，现在照报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'check() { [ -n "$X" ]; }', 'check', 'X=1',
    'late() { [ -n "$Y" ]; }', 'Y=1', 'late',
    'unused() { [ -n "$Z" ]; }', 'Z=1',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:8 optvar']);
});

test('G-08 白名单判定：不分析函数调用位置，函数定义后的赋值现在照报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'check() { [ -n "$X" ]; }', 'echo check', 'X=1', 'check',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar']);
});

test('AGK193-P1-07：case 每个模式重新建立分支作用域', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'case value in',
    'a) : ;;',
    'b) X=1; [ -n "$X" ] ;&',
    'c|d) [ -n "$X" ] ;;&',
    '(e) [ -n "$X" ] ;;',
    'esac', '[ -n "$X" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:5 optvar', 'scripts/a.sh:6 optvar', 'scripts/a.sh:8 optvar']);
});

test('AGK193-P1-07：esac 之后回到普通命令，管道照常识别', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'case "$m" in', '  a) : ;;', 'esac', 'printf x | read X', '[ -n "$X" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:6 optvar']);
});

test('G-08 白名单判定：分支内非首段赋值不提升，fi 后全分支赋值有效', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'if true; then true || X=1; else X=1; fi', '[ -n "$X" ]',
    'if true; then Y=1; else Y=1; fi', '[ -n "$Y" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar']);
});

test('AGK193-P1-06：跳过 <<- 的 here-doc 正文及带引号的终止词', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'cat <<-EOF', '\tA=1', '\tEOF', '[ -n "$A" ]',
    "cat <<- 'EOF2'", '\tB=1', '\tEOF2', '[ -n "$B" ]',
    'cat <<-"EOF3"', '\tC=1', '\tEOF3', '[ -n "$C" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:5 optvar', 'scripts/a.sh:9 optvar', 'scripts/a.sh:13 optvar']);
});

test('AGK193-P1-08：管道节点保留外层块路径，并隔离管道赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'check() {', '  DEBUG=0', '  printf x | while read -r line; do [ -n "$DEBUG" ]; done', '}', 'check',
    'if true; then', '  IF_DEBUG=0', '  printf x | while read -r line; do [ -n "$IF_DEBUG" ]; done', 'fi',
    'run() { X=1 | cat; [ -n "$X" ]; }', 'run',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:11 optvar']);
});

test('G-08 白名单：管道段引用继承同块中此前的赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'f() {', '  DEBUG=0', '  printf x | [ -n "$DEBUG" ]', '}', 'f',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), []);
});

test('AGK193-P1-05：只有命令名是 read 才算赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'echo read X', '[ -n "$X" ]',
    'while echo read X; do [ -n "$X" ]; done',
    'IFS= read -r X', '[ -n "$X" ]',
    'while IFS= read -r L; do [ -n "$L" ]; done',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:4 optvar']);
});

test('G-08 白名单判定：命令组不作为块，组内赋值一律不认', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    '{ X=1; } | cat', '[ -n "$X" ]',
    'printf x | { read -r Y; }', '[ -n "$Y" ]',
    '{ Z=1; } &', '[ -n "$Z" ]',
    '{ W=1; }', '[ -n "$W" ]',
    '{ V=1; [ -n "$V" ]; } | cat',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:7 optvar', 'scripts/a.sh:9 optvar', 'scripts/a.sh:10 optvar']);
});

test('AGK193-P1-04：函数里的普通命令组结束时不结束函数', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', 'f() {', '  X=1', '  { :; }', '  [ -n "$X" ]', '}', 'f',
    'g() {', '  { :; }', '  Y=1', '}', '[ -n "$Y" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:12 optvar']);
});

test('G-08 白名单判定：命令组赋值不认，and-or 首段赋值和组内引用照规则判断', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'false && { X=1; }', '[ -n "$X" ]',
    'true || { Y=1; [ -n "$Y" ]; }', '[ -n "$Y" ]',
    'Z=$(c) || { echo no; exit 1; }', '[ -n "$Z" ]',
    'lib() { [ -n "$W" ]; }', 'false && W=1',
    // 条件和命令组里的赋值都不加入白名单。
    'f() {', '  local out rc', '  out=$(ps) && rc=0 || rc=$?', '  if [ "$rc" != 0 ] && { [ "$rc" != 1 ] || [ -n "$out" ]; }; then return 1; fi', '  { [ -n "$out" ]; } | cat', '}', 'f',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar', 'scripts/a.sh:4 optvar', 'scripts/a.sh:5 optvar', 'scripts/a.sh:8 optvar']);
});

test('G-08 白名单判定：函数只继承定义前的无条件顶层赋值，现在照报', t => {
  const run = (source, expected) => {
    const { root, write } = tempRoot(t);
    write('scripts/a.sh', source);
    assert.deepEqual(kinds(root), expected);
  };
  run('set -u\ncheck() { [ -n "$X" ]; }\nfalse && X=1\ncheck\n', ['scripts/a.sh:2 optvar']);
  run('set -u\ncheck() { [ -n "$X" ]; }\ncase "$mode" in fast) if true; then check; fi ;; esac\nX=1\n', ['scripts/a.sh:2 optvar']);
  run('set -u\ncheck() { [ -n "$X" ]; }\nX=1\nif true; then check; fi\n', ['scripts/a.sh:2 optvar']);
  run('set -u\ncheck() { [ -n "$X" ]; }\nX=$(cmd) || exit 1\ncheck\n', ['scripts/a.sh:2 optvar']);
});

test('AGK193-P1-07：case 里嵌 if 再嵌 case，内外分支互不外溢', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'case "$outer" in',
    '  a)',
    '    if true; then',
    '      case "$inner" in',
    '        x)',
    '          X=1',
    '          [ -n "$X" ]',
    '          ;;',
    '        *)',
    '          :',
    '          ;;',
    '      esac',
    '    fi',
    '',
    '    [ -n "$X" ]',
    '    ;;',
    'esac',
    '',
    '[ -n "$X" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:16 optvar', 'scripts/a.sh:20 optvar']);
});

test('G-08 白名单：单引号赋值认作已赋值，字符串里的赋值不认', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u', "DEBUG='0'", '[ -n "$DEBUG" ]', "X='a b'", '[ -n "$X" ]', "echo 'Y=1'", '[ -n "$Y" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:7 optvar']);
});

test('G-08 已知不支持：命令替换紧邻 # 的注释括号当前会漏报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', 'set -u\nOUT=$(# ) comment\nDEBUG=1\n)\n[ -n "$DEBUG" ]\n');
  // 真实情况应第 5 行报 optvar；改扫描器时同步改这条。
  assert.deepEqual(kinds(root), []);
});

test('G-08 白名单判定：函数不继承定义后的顶层赋值，现在照报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', 'set -u\ncheck() { [ -n "$X" ]; }\nY=1 check\nX=1\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar']);
});

test('G-08 白名单判定：赋值后跟重定向不认作赋值，现在照报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', 'set -u\nX=1 >/dev/null\n[ -n "$X" ]\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar']);
});

test('G-08 白名单：认的写法不报', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'X=1',
    'if true; then [ -n "$X" ]; fi',
    'case x in x) [ -n "$X" ] ;; esac',
    'while false; do [ -n "$X" ]; done',
    'for arg in a b; do [ -n "$X" ]; done',
    'X=$(cmd) || exit 1', '[ -n "$X" ]',
    'X=$(cmd) || { echo no; exit 1; }', '[ -n "$X" ]',
    'work() {', '  local X="$1"', '  [ -n "$X" ]', '}',
    'read -r X', '[ -n "$X" ]',
    'while IFS= read -r L; do [ -n "$L" ]; done',
    'for f in a b; do [ -n "$f" ]; done',
    'if true; then Y=1; [ -n "$Y" ]; fi',
    'Z=1', 'check() { [ -n "$Z" ]; }',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), []);
});

test('各仓库的差异写在 scripts/hooks.json：扫哪些目录、扩展名、跳过的目录、依赖白名单、关掉的规则', t => {
  const { root, write } = tempRoot(t);
  write('host/a.ts', 'show(item.createdAt.slice(0, 16));\n');
  write('Sources/App.swift', 'let s = item.createdAt.slice(0, 16)\n');
  write('host/dist/b.ts', 'show(item.createdAt.slice(0, 16));\n');
  write('src/c.js', 'server.listen(port);\n');
  write('package.json', JSON.stringify({ devDependencies: { prettier: '3', typescript: '5' } }, null, 2));
  // 默认值：只扫 src、server，白名单为空
  assert.deepEqual(kinds(root), ['src/c.js:1 listen', 'src/c.js:1 origin', 'package.json:3 deps', 'package.json:4 deps']);
  // agent-autoloop 的写法：扫自己的目录、关掉 G-07 两条（中台靠密钥鉴权）；disk-slim 的写法：带上 Swift；postpane 的写法：跳过 dist
  write('scripts/hooks.json', JSON.stringify({
    说明: ['listen、origin 不用：中台入口靠密钥鉴权'],
    checkRules: { scan: ['host', 'src', 'Sources'], exts: ['.ts', '.js', '.swift'], skipDirs: ['node_modules', 'dist'], allowedDeps: ['prettier', 'typescript'], off: ['listen', 'origin'] },
  }));
  assert.deepEqual(kinds(root), ['host/a.ts:1 time', 'Sources/App.swift:1 time']);
  write('scripts/hooks.json', JSON.stringify({ checkRules: false }));
  assert.deepEqual(checkRules(root), [], 'checkRules 写 false 就整个不查');
});

test('hooks.json 写错了直接报错，不悄悄用默认值', t => {
  const { root, write } = tempRoot(t);
  const names = Object.keys(RULES);
  assert.deepEqual(readConfig(root, names), DEFAULTS, '没有 hooks.json 时全用默认值');
  write('scripts/hooks.json', '{"prePushTests": "npm test",}');
  assert.throws(() => readConfig(root, names), /scripts\/hooks\.json 不是合法 JSON/);
  write('scripts/hooks.json', JSON.stringify({ prepushTests: 'npm test' }));
  assert.throws(() => readConfig(root, names), /不认识的键「prepushTests」/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scna: ['src'] } }));
  assert.throws(() => readConfig(root, names), /checkRules 里不认识的键「scna」/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['G-08'] } }));
  assert.throws(() => readConfig(root, names), /不认识的规则 G-08/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: 'src' } }));
  assert.throws(() => readConfig(root, names), /checkRules\.scan 要是字符串数组/);
  write('scripts/hooks.json', JSON.stringify({ prePushTests: '' }));
  assert.throws(() => readConfig(root, names), /prePushTests 要是非空字符串/);
  // 写了扫描目录却一个都不在：规则检查等于没查，报错；部分不在照常；写空数组是有意不扫（#141 审查 P2-04）
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['srcs', 'servr'] } }));
  assert.throws(() => readConfig(root, names), /checkRules\.scan 写的 srcs、servr 一个都不存在/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scanSh: ['bin'] } }));
  assert.throws(() => readConfig(root, names), /checkRules\.scanSh 写的 bin 一个都不存在/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['scripts', '没有'], scanSh: [] } }));
  assert.deepEqual(readConfig(root, names).checkRules.scan, ['scripts', '没有']);
  // 少装哪个钩子不归仓库自己定（#141 审查 P1-02）
  write('scripts/hooks.json', JSON.stringify({ hooks: ['commit-msg'] }));
  assert.throws(() => readConfig(root, names), /不认识的键「hooks」/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { exts: ['ts'] } }));
  assert.throws(() => readConfig(root, names), /checkRules\.exts 每项要是「\.js」这样以点开头的扩展名/);
  write('scripts/hooks.json', JSON.stringify({ 说明: '只跑快测试', prePushTests: 'npm run test:quick', checkRules: { allowedDeps: ['vite'] } }));
  const cfg = readConfig(root, names);
  assert.equal(cfg.prePushTests, 'npm run test:quick');
  assert.deepEqual(cfg.checkRules, { ...DEFAULTS.checkRules, allowedDeps: ['vite'] }, '只写了的项覆盖默认值');
});

test('命令行：node git-hooks/check-rules.mjs <仓库> 检查那个仓库（CI 上就这样跑）', t => {
  const { root, write } = tempRoot(t);
  const run = () => spawnSync(process.execPath, [path.resolve('git-hooks/check-rules.mjs'), root], { encoding: 'utf8' });
  write('src/a.js', 'show(item.createdAt.slice(0, 16));\n');
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /src\/a\.js:1 {2}show[\s\S]*G-02[\s\S]*通用规则检查未通过：1 处/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['time'] } }));
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /通用规则检查通过/);
  write('scripts/hooks.json', '{');
  const broken = run();
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /规则检查跑不起来：scripts\/hooks\.json 不是合法 JSON/);
});

test('LESSONS 每条要有以层级词开头的「升级」行：真实条目会报错，合规条目和格式样例不误报', t => {
  const { root, write } = tempRoot(t);
  // 前三条摘自 postpane docs/LESSONS.md（2026-11 复盘：50 条里 13 条没有升级行，另有写法不带层级词），只留标题和结构
  const lessons = [
    '# 开发实录与坑', '', '## 怎么写', '', '- 格式样例：', '', '```markdown', '## L-01 <一句话现象>（<YYYY-MM-DD>）', '', '- 升级：未升级。', '```', '', '---', '',
    '## L-01 新目录直接跑 cargo test，桌面程序编译失败（2026-11-04）', '', '- 现象：略。', '- 升级：已写进 AGENTS.md「运行」。', '',
    '## L-16 Chrome 扩展测试 8 条全挂：Playwright 浏览器缓存被本机清理删掉了（2026-11-07）', '', '- 现象：略。', '- 升级：无（环境问题，测试本身的报错已经说清楚了）。', '',
    '## L-29 内置浏览器面板隐藏时截到「卡在半路」的侧栏，误以为布局错乱（2026-11-08）', '', '- 现象：略。', '- 正确做法：略。', '',
    // 剪藏插件 L-02 的真实标题：反引号里的 <all_urls> 不是占位，0.3.0 把整条当格式样例跳过了（漏报）
    '## L-02 声明了 `<all_urls>` 仍无法调用 `captureVisibleTab`（2026-11-02）', '', '- 现象：略。', '',
    '## L-51 合规：未升级的也要带层级词（2026-11-18）', '', '- 现象：略。', '- 升级：〔提醒〕未升级。', '',
    '## L-52 合规：已升级写明去处（2026-11-18）', '', '- 现象：略。', '- 升级：〔机检〕已升级（2026-11-18，#1）：agent-kit git-hooks/check-rules.mjs 的 lessons 规则。', '',
  ].join('\n');
  write('docs/LESSONS.md', lessons);
  assert.deepEqual(checkRules(root).map(v => `${v.file}:${v.line} ${v.kind} ${v.text}`), [
    'docs/LESSONS.md:18 lessons L-01 的「升级」没以层级词开头：- 升级：已写进 AGENTS.md「运行」。',
    'docs/LESSONS.md:23 lessons L-16 的「升级」没以层级词开头：- 升级：无（环境问题，测试本身的报错已经说清楚了）。',
    'docs/LESSONS.md:25 lessons L-29 缺「- 升级：」一行',
    'docs/LESSONS.md:30 lessons L-02 缺「- 升级：」一行',
  ]);
  assert.match(checkRules(root)[0].rule, /〔提醒〕未升级/);
});

test('大改动没写改前改后对照会报错；没到阈值、已新增对照、没有 origin/main 时不报', t => {
  const { root, write } = tempRoot(t, 'check-rules-git-');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const big = () => checkRules(root).filter(v => v.kind === 'bigchange').map(v => v.text);
  const range = (n, from = 0) => Array.from({ length: n }, (_, i) => `src/m${from + i}.js`);
  git('init', '-q', '-b', 'main');
  // 改前已有一节旧的对照：只有本分支新增的才算
  write('CURRENT.md', '# 当前状态\n\n## 起步（2026-11-01）\n\n- 改前改后功能对照：无。\n');
  for (const f of range(136)) write(f, 'export const v = 1;\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  // 规模照 digiworld 提交 0f03467：改 136 个、新增 624 个，共 760 个文件；其中 24 个还没提交
  for (const f of range(136)) write(f, 'export const v = 2;\n');
  for (const f of range(624, 136)) write(f, 'export const v = 1;\n');
  assert.deepEqual(big(), [], '没有 origin/main 时跳过');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('add', '-A', '--', ...range(600)); git('commit', '-q', '-m', 'big');
  assert.deepEqual(big(), ['本分支相对 origin/main 改了 760 个文件（阈值 100），CURRENT.md 没有新增「改前改后功能对照」一节']);
  write('CURRENT.md', '# 当前状态\n\n## 大改（2026-11-18）\n\n### 改前改后功能对照\n\n| 原有功能 | 改后 | 怎么核对的 |\n|---|---|---|\n| 首页四块 | 还在 | 截图对比 |\n\n## 起步（2026-11-01）\n\n- 改前改后功能对照：无。\n');
  assert.deepEqual(big(), [], '新增了对照就通过');
  // 新的起点：对照已在 origin/main 上，再改 99 个不报，到 100 个报
  git('add', '-A'); git('commit', '-q', '-m', 'all');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  for (const f of range(99, 1000)) write(f, 'export const v = 1;\n');
  assert.deepEqual(big(), [], '99 个文件不报');
  write('src/m1099.js', 'export const v = 1;\n');
  assert.deepEqual(big(), ['本分支相对 origin/main 改了 100 个文件（阈值 100），CURRENT.md 没有新增「改前改后功能对照」一节'], '旧对照不算本次的');
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['bigchange'] } }));
  assert.deepEqual(big(), [], '关掉了就不查');
});

// 只看本分支改动的检查（只做电脑版、改前改后对照）要一个临时 git 仓库。用例从 my-skills 骨架 #157（7d5beeb）搬来，scan 改由 hooks.json 配置（agent-kit#186）
function gitRepo(t) {
  const repo = tempRoot(t, 'check-rules-git-');
  repo.git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo.root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  repo.git('init', '-q', '-b', 'main');
  return repo;
}
const only = (root, kind) => checkRules(root).filter(v => v.kind === kind).map(v => `${v.file}:${v.line} ${v.text}`).sort();

test('只做电脑版：scan 里本分支新加的窄屏写法会报（中文、带空格的文件名，已跟踪和未跟踪都查）；已有的、scan 以外、没有 origin/main 时不报', t => {
  const { root, write, git } = gitRepo(t);
  const mobile = () => only(root, 'desktop');
  // 已有项目里原本就有的响应式代码：不报
  write('src/old.css', '.a { color: red; }\n@media (max-width: 768px) { .a { display: none; } }\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  write('src/old.css', '.a { color: blue; }\n@media (max-width: 768px) { .a { display: none; } }\n');
  write('src/page.tsx', '<div className="grid grid-cols-1 md:grid-cols-3">\n<HamburgerMenu />\n<div className="grid grid-cols-3">\n');
  assert.deepEqual(mobile(), [], '没有 origin/main 时跳过');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('src/new.scss', '.b { width: 1440px; }\n@media screen and (max-width: 600px) { .b { width: 100%; } }\n');
  git('add', '-A'); git('commit', '-q', '-m', 'ui');
  write('src/page.tsx', '<div className="grid grid-cols-1 md:grid-cols-3">\n<HamburgerMenu />\n<div className="grid grid-cols-3">\n<BottomNav />\n');
  write('src/首页 样式.css', '.c { color: red; }\n');
  git('add', '-A'); git('commit', '-q', '-m', 'zh');
  write('src/首页 样式.css', '.c { color: red; }\n@media (max-width: 500px) { .c { color: blue; } }\n');
  write('server/views/新 页面.vue', '<BottomNavBar />\n');
  // scan 以外的（测试、文档里写的样例）、node_modules 里的不查
  write('tests/ui.test.mjs', "const s = '<BottomNav />';\n");
  write('docs/示例.html', '<style>@media (max-width: 600px) {}</style>\n');
  write('src/node_modules/lib/x.css', '@media (max-width: 600px) {}\n');
  const all = [
    'server/views/新 页面.vue:1 <BottomNavBar />',
    'src/new.scss:2 @media screen and (max-width: 600px) { .b { width: 100%; } }',
    'src/page.tsx:1 <div className="grid grid-cols-1 md:grid-cols-3">',
    'src/page.tsx:2 <HamburgerMenu />',
    'src/page.tsx:4 <BottomNav />',
    'src/首页 样式.css:2 @media (max-width: 500px) { .c { color: blue; } }',
  ];
  assert.deepEqual(mobile(), all);
  // 用户全局开了 diff.noprefix（文件头没有 b/）也照样认出文件名
  process.env.GIT_CONFIG_PARAMETERS = "'diff.noprefix=true' 'diff.mnemonicPrefix=true'";
  try { assert.deepEqual(mobile(), all); } finally { delete process.env.GIT_CONFIG_PARAMETERS; }
  // 范围跟别的检查一样读 hooks.json 的 checkRules.scan；off 能关掉
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['server'] } }));
  assert.deepEqual(mobile(), ['server/views/新 页面.vue:1 <BottomNavBar />']);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['desktop'] } }));
  assert.deepEqual(mobile(), [], '关掉了就不查');
});

test('只做电脑版（my-skills#157 审查）：新加的源码以「++ 」开头不打断解析；scan 支持多层目录', t => {
  const { root, write, git } = gitRepo(t);
  write('README.md', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  // 新加的第一行本身以「++ 」开头，diff 里显示成「+++ x;」，不能被当成文件头
  write('src/inc.ts', '++ x;\n<HamburgerMenu />\n');
  // 多层 scan 目录；同级的 tests、名字相近的 src2 不查
  write('apps/web/src/App.tsx', '<HamburgerMenu />\n');
  write('apps/web/tests/App.test.tsx', '<HamburgerMenu />\n');
  write('apps/web/src2/Other.tsx', '<HamburgerMenu />\n');
  git('add', '-A');
  assert.deepEqual(only(root, 'desktop'), ['src/inc.ts:2 <HamburgerMenu />']);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['./apps/web/src/'] } }));
  assert.deepEqual(only(root, 'desktop'), ['apps/web/src/App.tsx:1 <HamburgerMenu />']);
});

test('只做电脑版：改名的文件只查改了的行（用户关了 diff.renames 也一样）；未跟踪的符号链接指向目录不让检查崩掉', t => {
  const { root, write, git } = gitRepo(t);
  write('src/old.css', '.a { color: red; }\n@media (max-width: 768px) { .a { display: none; } }\n.b {}\n.c {}\n.d {}\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('mv', 'src/old.css', 'src/new.css');
  write('src/new.css', '.a { color: red; }\n@media (max-width: 768px) { .a { display: none; } }\n.b {}\n.c {}\n.d { color: blue; }\n');
  fs.mkdirSync(path.join(root, 'src', 'dir'), { recursive: true });
  fs.symlinkSync('dir', path.join(root, 'src', 'link.css'));
  assert.deepEqual(only(root, 'desktop'), []);
  process.env.GIT_CONFIG_PARAMETERS = "'diff.renames=false'";
  try { assert.deepEqual(only(root, 'desktop'), []); } finally { delete process.env.GIT_CONFIG_PARAMETERS; }
});

test('找不到本分支起点（origin/main 和 HEAD 不相连）：报 nobase，改前改后对照不再静默当成通过', t => {
  const { root, write, git } = gitRepo(t);
  for (let i = 0; i < 120; i += 1) write(`src/m${i}.js`, 'export const v = 1;\n');
  write('src/page.tsx', '<HamburgerMenu />\n');
  git('add', '-A'); git('commit', '-q', '-m', 'big');
  assert.deepEqual(only(root, 'nobase'), [], '没有 origin/main：新项目还没有远端，照旧跳过');
  // origin/main 指向一段和 HEAD 不相连的历史（浅克隆、远端历史被改写）
  git('switch', '-q', '--orphan', 'other');
  git('commit', '-q', '--allow-empty', '-m', 'unrelated');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-q', '-f', 'main');
  const found = checkRules(root).filter(v => ['nobase', 'bigchange', 'desktop'].includes(v.kind));
  assert.deepEqual(found.map(v => v.kind), ['nobase']);
  assert.match(found[0].rule, /不能当成通过/);
  // 依赖起点的检查都关掉了，就不用找起点；nobase 自己也能关
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['bigchange', 'desktop', 'untested', 'budget', 'admission', 'docrefs', 'chrome'] } }));
  assert.deepEqual(only(root, 'nobase'), []);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['nobase'] } }));
  assert.deepEqual(only(root, 'nobase'), []);
});

test('浅克隆的 CI（actions/checkout 默认只拉一层）：推到 main、拉取请求两种检出都不报 nobase', t => {
  const { root: up, write, git } = gitRepo(t);
  write('src/a.js', 'export const v = 1;\n');
  git('add', '-A'); git('commit', '-q', '-m', 'one');
  write('src/a.js', 'export const v = 2;\n');
  git('add', '-A'); git('commit', '-q', '-m', 'two');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: up, encoding: 'utf8' }).trim();
  // 照 actions/checkout 的做法：init、fetch --depth=1 一个提交到指定的远端引用、检出
  for (const ref of ['refs/remotes/origin/main', 'refs/remotes/pull/1/merge']) {
    const { root } = tempRoot(t, 'check-rules-ci-');
    const run = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    run('init', '-q');
    run('fetch', '-q', '--depth=1', `file://${up}`, `+${sha}:${ref}`);
    run('checkout', '-q', '--detach', ref);
    assert.deepEqual(checkRules(root).map(v => v.kind), [], ref);
  }
});

test('默认扩展名含 .vue、.svelte：组件里的时间截取也查（agent-kit#186 评论）', t => {
  const { root, write } = tempRoot(t);
  write('src/List.vue', '<template>{{ item.createdAt.slice(0, 16) }}</template>\n');
  write('src/Row2.svelte', '<span>{row.updatedAt.slice(11, 16)}</span>\n');
  assert.deepEqual(kinds(root), ['src/List.vue:1 time', 'src/Row2.svelte:1 time']);
});

test('只做电脑版（#187 审查 P1-01）：scan 写成「.」「./」时整个仓库都查', t => {
  const { root, write, git } = gitRepo(t);
  write('README.md', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('src/App.tsx', '<HamburgerMenu />\n');
  write('page.html', '<style>@media (max-width: 600px) {}</style>\n');
  for (const scan of [['.'], ['./']]) {
    write('scripts/hooks.json', JSON.stringify({ checkRules: { scan } }));
    assert.deepEqual(only(root, 'desktop'), ['page.html:1 <style>@media (max-width: 600px) {}</style>', 'src/App.tsx:1 <HamburgerMenu />'], scan[0]);
  }
});

test('只做电脑版（#187 审查 P2-02）：文件名带引号、反斜杠（git 仍会加引号转义），已跟踪和未跟踪都查', t => {
  const { root, write, git } = gitRepo(t);
  write('src/has"quote.css', '.a {}\n');
  write('src/back\\slash.css', '.a {}\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('src/has"quote.css', '.a {}\n@media (max-width: 1px) {}\n');
  write('src/back\\slash.css', '.a {}\n@media (max-width: 2px) {}\n');
  write('src/un"tracked.css', '@media (max-width: 3px) {}\n');
  write('src/un\\tracked.css', '@media (max-width: 4px) {}\n');
  assert.deepEqual(only(root, 'desktop'), [
    'src/back\\slash.css:2 @media (max-width: 2px) {}',
    'src/has"quote.css:2 @media (max-width: 1px) {}',
    'src/un"tracked.css:1 @media (max-width: 3px) {}',
    'src/un\\tracked.css:1 @media (max-width: 4px) {}',
  ]);
});

test('只做电脑版（#187 审查 P2-03）：未跟踪的符号链接不跟到目标去读；读不了的文件跳过，不让检查崩掉', t => {
  const { root, write, git } = gitRepo(t);
  const { root: outside, write: writeOut } = tempRoot(t, 'check-rules-out-');
  write('README.md', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeOut('external.css', '@media (max-width: 600px) {}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.symlinkSync(path.join(outside, 'external.css'), path.join(root, 'src', 'external.css'));
  write('src/locked.css', '@media (max-width: 600px) {}\n');
  fs.chmodSync(path.join(root, 'src', 'locked.css'), 0o000);
  // root 用户读得了 000 的文件，那时这个文件照常被查出来
  const expected = process.getuid?.() === 0 ? ['src/locked.css:1 @media (max-width: 600px) {}'] : [];
  try { assert.deepEqual(only(root, 'desktop'), expected); } finally { fs.chmodSync(path.join(root, 'src', 'locked.css'), 0o644); }
});

test('从 linked worktree 里查：起点照常找到，本分支新加的行照常报（#187 审查）', t => {
  const { root, write, git } = gitRepo(t);
  write('README.md', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const wt = path.join(root, '.wt');
  git('worktree', 'add', '-q', '-b', 'feat', wt);
  fs.mkdirSync(path.join(wt, 'src'));
  fs.writeFileSync(path.join(wt, 'src', 'a.tsx'), '<HamburgerMenu />\n');
  assert.deepEqual(only(wt, 'desktop'), ['src/a.tsx:1 <HamburgerMenu />']);
  assert.deepEqual(only(wt, 'nobase'), []);
});

test('.vue、.svelte 里的 .listen( 和 .js 里一样按 G-07 查（默认扩展名加了这两种以后的范围，#187 审查）', t => {
  const { root, write } = tempRoot(t);
  write('src/Bus.vue', "<script>bus.listen('msg', fn);</script>\n");
  assert.deepEqual(kinds(root), ['src/Bus.vue:1 listen', 'src/Bus.vue:1 origin']);
});

test('点名要手机版的文件列在 hooks.json 的 checkRules.mobileOk 里：名单里的不查 desktop，其余照查；不再认「手机版已点名」注释（常浩 2026-12-02 定）', t => {
  const { root, write, git } = gitRepo(t);
  write('README.md', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('web/src/pages/m/Home.vue', '<BottomNav />\n');
  write('web/src/pages/m/sub/Deep.vue', '<BottomNav />\n');
  write('web/src/pages/m/Home.css', '@media (max-width: 600px) {}\n');
  write('web/src/shared/Nav.tsx', '<HamburgerMenu />\n');
  write('web/src/pages/Desk.tsx', '<BottomNav /> {/* 手机版已点名 */}\n');
  write('web/src/a.b.tsx', '<BottomNav />\n');
  git('add', 'web/src/shared/Nav.tsx');
  const desk = () => only(root, 'desktop');
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['web/src'] } }));
  const all = [
    'web/src/a.b.tsx:1 <BottomNav />',
    'web/src/pages/Desk.tsx:1 <BottomNav /> {/* 手机版已点名 */}',
    'web/src/pages/m/Home.css:1 @media (max-width: 600px) {}',
    'web/src/pages/m/Home.vue:1 <BottomNav />',
    'web/src/pages/m/sub/Deep.vue:1 <BottomNav />',
    'web/src/shared/Nav.tsx:1 <HamburgerMenu />',
  ];
  assert.deepEqual(desk(), all, '注释写「手机版已点名」不再放行');
  // * 不跨目录；? 是一个字符；. 照字面
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['web/src'], mobileOk: ['web/src/pages/m/*.vue', 'web/src/a?b.tsx'] } }));
  assert.deepEqual(desk(), all.filter(l => !/^web\/src\/(?:pages\/m\/Home\.vue|a\.b\.tsx):/.test(l)));
  // ** 跨任意层目录；./ 开头、已跟踪的文件也认
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['web/src'], mobileOk: ['./web/src/pages/m/**', 'web/src/shared/Nav.tsx'] } }));
  assert.deepEqual(desk(), ['web/src/a.b.tsx:1 <BottomNav />', 'web/src/pages/Desk.tsx:1 <BottomNav /> {/* 手机版已点名 */}']);
  // 名单只管 desktop，别的规则照查
  write('web/src/pages/m/Time.vue', '{{ item.createdAt.slice(0, 16) }}\n');
  assert.deepEqual(only(root, 'time'), ['web/src/pages/m/Time.vue:1 {{ item.createdAt.slice(0, 16) }}']);
});

test('checkRules.mobileOk 写错了直接报错：要是字符串数组，每项是相对仓库根目录的路径', t => {
  const { root, write } = tempRoot(t);
  const names = Object.keys(RULES);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { mobileOk: 'web/src/m/*.vue' } }));
  assert.throws(() => readConfig(root, names), /checkRules\.mobileOk 要是字符串数组/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { mobileok: ['x.vue'] } }));
  assert.throws(() => readConfig(root, names), /checkRules 里不认识的键「mobileok」/);
  for (const bad of ['/abs/x.vue', '../x.vue', 'a/../x.vue', '']) {
    write('scripts/hooks.json', JSON.stringify({ checkRules: { mobileOk: [bad] } }));
    assert.throws(() => readConfig(root, names), /checkRules\.mobileOk 每项要是相对仓库根目录的路径/, bad);
  }
});

test('mobileOk 的通配对少见字符也认（#187 审查 P3-03）：? 配一个表情字符，** 跨过名字里带换行的目录', t => {
  const { root, write, git } = gitRepo(t);
  write('README.md', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('web/m/a😀b.vue', '<BottomNav />\n');
  write('web/nl/a\nb/c.vue', '<BottomNav />\n');
  write('web/other.vue', '<BottomNav />\n');
  write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: ['web'], mobileOk: ['web/m/a?b.vue', 'web/nl/**'] } }));
  assert.deepEqual(only(root, 'desktop'), ['web/other.vue:1 <BottomNav />']);
});

// ---- 防臃肿（常浩 2026-12-02「彻底解决只加不减」，#209）----
// 预算和准入都按已提交的那一版判断，所以用例里每一步都提交
function ruleRepo(t) {
  const repo = gitRepo(t);
  repo.commit = (...lines) => { repo.git('add', '-A'); repo.git('commit', '-q', '--allow-empty', ...lines.flatMap(l => ['-m', l])); };
  repo.rebase = () => repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return repo;
}

test('篇幅预算：超了上限的规则文件不能再变大，变小和没超限的照常；别的文件的上限写在 checkRules.budgets', t => {
  const { root, write, commit, rebase } = ruleRepo(t);
  const budget = () => only(root, 'budget');
  // 真实样本：digital-twin 的 AGENTS.md 2026-12-02 是 150,406 字节，上限 20,000
  write('AGENTS.md', 'x'.repeat(150_406));
  write('CLAUDE.md', 'x'.repeat(700));
  write('LESSONS.md', 'x'.repeat(500));
  commit('base');
  assert.deepEqual(budget(), [], '没有 origin/main（新项目）时跳过');
  rebase();
  assert.deepEqual(budget(), [], '存量超限但没再变大：不拦');
  write('AGENTS.md', 'x'.repeat(150_506));
  commit('加 100 字节');
  assert.deepEqual(budget(), ['AGENTS.md:1 AGENTS.md 现在 150506 字节，上限 20000，比 origin/main 上（150406 字节）又大了 100 字节']);
  assert.match(checkRules(root).find(v => v.kind === 'budget').rule, /要加先减/);
  write('AGENTS.md', 'x'.repeat(150_000));
  commit('减下来');
  assert.deepEqual(budget(), [], '超限但变小了：放行');
  // 没超限的文件随便加，直到越过上限
  write('CLAUDE.md', 'x'.repeat(20_000));
  commit('加到正好');
  assert.deepEqual(budget(), []);
  write('CLAUDE.md', 'x'.repeat(20_001));
  commit('多一个字节');
  assert.deepEqual(budget(), ['CLAUDE.md:1 CLAUDE.md 现在 20001 字节，上限 20000，比 origin/main 上（700 字节）又大了 19301 字节']);
  write('CLAUDE.md', 'x'.repeat(700));
  // 别的文件默认不管；写进 budgets 才管，也可以改默认的数字
  write('LESSONS.md', 'x'.repeat(900));
  commit('改回去，LESSONS 变大');
  assert.deepEqual(budget(), []);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { budgets: { 'LESSONS.md': 800, 'AGENTS.md': 200_000 } } }));
  write('AGENTS.md', 'x'.repeat(160_000));
  commit('调设置');
  assert.deepEqual(budget(), ['LESSONS.md:1 LESSONS.md 现在 900 字节，上限 800，比 origin/main 上（500 字节）又大了 400 字节']);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['budget'] } }));
  assert.deepEqual(budget(), []);
});

test('预算和准入看的是已提交的那一版，不看工作区（#213 审查 AK209-P1-02）', t => {
  const { root, write, commit, rebase } = ruleRepo(t);
  const both = () => checkRules(root).filter(v => ['budget', 'admission'].includes(v.kind)).map(v => v.kind);
  write('AGENTS.md', 'x'.repeat(30_000));
  commit('base');
  rebase();
  // 已提交的超限又变大、也没申报；工作区里没提交地缩回去：照样拦（推送出去的是已提交的那一版）
  write('AGENTS.md', 'x'.repeat(30_100));
  commit('加规则不申报');
  write('AGENTS.md', 'x'.repeat(30_000));
  assert.deepEqual(both(), ['budget', 'admission']);
  // 已提交的没问题；工作区里没提交的扩写不连累这次推送
  commit('缩回去');
  write('AGENTS.md', 'x'.repeat(40_000));
  write('CLAUDE.md', 'x'.repeat(40_000));
  assert.deepEqual(both(), []);
});

test('checkRules.budgets、ruleFiles 写错了直接报错', t => {
  const { root, write } = tempRoot(t);
  const names = Object.keys(RULES);
  // 预算只认完整路径：写通配看着合法、实际一个文件都查不到（#213 审查 AK209-P3-01）
  for (const bad of [['AGENTS.md'], { 'AGENTS.md': '20000' }, { 'AGENTS.md': 0 }, { '../AGENTS.md': 10 }, { '/abs.md': 10 }, { 'global/*.md': 10 }, { 'docs/a?.md': 10 }]) {
    write('scripts/hooks.json', JSON.stringify({ checkRules: { budgets: bad } }));
    assert.throws(() => readConfig(root, names), /checkRules\.budgets 要写成/, JSON.stringify(bad));
  }
  write('scripts/hooks.json', JSON.stringify({ checkRules: { ruleFiles: ['../x.md'] } }));
  assert.throws(() => readConfig(root, names), /checkRules\.ruleFiles 每项要是相对仓库根目录的路径/);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { budgets: { 'LESSONS.md': 9 } } }));
  assert.deepEqual(readConfig(root, names).checkRules.budgets, { ...DEFAULTS.checkRules.budgets, 'LESSONS.md': 9 }, '和默认值合并');
});

test('「强制：」怎样算写清：要有找得到的机制，或「不适用」加原因，或「只靠文字」加原因和依据；凑数的、代码块里的示例不算（#213 审查 AK209-P2-03）', () => {
  const ok = text => admissionLines(text).ok;
  for (const good of ['强制：git-hooks/check-rules.mjs 的 budget 规则', '强制: tests/a.test.mjs', '强制：推送前检查的 desktop 规则', '强制：CI 里的 lint', '强制：CI 上的 check-rules 检查', '强制：Makefile 的 check target', '强制：只靠文字，行为变没变要读懂需求才能判，证据：docs/history/a.md', '强制：只靠文字，行为变没变要读懂需求才能判，常浩 2026-12-12 批', '强制：不适用，加的是文档导航不是规则']) assert.equal(ok(good), 1, good);
  // 只有泛泛的「检查」「钩子」、没有名字的不算
  for (const bad of ['强制：check lint', '强制：test target', '强制：hook lint', '强制：CI', '强制：test', '强制：lint', '强制：check', '强制：hook', '强制：test test', '强制：跑一下 test 检查', '强制：abcd', '强制：有', '强制：已经强制了', '强制：提交前检查一遍', '强制：钩子里加一下', '强制：只靠文字', '强制：只靠文字，xxxxxxxx', '强制：只靠文字，没办法', '强制：只靠文字，行为变没变要读懂需求才能判', '强制：只靠文字，行为变没变要读懂需求才能判，证据：有', '强制：只靠文字，行为变没变要读懂需求才能判，常浩批过', '强制：只靠文字，证据：docs/history/a.md', '强制：只靠文字，常浩 2026-12-12 批', '强制：不适用，。。。。。。', '说明里提到 强制：tests/a.test.mjs']) assert.equal(ok(bad), 0, bad);
  assert.equal(ok('写法示例：\n```\n强制：tests/a.test.mjs\n```\n'), 0, '代码块里的是示例');
  assert.equal(ok('写法示例：\n~~~text\n强制：tests/a.test.mjs\n~~~\n强制：tests/b.test.mjs\n'), 1, '波浪线围栏里的也是示例，围栏外的照认');
  assert.equal(ok('标题\n\n强制：tests/a.test.mjs\n强制：只靠文字，判断题机器读不懂需求，常浩 2026-12-12 批\n'), 2);
  assert.deepEqual(admissionLines('强制：只靠文字，判断题机器读不懂需求').textOnly, ['只靠文字，判断题机器读不懂需求'], '没写依据的不放行，但每周清单照样列出来（历史提交就是这样写的）');
  assert.match(admissionLines('强制：只靠文字，判断题机器读不懂需求').bad, /还要写依据：.*证据：.*常浩 YYYY-MM-DD 批/);
  assert.match(admissionLines('强制：abcd').bad, /要写出检查、钩子或测试的名字和位置/);
});

test('新规则准入：规则文件变大的每个提交都要有一行「强制：…」；只靠文字要写原因；一进一出、别的文件不查', t => {
  const { root, write, commit, rebase } = ruleRepo(t);
  const adm = () => only(root, 'admission');
  write('AGENTS.md', '# 规则\n\n- 改脚本跑全量测试。\n');
  write('global/shared/a.md', '甲\n');
  write('docs/guide.md', '说明\n');
  write('scripts/hooks.json', JSON.stringify({ checkRules: { ruleFiles: ['global/**/*.md'] } }));
  commit('base');
  rebase();
  // 构造样本，照常浩 2026-12-02 点名的那类：原全局规则第 3 节用两条文字底线兜「改坏已有功能」
  write('AGENTS.md', '# 规则\n\n- 改脚本跑全量测试。\n- 改变已有功能的行为，必须先列出来。\n');
  assert.deepEqual(adm(), [], '还没提交的不查');
  commit('加一条规则');
  assert.match(adm()[0], /^AGENTS\.md:1 规则文件（AGENTS\.md）比 origin\/main 上多了 \d+ 字节，本分支有 1 个提交让它变大（[0-9a-f]+ 加一条规则），提交说明里写清的「强制：」只有 0 行$/);
  commit('补说明', '强制：只靠文字');
  assert.match(adm()[0], /只有 0 行（「强制：只靠文字」没写清：「只靠文字」后面要跟说得清的原因（至少 6 个字））$/);
  commit('补说明', '强制：只靠文字，行为变没变要读懂需求才能判');
  assert.match(adm()[0], /只有 0 行（.*还要写依据/, '2026-12-12 收紧：一句理由不再放行');
  commit('补说明', '强制：只靠文字，行为变没变要读懂需求才能判，常浩 2026-12-12 批');
  assert.deepEqual(adm(), [], '后面补一次提交写清就放行，不用改历史');
  // 同一条分支再加一条规则：前面那一行不能管两条（2026-12-02 自验时发现「分支里有一行就行」会放过第二条）
  write('global/shared/a.md', '甲\n乙：推送前跑规则检查。\n');
  commit('加乙');
  assert.match(adm()[0], /^AGENTS\.md:1 规则文件（AGENTS\.md、global\/shared\/a\.md）.*本分支有 2 个提交让它变大（[0-9a-f]+ 加一条规则；[0-9a-f]+ 加乙），提交说明里写清的「强制：」只有 1 行/);
  commit('补说明', '强制：有');
  assert.match(adm()[0], /只有 1 行（「强制：有」没写清：要写出检查、钩子或测试的名字和位置/);
  commit('补说明', '强制：git-hooks/check-rules.mjs 的 budget 规则（推送前）');
  assert.deepEqual(adm(), []);
  // 申报不能预存：变大之前多写的一行，抵不了后面新加的规则（2026-12-02 自验时第二次放过，就是这么漏的）
  commit('多写一行', '强制：不适用，这个提交什么规则都没加');
  write('global/shared/a.md', '甲\n乙：推送前跑规则检查。\n丙：每次改动前先默念三遍需求。\n');
  commit('加丙');
  assert.match(adm()[0], /本分支有 3 个提交让它变大（.*加丙），提交说明里写清的「强制：」只有 2 行/);
  commit('补说明', '强制：只靠文字，默念没法由机器看见，证据：docs/history/a.md');
  assert.deepEqual(adm(), []);
  // 一进一出（总量没变大）、从一个规则文件挪到另一个、改的不是规则文件：都不查
  rebase();
  write('AGENTS.md', '# 规则\n\n- 改脚本跑全量测试。\n- 改变已有功能的行为，必须先列出。\n');
  write('docs/guide.md', '说明\n再加一大段说明。\n');
  commit('换一条、改文档');
  assert.deepEqual(adm(), []);
  write('AGENTS.md', '# 规则\n\n- 改脚本跑全量测试。\n');
  write('CLAUDE.md', '- 改变已有功能的行为，必须先列出。\n');
  commit('挪到另一个规则文件');
  assert.deepEqual(adm(), []);
  // 中间有提交变大过、整条分支最后没变大：不查
  write('CLAUDE.md', '- 改变已有功能的行为，必须先列出。\n- 临时加一句。\n');
  commit('加一句');
  assert.equal(adm().length, 1);
  write('CLAUDE.md', '- 改变已有功能的行为，必须先列出。\n');
  commit('又删掉');
  assert.deepEqual(adm(), []);
  write('CLAUDE.md', '- 改变已有功能的行为，必须先列出。\n- 加的是导航。\n');
  commit('加导航', '强制：不适用，加的是文档导航不是规则');
  assert.deepEqual(adm(), []);
});

test('新规则准入：只沿本分支主线记账。合并 main 不欠账；合并带进来的、解决冲突时净增的规则记在合并提交头上；旁支的申报和旁支回到起点都不算（#213 审查 AK209-P1-01、P1-03）', t => {
  const { root, write, git, commit } = ruleRepo(t);
  const adm = () => only(root, 'admission');
  const origin = ref => git('update-ref', 'refs/remotes/origin/main', ref);
  write('AGENTS.md', '# 规则\n\n- 甲\n');
  commit('base');
  origin('HEAD');
  git('branch', 'start');

  // 一、审查给的绕过路径：A 两次加规则都没申报；B 从原始 main 分出、只改文档、带一行合法申报；把 B 合进 A。
  // B 那个提交的规则总量等于起点，但它是旁支，不能把 A 的账清掉，它的申报也不能替 A 还
  git('switch', '-q', '-c', 'a');
  write('AGENTS.md', '# 规则\n\n- 甲\n- 乙：加一条。\n');
  commit('A1 加乙');
  write('AGENTS.md', '# 规则\n\n- 甲\n- 乙：加一条。\n- 丙：再加一条。\n');
  commit('A2 加丙');
  git('switch', '-q', '-c', 'b', 'start');
  write('docs/x.md', '无关\n');
  commit('B1 只改文档', '强制：不适用，这个提交没有加规则');
  git('switch', '-q', 'a');
  git('merge', '-q', '--no-ff', '--no-commit', 'b');
  commit('M 合并 b');
  assert.match(adm()[0], /本分支有 2 个提交让它变大（[0-9a-f]+ A1 加乙；[0-9a-f]+ A2 加丙），提交说明里写清的「强制：」只有 0 行/);
  commit('补 A1', '强制：只靠文字，乙是判断题机器读不懂，常浩 2026-12-12 批');
  assert.equal(adm().length, 1, '两笔账一行不够');
  commit('补 A2', '强制：只靠文字，丙也是判断题机器读不懂，常浩 2026-12-12 批');
  assert.deepEqual(adm(), []);

  // 二、把 main 合进分支：main 上别人加的规则不算本分支的，合并提交不欠账
  git('switch', '-q', '-c', 'main2', 'start');
  write('CLAUDE.md', '- main 上别人加的一大段规则，和本分支无关。\n');
  commit('main 上加规则', '强制：tests/a.test.mjs');
  origin('main2');
  git('switch', '-q', 'a');
  git('merge', '-q', '--no-ff', '--no-commit', 'main2');
  commit('合并 main');
  assert.deepEqual(adm(), []);
  // 合并 main 时顺手再加规则：净增记在这个合并提交头上
  git('reset', '-q', '--hard', 'HEAD~1');
  git('merge', '-q', '--no-ff', '--no-commit', 'main2');
  write('CLAUDE.md', '- main 上别人加的一大段规则，和本分支无关。\n- 丁：合并时顺手塞进来的。\n');
  commit('合并 main（顺手加丁）');
  assert.match(adm()[0], /本分支有 3 个提交让它变大（.*A1 加乙；.*A2 加丙；[0-9a-f]+ 合并 main（顺手加丁）），提交说明里写清的「强制：」只有 2 行/);
  commit('补丁', '强制：git-hooks/check-rules.mjs 的 admission 规则');
  assert.deepEqual(adm(), []);

  // 三、合并别的分支带进来的规则：记在合并提交头上，旁支自己的申报不算，要在主线上再申报一次
  git('switch', '-q', '-c', 'c', 'main2');
  origin('main2');
  git('switch', '-q', '-c', 'side', 'main2');
  write('AGENTS.md', '# 规则\n\n- 甲\n- 戊：旁支加的。\n');
  commit('side 加戊', '强制：tests/b.test.mjs');
  git('switch', '-q', 'c');
  write('docs/y.md', '无关\n');
  commit('c 改文档');
  git('merge', '-q', '--no-ff', '--no-commit', 'side');
  commit('合并 side');
  assert.match(adm()[0], /本分支有 1 个提交让它变大（[0-9a-f]+ 合并 side），提交说明里写清的「强制：」只有 0 行/);
  commit('补说明', '强制：tests/b.test.mjs（side 分支带进来的戊）');
  assert.deepEqual(adm(), []);

  // 三之二、调换合并方向：人站在 side2 上把加了两次规则的 c2 合进来，c2 那两笔并成合并提交头上的一笔，仍然要申报一行。
  // 保证的是「主线上每次净增长都有申报」，不是每个底层提交各有一行（#213 审查第 3 轮定的口径）
  git('switch', '-q', '-c', 'c2', 'main2');
  write('AGENTS.md', '# 规则\n\n- 甲\n- 庚\n');
  commit('c2 加庚');
  write('AGENTS.md', '# 规则\n\n- 甲\n- 庚\n- 辛\n');
  commit('c2 加辛');
  git('switch', '-q', '-c', 'side2', 'main2');
  write('docs/z.md', '无关\n');
  commit('side2 改文档');
  git('merge', '-q', '--no-ff', '--no-commit', 'c2');
  commit('反向合并 c2');
  assert.match(adm()[0], /本分支有 1 个提交让它变大（[0-9a-f]+ 反向合并 c2），提交说明里写清的「强制：」只有 0 行/);
  commit('补 c2', '强制：只靠文字，庚和辛都是判断题机器读不懂，常浩 2026-12-12 批');
  assert.deepEqual(adm(), []);
  git('switch', '-q', 'c');

  // 四、CI 检出的 PR 合成合并提交：第一个父提交是 main，主线要走到 PR 自己的提交上
  git('switch', '-q', '--detach', 'main2');
  git('merge', '-q', '--no-ff', '--no-commit', 'c');
  commit('Merge c into main2');
  assert.deepEqual(adm(), [], 'PR 自己的提交申报过，合成的合并提交不欠账');
  git('switch', '-q', '-c', 'd', 'main2');
  write('AGENTS.md', '# 规则\n\n- 甲\n- 己：没申报。\n');
  commit('d 加己');
  git('switch', '-q', '--detach', 'main2');
  git('merge', '-q', '--no-ff', '--no-commit', 'd');
  commit('Merge d into main2', '强制：不适用，合成的合并提交上写的不算数才对');
  assert.equal(adm().length, 0, '合成合并提交也在主线上，它写的申报算数：CI 上的合并提交由 GitHub 生成，写不进这一行');
});

test('推的不是当前检出的分支：那个提交也查预算和准入（#213 审查 AK209-P1-04）', t => {
  const { root, write, git, commit, rebase } = ruleRepo(t);
  write('AGENTS.md', 'x'.repeat(30_000));
  commit('base');
  rebase();
  git('switch', '-q', '-c', 'bloat');
  write('AGENTS.md', 'x'.repeat(30_100));
  commit('加规则不申报');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  git('switch', '-q', 'main');
  assert.deepEqual(checkRules(root).map(v => v.kind), [], '当前检出的 main 没问题');
  assert.deepEqual(checkPushed(root, sha).map(v => v.kind), ['budget', 'admission']);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.deepEqual(checkPushed(root, head), [], '就在 origin/main 上的提交不用查');
  // 钩子从标准输入里挑出「不是 HEAD」的提交；删除远端分支、推标签不算
  const zero = '0'.repeat(40);
  const input = `refs/heads/main ${head} refs/heads/main ${zero}\nrefs/heads/bloat ${sha} refs/heads/bloat ${zero}\n(delete) ${zero} refs/heads/old ${sha}\nrefs/tags/v1 ${sha} refs/tags/v1 ${zero}\nrefs/heads/bloat2 ${sha} refs/heads/bloat2 ${zero}\n`;
  assert.deepEqual(pushedElsewhere(input, head), [sha]);
  // 看的是远端那一列：本地标签当来源推到远端分支要查；本地分支推到远端标签不查
  assert.deepEqual(pushedElsewhere(`refs/tags/t ${sha} refs/heads/from-tag ${zero}\n`, head), [sha]);
  assert.deepEqual(pushedElsewhere(`refs/heads/bloat ${sha} refs/tags/t ${zero}\nrefs/tags/t ${sha} refs/tags/t ${zero}\n`, head), []);
  assert.deepEqual(pushedElsewhere('', head), []);
});

// ---- 文档指路（#332）----  什么算指路、断没断的判定在 tests/doc-refs.test.mjs，这里只管「拦谁」
test('文档指路：只拦本分支弄断的和新写就断的，原来就断的不拦；删文件、改标题、删整个目录都抓得到', t => {
  const { root, write, git, commit, rebase } = ruleRepo(t);
  const docs = () => only(root, 'docrefs');
  write('AGENTS.md', '## 分工\n\n交接见 [OPERATIONS](docs/OPERATIONS.md)，脚本 `tools/a.mjs`，早就没了的 [旧](docs/早没了.md)\n');
  write('docs/OPERATIONS.md', '## 交接写法\n\n照 AGENTS.md「分工」\n');
  write('tools/a.mjs', '// 见 docs/OPERATIONS.md「交接写法」\n');
  write('src/a.mjs', '// 见 docs/OPERATIONS.md「交接写法」\n');
  commit('base');
  assert.deepEqual(docs(), [], '没有 origin/main（新项目）时跳过');
  rebase();
  assert.deepEqual(docs(), [], '原来就断的不拦');
  write('src/b.mjs', 'export const v = 1;\n');
  commit('不相干的改动');
  assert.deepEqual(docs(), []);
  // 改了标题：指过去的两处都报
  write('docs/OPERATIONS.md', '## 交接怎么写\n\n照 AGENTS.md「分工」\n');
  commit('改标题');
  assert.deepEqual(docs(), ['src/a.mjs:1 docs/OPERATIONS.md「交接写法」：docs/OPERATIONS.md 里没有这一节', 'tools/a.mjs:1 docs/OPERATIONS.md「交接写法」：docs/OPERATIONS.md 里没有这一节']);
  assert.match(checkRules(root).find(v => v.kind === 'docrefs').rule, /一起改.*agent-kit `docs\/x\.md`.*doc-refs\.mjs/s);
  // 整份删掉：链接断了；指着它的小节引用也要报，不能因为文件没了就认不出来
  git('rm', '-q', 'docs/OPERATIONS.md');
  commit('删文档');
  assert.deepEqual(docs(), ['AGENTS.md:3 ](docs/OPERATIONS.md)：没有 docs/OPERATIONS.md', 'src/a.mjs:1 docs/OPERATIONS.md「交接写法」：没有 docs/OPERATIONS.md', 'tools/a.mjs:1 docs/OPERATIONS.md「交接写法」：没有 docs/OPERATIONS.md']);
  // 删掉整个顶层目录：反引号路径靠顶层目录名认，目录没了也要认得出
  write('docs/OPERATIONS.md', '## 交接写法\n\n照 AGENTS.md「分工」\n');
  git('rm', '-q', '-r', 'tools');
  commit('恢复文档，删 tools');
  assert.deepEqual(docs(), ['AGENTS.md:3 `tools/a.mjs`：没有 tools/a.mjs']);
  // 新写就断的
  write('tools/a.mjs', 'x\n');
  write('docs/新.md', '[a](没写对.md)，见 docs/没写对.md「一节」\n');
  commit('新文档');
  assert.deepEqual(docs(), ['docs/新.md:1 ](没写对.md)：没有 docs/没写对.md', 'docs/新.md:1 docs/没写对.md「一节」：没有 docs/没写对.md']);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['docrefs'] } }));
  assert.deepEqual(docs(), [], '可以关');
});

test('文档指路：改名的文档按原来的名字比，原来就断的不算新断；因为搬走才断的照报；新纳入检查范围的旧文档也只算原来就断', t => {
  const { root, write, git, commit, rebase } = ruleRepo(t);
  const docs = () => only(root, 'docrefs');
  const body = '一段够长的正文，让 git 认得出这是改名。\n'.repeat(20);
  write('AGENTS.md', '## 分工\n');
  write('docs/a.md', `[邻居](b.md) [早断了](没有.md) \`docs/早没了.md\`\n${body}`);
  write('docs/b.md', '# b\n');
  write('docs/tasks/旧任务.md', `[也断了](没有二.md)\n${body}`);
  commit('base');
  rebase();
  write('docs/sub/x.md', '# x\n');
  git('mv', 'docs/a.md', 'docs/sub/a.md');
  git('mv', 'docs/tasks/旧任务.md', 'docs/转正.md');
  write('AGENTS.md', '## 分工\n\n[a](docs/sub/a.md)\n');
  commit('搬文档，从入口链接过去');
  git('config', 'diff.renames', 'false');
  assert.deepEqual(docs(), ['docs/sub/a.md:1 ](b.md)：没有 docs/sub/b.md']);
  assert.deepEqual(only(path.join(root, 'docs'), 'docrefs'), ['sub/a.md:1 ](b.md)：没有 sub/b.md'], '项目在仓库子目录里，改名照样认得');
});

test('文档指路：看已提交的，不看工作区；推的不是当前分支也查；项目在仓库子目录里时只看子目录', t => {
  const { root, write, git, commit, rebase } = ruleRepo(t);
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  write('AGENTS.md', '## 分工\n');
  write('sub/AGENTS.md', '## 页面\n');
  commit('base');
  rebase();
  write('AGENTS.md', '## 分工\n\n[a](没有.md)\n');
  assert.deepEqual(only(root, 'docrefs'), [], '没提交的不连累这次推送');
  git('switch', '-q', '-c', 'broken');
  write('sub/AGENTS.md', '## 页面\n\n[b](没有.md)\n');
  commit('写断了');
  const sha = head();
  write('AGENTS.md', '## 分工\n');
  assert.deepEqual(only(root, 'docrefs'), ['AGENTS.md:3 ](没有.md)：没有 没有.md', 'sub/AGENTS.md:3 ](没有.md)：没有 sub/没有.md'], '工作区改好了还没提交，照拦');
  assert.deepEqual(only(path.join(root, 'sub'), 'docrefs'), ['AGENTS.md:3 ](没有.md)：没有 没有.md']);
  git('checkout', '-q', '--', '.');
  git('switch', '-q', 'main');
  assert.deepEqual(only(root, 'docrefs'), []);
  assert.deepEqual(checkPushed(root, sha).filter(v => v.kind === 'docrefs').map(v => `${v.file}:${v.line}`), ['AGENTS.md:3', 'sub/AGENTS.md:3']);
  assert.deepEqual(checkPushed(root, head()), []);
});

test('设置文件有没提交的改动：直接拦，不按那份设置查（#213 审查 AK209-P1-02）', t => {
  const { root, write, commit, rebase } = ruleRepo(t);
  write('AGENTS.md', 'x'.repeat(30_000));
  assert.equal(configDrift(root), '', '还没有提交时不管');
  commit('base');
  rebase();
  write('AGENTS.md', 'x'.repeat(30_100));
  commit('加规则不申报');
  const lines = [];
  const log = { log: l => lines.push(l), error: l => lines.push(l) };
  assert.equal(report(root, log), 1);
  // 审查给的路径：临时在工作区把检查整个关掉再推
  write('scripts/hooks.json', JSON.stringify({ checkRules: false }));
  assert.match(configDrift(root), /scripts\/hooks\.json 有没提交的改动（\?\?）.*先提交或还原/);
  lines.length = 0;
  assert.equal(report(root, log), 1, '没提交的设置不生效，照样拦');
  assert.match(lines.join('\n'), /有没提交的改动/);
  // 提交了才算数（提交了就在 diff 里看得见，每周清单也会列出来）
  commit('关掉检查');
  assert.equal(configDrift(root), '');
  assert.equal(report(root, log), 0);
  write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['admission'] } }));
  assert.match(configDrift(root), /有没提交的改动（M）/);
});

// #176 改成白名单保守判定（2026-12-07）：认不出的写法一律当没赋过、照报。下面是 ChatGPT 审查各轮列出的漏报写法，
// 每段之后的引用都必须报出来；先于重写单独提交，重写前在旧判定上验红。
test('G-08 白名单反例：审查列出的漏报写法全部要报（#176 改判定方式）', t => {
  const { root, write } = tempRoot(t);
  const cases = [
    ['P1-05 参数里的 read', ['echo read X', '[ -n "$X" ]']],
    ['P1-05 重定向目标叫 read', ['> read read X </dev/null', '[ -n "$read" ]']],
    ['P1-08 命令组进管道', ['{ X=1; } | cat', '[ -n "$X" ]']],
    ['P1-08 命令组带重定向进管道', ['{ X=1; } 2>/dev/null | cat', '[ -n "$X" ]']],
    ['P1-08 命令组放后台', ['{ X=1; } &', '[ -n "$X" ]']],
    ['P1-10 if 分支里的条件赋值', ['if true; then true || X=1; else X=1; fi', '[ -n "$X" ]']],
    ['P1-11 条件赋值后调用函数', ['check() { [ -n "$X" ]; }', 'false && X=1', 'check']],
    ['P1-11 case 里调用、之后才赋值', ['check() { [ -n "$X" ]; }', 'case "$m" in fast) check ;; esac', 'X=1']],
    ['P1-11 ! 前缀调用', ['check() { [ -n "$X" ]; }', '! check', 'X=1']],
    ['P1-11 重定向前缀调用', ['check() { [ -n "$X" ]; }', '> /dev/null check', 'X=1']],
    ['P1-11 赋值前缀调用', ['check() { [ -n "$X" ]; }', 'Y=1 check', 'X=1']],
    ['函数不继承 if 块里的赋值', ['if true; then X=1; check() { [ -n "$X" ]; }; fi']],
    ['P1-12 命令组作 and-or 首段', ['{ :; } || X=1', '[ -n "$X" ]']],
    ['and-or 后的命令组', ['false && { X=1; }', '[ -n "$X" ]']],
    ['管道里的赋值', ['X=1 | cat', '[ -n "$X" ]']],
    ['后台赋值', ['X=1 &', '[ -n "$X" ]']],
  ];
  for (const [name, lines] of cases) {
    write('scripts/a.sh', ['set -u', ...lines].join('\n') + '\n');
    const refLine = lines.findIndex(l => /\[ -n "\$/.test(l)) + 2;
    assert.ok(kinds(root).includes(`scripts/a.sh:${refLine} optvar`), `${name}：第 ${refLine} 行应报 G-08，实际 ${JSON.stringify(kinds(root))}`);
  }
});

test('AGK193-P1-13：and-or 串里紧挨前一段的赋值，只有运算符相同（或它是串首）才算一定执行', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'true || X=1 && [ -n "$X" ]',
    'false && Y=1 || [ -n "$Y" ]',
    'A=$(c) || [ -z "$A" ]',
    'true || ! B=$(c) || [ -z "$B" ]',
    'true && C=1 && [ -n "$C" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:2 optvar', 'scripts/a.sh:3 optvar']);
});

test('AGK193-P1-14：if/else 全分支合并只在整个 if 命令一定在当前 shell 执行时', t => {
  const { root, write } = tempRoot(t);
  const cases = [
    ['and-or 后段的 if', ['false && if true; then', '  X=1', 'else', '  X=2', 'fi', '[ -n "$X" ]'], 7],
    ['进管道的 if', ['if true; then', '  X=1', 'else', '  X=2', 'fi | cat', '[ -n "$X" ]'], 7],
    ['放后台的 if', ['if true; then', '  X=1', 'else', '  X=2', 'fi &', 'wait', '[ -n "$X" ]'], 8],
  ];
  for (const [name, lines, line] of cases) {
    write('scripts/a.sh', ['set -u', ...lines].join('\n') + '\n');
    assert.deepEqual(kinds(root), [`scripts/a.sh:${line} optvar`], name);
  }
  write('scripts/a.sh', ['set -u', 'if true; then', '  X=1', 'else', '  X=2', 'fi', '[ -n "$X" ]', 'if a; then Y=1; else Y=2; fi; [ -n "$Y" ]'].join('\n') + '\n');
  assert.deepEqual(kinds(root), [], '独立的 if/else 仍合并');
});

test('AGK193-P1-14：elif、while 条件里嵌套的 if 不提升赋值', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', ['set -u', 'if true; then', '  :', 'elif if true; then', '  X=1', 'else', '  X=2', 'fi; then', '  :', 'fi', '[ -n "$X" ]'].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:11 optvar'], 'elif 条件里的 if');
  write('scripts/a.sh', ['set -u', 'while if true; then Y=1; else Y=2; fi; false; do :; done', '[ -n "$Y" ]'].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar'], 'while 条件里的 if');
});

test('AGK193-P1-15：不同 and-or 串不得共享编号', t => {
  const { root, write } = tempRoot(t);
  write('scripts/a.sh', [
    'set -u',
    'if true; then :; fi || X=1',
    'if true; then :; fi && Y=1 && [ -n "$X" ]',
    'for i in a; do :; done && Z=1 && [ -n "$Z" ]',
  ].join('\n') + '\n');
  assert.deepEqual(kinds(root), ['scripts/a.sh:3 optvar']);
});

test('AGK193-P1-14：每层 if / 循环各自记条件状态，内层结束不抹掉外层（连续嵌套、then / do 识别）', t => {
  const { root, write } = tempRoot(t);
  const cases = [
    ['elif 条件里连续两个内层 if', ['', 'if true; then', '  :', 'elif if true; then :; else :; fi; if true; then', '  X=1', 'else', '  X=2', 'fi; false; then', '  :', 'fi', '', '[ -n "$X" ]'], 13],
    ['条件里嵌 if 之后外层 then 仍建分支', ['if if true; then :; fi; false; then X=1; fi; [ -n "$X" ]'], 2],
    ['while 条件里嵌 if 之后 do 仍建循环体', ['while if true; then :; fi; false; do X=1; done', '[ -n "$X" ]'], 3],
    ['elif 条件里嵌套 if 之后的赋值不认', ['if true; then :; elif if a; then :; fi; X=1; then :; fi; [ -n "$X" ]'], 2],
    ['until 条件里连续嵌套 if', ['until if a; then :; fi; if b; then Y=1; else Y=2; fi; true; do :; done; [ -n "$Y" ]'], 2],
  ];
  for (const [name, lines, line] of cases) {
    write('scripts/a.sh', ['set -u', ...lines].join('\n') + '\n');
    assert.deepEqual(kinds(root), [`scripts/a.sh:${line} optvar`], name);
  }
  write('scripts/a.sh', ['set -u', 'if a; then', '  X=1', 'else', '  X=2', 'fi', '[ -n "$X" ]', 'while read -r L; do if a; then Z=1; else Z=2; fi; [ -n "$Z" ]; done < f'].join('\n') + '\n');
  assert.deepEqual(kinds(root), [], '独立 if/else、循环体里的独立 if/else 仍合并');
});
