import React, { useMemo, useState } from 'react';
import type {
  AgentEvent,
  AgentRunRecord,
  BossSessionState,
  DagNode,
  ErrorCategory,
  HostTokenSource,
  PipelineGraph,
  PipelineRecord,
  RatioBreakdown,
} from '../src/shared/types.js';
import {
  formatPercentValue,
  formatTokensCompact,
  hostKindLabel,
  hostTokenSourceLabel,
  resolveWorkbenchBilling,
} from './billing.js';
import {
  CANONICAL_EDGE_KINDS,
  CANONICAL_EDGE_META,
  CANONICAL_NODE_STATUSES,
  CANONICAL_STATUS_META,
  DAG_DENSITIES,
  DAG_DENSITY_SPECS,
  cleanExternalHostSubtitle,
  computeDagLayout,
  dedupeDisplaySubtitle,
  deriveReviewReason,
  formatAgentDisplayName,
  formatAgentModelMeta,
  formatExternalHostLabel,
  normalizeDagNodeKind,
  normalizeNodeStatus,
  type AgentRunWithV110,
  type CanonicalNodeStatus,
  type DagDensity,
  type DagLayoutEdge,
  type DagLayoutNode,
  type DagNodeWithV110,
} from './dag-layout.js';
import {
  GATE_KIND_META,
  formatGateCommandLabel,
  resolveGateKind,
  stripGateDurationNoise,
} from './pipeline-helpers.js';

export type DAGRetryMode = 'resume' | 'retry' | 'report_host';

const DAG_DENSITY_LABELS: Record<DagDensity, string> = {
  minimal: '极简',
  standard: '标准',
  detail: '详细',
};

const DAG_DENSITY_OPTIONS: Array<[DagDensity, string]> = DAG_DENSITIES.map(
  (density) => [density, DAG_DENSITY_LABELS[density]],
);

/** v1.4.0：无聚焦时仅关键语义边精简展示标签；高频 assign / handoff 保持干净细线不挂满屏标签 */
const KEY_EDGE_LABEL_KINDS: ReadonlySet<string> = new Set<string>([
  'delegate',
  'race',
  'review',
  'rework',
  'retry',
  'report',
]);

/** 待激活内部主 Agent 的简洁副信息（整张卡片只展示一次） */
const VIRTUAL_BOSS_SUBINFO = '0 Token · 待激活';
/** v1.6.0：内部主（含待激活态）统一拟人化称呼，不再展示「内部主 Agent」技术词 */
const VIRTUAL_BOSS_VISIBLE_NAME = '项目经理-Max';
/** v1.6.0：内部主角色徽章统一称呼 */
const BOSS_ROLE_BADGE = '项目经理';

export interface SwarmFlowViewProps {
  pipeline?: PipelineRecord;
  /** 后端 snap.dag：按实际运行内容动态生成的 DAG 图（不写死空阶段框） */
  dag?: PipelineGraph;
  agents: AgentRunRecord[];
  events: AgentEvent[];
  ratio?: RatioBreakdown;
  /** 选中的 DAG 节点 ID（优先于 activeAgentId） */
  selectedNodeId?: string;
  activeAgentId?: string;
  /** 内部主 Agent（项目经理-Max）会话状态（向后兼容保留） */
  boss?: BossSessionState;
  /** 当前聚焦协调中心（主 AI / 内部主 Agent）节点，高亮边框 */
  hubActive?: boolean;
  /** 只读模式（历史详情 / 跨会话只读）下隐藏节点内操作按钮 */
  readOnly?: boolean;
  /** 当前 DAG 画布是否放大铺满主区域（宽屏全景模式，隐藏右侧节点详情） */
  expanded?: boolean;
  /** 宽屏点击「⤢ 放大 / ⤡ 还原」切换 DAG 画布全宽/左右同屏 */
  onToggleExpand?: () => void;
  /** v1.3.0：图谱全屏态（与详情全屏互斥；隐藏列表与详情，DAG 100% 铺满工作区） */
  flowExpanded?: boolean;
  /** v1.3.0：切换图谱全屏 / 退出全屏 */
  onToggleFlowExpand?: () => void;
  /** v1.3.0：画布节点信息密度档位（极简 / 标准 / 详细） */
  density?: DagDensity;
  /** v1.3.0：用户切换画布信息密度 */
  onDensityChange?: (density: DagDensity) => void;
  /** 当前正在执行的手动续跑/重跑/汇报 key（`${nodeId}:${mode}`） */
  retryBusyKey?: string;
  /** v1.1.0 起内部主 Agent 已融入统一节点详情；仅当未提供 onSelectNode 时的兼容回退入口 */
  onOpenBoss?: () => void;
  onSelectHub?: () => void;
  onSelectAgent: (agentId: string) => void;
  /** v1.2.0：点击固定 4 类 DAG 节点中的非子 Agent 节点（external_host / internal_boss / gate） */
  onSelectNode?: (node: DagNode) => void;
  /** v1.4.0：全屏图谱模式下双击任意节点弹出悬浮详情抽屉（不打断全屏图谱浏览） */
  onNodeDoubleClick?: (node: DagNode) => void;
  /** v1.2.0：在失败或已汇报的 agent 节点卡片内触发一键续跑 / 重跑 / 复制到主 Agent（无 report_* 假节点） */
  onRetryNode?: (node: DagNode, mode: DAGRetryMode) => void;
  /** v2.1.0：工作台 DAG 流程图顶部「工作流编排公示条」（由 App 按流水线 workflow* 字段构造；旧流水线为 null） */
  workflowPlanStrip?: React.ReactNode;
}

/** 唯一 6 态规范状态（优先 canonicalStatus，老数据自动归一化） */
function nodeCanonicalStatus(node: DagNode): CanonicalNodeStatus {
  const ext = node as DagNodeWithV110;
  return normalizeNodeStatus(ext.canonicalStatus || node.status);
}

const PHASE_LABELS: Record<string, string> = {
  plan: '规划',
  implement: '实现',
  repair: '修复',
  test: '测试',
  review: '评审',
};

function phaseLabel(phase?: string): string {
  if (!phase) return '执行';
  return PHASE_LABELS[phase] ?? phase;
}

/**
 * v2.2.2：故障根因中文徽标（宽松键值表：兼容后端后续新增根因键不导致 TypeScript 穷举报错，
 * 未登记键由 errorCategoryLabel 的关键词兜底归类，绝不直接露出英文枚举键）。
 */
const ERROR_CATEGORY_LABELS: Record<string, string> = {
  auth: '鉴权/限流',
  auth_missing: '鉴权/限流',
  auth_required: '鉴权/限流',
  rate_limit: '鉴权/限流',
  lock_conflict: '锁冲突',
  cli_option: '命令行参数错',
  cli_args: '命令行参数错',
  arg_error: '命令行参数错',
  invalid_option: '命令行参数错',
  approval: '审批拦截',
  timeout: '执行超时',
  gate_failed: '门禁失败',
  network: '网络异常',
  aborted: '已中止',
  step_limit: '步数上限',
  review_rejected: '审核打回',
  process_killed: '进程被终止',
  signal_killed: '进程被终止',
  killed: '进程被终止',
  command_not_found: '命令未找到',
  cli_not_found: '命令未找到',
  unknown: '未知故障',
};

export function errorCategoryLabel(category?: ErrorCategory | string): string {
  const raw = typeof category === 'string' ? category.trim() : '';
  if (!raw) return '未知故障';
  const key = raw.toLowerCase();
  const direct = ERROR_CATEGORY_LABELS[key];
  if (direct) return direct;
  // 兼容后端后续新增根因键名：按关键词归类为统一中文徽标
  if (/kill|signal|sigterm|sigkill|oom|terminated/.test(key)) return '进程被终止';
  if (/not.?found|enoent|missing.?cmd|missing.?command/.test(key)) {
    return '命令未找到';
  }
  if (/cli|arg|option/.test(key)) return '命令行参数错';
  if (/auth|rate.?limit|unauthor|credential/.test(key)) return '鉴权/限流';
  if (/timeout|timed.?out/.test(key)) return '执行超时';
  if (/step|round/.test(key)) return '步数上限';
  return raw;
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatDurationMs(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatElapsed(startIso?: string, endIso?: string): string {
  if (!startIso) return '—';
  const start = new Date(startIso).getTime();
  if (Number.isNaN(start)) return '—';
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  if (Number.isNaN(end)) return '—';
  return formatDurationMs(Math.max(0, end - start));
}

function firstLine(text: string | undefined, max = 84): string {
  const line =
    (text ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function nodeDotClass(status: string): string {
  switch (normalizeNodeStatus(status)) {
    case 'running':
      return 'dot-running';
    case 'completed':
      return 'dot-completed';
    case 'failed':
      return 'dot-failed';
    case 'waiting_host':
      return 'dot-waiting_host';
    case 'paused':
      return 'dot-paused';
    default:
      return 'dot-pending';
  }
}

/**
 * 提取子 Agent 此刻「正在干嘛」的实时活动摘要：
 * 从该 Agent 最新一条有意义的事件推导（tool_call > thinking / assistant_msg / 指令 / 出错），
 * 无事件时回退到 summary 或状态文案。
 */
export function deriveLiveActivity(
  agent: AgentRunRecord,
  events: AgentEvent[],
): string {
  const own = events
    .filter((ev) => ev.agentId === agent.id)
    .sort((a, b) => a.seq - b.seq);

  for (let i = own.length - 1; i >= 0; i -= 1) {
    const ev = own[i]!;
    if (ev.kind === 'tool_call') {
      const toolName = ev.title ?? ev.toolName ?? '工具';
      const detail = firstLine(ev.filePath ?? ev.text, 64);
      return `正在调用 ${toolName}${detail ? ` · ${detail}` : ''}`;
    }
    if (ev.kind === 'tool_result') continue;
    if (ev.kind === 'thinking') {
      const line = firstLine(ev.text, 72);
      if (line) return `思考：${line}`;
      continue;
    }
    if (ev.kind === 'assistant_msg') {
      const line = firstLine(ev.text, 72);
      if (line) return `汇报：${line}`;
      continue;
    }
    if (ev.kind === 'error') {
      const line = firstLine(ev.text ?? ev.title, 72);
      if (line) return `出错：${line}`;
      continue;
    }
    if (ev.kind === 'human_msg') {
      const line = firstLine(ev.text, 72);
      if (line) return `收到真人指令：${line}`;
      continue;
    }
    if (ev.kind === 'manager_msg') {
      const line = firstLine(ev.text, 72);
      if (line) return `收到主 AI 指令：${line}`;
      continue;
    }
  }

  const summaryLine = firstLine(agent.summary, 72);
  if (summaryLine) return `摘要：${summaryLine}`;

  switch (normalizeNodeStatus(agent.status)) {
    case 'running':
      return '正在处理任务...';
    case 'waiting_host':
      return CANONICAL_STATUS_META.waiting_host.label;
    case 'paused':
      return CANONICAL_STATUS_META.paused.label;
    case 'completed':
      return CANONICAL_STATUS_META.completed.label;
    case 'failed':
      return agent.error
        ? `执行失败：${firstLine(agent.error, 72)}`
        : CANONICAL_STATUS_META.failed.label;
    default:
      return CANONICAL_STATUS_META.pending.label;
  }
}

/** v1.0.1 动态 DAG 流程图：直接渲染后端 snap.dag（自动拓扑分层 + 语义有向边 + 7 类节点卡片） */
export function SwarmFlowView({
  pipeline,
  dag,
  agents,
  events,
  ratio,
  selectedNodeId,
  activeAgentId,
  boss,
  hubActive = false,
  readOnly = false,
  expanded = false,
  onToggleExpand,
  flowExpanded = false,
  onToggleFlowExpand,
  density,
  onDensityChange,
  retryBusyKey = '',
  onOpenBoss,
  onSelectHub,
  onSelectAgent,
  onSelectNode,
  onNodeDoubleClick,
  onRetryNode,
  workflowPlanStrip,
}: SwarmFlowViewProps): React.ReactElement {
  /** v1.3.0：未受控时兜底本地密度（App 会传入受控 density + onDensityChange 并持久化） */
  const [localDensity, setLocalDensity] = useState<DagDensity>('standard');
  const activeDensity: DagDensity = density ?? localDensity;
  const changeDensity = (next: DagDensity) => {
    setLocalDensity(next);
    onDensityChange?.(next);
  };

  const activeDag = useMemo<PipelineGraph | undefined>(() => {
    if (!dag) return undefined;
    if (pipeline && dag.pipelineId && dag.pipelineId !== pipeline.id) {
      return undefined;
    }
    return dag;
  }, [dag, pipeline]);

  const agentsById = useMemo(() => {
    const map = new Map<string, AgentRunRecord>();
    for (const agent of agents) map.set(agent.id, agent);
    return map;
  }, [agents]);

  const eventsByAgent = useMemo(() => {
    const map = new Map<string, AgentEvent[]>();
    for (const ev of events) {
      const list = map.get(ev.agentId);
      if (list) list.push(ev);
      else map.set(ev.agentId, [ev]);
    }
    return map;
  }, [events]);

  const dagNodeMap = useMemo(() => {
    const map = new Map<string, DagNode>();
    for (const node of activeDag?.nodes ?? []) {
      if (node && typeof node.id === 'string') map.set(node.id, node);
    }
    return map;
  }, [activeDag]);

  /**
   * v2.2.2：当前流水线是否存在至少 1 个正在运行中（running）的节点：
   * - true（流水线正在干活）→ 运行中节点全彩主焦点高亮 + 非活跃节点灰化降噪（悬停 / 选中自动恢复）；
   * - false（全部节点已收尾）→ 不加灰化类，恢复正常全彩，方便整体复盘。
   */
  const hasRunningNodes = useMemo(() => {
    const nodes = activeDag?.nodes ?? [];
    if (nodes.some((node) => nodeCanonicalStatus(node) === 'running')) {
      return true;
    }
    return agents.some(
      (agent) => normalizeNodeStatus(agent.status) === 'running',
    );
  }, [activeDag, agents]);

  /** v1.1.0：已展开的重试链 rootId（默认折叠，仅展示最新代表节点）；v1.4.0 起同时承载已展开的同名门禁组 groupKey */
  const [expandedChains, setExpandedChains] = useState<Set<string>>(
    () => new Set<string>(),
  );
  /** v1.4.0：当前悬停的节点 ID（优先于 selectedNodeId 聚焦高亮上下游连线） */
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>(
    undefined,
  );
  const toggleChain = (rootId: string) => {
    setExpandedChains((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  };

  const layout = useMemo(
    () =>
      activeDag
        ? computeDagLayout(activeDag, { expandedChains, density: activeDensity })
        : null,
    [activeDag, expandedChains, activeDensity],
  );

  /**
   * v2.2.1：直派两层模式（dag.nodes 中不存在 internal_boss 节点）：
   * - 不绘制空的「内部主控」虚线泳道框（即使布局结果中残留也过滤掉）；
   * - 仅存在真实 internal_boss 节点（Boss 模式已激活）时完整保留三层泳道。
   */
  const hasInternalBossNode = useMemo(
    () =>
      (activeDag?.nodes ?? []).some(
        (node) => normalizeDagNodeKind(node.kind) === 'internal_boss',
      ),
    [activeDag],
  );
  const visibleBands = useMemo(
    () =>
      (layout?.bands ?? []).filter(
        (band) => band.key !== 'boss' || hasInternalBossNode,
      ),
    [layout, hasInternalBossNode],
  );

  /**
   * v2.2.0：指向门禁节点的验证边（agent → gate / 旧数据 handoff 指向 gate:*）。
   * 多条并行边汇聚同一门禁时，每张门禁卡只保留一个「验证」标签，避免标签互相遮挡。
   */
  const isGateInboundEdge = (edge: DagLayoutEdge): boolean => {
    const target = dagNodeMap.get(edge.to);
    const targetIsGate = target
      ? target.kind === 'gate'
      : edge.to.startsWith('gate:');
    return (
      targetIsGate &&
      (edge.kind === 'gate' ||
        edge.kind === 'gate_pass' ||
        edge.canonicalKind === 'handoff')
    );
  };
  /** v2.2.0：点到门禁的边标签优先用后端传入（新数据为「验证」），旧数据 handoff/交接 兜底统一为「验证」 */
  const edgeDisplayLabel = (edge: DagLayoutEdge): string => {
    if (!isGateInboundEdge(edge)) return edge.label;
    const raw = (edge.label ?? '').trim();
    if (!raw || raw === '交接' || raw === 'handoff') return '验证';
    return raw;
  };
  const gateLabelEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    const seenTargets = new Set<string>();
    for (const edge of layout?.edges ?? []) {
      const target = dagNodeMap.get(edge.to);
      const targetIsGate = target
        ? target.kind === 'gate'
        : edge.to.startsWith('gate:');
      const isGateEdge =
        targetIsGate &&
        (edge.kind === 'gate' ||
          edge.kind === 'gate_pass' ||
          edge.canonicalKind === 'handoff');
      if (!isGateEdge) continue;
      if (seenTargets.has(edge.to)) continue;
      seenTargets.add(edge.to);
      ids.add(edge.id);
    }
    return ids;
  }, [layout, dagNodeMap]);

  const billing = useMemo(
    () => resolveWorkbenchBilling(ratio, pipeline),
    [ratio, pipeline],
  );
  const clampedHostPct = billing
    ? Math.min(100, Math.max(0, Math.round(billing.hostRatio * 1000) / 10))
    : 0;

  const nodeCount = activeDag?.nodes.length ?? 0;
  const activeId = selectedNodeId ?? activeAgentId;
  /** v1.4.0：选中 / 悬停聚焦节点（仅当该节点确实存在于当前布局时生效） */
  const rawFocusNodeId = hoveredNodeId || selectedNodeId;
  const focusNodeId: string | undefined =
    rawFocusNodeId && layout?.nodeById[rawFocusNodeId]
      ? rawFocusNodeId
      : undefined;
  const isEdgeFocused = (edge: DagLayoutEdge): boolean =>
    Boolean(focusNodeId) &&
    (edge.from === focusNodeId || edge.to === focusNodeId);
  const isEdgeDimmed = (edge: DagLayoutEdge): boolean =>
    Boolean(focusNodeId) && !isEdgeFocused(edge);

  const handleSelectNode = (node: DagNode) => {
    if (node.kind === 'agent' || node.agentId) {
      onSelectAgent(node.agentId ?? node.id);
      return;
    }
    if (onSelectNode) {
      // v1.1.0：内部主 Agent 与普通子 Agent 一样是 DAG 一等公民，点击统一在右侧节点详情展示
      onSelectNode(node);
      return;
    }
    if (node.kind === 'internal_boss') {
      (onSelectHub ?? onOpenBoss)?.();
    }
  };

  const handleNodeKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    node: DagNode,
  ) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleSelectNode(node);
    }
  };

  const isNodeActive = (node: DagNode): boolean => {
    if (activeId === node.id) return true;
    if (node.agentId && activeId === node.agentId) return true;
    if (node.kind === 'agent' && activeAgentId === node.id) return true;
    if (node.kind === 'internal_boss' && hubActive) return true;
    return false;
  };

  const isEdgeFlowing = (edge: DagLayoutEdge): boolean => {
    if (edge.canonicalKind !== 'retry') return false;
    const target = dagNodeMap.get(edge.to);
    const source = dagNodeMap.get(edge.from);
    return (
      normalizeNodeStatus(target?.status) === 'running' ||
      normalizeNodeStatus(source?.status) === 'running'
    );
  };

  const renderAgentNode = (node: DagNode, agent?: AgentRunRecord) => {
    const ext = node as DagNodeWithV110;
    const agentExt = agent as AgentRunWithV110 | undefined;
    const canonicalStatus = nodeCanonicalStatus(node);
    const displayName = formatAgentDisplayName({
      displayName: ext.displayName ?? agentExt?.displayName,
      roleLabel: agent?.roleLabel,
      title: node.title,
      archetype: agent?.archetype,
      isInternalBoss: ext.isInternalBoss ?? agentExt?.isInternalBoss,
      kind: node.kind,
      isVirtual: ext.isVirtual,
      id: agent?.id ?? node.id,
    });
    const modelMeta = formatAgentModelMeta({
      harness: ext.harness ?? agentExt?.harness,
      actualModel: ext.actualModel ?? agentExt?.actualModel,
      model: node.model ?? agent?.model,
      adapter: agent?.adapter,
    });
    const activity =
      agent && canonicalStatus === 'running'
        ? deriveLiveActivity(agent, eventsByAgent.get(agent.id) ?? [])
        : '';
    const failed =
      canonicalStatus === 'failed' || Boolean(node.failureDiagnosis);
    // v1.2.0：业务结论与进程状态严格分离（审核结论 / 已汇报主控绝不混入 6 态进程状态徽标）
    const reviewVerdict = ext.reviewVerdict;
    const reviewReason = deriveReviewReason({
      reviewReason: ext.reviewReason ?? agentExt?.reviewReason,
      summary: node.summary ?? agent?.summary,
      reviewVerdict,
    });
    const verdictLabel =
      reviewVerdict === 'pass'
        ? '审核通过'
        : reviewVerdict === 'reject'
          ? '审核打回'
          : '';
    const reportedTo = ext.reportedTo;
    const showQuickActions =
      !readOnly && Boolean(onRetryNode) && (failed || Boolean(reportedTo));
    const canResume = Boolean(agent?.sessionId);
    const busy = (mode: DAGRetryMode) => retryBusyKey === `${node.id}:${mode}`;
    const summaryLine = firstLine(node.summary ?? agent?.summary, 72);
    const attemptLabel =
      node.attempt !== undefined
        ? `第 ${node.attempt}${node.maxAttempts ? `/${node.maxAttempts}` : ''} 轮`
        : agent?.attempt !== undefined
          ? `第 ${agent.attempt}${agent.maxAttempts ? `/${agent.maxAttempts}` : ''} 轮`
          : '';
    const steps = node.steps ?? agent?.metrics?.steps ?? 0;
    const tokens =
      node.tokens ??
      (agent
        ? (agent.metrics?.inputTokens ?? 0) + (agent.metrics?.outputTokens ?? 0)
        : 0);
    const durationText =
      typeof node.durationMs === 'number'
        ? formatDurationMs(node.durationMs)
        : agent
          ? formatElapsed(agent.createdAt, agent.finishedAt)
          : formatElapsed(node.createdAt, node.finishedAt);

    let progressLine = '';
    if (canonicalStatus === 'running') {
      progressLine = activity || summaryLine || '正在执行...';
    } else if (canonicalStatus === 'completed') {
      progressLine = summaryLine || CANONICAL_STATUS_META.completed.label;
    } else if (canonicalStatus === 'waiting_host') {
      progressLine = CANONICAL_STATUS_META.waiting_host.label;
    } else if (canonicalStatus === 'paused') {
      progressLine = CANONICAL_STATUS_META.paused.label;
    } else if (canonicalStatus === 'failed') {
      progressLine =
        summaryLine ||
        node.failureDiagnosis?.title ||
        CANONICAL_STATUS_META.failed.label;
    } else {
      progressLine = summaryLine || CANONICAL_STATUS_META.pending.label;
    }
    // v1.3.0：审核节点优先展示「审核结论原因」；结论徽标已在头部/独立结论行展示，避免同一信息重复 2 遍
    if (reviewVerdict) {
      const reasonLine = reviewReason || summaryLine;
      progressLine = reasonLine || verdictLabel;
    }
    // 副标题/次行严格去重：标题、模型元信息、审核结论等已展示文本绝不再重复渲染第二遍
    const shownAgentTexts = [
      displayName,
      modelMeta,
      reviewVerdict ? verdictLabel : '',
    ];
    progressLine =
      dedupeDisplaySubtitle(progressLine, shownAgentTexts) || '暂无活动摘要';
    if (reviewVerdict && activeDensity === 'detail') {
      // 详细密度已有独立审核结论行（徽标 + 原因），活动行不再重复结论原因
      progressLine =
        dedupeDisplaySubtitle(summaryLine, [
          ...shownAgentTexts,
          reviewReason,
        ]) || '暂无活动摘要';
    }

    /* ---------- v1.3.0 极简密度：只显示 [状态圆点] 角色名 + 核心数字 + 结论短点 ---------- */
    if (activeDensity === 'minimal') {
      const rawShortConclusion =
        reviewVerdict && reviewReason
          ? `${verdictLabel}：${reviewReason}`
          : failed
            ? node.failureDiagnosis?.title ?? CANONICAL_STATUS_META.failed.label
            : reviewReason || summaryLine || CANONICAL_STATUS_META[canonicalStatus].label;
      const shortConclusion =
        dedupeDisplaySubtitle(rawShortConclusion, [displayName]) ||
        CANONICAL_STATUS_META[canonicalStatus].label;
      return (
        <>
          <div className="dag-node-title-row">
            <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
            <strong className="dag-node-title" title={displayName}>
              {displayName}
            </strong>
            {verdictLabel && (
              <span
                className={`verdict-badge ${
                  reviewVerdict === 'pass'
                    ? 'verdict-badge-pass'
                    : 'verdict-badge-reject'
                }`}
              >
                {reviewVerdict === 'pass' ? '通过' : '打回'}
              </span>
            )}
          </div>
          <div className="dag-node-meta dag-node-meta-minimal">
            <span>{steps} 步</span>
            <span>{formatTokens(tokens)} tok</span>
            <span className="dag-minimal-conclusion" title={shortConclusion}>
              {shortConclusion}
            </span>
          </div>
        </>
      );
    }

    /* ---------- v1.3.0 标准密度：角色名 + 状态 + 结论徽标 + Harness · 模型 + 1 行摘要/指标 ---------- */
    if (activeDensity === 'standard') {
      return (
        <>
          <div className="dag-node-head">
            <span className="dag-phase-tag">{phaseLabel(node.phase)}</span>
            {attemptLabel && <span className="dag-attempt-tag">{attemptLabel}</span>}
            <span className="spacer" />
            <span className={`badge status-${canonicalStatus}`}>
              {CANONICAL_STATUS_META[canonicalStatus].label}
            </span>
            {reviewVerdict === 'pass' && (
              <span className="verdict-badge verdict-badge-pass">审核通过</span>
            )}
            {reviewVerdict === 'reject' && (
              <span className="verdict-badge verdict-badge-reject">审核打回</span>
            )}
            {reportedTo && (
              <span className="verdict-badge verdict-badge-reported">已汇报主控</span>
            )}
          </div>
          <div className="dag-node-title-row">
            <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
            <strong className="dag-node-title" title={displayName}>
              {displayName}
            </strong>
          </div>
          <div className="dag-node-sub">
            <span className="dag-node-model" title={modelMeta}>
              {modelMeta}
            </span>
          </div>
          <div className="dag-activity-line" title={progressLine}>
            {progressLine || '等待执行'}
          </div>
          <div className="dag-node-meta">
            <span>{steps} 步</span>
            <span>{formatTokens(tokens)} tok</span>
            <span className="dag-node-elapsed">{durationText}</span>
          </div>
        </>
      );
    }

    return (
      <>
        <div className="dag-node-head">
          <span className="dag-phase-tag">{phaseLabel(node.phase)}</span>
          {attemptLabel && <span className="dag-attempt-tag">{attemptLabel}</span>}
          <span className="spacer" />
          <span className={`badge status-${canonicalStatus}`}>
            {CANONICAL_STATUS_META[canonicalStatus].label}
          </span>
          {reviewVerdict === 'pass' && (
            <span className="verdict-badge verdict-badge-pass">审核通过</span>
          )}
          {reviewVerdict === 'reject' && (
            <span className="verdict-badge verdict-badge-reject">审核打回</span>
          )}
          {reportedTo && (
            <span className="verdict-badge verdict-badge-reported">已汇报主控</span>
          )}
        </div>
        <div className="dag-node-title-row">
          <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
          <strong className="dag-node-title" title={displayName}>
            {displayName}
          </strong>
        </div>
        <div className="dag-node-sub">
          <span
            className="dag-node-model"
            title={`${modelMeta}${
              node.meta?.costTier ? ` · ${String(node.meta.costTier)}` : ''
            }`}
          >
            {modelMeta}
          </span>
          {node.meta?.origin === 'auto_retry' && (
            <span className="dag-origin-tag">自动续跑</span>
          )}
        </div>
        {failed ? (
          <>
            <div
              className="dag-fail-strip"
              title={node.failureDiagnosis?.detail ?? node.failureDiagnosis?.title ?? ''}
            >
              <span className="dag-fail-cat">
                {errorCategoryLabel(node.failureDiagnosis?.category)}
              </span>
              <span className="dag-fail-title">
                {node.failureDiagnosis?.title ?? '执行失败'}
              </span>
            </div>
            {summaryLine && (
              <div className="dag-summary-hint" title={node.summary ?? agent?.summary}>
                已产出阶段性汇报
              </div>
            )}
          </>
        ) : (
          <div className="dag-activity-line" title={progressLine}>
            {progressLine || '等待执行'}
          </div>
        )}
        {reviewVerdict && (
          <div
            className={`dag-review-line ${
              reviewVerdict === 'pass' ? 'pass' : 'reject'
            }`}
            title={reviewReason || summaryLine || verdictLabel}
          >
            <span
              className={`verdict-badge ${
                reviewVerdict === 'pass'
                  ? 'verdict-badge-pass'
                  : 'verdict-badge-reject'
              }`}
            >
              {verdictLabel}
            </span>
            {reviewReason && (
              <span className="dag-review-reason">{reviewReason}</span>
            )}
          </div>
        )}
        <div className="dag-node-meta">
          <span>{steps} 步</span>
          <span>{formatTokens(tokens)} tok</span>
          <span className="dag-node-elapsed">{durationText}</span>
        </div>
        {/* v1.2.0：去掉 report_host 假节点后，失败 / 已汇报的 agent 节点保留原有快捷处置能力（仅详细密度展示） */}
        {activeDensity === 'detail' && showQuickActions && (
          <div
            className="dag-report-actions"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {agent && (
              <>
                <button
                  type="button"
                  className="dag-report-btn resume"
                  disabled={!canResume || busy('resume')}
                  title={
                    canResume
                      ? '携带旧节点外部会话 ID 以 --resume 接力续跑'
                      : '该失败节点没有可续跑的外部会话 ID，请使用重跑'
                  }
                  onClick={() => onRetryNode?.(node, 'resume')}
                >
                  {busy('resume') ? '续跑中' : '续跑'}
                </button>
                <button
                  type="button"
                  className="dag-report-btn retry"
                  disabled={busy('retry')}
                  title="按原任务提示重新执行一轮"
                  onClick={() => onRetryNode?.(node, 'retry')}
                >
                  {busy('retry') ? '重跑中' : '重跑'}
                </button>
              </>
            )}
            <button
              type="button"
              className="dag-report-btn report"
              disabled={busy('report_host')}
              title="生成结构化失败诊断并复制给主 Agent 决策处理"
              onClick={() => onRetryNode?.(node, 'report_host')}
            >
              {busy('report_host') ? '复制中' : '复制到主 Agent'}
            </button>
          </div>
        )}
      </>
    );
  };

  const renderHostNode = (node: DagNode) => {
    const ext = node as DagNodeWithV110;
    const canonicalStatus = nodeCanonicalStatus(node);
    const hostKind = String(node.meta?.hostKind ?? pipeline?.hostKind ?? '');
    const hostLabel = formatExternalHostLabel({
      label: ext.displayName ?? node.title,
      hostConversationTitle: String(
        node.meta?.hostConversationTitle ??
          pipeline?.hostConversationTitle ??
          '',
      ),
      title: node.title,
      hostKind,
    });
    const tokenSource = String(
      node.meta?.hostTokenSource ?? pipeline?.primaryHostTokenSource ?? '',
    );
    const rawTokenSourceLabel = tokenSource
      ? hostTokenSourceLabel(tokenSource as HostTokenSource)
      : '';
    // v2.1.1：「未关联」属于空占位口径，无真实估算来源时直接不渲染
    const tokenSourceLabel =
      rawTokenSourceLabel && rawTokenSourceLabel !== '未关联'
        ? rawTokenSourceLabel
        : '';
    const hostKindText = `宿主：${hostLabel.hostKindName}`;
    // 标题已包含宿主名（如 `Antigravity 主会话`）时不再堆砌第二遍宿主类型
    const showHostKindLine =
      Boolean(hostLabel.hostKindName) &&
      !hostLabel.sessionName.includes(hostLabel.hostKindName);
    const metaHostTokens = node.meta?.hostTokens;
    const pipelineHostTokens =
      (pipeline?.primaryHostMetrics?.inputTokens ?? 0) +
      (pipeline?.primaryHostMetrics?.outputTokens ?? 0);
    // v2.1.1：主会话尚未产生真实消耗（<= 0）时完全留空，绝不展示 0 或空占位
    const hostTokens =
      [node.tokens, typeof metaHostTokens === 'number' ? metaHostTokens : undefined, pipelineHostTokens].find(
        (value): value is number =>
          typeof value === 'number' && Number.isFinite(value) && value > 0,
      ) ?? 0;
    const cleanSubtitle = cleanExternalHostSubtitle(node.subtitle);
    // 副标题严格去重：与已展示的会话名 / 宿主类型 / 估算来源重复的片段不再二次渲染
    const extraSubtitle = dedupeDisplaySubtitle(cleanSubtitle, [
      hostLabel.sessionName,
      hostLabel.hostKindName,
      showHostKindLine ? hostKindText : '',
      tokenSourceLabel,
      hostTokens > 0 ? `主会话 ${formatTokens(hostTokens)}` : '',
    ]);
    const activityParts: string[] = [];
    if (hostTokens > 0) activityParts.push(`主会话 ${formatTokens(hostTokens)}`);
    if (extraSubtitle) activityParts.push(extraSubtitle);
    const hostActivityText = activityParts.join(' · ');
    if (activeDensity === 'minimal') {
      return (
        <>
          <div className="dag-node-title-row">
            <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
            <strong className="dag-node-title" title={hostLabel.sessionName}>
              {hostLabel.sessionName}
            </strong>
          </div>
          <div className="dag-node-meta dag-node-meta-minimal">
            {hostTokens > 0 && (
              <span>主会话 {formatTokens(hostTokens)}</span>
            )}
            <span className="dag-minimal-conclusion">
              {hostLabel.hostKindName}
            </span>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="dag-node-head">
          <span className="dag-kind-badge host">外部宿主</span>
          <span className="spacer" />
          <span className={`badge status-${canonicalStatus}`}>
            {CANONICAL_STATUS_META[canonicalStatus].label}
          </span>
        </div>
        <div className="dag-node-title-row">
          <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
          <strong className="dag-node-title" title={hostLabel.sessionName}>
            {hostLabel.sessionName}
          </strong>
        </div>
        {(showHostKindLine || tokenSourceLabel) && (
          <div className="dag-node-sub">
            {showHostKindLine && (
              <span className="dag-node-model">{hostKindText}</span>
            )}
            {tokenSourceLabel && (
              <span className="dag-origin-tag">{tokenSourceLabel}</span>
            )}
          </div>
        )}
        {hostActivityText && (
          <div className="dag-activity-line" title={hostActivityText}>
            {hostActivityText}
          </div>
        )}
      </>
    );
  };

  /** v1.2.0 待激活内部主 Agent（isVirtual=true）仅以轻量虚线样式与真实主控区分 */
  const renderBossNode = (node: DagNode) => {
    const ext = node as DagNodeWithV110;
    const canonicalStatus = nodeCanonicalStatus(node);
    const isVirtual = ext.isVirtual === true;
    const reportedToExternal = ext.reportedTo === 'external_host';
    const bossName = formatAgentDisplayName({
      displayName: ext.displayName,
      isInternalBoss: true,
      kind: node.kind,
      isVirtual,
      title: node.title,
      id: node.id,
    });
    // v1.6.0：待激活与真实内部主统一显示拟人化称呼「项目经理-Max」
    const bossVisibleName = bossName || VIRTUAL_BOSS_VISIBLE_NAME;
    const modelMeta = formatAgentModelMeta({
      harness: ext.harness,
      actualModel: ext.actualModel,
      model: node.model,
    });
    // 副标题严格去重：待激活态简洁显示一次「0 Token · 待激活」；真实态模型元信息与 subtitle 不重复渲染
    const bossSubLine = isVirtual
      ? VIRTUAL_BOSS_SUBINFO
      : (modelMeta !== '—'
          ? dedupeDisplaySubtitle(modelMeta, [bossVisibleName])
          : '') ||
        dedupeDisplaySubtitle(node.subtitle, [bossVisibleName]) ||
        '独立多轮';
    const bossActivity =
      dedupeDisplaySubtitle(
        firstLine(
          node.summary ?? (isVirtual ? VIRTUAL_BOSS_SUBINFO : node.subtitle),
          64,
        ),
        [bossVisibleName, VIRTUAL_BOSS_VISIBLE_NAME, bossSubLine],
      ) || (isVirtual ? '外部主已委派任务' : '暂无协调进展');
    if (activeDensity === 'minimal') {
      return (
        <>
          <div className="dag-node-title-row">
            <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
            <strong className="dag-node-title" title={bossVisibleName}>
              {bossVisibleName}
            </strong>
          </div>
          <div className="dag-node-meta dag-node-meta-minimal">
            <span className="dag-minimal-conclusion">
              {isVirtual
                ? VIRTUAL_BOSS_SUBINFO
                : `${CANONICAL_STATUS_META[canonicalStatus].label} · ${modelMeta}`}
            </span>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="dag-node-head">
          <span className={`dag-kind-badge ${isVirtual ? 'virtual' : 'boss'}`}>
            {BOSS_ROLE_BADGE}
          </span>
          <span className="spacer" />
          <span className={`badge status-${canonicalStatus}`}>
            {CANONICAL_STATUS_META[canonicalStatus].label}
          </span>
          {reportedToExternal && (
            <span className="verdict-badge verdict-badge-reported">已汇报外部主</span>
          )}
        </div>
        <div className="dag-node-title-row">
          <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
          <strong className="dag-node-title" title={bossVisibleName}>
            {bossVisibleName}
          </strong>
        </div>
        <div className="dag-node-sub">
          <span className="dag-node-model" title={bossSubLine}>
            {bossSubLine}
          </span>
        </div>
        <div className="dag-activity-line" title={bossActivity}>
          {bossActivity}
        </div>
        <div className="dag-boss-hint">
          {isVirtual
            ? '点击激活项目经理-Max'
            : '点击在右侧统一详情中对话'}
        </div>
      </>
    );
  };

  /** v1.2.0 0-Token 门禁：进程状态徽标（唯一 6 态）与门禁结论徽标严格分离 */
  const renderGateNode = (node: DagNode) => {
    const ext = node as DagNodeWithV110;
    const metaPassed = node.meta?.passed;
    const canonicalStatus = nodeCanonicalStatus(node);
    const gatePassed =
      typeof ext.gatePassed === 'boolean'
        ? ext.gatePassed
        : metaPassed !== undefined
          ? Boolean(metaPassed)
          : canonicalStatus === 'completed';
    const command = String(
      ext.gateCommand ?? node.meta?.command ?? node.title ?? '',
    );
    // v2.2.0：门禁分层徽标（优先后端 gateKind，历史数据按名称 / 命令轻量推断）
    const gateKind = resolveGateKind({
      gateKind: ext.gateKind ?? node.meta?.gateKind,
      kind: node.meta?.kind,
      name: node.title,
      command,
      title: node.title,
    });
    const gateKindMeta = GATE_KIND_META[gateKind];
    // v2.1.1：长命令行轻量可读化（如 Maven test），完整命令保留在 title 与门禁详情面板
    const shortCommand = formatGateCommandLabel(command);
    const exitCode = ext.gateExitCode ?? node.meta?.exitCode;
    const metaDuration = ext.gateDurationMs ?? node.meta?.durationMs;
    const durationMs =
      typeof metaDuration === 'number' ? metaDuration : node.durationMs;
    const gateExitText = `exit ${exitCode !== undefined ? String(exitCode) : '—'}`;
    const gateDurationText = formatDurationMs(durationMs);
    const rawDurationMs =
      typeof durationMs === 'number' && Number.isFinite(durationMs)
        ? durationMs
        : undefined;
    // 副标题严格去重：通过/失败、exit、耗时等已展示文本绝不再重复渲染第二遍；
    // v2.1.1：后端子标题里的原始毫秒数（如 148704ms）与卡片中部 2m 28s 重复，彻底剔除
    const gateSubtitleRaw = dedupeDisplaySubtitle(node.subtitle, [
      gatePassed ? '门禁通过' : '门禁失败',
      gatePassed ? '通过' : '失败',
      gateExitText,
      exitCode !== undefined ? `exit=${exitCode}` : '',
      gateDurationText,
      rawDurationMs !== undefined ? `${rawDurationMs}ms` : '',
      rawDurationMs !== undefined ? `${Math.round(rawDurationMs)}ms` : '',
      shortCommand,
      command,
      '0-Token 门禁',
      gateKindMeta.label,
      CANONICAL_STATUS_META[canonicalStatus].label,
    ]);
    const gateSubtitle = stripGateDurationNoise(gateSubtitleRaw);
    if (activeDensity === 'minimal') {
      return (
        <>
          <div className="dag-node-title-row">
            <span className={`dot ${nodeDotClass(canonicalStatus)}`} />
            <span
              className={`dag-kind-badge gate-kind-badge gate-kind-${gateKind}`}
              title={`${gateKindMeta.label}：${gateKindMeta.description}`}
            >
              {gateKindMeta.label}
            </span>
            <strong className="dag-node-title dag-gate-cmd" title={command}>
              {shortCommand || '门禁检查'}
            </strong>
            <span
              className={`verdict-badge ${
                gatePassed ? 'verdict-badge-pass' : 'verdict-badge-reject'
              }`}
            >
              {gatePassed ? '通过' : '失败'}
            </span>
          </div>
          <div className="dag-node-meta dag-gate-meta">
            <span>{gateExitText}</span>
            <span>{gateDurationText}</span>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="dag-node-head">
          <span
            className={`dag-kind-badge gate-kind-badge gate-kind-${gateKind}`}
            title={`${gateKindMeta.label}：${gateKindMeta.description}`}
          >
            {gateKindMeta.label}
          </span>
          <span className="spacer" />
          <span className={`badge status-${canonicalStatus}`}>
            {CANONICAL_STATUS_META[canonicalStatus].label}
          </span>
          <span
            className={`verdict-badge ${
              gatePassed ? 'verdict-badge-pass' : 'verdict-badge-reject'
            }`}
          >
            {gatePassed ? '门禁通过' : '门禁失败'}
          </span>
        </div>
        <strong className="dag-node-title dag-gate-cmd" title={command}>
          {shortCommand || '门禁检查'}
        </strong>
        <div className="dag-node-meta dag-gate-meta">
          <span>{gateExitText}</span>
          <span>{gateDurationText}</span>
        </div>
        {gateSubtitle && (
          <div className="dag-activity-line" title={gateSubtitle}>
            {gateSubtitle}
          </div>
        )}
      </>
    );
  };

  const renderDagNode = (layoutNode: DagLayoutNode) => {
    const node = dagNodeMap.get(layoutNode.id);
    if (!node) return null;
    const agent =
      node.kind === 'agent' || node.agentId
        ? agentsById.get(node.agentId ?? node.id)
        : undefined;
    const active = isNodeActive(node);
    const kindClass = `dag-node-kind-${node.kind.replace(/_/g, '-')}`;
    const canonicalStatus = nodeCanonicalStatus(node);
    /**
     * v2.2.2：流水线正在干活（hasRunningNodes）时：
     * - running 节点：全彩主焦点高亮 + 呼吸动效（.dag-node-active-focus）；
     * - failed 节点：保留轻微醒目红边提示，但弱于 running 主焦点（.dag-node-failed-muted）；
     * - 其余非活跃节点（completed / pending / paused / 门禁 / 外部宿主等）：灰化降噪（.dag-node-inactive-dim），
     *   悬停或选中（.is-selected）时平滑恢复全彩；
     * - 全部节点已收尾（hasRunningNodes === false）时一律不加类，恢复正常全彩复盘。
     */
    const activityClass = !hasRunningNodes
      ? ''
      : canonicalStatus === 'running'
        ? 'dag-node-active-focus'
        : canonicalStatus === 'failed'
          ? 'dag-node-failed-muted'
          : 'dag-node-inactive-dim';
    // v1.2.0：待激活内部主 Agent 使用轻量虚线样式，与启用真实 项目经理-Max 后的暖金实线枢纽明显区分
    const nodeExt = node as DagNodeWithV110;
    const isVirtualBoss = node.kind === 'internal_boss' && nodeExt.isVirtual === true;
    const isClickable = node.kind !== 'agent' || Boolean(onSelectAgent);
    const tooltipTitle =
      node.kind === 'internal_boss'
        ? formatAgentDisplayName({
            displayName: nodeExt.displayName,
            isInternalBoss: true,
            kind: node.kind,
            isVirtual: nodeExt.isVirtual,
            title: node.title,
            id: node.id,
          })
        : node.title;
    const tooltipSubtitle = isVirtualBoss
      ? VIRTUAL_BOSS_SUBINFO
      : node.kind === 'external_host'
        ? cleanExternalHostSubtitle(node.subtitle)
        : node.kind === 'gate'
          ? stripGateDurationNoise(node.subtitle)
          : node.subtitle;
    const retryChain = layoutNode.retryChain;
    const gateChain = layoutNode.gateChain;
    const expandedChainRoot =
      layoutNode.chainRootId && expandedChains.has(layoutNode.chainRootId)
        ? layoutNode.chainRootId
        : undefined;
    return (
      <div
        key={node.id}
        className={`dag-node ${kindClass} dag-node-status-${canonicalStatus} ${
          active ? 'dag-node-active is-selected' : ''
        } ${activityClass} ${node.kind === 'agent' ? 'clickable' : ''} ${
          isVirtualBoss ? 'dag-node-virtual' : ''
        }`}
        style={{
          left: layoutNode.x,
          top: layoutNode.y,
          width: layoutNode.width,
          height: layoutNode.height,
        }}
        role={isClickable ? 'button' : undefined}
        tabIndex={isClickable ? 0 : undefined}
        aria-pressed={active}
        title={`${tooltipTitle}${tooltipSubtitle ? `\n${tooltipSubtitle}` : ''}\n${
          flowExpanded ? '单击高亮上下游连线 · 双击弹出悬浮详情' : '点击查看详情'
        }`}
        onClick={() => handleSelectNode(node)}
        onKeyDown={(e) => handleNodeKeyDown(e, node)}
        onMouseEnter={() => setHoveredNodeId(node.id)}
        onMouseLeave={() =>
          setHoveredNodeId((cur) => (cur === node.id ? undefined : cur))
        }
        onDoubleClick={(e) => {
          // v1.4.0：仅全屏图谱模式下双击弹出悬浮详情抽屉，不打断全屏图谱浏览
          if (!flowExpanded || !onNodeDoubleClick) return;
          e.stopPropagation();
          onNodeDoubleClick(node);
        }}
      >
        {/* v1.2.0：固定 4 类节点分发（external_host / internal_boss / agent / gate） */}
        {node.kind === 'external_host'
          ? renderHostNode(node)
          : node.kind === 'internal_boss'
            ? renderBossNode(node)
            : node.kind === 'gate'
              ? renderGateNode(node)
              : renderAgentNode(node, agent)}
        {activeDensity === 'detail' && retryChain && (
          <button
            type="button"
            className="dag-retry-chain-btn"
            title={`该任务链共执行 ${retryChain.count} 次（${retryChain.summaryText}），点击在原位横向展开每次尝试`}
            aria-expanded={false}
            onClick={(e) => {
              e.stopPropagation();
              toggleChain(retryChain.rootId);
            }}
            onKeyDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {retryChain.summaryText} · ▸ 展开
          </button>
        )}
        {gateChain && (
          <button
            type="button"
            className="dag-gate-chain-btn"
            title={`同名门禁已折叠为 1 张卡片（${gateChain.summaryText}），点击原地横向展开全部 ${gateChain.count} 次执行`}
            aria-expanded={false}
            onClick={(e) => {
              e.stopPropagation();
              toggleChain(gateChain.groupKey);
            }}
            onKeyDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {gateChain.summaryText} · ▸ 展开
          </button>
        )}
        {expandedChainRoot && (
          <button
            type="button"
            className="dag-retry-collapse-btn"
            title="收起该重试链为最新代表节点"
            aria-expanded={true}
            onClick={(e) => {
              e.stopPropagation();
              toggleChain(expandedChainRoot);
            }}
            onKeyDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            ▾ 收起
          </button>
        )}
      </div>
    );
  };

  const showGraph = Boolean(layout && layout.nodes.length > 0);

  return (
    <div
      className={`swarm-board dag-board dag-density-${activeDensity} ${
        activeDag && !hasInternalBossNode ? 'dag-board-two-layer' : ''
      } ${expanded || flowExpanded ? 'dag-board-expanded' : ''} ${
        flowExpanded ? 'dag-board-fullscreen' : ''
      }`}
    >
      {/* v2.1.0：工作流编排公示条（仅当流水线携带 Workflow 模式时由 App 注入；旧流水线为 null 不占位） */}
      {workflowPlanStrip}
      {/* 顶部紧凑图例与主/子账单概要条 */}
      {(pipeline ||
        activeDag ||
        onOpenBoss ||
        onToggleExpand ||
        onToggleFlowExpand ||
        onDensityChange ||
        density) && (
        <div className="dag-topbar">
          <div className="dag-topbar-main">
            <div className="dag-summary-row">
              <span className="dag-node-count">
                DAG 动态流程图 · {nodeCount} 个节点
              </span>
              {billing ? (
                <span
                  className={`dag-billing-text ${billing.overBudget ? 'over' : ''}`}
                  title={`主模型（${hostKindLabel(billing.hostKind)}）${formatTokensCompact(billing.hostTokens)} tok，占 ${formatPercentValue(billing.hostRatio)}（口径：${hostTokenSourceLabel(billing.hostTokenSource)}）；AgentSidecar ${formatTokensCompact(billing.pinhaofanTokens)} tok，省流 ${formatPercentValue(billing.savedRatio)}；目标主占比 ≤ ${formatPercentValue(billing.targetStrongRatio)}`}
                >
                  主模型 {hostKindLabel(billing.hostKind)}{' '}
                  <strong>{formatTokensCompact(billing.hostTokens)}</strong>（占{' '}
                  <strong>{formatPercentValue(billing.hostRatio)}</strong>） · AgentSidecar{' '}
                  <strong>{formatTokensCompact(billing.pinhaofanTokens)}</strong>（省流{' '}
                  <strong>{formatPercentValue(billing.savedRatio)}</strong>）
                </span>
              ) : (
                <span className="dag-billing-text muted">暂无主/子占比数据</span>
              )}
            </div>
            {billing && (
              <div className="swarm-ratio-bar dag-billing-bar" aria-hidden="true">
                <span
                  className="swarm-ratio-strong"
                  style={{ width: `${clampedHostPct}%` }}
                />
                <span
                  className="swarm-ratio-cheap"
                  style={{ width: `${100 - clampedHostPct}%` }}
                />
              </div>
            )}
            <div className="dag-legend-row">
              <div className="dag-status-legend" aria-label="节点状态图例">
                {CANONICAL_NODE_STATUSES.map((status) => (
                  <span className="dag-legend-item" key={status}>
                    <i
                      className={`dot ${nodeDotClass(status)}`}
                      aria-hidden="true"
                    />
                    {CANONICAL_STATUS_META[status].label}
                  </span>
                ))}
              </div>
              <div className="dag-legend" aria-label="有向边图例">
                {CANONICAL_EDGE_KINDS.map((kind) => (
                  <span className="dag-legend-item" key={kind}>
                    <i
                      className={`dag-legend-dot dag-legend-kind-${kind}`}
                      aria-hidden="true"
                    />
                    {CANONICAL_EDGE_META[kind].label}
                  </span>
                ))}
              </div>
            </div>
          </div>
          <div className="dag-topbar-actions">
            {/* v1.3.0：紧凑 3 段画布节点密度切换（极简 / 标准 / 详细） */}
            <div
              className="dag-density-switch"
              role="group"
              aria-label="画布节点密度"
              title="画布节点密度"
            >
              {DAG_DENSITY_OPTIONS.map(([key, label]) => {
                const spec = DAG_DENSITY_SPECS[key];
                return (
                  <button
                    key={key}
                    type="button"
                    className={`dag-density-btn ${
                      activeDensity === key ? 'active' : ''
                    }`}
                    aria-pressed={activeDensity === key}
                    title={`画布节点密度：${label}（${spec.nodeWidth}×${spec.nodeHeight}）`}
                    onClick={(e) => {
                      e.stopPropagation();
                      changeDensity(key);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            {/* v1.3.0：图谱全屏（与详情全屏互斥）→ 按钮变 ⤡ 退出全屏，并保留 ← 返回同屏 */}
            {flowExpanded && (
              <button
                type="button"
                className="dag-back-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  (onToggleFlowExpand ?? onToggleExpand)?.();
                }}
                title="返回同屏（还原之前的列表 / 流程图 / 详情组合）"
              >
                ← 返回同屏
              </button>
            )}
            {(onToggleFlowExpand || onToggleExpand) && (
              <button
                type="button"
                className={`dag-expand-btn ${
                  flowExpanded || expanded ? 'active' : ''
                }`}
                aria-pressed={flowExpanded || expanded}
                onClick={(e) => {
                  e.stopPropagation();
                  (onToggleFlowExpand ?? onToggleExpand)?.();
                }}
                title={
                  flowExpanded || expanded
                    ? '退出全屏图谱，精准还原之前的列表 / 流程图 / 详情组合'
                    : '全屏图谱：隐藏左侧列表与详情区，DAG 流程图画布 100% 铺满整个工作区'
                }
              >
                {flowExpanded || expanded ? '⤡ 退出全屏' : '⤢ 全屏图谱'}
              </button>
            )}
          </div>
        </div>
      )}

      {!pipeline && !activeDag ? (
        <div className="swarm-empty">
          暂无活跃流水线：派发子 Agent 或从总控直接派单后，将在此实时展示动态 DAG 流程图。
        </div>
      ) : !showGraph || !layout ? (
        <div className="swarm-empty">
          暂无动态 DAG 节点：派发子 Agent、运行 0-Token 门禁或启用项目经理-Max 后，将在此按真实拓扑自动生成节点与有向边。
        </div>
      ) : (
        <div className="swarm-dag-scroll">
          <div
            className="dag-canvas"
            style={{ width: layout.width, height: layout.height }}
            onMouseLeave={() => setHoveredNodeId(undefined)}
          >
            {/* v1.1.0 赛马对比组包围盒（最底层极淡紫色虚线圆角框） */}
            {layout.raceGroups.map((group) => (
              <div
                key={`race-group-${group.groupId}`}
                className="dag-race-group"
                style={{
                  left: group.x,
                  top: group.y,
                  width: group.width,
                  height: group.height,
                }}
                aria-hidden="true"
              >
                <span className="dag-race-group-label">赛马对比组</span>
              </div>
            ))}
            {/* v1.1.0 三层水平分组标识带：外部层 / 内部主控 / 执行与门禁；v2.2.1 直派两层模式自动隐藏空的内部主控泳道 */}
            {visibleBands.map((band) => (
              <div
                key={band.key}
                className={`dag-band dag-band-${band.key}`}
                style={{
                  top: Math.max(4, band.y - 12),
                  height: band.height + 16,
                }}
                aria-hidden="true"
              >
                <span className="dag-band-label">{band.label}</span>
              </div>
            ))}
            <svg
              className="dag-edges-svg"
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              <defs>
                {CANONICAL_EDGE_KINDS.map((kind) => (
                  <marker
                    key={kind}
                    id={`dag-arrow-${kind}`}
                    viewBox="0 0 10 10"
                    refX="8.6"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto"
                  >
                    <path
                      d="M 0 0 L 10 5 L 0 10 z"
                      className={`dag-arrow-kind-${kind}`}
                    />
                  </marker>
                ))}
              </defs>
              {layout.edges.map((edge) => {
                const flowing = isEdgeFlowing(edge);
                return (
                  <path
                    key={edge.id}
                    d={edge.path}
                    className={`dag-edge dag-edge-kind-${edge.canonicalKind} dag-edge-${edge.emphasis}${
                      flowing ? ' dag-edge-flowing' : ''
                    }${isEdgeFocused(edge) ? ' dag-edge-focused' : ''}${
                      isEdgeDimmed(edge) ? ' dag-edge-dimmed' : ''
                    }`}
                    fill="none"
                    markerEnd={edge.markerEnd}
                    data-edge-kind={edge.canonicalKind}
                    data-reversed={edge.reversed ? '1' : undefined}
                  />
                );
              })}
            </svg>
            {layout.edges.map((edge) => {
              const gateInbound = isGateInboundEdge(edge);
              const labelText = edgeDisplayLabel(edge);
              if (!labelText) return null;
              if (gateInbound) {
                // v2.2.0：多条并行边汇聚同一门禁时只保留一个「验证」标签，避免互相遮挡
                if (!gateLabelEdgeIds.has(edge.id)) return null;
              } else if (
                !focusNodeId &&
                !KEY_EDGE_LABEL_KINDS.has(edge.canonicalKind)
              ) {
                // v1.4.0：无聚焦时高频 assign / handoff 边不挂满屏重复椭圆标签，仅关键语义边精简展示
                return null;
              }
              const focused = isEdgeFocused(edge);
              const dimmed = isEdgeDimmed(edge);
              return (
                <span
                  key={`label-${edge.id}`}
                  className={`dag-edge-label dag-edge-label-kind-${edge.canonicalKind} dag-edge-label-${edge.emphasis}${
                    gateInbound ? ' dag-edge-label-gate-verify' : ''
                  }${focused ? ' dag-edge-focused' : ''}${
                    dimmed ? ' dag-edge-dimmed' : ''
                  }`}
                  style={{ left: edge.labelX, top: edge.labelY }}
                  title={labelText}
                >
                  {labelText}
                </span>
              );
            })}
            {layout.nodes.map((layoutNode) => renderDagNode(layoutNode))}
          </div>
        </div>
      )}
    </div>
  );
}
