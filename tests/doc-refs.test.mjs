import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitIn } from '../git-hooks/change-guard.mjs';
import { danglingRefs } from '../git-hooks/doc-refs.mjs';

// 文档指路检查（git-hooks/doc-refs.mjs，check-rules 的 docrefs 规则，agent-kit#332）：什么算指路、指到哪、断没断。
// 头三个用例的好坏样本从 agent-autoloop、niuma-home、little-steps 各自的 tests/agents-doc.test.mjs 搬来，其余是对活跃项目普查时碰到的真实写法。
// 只拦本分支弄断的、推别的分支也查、off 开关，用例在 tests/check-rules.test.mjs。

function repo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  git('add', '-A'); git('commit', '-q', '-m', 'x');
  return { root, git };
}
const refsIn = root => danglingRefs(gitIn(root)).map(r => `${r.file}:${r.line} ${r.ref}`).sort();
const refs = (t, files) => refsIn(repo(t, files).root);

test('链接和反引号路径：指不到文件、指不到 #小节 的报；带行号、外部地址、别的仓库、占位和通配不报（agent-autoloop 的样本）', t => {
  const files = {
    'AGENTS.md': '# 标题\n\n## 怎么改\n\n细节见 [a](docs/a.md)。\n',
    'docs/b.md': '## 版本与兼容\n\n### `a` 和 B：说明\n',
    'scripts/a.sh': 'echo\n', 'tests/a.mjs': '\n', 'plugins/a.ts': '\n',
    'docs/a.md': '[a](没有.md) [b](../AGENTS.md#怎么改) [c](../AGENTS.md#旧节) [d](b.md#版本与兼容) [e](b.md#a-和-b说明) [f](https://x.y/z.md#q) `scripts/a.sh:12` `scripts/没有.sh` `docs/b.md#版本与兼容` `docs/b.md#旧节` agent-kit `tests/x.mjs` digital-twin `docs/x.md` `plugins/<名字>/{a}.ts` `docs/history/` `~/x/docs/y.md`\n[g](../scripts/a.sh:12) [h](b.md?plain=1#L3) [i](b.md#L3-L5) `tests/a.mjs::用例` `tests/a.mjs:3:7` [j](../scripts/没有.sh:12)\n',
  };
  assert.deepEqual(refs(t, files), ['docs/a.md:1 ](../AGENTS.md#旧节)', 'docs/a.md:1 ](没有.md)', 'docs/a.md:1 `docs/b.md#旧节`', 'docs/a.md:1 `scripts/没有.sh`', 'docs/a.md:2 ](../scripts/没有.sh:12)']);
  assert.deepEqual(danglingRefs(gitIn(repo(t, files).root)).map(r => r.why).sort(), ['AGENTS.md 里没有这一节', 'docs/b.md 里没有这一节', '没有 docs/没有.md', '没有 scripts/没有.sh', '没有 scripts/没有.sh']);
});

test('按标题引用的小节：标题没了就报，只写半个词也算没写对；前面写着别的仓库、别处路径的不报（agent-autoloop 的样本）', t => {
  const named = 'AGENTS.md「怎么改」「旧一」、AGENTS「旧二」、[AGENTS.md](../AGENTS.md)「旧三」、see AGENTS.md「旧四」、AGENTS.md 的「旧五」、docs/OPERATIONS.md「检查范围」「报告与验收」「报告」、[OPERATIONS](OPERATIONS.md)「旧六」、[ops-doc](OPERATIONS.md)「旧七」；agent-kit AGENTS.md「别家」、agent-kit [流程](../AGENTS.md)「别家」、agent-kit `AGENTS.md`「别家」、~/x/AGENTS.md「别处」\n';
  assert.deepEqual(refs(t, {
    'AGENTS.md': '# 标题\n\n## 怎么改\n',
    'docs/OPERATIONS.md': '## 检查范围\n\n## 报告与验收（都照做）\n',
    'docs/a.md': named,
  }), ['../AGENTS.md「旧三」', 'AGENTS.md「旧一」', 'AGENTS.md「旧五」', 'AGENTS.md「旧四」', 'AGENTS「旧二」', 'OPERATIONS.md「旧七」', 'OPERATIONS.md「旧六」', 'docs/OPERATIONS.md「报告」'].map(r => `docs/a.md:1 ${r}`));
});

test('niuma-home、little-steps 的样本：docs/adr/ 用到时再建；反引号括着的文件名照认', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '# 标题\n\n## 分工\n\n### Issue tracker\n\n见 [a](docs/a.md)。\n',
    'server/在.mjs': '\n', 'scripts/a.sh': '\n', 'tests/a.test.mjs': '\n',
    'docs/a.md': '[a](没有.md) [b](../AGENTS.md#分工) [c](https://x.y/z.md) [d](adr/) `scripts/没有.sh` `server/在.mjs:12` `server/在.mjs:12-30` `tests/*.test.mjs` `tests/N.json` `tests/YYYY-MM.json` `tests/NNNN_名称.sql` `docs/adr/` `docs/history/` `server/<名字>.mjs` `design/x.png` agent-kit `docs/别处.md`\nAGENTS.md「分工」、[AGENTS.md](../AGENTS.md)「结构」、`AGENTS.md`「Issue tracker」、`AGENTS.md`「规则」、AGENTS「旧小节」\n',
  }), ['docs/a.md:1 ](没有.md)', 'docs/a.md:1 `scripts/没有.sh`', 'docs/a.md:2 ../AGENTS.md「结构」', 'docs/a.md:2 AGENTS.md「规则」', 'docs/a.md:2 AGENTS「旧小节」']);
});

test('记录、计划和测试样本不查：写的是当时或将来的样子；表格第一格是日期的那一行也是当天的记录', t => {
  const old = '[x](没有.md) `docs/没有.md` AGENTS.md「旧节」\n';
  const files = { 'AGENTS.md': '## 分工\n\n[1](CURRENT.md) [2](docs/DECIDED.md) [3](docs/ROADMAP.md) [4](docs/现行.md)\n', 'docs/现行.md': `${old}| 2026-11-08 | ${old.trim()} |\n`, 'evidence/138/run.json': '{ "t": "AGENTS.md「旧节」" }\n' };
  for (const f of ['CURRENT.md', 'HANDOFF.md', 'CHANGELOG.md', 'LESSONS.md', 'docs/DECIDED.md', 'docs/LESSONS.md', 'docs/LESSONS-archive.md', 'docs/ROADMAP.md', 'docs/history/a.md', 'docs/归档/a.md', 'docs/handoff/T10/a.md', 'docs/agents/handoffs/a.md', 'docs/tasks/T01.md', 'docs/reviews/a.md', 'docs/research/a/b.md', 'docs/design/2026-10-20-改版.md', 'docs/2026-11-06-结构/角色.md', 'docs/深度审核-20261028.md', 'evidence/138/审查.md', '.agents/skills/a/EVOLUTION.md', 'global/来由.md', 'tests/fixtures/a/AGENTS.md']) files[f] = old;
  assert.deepEqual(refs(t, files), ['docs/现行.md:1 AGENTS.md「旧节」', 'docs/现行.md:1 ](没有.md)', 'docs/现行.md:1 `docs/没有.md`']);
});

test('反引号路径只查入口文档和它直接链接到的：别的文档里多半说的是别处的文件', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '[a](docs/直接.md)\n', 'README.md': '`docs/没有一.md`\n', 'CONTRIBUTING.md': '`docs/没有二.md`\n',
    'docs/直接.md': '[b](隔一层.md) `docs/没有三.md`\n', 'docs/隔一层.md': '用户项目里的 `docs/没有四.md`\n', 'docs/没人链接.md': '`docs/没有五.md`\n',
  }), ['CONTRIBUTING.md:1 `docs/没有二.md`', 'README.md:1 `docs/没有一.md`', 'docs/直接.md:1 `docs/没有三.md`']);
});

test('反引号要成对认：前一段代码里有空格时，紧挨着的后一段路径也认得出（#333 审查 P1-01）', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '改完跑 `npm test`、`docs/没有一.md`\n改完跑 `npm test`（`docs/没有二.md`）\n先 `npm run build`，再看`docs/没有三.md`\n照 agent-kit `node tools/x.mjs --a`、`docs/别处.md` 做\n写成 `` `docs/没有四.md` `` 的\n',
    'docs/a.md': '# a\n', 'tools/b.mjs': '\n',
  }), ['AGENTS.md:1 `docs/没有一.md`', 'AGENTS.md:2 `docs/没有二.md`', 'AGENTS.md:3 `docs/没有三.md`', 'AGENTS.md:5 `docs/没有四.md`']);
});

test('说的是别的仓库、别的目录：写着仓库名的，和它并列的下一个也算；「某目录下的」相对那个目录', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': [
      '- PAIOS 仓库的 `docs/施工方案.md`（施工依据）和 `docs/总纲.md`。本仓库的 `docs/没有一.md`',
      '- 照 agent-kit `docs/规范.md`，细节写在 `docs/没有二.md`',
      '- 全局规则（agent-kit `docs/规范.md`）、postpane `docs/channel.md`「审核门」、上游 `docs/a.md`',
      '- 在 `~/Library/Application Support/x/` 下，只有工作台读写：点过什么（`src/marks.json`）、通知（`src/watch.json`）。实现在 `src/没有.mjs`',
      '- 本机数据目录下的 `src/thinking/`',
      '- 项目 `AGENTS.md` 的「AI 接入」、引擎 `AGENTS.md`「怎么改」「审查要点」、骨架 AGENTS「分工」；本项目 AGENTS.md「旧节」',
      '- 没有 AI 功能的，只在 `AGENTS.md` 的「AI 接入」写一句（上一行说过是项目的）；AGENTS.md「怎么改」同理，AGENTS.md「没说过」不算',
      '- 数字分身 `docs/架构.md`、脚本产出的 `docs/结果.md`；`docs/手册/` 下的 `docs/没有三.md`',
      '',
      '都在 `~/Library/Application Support/x/`，只有工作台读写：',
      '',
      '| 文件 | 内容 |',
      '|---|---|',
      '| `src/marks.json` | 点过什么 |',
      '',
      '实现在 `src/没有四.mjs`',
      '',
      '- 2026-12-24 `docs/没有五.md`；ADR-016 `docs/没有六.md`；同一仓库的 `docs/没有七.md`；本引擎仓库 `docs/没有八.md`',
      '- 必须指定数据目录，适用于 `src/没有九.mjs`',
      '',
    ].join('\n'),
    'docs/a.md': '\n', 'src/a.mjs': '\n', 'docs/手册/a.md': '\n',
  }), ['AGENTS.md:1 `docs/没有一.md`', 'AGENTS.md:2 `docs/没有二.md`', 'AGENTS.md:4 `src/没有.mjs`', 'AGENTS.md:6 AGENTS.md「旧节」', 'AGENTS.md:7 AGENTS.md「没说过」', 'AGENTS.md:8 `docs/没有三.md`', 'AGENTS.md:16 `src/没有四.mjs`', 'AGENTS.md:18 `docs/没有五.md`', 'AGENTS.md:18 `docs/没有六.md`', 'AGENTS.md:18 `docs/没有七.md`', 'AGENTS.md:18 `docs/没有八.md`', 'AGENTS.md:19 `src/没有九.mjs`'].sort());
});

test('写明没有的、不一定有的、举例的不是指路：「原」「没有」「删掉了」「从哪一节搬来」「有的话」「如」，不报', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '## 分工\n\n- 对照台账原 `docs/parity/`，已删\n- 两份都是 2026-12-06 从 AGENTS.md「结构」一节逐行搬来的\n- 原 AGENTS.md「规则」挪走了\n- 从 AGENTS.md「运行」里找命令\n- `docs/needs.md` 一并删除；`docs/b.md` 已删；#389 删掉了 `docs/c.md`；要删先看 `docs/删除.md`，不要删除 `docs/别删.md`\n- the ledger was in `docs/ledger/`; it is removed (#389, stays in git history). See `docs/none.md`. Others stay in git history\n- 旧题 `docs/旧题.md` 在 git 历史里。新题见 `docs/新题.md`。别的在 git 历史里\n- 收回 `docs/收回.md` 再提交，git 历史就是记录\n- `docs/d.md` 删掉了；还原 `docs/还原.md`\n- 有的仓库没有 `docs/坑.md`；登记表（`docs/登记.md`，有的话先查它）；挪到子目录（如 `docs/例.md`）；正如 `docs/没有例.md` 所说\n',
    'docs/a.md': '\n',
  }), ['AGENTS.md:6 AGENTS.md「运行」', 'AGENTS.md:7 `docs/删除.md`', 'AGENTS.md:7 `docs/别删.md`', 'AGENTS.md:8 `docs/none.md`', 'AGENTS.md:9 `docs/新题.md`', 'AGENTS.md:10 `docs/收回.md`', 'AGENTS.md:11 `docs/还原.md`', 'AGENTS.md:12 `docs/没有例.md`'].sort());
});

test('小节不只是标题：标题里的一段、加粗开头、列表项的开头词、模板代码块里的标题都算，照抄正文整句的也找得到；半个词不算', t => {
  const spec = ['# 视觉规范 v2.5：位图风（Bitmap UI）', '## 3. 本地工作流（图片）', '## 五、配置', '## 「下一步呢」', '## 首页 · 日报周报 · 日历', '- **带教 · 培养路径（2026-10-26）**：略', '- 审核门（#347）：审几轮', '**合格询盘**：', '1. 只出提案、常浩批准才写。', '- 触发：略', '## 已定内容要改，先单独确认', '- 结果不明时自动重提', '2. **空位**（G7）：空槽的高度跟随内容，不跟随满载时的高度；同一组只写一次', '```md', '### 候选卡核对表', '```', '照「早就搬走了的那一整个小节」办', ''].join('\n');
  const good = ['位图风', '本地工作流', '3. 本地工作流', '配置', '下一步呢', '日报周报', '培养路径', '审核门', '合格询盘', '只出提案', '触发', '已定内容', '空位', '空槽的高度跟随内容，不跟随满载时的高度', '候选卡核对表'];
  assert.deepEqual(refs(t, {
    'docs/规范.md': spec,
    'docs/a.md': `规范.md${good.map(n => `「${n}」`).join('')}\n规范.md「审核」「提案」「工作流」「询盘」「常浩批准才写」「已定」「空槽的高度」「结果不明」「早就搬走了的那一整个小节」\n`,
  }), ['「审核」', '「工作流」', '「常浩批准才写」', '「提案」', '「询盘」', '「已定」', '「空槽的高度」', '「结果不明」', '「早就搬走了的那一整个小节」'].map(n => `docs/a.md:2 规范.md${n}`).sort());
});

test('锚点照 GitHub 的算法：重复标题带序号、百分号编码、写在 HTML 里的 id；代码块和行内代码里的是示例', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '## 怎么改\n\n```md\n见 `docs/示例.md`\n```\n',
    'docs/a.md': ['## 小节', '## 小节', '<a id="b001"></a>', '```md', '## 代码块里的不算', '[x](示例.md)', '```', '`[x](示例.md)`',
      '[1](#小节) [2](#小节-1) [3](#b001) [4](../AGENTS.md#%E6%80%8E%E4%B9%88%E6%94%B9) [`AGENTS.md`](../AGENTS.md)',
      '[5](#小节-2) [6](#代码块里的不算) [7](#b002)', ''].join('\n'),
  }), ['docs/a.md:10 ](#b002)', 'docs/a.md:10 ](#代码块里的不算)', 'docs/a.md:10 ](#小节-2)']);
});

test('链接的写法：尖括号、标题、图片、目录、上级目录照认；占位、仓库外、图片编号不报', t => {
  assert.deepEqual(refs(t, {
    'LICENSE': 'x\n', 'README.md': '[1](LICENSE) [2](NOTICE) [3](docs/没有.md)「一节」\n', 'docs/有 空格.md': '\n', 'docs/图/a.png': 'x', 'docs/图/截图(1).png': 'x', 'docs/旧/x.md': '\n',
    'docs/a.md': '[1](<有 空格.md>) [2](a.md "标题") ![3](图/a.png) [4](图/) [5](../LICENSE) [6](../../别处/a.md) [7](/abs/a.md) [8](mailto:a@b.c)\n[1](<没有 空格.md>) [2](没有.md "标题") ![3](图/没有.png) [4](没有/) [5](../NOTICE)\n[1](链接) [2](…) [3](url) [4](#…) [5](YYYY-MM-DD.md) ![6](img_v3_02ab)\n![1](图/截图(1).png) ![2](图/截图(2).png)\n',
  }), ['README.md:1 ](NOTICE)', 'README.md:1 ](docs/没有.md)', 'docs/a.md:2 ](../NOTICE)', 'docs/a.md:2 ](图/没有.png)', 'docs/a.md:2 ](没有 空格.md)', 'docs/a.md:2 ](没有.md)', 'docs/a.md:2 ](没有/)', 'docs/a.md:4 ](图/截图(2).png)']);
});

test('不进仓库的本机文件（.gitignore 里的）、软链接目录里的文件：库里看不到，不报', t => {
  const { root, git } = repo(t, {
    '.gitignore': 'config.local.js\ndocs/evidence-*/\n',
    'AGENTS.md': '`src/config.local.js` [e](docs/evidence-1/a.png) `src/没有.js` `docs/link/b.js` [l](docs/link/c.js)\n', 'src/a.js': '\n', 'docs/a.md': '\n',
  });
  fs.symlinkSync('../src', path.join(root, 'docs/link'));
  fs.symlinkSync('AGENTS.md', path.join(root, 'CLAUDE.md'));
  fs.writeFileSync(path.join(root, 'docs/a.md'), '照 CLAUDE.md「分工」办，[a](../CLAUDE.md#分工) [b](link/c.md#小节)\n');
  git('add', '-A'); git('commit', '-q', '-m', 'link');
  assert.deepEqual(refsIn(root), ['AGENTS.md:1 `src/没有.js`']);
  fs.rmSync(path.join(root, 'docs/link'));
  assert.deepEqual(refsIn(root), ['AGENTS.md:1 `src/没有.js`'], '软链接看提交里的，工作区里删了也一样');
  git('checkout', '-q', '--', 'docs/link');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '`src/dist/` `src/config.local.js` `src/没有.js`\n');
  fs.writeFileSync(path.join(root, '.gitignore'), 'config.local.js\ndist/\nnode_modules\n');
  git('add', '-A'); git('commit', '-q', '-m', 'dist');
  assert.deepEqual(refsIn(root), ['AGENTS.md:1 `src/没有.js`'], '忽略的目录，本机还没生成');
  fs.symlinkSync(os.tmpdir(), path.join(root, 'src/node_modules'));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '`src/node_modules/a/b.js` `src/config.local.js` `src/没有.js`\n');
  git('add', '-A'); git('commit', '-q', '-m', 'nm');
  assert.deepEqual(refsIn(root), ['AGENTS.md:1 `src/没有.js`'], 'worktree 里 node_modules 常是软链接，一个路径穿过它，别的也要照认');
});

test('技能文档：讲的是用户项目里的文件，不拿本仓库的去对；自己目录里的照查，带目录写、仓库里有的也查。.agents 下是给本仓库用的，照普通文档查', t => {
  const talk = '项目根目录跑，写进 AGENTS「运行」，坑记 docs/LESSONS.md「怎么写」，README 的「怎么用」\n';
  assert.deepEqual(refs(t, {
    'AGENTS.md': '## 分工\n\n见 [自己的](.agents/skills/own/SKILL.md)\n', 'README.md': '# x\n', 'docs/LESSONS.md': '# 坑\n', 'docs/protocol.md': '## 本人：看全局\n', 'docs/API.md': '# 接口\n',
    'skills/a/SKILL.md': `${talk}[r](references/r.md) [n](references/没有.md) 写法见 r.md「引用次数」「没有的」\n请求见 \`docs/protocol.md\` 的「本人」「旧节」，用户的 docs/OPERATIONS.md「验收」，先看 API.md「登录」\n`,
    'skills/a/references/r.md': '## 引用次数（怎么数）\n',
    'skills/a/scripts/x.py': '# 见 SKILL.md「第一步」\n# 见 references/r.md「引用次数」\n',
    'skills/a/skeleton/AGENTS.md': '## 交接\n', 'skills/a/skeleton/tests/h.test.mjs': '// AGENTS.md「交接」「分工」\n',
    '.agents/skills/own/SKILL.md': 'AGENTS.md「分工」「旧节」 `docs/没有.md`\n',
  }), ['.agents/skills/own/SKILL.md:1 AGENTS.md「旧节」', '.agents/skills/own/SKILL.md:1 `docs/没有.md`', 'skills/a/SKILL.md:2 ](references/没有.md)', 'skills/a/SKILL.md:2 r.md「没有的」', 'skills/a/SKILL.md:3 docs/protocol.md「旧节」', 'skills/a/scripts/x.py:1 SKILL.md「第一步」', 'skills/a/skeleton/tests/h.test.mjs:1 AGENTS.md「分工」']);
});

test('代码里也查小节引用：注释、报错文字都算；测试文件只查注释，字符串多半是样本；认不出文档的缩写、占位、CURRENT 不报', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '## 分工\n', 'CURRENT.md': '# 当前\n', 'docs/STYLE-GUIDE.md': '## 颜色\n',
    'src/a.mjs': "// 见 AGENTS.md「旧一」，颜色照 STYLE-GUIDE「颜色」\nthrow new Error('先看 AGENTS.md「旧二」');\n// MCP「agent-hud」、SKU「价格」、CURRENT「主线」、AGENTS.md「某节」「X」「…」「{name}」「G-xx」\n",
    'src/a.css': '/* 规则见 STYLE-GUIDE「培养路径」 */\n', 'scripts/hooks.json': '{ "说明": "照 AGENTS.md「旧三」" }\n', 'scripts/hooks/pre-push': '#!/bin/sh\n# AGENTS.md「旧四」\n',
    'tests/a.test.mjs': "// 防的是 AGENTS.md「旧五」\nassert.deepEqual(f('AGENTS.md「旧六」'), []);\n",
    'src/b.mjs': '// 送审轮数以 AGENTS.md「≤2 轮」为准；AGENTS.md「 」「`」是空的\n',
    'docs/preview.html': '<p>AGENTS.md「旧七」</p>\n',
  }), ['scripts/hooks.json:1 AGENTS.md「旧三」', 'scripts/hooks/pre-push:2 AGENTS.md「旧四」', 'src/a.css:1 STYLE-GUIDE「培养路径」', 'src/a.mjs:1 AGENTS.md「旧一」', 'src/a.mjs:2 AGENTS.md「旧二」', 'tests/a.test.mjs:1 AGENTS.md「旧五」']);
});

test('引用的文档找谁：先按路径从自己目录往上找，只写文件名的在全仓库找；写了路径却没有这份文档，报', t => {
  assert.deepEqual(refs(t, {
    'AGENTS.md': '## 分工\n', 'web/AGENTS.md': '## 页面\n', 'web/src/a.mjs': '// AGENTS.md「页面」「分工」「没有」\n',
    'docs/history/PLAN.md': '# 旧方案\n',
    'docs/深/API.md': '## 接口\n', 'src/a.mjs': '// PLAN.md「第一步」；API.md「接口」「没有」，docs/旧.md「一节」，外面的.md「一节」，规范见docs/深/API.md「接口」「没有二」\n',
  }), ['src/a.mjs:1 API.md「没有」', 'src/a.mjs:1 docs/旧.md「一节」', 'src/a.mjs:1 规范见docs/深/API.md「没有二」', 'web/src/a.mjs:1 AGENTS.md「没有」']);
});

test('查的是提交里的内容，不是工作区；用户的 git grep 设置不影响结果', t => {
  const { root, git } = repo(t, { 'AGENTS.md': '## 分工\n\n[a](没有.md)\n', 'sub/AGENTS.md': '## 页面\n', 'sub/a.mjs': '// AGENTS.md「页面」「没有」\n' });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '[b](也没有.md)\n');
  for (const [k, v] of [['grep.column', 'true'], ['grep.fullName', 'true'], ['color.ui', 'always'], ['grep.patternType', 'fixed']]) git('config', k, v);
  assert.deepEqual(refsIn(root), ['AGENTS.md:3 ](没有.md)', 'sub/a.mjs:1 AGENTS.md「没有」']);
  assert.deepEqual(refsIn(path.join(root, 'sub')), ['a.mjs:1 AGENTS.md「没有」'], '项目在仓库子目录里');
  assert.deepEqual(danglingRefs(gitIn(repo(t, { 'a.txt': 'x\n' }).root)), [], '没有文档的仓库不报错');
});

test('命令行：列出一个仓库里全部断了的，含原来就断的', t => {
  const { root } = repo(t, { 'AGENTS.md': '## 分工\n\n[a](没有.md)\n' });
  const run = (...args) => spawnSync(process.execPath, [path.resolve('git-hooks/doc-refs.mjs'), ...args], { encoding: 'utf8' });
  const one = run(root);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.stdout, 'AGENTS.md:3  ](没有.md)：没有 没有.md\n共 1 处\n');
  assert.equal(run(repo(t, { 'AGENTS.md': '## 分工\n' }).root).stdout, '共 0 处\n');
});

test('很长的一行（压缩过的 JSON、内嵌图片）不会把检查拖死', t => {
  const { root } = repo(t, { 'AGENTS.md': '## 分工\n', 'src/a.json': `{"图":"${'aB3/'.repeat(100_000)}","说明":"见 AGENTS.md「没有」"}\n` });
  const start = Date.now();
  assert.deepEqual(refsIn(root), ['src/a.json:1 AGENTS.md「没有」']);
  assert.ok(Date.now() - start < 5000, `用了 ${Date.now() - start} 毫秒`);
});
