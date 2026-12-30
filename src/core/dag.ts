import type {
  AgentRunRecord,
  AgentRunStatus,
  BossSessionState,
  CanonicalEdgeKind,
  CanonicalNodeStatus,
  DagEdge,
  DagEdgeKind,
  DagNode,
  GateKind,
  PipelineGraph,
  PipelinePhase,
  PipelineRecord,
  RoleSpec,
} from '../shared/types.js';
import {
  CANONICAL_EDGE_META,
  inferGateKind,
  normalizeNodeStatus,
} from '../shared/types.js';
import { isUuidLike } from './host-probe.js';
import {
  ROLE_NAME_POOLS,
  fallbackDisplayNameForAgent,
  normalizeHarnessLabel,
} from './naming.js';

/* ------------------ v1.2.0 动态 DAG 构建引擎（固定 4 类节点 + 100% 真实关系连线，0 猜测，纯函数） ------------------ */
/*
 * 设计契约：
 * 1. 节点类型严格固定 4 类：external_host / internal_boss / agent / gate；
 *    external_host 始终存在；internal_boss 仅在真正激活内部主 Agent 时生成（三层模式：
 *    存在真实 Boss Agent / bossState 有真实对话消息 / 有显式上报到 boss:internal 的失败记录）；
 *    v2.2.1 起，外部主直派且未激活内部主时（两层模式）绝不再生成「0 Token · 待激活」的
 *    boss:internal 占位节点，顶层子 Agent 与门禁直接由 host:external 连出；
 *    彻底不再创建 report_boss / report_host / completed 假节点。
 * 2. 所有连线 100% 来自真实关系声明（attempt 重试链 / parentAgentId(s) / parentNodeIds /
 *    taskPattern / taskGroup / gate.targetAgentIds / reportedTo / pendingHostReport），
 *    彻底删除基于时间窗口的并行猜测、按时间猜前驱、猜 review/repair/门禁挂载等启发式推断。
 * 3. 进程状态（canonicalStatus）与业务结论（reviewVerdict / gatePassed）严格分离：
 *    门禁跑完不管 exit 0/1 进程状态都是 completed，通过/失败由 gatePassed 表达；
 *    审核子 Agent 跑完进程状态 completed/failed，通过/打回由 reviewVerdict 表达。
 */

const PHASE_LABELS: Record<PipelinePhase, string> = {
  plan: '规划',
  implement: '实现',
  repair: '修复',
  test: '测试',
  review: '评审',
};

const HOST_NODE_ID = 'host:external';
const BOSS_NODE_ID = 'boss:internal';

interface GateHistoryLike {
  id: string;
  command: string;
  /** v2.2.0：门禁分层（历史记录可能缺省，缺省时按命令推断） */
  kind?: GateKind;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  outputSnippet?: string;
  /** v1.3.0：完整门禁输出尾日志（优先来自 pipeline.gates 的真实 outputTail） */
  outputTail?: string;
  parentNodeIds?: string[];
  targetAgentIds?: string[];
  ts: string;
}

const AGENT_STATUS_MAP: Record<AgentRunStatus, DagNode['status']> = {
  queued: 'idle',
  running: 'running',
  waiting_host: 'waiting_host',
  paused: 'paused',
  completed: 'completed',
  failed: 'failed',
  aborted: 'failed',
};

const BOSS_STATUS_MAP: Record<BossSessionState['status'], DagNode['status']> = {
  idle: 'idle',
  thinking: 'running',
  running_loop: 'running',
  needs_host_review: 'completed',
  completed: 'completed',
};

function createdMsOf(agent: AgentRunRecord): number {
  const ms = Date.parse(agent.createdAt ?? '');
  return Number.isFinite(ms) ? ms : 0;
}

function hostTitle(hostKind: string): string {
  const kind = (hostKind ?? '').trim().toLowerCase();
  if (kind === 'codex') return 'Codex 主会话';
  if (kind === 'antigravity') return 'Antigravity 主会话';
  if (kind === 'external-manager') return '外部主 Agent';
  return '宿主主会话';
}

/** 外部宿主 harness 展示名（Antigravity / Codex / 其他宿主） */
function hostHarnessLabel(hostKind: string): string {
  const kind = (hostKind ?? '').trim().toLowerCase();
  if (kind.includes('codex')) return 'Codex';
  if (kind.includes('antigravity')) return 'Antigravity';
  if (kind === 'external-manager') return '外部主 Agent';
  return (hostKind ?? '').trim() || '宿主内置';
}

/** 内部主 Agent（项目经理）默认拟人名：项目经理-Max */
function defaultBossDisplayName(): string {
  const pool = ROLE_NAME_POOLS.boss;
  return `${pool.prefix}-${pool.names[0]}`;
}

/** 解析外部主会话展示标题：真实动态标题优先（且不能是 UUID / 占位），否则优雅兜底 */
function resolveHostNodeTitle(
  pipeline: PipelineRecord,
  explicitTitle?: string,
): string {
  const candidates = [
    typeof explicitTitle === 'string' ? explicitTitle.trim() : '',
    typeof pipeline.hostConversationTitle === 'string'
      ? pipeline.hostConversationTitle.trim()
      : '',
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isUuidLike(candidate)) continue;
    if (
      candidate.toLowerCase() === 'untitled' ||
      candidate === '未命名' ||
      candidate === '未命名会话'
    ) {
      continue;
    }
    return candidate;
  }
  return hostTitle(pipeline.hostKind);
}

/** 禁止人工直聊的统一原因文案（前后端/HTTP/MCP 共享） */
export const HUMAN_CHAT_DISABLED_REASON = '当前角色已配置为禁止人工直聊';

export interface BuildPipelineDagOptions {
  /** 角色配置：用于补齐老节点 harness / allowHumanChat 快照 */
  roles?: RoleSpec[];
  /** 适配器元数据：用于补齐 harness 展示名 */
  adapters?: Array<{ id: string; displayName?: string; harness?: string }>;
  /** 已解析的宿主会话真实标题（优先于 pipeline.hostConversationTitle） */
  hostConversationTitle?: string;
}

function tokenSourceLabel(source?: string): string {
  switch (source) {
    case 'codex_rollout':
      return 'Codex rollout 实测';
    case 'antigravity_transcript':
      return 'Antigravity 日志估算';
    case 'mcp_baseline':
      return 'MCP 交互估算';
    case 'unlinked':
      return '未关联会话';
    default:
      return '';
  }
}

function defaultEdgeEmphasis(kind: DagEdgeKind): DagEdge['emphasis'] {
  if (kind === 'retry' || kind === 'resume') return 'retry';
  if (kind === 'gate_fail' || kind === 'review_reject') return 'danger';
  if (kind === 'gate_pass' || kind === 'review_pass' || kind === 'finish') return 'success';
  if (kind === 'report_boss' || kind === 'report_host') return 'report';
  return 'normal';
}

/**
 * 动态构建流水线 DAG 图：
 * - 固定 4 类节点：external_host（1 个）/ internal_boss（仅激活内部主 Agent 时 1 个）/ agent（N 个）/ gate（N 个）；
 * - 100% 真实关系连线（零猜测）：三层模式主干委派边（外部主 → 内部主）+ 两层直派模式（外部主 → 子 Agent / 门禁）
 *   + 重试链 + 显式父节点 + taskGroup 赛马 + 显式门禁目标；
 * - 汇报 / 失败上报 / 终审待办改为真实节点上的 reportedTo 标记 + report 回连边。
 */
export function buildPipelineDag(
  pipeline: PipelineRecord,
  agents: AgentRunRecord[],
  boss?: BossSessionState,
  options?: BuildPipelineDagOptions,
): PipelineGraph {
  const nodes: DagNode[] = [];
  const edges: DagEdge[] = [];
  const nodeIds = new Set<string>();
  const nodeById = new Map<string, DagNode>();
  const edgeKeys = new Set<string>();
  const roleById = new Map<string, RoleSpec>(
    (options?.roles ?? []).map((role) => [role.id, role]),
  );
  const adapterById = new Map<string, { id: string; displayName?: string; harness?: string }>(
    (options?.adapters ?? []).map((adapter) => [adapter.id, adapter]),
  );
  const resolveHarnessFor = (
    adapterId: string | undefined,
    role?: RoleSpec,
  ): string | undefined => {
    const adapter = adapterId ? adapterById.get(adapterId) : undefined;
    const harness = adapter?.harness?.trim();
    if (harness) return harness;
    const resolvedId = adapterId || role?.modelConfig.adapter;
    if (!resolvedId) return undefined;
    return normalizeHarnessLabel(
      resolvedId,
      adapter?.displayName,
      pipeline.hostKind,
    );
  };

  const registerNode = (node: DagNode): void => {
    nodes.push(node);
    nodeIds.add(node.id);
    nodeById.set(node.id, node);
  };

  const addEdge = (
    from: string,
    to: string,
    kind: DagEdgeKind,
    options?: {
      canonicalKind?: CanonicalEdgeKind;
      labelHint?: string;
      emphasis?: DagEdge['emphasis'];
    },
  ): void => {
    if (!from || !to || from === to) return;
    if (!nodeIds.has(from) || !nodeIds.has(to)) return;
    const id = `e:${from}->${to}:${kind}`;
    if (edgeKeys.has(id)) return;
    edgeKeys.add(id);
    const canonicalKind =
      options?.canonicalKind ?? 'assign';
    const isGateTarget = to.startsWith('gate:');
    edges.push({
      id,
      from,
      to,
      kind,
      canonicalKind,
      // v2.2.0：指向门禁节点的连线统一标注「验证」，避免与 AI 角色间「交接」混淆；
      // 其余边仍严格取自唯一连线枚举元数据，禁止生成任意随意文案。
      label: isGateTarget
        ? '验证'
        : CANONICAL_EDGE_META[canonicalKind].label,
      emphasis: options?.emphasis ?? defaultEdgeEmphasis(kind),
    });
  };

  const sortedAgents = [...agents].sort((a, b) => {
    const diff = createdMsOf(a) - createdMsOf(b);
    if (diff !== 0) return diff;
    return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
  });
  const agentById = new Map(sortedAgents.map((agent) => [agent.id, agent]));

  /* ---------- 0. 任务拓扑辅助：赛马分组 + Boss 自身识别 ---------- */
  const taskGroupCounts = new Map<string, number>();
  for (const agent of sortedAgents) {
    const group = agent.taskGroup?.trim();
    if (!group) continue;
    taskGroupCounts.set(group, (taskGroupCounts.get(group) ?? 0) + 1);
  }
  const sharesTaskGroup = (agent: AgentRunRecord): boolean => {
    const group = agent.taskGroup?.trim();
    return Boolean(group && (taskGroupCounts.get(group) ?? 0) > 1);
  };

  const isBossSelfAgent = (agent: AgentRunRecord): boolean =>
    agent.isInternalBoss === true ||
    (Boolean(boss?.bossAgentId) && agent.id === boss?.bossAgentId);
  const bossAgent =
    (boss?.bossAgentId ? agentById.get(boss.bossAgentId) : undefined) ??
    sortedAgents.find(isBossSelfAgent);
  // v2.2.1：是否存在显式上报到 boss:internal 的失败记录（决定是否判定为已激活的内部主三层模式）
  const hasExplicitBossReport =
    sortedAgents.some((agent) => agent.reportedTo === 'internal_boss') ||
    Boolean(
      pipeline.pendingHostReport?.agentId &&
        bossAgent &&
        pipeline.pendingHostReport.agentId === bossAgent.id,
    );
  // v2.2.1：是否真正激活了内部主 Agent（三层模式）：
  // 流水线里存在真实启动的 Boss Agent、或 bossState 中有真实对话消息、或有显式上报到 boss:internal 的失败记录。
  // 未激活时（外部主直派两层模式）绝不生成「0 Token · 待激活」的 boss:internal 占位节点。
  const hasRealInternalBoss = Boolean(
    bossAgent ||
      (boss && boss.messages && boss.messages.length > 0) ||
      hasExplicitBossReport,
  );
  // boss 自身已合并进 internal_boss 节点，不再重复注册为 agent 节点
  const childAgents = sortedAgents.filter((agent) => !isBossSelfAgent(agent));

  /* ---------- 1. 入口节点：host:external（固定 1 个，始终存在） ---------- */
  const hostTokens =
    (pipeline.primaryHostMetrics?.inputTokens ?? 0) +
    (pipeline.primaryHostMetrics?.outputTokens ?? 0);
  const sessionTotalTokens =
    typeof pipeline.primaryHostSessionTotalTokens === 'number' &&
    pipeline.primaryHostSessionTotalTokens > 0
      ? pipeline.primaryHostSessionTotalTokens
      : undefined;
  const sourceLabel = tokenSourceLabel(pipeline.primaryHostTokenSource);
  const hostSubtitleParts: string[] = [];
  if (hostTokens > 0) hostSubtitleParts.push(`主会话 Token：${hostTokens}`);
  if (sessionTotalTokens !== undefined) {
    hostSubtitleParts.push(`全会话参考 Token：${sessionTotalTokens}`);
  }
  if (sourceLabel) hostSubtitleParts.push(sourceLabel);
  const hostNodeTitle = resolveHostNodeTitle(pipeline, options?.hostConversationTitle);
  const hostHarness = hostHarnessLabel(pipeline.hostKind);
  // v2.4.1：活跃流水线尚未派发任何子 Agent（或全部子 Agent 尚未开始）时，
  // 外部主节点正在思考 / 规划，应显示「执行中」而非「未开始」；结束 / 归档后保持「执行结束」。
  const childrenNotStarted = childAgents.every(
    (agent) =>
      normalizeNodeStatus(AGENT_STATUS_MAP[agent.status] ?? 'idle') === 'pending',
  );
  const hostNodeStatus: DagNode['status'] =
    pipeline.status === 'active' && childrenNotStarted ? 'running' : 'completed';
  registerNode({
    id: HOST_NODE_ID,
    kind: 'external_host',
    title: hostNodeTitle,
    ...(hostSubtitleParts.length > 0
      ? { subtitle: hostSubtitleParts.join(' · ') }
      : { subtitle: '主会话（尚未记录消耗）' }),
    status: hostNodeStatus,
    harness: hostHarness,
    isVirtual: true,
    ...(hostTokens > 0 ? { tokens: hostTokens } : {}),
    createdAt: pipeline.createdAt,
    meta: {
      hostKind: pipeline.hostKind || 'unknown',
      ...(pipeline.hostConversationId
        ? { hostConversationId: pipeline.hostConversationId }
        : {}),
      ...(pipeline.primaryHostTokenSource
        ? { hostTokenSource: pipeline.primaryHostTokenSource }
        : {}),
      ...(hostTokens > 0 ? { hostTokens } : {}),
    },
  });

  /* ---------- 2. 内部主 Agent 节点：boss:internal（仅真正激活内部主 Agent 时生成，否则两层直派不建占位节点） ---------- */
  if (hasRealInternalBoss) {
    const bossStatus: DagNode['status'] = boss
      ? (BOSS_STATUS_MAP[boss.status] ?? 'idle')
      : bossAgent
        ? (AGENT_STATUS_MAP[bossAgent.status] ?? 'idle')
        : 'idle';
    const bossRole = boss ? roleById.get(boss.roleId) : undefined;
    const bossDisplayName =
      (typeof bossAgent?.displayName === 'string' && bossAgent.displayName.trim()) ||
      defaultBossDisplayName();
    const bossHarness =
      (typeof bossAgent?.harness === 'string' && bossAgent.harness.trim()) ||
      resolveHarnessFor(bossAgent?.adapter, bossRole) ||
      undefined;
    const bossAllowHumanChat =
      bossAgent?.allowHumanChat ?? bossRole?.allowHumanChat ?? true;
    const bossRootAgentId =
      bossAgent?.rootAgentId ?? bossAgent?.id ?? boss?.bossAgentId ?? undefined;
    const bossMetrics = bossAgent?.metrics;
    const bossTokens = bossMetrics
      ? (bossMetrics.inputTokens ?? 0) + (bossMetrics.outputTokens ?? 0)
      : 0;
    const bossModel = boss?.model || bossAgent?.model || undefined;
    const bossSubtitle = boss
      ? `${boss.model || boss.roleId} · 状态=${boss.status}`
      : `${bossAgent?.model ?? defaultBossDisplayName()} · 状态=${bossStatus}`;
    registerNode({
      id: BOSS_NODE_ID,
      kind: 'internal_boss',
      title: bossDisplayName,
      subtitle: bossSubtitle,
      status: bossStatus,
      ...(bossModel ? { model: bossModel } : {}),
      displayName: bossDisplayName,
      ...(bossHarness ? { harness: bossHarness } : {}),
      ...(bossAgent?.actualModel ? { actualModel: bossAgent.actualModel } : {}),
      ...(bossRootAgentId ? { rootAgentId: bossRootAgentId } : {}),
      allowHumanChat: bossAllowHumanChat,
      ...(bossAllowHumanChat === false
        ? { humanChatDisabledReason: HUMAN_CHAT_DISABLED_REASON }
        : {}),
      isInternalBoss: true,
      isVirtual: false,
      ...(bossAgent ? { tokens: bossTokens } : {}),
      ...(bossMetrics && typeof bossMetrics.steps === 'number'
        ? { steps: bossMetrics.steps }
        : {}),
      createdAt: pipeline.createdAt,
      ...(boss?.status === 'completed' ? { finishedAt: boss.updatedAt } : {}),
      ...(boss && boss.messages.length > 0 && boss.messages[boss.messages.length - 1]?.text
        ? { summary: boss.messages[boss.messages.length - 1].text.slice(0, 200) }
        : {}),
      meta: {
        bossStatus: boss?.status ?? String(bossStatus),
        ...(boss ? { roleId: boss.roleId, messages: boss.messages.length } : {}),
        ...(boss?.escalateReason ? { escalateReason: boss.escalateReason } : {}),
      },
    });
  }

  // v2.2.1：仅三层模式（真正激活内部主 Agent）才存在「外部主 → 内部主」委派主干边；
  // 两层直派模式下顶层子 Agent 与门禁直接从 host:external 连出，绝不经过不存在的虚拟项目经理
  if (hasRealInternalBoss) {
    addEdge(HOST_NODE_ID, BOSS_NODE_ID, 'dispatch', {
      canonicalKind: 'delegate',
      emphasis: 'normal',
    });
  }

  /* ---------- 3. 子 Agent 节点（每个真实 agent 一个节点，排除已合并的 boss 自身） ---------- */
  const usedDisplayNames = new Set<string>();
  const agentNodeIds = new Set<string>();
  for (const agent of childAgents) {
    const metrics = agent.metrics ?? { inputTokens: 0, outputTokens: 0, steps: 0 };
    const tokens = (metrics.inputTokens ?? 0) + (metrics.outputTokens ?? 0);
    const phaseLabel = PHASE_LABELS[agent.phase] ?? agent.phase;
    const subtitleParts = [agent.model, `${phaseLabel}阶段`];
    if (agent.attempt !== undefined) {
      subtitleParts.push(
        agent.maxAttempts !== undefined
          ? `第 ${agent.attempt}/${agent.maxAttempts} 轮`
          : `第 ${agent.attempt} 轮`,
      );
    }
    const displayName = fallbackDisplayNameForAgent(agent, usedDisplayNames);
    usedDisplayNames.add(displayName);
    const role = roleById.get(agent.roleId);
    const harness = agent.harness?.trim() || resolveHarnessFor(agent.adapter, role);
    const allowHumanChat = agent.allowHumanChat ?? role?.allowHumanChat ?? true;
    registerNode({
      id: agent.id,
      kind: 'agent',
      title: agent.roleLabel,
      subtitle: subtitleParts.join(' · '),
      status: AGENT_STATUS_MAP[agent.status] ?? 'idle',
      phase: agent.phase,
      agentId: agent.id,
      model: agent.model,
      displayName,
      ...(harness ? { harness } : {}),
      ...(agent.actualModel ? { actualModel: agent.actualModel } : {}),
      rootAgentId: agent.rootAgentId || agent.id,
      allowHumanChat,
      ...(allowHumanChat === false
        ? { humanChatDisabledReason: HUMAN_CHAT_DISABLED_REASON }
        : {}),
      isInternalBoss: agent.isInternalBoss === true,
      ...(agent.taskPattern ? { taskPattern: agent.taskPattern } : {}),
      ...(agent.taskGroup?.trim() ? { taskGroup: agent.taskGroup.trim() } : {}),
      ...(agent.reviewVerdict ? { reviewVerdict: agent.reviewVerdict } : {}),
      ...(agent.reviewReason?.trim() ? { reviewReason: agent.reviewReason } : {}),
      ...(agent.reportedTo ? { reportedTo: agent.reportedTo } : {}),
      ...(agent.attempt !== undefined ? { attempt: agent.attempt } : {}),
      ...(agent.maxAttempts !== undefined ? { maxAttempts: agent.maxAttempts } : {}),
      steps: metrics.steps ?? 0,
      ...(tokens > 0 ? { tokens } : {}),
      ...(typeof metrics.durationMs === 'number'
        ? { durationMs: metrics.durationMs }
        : {}),
      ...(agent.summary ? { summary: agent.summary } : {}),
      ...(agent.failureDiagnosis
        ? { failureDiagnosis: agent.failureDiagnosis }
        : {}),
      createdAt: agent.createdAt,
      ...(agent.finishedAt ? { finishedAt: agent.finishedAt } : {}),
      meta: {
        adapter: agent.adapter,
        roleId: agent.roleId,
        costTier: agent.costTier,
        ...(agent.errorCategory ? { errorCategory: agent.errorCategory } : {}),
        ...(agent.origin ? { origin: agent.origin } : {}),
        ...(agent.reportedTo ? { reportedTo: agent.reportedTo } : {}),
      },
    });
    agentNodeIds.add(agent.id);
  }

  /* ---------- 4. 0-Token 门禁节点（来自 gateHistory；老流水线回退 gates） ---------- */
  const fullGateById = new Map(
    (pipeline.gates ?? []).map((gate) => [gate.id, gate]),
  );
  const gateEntries: GateHistoryLike[] =
    Array.isArray(pipeline.gateHistory) && pipeline.gateHistory.length > 0
      ? pipeline.gateHistory.map((entry) => {
          const fullGate = fullGateById.get(entry.id);
          const fullOutput =
            typeof fullGate?.outputTail === 'string' && fullGate.outputTail.trim()
              ? fullGate.outputTail
              : undefined;
          const fullTargets =
            fullGate?.targetAgentIds && fullGate.targetAgentIds.length > 0
              ? fullGate.targetAgentIds
              : undefined;
          return {
            ...entry,
            ...(entry.kind
              ? {}
              : fullGate?.kind
                ? { kind: fullGate.kind }
                : {}),
            ...(fullOutput
              ? { outputTail: fullOutput }
              : entry.outputSnippet
                ? { outputTail: entry.outputSnippet }
                : {}),
            ...(entry.targetAgentIds && entry.targetAgentIds.length > 0
              ? {}
              : fullTargets
                ? { targetAgentIds: [...fullTargets] }
                : {}),
          };
        })
      : (pipeline.gates ?? []).map((gate) => ({
          id: gate.id,
          command: gate.command,
          ...(gate.kind ? { kind: gate.kind } : {}),
          passed: gate.passed,
          exitCode: gate.exitCode,
          durationMs: gate.durationMs,
          outputSnippet: gate.outputTail?.slice(-200),
          ...(gate.outputTail ? { outputTail: gate.outputTail } : {}),
          ...(gate.targetAgentIds && gate.targetAgentIds.length > 0
            ? { targetAgentIds: gate.targetAgentIds }
            : {}),
          ts: gate.ts,
        }));

  for (const gate of gateEntries) {
    const command = (gate.command ?? '').trim();
    const gateKind = inferGateKind('', command, gate.kind);
    const shortCommand =
      command.length > 46 ? `${command.slice(0, 46)}…` : command || 'gate';
    registerNode({
      id: `gate:${gate.id}`,
      kind: 'gate',
      title: `0-Token 门禁 · ${shortCommand}`,
      subtitle: `${gate.passed ? '通过' : '失败'} · exit=${gate.exitCode} · ${Math.round(gate.durationMs)}ms`,
      // 门禁进程跑完无论 exit 0/1，进程状态都是「执行结束」；通过/失败由 gatePassed 结论表达
      status: 'completed',
      canonicalStatus: 'completed',
      gatePassed: gate.passed,
      gateKind,
      ...(typeof gate.outputTail === 'string' && gate.outputTail.trim()
        ? { gateOutputTail: gate.outputTail }
        : {}),
      ...(command ? { gateCommand: command } : {}),
      gateExitCode: gate.exitCode,
      gateDurationMs: gate.durationMs,
      createdAt: gate.ts,
      finishedAt: gate.ts,
      meta: {
        gateId: gate.id,
        command,
        gateKind,
        passed: gate.passed,
        exitCode: gate.exitCode,
        durationMs: gate.durationMs,
      },
    });
  }

  /* ---------- 5. 子 Agent 真实关系连线（100% 显式关系，零猜测） ---------- */
  for (const agent of childAgents) {
    if (!agentNodeIds.has(agent.id)) continue;

    // 5.1 重试链优先：attempt >= 2 且有有效前驱 → retry（重试）
    if ((agent.attempt ?? 0) >= 2) {
      const directParent = agent.parentAgentId?.trim();
      let predecessorId =
        directParent && directParent !== agent.id && nodeIds.has(directParent)
          ? directParent
          : undefined;
      if (!predecessorId) {
        const agentRoot = agent.rootAgentId || agent.id;
        const prevAttempt = childAgents.find((candidate) => {
          if (candidate.id === agent.id) return false;
          const candidateRoot = candidate.rootAgentId || candidate.id;
          return (
            candidateRoot === agentRoot &&
            (candidate.attempt ?? 1) === (agent.attempt ?? 2) - 1
          );
        });
        if (prevAttempt && nodeIds.has(prevAttempt.id)) {
          predecessorId = prevAttempt.id;
        }
      }
      if (predecessorId) {
        addEdge(
          predecessorId,
          agent.id,
          agent.edgeKind === 'resume' ? 'resume' : 'retry',
          { canonicalKind: 'retry', emphasis: 'retry' },
        );
        continue;
      }
    }

    // 5.2 显式父节点（parentAgentIds / parentNodeIds 过滤有效存在 IDs）
    const explicitParents = Array.from(
      new Set(
        [...(agent.parentAgentIds ?? []), ...(agent.parentNodeIds ?? [])].filter(
          (id): id is string =>
            typeof id === 'string' && id !== agent.id && nodeIds.has(id),
        ),
      ),
    );
    if (explicitParents.length > 0) {
      const isReviewerOrFailedGateParent = (parentId: string): boolean => {
        const parentAgent = agentById.get(parentId);
        if (
          parentAgent &&
          (parentAgent.archetype === 'reviewer' || parentAgent.phase === 'review')
        ) {
          return true;
        }
        const parentNode = nodeById.get(parentId);
        if (!parentNode) return false;
        if (parentNode.kind === 'agent' && parentNode.phase === 'review') {
          return true;
        }
        return parentNode.kind === 'gate' && parentNode.gatePassed === false;
      };
      const hasReviewerOrFailedGateParent = explicitParents.some((parentId) =>
        isReviewerOrFailedGateParent(parentId),
      );
      const canonicalKind: CanonicalEdgeKind =
        agent.taskPattern === 'rework' ||
        (agent.phase === 'repair' && hasReviewerOrFailedGateParent)
          ? 'rework'
          : agent.taskPattern === 'review' || agent.phase === 'review'
            ? 'review'
            : agent.taskPattern === 'race'
              ? 'race'
              : 'handoff';
      const edgeKind: DagEdgeKind =
        canonicalKind === 'rework'
          ? 'repair'
          : canonicalKind === 'review'
            ? 'review'
            : canonicalKind === 'race'
              ? 'parallel'
              : 'dispatch';
      const emphasis: DagEdge['emphasis'] =
        canonicalKind === 'rework' ? 'danger' : 'normal';
      for (const parentId of explicitParents) {
        addEdge(parentId, agent.id, edgeKind, {
          canonicalKind,
          emphasis,
        });
      }
      continue;
    }

    // 5.3 无显式父节点：三层模式从内部主 Agent 出发；两层直派模式直接从外部主 host:external 连出
    const defaultUpstreamId = hasRealInternalBoss ? BOSS_NODE_ID : HOST_NODE_ID;
    const canonicalKind: CanonicalEdgeKind =
      agent.taskPattern === 'race' || sharesTaskGroup(agent) ? 'race' : 'assign';
    addEdge(
      defaultUpstreamId,
      agent.id,
      canonicalKind === 'race' ? 'parallel' : 'dispatch',
      {
        canonicalKind,
        emphasis: 'normal',
      },
    );
  }

  /* ---------- 6. 门禁节点真实连线（显式 targetAgentIds / parentNodeIds；绝不按时间戳猜） ---------- */
  for (const gate of gateEntries) {
    const gateNodeId = `gate:${gate.id}`;
    const gateTargets = Array.from(
      new Set(
        [...(gate.targetAgentIds ?? []), ...(gate.parentNodeIds ?? [])].filter(
          (id): id is string =>
            typeof id === 'string' && id !== gateNodeId && nodeIds.has(id),
        ),
      ),
    );
    const gateNode = nodeById.get(gateNodeId);
    if (gateNode && gateTargets.length > 0) {
      gateNode.gateTargetAgentIds = [...gateTargets];
    }
    if (gateTargets.length > 0) {
      for (const targetId of gateTargets) {
        addEdge(targetId, gateNodeId, 'gate', {
          canonicalKind: 'handoff',
          emphasis: gate.passed ? 'normal' : 'danger',
        });
      }
    } else {
      // 未声明检查目标的旧门禁：三层模式挂内部主 Agent（分工）；两层直派模式从外部主直接连出；绝不猜挂到任意 Agent
      addEdge(
        hasRealInternalBoss ? BOSS_NODE_ID : HOST_NODE_ID,
        gateNodeId,
        'gate',
        {
          canonicalKind: 'assign',
          emphasis: gate.passed ? 'normal' : 'danger',
        },
      );
    }
  }

  /* ---------- 7. 汇报 / 失败上报 / 终审待办：真实回连边（不建假节点） ---------- */
  const pendingHostReport = pipeline.pendingHostReport;
  for (const agent of childAgents) {
    const node = nodeById.get(agent.id);
    if (!node) continue;
    const isPendingTarget = pendingHostReport?.agentId === agent.id;
    const reportedTarget: 'internal_boss' | 'external_host' | undefined =
      agent.reportedTo ?? (isPendingTarget ? 'external_host' : undefined);
    if (!reportedTarget) continue;
    node.reportedTo = reportedTarget;
    if (hasRealInternalBoss) {
      // 汇报回连内部主 Agent
      addEdge(agent.id, BOSS_NODE_ID, 'report_boss', {
        canonicalKind: 'report',
        emphasis: 'report',
      });
      // 明确上报给外部主 AI 时，内部主再回连外部主（待主控处理）
      if (reportedTarget === 'external_host') {
        addEdge(BOSS_NODE_ID, HOST_NODE_ID, 'report_host', {
          canonicalKind: 'report',
          emphasis: 'report',
        });
      }
    } else {
      // v2.2.1 两层直派模式：没有内部主节点，失败 / 汇报直接回连外部主 host:external
      addEdge(agent.id, HOST_NODE_ID, 'report_host', {
        canonicalKind: 'report',
        emphasis: 'report',
      });
    }
  }

  // 内部主 Agent 待外部主 AI 终审：只标记 + 回连边（仅三层模式存在该节点）
  if (hasRealInternalBoss && boss && boss.status === 'needs_host_review') {
    const bossNode = nodeById.get(BOSS_NODE_ID);
    if (bossNode) bossNode.reportedTo = 'external_host';
    addEdge(BOSS_NODE_ID, HOST_NODE_ID, 'report_host', {
      canonicalKind: 'report',
      emphasis: 'report',
    });
  }

  // v1.3.0：真实 Boss 自身不可自愈失败时，上报标记落到 boss:internal 并补 report 回连边
  const bossSelfPendingReport = Boolean(
    pendingHostReport?.agentId &&
      bossAgent &&
      pendingHostReport.agentId === bossAgent.id,
  );
  if (bossSelfPendingReport) {
    const bossNode = nodeById.get(BOSS_NODE_ID);
    if (bossNode && bossNode.isVirtual !== true) {
      bossNode.reportedTo = 'external_host';
    }
    addEdge(BOSS_NODE_ID, HOST_NODE_ID, 'report_host', {
      canonicalKind: 'report',
      emphasis: 'report',
    });
  }

  let pendingReportNodeId: string | undefined;
  if (bossSelfPendingReport && nodeIds.has(BOSS_NODE_ID)) {
    pendingReportNodeId = BOSS_NODE_ID;
  } else if (
    pendingHostReport?.agentId &&
    nodeIds.has(pendingHostReport.agentId) &&
    nodeById.get(pendingHostReport.agentId)?.kind === 'agent'
  ) {
    pendingReportNodeId = pendingHostReport.agentId;
  } else if (hasRealInternalBoss && boss?.status === 'needs_host_review') {
    pendingReportNodeId = BOSS_NODE_ID;
  }

  /* ---------- 8. 唯一规范状态归一化（进程状态；结论由 reviewVerdict / gatePassed 独立表达） ---------- */
  const childStatuses: CanonicalNodeStatus[] = [];
  for (const node of nodes) {
    if (node.kind === 'gate') {
      childStatuses.push('completed');
    } else if (node.kind === 'agent') {
      childStatuses.push(normalizeNodeStatus(node.status));
    }
  }
  const aggregateChildStatus = (): CanonicalNodeStatus => {
    if (childStatuses.length === 0) return 'pending';
    if (childStatuses.some((status) => status === 'running')) return 'running';
    // v1.3.0：等待主控处理 / 已暂停的子节点优先透出，不再误落为 pending
    if (childStatuses.some((status) => status === 'waiting_host')) {
      return 'waiting_host';
    }
    if (childStatuses.some((status) => status === 'paused')) return 'paused';
    const allTerminal = childStatuses.every(
      (status) => status === 'completed' || status === 'failed',
    );
    if (!allTerminal) return 'pending';
    if (childStatuses.every((status) => status === 'failed')) return 'failed';
    if (childStatuses.some((status) => status === 'completed')) return 'completed';
    return 'pending';
  };
  const aggregateStatus = aggregateChildStatus();
  for (const node of nodes) {
    if (node.kind === 'gate') {
      node.canonicalStatus = 'completed';
    } else if (node.kind === 'external_host') {
      // v2.4.1：完成 / 归档的流水线外部主节点保持「执行结束」；
      // 活跃且尚无已开始子节点时为「执行中」，其余沿用子节点聚合状态
      if (pipeline.status === 'completed' || pipeline.status === 'archived') {
        node.canonicalStatus = 'completed';
      } else if (pipeline.status === 'active' && childrenNotStarted) {
        node.canonicalStatus = 'running';
      } else {
        node.canonicalStatus = aggregateStatus;
      }
    } else if (node.kind === 'internal_boss' && node.isVirtual === true) {
      node.canonicalStatus = aggregateStatus;
    } else {
      node.canonicalStatus = normalizeNodeStatus(node.status);
    }
  }

  return {
    pipelineId: pipeline.id,
    nodes,
    edges,
    ...(pendingReportNodeId ? { pendingReportNodeId } : {}),
  };
}
