import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentEvent,
  AgentEventKind,
  AgentRunRecord,
  BossSessionState,
  DagNode,
  HostTokenSource,
  MessageDeliveryMode,
  PipelineGraph,
  PipelineRecord,
  TraceEvalPayload,
  TraceSpan,
  WorkbenchSnapshot,
} from '../src/shared/types.js';
import { BossChatDrawer } from './BossChatDrawer.js';
import { copyTextToClipboard } from './clipboard.js';
import { GlobalConsole } from './GlobalConsole.js';
import { SimpleMarkdown } from './markdown.js';
import {
  SwarmFlowView,
  errorCategoryLabel,
  type DAGRetryMode,
} from './SwarmFlowView.js';
import {
  formatPercentValue,
  hostKindLabel,
  hostTokenSourceLabel,
  resolveWorkbenchBilling,
} from './billing.js';
import {
  CANONICAL_STATUS_META,
  CLI_BADGE_SEEN_TTL_MS,
  PINHAOFAN_CLI_BADGE_SEEN_KEY,
  cleanExternalHostSubtitle,
  collectCandidateCliIds,
  collectRetryAttempts,
  dedupeDisplaySubtitle,
  deriveReviewReason,
  filterUnseenCliCandidateIds,
  formatAgentDisplayName,
  formatAgentModelMeta,
  formatExternalHostLabel,
  groupGateAttempts,
  isCliBadgeSeenWithinTtl,
  normalizeNodeStatus,
  readCliBadgeSeenState,
  resolveCliBadgeReminder,
  writeCliBadgeSeenState,
  type AgentRunWithV110,
  type CliBadgeSeenState,
  type DagDensity,
  type DagNodeWithV110,
  type GateAttemptTab,
  type RoleSpecV110Extras,
} from './dag-layout.js';

import {
  GATE_KIND_META,
  buildPipelineSearchUrl,
  formatGateCommandLabel,
  formatSessionGroupTitle,
  formatShortSessionId,
  groupPipelinesBySession,
  hasNewerUiVersion,
  isServerVersionNewer,
  parsePipelineIdFromSearch,
  resolveGateKind,
  resolveGateVerificationNotice,
  stripGateDurationNoise,
  stripRedundantHostSessionPrefix,
  type SessionGroup,
} from './pipeline-helpers.js';
import {
  buildBrowserOpenUrl,
  createTransport,
  DEFAULT_HTTP_WORKBENCH_URL,
  readStoredScopedConvId,
  SCOPED_CONV_STORAGE_KEY,
  setFollowRuntimeState,
  type SnapshotFetchOptions,
  type UiHostCapabilities,
  type WorkbenchTransport,
} from './transport.js';

export { hasNewerUiVersion, isServerVersionNewer };

/** v1.4.0：总控 CLI 徽标 7 天静默契约（与 GlobalConsole 共享同一 localStorage key / 结构） */
export {
  CLI_BADGE_SEEN_TTL_MS,
  PINHAOFAN_CLI_BADGE_SEEN_KEY,
  collectCandidateCliIds,
  filterUnseenCliCandidateIds,
  isCliBadgeSeenWithinTtl,
  readCliBadgeSeenState,
  resolveCliBadgeReminder,
  writeCliBadgeSeenState,
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** 状态圆点样式映射（AgentRunRecord / DagNode 共用，统一 6 态规范状态） */
function agentStatusDotClass(status: string): string {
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

/** 唯一 6 态节点状态文案（全部节点徽章 / 状态栏统一调用） */
function statusLabel(status?: string | null): string {
  return CANONICAL_STATUS_META[normalizeNodeStatus(status)].label;
}

const PIPELINE_STATUS_LABELS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '已失败',
  archived: '已归档',
};

function pipelineStatusLabel(status: string): string {
  return PIPELINE_STATUS_LABELS[status] ?? status;
}

/** v1.5.0：流水线状态圆点样式（顶栏 / 左栏本会话流水线快切共用） */
function pipelineStatusDotClass(status: string): string {
  switch (status) {
    case 'active':
      return 'dot-running';
    case 'completed':
      return 'dot-completed';
    case 'failed':
      return 'dot-failed';
    case 'paused':
    case 'archived':
      return 'dot-paused';
    default:
      return 'dot-pending';
  }
}

const PHASE_LABELS: Record<string, string> = {
  plan: '规划',
  implement: '实现',
  repair: '修复',
  test: '测试',
  review: '评审',
};

function phaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? phase;
}

function formatClockTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function shortProfileLabel(profile: { name: string } | undefined): string {
  if (!profile) return '占比';
  const head = profile.name.split(/[（(]/)[0]?.trim() || profile.name;
  return head.length > 10 ? `${head.slice(0, 10)}…` : head;
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? '';
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

/* ------------------ v2.1.0 工作流编排公示条（Workflow Plan Strip） ------------------ */

/** v2.1.0 流水线可选携带的工作流编排字段（旧历史流水线无此字段时保持干净隐藏） */
export interface PipelineWorkflowExtras {
  workflowPresetId?: string;
  workflowPresetName?: string;
  workflowReason?: string;
  workflowSteps?: ReadonlyArray<unknown>;
}

/** v2.1.0 内置工作流谱系展示元数据（图标 / 名称 / 适用场景） */
export type WorkflowPresetMetaKey =
  | 'solo'
  | 'standard'
  | 'parallel'
  | 'race'
  | 'audit'
  | 'custom';

export interface WorkflowPresetMeta {
  key: WorkflowPresetMetaKey;
  icon: string;
  defaultName: string;
  scenario: string;
}

const WORKFLOW_PRESET_META_LIST: ReadonlyArray<
  WorkflowPresetMeta & { pattern: RegExp }
> = [
  {
    key: 'solo',
    icon: '⚡',
    defaultName: '极速单兵',
    scenario: '单兵直推的极速路径，跳过冗余阶段，适合小修小改与明确单点任务',
    pattern: /极速|单兵|快修|轻量|solo|speed|fast|quick/i,
  },
  {
    key: 'standard',
    icon: '🧭',
    defaultName: '标准研发闭环',
    scenario: '规划 → 实现 → 测试 → 独立只读审核 → 打回修复，适合常规功能开发',
    pattern: /标准|闭环|默认|standard|default/i,
  },
  {
    key: 'parallel',
    icon: '🔀',
    defaultName: '并行分工攻坚',
    scenario: '先拆解再并行分工实现，统一收口验收，适合可切分的中大型任务',
    pattern: /并行|分工|攻坚|parallel|split|swarm/i,
  },
  {
    key: 'race',
    icon: '🏁',
    defaultName: '赛马优选',
    scenario: '多路赛马并行实现、对比择优收口，适合方案不确定需比稿的任务',
    pattern: /赛马|择优|对比|race/i,
  },
  {
    key: 'audit',
    icon: '🔍',
    defaultName: '只读深度审计',
    scenario: '只读扫描、独立复核不落改动，适合安全审计、故障复盘与代码体检',
    pattern: /只读|审计|体检|巡检|audit|readonly|read-only/i,
  },
];

/** 根据预设 ID / 名称解析工作流派系展示元数据（未知预设安全回退自定义样式） */
export function resolveWorkflowPresetMeta(
  presetId?: string,
  presetName?: string,
): WorkflowPresetMeta {
  const haystack = `${presetName ?? ''} ${presetId ?? ''}`;
  if (haystack.trim()) {
    const matched = WORKFLOW_PRESET_META_LIST.find((item) =>
      item.pattern.test(haystack),
    );
    if (matched) {
      return {
        key: matched.key,
        icon: matched.icon,
        defaultName: matched.defaultName,
        scenario: matched.scenario,
      };
    }
  }
  return {
    key: 'custom',
    icon: '🧩',
    defaultName: '自定义工作流',
    scenario: '按当前流程预设编排执行的组合工作流',
  };
}

export type WorkflowPlanStepStatus = 'completed' | 'running' | 'failed' | 'pending';

export interface WorkflowPlanStepView {
  key: string;
  label: string;
  phase?: string;
  status: WorkflowPlanStepStatus;
}

export interface WorkflowPlanSummary {
  presetId?: string;
  presetName: string;
  meta: WorkflowPresetMeta;
  reason?: string;
  steps: WorkflowPlanStepView[];
}

function normalizeWorkflowStepStatus(
  raw: unknown,
): WorkflowPlanStepStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (
    ['completed', 'complete', 'done', 'passed', 'pass', 'success', 'succeeded', 'finished'].includes(
      value,
    )
  ) {
    return 'completed';
  }
  if (
    ['running', 'active', 'in_progress', 'doing', 'executing', 'started', 'waiting_host'].includes(
      value,
    )
  ) {
    return 'running';
  }
  if (['failed', 'fail', 'error', 'aborted', 'rejected', 'timeout'].includes(value)) {
    return 'failed';
  }
  if (['pending', 'queued', 'todo', 'waiting', 'idle'].includes(value)) {
    return 'pending';
  }
  return undefined;
}

/** 依据当前流水线已存在的 agents 阶段（phase / taskGroup）推导计划步骤状态 */
function deriveWorkflowStepStatusFromAgents(
  step: { id?: string; phase?: string; label?: string },
  agents: AgentRunRecord[],
): WorkflowPlanStepStatus | undefined {
  if (!Array.isArray(agents) || agents.length === 0) return undefined;
  const matched = agents.filter((agent) => {
    if (!agent) return false;
    if (step.id && agent.taskGroup === step.id) return true;
    if (step.phase && agent.phase === step.phase) return true;
    return false;
  });
  if (matched.length === 0) return undefined;
  let hasRunning = false;
  let hasFailed = false;
  let completed = 0;
  for (const agent of matched) {
    const canonical = normalizeNodeStatus(agent.status);
    if (canonical === 'running' || canonical === 'waiting_host') hasRunning = true;
    else if (canonical === 'failed') hasFailed = true;
    else if (canonical === 'completed') completed += 1;
  }
  if (hasRunning) return 'running';
  if (hasFailed) return 'failed';
  if (completed === matched.length) return 'completed';
  return 'pending';
}

/** 读取流水线工作流编排信息并组装公示条视图模型；旧流水线无任何工作流字段时返回 null */
export function resolveWorkflowPlanSummary(
  pipeline?: PipelineRecord | null,
  agents: AgentRunRecord[] = [],
): WorkflowPlanSummary | null {
  if (!pipeline) return null;
  const extras = pipeline as unknown as PipelineWorkflowExtras;
  const presetId =
    typeof extras.workflowPresetId === 'string' ? extras.workflowPresetId.trim() : '';
  const presetName =
    typeof extras.workflowPresetName === 'string'
      ? extras.workflowPresetName.trim()
      : '';
  const reason =
    typeof extras.workflowReason === 'string' ? extras.workflowReason.trim() : '';
  const rawSteps = Array.isArray(extras.workflowSteps) ? extras.workflowSteps : [];

  const steps: WorkflowPlanStepView[] = [];
  rawSteps.forEach((raw, index) => {
    let stepId: string | undefined;
    let phase: string | undefined;
    let label = '';
    let explicitStatus: WorkflowPlanStepStatus | undefined;
    if (typeof raw === 'string') {
      label = raw.trim();
    } else if (raw && typeof raw === 'object') {
      const record = raw as Record<string, unknown>;
      stepId =
        typeof record.id === 'string' && record.id.trim()
          ? record.id.trim()
          : undefined;
      phase =
        typeof record.phase === 'string' && record.phase.trim()
          ? record.phase.trim()
          : undefined;
      const rawLabel = record.label ?? record.title ?? record.name;
      label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
      explicitStatus =
        normalizeWorkflowStepStatus(record.status) ??
        normalizeWorkflowStepStatus(record.state);
      if (!explicitStatus && typeof record.completed === 'boolean') {
        explicitStatus = record.completed ? 'completed' : undefined;
      }
      if (!explicitStatus && typeof record.done === 'boolean') {
        explicitStatus = record.done ? 'completed' : undefined;
      }
    }
    if (!label && phase) label = phaseLabel(phase);
    if (!label) label = `步骤 ${index + 1}`;
    const status =
      explicitStatus ??
      deriveWorkflowStepStatusFromAgents({ id: stepId, phase, label }, agents) ??
      'pending';
    steps.push({
      key: stepId ? `${index + 1}-${stepId}` : `${index + 1}-${label}`,
      label,
      ...(phase ? { phase } : {}),
      status,
    });
  });

  if (!presetName && !presetId && steps.length === 0) return null;
  const meta = resolveWorkflowPresetMeta(presetId, presetName);
  return {
    ...(presetId ? { presetId } : {}),
    presetName: presetName || meta.defaultName,
    meta,
    ...(reason ? { reason } : {}),
    steps,
  };
}

const WORKFLOW_PLAN_STATUS_LABELS: Record<WorkflowPlanStepStatus, string> = {
  completed: '已完成',
  running: '进行中',
  failed: '异常',
  pending: '待执行',
};

/** v2.1.0 工作台 DAG 流程图顶部「工作流编排公示条」：纯展示、不撑高画布，旧流水线保持干净隐藏 */
function WorkflowPlanStrip({
  pipeline,
  agents,
}: {
  pipeline?: PipelineRecord;
  agents: AgentRunRecord[];
}): React.ReactElement | null {
  const summary = useMemo(
    () => resolveWorkflowPlanSummary(pipeline, agents),
    [pipeline, agents],
  );
  if (!summary) return null;
  const doneCount = summary.steps.filter((step) => step.status === 'completed').length;
  const runningCount = summary.steps.filter((step) => step.status === 'running').length;
  return (
    <div
      className={`wf-plan-strip wf-plan-tone-${summary.meta.key}`}
      role="group"
      aria-label={`工作流编排：${summary.presetName}`}
    >
      <span
        className="wf-plan-badge"
        title={`${summary.meta.icon} ${summary.presetName} · ${summary.meta.scenario}`}
      >
        <span className="wf-plan-badge-icon" aria-hidden="true">
          {summary.meta.icon}
        </span>
        <span className="wf-plan-badge-name">{summary.presetName}</span>
      </span>
      {summary.steps.length > 0 && (
        <ol className="wf-plan-steps" aria-label="工作流计划步骤">
          {summary.steps.map((step, index) => (
            <li
              key={step.key}
              className={`wf-plan-step wf-plan-step-${step.status}`}
              title={`步骤 ${index + 1}：${step.label}（${
                WORKFLOW_PLAN_STATUS_LABELS[step.status]
              }）${step.phase ? ` · ${phaseLabel(step.phase)}` : ''}`}
            >
              {index > 0 && (
                <span className="wf-plan-arrow" aria-hidden="true">
                  →
                </span>
              )}
              <span className="wf-plan-step-num">{index + 1}.</span>
              <i className="wf-plan-step-dot" aria-hidden="true" />
              <span className="wf-plan-step-label">{step.label}</span>
            </li>
          ))}
        </ol>
      )}
      {summary.steps.length > 0 && (
        <span
          className="wf-plan-progress"
          title={`已完成 ${doneCount} / ${summary.steps.length} 个阶段${
            runningCount > 0 ? `（${runningCount} 个进行中）` : ''
          }`}
        >
          {doneCount}/{summary.steps.length}
        </span>
      )}
      {summary.reason && (
        <span className="wf-plan-reason" title={`AI 选用该工作流模式的理由：${summary.reason}`}>
          <span className="wf-plan-reason-icon" aria-hidden="true">
            💡
          </span>
          <span className="wf-plan-reason-text">{summary.reason}</span>
        </span>
      )}
    </div>
  );
}

interface ReplayState {
  pipelineId: string;
  title: string;
  hostConversationTitle?: string;
  /** 来源：global=从全屏总控进入，session=从已绑定会话进入 */
  origin?: 'global' | 'session';
  /** readonly=只读查看（历史详情 / 跨会话只读）；interactive=独立 Web 未绑定会话进入活跃流水线工作台（可直聊与操作） */
  mode?: 'readonly' | 'interactive';
}

/** 读取 URL 查询参数 ?pipeline=<id> 用于直达聚焦 */
function readUrlPipelineId(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  return parsePipelineIdFromSearch(window.location.search);
}

/* ------------------ v2.0.0 右侧同屏自动跟随模式（?host=codex&follow=1） ------------------ */

export type FollowHostKind = 'codex' | 'antigravity';

export interface FollowUrlParams {
  host?: FollowHostKind;
  follow: boolean;
}

/** 解析右侧同屏自动跟随 URL 参数：host 支持 codex / antigravity，follow 支持 1 / true */
export function parseFollowSearch(search: string): FollowUrlParams {
  try {
    const params = new URLSearchParams(search || '');
    const hostRaw = (params.get('host') ?? '').trim().toLowerCase();
    const host: FollowHostKind | undefined =
      hostRaw === 'codex' || hostRaw === 'antigravity' ? hostRaw : undefined;
    const followRaw = (params.get('follow') ?? '').trim().toLowerCase();
    const follow = followRaw === '1' || followRaw === 'true';
    return { ...(host ? { host } : {}), follow };
  } catch {
    return { follow: false };
  }
}

function readUrlFollowParams(): FollowUrlParams {
  if (typeof window === 'undefined') return { follow: false };
  return parseFollowSearch(window.location.search);
}

/** 浏览器 HTTP 模式下轻同步 ?pipeline=<id>（replaceState，不触发刷屏/历史堆积，保留 token 等参数） */
function syncUrlPipelineParam(pipelineId: string | undefined): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const current =
      parsePipelineIdFromSearch(window.location.search) ?? undefined;
    if (current === (pipelineId ?? undefined)) return;
    const next = buildPipelineSearchUrl(window.location.href, pipelineId);
    window.history.replaceState(window.history.state, '', next);
  } catch {
    // 忽略 URL 同步失败
  }
}

function persistScopedConvId(id: string | undefined): void {
  try {
    if (id) window.sessionStorage.setItem(SCOPED_CONV_STORAGE_KEY, id);
  } catch {
    // 忽略 sessionStorage 不可用
  }
}

function clearPersistedScopedConvId(): void {
  try {
    window.sessionStorage.removeItem(SCOPED_CONV_STORAGE_KEY);
  } catch {
    // 忽略 sessionStorage 不可用
  }
}

/** 回放快照仅保留目标流水线相关数据；目标不存在时返回 null，避免误导展示其他会话 */function buildReplaySnapshot(
  snapshot: WorkbenchSnapshot,
  pipelineId: string,
): WorkbenchSnapshot | null {
  const pipelines = snapshot.pipelines.filter((p) => p.id === pipelineId);
  if (pipelines.length === 0) return null;
  return {
    ...snapshot,
    scopedConversationId: undefined,
    activePipelineId: pipelineId,
    pipelines,
    agents: snapshot.agents.filter((a) => a.pipelineId === pipelineId),
    events: snapshot.events.filter((e) => e.pipelineId === pipelineId),
    inbox: [],
  };
}

type EventFilter = 'all' | 'dialog' | 'tools';
/** v1.3.0 节点详情子页签：节点日志 / 状态与改动 / 链路测评（严格属于当前流水线，移除混入其他历史的外部会话 Tab） */
type DetailTab = 'stream' | 'status' | 'eval';
const DETAIL_TABS: Array<[DetailTab, string]> = [
  ['stream', '节点日志'],
  ['status', '状态与改动'],
  ['eval', '链路测评'],
];

function spanSeverity(status: TraceSpan['status']): 'ok' | 'warn' | 'fail' {
  if (status === 'ok') return 'ok';
  if (status === 'error' || status === 'aborted') return 'fail';
  return 'warn';
}

const DIALOG_KINDS = new Set<AgentEventKind>([
  'assistant_msg',
  'human_msg',
  'manager_msg',
  'thinking',
  'error',
]);
const TOOL_KINDS = new Set<AgentEventKind>(['tool_call', 'tool_result']);

function matchesEventFilter(ev: AgentEvent, filter: EventFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'tools') return TOOL_KINDS.has(ev.kind);
  if (DIALOG_KINDS.has(ev.kind)) return true;
  // 兼容历史 / 扩展 summary、conclusion 结论事件归入「结论与对话」视图
  return /summary|conclusion|final/i.test(String(ev.kind));
}

/**
 * 是否对本次快照/指令请求启用严格会话作用域：
 * - MCP 宿主面板始终严格隔离；
 * - Web 镜像仅在有会话绑定时才严格，否则浏览器直接打开会永久空白。
 */
function shouldStrictSessionScope(
  mode: UiHostCapabilities['mode'],
  conversationId?: string,
): boolean {
  return mode === 'mcp-app' || Boolean(conversationId);
}

/** 容错读取 runtime.autoRemindSupervisor（后端可选字段，可能尚未下发） */
function readAutoRemindFlag(runtime: unknown): boolean | undefined {
  if (!runtime || typeof runtime !== 'object') return undefined;
  const value = (runtime as { autoRemindSupervisor?: unknown })
    .autoRemindSupervisor;
  return typeof value === 'boolean' ? value : undefined;
}

const EVENT_FILTERS: Array<[EventFilter, string]> = [
  ['all', '全部'],
  ['dialog', '结论与对话'],
  ['tools', '工具'],
];

/* ------------------ v1.1.0 工作区三栏显隐 + 可拖拽分隔线（持久化） ------------------ */

export type WorkspaceView = 'list' | 'both' | 'flow';

/** 三颗独立面板显隐开关（列表 / 流程图 / 详情） */
export interface WorkspacePanelVisibility {
  showList: boolean;
  showFlow: boolean;
  showDetail: boolean;
}

/** 三栏可拖拽尺寸（宽屏竖直分隔线 + 窄面板水平 / 竖直分隔线 + 底栏详情高度） */
export interface WorkspacePanelSizes {
  railWidth: number;
  detailWidthPct: number;
  narrowTopPct: number;
  narrowRailWidth: number;
  /** v1.3.0：详情区停靠底栏时的高度占比 */
  detailHeightPct: number;
}

const WORKSPACE_VIEW_STORAGE_KEY = 'pinhaofan_workspace_view';
const PANEL_VISIBILITY_STORAGE_KEY = 'pinhaofan_panel_visibility';
const PANEL_SIZES_STORAGE_KEY = 'pinhaofan_panel_sizes';
const DAG_DENSITY_STORAGE_KEY = 'pinhaofan_dag_density';
const DETAIL_DOCK_STORAGE_KEY = 'pinhaofan_detail_dock';

export const DEFAULT_PANEL_VISIBILITY: WorkspacePanelVisibility = {
  showList: true,
  showFlow: true,
  showDetail: true,
};

/** v1.3.0：窄屏（<960px）首次进入默认关闭左侧节点列表，把宽度全留给流程图与详情 */
export const NARROW_DEFAULT_PANEL_VISIBILITY: WorkspacePanelVisibility = {
  showList: false,
  showFlow: true,
  showDetail: true,
};

export const DEFAULT_PANEL_SIZES: WorkspacePanelSizes = {
  railWidth: 216,
  detailWidthPct: 42,
  narrowTopPct: 44,
  narrowRailWidth: 168,
  detailHeightPct: 44,
};

/** v1.3.0：详情区停靠方向（右栏 / 底栏） */
export type DetailDock = 'right' | 'bottom';

/** v1.3.0：根据宽窄视口给出详情停靠默认值（>=960 右栏，<960 底栏） */
export function resolveDefaultDetailDock(isWideViewport: boolean): DetailDock {
  return isWideViewport ? 'right' : 'bottom';
}

function sanitizeDagDensity(value: unknown): DagDensity {
  return value === 'minimal' || value === 'standard' || value === 'detail'
    ? value
    : 'standard';
}

function readStoredDagDensity(): DagDensity {
  try {
    return sanitizeDagDensity(
      window.localStorage.getItem(DAG_DENSITY_STORAGE_KEY),
    );
  } catch {
    // 忽略无痕 / 禁存储环境
  }
  return 'standard';
}

function readStoredDetailDock(defaultDock: DetailDock): DetailDock {
  try {
    const raw = window.localStorage.getItem(DETAIL_DOCK_STORAGE_KEY);
    if (raw === 'right' || raw === 'bottom') return raw;
  } catch {
    // 忽略无痕 / 禁存储环境
  }
  return defaultDock;
}

type PanelSeparatorKind =
  | 'rail'
  | 'detail'
  | 'detail-bottom'
  | 'narrow-top'
  | 'narrow-rail';

const PANEL_SIZE_LIMITS: Record<keyof WorkspacePanelSizes, [number, number]> = {
  railWidth: [156, 380],
  detailWidthPct: [24, 72],
  narrowTopPct: [20, 78],
  narrowRailWidth: [120, 260],
  detailHeightPct: [20, 78],
};

const PANEL_TOGGLES: Array<{
  key: keyof WorkspacePanelVisibility;
  area: 'left' | 'center' | 'right';
  visibleLabel: string;
  hiddenLabel: string;
  shortLabel: string;
}> = [
  {
    key: 'showList',
    area: 'left',
    visibleLabel: '显示子 Agent 列表',
    hiddenLabel: '隐藏子 Agent 列表',
    shortLabel: '子 Agent 列表',
  },
  {
    key: 'showFlow',
    area: 'center',
    visibleLabel: '显示 DAG 流程图',
    hiddenLabel: '隐藏 DAG 流程图',
    shortLabel: 'DAG 流程图',
  },
  {
    key: 'showDetail',
    area: 'right',
    visibleLabel: '显示节点详情',
    hiddenLabel: '隐藏节点详情',
    shortLabel: '节点详情',
  },
];

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function sanitizePanelVisibility(input: unknown): WorkspacePanelVisibility {
  const record =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const next: WorkspacePanelVisibility = {
    showList: typeof record.showList === 'boolean' ? record.showList : true,
    showFlow: typeof record.showFlow === 'boolean' ? record.showFlow : true,
    showDetail: typeof record.showDetail === 'boolean' ? record.showDetail : true,
  };
  if (!next.showList && !next.showFlow && !next.showDetail) {
    return { ...DEFAULT_PANEL_VISIBILITY };
  }
  return next;
}

function readStoredPanelVisibility(narrowDefault = false): WorkspacePanelVisibility {
  try {
    const raw = window.localStorage.getItem(PANEL_VISIBILITY_STORAGE_KEY);
    if (raw) return sanitizePanelVisibility(JSON.parse(raw));
    // 兼容迁移旧版 3 选 1 互斥视图 key
    const legacy = window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY);
    if (legacy === 'list') {
      return { showList: true, showFlow: false, showDetail: true };
    }
    if (legacy === 'flow') {
      return { showList: false, showFlow: true, showDetail: true };
    }
    if (legacy === 'both') return { ...DEFAULT_PANEL_VISIBILITY };
  } catch {
    // 忽略无痕 / 禁存储环境与非法 JSON
  }
  // v1.3.0：窄屏且用户从未手动保存过显隐偏好时，默认关闭左侧列表
  if (narrowDefault) return { ...NARROW_DEFAULT_PANEL_VISIBILITY };
  return { ...DEFAULT_PANEL_VISIBILITY };
}

function sanitizePanelSizes(input: unknown): WorkspacePanelSizes {
  const record =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const result: WorkspacePanelSizes = { ...DEFAULT_PANEL_SIZES };
  for (const key of Object.keys(PANEL_SIZE_LIMITS) as Array<
    keyof WorkspacePanelSizes
  >) {
    const raw = record[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const [min, max] = PANEL_SIZE_LIMITS[key];
      result[key] = Math.round(clampNumber(raw, min, max) * 100) / 100;
    }
  }
  return result;
}

function readStoredPanelSizes(): WorkspacePanelSizes {
  try {
    const raw = window.localStorage.getItem(PANEL_SIZES_STORAGE_KEY);
    if (raw) return sanitizePanelSizes(JSON.parse(raw));
  } catch {
    // 忽略无痕 / 禁存储环境与非法 JSON
  }
  return { ...DEFAULT_PANEL_SIZES };
}

function panelVisibilityLabel(visibility: WorkspacePanelVisibility): string {
  const parts: string[] = [];
  if (visibility.showList) parts.push('列表');
  if (visibility.showFlow) parts.push('流程图');
  if (visibility.showDetail) parts.push('详情');
  return parts.join(' + ') || '列表';
}

/** 类似 IDE 侧栏切换图标的方形面板显隐按钮：实心区域表示当前显示，空心表示当前隐藏 */
function PanelVisibilityIcon({
  area,
  visible,
}: {
  area: 'left' | 'center' | 'right';
  visible: boolean;
}): React.ReactElement {
  const rects = {
    left: { x: 2.8, y: 3.6, width: 3.2, height: 8.8 },
    center: { x: 6.6, y: 3.6, width: 2.8, height: 8.8 },
    right: { x: 10, y: 3.6, width: 3.2, height: 8.8 },
  } as const;
  const areaRect = rects[area];
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect
        x="1.5"
        y="2.5"
        width="13"
        height="11"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M6.3 3.4v9.2M9.7 3.4v9.2"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.4"
        strokeWidth="0.8"
      />
      <rect
        x={areaRect.x}
        y={areaRect.y}
        width={areaRect.width}
        height={areaRect.height}
        rx="0.6"
        fill={visible ? 'currentColor' : 'none'}
        fillOpacity="0.85"
        stroke="currentColor"
        strokeWidth="1"
      />
    </svg>
  );
}

/** v1.3.0：详情停靠方向图标（右栏 / 底栏） */
function DetailDockIcon({ dock }: { dock: DetailDock }): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect
        x="1.5"
        y="2.5"
        width="13"
        height="11"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <rect
        x={dock === 'right' ? 9.4 : 2.6}
        y={dock === 'right' ? 3.6 : 8.9}
        width={dock === 'right' ? 4.0 : 10.8}
        height={dock === 'right' ? 8.8 : 3.5}
        rx="0.7"
        fill="currentColor"
        fillOpacity="0.8"
      />
    </svg>
  );
}

/** v1.3.0：安全图片地址判定（仅允许 http(s) / 站内绝对路径 / 简单相对路径，拒绝 javascript:、data: 等危险协议） */
export function isSafeImageUrl(raw: string): boolean {
  const url = (raw ?? '').trim();
  if (!url) return false;
  if (/^https?:\/\//i.test(url)) return true;
  if (/^\/(?!\/)/.test(url)) return true;
  if (/^\.{1,2}\//.test(url)) return true;
  return false;
}

/** v1.3.0：从文本中提取安全图片地址（Markdown 图片语法 + 常见图片后缀直链） */
export function extractSafeImageUrls(
  text: string,
): Array<{ alt: string; url: string }> {
  const rawText = text ?? '';
  const found: Array<{ alt: string; url: string }> = [];
  const seen = new Set<string>();
  const push = (alt: string, url: string) => {
    const cleanUrl = url.trim();
    if (!isSafeImageUrl(cleanUrl) || seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    found.push({ alt: alt.trim(), url: cleanUrl });
  };
  const mdRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdRe.exec(rawText)) !== null) {
    push(match[1] ?? '', match[2] ?? '');
  }
  const urlRe =
    /(https?:\/\/[^\s<>"'`]+?\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^\s<>"'`]*)?)/gi;
  while ((match = urlRe.exec(rawText)) !== null) {
    push('', match[1] ?? '');
  }
  return found;
}

/** v1.3.0：门禁耗时友好格式 */
function formatGateDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** v2.2.0：解析门禁节点分层（优先 node.gateKind / meta.gateKind，历史数据按标题 / 命令轻量推断） */
function resolveGateKindForNode(node: DagNode, command?: string) {
  const ext = node as DagNodeWithV110;
  const resolvedCommand =
    command ??
    String(ext.gateCommand ?? node.meta?.command ?? node.title ?? '');
  return resolveGateKind({
    gateKind: ext.gateKind ?? node.meta?.gateKind,
    kind: node.meta?.kind,
    name: node.title,
    command: resolvedCommand,
    title: node.title,
  });
}

/**
 * v1.3.0 只读长文本弹窗阅读器：
 * 干净居中模态窗体，支持 SimpleMarkdown、安全图片渲染（<img>）、一键复制、ESC / 点击遮罩关闭。
 */
function TextViewerModal({
  title,
  text,
  markdown = false,
  mono = false,
  onClose,
  notify,
}: {
  title: string;
  text: string;
  markdown?: boolean;
  mono?: boolean;
  onClose: () => void;
  notify: (message: string) => void;
}): React.ReactElement {
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const images = markdown ? extractSafeImageUrls(text) : [];

  const handleCopy = () => {
    if (!text) {
      notify('没有可复制的内容');
      return;
    }
    void copyTextToClipboard(text)
      .then((ok) => notify(ok ? '已复制全文到剪贴板' : '复制失败，请手动选择文本复制'))
      .catch(() => notify('复制失败，请手动选择文本复制'));
  };

  return (
    <div
      className="text-viewer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="text-viewer-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="text-viewer-head">
          <strong className="text-viewer-title" title={title}>
            {title}
          </strong>
          <span className="spacer" />
          <button
            type="button"
            className="text-viewer-copy"
            onClick={handleCopy}
            title="一键复制全文"
          >
            ⧉ 复制全文
          </button>
          <button
            type="button"
            className="text-viewer-close"
            onClick={onClose}
            title="关闭（ESC / 点击遮罩）"
          >
            ✕ 关闭
          </button>
        </div>
        <div className={`text-viewer-body ${mono ? 'mono' : ''}`}>
          {markdown ? (
            <SimpleMarkdown text={text || '（无正文）'} />
          ) : (
            <pre className="text-viewer-pre">{text || '（无正文）'}</pre>
          )}
          {images.length > 0 && (
            <div className="text-viewer-images">
              {images.map((img, idx) => (
                <figure key={`${img.url}-${idx}`} className="text-viewer-figure">
                  <img
                    src={img.url}
                    alt={img.alt || '附图'}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                  {img.alt && <figcaption>{img.alt}</figcaption>}
                </figure>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 极简 AgentSidecar（边车台）工作台：专注“实时观察 + 真人直接对话子 Agent + 摘要复制到主 Agent”，零表单冗余 */
export function App(): React.ReactElement {
  const transportRef = useRef<WorkbenchTransport | null>(null);
  const [caps, setCaps] = useState<UiHostCapabilities>({
    mode: 'http',
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenWorkspaceFile: false,
  });
  /** 最新宿主能力（供不重渲染的 useCallback / 轮询闭包读取） */
  const capsRef = useRef<UiHostCapabilities>(caps);
  const [rawSnap, setRawSnap] = useState<WorkbenchSnapshot | null>(null);
  const rawSnapRef = useRef<WorkbenchSnapshot | null>(null);
  /** URL ?pipeline=<id> 直达聚焦待处理标记：处理完成前不覆盖查询参数 */
  const urlFocusPendingRef = useRef<string | undefined>(readUrlPipelineId());
  const [transport, setTransport] = useState<WorkbenchTransport | null>(null);
  const [selectedPipelineId, setSelectedPipelineId] = useState<string | undefined>();
  const selectedPipelineIdRef = useRef<string | undefined>(undefined);
  const userPinnedPipelineRef = useRef(false);
  const latestKnownPipelineIdRef = useRef<string | undefined>(undefined);
  /** v2.0.0：右侧同屏自动跟随模式（?host=codex&follow=1） */
  const [followParams] = useState<FollowUrlParams>(() => readUrlFollowParams());
  const followHost = followParams.host;
  const followRequested = Boolean(followHost && followParams.follow);
  const [followPaused, setFollowPaused] = useState(false);
  const followActive = followRequested && !followPaused;
  const followHostRef = useRef<FollowHostKind | undefined>(followHost);
  const followActiveRef = useRef(followActive);
  const followPausedRef = useRef(followPaused);
  /** v2.0.0：从首次空态引导直达「总控 → 本机 Agent」页签 */
  const [globalLaunchTab, setGlobalLaunchTab] = useState<
    'sessions' | 'agents' | undefined
  >(undefined);
  /** v2.0.0：首次空态引导时探测本机外部 CLI 是否已安装 */
  const [onboardingCliState, setOnboardingCliState] = useState<
    'unknown' | 'checking' | 'available' | 'missing'
  >('unknown');
  const onboardingCliProbedRef = useRef(false);
  /** 双视图模式：session=右侧极简会话面板，global=全屏「AgentSidecar 总控」与设置中心 */
  const [viewMode, setViewMode] = useState<'session' | 'global'>('session');
  const viewModeRef = useRef<'session' | 'global'>('session');
  /** 聚焦 / 详情模式：从总控进入聚焦查看任意流水线，绝不与本会话混淆 */
  const [replay, setReplay] = useState<ReplayState | null>(null);
  const replayRef = useRef<ReplayState | null>(null);
  const replayOriginRef = useRef<'global' | 'session'>('session');
  const [replaySnap, setReplaySnap] = useState<WorkbenchSnapshot | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  /**
   * 主视图状态（宽窄屏语义统一）：
   * - 宽屏：swarm/stream 均表示左侧 DAG + 右侧节点详情同屏；boss 表示右侧展开内部主 Agent 对话；
   * - 窄屏：swarm=主视图 DAG 流程图（默认），stream=钻入选中节点详情，boss=钻入内部主 Agent 对话。
   */
  const [midView, setMidView] = useState<'swarm' | 'boss' | 'stream'>('swarm');
  /** 超标自动提醒主 AI 开关（防抖不刷屏，跟随 snapshot.runtime.autoRemindSupervisor） */
  const [autoRemindSupervisor, setAutoRemindSupervisor] = useState(false);
  const lastAutoRemindedKeyRef = useRef('');
  /** 本面板绑定的宿主会话 ID；sessionStorage 持久化，重连/热重载后仍保持本会话归属 */
  const [scopedConvId, setScopedConvId] = useState<string | undefined>(() =>
    readStoredScopedConvId(),
  );
  const scopedConvIdRef = useRef<string | undefined>(scopedConvId);
  /** v1.5.0：左栏「本会话流水线」迷你快切折叠态（默认展开） */
  const [sessionPipelineListOpen, setSessionPipelineListOpen] = useState(true);
  /** 宿主是否已主动推送过快照：为 true 时初始化不再无条件拉默认快照覆写本会话绑定 */
  const hasHostPushRef = useRef(false);
  /** 轮询 / 手动刷新防重入标记，避免并发请求重叠 */
  const pollInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const [lastRefreshedAt, setLastRefreshedAt] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [supervisorReminding, setSupervisorReminding] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>();
  /** 当前选中的 DAG 节点 ID（固定 4 类：external_host / internal_boss / agent / gate） */
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>();
  /** 正在执行的手动续跑/重跑/汇报操作 key（`${nodeId}:${mode}`） */
  const [retryBusyKey, setRetryBusyKey] = useState('');
  const [messageText, setMessageText] = useState('');
  const [toast, setToast] = useState('');
  const [expandedEvents, setExpandedEvents] = useState<Record<number, boolean>>({});
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [busy, setBusy] = useState(false);
  const [traceEval, setTraceEval] = useState<TraceEvalPayload | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceReloadTick, setTraceReloadTick] = useState(0);
  /** 统一宽窄断点（960px）：>= 960 左-右同屏；< 960 上-下同页分区（永不整页跳转） */
  const [isWide, setIsWide] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth >= 960,
  );
  /** v1.1.0 工作区三栏显隐：列表 / 流程图（中栏）/ 详情，三颗独立图标切换并持久化到 localStorage */
  const [panelVisibility, setPanelVisibility] = useState<WorkspacePanelVisibility>(
    () => readStoredPanelVisibility(!isWide),
  );
  /** v1.3.0：画布节点 3 档信息密度（极简 / 标准 / 详细），持久化 localStorage key `pinhaofan_dag_density` */
  const [dagDensity, setDagDensity] = useState<DagDensity>(() =>
    readStoredDagDensity(),
  );
  /** v1.3.0：详情区停靠方向（右栏 / 底栏），持久化 localStorage key `pinhaofan_detail_dock` */
  const [detailDock, setDetailDock] = useState<DetailDock>(() =>
    readStoredDetailDock(resolveDefaultDetailDock(isWide)),
  );
  /** v1.1.0：三栏可拖拽分隔线尺寸（宽屏竖直 + 窄面板水平/竖直），持久化到 localStorage */
  const [panelSizes, setPanelSizes] = useState<WorkspacePanelSizes>(() =>
    readStoredPanelSizes(),
  );
  /** 当前正在拖拽的分隔线类别（用于 is-resizing / dragging 视觉态） */
  const [resizingPanel, setResizingPanel] = useState<PanelSeparatorKind | null>(
    null,
  );
  const separatorDragCleanupRef = useRef<(() => void) | null>(null);
  const lastSeparatorDownRef = useRef<{
    kind: PanelSeparatorKind;
    at: number;
  } | null>(null);
  /** v1.1.0：节点详情全屏态（由详情顶部「⤢ 全屏详情」触发，隐藏列表与流程图，顶部「⤡ 退出全屏」精确还原进入前的 3 栏组合） */
  const [detailExpanded, setDetailExpanded] = useState(false);
  const detailVisibilityBeforeRef = useRef<WorkspacePanelVisibility | null>(
    null,
  );
  /** v1.3.0：图谱全屏态（与 detailExpanded 互斥；隐藏左侧列表与详情区，DAG 100% 铺满工作区） */
  const [flowExpanded, setFlowExpanded] = useState(false);
  const flowVisibilityBeforeRef = useRef<WorkspacePanelVisibility | null>(null);
  /** v1.4.0：全屏图谱双击节点弹出的悬浮详情抽屉（关闭后仍停留在全屏图谱） */
  const [floatDetailOpen, setFloatDetailOpen] = useState(false);
  /** v1.4.0：总控 CLI 徽标已读状态（与 GlobalConsole 共享 localStorage 契约，7 天静默） */
  const [cliBadgeSeen, setCliBadgeSeen] = useState<CliBadgeSeenState | null>(
    () => readCliBadgeSeenState(),
  );

  /** v1.4.0：退出全屏图谱时自动关闭悬浮详情抽屉 */
  useEffect(() => {
    if (!flowExpanded) setFloatDetailOpen(false);
  }, [flowExpanded]);

  /** v1.4.0：悬浮详情抽屉支持 ESC 关闭 */
  useEffect(() => {
    if (!floatDetailOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFloatDetailOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [floatDetailOpen]);

  /** v1.4.0：从总控返回 / 候选发现数变化时重读共享已读状态（Agent C 可能在总控写入） */
  useEffect(() => {
    const next = readCliBadgeSeenState();
    setCliBadgeSeen((cur) => {
      if (!cur && !next) return cur;
      if (
        cur &&
        next &&
        cur.seenAt === next.seenAt &&
        cur.seenIds.length === next.seenIds.length &&
        cur.seenIds.every((id, index) => id === next.seenIds[index])
      ) {
        return cur;
      }
      return next;
    });
  }, [viewMode, rawSnap?.newlyDiscoveredAgents]);

  /** v1.4.0：监听总控（GlobalConsole）写入已读状态后的自定义事件，即时刷新「⚙ 总控」红点（跨组件 7 天静默契约） */
  useEffect(() => {
    const syncCliBadgeSeen = () => {
      const next = readCliBadgeSeenState();
      setCliBadgeSeen((cur) => {
        if (!cur && !next) return cur;
        if (
          cur &&
          next &&
          cur.seenAt === next.seenAt &&
          cur.seenIds.length === next.seenIds.length &&
          cur.seenIds.every((id, index) => id === next.seenIds[index])
        ) {
          return cur;
        }
        return next;
      });
    };
    window.addEventListener('pinhaofan:cli-badge-seen', syncCliBadgeSeen);
    return () =>
      window.removeEventListener('pinhaofan:cli-badge-seen', syncCliBadgeSeen);
  }, []);
  /** v1.3.0：子 Agent 详情顶部「输入 / 输出 / 诊断」结构化概览区折叠与展开状态 */
  const [overviewCollapsed, setOverviewCollapsed] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState<{
    input?: boolean;
    output?: boolean;
  }>({});
  /** v1.4.0：执行过程（对话 / 工具调用 / 文件改动）默认折叠隐藏，随时一键展开 */
  const [processLogOpen, setProcessLogOpen] = useState(false);
  /** v1.3.0：只读长文本弹窗阅读器（输入指令 / 输出结论 / 门禁输出 / 调度指令） */
  const [textViewer, setTextViewer] = useState<{
    title: string;
    text: string;
    markdown?: boolean;
    mono?: boolean;
  } | null>(null);
  /** v1.3.0：同名门禁历次执行 Tab 选中项（`${id}#${index}`） */
  const [gateAttemptKey, setGateAttemptKey] = useState<string | undefined>();
  /** v1.3.0 节点详情页签：节点日志 / 状态与改动 / 链路测评（严格属于当前流水线，不再含外部会话 Tab） */
  const [detailTab, setDetailTab] = useState<DetailTab>('stream');
  /** 子 Agent 全部收尾提示横幅 + 是否自动通知主 AI（默认关闭防打扰） */
  const [batchFinished, setBatchFinished] = useState(false);
  const [autoNotifyOnFinish, setAutoNotifyOnFinish] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [resumeAllBusy, setResumeAllBusy] = useState(false);
  /** 终审回流横幅 / 内部主 Agent 对话室「交主 AI 终审」推送中状态 */
  const [bossReviewBusy, setBossReviewBusy] = useState(false);
  /** v1.6.0：未绑定会话视图不再展示直启表单；默认工作目录仅供 BossChatDrawer 预填 */
  const [quickCwd, setQuickCwd] = useState('');
  const batchTrackRef = useRef<{ pipelineId?: string; running: number }>({ running: 0 });
  const autoNotifyRef = useRef(false);
  const notifyMainConversationRef = useRef<(pipelineId?: string) => Promise<void>>(
    async () => {},
  );

  const streamScrollRef = useRef<HTMLDivElement | null>(null);
  /** 执行流是否自动跟随最新事件滚动到底部（用户上翻查看历史时自动暂停） */
  const autoFollowRef = useRef(true);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2800);
  };

  /** v1.3.0：打开只读长文本弹窗阅读器（输入指令 / 输出结论 / 门禁输出 / 调度指令） */
  const openTextViewer = (
    title: string,
    text: string,
    opts: { markdown?: boolean; mono?: boolean } = {},
  ) => {
    setTextViewer({ title, text, ...opts });
  };

  /** v1.6.1：一键复制文本（统一走 copyTextToClipboard：先同步 execCommand 兜底再 Clipboard API） */
  const copyText = (text: string, successMessage = '已复制到剪贴板') => {
    if (!text) {
      notify('没有可复制的内容');
      return;
    }
    void copyTextToClipboard(text)
      .then((ok) => notify(ok ? successMessage : '复制失败，请手动选择文本复制'))
      .catch(() => notify('复制失败，请手动选择文本复制'));
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 960px)');
    const sync = () => {
      setIsWide(window.innerWidth >= 960);
    };
    sync();
    mq.addEventListener('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mq.removeEventListener('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  useEffect(() => {
    capsRef.current = caps;
  }, [caps]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    // 全屏详情态只是临时展开：不把临时显隐覆盖到用户持久化的三栏组合
    if (detailExpanded) return;
    try {
      window.localStorage.setItem(
        PANEL_VISIBILITY_STORAGE_KEY,
        JSON.stringify(panelVisibility),
      );
    } catch {
      // 忽略禁用存储环境
    }
  }, [panelVisibility, detailExpanded]);

  useEffect(() => {
    // 拖拽过程中不频繁写 localStorage，松手后再持久化最终尺寸
    if (resizingPanel) return;
    try {
      window.localStorage.setItem(
        PANEL_SIZES_STORAGE_KEY,
        JSON.stringify(panelSizes),
      );
    } catch {
      // 忽略禁用存储环境
    }
  }, [panelSizes, resizingPanel]);

  // v1.3.0：持久化画布密度与详情停靠方向
  useEffect(() => {
    try {
      window.localStorage.setItem(DAG_DENSITY_STORAGE_KEY, dagDensity);
    } catch {
      // 忽略禁用存储环境
    }
  }, [dagDensity]);

  useEffect(() => {
    try {
      window.localStorage.setItem(DETAIL_DOCK_STORAGE_KEY, detailDock);
    } catch {
      // 忽略禁用存储环境
    }
  }, [detailDock]);

  useEffect(
    () => () => {
      separatorDragCleanupRef.current?.();
      if (typeof document !== 'undefined') {
        document.body.classList.remove('is-resizing');
      }
    },
    [],
  );

  useEffect(() => {
    replayRef.current = replay;
  }, [replay]);

  /** v2.0.0：同步右侧同屏跟随运行时状态（供 transport SSE 回调读取） */
  useEffect(() => {
    followHostRef.current = followHost;
    followActiveRef.current = followActive;
    followPausedRef.current = followPaused;
    setFollowRuntimeState(followHost, followActive);
  }, [followHost, followActive, followPaused]);

  /** v2.0.0：进入跟随模式时清除单会话绑定，保证跨会话跟随该宿主最新活跃流水线 */
  useEffect(() => {
    if (!followRequested) return;
    scopedConvIdRef.current = undefined;
    setScopedConvId(undefined);
    clearPersistedScopedConvId();
    userPinnedPipelineRef.current = false;
  }, [followRequested]);

  useEffect(() => {
    selectedPipelineIdRef.current = selectedPipelineId;
  }, [selectedPipelineId]);

  /**
   * 统一快照应用入口：宿主推送 / 定时轮询 / 手动刷新都走这里，
   * 保证 scopedConvId、selectedPipelineId、selectedAgentId 与 lastRefreshedAt 实时同步。
   */
  const applySnap = useCallback((incoming: WorkbenchSnapshot, fromHostPush = false) => {
    if (!mountedRef.current) return;
    if (fromHostPush) hasHostPushRef.current = true;
    /** v2.0.0：跟随模式跨会话全量跟随；暂停跟随时固定当前流水线，不让宿主推送覆盖 */
    const followActiveNow =
      followActiveRef.current && Boolean(followHostRef.current);
    const followPinnedNow =
      Boolean(followHostRef.current) && followPausedRef.current;
    // v1.5.0 AI 自动绑定：宿主对话里的 AI 调用 workbench_open(conversationId) /
    // pipeline_create(conversationId) 推送快照时，自动锁定当前主会话并聚焦对应流水线，
    // 不再需要用户手动点「绑定 / 认领当前会话」。
    if (fromHostPush && incoming.scopedConversationId && !followActiveNow) {
      // v1.5.1（P2-2）：收紧自动切回工作台逻辑——仅当用户当前不在总控且不在回放，
      // 或推送带来全新的 activePipelineId（与当前选中不同）时才切回工作台并清 replay；
      // 避免用户主动在总控浏览时被后台 agent_spawn / pipeline_wait 推送强行踢回工作台。
      const hasFreshActivePipeline = Boolean(
        incoming.activePipelineId &&
          incoming.activePipelineId !== selectedPipelineIdRef.current,
      );
      const shouldAutoEnterWorkbench =
        hasFreshActivePipeline ||
        (viewModeRef.current !== 'global' && !replayRef.current);
      if (shouldAutoEnterWorkbench) {
        if (replayRef.current) {
          replayRef.current = null;
          replayOriginRef.current = 'session';
          setReplay(null);
          setReplaySnap(null);
          setReplayLoading(false);
        }
        if (viewModeRef.current === 'global' && incoming.viewMode !== 'global') {
          viewModeRef.current = 'session';
          setViewMode('session');
        }
      }
    }
    let next = incoming;
    if (followActiveNow) {
      // v2.0.0：跟随模式跨会话，不绑定单一主会话、不跳总控
      next = {
        ...next,
        scopedConversationId: undefined,
        strictSessionScope: false,
        viewMode: 'session',
      };
    }
    // 未主动绑定会话时：忽略后端因 pipelineId 自动推导出的 scopedConversationId，
    // 避免查看别人的单条流水线或候选会话时把整个面板意外锁死到别人的宿主会话。
    if (
      !fromHostPush &&
      !scopedConvIdRef.current &&
      next.scopedConversationId &&
      !next.strictSessionScope
    ) {
      next = { ...next, scopedConversationId: undefined };
    }
    rawSnapRef.current = next;
    setRawSnap(next);
    setLastRefreshedAt(formatClockTime(new Date()));

    if (next.scopedConversationId) {
      // v1.5.0：AI 自动绑定——宿主推送带入的 scopedConversationId 直接就是当前主会话，并持久化到 sessionStorage
      scopedConvIdRef.current = next.scopedConversationId;
      setScopedConvId(next.scopedConversationId);
      persistScopedConvId(next.scopedConversationId);
    } else if (next.strictSessionScope === true && !replayRef.current) {
      // 修复 P1-2：严格会话作用域下未解析出会话绑定，立即清空 sessionStorage 残留，避免串台
      scopedConvIdRef.current = undefined;
      setScopedConvId(undefined);
      clearPersistedScopedConvId();
    }

    // 同步全局运行时配置中的「超标自动提醒」开关
    const remoteAutoRemind = readAutoRemindFlag(next.runtime);
    if (typeof remoteAutoRemind === 'boolean') {
      setAutoRemindSupervisor(remoteAutoRemind);
    }

    // 宿主推送左侧边栏「AgentSidecar 总控」快照（viewMode=global）：自动进入全屏总控与设置中心
    if (fromHostPush && next.viewMode === 'global' && !followActiveNow && !followPinnedNow) {
      viewModeRef.current = 'global';
      setViewMode('global');
      return;
    }

    const newestId = next.pipelines[0]?.id;
    const isBrandNewPipeline =
      Boolean(newestId) &&
      latestKnownPipelineIdRef.current !== undefined &&
      newestId !== latestKnownPipelineIdRef.current;
    if (newestId) latestKnownPipelineIdRef.current = newestId;

    if (followActiveNow) {
      // v2.0.0：右侧同屏自动跟随最新活跃流水线（左侧切会话/新建流水线时自动切换）
      const followTarget = next.activePipelineId ?? next.pipelines[0]?.id;
      if (followTarget) {
        userPinnedPipelineRef.current = false;
        if (selectedPipelineIdRef.current !== followTarget) {
          selectedPipelineIdRef.current = followTarget;
          setSelectedPipelineId(followTarget);
        }
      }
    } else if (fromHostPush && next.activePipelineId && !followPinnedNow) {
      // v1.5.0：AI 开启 AgentSidecar（workbench_open / pipeline_create）推送的新流水线自动聚焦
      userPinnedPipelineRef.current = false;
      selectedPipelineIdRef.current = next.activePipelineId;
      setSelectedPipelineId(next.activePipelineId);
    } else if (isBrandNewPipeline && newestId && !userPinnedPipelineRef.current) {
      selectedPipelineIdRef.current = newestId;
      setSelectedPipelineId(newestId);
    } else if (!userPinnedPipelineRef.current && next.activePipelineId) {
      // 未手动固定旧流水线时，自动跟随最新流水线
      selectedPipelineIdRef.current = next.activePipelineId;
      setSelectedPipelineId(next.activePipelineId);
    } else if (!selectedPipelineIdRef.current && next.activePipelineId) {
      selectedPipelineIdRef.current = next.activePipelineId;
      setSelectedPipelineId(next.activePipelineId);
    }

    const pidForAgent = next.pipelines.some(
      (p) => p.id === selectedPipelineIdRef.current,
    )
      ? selectedPipelineIdRef.current
      : next.activePipelineId;
    setSelectedAgentId((cur) => {
      if (
        cur &&
        next.agents.some(
          (a) =>
            a.id === cur &&
            (!pidForAgent || a.pipelineId === pidForAgent),
        )
      ) {
        return cur;
      }
      const scoped = pidForAgent
        ? next.agents.filter((a) => a.pipelineId === pidForAgent)
        : next.agents;
      return scoped[scoped.length - 1]?.id;
    });
  }, []);

  /** 未绑定会话时可认领的候选会话列表（自动聚焦目标与直聊默认 cwd 数据源） */
  const availableSessions = rawSnap?.availableSessions ?? [];
  /** v1.6.1：系统范围内是否还有任意一条流水线（rawSnap.pipelines 或严格模式候选会话） */
  const systemHasAnyPipeline = Boolean(
    (rawSnap?.pipelines.length ?? 0) > 0 || availableSessions.length > 0,
  );
  const defaultQuickCwd = availableSessions[0]?.cwd ?? '';

  useEffect(() => {
    if (!quickCwd && defaultQuickCwd) setQuickCwd(defaultQuickCwd);
  }, [quickCwd, defaultQuickCwd]);

  /** v2.0.0：首次空态引导——探测本机是否已有可用外部 CLI（仅真正空态时探测一次） */
  useEffect(() => {
    if (viewMode === 'global' || replay) return;
    if (!rawSnap) return;
    if (systemHasAnyPipeline) return;
    if (onboardingCliProbedRef.current) return;
    const t = transportRef.current ?? transport;
    if (!t) return;
    onboardingCliProbedRef.current = true;
    setOnboardingCliState('checking');
    void t
      .probeAdapters()
      .then((res) => {
        if (!mountedRef.current) return;
        const externalCliIds = new Set([
          'codex',
          'claude',
          'gemini',
          'opencode',
          'pi',
          'dsh',
          'reasonix',
        ]);
        const hasInstalled = (res.adapters ?? []).some(
          (adapter) =>
            adapter.available &&
            (externalCliIds.has(adapter.id) ||
              (adapter.executionMode === 'local' &&
                adapter.id !== 'openai-compat' &&
                adapter.id !== 'host-delegated')),
        );
        setOnboardingCliState(hasInstalled ? 'available' : 'missing');
      })
      .catch(() => {
        if (mountedRef.current) setOnboardingCliState('unknown');
      });
  }, [viewMode, replay, rawSnap, systemHasAnyPipeline, transport]);

  /** 严格本会话视图后处理：
   * - 未绑定宿主会话时直接返回空流水线，绝不泄露任何跨会话历史；
   * - 仅保留 hostConversationId === 本会话的流水线及其 agents / events / inbox。
   */
  const sessionSnap = useMemo<WorkbenchSnapshot | null>(() => {
    if (!rawSnap) return null;
    const bound = rawSnap.scopedConversationId ?? scopedConvId;
    if (!bound) {
      // 独立 Web 镜像（HTTP 非严格模式）无会话绑定时直接透传快照，避免首屏空白；
      // Antigravity 侧栏（mcp-app / strictSessionScope）无绑定时严格返回空流水线，绝不串台。
      if (caps.mode === 'http' && !rawSnap.strictSessionScope) {
        return rawSnap;
      }
      return {
        ...rawSnap,
        scopedConversationId: undefined,
        activePipelineId: undefined,
        pipelines: [],
        agents: [],
        events: [],
        latestSeq: 0,
        inbox: [],
        ratio: undefined,
        gitChanges: [],
        supervisorAlerts: [],
        boss: undefined,
      };
    }
    const pipelines = rawSnap.pipelines.filter(
      (p) => p.hostConversationId === bound,
    );
    const ids = new Set(pipelines.map((p) => p.id));
    const activeOk = Boolean(
      rawSnap.activePipelineId && ids.has(rawSnap.activePipelineId),
    );
    return {
      ...rawSnap,
      scopedConversationId: bound,
      activePipelineId: activeOk ? rawSnap.activePipelineId : pipelines[0]?.id,
      pipelines,
      agents: rawSnap.agents.filter((a) => ids.has(a.pipelineId)),
      events: rawSnap.events.filter((e) => ids.has(e.pipelineId)),
      inbox: rawSnap.inbox.filter((m) => ids.has(m.pipelineId)),
      ratio: activeOk ? rawSnap.ratio : undefined,
      gitChanges: activeOk ? rawSnap.gitChanges : [],
      supervisorAlerts: activeOk ? rawSnap.supervisorAlerts ?? [] : [],
    };
  }, [rawSnap, scopedConvId, caps.mode]);

  /** 当前视图快照：只读/交互聚焦模式下展示 replaySnap，否则展示严格本会话快照 */
  const snap = useMemo<WorkbenchSnapshot | null>(() => {
    if (replay) return replaySnap;
    return sessionSnap;
  }, [replay, replaySnap, sessionSnap]);

  /**
   * v1.6.1：废除中间「主会话与流水线总览」列表页后的自动聚焦兜底。
   * 解析目标：优先当前上下文/已绑定主会话的最新流水线，其次后端候选会话（已按活跃度排序），
   * 再次同 Harness 排序第一条主会话的最新流水线；整个系统没有任何流水线时返回 undefined。
   */
  const resolveAutoFocusTarget = useCallback(():
    | {
        pipelineId: string;
        title: string;
        hostConversationId?: string;
        hostConversationTitle?: string;
      }
    | undefined => {
    const data = rawSnapRef.current;
    if (!data) return undefined;
    const bound = (
      scopedConvIdRef.current ??
      data.scopedConversationId ??
      ''
    ).trim();
    const pipelines = data.pipelines ?? [];
    const groups = groupPipelinesBySession(pipelines, {
      currentConversationId: bound || undefined,
    });
    // 1) 当前上下文/已绑定主会话：优先其最新流水线
    if (bound) {
      const boundGroup = groups.find(
        (g) => g.sessionKey === bound || g.conversationId === bound,
      );
      const summary = boundGroup?.pipelines[0];
      if (summary) {
        const record = pipelines.find((p) => p.id === summary.id);
        return {
          pipelineId: summary.id,
          title: record?.title ?? summary.title,
          hostConversationId: bound,
          ...(record?.hostConversationTitle
            ? { hostConversationTitle: record.hostConversationTitle }
            : {}),
        };
      }
    }
    // 2) 后端严格模式候选会话（已按活跃度排序，第一条即当前上下文/最新主会话）
    const candidate = data.availableSessions?.[0];
    if (candidate) {
      return {
        pipelineId: candidate.latestPipelineId,
        title: candidate.latestTitle,
        hostConversationId: candidate.conversationId,
        ...(candidate.conversationTitle
          ? { hostConversationTitle: candidate.conversationTitle }
          : {}),
      };
    }
    // 3) 同 Harness 排序第一条主会话的最新流水线
    const firstGroup = groups[0];
    const firstSummary = firstGroup?.pipelines[0];
    if (firstSummary) {
      const record = pipelines.find((p) => p.id === firstSummary.id);
      const convId = record?.hostConversationId ?? firstGroup.conversationId;
      return {
        pipelineId: firstSummary.id,
        title: record?.title ?? firstSummary.title,
        ...(convId ? { hostConversationId: convId } : {}),
        ...(record?.hostConversationTitle
          ? { hostConversationTitle: record.hostConversationTitle }
          : {}),
      };
    }
    return undefined;
  }, []);

  /** 自动聚焦请求防重入标记（同一时刻只发一个自动聚焦请求） */
  const autoFocusBusyRef = useRef(false);
  /** 自动聚焦目标短时去重守卫：避免响应未带来可展示流水线时反复请求形成循环 */
  const autoFocusGuardRef = useRef<{ key: string; at: number }>({
    key: '',
    at: 0,
  });

  /**
   * v1.6.1：工作台当前没有可展示流水线、但系统仍有任意一条流水线时，自动选中
   * 当前上下文/同 Harness 排序第一条主会话的最新流水线并直达工作台主画面；
   * 仅当整个系统确实没有任何流水线时才保留极简首次空态引导。
   */
  useEffect(() => {
    if (viewMode === 'global') return;
    if (replay) return;
    if (followHostRef.current) return;
    if (!rawSnap) return;
    if (snap && snap.pipelines.length > 0) return;
    if (autoFocusBusyRef.current) return;
    const target = resolveAutoFocusTarget();
    if (!target) return;
    const t = transportRef.current;
    if (!t) return;
    const attemptKey = `${target.hostConversationId ?? ''}:${target.pipelineId}`;
    const now = Date.now();
    if (
      autoFocusGuardRef.current.key === attemptKey &&
      now - autoFocusGuardRef.current.at < 3000
    ) {
      return;
    }
    autoFocusGuardRef.current = { key: attemptKey, at: now };
    autoFocusBusyRef.current = true;
    const bound = (
      scopedConvIdRef.current ??
      rawSnapRef.current?.scopedConversationId ??
      ''
    ).trim();
    const nextBound = (target.hostConversationId ?? bound).trim();
    if (nextBound && nextBound !== bound) {
      // 自动选中第一条主会话作为当前上下文，保证顶栏会话胶囊与本会话 1:N 切换可用
      scopedConvIdRef.current = nextBound;
      setScopedConvId(nextBound);
      persistScopedConvId(nextBound);
    }
    userPinnedPipelineRef.current = true;
    selectedPipelineIdRef.current = target.pipelineId;
    setSelectedPipelineId(target.pipelineId);
    const strict = shouldStrictSessionScope(
      capsRef.current.mode,
      nextBound || undefined,
    );
    void t
      .fetchSnapshot(target.pipelineId, 0, nextBound || undefined, strict)
      .then((next) => {
        if (!mountedRef.current) return;
        // 后端严格会话作用域若未回显会话 ID，补回刚自动选中的上下文，避免 applySnap 清空绑定
        const normalized =
          nextBound && !next.scopedConversationId
            ? { ...next, scopedConversationId: nextBound }
            : next;
        applySnap(normalized, false);
        // applySnap 默认会跟随 activePipelineId；这里保持自动聚焦的目标流水线
        userPinnedPipelineRef.current = true;
        selectedPipelineIdRef.current = target.pipelineId;
        setSelectedPipelineId(target.pipelineId);
      })
      .catch(() => {
        // 忽略单次自动聚焦失败，后续轮询会重试
      })
      .finally(() => {
        autoFocusBusyRef.current = false;
      });
  }, [viewMode, replay, snap, rawSnap, resolveAutoFocusTarget, applySnap]);

  const handleReplayPipeline = useCallback(
    async (
      target: {
        pipelineId: string;
        title: string;
        hostConversationTitle?: string;
      },
      origin: 'global' | 'session' = 'session',
      mode: 'readonly' | 'interactive' = 'readonly',
    ) => {
      const t = transportRef.current;
      if (!t) {
        notify(mode === 'interactive' ? '尚未连接宿主，无法进入工作台' : '尚未连接宿主，无法打开详情');
        return;
      }
      replayOriginRef.current = origin;
      const nextReplay: ReplayState = {
        pipelineId: target.pipelineId,
        title: target.title,
        origin,
        mode,
        ...(target.hostConversationTitle
          ? { hostConversationTitle: target.hostConversationTitle }
          : {}),
      };
      replayRef.current = nextReplay;
      setReplay(nextReplay);
      setReplaySnap(null);
      setReplayLoading(true);
      viewModeRef.current = 'session';
      setViewMode('session');
      userPinnedPipelineRef.current = false;
      exitDetailExpanded();
      try {
        const next = await t.fetchSnapshot(
          target.pipelineId,
          0,
          undefined,
          false,
        );
        if (!mountedRef.current) return;
        const built = buildReplaySnapshot(next, target.pipelineId);
        if (!built) {
          replayRef.current = null;
          setReplay(null);
          setReplaySnap(null);
          setReplayLoading(false);
          notify(`未找到流水线 ${target.title}，可能已被清理`);
          return;
        }
        setReplaySnap(built);
        const matched = next.pipelines.find((p) => p.id === target.pipelineId);
        setReplay((cur) => {
          if (!cur) return cur;
          return matched ? { ...cur, title: matched.title } : cur;
        });
        notify(
          mode === 'interactive'
            ? `已进入工作台：${target.title}`
            : `已打开详情：${target.title}`,
        );
      } catch (err) {
        if (!mountedRef.current) return;
        replayRef.current = null;
        setReplay(null);
        setReplaySnap(null);
        notify(`加载流水线失败: ${String(err)}`);
      } finally {
        if (mountedRef.current) setReplayLoading(false);
      }
    },
    [],
  );

  /** 在本会话工作台聚焦指定流水线（已绑定会话时使用，可交互） */
  const openWorkspaceInSession = useCallback(
    async (target: {
      pipelineId: string;
      title: string;
      hostConversationTitle?: string;
    }) => {
      const t = transportRef.current;
      if (!t) {
        notify('尚未连接宿主，无法进入工作台');
        return;
      }
      replayRef.current = null;
      replayOriginRef.current = 'session';
      setReplay(null);
      setReplaySnap(null);
      setReplayLoading(false);
      viewModeRef.current = 'session';
      setViewMode('session');
      userPinnedPipelineRef.current = true;
      selectedPipelineIdRef.current = target.pipelineId;
      setSelectedPipelineId(target.pipelineId);
      setMidView('swarm');
      setDetailTab('stream');
      exitDetailExpanded();
      const bound = scopedConvIdRef.current;
      try {
        const next = await t.fetchSnapshot(
          target.pipelineId,
          0,
          bound,
          shouldStrictSessionScope(capsRef.current.mode, bound),
        );
        if (!mountedRef.current) return;
        applySnap(next, false);
        selectedPipelineIdRef.current = target.pipelineId;
        setSelectedPipelineId(target.pipelineId);
        if (next.pipelines.some((p) => p.id === target.pipelineId)) {
          notify(`已进入工作台：${target.title}`);
        } else {
          notify(`未找到流水线 ${target.title}，可能已被清理`);
        }
      } catch (err) {
        notify(`进入工作台失败: ${String(err)}`);
      }
    },
    [applySnap],
  );

  /** 总控点开活跃流水线：独立 Web 未绑定 → 可交互工作台；已绑定且属于本会话 → 本会话聚焦；别人的会话一律跨会话只读查看（绝不误绑定） */
  const handleOpenWorkspaceFromConsole = useCallback(
    (target: {
      pipelineId: string;
      title: string;
      hostConversationId?: string;
      hostConversationTitle?: string;
    }) => {
      const bound = scopedConvIdRef.current;
      setMidView('swarm');
      setDetailTab('stream');
      if (capsRef.current.mode === 'http' && !bound) {
        void handleReplayPipeline(target, 'global', 'interactive');
        return;
      }
      if (!bound) {
        void handleReplayPipeline(target, 'global', 'readonly');
        return;
      }
      if (target.hostConversationId && target.hostConversationId !== bound) {
        void handleReplayPipeline(target, 'global', 'readonly');
        return;
      }
      void openWorkspaceInSession(target);
    },
    [handleReplayPipeline, openWorkspaceInSession],
  );

  const exitReplay = () => {
    replayRef.current = null;
    replayOriginRef.current = 'session';
    setReplay(null);
    setReplaySnap(null);
    setReplayLoading(false);
    userPinnedPipelineRef.current = false;
    const nextActive = sessionSnap?.activePipelineId;
    selectedPipelineIdRef.current = nextActive;
    setSelectedPipelineId(nextActive);
    // v1.6.1：当前会话没有可展示流水线时，交给自动聚焦 effect 直接进入第一条主会话最新流水线工作台，
    // 不再发出不带绑定的空快照请求，避免把自动聚焦结果覆盖回中间列表/空态。
    if ((sessionSnap?.pipelines.length ?? 0) === 0 && resolveAutoFocusTarget()) {
      return;
    }
    const t = transportRef.current;
    if (t) {
      const followOpts: SnapshotFetchOptions | undefined =
        followActiveRef.current && followHost ? { followHost } : undefined;
      void t
        .fetchSnapshot(
          undefined,
          0,
          followOpts ? undefined : scopedConvIdRef.current,
          followOpts
            ? false
            : shouldStrictSessionScope(caps.mode, scopedConvIdRef.current),
          followOpts,
        )
        .then((next) => {
          if (mountedRef.current) applySnap(next, false);
        })
        .catch(() => undefined);
    }
  };

  /** 从详情/工作台横幅返回：总控进入的回总控，已绑定会话进入的返回本会话 */
  const handleReturnFromReplay = () => {
    if (replayOriginRef.current === 'global' || replay?.origin === 'global') {
      replayRef.current = null;
      replayOriginRef.current = 'session';
      setReplay(null);
      setReplaySnap(null);
      setReplayLoading(false);
      viewModeRef.current = 'global';
      setViewMode('global');
      return;
    }
    exitReplay();
  };

  const handleExitGlobal = () => {
    viewModeRef.current = 'session';
    setViewMode('session');
    const curReplay = replayRef.current;
    if (curReplay) {
      // 独立 Web 可交互工作台：返回总控前的聚焦工作台，继续保留交互上下文
      if (curReplay.mode === 'interactive') return;
      // 历史详情 / 跨会话只读：返回总控前的会话工作台或本会话
      exitReplay();
      return;
    }
    // v1.6.1：当前会话没有可展示流水线时，交给自动聚焦 effect 直接进入第一条主会话最新流水线工作台
    if ((sessionSnap?.pipelines.length ?? 0) === 0 && resolveAutoFocusTarget()) {
      return;
    }
    const t = transportRef.current;
    if (t) {
      const followOpts: SnapshotFetchOptions | undefined =
        followActiveRef.current && followHost ? { followHost } : undefined;
      void t
        .fetchSnapshot(
          followOpts
            ? undefined
            : userPinnedPipelineRef.current
              ? selectedPipelineIdRef.current
              : undefined,
          0,
          followOpts ? undefined : scopedConvIdRef.current,
          followOpts
            ? false
            : shouldStrictSessionScope(caps.mode, scopedConvIdRef.current),
          followOpts,
        )
        .then((next) => {
          if (mountedRef.current) applySnap(next, false);
        })
        .catch(() => undefined);
    }
  };

  useEffect(() => {
    setFollowRuntimeState(followHost, followActiveRef.current);
    const t = createTransport();
    transportRef.current = t;
    setTransport(t);
    let alive = true;

    const resolveUrlPipelineFocus = async (hostCaps: UiHostCapabilities) => {
      const urlPid = urlFocusPendingRef.current;
      if (!urlPid) return;
      try {
        let matched = rawSnapRef.current?.pipelines.find(
          (p) => p.id === urlPid,
        );
        if (!matched) {
          const fetched = await t.fetchSnapshot(urlPid, 0, undefined, false);
          if (!alive || !mountedRef.current) return;
          matched = fetched.pipelines.find((p) => p.id === urlPid);
        }
        if (!matched) {
          urlFocusPendingRef.current = undefined;
          notify(`未找到直达流水线 ${urlPid}，可能已被清理`);
          return;
        }
        const target = {
          pipelineId: matched.id,
          title: matched.title,
          ...(matched.hostConversationTitle
            ? { hostConversationTitle: matched.hostConversationTitle }
            : {}),
        };
        const bound = scopedConvIdRef.current;
        const webUnbound = hostCaps.mode === 'http' && !bound;
        const ownActive =
          matched.status === 'active' &&
          Boolean(bound) &&
          matched.hostConversationId === bound;
        const ownHistory =
          Boolean(bound) && matched.hostConversationId === bound;
        if (matched.status === 'active' && webUnbound) {
          setMidView('swarm');
          setDetailTab('stream');
          await handleReplayPipeline(target, 'global', 'interactive');
        } else if (ownActive) {
          await openWorkspaceInSession(target);
        } else {
          await handleReplayPipeline(
            target,
            ownHistory ? 'session' : 'global',
            'readonly',
          );
        }
      } catch {
        // 忽略 URL 直达解析失败，不阻断正常工作台
      } finally {
        urlFocusPendingRef.current = undefined;
      }
    };

    t.connect((pushed) => {
      if (!alive) return;
      applySnap(pushed, true);
    })
      .then(async (hostCaps) => {
        if (!alive) return;
        capsRef.current = hostCaps;
        setCaps(hostCaps);
        // 宿主已经主动推送过本会话快照：不再无条件拉取默认快照覆写本会话绑定
        if (!hasHostPushRef.current) {
          const followOpts: SnapshotFetchOptions | undefined =
            followActiveRef.current && followHost
              ? { followHost }
              : undefined;
          const initial = await t.fetchSnapshot(
            undefined,
            0,
            followOpts ? undefined : scopedConvIdRef.current,
            followOpts
              ? false
              : shouldStrictSessionScope(
                  hostCaps.mode,
                  scopedConvIdRef.current,
                ),
            followOpts,
          );
          if (!alive) return;
          applySnap(initial, false);
        }
        await resolveUrlPipelineFocus(hostCaps);
      })
      .catch((err) => {
        if (alive) notify(`连接失败: ${String(err)}`);
      });

    return () => {
      alive = false;
      transportRef.current = null;
    };
  }, [
    applySnap,
    handleReplayPipeline,
    openWorkspaceInSession,
  ]);

  const hasRunning = Boolean(
    snap?.agents.some(
      (a) => a.status === 'running' || a.status === 'waiting_host',
    ),
  );

  useEffect(() => {
    const intervalMs = hasRunning ? 1500 : 4000;
    const timer = setInterval(async () => {
      if (pollInFlightRef.current) return;
      const t = transportRef.current;
      if (!t) return;
      pollInFlightRef.current = true;
      try {
        const activeReplay = replayRef.current;
        if (activeReplay) {
          // 回放 / 外部主 Agent 观战：仅刷新目标流水线快照，绝不触碰本会话绑定
          const next = await t.fetchSnapshot(
            activeReplay.pipelineId,
            0,
            undefined,
            false,
          );
          if (!mountedRef.current) return;
          const built = buildReplaySnapshot(next, activeReplay.pipelineId);
          if (built) {
            setReplaySnap(built);
            const matched = next.pipelines.find(
              (p) => p.id === activeReplay.pipelineId,
            );
            if (matched) {
              setReplay((cur) =>
                cur && cur.title !== matched.title
                  ? { ...cur, title: matched.title }
                  : cur,
              );
            }
          }
        } else {
          const followOpts: SnapshotFetchOptions | undefined =
            followActiveRef.current && followHost
              ? { followHost }
              : undefined;
          const requestConvId = followOpts ? undefined : scopedConvIdRef.current;
          const next = await t.fetchSnapshot(
            followOpts
              ? undefined
              : userPinnedPipelineRef.current
                ? selectedPipelineIdRef.current
                : undefined,
            0,
            requestConvId,
            followOpts
              ? false
              : shouldStrictSessionScope(caps.mode, requestConvId),
            followOpts,
          );
          // 请求期间若已认领 / 切换会话，丢弃过时响应，避免旧空快照清掉刚绑定的会话
          if (!followOpts && scopedConvIdRef.current !== requestConvId) return;
          applySnap(next, false);
        }
      } catch {
        // 忽略单次轮询失败
      } finally {
        pollInFlightRef.current = false;
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [hasRunning, applySnap, caps.mode]);

  const activePipeline = useMemo(() => {
    if (!snap) return undefined;
    const wanted = replay
      ? replay.pipelineId
      : selectedPipelineId ?? snap.activePipelineId;
    return (
      snap.pipelines.find((p) => p.id === wanted) ??
      snap.pipelines.find((p) => p.id === snap.activePipelineId) ??
      snap.pipelines[0]
    );
  }, [snap, selectedPipelineId, replay]);

  const activeProfile = useMemo(
    () => snap?.profiles.find((pf) => pf.id === activePipeline?.profileId),
    [snap, activePipeline],
  );

  /** 归属当前活跃流水线的内部主 Agent 会话（跨流水线不串台） */
  const activeBoss = useMemo(
    () =>
      snap?.boss && (!activePipeline || snap.boss.pipelineId === activePipeline.id)
        ? snap.boss
        : undefined,
    [snap?.boss, activePipeline],
  );

  /** v1.4.0：正常模式（非全屏图谱）单击 DAG 节点 / 左侧列表节点时，若详情栏被隐藏则自动展开 showDetail */
  const ensureDetailVisible = () => {
    if (flowExpanded) return;
    setPanelVisibility((prev) =>
      prev.showDetail ? prev : { ...prev, showDetail: true },
    );
  };

  /** 一键进入内部主 Agent（项目经理-Max）完整对话：详情常驻同页，绝不让列表与流程图整页消失 */
  const openBossView = () => {
    ensureDetailVisible();
    setMidView('boss');
    setDetailTab('stream');
    exitDetailExpanded();
  };

  /** 当前活跃流水线中处于 paused 的本地子 Agent（多为服务重启后自动回收，可一键无损续跑） */
  const pausedLocalAgents = useMemo(() => {
    if (!activePipeline) return [];
    return (snap?.agents ?? []).filter(
      (a) =>
        a.pipelineId === activePipeline.id &&
        a.status === 'paused' &&
        a.executionMode === 'local',
    );
  }, [snap?.agents, activePipeline]);

  /**
   * 当前选中子 Agent（严格限定在当前活跃流水线内）：
   * 防止切换流水线 / 进出详情页时右侧详情短暂停留在旧流水线节点，与左侧流程图高亮错位。
   */
  const activeAgent = useMemo(() => {
    if (!snap) return undefined;
    const pool = activePipeline
      ? snap.agents.filter((a) => a.pipelineId === activePipeline.id)
      : snap.agents;
    return pool.find((a) => a.id === selectedAgentId) ?? pool[0];
  }, [snap, selectedAgentId, activePipeline]);

  /** 当前活跃流水线的动态 DAG（严格校验与当前流水线一致，防止跨流水线错显） */
  const activeDag = useMemo<PipelineGraph | undefined>(() => {
    const dag = snap?.dag;
    if (!dag) return undefined;
    if (activePipeline && dag.pipelineId && dag.pipelineId !== activePipeline.id) {
      return undefined;
    }
    return dag;
  }, [snap?.dag, activePipeline]);

  /** 当前选中的 DAG 节点：显式选中优先，否则自动落到 activeAgent 对应节点 */
  const selectedDagNode = useMemo<DagNode | undefined>(() => {
    const nodes = activeDag?.nodes ?? [];
    if (selectedNodeId) {
      const hit = nodes.find((n) => n.id === selectedNodeId);
      if (hit) return hit;
    }
    if (nodes.length === 0) return undefined;
    if (activeAgent) {
      const byAgent = nodes.find(
        (n) => n.id === activeAgent.id || n.agentId === activeAgent.id,
      );
      if (byAgent) return byAgent;
    }
    return nodes.find((n) => n.kind === 'agent') ?? nodes[0];
  }, [activeDag, selectedNodeId, activeAgent]);

  /** v1.1.0：当前流水线内的内部主 Agent（项目经理-Max）AgentRunRecord（若后端已创建记录） */
  const internalBossAgent = useMemo<AgentRunRecord | undefined>(() => {
    const pool = activePipeline
      ? (snap?.agents ?? []).filter((a) => a.pipelineId === activePipeline.id)
      : snap?.agents ?? [];
    const flagged = pool.find(
      (a) => (a as AgentRunWithV110).isInternalBoss === true,
    );
    if (flagged) return flagged;
    if (selectedDagNode?.kind === 'internal_boss') {
      if (selectedDagNode.agentId) {
        const byAgentId = pool.find((a) => a.id === selectedDagNode.agentId);
        if (byAgentId) return byAgentId;
      }
      const byNodeId = pool.find((a) => a.id === selectedDagNode.id);
      if (byNodeId) return byNodeId;
    }
    return pool.find(
      (a) =>
        a.id === 'boss:internal' ||
        a.id.startsWith('boss:') ||
        a.roleId === 'boss',
    );
  }, [snap?.agents, activePipeline, selectedDagNode]);

  /** 选中 DAG 节点对应的子 Agent 记录（用于诊断卡/重试按钮；内部主 Agent 节点对应其自身记录） */
  const selectedNodeAgent = useMemo<AgentRunRecord | undefined>(() => {
    if (!selectedDagNode) return activeAgent;
    if (selectedDagNode.kind === 'internal_boss') return internalBossAgent;
    if (selectedDagNode.kind === 'agent' || selectedDagNode.agentId) {
      const id = selectedDagNode.agentId ?? selectedDagNode.id;
      const pool = activePipeline
        ? (snap?.agents ?? []).filter((a) => a.pipelineId === activePipeline.id)
        : snap?.agents ?? [];
      return pool.find((a) => a.id === id) ?? activeAgent;
    }
    return undefined;
  }, [selectedDagNode, activePipeline, snap?.agents, activeAgent, internalBossAgent]);

  /**
   * v1.1.0 当前详情区专属 Agent：
   * - 外部主会话 / 门禁 / 汇报 / 收口节点：绝不回退到任何子 Agent（防止图 1 错贴工具日志流与输入框）；
   * - 内部主 Agent：仅用其自身运行记录；
   * - 普通子 Agent：用该节点自己的 Agent 记录。
   */
  const detailAgent = useMemo<AgentRunRecord | undefined>(() => {
    if (!selectedDagNode) return activeAgent;
    if (selectedDagNode.kind === 'external_host') return undefined;
    if (selectedDagNode.kind === 'internal_boss') return internalBossAgent;
    if (selectedDagNode.kind === 'agent' || selectedDagNode.agentId) {
      return selectedNodeAgent;
    }
    return undefined;
  }, [selectedDagNode, activeAgent, internalBossAgent, selectedNodeAgent]);

  /** 根据 DAG 节点反查可操作的子 Agent（固定 4 类节点：agent 节点直接映射其自身运行记录） */
  const resolveAgentForDagNode = useCallback(
    (node: DagNode): AgentRunRecord | undefined => {
      const pool = activePipeline
        ? (snap?.agents ?? []).filter((a) => a.pipelineId === activePipeline.id)
        : snap?.agents ?? [];
      if (node.kind === 'agent' || node.agentId) {
        return pool.find((a) => a.id === (node.agentId ?? node.id));
      }
      return undefined;
    },
    [activePipeline, snap?.agents],
  );

  const agentEvents = useMemo<AgentEvent[]>(() => {
    if (!snap || !detailAgent) return [];
    return snap.events.filter((e) => e.agentId === detailAgent.id);
  }, [snap, detailAgent]);

  const filteredEvents = useMemo(
    () => agentEvents.filter((ev) => matchesEventFilter(ev, eventFilter)),
    [agentEvents, eventFilter],
  );

  /** 强制恢复自动跟随并把执行流滚动容器立刻定位到最底部（下一帧再修正一次） */
  const pinStreamToBottom = useCallback(() => {
    autoFollowRef.current = true;
    setShowJumpBottom(false);
    const scrollToEnd = () => {
      const el = streamScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    scrollToEnd();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(scrollToEnd);
    }
  }, []);

  // 切换子 Agent、进入节点详情、切换详情页签 / 视图或切换事件过滤时，强制回到底部
  useEffect(() => {
    pinStreamToBottom();
  }, [
    detailAgent?.id,
    midView,
    eventFilter,
    detailTab,
    panelVisibility.showList,
    panelVisibility.showFlow,
    panelVisibility.showDetail,
    detailExpanded,
    isWide,
    pinStreamToBottom,
  ]);

  // 新事件到达（或末条事件 seq 变化）且处于自动跟随状态时，自动滚动到底部
  const lastEventSeq =
    filteredEvents.length > 0
      ? filteredEvents[filteredEvents.length - 1].seq
      : 0;
  useEffect(() => {
    if (!autoFollowRef.current) return;
    const scrollToEnd = () => {
      const el = streamScrollRef.current;
      if (el && autoFollowRef.current) el.scrollTop = el.scrollHeight;
    };
    scrollToEnd();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(scrollToEnd);
    }
  }, [filteredEvents.length, lastEventSeq]);

  const handleStreamScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (gap <= 80) {
        autoFollowRef.current = true;
        setShowJumpBottom(false);
      } else {
        autoFollowRef.current = false;
        setShowJumpBottom(true);
      }
    },
    [],
  );

  /** 刷新聚焦视图（只读详情 / 独立 Web 可交互工作台）的目标流水线快照，不污染主快照与绑定 */
  const refreshFocusedReplaySnap = async (pipelineId: string) => {
    const t = transportRef.current;
    if (!t) return;
    try {
      const focused = await t.fetchSnapshot(pipelineId, 0, undefined, false);
      if (!mountedRef.current) return;
      const built = buildReplaySnapshot(focused, pipelineId);
      if (built) setReplaySnap(built);
    } catch {
      // 忽略单次刷新失败，轮询会兜底
    }
  };

  const handleSend = async (
    mode: MessageDeliveryMode,
    targetAgent?: AgentRunRecord,
  ) => {
    const target = targetAgent ?? activeAgent;
    if (!target || !messageText.trim() || !transportRef.current) return;
    setBusy(true);
    try {
      const next = await transportRef.current.sendHumanMessage({
        agentId: target.id,
        content: messageText.trim(),
        mode,
        ...(scopedConvIdRef.current
          ? { conversationId: scopedConvIdRef.current }
          : {}),
        strictSessionScope: caps.mode === 'mcp-app',
      });
      const curReplay = replayRef.current;
      if (curReplay) {
        await refreshFocusedReplaySnap(curReplay.pipelineId);
      } else {
        setRawSnap(next);
      }
      setMessageText('');
      notify(
        mode === 'interrupt_and_resume'
          ? '已打断并带新指令续跑'
          : mode === 'followup'
            ? '已加入完成后发送队列（followup）'
            : '已加入异步信箱（steer 实时引导）',
      );
    } catch (err) {
      notify(`发送失败: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleControl = async (action: 'pause' | 'resume') => {
    if (!activeAgent || !transportRef.current) return;
    setBusy(true);
    try {
      const next = await transportRef.current.controlAgent({
        agentId: activeAgent.id,
        action,
        ...(scopedConvIdRef.current
          ? { conversationId: scopedConvIdRef.current }
          : {}),
        strictSessionScope: caps.mode === 'mcp-app',
      });
      const curReplay = replayRef.current;
      if (curReplay) {
        await refreshFocusedReplaySnap(curReplay.pipelineId);
      } else {
        setRawSnap(next);
      }
    } catch (err) {
      notify(`操作失败: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  /** 一键续跑当前活跃流水线内所有已暂停本地子 Agent（0 主 AI Token） */
  const handleResumeAllPaused = async () => {
    const t = transportRef.current;
    if (!t || !activePipeline) return;
    setResumeAllBusy(true);
    try {
      const next = await t.resumePipeline(
        activePipeline.id,
        scopedConvIdRef.current,
        caps.mode === 'mcp-app',
      );
      setRawSnap(next);
      notify('已一键续跑已暂停子 Agent（0 主 AI Token）');
    } catch (err) {
      notify(`一键续跑失败: ${String(err)}`);
    } finally {
      setResumeAllBusy(false);
    }
  };

  const handleSyncDigest = async () => {
    if (!transportRef.current) return;
    const digest = await transportRef.current.getDigest({
      agentId: activeAgent?.id,
      pipelineId: activePipeline?.id,
    });
    if (!digest) return;
    const ok = await transportRef.current.syncDigestToHost(
      activeAgent ? `AgentSidecar 摘要: ${activeAgent.roleLabel}` : 'AgentSidecar 流水线摘要',
      digest,
    );
    notify(
      ok
        ? caps.mode === 'mcp-app'
          ? '已将压缩摘要挂载到主 AI 上下文'
          : '已复制压缩摘要到剪贴板'
        : '当前视图不支持挂载上下文',
    );
  };

  /** 内部主 Agent（BossChatDrawer）状态回写：回放态绝不改写本会话绑定，会话态优先使用后端快照 */
  const handleBossUpdated = (res: {
    pipelineId: string;
    boss: BossSessionState;
    snapshot?: WorkbenchSnapshot;
  }) => {
    // 观战 / 回放视角下仅更新 replaySnap，绝不调用 applySnap 覆盖本面板的 scopedConvId
    if (replayRef.current) {
      if (replayRef.current.pipelineId === res.pipelineId) {
        if (res.snapshot) {
          const merged: WorkbenchSnapshot = res.snapshot.boss
            ? res.snapshot
            : { ...res.snapshot, boss: res.boss };
          setReplaySnap(buildReplaySnapshot(merged, res.pipelineId));
        } else {
          setReplaySnap((cur) => (cur ? { ...cur, boss: res.boss } : cur));
        }
      }
      return;
    }
    if (res.snapshot) {
      const mergedSnapshot: WorkbenchSnapshot = res.snapshot.boss
        ? res.snapshot
        : { ...res.snapshot, boss: res.boss };
      applySnap(mergedSnapshot, false);
      if (res.snapshot.pipelines.some((p) => p.id === res.pipelineId)) {
        userPinnedPipelineRef.current = false;
        selectedPipelineIdRef.current = res.pipelineId;
        setSelectedPipelineId(res.pipelineId);
      }
      return;
    }
    setRawSnap((cur) => (cur ? { ...cur, boss: res.boss } : cur));
    const t = transportRef.current;
    if (!t) return;
    void t
      .fetchSnapshot(
        res.pipelineId,
        0,
        scopedConvIdRef.current,
        shouldStrictSessionScope(caps.mode, scopedConvIdRef.current),
      )
      .then((next) => {
        if (!mountedRef.current) return;
        if (next.pipelines.some((p) => p.id === res.pipelineId)) {
          userPinnedPipelineRef.current = false;
          selectedPipelineIdRef.current = res.pipelineId;
          setSelectedPipelineId(res.pipelineId);
        }
        applySnap(next, false);
      })
      .catch(() => undefined);
  };

  /** 认领态直聊：发第一条消息自动建流水线后，确保立刻进入 boss 视图观战 */
  const handleClaimBossUpdated = (res: {
    pipelineId: string;
    boss: BossSessionState;
    snapshot?: WorkbenchSnapshot;
  }) => {
    handleBossUpdated(res);
    // MCP 严格会话作用域下尚未绑定会话时，刚新建的流水线会被本地过滤掉；
    // 用只读观战视角聚焦这条新流水线，保证立刻进入 boss 视图观战。
    const bound = scopedConvIdRef.current ?? res.snapshot?.scopedConversationId;
    if (caps.mode !== 'mcp-app' || bound) return;
    const firstHumanText =
      (res.boss.messages ?? []).find((m) => m.from === 'human')?.text?.trim() ??
      '';
    const matchedTitle =
      res.snapshot?.pipelines.find((p) => p.id === res.pipelineId)?.title ??
      (firstHumanText
        ? firstHumanText.split(/\r?\n/)[0]?.trim().slice(0, 60)
        : undefined) ??
      '项目经理-Max 对话';
    void handleReplayPipeline(
      {
        pipelineId: res.pipelineId,
        title: matchedTitle || '项目经理-Max 对话',
        hostConversationTitle: '项目经理-Max',
      },
      'session',
    );
  };

  /** 把含 boss-memory.md 的压缩流水线摘要推回主对话，交主 AI 终审（0 宿主 Token） */
  const syncBossReviewToHost = async (pipelineId?: string): Promise<void> => {
    const t = transportRef.current;
    if (!t) {
      notify('尚未连接宿主，无法交主 AI 终审');
      return;
    }
    const bossState = snap?.boss ?? rawSnap?.boss;
    const targetId = pipelineId ?? bossState?.pipelineId ?? activePipeline?.id;
    if (!targetId) {
      notify('暂无可推送的流水线摘要');
      return;
    }
    setBossReviewBusy(true);
    try {
      let digest = '';
      try {
        digest = await t.getDigest({ pipelineId: targetId });
      } catch {
        digest = '';
      }
      if (!digest.trim()) {
        const reason = bossState?.escalateReason?.trim();
        const memory = bossState?.memoryMarkdown?.trim();
        digest = [
          '🧑‍💼 项目经理-Max 请求主 AI 终审',
          reason ? `升级原因：${reason}` : '',
          memory ? `\n## boss-memory.md\n${memory}` : '',
          `流水线：${targetId}`,
        ]
          .filter(Boolean)
          .join('\n');
      }
      const ok = await t.syncDigestToHost(
        '项目经理-Max 终审请求（含 boss-memory.md）',
        digest,
      );
      notify(
        ok
          ? caps.mode === 'mcp-app'
            ? '已将终审摘要（含 boss-memory.md）推回主对话'
            : '已复制终审摘要（含 boss-memory.md）到剪贴板'
          : '当前视图不支持推送主对话',
      );
    } catch (err) {
      notify(`推送终审摘要失败: ${String(err)}`);
    } finally {
      if (mountedRef.current) setBossReviewBusy(false);
    }
  };

  /** 聚焦指定 DAG 节点（用于汇报卡内「定位到失败节点」跳转） */
  const focusDagNode = (node: DagNode) => {
    ensureDetailVisible();
    setSelectedNodeId(node.id);
    if (node.kind === 'agent' || node.agentId) {
      setSelectedAgentId(node.agentId ?? node.id);
    } else if (node.kind === 'internal_boss') {
      const bossAgent = (snap?.agents ?? []).find(
        (a) =>
          (a as AgentRunWithV110).isInternalBoss === true ||
          a.id === node.agentId ||
          a.id === node.id ||
          a.id === 'boss:internal',
      );
      if (bossAgent) setSelectedAgentId(bossAgent.id);
    }
    setDetailTab('stream');
    setMidView((cur) => (cur === 'boss' ? 'swarm' : cur));
    exitDetailExpanded();
  };

  /** 点击 DAG 非子 Agent 节点：记录选中节点（内部主 Agent 节点同样落到统一右侧详情）；v1.4.0 详情隐藏时自动展开 */
  const handleSelectDagNode = (node: DagNode) => {
    ensureDetailVisible();
    setSelectedNodeId(node.id);
    if (node.kind === 'agent' || node.agentId) {
      setSelectedAgentId(node.agentId ?? node.id);
      return;
    }
    if (node.kind === 'internal_boss') {
      const pool = activePipeline
        ? (snap?.agents ?? []).filter((a) => a.pipelineId === activePipeline.id)
        : snap?.agents ?? [];
      const bossAgent = pool.find(
        (a) =>
          (a as AgentRunWithV110).isInternalBoss === true ||
          a.id === 'boss:internal' ||
          a.id.startsWith('boss:') ||
          a.roleId === 'boss',
      );
      if (bossAgent) setSelectedAgentId(bossAgent.id);
    }
  };

  /** 节点级手动续跑 / 重跑 / 汇报主 AI（v1.0.0：MCP ui_retry_agent / HTTP POST /api/agent/retry） */
  const handleRetryDagNode = async (node: DagNode, mode: DAGRetryMode) => {
    const t = transportRef.current;
    const pipelineId = activePipeline?.id ?? activeDag?.pipelineId;
    if (!t || !pipelineId) {
      notify('尚未连接宿主或没有可操作的流水线');
      return;
    }
    const agent = resolveAgentForDagNode(node);
    if (!agent && (mode === 'resume' || mode === 'retry')) {
      notify('该节点没有关联可重试的子 Agent');
      return;
    }
    if (!agent && mode === 'report_host') {
      // 内部主 Agent 待终审等汇报节点：复用内部主 Agent 终审摘要推送
      await syncBossReviewToHost(pipelineId);
      return;
    }
    const busyId = `${node.id}:${mode}`;
    setRetryBusyKey(busyId);
    try {
      const res = await t.retryAgent(
        pipelineId,
        agent!.id,
        mode,
        scopedConvIdRef.current,
        shouldStrictSessionScope(caps.mode, scopedConvIdRef.current),
      );
      const curReplay = replayRef.current;
      if (curReplay) {
        await refreshFocusedReplaySnap(pipelineId);
      } else if (res) {
        setRawSnap(res);
      }
      if (mode === 'report_host') {
        const reportText = res?.retryResult?.reportText ?? '';
        if (reportText) {
          const ok = await t.syncDigestToHost(
            'AgentSidecar 失败诊断（等待主 AI 决策）',
            reportText,
          );
          notify(
            ok
              ? '已生成结构化失败诊断并复制到主 Agent'
              : '已生成结构化失败诊断（当前视图不支持挂载，已尝试复制）',
          );
        } else {
          notify('已标记汇报主 AI 处理');
        }
      } else if (mode === 'resume') {
        notify('已携带外部会话 --resume 新建续跑节点');
      } else {
        notify('已新建重跑节点');
      }
    } catch (err) {
      notify(`操作失败: ${String(err)}`);
    } finally {
      if (mountedRef.current) setRetryBusyKey('');
    }
  };

  /** 把本批子 Agent 的压缩结果发回主对话，唤醒主 AI 汇总（复用 getDigest + syncDigestToHost） */
  const notifyMainConversation = async (pipelineId?: string) => {
    const t = transportRef.current;
    const targetId = pipelineId ?? activePipeline?.id;
    if (!t || !targetId) return;
    setNotifyBusy(true);
    try {
      const digest = await t.getDigest({ pipelineId: targetId });
      if (!digest) {
        notify('暂无可汇总的子 Agent 结果');
        return;
      }
      const ok = await t.syncDigestToHost('本批子 Agent 已全部收尾', digest);
      notify(
        ok
          ? caps.mode === 'mcp-app'
            ? '已唤醒主 AI 并挂载收尾摘要'
            : '已复制收尾摘要到剪贴板'
          : '当前视图不支持唤醒主 AI',
      );
    } catch (err) {
      notify(`通知主 AI 失败: ${String(err)}`);
    } finally {
      setNotifyBusy(false);
    }
  };
  notifyMainConversationRef.current = notifyMainConversation;

  /** 手动立即刷新最新状态（0 主 AI Token），并顺带刷新当前可见的链路测评 Tab */
  const handleManualRefresh = async () => {
    const t = transportRef.current;
    if (!t) {
      notify('尚未连接宿主，无法刷新');
      return;
    }
    if (pollInFlightRef.current) {
      notify('正在刷新中，请稍候');
      return;
    }
    pollInFlightRef.current = true;
    setRefreshing(true);
    try {
      if (replay) {
        const next = await t.fetchSnapshot(
          replay.pipelineId,
          0,
          undefined,
          false,
        );
        const built = buildReplaySnapshot(next, replay.pipelineId);
        if (built) {
          setReplaySnap(built);
          const matched = next.pipelines.find((p) => p.id === replay.pipelineId);
          if (matched) {
            setReplay((cur) => (cur ? { ...cur, title: matched.title } : cur));
          }
        } else {
          replayRef.current = null;
          setReplay(null);
          setReplaySnap(null);
          notify('目标流水线已不存在，已返回工作台');
          return;
        }
      } else {
        const followOpts: SnapshotFetchOptions | undefined =
          followActiveRef.current && followHost ? { followHost } : undefined;
        const requestConvId = followOpts ? undefined : scopedConvIdRef.current;
        const next = await t.fetchSnapshot(
          followOpts
            ? undefined
            : userPinnedPipelineRef.current
              ? selectedPipelineIdRef.current
              : undefined,
          0,
          requestConvId,
          followOpts
            ? false
            : shouldStrictSessionScope(caps.mode, requestConvId),
          followOpts,
        );
        applySnap(next, false);
      }
      const evalOpen = detailTab === 'eval';
      if (evalOpen) setTraceReloadTick((n) => n + 1);
      notify(replay ? '已刷新流水线视图（0 主 AI Token）' : '已刷新最新状态（0 主 AI Token）');
    } catch (err) {
      notify(`刷新失败: ${String(err)}`);
    } finally {
      pollInFlightRef.current = false;
      setRefreshing(false);
    }
  };

  /* ------------------ v2.0.0 右侧同屏自动跟随：刷新与药丸开关 ------------------ */

  /** 立即按跟随模式重拉最新活跃流水线快照（忽略单会话绑定） */
  const fetchFollowSnapshotNow = useCallback(async () => {
    const t = transportRef.current;
    const host = followHostRef.current;
    if (!t || !host) return;
    try {
      const next = await t.fetchSnapshot(undefined, 0, undefined, false, {
        followHost: host,
      });
      if (mountedRef.current) applySnap(next, true);
    } catch {
      // 忽略单次跟随刷新失败，后续 SSE / 轮询会自动重试
    }
  }, [applySnap]);

  /** 顶栏药丸：一键暂停跟随（固定看当前流水线）/ 一键恢复跟随 */
  const handleToggleFollow = () => {
    if (!followHost) return;
    const label = hostKindLabel(followHost);
    if (followPaused) {
      followPausedRef.current = false;
      followActiveRef.current = true;
      setFollowPaused(false);
      setFollowRuntimeState(followHost, true);
      userPinnedPipelineRef.current = false;
      notify(`已恢复跟随 ${label}，自动切到最新活跃流水线`);
      void fetchFollowSnapshotNow();
      return;
    }
    const pinned =
      selectedPipelineIdRef.current ??
      activePipeline?.id ??
      rawSnapRef.current?.activePipelineId ??
      rawSnapRef.current?.pipelines[0]?.id;
    followPausedRef.current = true;
    followActiveRef.current = false;
    setFollowPaused(true);
    setFollowRuntimeState(followHost, false);
    userPinnedPipelineRef.current = true;
    if (pinned) {
      selectedPipelineIdRef.current = pinned;
      setSelectedPipelineId(pinned);
    }
    notify(`已暂停跟随 ${label}，固定查看当前流水线`);
  };

  /** 把主 AI 监督告警直接推回主对话上下文，要求主 AI 改用 agent_spawn 下沉执行 */
  const handleRemindMainAi = async () => {
    const t = transportRef.current;
    const alerts = snap?.supervisorAlerts ?? [];
    if (!t || alerts.length === 0) return;
    setSupervisorReminding(true);
    const reminder = [
      '⚠️ [AgentSidecar 监督提醒]',
      alerts.join('；'),
      '请立即停止主对话重度操作，改用 agent_spawn 把编码/修复/批量检索下沉给子 Agent 执行（0 主 AI Token）。',
    ].join('\n');
    try {
      const ok = await t.syncDigestToHost('主 AI 监督提醒', reminder);
      notify(
        ok
          ? caps.mode === 'mcp-app'
            ? '已将监督提醒推回主对话上下文'
            : '已复制监督提醒到剪贴板'
          : '当前视图不支持推送主对话',
      );
    } catch (err) {
      notify(`推送监督提醒失败: ${String(err)}`);
    } finally {
      setSupervisorReminding(false);
    }
  };

  const runningCount = useMemo(
    () => (snap?.agents ?? []).filter((a) => a.status === 'running').length,
    [snap?.agents],
  );
  const activePipelineId = activePipeline?.id;

  /** 切换流水线或进出详情页时，已选节点不属于新流水线则重置为 undefined（自动落到新流水线默认节点） */
  useEffect(() => {
    if (!selectedAgentId) return;
    const belongs = (snap?.agents ?? []).some(
      (a) =>
        a.id === selectedAgentId &&
        (!activePipelineId || a.pipelineId === activePipelineId),
    );
    if (!belongs) {
      setSelectedAgentId(undefined);
    }
  }, [activePipelineId, snap?.agents, selectedAgentId]);

  /** 切换流水线/刷新后若选中 DAG 节点已不存在，自动回落到当前 activeAgent */
  useEffect(() => {
    if (!selectedNodeId) return;
    const existsInDag = activeDag?.nodes.some((n) => n.id === selectedNodeId);
    const existsInAgents = (snap?.agents ?? []).some(
      (a) =>
        a.id === selectedNodeId &&
        (!activePipelineId || a.pipelineId === activePipelineId),
    );
    if (!existsInDag && !existsInAgents) {
      setSelectedNodeId(undefined);
    }
  }, [activeDag, activePipelineId, snap?.agents, selectedNodeId]);

  /** 超标自动提醒：跟随全局设置初始值，告警集合变化时更新开关 */
  const remoteAutoRemindEnabled = readAutoRemindFlag(snap?.runtime);
  useEffect(() => {
    if (typeof remoteAutoRemindEnabled === 'boolean') {
      setAutoRemindSupervisor(remoteAutoRemindEnabled);
    }
  }, [remoteAutoRemindEnabled]);

  /** 当前活跃流水线的子 Agent 与事件（用于 Swarm 流程图） */
  const pipelineAgents = useMemo(
    () =>
      activePipelineId
        ? (snap?.agents ?? []).filter((a) => a.pipelineId === activePipelineId)
        : [],
    [snap?.agents, activePipelineId],
  );
  const pipelineEvents = useMemo(
    () =>
      activePipelineId
        ? (snap?.events ?? []).filter((e) => e.pipelineId === activePipelineId)
        : [],
    [snap?.events, activePipelineId],
  );

  /**
   * v2.2.0：当前流水线全部门禁记录的轻量覆盖视图（gateHistory 优先，老流水线回退 gates）。
   * 每条记录保留后端 kind（新字段）并交由 resolveGateKind 做历史数据兼容推断。
   */
  const gateCoverageGates = useMemo(() => {
    if (!activePipeline) return [];
    const gates = activePipeline.gates ?? [];
    const history = activePipeline.gateHistory ?? [];
    const fullById = new Map(gates.map((gate) => [gate.id, gate]));
    type GateKindCarrier = {
      kind?: unknown;
      gateKind?: unknown;
      name?: unknown;
    };
    const extractKind = (
      ...sources: Array<GateKindCarrier | undefined>
    ): unknown => {
      for (const source of sources) {
        if (!source) continue;
        const raw = source.kind ?? source.gateKind;
        if (raw !== undefined && raw !== null && raw !== '') return raw;
      }
      return undefined;
    };
    if (history.length > 0) {
      return history.map((entry) => {
        const full = fullById.get(entry.id);
        const carrier = entry as unknown as GateKindCarrier;
        const fullCarrier = full as unknown as GateKindCarrier | undefined;
        return {
          passed: Boolean(entry.passed),
          name:
            (typeof carrier.name === 'string' ? carrier.name : '') ||
            full?.name ||
            '',
          command: String(entry.command ?? full?.command ?? ''),
          kind: extractKind(carrier, fullCarrier),
          gateKind: carrier.gateKind,
        };
      });
    }
    return gates.map((gate) => {
      const carrier = gate as unknown as GateKindCarrier;
      return {
        passed: Boolean(gate.passed),
        name: gate.name ?? '',
        command: gate.command ?? '',
        kind: extractKind(carrier),
        gateKind: carrier.gateKind,
      };
    });
  }, [activePipeline]);

  /**
   * v2.2.1：0 门禁 / 浅门禁提醒统一口径（对齐后端口径）：
   * - 有代码改动且 0 门禁 → 「存在代码改动，尚未运行历史回归或功能验收门禁」；
   * - 有代码改动且仅通过 build / check → 「仅通过构建/基础检查，尚未验证历史回归与新功能」；
   * - 通过任一 regression / functional 门禁，或编码尚未结束（全部 running 且流水线仍 active）时不提醒。
   */
  const gateCoverageNotice = useMemo(() => {
    const codeChangeAgents = pipelineAgents.filter(
      (agent) => (agent as AgentRunWithV110).isInternalBoss !== true,
    );
    return resolveGateVerificationNotice({
      gates: gateCoverageGates,
      agents: codeChangeAgents,
      pipelineStatus: activePipeline?.status,
    });
  }, [gateCoverageGates, pipelineAgents, activePipeline?.status]);
  const showGateCoverageNotice = gateCoverageNotice.needed;

  const supervisorAlerts = snap?.supervisorAlerts ?? [];
  const supervisorAlertsKey = supervisorAlerts.join('|');

  /**
   * 超标自动提醒（防抖不刷屏）：
   * 按 `${activePipeline.id}:${alerts.join('|')}` 去重，每条新告警最多自动推送一次
   * syncDigestToHost('主 AI 监督提醒', ...)，绝不重复刷屏。
   */
  useEffect(() => {
    if (!autoRemindSupervisor) return;
    if (replay) return;
    if (!supervisorAlertsKey) {
      lastAutoRemindedKeyRef.current = '';
      return;
    }
    const key = `${activePipeline?.id ?? ''}:${supervisorAlertsKey}`;
    if (lastAutoRemindedKeyRef.current === key) return;
    const t = transportRef.current;
    if (!t) return;
    lastAutoRemindedKeyRef.current = key;
    const reminder = [
      '⚠️ [AgentSidecar 监督提醒]',
      supervisorAlerts.join('；'),
      '请立即停止主对话重度操作，改用 agent_spawn 把编码/修复/批量检索下沉给子 Agent 执行（0 主 AI Token）。',
    ].join('\n');
    void t.syncDigestToHost('主 AI 监督提醒', reminder).catch(() => undefined);
  }, [autoRemindSupervisor, replay, supervisorAlertsKey, activePipeline?.id]);

  useEffect(() => {
    autoNotifyRef.current = autoNotifyOnFinish;
  }, [autoNotifyOnFinish]);

  // 追踪活跃流水线 running 数量：从 > 0 变为 0 视为本批子 Agent 全部收尾
  useEffect(() => {
    const track = batchTrackRef.current;
    if (replay) {
      track.pipelineId = undefined;
      track.running = 0;
      return;
    }
    if (!activePipelineId) {
      track.pipelineId = undefined;
      track.running = 0;
      return;
    }
    if (track.pipelineId !== activePipelineId) {
      track.pipelineId = activePipelineId;
      track.running = runningCount;
      setBatchFinished(false);
      return;
    }
    const prev = track.running;
    track.running = runningCount;
    if (runningCount > 0) {
      setBatchFinished(false);
      return;
    }
    if (prev > 0) {
      setBatchFinished(true);
      if (autoNotifyRef.current) {
        void notifyMainConversationRef.current(activePipelineId);
      }
    }
  }, [activePipelineId, runningCount, replay]);

  /** 节点详情区永远常驻同一页面（宽屏右栏 / 窄面板下半区 / 底栏 / 全屏详情），页签内容按需刷新 */
  const evalVisible = detailTab === 'eval';

  useEffect(() => {
    if (!evalVisible) return;
    const t = transportRef.current;
    if (!t) return;
    let alive = true;
    setTraceLoading(true);
    t.getTraceAndEval(activePipeline?.id)
      .then((payload) => {
        if (alive) setTraceEval(payload);
      })
      .catch((err) => {
        if (!alive) return;
        setTraceEval(null);
        notify(`加载链路测评失败: ${String(err)}`);
      })
      .finally(() => {
        if (alive) setTraceLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [evalVisible, activePipeline?.id, traceReloadTick]);

  // 链路测评 Tab 实时更新：有在途子 Agent 时按 4 秒节奏静默重拉（保留当前内容不闪烁）
  useEffect(() => {
    if (!evalVisible || !hasRunning) return;
    const timer = setInterval(() => {
      setTraceReloadTick((n) => n + 1);
    }, 4000);
    return () => clearInterval(timer);
  }, [evalVisible, hasRunning]);

  const ratio = snap?.ratio;
  /** 工作台统一账单口径：主模型（外部宿主 + 强模型子 Agent）vs AgentSidecar 便宜/标准子 Agent */
  const workbenchBilling = useMemo(
    () => resolveWorkbenchBilling(ratio, activePipeline),
    [ratio, activePipeline],
  );
  const billingPillTitle = workbenchBilling
    ? [
        `档位：${activeProfile?.name ?? '未知'}${activeProfile?.description ? ` · ${activeProfile.description}` : ''}`,
        `主模型（${hostKindLabel(workbenchBilling.hostKind)}）：${formatTokens(workbenchBilling.hostTokens)} tok（占 ${formatPercentValue(workbenchBilling.hostRatio)} · ${hostTokenSourceLabel(workbenchBilling.hostTokenSource)}）`,
        typeof workbenchBilling.sessionTotalHostTokens === 'number' &&
        workbenchBilling.sessionTotalHostTokens !== workbenchBilling.primaryHostTokens
          ? `本流水线主会话增量 ${formatTokens(workbenchBilling.primaryHostTokens)} tok · 外部会话累计参考 ${formatTokens(workbenchBilling.sessionTotalHostTokens)} tok`
          : `本流水线主会话 ${formatTokens(workbenchBilling.primaryHostTokens)} tok`,
        typeof workbenchBilling.hostCacheHitRate === 'number'
          ? `主会话缓存命中率 ${formatPercentValue(workbenchBilling.hostCacheHitRate)}`
          : '',
        `AgentSidecar（便宜/标准子 Agent）：${formatTokens(workbenchBilling.pinhaofanTokens)} tok · 省流 ${formatPercentValue(workbenchBilling.savedRatio)}`,
        `目标主占比 ≤ ${formatPercentValue(workbenchBilling.targetStrongRatio)}${workbenchBilling.overBudget ? '（当前偏高）' : ''}`,
        `总计 ${formatTokens(workbenchBilling.totalTokens)} tok`,
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  /**
   * 面板当前绑定的宿主会话 ID；undefined 表示独立浏览器 Web 未绑定会话。
   */
  const boundConversationId = scopedConvId ?? rawSnap?.scopedConversationId;
  const hasBoundSession = Boolean(boundConversationId);
  /** v1.5.0：本机全部流水线按主会话 1 : N 聚合（顶栏胶囊、本会话流水线选择器、左栏迷你快切共用） */
  const sessionGroups = useMemo(
    () => groupPipelinesBySession(rawSnap?.pipelines ?? []),
    [rawSnap?.pipelines],
  );
  /** v1.5.0：当前所处主会话分组（严格限定在本主会话边界内，绝不串台） */
  const currentSessionGroup = useMemo<SessionGroup | undefined>(() => {
    if (boundConversationId) {
      const byBound = sessionGroups.find(
        (g) => g.sessionKey === boundConversationId,
      );
      if (byBound) return byBound;
      const boundPipelines = sessionSnap?.pipelines ?? [];
      if (boundPipelines.length > 0) {
        return groupPipelinesBySession(boundPipelines)[0];
      }
      const hostKind = activePipeline?.hostKind ?? '';
      return {
        sessionKey: boundConversationId,
        conversationId: boundConversationId,
        hostKind,
        title: formatSessionGroupTitle({
          hostConversationTitle: activePipeline?.hostConversationTitle,
          hostKind,
        }),
        pipelines: [],
        runningCount: 0,
        latestUpdatedAt: '',
      };
    }
    // v1.5.1（P2-1）：独立 Web 未绑定会话时优先匹配 activePipeline 所属主会话分组
    // （无 hostConversationId 即 standalone 组），绝不错配到其他主会话。
    if (activePipeline) {
      const activeConvId = activePipeline.hostConversationId?.trim();
      if (activeConvId) {
        const hit = sessionGroups.find((g) => g.sessionKey === activeConvId);
        if (hit) return hit;
      } else {
        const standalone = sessionGroups.find(
          (g) => g.sessionKey === 'standalone',
        );
        if (standalone) return standalone;
      }
      const hostKind = activePipeline.hostKind ?? '';
      return {
        sessionKey: activeConvId || 'standalone',
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        hostKind,
        title: formatSessionGroupTitle({
          hostConversationTitle: activePipeline.hostConversationTitle,
          hostKind,
        }),
        pipelines: [],
        runningCount: 0,
        latestUpdatedAt: '',
      };
    }
    if (sessionSnap && sessionSnap.pipelines.length > 0) {
      return groupPipelinesBySession(sessionSnap.pipelines)[0];
    }
    return undefined;
  }, [boundConversationId, sessionGroups, sessionSnap, activePipeline]);
  /** v1.5.0：当前主会话下的全部流水线（按 updatedAt 降序），仅用于本会话内切换 */
  const currentSessionPipelines = currentSessionGroup?.pipelines ?? [];
  /** v1.5.1：顶栏主会话胶囊展示标题（消除已有宿主徽章时的重复前缀）与 Harness 短 ID */
  const currentSessionDisplayTitle = currentSessionGroup
    ? stripRedundantHostSessionPrefix(
        currentSessionGroup.title,
        currentSessionGroup.hostKind,
      )
    : '';
  const currentSessionShortId = formatShortSessionId(
    currentSessionGroup?.conversationId,
  );
  const replayIsInteractive = Boolean(replay && replay.mode === 'interactive');
  const replayReadOnly = Boolean(replay && !replayIsInteractive);
  const replayCrossSession = Boolean(
    replay &&
      replayReadOnly &&
      activePipeline?.hostConversationId &&
      boundConversationId &&
      activePipeline.hostConversationId !== boundConversationId,
  );
  const newlyDiscoveredAgents = rawSnap?.newlyDiscoveredAgents ?? 0;
  const hasRawSnap = Boolean(rawSnap);
  /** v1.4.0：从当前快照收集新发现候选 CLI，并按 7 天静默契约（pinhaofan_cli_badge_seen_v1）过滤已看过的 ID */
  const candidateCliSource = useMemo(
    () => collectCandidateCliIds(rawSnap),
    [rawSnap],
  );
  const cliBadgeReminder = useMemo(
    () =>
      resolveCliBadgeReminder(
        candidateCliSource.ids,
        cliBadgeSeen,
        Date.now(),
        CLI_BADGE_SEEN_TTL_MS,
        { synthetic: candidateCliSource.synthetic },
      ),
    [candidateCliSource, cliBadgeSeen],
  );
  const cliBadgeUnread = cliBadgeReminder.count;

  const selectedIsInternalBoss = selectedDagNode?.kind === 'internal_boss';
  const selectedNodeExt = selectedDagNode as DagNodeWithV110 | undefined;
  /** v1.2.0：选中的内部主节点是否为待激活的内部主 Agent（未启用真实 Boss Agent，0 Token） */
  const selectedIsVirtualBoss =
    selectedIsInternalBoss && selectedNodeExt?.isVirtual === true;
  const activeAgentExt = activeAgent as AgentRunWithV110 | undefined;
  const detailAgentExt = detailAgent as AgentRunWithV110 | undefined;
  const activeRoleSpec = activeAgent
    ? (snap?.roles ?? []).find((r) => r.id === activeAgent.roleId)
    : undefined;
  const detailRoleSpec = detailAgent
    ? (snap?.roles ?? []).find((r) => r.id === detailAgent.roleId)
    : undefined;
  const activeRoleAllowHumanChat = (
    activeRoleSpec as unknown as RoleSpecV110Extras | undefined
  )?.allowHumanChat;
  const detailRoleAllowHumanChat = (
    detailRoleSpec as unknown as RoleSpecV110Extras | undefined
  )?.allowHumanChat;
  /**
   * v1.1.0 统一人工直聊权限门禁（全员同一个底部输入框）：
   * replayReadOnly > 节点 / 角色 allowHumanChat === false 时禁用并清晰提示。
   */
  const chatGate: { disabled: boolean; reason: string } = (() => {
    if (replayReadOnly) {
      return { disabled: true, reason: '当前处于历史回放只读模式' };
    }
    const nodeAllow = selectedNodeExt?.allowHumanChat;
    const roleAllow = detailRoleAllowHumanChat ?? activeRoleAllowHumanChat;
    const agentAllow = detailAgentExt?.allowHumanChat ?? activeAgentExt?.allowHumanChat;
    if (nodeAllow === false || roleAllow === false || agentAllow === false) {
      return {
        disabled: true,
        reason:
          selectedNodeExt?.humanChatDisabledReason ||
          '当前角色已配置为禁止人工直聊',
      };
    }
    return { disabled: false, reason: '' };
  })();
  const activeAgentDisplayName = activeAgent
    ? formatAgentDisplayName({
        displayName: activeAgentExt?.displayName,
        roleLabel: activeAgent.roleLabel,
        archetype: activeAgent.archetype,
        isInternalBoss: activeAgentExt?.isInternalBoss,
        id: activeAgent.id,
      })
    : '';
  const detailAgentDisplayName = detailAgent
    ? formatAgentDisplayName({
        displayName: detailAgentExt?.displayName,
        roleLabel: detailAgent.roleLabel,
        archetype: detailAgent.archetype,
        isInternalBoss: detailAgentExt?.isInternalBoss,
        id: detailAgent.id,
      })
    : '';
  const activeAgentModelBadge = activeAgent
    ? activeAgentExt?.actualModel?.trim() || activeAgent.model
    : '';

  // 切换流水线 / 回放目标时安全复位全屏（详情 / 图谱），并还原进入全屏前保存的三栏组合
  useEffect(() => {
    setDetailExpanded(false);
    setFlowExpanded(false);
    setGateAttemptKey(undefined);
    setOverviewOpen({});
    const before = detailVisibilityBeforeRef.current;
    detailVisibilityBeforeRef.current = null;
    const flowBefore = flowVisibilityBeforeRef.current;
    flowVisibilityBeforeRef.current = null;
    if (before) setPanelVisibility(sanitizePanelVisibility(before));
    else if (flowBefore) setPanelVisibility(sanitizePanelVisibility(flowBefore));
  }, [activePipeline?.id, replay?.pipelineId]);

  // 浏览器 HTTP 模式：切换/进入流水线时轻同步 ?pipeline=<id>；回到总控时清掉 query
  useEffect(() => {
    if (caps.mode !== 'http') return;
    if (!hasRawSnap) return;
    if (urlFocusPendingRef.current) return;
    if (viewMode === 'global') {
      syncUrlPipelineParam(undefined);
      return;
    }
    const pid = replay?.pipelineId ?? activePipeline?.id;
    syncUrlPipelineParam(pid);
  }, [
    caps.mode,
    hasRawSnap,
    viewMode,
    replay?.pipelineId,
    activePipeline?.id,
  ]);

  const toggleEvent = (seq: number) =>
    setExpandedEvents((m) => ({ ...m, [seq]: !m[seq] }));

  /** 三栏显隐切换：至少保留一栏可见，禁止三栏全部隐藏 */
  const togglePanel = (key: keyof WorkspacePanelVisibility) => {
    let base = panelVisibility;
    if (flowExpanded) {
      // 图谱全屏态点击顶栏面板图标：先退出图谱全屏并还原进入前组合，再继续切换
      flowVisibilityBeforeRef.current = null;
      setFlowExpanded(false);
    }
    if (detailExpanded) {
      // 全屏详情态点击顶栏面板图标：先退出全屏并基于进入前保存的组合继续切换
      const before = detailVisibilityBeforeRef.current;
      detailVisibilityBeforeRef.current = null;
      setDetailExpanded(false);
      base = before ? sanitizePanelVisibility(before) : panelVisibility;
    }
    const next = { ...base, [key]: !base[key] };
    if (!next.showList && !next.showFlow && !next.showDetail) {
      setPanelVisibility(base);
      notify('至少保留一个面板可见，不能隐藏全部三栏');
      return;
    }
    setPanelVisibility(next);
  };

  /** v1.3.0：列表内「« 收起」= 直接隐藏左侧列表（0px 占用，彻底不渲染 .agent-rail / 60px 空白列） */
  const handleCollapseAgentRail = () => {
    const next = { ...panelVisibility, showList: false };
    if (!next.showFlow && !next.showDetail) {
      notify('至少保留一个面板可见，不能隐藏全部三栏');
      return;
    }
    setPanelVisibility(next);
  };

  /** 进入节点详情全屏：记录之前的三栏组合，退出时精确还原（与图谱全屏互斥） */
  const enterDetailExpanded = () => {
    if (flowExpanded) {
      flowVisibilityBeforeRef.current = null;
      setFlowExpanded(false);
    }
    detailVisibilityBeforeRef.current = { ...panelVisibility };
    setPanelVisibility({ showList: false, showFlow: false, showDetail: true });
    setDetailExpanded(true);
  };

  /** 退出全屏详情并精确还原进入前的 3 栏显隐组合 */
  const exitDetailExpanded = () => {
    setDetailExpanded(false);
    const before = detailVisibilityBeforeRef.current;
    detailVisibilityBeforeRef.current = null;
    if (before) setPanelVisibility(sanitizePanelVisibility(before));
  };

  /** v1.3.0：进入图谱全屏（隐藏左侧列表与详情区，DAG 100% 铺满；与详情全屏互斥） */
  const enterFlowExpanded = () => {
    flowVisibilityBeforeRef.current = { ...panelVisibility };
    if (detailExpanded) {
      detailVisibilityBeforeRef.current = null;
      setDetailExpanded(false);
    }
    setFlowExpanded(true);
  };

  /** v1.3.0：退出图谱全屏并精准还原进入前的三栏显隐组合 */
  const exitFlowExpanded = () => {
    setFlowExpanded(false);
    const before = flowVisibilityBeforeRef.current;
    flowVisibilityBeforeRef.current = null;
    if (before) setPanelVisibility(sanitizePanelVisibility(before));
  };

  const toggleFlowExpanded = () => {
    if (flowExpanded) exitFlowExpanded();
    else enterFlowExpanded();
  };

  /** 双击分隔线：恢复该分隔线对应面板的默认尺寸 */
  const resetPanelSize = (kind: PanelSeparatorKind) => {
    setPanelSizes((prev) => {
      if (kind === 'rail') {
        return { ...prev, railWidth: DEFAULT_PANEL_SIZES.railWidth };
      }
      if (kind === 'detail') {
        return { ...prev, detailWidthPct: DEFAULT_PANEL_SIZES.detailWidthPct };
      }
      if (kind === 'detail-bottom') {
        return { ...prev, detailHeightPct: DEFAULT_PANEL_SIZES.detailHeightPct };
      }
      if (kind === 'narrow-top') {
        return { ...prev, narrowTopPct: DEFAULT_PANEL_SIZES.narrowTopPct };
      }
      return { ...prev, narrowRailWidth: DEFAULT_PANEL_SIZES.narrowRailWidth };
    });
  };

  /**
   * v1.5.0：在当前主会话边界内无缝切换流水线（顶栏「流水线 (N)」与左栏「本会话流水线」共用）：
   * 点击即在本会话内切换历史或活跃流水线，绝不跳转离开当前主会话，也不进入跨会话回放。
   */
  const handleSwitchSessionPipeline = async (pipelineId: string) => {
    const pid = pipelineId.trim();
    if (!pid) return;
    if (pid === activePipeline?.id && !replayRef.current) return;
    if (replayRef.current) {
      replayRef.current = null;
      replayOriginRef.current = 'session';
      setReplay(null);
      setReplaySnap(null);
      setReplayLoading(false);
    }
    userPinnedPipelineRef.current = true;
    selectedPipelineIdRef.current = pid;
    setSelectedPipelineId(pid);
    setMidView('swarm');
    setDetailTab('stream');
    exitDetailExpanded();
    const t = transportRef.current;
    if (!t) return;
    const bound = scopedConvIdRef.current;
    try {
      const next = await t.fetchSnapshot(
        pid,
        0,
        bound,
        shouldStrictSessionScope(capsRef.current.mode, bound),
      );
      if (!mountedRef.current) return;
      applySnap(next, false);
      // applySnap 在未手动固定时会跟随 activePipelineId，这里显式保持用户在当前主会话内的选择
      userPinnedPipelineRef.current = true;
      selectedPipelineIdRef.current = pid;
      setSelectedPipelineId(pid);
    } catch (err) {
      notify(`切换流水线失败: ${String(err)}`);
    }
  };

  /** 拖拽三栏分隔线：pointermove 丝滑跟手，拖拽期间给 body 加 is-resizing 防止误选文字 */
  const beginSeparatorDrag = (
    kind: PanelSeparatorKind,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    // 手动识别双击：部分浏览器在 pointerdown preventDefault 后不派发 dblclick
    const now = Date.now();
    const lastDown = lastSeparatorDownRef.current;
    lastSeparatorDownRef.current = { kind, at: now };
    if (lastDown && lastDown.kind === kind && now - lastDown.at <= 320) {
      lastSeparatorDownRef.current = null;
      resetPanelSize(kind);
      return;
    }
    separatorDragCleanupRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    const startSizes = { ...panelSizes };
    const workspaceEl = (event.currentTarget as HTMLElement).closest(
      '.wide-workspace, .narrow-workspace',
    );
    const rect = workspaceEl?.getBoundingClientRect();
    const workspaceWidth = rect?.width || window.innerWidth;
    const workspaceHeight = rect?.height || window.innerHeight;
    setResizingPanel(kind);
    if (typeof document !== 'undefined') {
      document.body.classList.add('is-resizing');
    }
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      setPanelSizes((prev) => {
        if (kind === 'rail') {
          const [min, max] = PANEL_SIZE_LIMITS.railWidth;
          return {
            ...prev,
            railWidth: Math.round(
              clampNumber(startSizes.railWidth + dx, min, max),
            ),
          };
        }
        if (kind === 'detail') {
          const [min, max] = PANEL_SIZE_LIMITS.detailWidthPct;
          const deltaPct = (dx / Math.max(1, workspaceWidth)) * 100;
          return {
            ...prev,
            detailWidthPct:
              Math.round(
                clampNumber(startSizes.detailWidthPct - deltaPct, min, max) *
                  10,
              ) / 10,
          };
        }
        if (kind === 'detail-bottom') {
          // 详情停靠底栏：向上拖动增大详情高度（dy 为负）
          const [min, max] = PANEL_SIZE_LIMITS.detailHeightPct;
          const deltaPct = (dy / Math.max(1, workspaceHeight)) * 100;
          return {
            ...prev,
            detailHeightPct:
              Math.round(
                clampNumber(
                  startSizes.detailHeightPct - deltaPct,
                  min,
                  max,
                ) * 10,
              ) / 10,
          };
        }
        if (kind === 'narrow-top') {
          const [min, max] = PANEL_SIZE_LIMITS.narrowTopPct;
          const deltaPct = (dy / Math.max(1, workspaceHeight)) * 100;
          return {
            ...prev,
            narrowTopPct:
              Math.round(
                clampNumber(startSizes.narrowTopPct + deltaPct, min, max) * 10,
              ) / 10,
          };
        }
        const [min, max] = PANEL_SIZE_LIMITS.narrowRailWidth;
        return {
          ...prev,
          narrowRailWidth: Math.round(
            clampNumber(startSizes.narrowRailWidth + dx, min, max),
          ),
        };
      });
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (typeof document !== 'undefined') {
        document.body.classList.remove('is-resizing');
      }
      separatorDragCleanupRef.current = null;
      setResizingPanel(null);
    };
    separatorDragCleanupRef.current = finish;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  const renderSeparator = (
    kind: PanelSeparatorKind,
    orientation: 'vertical' | 'horizontal',
    label: string,
  ) => (
    <div
      className={`pane-separator pane-separator-${orientation} ${
        resizingPanel === kind ? 'dragging' : ''
      }`}
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      title={`${label}（拖动调整尺寸，双击恢复默认）`}
      onPointerDown={(event) => beginSeparatorDrag(kind, event)}
      onDoubleClick={() => resetPanelSize(kind)}
    />
  );

  /**
   * v1.1.0 全类型统一紧凑单行时间线行项：
   * 全部 / 结论与对话 / 工具 三个筛选视图共用同一套高密度行结构；
   * 默认单行 `▸` + 胶囊标签 + 单行省略预览 + 动作 + 右对齐 HH:MM:SS；
   * 点击整行仅在同一条行项内部原位展开（绝不弹框、绝不另开新卡片框体）。
   */
  const renderEvent = (ev: AgentEvent): React.ReactElement => {
    const time = ev.ts.slice(11, 19);
    const open = Boolean(expandedEvents[ev.seq]);
    const toggle = () => toggleEvent(ev.seq);
    const openFileBtn =
      ev.filePath && caps.canOpenWorkspaceFile ? (
        <button
          type="button"
          className="ev-link-btn"
          onClick={(e) => {
            e.stopPropagation();
            transportRef.current?.openFileInHost(ev.filePath!);
          }}
        >
          打开文件
        </button>
      ) : null;

    let tag = '状态';
    let tone = 'status';
    let preview = '';
    let bodyKind: 'md' | 'text' | 'pre' = 'pre';
    let bodyText = '';

    if (ev.kind === 'tool_call' || ev.kind === 'tool_result') {
      const isCall = ev.kind === 'tool_call';
      tag = isCall ? '调用' : '结果';
      tone = isCall ? 'call' : 'result';
      const toolName =
        ev.title ?? ev.toolName ?? (isCall ? '工具调用' : '工具结果');
      const detail = ev.text ? firstLine(ev.text) : ev.filePath ?? '';
      preview = detail ? `${toolName} · ${detail}` : toolName;
      bodyKind = 'pre';
      bodyText = ev.text || ev.filePath || '(无输出)';
    } else if (ev.kind === 'assistant_msg') {
      const looksLikeConclusion = /结论|总结|汇报|summary|conclusion|完成/i.test(
        ev.title ?? '',
      );
      tag = looksLikeConclusion ? '结论' : '助手';
      tone = looksLikeConclusion ? 'conclusion' : 'assistant';
      preview = firstLine(ev.text ?? ev.title ?? '');
      bodyKind = 'md';
      bodyText = ev.text ?? ev.title ?? '';
    } else if (ev.kind === 'human_msg' || ev.kind === 'manager_msg') {
      tag = '用户';
      tone = 'user';
      preview = firstLine(ev.text ?? ev.title ?? '');
      bodyKind = 'text';
      bodyText = ev.text ?? ev.title ?? '';
    } else if (ev.kind === 'thinking') {
      tag = '思考';
      tone = 'think';
      preview =
        firstLine(ev.text ?? '') || `思考过程 · ${(ev.text ?? '').length} 字`;
      bodyKind = 'text';
      bodyText = ev.text ?? '';
    } else if (ev.kind === 'gate_result') {
      tag = '门禁';
      tone = 'gate';
      preview = ev.title ?? (firstLine(ev.text ?? '') || '门禁结果');
      bodyKind = 'pre';
      bodyText = ev.text ?? ev.title ?? '';
    } else if (ev.kind === 'error') {
      tag = '错误';
      tone = 'error';
      preview = ev.title
        ? `${ev.title}${ev.text ? ` · ${firstLine(ev.text)}` : ''}`
        : firstLine(ev.text ?? '');
      bodyKind = 'pre';
      bodyText = ev.text || ev.title || '';
    } else if (
      ev.kind === 'status_changed' ||
      ev.kind === 'run_started' ||
      ev.kind === 'metrics'
    ) {
      tag = '状态';
      tone = 'status';
      const kindLabel =
        ev.kind === 'run_started'
          ? '启动'
          : ev.kind === 'metrics'
            ? '用量'
            : '状态变更';
      const headline = ev.title ?? kindLabel;
      preview = ev.text ? `${headline} · ${firstLine(ev.text)}` : headline;
      bodyKind = 'pre';
      bodyText = ev.text ?? ev.title ?? kindLabel;
    } else {
      // summary / conclusion / 其他历史扩展类型兜底：统一以「结论」行展示
      tag = '结论';
      tone = 'conclusion';
      preview = ev.title ?? (firstLine(ev.text ?? '') || String(ev.kind));
      bodyKind = 'md';
      bodyText = ev.text ?? ev.title ?? '';
    }

    return (
      <div
        key={ev.seq}
        className={`ev-row ev-row-${tone} ${open ? 'open' : ''}`}
        data-kind={ev.kind}
      >
        <div
          className="ev-row-head"
          role="button"
          tabIndex={0}
          aria-expanded={open}
          title={preview || ev.title || ev.kind}
          onClick={toggle}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggle();
            }
          }}
        >
          <span className="ev-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span className={`ev-tag ev-tag-${tone}`}>{tag}</span>
          <span className="ev-preview">{preview || '（无正文）'}</span>
          {openFileBtn}
          <span className="ev-time">{time}</span>
        </div>
        {open && (
          <div className="ev-row-body">
            {bodyKind === 'md' ? (
              <SimpleMarkdown text={bodyText || '（无正文）'} />
            ) : bodyKind === 'text' ? (
              <div className="ev-row-text">{bodyText || '（无正文）'}</div>
            ) : (
              <pre className="ev-row-pre">{bodyText || '（无正文）'}</pre>
            )}
          </div>
        )}
      </div>
    );
  };

  /** 状态与改动顶部：主模型 vs AgentSidecar 4 格消耗账单卡（核对省流有效性一目了然） */
  const renderBillingCard = () => {
    const b = workbenchBilling;
    if (!b) return null;
    const strongSubTokens = Math.max(0, b.hostTokens - b.primaryHostTokens);
    const hasSessionTotal =
      typeof b.sessionTotalHostTokens === 'number' &&
      b.sessionTotalHostTokens !== b.primaryHostTokens;
    return (
      <div className="panel-section billing-card">
        <div className="panel-section-title">
          <span>主模型 vs AgentSidecar 消耗账单</span>
          <span className={`badge ${b.overBudget ? 'over' : 'cheap'}`}>
            {b.overBudget ? '主占比偏高' : '达标'}
          </span>
        </div>
        <div className="billing-grid">
          <div className="billing-cell">
            <span className="billing-cell-label">
              主会话（外部 · {hostKindLabel(b.hostKind)}）
            </span>
            <strong className="billing-cell-value">
              {formatTokens(b.primaryHostTokens)}
            </strong>
            <span className="billing-cell-sub">
              {hostTokenSourceLabel(b.hostTokenSource)}
            </span>
          </div>
          <div className="billing-cell">
            <span className="billing-cell-label">AgentSidecar（外部便宜）</span>
            <strong className="billing-cell-value cheap">
              {formatTokens(b.pinhaofanTokens)}
            </strong>
            <span className="billing-cell-sub">cheap + standard 子 Agent</span>
          </div>
          <div className="billing-cell">
            <span className="billing-cell-label">实际省流率</span>
            <strong className="billing-cell-value ok">
              {formatPercentValue(b.savedRatio)}
            </strong>
            <span className="billing-cell-sub">AgentSidecar / 总消耗</span>
          </div>
          <div className="billing-cell">
            <span className="billing-cell-label">目标 / 实时主占比</span>
            <strong
              className={`billing-cell-value ${b.overBudget ? 'bad' : ''}`}
            >
              {formatPercentValue(b.hostRatio)}
            </strong>
            <span className="billing-cell-sub">
              目标 ≤ {formatPercentValue(b.targetStrongRatio)}
            </span>
          </div>
        </div>
        {(hasSessionTotal ||
          strongSubTokens > 0 ||
          b.hostCacheHitRate !== undefined) && (
          <div className="billing-note">
            {hasSessionTotal
              ? `本流水线主会话增量 ${formatTokens(b.primaryHostTokens)} · 外部会话累计参考 ${formatTokens(b.sessionTotalHostTokens ?? 0)}`
              : `本流水线主会话 ${formatTokens(b.primaryHostTokens)}`}
            {strongSubTokens > 0
              ? ` · 含强模型子 Agent ${formatTokens(strongSubTokens)}`
              : ''}
            {b.hostCacheHitRate !== undefined
              ? ` · 缓存命中率 ${formatPercentValue(b.hostCacheHitRate)}`
              : ''}
          </div>
        )}
      </div>
    );
  };

  const renderStatusPanel = () => (
    <>
      {renderBillingCard()}

      {activePipeline && activePipeline.gates.length > 0 && (
        <div className="panel-section">
          <div className="panel-section-title">确定性门禁 (0-Token)</div>
          {showGateCoverageNotice && (
            <div className="gate-coverage-hint" role="status">
              {gateCoverageNotice.message}
            </div>
          )}
          {activePipeline.gates.slice(-5).map((g) => {
            const gateCarrier = g as unknown as {
              kind?: unknown;
              gateKind?: unknown;
            };
            const gateKind = resolveGateKind({
              gateKind: gateCarrier.gateKind ?? gateCarrier.kind,
              name: g.name,
              command: g.command,
            });
            const gateKindMeta = GATE_KIND_META[gateKind];
            return (
              <div key={g.id} className="file-row" title={g.command}>
                <span className={`badge ${g.passed ? 'cheap' : 'over'}`}>
                  {g.passed ? 'PASS' : 'FAIL'}
                </span>
                <span
                  className={`gate-kind-badge gate-kind-${gateKind}`}
                  title={`${gateKindMeta.label}：${gateKindMeta.description}`}
                >
                  {gateKindMeta.label}
                </span>
                <span>{g.name}</span>
              </div>
            );
          })}
        </div>
      )}

      {ratio && ratio.byModel.length > 0 && (
        <div className="panel-section">
          <div className="panel-section-title">模型 Token 分布（外部主 vs AgentSidecar 内部）</div>
          {ratio.byModel.map((m) => {
            const isExternalHost =
              m.model.startsWith('主AI') ||
              m.model.startsWith('外部主') ||
              m.model.includes('host');
            const displayModel = m.model.replace(/^主AI\s*\(([^)]+)\)$/, '外部主 Agent ($1)');
            return (
              <div key={m.model} className="file-row">
                <span className={`badge ${m.costTier}`}>{Math.round(m.share * 100)}%</span>
                <span
                  className={`badge ${isExternalHost ? 'badge-external-model' : 'badge-internal-model'}`}
                >
                  {isExternalHost ? '外部主' : '内部'}
                </span>
                <span title={displayModel}>{displayModel}</span>
              </div>
            );
          })}
        </div>
      )}

      <div className="panel-section">
        <div className="panel-section-title">工作区改动 ({snap?.gitChanges.length ?? 0})</div>
        {snap?.gitChanges.length ? (
          snap.gitChanges.map((f) => (
            <div
              key={f.path}
              className="file-row"
              title={f.absolutePath}
              onClick={() => transportRef.current?.openFileInHost(f.absolutePath)}
            >
              <span className="badge">{f.status}</span>
              <span>{f.path}</span>
            </div>
          ))
        ) : (
          <div className="panel-empty">暂无未提交改动</div>
        )}
      </div>
    </>
  );

  const renderTraceEvalPanel = () => {
    const telemetry = traceEval?.telemetry;
    const evalReport = traceEval?.evalReport;
    const spans = traceEval?.spans ?? [];
    const maxDuration = Math.max(1, ...spans.map((s) => s.durationMs ?? 0));

    return (
      <>
        <div className="eval-toolbar">
          <div className="telem-badges">
            <span className={`badge ${telemetry?.traceEnabled ? 'cheap' : ''}`}>
              追踪 {telemetry?.traceEnabled ? '开' : '关'}
            </span>
            <span className={`badge ${telemetry?.evalEnabled ? 'cheap' : ''}`}>
              测评 {telemetry?.evalEnabled ? '开' : '关'}
            </span>
          </div>
          <span className="spacer" />
          <button
            disabled={traceLoading}
            onClick={() => setTraceReloadTick((n) => n + 1)}
          >
            {traceLoading ? '加载中' : '刷新'}
          </button>
        </div>

        {!telemetry ? (
          <div className="panel-empty">
            {traceLoading ? '正在读取链路测评...' : '暂无链路测评数据'}
          </div>
        ) : !telemetry.traceEnabled && !telemetry.evalEnabled ? (
          <div className="panel-empty">
            链路追踪或测评检查已关闭（可在对话中让主 AI 开启）
          </div>
        ) : (
          <>
            {telemetry.evalEnabled && evalReport && (
              <div className="panel-section">
                <div className="panel-section-title">
                  <span>0-Token 测评</span>
                  <span className={`badge grade-${evalReport.grade}`}>
                    {evalReport.overallScore} 分 · {evalReport.grade}
                  </span>
                </div>
                {evalReport.checks.map((c) => (
                  <div key={c.ruleId} className="eval-check" title={c.detail}>
                    <span className={`eval-dot ${c.severity}`} />
                    <span className="eval-check-label">{c.label}</span>
                    <span className="spacer" />
                    <span className="eval-check-score">
                      {c.score}/{c.maxScore}
                    </span>
                  </div>
                ))}
                {evalReport.alerts.length > 0 && (
                  <div className="eval-alerts">
                    {evalReport.alerts.map((a, i) => (
                      <div key={i} className="eval-alert">
                        {a}
                      </div>
                    ))}
                  </div>
                )}
                {evalReport.suggestions.length > 0 && (
                  <div className="eval-suggestions">
                    <div className="panel-section-title">优化建议</div>
                    <ul>
                      {evalReport.suggestions.map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {!telemetry.evalEnabled && (
              <div className="panel-empty">测评检查已关闭（可在对话中让主 AI 开启）</div>
            )}

            {telemetry.traceEnabled ? (
              spans.length > 0 ? (
                <div className="panel-section">
                  <div className="panel-section-title">
                    链路追踪 Span ({spans.length})
                  </div>
                  <div className="span-list">
                    {spans.map((s) => {
                      const duration = s.durationMs ?? 0;
                      const severity = spanSeverity(s.status);
                      const width = Math.max(
                        4,
                        Math.round((duration / maxDuration) * 100),
                      );
                      return (
                        <div
                          key={s.spanId}
                          className="span-row"
                          title={`${s.kind} · ${s.status}${s.model ? ` · ${s.model}` : ''}`}
                        >
                          <div className="span-row-top">
                            <span className="span-name">{s.name}</span>
                            <span className="badge">{s.kind}</span>
                            <span className="spacer" />
                            <span className="span-duration">
                              {s.durationMs !== undefined
                                ? `${Math.round(duration)} ms`
                                : '进行中'}
                            </span>
                            <span className={`eval-dot ${severity}`} />
                          </div>
                          <div className="span-bar-track">
                            <span
                              className={`span-bar-fill ${severity}`}
                              style={{ width: `${width}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="panel-empty">
                  暂无链路追踪 Span（派发子 Agent 或运行门禁后自动记录）
                </div>
              )
            ) : (
              <div className="panel-empty">链路追踪已关闭（可在对话中让主 AI 开启）</div>
            )}

            {telemetry.evalEnabled && !evalReport && (
              <div className="panel-empty">当前流水线暂无测评报告</div>
            )}
          </>
        )}
      </>
    );
  };

  /** 诊断卡内的一键操作按钮（非只读模式才显示） */
  const renderRetryButtons = (node: DagNode, agent: AgentRunRecord) => {
    if (replayReadOnly) return null;
    const busy = (mode: DAGRetryMode) => retryBusyKey === `${node.id}:${mode}`;
    const canResume = Boolean(agent.sessionId);
    return (
      <>
        <button
          type="button"
          className="primary"
          disabled={!canResume || busy('resume')}
          title={
            canResume
              ? '携带旧节点外部会话 ID，以 --resume 新建独立续跑节点'
              : '该节点没有可续跑的外部会话 ID，请使用「重新执行」'
          }
          onClick={() => void handleRetryDagNode(node, 'resume')}
        >
          {busy('resume') ? '续跑中...' : '接力续跑 (--resume)'}
        </button>
        <button
          type="button"
          disabled={busy('retry')}
          title="按原任务提示新建独立重跑节点"
          onClick={() => void handleRetryDagNode(node, 'retry')}
        >
          {busy('retry') ? '重跑中...' : '重新执行'}
        </button>
        <button
          type="button"
          className="warn"
          disabled={busy('report_host')}
          title="生成结构化失败诊断并复制到主 Agent 决策处理"
          onClick={() => void handleRetryDagNode(node, 'report_host')}
        >
          {busy('report_host') ? '同步中...' : '汇报主 AI 处理'}
        </button>
      </>
    );
  };

  /**
   * 右侧详情顶部：结构化失败诊断卡 / 固定 4 类节点（external_host / internal_boss / gate / agent）信息卡。
   * 始终区分真实错误根因与阶段性已产出汇报，绝不把长篇总结当报错。
   */
  const renderSelectedNodeCard = (): React.ReactElement | null => {
    const node = selectedDagNode;

    if (node && node.kind === 'gate') {
      const nodeExt = node as DagNodeWithV110;
      const canonicalStatus = normalizeNodeStatus(
        nodeExt.canonicalStatus ?? node.status,
      );
      const metaPassed = node.meta?.passed;
      const passed =
        typeof nodeExt.gatePassed === 'boolean'
          ? nodeExt.gatePassed
          : metaPassed !== undefined
            ? Boolean(metaPassed)
            : canonicalStatus === 'completed';
      const command = String(
        nodeExt.gateCommand ?? node.meta?.command ?? node.title ?? '',
      );
      const gateTitle = formatGateCommandLabel(command) || node.title;
      const gateKind = resolveGateKindForNode(node, command);
      const gateKindMeta = GATE_KIND_META[gateKind];
      const exitCode = nodeExt.gateExitCode ?? node.meta?.exitCode;
      const metaDuration = nodeExt.gateDurationMs ?? node.meta?.durationMs;
      const durationMs =
        typeof metaDuration === 'number' ? metaDuration : node.durationMs;
      return (
        <div className="fail-diag-card node-info-card gate-card">
          <div className="fail-diag-head">
            <span
              className={`fail-diag-cat gate-kind-badge gate-kind-${gateKind}`}
              title={`${gateKindMeta.label}：${gateKindMeta.description}`}
            >
              {gateKindMeta.label}
            </span>
            <strong className="fail-diag-title" title={command}>
              {gateTitle}
            </strong>
            <span className="spacer" />
            <span className={`badge status-${canonicalStatus}`}>
              {CANONICAL_STATUS_META[canonicalStatus].label}
            </span>
            {/* v1.2.0：进程状态与业务结论严格分离 */}
            <span
              className={`verdict-badge ${
                passed ? 'verdict-badge-pass' : 'verdict-badge-reject'
              }`}
            >
              {passed ? '门禁通过' : '门禁失败'}
            </span>
            <span className="fail-diag-exit">
              exit {exitCode !== undefined ? String(exitCode) : '—'}
            </span>
          </div>
          <pre className="fail-diag-detail">{command || '（无命令记录）'}</pre>
          <div className="fail-diag-meta-line">
            <span>
              耗时{' '}
              {typeof durationMs === 'number'
                ? formatGateDurationMs(durationMs)
                : '—'}
            </span>
            <span>{gateKindMeta.label} · 0-Token 确定性门禁</span>
          </div>
        </div>
      );
    }

    if (node && node.kind === 'external_host') {
      const nodeExt = node as DagNodeWithV110;
      const canonicalStatus = normalizeNodeStatus(
        nodeExt.canonicalStatus ?? node.status,
      );
      const hostKind = String(
        node.meta?.hostKind ??
          nodeExt.harness ??
          activePipeline?.hostKind ??
          workbenchBilling?.hostKind ??
          '',
      );
      const hostLabel = formatExternalHostLabel({
        label: nodeExt.displayName ?? node.title,
        hostConversationTitle: String(
          node.meta?.hostConversationTitle ??
            activePipeline?.hostConversationTitle ??
            '',
        ),
        title: node.title,
        hostKind,
      });
      const metaHostTokens =
        typeof node.meta?.hostTokens === 'number'
          ? node.meta.hostTokens
          : undefined;
      const rawPrimaryHostTokenCandidates: Array<number | undefined> = [
        node.tokens,
        metaHostTokens,
        workbenchBilling?.primaryHostTokens,
        (activePipeline?.primaryHostMetrics?.inputTokens ?? 0) +
          (activePipeline?.primaryHostMetrics?.outputTokens ?? 0),
      ];
      // v2.1.1：主会话尚未产生真实消耗（<= 0）时完全隐藏 Token 相关展示
      const primaryHostTokens =
        rawPrimaryHostTokenCandidates.find(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value > 0,
        ) ?? 0;
      const sessionTotalRaw =
        typeof workbenchBilling?.sessionTotalHostTokens === 'number'
          ? workbenchBilling.sessionTotalHostTokens
          : activePipeline?.primaryHostSessionTotalTokens;
      const sessionTotalHostTokens =
        typeof sessionTotalRaw === 'number' &&
        Number.isFinite(sessionTotalRaw) &&
        sessionTotalRaw > 0 &&
        sessionTotalRaw !== primaryHostTokens
          ? sessionTotalRaw
          : undefined;
      const tokenSource = String(
        node.meta?.hostTokenSource ??
          activePipeline?.primaryHostTokenSource ??
          workbenchBilling?.hostTokenSource ??
          '',
      );
      const rawTokenSourceLabel = tokenSource
        ? hostTokenSourceLabel(tokenSource as HostTokenSource)
        : '';
      // v2.1.1：「未关联」属于空占位口径，不渲染「估算来源 / 未关联」空卡片
      const tokenSourceDisplay =
        rawTokenSourceLabel && rawTokenSourceLabel !== '未关联'
          ? rawTokenSourceLabel
          : '';
      const cleanSubtitle = cleanExternalHostSubtitle(node.subtitle);
      // 副标题严格去重：与已展示的宿主类型 / 会话标题 / Token / 估算来源重复的信息不再二次渲染
      const cleanSubtitleExtra = dedupeDisplaySubtitle(cleanSubtitle, [
        hostLabel.sessionName,
        hostLabel.hostKindName,
        primaryHostTokens > 0
          ? `主会话 Token ${formatTokens(primaryHostTokens)}`
          : '',
        primaryHostTokens > 0
          ? `主会话 ${formatTokens(primaryHostTokens)}`
          : '',
        sessionTotalHostTokens !== undefined
          ? `全会话参考 Token：${sessionTotalHostTokens}`
          : '',
        sessionTotalHostTokens !== undefined
          ? `全会话参考 Token：${formatTokens(sessionTotalHostTokens)}`
          : '',
        tokenSourceDisplay,
      ]);
      return (
        <div className="fail-diag-card node-info-card host-card">
          <div className="fail-diag-head">
            <span className="fail-diag-cat info">外部宿主</span>
            <strong className="fail-diag-title" title={hostLabel.sessionName}>
              {hostLabel.sessionName}
            </strong>
            <span className="spacer" />
            <span className={`badge status-${canonicalStatus}`}>
              {CANONICAL_STATUS_META[canonicalStatus].label}
            </span>
          </div>
          <div className="host-meta-grid">
            <div className="host-meta-item">
              <span className="host-meta-label">宿主类型</span>
              <strong className="host-meta-value">{hostLabel.hostKindName}</strong>
            </div>
            <div className="host-meta-item">
              <span className="host-meta-label">真实会话标题</span>
              <strong className="host-meta-value" title={hostLabel.sessionName}>
                {hostLabel.sessionName}
              </strong>
            </div>
            {primaryHostTokens > 0 && (
              <div className="host-meta-item">
                <span className="host-meta-label">主会话 Token</span>
                <strong className="host-meta-value">
                  {formatTokens(primaryHostTokens)}
                </strong>
              </div>
            )}
            {sessionTotalHostTokens !== undefined && (
              <div className="host-meta-item">
                <span className="host-meta-label">全会话参考 Token</span>
                <strong className="host-meta-value">
                  {formatTokens(sessionTotalHostTokens)}
                </strong>
              </div>
            )}
            {tokenSourceDisplay && (
              <div className="host-meta-item">
                <span className="host-meta-label">估算来源</span>
                <strong className="host-meta-value">{tokenSourceDisplay}</strong>
              </div>
            )}
          </div>
          {cleanSubtitleExtra && (
            <div className="fail-diag-reason" title={cleanSubtitleExtra}>
              {cleanSubtitleExtra}
            </div>
          )}
        </div>
      );
    }

    if (node && node.kind === 'internal_boss') {
      const nodeExt = node as DagNodeWithV110;
      const bossAgentExt = internalBossAgent as AgentRunWithV110 | undefined;
      const canonicalStatus = normalizeNodeStatus(
        nodeExt.canonicalStatus ?? node.status,
      );
      const isVirtualBossNode = nodeExt.isVirtual === true;
      const bossName = formatAgentDisplayName({
        displayName: nodeExt.displayName ?? bossAgentExt?.displayName,
        isInternalBoss: true,
        kind: node.kind,
        isVirtual: isVirtualBossNode,
        title: node.title,
        id: internalBossAgent?.id ?? node.id,
      });
      const bossModelMeta = formatAgentModelMeta({
        harness: nodeExt.harness ?? bossAgentExt?.harness,
        actualModel: nodeExt.actualModel ?? bossAgentExt?.actualModel,
        model: node.model ?? internalBossAgent?.model,
        adapter: internalBossAgent?.adapter,
      });
      const latestSummary = node.summary ?? internalBossAgent?.summary;
      // 副标题严格去重：真实态与标题 / 模型元信息重复的 subtitle 绝不再重复渲染
      const bossSubtitleExtra = isVirtualBossNode
        ? ''
        : dedupeDisplaySubtitle(node.subtitle, [
            bossName,
            '项目经理',
            '内部主 Agent',
            bossModelMeta,
          ]);
      return (
        <div
          className={`fail-diag-card node-info-card boss-card ${
            isVirtualBossNode ? 'boss-card-virtual' : ''
          }`}
        >
          <div className="fail-diag-head">
            <span className="fail-diag-cat boss">项目经理</span>
            <strong
              className="fail-diag-title"
              title={bossName}
            >
              {bossName}
            </strong>
            <span className="spacer" />
            <span className={`badge status-${canonicalStatus}`}>
              {CANONICAL_STATUS_META[canonicalStatus].label}
            </span>
            {nodeExt.reportedTo && (
              <span className="verdict-badge verdict-badge-reported">
                {nodeExt.reportedTo === 'external_host'
                  ? '已汇报外部主'
                  : '已汇报主控'}
              </span>
            )}
          </div>
          {isVirtualBossNode ? (
            <>
              <div className="fail-diag-reason">
                当前由外部主直接委派，0 额外 Token；直接在下方发送消息即可一键激活项目经理-Max 接管协调。
              </div>
              {latestSummary && (
                <details className="fail-diag-summary">
                  <summary>最新协调进展</summary>
                  <pre className="fail-diag-summary-body">{latestSummary}</pre>
                </details>
              )}
            </>
          ) : (
            <>
              <div className="fail-diag-meta-line">
                <span title={bossModelMeta}>{bossModelMeta}</span>
                {internalBossAgent ? (
                  <span>
                    {internalBossAgent.metrics.steps} 步 ·{' '}
                    {formatTokens(
                      internalBossAgent.metrics.inputTokens +
                        internalBossAgent.metrics.outputTokens,
                    )}{' '}
                    tok
                  </span>
                ) : (
                  <span>就绪态 · 尚未创建运行记录</span>
                )}
              </div>
              {bossSubtitleExtra && (
                <div className="fail-diag-reason" title={bossSubtitleExtra}>
                  {bossSubtitleExtra}
                </div>
              )}
              {latestSummary && (
                <details className="fail-diag-summary">
                  <summary>最新项目经理-Max 进展</summary>
                  <pre className="fail-diag-summary-body">{latestSummary}</pre>
                </details>
              )}
            </>
          )}
        </div>
      );
    }

    // 子 Agent 节点：失败 / 结构化诊断 / 审核结论 / 已汇报时展示醒目信息卡
    const agent = selectedNodeAgent ?? activeAgent;
    const diagnosis = node?.failureDiagnosis ?? agent?.failureDiagnosis;
    const agentNodeExt = node as DagNodeWithV110 | undefined;
    const agentRunExt = (selectedNodeAgent ?? agent) as
      | AgentRunWithV110
      | undefined;
    // v1.2.0：业务结论与进程状态严格分离（reviewVerdict / reportedTo 独立于唯一 6 态进程徽标）
    const reviewVerdict =
      agentNodeExt?.reviewVerdict ?? agentRunExt?.reviewVerdict;
    // v1.3.0：审核通过 / 打回原因（无显式 reviewReason 时从 summary 兜底提取）
    const reviewReason = deriveReviewReason({
      reviewReason:
        agentNodeExt?.reviewReason ?? agentRunExt?.reviewReason,
      summary: node?.summary ?? agent?.summary,
      reviewVerdict,
    });
    const reportedTo = agentNodeExt?.reportedTo;
    const canonicalAgentStatus = normalizeNodeStatus(
      node ? agentNodeExt?.canonicalStatus ?? node.status : agent?.status,
    );
    const failed =
      canonicalAgentStatus === 'failed' ||
      normalizeNodeStatus(agent?.status) === 'failed' ||
      Boolean(diagnosis);
    if (!failed) {
      if (!reviewVerdict && !reportedTo) return null;
      const verdictAgentTitle =
        node?.title ||
        (agent
          ? formatAgentDisplayName({
              displayName: agentRunExt?.displayName,
              roleLabel: agent.roleLabel,
              archetype: agent.archetype,
              isInternalBoss: agentRunExt?.isInternalBoss,
              id: agent.id,
            })
          : '子 Agent');
      const verdictPhaseText =
        node?.phase || agent?.phase
          ? phaseLabel((node?.phase ?? agent?.phase) as string)
          : '子 Agent';
      const verdictSummary = node?.summary ?? agent?.summary;
      const verdictReason = reviewReason || verdictSummary;
      return (
        <div className="fail-diag-card node-info-card verdict-card">
          <div className="fail-diag-head">
            <span className="fail-diag-cat info">{verdictPhaseText}</span>
            <strong className="fail-diag-title" title={verdictAgentTitle}>
              {verdictAgentTitle}
            </strong>
            <span className="spacer" />
            <span className={`badge status-${canonicalAgentStatus}`}>
              {CANONICAL_STATUS_META[canonicalAgentStatus].label}
            </span>
            {reviewVerdict === 'pass' && (
              <span className="verdict-badge verdict-badge-pass">审核通过</span>
            )}
            {reviewVerdict === 'reject' && (
              <span className="verdict-badge verdict-badge-reject">审核打回</span>
            )}
            {reportedTo && (
              <span className="verdict-badge verdict-badge-reported">
                已汇报主控
              </span>
            )}
          </div>
          {verdictReason && (
            <div
              className={`fail-diag-reason ${
                reviewVerdict ? `detail-review-reason ${reviewVerdict}` : ''
              }`}
              title={verdictReason}
            >
              {reviewVerdict ? `${reviewVerdict === 'pass' ? '审核通过' : '审核打回'}：` : ''}
              {firstLine(verdictReason)}
            </div>
          )}
        </div>
      );
    }
    const targetNode: DagNode =
      node ??
      ({
        id: agent?.id ?? 'agent-unknown',
        kind: 'agent',
        title: agent?.roleLabel ?? '子 Agent',
        status: 'failed',
        ...(agent ? { agentId: agent.id } : {}),
      } as DagNode);
    const summary = node?.summary ?? agent?.summary;
    const exitCode = diagnosis?.exitCode ?? agent?.exitCode;
    const detail =
      diagnosis?.detail ||
      firstLine(agent?.error ?? '') ||
      '未捕获到更多错误详情';
    return (
      <div
        className={`fail-diag-card ${
          diagnosis ? `cat-${diagnosis.category}` : ''
        }`}
      >
        <div className="fail-diag-head">
          <span className="fail-diag-cat danger">
            {errorCategoryLabel(diagnosis?.category)}
          </span>
          <strong
            className="fail-diag-title"
            title={diagnosis?.title ?? detail}
          >
            {diagnosis?.title ?? '子 Agent 执行失败'}
          </strong>
          <span className="spacer" />
          <span className={`badge status-${canonicalAgentStatus}`}>
            {CANONICAL_STATUS_META[canonicalAgentStatus].label}
          </span>
          {reviewVerdict === 'pass' && (
            <span className="verdict-badge verdict-badge-pass">审核通过</span>
          )}
          {reviewVerdict === 'reject' && (
            <span className="verdict-badge verdict-badge-reject">审核打回</span>
          )}
          {reportedTo && (
            <span className="verdict-badge verdict-badge-reported">
              已汇报主控
            </span>
          )}
          {exitCode !== undefined && (
            <span className="fail-diag-exit">exit {exitCode}</span>
          )}
          {diagnosis && (
            <span
              className={`badge ${diagnosis.recoverable ? 'cheap' : 'over'}`}
            >
              {diagnosis.recoverable ? '可自愈' : '不可自愈'}
            </span>
          )}
        </div>
        <div className="fail-diag-label-row">
          <span className="fail-diag-label">真实错误细节</span>
          <span className="fail-diag-suggest">
            建议动作：
            {diagnosis?.suggestedAction === 'resume'
              ? '接力续跑 (--resume)'
              : diagnosis?.suggestedAction === 'retry'
                ? '重新执行'
                : diagnosis?.suggestedAction === 'configure_auth'
                  ? '配置模型凭据'
                  : '汇报主 AI 处理'}
          </span>
        </div>
        {reviewVerdict && reviewReason && (
          <div
            className={`fail-diag-reason detail-review-reason ${reviewVerdict}`}
            title={reviewReason}
          >
            {reviewVerdict === 'pass' ? '审核通过' : '审核打回'}：{reviewReason}
          </div>
        )}
        <pre className="fail-diag-detail">{detail}</pre>
        {summary && (
          <details className="fail-diag-summary">
            <summary>阶段性已产出汇报（非报错，与上方错误根因独立）</summary>
            <pre className="fail-diag-summary-body">{summary}</pre>
          </details>
        )}
        {agent && !replayReadOnly && (
          <div className="fail-diag-actions">
            {renderRetryButtons(targetNode, agent)}
          </div>
        )}
      </div>
    );
  };

  /** v1.3.0：同重试链 Agent 分 Tab（第 1 次 / 第 2 次 … 一键切换查看每次尝试输入/输出/日志与失败原因） */
  const renderRetryAttemptTabs = () => {
    if (!detailAgent) return null;
    const attempts = collectRetryAttempts(pipelineAgents, detailAgent.id);
    if (attempts.length < 2) return null;
    return (
      <div
        className="attempt-tabs retry-attempt-tabs"
        role="tablist"
        aria-label="同重试链历次尝试"
      >
        {attempts.map((attempt) => {
          const active = attempt.id === detailAgent.id;
          const tone =
            attempt.status === 'failed'
              ? 'fail'
              : attempt.status === 'completed'
                ? 'pass'
                : '';
          return (
            <button
              key={attempt.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`attempt-tab ${tone} ${active ? 'active' : ''}`}
              title={attempt.error || attempt.summary || attempt.label}
              onClick={() => {
                setSelectedAgentId(attempt.id);
                const dagNode = (activeDag?.nodes ?? []).find(
                  (n) => n.id === attempt.id || n.agentId === attempt.id,
                );
                setSelectedNodeId(dagNode?.id ?? attempt.id);
                setDetailTab('stream');
                setMidView('swarm');
              }}
            >
              {attempt.label}
            </button>
          );
        })}
      </div>
    );
  };

  /**
   * v1.3.0：子 Agent 详情顶部「输入 / 输出 / 诊断」结构化概览区（在事件流筛选条上方）：
   * - 失败原因置顶红色诊断卡（根因分类 + 真实错误 + 处置按钮）；
   * - 上游指令（输入）agent.userPrompt：紧凑 2~3 行预览，可展开 / 「⤢ 弹窗阅读」；
   * - 最终结论 / 审核意见（输出）agent.summary：审核节点高亮 审核通过 / 审核打回 + reviewReason；
   * - 整区支持折叠，点击弹窗打开居中只读 TextViewerModal。
   */
  const renderAgentOverview = () => {
    if (!detailAgent) return null;
    const agentExt = detailAgent as AgentRunWithV110;
    const nodeExt =
      selectedDagNode?.kind === 'agent'
        ? (selectedDagNode as DagNodeWithV110)
        : undefined;
    const userPrompt = (detailAgent.userPrompt ?? '').trim();
    const summary = (detailAgent.summary ?? '').trim();
    const reviewVerdict = nodeExt?.reviewVerdict ?? agentExt.reviewVerdict;
    const reviewReason = deriveReviewReason({
      reviewReason: nodeExt?.reviewReason ?? agentExt.reviewReason,
      summary,
      reviewVerdict,
    });
    const diagnosis =
      detailAgent.failureDiagnosis ?? selectedDagNode?.failureDiagnosis;
    const errorText = (detailAgent.error ?? '').trim();
    const hasFailure = Boolean(diagnosis || errorText);
    const hasOutput = Boolean(summary || reviewReason || reviewVerdict);
    if (!hasFailure && !userPrompt && !hasOutput) return null;
    const inputOpen = Boolean(overviewOpen.input);
    const outputOpen = Boolean(overviewOpen.output);
    const verdictLabel =
      reviewVerdict === 'pass'
        ? '审核通过'
        : reviewVerdict === 'reject'
          ? '审核打回'
          : '';
    const outputText =
      summary ||
      (reviewReason ? `${verdictLabel}：${reviewReason}` : '') ||
      verdictLabel;
    return (
      <section
        className={`agent-overview-card ${overviewCollapsed ? 'collapsed' : ''}`}
        aria-label="输入 / 输出 / 诊断"
      >
        <div className="agent-overview-head">
          <strong className="agent-overview-title">输入 / 输出 / 诊断</strong>
          {reviewVerdict && (
            <span
              className={`verdict-badge ${
                reviewVerdict === 'pass'
                  ? 'verdict-badge-pass'
                  : 'verdict-badge-reject'
              }`}
            >
              {verdictLabel}
            </span>
          )}
          <span className="spacer" />
          <button
            type="button"
            className="overview-btn"
            onClick={() => setOverviewCollapsed((v) => !v)}
            title={overviewCollapsed ? '展开结构化概览' : '折叠结构化概览'}
          >
            {overviewCollapsed ? '▾ 展开' : '▴ 折叠'}
          </button>
        </div>
        {!overviewCollapsed && (
          <div className="agent-overview-body">
            {hasFailure && (
              <div className="overview-failure-card" role="alert">
                <div className="overview-failure-head">
                  <span className="fail-diag-cat danger">
                    {errorCategoryLabel(
                      diagnosis?.category ?? detailAgent.errorCategory,
                    )}
                  </span>
                  <strong
                    className="overview-failure-title"
                    title={diagnosis?.title ?? errorText}
                  >
                    {diagnosis?.title ||
                      (errorText ? firstLine(errorText) : '子 Agent 执行失败')}
                  </strong>
                  {diagnosis?.recoverable !== undefined && (
                    <span
                      className={`badge ${
                        diagnosis.recoverable ? 'cheap' : 'over'
                      }`}
                    >
                      {diagnosis.recoverable ? '可自愈' : '不可自愈'}
                    </span>
                  )}
                  {detailAgent.exitCode !== undefined && (
                    <span className="fail-diag-exit">
                      exit {detailAgent.exitCode}
                    </span>
                  )}
                </div>
                <pre className="overview-failure-detail">
                  {diagnosis?.detail || errorText || '未捕获到更多错误详情'}
                </pre>
                {selectedDagNode && !replayReadOnly && (
                  <div className="overview-failure-actions">
                    {renderRetryButtons(selectedDagNode, detailAgent)}
                  </div>
                )}
              </div>
            )}
            {userPrompt && (
              <div className="overview-block">
                <div className="overview-block-head">
                  <span className="overview-block-tag input">
                    上游指令（输入）
                  </span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="overview-btn"
                    onClick={() =>
                      setOverviewOpen((v) => ({ ...v, input: !v.input }))
                    }
                    title="展开 / 收起输入指令"
                  >
                    {inputOpen ? '收起' : '展开'}
                  </button>
                  <button
                    type="button"
                    className="overview-btn"
                    onClick={() =>
                      openTextViewer(
                        `${
                          detailAgentDisplayName || detailAgent.roleLabel
                        } · 上游指令（输入）`,
                        userPrompt,
                        { markdown: true },
                      )
                    }
                    title="弹窗阅读完整输入指令"
                  >
                    ⤢ 弹窗阅读
                  </button>
                </div>
                <div
                  className={`overview-block-text ${
                    inputOpen ? 'expanded' : 'collapsed'
                  }`}
                  onClick={() =>
                    setOverviewOpen((v) => ({ ...v, input: !v.input }))
                  }
                  title={inputOpen ? '点击收起' : '点击展开完整上游指令'}
                >
                  {userPrompt}
                </div>
              </div>
            )}
            {hasOutput && (
              <div className="overview-block">
                <div className="overview-block-head">
                  <span className="overview-block-tag output">
                    最终结论 / 审核意见（输出）
                  </span>
                  {reviewVerdict && (
                    <span
                      className={`verdict-badge ${
                        reviewVerdict === 'pass'
                          ? 'verdict-badge-pass'
                          : 'verdict-badge-reject'
                      }`}
                    >
                      {verdictLabel}
                    </span>
                  )}
                  <span className="spacer" />
                  <button
                    type="button"
                    className="overview-btn"
                    onClick={() =>
                      setOverviewOpen((v) => ({ ...v, output: !v.output }))
                    }
                    title="展开 / 收起最终结论"
                  >
                    {outputOpen ? '收起' : '展开'}
                  </button>
                  <button
                    type="button"
                    className="overview-btn"
                    onClick={() =>
                      openTextViewer(
                        `${
                          detailAgentDisplayName || detailAgent.roleLabel
                        } · 最终结论 / 审核意见（输出）`,
                        outputText,
                        { markdown: true },
                      )
                    }
                    title="弹窗阅读完整最终结论"
                  >
                    ⤢ 弹窗阅读
                  </button>
                </div>
                {reviewVerdict && reviewReason && (
                  <div
                    className={`overview-review-reason ${reviewVerdict}`}
                    title={reviewReason}
                  >
                    审核意见：{reviewReason}
                  </div>
                )}
                <div
                  className={`overview-block-text ${
                    outputOpen ? 'expanded' : 'collapsed'
                  }`}
                  onClick={() =>
                    setOverviewOpen((v) => ({ ...v, output: !v.output }))
                  }
                  title={outputOpen ? '点击收起' : '点击展开完整最终结论'}
                >
                  {outputText}
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    );
  };

  /**
   * v1.3.0 门禁节点专属详情：
   * 直接展示命令 / 退出码 / 耗时 / 检查目标 Agent 列表 + 完整输出日志块（失败红色边框），
   * 同一门禁多次执行时按 gateHistory 聚合分 Tab（第 1 次 (失败) | 第 2 次 (通过)），彻底替换无用占位。
   */
  const renderGateDetailPane = () => {
    const node = selectedDagNode;
    if (!node) return null;
    const nodeExt = node as DagNodeWithV110;
    const meta = node.meta ?? {};
    const gateCommand = String(nodeExt.gateCommand ?? meta.command ?? '').trim();
    const gateId = typeof meta.gateId === 'string' ? meta.gateId : '';
    const matchingGates = (activePipeline?.gates ?? []).filter(
      (g) =>
        (gateId && g.id === gateId) ||
        (gateCommand && g.command.trim() === gateCommand),
    );
    const gateName =
      matchingGates.find((g) => typeof g.name === 'string' && g.name.trim())
        ?.name ?? '';
    const attempts = groupGateAttempts(
      activePipeline,
      gateName || gateCommand
        ? {
            ...(gateName ? { name: gateName } : {}),
            ...(gateCommand ? { command: gateCommand } : {}),
          }
        : gateId
          ? { id: gateId }
          : {},
    );
    const metaPassed = meta.passed;
    const gatePassed =
      typeof nodeExt.gatePassed === 'boolean'
        ? nodeExt.gatePassed
        : metaPassed !== undefined
          ? Boolean(metaPassed)
          : normalizeNodeStatus(nodeExt.canonicalStatus ?? node.status) ===
            'completed';
    const fallbackExitCode =
      nodeExt.gateExitCode ??
      (typeof meta.exitCode === 'number' ? meta.exitCode : 0);
    const fallbackDurationMs =
      nodeExt.gateDurationMs ??
      (typeof meta.durationMs === 'number'
        ? meta.durationMs
        : node.durationMs ?? 0);
    const fallbackAttempt: GateAttemptTab = {
      index: 1,
      id: gateId || node.id,
      ...(gateName ? { name: gateName } : {}),
      command: gateCommand,
      passed: gatePassed,
      exitCode: fallbackExitCode,
      durationMs: fallbackDurationMs,
      outputTail: nodeExt.gateOutputTail ?? '',
      targetAgentIds: Array.isArray(nodeExt.gateTargetAgentIds)
        ? nodeExt.gateTargetAgentIds
        : [],
      ts: node.createdAt ?? '',
      statusLabel: gatePassed ? '通过' : '失败',
      label: `第 1 次 (${gatePassed ? '通过' : '失败'})`,
    };
    const list = attempts.length > 0 ? attempts : [fallbackAttempt];
    const selected =
      list.find((a) => `${a.id}#${a.index}` === gateAttemptKey) ??
      list[list.length - 1]!;
    const selectedGateKind = resolveGateKind({
      gateKind:
        selected.kind ?? nodeExt.gateKind ?? node.meta?.gateKind,
      kind: node.meta?.kind,
      name: selected.name ?? gateName,
      command: selected.command || gateCommand,
      title: node.title,
    });
    const selectedGateKindMeta = GATE_KIND_META[selectedGateKind];
    const targetAgents = selected.targetAgentIds
      .map((id) => pipelineAgents.find((a) => a.id === id))
      .filter((a): a is AgentRunRecord => Boolean(a));

    return (
      <div className="stream-pane gate-detail-pane">
        {renderSelectedNodeCard()}
        <div className="gate-detail-wrap">
          {list.length >= 2 && (
            <div
              className="attempt-tabs gate-attempt-tabs"
              role="tablist"
              aria-label="同名门禁历次执行"
            >
              {list.map((attempt) => {
                const key = `${attempt.id}#${attempt.index}`;
                const active = key === `${selected.id}#${selected.index}`;
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`attempt-tab ${
                      attempt.passed ? 'pass' : 'fail'
                    } ${active ? 'active' : ''}`}
                    title={`${attempt.command} · exit ${attempt.exitCode} · ${formatGateDurationMs(attempt.durationMs)}${attempt.ts ? ` · ${attempt.ts}` : ''}`}
                    onClick={() => setGateAttemptKey(key)}
                  >
                    {attempt.label}
                  </button>
                );
              })}
            </div>
          )}
          <div className="gate-detail-card">
            <div className="gate-detail-row">
              <span className="gate-detail-key">门禁命令</span>
              <code className="gate-detail-command" title={selected.command}>
                {selected.command || '（无命令记录）'}
              </code>
            </div>
            <div className="gate-detail-grid">
              <div className="gate-detail-metric">
                <span>门禁层级</span>
                <span
                  className={`gate-kind-badge gate-kind-${selectedGateKind}`}
                  title={`${selectedGateKindMeta.label}：${selectedGateKindMeta.description}`}
                >
                  {selectedGateKindMeta.label}
                </span>
              </div>
              <div className="gate-detail-metric">
                <span>结论</span>
                <strong className={selected.passed ? 'ok' : 'bad'}>
                  {selected.passed ? '门禁通过' : '门禁失败'}
                </strong>
              </div>
              <div className="gate-detail-metric">
                <span>退出码</span>
                <strong>{selected.exitCode}</strong>
              </div>
              <div className="gate-detail-metric">
                <span>耗时</span>
                <strong>{formatGateDurationMs(selected.durationMs)}</strong>
              </div>
              {selected.name && (
                <div className="gate-detail-metric">
                  <span>门禁名</span>
                  <strong title={selected.name}>{selected.name}</strong>
                </div>
              )}
            </div>
            {selected.targetAgentIds.length > 0 && (
              <div className="gate-detail-targets">
                <span className="gate-detail-key">检查目标 Agent</span>
                <div className="gate-target-list">
                  {selected.targetAgentIds.map((id) => {
                    const matched = pipelineAgents.find((a) => a.id === id);
                    const label = matched
                      ? formatAgentDisplayName({
                          displayName: (matched as AgentRunWithV110).displayName,
                          roleLabel: matched.roleLabel,
                          archetype: matched.archetype,
                          isInternalBoss: (matched as AgentRunWithV110)
                            .isInternalBoss,
                          id: matched.id,
                        })
                      : id;
                    return (
                      <button
                        key={id}
                        type="button"
                        className="gate-target-chip"
                        disabled={!matched}
                        title={matched ? `点击直达 ${label}` : id}
                        onClick={() => {
                          if (!matched) return;
                          setSelectedAgentId(matched.id);
                          const targetDagNode = (activeDag?.nodes ?? []).find(
                            (n) =>
                              n.id === matched.id || n.agentId === matched.id,
                          );
                          setSelectedNodeId(targetDagNode?.id ?? matched.id);
                          setDetailTab('stream');
                          setMidView('swarm');
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                {targetAgents.length > 0 && (
                  <span className="gate-target-count">
                    共 {selected.targetAgentIds.length} 个检查目标
                  </span>
                )}
              </div>
            )}
            <div className="gate-output-head">
              <span className="gate-output-title">
                门禁输出日志（完整失败原因）
              </span>
              <span className="spacer" />
              <button
                type="button"
                className="overview-btn"
                onClick={() =>
                  openTextViewer(
                    `门禁输出 · ${
                      selected.name || selected.command || '0-Token 门禁'
                    }`,
                    selected.outputTail || '（本次门禁无输出日志）',
                    { mono: true },
                  )
                }
                title="弹窗阅读完整门禁输出"
              >
                ⤢ 弹窗阅读
              </button>
              <button
                type="button"
                className="overview-btn"
                onClick={() =>
                  copyText(
                    selected.outputTail || '',
                    '已复制门禁输出到剪贴板',
                  )
                }
                title="一键复制完整门禁输出"
              >
                复制
              </button>
            </div>
            <pre
              className={`gate-output-block ${
                selected.passed ? 'pass' : 'fail'
              }`}
            >
              {selected.outputTail || '（本次门禁无输出日志）'}
            </pre>
          </div>
          <div className="gate-detail-hint">
            当前节点为 0-Token 确定性门禁，没有子 Agent 工具日志流；上方展示真实命令、退出码、耗时与完整失败输出。
          </div>
        </div>
      </div>
    );
  };

  /**
   * v1.3.0 待激活内部主 Agent（internal_boss 且 isVirtual=true）详情：
   * 聚合本流水线所有子 Agent，展示清晰的「调度指令清单」：
   * 拟人名、阶段、当前状态、发给该子 Agent 的任务指令首行，点击直达或弹窗阅读完整指令。
   */
  const renderVirtualBossDispatchPanel = () => {
    if (!selectedIsVirtualBoss) return null;
    const dispatched = pipelineAgents.filter(
      (a) => (a as AgentRunWithV110).isInternalBoss !== true,
    );
    return (
      <section className="boss-dispatch-panel" aria-label="调度指令清单">
        <div className="boss-dispatch-head">
          <strong>调度指令清单</strong>
          <span className="boss-dispatch-count">
            {dispatched.length} 个子 Agent
          </span>
        </div>
        {dispatched.length === 0 ? (
          <div className="panel-empty">
            项目经理-Max 尚未派发任何子 Agent；派发后会在此列出每条调度指令与目标。
          </div>
        ) : (
          <div className="boss-dispatch-list">
            {dispatched.map((agent) => {
              const ext = agent as AgentRunWithV110;
              const displayName = formatAgentDisplayName({
                displayName: ext.displayName,
                roleLabel: agent.roleLabel,
                archetype: agent.archetype,
                isInternalBoss: ext.isInternalBoss,
                id: agent.id,
              });
              const instruction = (agent.userPrompt ?? '').trim();
              const dagNode = (activeDag?.nodes ?? []).find(
                (n) => n.id === agent.id || n.agentId === agent.id,
              );
              const canonical = normalizeNodeStatus(agent.status);
              return (
                <div key={agent.id} className="boss-dispatch-item">
                  <button
                    type="button"
                    className="boss-dispatch-main"
                    title={`点击直达 ${displayName} 详情`}
                    onClick={() => {
                      setSelectedAgentId(agent.id);
                      setSelectedNodeId(dagNode?.id ?? agent.id);
                      setDetailTab('stream');
                      setMidView('swarm');
                    }}
                  >
                    <span
                      className={`dot ${agentStatusDotClass(agent.status)}`}
                      aria-hidden="true"
                    />
                    <span className="boss-dispatch-name">{displayName}</span>
                    <span className="boss-dispatch-phase">
                      {phaseLabel(agent.phase)}
                    </span>
                    <span className={`badge status-${canonical}`}>
                      {statusLabel(agent.status)}
                    </span>
                  </button>
                  <div className="boss-dispatch-cmd">
                    <span
                      className="boss-dispatch-cmd-text"
                      title={instruction}
                    >
                      {firstLine(instruction) || '（未记录派发指令）'}
                    </span>
                    {instruction && (
                      <button
                        type="button"
                        className="overview-btn"
                        onClick={() =>
                          openTextViewer(
                            `调度指令 · ${displayName}`,
                            instruction,
                            { markdown: true },
                          )
                        }
                        title="弹窗阅读完整调度指令"
                      >
                        ⤢ 弹窗阅读
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  };

  /**
   * v1.1.0 外部主节点专属概览面板：
   * 选中 external_host 时只展示主会话概览卡片 + 快速切换到本流水线的状态 / 测评标签，
   * 绝不把其他子 Agent 的工具日志流与输入框错贴在外部主卡片下面；
   * v1.3.0：移除混入其他历史的外部会话 Tab，统一改跳 AgentSidecar 总控。
   */
  const renderExternalHostPane = () => {
    return (
      <div className="stream-pane external-host-pane">
        {renderSelectedNodeCard()}
        <div className="host-quick-actions">
          <span className="spacer" />
          <button
            type="button"
            onClick={() => {
              setGlobalLaunchTab(undefined);
              viewModeRef.current = 'global';
              setViewMode('global');
              if (capsRef.current.mode === 'http') syncUrlPipelineParam(undefined);
            }}
            title="打开 AgentSidecar 总控（查看全部会话与历史，绝不混入当前流水线）"
          >
            ⚙ 打开总控 →
          </button>
          <button
            type="button"
            className={detailTab === 'status' ? 'active' : ''}
            onClick={() => setDetailTab('status')}
            title="查看主模型 vs AgentSidecar 消耗账单与工作区改动"
          >
            状态与改动
          </button>
          <button
            type="button"
            className={detailTab === 'eval' ? 'active' : ''}
            onClick={() => setDetailTab('eval')}
            title="查看链路追踪 Span 与 0-Token 测评报告"
          >
            链路测评
          </button>
        </div>
      </div>
    );
  };

  /** 节点日志面板：实时事件流 + 滚底按钮 + 底部直聊输入框（仅普通子 Agent / 内部主 Agent 节点） */
  const renderStreamPane = () => {
    if (selectedDagNode?.kind === 'external_host') {
      return renderExternalHostPane();
    }
    if (selectedDagNode?.kind === 'gate') {
      // v1.3.0：门禁节点直接渲染完整命令 / 退出码 / 耗时 / 目标 Agent / 输出日志与历次执行 Tab
      return renderGateDetailPane();
    }
    if (
      selectedDagNode &&
      selectedDagNode.kind !== 'agent' &&
      selectedDagNode.kind !== 'internal_boss' &&
      !selectedDagNode.agentId
    ) {
      return (
        <div className="stream-pane node-card-only-pane">
          {renderSelectedNodeCard()}
          <div className="empty-state">
            当前节点没有子 Agent 工具日志流；点击普通子 Agent 或项目经理-Max 节点可查看日志与对话输入框。
          </div>
        </div>
      );
    }
    return (
    <div className="stream-pane">
      {renderRetryAttemptTabs()}
      {renderSelectedNodeCard()}
      {selectedIsVirtualBoss && renderVirtualBossDispatchPanel()}
      {renderAgentOverview()}
      {/* v1.1.0：内部主 Agent 已有运行记录时，在同一右侧详情内无缝内嵌派单 / 终审推送能力（不再有割裂特权栏） */}
      {selectedIsInternalBoss && internalBossAgent && (
        <div className="boss-embed-wrap">
          {renderBossDrawer({ embedded: true, actionsOnly: true })}
        </div>
      )}
      {/* 执行过程（对话 / 工具调用 / 修改文件）：默认折叠，点击一键展开 */}
      <div className={`process-log-bar ${processLogOpen ? 'open' : ''}`}>
        <button
          type="button"
          className="process-log-toggle"
          aria-expanded={processLogOpen}
          onClick={() => setProcessLogOpen((prev) => !prev)}
        >
          <span className="process-log-arrow">{processLogOpen ? '▾' : '▸'}</span>
          <span className="process-log-title">执行过程</span>
          <span className="process-log-meta">
            对话 · 工具调用 · 修改文件 · 共 {agentEvents.length} 条
          </span>
          <span className="spacer" />
          <span className="process-log-action">
            {processLogOpen ? '收起过程' : '展开过程'}
          </span>
        </button>
      </div>

      {processLogOpen && (
        <>
          {/* 事件视图过滤胶囊 */}
          <div className="stream-toolbar">
            <div className="filter-pills" role="tablist" aria-label="事件视图过滤">
              {EVENT_FILTERS.map(([key, label]) => (
                <button
                  key={key}
                  className={`pill ${eventFilter === key ? 'active' : ''}`}
                  onClick={() => setEventFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="spacer" />
            <span className="stream-count">{filteredEvents.length} 条</span>
          </div>

          <div className="stream-wrap">
            <div
              className="scroll-body stream-body"
              ref={streamScrollRef}
              onScroll={handleStreamScroll}
            >
              {!detailAgent ? (
                <div className="empty-state">
                  点击流程图任意子 Agent 或项目经理-Max 节点即可实时阅读它的思考、工具调用与汇报，并直接对话。
                </div>
              ) : agentEvents.length === 0 ? (
                <div className="empty-state">等待事件流到达...</div>
              ) : filteredEvents.length === 0 ? (
                <div className="empty-state">
                  当前筛选下暂无事件，可切回「全部」查看。
                </div>
              ) : (
                filteredEvents.map((ev) => renderEvent(ev))
              )}
            </div>

            {/* 用户上翻查看历史时展示的悬浮回底按钮（贴随 .stream-wrap 底部，绝不压住 .composer） */}
            {showJumpBottom && (
              <button
                type="button"
                className="jump-bottom-btn"
                onClick={pinStreamToBottom}
                title="回到底部并恢复自动跟随"
              >
                ↓ 回到底部
              </button>
            )}
          </div>
        </>
      )}

      {/* 统一真人对话输入框（不打断主 AI，0 主模型 Token）；按节点/角色权限与只读态参数化禁用 */}
      {chatGate.disabled ? (
        <div className="composer">
          <div className="composer-hint">
            {chatGate.reason}
            {replayReadOnly ? (
              <>
                ；不能发送消息或控制子 Agent；
                {replay?.origin === 'global'
                  ? '点击顶部「返回全部流水线」回到 AgentSidecar 总控。'
                  : '点击顶部「返回本会话」回到当前会话。'}
              </>
            ) : (
              '（可在「总控 → 拼法与角色」中开启「允许人工直聊」）'
            )}
          </div>
        </div>
      ) : (
        <div className="composer">
          {detailAgent?.executionMode === 'host-delegated' && (
            <div className="composer-hint">
              此角色由主对话托管，请点右上角『复制到主 Agent』在主对话继续沟通
            </div>
          )}
          <div className="composer-box">
            <textarea
              placeholder={
                detailAgent
                  ? `直接和 ${detailAgentDisplayName || detailAgent.roleLabel} 对话（不打断主 AI，0 主模型 Token）...`
                  : '点击普通子 Agent 或项目经理-Max 节点后即可直接对话'
              }
              value={messageText}
              disabled={!detailAgent || busy}
              onChange={(e) => setMessageText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  handleSend('steer', detailAgent);
                }
              }}
            />
            <div className="composer-bar">
              <span className="composer-kbd">Ctrl+Enter 发送 · steer / followup / 打断续跑</span>
              <span className="spacer" />
              <button
                className="primary"
                disabled={!detailAgent || !messageText.trim() || busy}
                title="steer：实时排队引导当前子 Agent 执行（不打断主 AI）"
                onClick={() => handleSend('steer', detailAgent)}
              >
                排队发送
              </button>
              <button
                className="ghost"
                disabled={!detailAgent || !messageText.trim() || busy}
                title="followup：等当前轮次结束后按顺序发送"
                onClick={() => handleSend('followup', detailAgent)}
              >
                结束后发送
              </button>
              <button
                className="warn"
                disabled={!detailAgent || !messageText.trim() || busy}
                title="interrupt_and_resume：打断当前轮次并带新指令续跑"
                onClick={() => handleSend('interrupt_and_resume', detailAgent)}
              >
                打断并续跑
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    );
  };

  /** 内部主 Agent 对话室：仅只读详情 / 跨会话只读时锁定只读，独立 Web 可交互工作台可直聊 */
  const renderBossDrawer = (
    opts: { embedded?: boolean; actionsOnly?: boolean } = {},
  ) => (
    <BossChatDrawer
      pipeline={activePipeline}
      boss={activeBoss}
      roles={snap?.roles ?? []}
      defaultCwd={activePipeline?.cwd || quickCwd || defaultQuickCwd}
      conversationId={scopedConvId ?? snap?.scopedConversationId}
      readOnly={replayReadOnly}
      transport={transport}
      onBossUpdated={handleBossUpdated}
      onOpenSwarm={() => {
        setMidView('swarm');
        setDetailTab('stream');
        exitDetailExpanded();
      }}
      onSyncHostReview={() =>
        syncBossReviewToHost(activePipeline?.id ?? snap?.boss?.pipelineId)
      }
      notify={notify}
      embedded={opts.embedded}
      actionsOnly={opts.actionsOnly}
    />
  );

  /** v1.2.0：待激活内部主 Agent（尚未创建真实 Boss 运行记录）——统一右侧详情位内直接对话激活真实 项目经理-Max */
  const renderBossReadyPane = () => (
    <div className="stream-pane boss-detail-pane">
      {renderSelectedNodeCard()}
      {renderVirtualBossDispatchPanel()}
      <div className="boss-ready-card">
        <div className="boss-ready-title">
          {selectedIsVirtualBoss
            ? '🤖 项目经理-Max · 0 Token · 待激活'
            : '🤖 项目经理-Max 就绪态'}
        </div>
        <div className="boss-ready-desc">
          {selectedIsVirtualBoss
            ? '当前由外部主直接委派，0 额外 Token；直接在下方统一对话输入框发送消息即可一键激活真实 项目经理-Max 接管协调，谈妥后一键派单执行 → 0-Token 门禁 → 独立审核（0 宿主 Token）。'
            : '尚未创建独立的运行记录：直接在下方统一对话输入框发送消息即可（调用原有 chatWithBoss 创建 / 启动项目经理-Max），谈妥后一键派单执行 → 0-Token 门禁 → 独立审核（0 宿主 Token）。'}
        </div>
      </div>
      <div className="boss-embed-wrap">{renderBossDrawer({ embedded: true })}</div>
    </div>
  );

  /**
   * 动态 DAG 流程图（宽窄屏共用，永不整页跳转）：
   * 点击任意节点只更新同页详情区（宽屏右栏 / 窄屏下半区），绝不切走列表与流程图。
   */
  const renderSwarmFlow = () => (
    <SwarmFlowView
      pipeline={activePipeline}
      dag={activeDag}
      agents={pipelineAgents}
      events={pipelineEvents}
      ratio={snap?.ratio}
      selectedNodeId={selectedDagNode?.id}
      activeAgentId={detailAgent?.id}
      boss={activeBoss}
      hubActive={midView === 'boss' || selectedIsInternalBoss}
      readOnly={replayReadOnly}
      density={dagDensity}
      onDensityChange={(next) => {
        setDagDensity(next);
        notify(
          next === 'minimal'
            ? '画布节点密度：极简'
            : next === 'detail'
              ? '画布节点密度：详细'
              : '画布节点密度：标准',
        );
      }}
      flowExpanded={flowExpanded}
      onToggleFlowExpand={toggleFlowExpanded}
      retryBusyKey={retryBusyKey}
      onOpenBoss={openBossView}
      onSelectHub={openBossView}
      onSelectAgent={(agentId) => {
        ensureDetailVisible();
        setSelectedAgentId(agentId);
        setSelectedNodeId(agentId);
        setDetailTab('stream');
        setMidView('swarm');
        exitDetailExpanded();
      }}
      onSelectNode={(node) => {
        handleSelectDagNode(node);
        setDetailTab('stream');
        setMidView('swarm');
        exitDetailExpanded();
      }}
      onNodeDoubleClick={(node) => {
        // v1.4.0：全屏图谱双击节点 → 原地弹出悬浮详情抽屉（复用完整节点详情，关闭后继续全屏浏览）
        handleSelectDagNode(node);
        setDetailTab('stream');
        setMidView('swarm');
        setFloatDetailOpen(true);
      }}
      onRetryNode={(node, retryMode) => {
        void handleRetryDagNode(node, retryMode);
      }}
      workflowPlanStrip={
        <WorkflowPlanStrip pipeline={activePipeline} agents={pipelineAgents} />
      }
    />
  );

  /** 当前选中节点身份条（宽屏右栏头部 / 窄面板详情头部 / 全屏详情共用） */
  const renderDetailIdentity = () => {
    if (selectedDagNode && selectedDagNode.kind !== 'agent') {
      const nodeExt = selectedDagNode as DagNodeWithV110;
      const isVirtualBossIdentity =
        selectedDagNode.kind === 'internal_boss' && nodeExt.isVirtual === true;
      const identityTitle =
        selectedDagNode.kind === 'internal_boss'
          ? formatAgentDisplayName({
              displayName: nodeExt.displayName,
              isInternalBoss: true,
              kind: selectedDagNode.kind,
              isVirtual: isVirtualBossIdentity,
              title: selectedDagNode.title,
              id: selectedDagNode.id,
            })
          : selectedDagNode.kind === 'external_host'
            ? formatExternalHostLabel({
                label: nodeExt.displayName ?? selectedDagNode.title,
                hostConversationTitle:
                  activePipeline?.hostConversationTitle ?? undefined,
                title: selectedDagNode.title,
                hostKind: String(
                  selectedDagNode.meta?.hostKind ??
                    nodeExt.harness ??
                    activePipeline?.hostKind ??
                    '',
                ),
              }).sessionName
            : selectedDagNode.kind === 'gate'
              ? formatGateCommandLabel(
                  String(
                    nodeExt.gateCommand ??
                      selectedDagNode.meta?.command ??
                      selectedDagNode.title ??
                      '',
                  ),
                ) || selectedDagNode.title
              : selectedDagNode.title;
      const selectedCanonicalStatus = normalizeNodeStatus(
        nodeExt.canonicalStatus ?? selectedDagNode.status,
      );
      const rawIdentitySubtitle =
        selectedDagNode.kind === 'external_host'
          ? cleanExternalHostSubtitle(selectedDagNode.subtitle)
          : selectedDagNode.kind === 'gate'
            ? stripGateDurationNoise(selectedDagNode.subtitle)
            : isVirtualBossIdentity
              ? '当前由外部主直接委派，发送消息即可激活项目经理-Max 接管协调'
              : selectedDagNode.subtitle;
      // 副标题严格去重：与身份标题重复的副标题不再二次渲染
      const identitySubtitle = dedupeDisplaySubtitle(rawIdentitySubtitle, [
        identityTitle,
        selectedDagNode.kind === 'internal_boss' ? '项目经理' : '',
        selectedDagNode.kind === 'internal_boss' ? '内部主 Agent' : '',
        selectedDagNode.kind === 'gate' ? '门禁通过' : '',
        selectedDagNode.kind === 'gate' ? '门禁失败' : '',
        selectedDagNode.kind === 'gate' ? '通过' : '',
        selectedDagNode.kind === 'gate' ? '失败' : '',
        selectedDagNode.kind === 'gate'
          ? GATE_KIND_META[resolveGateKindForNode(selectedDagNode)].label
          : '',
      ]);
      const gateVerdictPassed =
        selectedDagNode.kind === 'gate'
          ? typeof nodeExt.gatePassed === 'boolean'
            ? nodeExt.gatePassed
            : selectedDagNode.meta?.passed !== undefined
              ? Boolean(selectedDagNode.meta.passed)
              : selectedCanonicalStatus === 'completed'
          : undefined;
      const gateIdentityKind =
        selectedDagNode.kind === 'gate'
          ? resolveGateKindForNode(selectedDagNode)
          : undefined;
      const gateIdentityMeta = gateIdentityKind
        ? GATE_KIND_META[gateIdentityKind]
        : undefined;
      return (
        <>
          {gateIdentityKind && gateIdentityMeta ? (
            <span
              className={`badge gate-kind-badge gate-kind-${gateIdentityKind}`}
              title={`${gateIdentityMeta.label}：${gateIdentityMeta.description}`}
            >
              {gateIdentityMeta.label}
            </span>
          ) : (
            <span className="badge">
              {selectedDagNode.kind === 'internal_boss'
                ? '项目经理'
                : selectedDagNode.kind === 'external_host'
                  ? '外部宿主'
                  : '子 Agent'}
            </span>
          )}
          <strong className="split-detail-role" title={identityTitle}>
            {identityTitle}
          </strong>
          <span className={`badge status-${selectedCanonicalStatus}`}>
            {CANONICAL_STATUS_META[selectedCanonicalStatus].label}
          </span>
          {selectedDagNode.kind === 'gate' && gateVerdictPassed !== undefined && (
            <span
              className={`verdict-badge ${
                gateVerdictPassed ? 'verdict-badge-pass' : 'verdict-badge-reject'
              }`}
            >
              {gateVerdictPassed ? '门禁通过' : '门禁失败'}
            </span>
          )}
          {nodeExt.reportedTo && (
            <span className="verdict-badge verdict-badge-reported">
              {selectedDagNode.kind === 'internal_boss' &&
              nodeExt.reportedTo === 'external_host'
                ? '已汇报外部主'
                : '已汇报主控'}
            </span>
          )}
          {identitySubtitle && (
            <span
              className="split-detail-meta"
              title={identitySubtitle}
            >
              {identitySubtitle}
            </span>
          )}
          <span className="spacer" />
        </>
      );
    }
    if (activeAgent) {
      const activeCanonicalStatus = normalizeNodeStatus(activeAgent.status);
      const activeAgentNodeExt =
        selectedDagNode?.kind === 'agent'
          ? (selectedDagNode as DagNodeWithV110)
          : undefined;
      // v1.2.0：审核 agent 的进程状态与业务结论严格分离
      const activeReviewVerdict =
        activeAgentNodeExt?.reviewVerdict ?? activeAgentExt?.reviewVerdict;
      const activeReportedTo = activeAgentNodeExt?.reportedTo;
      // v1.3.0：详情头部同步展示审核通过 / 打回原因（无显式 reviewReason 时从 summary 兜底提取）
      const activeReviewReason = deriveReviewReason({
        reviewReason:
          activeAgentNodeExt?.reviewReason ?? activeAgentExt?.reviewReason,
        summary: activeAgent.summary,
        reviewVerdict: activeReviewVerdict,
      });
      return (
        <>
          <span className={`dot ${agentStatusDotClass(activeAgent.status)}`} />
          <strong className="split-detail-role" title={activeAgentDisplayName}>
            {activeAgentDisplayName}
          </strong>
          <span className={`badge status-${activeCanonicalStatus}`}>
            {CANONICAL_STATUS_META[activeCanonicalStatus].label}
          </span>
          {activeReviewVerdict === 'pass' && (
            <span className="verdict-badge verdict-badge-pass">审核通过</span>
          )}
          {activeReviewVerdict === 'reject' && (
            <span className="verdict-badge verdict-badge-reject">审核打回</span>
          )}
          {activeReportedTo && (
            <span className="verdict-badge verdict-badge-reported">已汇报主控</span>
          )}
          {activeReviewReason && activeReviewVerdict && (
            <span
              className={`split-detail-meta detail-review-reason ${
                activeReviewVerdict === 'reject' ? 'reject' : 'pass'
              }`}
              title={activeReviewReason}
            >
              {activeReviewReason}
            </span>
          )}
          <span className="badge" title={activeAgentModelBadge}>
            {activeAgentModelBadge}
          </span>
          <span className="split-detail-meta">
            {phaseLabel(activeAgent.phase)} · {activeAgent.metrics.steps} 步 ·{' '}
            {formatTokens(
              activeAgent.metrics.inputTokens +
                activeAgent.metrics.outputTokens,
            )}{' '}
            tok
          </span>
          <span className="spacer" />
          {!replayReadOnly && (
            <>
              {activeAgent.status === 'running' ? (
                <button type="button" onClick={() => handleControl('pause')}>
                  暂停
                </button>
              ) : activeAgent.executionMode === 'local' &&
                activeAgent.status === 'paused' ? (
                <button type="button" onClick={() => handleControl('resume')}>
                  续跑
                </button>
              ) : null}
              <button
                type="button"
                title="把压缩摘要复制到主 Agent（粘贴到主对话继续处理）"
                onClick={handleSyncDigest}
              >
                复制到主 Agent
              </button>
            </>
          )}
        </>
      );
    }
    return (
      <span className="split-detail-meta">
        未选中子 Agent：点击流程图任意节点查看实时详情
      </span>
    );
  };

  /** 节点详情子页签：节点日志 / 状态与改动 / 链路测评（严格属于当前流水线） */
  const renderDetailTabs = () => (
    <div className="split-detail-tabs" role="tablist" aria-label="节点详情视图">
      {DETAIL_TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={detailTab === id}
          className={`tab-btn ${detailTab === id ? 'active' : ''}`}
          onClick={() => setDetailTab(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );

  const renderDetailContent = () => {
    if (detailTab === 'stream') {
      // 内部主 Agent 尚未创建独立运行记录：统一详情位展示就绪态 + 统一对话输入框
      if (selectedIsInternalBoss && !internalBossAgent) {
        return renderBossReadyPane();
      }
      return renderStreamPane();
    }
    return (
      <div className="scroll-body panel-body">
        {detailTab === 'status' ? renderStatusPanel() : renderTraceEvalPanel()}
      </div>
    );
  };

  /**
   * v1.1.0：极简紧凑节点列表（宽屏左侧可收起侧栏 / 窄面板上半区共用）：
   * - 外部主会话与内部主 Agent（项目经理-Max）排在最前；
   * - 其余子 Agent 按状态 / 创建时间排列，门禁 / 汇报 / 收口节点补在末尾；
   * - 点击任意项只在同页刷新详情区，绝不跳转全屏或整页替换。
   */
  const renderAgentRail = (compact = false, railStyle?: React.CSSProperties) => {
    const statusRank = (status: string): number => {
      switch (normalizeNodeStatus(status)) {
        case 'running':
          return 0;
        case 'waiting_host':
          return 1;
        case 'pending':
          return 2;
        case 'paused':
          return 3;
        case 'failed':
          return 4;
        default:
          return 5;
      }
    };
    const sortedAgents = [...pipelineAgents].sort((a, b) => {
      const diff = statusRank(a.status) - statusRank(b.status);
      if (diff !== 0) return diff;
      return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
    });
    const dagNodes = activeDag?.nodes ?? [];
    const hostNode = dagNodes.find((n) => n.kind === 'external_host');
    const hostNodeExt = hostNode as DagNodeWithV110 | undefined;
    const hostLabel = hostNode
      ? formatExternalHostLabel({
          label: hostNodeExt?.displayName ?? hostNode.title,
          hostConversationTitle: String(
            hostNode.meta?.hostConversationTitle ??
              activePipeline?.hostConversationTitle ??
              '',
          ),
          title: hostNode.title,
          hostKind: String(
            hostNode.meta?.hostKind ??
              hostNodeExt?.harness ??
              activePipeline?.hostKind ??
              '',
          ),
        })
      : undefined;
    const hostMetaTokens = hostNode?.meta?.hostTokens;
    const hostTokens = hostNode
      ? hostNode.tokens ??
        (typeof hostMetaTokens === 'number' ? hostMetaTokens : 0)
      : 0;
    const otherNodes = dagNodes.filter((n) => n.kind === 'gate');
    const bossNode = dagNodes.find((n) => n.kind === 'internal_boss');
    const bossNodeExt = bossNode as DagNodeWithV110 | undefined;
    const bossAgentExt = internalBossAgent as AgentRunWithV110 | undefined;
    const bossName = formatAgentDisplayName({
      displayName: bossNodeExt?.displayName ?? bossAgentExt?.displayName,
      isInternalBoss: true,
      kind: bossNode?.kind ?? 'internal_boss',
      isVirtual: bossNodeExt?.isVirtual,
      title: bossNode?.title,
      id: internalBossAgent?.id ?? bossNode?.id ?? 'boss:internal',
    });
    const bossStatus =
      internalBossAgent?.status ??
      (bossNode
        ? bossNode.status
        : activeBoss?.status === 'thinking'
          ? 'running'
          : activeBoss?.status === 'running_loop'
            ? 'running'
            : 'idle');
    const bossTokens = internalBossAgent
      ? (internalBossAgent.metrics?.inputTokens ?? 0) +
        (internalBossAgent.metrics?.outputTokens ?? 0)
      : bossNode?.tokens ?? 0;
    const bossModelMeta = formatAgentModelMeta({
      harness: bossNodeExt?.harness ?? bossAgentExt?.harness,
      actualModel: bossNodeExt?.actualModel ?? bossAgentExt?.actualModel,
      model: internalBossAgent?.model ?? bossNode?.model,
      adapter: internalBossAgent?.adapter,
    });
    // v1.2.0：待激活内部主 Agent 次行简洁显示「0 Token · 待激活」，真实态显示「状态 · Harness · actualModel」
    const bossVirtual = bossNodeExt?.isVirtual === true;
    /**
     * v2.2.1：直派两层模式（dag.nodes 中不存在 internal_boss 节点）不再硬插
     * 「项目经理-Max · 0 Token · 待激活」占位项：
     * - 存在 internal_boss 节点（三层模式）→ 如实展示；
     * - 或 Boss 已被真实激活（真实 Agent 记录 / 非 idle 的 Boss 会话 / 已有对话记录）→ 保留入口；
     * - 其余情况（无节点、无真实记录、空 Boss 会话）直接隐藏占位。
     */
    const bossHasConversation = Boolean(
      activeBoss && (activeBoss.messages?.length ?? 0) > 0,
    );
    const bossSessionActive =
      activeBoss !== undefined && activeBoss.status !== 'idle';
    const showBossRailItem = Boolean(
      bossNode || internalBossAgent || bossHasConversation || bossSessionActive,
    );
    return (
      <aside
        className={`agent-rail ${compact ? 'agent-rail-narrow' : ''}`}
        style={railStyle}
        aria-label="外部主会话、项目经理-Max 与子 Agent 节点列表"
      >
        <div className="agent-rail-head">
          <span className="agent-rail-title">节点列表</span>
          <button
            type="button"
            className="agent-rail-toggle"
            aria-expanded={true}
            title="收起左侧节点列表（0 像素占用，想打开直接点顶栏左栏显隐图标）"
            onClick={handleCollapseAgentRail}
          >
            « 收起
          </button>
        </div>
        {/* v1.5.0：左栏顶部紧凑「本会话流水线」迷你快切区（当前主会话 >= 2 条流水线时展示） */}
        {!replay && currentSessionPipelines.length >= 2 && (
          <div
            className="agent-rail-session-pipelines"
            role="group"
            aria-label="本会话流水线快切"
          >
            <button
              type="button"
              className="agent-rail-session-head"
              aria-expanded={sessionPipelineListOpen}
              title="折叠 / 展开本会话流水线"
              onClick={() => setSessionPipelineListOpen((v) => !v)}
            >
              <span className="agent-rail-session-arrow" aria-hidden="true">
                {sessionPipelineListOpen ? '▾' : '▸'}
              </span>
              <span className="agent-rail-session-title">
                本会话流水线 ({currentSessionPipelines.length})
              </span>
            </button>
            {sessionPipelineListOpen && (
              <div className="agent-rail-session-list">
                {currentSessionPipelines.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`agent-rail-session-item ${
                      p.id === activePipeline?.id ? 'active' : ''
                    }`}
                    title={`本会话流水线：${p.title} · ${pipelineStatusLabel(p.status)}`}
                    onClick={() => void handleSwitchSessionPipeline(p.id)}
                  >
                    <span
                      className={`dot ${pipelineStatusDotClass(p.status)}`}
                      aria-hidden="true"
                    />
                    <span className="agent-rail-session-name">{p.title}</span>
                    <span className="agent-rail-session-status">
                      {pipelineStatusLabel(p.status)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="agent-rail-list">
            {hostNode && hostLabel && (
              <button
                type="button"
                className={`agent-rail-item agent-rail-host ${
                  selectedDagNode?.id === hostNode.id ? 'active' : ''
                }`}
                title={`外部宿主 · ${hostLabel.sessionName} · 宿主：${hostLabel.hostKindName} · ${statusLabel(
                  (hostNode as DagNodeWithV110).canonicalStatus ?? hostNode.status,
                )}`}
                onClick={() => {
                  handleSelectDagNode(hostNode);
                  setDetailTab('stream');
                  setMidView('swarm');
                  exitDetailExpanded();
                }}
              >
                <span className="agent-rail-row">
                  <span
                    className={`dot ${agentStatusDotClass(hostNode.status)}`}
                    aria-hidden="true"
                  />
                  <span className="agent-rail-name">{hostLabel.sessionName}</span>
                  {hostTokens > 0 && (
                    <span className="agent-rail-tokens">
                      {formatTokens(hostTokens)}
                    </span>
                  )}
                </span>
                <span className="agent-rail-sub">
                  外部宿主 · {hostLabel.hostKindName} ·{' '}
                  {statusLabel(
                    (hostNode as DagNodeWithV110).canonicalStatus ??
                      hostNode.status,
                  )}
                </span>
              </button>
            )}
            {showBossRailItem && (
              <button
                type="button"
                className={`agent-rail-item agent-rail-boss ${
                  bossVirtual ? 'agent-rail-boss-virtual' : ''
                } ${selectedIsInternalBoss ? 'active' : ''}`}
                title={`${bossName} · ${
                  bossVirtual
                    ? '0 Token · 待激活'
                    : `${statusLabel(bossStatus)} · ${bossModelMeta}`
                }`}
                onClick={() => {
                  setDetailTab('stream');
                  setMidView('swarm');
                  exitDetailExpanded();
                  if (bossNode) {
                    handleSelectDagNode(bossNode);
                  } else {
                    openBossView();
                  }
                }}
              >
                <span className="agent-rail-row">
                  <span
                    className={`dot ${agentStatusDotClass(bossStatus)}`}
                    aria-hidden="true"
                  />
                  <span className="agent-rail-name">{bossName}</span>
                  <span className="agent-rail-tokens">
                    {formatTokens(bossTokens)}
                  </span>
                </span>
                <span className="agent-rail-sub">
                  {bossVirtual
                    ? '0 Token · 待激活'
                    : `${statusLabel(bossStatus)} · ${bossModelMeta}`}
                </span>
              </button>
            )}
            {sortedAgents.map((agent) => {
              const ext = agent as AgentRunWithV110;
              const isBossRecord = ext.isInternalBoss === true;
              const displayName = formatAgentDisplayName({
                displayName: ext.displayName,
                roleLabel: agent.roleLabel,
                archetype: agent.archetype,
                isInternalBoss: isBossRecord,
                id: agent.id,
              });
              const tokens =
                (agent.metrics?.inputTokens ?? 0) +
                (agent.metrics?.outputTokens ?? 0);
              const meta = formatAgentModelMeta({
                harness: ext.harness,
                actualModel: ext.actualModel,
                model: agent.model,
                adapter: agent.adapter,
              });
              // v1.2.0：审核结论与进程状态分离，列表次行简洁带上「审核通过 / 审核打回」
              const verdictLabel =
                ext.reviewVerdict === 'pass'
                  ? '审核通过'
                  : ext.reviewVerdict === 'reject'
                    ? '审核打回'
                    : '';
              const isActive = selectedAgentId
                ? selectedAgentId === agent.id
                : activeAgent?.id === agent.id;
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={`agent-rail-item ${isBossRecord ? 'agent-rail-boss' : ''} ${
                    isActive ? 'active' : ''
                  }`}
                  title={`${displayName} · ${statusLabel(agent.status)}${
                    verdictLabel ? ` · ${verdictLabel}` : ''
                  } · ${meta}`}
                  onClick={() => {
                    ensureDetailVisible();
                    setSelectedAgentId(agent.id);
                    setSelectedNodeId(agent.id);
                    setDetailTab('stream');
                    setMidView('swarm');
                    exitDetailExpanded();
                  }}
                >
                  <span className="agent-rail-row">
                    <span
                      className={`dot ${agentStatusDotClass(agent.status)}`}
                      aria-hidden="true"
                    />
                    <span className="agent-rail-name">{displayName}</span>
                    <span className="agent-rail-tokens">
                      {formatTokens(tokens)}
                    </span>
                  </span>
                  <span className="agent-rail-sub">
                    {statusLabel(agent.status)}
                    {verdictLabel ? ` · ${verdictLabel}` : ''} · {meta}
                  </span>
                </button>
              );
            })}
            {otherNodes.map((node) => {
              const nodeExt = node as DagNodeWithV110;
              const canonical = normalizeNodeStatus(
                nodeExt.canonicalStatus ?? node.status,
              );
              const gatePassed =
                typeof nodeExt.gatePassed === 'boolean'
                  ? nodeExt.gatePassed
                  : node.meta?.passed !== undefined
                    ? Boolean(node.meta.passed)
                    : canonical === 'completed';
              const gateVerdictLabel = gatePassed ? '门禁通过' : '门禁失败';
              const gateRailCommand = String(
                nodeExt.gateCommand ?? node.meta?.command ?? node.title ?? '',
              );
              const nodeLabel = `门禁：${
                formatGateCommandLabel(gateRailCommand) || node.title
              }`;
              return (
                <button
                  key={node.id}
                  type="button"
                  className={`agent-rail-item agent-rail-other ${
                    selectedDagNode?.id === node.id ? 'active' : ''
                  }`}
                  title={`${nodeLabel} · ${statusLabel(canonical)} · ${gateVerdictLabel}`}
                  onClick={() => {
                    handleSelectDagNode(node);
                    setDetailTab('stream');
                    setMidView('swarm');
                    exitDetailExpanded();
                  }}
                >
                  <span className="agent-rail-row">
                    <span
                      className={`dot ${agentStatusDotClass(canonical)}`}
                      aria-hidden="true"
                    />
                    <span className="agent-rail-name">{nodeLabel}</span>
                  </span>
                  <span className="agent-rail-sub">
                    {statusLabel(canonical)} · {gateVerdictLabel}
                  </span>
                </button>
              );
            })}
          </div>
      </aside>
    );
  };

  /** 详情头部 + 页签/内容（宽屏右栏、窄面板下半区、底栏、全屏详情共用；仅提供明确「⤢ 全屏详情」按钮） */
  const renderDetailPanel = () => {
    const bossInDetail = midView === 'boss';
    return (
      <div className="split-boss-wrap detail-panel-wrap">
        <div className="split-detail-head">
          {bossInDetail ? (
            <>
              <button
                type="button"
                className="narrow-back-btn"
                onClick={() => {
                  setMidView('swarm');
                  setDetailTab('stream');
                }}
                title="返回节点详情"
              >
                ← 返回节点详情
              </button>
              <span className="badge">项目经理</span>
              <strong className="split-detail-role">
                🧑‍💼 项目经理-Max
              </strong>
              <span className="spacer" />
            </>
          ) : (
            renderDetailIdentity()
          )}
          <button
            type="button"
            className="detail-expand-btn"
            onClick={() => {
              setMidView((cur) => (cur === 'boss' ? cur : 'swarm'));
              enterDetailExpanded();
            }}
            title="单节点全屏详情：点击顶部「⤡ 退出全屏」或「← 返回同屏」立刻还原进入前的列表 / 流程图 / 详情组合"
          >
            ⤢ 全屏详情
          </button>
        </div>
        {bossInDetail ? (
          renderBossDrawer({ embedded: true })
        ) : (
          <>
            {renderDetailTabs()}
            {renderDetailContent()}
          </>
        )}
      </div>
    );
  };

  /**
   * v1.1.0 统一工作区（宽屏与窄面板都同页展示详情，永不整页跳转）：
   * - detailExpanded=true：记录进入前的三栏组合并让详情 100% 铺满，顶部「⤡ 退出全屏 / ← 返回同屏」精确还原；
   * - 宽屏（>=960px）：列表 / 流程图 / 详情三栏可独立显隐，并带竖直可拖拽分隔线；
   * - 窄面板（<960px）：上下同页分区（上半区列表 / 流程图，下半区节点详情 + 统一对话输入框），带水平拖拽条。
   */
  const renderWorkspace = () => {
    const bossInDetail = midView === 'boss';
    const { showList, showFlow, showDetail } = panelVisibility;
    const detailReturnLabel = panelVisibilityLabel(
      detailVisibilityBeforeRef.current ?? panelVisibility,
    );

    // 1) 全屏详情态：隐藏列表和流程图区域，详情 100% 铺满；退出时还原进入前的三栏组合
    if (detailExpanded) {
      return (
        <div className="unified-workspace detail-expanded">
          <section
            className="split-pane split-right detail-full"
            aria-label="节点详情"
          >
            <div className="split-detail-head">
              <button
                type="button"
                className="narrow-back-btn"
                onClick={exitDetailExpanded}
                title={`返回同屏（还原三栏组合：${detailReturnLabel}）`}
              >
                ← 返回同屏
              </button>
              {bossInDetail ? (
                <>
                  <span className="badge">项目经理</span>
                  <strong className="split-detail-role">
                    🧑‍💼 项目经理-Max
                  </strong>
                  <span className="spacer" />
                </>
              ) : (
                renderDetailIdentity()
              )}
              <button
                type="button"
                className="detail-expand-btn active"
                aria-pressed={true}
                onClick={exitDetailExpanded}
                title={`退出全屏，还原三栏组合：${detailReturnLabel}`}
              >
                ⤡ 退出全屏
              </button>
            </div>
            {bossInDetail ? (
              renderBossDrawer({ embedded: true })
            ) : (
              <>
                {renderDetailTabs()}
                {renderDetailContent()}
              </>
            )}
          </section>
        </div>
      );
    }

    // 1.5) v1.3.0 图谱全屏态（与详情全屏互斥）：隐藏左侧列表与详情区，DAG 图谱 100% 铺满整个工作区
    if (flowExpanded) {
      return (
        <div className="unified-workspace detail-expanded flow-expanded">
          <section
            className="split-pane split-left detail-full"
            aria-label="全屏图谱"
          >
            <div className="scroll-body stream-body swarm-scroll split-left-scroll flow-expanded-body">
              {renderSwarmFlow()}
            </div>
          </section>
          {/* v1.4.0：全屏图谱双击节点弹出的悬浮详情抽屉（复用完整节点详情，关闭后继续停留在全屏图谱） */}
          {floatDetailOpen && (
            <div
              className="flow-float-detail-mask"
              role="presentation"
              onClick={() => setFloatDetailOpen(false)}
            >
              <aside
                className="flow-float-detail"
                role="dialog"
                aria-modal="true"
                aria-label="节点悬浮详情"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flow-float-detail-head split-detail-head">
                  {renderDetailIdentity()}
                  <button
                    type="button"
                    className="flow-float-close"
                    title="关闭悬浮详情（Esc）"
                    aria-label="关闭悬浮详情"
                    onClick={() => setFloatDetailOpen(false)}
                  >
                    ×
                  </button>
                </div>
                {renderDetailTabs()}
                {renderDetailContent()}
              </aside>
            </div>
          )}
        </div>
      );
    }

    // 2) 详情停靠右栏（宽屏默认 / 用户切换）：列表 / 流程图 / 详情三栏独立显隐 + 竖直可拖拽分隔线
    if (detailDock === 'right') {
      const hasLeftPanes = showList || showFlow;
      const listFixedWidth =
        showList && showFlow ? panelSizes.railWidth : undefined;
      const railStyle: React.CSSProperties =
        listFixedWidth !== undefined
          ? {
              flex: `0 0 ${listFixedWidth}px`,
              width: listFixedWidth,
              maxWidth: listFixedWidth,
            }
          : { flex: '1 1 auto', width: 'auto', maxWidth: 'none' };
      const flowStyle: React.CSSProperties = {
        flex: '1 1 0',
        width: 'auto',
        minWidth: 0,
      };
      const detailStyle: React.CSSProperties = hasLeftPanes
        ? {
            flex: `0 0 ${panelSizes.detailWidthPct}%`,
            width: `${panelSizes.detailWidthPct}%`,
            maxWidth: `${panelSizes.detailWidthPct}%`,
            minWidth: 0,
          }
        : { flex: '1 1 auto', width: 'auto', maxWidth: 'none', minWidth: 0 };
      return (
        <div
          className={`wide-workspace workspace-panels-resizable ${
            isWide ? '' : 'dock-narrow-right'
          }`}
        >
          <div className="split-workspace">
            {showList && renderAgentRail(false, railStyle)}
            {showList &&
              showFlow &&
              renderSeparator('rail', 'vertical', '调整子 Agent 列表宽度')}
            {showFlow && (
              <section
                className="split-pane split-left"
                aria-label="编排流程图"
                style={flowStyle}
              >
                <div className="scroll-body stream-body swarm-scroll split-left-scroll">
                  {renderSwarmFlow()}
                </div>
              </section>
            )}
            {hasLeftPanes &&
              showDetail &&
              renderSeparator('detail', 'vertical', '调整节点详情宽度')}
            {showDetail && (
              <section
                className="split-pane split-right"
                aria-label="节点详情"
                style={detailStyle}
              >
                {renderDetailPanel()}
              </section>
            )}
          </div>
        </div>
      );
    }

    // 3) 详情停靠底栏（窄屏默认 / 宽屏用户切换）：上下同页分区 + 水平拖拽条，点节点只在同页刷新下半区详情
    const upperBoth = showList && showFlow;
    const showUpper = showList || showFlow;
    const railDockWidth = isWide
      ? panelSizes.railWidth
      : panelSizes.narrowRailWidth;
    const railDockStyle: React.CSSProperties | undefined = !upperBoth
      ? undefined
      : {
          flex: `0 0 ${railDockWidth}px`,
          width: railDockWidth,
          maxWidth: railDockWidth,
        };
    const upperStyle: React.CSSProperties = { flex: '1 1 auto', minHeight: 0 };
    const detailBottomStyle: React.CSSProperties = showUpper
      ? {
          flex: `0 0 ${panelSizes.detailHeightPct}%`,
          minHeight: 0,
          minWidth: 0,
        }
      : { flex: '1 1 auto', minHeight: 0, minWidth: 0 };
    return (
      <div
        className={`narrow-workspace unified-workspace detail-dock-bottom ${
          isWide ? 'dock-wide' : ''
        }`}
      >
        {showUpper && (
          <section
            className="unified-upper"
            aria-label="列表与流程图"
            style={upperStyle}
          >
            {upperBoth ? (
              <div className="unified-upper-both">
                {renderAgentRail(!isWide, railDockStyle)}
                {renderSeparator(
                  isWide ? 'rail' : 'narrow-rail',
                  'vertical',
                  '调整子 Agent 列表宽度',
                )}
                <div className="scroll-body stream-body swarm-scroll">
                  {renderSwarmFlow()}
                </div>
              </div>
            ) : showList ? (
              <div className="unified-upper-list">{renderAgentRail(!isWide)}</div>
            ) : (
              <div className="scroll-body stream-body swarm-scroll">
                {renderSwarmFlow()}
              </div>
            )}
          </section>
        )}
        {showUpper &&
          showDetail &&
          renderSeparator('detail-bottom', 'horizontal', '调整节点详情高度')}
        {showDetail && (
          <section
            className="unified-detail split-pane split-right"
            aria-label="节点详情"
            style={detailBottomStyle}
          >
            {renderDetailPanel()}
          </section>
        )}
      </div>
    );
  };

  /** v1.6.1：当前是否已打开任意一条流水线（含历史回放）；纯空态时隐藏无效布局控件 */
  const hasOpenPipeline = Boolean(snap && snap.pipelines.length > 0);
  /** v2.0.0：首次空态引导状态（探测未完成时用快照候选数兜底） */
  const onboardingResolvedState:
    | 'unknown'
    | 'checking'
    | 'available'
    | 'missing' =
    onboardingCliState === 'available' || onboardingCliState === 'missing'
      ? onboardingCliState
      : (rawSnap?.newlyDiscoveredAgents ?? 0) > 0
        ? 'available'
        : onboardingCliState;
  /** v1.6.1：空态 / 加载中 / 全屏详情 / 全屏流程图模式下，顶栏隐藏三栏切换与底栏切换按钮 */
  const hideWorkspaceLayoutControls =
    !hasOpenPipeline || detailExpanded || flowExpanded;
  const serverVersion = snap?.version;
  const newVersionAvailable = hasNewerUiVersion(serverVersion);

  /** v1.6.0：非 HTTP 宿主打开外部链接（优先宿主开放链接能力，其次浏览器新标签页） */
  const openLink = (targetUrl: string): boolean => {
    const canOpen =
      capsRef.current.canOpenLink === true ||
      (typeof window !== 'undefined' && typeof window.open === 'function');
    if (!canOpen) return false;
    try {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
      return true;
    } catch {
      return false;
    }
  };

  /** v1.6.0：合并进刷新按钮的「发现新版」分支：非 HTTP 模式用 openLink 打开新版或提示重开侧边栏生效 */
  const openVersionInBrowser = () => {
    const baseUrl = rawSnap?.httpUrl?.trim() || DEFAULT_HTTP_WORKBENCH_URL;
    const currentPipelineId = replay?.pipelineId ?? activePipeline?.id;
    const targetUrl = buildBrowserOpenUrl(baseUrl, currentPipelineId);
    if (openLink(targetUrl)) {
      notify(
        `已在新标签页打开新版：${targetUrl}（或关闭并重开本侧边栏切换新版）`,
      );
      return;
    }
    notify(`请在浏览器打开 ${targetUrl}（或关闭并重开本侧边栏切换新版）`);
  };

  if (viewMode === 'global') {
    return (
      <div className="app-shell">
        {toast && (
          <div className="toast" role="status">
            {toast}
          </div>
        )}
        <GlobalConsole
          transport={transport}
          snapshot={rawSnap}
          hostMode={caps.mode}
          hasBoundSession={hasBoundSession}
          boundConversationId={boundConversationId}
          initialTab={globalLaunchTab}
          canExit={
            caps.mode !== 'http' ||
            hasBoundSession ||
            Boolean(replay) ||
            Boolean(
              rawSnap &&
                (rawSnap.pipelines.length > 0 ||
                  (rawSnap.availableSessions?.length ?? 0) > 0),
            )
          }
          onExit={handleExitGlobal}
          onReplay={(target) => {
            setMidView('swarm');
            void handleReplayPipeline(target, 'global');
          }}
          onOpenWorkspace={handleOpenWorkspaceFromConsole}
          onWatchSwarm={(target) => {
            setMidView('swarm');
            setDetailTab('stream');
            // 0% 主 AI 直派（外部主 Agent 派单）：独立 Web 未绑定会话时进入可交互工作台，其余只读观战
            if (capsRef.current.mode === 'http' && !scopedConvIdRef.current) {
              void handleReplayPipeline(target, 'global', 'interactive');
            } else {
              void handleReplayPipeline(target, 'global');
            }
          }}
          notify={notify}
        />
      </div>
    );
  }

  return (
    <div className="app-shell">
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
      {/* v1.3.0：只读长文本弹窗阅读器（输入指令 / 输出结论 / 门禁输出 / 调度指令） */}
      {textViewer && (
        <TextViewerModal
          title={textViewer.title}
          text={textViewer.text}
          markdown={textViewer.markdown}
          mono={textViewer.mono}
          onClose={() => setTextViewer(null)}
          notify={notify}
        />
      )}
      <div className="topbar">
        <span className="brand" title="AgentSidecar · 边车台">
          AgentSidecar
          <span className="brand-sub">边车台</span>
        </span>

        {/* v2.0.0：右侧同屏自动跟随药丸开关（?host=codex&follow=1）：● 跟随 Codex ⇄ ○ 已暂停跟随 Codex，一键暂停/恢复 */}
        {followHost && followRequested && (
          <button
            type="button"
            className={`follow-pill ${followActive ? 'active' : 'paused'}`}
            aria-pressed={followActive}
            aria-label={
              followActive
                ? `正在跟随 ${hostKindLabel(followHost)}，点击暂停跟随`
                : `已暂停跟随 ${hostKindLabel(followHost)}，点击恢复跟随`
            }
            title={
              followActive
                ? `● 正在自动跟随 ${hostKindLabel(followHost)} 最新活跃流水线（点击暂停并固定查看当前流水线）`
                : `○ 已暂停跟随 ${hostKindLabel(followHost)}，固定查看当前流水线（点击恢复自动跟随）`
            }
            onClick={handleToggleFollow}
          >
            {followActive
              ? `● 跟随 ${hostKindLabel(followHost)}`
              : `○ 已暂停跟随 ${hostKindLabel(followHost)}`}
          </button>
        )}

        {/* v1.6.1：纯空态（没有任何已打开流水线）只保留品牌 + 总控 + 刷新/新版 */}
        {hasOpenPipeline &&
          (replay ? (
          <span
            className="pipeline-title"
            title={`${
              replayIsInteractive
                ? '工作台'
                : replayCrossSession
                  ? '其他会话 · 只读'
                  : '历史详情'
            }：${replay.title}${
              replay.hostConversationTitle
                ? ` · ${replay.hostConversationTitle}`
                : ''
            }`}
          >
            {replay.title}
          </span>
        ) : currentSessionGroup ? (
          <div
            className="session-pipeline-switch"
            aria-label="主会话 1 : N 流水线分层切换"
          >
            {/* 主会话标识胶囊：明确当前所处的主会话边界 */}
            <span
              className="session-pill"
              title={`当前主会话：${currentSessionDisplayTitle}${
                currentSessionGroup.conversationId
                  ? ` · Harness ID：${currentSessionGroup.conversationId}`
                  : ''
              } · 本会话共 ${currentSessionGroup.pipelines.length} 条流水线${
                currentSessionGroup.runningCount > 0
                  ? `（${currentSessionGroup.runningCount} 条运行中）`
                  : ''
              }`}
            >
              {currentSessionGroup.hostKind.trim() && (
                <span className="session-pill-host">
                  {hostKindLabel(currentSessionGroup.hostKind)}
                </span>
              )}
              <span className="session-pill-title">
                {currentSessionDisplayTitle}
              </span>
              {currentSessionGroup.conversationId && currentSessionShortId && (
                <span
                  className="session-pill-id"
                  title={`Harness 会话 ID：${currentSessionGroup.conversationId}`}
                >
                  {currentSessionShortId}
                </span>
              )}
            </span>
            <span className="session-pipeline-sep" aria-hidden="true">
              /
            </span>
            {/* 本会话流水线选择器：仅列出当前主会话下的流水线，点击即在本会话内无缝切换 */}
            {currentSessionGroup.pipelines.length > 0 && (
              <>
                <span className="session-pipeline-count">
                  流水线 ({currentSessionGroup.pipelines.length})
                </span>
                <select
                  className="pipeline-select"
                  aria-label={`本会话流水线（共 ${currentSessionGroup.pipelines.length} 条）`}
                  title="在当前主会话内切换流水线（不跳转离开当前主会话）"
                  value={activePipeline?.id ?? ''}
                  onChange={(e) =>
                    void handleSwitchSessionPipeline(e.target.value)
                  }
                >
                  {currentSessionGroup.pipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      [{pipelineStatusLabel(p.status)}] {p.title}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
        ) : null)}

        <div className="spacer" />

        {/* v1.1.0 三颗独立面板显隐切换（仿 IDE 侧栏图标）：列表 / 流程图 / 详情，禁止三栏全隐藏 */}
        {!hideWorkspaceLayoutControls && (
        <div
          className="panel-visibility-switch"
          role="group"
          aria-label="面板显隐切换"
        >
          {PANEL_TOGGLES.map(({ key, area, visibleLabel, hiddenLabel, shortLabel }) => {
            const visible = panelVisibility[key];
            const visibleCount =
              Number(panelVisibility.showList) +
              Number(panelVisibility.showFlow) +
              Number(panelVisibility.showDetail);
            const onlyVisible = visible && visibleCount === 1;
            const title = onlyVisible
              ? `至少保留一个面板可见（当前仅显示${shortLabel}）`
              : visible
                ? `隐藏${shortLabel}`
                : `显示${shortLabel}`;
            return (
              <button
                key={key}
                type="button"
                className={`panel-visibility-btn ${visible ? 'active' : ''} ${
                  onlyVisible ? 'locked' : ''
                }`}
                aria-label={visible ? hiddenLabel : visibleLabel}
                aria-pressed={visible}
                title={title}
                onClick={() => togglePanel(key)}
              >
                <PanelVisibilityIcon area={area} visible={visible} />
              </button>
            );
          })}
        </div>
        )}

        {/* v1.3.0 详情区位置切换（右栏 ⇄ 底栏）：图标 + 紧凑文案，随时可切并保持对应方向拖拽分隔线 */}
        {!hideWorkspaceLayoutControls && (
        <button
          type="button"
          className={`detail-dock-btn ${detailDock}`}
          aria-label={
            detailDock === 'right'
              ? '详情区当前在右栏，点击切换到底栏'
              : '详情区当前在底栏，点击切换到右栏'
          }
          aria-pressed={detailDock === 'bottom'}
          title="切换详情区在右侧或底部显示"
          onClick={() => {
            const next: DetailDock = detailDock === 'right' ? 'bottom' : 'right';
            setDetailDock(next);
            notify(
              next === 'right' ? '详情区已停靠到右栏' : '详情区已停靠到底栏',
            );
          }}
        >
          <DetailDockIcon dock={detailDock} />
          <span>{detailDock === 'right' ? '右栏' : '底栏'}</span>
        </button>
        )}

        <button
          type="button"
          className="console-btn"
          title={
            cliBadgeUnread > 0
              ? `打开 AgentSidecar 总控与设置中心（有 ${cliBadgeUnread} 个新发现的本机候选 Agent）`
              : '打开 AgentSidecar 总控与设置中心（全部会话 / 拼法与角色 / 本机 Agent / 治理设置，0 主 AI Token）'
          }
          onClick={() => {
            // v1.4.0：进入总控即记录已读（共享 key pinhaofan_cli_badge_seen_v1，7 天静默不重复提醒）
            if (candidateCliSource.ids.length > 0) {
              const written = writeCliBadgeSeenState(
                candidateCliSource.ids,
                Date.now(),
              );
              setCliBadgeSeen(written);
            }
            setGlobalLaunchTab(undefined);
            viewModeRef.current = 'global';
            setViewMode('global');
            if (capsRef.current.mode === 'http') syncUrlPipelineParam(undefined);
          }}
        >
          ⚙ 总控
          {cliBadgeUnread > 0 && (
            <span
              className="console-badge console-badge-dot"
              aria-label={`有 ${cliBadgeUnread} 个新发现的本机候选 Agent`}
            />
          )}
        </button>

        {/* v1.6.0：刷新与发现新版合并为同一颗按钮（无新版=刷新，有新版=发现新版 vX · 刷新） */}
        <button
          type="button"
          className={`refresh-btn${newVersionAvailable ? ' has-new-version' : ''}`}
          disabled={refreshing && !newVersionAvailable}
          title={
            newVersionAvailable
              ? caps.mode === 'http'
                ? `服务端已升级至 v${serverVersion}，点击刷新页面切换新版（绝不自动刷新）`
                : `服务端已升级至 v${serverVersion}，点击用浏览器打开新版（带当前 pipelineId）；或关闭并重开本侧边栏生效（不丢草稿）`
              : `立即刷新最新状态（上次刷新 ${lastRefreshedAt || '--:--:--'}，0 主 AI Token）`
          }
          onClick={() => {
            if (newVersionAvailable) {
              if (caps.mode === 'http') {
                window.location.reload();
                return;
              }
              openVersionInBrowser();
              void handleManualRefresh();
              return;
            }
            void handleManualRefresh();
          }}
        >
          {newVersionAvailable
            ? `发现新版 v${serverVersion} · 刷新`
            : refreshing
              ? '刷新中'
              : '刷新'}
        </button>

        {hasOpenPipeline && workbenchBilling && (
          <div
            className={`billing-pill ${workbenchBilling.overBudget ? 'over' : ''}`}
            title={billingPillTitle}
          >
            <span className="billing-pill-seg billing-pill-host">
              <span className="billing-pill-tag">
                {hostKindLabel(workbenchBilling.hostKind)}
              </span>
              <span className="billing-pill-num">
                {formatTokens(workbenchBilling.hostTokens)}
              </span>
              <span className="billing-pill-sub">
                占 {formatPercentValue(workbenchBilling.hostRatio)}
              </span>
              <span className="billing-pill-source">
                {hostTokenSourceLabel(workbenchBilling.hostTokenSource)}
              </span>
            </span>
            <span className="billing-pill-bar" aria-hidden="true">
              <span
                className="billing-pill-bar-host"
                style={{
                  width: `${Math.min(100, Math.max(0, workbenchBilling.hostRatio * 100))}%`,
                }}
              />
              <span
                className="billing-pill-bar-cheap"
                style={{
                  width: `${Math.min(
                    100,
                    Math.max(0, 100 - workbenchBilling.hostRatio * 100),
                  )}%`,
                }}
              />
            </span>
            <span className="billing-pill-seg billing-pill-cheap">
              <span className="billing-pill-tag">AgentSidecar</span>
              <span className="billing-pill-num">
                {formatTokens(workbenchBilling.pinhaofanTokens)}
              </span>
              <strong className="billing-pill-saved">
                省流 {formatPercentValue(workbenchBilling.savedRatio)}
              </strong>
            </span>
            <span className="billing-pill-target">
              目标 ≤ {formatPercentValue(workbenchBilling.targetStrongRatio)}
            </span>
            {workbenchBilling.overBudget && (
              <span className="billing-pill-warn">偏高</span>
            )}
          </div>
        )}
      </div>

      {/* 场景化顶部横幅：历史详情 / 跨会话只读 / 独立 Web 可交互工作台，均清晰标明返回来源 */}
      {replay && (
        <div
          className={`replay-banner ${replayIsInteractive ? 'interactive' : ''}`}
          role="status"
        >
          <span className="replay-tag">
            {replayIsInteractive
              ? '工作台'
              : replayCrossSession
                ? '其他会话 · 只读'
                : '历史详情'}
          </span>
          <span className="replay-title" title={replay.title}>
            {replay.title}
            {replay.hostConversationTitle
              ? ` · ${replay.hostConversationTitle}`
              : ''}
          </span>
          <span className="replay-hint">
            {replayIsInteractive
              ? '实时交互 · 可直聊子 Agent / 项目经理-Max'
              : '只读模式 · 实时刷新 · 不影响本会话'}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="replay-return"
            onClick={handleReturnFromReplay}
            title={
              replayIsInteractive
                ? '返回全部流水线（AgentSidecar 总控）'
                : replay.origin === 'global'
                  ? '返回全部流水线（AgentSidecar 总控）'
                  : '返回本会话'
            }
          >
            {replayIsInteractive
              ? '返回全部流水线'
              : replay.origin === 'global'
                ? '返回全部流水线'
                : '返回本会话'}
          </button>
        </div>
      )}

      {/* 内部主 Agent 请求主 AI 终审：顶栏下方柔和醒目横幅，一键把含 boss-memory.md 的摘要推回主对话 */}
      {!replay && snap?.boss?.status === 'needs_host_review' && (
        <div className="boss-review-banner" role="alert">
          <span
            className="boss-review-banner-text"
            title={
              snap.boss?.escalateReason
                ? snap.boss.escalateReason
                : '项目经理-Max 已完成需求澄清与方案确认，需要主 AI 终审'
            }
          >
            🧑‍💼 项目经理-Max 请求主 AI 终审
            {snap.boss?.escalateReason ? `：${snap.boss.escalateReason}` : ''}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="boss-review-banner-action"
            disabled={bossReviewBusy}
            title="把含 boss-memory.md 的压缩流水线摘要推回主对话，交给主 AI 终审"
            onClick={() =>
              void syncBossReviewToHost(
                snap.boss?.pipelineId ?? activePipeline?.id,
              )
            }
          >
            {bossReviewBusy ? '推送中...' : '一键交主 AI 终审'}
          </button>
          <button
            type="button"
            className="boss-review-banner-link"
            title="查看项目经理-Max 对话与需求记忆"
            onClick={openBossView}
          >
            查看项目经理-Max 对话
          </button>
        </div>
      )}

      {/* 主 AI 监督告警横幅：顶栏正下方紧凑柔和橙红色提示 */}
      {!replay && snap?.supervisorAlerts && snap.supervisorAlerts.length > 0 && (
        <div className="supervisor-banner" role="alert">
          <span className="supervisor-banner-icon" aria-hidden="true">
            ⚠️
          </span>
          <span className="supervisor-banner-title">主 AI 监督提醒</span>
          <span
            className="supervisor-banner-body"
            title={snap.supervisorAlerts.join('\n')}
          >
            {snap.supervisorAlerts.join('；')}
          </span>
          <label
            className="supervisor-auto-remind"
            title="勾选后每条新出现的监督告警会自动推回主 AI 一次（按告警内容去重防抖，绝不重复刷屏）"
          >
            <input
              type="checkbox"
              checked={autoRemindSupervisor}
              onChange={(e) => setAutoRemindSupervisor(e.target.checked)}
            />
            超标自动提醒
          </label>
          <button
            type="button"
            className="supervisor-banner-action"
            disabled={supervisorReminding}
            title="把监督提醒直接推回主对话上下文，要求主 AI 改用 agent_spawn"
            onClick={() => void handleRemindMainAi()}
          >
            {supervisorReminding ? '推送中...' : '提醒主AI'}
          </button>
        </div>
      )}

      {/* v2.2.1：有代码改动但缺历史回归/功能验收门禁时的柔和琥珀提示（0 门禁 / 仅通过构建检查分别精准提示；通过任一深层门禁后自动消失） */}
      {!replay && activePipeline && showGateCoverageNotice && (
        <div
          className="gate-coverage-notice"
          role="status"
          title={
            gateCoverageNotice.level === 'no_gate'
              ? '存在代码改动但尚未运行任何门禁；建议补充或通过历史回归、功能验收门禁后再收口。'
              : '当前通过的门禁仅覆盖构建 / 常规检查；建议补充或通过历史回归、功能验收门禁后再收口。'
          }
        >
          <span className="gate-coverage-notice-dot" aria-hidden="true" />
          <span className="gate-coverage-notice-text">
            {gateCoverageNotice.message}
          </span>
        </div>
      )}

      {/* 检测到服务重启回收的已暂停本地子 Agent：一键全部续跑（0 主 AI Token） */}
      {!replay && pausedLocalAgents.length > 0 && activePipeline && (
        <div className="paused-resume-banner" role="status">
          <span className="paused-resume-text">
            检测到 {pausedLocalAgents.length} 个已暂停子 Agent（可能由服务重启回收）
          </span>
          <span className="spacer" />
          <button
            type="button"
            disabled={resumeAllBusy}
            title="一键无损续跑当前流水线内所有已暂停本地子 Agent（0 主 AI Token）"
            onClick={() => void handleResumeAllPaused()}
          >
            {resumeAllBusy ? '续跑中...' : '一键全部续跑'}
          </button>
        </div>
      )}

      {/* 本批子 Agent 全部收尾：一键/勾选自动唤醒主 AI 汇总 */}
      {!replay && batchFinished && activePipeline && (
        <div className="batch-done-banner" role="status">
          <span className="batch-done-text">✅ 本批子 Agent 已全部收尾</span>
          <span className="spacer" />
          <label
            className="batch-done-auto"
            title="勾选后下次子 Agent 全部收尾时自动唤醒主 AI 汇总（默认关闭防打扰）"
          >
            <input
              type="checkbox"
              checked={autoNotifyOnFinish}
              onChange={(e) => setAutoNotifyOnFinish(e.target.checked)}
            />
            收尾自动通知
          </label>
          <button
            type="button"
            disabled={notifyBusy}
            onClick={() => void notifyMainConversation(activePipeline.id)}
          >
            {notifyBusy ? '通知中...' : '通知主AI汇总'}
          </button>
          <button
            type="button"
            className="batch-done-close"
            aria-label="关闭收尾提示"
            title="关闭"
            onClick={() => setBatchFinished(false)}
          >
            ×
          </button>
        </div>
      )}

      {/* v1.6.1：历史回放 / 首次空态（整个系统没有任何流水线时才显示引导） */}
      {replay && (replayLoading || !snap) ? (
        <div className="session-empty">
          <div className="session-empty-icon">⏳</div>
          <div className="session-empty-title">正在加载流水线...</div>
          <div className="session-empty-desc">
            正在加载流程图与事件流，不影响任何数据。
          </div>
        </div>
      ) : !replay &&
        midView === 'boss' &&
        rawSnap &&
        (!snap || snap.pipelines.length === 0) ? (
        <div className="boss-claim-view">
          <div className="boss-claim-bar">
            <span>
              💬 直聊项目经理-Max · 发第一条消息自动新建流水线并进入 boss 视图观战
            </span>
            <span className="spacer" />
            <button
              type="button"
              onClick={() => {
                setMidView('swarm');
                setDetailTab('stream');
              }}
            >
              ← 返回总览
            </button>
          </div>
          <BossChatDrawer
            boss={rawSnap.boss}
            roles={snap?.roles ?? rawSnap.roles ?? []}
            defaultCwd={quickCwd || defaultQuickCwd}
            conversationId={scopedConvId ?? rawSnap.scopedConversationId}
            transport={transport}
            onBossUpdated={handleClaimBossUpdated}
            onOpenSwarm={() => {
              setDetailTab('stream');
              const pid = rawSnap.boss?.pipelineId;
              setMidView('swarm');
              exitDetailExpanded();
              if (!pid) return;
              const title =
                rawSnap.pipelines.find((p) => p.id === pid)?.title ??
                '项目经理-Max 对话';
              void handleReplayPipeline(
                {
                  pipelineId: pid,
                  title,
                  hostConversationTitle: '项目经理-Max',
                },
                'session',
              );
            }}
            onSyncHostReview={() => syncBossReviewToHost()}
            notify={notify}
          />
        </div>
      ) : !replay && (!snap || snap.pipelines.length === 0) ? (
        <div className={`session-empty ${rawSnap ? 'claim-view' : ''}`}>
          {!rawSnap ? (
            <>
              <div className="session-empty-icon">🚗</div>
              <div className="session-empty-title">正在加载本会话状态...</div>
            </>
          ) : systemHasAnyPipeline && !followHost ? (
            <>
              <div className="session-empty-icon">⏳</div>
              <div className="session-empty-title">正在进入工作台...</div>
              <div className="session-empty-desc">
                正在自动聚焦当前主会话的最新流水线，无需手动选择。
              </div>
            </>
          ) : (
            <>
              <div className="session-empty-icon">🚗</div>
              <div className="session-empty-title">AgentSidecar 快速上手</div>
              <div className="session-empty-desc">
                AgentSidecar（边车台）· 还没有任何流水线
              </div>

              <div className="sidecar-onboarding-card">
                <div className="quick-launch-title">
                  🚀 第一次使用 AgentSidecar？
                </div>
                {onboardingResolvedState === 'available' ? (
                  <div className="sidecar-onboarding-desc">
                    已检测到本机可用 CLI：在当前官方宿主对话框中直接让 AI 开启 AgentSidecar 即可自动接入。
                  </div>
                ) : onboardingResolvedState === 'missing' ? (
                  <div className="sidecar-onboarding-desc">
                    尚未检测到本机外部 CLI，请先安装至少一个官方 CLI（如 Codex / Claude / Gemini / DeepSeek），再到「总控 → 本机 Agent」查看对应安装命令。
                  </div>
                ) : (
                  <div className="sidecar-onboarding-desc">
                    正在检测本机可用 CLI… 你也可以直接在当前官方宿主对话框中让
                    AI 开启 AgentSidecar 自动接入。
                  </div>
                )}
                <div className="sidecar-onboarding-cmds">
                  <span className="sidecar-onboarding-cmd-label">环境自检</span>
                  <code className="sidecar-onboarding-cmd">
                    npx agent-sidecar doctor
                  </code>
                  <button
                    type="button"
                    className="sidecar-onboarding-copy"
                    title="复制环境自检命令"
                    onClick={() =>
                      copyText(
                        'npx agent-sidecar doctor',
                        '已复制自检命令：npx agent-sidecar doctor',
                      )
                    }
                  >
                    ⧉ 复制
                  </button>
                </div>
                <div className="sidecar-onboarding-actions">
                  <button
                    type="button"
                    className="boss-claim-btn"
                    title="打开 AgentSidecar 总控 → 本机 Agent，查看各 CLI 的安装命令"
                    onClick={() => {
                      setGlobalLaunchTab('agents');
                      viewModeRef.current = 'global';
                      setViewMode('global');
                      if (capsRef.current.mode === 'http') {
                        syncUrlPipelineParam(undefined);
                      }
                    }}
                  >
                    ⚙ 打开「总控 → 本机 Agent」查看安装命令
                  </button>
                </div>
              </div>

              <div className="quick-launch-box boss-claim-box">
                <div className="quick-launch-title">
                  💬 直聊项目经理-Max（跳过主 AI · 0 宿主 Token）
                </div>
                <div className="boss-claim-desc">
                  把想法直接发给项目经理-Max：他会帮你澄清需求、确认方案，谈妥后自动派发执行→门禁→审核；发第一条消息自动建流水线并进入 boss 视图观战，全程不烧主 AI 额度。
                </div>
                <div className="quick-launch-bar">
                  <span className="composer-kbd">双模式无干扰 · 主 AI 随时可读进度记忆</span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="boss-claim-btn"
                    title="进入项目经理-Max 对话室：发第一条消息自动新建流水线并进入 boss 视图观战"
                    onClick={openBossView}
                  >
                    💬 直聊项目经理-Max
                  </button>
                </div>
              </div>

              <button
                type="button"
                className="session-empty-btn"
                onClick={() => {
                  setGlobalLaunchTab(undefined);
                  viewModeRef.current = 'global';
                  setViewMode('global');
                  if (capsRef.current.mode === 'http') syncUrlPipelineParam(undefined);
                }}
              >
                ⚙ 打开总控
              </button>
            </>
          )}
        </div>
      ) : (
        renderWorkspace()
      )}
    </div>
  );
}
