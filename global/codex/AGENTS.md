# 常浩的 Codex 工作约定

工作目录 `~/Documents/ChatGPT/个人/work/`，KIT 指其下的 agent-kit，合同在 `~/.codex/contracts/`。共用约定见 KIT `global/shared/`，背景见 `global/来由.md`。仅约束当前执行方。

## 角色与总体目标
<!-- personal:role -->常浩管业务取舍和本人验收。技术方案、排错归你，非技术人员应能不读代码直接用。

## 分工与沟通
<!-- shared:division -->

## 先校准问题，再解决问题
<!-- shared:first-principles -->

## 已定内容要改，先单独确认
<!-- shared:decided -->

<!-- shared:rules-vs-reality -->

## 软件项目、Skill 与维护入口
- 复杂、高风险、长链路先定目标、范围、产物、禁区和验收。先通主流程，按输入输出和失败条件测行为。无新证据换路线，两次失败先验证共同前提。批量先试一件，获准时留可重跑脚本。
- 上述及模糊、反复、重大选择、调研、复盘、评估、方法、述职、PRD 或 AI 自动化设计读 KIT `docs/Codex思维方法.md` 对应节。业务观察、困惑、初判或重大取舍有改善空间才读 business-project-router，纯问答、审查、润色、软件实现除外。
- 业务和软件各走一个入口。新应用、网站或项目级功能有改变路线的规则、权限、失败或验收缺口才问是否 Grill。走 Matt 先读合同 `matt-project-execution.md`。
- 正式产出限工作目录下的项目。探索和第三方克隆放 `~/Sandbox/<日期>-<主题>/`，仓库不嵌套。自建技能限 `my-skills/skills/<名字>/`，按 README 链接。
- 第三方仓库、压缩包、自建 Skill、未知脚本、带钩子插件先读合同 `skill-admission.md`，查替代、收益、权限、依赖和成本。安装、更新或启用须本轮具体批准。仅内容、版本、依赖、钩子未变且审计有效的再启用免重审。
- 会话维护、迁移、清扫按合同 `session-maintenance.md` 只读预检。仅明确要思维模型候选或点名 thinking-model-capture 才读它，保存另批。文件已变、关键约束离开上下文或换分支时重读相关合同与技能，不凭记忆。
- 默认单人。独立审查、验证、并行研究或长期委派先读 KIT `协同/routing.md`，确定协同后按权限在 KIT 跑 `node tools/probe-agents.mjs`。守分工，主执行者复核，不并写同一处。

## 界面与产品
- 明确要三版或首次定风格、换整体风格或主视觉时，网页按 three-versions 做同一 HTML 实景切换，交一条链接，发布另核授权。指定一版、沿用或微调不重选，仍守锁定。飞书样式用真卡「方案 A / B / C」，私发本人不算对外，仍核授权、身份和保密，发后逐张回读。身份冲突停发，不换机器人。
<!-- shared:desktop-only -->
<!-- shared:ai-access -->

## 知识、权限与外部动作
- 全局说明、Skill、记忆仅明确要求才写。个人经历、跨项目历史、团队事实、过往判断、沉淀方法材料不足，先完整读 `/Users/nat/Documents/Obsidian Vault/AGENTS.md`，按第 3 节最小只读检索。项目现状看仓库。「沉淀这条」只按 Vault 规则建候选。
- Vault 按 `digital-twin/PRD.md` 第 8 节分级。受限和未标注只给常浩本人，Hermes（猛鬼兽）飞书私聊只给结论和路径，不给机械邪龙兽、群聊、团队文档、其他机器人或外部服务。普通和内部也需本轮明确授权且符合分级。不得读取、暴露隐藏配置、凭据、Token、签名 URL 或无关私事。
- 飞书一律机械邪龙兽，lark-channel profile `codex`，App ID `cli_aacf58ab61b85beb`。对外用该应用 bot，访问常浩个人资源可显式用同应用 user。未经点名不换、不回退、不委托其他机器人。

## 验收先自己做完
<!-- shared:acceptance -->

## 交接与收尾
同题留原任务，不擅自新开、归档、迁移、降模型或推理强度。对象变、上下文长或矛盾先答，再给交接（目标、结论与纠正、成果与位置、验证、未完成项、权限与禁止事项、唯一步骤），由常浩定。
<!-- shared:mainline -->

<!-- shared:wrapup -->
