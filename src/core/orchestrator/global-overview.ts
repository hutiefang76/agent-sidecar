import type {
  AdapterProbeStatus,
  AgentRunRecord,
  GlobalOverviewPayload,
  PipelineBillingSummary,
  PipelineEvalReport,
  PipelineRecord,
  RatioBreakdown,
  SessionCandidate,
  SessionMonitorEntry,
  TelemetryConfig,
  WorkbenchConfig,
} from '../../shared/types.js';
import type {
  HostProbeRegistry,
} from '../host-probe.js';
import { lookupAntigravityConversationTitle } from '../host-probe.js';
import type { PipelineEvaluator } from '../evaluator.js';
import { buildCrossSessionMonitor } from '../evaluator.js';
import { scanPipelineLifecycle } from '../lifecycle.js';
import {
  normalizeRetention,
  normalizeRetryPolicy,
  normalizeRuntime,
  normalizeWorkflowPresets,
  resolveActiveWorkflowPresetId,
} from '../defaults.js';
import { computeRatioBreakdown } from '../routing.js';
import type { RunStore } from '../store.js';
import {
  estimateTokensFromBytes,
  evaluatePrimaryHostSupervision,
  measureConversationTranscriptBytes,
  type SupervisorStatus,
} from '../supervisor.js';
import {
  computePipelineBilling,
  isAgentEffectivelyRunning,
  type EffectiveRunningOptions,
} from './digest-builder.js';
import {
  applyAntigravityOfficialTitles,
  normalizeAgentsRunningStatus,
  refreshAntigravityConversationTitlesInBackground,
} from './host-focus.js';

/* ------------------ 全局总览 / 跨会话监控 / 主会话统计 KPI 与账单聚合模块 ------------------ */

/** 全局总览与监控所需的最小上下文（由 OrchestratorService 注入） */
export interface OverviewContext {
  store: RunStore;
  evaluator: PipelineEvaluator;
  hostProbes: HostProbeRegistry;
  version: string;
  httpUrl?: string;
  brainRoot?: string;
  codexSessionsRoot?: string;
  telemetryCache: TelemetryConfig;
  getConfig(): WorkbenchConfig;
  requirePipeline(id: string): PipelineRecord;
  probeAdapters(): AdapterProbeStatus[];
  getAdapterProbeCache():
    | { at: number; statuses: AdapterProbeStatus[] }
    | undefined;
  setAdapterProbeCache(cache: {
    at: number;
    statuses: AdapterProbeStatus[];
  }): void;
  setNewlyDiscoveredAgentsCache(count: number): void;
  getNewlyDiscoveredAgentsCache(): number;
  activeAgentIds(): ReadonlySet<string>;
  broadcastChange(pipelineId?: string): void;
}

/** 按 pipelineId 聚合全部落盘子 Agent（一次 listAgents，供自动聚焦与运行态统计共用） */
export function groupAgentsByPipeline(
  store: RunStore,
): Map<string, AgentRunRecord[]> {
  const map = new Map<string, AgentRunRecord[]>();
  for (const agent of store.listAgents()) {
    const list = map.get(agent.pipelineId);
    if (list) list.push(agent);
    else map.set(agent.pipelineId, [agent]);
  }
  return map;
}

/** 0-Token 测评报告构建（严格受调用方 evalEnabled 开关约束） */
export function buildEvalReportWithContext(
  ctx: Pick<OverviewContext, 'store' | 'evaluator' | 'getConfig'>,
  pipelineId: string,
): PipelineEvalReport | undefined {
  const pipeline = ctx.store.getPipeline(pipelineId);
  if (!pipeline) return undefined;
  const cfg = ctx.getConfig();
  const profile =
    cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
  const agents = ctx.store.listAgents(pipelineId);
  const ratio = profile
    ? computeRatioBreakdown(pipeline, agents, profile)
    : undefined;
  const spans = ctx.store.listTraceSpans(pipelineId);
  return ctx.evaluator.evaluate({ pipeline, agents, profile, ratio, spans });
}

/** 跨会话全局监控：总控关闭时直接返回 { enabled: false, sessions: [] } */
export function monitorSessionsWithContext(
  ctx: OverviewContext,
  opts: {
    activeOnly?: boolean;
    includeEval?: boolean;
    limit?: number;
  } = {},
): { enabled: boolean; sessions: SessionMonitorEntry[] } {
  if (!ctx.telemetryCache.crossSessionMonitorEnabled) {
    return { enabled: false, sessions: [] };
  }
  const cfg = ctx.getConfig();
  const includeEval =
    opts.includeEval !== false && ctx.telemetryCache.evalEnabled;
  const activeAgentIds = new Set(ctx.activeAgentIds());
  const nowMs = Date.now();
  const effectiveAgents = normalizeAgentsRunningStatus(
    ctx.store.listAgents(),
    { activeAgentIds, nowMs },
  );
  const sessions = buildCrossSessionMonitor({
    pipelines: ctx.store.listPipelines(),
    agents: effectiveAgents,
    profiles: cfg.profiles,
    includeEval,
    activeOnly: opts.activeOnly,
    limit: opts.limit,
    evalForPipeline: includeEval
      ? (pipelineId) => {
          const report = buildEvalReportWithContext(ctx, pipelineId);
          return report
            ? { overallScore: report.overallScore, alerts: report.alerts }
            : undefined;
        }
      : undefined,
  });
  return { enabled: true, sessions };
}

/**
 * 列出可认领的宿主会话候选（用于右侧面板未绑定会话时的认领卡片）：
 * - 仅取有非空 hostConversationId 的流水线，按会话去重分组（每组取最新 updatedAt 的流水线）；
 * - 统计该会话组内正在运行（running）的子 Agent 总数；
 * - 排序：有运行中优先，其次 updatedAt 降序，最多返回 limit 条。
 */
export function listSessionCandidates(
  store: RunStore,
  activeAgentIds: ReadonlySet<string>,
  limit = 6,
): SessionCandidate[] {
  const pipelines = store.listPipelines();
  const groups = new Map<string, PipelineRecord[]>();
  for (const pipeline of pipelines) {
    const conversationId = pipeline.hostConversationId?.trim();
    if (!conversationId) continue;
    const existing = groups.get(conversationId);
    if (existing) existing.push(pipeline);
    else groups.set(conversationId, [pipeline]);
  }
  if (groups.size === 0) return [];

  const runningByPipeline = new Map<string, number>();
  const nowMs = Date.now();
  for (const agent of store.listAgents()) {
    if (
      !isAgentEffectivelyRunning(agent, {
        activeAgentIds,
        nowMs,
      })
    ) {
      continue;
    }
    runningByPipeline.set(
      agent.pipelineId,
      (runningByPipeline.get(agent.pipelineId) ?? 0) + 1,
    );
  }

  const candidates: SessionCandidate[] = [];
  for (const [conversationId, group] of groups) {
    const sorted = [...group].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const latest = sorted[0];
    if (!latest) continue;
    const officialTitle = lookupAntigravityConversationTitle(conversationId);
    const conversationTitle =
      officialTitle ||
      latest.hostConversationTitle?.trim() ||
      sorted
        .map((p) => p.hostConversationTitle?.trim())
        .find((title): title is string => Boolean(title));
    let runningAgents = 0;
    for (const pipeline of sorted) {
      runningAgents += runningByPipeline.get(pipeline.id) ?? 0;
    }
    candidates.push({
      conversationId,
      ...(conversationTitle ? { conversationTitle } : {}),
      latestPipelineId: latest.id,
      latestTitle: latest.title,
      cwd: latest.cwd,
      status: latest.status,
      runningAgents,
      updatedAt: latest.updatedAt,
    });
  }

  candidates.sort((a, b) => {
    const aRunning = a.runningAgents > 0 ? 1 : 0;
    const bRunning = b.runningAgents > 0 ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const max = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 6;
  return candidates.slice(0, max);
}

/** 生命周期扫描只读报告（供总控页与诊断使用） */
export function scanLifecycleWithContext(
  ctx: Pick<
    OverviewContext,
    'store' | 'getConfig' | 'activeAgentIds' | 'brainRoot' | 'codexSessionsRoot'
  >,
) {
  const cfg = ctx.getConfig();
  const activeAgentIds = ctx.activeAgentIds();
  const nowMs = Date.now();
  return scanPipelineLifecycle({
    store: ctx.store,
    retention: normalizeRetention(cfg.retention),
    ...(ctx.brainRoot ? { brainRoot: ctx.brainRoot } : {}),
    ...(ctx.codexSessionsRoot
      ? { codexSessionsRoot: ctx.codexSessionsRoot }
      : {}),
    isAgentRunning: (agent) =>
      isAgentEffectivelyRunning(agent, { activeAgentIds, nowMs }),
  });
}

/**
 * 同步主 AI 宿主会话的真实增量消耗：
 * - Codex rollout：按 total_token_usage 与建库基线 primaryHostBaselineTokens 的差值精确增量；
 * - Antigravity transcript：保留原有相对 primaryHostBaselineBytes 的字节增长估算；
 * - 已收口（非 active）流水线直接跳过，且只读同步绝不修改 updatedAt（排序不被污染）。
 */
export function syncPrimaryHostUsageWithContext(
  ctx: Pick<
    OverviewContext,
    'store' | 'hostProbes' | 'brainRoot' | 'telemetryCache'
  >,
  pipeline: PipelineRecord,
): { currentBytes: number } {
  if (pipeline.status !== 'active') {
    return { currentBytes: 0 };
  }
  const enabled = ctx.telemetryCache.supervisorEnabled !== false;
  if (!enabled) {
    return { currentBytes: 0 };
  }
  const createdAtMs = Date.parse(pipeline.createdAt);
  const probeSample = ctx.hostProbes.measure(
    pipeline.hostKind,
    pipeline.hostConversationId,
    {
      cwd: pipeline.cwd,
      ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
      ...(pipeline.primaryHostRolloutPath
        ? { preferredSourcePath: pipeline.primaryHostRolloutPath }
        : {}),
    },
  );
  let currentBytes = probeSample ? probeSample.bytes : 0;
  if (!probeSample && pipeline.hostConversationId) {
    currentBytes = measureConversationTranscriptBytes(
      pipeline.hostConversationId,
      ctx.brainRoot,
    );
  }

  const recordedTotal =
    pipeline.primaryHostMetrics.inputTokens +
    pipeline.primaryHostMetrics.outputTokens;
  let tokenIncreased = false;
  let metadataDirty = false;

  // 首次探测命中 rollout 但此前未固化路径时，补齐固化 primaryHostRolloutPath（不触碰 updatedAt）
  const probeRolloutPath =
    probeSample &&
    probeSample.sourceKind === 'codex_rollout' &&
    typeof probeSample.sourcePath === 'string'
      ? probeSample.sourcePath.trim()
      : '';
  if (probeRolloutPath && !pipeline.primaryHostRolloutPath) {
    pipeline.primaryHostRolloutPath = probeRolloutPath;
    metadataDirty = true;
  }

  if (
    probeSample &&
    typeof probeSample.cacheHitRate === 'number' &&
    pipeline.primaryHostMetrics.cacheHitRate !== probeSample.cacheHitRate
  ) {
    pipeline.primaryHostMetrics.cacheHitRate = probeSample.cacheHitRate;
    metadataDirty = true;
  }

  if (
    probeSample &&
    probeSample.sourceKind === 'codex_rollout' &&
    typeof probeSample.totalTokens === 'number' &&
    probeSample.totalTokens > 0
  ) {
    const sessionTotal = probeSample.totalTokens;
    if (pipeline.primaryHostSessionTotalTokens !== sessionTotal) {
      pipeline.primaryHostSessionTotalTokens = sessionTotal;
      metadataDirty = true;
    }
    if (pipeline.primaryHostTokenSource !== 'codex_rollout') {
      pipeline.primaryHostTokenSource = 'codex_rollout';
      metadataDirty = true;
    }
    if (pipeline.primaryHostBaselineTokens === undefined) {
      // 首次探测旧流水线：已有记录视为历史消耗，基线 = 当前全会话 total - 已记录，避免双倍计算
      pipeline.primaryHostBaselineTokens = Math.max(
        0,
        sessionTotal - recordedTotal,
      );
      metadataDirty = true;
    }
    if (pipeline.primaryHostBaselineBytes === undefined && currentBytes > 0) {
      pipeline.primaryHostBaselineBytes = currentBytes;
      metadataDirty = true;
    }
    const delta = Math.max(
      0,
      sessionTotal - pipeline.primaryHostBaselineTokens,
    );
    if (delta > recordedTotal) {
      pipeline.primaryHostMetrics.inputTokens += delta - recordedTotal;
      tokenIncreased = true;
    }
  } else if (probeSample?.sourceKind === 'codex_rollout') {
    // Codex rollout 尚无 token_count：不做字节估算，等真实 total_token_usage 出现后按 0 基线精确增量
  } else {
    if (probeSample && probeSample.sourceKind === 'antigravity_transcript') {
      if (pipeline.primaryHostSessionTotalTokens !== probeSample.estimatedTokens) {
        pipeline.primaryHostSessionTotalTokens = probeSample.estimatedTokens;
        metadataDirty = true;
      }
      if (pipeline.primaryHostTokenSource !== 'antigravity_transcript') {
        pipeline.primaryHostTokenSource = 'antigravity_transcript';
        metadataDirty = true;
      }
    }
    if (pipeline.primaryHostBaselineBytes === undefined && currentBytes > 0) {
      pipeline.primaryHostBaselineBytes = currentBytes;
      metadataDirty = true;
    }
    const baseline = pipeline.primaryHostBaselineBytes ?? currentBytes;
    const estimatedTotal = estimateTokensFromBytes(
      Math.max(0, currentBytes - baseline),
    );
    if (estimatedTotal > recordedTotal) {
      pipeline.primaryHostMetrics.inputTokens += estimatedTotal - recordedTotal;
      tokenIncreased = true;
    }
  }

  if (tokenIncreased) {
    // 仅当 Token 真正增加时才推进 updatedAt 并落盘
    pipeline.updatedAt = new Date().toISOString();
    ctx.store.savePipeline(pipeline);
  } else if (metadataDirty) {
    // 仅同步口径元数据（cacheHitRate / sessionTotal / source），绝不触碰 updatedAt
    ctx.store.savePipeline(pipeline);
  }
  return { currentBytes };
}

/** 评估当前流水线的主 AI 监督状态（先同步真实消耗，再产出告警与提醒） */
export function getSupervisionWithContext(
  ctx: OverviewContext,
  pipelineId?: string,
): SupervisorStatus {
  const enabled = ctx.telemetryCache.supervisorEnabled !== false;
  const id = pipelineId ?? ctx.store.listPipelines()[0]?.id;
  const pipeline = id ? ctx.store.getPipeline(id) : undefined;
  if (!pipeline) {
    return { enabled, overBudget: false, bypassDetected: false, alerts: [] };
  }
  const { currentBytes } = syncPrimaryHostUsageWithContext(ctx, pipeline);
  const agents = ctx.store.listAgents(pipeline.id);
  const cfg = ctx.getConfig();
  const profile =
    cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
  const ratio: RatioBreakdown = profile
    ? computeRatioBreakdown(pipeline, agents, profile)
    : {
        targetStrongRatio: 0,
        actualStrongRatio: 0,
        strongTokens: 0,
        standardTokens: 0,
        cheapTokens: 0,
        totalTokens: 0,
        strongSteps: 0,
        cheapSteps: 0,
        byModel: [],
        overBudget: false,
      };
  const hasLocalAgents = agents.some(
    (a) =>
      a.status === 'waiting_host' ||
      (a.executionMode === 'local' &&
        (a.status === 'running' || a.status === 'queued')),
  );
  const telemetry = ctx.telemetryCache;
  // 将用户自定义治理阈值与遥测配置透传给监督器（未配置时由监督器回退默认阈值）
  const supervisionParams = {
    enabled,
    pipeline,
    ratio,
    currentTranscriptBytes: currentBytes,
    hasLocalAgents,
    telemetry,
    ...(typeof telemetry.warnTokens === 'number' && Number.isFinite(telemetry.warnTokens)
      ? { warnTokens: telemetry.warnTokens }
      : {}),
  };
  return evaluatePrimaryHostSupervision(
    supervisionParams as Parameters<typeof evaluatePrimaryHostSupervision>[0],
  );
}

/**
 * MCP Server 每次工具交互时调用：记录保守基线 Token（即使无 transcript.jsonl 的宿主如 Codex，
 * 也能反映主 AI 真实消耗变化）。
 */
export function recordMcpInteractionCostWithContext(
  ctx: Pick<OverviewContext, 'store' | 'telemetryCache' | 'broadcastChange'>,
  pipelineId: string | undefined,
  approxChars: number,
): void {
  if (!pipelineId) return;
  if (ctx.telemetryCache.supervisorEnabled === false) return;
  const pipeline = ctx.store.getPipeline(pipelineId);
  if (!pipeline) return;
  // 已收口流水线不再接收 MCP 交互计费，避免污染历史账单与 updatedAt 排序
  if (pipeline.status !== 'active') return;
  const chars = Number.isFinite(approxChars) && approxChars > 0 ? approxChars : 0;
  const tokens = Math.max(200, Math.round(chars / 3.5));
  pipeline.primaryHostMetrics.inputTokens += tokens;
  pipeline.updatedAt = new Date().toISOString();
  ctx.store.savePipeline(pipeline);
  ctx.broadcastChange(pipeline.id);
}

/** 手动记录主 AI 宿主 Token 增量（供外部桥接显式上报） */
export function recordPrimaryHostUsageWithContext(
  ctx: Pick<
    OverviewContext,
    'store' | 'requirePipeline' | 'broadcastChange'
  >,
  pipelineId: string,
  delta: { inputTokens?: number; outputTokens?: number; steps?: number },
): PipelineRecord {
  const pipeline = ctx.requirePipeline(pipelineId);
  pipeline.primaryHostMetrics.inputTokens += delta.inputTokens ?? 0;
  pipeline.primaryHostMetrics.outputTokens += delta.outputTokens ?? 0;
  pipeline.primaryHostMetrics.steps += delta.steps ?? 0;
  pipeline.updatedAt = new Date().toISOString();
  ctx.store.savePipeline(pipeline);
  ctx.broadcastChange(pipeline.id);
  return pipeline;
}

/**
 * 24h 低频自动探测 + 全量聚合总控概览：
 * 汇总会话监控、流水线生命周期、全量流水线账单与 0-Token 测评分数。
 */
export async function getGlobalOverview(
  ctx: OverviewContext,
  options: { forceProbe?: boolean } = {},
): Promise<GlobalOverviewPayload> {
  // v1.5.1：后台轻量刷新 Antigravity 官方对话标题（60 秒 TTL 节流，0 阻塞）
  refreshAntigravityConversationTitlesInBackground();
  const current = ctx.getConfig();
  const retention = normalizeRetention(current.retention);
  const runtime = normalizeRuntime(current.runtime);
  const now = Date.now();
  const lastProbeMs = retention.lastProbeAt
    ? Date.parse(retention.lastProbeAt)
    : Number.NaN;
  const autoDue =
    retention.autoProbeHours > 0 &&
    (!Number.isFinite(lastProbeMs) ||
      now - lastProbeMs >= retention.autoProbeHours * 3_600_000);

  let statuses: AdapterProbeStatus[];
  let nextRetention = retention;
  if (options.forceProbe || autoDue) {
    statuses = ctx.probeAdapters();
    nextRetention = { ...retention, lastProbeAt: new Date(now).toISOString() };
    ctx.setAdapterProbeCache({ at: now, statuses });
    // 轻量落盘最新探测时间，避免每次打开总控都重复探测
    ctx.store.saveConfig({ ...current, retention: nextRetention, runtime });
  } else if (ctx.getAdapterProbeCache()) {
    statuses = ctx.getAdapterProbeCache()!.statuses;
  } else {
    statuses = ctx.probeAdapters();
    ctx.setAdapterProbeCache({ at: now, statuses });
  }

  const newlyDiscoveredCount = statuses.filter(
    (item) => item.available && !item.registered,
  ).length;
  ctx.setNewlyDiscoveredAgentsCache(newlyDiscoveredCount);

  const latestConfig = ctx.getConfig();
  const effectiveNowMs = Date.now();
  const activeAgentIds = new Set(ctx.activeAgentIds());
  const effectiveRunningOptions: EffectiveRunningOptions = {
    activeAgentIds,
    nowMs: effectiveNowMs,
  };
  const sessions = monitorSessionsWithContext(ctx, {}).sessions;
  const lifecycle = scanPipelineLifecycle({
    store: ctx.store,
    retention: nextRetention,
    ...(ctx.brainRoot ? { brainRoot: ctx.brainRoot } : {}),
    ...(ctx.codexSessionsRoot
      ? { codexSessionsRoot: ctx.codexSessionsRoot }
      : {}),
    isAgentRunning: (agent) =>
      isAgentEffectivelyRunning(agent, effectiveRunningOptions),
  });

  // 每条流水线（无论活跃还是历史）都基于真实子 Agent + 主会话数据计算账单，彻底消除历史流水线漏算
  const pipelines = ctx.store.listPipelines();
  const overviewAgentsByPipeline = groupAgentsByPipeline(ctx.store);
  // v1.5.1：优先用 Antigravity 官方 ConversationService 缓存的真实标题覆盖每条流水线，
  // 确保同主会话下所有历史流水线在总控树状视图中呈现与左侧对话列表一致的真实主会话名称。
  applyAntigravityOfficialTitles(pipelines);
  const workflowPresets = normalizeWorkflowPresets(latestConfig.workflowPresets);
  const activeWorkflowPresetId = resolveActiveWorkflowPresetId(
    workflowPresets,
    latestConfig.activeWorkflowPresetId,
  );
  const pipelineBilling: Record<string, PipelineBillingSummary> = {};
  const pipelineEvalScores: Record<string, number> = {};
  const evalEnabled = ctx.telemetryCache.evalEnabled;
  for (const pipeline of pipelines) {
    const agents =
      overviewAgentsByPipeline.get(pipeline.id) ??
      ctx.store.listAgents(pipeline.id);
    pipelineBilling[pipeline.id] = computePipelineBilling(
      pipeline,
      agents,
      effectiveRunningOptions,
    );
    if (evalEnabled) {
      try {
        const report = buildEvalReportWithContext(ctx, pipeline.id);
        if (report && typeof report.overallScore === 'number') {
          pipelineEvalScores[pipeline.id] = report.overallScore;
        }
      } catch {
        // 单条流水线 0-Token 测评异常绝不影响总控载荷返回
      }
    }
  }

  return {
    version: ctx.version,
    ...(ctx.httpUrl ? { httpUrl: ctx.httpUrl } : {}),
    config: {
      ...latestConfig,
      retention: nextRetention,
      runtime: normalizeRuntime(latestConfig.runtime),
      retryPolicy: normalizeRetryPolicy(latestConfig.retryPolicy),
      workflowPresets,
      activeWorkflowPresetId,
    },
    sessions,
    pipelines,
    lifecycle,
    adapters: statuses,
    newlyDiscoveredCount,
    totalDiskBytes: lifecycle.totalBytes,
    pipelineBilling,
    pipelineEvalScores,
  };
}
