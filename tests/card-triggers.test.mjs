// 留着正文的卡什么时候送出去（hooks/lib/card-triggers.mjs，agent-kit#342）：每个条件都有一段该提醒的、一段不该提醒的
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findHits } from '../hooks/lessons-remind.mjs';
import { CARDS } from '../hooks/lib/card-triggers.mjs';

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-cards-'));
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));
fs.mkdirSync(path.join(repo, '.git'));
const cards = Object.keys(CARDS).map(id => ({ id, fix: '做法。' }));
const hits = (tool_name, tool_input) => findHits(cards, { tool_name, cwd: repo, tool_input }).map(e => e.id);
const writes = (name, content) => hits('Write', { file_path: path.join(repo, name), content });

test('新写的代码碰到了就提醒，照着做的不提醒', () => {
  for (const [id, name, bad, good] of [
    ['G-13', 'check.mjs', "execFileSync('hermes', ['-z', 'hi', '--model', name]);", "execFileSync('hermes', ['cron', 'list']); execFileSync('python3', ['-m', 'unittest']);"],
    ['G-13', 'check.sh', '# 看会不会切到备用\nHERMES_HOME="$trial" hermes -z "收到" < /dev/null', 'hermes -z "今天几号" < /dev/null'],
    ['G-13', 'check.py', 'subprocess.run(["hermes", "-z", "hi", "-m", name])', 'run("unittest discover -s hermes", "python3 -B -m unittest")'],
    ['G-51', 'bench.mjs', "spawn('claude', ['-p', task, '--append-system-prompt-file', rules]);", "spawn('claude', ['-p', task]);"],
    ['G-51', 'bench.sh', 'cp rules/$arm.md $dir/CLAUDE.md && (cd $dir && claude -p "$task")', 'cat CLAUDE.md && claude --version'],
    ['G-51', 'bench.sh', 'claude \\\n  -p "$task" --append-system-prompt-file "$rules"', 'claude --version; mkdir -p out; cat CLAUDE.md'],
    ['G-22', 'jump.mjs', "await run('/usr/bin/osascript', ['-e', script]); cards.close(id);", 'cards.close(id);'],
    ['G-22', 'jump.swift', 'NSAppleScript(source: s)?.executeAndReturnError(&err)', 'NSWorkspace.shared.frontmostApplication'],
    ['G-22', 'jump.rs', 'Command::new("/usr/bin/open").arg(url).spawn()?;', 'Command::new("/usr/bin/git").arg("status").spawn()?;'],
    ['G-24', 'wake.mjs', "spawn('claude', ['-p', text, '--resume', id], { cwd });", "spawn('claude', ['-p', text], { cwd });"],
    ['G-24', 'wake.mjs', 'await openLink(`claude://claude.ai/resume?session=${id}`);', 'await openLink(`https://example.com/${id}`);'],
    ['G-29', 'install.test.mjs', "test('锁被占用', () => { env.RELAY_LOCK = lock; assert.throws(() => install.main()); });", "test('参数', () => assert.ok(parse('--apply').apply));"],
    ['G-29', 'install.sh', 'hermes config set skills.disabled obsidian', 'hermes config get skills.disabled'],
    ['G-29', 'verify_guards.py', '"""把 install.py 的检查逐个改坏，看用例会不会变红"""\nenv = {"HOME": str(home)}', '"""把 parse.py 的判断逐个改坏，看用例会不会变红"""'],
    ['G-39', 'store.mjs', "function load() {\n  try {\n    return JSON.parse(fs.readFileSync(file, 'utf8'));\n  } catch {\n    return [];\n  }\n}", "function load() {\n  try {\n    return JSON.parse(fs.readFileSync(file, 'utf8'));\n  } catch (err) {\n    if (err.code === 'ENOENT') return [];\n    throw err;\n  }\n}"],
    ['G-39', 'store.mjs', "const list = await readFile(file, 'utf8').then(JSON.parse).catch(() => []);", "const list = await readFile(file, 'utf8').then(JSON.parse);"],
    ['G-39', 'store.py', 'try:\n    data = json.loads(P.read_text())\nexcept Exception:\n    data = {}\n', 'try:\n    data = json.loads(P.read_text())\nexcept FileNotFoundError:\n    raise\n'],
    ['G-39', 'store.py', 'try:\n    with open(p) as f:\n        return json.load(f)\nexcept Exception:\n    return None\n', 'with open(p) as f:\n    return json.load(f)\n'],
    ['G-39', 'store.py', 'try:\n    rows = (DIR / name).read_text(encoding="utf-8").splitlines()\nexcept OSError:\n    return []\n', 'rows = (DIR / name).read_text(encoding="utf-8").splitlines()\n'],
    ['G-39', 'Store.swift', '(try? JSONDecoder().decode(Settings.self, from: Data(contentsOf: url))) ?? Settings()', 'try JSONDecoder().decode(Settings.self, from: Data(contentsOf: url))'],
    ['G-39', 'store.rs', 'let s: Settings = serde_json::from_str(&text).unwrap_or_default();', 'let s: Settings = serde_json::from_str(&text)?;'],
    ['G-39', 'store.rs', 'let text = fs::read_to_string(&path).ok();', 'let text = fs::read_to_string(&path)?;'],
  ]) {
    assert.deepEqual(writes(name, bad), [id], bad);
    assert.deepEqual(writes(name, good), [], good);
  }
  assert.deepEqual(findHits([{ id: 'G-24', fix: '' }], { tool_name: 'Bash', tool_input: { command: 'open claude://x' } }), [], '删了正文的不送');
});

// disk-slim L-08 那种：老代码早就在吞错，往设置里加一样要紧的数据，改动本身看不出来
test('要改的文件本来就吞掉读错误、又写回同一个文件：改哪一行都提醒；写到别处的不提醒', () => {
  const edit = (name, before) => {
    fs.writeFileSync(path.join(repo, name), before);
    return hits('Bash', { command: `sed -i '' 's/days: 30/days: 30, keep: []/' ${name}` });
  };
  for (const [name, load, save, elsewhere] of [
    ['a.mjs', "const load = () => { try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return { ...DEFAULTS }; } };\n", "const save = x => fs.writeFileSync(file(), JSON.stringify(x));\n", "const report = x => fs.writeFileSync(out, JSON.stringify(x));\n"],
    ['b.mjs', "const load = () => { try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { return []; } };\n", "const save = x => { fs.writeFileSync(tmp, JSON.stringify(x)); fs.renameSync(tmp, STORE); };\n", "function writeStore(STORE_OLD) {}\n"],
    ['c.py', 'def load():\n    try:\n        return json.loads(STATE.read_text())\n    except Exception:\n        return {}\n', 'def save(d):\n    STATE.write_text(json.dumps(d))\n', 'def save(d):\n    OTHER.write_text(json.dumps(d))\n'],
    ['d.py', 'def load():\n    try:\n        return json.load(open(PATH))\n    except Exception:\n        return {}\n', "def save(d):\n    with open(PATH, 'w') as f:\n        f.write(json.dumps(d))\n", 'def write_state(PATH):\n    pass\n'],
    ['E.swift', 'func load() -> S { (try? JSONDecoder().decode(S.self, from: Data(contentsOf: url))) ?? S() }\n', 'func save(_ s: S) throws { try JSONEncoder().encode(s).write(to: url) }\n', 'func export(_ s: S) throws { try JSONEncoder().encode(s).write(to: other) }\n'],
    ['f.rs', 'let s = fs::read_to_string(&path).unwrap_or_default();\n', 'fs::write(&path, text)?;\n', 'fs::write(&other, text)?;\n'],
  ]) {
    assert.deepEqual(edit(name, load + save), ['G-39'], name);
    assert.deepEqual(edit(name, load + elsewhere), [], `${name}：写到别处`);
  }
  for (const [name, code] of [
    ['g.py', 'def save(f, d):\n    tmp = f.with_name("x")\n    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT, 0o600)\n    try:\n        os.write(fd, d)\n    except OSError:\n        return None\n    os.replace(tmp, f)\n'],
    ['h.py', 'def rows(path):\n    try:\n        with path.open(encoding="utf-8") as f:\n            return list(f)\n    except OSError:\n        return []\ndef report(x):\n    OUT.write_text(x, encoding="utf-8")\n'],
    ['i.py', 'def save(p, d):\n    try:\n        with open(p, "w") as f:\n            f.write(d)\n    except OSError:\n        pass\n'],
  ]) assert.deepEqual(edit(name, code), [], `${name}：打开是为了写，或者 encoding 是参数名`);
  assert.deepEqual(hits('Bash', { command: 'cat a.mjs && node a.mjs' }), [], '只是看看、跑跑，不提醒');
  assert.deepEqual(hits('Bash', { command: `osascript -e 'tell application "Finder" to activate'` }), [], '自己跑一下，不是写进项目');
  assert.deepEqual(hits('Bash', { command: 'hermes config set fallback_model.provider deepseek' }), ['G-13', 'G-29'], '改的是正式配置，接着多半要试回退');
  assert.deepEqual(hits('Bash', { command: 'cd hermes/scripts/tests && python3 -B -m unittest' }), []);
  // 老触发词是「故意改坏」四个字，真实记录里它多半写在提交说明、PR 正文里。现在要真去跑安装、又换了 HOME 或锁才提醒（#343 审查）
  const note = '# 故意改坏：去掉装配置的锁';
  assert.deepEqual([...hits('Bash', { command: note }), ...writes('lock.test.mjs', note), ...writes('lock.sh', note)], [], '光提到改坏');
  assert.deepEqual(writes('verify.py', `${note}\nrun(["install.py"], env={"HOME": str(home)})`), ['G-29']);
});
