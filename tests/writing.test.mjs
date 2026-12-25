// hooks/lib/writing.mjs：用改文件的工具写也好，用命令写也好，都认得出这次写了哪些项目文件、写了什么（agent-kit#342）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { contents, writing } from '../hooks/lib/writing.mjs';

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-writing-'));
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));
for (const d of ['.git', 'src']) fs.mkdirSync(path.join(repo, d));
const see = (tool_name, tool_input, cwd = repo) => {
  const w = writing({ tool_name, tool_input, cwd });
  return { files: w.files.map(f => path.relative(repo, f)), added: w.added };
};
const file_path = path.join(repo, 'src/a.mjs');

test('写项目文件的各种写法都认得出：改文件的工具、补丁、重定向、tee、内联脚本', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.mjs\n@@\n-OLD\n+NEW\n*** End Patch';
  for (const [tool, input] of [
    ['Write', { file_path, content: 'NEW' }],
    ['Edit', { file_path, old_string: 'OLD', new_string: 'NEW' }],
    ['MultiEdit', { file_path, edits: [{ old_string: 'OLD', new_string: 'NEW' }] }],
    // Codex 各版本放补丁的地方不一样
    ['apply_patch', { command: patch }],
    ['apply_patch', { input: patch }],
    ['apply_patch', { patch }],
    ['Bash', { command: ['apply_patch', patch] }],
    ['Bash', { command: `apply_patch <<'EOF'\n${patch}\nEOF` }],
    ['Bash', { command: ['bash', '-lc', "cat > src/a.mjs <<'EOF'\nNEW\nEOF"] }],
    ['Bash', { command: "cat > src/a.mjs <<'EOF'\nNEW\nEOF" }],
    ['Bash', { command: "cd src && cat >> a.mjs <<'EOF'\nNEW\nEOF\nnode a.mjs > /dev/null 2>&1" }],
    ['Bash', { command: "cat <<'EOF' | tee src/a.mjs\nNEW\nEOF" }],
    ['Bash', { command: "python3 - <<'EOF'\np='src/a.mjs'\ns=open(p).read()\nopen(p,'w').write(s.replace('x','NEW'))\nEOF" }],
    ['Bash', { command: `python3 -c "from pathlib import Path; Path('src/a.mjs').write_text('NEW')"` }],
    ['Bash', { command: `node -e 'fs.writeFileSync("src/a.mjs", "NEW")'` }],
  ]) {
    const { files, added } = see(tool, input);
    assert.deepEqual(files, ['src/a.mjs'], JSON.stringify(input));
    assert.ok(added.includes('NEW') && !added.includes('OLD'), JSON.stringify(input));
  }
  assert.deepEqual(see('Bash', { command: "sed -i '' 's/a/b/' src/a.mjs" }).files, ['src/a.mjs']);
  assert.deepEqual(see('Bash', { command: "mkdir -p src/new && cat > src/new/b.mjs <<'EOF'\nx\nEOF" }).files, ['src/new/b.mjs'], '目录还没建');
});

test('文档、项目外面的临时脚本、只读的命令：不算在写项目文件', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-outside-'));
  try {
    for (const [tool, input] of [
      ['Write', { file_path: path.join(repo, 'README.md'), content: 'NEW' }],
      ['apply_patch', { command: '*** Begin Patch\n*** Add File: docs/x.md\n+NEW\n*** End Patch' }],
      ['Bash', { command: "cat > docs/x.md <<'EOF'\nNEW\nEOF" }],
      ['Write', { file_path: path.join(outside, 'try.mjs'), content: 'NEW' }],
      ['Bash', { command: `cat > ${outside}/try.mjs <<'EOF'\nNEW\nEOF` }],
      ['Bash', { command: 'cat src/a.mjs; node --test tests/a.test.mjs 2>&1 | tail -5' }],
      ['Bash', { command: "python3 - <<'EOF'\nprint(open('src/a.mjs').read())\nEOF" }],
      ['Bash', { command: 'cat > "$OUT/a.mjs" <<EOF\nNEW\nEOF' }],
    ])
      assert.deepEqual(see(tool, input), { files: [], added: '' }, JSON.stringify(input));
    const both = see('Bash', { command: "cat > docs/x.md <<'EOF'\nDOC\nEOF\ncat > src/a.mjs <<'EOF'\nNEW\nEOF" });
    assert.deepEqual([both.files, both.added.includes('DOC')], [['src/a.mjs'], false], '一条命令里又写文档又写代码，只看代码');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('没权限看的目录和文件当认不准，不报错；太大的文件不读', t => {
  const locked = path.join(repo, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'a.mjs'), 'x');
  fs.chmodSync(locked, 0);
  t.after(() => fs.chmodSync(locked, 0o755));
  assert.deepEqual(see('Write', { file_path: path.join(locked, 'sub/a.mjs'), content: 'NEW' }).files, []);
  fs.writeFileSync(path.join(repo, 'big.html'), 'x'.repeat(6e5));
  fs.writeFileSync(path.join(repo, 'ok.mjs'), 'x');
  assert.deepEqual(contents(['locked/a.mjs', '', '没有.mjs', 'big.html', 'ok.mjs'].map(f => path.join(repo, f))), ['x']);
});
