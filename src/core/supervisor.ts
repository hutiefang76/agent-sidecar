import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  GovernanceMode,
  PipelineRecord,
  RatioBreakdown,
  TelemetryConfig,
} from '../shared/types.js';
import { normalizeTelemetry } from './defaults.js';

/** 疑似绕过拼好饭直接干重活的单次增量估算 Token 阈值 */
export const SUPERVISOR_BYPASS_TOKEN_THRESHOLD = 25000;
/** 强模型实测占比超出目标档位的容忍缓冲 */
export const SUPERVISOR_RATIO_ALERT_BUFFER = 0.05;

/**
 * 冷启动预热门槛（Warmup Gate，纯内存 O(1)，不新开定时器、不扫磁盘）：
 * 1. 强模型绝对消耗过低时不判定占比超标（既有单测最低量级为 MCP 交互成本下限 200 Token，
 *    故门槛必须低于 200 才能保住既有超标断言；流水线刚创建 89 Token 起步场景必然落在门槛内）；
 * 2. 存在运行中的廉价子 Agent 且尚未回报第一笔 usage（cheapTokens === 0）时跳过占比告警；
 * 3. 流水线创建不足 20 秒且强模型消耗 < 5000、尚无廉价消耗时静默不告警。
 */
export const SUPERVISOR_WARMUP_MIN_STRONG_TOKENS = 200;
export const SUPERVISOR_WARMUP_WINDOW_MS = 20_000;
export const SUPERVISOR_WARMUP_WINDOW_MAX_STRONG_TOKENS = 5_000;

/** 轻量内存结果缓存上限（按输入摘要缓存，纯内存 O(1)） */
const SUPERVISION_RESULT_CACHE_LIMIT = 64;
const supervisionResultCache = new Map<string, SupervisorStatus>();

function cloneSupervisorStatus(status: SupervisorStatus): SupervisorStatus {
  return { ...status, alerts: [...status.alerts] };
}

/** 主 AI 监督器状态与提醒（供 MCP 工具直接反馈给主 AI） */
export interface SupervisorStatus {
  enabled: boolean;
  overBudget: boolean;
  bypassDetected: boolean;
  alerts: string[];
  modelReminder?: string;
}

/** 默认 Antigravity brain 根目录 */
export function defaultBrainRoot(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

/** 校验会话 ID 是否为安全的单段目录名（拒绝空值、路径遍历与绝对路径） */
export function isSafeConversationId(conversationId: string): boolean {
  if (!conversationId) return false;
  if (conversationId === '.' || conversationId === '..') return false;
  if (conversationId.includes('..')) return false;
  if (conversationId.includes('/') || conversationId.includes('\\')) return false;
  if (path.isAbsolute(conversationId)) return false;
  if (conversationId.includes('\0')) return false;
  return true;
}

/**
 * 测量指定宿主会话 transcript.jsonl 的文件字节数。
 * 安全优先：会话 ID 非法、文件不存在或任何异常均安静返回 0。
 */
export function measureConversationTranscriptBytes(
  conversationId?: string,
  brainRoot?: string,
): number {
  if (!conversationId) return 0;
  const trimmed = conversationId.trim();
  if (!isSafeConversationId(trimmed)) return 0;
  const root = brainRoot || defaultBrainRoot();
  const transcriptPath = path.join(
    root,
    trimmed,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  try {
    const stat = fs.statSync(transcriptPath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/** 保守估算 Token：按约 3.5 字节 / Token 折算 */
export function estimateTokensFromBytes(bytes: number): number {
  return bytes <= 0 ? 0 : Math.round(bytes / 3.5);
}

/**
 * 评估主 AI（主会话）监督状态（纯函数，0-Token）：
 * 1. 强模型实测占比超出目标档位容忍缓冲区 -> overBudget（经冷启动预热门槛过滤起步误报）；
 * 2. 主会话 transcript 自上次派发子 Agent 后新增约 25k+ 估算 Token 且无在途本地子 Agent -> bypassDetected。
 */
export function evaluatePrimaryHostSupervision(params: {
  enabled: boolean;
  pipeline: PipelineRecord;
  ratio: RatioBreakdown;
  currentTranscriptBytes: number;
  hasLocalAgents: boolean;
  /** 可选：当前正在运行的廉价子 Agent 数量（刚启动尚未回报 usage 时用于跳过占比告警） */
  runningCheapCount?: number;
  /** 可选：当前时间戳（毫秒），默认 Date.now()，便于测试冷启动时间窗 */
  now?: number;
  /** 可选：直接传入 warnTokens 覆盖默认绕过提醒阈值 */
  warnTokens?: number;
  /** 可选：从 TelemetryConfig 读取 warnTokens 作为默认阈值（兼容原 25000 默认行为） */
  telemetry?: TelemetryConfig;
}): SupervisorStatus {
  const { enabled, pipeline, ratio, currentTranscriptBytes, hasLocalAgents } = params;
  // 已收口（completed / failed / archived 等非 active）流水线绝不再触发监督误报
  if (!enabled || pipeline.status !== 'active') {
    return { enabled, overBudget: false, bypassDetected: false, alerts: [] };
  }

  const alerts: string[] = [];
  let overBudget = false;
  let bypassDetected = false;

  // 冷启动预热门槛：全部纯内存 O(1) 布尔判断
  const nowMs =
    typeof params.now === 'number' && Number.isFinite(params.now)
      ? params.now
      : Date.now();
  const createdAtMs = Date.parse(pipeline.createdAt ?? '');
  // 流水线刚创建 20 秒内、强模型消耗 < 5000 且尚无廉价消耗时视为冷启动，静默不告警；
  // 已有 MCP 交互成本回报（mcp_baseline）说明主 AI 已开始交互，不按纯冷启动静默（保住既有超标提醒语义）
  const inWarmupWindow =
    Number.isFinite(createdAtMs) &&
    nowMs - createdAtMs >= 0 &&
    nowMs - createdAtMs < SUPERVISOR_WARMUP_WINDOW_MS &&
    ratio.strongTokens < SUPERVISOR_WARMUP_WINDOW_MAX_STRONG_TOKENS &&
    ratio.cheapTokens === 0 &&
    ratio.hostTokenSource !== 'mcp_baseline';
  const runningCheapCount =
    typeof params.runningCheapCount === 'number' &&
    Number.isFinite(params.runningCheapCount)
      ? params.runningCheapCount
      : 0;
  // 存在运行中的廉价子 Agent 且尚未回报第一笔 usage（cheapTokens === 0）：
  // 显式 runningCheapCount 优先，同时兼容从 byModel 推断“廉价 Agent 已有步骤但 0 Token”的冷启动态
  const runningCheapActive =
    runningCheapCount > 0 ||
    (ratio.cheapTokens === 0 &&
      (ratio.byModel ?? []).some(
        (bucket) =>
          bucket.costTier === 'cheap' && bucket.tokens === 0 && bucket.steps > 0,
      ));
  const warmupSkipRatio =
    ratio.strongTokens < SUPERVISOR_WARMUP_MIN_STRONG_TOKENS ||
    (ratio.cheapTokens === 0 && runningCheapActive) ||
    inWarmupWindow;

  // 检查 2 的阈值先算好，一并参与缓存摘要
  const configuredWarnTokens = params.telemetry?.warnTokens ?? params.warnTokens;
  const bypassThreshold =
    typeof configuredWarnTokens === 'number' &&
    Number.isFinite(configuredWarnTokens) &&
    configuredWarnTokens > 0
      ? Math.trunc(configuredWarnTokens)
      : SUPERVISOR_BYPASS_TOKEN_THRESHOLD;

  // 轻量内存结果缓存：按输入摘要 O(1) 查表，避免重复计算与重复分配
  const cacheKey = [
    enabled ? 1 : 0,
    pipeline.id,
    pipeline.status,
    pipeline.createdAt ?? '',
    pipeline.updatedAt ?? '',
    pipeline.lastSpawnHostBytes ?? '',
    pipeline.primaryHostBaselineBytes ?? '',
    ratio.targetStrongRatio,
    ratio.actualStrongRatio,
    ratio.strongTokens,
    ratio.totalTokens,
    ratio.cheapTokens,
    ratio.hostTokenSource ?? '',
    currentTranscriptBytes,
    hasLocalAgents ? 1 : 0,
    inWarmupWindow ? 1 : 0,
    runningCheapActive ? 1 : 0,
    bypassThreshold,
  ].join('|');
  const cachedStatus = supervisionResultCache.get(cacheKey);
  if (cachedStatus) return cloneSupervisorStatus(cachedStatus);

  // 检查 1：强模型实测占比超标（命中冷启动预热门槛时静默跳过）
  if (
    !warmupSkipRatio &&
    ratio.totalTokens > 0 &&
    ratio.actualStrongRatio > ratio.targetStrongRatio + SUPERVISOR_RATIO_ALERT_BUFFER
  ) {
    overBudget = true;
    alerts.push(
      `强模型实测占比 ${Math.round(ratio.actualStrongRatio * 100)}% 超出目标档位 ${Math.round(ratio.targetStrongRatio * 100)}%（建议停止主对话重度操作，下沉给 DeepSeek 执行）`,
    );
  }

  // 检查 2：疑似绕过 AgentSidecar 直接干重活
  const spawnBaseline =
    pipeline.lastSpawnHostBytes ??
    pipeline.primaryHostBaselineBytes ??
    currentTranscriptBytes;
  const deltaSinceLastSpawn = Math.max(0, currentTranscriptBytes - spawnBaseline);
  const deltaTokens = estimateTokensFromBytes(deltaSinceLastSpawn);
  if (deltaTokens >= bypassThreshold && !hasLocalAgents) {
    bypassDetected = true;
    alerts.push(
      `主会话近期新增约 ${Math.round(deltaTokens / 1000)}k 估算 Token 但未派发新子 Agent，疑似绕过 AgentSidecar 直接干重活`,
    );
  }

  const status: SupervisorStatus = {
    enabled: true,
    overBudget,
    bypassDetected,
    alerts,
  };

  if (alerts.length > 0) {
    status.modelReminder = [
      '⚠️ [AgentSidecar 监督提醒]',
      alerts.join(' | '),
      '请立即停止主对话重度操作，把编码/修复/批量检索用 spawn_agent 下沉给 DeepSeek 执行。',
    ].join(' ');
  }

  if (supervisionResultCache.size >= SUPERVISION_RESULT_CACHE_LIMIT) {
    const oldestKey = supervisionResultCache.keys().next().value;
    if (oldestKey !== undefined) supervisionResultCache.delete(oldestKey);
  }
  supervisionResultCache.set(cacheKey, cloneSupervisorStatus(status));

  return status;
}

export type GovernanceLevel = 'ok' | 'warn' | 'ask' | 'block';

export interface GovernanceDecision {
  level: GovernanceLevel;
  mode: GovernanceMode;
  deltaTokens: number;
  hasActiveCheapAgent: boolean;
  bypassed: boolean;
  reason: string;
  modelReminder?: string;
}

/** 格式化 Token 数量用于简洁的中文提示 */
function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(Math.max(0, Math.round(tokens)));
}

/**
 * 原生 Hook 三级治理决策（纯函数，0-Token）：
 * 当主 AI 会话 transcript 增量估算 Token 触及 warn / ask / block 阈值时，
 * 在无运行中廉价子 Agent 且会话未被豁免的前提下给出分级治理结论与操作指导。
 */
export function evaluateGovernanceDecision(params: {
  telemetry: TelemetryConfig;
  conversationId?: string;
  currentTranscriptBytes: number;
  baselineBytes: number;
  hasActiveCheapAgent: boolean;
  hasRecentCheapSpawn?: boolean;
}): GovernanceDecision {
  const telemetry = normalizeTelemetry(params.telemetry);
  const mode: GovernanceMode = telemetry.governanceMode ?? 'enforce';
  const warnTokens = telemetry.warnTokens ?? 10000;
  const askTokens = telemetry.askTokens ?? 18000;
  const blockTokens = telemetry.blockTokens ?? 28000;
  const hasActiveCheapAgent = params.hasActiveCheapAgent === true;
  const conversationId = params.conversationId?.trim();
  const bypassed = Boolean(
    conversationId &&
      (telemetry.bypassedConversations ?? []).includes(conversationId),
  );

  if (telemetry.supervisorEnabled === false || mode === 'off') {
    return {
      level: 'ok',
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent,
      bypassed,
      reason: '治理已关闭（supervisorEnabled=false 或 governanceMode=off）',
    };
  }
  if (bypassed) {
    return {
      level: 'ok',
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent,
      bypassed: true,
      reason: `会话 ${conversationId} 已列入 bypassedConversations，跳过治理提醒与拦截`,
    };
  }
  if (hasActiveCheapAgent) {
    return {
      level: 'ok',
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent: true,
      bypassed: false,
      reason: '当前已有运行中的廉价子 Agent 分担工作，无需提醒',
    };
  }

  const deltaBytes = Math.max(
    0,
    params.currentTranscriptBytes - params.baselineBytes,
  );
  const deltaTokens = estimateTokensFromBytes(deltaBytes);
  const level: GovernanceLevel =
    deltaTokens >= blockTokens
      ? 'block'
      : deltaTokens >= askTokens
        ? 'ask'
        : deltaTokens >= warnTokens
          ? 'warn'
          : 'ok';

  if (level === 'ok') {
    return {
      level,
      mode,
      deltaTokens,
      hasActiveCheapAgent: false,
      bypassed: false,
      reason: `当前会话增量约 ${deltaTokens} 估算 Token，未达到提醒阈值 ${warnTokens}`,
    };
  }

  const levelLabel =
    level === 'block' ? '强制拦截' : level === 'ask' ? '阈值审批' : '提醒';
  const reason = [
    `当前主 AI 会话自上次派发子 Agent 后新增约 ${deltaTokens} 估算 Token`,
    `（warn=${formatTokenCount(warnTokens)} / ask=${formatTokenCount(askTokens)} / block=${formatTokenCount(blockTokens)}，已触及「${levelLabel}」）。`,
    '请立即调用 pipeline_create 创建流水线，并用 agent_spawn 将多文件扫描/改码/修复/测试下沉给 DeepSeek 子 Agent（传入当前 conversationId），不要再让主 AI 直干重活。',
    '如需放宽或关闭：调用 telemetry_configure 调整 warnTokens/askTokens/blockTokens/governanceMode，或把当前会话 ID 加入 bypassedConversations 做单会话豁免。',
  ].join('');
  const prefix =
    level === 'block'
      ? '🛑 [AgentSidecar 强制管控]'
      : level === 'ask'
        ? '⚠️ [AgentSidecar 阈值审批]'
        : '💡 [AgentSidecar 治理提醒]';
  const modelReminder = `${prefix} ${reason}`;

  return {
    level,
    mode,
    deltaTokens,
    hasActiveCheapAgent: false,
    bypassed: false,
    reason,
    modelReminder,
  };
}

/**
 * 原生 Hook 动作级文件门禁决策（纯函数，0-Token）：
 * 按“自上次派发廉价子 Agent 以来主 AI 直接修改的不同文件数”做尾部动作审批/强拦，
 * 不注入思考前动态上下文，零前缀 KV 缓存损耗。
 */
export function evaluateActionGovernanceDecision(params: {
  telemetry: TelemetryConfig;
  conversationId?: string;
  /** 包含即将修改的目标文件在内的去重文件数 */
  distinctEditedFilesCount: number;
  hasActiveCheapAgent: boolean;
}): GovernanceDecision {
  const telemetry = normalizeTelemetry(params.telemetry);
  const mode: GovernanceMode = telemetry.governanceMode ?? 'enforce';
  const askDirectFiles = telemetry.askDirectFiles ?? 3;
  const blockDirectFiles = telemetry.blockDirectFiles ?? 5;
  const hasActiveCheapAgent = params.hasActiveCheapAgent === true;
  const conversationId = params.conversationId?.trim();
  const bypassed = Boolean(
    conversationId &&
      (telemetry.bypassedConversations ?? []).includes(conversationId),
  );

  if (telemetry.supervisorEnabled === false || mode === 'off') {
    return {
      level: 'ok',
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent,
      bypassed,
      reason: '治理已关闭（supervisorEnabled=false 或 governanceMode=off）',
    };
  }
  if (bypassed) {
    return {
      level: 'ok',
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent,
      bypassed: true,
      reason: `会话 ${conversationId} 已列入 bypassedConversations，跳过治理提醒与拦截`,
    };
  }
  if (hasActiveCheapAgent) {
    return {
      level: 'ok',
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent: true,
      bypassed: false,
      reason: '当前已有运行中的廉价子 Agent 分担工作，无需提醒',
    };
  }

  const rawCount = Number.isFinite(params.distinctEditedFilesCount)
    ? Math.floor(params.distinctEditedFilesCount)
    : 0;
  const count = Math.max(0, rawCount);
  const level: GovernanceLevel =
    count >= blockDirectFiles
      ? 'block'
      : count >= askDirectFiles
        ? 'ask'
        : 'ok';

  if (level === 'ok') {
    return {
      level,
      mode,
      deltaTokens: 0,
      hasActiveCheapAgent: false,
      bypassed: false,
      reason: `本会话自上次派发廉价子 Agent 以来，主 AI 仅直接涉及修改 ${count} 个不同文件（审批阈值 ${askDirectFiles} / 强拦阈值 ${blockDirectFiles}）`,
    };
  }

  const reason =
    `本会话自上次派发廉价子 Agent 以来，主 AI 已直接涉及修改 ${count} 个不同文件` +
    `（审批阈值 ${askDirectFiles} / 强拦阈值 ${blockDirectFiles}），` +
    '建议用 pipeline_create + agent_spawn 下沉给 DeepSeek 执行；' +
    '如需本会话直接修改，可用 telemetry_configure 加入单会话豁免。';
  const prefix =
    level === 'block'
      ? '🛑 [AgentSidecar 动作门禁]'
      : '⚠️ [AgentSidecar 动作审批]';
  return {
    level,
    mode,
    deltaTokens: 0,
    hasActiveCheapAgent: false,
    bypassed: false,
    reason,
    modelReminder: `${prefix} ${reason}`,
  };
}
