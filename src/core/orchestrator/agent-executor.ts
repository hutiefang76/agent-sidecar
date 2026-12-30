import crypto from 'node:crypto';
import type {
  AdapterProbeStatus,
  AgentEvent,
  AgentRunRecord,
  DagEdgeKind,
  FailureDiagnosis,
  PipelinePhase,
  PipelineRecord,
  RatioProfileId,
  ReasoningEffort,
  RoleSpec,
  WorkbenchConfig,
} from '../../shared/types.js';
import { TELEMETRY_SCHEMA_VERSION } from '../../shared/types.js';
import type {
  AdapterRegistry,
  WorkerAdapter,
  WorkerRunHandle,
} from '../../adapters/registry.js';
import { CustomCliAdapter } from '../../adapters/custom-cli.js';
import {
  LOCAL_CLI_FALLBACK_PRIORITY,
  getBuiltinCliRecipe,
  getCliInstallInfo,
} from '../../adapters/probe.js';
import { classifyErrorCategory } from '../analytics.js';
import {
  diagnoseAgentFailure,
  formatFailureDiagnosis,
  resolveRetryPolicy,
} from '../failure-diagnosis.js';
import {
  assignAgentDisplayName,
  fallbackDisplayNameForAgent,
  normalizeHarnessLabel,
} from '../naming.js';
import { normalizeRuntime } from '../defaults.js';
import type { PromptPipeline } from '../prompt-pipeline.js';
import { resolveRoleForPhase } from '../routing.js';
import type { RunStore } from '../store.js';
import type { PipelineTracer } from '../tracer.js';
import { buildTeamRosterSummary } from './digest-builder.js';
import {
  STEP_LIMIT_RESUME_PROMPT,
  buildFreshSessionRetryNotice,
  diagnosisToErrorCategory,
  extractReviewReason,
  resolveChainOrigin,
  resolveExplicitReviewVerdict,
  shouldUseFreshSession,
} from './retry-policy.js';

/* ------------------ 子 Agent 执行器模块（适配器选择/惰性回退、提示词编译注入、流式事件采集与 Token/步骤累加） ------------------ */

export type AgentEventInput = Omit<
  AgentEvent,
  'seq' | 'ts' | 'pipelineId' | 'agentId'
>;

/** 子 Agent 派发入参（与 OrchestratorService.spawnAgent 完全同构） */
export interface SpawnAgentOptions {
  pipelineId?: string;
  title?: string;
  cwd?: string;
  phase?: PipelinePhase;
  roleId?: string;
  prompt: string;
  reasoningEffort?: ReasoningEffort;
  maxSteps?: number;
  skills?: string[];
  mcpHints?: string[];
  workspaceMode?: 'shared' | 'worktree';
  consecutiveFailures?: number;
  conversationId?: string;
  conversationTitle?: string;
  /** 内部选项：是否写入 pipeline.agentIds（自动只读审核旁路默认不写入，保持主实现链锚点稳定） */
  recordInPipelineAgentIds?: boolean;
  /** v1.0.0 DAG 血缘：前置依赖节点 ID 列表 */
  parentNodeIds?: string[];
  /** v1.0.0 入边语义类型 */
  edgeKind?: DagEdgeKind;
  /** v1.0.0 入边展示文案 */
  edgeLabel?: string;
  /** v1.0.0 当前任务链第几轮尝试（从 1 开始） */
  attempt?: number;
  /** v1.0.0 当前任务链最大允许轮次 */
  maxAttempts?: number;
  /** v1.0.0 同任务重试链初始节点 ID */
  rootAgentId?: string;
  /** v1.0.0 节点来源 */
  origin?: AgentRunRecord['origin'];
  /** v1.0.0 以 --resume 接力旧节点的外部会话（旧节点保持终态不被覆盖） */
  resumeSessionId?: string;
  /** v2.2.2：显式要求放弃旧会话，新开干净子 Agent（忽略 resumeSessionId） */
  freshSession?: boolean;
  /** v1.1.0：可选父/前驱节点引用（重试/续跑时指向上一轮尝试） */
  parentAgentId?: string;
  /** v1.1.0：是否标记为内部主 Agent（通常仅内部主 Agent 自身） */
  isInternalBoss?: boolean;
  /** v1.1.0：任务拓扑语义（分工/赛马/交接/审核/打回修复） */
  taskPattern?: AgentRunRecord['taskPattern'];
  /** v1.1.0：赛马/分工分组标识（同组节点共享分组） */
  taskGroup?: string;
  /** v1.1.0：可选父 Agent ID 列表（支持 agent ID 或 gate:<id>；审核员/下游节点直接按这些父节点连边） */
  parentAgentIds?: string[];
}

export interface SpawnAgentResult {
  pipeline: PipelineRecord;
  agent: AgentRunRecord;
  escalated: boolean;
}

/** 子 Agent 执行器所需的最小上下文（由 OrchestratorService 注入，避免模块反向依赖 orchestrator.ts） */
export interface AgentExecutorContext {
  store: RunStore;
  adapters: AdapterRegistry;
  promptPipeline: PromptPipeline;
  tracer: PipelineTracer;
  activeHandles: Map<string, WorkerRunHandle>;
  interruptPending: Set<string>;
  autoRetryBackoffMs: number;
  getConfig(): WorkbenchConfig;
  probeAdapters(): AdapterProbeStatus[];
  requirePipeline(id: string): PipelineRecord;
  requireAgent(id: string): AgentRunRecord;
  createPipeline(input: {
    title: string;
    cwd: string;
    profileId?: RatioProfileId;
    hostKind?: string;
    conversationId?: string;
    conversationTitle?: string;
    workflowPresetId?: string;
    workflowReason?: string;
  }): PipelineRecord;
  assertPipelineAccess(pipeline: PipelineRecord, conversationId?: string): void;
  measureHostConversationBytes(
    hostKind: string,
    conversationId?: string,
    opts?: { cwd?: string; createdAtMs?: number; updatedAtMs?: number },
  ): number;
  traceIdFor(pipelineId: string): string;
  traceHostConversationId(pipelineId: string): string | undefined;
  emitEvent(
    pipelineId: string,
    agentId: string,
    partial: AgentEventInput,
  ): AgentEvent;
  broadcastChange(pipelineId?: string): void;
  spawnAgent(input: SpawnAgentOptions): Promise<SpawnAgentResult>;
  launchAdapterTurn(
    agent: AgentRunRecord,
    role: RoleSpec,
    prompt: string,
    resumeSessionId: string | undefined,
  ): void;
  drainInboxAndResume(agentId: string, fallbackPrompt?: string): void;
}

/**
 * v2.0.0：按固定优先级挑选本机实际已安装且可用的外部 CLI 适配器：
 * reasonix → dsh → codex → claude → gemini → opencode → pi。
 * 对未注册但已安装的常见 CLI（claude/gemini/opencode/pi）自动套用内置零配置配方并热注册。
 */
export function pickFallbackAdapter(
  adapters: AdapterRegistry,
  failedAdapterId: string,
  statuses: AdapterProbeStatus[],
): { adapter: WorkerAdapter; status: AdapterProbeStatus } | undefined {
  const byId = new Map(statuses.map((item) => [item.id, item]));
  for (const candidateId of LOCAL_CLI_FALLBACK_PRIORITY) {
    if (candidateId === failedAdapterId) continue;
    const status = byId.get(candidateId);
    if (!status?.available) continue;
    const registered = adapters.get(candidateId);
    if (
      registered &&
      registered.executionMode === 'local' &&
      registered.id !== 'openai-compat'
    ) {
      return { adapter: registered, status };
    }
    const recipe = getBuiltinCliRecipe(candidateId);
    const resolvedPath = status.resolvedPath?.trim();
    if (recipe && resolvedPath) {
      const fallbackAdapter = new CustomCliAdapter({
        id: recipe.id,
        displayName: recipe.displayName,
        command: resolvedPath,
        argsTemplate: [...recipe.argsTemplate],
        ...(recipe.resumeArgsTemplate
          ? { resumeArgsTemplate: [...recipe.resumeArgsTemplate] }
          : {}),
        parser: recipe.parser,
      });
      adapters.register(fallbackAdapter);
      return { adapter: fallbackAdapter, status };
    }
  }
  return undefined;
}

/** v2.0.0：回退到不同 CLI 时选用该 CLI 的通用默认模型，避免把原引擎模型名误传给不兼容 CLI */
export function defaultModelForFallbackAdapter(
  adapterId: string,
  fallbackModel: string | undefined,
): string {
  switch (adapterId) {
    case 'codex':
      return 'default';
    case 'reasonix':
      return 'deepseek-flash';
    case 'dsh':
      return 'deepseek-chat';
    default:
      return (fallbackModel ?? '').trim() || 'default';
  }
}

/** v2.0.0：本机没有任何可用外部 CLI 时输出清晰友好的安装指引错误 */
export function buildNoLocalCliError(
  role: RoleSpec,
  failedAdapterId: string,
  reason?: string,
): string {
  const hints = LOCAL_CLI_FALLBACK_PRIORITY.map((id) => {
    const info = getCliInstallInfo(id);
    return `- ${id}: ${info?.installHint ?? '请按官方文档安装并确保在 PATH 中'}`;
  }).join('\n');
  return (
    `无法派发子 Agent（角色 ${role.id}）：其适配器 "${failedAdapterId}" 在本机未安装或不可用` +
    `${reason ? `（${reason}）` : ''}，且未检测到任何可用的外部 CLI。\n` +
    `请先安装任一外部 CLI 后重试：\n${hints}\n` +
    '安装完成后请运行 `npx agent-sidecar doctor` 检查本机 CLI 与适配器状态。'
  );
}

/**
 * v1.2.0：审核类子 Agent 结束时自动落盘审核结论（agent.reviewVerdict）：
 * - phase === 'review' 或 archetype === 'reviewer'；
 * - 状态 completed 或已输出非空 summary（即使 exit=1 / failed 也按明确结论落盘）；
 * - 仅明确 VERDICT 或明确 P0/P1 缺陷才落盘，与进程状态严格分离。
 */
export function persistReviewVerdictIfApplicable(agent: AgentRunRecord): void {
  if (!(agent.phase === 'review' || agent.archetype === 'reviewer')) return;
  if (agent.status !== 'completed' && agent.status !== 'failed') return;
  const summary = typeof agent.summary === 'string' ? agent.summary.trim() : '';
  if (!summary) return;
  const verdict = resolveExplicitReviewVerdict(summary);
  if (!verdict) return;
  agent.reviewVerdict = verdict;
  const reason = extractReviewReason(summary);
  if (reason) agent.reviewReason = reason;
}

/**
 * 将失败节点结构化汇报给主 AI / 内部主 Agent，并写入 pipeline.pendingHostReport。
 * 绝不擅自切换更强模型乱烧钱，只负责把真实根因和阶段进展清晰上报决策。
 */
export function reportAgentToHost(
  ctx: AgentExecutorContext,
  agent: AgentRunRecord,
  pipeline: PipelineRecord,
  diagnosis?: FailureDiagnosis,
  reason?: string,
  targetOverride?: 'internal_boss' | 'external_host',
): { reportedTo: 'internal_boss' | 'external_host'; reason: string } {
  const reportedTo =
    targetOverride ??
    resolveChainOrigin(pipeline, agent, ctx.store.listAgents(pipeline.id));
  const reasonText =
    reason?.trim() ||
    (diagnosis
      ? `${diagnosis.title}（${diagnosis.category}）`
      : '子 Agent 失败，需要主 AI 决策处理');
  const now = new Date().toISOString();
  agent.reportedTo = reportedTo;
  if (diagnosis) agent.failureDiagnosis = diagnosis;
  agent.updatedAt = now;
  pipeline.pendingHostReport = {
    nodeId: agent.id,
    reason: reasonText,
    ...(diagnosis ? { diagnosis } : {}),
    agentId: agent.id,
    ts: now,
  };
  pipeline.updatedAt = now;
  ctx.store.saveAgent(agent);
  ctx.store.savePipeline(pipeline);
  ctx.emitEvent(pipeline.id, agent.id, {
    kind: 'status_changed',
    title:
      reportedTo === 'internal_boss'
        ? '🟥 已汇报内部主 Agent 决策处理'
        : '🟥 已汇报外部主 AI 决策处理',
    text: [reasonText, diagnosis ? formatFailureDiagnosis(diagnosis) : '']
      .filter(Boolean)
      .join('\n'),
    data: {
      reportedTo,
      ...(diagnosis
        ? {
            category: diagnosis.category,
            recoverable: diagnosis.recoverable,
            suggestedAction: diagnosis.suggestedAction,
            hitStepLimit: diagnosis.hitStepLimit === true,
          }
        : {}),
    },
  });
  return { reportedTo, reason: reasonText };
}

/**
 * 节点级自动容错引擎（1A 自动续跑/重试 + 2 汇报主 AI）：
 * - step_limit 且有外部会话 ID：保持旧节点终态，自动派生独立 --resume 续跑节点；
 * - lock_conflict / timeout / rate_limit：短退避后派生独立重试节点；
 * - 不可自愈或重试耗尽：不擅自切强模型，写入 pendingHostReport 汇报主 AI 决策。
 */
export async function maybeAutoContinueOrReport(
  ctx: AgentExecutorContext,
  agent: AgentRunRecord,
): Promise<void> {
  if (agent.status !== 'failed') return;
  const diagnosis = agent.failureDiagnosis;
  if (!diagnosis) return;
  const pipeline = ctx.store.getPipeline(agent.pipelineId);
  if (!pipeline) return;
  if (
    pipeline.status === 'completed' ||
    pipeline.status === 'paused' ||
    pipeline.status === 'archived'
  ) {
    // 人工收口或暂停场景：保持现状，不自动派生新节点
    return;
  }
  const retryPolicy = resolveRetryPolicy(ctx.getConfig().retryPolicy);
  const currentAttempt = agent.attempt ?? 1;
  const maxAttempts = Math.max(
    currentAttempt,
    agent.maxAttempts ?? 1 + retryPolicy.maxAutoRetries,
  );
  const nextAttempt = currentAttempt + 1;
  const rootAgentId = agent.rootAgentId ?? agent.id;
  const canAutoRetry =
    diagnosis.recoverable &&
    currentAttempt < maxAttempts &&
    pipeline.status === 'active';

  if (canAutoRetry) {
    const preferFreshSession = shouldUseFreshSession(agent, diagnosis);
    if (
      diagnosis.category === 'step_limit' &&
      !preferFreshSession &&
      retryPolicy.autoResumeOnStepLimit &&
      agent.sessionId
    ) {
      // 进入续跑前二次检查最新流水线状态，防止用户暂停/收口后仍被误拉起
      const latestPipeline = ctx.store.getPipeline(agent.pipelineId);
      if (latestPipeline?.status !== 'active') return;
      try {
        await ctx.spawnAgent({
          pipelineId: agent.pipelineId,
          phase: agent.phase,
          roleId: agent.roleId,
          prompt: STEP_LIMIT_RESUME_PROMPT,
          skills: agent.injectedSkills.length > 0 ? agent.injectedSkills : undefined,
          reasoningEffort: agent.reasoningEffort,
          parentNodeIds: [agent.id],
          parentAgentId: agent.id,
          edgeKind: 'resume',
          edgeLabel: `步数上限 · 自动续跑 (${nextAttempt}/${maxAttempts})`,
          attempt: nextAttempt,
          maxAttempts,
          rootAgentId,
          origin: 'auto_retry',
          resumeSessionId: agent.sessionId,
        });
        return;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.emitEvent(pipeline.id, agent.id, {
          kind: 'error',
          title: '自动续跑节点派发失败，转为汇报主 AI',
          text: message,
        });
      }
    } else if (
      diagnosis.category === 'step_limit' &&
      preferFreshSession &&
      retryPolicy.autoResumeOnStepLimit
    ) {
      // v2.2.2：续跑后再次失败（或旧会话已不适合复用）→ 放弃旧 sessionId，新开干净子 Agent
      const latestPipeline = ctx.store.getPipeline(agent.pipelineId);
      if (latestPipeline?.status !== 'active') return;
      const latestAgent = ctx.store.getAgent(agent.id);
      if (latestAgent?.status !== 'failed') return;
      try {
        ctx.emitEvent(agent.pipelineId, agent.id, {
          kind: 'status_changed',
          title: '新开干净实例重试（已放弃旧会话）',
          text: buildFreshSessionRetryNotice(diagnosis, nextAttempt, maxAttempts),
          data: {
            previousSessionId: agent.sessionId ?? null,
            freshSession: true,
          },
        });
        await ctx.spawnAgent({
          pipelineId: agent.pipelineId,
          phase: agent.phase,
          roleId: agent.roleId,
          prompt: agent.userPrompt,
          skills: agent.injectedSkills.length > 0 ? agent.injectedSkills : undefined,
          mcpHints: agent.injectedMcpHints.length > 0 ? agent.injectedMcpHints : undefined,
          reasoningEffort: agent.reasoningEffort,
          parentNodeIds: [agent.id],
          parentAgentId: agent.id,
          edgeKind: 'retry',
          edgeLabel: `${diagnosis.title} · 新开干净实例重试 (${nextAttempt}/${maxAttempts})`,
          attempt: nextAttempt,
          maxAttempts,
          rootAgentId,
          origin: 'auto_retry',
          freshSession: true,
        });
        return;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.emitEvent(pipeline.id, agent.id, {
          kind: 'error',
          title: '新开干净实例重试派发失败，转为汇报主 AI',
          text: message,
        });
      }
    } else if (
      diagnosis.category === 'lock_conflict' ||
      diagnosis.category === 'timeout' ||
      diagnosis.category === 'rate_limit' ||
      diagnosis.category === 'network' ||
      diagnosis.category === 'killed' ||
      diagnosis.category === 'cli_args' ||
      diagnosis.category === 'invalid_args' ||
      diagnosis.category === 'command_not_found'
    ) {
      if (ctx.autoRetryBackoffMs > 0) {
        const stillActive = await new Promise<boolean>((resolve) => {
          setTimeout(() => {
            // 重试 timer 回调内二次检查最新流水线状态，用户已暂停/收口则不再自动拉起
            resolve(
              ctx.store.getPipeline(agent.pipelineId)?.status === 'active',
            );
          }, ctx.autoRetryBackoffMs);
        });
        if (!stillActive) return;
      } else if (ctx.store.getPipeline(agent.pipelineId)?.status !== 'active') {
        return;
      }
      // 派发前再次确认运行态与节点状态未被人工变更
      const latestAgent = ctx.store.getAgent(agent.id);
      if (latestAgent?.status !== 'failed') return;
      // 仅瞬时网络/限流中断且旧会话可复用时走 --resume，其余新开干净实例
      const transientResume =
        !preferFreshSession &&
        (diagnosis.category === 'rate_limit' || diagnosis.category === 'network') &&
        Boolean(agent.sessionId);
      const resumedFailedAgain = agent.edgeKind === 'resume';
      if (resumedFailedAgain) {
        ctx.emitEvent(agent.pipelineId, agent.id, {
          kind: 'status_changed',
          title: '新开干净实例重试（已放弃旧会话）',
          text: buildFreshSessionRetryNotice(diagnosis, nextAttempt, maxAttempts),
          data: {
            previousSessionId: agent.sessionId ?? null,
            freshSession: true,
          },
        });
      }
      try {
        await ctx.spawnAgent({
          pipelineId: agent.pipelineId,
          phase: agent.phase,
          roleId: agent.roleId,
          prompt: agent.userPrompt,
          skills: agent.injectedSkills.length > 0 ? agent.injectedSkills : undefined,
          reasoningEffort: agent.reasoningEffort,
          parentNodeIds: [agent.id],
          parentAgentId: agent.id,
          edgeKind: transientResume ? 'resume' : 'retry',
          edgeLabel: resumedFailedAgain
            ? `${diagnosis.title} · 新开干净实例重试 (${nextAttempt}/${maxAttempts})`
            : `${diagnosis.title} · 自动重试 (${nextAttempt}/${maxAttempts})`,
          attempt: nextAttempt,
          maxAttempts,
          rootAgentId,
          origin: 'auto_retry',
          ...(transientResume
            ? { resumeSessionId: agent.sessionId }
            : { freshSession: true }),
        });
        return;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.emitEvent(pipeline.id, agent.id, {
          kind: 'error',
          title: '自动重试节点派发失败，转为汇报主 AI',
          text: message,
        });
      }
    }
  }

  // 不可自愈 / 重试耗尽 / 未启用自动续跑：明确汇报主 AI 决策处理（绝不擅自切强模型）
  const exhausted =
    diagnosis.recoverable && currentAttempt >= maxAttempts;
  const reason = `${diagnosis.title}（${diagnosis.category}）${
    exhausted
      ? `· 自动重试已耗尽（${currentAttempt}/${maxAttempts}）`
      : '· 不可自愈或未启用自动续跑'
  }，已汇报主 AI 决策处理`;
  const latestAgent = ctx.store.getAgent(agent.id) ?? agent;
  const latestPipeline = ctx.store.getPipeline(agent.pipelineId) ?? pipeline;
  reportAgentToHost(ctx, latestAgent, latestPipeline, diagnosis, reason);
}

/** 按拼好饭档位或显式角色派发一个子 Agent（异步运行，立刻返回记录） */
export async function executeSpawnAgent(
  ctx: AgentExecutorContext,
  input: SpawnAgentOptions,
): Promise<SpawnAgentResult> {
  const cfg = ctx.getConfig();
  const pipeline = input.pipelineId
    ? ctx.requirePipeline(input.pipelineId)
    : ctx.createPipeline({
        title: input.title ?? input.prompt.slice(0, 48),
        cwd: input.cwd ?? process.cwd(),
        conversationId: input.conversationId,
        conversationTitle: input.conversationTitle,
      });

  // 复用已有流水线时，若原流水线尚未绑定宿主会话，则顺手补填
  if (!pipeline.hostConversationId && input.conversationId) {
    pipeline.hostConversationId = input.conversationId;
    if (input.conversationTitle && !pipeline.hostConversationTitle) {
      pipeline.hostConversationTitle = input.conversationTitle;
    }
  }
  if (input.pipelineId && input.conversationId) {
    ctx.assertPipelineAccess(pipeline, input.conversationId);
  }

  const runtime = normalizeRuntime(cfg.runtime);
  const profile =
    cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
  const phase: PipelinePhase = input.phase ?? 'implement';
  const resolved = resolveRoleForPhase({
    profile,
    roles: cfg.roles,
    phase,
    consecutiveFailures: input.consecutiveFailures ?? 0,
    overrideRoleId: input.roleId,
    hostKind: pipeline.hostKind,
  });

  const resolvedAdapter = ctx.adapters.get(resolved.role.modelConfig.adapter);
  if (resolvedAdapter?.executionMode !== 'host-delegated') {
    const liveLocalAgentsInPipeline = ctx.store
      .listAgents(pipeline.id)
      .filter(
        (a) =>
          a.executionMode === 'local' &&
          (a.status === 'running' || a.status === 'queued'),
      ).length;
    if (liveLocalAgentsInPipeline >= runtime.maxConcurrentAgents) {
      throw new Error(
        `当前流水线运行中的子 Agent 已达并发上限 ${runtime.maxConcurrentAgents}（${liveLocalAgentsInPipeline}/${runtime.maxConcurrentAgents}），请等待收尾或前往「AgentSidecar 总控」调高 maxConcurrentAgents`,
      );
    }
  }

  const globalAddon = runtime.globalSystemAddon.trim();
  const mergedSystemAddon = [resolved.role.systemPromptAddon, globalAddon]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join('\n');
  const role: RoleSpec = {
    ...resolved.role,
    ...(mergedSystemAddon ? { systemPromptAddon: mergedSystemAddon } : {}),
    modelConfig: {
      ...resolved.role.modelConfig,
      reasoningEffort:
        input.reasoningEffort ?? resolved.role.modelConfig.reasoningEffort,
      maxSteps:
        input.maxSteps ??
        resolved.role.modelConfig.maxSteps ??
        runtime.defaultMaxSteps,
    },
  };

  let adapter = ctx.adapters.get(role.modelConfig.adapter);
  let adapterFallbackNote: string | undefined;
  // v2.0.0：惰性本机 CLI 探测——正常派发不再无条件全量扫描 PATH；
  // 仅当找不到目标适配器，或目标适配器（非 host-delegated）自报 isAvailable() === false 时，
  // 才按需调用 probeAdapters() 查找可回退 CLI，避免每次派发产生额外探测开销。
  let probeStatuses: AdapterProbeStatus[] | undefined;
  const getProbeStatuses = (): AdapterProbeStatus[] => {
    if (!probeStatuses) probeStatuses = ctx.probeAdapters();
    return probeStatuses;
  };

  // v2.0.0：动态本机 CLI 探测 + 自动回退
  // 若角色指向的适配器尚未注册但属于内置零配置 CLI 配方（claude / gemini / opencode / pi），
  // 本机已安装时自动套用配方热注册。
  if (!adapter) {
    const requestedId = role.modelConfig.adapter;
    const recipe = getBuiltinCliRecipe(requestedId);
    if (!recipe) {
      throw new Error(`未注册的适配器: ${requestedId}`);
    }
    const statuses = getProbeStatuses();
    const requestedStatus = statuses.find((item) => item.id === requestedId);
    if (requestedStatus?.available && requestedStatus.resolvedPath) {
      const autoAdapter = new CustomCliAdapter({
        id: recipe.id,
        displayName: recipe.displayName,
        command: requestedStatus.resolvedPath,
        argsTemplate: [...recipe.argsTemplate],
        ...(recipe.resumeArgsTemplate
          ? { resumeArgsTemplate: [...recipe.resumeArgsTemplate] }
          : {}),
        parser: recipe.parser,
      });
      ctx.adapters.register(autoAdapter);
      adapter = autoAdapter;
    } else {
      const fallback = pickFallbackAdapter(ctx.adapters, requestedId, statuses);
      if (!fallback) {
        throw new Error(
          buildNoLocalCliError(role, requestedId, requestedStatus?.reason),
        );
      }
      adapterFallbackNote =
        `角色 ${role.id} 指向的适配器「${recipe.displayName}」本机不可用` +
        `（${requestedStatus?.reason ?? '未安装'}），已自动回退到本机已安装的 ` +
        `${fallback.adapter.displayName}（${fallback.adapter.id}）` +
        `${fallback.status.resolvedPath ? `：${fallback.status.resolvedPath}` : ''}`;
      role.modelConfig = {
        ...role.modelConfig,
        adapter: fallback.adapter.id,
        model: defaultModelForFallbackAdapter(
          fallback.adapter.id,
          role.modelConfig.model,
        ),
      };
      adapter = fallback.adapter;
    }
  }
  if (!adapter) {
    throw new Error(`未注册的适配器: ${role.modelConfig.adapter}`);
  }
  const activeAdapter: WorkerAdapter = adapter;

  // 已注册的本地 CLI 适配器本机未安装/不可用时，自动回退到本机实际已安装的可用外部 CLI
  // （优先级 reasonix → dsh → codex → claude → gemini → opencode → pi），并在事件日志透明记录；
  // 若本机没有任何可用外部 CLI，抛出清晰友好的错误并列出安装命令与 doctor 指引。
  // host-delegated 由宿主内建模型托管，不依赖本机 CLI，绝不允许触发本地 CLI 回退。
  const isHostDelegatedAdapter =
    activeAdapter.executionMode === 'host-delegated' ||
    activeAdapter.id === 'host-delegated' ||
    role.modelConfig.adapter === 'host-delegated';
  // 适配器自报可用性（内置本地 CLI 适配器做纯文件系统快速自检，测试注入的 mock 适配器可显式声明）：
  // 仅当非宿主托管且显式声明不可用（isAvailable() === false）时，才惰性探测并回退到其他本机 CLI。
  let declaredAvailable: boolean | undefined;
  if (
    !isHostDelegatedAdapter &&
    activeAdapter.executionMode === 'local' &&
    activeAdapter.id !== 'openai-compat' &&
    typeof activeAdapter.isAvailable === 'function'
  ) {
    try {
      declaredAvailable = Boolean(await activeAdapter.isAvailable());
    } catch {
      declaredAvailable = undefined;
    }
  }
  if (
    !isHostDelegatedAdapter &&
    activeAdapter.executionMode === 'local' &&
    activeAdapter.id !== 'openai-compat' &&
    declaredAvailable === false
  ) {
    const statuses = getProbeStatuses();
    const targetProbeStatus = statuses.find(
      (item) => item.id === activeAdapter.id,
    );
    const fallback = pickFallbackAdapter(ctx.adapters, activeAdapter.id, statuses);
    if (!fallback) {
      throw new Error(
        buildNoLocalCliError(role, activeAdapter.id, targetProbeStatus?.reason),
      );
    }
    adapterFallbackNote =
      `角色 ${role.id} 指向的适配器「${activeAdapter.displayName}」本机不可用` +
      `（${targetProbeStatus?.reason ?? '未安装'}），已自动回退到本机已安装的 ` +
      `${fallback.adapter.displayName}（${fallback.adapter.id}）` +
      `${fallback.status.resolvedPath ? `：${fallback.status.resolvedPath}` : ''}`;
    role.modelConfig = {
      ...role.modelConfig,
      adapter: fallback.adapter.id,
      model: defaultModelForFallbackAdapter(
        fallback.adapter.id,
        role.modelConfig.model,
      ),
    };
    adapter = fallback.adapter;
  }

  // v1.1.0 拟人化命名 + 引擎/真实模型元数据 + 对话权限快照（v1.6.0：提前到编译前以便注入团队花名册）
  const agentId = `ag-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  const existingPipelineAgents = ctx.store.listAgents(pipeline.id);
  const fallbackParentNode = [...(input.parentNodeIds ?? [])]
    .reverse()
    .map((nodeId) => ctx.store.getAgent(nodeId))
    .find((candidate): candidate is AgentRunRecord => Boolean(candidate));
  const resolvedParentAgentId = input.parentAgentId ?? fallbackParentNode?.id;
  const inheritRefId = input.rootAgentId ?? resolvedParentAgentId;
  const inheritedAgent =
    (inheritRefId
      ? existingPipelineAgents.find((a) => a.id === inheritRefId) ??
        ctx.store.getAgent(inheritRefId)
      : undefined) ?? (input.rootAgentId ? fallbackParentNode : undefined);
  const resolvedRootAgentId =
    input.rootAgentId ?? inheritedAgent?.rootAgentId ?? inheritRefId;
  const existingDisplayNames = existingPipelineAgents
    .map((a) => a.displayName)
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
  const displayName =
    (typeof inheritedAgent?.displayName === 'string'
      ? inheritedAgent.displayName.trim()
      : '') ||
    assignAgentDisplayName({
      roleId: role.id,
      roleLabel: role.label,
      archetype: role.archetype,
      phase,
      isInternalBoss: input.isInternalBoss === true,
      existingNames: existingDisplayNames,
    });
  const harness =
    (typeof adapter.harness === 'string' && adapter.harness.trim()) ||
    normalizeHarnessLabel(adapter.id, adapter.displayName, pipeline.hostKind);
  const allowHumanChat = role.allowHumanChat ?? true;

  // v1.6.0：全员互知人名——编译子 Agent prompt 时注入团队花名册、自身称呼与上游父节点拟人名
  const rosterBossAgent = existingPipelineAgents.find(
    (a) => a.isInternalBoss === true,
  );
  const rosterLine = buildTeamRosterSummary(
    pipeline,
    existingPipelineAgents,
    rosterBossAgent,
  );
  const parentRosterRecord =
    [
      ...(resolvedParentAgentId ? [resolvedParentAgentId] : []),
      ...(input.parentAgentIds ?? []),
      ...(input.parentNodeIds ?? []),
    ]
      .map(
        (nodeId) =>
          existingPipelineAgents.find((a) => a.id === nodeId) ??
          ctx.store.getAgent(nodeId),
      )
      .find((candidate): candidate is AgentRunRecord => Boolean(candidate)) ??
    fallbackParentNode;
  const parentRosterName = parentRosterRecord
    ? parentRosterRecord.displayName?.trim() ||
      fallbackDisplayNameForAgent(parentRosterRecord, [])
    : undefined;
  const teamContextLines = [
    '# 团队上下文契约（全员互知人名）',
    `${rosterLine}；你的称呼：${displayName}`,
    ...(parentRosterName ? [`上游交接自：${parentRosterName}`] : []),
  ];

  const compiled = await ctx.promptPipeline.compile({
    cwd: pipeline.cwd,
    role,
    userPrompt: input.prompt,
    skills: input.skills,
    mcpHints: input.mcpHints,
    contextSections: [teamContextLines.join('\n')],
  });

  const now = new Date().toISOString();
  const retryPolicy = resolveRetryPolicy(cfg.retryPolicy);
  const attempt = Math.max(1, Math.trunc(input.attempt ?? 1));
  const maxAttempts = Math.max(
    attempt,
    Math.trunc(input.maxAttempts ?? 1 + retryPolicy.maxAutoRetries),
  );
  // v2.2.2：freshSession: true 时强制放弃旧会话 ID，新开干净子 Agent
  const resumeSessionId =
    input.freshSession === true ? undefined : input.resumeSessionId;
  const resolvedOrigin: AgentRunRecord['origin'] =
    input.origin ??
    (pipeline.origin === 'internal_boss' ||
    Boolean(ctx.store.loadBossState(pipeline.id)?.bossAgentId)
      ? 'internal_boss'
      : 'external_host');

  const agent: AgentRunRecord = {
    id: agentId,
    pipelineId: pipeline.id,
    phase,
    roleId: role.id,
    roleLabel: role.label,
    archetype: role.archetype,
    adapter: adapter.id,
    executionMode: adapter.executionMode,
    model: role.modelConfig.model,
    costTier: role.modelConfig.costTier,
    reasoningEffort: role.modelConfig.reasoningEffort,
    permissionMode: role.permissionMode,
    cwd: pipeline.cwd,
    workspaceMode: input.workspaceMode ?? 'shared',
    status: adapter.executionMode === 'host-delegated' ? 'waiting_host' : 'running',
    ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
    userPrompt: input.prompt,
    compiledPrompt: compiled.compiledPrompt,
    injectedSkills: compiled.resolvedSkills,
    injectedMcpHints: compiled.resolvedMcpHints,
    createdAt: now,
    updatedAt: now,
    metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
    ...(input.parentNodeIds && input.parentNodeIds.length > 0
      ? { parentNodeIds: [...input.parentNodeIds] }
      : {}),
    ...(input.edgeKind ? { edgeKind: input.edgeKind } : {}),
    ...(input.edgeLabel ? { edgeLabel: input.edgeLabel } : {}),
    attempt,
    maxAttempts,
    ...(resolvedRootAgentId ? { rootAgentId: resolvedRootAgentId } : {}),
    ...(resolvedParentAgentId ? { parentAgentId: resolvedParentAgentId } : {}),
    ...(resolvedOrigin ? { origin: resolvedOrigin } : {}),
    displayName,
    harness,
    allowHumanChat,
    ...(input.isInternalBoss === true ? { isInternalBoss: true } : {}),
    ...(input.taskPattern ? { taskPattern: input.taskPattern } : {}),
    ...(input.taskGroup && input.taskGroup.trim()
      ? { taskGroup: input.taskGroup.trim() }
      : {}),
    ...(input.parentAgentIds && input.parentAgentIds.length > 0
      ? { parentAgentIds: [...input.parentAgentIds] }
      : {}),
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
  };

  if (input.recordInPipelineAgentIds !== false) {
    pipeline.agentIds.push(agent.id);
  }
  pipeline.updatedAt = now;
  // 记录派发瞬间宿主会话 transcript/会话文件字节数，供监督器判断主 AI 是否绕过拼好饭干重活
  if (
    pipeline.hostConversationId ||
    pipeline.hostKind?.trim().toLowerCase() === 'codex'
  ) {
    const createdAtMs = Date.parse(pipeline.createdAt);
    const spawnBytes = ctx.measureHostConversationBytes(
      pipeline.hostKind,
      pipeline.hostConversationId,
      {
        cwd: pipeline.cwd,
        ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
      },
    );
    if (pipeline.primaryHostBaselineBytes === undefined && spawnBytes > 0) {
      pipeline.primaryHostBaselineBytes = spawnBytes;
    }
    pipeline.lastSpawnHostBytes = spawnBytes;
  }
  ctx.store.savePipeline(pipeline);
  ctx.store.saveAgent(agent);

  ctx.emitEvent(pipeline.id, agent.id, {
    kind: 'run_started',
    title: `启动 ${agent.roleLabel} (${agent.model})`,
    text: resolved.escalated
      ? `触发升级路由 -> ${agent.roleLabel} | 阶段=${phase}`
      : `阶段=${phase} | 思考深度=${agent.reasoningEffort ?? 'default'}`,
  });

  if (adapterFallbackNote) {
    ctx.emitEvent(pipeline.id, agent.id, {
      kind: 'status_changed',
      title: '适配器自动回退',
      text: adapterFallbackNote,
      data: { requestedAdapter: resolved.role.modelConfig.adapter, fallbackAdapter: adapter.id },
    });
  }

  if (resolved.escalated && ctx.tracer.enabled) {
    ctx.tracer.recordInstantSpan({
      traceId: ctx.traceIdFor(pipeline.id),
      kind: 'escalation',
      name: `升级路由 -> ${agent.roleLabel} (${agent.model})`,
      pipelineId: pipeline.id,
      ...(pipeline.hostConversationId
        ? { hostConversationId: pipeline.hostConversationId }
        : {}),
      agentId: agent.id,
      adapter: agent.adapter,
      model: agent.model,
      costTier: agent.costTier,
      status: 'ok',
      attributes: {
        phase,
        roleId: agent.roleId,
        consecutiveFailures: input.consecutiveFailures ?? 0,
      },
    });
  }

  ctx.launchAdapterTurn(agent, role, compiled.compiledPrompt, resumeSessionId);
  return { pipeline, agent, escalated: resolved.escalated };
}

/** 启动一次适配器轮次：采集流式事件、累加 Token/步骤并处理终态收口 */
export function launchAdapterTurn(
  ctx: AgentExecutorContext,
  agent: AgentRunRecord,
  role: RoleSpec,
  prompt: string,
  resumeSessionId: string | undefined,
): void {
  const adapter = ctx.adapters.get(agent.adapter);
  if (!adapter) return;

  const turnStartMs = Date.now();
  let firstEventRecorded = false;

  const turnHostConversationId = ctx.tracer.enabled
    ? ctx.traceHostConversationId(agent.pipelineId)
    : undefined;
  const turnSpan = ctx.tracer.enabled
    ? ctx.tracer.startSpan({
        traceId: ctx.traceIdFor(agent.pipelineId),
        kind: 'agent_turn',
        name: `${agent.roleLabel} · ${agent.model}`,
        pipelineId: agent.pipelineId,
        ...(turnHostConversationId ? { hostConversationId: turnHostConversationId } : {}),
        agentId: agent.id,
        adapter: agent.adapter,
        model: agent.model,
        costTier: agent.costTier,
        attributes: {
          phase: agent.phase,
          resumed: Boolean(resumeSessionId),
        },
      })
    : undefined;

  // 多轮 --resume 累加基线：本轮上报值视为轮内增量上界，写入 base + turn 避免重复或低估
  const baseline = ctx.requireAgent(agent.id);
  const baseIn = baseline.metrics.inputTokens;
  const baseOut = baseline.metrics.outputTokens;
  const baseSteps = baseline.metrics.steps;
  const baseCached = baseline.metrics.cachedTokens ?? 0;
  const baseCost = baseline.metrics.costUsd ?? 0;
  let turnIn = 0;
  let turnOut = 0;
  let turnSteps = 0;
  let turnCached = 0;
  let turnCost = 0;

  const handle = adapter.run(
    {
      pipelineId: agent.pipelineId,
      agentId: agent.id,
      cwd: agent.cwd,
      prompt,
      permissionMode: agent.permissionMode,
      modelConfig: {
        ...role.modelConfig,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
      },
      resumeSessionId,
    },
    {
      onEvent: (partial) => {
        if (
          !firstEventRecorded &&
          (partial.kind === 'thinking' ||
            partial.kind === 'tool_call' ||
            partial.kind === 'assistant_msg')
        ) {
          firstEventRecorded = true;
          const eventAgent = ctx.store.getAgent(agent.id);
          if (eventAgent) {
            eventAgent.metrics.firstEventMs = Math.max(
              0,
              Date.now() - turnStartMs,
            );
            eventAgent.updatedAt = new Date().toISOString();
            ctx.store.saveAgent(eventAgent);
          }
        }
        ctx.emitEvent(agent.pipelineId, agent.id, partial);
      },
      onSessionId: (sid) => {
        const latest = ctx.requireAgent(agent.id);
        latest.sessionId = sid;
        latest.updatedAt = new Date().toISOString();
        ctx.store.saveAgent(latest);
      },
      onModel: (model) => {
        // v1.1.0：动态捕获真实模型原名并持久化（绝不翻译或截断）
        const captured =
          typeof model === 'string' ? model.trim() : '';
        if (!captured) return;
        const latest = ctx.requireAgent(agent.id);
        if (latest.actualModel === captured) return;
        latest.actualModel = captured;
        latest.updatedAt = new Date().toISOString();
        ctx.store.saveAgent(latest);
        ctx.emitEvent(agent.pipelineId, agent.id, {
          kind: 'status_changed',
          title: `捕获真实模型：${captured}`,
          data: { actualModel: captured },
        });
      },
      onMetrics: (partial) => {
        const latest = ctx.requireAgent(agent.id);
        if (partial.inputTokens !== undefined) {
          turnIn = Math.max(turnIn, partial.inputTokens);
          latest.metrics.inputTokens = baseIn + turnIn;
        }
        if (partial.outputTokens !== undefined) {
          turnOut = Math.max(turnOut, partial.outputTokens);
          latest.metrics.outputTokens = baseOut + turnOut;
        }
        if (partial.cachedTokens !== undefined) {
          turnCached = Math.max(turnCached, partial.cachedTokens);
          latest.metrics.cachedTokens = baseCached + turnCached;
        }
        if (partial.costUsd !== undefined) {
          turnCost = Math.max(turnCost, partial.costUsd);
          latest.metrics.costUsd = baseCost + turnCost;
        }
        if (partial.steps !== undefined) {
          turnSteps = Math.max(turnSteps, partial.steps);
          latest.metrics.steps = baseSteps + turnSteps;
        }
        if (latest.metrics.inputTokens > 0) {
          latest.metrics.cacheHitRate = Number(
            (
              (latest.metrics.cachedTokens ?? 0) / latest.metrics.inputTokens
            ).toFixed(4),
          );
        }
        latest.updatedAt = new Date().toISOString();
        ctx.store.saveAgent(latest);
        ctx.broadcastChange(agent.pipelineId);
      },
    },
  );

  if (adapter.executionMode === 'local') {
    ctx.activeHandles.set(agent.id, handle);
  }

  handle.promise
    .then(async (res) => {
      ctx.activeHandles.delete(agent.id);
      const latest = ctx.requireAgent(agent.id);
      if (res.sessionId) latest.sessionId = res.sessionId;
      if (res.summary) latest.summary = res.summary;
      if (res.error) latest.error = res.error;
      latest.exitCode = res.exitCode;
      latest.updatedAt = new Date().toISOString();
      latest.metrics.durationMs = Math.max(0, Date.now() - turnStartMs);
      latest.schemaVersion = latest.schemaVersion ?? TELEMETRY_SCHEMA_VERSION;

      if (res.waitingHost) {
        latest.status = 'waiting_host';
        ctx.store.saveAgent(latest);
        ctx.broadcastChange(latest.pipelineId);
        ctx.tracer.finishSpan(turnSpan, {
          status: 'ok',
          attributes: { waitingHost: true, exitCode: res.exitCode },
        });
        return;
      }

      const wasInterrupt = ctx.interruptPending.delete(agent.id);
      const explicitlyStopped =
        latest.status === 'paused' || latest.status === 'aborted';
      const pendingMessages = ctx.store
        .listInbox(latest.pipelineId, latest.id)
        .filter((m) => m.status === 'queued');

      if (
        !explicitlyStopped &&
        pendingMessages.length > 0 &&
        (wasInterrupt || latest.status !== 'aborted')
      ) {
        latest.status = 'running';
        ctx.store.saveAgent(latest);
        ctx.tracer.finishSpan(turnSpan, {
          status: res.exitCode === 0 ? 'ok' : 'error',
          attributes: { exitCode: res.exitCode, continued: true },
        });
        ctx.drainInboxAndResume(latest.id);
        return;
      }

      if (!explicitlyStopped) {
        latest.status = res.exitCode === 0 ? 'completed' : 'failed';
        latest.finishedAt = latest.updatedAt;
      }
      // 修复纯评审（steps=0）Bug：正常退出且已有总结文本或输出 Token 时至少记 1 步
      if (
        res.exitCode === 0 &&
        ((typeof latest.summary === 'string' &&
          latest.summary.trim().length > 0) ||
          latest.metrics.outputTokens > 0)
      ) {
        latest.metrics.steps = Math.max(1, latest.metrics.steps);
      }
      if (latest.metrics.inputTokens > 0) {
        latest.metrics.cacheHitRate = Number(
          (
            (latest.metrics.cachedTokens ?? 0) / latest.metrics.inputTokens
          ).toFixed(4),
        );
      }
      if (latest.status === 'failed' || latest.status === 'aborted') {
        if (latest.status === 'failed') {
          // v1.0.0：结构化失败诊断（绝不把模型正常阶段汇报正文塞成 error）
          const diagnosis =
            res.failureDiagnosis ??
            diagnoseAgentFailure({
              exitCode: res.exitCode,
              exitSignal: res.exitSignal,
              errorText: latest.error ?? res.error ?? '',
              summaryText: latest.summary,
              steps: latest.metrics.steps,
              hasSessionId: Boolean(latest.sessionId),
            });
          latest.failureDiagnosis = diagnosis;
          latest.error = `${diagnosis.title}：${diagnosis.detail}`;
          latest.errorCategory = diagnosisToErrorCategory(
            diagnosis.category,
          );
        } else {
          latest.errorCategory = classifyErrorCategory(
            latest.error ?? res.error,
            res.exitCode,
          );
        }
      }
      persistReviewVerdictIfApplicable(latest);
      ctx.store.saveAgent(latest);
      if (latest.status === 'failed' && !explicitlyStopped) {
        try {
          // 节点级自动续跑/重试，重试耗尽或不可自愈时汇报主 AI（绝不擅自切强模型）
          await maybeAutoContinueOrReport(ctx, latest);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.emitEvent(latest.pipelineId, latest.id, {
            kind: 'error',
            title: '节点自动续跑/汇报调度异常',
            text: message,
          });
        }
      }
      ctx.emitEvent(latest.pipelineId, latest.id, {
        kind: 'status_changed',
        title: `阶段结束: ${latest.status} (exit=${res.exitCode})`,
        text: res.error,
      });
      ctx.tracer.finishSpan(turnSpan, {
        status: explicitlyStopped
          ? 'aborted'
          : res.exitCode === 0
            ? 'ok'
            : 'error',
        attributes: {
          exitCode: res.exitCode,
          agentStatus: latest.status,
          ...(res.error ? { error: res.error.slice(0, 200) } : {}),
        },
      });
    })
    .catch((err: unknown) => {
      ctx.activeHandles.delete(agent.id);
      ctx.interruptPending.delete(agent.id);
      const message = err instanceof Error ? err.message : String(err);
      ctx.tracer.finishSpan(turnSpan, {
        status: 'error',
        attributes: { error: message.slice(0, 200) },
      });
      const latest = ctx.store.getAgent(agent.id);
      if (!latest) return;
      latest.status = 'failed';
      latest.error = `子 Agent 执行异常: ${message}`;
      latest.updatedAt = new Date().toISOString();
      latest.finishedAt = latest.updatedAt;
      latest.metrics.durationMs = Math.max(0, Date.now() - turnStartMs);
      latest.errorCategory = classifyErrorCategory(latest.error);
      latest.schemaVersion = latest.schemaVersion ?? TELEMETRY_SCHEMA_VERSION;
      ctx.store.saveAgent(latest);
      ctx.emitEvent(latest.pipelineId, latest.id, {
        kind: 'error',
        title: '子 Agent 执行异常',
        text: message,
      });
    });
}

/** 消费排队信箱并续跑指定本地子 Agent（steer / followup / interrupt 共用） */
export function drainInboxAndResume(
  ctx: AgentExecutorContext,
  agentId: string,
  fallbackPrompt?: string,
): void {
  const agent = ctx.requireAgent(agentId);
  const cfg = ctx.getConfig();
  const role =
    cfg.roles.find((r) => r.id === agent.roleId) ?? cfg.roles[0];
  const queued = ctx.store
    .listInbox(agent.pipelineId, agent.id)
    .filter((m) => m.status === 'queued');

  const promptLines: string[] = [];
  const now = new Date().toISOString();
  for (const msg of queued) {
    const label = msg.from === 'human' ? '真人补充指令（最高优先级）' : '主 Agent 指令';
    promptLines.push(`[${label}] ${msg.content}`);
    msg.status = 'delivered';
    msg.deliveredAt = now;
    ctx.store.updateInbox(agent.pipelineId, msg);
  }

  const combinedPrompt =
    promptLines.length > 0
      ? `收到新指令，请立即在当前上下文中采纳并继续执行：\n\n${promptLines.join('\n\n')}`
      : (fallbackPrompt ?? '请继续执行。');

  agent.status = 'running';
  agent.updatedAt = now;
  ctx.store.saveAgent(agent);

  const adapter = ctx.adapters.get(agent.adapter);
  const supportsResume = adapter?.capabilities.resume ?? false;
  const resumeSessionId = supportsResume ? agent.sessionId : undefined;

  ctx.emitEvent(agent.pipelineId, agent.id, {
    kind: 'status_changed',
    title: !supportsResume
      ? '开启新一轮（适配器不支持无损续跑）'
      : resumeSessionId
        ? `无损续跑 (session=${resumeSessionId.slice(0, 18)})`
        : '开启后续轮次',
  });

  ctx.launchAdapterTurn(agent, role, combinedPrompt, resumeSessionId);
}
