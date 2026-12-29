// 主会话（外部宿主）Token vs AgentSidecar Token 的统一口径辅助（纯函数，0-Token）
import type {
  HostTokenSource,
  PipelineBillingSummary,
  PipelineRecord,
  RatioBreakdown,
} from '../src/shared/types.js';

/** 主会话 Token 口径全称：用于 tooltip / 账单卡 */
export function hostTokenSourceLabel(source?: HostTokenSource): string {
  switch (source) {
    case 'codex_rollout':
      return 'Codex 实测';
    case 'antigravity_transcript':
      return '日志估算';
    case 'mcp_baseline':
      return 'MCP 基线';
    case 'unlinked':
    default:
      return '未关联';
  }
}

/** 主会话 Token 口径短徽标：用于总控列表紧凑列 */
export function hostTokenSourceShortLabel(source?: HostTokenSource): string {
  switch (source) {
    case 'codex_rollout':
      return '实测';
    case 'antigravity_transcript':
      return '估算';
    case 'mcp_baseline':
      return '基线';
    case 'unlinked':
    default:
      return '未关联';
  }
}

/** 宿主名称标识：codex -> Codex，antigravity -> Antigravity，其余原样 */
export function hostKindLabel(kind?: string): string {
  const raw = (kind ?? '').trim();
  const lower = raw.toLowerCase();
  if (!lower) return '主会话';
  if (lower === 'codex') return 'Codex';
  if (lower === 'antigravity') return 'Antigravity';
  return raw;
}

/**
 * v1.1.0：Agent Harness 显示名（只做 adapter 标识到友好名映射，
 * 真实模型名 actualModel 绝不在此翻译或截断）。
 */
export function agentHarnessLabel(adapter?: string): string {
  const raw = (adapter ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower === 'reasonix' || lower.startsWith('reasonix')) return 'Reasonix';
  if (lower === 'codex' || lower === 'codex-cli' || lower.startsWith('codex')) {
    return 'Codex CLI';
  }
  if (
    lower === 'antigravity' ||
    lower === 'antigravity-cli' ||
    lower.startsWith('antigravity')
  ) {
    return 'Antigravity';
  }
  if (lower === 'host-delegated' || lower === 'host') return '宿主内置';
  if (lower === 'dsh' || lower === 'deepseek-harness') return 'DeepSeek Harness';
  if (lower === 'openai-compat') return 'OpenAI 兼容 API';
  return raw;
}

/** 紧凑 Token 数字：1234 -> 1.2k，6400000 -> 6.4M */
export function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** 比例（0..1）转紧凑百分比文本：0.998 -> 99.8%，0.1 -> 10%，0 -> 0% */
export function formatPercentValue(ratio?: number, digits = 1): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return '—';
  const fixed = (ratio * 100).toFixed(Math.max(0, digits));
  const trimmed = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return `${trimmed}%`;
}

/** 把占比夹紧到 0..100 用于进度条宽度 */
export function clampPercent(ratio?: number): number {
  if (ratio === undefined || !Number.isFinite(ratio)) return 0;
  return Math.min(100, Math.max(0, ratio * 100));
}

/** 工作台（RatioBreakdown）账单口径：主模型（外部宿主 + 强模型子 Agent）vs AgentSidecar 便宜/标准子 Agent */
export interface WorkbenchBilling {
  hostTokens: number;
  primaryHostTokens: number;
  pinhaofanTokens: number;
  standardTokens: number;
  cheapTokens: number;
  totalTokens: number;
  hostRatio: number;
  savedRatio: number;
  hostTokenSource: HostTokenSource;
  hostKind?: string;
  sessionTotalHostTokens?: number;
  hostCacheHitRate?: number;
  targetStrongRatio: number;
  overBudget: boolean;
}

export function resolveWorkbenchBilling(
  ratio: RatioBreakdown | undefined,
  pipeline?: PipelineRecord,
): WorkbenchBilling | undefined {
  if (!ratio) return undefined;
  const totalTokens = Number.isFinite(ratio.totalTokens) ? ratio.totalTokens : 0;
  const hostTokens = Number.isFinite(ratio.strongTokens) ? ratio.strongTokens : 0;
  const primaryHostMetricsTokens =
    (pipeline?.primaryHostMetrics?.inputTokens ?? 0) +
    (pipeline?.primaryHostMetrics?.outputTokens ?? 0);
  const primaryHostTokens =
    typeof ratio.primaryHostTokens === 'number'
      ? ratio.primaryHostTokens
      : primaryHostMetricsTokens;
  const standardTokens = Number.isFinite(ratio.standardTokens)
    ? ratio.standardTokens
    : 0;
  const cheapTokens = Number.isFinite(ratio.cheapTokens) ? ratio.cheapTokens : 0;
  const pinhaofanTokens = Math.max(0, totalTokens - hostTokens);
  const hostRatio = totalTokens > 0 ? hostTokens / totalTokens : 0;
  const savedRatio =
    typeof ratio.savedRatio === 'number'
      ? ratio.savedRatio
      : totalTokens > 0
        ? pinhaofanTokens / totalTokens
        : 0;
  const hostTokenSource: HostTokenSource =
    ratio.hostTokenSource ??
    pipeline?.primaryHostTokenSource ??
    (primaryHostTokens > 0 ? 'mcp_baseline' : 'unlinked');
  const sessionTotalHostTokens =
    ratio.sessionTotalHostTokens ?? pipeline?.primaryHostSessionTotalTokens;
  const hostCacheHitRate =
    ratio.hostCacheHitRate ?? pipeline?.primaryHostMetrics?.cacheHitRate;
  const hostKind = ratio.hostKind ?? pipeline?.hostKind;
  return {
    hostTokens,
    primaryHostTokens,
    pinhaofanTokens,
    standardTokens,
    cheapTokens,
    totalTokens,
    hostRatio,
    savedRatio,
    hostTokenSource,
    ...(hostKind ? { hostKind } : {}),
    ...(typeof sessionTotalHostTokens === 'number'
      ? { sessionTotalHostTokens }
      : {}),
    ...(typeof hostCacheHitRate === 'number' ? { hostCacheHitRate } : {}),
    targetStrongRatio: ratio.targetStrongRatio,
    overBudget: Boolean(ratio.overBudget),
  };
}

/** 总控列表账单视图：优先使用后端 pipelineBilling，缺失时按旧字段安全回退 */
export interface PipelineBillingView {
  hostTokens: number;
  primaryHostTokens: number;
  pinhaofanTokens: number;
  totalTokens: number;
  hostRatio: number;
  savedRatio: number;
  hostTokenSource: HostTokenSource;
  hostKind?: string;
  sessionTotalHostTokens?: number;
  hostCacheHitRate?: number;
}

export function resolvePipelineBillingView(
  pipeline: PipelineRecord,
  billing?: PipelineBillingSummary,
  fallbackTotalTokens?: number,
): PipelineBillingView {
  if (billing) {
    return {
      hostTokens: billing.hostTokens,
      primaryHostTokens: billing.primaryHostTokens,
      pinhaofanTokens: billing.pinhaofanTokens,
      totalTokens: billing.totalTokens,
      hostRatio: billing.hostRatio,
      savedRatio: billing.savedRatio,
      hostTokenSource: billing.hostTokenSource,
      ...(billing.hostKind
        ? { hostKind: billing.hostKind }
        : pipeline.hostKind
          ? { hostKind: pipeline.hostKind }
          : {}),
      ...(typeof billing.sessionTotalHostTokens === 'number'
        ? { sessionTotalHostTokens: billing.sessionTotalHostTokens }
        : {}),
      ...(typeof billing.hostCacheHitRate === 'number'
        ? { hostCacheHitRate: billing.hostCacheHitRate }
        : {}),
    };
  }
  const primaryHostTokens =
    (pipeline.primaryHostMetrics?.inputTokens ?? 0) +
    (pipeline.primaryHostMetrics?.outputTokens ?? 0);
  const hostTokens = primaryHostTokens;
  const totalTokens = Math.max(hostTokens, fallbackTotalTokens ?? hostTokens);
  const pinhaofanTokens = Math.max(0, totalTokens - hostTokens);
  const source: HostTokenSource =
    pipeline.primaryHostTokenSource ??
    (primaryHostTokens > 0 ? 'mcp_baseline' : 'unlinked');
  return {
    hostTokens,
    primaryHostTokens,
    pinhaofanTokens,
    totalTokens,
    hostRatio: totalTokens > 0 ? hostTokens / totalTokens : 0,
    savedRatio: totalTokens > 0 ? pinhaofanTokens / totalTokens : 0,
    hostTokenSource: source,
    ...(pipeline.hostKind ? { hostKind: pipeline.hostKind } : {}),
    ...(typeof pipeline.primaryHostSessionTotalTokens === 'number'
      ? { sessionTotalHostTokens: pipeline.primaryHostSessionTotalTokens }
      : {}),
    ...(typeof pipeline.primaryHostMetrics?.cacheHitRate === 'number'
      ? { hostCacheHitRate: pipeline.primaryHostMetrics.cacheHitRate }
      : {}),
  };
}
