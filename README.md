# AgentSidecar（边车台）— 原生 AI App 的多模型 CLI 子 Agent 委派与可观测工作台

> **AgentSidecar**（`agent-sidecar`，中文昵称「边车台」）是给原生 AI App（Antigravity / Codex / Claude Code / DeepSeek Harness / Reasonix …）加装的 **MCP 侧车（sidecar）**：主 AI 继续用你正在用的 App 与模型，重复、批量的编码 / 检索 / 测试工作下沉给更便宜的官方 CLI 子 Agent；1% ~ 80% 省流路由、三层实时 DAG、0-Token 门禁、独立只读审核，全部在本地环回里运行。
>
> 当前版本：**v2.0.0** · 许可证：[MIT](./LICENSE) · 运行要求：**Node.js >= 20**

## 为什么不另起炉灶？

| 常见做法 | AgentSidecar 的选择 |
| --- | --- |
| 再做一个聊天客户端 / 套壳 UI | **不替代** Antigravity、Codex、Claude Code：只作为它们的 MCP 侧车，界面就长在你正在用的 App 里 |
| 把会话迁到新平台 | **不迁移会话**：宿主会话保持原样，AgentSidecar 只读取压缩摘要与 Token 增量做观测 |
| 让你学习一套复杂的 Skills / 工作流 | **不用复杂 Skill**：装好即用，常驻规则只有几条 ≤ 18 行的定向协作约束 |
| 封装各家 API Key / 自建代理 | **全部直连官方 CLI**（Codex CLI、Claude Code、Gemini CLI、dsh、Reasonix、OpenCode…），复用你已登录的官方客户端 |
| 云端调度 / 上报遥测 | **100% 本地**：HTTP + SSE 只监听 `127.0.0.1`，数据落在本机用户目录，Token 不落盘、不外发 |

## 🤖 丢给你的 AI，10 秒全自动装好

把下面这段直接复制给 Antigravity / Codex / Claude Code / DeepSeek 里的 AI：

```text
请帮我安装并配置 AgentSidecar（agent-sidecar）：
1) 运行 `npx agent-sidecar install --auto`（若在本仓库内则运行 `node bin/agent-sidecar.mjs install --auto`）；
2) 运行 `npx agent-sidecar doctor` 做一次全面体检；
3) 运行 `npx agent-sidecar open` 打开本地工作台 http://127.0.0.1:3777。
全程不要提权，不要手动修改 Antigravity 的 config.json；任何已存在的 Codex / Claude Code 配置请先备份再写入。完成后向我汇报 doctor 输出与生效步骤。
```

> AI 只需要运行 3 条命令：安装、体检、打开。`--auto` 会自动探测本机宿主并安全接入（自动备份 + 原子写入）。

## ⚡ 30 秒命令行安装

```bash
# 安装：把 Antigravity 插件装到用户目录；--auto 同时安全接入已检测到的 Codex / Claude Code 等宿主
npx agent-sidecar install --auto

# 全面体检：Node 版本、构建产物、插件状态、宿主接入、本机 CLI 矩阵、本地健康检查
npx agent-sidecar doctor

# 拉起或复用 http://127.0.0.1:3777，并用默认浏览器打开
npx agent-sidecar open
```

从源码仓库安装：

```bash
npm install
npm run build
node bin/agent-sidecar.mjs install --auto
```

更多子命令：

```bash
npx agent-sidecar open --codex   # 直接打开 Codex 常驻跟随视图（?host=codex&follow=1）
npx agent-sidecar serve          # 前台启动 dist/server.mjs（透传参数）
npx agent-sidecar uninstall      # 打印安全卸载与清理指南
npx agent-sidecar --help         # 全部命令与参数
```

## 🧩 多宿主使用指南

### 1. Antigravity（原生右侧栏 MCP App）

1. 运行 `npx agent-sidecar install`：插件复制到 `~/.gemini/config/plugins/agent-sidecar/`（用户目录，零管理员权限，不改 Antigravity 的 `config.json`）；
2. 重启 / 重载 Antigravity，新开对话，让 AI 调用 `workbench_open`（或直接说“用 AgentSidecar ratio-10 帮我完成当前任务”）；
3. 右侧出现 **AgentSidecar** 面板即接入成功：三层实时 DAG、子 Agent 直聊、链路测评、内部老大都在里面。

### 2. Codex 桌面端（常驻自动跟随）

1. 运行 `npx agent-sidecar install --codex-apply --codex-rules-apply`：
   - 自动备份并写入 `[mcp_servers.agent_sidecar]`（优先 `CODEX_HOME`，其次 `~/.codex/config.toml`）；
   - 以幂等围栏块写入精简静态协作规则（`$CODEX_HOME/AGENTS.md`，保留你原有的其他规则）；
2. 在 Codex 桌面端右侧「新标签页 → 页面」贴入：

   ```text
   http://127.0.0.1:3777/?host=codex&follow=1
   ```

   即可常驻并自动跟随当前流水线；
3. 也可以 `npx agent-sidecar open --codex` 一键拉起服务并打开该页面。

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

## ✨ 核心特性一览

- **三层实时 DAG（Live DAG）**：`external_host → internal_boss → agent / gate / report_*` 的真实运行图，只画真正发生的节点与语义边（派发 / 自动续跑·重试 / 打回修复 / 汇报主 AI / 完成收口），前端纯函数拓扑分层自动布局。
- **动态 CLI 探测与安装提示**：`adapters_status` 与 `agent-sidecar doctor` 实时探测 `codex / claude / gemini / dsh / reasonix / opencode / pi`，已安装给出真实路径，未安装直接打印官方安装命令。
- **1% ~ 80% 省流路由（Ratio Router）**：7 个档位（`ratio-1` … `ratio-80` + `mix-cheap-exec-strong-review`）按阶段把 `plan / implement / repair / test / review` 分给不同成本层级模型，运行中可随时热切换。
- **0-Token 门禁与独立只读审核（Zero-Token Gate & Read-Only Review）**：`pipeline_run_gate` / `pipeline_run_loop` 把编译、单测与修复循环收口在 0 主 AI Token 的闭环内；`read-only` 审核角色独立把关，重试耗尽只汇报、不擅自切强模型。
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
bin/agent-sidecar.mjs   # 统一跨平台 CLI（install / doctor / open / serve / uninstall）
scripts/install.mjs     # 共享安装核心库与传统脚本入口（node scripts/install.mjs）
plugin/                 # Antigravity 插件清单、常驻规则与 sidecar Skill
src/                    # TypeScript 源码（编排内核 / 适配器 / MCP Server / HTTP + SSE）
ui/                     # 侧栏工作台与总控前端（React 单文件构建）
docs/ARCHITECTURE.md    # 权威架构与契约
INSTALL.md              # 安装 / 升级 / 卸载手册
```

## 开发与验证

```bash
npm install
npm run typecheck   # TypeScript 严格模式检查
npm test            # node:test 全量单测
npm run build       # 构建 dist/index.html、dist/server.mjs、dist/hook.mjs
npm run doctor      # 本地体检（agent-sidecar doctor）
npm run web         # 启动 / 复用固定端口单例 Web 工作台
```

## 许可证

[MIT](./LICENSE)
