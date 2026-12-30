---
name: sidecar
description: 使用 AgentSidecar（agent-sidecar）MCP 工作台按 1%-80% 比例混编多模型子 Agent、按宿主会话严格隔离地打开右侧实时监控面板、非阻塞发消息、以及混合调度宿主内部模型与外部 CLI（DeepSeek/Codex/Grok）。
---

# AgentSidecar 操作手册

触发边界与会话隔离遵循已加载的 `AgentSidecar` 规则。本手册按需加载，只提供调用范式与操作细节；架构与安全契约见 `docs/ARCHITECTURE.md`，安装与回滚见 `INSTALL.md`。

## 1. 标准启动流程（省 Token、自动弹出右侧面板）

1. **工作流谱系选型与主动公示（`pipeline_create` 前一次性完成）**：
   - 按任务规模从 5 套工作流谱系中**自主选型**，并在创建流水线时**主动向用户一句话简短公示**所选谱系与理由：

     | 谱系 ID | 适用场景 | 默认形态 |
     | --- | --- | --- |
     | `quick-fix` | 1~2 文件精准小改、单点缺陷修复 | 单路执行 + 轻量验证 |
     | `standard-dev` | 常规多文件开发 / 缺陷闭环 | 规划 → 编码 → 测试 → 独立只读审核 → 打回修复 |
     | `parallel-swarm` | 多文件、多子任务可并行拆分 | 拆分并行派发 → 汇总验收 |
     | `race-compare` | 高不确定、多方案对比择优 | 多路赛马实现 → 独立审核对比择优 |
     | `audit-only` | 只读审查、风险与测试缺口排查 | 只读审核，不改码 |

   - 公示示例：「本次采用 `standard-dev`：涉及 3 个文件，走规划 → 编码 → 测试 → 只读审核闭环。」
   - 启用边界：不抢占用户现有的工作流 / Maestro / 全局规则；仅在用户明确要求使用 AgentSidecar，或进入多文件扫描、批量改码、并行独立审核等可委派任务时启用；纯问答、方案讨论、1~2 文件精准小改不启用。
2. **创建流水线并打开监控台**：
   `pipeline_create({ title, cwd, profileId, hostKind: "antigravity", conversationId, conversationTitle })`（Codex 宿主传 `hostKind: "codex"`），随后顺手调用一次 `workbench_open({ pipelineId, conversationId, conversationTitle })`。
   - 可选档位 `profileId`：`ratio-1`（1% 极致托管）、`ratio-10`（10% 极致省流，默认）、`ratio-20`（20% 省流稳健）、`ratio-30`（30% 核心把关）、`ratio-60`（60% 强模型主力）、`ratio-80`（80% 高难攻坚）、`mix-cheap-exec-strong-review`（便宜执行 + 贵审核混搭）。
   - 运行中可调用 `pipeline_set_profile({ pipelineId, profileId })` 热切换，返回新档位目标占比与 `plan / implement / repair / test / review` 角色映射。
   - **Codex 优先内置右侧浏览器 + SSE 防重**：所有宿主在 `pipeline_create` 后都顺手调用一次 `workbench_open(conversationId)`；Codex 桌面端在 0 个看板页面在线（SSE 在线数为 0）时不再自动拉起外部系统浏览器，而是返回清晰指引——**优先用 Codex 右侧内置浏览器/页面标签打开 `http://127.0.0.1:3777/?host=codex&follow=1`**（不要只停留在对话内嵌小窗，也无需另开外部系统浏览器）；已有看板页面在线时只自动同步切换当前会话，**不重复打开新页签**。若当前为纯终端 Codex CLI 无内置浏览器，可显式传 `openInBrowser: true` 拉起系统默认浏览器。其他无内置侧边栏宿主也可直接打开返回的 Web 链接。
3. **派发子 Agent**：
   `agent_spawn({ pipelineId, phase, prompt, roleId?, reasoningEffort?, maxSteps?, skills?, mcpHints?, consecutiveFailures?, conversationId, conversationTitle })`。
   - `phase` 可为 `plan | implement | repair | test | review`；**不传 `roleId` 时按当前档位自动选角**，连续失败达到档位阈值时自动升级路由。
   - `reasoningEffort`：`low | medium | high | xhigh`；`skills` 注入 Skill 名称或 `SKILL.md` 路径；`mcpHints` 注入优先使用的 MCP 能力提示。
4. **过程协同与观测**：
   - 补充纠偏：`agent_send_message({ agentId, content, mode: "steer" | "followup" | "interrupt_and_resume" })`；`steer` / `followup` 排队等当前轮结束自动续跑，`interrupt_and_resume` 立刻软中止并按 `sessionId` 续跑。
   - 0-Token 门禁：`pipeline_run_gate({ pipelineId, name, command, kind? })`；`kind` 可取 `build | regression | functional | check`（不传按名称与命令自动推断）。
   - **门禁分层与防伪门禁（硬约束）**：代码改动严禁仅凭 `build` / `compile` 宣称完成，必须包含「构建检查（`build`）+ 历史回归（`regression`）+ 必要的功能/实机验收（`functional`）+ 独立只读审核」。DAG 中 Agent → 门禁连线标注为「验证」；0-Token 测评对有代码改动却缺回归/功能验收的流水线会告警并扣分。
   - 0-Token 自治闭环：`pipeline_run_loop({ pipelineId?, title?, cwd?, profileId?, prompt, gateName, gateCommand, maxRepairRounds?, skills?, reasoningEffort?, conversationId, conversationTitle })`；`maxRepairRounds` 默认 2、上限 5；立即返回，后台自动执行实现 → 门禁 → repair → 收口。
   - 查进度只用 `pipeline_digest({ pipelineId?, agentId? })`（高压缩比，`< 500 Token` 设计目标）；**禁止把海量原始日志灌入主上下文**。
   - 浏览 / 回流外部会话：`sessions_list({ source?, limit? })`（`source` 可为 `sidecar / codex / reasonix / antigravity`，旧值 `pinhaofan` 兼容）与 `session_import_digest({ source, sessionId })`。
5. **标准闭环收尾（防死等）**：
   - 每次 `agent_spawn` 或 `pipeline_run_loop` 后，禁止空口说“等待收尾”就结束回合，必须调用 `pipeline_wait({ pipelineId, agentIds?, waitFor?: "all" | "any", timeoutSeconds? })` 等待终态。
   - `timeoutSeconds`：服务端上限 240 秒、默认 90 秒；但 Antigravity 单次 MCP RPC 超时为 180 秒（3 分钟），**强烈建议单次传 90~120 秒**（不要超过 150 秒，避免 RPC 先行超时）。超长任务超时后继续 `pipeline_wait`（或使用 `schedule`），直到收尾或明确需要人工介入。
   - 返回文本包含 `completed / failed / paused / waiting_host / running` 分类 ID 与最新压缩 `digest`；若存在 `waiting_host` 任务（且本地无运行中任务时会立即返回），主 AI 必须**立刻亲自执行**宿主模型任务并调用 `agent_report_host_result` 回写，不要干等。

示例：

```text
pipeline_wait({ pipelineId, waitFor: "all", timeoutSeconds: 90 })
```

## 2. 混合使用宿主内部多模型（`host-delegated`）

当角色配置使用 `host-delegated` 时（如 `worker-host-pro` → `Gemini Neon (High)`、`worker-host-carbon` → `Gemini Carbon (Medium)`、`worker-host-flash` → `Gemini Hydrogen (Medium)`、`manager-host` → `inherit`）：
1. 调用 `agent_spawn`（带 `conversationId` 与 `conversationTitle`）后，该子 Agent 进入 `waiting_host` 并出现在同一泳道；
2. 主 Agent 调用宿主官方子 Agent 接口（如 `invoke_subagent`，传入角色对应真实模型名，如 `Model: "Gemini Neon (High)"`）执行；
3. 子 Agent 返回后调用 `agent_report_host_result({ agentId, status: "completed", summary, steps, inputTokens?, outputTokens?, sessionId? })` 回写结果与消耗。

## 3. 跨会话监控、链路追踪与 0-Token 测评

四项能力均为 0 主 AI Token 的观测 / 轻量开关，右侧面板「链路测评」Tab 同步只读展示：

- `monitor_sessions({ activeOnly?, includeEval?, limit? })`：返回按宿主会话分组的紧凑 Markdown 总览表（活跃 / 卡顿子 Agent、强模型占比、Token、测评分数与告警）；关闭时返回“跨会话监控已关闭（可通过 telemetry_configure 开启）”。
- `trace_eval_report({ pipelineId? })`：返回链路 Span 瀑布摘要与 0-Token 测评报告（总分、6 项检查含防伪门禁「真门禁覆盖」、告警与优化建议）；开关关闭时明确提示并说明如何开启。
- `telemetry_configure({ traceEnabled?, evalEnabled?, crossSessionMonitorEnabled?, supervisorEnabled? })`：随时开关四项能力，未传字段保持原值；返回四项开关状态。
- **主 AI 监督提醒（`supervisorEnabled`，默认开启）**：系统按 MCP 交互记账与宿主 `transcript.jsonl` 增量估算主 AI 真实消耗；一旦强模型占比超标或疑似绕过 AgentSidecar 干重活，`agent_spawn` / `pipeline_digest` / `pipeline_wait` / `pipeline_run_loop` / `pipeline_close` 等模型面工具返回文本最顶部会拼上 `⚠️ [AgentSidecar 监督提醒]`，右侧面板顶栏下方同步展示监督告警横幅。主 AI 必须立刻收敛自身重度操作，把剩余工作下沉给廉价子 Agent；真人可用 `telemetry_configure({ supervisorEnabled: false })` 关闭。

## 4. 子 Agent 全部收尾时通知主 AI

右侧面板追踪活跃流水线 `running` 子 Agent 数量，从 `> 0` 变为 `0` 时展示柔和绿色提示横幅「本批子 Agent 已全部收尾」：
- `通知主AI汇总`：点击复用压缩摘要发回主对话，唤醒主 AI 汇总（0 主 AI Token）；
- `收尾自动通知`：默认不勾选，勾选后下次全部收尾自动唤醒主 AI。

## 5. 生命周期收口与维护

- `pipeline_close({ pipelineId, status?, reason? })`：优雅停止仍在运行 / 排队的子 Agent，自动生成并原子落盘 `summary.md`（路径回写到 `pipeline.summaryPath`），状态更新为 `completed`（默认）或 `archived`；返回已停止子 Agent 数、`summary.md` 路径与压缩总结正文，主 AI 可直接据此向用户收口汇报。
- `pipeline_resume({ pipelineId, agentIds?, prompt? })`：一键恢复处于 `paused` 的本地子 Agent，复用已落盘 `sessionId` 无损续跑（服务重启回收或优雅退出后的残留状态）；返回已恢复与跳过的子 Agent 清单。右侧面板检测到已暂停子 Agent 时展示「一键全部续跑」按钮，真人点击同样 0 主 AI Token。
- `pipeline_cleanup({ keepLatest?, olderThanDays?, dryRun?, pruneEventsOnly? })`：安全预览并清理历史运行数据；默认 `dryRun: true` 仅返回待清理清单与预计释放体积（KB / MB），不删除磁盘文件；显式传 `dryRun: false` 才真正删除。`keepLatest` 缺省保留最新 20 条已完结流水线；`active` 或仍含 `running` / `waiting_host` 子 Agent 的流水线始终被严格跳过并计入跳过活跃数。**`pruneEventsOnly: true` 同时裁剪 `events.jsonl` 与 `traces.jsonl`，并完整保留 `summary.md` 及其他交接文件。**

## 6. 本机 CLI 探测与零代码接入

- `adapters_status()`：探测已注册适配器与常见未注册本机 CLI（`claude / pi / opencode / gemini`），返回紧凑 Markdown 能力矩阵（适配器 ID、名称、是否已注册、本机可用性、真实路径、支持能力）。
- `adapter_register_cli({ id, displayName, command, argsTemplate, resumeArgsTemplate?, parser, env?, staggerMs? })`：零代码声明式接入本机任意 CLI。`argsTemplate` 支持 `{cwd}` / `{model}` / `{prompt}` / `{sessionId}` / `{effort}` / `{maxSteps}` 占位符（空占位符自动跳过）；`parser` 取 `reasonix-stream | codex-json | dsh-line | plain-text`。校验后持久化写入 `config.customClis` 并立刻热注册，无需重启即可在角色 `modelConfig.adapter` 中引用该 `id`。
- 命令行侧体检：`agent-sidecar doctor` 会探测 `codex / claude / gemini / dsh / reasonix / opencode / pi`，对未安装的 CLI 打印官方安装命令。

## 7. 脱敏 Bug 汇报（`bug_report_draft`）

```text
bug_report_draft({ pipelineId, title: "右侧面板打开后子 Agent 卡在 running", notes: "复现步骤：...；期望：...", repoUrl: "https://github.com/<org>/<repo>" })
```

- 自动汇总当前版本、适配器探测矩阵、目标流水线压缩摘要、最近 `error` 事件与 0-Token 测评告警，生成可直接粘贴的 Markdown 草稿；传入 `repoUrl`（仅允许 `http:` / `https:`）时附带预填标题与正文的 GitHub Issue 链接（**不会自动提交**）。
- 输出全量自动脱敏（API Key / Token、URL 凭据、本地用户名路径、非环回 IP，保留 `127.0.0.1`）；完整脱敏覆盖范围与红线见 `docs/ARCHITECTURE.md` 第 5.3 节。
- 如真人需排查，可提示访问本地看板接口：`GET /api/diagnostics/bug-report?pipelineId=...&title=...`。

## 8. 本地热升级检查（`plugin_update_check`）

```text
// 1) 只读检查差异（默认 dryRun，不写任何文件）
plugin_update_check({ sourceRepoDir: "<本机 AgentSidecar 仓库绝对路径>" })

// 2) 确认后执行带运行态保护的本地升级
plugin_update_check({ sourceRepoDir: "<本机 AgentSidecar 仓库绝对路径>", applyLocal: true })

// 3) 确需忽略运行态保护时才传 force
plugin_update_check({ sourceRepoDir: "<本机 AgentSidecar 仓库绝对路径>", applyLocal: true, force: true })
```

- `applyLocal` 缺省不传（`false`）时仅只读检查差异；传 `true` 才真正更新已安装插件文件；`sourceRepoDir` 缺省时按显式路径 > `PINHAOFAN_SOURCE_REPO_DIR` > 模块相对目录 > 当前工作目录自动探测含 `plugin/plugin.json` 的仓库。
- **运行态保护**：存在运行中的本地子 Agent 时默认安全阻断，待收尾后再升级；仅确认可中断时传 `force: true`。
- 返回文本逐项告知分级生效方式（UI 刷新即生效 / 刷新 MCP / 新开对话 / 重启 Antigravity）；完整分级表、原子锁、回滚与安全限制见 `docs/ARCHITECTURE.md` 第 5.4 节，安装与回滚见 `INSTALL.md`。
