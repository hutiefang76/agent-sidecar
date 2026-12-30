import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AdapterProbeStatus,
  CliOutputParserKind,
  CostTier,
  CustomCliSpec,
  GlobalOverviewPayload,
  LifecycleScanItem,
  OpenAiCompatSpec,
  PipelineBillingSummary,
  PipelinePhase,
  PipelineRecord,
  RatioProfile,
  ReasoningEffort,
  RetentionConfig,
  RetryPolicyConfig,
  RoleSpec,
  RuntimeGuardConfig,
  SessionMonitorEntry,
  TaskPattern,
  TelemetryConfig,
  WorkbenchSnapshot,
  WorkflowPreset,
  WorkflowPresetStep,
} from '../src/shared/types.js';
import type {
  RoleSpecV110Extras,
  UiHostCapabilities,
  WorkbenchTransport,
} from './transport.js';
import { DEFAULT_HTTP_WORKBENCH_URL } from './transport.js';
import { APP_VERSION } from '../src/shared/version.js';
import { AnalyticsView } from './AnalyticsView.js';
import { hostKindLabel } from './billing.js';
import {
  buildHarnessCategoryFilters,
  filterByHarnessCategory,
  formatShortSessionId,
  getPipelineDisplayStatus,
  hasNewerUiVersion,
  isServerVersionNewer,
  resolvePipelineOpenDecision,
  stripRedundantHostSessionPrefix,
  type HarnessCategoryKey,
  type PipelineDisplayTone,
} from './pipeline-helpers.js';
import { isUuidLike } from './dag-layout.js';
import { copyTextToClipboard } from './clipboard.js';
import './workflow-presets.css';

export { hasNewerUiVersion, isServerVersionNewer };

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

const COST_TIERS: Array<[CostTier, string]> = [
  ['cheap', '廉价'],
  ['standard', '标准'],
  ['strong', '强模型'],
];

const PARSERS: Array<[CliOutputParserKind, string]> = [
  ['reasonix-stream', 'reasonix-stream（Reasonix 流式）'],
  ['codex-json', 'codex-json（Codex JSON 行）'],
  ['dsh-line', 'dsh-line（DeepSeek Harness 行）'],
  ['plain-text', 'plain-text（纯文本）'],
];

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

const CAPABILITY_LABELS: Array<[keyof AdapterProbeStatus['capabilities'], string]> = [
  ['streaming', '流式'],
  ['resume', '续跑'],
  ['review', '审核'],
  ['metrics', '指标'],
  ['thinking', '思考'],
];

const BUILTIN_ADAPTER_IDS = new Set([
  'reasonix',
  'codex',
  'dsh',
  'host-delegated',
  'openai-compat',
]);

/** v2.0.0：Codex 右侧同屏自动跟随地址（贴入 Codex 桌面端右侧新标签页 URL） */
export const CODEX_FOLLOW_URL = 'http://127.0.0.1:3777/?host=codex&follow=1';

/** v2.0.0：常见本机 CLI 官方安装命令兜底（后端 installHint 优先） */
const FALLBACK_CLI_INSTALL_HINTS: Record<string, string> = {
  codex: 'npm i -g @openai/codex',
  claude: 'npm i -g @anthropic-ai/claude-code',
  gemini: 'npm i -g @google/gemini-cli',
  opencode: 'npm i -g opencode-ai',
  pi: 'npm i -g @mariozechner/pi-coding-agent',
  dsh: '请按 DeepSeek Harness 官方文档安装 dsh CLI，并确保 dsh 已加入 PATH',
  reasonix: '请按 Reasonix 官方文档安装 reasonix CLI，并确保 reasonix 已加入 PATH',
};

/** v2.0.0：常见 CLI 别名 → 官方安装命令兜底 */
const CLI_ALIAS_INSTALL_HINTS: Record<string, string> = {
  'claude-code': 'npm i -g @anthropic-ai/claude-code',
  'gemini-cli': 'npm i -g @google/gemini-cli',
  'opencode-cli': 'npm i -g opencode-ai',
  'pi-cli': 'npm i -g @mariozechner/pi-coding-agent',
  'deepseek-harness':
    '请按 DeepSeek Harness 官方文档安装 dsh CLI，并确保 dsh 已加入 PATH',
  deepseek:
    '请按 DeepSeek Harness 官方文档安装 dsh CLI，并确保 dsh 已加入 PATH',
};

/** 判断是否为外部 CLI 适配器（排除宿主托管与 OpenAI 兼容 API） */
function isExternalCliAdapter(adapter: {
  id: string;
  executionMode?: string;
}): boolean {
  const id = (adapter.id ?? '').trim().toLowerCase();
  if (!id) return false;
  if (id === 'host-delegated' || id === 'openai-compat') return false;
  if (adapter.executionMode && adapter.executionMode !== 'local') return false;
  return true;
}

/** 解析 CLI 官方安装命令：优先后端 installHint，其次内置常见 CLI 兜底 */
export function resolveCliInstallHint(adapter: {
  id: string;
  installHint?: string;
}): string {
  const raw =
    typeof adapter.installHint === 'string' ? adapter.installHint.trim() : '';
  if (raw) return raw;
  const key = (adapter.id ?? '').trim().toLowerCase();
  return FALLBACK_CLI_INSTALL_HINTS[key] ?? CLI_ALIAS_INSTALL_HINTS[key] ?? '';
}

const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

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

/** 后端 RuntimeGuardConfig 可选字段的本地扩展（工作包 A 新增） */
type RuntimeDraft = RuntimeGuardConfig & { autoRemindSupervisor?: boolean };

/* ---------------------- v1.3.0 流程预设（拼法与角色） ---------------------- */

const MAX_CUSTOM_WORKFLOW_PRESETS = 5;

const WORKFLOW_PHASE_OPTIONS: Array<{ id: WorkflowPresetStep['phase']; label: string }> = [
  { id: 'plan', label: '规划' },
  { id: 'implement', label: '实现' },
  { id: 'test', label: '测试' },
  { id: 'review', label: '审核' },
  { id: 'repair', label: '修复' },
];

const WORKFLOW_TASK_PATTERN_OPTIONS: Array<{ id: TaskPattern; label: string }> = [
  { id: 'assign', label: '分工' },
  { id: 'race', label: '赛马' },
  { id: 'handoff', label: '交接' },
  { id: 'review', label: '审核' },
  { id: 'rework', label: '打回' },
];

/**
 * 内置默认流程预设兜底（与后端 createDefaultWorkflowPresets 同一份模板）：
 * 仅在概览尚未下发 workflowPresets 字段时用于展示，避免空白画布。
 * v2.1.0：完整覆盖 5 套内置工作流谱系（极速单兵 / 标准研发闭环 / 并行分工攻坚 / 赛马优选 / 只读深度审计）。
 */
const FALLBACK_WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    id: 'default-solo-fast',
    name: '极速单兵',
    description:
      '单兵直推的极速路径：一名执行者直连门禁快速收口，适合小修小改与明确单点任务',
    builtin: true,
    steps: [
      { id: 'implement', phase: 'implement', label: '单兵直推实现', taskPattern: 'handoff' },
      { id: 'test', phase: 'test', label: '门禁快速验收', taskPattern: 'handoff' },
    ],
  },
  {
    id: 'default-standard',
    name: '标准研发闭环',
    description:
      '规划 → 编码 → 测试 → 独立只读审核 → 打回修复的完整闭环，适合常规功能开发',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '规划扫描', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '编码实现', taskPattern: 'handoff' },
      { id: 'test', phase: 'test', label: '测试验证', taskPattern: 'handoff' },
      { id: 'review', phase: 'review', label: '独立只读审核', taskPattern: 'review' },
      { id: 'repair', phase: 'repair', label: '打回修复', taskPattern: 'rework' },
    ],
  },
  {
    id: 'default-parallel-split',
    name: '并行分工攻坚',
    description:
      '先拆解再并行分工实现、统一汇总审核验收，适合可切分的中大型任务攻坚',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '需求拆解分工', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '并行分工实现', taskPattern: 'assign' },
      { id: 'review', phase: 'review', label: '汇总只读审核', taskPattern: 'review' },
      { id: 'test', phase: 'test', label: '统一门禁验收', taskPattern: 'handoff' },
    ],
  },
  {
    id: 'default-race-compare',
    name: '赛马优选',
    description:
      '多路并行赛马实现，独立审核对比择优，最终验收收口，适合方案不确定需比稿的任务',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '需求拆解', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '双路赛马实现', taskPattern: 'race' },
      { id: 'review', phase: 'review', label: '对比审核择优', taskPattern: 'review' },
      { id: 'test', phase: 'test', label: '最终验收', taskPattern: 'handoff' },
    ],
  },
  {
    id: 'default-audit-readonly',
    name: '只读深度审计',
    description:
      '只读扫描与独立复核，不落任何代码改动，适合安全审计、故障复盘与代码体检',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '审计范围扫描', taskPattern: 'assign' },
      { id: 'review', phase: 'review', label: '只读深度审计', taskPattern: 'review' },
      { id: 'test', phase: 'test', label: '复核与结论报告', taskPattern: 'handoff' },
    ],
  },
];

/** v2.1.0：工作流谱系图标判定（与工作台编排公示条同一套语义关键词） */
const WORKFLOW_PRESET_ICON_RULES: Array<{ pattern: RegExp; icon: string }> = [
  { pattern: /极速|单兵|快修|轻量|solo|speed|fast|quick/i, icon: '⚡' },
  { pattern: /标准|闭环|默认|standard|default/i, icon: '🧭' },
  { pattern: /并行|分工|攻坚|parallel|split|swarm/i, icon: '🔀' },
  { pattern: /赛马|择优|对比|race/i, icon: '🏁' },
  { pattern: /只读|审计|体检|巡检|audit|readonly|read-only/i, icon: '🔍' },
];

function workflowPresetIcon(preset: { id?: string; name?: string }): string {
  const haystack = `${preset.name ?? ''} ${preset.id ?? ''}`;
  return (
    WORKFLOW_PRESET_ICON_RULES.find((rule) => rule.pattern.test(haystack))?.icon ??
    '🧩'
  );
}

function workflowPhaseLabel(phase: WorkflowPresetStep['phase']): string {
  return WORKFLOW_PHASE_OPTIONS.find((opt) => opt.id === phase)?.label ?? phase;
}

function workflowTaskPatternLabel(pattern?: TaskPattern): string {
  if (!pattern) return '自动';
  return (
    WORKFLOW_TASK_PATTERN_OPTIONS.find((opt) => opt.id === pattern)?.label ?? pattern
  );
}

/** 归一化后端下发的流程预设：非法/重复项安全剔除，空列表回退内置默认模板 */
function normalizeWorkflowPresetList(raw: unknown): WorkflowPreset[] {
  if (!Array.isArray(raw)) return cloneDeep(FALLBACK_WORKFLOW_PRESETS);
  const out: WorkflowPreset[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Partial<WorkflowPreset>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!id || !name || seenIds.has(id)) continue;
    const steps: WorkflowPresetStep[] = [];
    const seenStepIds = new Set<string>();
    for (const rawStep of Array.isArray(p.steps) ? p.steps : []) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const s = rawStep as Partial<WorkflowPresetStep>;
      const stepId = typeof s.id === 'string' ? s.id.trim() : '';
      if (!stepId || seenStepIds.has(stepId)) continue;
      const phase = WORKFLOW_PHASE_OPTIONS.some((opt) => opt.id === s.phase)
        ? (s.phase as WorkflowPresetStep['phase'])
        : 'implement';
      const taskPattern = WORKFLOW_TASK_PATTERN_OPTIONS.some(
        (opt) => opt.id === s.taskPattern,
      )
        ? (s.taskPattern as TaskPattern)
        : undefined;
      seenStepIds.add(stepId);
      steps.push({
        id: stepId,
        phase,
        label:
          typeof s.label === 'string' && s.label.trim()
            ? s.label.trim()
            : workflowPhaseLabel(phase),
        ...(taskPattern ? { taskPattern } : {}),
        ...(typeof s.roleId === 'string' && s.roleId.trim()
          ? { roleId: s.roleId.trim() }
          : {}),
        ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
      });
    }
    if (steps.length === 0) continue;
    seenIds.add(id);
    out.push({
      id,
      name,
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
      ...(typeof p.builtin === 'boolean' ? { builtin: p.builtin } : {}),
      steps,
      ...(typeof p.updatedAt === 'string' ? { updatedAt: p.updatedAt } : {}),
    });
  }
  return out.length > 0 ? out : cloneDeep(FALLBACK_WORKFLOW_PRESETS);
}

function normalizeTelemetryClient(
  raw?: Partial<TelemetryConfig> | null,
): TelemetryConfig {
  const p = raw ?? {};
  return {
    traceEnabled: typeof p.traceEnabled === 'boolean' ? p.traceEnabled : true,
    evalEnabled: typeof p.evalEnabled === 'boolean' ? p.evalEnabled : true,
    crossSessionMonitorEnabled:
      typeof p.crossSessionMonitorEnabled === 'boolean'
        ? p.crossSessionMonitorEnabled
        : true,
    supervisorEnabled:
      typeof p.supervisorEnabled === 'boolean' ? p.supervisorEnabled : true,
    governanceMode:
      p.governanceMode === 'off' ||
      p.governanceMode === 'remind' ||
      p.governanceMode === 'ask' ||
      p.governanceMode === 'enforce'
        ? p.governanceMode
        : 'enforce',
    warnTokens: typeof p.warnTokens === 'number' ? p.warnTokens : 10000,
    askTokens: typeof p.askTokens === 'number' ? p.askTokens : 18000,
    blockTokens: typeof p.blockTokens === 'number' ? p.blockTokens : 28000,
    askDirectFiles: typeof p.askDirectFiles === 'number' ? p.askDirectFiles : 3,
    blockDirectFiles:
      typeof p.blockDirectFiles === 'number' ? p.blockDirectFiles : 5,
    stopGuardEnabled: p.stopGuardEnabled !== false,
    bypassedConversations: Array.isArray(p.bypassedConversations)
      ? p.bypassedConversations.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

function normalizeRetentionClient(
  raw?: Partial<RetentionConfig> | null,
): RetentionConfig {
  const p = raw ?? {};
  return {
    retentionDays:
      typeof p.retentionDays === 'number' && Number.isFinite(p.retentionDays)
        ? p.retentionDays
        : 180,
    expiredAction: p.expiredAction === 'delete_all' ? 'delete_all' : 'slim_logs',
    syncDeleteWithHost: p.syncDeleteWithHost !== false,
    autoProbeHours:
      typeof p.autoProbeHours === 'number' && Number.isFinite(p.autoProbeHours)
        ? p.autoProbeHours
        : 24,
    ...(typeof p.lastProbeAt === 'string' ? { lastProbeAt: p.lastProbeAt } : {}),
  };
}

function normalizeRuntimeClient(
  raw?: Partial<RuntimeDraft> | null,
): RuntimeDraft {
  const p = raw ?? {};
  return {
    defaultProfileId:
      typeof p.defaultProfileId === 'string' && p.defaultProfileId.trim()
        ? p.defaultProfileId
        : 'ratio-10',
    maxConcurrentAgents:
      typeof p.maxConcurrentAgents === 'number' ? p.maxConcurrentAgents : 3,
    defaultMaxSteps:
      typeof p.defaultMaxSteps === 'number' ? p.defaultMaxSteps : 80,
    globalSystemAddon:
      typeof p.globalSystemAddon === 'string' ? p.globalSystemAddon : '',
    pollRunningMs:
      typeof p.pollRunningMs === 'number' ? p.pollRunningMs : 1500,
    pollIdleMs: typeof p.pollIdleMs === 'number' ? p.pollIdleMs : 4000,
    autoNotifyOnFinish: p.autoNotifyOnFinish === true,
    autoRemindSupervisor: p.autoRemindSupervisor === true,
  };
}

function normalizeRetryPolicyClient(
  raw?: Partial<RetryPolicyConfig> | null,
): RetryPolicyConfig {
  const p = raw ?? {};
  const maxAutoRetries =
    typeof p.maxAutoRetries === 'number' && Number.isFinite(p.maxAutoRetries)
      ? Math.min(5, Math.max(0, Math.trunc(p.maxAutoRetries)))
      : 2;
  return {
    maxAutoRetries,
    autoResumeOnStepLimit:
      typeof p.autoResumeOnStepLimit === 'boolean'
        ? p.autoResumeOnStepLimit
        : true,
    exhaustedAction: 'report_host',
  };
}

function cloneDeep<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatUpdatedAt(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDateTime(iso?: string): string {
  if (!iso) return '尚未探测';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatClockTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function shortId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 18) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-6)}`;
}

function costTierLabel(tier: CostTier): string {
  return COST_TIERS.find(([key]) => key === tier)?.[1] ?? tier;
}

function percentLabel(ratio: number | undefined): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${Math.round(ratio * 100)}%`;
}

function parsePositiveInt(value: string, fallback: number, min = 1, max = 9999): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const truncated = Math.trunc(parsed);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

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

/** 体积友好显示（B / KB / MB / GB） */
function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** v1.6.1：截断短标签（总长不超过 max 字，超长以 … 收尾） */
function truncateLabel(text: string, max = 10): string {
  const value = (text ?? '').trim();
  if (!value) return '';
  if (max <= 0) return '';
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

/** v1.6.1：查找与完整会话 ID 匹配的 DOM 元素（用于复制失败时兜底选中） */
function findSessionIdElement(text: string): HTMLElement | null {
  if (!text) return null;
  try {
    const nodes = document.querySelectorAll<HTMLElement>('[data-session-id]');
    for (const node of nodes) {
      if (node.dataset.sessionId === text) return node;
    }
  } catch {
    // 忽略 DOM 查询失败
  }
  return null;
}

/** v1.6.1：选中指定元素文本，便于用户直接 Ctrl+C */
function selectElementText(element: HTMLElement | null): boolean {
  if (!element) return false;
  try {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (!selection) return false;
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  } catch {
    return false;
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

interface DisplayAdapter extends AdapterProbeStatus {
  removable?: boolean;
  note?: string;
  /** v2.0.0：后端下发的官方安装命令（未安装时展示并支持一键复制） */
  installHint?: string;
  /** v2.0.0：OpenAI 兼容 API 等非本机 CLI 适配器（不展示已安装/未安装 CLI 徽标） */
  notCli?: boolean;
}

interface CliFormState {
  id: string;
  displayName: string;
  command: string;
  argsTemplate: string;
  parser: CliOutputParserKind;
  defaultModel: string;
  costTier: CostTier;
}

interface ApiFormState {
  id: string;
  displayName: string;
  model: string;
  costTier: CostTier;
  baseUrlEnv: string;
  baseUrl: string;
  apiKeyEnv: string;
}

interface UpgradeDisplay {
  ok?: boolean;
  message: string;
  hasUpdate?: boolean;
  currentVersion?: string;
  sourceVersion?: string;
}

const EMPTY_CLI_FORM: CliFormState = {
  id: '',
  displayName: '',
  command: '',
  argsTemplate: '',
  parser: 'plain-text',
  defaultModel: '',
  costTier: 'standard',
};

const EMPTY_API_FORM: ApiFormState = {
  id: '',
  displayName: '',
  model: '',
  costTier: 'standard',
  baseUrlEnv: 'OPENAI_BASE_URL',
  baseUrl: '',
  apiKeyEnv: 'OPENAI_API_KEY',
};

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
  const [sessionCleanupPreview, setSessionCleanupPreview] = useState<{
    conversationId: string;
    olderThanDays: number;
    affectedCount: number;
    freedBytes: number;
  } | null>(null);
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
  const [presetDialog, setPresetDialog] = useState<{
    mode: 'saveAs' | 'rename';
    name: string;
    targetId?: string;
  } | null>(null);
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

  const markPresetDirty = () => {
    presetDirtyRef.current = true;
    setPresetDirty(true);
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
        await handleRefresh(false);
      }
      notifyRef.current(
        res.message ||
          (action === 'delete_pipeline'
            ? '已删除历史流水线（0 主 AI Token）'
            : '清理完成（0 主 AI Token）'),
      );
      setPendingDeleteId('');
    } catch (err) {
      notifyRef.current(
        `${action === 'delete_pipeline' ? '删除流水线' : '清理'}失败：${errorMessage(err)}`,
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
      notifyRef.current('历史匿名分组未关联会话 ID，无法按会话定向清理');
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
        notifyRef.current(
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
      notifyRef.current(`预览按会话清理失败：${errorMessage(err)}`);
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
        await handleRefresh(false);
      }
      notifyRef.current(
        res.message ||
          `已清理 ${res.affectedCount} 条历史流水线（释放 ${formatByteSize(res.freedBytes)}）`,
      );
    } catch (err) {
      notifyRef.current(`按会话清理失败：${errorMessage(err)}`);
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

  /* v1.3.0：当前预览/编辑的流程预设与个人配置数量 */
  const currentWorkflowPreset = useMemo(
    () =>
      presetDrafts.find((preset) => preset.id === previewPresetId) ??
      presetDrafts[0],
    [presetDrafts, previewPresetId],
  );
  const customWorkflowPresetCount = useMemo(
    () => presetDrafts.filter((preset) => preset.builtin !== true).length,
    [presetDrafts],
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

  /* ---------------------- v1.3.0 流程预设可视化拖拽编排 ---------------------- */

  const updateCurrentWorkflowPreset = (
    updater: (preset: WorkflowPreset) => WorkflowPreset,
  ) => {
    if (!currentWorkflowPreset || currentWorkflowPreset.builtin === true) return;
    const targetId = currentWorkflowPreset.id;
    setPresetDrafts((prev) =>
      prev.map((preset) =>
        preset.id === targetId ? updater(cloneDeep(preset)) : preset,
      ),
    );
    markPresetDirty();
  };

  const updateWorkflowStep = (index: number, patch: Partial<WorkflowPresetStep>) => {
    updateCurrentWorkflowPreset((preset) => ({
      ...preset,
      steps: preset.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    }));
  };

  const moveWorkflowStep = (from: number, to: number) => {
    if (from === to) return;
    if (!currentWorkflowPreset || currentWorkflowPreset.builtin === true) return;
    const total = currentWorkflowPreset.steps.length;
    if (from < 0 || from >= total || to < 0 || to >= total) return;
    updateCurrentWorkflowPreset((preset) => {
      if (from >= preset.steps.length || to >= preset.steps.length) return preset;
      const steps = [...preset.steps];
      const [moved] = steps.splice(from, 1);
      if (!moved) return preset;
      steps.splice(to, 0, moved);
      return { ...preset, steps };
    });
  };

  const addWorkflowStep = () => {
    updateCurrentWorkflowPreset((preset) => {
      const base = Date.now().toString(36);
      let stepId = `wf-step-${base}`;
      let suffix = 1;
      while (preset.steps.some((step) => step.id === stepId)) {
        stepId = `wf-step-${base}-${suffix}`;
        suffix += 1;
      }
      const nextStep: WorkflowPresetStep = {
        id: stepId,
        phase: 'implement',
        label: `新增阶段 ${preset.steps.length + 1}`,
        taskPattern: 'handoff',
        enabled: true,
      };
      return { ...preset, steps: [...preset.steps, nextStep] };
    });
  };

  const removeWorkflowStep = (index: number) => {
    if (!currentWorkflowPreset || currentWorkflowPreset.builtin === true) return;
    if (currentWorkflowPreset.steps.length <= 1) {
      notifyRef.current('流程至少需要保留 1 个阶段节点');
      return;
    }
    updateCurrentWorkflowPreset((preset) => ({
      ...preset,
      steps: preset.steps.filter((_, i) => i !== index),
    }));
  };

  /** 保存前规整：空标题回退阶段名、修正名称空白，保证与后端严格校验对齐 */
  const buildWorkflowPresetPayloadList = (
    presets: WorkflowPreset[],
  ): WorkflowPreset[] =>
    presets.map((preset) => {
      const copy = cloneDeep(preset);
      return {
        ...copy,
        name: copy.name.trim() || copy.id,
        steps: copy.steps.map((step) => ({
          ...step,
          label: step.label.trim() || workflowPhaseLabel(step.phase),
        })),
      };
    });

  const saveWorkflowPresetPayload = async (
    payload: Record<string, unknown>,
    successMessage: string,
    busy: string,
  ): Promise<boolean> => {
    if (!transport) {
      notifyRef.current('当前未连接宿主，无法保存流程预设');
      return false;
    }
    setBusyKey(busy);
    try {
      const ov = await transport.saveGlobalSettings(payload);
      presetDirtyRef.current = false;
      setPresetDirty(false);
      applyOverview(ov, {});
      notifyRef.current(successMessage);
      return true;
    } catch (err) {
      notifyRef.current(`保存流程预设失败：${errorMessage(err)}`);
      return false;
    } finally {
      setBusyKey('');
    }
  };

  const validateWorkflowDraftSteps = (presets: WorkflowPreset[]): boolean => {
    const emptyPreset = presets.find((preset) => preset.steps.length === 0);
    if (emptyPreset) {
      notifyRef.current(`流程预设「${emptyPreset.name}」至少需要保留 1 个阶段节点`);
      return false;
    }
    return true;
  };

  /** 保存当前流程配置（内置模板 + 个人配置整套原子持久化） */
  const handleSaveWorkflowPresets = async () => {
    if (presetDrafts.length === 0) return;
    if (!validateWorkflowDraftSteps(presetDrafts)) return;
    const activeId = presetDrafts.some((preset) => preset.id === activePresetIdDraft)
      ? activePresetIdDraft
      : presetDrafts[0]?.id ?? '';
    const payloadList = buildWorkflowPresetPayloadList(presetDrafts);
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: activeId },
      '流程预设已保存并立即生效',
      'save-workflow-presets',
    );
  };

  /** 设为默认生效（顺带持久化当前草稿，避免丢失未保存编排） */
  const handleActivateWorkflowPreset = async (presetId: string) => {
    const target = presetDrafts.find((preset) => preset.id === presetId);
    if (!target) return;
    if (!validateWorkflowDraftSteps(presetDrafts)) return;
    const payloadList = buildWorkflowPresetPayloadList(presetDrafts);
    const ok = await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: presetId },
      `已将流程预设「${target.name}」设为默认生效`,
      'activate-workflow-preset',
    );
    if (ok) {
      setActivePresetIdDraft(presetId);
      setPreviewPresetId(presetId);
    }
  };

  const selectWorkflowPresetForPreview = (presetId: string) => {
    setPreviewPresetId(presetId);
    setPresetPendingDeleteId('');
    setPresetDialog(null);
    setPresetDragIndex(null);
    setPresetDragOverIndex(null);
  };

  const openWorkflowSaveAsDialog = () => {
    if (!currentWorkflowPreset) return;
    if (customWorkflowPresetCount >= MAX_CUSTOM_WORKFLOW_PRESETS) {
      notifyRef.current(
        `最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置，请先删除或覆盖现有配置`,
      );
      return;
    }
    const baseName = `${currentWorkflowPreset.name} 副本`.trim().slice(0, 40);
    setPresetPendingDeleteId('');
    setPresetDialog({ mode: 'saveAs', name: baseName });
  };

  const openWorkflowRenameDialog = (preset: WorkflowPreset) => {
    if (preset.builtin === true) {
      notifyRef.current('内置模板不支持重命名，仅可复制另存为个人配置');
      return;
    }
    setPresetPendingDeleteId('');
    setPresetDialog({ mode: 'rename', name: preset.name, targetId: preset.id });
  };

  const handleConfirmWorkflowDialog = async () => {
    const dialog = presetDialog;
    if (!dialog) return;
    const name = dialog.name.trim();
    if (!name) {
      notifyRef.current('请填写流程预设名称');
      return;
    }
    const duplicated = presetDrafts.some(
      (preset) =>
        preset.name.trim() === name &&
        !(dialog.mode === 'rename' && preset.id === dialog.targetId),
    );
    if (duplicated) {
      notifyRef.current(`已存在同名流程预设「${name}」，请更换名称`);
      return;
    }

    if (dialog.mode === 'rename') {
      const targetId = dialog.targetId;
      if (!targetId) return;
      const target = presetDrafts.find((preset) => preset.id === targetId);
      if (!target || target.builtin === true) {
        notifyRef.current('内置模板不支持重命名，仅可复制另存为个人配置');
        return;
      }
      const nextPresets = presetDrafts.map((preset) =>
        preset.id === targetId
          ? { ...cloneDeep(preset), name, updatedAt: new Date().toISOString() }
          : preset,
      );
      const payloadList = buildWorkflowPresetPayloadList(nextPresets);
      setPresetDrafts(nextPresets);
      setPresetDialog(null);
      markPresetDirty();
      await saveWorkflowPresetPayload(
        { workflowPresets: payloadList, activeWorkflowPresetId: activePresetIdDraft },
        `已重命名个人流程预设为「${name}」`,
        'save-workflow-presets',
      );
      return;
    }

    /* saveAs：将当前步骤编排复制为新个人配置 */
    if (customWorkflowPresetCount >= MAX_CUSTOM_WORKFLOW_PRESETS) {
      notifyRef.current(
        `最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置，请先删除或覆盖现有配置`,
      );
      return;
    }
    const base = currentWorkflowPreset;
    if (!base || base.steps.length === 0) {
      notifyRef.current('当前预设没有阶段节点，无法另存为个人配置');
      return;
    }
    const stamp = Date.now().toString(36);
    let newId = `custom-${stamp}`;
    let suffix = 1;
    while (presetDrafts.some((preset) => preset.id === newId)) {
      newId = `custom-${stamp}-${suffix}`;
      suffix += 1;
    }
    const newPreset: WorkflowPreset = {
      id: newId,
      name,
      description: `基于「${base.name}」另存`,
      builtin: false,
      steps: cloneDeep(base.steps),
      updatedAt: new Date().toISOString(),
    };
    const nextPresets = [...presetDrafts, newPreset];
    const payloadList = buildWorkflowPresetPayloadList(nextPresets);
    setPresetDrafts(nextPresets);
    setPreviewPresetId(newId);
    setPresetDialog(null);
    markPresetDirty();
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: activePresetIdDraft },
      `已另存个人流程配置「${name}」`,
      'save-workflow-presets',
    );
  };

  /** 覆盖保存：将当前画布编排写回当前个人配置 */
  const handleOverwriteWorkflowPreset = async () => {
    const target = currentWorkflowPreset;
    if (!target) return;
    if (target.builtin === true) {
      notifyRef.current('内置模板只读，请先「另存为个人配置」后再编辑保存');
      return;
    }
    if (!validateWorkflowDraftSteps(presetDrafts)) return;
    const updatedAt = new Date().toISOString();
    const nextPresets = presetDrafts.map((preset) =>
      preset.id === target.id ? { ...cloneDeep(preset), updatedAt } : preset,
    );
    const payloadList = buildWorkflowPresetPayloadList(nextPresets);
    setPresetDrafts(nextPresets);
    markPresetDirty();
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: activePresetIdDraft },
      `已覆盖保存个人流程配置「${target.name}」`,
      'save-workflow-presets',
    );
  };

  const handleDeleteWorkflowPreset = async (presetId: string) => {
    const target = presetDrafts.find((preset) => preset.id === presetId);
    if (!target) {
      setPresetPendingDeleteId('');
      return;
    }
    if (target.builtin === true) {
      notifyRef.current('内置模板不可删除，仅可复制另存为个人配置');
      setPresetPendingDeleteId('');
      return;
    }
    const nextPresets = presetDrafts.filter((preset) => preset.id !== presetId);
    if (nextPresets.length === 0) {
      notifyRef.current('至少需要保留一套流程预设');
      return;
    }
    const nextActive =
      activePresetIdDraft === presetId ? nextPresets[0].id : activePresetIdDraft;
    const nextPreview =
      previewPresetId === presetId ? nextPresets[0].id : previewPresetId;
    const payloadList = buildWorkflowPresetPayloadList(nextPresets);
    setPresetDrafts(nextPresets);
    setActivePresetIdDraft(nextActive);
    setPreviewPresetId(nextPreview);
    setPresetPendingDeleteId('');
    setPresetDialog(null);
    markPresetDirty();
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: nextActive },
      `已删除个人流程配置「${target.name}」`,
      'save-workflow-presets',
    );
  };

  /** ↺ Reset 恢复默认：一键调用 saveGlobalSettings({ resetWorkflowPresets: true }) */
  const handleResetWorkflowPresets = async () => {
    if (!transport) {
      notifyRef.current('当前未连接宿主，无法恢复默认流程预设');
      return;
    }
    setBusyKey('reset-workflow-presets');
    try {
      const ov = await transport.saveGlobalSettings({ resetWorkflowPresets: true });
      presetDirtyRef.current = false;
      setPresetDirty(false);
      setPresetDialog(null);
      setPresetPendingDeleteId('');
      setPresetResetConfirm(false);
      const serverPresets = ov.config?.workflowPresets;
      applyOverview(ov, {});
      if (!Array.isArray(serverPresets)) {
        const defaults = cloneDeep(FALLBACK_WORKFLOW_PRESETS);
        setPresetDrafts(defaults);
        setActivePresetIdDraft(defaults[0]?.id ?? '');
        setPreviewPresetId(defaults[0]?.id ?? '');
      }
      notifyRef.current('已恢复内置默认流程预设');
    } catch (err) {
      notifyRef.current(`恢复默认流程预设失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  /* 拖拽编排（原生 HTML5 Drag & Drop，带视觉占位反馈） */
  const handleWorkflowDragStart = (
    e: React.DragEvent<HTMLDivElement>,
    index: number,
  ) => {
    if (currentWorkflowPreset?.builtin === true) {
      e.preventDefault();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('input, select, textarea, button')
    ) {
      e.preventDefault();
      return;
    }
    setPresetDragIndex(index);
    setPresetDragOverIndex(index);
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
    } catch {
      // 某些宿主环境限制 dataTransfer 写入，降级使用 state 传递索引
    }
  };

  const handleWorkflowDragOver = (
    e: React.DragEvent<HTMLDivElement>,
    index: number,
  ) => {
    if (currentWorkflowPreset?.builtin === true || presetDragIndex === null) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = 'move';
    } catch {
      // 忽略只读 dataTransfer
    }
    if (presetDragOverIndex !== index) setPresetDragOverIndex(index);
  };

  const handleWorkflowDrop = (
    e: React.DragEvent<HTMLDivElement>,
    index: number,
  ) => {
    e.preventDefault();
    if (currentWorkflowPreset?.builtin === true) return;
    let parsed = Number.NaN;
    try {
      const raw = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
      if (raw) parsed = Number(raw);
    } catch {
      // 忽略读取失败，退回 state 中记录的拖拽起点
    }
    const from = Number.isInteger(parsed) ? parsed : presetDragIndex;
    setPresetDragIndex(null);
    setPresetDragOverIndex(null);
    if (from === null || from < 0 || from === index) return;
    moveWorkflowStep(from, index);
  };

  const handleWorkflowDragEnd = () => {
    setPresetDragIndex(null);
    setPresetDragOverIndex(null);
  };

  /* ------------------------------ 本机 Agent ------------------------------ */

  const agentItems = useMemo<DisplayAdapter[]>(() => {
    const adapters = overview?.adapters ?? [];
    const customClis = overview?.config?.customClis ?? [];
    const openAiAgents = overview?.config?.openaiCompatAgents ?? [];
    const list: DisplayAdapter[] = adapters.map((adapter) => ({
      ...adapter,
      removable: !BUILTIN_ADAPTER_IDS.has(adapter.id),
    }));
    const known = new Set(list.map((item) => item.id));
    for (const cli of customClis) {
      if (known.has(cli.id)) continue;
      known.add(cli.id);
      list.push({
        id: cli.id,
        displayName: cli.displayName || cli.id,
        executionMode: 'local',
        available: false,
        reason: '已持久化配置，等待下次探测确认可执行文件',
        registered: true,
        capabilities: {
          streaming: true,
          resume: Boolean(cli.resumeArgsTemplate?.length),
          review: false,
          metrics: true,
          thinking: cli.parser !== 'plain-text',
        },
        removable: true,
        note: `命令：${cli.command}`,
      });
    }
    for (const spec of openAiAgents) {
      if (known.has(spec.id)) continue;
      known.add(spec.id);
      list.push({
        id: spec.id,
        displayName: `${spec.displayName} · ${spec.model}`,
        executionMode: 'local',
        available: true,
        reason: `OpenAI 兼容 API · 密钥环境变量 ${spec.apiKeyEnv}`,
        registered: true,
        capabilities: {
          streaming: true,
          resume: false,
          review: true,
          metrics: true,
          thinking: true,
        },
        removable: true,
        note: `Base URL 环境变量：${spec.baseUrlEnv}${
          spec.baseUrl ? ` · ${spec.baseUrl}` : ''
        }`,
        notCli: true,
      });
    }
    return list;
  }, [overview]);

  const registeredAgents = useMemo(
    () => agentItems.filter((item) => item.registered),
    [agentItems],
  );
  const candidateAgents = useMemo(
    () => agentItems.filter((item) => !item.registered),
    [agentItems],
  );
  const availableCandidates = useMemo(
    () => candidateAgents.filter((item) => item.available),
    [candidateAgents],
  );
  const availableCandidateIds = useMemo(
    () => availableCandidates.map((item) => item.id),
    [availableCandidates],
  );
  const newlyDiscovered = availableCandidates.length;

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

  const handleQuickRegisterCli = async (candidate: AdapterProbeStatus) => {
    if (!transport) return;
    setBusyKey(`quick-register:${candidate.id}`);
    try {
      const ov = await transport.registerGlobalAgent({
        kind: 'cli-quick',
        id: candidate.id,
      });
      applyOverview(ov, {});
      notifyRef.current(
        `已自动接入 ${candidate.displayName}（免填参数，即刻可用）`,
      );
    } catch (err) {
      notifyRef.current(
        `一键接入 ${candidate.displayName} 失败：${errorMessage(err)}`,
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleRemoveAgent = async (id: string) => {
    if (!transport) return;
    setBusyKey(`remove-agent:${id}`);
    try {
      const ov = await transport.removeAgent(id);
      applyOverview(ov, {});
      setPendingRemoveAgentId('');
      notifyRef.current(`已删除自定义 Agent：${id}`);
    } catch (err) {
      notifyRef.current(`删除 Agent 失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleRegisterCli = async () => {
    if (!transport) return;
    const id = cliForm.id.trim();
    const displayName = cliForm.displayName.trim() || id;
    const command = cliForm.command.trim();
    const argsTemplate = cliForm.argsTemplate
      .split(/\r?\n|\s+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!AGENT_ID_RE.test(id)) {
      notifyRef.current(
        'CLI Agent ID 必须为小写字母开头，仅含小写字母、数字与短横线（2~40 位）',
      );
      return;
    }
    if (!command) {
      notifyRef.current('请填写可执行命令');
      return;
    }
    if (argsTemplate.length === 0) {
      notifyRef.current(
        '参数模板不能为空：每行或空格分隔一个参数，支持 {cwd}/{model}/{prompt}/{sessionId}',
      );
      return;
    }
    const cli: CustomCliSpec = {
      id,
      displayName,
      command,
      argsTemplate,
      parser: cliForm.parser,
    };
    const payload: Record<string, unknown> = {
      kind: 'cli',
      cli,
      costTier: cliForm.costTier,
    };
    const defaultModel = cliForm.defaultModel.trim();
    if (defaultModel) payload.defaultModel = defaultModel;

    setBusyKey('register-agent');
    try {
      const ov = await transport.registerAgent(payload);
      applyOverview(ov, {});
      setCliForm(EMPTY_CLI_FORM);
      setAgentFormOpen(false);
      notifyRef.current(`已接入本机 CLI：${displayName}，可在「拼法与角色」为阶段指定角色`);
    } catch (err) {
      notifyRef.current(`接入本机 CLI 失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleRegisterApi = async () => {
    if (!transport) return;
    const id = apiForm.id.trim();
    const displayName = apiForm.displayName.trim();
    const model = apiForm.model.trim();
    const baseUrlEnv = apiForm.baseUrlEnv.trim();
    const apiKeyEnv = apiForm.apiKeyEnv.trim();
    const baseUrl = apiForm.baseUrl.trim();
    if (!AGENT_ID_RE.test(id)) {
      notifyRef.current(
        'OpenAI 兼容 Agent ID 必须为小写字母开头，仅含小写字母、数字与短横线（2~40 位）',
      );
      return;
    }
    if (!displayName) {
      notifyRef.current('请填写显示名');
      return;
    }
    if (!model) {
      notifyRef.current('请填写模型名');
      return;
    }
    if (!ENV_NAME_RE.test(baseUrlEnv)) {
      notifyRef.current('Base URL 环境变量名必须是大写字母开头，仅含大写字母、数字与下划线');
      return;
    }
    if (!ENV_NAME_RE.test(apiKeyEnv)) {
      notifyRef.current('API Key 环境变量名必须是大写字母开头，仅含大写字母、数字与下划线');
      return;
    }
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      notifyRef.current('非敏感 Base URL 仅允许 http:// 或 https:// 协议');
      return;
    }
    const spec: OpenAiCompatSpec = {
      id,
      displayName,
      model,
      costTier: apiForm.costTier,
      baseUrlEnv,
      apiKeyEnv,
      ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
    };
    setBusyKey('register-agent');
    try {
      const ov = await transport.registerAgent({ kind: 'openai-compat', spec });
      applyOverview(ov, {});
      setApiForm(EMPTY_API_FORM);
      setAgentFormOpen(false);
      notifyRef.current(`已接入 OpenAI 兼容 Agent：${displayName}（${model}）`);
    } catch (err) {
      notifyRef.current(`接入 OpenAI 兼容 Agent 失败：${errorMessage(err)}`);
    } finally {
      setBusyKey('');
    }
  };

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
    if (!text) return;
    let copied = false;
    try {
      copied = await copyTextToClipboard(text);
    } catch {
      copied = false;
    }
    if (copied) {
      notifyRef.current(
        !okMessage || okMessage === '已复制会话 ID'
          ? `已复制会话 ID: ${text.slice(0, 8)}`
          : okMessage,
      );
      return;
    }
    notifyRef.current('请按 Ctrl+C 复制');
    const pickTarget = () => fallbackElement ?? findSessionIdElement(text);
    const target = pickTarget();
    if (target) {
      selectElementText(target);
    } else if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      window.requestAnimationFrame(() => {
        selectElementText(pickTarget());
      });
    }
  };

  /** v2.0.0：一键复制未安装 CLI 的官方安装命令 */
  const copyInstallHint = async (hint: string) => {
    const text = (hint ?? '').trim();
    if (!text) return;
    let copied = false;
    try {
      copied = await copyTextToClipboard(text);
    } catch {
      copied = false;
    }
    notifyRef.current(
      copied ? `已复制安装命令：${text}` : '复制失败，请手动复制安装命令',
    );
  };

  /* ------------------------------ 渲染辅助 ------------------------------ */

  const serverVersionRaw = overview?.version ?? snapshot?.version;
  const hasNewerVersion = hasNewerUiVersion(serverVersionRaw);
  /** 面板当前关联的主会话 ID；undefined 表示独立浏览器 Web 未关联主会话 */
  const boundConv = boundConversationId ?? snapshot?.scopedConversationId;
  const boundSession = hasBoundSession ?? Boolean(boundConv);
  const exitAvailable =
    canExit ?? (boundSession || Boolean(snapshot) || Boolean(overview && overview.pipelines.length > 0));
  const openWorkspaceOrFallback = onOpenWorkspace ?? onReplay;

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

  const renderSessionsTab = () => {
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
        <div className="gc-follow-copy-bar" role="note">
          <div className="gc-follow-copy-text">
            <strong>Codex 右侧同屏跟随</strong>
            <span className="gc-muted">
              贴入 Codex 桌面端右侧新标签页 URL 即可同屏自动跟随
            </span>
          </div>
          <button
            type="button"
            className="gc-follow-copy-btn"
            title="http://127.0.0.1:3777/?host=codex&follow=1"
            onClick={() => {
              void copyTextToClipboard('http://127.0.0.1:3777/?host=codex&follow=1')
                .then((ok) =>
                  notifyRef.current(
                    ok
                      ? '已复制 Codex 同屏跟随地址'
                      : '复制失败，请手动复制跟随地址',
                  ),
                )
                .catch(() => notifyRef.current('复制失败，请手动复制跟随地址'));
            }}
          >
            ⧉ 复制 Codex 同屏跟随地址
          </button>
        </div>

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
  };

  /* v1.3.0：流程预设编排卡片（槽位切换 + 可视化拖拽画布 + 个人配置管理 + Reset） */
  const renderWorkflowPresetsCard = () => {
    const current = currentWorkflowPreset;
    const customCount = customWorkflowPresetCount;
    const customFull = customCount >= MAX_CUSTOM_WORKFLOW_PRESETS;
    const readonly = current?.builtin === true;
    const presetBusy =
      busyKey === 'save-workflow-presets' ||
      busyKey === 'activate-workflow-preset' ||
      busyKey === 'reset-workflow-presets';
    const pendingDeletePreset = presetPendingDeleteId
      ? presetDrafts.find((preset) => preset.id === presetPendingDeleteId)
      : undefined;
    const builtinPresetDrafts = presetDrafts.filter(
      (preset) => preset.builtin === true,
    );

    return (
      <div className="gc-card wp-card">
        <div className="gc-card-head">
          <div>
            <div className="gc-card-title">流程预设编排（拖拽可视化）</div>
            <div className="gc-card-desc">
              内置 5 套工作流谱系（极速单兵 / 标准研发闭环 / 并行分工攻坚 / 赛马优选 /
              只读深度审计）+ 最多 {MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置；可鼠标拖拽或点击 ← / →
              调整阶段顺序，点击「保存当前流程配置」原子持久化并立即生效。
            </div>
          </div>
          <div className="wp-head-actions">
            <button
              type="button"
              className="wp-btn-danger"
              disabled={busyKey === 'reset-workflow-presets'}
              title="一键恢复内置默认流程预设（带轻确认，个人配置将被清除）"
              onClick={() => {
                setPresetPendingDeleteId('');
                setPresetResetConfirm(true);
              }}
            >
              ↺ Reset 恢复默认
            </button>
          </div>
        </div>

        {presetResetConfirm && (
          <div
            className="wp-confirm-row"
            role="alertdialog"
            aria-label="确认恢复默认流程预设"
          >
            <span>
              确认恢复内置默认流程预设？当前 {customCount} 套个人配置与未保存的编排修改将被清除。
            </span>
            <span className="spacer" />
            <button
              type="button"
              disabled={presetBusy}
              onClick={() => setPresetResetConfirm(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={presetBusy}
              onClick={() => void handleResetWorkflowPresets()}
            >
              {busyKey === 'reset-workflow-presets' ? '恢复中...' : '确认恢复默认'}
            </button>
          </div>
        )}

        <div className="wp-slots">
          <div className="wp-slots-list" role="tablist" aria-label="流程预设槽位">
            {presetDrafts.map((preset) => {
              const isActive = preset.id === activePresetIdDraft;
              const isSelected = preset.id === current?.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`wp-slot ${isSelected ? 'selected' : ''} ${
                    isActive ? 'active' : ''
                  }`}
                  title={`${workflowPresetIcon(preset)} ${preset.name}${
                    preset.description ? `：${preset.description}` : ''
                  }`}
                  onClick={() => selectWorkflowPresetForPreview(preset.id)}
                >
                  <span className="wp-slot-icon" aria-hidden="true">
                    {workflowPresetIcon(preset)}
                  </span>
                  <span className="wp-slot-name">{preset.name}</span>
                  <span
                    className={`wp-slot-tag ${
                      preset.builtin === true ? 'builtin' : 'custom'
                    }`}
                  >
                    {preset.builtin === true ? '内置' : '个人'}
                  </span>
                  {isActive && <span className="wp-slot-badge">当前生效</span>}
                </button>
              );
            })}
          </div>
          <span className="wp-slot-meta gc-muted">
            个人配置 {customCount}/{MAX_CUSTOM_WORKFLOW_PRESETS}
          </span>
        </div>

        {/* v2.1.0：内置工作流谱系速览（完整呈现 5 套内置预设及适用场景，点击可切换预览） */}
        {builtinPresetDrafts.length > 0 && (
          <div className="wp-lineage" aria-label="内置工作流谱系">
            <span className="wp-lineage-title">内置工作流谱系</span>
            <div className="wp-lineage-list">
              {builtinPresetDrafts.map((preset) => {
                const isSelected = preset.id === current?.id;
                const isActive = preset.id === activePresetIdDraft;
                return (
                  <button
                    key={`lineage-${preset.id}`}
                    type="button"
                    className={`wp-lineage-chip ${isSelected ? 'selected' : ''} ${
                      isActive ? 'active' : ''
                    }`}
                    title={`${preset.name}${
                      preset.description ? `：${preset.description}` : ''
                    }`}
                    onClick={() => selectWorkflowPresetForPreview(preset.id)}
                  >
                    <span className="wp-lineage-icon" aria-hidden="true">
                      {workflowPresetIcon(preset)}
                    </span>
                    <span className="wp-lineage-name">{preset.name}</span>
                    {preset.description && (
                      <span className="wp-lineage-desc">{preset.description}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {!current && <div className="gc-empty">尚未加载流程预设配置。</div>}

        {current && (
          <>
            <div className="wp-current-bar">
              <div className="wp-current-info">
                <strong>
                  <span aria-hidden="true">{workflowPresetIcon(current)}</span>{' '}
                  {current.name}
                </strong>
                <span className="wp-hint">
                  {readonly
                    ? '内置模板只读 · 可「另存为个人配置」后自由编排'
                    : '个人配置 · 可拖拽编排阶段节点'}
                </span>
                {current.description && (
                  <span className="gc-muted">{current.description}</span>
                )}
              </div>
              <div className="wp-current-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={presetBusy || current.id === activePresetIdDraft}
                  title={
                    current.id === activePresetIdDraft
                      ? '该预设已是当前生效流程'
                      : '设为默认生效流程预设并持久化'
                  }
                  onClick={() => void handleActivateWorkflowPreset(current.id)}
                >
                  {busyKey === 'activate-workflow-preset'
                    ? '生效中...'
                    : current.id === activePresetIdDraft
                      ? '已是当前生效'
                      : '设为默认生效'}
                </button>
                <button
                  type="button"
                  disabled={customFull || presetBusy}
                  title={
                    customFull
                      ? `最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置，请先删除或覆盖现有配置`
                      : '将当前步骤编排另存为个人配置'
                  }
                  onClick={openWorkflowSaveAsDialog}
                >
                  ＋ 另存为个人配置
                </button>
                {readonly ? (
                  <button
                    type="button"
                    disabled
                    title="内置模板不可删除，仅可复制另存为个人配置"
                  >
                    删除
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={presetBusy}
                      title="重命名此个人配置"
                      onClick={() => openWorkflowRenameDialog(current)}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      disabled={presetBusy}
                      title="用当前画布编排覆盖保存此个人配置"
                      onClick={() => void handleOverwriteWorkflowPreset()}
                    >
                      覆盖保存
                    </button>
                    <button
                      type="button"
                      className="wp-btn-danger"
                      disabled={presetBusy}
                      title="删除此个人配置"
                      onClick={() => setPresetPendingDeleteId(current.id)}
                    >
                      删除
                    </button>
                  </>
                )}
              </div>
            </div>

            {customFull && (
              <div className="wp-limit-tip">
                最多保存 5 套个人配置，请先删除或覆盖现有配置（当前 {customCount}/
                {MAX_CUSTOM_WORKFLOW_PRESETS}）。
              </div>
            )}

            {pendingDeletePreset && pendingDeletePreset.builtin !== true && (
              <div
                className="wp-confirm-row danger"
                role="alertdialog"
                aria-label="确认删除个人流程预设"
              >
                <span>
                  确认删除个人配置「{pendingDeletePreset.name}」？删除后不可恢复。
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  disabled={presetBusy}
                  onClick={() => setPresetPendingDeleteId('')}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="wp-btn-danger"
                  disabled={presetBusy}
                  onClick={() => void handleDeleteWorkflowPreset(pendingDeletePreset.id)}
                >
                  确认删除
                </button>
              </div>
            )}

            {presetDialog && (
              <div
                className="wp-dialog"
                role="dialog"
                aria-label={
                  presetDialog.mode === 'saveAs' ? '另存为个人配置' : '重命名个人配置'
                }
              >
                <div className="wp-dialog-title">
                  {presetDialog.mode === 'saveAs' ? '另存为个人配置' : '重命名个人配置'}
                </div>
                <div className="wp-dialog-body">
                  <input
                    autoFocus
                    type="text"
                    draggable={false}
                    value={presetDialog.name}
                    maxLength={40}
                    placeholder="请输入流程预设名称（最多 40 字）"
                    aria-label="流程预设名称"
                    onChange={(e) =>
                      setPresetDialog((prev) =>
                        prev ? { ...prev, name: e.target.value } : prev,
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleConfirmWorkflowDialog();
                      } else if (e.key === 'Escape') {
                        setPresetDialog(null);
                      }
                    }}
                  />
                  <span className="gc-muted">
                    {presetDialog.mode === 'saveAs'
                      ? `将复制「${current.name}」的当前步骤编排为新个人配置`
                      : '仅修改个人配置名称，不影响阶段编排'}
                  </span>
                </div>
                <div className="wp-dialog-actions">
                  <button type="button" onClick={() => setPresetDialog(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={presetBusy || !presetDialog.name.trim()}
                    onClick={() => void handleConfirmWorkflowDialog()}
                  >
                    {presetBusy
                      ? '保存中...'
                      : presetDialog.mode === 'saveAs'
                        ? '保存为个人配置'
                        : '确认重命名'}
                  </button>
                </div>
              </div>
            )}

            <div
              className="wp-canvas"
              role="list"
              aria-label={`流程编排画布：${current.name}`}
            >
              {current.steps.length === 0 && (
                <div className="wp-canvas-empty">
                  当前预设暂无阶段节点，请点击下方「＋ 添加阶段节点」开始编排。
                </div>
              )}
              {current.steps.map((step, index) => {
                const dragging = presetDragIndex === index;
                const dragOver =
                  presetDragOverIndex === index &&
                  presetDragIndex !== null &&
                  presetDragIndex !== index;
                const stepDisabled = step.enabled === false;
                const knownRole = step.roleId
                  ? roles.some((role) => role.id === step.roleId)
                  : true;
                return (
                  <React.Fragment key={step.id}>
                    {index > 0 && (
                      <span className="wp-arrow" aria-hidden="true">
                        →
                      </span>
                    )}
                    <div
                      role="listitem"
                      className={`wp-node ${dragging ? 'dragging' : ''} ${
                        dragOver ? 'drag-over' : ''
                      } ${stepDisabled ? 'step-disabled' : ''} ${
                        readonly ? 'readonly' : ''
                      }`}
                      draggable={!readonly}
                      aria-label={`阶段节点 ${index + 1}：${
                        step.label || workflowPhaseLabel(step.phase)
                      }`}
                      onDragStart={(e) => handleWorkflowDragStart(e, index)}
                      onDragOver={(e) => handleWorkflowDragOver(e, index)}
                      onDrop={(e) => handleWorkflowDrop(e, index)}
                      onDragEnd={handleWorkflowDragEnd}
                    >
                      <div className="wp-node-head">
                        <span className="wp-node-index">{index + 1}.</span>
                        <span className="wp-node-title" title={step.label}>
                          {step.label || '未命名阶段'}
                        </span>
                        <span
                          className={`wp-pattern-badge ${
                            step.taskPattern ?? 'auto'
                          }`}
                        >
                          {workflowTaskPatternLabel(step.taskPattern)}
                        </span>
                        <span
                          className="wp-node-drag"
                          title={
                            readonly ? '内置模板只读' : '按住拖拽调整阶段顺序'
                          }
                          aria-hidden="true"
                        >
                          ⋮⋮
                        </span>
                      </div>

                      <label className="wp-field">
                        <span>节点标题</span>
                        <input
                          type="text"
                          draggable={false}
                          value={step.label}
                          maxLength={40}
                          disabled={readonly}
                          placeholder="例如：规划扫描"
                          onChange={(e) =>
                            updateWorkflowStep(index, { label: e.target.value })
                          }
                        />
                      </label>
                      <label className="wp-field">
                        <span>阶段</span>
                        <select
                          draggable={false}
                          value={step.phase}
                          disabled={readonly}
                          onChange={(e) =>
                            updateWorkflowStep(index, {
                              phase: e.target.value as WorkflowPresetStep['phase'],
                            })
                          }
                        >
                          {WORKFLOW_PHASE_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.id} {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="wp-field">
                        <span>拓扑连线方式</span>
                        <select
                          draggable={false}
                          value={step.taskPattern ?? ''}
                          disabled={readonly}
                          onChange={(e) =>
                            updateWorkflowStep(index, {
                              taskPattern: (e.target.value || undefined) as
                                | TaskPattern
                                | undefined,
                            })
                          }
                        >
                          <option value="">自动（继承阶段）</option>
                          {WORKFLOW_TASK_PATTERN_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.id} {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="wp-field">
                        <span>指定角色</span>
                        <select
                          draggable={false}
                          value={step.roleId ?? ''}
                          disabled={readonly}
                          onChange={(e) =>
                            updateWorkflowStep(index, {
                              roleId: e.target.value || undefined,
                            })
                          }
                        >
                          <option value="">按当前档位自动选角</option>
                          {step.roleId && !knownRole && (
                            <option value={step.roleId}>
                              {step.roleId}（角色不存在）
                            </option>
                          )}
                          {roles.map((role) => (
                            <option key={role.id} value={role.id}>
                              {role.label} · {role.modelConfig.model}
                            </option>
                          ))}
                        </select>
                      </label>

                      <div className="wp-node-foot">
                        <button
                          type="button"
                          className="wp-mini-btn"
                          disabled={readonly || index === 0}
                          aria-label={`上移阶段节点 ${index + 1}`}
                          title="上移（前移）"
                          onClick={() => moveWorkflowStep(index, index - 1)}
                        >
                          ←
                        </button>
                        <button
                          type="button"
                          className="wp-mini-btn"
                          disabled={
                            readonly || index === current.steps.length - 1
                          }
                          aria-label={`下移阶段节点 ${index + 1}`}
                          title="下移（后移）"
                          onClick={() => moveWorkflowStep(index, index + 1)}
                        >
                          →
                        </button>
                        <label
                          className="gc-check wp-toggle"
                          title="启用 / 禁用该阶段节点"
                        >
                          <input
                            type="checkbox"
                            checked={step.enabled !== false}
                            disabled={readonly}
                            onChange={(e) =>
                              updateWorkflowStep(index, {
                                enabled: e.target.checked,
                              })
                            }
                          />
                          {step.enabled !== false ? '已启用' : '已禁用'}
                        </label>
                        <button
                          type="button"
                          className="wp-node-remove"
                          disabled={readonly}
                          title={
                            readonly
                              ? '内置模板只读，请先另存为个人配置'
                              : '删除该阶段节点'
                          }
                          onClick={() => removeWorkflowStep(index)}
                        >
                          删除节点
                        </button>
                      </div>
                    </div>
                  </React.Fragment>
                );
              })}
            </div>

            <div className="wp-foot">
              <button
                type="button"
                disabled={readonly || presetBusy}
                title={
                  readonly
                    ? '内置模板只读，请先「另存为个人配置」'
                    : '在流程末尾添加一个阶段节点'
                }
                onClick={addWorkflowStep}
              >
                ＋ 添加阶段节点
              </button>
              <span className="spacer" />
              <span className="gc-muted">
                {presetDirty
                  ? '流程预设草稿有未保存修改'
                  : '流程预设已与后端同步'}
              </span>
              <button
                type="button"
                className="primary"
                disabled={presetBusy}
                title="保存当前流程配置到全局设置"
                onClick={() => void handleSaveWorkflowPresets()}
              >
                {busyKey === 'save-workflow-presets'
                  ? '保存中...'
                  : '保存当前流程配置'}
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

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
        {renderWorkflowPresetsCard()}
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

  const renderCliForm = () => (
    <div className="gc-form-wrap">
      <div className="gc-form-grid">
        <label className="gc-field">
          <span>ID</span>
          <input
            value={cliForm.id}
            placeholder="例如 my-cli"
            onChange={(e) => setCliForm((prev) => ({ ...prev, id: e.target.value }))}
          />
        </label>
        <label className="gc-field">
          <span>显示名</span>
          <input
            value={cliForm.displayName}
            placeholder="My CLI"
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, displayName: e.target.value }))
            }
          />
        </label>
        <label className="gc-field gc-field-wide">
          <span>可执行命令</span>
          <input
            value={cliForm.command}
            placeholder="my-cli 或绝对路径"
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, command: e.target.value }))
            }
          />
        </label>
        <label className="gc-field gc-field-wide">
          <span>
            参数模板
            <em>每行或空格分隔一个参数，支持 {'{cwd} {model} {prompt} {sessionId}'}</em>
          </span>
          <textarea
            rows={3}
            value={cliForm.argsTemplate}
            placeholder={'--prompt\n{prompt}'}
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, argsTemplate: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>输出解析器</span>
          <select
            value={cliForm.parser}
            onChange={(e) =>
              setCliForm((prev) => ({
                ...prev,
                parser: e.target.value as CliOutputParserKind,
              }))
            }
          >
            {PARSERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="gc-field">
          <span>默认模型</span>
          <input
            value={cliForm.defaultModel}
            placeholder="default"
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, defaultModel: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>成本档位</span>
          <select
            value={cliForm.costTier}
            onChange={(e) =>
              setCliForm((prev) => ({
                ...prev,
                costTier: e.target.value as CostTier,
              }))
            }
          >
            {COST_TIERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div className="gc-field gc-form-actions">
          <span className="spacer" />
          <button
            type="button"
            className="primary"
            disabled={busyKey === 'register-agent'}
            onClick={() => void handleRegisterCli()}
          >
            {busyKey === 'register-agent' ? '接入中...' : '接入本机 CLI'}
          </button>
        </div>
      </div>
      <div className="gc-field-hint">
        ID 需为小写字母开头、仅含小写字母/数字/短横线（2~40 位）；接入后可在「拼法与角色」为阶段指定角色。
      </div>
    </div>
  );

  const renderApiForm = () => (
    <div className="gc-form-wrap">
      <div className="gc-form-grid">
        <label className="gc-field">
          <span>ID</span>
          <input
            value={apiForm.id}
            placeholder="例如 my-api"
            onChange={(e) => setApiForm((prev) => ({ ...prev, id: e.target.value }))}
          />
        </label>
        <label className="gc-field">
          <span>显示名</span>
          <input
            value={apiForm.displayName}
            placeholder="My API Agent"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, displayName: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>模型名</span>
          <input
            value={apiForm.model}
            placeholder="grok-3"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, model: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>成本档位</span>
          <select
            value={apiForm.costTier}
            onChange={(e) =>
              setApiForm((prev) => ({
                ...prev,
                costTier: e.target.value as CostTier,
              }))
            }
          >
            {COST_TIERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="gc-field">
          <span>Base URL 环境变量名</span>
          <input
            value={apiForm.baseUrlEnv}
            placeholder="OPENAI_BASE_URL"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, baseUrlEnv: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>非敏感 Base URL（可选）</span>
          <input
            value={apiForm.baseUrl}
            placeholder="https://api.example.com/v1"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, baseUrl: e.target.value }))
            }
          />
        </label>
        <label className="gc-field gc-field-wide">
          <span>API Key 环境变量名</span>
          <input
            value={apiForm.apiKeyEnv}
            placeholder="OPENAI_API_KEY"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, apiKeyEnv: e.target.value }))
            }
          />
        </label>
        <div className="gc-field gc-form-actions">
          <span className="spacer" />
          <button
            type="button"
            className="primary"
            disabled={busyKey === 'register-agent'}
            onClick={() => void handleRegisterApi()}
          >
            {busyKey === 'register-agent' ? '接入中...' : '接入 OpenAI 兼容 API'}
          </button>
        </div>
      </div>
      <div className="gc-field-hint gc-secret-hint">
        API Key 仅保存环境变量名，绝不明文落盘密钥；Base URL 环境变量名同样只填写变量名。
      </div>
    </div>
  );

  const renderAgentsTab = () => {
    const retention = normalizeRetentionClient(overview?.config?.retention);
    const lastProbeAt = retention.lastProbeAt;
    const autoProbeText =
      retention.autoProbeHours > 0
        ? `每 ${retention.autoProbeHours} 小时自动探测`
        : '自动探测已关闭';
    return (
      <div className="gc-tab-panel">
        <div className="gc-card gc-agent-top">
          <div>
            <div className="gc-card-title">本机 Agent 自动发现</div>
            <div className="gc-card-desc">
              上次探测：{formatDateTime(lastProbeAt)} · {autoProbeText}
            </div>
          </div>
          <button
            type="button"
            disabled={busyKey === 'probe'}
            onClick={() => void handleProbe()}
            title="忽略低频缓存，立即扫描本机 CLI 与候选适配器"
          >
            {busyKey === 'probe' ? '识别中...' : '立即识别本机 Agent'}
          </button>
        </div>

        {availableCandidates.length > 0 && (
          <div className="gc-agent-highlight" role="status">
            <div className="gc-agent-highlight-title">
              发现 {availableCandidates.length} 个本机 CLI 可一键接入
            </div>
            <div className="gc-agent-highlight-list">
              {availableCandidates.map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  className="gc-candidate-quick"
                  disabled={busyKey === `quick-register:${candidate.id}`}
                  title={candidate.resolvedPath ?? candidate.reason}
                  onClick={() => void handleQuickRegisterCli(candidate)}
                >
                  {busyKey === `quick-register:${candidate.id}`
                    ? '接入中...'
                    : `一键接入 ${candidate.displayName}`}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="gc-section-head">
          <h3>已接入适配器（{registeredAgents.length}）</h3>
          <span className="gc-muted">
            绿=已安装可用 · 琥珀=未安装（附官方安装命令） · 真实路径 · 能力标签
          </span>
        </div>
        {registeredAgents.length === 0 ? (
          <div className="gc-empty">尚未接入任何适配器。</div>
        ) : (
          <div className="gc-agent-grid">
            {registeredAgents.map((adapter) => {
              const cliAdapter =
                !adapter.notCli && isExternalCliAdapter(adapter);
              const installHint = cliAdapter
                ? resolveCliInstallHint(adapter)
                : '';
              const showMissing = cliAdapter && !adapter.available;
              const statusClass = adapter.available
                ? 'ok'
                : showMissing
                  ? 'missing'
                  : 'fail';
              return (
              <div className="gc-agent-card" key={adapter.id}>
                <div className="gc-agent-card-head">
                  <span
                    className={`gc-status-light ${statusClass}`}
                    title={
                      adapter.available
                        ? '本机可用'
                        : showMissing
                          ? '本机未安装'
                          : '本机不可用'
                    }
                  />
                  <strong className="gc-agent-name" title={adapter.displayName}>
                    {adapter.displayName}
                  </strong>
                  <span className="badge">{adapter.id}</span>
                  {cliAdapter && adapter.available && (
                    <span className="gc-cli-state-badge installed">已安装</span>
                  )}
                  {showMissing && (
                    <span className="gc-cli-state-badge missing">未安装</span>
                  )}
                  <span className="spacer" />
                  {adapter.removable &&
                    (pendingRemoveAgentId === adapter.id ? (
                      <span className="gc-inline-confirm">
                        <button
                          type="button"
                          className="warn"
                          disabled={busyKey === `remove-agent:${adapter.id}`}
                          onClick={() => void handleRemoveAgent(adapter.id)}
                        >
                          {busyKey === `remove-agent:${adapter.id}`
                            ? '删除中...'
                            : '确认删除'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingRemoveAgentId('')}
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="gc-ghost-danger"
                        disabled={Boolean(busyKey)}
                        onClick={() => setPendingRemoveAgentId(adapter.id)}
                        title="删除自定义 Agent（内置核心适配器受保护）"
                      >
                        删除
                      </button>
                    ))}
                </div>
                <div
                  className="gc-agent-path gc-mono"
                  title={adapter.resolvedPath ?? adapter.reason}
                >
                  {adapter.available
                    ? adapter.resolvedPath ??
                      adapter.reason ??
                      '本机可用'
                    : adapter.resolvedPath ??
                      adapter.reason ??
                      (showMissing ? '未在本机 PATH 中找到可执行文件' : '不可用')}
                </div>
                {showMissing && installHint && (
                  <div className="gc-install-hint">
                    <span className="gc-install-hint-label">安装命令</span>
                    <code className="gc-install-hint-code" title={installHint}>
                      {installHint}
                    </code>
                    <button
                      type="button"
                      className="gc-copy-install-btn"
                      title="一键复制官方安装命令"
                      onClick={() => void copyInstallHint(installHint)}
                    >
                      ⧉ 复制安装命令
                    </button>
                  </div>
                )}
                <div className="gc-agent-caps">
                  {CAPABILITY_LABELS.filter(([key]) => adapter.capabilities[key]).map(
                    ([key, label]) => (
                      <span key={key} className="gc-cap">
                        {label}
                      </span>
                    ),
                  )}
                  {CAPABILITY_LABELS.every(([key]) => !adapter.capabilities[key]) && (
                    <span className="gc-cap off">无特殊能力</span>
                  )}
                </div>
                {adapter.note && <div className="gc-agent-note">{adapter.note}</div>}
              </div>
              );
            })}
          </div>
        )}

        <div className="gc-section-head">
          <h3>本机发现候选（未接入，{candidateAgents.length}）</h3>
          <span className="gc-muted">
            已探测到的常见 CLI：已安装可一键接入 / 未安装可直接复制官方安装命令
          </span>
        </div>
        {candidateAgents.length === 0 ? (
          <div className="gc-empty">未发现待接入候选 CLI。</div>
        ) : (
          <div className="gc-agent-grid">
            {candidateAgents.map((candidate) => {
              const cliAdapter = isExternalCliAdapter(candidate);
              const installHint = cliAdapter
                ? resolveCliInstallHint(candidate)
                : '';
              const showMissing = cliAdapter && !candidate.available;
              return (
              <div
                className={`gc-agent-card ${candidate.available ? '' : 'muted'}`}
                key={candidate.id}
              >
                <div className="gc-agent-card-head">
                  <span
                    className={`gc-status-light ${
                      candidate.available
                        ? 'ok'
                        : showMissing
                          ? 'missing'
                          : 'fail'
                    }`}
                    title={candidate.available ? '本机已安装' : '本机未找到'}
                  />
                  <strong className="gc-agent-name">{candidate.displayName}</strong>
                  <span className="badge">{candidate.id}</span>
                  {candidate.available ? (
                    <span className="gc-cli-state-badge installed">已安装</span>
                  ) : showMissing ? (
                    <span className="gc-cli-state-badge missing">未安装</span>
                  ) : null}
                  <span className="spacer" />
                  {candidate.available && (
                    <button
                      type="button"
                      disabled={busyKey === `quick-register:${candidate.id}`}
                      onClick={() => void handleQuickRegisterCli(candidate)}
                      title="免填参数，自动使用内置配方接入该 CLI"
                    >
                      {busyKey === `quick-register:${candidate.id}`
                        ? '接入中...'
                        : '一键接入'}
                    </button>
                  )}
                </div>
                <div
                  className="gc-agent-path gc-mono"
                  title={candidate.resolvedPath ?? candidate.reason}
                >
                  {candidate.available
                    ? candidate.resolvedPath ?? candidate.reason ?? ''
                    : candidate.reason ??
                      (showMissing ? '未在本机 PATH 中找到可执行文件' : '')}
                </div>
                {showMissing && installHint && (
                  <div className="gc-install-hint">
                    <span className="gc-install-hint-label">安装命令</span>
                    <code className="gc-install-hint-code" title={installHint}>
                      {installHint}
                    </code>
                    <button
                      type="button"
                      className="gc-copy-install-btn"
                      title="一键复制官方安装命令"
                      onClick={() => void copyInstallHint(installHint)}
                    >
                      ⧉ 复制安装命令
                    </button>
                  </div>
                )}
              </div>
              );
            })}
          </div>
        )}

        <div className="gc-card gc-add-agent-card">
          <button
            type="button"
            className="gc-add-toggle"
            aria-expanded={agentFormOpen}
            onClick={() => setAgentFormOpen((open) => !open)}
          >
            <span>{agentFormOpen ? '▾' : '▸'}</span>
            <strong>高级：手工接入自定义私有 CLI / OpenAI 兼容 API</strong>
            <span className="gc-muted">
              常见本机 CLI 直接在上方点「一键接入」即可，无需展开
            </span>
          </button>
          {agentFormOpen && (
            <div className="gc-add-form">
              <div className="gc-seg" role="tablist" aria-label="添加 Agent 类型">
                <button
                  type="button"
                  className={`gc-seg-btn ${agentFormMode === 'cli' ? 'active' : ''}`}
                  onClick={() => setAgentFormMode('cli')}
                >
                  本机 CLI
                </button>
                <button
                  type="button"
                  className={`gc-seg-btn ${agentFormMode === 'openai-compat' ? 'active' : ''}`}
                  onClick={() => setAgentFormMode('openai-compat')}
                >
                  OpenAI 兼容 API
                </button>
              </div>
              {agentFormMode === 'cli' ? renderCliForm() : renderApiForm()}
            </div>
          )}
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
          (tab === 'sessions'
            ? renderSessionsTab()
            : tab === 'analytics'
              ? (
                  <AnalyticsView
                    transport={transport}
                    notify={notify}
                    onMergedLegacy={() => void loadOverview(false)}
                  />
                )
              : tab === 'profiles'
                ? renderProfilesTab()
                : tab === 'agents'
                  ? renderAgentsTab()
                  : renderGovernanceTab())}
      </div>
    </div>
  );
}
