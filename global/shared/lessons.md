各项目踩过的坑里，换个项目也成立的统一放 `/Users/nat/Documents/ChatGPT/个人/work/agent-kit/LESSONS.md`（Claude 和 Codex 共用，只此一份）。

- 排障、发布、改脚本、装 launchd 或定时任务之前，先 `grep -n 关键词` 这份全局坑，再搜项目自己的 `docs/LESSONS.md`。
- 项目里的坑判断为跨项目也成立时，提议提升为全局 G-xx（原条目保留并注明已提升）；这属于改规则文件，按「分工与沟通」先讲清、等回话再写。
- 新项目开工、或项目还没有 AGENTS.md / LESSONS 时，建议用「项目起步」铺骨架：Claude 用 `/project-starter`，Codex 用 `$project-starter`，或直接读 `my-skills/skills/project-starter/SKILL.md`。
- 全局坑 G-03 每次都要守：改了任何脚本都跑项目全量测试，不只做语法检查或单条路径验证；有测试截取脚本执行的，新增外部命令时在测试里补桩和断言。推送前钩子和 CI 只覆盖一部分仓库，仓库外的脚本（如 `~/.hermes` 下的）和没有必需检查的仓库只靠这一句。
- 已经有结构性修复（检查、钩子、脚本）的坑，不再另写一条文字规则，只在 LESSONS 条目的「升级」里写明由什么强制。
