# AgentSidecar（agent-sidecar）零权限安装、升级与卸载手册

> 唯一权威的安装、升级与卸载手册，人类与 AI 共读。
> **全程不需要管理员权限（不使用 sudo / 管理员终端），不修改 Antigravity 的 `config.json`。**
> 写入位置仅限用户目录：
> - Antigravity 插件：`~/.gemini/config/plugins/agent-sidecar/`（可用 `--plugin-dir` 或环境变量 `AGENT_SIDECAR_PLUGIN_DIR` 覆盖）；
> - 可选 Codex：`$CODEX_HOME/config.toml`（优先 `CODEX_HOME`，其次 `~/.codex/config.toml`）与 `$CODEX_HOME/AGENTS.md` 围栏规则块；
> - 可选 Claude Code：`~/.claude.json` 的 `mcpServers.agent_sidecar`。

## 给 AI 的零权限执行约束（先读）

- 优先按本文「⚡ 5 秒极速安装」的确定性 2 步执行（下载预编译包 → 解压 → `node bin/agent-sidecar.mjs install --auto` → `doctor`）；**不要读源码，不要运行 `npm install` / `npm ci` / `npm run build`**（预编译包已内置全部构建产物，0 依赖、0 编译）。
- 只运行本文列出的命令；不要提权、不要使用管理员终端、不要改动系统级目录、不要删除仓库文件。
- 不要编辑 Antigravity 的 `config.json`；插件通过用户目录下的插件清单自动发现。
- 任何配置写入前都会自动备份为 `*.bak-<时间戳>-<随机串>`，再以同目录临时文件 + rename 原子写入；已存在同名段时幂等跳过。
- 不想改写用户全局 `AGENTS.md`（如已有 Maestro 等协作规则）时，安装时加 `--no-rules` 或直接使用 `--mcp-only`（等价于 `--auto --no-rules`）。
- 若任意一步失败，保留完整错误输出并停止，不要猜测绕过。

## ⚡ 5 秒极速安装（推荐，无需 `npm install` / 无需编译）

预编译包 `agent-sidecar-prebuilt.tar.gz` 只包含运行所需的最小文件集（`bin/agent-sidecar.mjs`、`dist/server.mjs`、`dist/index.html`、`dist/hook.mjs`、`scripts/install.mjs`、`plugin/`、`package.json`、`README.md`、`INSTALL.md`、`LICENSE`），**不包含 `node_modules/`、`src/`、`ui/`、`tests/`、`.workflow/`**：`dist/server.mjs` 与 `dist/hook.mjs` 已单文件打包，`dist/index.html` 已单文件内联，解压即可运行。

### 确定性 2 步命令（macOS / Linux）

```bash
# 1) 下载并解压预编译包
curl -fsSL -o agent-sidecar-prebuilt.tar.gz \
  https://github.com/hutiefang76/agent-sidecar/releases/latest/download/agent-sidecar-prebuilt.tar.gz
mkdir -p agent-sidecar && tar -xzf agent-sidecar-prebuilt.tar.gz -C agent-sidecar
cd agent-sidecar

# 2) 安装 + 全面体检
node bin/agent-sidecar.mjs install --auto
node bin/agent-sidecar.mjs doctor

# 想保留你现有的全局 AGENTS.md（如 Maestro 等协作规则）时：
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

> - **无需 `npm ci`、无需 `npm run build`**：解压后直接运行 `node bin/agent-sidecar.mjs ...`。
> - macOS / Linux 安装时会自动为 `bin/agent-sidecar.mjs` 补可执行权限（`chmod 755`），并尝试在 `~/.local/bin/agent-sidecar` 创建指向它的符号链接（失败不阻断安装，会清晰打印路径提示；若 `~/.local/bin` 不在 PATH，执行 `export PATH="$HOME/.local/bin:$PATH"`）。
> - 安装完成后可选 `node bin/agent-sidecar.mjs open` 拉起（或复用）固定端口 Web 工作台 http://127.0.0.1:3777。

### 其他安装方式（可选）

```bash
# 通过 npm 全局安装
npx agent-sidecar install --auto
npx agent-sidecar doctor
npx agent-sidecar open

# 从源码仓库安装（开发者，Windows PowerShell / CMD、macOS、Linux 通用）
node -v              # 必须 >= v20
npm ci
npm run build        # 生成 dist/server.mjs、dist/index.html、dist/hook.mjs
node bin/agent-sidecar.mjs install --auto
node bin/agent-sidecar.mjs doctor
```

> 传统脚本入口 `node scripts/install.mjs` 与 `node scripts/install.mjs --check` 保持 100% 兼容，内部与 `agent-sidecar` 共用同一套实现。

## ⚡ 3 秒一键原地热升级（`agent-sidecar update`）

已安装过 AgentSidecar，想升级到最新版本时，一条命令原地热升级（预编译包，零编译、零依赖）：

```bash
agent-sidecar update            # 或：node bin/agent-sidecar.mjs update
agent-sidecar update --check    # 只读查询远程最新版本并与本地比对（不改任何文件）
agent-sidecar update --no-rules # 刷新宿主安装时不覆盖你已有的 AGENTS.md 规则
agent-sidecar update --force    # 忽略「存在运行中子 Agent」保护，强制升级（谨慎使用）
agent-sidecar update --repo <owner/repo>   # 指定 GitHub 仓库（默认 hutiefang76/agent-sidecar）
agent-sidecar update --help     # 查看 update 子命令完整用法
```

| 选项 | 作用 |
| --- | --- |
| （无选项） | 查询 GitHub Latest Release，原地热升级到最新版本 |
| `--check` | 只读查询远程最新版本并与本地比对，不修改任何文件 |
| `--force` | 忽略「存在运行中子 Agent」保护强制升级（默认检测到运行中本地子 Agent 会安全阻断） |
| `--no-rules` | 刷新宿主安装时不覆盖你已有的 `AGENTS.md` 规则（跳过 Codex 规则围栏写入） |
| `--repo <owner/repo>` | 指定 GitHub 仓库（默认 `hutiefang76/agent-sidecar`，严格校验 `owner/repo` 格式防注入） |
| `--port <n>` / `--plugin-dir <dir>` / `--data-dir <dir>` | 覆盖端口 / 插件目录 / 数据目录（用于健康探测与运行态检测） |

- **严格下载白名单**：仅允许 `https:` 且 hostname 命中 `github.com`、`api.github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`codeload.github.com`，其余域名一律拒绝；
- **只覆盖运行文件**：仅原地覆盖 `dist/`、`bin/`、`scripts/`、`plugin/`、`package.json`、`README.md`、`INSTALL.md`、`docs/ARCHITECTURE.md`、`LICENSE`（逐文件原子替换），**绝不触碰用户数据目录、配置或源码 `src/`、`ui/`**；在开发源码仓内执行时仅安全同步运行产物 `dist/` 并给出清晰提示；
- **自动刷新宿主**：升级后自动刷新已安装的 Antigravity 插件；如已配置 Codex（`config.toml` 含 `[mcp_servers.agent_sidecar]`）则平滑刷新 MCP 配置，并按 `--no-rules` 决定是否刷新 `AGENTS.md` 规则围栏块；
- 解压与校验：下载到系统临时目录后调用系统 `tar -xzf`（`shell: false`），校验 `dist/server.mjs`、`dist/index.html`、`bin/agent-sidecar.mjs`、`package.json` 完整存在才开始覆盖。

### `agent-sidecar install` 选项

| 选项 | 作用 |
| --- | --- |
| （无选项） | 安装 Antigravity 插件到 `~/.gemini/config/plugins/agent-sidecar/` |
| `--auto` | 安装插件，并自动探测本机宿主；对已检测到的 Codex / Claude Code 自动备份并安全写入配置、写入 Codex 精简协作规则围栏块，同时打印 DeepSeek Harness / Reasonix 接入片段 |
| `--no-rules` | 与 `--auto` / `--codex-apply` 组合时跳过协作规则写入，不改写用户全局 `AGENTS.md`（保留现有工作流 / Maestro 等规则） |
| `--mcp-only` | 等价于 `--auto --no-rules`：只安装插件与 MCP 接入，不改写 `AGENTS.md` |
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

Codex 桌面端常驻视图：右侧内置浏览器「新标签页 → 页面」贴入

```text
http://127.0.0.1:3777/?host=codex&follow=1
```

或直接运行 `npx agent-sidecar open --codex`。

#### Codex 优先内置右侧浏览器打开看板（SSE 在线防重）

- `pipeline_create` 后，所有宿主都会顺手调用一次 `workbench_open(conversationId)` 绑定当前会话看板；
- Codex 桌面端在检测到 0 个看板页面在线（SSE 在线数为 0）时，默认不再自动弹出外部系统浏览器，而是返回指引：优先用 Codex 右侧内置浏览器/页面标签打开 `http://127.0.0.1:3777/?host=codex&follow=1`（不另开外部系统浏览器）；
- 已有看板页面在线（SSE 有活跃连接）时只自动同步切换当前会话，**不重复打开新页签**；
- 纯终端无内置浏览器的 Codex CLI 场景可显式传 `openInBrowser: true` 拉起系统默认浏览器；
- 如不想让主 AI 改写 `$CODEX_HOME/AGENTS.md`，安装时使用 `--no-rules` 或 `--mcp-only`（保留你已有的 Maestro 等协作规则）。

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
agent-sidecar update [--check] [--force] [--no-rules] [--repo <owner/repo>]   # 一键原地热升级到最新 Release
agent-sidecar uninstall                                   # 打印安全卸载与清理指南（不自动删文件）
agent-sidecar --help
agent-sidecar --version
```

- `doctor` 检查：Node 版本（>= 20）、构建产物（`dist/server.mjs`、`dist/index.html`、`dist/hook.mjs`）、Antigravity 插件安装状态、Codex / Claude Code 接入状态与规则块、`codex / claude / gemini / dsh / reasonix / opencode / pi` CLI 矩阵（未安装时打印官方安装命令）、`http://127.0.0.1:3777/api/health` 连通性。
- `open` 在服务未运行时以后台方式拉起 `--http-only --port=<port> --data-dir=<共享数据目录>`，等待健康检查通过后用默认浏览器打开（Windows `cmd /c start ""`、macOS `open`、Linux `xdg-open`，不使用 `shell: true`）。
- 兼容旧参数：`agent-sidecar --check`、`agent-sidecar web`、`agent-sidecar --codex-apply`、`agent-sidecar --codex-rules-apply` 等会自动转发给 `scripts/install.mjs`。

## 5 套可选工作流谱系与启动公示

`pipeline_create` 时主 AI 会按任务规模从 5 套工作流谱系中自主选型，并主动向用户一句话简短公示所选谱系与理由：

| 谱系 ID | 适用场景 | 默认形态 |
| --- | --- | --- |
| `quick-fix` | 1~2 文件精准小改、单点缺陷修复 | 单路执行 + 轻量验证 |
| `standard-dev` | 常规多文件开发 / 缺陷闭环 | 规划 → 编码 → 测试 → 独立只读审核 → 打回修复 |
| `parallel-swarm` | 多文件、多子任务可并行拆分 | 拆分并行派发 → 汇总验收 |
| `race-compare` | 高不确定、多方案对比择优 | 多路赛马实现 → 独立审核对比择优 |
| `audit-only` | 只读审查、风险与测试缺口排查 | 只读审核，不改码 |

- 不抢占用户现有的工作流 / Maestro / 全局规则；仅在用户要求使用 AgentSidecar，或进入多文件扫描 / 批量改码 / 并行审核等可委派任务时启用；纯问答、方案讨论、1~2 文件精准小改不启用。
- 启动时必须向用户一句话公示所选谱系与理由（例如：「本次采用 `standard-dev`：涉及 3 个文件，走规划 → 编码 → 测试 → 只读审核闭环」）。
- 子 Agent 按当前配置路由到本机已接入的官方 CLI 适配器（`reasonix` / `dsh` / `claude` 等），不偏向单一模型。

## 预编译包打包（维护者）

```bash
npm run build            # 生成 dist/server.mjs、dist/index.html、dist/hook.mjs
npm run pack:prebuilt    # 等价于 node scripts/pack-prebuilt.mjs
```

- 打包前会校验 `dist/server.mjs`、`dist/index.html`、`dist/hook.mjs` 已构建就绪；
- 使用系统 `tar` 命令（`shell: false`，Windows 10+ / macOS / Linux 通用），把白名单最小文件集打成 `release/agent-sidecar-v<version>-prebuilt.tar.gz`；
- 归档**不包含** `node_modules/`、`src/`、`ui/`、`tests/`、`.workflow/`；`release/` 已在 `.gitignore` 中忽略。

## 传统脚本入口（兼容）

```bash
node scripts/install.mjs                 # 安装 Antigravity 插件
node scripts/install.mjs --check         # 只读体检
node scripts/install.mjs --codex         # 预览 Codex 配置段（不写盘）
node scripts/install.mjs --codex-apply   # 备份并写入 Codex 配置
node scripts/install.mjs --codex-update  # 更新 / 迁移已存在的 Codex 配置段
node scripts/install.mjs --codex-rules   # 预览 Codex 协作规则块
node scripts/install.mjs --codex-rules-apply
node scripts/install.mjs --codex-rules-apply --no-rules   # 跳过规则写入（不改写全局 AGENTS.md）
node scripts/install.mjs web [--port 3777] [--data-dir <dir>]   # 固定端口单例 Web 工作台
```

- 环境变量：`AGENT_SIDECAR_PLUGIN_DIR`（兼容 `PINHAOFAN_PLUGIN_DIR`）、`CODEX_HOME`、`AGENT_SIDECAR_DATA_DIR`（兼容 `PINHAOFAN_DATA_DIR`）。
- 固定端口 Web 工作台 `http://127.0.0.1:3777` 启动前会探测 `GET /api/health`：已有同数据目录实例在运行时直接复用并退出 0；否则前台启动 `--http-only`，`Ctrl+C` 优雅退出；端口被其他程序占用时自动降级到随机端口，不阻塞 MCP 启动。

## 分级热升级与生效矩阵

> 本节是分级热升级与生效规则的唯一权威来源。两种升级方式：命令行 `agent-sidecar update`（从 GitHub Latest Release 下载预编译包原地热升级，见上文「⚡ 3 秒一键原地热升级」）；或通过 MCP 工具 `plugin_update_check` 从本机源码仓库执行：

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
| `缺少构建产物` | 源码仓库先运行 `npm ci && npm run build`，或直接使用预编译包（无需编译）、`npm run install:all`；npm 包请确认包含 `dist/` |
| `--plugin-dir 需要指定目录` | 补齐参数值，例如 `--plugin-dir "$HOME/.gemini/config/plugins/agent-sidecar"` |
| Codex 预览后想放弃 | 不要运行 `--codex-apply` 即可，`--codex` 不修改任何文件 |
| Codex 已存在旧版配置段 | 运行 `npx agent-sidecar install --codex-apply`（或 `node scripts/install.mjs --codex-update`）自动备份并迁移为 `[mcp_servers.agent_sidecar]` |
| Antigravity 看不到工具 | 重载或重启 IDE，确认插件目录下存在 `bin/server.mjs` 与 `plugin.json`，再运行 `npx agent-sidecar doctor` |
| `~/.claude.json` 解析失败 | 该文件不是合法 JSON；先修复它，再运行 `npx agent-sidecar install --claude`，或按打印的片段手动加入 |
| 升级提示仍有运行中的子 Agent | 等待子 Agent 收尾后再升级；确需强制时才传 `force: true`（CLI 侧为 `agent-sidecar update --force`） |
| `agent-sidecar update` 提示远程版本查询失败 | 检查网络与 GitHub 可达性；也可用 `--repo <owner/repo>` 指定仓库；`--check` 只读比对，不改任何文件 |
| 升级后新规则或菜单未出现 | 对照「分级热升级与生效矩阵」：`rules/AGENTS.md` 与 Codex 围栏块需新开对话，`plugin.json` / `mcp_config.json` 需重启 Antigravity，`bin/server.mjs` 需刷新 MCP |
| 浏览器打开 Web 工作台 | 运行 `npx agent-sidecar open` 后访问固定地址 `http://127.0.0.1:3777`（同数据目录已在运行时直接复用） |
| 顶栏出现「发现新版 vX.Y.Z · 点此刷新」 | 由你手动点击才切换新版（避免冲丢正在写的草稿）；Web 模式点击刷新页面，MCP 面板模式关闭并重开面板即可 |
| Codex 门禁率偏低 | 运行 `npx agent-sidecar install --codex-rules-apply` 同步定向静态协作规则（仅写入围栏块，保留原 AGENTS.md） |
| Web 端口 3777 被其他程序占用 | 服务自动降级随机端口并在启动日志打印实际地址，不会阻塞 MCP；可释放 3777 后重新 `npx agent-sidecar open` |
| 下载预编译包后 AI 仍想运行 `npm install` / `npm run build` | 不需要：预编译包内 `dist/server.mjs`、`dist/hook.mjs` 已单文件打包，`dist/index.html` 已单文件内联；直接 `node bin/agent-sidecar.mjs install --auto` 即可 |
| 想保留现有全局 `AGENTS.md`（如 Maestro 等协作规则） | 使用 `node bin/agent-sidecar.mjs install --auto --no-rules` 或 `node bin/agent-sidecar.mjs install --mcp-only`（等价于 `--auto --no-rules`） |
| macOS / Linux 提示 `agent-sidecar: command not found` | 安装时已尝试创建 `~/.local/bin/agent-sidecar` 软链；若 `~/.local/bin` 不在 PATH，执行 `export PATH="$HOME/.local/bin:$PATH"`，或直接使用 `node bin/agent-sidecar.mjs ...` |
