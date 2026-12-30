import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterProbeStatus,
  AgentEvent,
  AgentPhase,
  AgentRunRecord,
  AgentRunStatus,
  AnalyticsReport,
  BossSessionState,
  CostTier,
  CustomCliSpec,
  DagEdgeKind,
  ErrorCategory,
  ExternalSessionSummary,
  FailureDiagnosis,
  GateCheckResult,
  GateKind,
  GitFileChange,
  GlobalOverviewPayload,
  HostKind,
  HostTokenSource,
  InboxMessage,
  LegacyMergeResult,
  LifecycleScanReport,
  MessageDeliveryMode,
  MessageSender,
  OpenAiCompatSpec,
  PermissionMode,
  PipelineCleanupOptions,
  PipelineCleanupResult,
  PipelineCloseResult,
  PipelinePhase,
  PipelineBillingSummary,
  PipelineRecord,
  PipelineEvalReport,
  PipelineResumeResult,
  RatioBreakdown,
  RatioProfile,
  RatioProfileId,
  ReasoningEffort,
  RetentionConfig,
  RetryPolicyConfig,
  RoleSpec,
  RuntimeGuardConfig,
  SessionCandidate,
  SessionMonitorEntry,
  TaskPattern,
  TelemetryConfig,
  TelemetryExportResult,
  TraceEvalPayload,
  UsageMetrics,
  WorkbenchConfig,
  WorkbenchSnapshot,
  WorkflowPreset,
  WorkflowPresetStep,
} from '../shared/types.js';
import { inferGateKind, TELEMETRY_SCHEMA_VERSION } from '../shared/types.js';
import { AdapterRegistry, type WorkerAdapter, type WorkerRunHandle } from '../adapters/registry.js';
import { APP_VERSION } from '../shared/version.js';
import { CustomCliAdapter } from '../adapters/custom-cli.js';
import {
  BUILTIN_CLI_RECIPES,
  LOCAL_CLI_FALLBACK_PRIORITY,
  getBuiltinCliRecipe,
  getCliInstallInfo,
  probeAdapters,
} from '../adapters/probe.js';
import { resolveLegacyMergeDir } from '../shared/paths.js';
import { CodexAdapter } from '../adapters/codex.js';
import { DshAdapter } from '../adapters/dsh.js';
import { HostDelegatedAdapter } from '../adapters/host-delegated.js';
import { OpenAICompatAdapter } from '../adapters/openai-compat.js';
import { ReasonixAdapter } from '../adapters/reasonix.js';
import { getGitFileChanges, ShellGateRunner, type GateRunner } from './gates.js';
import {
  classifyErrorCategory,
  computeAnalyticsReport,
  exportTelemetryBundle,
  mergeLegacyDataDir,
} from './analytics.js';
import {
  createDefaultHostProbeRegistry,
  lookupAntigravityConversationTitle,
  resolveHostConversationTitle,
  type HostProbeRegistry,
} from './host-probe.js';
import {
  DEFAULT_ACTIVE_WORKFLOW_PRESET_ID,
  DEFAULT_RETENTION,
  DEFAULT_ROLES,
  DEFAULT_RUNTIME,
  MAX_CUSTOM_WORKFLOW_PRESETS,
  WORKFLOW_PRESET_VALID_TASK_PATTERNS,
  createDefaultWorkflowPresets,
  findWorkflowPreset,
  normalizeRetention,
  normalizeRetryPolicy,
  normalizeRuntime,
  normalizeTelemetry,
  normalizeWorkflowPresets,
  resolveActiveWorkflowPresetId,
} from './defaults.js';
import { buildPipelineDag, HUMAN_CHAT_DISABLED_REASON } from './dag.js';
import {
  assignAgentDisplayName,
  fallbackDisplayNameForAgent,
  normalizeHarnessLabel,
} from './naming.js';
import {
  diagnoseAgentFailure,
  formatFailureDiagnosis,
  resolveRetryPolicy,
} from './failure-diagnosis.js';
import {
  executeSafeLifecycleCleanup,
  scanPipelineLifecycle,
  type LifecycleCleanupResult,
} from './lifecycle.js';
import {
  buildBugReportDraft,
  type BugReportDraftResult,
} from './diagnostics.js';
import {
  PipelineEvaluator,
  buildCrossSessionMonitor,
} from './evaluator.js';
import { PromptPipeline } from './prompt-pipeline.js';
import { computeRatioBreakdown, resolveRoleForPhase } from './routing.js';
import {
  estimateTokensFromBytes,
  evaluatePrimaryHostSupervision,
  measureConversationTranscriptBytes,
  type SupervisorStatus,
} from './supervisor.js';
import {
  AntigravitySessionSource,
  CodexSessionSource,
  PinhaofanSessionSource,
  ReasonixSessionSource,
  SessionHub,
  synthesizeAgentDigest,
} from './sessions.js';
import { JsonlRunStore, type RunStore } from './store.js';
import { PipelineTracer } from './tracer.js';
import { applyLocalPluginUpgrade } from './updater.js';
import {
  buildBossConversationPrompt,
  buildBossDispatchPrompt,
  buildBossLoopSummary,
  buildBossMemoryMarkdown,
  buildBossReplyMessage,
  buildBossRole,
  createBossAgentRecord,
  createIdleBossState,
  extractBossMemorySummary,
  nextBossMessageId,
  normalizeBossAgentIdentity,
  parseBossDirectives,
  pickBossRoleFromConfig,
  resolveBossReplyActions,
  resolveBossReplyText,
  selectAgentReplyFromEvents,
  type AutonomousLoopResult,
} from './orchestrator/boss-coordinator.js';
import {
  buildPipelineDigest,
  buildPipelineSummaryMarkdown,
  buildTeamRosterSummary,
  computePipelineBilling,
  isAgentEffectivelyRunning,
  type EffectiveRunningOptions,
} from './orchestrator/digest-builder.js';
import {
  applyAntigravityOfficialTitles,
  detectCurrentHostKind,
  filterPipelinesForScope,
  normalizeAgentsRunningStatus,
  normalizeFollowHostOption,
  pipelineMatchesFollowHost,
  refreshAntigravityConversationTitlesInBackground,
  resolvePipelineHostTitle,
  resolveScopedConversationId,
  resolveSnapshotFocus,
} from './orchestrator/host-focus.js';
import {
  drainInboxAndResume as drainInboxAndResumeWithContext,
  executeSpawnAgent,
  launchAdapterTurn as launchAgentTurn,
  persistReviewVerdictIfApplicable,
  reportAgentToHost as reportAgentToHostWithContext,
  type AgentExecutorContext,
  type SpawnAgentOptions,
} from './orchestrator/agent-executor.js';
import {
  isTerminalAgentStatus,
  runAutonomousLoop as runAutonomousLoopWithContext,
  waitForPipelineWithContext,
  type AutonomousLoopContext,
  type RunAutonomousLoopInput,
  type WaitForPipelineInput,
} from './orchestrator/autonomous-loop.js';
import {
  runGateWithContext,
  type GateRunnerContext,
  type RunGateInput,
} from './orchestrator/gate-runner.js';
import {
  buildEvalReportWithContext,
  getGlobalOverview as getGlobalOverviewWithContext,
  getSupervisionWithContext,
  groupAgentsByPipeline as groupAgentsByPipelineFromStore,
  listSessionCandidates as listSessionCandidatesForStore,
  monitorSessionsWithContext,
  recordMcpInteractionCostWithContext,
  recordPrimaryHostUsageWithContext,
  scanLifecycleWithContext,
  syncPrimaryHostUsageWithContext,
  type OverviewContext,
} from './orchestrator/global-overview.js';
import {
  STEP_LIMIT_RESUME_PROMPT,
  buildFreshSessionRetryNotice,
  buildHostFailureReportText,
  buildHostReportEvent,
  buildPendingHostReport,
  buildRepairPrompt,
  buildRetryReportReason,
  buildReviewPrompt,
  buildReviewRepairPrompt,
  describeGateCommands,
  describeGatesForLog,
  diagnoseAgentRecord,
  diagnosisToErrorCategory,
  extractReviewReason,
  findLatestAutoRetryChild,
  normalizeAutonomousGates,
  normalizeMaxRepairRounds,
  normalizeMaxReviewRounds,
  parseReviewVerdict,
  resolveChainOrigin,
  resolveExplicitReviewVerdict,
  resolveHostReportReason,
  resolveRetryDecision,
  shouldUseFreshSession,
  summarizeAutonomousGateResults,
} from './orchestrator/retry-policy.js';

export type { HostKind, PipelineCleanupOptions };
export type {
  AutonomousLoopResult,
  BossDispatchSpec,
  ParsedBossDirectives,
} from './orchestrator/boss-coordinator.js';
export type { ReviewVerdict } from './orchestrator/retry-policy.js';
export type { EffectiveRunningOptions } from './orchestrator/digest-builder.js';
export {
  DEFAULT_AUTONOMOUS_MAX_REPAIR_ROUNDS,
  DEFAULT_AUTONOMOUS_MAX_REVIEW_ROUNDS,
  MAX_AUTONOMOUS_REPAIR_ROUNDS_LIMIT,
  MAX_AUTONOMOUS_REVIEW_ROUNDS_LIMIT,
  REVIEW_REASON_MAX_CHARS,
  extractReviewReason,
  normalizeMaxRepairRounds,
  normalizeMaxReviewRounds,
  parseReviewVerdict,
  resolveExplicitReviewVerdict,
} from './orchestrator/retry-policy.js';
export {
  STALE_RUNNING_AGENT_MS,
  buildTeamRosterSummary,
  computePipelineBilling,
  formatActiveWorkflowPresetHint,
  formatTeamRosterDigestSection,
  isAgentEffectivelyRunning,
} from './orchestrator/digest-builder.js';
export {
  defaultInternalBossDisplayName,
  parseBossDirectives,
} from './orchestrator/boss-coordinator.js';
export { detectCurrentHostKind } from './orchestrator/host-focus.js';

export interface OrchestratorOptions {
  store?: RunStore;
  adapters?: AdapterRegistry;
  promptPipeline?: PromptPipeline;
  gateRunner?: GateRunner;
  version?: string;
  /** 默认宿主类型（如 'antigravity' / 'codex'），供 createPipeline 缺省 hostKind 时使用 */
  defaultHostKind?: string;
  /** 可选覆盖 Antigravity brain 根目录（单测注入临时目录用），缺省走系统默认路径 */
  brainRoot?: string;
  /** 可选覆盖 Codex sessions 根目录（单测注入临时目录用），缺省走 CODEX_HOME/~/.codex */
  codexSessionsRoot?: string;
  /** 可选覆盖跨宿主主会话探针注册表（开闭原则：默认注册 Antigravity + Codex） */
  hostProbes?: HostProbeRegistry;
  /**
   * 为 true 时跳过构造期的孤儿运行态回收：
   * 多宿主共享同一 dataDir 时，次级 MCP 实例绝不能把主实例正在运行的子 Agent 或内部主 Agent 状态误回收。
   */
  skipOrphanReconcile?: boolean;
  /** v1.0.0：节点级自动重试的短退避延迟（毫秒），默认 1500，单测可注入短延迟 */
  autoRetryBackoffMs?: number;
}

/**
 * 0-Token 核心编排器（完全宿主无关：不依赖 Antigravity 或任何特定 IDE）
 * 负责：流水线管理、角色路由与拼好饭计量、子 Agent 生命周期、统一异步信箱与事件广播。
 */
export class OrchestratorService {
  readonly store: RunStore;
  readonly adapters: AdapterRegistry;
  readonly promptPipeline: PromptPipeline;
  readonly gateRunner: GateRunner;
  readonly sessionHub: SessionHub;
  readonly tracer: PipelineTracer;
  readonly evaluator: PipelineEvaluator;
  readonly hostProbes: HostProbeRegistry;
  readonly events = new EventEmitter();
  readonly version: string;

  private readonly activeHandles = new Map<string, WorkerRunHandle>();
  private readonly interruptPending = new Set<string>();
  /** 自治闭环返回对象 -> 后台完整收尾 Promise（供内部主 Agent 等待闭环结束后回流审核） */
  private readonly autonomousLoopCompletions = new WeakMap<
    AutonomousLoopResult,
    Promise<void>
  >();
  private readonly brainRoot?: string;
  /** v1.1.0：Codex sessions 根目录覆盖（标题/模型动态读取用，缺省走 CODEX_HOME/~/.codex） */
  private readonly codexSessionsRoot?: string;
  private readonly defaultHostKind: string;
  /** v1.0.0：自动重试短退避延迟（毫秒） */
  private readonly autoRetryBackoffMs: number;
  /** worktree cwd -> 最近一次 git status 改动清单（5 秒 TTL 节流，避免轮询反复 spawn git） */
  private readonly gitChangesCache = new Map<
    string,
    { at: number; files: GitFileChange[] }
  >();
  private telemetryCache: TelemetryConfig;
  private httpUrl?: string;
  /** 最近一次适配器探测结果的内存缓存（配合 24h 低频探测） */
  private adapterProbeCache?: { at: number; statuses: AdapterProbeStatus[] };
  /** 最近一次探测中新发现的本机候选 Agent 数（供面板提示） */
  private newlyDiscoveredAgentsCache = 0;

  constructor(opts: OrchestratorOptions = {}) {
    this.store = opts.store ?? new JsonlRunStore();
    this.brainRoot = opts.brainRoot;
    this.codexSessionsRoot = opts.codexSessionsRoot;
    this.defaultHostKind = opts.defaultHostKind?.trim() || 'antigravity';
    this.autoRetryBackoffMs =
      typeof opts.autoRetryBackoffMs === 'number' &&
      Number.isFinite(opts.autoRetryBackoffMs) &&
      opts.autoRetryBackoffMs >= 0
        ? opts.autoRetryBackoffMs
        : 1500;
    this.hostProbes =
      opts.hostProbes ??
      createDefaultHostProbeRegistry({
        ...(opts.brainRoot ? { brainRoot: opts.brainRoot } : {}),
        ...(opts.codexSessionsRoot
          ? { codexSessionsRoot: opts.codexSessionsRoot }
          : {}),
      });
    const initialConfig = this.store.loadConfig();
    this.telemetryCache = normalizeTelemetry(initialConfig.telemetry);
    this.tracer = new PipelineTracer(this.store, () => this.telemetryCache.traceEnabled);
    this.evaluator = new PipelineEvaluator();
    this.adapters = opts.adapters ?? createDefaultAdapterRegistry();
    this.registerConfiguredCustomClis(initialConfig.customClis);
    this.promptPipeline = opts.promptPipeline ?? new PromptPipeline();
    this.gateRunner = opts.gateRunner ?? new ShellGateRunner();
    this.sessionHub = new SessionHub();
    this.sessionHub.register(new PinhaofanSessionSource(this.store));
    this.sessionHub.register(new CodexSessionSource());
    this.sessionHub.register(new ReasonixSessionSource());
    this.sessionHub.register(new AntigravitySessionSource());
    this.version = opts.version ?? APP_VERSION;
    if (!opts.skipOrphanReconcile) {
      this.reconcileOrphanRuns();
    }
  }

  /** 服务重启后回收残留的无句柄 local 运行态与 Boss 卡死态，避免永久锁死 */
  private reconcileOrphanRuns(): void {
    const orphans = this.store
      .listAgents()
      .filter((a) => a.status === 'running' && a.executionMode === 'local');
    for (const agent of orphans) {
      agent.status = 'paused';
      agent.updatedAt = new Date().toISOString();
      this.store.saveAgent(agent);
      if (!this.store.getPipeline(agent.pipelineId)) continue;
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: '服务重启自动回收',
        text: agent.sessionId
          ? '检测到上次退出残留运行态，已自动置为 paused，可保留 sessionId 续跑。'
          : '检测到上次退出残留运行态，已自动置为 paused。',
      });
    }

    for (const pipeline of this.store.listPipelines()) {
      const boss = this.store.loadBossState(pipeline.id);
      if (!boss) continue;
      if (boss.status === 'thinking' || boss.status === 'running_loop') {
        const now = new Date().toISOString();
        const prevStatus = boss.status;
        boss.status = 'idle';
        boss.updatedAt = now;
        boss.messages.push({
          id: `bmsg-recover-${Date.now().toString(36)}`,
          from: 'system',
          text:
            prevStatus === 'thinking'
              ? '检测到服务重启导致上轮内部主 Agent 思考中断，已自动复位为待命，可继续对话。'
              : '检测到服务重启导致后台自治闭环中断，已自动复位为待命，可重新派单或续跑子 Agent。',
          ts: now,
        });
        this.store.saveBossState(pipeline.id, boss);
      }
    }
  }

  setHttpUrl(url: string): void {
    this.httpUrl = url;
  }

  /** 当前宿主 Harness 识别（ANTIGRAVITY_* 优先，其次 CODEX_*；无法识别返回 undefined） */
  detectCurrentHostKind(): HostKind | undefined {
    return detectCurrentHostKind(process.env);
  }

  /** 按 pipelineId 聚合全部落盘子 Agent（一次 listAgents，供自动聚焦与运行态统计共用） */
  private groupAgentsByPipeline(): Map<string, AgentRunRecord[]> {
    return groupAgentsByPipelineFromStore(this.store);
  }

  /** v2.4.0：为 global-overview / gate-runner / autonomous-loop / agent-executor 构建依赖注入上下文 */
  private overviewContext(): OverviewContext {
    return {
      store: this.store,
      evaluator: this.evaluator,
      hostProbes: this.hostProbes,
      version: this.version,
      ...(this.httpUrl ? { httpUrl: this.httpUrl } : {}),
      ...(this.brainRoot ? { brainRoot: this.brainRoot } : {}),
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
      telemetryCache: this.telemetryCache,
      getConfig: () => this.getConfig(),
      requirePipeline: (id) => this.requirePipeline(id),
      probeAdapters: () => this.probeAdapters(),
      getAdapterProbeCache: () => this.adapterProbeCache,
      setAdapterProbeCache: (cache) => {
        this.adapterProbeCache = cache;
      },
      setNewlyDiscoveredAgentsCache: (count) => {
        this.newlyDiscoveredAgentsCache = count;
      },
      getNewlyDiscoveredAgentsCache: () => this.newlyDiscoveredAgentsCache,
      activeAgentIds: () => new Set(this.activeHandles.keys()),
      broadcastChange: (pipelineId) => this.broadcastChange(pipelineId),
    };
  }

  private gateRunnerContext(): GateRunnerContext {
    return {
      store: this.store,
      gateRunner: this.gateRunner,
      tracer: this.tracer,
      requirePipeline: (id) => this.requirePipeline(id),
      traceIdFor: (pipelineId) => this.traceIdFor(pipelineId),
      emitEvent: (pipelineId, agentId, partial) =>
        this.emitEvent(pipelineId, agentId, partial),
    };
  }

  private autonomousLoopContext(): AutonomousLoopContext {
    return {
      store: this.store,
      adapters: this.adapters,
      events: this.events,
      getConfig: () => this.getConfig(),
      requirePipeline: (id) => this.requirePipeline(id),
      assertPipelineAccess: (pipeline, conversationId) =>
        this.assertPipelineAccess(pipeline, conversationId),
      createPipeline: (input) => this.createPipeline(input),
      updatePipelineProfile: (pipelineId, profileId) =>
        this.updatePipelineProfile(pipelineId, profileId),
      spawnAgent: (input) => this.spawnAgent(input),
      gateContext: this.gateRunnerContext(),
      persistPipelineSummary: (pipelineId, reason) =>
        this.persistPipelineSummary(pipelineId, reason),
      emitEvent: (pipelineId, agentId, partial) =>
        this.emitEvent(pipelineId, agentId, partial),
      waitForAgentTerminal: (agentId) => this.waitForAgentTerminal(agentId),
      trackLoopCompletion: (loopResult, completion) => {
        this.autonomousLoopCompletions.set(loopResult, completion);
      },
      getPipelineDigest: (pipelineId) => this.getPipelineDigest(pipelineId),
    };
  }

  private agentExecutorContext(): AgentExecutorContext {
    return {
      store: this.store,
      adapters: this.adapters,
      promptPipeline: this.promptPipeline,
      tracer: this.tracer,
      activeHandles: this.activeHandles,
      interruptPending: this.interruptPending,
      autoRetryBackoffMs: this.autoRetryBackoffMs,
      getConfig: () => this.getConfig(),
      probeAdapters: () => this.probeAdapters(),
      requirePipeline: (id) => this.requirePipeline(id),
      requireAgent: (id) => this.requireAgent(id),
      createPipeline: (input) => this.createPipeline(input),
      assertPipelineAccess: (pipeline, conversationId) =>
        this.assertPipelineAccess(pipeline, conversationId),
      measureHostConversationBytes: (hostKind, conversationId, opts) =>
        this.measureHostConversationBytes(hostKind, conversationId, opts),
      traceIdFor: (pipelineId) => this.traceIdFor(pipelineId),
      traceHostConversationId: (pipelineId) =>
        this.traceHostConversationId(pipelineId),
      emitEvent: (pipelineId, agentId, partial) =>
        this.emitEvent(pipelineId, agentId, partial),
      broadcastChange: (pipelineId) => this.broadcastChange(pipelineId),
      spawnAgent: (input) => this.spawnAgent(input),
      launchAdapterTurn: (agent, role, prompt, resumeSessionId) =>
        this.launchAdapterTurn(agent, role, prompt, resumeSessionId),
      drainInboxAndResume: (agentId, fallbackPrompt) =>
        this.drainInboxAndResume(agentId, fallbackPrompt),
    };
  }

  getConfig(): WorkbenchConfig {
    return this.store.loadConfig();
  }

  saveConfig(config: WorkbenchConfig): WorkbenchConfig {
    const telemetry = normalizeTelemetry(config.telemetry ?? this.telemetryCache);
    const retention = normalizeRetention(config.retention ?? DEFAULT_RETENTION);
    const runtime = normalizeRuntime(config.runtime ?? DEFAULT_RUNTIME);
    const next: WorkbenchConfig = {
      ...config,
      telemetry,
      retention,
      runtime,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.store.saveConfig(next);
    this.telemetryCache = telemetry;
    this.broadcastChange();
    return next;
  }

  /** 将配置文件里持久化的声明式自定义 CLI 自动热加载到适配器表 */
  private registerConfiguredCustomClis(specs?: CustomCliSpec[]): void {
    if (!Array.isArray(specs)) return;
    for (const spec of specs) {
      if (!spec || typeof spec.id !== 'string' || !spec.id.trim()) continue;
      if (typeof spec.command !== 'string' || !spec.command.trim()) continue;
      if (!Array.isArray(spec.argsTemplate) || spec.argsTemplate.length === 0) continue;
      this.adapters.register(new CustomCliAdapter(spec));
    }
  }

  /** 探测已注册适配器与常见未注册本机 CLI 的可用性矩阵 */
  probeAdapters(): AdapterProbeStatus[] {
    return probeAdapters(this.adapters);
  }

  /**
   * v1.4.0：归一化并补齐自定义 CLI 规格：
   * - argsTemplate 缺省/为空数组时，按 id 自动查找内置零配置配方，填充 displayName / argsTemplate / resumeArgsTemplate / parser；
   * - command 缺省/为空时，自动从本机 CLI 探测结果取真实可执行路径，未探测到才报错提示未安装。
   */
  private resolveCustomCliSpec(
    spec: Partial<CustomCliSpec> & { id: string },
  ): CustomCliSpec {
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    if (!id) throw new Error('自定义 CLI 适配器 id 不能为空');
    const recipe = getBuiltinCliRecipe(id);

    let argsTemplate = Array.isArray(spec.argsTemplate)
      ? spec.argsTemplate.filter((item): item is string => typeof item === 'string')
      : [];
    if (argsTemplate.length === 0 && recipe) {
      argsTemplate = [...recipe.argsTemplate];
    }
    if (argsTemplate.length === 0) {
      throw new Error(
        `自定义 CLI 适配器 argsTemplate 不能为空（内置零配置 id：${BUILTIN_CLI_RECIPES.map((item) => item.id).join(' / ')}）`,
      );
    }

    const parserCandidate = spec.parser ?? recipe?.parser;
    const validParsers: readonly string[] = [
      'reasonix-stream',
      'codex-json',
      'dsh-line',
      'plain-text',
    ];
    if (
      typeof parserCandidate !== 'string' ||
      !validParsers.includes(parserCandidate)
    ) {
      throw new Error(`自定义 CLI 适配器 parser 不支持: ${String(parserCandidate)}`);
    }

    let command = typeof spec.command === 'string' ? spec.command.trim() : '';
    if (!command) {
      const detected = this.probeAdapters().find(
        (item) => item.id === id && item.available && Boolean(item.resolvedPath),
      );
      command = detected?.resolvedPath?.trim() ?? '';
    }
    if (!command) {
      throw new Error(
        `自定义 CLI 适配器 command 不能为空，且未在本机探测到 ${recipe?.displayName ?? id} 可执行文件（可能未安装，请先安装或显式传入 command）`,
      );
    }

    let resumeArgsTemplate = Array.isArray(spec.resumeArgsTemplate)
      ? spec.resumeArgsTemplate.filter((item): item is string => typeof item === 'string')
      : [];
    if (resumeArgsTemplate.length === 0 && recipe?.resumeArgsTemplate?.length) {
      resumeArgsTemplate = [...recipe.resumeArgsTemplate];
    }

    return {
      id,
      displayName:
        (typeof spec.displayName === 'string' && spec.displayName.trim()) ||
        recipe?.displayName ||
        id,
      command,
      argsTemplate,
      ...(resumeArgsTemplate.length > 0 ? { resumeArgsTemplate } : {}),
      parser: parserCandidate as CustomCliSpec['parser'],
      ...(spec.env ? { env: { ...spec.env } } : {}),
      ...(typeof spec.staggerMs === 'number' && Number.isFinite(spec.staggerMs)
        ? { staggerMs: Math.max(0, Math.trunc(spec.staggerMs)) }
        : {}),
    };
  }

  /**
   * 零代码注册自定义 CLI 适配器：
   * 校验 id / command / argsTemplate 非空（缺省字段自动套用内置配方并探测本机路径），
   * 持久化写入 config.customClis，并立刻热注册到内存适配器表；返回最新配置与该适配器的实时探测状态。
   */
  registerCustomCli(spec: Partial<CustomCliSpec> & { id: string }): {
    config: WorkbenchConfig;
    adapter: AdapterProbeStatus;
  } {
    const normalized = this.resolveCustomCliSpec(spec);
    const id = normalized.id;

    const cfg = this.getConfig();
    const customClis = [...(cfg.customClis ?? [])];
    const idx = customClis.findIndex((item) => item.id === id);
    if (idx >= 0) customClis[idx] = normalized;
    else customClis.push(normalized);
    const config = this.saveConfig({ ...cfg, customClis });

    const customAdapter = new CustomCliAdapter(normalized);
    this.adapters.register(customAdapter);
    const probeStatus =
      this.probeAdapters().find((item) => item.id === id) ?? {
        id: customAdapter.id,
        displayName: customAdapter.displayName,
        executionMode: customAdapter.executionMode,
        available: false,
        reason: '热注册后未获取到探测状态',
        registered: true,
        capabilities: { ...customAdapter.capabilities },
      };
    return { config, adapter: probeStatus };
  }

  /**
   * v1.4.0：零参数一键接入内置配方 CLI（只需传 id）：
   * 自动探测本机真实可执行路径 + 匹配内置配方 + 热注册 + 持久化到 config.customClis，
   * 返回注册后的适配器信息与刷新后的总控概览。
   */
  async quickRegisterDetectedCli(id: string): Promise<{
    adapter: AdapterProbeStatus;
    overview: GlobalOverviewPayload;
  }> {
    const normalizedId = typeof id === 'string' ? id.trim() : '';
    if (!normalizedId) throw new Error('快速接入 CLI 适配器 id 不能为空');
    const recipe = getBuiltinCliRecipe(normalizedId);
    if (!recipe) {
      throw new Error(
        `未找到内置零配置 CLI 配方：${normalizedId}（支持 ${BUILTIN_CLI_RECIPES.map((item) => item.id).join(' / ')}）`,
      );
    }
    const detected = this.probeAdapters().find(
      (item) => item.id === recipe.id && item.available && Boolean(item.resolvedPath),
    );
    if (!detected?.resolvedPath) {
      throw new Error(
        `未在本机探测到 ${recipe.displayName} 可执行文件（可能未安装，请先安装后重试）`,
      );
    }
    const overview = await this.registerAgentFromUi({
      kind: 'cli',
      cli: {
        ...recipe,
        command: detected.resolvedPath,
      },
    });
    const adapter = overview.adapters.find((item) => item.id === recipe.id);
    if (!adapter) {
      throw new Error(`快速接入 ${recipe.displayName} 后未获取到适配器探测状态`);
    }
    return { adapter, overview };
  }

  /* ------------------ 全局总控（设置中心 / 本机 Agent 管理 / 生命周期 GC） ------------------ */

  /** 内置核心适配器 ID：不允许被误删或覆盖 */
  private static readonly BUILTIN_ADAPTER_IDS: readonly string[] = [
    'reasonix',
    'codex',
    'dsh',
    'host-delegated',
    'openai-compat',
  ];

  /** 必填内置角色安全底线：任何设置保存都不得把它们删空 */
  private static readonly REQUIRED_CORE_ROLE_IDS: readonly string[] = [
    'manager-host',
    'executor-deepseek',
    'reviewer-deepseek',
  ];

  private static readonly ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
  private static readonly AGENT_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;
  private static readonly VALID_PHASES: PipelinePhase[] = [
    'plan',
    'implement',
    'repair',
    'test',
    'review',
  ];
  /** v1.3.0：流程预设合法任务拓扑语义（与 TaskPattern 同口径） */
  private static readonly VALID_TASK_PATTERNS: readonly string[] =
    WORKFLOW_PRESET_VALID_TASK_PATTERNS;
  private static readonly VALID_PERMISSION_MODES: readonly string[] = [
    'read-only',
    'accept-edits',
    'workspace-write',
    'auto',
  ];
  private static readonly VALID_COST_TIERS: readonly string[] = [
    'cheap',
    'standard',
    'strong',
  ];
  private static readonly VALID_ARCHETYPES: readonly string[] = [
    'manager',
    'executor',
    'reviewer',
    'custom',
  ];

  /** 24h 低频自动探测：到期或显式强制时才真正扫描本机 CLI，其余命中内存缓存（v2.4.0 委托 global-overview） */
  async getGlobalOverview(
    options: { forceProbe?: boolean } = {},
  ): Promise<GlobalOverviewPayload> {
    return getGlobalOverviewWithContext(this.overviewContext(), options);
  }

  private validateRoleSpec(role: unknown): RoleSpec {
    if (!role || typeof role !== 'object') {
      throw new Error('角色配置必须是对象');
    }
    const r = role as Partial<RoleSpec>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id) throw new Error('角色 id 不能为空');
    const label = typeof r.label === 'string' ? r.label.trim() : '';
    if (!label) throw new Error(`角色 ${id} 缺少 label`);
    if (
      typeof r.archetype !== 'string' ||
      !OrchestratorService.VALID_ARCHETYPES.includes(r.archetype)
    ) {
      throw new Error(`角色 ${id} 的 archetype 非法`);
    }
    if (
      typeof r.permissionMode !== 'string' ||
      !OrchestratorService.VALID_PERMISSION_MODES.includes(r.permissionMode)
    ) {
      throw new Error(`角色 ${id} 的 permissionMode 非法`);
    }
    const mc = r.modelConfig;
    if (!mc || typeof mc !== 'object') {
      throw new Error(`角色 ${id} 缺少 modelConfig`);
    }
    if (typeof mc.adapter !== 'string' || !mc.adapter.trim()) {
      throw new Error(`角色 ${id} 的 modelConfig.adapter 不能为空`);
    }
    if (typeof mc.model !== 'string' || !mc.model.trim()) {
      throw new Error(`角色 ${id} 的 modelConfig.model 不能为空`);
    }
    if (
      typeof mc.costTier !== 'string' ||
      !OrchestratorService.VALID_COST_TIERS.includes(mc.costTier)
    ) {
      throw new Error(`角色 ${id} 的 modelConfig.costTier 非法`);
    }
    if (r.allowHumanChat !== undefined && typeof r.allowHumanChat !== 'boolean') {
      throw new Error(`角色 ${id} 的 allowHumanChat 必须是布尔值`);
    }
    return {
      ...(r as RoleSpec),
      id,
      label,
      ...(typeof r.allowHumanChat === 'boolean'
        ? { allowHumanChat: r.allowHumanChat }
        : {}),
    };
  }

  private validateRatioProfile(profile: unknown, roleIds: Set<string>): RatioProfile {
    if (!profile || typeof profile !== 'object') {
      throw new Error('档位配置必须是对象');
    }
    const p = profile as Partial<RatioProfile>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!id) throw new Error('档位 id 不能为空');
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) throw new Error(`档位 ${id} 缺少 name`);
    const ratio = p.targetStrongRatio;
    if (
      typeof ratio !== 'number' ||
      !Number.isFinite(ratio) ||
      ratio < 0.01 ||
      ratio > 0.8
    ) {
      throw new Error(`档位 ${id} 的 targetStrongRatio 必须在 0.01~0.80 之间`);
    }
    const phaseRolesRaw = p.phaseRoles;
    if (!phaseRolesRaw || typeof phaseRolesRaw !== 'object') {
      throw new Error(`档位 ${id} 缺少 phaseRoles`);
    }
    const phaseRoles = {} as RatioProfile['phaseRoles'];
    for (const phase of OrchestratorService.VALID_PHASES) {
      const roleId = (phaseRolesRaw as Record<string, unknown>)[phase];
      if (typeof roleId !== 'string' || !roleId.trim()) {
        throw new Error(`档位 ${id} 缺少阶段 ${phase} 的角色映射`);
      }
      if (!roleIds.has(roleId)) {
        throw new Error(`档位 ${id} 的阶段 ${phase} 引用了不存在的角色: ${roleId}`);
      }
      phaseRoles[phase] = roleId;
    }
    const esc = p.escalation;
    if (
      !esc ||
      typeof esc !== 'object' ||
      typeof esc.maxFailuresBeforeEscalate !== 'number' ||
      !Number.isFinite(esc.maxFailuresBeforeEscalate) ||
      esc.maxFailuresBeforeEscalate < 1 ||
      typeof esc.escalateTo !== 'string' ||
      !esc.escalateTo.trim()
    ) {
      throw new Error(`档位 ${id} 的 escalation 配置非法`);
    }
    if (
      esc.escalateTo !== 'primary-host' &&
      !roleIds.has(esc.escalateTo)
    ) {
      throw new Error(`档位 ${id} 的升级目标角色不存在: ${esc.escalateTo}`);
    }
    if (
      p.strongTokenSoftCap !== undefined &&
      (typeof p.strongTokenSoftCap !== 'number' ||
        !Number.isFinite(p.strongTokenSoftCap) ||
        p.strongTokenSoftCap <= 0)
    ) {
      throw new Error(`档位 ${id} 的 strongTokenSoftCap 非法`);
    }
    return {
      id,
      name,
      description: typeof p.description === 'string' ? p.description : '',
      targetStrongRatio: ratio,
      phaseRoles,
      ...(p.strongTokenSoftCap !== undefined
        ? { strongTokenSoftCap: p.strongTokenSoftCap }
        : {}),
      escalation: {
        maxFailuresBeforeEscalate: Math.trunc(esc.maxFailuresBeforeEscalate),
        escalateTo: esc.escalateTo.trim(),
      },
    };
  }

  private validateRuntimePatch(
    base: RuntimeGuardConfig,
    patch: Partial<RuntimeGuardConfig> | undefined,
    profileIds: Set<string>,
  ): RuntimeGuardConfig {
    if (patch !== undefined && (patch === null || typeof patch !== 'object')) {
      throw new Error('runtime 配置必须是对象');
    }
    const p = patch ?? {};
    if (p.defaultProfileId !== undefined) {
      if (typeof p.defaultProfileId !== 'string' || !p.defaultProfileId.trim()) {
        throw new Error('runtime.defaultProfileId 必须是非空字符串');
      }
      if (!profileIds.has(p.defaultProfileId.trim())) {
        throw new Error(`runtime.defaultProfileId 引用了不存在的档位: ${p.defaultProfileId}`);
      }
    }
    const intRange = (
      value: unknown,
      name: string,
      min: number,
      max: number,
    ): void => {
      if (value === undefined) return;
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        Math.trunc(value) !== value ||
        value < min ||
        value > max
      ) {
        throw new Error(`runtime.${name} 必须是 ${min}~${max} 的整数`);
      }
    };
    intRange(p.maxConcurrentAgents, 'maxConcurrentAgents', 1, 50);
    intRange(p.defaultMaxSteps, 'defaultMaxSteps', 1, 1000);
    intRange(p.pollRunningMs, 'pollRunningMs', 200, 60000);
    intRange(p.pollIdleMs, 'pollIdleMs', 200, 60000);
    if (p.globalSystemAddon !== undefined) {
      if (typeof p.globalSystemAddon !== 'string') {
        throw new Error('runtime.globalSystemAddon 必须是字符串');
      }
      if (p.globalSystemAddon.length > 4000) {
        throw new Error('runtime.globalSystemAddon 长度不能超过 4000 字符');
      }
    }
    if (
      p.autoNotifyOnFinish !== undefined &&
      typeof p.autoNotifyOnFinish !== 'boolean'
    ) {
      throw new Error('runtime.autoNotifyOnFinish 必须是布尔值');
    }
    if (
      p.autoRemindSupervisor !== undefined &&
      typeof p.autoRemindSupervisor !== 'boolean'
    ) {
      throw new Error('runtime.autoRemindSupervisor 必须是布尔值');
    }
    return normalizeRuntime({ ...base, ...p });
  }

  private validateRetentionPatch(
    base: RetentionConfig,
    patch: Partial<RetentionConfig> | undefined,
  ): RetentionConfig {
    if (patch !== undefined && (patch === null || typeof patch !== 'object')) {
      throw new Error('retention 配置必须是对象');
    }
    const p = patch ?? {};
    if (p.retentionDays !== undefined) {
      if (
        typeof p.retentionDays !== 'number' ||
        !Number.isFinite(p.retentionDays) ||
        Math.trunc(p.retentionDays) !== p.retentionDays ||
        p.retentionDays < 0 ||
        p.retentionDays > 3650
      ) {
        throw new Error('retention.retentionDays 必须是 0~3650 的整数');
      }
    }
    if (
      p.expiredAction !== undefined &&
      p.expiredAction !== 'slim_logs' &&
      p.expiredAction !== 'delete_all'
    ) {
      throw new Error("retention.expiredAction 只能是 'slim_logs' 或 'delete_all'");
    }
    if (
      p.syncDeleteWithHost !== undefined &&
      typeof p.syncDeleteWithHost !== 'boolean'
    ) {
      throw new Error('retention.syncDeleteWithHost 必须是布尔值');
    }
    if (p.autoProbeHours !== undefined) {
      if (
        typeof p.autoProbeHours !== 'number' ||
        !Number.isFinite(p.autoProbeHours) ||
        p.autoProbeHours < 0 ||
        p.autoProbeHours > 720
      ) {
        throw new Error('retention.autoProbeHours 必须是 0~720 的数字');
      }
    }
    if (p.lastProbeAt !== undefined) {
      if (
        typeof p.lastProbeAt !== 'string' ||
        !Number.isFinite(Date.parse(p.lastProbeAt))
      ) {
        throw new Error('retention.lastProbeAt 必须是合法 ISO 时间字符串');
      }
    }
    return normalizeRetention({ ...base, ...p });
  }

  /** v1.3.0：严格校验单个流程预设（id / name / steps 至少 1 个，phase / taskPattern 必须合法） */
  private validateWorkflowPreset(raw: unknown): WorkflowPreset {
    if (!raw || typeof raw !== 'object') {
      throw new Error('流程预设必须是对象');
    }
    const p = raw as Partial<WorkflowPreset>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!id) throw new Error('流程预设 id 不能为空');
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) throw new Error(`流程预设 ${id} 缺少 name`);
    if (p.builtin !== undefined && typeof p.builtin !== 'boolean') {
      throw new Error(`流程预设 ${id} 的 builtin 必须是布尔值`);
    }
    const steps = this.validateWorkflowPresetSteps(p.steps, id);
    return {
      id,
      name,
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
      ...(typeof p.builtin === 'boolean' ? { builtin: p.builtin } : {}),
      steps,
      updatedAt: new Date().toISOString(),
    };
  }

  /** v1.3.0：严格校验流程预设步骤列表（至少 1 个 step，phase / taskPattern 必须合法） */
  private validateWorkflowPresetSteps(
    rawSteps: unknown,
    presetId: string,
  ): WorkflowPresetStep[] {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      throw new Error(`流程预设 ${presetId} 的 steps 至少需要 1 个步骤`);
    }
    const seenStepIds = new Set<string>();
    const steps: WorkflowPresetStep[] = [];
    for (const rawStep of rawSteps) {
      if (!rawStep || typeof rawStep !== 'object') {
        throw new Error(`流程预设 ${presetId} 的步骤必须是对象`);
      }
      const s = rawStep as Partial<WorkflowPresetStep>;
      const id = typeof s.id === 'string' ? s.id.trim() : '';
      if (!id) throw new Error(`流程预设 ${presetId} 存在缺少 id 的步骤`);
      if (seenStepIds.has(id)) {
        throw new Error(`流程预设 ${presetId} 的步骤 id 重复: ${id}`);
      }
      seenStepIds.add(id);
      const phase = typeof s.phase === 'string' ? s.phase.trim() : '';
      if (!(OrchestratorService.VALID_PHASES as readonly string[]).includes(phase)) {
        throw new Error(
          `流程预设 ${presetId} 的步骤 ${id} 缺少合法 phase（可选 plan/implement/repair/test/review）`,
        );
      }
      if (s.taskPattern !== undefined) {
        if (
          typeof s.taskPattern !== 'string' ||
          !OrchestratorService.VALID_TASK_PATTERNS.includes(s.taskPattern)
        ) {
          throw new Error(
            `流程预设 ${presetId} 的步骤 ${id} 的 taskPattern 非法（可选 assign/race/handoff/review/rework）`,
          );
        }
      }
      if (s.enabled !== undefined && typeof s.enabled !== 'boolean') {
        throw new Error(`流程预设 ${presetId} 的步骤 ${id} 的 enabled 必须是布尔值`);
      }
      if (s.roleId !== undefined && typeof s.roleId !== 'string') {
        throw new Error(`流程预设 ${presetId} 的步骤 ${id} 的 roleId 必须是字符串`);
      }
      steps.push({
        id,
        phase: phase as AgentPhase,
        label: (typeof s.label === 'string' && s.label.trim()) || id,
        ...(s.taskPattern ? { taskPattern: s.taskPattern as TaskPattern } : {}),
        ...(typeof s.roleId === 'string' && s.roleId.trim()
          ? { roleId: s.roleId.trim() }
          : {}),
        ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
      });
    }
    return steps;
  }

  /** 保存全局设置（设置中心）：严格校验后原子落盘并被下一次派发立刻生效 */
  async saveGlobalSettings(patch: {
    telemetry?: Partial<TelemetryConfig>;
    retention?: Partial<RetentionConfig>;
    runtime?: Partial<RuntimeGuardConfig>;
    retryPolicy?: Partial<RetryPolicyConfig>;
    profiles?: RatioProfile[];
    roles?: RoleSpec[];
    /** v1.3.0：流程预设列表（内置模板 + 个人自定义配置，自定义最多 5 套） */
    workflowPresets?: WorkflowPreset[];
    /** v1.3.0：切换当前生效的流程预设 ID（不存在时自动回退第一套） */
    activeWorkflowPresetId?: string;
    /** v1.3.0：一键重置流程预设为内置默认模板 */
    resetWorkflowPresets?: boolean;
  }): Promise<GlobalOverviewPayload> {
    const current = this.getConfig();
    if (patch.telemetry !== undefined) {
      if (patch.telemetry === null || typeof patch.telemetry !== 'object') {
        throw new Error('telemetry 配置必须是对象');
      }
      const t = patch.telemetry;
      for (const key of ['traceEnabled', 'evalEnabled', 'crossSessionMonitorEnabled', 'supervisorEnabled', 'stopGuardEnabled'] as const) {
        if (t[key] !== undefined && typeof t[key] !== 'boolean') {
          throw new Error(`telemetry.${key} 必须是布尔值`);
        }
      }
      if (
        t.governanceMode !== undefined &&
        !['off', 'remind', 'ask', 'enforce'].includes(t.governanceMode)
      ) {
        throw new Error('telemetry.governanceMode 只能是 off / remind / ask / enforce');
      }
      for (const key of ['warnTokens', 'askTokens', 'blockTokens', 'askDirectFiles', 'blockDirectFiles'] as const) {
        if (t[key] !== undefined) {
          if (
            typeof t[key] !== 'number' ||
            !Number.isFinite(t[key]) ||
            Math.trunc(t[key] as number) !== t[key]
          ) {
            throw new Error(`telemetry.${key} 必须是整数`);
          }
        }
      }
    }
    const telemetry = normalizeTelemetry(
      patch.telemetry
        ? { ...current.telemetry, ...patch.telemetry }
        : current.telemetry,
    );

    // 1) 角色：若提交则逐个校验，且必填内置角色安全底线不可缺失
    let nextRoles: RoleSpec[];
    if (patch.roles !== undefined) {
      if (!Array.isArray(patch.roles) || patch.roles.length === 0) {
        throw new Error('roles 不能为空数组');
      }
      const seen = new Set<string>();
      nextRoles = patch.roles.map((role) => {
        const normalized = this.validateRoleSpec(role);
        if (seen.has(normalized.id)) {
          throw new Error(`角色 id 重复: ${normalized.id}`);
        }
        seen.add(normalized.id);
        return normalized;
      });
    } else {
      nextRoles = current.roles;
    }
    const roleIds = new Set(nextRoles.map((r) => r.id));
    for (const required of OrchestratorService.REQUIRED_CORE_ROLE_IDS) {
      if (!roleIds.has(required)) {
        throw new Error(`必填内置角色不可删除: ${required}`);
      }
    }

    // 2) 档位：若提交则校验目标占比与角色引用
    let nextProfiles: RatioProfile[];
    if (patch.profiles !== undefined) {
      if (!Array.isArray(patch.profiles) || patch.profiles.length === 0) {
        throw new Error('profiles 不能为空数组');
      }
      const seen = new Set<string>();
      nextProfiles = patch.profiles.map((profile) => {
        const normalized = this.validateRatioProfile(profile, roleIds);
        if (seen.has(normalized.id)) {
          throw new Error(`档位 id 重复: ${normalized.id}`);
        }
        seen.add(normalized.id);
        return normalized;
      });
    } else {
      nextProfiles = current.profiles;
    }
    const profileIds = new Set(nextProfiles.map((p) => p.id));
    // 角色变更后核验既有档位引用仍完整，避免保存出悬空引用
    if (patch.roles !== undefined && patch.profiles === undefined) {
      for (const profile of nextProfiles) {
        for (const phase of OrchestratorService.VALID_PHASES) {
          const roleId = profile.phaseRoles?.[phase];
          if (!roleId || !roleIds.has(roleId)) {
            throw new Error(
              `档位 ${profile.id} 的阶段 ${phase} 引用了不存在的角色: ${String(roleId)}`,
            );
          }
        }
        const escTo = profile.escalation?.escalateTo;
        if (escTo !== 'primary-host' && (!escTo || !roleIds.has(escTo))) {
          throw new Error(`档位 ${profile.id} 的升级目标角色不存在: ${String(escTo)}`);
        }
      }
    }

    // 3) 运行时守卫与保留策略
    const runtime = this.validateRuntimePatch(
      normalizeRuntime(current.runtime),
      patch.runtime,
      profileIds,
    );
    const retention = this.validateRetentionPatch(
      normalizeRetention(current.retention),
      patch.retention,
    );
    // 3b) 节点级自动续跑/重试策略（maxAutoRetries 严格校验 0~5）
    let retryPolicy = normalizeRetryPolicy(current.retryPolicy);
    if (patch.retryPolicy !== undefined) {
      if (patch.retryPolicy === null || typeof patch.retryPolicy !== 'object') {
        throw new Error('retryPolicy 配置必须是对象');
      }
      const rp = patch.retryPolicy;
      if (rp.maxAutoRetries !== undefined) {
        if (
          typeof rp.maxAutoRetries !== 'number' ||
          !Number.isFinite(rp.maxAutoRetries) ||
          Math.trunc(rp.maxAutoRetries) !== rp.maxAutoRetries ||
          rp.maxAutoRetries < 0 ||
          rp.maxAutoRetries > 5
        ) {
          throw new Error('retryPolicy.maxAutoRetries 必须是 0~5 的整数');
        }
      }
      if (
        rp.autoResumeOnStepLimit !== undefined &&
        typeof rp.autoResumeOnStepLimit !== 'boolean'
      ) {
        throw new Error('retryPolicy.autoResumeOnStepLimit 必须是布尔值');
      }
      if (
        rp.exhaustedAction !== undefined &&
        rp.exhaustedAction !== 'report_host'
      ) {
        throw new Error("retryPolicy.exhaustedAction 只能是 'report_host'");
      }
      retryPolicy = normalizeRetryPolicy({
        ...retryPolicy,
        ...rp,
      });
    }

    // 3c) v1.3.0：流程预设持久化与严格校验（内置模板 + 个人自定义最多 5 套）
    let nextWorkflowPresets: WorkflowPreset[];
    if (patch.resetWorkflowPresets === true) {
      nextWorkflowPresets = createDefaultWorkflowPresets();
    } else if (patch.workflowPresets !== undefined) {
      if (!Array.isArray(patch.workflowPresets) || patch.workflowPresets.length === 0) {
        throw new Error('workflowPresets 不能为空数组');
      }
      const seenPresetIds = new Set<string>();
      nextWorkflowPresets = patch.workflowPresets.map((preset) => {
        const normalized = this.validateWorkflowPreset(preset);
        if (seenPresetIds.has(normalized.id)) {
          throw new Error(`流程预设 id 重复: ${normalized.id}`);
        }
        seenPresetIds.add(normalized.id);
        return normalized;
      });
      const customPresetCount = nextWorkflowPresets.filter(
        (preset) => preset.builtin !== true,
      ).length;
      if (customPresetCount > MAX_CUSTOM_WORKFLOW_PRESETS) {
        throw new Error(`最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人流程配置`);
      }
    } else {
      nextWorkflowPresets = normalizeWorkflowPresets(current.workflowPresets);
    }
    if (
      patch.activeWorkflowPresetId !== undefined &&
      typeof patch.activeWorkflowPresetId !== 'string'
    ) {
      throw new Error('activeWorkflowPresetId 必须是字符串');
    }
    const requestedActivePresetId =
      typeof patch.activeWorkflowPresetId === 'string'
        ? patch.activeWorkflowPresetId.trim()
        : undefined;
    const activePresetCandidate =
      requestedActivePresetId ??
      (patch.resetWorkflowPresets === true
        ? DEFAULT_ACTIVE_WORKFLOW_PRESET_ID
        : current.activeWorkflowPresetId);
    const nextActiveWorkflowPresetId = resolveActiveWorkflowPresetId(
      nextWorkflowPresets,
      activePresetCandidate,
    );

    const saved = this.saveConfig({
      ...current,
      roles: nextRoles,
      profiles: nextProfiles,
      telemetry,
      retention,
      runtime,
      retryPolicy,
      workflowPresets: nextWorkflowPresets,
      activeWorkflowPresetId: nextActiveWorkflowPresetId,
    });
    void saved;
    return this.getGlobalOverview();
  }

  /** 从 UI 注册本机 Agent（自定义 CLI 或 OpenAI 兼容 API），立刻持久化并热生效 */
  async registerAgentFromUi(
    input:
      | {
          kind: 'cli';
          cli: Partial<CustomCliSpec> & { id: string };
          costTier?: CostTier;
          roleLabel?: string;
          permissionMode?: PermissionMode;
          defaultModel?: string;
        }
      | { kind: 'openai-compat'; spec: OpenAiCompatSpec },
  ): Promise<GlobalOverviewPayload> {
    const cfg = this.getConfig();
    const roles = [...cfg.roles];

    if (input.kind === 'cli') {
      const cli = input.cli;
      if (!cli || typeof cli !== 'object') {
        throw new Error('缺少 cli 配置');
      }
      const id = typeof cli.id === 'string' ? cli.id.trim() : '';
      if (!OrchestratorService.AGENT_ID_RE.test(id)) {
        throw new Error('CLI Agent id 必须以字母开头，仅含字母、数字、下划线与短横线（2~40 位）');
      }
      if (OrchestratorService.BUILTIN_ADAPTER_IDS.includes(id)) {
        throw new Error(`不可覆盖内置核心适配器: ${id}`);
      }
      // v1.4.0：argsTemplate / parser / command 缺省时自动套用内置零配置配方并探测本机路径
      const normalizedCli = this.resolveCustomCliSpec({ ...cli, id });
      const costTier: CostTier = OrchestratorService.VALID_COST_TIERS.includes(
        input.costTier ?? 'standard',
      )
        ? (input.costTier ?? 'standard')
        : 'standard';
      const permissionMode: PermissionMode =
        input.permissionMode &&
        OrchestratorService.VALID_PERMISSION_MODES.includes(input.permissionMode)
          ? input.permissionMode
          : 'accept-edits';

      const customClis = [...(cfg.customClis ?? [])];
      const cliIdx = customClis.findIndex((item) => item.id === id);
      if (cliIdx >= 0) customClis[cliIdx] = normalizedCli;
      else customClis.push(normalizedCli);

      const roleId = `agent-${id}`;
      const nextRole: RoleSpec = {
        id: roleId,
        archetype: 'executor',
        label:
          (input.roleLabel && input.roleLabel.trim()) ||
          `${normalizedCli.displayName} · ${input.defaultModel?.trim() || '自定义 CLI'}`,
        description: `通过本机自定义 CLI (${normalizedCli.command}) 接入的 Agent`,
        permissionMode,
        modelConfig: {
          adapter: id,
          model: input.defaultModel?.trim() || 'default',
          costTier,
        },
      };
      const roleIdx = roles.findIndex((r) => r.id === roleId);
      if (roleIdx >= 0) roles[roleIdx] = nextRole;
      else roles.push(nextRole);

      this.saveConfig({ ...cfg, customClis, roles });
      this.adapters.register(new CustomCliAdapter(normalizedCli));
      return this.getGlobalOverview({ forceProbe: true });
    }

    if (input.kind === 'openai-compat') {
      const spec = input.spec;
      if (!spec || typeof spec !== 'object') {
        throw new Error('缺少 OpenAI 兼容 Agent 配置');
      }
      const id = typeof spec.id === 'string' ? spec.id.trim() : '';
      if (!OrchestratorService.AGENT_ID_RE.test(id)) {
        throw new Error('OpenAI 兼容 Agent id 必须以字母开头，仅含字母、数字、下划线与短横线（2~40 位）');
      }
      if (OrchestratorService.BUILTIN_ADAPTER_IDS.includes(id)) {
        throw new Error(`不可覆盖内置核心适配器: ${id}`);
      }
      const displayName =
        typeof spec.displayName === 'string' ? spec.displayName.trim() : '';
      if (!displayName) throw new Error('OpenAI 兼容 Agent 缺少 displayName');
      const model = typeof spec.model === 'string' ? spec.model.trim() : '';
      if (!model) throw new Error('OpenAI 兼容 Agent 缺少 model');
      const costTier: CostTier = OrchestratorService.VALID_COST_TIERS.includes(
        spec.costTier,
      )
        ? spec.costTier
        : (() => {
            throw new Error(`costTier 非法: ${String(spec.costTier)}`);
          })();

      const rawKeyEnv = typeof spec.apiKeyEnv === 'string' ? spec.apiKeyEnv.trim() : '';
      const rawBaseEnv =
        typeof spec.baseUrlEnv === 'string' ? spec.baseUrlEnv.trim() : '';
      for (const [label, value] of [
        ['apiKeyEnv', rawKeyEnv],
        ['baseUrlEnv', rawBaseEnv],
      ] as const) {
        if (/^(sk-|xai-|Bearer\s)/i.test(value)) {
          throw new Error(
            `禁止保存明文密钥（${label} 只允许填写环境变量名，如 MY_MODEL_API_KEY）`,
          );
        }
        if (!OrchestratorService.ENV_NAME_RE.test(value)) {
          throw new Error(
            `${label} 必须是合法环境变量名（大写字母开头，仅含大写字母、数字与下划线，2~64 位）`,
          );
        }
      }
      let baseUrl: string | undefined;
      if (spec.baseUrl !== undefined && spec.baseUrl !== '') {
        if (typeof spec.baseUrl !== 'string') {
          throw new Error('baseUrl 必须是字符串');
        }
        const trimmedUrl = spec.baseUrl.trim();
        if (!/^https?:\/\//i.test(trimmedUrl)) {
          throw new Error('baseUrl 仅允许 http:// 或 https:// 协议');
        }
        try {
          const parsed = new URL(trimmedUrl);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('bad protocol');
          }
          baseUrl = trimmedUrl.replace(/\/+$/, '');
        } catch {
          throw new Error(`baseUrl 不是合法 URL: ${trimmedUrl}`);
        }
      }
      if (
        spec.reasoningEffort !== undefined &&
        !['low', 'medium', 'high', 'xhigh'].includes(spec.reasoningEffort)
      ) {
        throw new Error(`reasoningEffort 非法: ${String(spec.reasoningEffort)}`);
      }
      if (
        spec.permissionMode !== undefined &&
        !OrchestratorService.VALID_PERMISSION_MODES.includes(spec.permissionMode)
      ) {
        throw new Error(`permissionMode 非法: ${String(spec.permissionMode)}`);
      }

      const normalizedSpec: OpenAiCompatSpec = {
        id,
        displayName,
        model,
        costTier,
        baseUrlEnv: rawBaseEnv,
        apiKeyEnv: rawKeyEnv,
        ...(baseUrl ? { baseUrl } : {}),
        ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
        ...(spec.permissionMode ? { permissionMode: spec.permissionMode } : {}),
      };
      // OpenAICompatAdapter 读取 extra.baseUrlEnv / apiKeyEnv / baseUrl
      const openaiCompatAgents = [...(cfg.openaiCompatAgents ?? [])];
      const idx = openaiCompatAgents.findIndex((item) => item.id === id);
      if (idx >= 0) openaiCompatAgents[idx] = normalizedSpec;
      else openaiCompatAgents.push(normalizedSpec);

      const roleId = `agent-${id}`;
      const permissionMode = normalizedSpec.permissionMode ?? 'read-only';
      const nextRole: RoleSpec = {
        id: roleId,
        archetype:
          permissionMode === 'read-only' ? 'reviewer' : 'executor',
        label: `${displayName} · ${model}`,
        description: `通过 OpenAI 兼容 API 接入（密钥来自环境变量 ${rawKeyEnv}）`,
        permissionMode,
        modelConfig: {
          adapter: 'openai-compat',
          model,
          costTier,
          ...(normalizedSpec.reasoningEffort
            ? { reasoningEffort: normalizedSpec.reasoningEffort }
            : {}),
          extra: {
            baseUrlEnv: rawBaseEnv,
            apiKeyEnv: rawKeyEnv,
            ...(baseUrl ? { baseUrl } : {}),
          },
        },
      };
      const roleIdx = roles.findIndex((r) => r.id === roleId);
      if (roleIdx >= 0) roles[roleIdx] = nextRole;
      else roles.push(nextRole);

      this.saveConfig({ ...cfg, openaiCompatAgents, roles });
      return this.getGlobalOverview();
    }

    throw new Error('不支持的 Agent 注册类型');
  }

  /** 删除自定义 CLI / OpenAI 兼容 Agent 及其对应角色（保护内置核心适配器不被误删） */
  async removeCustomAgent(id: string): Promise<GlobalOverviewPayload> {
    const raw = typeof id === 'string' ? id.trim() : '';
    if (!raw) throw new Error('Agent id 不能为空');
    if (
      OrchestratorService.BUILTIN_ADAPTER_IDS.includes(raw) ||
      OrchestratorService.REQUIRED_CORE_ROLE_IDS.includes(raw) ||
      DEFAULT_ROLES.some((role) => role.id === raw)
    ) {
      throw new Error(`内置核心适配器/角色不可删除: ${raw}`);
    }
    const targetId = raw.startsWith('agent-') ? raw.slice('agent-'.length) : raw;
    if (OrchestratorService.BUILTIN_ADAPTER_IDS.includes(targetId)) {
      throw new Error(`内置核心适配器/角色不可删除: ${raw}`);
    }
    const cfg = this.getConfig();
    const customClis = cfg.customClis ?? [];
    const openaiCompatAgents = cfg.openaiCompatAgents ?? [];
    const hasCli = customClis.some((item) => item.id === targetId);
    const hasOpenAi = openaiCompatAgents.some((item) => item.id === targetId);
    const roleId = `agent-${targetId}`;
    const hasRole = cfg.roles.some((role) => role.id === roleId);
    if (!hasCli && !hasOpenAi && !hasRole) {
      throw new Error(`未找到自定义 Agent: ${raw}`);
    }
    const nextClis = customClis.filter((item) => item.id !== targetId);
    const nextOpenAi = openaiCompatAgents.filter((item) => item.id !== targetId);
    const nextRoles = cfg.roles.filter((role) => role.id !== roleId);
    this.saveConfig({
      ...cfg,
      customClis: nextClis,
      openaiCompatAgents: nextOpenAi,
      roles: nextRoles,
    });
    return this.getGlobalOverview({ forceProbe: true });
  }

  /** 执行宿主会话生命周期安全 GC 并返回最新总控概览 */
  async runLifecycleCleanup(input: {
    action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
    pipelineId?: string;
    dryRun?: boolean;
  }): Promise<{ result: LifecycleCleanupResult; overview: GlobalOverviewPayload }> {
    const cfg = this.getConfig();
    const retention = normalizeRetention(cfg.retention);
    const result = executeSafeLifecycleCleanup({
      store: this.store,
      retention,
      action: input.action,
      ...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
      dryRun: input.dryRun ?? true,
      ...(this.brainRoot ? { brainRoot: this.brainRoot } : {}),
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
    });
    if (!result.dryRun && result.matched.length > 0) this.broadcastChange();
    const overview = await this.getGlobalOverview();
    return { result, overview };
  }

  /** 生命周期扫描只读报告（供总控页与诊断使用，v2.4.0 委托 global-overview） */
  scanLifecycle(): LifecycleScanReport {
    return scanLifecycleWithContext(this.overviewContext());
  }

  /* ------------------ 遥测总控 / 链路追踪 / 0-Token 测评 / 跨会话监控 ------------------ */

  getTelemetryConfig(): TelemetryConfig {
    return { ...this.telemetryCache };
  }

  updateTelemetryConfig(patch: Partial<TelemetryConfig>): TelemetryConfig {
    const prev = this.telemetryCache;
    // 通用合并：保留全部既有字段（含治理模式 / 三级阈值 / Stop 钩子 / 临时放行），仅覆盖显式传入的字段
    const merged: Record<string, unknown> = { ...prev };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value;
    }
    const next = normalizeTelemetry(merged as Partial<TelemetryConfig>);
    const cfg = this.getConfig();
    cfg.telemetry = next;
    this.store.saveConfig(cfg);
    this.telemetryCache = next;
    this.broadcastChange();
    return { ...next };
  }

  /** 列出可认领的宿主会话候选（用于右侧面板未绑定会话时的认领卡片，v2.4.0 委托 global-overview） */
  listSessionCandidates(limit = 6): SessionCandidate[] {
    return listSessionCandidatesForStore(
      this.store,
      new Set(this.activeHandles.keys()),
      limit,
    );
  }

  /** 跨会话全局监控：总控关闭时直接返回 { enabled: false, sessions: [] }（v2.4.0 委托 global-overview） */
  monitorSessions(opts: {
    activeOnly?: boolean;
    includeEval?: boolean;
    limit?: number;
  } = {}): { enabled: boolean; sessions: SessionMonitorEntry[] } {
    return monitorSessionsWithContext(this.overviewContext(), opts);
  }

  /** 链路追踪 + 0-Token 测评统一出口（严格尊重 traceEnabled / evalEnabled 开关） */
  getTraceAndEval(pipelineId?: string): TraceEvalPayload {
    const telemetry = this.getTelemetryConfig();
    const pid = pipelineId ?? this.store.listPipelines()[0]?.id;
    const spans =
      telemetry.traceEnabled && pid ? this.store.listTraceSpans(pid) : [];
    const evalReport =
      telemetry.evalEnabled && pid ? this.buildEvalReport(pid) : undefined;
    return {
      telemetry,
      ...(pid ? { pipelineId: pid } : {}),
      spans,
      ...(evalReport ? { evalReport } : {}),
    };
  }

  /* ------------------ Schema v2：跨端全局分析 / 遥测导出 / 旧目录合并 ------------------ */

  /** 生成跨宿主（Antigravity + Codex 等）全局聚合分析报告（0-Token 纯读） */
  getAnalyticsReport(windowDays = 30): AnalyticsReport {
    return computeAnalyticsReport({ store: this.store, windowDays });
  }

  /** 导出标准化遥测包（jsonl 或 otlp-json） */
  exportTelemetry(
    format: 'jsonl' | 'otlp-json',
    windowDays = 30,
  ): TelemetryExportResult {
    return exportTelemetryBundle({ store: this.store, format, windowDays });
  }

  /** 安全合并旧数据目录（优先旧品牌 plugin_data/agent-pinhaofan 或 ~/.agent-pinhaofan，dryRun 默认 true 更安全） */
  importLegacyData(dryRun = true, legacyDir?: string): LegacyMergeResult {
    const dir = legacyDir?.trim() || resolveLegacyMergeDir();
    return mergeLegacyDataDir({ targetStore: this.store, legacyDir: dir, dryRun });
  }

  private buildEvalReport(pipelineId: string): PipelineEvalReport | undefined {
    return buildEvalReportWithContext(this.overviewContext(), pipelineId);
  }

  private traceIdFor(pipelineId: string): string {
    return `tr-${pipelineId}`;
  }

  /** 仅在追踪开启时读取流水线的宿主会话绑定，关闭时不产生额外 IO */
  private traceHostConversationId(pipelineId: string): string | undefined {
    return this.store.getPipeline(pipelineId)?.hostConversationId;
  }

  upsertRole(role: RoleSpec): WorkbenchConfig {
    const cfg = this.getConfig();
    const idx = cfg.roles.findIndex((r) => r.id === role.id);
    if (idx >= 0) cfg.roles[idx] = role;
    else cfg.roles.push(role);
    return this.saveConfig(cfg);
  }

  upsertProfile(profile: RatioProfile): WorkbenchConfig {
    const cfg = this.getConfig();
    const idx = cfg.profiles.findIndex((p) => p.id === profile.id);
    if (idx >= 0) cfg.profiles[idx] = profile;
    else cfg.profiles.push(profile);
    return this.saveConfig(cfg);
  }

  createPipeline(input: {
    title: string;
    cwd: string;
    profileId?: RatioProfileId;
    hostKind?: string;
    conversationId?: string;
    conversationTitle?: string;
    /** v2.1.0：可选工作流模式 ID（内置 5 套 / 别名 default 等 / 用户自定义预设），缺省取当前激活预设 */
    workflowPresetId?: string;
    /** v2.1.0：AI 自主选型理由（持久化并用于向用户公示） */
    workflowReason?: string;
  }): PipelineRecord {
    const cfg = this.getConfig();
    const runtime = normalizeRuntime(cfg.runtime);
    const fallbackProfileId = cfg.profiles.some((p) => p.id === runtime.defaultProfileId)
      ? runtime.defaultProfileId
      : cfg.profiles.some((p) => p.id === 'ratio-10')
        ? 'ratio-10'
        : cfg.profiles[0]?.id ?? 'ratio-10';
    const profileId =
      input.profileId && cfg.profiles.some((p) => p.id === input.profileId)
        ? input.profileId
        : fallbackProfileId;
    const now = new Date().toISOString();
    const createdAtMs = Date.parse(now);
    const pipelineHostKind = input.hostKind ?? this.defaultHostKind;
    // v2.1.0：固化本次选用的工作流模式与步骤链（显式传入优先，缺省取当前激活预设；
    // 内置 5 套 + 兼容别名 default / default-standard / default-race-compare + 用户自定义预设均可解析）
    const configuredWorkflowPresets = normalizeWorkflowPresets(
      cfg.workflowPresets,
    );
    const workflowLookupPool: WorkflowPreset[] = [...configuredWorkflowPresets];
    for (const builtin of createDefaultWorkflowPresets()) {
      if (!workflowLookupPool.some((preset) => preset.id === builtin.id)) {
        workflowLookupPool.push(builtin);
      }
    }
    const requestedWorkflowId =
      typeof input.workflowPresetId === 'string' && input.workflowPresetId.trim()
        ? input.workflowPresetId.trim()
        : undefined;
    const activeWorkflowId = resolveActiveWorkflowPresetId(
      configuredWorkflowPresets,
      cfg.activeWorkflowPresetId,
    );
    const resolvedWorkflowPreset =
      (requestedWorkflowId
        ? findWorkflowPreset(workflowLookupPool, requestedWorkflowId)
        : undefined) ??
      findWorkflowPreset(workflowLookupPool, activeWorkflowId);
    const workflowReason =
      typeof input.workflowReason === 'string' &&
      input.workflowReason.trim().length > 0
        ? input.workflowReason.trim()
        : undefined;
    const resolvedConversationTitle = resolveHostConversationTitle({
      hostKind: pipelineHostKind,
      conversationId: input.conversationId,
      cwd: input.cwd,
      existingTitle: input.conversationTitle,
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
      ...(this.brainRoot ? { antigravityBrainRoot: this.brainRoot } : {}),
    });
    // 建流水线瞬间立刻采样主会话探针（含 Codex 按 cwd 回退匹配 rollout + total_token_usage 基线）
    const probeSample = this.hostProbes.measure(
      pipelineHostKind,
      input.conversationId,
      {
        cwd: input.cwd,
        ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
      },
    );
    const baselineBytes = probeSample
      ? probeSample.bytes
      : input.conversationId
        ? measureConversationTranscriptBytes(input.conversationId, this.brainRoot)
        : undefined;
    const sessionTotalTokens =
      typeof probeSample?.totalTokens === 'number' && probeSample.totalTokens > 0
        ? probeSample.totalTokens
        : undefined;
    // 只要命中 Codex rollout（即使此刻文件尚无 token_count），立即固化 0 基线与文件路径：
    // 确保后续第一笔主会话消耗按 total_token_usage - 0 完整计入，绝不再漏计或误绑其他会话。
    const codexProbe =
      probeSample?.sourceKind === 'codex_rollout' ? probeSample : undefined;
    const codexBaselineTokens = codexProbe
      ? Math.max(0, codexProbe.totalTokens ?? 0)
      : undefined;
    const rawCodexRolloutPath = codexProbe?.sourcePath;
    const codexRolloutPath =
      typeof rawCodexRolloutPath === 'string' && rawCodexRolloutPath.trim()
        ? rawCodexRolloutPath.trim()
        : undefined;
    const hostTokenSource: HostTokenSource | undefined =
      probeSample?.sourceKind === 'antigravity_transcript'
        ? 'antigravity_transcript'
        : codexProbe
          ? 'codex_rollout'
          : undefined;
    const pipeline: PipelineRecord = {
      id: `pf-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      title: input.title.trim() || '未命名 AgentSidecar 任务',
      cwd: input.cwd,
      hostKind: pipelineHostKind,
      ...(input.conversationId ? { hostConversationId: input.conversationId } : {}),
      ...(resolvedConversationTitle
        ? { hostConversationTitle: resolvedConversationTitle }
        : {}),
      ...(baselineBytes !== undefined
        ? { primaryHostBaselineBytes: baselineBytes, lastSpawnHostBytes: baselineBytes }
        : {}),
      ...(hostTokenSource ? { primaryHostTokenSource: hostTokenSource } : {}),
      ...(sessionTotalTokens !== undefined
        ? { primaryHostSessionTotalTokens: sessionTotalTokens }
        : {}),
      ...(codexBaselineTokens !== undefined
        ? { primaryHostBaselineTokens: codexBaselineTokens }
        : {}),
      ...(codexRolloutPath ? { primaryHostRolloutPath: codexRolloutPath } : {}),
      profileId,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      agentIds: [],
      gates: [],
      gateHistory: [],
      ...(resolvedWorkflowPreset
        ? {
            workflowPresetId: resolvedWorkflowPreset.id,
            workflowPresetName: resolvedWorkflowPreset.name,
            workflowSteps: structuredClone(resolvedWorkflowPreset.steps),
          }
        : {}),
      ...(workflowReason ? { workflowReason } : {}),
      primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.store.savePipeline(pipeline);
    this.broadcastChange(pipeline.id);
    return pipeline;
  }

  updatePipelineProfile(
    pipelineId: string,
    profileId: RatioProfileId,
  ): PipelineRecord {
    const pipeline = this.requirePipeline(pipelineId);
    const cfg = this.getConfig();
    const profile = cfg.profiles.find((p) => p.id === profileId);
    if (!profile) {
      throw new Error(`未知 AgentSidecar 档位: ${profileId}`);
    }
    const oldProfileId = pipeline.profileId;
    pipeline.profileId = profileId;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);

    const anchorAgentId = pipeline.agentIds[pipeline.agentIds.length - 1] ?? 'system';
    this.emitEvent(pipeline.id, anchorAgentId, {
      kind: 'status_changed',
      title: '切换 AgentSidecar 档位',
      text: `${oldProfileId} -> ${profileId} (目标强模型占比 ${Math.round(profile.targetStrongRatio * 100)}%)`,
    });
    return pipeline;
  }

  recordPrimaryHostUsage(
    pipelineId: string,
    delta: { inputTokens?: number; outputTokens?: number; steps?: number },
  ): PipelineRecord {
    return recordPrimaryHostUsageWithContext(
      this.overviewContext(),
      pipelineId,
      delta,
    );
  }

  /**
   * 跨宿主主会话字节测量：优先按 hostKind 走对应 HostUsageProbe（Antigravity / Codex），
   * 未注册该宿主或探针不可用时回退旧 Antigravity transcript.jsonl 测量（向后兼容）。
   */
  private measureHostConversationBytes(
    hostKind: string,
    conversationId?: string,
    opts?: { cwd?: string; createdAtMs?: number; updatedAtMs?: number },
  ): number {
    const sample = this.hostProbes.measure(hostKind, conversationId, opts);
    if (sample) return sample.bytes;
    if (!conversationId) return 0;
    return measureConversationTranscriptBytes(conversationId, this.brainRoot);
  }

  /**
   * 同步主 AI 宿主会话的真实增量消耗（v2.4.0 委托 global-overview）：
   * - Codex rollout：按 total_token_usage 与建库基线 primaryHostBaselineTokens 的差值精确增量；
   * - Antigravity transcript：保留原有相对 primaryHostBaselineBytes 的字节增长估算；
   * - 已收口（非 active）流水线直接跳过，且只读同步绝不修改 updatedAt（排序不被污染）。
   */
  private syncPrimaryHostUsage(pipeline: PipelineRecord): { currentBytes: number } {
    return syncPrimaryHostUsageWithContext(this.overviewContext(), pipeline);
  }

  /**
   * MCP Server 每次工具交互时调用：记录保守基线 Token（v2.4.0 委托 global-overview）。
   */
  recordMcpInteractionCost(pipelineId: string | undefined, approxChars: number): void {
    recordMcpInteractionCostWithContext(
      this.overviewContext(),
      pipelineId,
      approxChars,
    );
  }

  /** 评估当前流水线的主 AI 监督状态（v2.4.0 委托 global-overview：先同步真实消耗，再产出告警与提醒） */
  getSupervision(pipelineId?: string): SupervisorStatus {
    return getSupervisionWithContext(this.overviewContext(), pipelineId);
  }

  /**
   * 事件驱动的流水线等待（毫秒级响应，不空等满超时；v2.4.0 委托 autonomous-loop）：
   * 供主 AI 调用，感知子 Agent 完成 / 等待宿主 / 超时，并返回最新简报。
   */
  async waitForPipeline(input: {
    pipelineId: string;
    agentIds?: string[];
    waitFor?: 'all' | 'any';
    timeoutSeconds?: number;
  }): Promise<{
    pipelineId: string;
    done: boolean;
    timedOut: boolean;
    completedIds: string[];
    failedIds: string[];
    pausedIds: string[];
    waitingHostIds: string[];
    runningIds: string[];
    digest: string;
  }> {
    return waitForPipelineWithContext(this.autonomousLoopContext(), input);
  }

  /** 按拼好饭档位或显式角色派发一个子 Agent（异步运行，立刻返回记录；v2.4.0 委托 agent-executor） */
  async spawnAgent(input: SpawnAgentOptions): Promise<{
    pipeline: PipelineRecord;
    agent: AgentRunRecord;
    escalated: boolean;
  }> {
    return executeSpawnAgent(this.agentExecutorContext(), input);
  }

  /**
   * 统一异步发消息（真人 & 主 Agent 共用）：
   * - steer / followup：写入信箱，若正在运行则本轮结束后自动 --resume 续跑；若已结束则立刻续跑。
   * - interrupt_and_resume：立刻软中止当前进程并用已落盘 sessionId 带新指令续跑。
   */
  async sendMessage(input: {
    agentId: string;
    from: MessageSender;
    content: string;
    mode?: MessageDeliveryMode;
    conversationId?: string;
  }): Promise<{ message: InboxMessage; agent: AgentRunRecord }> {
    const agent = this.requireAgent(input.agentId);
    const pipeline = this.store.getPipeline(agent.pipelineId);
    if (pipeline) this.assertPipelineAccess(pipeline, input.conversationId);
    // v1.1.0：人工直聊权限强校验（角色在总控被显式设为 false 立即拒绝；agent 快照为 false 且角色未重新改为 true 也拒绝）
    if (input.from === 'human') {
      const cfg = this.getConfig();
      const role = cfg.roles.find((r) => r.id === agent.roleId);
      const roleDisabled = role?.allowHumanChat === false;
      const agentSnapshotDisabled =
        agent.allowHumanChat === false && role?.allowHumanChat !== true;
      if (roleDisabled || agentSnapshotDisabled) {
        throw new Error(HUMAN_CHAT_DISABLED_REASON);
      }
    }
    const mode: MessageDeliveryMode = input.mode ?? 'steer';
    const message: InboxMessage = {
      id: `msg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      pipelineId: agent.pipelineId,
      agentId: agent.id,
      from: input.from,
      mode,
      content: input.content.trim(),
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.store.appendInbox(message);
    this.emitEvent(agent.pipelineId, agent.id, {
      kind: input.from === 'human' ? 'human_msg' : 'manager_msg',
      title:
        input.from === 'human'
          ? `真人指令 (${mode})`
          : `主 Agent 指令 (${mode})`,
      text: message.content,
    });

    const active = this.activeHandles.get(agent.id);
    if (active) {
      if (mode === 'interrupt_and_resume') {
        this.interruptPending.add(agent.id);
        active.abort();
      }
      // steer / followup 保持排队，等待当前 turn 结束自动消费
    } else if (agent.executionMode === 'local') {
      // 子 Agent 已空闲或暂停，立刻消费信箱续跑
      this.drainInboxAndResume(agent.id);
    }

    return { message, agent: this.requireAgent(agent.id) };
  }

  /** 控制子 Agent：暂停 / 中止 / 续跑 / 动态切换角色模型 */
  async controlAgent(input: {
    agentId: string;
    action: 'pause' | 'abort' | 'resume' | 'switch_role';
    roleId?: string;
    reasoningEffort?: ReasoningEffort;
    conversationId?: string;
  }): Promise<AgentRunRecord> {
    const agent = this.requireAgent(input.agentId);
    const pipeline = this.store.getPipeline(agent.pipelineId);
    if (pipeline) this.assertPipelineAccess(pipeline, input.conversationId);
    const handle = this.activeHandles.get(agent.id);

    if (input.action === 'pause' || input.action === 'abort') {
      if (handle) handle.abort();
      agent.status = input.action === 'pause' ? 'paused' : 'aborted';
      agent.updatedAt = new Date().toISOString();
      this.store.saveAgent(agent);
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: input.action === 'pause' ? '已暂停' : '已中止',
      });
      return agent;
    }

    if (input.action === 'switch_role') {
      const cfg = this.getConfig();
      const targetRole = input.roleId
        ? cfg.roles.find((r) => r.id === input.roleId)
        : cfg.roles.find((r) => r.id === agent.roleId);
      if (!targetRole) throw new Error(`未找到角色: ${input.roleId}`);
      const targetAdapter = this.adapters.get(targetRole.modelConfig.adapter);
      if (!targetAdapter) {
        throw new Error(`未注册的适配器: ${targetRole.modelConfig.adapter}`);
      }
      const prevAdapter = agent.adapter;
      agent.roleId = targetRole.id;
      agent.roleLabel = targetRole.label;
      agent.archetype = targetRole.archetype;
      agent.adapter = targetAdapter.id;
      agent.executionMode = targetAdapter.executionMode;
      if (prevAdapter !== targetAdapter.id) {
        // 适配器已变更：旧会话 ID 不再有效，清空避免跨适配器误续跑
        delete agent.sessionId;
      }
      agent.model = targetRole.modelConfig.model;
      agent.costTier = targetRole.modelConfig.costTier;
      agent.permissionMode = targetRole.permissionMode;
      agent.reasoningEffort =
        input.reasoningEffort ?? targetRole.modelConfig.reasoningEffort;
      agent.updatedAt = new Date().toISOString();
      this.store.saveAgent(agent);
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: `动态切换角色 -> ${agent.roleLabel} (${agent.model})`,
      });
      return agent;
    }

    // resume
    if (!handle && agent.executionMode === 'local') {
      this.drainInboxAndResume(agent.id, '请继续完成未竟任务并汇报最新进展。');
    }
    return this.requireAgent(agent.id);
  }

  /**
   * v1.0.0 节点级手动操作：为失败/受阻节点派生独立的续跑或重试后继节点，
   * 或将其失败根因结构化汇报给主 AI（旧节点始终保持终态不被覆盖）。
   */
  async retryOrResumeAgent(
    pipelineId: string,
    agentId: string,
    mode: 'resume' | 'retry' | 'report_host',
    conversationId?: string,
  ): Promise<{
    pipelineId: string;
    mode: 'resume' | 'retry' | 'report_host';
    agent?: AgentRunRecord;
    reportText?: string;
  }> {
    const pipeline = this.requirePipeline(pipelineId);
    this.assertPipelineAccess(pipeline, conversationId);
    if (pipeline.status === 'archived') {
      throw new Error(
        `流水线 ${pipeline.id} 已归档，禁止继续执行重试/续跑/汇报操作`,
      );
    }
    const source = this.requireAgent(agentId);
    if (source.pipelineId !== pipeline.id) {
      throw new Error(
        `子 Agent ${agentId} 不属于流水线 ${pipelineId}（实际属于 ${source.pipelineId}）`,
      );
    }
    const retryPolicy = resolveRetryPolicy(this.getConfig().retryPolicy);
    const currentAttempt = source.attempt ?? 1;
    const maxAttempts = source.maxAttempts ?? 1 + retryPolicy.maxAutoRetries;
    const rootAgentId = source.rootAgentId ?? source.id;
    const baseOrigin: AgentRunRecord['origin'] = resolveChainOrigin(
      pipeline,
      source,
      this.store.listAgents(pipeline.id),
    );

    if (mode === 'report_host') {
      const diagnosis =
        source.failureDiagnosis ?? diagnoseAgentRecord(source);
      source.failureDiagnosis = diagnosis;
      const reason = `${diagnosis.title}（${diagnosis.category}）：${diagnosis.detail}`;
      const reported = reportAgentToHostWithContext(
        this.agentExecutorContext(),
        source,
        pipeline,
        diagnosis,
        reason,
      );
      const reportText = buildHostFailureReportText({
        pipeline,
        agent: source,
        diagnosis,
        currentAttempt,
        maxAttempts,
        reportedTo: reported.reportedTo,
      });
      return {
        pipelineId: pipeline.id,
        mode,
        agent: this.store.getAgent(source.id) ?? source,
        reportText,
      };
    }

    if (mode === 'resume' && !source.sessionId) {
      throw new Error(
        `子 Agent ${source.id} 没有可续跑的外部会话 ID，请改用 retry 或 report_host`,
      );
    }

    // 人工/主 AI 已作出决策：仅当待汇报记录归属于当前节点时才清理，避免误清另一节点的待汇报
    if (pipeline.pendingHostReport?.agentId === source.id) {
      delete pipeline.pendingHostReport;
      pipeline.updatedAt = new Date().toISOString();
      this.store.savePipeline(pipeline);
    }

    const prompt =
      mode === 'resume' ? STEP_LIMIT_RESUME_PROMPT : source.userPrompt;
    const sourceDiagnosis =
      source.failureDiagnosis ?? diagnoseAgentRecord(source);
    // v2.2.2：手动续跑若针对的节点本身已是 --resume 续跑却仍失败，自动改为新开干净实例重试
    const freshResumeFallback =
      mode === 'resume' && shouldUseFreshSession(source, sourceDiagnosis);
    const effectiveMode: 'resume' | 'retry' = freshResumeFallback ? 'retry' : mode;
    if (freshResumeFallback) {
      this.emitEvent(pipeline.id, source.id, {
        kind: 'status_changed',
        title: '新开干净实例重试（已放弃旧会话）',
        text: `节点 ${source.id} 已通过 --resume 续跑仍失败（${sourceDiagnosis.title}），本次改为不传旧 sessionId，新开干净子 Agent 重试。`,
      });
    }
    const spawned = await this.spawnAgent({
      pipelineId: pipeline.id,
      phase: source.phase,
      prompt: effectiveMode === 'resume' ? prompt : source.userPrompt,
      roleId: source.roleId,
      skills: source.injectedSkills,
      mcpHints: source.injectedMcpHints,
      reasoningEffort: source.reasoningEffort,
      parentNodeIds: [source.id],
      parentAgentId: source.id,
      edgeKind: effectiveMode === 'resume' ? 'resume' : 'retry',
      edgeLabel: freshResumeFallback
        ? '新开干净实例重试'
        : effectiveMode === 'resume'
          ? '手动续跑'
          : '手动重试',
      attempt: currentAttempt + 1,
      maxAttempts: Math.max(maxAttempts, currentAttempt + 1),
      rootAgentId,
      origin: baseOrigin,
      ...(effectiveMode === 'resume' && source.sessionId
        ? { resumeSessionId: source.sessionId }
        : { freshSession: true }),
    });
    return {
      pipelineId: pipeline.id,
      mode,
      agent: spawned.agent,
    };
  }

  /** 宿主内部多模型（host-delegated）状态与结果回写接口 */
  reportHostAgentResult(input: {
    agentId: string;
    status: 'running' | 'completed' | 'failed';
    sessionId?: string;
    text?: string;
    summary?: string;
    error?: string;
    metrics?: Partial<UsageMetrics>;
  }): AgentRunRecord {
    const agent = this.requireAgent(input.agentId);
    if (input.sessionId) agent.sessionId = input.sessionId;
    if (input.metrics) {
      agent.metrics.inputTokens += input.metrics.inputTokens ?? 0;
      agent.metrics.outputTokens += input.metrics.outputTokens ?? 0;
      agent.metrics.steps += input.metrics.steps ?? 0;
    }
    agent.status = input.status;
    if (input.summary) agent.summary = input.summary;
    if (input.error) agent.error = input.error;
    agent.updatedAt = new Date().toISOString();
    if (input.status === 'completed' || input.status === 'failed') {
      agent.finishedAt = agent.updatedAt;
    }
    persistReviewVerdictIfApplicable(agent);
    this.store.saveAgent(agent);

    this.emitEvent(agent.pipelineId, agent.id, {
      kind: input.status === 'failed' ? 'error' : 'assistant_msg',
      title: `宿主模型回报 (${agent.model})`,
      text: input.text ?? input.summary ?? input.error ?? input.status,
    });

    if (
      this.tracer.enabled &&
      (input.status === 'completed' || input.status === 'failed')
    ) {
      const hostConversationId = this.traceHostConversationId(agent.pipelineId);
      this.tracer.recordInstantSpan({
        traceId: this.traceIdFor(agent.pipelineId),
        kind: 'agent_turn',
        name: `宿主模型回报 · ${agent.roleLabel} (${agent.model})`,
        pipelineId: agent.pipelineId,
        ...(hostConversationId ? { hostConversationId } : {}),
        agentId: agent.id,
        adapter: agent.adapter,
        model: agent.model,
        costTier: agent.costTier,
        status: input.status === 'completed' ? 'ok' : 'error',
        attributes: {
          hostReported: true,
          outcome: input.status,
          roleId: agent.roleId,
          phase: agent.phase,
          ...(input.error ? { error: input.error.slice(0, 200) } : {}),
        },
      });
    }

    return agent;
  }

  /** 执行 0-Token 确定性门禁（编译 / 单测 / Lint；v2.4.0 委托 gate-runner） */
  async runGate(input: RunGateInput): Promise<GateCheckResult> {
    return runGateWithContext(this.gateRunnerContext(), input);
  }

  /** 5 秒 TTL 节流读取工作区 git 改动清单，避免 UI 1.5s 轮询反复 spawn git status */
  private async getGitFileChangesCached(cwd: string): Promise<GitFileChange[]> {
    const now = Date.now();
    const cached = this.gitChangesCache.get(cwd);
    if (cached && now - cached.at < 5000) return cached.files;
    try {
      const files = await getGitFileChanges(cwd);
      this.gitChangesCache.set(cwd, { at: Date.now(), files });
      return files;
    } catch {
      // 异常时安全降级：返回空数组并写入短缓存，绝不阻断快照返回
      this.gitChangesCache.set(cwd, { at: Date.now(), files: [] });
      return [];
    }
  }

  /** 生成给 UI 增量拉取的完整快照（可按宿主会话严格隔离） */
  async getSnapshot(
    pipelineId?: string,
    sinceSeq = 0,
    conversationId?: string,
    options?: {
      strictSessionScope?: boolean;
      viewMode?: 'session' | 'global';
      /** v2.0.0：Codex 右侧同屏自动跟随（host=codex/antigravity），忽略 pipelineId 自动找该 host 最新活跃流水线 */
      followHost?: string;
    },
  ): Promise<WorkbenchSnapshot> {
    // v1.5.1：后台轻量刷新 Antigravity 官方对话标题（60 秒 TTL 节流，0 阻塞）
    refreshAntigravityConversationTitlesInBackground();
    const cfg = this.getConfig();
    const runtime = normalizeRuntime(cfg.runtime);
    const workflowPresets = normalizeWorkflowPresets(cfg.workflowPresets);
    const activeWorkflowPresetId = resolveActiveWorkflowPresetId(
      workflowPresets,
      cfg.activeWorkflowPresetId,
    );
    const viewMode: 'session' | 'global' = options?.viewMode ?? 'session';
    const strictSessionScope = options?.strictSessionScope === true;
    const followHost = normalizeFollowHostOption(options?.followHost);
    const allPipelines = this.store.listPipelines();
    const scopedConversationId = resolveScopedConversationId({
      allPipelines,
      pipelineId,
      conversationId,
      followHost,
    });
    const adapterSummary = this.adapters.list().map((a) => ({
      id: a.id,
      displayName: a.displayName,
      executionMode: a.executionMode,
      capabilities: a.capabilities,
    }));

    // 严格会话隔离且未解析出会话：返回空快照，绝不倾倒全量跨会话历史（follow 模式按 host 自动定位，不适用严格隔离空返回）
    if (strictSessionScope && !scopedConversationId && !followHost) {
      return {
        version: this.version,
        httpUrl: this.httpUrl,
        scopedConversationId: undefined,
        activePipelineId: undefined,
        pipelines: [],
        agents: [],
        events: [],
        latestSeq: sinceSeq,
        inbox: [],
        roles: cfg.roles,
        profiles: cfg.profiles,
        ratio: undefined,
        gitChanges: [],
        adapters: adapterSummary,
        viewMode,
        strictSessionScope: true,
        availableSessions: this.listSessionCandidates(6),
        runtime,
        newlyDiscoveredAgents: this.newlyDiscoveredAgentsCache,
        boss: undefined,
        workflowPresets,
        activeWorkflowPresetId,
      };
    }

    const pipelines = filterPipelinesForScope(
      allPipelines,
      scopedConversationId,
      followHost,
    ).filter((p) => !followHost || pipelineMatchesFollowHost(p, followHost));
    const snapshotNowMs = Date.now();
    const snapshotActiveAgentIds = new Set(this.activeHandles.keys());
    const snapshotAgentsByPipeline = this.groupAgentsByPipeline();
    // 显式 pipelineId 优先；严格隔离下显式 ID 不属于当前会话时绝不回退（保留 P0-2 安全语义）。
    // followHost 模式：忽略固定 pipelineId，优先该 host 下含运行中子 Agent 的流水线，其次 updatedAt 最新。
    // 未显式指定目标时按当前 Harness 自动聚焦最优流水线（运行中优先 → 同 Harness 最新 → 全局最新），
    // 仅当候选列表本身为空（系统真的一条流水线都没有）时才返回空。
    const active = resolveSnapshotFocus({
      pipelines,
      pipelineId,
      followHost,
      strictSessionScope,
      agentsByPipeline: snapshotAgentsByPipeline,
      activeAgentIds: snapshotActiveAgentIds,
      nowMs: snapshotNowMs,
      currentHost: this.detectCurrentHostKind(),
    });

    // 实时同步主 AI 宿主会话真实消耗（只读 stat，无文件变化时不落盘），让占比条告别永远 0%
    if (active) this.syncPrimaryHostUsage(active);

    // v1.1.0：对缺失或 UUID 形状的宿主会话标题动态补全（真实标题解析带 30s 缓存，拿到新标题才写回磁盘）
    const resolvedHostTitle = active
      ? resolvePipelineHostTitle({
          pipeline: active,
          ...(this.brainRoot ? { brainRoot: this.brainRoot } : {}),
          ...(this.codexSessionsRoot
            ? { codexSessionsRoot: this.codexSessionsRoot }
            : {}),
        })
      : undefined;
    if (
      active &&
      resolvedHostTitle &&
      resolvedHostTitle !== active.hostConversationTitle
    ) {
      active.hostConversationTitle = resolvedHostTitle;
      try {
        this.store.savePipeline(active);
      } catch {
        // 标题写回失败不影响快照返回
      }
    }

    // v1.5.1：Antigravity 官方真实标题覆盖同主会话下所有流水线，
    // 确保总控树状视图与工作台顶栏统一呈现与左侧对话列表一致的真实主会话名称。
    applyAntigravityOfficialTitles(pipelines);

    const agents = active
      ? normalizeAgentsRunningStatus(
          snapshotAgentsByPipeline.get(active.id) ??
            this.store.listAgents(active.id),
          {
            activeAgentIds: snapshotActiveAgentIds,
            nowMs: snapshotNowMs,
          },
        )
      : [];
    const boss = active ? this.store.loadBossState(active.id) : undefined;
    // v1.1.0：历史老 agent 缺失拟人化名 / 引擎名 / 对话权限时，在快照层补齐（不额外落盘）
    const snapshotRoleById = new Map(cfg.roles.map((role) => [role.id, role]));
    const snapshotAdapters = this.adapters.list();
    const snapshotAdapterById = new Map(snapshotAdapters.map((a) => [a.id, a]));
    const snapshotUsedNames = new Set<string>();
    for (const agent of agents) {
      const isBossAgent = Boolean(boss?.bossAgentId && boss.bossAgentId === agent.id);
      if (isBossAgent && agent.isInternalBoss !== true) {
        agent.isInternalBoss = true;
      }
      if (!agent.displayName || !agent.displayName.trim()) {
        agent.displayName = fallbackDisplayNameForAgent(
          { ...agent, isInternalBoss: agent.isInternalBoss === true || isBossAgent },
          snapshotUsedNames,
        );
      }
      snapshotUsedNames.add(agent.displayName);
      if (!agent.harness || !agent.harness.trim()) {
        const adapter = snapshotAdapterById.get(agent.adapter);
        agent.harness =
          (typeof adapter?.harness === 'string' && adapter.harness.trim()) ||
          normalizeHarnessLabel(
            agent.adapter,
            adapter?.displayName,
            active?.hostKind,
          );
      }
      if (agent.allowHumanChat === undefined) {
        agent.allowHumanChat =
          snapshotRoleById.get(agent.roleId)?.allowHumanChat ?? true;
      }
      // v1.3.0：历史审核 agent 已有 summary 但未落盘 reviewReason 时，按需推断一份（不写盘，只供展示）
      if (
        !agent.reviewReason &&
        (agent.phase === 'review' || agent.archetype === 'reviewer') &&
        typeof agent.summary === 'string' &&
        agent.summary.trim()
      ) {
        const inferredReason = extractReviewReason(agent.summary);
        if (inferredReason) agent.reviewReason = inferredReason;
      }
    }
    const events = active
      ? sinceSeq > 0
        ? this.store.listEvents(active.id, sinceSeq, 400)
        : (this.store.listBalancedEvents?.(active.id, 120, 800) ??
          this.store.listEvents(active.id, 0, 400))
      : [];
    const latestSeq =
      events.length > 0 ? events[events.length - 1].seq : sinceSeq;
    const inbox = active ? this.store.listInbox(active.id) : [];
    const profile =
      (active && cfg.profiles.find((p) => p.id === active.profileId)) ||
      cfg.profiles[0];
    const ratio = active
      ? computeRatioBreakdown(active, agents, profile)
      : undefined;
    const supervisorAlerts = active
      ? this.getSupervision(active.id).alerts
      : undefined;
    const gitChanges = active ? await this.getGitFileChangesCached(active.cwd) : [];
    const dag = active
      ? buildPipelineDag(active, agents, boss, {
          roles: cfg.roles,
          adapters: snapshotAdapters.map((a) => ({
            id: a.id,
            displayName: a.displayName,
            ...(a.harness ? { harness: a.harness } : {}),
          })),
          ...(active.hostConversationTitle
            ? { hostConversationTitle: active.hostConversationTitle }
            : {}),
        })
      : undefined;

    return {
      version: this.version,
      httpUrl: this.httpUrl,
      scopedConversationId,
      activePipelineId: active?.id,
      pipelines,
      agents,
      events,
      latestSeq,
      inbox,
      roles: cfg.roles,
      profiles: cfg.profiles,
      ratio,
      gitChanges,
      ...(supervisorAlerts !== undefined ? { supervisorAlerts } : {}),
      availableSessions: this.listSessionCandidates(6),
      adapters: adapterSummary,
      viewMode,
      ...(strictSessionScope ? { strictSessionScope: true } : {}),
      runtime,
      newlyDiscoveredAgents: this.newlyDiscoveredAgentsCache,
      boss,
      ...(dag ? { dag } : {}),
      workflowPresets,
      activeWorkflowPresetId,
      ...(followHost ? { followHost } : {}),
    };
  }

  getPipelineDigest(pipelineId: string): string {
    const pipeline = this.requirePipeline(pipelineId);
    const agents = this.store.listAgents(pipeline.id);
    const cfg = this.getConfig();
    const profile =
      cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
    const ratio = computeRatioBreakdown(pipeline, agents, profile);
    const bossMemory = this.store.readBossMemory(pipeline.id)?.trim();
    return buildPipelineDigest({
      pipeline,
      agents,
      ratio,
      ...(bossMemory !== undefined ? { bossMemory } : {}),
    });
  }

  getAgentDigest(agentId: string): string {
    const agent = this.requireAgent(agentId);
    const events = this.store
      .listEvents(agent.pipelineId, 0, 200)
      .filter((e) => e.agentId === agent.id);
    return synthesizeAgentDigest(agent, events);
  }

  /* ------------------ 诊断脱敏 Bug 汇报与本地插件升级 ------------------ */

  /**
   * 生成已脱敏的 Bug 汇报草稿：汇总当前版本、适配器探测状态、目标流水线摘要、
   * 最近 error 事件与测评告警，再由 buildBugReportDraft 统一脱敏并附 GitHub Issue 预填链接。
   */
  draftBugReport(
    input: {
      pipelineId?: string;
      title?: string;
      notes?: string;
      repoUrl?: string;
    } = {},
  ): BugReportDraftResult {
    const targetPipelineId =
      input.pipelineId ?? this.store.listPipelines()[0]?.id;
    const pipeline = targetPipelineId
      ? this.store.getPipeline(targetPipelineId)
      : undefined;

    let pipelineDigest = '';
    let recentErrors: string[] = [];
    let evalAlerts: string[] = [];
    if (pipeline) {
      try {
        pipelineDigest = this.getPipelineDigest(pipeline.id);
      } catch {
        pipelineDigest = '';
      }
      recentErrors = this.store
        .listEvents(pipeline.id, 0, 2000)
        .filter((e) => e.kind === 'error')
        .slice(-5)
        .map((e) => [e.title, e.text].filter(Boolean).join(': ').trim())
        .filter((line) => line.length > 0);
      try {
        evalAlerts = this.getTraceAndEval(pipeline.id).evalReport?.alerts ?? [];
      } catch {
        evalAlerts = [];
      }
    }

    const draftInput = {
      version: this.version,
      adapters: this.probeAdapters(),
      pipelineDigest,
      recentErrors,
      evalAlerts,
      ...(input.title ? { title: input.title } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.repoUrl ? { repoUrl: input.repoUrl } : {}),
    };
    return buildBugReportDraft(draftInput);
  }

  /**
   * 从本地源码仓库升级已安装插件：先统计全量运行中的本地子 Agent 数量，
   * 交由 applyLocalPluginUpgrade 执行带运行态保护的分级升级（dryRun 时只检查差异）。
   */
  upgradeFromLocalRepo(input: {
    sourceRepoDir: string;
    pluginDir?: string;
    force?: boolean;
    dryRun?: boolean;
  }) {
    const activeRunningCount = this.store
      .listAgents()
      .filter((agent) => agent.executionMode === 'local' && agent.status === 'running')
      .length;
    const pluginDir =
      input.pluginDir && input.pluginDir.trim()
        ? path.resolve(input.pluginDir)
        : (() => {
            const nextDir = path.join(
              os.homedir(),
              '.gemini',
              'config',
              'plugins',
              'agent-sidecar',
            );
            const legacyDir = path.join(
              os.homedir(),
              '.gemini',
              'config',
              'plugins',
              'agent-pinhaofan',
            );
            return fs.existsSync(nextDir) ? nextDir : legacyDir;
          })();

    return applyLocalPluginUpgrade({
      sourceRepoDir: path.resolve(input.sourceRepoDir),
      pluginDir,
      activeRunningCount,
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
    });
  }

  /* ------------------ 流水线收口 / 恢复 / 清理 / 优雅退出 ------------------ */

  /**
   * 收口流水线：中止全部在途子进程、落盘高密度交接总结 summary.md，
   * 更新流水线终态与收口元信息并记录事件。
   */
  closePipeline(input: {
    pipelineId: string;
    status?: 'completed' | 'archived';
    reason?: string;
  }): PipelineCloseResult {
    const pipeline = this.requirePipeline(input.pipelineId);
    const now = new Date().toISOString();
    const reason = input.reason;

    // 1. 同步中止仍在运行/排队的子 Agent 及其本地子进程
    const stoppedAgentIds: string[] = [];
    for (const agent of this.store.listAgents(pipeline.id)) {
      if (agent.status !== 'running' && agent.status !== 'queued') continue;
      const handle = this.activeHandles.get(agent.id);
      if (handle) {
        try {
          handle.abort();
        } catch {
          // 子进程中止失败不阻断收口
        }
        this.activeHandles.delete(agent.id);
      }
      agent.status = 'aborted';
      agent.updatedAt = now;
      this.store.saveAgent(agent);
      stoppedAgentIds.push(agent.id);
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'status_changed',
        title: '流水线收口，中止在途子 Agent',
        text: reason ?? `流水线收口状态=${input.status ?? 'completed'}，子 Agent 已中止`,
      });
    }

    // 2. 更新流水线终态与收口元信息
    pipeline.status = input.status ?? 'completed';
    pipeline.closedAt = now;
    pipeline.closeReason = reason;
    pipeline.updatedAt = now;
    this.store.savePipeline(pipeline);

    // 3. 生成并落盘高密度交接总结
    const summaryMarkdown = this.buildPipelineSummaryMarkdown(pipeline, reason);
    const summaryPath = this.store.writePipelineSummary(pipeline.id, summaryMarkdown);
    pipeline.summaryPath = summaryPath;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);

    // 4. 记录收口事件
    const anchorAgentId =
      stoppedAgentIds[stoppedAgentIds.length - 1] ??
      pipeline.agentIds[pipeline.agentIds.length - 1] ??
      'system';
    this.emitEvent(pipeline.id, anchorAgentId, {
      kind: 'status_changed',
      title: `流水线已收口（${pipeline.status}）`,
      text: `${reason ?? '未指定退出原因'}\n交接总结：${summaryPath}`,
    });

    return {
      pipeline,
      stoppedAgentIds,
      summaryPath,
      summaryMarkdown,
    };
  }

  /** 服务恢复后续跑：筛选 paused 且 local 的子 Agent 按原 sessionId 续跑 */
  resumePipeline(input: {
    pipelineId: string;
    agentIds?: string[];
    prompt?: string;
    conversationId?: string;
  }): PipelineResumeResult {
    const pipeline = this.requirePipeline(input.pipelineId);
    this.assertPipelineAccess(pipeline, input.conversationId);
    const filterIds =
      input.agentIds && input.agentIds.length > 0
        ? new Set(input.agentIds)
        : undefined;
    const resumePrompt =
      input.prompt ?? '服务已恢复，请基于上次上下文继续完成未竟任务。';
    const resumedIds: string[] = [];
    const skippedIds: string[] = [];

    for (const agent of this.store.listAgents(pipeline.id)) {
      if (filterIds && !filterIds.has(agent.id)) continue;
      if (agent.status === 'paused' && agent.executionMode === 'local') {
        resumedIds.push(agent.id);
        this.drainInboxAndResume(agent.id, resumePrompt);
      } else {
        skippedIds.push(agent.id);
      }
    }
    return { pipelineId: pipeline.id, resumedIds, skippedIds };
  }

  /**
   * 清理历史流水线目录/日志：默认 dryRun 仅估算；active 或存在运行中/等待宿主
   * 子 Agent 的流水线绝不清理。
   * v1.6.1：支持按宿主会话定向清理（conversationId + olderThanDays，精确匹配 hostConversationId）；
   * 同时传入 conversationId 与 olderThanDays 且未显式指定 keepLatest 时，默认 keepLatest=0，
   * 允许清理该会话下所有超过 N 天的已结束历史流水线，但依然严格跳过 active / 仍含 running / waiting_host 的流水线。
   */
  cleanupPipelines(
    input: PipelineCleanupOptions = {},
  ): PipelineCleanupResult {
    const dryRun = input.dryRun ?? true;
    const pruneEventsOnly = input.pruneEventsOnly ?? false;
    const targetConversationId =
      typeof input.conversationId === 'string'
        ? input.conversationId.trim()
        : '';
    const hasConversationFilter = targetConversationId.length > 0;
    const olderThanDays =
      typeof input.olderThanDays === 'number' && Number.isFinite(input.olderThanDays)
        ? input.olderThanDays
        : undefined;
    const hasExplicitKeepLatest =
      typeof input.keepLatest === 'number' && Number.isFinite(input.keepLatest);
    const keepLatest = hasExplicitKeepLatest
      ? Math.max(0, Math.trunc(input.keepLatest as number))
      : hasConversationFilter && olderThanDays !== undefined
        ? 0
        : 20;
    const nowMs = Date.now();

    const allPipelines = this.store
      .listPipelines()
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const pipelines = hasConversationFilter
      ? allPipelines.filter(
          (p) => (p.hostConversationId ?? '').trim() === targetConversationId,
        )
      : allPipelines;

    // 安全红线：活跃流水线一律跳过（即使传入 conversationId 也绝不触碰活跃/运行中流水线）
    let skippedActiveCount = 0;
    const inactive: PipelineRecord[] = [];
    for (const p of pipelines) {
      const agents = this.store.listAgents(p.id);
      const hasLiveAgent = agents.some(
        (a) => a.status === 'running' || a.status === 'waiting_host',
      );
      if (p.status === 'active' || hasLiveAgent) {
        skippedActiveCount += 1;
        continue;
      }
      inactive.push(p);
    }

    const matched: PipelineCleanupResult['matched'] = [];
    let totalBytesFreed = 0;
    for (const pipeline of inactive.slice(keepLatest)) {
      if (olderThanDays !== undefined) {
        const updatedMs = Date.parse(pipeline.updatedAt);
        if (!Number.isFinite(updatedMs)) continue;
        if (nowMs - updatedMs <= olderThanDays * 86_400_000) continue;
      }
      const bytesFreed = dryRun
        ? this.estimatePipelineBytes(pipeline.id, pruneEventsOnly)
        : pruneEventsOnly
          ? this.store.prunePipelineLogs(pipeline.id)
          : this.store.deletePipelineDir(pipeline.id);
      matched.push({
        pipelineId: pipeline.id,
        title: pipeline.title,
        status: pipeline.status,
        updatedAt: pipeline.updatedAt,
        bytesFreed,
      });
      totalBytesFreed += bytesFreed;
    }

    if (!dryRun && matched.length > 0) this.broadcastChange();
    return {
      dryRun,
      pruneEventsOnly,
      matched,
      skippedActiveCount,
      totalBytesFreed,
    };
  }

  /** 服务优雅退出：中止所有本地在途子进程，将运行中子 Agent 置为 paused 待恢复 */
  shutdownGracefully(): void {
    const now = new Date().toISOString();
    for (const [agentId, handle] of Array.from(this.activeHandles.entries())) {
      try {
        handle.abort();
      } catch {
        // 单个子进程中止失败不阻断整体退出
      }
      const agent = this.store.getAgent(agentId);
      if (!agent) continue;
      if (agent.status !== 'running' && agent.status !== 'queued') continue;
      agent.status = 'paused';
      agent.updatedAt = now;
      this.store.saveAgent(agent);
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: '服务优雅退出，已暂停待恢复',
        text: '服务进程正在退出，已中止本地子进程并保留 sessionId，重启后可恢复续跑。',
      });
    }
  }

  /** 生成流水线交接总结 Markdown（复用流水线简报 + 子 Agent 摘要 + 门禁 + 测评） */
  private buildPipelineSummaryMarkdown(
    pipeline: PipelineRecord,
    closeReason?: string,
  ): string {
    const agents = this.store.listAgents(pipeline.id);
    const events = this.store.listEvents(pipeline.id, 0, 2000);
    const digest = this.getPipelineDigest(pipeline.id);
    let evalReport: PipelineEvalReport | undefined;
    try {
      evalReport = this.getTraceAndEval(pipeline.id).evalReport;
    } catch {
      evalReport = undefined;
    }
    return buildPipelineSummaryMarkdown({
      pipeline,
      agents,
      events,
      digest,
      ...(evalReport ? { evalReport } : {}),
      ...(closeReason !== undefined ? { closeReason } : {}),
    });
  }

  /** 自治闭环/收口落盘 summary.md 并回写 pipeline.summaryPath */
  private persistPipelineSummary(
    pipelineId: string,
    reason?: string,
  ): string | undefined {
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return undefined;
    const summaryMarkdown = this.buildPipelineSummaryMarkdown(pipeline, reason);
    const summaryPath = this.store.writePipelineSummary(pipeline.id, summaryMarkdown);
    const now = new Date().toISOString();
    pipeline.summaryPath = summaryPath;
    if (reason) pipeline.closeReason = reason;
    if (!pipeline.closedAt) pipeline.closedAt = now;
    pipeline.updatedAt = now;
    this.store.savePipeline(pipeline);
    return summaryPath;
  }

  /** 估算清理可释放字节（dryRun 只读，绝不删文件） */
  private estimatePipelineBytes(pipelineId: string, pruneEventsOnly: boolean): number {
    const dir = path.join(this.store.dataDir, 'runs', pipelineId);
    if (pruneEventsOnly) {
      let total = 0;
      for (const name of ['events.jsonl', 'traces.jsonl']) {
        try {
          const stat = fs.statSync(path.join(dir, name));
          if (stat.isFile()) total += stat.size;
        } catch {
          // 文件不存在时按 0 计
        }
      }
      return total;
    }
    const walk = (target: string): number => {
      let total = 0;
      let entries: Dirent[];
      try {
        entries = fs.readdirSync(target, { withFileTypes: true });
      } catch {
        return 0;
      }
      for (const entry of entries) {
        const full = path.join(target, entry.name);
        try {
          if (entry.isDirectory()) total += walk(full);
          else if (entry.isFile()) total += fs.statSync(full).size;
        } catch {
          // 单个条目异常不影响整体估算
        }
      }
      return total;
    };
    return walk(dir);
  }

  /** 透传列出外部会话摘要（可按 source 过滤） */
  async listExternalSessions(
    source?: string,
    limit = 25,
  ): Promise<ExternalSessionSummary[]> {
    if (limit <= 0) return [];
    if (!source) return this.sessionHub.listAll(limit);
    const pool = await this.sessionHub.listAll(Math.max(limit, 100));
    return pool.filter((s) => s.source === source).slice(0, limit);
  }

  /** 透传读取指定外部会话的高压缩比摘要 */
  async getExternalSessionDigest(
    source: string,
    sessionId: string,
  ): Promise<string | undefined> {
    return this.sessionHub.getDigest(source, sessionId);
  }

  /**
   * 0-Token 自治闭环（彻底替代外部黑盒脚本；v2.4.0 委托 autonomous-loop）：
   * 立即创建/复用流水线并启动首轮 implement 子 Agent，随后在后台异步执行
   * 「等待子 Agent 终态 -> 确定性门禁 -> 失败自动 repair（连续失败触发拼好饭升级）-> 收口」循环。
   * 本方法绝不等待子 Agent 结束，可在 MCP 工具中安全调用而不触发超时。
   */
  async runAutonomousLoop(
    input: RunAutonomousLoopInput,
  ): Promise<AutonomousLoopResult> {
    return runAutonomousLoopWithContext(this.autonomousLoopContext(), input);
  }

  /**
   * 0% 主 AI 外部主 Agent 异步派单：同步校验 cwd 与 prompt，创建 external-manager 流水线后
   * 后台非阻塞触发完整自治闭环（实现 → 门禁 → 自动审核 → 打回自修），立即返回 pipelineId。
   */
  async startExternalManagerTask(input: {
    title?: string;
    cwd: string;
    prompt: string;
    profileId?: RatioProfileId;
    gateCommands?: Array<{ name: string; command: string }>;
    enableAutoReview?: boolean;
    maxRepairRounds?: number;
    maxReviewRounds?: number;
  }): Promise<{ pipelineId: string; title: string; profileId: RatioProfileId }> {
    const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (!cwd) throw new Error('外置任务 cwd 不能为空');
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(cwd).isDirectory();
    } catch {
      throw new Error(`外置任务工作目录不存在: ${cwd}`);
    }
    if (!isDirectory) {
      throw new Error(`外置任务 cwd 必须是目录: ${cwd}`);
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) throw new Error('外置任务 prompt 不能为空');

    const pipeline = this.createPipeline({
      title: input.title?.trim() || prompt.slice(0, 48),
      cwd,
      profileId: input.profileId,
      hostKind: 'external-manager',
    });
    const gates = normalizeAutonomousGates({ gateCommands: input.gateCommands });

    void this.runAutonomousLoop({
      pipelineId: pipeline.id,
      prompt,
      gateCommands: gates,
      enableAutoReview: input.enableAutoReview,
      maxRepairRounds: input.maxRepairRounds,
      maxReviewRounds: input.maxReviewRounds,
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const latest = this.store.getPipeline(pipeline.id);
        if (latest && latest.status === 'active') {
          latest.status = 'failed';
          latest.updatedAt = new Date().toISOString();
          this.store.savePipeline(latest);
          try {
            this.persistPipelineSummary(latest.id, message);
          } catch {
            // 收口总结落盘失败不影响异常记录
          }
        }
        this.emitEvent(pipeline.id, 'system', {
          kind: 'error',
          title: '外部主 Agent 任务启动失败：需要人工/主 AI 介入',
          text: message,
        });
      } catch {
        // 兜底日志失败也不再抛出，避免未处理 Promise 拒绝
      }
    });

    return {
      pipelineId: pipeline.id,
      title: pipeline.title,
      profileId: pipeline.profileId,
    };
  }

  /* ------------------ 双模式无干扰 · 内部主 Agent（Boss Agent） ------------------ */

  private nextBossMessageId(): string {
    return `boss-msg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  }

  /** 选择内部主 Agent 可用的只读本地角色：默认 reviewer-deepseek，过滤 host-delegated */
  private pickBossRole(roleId?: string): RoleSpec | undefined {
    const cfg = this.getConfig();
    const preferredId = (roleId && roleId.trim()) || 'reviewer-deepseek';
    const ordered: RoleSpec[] = [];
    const push = (role: RoleSpec | undefined): void => {
      if (!role) return;
      if (ordered.some((item) => item.id === role.id)) return;
      ordered.push(role);
    };
    push(cfg.roles.find((role) => role.id === preferredId));
    push(cfg.roles.find((role) => role.id === 'reviewer-deepseek'));
    for (const role of cfg.roles) push(role);
    for (const role of ordered) {
      const adapter = this.adapters.get(role.modelConfig.adapter);
      if (adapter && adapter.executionMode !== 'host-delegated') return role;
    }
    return undefined;
  }

  /** 构造内部主 Agent 只读角色（强制 read-only 并注入精简清晰的多轮沟通/派单/升级指令） */
  private buildBossRole(baseRole: RoleSpec, runtime: RuntimeGuardConfig): RoleSpec {
    const globalAddon = runtime.globalSystemAddon.trim();
    const bossAddon = [
      '你是「内部主 Agent（Boss Agent）」：只读与人类多轮澄清需求、梳理边界、验收标准与风险，绝不直接修改代码或执行任何写入型命令。',
      '每次回复末尾必须附 `## 需求与进展摘要`（简洁列出当前目标、约束、已确认结论与待确认问题）。',
      '当人类确认方案、可以开始执行时，在回复末尾输出一个 ```pinhaofan-dispatch 代码块，内含 JSON：{"title":"任务标题","prompt":"给执行子 Agent 的完整任务说明","gateCommands":[{"name":"门禁名","command":"命令"}],"enableAutoReview":true}。',
      '若遇到需要主 AI 做架构拍板或超出只读边界的关键决策，输出单行 `ESCALATE_HOST: <原因>`。',
    ].join('\n');
    const mergedAddon = [bossAddon, baseRole.systemPromptAddon, globalAddon]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n');
    return {
      ...baseRole,
      label: `内部主 Agent · ${baseRole.label}`,
      permissionMode: 'read-only',
      systemPromptAddon: mergedAddon,
    };
  }

  /** 从子 Agent 结果/事件中提取内部主 Agent 最新一轮回复文本 */
  private extractAgentReply(
    agentId: string,
    sinceIso: string,
    summary?: string,
  ): string {
    const direct = typeof summary === 'string' ? summary.trim() : '';
    if (direct) return direct;
    try {
      const agent = this.store.getAgent(agentId);
      if (!agent) return '';
      const events = this.store
        .listEvents(agent.pipelineId, 0, 2000)
        .filter(
          (ev) =>
            ev.agentId === agentId &&
            ev.kind === 'assistant_msg' &&
            ev.ts >= sinceIso &&
            typeof ev.text === 'string' &&
            ev.text.trim().length > 0,
        );
      const last = events[events.length - 1];
      if (last?.text?.trim()) return last.text.trim();
      if (agent.error?.trim()) return agent.error.trim();
    } catch {
      // 回退读取异常时返回空文本
    }
    return '';
  }

  /** 执行一轮内部主 Agent 只读子 Agent 对话：首轮创建并记录 bossAgentId，后续轮次复用 sessionId 实现 --resume */
  private async runBossTurn(params: {
    pipeline: PipelineRecord;
    bossState: BossSessionState;
    humanMessage: string;
  }): Promise<{
    agentId: string;
    status: AgentRunStatus;
    replyText: string;
    sessionId?: string;
    error?: string;
    model: string;
  }> {
    const cfg = this.getConfig();
    const runtime = normalizeRuntime(cfg.runtime);
    const baseRole = this.pickBossRole(params.bossState.roleId);
    if (!baseRole) {
      throw new Error('未找到可用的内部主 Agent 只读角色（请至少配置一个非 host-delegated 角色）');
    }
    const role = this.buildBossRole(baseRole, runtime);
    const adapter = this.adapters.get(role.modelConfig.adapter);
    if (!adapter) {
      throw new Error(`未注册的内部主 Agent 适配器: ${role.modelConfig.adapter}`);
    }
    const pipeline = params.pipeline;
    const boss = params.bossState;
    const memory = this.store.readBossMemory(pipeline.id)?.trim();
    let agent = boss.bossAgentId
      ? this.store.getAgent(boss.bossAgentId)
      : undefined;
    if (agent && agent.pipelineId !== pipeline.id) agent = undefined;
    // v1.6.0：内部主 Agent 多轮对话注入团队花名册（全员互知人名，内部主也知晓全部同伴与阶段）
    const bossRosterLine = buildTeamRosterSummary(
      pipeline,
      this.store.listAgents(pipeline.id),
      agent,
      agent?.id,
    );
    const bossPrompt = [
      '# 内部主 Agent 多轮对话',
      '请严格只读，与人类多轮澄清需求；不要直接修改任何代码或文件。',
      ...(memory ? [`## 已有需求与进展记忆\n${memory.slice(0, 1500)}`] : []),
      `## 人类最新消息\n${params.humanMessage}`,
    ].join('\n\n');
    const compiled = await this.promptPipeline.compile({
      cwd: pipeline.cwd,
      role,
      userPrompt: bossPrompt,
      contextSections: [`# 团队花名册（全员互知人名）\n${bossRosterLine}`],
    });
    const now = new Date().toISOString();
    const bossExistingNames = this.store
      .listAgents(pipeline.id)
      .map((item) => item.displayName)
      .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
    const bossHarness =
      (typeof adapter.harness === 'string' && adapter.harness.trim()) ||
      normalizeHarnessLabel(adapter.id, adapter.displayName, pipeline.hostKind);
    const bossAllowHumanChat = role.allowHumanChat ?? true;

    if (!agent) {
      agent = {
        id: `ag-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
        pipelineId: pipeline.id,
        phase: 'plan',
        roleId: role.id,
        roleLabel: role.label,
        archetype: role.archetype,
        adapter: adapter.id,
        executionMode: adapter.executionMode,
        model: role.modelConfig.model,
        costTier: role.modelConfig.costTier,
        reasoningEffort: role.modelConfig.reasoningEffort,
        permissionMode: 'read-only',
        cwd: pipeline.cwd,
        workspaceMode: 'shared',
        status: adapter.executionMode === 'host-delegated' ? 'waiting_host' : 'running',
        userPrompt: params.humanMessage,
        compiledPrompt: compiled.compiledPrompt,
        injectedSkills: compiled.resolvedSkills,
        injectedMcpHints: compiled.resolvedMcpHints,
        createdAt: now,
        updatedAt: now,
        metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
        displayName: assignAgentDisplayName({
          isInternalBoss: true,
          roleId: role.id,
          roleLabel: role.label,
          archetype: role.archetype,
          phase: 'plan',
          existingNames: bossExistingNames,
        }),
        harness: bossHarness,
        allowHumanChat: bossAllowHumanChat,
        isInternalBoss: true,
      };
      if (!pipeline.agentIds.includes(agent.id)) pipeline.agentIds.push(agent.id);
      pipeline.updatedAt = now;
      this.store.savePipeline(pipeline);
      this.store.saveAgent(agent);
      boss.bossAgentId = agent.id;
      boss.roleId = role.id;
      boss.model = role.modelConfig.model;
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'run_started',
        title: `启动内部主 Agent ${role.label}`,
        text: `只读多轮需求沟通 | 模型=${role.modelConfig.model}`,
      });
      // 若 agent 文件丢失但历史 bossSessionId 仍在，同样优先复用历史会话实现 --resume
      const initialResumeSessionId = adapter.capabilities.resume
        ? boss.bossSessionId
        : undefined;
      this.launchAdapterTurn(
        agent,
        role,
        compiled.compiledPrompt,
        initialResumeSessionId,
      );
    } else {
      agent.status = 'running';
      agent.finishedAt = undefined;
      agent.error = undefined;
      agent.summary = undefined;
      agent.roleId = role.id;
      agent.roleLabel = role.label;
      agent.model = role.modelConfig.model;
      agent.costTier = role.modelConfig.costTier;
      agent.adapter = adapter.id;
      agent.executionMode = adapter.executionMode;
      agent.permissionMode = 'read-only';
      agent.userPrompt = params.humanMessage;
      agent.compiledPrompt = compiled.compiledPrompt;
      agent.injectedSkills = compiled.resolvedSkills;
      agent.injectedMcpHints = compiled.resolvedMcpHints;
      agent.updatedAt = now;
      // v1.1.0：兼容历史 boss-state.json 中的 bossAgentId（补齐内部主 Agent 标记与拟人化名）
      agent.isInternalBoss = true;
      if (!agent.displayName || !agent.displayName.trim()) {
        agent.displayName = fallbackDisplayNameForAgent(
          { ...agent, isInternalBoss: true },
          bossExistingNames,
        );
      }
      if (!agent.harness || !agent.harness.trim()) {
        agent.harness = bossHarness;
      }
      if (agent.allowHumanChat === undefined) {
        agent.allowHumanChat = bossAllowHumanChat;
      }
      this.store.saveAgent(agent);
      boss.roleId = role.id;
      boss.model = role.modelConfig.model;
      const supportsResume = adapter.capabilities.resume;
      const resumeSessionId = supportsResume
        ? (agent.sessionId ?? boss.bossSessionId)
        : undefined;
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'status_changed',
        title: resumeSessionId ? '内部主 Agent 无损续跑' : '内部主 Agent 新一轮对话',
        text: resumeSessionId
          ? `沿用会话 ${resumeSessionId.slice(0, 24)} 继续多轮需求澄清`
          : '适配器不支持无损续跑，开启新一轮对话',
      });
      this.launchAdapterTurn(agent, role, compiled.compiledPrompt, resumeSessionId);
    }

    const agentId = agent.id;
    const status = await this.waitForAgentTerminal(agentId);
    const finished = this.store.getAgent(agentId);
    const replyText = this.extractAgentReply(
      agentId,
      now,
      finished?.summary,
    );
    return {
      agentId,
      status,
      replyText,
      sessionId: finished?.sessionId,
      error: finished?.error,
      model: role.modelConfig.model,
    };
  }

  /**
   * 双模式无干扰 · 内部主 Agent（Boss Agent）多轮持久对话入口：
   * 立即校验并持久化人类消息，后台启动只读 Boss 子 Agent（复用 bossSessionId --resume 持久记忆）后马上返回；
   * 回复完成后自动沉淀 boss-memory.md，并解析派单指令（自动触发自治闭环）或升级主 AI 终审。
   */
  async startOrChatBoss(input: {
    pipelineId?: string;
    cwd?: string;
    title?: string;
    message: string;
    roleId?: string;
    profileId?: RatioProfileId;
    conversationId?: string;
    conversationTitle?: string;
    autoDispatch?: boolean;
  }): Promise<{
    pipelineId: string;
    boss: BossSessionState;
    snapshot: WorkbenchSnapshot;
  }> {
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message) throw new Error('消息内容不能为空');

    // v1.1.0：内部主 Agent 人工直聊权限强校验（与 sendMessage 统一错误）
    const entryBossRole = this.pickBossRole(input.roleId);
    if (entryBossRole?.allowHumanChat === false) {
      throw new Error(HUMAN_CHAT_DISABLED_REASON);
    }

    let pipeline: PipelineRecord;
    const requestedPipelineId =
      typeof input.pipelineId === 'string' ? input.pipelineId.trim() : '';
    if (requestedPipelineId) {
      pipeline = this.requirePipeline(requestedPipelineId);
      if (input.conversationId) {
        this.assertPipelineAccess(pipeline, input.conversationId);
      }
    } else {
      const cwd =
        typeof input.cwd === 'string' && input.cwd.trim()
          ? input.cwd.trim()
          : process.cwd();
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(cwd).isDirectory();
      } catch {
        throw new Error(`工作目录不存在: ${cwd}`);
      }
      if (!isDirectory) throw new Error(`工作目录必须是目录: ${cwd}`);
      pipeline = this.createPipeline({
        title: input.title?.trim() || message.slice(0, 48),
        cwd,
        profileId: input.profileId,
        ...(input.conversationId
          ? {
              hostKind: this.defaultHostKind,
              conversationId: input.conversationId,
              conversationTitle: input.conversationTitle,
            }
          : { hostKind: 'external-manager' }),
      });
    }

    const pipelineId = pipeline.id;
    let boss = this.store.loadBossState(pipelineId);
    if (!boss || boss.pipelineId !== pipelineId) {
      const role = this.pickBossRole(input.roleId);
      boss = {
        pipelineId,
        roleId: role?.id ?? (input.roleId?.trim() || 'reviewer-deepseek'),
        model: role?.modelConfig.model ?? '',
        status: 'idle',
        messages: [],
        updatedAt: new Date().toISOString(),
      };
    } else if (
      input.roleId &&
      input.roleId.trim() &&
      input.roleId.trim() !== boss.roleId
    ) {
      const role = this.pickBossRole(input.roleId);
      if (role) {
        boss.roleId = role.id;
        boss.model = role.modelConfig.model;
      }
    }
    const effectiveBossRole = this.pickBossRole(boss.roleId);
    if (effectiveBossRole?.allowHumanChat === false) {
      throw new Error(HUMAN_CHAT_DISABLED_REASON);
    }
    if (boss.status === 'thinking') {
      throw new Error('内部主 Agent 正在思考上一条消息，请等待其回复后再发送下一条。');
    }

    const now = new Date().toISOString();
    boss.messages.push({
      id: this.nextBossMessageId(),
      from: 'human',
      text: message,
      ts: now,
    });
    boss.status = 'thinking';
    boss.escalateReason = undefined;
    boss.updatedAt = now;
    this.store.saveBossState(pipelineId, boss);
    this.broadcastChange(pipelineId);

    // 后台非阻塞运行只读 Boss 子 Agent，MCP 调用立即返回而不触发超时
    void this.runBossChatTurn(pipelineId, message, input.autoDispatch);

    const snapshot = await this.getSnapshot(
      pipelineId,
      0,
      pipeline.hostConversationId,
    );
    const latestBoss = this.store.loadBossState(pipelineId) ?? boss;
    return { pipelineId, boss: latestBoss, snapshot };
  }

  /** 后台处理一轮 Boss 回复：追加消息、沉淀记忆、自动派单或升级主 AI 终审 */
  private async runBossChatTurn(
    pipelineId: string,
    humanMessage: string,
    autoDispatch?: boolean,
  ): Promise<void> {
    try {
      const pipeline = this.store.getPipeline(pipelineId);
      if (!pipeline) throw new Error(`未找到流水线: ${pipelineId}`);
      const bossAtStart = this.store.loadBossState(pipelineId);
      if (!bossAtStart) throw new Error(`未找到内部主 Agent 会话状态: ${pipelineId}`);

      const outcome = await this.runBossTurn({
        pipeline,
        bossState: bossAtStart,
        humanMessage,
      });

      const latestPipeline = this.store.getPipeline(pipelineId) ?? pipeline;
      const boss = this.store.loadBossState(pipelineId) ?? bossAtStart;
      const ts = new Date().toISOString();
      const replyText =
        outcome.replyText.trim() ||
        (outcome.status === 'completed'
          ? '（内部主 Agent 未返回文本）'
          : `内部主 Agent 执行失败：${outcome.error ?? outcome.status}`);
      const parsed = parseBossDirectives(outcome.replyText);
      const shouldAutoDispatch =
        Boolean(parsed.dispatchSpec) && autoDispatch !== false;

      boss.messages.push({
        id: this.nextBossMessageId(),
        from: 'boss',
        text: replyText,
        ts,
        ...(shouldAutoDispatch ? { dispatched: true } : {}),
        ...(parsed.escalateReason && !shouldAutoDispatch
          ? { escalatedToHost: true }
          : {}),
      });
      if (outcome.sessionId) boss.bossSessionId = outcome.sessionId;
      if (outcome.agentId) boss.bossAgentId = outcome.agentId;
      if (outcome.model) boss.model = outcome.model;

      if (shouldAutoDispatch && parsed.dispatchSpec) {
        boss.status = 'running_loop';
        boss.escalateReason = undefined;
        boss.messages.push({
          id: this.nextBossMessageId(),
          from: 'system',
          text: `内部主 Agent 已下达派单指令，自动启动自治闭环：${parsed.dispatchSpec.title ?? parsed.dispatchSpec.prompt.slice(0, 60)}`,
          ts,
        });
        boss.updatedAt = ts;
        this.refreshBossMemory(latestPipeline, boss, parsed.memorySummary);
        this.store.saveBossState(pipelineId, boss);
        this.broadcastChange(pipelineId);
        this.startBossAutonomousLoopBackground(pipelineId, {
          prompt: parsed.dispatchSpec.prompt,
          ...(parsed.dispatchSpec.title
            ? { title: parsed.dispatchSpec.title }
            : {}),
          ...(parsed.dispatchSpec.gateCommands
            ? { gateCommands: parsed.dispatchSpec.gateCommands }
            : {}),
          enableAutoReview: parsed.dispatchSpec.enableAutoReview ?? true,
        });
        return;
      }

      if (parsed.escalateReason) {
        boss.status = 'needs_host_review';
        boss.escalateReason = parsed.escalateReason;
        boss.updatedAt = ts;
        this.refreshBossMemory(latestPipeline, boss, parsed.memorySummary);
        this.store.saveBossState(pipelineId, boss);
        this.broadcastChange(pipelineId);
        return;
      }

      if (parsed.dispatchSpec && autoDispatch === false) {
        boss.messages.push({
          id: this.nextBossMessageId(),
          from: 'system',
          text: '检测到内部主 Agent 已给出派单方案；自动派单已关闭，等待人类确认后点击「确认方案并派单执行」。',
          ts,
        });
      }
      boss.status = 'idle';
      boss.updatedAt = ts;
      this.refreshBossMemory(latestPipeline, boss, parsed.memorySummary);
      this.store.saveBossState(pipelineId, boss);
      this.broadcastChange(pipelineId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const pipeline = this.store.getPipeline(pipelineId);
        const boss = this.store.loadBossState(pipelineId);
        if (boss) {
          const ts = new Date().toISOString();
          boss.messages.push({
            id: this.nextBossMessageId(),
            from: 'system',
            text: `内部主 Agent 处理失败：${message}`,
            ts,
          });
          boss.status = 'idle';
          boss.updatedAt = ts;
          if (pipeline) this.refreshBossMemory(pipeline, boss);
          this.store.saveBossState(pipelineId, boss);
          this.broadcastChange(pipelineId);
        }
        if (pipeline) {
          this.emitEvent(pipelineId, boss?.bossAgentId ?? 'system', {
            kind: 'error',
            title: '内部主 Agent 对话失败',
            text: message,
          });
        }
      } catch {
        // 兜底：后台失败不再抛出未处理异常
      }
    }
  }

  /** 人类在 Boss 对话框点击「确认方案并派单执行」：立即把状态切为 running_loop 并后台跑自治闭环 */
  dispatchBossLoop(input: {
    pipelineId: string;
    prompt?: string;
    gateCommands?: Array<{ name: string; command: string }>;
    enableAutoReview?: boolean;
    conversationId?: string;
  }): { pipelineId: string; boss: BossSessionState } {
    const requestedPipelineId =
      typeof input.pipelineId === 'string' ? input.pipelineId.trim() : '';
    if (!requestedPipelineId) throw new Error('pipelineId 不能为空');
    const pipeline = this.requirePipeline(requestedPipelineId);
    if (input.conversationId) {
      this.assertPipelineAccess(pipeline, input.conversationId);
    }
    let boss = this.store.loadBossState(pipeline.id);
    if (!boss || boss.pipelineId !== pipeline.id) {
      const role = this.pickBossRole(undefined);
      boss = {
        pipelineId: pipeline.id,
        roleId: role?.id ?? 'reviewer-deepseek',
        model: role?.modelConfig.model ?? '',
        status: 'idle',
        updatedAt: new Date().toISOString(),
        messages: [],
      };
    }
    // v1.1.0：内部主 Agent 人工直聊权限强校验（与 sendMessage / startOrChatBoss 统一错误）
    const bossRole = this.pickBossRole(boss.roleId);
    if (bossRole?.allowHumanChat === false) {
      throw new Error(HUMAN_CHAT_DISABLED_REASON);
    }
    if (boss.status === 'thinking' || boss.status === 'running_loop') {
      throw new Error('内部主 Agent 正在思考或自治闭环正在执行，请等待完成后再派单。');
    }

    const lastBossMessage = [...boss.messages]
      .reverse()
      .find((message) => message.from === 'boss');
    const parsedLast = lastBossMessage
      ? parseBossDirectives(lastBossMessage.text)
      : {};
    const explicitPrompt =
      typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const prompt =
      explicitPrompt || this.buildBossDispatchPrompt(pipeline.id, boss);
    const fallbackGates =
      input.gateCommands && input.gateCommands.length > 0
        ? input.gateCommands
        : parsedLast.dispatchSpec?.gateCommands;
    const cleanedGates = normalizeAutonomousGates({ gateCommands: fallbackGates });
    const enableAutoReview =
      input.enableAutoReview ??
      parsedLast.dispatchSpec?.enableAutoReview ??
      true;

    const ts = new Date().toISOString();
    boss.status = 'running_loop';
    boss.escalateReason = undefined;
    if (pipeline.origin !== 'internal_boss') {
      pipeline.origin = 'internal_boss';
      pipeline.updatedAt = ts;
      this.store.savePipeline(pipeline);
    }
    boss.messages.push({
      id: this.nextBossMessageId(),
      from: 'system',
      text: '人类已确认方案，启动「执行 → 门禁 → 审核」自治闭环。',
      ts,
    });
    boss.updatedAt = ts;
    this.store.saveBossState(pipeline.id, boss);
    this.broadcastChange(pipeline.id);

    this.startBossAutonomousLoopBackground(pipeline.id, {
      prompt,
      ...(cleanedGates.length > 0 ? { gateCommands: cleanedGates } : {}),
      enableAutoReview,
    });
    return { pipelineId: pipeline.id, boss };
  }

  /** 未显式传 prompt 时，从 boss-memory.md + 最近 Boss/人类消息拼接任务说明 */
  private buildBossDispatchPrompt(
    pipelineId: string,
    boss: BossSessionState,
  ): string {
    const memory = this.store.readBossMemory(pipelineId)?.trim() ?? '';
    const recentMessages = boss.messages
      .filter((message) => message.from !== 'system')
      .slice(-8)
      .map((message) => {
        const label = message.from === 'human' ? '人类' : '内部主 Agent';
        const text = message.text.trim();
        const clipped =
          text.length > 800 ? `${text.slice(0, 800)}...(已截断)` : text;
        return `[${label}] ${clipped}`;
      });
    const parts: string[] = [];
    if (memory) {
      parts.push(`# 内部主 Agent 需求与进展记忆\n\n${memory.slice(0, 2000)}`);
    }
    if (recentMessages.length > 0) {
      parts.push(`# 最近对话要点\n\n${recentMessages.join('\n')}`);
    }
    return (
      parts.join('\n\n').trim() ||
      '请按照内部主 Agent 已确认的方案执行任务，并在完成后汇报改动清单。'
    );
  }

  /** 后台启动内部主 Agent 触发的自治闭环，完成后把闭环摘要回流到 boss.messages / boss-memory.md 并转 needs_host_review */
  private startBossAutonomousLoopBackground(
    pipelineId: string,
    options: {
      prompt: string;
      title?: string;
      gateCommands?: Array<{ name: string; command: string }>;
      enableAutoReview?: boolean;
    },
  ): void {
    void (async () => {
      try {
        const loopResult = await this.runAutonomousLoop({
          pipelineId,
          prompt: options.prompt,
          ...(options.title ? { title: options.title } : {}),
          ...(options.gateCommands
            ? { gateCommands: options.gateCommands }
            : {}),
          ...(options.enableAutoReview !== undefined
            ? { enableAutoReview: options.enableAutoReview }
            : {}),
        });
        const completion = this.autonomousLoopCompletions.get(loopResult);
        if (completion) await completion;
        this.finalizeBossAfterLoop(pipelineId, loopResult);
      } catch (err) {
        this.handleBossLoopFailure(pipelineId, err);
      }
    })();
  }

  private finalizeBossAfterLoop(
    pipelineId: string,
    loopResult: AutonomousLoopResult,
  ): void {
    try {
      const pipeline = this.store.getPipeline(pipelineId);
      const boss = this.store.loadBossState(pipelineId);
      if (!pipeline || !boss) return;
      const ts = new Date().toISOString();
      const summaryParts: string[] = [`流水线状态=${pipeline.status}`];
      const lastGate = pipeline.gates[pipeline.gates.length - 1];
      if (lastGate) {
        summaryParts.push(
          `最近门禁 [${lastGate.name}] ${lastGate.passed ? 'PASS' : 'FAIL'}(exit=${lastGate.exitCode})`,
        );
      }
      if (loopResult.reviewEnabled !== undefined) {
        summaryParts.push(`自动审核=${loopResult.reviewEnabled ? '开启' : '关闭'}`);
      }
      if (loopResult.reviewRoundsUsed !== undefined) {
        summaryParts.push(`审核轮数=${loopResult.reviewRoundsUsed}`);
      }
      if (loopResult.reviewPassed !== undefined) {
        summaryParts.push(`审核通过=${loopResult.reviewPassed ? '是' : '否'}`);
      }
      if (loopResult.waitingHostReview) {
        summaryParts.push('审核角色为 host-delegated，已移交宿主审阅');
      }
      if (loopResult.reviewVerdictSummary) {
        summaryParts.push(`审核结论=${loopResult.reviewVerdictSummary}`);
      }
      const agents = this.store.listAgents(pipelineId);
      const latestAgent = agents[agents.length - 1];
      const latestNote = latestAgent?.summary?.trim();
      if (latestNote) {
        summaryParts.push(`最新子 Agent 结论=${latestNote.slice(0, 400)}`);
      }
      const loopSummary = summaryParts.join('；');
      boss.messages.push({
        id: this.nextBossMessageId(),
        from: 'system',
        text: `自治闭环已完成：${loopSummary}`,
        ts,
      });
      boss.status = 'needs_host_review';
      boss.escalateReason = '内部执行→门禁→审核已完成，请主 AI 做最终关键审核';
      boss.updatedAt = ts;
      this.refreshBossMemory(pipeline, boss);
      this.store.saveBossState(pipelineId, boss);
      this.broadcastChange(pipelineId);
    } catch {
      // 回流状态落盘失败不影响闭环结果
    }
  }

  private handleBossLoopFailure(pipelineId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    try {
      const pipeline = this.store.getPipeline(pipelineId);
      const boss = this.store.loadBossState(pipelineId);
      const ts = new Date().toISOString();
      if (boss) {
        boss.messages.push({
          id: this.nextBossMessageId(),
          from: 'system',
          text: `自治闭环启动失败：${message}`,
          ts,
        });
        boss.status = 'needs_host_review';
        boss.escalateReason = `自治闭环启动失败：${message}，请主 AI/人工介入`;
        boss.updatedAt = ts;
        if (pipeline) this.refreshBossMemory(pipeline, boss);
        this.store.saveBossState(pipelineId, boss);
        this.broadcastChange(pipelineId);
      }
      if (pipeline) {
        this.emitEvent(pipelineId, boss?.bossAgentId ?? 'system', {
          kind: 'error',
          title: '内部主 Agent 派单执行自治闭环失败',
          text: message,
        });
      }
    } catch {
      // 兜底：后台失败不再抛出未处理异常
    }
  }

  /** 将本次需求摘要与最新对话要点写入 runs/<pipelineId>/boss-memory.md 并记录 pipeline.bossMemoryPath */
  private refreshBossMemory(
    pipeline: PipelineRecord,
    boss: BossSessionState,
    newSummary?: string,
  ): void {
    try {
      const existing =
        this.store.readBossMemory(pipeline.id) ?? boss.memoryMarkdown ?? '';
      const previousSummary = extractBossMemorySummary(existing);
      const summary =
        (newSummary && newSummary.trim()) || previousSummary || '';
      const ts = new Date().toISOString();
      const recent = boss.messages.slice(-12).map((message) => {
        const label =
          message.from === 'human'
            ? '人类'
            : message.from === 'boss'
              ? '内部主 Agent'
              : '系统';
        const compact = message.text.replace(/\s+/g, ' ').trim();
        const clipped =
          compact.length > 300
            ? `${compact.slice(0, 300)}...(已截断)`
            : compact;
        return `- [${label}] ${clipped}`;
      });
      const lines: string[] = [
        '# 内部主 Agent 需求与进展记忆',
        '',
        `- 流水线：${pipeline.id}（${pipeline.title}）`,
        `- 更新时间：${ts}`,
        '',
        '## 需求与进展摘要',
        '',
        summary ? summary.slice(0, 2000) : '（暂无摘要）',
        '',
        '## 最新对话要点',
        '',
        ...(recent.length > 0 ? recent : ['- （暂无对话）']),
        '',
      ];
      const markdown = lines.join('\n');
      const memoryPath = this.store.writeBossMemory(pipeline.id, markdown);
      pipeline.bossMemoryPath = memoryPath;
      pipeline.updatedAt = ts;
      this.store.savePipeline(pipeline);
      boss.memoryMarkdown = markdown;
    } catch {
      // 记忆落盘失败不阻断对话主流程
    }
  }

  /** 等待指定子 Agent 进入终态（completed / failed / paused / aborted） */
  private waitForAgentTerminal(agentId: string): Promise<AgentRunStatus> {
    const current = this.store.getAgent(agentId);
    if (current && isTerminalAgentStatus(current.status)) {
      return Promise.resolve(current.status);
    }

    return new Promise<AgentRunStatus>((resolve) => {
      let settled = false;
      const finish = (status: AgentRunStatus) => {
        if (settled) return;
        settled = true;
        this.events.off('event', onEvent);
        resolve(status);
      };
      const check = () => {
        const agent = this.store.getAgent(agentId);
        if (agent && isTerminalAgentStatus(agent.status)) {
          finish(agent.status);
        }
      };
      const onEvent = (ev: AgentEvent) => {
        if (ev.agentId === agentId) check();
      };
      this.events.on('event', onEvent);
      // 防止监听注册前子 Agent 已瞬间完成导致永久等待
      check();
    });
  }

  private launchAdapterTurn(
    agent: AgentRunRecord,
    role: RoleSpec,
    prompt: string,
    resumeSessionId: string | undefined,
  ): void {
    launchAgentTurn(
      this.agentExecutorContext(),
      agent,
      role,
      prompt,
      resumeSessionId,
    );
  }

  private drainInboxAndResume(agentId: string, fallbackPrompt?: string): void {
    drainInboxAndResumeWithContext(
      this.agentExecutorContext(),
      agentId,
      fallbackPrompt,
    );
  }

  private emitEvent(
    pipelineId: string,
    agentId: string,
    partial: Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>,
  ): AgentEvent {
    const ev = this.store.appendEvent({
      ...partial,
      pipelineId,
      agentId,
      ts: new Date().toISOString(),
    });
    this.events.emit('event', ev);
    this.broadcastChange(pipelineId);
    return ev;
  }

  private broadcastChange(pipelineId?: string): void {
    this.events.emit('change', { pipelineId, ts: Date.now() });
  }

  /** v2.1.0：公开广播一次轻量变更事件（供 MCP workbench_open 静默推送切换，在线看板即时刷新，不重复弹窗） */
  notifyWorkbenchChange(pipelineId?: string): void {
    this.broadcastChange(pipelineId);
  }

  private requirePipeline(id: string): PipelineRecord {
    const p = this.store.getPipeline(id);
    if (!p) throw new Error(`未找到流水线: ${id}`);
    return p;
  }

  /** P0-2 严格会话归属校验：跨会话访问/操作流水线一律拒绝 */
  private assertPipelineAccess(
    pipeline: PipelineRecord,
    conversationId?: string,
  ): void {
    if (!conversationId || !pipeline.hostConversationId) return;
    if (pipeline.hostConversationId !== conversationId) {
      throw new Error(
        `越权访问：流水线不属于当前会话（pipelineId=${pipeline.id}, conversationId=${conversationId}）`,
      );
    }
  }

  private requireAgent(id: string): AgentRunRecord {
    const a = this.store.getAgent(id);
    if (!a) throw new Error(`未找到子 Agent: ${id}`);
    return a;
  }
}

export function createDefaultAdapterRegistry(): AdapterRegistry {
  const reg = new AdapterRegistry();
  reg.register(new ReasonixAdapter());
  reg.register(new CodexAdapter());
  reg.register(new DshAdapter());
  reg.register(new HostDelegatedAdapter());
  reg.register(new OpenAICompatAdapter());
  return reg;
}
