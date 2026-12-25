// 写进代码就认得出来的坑（git-hooks/line-rules.mjs，agent-kit#342）：每条规则拿真实出过事的写法真跑一遍推送前检查
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BRANCH_ONLY, RULES, checkRules } from '../git-hooks/check-rules.mjs';
import { LINE_RULES, staleCopies, valueLists } from '../git-hooks/line-rules.mjs';

const SAMPLES = JSON.parse(fs.readFileSync(new URL('./fixtures/line-rules.json', import.meta.url), 'utf8'));
const ALL_OFF = Object.keys(RULES);

// 一个有 origin/main 的临时仓库；put 写文件，found 只开一条规则查
function repo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'line-rules-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const put = files => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); } };
  git('init', '-q', '-b', 'main');
  put({ 'README.md': '# x\n' });
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'x'); };
  commit();
  const base = () => git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  base();
  const found = kind => checkRules(root, { ...CONFIG, off: ALL_OFF.filter(k => k !== kind) });
  return { root, git, put, commit, base, found };
}
const CONFIG = { scan: [], scanSh: [], exts: [], skipDirs: ['node_modules'], allowedDeps: [], mobileOk: [], budgets: {}, ruleFiles: [] };

test('每条规则都有真实样本：出过事的写法要报，照着改的写法不报', t => {
  assert.deepEqual(Object.keys(SAMPLES).filter(k => k !== '说明').sort(), LINE_RULES.map(r => r.kind).sort(), '加规则要带样本，删规则要删样本');
  const r = repo(t);
  for (const [kind, s] of Object.entries(SAMPLES)) {
    if (kind === '说明') continue;
    assert.ok(s.from && s.bad.length && s.ok.length, `${kind} 要写出处、出过事的写法和照着改的写法`);
    for (const [want, list] of [[1, s.bad], [0, s.ok]]) for (const one of list) {
      const { line, file = s.file, src = '', elsewhere = {} } = typeof one === 'string' ? { line: one } : one;
      const files = { ...elsewhere, [file]: `${src}${line}\n` };
      r.put(files);
      const hits = r.found(kind).filter(h => h.file === file);
      assert.equal(hits.length, want, `${kind}：${line}\n${JSON.stringify(hits)}`);
      if (want) assert.deepEqual([hits[0].kind, hits[0].file, hits[0].text], [kind, file, line.trim()]);
      for (const f of Object.keys(files)) fs.rmSync(path.join(r.root, f));
    }
  }
});

test('只查本分支新加的行：main 上原有的不报；注释里写了编号和理由的不报；依赖目录里的不看', t => {
  const r = repo(t);
  const bad = 'const day = new Date(now).toISOString().slice(0, 10);\n';
  r.put({ 'src/old.mjs': bad });
  r.commit();
  r.base();
  r.put({ 'src/old.mjs': `${bad}const a = 1;\n`, 'node_modules/x/i.mjs': bad, 'src/ok.mjs': bad.replace('\n', ' // G-02：文件名就要 UTC 日期\n') });
  assert.deepEqual(r.found('localday'), []);
  r.put({ 'src/old.mjs': `${bad}${bad.replace('day', 'day2')}` });
  assert.deepEqual(r.found('localday').map(h => [h.file, h.line]), [['src/old.mjs', 2]]);
});

test('三份取值清单只改了两份：报没改的那一份（驿窗 L-19，#181 的原样）', t => {
  const r = repo(t);
  const settings = (a, b) => `fn check(v: u64) -> bool { [${a}].contains(&v) }\nfn reload(v: u64) -> bool { [${b}].contains(&v) }\n`;
  const old = '1, 3, 5, 10, 30, 60';
  const next = '0, 1, 3, 5, 10, 30, 60';
  const lib = list => `${'// 说明\n'.repeat(5)}let ok = [${list}].contains(v);\n`;
  r.put({ 'src/lib.rs': lib(old), 'src/settings.rs': settings(old, old), 'src/legacy.rs': `let ok = [${old}].contains(n);\n`, 'tests/a.rs': `[${old}]\n` });
  r.commit();
  r.base();
  assert.deepEqual(r.found('stalecopy'), [], '没改过，原有的重复不管');
  r.put({ 'src/lib.rs': lib(next) });
  assert.deepEqual(r.found('stalecopy').map(h => `${h.file}:${h.line}`).sort(), ['src/legacy.rs:1', 'src/settings.rs:1', 'src/settings.rs:2'], '只改了一个文件也要查');
  r.git('mv', 'src/lib.rs', 'src/main.rs');
  assert.equal(r.found('stalecopy').length, 3, '改名的照样查');
  r.git('mv', 'src/main.rs', 'src/lib.rs');
  r.put({ 'src/settings.rs': settings(next, old) });
  assert.deepEqual(r.found('stalecopy').map(h => `${h.file}:${h.line}`).sort(), ['src/legacy.rs:1', 'src/settings.rs:2']);
  r.put({ 'src/settings.rs': settings(next, next), 'src/legacy.rs': `// G-31：老版本的设置里没有 0\nlet ok = [${old}].contains(n);\n` });
  assert.deepEqual(r.found('stalecopy'), []);
});

test('读不了的文件不让检查崩掉：符号链接、子模块、稀疏检出没落盘的，只凭新加的行判断；大文件只读一次', t => {
  const r = repo(t);
  const bad = 'const day = new Date(now).toISOString().slice(0, 10);\n';
  const link = sha => r.git('update-index', '--add', '--cacheinfo', `160000,${sha.repeat(40)},chart.js`);
  r.put({ 'lib/a.txt': 'x\n' });
  link('1'); r.git('add', 'lib'); r.git('commit', '-q', '-m', 'x'); r.base();
  fs.symlinkSync('lib', path.join(r.root, 'vendor.js')); // 指向目录
  fs.symlinkSync('/没有/这个文件', path.join(r.root, 'env.sh')); // 目标不存在
  fs.mkdirSync(path.join(r.root, 'chart.js')); // 子模块指到了新的提交
  r.put({ 'sparse.mjs': bad, 'big.js': 'const value = 1234567890; // 普通的一行\n'.repeat(1_000) });
  link('2'); r.git('add', 'vendor.js', 'env.sh', 'sparse.mjs', 'big.js'); r.git('commit', '-q', '-m', 'y');
  r.git('update-index', '--skip-worktree', 'sparse.mjs'); fs.rmSync(path.join(r.root, 'sparse.mjs'));
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => { if (String(file).endsWith('big.js')) reads += 1; return read(file, ...rest); });
  const all = checkRules(r.root, { ...CONFIG, off: ALL_OFF.filter(k => k !== 'stalecopy' && !LINE_RULES.some(l => l.kind === k)) });
  assert.deepEqual(all.map(h => `${h.kind} ${h.file}:${h.line}`), ['localday sparse.mjs:1']);
  assert.ok(reads <= 1, `big.js 读了 ${reads} 次`);
});

test('取值清单：认数组、联合类型、跨行写的；命令参数、小数、不够三个的不算', () => {
  const sets = src => valueLists(src).map(l => l.set.join('/'));
  assert.deepEqual(sets("type Wait = 0 | 5 | 10;\nconst S = new Set(['draft',\n  'review', 'done']);"), ['0/10/5', 'done/draft/review']);
  assert.deepEqual(sets("run(['im', '+chat-messages-list', '--chat-id']); at(1.5, 2.5, 3.5); f('a', 'b')"), []);
  // 清单整组换掉（没有一半以上重合）是另一件事，不算改了一份
  assert.deepEqual(staleCopies('a.js', "['a', 'b', 'c']", "['x', 'y', 'z']", () => [{ file: 'b.js', src: "['a', 'b', 'c']" }]), []);
});

test('这些检查都在「只看本分支改动」的名单里，每条都能单独关', () => {
  for (const { kind } of [...LINE_RULES, { kind: 'stalecopy' }]) assert.ok(BRANCH_ONLY.includes(kind) && RULES[kind], kind);
});
