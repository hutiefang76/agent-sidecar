import type { UsageMetrics } from '../shared/types.js';

function pickNumber(
  source: Record<string, unknown> | undefined,
  keys: string[],
): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * 跨 CLI 计量归一：把各家输出里五花八门的 usage 字段统一映射到 UsageMetrics。
 * - inputTokens：promptTokens / input_tokens / inputTokens（兼容 prompt_tokens）
 * - outputTokens：completionTokens / output_tokens / outputTokens（兼容 completion_tokens）
 * - cachedTokens：cacheHitTokens / cached_input_tokens / cache_read_input_tokens / cachedTokens（兼容 cached_tokens）
 * - costUsd：topLevel.total_cost_usd / usage.total_cost_usd / usage.cost_usd / usage.costUsd
 * 任一字段有效时返回归一化对象；全部缺失返回 undefined。
 */
export function extractUsageMetrics(
  usage: Record<string, unknown> | undefined,
  topLevel?: Record<string, unknown>,
): Partial<UsageMetrics> | undefined {
  const partial: Partial<UsageMetrics> = {};

  const inputTokens = pickNumber(usage, [
    'promptTokens',
    'input_tokens',
    'inputTokens',
    'prompt_tokens',
  ]);
  const outputTokens = pickNumber(usage, [
    'completionTokens',
    'output_tokens',
    'outputTokens',
    'completion_tokens',
  ]);
  const cachedTokens = pickNumber(usage, [
    'cacheHitTokens',
    'cached_input_tokens',
    'cache_read_input_tokens',
    'cachedTokens',
    'cached_tokens',
  ]);
  const costUsd =
    pickNumber(topLevel, ['total_cost_usd']) ??
    pickNumber(usage, ['total_cost_usd', 'cost_usd', 'costUsd']);

  if (inputTokens !== undefined) partial.inputTokens = inputTokens;
  if (outputTokens !== undefined) partial.outputTokens = outputTokens;
  if (cachedTokens !== undefined) partial.cachedTokens = cachedTokens;
  if (costUsd !== undefined) partial.costUsd = costUsd;

  return Object.keys(partial).length > 0 ? partial : undefined;
}

/**
 * 无原生 Token 上报时的字节兜底估算（UTF-8 约 3.5 字节/Token），标记 estimated=true。
 */
export function estimateFallbackMetrics(
  prompt: string,
  outputText: string,
  steps: number,
): Partial<UsageMetrics> {
  return {
    inputTokens: Math.max(1, Math.round(Buffer.byteLength(prompt, 'utf8') / 3.5)),
    outputTokens: outputText
      ? Math.max(1, Math.round(Buffer.byteLength(outputText, 'utf8') / 3.5))
      : 0,
    steps: Math.max(1, steps),
    estimated: true,
  };
}
