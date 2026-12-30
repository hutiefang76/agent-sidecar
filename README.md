# AgentSidecar（边车台）— 原生 AI App 的多模型 CLI 子 Agent 委派与可观测工作台

> **AgentSidecar**（`agent-sidecar`，中文昵称「边车台」）是给原生 AI App（Antigravity / Codex / Claude Code / DeepSeek Harness / Reasonix …）加装的 **MCP 侧车（sidecar）**：主 AI 继续用你正在用的 App 与模型，重复、批量的编码 / 检索 / 测试工作下沉给更便宜的官方 CLI 子 Agent；1% ~ 80% 省流路由、两层直派 / 三层 Boss 自适应 DAG、四层真门禁与防伪门禁测评、精准根因诊断与活跃焦点灰化、独立只读审核，全部在本地环回里运行。
>
> 当前版本：**v2.4.0** · 许可证：[MIT](./LICENSE) · 运行要求：**Node.js >= 20**

## 📸 实机界面预览

![AgentSidecar 工作台动态 DAG 与四层门禁](docs/screenshots/workbench-dag.png)

![AgentSidecar 总控两栏与本机 CLI 矩阵](docs/screenshots/global-console.png)

## 为什么不另起炉灶？

| 常见做法 | AgentSidecar 的选择 |
| --- | --- |
| 再做一个聊天客户端 / 套壳 UI | **不替代** Antigravity、Codex、Claude Code：只作为它们的 MCP 侧车，界面就长在你正在用的 App 里 |
| 把会话迁到新平台 | **不迁移会话**：宿主会话保持原样，AgentSidecar 只读取压缩摘要与 Token 增量做观测 |
| 让你学习一套复杂的 Skills / 工作流 | **不用复杂 Skill**：装好即用，常驻规则只有几条 ≤ 18 行的定向协作约束 |
| 封装各家 API Key / 自建代理 | **全部直连官方 CLI**（Codex CLI、Claude Code、Gemini CLI、dsh、Reasonix、OpenCode…），复用你已登录的官方客户端 |
| 云端调度 / 上报遥测 | **100% 本地**：HTTP + SSE 只监听 `127.0.0.1`，数据落在本机用户目录，Token 不落盘、不外发 |

## 🤖 丢给你的 AI，10 秒零编译极速安装

把下面这段直接复制给 Antigravity / Codex / Claude Code / DeepSeek / Reasonix 里的 AI：

```text
请帮我安装 AgentSidecar（agent-sidecar），严格按以下 2 步执行；不要读源码，不要运行 npm install / npm ci / npm run build：
1) 下载并解压预编译包（已内置单文件构建产物，0 依赖）：
   curl -fsSL -o agent-sidecar-prebuilt.tar.gz https://github.com/hutiefang76/agent-sidecar/releases/latest/download/agent-sidecar-prebuilt.tar.gz
   mkdir -p agent-sidecar && tar -xzf agent-sidecar-prebuilt.tar.gz -C agent-sidecar && cd agent-sidecar
2) 安装并全面体检：
   node bin/agent-sidecar.mjs install --auto
   node bin/agent-sidecar.mjs doctor
如需保留我现有的全局 AGENTS.md（例如 Maestro 等协作规则），请把第 2 步改为 `node bin/agent-sidecar.mjs install --auto --no-rules`（或 `node bin/agent-sidecar.mjs install --mcp-only`）。
全程不要提权，不要手动修改 Antigravity 的 config.json；已存在的 Codex / Claude Code 配置会先自动备份再写入。完成后向我汇报 doctor 输出与生效步骤。
```

> AI 只需 2 步：解压预编译包 → 安装 + 体检。**无需 `npm ci`、无需 `npm run build`**：包内 `dist/server.mjs` 与 `dist/hook.mjs` 已单文件打包、`dist/index.html` 已单文件内联，用户侧 **0 次 `npm install`、0 次编译**，5 秒装完。

## ⚡ 5 秒命令行极速安装（无需 `npm install` / 无需编译）

### macOS / Linux

```bash
# 1) 下载并解压预编译包（0 依赖，无 src/、ui/、tests/、node_modules/）
curl -fsSL -o agent-sidecar-prebuilt.tar.gz \
  https://github.com/hutiefang76/agent-sidecar/releases/latest/download/agent-sidecar-prebuilt.tar.gz
mkdir -p agent-sidecar && tar -xzf agent-sidecar-prebuilt.tar.gz -C agent-sidecar
cd agent-sidecar

# 2) 安装 + 体检（--auto 自动探测本机宿主并安全接入；自动备份 + 原子写入）
node bin/agent-sidecar.mjs install --auto
node bin/agent-sidecar.mjs doctor

# 想保留你现有的全局 AGENTS.md（如 Maestro 等协作规则）时使用：
node bin/agent-sidecar.mjs install --auto --no-rules   # 或：node bin/agent-sidecar.mjs install --mcp-only
```

### Windows（PowerShell）

```powershell
curl.exe -fsSL -o agent-sidecar-prebuilt.tar.gz https://github.com/hutiefang76/agent-sidecar/releases/latest/download/agent-sidecar-prebuilt.tar.gz
mkdir agent-sidecar | Out-Null
tar -xzf agent-sidecar-prebuilt.tar.gz -C agent-sidecar
cd agent-sidecar
node bin/agent-sidecar.mjs install --auto
node bin/agent-sidecar.mjs doctor
```

> - **无需 `npm ci`、无需 `npm run build`**：预编译包不包含 `node_modules/`、`src/`、`ui/`、`tests/`、`.workflow/`。
> - macOS / Linux 安装时会自动为 `bin/agent-sidecar.mjs` 补可执行权限（`chmod 755`），并尝试创建 `~/.local/bin/agent-sidecar` 软链（失败不阻断安装，只打印清晰路径提示）。
> - 完整细节见 [INSTALL.md](./INSTALL.md)。

### 其他安装方式（可选）

```bash
# 通过 npm 全局安装（仍可用）
npx agent-sidecar install --auto
npx agent-sidecar doctor
npx agent-sidecar open

# 从源码仓库安装（开发者）
npm ci
npm run build
node bin/agent-sidecar.mjs install --auto
npm run pack:prebuilt   # 生成 release/agent-sidecar-v2.4.0-prebuilt.tar.gz 预编译包（发布用）
```

更多子命令：

```bash
node bin/agent-sidecar.mjs open --codex   # 打开 Codex 常驻跟随视图（?host=codex&follow=1）
node bin/agent-sidecar.mjs serve          # 前台启动 dist/server.mjs（透传参数）
node bin/agent-sidecar.mjs update         # 一键原地热升级到 GitHub 最新 Release
node bin/agent-sidecar.mjs uninstall      # 打印安全卸载与清理指南
node bin/agent-sidecar.mjs --help         # 全部命令与参数
```

## ⚡ 3 秒一键原地热升级（`agent-sidecar update`）

已经装好 v2.4.0 之前的版本？一条命令原地热升级，无需重新下载解压或编译：

```bash
agent-sidecar update            # 或：node bin/agent-sidecar.mjs update
agent-sidecar update --check    # 只读查询远程最新版本并与本地比对（不改任何文件）
agent-sidecar update --no-rules # 刷新宿主安装时不覆盖你已有的 AGENTS.md 规则
agent-sidecar update --force    # 忽略「存在运行中子 Agent」保护，强制升级（谨慎使用）
```

- **安全白名单**：仅以 `https:` 从 `github.com` / `api.github.com` / `objects.githubusercontent.com` / `release-assets.githubusercontent.com` / `codeload.github.com` 下载预编译包，其它域名一律拒绝；`--repo <owner/repo>` 默认 `hutiefang76/agent-sidecar` 并做严格格式校验。
- **运行态保护**：默认检测本地 3777 看板与运行中的本地子 Agent，有在途任务时安全阻断并提示；`--force` 才强制继续。
- **只覆盖运行文件**：仅原地更新 `dist/`、`bin/`、`scripts/`、`plugin/`、`package.json`、`README.md`、`INSTALL.md`、`docs/ARCHITECTURE.md`、`LICENSE`，**绝不触碰你的数据目录、配置或源码 `src/`、`ui/`**；随后自动刷新已安装的 Antigravity 插件，并平滑刷新已配置的 Codex 接入（可透传 `--no-rules`）。
- 升级完成后按「生效提示」操作：工作台界面重开面板即生效，MCP 服务端刷新 / 重连生效，规则与钩子新开对话生效。

## 🧩 多宿主使用指南

### 1. Antigravity（原生右侧栏 MCP App）

1. 运行 `npx agent-sidecar install`：插件复制到 `~/.gemini/config/plugins/agent-sidecar/`（用户目录，零管理员权限，不改 Antigravity 的 `config.json`）；
2. 重启 / 重载 Antigravity，新开对话，让 AI 调用 `workbench_open`（或直接说“用 AgentSidecar ratio-10 帮我完成当前任务”）；
3. 右侧出现 **AgentSidecar** 面板即接入成功：两层直派 / 三层 Boss 自适应 DAG、子 Agent 直聊、链路测评、内部老大都在里面。

### 2. Codex 桌面端（常驻自动跟随）

1. 运行 `npx agent-sidecar install --codex-apply --codex-rules-apply`：
   - 自动备份并写入 `[mcp_servers.agent_sidecar]`（优先 `CODEX_HOME`，其次 `~/.codex/config.toml`）；
   - 以幂等围栏块写入精简静态协作规则（`$CODEX_HOME/AGENTS.md`，保留你原有的其他规则）；若想完全不改写 `AGENTS.md`（保留现有 Maestro 等规则），改用 `install --auto --no-rules` 或 `install --mcp-only`；
2. 在 Codex 桌面端右侧内置浏览器「新标签页 → 页面」贴入：

   ```text
   http://127.0.0.1:3777/?host=codex&follow=1
   ```

   即可常驻并自动跟随当前流水线；
3. 也可由 AI 在 `pipeline_create` 后调用 `workbench_open(conversationId)`：Codex 桌面端若尚无看板在线会返回上述链接并提示用右侧内置浏览器/页面标签打开，不另开外部系统浏览器；
4. 也可以 `npx agent-sidecar open --codex` 一键拉起服务并打开该页面。

### 3. DeepSeek Harness（`dsh`）/ Reasonix（作为主 AI 反向调用）

把 AgentSidecar 的 MCP Server 接入 DeepSeek Harness / Reasonix 后，主 AI 可以通过 MCP **反向调用** Codex / Claude / Gemini 等官方 CLI 子 Agent：

```bash
npx agent-sidecar install --dsh   # 打印可直接粘贴的 mcpServers 配置片段
```

```json
{
  "mcpServers": {
    "agent_sidecar": {
      "command": "node",
      "args": ["<插件目录>/bin/server.mjs", "--data-dir=<共享数据目录>"]
    }
  }
}
```

## 🧭 5 套可选工作流谱系与启动公示

`pipeline_create` 时主 AI 会按任务规模从 5 套工作流谱系中**自主选型**，并**主动向用户一句话简短公示**所选谱系与理由：

| 谱系 ID | 适用场景 | 默认形态 |
| --- | --- | --- |
| `quick-fix` | 1~2 文件精准小改、单点缺陷修复 | 单路执行 + 轻量验证 |
| `standard-dev` | 常规多文件开发 / 缺陷闭环 | 规划 → 编码 → 测试 → 独立只读审核 → 打回修复 |
| `parallel-swarm` | 多文件、多子任务可并行拆分 | 拆分并行派发 → 汇总验收 |
| `race-compare` | 高不确定、多方案对比择优 | 多路赛马实现 → 独立审核对比择优 |
| `audit-only` | 只读审查、风险与测试缺口排查 | 只读审核，不改码 |

- **不抢占现有工作流 / Maestro / 全局规则**：仅在用户明确要求使用 AgentSidecar，或进入多文件扫描、批量改码、并行独立审核等可委派任务时启用；纯问答、方案讨论、1~2 文件精准小改不启用。
- **启动公示规范**：创建流水线时主动向用户一句话说明所选谱系与理由（例如：「本次采用 `standard-dev`：涉及 3 个文件，走规划 → 编码 → 测试 → 只读审核闭环」）。
- **不偏向单一模型**：子 Agent 按当前配置路由到本机已接入的官方 CLI 适配器（`reasonix` / `dsh` / `claude` 等）；严禁在 Codex 内再嵌套调 `codex`。
- **只装 MCP、不改全局规则**：安装时加 `--no-rules` 或使用 `--mcp-only`（等价于 `--auto --no-rules`），即可保留你现有的工作流 / Maestro 等协作规则。

## 🖥️ Codex 优先内置右侧浏览器打开看板（SSE 在线防重）

- `pipeline_create` 后，所有宿主都会顺手调用一次 `workbench_open(conversationId)` 绑定当前会话看板；
- **Codex 桌面端**若尚无看板在线（SSE 在线数为 0），默认**不再自动弹出外部系统浏览器**，而是返回清晰指引：**优先用 Codex 桌面端右侧内置浏览器/页面标签打开 `http://127.0.0.1:3777/?host=codex&follow=1`**（不要只停留在对话内嵌小窗，也无需另开外部系统浏览器），自动聚焦该宿主下最新活跃流水线；
- 已有看板页面在线（SSE 有活跃连接）时**只自动同步切换当前会话，不重复打开新页签**；
- 纯终端无内置浏览器的 Codex CLI 场景可显式传 `openInBrowser: true` 拉起系统默认浏览器；也可手动 `node bin/agent-sidecar.mjs open --codex` 一键拉起服务并打开跟随页。

## ✨ 核心特性一览

- **两层直派 / 三层 Boss 自适应 DAG（Live DAG）**：仅当真实激活内部 Boss 时才生成三层结构，否则保持「外部主 → 子 Agent / 门禁」两层直派；`external_host → internal_boss → agent / gate / report_*` 只画真正发生的节点与语义边（派发 / 自动续跑·重试 / 打回修复 / 汇报主 AI / 完成收口），前端纯函数拓扑分层自动布局。
- **四层真门禁与防伪门禁测评（Four-Tier Gates & Anti-Fake Evaluation）**：门禁按 `build` / `regression` / `functional` / `check` 四层分层；0-Token 测评内置防伪门禁校验，有实质代码改动却只跑构建/基础检查会被明确告警与扣分，绝不把「编译通过」当成任务完成。
- **精准根因诊断与活跃焦点灰化**：失败诊断按 `step_limit / lock_conflict / auth_missing / timeout / rate_limit / cli_args / unknown` 归类并给出可执行建议；DAG 中活跃运行节点保持高亮聚焦，非活跃/已完成路径自动灰化，当前执行焦点始终清晰。
- **动态 CLI 探测与安装提示**：`adapters_status` 与 `agent-sidecar doctor` 实时探测 `codex / claude / gemini / dsh / reasonix / opencode / pi`，已安装给出真实路径，未安装直接打印官方安装命令。
- **1% ~ 80% 省流路由（Ratio Router）**：7 个档位（`ratio-1` … `ratio-80` + `mix-cheap-exec-strong-review`）按阶段把 `plan / implement / repair / test / review` 分给不同成本层级模型，运行中可随时热切换。
- **0-Token 门禁与独立只读审核（Zero-Token Gate & Read-Only Review）**：`pipeline_run_gate` / `pipeline_run_loop` 把编译、单测与修复循环收口在 0 主 AI Token 的闭环内；门禁按 `build` / `regression` / `functional` / `check` 分层，**代码改动严禁仅凭 `build` / `compile` 宣称完成，必须包含「构建检查（`build`）+ 历史回归（`regression`）+ 必要的功能/实机验收（`functional`）+ 独立只读审核」**；DAG 中 Agent → 门禁连线标注「验证」，0-Token 测评对缺回归/功能验收的改动触发防伪门禁告警与扣分；`read-only` 审核角色独立把关，重试耗尽只汇报、不擅自切强模型。
- **100% 本地环回安全（Localhost-Only）**：HTTP + SSE 只监听 `127.0.0.1`，Host 头防 DNS Rebinding + 同源 Token 鉴权，固定端口 `3777` 单例复用；所有配置只写用户目录，自动备份 + 原子写入。

## 省流档位速查表

| 档位 `profileId` | 目标强模型占比 | 说明 |
| --- | --- | --- |
| `ratio-1` | 1% | 极致托管：全链路下沉便宜子 Agent |
| `ratio-10`（默认） | 10% | 极致省流：主 AI 只做拆解与终审 |
| `ratio-20` | 20% | 省流稳健：关键审核交给强模型 |
| `ratio-30` | 30% | 核心把关：设计与修错审核用强模型 |
| `ratio-60` | 60% | 强模型主力 |
| `ratio-80` | 80% | 高难攻坚 |
| `mix-cheap-exec-strong-review` | 25% | 便宜执行 + 贵审核混搭 |

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [INSTALL.md](./INSTALL.md) | 零权限安装、各宿主接入、分级热升级与卸载手册 |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 架构设计、MCP 工具与 HTTP 契约、安全红线 |
| [plugin/skills/sidecar/SKILL.md](./plugin/skills/sidecar/SKILL.md) | AI 操作手册（MCP 工具调用范式与会话隔离） |

## 目录结构

```text
bin/agent-sidecar.mjs   # 统一跨平台 CLI（install / doctor / open / serve / update / uninstall）
scripts/install.mjs     # 共享安装核心库与传统脚本入口（node scripts/install.mjs）
scripts/pack-prebuilt.mjs  # 零依赖预编译打包脚本（npm run pack:prebuilt → release/*.tar.gz）
plugin/                 # Antigravity 插件清单、常驻规则与 sidecar Skill
dist/                   # 构建产物（server.mjs / hook.mjs 单文件打包，index.html 单文件内联）
release/                # 预编译发行包输出目录（已 gitignore）
src/                    # TypeScript 源码（编排内核 / 适配器 / MCP Server / HTTP + SSE）
ui/                     # 侧栏工作台与总控前端（React 单文件构建；ui/console/ 为总控 Tab 子模块）
docs/ARCHITECTURE.md    # 权威架构与契约
INSTALL.md              # 安装 / 升级 / 卸载手册
```

## 开发与验证

```bash
npm install
npm run typecheck   # TypeScript 严格模式检查
npm test            # node:test 全量单测
npm run build       # 构建 dist/index.html、dist/server.mjs、dist/hook.mjs
npm run pack:prebuilt  # 打包最小运行集：release/agent-sidecar-v2.4.0-prebuilt.tar.gz（发布用）
npm run doctor      # 本地体检（agent-sidecar doctor）
npm run web         # 启动 / 复用固定端口单例 Web 工作台
```

## 许可证

[MIT](./LICENSE)
