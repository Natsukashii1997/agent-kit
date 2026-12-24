# Agent Kit 协作底座

当前阶段目标：常态维护（不设阶段目标）；日报只报全局指令漂移、doctor 告警等异常。（2026-11-08 常浩确认，digital-twin#114）

Claude 和 Codex 跨项目共用的底座。规则尽量写成程序：能判定的由钩子、检查和测试管，走到那一步当场提示或拦下；剩下的文档只写程序判不了的，每份都有篇幅预算。

| 在哪 | 是什么 |
|---|---|
| `hooks/` | Claude、Codex 执行时的钩子，每个文件开头写着管什么 |
| `git-hooks/` | 各仓库共用的推送前、提交说明检查 |
| `tools/` | 安装、体检、每周汇总、改动清单、派 Codex 等命令，用法在文件开头 |
| `global/` | 两份全局规则的仓库版 |
| [工程流程.md](工程流程.md)、[协同/](协同/审查契约.md) | 合并授权、审查标准、谁来审 |
| [LESSONS.md](LESSONS.md) | 跨项目的坑，由 `hooks/lessons-remind.mjs` 按触发词提醒 |
| [docs/](docs/机器执行层.md) | [装、关、查](docs/机器执行层.md)、[授权分级](docs/授权分级.md)、[已定内容](docs/DECIDED.md)、[子 agent 须知](docs/子agent须知.md)、[领航员](docs/领航员.md) |

分工：会话复盘、体检和「项目起步」等 skill 在 my-skills；issue、开发流程的 skill 在 `~/.agents/skills/`；合并执行器和项目名册在 digital-twin。

改了代码跑 `node --test tests/*.test.mjs` 和 `node git-hooks/check-rules.mjs .`。2026-12-24 以前的方案、调研、复盘和各节来由已移出工作区，用 `git log --diff-filter=D --name-only -- docs global` 找到，再 `git show <提交>^:<路径>` 看原文。
