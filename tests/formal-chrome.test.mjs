// G-55（agent-kit#340）：写文件、执行命令、推送三处都拦「后台启动正式版 Chrome」，普通提到的不拦。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRules } from '../git-hooks/check-rules.mjs';
import { checkTool, launchesFormalChrome } from '../hooks/lib/formal-chrome.mjs';

// 样本拼出来，免得这份测试自己被推送检查拦下
const G = ['Google', 'Chrome'].join(' ');
const BIN = `/Applications/${G}.app/Contents/MacOS/${G}`;
const ESC = BIN.replaceAll(' ', '\\ ');
const bash = command => Boolean(checkTool({ tool_name: 'Bash', tool_input: { command } }));
const write = (file_path, content) => Boolean(checkTool({ tool_name: 'Write', tool_input: { file_path, content } }));

test('真实出过问题的写法：代码行全部认出', () => {
  for (const line of [
    `const CHROME = '${BIN}';`, // my-skills ui-styles
    `CHROME = ["${BIN}", "google-chrome", "chromium"]`, // my-skills excel-aura
    `const chromeBin = process.env.CHROME || '${BIN}';`, // carvomoto e2e
    `export const CHROME = [process.env.CHROME_BIN, headlessShell(), '${BIN}', '/usr/bin/google-chrome'].find(p => p)`, // personal-ai-os
    `CHROME=${ESC}`,
    `const browser = await chromium.launch({ ${'channel'}: 'chrome' });`,
    `launchOptions.${'channel'} = "chrome";`,
    `open -n -g -a "${G}" --args --headless=new --screenshot=x.png`,
  ]) assert.ok(launchesFormalChrome(line, `${line}\nspawn(CHROME, ['--headless=new'])`), line);
});

test('不是在后台启动正式版的代码行：不认', () => {
  for (const line of [
    `app(1, "${G}", "com.google.Chrome", "/Applications/${G}.app")`, // disk-slim 识别应用
    `const CMD = 'open -na "${G}" --args --user-data-dir="$HOME/.x"';`, // 开可见窗口
    `const p = "Library/Caches/ms-playwright/chromium-1248/${G} for Testing.app/Contents/MacOS/${G} for Testing";`,
    "['/usr/bin/google-chrome', '/usr/bin/chromium']", // Linux 的 CI
    'const channel = "chrome-extension";',
    'const update = { channel: "stable" };',
    `const CHROME = '${BIN}'; // 正式版 Chrome：要测日常配置里的插件，常浩 2026-12-25 批准`,
  ]) assert.equal(launchesFormalChrome(line, `${line}\nspawn(x, ['--headless=new'])`), false, line);
  assert.ok(launchesFormalChrome(`spawn('${BIN}'); // 正式版 Chrome：图省事`), '没有批准日期的不放行');
  assert.equal(launchesFormalChrome(`proc(10, 1, "${BIN}", 500 * mb),`, 'import Testing\n@Suite struct MemoryTests {}'), false, 'disk-slim 的测试样本：只认进程，文件里没有启动代码');
});

test('执行命令：直接起、存进变量再起、内联代码、heredoc 写成脚本，都拦', () => {
  for (const cmd of [
    `"${BIN}" --headless=new --screenshot=/tmp/a.png file:///tmp/a.html`,
    `${ESC} --headless --dump-dom https://example.com`,
    `CHROME="${BIN}"\n"$CHROME" --headless=new --screenshot=a.png a.html`,
    `CHROME="${BIN}" && "$CHROME" \\\n  --headless=new a.html`,
    `cd /x && open -gna "${G}" --args --headless=new --remote-debugging-port=9222`,
    `node -e "require('child_process').spawn('${BIN}', ['--headless=new'])"`,
    `cat > shot.mjs <<'EOF'\nimport { chromium } from 'playwright';\nawait chromium.launch({ executablePath: '${BIN}' });\nEOF\nnode shot.mjs`,
    `npx playwright screenshot --${'channel'}=chrome https://example.com a.png`,
    // 同一行前面有查找、列目录的命令，后面照样要认（#341 审查 P1-01）
    `ls -la a.html && "${BIN}" --headless=new --screenshot=a.png a.html`,
    `grep -c x a.html; "${BIN}" --headless=new --dump-dom a.html | tail -3`,
    `echo 开始; CH="${BIN}"; "$CH" --headless=new a.html`,
    `git status && ${ESC} --headless a.html`,
    `find . -name '*.html' | while read f; do "${BIN}" --headless=new --screenshot="$f.png" "$f"; done`,
    `find . -name '*.html' -exec "${BIN}" --headless=new {} \\;`,
    `ls *.html | xargs -I{} "${BIN}" --headless=new --screenshot={}.png {}`,
    `N=$("${BIN}" --headless=new --dump-dom a.html | grep -c ok); echo $N`,
    `(cd x && timeout 60 "${BIN}" --headless=new a.html) > log 2>&1`,
    `touch a.css a.html && cat > shot.sh <<EOF\n"${BIN}" --headless=new --screenshot=a.png a.html\nEOF`,
    `sed -i '' 's/chromium.launch()/chromium.launch({ ${'channel'}: "chrome" })/' a.mjs && node a.mjs`,
    `export CHROME_BIN="${BIN}"; ./repro.sh`,
    `CHROME_BIN="${BIN}" node scripts/smoke.mjs`,
  ]) assert.ok(bash(cmd), cmd);
});

test('执行命令：查找、查进程、写说明、在前台打开网页，都不拦', () => {
  for (const cmd of [
    `grep -rn '${BIN}' . | grep -- --headless`,
    `ps -axo pid,command | grep '${BIN}' | grep -v -- --headless`,
    `pgrep -fl '${BIN}'`,
    `ls -la "${BIN}"`,
    `"${BIN}" --version`,
    `open -a "${G}" https://example.com`,
    `git commit -F - <<'EOF'\n不再用 ${BIN} --headless=new 截图\nEOF`,
    `gh issue create --title x --body-file - <<'EOF'\n${BIN} --headless=new\nEOF`,
    `cat > notes.md <<'EOF'\n原来用 ${BIN} --headless=new\nEOF`,
    `# ${BIN} --headless\nls`,
    'node scripts/smoke-pages.mjs --headless',
    // 查找、说明不在行首（#341 审查 P1-02）
    `cd /repo && grep -rn "${'channel'}: 'chrome'" scripts`,
    `cd /repo && ps -axo pid,command | grep "${BIN}" | grep -- --headless`,
    `cd /repo && git commit -F - <<'EOF'\n不再用 ${BIN} --headless=new\nEOF`,
    `git commit -m "标题\n\n去掉 ${'channel'}: 'chrome'，不再启动 ${BIN} --headless"`,
    `git commit -m "$(cat <<'EOF'\n不再用 ${BIN} --headless=new\nEOF\n)"`,
    `git commit -m '改掉 \`${BIN} --headless\`'`,
    `cat <<'EOF' | gh issue create --title x --body-file -\n${BIN} --headless=new\nEOF`,
    `for f in a.mjs b.mjs; do grep -n "${'channel'}: 'chrome'" "$f"; done`,
    `n=$(grep -rc '${BIN}' scripts | wc -l); echo "$n"; node run.mjs --headless`,
    `rg -l headless | xargs grep -n "${'channel'}: 'chrome'"`,
    `sed -i '' "s|${BIN}|chrome-headless-shell|" a.mjs && node a.mjs --headless`,
    `P="${BIN}"; ps -axo command | grep -c "$P"; node run.mjs --headless`,
    `[ -x "${BIN}" ] && echo 有; node run.mjs --headless`,
    `ssh host 'grep -rn "${'channel'}: .chrome." /srv'`,
  ]) assert.equal(bash(cmd), false, cmd);
});

test('写文件：代码文件里新写的拦；文档、原来就有没动的不拦；Codex 的补丁同样认', t => {
  assert.ok(write('/x/shot.mjs', `const CHROME = '${BIN}';\nspawn(CHROME, []);\n`));
  assert.ok(write('/x/shot.py', `CHROME = "${BIN}"\nsubprocess.run([CHROME])\n`));
  assert.equal(write('/x/MemoryTests.swift', `proc(10, 1, "${BIN}", 500 * mb),\n`), false);
  assert.equal(write('/x/LESSONS.md', `不要用 \`${BIN}\``), false);
  // 启动代码在文件别处：要读到现有文件才认得出
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-chrome-edit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'a'));
  for (const f of ['a.mjs', 'a/shot.mjs']) fs.writeFileSync(path.join(dir, f), "import { spawn } from 'node:child_process';\n");
  const edit = (old_string, new_string) => Boolean(checkTool({ tool_name: 'Edit', cwd: dir, tool_input: { file_path: path.join(dir, 'a.mjs'), old_string, new_string } }));
  const line = `const CHROME = '${BIN}';`;
  assert.ok(edit('const a = 1;', `const a = 1;\n${line}`));
  assert.equal(edit(`${line}\nconst a = 1;`, `${line}\nconst a = 2;`), false, '没动那一行');
  assert.equal(edit(line, 'const CHROME = findBrowser();'), false, '正在改掉它');
  const patch = (file, body) => Boolean(checkTool({ tool_name: 'apply_patch', cwd: dir, tool_input: { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n${body}\n*** End Patch` } }));
  assert.ok(patch('a/shot.mjs', `+${line}`));
  assert.equal(patch('a/shot.mjs', `-${line}\n+const CHROME = findBrowser();`), false);
  assert.equal(patch('docs/a.md', `+${line}`), false);
});

test('很长的命令不会算到超时：变量、替换、分段都很多', () => {
  const start = performance.now();
  assert.ok(bash(`${'A=1; echo $A; '.repeat(20_000)}"${BIN}" --headless=new a.html`));
  assert.equal(bash('grep -n channel a.mjs | head -3; '.repeat(20_000)), false);
  bash(`${'$(('.repeat(20_000)} Google`);
  const took = performance.now() - start;
  assert.ok(took < 5_000, `用了 ${Math.round(took)} 毫秒`);
});

test('输入残缺时不报错、不拦', () => {
  for (const input of [null, {}, { tool_input: null }, { tool_input: {} }, { tool_name: 'Edit', tool_input: { file_path: '/x/a.mjs' } }, { tool_name: 'Bash', tool_input: { command: 3 } }])
    assert.equal(checkTool(input), null);
});

test('钩子真跑：返回 deny，说明里有正确做法', () => {
  const hook = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'lessons-remind.mjs');
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ session_id: 't', tool_name: 'Bash', tool_input: { command: `"${BIN}" --headless=new --screenshot=a.png a.html` } }),
    encoding: 'utf8',
    env: { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_NO_DEDUPE: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /G-55[\s\S]*chrome-headless-shell/);
});

test('推送检查：新加的文件读不了，不崩、不影响别的规则；能读到的行照样判断（#341 审查 P1-03）', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'formal-chrome-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  const put = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const found = () => checkRules(root).filter(v => v.kind === 'chrome').map(v => `${v.file}:${v.line}`).sort();
  git('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(root, 'lib')); put('lib/a.txt', 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.symlinkSync('lib', path.join(root, 'vendor.js')); // 指向目录
  fs.symlinkSync('/没有/这个文件', path.join(root, 'env.sh')); // 目标不存在
  put('sparse.mjs', `const CHROME = '${BIN}';\nspawn(CHROME);\n`);
  git('add', '-A'); git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},chart.js`); // 子模块
  git('commit', '-q', '-m', 'more');
  assert.deepEqual(found(), ['sparse.mjs:1']);
  git('update-index', '--skip-worktree', 'sparse.mjs'); fs.rmSync(path.join(root, 'sparse.mjs')); // 稀疏检出
  assert.deepEqual(found(), ['sparse.mjs:1'], '没落盘的只凭新加的行判断');
});

test('推送检查：大文件只读一次，不随新加的行数成倍变慢', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'formal-chrome-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.writeFileSync(path.join(root, 'big.js'), 'const value = 1234567890; // 普通的一行\n'.repeat(1_000));
  git('add', '-A'); git('commit', '-q', '-m', 'big');
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => { if (String(file).endsWith('big.js')) reads += 1; return read(file, ...rest); });
  checkRules(root);
  assert.ok(reads <= 3, `big.js 读了 ${reads} 次`);
});

test('推送检查：本分支新加的代码行会报，不限 scan 目录；原来就有的、文档里的不报', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'formal-chrome-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  const found = () => checkRules(root).filter(v => v.kind === 'chrome').map(v => `${v.file}:${v.line}`).sort();
  const line = `const CHROME = '${BIN}'; spawn(CHROME);\n`;
  git('init', '-q', '-b', 'main');
  put('docs/tools/old.mjs', line);
  git('add', '-A'); git('commit', '-q', '-m', 'base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  put('docs/tools/old.mjs', `// 说明\n${line}`);
  put('docs/tools/new.mjs', `// x\n${line}`);
  put('docs/a.md', line);
  put('node_modules/x/a.js', line);
  git('add', '-A', '-f'); git('commit', '-q', '-m', 'more');
  put('scripts/未提交.py', `CHROME = "${BIN}"\nsubprocess.run([CHROME])\n`);
  assert.deepEqual(found(), ['docs/tools/new.mjs:2', 'scripts/未提交.py:1']);
  put('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['chrome'] } }));
  assert.deepEqual(found(), [], '关掉了就不查');
});
