# Agent Kit 协作底座

当前阶段目标：常态维护（不设阶段目标）；日报只报全局指令漂移、doctor 告警等异常。（2026-11-08 常浩确认，digital-twin#114）

Claude 和 Codex 跨项目共用的协作底座：各项目里换个项目也成立的坑，和起步骨架的入口。只此一份，两边都从这里读；进化就是这个仓库的提交。

## 里面有什么

- [LESSONS.md](LESSONS.md)：全局坑 G-xx。排障、发布、改脚本、装 launchd 或定时任务之前先 `grep`。
- [机器执行层](docs/机器执行层.md)：把最要紧的几条规矩交给机器——不可逆操作「先问 / 直接拒绝」（权限规则 + hook）、LESSONS 按关键词自动提醒、agent-kit 自检 `tools/doctor.mjs`、每周整理输入 `tools/weekly-review.mjs`。launchd / Hermes 体检和会话复盘不在这里，归 my-skills 的 automation-checkup、session-retro。`node tools/install.mjs` 预览、加 `--apply` 装进本机 Claude Code 和 Codex。
- [子 agent 须知](docs/子agent须知.md)：派子 agent、Codex 工人、Hermes 单时简报第一行指向它：简体中文、只做简报里的事、先问清单里的动作一律交回、不自己合并推送、交回报告的格式。
- [交接卡格式](hooks/context-handoff/交接卡格式.md)：换会话时简报怎么写、接手会话怎么开工。2026-12-23 起没有钩子自动附上它，要换会话时自己来读。
- [协同/](协同/routing.md)：多 Agent 协同。[审查契约](协同/审查契约.md) 是接力审核条款（工程审查、与思维评审共用的上限）的唯一语义源头；[routing.md](协同/routing.md) 回答遇到什么事用哪个模式；[agent-profile.md](协同/agent-profile.md) 和 `node tools/probe-agents.mjs` 查谁能当哪个角色、现在能不能用；[runs.jsonl](协同/runs.jsonl) 是协同运行记录。2026-11-27 从 multi-agent 并入（该仓库归档）。
- 「项目起步」project-starter：给新项目铺两层骨架。2026-10-27 起和其他自建 skill 一起放在 [my-skills](https://github.com/Natsukashii1997/my-skills)（本机 `~/Documents/ChatGPT/个人/work/my-skills/skills/project-starter/`），`~/.agents/skills/project-starter` 是指向那里的链接，Claude 用 `/project-starter`，Codex 用 `$project-starter`。

## 分层

- **协作规矩归 agent-kit**：AGENTS 入口与导航表、LESSONS 与三级升级、交接格式、防伪造五条、通用规则检查。
- **机器执行层也归 agent-kit**：跨项目的 hook、权限规则、agent-kit 自检和每周汇总（`hooks/`、`config/`、`tools/`）。改了跑 `node --test tests/*.test.mjs`。
- **开发流程归 Matt Pocock skills**（`~/.agents/skills/`）：issue → `to-spec` / `to-tickets` → `implement` / `tdd` → `code-review` → PR；每个仓库的 `docs/agents/` 写明 issue 看板、分流标签和领域文档放哪。
- **改动怎么走归《工程流程》**（[工程流程.md](工程流程.md)）：issue → 分支 → PR → 合并的走法、分支命名、交接写在 PR 里、Claude 和 Codex 交替。
- `project-starter` 铺骨架时两层一起铺；已有项目只缺开发流程这层的，跑 `setup-matt-pocock-skills`。

## 怎么接入

- 2026-12-12 起两份全局规则不再写指向这里的那一段（agent-kit#272 消融后退出全局）；排障前搜 LESSONS.md，由 `hooks/lessons-remind.mjs` 按关键词提醒。
- 两份全局指令本身也在这里：`global/` 是仓库版，改动走 PR；2026-12-23 起两份各写各的，`global/shared/` 只留两份都引用的电脑版细则和一份旧条文存底；各节为什么这样定见 `global/来由.md`（不装机）；个人上下文段留在本机状态目录 `personal/`，由 `tools/global-instructions.mjs` 拼装安装。详见 [docs/机器执行层.md](docs/机器执行层.md)。

## 怎么进化

- 项目 `docs/LESSONS.md` 的第三级升级：换个项目也成立的坑，提议提升到这里的 LESSONS（写法见它开头）。
- 每次改动都提交，提交说明写来源（项目名 + 条目号或每周整理的提案编号）。只出提案、用户批准才改。

## 检查责任（按需查阅）

全局坑 G-xx 的强制方式写在 LESSONS 各条目的「升级」一行，不在这里重复。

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
| 规则文件有篇幅上限，超了要加先减（两份全局规则各一个、`LESSONS.md`、`AGENTS.md`） | `git-hooks/check-rules.mjs` 的 budget 规则（CI）、`tests/anti-bloat.test.mjs` |
| 规则文件变大时，提交说明写「强制：…」；只靠文字的要写原因和依据（实测证据或常浩哪天批的） | `git-hooks/check-rules.mjs` 的 admission 规则（CI） |

| 平台给出的受审提交与检出的合并测试版本一致 | CI 拉取请求步骤调用 tools/review-scope.mjs。异常时检查失败。路径分组只提示核对，不给审批结论 |
| 全局规则里授权边界和先问清单的原句、收尾状态词、指向的文件都在 | `tests/global-rules.test.mjs`（只查字句和指向，照不照做靠实景对照） |
| 卡片正文、提醒入口、卸载、等待统计 | 见 tests/lesson-contract、bindings、wait-evidence 等测试 |

仓库钩子的正式来源是本仓库的 git-hooks/，业务项目只放转发和 scripts/hooks.json。起步骨架在 my-skills 的 project-starter，先在临时目录试铺。日常小改单张 issue，按需选技能。查看 [工单说明](docs/agents/issue-tracker.md)、[分流标签](docs/agents/triage-labels.md)、[领域词和架构记录](docs/agents/domain.md)。技能仅点名时调用。
