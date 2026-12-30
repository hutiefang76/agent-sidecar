import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  GlobalOverviewPayload,
  PipelinePhase,
  RatioProfile,
  ReasoningEffort,
  RetentionConfig,
  RetryPolicyConfig,
  RoleSpec,
  RuntimeGuardConfig,
  TelemetryConfig,
  WorkbenchSnapshot,
  WorkflowPreset,
} from '../src/shared/types.js';
import type {
  RoleSpecV110Extras,
  UiHostCapabilities,
  WorkbenchTransport,
} from './transport.js';
import { DEFAULT_HTTP_WORKBENCH_URL } from './transport.js';
import { APP_VERSION } from '../src/shared/version.js';
import { AnalyticsView } from './AnalyticsView.js';
import {
  hasNewerUiVersion,
  isServerVersionNewer,
  type HarnessCategoryKey,
} from './pipeline-helpers.js';
import {
  SessionsMasterDetailTab,
  type SessionCleanupPreviewState,
} from './console/SessionsMasterDetailTab.js';
import {
  EMPTY_API_FORM,
  EMPTY_CLI_FORM,
  LocalAdaptersTab,
  computeAgentItems,
  type ApiFormState,
  type CliFormState,
} from './console/LocalAdaptersTab.js';
import {
  FALLBACK_WORKFLOW_PRESETS,
  WorkflowPresetsPanel,
  normalizeWorkflowPresetList,
  type PresetDialogState,
} from './console/WorkflowPresetsPanel.js';
import {
  cloneDeep,
  copyTextWithFallback,
  costTierLabel,
  errorMessage,
  formatClockTime,
  normalizeRetentionClient,
  normalizeRetryPolicyClient,
  normalizeRuntimeClient,
  normalizeTelemetryClient,
  parsePositiveInt,
  shortId,
  type RuntimeDraft,
} from './console/shared.js';
import './workflow-presets.css';

export { hasNewerUiVersion, isServerVersionNewer };
export { CODEX_FOLLOW_URL, resolveCliInstallHint } from './console/LocalAdaptersTab.js';

/* ------------------ v1.4.0 本机 Agent 红点已读契约（与 ui/App.tsx 共享） ------------------ */

/** 与 ui/App.tsx 共享的 localStorage key：本机 Agent 候选红点已读记录 */
export const CLI_BADGE_SEEN_STORAGE_KEY = 'pinhaofan_cli_badge_seen_v1';
/** 红点静默冷却期：7 天 */
export const CLI_BADGE_SEEN_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
/** 已读状态更新时派发的自定义事件，便于 App 壳层同步清除「⚙ 总控」红点 */
export const CLI_BADGE_SEEN_EVENT = 'pinhaofan:cli-badge-seen';

export interface CliBadgeSeenState {
  seenAt: number;
  seenIds: string[];
}

/** 读取本机 Agent 红点已读状态（容错无痕/禁存储环境与损坏数据） */
export function readCliBadgeSeenState(): CliBadgeSeenState {
  const empty: CliBadgeSeenState = { seenAt: 0, seenIds: [] };
  try {
    const raw = window.localStorage.getItem(CLI_BADGE_SEEN_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<CliBadgeSeenState> | null;
    if (!parsed || typeof parsed !== 'object') return empty;
    const seenAt =
      typeof parsed.seenAt === 'number' && Number.isFinite(parsed.seenAt)
        ? parsed.seenAt
        : 0;
    const seenIds = Array.isArray(parsed.seenIds)
      ? Array.from(
          new Set(
            parsed.seenIds.filter(
              (id): id is string =>
                typeof id === 'string' && id.trim().length > 0,
            ),
          ),
        )
      : [];
    return { seenAt, seenIds };
  } catch {
    return empty;
  }
}

/** 合并写入本机 Agent 红点已读状态（7 天冷却期内合并 seenIds，并刷新 seenAt） */
export function markCliBadgeSeen(
  ids: string[],
  now: number = Date.now(),
): CliBadgeSeenState {
  const prev = readCliBadgeSeenState();
  const stillCooling =
    prev.seenAt > 0 && now - prev.seenAt < CLI_BADGE_SEEN_COOLDOWN_MS;
  const merged = new Set<string>(stillCooling ? prev.seenIds : []);
  for (const id of ids) {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (trimmed) merged.add(trimmed);
  }
  const next: CliBadgeSeenState = {
    seenAt: now,
    seenIds: Array.from(merged),
  };
  try {
    window.localStorage.setItem(
      CLI_BADGE_SEEN_STORAGE_KEY,
      JSON.stringify(next),
    );
  } catch {
    // 忽略无痕/禁存储环境
  }
  try {
    window.dispatchEvent(new CustomEvent(CLI_BADGE_SEEN_EVENT, { detail: next }));
  } catch {
    // 忽略事件派发失败（旧环境）
  }
  return next;
}

/**
 * 判断是否展示「本机 Agent」页签的克制柔和圆点：
 * - 7 天冷却期内且候选 CLI 均已看过（或已写入聚合占位 ID）→ 不显示；
 * - 存在 7 天内全新的未见过候选 CLI，或距上次查看已满 7 天 → 显示柔和圆点。
 */
export function shouldShowCliBadgeDot(
  candidateIds: string[],
  seen: CliBadgeSeenState,
  now: number = Date.now(),
): boolean {
  if (candidateIds.length === 0) return false;
  const withinCooldown =
    seen.seenAt > 0 && now - seen.seenAt < CLI_BADGE_SEEN_COOLDOWN_MS;
  if (!withinCooldown) return true;
  const seenSet = new Set(seen.seenIds);
  // 与 App 壳层共享的聚合占位 ID：7 天冷却期内视为已读，避免红点反复复活
  if (seenSet.has('newly-discovered-cli')) return false;
  return candidateIds.some((id) => !seenSet.has(id));
}

const GC_TABS: Array<[GcTab, string]> = [
  ['sessions', '全部会话'],
  ['analytics', '数据分析'],
  ['profiles', '拼法与角色'],
  ['agents', '本机 Agent'],
  ['governance', '治理与维护'],
];
export type GcTab = 'sessions' | 'analytics' | 'profiles' | 'agents' | 'governance';

type TelemetrySwitchKey =
  | 'traceEnabled'
  | 'evalEnabled'
  | 'crossSessionMonitorEnabled'
  | 'supervisorEnabled';

const PHASES: Array<{ id: PipelinePhase; label: string }> = [
  { id: 'plan', label: '调研规划' },
  { id: 'implement', label: '编码实现' },
  { id: 'repair', label: '报错修复' },
  { id: 'test', label: '编写测试' },
  { id: 'review', label: '代码审核' },
];

const EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

const TELEMETRY_SWITCHES: Array<{
  key: TelemetrySwitchKey;
  label: string;
  desc: string;
}> = [
  { key: 'traceEnabled', label: '链路追踪', desc: '记录 Span 瀑布到 traces.jsonl' },
  { key: 'evalEnabled', label: '0-Token 测评', desc: '本地规则打分与异常检查' },
  { key: 'crossSessionMonitorEnabled', label: '跨会话监控', desc: '汇总全部宿主会话活跃状态' },
  { key: 'supervisorEnabled', label: '主 AI 监督提醒', desc: '监控主 AI 消耗与绕过行为' },
];

const RETENTION_DAY_OPTIONS: Array<[number, string]> = [
  [30, '30 天'],
  [90, '90 天'],
  [180, '180 天（默认半年）'],
  [365, '365 天'],
  [0, '永不'],
];

const AUTO_PROBE_OPTIONS: Array<[number, string]> = [
  [24, '每 24 小时'],
  [72, '每 72 小时'],
  [0, '关闭'],
];

const SLIDER_PRESETS = [1, 10, 20, 30, 60, 80];

interface UpgradeDisplay {
  ok?: boolean;
  message: string;
  hasUpdate?: boolean;
  currentVersion?: string;
  sourceVersion?: string;
}

export interface GlobalConsoleProps {
  transport: WorkbenchTransport | null;
  snapshot: WorkbenchSnapshot | null;
  /** 宿主模式：http=浏览器 Web 工作台（点击可刷新页面），mcp-app=侧栏面板（不 reload 以免丢草稿） */
  hostMode?: UiHostCapabilities['mode'];
  /** 本面板是否已自动关联单一主会话（Antigravity 侧边栏关联本会话） */
  hasBoundSession?: boolean;
  /** 面板当前关联的主会话 ID；undefined 表示独立浏览器 Web 未关联主会话 */
  boundConversationId?: string;
  /** 是否可返回流水线工作台（有已打开的流水线详情 / 工作台数据） */
  canExit?: boolean;
  /** v2.0.0：首次空态引导直达指定页签（缺省 sessions） */
  initialTab?: GcTab;
  onExit: () => void;
  onReplay: (target: {
    pipelineId: string;
    title: string;
    hostConversationTitle?: string;
  }) => void;
  /** 以可交互工作台模式打开活跃流水线（独立 Web 未关联主会话 / 本会话活跃） */
  onOpenWorkspace?: (target: {
    pipelineId: string;
    title: string;
    hostConversationTitle?: string;
  }) => void;
  /** 0% 主 AI 外部主 Agent 直派成功后进入实时 Swarm 流程图观战（v1.6.0 直派表单已删除，保留字段兼容 App 壳层） */
  onWatchSwarm: (target: {
    pipelineId: string;
    title: string;
    hostConversationTitle?: string;
  }) => void;
  notify: (msg: string) => void;
}

/** v2.0.0：AgentSidecar 总控与设置中心：全部操作走 0-Token 私有 UI 接口 */
export function GlobalConsole({
  transport,
  snapshot,
  hostMode = 'mcp-app',
  hasBoundSession,
  boundConversationId,
  canExit,
  initialTab,
  onExit,
  onReplay,
  onOpenWorkspace,
  notify,
}: GlobalConsoleProps): React.ReactElement {
  const snapshotRef = useRef<WorkbenchSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const [tab, setTab] = useState<GcTab>(initialTab ?? 'sessions');
  /** v2.0.0：外部指定页签变化时同步切换（如首次空态引导直达「本机 Agent」） */
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  const [overview, setOverview] = useState<GlobalOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [lastRefreshedAt, setLastRefreshedAt] = useState('');
  /** v1.6.0 全部会话主从两栏：左栏当前选中的主会话 key（空串走默认规则） */
  const [selectedGroupKey, setSelectedGroupKey] = useState('');
  /** v1.6.1 右侧选中主会话定向清理：时间阈值（天，默认一周前 = 7） */
  const [sessionCleanupDays, setSessionCleanupDays] = useState<number>(7);
  /** v1.6.1 定向清理 dryRun 预览结果（待用户确认） */
  const [sessionCleanupPreview, setSessionCleanupPreview] =
    useState<SessionCleanupPreviewState | null>(null);
  /** v1.5.1 全部会话：顶层按 Harness 分类筛选（默认选中全部） */
  const [harnessFilter, setHarnessFilter] = useState<HarnessCategoryKey>('all');

  /* 全部会话 Tab：历史流水线删除确认 */
  const [pendingDeleteId, setPendingDeleteId] = useState('');

  /* 拼法与角色 Tab */
  const [draftProfiles, setDraftProfiles] = useState<RatioProfile[]>([]);
  const [draftRoles, setDraftRoles] = useState<RoleSpec[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [defaultProfileId, setDefaultProfileId] = useState<string>('ratio-10');
  const [retryPolicyDraft, setRetryPolicyDraft] = useState<RetryPolicyConfig>(
    normalizeRetryPolicyClient(null),
  );
  const [profilesDirty, setProfilesDirty] = useState(false);
  const profilesDirtyRef = useRef(false);

  /* 拼法与角色 Tab：v1.3.0 流程预设可视化拖拽编排（内置模板 + 最多 5 套个人配置） */
  const [presetDrafts, setPresetDrafts] = useState<WorkflowPreset[]>([]);
  const [activePresetIdDraft, setActivePresetIdDraft] = useState('');
  const [previewPresetId, setPreviewPresetId] = useState('');
  const [presetDirty, setPresetDirty] = useState(false);
  const presetDirtyRef = useRef(false);
  const [presetDragIndex, setPresetDragIndex] = useState<number | null>(null);
  const [presetDragOverIndex, setPresetDragOverIndex] = useState<number | null>(null);
  const [presetDialog, setPresetDialog] = useState<PresetDialogState | null>(null);
  const [presetPendingDeleteId, setPresetPendingDeleteId] = useState('');
  const [presetResetConfirm, setPresetResetConfirm] = useState(false);

  /* 本机 Agent Tab */
  const [agentFormOpen, setAgentFormOpen] = useState(false);
  const [agentFormMode, setAgentFormMode] = useState<'cli' | 'openai-compat'>('cli');
  const [cliForm, setCliForm] = useState<CliFormState>(EMPTY_CLI_FORM);
  const [apiForm, setApiForm] = useState<ApiFormState>(EMPTY_API_FORM);
  const [pendingRemoveAgentId, setPendingRemoveAgentId] = useState('');
  /* v1.4.0：本机 Agent 红点已读状态（与 App.tsx 共享 localStorage 契约） */
  const [cliBadgeSeen, setCliBadgeSeen] = useState<CliBadgeSeenState>(() =>
    readCliBadgeSeenState(),
  );

  /* 治理与维护 Tab */
  const [telemetryDraft, setTelemetryDraft] = useState<TelemetryConfig>(
    normalizeTelemetryClient(null),
  );
  const [retentionDraft, setRetentionDraft] = useState<RetentionConfig>(
    normalizeRetentionClient(null),
  );
  const [runtimeDraft, setRuntimeDraft] = useState<RuntimeDraft>(
    normalizeRuntimeClient(null),
  );
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settingsDirtyRef = useRef(false);
  const [upgradeConfirm, setUpgradeConfirm] = useState(false);
  const [upgradeResult, setUpgradeResult] = useState<UpgradeDisplay | null>(null);
  const [bugNote, setBugNote] = useState('');
  const [bugReport, setBugReport] = useState<{
    markdown: string;
    issueUrl?: string;
  } | null>(null);

  const markProfilesDirty = () => {
    profilesDirtyRef.current = true;
    setProfilesDirty(true);
  };

  const markSettingsDirty = () => {
    settingsDirtyRef.current = true;
    setSettingsDirty(true);
  };

  const applyOverview = useCallback(
    (
      ov: GlobalOverviewPayload,
      opts: { forceSettings?: boolean; forceProfiles?: boolean } = {},
    ) => {
      setOverview(ov);
      setLastRefreshedAt(formatClockTime(new Date()));
      const cfg = ov.config;
      const serverRuntime = normalizeRuntimeClient(cfg?.runtime);
      const serverTelemetry = normalizeTelemetryClient(cfg?.telemetry);
      const serverRetention = normalizeRetentionClient(cfg?.retention);
      const serverRetryPolicy = normalizeRetryPolicyClient(cfg?.retryPolicy);

      if (opts.forceSettings || !settingsDirtyRef.current) {
        setTelemetryDraft(serverTelemetry);
        setRetentionDraft(serverRetention);
        setRuntimeDraft(serverRuntime);
        if (opts.forceSettings || !profilesDirtyRef.current) {
          setDefaultProfileId(serverRuntime.defaultProfileId);
        }
        if (opts.forceSettings) {
          settingsDirtyRef.current = false;
          setSettingsDirty(false);
        }
      }

      if (opts.forceProfiles || !profilesDirtyRef.current) {
        const fallbackSnap = snapshotRef.current;
        const nextProfiles = cloneDeep(
          cfg?.profiles?.length
            ? cfg.profiles
            : fallbackSnap?.profiles ?? [],
        );
        const nextRoles = cloneDeep(
          cfg?.roles?.length ? cfg.roles : fallbackSnap?.roles ?? [],
        );
        setDraftProfiles(nextProfiles);
        setDraftRoles(nextRoles);
        const nextDefault =
          serverRuntime.defaultProfileId &&
          nextProfiles.some((p) => p.id === serverRuntime.defaultProfileId)
            ? serverRuntime.defaultProfileId
            : nextProfiles[0]?.id ?? 'ratio-10';
        if (opts.forceProfiles || !settingsDirtyRef.current) {
          setDefaultProfileId(nextDefault);
        }
        setSelectedProfileId((prev) =>
          nextProfiles.some((p) => p.id === prev) ? prev : nextDefault,
        );
        setRetryPolicyDraft(serverRetryPolicy);
        if (opts.forceProfiles) {
          profilesDirtyRef.current = false;
          setProfilesDirty(false);
        }
      }

      /* v1.3.0：流程预设同步（草稿未修改时与后端保持一致；老后端未下发字段时保留内置兜底） */
      if (!presetDirtyRef.current) {
        const serverPresets = cfg?.workflowPresets;
        if (Array.isArray(serverPresets)) {
          const nextPresets = normalizeWorkflowPresetList(serverPresets);
          setPresetDrafts(nextPresets);
          const incomingActive =
            typeof cfg?.activeWorkflowPresetId === 'string'
              ? cfg.activeWorkflowPresetId
              : '';
          const nextActive = nextPresets.some((p) => p.id === incomingActive)
            ? incomingActive
            : nextPresets[0]?.id ?? '';
          setActivePresetIdDraft(nextActive);
          setPreviewPresetId((prev) =>
            nextPresets.some((p) => p.id === prev) ? prev : nextActive,
          );
        } else {
          setPresetDrafts((prev) =>
            prev.length > 0 ? prev : cloneDeep(FALLBACK_WORKFLOW_PRESETS),
          );
          setActivePresetIdDraft(
            (prev) => prev || FALLBACK_WORKFLOW_PRESETS[0]?.id || '',
          );
          setPreviewPresetId((prev) => prev || FALLBACK_WORKFLOW_PRESETS[0]?.id || '');
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!transport) return;
    let alive = true;
    setLoading(true);
    setError('');
    transport
      .getGlobalOverview(false)
      .then((ov) => {
        if (!alive) return;
        applyOverview(ov, { forceSettings: true, forceProfiles: true });
      })
      .catch((err) => {
        if (!alive) return;
        setError(errorMessage(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [transport, applyOverview]);

  const handleRefresh = async (forceProbe = false) => {
    if (!transport) return;
    setBusyKey('refresh');
    setError('');
    try {
      const ov = await transport.getGlobalOverview(forceProbe);
      applyOverview(ov, {});
      notifyRef.current('已刷新总控概览（0 主 AI Token）');
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      notifyRef.current(`刷新总控概览失败：${message}`);
    } finally {
      setBusyKey('');
    }
  };

  const loadOverview = handleRefresh;

  const handleProbe = async () => {
    if (!transport) return;
    setBusyKey('probe');
    setError('');
    try {
      const ov = await transport.getGlobalOverview(true);
      applyOverview(ov, {});
      notifyRef.current(
        `本机 Agent 识别完成：发现 ${ov.newlyDiscoveredCount ?? 0} 个可接入候选`,
      );
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      notifyRef.current(`本机 Agent 识别失败：${message}`);
    } finally {
      setBusyKey('');
    }
  };

  /* ------------------------------ 拼法与角色 ------------------------------ */

  const profiles = useMemo(
    () =>
      draftProfiles.length > 0
        ? draftProfiles
        : cloneDeep(overview?.config?.profiles ?? snapshot?.profiles ?? []),
    [draftProfiles, overview, snapshot],
  );
  const roles = useMemo(
    () =>
      draftRoles.length > 0
        ? draftRoles
        : cloneDeep(overview?.config?.roles ?? snapshot?.roles ?? []),
    [draftRoles, overview, snapshot],
  );
  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) ?? profiles[0],
    [profiles, selectedProfileId],
  );

  const updateSelectedProfile = (updater: (profile: RatioProfile) => RatioProfile) => {
    if (!selectedProfile) return;
    const targetId = selectedProfile.id;
    const baseList = draftProfiles.length > 0 ? draftProfiles : cloneDeep(profiles);
    setDraftProfiles(
      baseList.map((profile) =>
        profile.id === targetId ? updater(cloneDeep(profile)) : profile,
      ),
    );
    markProfilesDirty();
  };

  const updateTargetPct = (pct: number) => {
    const clamped = Math.min(80, Math.max(1, Math.round(pct)));
    updateSelectedProfile((profile) => ({
      ...profile,
      targetStrongRatio: clamped / 100,
    }));
  };

  const updatePhaseRole = (phase: PipelinePhase, roleId: string) => {
    updateSelectedProfile((profile) => ({
      ...profile,
      phaseRoles: { ...profile.phaseRoles, [phase]: roleId },
    }));
  };

  const updateRoleEffort = (roleId: string, effort: ReasoningEffort) => {
    if (!roleId) return;
    const baseRoles = draftRoles.length > 0 ? draftRoles : cloneDeep(roles);
    setDraftRoles(
      baseRoles.map((role) =>
        role.id === roleId
          ? {
              ...role,
              modelConfig: { ...role.modelConfig, reasoningEffort: effort },
            }
          : role,
      ),
    );
    markProfilesDirty();
  };

  /** v1.1.0：角色级「允许人工直聊」开关（编辑 RoleSpec.allowHumanChat，默认允许） */
  const updateRoleAllowHumanChat = (roleId: string, allowHumanChat: boolean) => {
    if (!roleId) return;
    const baseRoles = draftRoles.length > 0 ? draftRoles : cloneDeep(roles);
    setDraftRoles(
      baseRoles.map((role) =>
        role.id === roleId
          ? ({
              ...role,
              allowHumanChat,
            } as RoleSpec & RoleSpecV110Extras)
          : role,
      ),
    );
    markProfilesDirty();
  };

  const updateEscalation = (patch: Partial<RatioProfile['escalation']>) => {
    updateSelectedProfile((profile) => ({
      ...profile,
      escalation: { ...profile.escalation, ...patch },
    }));
  };

  const updateRetryPolicy = (patch: Partial<RetryPolicyConfig>) => {
    setRetryPolicyDraft((prev) => ({
      ...prev,
      ...patch,
      exhaustedAction: 'report_host',
    }));
    markProfilesDirty();
  };

  const handleSaveProfiles = async () => {
    if (!transport) return;
    setBusyKey('save-profiles');
    try {
      const ov = await transport.saveGlobalSettings({
        profiles,
        roles,
        runtime: {
          defaultProfileId: defaultProfileId as RuntimeGuardConfig['defaultProfileId'],
        },
        retryPolicy: retryPolicyDraft,
      });
      applyOverview(ov, { forceProfiles: true });
      setRuntimeDraft((prev) => ({
        ...prev,
        defaultProfileId: defaultProfileId as RuntimeGuardConfig['defaultProfileId'],
      }));
      notifyRef.current('拼法与节点容错策略已保存并立即生效');
    } catch (err) {
      notifyRef.current(`保存拼法失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  /* ------------------------------ 本机 Agent 红点 ------------------------------ */

  const availableCandidateIds = useMemo(
    () =>
      computeAgentItems(overview)
        .filter((item) => !item.registered && item.available)
        .map((item) => item.id),
    [overview],
  );
  const newlyDiscovered = availableCandidateIds.length;

  /* v1.4.0：进入「本机 Agent」Tab（或在该 Tab 下看到候选列表）即合并写入已读并清红点（markCliBadgeSeen 内派发 seen 事件） */
  useEffect(() => {
    if (tab !== 'agents') return;
    const next = markCliBadgeSeen(availableCandidateIds);
    setCliBadgeSeen(next);
  }, [tab, availableCandidateIds]);

  /* 监听外部（App 壳层/其他面板）已读状态变化，保持与共享 localStorage 契约一致 */
  useEffect(() => {
    const syncFromStorage = () => setCliBadgeSeen(readCliBadgeSeenState());
    const onStorage = (event: StorageEvent) => {
      if (event.key === CLI_BADGE_SEEN_STORAGE_KEY) syncFromStorage();
    };
    window.addEventListener(CLI_BADGE_SEEN_EVENT, syncFromStorage);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CLI_BADGE_SEEN_EVENT, syncFromStorage);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  /* 极克制柔和圆点：7 天冷却期内全部看过即不显示；全新未见候选或冷却满 7 天才显示 */
  const showAgentSoftDot = useMemo(
    () =>
      tab !== 'agents' &&
      shouldShowCliBadgeDot(availableCandidateIds, cliBadgeSeen),
    [tab, availableCandidateIds, cliBadgeSeen],
  );

  /* ------------------------------ 治理与维护 ------------------------------ */

  const patchTelemetry = (patch: Partial<TelemetryConfig>) => {
    setTelemetryDraft((prev) => ({ ...prev, ...patch }));
    markSettingsDirty();
  };

  const patchRetention = (patch: Partial<RetentionConfig>) => {
    setRetentionDraft((prev) => ({ ...prev, ...patch }));
    markSettingsDirty();
  };

  const patchRuntime = (patch: Partial<RuntimeDraft>) => {
    setRuntimeDraft((prev) => ({ ...prev, ...patch }));
    markSettingsDirty();
  };

  const setTelemetrySwitch = (key: TelemetrySwitchKey, value: boolean) => {
    switch (key) {
      case 'traceEnabled':
        patchTelemetry({ traceEnabled: value });
        break;
      case 'evalEnabled':
        patchTelemetry({ evalEnabled: value });
        break;
      case 'crossSessionMonitorEnabled':
        patchTelemetry({ crossSessionMonitorEnabled: value });
        break;
      case 'supervisorEnabled':
        patchTelemetry({ supervisorEnabled: value });
        break;
    }
  };

  const handleSaveSettings = async (opts?: {
    telemetry?: TelemetryConfig;
    successMessage?: string;
  }) => {
    if (!transport) return;
    setBusyKey('save-settings');
    try {
      const retentionPatch: Partial<RetentionConfig> = {
        retentionDays: retentionDraft.retentionDays,
        expiredAction: retentionDraft.expiredAction,
        syncDeleteWithHost: retentionDraft.syncDeleteWithHost,
        autoProbeHours: retentionDraft.autoProbeHours,
      };
      const ov = await transport.saveGlobalSettings({
        telemetry: opts?.telemetry ?? telemetryDraft,
        retention: retentionPatch,
        runtime: {
          ...runtimeDraft,
          defaultProfileId: defaultProfileId as RuntimeGuardConfig['defaultProfileId'],
        },
      });
      applyOverview(ov, { forceSettings: true });
      notifyRef.current(opts?.successMessage ?? '全局设置已保存并立即生效');
    } catch (err) {
      notifyRef.current(`保存设置失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  const removeBypassedConversation = (conversationId: string) => {
    const nextTelemetry: TelemetryConfig = {
      ...telemetryDraft,
      bypassedConversations: (telemetryDraft.bypassedConversations ?? []).filter(
        (item) => item !== conversationId,
      ),
    };
    setTelemetryDraft(nextTelemetry);
    markSettingsDirty();
    void handleSaveSettings({
      telemetry: nextTelemetry,
      successMessage: `已将 ${shortId(conversationId)} 移出豁免并保存`,
    });
  };

  const handleUpgrade = async (apply: boolean) => {
    if (!transport) return;
    setBusyKey(apply ? 'upgrade-apply' : 'upgrade-check');
    setUpgradeConfirm(false);
    try {
      const res = await transport.checkOrApplyUpgrade(apply);
      const lines = [res.message, res.impact?.summary].filter(
        (item): item is string => Boolean(item && item.trim()),
      );
      setUpgradeResult({
        ok: res.ok,
        message:
          lines.join('\n') ||
          (res.hasUpdate ? '检测到可用更新' : '当前已是最新版本'),
        hasUpdate: res.hasUpdate,
        currentVersion: res.currentVersion,
        sourceVersion: res.sourceVersion,
      });
      notifyRef.current(
        res.ok === false
          ? apply
            ? '安全热升级未完成，请查看详情'
            : '本地更新检查未通过'
          : apply
            ? '安全热升级已完成'
            : res.hasUpdate
              ? '检测到可用更新，可点击「安全热升级」'
              : '当前已是最新版本',
      );
      if (apply) {
        try {
          const fresh = await transport.getGlobalOverview(false);
          applyOverview(fresh, {});
        } catch {
          // 忽略升级后的概览刷新失败
        }
      }
    } catch (err) {
      const message = errorMessage(err);
      setUpgradeResult({ ok: false, message });
      notifyRef.current(`升级操作失败：${message}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleBugReport = async () => {
    if (!transport) return;
    setBusyKey('bug');
    try {
      const note = bugNote.trim();
      const res = await transport.draftBugReport(note ? { note } : {});
      setBugReport(res);
      notifyRef.current(
        res.markdown ? '已生成脱敏 Bug 汇报草稿' : '未生成汇报内容',
      );
    } catch (err) {
      notifyRef.current(`生成 Bug 汇报失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  const copyText = async (
    text: string,
    okMessage?: string,
    fallbackElement?: HTMLElement | null,
  ) => {
    await copyTextWithFallback(text, notifyRef.current, okMessage, fallbackElement);
  };

  /* ------------------------------ 渲染辅助 ------------------------------ */

  const serverVersionRaw = overview?.version ?? snapshot?.version;
  const hasNewerVersion = hasNewerUiVersion(serverVersionRaw);
  /** 面板当前关联的主会话 ID；undefined 表示独立浏览器 Web 未关联主会话 */
  const boundConv = boundConversationId ?? snapshot?.scopedConversationId;
  const boundSession = hasBoundSession ?? Boolean(boundConv);
  const exitAvailable =
    canExit ?? (boundSession || Boolean(snapshot) || Boolean(overview && overview.pipelines.length > 0));

  const renderProfilesTab = () => {
    if (!selectedProfile) {
      return <div className="gc-empty">暂无 AgentSidecar 档位配置。</div>;
    }
    const strongPct = Math.round(selectedProfile.targetStrongRatio * 100);
    const cheapPct = 100 - strongPct;
    const escalationTarget =
      selectedProfile.escalation.escalateTo === 'primary-host'
        ? '主 AI（primary-host）'
        : roles.find((r) => r.id === selectedProfile.escalation.escalateTo)?.label ??
          selectedProfile.escalation.escalateTo;
    return (
      <div className="gc-tab-panel">
        <WorkflowPresetsPanel
          transport={transport}
          busyKey={busyKey}
          setBusyKey={setBusyKey}
          notify={notify}
          applyOverview={applyOverview}
          roles={roles}
          presetDrafts={presetDrafts}
          setPresetDrafts={setPresetDrafts}
          activePresetIdDraft={activePresetIdDraft}
          setActivePresetIdDraft={setActivePresetIdDraft}
          previewPresetId={previewPresetId}
          setPreviewPresetId={setPreviewPresetId}
          presetDirty={presetDirty}
          presetDirtyRef={presetDirtyRef}
          setPresetDirty={setPresetDirty}
          presetDragIndex={presetDragIndex}
          setPresetDragIndex={setPresetDragIndex}
          presetDragOverIndex={presetDragOverIndex}
          setPresetDragOverIndex={setPresetDragOverIndex}
          presetDialog={presetDialog}
          setPresetDialog={setPresetDialog}
          presetPendingDeleteId={presetPendingDeleteId}
          setPresetPendingDeleteId={setPresetPendingDeleteId}
          presetResetConfirm={presetResetConfirm}
          setPresetResetConfirm={setPresetResetConfirm}
        />
        <div className="gc-card">
          <div className="gc-card-head">
            <div>
              <div className="gc-card-title">选择要编辑的档位</div>
              <div className="gc-card-desc">
                保存后立即生效；设为全局默认档位后，新建流水线默认使用该拼法。
              </div>
            </div>
            <div className="gc-profile-picker">
              <select
                value={selectedProfile.id}
                onChange={(e) => setSelectedProfileId(e.target.value)}
                aria-label="选择 AgentSidecar 档位"
              >
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}（{Math.round(profile.targetStrongRatio * 100)}%）
                  </option>
                ))}
              </select>
              <label className="gc-check" title="新建流水线默认使用该档位">
                <input
                  type="checkbox"
                  checked={defaultProfileId === selectedProfile.id}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setDefaultProfileId(selectedProfile.id);
                      markProfilesDirty();
                    }
                  }}
                />
                设为全局默认档位
              </label>
            </div>
          </div>
          {selectedProfile.description && (
            <div className="gc-profile-desc">{selectedProfile.description}</div>
          )}
        </div>

        <div className="gc-card">
          <div className="gc-card-title">主模型 / 强模型目标比例</div>
          <div className="gc-slider-row">
            <input
              type="range"
              min={1}
              max={80}
              step={1}
              value={strongPct}
              aria-label="主模型目标比例"
              onChange={(e) => updateTargetPct(Number(e.target.value))}
            />
            <span className="gc-slider-value">
              强模型 <strong>{strongPct}%</strong> / 廉价 <strong>{cheapPct}%</strong>
            </span>
          </div>
          <div className="gc-slider-presets">
            {SLIDER_PRESETS.map((pct) => (
              <button
                key={pct}
                type="button"
                className={`gc-preset-btn ${strongPct === pct ? 'active' : ''}`}
                onClick={() => updateTargetPct(pct)}
              >
                {pct}%
              </button>
            ))}
          </div>
          <div className="gc-ratio-dualbar" aria-hidden="true">
            <span className="gc-ratio-strong" style={{ width: `${strongPct}%` }} />
            <span className="gc-ratio-cheap" style={{ width: `${cheapPct}%` }} />
          </div>
          <div className="gc-ratio-legend">
            <span>
              <i className="gc-legend-dot strong" />
              主模型 / 强模型 {strongPct}%
            </span>
            <span>
              <i className="gc-legend-dot cheap" />
              廉价模型 {cheapPct}%
            </span>
          </div>
        </div>

        <div className="gc-card">
          <div className="gc-card-title">5 阶段角色路由矩阵</div>
          <div className="gc-card-desc">
            每个阶段指定角色、真实模型与思考深度；连续失败达到阈值后自动升级。
          </div>
          <div className="gc-phase-grid">
            {PHASES.map((phase) => {
              const roleId = selectedProfile.phaseRoles[phase.id] ?? '';
              const boundRole = roles.find((role) => role.id === roleId);
              return (
                <div className="gc-phase-row" key={phase.id}>
                  <div className="gc-phase-name">
                    <strong>{phase.label}</strong>
                    <span className="gc-muted gc-mono">{phase.id}</span>
                  </div>
                  <div className="gc-phase-role">
                    <select
                      value={roleId}
                      aria-label={`${phase.label} 指定角色`}
                      onChange={(e) => updatePhaseRole(phase.id, e.target.value)}
                    >
                      {!boundRole && roleId && (
                        <option value={roleId}>{roleId}（角色不存在）</option>
                      )}
                      {roles.map((role) => (
                        <option key={role.id} value={role.id}>
                          {role.label} · {role.modelConfig.model} ·{' '}
                          {costTierLabel(role.modelConfig.costTier)}
                        </option>
                      ))}
                    </select>
                    {boundRole && (
                      <div className="gc-phase-role-meta">
                        <span className={`badge ${boundRole.modelConfig.costTier}`}>
                          {costTierLabel(boundRole.modelConfig.costTier)}
                        </span>
                        <span
                          className="gc-mono"
                          title={`${boundRole.label} · adapter=${boundRole.modelConfig.adapter}`}
                        >
                          {boundRole.modelConfig.adapter} / {boundRole.modelConfig.model}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="gc-phase-effort">
                    <span className="gc-field-label">思考深度</span>
                    <select
                      value={boundRole?.modelConfig.reasoningEffort ?? 'medium'}
                      disabled={!boundRole}
                      aria-label={`${phase.label} 角色思考深度`}
                      onChange={(e) =>
                        updateRoleEffort(roleId, e.target.value as ReasoningEffort)
                      }
                    >
                      {EFFORTS.map((effort) => (
                        <option key={effort} value={effort}>
                          {effort}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="gc-phase-human-chat">
                    <span className="gc-field-label">人工直聊</span>
                    <label
                      className="gc-check gc-role-human-chat"
                      title={`角色级配置：${
                        boundRole?.label ?? roleId
                      } 是否允许人工在节点详情底部直接对话（默认允许；关闭后该角色所有节点统一禁用并提示）`}
                    >
                      <input
                        type="checkbox"
                        checked={
                          (boundRole as unknown as RoleSpecV110Extras | undefined)
                            ?.allowHumanChat !== false
                        }
                        disabled={!boundRole}
                        aria-label={`${phase.label} 角色允许人工直聊`}
                        onChange={(e) =>
                          updateRoleAllowHumanChat(roleId, e.target.checked)
                        }
                      />
                      允许人工直聊
                    </label>
                  </div>
                  <div className="gc-phase-escalation">
                    <span className="gc-muted">
                      连败 {selectedProfile.escalation.maxFailuresBeforeEscalate} 次 →
                    </span>
                    <span className="gc-escalation-target" title={escalationTarget}>
                      {escalationTarget}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="gc-escalation-editor">
            <span className="gc-field-label">失败升级规则（档位级）</span>
            <label className="gc-inline-field">
              连续失败
              <input
                type="number"
                min={1}
                max={20}
                value={selectedProfile.escalation.maxFailuresBeforeEscalate}
                onChange={(e) =>
                  updateEscalation({
                    maxFailuresBeforeEscalate: parsePositiveInt(
                      e.target.value,
                      selectedProfile.escalation.maxFailuresBeforeEscalate,
                      1,
                      20,
                    ),
                  })
                }
              />
              次 → 自动升级到
            </label>
            <select
              value={selectedProfile.escalation.escalateTo}
              aria-label="失败升级目标"
              onChange={(e) => updateEscalation({ escalateTo: e.target.value })}
            >
              <option value="primary-host">主 AI（primary-host）</option>
              {roles.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.label} · {role.modelConfig.model}
                </option>
              ))}
              {selectedProfile.escalation.escalateTo !== 'primary-host' &&
                !roles.some((role) => role.id === selectedProfile.escalation.escalateTo) && (
                  <option value={selectedProfile.escalation.escalateTo}>
                    {selectedProfile.escalation.escalateTo}（角色不存在）
                  </option>
                )}
            </select>
          </div>
        </div>

        <div className="gc-card gc-retry-policy-card">
          <div className="gc-card-head">
            <div>
              <div className="gc-card-title">节点容错与汇报策略</div>
              <div className="gc-card-desc">
                子 Agent 遇步数上限 / 瞬时异常时自动续跑或重试；每次尝试都会在 DAG 图中生成独立节点。
              </div>
            </div>
          </div>
          <div className="gc-retry-row">
            <span className="gc-field-label">自动续跑/重试次数</span>
            <div className="gc-slider-row">
              <input
                type="range"
                min={0}
                max={5}
                step={1}
                value={retryPolicyDraft.maxAutoRetries}
                aria-label="自动续跑/重试次数"
                onChange={(e) =>
                  updateRetryPolicy({ maxAutoRetries: Number(e.target.value) })
                }
              />
              <span className="gc-slider-value">
                <strong>{retryPolicyDraft.maxAutoRetries}</strong> 次
              </span>
            </div>
            <div className="gc-field-hint">
              含首轮最多 {1 + retryPolicyDraft.maxAutoRetries} 轮；每次自动续跑 / 重试均在
              DAG 图中生成独立续跑节点。默认 2 次（含首轮最多 3 轮）。
            </div>
          </div>
          <label
            className="gc-check gc-retry-check"
            title="遇到工具轮次/步数上限且存在外部会话 ID 时，自动用 --resume 接力续跑"
          >
            <input
              type="checkbox"
              checked={retryPolicyDraft.autoResumeOnStepLimit}
              onChange={(e) =>
                updateRetryPolicy({ autoResumeOnStepLimit: e.target.checked })
              }
            />
            步数上限自动 --resume 续跑
          </label>
          <div className="gc-retry-note">
            ⚠️ 只读说明：重试耗尽后自动汇报给主 Agent（内部主 Agent / 外部主 AI）决策，绝不擅自切强模型乱耗额度。
          </div>
        </div>

        <div className="gc-save-bar">
          <span className="gc-muted">
            {profilesDirty ? '有未保存的拼法 / 容错修改' : '拼法与容错策略已与后端同步'}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="primary"
            disabled={busyKey === 'save-profiles'}
            onClick={() => void handleSaveProfiles()}
          >
            {busyKey === 'save-profiles' ? '保存中...' : '保存拼法配置'}
          </button>
        </div>
      </div>
    );
  };

  const renderGovernanceTab = () => {
    const bypassed = telemetryDraft.bypassedConversations ?? [];
    const retention = retentionDraft;
    const runtime = runtimeDraft;
    const governanceMode = telemetryDraft.governanceMode ?? 'enforce';
    return (
      <div className="gc-tab-panel">
        <div className="gc-card">
          <div className="gc-card-title">数据保留与随宿主回收</div>
          <div className="gc-form-grid">
            <label className="gc-field">
              <span>保留时长</span>
              <select
                value={String(retention.retentionDays)}
                onChange={(e) =>
                  patchRetention({ retentionDays: Number(e.target.value) })
                }
              >
                {RETENTION_DAY_OPTIONS.map(([value, label]) => (
                  <option key={value} value={String(value)}>
                    {label}
                  </option>
                ))}
                {!RETENTION_DAY_OPTIONS.some(
                  ([value]) => value === retention.retentionDays,
                ) && (
                  <option value={String(retention.retentionDays)}>
                    {retention.retentionDays} 天
                  </option>
                )}
              </select>
            </label>
            <label className="gc-field">
              <span>超期策略</span>
              <select
                value={retention.expiredAction}
                onChange={(e) =>
                  patchRetention({
                    expiredAction: e.target.value as RetentionConfig['expiredAction'],
                  })
                }
              >
                <option value="slim_logs">仅瘦身大日志（保留摘要）</option>
                <option value="delete_all">彻底删除</option>
              </select>
            </label>
            <label className="gc-field">
              <span>自动识别本机 Agent 周期</span>
              <select
                value={String(retention.autoProbeHours)}
                onChange={(e) =>
                  patchRetention({ autoProbeHours: Number(e.target.value) })
                }
              >
                {AUTO_PROBE_OPTIONS.map(([value, label]) => (
                  <option key={value} value={String(value)}>
                    {label}
                  </option>
                ))}
                {!AUTO_PROBE_OPTIONS.some(
                  ([value]) => value === retention.autoProbeHours,
                ) && (
                  <option value={String(retention.autoProbeHours)}>
                    每 {retention.autoProbeHours} 小时
                  </option>
                )}
              </select>
            </label>
            <label className="gc-check gc-field-wide">
              <input
                type="checkbox"
                checked={retention.syncDeleteWithHost}
                onChange={(e) =>
                  patchRetention({ syncDeleteWithHost: e.target.checked })
                }
              />
              跟随宿主会话删除同步清理残留
            </label>
          </div>
        </div>

        <div className="gc-card">
          <div className="gc-card-title">动作级门禁（零前缀缓存损耗）</div>
          <div className="gc-form-grid">
            <label className="gc-field">
              <span>治理模式</span>
              <select
                value={governanceMode}
                onChange={(e) =>
                  patchTelemetry({
                    governanceMode: e.target.value as TelemetryConfig['governanceMode'],
                  })
                }
              >
                <option value="off">关闭（off）</option>
                <option value="remind">仅提醒（remind）</option>
                <option value="ask">超阈值强制确认（ask）</option>
                <option value="enforce">超阈值硬拦截（enforce）</option>
              </select>
            </label>
            <label className="gc-field">
              <span>直改不同文件审批阈值</span>
              <input
                type="number"
                min={1}
                max={50}
                value={telemetryDraft.askDirectFiles ?? 3}
                onChange={(e) =>
                  patchTelemetry({
                    askDirectFiles: parsePositiveInt(
                      e.target.value,
                      telemetryDraft.askDirectFiles ?? 3,
                      1,
                      50,
                    ),
                  })
                }
              />
            </label>
            <label className="gc-field">
              <span>硬拦截阈值</span>
              <input
                type="number"
                min={1}
                max={50}
                value={telemetryDraft.blockDirectFiles ?? 5}
                onChange={(e) =>
                  patchTelemetry({
                    blockDirectFiles: parsePositiveInt(
                      e.target.value,
                      telemetryDraft.blockDirectFiles ?? 5,
                      1,
                      50,
                    ),
                  })
                }
              />
            </label>
            <label className="gc-check gc-field-wide">
              <input
                type="checkbox"
                checked={telemetryDraft.stopGuardEnabled !== false}
                onChange={(e) =>
                  patchTelemetry({ stopGuardEnabled: e.target.checked })
                }
              />
              防忘等 Stop 钩子（仍有运行中子 Agent 时阻止提前结束本轮回复）
            </label>
          </div>
          <div className="gc-exempt-block">
            <span className="gc-field-label">当前已豁免会话（跳过治理提醒与拦截）</span>
            {bypassed.length === 0 ? (
              <span className="gc-muted">当前无豁免会话</span>
            ) : (
              <div className="gc-exempt-list">
                {bypassed.map((conversationId) => (
                  <span
                    className="gc-exempt-chip"
                    key={conversationId}
                    title={conversationId}
                  >
                    <span className="gc-mono">{shortId(conversationId)}</span>
                    <button
                      type="button"
                      disabled={busyKey === 'save-settings'}
                      onClick={() => removeBypassedConversation(conversationId)}
                      title="移出豁免并立即保存"
                    >
                      移出豁免
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="gc-card">
          <div className="gc-card-title">并发与运行护栏</div>
          <div className="gc-form-grid">
            <label className="gc-field">
              <span>单流水线最大并发子 Agent</span>
              <input
                type="number"
                min={1}
                max={50}
                value={runtime.maxConcurrentAgents}
                onChange={(e) =>
                  patchRuntime({
                    maxConcurrentAgents: parsePositiveInt(
                      e.target.value,
                      runtime.maxConcurrentAgents,
                      1,
                      50,
                    ),
                  })
                }
              />
            </label>
            <label className="gc-field">
              <span>默认最大步数</span>
              <input
                type="number"
                min={1}
                max={1000}
                value={runtime.defaultMaxSteps}
                onChange={(e) =>
                  patchRuntime({
                    defaultMaxSteps: parsePositiveInt(
                      e.target.value,
                      runtime.defaultMaxSteps,
                      1,
                      1000,
                    ),
                  })
                }
              />
            </label>
            <label className="gc-field gc-field-wide">
              <span>
                全局附加协作指令
                <em>自动追加到全部子 Agent 系统提示词末尾</em>
              </span>
              <textarea
                rows={3}
                maxLength={4000}
                value={runtime.globalSystemAddon}
                placeholder="例如：优先最小化改动，完成后列出改动文件与验证结果"
                onChange={(e) => patchRuntime({ globalSystemAddon: e.target.value })}
              />
            </label>
            <label className="gc-check gc-field-wide">
              <input
                type="checkbox"
                checked={runtime.autoNotifyOnFinish}
                onChange={(e) =>
                  patchRuntime({ autoNotifyOnFinish: e.target.checked })
                }
              />
              子 Agent 收尾自动通知主 AI
            </label>
            <label
              className="gc-check gc-field-wide"
              title="开启后新出现的监督告警会自动推回主 AI 一次（按告警内容去重防抖，绝不重复刷屏）"
            >
              <input
                type="checkbox"
                checked={runtime.autoRemindSupervisor === true}
                onChange={(e) =>
                  patchRuntime({ autoRemindSupervisor: e.target.checked })
                }
              />
              超标自动提醒主 AI（防抖不刷屏）
            </label>
          </div>
        </div>

        <div className="gc-card">
          <div className="gc-card-title">遥测开关</div>
          <div className="gc-switch-grid">
            {TELEMETRY_SWITCHES.map(({ key, label, desc }) => {
              const checked =
                key === 'supervisorEnabled'
                  ? telemetryDraft.supervisorEnabled !== false
                  : Boolean(telemetryDraft[key]);
              return (
                <label className="gc-switch" key={key}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => setTelemetrySwitch(key, e.target.checked)}
                  />
                  <span>
                    <strong>{label}</strong>
                    <small>{desc}</small>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="gc-card">
          <div className="gc-card-head">
            <div>
              <div className="gc-card-title">维护与诊断</div>
              <div className="gc-card-desc">
                当前版本 v{APP_VERSION} · 本地源码安全热升级与脱敏 Bug 汇报
              </div>
            </div>
            <div className="gc-maintenance-actions">
              <button
                type="button"
                disabled={Boolean(busyKey)}
                onClick={() => void handleUpgrade(false)}
              >
                {busyKey === 'upgrade-check' ? '检查中...' : '检查本地更新'}
              </button>
              {upgradeConfirm ? (
                <>
                  <button
                    type="button"
                    className="warn"
                    disabled={busyKey === 'upgrade-apply'}
                    onClick={() => void handleUpgrade(true)}
                  >
                    {busyKey === 'upgrade-apply' ? '升级中...' : '确认热升级'}
                  </button>
                  <button type="button" onClick={() => setUpgradeConfirm(false)}>
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="warn"
                  disabled={Boolean(busyKey)}
                  onClick={() => setUpgradeConfirm(true)}
                >
                  安全热升级
                </button>
              )}
            </div>
          </div>
          {upgradeResult && (
            <div
              className={`gc-result-box ${upgradeResult.ok === false ? 'error' : ''}`}
              role="status"
            >
              <div className="gc-result-title">
                {upgradeResult.ok === false ? '升级检查未通过' : '升级操作结果'}
              </div>
              <pre className="gc-result-pre">{upgradeResult.message}</pre>
              {(upgradeResult.currentVersion || upgradeResult.sourceVersion) && (
                <div className="gc-result-meta">
                  当前版本：{upgradeResult.currentVersion ?? APP_VERSION}
                  {upgradeResult.sourceVersion
                    ? ` · 源码版本：${upgradeResult.sourceVersion}`
                    : ''}
                  {typeof upgradeResult.hasUpdate === 'boolean'
                    ? ` · ${upgradeResult.hasUpdate ? '检测到更新' : '本地已是最新'}`
                    : ''}
                </div>
              )}
            </div>
          )}
          <div className="gc-bug-row">
            <input
              className="gc-bug-note"
              value={bugNote}
              placeholder="Bug 补充说明（可选，写入脱敏草稿）"
              onChange={(e) => setBugNote(e.target.value)}
            />
            <button
              type="button"
              disabled={busyKey === 'bug'}
              onClick={() => void handleBugReport()}
            >
              {busyKey === 'bug' ? '生成中...' : '生成脱敏 Bug 汇报'}
            </button>
          </div>
          {bugReport && (
            <div className="gc-result-box">
              <div className="gc-result-head">
                <span className="gc-result-title">脱敏 Bug 汇报草稿</span>
                <span className="spacer" />
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      bugReport.markdown,
                      '已复制脱敏 Bug 汇报',
                      document.querySelector<HTMLElement>('.gc-bug-md'),
                    )
                  }
                >
                  复制 Markdown
                </button>
                {bugReport.issueUrl &&
                  /^https:\/\/github\.com\//i.test(bugReport.issueUrl) && (
                  <a
                    className="gc-link-btn"
                    href={bugReport.issueUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    直达 GitHub Issue ↗
                  </a>
                )}
              </div>
              <pre className="gc-bug-md">
                {bugReport.markdown || '（未生成内容）'}
              </pre>
              {!bugReport.issueUrl && (
                <div className="gc-field-hint">
                  后端未返回 GitHub Issue 链接（可检查源码仓库或 repoUrl 配置）。
                </div>
              )}
            </div>
          )}
        </div>

        <div className="gc-save-bar gc-save-bar-sticky">
          <span className="gc-muted">
            {settingsDirty ? '有未保存的设置修改' : '设置已与后端同步'}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="primary"
            disabled={busyKey === 'save-settings'}
            onClick={() => void handleSaveSettings()}
          >
            {busyKey === 'save-settings' ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="gc-shell">
      <header className="gc-header">
        <div className="gc-header-main">
          <span className="gc-title">🚗 AgentSidecar 总控</span>
          <span className="gc-version">v{APP_VERSION}</span>
          <span className="gc-subtitle">
            全局设置 · 本机 Agent · 生命周期安全回收（0 主 AI Token）
          </span>
        </div>
        <div className="gc-header-actions">
          <button
            type="button"
            className={hasNewerVersion ? 'version-update-pill' : ''}
            disabled={busyKey === 'refresh'}
            title={
              hasNewerVersion
                ? hostMode === 'http'
                  ? `服务端已升级至 v${serverVersionRaw}，点击刷新页面切换新版（绝不自动刷新）`
                  : `服务端已升级至 v${serverVersionRaw}，点击用浏览器打开新版 ${
                      (overview?.httpUrl ?? snapshot?.httpUrl ?? '').trim() ||
                      DEFAULT_HTTP_WORKBENCH_URL
                    }，或关闭并重开本面板生效（不丢草稿）`
                : `刷新总控概览（上次刷新 ${lastRefreshedAt || '--:--:--'}，0 主 AI Token）`
            }
            onClick={() => {
              if (hasNewerVersion) {
                if (hostMode === 'http') {
                  window.location.reload();
                  return;
                }
                const targetUrl =
                  (overview?.httpUrl ?? snapshot?.httpUrl ?? '').trim() ||
                  DEFAULT_HTTP_WORKBENCH_URL;
                try {
                  if (typeof window.open === 'function') {
                    window.open(targetUrl, '_blank', 'noopener,noreferrer');
                  }
                } catch {
                  // 忽略宿主禁止打开新窗口：仍提示重开面板生效
                }
                notifyRef.current(
                  `服务端已升级至 v${serverVersionRaw}：已尝试打开 ${targetUrl}，或关闭并重开本面板即可切换新版（不丢草稿）`,
                );
                void handleRefresh(false);
                return;
              }
              void handleRefresh(false);
            }}
          >
            {busyKey === 'refresh' && !hasNewerVersion
              ? '刷新中...'
              : hasNewerVersion
                ? `发现新版 v${serverVersionRaw} · 刷新`
                : '刷新'}
          </button>
          {boundSession ? (
            <button
              type="button"
              className="gc-back-btn"
              onClick={onExit}
              title="返回本会话面板"
            >
              ← 返回本会话
            </button>
          ) : exitAvailable ? (
            <button
              type="button"
              className="gc-back-btn"
              onClick={onExit}
              title="返回 AgentSidecar 工作台（独立浏览器 · 跨会话查看）"
            >
              ← 返回工作台
            </button>
          ) : null}
        </div>
      </header>

      <nav className="gc-tabs" role="tablist" aria-label="AgentSidecar 总控页签">
        {GC_TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`gc-tab ${tab === id ? 'active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
            {id === 'agents' && showAgentSoftDot && (
              <span
                className="gc-agent-soft-dot"
                aria-label="本机 Agent 有新提醒"
                title={
                  newlyDiscovered > 0
                    ? `有新发现的本机候选 CLI（${newlyDiscovered} 个），点击查看即清`
                    : '本机 Agent 有新提醒，点击查看即可清除'
                }
                style={{
                  display: 'inline-block',
                  width: 6,
                  height: 6,
                  marginLeft: 6,
                  borderRadius: '50%',
                  background: 'currentColor',
                  opacity: 0.4,
                  verticalAlign: 'middle',
                }}
              />
            )}
          </button>
        ))}
      </nav>

      <div className="gc-body">
        {error && (
          <div className="gc-error" role="alert">
            <span>加载总控概览失败：{error}</span>
            <span className="spacer" />
            <button type="button" onClick={() => void handleRefresh(false)}>
              重试
            </button>
          </div>
        )}
        {!transport && !overview && (
          <div className="gc-loading">正在连接宿主...</div>
        )}
        {transport && loading && !overview && (
          <div className="gc-loading">正在读取总控概览（0 主 AI Token）...</div>
        )}
        {overview &&
          (tab === 'sessions' ? (
            <SessionsMasterDetailTab
              overview={overview}
              transport={transport}
              snapshot={snapshot}
              hostMode={hostMode}
              boundConversationId={boundConversationId}
              busyKey={busyKey}
              setBusyKey={setBusyKey}
              notify={notify}
              applyOverview={applyOverview}
              onRefresh={handleRefresh}
              onReplay={onReplay}
              onOpenWorkspace={onOpenWorkspace}
              selectedGroupKey={selectedGroupKey}
              setSelectedGroupKey={setSelectedGroupKey}
              sessionCleanupDays={sessionCleanupDays}
              setSessionCleanupDays={setSessionCleanupDays}
              sessionCleanupPreview={sessionCleanupPreview}
              setSessionCleanupPreview={setSessionCleanupPreview}
              harnessFilter={harnessFilter}
              setHarnessFilter={setHarnessFilter}
              pendingDeleteId={pendingDeleteId}
              setPendingDeleteId={setPendingDeleteId}
            />
          ) : tab === 'analytics' ? (
            <AnalyticsView
              transport={transport}
              notify={notify}
              onMergedLegacy={() => void loadOverview(false)}
            />
          ) : tab === 'profiles' ? (
            renderProfilesTab()
          ) : tab === 'agents' ? (
            <LocalAdaptersTab
              overview={overview}
              transport={transport}
              busyKey={busyKey}
              setBusyKey={setBusyKey}
              notify={notify}
              applyOverview={applyOverview}
              onProbe={() => void handleProbe()}
              agentFormOpen={agentFormOpen}
              setAgentFormOpen={setAgentFormOpen}
              agentFormMode={agentFormMode}
              setAgentFormMode={setAgentFormMode}
              cliForm={cliForm}
              setCliForm={setCliForm}
              apiForm={apiForm}
              setApiForm={setApiForm}
              pendingRemoveAgentId={pendingRemoveAgentId}
              setPendingRemoveAgentId={setPendingRemoveAgentId}
            />
          ) : (
            renderGovernanceTab()
          ))}
      </div>
    </div>
  );
}
