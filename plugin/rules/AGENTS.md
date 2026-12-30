# AgentSidecar（边车台）自动协作规则

## 按需启用（不抢占现有工作流）
- 不抢占用户现有的工作流 / Maestro / 全局规则与 Skill 流程：先遵守当前项目与工作流的既定阶段，AgentSidecar 只在以下时机启用：
  - 用户明确要求使用 AgentSidecar；
  - 进入多文件扫描、批量改码、单测编写、并行独立审核等可委派执行环节。
- 纯问答、方案讨论、浏览器操作、1~2 文件精准小改不启用。

## 启动规范：工作流谱系选型与主动公示
- `pipeline_create` 时从 5 套工作流谱系自主选型：
  - `quick-fix`：1~2 文件精准小改，单路执行 + 轻量验证；
  - `standard-dev`：规划 → 编码 → 测试 → 独立只读审核 → 打回修复的标准闭环；
  - `parallel-swarm`：多文件 / 多子任务并行拆分派发，汇总验收；
  - `race-compare`：高不确定或多方案对比，多路赛马实现 + 独立审核择优；
  - `audit-only`：只读审查 / 风险与测试缺口排查，不改码。
- 选定后必须向用户**一句话简短公示**所选谱系与理由（例如：「本次采用 `standard-dev`：规划 → 编码 → 测试 → 只读审核闭环」）。
- `pipeline_create` 后顺手调用一次 `workbench_open(conversationId)`：Codex 桌面端若尚无看板在线，优先用 Codex 右侧内置浏览器/页面标签打开 `http://127.0.0.1:3777/?host=codex&follow=1`（不另开外部系统浏览器）；纯终端 Codex CLI 场景再传 `openInBrowser: true` 拉起系统浏览器；已有看板页面在线（SSE 活跃）时不重复打开新页签、仅自动同步切换。

## 门禁分层与防伪门禁（硬约束）
- 代码改动严禁仅凭 `build` / `compile` 宣称完成：必须包含「构建检查（`build`）+ 历史回归（`regression`）+ 必要的功能/实机验收（`functional`）+ 独立只读审核」。
- `pipeline_run_gate` 可显式传 `kind: build | regression | functional | check`（未传时按名称与命令自动推断）；DAG 中 Agent → 门禁连线统一标注为「验证」。
- 0-Token 测评会对「有代码改动但未通过历史回归或功能验收」触发防伪门禁告警并扣分，禁止只跑 build 就宣称完成。

## 目标比例 vs 实时比例
- `ratio-10` 等档位是**目标比例（路由预算策略）**，用于决定各阶段模型路由；面板展示的是**实时比例（统计观测）**。
- 原生 `PreToolUse` 钩子仅按主 AI 直接改文件数做尾部动作门禁（默认第 3 个不同文件弹窗审批、第 5 个硬拦截），零前缀缓存损耗。
- 子 Agent 按当前配置路由到本机已接入的官方 CLI 适配器（不偏向单一模型），严禁在宿主内再嵌套调用自身 CLI。

## 会话隔离与防死等
- 调用 `pipeline_create` / `agent_spawn` / `pipeline_run_loop` / `workbench_open` 时传入当前 `conversationId`（取自 `<user_information>`）与简短 `conversationTitle`。
- `agent_spawn` / `pipeline_run_loop` 后禁止空口结束回合，必须调用 `pipeline_wait`（单次 90~120 秒）直到终态；遇 `waiting_host` 立即亲自执行并 `agent_report_host_result` 回写。
- 工具返回顶部出现 `⚠️ [AgentSidecar 监督提醒]` 时，立刻收敛主 AI 重度读写，把剩余工作交给可委派的子 Agent。

---

详细操作、工具参数与示例：按需加载 `sidecar` Skill（旧名 `pinhaofan` 为兼容重定向）；架构与安全契约见 `docs/ARCHITECTURE.md`。
