# agent-kit 协作约定（Codex / Claude 必读）

Claude 和 Codex 跨项目共用的协作底座：全局坑 LESSONS 和项目起步骨架 project-starter。所有面向用户的文字用简体中文。进入顺序：本文件 → [README.md](README.md)（里面有什么、怎么接入、分层、怎么进化）。

## 规则

- 改 LESSONS 和骨架都只出提案，常浩批准才写；每次改动单独提交，提交说明写来源（项目名 + 条目号，或每周整理的提案编号）。
- 骨架 project-starter 已迁到 `~/Documents/ChatGPT/个人/work/my-skills/skills/project-starter/`（自建 skill 统一放 my-skills），改骨架在那个仓库改，改前先在临时目录试铺。钩子（pre-push、commit-msg）和规则检查 check-rules 在本仓库 `git-hooks/` 改：各仓库只留转发和 `scripts/hooks.json`，改这一份、装机后所有转发仓库一起生效（#133）。
- 不往这里写任何人的私人信息、账号或凭据。
- 跨会话的主线清单在 `CURRENT.md`「主线」节，状态一变就改。常浩定过的内容登记在 `docs/DECIDED.md`，要改登记过的先单独问他。
- 改了 `hooks/`、`git-hooks/`、`config/`、`tools/` 或 LESSONS 的「触发」行，跑 `node --test tests/*.test.mjs`，交接里贴原样结果；这些文件装在常浩本机，改坏了会影响所有会话。用法见 [docs/机器执行层.md](docs/机器执行层.md)。

### 规则 → 由谁强制

LESSONS「怎么升级」要求每个项目维护这张表。全局坑 G-xx 的强制方式写在 LESSONS 各条目的「升级」一行，不在这里重复。

| 规则 | 由谁强制 |
|---|---|
| 改 LESSONS 和骨架先出提案、常浩批准才写 | 只靠文字 |
| 骨架 project-starter 在 my-skills 仓库改，改前先在临时目录试铺 | 只靠文字 |
| 钩子和 check-rules 只在本仓库 `git-hooks/` 改，别的仓库只留转发和 `scripts/hooks.json` | 只靠文字 |
| 每次改动单独提交、提交说明写来源 | 只靠文字（本仓库没装 `git-hooks/` 的 commit-msg 钩子） |
| 不写私人信息、账号或凭据 | 只靠文字 |
| 主线清单在 CURRENT「主线」节；改已定内容先问 | 只靠文字 |
| 改 hooks、git-hooks、config、tools 跑全量测试 | CI `.github/workflows/ci.yml`（`node --test tests/*.test.mjs`） |
| LESSONS 条目要有「触发」「升级」两行、层级词合法 | `tests/lessons-remind.test.mjs` |
| 改代码的机器兜底：没有测试保护的代码先补测试再大改；动了原有测试或检查的项由另一家模型审过；PR 改动清单由脚本生成 | 推送前 `git-hooks/check-rules.mjs` 的 untested 规则；合并前 `hooks/guard-git.mjs` 和合并执行器按 PR 真实版本重算核对（`git-hooks/change-guard.mjs`，#210） |
| 现行文件里引用的全局规则章节（第 N 节、「节名」）都存在 | `tests/global-refs.test.mjs`（#280；历史记录、提案、登记表不查，写成「原全局规则……」的放行） |
| 规则文件有篇幅上限，超了要加先减（两份全局规则共用一个、`LESSONS.md`、`AGENTS.md`） | `git-hooks/check-rules.mjs` 的 budget 规则（CI）、`tests/anti-bloat.test.mjs` |
| 规则文件变大时，提交说明写「强制：…」；只靠文字的要写原因和依据（实测证据或常浩哪天批的） | `git-hooks/check-rules.mjs` 的 admission 规则（CI） |

## Agent skills

开发流程用 Matt Pocock skills（`~/.agents/skills/`）：大活走 `to-spec` → `to-tickets` → `implement` / `tdd` → `code-review` → PR；小改（一张 issue、一天内做完）跳过 `to-spec`。Claude 用 `/技能名`，Codex 用 `$技能名`；这几个技能只在点名时加载，不会自动触发。

### Issue tracker

需求、规格与任务用本仓库 GitHub Issues。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个默认分流标签。见 `docs/agents/triage-labels.md`。

### Domain docs

single-context：根目录 `GLOSSARY.md` 与 `docs/adr/`，用到时再建。见 `docs/agents/domain.md`。

改动怎么走、分支怎么起名、交接写在哪、怎么合并：见 [工程流程.md](工程流程.md)。
