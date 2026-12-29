---
name: pinhaofan
description: 兼容旧名重定向：原 Agent拼好饭（agent-pinhaofan）已在 v2.0.0 更名为 AgentSidecar（agent-sidecar），请加载 `sidecar` Skill 获取完整操作手册。
---

# AgentSidecar 兼容提示（旧名 `pinhaofan`）

自 v2.0.0 起，原 **Agent拼好饭（agent-pinhaofan）** 已更名为 **AgentSidecar（agent-sidecar / 边车台）**，本 Skill 不再维护操作手册，仅作兼容重定向。

- 完整操作手册：按需加载 `sidecar` Skill（`plugin/skills/sidecar/SKILL.md`）。
- 安装 / 升级 / 卸载：见仓库 `INSTALL.md`；架构与安全契约：见 `docs/ARCHITECTURE.md`。
- 兼容说明：MCP Server 名新旧（`agent_sidecar` 与旧的 `agent_pinhaofan` / `pinhaofan`）在过渡期同时兼容；工具名（`pipeline_create` / `agent_spawn` / `pipeline_wait` 等）保持不变。
- 若已有工作流、提示词或自定义配置引用 `pinhaofan`，改为 `sidecar` 或 `AgentSidecar` 即可。
