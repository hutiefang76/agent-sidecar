#!/usr/bin/env node
// AgentSidecar（agent-sidecar）统一跨平台 CLI 入口。
// 子命令: install / doctor / open / serve / update / uninstall；旧参数（--check / web / --codex-apply 等）自动转发给 scripts/install.mjs。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APP_DISPLAY_NAME,
  APP_NAME,
  CODEX_PINHAOFAN_RULES_BLOCK,
  CODEX_RULES_START,
  CODEX_SERVER_NAME,
  CODEX_TABLE_HEADER,
  DEFAULT_WEB_PORT,
  LEGACY_APP_NAME,
  LEGACY_CODEX_SERVER_NAME,
  MIN_NODE_MAJOR,
  ROOT_DIR,
  backupCodexConfig,
  backupFile,
  buildCodexBlock,
  defaultCodexAgentsPath,
  defaultCodexConfigPath,
  defaultPluginDir,
  ensurePosixCliLink,
  existsFile,
  findCodexServerSectionText,
  hasCodexServerSection,
  installPluginFiles,
  isExistingDir,
  legacyPluginDir,
  printPosixCliLinkResult,
  probeWebHealth,
  readAppVersion,
  readPluginVersion,
  replaceCodexServerSection,
  resolveCodexDataDir,
  resolveCodexHome,
  resolveCodexServerEntry,
  resolveWebDataDir,
  toPosixPath,
  upsertCodexPinhaofanRules,
  writeFileAtomic,
} from '../scripts/install.mjs';

/** 本机 CLI 矩阵（doctor 展示；未安装时打印官方安装命令） */
const CLI_CATALOG = [
  {
    id: 'codex',
    label: 'Codex CLI',
    install: 'npm install -g @openai/codex',
  },
  {
    id: 'claude',
    label: 'Claude Code',
    install: 'npm install -g @anthropic-ai/claude-code',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    install: 'npm install -g @google/gemini-cli',
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (dsh)',
    install: '安装 DeepSeek Harness 桌面客户端，并把其内置 dsh CLI 加入 PATH',
  },
  {
    id: 'reasonix',
    label: 'Reasonix',
    install: '请通过官方渠道安装 Reasonix CLI，并确保 reasonix 可执行文件在 PATH 中',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    install: 'npm install -g opencode-ai',
  },
  {
    id: 'pi',
    label: 'Pi Coding Agent',
    install: 'npm install -g @mariozechner/pi-coding-agent',
  },
];

const CODEX_RULES_LEGACY_START = '<!-- agent-pinhaofan:start -->';

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function ensureNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    console.error(
      `错误: Node.js 版本过低（当前 v${process.versions.node}），需要 >= v${MIN_NODE_MAJOR}。`,
    );
    process.exit(1);
  }
}

function detectPlatform() {
  if (process.platform === 'win32') return { id: 'windows', label: 'Windows' };
  if (process.platform === 'darwin') return { id: 'macos', label: 'macOS' };
  return { id: 'linux', label: 'Linux' };
}

/** 纯文件系统 / PATH 探测（不经过 shell），返回可执行文件路径或 undefined */
function findExecutable(command) {
  const isWindows = process.platform === 'win32';
  const tool = isWindows ? 'where' : 'which';
  try {
    const res = spawnSync(tool, [command], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    if (res.status === 0 && typeof res.stdout === 'string') {
      const first = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (first) return first;
    }
  } catch {
    // 探测失败视为未安装
  }
  return undefined;
}

function hostPaths(pluginDir) {
  const home = os.homedir();
  return {
    pluginDir,
    legacyPluginDir: legacyPluginDir(),
    home,
    codexHome: resolveCodexHome(),
    codexConfig: defaultCodexConfigPath(),
    codexAgents: defaultCodexAgentsPath(),
    claudeConfig: path.join(home, '.claude.json'),
    claudeDir: path.join(home, '.claude'),
    antigravityDir: path.join(home, '.gemini', 'antigravity'),
    geminiConfigDir: path.join(home, '.gemini', 'config'),
    reasonixDir: path.join(home, '.reasonix'),
    dshDir: path.join(home, '.dsh'),
  };
}

function probeHosts(pluginDir) {
  const paths = hostPaths(pluginDir);
  const cli = {};
  for (const entry of CLI_CATALOG) {
    cli[entry.id] = findExecutable(entry.id);
  }
  const antigravityDetected =
    isExistingDir(paths.geminiConfigDir) || isExistingDir(paths.antigravityDir);
  const codexDetected =
    isExistingDir(paths.codexHome) || existsFile(paths.codexConfig) || Boolean(cli.codex);
  const claudeDetected =
    existsFile(paths.claudeConfig) || isExistingDir(paths.claudeDir) || Boolean(cli.claude);
  const dshDetected = Boolean(cli.dsh) || isExistingDir(paths.dshDir);
  const reasonixDetected = Boolean(cli.reasonix) || isExistingDir(paths.reasonixDir);
  return {
    paths,
    cli,
    antigravityDetected,
    codexDetected,
    claudeDetected,
    dshDetected,
    reasonixDetected,
  };
}

function parseFlags(argv) {
  const flags = {
    auto: false,
    codex: false,
    codexApply: false,
    codexRulesApply: false,
    claude: false,
    dsh: false,
    noRules: false,
    mcpOnly: false,
    help: false,
    port: undefined,
    pluginDir: undefined,
    dataDir: undefined,
    positionals: [],
  };
  const requireValue = (name, index) => {
    const value = argv[index + 1] ?? '';
    if (!value) {
      console.error(`错误: ${name} 需要指定取值`);
      process.exit(1);
    }
    return value;
  };
  const parsePort = (name, raw) => {
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
      console.error(`错误: ${name} 需要 1-65535 的端口号`);
      process.exit(1);
    }
    return Number(raw);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--auto') flags.auto = true;
    else if (arg === '--codex') flags.codex = true;
    else if (arg === '--codex-apply') flags.codexApply = true;
    else if (arg === '--codex-rules-apply') flags.codexRulesApply = true;
    else if (arg === '--claude') flags.claude = true;
    else if (arg === '--dsh') flags.dsh = true;
    else if (arg === '--no-rules') flags.noRules = true;
    else if (arg === '--mcp-only') {
      // 等价于 --auto --no-rules：只安装插件与 MCP 接入，不改写用户全局 AGENTS.md
      flags.mcpOnly = true;
      flags.noRules = true;
      flags.auto = true;
    }
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--port') {
      flags.port = parsePort('--port', requireValue('--port', i));
      i += 1;
    } else if (arg.startsWith('--port=')) {
      flags.port = parsePort('--port', arg.slice('--port='.length));
    } else if (arg === '--plugin-dir') {
      flags.pluginDir = path.resolve(requireValue('--plugin-dir', i));
      i += 1;
    } else if (arg.startsWith('--plugin-dir=')) {
      const value = arg.slice('--plugin-dir='.length);
      if (!value) {
        console.error('错误: --plugin-dir 需要指定目录');
        process.exit(1);
      }
      flags.pluginDir = path.resolve(value);
    } else if (arg === '--data-dir') {
      flags.dataDir = path.resolve(requireValue('--data-dir', i));
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length);
      if (!value) {
        console.error('错误: --data-dir 需要指定目录');
        process.exit(1);
      }
      flags.dataDir = path.resolve(value);
    } else if (arg.startsWith('-')) {
      console.error(`未知参数: ${arg}`);
      printHelp();
      process.exit(1);
    } else {
      flags.positionals.push(arg);
    }
  }
  return flags;
}

function appendTomlBlock(existing, block) {
  if (!existing) return `${block}\n`;
  let sep = '\n\n';
  if (existing.endsWith('\n\n')) sep = '';
  else if (existing.endsWith('\n')) sep = '\n';
  return `${existing}${sep}${block}\n`;
}

function printHelp() {
  console.log(`${APP_DISPLAY_NAME}（${APP_NAME}）v${readAppVersion()} — 原生 AI App 的多模型 CLI 子 Agent 委派与可观测工作台

用法:
  agent-sidecar install [--auto] [--no-rules | --mcp-only] [--codex] [--codex-apply] [--codex-rules-apply] [--claude] [--dsh]
  agent-sidecar doctor [--port <n>] [--plugin-dir <dir>]
  agent-sidecar open [--codex] [--port <n>] [--data-dir <dir>]
  agent-sidecar serve [server 参数...]
  agent-sidecar update [--check] [--force] [--no-rules] [--repo <owner/repo>]
  agent-sidecar uninstall
  agent-sidecar --help | --version

子命令:
  install      安装 Antigravity 插件（~/.gemini/config/plugins/agent-sidecar）；
               --auto 自动探测并安全接入本机已安装的 Codex / Claude Code 等宿主；
               --no-rules 与 --auto / --codex-apply 组合时跳过协作规则写入，不改写用户全局 AGENTS.md；
               --mcp-only 等价于 --auto --no-rules：只安装插件与 MCP 接入，保留用户现有工作流 / Maestro 等规则；
               --codex 预览 Codex 配置，--codex-apply 备份并写入 [mcp_servers.agent_sidecar]，
               --codex-rules-apply 备份并写入 Codex 精简协作规则；
               --claude 安全写入 ~/.claude.json 的 mcpServers.agent_sidecar；
               --dsh 打印 DeepSeek Harness / Reasonix 的 MCP 接入片段。
  doctor       一键全面体检：Node 版本、构建产物、宿主接入状态、本机 CLI 矩阵（含未安装 CLI 的官方安装命令）
               与 http://127.0.0.1:3777/api/health 连通性。
  open         拉起或复用 http://127.0.0.1:3777 并用默认浏览器打开（--codex 打开 ?host=codex&follow=1）。
  serve        直接启动 dist/server.mjs（透传所有参数）。
  update       一键原地热升级到 GitHub 最新 Release（预编译包，零编译零依赖）；
               --check 只读查询远程版本并与本地比对（不改任何文件）；
               --force 忽略“存在运行中子 Agent”保护强制升级；
               --no-rules 刷新宿主安装时不覆盖你已有的 AGENTS.md 规则；
               --repo <owner/repo> 指定 GitHub 仓库（默认 hutiefang76/agent-sidecar）。
  uninstall    输出安全卸载与清理指南（不自动删除任何文件）。

通用选项:
  --port <n>           固定端口（默认 ${DEFAULT_WEB_PORT}）
  --plugin-dir <dir>   覆盖插件安装目录（默认 ~/.gemini/config/plugins/agent-sidecar）
  --data-dir <dir>     覆盖共享数据目录
  -h, --help           显示帮助

兼容旧习惯: 旧参数（如 --check / web / --codex-apply / --codex-rules-apply）会转发给 scripts/install.mjs。`);
}

function printInstallHelp() {
  printHelp();
}

function resolveServerRuntime(pluginDir, dataDir) {
  const serverBundle = path.join(ROOT_DIR, 'dist', 'server.mjs');
  const { entry, source } = resolveCodexServerEntry(pluginDir, serverBundle);
  const effectiveDataDir = dataDir ?? resolveCodexDataDir({});
  return {
    entry: toPosixPath(entry),
    source,
    dataDir: effectiveDataDir ? toPosixPath(effectiveDataDir) : undefined,
  };
}

function printMcpSnippet({ hostLabel, pluginDir, dataDir }) {
  const runtime = resolveServerRuntime(pluginDir, dataDir);
  const args = [runtime.entry];
  if (runtime.dataDir) args.push(`--data-dir=${runtime.dataDir}`);
  const snippet = {
    mcpServers: {
      [CODEX_SERVER_NAME]: {
        command: 'node',
        args,
      },
    },
  };
  console.log(`\n[${hostLabel}] MCP 接入配置片段：`);
  if (runtime.source === 'missing') {
    console.log('  （尚未找到 server.mjs，请先运行 agent-sidecar install 或 npm run build，片段中的路径为预期安装路径）');
  }
  console.log(JSON.stringify(snippet, null, 2));
}

function previewCodex({ pluginDir, dataDir }) {
  const configPath = defaultCodexConfigPath();
  const agentsPath = defaultCodexAgentsPath();
  const runtime = resolveServerRuntime(pluginDir, dataDir);
  if (runtime.source === 'missing') {
    console.log('提示: 尚未找到 server.mjs（需先运行 agent-sidecar install 或 npm run build）。');
  }
  const block = buildCodexBlock(runtime.entry, dataDir ?? resolveCodexDataDir({}));
  console.log(`目标 Codex 配置: ${configPath}`);
  console.log(`\n将写入的配置段（预览，不修改任何文件）:\n\n${block}\n`);
  console.log(`将写入的 Codex 协作规则（${agentsPath}，预览）:\n\n${CODEX_PINHAOFAN_RULES_BLOCK}\n`);
  console.log('确认无误后运行: agent-sidecar install --codex-apply --codex-rules-apply');
}

/** 安全写入 Codex config.toml（自动备份 + 原子写；旧版 [mcp_servers.agent_pinhaofan] 自动迁移） */
function writeCodexConfig({ pluginDir, dataDir }) {
  const configPath = defaultCodexConfigPath();
  const runtime = resolveServerRuntime(pluginDir, dataDir);
  if (runtime.source === 'missing') {
    throw new Error('未找到可用的 MCP Server 入口，请先运行 agent-sidecar install 或 npm run build');
  }
  const effectiveDataDir = dataDir ?? resolveCodexDataDir({});
  const block = buildCodexBlock(runtime.entry, effectiveDataDir);
  let existing = '';
  if (existsFile(configPath)) {
    try {
      existing = fs.readFileSync(configPath, 'utf8');
    } catch (error) {
      throw new Error(`读取 Codex 配置失败: ${configPath}: ${errorMessage(error)}`);
    }
  }
  const hasNew = hasCodexServerSection(existing, CODEX_SERVER_NAME);
  const hasLegacy = hasCodexServerSection(existing, LEGACY_CODEX_SERVER_NAME);

  if (hasNew) {
    const section = findCodexServerSectionText(existing, CODEX_SERVER_NAME);
    if (section && !section.includes('--data-dir') && effectiveDataDir) {
      const replaced = replaceCodexServerSection(existing, block, CODEX_SERVER_NAME);
      if (replaced !== undefined && replaced !== existing) {
        const backupPath = backupCodexConfig(configPath);
        writeFileAtomic(configPath, replaced);
        return { configPath, action: 'updated', block, backupPath };
      }
    }
    return { configPath, action: 'unchanged', block };
  }

  if (hasLegacy) {
    const section = findCodexServerSectionText(existing, LEGACY_CODEX_SERVER_NAME);
    const replaced = section
      ? replaceCodexServerSection(existing, block, LEGACY_CODEX_SERVER_NAME)
      : undefined;
    if (replaced === undefined) {
      return { configPath, action: 'manual', block };
    }
    if (replaced === existing) {
      return { configPath, action: 'unchanged', block };
    }
    const backupPath = backupCodexConfig(configPath);
    writeFileAtomic(configPath, replaced);
    return { configPath, action: 'migrated', block, backupPath };
  }

  const backupPath = existsFile(configPath) ? backupCodexConfig(configPath) : undefined;
  writeFileAtomic(configPath, appendTomlBlock(existing, block));
  return { configPath, action: 'created', block, backupPath };
}

/** 幂等写入 Codex 精简协作规则围栏块（自动备份 + 原子写，保留用户其他规则） */
function applyCodexRules() {
  const agentsPath = defaultCodexAgentsPath();
  let existing = '';
  if (existsFile(agentsPath)) {
    try {
      existing = fs.readFileSync(agentsPath, 'utf8');
    } catch (error) {
      throw new Error(`读取 Codex AGENTS.md 失败: ${agentsPath}: ${errorMessage(error)}`);
    }
  }
  const result = upsertCodexPinhaofanRules(existing);
  if (result.action === 'unchanged') {
    return { agentsPath, action: 'unchanged' };
  }
  const backupPath = existsFile(agentsPath) ? backupFile(agentsPath) : undefined;
  writeFileAtomic(agentsPath, result.content);
  return { agentsPath, action: result.action, backupPath };
}

function readClaudeMcpState(configPath) {
  if (!existsFile(configPath)) {
    return { exists: false, configured: false, parseError: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const servers =
      parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? parsed.mcpServers
        : {};
    return {
      exists: true,
      configured: Boolean(servers[CODEX_SERVER_NAME]),
      parseError: false,
    };
  } catch {
    return { exists: true, configured: false, parseError: true };
  }
}

/** 安全写入 Claude Code 用户级 MCP 配置（~/.claude.json 的 mcpServers.agent_sidecar） */
function writeClaudeConfig({ pluginDir, dataDir }) {
  const configPath = path.join(os.homedir(), '.claude.json');
  const runtime = resolveServerRuntime(pluginDir, dataDir);
  if (runtime.source === 'missing') {
    throw new Error('未找到可用的 MCP Server 入口，请先运行 agent-sidecar install 或 npm run build');
  }
  const args = [runtime.entry];
  if (runtime.dataDir) args.push(`--data-dir=${runtime.dataDir}`);
  const entry = { command: 'node', args };

  let data = {};
  if (existsFile(configPath)) {
    let raw = '';
    try {
      raw = fs.readFileSync(configPath, 'utf8');
      data = raw.trim() === '' ? {} : JSON.parse(raw);
    } catch {
      throw new Error(`${configPath} 不是合法 JSON，为安全起见未自动写入，请手动加入 mcpServers.agent_sidecar`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`${configPath} 顶层不是 JSON 对象，未自动写入`);
    }
  }
  const servers =
    data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
      ? data.mcpServers
      : {};
  const current = servers[CODEX_SERVER_NAME];
  if (current && JSON.stringify(current) === JSON.stringify(entry)) {
    return { configPath, action: 'unchanged', entry };
  }
  servers[CODEX_SERVER_NAME] = entry;
  data.mcpServers = servers;
  const backupPath = existsFile(configPath) ? backupFile(configPath) : undefined;
  writeFileAtomic(configPath, `${JSON.stringify(data, null, 2)}\n`);
  return { configPath, action: current ? 'updated' : 'created', entry, backupPath };
}

/* ------------------------------ install ------------------------------ */

function cmdInstall(argv) {
  const flags = parseFlags(argv);
  if (flags.help) {
    printInstallHelp();
    return;
  }
  ensureNodeVersion();
  const pluginDir = flags.pluginDir ?? defaultPluginDir();
  const dataDir = flags.dataDir ? path.resolve(flags.dataDir) : undefined;
  const platform = detectPlatform();
  const hosts = probeHosts(pluginDir);
  const version = readAppVersion();

  console.log(`\n${APP_DISPLAY_NAME} v${version} 安装器 · ${platform.label} (${process.platform}/${process.arch})`);
  console.log('宿主探测:');
  console.log(
    `  - Antigravity: ${hosts.antigravityDetected ? '已检测到' : '未检测到（仍会安装用户态插件目录，重启 IDE 即可读取）'}`,
  );
  console.log(
    `  - Codex: ${hosts.codexDetected ? `已检测到（${hosts.paths.codexHome}）` : '未检测到'}`,
  );
  console.log(
    `  - Claude Code: ${hosts.claudeDetected ? `已检测到（${hosts.paths.claudeConfig}）` : '未检测到'}`,
  );
  console.log(`  - DeepSeek Harness (dsh): ${hosts.dshDetected ? '已检测到' : '未检测到'}`);
  console.log(`  - Reasonix: ${hosts.reasonixDetected ? '已检测到' : '未检测到'}`);
  if (
    isExistingDir(hosts.paths.legacyPluginDir) &&
    path.resolve(hosts.paths.legacyPluginDir) !== path.resolve(pluginDir)
  ) {
    console.log(
      `提示: 检测到旧版插件目录 ${hosts.paths.legacyPluginDir}（旧品牌插件），如不再使用可手动清理，避免新旧插件同时加载导致双开抢端口。`,
    );
  }
  console.log('');

  const hasHostOnlyFlags =
    flags.codex || flags.codexApply || flags.codexRulesApply || flags.claude || flags.dsh;
  const shouldInstallPlugin = flags.auto || !hasHostOnlyFlags;

  if (shouldInstallPlugin) {
    let installed;
    try {
      installed = installPluginFiles({ pluginDir, rootDir: ROOT_DIR });
    } catch (error) {
      console.error(`[FAIL] Antigravity 插件安装失败: ${errorMessage(error)}`);
      console.error('       源码仓库请先运行 npm install && npm run build；npm 包请确认包含 dist/。');
      process.exit(1);
    }
    console.log(`[OK] Antigravity 插件已安装: ${installed.pluginDir}（v${installed.version}）`);
    console.log(`     MCP Server: ${toPosixPath(installed.serverEntry)}`);
    console.log(`     插件清单: ${installed.pluginManifest}`);
    printPosixCliLinkResult(ensurePosixCliLink(ROOT_DIR));
    console.log('');
  }

  // ---- Codex ----
  const codexRequested = flags.codex || flags.codexApply || flags.codexRulesApply;
  const codexAuto = flags.auto && hosts.codexDetected;
  if (codexRequested || codexAuto) {
    const applyConfig = flags.codexApply || flags.auto;
    const applyRules = (flags.codexRulesApply || flags.auto) && !flags.noRules;
    if (applyConfig) {
      try {
        const res = writeCodexConfig({ pluginDir, dataDir });
        if (res.action === 'created') {
          console.log(`[OK] 已写入 Codex 配置: ${res.configPath}`);
        } else if (res.action === 'updated') {
          console.log(`[OK] 已更新 Codex 配置: ${res.configPath}`);
        } else if (res.action === 'migrated') {
          console.log(`[OK] 已将旧版配置段迁移为 ${CODEX_TABLE_HEADER}: ${res.configPath}`);
        } else if (res.action === 'unchanged') {
          console.log(`[OK] ${CODEX_TABLE_HEADER} 已是最新（幂等跳过）: ${res.configPath}`);
        } else if (res.action === 'manual') {
          console.log(`[WARN] 检测到内联表或非标准配置段，未自动修改；请手动替换为:\n\n${res.block}\n`);
        }
        if (res.backupPath) console.log(`     已备份原配置到: ${res.backupPath}`);
        if (res.action !== 'manual') {
          console.log('     下一步: 重启 Codex 或新开对话，确认 MCP 工具列表中出现 agent_sidecar 工具。');
        }
      } catch (error) {
        console.error(`[FAIL] Codex 接入失败: ${errorMessage(error)}`);
        process.exitCode = 1;
      }
    } else if (flags.codex && !flags.codexApply) {
      previewCodex({ pluginDir, dataDir });
    }

    if (applyRules) {
      try {
        const res = applyCodexRules();
        if (res.action === 'unchanged') {
          console.log(`[OK] Codex 协作规则已是最新（幂等跳过）: ${res.agentsPath}`);
        } else {
          console.log(`[OK] 已写入 Codex 协作规则: ${res.agentsPath}（action=${res.action}）`);
          if (res.backupPath) console.log(`     已备份原 AGENTS.md 到: ${res.backupPath}`);
          console.log('     下一步: 新开 Codex 对话即可加载该协作规则（不改动 AGENTS.md 其他内容）。');
        }
      } catch (error) {
        console.error(`[FAIL] Codex 协作规则写入失败: ${errorMessage(error)}`);
        process.exitCode = 1;
      }
    } else if (flags.noRules && (flags.codexRulesApply || flags.auto)) {
      console.log(
        '[SKIP] 已指定 --no-rules / --mcp-only：跳过改写 Codex AGENTS.md 协作规则（保留你现有的工作流 / Maestro 等全局规则）。',
      );
    }
  } else if (flags.auto && !hosts.codexDetected) {
    console.log('[SKIP] 未检测到 Codex，跳过 Codex 接入（需要时运行: agent-sidecar install --codex-apply）。');
  }

  // ---- Claude Code ----
  const claudeRequested = flags.claude;
  const claudeAuto = flags.auto && hosts.claudeDetected;
  if (claudeRequested || claudeAuto) {
    try {
      const res = writeClaudeConfig({ pluginDir, dataDir });
      if (res.action === 'unchanged') {
        console.log(`[OK] Claude Code MCP 配置已是最新: ${res.configPath}`);
      } else {
        console.log(
          `[OK] 已${res.action === 'created' ? '写入' : '更新'} Claude Code MCP 配置: ${res.configPath}`,
        );
        if (res.backupPath) console.log(`     已备份原配置到: ${res.backupPath}`);
        console.log('     下一步: 重启 Claude Code 或新开会话，使用 /mcp 确认 agent_sidecar 已连接。');
      }
    } catch (error) {
      console.error(`[FAIL] Claude Code 接入失败: ${errorMessage(error)}`);
      printMcpSnippet({ hostLabel: 'Claude Code（手动配置）', pluginDir, dataDir });
      process.exitCode = 1;
    }
  } else if (flags.auto && !hosts.claudeDetected) {
    console.log('[SKIP] 未检测到 Claude Code，跳过（需要时运行: agent-sidecar install --claude）。');
  }

  // ---- DeepSeek Harness / Reasonix ----
  const wantsDshSnippet =
    flags.dsh || (flags.auto && (hosts.dshDetected || hosts.reasonixDetected));
  if (wantsDshSnippet) {
    const detected = [hosts.dshDetected ? 'DeepSeek Harness (dsh)' : '', hosts.reasonixDetected ? 'Reasonix' : '']
      .filter(Boolean)
      .join(' / ');
    printMcpSnippet({
      hostLabel: detected
        ? `DeepSeek Harness (dsh) / Reasonix — 已检测到: ${detected}`
        : 'DeepSeek Harness (dsh) / Reasonix',
      pluginDir,
      dataDir,
    });
    console.log('     将其加入宿主的 MCP 配置后，即可让主 AI 通过 MCP 反向调用 Codex / Claude / Gemini 等 CLI 子 Agent。');
  }

  if (shouldInstallPlugin) {
    console.log('\n下一步:');
    console.log('  1) 重启 / 重载 Antigravity，新开对话让 AI 调用 workbench_open（或说“用 AgentSidecar 帮我完成当前任务”）。');
    console.log('  2) 运行 `agent-sidecar doctor` 全面体检（宿主接入、CLI 矩阵与本地健康检查）。');
    console.log(`  3) 运行 \`agent-sidecar open\` 打开固定 Web 工作台 http://127.0.0.1:${DEFAULT_WEB_PORT}。`);
    console.log('  提示: 如需保留你现有的全局 AGENTS.md 规则（如 Maestro 协作规则），可在安装时加 --no-rules 或改用 --mcp-only。');
  }
}

/* ------------------------------ doctor ------------------------------ */

function safeReadText(target) {
  try {
    return fs.readFileSync(target, 'utf8');
  } catch {
    return '';
  }
}

async function cmdDoctor(argv) {
  const flags = parseFlags(argv);
  if (flags.help) {
    printHelp();
    return;
  }
  const pluginDir = flags.pluginDir ?? defaultPluginDir();
  const port = flags.port ?? DEFAULT_WEB_PORT;
  const platform = detectPlatform();
  const hosts = probeHosts(pluginDir);
  const paths = hosts.paths;

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= MIN_NODE_MAJOR;

  const distServer = path.join(ROOT_DIR, 'dist', 'server.mjs');
  const distUi = path.join(ROOT_DIR, 'dist', 'index.html');
  const distHook = path.join(ROOT_DIR, 'dist', 'hook.mjs');
  const distServerOk = existsFile(distServer);
  const distUiOk = existsFile(distUi);
  const distHookOk = existsFile(distHook);
  const distOk = distServerOk && distUiOk && distHookOk;

  const pluginManifest = path.join(pluginDir, 'plugin.json');
  const pluginInstalled = existsFile(pluginManifest);
  const installedVersion = readPluginVersion(pluginDir);
  const installedServer = existsFile(path.join(pluginDir, 'bin', 'server.mjs'));
  const installedHook = existsFile(path.join(pluginDir, 'bin', 'hook.mjs'));
  const installedHooksJson = existsFile(path.join(pluginDir, 'hooks.json'));

  const codexConfigExists = existsFile(paths.codexConfig);
  const codexRaw = codexConfigExists ? safeReadText(paths.codexConfig) : '';
  const codexNew = hasCodexServerSection(codexRaw, CODEX_SERVER_NAME);
  const codexLegacy = hasCodexServerSection(codexRaw, LEGACY_CODEX_SERVER_NAME);
  const agentsRaw = existsFile(paths.codexAgents) ? safeReadText(paths.codexAgents) : '';
  const codexRules =
    agentsRaw.includes(CODEX_RULES_START) || agentsRaw.includes(CODEX_RULES_LEGACY_START);

  const claudeState = readClaudeMcpState(paths.claudeConfig);
  const health = await probeWebHealth(port, 1500);

  const lines = [];
  lines.push(`=== ${APP_DISPLAY_NAME} doctor（v${readAppVersion()}）===`);
  lines.push(
    `[${nodeOk ? 'OK' : 'FAIL'}] Node.js: v${process.versions.node}（要求 >= ${MIN_NODE_MAJOR}）`,
  );
  lines.push(`[INFO] 平台: ${platform.label} (${process.platform}/${process.arch})`);
  lines.push(`[INFO] 源码 / 包目录: ${ROOT_DIR}`);
  lines.push(
    `[${distOk ? 'OK' : 'WARN'}] 构建产物: ${
      distOk
        ? 'dist/server.mjs、dist/index.html 与 dist/hook.mjs 已就绪'
        : `缺少 ${[
            ...(distServerOk ? [] : ['dist/server.mjs']),
            ...(distUiOk ? [] : ['dist/index.html']),
            ...(distHookOk ? [] : ['dist/hook.mjs']),
          ].join('、')}（源码仓库请运行 npm run build）`
    }`,
  );

  lines.push('');
  lines.push('宿主接入状态:');

  // Antigravity
  const pluginReady = pluginInstalled && installedServer && installedHook && installedHooksJson;
  lines.push(
    `  [${pluginReady ? 'OK' : 'WARN'}] Antigravity 插件: ${
      pluginReady
        ? `已安装 v${installedVersion ?? '未知'} @ ${pluginDir}`
        : pluginInstalled
          ? `清单已存在但文件不完整 @ ${pluginDir}（运行 agent-sidecar install 补全）`
          : `未安装${hosts.antigravityDetected ? '（已检测到 Antigravity，运行 agent-sidecar install）' : ''}`
    }`,
  );
  if (
    isExistingDir(paths.legacyPluginDir) &&
    path.resolve(paths.legacyPluginDir) !== path.resolve(pluginDir)
  ) {
    lines.push(
      `  [WARN] 检测到旧版插件目录: ${paths.legacyPluginDir}（建议手动清理旧插件，避免新旧插件同时加载导致双开抢端口）`,
    );
  }

  // Codex
  let codexLabel;
  if (codexNew) {
    codexLabel = `已接入 ${CODEX_TABLE_HEADER} @ ${paths.codexConfig}`;
  } else if (codexLegacy) {
    codexLabel = `仅检测到旧版 [mcp_servers.${LEGACY_CODEX_SERVER_NAME}] @ ${paths.codexConfig}（建议 agent-sidecar install --codex-apply 迁移）`;
  } else if (codexConfigExists) {
    codexLabel = `配置存在但未写入 AgentSidecar 段 @ ${paths.codexConfig}（运行 agent-sidecar install --codex-apply）`;
  } else if (hosts.codexDetected) {
    codexLabel = `已检测到 Codex，但未找到 config.toml @ ${paths.codexConfig}（运行 agent-sidecar install --codex-apply）`;
  } else {
    codexLabel = '未检测到 Codex';
  }
  const codexOk = codexNew || codexLegacy;
  lines.push(`  [${codexOk ? 'OK' : codexConfigExists || hosts.codexDetected ? 'WARN' : 'INFO'}] Codex: ${codexLabel}`);
  if (codexNew || codexLegacy) {
    lines.push(
      `       协作规则 (${paths.codexAgents}): ${codexRules ? '已写入' : '未写入（运行 agent-sidecar install --codex-rules-apply）'}`,
    );
  }

  // Claude Code
  let claudeLine;
  if (claudeState.configured) {
    claudeLine = `已配置 mcpServers.${CODEX_SERVER_NAME} @ ${paths.claudeConfig}`;
  } else if (claudeState.parseError) {
    claudeLine = `${paths.claudeConfig} 解析失败，未自动写入`;
  } else if (hosts.claudeDetected) {
    claudeLine = `已检测到宿主，但尚未写入 MCP 配置（运行 agent-sidecar install --claude）`;
  } else {
    claudeLine = '未检测到 Claude Code';
  }
  lines.push(`  [${claudeState.configured ? 'OK' : hostFlagsNeedWarn(hosts.claudeDetected, claudeState) ? 'WARN' : 'INFO'}] Claude Code: ${claudeLine}`);

  // DeepSeek Harness / Reasonix
  lines.push(
    `  [${hosts.dshDetected ? 'OK' : 'INFO'}] DeepSeek Harness (dsh): ${
      hosts.dshDetected ? hosts.cli.dsh ?? detectDirHint(paths.dshDir) : '未检测到（可用 agent-sidecar install --dsh 查看接入片段）'
    }`,
  );
  lines.push(
    `  [${hosts.reasonixDetected ? 'OK' : 'INFO'}] Reasonix: ${
      hosts.reasonixDetected
        ? hosts.cli.reasonix ?? detectDirHint(paths.reasonixDir)
        : '未检测到（可用 agent-sidecar install --dsh 查看接入片段）'
    }`,
  );

  lines.push('');
  lines.push('本机 CLI 矩阵:');
  for (const entry of CLI_CATALOG) {
    const found = hosts.cli[entry.id];
    if (found) {
      lines.push(`  [OK] ${entry.id.padEnd(9)} ${entry.label} — ${found}`);
    } else {
      lines.push(`  [--] ${entry.id.padEnd(9)} ${entry.label} — 未安装`);
      lines.push(`       官方安装命令: ${entry.install}`);
    }
  }

  lines.push('');
  if (health) {
    lines.push(
      `  [OK] Web 工作台健康检查: http://127.0.0.1:${port}/api/health 可达（版本 ${health.version ?? '未知'}）`,
    );
  } else {
    lines.push(
      `  [INFO] Web 工作台: http://127.0.0.1:${port} 未运行（运行 agent-sidecar open 启动并打开浏览器）`,
    );
  }

  console.log(lines.join('\n'));
  if (!nodeOk) {
    process.exit(1);
  }
}

function hostFlagsNeedWarn(detected, state) {
  return Boolean(detected) || state.parseError;
}

function detectDirHint(dir) {
  return `已检测到目录 ${dir}`;
}

/* ------------------------------- open ------------------------------- */

function openInBrowser(url) {
  const child =
    process.platform === 'win32'
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', `"${url}"`], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
          shell: false,
        })
      : process.platform === 'darwin'
        ? spawn('open', [url], { detached: true, stdio: 'ignore', shell: false })
        : spawn('xdg-open', [url], { detached: true, stdio: 'ignore', shell: false });
  child.on('error', (error) => {
    console.error(`无法自动打开浏览器（${errorMessage(error)}），请手动访问: ${url}`);
  });
  child.unref();
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeWebHealth(port, 800);
    if (health) return health;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return undefined;
}

async function cmdOpen(argv) {
  const flags = parseFlags(argv);
  if (flags.help) {
    printHelp();
    return;
  }
  ensureNodeVersion();
  const pluginDir = flags.pluginDir ?? defaultPluginDir();
  const port = flags.port ?? DEFAULT_WEB_PORT;
  const dataDir = flags.dataDir ?? resolveWebDataDir({});
  const base = `http://127.0.0.1:${port}`;
  const url = flags.codex ? `${base}/?host=codex&follow=1` : base;

  let health = await probeWebHealth(port);
  if (health) {
    console.log(
      `检测到运行中的 ${APP_DISPLAY_NAME} 实例（${base}，版本 ${health.version ?? '未知'}），直接复用。`,
    );
  } else {
    const serverBundle = path.join(ROOT_DIR, 'dist', 'server.mjs');
    const { entry, source } = resolveCodexServerEntry(pluginDir, serverBundle);
    if (source === 'missing') {
      console.error('错误: 未找到 server.mjs（既未安装插件也未构建 dist），请先运行 agent-sidecar install（或 npm run build）。');
      process.exit(1);
    }
    console.log(`启动 ${APP_DISPLAY_NAME} Web 工作台: ${base}（数据目录: ${toPosixPath(dataDir)}）`);
    const child = spawn(
      process.execPath,
      [entry, '--http-only', `--port=${port}`, `--data-dir=${dataDir}`],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.on('error', (error) => {
      console.error(`错误: 启动 Web 工作台失败: ${errorMessage(error)}`);
      process.exit(1);
    });
    child.unref();
    health = await waitForHealth(port, 15000);
    if (!health) {
      console.error(
        `错误: Web 工作台在 15 秒内未就绪（${base}）。可运行 agent-sidecar serve --http-only 查看启动日志，或先运行 agent-sidecar doctor。`,
      );
      process.exit(1);
    }
  }
  console.log(`在默认浏览器打开: ${url}`);
  openInBrowser(url);
}

/* ------------------------------- serve ------------------------------- */

function cmdServe(argv) {
  ensureNodeVersion();
  const entry = path.join(ROOT_DIR, 'dist', 'server.mjs');
  if (!existsFile(entry)) {
    console.error('错误: 未找到 dist/server.mjs，请先运行 npm run build 或使用已发布的 npm 包。');
    process.exit(1);
  }
  const child = spawn(process.execPath, [entry, ...argv], { stdio: 'inherit' });
  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // 子进程已退出时忽略
    }
  };
  process.once('SIGINT', () => forward('SIGINT'));
  process.once('SIGTERM', () => forward('SIGTERM'));
  child.on('error', (error) => {
    console.error(`错误: 启动 server 失败: ${errorMessage(error)}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(0);
      return;
    }
    process.exit(code ?? 0);
  });
}

/* ----------------------------- uninstall ----------------------------- */

function cmdUninstall(argv) {
  const flags = parseFlags(argv);
  if (flags.help) {
    printHelp();
    return;
  }
  const pluginDir = flags.pluginDir ?? defaultPluginDir();
  const paths = hostPaths(pluginDir);
  const isWindows = process.platform === 'win32';
  const posixPluginDir = toPosixPath(pluginDir);
  const lines = [];
  lines.push(`=== ${APP_DISPLAY_NAME} 安全卸载指南 ===`);
  lines.push('以下命令仅作指引，CLI 不会自动删除任何文件；请确认路径后手动执行。');
  lines.push('');
  lines.push('1) 删除 Antigravity 插件目录（零权限，不影响 Antigravity config.json）：');
  lines.push(`   插件目录: ${pluginDir}`);
  if (isWindows) {
    lines.push(`   PowerShell: Remove-Item -Recurse -Force "${pluginDir}"`);
  } else {
    lines.push(`   Bash: rm -rf "${posixPluginDir}"`);
  }
  lines.push('');
  lines.push(`2) Codex 配置（${paths.codexConfig}）：`);
  lines.push(`   - 删除 [mcp_servers.${CODEX_SERVER_NAME}]（或旧版 [mcp_servers.${LEGACY_CODEX_SERVER_NAME}]）整段；`);
  lines.push('   - 或用安装时生成的 config.toml.bak-* 备份文件覆盖还原；');
  lines.push(`   - 协作规则（${paths.codexAgents}）：删除 <!-- agent-pinhaofan:start --> 到 <!-- agent-pinhaofan:end --> 之间的围栏块（保留其他规则）。`);
  lines.push('');
  lines.push(`3) Claude Code 配置（${paths.claudeConfig}）：`);
  lines.push(`   - 删除 mcpServers.${CODEX_SERVER_NAME} 项；可用安装时生成的 .bak-* 备份还原。`);
  lines.push('');
  lines.push('4) 数据目录（按需保留或清理）：');
  lines.push(`   - AgentSidecar 数据目录: ${toPosixPath(path.join(paths.home, `.${APP_NAME}`))}（旧版: ${toPosixPath(path.join(paths.home, `.${LEGACY_APP_NAME}`))}）`);
  lines.push(`   - Antigravity 共享数据目录: ${toPosixPath(path.join(paths.home, '.gemini', 'antigravity', 'plugin_data', APP_NAME))}`);
  lines.push('   - 如不再需要历史流水线 / 配置，可手动删除上述目录。');
  lines.push('');
  lines.push('5) 若通过 npm 全局安装: npm uninstall -g agent-sidecar');
  console.log(lines.join('\n'));
}

/* ------------------------------ update ------------------------------ */

const UPDATE_DEFAULT_REPO = 'hutiefang76/agent-sidecar';
const UPDATE_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const UPDATE_ASSET_NAME = 'agent-sidecar-prebuilt.tar.gz';
const UPDATE_API_TIMEOUT_MS = 15000;
const UPDATE_DOWNLOAD_TIMEOUT_MS = 120000;
/** 严格下载域名白名单：仅允许 https 且 hostname 命中以下域名 */
const UPDATE_ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);
/** 原地热升级仅覆盖的运行与文档文件白名单（绝不触碰用户数据目录、配置与 src/、ui/） */
const UPDATE_PAYLOAD_ENTRIES = [
  'dist',
  'bin',
  'scripts',
  'plugin',
  'package.json',
  'README.md',
  'INSTALL.md',
  'docs/ARCHITECTURE.md',
  'LICENSE',
];
/** 解压后必须存在的关键文件（缺一即中止升级） */
const UPDATE_REQUIRED_FILES = [
  'dist/server.mjs',
  'dist/index.html',
  'bin/agent-sidecar.mjs',
  'package.json',
];

function printUpdateHelp() {
  console.log(`agent-sidecar update — 一键原地热升级（预编译包，零编译、零依赖）

用法:
  agent-sidecar update [选项]

选项:
  （无选项）            查询 GitHub Latest Release 并原地热升级到最新版本
  --check               只读查询远程最新版本并与本地比对（不修改任何文件）
  --force               忽略“存在运行中子 Agent”保护，强制升级
  --no-rules            刷新宿主安装时不覆盖你已有的 AGENTS.md 规则
  --repo <owner/repo>   指定 GitHub 仓库（默认 ${UPDATE_DEFAULT_REPO}）
  --port <n>            本地工作台端口（默认 ${DEFAULT_WEB_PORT}）
  --plugin-dir <dir>    覆盖插件安装目录（默认 ~/.gemini/config/plugins/agent-sidecar）
  --data-dir <dir>      覆盖共享数据目录（用于检测运行中的子 Agent）
  -h, --help            显示本帮助

安全说明:
  - 仅从白名单域名（${[...UPDATE_ALLOWED_HOSTS].join(' / ')}）
    以 https 下载预编译包，其它域名一律拒绝；
  - 仅覆盖 ${UPDATE_PAYLOAD_ENTRIES.join('、')}，
    绝不触碰你的数据目录、配置或源码 src/、ui/。`);
}

function normalizeReleaseVersion(tag) {
  return String(tag ?? '').trim().replace(/^v/i, '');
}

function parseSemver(value) {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(
    String(value ?? '').trim().replace(/^v/i, ''),
  );
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareSemver(a, b) {
  const pa = parseSemver(a) ?? [0, 0, 0];
  const pb = parseSemver(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

/** 严格校验下载 URL：仅允许 https: 且 hostname 命中白名单 */
function assertAllowedUpdateUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ''));
  } catch {
    throw new Error(`非法的下载地址（无法解析 URL）: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`拒绝非 https 地址: ${parsed.protocol}//${parsed.hostname}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('拒绝包含凭据的下载地址');
  }
  const host = parsed.hostname.toLowerCase();
  if (!UPDATE_ALLOWED_HOSTS.has(host)) {
    throw new Error(
      `拒绝非白名单域名: ${host}（仅允许 ${[...UPDATE_ALLOWED_HOSTS].join(' / ')}）`,
    );
  }
  return parsed;
}

const UPDATE_MAX_REDIRECTS = 5;
const UPDATE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 手动跟随重定向（最多 5 跳 301/302/303/307/308）：
 * 不再使用 fetch 的 redirect: 'follow'，每一跳 Location 都先经 assertAllowedUpdateUrl 严格复检
 * （仅 https + 域名白名单 + 禁止凭据），杜绝被重定向到非白名单域名。
 */
async function fetchUpdateWithValidatedRedirects(initialUrl, init) {
  let currentUrl = String(initialUrl ?? '');
  assertAllowedUpdateUrl(currentUrl);
  for (let hop = 0; ; hop += 1) {
    const resp = await fetch(currentUrl, {
      ...init,
      redirect: 'manual',
    });
    if (!UPDATE_REDIRECT_STATUSES.has(resp.status)) {
      assertAllowedUpdateUrl(currentUrl);
      return resp;
    }
    const location = resp.headers.get('location');
    if (!location) {
      throw new Error(`重定向响应缺少 Location 头（HTTP ${resp.status}）: ${currentUrl}`);
    }
    if (hop >= UPDATE_MAX_REDIRECTS) {
      throw new Error(`重定向次数超过上限（最多 ${UPDATE_MAX_REDIRECTS} 跳）: ${currentUrl}`);
    }
    let nextUrl;
    try {
      nextUrl = new URL(location, currentUrl).toString();
    } catch {
      throw new Error(`非法的重定向地址: ${location}`);
    }
    assertAllowedUpdateUrl(nextUrl);
    currentUrl = nextUrl;
  }
}

function parsePortValue(name, raw) {
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    console.error(`错误: ${name} 需要 1-65535 的端口号`);
    process.exit(1);
  }
  return Number(raw);
}

function parseUpdateFlags(argv) {
  const flags = {
    check: false,
    force: false,
    noRules: false,
    help: false,
    repo: UPDATE_DEFAULT_REPO,
    port: undefined,
    pluginDir: undefined,
    dataDir: undefined,
  };
  const requireValue = (name, index) => {
    const value = argv[index + 1] ?? '';
    if (!value || value.startsWith('-')) {
      console.error(`错误: ${name} 需要指定取值`);
      process.exit(1);
    }
    return value;
  };
  const validateRepo = (raw) => {
    const repo = String(raw ?? '').trim();
    if (
      !UPDATE_REPO_PATTERN.test(repo) ||
      repo.split('/').some((part) => part === '.' || part === '..')
    ) {
      console.error(
        `错误: --repo 需要形如 owner/repo 的 GitHub 仓库名（仅允许字母、数字、_ . -），收到: ${raw}`,
      );
      process.exit(1);
    }
    return repo;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') flags.check = true;
    else if (arg === '--force' || arg === '-f') flags.force = true;
    else if (arg === '--no-rules') flags.noRules = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--repo') {
      flags.repo = validateRepo(requireValue('--repo', i));
      i += 1;
    } else if (arg.startsWith('--repo=')) {
      flags.repo = validateRepo(arg.slice('--repo='.length));
    } else if (arg === '--port') {
      flags.port = parsePortValue('--port', requireValue('--port', i));
      i += 1;
    } else if (arg.startsWith('--port=')) {
      flags.port = parsePortValue('--port', arg.slice('--port='.length));
    } else if (arg === '--plugin-dir') {
      flags.pluginDir = path.resolve(requireValue('--plugin-dir', i));
      i += 1;
    } else if (arg.startsWith('--plugin-dir=')) {
      const value = arg.slice('--plugin-dir='.length);
      if (!value) {
        console.error('错误: --plugin-dir 需要指定目录');
        process.exit(1);
      }
      flags.pluginDir = path.resolve(value);
    } else if (arg === '--data-dir') {
      flags.dataDir = path.resolve(requireValue('--data-dir', i));
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length);
      if (!value) {
        console.error('错误: --data-dir 需要指定目录');
        process.exit(1);
      }
      flags.dataDir = path.resolve(value);
    } else {
      console.error(`未知参数: ${arg}`);
      printUpdateHelp();
      process.exit(1);
    }
  }
  return flags;
}

/** 查询 GitHub Latest Release（15 秒超时，固定 User-Agent），返回版本与白名单校验后的下载地址 */
async function fetchLatestRelease(repo) {
  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  assertAllowedUpdateUrl(apiUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_API_TIMEOUT_MS);
  try {
    const resp = await fetchUpdateWithValidatedRedirects(apiUrl, {
      headers: {
        'User-Agent': 'agent-sidecar-cli',
        Accept: 'application/vnd.github+json',
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`查询 GitHub Release 失败（HTTP ${resp.status}）: ${apiUrl}`);
    }
    assertAllowedUpdateUrl(resp.url || apiUrl);
    const data = await resp.json();
    const tagName = data && typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
    if (!tagName) {
      throw new Error('GitHub Release 响应缺少 tag_name，无法确定远程版本');
    }
    const version = normalizeReleaseVersion(tagName);
    if (!parseSemver(version)) {
      throw new Error(`无法解析远程版本号: ${tagName}`);
    }
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const asset = assets.find(
      (item) =>
        item &&
        item.name === UPDATE_ASSET_NAME &&
        typeof item.browser_download_url === 'string',
    );
    const downloadUrl = asset
      ? asset.browser_download_url
      : `https://github.com/${repo}/releases/latest/download/${UPDATE_ASSET_NAME}`;
    assertAllowedUpdateUrl(downloadUrl);
    return { version, tagName, downloadUrl };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`查询 GitHub Release 超时（${UPDATE_API_TIMEOUT_MS / 1000} 秒）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadPrebuiltArchive(url, destPath) {
  assertAllowedUpdateUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_DOWNLOAD_TIMEOUT_MS);
  try {
    const resp = await fetchUpdateWithValidatedRedirects(url, {
      headers: { 'User-Agent': 'agent-sidecar-cli' },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`下载预编译包失败（HTTP ${resp.status}）: ${url}`);
    }
    assertAllowedUpdateUrl(resp.url || url);
    const buffer = Buffer.from(await resp.arrayBuffer());
    if (buffer.length === 0) {
      throw new Error('下载到的预编译包为空文件');
    }
    fs.writeFileSync(destPath, buffer);
    return buffer.length;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`下载预编译包超时（${UPDATE_DOWNLOAD_TIMEOUT_MS / 1000} 秒）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解压前安全预检：用 `tar -tzf`（shell: false）列出全部归档条目，拒绝绝对路径
 * （/、\、^[A-Za-z]:）以及含 `..` 的路径穿越段，防恶意 ZipSlip / TarSlip 包写穿目标目录。
 */
function assertSafeArchiveEntries(archivePath) {
  const list = spawnSync('tar', ['-tzf', archivePath], {
    shell: false,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (list.error) {
    throw new Error(
      `调用系统 tar 失败: ${list.error.message}（请确认系统已安装 tar 命令）`,
    );
  }
  if (list.status !== 0) {
    throw new Error(
      `检查预编译包条目失败（tar exit=${list.status}）${list.stderr ? `\n${list.stderr}` : ''}`,
    );
  }
  const entries = String(list.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim().length > 0);
  if (entries.length === 0) {
    throw new Error('预编译包为空（tar -tzf 未列出任何条目）');
  }
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`拒绝解压：预编译包包含绝对路径条目（${entry}）（疑似恶意 TarSlip/ZipSlip 包）`);
    }
    const segments = entry.split(/[\\/]+/);
    if (segments.some((segment) => segment === '..')) {
      throw new Error(`拒绝解压：预编译包包含路径穿越条目（${entry}）（疑似恶意 TarSlip/ZipSlip 包）`);
    }
  }
}

/** 调用系统 tar 解压（严禁 shell: true），并校验关键文件齐全 */
function extractPrebuiltArchive(archivePath, stagingDir) {
  assertSafeArchiveEntries(archivePath);
  const result = spawnSync('tar', ['-xzf', archivePath, '-C', stagingDir], {
    shell: false,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(
      `调用系统 tar 失败: ${result.error.message}（请确认系统已安装 tar 命令）`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `解压预编译包失败（tar exit=${result.status}）${result.stderr ? `\n${result.stderr}` : ''}`,
    );
  }
  for (const rel of UPDATE_REQUIRED_FILES) {
    if (!existsFile(path.join(stagingDir, rel))) {
      throw new Error(`预编译包校验失败：缺少关键文件 ${rel}`);
    }
  }
}

/** 统计某数据目录下运行中的本地子 Agent 数量（只读扫描 runs/<pipelineId>/agents/*.json） */
function countRunningLocalAgents(dataDir) {
  let count = 0;
  const runsDir = path.join(dataDir, 'runs');
  let pipelines;
  try {
    pipelines = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const pipeline of pipelines) {
    if (!pipeline.isDirectory()) continue;
    const agentsDir = path.join(runsDir, pipeline.name, 'agents');
    let files;
    try {
      files = fs.readdirSync(agentsDir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(agentsDir, name), 'utf8'));
        if (!record || record.status !== 'running') continue;
        if (record.executionMode === 'host-delegated') continue;
        count += 1;
      } catch {
        // 损坏 / 半写的记录文件忽略
      }
    }
  }
  return count;
}

function detectRunningAgents({ explicitDataDir, health }) {
  const candidates = [];
  if (explicitDataDir) candidates.push(explicitDataDir);
  if (health && typeof health.dataDir === 'string' && health.dataDir.trim()) {
    candidates.push(health.dataDir);
  }
  candidates.push(resolveCodexDataDir({}));
  const seen = new Set();
  let total = 0;
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    total += countRunningLocalAgents(resolved);
  }
  return { total };
}

/** 将 staging 中的条目逐文件原子覆盖到目标目录（同目录临时文件 + rename） */
function copyEntryOverwrite(srcRoot, destRoot, relEntry) {
  const src = path.join(srcRoot, relEntry);
  if (!fs.existsSync(src)) return false;
  const dest = path.join(destRoot, relEntry);
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      copyEntryOverwrite(srcRoot, destRoot, path.join(relEntry, entry.name));
    }
    return true;
  }
  if (!stat.isFile()) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tempPath = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  try {
    fs.copyFileSync(src, tempPath);
    fs.renameSync(tempPath, dest);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // 临时文件清理失败不覆盖原始错误
    }
    throw error;
  }
  return true;
}

function isSourceRepository(rootDir) {
  return (
    existsFile(path.join(rootDir, 'tsconfig.json')) &&
    isExistingDir(path.join(rootDir, 'src')) &&
    isExistingDir(path.join(rootDir, 'ui'))
  );
}

async function cmdUpdate(argv) {
  const flags = parseUpdateFlags(argv);
  if (flags.help) {
    printUpdateHelp();
    return;
  }
  ensureNodeVersion();
  const localVersion = readAppVersion();
  const { version: remoteVersion, downloadUrl } = await fetchLatestRelease(flags.repo);

  console.log(`\n${APP_DISPLAY_NAME} 原地热升级 · ${flags.repo}`);
  console.log(`  本地版本: v${localVersion}`);
  console.log(`  远程最新: v${remoteVersion}`);

  const upToDate = compareSemver(localVersion, remoteVersion) >= 0;
  if (upToDate && !flags.force) {
    console.log(`当前已是最新版本 v${localVersion}，无需升级`);
    return;
  }
  if (flags.check) {
    console.log(
      `发现新版本 v${remoteVersion}（当前 v${localVersion}），运行 \`agent-sidecar update\` 即可一键原地热升级（本次仅查询，未修改任何文件）。`,
    );
    return;
  }
  if (upToDate && flags.force) {
    console.log(`已指定 --force：即使当前已是 v${localVersion}，也重新拉取并覆盖安装。`);
  }

  // 1) 检查本地 3777 看板健康与活跃运行中子 Agent（非 --force 时安全阻断）
  const pluginDir = flags.pluginDir ?? defaultPluginDir();
  const port = flags.port ?? DEFAULT_WEB_PORT;
  const health = await probeWebHealth(port);
  if (health) {
    console.log(
      `[INFO] 检测到运行中的 Web 工作台 http://127.0.0.1:${port}（版本 ${health.version ?? '未知'}）`,
    );
  }
  const running = detectRunningAgents({ explicitDataDir: flags.dataDir, health });
  if (running.total > 0 && !flags.force) {
    console.error(
      `[BLOCK] 检测到 ${running.total} 个活跃运行的本地子 Agent，已安全阻断升级以防中断在途任务；请等待收尾后重试，或确需强制升级时加 --force。`,
    );
    process.exit(1);
  }
  if (running.total > 0 && flags.force) {
    console.log(`[WARN] 已指定 --force：忽略 ${running.total} 个活跃运行的本地子 Agent，继续升级。`);
  }

  // 2) 下载到系统临时目录 → 系统 tar 解压 → 校验关键文件
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-update-'));
  const stagingDir = path.join(tmpDir, 'staging');
  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    const archivePath = path.join(tmpDir, UPDATE_ASSET_NAME);
    const validatedUrl = assertAllowedUpdateUrl(downloadUrl).href;
    console.log(`[INFO] 下载预编译包: ${validatedUrl}`);
    const bytes = await downloadPrebuiltArchive(downloadUrl, archivePath);
    console.log(`[OK] 已下载预编译包（${(bytes / 1024).toFixed(1)} KB）`);
    extractPrebuiltArchive(archivePath, stagingDir);
    console.log(`[OK] 已解压并校验关键文件: ${UPDATE_REQUIRED_FILES.join('、')}`);

    // 3) 原地覆盖白名单条目（源码仓内仅同步运行产物 dist/ 并给出清晰提示）
    const sourceRepo = isSourceRepository(ROOT_DIR);
    const entries = sourceRepo ? ['dist'] : UPDATE_PAYLOAD_ENTRIES;
    const updated = [];
    for (const rel of entries) {
      if (copyEntryOverwrite(stagingDir, ROOT_DIR, rel)) updated.push(rel.replace(/\\/g, '/'));
    }
    if (sourceRepo) {
      console.log(
        `[INFO] 检测到开发源码仓（含 src/ 与 ui/）：本次仅安全同步运行产物 ${updated.join('、')}，源码与文档请通过 git pull 更新。`,
      );
    } else {
      console.log(`[OK] 已原地覆盖更新: ${updated.join('、')}（未触碰数据目录、配置与 src/、ui/）`);
    }

    // 4) 刷新 Antigravity 插件安装
    try {
      const installed = installPluginFiles({ pluginDir, rootDir: ROOT_DIR });
      console.log(`[OK] 已刷新 Antigravity 插件: ${installed.pluginDir}（v${installed.version}）`);
      printPosixCliLinkResult(ensurePosixCliLink(ROOT_DIR));
    } catch (error) {
      console.error(
        `[WARN] 插件刷新失败（可稍后运行 agent-sidecar install 补全）: ${errorMessage(error)}`,
      );
    }

    // 5) 如已配置 Codex 则平滑刷新（透传 --no-rules）
    const codexConfigPath = defaultCodexConfigPath();
    const codexConfigured = hasCodexServerSection(
      safeReadText(codexConfigPath),
      CODEX_SERVER_NAME,
    );
    if (codexConfigured) {
      try {
        const res = writeCodexConfig({ pluginDir, dataDir: flags.dataDir });
        console.log(`[OK] 已刷新 Codex MCP 配置（${res.action}）: ${res.configPath}`);
      } catch (error) {
        console.error(`[WARN] Codex 配置刷新失败: ${errorMessage(error)}`);
      }
      if (flags.noRules) {
        console.log(
          '[SKIP] 已指定 --no-rules：跳过改写 Codex AGENTS.md 协作规则（保留你现有的全局规则）。',
        );
      } else {
        try {
          const res = applyCodexRules();
          if (res.action === 'unchanged') {
            console.log(`[OK] Codex 协作规则已是最新（幂等跳过）: ${res.agentsPath}`);
          } else {
            console.log(`[OK] 已刷新 Codex 协作规则（action=${res.action}）: ${res.agentsPath}`);
          }
        } catch (error) {
          console.error(`[WARN] Codex 协作规则刷新失败: ${errorMessage(error)}`);
        }
      }
    } else {
      console.log('[SKIP] 未检测到已配置的 Codex 接入，跳过 Codex 刷新。');
    }

    const newVersion = readAppVersion();
    console.log('');
    console.log(`升级完成: v${localVersion} → v${newVersion}`);
    console.log('生效提示:');
    console.log('  - 工作台界面（dist/index.html）：关闭并重开右侧面板（或刷新浏览器页面）即生效；');
    console.log('  - MCP 服务端（dist/server.mjs）：刷新 MCP Server / 重连客户端后生效；');
    console.log('  - 规则与钩子：新开对话生效；插件清单变更：重启一次 Antigravity。');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ------------------------------- main ------------------------------- */

function forwardLegacy(argv) {
  const script = path.join(ROOT_DIR, 'scripts', 'install.mjs');
  if (!existsFile(script)) {
    console.error(`未知子命令: ${argv[0] ?? ''}`);
    printHelp();
    process.exit(1);
  }
  const child = spawn(process.execPath, [script, ...argv], { stdio: 'inherit' });
  child.on('error', (error) => {
    console.error(`启动兼容脚本失败: ${errorMessage(error)}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(0);
      return;
    }
    process.exit(code ?? 0);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const first = argv[0];
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    printHelp();
    return;
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    console.log(`${APP_NAME} v${readAppVersion()}`);
    return;
  }
  const rest = argv.slice(1);
  if (first === 'install') {
    cmdInstall(rest);
    return;
  }
  if (first === 'doctor') {
    await cmdDoctor(rest);
    return;
  }
  if (first === 'open') {
    await cmdOpen(rest);
    return;
  }
  if (first === 'serve') {
    cmdServe(rest);
    return;
  }
  if (first === 'update') {
    await cmdUpdate(rest);
    return;
  }
  if (first === 'uninstall') {
    cmdUninstall(rest);
    return;
  }
  // 兼容旧参数（--check / web / --codex-apply / --codex-rules-apply ...）
  forwardLegacy(argv);
}

main().catch((error) => {
  console.error(`错误: ${errorMessage(error)}`);
  process.exit(1);
});
