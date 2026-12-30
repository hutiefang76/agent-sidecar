import type { EventEmitter } from 'node:events';
import type {
  AgentEvent,
  AgentRunRecord,
  AgentRunStatus,
  PipelineRecord,
  RatioProfileId,
  ReasoningEffort,
  WorkbenchConfig,
} from '../../shared/types.js';
import type { AdapterRegistry } from '../../adapters/registry.js';
import type { RunStore } from '../store.js';
import type { AutonomousLoopResult } from './boss-coordinator.js';
import type { SpawnAgentOptions } from './agent-executor.js';
import type { GateRunnerContext } from './gate-runner.js';
import { runAutonomousGatesBatch } from './gate-runner.js';
import { resolveRoleForPhase } from '../routing.js';
import {
  buildRepairPrompt,
  buildReviewPrompt,
  buildReviewRepairPrompt,
  describeGateCommands,
  describeGatesForLog,
  findLatestAutoRetryChild,
  normalizeAutonomousGates,
  normalizeMaxRepairRounds,
  normalizeMaxReviewRounds,
  parseReviewVerdict,
} from './retry-policy.js';

/* ------------------ 0-Token 自治闭环状态机（实现 → 门禁 → 自动只读审核 → 修复 → 复审 → 收口） ------------------ */

export type AutonomyEventInput = Omit<
  AgentEvent,
  'seq' | 'ts' | 'pipelineId' | 'agentId'
>;

/** 自治闭环所需的最小上下文（由 OrchestratorService 注入） */
export interface AutonomousLoopContext {
  store: RunStore;
  adapters: AdapterRegistry;
  events: EventEmitter;
  getConfig(): WorkbenchConfig;
  requirePipeline(id: string): PipelineRecord;
  assertPipelineAccess(pipeline: PipelineRecord, conversationId?: string): void;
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
  updatePipelineProfile(pipelineId: string, profileId: RatioProfileId): PipelineRecord;
  spawnAgent(input: SpawnAgentOptions): Promise<{
    pipeline: PipelineRecord;
    agent: AgentRunRecord;
    escalated: boolean;
  }>;
  gateContext: GateRunnerContext;
  persistPipelineSummary(pipelineId: string, reason?: string): string | undefined;
  emitEvent(
    pipelineId: string,
    agentId: string,
    partial: AutonomyEventInput,
  ): AgentEvent;
  waitForAgentTerminal(agentId: string): Promise<AgentRunStatus>;
  trackLoopCompletion(
    loopResult: AutonomousLoopResult,
    completion: Promise<void>,
  ): void;
  getPipelineDigest(pipelineId: string): string;
}

export interface RunAutonomousLoopInput {
  pipelineId?: string;
  title?: string;
  cwd?: string;
  profileId?: RatioProfileId;
  prompt: string;
  gateName?: string;
  gateCommand?: string;
  gateCommands?: Array<{ name: string; command: string }>;
  maxRepairRounds?: number;
  enableAutoReview?: boolean;
  maxReviewRounds?: number;
  reviewRoleId?: string;
  skills?: string[];
  reasoningEffort?: ReasoningEffort;
  conversationId?: string;
  conversationTitle?: string;
}

export interface AutonomousLoopBackgroundParams {
  pipelineId: string;
  initialAgentId: string;
  prompt: string;
  gates: Array<{ name: string; command: string }>;
  maxRepairRounds: number;
  enableAutoReview: boolean;
  maxReviewRounds: number;
  reviewRoleId?: string;
  skills?: string[];
  reasoningEffort?: ReasoningEffort;
  loopResult?: AutonomousLoopResult;
}

export interface WaitForPipelineInput {
  pipelineId: string;
  agentIds?: string[];
  waitFor?: 'all' | 'any';
  timeoutSeconds?: number;
}

export interface WaitForPipelineResult {
  pipelineId: string;
  done: boolean;
  timedOut: boolean;
  completedIds: string[];
  failedIds: string[];
  pausedIds: string[];
  waitingHostIds: string[];
  runningIds: string[];
  digest: string;
}

/** 子 Agent 是否已进入终态（completed / failed / paused / aborted） */
export function isTerminalAgentStatus(status: AgentRunStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'paused' ||
    status === 'aborted'
  );
}

/** 更新流水线状态并落盘 */
export function setPipelineStatus(
  ctx: Pick<AutonomousLoopContext, 'store'>,
  pipelineId: string,
  status: PipelineRecord['status'],
): PipelineRecord | undefined {
  const pipeline = ctx.store.getPipeline(pipelineId);
  if (!pipeline) return undefined;
  pipeline.status = status;
  pipeline.updatedAt = new Date().toISOString();
  ctx.store.savePipeline(pipeline);
  return pipeline;
}

/** 自治闭环失败收口：写入 pendingHostReport、置流水线 failed、落盘事件与总结 */
export function failAutonomousLoop(
  ctx: AutonomousLoopContext,
  pipelineId: string,
  agentId: string,
  reason: string,
  failureTail: string,
): void {
  const pipeline = ctx.store.getPipeline(pipelineId);
  const now = new Date().toISOString();
  if (pipeline) {
    const failedAgent = ctx.store.getAgent(agentId);
    const diagnosis =
      pipeline.pendingHostReport?.diagnosis ?? failedAgent?.failureDiagnosis;
    pipeline.pendingHostReport = {
      nodeId: agentId,
      reason,
      ...(diagnosis ? { diagnosis } : {}),
      agentId,
      ts: now,
    };
    pipeline.updatedAt = now;
    if (failedAgent) {
      failedAgent.reportedTo =
        failedAgent.origin === 'internal_boss' ? 'internal_boss' : 'external_host';
      failedAgent.updatedAt = now;
      ctx.store.saveAgent(failedAgent);
    }
    ctx.store.savePipeline(pipeline);
  }
  setPipelineStatus(ctx, pipelineId, 'failed');
  const tail = failureTail.trim().slice(-800);
  ctx.emitEvent(pipelineId, agentId, {
    kind: 'status_changed',
    title: '❌ 自治闭环失败：需要人工/主 AI 介入',
    text: tail ? `${reason}\n${tail}` : reason,
  });
  ctx.persistPipelineSummary(pipelineId, reason);
}

/**
 * 0-Token 自治闭环（彻底替代外部黑盒脚本）：
 * 立即创建/复用流水线并启动首轮 implement 子 Agent，随后在后台异步执行
 * 「等待子 Agent 终态 -> 确定性门禁 -> 失败自动 repair（连续失败触发拼好饭升级）-> 收口」循环。
 * 本方法绝不等待子 Agent 结束，可在 MCP 工具中安全调用而不触发超时。
 */
export async function runAutonomousLoop(
  ctx: AutonomousLoopContext,
  input: RunAutonomousLoopInput,
): Promise<AutonomousLoopResult> {
  let pipeline: PipelineRecord;
  if (input.pipelineId) {
    pipeline = ctx.requirePipeline(input.pipelineId);
    if (input.conversationId) {
      ctx.assertPipelineAccess(pipeline, input.conversationId);
    }
    if (input.profileId && pipeline.profileId !== input.profileId) {
      const cfg = ctx.getConfig();
      if (cfg.profiles.some((p) => p.id === input.profileId)) {
        pipeline = ctx.updatePipelineProfile(pipeline.id, input.profileId);
      }
    }
    // 复用已有流水线时，若原流水线尚未绑定宿主会话，则顺手补填
    if (!pipeline.hostConversationId && input.conversationId) {
      pipeline.hostConversationId = input.conversationId;
      if (input.conversationTitle && !pipeline.hostConversationTitle) {
        pipeline.hostConversationTitle = input.conversationTitle;
      }
      pipeline.updatedAt = new Date().toISOString();
      ctx.store.savePipeline(pipeline);
    }
  } else {
    pipeline = ctx.createPipeline({
      title: input.title ?? input.prompt.slice(0, 48),
      cwd: input.cwd ?? process.cwd(),
      profileId: input.profileId,
      conversationId: input.conversationId,
      conversationTitle: input.conversationTitle,
    });
  }

  const gates = normalizeAutonomousGates(input);
  const { pipeline: startedPipeline, agent } = await ctx.spawnAgent({
    pipelineId: pipeline.id,
    phase: 'implement',
    prompt: input.prompt,
    skills: input.skills,
    reasoningEffort: input.reasoningEffort,
    conversationId: input.conversationId,
    conversationTitle: input.conversationTitle,
  });

  const pipelineId = startedPipeline.id;
  const initialAgentId = agent.id;
  const maxRepairRounds = normalizeMaxRepairRounds(input.maxRepairRounds);
  const maxReviewRounds = normalizeMaxReviewRounds(input.maxReviewRounds);
  const enableAutoReview = input.enableAutoReview !== false && maxReviewRounds > 0;
  const loopResult: AutonomousLoopResult = {
    pipeline: ctx.store.getPipeline(pipelineId) ?? startedPipeline,
    initialAgentId,
    reviewEnabled: enableAutoReview,
    reviewRoundsUsed: 0,
    reviewAgentIds: [],
  };

  startAutonomousLoopBackground(ctx, {
    pipelineId,
    initialAgentId,
    prompt: input.prompt,
    gates,
    maxRepairRounds,
    enableAutoReview,
    maxReviewRounds,
    reviewRoleId: input.reviewRoleId,
    skills: input.skills,
    reasoningEffort: input.reasoningEffort,
    loopResult,
  });

  return loopResult;
}

/** 统一的自治闭环后台启动器：记录完整收尾 Promise，供内部主 Agent 等待闭环结束后回流审核 */
export function startAutonomousLoopBackground(
  ctx: AutonomousLoopContext,
  params: AutonomousLoopBackgroundParams,
): void {
  const { pipelineId, initialAgentId, loopResult } = params;
  const background = runAutonomousLoopBackground(ctx, params).catch(
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        if (loopResult) {
          loopResult.reviewPassed = false;
          loopResult.reviewVerdictSummary = `自治闭环内部异常: ${message}`;
        }
        const latest = ctx.store.getPipeline(pipelineId);
        if (latest && latest.status === 'active') {
          latest.status = 'failed';
          latest.updatedAt = new Date().toISOString();
          ctx.store.savePipeline(latest);
          try {
            ctx.persistPipelineSummary(latest.id, message);
          } catch {
            // 收口总结落盘失败不影响异常记录
          }
        }
        ctx.emitEvent(pipelineId, initialAgentId, {
          kind: 'error',
          title: '自治闭环内部异常：需要人工/主 AI 介入',
          text: message,
        });
      } catch {
        // 兜底日志失败也不再抛出，避免未捕获异常
      }
    },
  );
  if (loopResult) {
    ctx.trackLoopCompletion(loopResult, background);
  }
}

/** 自治闭环后台状态机：等待终态 → 门禁 → 自动只读审核 → 修复 → 复审 → 收口 */
export async function runAutonomousLoopBackground(
  ctx: AutonomousLoopContext,
  params: AutonomousLoopBackgroundParams,
): Promise<void> {
  const {
    pipelineId,
    prompt,
    gates,
    maxRepairRounds,
    enableAutoReview,
    maxReviewRounds,
    reviewRoleId,
    skills,
    reasoningEffort,
    loopResult,
  } = params;

  const gateLabel = describeGatesForLog(gates);
  let currentAgentId = params.initialAgentId;
  let repairRound = 0;
  let reviewRound = 0;

  const updateResult = (patch: Partial<AutonomousLoopResult>): void => {
    if (loopResult) Object.assign(loopResult, patch);
  };

  while (true) {
    const status = await ctx.waitForAgentTerminal(currentAgentId);

    // v1.0.0：若当前节点失败后自动派生了独立的续跑/重试后继节点，沿新节点继续等待闭环
    if (status === 'failed') {
      const autoChild = findLatestAutoRetryChild(
        ctx.store.listAgents(pipelineId),
        currentAgentId,
      );
      if (autoChild) {
        currentAgentId = autoChild.id;
        continue;
      }
    }

    if (status === 'paused' || status === 'aborted') {
      ctx.emitEvent(pipelineId, currentAgentId, {
        kind: 'status_changed',
        title: '自治闭环已优雅退出',
        text: `检测到人工${status === 'paused' ? '暂停' : '中止'}，不再自动推进。`,
      });
      return;
    }

    let failureTail = '';
    let lastFailedGateNodeIds: string[] = [];

    if (status === 'completed') {
      const gateOutcome = await runAutonomousGatesBatch(
        ctx.gateContext,
        pipelineId,
        gates,
        currentAgentId,
      );
      if (gateOutcome.passed) {
        // 门禁全部通过（或未配置门禁且实现成功）：未开启自动审核则直接绿灯收口
        if (!enableAutoReview || maxReviewRounds <= 0) {
          setPipelineStatus(ctx, pipelineId, 'completed');
          ctx.emitEvent(pipelineId, currentAgentId, {
            kind: 'status_changed',
            title: '✅ 自治闭环绿灯收口',
            text: `${gateOutcome.passedSummary}，流水线状态已置为 completed。`,
          });
          ctx.persistPipelineSummary(
            pipelineId,
            `${gateOutcome.passedSummary}，自治闭环绿灯收口`,
          );
          return;
        }

        // 解析审核角色（按当前档位 review 阶段角色，可显式 reviewRoleId 覆盖）
        const cfg = ctx.getConfig();
        const pipelineRecord = ctx.store.getPipeline(pipelineId);
        const profile =
          cfg.profiles.find((p) => p.id === pipelineRecord?.profileId) ??
          cfg.profiles[0];
        if (!profile) {
          failAutonomousLoop(
            ctx,
            pipelineId,
            currentAgentId,
            `未找到流水线档位配置: ${pipelineRecord?.profileId ?? 'unknown'}`,
            gateOutcome.passedSummary,
          );
          return;
        }
        const resolvedReview = resolveRoleForPhase({
          profile,
          roles: cfg.roles,
          phase: 'review',
          consecutiveFailures: 0,
          overrideRoleId: reviewRoleId,
          hostKind: pipelineRecord?.hostKind,
        });
        const reviewAdapter = ctx.adapters.get(
          resolvedReview.role.modelConfig.adapter,
        );

        // 审核角色为 host-delegated（如 ratio-60/80 的 worker-host-pro）：不死等，交还宿主主 AI 审阅
        if (reviewAdapter?.executionMode === 'host-delegated') {
          updateResult({
            waitingHostReview: true,
            reviewPassed: false,
            reviewVerdictSummary: `审核角色 ${resolvedReview.role.id} 属于 host-delegated，已移交主 AI/宿主审阅`,
          });
          ctx.emitEvent(pipelineId, currentAgentId, {
            kind: 'status_changed',
            title: '⏸ 自动审核已移交主 AI/宿主审阅',
            text:
              `审核角色 ${resolvedReview.role.label} (${resolvedReview.role.modelConfig.model}) 为 host-delegated，` +
              `不阻塞等待本地审核；流水线已暂停等待主 AI/宿主审阅（waitingHostReview=true, reviewPassed=false）。`,
            data: {
              waitingHostReview: true,
              reviewPassed: false,
              reviewRoleId: resolvedReview.role.id,
              reviewRound,
              maxReviewRounds,
            },
          });
          setPipelineStatus(ctx, pipelineId, 'paused');
          ctx.persistPipelineSummary(
            pipelineId,
            `自动审核角色 ${resolvedReview.role.id} 属于 host-delegated，已移交主 AI/宿主审阅`,
          );
          return;
        }

        reviewRound += 1;
        updateResult({ reviewRoundsUsed: reviewRound });
        const latestImpl = ctx.store.getAgent(currentAgentId);
        const reviewPrompt = buildReviewPrompt({
          reviewRound,
          maxReviewRounds,
          originalPrompt: prompt,
          gateSummary: gateOutcome.passedSummary,
          implementationSummary: latestImpl?.summary?.trim() || '(无摘要)',
        });
        ctx.emitEvent(pipelineId, currentAgentId, {
          kind: 'status_changed',
          title: `启动第 ${reviewRound}/${maxReviewRounds} 轮自动只读审核`,
          text: `审核角色：${resolvedReview.role.label} (${resolvedReview.role.modelConfig.model})`,
        });
        const reviewParentId =
          gateOutcome.passedGateNodeIds.length > 0
            ? gateOutcome.passedGateNodeIds[
                gateOutcome.passedGateNodeIds.length - 1
              ]
            : currentAgentId;
        const reviewSpawn = await ctx.spawnAgent({
          pipelineId,
          phase: 'review',
          prompt: reviewPrompt,
          roleId: reviewRoleId,
          skills,
          reasoningEffort,
          // 审核旁路不写入 pipeline.agentIds，保持主实现链锚点与既有任务轮次统计向后兼容
          recordInPipelineAgentIds: false,
          parentNodeIds: [reviewParentId],
          edgeKind: 'review',
          edgeLabel: '提交独立审核',
        });
        const reviewAgentId = reviewSpawn.agent.id;
        if (loopResult) {
          loopResult.reviewAgentIds = loopResult.reviewAgentIds ?? [];
          loopResult.reviewAgentIds.push(reviewAgentId);
        }
        const reviewStatus = await ctx.waitForAgentTerminal(reviewAgentId);

        if (reviewStatus === 'paused' || reviewStatus === 'aborted') {
          ctx.emitEvent(pipelineId, reviewAgentId, {
            kind: 'status_changed',
            title: '自治闭环已优雅退出',
            text: `检测到人工${reviewStatus === 'paused' ? '暂停' : '中止'}审核子 Agent，不再自动推进。`,
          });
          return;
        }

        const reviewAgent = ctx.store.getAgent(reviewAgentId);
        const reviewText =
          reviewStatus === 'completed'
            ? (reviewAgent?.summary ?? '')
            : (reviewAgent?.error ?? reviewAgent?.summary ?? '');
        const verdict = parseReviewVerdict(reviewText);
        const reviewPassed = verdict.passed && reviewStatus === 'completed';
        updateResult({
          reviewPassed,
          reviewVerdictSummary: verdict.reason,
        });

        if (reviewPassed) {
          setPipelineStatus(ctx, pipelineId, 'completed');
          ctx.emitEvent(pipelineId, currentAgentId, {
            kind: 'status_changed',
            title: '✅ 自治闭环绿灯收口',
            text:
              `自动审核第 ${reviewRound}/${maxReviewRounds} 轮通过（${verdict.reason}）；` +
              `${gateOutcome.passedSummary}，流水线状态已置为 completed。`,
          });
          ctx.persistPipelineSummary(
            pipelineId,
            `自动审核第 ${reviewRound} 轮通过，${gateOutcome.passedSummary}，自治闭环绿灯收口`,
          );
          return;
        }

        const blocking =
          verdict.blockingFindings.trim() ||
          reviewAgent?.error ||
          reviewText.trim() ||
          `审核子 Agent ${reviewAgentId} 终止状态=${reviewStatus}`;

        // 审核打回修复边界：修复轮数已耗尽（含 maxRepairRounds=0）时绝不越界派发 repair
        if (repairRound >= maxRepairRounds) {
          failAutonomousLoop(
            ctx,
            pipelineId,
            reviewAgentId,
            `自动审核在第 ${reviewRound}/${maxReviewRounds} 轮未通过（${verdict.reason}），且已达最大修复轮数 ${maxRepairRounds}，不再派发 repair，需人工/主 AI 拍板。`,
            blocking,
          );
          return;
        }

        if (reviewRound >= maxReviewRounds) {
          failAutonomousLoop(
            ctx,
            pipelineId,
            reviewAgentId,
            `自动审核在第 ${reviewRound}/${maxReviewRounds} 轮仍未通过（${verdict.reason}），已达最大审核轮数，需人工/主 AI 拍板。`,
            blocking,
          );
          return;
        }

        // 审核打回：把 P0/P1 阻塞项回喂给 phase:'repair' 执行者修复，随后重跑全部门禁并进入下一轮审核
        repairRound += 1;
        const reviewRepairPrompt = buildReviewRepairPrompt({
          repairRound,
          maxRepairRounds,
          reviewRound,
          maxReviewRounds,
          blockingFindings: blocking,
          originalPrompt: prompt,
        });
        const reviewRepair = await ctx.spawnAgent({
          pipelineId,
          phase: 'repair',
          prompt: reviewRepairPrompt,
          skills,
          reasoningEffort,
          consecutiveFailures: reviewRound,
          parentNodeIds: [reviewAgentId],
          edgeKind: 'review_reject',
          edgeLabel: '审核打回 → 修复',
        });
        currentAgentId = reviewRepair.agent.id;
        continue;
      }

      failureTail = gateOutcome.failureTail || `门禁 [${gateLabel}] 未通过`;
      lastFailedGateNodeIds = gateOutcome.failedGateNodeIds;
    } else {
      // 子 Agent 执行失败：若仍有修复轮次则继续 repair，否则失败收口
      const failedAgent = ctx.store.getAgent(currentAgentId);
      failureTail =
        failedAgent?.error ??
        failedAgent?.summary ??
        `子 Agent ${currentAgentId} 终止状态=${status}`;
    }

    if (repairRound >= maxRepairRounds) {
      failAutonomousLoop(
        ctx,
        pipelineId,
        currentAgentId,
        status === 'completed'
          ? `门禁 [${gateLabel}] 仍失败，已达到最大修复轮数 ${maxRepairRounds}。`
          : `子 Agent 执行失败，已达到最大修复轮数 ${maxRepairRounds}。`,
        failureTail,
      );
      return;
    }

    repairRound += 1;
    const repairPrompt = buildRepairPrompt({
      repairRound,
      maxRepairRounds,
      gateName: gateLabel,
      gateCommand: describeGateCommands(gates),
      failureTail,
      originalPrompt: prompt,
    });
    const repairParentId =
      status === 'completed' && lastFailedGateNodeIds.length > 0
        ? lastFailedGateNodeIds[lastFailedGateNodeIds.length - 1]
        : currentAgentId;
    const repair = await ctx.spawnAgent({
      pipelineId,
      phase: 'repair',
      prompt: repairPrompt,
      skills,
      reasoningEffort,
      consecutiveFailures: repairRound,
      parentNodeIds: [repairParentId],
      edgeKind: status === 'completed' ? 'gate_fail' : 'repair',
      edgeLabel:
        status === 'completed' ? '门禁失败 → 修复' : '执行失败 → 修复',
    });
    currentAgentId = repair.agent.id;
  }
}

/**
 * 事件驱动的流水线等待（毫秒级响应，不空等满超时）：
 * 供主 AI 调用，感知子 Agent 完成 / 等待宿主 / 超时，并返回最新简报。
 */
export async function waitForPipelineWithContext(
  ctx: Pick<
    AutonomousLoopContext,
    'store' | 'events' | 'requirePipeline' | 'getPipelineDigest'
  >,
  input: WaitForPipelineInput,
): Promise<WaitForPipelineResult> {
  const pipeline = ctx.requirePipeline(input.pipelineId);
  const waitFor: 'all' | 'any' = input.waitFor === 'any' ? 'any' : 'all';
  const rawTimeout = input.timeoutSeconds;
  const timeoutSeconds = Math.min(
    240,
    Math.max(
      1,
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
        ? Math.trunc(rawTimeout)
        : 90,
    ),
  );
  const explicitIds =
    input.agentIds && input.agentIds.length > 0
      ? new Set(input.agentIds)
      : undefined;

  const scopedAgents = (): AgentRunRecord[] => {
    const all = ctx.store.listAgents(pipeline.id);
    return explicitIds ? all.filter((a) => explicitIds.has(a.id)) : all;
  };
  const isBusy = (a: AgentRunRecord): boolean =>
    a.status === 'running' || a.status === 'queued';
  const targetsOf = (agents: AgentRunRecord[]): AgentRunRecord[] =>
    explicitIds ? agents : agents.filter((a) => a.executionMode === 'local');

  const initialInFlightIds = new Set(
    targetsOf(scopedAgents())
      .filter(isBusy)
      .map((a) => a.id),
  );

  return new Promise((resolve) => {
    let settled = false;
    let interval: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const buildResult = (done: boolean, timedOut: boolean): WaitForPipelineResult => {
      const agents = scopedAgents();
      const completedIds = agents
        .filter((a) => a.status === 'completed')
        .map((a) => a.id);
      const failedIds = agents
        .filter((a) => a.status === 'failed')
        .map((a) => a.id);
      // paused / aborted 同属人工中止态，一并归入 pausedIds
      const pausedIds = agents
        .filter((a) => a.status === 'paused' || a.status === 'aborted')
        .map((a) => a.id);
      const waitingHostIds = agents
        .filter((a) => a.status === 'waiting_host')
        .map((a) => a.id);
      const runningIds = agents.filter(isBusy).map((a) => a.id);
      let digest = '';
      try {
        digest = ctx.getPipelineDigest(pipeline.id);
      } catch {
        digest = '';
      }
      return {
        pipelineId: pipeline.id,
        done,
        timedOut,
        completedIds,
        failedIds,
        pausedIds,
        waitingHostIds,
        runningIds,
        digest,
      };
    };

    const cleanup = () => {
      if (interval) clearInterval(interval);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      ctx.events.off('change', onChange);
    };

    const finish = (done: boolean, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buildResult(done, timedOut));
    };

    const evaluate = () => {
      if (settled) return;
      const agents = scopedAgents();
      const targetAgents = targetsOf(agents);
      const inFlightTargets = targetAgents.filter(isBusy);
      const waitingHostAgents = agents.filter(
        (a) => a.status === 'waiting_host',
      );
      const localInFlight = agents.filter(
        (a) => a.executionMode === 'local' && isBusy(a),
      );

      // 条件 1：有 waiting_host 子 Agent 且所有本地子 Agent 均已不在途 -> 立刻返回提醒主 AI 别干等自己
      if (waitingHostAgents.length > 0 && localInFlight.length === 0) {
        finish(true, false);
        return;
      }

      if (waitFor === 'any') {
        // 原本就没有在途目标 -> 直接返回
        if (initialInFlightIds.size === 0) {
          finish(true, false);
          return;
        }
        const anyTerminal = targetAgents.some(
          (a) => initialInFlightIds.has(a.id) && isTerminalAgentStatus(a.status),
        );
        if (anyTerminal) {
          finish(true, false);
        }
        return;
      }

      // waitFor === 'all'（默认）：全部目标本地子 Agent 均非 running/queued
      if (inFlightTargets.length === 0) {
        finish(true, false);
      }
    };

    function onChange(payload: { pipelineId?: string } | undefined): void {
      if (!payload || !payload.pipelineId || payload.pipelineId === pipeline.id) {
        evaluate();
      }
    }

    ctx.events.on('change', onChange);
    // 安全定时兜底：外部状态变化（无事件触发）也能在 1s 内被感知
    interval = setInterval(evaluate, 1000);
    timeoutTimer = setTimeout(() => finish(false, true), timeoutSeconds * 1000);
    // 立即评估一次：条件已满足时毫秒级返回
    evaluate();
  });
}
