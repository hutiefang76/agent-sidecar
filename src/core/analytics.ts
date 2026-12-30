import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentRunRecord,
  AnalyticsBucket,
  AnalyticsDailyPoint,
  AnalyticsErrorSummary,
  AnalyticsReport,
  ErrorCategory,
  LegacyMergeResult,
  PipelineRecord,
  TelemetryExportResult,
  TraceSpan,
  UsageMetrics,
  WorkbenchConfig,
} from '../shared/types.js';
import { TELEMETRY_SCHEMA_VERSION } from '../shared/types.js';
import { APP_VERSION } from '../shared/version.js';
import { resolveLegacyMergeDir } from '../shared/paths.js';
import { redactSensitiveText } from './diagnostics.js';
import { PipelineEvaluator } from './evaluator.js';
import type { RunStore } from './store.js';

/* ------------------ 1. 故障根因结构化分类 ------------------ */

/**
 * 将任意错误文本 / 退出码确定性归类到 9 类故障根因（纯函数，0-Token）。
 * 匹配顺序固定，保证跨宿主、跨版本分析口径一致。
 */
export function classifyErrorCategory(
  errorText?: string,
  exitCode?: number,
): ErrorCategory {
  const text = typeof errorText === 'string' ? errorText.toLowerCase() : '';

  // v1.0.0：工具轮次达到上限（可通过 --resume 接力续跑）与独立审核打回
  if (/tool round limit reached|max[_-]?tool[_-]?rounds|max steps reached|max[_-]?steps\b|step limit|工具轮次(?:达到|超)?上限/.test(text)) {
    return 'step_limit';
  }
  if (/review[ _-]?rejected|review_reject|verdict\s*[:：]\s*reject|审核打回|审核未通过/.test(text)) {
    return 'review_rejected';
  }
  if (/401|unauthorized|missing_credential|api[ _-]?key|credential|token expired/.test(text)) {
    return 'auth';
  }
  if (/session is in use|ebusy|\block(?:ed|ing)?\b/.test(text)) {
    return 'lock_conflict';
  }
  if (/unknown option|unrecognized|enoent|无法启动|command not found/.test(text)) {
    return 'cli_option';
  }
  if (/approval|permission denied|rejected|denied by/.test(text)) {
    return 'approval';
  }
  if (/timeout|timed out|stalled|etimedout/.test(text)) {
    return 'timeout';
  }
  if (exitCode === 130) {
    return 'aborted';
  }
  if (/\bgate\b|门禁|gate[_ -]?fail|exit code|exit_code/.test(text)) {
    return 'gate_failed';
  }
  if (/econnrefused|econnreset|\btls\b|\bssl\b|proxy|network|fetch failed/.test(text)) {
    return 'network';
  }
  if (/abort/.test(text)) {
    return 'aborted';
  }
  return 'unknown';
}

const ERROR_CATEGORY_LABELS: Record<ErrorCategory, string> = {
  auth: '认证/凭据',
  auth_missing: '凭据缺失/未授权',
  lock_conflict: '会话锁冲突',
  cli_option: 'CLI 参数/启动',
  cli_args: '命令行参数错误',
  invalid_args: '命令行参数错误',
  command_not_found: '命令未找到',
  killed: '进程被终止',
  approval: '审批拒绝',
  timeout: '超时',
  rate_limit: '模型接口限流',
  gate_failed: '门禁失败',
  network: '网络/代理/TLS',
  aborted: '主动中止',
  step_limit: '工具轮次上限',
  review_rejected: '独立审核打回',
  unknown: '未知故障',
};

const HOST_LABELS: Record<string, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  web: 'Web',
  reasonix: 'Reasonix',
  claude: 'Claude',
  opencode: 'OpenCode',
};

const PHASE_LABELS: Record<string, string> = {
  plan: '规划',
  implement: '实现',
  repair: '修复',
  test: '测试',
  review: '评审',
};

const PHASE_ORDER = ['plan', 'implement', 'repair', 'test', 'review'] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function pct(n: number): string {
  return `${Math.round((Number.isFinite(n) ? n : 0) * 100)}%`;
}

function safeMetrics(agent: AgentRunRecord): UsageMetrics {
  return (
    agent.metrics ?? {
      inputTokens: 0,
      outputTokens: 0,
      steps: 0,
    }
  );
}

function numeric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function isoDateOf(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString().slice(0, 10);
}

/* ------------------ 2. 全局聚合分析 ------------------ */

interface AnalyzedAgent {
  agent: AgentRunRecord;
  pipeline: PipelineRecord;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cachedTokens: number;
  cacheHitRate?: number;
  durationMs: number;
  firstEventMs?: number;
  steps: number;
  succeeded: boolean;
  failed: boolean;
  errorCategory?: ErrorCategory;
}

/** 对单个子 Agent 补算 Schema v2 指标（兼容旧 v1 历史记录，不落盘、不修改原对象） */
function analyzeAgent(
  agent: AgentRunRecord,
  pipeline: PipelineRecord,
): AnalyzedAgent {
  const metrics = safeMetrics(agent);
  const inputTokens = numeric(metrics.inputTokens);
  const outputTokens = numeric(metrics.outputTokens);
  const cachedTokens = numeric(metrics.cachedTokens);
  const tokens = inputTokens + outputTokens;

  let cacheHitRate: number | undefined =
    typeof metrics.cacheHitRate === 'number' && Number.isFinite(metrics.cacheHitRate)
      ? metrics.cacheHitRate
      : undefined;
  if (cacheHitRate === undefined && inputTokens > 0) {
    cacheHitRate = round4(cachedTokens / inputTokens);
  }

  let durationMs: number;
  if (
    typeof metrics.durationMs === 'number' &&
    Number.isFinite(metrics.durationMs) &&
    metrics.durationMs >= 0
  ) {
    durationMs = metrics.durationMs;
  } else {
    const started = Date.parse(agent.createdAt);
    const ended = Date.parse(agent.finishedAt || agent.updatedAt);
    durationMs =
      Number.isFinite(started) && Number.isFinite(ended)
        ? Math.max(0, ended - started)
        : 0;
  }

  const firstEventMs =
    typeof metrics.firstEventMs === 'number' &&
    Number.isFinite(metrics.firstEventMs) &&
    metrics.firstEventMs >= 0
      ? metrics.firstEventMs
      : undefined;

  const succeeded = agent.status === 'completed';
  const failed = agent.status === 'failed' || agent.status === 'aborted';

  let errorCategory: ErrorCategory | undefined = agent.errorCategory;
  if (
    !errorCategory &&
    (failed ||
      (typeof agent.error === 'string' && agent.error.trim().length > 0))
  ) {
    errorCategory = classifyErrorCategory(agent.error, agent.exitCode);
  }

  return {
    agent,
    pipeline,
    inputTokens,
    outputTokens,
    tokens,
    cachedTokens,
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    durationMs,
    ...(firstEventMs !== undefined ? { firstEventMs } : {}),
    steps: numeric(metrics.steps),
    succeeded,
    failed,
    ...(errorCategory ? { errorCategory } : {}),
  };
}

interface MutableBucket {
  key: string;
  label: string;
  runs: number;
  succeeded: number;
  failed: number;
  totalTokens: number;
  cachedTokens: number;
  cacheRateSum: number;
  cacheRateCount: number;
  wastedTokens: number;
  durationSum: number;
  durationCount: number;
  firstEventSum: number;
  firstEventCount: number;
}

function getBucket(
  map: Map<string, MutableBucket>,
  key: string,
  label: string,
): MutableBucket {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = {
      key,
      label,
      runs: 0,
      succeeded: 0,
      failed: 0,
      totalTokens: 0,
      cachedTokens: 0,
      cacheRateSum: 0,
      cacheRateCount: 0,
      wastedTokens: 0,
      durationSum: 0,
      durationCount: 0,
      firstEventSum: 0,
      firstEventCount: 0,
    };
    map.set(key, bucket);
  }
  return bucket;
}

function accumulateBucket(bucket: MutableBucket, analyzed: AnalyzedAgent): void {
  bucket.runs += 1;
  if (analyzed.succeeded) bucket.succeeded += 1;
  if (analyzed.failed) {
    bucket.failed += 1;
    bucket.wastedTokens += analyzed.tokens;
  }
  bucket.totalTokens += analyzed.tokens;
  bucket.cachedTokens += analyzed.cachedTokens;
  if (analyzed.cacheHitRate !== undefined) {
    bucket.cacheRateSum += analyzed.cacheHitRate;
    bucket.cacheRateCount += 1;
  }
  bucket.durationSum += analyzed.durationMs;
  bucket.durationCount += 1;
  if (analyzed.firstEventMs !== undefined) {
    bucket.firstEventSum += analyzed.firstEventMs;
    bucket.firstEventCount += 1;
  }
}

function finalizeBucket(bucket: MutableBucket): AnalyticsBucket {
  return {
    key: bucket.key,
    label: bucket.label,
    runs: bucket.runs,
    succeeded: bucket.succeeded,
    failed: bucket.failed,
    successRate: bucket.runs > 0 ? round4(bucket.succeeded / bucket.runs) : 0,
    totalTokens: bucket.totalTokens,
    cachedTokens: bucket.cachedTokens,
    ...(bucket.cacheRateCount > 0
      ? { avgCacheHitRate: round4(bucket.cacheRateSum / bucket.cacheRateCount) }
      : {}),
    wastedTokens: bucket.wastedTokens,
    avgDurationMs:
      bucket.durationCount > 0
        ? Math.round(bucket.durationSum / bucket.durationCount)
        : 0,
    ...(bucket.firstEventCount > 0
      ? {
          avgFirstEventMs: Math.round(
            bucket.firstEventSum / bucket.firstEventCount,
          ),
        }
      : {}),
  };
}

function safeListTraceSpans(store: RunStore, pipelineId: string): TraceSpan[] {
  try {
    return store.listTraceSpans(pipelineId);
  } catch {
    return [];
  }
}

function safeLoadConfig(store: RunStore): WorkbenchConfig | undefined {
  try {
    return store.loadConfig();
  } catch {
    return undefined;
  }
}

function isSafeSingleSegmentDir(name: string): boolean {
  if (!name) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('..')) return false;
  if (/[\\/:*?"<>|\u0000]/.test(name)) return false;
  return true;
}

function readLegacyPipelineJson(
  filePath: string,
  expectedId: string,
): PipelineRecord | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PipelineRecord> | undefined;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (typeof parsed.id !== 'string' || parsed.id !== expectedId) {
      return undefined;
    }
    if (typeof parsed.createdAt !== 'string' || typeof parsed.updatedAt !== 'string') {
      return undefined;
    }
    return parsed as PipelineRecord;
  } catch {
    return undefined;
  }
}

export interface ComputeAnalyticsParams {
  store: RunStore;
  windowDays?: number;
  legacyDataDir?: string;
  nowMs?: number;
}

/**
 * 跨端全局聚合分析（Antigravity + Codex 等全部宿主）：
 * 0-Token 纯读计算，输出成功率、强/便宜 Token 占比、缓存命中、浪费 Token、门禁覆盖率、
 * 按宿主/模型/阶段/故障根因维度统计、每日趋势与可执行中文建议。
 */
export function computeAnalyticsReport(
  params: ComputeAnalyticsParams,
): AnalyticsReport {
  const { store } = params;
  const windowDays =
    typeof params.windowDays === 'number' &&
    Number.isFinite(params.windowDays) &&
    params.windowDays >= 0
      ? Math.floor(params.windowDays)
      : 30;
  const nowMs =
    typeof params.nowMs === 'number' && Number.isFinite(params.nowMs)
      ? params.nowMs
      : Date.now();
  const cutoffMs = windowDays > 0 ? nowMs - windowDays * DAY_MS : undefined;

  const allPipelines = store.listPipelines();
  const pipelines = allPipelines.filter((pipeline) => {
    if (cutoffMs === undefined) return true;
    const ts = Date.parse(pipeline.updatedAt || pipeline.createdAt);
    if (!Number.isFinite(ts)) return true;
    return ts >= cutoffMs;
  });

  const cfg = safeLoadConfig(store);
  const byHostMap = new Map<string, MutableBucket>();
  const byModelMap = new Map<string, MutableBucket>();
  const byPhaseMap = new Map<string, MutableBucket>();
  const errorCatMap = new Map<ErrorCategory, AnalyticsErrorSummary>();
  const dailyMap = new Map<string, AnalyticsDailyPoint>();

  let totalRuns = 0;
  let succeededRuns = 0;
  let failedRuns = 0;
  let totalTokens = 0;
  let strongTokens = 0;
  let cheapTokens = 0;
  let wastedTokens = 0;
  let gateCoverageCount = 0;
  let cacheRateSum = 0;
  let cacheRateCount = 0;
  let evalSum = 0;
  let evalCount = 0;

  const evaluator = new PipelineEvaluator();

  for (const pipeline of pipelines) {
    if (Array.isArray(pipeline.gates) && pipeline.gates.length > 0) {
      gateCoverageCount += 1;
    }
    const hostKey =
      (pipeline.hostKind || 'unknown').trim().toLowerCase() || 'unknown';
    const hostLabel = HOST_LABELS[hostKey] ?? hostKey;
    const hostBucket = getBucket(byHostMap, hostKey, hostLabel);

    const pipelineDate =
      isoDateOf(pipeline.createdAt) ?? isoDateOf(pipeline.updatedAt);
    if (pipelineDate) {
      const point = dailyMap.get(pipelineDate) ?? {
        date: pipelineDate,
        pipelines: 0,
        runs: 0,
        totalTokens: 0,
        cheapTokens: 0,
        failedRuns: 0,
      };
      point.pipelines += 1;
      dailyMap.set(pipelineDate, point);
    }

    // 主 AI（宿主）Token 归入强模型与对应宿主桶，保证全局省流占比反映真实总消耗
    const primary = pipeline.primaryHostMetrics;
    const primaryInput = numeric(primary?.inputTokens);
    const primaryOutput = numeric(primary?.outputTokens);
    const primaryTokens = primaryInput + primaryOutput;
    if (primaryTokens > 0) {
      totalTokens += primaryTokens;
      strongTokens += primaryTokens;
      hostBucket.totalTokens += primaryTokens;
      hostBucket.cachedTokens += numeric(primary?.cachedTokens);
      if (pipelineDate) {
        const point = dailyMap.get(pipelineDate);
        if (point) point.totalTokens += primaryTokens;
      }
    }

    let agents: AgentRunRecord[] = [];
    try {
      agents = store.listAgents(pipeline.id);
    } catch {
      agents = [];
    }

    for (const agent of agents) {
      const analyzed = analyzeAgent(agent, pipeline);
      totalRuns += 1;
      totalTokens += analyzed.tokens;
      if (agent.costTier === 'strong') strongTokens += analyzed.tokens;
      else if (agent.costTier === 'cheap') cheapTokens += analyzed.tokens;
      if (analyzed.succeeded) succeededRuns += 1;
      if (analyzed.failed) {
        failedRuns += 1;
        wastedTokens += analyzed.tokens;
      }
      if (analyzed.cacheHitRate !== undefined) {
        cacheRateSum += analyzed.cacheHitRate;
        cacheRateCount += 1;
      }

      accumulateBucket(hostBucket, analyzed);

      const modelKey = agent.model?.trim() || 'unknown';
      const modelBucket = getBucket(byModelMap, modelKey, modelKey);
      accumulateBucket(modelBucket, analyzed);

      const phaseKey = agent.phase || 'unknown';
      const phaseBucket = getBucket(
        byPhaseMap,
        phaseKey,
        PHASE_LABELS[phaseKey] ?? phaseKey,
      );
      accumulateBucket(phaseBucket, analyzed);

      if (analyzed.failed && analyzed.errorCategory) {
        const summary = errorCatMap.get(analyzed.errorCategory) ?? {
          category: analyzed.errorCategory,
          count: 0,
          wastedTokens: 0,
        };
        summary.count += 1;
        summary.wastedTokens += analyzed.tokens;
        if (!summary.sample && agent.error?.trim()) {
          summary.sample = redactSensitiveText(agent.error.trim()).slice(0, 160);
        }
        errorCatMap.set(analyzed.errorCategory, summary);
      }

      const agentDate =
        isoDateOf(agent.createdAt) ?? isoDateOf(agent.updatedAt) ?? pipelineDate;
      if (agentDate) {
        const point = dailyMap.get(agentDate) ?? {
          date: agentDate,
          pipelines: 0,
          runs: 0,
          totalTokens: 0,
          cheapTokens: 0,
          failedRuns: 0,
        };
        point.runs += 1;
        point.totalTokens += analyzed.tokens;
        if (agent.costTier === 'cheap') point.cheapTokens += analyzed.tokens;
        if (analyzed.failed) point.failedRuns += 1;
        dailyMap.set(agentDate, point);
      }
    }

    // 0-Token 测评评分（复用既有一致口径，异常时跳过不拖垮分析）
    try {
      const profile = cfg?.profiles?.find((p) => p.id === pipeline.profileId);
      const spans = safeListTraceSpans(store, pipeline.id);
      const evalReport = evaluator.evaluate({
        pipeline,
        agents,
        ...(profile ? { profile } : {}),
        spans,
      });
      evalSum += evalReport.overallScore;
      evalCount += 1;
    } catch {
      // 跳过异常流水线的评分，不影响聚合结果
    }
  }

  const byHost = Array.from(byHostMap.values())
    .map(finalizeBucket)
    .sort((a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key));
  const byModel = Array.from(byModelMap.values())
    .map(finalizeBucket)
    .sort((a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key));
  const byPhase = Array.from(byPhaseMap.values())
    .map(finalizeBucket)
    .sort((a, b) => {
      const ia = PHASE_ORDER.indexOf(a.key as (typeof PHASE_ORDER)[number]);
      const ib = PHASE_ORDER.indexOf(b.key as (typeof PHASE_ORDER)[number]);
      const oa = ia === -1 ? PHASE_ORDER.length : ia;
      const ob = ib === -1 ? PHASE_ORDER.length : ib;
      if (oa !== ob) return oa - ob;
      return a.key.localeCompare(b.key);
    });
  const byErrorCategory = Array.from(errorCatMap.values()).sort(
    (a, b) => b.count - a.count || a.category.localeCompare(b.category),
  );
  const dailyTrend = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-14);

  const avgCacheHitRate =
    cacheRateCount > 0 ? round4(cacheRateSum / cacheRateCount) : undefined;
  const successRate = totalRuns > 0 ? round4(succeededRuns / totalRuns) : 0;
  const savingsRatio = totalTokens > 0 ? round4(cheapTokens / totalTokens) : 0;
  const gateCoverageRate =
    pipelines.length > 0 ? round4(gateCoverageCount / pipelines.length) : 0;
  const avgEvalScore =
    evalCount > 0 ? Number((evalSum / evalCount).toFixed(1)) : undefined;

  // 旧数据目录探测（优先旧品牌 plugin_data/agent-pinhaofan 或 ~/.agent-pinhaofan，与当前 dataDir 不同才检查）
  const legacyDir =
    params.legacyDataDir?.trim() || resolveLegacyMergeDir();
  let legacyDataDetected: { dir: string; pipelineCount: number } | undefined;
  try {
    const legacyResolved = path.resolve(legacyDir);
    const storeResolved = path.resolve(store.dataDir);
    const sameDir =
      process.platform === 'win32'
        ? legacyResolved.toLowerCase() === storeResolved.toLowerCase()
        : legacyResolved === storeResolved;
    if (!sameDir) {
      const legacyRunsDir = path.join(legacyResolved, 'runs');
      if (fs.existsSync(legacyRunsDir) && fs.statSync(legacyRunsDir).isDirectory()) {
        const knownIds = new Set(allPipelines.map((p) => p.id));
        let legacyCount = 0;
        for (const entry of fs.readdirSync(legacyRunsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (!isSafeSingleSegmentDir(entry.name)) continue;
          if (knownIds.has(entry.name)) continue;
          const legacyPipeline = readLegacyPipelineJson(
            path.join(legacyRunsDir, entry.name, 'pipeline.json'),
            entry.name,
          );
          if (legacyPipeline) legacyCount += 1;
        }
        if (legacyCount > 0) {
          legacyDataDetected = { dir: legacyResolved, pipelineCount: legacyCount };
        }
      }
    }
  } catch {
    // 旧目录只读探测失败不影响分析报告
  }

  // 生成简洁可执行的中文建议
  const recommendations: string[] = [];
  if (pipelines.length === 0) {
    recommendations.push(
      '当前窗口内暂无流水线遥测数据，完成至少一次 AgentSidecar 流水线后可获得跨端优化建议。',
    );
  } else {
    if (gateCoverageRate < 0.3) {
      recommendations.push(
        `门禁覆盖率仅 ${pct(gateCoverageRate)}，建议为流水线配置 0-Token 门禁命令（如 npm test / tsc --noEmit），阻断未验证交付。`,
      );
    }
    const topError = byErrorCategory[0];
    if (topError) {
      recommendations.push(
        `故障占比最高为「${ERROR_CATEGORY_LABELS[topError.category]}」（${topError.count} 次，浪费 ${topError.wastedTokens} Token），建议优先治理该类根因。`,
      );
    }
    if (legacyDataDetected) {
      recommendations.push(
        `检测到旧目录 ${legacyDataDetected.dir} 尚有 ${legacyDataDetected.pipelineCount} 条未合并流水线，可执行旧目录安全合并（ui_merge_legacy_data）补齐历史数据。`,
      );
    }
    if (totalTokens > 0 && wastedTokens / totalTokens >= 0.1) {
      recommendations.push(
        `失败/中止子 Agent 浪费 ${wastedTokens} Token（占总消耗 ${pct(wastedTokens / totalTokens)}），建议派发前检查凭据、CLI 参数与超时阈值。`,
      );
    }
    if (avgCacheHitRate !== undefined && avgCacheHitRate < 0.3) {
      recommendations.push(
        `缓存命中率 ${pct(avgCacheHitRate)} 偏低，建议复用会话（--resume）并精简重复上下文以提升 KV 缓存命中。`,
      );
    }
    if (recommendations.length === 0) {
      recommendations.push(
        `整体运行健康：成功率 ${pct(successRate)}、门禁覆盖率 ${pct(gateCoverageRate)}，可保持当前 AgentSidecar 配比。`,
      );
    }
  }

  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays,
    summary: {
      totalPipelines: pipelines.length,
      totalRuns,
      succeededRuns,
      failedRuns,
      successRate,
      totalTokens,
      strongTokens,
      cheapTokens,
      savingsRatio,
      ...(avgCacheHitRate !== undefined ? { avgCacheHitRate } : {}),
      wastedTokens,
      gateCoverageRate,
      ...(avgEvalScore !== undefined ? { avgEvalScore } : {}),
    },
    byHost,
    byModel,
    byPhase,
    byErrorCategory,
    dailyTrend,
    recommendations,
    ...(legacyDataDetected ? { legacyDataDetected } : {}),
  };
}

/* ------------------ 3. 遥测导出（JSONL / OTLP JSON） ------------------ */

interface WindowExportContext {
  pipelines: PipelineRecord[];
  agentsByPipeline: Map<string, AgentRunRecord[]>;
  analyzedByPipeline: Map<string, AnalyzedAgent[]>;
  spansByPipeline: Map<string, TraceSpan[]>;
}

function collectWindowContext(
  store: RunStore,
  windowDaysInput?: number,
  nowMsInput?: number,
): WindowExportContext {
  const windowDays =
    typeof windowDaysInput === 'number' &&
    Number.isFinite(windowDaysInput) &&
    windowDaysInput >= 0
      ? Math.floor(windowDaysInput)
      : 30;
  const nowMs =
    typeof nowMsInput === 'number' && Number.isFinite(nowMsInput)
      ? nowMsInput
      : Date.now();
  const cutoffMs = windowDays > 0 ? nowMs - windowDays * DAY_MS : undefined;
  const pipelines = store.listPipelines().filter((pipeline) => {
    if (cutoffMs === undefined) return true;
    const ts = Date.parse(pipeline.updatedAt || pipeline.createdAt);
    if (!Number.isFinite(ts)) return true;
    return ts >= cutoffMs;
  });
  const agentsByPipeline = new Map<string, AgentRunRecord[]>();
  const analyzedByPipeline = new Map<string, AnalyzedAgent[]>();
  const spansByPipeline = new Map<string, TraceSpan[]>();
  for (const pipeline of pipelines) {
    let agents: AgentRunRecord[] = [];
    try {
      agents = store.listAgents(pipeline.id);
    } catch {
      agents = [];
    }
    agentsByPipeline.set(pipeline.id, agents);
    analyzedByPipeline.set(
      pipeline.id,
      agents.map((agent) => analyzeAgent(agent, pipeline)),
    );
    spansByPipeline.set(pipeline.id, safeListTraceSpans(store, pipeline.id));
  }
  return { pipelines, agentsByPipeline, analyzedByPipeline, spansByPipeline };
}

function exportStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:.]/g, '-');
}

/**
 * 导出标准化遥测包：
 * - jsonl：每条记录独立成行（schemaVersion / recordType / hostKind / errorCategory / metrics），可直接 DuckDB read_json_auto；
 * - otlp-json：标准 OpenTelemetry OTLP JSON（resourceSpans[].scopeSpans[].spans[]）。
 */
export function exportTelemetryBundle(params: {
  store: RunStore;
  format: 'jsonl' | 'otlp-json';
  windowDays?: number;
}): TelemetryExportResult {
  const { store, format } = params;
  if (format !== 'jsonl' && format !== 'otlp-json') {
    throw new Error(`不支持的遥测导出格式: ${String(format)}`);
  }
  const nowMs = Date.now();
  const ctx = collectWindowContext(store, params.windowDays, nowMs);
  const stamp = exportStamp(nowMs);

  if (format === 'jsonl') {
    const records: Array<Record<string, unknown>> = [];
    for (const pipeline of ctx.pipelines) {
      const analyzedList = ctx.analyzedByPipeline.get(pipeline.id) ?? [];
      const spans = ctx.spansByPipeline.get(pipeline.id) ?? [];
      const hostKind = pipeline.hostKind?.trim() || 'unknown';
      const primary = pipeline.primaryHostMetrics;
      const primaryTokens =
        numeric(primary?.inputTokens) + numeric(primary?.outputTokens);
      const primaryCached = numeric(primary?.cachedTokens);
      let agentTokens = 0;
      let strongAgentTokens = 0;
      let cheapAgentTokens = 0;
      let cachedAgentTokens = 0;
      let succeeded = 0;
      let failed = 0;
      let wastedTokens = 0;
      let cacheSum = 0;
      let cacheCount = 0;
      for (const item of analyzedList) {
        agentTokens += item.tokens;
        cachedAgentTokens += item.cachedTokens;
        if (item.agent.costTier === 'strong') strongAgentTokens += item.tokens;
        else if (item.agent.costTier === 'cheap') cheapAgentTokens += item.tokens;
        if (item.succeeded) succeeded += 1;
        if (item.failed) {
          failed += 1;
          wastedTokens += item.tokens;
        }
        if (item.cacheHitRate !== undefined) {
          cacheSum += item.cacheHitRate;
          cacheCount += 1;
        }
      }
      const firstFailureCategory = analyzedList.find(
        (item) => item.failed && item.errorCategory,
      )?.errorCategory;

      records.push({
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        recordType: 'pipeline',
        timestamp: pipeline.updatedAt || pipeline.createdAt,
        pipelineId: pipeline.id,
        title: pipeline.title,
        hostKind,
        status: pipeline.status,
        cwd: pipeline.cwd,
        createdAt: pipeline.createdAt,
        updatedAt: pipeline.updatedAt,
        closedAt: pipeline.closedAt,
        gateCount: Array.isArray(pipeline.gates) ? pipeline.gates.length : 0,
        runs: analyzedList.length,
        failedRuns: failed,
        errorCategory: firstFailureCategory ?? null,
        metrics: {
          totalTokens: agentTokens + primaryTokens,
          agentTokens,
          primaryHostTokens: primaryTokens,
          strongTokens: strongAgentTokens + primaryTokens,
          cheapTokens: cheapAgentTokens,
          cachedTokens: cachedAgentTokens + primaryCached,
          successRate:
            analyzedList.length > 0 ? round4(succeeded / analyzedList.length) : 0,
          wastedTokens,
          ...(cacheCount > 0
            ? { avgCacheHitRate: round4(cacheSum / cacheCount) }
            : {}),
        },
      });

      for (const item of analyzedList) {
        records.push({
          schemaVersion: TELEMETRY_SCHEMA_VERSION,
          recordType: 'agent',
          timestamp: item.agent.createdAt || pipeline.createdAt,
          pipelineId: pipeline.id,
          agentId: item.agent.id,
          hostKind,
          phase: item.agent.phase,
          roleId: item.agent.roleId,
          archetype: item.agent.archetype,
          adapter: item.agent.adapter,
          model: item.agent.model,
          costTier: item.agent.costTier,
          status: item.agent.status,
          errorCategory: item.errorCategory ?? null,
          ...(item.agent.error
            ? { error: redactSensitiveText(item.agent.error).slice(0, 500) }
            : {}),
          metrics: {
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            cachedTokens: item.cachedTokens,
            ...(item.cacheHitRate !== undefined
              ? { cacheHitRate: item.cacheHitRate }
              : {}),
            steps: item.steps,
            durationMs: item.durationMs,
            ...(item.firstEventMs !== undefined
              ? { firstEventMs: item.firstEventMs }
              : {}),
            wastedTokens: item.failed ? item.tokens : 0,
          },
        });
      }

      for (const span of spans) {
        records.push({
          schemaVersion: TELEMETRY_SCHEMA_VERSION,
          recordType: 'span',
          timestamp: span.startedAt,
          pipelineId: pipeline.id,
          hostKind,
          ...(span.agentId ? { agentId: span.agentId } : {}),
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
          kind: span.kind,
          name: span.name,
          status: span.status,
          errorCategory:
            typeof span.attributes?.errorCategory === 'string'
              ? span.attributes.errorCategory
              : null,
          ...(span.adapter ? { adapter: span.adapter } : {}),
          ...(span.model ? { model: span.model } : {}),
          ...(span.costTier ? { costTier: span.costTier } : {}),
          startedAt: span.startedAt,
          ...(span.endedAt ? { endedAt: span.endedAt } : {}),
          ...(span.durationMs !== undefined
            ? { durationMs: span.durationMs }
            : {}),
          metrics: { durationMs: span.durationMs ?? 0 },
        });
      }
    }
    const content = records.map((record) => JSON.stringify(record)).join('\n');
    return {
      format: 'jsonl',
      filename: `agent-sidecar-telemetry-${stamp}.jsonl`,
      content,
      recordCount: records.length,
    };
  }

  // OTLP JSON 导出
  const otlpSpans: Array<Record<string, unknown>> = [];
  const otlpAttr = (
    key: string,
    value: string | number | boolean | undefined,
  ): Record<string, unknown> | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === 'boolean') {
      return { key, value: { boolValue: value } };
    }
    if (typeof value === 'number') {
      if (Number.isInteger(value)) {
        return { key, value: { intValue: String(value) } };
      }
      return { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  };
  const compactAttrs = (
    entries: Array<Record<string, unknown> | undefined>,
  ): Array<Record<string, unknown>> =>
    entries.filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const toUnixNano = (ms: number): string => {
    const safe = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
    return (BigInt(safe) * 1000000n).toString();
  };
  const spanRange = (
    startIso: string,
    endIso: string | undefined,
    durationMs?: number,
  ): { startNano: string; endNano: string } => {
    const startMs = Date.parse(startIso);
    let endMs = endIso ? Date.parse(endIso) : NaN;
    if (!Number.isFinite(endMs)) {
      endMs = Number.isFinite(startMs)
        ? startMs + (typeof durationMs === 'number' ? durationMs : 0)
        : Date.now();
    }
    const safeStart = Number.isFinite(startMs) ? startMs : endMs;
    return {
      startNano: toUnixNano(safeStart),
      endNano: toUnixNano(Math.max(safeStart, endMs)),
    };
  };

  const pushSpan = (record: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    kind: number;
    startIso: string;
    endIso?: string;
    durationMs?: number;
    attributes: Array<Record<string, unknown> | undefined>;
    status: { code: number; message?: string };
  }) => {
    const { startNano, endNano } = spanRange(
      record.startIso,
      record.endIso,
      record.durationMs,
    );
    otlpSpans.push({
      traceId: record.traceId,
      spanId: record.spanId,
      ...(record.parentSpanId
        ? { parentSpanId: record.parentSpanId }
        : {}),
      name: record.name,
      kind: record.kind,
      startTimeUnixNano: startNano,
      endTimeUnixNano: endNano,
      attributes: compactAttrs(record.attributes),
      status: record.status,
    });
  };

  for (const pipeline of ctx.pipelines) {
    const analyzedList = ctx.analyzedByPipeline.get(pipeline.id) ?? [];
    const spans = ctx.spansByPipeline.get(pipeline.id) ?? [];
    const hostKind = pipeline.hostKind?.trim() || 'unknown';
    const pipelineTraceId = hashHex(`trace:pipeline:${pipeline.id}`, 32);
    const pipelineSpanId = hashHex(`span:pipeline:${pipeline.id}`, 16);
    const primary = pipeline.primaryHostMetrics;
    const primaryTokens =
      numeric(primary?.inputTokens) + numeric(primary?.outputTokens);
    let agentTokens = 0;
    let strongAgentTokens = 0;
    let cheapAgentTokens = 0;
    let wastedTokens = 0;
    for (const item of analyzedList) {
      agentTokens += item.tokens;
      if (item.agent.costTier === 'strong') strongAgentTokens += item.tokens;
      else if (item.agent.costTier === 'cheap') cheapAgentTokens += item.tokens;
      if (item.failed) wastedTokens += item.tokens;
    }
    pushSpan({
      traceId: pipelineTraceId,
      spanId: pipelineSpanId,
      name: `pipeline: ${pipeline.title}`,
      kind: 1,
      startIso: pipeline.createdAt,
      endIso: pipeline.closedAt || pipeline.updatedAt || pipeline.createdAt,
      attributes: [
        otlpAttr('pinhaofan.record.type', 'pipeline'),
        otlpAttr('pinhaofan.pipeline.id', pipeline.id),
        otlpAttr('pinhaofan.host.kind', hostKind),
        otlpAttr('pinhaofan.pipeline.status', pipeline.status),
        otlpAttr('pinhaofan.pipeline.title', pipeline.title),
        otlpAttr('pinhaofan.tokens.total', agentTokens + primaryTokens),
        otlpAttr('pinhaofan.tokens.strong', strongAgentTokens + primaryTokens),
        otlpAttr('pinhaofan.tokens.cheap', cheapAgentTokens),
        otlpAttr('pinhaofan.tokens.wasted', wastedTokens),
      ],
      status:
        pipeline.status === 'failed'
          ? {
              code: 2,
              message: pipeline.closeReason
                ? redactSensitiveText(pipeline.closeReason).slice(0, 300)
                : 'pipeline failed',
            }
          : { code: 1 },
    });

    const agentSpanIds = new Set<string>();
    for (const item of analyzedList) {
      const agentSpanId = hashHex(`span:agent:${item.agent.id}`, 16);
      agentSpanIds.add(item.agent.id);
      pushSpan({
        traceId: pipelineTraceId,
        spanId: agentSpanId,
        parentSpanId: pipelineSpanId,
        name: `${item.agent.roleLabel} · ${item.agent.model}`,
        kind: 1,
        startIso: item.agent.createdAt,
        endIso: item.agent.finishedAt || item.agent.updatedAt,
        durationMs: item.durationMs,
        attributes: [
          otlpAttr('pinhaofan.record.type', 'agent'),
          otlpAttr('pinhaofan.pipeline.id', pipeline.id),
          otlpAttr('pinhaofan.host.kind', hostKind),
          otlpAttr('pinhaofan.agent.id', item.agent.id),
          otlpAttr('pinhaofan.agent.phase', item.agent.phase),
          otlpAttr('pinhaofan.agent.model', item.agent.model),
          otlpAttr('pinhaofan.agent.adapter', item.agent.adapter),
          otlpAttr('pinhaofan.agent.cost_tier', item.agent.costTier),
          otlpAttr('pinhaofan.agent.status', item.agent.status),
          otlpAttr('pinhaofan.error.category', item.errorCategory),
          otlpAttr('pinhaofan.tokens.input', item.inputTokens),
          otlpAttr('pinhaofan.tokens.output', item.outputTokens),
          otlpAttr('pinhaofan.tokens.cached', item.cachedTokens),
          otlpAttr('pinhaofan.tokens.wasted', item.failed ? item.tokens : 0),
          otlpAttr('pinhaofan.cache.hit_rate', item.cacheHitRate),
          otlpAttr('pinhaofan.duration_ms', item.durationMs),
          otlpAttr('pinhaofan.first_event_ms', item.firstEventMs),
        ],
        status:
          item.agent.status === 'failed' || item.agent.status === 'aborted'
            ? {
                code: 2,
                message:
                  (item.agent.error
                    ? redactSensitiveText(item.agent.error).slice(0, 300)
                    : undefined) || item.agent.status,
              }
            : item.agent.status === 'completed'
              ? { code: 1 }
              : { code: 0 },
      });
    }

    for (const span of spans) {
      const spanHexId = hashHex(`span:trace:${span.spanId}`, 16);
      let parentSpanId: string | undefined;
      if (span.parentSpanId) {
        parentSpanId = hashHex(`span:trace:${span.parentSpanId}`, 16);
      } else if (span.agentId && agentSpanIds.has(span.agentId)) {
        parentSpanId = hashHex(`span:agent:${span.agentId}`, 16);
      } else {
        parentSpanId = pipelineSpanId;
      }
      const attrEntries: Array<Record<string, unknown> | undefined> = [
        otlpAttr('pinhaofan.record.type', 'span'),
        otlpAttr('pinhaofan.pipeline.id', span.pipelineId || pipeline.id),
        otlpAttr('pinhaofan.host.kind', hostKind),
        otlpAttr('pinhaofan.span.kind', span.kind),
        otlpAttr('pinhaofan.span.name', span.name),
        otlpAttr('pinhaofan.span.status', span.status),
        otlpAttr('pinhaofan.agent.id', span.agentId),
        otlpAttr('pinhaofan.agent.model', span.model),
        otlpAttr('pinhaofan.agent.adapter', span.adapter),
      ];
      if (span.attributes) {
        for (const [key, value] of Object.entries(span.attributes)) {
          const safeVal =
            typeof value === 'string' ? redactSensitiveText(value) : value;
          attrEntries.push(otlpAttr(`pinhaofan.span.attr.${key}`, safeVal));
        }
      }
      pushSpan({
        traceId: pipelineTraceId,
        spanId: spanHexId,
        parentSpanId,
        name: span.name,
        kind: 1,
        startIso: span.startedAt,
        endIso: span.endedAt,
        durationMs: span.durationMs,
        attributes: attrEntries,
        status:
          span.status === 'ok'
            ? { code: 1 }
            : span.status === 'error' || span.status === 'aborted'
              ? {
                  code: 2,
                  message:
                    typeof span.attributes?.error === 'string'
                      ? redactSensitiveText(String(span.attributes.error)).slice(0, 300)
                      : span.status,
                }
              : { code: 0 },
      });
    }
  }

  const otlp = {
    resourceSpans: [
      {
        resource: {
          attributes: compactAttrs([
            otlpAttr('service.name', 'agent-sidecar'),
            otlpAttr('service.version', APP_VERSION),
            otlpAttr('telemetry.sdk.name', 'agent-sidecar'),
            otlpAttr('telemetry.sdk.language', 'typescript'),
            otlpAttr(
              'pinhaofan.telemetry.schema_version',
              TELEMETRY_SCHEMA_VERSION,
            ),
          ]),
        },
        scopeSpans: [
          {
            scope: { name: 'agent-sidecar', version: APP_VERSION },
            spans: otlpSpans,
          },
        ],
      },
    ],
  };

  return {
    format: 'otlp-json',
    filename: `agent-sidecar-telemetry-${stamp}.otlp.json`,
    content: JSON.stringify(otlp, null, 2),
    recordCount: otlpSpans.length,
  };
}

function hashHex(input: string, length: number): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, length);
}

/* ------------------ 4. 旧目录安全合并 ------------------ */

function comparablePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** a 与 b 相同或 b 位于 a 之内 */
function isSameOrInside(a: string, b: string): boolean {
  const ca = comparablePath(a);
  const cb = comparablePath(b);
  if (ca === cb) return true;
  const rel = path.relative(ca, cb);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 合并旧数据目录（默认 ~/.agent-pinhaofan）到当前目标存储：
 * - 拒绝同目录或嵌套目录复制，避免覆盖/递归复制；
 * - 仅复制存在合法 pipeline.json 且目标库尚不存在的流水线目录；
 * - 只读源目录安全复制，绝不覆盖现有流水线，也不删除源目录（幂等）。
 */
export function mergeLegacyDataDir(params: {
  targetStore: RunStore;
  legacyDir: string;
  dryRun?: boolean;
}): LegacyMergeResult {
  const dryRun = params.dryRun === true;
  const targetRoot = path.resolve(params.targetStore.dataDir);
  const legacyRoot = path.resolve(params.legacyDir);

  if (isSameOrInside(targetRoot, legacyRoot) || isSameOrInside(legacyRoot, targetRoot)) {
    throw new Error(
      '旧数据目录与当前数据目录相同或存在嵌套关系，已拒绝合并以避免覆盖或递归复制',
    );
  }

  const legacyRunsDir = path.join(legacyRoot, 'runs');
  const targetRunsDir = path.join(targetRoot, 'runs');
  const existingIds = new Set(params.targetStore.listPipelines().map((p) => p.id));
  const result: LegacyMergeResult = {
    copiedPipelines: 0,
    skippedExisting: 0,
    legacyDir: legacyRoot,
    pipelineIds: [],
    dryRun,
  };

  if (!fs.existsSync(legacyRunsDir)) return result;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(legacyRunsDir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (!isSafeSingleSegmentDir(id)) continue;
    const srcDir = path.join(legacyRunsDir, id);
    const legacyPipeline = readLegacyPipelineJson(
      path.join(srcDir, 'pipeline.json'),
      id,
    );
    if (!legacyPipeline) continue;

    const targetDir = path.join(targetRunsDir, id);
    if (existingIds.has(id) || fs.existsSync(targetDir)) {
      result.skippedExisting += 1;
      continue;
    }
    result.pipelineIds.push(id);
    if (dryRun) continue;
    fs.mkdirSync(targetRunsDir, { recursive: true });
    fs.cpSync(srcDir, targetDir, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
    existingIds.add(id);
    result.copiedPipelines += 1;
  }

  return result;
}
