# AgentSidecar（边车台）：架构设计、模块契约与安全规范

> 版本：v2.4.0  
> 本文档是 AgentSidecar（`agent-sidecar`，历史名 `agent-pinhaofan`）唯一权威的架构设计、模块契约与安全规范参考文档，沉淀 Phase 1 ~ Phase 9 与 v2.0.0 ~ v2.4.0 的全部现行设计。接口与行为均以 `src/` 源码为准；本文件与 `README.md`、`INSTALL.md`、`plugin/` 下规则或 Skill 如有出入，以本文件与源码为准。

## 目录

1. [总体架构](#1-总体架构)
2. [5 大开闭原则（OCP）扩展点](#2-5-大开闭原则ocp扩展点)
3. [完整权威接口契约](#3-完整权威接口契约)
4. [生命周期与通信闭环](#4-生命周期与通信闭环)
5. [安全与脱敏红线](#5-安全与脱敏红线)
6. [单一事实来源与文档导航](#6-单一事实来源与文档导航)

---

## 1. 总体架构

AgentSidecar（边车台）是宿主无关的 0-Token 多 Agent 编排工作台：多宿主层通过 MCP stdio 或本地 HTTP + SSE 接入统一的 0-Token 编排内核，由内核完成状态机、比例路由、提示词管线、链路追踪、0-Token 测评与监督提醒，再通过统一 CLI 底座、`HostDelegatedAdapter` 与 `OpenAICompatAdapter` 调度外部 CLI 与宿主内部模型。

```mermaid
flowchart LR
  subgraph HOST["多宿主层"]
    AG["Antigravity<br/>右侧 aux_pane<br/>ui://pinhaofan/workbench.html"]
    CDX["Codex CLI / Claude Code<br/>MCP stdio"]
    WEB["Localhost Web<br/>127.0.0.1 + SSE"]
  end

  subgraph CORE["0-Token 编排内核"]
    ORCH["OrchestratorService<br/>状态机 + 生命周期 + 事件总线"]
    ROUTE["routing.ts<br/>resolveRoleForPhase / computeRatioBreakdown"]
    PROMPT["PromptPipeline<br/>5 个 PromptMiddleware"]
    TRACE["PipelineTracer<br/>traces.jsonl"]
    EVAL["PipelineEvaluator + 跨会话监控<br/>6 条 EvalRule（含防伪门禁）"]
    SUP["supervisor.ts<br/>主 AI 消耗估算 + 双向监督"]
    STORE["JsonlRunStore<br/>config.json + runs/{pipelineId}/..."]
    SESS["SessionHub<br/>4 个 SessionSource"]
  end

  subgraph ADAPTER["适配器与统一 CLI 底座"]
    CLI["统一 CLI 底座<br/>BaseCliRunner = runCliProcess<br/>.cmd 安全解包 unwrapWindowsCmd<br/>UsageNormalizer = usage-normalizer<br/>CliProbe = probeAdapters + resolveExecutableOnPath<br/>CustomCliAdapter（CustomCliSpec）"]
    HOSTA["HostDelegatedAdapter<br/>waiting_host"]
    OA["OpenAICompatAdapter<br/>grok-3 等"]
  end

  AG -->|"MCP stdio / MCP App"| ORCH
  CDX -->|"MCP stdio"| ORCH
  WEB -->|"HTTP + SSE"| ORCH
  ORCH --> ROUTE
  ORCH --> PROMPT
  ORCH --> TRACE
  ORCH --> EVAL
  ORCH --> SUP
  ORCH --> STORE
  ORCH --> SESS
  ORCH --> CLI
  ORCH --> HOSTA
  ORCH --> OA
  CLI --> RA["ReasonixAdapter"]
  CLI --> CA["CodexAdapter"]
  CLI --> DA["DshAdapter"]
```

### 1.1 分层职责

| 层 | 组成 | 职责 | 主要源码 |
| --- | --- | --- | --- |
| 多宿主层 | Antigravity 右侧 `aux_pane`（认领卡片 / 仿 Swarm 流程图 / 内部老大直聊）、左侧全屏「AgentSidecar 总控」、Codex CLI / Claude Code、Localhost Web 看板 | 通过 MCP 工具或 HTTP + SSE 接入同一编排器与同一份前端 HTML | `src/hosts/mcp-server.ts`、`src/hosts/http-server.ts`、`ui/` |
| 0-Token 编排内核 | `OrchestratorService`、状态机、路由、`PromptPipeline`、`PipelineTracer`、`PipelineEvaluator`、监督器、`SessionHub`、`JsonlRunStore` | 流水线/子 Agent 生命周期、比例路由、提示词编译、事件广播、压缩简报、测评、监督提醒、持久化 | `src/core/orchestrator.ts`、`src/core/routing.ts`、`src/core/prompt-pipeline.ts`、`src/core/tracer.ts`、`src/core/evaluator.ts`、`src/core/supervisor.ts`、`src/core/store.ts`、`src/core/sessions.ts` |
| 适配器与统一 CLI 底座 | 统一 CLI 进程底座 `runCliProcess`（概念名 `BaseCliRunner`）、`.cmd` 安全解包 `unwrapWindowsCmd`、用法归一 `usage-normalizer`（概念名 `UsageNormalizer`）、CLI 探测 `probe`（概念名 `CliProbe`）、`CustomCliAdapter`、`HostDelegatedAdapter`、`OpenAICompatAdapter` | 统一错峰启动、逐行流式解析、可取消退避重试、可中止与进程树清理、无原生指标时按字节兜底估算；接入宿主内部模型与 OpenAI 兼容 API；声明式零代码 CLI 接入 | `src/adapters/cli-runner.ts`、`src/adapters/cmd-unwrap.ts`、`src/adapters/usage-normalizer.ts`、`src/adapters/probe.ts`、`src/adapters/custom-cli.ts`、`src/adapters/registry.ts`、`src/adapters/host-delegated.ts`、`src/adapters/openai-compat.ts`、`src/adapters/reasonix.ts`、`src/adapters/codex.ts`、`src/adapters/dsh.ts` |
| 启动入口 | `src/bin/server.ts` | 解析 `--data-dir` / `--http-only` / `--port`（或 `PINHAOFAN_HTTP_PORT`），启动 HTTP 镜像与 MCP stdio Server，注册 `SIGINT` / `SIGTERM` 优雅关停 | `src/bin/server.ts`、`dist/server.mjs` |

### 1.2 关键启动与数据路径

- 数据目录：`--data-dir` / `--data_dir` 参数 > `AGENT_SIDECAR_DATA_DIR`（兼容 `PINHAOFAN_DATA_DIR`）> `~/.agent-sidecar`（兼容旧 `~/.agent-pinhaofan`）。
- HTTP 镜像优先监听 `127.0.0.1`：未显式传 `--port` 且未设 `AGENT_SIDECAR_HTTP_PORT` / `PINHAOFAN_HTTP_PORT` 时默认 `DEFAULT_WEB_PORT = 3777`（固定端口单例 Web 工作台，带 `{ reuseExisting: true }`）；显式 `--port=0` 仍绑定随机端口供隔离测试使用。监听返回 `EADDRINUSE` 且 `preferredPort > 0` 时，以 1500ms 超时探测 `GET /api/health`：若为同 `dataDir`（Windows 忽略大小写）的 AgentSidecar 单例则直接复用 `http://127.0.0.1:<port>`（`token: ''`、`reused: true`、`close()` 为空操作），否则优雅降级绑定随机端口，绝不阻塞 MCP 启动。启动成功后调用 `orchestrator.setHttpUrl(url)`，并把地址写入快照的 `httpUrl` 字段。
- `GET /api/health` 位于 Host 头防 DNS Rebinding 校验之后、`/api/*` Token 校验之前，仅返回 `{ ok: true, app: 'agent-sidecar', version, dataDir }`（兼容识别旧值 `agent-pinhaofan`），绝不暴露 Token 或其他敏感信息；非法 `Host` 仍返回 403。
- `npm run web`（`node scripts/install.mjs web [--port 3777] [--data-dir <dir>]`）先探测 `/api/health`，同 `dataDir` 已在运行时直接打印固定地址并退出 0；否则以已安装 `bin/server.mjs`（回退 `dist/server.mjs`）启动 `--http-only --port=<port> --data-dir=<共享数据目录>`。
- MCP Server 名称 `agent_sidecar`（历史名 `agent-pinhaofan` 兼容），版本来自 `orchestrator.version`（当前 `2.0.0`）；同时注册 MCP App 资源与 stdio 工具。`workbench_open` 与 `control_center_open` 返回文本始终附带可点击 Web 工作台地址。
- 主 AI 模型面文字统一收口：`finalizeModelFacingText` 在返回前记录本次 MCP 交互的近似字符消耗，并将监督器给出的 `modelReminder` 拼到返回文本最顶部。

### 1.3 v1.0.0 动态 DAG、精准失败诊断与自动续跑闭环

| 模块 | 源码 | 职责 |
| --- | --- | --- |
| 动态 DAG 构建引擎 | `src/core/dag.ts`（`buildPipelineDag`） | 按真实运行内容生成 `PipelineGraph`：`external_host / internal_boss / agent / gate / report_boss / report_host / completed` 节点与 `DagEdge` 语义有向边，绝不写死空阶段框；`WorkbenchSnapshot.dag` 随快照下发 |
| 失败诊断纯函数 | `src/core/failure-diagnosis.ts`（`diagnoseAgentFailure` / `formatFailureDiagnosis` / `resolveRetryPolicy`） | 分类 `step_limit / lock_conflict / auth_missing / timeout / rate_limit / cli_args / unknown`，输出 `FailureDiagnosis`（title / detail / exitCode / recoverable / suggestedAction），严格过滤模型长篇阶段总结，绝不把正常汇报当报错 |
| 节点级自动容错 | `src/core/orchestrator.ts` | 子 Agent 遇步数上限或瞬时异常自动派生独立续跑/重试节点（`attempt / maxAttempts / rootAgentId / origin`）；耗尽后写 `pipeline.pendingHostReport` 并生成汇报节点，绝不擅自切强模型 |
| 手动节点操作 | MCP `ui_retry_agent`（app-only）、HTTP `POST /api/agent/retry`、`ui/transport.ts` `retryAgent` | `resume`（携带旧节点外部会话 `--resume` 新建续跑节点）/ `retry`（原 prompt 重跑）/ `report_host`（返回结构化诊断并标记汇报） |
| 前端 DAG 自动布局 | `ui/dag-layout.ts`（`computeDagLayout`） | 纯函数最长前驱路径拓扑分层（Kahn 拓扑序，环/回边安全兜底），`external_host` 第 0 层、`internal_boss` 第 1 层，同层并行节点居中不重叠；输出三次贝塞尔边 `path`、箭头 `markerEnd` 与微错开标签锚点 |
| 动态流程图与诊断交互 | `ui/SwarmFlowView.tsx`、`ui/App.tsx`、`ui/GlobalConsole.tsx` | 渲染 7 类 DAG 节点与 5 类语义边（派发 / 自动续跑·重试 / 打回修复 / 汇报主 AI / 完成收口）；右侧详情顶部展示结构化失败诊断卡与独立折叠的阶段性汇报；总控「拼法与角色」可配置 `RetryPolicyConfig`（`maxAutoRetries` 0~5、`autoResumeOnStepLimit`） |

### 1.4 v2.0.0 品牌更名、统一 CLI 与兼容策略

- **品牌更名**：`Agent拼好饭（agent-pinhaofan）` 更名为 **AgentSidecar（边车台，`agent-sidecar`）**，版本号 `2.0.0`，MIT 许可证。`plugin/plugin.json` 的 `name` 为 `agent-sidecar`、`displayName` 为 `AgentSidecar`；插件安装目录默认 `~/.gemini/config/plugins/agent-sidecar/`。
- **统一跨平台 CLI**：`package.json` 的 `bin` 指向 `bin/agent-sidecar.mjs`，提供 `install`（`--auto` / `--codex` / `--codex-apply` / `--codex-rules-apply` / `--claude` / `--dsh`）、`doctor`、`open`（`--codex`）、`serve`、`uninstall` 与 `--help` / `--version`。`scripts/install.mjs` 同时作为共享安装核心库导出 TOML 写入、备份原子写、插件复制与健康探测等 helper；`node scripts/install.mjs` 与 `--check` 保持 100% 兼容；旧参数经 `bin/agent-sidecar.mjs` 自动转发。
- **宿主探测与安全写入**：自动探测 Windows / macOS / Linux 以及 Antigravity、Codex（优先 `CODEX_HOME`，其次 `~/.codex`）、Claude Code（`~/.claude.json` 的 `mcpServers.agent_sidecar`）、DeepSeek Harness（`dsh`）/ Reasonix；所有写入均先同目录备份 `*.bak-<时间戳>-<随机串>` 再以临时文件 + `rename` 原子替换，浏览器打开禁用 `shell: true`。
- **双向兼容标识**：MCP Server 名新版为 `agent_sidecar`（Codex 段 `[mcp_servers.agent_sidecar]`、Claude `mcpServers.agent_sidecar`），安装器同时识别旧版 `agent_pinhaofan` 段并在 `--codex-apply` / `--codex-update` 时备份后原子迁移；`AGENTS.md` 围栏标记继续沿用 `<!-- agent-pinhaofan:start -->` / `<!-- agent-pinhaofan:end -->` 以避免用户规则出现重复块；`/api/health` 的 `app` 字段与 `scripts/install.mjs` 的健康探测同时接受 `agent-sidecar` 与旧值 `agent-pinhaofan`。
- **Skill 更名**：新增 `plugin/skills/sidecar/SKILL.md`（完整操作手册）；`plugin/skills/pinhaofan/SKILL.md` 精简为兼容重定向提示，避免旧习惯失效。
- **开源面向**：重写 `README.md` / `INSTALL.md`，新增 MIT `LICENSE`，`.gitignore` 忽略 `.workflow/`、`.tmp/`、`node_modules/`、`*.log`；文档与脚本不含任何个人路径、个人用户名、私人项目名、内网地址或真实 Token。

### 1.5 v2.3.0 + v2.4.0 模块化目录与完整文件清单

v2.3.0 起将总控与编排核心按职责拆分为高内聚子模块，v2.4.0 完成全部模块化拆分与 CLI 原地热升级，对外导出与既有交互保持 100% 兼容：

| 目录 / 文件 | 职责与完整组成 |
| --- | --- |
| `src/core/orchestrator/`（8 个子模块） | `retry-policy.ts`（失败诊断与自动续跑 / 重试策略、失败升级路由）、`digest-builder.ts`（子 Agent / 流水线高压缩比交接简报）、`host-focus.ts`（宿主会话焦点绑定、活跃节点聚焦与灰化判定）、`boss-coordinator.ts`（双模式内部老大直聊、方案派发与终审回流）、`gate-runner.ts`（0-Token 门禁执行与四层门禁分层）、`autonomous-loop.ts`（0-Token 自治闭环：执行 → 门禁 → 打回自修 → 收口）、`global-overview.ts`（总控概览、24h 低频适配器探测与生命周期扫描）、`agent-executor.ts`（子 Agent 派发、流式事件、信箱与进程句柄管理）；`src/core/orchestrator.ts` 保留编排器壳层与既有导出契约 |
| `ui/components/`（5 个组件） | `DiagnosisCard.tsx`（结构化失败诊断卡与阶段汇报折叠）、`WorkflowPlanStrip.tsx`（工作流谱系与启动公示条）、`TextViewerModal.tsx`（只读文本 / 摘要查看弹窗）、`ExternalHostPane.tsx`（外部宿主会话与直聊侧栏）、`GateDetailPane.tsx`（四层门禁明细与防伪门禁提示） |
| `ui/console/`（4 个模块） | `SessionsMasterDetailTab.tsx`（全部会话主从两栏 / Harness 筛选 / 三级排序 / 按会话定向清理）、`LocalAdaptersTab.tsx`（本机 Agent 矩阵 / 一键接入 / 安装命令复制 / Codex 同屏跟随地址）、`WorkflowPresetsPanel.tsx`（5 套内置流程谱系 / 拖拽编排 / 最多 5 套个人配置 / 一键恢复默认）、`shared.ts`（格式化、配置归一化与复制兜底） |
| `ui/styles/`（5 个样式模块） | `tokens-base.css`（设计令牌与基础排版）、`layout-topbar.css`（顶栏与主布局骨架）、`dag-canvas.css`（动态 DAG 画布、节点与语义边）、`detail-panes.css`（右侧节点详情 / 诊断 / 门禁 / 直聊面板）、`console-analytics.css`（总控页签与跨端数据分析） |
| `ui/GlobalConsole.tsx` | 总控壳层与页签路由：保留总控跨 Tab 状态、「拼法与角色 / 治理与维护」页签、CLI 徽标 7 天静默契约，并继续导出 `hasNewerUiVersion`、`isServerVersionNewer`、`resolveCliInstallHint`、`CODEX_FOLLOW_URL` 等兼容接口 |

### 1.6 v2.4.0 `agent-sidecar update` 一键原地热升级与安全白名单

`bin/agent-sidecar.mjs update` 提供零依赖、跨平台的命令行原地热升级（3 秒级），与源码仓热升级（§5.4 `plugin_update_check`）互补：

- **参数**：`update`（执行升级）、`--check`（只读查询远程 Latest Release 并与本地版本比对，不改任何文件）、`--force`（忽略「存在运行中子 Agent」保护强制升级）、`--no-rules`（刷新宿主安装时不覆盖用户已有 `AGENTS.md` 规则）、`--repo <owner/repo>`（默认 `hutiefang76/agent-sidecar`，严格校验 `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` 且拒绝 `.` / `..` 段防注入）、`--help`。
- **远程查询**：Node 内置 `fetch` 请求 `https://api.github.com/repos/<repo>/releases/latest`（`User-Agent: agent-sidecar-cli`，15 秒超时），解析 `tag_name`（去除 `v` 前缀）与 `assets` 中 `agent-sidecar-prebuilt.tar.gz` 的下载地址（缺失时兜底 `https://github.com/<repo>/releases/latest/download/agent-sidecar-prebuilt.tar.gz`）。
- **严格域名白名单**：所有请求与下载 URL 必须为 `https:` 且 hostname 精确命中 `github.com`、`api.github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`codeload.github.com`；含 userinfo 凭据或非白名单域名一律拒绝（重定向后的最终 `resp.url` 同样校验）。
- **版本比较**：语义化比较 `local >= remote` 且未传 `--force` 时提示「当前已是最新版本 vX.Y.Z，无需升级」并退出 0。
- **升级流程**：
  1. 探测本地 `3777` 看板 `/api/health` 运行态，并只读扫描数据目录 `runs/*/agents/*.json` 统计 `status === 'running'` 的本地子 Agent；非 `--force` 时若数量 `> 0` 则安全阻断并提示；
  2. 下载 `agent-sidecar-prebuilt.tar.gz` 到 `os.tmpdir()` 下临时目录，调用系统 `tar -xzf <tgz> -C <staging>`（`shell: false`，严禁 `shell: true`）解压，并校验 `dist/server.mjs`、`dist/index.html`、`bin/agent-sidecar.mjs`、`package.json` 完整存在；
  3. 仅按白名单覆盖安装目录条目：`dist/`、`bin/`、`scripts/`、`plugin/`、`package.json`、`README.md`、`INSTALL.md`、`docs/ARCHITECTURE.md`、`LICENSE`（逐文件同目录临时文件 + `rename` 原子替换），绝不触碰用户数据目录、宿主配置与 `src/`、`ui/`；如在开发源码仓内执行（含 `tsconfig.json`、`src/`、`ui/`），仅安全同步运行产物 `dist/` 并给出清晰提示（源码与文档请 `git pull`）；
  4. 自动刷新已安装的 Antigravity 插件（`installPluginFiles` 复用 `dist/` 与 `plugin/`）；如已配置 Codex（`config.toml` 存在 `[mcp_servers.agent_sidecar]`）则平滑刷新 MCP 配置，并按 `--no-rules` 决定是否跳过 `AGENTS.md` 围栏规则写入；最后打印升级摘要与生效提示（界面重开面板、MCP 刷新、规则新开对话、插件清单重启 Antigravity）。

---

## 2. 5 大开闭原则（OCP）扩展点

核心扩展边界均定义为稳定接口；新增能力只需实现接口并注册，不修改编排器核心循环。

### 2.1 `WorkerAdapter`（含 `CustomCliSpec` 零代码接入）

**接口契约**（`src/adapters/registry.ts`）：

- `WorkerAdapter`：`id`、`displayName`、`executionMode: 'local' | 'host-delegated'`、`capabilities`（`streaming` / `resume` / `review` / `metrics` / `thinking`）、`run(request, callbacks): WorkerRunHandle`。
- `WorkerRunRequest`：`pipelineId`、`agentId`、`cwd`、`prompt`、`permissionMode`、`modelConfig`、`resumeSessionId?`。
- `WorkerRunCallbacks`：`onEvent(event)`、`onSessionId(sessionId)`、`onMetrics(partial)`。
- `WorkerRunResult`：`exitCode`、`sessionId?`、`summary?`、`error?`、`metrics?`、`waitingHost?`。
- `WorkerRunHandle`：`{ promise: Promise<WorkerRunResult>; abort(): void }`。
- `AdapterRegistry`：`register(adapter)`、`get(id)`、`list()`。

**内置与可插拔适配器**：

| 适配器 ID | 实现 | 执行模式 | 能力（streaming / resume / review / metrics / thinking） | 说明 |
| --- | --- | --- | --- | --- |
| `reasonix` | `ReasonixAdapter` | `local` | ✓ / ✓ / ✗ / ✓ / ✓ | 通过本机 Reasonix CLI 调用 DeepSeek；支持 `--resume` 无损续跑、同 cwd 350ms 错峰、会话锁冲突自动重试 |
| `codex` | `CodexAdapter` | `local` | ✓ / ✓ / ✓ / ✓ / ✓ | OpenAI Codex CLI，`--json` 事件流、续跑与审核 |
| `dsh` | `DshAdapter` | `local` | ✓ / ✗ / ✗ / ✓ / ✓ | DeepSeek Harness (dsh) 流式输出 |
| `host-delegated` | `HostDelegatedAdapter` | `host-delegated` | ✓ / ✓ / ✓ / ✓ / ✓ | 宿主内部多模型托管：`run()` 立即返回 `waitingHost: true`，子 Agent 置为 `waiting_host`，由主 Agent 通过 `agent_report_host_result` 回写结果与消耗 |
| `openai-compat` | `OpenAICompatAdapter` | `local` | ✓ / ✗ / ✓ / ✓ / ✓ | 零依赖原生 `fetch` 调用 OpenAI 兼容 `/chat/completions`（流式）；默认基址 `https://api.x.ai/v1`，密钥/基址环境变量可由 `modelConfig.extra.baseUrlEnv` / `apiKeyEnv` 覆盖 |
| 自定义 | `CustomCliAdapter` | `local` | ✓ / 条件 / ✗ / ✓ / 条件 | 由 `CustomCliSpec` 声明式生成，无需写代码 |

**`CustomCliSpec` 零代码接入**（`src/adapters/custom-cli.ts`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 适配器唯一 ID，角色 `modelConfig.adapter` 引用此 ID |
| `displayName` | `string` | 展示名称；空时回退为 `id` |
| `command` | `string` | 可执行文件路径或 PATH 中的命令名（纯文件系统解析，不调用 shell） |
| `argsTemplate` | `string[]` | 参数模板，支持占位符 `{cwd}` / `{model}` / `{prompt}` / `{sessionId}` / `{effort}` / `{maxSteps}` |
| `resumeArgsTemplate` | `string[]?` | 续跑参数模板；配置后自动获得 `resume` 能力 |
| `parser` | `'reasonix-stream' \| 'codex-json' \| 'dsh-line' \| 'plain-text'` | CLI 输出解析器类型 |
| `env` | `Record<string, string>?` | 追加注入的环境变量 |
| `staggerMs` | `number?` | 同目录启动错峰间隔（毫秒），大于 0 时启用 `CwdStartStagger` |

- 占位符渲染：纯占位符项（如 `{effort}`）为空时整项跳过，并移除其紧邻的独立选项名（如 `--effort`）；混合项（如 `--effort={effort}`）中任一已知占位符为空时整项跳过，避免空参数污染。
- 能力推导：`streaming: true`、`metrics: true`、`review: false`；`resume` 取决于是否配置 `resumeArgsTemplate`；`thinking` 仅在 `parser` 为 `reasonix-stream` / `codex-json` / `dsh-line` 时为真。
- 持久化与热注册：`adapter_register_cli` 校验 `id` / `command` / `argsTemplate` 非空及 `parser` 合法后，写入 `config.customClis` 并立刻注册到内存适配器表，无需重启；服务启动时 `registerConfiguredCustomClis` 自动加载已持久化项。
- 统一 CLI 底座 `runCliProcess` 负责：按 cwd 错峰、spawn 子进程、stdout 逐行回调、stderr 尾缓冲（超过 8000 字符时裁剪为最后 6000 字符）、可取消退避重试、abort 终止（Windows 超时 1500ms 后 `taskkill /T /F` 清理进程树）；进程退出且未收到原生 Token 指标时，按 3.5 字节/Token 估算兜底并标记 `estimated: true`。

### 2.2 `PromptMiddleware`

**接口契约**（`src/core/prompt-pipeline.ts`）：

- `PromptMiddleware`：`name: string`；`apply(ctx: PromptCompileContext): Promise<void> | void`。
- `PromptCompileContext`：`cwd`、`role`、`userPrompt`、`skills`、`mcpHints`、`sections`、`resolvedSkills`、`resolvedMcpHints`。
- `PromptPipeline`：`use(middleware, insertBefore?)` 支持动态追加或在指定中间件前插入；`compile(input)` 顺序执行全部中间件，最终返回 `compiledPrompt`（各段以 `\n\n---\n\n` 连接）、`resolvedSkills`、`resolvedMcpHints`。

**默认中间件顺序与职责**：

| 顺序 | `name` | 实现类 | 职责 |
| --- | --- | --- | --- |
| 1 | `role-contract` | `RoleContractMiddleware` | 注入角色定义、工作目录、权限模式描述与角色要求；按权限注入最小权限纪律 |
| 2 | `skill-injector` | `SkillInjectorMiddleware` | 合并角色 `defaultSkills` 与调用方 `skills` 去重，解析并注入 `SKILL.md`（每份默认截断 4000 字符，记录到 `resolvedSkills`） |
| 3 | `mcp-hints` | `McpHintMiddleware` | 合并角色 `defaultMcpHints` 与调用方 `mcpHints` 去重，注入可优先使用的 MCP 能力 |
| 4 | `prompt-optimizer` | `PromptOptimizerMiddleware` | 默认 `deterministic`（0-Token 执行护栏）；可注入 `mode: 'llm'` + `refiner` 改写任务说明；命中生产/线上/备份关键词时追加生产环境安全护栏 |
| 5 | `output-discipline` | `OutputDisciplineMiddleware` | 保留原始 `# 任务指令` 并追加 `# 汇报要求`（改动及路径 / 验证结果或阻塞项 / 需拍板事项） |

- 角色最小权限纪律：`accept-edits` 注入“仅使用文件读写/检索工具修改工作区代码，严禁主动执行 shell / npm / tsc / mvn / git 等命令；编译与测试由外层 0-Token 门禁统一执行”；`read-only` 注入“严格只读分析，禁止修改文件或执行任何写入型 shell 命令”。
- 确定性优化器：未检测到已有护栏时追加 `# 执行护栏`（非只读：最小化变更、不得跳过测试或吞错、保留向后兼容接口；只读：只读审查）；`llm` 模式改写失败时自动降级为确定性护栏，并在护栏中告知调用方，绝不静默吞错。
- 生产安全护栏：命中 `生产机 | 生产环境 | 生产服务器 | 线上机器 | 线上环境 | prod | production | 备份` 时追加 `# 生产环境安全护栏`：只读探测优先、写操作先汇报人工确认、结论必须附带实际命令或文件证据。
- Skill 解析候选路径：绝对路径（文件或目录下 `SKILL.md`）、`<cwd>/<ref>`、`<cwd>/.agents/skills/<ref>/SKILL.md`、`~/.agents/skills/<ref>/SKILL.md`、`~/.gemini/antigravity/builtin/skills/<ref>/SKILL.md`、`~/.gemini/config/skills/<ref>/SKILL.md`。

### 2.3 `EvalRule`

**接口契约**（`src/core/evaluator.ts`）：

- `EvalRule`：`id: string`、`label: string`、`evaluate(ctx: EvalContext): EvalCheckItem`。
- `EvalContext`：`pipeline`、`agents`、`profile?`、`ratio?`、`spans`、`nowMs?`（缺省 `Date.now()`；便于测试注入）。
- `PipelineEvaluator`：`register(rule)`、`listRules()`、`evaluate(ctx)`；单条规则执行异常会被捕获并记为 `score: 0, maxScore: 20, severity: 'warn'`，不拖垮整份报告。
- 计分：`overallScore = round(总得分 / 总满分 × 100)`；`grade` 阈值 `>= 85 A`、`>= 70 B`、`>= 55 C`、其余 `D`；告警为所有 `severity !== 'ok'` 的检查项，优化建议去重汇总。

**6 条内置 0-Token 测评规则（每条满分 20，总满分 120，`overallScore` 归一化为 0-100 百分制）**：

| 规则 ID | 标签 | 判定与扣分 |
| --- | --- | --- |
| `ratio-adherence` | 省流达成度（Ratio Adherence） | 实测强模型占比超出目标 2% 以内满分；否则按 `round((超差 - 0.02) / 0.18 × 20)` 扣分（封顶 20），得分 `<= 10` 为 `fail`，其余 `warn` |
| `gate-pass-rate` | 门禁通过率 | 未执行任何门禁记 16/20（`warn`）；否则 `round(通过率 × 20)`，全通过 `ok`，`>= 0.5` 为 `warn`，否则 `fail` |
| `agent-reliability` | 子 Agent 可靠性 | 无子 Agent 满分；失败或中止计为不可靠，按 `round((总数 - 不可靠数) / 总数 × 20)` 计分；全成功 `ok`，成功率 `>= 0.5` 为 `warn`，否则 `fail` |
| `latency-hotspot` | 耗时与卡顿检查 | `running` 且超过 10 分钟无更新（`STALL_THRESHOLD_MS = 10 × 60_000`）判卡顿：每个扣 6、最多扣 12，`fail`；无卡顿时若最慢 Span 超过 5 分钟扣 4（`warn`）；否则满分 |
| `token-efficiency` | Token 效率 | 存在“失败且单子 Agent 输入+输出 Token 超过 2,000,000”（`LARGE_AGENT_TOKEN_THRESHOLD`）时，每个扣 8、最多扣 20，`fail`；否则满分 |
| `gate_verification_depth`（v2.2.0 防伪门禁） | 真门禁覆盖 | 无实质代码改动（`hasSubstantiveCodeChange` 为假，如只读/审计流水线）满分；有代码改动且已通过 `regression` 或 `functional` 门禁满分；有代码改动但 0 门禁扣 15（`warn`，`存在代码改动但尚未执行任何验证门禁（请补充历史回归或功能验收）`）；仅通过 `build` / `check` 等构建与基础检查扣 15（`warn`，`仅通过构建/基础检查，尚未执行历史回归或功能验收（禁止仅凭 build 宣称完成）`） |

- 跨会话监控 `buildCrossSessionMonitor`：按 `hostConversationId ?? '(未绑定会话)'` 分组，汇总活跃/等待宿主/失败/卡顿子 Agent 数、强弱模型实测占比、总 Token，可选附带 `evalScore` 与告警；按 `updatedAt` 倒序返回，支持 `activeOnly` 与 `limit`。

### 2.4 `SessionSource`

**接口契约**（`src/core/sessions.ts`）：

- `SessionSource`：`sourceId: string`、`listRecentSessions(limit?): Promise<ExternalSessionSummary[]>`、`loadSessionDigest(sessionId): Promise<string | undefined>`。
- `SessionHub`：`register(source)`、`listAll(limit)`（跨源聚合按 `updatedAt` 倒序截断，单源异常隔离不影响其他源）、`getDigest(sourceId, sessionId)`。

**4 个内置会话源**：

| `sourceId` | 实现 | 数据来源 | 摘要 |
| --- | --- | --- | --- |
| `sidecar`（兼容旧值 `pinhaofan`） | `PinhaofanSessionSource`（类名保留兼容） | 当前 `RunStore` 内全部子 Agent 记录 | `synthesizeAgentDigest`（高压缩交接简报） |
| `antigravity` | `AntigravitySessionSource` | `<brainRoot>/<conversationId>/.system_generated/logs/transcript.jsonl`，默认 `~/.gemini/antigravity/brain`；最多扫描 200 个会话目录，10 秒 TTL 缓存 | 只读解析 transcript，生成 `<= 600` 字摘要 |
| `codex` | `CodexSessionSource` | `sessionsRoot` 构造入参 > `CODEX_HOME/sessions` > `~/.codex/sessions` 下 `**/*.jsonl`；10 秒 TTL 缓存 | 只读解析 Codex 会话，生成 `<= 600` 字摘要 |
| `reasonix` | `ReasonixSessionSource` | `~/.reasonix/sessions` 与 `~/AppData/Roaming/reasonix/sessions` 下 `.json` / `.jsonl`；10 秒 TTL 缓存 | 只读解析 Reasonix 会话，生成 `<= 600` 字摘要 |

- 扩展新会话源只需实现 `SessionSource` 并 `sessionHub.register(source)`；MCP 工具 `sessions_list` / `session_import_digest`、HTTP `/api/sessions*` 与 UI 工具自动可见。

### 2.5 `RunStore`

**接口契约**（`src/core/store.ts`）：

```ts
interface RunStore {
  readonly dataDir: string;
  loadConfig(): WorkbenchConfig;
  saveConfig(config: WorkbenchConfig): void;
  listPipelines(): PipelineRecord[];
  getPipeline(pipelineId: string): PipelineRecord | undefined;
  savePipeline(pipeline: PipelineRecord): void;
  listAgents(pipelineId?: string): AgentRunRecord[];
  getAgent(agentId: string): AgentRunRecord | undefined;
  saveAgent(agent: AgentRunRecord): void;
  appendEvent(event: Omit<AgentEvent, 'seq'>): AgentEvent;
  listEvents(pipelineId: string, sinceSeq?: number, limit?: number): AgentEvent[];
  appendInbox(message: InboxMessage): void;
  updateInbox(pipelineId: string, message: InboxMessage): void;
  listInbox(pipelineId: string, agentId?: string): InboxMessage[];
  appendTraceSpan(span: TraceSpan): void;
  listTraceSpans(pipelineId: string, limit?: number): TraceSpan[];
  writePipelineSummary(pipelineId: string, markdown: string): string;
  readPipelineSummary(pipelineId: string): string | undefined;
  loadBossState(pipelineId: string): BossSessionState | undefined;
  saveBossState(pipelineId: string, state: BossSessionState): void;
  readBossMemory(pipelineId: string): string | undefined;
  writeBossMemory(pipelineId: string, markdown: string): string;
  deletePipelineDir(pipelineId: string): number;
  prunePipelineLogs(pipelineId: string): number;
}
```

**纯文件 JSONL 布局**（`JsonlRunStore`，零数据库依赖、断电不丢、多进程可读）：

```text
~/.agent-sidecar/                    # 或 PINHAOFAN_DATA_DIR / --data-dir
├── config.json                        # WorkbenchConfig: roles / profiles / telemetry / customClis
└── runs/
    └── <pipelineId>/
        ├── pipeline.json              # PipelineRecord
        ├── agents/
        │   └── <agentId>.json         # AgentRunRecord
        ├── events.jsonl               # AgentEvent，seq 自增
        ├── inbox.jsonl                # InboxMessage
        ├── traces.jsonl               # TraceSpan（同 spanId 追加 running -> finished）
        ├── boss-state.json            # 内部老大会话状态（BossSessionState）
        ├── boss-memory.md             # 内部老大自动沉淀的需求与进展记忆（主 AI 随时可读）
        └── summary.md                 # pipeline_close / 自治闭环收口交接总结
```

- 原子写：`config.json`、`pipeline.json`、`agents/*.json`、`inbox.jsonl` 更新、`boss-state.json`、`boss-memory.md`、`summary.md` 均使用同目录临时文件 + `renameSync` 原子替换。
- 追加写：`events.jsonl`、`inbox.jsonl` 追加、`traces.jsonl` 使用 `appendFileSync`；读取 JSONL 时跳过损坏半行，保证容错。
- `events.jsonl` 的 `seq` 按流水线内存缓存 + 从已落盘最后一行续接，保证重启后序号连续。
- `listTraceSpans` 对相同 `spanId` 的多条记录按出现顺序取最新一条，再按 `startedAt` 升序返回。
- `loadConfig` 对旧版 `config.json` 补齐缺失的 `telemetry` 默认值，且绝不覆盖已保存的 `false`。
- 清理语义：`prunePipelineLogs` 同时删除 `events.jsonl` 与 `traces.jsonl` 并保留 `summary.md` 等交接文件；`deletePipelineDir` 删除整个 `runs/<pipelineId>/`。替换为 SQLite / 远端同步等实现时，核心编排器无需改动。

---

## 3. 完整权威接口契约

### 3.1 MCP Server 与 MCP App 资源

- Server 名称：`agent-sidecar`（历史 `agent-pinhaofan` 兼容）；版本：`orchestrator.version`（当前 `2.0.0`）；`capabilities: { resources: {}, tools: {} }`。
- 资源 URI：`ui://pinhaofan/workbench.html`（常量 `APP_URI`，兼容保留）；资源名 `pinhaofan-workbench`（兼容保留）；标题「AgentSidecar 工作台」；MIME `text/html;profile=mcp-app`；`_meta: { ui: { prefersBorder: false } }`；内容为构建后的单文件 HTML（`loadUiHtml()`）。
- **仅 `workbench_open` 声明 `PANE_UI_META`（右侧 `aux_pane`）、仅 `control_center_open` 声明 `GLOBAL_UI_META`（左侧 `global` 全屏「AgentSidecar 总控」）**，二者复用同一 `ui.resourceUri = ui://pinhaofan/workbench.html`；`PANE_UI_META` 的 `com.google.antigravity/ui.entrypoints = [{ type: 'aux_pane', title: 'AgentSidecar', hideFloatingComposer: true }]`。其余模型可见工具均不声明 `ui.resourceUri`、`aux_pane` 或 `global` 入口。
- 19 个 app-only UI 工具统一声明 `_meta: { ui: { visibility: ['app'] } }`：对主 AI 完全不可见，仅供右侧面板 / AgentSidecar 总控 / 内部老大直聊的真人操作，消耗 0 主 AI Token。

### 3.2 23 个模型可见 MCP 工具

| # | 工具 | 入参（`?` 表示可选） | 行为与返回 |
| --- | --- | --- | --- |
| 1 | `workbench_open` | `pipelineId?`、`conversationId?`、`conversationTitle?`（全部可选，便于侧边栏 / 菜单传 `{}`） | 打开 / 刷新右侧 `aux_pane` 面板；返回当前流水线压缩简报或就绪提示（含 Web 镜像地址），`structuredContent` 为 `WorkbenchSnapshot`；**唯一声明 `aux_pane` 与 `ui.resourceUri`** |
| 2 | `pipeline_create` | `title`、`cwd`、`profileId?`（默认 `ratio-10`，无效 ID 回退 `ratio-10`）、`hostKind?`（默认 `antigravity`）、`conversationId?`、`conversationTitle?` | 创建流水线并绑定宿主会话（记录 transcript 基线），`structuredContent` 返回 `WorkbenchSnapshot` |
| 3 | `agent_spawn` | `pipelineId?`、`title?`、`cwd?`、`phase?`（`plan \| implement \| repair \| test \| review`，默认 `implement`）、`roleId?`、`prompt`、`reasoningEffort?`（`low \| medium \| high \| xhigh`）、`maxSteps?`、`skills?`、`mcpHints?`、`consecutiveFailures?`、`conversationId?`、`conversationTitle?` | 按档位 / 显式角色路由并异步派发子 Agent（不阻塞）；自动附带失败升级路由；`host-delegated` 返回提示主 AI 调官方子 Agent 并回写；返回 `structuredContent: WorkbenchSnapshot` |
| 4 | `agent_send_message` | `agentId`、`content`、`mode?`（`steer \| followup \| interrupt_and_resume`，默认 `steer`） | 以 `manager` 身份非阻塞投递异步指令；返回消息 ID、模式与当前状态 |
| 5 | `agent_report_host_result` | `agentId`、`status`（`running \| completed \| failed`）、`sessionId?`、`summary?`、`error?`、`inputTokens?`、`outputTokens?`、`steps?` | 回写 `host-delegated` 子 Agent 的状态、结论与消耗；更新事件流与追踪 Span |
| 6 | `pipeline_run_gate` | `pipelineId`、`name`、`command` | 在流水线工作目录执行 0-Token 确定性门禁；返回通过/失败、退出码、耗时与失败尾日志（最多 1500 字符） |
| 7 | `pipeline_digest` | `pipelineId?`、`agentId?` | 返回高压缩比简报（`agentId` 优先，否则指定/最近流水线，设计目标 `< 500 Token`）；经 `finalizeModelFacingText` 收口 |
| 8 | `pipeline_wait` | `pipelineId`、`agentIds?`、`waitFor?`（`all \| any`，默认 `all`）、`timeoutSeconds?`（默认 90；服务端 clamp 至 `1~240`） | 事件驱动等待终态，返回 `completed / failed / paused（含 aborted）/ waiting_host / running` 分类 ID 与最新压缩 `digest`；存在 `waiting_host` 且本地无在途任务时立即返回并提醒主 AI 亲自执行。**服务端上限 240s，但 Antigravity 单次 MCP RPC 约 180s（3 分钟）超时：调用侧单次建议传 `90~120s`，上限 `150s`** |
| 9 | `pipeline_set_profile` | `pipelineId`、`profileId` | 热切换 AgentSidecar 省流档位，返回新档位名称、目标强模型占比与 `plan / implement / repair / test / review` 默认角色映射；后续派发立即生效 |
| 10 | `sessions_list` | `source?`（`sidecar \| codex \| reasonix \| antigravity`，兼容旧值 `pinhaofan`）、`limit?`（默认 25，最大 100） | 列出本机可导入外部会话，返回紧凑 Markdown 列表 |
| 11 | `session_import_digest` | `source`、`sessionId` | 读取指定外部会话的高压缩比摘要（`<= 600` 字，设计目标） |
| 12 | `pipeline_run_loop` | `pipelineId?`、`title?`、`cwd?`、`profileId?`、`prompt`、`gateName`、`gateCommand`、`maxRepairRounds?`（默认 2，上限 5）、`skills?`、`reasoningEffort?`、`conversationId?`、`conversationTitle?` | 启动 0-Token 自治闭环（立即返回，不阻塞）：后台等待首轮 implement 子 Agent 终态 → 门禁 → 失败自动 repair（连续失败触发升级）→ 通过置 `completed` / 耗尽轮数置 `failed`；后台落盘 `summary.md` |
| 13 | `monitor_sessions` | `activeOnly?`、`includeEval?`（默认附带）、`limit?` | 跨会话监控总览；总控关闭时返回“跨会话监控已关闭（可通过 telemetry_configure 开启）” |
| 14 | `trace_eval_report` | `pipelineId?`（默认最近一条） | 返回链路 Span 瀑布摘要与 0-Token 测评报告（总分、6 项检查、告警、建议）；按 `traceEnabled` / `evalEnabled` 降级提示 |
| 15 | `telemetry_configure` | `traceEnabled?`、`evalEnabled?`、`crossSessionMonitorEnabled?`、`supervisorEnabled?`、`governanceMode?`、`warnTokens?`、`askTokens?`、`blockTokens?`、`askDirectFiles?`、`blockDirectFiles?`、`stopGuardEnabled?`、`bypassConversationId?`、`clearBypassConversationId?` | 动态更新遥测开关、治理阈值与直改文件门禁，未传字段保持原值；返回配置摘要（含 `直改文件门禁：审批 ≥ X 文件 / 强拦 ≥ Y 文件` 与「主 AI 监督提醒：开/关」） |
| 16 | `pipeline_close` | `pipelineId`、`status?`（`completed \| archived`，默认 `completed`）、`reason?` | 优雅停止仍在运行/排队的子 Agent 并置为 `aborted`，自动生成并原子落盘 `summary.md`，回写 `pipeline.summaryPath`；返回已停止子 Agent ID、`summary.md` 路径与总结正文 |
| 17 | `pipeline_resume` | `pipelineId`、`agentIds?`、`prompt?` | 一键恢复 `paused` 的本地子 Agent，保留 `sessionId` 无损续跑；返回已恢复 / 已跳过清单 |
| 18 | `pipeline_cleanup` | `keepLatest?`（`>= 0`，缺省 20）、`olderThanDays?`（`>= 0`）、`dryRun?`（默认 `true`）、`pruneEventsOnly?` | 默认只预览不删盘；跳过 `active` 或含 `running` / `waiting_host` 子 Agent 的流水线；`pruneEventsOnly: true` 时**同时裁剪 `events.jsonl` 与 `traces.jsonl` 并保留 `summary.md` 等交接文件**；`dryRun: false` 且非 `pruneEventsOnly` 才删除整目录；返回清单、跳过活跃数与释放体积 |
| 19 | `adapters_status` | 无 | 探测所有已注册适配器与本机常见未注册 CLI（`claude` / `pi` / `opencode` / `gemini`），返回紧凑 Markdown 能力矩阵与真实路径 |
| 20 | `adapter_register_cli` | `id`、`displayName`、`command`、`argsTemplate`（`string[]`）、`resumeArgsTemplate?`、`parser`（`reasonix-stream \| codex-json \| dsh-line \| plain-text`）、`env?`、`staggerMs?` | 校验后持久化写入 `config.customClis` 并立即热注册自定义 CLI 适配器；返回实时探测状态与持久化提示 |
| 21 | `bug_report_draft` | `pipelineId?`、`title?`、`notes?`、`repoUrl?` | 汇总版本、适配器矩阵、流水线摘要、最近 error 事件与测评告警，统一脱敏后返回 Markdown 草稿；`repoUrl` 仅接受 `http:` / `https:` 并生成 GitHub Issue 预填链接（不自动提交） |
| 22 | `plugin_update_check` | `sourceRepoDir?`、`applyLocal?`（默认 `false`，即 `dryRun`）、`force?` | 检查本地源码仓库与已安装插件的差异；`applyLocal: true` 时在运行态保护（运行中本地子 Agent 阻断，`force: true` 强制）与原子锁 / 回滚 / symlink 拦截下执行分级升级；返回变更清单与生效方式指引 |
| 23 | `control_center_open` | 无 | 在左侧边栏打开独立全屏「AgentSidecar 总控」（`viewMode=global`），返回档位 / 角色 / 适配器就绪摘要；`structuredContent` 为 `WorkbenchSnapshot`；声明 `global` 入口，绝不复用右侧 `aux_pane` 入口 |

> 说明：模型面核心工具（`agent_spawn`、`pipeline_digest`、`pipeline_wait`、`pipeline_run_loop`、`pipeline_close`、`pipeline_resume`、`bug_report_draft`、`plugin_update_check` 等）在返回前调用 `finalizeModelFacingText`，自动记录 MCP 交互成本并在必要时把监督提醒置于返回文本最顶部。

### 3.3 19 个 `app`-only 0-Token UI 工具

| # | 工具 | 入参 | 返回 |
| --- | --- | --- | --- |
| 1 | `ui_snapshot` | `pipelineId?`、`sinceSeq?`、`conversationId?` | `WorkbenchSnapshot`（按会话严格隔离的增量快照，含 `boss`） |
| 2 | `ui_human_message` | `agentId`、`content`、`mode?`（`steer \| followup \| interrupt_and_resume`） | 以 `human` 身份投递消息并返回快照 |
| 3 | `ui_control_agent` | `agentId`、`action`（`pause \| resume`） | 暂停或续跑子 Agent 并返回快照 |
| 4 | `ui_get_digest` | `pipelineId?`、`agentId?` | `{ digest }`（`agentId` 优先；流水线摘要含 `boss-memory.md` 记忆） |
| 5 | `ui_list_sessions` | `source?`、`limit?` | `{ sessions }` |
| 6 | `ui_get_external_digest` | `source`、`sessionId` | `{ digest }` |
| 7 | `ui_get_trace_eval` | `pipelineId?` | `{ telemetry, pipelineId?, spans, evalReport? }` |
| 8 | `ui_resume_pipeline` | `pipelineId` | 一键续跑全部 `paused` 本地子 Agent 并返回快照 |
| 9 | `ui_start_external_task` | `title?`、`cwd`、`prompt`、`profileId?`、`gateCommands?`、`enableAutoReview?`、`maxRepairRounds?`、`maxReviewRounds?` | 0% 外置总管直接派单并启动自治闭环，返回 `{ pipelineId, title, profileId }` |
| 10 | `ui_global_overview` | `forceProbe?` | `GlobalOverviewPayload`（24h 低频适配器探测 + 生命周期扫描） |
| 11 | `ui_save_settings` | `telemetry?`、`retention?`、`runtime?`、`profiles?`、`roles?` | 保存全局设置并返回最新 `GlobalOverviewPayload` |
| 12 | `ui_probe_adapters` | 无 | `{ adapters, newlyDiscoveredCount, lastProbeAt? }` |
| 13 | `ui_register_agent` | `kind`（`cli \| openai-compat`）、`cli?`、`spec?`、`costTier?`、`roleLabel?`、`permissionMode?`、`defaultModel?` | 注册本机 CLI 或 OpenAI 兼容 API Agent，返回最新概览 |
| 14 | `ui_remove_agent` | `id` | 删除自定义 Agent（内置核心受保护），返回最新概览 |
| 15 | `ui_lifecycle_cleanup` | `action`（`slim_logs \| clean_orphans \| delete_pipeline`）、`pipelineId?`、`dryRun?` | 生命周期安全回收（瘦身日志 / 清理孤儿 / 删除历史），返回 `{ ok, message, freedBytes, affectedCount, result, overview }` |
| 16 | `ui_check_upgrade` | `apply?`、`sourceRepoDir?`、`force?` | 检查并应用本地安全热升级，返回差异 / 版本 / 生效指引 |
| 17 | `ui_bug_report` | `pipelineId?`、`note?`、`notes?`、`title?`、`repoUrl?` | 脱敏 Bug 汇报 Markdown 与 GitHub Issue 预填链接 |
| 18 | `ui_boss_chat` | `pipelineId?`、`cwd?`、`title?`、`message`、`roleId?`、`profileId?`、`conversationId?`、`autoDispatch?` | 内部老大多轮直聊（无 `pipelineId` 时自动新建流水线），返回 `{ pipelineId, boss, snapshot }` |
| 19 | `ui_boss_dispatch` | `pipelineId`、`prompt?`、`gateCommands?`、`enableAutoReview?`、`conversationId?` | 确认方案并派发 0-Token 自治闭环，返回 `{ pipelineId, boss, snapshot? }` |

### 3.4 本地 HTTP + SSE 镜像

`startHttpBridge(orchestrator, loadUiHtml, preferredPort)` 监听 `127.0.0.1`，与 Antigravity MCP App 共享同一份编排器与前端 HTML。所有 JSON 响应带 `Cache-Control: no-store`；未命中路由返回 `404 { "error": "Not found" }`；处理器异常返回 `500 { "error": "<message>" }`。

| 方法 | 路径 | 参数 / 请求体 | 说明 |
| --- | --- | --- | --- |
| GET | `/`、`/index.html` | 无 | 返回单文件 UI HTML（`text/html; charset=utf-8`） |
| GET | `/api/stream` | 无 | SSE 长连接：先发送 `data: {"ready":true}`，之后每次编排器 `change` 事件推送 `data: {"pipelineId"?: string, "ts": number}` |
| GET | `/api/snapshot` | Query：`pipelineId?`、`sinceSeq?`（默认 0）、`conversationId?` | 返回 `WorkbenchSnapshot`（按 `conversationId` 严格隔离） |
| POST | `/api/pipeline` | JSON：`title?`（默认「新 AgentSidecar 任务」）、`cwd?`（默认 `process.cwd()`）、`profileId?`、`hostKind?`（默认 `web`） | 创建流水线，返回 `{ pipeline }` |
| POST | `/api/profile` | JSON：`pipelineId`、`profileId` | 热切换档位，返回 `{ pipeline }` |
| POST | `/api/spawn` | JSON：`pipelineId?`、`title?`、`cwd?`、`phase?`、`roleId?`、`prompt`、`reasoningEffort?`、`maxSteps?`、`skills?`、`mcpHints?` | 派发子 Agent，返回 `spawnAgent` 结果（`{ pipeline, agent, escalated }`） |
| POST | `/api/message` | JSON：`agentId`、`from?`（`manager` 或默认 `human`）、`content?`、`mode?`（默认 `steer`） | 投递异步消息，返回 `sendMessage` 结果 |
| POST | `/api/pipeline/close` | JSON：`pipelineId`、`status?`（`archived \| completed`）、`reason?` | 收口流水线并落盘 `summary.md`，返回 `PipelineCloseResult` |
| POST | `/api/pipeline/resume` | JSON：`pipelineId`、`agentIds?`、`prompt?` | 恢复 `paused` 本地子 Agent，返回 `PipelineResumeResult` |
| POST | `/api/cleanup` | JSON：`keepLatest?`、`olderThanDays?`、`dryRun?`（默认 `true`）、`pruneEventsOnly?` | 清理历史运行数据，返回 `PipelineCleanupResult` |
| POST | `/api/control` | JSON：`agentId`、`action`（`pause \| abort \| resume \| switch_role`）、`roleId?`、`reasoningEffort?` | 控制子 Agent，返回 `{ agent }` |
| POST | `/api/gate` | JSON：`pipelineId`、`name?`（默认「自定义检查」）、`command?`（默认空串） | 执行 0-Token 门禁，返回 `{ gate }` |
| GET | `/api/digest` | Query：`agentId?`、`pipelineId?`（`agentId` 优先） | 返回 `{ digest }`；均未传时为空串 |
| GET | `/api/sessions` | Query：`source?`、`limit?`（默认 25） | 返回 `{ sessions }` 外部会话摘要列表 |
| GET | `/api/sessions/digest` | Query：`source`、`sessionId` | 返回 `{ digest }`；缺少参数或无摘要时为空串 |
| GET | `/api/monitor` | Query：`activeOnly?`（`true` / `1`）、`includeEval?`（`true` / `1`）、`limit?` | 返回 `{ enabled, sessions }` 跨会话监控 |
| GET | `/api/trace` | Query：`pipelineId?` | 返回 `TraceEvalPayload`（`{ telemetry, pipelineId?, spans, evalReport? }`） |
| GET | `/api/adapters/status` | 无 | 返回 `{ adapters }` 适配器探测矩阵 |
| GET | `/api/diagnostics/bug-report` | Query：`pipelineId?`、`title?`、`notes?`、`repoUrl?` | 返回脱敏 `BugReportDraftResult` |
| POST | `/api/telemetry` | JSON：`traceEnabled?`、`evalEnabled?`、`crossSessionMonitorEnabled?`、`supervisorEnabled?`（仅布尔值生效） | 更新遥测开关，返回 `{ telemetry }` |

> 总控与内部老大镜像（均 0 主 AI Token，与 app-only UI 工具一一对应）：`POST /api/global/boss/chat`、`POST /api/global/boss/dispatch` 对应 `ui_boss_chat` / `ui_boss_dispatch`（同返 `boss` 与 `snapshot`）；`GET /api/global/overview` 与 `POST /api/global/settings`、`/adapters/probe`、`/agents/register`、`/agents/remove`、`/lifecycle/cleanup`、`/upgrade`、`/bug-report`、`/external-task` 对应总控私有 UI 工具。

---

## 4. 生命周期与通信闭环

### 4.1 创建流水线并绑定宿主会话

1. `workbench_open({ pipelineId?, conversationId?, conversationTitle? })` 打开 / 刷新右侧 `aux_pane` 面板，后续由面板按 `conversationId` 拉取快照。
2. `pipeline_create({ title, cwd, profileId?, hostKind?, conversationId, conversationTitle })` 创建流水线：
   - `conversationId` 存入 `pipeline.hostConversationId`，`conversationTitle` 存入 `pipeline.hostConversationTitle`；
   - 若提供 `conversationId`，记录创建时刻宿主 `transcript.jsonl` 字节数为 `primaryHostBaselineBytes` 与 `lastSpawnHostBytes`；
   - `profileId` 不存在时回退默认 `ratio-10`。
3. 会话严格隔离：`getSnapshot(pipelineId?, sinceSeq, conversationId?)` 在指定 `conversationId` 时只返回 `hostConversationId === conversationId` 的流水线；未显式传 `conversationId` 但传了 `pipelineId` 时，自动取目标流水线绑定的 `hostConversationId` 作为作用域。
4. `spawnAgent` / `runAutonomousLoop` 复用已有流水线时，若原流水线尚未绑定 `hostConversationId`，会用本次传入的 `conversationId` / `conversationTitle` 补填。

### 4.2 同 `cwd` 350ms 并发微错峰与 Reasonix 锁冲突自动重试

- `CwdStartStagger`（默认 `gapMs = 350`）：按规范化 `cwd`（`path.resolve`，Windows 下转小写）记录最近调度时间；同一 `cwd` 连续两次 `acquire` 至少间隔 350ms，不同 `cwd` 互不阻塞；支持 `AbortSignal` 取消等待（取消时抛错并放弃启动）。
- `ReasonixAdapter` 默认使用 `CwdStartStagger(350)`（构造参数可覆盖），并配置会话锁冲突自动重试：
  - 检测：进程非零退出且 stderr 匹配 `/session is in use by another reasonix/i`（导出函数 `isReasonixSessionLockError`）；
  - 策略：默认 `retryDelayMs = 600`、`maxLockRetries = 1`；重试前清空 thinking / text 缓冲避免污染；
  - 观测：发出 `status_changed` 事件「Reasonix 会话锁冲突，自动退避重试」，说明重试次数。
- `CustomCliAdapter` 若配置 `staggerMs > 0` 使用自定义 `CwdStartStagger(staggerMs)`，否则不做跨调用错峰。

### 4.3 非阻塞异步信箱（`steer` / `followup` / `interrupt_and_resume`）

- `InboxMessage`：`id`、`pipelineId`、`agentId`、`from: human | manager | system`、`mode: steer | followup | interrupt_and_resume`、`content`、`status: queued | delivered | acked`、`createdAt`、`deliveredAt?`，追加落盘到 `inbox.jsonl`。
- `sendMessage`（`agent_send_message` 以 `from = manager`；`ui_human_message` / HTTP `/api/message` 可 `human` 或 `manager`）：
  - 始终先追加 `queued` 消息并发出 `manager_msg` / `human_msg` 事件；
  - `steer` / `followup`：不打断当前轮；若子 Agent 正在运行，等本轮结束后自动消费（`--resume` 续跑）；若子 Agent 已空闲或暂停且为 `local`，立刻 `drainInboxAndResume`；
  - `interrupt_and_resume`：将 agent 加入 `interruptPending` 并立即 `abort()` 当前进程；本轮结束后进入信箱消费并按已落盘 `sessionId` 续跑；
  - 显式暂停 / 中止（`paused` / `aborted`）的子 Agent 不会被自动消费信箱，需恢复后继续。
- `drainInboxAndResume`：将全部 `queued` 消息标为 `delivered` + `deliveredAt`，拼为「收到新指令，请立即在当前上下文中采纳并继续执行」，真人指令标注「最高优先级」；`agent.status = 'running'`；若适配器 `capabilities.resume` 为真且已有 `sessionId` 则带 `--resume`，否则开新一轮。

### 4.4 `pipeline_wait` 事件驱动感知完成

- 监听 `orchestrator.events` 的 `change` 事件，并辅以 1 秒定时兜底轮询；注册时立即评估一次，满足条件时毫秒级返回。
- 返回条件：
  1. 存在 `waiting_host` 子 Agent 且所有 `local` 子 Agent 均不在途（无 `running` / `queued`）→ 立即返回，文本以 `⚠️` 提醒主 AI 亲自执行宿主模型任务并调用 `agent_report_host_result`；
  2. `waitFor = 'all'`（默认）：全部目标本地子 Agent 均非 `running` / `queued`；
  3. `waitFor = 'any'`：初始在途目标中任意一个进入终态（`completed` / `failed` / `paused` / `aborted`）；
  4. 超时：`timeoutSeconds` 默认 90，服务端 clamp 到 `1~240` 秒；超时返回 `timedOut: true`。
- 返回字段：`pipelineId`、`done`、`timedOut`、`completedIds`、`failedIds`、`pausedIds`（含 `aborted`）、`waitingHostIds`、`runningIds`、`digest`；`structuredContent` 同步返回。
- 超时纪律：服务端上限 240 秒，但 Antigravity 单次 MCP RPC 约 180 秒（3 分钟）超时，调用侧单次建议传 `90~120` 秒、上限 `150` 秒，避免 RPC 先于工具返回而超时；超时未收尾时继续调用 `pipeline_wait`（或使用 `schedule`）续等。

### 4.5 主 AI 真实消耗估算与双向监督提醒

- **MCP 交互记账**：`finalizeModelFacingText` 在模型面工具返回前调用 `orchestrator.recordMcpInteractionCost(pipelineId, rawText.length)`。在 `supervisorEnabled !== false` 且存在流水线时，按 `max(200, round(字符数 / 3.5))` 估算本次交互 Token，累加到 `pipeline.primaryHostMetrics.inputTokens` 并广播变更（即使宿主没有 `transcript.jsonl`，如 Codex，也能反映主 AI 消耗变化）。
- **`transcript.jsonl` 增量估算**：`syncPrimaryHostUsage` 读取 `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl` 的字节数（`conversationId` 经路径安全校验：拒绝空值、`.`、`..`、含 `..` / `/` / `\`、绝对路径与 `\0`），按 `3.5 字节 / Token` 与基线差值估算，若估算总 Token 大于已记录的主 AI Token 则补齐到 `primaryHostMetrics.inputTokens`。
- **监督器**（`src/core/supervisor.ts`，纯函数 0-Token）：
  - `enabled = false` 时返回空告警；
  - `overBudget`：`ratio.totalTokens > 0` 且 `actualStrongRatio > targetStrongRatio + 0.05`（`SUPERVISOR_RATIO_ALERT_BUFFER`）；
  - `bypassDetected`：自上次派发子 Agent 起 `transcript.jsonl` 字节增量（基线取 `lastSpawnHostBytes ?? primaryHostBaselineBytes ?? 当前字节数`）折算 Token `>= 25,000`（`SUPERVISOR_BYPASS_TOKEN_THRESHOLD`）且当前无在途本地子 Agent（`waiting_host` 或 `local` 的 `running` / `queued` 都算在途）；
  - 触发任一告警时生成 `modelReminder`：`⚠️ [AgentSidecar 监督提醒] ... 请立即停止主对话重度操作，把编码/修复/批量检索用 spawn_agent 下沉给子 Agent 执行。`
- **双向监督**：
  - 主 AI 侧：`finalizeModelFacingText` 将 `modelReminder` 拼在模型可见返回文本最顶部；`getSnapshot` 返回 `supervisorAlerts`，右侧面板顶栏下方同步展示告警横幅；
  - 子 Agent 侧：`pipeline_wait` 遇到 `waiting_host` 会立即返回 `⚠️` 提醒，主 AI 必须亲自执行宿主模型任务并回写；
  - 所有开关可通过 `telemetry_configure({ supervisorEnabled: false })` 关闭（默认开启）。

### 4.6 `pipeline_close` 自动落盘 `summary.md`

- 停止流水线中所有 `running` / `queued` 子 Agent：中止本地句柄、状态置为 `aborted`、记录 `stoppedAgentIds` 并发出事件。
- 更新流水线：`status = completed`（默认）或 `archived`、`closedAt`、`closeReason`。
- 生成交接总结 `buildPipelineSummaryMarkdown`，包含：标题与元信息、流水线简报、子 Agent 摘要（`synthesizeAgentDigest`）、涉及文件、门禁结果、0-Token 测评（总分、告警、建议）；由 `store.writePipelineSummary` 原子写入 `runs/<pipelineId>/summary.md`，路径回写 `pipeline.summaryPath`（绝对路径）。
- 返回 `{ pipeline, stoppedAgentIds, summaryPath, summaryMarkdown }`；模型面文本含已停止数量、路径与总结正文，主 AI 可直接用于向用户收口汇报。
- 自治闭环（`pipeline_run_loop`）绿灯通过 / 失败收口时也通过 `persistPipelineSummary` 落盘 `summary.md` 并记录 `closeReason` / `closedAt`。

### 4.7 `pipeline_resume` 与 `pipeline_cleanup`

- **`pipeline_resume({ pipelineId, agentIds?, prompt? })`**：筛选 `status === 'paused'` 且 `executionMode === 'local'` 的子 Agent（可按 `agentIds` 过滤）；带默认 prompt「服务已恢复，请基于上次上下文继续完成未竟任务。」走 `drainInboxAndResume`，适配器支持续跑时复用 `sessionId`；其余记入 `skippedIds`。返回 `{ pipelineId, resumedIds, skippedIds }`。
- **`pipeline_cleanup({ keepLatest?, olderThanDays?, dryRun?, pruneEventsOnly? })`**：
  - `dryRun` 默认 `true`（仅估算，不删磁盘），且 HTTP 与 MCP 均不会把缺省当作删除；
  - `keepLatest` 缺省 `20`（保留最新 N 条已完结流水线），可按 `olderThanDays` 进一步过滤；
  - 安全红线：`pipeline.status === 'active'` 或仍存在 `running` / `waiting_host` 子 Agent 的流水线始终跳过并计入 `skippedActiveCount`；
  - `pruneEventsOnly: true`：调用 `store.prunePipelineLogs`，**同时裁剪 `events.jsonl` 与 `traces.jsonl`**，并保留 `summary.md`、`pipeline.json`、`agents/*.json`、`inbox.jsonl`；`dryRun` 估算时仅统计 `events.jsonl` + `traces.jsonl` 大小；
  - `pruneEventsOnly` 非真且 `dryRun: false`：调用 `store.deletePipelineDir` 删除整个 `runs/<pipelineId>/` 目录；
  - 返回 `{ dryRun, pruneEventsOnly, matched, skippedActiveCount, totalBytesFreed }`。

### 4.8 `SIGINT` / `SIGTERM` 优雅关停与重启回收

- `src/bin/server.ts` 分别注册 `process.once('SIGINT')` 与 `process.once('SIGTERM')`：调用 `orchestrator.shutdownGracefully()`，向 stderr 输出提示后 `process.exit(0)`。
- `shutdownGracefully()`：遍历 `activeHandles` 调用 `abort()`；对仍处于 `running` / `queued` 的子 Agent 置为 `paused`、保存并发出「服务优雅退出，已暂停待恢复」事件，保留 `sessionId`，重启后可通过 `pipeline_resume` 续跑。
- 重启回收：`OrchestratorService` 构造函数调用 `reconcileOrphanRuns()`，把所有残留的 `running` 且 `local` 的子 Agent 置为 `paused` 并记录事件（有 `sessionId` 时提示可续跑），避免永久卡在 `running`。
- HTTP 镜像启动失败（如沙箱禁止绑端口）时，若为 `--http-only` 则报错退出码 1；否则静默退化，不影响 MCP stdio 主通道。

### 4.9 双模式无干扰「内部老大」直聊与终审回流

- `ui_boss_chat` / `POST /api/global/boss/chat`：人类消息立即落盘并把 `boss.status` 置 `thinking`，后台非阻塞复用 `bossSessionId --resume` 运行只读 Boss 子 Agent；回复完成后自动沉淀 `boss-memory.md`（`pipeline_digest` / `ui_get_digest` 同步附带「内部老大需求与进展记忆」）。内部老大输出 `pinhaofan-dispatch` 指令块且 `autoDispatch !== false` 时自动转入 `running_loop` 派单；输出升级标记则转 `needs_host_review` 并记录 `escalateReason`。
- `ui_boss_dispatch` / `POST /api/global/boss/dispatch`：人类确认方案后把状态置 `running_loop`，后台启动「执行 → 0-Token 门禁 → 独立审核 → 打回自修」自治闭环；完成后把闭环摘要回流到 `boss.messages` / `boss-memory.md` 并转 `needs_host_review` 请求主 AI 终审。
- UI 双入口：Swarm 顶部 Coordinator Hub 右上角「💬 直聊内部老大」与未绑定认领卡片的直聊入口均可切入 `BossChatDrawer`；`boss.status === 'needs_host_review'` 时顶栏下方展示终审回流横幅，点击「一键交主 AI 终审」通过 `syncDigestToHost` 把含 `boss-memory.md` 的压缩流水线摘要推回主对话（0 宿主 Token）。

### 4.10 遥测 v2、固定端口单例与温和版本提示（v0.7 / v0.8）

- **遥测 v2 与数据分析**：`analytics_report` / `ui_analytics_report` / `GET /api/global/analytics` 返回跨端聚合报表（按强/弱模型占比归因、错误分类与优化洞察）；`export_telemetry` / `ui_export_telemetry` / `POST /api/global/analytics/export` 支持 JSONL 与 OTLP JSON 一键导出；`merge-legacy` 支持安全合并旧默认目录历史流水线。
- **固定端口单例 Web 工作台**：`startHttpBridge(orchestrator, loadUiHtml, preferredPort, opts?: { reuseExisting?: boolean })`；`HttpBridgeHandle.reused` 为可选字段（向后兼容旧调用方与单测）。`DEFAULT_WEB_PORT = 3777`，`GET /api/health` 作为零 Token 轻量探针用于同 `dataDir` 单例复用。
- **Codex 定向静态协作规则**：`scripts/install.mjs` 导出纯函数 `upsertCodexPinhaofanRules(existingMarkdown)`（别名 `upsertCodexSidecarRules`），以 `<!-- agent-pinhaofan:start -->` / `<!-- agent-pinhaofan:end -->` 围栏块幂等 `created` / `updated` / `unchanged`，`--codex-rules` 仅预览、`--codex-rules-apply`（或 `agent-sidecar install --codex-rules-apply`）备份后原子写入 `$CODEX_HOME/AGENTS.md` 并 100% 保留用户原有其他规则；新写入的 Codex MCP 段为 `[mcp_servers.agent_sidecar]`，旧段 `[mcp_servers.agent_pinhaofan]` 会在写入时自动备份并原子迁移。
- **顶栏非侵入式版本提示**：`ui/App.tsx` 与 `ui/GlobalConsole.tsx` 引入编译期 `APP_VERSION` 并导出 `hasNewerUiVersion(serverVersion?, clientVersion?)`；服务端版本不同时渲染 `.version-update-pill`「发现新版 vX.Y.Z · 点此刷新」。**绝不自动静默 `window.location.reload()`**——HTTP Web 模式点击后刷新页面，Antigravity MCP App 模式仅提示“关闭并重开本面板即可切换新版（不丢草稿）”并触发一次数据刷新。

### 4.11 主/子 Token 账单透明化、Codex 路径固化实测探针与宽屏联动分栏（v0.9）

- **主/子 Token 账单透明化**：`computePipelineBilling` 产出 `PipelineBillingSummary`，区分 `primaryHostTokens`（外部宿主主会话增量）、`pinhaofanTokens`（便宜/标准子 Agent）、`hostTokens`（主模型：主会话 + 强模型子 Agent）、`sessionTotalHostTokens`（外部会话累计参考）、`savedRatio`、`hostTokenSource` / `hostCacheHitRate`；右侧面板与快照摘要（含 `getGlobalOverview().pipelineBilling` 历史流水线）统一展示主/子两账，避免历史流水线漏算。
- **Codex `cwd` + 路径固化实测探针**：`CodexHostProbe`（`src/core/host-probe.ts`）支持 `HostProbeMeasureOptions.preferredSourcePath` 优先直读（经 `realpath` 规范化严格校验位于 `sessionsRoot` 内且文件存在，否则回退扫描）；`normalizeHostPath` 优先 `fs.realpathSync.native` 消解 junction / 符号链接别名（失败回退 `path.resolve`）；按 `cwd` 时间窗回退仅接受 `mtimeMs >= createdAtMs - 10 分钟`（未提供 `createdAtMs` 时仅限最近 60 分钟内有更新）的同 `cwd` 文件，**绝不回退到任意旧文件**；`collectJsonlFiles` 带 2000ms 内存 TTL 缓存。
- **零漏计基线与路径固化**：`createPipeline` 只要命中 `codex_rollout` 即立即写入 `primaryHostBaselineTokens = totalTokens ?? 0`、`primaryHostTokenSource = 'codex_rollout'` 与 `primaryHostRolloutPath = sourcePath`（即使文件尚无 `token_count`），后续 `syncPrimaryHostUsage` 传入 `preferredSourcePath` 并补齐固化路径；仅 Token 真实增量才更新 `updatedAt`，只读同步绝不污染最新优先排序。
- **宽屏流程图左右联动分栏**：`ui/App.tsx` 与 `ui/styles.css` 统一宽窄断点为 960px：`>= 960px` 渲染左右联动分栏工作区（流程图 / 分栏 / 仅详情 + 右侧节点详情或内部老大直聊），`< 960px` 统一走紧凑 Tab 模式；切换流水线或进出详情页时自动重置不属于新流水线的 `selectedAgentId`，左右高亮与详情不错位。
- **最新优先排序与 `?pipeline=` 直达**：列表排序按 `updatedAt` 降序（各组最新优先）；`workbench_open` 使用 `new URL(baseWebUrl)` + `searchParams.set('pipeline', id)` 生成直达链接，已有 query / 路径不会产生双 `?`；Web 工作台随当前流水线同步地址栏 `?pipeline=` 参数。

---

## 5. 安全与脱敏红线

### 5.1 最小权限纪律

- 子 Agent 角色权限由 `RoleContractMiddleware` 以提示词契约方式注入，并按适配器映射到 CLI 权限参数（如 Reasonix `read-only` -> `read-only`、`accept-edits` -> `acceptEdits`、`workspace-write` / `auto` -> `auto`）：
  - `read-only`：只读审查，禁止修改文件或执行任何写入型 shell 命令；
  - `accept-edits`：仅允许使用文件读写/检索工具修改工作区代码，**严禁主动执行 shell / npm / tsc / mvn / git 等命令**（避免触发非交互审批拦截）；编译与测试由外层 0-Token 门禁统一执行；
  - `workspace-write`：允许在工作区内读写代码并执行本地验证命令；
  - `auto`：自动模式，遵循本地沙箱边界。
- 执行护栏（`PromptOptimizerMiddleware`）对非只读角色强制附加：最小化变更、不得跳过测试或吞错、保留已有向后兼容接口；命中生产/线上/备份关键词时追加生产环境安全护栏（只读探测优先、写操作先汇报人工确认、结论附证据）。
- 门禁命令（`pipeline_run_gate`）在流水线工作目录通过平台 shell 执行（Windows `cmd.exe /d /s /c`、其它 `sh -c`），默认超时 10 分钟，超时退出码 124；输出超过 24,000 字符时裁剪为最后 16,000 字符，最终返回最多最后 4,000 字符。

### 5.2 Windows `.cmd` 安全解包与危险解释器黑名单

- **绝不通过 `cmd.exe /c` 执行 `.cmd` / `.bat`**：`unwrapWindowsCmd` 将 shim 解析为直连可执行文件；解析失败统一返回固定错误并拒绝执行。Windows 下 `.ps1` 直接拒绝（spawn 不经过 shell，防止绕过）。
- **危险解释器黑名单**（不区分大小写，检查入口文件本身、实际执行行 token 与最终可执行文件）：`cmd.exe`、`powershell.exe`、`pwsh.exe`、`wscript.exe`、`cscript.exe`、`mshta.exe`、`rundll32.exe`。
- **解析规则**：跳过注释行（`rem`、`::`、`@echo` / `echo`）与纯 `set` 赋值行；优先选择含 `%*` 的转发行；按 cmd 语义轻量分词（尊重双引号，在空白与 `& | ( ) < >` 处断词）；展开 `%~dp0` / `%dp0%`；忽略仍含未知 `%VAR%` 的 token。
- **安全解包模式**：
  1. Electron `ELECTRON_RUN_AS_NODE=1` 模式（如 `dsh.cmd`）：取真实 `.exe` + 可选 `--expose-internals`（脚本含该参数时）+ `.js` / `.mjs` / `.cjs` 入口（兼容 asar 归档内部路径）；环境强制合并 `ELECTRON_RUN_AS_NODE=1`，且位于 `spec.env` 之后避免被覆盖；
  2. npm / pnpm / yarn Node shim 模式：优先同目录 `node.exe`，否则使用当前 `process.execPath` + 脚本入口；
  3. 直接转发 `.exe` 模式：启动真实存在的 `.exe`；
  4. 链式 `.cmd` / `.bat` 转发：最多递归 **3 层**（`MAX_UNWRAP_DEPTH = 3`），维护 `visited` 集合防循环引用（Windows 路径按小写判重）。
- 目标可执行文件与脚本均需真实存在（脚本兼容 `.asar` 归档路径）；任何最终指向危险解释器的结果一律拒绝。

### 5.3 `redactSensitiveText` 脱敏覆盖范围

`redactSensitiveText`（`src/core/diagnostics.ts`）为纯函数，`redactWithCount` 同步维护精确替换计数用于 `redactedCount`。处理顺序与覆盖范围：

1. **常见前缀 API Key / Token**：
   - `sk-[A-Za-z0-9_-]{12,}`、`xai-[A-Za-z0-9_-]{12,}`、`ghp_[A-Za-z0-9]{16,}`、`github_pat_[A-Za-z0-9_]{20,}`、`AKIA[0-9A-Z]{16}`、`AIza[A-Za-z0-9_-]{20,}` -> `[REDACTED]`；
   - 不区分大小写的 `Bearer <token>` / `Basic <token>`（token 长度 `>= 8`）-> `[REDACTED]`。
2. **键值型敏感信息**（JSON / Header / QueryString / 环境变量，支持带引号键与带引号值）：
   - 敏感键后缀：`KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`PASSWD`、`SIGNATURE`、`SIG`、`AUTH` / `AUTHORIZATION`、`COOKIE`；
   - 保留原始键与引号形态，仅将值替换为 `[REDACTED]` / `"[REDACTED]"` / `'[REDACTED]'`；已是 `[REDACTED]` 的值不重复替换；
   - 裸值遇到空白、引号、`& ; , } ] [ {` 即停止，避免 QueryString 吞掉后续参数。
3. **URL userinfo**：`scheme://user:pass@host` -> `scheme://<USER>:[REDACTED]@host`。
4. **本地用户名路径**：
   - Windows `C:\Users\<name>` / `C:/Users/<name>`（不区分大小写，用户名段允许含空格）-> `<USER>`；
   - Unix `/Users/<name>`、`/home/<name>` -> `<USER>`；已脱敏段 `(?!<USER>)` 不重复替换。
5. **非环回 IPv4**：合法四段（每段 `<= 255`）替换为 `<IP>`，**保留 `127.0.0.1` 与 `0.0.0.0`**；先于 IPv6 处理，避免切断 IPv4 映射地址。
6. **非环回 IPv6**：含压缩形式 `::` 的候选地址替换为 `<IP>`，**保留 `::1` 与 `::`**。

- **无 `O(n²)` ReDoS**：敏感赋值正则的键前缀限定 `{0,40}` 且带词边界；裸值字符类排除空白与分隔符，避免灾难性回溯。
- **`repoUrl` 仅允许 `http:` / `https:`**：`normalizeAllowedRepoUrl` 拒绝 `javascript:` 等危险协议；清理末尾 `/`、`.git`、query、hash 与 userinfo；非法地址返回 `undefined`，不生成 Issue 链接。GitHub Issue 链接的 body 超过 1600 字符时截断并追加 `\n...(已截断)`；只生成链接，不自动提交。
- Bug 汇报草稿由 `buildBugReportDraft` 统一脱敏全部字段：版本、标题、用户备注、流水线摘要、最近 error（最多 5 条）、测评告警、适配器名称 / 路径 / 说明、环境信息与平台信息。

### 5.4 多文件热升级：原子锁、失败回滚与 symlink 越界拦截

`applyLocalPluginUpgrade`（`src/core/updater.ts`）执行分级本地升级：

- **目录校验**：源目录与插件目录必须为非空字符串、源目录存在且为目录；插件目录本身不能是符号链接（`lstat` 检查）；规范化路径（`realpath` + Windows 转小写）相同或相互嵌套时拒绝；插件目录尚不存在时允许后续创建。
- **运行态保护**：`activeRunningCount > 0`（全量 `executionMode === 'local'` 且 `status === 'running'` 的子 Agent 数）且未传 `force: true` 时立即返回 `blockedByRunning: true`，不写任何文件。
- **必要产物**：`dist/server.mjs`、`dist/index.html` 文件存在与 `plugin/` 目录存在；缺失时提示先执行 `npm run build`。`plugin/` 全量文件映射到插件目录，`dist/server.mjs` -> `bin/server.mjs`、`dist/index.html` -> `bin/index.html`。
- **symlink 越界拦截**：
  - `findSymlinkInTargetTree` 从插件根（含根自身）递归扫描最多 32 层，发现任意符号链接即拒绝升级；
  - 备份阶段对每个待覆盖目标 `lstat`：若是符号链接拒绝覆盖，若不是普通文件拒绝升级。
- **差异判定**：逐文件内容比对（先比大小，再逐字节比较）得出精确 `changedFiles`；`classifyUpgradeImpact` 分级：`hotReloadable`（`bin/server.mjs` 或 `skills/`）、`requiresNewChat`（`rules/AGENTS.md`）、`requiresAppRestart`（`plugin.json` / `mcp_config.json`）、仅 `bin/index.html` 时提示重开面板即生效。
- **dryRun**：默认 `dryRun: true`，只返回差异与影响摘要，不写任何文件；无差异时直接返回“已是最新”。
- **原子并发锁**：以 `fs.openSync(path.join(pluginDir, '.upgrade.lock'), 'wx')` 独占创建锁文件，写入 `{ pid, startedAt }`；锁已存在时升级被拒绝（不删除他人锁）；成功或失败均在 `finally` 关闭文件描述符并删除本进程创建的锁。
- **备份与原子写入**：写入前备份每个变更目标的原内容与权限位 `mode & 0o777`（不存在时标记 `existed: false`）；逐个执行 `atomicCopyFile`（同目录 `.tmp-<pid>-<ts>-<counter>` + `renameSync`）。
- **失败回滚**：任一文件写入失败时，对已写入文件逐个 `atomicRestoreFile` 回滚（原文件存在：写入同目录 `.rollback-*` 临时文件后 `renameSync` 恢复；原文件不存在：`unlink` 新建文件并忽略 `ENOENT`）；回滚失败的条目汇总到消息中返回 `ok: false`。
- **生效指引**：模型面返回文本按变更文件路径逐项提示：UI（`ui/`、`bin/index.html`、`dist/index.html`）刷新即生效；MCP / Skill（`src/`、`bin/server.mjs`、`dist/server.mjs`、`skills/`）刷新 MCP；规则（`rules/AGENTS.md`）新开对话；插件清单（`plugin.json`、`mcp_config.json`）重启 Antigravity。
- **命令行原地热升级（v2.4.0）**：`agent-sidecar update` 从 GitHub Release 下载预编译包完成原地升级，使用同一「运行态保护 + 白名单条目 + 逐文件原子替换」安全模型，外加 https + 域名白名单下载校验，详见 §1.6。

---

## 6. 单一事实来源与文档导航

| 文档 | 定位 | 内容边界 |
| --- | --- | --- |
| `docs/ARCHITECTURE.md`（本文件） | **唯一权威**架构设计、模块契约与安全规范 | 分层架构、5 大 OCP 扩展点、23 + 19 个 MCP 工具、HTTP/SSE 接口、生命周期闭环、脱敏与热升级红线 |
| `README.md` | 概览与快速上手 | 核心理念、档位速查、工具分类速查、常用命令 |
| `INSTALL.md` | 零权限安装与回滚手册 | 构建、统一 CLI（install / doctor / open / serve / update / uninstall）、Antigravity / Codex / Claude Code / dsh 接入、自检、回滚 |
| `plugin/rules/AGENTS.md` | 常驻规则（`<= 32` 行） | 仅保留自动触发边界、会话隔离、防死等与监督提醒四条硬规则 |
| `plugin/skills/sidecar/SKILL.md` | 按需加载的 AI 执行手册 | 调用范式与操作细节，不重复常驻规则，不重复架构契约 |
| `plugin/skills/pinhaofan/SKILL.md` | 兼容重定向 | 旧名 `pinhaofan` 指向 `sidecar` Skill，避免旧习惯失效 |

代码真源索引：

- MCP 工具与资源：`src/hosts/mcp-server.ts`
- HTTP + SSE 镜像：`src/hosts/http-server.ts`
- 编排与生命周期：`src/core/orchestrator.ts`
- 存储布局：`src/core/store.ts`
- 路由与占比：`src/core/routing.ts`、`src/core/defaults.ts`
- 提示词管线：`src/core/prompt-pipeline.ts`
- 链路追踪：`src/core/tracer.ts`
- 测评与跨会话监控：`src/core/evaluator.ts`
- 主 AI 监督：`src/core/supervisor.ts`
- 外部会话源：`src/core/sessions.ts`
- 诊断脱敏：`src/core/diagnostics.ts`
- 热升级：`src/core/updater.ts`（源码仓分级热升级）、`bin/agent-sidecar.mjs`（`update` 子命令：GitHub Release 预编译包原地热升级）
- 适配器与 CLI 底座：`src/adapters/`
- 共享类型：`src/shared/types.ts`
- 启动入口：`src/bin/server.ts`
- 统一 CLI：`bin/agent-sidecar.mjs`（install / doctor / open / serve / update / uninstall）
- 安装核心库 / 传统脚本：`scripts/install.mjs`
