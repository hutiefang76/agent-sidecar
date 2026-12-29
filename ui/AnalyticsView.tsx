import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AnalyticsBucket,
  AnalyticsDailyPoint,
  AnalyticsErrorSummary,
  AnalyticsReport,
  ErrorCategory,
  LegacyMergeResult,
  TelemetryExportResult,
} from '../src/shared/types.js';
import type { WorkbenchTransport } from './transport.js';

/** 时间窗口胶囊：近 7 天 / 近 30 天（默认） / 全部（0） */
const WINDOW_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 7, label: '近 7 天 (7)' },
  { value: 30, label: '近 30 天 (30，默认)' },
  { value: 0, label: '全部 (0)' },
];

const ERROR_CATEGORY_LABELS: Record<string, string> &
  Partial<Record<ErrorCategory, string>> = {
  auth: '鉴权/凭据',
  lock_conflict: '会话锁冲突',
  cli_option: '参数/命令错误',
  approval: '审批拒绝',
  timeout: '超时/卡顿',
  gate_failed: '门禁未通过',
  network: '网络/代理',
  aborted: '手动中止',
  unknown: '其他',
};

const HOST_LABELS: Record<string, string> = {
  antigravity: 'Antigravity',
  'antigravity-cli': 'Antigravity',
  'antigravity-ide': 'Antigravity',
  antigravity_app: 'Antigravity',
  codex: 'Codex',
  'codex-cli': 'Codex',
  'codex-desktop': 'Codex',
  external: '外部主 Agent',
  'external-manager': '外部主 Agent',
  external_manager: '外部主 Agent',
  'external-boss': '外部主 Agent',
  'out-of-band': '外部主 Agent',
  detached: '外部主 Agent',
  standalone: '外部主 Agent',
  headless: '外部主 Agent',
  boss: '内部主 Agent',
  'host-delegated': '宿主模型',
  host: '宿主模型',
  'primary-host': '宿主模型',
  unknown: '未知宿主',
};

const MODEL_LABELS: Record<string, string> = {
  'host-delegated': '宿主模型',
  host: '宿主模型',
  'primary-host': '宿主模型',
  antigravity: '宿主模型',
  host_model: '宿主模型',
};

const PHASE_LABELS: Record<string, string> = {
  plan: '调研规划',
  implement: '编码实现',
  repair: '报错修复',
  test: '编写测试',
  review: '代码审核',
};

const HOST_BUCKET_KEYS = [
  'byHost',
  'by_host',
  'hosts',
  'hostBreakdown',
  'host_breakdown',
  'hostDistribution',
  'host_distribution',
  'byHostKind',
  'by_host_kind',
  'hostBuckets',
  'host_buckets',
  'hostStats',
  'host_stats',
];

const MODEL_BUCKET_KEYS = [
  'byModel',
  'by_model',
  'models',
  'modelBreakdown',
  'model_breakdown',
  'modelDistribution',
  'model_distribution',
  'modelBuckets',
  'model_buckets',
  'modelStats',
  'model_stats',
];

const PHASE_BUCKET_KEYS = [
  'byPhase',
  'by_phase',
  'phases',
  'phaseBreakdown',
  'phase_breakdown',
  'phaseDistribution',
  'phase_distribution',
  'phaseBuckets',
  'phase_buckets',
  'phaseStats',
  'phase_stats',
];

const ERROR_BUCKET_KEYS = [
  'errorBreakdown',
  'error_breakdown',
  'topErrors',
  'top_errors',
  'errors',
  'errorSummary',
  'error_summary',
  'errorCategories',
  'error_categories',
  'byErrorCategory',
  'by_error_category',
  'errorCategoryStats',
  'error_category_stats',
  'errorDistribution',
  'error_distribution',
  'failureCategories',
  'failure_categories',
  'errorTop',
  'error_top',
];

const DAILY_BUCKET_KEYS = [
  'dailyTrend',
  'daily_trend',
  'trend14d',
  'trend_14d',
  'trend14Days',
  'trend_14_days',
  'last14Days',
  'last_14_days',
  'daily',
  'dailyStats',
  'daily_stats',
  'dailyPoints',
  'daily_points',
  'dailyBuckets',
  'daily_buckets',
  'trend',
  'days',
  'timeline',
];

const RECOMMENDATION_KEYS = [
  'recommendations',
  'suggestions',
  'optimizationSuggestions',
  'optimization_suggestions',
  'tips',
  'advices',
  'advice',
];

type UnknownRecord = Record<string, unknown>;
type DimensionKey = 'host' | 'model' | 'phase';
type ExportFormat = 'jsonl' | 'otlp-json';

interface UiBucket {
  key: string;
  label: string;
  runs: number;
  /** 已归一化为 0~100 */
  successRate?: number;
  totalTokens: number;
  /** 已归一化为 0~100 */
  cacheHitRate?: number;
  avgDurationMs?: number;
  /** 该维度内运行数占比 0~1 */
  share: number;
}

interface UiErrorItem {
  category: string;
  label: string;
  count: number;
  wastedTokens: number;
  sample?: string;
}

interface UiDailyPoint {
  date: string;
  pipelines: number;
  totalTokens: number;
  cheapTokens: number;
  failedCount: number;
}

interface UiLegacy {
  dir: string;
  pipelineCount: number;
}

interface UiReport {
  /** 本次请求对应的时间窗口，用于避免切换窗口时短暂展示旧数据 */
  forWindow: number;
  pipelineCount: number;
  runCount: number;
  successCount: number;
  failedCount: number;
  /** 已归一化为 0~100 */
  agentSuccessRate?: number;
  /** 已归一化为 0~100 */
  savingsRatio?: number;
  cheapTokens: number;
  totalTokens: number;
  /** 已归一化为 0~100 */
  avgCacheHitRate?: number;
  wastedTokens: number;
  /** 已归一化为 0~100 */
  gateCoverageRate?: number;
  avgEvalScore?: number;
  legacy?: UiLegacy;
  hosts: UiBucket[];
  models: UiBucket[];
  phases: UiBucket[];
  errors: UiErrorItem[];
  daily: UiDailyPoint[];
  recommendations: string[];
}

interface ExportPreview {
  format: ExportFormat;
  filename: string;
  content: string;
  count: number;
  copied: boolean;
}

/* ------------------------------ 原始数据防御式归一化 ------------------------------ */

const EMPTY_RECORD: UnknownRecord = {};

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function asRecordOrEmpty(value: unknown): UnknownRecord {
  return asRecord(value) ?? EMPTY_RECORD;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function pickNumber(
  source: UnknownRecord | undefined,
  keys: readonly string[],
): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = toFiniteNumber(source[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickNumberFrom(
  sources: ReadonlyArray<UnknownRecord | undefined>,
  keys: readonly string[],
): number | undefined {
  for (const source of sources) {
    const value = pickNumber(source, keys);
    if (value !== undefined) return value;
  }
  return undefined;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function normalizeRateByKey(key: string, value: number): number {
  if (/(?:pct|percent)$/i.test(key)) return clampPercent(value);
  return clampPercent(value <= 1 ? value * 100 : value);
}

function pickRate(
  source: UnknownRecord | undefined,
  keys: readonly string[],
): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = toFiniteNumber(source[key]);
    if (value !== undefined) return normalizeRateByKey(key, value);
  }
  return undefined;
}

function pickRateFrom(
  sources: ReadonlyArray<UnknownRecord | undefined>,
  keys: readonly string[],
): number | undefined {
  for (const source of sources) {
    const value = pickRate(source, keys);
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickString(
  source: UnknownRecord | undefined,
  keys: readonly string[],
): string | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function pickRaw(
  source: UnknownRecord | undefined,
  keys: readonly string[],
): unknown {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function pickArray(
  source: UnknownRecord | undefined,
  keys: readonly string[],
): unknown[] | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (Array.isArray(value)) return value;
  }
  return undefined;
}

function toList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const record = asRecord(raw);
  if (!record) return [];
  const nested = pickArray(record, ['items', 'list', 'buckets', 'rows', 'data']);
  if (nested) return nested;
  // 单个对象直接作为一条记录、而非 map 映射
  if (
    typeof record.category === 'string' ||
    typeof record.date === 'string' ||
    pickNumber(record, ['count', 'runs', 'runCount', 'totalTokens', 'tokens']) !==
      undefined
  ) {
    return [record];
  }
  return Object.entries(record).map(([key, value]) => {
    const valueRecord = asRecord(value);
    return valueRecord ? { key, ...valueRecord } : { key, count: value };
  });
}

function bucketDisplayLabel(
  dim: DimensionKey,
  rawKey: string,
  rawLabel?: string,
): string {
  const key = rawKey.trim();
  const lowerKey = key.toLowerCase();
  if (dim === 'host') {
    const mapped = HOST_LABELS[lowerKey];
    if (mapped) return mapped;
  } else if (dim === 'model') {
    const mapped = MODEL_LABELS[lowerKey];
    if (mapped) return mapped;
  } else {
    const mapped = PHASE_LABELS[lowerKey];
    if (mapped) return mapped;
  }
  if (rawLabel && rawLabel.trim()) {
    const trimmed = rawLabel.trim();
    const lowerLabel = trimmed.toLowerCase();
    if (dim === 'host' && HOST_LABELS[lowerLabel]) return HOST_LABELS[lowerLabel];
    if (dim === 'model' && MODEL_LABELS[lowerLabel]) {
      return MODEL_LABELS[lowerLabel];
    }
    if (dim === 'phase' && PHASE_LABELS[lowerLabel]) return PHASE_LABELS[lowerLabel];
    return trimmed;
  }
  if (!key) {
    return dim === 'host' ? '未知宿主' : dim === 'model' ? '未知模型' : '未知阶段';
  }
  return key;
}

function normalizeBuckets(
  raw: AnalyticsBucket[] | undefined,
  dim: DimensionKey,
): UiBucket[] {
  const items = toList(raw as unknown);
  const buckets: UiBucket[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const rawKey =
      pickString(record, [
        'key',
        'id',
        'hostKind',
        'host_kind',
        'host',
        'kind',
        'model',
        'phase',
        'name',
        'label',
      ]) ?? '';
    const runsRaw = pickNumber(record, [
      'runs',
      'runCount',
      'run_count',
      'count',
      'totalRuns',
      'total_runs',
      'total',
      'agents',
    ]);
    const tokensRaw = pickNumber(record, [
      'totalTokens',
      'total_tokens',
      'tokens',
      'tokenCount',
      'token_count',
      'sumTokens',
      'sum_tokens',
    ]);
    if (!rawKey && runsRaw === undefined && tokensRaw === undefined) continue;

    const runs = Math.max(0, Math.round(runsRaw ?? 0));
    const totalTokens = Math.max(0, tokensRaw ?? 0);

    let successRate = pickRate(record, [
      'successRate',
      'success_rate',
      'successRatio',
      'success_ratio',
      'successPct',
      'success_pct',
      'successPercent',
      'rate',
    ]);
    if (successRate === undefined) {
      const succeeded = pickNumber(record, [
        'successCount',
        'succeededCount',
        'completedCount',
        'successRuns',
        'succeededRuns',
        'okCount',
      ]);
      const failed = pickNumber(record, [
        'failedCount',
        'failCount',
        'failedRuns',
        'failures',
        'errorCount',
      ]);
      const base =
        succeeded !== undefined && failed !== undefined
          ? succeeded + failed
          : runs;
      if (succeeded !== undefined && base > 0) {
        successRate = clampPercent((succeeded / base) * 100);
      } else if (failed !== undefined && runs > 0) {
        successRate = clampPercent(((runs - failed) / runs) * 100);
      }
    }

    const cacheHitRate = pickRate(record, [
      'avgCacheHitRate',
      'avg_cache_hit_rate',
      'cacheHitRate',
      'cache_hit_rate',
      'cacheRate',
      'cache_rate',
      'avgCacheHit',
      'cacheHitPct',
      'cache_hit_pct',
    ]);
    const avgDurationMs = pickNumber(record, [
      'avgDurationMs',
      'avg_duration_ms',
      'averageDurationMs',
      'average_duration_ms',
      'meanDurationMs',
      'mean_duration_ms',
      'durationMs',
      'duration_ms',
      'avgDuration',
      'avg_duration',
    ]);
    const rawLabel = pickString(record, [
      'label',
      'displayName',
      'display_name',
      'name',
      'title',
    ]);
    const label = bucketDisplayLabel(dim, rawKey, rawLabel);
    buckets.push({
      key: rawKey || label,
      label,
      runs,
      successRate,
      totalTokens,
      cacheHitRate,
      avgDurationMs,
      share: 0,
    });
  }
  const totalRuns = buckets.reduce((sum, item) => sum + item.runs, 0);
  for (const bucket of buckets) {
    bucket.share = totalRuns > 0 ? bucket.runs / totalRuns : 0;
  }
  if (dim === 'phase') {
    const phaseOrder = ['plan', 'implement', 'repair', 'test', 'review'];
    buckets.sort((a, b) => {
      const ai = phaseOrder.indexOf(a.key.toLowerCase());
      const bi = phaseOrder.indexOf(b.key.toLowerCase());
      const ao = ai === -1 ? phaseOrder.length : ai;
      const bo = bi === -1 ? phaseOrder.length : bi;
      if (ao !== bo) return ao - bo;
      return a.label.localeCompare(b.label);
    });
  } else {
    buckets.sort(
      (a, b) =>
        b.runs - a.runs ||
        b.totalTokens - a.totalTokens ||
        a.label.localeCompare(b.label),
    );
  }
  return buckets;
}

function errorCategoryLabel(rawCategory: string): string {
  const key = rawCategory.trim().toLowerCase();
  return ERROR_CATEGORY_LABELS[key] ?? ERROR_CATEGORY_LABELS.unknown ?? '其他';
}

function normalizeErrors(raw: AnalyticsErrorSummary[] | undefined): UiErrorItem[] {
  const items = toList(raw as unknown);
  const errors: UiErrorItem[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const rawCategory =
      pickString(record, [
        'category',
        'key',
        'type',
        'kind',
        'code',
        'reason',
        'name',
        'label',
      ]) ?? 'unknown';
    const count = Math.max(
      0,
      Math.round(
        pickNumber(record, [
          'count',
          'occurrences',
          'runs',
          'total',
          'times',
          'failedCount',
        ]) ?? 0,
      ),
    );
    const wastedTokens = Math.max(
      0,
      pickNumber(record, [
        'wastedTokens',
        'wasted_tokens',
        'wasted',
        'wastedTokenCount',
        'wasted_token_count',
        'tokens',
        'tokenCount',
        'token_count',
      ]) ?? 0,
    );
    const sample = pickString(record, [
      'sampleError',
      'sample_error',
      'sample',
      'example',
      'exampleMessage',
      'message',
      'lastError',
      'errorMessage',
      'error',
      'detail',
      'text',
    ]);
    const category = rawCategory.trim().toLowerCase() || 'unknown';
    if (category === 'unknown' && count === 0 && wastedTokens === 0 && !sample) {
      continue;
    }
    errors.push({
      category,
      label: errorCategoryLabel(category),
      count,
      wastedTokens,
      ...(sample ? { sample } : {}),
    });
  }
  errors.sort((a, b) => b.count - a.count || b.wastedTokens - a.wastedTokens);
  return errors;
}

function normalizeDateLabel(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const date = new Date(raw);
    if (!Number.isNaN(date.getTime())) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
        date.getDate(),
      )}`;
    }
  }
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return iso ? iso[1] : trimmed;
}

function normalizeDailyTrend(
  raw: AnalyticsDailyPoint[] | undefined,
): UiDailyPoint[] {
  const items = toList(raw as unknown);
  const points: UiDailyPoint[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const date = normalizeDateLabel(
      record.date ??
        record.day ??
        record.key ??
        record.label ??
        record.timestamp ??
        record.ts,
    );
    const pipelines = Math.max(
      0,
      Math.round(
        pickNumber(record, [
          'pipelines',
          'pipelineCount',
          'pipeline_count',
          'runs',
          'runCount',
          'run_count',
          'count',
        ]) ?? 0,
      ),
    );
    const totalTokens = Math.max(
      0,
      pickNumber(record, [
        'totalTokens',
        'total_tokens',
        'tokens',
        'tokenCount',
        'token_count',
      ]) ?? 0,
    );
    const cheapRaw = pickNumber(record, [
      'cheapTokens',
      'cheap_tokens',
      'cheapModelTokens',
      'cheap_model_tokens',
      'cheapTokenCount',
      'cheap_token_count',
    ]);
    const cheapTokens =
      cheapRaw !== undefined ? Math.max(0, cheapRaw) : totalTokens;
    const failedCount = Math.max(
      0,
      Math.round(
        pickNumber(record, [
          'failedCount',
          'failed_count',
          'failCount',
          'fail_count',
          'failed',
          'failures',
          'errors',
          'failedRuns',
        ]) ?? 0,
      ),
    );
    if (!date && pipelines === 0 && totalTokens === 0 && failedCount === 0) {
      continue;
    }
    points.push({
      date: date || '—',
      pipelines,
      totalTokens,
      cheapTokens,
      failedCount,
    });
  }
  if (
    points.length > 1 &&
    points.every((point) => /^\d{4}-\d{2}-\d{2}$/.test(point.date))
  ) {
    points.sort((a, b) => a.date.localeCompare(b.date));
  }
  // 固定展示最近 14 天（若后端已返回 14 天则保持原样）
  return points.slice(-14);
}

function normalizeRecommendations(raw: unknown): string[] {
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  const items = toList(raw);
  const result: string[] = [];
  for (const item of items) {
    if (typeof item === 'string' && item.trim()) {
      result.push(item.trim());
      continue;
    }
    const record = asRecord(item);
    const text = pickString(record, [
      'text',
      'message',
      'title',
      'description',
      'suggestion',
      'content',
      'label',
    ]);
    if (text) result.push(text);
  }
  return result;
}

function normalizeAnalyticsReport(
  raw: AnalyticsReport | null | undefined,
  forWindow: number,
): UiReport {
  const outer = asRecordOrEmpty(raw as unknown);
  const root = asRecord(outer.report) ?? asRecord(outer.data) ?? outer;

  const kpiContainers: Array<UnknownRecord | undefined> = [
    root,
    asRecord(root.kpi),
    asRecord(root.kpis),
    asRecord(root.summary),
    asRecord(root.totals),
    asRecord(root.overview),
    asRecord(root.stats),
    asRecord(root.metrics),
  ];
  const analysis =
    asRecord(root.analysis) ?? asRecord(root.insights) ?? asRecord(root.sections);
  const breakdowns =
    asRecord(root.breakdowns) ??
    asRecord(root.breakdown) ??
    asRecord(root.dimensions);

  const hostRaw =
    pickRaw(root, HOST_BUCKET_KEYS) ?? pickRaw(breakdowns, HOST_BUCKET_KEYS);
  const modelRaw =
    pickRaw(root, MODEL_BUCKET_KEYS) ?? pickRaw(breakdowns, MODEL_BUCKET_KEYS);
  const phaseRaw =
    pickRaw(root, PHASE_BUCKET_KEYS) ?? pickRaw(breakdowns, PHASE_BUCKET_KEYS);
  const hosts = normalizeBuckets(
    hostRaw as AnalyticsBucket[] | undefined,
    'host',
  );
  const models = normalizeBuckets(
    modelRaw as AnalyticsBucket[] | undefined,
    'model',
  );
  const phases = normalizeBuckets(
    phaseRaw as AnalyticsBucket[] | undefined,
    'phase',
  );

  const errorRaw =
    pickRaw(root, ERROR_BUCKET_KEYS) ??
    pickRaw(analysis, ERROR_BUCKET_KEYS) ??
    pickRaw(asRecord(root.kpi), ERROR_BUCKET_KEYS);
  const errors = normalizeErrors(errorRaw as AnalyticsErrorSummary[] | undefined);

  const dailyRaw =
    pickRaw(root, DAILY_BUCKET_KEYS) ??
    pickRaw(analysis, DAILY_BUCKET_KEYS) ??
    pickRaw(asRecord(root.kpi), DAILY_BUCKET_KEYS);
  const daily = normalizeDailyTrend(dailyRaw as AnalyticsDailyPoint[] | undefined);

  const pickN = (keys: readonly string[]): number | undefined =>
    pickNumberFrom(kpiContainers, keys);
  const pickR = (keys: readonly string[]): number | undefined =>
    pickRateFrom(kpiContainers, keys);

  const pipelineCount = Math.max(
    0,
    Math.round(
      pickN([
        'pipelineCount',
        'pipeline_count',
        'totalPipelines',
        'total_pipelines',
        'pipelinesCount',
        'pipelines_count',
        'pipelineTotal',
      ]) ?? 0,
    ),
  );
  const successCount = Math.max(
    0,
    Math.round(
      pickN([
        'successCount',
        'success_count',
        'succeededCount',
        'succeeded_count',
        'successfulCount',
        'successful_count',
        'completedCount',
        'completed_count',
        'successRuns',
        'success_runs',
        'succeededRuns',
        'succeeded_runs',
        'okCount',
        'ok_count',
      ]) ?? 0,
    ),
  );
  const failedCount = Math.max(
    0,
    Math.round(
      pickN([
        'failedCount',
        'failed_count',
        'failCount',
        'fail_count',
        'failureCount',
        'failure_count',
        'failedRuns',
        'failed_runs',
        'failures',
        'errorCount',
        'error_count',
      ]) ?? 0,
    ),
  );
  const hostRunsSum = hosts.reduce((sum, item) => sum + item.runs, 0);
  const runCountRaw = pickN([
    'runCount',
    'run_count',
    'totalRuns',
    'total_runs',
    'agentRuns',
    'agent_runs',
    'totalAgentRuns',
    'total_agent_runs',
    'agentCount',
    'agent_count',
    'totalAgents',
    'total_agents',
    'runsCount',
    'runs_count',
  ]);
  const runCount = Math.max(
    0,
    Math.round(
      runCountRaw ??
        (successCount + failedCount > 0
          ? successCount + failedCount
          : hostRunsSum),
    ),
  );

  let agentSuccessRate = pickR([
    'agentSuccessRate',
    'agent_success_rate',
    'subAgentSuccessRate',
    'sub_agent_success_rate',
    'agentsSuccessRate',
    'agents_success_rate',
    'successRate',
    'success_rate',
    'runSuccessRate',
    'run_success_rate',
    'successRatio',
    'success_ratio',
  ]);
  if (agentSuccessRate === undefined) {
    const base =
      runCount > 0 ? runCount : successCount + failedCount;
    if (base > 0 && (successCount > 0 || failedCount > 0)) {
      agentSuccessRate = clampPercent((successCount / base) * 100);
    }
  }

  const hostTokensSum = hosts.reduce((sum, item) => sum + item.totalTokens, 0);
  const modelTokensSum = models.reduce((sum, item) => sum + item.totalTokens, 0);
  const phaseTokensSum = phases.reduce((sum, item) => sum + item.totalTokens, 0);
  const dailyTokensSum = daily.reduce((sum, item) => sum + item.totalTokens, 0);
  const totalTokensRaw = pickN([
    'totalTokens',
    'total_tokens',
    'tokens',
    'tokenCount',
    'token_count',
    'totalTokenCount',
    'total_token_count',
    'sumTokens',
    'sum_tokens',
  ]);
  let totalTokens = Math.max(
    0,
    totalTokensRaw ??
      Math.max(hostTokensSum, modelTokensSum, phaseTokensSum, dailyTokensSum),
  );

  let savingsRatio = pickR([
    'savingsRatio',
    'savings_ratio',
    'cheapRatio',
    'cheap_ratio',
    'cheapTokenRatio',
    'cheap_token_ratio',
    'cheapShare',
    'cheap_share',
    'savingsRate',
    'savings_rate',
  ]);
  const cheapRaw = pickN([
    'cheapTokens',
    'cheap_tokens',
    'cheapModelTokens',
    'cheap_model_tokens',
    'cheapTokenCount',
    'cheap_token_count',
    'savedTokens',
    'saved_tokens',
    'lowCostTokens',
    'low_cost_tokens',
  ]);
  let cheapTokens =
    cheapRaw !== undefined ? Math.max(0, cheapRaw) : undefined;
  if (cheapTokens === undefined && totalTokens > 0 && savingsRatio !== undefined) {
    cheapTokens = totalTokens * (savingsRatio / 100);
  }
  if (cheapTokens !== undefined) {
    if (totalTokens <= 0 && cheapTokens > 0) totalTokens = cheapTokens;
    cheapTokens = Math.min(cheapTokens, totalTokens);
  }
  if (
    savingsRatio === undefined &&
    totalTokens > 0 &&
    cheapTokens !== undefined
  ) {
    savingsRatio = clampPercent((cheapTokens / totalTokens) * 100);
  }

  const avgCacheHitRate = pickR([
    'avgCacheHitRate',
    'avg_cache_hit_rate',
    'averageCacheHitRate',
    'average_cache_hit_rate',
    'cacheHitRate',
    'cache_hit_rate',
    'totalCacheHitRate',
    'total_cache_hit_rate',
    'avgCacheHitRatio',
    'avg_cache_hit_ratio',
    'cacheHitRateAvg',
    'cache_hit_rate_avg',
  ]);
  const wastedTokens = Math.max(
    0,
    pickN([
      'wastedTokens',
      'wasted_tokens',
      'wastedTokenCount',
      'wasted_token_count',
      'failedWastedTokens',
      'failed_wasted_tokens',
      'failureWastedTokens',
      'failure_wasted_tokens',
      'wasteTokens',
      'waste_tokens',
    ]) ?? 0,
  );
  const gateCoverageRate = pickR([
    'gateCoverageRate',
    'gate_coverage_rate',
    'gateCoverageRatio',
    'gate_coverage_ratio',
    'gateCoverage',
    'gate_coverage',
    'gateCoveragePct',
    'gate_coverage_pct',
  ]);
  const avgEvalScore = pickN([
    'avgEvalScore',
    'avg_eval_score',
    'averageEvalScore',
    'average_eval_score',
    'evalAvgScore',
    'eval_avg_score',
    'meanEvalScore',
    'mean_eval_score',
    'avgScore',
    'avg_score',
    'evalScore',
  ]);

  const legacyRecord =
    asRecord(root.legacyDataDetected) ??
    asRecord(root.legacy_data_detected) ??
    asRecord(root.legacyData) ??
    asRecord(root.legacy_data) ??
    asRecord(root.legacy);
  let legacy: UiLegacy | undefined;
  if (legacyRecord) {
    const pipelineCountLegacy = Math.max(
      0,
      Math.round(
        pickNumber(legacyRecord, [
          'pipelineCount',
          'pipeline_count',
          'count',
          'pipelines',
          'pendingCount',
          'pending_count',
        ]) ?? 0,
      ),
    );
    if (pipelineCountLegacy > 0) {
      const dir =
        pickString(legacyRecord, [
          'dir',
          'directory',
          'path',
          'legacyDir',
          'legacy_dir',
          'root',
          'source',
          'defaultDir',
          'default_dir',
        ]) ?? '旧默认目录';
      legacy = { dir, pipelineCount: pipelineCountLegacy };
    }
  }

  const recommendations = normalizeRecommendations(
    pickRaw(root, RECOMMENDATION_KEYS) ??
      pickRaw(analysis, RECOMMENDATION_KEYS) ??
      pickRaw(asRecord(root.kpi), RECOMMENDATION_KEYS),
  );

  return {
    forWindow,
    pipelineCount,
    runCount,
    successCount,
    failedCount,
    agentSuccessRate,
    savingsRatio,
    cheapTokens: cheapTokens ?? 0,
    totalTokens,
    avgCacheHitRate,
    wastedTokens,
    gateCoverageRate,
    avgEvalScore,
    ...(legacy ? { legacy } : {}),
    hosts,
    models,
    phases,
    errors,
    daily,
    recommendations,
  };
}

/* ------------------------------ 展示与导出工具 ------------------------------ */

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatPercentValue(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function formatScoreValue(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} 分`;
}

function formatDurationMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes.toFixed(1)} min`;
  return `${(minutes / 60).toFixed(1)} h`;
}

function truncateText(text: string, maxLength: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, maxLength)}…`
    : cleaned;
}

function formatShortDate(date: string): string {
  const match = /^\d{4}-(\d{2}-\d{2})$/.exec(date);
  if (match) return match[1];
  return date.length > 6 ? date.slice(-5) : date;
}

function extractExportContent(
  res: TelemetryExportResult,
  format: ExportFormat,
): string {
  const raw = res as unknown;
  if (typeof raw === 'string') return raw;
  const record = asRecordOrEmpty(raw);
  const keys = [
    'content',
    'jsonl',
    'data',
    'body',
    'payload',
    'text',
    'exportContent',
    'export_content',
    'serialized',
    'otlp',
  ];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      if (format === 'jsonl') {
        return value
          .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
          .join('\n');
      }
      return JSON.stringify(value, null, 2);
    }
    if (value !== null && typeof value === 'object') {
      try {
        return JSON.stringify(value, null, format === 'otlp-json' ? 2 : 0);
      } catch {
        // 尝试下一个候选字段
      }
    }
  }
  for (const key of ['records', 'lines', 'items', 'entries', 'spans']) {
    const value = record[key];
    if (Array.isArray(value)) {
      if (format === 'jsonl') {
        return value
          .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
          .join('\n');
      }
      return JSON.stringify({ records: value }, null, 2);
    }
  }
  try {
    return JSON.stringify(record, null, 2);
  } catch {
    return String(res);
  }
}

function countOtlpPayload(value: unknown): number {
  const record = asRecord(value);
  if (!record) return 0;
  const resourceSpans = pickArray(record, ['resourceSpans', 'resource_spans']);
  if (resourceSpans) {
    let total = 0;
    for (const resourceSpan of resourceSpans) {
      const scopeSpans = pickArray(asRecord(resourceSpan), [
        'scopeSpans',
        'scope_spans',
      ]);
      for (const scopeSpan of scopeSpans ?? []) {
        const spans = pickArray(asRecord(scopeSpan), ['spans']);
        if (spans) total += spans.length;
      }
    }
    return total;
  }
  const spans = pickArray(record, ['spans', 'records', 'items', 'lines', 'logs']);
  return spans ? spans.length : 0;
}

function extractExportCount(
  res: TelemetryExportResult,
  content: string,
  format: ExportFormat,
): number {
  const record = asRecordOrEmpty(res as unknown);
  const count = pickNumber(record, [
    'recordCount',
    'record_count',
    'exportedCount',
    'exported_count',
    'count',
    'totalRecords',
    'total_records',
    'total',
    'lineCount',
    'line_count',
    'recordsCount',
    'records_count',
    'spansCount',
    'spans_count',
    'spanCount',
    'span_count',
  ]);
  if (count !== undefined) return Math.max(0, Math.round(count));
  for (const key of ['records', 'lines', 'items', 'entries', 'spans']) {
    const value = record[key];
    if (Array.isArray(value)) return value.length;
  }
  if (!content.trim()) return 0;
  if (format === 'jsonl') {
    return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  }
  try {
    const parsed = JSON.parse(content) as unknown;
    if (Array.isArray(parsed)) return parsed.length;
    return countOtlpPayload(parsed);
  } catch {
    return 0;
  }
}

function extractExportFilename(
  res: TelemetryExportResult,
  format: ExportFormat,
): string {
  const record = asRecordOrEmpty(res as unknown);
  const raw = pickString(record, [
    'filename',
    'fileName',
    'file_name',
    'suggestedFilename',
    'suggested_filename',
    'name',
  ]);
  if (raw) {
    const cleaned = raw.split(/[\\/]/).pop()?.trim();
    if (cleaned) return cleaned;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `agent-sidecar-telemetry-${stamp}.${format === 'jsonl' ? 'jsonl' : 'json'}`;
}

function summarizeMergeResult(res: LegacyMergeResult): string {
  const record = asRecordOrEmpty(res as unknown);
  const message = pickString(record, ['message', 'summary', 'detail', 'reason']);
  if (message) return message;
  const merged = pickNumber(record, [
    'copiedPipelines',
    'copied_pipelines',
    'mergedCount',
    'merged_count',
    'migratedCount',
    'migrated_count',
    'importedCount',
    'imported_count',
    'copiedCount',
    'copied_count',
    'movedCount',
    'moved_count',
    'pipelineCount',
    'pipeline_count',
    'mergedPipelines',
    'merged_pipelines',
    'affectedCount',
    'affected_count',
    'count',
  ]);
  const skipped = pickNumber(record, [
    'skippedExisting',
    'skipped_existing',
    'skippedCount',
    'skipped_count',
    'skipped',
    'conflictCount',
    'conflict_count',
    'existingCount',
    'existing_count',
  ]);
  if (record.dryRun === true) {
    const pending = Array.isArray(record.pipelineIds)
      ? record.pipelineIds.length
      : (merged ?? 0);
    return `预演完成：待合并 ${Math.max(0, pending)} 条，跳过已存在 ${Math.max(
      0,
      Math.round(skipped ?? 0),
    )} 条`;
  }
  const parts: string[] = [];
  if (merged !== undefined) {
    parts.push(`已安全合并 ${Math.max(0, Math.round(merged))} 条历史流水线`);
  }
  if (skipped !== undefined && skipped > 0) {
    parts.push(`跳过 ${Math.round(skipped)} 条已存在记录`);
  }
  if (parts.length > 0) return parts.join('，');
  return '旧目录历史数据合并完成（不覆盖现有、未删除源目录）';
}

function triggerBlobDownload(
  filename: string,
  content: string,
  format: ExportFormat,
): boolean {
  try {
    const mime =
      format === 'jsonl'
        ? 'application/x-ndjson;charset=utf-8'
        : 'application/json;charset=utf-8';
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    return true;
  } catch {
    return false;
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // iframe / 无权限时回退到 execCommand
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ------------------------------ 子视图 ------------------------------ */

function TrendChart({ points }: { points: UiDailyPoint[] }): React.ReactElement {
  const maxCheap = points.reduce(
    (max, point) => Math.max(max, point.cheapTokens),
    0,
  );
  const axisIndexes = new Set<number>([0, points.length - 1]);
  if (points.length > 4) axisIndexes.add(Math.floor((points.length - 1) / 2));

  return (
    <div
      className="analytics-trend-chart"
      role="img"
      aria-label="近 14 天廉价 Token 与失败趋势柱状图"
    >
      {points.map((point, index) => {
        const ratio = maxCheap > 0 ? point.cheapTokens / maxCheap : 0;
        const heightPct =
          point.cheapTokens > 0 ? Math.max(6, Math.round(ratio * 100)) : 2;
        const title = `日期 ${point.date} · 流水线 ${point.pipelines} · 总 Token ${point.totalTokens} · 失败 ${point.failedCount}`;
        return (
          <div
            className="analytics-trend-col"
            key={`${point.date}-${index}`}
            title={title}
          >
            <span
              className={`analytics-trend-fail ${
                point.failedCount > 0 ? 'active' : ''
              }`}
            >
              {point.failedCount > 0
                ? point.failedCount > 99
                  ? '99+'
                  : point.failedCount
                : '0'}
            </span>
            <div className="analytics-trend-bar-area">
              <span
                className="analytics-trend-bar"
                style={{ height: `${heightPct}%` }}
              />
            </div>
            <span className="analytics-trend-axis">
              {axisIndexes.has(index) ? formatShortDate(point.date) : '\u00a0'}
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface DimensionTableProps {
  title: string;
  desc: string;
  buckets: UiBucket[];
}

function DimensionTable({
  title,
  desc,
  buckets,
}: DimensionTableProps): React.ReactElement {
  return (
    <section className="analytics-card analytics-table-card">
      <div className="analytics-card-head">
        <div>
          <h3 className="analytics-card-title">{title}</h3>
          <p className="analytics-card-desc">{desc}</p>
        </div>
        <span className="analytics-muted">{buckets.length} 项</span>
      </div>
      {buckets.length === 0 ? (
        <div className="analytics-empty-inline">暂无数据</div>
      ) : (
        <div className="analytics-table-wrap">
          <table className="analytics-table">
            <thead>
              <tr>
                <th className="analytics-th-name">维度</th>
                <th>运行数</th>
                <th>成功率</th>
                <th>总 Token</th>
                <th>缓存命中率</th>
                <th>平均耗时</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((bucket) => {
                const width = Math.max(
                  bucket.share > 0 ? 4 : 0,
                  Math.min(100, bucket.share * 100),
                );
                return (
                  <tr key={bucket.key}>
                    <td className="analytics-td-name">
                      <div className="analytics-name-row">
                        <span
                          className="analytics-bucket-label"
                          title={bucket.label}
                        >
                          {bucket.label}
                        </span>
                        <span className="analytics-bucket-share">
                          {Math.round(bucket.share * 100)}%
                        </span>
                      </div>
                      <div className="analytics-bar-track" aria-hidden="true">
                        <span
                          className="analytics-bar-fill"
                          style={{ width: `${width}%` }}
                        />
                      </div>
                    </td>
                    <td className="analytics-td-num">{bucket.runs}</td>
                    <td className="analytics-td-num">
                      {formatPercentValue(bucket.successRate)}
                    </td>
                    <td className="analytics-td-num">
                      {bucket.totalTokens > 0
                        ? formatTokenCount(bucket.totalTokens)
                        : '—'}
                    </td>
                    <td className="analytics-td-num">
                      {formatPercentValue(bucket.cacheHitRate)}
                    </td>
                    <td className="analytics-td-num">
                      {formatDurationMs(bucket.avgDurationMs)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* ------------------------------ 主视图 ------------------------------ */

export interface AnalyticsViewProps {
  transport: WorkbenchTransport | null;
  notify: (msg: string) => void;
  onMergedLegacy?: () => void;
}

export function AnalyticsView({
  transport,
  notify,
  onMergedLegacy,
}: AnalyticsViewProps): React.ReactElement {
  const [windowDays, setWindowDays] = useState<number>(30);
  const [report, setReport] = useState<UiReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [exporting, setExporting] = useState<ExportFormat | ''>('');
  const [merging, setMerging] = useState<boolean>(false);
  const [exportPreview, setExportPreview] = useState<ExportPreview | null>(null);
  const [exportPreviewOpen, setExportPreviewOpen] = useState<boolean>(false);
  const [copyBusy, setCopyBusy] = useState<boolean>(false);

  const requestSeqRef = useRef(0);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const onMergedLegacyRef = useRef(onMergedLegacy);
  onMergedLegacyRef.current = onMergedLegacy;

  const loadReport = useCallback(
    async (
      days: number,
      mode: 'initial' | 'silent',
    ): Promise<boolean> => {
      if (!transport) {
        setLoading(false);
        return false;
      }
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      if (mode === 'initial') {
        setLoading(true);
        setReport(null);
      } else {
        setRefreshing(true);
      }
      setError('');
      try {
        const raw = await transport.getAnalyticsReport(days);
        if (requestSeqRef.current !== seq) return false;
        setReport(normalizeAnalyticsReport(raw, days));
        return true;
      } catch (err) {
        if (requestSeqRef.current !== seq) return false;
        setError(errorMessage(err));
        if (mode === 'initial') setReport(null);
        return false;
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [transport],
  );

  useEffect(() => {
    if (!transport) {
      requestSeqRef.current += 1;
      setReport(null);
      setLoading(false);
      setRefreshing(false);
      setError('');
      return;
    }
    void loadReport(windowDays, 'initial');
    return () => {
      requestSeqRef.current += 1;
    };
  }, [transport, windowDays, loadReport]);

  const handleRefresh = async () => {
    if (!transport || loading || refreshing) return;
    const ok = await loadReport(windowDays, 'silent');
    if (ok) {
      notifyRef.current('已刷新数据分析（0 主 AI Token）');
    } else {
      notifyRef.current('刷新数据分析失败，请查看错误提示');
    }
  };

  const handleExport = async (format: ExportFormat) => {
    if (!transport || exporting || loading) return;
    setExporting(format);
    try {
      const res = await transport.exportTelemetry(format, windowDays);
      const content = extractExportContent(res, format);
      const count = extractExportCount(res, content, format);
      const filename = extractExportFilename(res, format);
      triggerBlobDownload(filename, content, format);
      const copied = await copyToClipboard(content);
      setExportPreview({ format, filename, content, count, copied });
      setExportPreviewOpen(!copied);
      notifyRef.current(`已导出 ${count} 条记录`);
    } catch (err) {
      notifyRef.current(`导出失败：${errorMessage(err)}`);
    } finally {
      setExporting('');
    }
  };

  const handleCopyPreview = async () => {
    if (!exportPreview || copyBusy) return;
    setCopyBusy(true);
    try {
      const ok = await copyToClipboard(exportPreview.content);
      if (ok) {
        setExportPreview((prev) => (prev ? { ...prev, copied: true } : prev));
        notifyRef.current(`已复制 ${exportPreview.count} 条导出记录`);
      } else {
        setExportPreviewOpen(true);
        notifyRef.current('复制失败，请展开预览手动全选复制');
      }
    } finally {
      setCopyBusy(false);
    }
  };

  const handleMergeLegacy = async () => {
    if (!transport || merging) return;
    setMerging(true);
    try {
      const res = await transport.mergeLegacyData(false);
      notifyRef.current(summarizeMergeResult(res));
      const ok = await loadReport(windowDays, 'silent');
      if (!ok) {
        notifyRef.current('历史数据已合并，但刷新分析失败，请手动点击刷新');
      }
      onMergedLegacyRef.current?.();
    } catch (err) {
      notifyRef.current(`合并旧目录历史数据失败：${errorMessage(err)}`);
    } finally {
      setMerging(false);
    }
  };

  const hasTransport = Boolean(transport);
  const visibleReport =
    report && report.forWindow === windowDays ? report : null;
  const showLoading =
    loading || (hasTransport && !visibleReport && !error);
  const cacheDisplay =
    visibleReport && visibleReport.avgCacheHitRate !== undefined
      ? formatPercentValue(visibleReport.avgCacheHitRate)
      : '—';
  const legacy = visibleReport?.legacy;

  return (
    <div className="analytics-shell">
      <div className="analytics-toolbar">
        <div
          className="analytics-window-pills"
          role="group"
          aria-label="统计时间窗口"
        >
          {WINDOW_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`analytics-window-pill ${
                windowDays === option.value ? 'active' : ''
              }`}
              aria-pressed={windowDays === option.value}
              disabled={!hasTransport}
              onClick={() => setWindowDays(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <div className="analytics-toolbar-actions">
          <button
            type="button"
            disabled={!hasTransport || loading || refreshing}
            title="重新聚合分析数据（0 主 AI Token）"
            onClick={() => void handleRefresh()}
          >
            {refreshing ? '刷新中...' : '刷新'}
          </button>
          <button
            type="button"
            disabled={!hasTransport || loading || exporting !== ''}
            title="导出 OTLP JSON 遥测数据"
            onClick={() => void handleExport('otlp-json')}
          >
            {exporting === 'otlp-json' ? '导出中...' : '导出 OTLP JSON'}
          </button>
          <button
            type="button"
            disabled={!hasTransport || loading || exporting !== ''}
            title="导出 JSONL 遥测数据"
            onClick={() => void handleExport('jsonl')}
          >
            {exporting === 'jsonl' ? '导出中...' : '导出 JSONL'}
          </button>
        </div>
      </div>

      {legacy && legacy.pipelineCount > 0 && (
        <div className="analytics-legacy-banner" role="status">
          <div className="analytics-legacy-copy">
            <span className="analytics-legacy-title">发现未合并历史数据</span>
            <span className="analytics-legacy-text">
              {`检测到旧默认目录（${legacy.dir}）有 ${legacy.pipelineCount} 条尚未合并的历史流水线（如早期 Codex 运行记录）`}
            </span>
          </div>
          <button
            type="button"
            className="primary analytics-legacy-btn"
            disabled={!hasTransport || merging}
            title="不覆盖现有流水线，也不删除源目录；合并完成后自动刷新"
            onClick={() => void handleMergeLegacy()}
          >
            {merging ? '合并中...' : '一键安全合并'}
          </button>
        </div>
      )}

      {error && (
        <div className="analytics-error" role="alert">
          <span>数据分析加载失败：{error}</span>
          <span className="spacer" />
          <button
            type="button"
            disabled={!hasTransport || loading || refreshing}
            onClick={() => void handleRefresh()}
          >
            重试
          </button>
        </div>
      )}

      {exportPreview && (
        <div className="analytics-export-preview">
          <div className="analytics-export-head">
            <span className="analytics-export-title">
              导出预览 ·{' '}
              {exportPreview.format === 'otlp-json' ? 'OTLP JSON' : 'JSONL'}
            </span>
            <span className="analytics-pill-count">
              {exportPreview.count} 条记录
            </span>
            <span
              className="analytics-export-file"
              title={exportPreview.filename}
            >
              {exportPreview.filename}
            </span>
            <span className="spacer" />
            <span className="analytics-export-copy-state">
              {exportPreview.copied
                ? '已复制到剪贴板'
                : '如未触发下载，可直接复制'}
            </span>
            <button
              type="button"
              disabled={copyBusy}
              onClick={() => void handleCopyPreview()}
            >
              {copyBusy ? '复制中...' : '复制内容'}
            </button>
            <button
              type="button"
              onClick={() => setExportPreviewOpen((open) => !open)}
            >
              {exportPreviewOpen ? '收起预览' : '展开预览'}
            </button>
          </div>
          {exportPreviewOpen && (
            <pre className="analytics-export-pre" aria-label="导出内容预览">
              {exportPreview.content.length > 5000
                ? `${exportPreview.content.slice(
                    0,
                    5000,
                  )}\n…（仅预览前 5000 字符，完整内容共 ${
                    exportPreview.content.length
                  } 字符）`
                : exportPreview.content || '（空内容）'}
            </pre>
          )}
        </div>
      )}

      {!hasTransport ? (
        <div className="analytics-card analytics-empty">
          尚未连接宿主，无法读取数据分析。
        </div>
      ) : showLoading ? (
        <div className="analytics-card analytics-loading">
          正在聚合分析数据（0 主 AI Token）...
        </div>
      ) : visibleReport ? (
        <>
          <div className="analytics-kpi-grid">
            <div className="analytics-card analytics-kpi-card">
              <div className="analytics-kpi-label">流水线 / 运行总次数</div>
              <div className="analytics-kpi-value analytics-kpi-value-pair">
                <span>{visibleReport.pipelineCount}</span>
                <span className="analytics-kpi-slash">/</span>
                <span>{visibleReport.runCount}</span>
              </div>
              <div className="analytics-kpi-sub">
                成功 {visibleReport.successCount} · 失败{' '}
                {visibleReport.failedCount}
              </div>
            </div>

            <div className="analytics-card analytics-kpi-card">
              <div className="analytics-kpi-label">子 Agent 成功率</div>
              <div className="analytics-kpi-value">
                {formatPercentValue(visibleReport.agentSuccessRate)}
              </div>
              <div className="analytics-kpi-sub">
                成功 {visibleReport.successCount} / {visibleReport.runCount}
              </div>
            </div>

            <div className="analytics-card analytics-kpi-card">
              <div className="analytics-kpi-label">廉价模型省流占比</div>
              <div className="analytics-kpi-value analytics-kpi-good">
                {formatPercentValue(visibleReport.savingsRatio)}
              </div>
              <div
                className="analytics-kpi-sub"
                title={`${visibleReport.cheapTokens} / ${visibleReport.totalTokens} tokens`}
              >
                {formatTokenCount(visibleReport.cheapTokens)} /{' '}
                {formatTokenCount(visibleReport.totalTokens)} tok
              </div>
            </div>

            <div className="analytics-card analytics-kpi-card">
              <div className="analytics-kpi-label">平均缓存命中率</div>
              <div className="analytics-kpi-value">{cacheDisplay}</div>
              <div className="analytics-kpi-sub">
                {cacheDisplay === '—' ? '暂无缓存数据' : '缓存命中 Token 占比'}
              </div>
            </div>

            <div
              className={`analytics-card analytics-kpi-card ${
                visibleReport.wastedTokens > 0 ? 'warn' : ''
              }`}
            >
              <div className="analytics-kpi-label">失败浪费 Token</div>
              <div className="analytics-kpi-value">
                {formatTokenCount(visibleReport.wastedTokens)}
              </div>
              <div className="analytics-kpi-sub">
                {visibleReport.wastedTokens > 0
                  ? '失败运行累计浪费'
                  : '暂无失败浪费'}
              </div>
            </div>

            <div className="analytics-card analytics-kpi-card">
              <div className="analytics-kpi-label">0-Token 门禁覆盖率</div>
              <div className="analytics-kpi-value">
                {formatPercentValue(visibleReport.gateCoverageRate)}
              </div>
              <div className="analytics-kpi-sub">
                平均测评 {formatScoreValue(visibleReport.avgEvalScore)}
              </div>
            </div>
          </div>

          <div className="analytics-compare-grid">
            <DimensionTable
              title="按宿主分布"
              desc="Antigravity / Codex / 外部主 Agent 跨宿主聚合"
              buckets={visibleReport.hosts}
            />
            <DimensionTable
              title="按模型分布"
              desc="deepseek-flash / codex / dsh / 宿主模型 等"
              buckets={visibleReport.models}
            />
            <DimensionTable
              title="按阶段分布"
              desc="调研规划 / 编码实现 / 报错修复 / 编写测试 / 代码审核"
              buckets={visibleReport.phases}
            />
          </div>

          <div className="analytics-insight-grid">
            <section className="analytics-card analytics-errors-card">
              <div className="analytics-card-head">
                <div>
                  <h3 className="analytics-card-title">故障根因 Top 分类</h3>
                  <p className="analytics-card-desc">
                    按失败根因聚合次数、浪费 Token 与示例报错
                  </p>
                </div>
                <span className="analytics-muted">
                  {visibleReport.errors.length} 类
                </span>
              </div>
              {visibleReport.errors.length === 0 ? (
                <div className="analytics-empty-inline">
                  当前时间窗口内暂无故障记录
                </div>
              ) : (
                <div className="analytics-error-list">
                  {visibleReport.errors.map((item, index) => (
                    <div
                      className="analytics-error-item"
                      key={`${item.category}-${index}`}
                    >
                      <div className="analytics-error-head">
                        <span className="analytics-error-label">
                          {item.label}
                        </span>
                        <span className="analytics-error-count">
                          {item.count} 次
                        </span>
                        <span className="analytics-error-waste">
                          浪费 {formatTokenCount(item.wastedTokens)} tok
                        </span>
                      </div>
                      {item.sample && (
                        <div
                          className="analytics-error-sample"
                          title={item.sample}
                        >
                          <code>{truncateText(item.sample, 96)}</code>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="analytics-card analytics-trend-card">
              <div className="analytics-card-head">
                <div>
                  <h3 className="analytics-card-title">近 14 天趋势</h3>
                  <p className="analytics-card-desc">
                    绿色柱为廉价 Token，顶部红标为失败次数
                  </p>
                </div>
                <div className="analytics-trend-legend">
                  <span>
                    <i className="analytics-legend-dot cheap" />
                    廉价 Token
                  </span>
                  <span>
                    <i className="analytics-legend-dot fail" />
                    失败
                  </span>
                </div>
              </div>
              {visibleReport.daily.length === 0 ? (
                <div className="analytics-empty-inline">
                  暂无每日趋势数据
                </div>
              ) : (
                <TrendChart points={visibleReport.daily} />
              )}
            </section>
          </div>

          <section className="analytics-card analytics-recommendations-card">
            <div className="analytics-card-head">
              <div>
                <h3 className="analytics-card-title">自动优化建议</h3>
                <p className="analytics-card-desc">
                  基于当前聚合指标由本地规则生成的 0-Token 优化建议
                </p>
              </div>
              <span className="analytics-muted">
                {visibleReport.recommendations.length} 条
              </span>
            </div>
            {visibleReport.recommendations.length === 0 ? (
              <div className="analytics-empty-inline">
                当前运行健康，暂无额外优化建议
              </div>
            ) : (
              <ul className="analytics-recommendation-list">
                {visibleReport.recommendations.map((recommendation, index) => (
                  <li key={index}>{recommendation}</li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : !error ? (
        <div className="analytics-card analytics-empty">
          暂无分析数据，请稍后点击刷新。
        </div>
      ) : null}
    </div>
  );
}
