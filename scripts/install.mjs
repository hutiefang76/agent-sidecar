#!/usr/bin/env node
// AgentSidecar（agent-sidecar）跨平台、零管理员权限一键安装 CLI 与共享安装核心库。
// 只会写入用户目录（~/.gemini/config/plugins/agent-sidecar/）以及可选宿主配置（Codex / Claude Code），
// 不修改 Antigravity 的 config.json，不需要管理员权限。
// 本文件同时导出共享 helper，供统一 CLI `bin/agent-sidecar.mjs` 复用；也可独立运行 `node scripts/install.mjs`。

import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

export const APP_NAME = 'agent-sidecar';
export const APP_DISPLAY_NAME = 'AgentSidecar';
export const LEGACY_APP_NAME = 'agent-pinhaofan';
export const MIN_NODE_MAJOR = 20;
export const CODEX_SERVER_NAME = 'agent_sidecar';
export const LEGACY_CODEX_SERVER_NAME = 'agent_pinhaofan';
export const CODEX_TABLE_HEADER = `[mcp_servers.${CODEX_SERVER_NAME}]`;
/** 固定端口单例 Web 工作台默认端口（与 src/hosts/http-server.ts 的 DEFAULT_WEB_PORT 保持一致） */
export const DEFAULT_WEB_PORT = 3777;
/** 围栏标记沿用历史标识，保证已写入的 AGENTS.md 规则块可原地幂等更新 */
export const CODEX_RULES_START = '<!-- agent-pinhaofan:start -->';
export const CODEX_RULES_END = '<!-- agent-pinhaofan:end -->';
const CODEX_SERVER_NAMES = [CODEX_SERVER_NAME, LEGACY_CODEX_SERVER_NAME];

/** 精简 Codex 定向静态协作规则块（<= 18 行，幂等围栏写入，零缓存损耗） */
export const CODEX_PINHAOFAN_RULES_BLOCK = [
  CODEX_RULES_START,
  '## AgentSidecar 协作规则（按需启用 · 零缓存损耗）',
  '',
  '- 不抢占用户现有的工作流 / Maestro / 全局规则；仅在用户明确要求使用 AgentSidecar，或进入多文件扫描、批量改码、并行独立审核等可委派任务时启用。',
  '- 纯问答、方案讨论、1~2 文件精准小改不启用。',
  '- `pipeline_create` 时从 5 套工作流谱系（`quick-fix` / `standard-dev` / `parallel-swarm` / `race-compare` / `audit-only`）自主选型，并主动向用户一句话公示所选谱系与理由。',
  '- `pipeline_create` 后顺手调用一次 `workbench_open`：Codex 桌面端若尚无看板在线，优先用 Codex 右侧内置浏览器/页面标签打开 http://127.0.0.1:3777/?host=codex&follow=1（不另开外部系统浏览器）；纯终端 CLI 场景再传 `openInBrowser: true` 拉起系统浏览器；已有看板在线时不重复打开新页签。',
  '- 子 Agent 按当前配置路由到本机已接入的官方 CLI 适配器（如 `reasonix` / `dsh` / `claude` 等，不偏向单一模型）；严禁在 Codex 内再嵌套调 `codex`。',
  '- 可用 `pipeline_run_gate` / `pipeline_run_loop` 把编译与单测门禁收口在 0-Token 闭环内；`agent_spawn` / `pipeline_run_loop` 后调用 `pipeline_wait` 等终态，遇 `waiting_host` 立即亲自执行并 `agent_report_host_result` 回写。',
  '- 代码改动严禁仅凭 `build` / `compile` 宣称完成：必须包含「构建检查（`build`）+ 历史回归（`regression`）+ 必要的功能/实机验收（`functional`）+ 独立只读审核」。',
  '- 可随时在浏览器打开固定地址 http://127.0.0.1:3777 查看 DAG、直聊子 Agent 与跨端数据分析。',
  CODEX_RULES_END,
].join('\n');

/** 读取当前包版本（package.json），失败时回退保守默认值 */
export function readAppVersion() {
  const pkg = readJsonSafe(path.join(ROOT_DIR, 'package.json'));
  if (pkg && typeof pkg.version === 'string') return pkg.version;
  return '2.2.0';
}

/**
 * 幂等插入 / 原地更新 AGENTS.md 中的 AgentSidecar 围栏规则块：
 * - 首次写入返回 created；
 * - 已是最新围栏块返回 unchanged；
 * - 旧块原地替换返回 updated，块外用户原有内容 100% 保留。
 */
export function upsertCodexPinhaofanRules(existingMarkdown) {
  const existing = typeof existingMarkdown === 'string' ? existingMarkdown : '';
  const block = CODEX_PINHAOFAN_RULES_BLOCK;
  const startIdx = existing.indexOf(CODEX_RULES_START);
  const endIdxRaw = existing.indexOf(CODEX_RULES_END);
  if (
    (startIdx !== -1 && (endIdxRaw === -1 || endIdxRaw < startIdx)) ||
    (startIdx === -1 && endIdxRaw !== -1)
  ) {
    throw new Error(
      '检测到不完整的 <!-- agent-pinhaofan:start --> / <!-- agent-pinhaofan:end --> 围栏标记，为防止覆盖原有规则已中止写入，请先手工补齐或删除异常标记。',
    );
  }
  if (startIdx >= 0 && endIdxRaw >= 0) {
    const endIdx = endIdxRaw + CODEX_RULES_END.length;
    const currentBlock = existing.slice(startIdx, endIdx);
    if (currentBlock === block) {
      return { content: existing, action: 'unchanged' };
    }
    const updated = existing.slice(0, startIdx) + block + existing.slice(endIdx);
    return { content: updated, action: 'updated' };
  }
  if (existing.trim() === '') {
    return { content: `${block}\n`, action: 'created' };
  }
  const sep = existing.endsWith('\n\n')
    ? ''
    : existing.endsWith('\n')
      ? '\n'
      : '\n\n';
  return { content: `${existing}${sep}${block}\n`, action: 'created' };
}

/** 新品牌别名（供外部调用方使用） */
export const upsertCodexSidecarRules = upsertCodexPinhaofanRules;

export function defaultPluginDir() {
  return (
    process.env.AGENT_SIDECAR_PLUGIN_DIR?.trim() ||
    process.env.PINHAOFAN_PLUGIN_DIR?.trim() ||
    path.join(os.homedir(), '.gemini', 'config', 'plugins', APP_NAME)
  );
}

/** Codex 配置目录：优先 CODEX_HOME，其次 ~/.codex */
export function resolveCodexHome() {
  const codexHome = process.env.CODEX_HOME?.trim();
  return codexHome || path.join(os.homedir(), '.codex');
}

export function defaultCodexConfigPath() {
  return path.join(resolveCodexHome(), 'config.toml');
}

export function defaultCodexAgentsPath() {
  return path.join(resolveCodexHome(), 'AGENTS.md');
}

/** 默认 Antigravity 插件数据目录：多宿主共享同一目录，实时互通 */
export function defaultAntigravityDataDir() {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    APP_NAME,
  );
}

/** 旧版数据目录（仅用于升级兼容探测，不新建） */
export function legacyAntigravityDataDir() {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    LEGACY_APP_NAME,
  );
}

/** 旧品牌插件安装目录（仅用于升级提示，不新建；与新版并存会导致双开抢端口） */
export function legacyPluginDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', LEGACY_APP_NAME);
}

/** 判断目录是否存在且包含可用历史数据（与 src/shared/paths.ts 的 dataDirHasHistory 同口径） */
export function dataDirHasHistory(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    const runsDir = path.join(dir, 'runs');
    try {
      if (fs.statSync(runsDir).isDirectory() && fs.readdirSync(runsDir).length > 0) {
        return true;
      }
    } catch {
      // runs 目录不存在时继续检查其他数据
    }
    if (fs.existsSync(path.join(dir, 'config.json'))) return true;
    // 空目录或仅含空 runs 目录不视为历史数据，避免空壳新目录压过已有历史的旧目录
    return fs.readdirSync(dir).some((name) => name !== 'runs');
  } catch {
    return false;
  }
}

function printUsage() {
  console.log(`用法: agent-sidecar <子命令> [选项]   或   node scripts/install.mjs [子命令] [选项]

推荐使用统一 CLI: agent-sidecar (bin/agent-sidecar.mjs)
  agent-sidecar install [--auto] [--no-rules | --mcp-only] [--codex] [--codex-apply] [--codex-rules-apply] [--claude] [--dsh]
  agent-sidecar doctor
  agent-sidecar open [--codex]
  agent-sidecar serve [server 参数...]
  agent-sidecar uninstall

传统子命令 / 选项（node scripts/install.mjs 与 agent-sidecar 均兼容）:
  web                   启动固定端口单例 Web 工作台（默认 http://127.0.0.1:3777，已在运行则直接复用）

选项:
  --check               仅体检环境与已装状态（不写入任何文件）
  --port <n>            web 子命令端口（默认 ${DEFAULT_WEB_PORT}）
  --codex               预览 Codex 配置段（不写入任何文件）
  --codex-apply         安全备份并写入 Codex config.toml（默认 ~/.codex/config.toml，尊重 CODEX_HOME）
  --codex-update        自动备份并原子更新/迁移已存在的 Codex MCP 配置段
  --codex-rules         预览 Codex 定向静态协作规则块（写入 $CODEX_HOME/AGENTS.md 的围栏，不写盘）
  --codex-rules-apply   自动备份并原子写入/更新 AGENTS.md 中的协作规则围栏块（保留其他规则）
  --no-rules            与 --auto / --codex-apply 组合时跳过协作规则写入，不改写用户全局 AGENTS.md
  --mcp-only            等价于 --auto --no-rules：只安装插件与 MCP 接入，保留用户现有工作流 / Maestro 等规则
  --data-dir <dir>      指定共享数据目录（默认检测 ~/.gemini/antigravity/plugin_data/agent-sidecar）
  --plugin-dir <dir>    指定插件安装目录（默认 ~/.gemini/config/plugins/agent-sidecar）
  -h, --help            显示帮助

默认（不带任何子命令 / 选项）：校验 dist 构建产物后，
以用户态零权限把插件复制到插件目录并打印下一步指引。`);
}

function parseArgs(argv) {
  const options = {
    web: false,
    port: undefined,
    check: false,
    codexPreview: false,
    codexApply: false,
    codexUpdate: false,
    codexRules: false,
    codexRulesApply: false,
    noRules: false,
    dataDir: undefined,
    pluginDir: defaultPluginDir(),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === 'web') {
      options.web = true;
    } else if (arg === '--port') {
      const value = argv[i + 1] ?? '';
      if (!value || !/^\d+$/.test(value)) {
        console.error('错误: --port 需要指定 1-65535 的端口号');
        process.exit(1);
      }
      options.port = Number(value);
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const value = arg.slice('--port='.length);
      if (!value || !/^\d+$/.test(value)) {
        console.error('错误: --port 需要指定 1-65535 的端口号');
        process.exit(1);
      }
      options.port = Number(value);
    } else if (arg === '--check') {
      options.check = true;
    } else if (arg === '--codex') {
      options.codexPreview = true;
    } else if (arg === '--codex-apply') {
      options.codexPreview = true;
      options.codexApply = true;
    } else if (arg === '--codex-update') {
      options.codexPreview = true;
      options.codexApply = true;
      options.codexUpdate = true;
    } else if (arg === '--codex-rules') {
      options.codexRules = true;
    } else if (arg === '--codex-rules-apply') {
      options.codexRules = true;
      options.codexRulesApply = true;
    } else if (arg === '--no-rules' || arg === '--mcp-only') {
      options.noRules = true;
    } else if (arg === '--data-dir') {
      const value = argv[i + 1] ?? '';
      if (!value) {
        console.error('错误: --data-dir 需要指定目录');
        process.exit(1);
      }
      options.dataDir = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length);
      if (!value) {
        console.error('错误: --data-dir 需要指定目录');
        process.exit(1);
      }
      options.dataDir = path.resolve(value);
    } else if (arg === '--plugin-dir') {
      const value = argv[i + 1] ?? '';
      if (!value) {
        console.error('错误: --plugin-dir 需要指定目录');
        process.exit(1);
      }
      options.pluginDir = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--plugin-dir=')) {
      const value = arg.slice('--plugin-dir='.length);
      if (!value) {
        console.error('错误: --plugin-dir 需要指定目录');
        process.exit(1);
      }
      options.pluginDir = path.resolve(value);
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      console.error(`未知参数: ${arg}`);
      printUsage();
      process.exit(1);
    }
  }
  return options;
}

export function existsFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function readJsonSafe(target) {
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return undefined;
  }
}

export function readPluginVersion(dir) {
  const parsed = readJsonSafe(path.join(dir, 'plugin.json'));
  if (parsed && typeof parsed.version === 'string') return parsed.version;
  const pkg = readJsonSafe(path.join(dir, 'package.json'));
  if (pkg && typeof pkg.version === 'string') return pkg.version;
  return undefined;
}

export function copyDirRecursive(src, dest) {
  const resolvedSrc = path.resolve(src);
  const resolvedDest = path.resolve(dest);
  const comparableSrc =
    process.platform === 'win32' ? resolvedSrc.toLowerCase() : resolvedSrc;
  const comparableDest =
    process.platform === 'win32' ? resolvedDest.toLowerCase() : resolvedDest;
  if (
    comparableSrc === comparableDest ||
    comparableDest.startsWith(`${comparableSrc}${path.sep}`)
  ) {
    throw new Error(`目标目录位于源目录内部，拒绝复制（可能造成递归）: ${resolvedDest}`);
  }
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function toTomlPosixString(absPath) {
  return JSON.stringify(absPath.replace(/\\/g, '/'));
}

export function toPosixPath(target) {
  return target.replace(/\\/g, '/');
}

export function isExistingDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 解析 Codex MCP 应共享的数据目录：显式 --data-dir > 环境变量 > 有历史数据的新/旧 Antigravity 共享目录 > 统一默认新目录 */
export function resolveCodexDataDir(options = {}) {
  if (options.dataDir) return options.dataDir;
  const envDir =
    process.env.AGENT_SIDECAR_DATA_DIR?.trim() ||
    process.env.PINHAOFAN_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const candidate = defaultAntigravityDataDir();
  if (dataDirHasHistory(candidate)) return candidate;
  const legacy = legacyAntigravityDataDir();
  if (dataDirHasHistory(legacy)) return legacy;
  const legacyHome = path.join(os.homedir(), `.${LEGACY_APP_NAME}`);
  if (dataDirHasHistory(legacyHome)) return legacyHome;
  return candidate;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 构建匹配 MCP Server 名的 key 正则片段（同时支持裸键、双引号键、单引号键） */
function buildServerKeyPattern(serverNames) {
  const parts = [];
  for (const name of serverNames) {
    const escaped = escapeRegExp(name);
    parts.push(escaped, `"${escaped}"`, `'${escaped}'`);
  }
  return `(?:${[...new Set(parts)].join('|')})`;
}

/**
 * 检测 Codex config.toml 是否已配置 AgentSidecar MCP Server 段。
 * 不传 serverName 时同时识别新版 `agent_sidecar` 与旧版 `agent_pinhaofan`（向后兼容）。
 */
export function hasCodexServerSection(content, serverName) {
  if (typeof content !== 'string' || content.length === 0) return false;
  const names = serverName ? [serverName] : CODEX_SERVER_NAMES;
  const keyPattern = buildServerKeyPattern(names);
  const headerRe = new RegExp(
    `^[ \\t]*\\[[ \\t]*mcp_servers[ \\t]*\\.[ \\t]*${keyPattern}[ \\t]*\\][ \\t]*(?:#.*)?\\r?$`,
    'm',
  );
  if (headerRe.test(content)) return true;
  // 行内表：mcp_servers.agent_sidecar = { ... }（含带引号键写法）
  const inlineRe = new RegExp(
    `^[ \\t]*mcp_servers[ \\t]*\\.[ \\t]*${keyPattern}[ \\t]*=`,
    'm',
  );
  return inlineRe.test(content);
}

export function buildCodexBlock(serverEntry, dataDir) {
  const args = [toTomlPosixString(serverEntry), '"--host-kind=codex"'];
  if (dataDir) {
    args.push(toTomlPosixString(`--data-dir=${toPosixPath(dataDir)}`));
  }
  return [
    CODEX_TABLE_HEADER,
    'command = "node"',
    `args = [${args.join(', ')}]`,
  ].join('\n');
}

/** 定位标准表头形式的 MCP Server 段行区间；行内表返回 undefined */
function findCodexTableRange(lines, serverNames = CODEX_SERVER_NAMES) {
  const keyPattern = buildServerKeyPattern(serverNames);
  const headerRe = new RegExp(
    `^[ \\t]*\\[[ \\t]*mcp_servers[ \\t]*\\.[ \\t]*${keyPattern}[ \\t]*\\][ \\t]*(?:#.*)?\\r?$`,
  );
  const start = lines.findIndex((line) => headerRe.test(line));
  if (start === -1) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[ \t]*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** 提取现有 MCP 配置段文本（含行内表写法），用于检测是否已有 --data-dir */
export function findCodexServerSectionText(content, serverName) {
  if (typeof content !== 'string' || content.length === 0) return '';
  const names = serverName ? [serverName] : CODEX_SERVER_NAMES;
  const lines = content.split(/\r?\n/);
  const range = findCodexTableRange(lines, names);
  if (range) return lines.slice(range.start, range.end).join('\n');
  const keyPattern = buildServerKeyPattern(names);
  const inlineRe = new RegExp(
    `^[ \\t]*mcp_servers[ \\t]*\\.[ \\t]*${keyPattern}[ \\t]*=.*$`,
    'm',
  );
  const match = inlineRe.exec(content);
  return match ? match[0] : '';
}

/** 原子替换标准表头形式的现有配置段；行内表形式返回 undefined 交由调用方给出人工提示 */
export function replaceCodexServerSection(content, block, serverName) {
  const names = serverName ? [serverName] : CODEX_SERVER_NAMES;
  const lines = content.split(/\r?\n/);
  const range = findCodexTableRange(lines, names);
  if (!range) return undefined;
  const before = lines.slice(0, range.start);
  const after = lines.slice(range.end);
  while (before.length > 0 && before[before.length - 1].trim() === '') before.pop();
  while (after.length > 0 && after[0].trim() === '') after.shift();
  const parts = [];
  if (before.length > 0) parts.push(...before, '');
  parts.push(...block.split('\n'));
  if (after.length > 0) parts.push('', ...after);
  let result = parts.join('\n');
  if (!result.endsWith('\n')) result += '\n';
  return result;
}

function appendTomlBlock(existing, block) {
  if (!existing) return `${block}\n`;
  let sep = '\n\n';
  if (existing.endsWith('\n\n')) sep = '';
  else if (existing.endsWith('\n')) sep = '\n';
  return `${existing}${sep}${block}\n`;
}

/** 同目录临时文件 + rename 原子写入，避免 config.toml 写入中断留下半截文件 */
export function writeFileAtomic(target, content) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, target);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // 临时文件清理失败不覆盖原始错误
    }
    throw error;
  }
}

export function resolveCodexServerEntry(pluginDir, serverBundle) {
  const installedEntry = path.join(pluginDir, 'bin', 'server.mjs');
  if (existsFile(installedEntry)) return { entry: installedEntry, source: 'installed' };
  if (existsFile(serverBundle)) return { entry: serverBundle, source: 'dist' };
  return { entry: installedEntry, source: 'missing' };
}

/** 校验构建产物并复制插件到用户目录（供 scripts/install.mjs 与 bin/agent-sidecar.mjs 共用） */
export function installPluginFiles({ pluginDir = defaultPluginDir(), rootDir = ROOT_DIR } = {}) {
  const serverBundle = path.join(rootDir, 'dist', 'server.mjs');
  const uiBundle = path.join(rootDir, 'dist', 'index.html');
  const hookBundle = path.join(rootDir, 'dist', 'hook.mjs');
  if (!existsFile(serverBundle) || !existsFile(uiBundle) || !existsFile(hookBundle)) {
    throw new Error(
      '缺少构建产物 dist/server.mjs、dist/index.html 或 dist/hook.mjs，请先运行 npm run build（或 npm run install:all）。',
    );
  }
  const pluginSrcDir = path.join(rootDir, 'plugin');
  if (!fs.existsSync(pluginSrcDir)) {
    throw new Error(`未找到插件源目录: ${pluginSrcDir}`);
  }
  const hookConfigSrc = path.join(pluginSrcDir, 'hooks.json');
  if (!existsFile(hookConfigSrc)) {
    throw new Error(`未找到原生钩子清单: ${hookConfigSrc}`);
  }
  copyDirRecursive(pluginSrcDir, pluginDir);
  const binDir = path.join(pluginDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(serverBundle, path.join(binDir, 'server.mjs'));
  fs.copyFileSync(uiBundle, path.join(binDir, 'index.html'));
  fs.copyFileSync(hookBundle, path.join(binDir, 'hook.mjs'));
  fs.copyFileSync(hookConfigSrc, path.join(pluginDir, 'hooks.json'));
  return {
    pluginDir,
    version: readPluginVersion(pluginDir) ?? '未知',
    pluginManifest: path.join(pluginDir, 'plugin.json'),
    serverEntry: path.join(binDir, 'server.mjs'),
    uiEntry: path.join(binDir, 'index.html'),
    hookEntry: path.join(binDir, 'hook.mjs'),
    hooksConfigEntry: path.join(pluginDir, 'hooks.json'),
  };
}

/**
 * 非 Windows 平台安装收尾（macOS / Linux）：
 * - 自动为 bin/agent-sidecar.mjs 补可执行权限（chmod 755）；
 * - 尝试在 ~/.local/bin/agent-sidecar 创建指向 bin/agent-sidecar.mjs 的符号链接。
 * 任何一步失败都不阻断安装，仅返回状态供调用方打印清晰的路径提示。
 */
export function ensurePosixCliLink(rootDir = ROOT_DIR) {
  const linkPath = path.join(os.homedir(), '.local', 'bin', 'agent-sidecar');
  const linkTarget = path.join(rootDir, 'bin', 'agent-sidecar.mjs');
  const result = {
    skipped: process.platform === 'win32',
    chmodOk: false,
    linkPath,
    linkTarget,
    linkOk: false,
    linkAction: 'none',
    inPath: false,
    reason: undefined,
  };
  if (result.skipped) return result;

  try {
    if (existsFile(linkTarget)) {
      fs.chmodSync(linkTarget, 0o755);
      result.chmodOk = true;
    }
  } catch {
    // 权限位补设失败不阻断安装
  }

  try {
    const linkDir = path.dirname(linkPath);
    fs.mkdirSync(linkDir, { recursive: true });
    let existing;
    try {
      existing = fs.lstatSync(linkPath);
    } catch {
      existing = undefined;
    }
    if (existing && !existing.isSymbolicLink()) {
      result.linkAction = 'occupied';
      return result;
    }
    if (existing) {
      let currentTarget = '';
      try {
        currentTarget = fs.readlinkSync(linkPath);
      } catch {
        currentTarget = '';
      }
      const resolvedCurrent = currentTarget ? path.resolve(linkDir, currentTarget) : '';
      if (resolvedCurrent && resolvedCurrent === path.resolve(linkTarget)) {
        result.linkOk = true;
        result.linkAction = 'unchanged';
      } else {
        fs.unlinkSync(linkPath);
        fs.symlinkSync(linkTarget, linkPath, 'file');
        result.linkOk = true;
        result.linkAction = 'updated';
      }
    } else {
      fs.symlinkSync(linkTarget, linkPath, 'file');
      result.linkOk = true;
      result.linkAction = 'created';
    }
  } catch (error) {
    if (result.linkAction === 'none') result.linkAction = 'failed';
    result.reason = error instanceof Error ? error.message : String(error);
    return result;
  }

  try {
    const linkDirResolved = path.resolve(path.dirname(linkPath));
    const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    result.inPath = pathDirs.some((dir) => path.resolve(dir) === linkDirResolved);
  } catch {
    result.inPath = false;
  }
  return result;
}

/** 打印 ensurePosixCliLink 的结果（失败不阻断，只给清晰提示） */
export function printPosixCliLinkResult(result) {
  if (!result || result.skipped) return;
  if (result.chmodOk) {
    console.log('[OK] 已为 bin/agent-sidecar.mjs 添加可执行权限（chmod 755）');
  }
  if (result.linkOk) {
    if (result.linkAction === 'unchanged') {
      console.log(`[OK] 命令软链已就绪: ${result.linkPath}`);
    } else {
      console.log(`[OK] 已创建命令软链: ${result.linkPath} -> ${result.linkTarget}`);
    }
    if (!result.inPath) {
      console.log(
        '     提示: ~/.local/bin 不在当前 PATH，可执行 export PATH="$HOME/.local/bin:$PATH"；或直接运行 node bin/agent-sidecar.mjs ...',
      );
    }
  } else if (result.linkAction === 'occupied') {
    console.log(
      `[WARN] ${result.linkPath} 已被其他文件占用，未覆盖；可直接运行 node bin/agent-sidecar.mjs ...`,
    );
  } else {
    console.log(
      `[WARN] 未能创建命令软链 ${result.linkPath}（${result.reason ?? '未知原因'}），不影响安装；可直接运行 node bin/agent-sidecar.mjs ...`,
    );
  }
}

function runCheck(options, serverBundle, uiBundle, hookBundle) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= MIN_NODE_MAJOR;
  const baseDistOk = existsFile(serverBundle) && existsFile(uiBundle);
  const hookDistOk = existsFile(hookBundle);
  const distOk = baseDistOk && hookDistOk;
  const pluginJson = path.join(options.pluginDir, 'plugin.json');
  const installedServer = path.join(options.pluginDir, 'bin', 'server.mjs');
  const installedUi = path.join(options.pluginDir, 'bin', 'index.html');
  const installedHook = path.join(options.pluginDir, 'bin', 'hook.mjs');
  const installedHooksJson = path.join(options.pluginDir, 'hooks.json');
  const installedVersion = readPluginVersion(options.pluginDir);
  const configPath = defaultCodexConfigPath();
  const configExists = existsFile(configPath);
  let configRaw = '';
  if (configExists) {
    try {
      configRaw = fs.readFileSync(configPath, 'utf8');
    } catch {
      configRaw = '';
    }
  }
  const codexReady = Boolean(configRaw) && hasCodexServerSection(configRaw);

  const lines = [];
  lines.push(`=== ${APP_DISPLAY_NAME}（${APP_NAME}）安装体检 ===`);
  lines.push(
    `[${nodeOk ? 'OK' : 'FAIL'}] Node.js: v${process.versions.node}（要求 >= ${MIN_NODE_MAJOR}）`,
  );
  lines.push(`[INFO] 平台: ${process.platform}/${process.arch}`);
  lines.push(`[INFO] 源码目录: ${ROOT_DIR}`);
  lines.push(
    `[${distOk ? 'OK' : 'WARN'}] 构建产物: ${
      distOk
        ? 'dist/server.mjs、dist/index.html 与 dist/hook.mjs 已就绪'
        : `缺少 ${[
            ...(baseDistOk ? [] : ['dist/server.mjs 或 dist/index.html']),
            ...(hookDistOk ? [] : ['dist/hook.mjs']),
          ].join('、')}，请先运行 npm run build`
    }`,
  );
  lines.push(`[INFO] 插件安装目录: ${options.pluginDir}`);
  const legacyPlugin = legacyPluginDir();
  if (
    isExistingDir(legacyPlugin) &&
    path.resolve(legacyPlugin) !== path.resolve(options.pluginDir)
  ) {
    lines.push(
      `[WARN] 检测到旧版插件目录: ${legacyPlugin}（可手动清理旧插件，避免新旧插件同时加载导致双开抢端口）`,
    );
  }
  lines.push(
    `[${existsFile(pluginJson) ? 'OK' : 'WARN'}] 已安装插件清单: ${
      existsFile(pluginJson) ? `${pluginJson}（版本 ${installedVersion ?? '未知'}）` : '未安装'
    }`,
  );
  lines.push(
    `[${existsFile(installedServer) ? 'OK' : 'WARN'}] 已安装 MCP Server: ${
      existsFile(installedServer) ? installedServer : '未安装'
    }`,
  );
  lines.push(
    `[${existsFile(installedUi) ? 'OK' : 'WARN'}] 已安装界面文件: ${
      existsFile(installedUi) ? installedUi : '未安装'
    }`,
  );
  lines.push(
    `[${existsFile(installedHook) ? 'OK' : 'WARN'}] 已安装原生 Hook 执行器: ${
      existsFile(installedHook) ? installedHook : '未安装'
    }`,
  );
  lines.push(
    `[${existsFile(installedHooksJson) ? 'OK' : 'WARN'}] 已安装原生 hooks.json: ${
      existsFile(installedHooksJson) ? installedHooksJson : '未安装'
    }`,
  );
  lines.push(
    `[${codexReady ? 'OK' : 'INFO'}] Codex 配置: ${configPath} ${
      codexReady
        ? `（已包含 ${CODEX_TABLE_HEADER}）`
        : '（尚未写入，可用 --codex-apply 安全写入）'
    }`,
  );
  console.log(lines.join('\n'));
  if (!nodeOk) {
    process.exit(1);
  }
  if (!distOk) {
    console.log('\n提示: 首次安装前请先运行 npm install && npm run build（或 npm run install:all）。');
  } else if (
    !existsFile(installedServer) ||
    !existsFile(installedHook) ||
    !existsFile(installedHooksJson)
  ) {
    console.log('\n提示: 尚未完整安装插件（含原生 Hooks），运行 npx agent-sidecar install 即可完成用户态零权限安装。');
  }
}

/** 备份任意已有目标文件（写失败时可人工还原） */
export function backupFile(target, label) {
  if (!existsFile(target)) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${target}.bak-${stamp}-${randomBytes(4).toString('hex')}`;
  fs.copyFileSync(target, backupPath);
  if (label !== undefined) {
    console.log(`已备份原${label}到: ${backupPath}`);
  }
  return backupPath;
}

/** 备份已有 Codex 配置，写入出错时可回滚 */
export function backupCodexConfig(configPath) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  if (!existsFile(configPath)) return undefined;
  return backupFile(configPath, '配置');
}

function runCodex(options, serverBundle) {
  const configPath = defaultCodexConfigPath();
  const { entry, source } = resolveCodexServerEntry(options.pluginDir, serverBundle);
  const dataDir = resolveCodexDataDir(options);
  const block = buildCodexBlock(entry, dataDir);
  let existing = '';
  if (existsFile(configPath)) {
    try {
      existing = fs.readFileSync(configPath, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`错误: 读取 Codex 配置失败: ${configPath}: ${detail}`);
      process.exit(1);
    }
  }
  const hasNewSection =
    Boolean(existing) && hasCodexServerSection(existing, CODEX_SERVER_NAME);
  const hasLegacySection =
    Boolean(existing) && hasCodexServerSection(existing, LEGACY_CODEX_SERVER_NAME);

  console.log(`目标 Codex 配置: ${configPath}`);
  console.log(`MCP Server 入口: ${entry.replace(/\\/g, '/')}`);
  if (dataDir) {
    console.log(
      `共享数据目录: ${toPosixPath(dataDir)}（通过 --data-dir 共享，Codex 派发的 DeepSeek 流水线在多宿主工作台与 Web 镜像中实时可见）`,
    );
  } else {
    console.log(
      '共享数据目录: 未检测到 ~/.gemini/antigravity/plugin_data/agent-sidecar；如需共享可传入 --data-dir <dir>',
    );
  }
  if (source === 'missing') {
    console.log(
      '提示: 尚未找到 server.mjs（既未安装插件也未构建 dist），请先运行 npm run build 或 npx agent-sidecar install。',
    );
  } else if (source === 'dist') {
    console.log('提示: 使用仓库内 dist/server.mjs 作为入口；推荐先运行 npx agent-sidecar install 安装到用户目录。');
  }

  if (hasNewSection) {
    if (hasLegacySection) {
      console.log(
        `提示: 检测到旧版 [mcp_servers.${LEGACY_CODEX_SERVER_NAME}] 残留段，可手动删除以免重复注册 MCP Server。`,
      );
    }
    const sectionText = findCodexServerSectionText(existing, CODEX_SERVER_NAME);
    const hasDataDirFlag = sectionText.includes('--data-dir');

    if (!options.codexUpdate) {
      if (sectionText && !hasDataDirFlag) {
        if (dataDir) {
          console.log(`已存在 ${CODEX_TABLE_HEADER}，但缺少 --data-dir 共享数据目录参数。`);
          console.log(
            '提示: 运行 npx agent-sidecar install --codex-apply 或 node scripts/install.mjs --codex-update 可自动备份并原子更新现有配置段，让 Codex 与其他宿主共享同一数据目录。',
          );
        } else {
          console.log(`已存在 ${CODEX_TABLE_HEADER}，但未包含 --data-dir 共享数据目录参数。`);
          console.log(
            '提示: 运行 node scripts/install.mjs --codex-update --data-dir <dir> 可原子更新现有配置段。',
          );
        }
      } else {
        console.log(`已存在 ${CODEX_TABLE_HEADER}，无需修改（幂等跳过）。`);
      }
      return;
    }

    if (source === 'missing') {
      console.error('错误: 未找到可用的 MCP Server 入口，请先运行 npm run build 或 npx agent-sidecar install。');
      process.exit(1);
    }
    const updated = sectionText
      ? replaceCodexServerSection(existing, block, CODEX_SERVER_NAME)
      : undefined;
    if (updated === undefined) {
      console.log(
        `提示: 检测到行内表或无法定位标准 ${CODEX_TABLE_HEADER} 段，请手动将其 args 更新为包含 --data-dir 的写法。`,
      );
      return;
    }
    if (updated === existing) {
      console.log(`${CODEX_TABLE_HEADER} 已是最新，无需修改。`);
      return;
    }
    console.log(`\n将原子更新现有 TOML 段为:\n\n${block}\n`);
    backupCodexConfig(configPath);
    try {
      writeFileAtomic(configPath, updated);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`错误: 更新 Codex 配置失败: ${configPath}: ${detail}`);
      process.exit(1);
    }
    console.log(`已原子更新 Codex 配置: ${configPath}`);
    console.log('下一步: 重启 Codex 或新开对话，确认 MCP 工具列表中出现 agent_sidecar 工具。');
    return;
  }

  if (hasLegacySection) {
    const legacyHeader = `[mcp_servers.${LEGACY_CODEX_SERVER_NAME}]`;
    console.log(`检测到旧版 ${legacyHeader} 配置段。`);
    if (!options.codexUpdate && !options.codexApply) {
      console.log(
        `提示: 运行 node scripts/install.mjs --codex-update（或 npx agent-sidecar install --codex-apply）可自动备份并原子迁移为 ${CODEX_TABLE_HEADER}。`,
      );
      return;
    }
    if (source === 'missing') {
      console.error('错误: 未找到可用的 MCP Server 入口，请先运行 npm run build 或 npx agent-sidecar install。');
      process.exit(1);
    }
    const legacySectionText = findCodexServerSectionText(
      existing,
      LEGACY_CODEX_SERVER_NAME,
    );
    const updated = legacySectionText
      ? replaceCodexServerSection(existing, block, LEGACY_CODEX_SERVER_NAME)
      : undefined;
    if (updated === undefined) {
      console.log(
        `提示: 旧段为行内表或无法定位标准 ${legacyHeader} 段，请手动替换为:\n\n${block}\n`,
      );
      return;
    }
    if (updated === existing) {
      console.log(`${CODEX_TABLE_HEADER} 已是最新，无需修改。`);
      return;
    }
    console.log(`\n将原子迁移旧配置段为:\n\n${block}\n`);
    backupCodexConfig(configPath);
    try {
      writeFileAtomic(configPath, updated);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`错误: 迁移 Codex 配置失败: ${configPath}: ${detail}`);
      process.exit(1);
    }
    console.log(`已迁移 Codex 配置为 ${CODEX_TABLE_HEADER}: ${configPath}`);
    console.log('下一步: 重启 Codex 或新开对话，确认 MCP 工具列表中出现 agent_sidecar 工具。');
    return;
  }

  console.log(`\n将追加以下标准 TOML 段:\n\n${block}\n`);

  if (!options.codexApply) {
    console.log('当前仅预览（--codex），未修改任何文件；确认无误后运行 npx agent-sidecar install --codex-apply 安全写入。');
    return;
  }

  if (source === 'missing') {
    console.error('错误: 未找到可用的 MCP Server 入口，请先运行 npm run build 或 npx agent-sidecar install。');
    process.exit(1);
  }

  backupCodexConfig(configPath);
  try {
    writeFileAtomic(configPath, appendTomlBlock(existing, block));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`错误: 写入 Codex 配置失败: ${configPath}: ${detail}`);
    process.exit(1);
  }
  console.log(`已写入 Codex 配置: ${configPath}`);
  console.log('下一步: 重启 Codex 或新开对话，确认 MCP 工具列表中出现 agent_sidecar 工具。');
}

/** 预览或安全写入 Codex 定向静态协作规则（$CODEX_HOME/AGENTS.md 围栏块） */
function runCodexRules(options) {
  if (options.noRules) {
    console.log(
      '已指定 --no-rules / --mcp-only：跳过写入 Codex AGENTS.md 协作规则（不改写全局规则，保留你现有的工作流 / Maestro 等规则）。',
    );
    return;
  }
  const agentsPath = defaultCodexAgentsPath();
  let existing = '';
  if (existsFile(agentsPath)) {
    try {
      existing = fs.readFileSync(agentsPath, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`错误: 读取 Codex AGENTS.md 失败: ${agentsPath}: ${detail}`);
      process.exit(1);
    }
  }
  let result;
  try {
    result = upsertCodexPinhaofanRules(existing);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`错误: ${detail}`);
    process.exit(1);
  }
  console.log(`目标 Codex 规则文件: ${agentsPath}`);
  console.log(
    `\n围栏规则块（${CODEX_PINHAOFAN_RULES_BLOCK.split('\n').length} 行）:\n\n${CODEX_PINHAOFAN_RULES_BLOCK}\n`,
  );
  if (!options.codexRulesApply) {
    console.log(
      '当前仅预览（--codex-rules），未修改任何文件；确认无误后运行 npx agent-sidecar install --codex-rules-apply 安全写入。',
    );
    return;
  }
  if (result.action === 'unchanged') {
    console.log('AGENTS.md 中的 AgentSidecar 围栏规则块已是最新，无需修改（幂等跳过）。');
    return;
  }
  if (result.action === 'updated') {
    console.log('将原地更新 AGENTS.md 中旧的 AgentSidecar 围栏规则块（块外用户原有规则 100% 保留）。');
  } else {
    console.log('将向 AGENTS.md 追加 AgentSidecar 围栏规则块（既有用户规则 100% 保留）。');
  }
  backupFile(agentsPath, 'AGENTS.md ');
  try {
    writeFileAtomic(agentsPath, result.content);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`错误: 写入 Codex AGENTS.md 失败: ${agentsPath}: ${detail}`);
    process.exit(1);
  }
  console.log(`已原子写入 Codex 静态协作规则: ${agentsPath}（action=${result.action}）`);
  console.log('下一步: 新开 Codex 对话即可加载该定向协作规则（不改动 AGENTS.md 其他内容）。');
}

/**
 * 规范化目录后计算 16 位 sha256 哈希（与 src/hosts/http-server.ts 的 hashDataDir 保持一致）：
 * Windows 下忽略大小写并去除末尾多余分隔符，但保留根盘符（如 c:\）。
 */
export function hashDataDir(dir) {
  let normalized = path.resolve(dir);
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  while (
    normalized.length > 1 &&
    (normalized.endsWith(path.sep) || normalized.endsWith('/')) &&
    !/^[a-z]:[\\/]$/i.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/** 探测已有 AgentSidecar Web 工作台（1500ms 超时；非 AgentSidecar/异常一律返回 undefined） */
export async function probeWebHealth(port, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
    });
    if (!resp.ok) return undefined;
    const data = await resp.json();
    if (!data || data.ok !== true) return undefined;
    if (data.app !== APP_NAME && data.app !== LEGACY_APP_NAME) return undefined;
    return data;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** web 子命令的数据目录：显式 --data-dir > 环境变量 > 含历史数据的新/旧共享目录 > 统一默认新目录（与 Server 默认一致） */
export function resolveWebDataDir(options = {}) {
  if (options.dataDir) return options.dataDir;
  const envDir =
    process.env.AGENT_SIDECAR_DATA_DIR?.trim() ||
    process.env.PINHAOFAN_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const antigravityDir = defaultAntigravityDataDir();
  if (dataDirHasHistory(antigravityDir)) return antigravityDir;
  const legacyAntigravity = legacyAntigravityDataDir();
  if (dataDirHasHistory(legacyAntigravity)) return legacyAntigravity;
  const legacyHome = path.join(os.homedir(), `.${LEGACY_APP_NAME}`);
  if (dataDirHasHistory(legacyHome)) return legacyHome;
  const homeDir = path.join(os.homedir(), `.${APP_NAME}`);
  if (dataDirHasHistory(homeDir)) return homeDir;
  return antigravityDir;
}

async function runWeb(options, serverBundle) {
  const port = options.port ?? DEFAULT_WEB_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('错误: --port 必须是 1-65535 之间的整数');
    process.exit(1);
  }
  const dataDir = resolveWebDataDir(options);
  const url = `http://127.0.0.1:${port}`;
  const health = await probeWebHealth(port);
  if (
    health &&
    typeof health.dataDirHash === 'string' &&
    health.dataDirHash === hashDataDir(dataDir)
  ) {
    console.log('检测到同数据目录的 AgentSidecar Web 工作台已在运行，直接复用（不重复起进程）:');
    console.log(`  ${url}`);
    console.log(`  数据目录: ${toPosixPath(dataDir)}`);
    return;
  }
  const { entry, source } = resolveCodexServerEntry(options.pluginDir, serverBundle);
  if (source === 'missing') {
    console.error(
      '错误: 未找到 server.mjs（既未安装插件也未构建 dist），请先运行 npm run build 或 npx agent-sidecar install。',
    );
    process.exit(1);
  }
  console.log('AgentSidecar 固定端口单例 Web 工作台（Ctrl+C 优雅退出）:');
  console.log(`  固定书签地址: ${url}`);
  console.log(`  数据目录: ${toPosixPath(dataDir)}`);
  console.log(`  Server 入口: ${entry.replace(/\\/g, '/')}`);
  if (health) {
    console.log(
      `  提示: 端口 ${port} 已被其他程序或不同数据目录的实例占用，server 会自动降级到随机端口（请留意下方实际地址日志）。`,
    );
  }
  const child = spawn(
    process.execPath,
    [entry, '--http-only', `--port=${port}`, `--data-dir=${dataDir}`],
    { stdio: 'inherit' },
  );
  const forwardSignal = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // 子进程已退出时忽略
    }
  };
  process.once('SIGINT', () => forwardSignal('SIGINT'));
  process.once('SIGTERM', () => forwardSignal('SIGTERM'));
  child.on('error', (error) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`错误: 启动 Web 工作台失败: ${detail}`);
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

function runInstall(options, serverBundle, uiBundle, hookBundle) {
  if (!existsFile(serverBundle) || !existsFile(uiBundle) || !existsFile(hookBundle)) {
    console.error('错误: 缺少构建产物 dist/server.mjs、dist/index.html 或 dist/hook.mjs，请先运行 npm run build（或 npm run install:all）。');
    process.exit(1);
  }

  const pluginSrcDir = path.join(ROOT_DIR, 'plugin');
  if (!fs.existsSync(pluginSrcDir)) {
    console.error(`错误: 未找到插件源目录: ${pluginSrcDir}`);
    process.exit(1);
  }
  const hookConfigSrc = path.join(pluginSrcDir, 'hooks.json');
  if (!existsFile(hookConfigSrc)) {
    console.error(`错误: 未找到原生钩子清单: ${hookConfigSrc}`);
    process.exit(1);
  }

  let installed;
  try {
    installed = installPluginFiles({ pluginDir: options.pluginDir, rootDir: ROOT_DIR });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`错误: ${detail}`);
    process.exit(1);
  }

  console.log(`✅ 已安装 Antigravity 插件到用户目录（零管理员权限）: ${installed.pluginDir}`);
  console.log(`   - 插件版本: ${installed.version}`);
  console.log(`   - 插件清单: ${installed.pluginManifest}`);
  console.log(`   - MCP Server 入口: ${installed.serverEntry}`);
  console.log(`   - 原生 Hook 执行器: ${installed.hookEntry}`);
  console.log(`   - 原生 hooks.json: ${installed.hooksConfigEntry}`);
  printPosixCliLinkResult(ensurePosixCliLink(ROOT_DIR));
  const legacyPlugin = legacyPluginDir();
  if (
    isExistingDir(legacyPlugin) &&
    path.resolve(legacyPlugin) !== path.resolve(installed.pluginDir)
  ) {
    console.log(`⚠️  检测到旧版插件目录: ${legacyPlugin}`);
    console.log('    如不再使用可手动清理旧插件，避免新旧插件同时加载导致双开抢端口。');
  }
  console.log('');
  console.log('下一步（极简 3 步）:');
  console.log('1) Antigravity：重载或重启 IDE，在对话中让 AI 调用 workbench_open（或直接说“用 AgentSidecar ratio-10 帮我完成当前任务”）。');
  console.log('2) Codex：先预览再安全写入 MCP 配置（会自动备份原 config.toml），并同步定向静态协作规则:');
  console.log('     npx agent-sidecar install --codex');
  console.log('     npx agent-sidecar install --codex-apply');
  console.log('     npx agent-sidecar install --codex-rules-apply');
  console.log('   （若之前已写入旧配置，可用 --codex-update 原子补上共享 --data-dir 或迁移旧段）');
  console.log('3) 自检：npx agent-sidecar doctor；随时用 npx agent-sidecar open 打开固定端口 Web 工作台 http://127.0.0.1:3777');
  console.log(`   回滚：删除目录 ${installed.pluginDir} 即可，不会改动 Antigravity 的 config.json。`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
    console.error(
      `错误: Node.js 版本过低（当前 v${process.versions.node}），需要 >= v${MIN_NODE_MAJOR}。`,
    );
    process.exit(1);
  }

  const serverBundle = path.join(ROOT_DIR, 'dist', 'server.mjs');
  const uiBundle = path.join(ROOT_DIR, 'dist', 'index.html');
  const hookBundle = path.join(ROOT_DIR, 'dist', 'hook.mjs');

  if (options.web) {
    void runWeb(options, serverBundle);
    return;
  }
  if (options.check) {
    runCheck(options, serverBundle, uiBundle, hookBundle);
  } else if (options.codexRules) {
    runCodexRules(options);
  } else if (options.codexPreview || options.codexApply || options.codexUpdate) {
    runCodex(options, serverBundle);
  } else {
    runInstall(options, serverBundle, uiBundle, hookBundle);
  }
}

const isDirectExecution = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const entryPath = fs.realpathSync(entryArg);
    const selfPath = fs.realpathSync(__filename);
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === selfPath.toLowerCase()
      : entryPath === selfPath;
  } catch {
    const entryResolved = path.resolve(entryArg);
    const selfResolved = path.resolve(__filename);
    return process.platform === 'win32'
      ? entryResolved.toLowerCase() === selfResolved.toLowerCase()
      : entryResolved === selfResolved;
  }
})();

if (isDirectExecution) {
  main();
}
