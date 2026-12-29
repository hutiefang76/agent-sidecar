#!/usr/bin/env node
// AgentSidecar（agent-sidecar，兼容旧名 agent-pinhaofan）Antigravity 原生 Hooks 执行器。
// 约定：从 stdin 读取 JSON payload，只向 stdout 输出合法 JSON（protojson），
// 并且永远以 exit 0 退出；任何未预期异常 fail-open 输出 {}，绝不阻塞用户会话。
// v0.3.1：只保留 PreToolUse（动作级直改文件门禁）与 Stop（防忘等），
// 彻底移除 SessionStart / PreInvocation 动态注入，保证 100% KV Prompt Cache 零破坏。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTelemetry } from '../core/defaults.js';
import { readSidecarEnv } from '../shared/env.js';
import { resolveSidecarDataDir } from '../shared/paths.js';
import { evaluateActionGovernanceDecision } from '../core/supervisor.js';
import type {
  AgentRunRecord,
  PipelineRecord,
  TelemetryConfig,
} from '../shared/types.js';

export interface HookToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown> | string;
  arguments?: Record<string, unknown> | string;
  [key: string]: unknown;
}

export interface HookPayload {
  hookEventName?: string;
  conversationId?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  invocationNum?: number;
  toolCall?: HookToolCall;
  terminationReason?: string;
  continuationActive?: boolean;
  cwd?: string;
  [key: string]: unknown;
}

export interface HookOptions {
  dataDir?: string;
  stateFilePath?: string;
}

export type HookResponse = Record<string, unknown>;

interface HookStateEntry {
  /** 会话重置游标：最近一次廉价子 Agent 派发时间戳 + 宿主 transcript 基线字节数 */
  resetKey: string;
  /** 自该游标以来主 AI 已直接涉及修改的去重文件路径 */
  editedFiles: string[];
}

type HookState = Record<string, HookStateEntry>;

const EDITABLE_TOOL_NAMES = new Set(['edit_file', 'write_file']);
const TARGET_PATH_KEYS = [
  'Path',
  'path',
  'filePath',
  'target_file',
  'TargetFile',
];

function resolveDataDir(options?: HookOptions): string {
  const fromOptions = options?.dataDir?.trim();
  if (fromOptions) return fromOptions;
  // 优先级：显式 dataDir > AGENT_SIDECAR_DATA_DIR（旧 PINHAOFAN_DATA_DIR 兜底）> 宿主 PLUGIN_DATA > 默认目录（兼容老数据目录）
  const fromEnv = readSidecarEnv('DATA_DIR');
  if (fromEnv) return fromEnv;
  const pluginData = process.env.PLUGIN_DATA?.trim();
  if (pluginData) return pluginData;
  return resolveSidecarDataDir();
}

function readJsonSafe<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function loadTelemetry(dataDir: string): TelemetryConfig {
  const config = readJsonSafe<{ telemetry?: Partial<TelemetryConfig> }>(
    path.join(dataDir, 'config.json'),
  );
  return normalizeTelemetry(config?.telemetry);
}

function listAgentsLightweight(agentsDir: string): AgentRunRecord[] {
  let files: string[];
  try {
    files = fs
      .readdirSync(agentsDir)
      .filter((file) => file.endsWith('.json'));
  } catch {
    return [];
  }
  const agents: AgentRunRecord[] = [];
  for (const file of files) {
    const agent = readJsonSafe<AgentRunRecord>(path.join(agentsDir, file));
    if (agent) agents.push(agent);
  }
  return agents;
}

interface ConversationSnapshot {
  entries: Array<{ pipeline: PipelineRecord; agents: AgentRunRecord[] }>;
  baselineBytes: number;
  /** 该会话全部 cheap 子 Agent 中最大的 createdAt（空串表示尚未派发过） */
  latestCheapSpawnAt: string;
  hasActiveCheapAgent: boolean;
  runningLocalAgents: number;
}

function scanConversationRuns(
  dataDir: string,
  conversationId: string,
): ConversationSnapshot {
  const empty: ConversationSnapshot = {
    entries: [],
    baselineBytes: 0,
    latestCheapSpawnAt: '',
    hasActiveCheapAgent: false,
    runningLocalAgents: 0,
  };
  if (!conversationId) return empty;

  const runsDir = path.join(dataDir, 'runs');
  let pipelineDirs: string[];
  try {
    pipelineDirs = fs
      .readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(runsDir, entry.name));
  } catch {
    return empty;
  }

  const entries: ConversationSnapshot['entries'] = [];
  let baselineBytes = 0;
  let latestCheapSpawnAt = '';
  let hasActiveCheapAgent = false;
  let runningLocalAgents = 0;

  for (const pipelineDir of pipelineDirs) {
    const pipeline = readJsonSafe<PipelineRecord>(
      path.join(pipelineDir, 'pipeline.json'),
    );
    if (!pipeline || pipeline.hostConversationId !== conversationId) continue;
    const agents = listAgentsLightweight(path.join(pipelineDir, 'agents'));
    entries.push({ pipeline, agents });

    const candidateBaseline =
      pipeline.lastSpawnHostBytes ?? pipeline.primaryHostBaselineBytes ?? 0;
    if (
      typeof candidateBaseline === 'number' &&
      Number.isFinite(candidateBaseline) &&
      candidateBaseline > baselineBytes
    ) {
      baselineBytes = candidateBaseline;
    }

    for (const agent of agents) {
      if (agent.costTier === 'cheap') {
        if (
          typeof agent.createdAt === 'string' &&
          agent.createdAt > latestCheapSpawnAt
        ) {
          latestCheapSpawnAt = agent.createdAt;
        }
        if (agent.status === 'running') {
          hasActiveCheapAgent = true;
        }
      }
      if (
        pipeline.status === 'active' &&
        agent.executionMode === 'local' &&
        agent.status === 'running'
      ) {
        runningLocalAgents += 1;
      }
    }
  }

  return {
    entries,
    baselineBytes,
    latestCheapSpawnAt,
    hasActiveCheapAgent,
    runningLocalAgents,
  };
}

function resolveStateFilePath(
  payload: HookPayload,
  dataDir: string,
  options?: HookOptions,
): string {
  const explicit = options?.stateFilePath?.trim();
  if (explicit) return explicit;
  const artifactDir =
    typeof payload.artifactDirectoryPath === 'string'
      ? payload.artifactDirectoryPath.trim()
      : '';
  if (artifactDir) {
    // 兼容旧状态文件名，保证升级后 hook 计数状态不丢失
    return path.join(artifactDir, 'scratch', '.pinhaofan_hook_state.json');
  }
  return path.join(dataDir, '.pinhaofan_hook_state.json');
}

function readHookState(stateFilePath: string): HookState {
  const raw = readJsonSafe<unknown>(stateFilePath);
  const state: HookState = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) {
      continue;
    }
    const rec = value as Record<string, unknown>;
    if (typeof rec.resetKey !== 'string') continue;
    const editedFiles = Array.isArray(rec.editedFiles)
      ? rec.editedFiles.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : [];
    state[key] = {
      resetKey: rec.resetKey,
      editedFiles: Array.from(new Set(editedFiles)),
    };
  }
  return state;
}

function writeHookState(stateFilePath: string, state: HookState): void {
  try {
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // 状态文件写入失败不影响 Hook fail-open
  }
}

function collectToolArgumentRecords(
  toolCall: HookToolCall | undefined,
): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  if (!toolCall) return records;
  for (const raw of [toolCall.args, toolCall.arguments]) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      records.push(raw as Record<string, unknown>);
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // 非 JSON 字符串参数忽略，继续尝试下一个字段来源
      }
    }
  }
  records.push(toolCall as Record<string, unknown>);
  return records;
}

function extractTargetFilePath(toolCall: HookToolCall | undefined): string {
  for (const record of collectToolArgumentRecords(toolCall)) {
    for (const key of TARGET_PATH_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

/** 规范化目标文件路径：path.resolve + Windows 大小写归一，保证去重稳定 */
function normalizeTargetFilePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  let resolved: string;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    resolved = trimmed;
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const ANTIGRAVITY_BRAIN_SCRATCH_PATTERN =
  /\/\.gemini\/antigravity\/brain\/[^/]+\/scratch\/.+/i;

/** 统一分隔符为 /，供临时草稿目录边界比较使用 */
function normalizeScratchPath(rawPath: string): string {
  return normalizeTargetFilePath(rawPath).replace(/\\/g, '/');
}

/** 判断目标路径是否位于指定目录内部（带分隔符边界，避免 scratch2 前缀碰撞） */
function isPathInsideDirectory(
  normalizedTarget: string,
  normalizedDirectory: string,
): boolean {
  if (!normalizedTarget || !normalizedDirectory) return false;
  const directoryPrefix = normalizedDirectory.endsWith('/')
    ? normalizedDirectory
    : `${normalizedDirectory}/`;
  return normalizedTarget.startsWith(directoryPrefix);
}

/** 临时草稿/测试目录豁免：artifactDirectoryPath/scratch 与 Antigravity brain scratch 内部 */
function isScratchArtifactPath(
  targetFile: string,
  artifactDirectoryPath?: string,
): boolean {
  const normalizedTarget = normalizeScratchPath(targetFile);
  if (!normalizedTarget) return false;

  const normalizedArtifactDir = artifactDirectoryPath
    ? normalizeScratchPath(artifactDirectoryPath)
    : '';
  if (normalizedArtifactDir) {
    const scratchDir = `${normalizedArtifactDir.replace(/\/+$/, '')}/scratch`;
    if (isPathInsideDirectory(normalizedTarget, scratchDir)) return true;
  }

  return ANTIGRAVITY_BRAIN_SCRATCH_PATTERN.test(normalizedTarget);
}

function buildEditedFileKey(
  payload: HookPayload,
  normalizedTargetPath: string,
): string {
  if (normalizedTargetPath) return normalizedTargetPath;
  const rawId = payload.toolCall?.id;
  return typeof rawId === 'string' && rawId.trim() ? rawId.trim() : 'unknown';
}

function handlePreToolUse(
  payload: HookPayload,
  options?: HookOptions,
): HookResponse {
  const toolName =
    typeof payload.toolCall?.name === 'string'
      ? payload.toolCall.name.trim().toLowerCase()
      : '';
  // 只对改码写文件动作生效，其余所有只读 / 命令 / 搜索 / 编排 / 浏览器工具直接放行
  if (!EDITABLE_TOOL_NAMES.has(toolName)) {
    return { decision: 'allow' };
  }

  const targetFile = extractTargetFilePath(payload.toolCall);
  const artifactDirectoryPath =
    typeof payload.artifactDirectoryPath === 'string'
      ? payload.artifactDirectoryPath
      : undefined;
  // 临时草稿/测试目录豁免：直接放行且不写入 editedFiles，不消耗项目文件审批配额
  if (isScratchArtifactPath(targetFile, artifactDirectoryPath)) {
    return { decision: 'allow' };
  }

  const dataDir = resolveDataDir(options);
  const telemetry = loadTelemetry(dataDir);
  const conversationId =
    typeof payload.conversationId === 'string'
      ? payload.conversationId.trim()
      : '';
  const snapshot = scanConversationRuns(dataDir, conversationId);
  const currentResetKey = `${snapshot.latestCheapSpawnAt}|${snapshot.baselineBytes}`;

  const stateFilePath = resolveStateFilePath(payload, dataDir, options);
  const state = readHookState(stateFilePath);
  const stateKey = conversationId || '__default__';
  const stored = state[stateKey];
  const resetFiles =
    !stored || snapshot.hasActiveCheapAgent || stored.resetKey !== currentResetKey;

  const normalizedTargetPath = normalizeTargetFilePath(targetFile);
  const fileKey = buildEditedFileKey(payload, normalizedTargetPath);

  const editedFiles = new Set<string>(resetFiles ? [] : stored.editedFiles);
  const candidateFiles = new Set<string>(editedFiles);
  candidateFiles.add(fileKey);
  const distinctEditedFilesCount = candidateFiles.size;

  const decision = evaluateActionGovernanceDecision({
    telemetry,
    conversationId: conversationId || undefined,
    distinctEditedFilesCount,
    hasActiveCheapAgent: snapshot.hasActiveCheapAgent,
  });

  const persistFiles = (): void => {
    state[stateKey] = {
      resetKey: currentResetKey,
      editedFiles: Array.from(candidateFiles),
    };
    writeHookState(stateFilePath, state);
  };

  // 重置游标或创建新状态时，即使后面被拦截也应落盘被清空后的计数
  const persistResetIfNeeded = (): void => {
    if (!resetFiles) return;
    state[stateKey] = {
      resetKey: currentResetKey,
      editedFiles: Array.from(editedFiles),
    };
    writeHookState(stateFilePath, state);
  };

  if (decision.mode === 'off' || decision.mode === 'remind') {
    persistFiles();
    return { decision: 'allow' };
  }
  if (decision.level === 'block' && decision.mode === 'enforce') {
    // 被拒绝的文件不写入 editedFiles，保持真实计数
    persistResetIfNeeded();
    return {
      decision: 'deny',
      reason: `🛑 [AgentSidecar动作门禁] ${decision.reason}`,
    };
  }
  if (
    decision.level === 'ask' ||
    (decision.level === 'block' && decision.mode === 'ask')
  ) {
    // 先记录本次文件：若用户选择放行，后续计数递增准确
    persistFiles();
    return {
      decision: 'force_ask',
      reason: `⚠️ [AgentSidecar动作审批] ${decision.reason}`,
    };
  }
  persistFiles();
  return { decision: 'allow' };
}

function handleStop(payload: HookPayload, options?: HookOptions): HookResponse {
  const dataDir = resolveDataDir(options);
  const telemetry = loadTelemetry(dataDir);
  if (telemetry.stopGuardEnabled === false) return {};
  if (payload.continuationActive === true) return {};
  if (payload.terminationReason !== 'NO_TOOL_CALL') return {};

  const conversationId =
    typeof payload.conversationId === 'string'
      ? payload.conversationId.trim()
      : '';
  if (!conversationId) return {};
  const snapshot = scanConversationRuns(dataDir, conversationId);
  const runningCount = snapshot.runningLocalAgents;
  if (runningCount <= 0) return {};
  return {
    decision: 'continue',
    reason: `⚠️ [AgentSidecar防忘等] 当前会话仍有 ${runningCount} 个外部子 Agent 正在运行，请先调用 pipeline_wait 等待终态后再结束本轮回复。`,
  };
}

/** 可单测的纯处理函数：按 hookEventName 分发到对应事件处理器，任何异常 fail-open 返回 {} */
export function handleHookPayload(
  payload: HookPayload,
  options?: HookOptions,
): HookResponse {
  try {
    if (!payload || typeof payload !== 'object') return {};
    switch (payload.hookEventName) {
      case 'SessionStart':
      case 'PreInvocation':
        // 静态规则已固定在 rules/AGENTS.md，Conversation ID 已在 <user_information>：
        // 思考前零动态注入，100% 避免破坏前缀 KV 缓存与每轮起进程延迟。
        return {};
      case 'PreToolUse':
        return handlePreToolUse(payload, options);
      case 'Stop':
        return handleStop(payload, options);
      default:
        return {};
    }
  } catch {
    return {};
  }
}

function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    const entryResolved = fs.realpathSync(entryArg);
    const selfResolved = fs.realpathSync(selfPath);
    return process.platform === 'win32'
      ? entryResolved.toLowerCase() === selfResolved.toLowerCase()
      : entryResolved === selfResolved;
  } catch {
    const entryResolved = path.resolve(entryArg);
    const selfResolved = path.resolve(selfPath);
    return process.platform === 'win32'
      ? entryResolved.toLowerCase() === selfResolved.toLowerCase()
      : entryResolved === selfResolved;
  }
}

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise<string>((resolve) => {
    let data = '';
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve(data);
    };
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk: string) => {
        data += chunk;
      });
      process.stdin.on('end', finish);
      process.stdin.on('close', finish);
      process.stdin.on('error', finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

async function main(): Promise<void> {
  let output: HookResponse = {};
  try {
    const raw = (await readStdin()).trim();
    if (raw) {
      output = handleHookPayload(JSON.parse(raw) as HookPayload);
    }
  } catch {
    output = {};
  }

  const text = JSON.stringify(output);
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(done, 300);
    const unrefTimer = timer as unknown as { unref?: () => void };
    if (typeof unrefTimer.unref === 'function') unrefTimer.unref();
    try {
      process.stdout.write(text, () => {
        clearTimeout(timer);
        done();
      });
    } catch {
      clearTimeout(timer);
      done();
    }
  });
  process.exit(0);
}

if (isDirectExecution()) {
  main().catch(() => {
    try {
      process.stdout.write('{}');
    } catch {
      // 输出失败也静默退出，绝不阻塞用户会话
    }
    process.exit(0);
  });
}
