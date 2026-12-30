// v1.0.0 动态 DAG 自动拓扑布局引擎（纯函数，0-Token，无 DOM 依赖）
// v1.1.0：三层架构分组带、同链重试折叠/展开、拟人化命名与真实元信息显示辅助
// v1.2.0：固定 4 类节点（external_host / internal_boss / agent / gate）分层硬约束与分组带顶部留白
import type {
  AgentRunRecord,
  DagEdge,
  DagEdgeKind,
  DagNode,
  FailureDiagnosis,
  PipelineGraph,
  PipelineRecord,
} from '../src/shared/types.js';
import { agentHarnessLabel } from './billing.js';

export type DagLayoutDirection = 'TB' | 'LR';
export type DagEdgeEmphasis = NonNullable<DagEdge['emphasis']>;

/* ------------------ v1.2.0 固定 4 类节点（彻底移除 report_boss / report_host / completed 假节点） ------------------ */

export type DagNodeKindV120 = 'external_host' | 'internal_boss' | 'agent' | 'gate';

export const DAG_NODE_KINDS_V120: readonly DagNodeKindV120[] = [
  'external_host',
  'internal_boss',
  'agent',
  'gate',
];

/**
 * 将任意历史 / 别名字符串归一化为固定 4 类节点类型：
 * 仅 external_host / internal_boss / gate 原样保留，其余（含历史 report_boss / report_host / completed）安全兜底为 agent。
 */
export function normalizeDagNodeKind(raw?: string | null): DagNodeKindV120 {
  const key = (raw ?? '').trim().toLowerCase();
  if (key === 'external_host') return 'external_host';
  if (key === 'internal_boss') return 'internal_boss';
  if (key === 'gate') return 'gate';
  return 'agent';
}

/* ------------------ v1.1.0 唯一 6 态节点状态枚举（与后端 100% 对齐，含老数据兜底） ------------------ */

export type CanonicalNodeStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'waiting_host';

export const CANONICAL_NODE_STATUSES: readonly CanonicalNodeStatus[] = [
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'waiting_host',
];

export const CANONICAL_STATUS_META: Record<
  CanonicalNodeStatus,
  { label: string }
> = {
  pending: { label: '未开始' },
  running: { label: '执行中' },
  paused: { label: '已暂停' },
  completed: { label: '执行结束' },
  failed: { label: '执行失败' },
  waiting_host: { label: '待主控处理' },
};

const NODE_STATUS_ALIASES: Record<string, CanonicalNodeStatus> = {
  pending: 'pending',
  queued: 'pending',
  waiting: 'pending',
  idle: 'pending',
  ready: 'pending',
  created: 'pending',
  running: 'running',
  active: 'running',
  working: 'running',
  in_progress: 'running',
  paused: 'paused',
  aborted: 'paused',
  cancelled: 'paused',
  canceled: 'paused',
  interrupted: 'paused',
  stopped: 'paused',
  completed: 'completed',
  done: 'completed',
  passed: 'completed',
  pass: 'completed',
  success: 'completed',
  ok: 'completed',
  failed: 'failed',
  error: 'failed',
  fail: 'failed',
  timeout: 'failed',
  timed_out: 'failed',
  waiting_host: 'waiting_host',
  needs_host_review: 'waiting_host',
  host_review: 'waiting_host',
  // 与 src/shared/types.ts 后端 normalizeNodeStatus 对齐：needs_action 归入 pending 族
  needs_action: 'pending',
};

/** 将任意历史/别名字符串归一化为唯一 6 态枚举；未知值安全兜底为 pending */
export function normalizeNodeStatus(
  raw?: string | null,
): CanonicalNodeStatus {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return NODE_STATUS_ALIASES[key] ?? 'pending';
}

/* ------------------ v1.1.0 唯一 8 种连线语义枚举（与后端 100% 对齐） ------------------ */

export type CanonicalEdgeKind =
  | 'assign'
  | 'race'
  | 'handoff'
  | 'review'
  | 'retry'
  | 'rework'
  | 'report'
  | 'delegate';

export const CANONICAL_EDGE_KINDS: readonly CanonicalEdgeKind[] = [
  'assign',
  'race',
  'handoff',
  'review',
  'retry',
  'rework',
  'report',
  'delegate',
];

export interface CanonicalEdgeMeta {
  label: string;
  description: string;
  dashed: boolean;
  colorRole: CanonicalEdgeKind;
  emphasis: DagEdgeEmphasis;
  /** 线型：solid=实线 / dashed=虚线 / long-dash=长虚线 */
  lineStyle: 'solid' | 'dashed' | 'long-dash';
}

export const CANONICAL_EDGE_META: Record<CanonicalEdgeKind, CanonicalEdgeMeta> = {
  assign: {
    label: '分工',
    description: '不同任务分别派给多个 Agent 各做一件事',
    dashed: false,
    colorRole: 'assign',
    emphasis: 'normal',
    lineStyle: 'solid',
  },
  race: {
    label: '赛马',
    description: '同一任务同时派给多个 Agent 并行竞争择优',
    dashed: true,
    colorRole: 'race',
    emphasis: 'normal',
    lineStyle: 'long-dash',
  },
  handoff: {
    label: '交接',
    description: '上游完成后按顺序交接给下游（如规划→实现→测试）',
    dashed: false,
    colorRole: 'handoff',
    emphasis: 'normal',
    lineStyle: 'solid',
  },
  review: {
    label: '审核',
    description: '执行完成后交给对应专属审核员审核',
    dashed: false,
    colorRole: 'review',
    emphasis: 'normal',
    lineStyle: 'solid',
  },
  retry: {
    label: '重试',
    description: '同一节点失败或打断后的续跑 / 重试',
    dashed: true,
    colorRole: 'retry',
    emphasis: 'retry',
    lineStyle: 'dashed',
  },
  rework: {
    label: '打回',
    description: '审核或门禁未通过，打回执行者修复',
    dashed: true,
    colorRole: 'rework',
    emphasis: 'danger',
    lineStyle: 'dashed',
  },
  report: {
    label: '汇报',
    description: '完成后汇报给内部主 / 外部主或收口',
    dashed: true,
    colorRole: 'report',
    emphasis: 'report',
    lineStyle: 'dashed',
  },
  delegate: {
    label: '委派',
    description: '外部主将任务委托给内部主 Agent 统筹调度',
    dashed: false,
    colorRole: 'delegate',
    emphasis: 'normal',
    lineStyle: 'solid',
  },
};

/** 兼容旧 `spawn` / `parallel` / `next_phase` / 中文标签等全部归一到唯一 8 种连线语义（与 src/shared/types.ts 完全一致） */
export function normalizeEdgeKind(
  raw?: string | null,
  labelHint?: string | null,
): CanonicalEdgeKind {
  const key = (raw ?? '').trim().toLowerCase();
  const hint = (labelHint ?? '').trim().toLowerCase();
  if (key === '委派') return 'delegate';
  for (const kind of CANONICAL_EDGE_KINDS) {
    if (kind === key) return kind;
  }
  switch (key) {
    case 'delegate':
    case 'delegation':
      return 'delegate';
    case 'spawn':
      return 'assign';
    case 'parallel':
      return hint.includes('赛马') || hint.includes('race') ? 'race' : 'assign';
    case 'next_phase':
    case 'nextphase':
    case 'next-phase':
    case 'continue':
    case 'chain':
    case 'gate':
    case 'gate_pass':
      return 'handoff';
    case 'review_pair':
    case 'review_pass':
    case 'audit':
      return 'review';
    case 'auto_retry':
    case 'auto_continue':
    case 'resume':
      return 'retry';
    case 'repair':
    case 'reject':
    case 'fix_loop':
    case 'gate_fail':
    case 'review_reject':
      return 'rework';
    case 'report_boss':
    case 'report_host':
    case 'complete':
    case 'completed':
    case 'finish':
      return 'report';
    default:
      break;
  }
  const text = `${raw ?? ''} ${labelHint ?? ''}`.toLowerCase();
  if (text.includes('委派')) return 'delegate';
  if (text.includes('赛马')) return 'race';
  if (text.includes('审核') || text.includes('审查')) return 'review';
  if (text.includes('打回') || text.includes('修复')) return 'rework';
  if (text.includes('重试') || text.includes('续跑')) return 'retry';
  if (text.includes('汇报') || text.includes('收口') || text.includes('完成')) {
    return 'report';
  }
  if (text.includes('交接') || text.includes('下一阶段')) return 'handoff';
  return 'assign';
}

/* ------------------ v1.1.0 后端可选新字段（本地镜像，老数据可缺省） ------------------ */

export interface AgentNodeV110Extras {
  displayName?: string;
  harness?: string;
  actualModel?: string;
  rootAgentId?: string;
  allowHumanChat?: boolean;
  humanChatDisabledReason?: string;
  isInternalBoss?: boolean;
  canonicalStatus?: string;
  taskPattern?: string;
  taskGroup?: string;
  /** v1.2.0：是否待激活的内部主 Agent（未启用真实 Boss Agent，0 Token，仅用于轻量虚线样式区分） */
  isVirtual?: boolean;
  /** v1.2.0：审核结论（与进程状态严格分离） */
  reviewVerdict?: 'pass' | 'reject';
  /** v1.2.0：门禁结论（与进程状态严格分离） */
  gatePassed?: boolean;
  /** v1.2.0：失败/完成已汇报对象（取代旧 report_* 假节点） */
  reportedTo?: 'internal_boss' | 'external_host';
  /** v1.3.0：审核结论原因（审核通过 / 打回的具体说明） */
  reviewReason?: string;
  /** v1.3.0：门禁真实输出尾部日志 */
  gateOutputTail?: string;
  /** v1.3.0：门禁实际执行命令 */
  gateCommand?: string;
  /** v1.3.0：门禁退出码 */
  gateExitCode?: number;
  /** v1.3.0：门禁耗时（毫秒） */
  gateDurationMs?: number;
  /** v1.3.0：门禁检查目标 Agent 列表 */
  gateTargetAgentIds?: string[];
  /** v2.2.0：门禁分层（后端新字段：'build' | 'regression' | 'functional' | 'check'；历史数据可缺省） */
  gateKind?: string;
}

export interface AgentRunV110Extras {
  displayName?: string;
  harness?: string;
  actualModel?: string;
  allowHumanChat?: boolean;
  isInternalBoss?: boolean;
  parentAgentId?: string;
  taskPattern?: string;
  taskGroup?: string;
  parentAgentIds?: string[];
  /** v1.2.0：审核结论（与进程状态严格分离） */
  reviewVerdict?: 'pass' | 'reject';
  /** v1.3.0：审核通过 / 打回原因 */
  reviewReason?: string;
  /** v2.2.0：该子 Agent 触碰过的文件列表（后端新字段；缺失时按 phase 兜底判断） */
  filesTouched?: string[];
}

export interface DagEdgeV110Extras {
  canonicalKind?: string;
}

export type DagEdgeWithV110 = DagEdge & DagEdgeV110Extras;

export interface RoleSpecV110Extras {
  allowHumanChat?: boolean;
}

export type DagNodeWithV110 = DagNode & AgentNodeV110Extras;
export type AgentRunWithV110 = AgentRunRecord & AgentRunV110Extras;

/* ------------------ v1.1.0 拟人化命名与真实元信息显示辅助 ------------------ */

const UUID_SHAPE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 判断字符串是否为冰冷 UUID 形状（外部主会话 / 节点 ID 兜底识别） */
export function isUuidLike(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return UUID_SHAPE_RE.test(trimmed);
}

const AGENT_NAME_POOL = [
  'Alex',
  'Luna',
  'Ava',
  'Nova',
  'Kai',
  'Iris',
  'Leo',
  'Mia',
  'Ray',
  'Zoe',
  'Finn',
  'Juno',
] as const;

const ARCHETYPE_ROLE_LABELS: Record<string, string> = {
  manager: '项目经理',
  executor: '程序员',
  reviewer: '审核员',
  custom: '助手',
};

function stableHash(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function pickAgentName(seed: string, forceMax = false): string {
  if (forceMax) return 'Max';
  const index = stableHash(seed) % AGENT_NAME_POOL.length;
  return AGENT_NAME_POOL[index]!;
}

export interface AgentDisplayInput {
  displayName?: string;
  roleLabel?: string;
  title?: string;
  archetype?: string;
  isInternalBoss?: boolean;
  /** v1.6.0：DAG 节点类型（internal_boss 统一拟人化称呼） */
  kind?: string;
  /** v1.6.0：未激活虚拟内部主节点（同样统一拟人化称呼） */
  isVirtual?: boolean;
  id?: string;
  agentId?: string;
  roleId?: string;
}

/** 泛化技术称呼（不含拟人角色名）：内部主节点遇到这类 displayName 时统一兜底为「项目经理-Max」 */
const GENERIC_BOSS_NAME_RE =
  /^(内部主(\s*Agent)?|内部主\s*Agent\s*[（(][^）)]*[)）])(\s*[·\-—：:].*)?$/i;

/**
 * 拟人化展示名：
 * - 优先后端下发的真实 displayName（UUID 形状或泛化技术称呼「内部主 Agent」忽略）；
 * - 老数据缺失时，基于 kind / isVirtual / roleLabel / archetype / isInternalBoss / id 做确定性兜底，
 *   内部主统一称呼 `项目经理-Max`，子 Agent 形如 `程序员-Alex`，绝不截断为 `C...`。
 */
export function formatAgentDisplayName(
  input?: AgentDisplayInput | null,
): string {
  if (!input) return '子 Agent';
  const displayName =
    typeof input.displayName === 'string' ? input.displayName.trim() : '';

  const archetype = (input.archetype ?? '').trim().toLowerCase();
  const rawRole = (input.roleLabel ?? input.title ?? '').trim();
  const roleHead = rawRole
    ? rawRole.split(/[（(]/)[0]?.trim() || rawRole
    : '';
  const seed =
    input.id ?? input.agentId ?? input.roleId ?? roleHead ?? archetype ?? 'agent';

  // v1.6.0：isVirtual 仅在 kind === 'internal_boss' 时生效；外部主（external_host）绝不走内部主拟人名分支
  const isBoss =
    input.kind !== 'external_host' &&
    (input.isInternalBoss === true ||
      input.kind === 'internal_boss' ||
      (input.kind === 'internal_boss' && input.isVirtual === true) ||
      archetype === 'manager' ||
      /内部主\s*Agent|项目经理|内部老大|主控/.test(roleHead) ||
      /^内部主(\s*Agent)?(\s*[·\-—].*)?$/i.test(roleHead));
  if (isBoss) {
    // v1.6.0：内部主（含未激活 isVirtual）统一拟人化称呼；已有真实自定义 displayName 时保留
    const genericBossDisplay =
      !displayName ||
      isUuidLike(displayName) ||
      GENERIC_BOSS_NAME_RE.test(displayName);
    if (!genericBossDisplay) return displayName;
    return '项目经理-Max';
  }
  if (displayName && !isUuidLike(displayName)) return displayName;

  // 已带拟人名（如 `程序员-Alex`）直接保留
  if (roleHead && !isUuidLike(roleHead) && roleHead.includes('-')) {
    const [headPart, namePart] = roleHead.split('-');
    if (headPart?.trim() && namePart?.trim()) return roleHead;
  }

  let role = '';
  if (roleHead && !isUuidLike(roleHead) && roleHead !== '子 Agent') {
    // 不截断拟人名 / 真实角色名，交给 CSS overflow-wrap 优雅换行
    role = roleHead;
  }
  if (!role) role = ARCHETYPE_ROLE_LABELS[archetype] ?? '助手';
  const name = pickAgentName(`${seed}|${role}|${archetype}`);
  return `${role}-${name}`;
}

export interface AgentModelMetaInput {
  harness?: string;
  actualModel?: string;
  model?: string;
  adapter?: string;
}

/**
 * 模型元信息：明确分开 `Harness · 真实模型原名`（如 `Reasonix · deepseek-flash-1214`）。
 * actualModel 优先于 model，且原样直出，严禁手工翻译或截断覆盖。
 */
export function formatAgentModelMeta(
  input?: AgentModelMetaInput | null,
): string {
  if (!input) return '—';
  const harness =
    (typeof input.harness === 'string' ? input.harness.trim() : '') ||
    agentHarnessLabel(input.adapter);
  const model =
    (typeof input.actualModel === 'string' ? input.actualModel.trim() : '') ||
    (typeof input.model === 'string' ? input.model.trim() : '');
  if (harness && model) return `${harness} · ${model}`;
  if (model) return model;
  if (harness) return harness;
  return '—';
}

export interface ExternalHostLabelInput {
  label?: string;
  title?: string;
  hostConversationTitle?: string;
  hostKind?: string;
}

/**
 * 外部主 Agent（external_host）友好显示：
 * 优先外部主会话真实名称；纯 UUID 形状则友好显示为 `<宿主> 主会话`，绝不展示冰冷 UUID。
 */
export function formatExternalHostLabel(input: ExternalHostLabelInput): {
  hostKindName: string;
  sessionName: string;
} {
  const kind = (input.hostKind ?? '').trim();
  const lower = kind.toLowerCase();
  const hostKindName = !kind
    ? '外部宿主'
    : lower === 'codex'
      ? 'Codex'
      : lower === 'antigravity'
        ? 'Antigravity'
        : kind;
  const generic = /^(外部主\s*AI|外部宿主)(\s*[（(][^）)]*[)）])?(\s*入口)?$/;
  const candidates = [input.label, input.hostConversationTitle, input.title]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v && !isUuidLike(v) && !generic.test(v));
  const sessionName = candidates[0] || `${hostKindName} 主会话`;
  return { hostKindName, sessionName };
}

/**
 * 清理外部主卡片/节点里可能重复拼接的「主会话 Token」提示：
 * 后端老数据 subtitle 可能自带 `主会话 Token: 13.0k · 主会话 Token: ...`，
 * 展示层已单独渲染主会话 Token，这里只保留其它稀疏信息，彻底去重。
 */
export function cleanExternalHostSubtitle(
  subtitle?: string | null,
): string {
  if (typeof subtitle !== 'string') return '';
  const cleaned = subtitle
    // v2.1.1：后端无消耗时的空占位兜底文案（主会话括号提示）直接清空，无真实消耗时绝不渲染
    .replace(/主会话\s*[（(]\s*\u5c1a\u672a\u8bb0\u5f55\u6d88\u8017\s*[）)]/gi, '')
    .replace(/\u5c1a\u672a\u8bb0\u5f55\u6d88\u8017/gi, '')
    .replace(/主会话\s*Token\s*[:：]?\s*0(?![.\d])/gi, '')
    .replace(/主会话\s*Token\s*[:：]?[^·;；\n]*/gi, '')
    .replace(/\s*[·;；|]\s*(?=[·;；|])/g, ' ')
    .replace(/^[\s·;；|,，]+|[\s·;；|,，]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned || /^主会话$/.test(cleaned)) return '';
  return cleaned;
}

function normalizeDisplayText(value?: string | null): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 卡片副标题 / 次行严格去重：
 * - 候选文本为空、与任一已展示文本完全相同或被已展示文本包含时返回空串；
 * - 候选由「·」分隔为多段信息时，仅剔除与已展示文本重复的片段，保留其余信息；
 * - 确保同一条信息在同一张卡片中绝不重复出现 2 遍。
 */
export function dedupeDisplaySubtitle(
  candidate?: string | null,
  shown?: Array<string | null | undefined>,
): string {
  const text = normalizeDisplayText(candidate);
  if (!text) return '';
  const shownList = (shown ?? [])
    .map((value) => normalizeDisplayText(value))
    .filter((value) => value && value !== '—');
  if (shownList.length === 0) return text;
  if (shownList.some((seen) => seen === text || seen.includes(text))) {
    return '';
  }
  const isCovered = (value: string): boolean =>
    shownList.some(
      (seen) =>
        seen === value || seen.includes(value) || value.includes(seen),
    );
  const parts = text
    .split(/\s*[·|・]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    return isCovered(text) ? '' : text;
  }
  const kept: string[] = [];
  const seenParts = new Set<string>();
  for (const part of parts) {
    if (seenParts.has(part)) continue;
    seenParts.add(part);
    if (isCovered(part)) continue;
    kept.push(part);
  }
  return kept.join(' · ');
}

/* ------------------ v1.1.0 同链重试折叠/展开 ------------------ */

export type DagNodeStatus = DagNode['status'];

export interface RetryChainSummary {
  rootId: string;
  count: number;
  failedCount: number;
  runningCount: number;
  completedCount: number;
  pausedCount: number;
  latestStatus: DagNodeStatus;
  /** 例如：执行 3 次 · 2 失败 / 1 成功 */
  summaryText: string;
  memberIds: string[];
  attempts: number[];
}

export interface RetryChainGroup {
  rootId: string;
  /** 折叠态代表节点（最新一次尝试） */
  representativeId: string;
  /** 按 attempt 升序排列的全体成员（含代表） */
  members: DagNode[];
  summary: RetryChainSummary;
}

function nodeAttempt(node: DagNode): number {
  const direct = (node as DagNode & { attempt?: unknown }).attempt;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
    return direct;
  }
  const metaAttempt = node.meta?.attempt;
  if (
    typeof metaAttempt === 'number' &&
    Number.isFinite(metaAttempt) &&
    metaAttempt > 0
  ) {
    return metaAttempt;
  }
  if (typeof metaAttempt === 'string') {
    const parsed = Number(metaAttempt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 1;
}

function explicitRootAgentId(node: DagNode): string | undefined {
  const direct = (node as DagNode & AgentNodeV110Extras).rootAgentId;
  if (typeof direct === 'string' && direct.trim() && direct.trim() !== node.id) {
    return direct.trim();
  }
  const metaRoot = node.meta?.rootAgentId;
  if (
    typeof metaRoot === 'string' &&
    metaRoot.trim() &&
    metaRoot.trim() !== node.id
  ) {
    return metaRoot.trim();
  }
  return undefined;
}

function buildRetryChainSummary(
  rootId: string,
  members: DagNode[],
): RetryChainSummary {
  let failedCount = 0;
  let runningCount = 0;
  let completedCount = 0;
  let pausedCount = 0;
  for (const member of members) {
    switch (member.status) {
      case 'failed':
        failedCount += 1;
        break;
      case 'completed':
        completedCount += 1;
        break;
      case 'running':
        runningCount += 1;
        break;
      default:
        pausedCount += 1;
        break;
    }
  }
  const latest = members[members.length - 1]!;
  const parts: string[] = [];
  if (failedCount > 0) parts.push(`${failedCount} 失败`);
  if (completedCount > 0) parts.push(`${completedCount} 成功`);
  if (runningCount > 0) parts.push(`${runningCount} 运行中`);
  if (pausedCount > 0) parts.push(`${pausedCount} 暂停`);
  const summaryText =
    parts.length > 0
      ? `执行 ${members.length} 次 · ${parts.join(' / ')}`
      : `执行 ${members.length} 次`;
  return {
    rootId,
    count: members.length,
    failedCount,
    runningCount,
    completedCount,
    pausedCount,
    latestStatus: latest.status,
    summaryText,
    memberIds: members.map((m) => m.id),
    attempts: members.map((m) => nodeAttempt(m)),
  };
}

/**
 * 将同一条重试链（>=2 个 agent 节点）聚合为链分组：
 * - 显式 `node.rootAgentId`（或 `meta.rootAgentId`）优先；
 * - 老数据兜底：`attempt >= 2` 时沿父边回溯找到同链根节点；
 * - 组内按 attempt 升序（同 attempt 保持输入顺序），代表节点取最新一次尝试。
 */
export function groupRetryChains(
  graph: PipelineGraph | undefined | null,
): RetryChainGroup[] {
  const rawNodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
  const rawEdges = graph && Array.isArray(graph.edges) ? graph.edges : [];

  const nodes: DagNode[] = [];
  const seen = new Set<string>();
  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || !node.id) continue;
    if (node.kind !== 'agent') continue;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push(node);
  }
  if (nodes.length === 0) return [];

  const inputOrder = new Map<string, number>();
  nodes.forEach((n, idx) => inputOrder.set(n.id, idx));
  const nodeById = new Map<string, DagNode>();
  for (const node of nodes) nodeById.set(node.id, node);

  const preds = new Map<string, string[]>();
  for (const node of nodes) preds.set(node.id, []);
  for (const edge of rawEdges) {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
      continue;
    }
    if (edge.from === edge.to) continue;
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue;
    preds.get(edge.to)!.push(edge.from);
  }

  const groups = new Map<string, DagNode[]>();
  const memberRoot = new Map<string, string>();
  const pushMember = (rootId: string, node: DagNode) => {
    const list = groups.get(rootId);
    if (!list) {
      groups.set(rootId, [node]);
    } else if (!list.some((m) => m.id === node.id)) {
      list.push(node);
    }
    if (!memberRoot.has(node.id)) memberRoot.set(node.id, rootId);
  };

  const explicitRootOf = new Map<string, string>();
  for (const node of nodes) {
    const root = explicitRootAgentId(node);
    if (!root) continue;
    explicitRootOf.set(node.id, root);
  }
  for (const [childId, root] of explicitRootOf) {
    if (childId === root) continue;
    const child = nodeById.get(childId);
    if (child) pushMember(root, child);
    const rootNode = nodeById.get(root);
    if (rootNode) pushMember(root, rootNode);
  }

  const resolveRootByParents = (
    nodeId: string,
    guard: Set<string> = new Set(),
  ): string | undefined => {
    if (guard.has(nodeId)) return undefined;
    guard.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) return undefined;
    const explicit = explicitRootOf.get(nodeId);
    if (explicit) return explicit;
    const knownRoot = memberRoot.get(nodeId);
    if (knownRoot && knownRoot === nodeId) return nodeId;
    const myAttempt = nodeAttempt(node);
    for (const parentId of preds.get(nodeId) ?? []) {
      const parent = nodeById.get(parentId);
      if (!parent) continue;
      const parentAttempt = nodeAttempt(parent);
      const parentExplicit = explicitRootOf.get(parentId);
      if (parentExplicit) return parentExplicit;
      if (parentAttempt >= myAttempt) continue;
      const parentRoot = memberRoot.get(parentId);
      if (parentRoot) return parentRoot;
      if (parentAttempt <= 1) return parentId;
      const deeper = resolveRootByParents(parentId, guard);
      if (deeper) return deeper;
      return parentId;
    }
    return undefined;
  };

  for (const node of nodes) {
    if (explicitRootOf.has(node.id)) continue;
    if (memberRoot.has(node.id)) continue;
    if (nodeAttempt(node) < 2) continue;
    const root = resolveRootByParents(node.id);
    if (root) {
      // 老数据兜底：沿父边回溯命中的根节点本身也必须归入该重试链（否则链长度恒为 1 被丢弃）
      const rootNode = nodeById.get(root);
      if (rootNode) pushMember(root, rootNode);
      pushMember(root, node);
    }
  }

  const result: RetryChainGroup[] = [];
  for (const [rootId, members] of groups) {
    if (members.length < 2) continue;
    const ordered = [...members].sort((a, b) => {
      const diff = nodeAttempt(a) - nodeAttempt(b);
      if (diff !== 0) return diff;
      return (inputOrder.get(a.id) ?? 0) - (inputOrder.get(b.id) ?? 0);
    });
    result.push({
      rootId,
      representativeId: ordered[ordered.length - 1]!.id,
      members: ordered,
      summary: buildRetryChainSummary(rootId, ordered),
    });
  }
  result.sort(
    (a, b) =>
      (inputOrder.get(a.members[0]!.id) ?? 0) -
      (inputOrder.get(b.members[0]!.id) ?? 0),
  );
  return result;
}

/* ------------------ v1.4.0 同名门禁链折叠（默认折叠为 1 张代表卡） ------------------ */

export interface GateChainSummary {
  /** 规范化门禁命令（gateCommand || meta.command || title） */
  groupKey: string;
  count: number;
  passedCount: number;
  failedCount: number;
  /** 按时间升序（最早 → 最新）排列的全体门禁节点 ID */
  nodeIds: string[];
  /** 例如：执行 3 次 · 2 失败 / 1 通过 */
  summaryText: string;
}

export interface GateChainGroup {
  groupKey: string;
  /** 折叠态代表门禁节点（取最新一次执行） */
  representativeId: string;
  /** 按时间升序排列的全体成员（含代表） */
  members: DagNode[];
  summary: GateChainSummary;
}

function normalizeGateKeyText(raw?: string | null): string {
  return (raw ?? '')
    .replace(/^\s*0-Token\s*门禁\s*[·:：\-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function gateNodeGroupKey(node: DagNode): string {
  const ext = node as DagNodeWithV110;
  const extCommand =
    typeof ext.gateCommand === 'string' ? ext.gateCommand.trim() : '';
  const metaCommand =
    typeof node.meta?.command === 'string' ? node.meta.command.trim() : '';
  const title = typeof node.title === 'string' ? node.title.trim() : '';
  const normalized = normalizeGateKeyText(extCommand || metaCommand || title);
  return normalized || node.id;
}

function gateNodePassed(node: DagNode): boolean {
  const ext = node as DagNodeWithV110;
  if (typeof ext.gatePassed === 'boolean') return ext.gatePassed;
  const metaPassed = node.meta?.passed;
  if (typeof metaPassed === 'boolean') return metaPassed;
  if (metaPassed === 'true' || metaPassed === '1' || metaPassed === 1) return true;
  if (metaPassed === 'false' || metaPassed === '0' || metaPassed === 0) return false;
  return normalizeNodeStatus(ext.canonicalStatus || node.status) === 'completed';
}

function gateNodeSortTime(node: DagNode): number {
  const metaTs = node.meta?.ts;
  const candidates: unknown[] = [node.finishedAt, node.createdAt, metaTs];
  for (const value of candidates) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

/**
 * v1.4.0：将同类门禁节点（按规范化命令 gateCommand || title 分组，成员 >= 2）聚合为门禁链：
 * - 默认折叠态由布局引擎只放置最新一次执行的代表门禁卡；
 * - 组内按执行时间升序（无可解析时间时保持输入顺序），代表取最新一次；
 * - 摘要例如「执行 3 次 · 2 失败 / 1 通过」。
 */
export function groupGateChains(
  graph: PipelineGraph | undefined | null,
): GateChainGroup[] {
  const rawNodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
  const nodes: DagNode[] = [];
  const seen = new Set<string>();
  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || !node.id) continue;
    if (normalizeDagNodeKind(node.kind) !== 'gate') continue;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push(node);
  }
  if (nodes.length === 0) return [];

  const inputOrder = new Map<string, number>();
  nodes.forEach((node, idx) => inputOrder.set(node.id, idx));

  const buckets = new Map<string, DagNode[]>();
  for (const node of nodes) {
    const key = gateNodeGroupKey(node);
    const list = buckets.get(key);
    if (list) list.push(node);
    else buckets.set(key, [node]);
  }

  const groups: GateChainGroup[] = [];
  for (const [groupKey, members] of buckets) {
    if (members.length < 2) continue;
    const allTimed = members.every((member) =>
      Number.isFinite(gateNodeSortTime(member)),
    );
    const ordered = [...members].sort((a, b) => {
      if (allTimed) {
        const diff = gateNodeSortTime(a) - gateNodeSortTime(b);
        if (diff !== 0) return diff;
      }
      return (inputOrder.get(a.id) ?? 0) - (inputOrder.get(b.id) ?? 0);
    });
    let passedCount = 0;
    for (const member of ordered) {
      if (gateNodePassed(member)) passedCount += 1;
    }
    const failedCount = ordered.length - passedCount;
    const parts: string[] = [];
    if (failedCount > 0) parts.push(`${failedCount} 失败`);
    if (passedCount > 0) parts.push(`${passedCount} 通过`);
    const summaryText = `执行 ${ordered.length} 次${
      parts.length > 0 ? ` · ${parts.join(' / ')}` : ''
    }`;
    const summary: GateChainSummary = {
      groupKey,
      count: ordered.length,
      passedCount,
      failedCount,
      nodeIds: ordered.map((m) => m.id),
      summaryText,
    };
    groups.push({
      groupKey,
      representativeId: ordered[ordered.length - 1]!.id,
      members: ordered,
      summary,
    });
  }
  groups.sort((a, b) => {
    const aFirst = Math.min(
      ...a.members.map((m) => inputOrder.get(m.id) ?? Number.MAX_SAFE_INTEGER),
    );
    const bFirst = Math.min(
      ...b.members.map((m) => inputOrder.get(m.id) ?? Number.MAX_SAFE_INTEGER),
    );
    return aFirst - bFirst;
  });
  return groups;
}

/* ------------------ v1.4.0 传递约简（Transitive Reduction，消除冗余跨层斜线） ------------------ */

/** 不参与传递约简 / 永不被误删的语义边类型（仅对高频结构边 assign / handoff 执行传递约简） */
const TRANSITIVE_REDUCTION_EXCLUDED_KINDS: ReadonlySet<CanonicalEdgeKind> =
  new Set<CanonicalEdgeKind>([
    'report',
    'retry',
    'rework',
    'review',
    'race',
    'delegate',
  ]);

export interface ReduceTransitiveEdgesOptions {
  /** 额外保护的边类型（默认保护 report / retry / rework / review / race / delegate） */
  excludeKinds?: readonly CanonicalEdgeKind[];
}

/**
 * v1.4.0 标准传递约简（纯函数）：
 * - 仅在正向非回边（且非 report / retry / rework / review / race / delegate 语义边）组成的可约简子图上计算；
 * - 若已存在长度 >= 2 的有向路径 A → ... → B → ... → C，则移除冗余直连边 A → C；
 * - 回边（位于环上的边）以及 report / retry / rework / review / race / delegate 边永不误删；
 * - 保持原边顺序与对象引用，不修改入参。
 */
export function reduceTransitiveEdges<T extends DagEdge>(
  edges: readonly T[] | undefined | null,
  opts: ReduceTransitiveEdgesOptions = {},
): T[] {
  const list = Array.isArray(edges)
    ? edges.filter(
        (edge): edge is T =>
          Boolean(edge) &&
          typeof edge.from === 'string' &&
          typeof edge.to === 'string' &&
          edge.from !== edge.to,
      )
    : [];
  if (list.length < 2) return [...list];

  const excluded = new Set<CanonicalEdgeKind>(TRANSITIVE_REDUCTION_EXCLUDED_KINDS);
  for (const kind of opts.excludeKinds ?? []) excluded.add(kind);

  // 可约简子图邻接表（排除 report / retry / rework / review / race / delegate）
  const adjacency = new Map<string, string[]>();
  const reducibleIndexes: number[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const edge = list[i]!;
    const kind = edgeCanonicalKind(edge);
    if (excluded.has(kind)) continue;
    reducibleIndexes.push(i);
    const targets = adjacency.get(edge.from);
    if (targets) {
      if (!targets.includes(edge.to)) targets.push(edge.to);
    } else {
      adjacency.set(edge.from, [edge.to]);
    }
  }
  if (reducibleIndexes.length === 0) return [...list];

  /** 是否存在长度 >= 2 的替代路径 start → ... → target（可约简子图内） */
  const hasAlternativePath = (start: string, target: string): boolean => {
    const visited = new Set<string>();
    const stack: string[] = [];
    for (const next of adjacency.get(start) ?? []) {
      if (next === target) continue; // 直接边不算替代路径，必须经过至少一个中间节点
      if (visited.has(next)) continue;
      visited.add(next);
      stack.push(next);
    }
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === target) return true;
      for (const next of adjacency.get(current) ?? []) {
        if (next === target) return true;
        if (next === start) continue;
        if (visited.has(next)) continue;
        visited.add(next);
        stack.push(next);
      }
    }
    return false;
  };

  /** 边是否位于可约简子图的环上（保护回边不被误删） */
  const isOnCycle = (from: string, to: string): boolean => {
    const visited = new Set<string>();
    const stack = [...(adjacency.get(to) ?? [])];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === from) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of adjacency.get(current) ?? []) stack.push(next);
    }
    return false;
  };

  const redundant = new Set<number>();
  for (const index of reducibleIndexes) {
    const edge = list[index]!;
    if (isOnCycle(edge.from, edge.to)) continue;
    if (hasAlternativePath(edge.from, edge.to)) redundant.add(index);
  }
  return list.filter((_, index) => !redundant.has(index));
}

/* ------------------ 布局接口 ------------------ */

export interface DagLayoutOptions {
  /** TB=自上而下分层（默认，最贴合左侧分栏视野）；LR=从左到右分层 */
  direction?: DagLayoutDirection;
  /** v1.3.0：画布节点信息密度（极简 / 标准 / 详细），决定默认节点尺寸与间距 */
  density?: DagDensity;
  nodeWidth?: number;
  nodeHeight?: number;
  /** 同层并行节点之间的间距（TB 为横向，LR 为纵向） */
  nodeGap?: number;
  /** 相邻层之间的间距（预留平滑曲线与边标签空间） */
  layerGap?: number;
  /** 画布四周留白 */
  padding?: number;
  /** v1.1.0：已展开的重试链 rootId 集合（默认折叠，只放最新代表节点）；v1.4.0 起同时承载已展开的同名门禁组 groupKey */
  expandedChains?: ReadonlySet<string>;
}

/* ------------------ v1.3.0 画布 3 档信息密度 ------------------ */

export type DagDensity = 'minimal' | 'standard' | 'detail';

export const DAG_DENSITIES: readonly DagDensity[] = [
  'minimal',
  'standard',
  'detail',
] as const;

export interface DagDensitySpec {
  nodeWidth: number;
  nodeHeight: number;
  /** 同层节点间距 */
  nodeGap: number;
  /** 相邻层间距 */
  layerGap: number;
  /** 画布四周留白 */
  padding: number;
}

/** 三档密度规格：minimal(188×84) < standard(224×126) < detail(236×172)，尺寸与间距严格递增 */
export const DAG_DENSITY_SPECS: Record<DagDensity, DagDensitySpec> = {
  minimal: { nodeWidth: 188, nodeHeight: 84, nodeGap: 16, layerGap: 42, padding: 18 },
  standard: { nodeWidth: 224, nodeHeight: 126, nodeGap: 22, layerGap: 56, padding: 22 },
  detail: { nodeWidth: 236, nodeHeight: 172, nodeGap: 26, layerGap: 66, padding: 24 },
};

export function normalizeDagDensity(raw?: string | null): DagDensity {
  return raw === 'minimal' || raw === 'detail' || raw === 'standard'
    ? raw
    : 'standard';
}

export interface DagLayoutNode {
  id: string;
  /** v1.2.0：固定 4 类节点（external_host / internal_boss / agent / gate） */
  kind: DagNodeKindV120;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
  /** 同层内从左到右（TB）/ 从上到下（LR）的列序号 */
  column: number;
  /** v1.1.0：当该节点代表一条被折叠的重试链时，附带链摘要 */
  retryChain?: RetryChainSummary;
  /** v1.4.0：当该节点代表一组被折叠的同名门禁时，附带门禁链摘要 */
  gateChain?: GateChainSummary;
  /** v1.1.0：所属重试链 rootId（若有）；v1.4.0：所属同名门禁组 groupKey（若有） */
  chainRootId?: string;
  /** v1.1.0：重试链内第几次尝试（1-based） */
  attempt?: number;
  /** v1.1.0：唯一 6 态规范状态（老数据自动兜底） */
  canonicalStatus?: CanonicalNodeStatus;
  /** v1.2.0：是否待激活的内部主 Agent（未启用真实 Boss Agent，0 Token，仅用于轻量虚线样式区分） */
  isVirtual?: boolean;
  /** v1.2.0：审核结论（与进程状态严格分离） */
  reviewVerdict?: 'pass' | 'reject';
  /** v1.2.0：门禁结论（与进程状态严格分离） */
  gatePassed?: boolean;
  /** v1.2.0：失败/完成已汇报对象（取代旧 report_* 假节点） */
  reportedTo?: 'internal_boss' | 'external_host';
  /** v1.3.0：审核结论原因（审核通过 / 打回的具体说明） */
  reviewReason?: string;
  /** v1.3.0：门禁真实输出尾部日志 */
  gateOutputTail?: string;
  /** v1.3.0：门禁实际执行命令 */
  gateCommand?: string;
  /** v1.3.0：门禁退出码 */
  gateExitCode?: number;
  /** v1.3.0：门禁耗时（毫秒） */
  gateDurationMs?: number;
  /** v1.3.0：门禁检查目标 Agent ID 列表 */
  gateTargetAgentIds?: string[];
}

export interface DagLayoutEdge {
  id: string;
  from: string;
  to: string;
  kind: DagEdgeKind;
  label: string;
  emphasis: DagEdgeEmphasis;
  /** v1.1.0：唯一 8 种连线语义（样式与标签 100% 读取 CANONICAL_EDGE_META） */
  canonicalKind: CanonicalEdgeKind;
  /** 平滑的 SVG 三次贝塞尔路径 */
  path: string;
  /** 边标签锚点（已对相近边做微错开防重叠） */
  labelX: number;
  labelY: number;
  markerEnd: string;
  /** 是否为回边/同层反向边（已做反向锚点容错） */
  reversed: boolean;
}

/** v1.1.0：赛马对比组包围盒（>=2 个可见节点共享同一 taskGroup 且关联边为 race） */
export interface DagRaceGroup {
  groupId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  nodeIds: string[];
}

/** v1.1.0：三层架构水平分组标识带 */
export interface DagLayerBand {
  key: 'external' | 'boss' | 'execution';
  label: string;
  layerFrom: number;
  layerTo: number;
  /** 深度轴（TB 为 y）起点与高度 */
  y: number;
  height: number;
}

export interface DagLayoutResult {
  direction: DagLayoutDirection;
  width: number;
  height: number;
  nodeWidth: number;
  nodeHeight: number;
  /** v1.3.0：本次布局采用的信息密度档位 */
  density: DagDensity;
  nodes: DagLayoutNode[];
  nodeById: Record<string, DagLayoutNode>;
  edges: DagLayoutEdge[];
  layers: string[][];
  /** v1.1.0：三层分组带（外部层 / 内部主控 / 执行与门禁） */
  bands: DagLayerBand[];
  /** v1.1.0：全部重试链摘要（供 UI 渲染折叠徽标/展开按钮） */
  retryChains: RetryChainSummary[];
  /** v1.4.0：全部同名门禁组摘要（供 UI 渲染折叠徽标/展开按钮） */
  gateChains: GateChainSummary[];
  /** v1.1.0：当前已展开的链 rootId 列表（v1.4.0 起同时包含已展开的同名门禁组 groupKey） */
  expandedChains: string[];
  /** v1.1.0：赛马对比组包围盒列表 */
  raceGroups: DagRaceGroup[];
}

// v1.3.0：默认尺寸与间距统一由 DAG_DENSITY_SPECS.standard 提供（旧常量保留作 detail 兼容参考）
const DEFAULT_NODE_WIDTH = DAG_DENSITY_SPECS.standard.nodeWidth;
// v1.1.0：预留两行标题 + 真实模型名换行 + 重试链折叠/收起徽标的高度
const DEFAULT_NODE_HEIGHT = DAG_DENSITY_SPECS.standard.nodeHeight;
const DEFAULT_NODE_GAP = DAG_DENSITY_SPECS.standard.nodeGap;
const DEFAULT_LAYER_GAP = DAG_DENSITY_SPECS.standard.layerGap;
const DEFAULT_PADDING = DAG_DENSITY_SPECS.standard.padding;
/**
 * v1.2.0：TB 方向每个分组带顶部预留的标题带高度（px）。
 * 使 `.dag-band-label`（外部层 / 内部主控 / 执行与门禁）完整落在空白带内，绝不被节点卡片遮挡。
 */
export const BAND_HEADER_GAP = 22;

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

interface Point {
  x: number;
  y: number;
}

function cubicPoint(p0: Point, p1: Point, p2: Point, p3: Point): Point {
  // 三次贝塞尔 t=0.5：B(0.5) = (P0 + 3P1 + 3P2 + P3) / 8
  return {
    x: (p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8,
    y: (p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function nodeTaskGroup(node: DagNode): string | undefined {
  const ext = node as DagNodeWithV110;
  const direct = typeof ext.taskGroup === 'string' ? ext.taskGroup.trim() : '';
  if (direct) return direct;
  const meta = node.meta?.taskGroup;
  return typeof meta === 'string' && meta.trim() ? meta.trim() : undefined;
}

function edgeCanonicalKind(edge: DagEdge): CanonicalEdgeKind {
  const ext = edge as DagEdgeWithV110;
  const hinted =
    typeof ext.canonicalKind === 'string' && ext.canonicalKind.trim()
      ? ext.canonicalKind
      : edge.kind;
  return normalizeEdgeKind(hinted, edge.label);
}

function rectanglesOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

/**
 * 计算动态 DAG 的拓扑分层与 SVG 坐标：
 * - 最长前驱路径定层（Kahn 拓扑序，环内节点安全兜底追加，绝不死循环）；
 * - v1.2.0 固定 4 类节点分层硬约束：external_host 强制第 0 层，internal_boss 强制第 1 层，
 *   所有 agent / gate 强制第 2 层及以下（绝不与内/外部主控撞层）；
 * - v1.2.0 分组带顶部留白：TB 方向每个 band 预留 BAND_HEADER_GAP=22px 标题带高度，标签绝不被节点卡片遮挡；
 * - 同链重试（>=2 个 agent 节点）默认折叠为最新代表节点，传入 expandedChains 时原地同层横向展开一排；
 * - 同层并行节点均匀排布并整体居中，绝不重叠；
 * - 每条边产出平滑三次贝塞尔 path + 箭头 marker + 微错开的标签锚点。
 */
export function computeDagLayout(
  graph: PipelineGraph | undefined | null,
  opts: DagLayoutOptions = {},
): DagLayoutResult {
  const direction: DagLayoutDirection = opts.direction === 'LR' ? 'LR' : 'TB';
  // v1.3.0：按 3 档信息密度自动调整默认节点宽高与间距，显式传入的 opts 仍优先覆盖
  const density = normalizeDagDensity(opts.density);
  const densitySpec = DAG_DENSITY_SPECS[density];
  const nodeWidth = positiveOr(opts.nodeWidth, densitySpec.nodeWidth);
  const nodeHeight = positiveOr(opts.nodeHeight, densitySpec.nodeHeight);
  const nodeGap = nonNegativeOr(opts.nodeGap, densitySpec.nodeGap);
  const layerGap = nonNegativeOr(opts.layerGap, densitySpec.layerGap);
  const padding = nonNegativeOr(opts.padding, densitySpec.padding);
  const expandedSet: ReadonlySet<string> =
    opts.expandedChains && typeof opts.expandedChains.has === 'function'
      ? opts.expandedChains
      : new Set<string>();

  const rawNodes: DagNode[] =
    graph && Array.isArray(graph.nodes) ? graph.nodes : [];
  const rawEdges: DagEdge[] =
    graph && Array.isArray(graph.edges) ? graph.edges : [];

  // 防御性去重：忽略非法/重复节点
  const nodes: DagNode[] = [];
  const nodeIndex = new Map<string, number>();
  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || !node.id) continue;
    if (nodeIndex.has(node.id)) continue;
    nodeIndex.set(node.id, nodes.length);
    nodes.push(node);
  }

  if (nodes.length === 0) {
    return {
      direction,
      width: nodeWidth + padding * 2,
      height: nodeHeight + padding * 2,
      nodeWidth,
      nodeHeight,
      density,
      nodes: [],
      nodeById: {},
      edges: [],
      layers: [],
      bands: [],
      retryChains: [],
      gateChains: [],
      expandedChains: [],
      raceGroups: [],
    };
  }

  const validRawEdges = rawEdges.filter(
    (edge): edge is DagEdge =>
      Boolean(edge) &&
      typeof edge.from === 'string' &&
      typeof edge.to === 'string' &&
      edge.from !== edge.to &&
      nodeIndex.has(edge.from) &&
      nodeIndex.has(edge.to),
  );

  // 1) 同链重试分组 + 折叠/展开决策
  const retryGroups = groupRetryChains({
    pipelineId: graph?.pipelineId ?? '',
    nodes,
    edges: rawEdges,
  });
  const hiddenToRep = new Map<string, string>();
  const chainSummaryByRep = new Map<string, RetryChainSummary>();
  const chainRootByNode = new Map<string, string>();
  const attemptByNode = new Map<string, number>();
  const expandedGroups: RetryChainGroup[] = [];
  for (const group of retryGroups) {
    const isExpanded = expandedSet.has(group.rootId);
    for (const member of group.members) {
      chainRootByNode.set(member.id, group.rootId);
      attemptByNode.set(member.id, nodeAttempt(member));
    }
    if (isExpanded) {
      expandedGroups.push(group);
      continue;
    }
    chainSummaryByRep.set(group.representativeId, group.summary);
    for (const member of group.members) {
      if (member.id !== group.representativeId) {
        hiddenToRep.set(member.id, group.representativeId);
      }
    }
  }

  // 1.5) v1.4.0：同名门禁分组（>=2 个同类 gate 默认折叠为 1 张代表卡，复用 expandedChains 原地展开）
  const gateGroups = groupGateChains({
    pipelineId: graph?.pipelineId ?? '',
    nodes,
    edges: rawEdges,
  });
  const gateSummaryByRep = new Map<string, GateChainSummary>();
  const expandedGateGroups: GateChainGroup[] = [];
  for (const group of gateGroups) {
    const isExpanded = expandedSet.has(group.groupKey);
    for (const member of group.members) {
      chainRootByNode.set(member.id, group.groupKey);
    }
    if (isExpanded) {
      expandedGateGroups.push(group);
      continue;
    }
    gateSummaryByRep.set(group.representativeId, group.summary);
    for (const member of group.members) {
      if (member.id !== group.representativeId) {
        hiddenToRep.set(member.id, group.representativeId);
      }
    }
  }

  // 2) 边重映射（隐藏的链内节点入/出边合并到代表节点；链内边丢弃/展开时同层横连）
  const remappedEdges: Array<DagEdge & { canonicalKind: CanonicalEdgeKind }> = [];
  const seenPairs = new Set<string>();
  for (const edge of validRawEdges) {
    const from = hiddenToRep.get(edge.from) ?? edge.from;
    const to = hiddenToRep.get(edge.to) ?? edge.to;
    if (from === to) continue;
    const pairKey = `${from}→${to}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    remappedEdges.push({
      ...(from === edge.from && to === edge.to ? edge : { ...edge, from, to }),
      canonicalKind: edgeCanonicalKind(edge),
    });
  }
  // 展开态：确保链内相邻尝试之间有紧凑横向箭头连线
  for (const group of expandedGroups) {
    for (let i = 0; i < group.members.length - 1; i += 1) {
      const from = group.members[i]!.id;
      const to = group.members[i + 1]!.id;
      const pairKey = `${from}→${to}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      const nextAttempt = attemptByNode.get(to) ?? i + 2;
      remappedEdges.push({
        id: `chain:${group.rootId}:${from}->${to}`,
        from,
        to,
        kind: 'retry',
        label: `重试 · 第 ${nextAttempt} 次`,
        emphasis: 'retry',
        canonicalKind: 'retry',
      });
    }
  }

  // 2.5) v1.4.0：传递约简（A → ... → B → ... → C 时移除冗余直连边 A → C，消除 60%+ 跨层交叉线）
  // 仅对正向非回边且非 report / retry / rework 语义边生效；回边受环保护永不误删
  const finalEdges = reduceTransitiveEdges(remappedEdges);

  // 3) 布局单元（展开链聚合为一个 super unit，保证同层一排；其余节点独立成 unit）
  const placedSet = new Set<string>();
  for (const node of nodes) {
    if (!hiddenToRep.has(node.id)) placedSet.add(node.id);
  }
  const unitOf = new Map<string, string>();
  const unitMembers = new Map<string, string[]>();
  for (const group of expandedGroups) {
    const unitId = `chain:${group.rootId}`;
    const ids = group.members
      .map((m) => m.id)
      .filter((id) => placedSet.has(id));
    if (ids.length === 0) continue;
    unitMembers.set(unitId, ids);
    for (const id of ids) unitOf.set(id, unitId);
  }
  // v1.4.0：已展开的同名门禁组同样聚合为 super unit，保证同层横向展开一排且无重叠
  for (const group of expandedGateGroups) {
    const unitId = `gate-chain:${group.groupKey}`;
    const ids = group.members
      .map((m) => m.id)
      .filter((id) => placedSet.has(id));
    if (ids.length === 0) continue;
    unitMembers.set(unitId, ids);
    for (const id of ids) unitOf.set(id, unitId);
  }
  for (const node of nodes) {
    if (!placedSet.has(node.id) || unitOf.has(node.id)) continue;
    unitOf.set(node.id, node.id);
    unitMembers.set(node.id, [node.id]);
  }

  // 同层单元顺序：按输入节点顺序首次出现的单元稳定排列
  const unitOrderInput: string[] = [];
  const orderedUnitSeen = new Set<string>();
  for (const node of nodes) {
    if (hiddenToRep.has(node.id)) continue;
    const unitId = unitOf.get(node.id);
    if (!unitId || orderedUnitSeen.has(unitId)) continue;
    orderedUnitSeen.add(unitId);
    unitOrderInput.push(unitId);
  }

  // 4) 单元邻接表与入度（单元内边忽略）
  const unitAdj = new Map<string, string[]>();
  const unitPreds = new Map<string, string[]>();
  const unitInDegree = new Map<string, number>();
  for (const unitId of unitOrderInput) {
    unitAdj.set(unitId, []);
    unitPreds.set(unitId, []);
    unitInDegree.set(unitId, 0);
  }
  const seenUnitPairs = new Set<string>();
  for (const edge of finalEdges) {
    const fromUnit = unitOf.get(edge.from);
    const toUnit = unitOf.get(edge.to);
    if (!fromUnit || !toUnit || fromUnit === toUnit) continue;
    const pairKey = `${fromUnit}→${toUnit}`;
    if (seenUnitPairs.has(pairKey)) continue;
    seenUnitPairs.add(pairKey);
    unitAdj.get(fromUnit)!.push(toUnit);
    unitPreds.get(toUnit)!.push(fromUnit);
    unitInDegree.set(toUnit, (unitInDegree.get(toUnit) ?? 0) + 1);
  }

  // Kahn 拓扑排序（环路节点无法入队，后续按输入顺序兜底追加）
  const queue: string[] = [];
  for (const unitId of unitOrderInput) {
    if ((unitInDegree.get(unitId) ?? 0) === 0) queue.push(unitId);
  }
  const topoUnits: string[] = [];
  const visitedUnits = new Set<string>();
  let head = 0;
  while (head < queue.length) {
    const unitId = queue[head]!;
    head += 1;
    if (visitedUnits.has(unitId)) continue;
    visitedUnits.add(unitId);
    topoUnits.push(unitId);
    for (const next of unitAdj.get(unitId) ?? []) {
      const deg = (unitInDegree.get(next) ?? 0) - 1;
      unitInDegree.set(next, deg);
      if (deg <= 0 && !visitedUnits.has(next)) queue.push(next);
    }
  }
  const cyclicUnits: string[] = [];
  for (const unitId of unitOrderInput) {
    if (!visitedUnits.has(unitId)) {
      visitedUnits.add(unitId);
      cyclicUnits.push(unitId);
    }
  }
  const unitOrder = [...topoUnits, ...cyclicUnits];

  // 最长前驱路径定层（忽略指向未处理节点的回边，limit 守卫防意外环路）
  const maxLayerGuard = unitOrder.length + 2;
  const layerOfUnit = new Map<string, number>();
  const processedUnits = new Set<string>();
  for (const unitId of unitOrder) {
    let layer = 0;
    for (const parentId of unitPreds.get(unitId) ?? []) {
      if (!processedUnits.has(parentId)) continue;
      layer = Math.max(layer, (layerOfUnit.get(parentId) ?? 0) + 1);
    }
    const memberIds = unitMembers.get(unitId) ?? [];
    const hasHost = memberIds.some(
      (id) =>
        normalizeDagNodeKind(nodes[nodeIndex.get(id)!]?.kind) === 'external_host',
    );
    const hasBoss = memberIds.some(
      (id) =>
        normalizeDagNodeKind(nodes[nodeIndex.get(id)!]?.kind) === 'internal_boss',
    );
    // v1.2.0 固定 4 类节点分层硬约束：
    // external_host 强制第 0 层；internal_boss 强制第 1 层；agent / gate 强制第 2 层及以下（绝不与主控撞层）
    if (hasHost) {
      layer = 0;
    } else if (hasBoss) {
      layer = 1;
    } else {
      layer = Math.max(layer, 2);
    }
    layerOfUnit.set(unitId, Math.min(Math.max(layer, 0), maxLayerGuard));
    processedUnits.add(unitId);
  }

  const maxLayer = Math.max(0, ...Array.from(layerOfUnit.values()));
  const unitsByLayer: string[][] = Array.from(
    { length: maxLayer + 1 },
    () => [],
  );
  for (const unitId of unitOrderInput) {
    const layer = layerOfUnit.get(unitId) ?? 0;
    unitsByLayer[layer]!.push(unitId);
  }
  const layers: string[][] = unitsByLayer.map((unitIds) =>
    unitIds.flatMap((unitId) => unitMembers.get(unitId) ?? []),
  );

  // v1.2.0：三层分组带元信息提前计算（TB 方向为后续节点坐标预留 BAND_HEADER_GAP 标题带高度）
  const kindAtLayer = (layer: number, kind: DagNodeKindV120): boolean =>
    (layers[layer] ?? []).some((id) => {
      const idx = nodeIndex.get(id);
      return idx !== undefined && normalizeDagNodeKind(nodes[idx]?.kind) === kind;
    });
  const activeLayers: number[] = [];
  for (let layer = 0; layer <= maxLayer; layer += 1) {
    if ((layers[layer] ?? []).length > 0) activeLayers.push(layer);
  }
  const hostLayers = activeLayers.filter((layer) =>
    kindAtLayer(layer, 'external_host'),
  );
  const bossLayers = activeLayers.filter((layer) =>
    kindAtLayer(layer, 'internal_boss'),
  );
  const execLayers = activeLayers.filter(
    (layer) => !hostLayers.includes(layer) && !bossLayers.includes(layer),
  );
  const bandDefs: Array<{
    key: DagLayerBand['key'];
    label: string;
    layerFrom: number;
    layerTo: number;
  }> = [];
  const pushBandDef = (
    key: DagLayerBand['key'],
    label: string,
    layerList: number[],
  ) => {
    if (layerList.length === 0) return;
    bandDefs.push({
      key,
      label,
      layerFrom: Math.min(...layerList),
      layerTo: Math.max(...layerList),
    });
  };
  pushBandDef('external', '外部层', hostLayers);
  pushBandDef('boss', '内部主控', bossLayers);
  pushBandDef('execution', '执行与门禁', execLayers);
  bandDefs.sort((a, b) => a.layerFrom - b.layerFrom);
  const bandLayerStarts = bandDefs.map((def) => def.layerFrom);
  /**
   * v1.2.0：TB 方向层坐标额外下移的累计标题带留白（每命中一个已开始的 band 累加 BAND_HEADER_GAP）；
   * LR 方向保持 0（BAND_HEADER_GAP 仅适用于 TB 方向）。
   */
  const bandHeaderOffsetForLayer = (layer: number): number => {
    if (direction !== 'TB') return 0;
    let count = 0;
    for (const start of bandLayerStarts) {
      if (start <= layer) count += 1;
    }
    return count * BAND_HEADER_GAP;
  };

  /**
   * v2.2.1：直派两层模式（dag.nodes 中不存在 internal_boss 节点）自动压缩空层坐标：
   * - layer 编号语义保持不变（兼容既有硬约束与节点数据）；
   * - 视觉坐标按「非空层顺序」重排，彻底消除空层造成的空白间隙，
   *   两层模式下「外部层 → 执行与门禁」紧凑排列，无大块空白；
   * - 三层模式（存在 internal_boss）各层连续，映射为恒等，渲染完全不变。
   */
  const visualLayerIndex = new Map<number, number>();
  activeLayers.forEach((layer, index) => visualLayerIndex.set(layer, index));
  const visualLayerIndexOf = (layer: number): number =>
    visualLayerIndex.get(layer) ?? 0;
  const visualLayerCount = Math.max(1, activeLayers.length);
  const lastActiveLayer = activeLayers[activeLayers.length - 1] ?? maxLayer;

  // 5) 同层均匀排布 + 每层整体居中（展开链成员同排紧凑相邻，绝不重叠）
  const chainGap = Math.max(8, Math.min(nodeGap, 16));
  const unitCrossExtent = (unitId: string): number => {
    const count = unitMembers.get(unitId)?.length ?? 1;
    const item = direction === 'TB' ? nodeWidth : nodeHeight;
    return count * item + Math.max(0, count - 1) * chainGap;
  };
  const layerCrossExtent = (unitIds: string[]): number => {
    if (unitIds.length === 0) return 0;
    let total = 0;
    for (const unitId of unitIds) total += unitCrossExtent(unitId);
    total += (unitIds.length - 1) * nodeGap;
    return total;
  };
  const maxCross = Math.max(
    direction === 'TB' ? nodeWidth : nodeHeight,
    ...unitsByLayer.map((unitIds) => layerCrossExtent(unitIds)),
  );
  const layerCount = visualLayerCount;
  const layerDepth = direction === 'TB' ? nodeHeight : nodeWidth;
  const totalDepth =
    layerCount * layerDepth +
    (layerCount - 1) * layerGap +
    bandHeaderOffsetForLayer(lastActiveLayer);
  const width =
    direction === 'TB' ? maxCross + padding * 2 : totalDepth + padding * 2;
  const height =
    direction === 'TB' ? totalDepth + padding * 2 : maxCross + padding * 2;

  const nodesOut: DagLayoutNode[] = [];
  const placed = new Map<string, DagLayoutNode>();
  for (let layer = 0; layer < unitsByLayer.length; layer += 1) {
    const unitIds = unitsByLayer[layer]!;
    if (unitIds.length === 0) continue;
    const span = layerCrossExtent(unitIds);
    let cursor = padding + (maxCross - span) / 2;
    let column = 0;
    for (const unitId of unitIds) {
      const memberIds = unitMembers.get(unitId) ?? [];
      memberIds.forEach((id, memberIndex) => {
        const node = nodes[nodeIndex.get(id)!]!;
        let x: number;
        let y: number;
        if (direction === 'TB') {
          x = cursor + memberIndex * (nodeWidth + chainGap);
          y =
            padding +
            visualLayerIndexOf(layer) * (nodeHeight + layerGap) +
            bandHeaderOffsetForLayer(layer);
        } else {
          x = padding + visualLayerIndexOf(layer) * (nodeWidth + layerGap);
          y = cursor + memberIndex * (nodeHeight + chainGap);
        }
        const retryChain = chainSummaryByRep.get(id);
        const gateChain = gateSummaryByRep.get(id);
        const chainRootId = chainRootByNode.get(id);
        const attempt = attemptByNode.get(id);
        const ext = node as DagNodeWithV110;
        const meta = node.meta ?? {};
        const metaStr = (key: string): string | undefined => {
          const value = meta[key];
          return typeof value === 'string' && value.trim() ? value : undefined;
        };
        const metaNum = (key: string): number | undefined => {
          const value = meta[key];
          return typeof value === 'number' && Number.isFinite(value)
            ? value
            : undefined;
        };
        // v1.3.0：审核结论原因 / 门禁完整失败原因 / 命令 / 退出码 / 耗时 / 目标 Agent 透传
        const reviewReasonValue =
          typeof ext.reviewReason === 'string' && ext.reviewReason.trim()
            ? ext.reviewReason.trim()
            : metaStr('reviewReason');
        const gateOutputTail =
          typeof ext.gateOutputTail === 'string' && ext.gateOutputTail.trim()
            ? ext.gateOutputTail
            : metaStr('outputTail');
        const gateCommand =
          typeof ext.gateCommand === 'string' && ext.gateCommand.trim()
            ? ext.gateCommand.trim()
            : metaStr('command');
        const gateExitCode =
          typeof ext.gateExitCode === 'number' &&
          Number.isFinite(ext.gateExitCode)
            ? ext.gateExitCode
            : metaNum('exitCode');
        const gateDurationMs =
          typeof ext.gateDurationMs === 'number' &&
          Number.isFinite(ext.gateDurationMs)
            ? ext.gateDurationMs
            : metaNum('durationMs');
        const gateTargetAgentIds = Array.isArray(ext.gateTargetAgentIds)
          ? ext.gateTargetAgentIds
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim())
              .filter(Boolean)
          : undefined;
        const layoutNode: DagLayoutNode = {
          id,
          kind: normalizeDagNodeKind(node.kind),
          x,
          y,
          width: nodeWidth,
          height: nodeHeight,
          layer,
          column,
          ...(retryChain ? { retryChain } : {}),
          ...(gateChain ? { gateChain } : {}),
          ...(chainRootId ? { chainRootId } : {}),
          ...(attempt !== undefined ? { attempt } : {}),
          canonicalStatus: normalizeNodeStatus(
            ext.canonicalStatus || node.status,
          ),
          ...(typeof ext.isVirtual === 'boolean'
            ? { isVirtual: ext.isVirtual }
            : {}),
          ...(ext.reviewVerdict === 'pass' || ext.reviewVerdict === 'reject'
            ? { reviewVerdict: ext.reviewVerdict }
            : {}),
          ...(typeof ext.gatePassed === 'boolean'
            ? { gatePassed: ext.gatePassed }
            : {}),
          ...(ext.reportedTo === 'internal_boss' ||
          ext.reportedTo === 'external_host'
            ? { reportedTo: ext.reportedTo }
            : {}),
          ...(reviewReasonValue ? { reviewReason: reviewReasonValue } : {}),
          ...(gateOutputTail ? { gateOutputTail } : {}),
          ...(gateCommand ? { gateCommand } : {}),
          ...(gateExitCode !== undefined ? { gateExitCode } : {}),
          ...(gateDurationMs !== undefined ? { gateDurationMs } : {}),
          ...(gateTargetAgentIds ? { gateTargetAgentIds } : {}),
        };
        nodesOut.push(layoutNode);
        placed.set(id, layoutNode);
        column += 1;
      });
      cursor += unitCrossExtent(unitId) + nodeGap;
    }
  }

  // 5.5) 专属审核节点原位对齐：仅有一个 review 入边时优先对齐父执行者
  // - TB（从上到下）：对齐 X 轴（竖直列对齐），同层按 X 最小位移防重叠；
  // - LR（从左到右）：对齐 Y 轴（水平行对齐），同层按 Y 最小位移防重叠，绝不改写 X 层坐标。
  const incomingEdgesByNode = new Map<
    string,
    Array<DagEdge & { canonicalKind: CanonicalEdgeKind }>
  >();
  for (const edge of finalEdges) {
    if (!placed.has(edge.from) || !placed.has(edge.to)) continue;
    const list = incomingEdgesByNode.get(edge.to);
    if (list) list.push(edge);
    else incomingEdgesByNode.set(edge.to, [edge]);
  }
  const reviewAlignedIds = new Set<string>();
  for (const layoutNode of nodesOut) {
    const incoming = incomingEdgesByNode.get(layoutNode.id);
    if (!incoming || incoming.length !== 1) continue;
    const onlyEdge = incoming[0]!;
    if (onlyEdge.canonicalKind !== 'review') continue;
    const unitId = unitOf.get(layoutNode.id);
    if (unitId && (unitMembers.get(unitId)?.length ?? 1) > 1) continue;
    const parent = placed.get(onlyEdge.from);
    if (!parent) continue;
    if (direction === 'TB') {
      const desiredX = parent.x + (parent.width - layoutNode.width) / 2;
      const maxX = Math.max(padding, width - padding - layoutNode.width);
      layoutNode.x = round2(Math.min(Math.max(desiredX, padding), maxX));
    } else {
      // LR：绝不改写 X 层坐标，只把审核节点水平行对齐到父执行者的 Y 中心
      const desiredY = parent.y + (parent.height - layoutNode.height) / 2;
      const maxY = Math.max(padding, height - padding - layoutNode.height);
      layoutNode.y = round2(Math.min(Math.max(desiredY, padding), maxY));
    }
    reviewAlignedIds.add(layoutNode.id);
  }
  if (reviewAlignedIds.size > 0) {
    const nodesByLayer = new Map<number, DagLayoutNode[]>();
    for (const layoutNode of nodesOut) {
      const list = nodesByLayer.get(layoutNode.layer);
      if (list) list.push(layoutNode);
      else nodesByLayer.set(layoutNode.layer, [layoutNode]);
    }
    const alignAxis: 'x' | 'y' = direction === 'TB' ? 'x' : 'y';
    for (const layerNodes of nodesByLayer.values()) {
      const aligned = layerNodes.filter((n) => reviewAlignedIds.has(n.id));
      if (aligned.length === 0) continue;
      for (const reviewNode of aligned) {
        const desiredPos = alignAxis === 'x' ? reviewNode.x : reviewNode.y;
        const others = layerNodes.filter((n) => n.id !== reviewNode.id);
        const maxPos =
          alignAxis === 'x'
            ? Math.max(padding, width - padding - reviewNode.width)
            : Math.max(padding, height - padding - reviewNode.height);
        let candidate = desiredPos;
        for (let step = 0; step < 48; step += 1) {
          const collides = others.some((other) =>
            rectanglesOverlap(
              alignAxis === 'x' ? candidate : reviewNode.x,
              alignAxis === 'y' ? candidate : reviewNode.y,
              reviewNode.width,
              reviewNode.height,
              other.x,
              other.y,
              other.width,
              other.height,
            ),
          );
          if (!collides) break;
          const dir = step % 2 === 0 ? 1 : -1;
          const offset = Math.ceil((step + 1) / 2) * 12 * dir;
          candidate = Math.min(Math.max(desiredPos + offset, padding), maxPos);
        }
        if (alignAxis === 'x') reviewNode.x = round2(candidate);
        else reviewNode.y = round2(candidate);
      }
    }
  }

  // 5.6) 赛马对比组包围盒：>=2 个可见节点共享同一非空 taskGroup 且关联边为 race
  const raceLinkedNodeIds = new Set<string>();
  for (const edge of finalEdges) {
    if (edge.canonicalKind !== 'race') continue;
    if (!placed.has(edge.from) || !placed.has(edge.to)) continue;
    raceLinkedNodeIds.add(edge.from);
    raceLinkedNodeIds.add(edge.to);
  }
  const raceMembersByGroup = new Map<string, DagLayoutNode[]>();
  for (const layoutNode of nodesOut) {
    const rawNode = nodes[nodeIndex.get(layoutNode.id)!];
    if (!rawNode) continue;
    const groupId = nodeTaskGroup(rawNode);
    if (!groupId) continue;
    const list = raceMembersByGroup.get(groupId);
    if (list) list.push(layoutNode);
    else raceMembersByGroup.set(groupId, [layoutNode]);
  }
  const raceGroups: DagRaceGroup[] = [];
  const racePad = 18;
  for (const [groupId, members] of raceMembersByGroup) {
    if (members.length < 2) continue;
    if (!members.some((m) => raceLinkedNodeIds.has(m.id))) continue;
    const minX = Math.max(0, Math.min(...members.map((m) => m.x)) - racePad);
    const minY = Math.max(0, Math.min(...members.map((m) => m.y)) - racePad);
    const maxX = Math.max(...members.map((m) => m.x + m.width)) + racePad;
    const maxY = Math.max(...members.map((m) => m.y + m.height)) + racePad;
    raceGroups.push({
      groupId,
      x: round2(minX),
      y: round2(minY),
      width: round2(maxX - minX),
      height: round2(maxY - minY),
      nodeIds: members.map((m) => m.id),
    });
  }
  raceGroups.sort((a, b) => a.y - b.y || a.x - b.x);

  // 6) 计算边曲线与微错开标签锚点（同层横向链边专门走水平紧凑曲线）
  const edgesOut: DagLayoutEdge[] = [];
  const usedLabelSlots = new Set<string>();
  for (const edge of finalEdges) {
    const source = placed.get(edge.from);
    const target = placed.get(edge.to);
    if (!source || !target) continue;
    const canonicalKind =
      edge.canonicalKind ?? normalizeEdgeKind(edge.kind, edge.label);
    const edgeMeta = CANONICAL_EDGE_META[canonicalKind];
    const emphasis: DagEdgeEmphasis = edgeMeta.emphasis;
    const isAutoChainEdge = edge.id.startsWith('chain:');
    // v2.2.0：指向门禁节点的验证边（agent → gate / 旧数据 handoff 指向 gate:*）统一显示「验证」，
    // 不再沿用规范握手标签「交接」，避免图中满屏「交接」误导门禁语义。
    const targetIsGate =
      target.kind === 'gate' || edge.to.startsWith('gate:');
    const isGateVerifyEdge =
      targetIsGate &&
      (edge.kind === 'gate' ||
        edge.kind === 'gate_pass' ||
        canonicalKind === 'handoff');
    const label = isGateVerifyEdge
      ? '验证'
      : isAutoChainEdge && edge.label
        ? edge.label
        : edgeMeta.label;
    const sameLayer = target.layer === source.layer;
    let reversed: boolean;
    let p0: Point;
    let p3: Point;
    let p1: Point;
    let p2: Point;

    if (sameLayer) {
      if (direction === 'TB') {
        if (target.x >= source.x) {
          p0 = { x: source.x + source.width, y: source.y + source.height / 2 };
          p3 = { x: target.x, y: target.y + target.height / 2 };
          const dx = Math.max(8, Math.abs(p3.x - p0.x));
          p1 = { x: p0.x + dx * 0.45, y: p0.y };
          p2 = { x: p3.x - dx * 0.45, y: p3.y };
          reversed = false;
        } else {
          p0 = { x: source.x, y: source.y + source.height / 2 };
          p3 = { x: target.x + target.width, y: target.y + target.height / 2 };
          const dx = Math.max(8, Math.abs(p0.x - p3.x));
          p1 = { x: p0.x - dx * 0.45, y: p0.y };
          p2 = { x: p3.x + dx * 0.45, y: p3.y };
          reversed = true;
        }
      } else if (target.y >= source.y) {
        p0 = { x: source.x + source.width / 2, y: source.y + source.height };
        p3 = { x: target.x + target.width / 2, y: target.y };
        const dy = Math.max(8, Math.abs(p3.y - p0.y));
        p1 = { x: p0.x, y: p0.y + dy * 0.45 };
        p2 = { x: p3.x, y: p3.y - dy * 0.45 };
        reversed = false;
      } else {
        p0 = { x: source.x + source.width / 2, y: source.y };
        p3 = { x: target.x + target.width / 2, y: target.y + target.height };
        const dy = Math.max(8, Math.abs(p0.y - p3.y));
        p1 = { x: p0.x, y: p0.y - dy * 0.45 };
        p2 = { x: p3.x, y: p3.y + dy * 0.45 };
        reversed = true;
      }
    } else if (direction === 'TB') {
      if (target.layer > source.layer) {
        p0 = { x: source.x + source.width / 2, y: source.y + source.height };
        p3 = { x: target.x + target.width / 2, y: target.y };
        const ctrl = Math.max(24, Math.abs(p3.y - p0.y) * 0.5);
        p1 = { x: p0.x, y: p0.y + ctrl };
        p2 = { x: p3.x, y: p3.y - ctrl };
        reversed = false;
      } else {
        // 回边：从前驱顶边反向绕回后继底边，避免穿过卡片
        p0 = { x: source.x + source.width / 2, y: source.y };
        p3 = { x: target.x + target.width / 2, y: target.y + target.height };
        const ctrl = Math.max(30, Math.abs(p0.y - p3.y) * 0.45);
        const sideOffset = source.x <= target.x ? -34 : 34;
        p1 = { x: p0.x + sideOffset, y: p0.y - ctrl };
        p2 = { x: p3.x + sideOffset, y: p3.y + ctrl };
        reversed = true;
      }
    } else if (target.layer > source.layer) {
      p0 = { x: source.x + source.width, y: source.y + source.height / 2 };
      p3 = { x: target.x, y: target.y + target.height / 2 };
      const ctrl = Math.max(24, Math.abs(p3.x - p0.x) * 0.5);
      p1 = { x: p0.x + ctrl, y: p0.y };
      p2 = { x: p3.x - ctrl, y: p3.y };
      reversed = false;
    } else {
      p0 = { x: source.x, y: source.y + source.height / 2 };
      p3 = { x: target.x + target.width, y: target.y + target.height / 2 };
      const ctrl = Math.max(30, Math.abs(p0.x - p3.x) * 0.45);
      const sideOffset = source.y <= target.y ? -28 : 28;
      p1 = { x: p0.x - ctrl, y: p0.y + sideOffset };
      p2 = { x: p3.x + ctrl, y: p3.y + sideOffset };
      reversed = true;
    }

    const path = `M ${round2(p0.x)} ${round2(p0.y)} C ${round2(p1.x)} ${round2(
      p1.y,
    )}, ${round2(p2.x)} ${round2(p2.y)}, ${round2(p3.x)} ${round2(p3.y)}`;

    const mid = cubicPoint(p0, p1, p2, p3);
    const baseX = mid.x;
    const baseY = mid.y;
    const labelX = baseX;
    let labelY = baseY;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const shift =
        attempt === 0
          ? 0
          : Math.ceil(attempt / 2) * 16 * (attempt % 2 === 1 ? 1 : -1);
      const candidateY = baseY + shift;
      const slotKey = `${Math.round(baseX / 52)}:${Math.round(candidateY / 18)}`;
      if (!usedLabelSlots.has(slotKey)) {
        usedLabelSlots.add(slotKey);
        labelY = candidateY;
        break;
      }
    }

    edgesOut.push({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      label,
      emphasis,
      canonicalKind,
      path,
      labelX: round2(labelX),
      labelY: round2(labelY),
      markerEnd: `url(#dag-arrow-${canonicalKind})`,
      reversed,
    });
  }

  // 7) 三层水平分组标识带（外部层 / 内部主控 / 执行与门禁）
  // v1.2.0：每个 band 顶部已为节点预留 BAND_HEADER_GAP 标题带高度，band 顶边位于首层节点上方留白带处，
  // 确保 `.dag-band-label` 完整展示在对应分组带顶部空白带内，绝不被任何节点卡片遮挡。
  const depthStart = (layer: number) =>
    direction === 'TB'
      ? padding +
        visualLayerIndexOf(layer) * (nodeHeight + layerGap) +
        bandHeaderOffsetForLayer(layer)
      : padding + visualLayerIndexOf(layer) * (nodeWidth + layerGap);
  const bands: DagLayerBand[] = bandDefs.map((def) => {
    const headerGap = direction === 'TB' ? BAND_HEADER_GAP : 0;
    const bandY = depthStart(def.layerFrom) - headerGap;
    const bandBottom = depthStart(def.layerTo) + layerDepth;
    return {
      key: def.key,
      label: def.label,
      layerFrom: def.layerFrom,
      layerTo: def.layerTo,
      y: round2(bandY),
      height: round2(Math.max(0, bandBottom - bandY)),
    };
  });

  const nodeById: Record<string, DagLayoutNode> = {};
  for (const node of nodesOut) nodeById[node.id] = node;

  return {
    direction,
    width: round2(width),
    height: round2(height),
    nodeWidth,
    nodeHeight,
    density,
    nodes: nodesOut,
    nodeById,
    edges: edgesOut,
    layers,
    bands,
    retryChains: retryGroups.map((group) => group.summary),
    gateChains: gateGroups.map((group) => group.summary),
    expandedChains: [
      ...retryGroups
        .filter((group) => expandedSet.has(group.rootId))
        .map((group) => group.rootId),
      ...expandedGateGroups.map((group) => group.groupKey),
    ],
    raceGroups,
  };
}

/* ------------------ v1.3.0 审核原因兜底 / 门禁历次记录 / 重试链尝试提取（纯函数，可单测） ------------------ */

export interface ReviewReasonInput {
  reviewReason?: string;
  summary?: string;
  reviewVerdict?: 'pass' | 'reject' | string;
}

/**
 * 审核原因安全提取：
 * - 优先使用显式 reviewReason；
 * - 缺省时从 summary 首条 P0/P1、明确结论句（审核通过 / 打回 / 驳回 / 严重 / 阻塞）兜底；
 * - 再缺省取 summary 首行，统一截断为短摘要。
 */
export function deriveReviewReason(
  input?: ReviewReasonInput | null,
  maxLen = 90,
): string {
  if (!input) return '';
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 90;
  const truncate = (text: string): string =>
    text.length > limit ? `${text.slice(0, limit)}…` : text;
  const explicit =
    typeof input.reviewReason === 'string' ? input.reviewReason.trim() : '';
  if (explicit) return truncate(explicit);
  const summary =
    typeof input.summary === 'string' ? input.summary.trim() : '';
  if (!summary) return '';
  const lines = summary
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[\s>*#\-•]+/, '').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const priorityLine = lines.find(
    (line) =>
      /(^|[^A-Za-z0-9])(P0|P1)([^A-Za-z0-9]|$)/.test(line) ||
      /(审核通过|审核打回|驳回|打回|不通过|未通过|严重|阻塞|必须修复|建议通过)/.test(
        line,
      ),
  );
  return truncate(priorityLine ?? lines[0] ?? '');
}

export interface GateAttemptTab {
  index: number;
  id: string;
  name?: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  outputTail: string;
  targetAgentIds: string[];
  ts: string;
  /** 业务结论短标签：通过 / 失败 */
  statusLabel: '通过' | '失败';
  /** 例：第 1 次 (失败) */
  label: string;
  /** v2.2.0：后端门禁分层原始字段（GateRunRecord.kind，历史数据可缺省） */
  kind?: string;
}

export interface GateAttemptQuery {
  name?: string;
  command?: string;
  id?: string;
}

type GateHistoryLike = NonNullable<PipelineRecord['gateHistory']>[number] & {
  name?: string;
  outputTail?: string;
};

interface GateRecordKindCarrier {
  kind?: unknown;
  gateKind?: unknown;
}

/** v2.2.0：提取门禁记录的分层原始字段（GateRunRecord.kind，兼容 gateKind 别名） */
function pickGateKind(
  ...sources: Array<GateRecordKindCarrier | undefined>
): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    const raw = source.kind ?? source.gateKind;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return undefined;
}

interface RawGateAttempt {
  order: number;
  id: string;
  name?: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  outputTail: string;
  targetAgentIds: string[];
  ts: string;
  kind?: string;
}

function gateTimestampSortKey(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * 同名门禁 / 同 command 历次执行聚合：
 * - 合并 pipeline.gateHistory（完整输出尾从 pipeline.gates 按 id 回填）与老流水线仅 gates 的记录；
 * - 按 name 或 command 聚合（两者任一命中即可），无 name/command 时回退 id 匹配；
 * - 按时间升序稳定排序，并标注「第 N 次 (通过/失败)」。
 */
export function groupGateAttempts(
  pipeline: PipelineRecord | undefined | null,
  gate?: GateAttemptQuery | string | null,
): GateAttemptTab[] {
  if (!pipeline) return [];
  const query: GateAttemptQuery =
    typeof gate === 'string' ? { command: gate } : gate ?? {};
  const normName = (query.name ?? '').trim();
  const normCommand = (query.command ?? '').trim();
  const normId = (query.id ?? '').trim();

  const gatesList = Array.isArray(pipeline.gates)
    ? pipeline.gates
    : [];
  const fullById = new Map(gatesList.map((item) => [item.id, item]));
  const historyList = Array.isArray(pipeline.gateHistory)
    ? (pipeline.gateHistory as GateHistoryLike[])
    : [];

  const raw: RawGateAttempt[] = [];
  const seenIds = new Set<string>();
  let order = 0;
  for (const entry of historyList) {
    if (!entry || typeof entry !== 'object') continue;
    const full = fullById.get(entry.id);
    const historyOutput =
      typeof entry.outputTail === 'string' && entry.outputTail.trim()
        ? entry.outputTail
        : '';
    const fullOutput =
      typeof full?.outputTail === 'string' && full.outputTail.trim()
        ? full.outputTail
        : '';
    const outputTail =
      historyOutput || fullOutput || (entry.outputSnippet ?? '');
    const targets =
      Array.isArray(entry.targetAgentIds) && entry.targetAgentIds.length > 0
        ? entry.targetAgentIds
        : Array.isArray(full?.targetAgentIds)
          ? full!.targetAgentIds!
          : [];
    raw.push({
      order: order++,
      id: String(entry.id ?? ''),
      name:
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : full?.name,
      command: String(entry.command ?? full?.command ?? ''),
      passed: Boolean(entry.passed),
      exitCode:
        typeof entry.exitCode === 'number'
          ? entry.exitCode
          : full?.exitCode ?? 0,
      durationMs:
        typeof entry.durationMs === 'number'
          ? entry.durationMs
          : full?.durationMs ?? 0,
      outputTail,
      targetAgentIds: targets.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      ),
      ts: typeof entry.ts === 'string' ? entry.ts : full?.ts ?? '',
      kind: pickGateKind(
        entry as GateHistoryLike & GateRecordKindCarrier,
        full as GateRecordKindCarrier | undefined,
      ),
    });
    if (entry.id) seenIds.add(entry.id);
  }
  // 老流水线 / 尚未写入 gateHistory 的门禁：从 pipeline.gates 补齐
  for (const gateItem of gatesList) {
    if (!gateItem || typeof gateItem !== 'object') continue;
    if (gateItem.id && seenIds.has(gateItem.id)) continue;
    raw.push({
      order: order++,
      id: String(gateItem.id ?? ''),
      name: gateItem.name,
      command: String(gateItem.command ?? ''),
      passed: Boolean(gateItem.passed),
      exitCode:
        typeof gateItem.exitCode === 'number' ? gateItem.exitCode : 0,
      durationMs:
        typeof gateItem.durationMs === 'number' ? gateItem.durationMs : 0,
      outputTail:
        typeof gateItem.outputTail === 'string' ? gateItem.outputTail : '',
      targetAgentIds: Array.isArray(gateItem.targetAgentIds)
        ? gateItem.targetAgentIds.filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          )
        : [],
      ts: typeof gateItem.ts === 'string' ? gateItem.ts : '',
      kind: pickGateKind(gateItem as unknown as GateRecordKindCarrier),
    });
    if (gateItem.id) seenIds.add(gateItem.id);
  }

  const matched = raw.filter((item) => {
    if (normCommand && item.command.trim() === normCommand) return true;
    if (normName && (item.name ?? '').trim() === normName) return true;
    if (normId) {
      return item.id === normId || `gate:${item.id}` === normId;
    }
    return !normCommand && !normName;
  });

  matched.sort((a, b) => {
    const ta = gateTimestampSortKey(a.ts);
    const tb = gateTimestampSortKey(b.ts);
    if (ta !== tb) {
      if (ta === Number.POSITIVE_INFINITY) return 1;
      if (tb === Number.POSITIVE_INFINITY) return -1;
      return ta - tb;
    }
    return a.order - b.order;
  });

  return matched.map((item, idx) => {
    const statusLabel: '通过' | '失败' = item.passed ? '通过' : '失败';
    return {
      index: idx + 1,
      id: item.id,
      ...(item.name ? { name: item.name } : {}),
      command: item.command,
      passed: item.passed,
      exitCode: item.exitCode,
      durationMs: item.durationMs,
      outputTail: item.outputTail,
      targetAgentIds: item.targetAgentIds,
      ts: item.ts,
      statusLabel,
      label: `第 ${idx + 1} 次 (${statusLabel})`,
      ...(item.kind ? { kind: item.kind } : {}),
    };
  });
}

export interface RetryAttemptTab {
  index: number;
  id: string;
  attempt: number;
  status: CanonicalNodeStatus;
  statusLabel: string;
  /** 例：第 1 次 (执行失败) */
  label: string;
  userPrompt: string;
  summary?: string;
  error?: string;
  failureDiagnosis?: FailureDiagnosis;
  createdAt: string;
  agent: AgentRunRecord;
}

/**
 * 同重试链 Agent 尝试提取：
 * - 基于 rootAgentId（缺省回落自身 id）聚合同一流水线内的重试链成员；
 * - 成员数 < 2 时返回空数组（不渲染分 Tab）；
 * - 按 attempt 升序、再按 createdAt 升序稳定排列，并标注「第 N 次 (执行失败 / 执行结束 …)」。
 */
export function collectRetryAttempts(
  agents: readonly AgentRunRecord[] | undefined | null,
  agentId?: string | null,
): RetryAttemptTab[] {
  if (!Array.isArray(agents) || !agentId) return [];
  const list = agents.filter(
    (agent): agent is AgentRunRecord =>
      Boolean(agent) && typeof agent.id === 'string' && agent.id.length > 0,
  );
  const target = list.find((agent) => agent.id === agentId);
  if (!target) return [];
  const rootOf = (agent: AgentRunRecord): string => {
    const ext = agent as AgentRunWithV110 & { rootAgentId?: string };
    const direct =
      typeof ext.rootAgentId === 'string' ? ext.rootAgentId.trim() : '';
    return direct || agent.id;
  };
  const targetRoot = rootOf(target);
  const chain = list.filter(
    (agent) =>
      agent.pipelineId === target.pipelineId && rootOf(agent) === targetRoot,
  );
  if (chain.length < 2) return [];
  const ordered = [...chain].sort((a, b) => {
    const attemptA =
      typeof a.attempt === 'number' && a.attempt > 0 ? a.attempt : 1;
    const attemptB =
      typeof b.attempt === 'number' && b.attempt > 0 ? b.attempt : 1;
    if (attemptA !== attemptB) return attemptA - attemptB;
    const createdCompare = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
    if (createdCompare !== 0) return createdCompare;
    return a.id.localeCompare(b.id);
  });
  return ordered.map((agent, idx) => {
    const status = normalizeNodeStatus(agent.status);
    const statusLabel = CANONICAL_STATUS_META[status].label;
    return {
      index: idx + 1,
      id: agent.id,
      attempt:
        typeof agent.attempt === 'number' && agent.attempt > 0
          ? agent.attempt
          : idx + 1,
      status,
      statusLabel,
      label: `第 ${idx + 1} 次 (${statusLabel})`,
      userPrompt: agent.userPrompt ?? '',
      ...(agent.summary ? { summary: agent.summary } : {}),
      ...(agent.error ? { error: agent.error } : {}),
      ...(agent.failureDiagnosis
        ? { failureDiagnosis: agent.failureDiagnosis }
        : {}),
      createdAt: agent.createdAt ?? '',
      agent,
    };
  });
}

/* ------------------ v1.4.0 总控徽标 7 天静默（与总控共享同一 localStorage 契约） ------------------ */

/** 总控 CLI 候选徽标已读状态共享 key（与 Agent C / GlobalConsole 使用同一契约） */
export const PINHAOFAN_CLI_BADGE_SEEN_KEY = 'pinhaofan_cli_badge_seen_v1';
/** 7 天静默冷却期（毫秒） */
export const CLI_BADGE_SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 快照仅有数量、无候选 CLI ID 列表时使用的稳定聚合占位 ID */
export const CLI_BADGE_SYNTHETIC_CANDIDATE_ID = 'newly-discovered-cli';

export interface CliBadgeSeenState {
  /** 最近一次进入总控标记已读的时间戳（毫秒） */
  seenAt: number;
  /** 7 天内已看过的候选 CLI ID 列表 */
  seenIds: string[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
}

function normalizeSeenIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const output: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    output.push(id);
  }
  return output;
}

/** 解析 `pinhaofan_cli_badge_seen_v1` 原始 JSON；非法 / 缺失返回 null */
export function parseCliBadgeSeenState(
  raw?: string | null,
): CliBadgeSeenState | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as {
      seenAt?: unknown;
      seenIds?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const seenAt =
      typeof parsed.seenAt === 'number' && Number.isFinite(parsed.seenAt)
        ? parsed.seenAt
        : 0;
    if (seenAt <= 0) return null;
    return { seenAt, seenIds: normalizeSeenIds(parsed.seenIds) };
  } catch {
    return null;
  }
}

/** 从 localStorage 读取总控 CLI 徽标已读状态（无痕 / 禁存储环境安全返回 null） */
export function readCliBadgeSeenState(
  storage?: StorageLike | null,
): CliBadgeSeenState | null {
  try {
    const target =
      storage ??
      (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!target) return null;
    return parseCliBadgeSeenState(target.getItem(PINHAOFAN_CLI_BADGE_SEEN_KEY));
  } catch {
    return null;
  }
}

/**
 * 合并写入已读状态 `{ seenAt, seenIds }` 到 localStorage 并返回写入值（失败不抛错）：
 * - 先读取旧值，若旧值仍在 7 天冷却期内，合并去重保留旧 `seenIds`（绝不冲掉既有真实候选 ID）；
 * - 刷新 `seenAt = now`（已超过 7 天冷却期时以本次 `seenIds` 重新开始冷却）。
 */
export function writeCliBadgeSeenState(
  seenIds: readonly string[],
  now: number = Date.now(),
  storage?: StorageLike | null,
): CliBadgeSeenState {
  const seenAt = Number.isFinite(now) ? now : Date.now();
  const normalized = normalizeSeenIds(seenIds);
  try {
    const target =
      storage ??
      (typeof window !== 'undefined' ? window.localStorage : undefined);
    const previous = target
      ? parseCliBadgeSeenState(target.getItem(PINHAOFAN_CLI_BADGE_SEEN_KEY))
      : null;
    const carry = isCliBadgeSeenWithinTtl(previous, seenAt);
    const state: CliBadgeSeenState = {
      seenAt,
      seenIds: normalizeSeenIds([...(carry ? previous!.seenIds : []), ...normalized]),
    };
    target?.setItem?.(PINHAOFAN_CLI_BADGE_SEEN_KEY, JSON.stringify(state));
    return state;
  } catch {
    // 忽略无痕 / 禁存储环境
    return { seenAt, seenIds: normalized };
  }
}

/** 判断 seen 状态是否仍处于 7 天冷却期内（已看过且未满 7 天） */
export function isCliBadgeSeenWithinTtl(
  seen: CliBadgeSeenState | null | undefined,
  now: number = Date.now(),
  ttlMs: number = CLI_BADGE_SEEN_TTL_MS,
): boolean {
  if (
    !seen ||
    typeof seen.seenAt !== 'number' ||
    !Number.isFinite(seen.seenAt) ||
    seen.seenAt <= 0
  ) {
    return false;
  }
  const elapsed = now - seen.seenAt;
  if (!Number.isFinite(elapsed)) return false;
  return elapsed >= 0 && elapsed < ttlMs;
}

export interface CliBadgeReminderResult {
  unreadIds: string[];
  count: number;
}

/**
 * v1.4.0 总控徽标 7 天静默纯函数判定：
 * - 从未看过或已超过 7 天冷却期 → 全部候选再次提醒；
 * - 7 天内已看过 → 过滤掉 seenIds，只提醒全新未见过 ID；剩余 0 返回 count=0（不显示任何数字或红点）；
 * - opts.synthetic=true（快照只有候选数量、没有真实 ID 列表）时，冷却期内视为已看过静默。
 */
export function resolveCliBadgeReminder(
  candidateIds: readonly string[] | undefined | null,
  seen: CliBadgeSeenState | null | undefined,
  now: number = Date.now(),
  ttlMs: number = CLI_BADGE_SEEN_TTL_MS,
  opts: { synthetic?: boolean } = {},
): CliBadgeReminderResult {
  const candidates = normalizeSeenIds(candidateIds ?? []);
  if (candidates.length === 0) return { unreadIds: [], count: 0 };
  if (!isCliBadgeSeenWithinTtl(seen, now, ttlMs)) {
    return { unreadIds: candidates, count: candidates.length };
  }
  if (opts.synthetic === true) {
    // 快照只有聚合数量、无真实候选 ID：7 天冷却期内按已看过静默
    return { unreadIds: [], count: 0 };
  }
  const seenSet = new Set(seen?.seenIds ?? []);
  const unreadIds = candidates.filter((id) => !seenSet.has(id));
  return { unreadIds, count: unreadIds.length };
}

/** 仅返回 7 天内未看过 / 超过 7 天需再次提醒的候选 CLI ID 列表 */
export function filterUnseenCliCandidateIds(
  candidateIds: readonly string[] | undefined | null,
  seen: CliBadgeSeenState | null | undefined,
  now: number = Date.now(),
  ttlMs: number = CLI_BADGE_SEEN_TTL_MS,
): string[] {
  return resolveCliBadgeReminder(candidateIds, seen, now, ttlMs).unreadIds;
}

export interface CandidateCliBadgeSource {
  ids: string[];
  /** true 表示 ID 列表来自候选数量的聚合占位（无真实 CLI ID） */
  synthetic: boolean;
}

/**
 * 从工作台快照收集「本机新发现候选 CLI」ID 列表：
 * - 快照若携带候选 ID 数组字段，直接使用真实 ID；
 * - adapters 若携带 available && !registered 探测标记，使用真实候选 ID；
 * - 仅有 newlyDiscoveredAgents 数量时，回退为稳定聚合占位 ID（synthetic=true）。
 */
export function collectCandidateCliIds(
  snapshot: unknown,
): CandidateCliBadgeSource {
  if (!snapshot || typeof snapshot !== 'object') {
    return { ids: [], synthetic: false };
  }
  const record = snapshot as Record<string, unknown>;
  for (const key of [
    'newlyDiscoveredCliIds',
    'newlyDiscoveredAgentIds',
    'candidateCliIds',
    'discoveredCliIds',
  ]) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    const ids = normalizeSeenIds(value);
    if (ids.length > 0) return { ids, synthetic: false };
  }
  const adaptersValue = record.adapters;
  const adapters = Array.isArray(adaptersValue) ? adaptersValue : [];
  const probeIds: string[] = [];
  for (const adapter of adapters as Array<Record<string, unknown>>) {
    if (!adapter || typeof adapter !== 'object') continue;
    if (adapter.available === true && adapter.registered === false) {
      const id = typeof adapter.id === 'string' ? adapter.id.trim() : '';
      if (id) probeIds.push(id);
    }
  }
  if (probeIds.length > 0) {
    return { ids: normalizeSeenIds(probeIds), synthetic: false };
  }
  const countValue = record.newlyDiscoveredAgents;
  if (
    typeof countValue === 'number' &&
    Number.isFinite(countValue) &&
    countValue > 0
  ) {
    return { ids: [CLI_BADGE_SYNTHETIC_CANDIDATE_ID], synthetic: true };
  }
  return { ids: [], synthetic: false };
}
