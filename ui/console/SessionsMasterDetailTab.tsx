/**
 * v2.3.0 总控台「全部会话」主从两栏子模块（从 ui/GlobalConsole.tsx 拆出，0 行为变更）：
 * Harness 分类筛选、左主会话列表三级排序、右旗下流水线、短 ID 复制药丸、
 * 以及「一天前 / 一周前 / 一月前」按会话定向清理下拉控件。
 */
import React, { useMemo } from 'react';
import type {
  GlobalOverviewPayload,
  LifecycleScanItem,
  PipelineBillingSummary,
  PipelineRecord,
  RatioProfile,
  SessionMonitorEntry,
  WorkbenchSnapshot,
} from '../../src/shared/types.js';
import type { UiHostCapabilities, WorkbenchTransport } from '../transport.js';
import { hostKindLabel } from '../billing.js';
import {
  buildHarnessCategoryFilters,
  filterByHarnessCategory,
  formatShortSessionId,
  getPipelineDisplayStatus,
  resolvePipelineOpenDecision,
  stripRedundantHostSessionPrefix,
  type HarnessCategoryKey,
  type PipelineDisplayTone,
} from '../pipeline-helpers.js';
import { isUuidLike } from '../dag-layout.js';
import { CodexFollowCopyBar } from './LocalAdaptersTab.js';
import {
  copyTextWithFallback,
  formatByteSize,
  formatDateTime,
  formatUpdatedAt,
  truncateLabel,
} from './shared.js';

/** v1.6.1：定向清理时间阈值选项（一天前 / 一周前 / 一月前） */
const SESSION_CLEANUP_DAY_OPTIONS: Array<[number, string]> = [
  [1, '一天前'],
  [7, '一周前'],
  [30, '一月前'],
];

/** v1.6.1：状态 tone → 项目既有 CSS 状态类 */
function pipelineDisplayToneClass(tone: PipelineDisplayTone): string {
  switch (tone) {
    case 'running':
      return 'status-running';
    case 'idle':
      return 'status-idle';
    case 'done':
      return 'status-completed';
    case 'archived':
      return 'status-archived';
    case 'paused':
      return 'status-paused';
    case 'failed':
      return 'status-failed';
  }
}

/**
 * v1.5.0 主会话显示标题解析：
 * 优先展示主会话真实名称；UUID 或泛化占位名一律兜底为 `<宿主> 主会话`（独立流水线为「独立流水线」）。
 */
function resolveHostConversationTitle(
  candidates: Array<string | undefined>,
  hostLabel: string,
  standalone: boolean,
): string {
  const generic =
    /^(未关联主会话|未命名会话|外部主\s*AI|外部宿主)(\s*[（(][^）)]*[)）])?(\s*入口)?$/;
  for (const candidate of candidates) {
    const value = typeof candidate === 'string' ? candidate.trim() : '';
    if (!value) continue;
    if (isUuidLike(value)) continue;
    if (generic.test(value)) continue;
    return value;
  }
  if (standalone) return '独立流水线';
  const label = hostLabel.trim();
  if (!label || label === '主会话') return label || '主会话';
  return /主会话$/.test(label) ? label : `${label} 主会话`;
}

interface PipelineRowData {
  pipeline: PipelineRecord;
  life?: LifecycleScanItem;
  session?: SessionMonitorEntry;
  isActivePipeline: boolean;
  /** 所属主会话分组标题（用于打开流水线时回填所属主会话） */
  groupTitle?: string;
  /** 后端阶段 1 提供的精细化主/子账单摘要 */
  billing?: PipelineBillingSummary;
}

interface PipelineGroupData {
  key: string;
  conversationId?: string;
  title: string;
  /** 主会话宿主类型（antigravity / codex 等），用于头部宿主徽章 */
  hostKind?: string;
  session?: SessionMonitorEntry;
  rows: PipelineRowData[];
  /** 本主会话下活跃运行中子 Agent 合计 */
  runningAgents: number;
  /** 组内是否存在活跃流水线 */
  hasActivePipeline: boolean;
  /** 组内最近更新时间（ISO） */
  latestUpdatedAt: string;
}

export interface SessionCleanupPreviewState {
  conversationId: string;
  olderThanDays: number;
  affectedCount: number;
  freedBytes: number;
}

export interface SessionsMasterDetailTabProps {
  overview: GlobalOverviewPayload | null;
  transport: WorkbenchTransport | null;
  snapshot: WorkbenchSnapshot | null;
  /** 宿主模式：http=浏览器 Web 工作台（点击可刷新页面），mcp-app=侧栏面板（不 reload 以免丢草稿） */
  hostMode?: UiHostCapabilities['mode'];
  /** 面板当前关联的主会话 ID；undefined 表示独立浏览器 Web 未关联主会话 */
  boundConversationId?: string;
  busyKey: string;
  setBusyKey: React.Dispatch<React.SetStateAction<string>>;
  notify: (msg: string) => void;
  applyOverview: (
    ov: GlobalOverviewPayload,
    opts?: { forceSettings?: boolean; forceProfiles?: boolean },
  ) => void;
  onRefresh: (forceProbe?: boolean) => Promise<void>;
  onReplay: (target: {
    pipelineId: string;
    title: string;
    hostConversationTitle?: string;
  }) => void;
  onOpenWorkspace?: (target: {
    pipelineId: string;
    title: string;
    hostConversationTitle?: string;
  }) => void;
  /** v1.6.0 全部会话主从两栏：左栏当前选中的主会话 key（空串走默认规则） */
  selectedGroupKey: string;
  setSelectedGroupKey: React.Dispatch<React.SetStateAction<string>>;
  /** v1.6.1 右侧选中主会话定向清理：时间阈值（天，默认一周前 = 7） */
  sessionCleanupDays: number;
  setSessionCleanupDays: React.Dispatch<React.SetStateAction<number>>;
  /** v1.6.1 定向清理 dryRun 预览结果（待用户确认） */
  sessionCleanupPreview: SessionCleanupPreviewState | null;
  setSessionCleanupPreview: React.Dispatch<
    React.SetStateAction<SessionCleanupPreviewState | null>
  >;
  /** v1.5.1 全部会话：顶层按 Harness 分类筛选（默认选中全部） */
  harnessFilter: HarnessCategoryKey;
  setHarnessFilter: React.Dispatch<React.SetStateAction<HarnessCategoryKey>>;
  /* 全部会话 Tab：历史流水线删除确认 */
  pendingDeleteId: string;
  setPendingDeleteId: React.Dispatch<React.SetStateAction<string>>;
}

export function SessionsMasterDetailTab({
  overview,
  transport,
  snapshot,
  hostMode = 'mcp-app',
  boundConversationId,
  busyKey,
  setBusyKey,
  notify,
  applyOverview,
  onRefresh,
  onReplay,
  onOpenWorkspace,
  selectedGroupKey,
  setSelectedGroupKey,
  sessionCleanupDays,
  setSessionCleanupDays,
  sessionCleanupPreview,
  setSessionCleanupPreview,
  harnessFilter,
  setHarnessFilter,
  pendingDeleteId,
  setPendingDeleteId,
}: SessionsMasterDetailTabProps): React.ReactElement {
  /** 面板当前关联的主会话 ID；undefined 表示独立浏览器 Web 未关联主会话 */
  const boundConv = boundConversationId ?? snapshot?.scopedConversationId;
  const openWorkspaceOrFallback = onOpenWorkspace ?? onReplay;

  /* ------------------------------ 全部会话：模型与清理 ------------------------------ */

  const overviewModel = useMemo(() => {
    const pipelines = overview?.pipelines ?? [];
    const sessions = overview?.sessions ?? [];
    const lifecycle = overview?.lifecycle;
    const lifeByPipeline = new Map<string, LifecycleScanItem>();
    for (const item of lifecycle?.items ?? []) {
      lifeByPipeline.set(item.pipelineId, item);
    }
    const sessionByConv = new Map<string, SessionMonitorEntry>();
    for (const entry of sessions) {
      sessionByConv.set(entry.conversationId, entry);
    }
    const profileMap = new Map<string, RatioProfile>();
    for (const profile of overview?.config?.profiles ?? []) {
      profileMap.set(profile.id, profile);
    }

    const billingMap = overview?.pipelineBilling ?? {};
    const groupMap = new Map<string, PipelineGroupData>();
    const groupTitleCandidates = new Map<string, Array<string | undefined>>();
    for (const pipeline of pipelines) {
      const life = lifeByPipeline.get(pipeline.id);
      const rawConversationId = (
        pipeline.hostConversationId ??
        life?.conversationId ??
        ''
      ).trim();
      const conversationId = rawConversationId || undefined;
      // v1.5.0：按 hostConversationId || 'standalone' 聚合成「主会话 → 旗下 N 条流水线」分组
      const key = conversationId || 'standalone';
      const session = conversationId
        ? sessionByConv.get(conversationId)
        : undefined;
      const hostKind =
        (pipeline.hostKind ?? '').trim() ||
        (billingMap[pipeline.id]?.hostKind ?? '').trim();
      let group = groupMap.get(key);
      if (!group) {
        group = {
          key,
          ...(conversationId ? { conversationId } : {}),
          title: '',
          ...(hostKind ? { hostKind } : {}),
          ...(session ? { session } : {}),
          rows: [],
          runningAgents: 0,
          hasActivePipeline: false,
          latestUpdatedAt: '',
        };
        groupMap.set(key, group);
        groupTitleCandidates.set(key, []);
      } else {
        if (!group.hostKind && hostKind) group.hostKind = hostKind;
        if (!group.session && session) group.session = session;
      }
      groupTitleCandidates
        .get(key)
        ?.push(
          pipeline.hostConversationTitle,
          life?.conversationTitle,
          session?.conversationTitle,
        );
      group.rows.push({
        pipeline,
        life,
        session,
        isActivePipeline: Boolean(
          session && session.activePipelineId === pipeline.id,
        ),
        billing: billingMap[pipeline.id],
      });
    }

    const rowRunningAgents = (row: PipelineRowData): number => {
      const value =
        row.life?.runningAgents ??
        (row.isActivePipeline ? row.session?.runningAgents ?? 0 : 0);
      return Number.isFinite(value) ? value : 0;
    };
    const rowIsRunning = (row: PipelineRowData): boolean =>
      row.pipeline.status === 'active' ||
      row.isActivePipeline ||
      rowRunningAgents(row) > 0;

    const groups = Array.from(groupMap.values());
    for (const group of groups) {
      // v1.6.0：组内流水线「运行中优先 + 最新在前」
      group.rows.sort((a, b) => {
        const aRunning = rowIsRunning(a);
        const bRunning = rowIsRunning(b);
        if (aRunning !== bRunning) return aRunning ? -1 : 1;
        const updated = (b.pipeline.updatedAt ?? '').localeCompare(
          a.pipeline.updatedAt ?? '',
        );
        if (updated !== 0) return updated;
        return (b.pipeline.createdAt ?? '').localeCompare(
          a.pipeline.createdAt ?? '',
        );
      });
      const hostLabel = hostKindLabel(group.hostKind);
      group.title = resolveHostConversationTitle(
        groupTitleCandidates.get(group.key) ?? [],
        hostLabel,
        !group.conversationId,
      );
      let runningAgents = 0;
      let hasActivePipeline = false;
      let latestUpdatedAt = '';
      for (const row of group.rows) {
        runningAgents += rowRunningAgents(row);
        if (row.pipeline.status === 'active' || row.isActivePipeline) {
          hasActivePipeline = true;
        }
        if ((row.pipeline.updatedAt ?? '') > latestUpdatedAt) {
          latestUpdatedAt = row.pipeline.updatedAt ?? '';
        }
        row.groupTitle = group.title;
      }
      group.runningAgents = runningAgents || group.session?.runningAgents || 0;
      group.hasActivePipeline = hasActivePipeline;
      group.latestUpdatedAt = latestUpdatedAt;
    }
    // v1.6.1：组间严格三级排序 — ① 当前会话永远第一 → ② 活跃运行中优先（按运行中子 Agent 数倒序） → ③ 最近更新时间倒序
    const currentConvId = (
      boundConversationId ??
      snapshot?.scopedConversationId ??
      ''
    ).trim();
    const sortedGroups = [...groups].sort((a, b) => {
      const aCurrent = Boolean(
        currentConvId && a.conversationId && a.conversationId === currentConvId,
      );
      const bCurrent = Boolean(
        currentConvId && b.conversationId && b.conversationId === currentConvId,
      );
      if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
      const aRunning = a.runningAgents > 0;
      const bRunning = b.runningAgents > 0;
      if (aRunning !== bRunning) return aRunning ? -1 : 1;
      if (aRunning && bRunning && b.runningAgents !== a.runningAgents) {
        return b.runningAgents - a.runningAgents;
      }
      const updated = b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
      if (updated !== 0) return updated;
      return (b.rows[0]?.pipeline.createdAt ?? '').localeCompare(
        a.rows[0]?.pipeline.createdAt ?? '',
      );
    });

    const kpi = {
      /** 全部主会话总数（与左栏主会话列表、Harness 筛选胶囊同一口径） */
      sessionCount: sortedGroups.length,
      /** 当前存在活跃运行中子 Agent 的主会话数（与左栏列表 runningAgents > 0 口径完全一致） */
      runningSessions: sortedGroups.filter((group) => group.runningAgents > 0)
        .length,
      /** 运行中子 Agent 总数（与左栏各主会话 runningAgents 之和完全一致） */
      runningAgents: sortedGroups.reduce(
        (sum, group) => sum + group.runningAgents,
        0,
      ),
    };
    return { groups: sortedGroups, kpi, profileMap };
  }, [overview, boundConversationId, snapshot?.scopedConversationId]);

  const runCleanup = async (
    action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline',
    pipelineId?: string,
  ) => {
    if (!transport) return;
    setBusyKey(`cleanup:${action}:${pipelineId ?? 'all'}`);
    try {
      const res = await transport.runLifecycleCleanup({
        action,
        ...(pipelineId ? { pipelineId } : {}),
        dryRun: false,
      });
      if (res.overview && Array.isArray(res.overview.pipelines)) {
        applyOverview(res.overview, {});
      } else {
        await onRefresh(false);
      }
      notify(
        res.message ||
          (action === 'delete_pipeline'
            ? '已删除历史流水线（0 主 AI Token）'
            : '清理完成（0 主 AI Token）'),
      );
      setPendingDeleteId('');
    } catch (err) {
      notify(
        `${action === 'delete_pipeline' ? '删除流水线' : '清理'}失败：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      setBusyKey('');
    }
  };

  /* ------------------ v1.6.1：右侧选中主会话定向清理（dryRun 预览 → 内联确认 → 刷新） ------------------ */

  const handleSessionCleanupPreview = async (group: PipelineGroupData) => {
    if (!transport) return;
    const conversationId = (group.conversationId ?? '').trim();
    if (!conversationId) {
      notify('历史匿名分组未关联会话 ID，无法按会话定向清理');
      return;
    }
    setBusyKey('session-cleanup:preview');
    setSessionCleanupPreview(null);
    try {
      const res = await transport.runCleanup({
        conversationId,
        olderThanDays: sessionCleanupDays,
        dryRun: true,
      });
      if (res.affectedCount <= 0) {
        notify(
          `该会话下暂无超过 ${sessionCleanupDays} 天的历史流水线（运行中已自动跳过）`,
        );
        return;
      }
      setSessionCleanupPreview({
        conversationId,
        olderThanDays: sessionCleanupDays,
        affectedCount: res.affectedCount,
        freedBytes: res.freedBytes,
      });
    } catch (err) {
      notify(
        `预览按会话清理失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleSessionCleanupConfirm = async () => {
    if (!transport || !sessionCleanupPreview) return;
    const preview = sessionCleanupPreview;
    setBusyKey('session-cleanup:apply');
    try {
      const res = await transport.runCleanup({
        conversationId: preview.conversationId,
        olderThanDays: preview.olderThanDays,
        dryRun: false,
      });
      setSessionCleanupPreview(null);
      if (res.overview && Array.isArray(res.overview.pipelines)) {
        applyOverview(res.overview, {});
      } else {
        await onRefresh(false);
      }
      notify(
        res.message ||
          `已清理 ${res.affectedCount} 条历史流水线（释放 ${formatByteSize(res.freedBytes)}）`,
      );
    } catch (err) {
      notify(`按会话清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  /** v1.6.1：短 ID 复制药丸（失败时兜底选中会话 ID 文本） */
  const copyText = async (text: string, okMessage?: string) => {
    await copyTextWithFallback(text, notify, okMessage);
  };

  /** v1.6.0 右栏单条流水线：状态圆点 + 完整标题 + 状态徽标 + 档位 + 子 Agent 数 + 更新时间 + 查看详情/进入工作台 */
  const renderSessionPipelineRow = (row: PipelineRowData) => {
    const { profileMap } = overviewModel;
    const { pipeline, life, session, isActivePipeline } = row;
    const profile = profileMap.get(pipeline.profileId);
    const profileName = profile?.name ?? pipeline.profileId;
    const runningAgents =
      life?.runningAgents ??
      (isActivePipeline ? session?.runningAgents ?? 0 : 0);
    const agentCount =
      (typeof row.billing?.agentCount === 'number' && row.billing.agentCount > 0
        ? row.billing.agentCount
        : pipeline.agentIds?.length ?? 0) || runningAgents;
    const hostDeleted = life?.hostState === 'missing';
    const status = getPipelineDisplayStatus({
      status: pipeline.status,
      runningAgents,
    });
    const statusCls = pipelineDisplayToneClass(status.tone);
    const canDelete = pipeline.status !== 'active' && runningAgents === 0;
    const busyCleanup = busyKey === `cleanup:delete_pipeline:${pipeline.id}`;
    const decision = resolvePipelineOpenDecision(pipeline, {
      hostMode,
      boundConversationId: boundConv,
    });
    const isWorkspace = decision.kind === 'workspace';
    const openTarget = {
      pipelineId: pipeline.id,
      title: pipeline.title,
      hostConversationTitle:
        row.groupTitle ?? pipeline.hostConversationTitle ?? undefined,
    };
    const rowTitle = [
      life?.reason ?? '',
      pipeline.updatedAt ? `更新时间 ${formatDateTime(pipeline.updatedAt)}` : '',
      `档位 ${profileName}`,
      `子 Agent ${agentCount}（运行中 ${runningAgents}）`,
    ]
      .filter(Boolean)
      .join('\n');
    return (
      <div
        className={`gc-pipeline-item ${hostDeleted ? 'gc-row-orphan' : ''}`}
        role="listitem"
        key={pipeline.id}
        title={rowTitle}
      >
        <span
          className={`gc-tree-status-dot ${statusCls}`}
          title={`状态：${status.label}`}
          aria-label={`状态：${status.label}`}
        />
        <div className="gc-pipeline-item-main">
          <div className="gc-pipeline-item-head">
            <span className="gc-pipeline-title" title={pipeline.title}>
              {pipeline.title}
            </span>
            <span className={`badge ${statusCls}`} title={`状态：${status.label}`}>
              {status.label}
            </span>
            {isActivePipeline && (
              <span className="badge cheap" title="当前会话活跃流水线">
                活跃
              </span>
            )}
            {hostDeleted && (
              <span className="badge over" title="宿主会话目录已删除">
                宿主已删
              </span>
            )}
          </div>
          <div className="gc-pipeline-item-meta">
            <span className="gc-tree-chip" title={`档位：${profileName}`}>
              {profileName}
            </span>
            <span title={`子 Agent 总数 ${agentCount} · 运行中 ${runningAgents}`}>
              子 Agent {agentCount}
              {runningAgents > 0 ? ` · 运行 ${runningAgents}` : ''}
            </span>
            <span className="gc-muted" title={`更新时间 ${pipeline.updatedAt}`}>
              {formatUpdatedAt(pipeline.updatedAt)}
            </span>
          </div>
        </div>
        <div className="gc-pipeline-item-actions">
          <button
            type="button"
            className={isWorkspace ? 'gc-open-workspace' : ''}
            onClick={() => {
              if (isWorkspace) {
                openWorkspaceOrFallback(openTarget);
              } else {
                onReplay(openTarget);
              }
            }}
            title={decision.hint}
          >
            查看详情
          </button>
          {canDelete &&
            (pendingDeleteId === pipeline.id ? (
              <>
                <button
                  type="button"
                  className="warn"
                  disabled={busyCleanup}
                  onClick={() => void runCleanup('delete_pipeline', pipeline.id)}
                >
                  {busyCleanup ? '删除中...' : '确认删除'}
                </button>
                <button type="button" onClick={() => setPendingDeleteId('')}>
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="gc-ghost-danger"
                disabled={Boolean(busyKey)}
                onClick={() => setPendingDeleteId(pipeline.id)}
                title="仅可删除非活跃且无运行中子 Agent 的历史流水线"
              >
                删除
              </button>
            ))}
        </div>
      </div>
    );
  };

  const { groups, kpi } = overviewModel;
  const harnessFilters = buildHarnessCategoryFilters(groups);
  const activeHarnessFilter: HarnessCategoryKey = harnessFilters.some(
    (item) => item.key === harnessFilter,
  )
    ? harnessFilter
    : 'all';
  const visibleGroups = filterByHarnessCategory(groups, activeHarnessFilter);
  const boundGroup = boundConv
    ? visibleGroups.find((group) => group.conversationId === boundConv)
    : undefined;
  const defaultSelectedGroup =
    boundGroup ??
    visibleGroups.find(
      (group) => group.runningAgents > 0 || group.hasActivePipeline,
    ) ??
    visibleGroups[0];
  const selectedGroup =
    visibleGroups.find((group) => group.key === selectedGroupKey) ??
    defaultSelectedGroup;
  const selectedHostLabel = selectedGroup
    ? hostKindLabel(selectedGroup.hostKind)
    : '';
  const selectedDisplayTitle = selectedGroup
    ? stripRedundantHostSessionPrefix(selectedGroup.title, selectedGroup.hostKind)
    : '';
  const selectedShortId = formatShortSessionId(selectedGroup?.conversationId);
  /** v1.6.1：清理按钮短会话名（最多 10 字，避免撑破头部排版） */
  const cleanupShortLabel =
    truncateLabel(selectedDisplayTitle, 10) || selectedShortId || '主会话';
  /** v1.6.1：仅当预览结果属于当前选中主会话与当前阈值时才展示确认条 */
  const pendingSessionCleanup =
    sessionCleanupPreview &&
    selectedGroup?.conversationId &&
    sessionCleanupPreview.conversationId === selectedGroup.conversationId &&
    sessionCleanupPreview.olderThanDays === sessionCleanupDays
      ? sessionCleanupPreview
      : null;

  return (
    <div className="gc-tab-panel">
      {/* v2.0.0：复制 Codex 右侧同屏自动跟随地址 */}
      <CodexFollowCopyBar notify={notify} />

      <div className="gc-kpi-row gc-kpi-row-two">
        <div className="gc-kpi-card">
          <span className="gc-kpi-label">主会话数</span>
          <strong className="gc-kpi-value">{kpi.sessionCount}</strong>
          <span className="gc-kpi-sub">全部主会话总数</span>
        </div>
        <div className="gc-kpi-card">
          <span className="gc-kpi-label">运行中会话</span>
          <strong className="gc-kpi-value">{kpi.runningSessions}</strong>
          <span className="gc-kpi-sub">
            运行中子 Agent {kpi.runningAgents} 个
          </span>
        </div>
      </div>

      <div className="gc-section-head">
        <div className="gc-section-head-main">
          <h3>全部会话（{groups.length}）</h3>
          <div
            className="gc-harness-filter"
            role="tablist"
            aria-label="按 Harness 分类筛选主会话"
          >
            {harnessFilters.map((item) => {
              const active = item.key === activeHarnessFilter;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`gc-harness-filter-pill ${
                    active ? 'active' : ''
                  }`}
                  title={
                    item.key === 'all'
                      ? `显示全部 Harness 主会话（${item.count}）`
                      : `仅显示 ${item.label} 主会话（${item.count}）`
                  }
                  onClick={() => setHarnessFilter(item.key)}
                >
                  {item.label} ({item.count})
                </button>
              );
            })}
          </div>
        </div>
        <span className="gc-muted">
          左主会话列表 → 右旗下流水线（仅展示选中主会话 · 运行中/最新在前）
        </span>
      </div>

      {visibleGroups.length === 0 ? (
        <div className="gc-empty">
          {groups.length === 0
            ? '暂无历史流水线记录。'
            : '当前 Harness 分类下暂无主会话记录。'}
        </div>
      ) : (
        <div className="gc-sessions-split">
          <aside className="gc-session-list-pane" aria-label="主会话列表">
            <div
              className="gc-session-list"
              role="listbox"
              aria-label="主会话列表"
            >
              {visibleGroups.map((group) => {
                const isSelected = selectedGroup?.key === group.key;
                const isCurrentSession = Boolean(
                  boundConv &&
                    group.conversationId &&
                    group.conversationId === boundConv,
                );
                const hostLabel = hostKindLabel(group.hostKind);
                const displayTitle = stripRedundantHostSessionPrefix(
                  group.title,
                  group.hostKind,
                );
                const shortSessionId = formatShortSessionId(group.conversationId);
                return (
                  <div
                    key={group.key}
                    className={`gc-session-item ${
                      isSelected ? 'selected' : ''
                    } ${isCurrentSession ? 'current-session' : ''}`}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={0}
                    title={group.title}
                    onClick={() => {
                      setSelectedGroupKey(group.key);
                      setSessionCleanupPreview(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setSelectedGroupKey(group.key);
                        setSessionCleanupPreview(null);
                      }
                    }}
                  >
                    <div className="gc-session-item-top">
                      <span
                        className={`gc-host-badge ${
                          group.conversationId ? '' : 'standalone'
                        }`}
                        title={
                          group.conversationId
                            ? `宿主：${hostLabel}`
                            : '独立流水线（未关联主会话）'
                        }
                      >
                        {group.conversationId ? hostLabel : '独立'}
                      </span>
                      <strong className="gc-session-item-name">
                        {displayTitle}
                      </strong>
                      {isCurrentSession && (
                        <span
                          className="gc-current-session-tag"
                          title="当前 AI 自动关联的主会话"
                        >
                          当前
                        </span>
                      )}
                    </div>
                    <div className="gc-session-item-sub">
                      {group.conversationId && shortSessionId && (
                        <span
                          className="gc-host-session-id"
                          role="button"
                          tabIndex={0}
                          title={`Harness 会话 ID：${group.conversationId}（点击复制完整 ID）`}
                          aria-label={`复制完整 Harness 会话 ID：${group.conversationId}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedGroupKey(group.key);
                            setSessionCleanupPreview(null);
                            void copyText(
                              group.conversationId ?? '',
                              '已复制会话 ID',
                            );
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              event.stopPropagation();
                              setSelectedGroupKey(group.key);
                              setSessionCleanupPreview(null);
                              void copyText(
                                group.conversationId ?? '',
                                '已复制会话 ID',
                              );
                            }
                          }}
                        >
                          {shortSessionId}
                        </span>
                      )}
                      <span className="gc-session-item-count">
                        {group.rows.length} 条流水线
                      </span>
                      {group.runningAgents > 0 && (
                        <span
                          className="gc-session-running-dot"
                          title={`运行中子 Agent ${group.runningAgents} 个`}
                        >
                          <i aria-hidden="true" />
                          运行中 {group.runningAgents}
                        </span>
                      )}
                      <span
                        className="gc-session-item-updated"
                        title={`最近更新 ${group.latestUpdatedAt || '—'}`}
                      >
                        更新 {formatUpdatedAt(group.latestUpdatedAt)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </aside>
          <section
            className="gc-session-detail-pane"
            aria-label="当前选中主会话旗下流水线"
          >
            {selectedGroup ? (
              <>
                <header className="gc-session-pane-head">
                  <div className="gc-session-pane-head-row">
                    <div className="gc-session-pane-head-main">
                      <span
                        className={`gc-host-badge ${
                          selectedGroup.conversationId ? '' : 'standalone'
                        }`}
                        title={
                          selectedGroup.conversationId
                            ? `宿主：${selectedHostLabel}`
                            : '独立流水线（未关联主会话）'
                        }
                      >
                        {selectedGroup.conversationId ? selectedHostLabel : '独立'}
                      </span>
                      <strong className="gc-session-pane-name">
                        {selectedDisplayTitle}
                      </strong>
                      {selectedGroup.conversationId && selectedShortId && (
                        <span
                          className="gc-host-session-id"
                          role="button"
                          tabIndex={0}
                          title={`Harness 会话 ID：${selectedGroup.conversationId}（点击复制完整 ID）`}
                          aria-label={`复制完整 Harness 会话 ID：${selectedGroup.conversationId}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void copyText(
                              selectedGroup.conversationId ?? '',
                              '已复制会话 ID',
                            );
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              event.stopPropagation();
                              void copyText(
                                selectedGroup.conversationId ?? '',
                                '已复制会话 ID',
                              );
                            }
                          }}
                        >
                          {selectedShortId}
                        </span>
                      )}
                    </div>
                    <div className="gc-session-pane-head-tools">
                      <select
                        className="gc-session-cleanup-select"
                        value={String(sessionCleanupDays)}
                        aria-label="按会话清理历史流水线的时间阈值"
                        title="按会话定向清理历史流水线的超龄阈值（运行中自动跳过）"
                        onChange={(event) => {
                          setSessionCleanupDays(Number(event.target.value));
                          setSessionCleanupPreview(null);
                        }}
                      >
                        {SESSION_CLEANUP_DAY_OPTIONS.map(([days, label]) => (
                          <option key={days} value={String(days)}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="gc-session-cleanup-btn"
                        disabled={
                          !selectedGroup.conversationId ||
                          busyKey === 'session-cleanup:preview' ||
                          busyKey === 'session-cleanup:apply'
                        }
                        title={
                          selectedGroup.conversationId
                            ? `清理该会话下超过 ${sessionCleanupDays} 天的历史流水线（运行中已自动跳过）`
                            : '历史匿名分组未关联会话 ID，无法按会话定向清理'
                        }
                        onClick={() =>
                          void handleSessionCleanupPreview(selectedGroup)
                        }
                      >
                        {busyKey === 'session-cleanup:preview'
                          ? '预览中...'
                          : `清理 [${cleanupShortLabel}]`}
                      </button>
                    </div>
                  </div>
                  {pendingSessionCleanup && (
                    <div className="wp-confirm-row gc-session-cleanup-confirm">
                      <span>
                        该会话下可清理 {pendingSessionCleanup.affectedCount} 条超过{' '}
                        {pendingSessionCleanup.olderThanDays} 天的历史流水线（释放{' '}
                        {formatByteSize(pendingSessionCleanup.freedBytes)}）
                      </span>
                      <button
                        type="button"
                        className="warn"
                        disabled={busyKey === 'session-cleanup:apply'}
                        onClick={() => void handleSessionCleanupConfirm()}
                      >
                        {busyKey === 'session-cleanup:apply'
                          ? '清理中...'
                          : `确认清理 ${pendingSessionCleanup.affectedCount} 条（释放 ${formatByteSize(pendingSessionCleanup.freedBytes)}）`}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSessionCleanupPreview(null)}
                      >
                        取消
                      </button>
                    </div>
                  )}
                  <div className="gc-session-pane-meta">
                    <span>共 {selectedGroup.rows.length} 条流水线</span>
                    {selectedGroup.runningAgents > 0 && (
                      <span className="gc-session-running-dot">
                        <i aria-hidden="true" />
                        运行中子 Agent {selectedGroup.runningAgents}
                      </span>
                    )}
                    <span
                      title={`最近更新 ${selectedGroup.latestUpdatedAt || '—'}`}
                    >
                      最近更新 {formatUpdatedAt(selectedGroup.latestUpdatedAt)}
                    </span>
                  </div>
                  {selectedGroup.conversationId && (
                    <div
                      className="gc-session-pane-id gc-mono"
                      data-session-id={selectedGroup.conversationId}
                      title={`完整 Harness 会话 ID：${selectedGroup.conversationId}`}
                    >
                      ID：{selectedGroup.conversationId}
                    </div>
                  )}
                </header>
                <div
                  className="gc-pipeline-list"
                  role="list"
                  aria-label={`${selectedDisplayTitle} 旗下流水线`}
                >
                  {selectedGroup.rows.map((row) =>
                    renderSessionPipelineRow(row),
                  )}
                </div>
              </>
            ) : (
              <div className="gc-empty">请选择左侧主会话查看旗下流水线。</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
