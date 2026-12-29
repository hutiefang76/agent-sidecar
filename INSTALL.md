# AgentSidecar（agent-sidecar）零权限安装、升级与卸载手册

> 唯一权威的安装、升级与卸载手册，人类与 AI 共读。
> **全程不需要管理员权限（不使用 sudo / 管理员终端），不修改 Antigravity 的 `config.json`。**
> 写入位置仅限用户目录：
> - Antigravity 插件：`~/.gemini/config/plugins/agent-sidecar/`（可用 `--plugin-dir` 或环境变量 `AGENT_SIDECAR_PLUGIN_DIR` 覆盖）；
> - 可选 Codex：`$CODEX_HOME/config.toml`（优先 `CODEX_HOME`，其次 `~/.codex/config.toml`）与 `$CODEX_HOME/AGENTS.md` 围栏规则块；
> - 可选 Claude Code：`~/.claude.json` 的 `mcpServers.agent_sidecar`。

## 给 AI 的零权限执行约束（先读）

- 只运行本文列出的命令；不要提权、不要使用管理员终端、不要改动系统级目录、不要删除仓库文件。
- 不要编辑 Antigravity 的 `config.json`；插件通过用户目录下的插件清单自动发现。
- 任何配置写入前都会自动备份为 `*.bak-<时间戳>-<随机串>`，再以同目录临时文件 + rename 原子写入；已存在同名段时幂等跳过。
- 若任意一步失败，保留完整错误输出并停止，不要猜测绕过。

## 30 秒命令行安装（推荐）

```bash
# 1) 安装 Antigravity 插件到用户目录；--auto 同时自动接入已检测到的 Codex / Claude Code 等宿主
npx agent-sidecar install --auto

# 2) 全面体检
npx agent-sidecar doctor

# 3) 拉起（或复用）固定端口 Web 工作台并在默认浏览器打开 http://127.0.0.1:3777
npx agent-sidecar open
```

从源码仓库安装（Windows PowerShell / CMD、macOS、Linux 通用）：

```bash
node -v              # 必须 >= v20
npm install
npm run build        # 生成 dist/server.mjs、dist/index.html、dist/hook.mjs
node bin/agent-sidecar.mjs install --auto
node bin/agent-sidecar.mjs doctor
```

> 传统脚本入口 `node scripts/install.mjs` 与 `node scripts/install.mjs --check` 保持 100% 兼容，内部与 `agent-sidecar` 共用同一套实现。

### `agent-sidecar install` 选项

| 选项 | 作用 |
| --- | --- |
| （无选项） | 安装 Antigravity 插件到 `~/.gemini/config/plugins/agent-sidecar/` |
| `--auto` | 安装插件，并自动探测本机宿主；对已检测到的 Codex / Claude Code 自动备份并安全写入配置，同时打印 DeepSeek Harness / Reasonix 接入片段 |
| `--codex` | 仅预览将写入 Codex 的 `[mcp_servers.agent_sidecar]` 与规则块（不写任何文件） |
| `--codex-apply` | 自动备份并原子写入 Codex `config.toml`（若只有旧版 `[mcp_servers.agent_pinhaofan]` 段则自动迁移） |
| `--codex-rules-apply` | 自动备份并原子写入 `$CODEX_HOME/AGENTS.md` 的精简协作规则围栏块（保留其他规则） |
| `--claude` | 安全写入 Claude Code `~/.claude.json` 的 `mcpServers.agent_sidecar`（无法解析 JSON 时拒绝写入并给出片段） |
| `--dsh` | 打印 DeepSeek Harness（`dsh`）/ Reasonix 的 MCP 接入配置片段 |
| `--plugin-dir <dir>` | 指定插件安装目录（默认 `~/.gemini/config/plugins/agent-sidecar`） |
| `--data-dir <dir>` | 指定共享数据目录（多宿主共享同一份流水线与配置） |

### 数据目录解析顺序

- Codex / 多宿主共享：`--data-dir` > `AGENT_SIDECAR_DATA_DIR`（兼容 `PINHAOFAN_DATA_DIR`）> 已存在的 `~/.gemini/antigravity/plugin_data/agent-sidecar` > 旧版 `~/.gemini/antigravity/plugin_data/agent-pinhaofan`；
- Web 工作台：`--data-dir` > `AGENT_SIDECAR_DATA_DIR`（兼容 `PINHAOFAN_DATA_DIR`）> 已存在的 Antigravity 共享目录 > 已存在的 `~/.agent-sidecar` > 旧版 `~/.agent-pinhaofan` > `~/.agent-sidecar`。

## 各宿主接入

### 1. Antigravity

1. 运行 `npx agent-sidecar install`（或 `node scripts/install.mjs`）；
2. 重载或重启 Antigravity，让它重新读取用户目录下的插件清单与 MCP 配置；
3. 新开一个对话，让 AI 调用 `workbench_open`（或发送：`打开 AgentSidecar 监控台并创建 ratio-10 流水线`）；
4. 右侧出现 **AgentSidecar** 监控面板（`aux_pane`）即接入成功。

### 2. Codex 桌面端 / Codex CLI

先只读预览，再安全写入：

```bash
npx agent-sidecar install --codex
npx agent-sidecar install --codex-apply
npx agent-sidecar install --codex-rules-apply
```

写入内容形如：

```toml
[mcp_servers.agent_sidecar]
command = "node"
args = ["<插件目录>/bin/server.mjs", "--host-kind=codex", "--data-dir=<共享数据目录>"]
```

- 已存在 `[mcp_servers.agent_sidecar]` 时幂等跳过（缺少 `--data-dir` 时会提示并自动补齐）；
- 仅存在旧版 `[mcp_servers.agent_pinhaofan]` 时，`--codex-apply` 会自动备份并原子迁移为 `[mcp_servers.agent_sidecar]`；
- 规则围栏块：`<!-- agent-pinhaofan:start --> ... <!-- agent-pinhaofan:end -->`（沿用历史标记以兼容升级，首次追加 / 二次跳过 / 旧块原地更新，块外原有规则 100% 保留）；
- 重启 Codex 或新开对话，确认 MCP 工具列表中出现 `agent_sidecar` 工具。

Codex 桌面端常驻视图：右侧「新标签页 → 页面」贴入

```text
http://127.0.0.1:3777/?host=codex&follow=1
```

或直接运行 `npx agent-sidecar open --codex`。

### 3. Claude Code

```bash
npx agent-sidecar install --claude
```

- 目标文件：`~/.claude.json`（用户级 MCP 配置），写入 `mcpServers.agent_sidecar`；
- 写入前自动备份为 `~/.claude.json.bak-<时间戳>-<随机串>`；
- 若 `~/.claude.json` 无法解析为 JSON 对象则拒绝写入并打印手动配置片段；
- 写入后重启 Claude Code 或新开会话，使用 `/mcp` 确认 `agent_sidecar` 已连接。

### 4. DeepSeek Harness（`dsh`）/ Reasonix（作为主 AI）

```bash
npx agent-sidecar install --dsh
```

将打印如下 MCP 配置片段，粘贴到宿主的 MCP 配置中（TOML 宿主按相同键值转换），即可让主 AI 通过 MCP 反向调用 Codex / Claude / Gemini 等 CLI 子 Agent：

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

## 其他 CLI 子命令

```bash
agent-sidecar doctor [--port 3777] [--plugin-dir <dir>]   # 全面体检（含未安装 CLI 的官方安装命令）
agent-sidecar open [--codex] [--port 3777] [--data-dir <dir>]
agent-sidecar serve [server 参数...]                      # 前台启动 dist/server.mjs
agent-sidecar uninstall                                   # 打印安全卸载与清理指南（不自动删文件）
agent-sidecar --help
agent-sidecar --version
```

- `doctor` 检查：Node 版本（>= 20）、构建产物（`dist/server.mjs`、`dist/index.html`、`dist/hook.mjs`）、Antigravity 插件安装状态、Codex / Claude Code 接入状态与规则块、`codex / claude / gemini / dsh / reasonix / opencode / pi` CLI 矩阵（未安装时打印官方安装命令）、`http://127.0.0.1:3777/api/health` 连通性。
- `open` 在服务未运行时以后台方式拉起 `--http-only --port=<port> --data-dir=<共享数据目录>`，等待健康检查通过后用默认浏览器打开（Windows `cmd /c start ""`、macOS `open`、Linux `xdg-open`，不使用 `shell: true`）。
- 兼容旧参数：`agent-sidecar --check`、`agent-sidecar web`、`agent-sidecar --codex-apply`、`agent-sidecar --codex-rules-apply` 等会自动转发给 `scripts/install.mjs`。

## 传统脚本入口（兼容）

```bash
node scripts/install.mjs                 # 安装 Antigravity 插件
node scripts/install.mjs --check         # 只读体检
node scripts/install.mjs --codex         # 预览 Codex 配置段（不写盘）
node scripts/install.mjs --codex-apply   # 备份并写入 Codex 配置
node scripts/install.mjs --codex-update  # 更新 / 迁移已存在的 Codex 配置段
node scripts/install.mjs --codex-rules   # 预览 Codex 协作规则块
node scripts/install.mjs --codex-rules-apply
node scripts/install.mjs web [--port 3777] [--data-dir <dir>]   # 固定端口单例 Web 工作台
```

- 环境变量：`AGENT_SIDECAR_PLUGIN_DIR`（兼容 `PINHAOFAN_PLUGIN_DIR`）、`CODEX_HOME`、`AGENT_SIDECAR_DATA_DIR`（兼容 `PINHAOFAN_DATA_DIR`）。
- 固定端口 Web 工作台 `http://127.0.0.1:3777` 启动前会探测 `GET /api/health`：已有同数据目录实例在运行时直接复用并退出 0；否则前台启动 `--http-only`，`Ctrl+C` 优雅退出；端口被其他程序占用时自动降级到随机端口，不阻塞 MCP 启动。

## 分级热升级与生效矩阵

> 本节是分级热升级与生效规则的唯一权威来源。升级通过 MCP 工具 `plugin_update_check` 从本机源码仓库执行：

```text
// 1) 默认仅检查差异（dryRun，不写任何文件）
plugin_update_check({ sourceRepoDir: "<本仓库绝对路径>" })

// 2) 确认后执行带运行态保护的本地升级
plugin_update_check({ sourceRepoDir: "<本仓库绝对路径>", applyLocal: true })

// 3) 确需忽略运行态保护强制升级时才传 force
plugin_update_check({ sourceRepoDir: "<本仓库绝对路径>", applyLocal: true, force: true })
```

### 运行态保护

- 升级前会统计全量运行中的本地子 Agent（`activeRunningCount`）。
- 只要 `activeRunningCount > 0`，默认安全阻断升级（`blockedByRunning`），不会覆盖正在使用的文件；请等待子 Agent 收尾后再升级，或显式传 `force: true`。
- 升级过程使用并发锁 `.upgrade.lock` 防止并发升级；每个文件以同目录临时文件 + rename 原子替换，写入前备份目标文件，写入失败时自动回滚已改动文件。

### 生效矩阵

| 变更文件 | 生效方式 |
| --- | --- |
| `bin/index.html` | **重开面板秒生效**：关闭并重新打开右侧面板（或刷新浏览器页面）即生效，无需重启 MCP 或 Antigravity；顶栏温和提示「发现新版 · 点此刷新」 |
| `bin/server.mjs`、`skills/**` | **热刷新 MCP**：调用 `RefreshMcpServers`（或重连 MCP Server）即生效 |
| `rules/AGENTS.md`、`$CODEX_HOME/AGENTS.md` 围栏块 | **新开对话生效**：规则只在新建对话时自动注入 |
| `plugin.json`、`mcp_config.json` | **重启 Antigravity**：重新加载插件清单与桌面端入口菜单 |

> 若一次升级命中多类文件，以要求最高的生效方式为准（例如同时变更 `bin/server.mjs` 与 `plugin.json` 时，热刷新后再重启一次 Antigravity）。

## 回滚 / 卸载（零权限）

```bash
npx agent-sidecar uninstall   # 打印完整清理指引（不会自动删除任何文件）
```

1. 删除 Antigravity 插件目录（默认 `~/.gemini/config/plugins/agent-sidecar/`；若使用 `--plugin-dir`，删除对应目录）：

```bash
# macOS / Linux
rm -rf ~/.gemini/config/plugins/agent-sidecar
```

```powershell
# Windows PowerShell
Remove-Item -Recurse -Force "$HOME\.gemini\config\plugins\agent-sidecar"
```

2. Codex：用安装时生成的 `config.toml.bak-<时间戳>-<随机串>` 备份还原，或手动删除 `[mcp_servers.agent_sidecar]`（及旧版 `[mcp_servers.agent_pinhaofan]`）整段；`$CODEX_HOME/AGENTS.md` 中仅删除 `<!-- agent-pinhaofan:start -->` 到 `<!-- agent-pinhaofan:end -->` 的围栏块，其他规则不受影响。
3. Claude Code：从 `~/.claude.json` 删除 `mcpServers.agent_sidecar`，或用 `.bak-*` 备份还原。
4. 数据目录（按需保留或清理）：`~/.agent-sidecar`（旧版 `~/.agent-pinhaofan`）与 `~/.gemini/antigravity/plugin_data/agent-sidecar`。
5. 若通过 npm 全局安装：`npm uninstall -g agent-sidecar`。

以上操作均不会影响 Antigravity 的 `config.json`。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| `Node.js 版本过低` | 安装或切换 Node.js >= 20 后重试 |
| `缺少构建产物` | 源码仓库先运行 `npm install && npm run build`，或直接 `npm run install:all`；npm 包请确认包含 `dist/` |
| `--plugin-dir 需要指定目录` | 补齐参数值，例如 `--plugin-dir "$HOME/.gemini/config/plugins/agent-sidecar"` |
| Codex 预览后想放弃 | 不要运行 `--codex-apply` 即可，`--codex` 不修改任何文件 |
| Codex 已存在旧版配置段 | 运行 `npx agent-sidecar install --codex-apply`（或 `node scripts/install.mjs --codex-update`）自动备份并迁移为 `[mcp_servers.agent_sidecar]` |
| Antigravity 看不到工具 | 重载或重启 IDE，确认插件目录下存在 `bin/server.mjs` 与 `plugin.json`，再运行 `npx agent-sidecar doctor` |
| `~/.claude.json` 解析失败 | 该文件不是合法 JSON；先修复它，再运行 `npx agent-sidecar install --claude`，或按打印的片段手动加入 |
| 升级提示仍有运行中的子 Agent | 等待子 Agent 收尾后再升级；确需强制时才传 `force: true` |
| 升级后新规则或菜单未出现 | 对照「分级热升级与生效矩阵」：`rules/AGENTS.md` 与 Codex 围栏块需新开对话，`plugin.json` / `mcp_config.json` 需重启 Antigravity，`bin/server.mjs` 需刷新 MCP |
| 浏览器打开 Web 工作台 | 运行 `npx agent-sidecar open` 后访问固定地址 `http://127.0.0.1:3777`（同数据目录已在运行时直接复用） |
| 顶栏出现「发现新版 vX.Y.Z · 点此刷新」 | 由你手动点击才切换新版（避免冲丢正在写的草稿）；Web 模式点击刷新页面，MCP 面板模式关闭并重开面板即可 |
| Codex 门禁率偏低 | 运行 `npx agent-sidecar install --codex-rules-apply` 同步定向静态协作规则（仅写入围栏块，保留原 AGENTS.md） |
| Web 端口 3777 被其他程序占用 | 服务自动降级随机端口并在启动日志打印实际地址，不会阻塞 MCP；可释放 3777 后重新 `npx agent-sidecar open` |
