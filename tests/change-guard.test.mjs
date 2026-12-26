import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 改代码的机器兜底（git-hooks/change-guard.mjs，agent-kit#210）：认出动了原有测试或检查的地方、没有测试保护的大改，
// 生成 PR 正文的改动清单，合并前核对。记录写到临时状态目录，不碰本机真实的。
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'change-guard-state-'));
process.env.AGENT_KIT_STATE_DIR = STATE;
process.on('exit', () => fs.rmSync(STATE, { recursive: true, force: true }));
const { analyze, behaviorChanges, changedFiles, gitIn, isDoc, isTest, mergeCheck, parseBlock, parseDiff, probeName, readAliases, refersTo, renderBlock, untestedChanges, upsertBlock } = await import('../git-hooks/change-guard.mjs');
const { checkRules } = await import('../git-hooks/check-rules.mjs');

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'change-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const commit = (msg = 'c') => { git('add', '-A'); git('commit', '-q', '-m', msg); return git('rev-parse', 'HEAD').trim(); };
  git('init', '-q', '-b', 'main');
  return { root, write, git, commit, rm: file => fs.rmSync(path.join(root, file)) };
}
// 起点：在 main 上提交，origin/main 指向它，再切到工作分支
function startBranch(r) {
  const base = r.commit('base');
  r.git('update-ref', 'refs/remotes/origin/main', base);
  r.git('switch', '-q', '-c', 'claude/1-x');
  return base;
}
const lines = (n, f = i => `export const v${i} = ${i};`) => `${Array.from({ length: n }, (_, i) => f(i)).join('\n')}\n`;

test('测试引用了代码文件才算有保护：按引用的真实路径认，别处同名模块、注释、用例描述都不算；index.js 认目录（审查 #214 P1-05）', () => {
  const T = 'tests/a.test.mjs';
  const cases = [
    ["import { price } from '../src/price.js';", 'src/price.js', T, true],
    ['// price 的测试以后补', 'src/price.js', T, false],
    ["describe('price', () => {", 'src/price.js', T, false],
    ["const p = require('../lib/price-utils');", 'lib/price.js', T, false],
    ["import x from '../src/other.js';", 'src/index.js', T, false],
    ["import x from '../src';", 'src/index.js', T, true],
    ["const m = await import('../src/index.js');", 'src/index.js', T, true],
    ["execFileSync(node, [path.join(ROOT, 'tools', 'install.mjs')]);", 'tools/install.mjs', T, true],
    ["execFileSync(node, [path.join(ROOT, 'bin', 'install.mjs')]);", 'tools/install.mjs', T, false],
    // 第 2 轮：别的目录里同名的模块不算
    ["import { price } from '../src/cart/price.js';", 'src/billing/price.js', T, false],
    ["import { price } from '../src/billing/price';", 'src/billing/price.js', T, true],
    ["import { price } from '@/billing/price';", 'src/billing/price.js', T, true],
    ["import { price } from '@/cart/price';", 'src/billing/price.js', T, false],
    ['from shop.price import total', 'shop/price.py', 'tests/test_shop.py', true],
    ['from other.price import calculate', 'shop/price.py', 'tests/test_shop.py', false],
    ['from shop import price', 'shop/price.py', 'tests/test_shop.py', true],
    ['from .price import total', 'shop/price.py', 'shop/test_price.py', true],
    ['import merge_act', 'hermes/scripts/merge_act.py', 'hermes/scripts/tests/test_merge_act.py', true],
    ['import price', 'shop/price.py', 'tests/test_shop.py', false], // 只写一段、测试又不在模块目录下：认不准，不算
    ['# import price', 'shop/price.py', 'tests/test_shop.py', false],
    ['run ./deploy.sh', 'scripts/deploy.sh', 'tests/deploy.bats', true],
    ['# deploy.sh 以前的写法', 'scripts/deploy.sh', 'tests/deploy.bats', false],
    // 第 3 轮：字符串、模板字符串、注释里写的 import 不算；起子进程的写法要真有起子进程的调用
    [`const example = "import '../src/billing/price.js'";`, 'src/billing/price.js', T, false],
    ["const s = `require('../src/billing/price')`;", 'src/billing/price.js', T, false],
    ["/* import '../src/billing/price.js' */ const x = 1;", 'src/billing/price.js', T, false],
    ["const re = /['\"]/g; import { price } from '../src/billing/price.js';", 'src/billing/price.js', T, true],
    ["export { price } from '../src/billing/price.js';", 'src/billing/price.js', T, true],
    ["const f = path.join(ROOT, 'tools', 'install.mjs');", 'tools/install.mjs', T, false],
    ["'''\nfrom shop.price import total\n'''", 'shop/price.py', 'tests/test_shop.py', false],
    // 第 4 轮：控制语句右括号后面的正则里写的 import 不算（/ 分不清是除号还是正则时，两种读法都认出的才算）
    ["if (enabled) /import('../src/billing/price.js')/.test(source);", 'src/billing/price.js', T, false],
    ["const half = (a) / 2;\nimport { price } from '../src/billing/price.js';", 'src/billing/price.js', T, true],
  ];
  for (const [text, file, from, want] of cases) assert.equal(refersTo(text, file, from), want, `${file} ← ${from}: ${text}`);
  // 别名按仓库里的文件唯一认：@/other/billing/price 对 src/other/billing/price.js 对上三段，不算引用 src/billing/price.js
  const files = ['src/billing/price.js', 'src/other/billing/price.js'];
  assert.equal(refersTo("import { price } from '@/other/billing/price';", 'src/billing/price.js', T, files), false);
  assert.equal(refersTo("import { price } from '@/other/billing/price';", 'src/other/billing/price.js', T, files), true);
  assert.equal(refersTo("import { price } from '@/billing/price';", 'src/billing/price.js', T, files), false, '没有路径映射、两个文件末两段一样：认不准，不算');
  assert.equal(refersTo("import { price } from '@/billing/price';", 'src/billing/price.js', T, ['src/billing/price.js']), true);
  // 有路径映射的按映射认（tsconfig "@/*": ["src/*"]）
  const aliases = readAliases(name => (name === 'tsconfig.json' ? '{\n  // 注释\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], "~lib": ["lib/index.ts"] } },\n}' : null));
  assert.deepEqual(aliases, [{ prefix: '@/', star: true, targets: ['src/'] }, { prefix: '~lib', star: false, targets: ['lib/index.ts'] }]);
  assert.equal(refersTo("import { price } from '@/billing/price';", 'src/billing/price.js', T, files, aliases), true);
  assert.equal(refersTo("import { price } from '@/other/billing/price';", 'src/billing/price.js', T, files, aliases), false);
  assert.equal(refersTo("import { x } from '~lib';", 'lib/index.ts', T, files, aliases), true);
  const one = readAliases(name => (name === 'tsconfig.json' ? '{"compilerOptions":{"paths":{"billingPrice":["src/billing/price.js"]}}}' : null));
  assert.equal(refersTo("if (enabled) /import('billingPrice')/.test(source);", 'src/billing/price.js', T, files, one), false, '第 4 轮审查给的反例');
  assert.equal(refersTo("import p from 'billingPrice';", 'src/billing/price.js', T, files, one), true);
  assert.equal(refersTo("import { price } from '@/billing/price';", 'src/billing/price.js', T, [...files, 'lib/billing/price.ts']), false, '两个文件对上同样多的段：认不准，不算');
});

test('Python 并列测试布局：<父>/tests/ 与 <父>/<同级目录>/ 并列、sys.path 指向那个同级目录才算引用（agent-kit#241）', () => {
  const F = 'skills/session-retro/scripts/session_retro.py', T = 'skills/session-retro/tests/test_session_retro.py';
  const pathlib = 'import sys\nfrom pathlib import Path\nHERE = Path(__file__).resolve().parent\nsys.path.insert(0, str(HERE.parent / "scripts"))\n\nimport session_retro as sr  # noqa: E402\n';
  const cases = [
    // my-skills 里实际的几种写法
    [pathlib, F, T, true],
    ['import os, sys\nHERE = os.path.dirname(__file__)\nsys.path.insert(0, os.path.join(HERE, "..", "scripts"))\nimport decision_inbox\n',
      'skills/decision-inbox/scripts/decision_inbox.py', 'skills/decision-inbox/tests/test_decision_inbox.py', true],
    ["SCRIPT_DIR = Path(__file__).resolve().parents[1] / 'scripts'\nsys.path.append(str(SCRIPT_DIR))\nfrom validate_candidate import main\n",
      'skills/x/scripts/validate_candidate.py', 'skills/x/tests/test_validate_candidate.py', true],
    ['import sys\nsys.path.insert(0, "scripts")\nimport price\n', 'scripts/price.py', 'tests/test_price.py', true],
    // 仍然不算
    ['import session_retro\n', F, T, false], // 没有 sys.path
    ['import sys\nsys.path.insert(0, "vendor")\nimport session_retro\n', F, T, false], // sys.path 指向别的目录
    ['import sys\nprint("scripts")\nimport session_retro\n', F, T, false], // 写着目录名但没改 sys.path
    [pathlib, 'skills/other/scripts/session_retro.py', T, false], // 不是同一个父目录下的同名模块
    [pathlib, 'skills/session-retro/scripts/lib/session_retro.py', T, false], // 模块在同级目录的下一层
    [pathlib, F, 'skills/session-retro/tests/unit/test_session_retro.py', false], // 测试不直接在 tests/ 下
    [pathlib, F, 'skills/session-retro/spec/test_session_retro.py', false], // 并列的不是 tests/ 目录
    [pathlib.replace('sys.path.insert(0, str(HERE.parent / "scripts"))', '# sys.path.insert(0, str(HERE.parent / "scripts"))'), F, T, false], // 只在注释里
    ['"""\nsys.path.insert(0, "scripts")\n"""\nimport session_retro\n', F, T, false], // 只在文档字符串里
  ];
  for (const [text, file, from, want] of cases) assert.equal(refersTo(text, file, from), want, `${file} ← ${from}: ${text}`);
});

test('Python 并列布局：路径证据要在真实的 sys.path 调用参数里，同名模块分不清就不算（agent-kit#242 审查 AK242-P1-01）', () => {
  const F = 'skills/foo/scripts/x.py', T = 'skills/foo/tests/test_x.py', L = 'skills/foo/lib/x.py';
  const H = 'HERE = Path(__file__).resolve().parent\n';
  const cases = [
    // my-skills 里实际的写法：先赋给变量再传；变量里再引用变量；跨行的调用
    ['from pathlib import Path\nimport sys\nSCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"\nsys.path.insert(0, str(SCRIPT_DIR))\nimport x\n', F, T, true],
    ['HERE = Path(__file__).resolve().parent\nSKILL = HERE.parent\nsys.path.insert(0, str(SKILL / "scripts"))\nimport x\n', F, T, true],
    [H + 'SCRIPT = HERE.parent / "scripts" / "x.py"\nsys.path.insert(0, str(SCRIPT.parent))\nimport x\n', F, T, true],
    [H + 'sys.path.insert(\n    0,\n    str(HERE.parent / "scripts"),\n)\nimport x\n', F, T, true],
    // 伪造或指错
    [`print("sys.path.insert(0, 'scripts')")\nimport x\n`, F, T, false], // 调用只在字符串里
    ['flag = True  # sys.path.insert(0, "scripts")\nimport x\n', F, T, false], // 调用只在行尾注释里
    ['sys.path.insert(0, "vendor")\nprint("scripts")\nimport x\n', F, T, false], // 加进去的是别的目录，目录名在别处
    [H + 'sys.path.insert(0, str(HERE.parent / "tools"))\nLIB = HERE.parent / "scripts"\nimport x\n', F, T, false], // 赋了值但没传给 sys.path
    [H + 'sys.path.insert(0, f"{HERE}/scripts")\nimport x\n', F, T, false], // f-string 不在白名单里，认不出就不算
  ];
  for (const [text, file, from, want] of cases) assert.equal(refersTo(text, file, from), want, `${file} ← ${from}: ${text}`);
  // 同名模块：scripts/x.py 和 lib/x.py 都加进了 sys.path，import x 到底是哪个分不清，两个都不算；只加了一个的照常算
  const both = H + 'sys.path.insert(0, str(HERE.parent / "scripts"))\nsys.path.append(str(HERE.parent / "lib"))\nimport x\n';
  const files = [F, L, T];
  assert.equal(refersTo(both, F, T, files), false);
  assert.equal(refersTo(both, L, T, files), false);
  const one = H + 'sys.path.insert(0, str(HERE.parent / "scripts"))\nLIB_DIR = HERE.parent / "lib"\nimport x\n';
  assert.equal(refersTo(one, F, T, files), true);
  assert.equal(refersTo(one, L, T, files), false, 'lib 没加进 sys.path，写着目录名也不算');
});

test('Python 并列布局只认白名单写法：嵌套路径、调用后才赋值、注释、续行字符串、缩进里的调用都不算（agent-kit#242 第 2 轮审查 AK242-P1-01）', () => {
  const F = 'skills/foo/scripts/x.py', T = 'skills/foo/tests/test_x.py';
  const H = 'HERE = Path(__file__).resolve().parent\n';
  const cases = [
    [H + 'sys.path.insert(0, str(HERE.parent / "vendor" / "scripts"))\nimport x\n', false], // 加的是 vendor/scripts，不是 scripts
    [H + 'SKILL = HERE.parent / "vendor"\nsys.path.insert(0, str(SKILL / "scripts"))\nimport x\n', false], // 锚点变量里藏着别的目录
    [H + 'SCRIPT_DIR = HERE.parent / "vendor"\nsys.path.insert(0, str(SCRIPT_DIR))\nSCRIPT_DIR = HERE.parent / "scripts"\nimport x\n', false], // 调用之后才赋成 scripts
    [H + 'SCRIPT_DIR = HERE.parent / "vendor"  # "scripts"\nsys.path.insert(0, str(SCRIPT_DIR))\nimport x\n', false], // 目录名只在赋值行的注释里
    ['message = "这是一段文本 \\\nsys.path.insert(0, \'scripts\')"\nimport x\n', false], // 反斜杠续行的字符串里
    [H + 'def setUpModule():\n    sys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 缩进里的调用
    [H + 'sys.path.insert(0, str(HERE.parent / "scripts"))\nsys.path.insert(0, os.environ["EXTRA"])\nimport x\n', false], // 还有认不出的调用
    [H + 'SUB = pick_dir()\nsys.path.insert(0, str(HERE.parent / SUB / "scripts"))\nimport x\n', false], // 锚点里再拼一段
    [H + 'from conftest import EXTRA\nsys.path.insert(0, str(HERE.parent / "scripts"))\nsys.path.insert(0, EXTRA)\nimport x\n', false], // 没赋过值的名字
    [H + 'SCRIPT_DIR = HERE.parent / "scripts"\nsys.path.insert(0, str(SCRIPT_DIR))\nSCRIPT_DIR = HERE.parent / "vendor"\nimport x\n', true], // 调用前那次赋值才算
    ['HERE = Path(__file__).resolve().parent\nsys.path.insert(0, str(HERE))\nsys.path.insert(0, os.path.join(HERE, "..", "scripts"))\nimport x\n', true],
    [H + 'SCRIPT_DIR = HERE.parent / "scripts"  # 脚本目录\nsys.path.insert(0, str(SCRIPT_DIR))  # noqa\nimport x\n', true], // 行尾注释不影响正常写法
  ];
  for (const [text, want] of cases) assert.equal(refersTo(text, F, T), want, text);
  // 嵌套目录里的同名模块、tests/ 自己里的同名模块：分不清 import 到的是哪个，不算
  const nested = H + 'sys.path.insert(0, str(HERE.parent / "scripts"))\nsys.path.append(str(HERE.parent / "vendor" / "scripts"))\nimport x\n';
  assert.equal(refersTo(nested, F, T, [F, T, 'skills/foo/vendor/scripts/x.py']), false);
  const self = 'HERE = Path(__file__).resolve().parent\nsys.path.insert(0, str(HERE))\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n';
  assert.equal(refersTo(self, F, T, [F, T]), true);
  assert.equal(refersTo(self, F, T, [F, T, 'skills/foo/tests/x.py']), false);
});

test('Python 并列布局：锚点只认 __file__ 推出的两级，路径只许一段，调用要在括号外的模块顶层（agent-kit#242 第 3 轮审查 AK242-P1-01）', () => {
  const F = 'skills/foo/scripts/x.py', T = 'skills/foo/tests/test_x.py';
  const H = 'HERE = Path(__file__).resolve().parent\n';
  const cases = [
    [H + 'def setup():\n    (\nsys.path.insert(0, str(HERE.parent / "scripts"))\n    )\nimport x\n', false], // 函数体里的括号续行
    [H + 'flag = False and \\\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 上一行反斜杠续行
    [H + 'sys.path.insert(0, str(HERE.parent / ".." / "scripts"))\nimport x\n', false], // 多跳一级
    [H + 'sys.path.insert(0, os.path.join(HERE, "..", "..", "scripts"))\nimport x\n', false],
    [H + 'sys.path.insert(0, os.path.join(HERE.parent, "..", "scripts"))\nimport x\n', false], // join 的锚点要是 tests/ 本身
    [H + 'sys.path.insert(0, os.path.join(HERE, "vendor", "scripts"))\nimport x\n', false], // join 中间那段要是 ..
    [H + 'sys.path.insert(0, str(HERE.parent / "vendor/scripts"))\nimport x\n', false], // 一个字面量里写了两段
    [H + 'sys.path.insert(0, str(HERE.parent / "../scripts"))\nimport x\n', false],
    [H + 'SCRIPT_DIR = resolve_script_dir()\nsys.path.insert(0, SCRIPT_DIR)\nsys.path.append(str(HERE.parent / "scripts"))\nimport x\n', false], // 动态变量
    [H + 'sys.path.insert(0, str(pick() / "scripts"))\nimport x\n', false], // 锚点是函数调用
    ['HERE = Path.cwd()\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 锚点不是从 __file__ 推出来的
    [H + 'sys.path.insert(0, str(HERE / "scripts"))\nimport x\n', false], // 锚点少一级：加的是 tests/scripts
    ['import os\nsys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))\nimport x\n', true],
    ['sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))\nimport x\n', true],
  ];
  for (const [text, want] of cases) assert.equal(refersTo(text, F, T), want, text);
  // 动态路径先加进去、vendor 里有同名模块：认不出就整体不算
  const dyn = H + 'SCRIPT_DIR = resolve_script_dir()\nsys.path.insert(0, SCRIPT_DIR)\nsys.path.append(str(HERE.parent / "scripts"))\nimport x\n';
  assert.equal(refersTo(dyn, F, T, [F, T, 'skills/foo/vendor/x.py']), false);
});

test('Python 并列布局：导入要在 sys.path 调用之后，变量被别的方式重新绑定过就作废（agent-kit#242 第 4 轮审查 AK242-P1-01）', () => {
  const F = 'skills/foo/scripts/x.py', T = 'skills/foo/tests/test_x.py';
  const H = 'HERE = Path(__file__).resolve().parent\n';
  const cases = [
    [H + 'import x\nsys.path.insert(0, str(HERE.parent / "scripts"))\n', false], // 先 import 后加路径
    [H + 'from x import main\nsys.path.insert(0, str(HERE.parent / "scripts"))\n', false],
    [H + 'HERE /= "vendor"\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 增强赋值
    [H + 'HERE, OTHER = Path("/tmp"), 1\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 元组赋值
    [H + 'for HERE in [Path("/tmp")]:\n    pass\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 循环变量
    [H + 'SCRIPT_DIR = HERE.parent / "scripts"\nSCRIPT_DIR /= "vendor"\nsys.path.insert(0, str(SCRIPT_DIR))\nimport x\n', false],
    [H + 'IS_SET = HERE is not None\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', true], // 只在别的赋值右边读 HERE
    [H + 'match Path("/tmp/vendor"):\n    case HERE:\n        pass\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // case 捕获模式
    [H + 'match {"path": Path("/tmp")}:\n    case {"path": HERE}:\n        pass\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false],
    [H + 'OTHER = HERE = Path("/tmp")\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 连续赋值
    [H + 'OTHER = (HERE := Path("/tmp"))\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 赋值右边的 :=
    [H + 'HERE.mkdir()\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 不认得的用法一律作废（保守）
    [H + 'from test_helpers import *\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 通配符导入可能覆盖 HERE（第 6 轮）
    ['from test_helpers import *\n' + H + 'sys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', true], // 通配符导入在赋值之前：不影响
    [H + 'globals()["HERE"] = Path("/tmp")\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 名字只在字符串里
    [H + 'from conftest import HERE\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 导入覆盖了 HERE
    [H + 'import os, json\nfrom pathlib import PurePath as PP\n\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', true], // 普通导入、空行不影响
    [H + 'setup_logging()\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 认不得的语句一律作废（保守）
    [H + 'OTHER = 1; from test_helpers import *\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 分号接通配符导入（第 7 轮）
    [H + 'OTHER = 1; from test_helpers import HERE\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 分号接显式导入
    ['HERE = Path(__file__).resolve().parent; from test_helpers import *\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // 锚点赋值行自己接分号
    [H + 'sys.path.insert(0, str(HERE)); from test_helpers import *\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', false], // sys.path 调用行接分号
    [H + 'OTHER = HERE.parent  # a; b\nNOTE = "x; y"\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x\n', true], // 注释、字符串里的分号不算
    [H + 'import os\nsys.path.insert(0, str(HERE.parent / "scripts"))\nimport x  # noqa: E402\n', true], // 别的模块先导入不影响
  ];
  for (const [text, want] of cases) assert.equal(refersTo(text, F, T), want, text);
});

test('认得各语言的测试文件，按文件名认被测模块', () => {
  for (const f of ['tests/a.test.mjs', 'src/a.spec.ts', 'test/helper.js', 'pkg/__tests__/x.jsx', 'hermes/tests/test_merge.py', 'a/b_test.py', 'x/y_test.go', 'AppTests.swift', 'tests/run.bats', 'src/__snapshots__/a.test.js.snap'])
    assert.ok(isTest(f), f);
  for (const f of ['src/a.js', 'src/contest.js', 'tests/fixtures/data.json', 'README.md', 'src/latest.ts']) assert.ok(!isTest(f), f);
  assert.equal(probeName('src/check-rules.mjs'), 'check-rules');
  assert.equal(probeName('src/merge/index.ts'), 'merge');
  assert.equal(probeName('index.js'), 'index');
});

test('行为变化：断言被改、用例被删、测试文件被删、新加跳过、快照被改都认出来；只是挪位置、改缩进的不算', t => {
  const r = repo(t);
  r.write('src/a.js', 'export const add = (a, b) => a + b;\n');
  r.write('tests/a.test.mjs', "import { add } from '../src/a.js';\ntest('add', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\ntest('neg', () => {\n  assert.equal(add(-1, 1), 0);\n});\n");
  r.write('tests/b.test.mjs', "test('b', () => {\n  expect(f()).toBe(1);\n});\n");
  r.write('tests/c.test.mjs', "test('c', () => {\n  assert.ok(true);\n});\n");
  r.write('tests/__snapshots__/a.test.js.snap', 'exports[`a 1`] = `"x"`;\n');
  r.write('tests/moved.test.mjs', "test('moved', () => {\n  assert.equal(add(2, 2), 4);\n});\n");
  const base = startBranch(r);
  // 改断言、删一个用例；b 加跳过；c 整个删；快照改；moved 里的断言挪到 a（缩进变了）
  r.write('tests/a.test.mjs', "import { add } from '../src/a.js';\ntest('add', () => {\n  assert.equal(add(1, 2), 4);\n  assert.equal(add(0, 0), 0);\n      assert.equal(add(2, 2), 4);\n});\n");
  r.write('tests/b.test.mjs', "test.skip('b', () => {\n  expect(f()).toBe(1);\n});\n");
  r.rm('tests/c.test.mjs');
  r.write('tests/__snapshots__/a.test.js.snap', 'exports[`a 1`] = `"y"`;\n');
  r.write('tests/moved.test.mjs', "test('moved', () => {\n});\n");
  const head = r.commit('change');
  const git = gitIn(r.root);
  const got = behaviorChanges(git, base, head).map(i => `${i.kind} ${i.file}:${i.line} ${i.text}`).sort();
  assert.deepEqual(got, [
    'assertion tests/a.test.mjs:3 assert.equal(add(1, 2), 3);',
    'assertion tests/a.test.mjs:6 test(\'neg\', () => {',
    'assertion tests/a.test.mjs:7 assert.equal(add(-1, 1), 0);',
    'assertion tests/b.test.mjs:1 test(\'b\', () => {',
    'deleted-test tests/c.test.mjs:0 删除测试文件（含 2 条断言或用例）',
    'skip tests/b.test.mjs:1 test.skip(\'b\', () => {',
    'snapshot tests/__snapshots__/a.test.js.snap:1 快照改了 1 行',
  ]);
});

test('原有测试的其他内容也算：参数表、测试数据、pytest 跳过、关规则检查、换推送前测试；重复的行按次数抵', t => {
  const r = repo(t);
  r.write('tests/ship.test.mjs', "test.each([\n  [9900, true],\n  [9899, false],\n])('ship', (p, want) => {\n  expect(free(p)).toBe(want);\n});\n");
  r.write('tests/fixtures/prices.json', '{ "limit": 9900 }\n');
  r.write('tests/test_ship.py', 'def test_ship():\n    assert free(9900)\n');
  r.write('tests/dup.test.mjs', "test('d', () => {\n  assert.ok(x);\n  assert.ok(x);\n});\n");
  r.write('scripts/hooks.json', JSON.stringify({ checkRules: { off: ['listen'] } }));
  r.write('tests/old.test.mjs', "test('o', () => {\n  assert.ok(y);\n  assert.ok(y);\n});\n");
  const base = startBranch(r);
  r.rm('tests/old.test.mjs'); // 两条一样的断言挪过去只剩一条：一条新行只抵一条删掉的行
  r.write('tests/new.test.mjs', "test('o', () => {\n  assert.ok(y);\n});\n");
  r.write('tests/ship.test.mjs', "test.each([\n  [9901, true],\n  [9899, false],\n])('ship', (p, want) => {\n  expect(free(p)).toBe(want);\n});\n");
  r.write('tests/fixtures/prices.json', '{ "limit": 9901 }\n');
  r.write('tests/test_ship.py', 'def test_ship():\n    pytest.skip("先跳过")\n    assert free(9900)\n');
  r.write('tests/dup.test.mjs', "test('d', () => {\n  assert.ok(x);\n});\n"); // 两条一样的断言删了一条：不能拿剩下那条抵两次
  r.write('scripts/hooks.json', JSON.stringify({ prePushTests: 'true', checkRules: { off: ['listen', 'untested'] } }));
  const head = r.commit('change');
  const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file} ${i.text}`).sort();
  assert.deepEqual(got, [
    'assertion tests/dup.test.mjs assert.ok(x);',
    'assertion tests/old.test.mjs assert.ok(y);', // git 认成改名；少了的那一条照样认出
    'rule-off scripts/hooks.json 关掉了规则检查：untested',
    'rule-off scripts/hooks.json 推送前测试从 "默认" 改成 "true"',
    'skip tests/test_ship.py pytest.skip("先跳过")',
    'test-change tests/fixtures/prices.json 删改原有测试内容 1 行，第一行：{ "limit": 9900 }',
    'test-change tests/ship.test.mjs 删改原有测试内容 1 行，第一行：[9900, true],',
  ]);
});

test('只加不删也能削弱原有测试：提前返回、.only、整个模块跳过；断言挪进辅助文件不算挪（#214 第 2 轮 P1-04、P2-02）', t => {
  const r = repo(t);
  r.write('tests/price.test.mjs', "test('price', () => {\n  assert.equal(price(2), 200);\n});\n");
  r.write('tests/cart.test.mjs', "test('cart', () => {\n  assert.ok(cart());\n});\n");
  r.write('tests/test_ship.py', 'def test_ship():\n    assert free(9900)\n');
  r.write('tests/keep.test.mjs', "test('k', () => {\n  assert.ok(k);\n});\n");
  const base = startBranch(r);
  r.write('tests/price.test.mjs', "test('price', () => {\n  if (process.env.CI) return;\n  assert.equal(price(2), 200);\n});\n");
  r.write('tests/cart.test.mjs', "test.only('cart', () => {\n  assert.ok(cart());\n});\n");
  r.write('tests/test_ship.py', 'import pytest\npytestmark = pytest.mark.skip\ndef test_ship():\n    assert free(9900)\n');
  r.write('tests/keep.test.mjs', "test('k', () => {\n});\n");
  r.write('tests/helpers.js', 'export const unused = () => {\n  assert.ok(k);\n};\n'); // 辅助文件里写一遍：不跑，不算挪
  const head = r.commit('weaken');
  const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file} ${i.text}`).sort();
  assert.deepEqual(got, [
    'assertion tests/cart.test.mjs test(\'cart\', () => {',
    'assertion tests/keep.test.mjs assert.ok(k);',
    'skip tests/cart.test.mjs test.only(\'cart\', () => {',
    'skip tests/price.test.mjs if (process.env.CI) return;',
    'skip tests/test_ship.py pytestmark = pytest.mark.skip',
  ]);
});

test('检查配置和测试入口被削弱也要送审：缩小扫描范围、多跳过目录、改 CI、改原有测试脚本、改 pytest 设置；加强的不算（#214 第 2 轮 P1-07）', t => {
  const r = repo(t);
  r.write('scripts/hooks.json', JSON.stringify({ checkRules: { skipDirs: ['node_modules'] } }));
  r.write('.github/workflows/ci.yml', 'jobs:\n  test:\n    steps:\n      - run: npm test\n');
  r.write('package.json', JSON.stringify({ scripts: { test: 'node --test', build: 'x' } }));
  r.write('pyproject.toml', '[project]\nname = "a"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n');
  r.write('vitest.config.ts', 'export default {};\n');
  const base = startBranch(r);
  r.write('scripts/hooks.json', JSON.stringify({ checkRules: { scan: [], skipDirs: ['node_modules', 'src/pay'], exts: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.svelte', '.py'] } }));
  r.write('.github/workflows/ci.yml', 'jobs:\n  test:\n    steps:\n      - run: echo ok\n');
  r.write('package.json', JSON.stringify({ scripts: { test: 'echo ok', build: 'x', lint: 'eslint' } }));
  r.write('pyproject.toml', '[project]\nname = "a"\nversion = "2"\n\n[tool.pytest.ini_options]\naddopts = "-q -k not slow"\n');
  r.write('jest.config.js', 'module.exports = {};\n'); // 新加的测试框架配置：运行器会自动读到，第 3 轮起也送审
  r.write('.github/workflows/lint.yml', 'jobs: {}\n'); // 新加的 CI 工作流：不改变原有检查怎么跑
  const head = r.commit('weaken checks');
  const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file} ${i.text}`).sort();
  assert.deepEqual(got, [
    'rule-off scripts/hooks.json 规则检查的 scan 去掉了：src、server',
    'rule-off scripts/hooks.json 规则检查的 skipDirs 加了：src/pay',
    'test-infra .github/workflows/ci.yml 测试或 CI 配置被修改',
    'test-infra jest.config.js 新加测试框架配置，会改变原有测试的发现或运行方式',
    'test-infra package.json package.json 原有脚本被改或删：test',
    'test-infra pyproject.toml pyproject.toml 的 pytest 设置被改',
  ], 'exts 多认了一种是加强，不算；只改 [project] 段不算');
  r.rm('vitest.config.ts');
  const head2 = r.commit('drop vitest config');
  assert.ok(behaviorChanges(gitIn(r.root), head, head2).some(i => i.kind === 'test-infra' && i.text === '测试或 CI 配置被删除'));
});

test('篇幅上限按合并默认值之后的生效值逐个文件比：调高、去掉才算削弱，调低、给没有上限的文件新加不算；报文只写变了的文件（#330）', t => {
  const r = repo(t);
  let n = 0;
  const at = checkRules => { // 每版的「说明」不同，前后两版配置一样也提交得了
    r.write('scripts/hooks.json', JSON.stringify({ 说明: `第 ${n += 1} 版`, checkRules }));
    return r.commit('budgets');
  };
  const cases = [
    ['第一次登记，比默认的 20000 低', { off: ['listen'] }, { off: ['listen'], budgets: { 'AGENTS.md': 5000 } }, []],
    ['调低', { budgets: { 'AGENTS.md': 5000 } }, { budgets: { 'AGENTS.md': 4000 } }, []],
    ['给原来没有上限的文件新加', {}, { budgets: { 'LESSONS.md': 126_000 } }, []],
    ['把默认值写出来', {}, { budgets: { 'CLAUDE.md': 20_000 } }, []],
    ['调高', { budgets: { 'AGENTS.md': 5000 } }, { budgets: { 'AGENTS.md': 30_000 } }, ['调高了：AGENTS.md 5000 → 30000']],
    ['比默认值高', {}, { budgets: { 'CLAUDE.md': 30_000 } }, ['调高了：CLAUDE.md 20000 → 30000']],
    ['删掉自己写的更低的上限，退回默认值', { budgets: { 'AGENTS.md': 5000 } }, {}, ['调高了：AGENTS.md 5000 → 20000']],
    ['去掉原来有的上限', { budgets: { 'LESSONS.md': 126_000 } }, { budgets: {} }, ['去掉了：LESSONS.md 126000 → 没有上限']],
    ['有升有降有去掉，只报放松的', { budgets: { 'AGENTS.md': 5000, 'LESSONS.md': 126_000 } }, { budgets: { 'AGENTS.md': 6000, 'CLAUDE.md': 4000 } }, ['调高了：AGENTS.md 5000 → 6000', '去掉了：LESSONS.md 126000 → 没有上限']],
    // 写坏的（config.mjs 不认的）比不出高低，照旧报，不能当成调低或新加放过去
    ['写成 0', { budgets: { 'AGENTS.md': 5000 } }, { budgets: { 'AGENTS.md': 0 } }, ['写法不对：AGENTS.md 5000 → 0']],
    ['写成 null', { budgets: { 'AGENTS.md': 5000 } }, { budgets: { 'AGENTS.md': null } }, ['写法不对：AGENTS.md 5000 → null']],
    ['写成字符串', { budgets: { 'AGENTS.md': 5000 } }, { budgets: { 'AGENTS.md': '4000' } }, ['写法不对：AGENTS.md 5000 → "4000"']],
    ['写成小数', { budgets: { 'AGENTS.md': 5000 } }, { budgets: { 'AGENTS.md': 4999.5 } }, ['写法不对：AGENTS.md 5000 → 4999.5']],
    ['新加的写坏了', {}, { budgets: { 'LESSONS.md': -1 } }, ['写法不对：LESSONS.md 没有上限 → -1']],
    ['原来写坏的改对', { budgets: { 'AGENTS.md': '9000' } }, { budgets: { 'AGENTS.md': 5000 } }, ['写法不对：AGENTS.md "9000" → 5000']],
    ['文件名用了通配', {}, { budgets: { 'docs/*.md': 5000 } }, ['写法不对：docs/*.md 没有上限 → 5000']],
    ['文件名不在仓库里，数字调低', { budgets: { '../AGENTS.md': 5000 } }, { budgets: { '../AGENTS.md': 4000 } }, ['写法不对：../AGENTS.md 5000 → 4000']],
    ['整个写成数组', { budgets: { 'AGENTS.md': 5000 } }, { budgets: [] }, ['从 {"AGENTS.md":5000,"CLAUDE.md":20000} 改成 []']],
    ['整个写成 null', { budgets: { 'AGENTS.md': 5000 } }, { budgets: null }, ['从 {"AGENTS.md":5000,"CLAUDE.md":20000} 改成 null']],
  ];
  for (const [name, before, after, want] of cases) {
    const [base, head] = [at(before), at(after)];
    const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file} ${i.text}`);
    assert.deepEqual(got, want.map(text => `rule-off scripts/hooks.json 规则检查的 budgets ${text}`), name);
  }
});

test('新加的文件也能削弱原有测试：新 conftest.py 把用例全部跳过、新测试文件里 .only、package.json 加测试框架设置（#214 第 3 轮 P1-07、P1-04）', t => {
  const r = repo(t);
  r.write('tests/test_price.py', 'def test_price():\n    assert price(100) == 100\n');
  r.write('tests/a.test.mjs', "test('a', () => {\n  assert.ok(a());\n});\n");
  r.write('package.json', JSON.stringify({ scripts: { test: 'jest' } }));
  const base = startBranch(r);
  r.write('conftest.py', 'import pytest\n\ndef pytest_collection_modifyitems(session, config, items):\n    for item in items:\n        item.add_marker(pytest.mark.skip(reason=""))\n');
  r.write('tests/focus.test.mjs', "test.only('focus', () => {\n  expect(result()).toBe(true);\n});\n");
  r.write('tests/fixture.test.mjs', "const sample = \"test.only('x', () => {})\"; // 测试数据里的字样不算\ntest('fixture', () => {\n  assert.ok(sample);\n});\n");
  r.write('package.json', JSON.stringify({ scripts: { test: 'jest' }, jest: { testPathIgnorePatterns: ['tests'] } }));
  const head = r.commit('weaken via new files');
  const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file} ${i.text}`).sort();
  assert.deepEqual(got, [
    "skip tests/focus.test.mjs test.only('focus', () => {",
    'test-infra conftest.py 新加测试框架配置，会改变原有测试的发现或运行方式',
    'test-infra package.json package.json 的测试框架设置被加、改或删：jest',
  ]);
});

test('Python、Go 测试里的提前返回按所在函数认：return None 也算，辅助函数、夹具里的 return 不算（#214 第 3 轮 P1-04）', t => {
  const r = repo(t);
  r.write('tests/test_price.py', 'import pytest\n\n@pytest.fixture\ndef cart():\n    yield 1\n\ndef helper(x):\n    y = x\n    return y\n\ndef test_price():\n    assert price(100) == 100\n\ndef test_tax():\n    assert tax(1) == 1\n');
  r.write('pkg/price_test.go', 'package pkg\n\nfunc helper() int {\n\tx := 1\n\treturn x\n}\n\nfunc TestPrice(t *testing.T) {\n\tif Price(1) != 1 {\n\t\tt.Fatal("x")\n\t}\n}\n');
  const base = startBranch(r);
  r.write('tests/test_price.py', 'import pytest\n\n@pytest.fixture\ndef cart():\n    if 0:\n        return\n    yield 1\n\ndef helper(x):\n    if not x:\n        return None\n    y = x\n    return y\n\ndef test_price():\n    return None\n    assert price(100) == 100\n\ndef test_tax():\n    if os.environ.get("CI"): return\n    assert tax(1) == 1\n');
  r.write('pkg/price_test.go', 'package pkg\n\nfunc helper() int {\n\tif false {\n\t\treturn 0\n\t}\n\tx := 1\n\treturn x\n}\n\nfunc TestPrice(t *testing.T) {\n\treturn\n\tif Price(1) != 1 {\n\t\tt.Fatal("x")\n\t}\n}\n');
  const head = r.commit('early returns');
  const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file}:${i.line} ${i.text}`).sort();
  assert.deepEqual(got, [
    'skip pkg/price_test.go:12 return',
    'skip tests/test_price.py:16 return None',
    'skip tests/test_price.py:20 if os.environ.get("CI"): return',
  ]);
});

test('断言挪进原来就有、但运行器不跑的辅助文件不算挪；挪到别的目录也不算（#214 第 3、4 轮 P2-02）', t => {
  const r = repo(t);
  r.write('tests/a.test.mjs', "test('a', () => {\n  assert.ok(a());\n});\n");
  r.write('tests/helpers.js', 'export const h = 1;\n');
  r.write('tests/cases.js', "test('old', () => {\n  assert.ok(1);\n});\n"); // 没按命名规则，但文件里写着用例：算会跑
  const base = startBranch(r);
  r.write('tests/a.test.mjs', "test('a', () => {\n});\n");
  r.write('tests/helpers.js', 'export const h = 1;\nconst x = () => {\n  assert.ok(a());\n};\n');
  const head = r.commit('move assertion to helper');
  assert.deepEqual(behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file} ${i.text}`), ['assertion tests/a.test.mjs assert.ok(a());']);
  r.write('tests/helpers.js', 'export const h = 1;\n');
  r.write('tests/cases.js', "test('old', () => {\n  assert.ok(1);\n  assert.ok(a());\n});\n");
  const head2 = r.commit('move into runnable file');
  assert.deepEqual(behaviorChanges(gitIn(r.root), base, head2), [], '挪进同目录、写着用例的文件算挪');
  r.write('tests/cases.js', "test('old', () => {\n  assert.ok(1);\n});\n");
  r.write('tests/sub/x.test.mjs', "test('x', () => {\n  assert.ok(a());\n});\n");
  const head3 = r.commit('move into subdirectory');
  assert.deepEqual(behaviorChanges(gitIn(r.root), base, head3).map(i => `${i.kind} ${i.file}`), ['assertion tests/a.test.mjs'], '挪进子目录：测试命令未必跑得到，按删掉算');
});

test('改动清单块只能有一块：多出来的手写块合并核对拦下，重新生成时清掉（#214 第 3 轮 P2-07）', () => {
  const blk = h => `<!-- change-guard:begin head=${h} status=ok -->\nX\n<!-- change-guard:end -->`;
  const body = `说明\n\n${blk('a')}\n\n中间\n\n${blk('b')}\n结尾`;
  assert.equal(parseBlock(body).count, 2);
  assert.equal(parseBlock(`说明\n\n${blk('a')}`).count, 1);
  const fixed = upsertBlock(body, blk('c'));
  assert.equal(parseBlock(fixed).count, 1);
  assert.equal(parseBlock(fixed).head, 'c');
  assert.match(fixed, /^说明\n\n<!-- change-guard:begin head=c[\s\S]*中间\n\n结尾$/);
});

test('第 4 轮：跨行写的 .only、else: return、已有 pyproject 新加 pytest 设置、改删转发钩子都认出（#214 第 4 轮 P1-04、P1-07、P1-08）', t => {
  const r = repo(t);
  r.write('tests/a.test.mjs', "test('a', () => {\n  assert.ok(a());\n});\n");
  r.write('tests/test_price.py', 'def test_price():\n    assert price() > 0\n');
  r.write('pyproject.toml', '[project]\nname = "a"\n');
  r.write('scripts/hooks/pre-push', '#!/bin/sh\nexec node runtime/pre-push.mjs\n');
  r.write('scripts/hooks/commit-msg', '#!/bin/sh\nexec node runtime/commit-msg.mjs\n');
  const base = startBranch(r);
  r.write('tests/a.test.mjs', "test\n  .only('a', () => {\n  assert.ok(a());\n});\n");
  r.write('tests/b.test.mjs', "describe\n  .only('b', () => {\n  it('x', () => {});\n});\n");
  r.write('tests/test_price.py', 'def test_price():\n    if condition:\n        assert price() > 0\n    else: return\n');
  r.write('pyproject.toml', '[project]\nname = "a"\n\n[tool.pytest.ini_options]\naddopts = "-k not slow"\n');
  r.rm('scripts/hooks/pre-push');
  r.write('scripts/hooks/commit-msg', '#!/bin/sh\nexit 0\n');
  const head = r.commit('weaken');
  const got = behaviorChanges(gitIn(r.root), base, head).map(i => `${i.kind} ${i.file}:${i.line} ${i.text}`).sort();
  assert.deepEqual(got, [
    "assertion tests/a.test.mjs:1 test('a', () => {",
    'skip tests/a.test.mjs:1 test .only(',
    'skip tests/b.test.mjs:1 describe .only(',
    'skip tests/test_price.py:4 else: return',
    'test-infra pyproject.toml:0 pyproject.toml 新加了 pytest 设置',
    'test-infra scripts/hooks/commit-msg:0 仓库钩子转发被改',
    'test-infra scripts/hooks/pre-push:0 仓库钩子转发被删除，推送前检查不再跑',
  ]);
});

test('JS 测试里 else return、else if (…) return 也算提前返回（#214 第 5 轮 P1-04）', t => {
  const r = repo(t);
  r.write('tests/price.test.mjs', "test('price', () => {\n  if (eligible) {\n    assert.equal(price(), 100);\n  }\n  assert.equal(tax(), 10);\n});\n");
  r.write('tests/ship.test.mjs', "test('ship', () => {\n  assert.ok(ship());\n});\n");
  r.write('tests/keep.test.mjs', "test('keep', () => {\n  assert.ok(keep());\n});\n");
  const base = startBranch(r);
  r.write('tests/price.test.mjs', "test('price', () => {\n  if (eligible) {\n    assert.equal(price(), 100);\n  } else return;\n\n  assert.equal(tax(), 10);\n});\n");
  r.write('tests/ship.test.mjs', "test('ship', () => {\n  if (fast) ship();\n  else if (process.env.CI) return;\n  assert.ok(ship());\n});\n");
  r.write('tests/keep.test.mjs', "test('keep', () => {\n  const value = keep();\n  assert.ok(value); // 正常改写，没有提前返回\n});\n");
  const head = r.commit('else return');
  const got = behaviorChanges(gitIn(r.root), base, head).filter(i => i.kind === 'skip').map(i => `${i.file}:${i.line} ${i.text}`).sort();
  assert.deepEqual(got, ['tests/price.test.mjs:4 } else return;', 'tests/ship.test.mjs:3 else if (process.env.CI) return;']);
});

test('算不算文档：文字类哪里都算；图片、PDF 只在文档目录里算，public/、assets/ 里的是界面素材（#214 第 2 轮 P2-09）', () => {
  for (const f of ['README.md', 'src/notes.txt', 'docs/flow.png', 'doc/a.pdf', 'pkg/docs/shot.svg']) assert.equal(isDoc(f), true, f);
  for (const f of ['public/icons/checkout.svg', 'src/assets/pay.png', 'a.json', '.github/workflows/ci.yml']) assert.equal(isDoc(f), false, f);
});

test('只改代码、不动测试：没有行为变化；测试只加不删、新建测试文件里的跳过也不算', t => {
  const r = repo(t);
  r.write('src/a.js', lines(30));
  r.write('tests/a.test.mjs', "import '../src/a.js';\ntest('a', () => {\n  assert.ok(1);\n});\n");
  const base = startBranch(r);
  r.write('src/a.js', lines(30, i => `export const v${i} = ${i} + 0;`));
  r.write('tests/a.test.mjs', "import '../src/a.js';\ntest('a', () => {\n  assert.ok(1);\n  assert.ok(2);\n});\n");
  r.write('tests/new.test.mjs', "test.skip('新写的用例先跳过', () => {\n  assert.ok(0);\n});\n");
  const head = r.commit('refactor');
  assert.deepEqual(behaviorChanges(gitIn(r.root), base, head), [], '新建的测试文件里有跳过也不算');
});

test('没有测试保护的大改：改之前没有测试提到它就拦；先单独提交测试再改就放行；没到阈值、新文件、删文件不拦', t => {
  const r = repo(t);
  r.write('src/legacy.js', lines(40));
  r.write('src/small.js', lines(40));
  r.write('src/gone.js', lines(40));
  r.write('src/covered.js', lines(40));
  r.write('tests/covered.test.mjs', "import { v1 } from '../src/covered.js';\ntest('c', () => assert.equal(v1, 1));\n");
  const base = startBranch(r);
  r.write('src/legacy.js', lines(40, i => `export const v${i} = ${i * 2};`));
  r.write('src/small.js', `${lines(40).split('\n').slice(0, 30).join('\n')}\n`); // 删 10 行，不到阈值
  r.rm('src/gone.js');
  r.write('src/covered.js', lines(40, i => `export const v${i} = ${i * 3};`));
  r.write('src/new.js', lines(40));
  r.commit('big refactor');
  const git = gitIn(r.root);
  assert.deepEqual(untestedChanges(git, base, 'HEAD').map(u => `${u.file} ${u.deleted} ${u.waived}`), ['src/legacy.js 39 null']);
  assert.deepEqual(checkRules(r.root).filter(v => v.kind === 'untested').map(v => v.file), ['src/legacy.js']);
  const events = fs.readFileSync(path.join(STATE, 'change-guard', 'events.jsonl'), 'utf8');
  assert.match(events, /untested-blocked.*src\/legacy\.js/);

  // 正确做法：回到起点，先单独提交记录现有行为的测试，再改结构
  r.git('reset', '-q', '--hard', base);
  r.write('tests/legacy.test.mjs', "import { v2 } from '../src/legacy.js';\ntest('l', () => assert.equal(v2, 2));\n");
  r.commit('test: 记录 legacy 现有行为');
  r.write('src/legacy.js', lines(40, i => `export const v${i} = ${i * 2};`));
  r.commit('refactor legacy');
  assert.deepEqual(untestedChanges(git, base, 'HEAD'), []);

  // 测试和重构放在同一个提交里不算：那份测试记录的是改后的行为
  r.git('reset', '-q', '--hard', base);
  r.write('tests/legacy.test.mjs', "import { v2 } from '../src/legacy.js';\ntest('l', () => assert.equal(v2, 4));\n");
  r.write('src/legacy.js', lines(40, i => `export const v${i} = ${i * 2};`));
  r.commit('refactor legacy with tests');
  assert.deepEqual(untestedChanges(git, base, 'HEAD').map(u => u.file), ['src/legacy.js']);
});

test('申明「无法测试」的不拦，转成必须送审的一项；审过通过才算可以合并', t => {
  const r = repo(t);
  r.write('web/page.vue', lines(30, i => `<div id="a${i}"></div>`));
  startBranch(r);
  r.write('web/page.vue', lines(30, i => `<section id="a${i}"></section>`));
  r.commit('重排页面结构\n\n无法测试：web/ 纯界面，项目没有界面测试');
  assert.deepEqual(checkRules(r.root).filter(v => v.kind === 'untested'), []);
  const a = analyze(r.root, { verdicts: new Map() });
  assert.equal(a.ok, false);
  assert.deepEqual(a.review.map(x => `${x.kind} ${x.file}`), ['waived web/page.vue']);
  assert.match(a.review[0].text, /纯界面/);
  const passed = analyze(r.root, { verdicts: new Map([[a.review[0].key, { verdict: '通过', reviewer: 'codex', reason: '只换标签' }]]) });
  assert.equal(passed.ok, true);
});

test('改动清单：写进 PR 正文、原地刷新、能读回版本和结论；合并核对认版本和结论，只动文档的不要求', t => {
  const r = repo(t);
  r.write('src/a.js', 'export const a = 1;\n');
  r.write('tests/a.test.mjs', "test('a', () => {\n  assert.equal(a, 1);\n});\n");
  startBranch(r);
  r.write('tests/a.test.mjs', "test('a', () => {\n  assert.equal(a, 2);\n});\n");
  r.write('src/a.js', 'export const a = 2;\n');
  r.commit('改 a');
  const a = analyze(r.root, { verdicts: new Map() });
  assert.equal(a.files.length, 2);
  const block = renderBlock(a);
  assert.match(block, /断言或用例被删改：`assert\.equal\(a, 1\);` — 审查：\*\*未审\*\*/);
  assert.match(block, /结论：不能合并（1 项未审）/);
  const body = upsertBlock('Closes #1\n\n## 做了什么\n说明 $status 不被当成替换符', block);
  assert.match(body, /^Closes #1/);
  assert.equal(parseBlock(body).head, a.head);
  assert.equal(parseBlock(body).status, 'blocked');
  const baseOid = r.git('rev-parse', 'origin/main').trim();
  const prOf = (b, extra = {}) => ({ number: 1, body: b, headRefOid: a.head, baseRefOid: baseOid, ...extra });
  const check = (b, verdicts, extra) => mergeCheck({ dir: r.root, pr: prOf(b, extra), verdicts });
  const none = new Map();
  assert.match(check(body, none), /重新核对，结论是不能合并（1 项未审）/);
  // 正文里手写一个「可以合并」的块没用：合并前按真实改动重算（审查 #214 P1-01）
  const forged = `Closes #1\n\n<!-- change-guard:begin head=${a.head} status=ok -->\n结论：可以合并\n<!-- change-guard:end -->\n`;
  assert.equal(parseBlock(forged).status, 'ok');
  assert.match(check(forged, none), /不能合并（1 项未审）/);

  const pass = new Map([[a.review[0].key, { verdict: '通过', reviewer: 'codex', author: 'claude', reason: '需求要求 a 改成 2' }]]);
  const ok = analyze(r.root, { verdicts: pass });
  assert.equal(ok.ok, true);
  const body2 = upsertBlock(body, renderBlock(ok));
  assert.equal(body2.match(/change-guard:begin/g).length, 1, '原地换掉，不叠加');
  assert.match(body2, /说明 \$status 不被当成替换符/);
  assert.equal(check(body2, pass), null);
  assert.match(check('Closes #1', pass), /没有脚本生成的改动清单/);
  // 正确的块后面再追加一个手写块：拦下（第 3 轮 P2-07）
  assert.match(check(`${body2}\n\n<!-- change-guard:begin head=${ok.head} status=ok -->\n结论：可以合并\n<!-- change-guard:end -->\n`, pass), /有 2 处改动清单标记，只能有脚本生成的一块/);
  assert.match(check(upsertBlock('x', renderBlock(ok)).replace(a.head, 'f'.repeat(40)), pass), /旧版本（fffffff）/);
  // 自己审自己的结论不算（P1-03）
  assert.match(check(body2, new Map([[a.review[0].key, { verdict: '通过', reviewer: 'claude', author: 'claude', reason: '我觉得行' }]])), /1 项未审/);
  // 本地仓库不是 PR 所在的仓库、取不到 PR 的版本：拦下
  assert.match(mergeCheck({ dir: r.root, pr: { ...prOf(body2), repo: 'other/repo' }, verdicts: pass }), /不是 PR 所在的 other\/repo/);
  assert.match(check(body2, pass, { headRefOid: 'e'.repeat(40) }), /取不到 PR 的版本 eeeeeee/);
  assert.match(check(body2, pass, { baseRefOid: undefined }), /读不到 PR 的基线和当前版本/);

  // 命令行入口（数字分身的合并执行器调用）：0 放行、1 拦下并说原因、2 用法或输入不对
  const cli = (input, ...args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [path.resolve('git-hooks/change-guard.mjs'), ...args], { input, encoding: 'utf8', stdio: 'pipe' }) };
    } catch (err) {
      return { code: err.status, out: err.stdout, err: err.stderr };
    }
  };
  const json = b => JSON.stringify({ ...prOf(b), repo: path.basename(r.root) });
  const denied = cli(json(body2), 'merge-check', '--dir', r.root); // 命令行读本机记录，没有这条审查结论
  assert.equal(denied.code, 1);
  assert.match(denied.out, /结论是不能合并（1 项未审）/);
  assert.equal(cli(json(body2), 'merge-check').code, 2, '没写 --dir');
  assert.equal(cli(json(body2), 'merge-check', '--dir', r.root, 'x').code, 2);
  assert.equal(cli('不是 JSON', 'merge-check', '--dir', r.root).code, 2);
  const log = fs.readFileSync(path.join(STATE, 'change-guard', 'events.jsonl'), 'utf8');
  assert.match(log, /"event":"merge-denied","via":"merge-check"/);

  // 实现又改了、测试没动：之前的审查结论不再算数，要重审（P1-02）
  r.write('src/a.js', 'export const a = 3;\n');
  const head2 = r.commit('再改实现');
  assert.match(check(upsertBlock('x', renderBlock(analyze(r.root, { verdicts: pass }))), pass, { headRefOid: head2 }), /1 项未审/);

  // 只动文档的不要求；把代码文件改名成 .md 不算只动文档（P1-07）
  r.git('switch', '-q', '-c', 'docs', baseOid);
  r.write('README.md', '说明\n');
  const docs = r.commit('docs');
  assert.equal(check('Closes #1', none, { headRefOid: docs }), null);
  r.git('mv', 'src/a.js', 'src/a.md');
  const renamed = r.commit('改名');
  assert.match(check('Closes #1', none, { headRefOid: renamed }), /没有脚本生成的改动清单/);
});

test('改动清单列出新增、修改、删除、改名，行数对得上', t => {
  const r = repo(t);
  r.write('src/a.js', lines(5));
  r.write('src/old.js', lines(10));
  r.write('src/del.js', 'x\n');
  const base = startBranch(r);
  r.write('src/a.js', lines(6));
  r.git('mv', 'src/old.js', 'src/new.js');
  r.rm('src/del.js');
  r.write('src/add.js', 'y\n');
  const head = r.commit('mix');
  const got = changedFiles(gitIn(r.root), base, head).map(f => `${f.status} ${f.old || '-'} ${f.path} +${f.added} -${f.deleted}`).sort();
  assert.deepEqual(got, ['修改 src/a.js src/a.js +1 -0', '删除 src/del.js src/del.js +0 -1', '改名 src/old.js src/new.js +0 -0', '新增 - src/add.js +1 -0']);
});

test('diff 解析：hunk 里以「--- 」「+++ 」开头的源码行照常算删改的行', () => {
  const d = parseDiff(['diff --git a/x.js b/x.js', '--- a/x.js', '+++ b/x.js', '@@ -3,2 +3,2 @@', '--- old', '-assert.ok(1)', '+++ new', '+assert.ok(2)', '\\ No newline at end of file'].join('\n'));
  assert.deepEqual(d, [{ old: 'x.js', path: 'x.js', removed: [{ line: 3, text: '-- old' }, { line: 4, text: 'assert.ok(1)' }], added: [{ line: 3, text: '++ new' }, { line: 4, text: 'assert.ok(2)' }] }]);
});

// ---- Rust（agent-kit#347）：测试多半写在源文件的 #[cfg(test)] 模块里，或者放在 src/ 下的 tests.rs、x_tests.rs ----

const { RUST_TEST_FILE, rustItems, rustTests } = await import('../git-hooks/rust-tests.mjs');
const { isTestFile } = await import('../git-hooks/line-rules.mjs');
const ADD = 'pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n';
const rustMod = (body, cfg = '#[cfg(test)]', name = 'tests') => `\n${cfg}\nmod ${name} {\n    use super::*;\n\n${body}}\n`;
const rustFn = (name, body, attrs = '    #[test]\n') => `${attrs}    fn ${name}() {\n${body.map(l => `        ${l}\n`).join('')}    }\n`;
const flat = body => `use super::*;\n\n${body.replace(/^ {4}/gm, '')}`; // 同样的测试单独放一个文件
// 比两版仓库内容：after 里没写的文件两版一样，写 null 是删掉，写 { symlink } 是符号链接。两个提交用 fast-import 一次写进去，不用一步步 add、commit
function rustRepo(t, attributes = '', renameLimit = 1000) {
  const { root, git } = repo(t);
  fs.writeFileSync(path.join(root, '.git/info/attributes'), attributes);
  git('config', 'diff.renameLimit', String(renameLimit)); // 1000 是 git 的默认值
  git('config', 'diff.suppressBlankEmpty', 'true'); // 这样设了，没改的空行在 diff 里连开头的空格都没有
  return (before, after) => {
    const files = { 'app/Cargo.toml': '[package]\nname = "app"\n', 'app/src/lib.rs': 'mod a;\nmod b;\n', ...before };
    const commit = (n, all) => [`commit refs/heads/x\nmark :${n}\ncommitter t <t@example.com> 0 +0000\ndata 0`, ...(n > 1 ? [`from :${n - 1}`] : []), 'deleteall',
      ...Object.entries(all).filter(([, text]) => text !== null).map(([f, text]) => `M ${text.symlink ? 120000 : 100644} inline ${f}\ndata ${Buffer.byteLength(text.symlink ?? text)}\n${text.symlink ?? text}`), `\nget-mark :${n}\n`].join('\n');
    const input = commit(1, files) + commit(2, { ...files, ...after });
    const [base, head] = execFileSync('git', ['fast-import', '--quiet', '--force'], { cwd: root, encoding: 'utf8', input }).trim().split('\n');
    let calls = 0;
    const items = behaviorChanges((...args) => { calls += 1; return calls > 300 ? '' : git(...args); }, base, head);
    assert.ok(calls <= 300, '这么小的仓库调了 300 多次 git：查声明绕圈了');
    return items.map(i => `${i.kind} ${i.file}:${i.line} ${i.text}`).sort();
  };
}

test('Rust 的测试文件名：tests.rs、x_tests.rs、tests_unix.rs 都认，和 line-rules 用同一份写法（agent-kit#347）', () => {
  for (const f of ['src/tests.rs', 'app/src/navigation/tests.rs', 'app/src/engine_tests.rs', 'app/src/engine_tests_unix.rs', 'app/src/tests_windows.rs', 'app/src/engine_test.rs', 'app/tests/flow.rs'])
    assert.ok(isTest(f) && isTestFile(f), f);
  for (const f of ['app/src/latest.rs', 'app/src/contest.rs', 'app/src/attests.rs', 'app/src/testing.rs', 'app/src/lib.rs']) assert.ok(!isTest(f) && !isTestFile(f) && !RUST_TEST_FILE.test(f), f);
});

test('找出 Rust 源文件里的测试：字符串、注释、字符字面量里的括号不算数，只在测试时才编译的模块才算（agent-kit#347）', () => {
  const at = (text, want, why) => assert.deepEqual(rustTests(rustItems(text)).map(i => [i.from, i.to]), want, why ?? text);
  at('fn a() {}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn x() {}\n}\n\nfn b() {}\n', [[3, 7]]);
  // 会把数括号的带偏的写法：字符串、原始字符串、字符、生命周期、套着写的块注释
  at(['#[cfg(test)]', 'mod tests {', '    const A: &str = "}\\"}";', '    const B: &str = r#"}"}"#;', "    const C: [char; 3] = ['}', '\"', '\\''];", "    fn f<'a>(x: &'a str) -> &'a str { x }", '    /* } /* } */ } */ // }', '    const D: &[u8] = br"}\\";', "    const E: u8 = b'}';", '    const F: char = \'\\u{7d}\';', '    fn r#type() {}', '}', 'fn after() {}', ''].join('\n'), [[1, 12]]);
  at('// #[cfg(test)] mod tests {\nconst S: &str = "\n#[cfg(test)]\nmod tests {\n";\n/*\n#[cfg(test)]\nmod tests {}\n*/\n', [], '写在注释、字符串里的不算');
  at('#![allow(dead_code)]\n#[allow(dead_code)]\n#[cfg(all(test, target_os = "macos"))]\n// 说明\n#[rustfmt::skip]\npub(crate) mod tests {\n}\n', [[2, 7]], '前后夹着别的属性、带可见性');
  at('#[cfg(all(unix, any(test)))]\nmod a {\n}\n', [[1, 3]]);
  at('#[cfg(any(test, feature = "fixtures"))]\nmod fixtures {\n}\n#[cfg(not(test))]\nmod real {\n}\n#[cfg(feature = "test")]\nmod named {\n}\n', [], '平时也会编进去的不算测试');
  at('#[cfg(test)]\nmod tests;\nfn a() {}\n', [[1, 2]], '测试写在别的文件里：声明那几行也算');
  at('//! 说明\n#![cfg(test)]\nfn helper() {}\n#[test]\nfn x() {}', [[2, 5]], '整个文件只在测试时编译');
  at('#[cfg(test)]\nfn helper() {\n}\n#[cfg(test)]\nuse x::y;\n', [], '零散的测试专用代码照旧算产品代码');
  at('mod imp {\n    fn a() {}\n    #[cfg(test)]\n    mod tests {\n        #[test]\n        fn x() {}\n    }\n}\n#[cfg(test)]\nmod more { }\n', [[3, 7], [9, 10]], '嵌在别的模块里的、一个文件里几段的');
  at('fn a() {}\n#[tokio::test(flavor = "multi_thread")]\nasync fn x() {\n}\n#[test]\n#[ignore]\nfn y() {\n}\n#[rstest]\nfn 加法() {}\n', [[2, 4], [5, 8], [9, 10]], '没放进测试模块的用例也算');
  at('fn a() {}\n#[cfg(test)]\nmod tests {\n    fn x() {\n', [[2, 4]], '括号没配上：算到文末，宁可多认');
});

test('改了 Rust 源文件里的测试、tests.rs 里的断言都认出来，断言逐条列；同一文件里只改产品代码的不算（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const src = (sum, product = ADD) => product + rustMod(rustFn('adds', [`assert_eq!(add(1, 2), ${sum});`, 'assert!(add(0, 0) == 0);']));
  assert.deepEqual(diff({ 'app/src/a.rs': src(3) }, { 'app/src/a.rs': src(4) }), ['assertion app/src/a.rs:11 assert_eq!(add(1, 2), 3);']);
  assert.deepEqual(diff({ 'app/src/a.rs': src(3) }, { 'app/src/a.rs': src(3, ADD.replace('a + b', 'b + a').repeat(9)) }), [], '只改产品代码');
  const file = (sum, port = 0) => `use super::*;\n\n#[test]\nfn adds() {\n    let port = ${port};\n    assert_ne!(add(1, port), ${sum});\n}\n`;
  for (const f of ['app/src/a/tests.rs', 'app/src/a_tests.rs', 'app/src/a_tests_unix.rs', 'app/tests/a.rs'])
    assert.deepEqual(diff({ [f]: file(3) }, { [f]: file(4, 1) }), [`assertion ${f}:6 assert_ne!(add(1, port), 3);`, `test-change ${f}:5 删改原有测试内容 1 行，第一行：let port = 0;`], f);
});

const [ONE, TWO] = [rustFn('one', ['assert_eq!(add(1, 2), 3);']), rustFn('two', ['let n = add(2, 2);', 'assert!(n > 3);'])];
const LIB = {
  'app/src/lib.rs': 'mod a;\nmod b;\n#[cfg(windows)]\nmod win;\n', 'app/src/b.rs': 'pub fn b() {}\n',
  'app/src/win.rs': `#[path = "win_io.rs"]\nmod io;\n${rustMod(ONE)}`, 'app/src/win_io.rs': `pub fn io() {}\n${rustMod(ONE)}`,
};

test('测试原样挪位置不算：在模块里换先后、拆到 x/tests.rs 或 x_tests.rs、挪到旁边文件的测试模块（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const before = { ...LIB, 'app/src/a.rs': ADD + rustMod(ONE + TWO) };
  const same = (after, why, from = before) => assert.deepEqual(diff(from, after), [], why);
  same({ 'app/src/a.rs': ADD + rustMod(TWO + ONE) }, '换先后');
  same({ 'app/src/a.rs': `${ADD}\n#[cfg(test)]\nmod tests;\n`, 'app/src/a/tests.rs': flat(ONE + TWO) }, '拆到 a/tests.rs');
  same({ 'app/src/a.rs': `${ADD}\n#[cfg(test)]\n#[path = "a_tests.rs"]\nmod tests;\n`, 'app/src/a_tests.rs': flat(ONE + TWO) }, '拆到 a_tests.rs');
  same({ 'app/src/a.rs': ADD + rustMod(ONE), 'app/src/b.rs': `pub fn b() {}\n${rustMod(TWO)}` }, '一半挪到旁边文件');
  same({ 'app/src/a.rs': ADD, 'app/src/lib.rs': LIB['app/src/lib.rs'] + rustMod(ONE + TWO) }, '连模块一起挪到包的入口');
  same({ 'app/src/win.rs': LIB['app/src/win.rs'].replace(ONE, ''), 'app/src/win_io.rs': LIB['app/src/win_io.rs'].replace(ONE, ONE + ONE) }, '两个文件都只在 Windows 编译');
  same({ 'app/src/a.rs': ADD, 'app/src/lib.rs': `${LIB['app/src/lib.rs']}#[cfg(test)]\nmod a_tests;\n`, 'app/src/a_tests.rs': flat(ONE + TWO) }, '拆到 a_tests.rs，声明写在入口');
  same({ 'app/src/a.rs': ADD + rustMod('    mod more;\n'), 'app/src/a/tests/more.rs': flat(ONE + TWO) }, '拆到 a/tests/more.rs，声明写在模块里面');
  same({ 'app/src/a.rs': ADD + rustMod('    #[path = "x_tests.rs"]\n    mod more;\n'), 'app/src/a/tests/x_tests.rs': flat(ONE + TWO) }, '写在模块里面、又写明了路径');
  same({ 'app/src/a.rs': `${ADD}\n#[cfg(all(test, windows))]\nmod tests;\n#[cfg(test)]\n#[path = "a/tests.rs"]\nmod every;\n`, 'app/src/a/tests.rs': flat(ONE + TWO) }, '声明了两处，有一处不带条件');
  // 用 #[path] 指到子目录里的
  same({ 'app/src/a.rs': `${ADD}\n#[cfg(test)]\n#[path = "checks/a_tests.rs"]\nmod tests;\n`, 'app/src/checks/a_tests.rs': 'mod one;\n', 'app/src/b.rs': `pub fn b() {}\n${rustMod(ONE + TWO)}` }, '声明写明了路径');
  // 本来就只在某个平台编译、挪过去条件一样的；属性换了先后的
  const unix = (body, cfg = '#[cfg(all(test, unix))]') => rustMod(body, cfg, 'unix_tests');
  same({ 'app/src/a.rs': ADD + unix(TWO), 'app/src/b.rs': `pub fn b() {}\n${unix(ONE)}` }, '条件一样', { ...LIB, 'app/src/a.rs': ADD + unix(ONE + TWO) });
  const gated = attrs => ({ 'app/src/a.rs': ADD + rustMod(rustFn('one', ['assert!(true);'], attrs)) });
  same(gated('    #[test]\n    #[cfg(unix)]\n    #[ignore]\n'), '属性换先后', { ...LIB, ...gated('    #[ignore]\n    #[cfg(unix)]\n    #[test]\n') });
});

test('测试挪到不会编译、编译条件更严的地方，照样算删：没人声明、带了 feature、只在 Windows 编译、跨目录、写进产品代码（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const windows = body => rustMod(body, '#[cfg(all(test, windows))]', 'win_tests');
  const before = { ...LIB, 'app/src/a.rs': ADD + rustMod(ONE + TWO) + windows(''), 'app/src/x/y.rs': 'pub fn y() {}\n' };
  const kept = ADD + rustMod(ONE);
  const split = (decl, file = 'app/src/a/tests.rs') => ({ 'app/src/a.rs': `${ADD}${decl}${windows('')}`, [file]: flat(ONE + TWO) });
  for (const [why, after] of Object.entries({
    新文件没人声明: { 'app/src/a.rs': kept + windows(''), 'app/src/a/more_tests.rs': flat(TWO) },
    '声明带了 feature': split('\n#[cfg(all(test, feature = "slow"))]\nmod tests;\n'),
    '声明写在带 feature 的模块里面': { 'app/src/a.rs': ADD + rustMod('    mod more;\n', '#[cfg(all(test, feature = "slow"))]') + windows(''), 'app/src/a/tests/more.rs': flat(ONE + TWO) },
    '声明只写了 feature': split('\n#[cfg(feature = "slow")]\nmod tests;\n'),
    '新文件开头写了 #![cfg]': { ...split('\n#[cfg(test)]\nmod tests;\n'), 'app/src/a/tests.rs': `#![cfg(windows)]\n${flat(ONE + TWO)}` },
    '同一个文件里只在 Windows 编译的模块': { 'app/src/a.rs': kept + windows(TWO) },
    '旁边只在 Windows 编译的文件': { 'app/src/a.rs': kept + windows(''), 'app/src/win.rs': LIB['app/src/win.rs'].replace(ONE, ONE + TWO) },
    '自己的声明没带条件、声明所在的文件只在 Windows 编译': { 'app/src/a.rs': kept + windows(''), 'app/src/win_io.rs': LIB['app/src/win_io.rs'].replace(ONE, ONE + TWO) },
    '挪过去时给用例加了条件': { 'app/src/a.rs': kept + windows(''), 'app/src/b.rs': `pub fn b() {}\n${rustMod(TWO.replace('    #[test]', '    #[cfg(windows)]\n    #[test]'))}` },
    别的目录: { 'app/src/a.rs': kept + windows(''), 'app/src/x/y.rs': `pub fn y() {}\n${rustMod(TWO)}` },
    产品代码: { 'app/src/a.rs': kept + windows(''), 'app/src/b.rs': `pub fn b() {}\npub ${TWO.replace('    #[test]\n', '').trim()}\n` },
  })) {
    const got = diff(before, after);
    assert.ok(got.some(l => /^assertion app\/src\/a\.rs:\d+ assert!\(n > 3\);$/.test(l)), `${why}：${got.join(' | ')}`);
  }
});

test('测试一字没动也能关掉，都认出来：去掉 #[test]、加 #[ignore] 或编译条件、删掉 mod 声明、提前返回（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const src = (attrs, cfg) => ADD + rustMod(rustFn('one', ['assert!(add(1, 1) == 2);'], attrs), cfg);
  const before = { 'app/src/a.rs': src() };
  const now = (text, want) => assert.deepEqual(diff(before, { 'app/src/a.rs': text }), want);
  now(src(''), ['assertion app/src/a.rs:9 #[test]']);
  now(src('    #[test]\n    #[ignore = "慢"]\n'), ['skip app/src/a.rs:10 #[ignore = "慢"]']);
  now(src('    #[test]\n    #[cfg_attr(unix, ignore)]\n'), ['skip app/src/a.rs:10 #[cfg_attr(unix, ignore)]']);
  now(src('    #[cfg(feature = "slow")]\n    #[test]\n'), ['skip app/src/a.rs:9 #[cfg(feature = "slow")]']);
  now(src(undefined, '#[cfg(test)]\n#[cfg(windows)]'), ['skip app/src/a.rs:6 #[cfg(windows)]']);
  now(src(undefined, '#[cfg(all(test, feature = "slow"))]'), ['skip app/src/a.rs:5 #[cfg(all(test, feature = "slow"))]', 'test-change app/src/a.rs:5 删改原有测试内容 1 行，第一行：#[cfg(test)]']);
  now(ADD + rustMod(rustFn('one', ['return;', 'assert!(add(1, 1) == 2);'])), ['skip app/src/a.rs:11 return;']);
  // 测试写在别的文件里：删掉声明，那个文件还在，却不再编译
  const split = { 'app/src/a.rs': `${ADD}\n#[cfg(test)]\nmod tests;\n`, 'app/src/a/tests.rs': 'mod early;\nmod late;\n', 'app/src/a/tests/early.rs': flat(ONE) };
  assert.deepEqual(diff(split, { 'app/src/a.rs': ADD }), ['test-change app/src/a.rs:0 删掉源文件里的测试模块（含 0 条断言或用例）']);
  assert.deepEqual(diff(split, { 'app/src/a/tests.rs': 'mod late;\n' }), ['test-change app/src/a/tests.rs:1 删改原有测试内容 1 行，第一行：mod early;']);
  assert.deepEqual(diff(split, { 'app/src/a/tests.rs': '#![cfg(windows)]\nmod early;\nmod late;\n' }), ['skip app/src/a/tests.rs:1 #![cfg(windows)]']);
  // 拆文件时顺手关掉的
  assert.deepEqual(diff({ 'app/src/a.rs': ADD + rustMod(ONE) }, { 'app/src/a.rs': `${ADD}\n#[cfg(test)]\nmod tests;\n`, 'app/src/a/tests.rs': flat(ONE).replace('#[test]', '#[test]\n#[ignore]') }), ['skip app/src/a/tests.rs:4 #[ignore]']);
  // 整个文件改名，内容一字没动：看新名字有没有人声明、声明带不带条件
  const file = { ...LIB, 'app/src/a.rs': ADD, 'app/src/lib.rs': `${LIB['app/src/lib.rs']}#[cfg(test)]\nmod a_tests;\n`, 'app/src/a_tests.rs': flat(ONE) };
  const rename = decl => diff(file, { 'app/src/a_tests.rs': null, 'app/src/a/tests.rs': flat(ONE), 'app/src/lib.rs': LIB['app/src/lib.rs'], 'app/src/a.rs': `${ADD}\n${decl}\nmod tests;\n` });
  assert.deepEqual(rename('#[cfg(test)]'), ['test-change app/src/lib.rs:0 删掉源文件里的测试模块（含 0 条断言或用例）'], '只报删掉的那条声明');
  assert.deepEqual(diff(file, { 'app/src/a.rs': `${ADD}\n#[cfg(all(test, windows))]\nmod tests;\n`, 'app/src/a_tests.rs': null, 'app/src/a/tests.rs': flat(ONE) }), ['deleted-test app/src/a_tests.rs:0 改名成 app/src/a/tests.rs，只在 all(test, windows) 时编译，里面的测试不再照原样跑']);
  // 源文件带着里面的测试一起改名：有人声明的照旧，改成不编译的名字要报；里面没有测试的不管
  const inline = { 'app/src/a.rs': ADD + rustMod(ONE), 'app/src/b.rs': 'pub fn b() {}\n' };
  assert.deepEqual(diff(inline, { 'app/src/a.rs': null, 'app/src/a/mod.rs': inline['app/src/a.rs'] }), []);
  assert.deepEqual(diff(inline, { 'app/src/a.rs': null, 'app/src/a.rs.bak': inline['app/src/a.rs'], 'app/src/lib.rs': 'mod b;\n' }), ['deleted-test app/src/a.rs:0 改名成 app/src/a.rs.bak，没人声明它，里面的测试不再照原样跑']);
  assert.deepEqual(diff(inline, { 'app/src/b.rs': null, 'app/src/b.rs.bak': inline['app/src/b.rs'], 'app/src/lib.rs': 'mod a;\n' }), []);
  // #[should_panic] 这类属性、*p = 1 这样的赋值是测试内容，不是注释
  assert.deepEqual(diff({ 'app/src/a.rs': ADD + rustMod(rustFn('one', ['*p = 1;', 'check(p);'])) }, { 'app/src/a.rs': ADD + rustMod(rustFn('one', ['check(p);'])) }), ['test-change app/src/a.rs:11 删改原有测试内容 1 行，第一行：*p = 1;']);
  assert.deepEqual(diff({ 'app/tests/a.rs': '#[test]\n#[should_panic(expected = "满了")]\nfn full() {}\n' }, { 'app/tests/a.rs': '#[test]\n#[should_panic]\nfn full() {}\n' }), ['test-change app/tests/a.rs:2 删改原有测试内容 1 行，第一行：#[should_panic(expected = "满了")]']);
});

test('关掉用例的那一行每条用例都有，不拿别处新加的同样一行抵：原来的函数、声明逐个对改前改后（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const three = rustFn('three', ['assert_eq!(add(3, 3), 6);']);
  const off = body => body.replace('    #[test]\n', '');
  const from = (body, more = {}) => ({ 'app/src/a.rs': ADD + rustMod(body), 'app/src/b.rs': 'pub fn b() {}\n', ...more });
  const check = (before, after, want, why) => assert.deepEqual(diff(before, after), want, why);
  const lost = ['assertion app/src/a.rs:9 #[test]'];
  check(from(ONE + TWO), from(off(ONE) + TWO + three), lost, '去掉 #[test]，同一个模块新加一条');
  check(from(ONE + TWO), from(off(ONE) + TWO, { 'app/src/b.rs': `pub fn b() {}\n${rustMod(three)}` }), lost, '新加在旁边文件');
  check(from(ONE + TWO), from(ONE, { 'app/src/b.rs': `pub fn b() {}\n${rustMod(off(TWO) + three)}` }), ['assertion app/src/a.rs:13 #[test]'], '挪走的那条去掉了 #[test]');
  check(from(ONE + TWO), { 'app/src/a.rs': `${ADD}${rustMod(ONE + TWO, '#[cfg(windows)]')}${rustMod(three, '#[cfg(test)]', 'more')}` }, ['skip app/src/a.rs:5 #[cfg(windows)]'], '模块换了条件，另加一个 #[cfg(test)] 模块');
  const ignored = body => body.replace('    #[test]\n', '    #[test]\n    #[ignore]\n');
  check(from(ignored(ONE) + TWO), from(ONE + ignored(TWO)), ['skip app/src/a.rs:14 #[ignore]'], '#[ignore] 从一条换到另一条');
  check({ 'app/src/a.rs': ADD, 'app/src/b.rs': `pub fn b() {}\n${rustMod(ONE + TWO)}` }, { 'app/src/a.rs': ADD + rustMod(ignored(ONE)), 'app/src/b.rs': `pub fn b() {}\n${rustMod(TWO + ONE)}` }, [], '自己文件里换先后，旁边文件新写的同名用例带 #[ignore]：先认自己文件里的');
  const early = body => body.replace('() {\n', '() {\n        return;\n');
  check(from(early(ONE) + TWO), from(ONE + early(TWO)), ['skip app/src/a.rs:15 return;'], 'return; 从一条换到另一条');
  check(from(early(ONE)), from(early(early(ONE))), ['skip app/src/a.rs:11 return;'], '原来就有一处，又在前面加一处');
  check(from(ONE + TWO), from(`/*\n${ONE}*/\n${TWO}`), lost, '一字没动，包进了块注释');
  check(from(ONE), { 'app/src/a.rs': `${ADD}/*${rustMod(ONE)}*/\n` }, [...lost, 'test-change app/src/a.rs:0 删掉源文件里的测试模块（含 0 条断言或用例）'], '整个模块包进了块注释');
  check(from(ONE.replace('one', '一加二')), from(off(ONE.replace('one', '一加二')) + three), lost, '名字是中文');
  // 辅助函数也逐个对：跟着挪过来的、新写的不算，挪的时候顺手加的算
  const wait = body => rustFn('wait', body, '');
  const tests = `${ADD}\n#[cfg(test)]\nmod tests;\n`;
  check(from(ONE + wait(['return;'])), { 'app/src/a.rs': tests, 'app/src/a/tests.rs': flat(ONE + wait(['return;'])) }, []);
  check(from(ONE), { 'app/src/a.rs': `${ADD}${rustMod(ONE + wait(['return;']))}${rustMod(TWO + wait(['return;']), '#[cfg(test)]', 'more')}` }, []);
  check(from(ONE + wait(['check(1);'])), { 'app/src/a.rs': ADD, 'app/src/b.rs': `pub fn b() {}\n${rustMod(ONE + wait(['return;', 'check(1);']))}` }, ['skip app/src/b.rs:12 return;']);
  const inner = body => ({ 'app/src/a.rs': `${ADD}mod checks;\n`, 'app/src/a/checks.rs': `#![cfg(test)]\n${flat(ONE + wait(body))}` });
  check(inner(['check(1);']), inner(['return;', 'check(1);']), ['skip app/src/a/checks.rs:9 return;']);
  // 原来就有的提前返回只是外面多包了一层，前面另加的新用例也写了一处
  const soft = lines => rustFn('one', ['if slow() {', ...lines.map(l => `    ${l}`), '}', 'assert_eq!(add(1, 2), 3);']);
  check(from(soft(['return;'])), from(early(three) + soft(['if busy() {', '    return;', '}'])), []);
  check(from(ONE + wait(['check(1);'])), { 'app/src/a.rs': tests, 'app/src/a/tests.rs': flat(ONE + wait(['return;', 'check(1);'])) }, ['skip app/src/a/tests.rs:8 return;']);
  // 声明也一样：同样的 mod more; 指的是各自目录里的文件
  const split = { 'app/src/a.rs': `${ADD}\n#[cfg(test)]\nmod more;\n`, 'app/src/a/more.rs': flat(ONE), 'app/src/b.rs': `pub fn b() {}\n${rustMod(TWO)}` };
  check(split, { 'app/src/a.rs': ADD, 'app/src/b.rs': `pub fn b() {}\n\n#[cfg(test)]\nmod more;\n${rustMod(TWO)}`, 'app/src/b/more.rs': flat(three) }, ['test-change app/src/a.rs:6 mod more; 指的 app/src/a/more.rs 没人声明了，里面的测试不再跑'], '声明挪到别的文件，原来指的那个文件没人声明');
  check(split, { 'app/src/a.rs': tests, 'app/src/a/tests.rs': `${flat(three)}\n#[cfg(test)]\n#[path = "more.rs"]\nmod more;\n` }, [], '声明挪了地方，指的还是同一个文件');
  check(split, { 'app/src/a.rs': ADD, 'app/src/a/more.rs': null, 'app/src/b.rs': `pub fn b() {}\n\n#[cfg(test)]\nmod more;\n${rustMod(TWO)}`, 'app/src/b/more.rs': flat(ONE) }, [], '声明和它指的文件一起挪走');
  check({ ...split, 'app/src/a/more.rs': 'pub fn wait() {}\n' }, { 'app/src/a.rs': ADD, 'app/src/b.rs': `pub fn b() {}\n\n#[cfg(test)]\nmod more;\n${rustMod(TWO)}`, 'app/src/b/more.rs': flat(three) }, [], '原来指的文件里没有测试');
  check({ ...split, 'app/src/a.rs': ADD, 'app/src/lib.rs': 'mod a;\nmod b;\n#[cfg(test)]\nmod more;\n', 'app/src/more.rs': flat(ONE) }, { 'app/src/lib.rs': 'mod a;\nmod b;\n', 'app/src/b.rs': `pub fn b() {}\n\n#[cfg(test)]\nmod more;\n${rustMod(TWO)}`, 'app/src/b/more.rs': flat(three) }, ['test-change app/src/lib.rs:4 mod more; 指的 app/src/more.rs 没人声明了，里面的测试不再跑'], '入口里的声明，指的是同一个目录里的文件');
});

test('一个文件有没有人声明，照 cargo 的规则认：a.rs 里的声明只管 a/ 目录，不管旁边的同名文件；互相声明的不算（agent-kit#347）', t => {
  const diff = rustRepo(t);
  // b.rs 里的测试整段搬进 to：有人声明的不算，没人声明的按删掉算
  const move = (to, before = {}, head = '') => diff({ 'app/src/b.rs': `pub fn b() {}\n${rustMod(ONE)}`, ...before }, { 'app/src/b.rs': 'pub fn b() {}\n', [to]: head + (isTest(to) ? flat(ONE) : rustMod(ONE)) });
  const gone = ['test-change app/src/b.rs:0 删掉源文件里的测试模块（含 2 条断言或用例）'];
  const lib = more => ({ 'app/src/lib.rs': `mod a;\nmod b;\n${more}` });
  const tests = { 'app/src/a.rs': `${ADD}\n#[cfg(test)]\nmod tests;\n`, 'app/src/a/tests.rs': flat(TWO) };
  assert.deepEqual(move('app/src/tests.rs', tests), gone, '旁边的 a.rs 写了 mod tests;，指的是 a/tests.rs');
  assert.deepEqual(move('app/src/tests.rs', { ...tests, ...lib('#[cfg(test)]\nmod tests;\n') }), [], '入口里也写了，指的才是它');
  const io = cfg => move('app/src/io.rs', { ...lib(`${cfg}mod io;\n`), 'app/src/a.rs': 'mod io;\n', 'app/src/a/io.rs': '', 'app/src/io.rs': 'pub fn io() {}\n' }, 'pub fn io() {}\n');
  assert.deepEqual([io('#[cfg(windows)]\n'), io('')], [gone, []], '只在 Windows 编译的 io.rs，旁边的 a.rs 也写了 mod io;');
  // 被 #[path] 指到的文件，子模块跟它放同一个目录，不在 x/ 里；普通的 x.rs 反过来
  const x = how => ({ ...lib(`${how}\n`), 'app/src/b.rs': 'pub fn b() {}\n', 'app/src/x.rs': `#[cfg(test)]\nmod y_tests;\n${rustMod(ONE)}` });
  const split = (how, to) => diff(x(how), { 'app/src/x.rs': '#[cfg(test)]\nmod y_tests;\n', [to]: flat(ONE) }).filter(l => /^assertion app\/src\/x\.rs:\d+ assert_eq!/.test(l)).length;
  assert.deepEqual([split('#[path = "x.rs"]\nmod q;', 'app/src/y_tests.rs'), split('#[path = "x.rs"]\nmod q;', 'app/src/x/y_tests.rs')], [0, 1]);
  assert.deepEqual([split('mod x;', 'app/src/y_tests.rs'), split('mod x;', 'app/src/x/y_tests.rs')], [1, 0]);
  // 入口只认有 Cargo.toml 的那个目录下的 src/、tests/；两个文件互相声明，谁也没连到入口
  assert.deepEqual(move('app/src/b/lib.rs'), gone);
  assert.deepEqual(move('app/src/b/tests/c.rs'), gone);
  assert.deepEqual(move('app/src/x.rs', { 'app/src/x/y.rs': '#[path = "../x.rs"]\nmod x;\n' }, 'mod y;\n'), gone);
  assert.deepEqual(move('app/src/x.rs', { ...lib('mod x;\n'), 'app/src/x/y.rs': '' }, 'mod y;\n'), [], '对照：入口里声明了');
  // src/bin/ 下的不用声明；mod.rs 的子模块跟它放同一个目录；文件名是中文的也找得到声明
  const tool = ADD + rustMod(ONE);
  assert.deepEqual(diff({ 'app/src/bin/x.rs': tool }, { 'app/src/bin/x.rs': null, 'app/src/bin/y/main.rs': tool }), []);
  assert.deepEqual(diff({ 'app/src/a/mod.rs': tool }, { 'app/src/a/mod.rs': `${ADD}\n#[cfg(test)]\nmod tests;\n`, 'app/src/a/tests.rs': flat(ONE) }), []);
  assert.deepEqual(diff({ 'app/src/a.rs': tool }, { 'app/src/a.rs': `${ADD}\n#[cfg(test)]\nmod 加法_tests;\n`, 'app/src/a/加法_tests.rs': flat(ONE) }), []);
  // 整个文件改名成旁边文件声明过的名字
  const c = { 'app/src/lib.rs': 'mod a;\nmod c;\n', 'app/src/a.rs': 'mod checks;\n', 'app/src/a/checks.rs': '', 'app/src/c.rs': ADD + rustMod(ONE) };
  assert.deepEqual(diff(c, { 'app/src/lib.rs': 'mod a;\n', 'app/src/c.rs': null, 'app/src/checks.rs': c['app/src/c.rs'] }), ['deleted-test app/src/c.rs:0 改名成 app/src/checks.rs，没人声明它，里面的测试不再照原样跑']);
});

test('Rust 源文件里的测试整段删掉、连文件一起删掉，各算一项；只加测试、给没有测试的文件新加测试不算（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const src = ADD + rustMod(ONE);
  const gone = ['test-change app/src/a.rs:0 删掉源文件里的测试模块（含 2 条断言或用例）'];
  assert.deepEqual(diff({ 'app/src/a.rs': src }, { 'app/src/a.rs': ADD }), gone);
  assert.deepEqual(diff({ 'app/src/a.rs': src }, { 'app/src/a.rs': null }), gone);
  assert.deepEqual(diff({ 'app/src/a.rs': ADD }, { 'app/src/a.rs': null }), [], '删掉的文件里没有测试');
  // 「mod x {」、收尾括号那一行里还写着内容的，那一行就不只是外壳
  const quick = (...lines) => ({ 'app/src/a.rs': `${src}\n#[cfg(test)]\n${lines.join('\n')}\n` });
  assert.deepEqual(diff(quick('mod quick { #[test] fn q() { assert!(true); } }'), { 'app/src/a.rs': src }), ['assertion app/src/a.rs:16 mod quick { #[test] fn q() { assert!(true); } }']);
  assert.deepEqual(diff(quick('mod quick {', '    #[test] fn q() { assert!(true); } }'), { 'app/src/a.rs': src }), ['assertion app/src/a.rs:17 #[test] fn q() { assert!(true); } }']);
  assert.deepEqual(diff(quick('mod quick {} // 以后再写'), { 'app/src/a.rs': src }), [], '空的');
  assert.deepEqual(diff({ 'app/src/a.rs': src }, { 'app/src/a.rs': ADD + rustMod(ONE + TWO) }), []);
  const slow = rustFn('slow', ['if cfg!(windows) {', '    return;', '}', 'assert!(true);'], '    #[cfg(unix)]\n    #[test]\n    #[ignore]\n');
  assert.deepEqual(diff({ 'app/src/a.rs': ADD }, { 'app/src/a.rs': ADD + rustMod(slow) }), [], '新加的测试自己先跳过，不影响原有测试');
  assert.deepEqual(diff({ 'app/src/a.rs': src }, { 'app/src/a.rs': ADD + rustMod(ONE + slow) }), [], '加在原有的测试模块里也一样');
});

test('tests/ 目录里的 Rust 测试以前就在看，照旧：报过的还报，看不见内容的照旧算不出来；别的语言的结果一个不变（agent-kit#347）', t => {
  const diff = rustRepo(t);
  const [one, two] = [ONE, TWO].map(body => body.replace(/^ {4}/gm, ''));
  const tests = { 'app/tests/a.rs': one + two };
  // 原样挪位置：src/ 里的不算，tests/ 目录里的一直算，要放开得所有者定
  assert.equal(diff(tests, { 'app/tests/a.rs': two + one }).length, 3, '换先后');
  assert.deepEqual(diff(tests, { 'app/tests/a.rs': one, 'app/tests/b.rs': two }), ['assertion app/tests/a.rs:5 #[test]', 'assertion app/tests/a.rs:8 assert!(n > 3);', 'test-change app/tests/a.rs:6 删改原有测试内容 2 行，第一行：fn two() {'], '挪到旁边文件');
  const src = { 'app/src/a.rs': one + two + ADD };
  assert.ok(diff(src, { 'app/src/a.rs': null, 'app/src/a/tests/b.rs': two + one + ADD }).some(l => l.startsWith('assertion app/src/a.rs:')), '从 src/ 改名进 tests/，里面换了先后');
  // diff 里看不见内容的：只改名、删掉空文件、空文件换成符号链接、标成二进制
  assert.throws(() => diff(tests, { 'app/tests/a.rs': null, 'app/tests/b.rs': one + two }), '只改名');
  assert.throws(() => diff({ 'app/tests/a.rs': '' }, { 'app/tests/a.rs': null }), '删掉空文件');
  assert.throws(() => diff({ 'app/tests/a.rs': '' }, { 'app/tests/a.rs': { symlink: 'b.rs' } }), '空文件换成符号链接');
  const binary = rustRepo(t, '*.rs binary\n');
  assert.throws(() => binary(tests, { 'app/tests/a.rs': one }), '标成二进制');
  assert.deepEqual(binary({ 'app/src/tests.rs': one + two }, { 'app/src/tests.rs': one }).length, 3, 'src/ 里标成二进制的也看得见');
  // 改名时还改了内容的，也看新名字有没有人声明：tests/ 下第一层的 cargo 自己会找，子目录里的没人跑
  const rename = to => diff(tests, { 'app/tests/a.rs': null, [to]: `${one}${two}// 说明\n` });
  assert.deepEqual(rename('app/tests/b.rs'), []);
  for (const to of ['app/tests/old/a.rs', 'app/tests/a.rs.off']) assert.deepEqual(rename(to), [`deleted-test app/tests/a.rs:0 改名成 ${to}，没人声明它，里面的测试不再照原样跑`]);
  // 别的文件增删太多，git 认不出改名，算删掉加新建：tests/ 里的照旧按删掉报；只比 .rs 时又认得出，新名字没人声明的 src/ 里也报
  const busy = rustRepo(t, '', 1);
  const crowd = (from, lib = '') => busy({ [from]: one + two, 'app/old.svg': '<svg id="1"/>\n' }, { [from]: null, 'app/old.svg': null, 'app/new.svg': 'fill none\n', 'app/src/gen.rs': `${one}${two}// 说明\n`, 'app/src/lib.rs': `mod a;\nmod b;\n${lib}` });
  assert.deepEqual(crowd('app/tests/a.rs', '#[cfg(test)]\nmod gen;\n'), ['deleted-test app/tests/a.rs:0 删除测试文件（含 0 条断言或用例）']); // 原来的规则数不出 Rust 的用例
  for (const from of ['app/tests/a.rs', 'app/src/a/tests.rs']) assert.deepEqual(crowd(from), [`deleted-test ${from}:0 改名成 app/src/gen.rs，没人声明它，里面的测试不再照原样跑`]);
  // 别的语言的测试删掉的行，不拿同目录 Rust 文件里新加的行抵
  const js = body => `test('x', () => {\n${body}  check(n);\n});\n`;
  assert.deepEqual(diff({ 'app/tests/a.test.js': js('  let n = add(2, 2);\n') }, { 'app/tests/a.test.js': js(''), 'app/tests/b.rs': two }), ['test-change app/tests/a.test.js:2 删改原有测试内容 1 行，第一行：let n = add(2, 2);']);
  const [gone, into] = [js('  let n = add(2, 2);\n'), `${one}${two}fn more() {\n    let n = add(2, 2);\n    it(n);\n}\n`]; // 从 tests/ 改名出来的也不行，里面有像 JS 用例的行也一样
  assert.deepEqual(diff({ ...tests, 'app/x.test.js': gone }, { 'app/tests/a.rs': null, 'app/x_tests.rs': into, 'app/x.test.js': js('') }), ['deleted-test app/tests/a.rs:0 改名成 app/x_tests.rs，没人声明它，里面的测试不再照原样跑', 'test-change app/x.test.js:2 删改原有测试内容 1 行，第一行：let n = add(2, 2);']);
  // 反过来，tests/ 里的 Rust 删掉的行照旧占一条新行：同样一行两边都删，新写的只有一条，后算的那边不够抵
  const said = name => `test('${name}', () => {\n  // 说明\n  check(1);\n});\n`;
  assert.deepEqual(diff({ 'app/tests/a.rs': `// 说明\n${one}`, 'app/tests/a.test.js': said('a'), 'app/tests/b.test.js': said('b') }, { 'app/tests/a.rs': one, 'app/tests/a.test.js': null, 'app/tests/b.test.js': said('b') + said('a') }), ['deleted-test app/tests/a.test.js:0 删除测试文件（含 1 条断言或用例）']);
  // 原来就认得的跳过写法：加在原有文件里的新用例自己写的（同时改了别的断言也不漏）、跟着测试从 src/ 挪进 tests/ 的，都照旧报
  const early = rustFn('early', ['return;']);
  const more = `${two}${early.replace(/^ {4}/gm, '')}`;
  assert.deepEqual(diff(tests, { 'app/tests/a.rs': one + more }), ['skip app/tests/a.rs:12 return;']);
  assert.deepEqual(diff(tests, { 'app/tests/a.rs': one.replace('3);', '4);') + more }), ['assertion app/tests/a.rs:3 assert_eq!(add(1, 2), 3);', 'skip app/tests/a.rs:12 return;']);
  assert.deepEqual(diff({ 'app/src/a.rs': ADD + rustMod(early), 'app/src/a/tests/b.rs': one }, { 'app/src/a.rs': ADD + rustMod('    mod b;\n'), 'app/src/a/tests/b.rs': `${one}\n${early.replace(/^ {4}/gm, '')}` }), ['skip app/src/a/tests/b.rs:8 return;']);
});

test('「没有测试保护的大改」不受 Rust 这些新认法影响：以前拦的照拦，以前过的照过（agent-kit#347）', t => {
  const body = n => Array.from({ length: 40 }, (_, i) => `pub fn f${i}() -> i32 { ${i * n} }\n`).join('');
  const r = repo(t);
  // legacy、split 只有写在 src/ 里的测试（以前不算保护，split/tests.rs 里写明引用了 split 也不算）；
  // covered 有 tests/ 目录里的测试；a_tests.rs 以前按产品代码算
  const checks = rustFn('one', ['assert_eq!(f1(), 1);']);
  const files = n => ({
    'app/src/legacy.rs': body(n) + rustMod(checks), 'app/src/split.rs': `${body(n)}\n#[cfg(test)]\nmod tests;\n`,
    'app/src/covered.rs': body(n), 'app/src/a_tests.rs': body(n),
  });
  for (const [f, text] of Object.entries({ ...files(1), 'app/src/split/tests.rs': `use crate::split::f1;\n${flat(checks)}`, 'app/tests/flow.rs': 'use app::covered;\n\n#[test]\nfn one() {\n    assert_eq!(covered::f1(), 1);\n}\n' })) r.write(f, text);
  const base = startBranch(r);
  for (const [f, text] of Object.entries(files(2))) r.write(f, text);
  r.commit('refactor');
  assert.deepEqual(untestedChanges(gitIn(r.root), base, 'HEAD').map(u => `${u.file} ${u.deleted}`), ['app/src/a_tests.rs 39', 'app/src/legacy.rs 39', 'app/src/split.rs 39']);
});
