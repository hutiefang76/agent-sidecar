# AgentSidecar（边车台）自动协作规则

## 职责正交（不与 Maestro / Skills 冲突）
- 遵守当前工作流或 Skill 的既定流程与阶段，AgentSidecar 绝不抢占业务流程。
- 仅在进入多文件扫描、批量改码（≥3 文件）、单测编写、初审修复等可委派执行环节时，下沉给廉价子 Agent。
- 不干扰纯问答与方案讨论、浏览器操作、1~2 文件精准小改。

## 目标比例 vs 实时比例
- `ratio-10` 等档位是**目标比例（路由预算策略）**，用于决定各阶段模型路由；面板展示的是**实时比例（统计观测）**。
- 原生 `PreToolUse` 钩子仅按主 AI 直接改文件数做尾部动作门禁（默认第 3 个不同文件弹窗审批、第 5 个硬拦截），零前缀缓存损耗。

## 会话隔离与防死等
- 调用 `pipeline_create` / `agent_spawn` / `pipeline_run_loop` / `workbench_open` 时传入当前 `conversationId`（取自 `<user_information>`）与简短 `conversationTitle`。
- `pipeline_create` 后顺手调用一次 `workbench_open(conversationId)` 自动绑定并刷新当前会话右侧面板。
- `agent_spawn` / `pipeline_run_loop` 后禁止空口结束回合，必须调用 `pipeline_wait`（单次 90~120 秒）直到终态；遇 `waiting_host` 立即亲自执行并 `agent_report_host_result` 回写。
- 工具返回顶部出现 `⚠️ [AgentSidecar 监督提醒]` 时，立刻收敛主 AI 重度读写，把剩余工作下沉给廉价子 Agent。

---

详细操作、工具参数与示例：按需加载 `sidecar` Skill（旧名 `pinhaofan` 为兼容重定向）；架构与安全契约见 `docs/ARCHITECTURE.md`。
