import fs from 'node:fs';
import path from 'node:path';
import type {
  AdapterProbeStatus,
  CliOutputParserKind,
  DiscoveredCli,
} from '../shared/types.js';
import { readSidecarEnv } from '../shared/env.js';
import type { AdapterRegistry, WorkerAdapter } from './registry.js';
import { CustomCliAdapter } from './custom-cli.js';
import { resolveDshBin } from './dsh.js';

const WINDOWS_EXEC_EXTENSIONS = ['.exe', '.cmd', '.ps1', '.bat'];

/** v2.0.0：本机 CLI 安装提示与文档链接（跨平台通用，不含任何本机个人路径） */
export interface CliInstallInfo {
  installHint: string;
  docsUrl?: string;
}

export const CLI_INSTALL_INFO: Record<string, CliInstallInfo> = {
  reasonix: {
    installHint:
      'Reasonix CLI（请通过官方渠道安装并确保 reasonix 可执行文件在 PATH 中）',
  },
  dsh: {
    installHint: 'DeepSeek Harness CLI (dsh)：按 DeepSeek Harness 官方渠道安装，并确保 dsh 在 PATH 中（或用 AGENT_SIDECAR_DSH_BIN 指定路径）',
  },
  codex: {
    installHint: 'npm i -g @openai/codex',
    docsUrl: 'https://github.com/openai/codex',
  },
  claude: {
    installHint: 'npm i -g @anthropic-ai/claude-code',
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
  },
  gemini: {
    installHint: 'npm i -g @google/gemini-cli',
    docsUrl: 'https://github.com/google-gemini/gemini-cli',
  },
  opencode: {
    installHint: 'npm i -g opencode-ai（或按 OpenCode 官方文档安装）',
    docsUrl: 'https://opencode.ai',
  },
  pi: {
    installHint: 'npm i -g @mariozechner/pi-coding-agent（Pi CLI）',
    docsUrl: 'https://www.npmjs.com/package/@mariozechner/pi-coding-agent',
  },
};

/** v2.0.0：派发子 Agent 时自动回退到本机可用外部 CLI 的固定优先级 */
export const LOCAL_CLI_FALLBACK_PRIORITY: readonly string[] = [
  'reasonix',
  'dsh',
  'codex',
  'claude',
  'gemini',
  'opencode',
  'pi',
];

/** 按 id 读取 CLI 安装提示（内置适配器 + 外部常见 CLI） */
export function getCliInstallInfo(id: string): CliInstallInfo | undefined {
  const key = typeof id === 'string' ? id.trim().toLowerCase() : '';
  if (!key) return undefined;
  return CLI_INSTALL_INFO[key];
}

export interface CommonCliCandidate extends DiscoveredCli {
  id: string;
  displayName: string;
  command: string;
  installHint?: string;
  docsUrl?: string;
}

/** 常见但默认未注册的本机 CLI：探测到后以 registered=false 附在矩阵末尾，提示可零代码接入 */
export const COMMON_UNREGISTERED_CLIS: CommonCliCandidate[] = [
  {
    id: 'claude',
    displayName: 'Claude Code CLI',
    command: 'claude',
    ...CLI_INSTALL_INFO.claude,
  },
  {
    id: 'pi',
    displayName: 'Pi CLI',
    command: 'pi',
    ...CLI_INSTALL_INFO.pi,
  },
  {
    id: 'opencode',
    displayName: 'OpenCode CLI',
    command: 'opencode',
    ...CLI_INSTALL_INFO.opencode,
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    command: 'gemini',
    ...CLI_INSTALL_INFO.gemini,
  },
];

/** v1.4.0：内置零配置 CLI 接入配方（用户一键接入主流本机 CLI 时无需手填参数模板） */
export interface BuiltinCliRecipe {
  id: string;
  displayName: string;
  argsTemplate: string[];
  resumeArgsTemplate?: string[];
  parser: CliOutputParserKind;
}

export const BUILTIN_CLI_RECIPES: readonly BuiltinCliRecipe[] = [
  {
    id: 'opencode',
    displayName: 'OpenCode CLI',
    argsTemplate: ['run', '{prompt}'],
    parser: 'plain-text',
  },
  {
    id: 'pi',
    displayName: 'Pi CLI',
    argsTemplate: ['-p', '{prompt}'],
    parser: 'plain-text',
  },
  {
    id: 'claude',
    displayName: 'Claude Code CLI',
    argsTemplate: ['-p', '{prompt}', '--output-format', 'stream-json', '--verbose'],
    resumeArgsTemplate: [
      '-p',
      '{prompt}',
      '--resume',
      '{sessionId}',
      '--output-format',
      'stream-json',
      '--verbose',
    ],
    parser: 'plain-text',
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    argsTemplate: ['-p', '{prompt}', '--output-format', 'stream-json'],
    parser: 'plain-text',
  },
];

/** 按 id 查找内置零配置 CLI 配方（返回副本，避免调用方修改污染全局常量） */
export function getBuiltinCliRecipe(id: string): BuiltinCliRecipe | undefined {
  const key = typeof id === 'string' ? id.trim().toLowerCase() : '';
  if (!key) return undefined;
  const recipe = BUILTIN_CLI_RECIPES.find((item) => item.id === key);
  if (!recipe) return undefined;
  return {
    ...recipe,
    argsTemplate: [...recipe.argsTemplate],
    ...(recipe.resumeArgsTemplate
      ? { resumeArgsTemplate: [...recipe.resumeArgsTemplate] }
      : {}),
  };
}

const UNREGISTERED_CAPABILITIES: AdapterProbeStatus['capabilities'] = {
  streaming: false,
  resume: false,
  review: false,
  metrics: false,
  thinking: false,
};

function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** 生成候选路径变体：Windows 下无扩展名命令自动补查 .exe / .cmd / .ps1 / .bat */
function candidateVariants(target: string): string[] {
  const trimmed = target.trim();
  if (!trimmed) return [];
  if (process.platform !== 'win32') return [trimmed];
  if (path.extname(trimmed)) return [trimmed];
  return [
    ...WINDOWS_EXEC_EXTENSIONS.map((ext) => `${trimmed}${ext}`),
    trimmed,
  ];
}

function resolveCandidateFile(candidate: string): string | undefined {
  for (const variant of candidateVariants(candidate)) {
    if (isExistingFile(variant)) return path.resolve(variant);
  }
  return undefined;
}

/**
 * 安全扫描可执行文件真实路径（纯文件系统检查，绝不调用 shell / where / which）：
 * 1) 绝对路径直接检查；
 * 2) 依次检查 extraCandidates；
 * 3) 无路径分隔符时遍历 process.env.PATH 各目录，Windows 自动补查常见脚本扩展名。
 */
export function resolveExecutableOnPath(
  command: string,
  extraCandidates: string[] = [],
): string | undefined {
  if (typeof command !== 'string') return undefined;
  const raw = command.trim();
  if (!raw || /[\0\r\n]/.test(raw)) return undefined;

  if (path.isAbsolute(raw)) {
    const direct = resolveCandidateFile(raw);
    if (direct) return direct;
  }

  if (Array.isArray(extraCandidates)) {
    for (const candidate of extraCandidates) {
      if (typeof candidate !== 'string') continue;
      const found = resolveCandidateFile(candidate);
      if (found) return found;
    }
  }

  if (raw.includes('/') || raw.includes('\\')) {
    return resolveCandidateFile(raw);
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  for (const entry of pathEnv.split(path.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const found = resolveCandidateFile(path.join(dir, raw));
    if (found) return found;
  }
  return undefined;
}

function resolveReasonixExecutable(): string | undefined {
  const extras: string[] = [];
  const envJs = readSidecarEnv('REASONIX_JS');
  if (envJs) extras.push(envJs);
  return resolveExecutableOnPath('reasonix', extras);
}

function resolveCodexExecutable(): string | undefined {
  const extras: string[] = [];
  const envJs = readSidecarEnv('CODEX_JS');
  if (envJs) extras.push(envJs);
  return resolveExecutableOnPath('codex', extras);
}

function resolveDshExecutable(): string | undefined {
  const resolved = resolveDshBin();
  const script = resolved.prefixArgs.find((arg) => /\.(?:c|m)?js$/i.test(arg));
  if (script && isExistingFile(script)) return path.resolve(script);
  return resolveExecutableOnPath(resolved.bin);
}

function baseStatus(adapter: WorkerAdapter): AdapterProbeStatus {
  const installInfo = getCliInstallInfo(adapter.id);
  return {
    id: adapter.id,
    displayName: adapter.displayName,
    ...(adapter.harness ? { harness: adapter.harness } : {}),
    executionMode: adapter.executionMode,
    available: false,
    registered: true,
    ...(installInfo ? { installHint: installInfo.installHint } : {}),
    ...(installInfo?.docsUrl ? { docsUrl: installInfo.docsUrl } : {}),
    capabilities: { ...adapter.capabilities },
  };
}

function withCliResolution(
  base: AdapterProbeStatus,
  resolvedPath: string | undefined,
  missingReason: string,
): AdapterProbeStatus {
  if (resolvedPath) {
    return {
      ...base,
      available: true,
      resolvedPath,
      reason: '已在本机找到可执行文件',
    };
  }
  return { ...base, available: false, reason: missingReason };
}

function probeOpenAICompat(base: AdapterProbeStatus): AdapterProbeStatus {
  const configured: string[] = [];
  if (process.env.OPENAI_API_KEY?.trim()) configured.push('OPENAI_API_KEY');
  if (process.env.GROK_API_KEY?.trim()) configured.push('GROK_API_KEY');
  if (configured.length > 0) {
    return {
      ...base,
      available: true,
      reason: `已配置 ${configured.join(' / ')}`,
    };
  }
  return {
    ...base,
    available: false,
    reason: '未配置 OPENAI_API_KEY 或 GROK_API_KEY 环境变量',
  };
}

function probeRegisteredAdapter(adapter: WorkerAdapter): AdapterProbeStatus {
  const base = baseStatus(adapter);

  if (adapter.executionMode === 'host-delegated') {
    return {
      ...base,
      available: true,
      reason: '由当前宿主平台内置模型托管',
    };
  }

  if (adapter instanceof CustomCliAdapter) {
    const resolvedPath = resolveExecutableOnPath(adapter.spec.command);
    return withCliResolution(
      base,
      resolvedPath,
      `未在本机找到自定义 CLI 可执行文件：${adapter.spec.command}`,
    );
  }

  if (adapter.id === 'openai-compat') {
    return probeOpenAICompat(base);
  }

  if (adapter.id === 'reasonix') {
    return withCliResolution(
      base,
      resolveReasonixExecutable(),
      '未在本机 PATH 中找到 reasonix 可执行文件',
    );
  }
  if (adapter.id === 'codex') {
    return withCliResolution(
      base,
      resolveCodexExecutable(),
      '未在本机 PATH 中找到 codex 可执行文件',
    );
  }
  if (adapter.id === 'dsh') {
    return withCliResolution(
      base,
      resolveDshExecutable(),
      '未在本机 PATH 中找到 dsh 可执行文件',
    );
  }

  return withCliResolution(
    base,
    resolveExecutableOnPath(adapter.id),
    `未在本机 PATH 中找到 ${adapter.id} 可执行文件`,
  );
}

/**
 * 探测已注册适配器 + 常见未注册本机 CLI 的可用性矩阵。
 * 已注册项保持原注册顺序；未注册候选以 registered=false 附在末尾。
 */
export function probeAdapters(registry: AdapterRegistry): AdapterProbeStatus[] {
  const statuses = registry.list().map(probeRegisteredAdapter);
  const registeredIds = new Set(statuses.map((status) => status.id));

  for (const candidate of COMMON_UNREGISTERED_CLIS) {
    if (registeredIds.has(candidate.id)) continue;
    const resolvedPath = resolveExecutableOnPath(candidate.command);
    const installInfo = getCliInstallInfo(candidate.id);
    statuses.push({
      id: candidate.id,
      displayName: candidate.displayName,
      executionMode: 'local',
      available: Boolean(resolvedPath),
      ...(resolvedPath ? { resolvedPath } : {}),
      reason: resolvedPath
        ? '本机已安装但尚未注册，可用 adapter_register_cli 零代码接入'
        : '未在本机 PATH 中找到可执行文件',
      ...(installInfo ? { installHint: installInfo.installHint } : {}),
      ...(installInfo?.docsUrl ? { docsUrl: installInfo.docsUrl } : {}),
      registered: false,
      capabilities: { ...UNREGISTERED_CAPABILITIES },
    });
  }

  return statuses;
}
