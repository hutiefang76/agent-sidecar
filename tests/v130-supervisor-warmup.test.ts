import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { evaluatePrimaryHostSupervision } from '../src/core/supervisor.js';
import type { PipelineRecord, RatioBreakdown } from '../src/shared/types.js';

/* ------------------ 公共测试辅助 ------------------ */

const BASE_NOW_MS = Date.parse('2026-12-27T10:00:00.000Z');

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const created = isoAt(BASE_NOW_MS);
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v1.3.0 监督冷启动预热单测',
    cwd: os.tmpdir(),
    hostKind: 'codex',
    profileId: 'ratio-10',
    status: 'active',
    createdAt: created,
    updatedAt: created,
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
  };
  return { ...base, ...overrides } as PipelineRecord;
}

function makeRatio(params: {
  strongTokens: number;
  cheapTokens?: number;
  standardTokens?: number;
  targetStrongRatio?: number;
  hostTokenSource?: RatioBreakdown['hostTokenSource'];
  byModel?: RatioBreakdown['byModel'];
}): RatioBreakdown {
  const strongTokens = params.strongTokens;
  const standardTokens = params.standardTokens ?? 0;
  const cheapTokens = params.cheapTokens ?? 0;
  const totalTokens = strongTokens + standardTokens + cheapTokens;
  const targetStrongRatio = params.targetStrongRatio ?? 0.1;
  const actualStrongRatio =
    totalTokens > 0
      ? Number(
          ((strongTokens + standardTokens * 0.5) / totalTokens).toFixed(4),
        )
      : 0;
  return {
    targetStrongRatio,
    actualStrongRatio,
    strongTokens,
    standardTokens,
    cheapTokens,
    totalTokens,
    strongSteps: 1,
    cheapSteps: cheapTokens > 0 ? 1 : 0,
    byModel: params.byModel ?? [],
    overBudget: actualStrongRatio > targetStrongRatio + 0.08,
    ...(params.hostTokenSource
      ? { hostTokenSource: params.hostTokenSource }
      : {}),
  };
}

/* ------------------ 测试 1：刚创建流水线 89 Token 绝不误报 ------------------ */

test('1. 刚创建的流水线（强模型 89 Token / 拼好饭 0 Token）绝不触发占比超标提醒', () => {
  const pipeline = makePipeline({
    id: 'pf-v130-warmup-89',
    createdAt: isoAt(BASE_NOW_MS),
    updatedAt: isoAt(BASE_NOW_MS),
    primaryHostBaselineBytes: 0,
    lastSpawnHostBytes: 0,
  });
  const ratio = makeRatio({ strongTokens: 89, cheapTokens: 0 });
  // 确认输入本身满足“占比超标”条件（100% > 10% + 5% 缓冲），仅靠冷启动门槛压住
  assert.ok(ratio.actualStrongRatio > ratio.targetStrongRatio + 0.05);

  // (a) 流水线刚创建 5 秒内
  const inWindow = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline,
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: false,
    now: BASE_NOW_MS + 5_000,
  });
  assert.equal(inWindow.overBudget, false);
  assert.equal(inWindow.bypassDetected, false);
  assert.deepEqual(inWindow.alerts, []);
  assert.equal(inWindow.modelReminder, undefined);

  // (b) 即使已超出 20 秒冷启动时间窗，强模型绝对消耗过低（89 < 200）仍不误报
  const laterWindow = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline: { ...pipeline, id: 'pf-v130-warmup-89-later' },
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: false,
    now: BASE_NOW_MS + 60_000,
  });
  assert.equal(laterWindow.overBudget, false);
  assert.deepEqual(laterWindow.alerts, []);
  assert.equal(laterWindow.modelReminder, undefined);
});

test('1b. 流水线创建不足 20 秒且强模型 < 5000、拼好饭 0 Token 时静默；超过时间窗后恢复超标提醒', () => {
  const pipeline = makePipeline({
    id: 'pf-v130-warmup-window',
    createdAt: isoAt(BASE_NOW_MS),
    updatedAt: isoAt(BASE_NOW_MS),
  });
  const ratio = makeRatio({
    strongTokens: 1_500,
    cheapTokens: 0,
    hostTokenSource: 'codex_rollout',
  });

  const inWindow = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline,
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: false,
    now: BASE_NOW_MS + 10_000,
  });
  assert.equal(inWindow.overBudget, false);
  assert.deepEqual(inWindow.alerts, []);

  const outOfWindow = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline,
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: false,
    now: BASE_NOW_MS + 25_000,
  });
  assert.equal(outOfWindow.overBudget, true);
  assert.ok(
    outOfWindow.alerts.some((alert) => alert.includes('超出目标档位')),
    '超过 20 秒冷启动窗口后应恢复占比超标提醒',
  );
});

/* ------------------ 测试 2：廉价子 Agent 运行中且 cheapTokens === 0 不误报 ------------------ */

test('2. 廉价子 Agent 正在运行且 cheapTokens === 0 时绝不误报 100% 超标', () => {
  const pipeline = makePipeline({
    id: 'pf-v130-running-cheap',
    createdAt: isoAt(BASE_NOW_MS - 120_000),
    updatedAt: isoAt(BASE_NOW_MS - 60_000),
  });
  const ratio = makeRatio({
    strongTokens: 30_000,
    cheapTokens: 0,
    byModel: [
      {
        model: 'deepseek-flash (reasonix)',
        costTier: 'cheap',
        tokens: 0,
        steps: 1,
        share: 0,
      },
    ],
  });
  assert.ok(ratio.actualStrongRatio > 0.9);

  // (a) 调用方显式传入 runningCheapCount > 0
  const explicit = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline,
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: true,
    runningCheapCount: 1,
    now: BASE_NOW_MS,
  });
  assert.equal(explicit.overBudget, false);
  assert.deepEqual(explicit.alerts, []);
  assert.equal(explicit.modelReminder, undefined);

  // (b) 未显式传 runningCheapCount（orchestrator 现有调用口径）时，
  // 从 byModel 推断廉价 Agent 已产生步骤但尚未回报第一笔 usage
  const inferred = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline: { ...pipeline, id: 'pf-v130-running-cheap-inferred' },
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: true,
    now: BASE_NOW_MS,
  });
  assert.equal(inferred.overBudget, false);
  assert.deepEqual(inferred.alerts, []);
  assert.equal(inferred.modelReminder, undefined);
});

/* ------------------ 测试 3：真正超标（50,000 vs 5,000）正常触发提醒 ------------------ */

test('3. 真正运行且强模型显著超标（50,000 强模型 Token vs 5,000 廉价 Token）时正常触发超标提醒', () => {
  const pipeline = makePipeline({
    id: 'pf-v130-real-overbudget',
    createdAt: isoAt(BASE_NOW_MS - 300_000),
    updatedAt: isoAt(BASE_NOW_MS - 10_000),
    primaryHostBaselineBytes: 0,
    lastSpawnHostBytes: 0,
  });
  const ratio = makeRatio({ strongTokens: 50_000, cheapTokens: 5_000 });
  assert.ok(ratio.actualStrongRatio > 0.9);

  const status = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline,
    ratio,
    currentTranscriptBytes: 0,
    hasLocalAgents: true,
    runningCheapCount: 0,
    now: BASE_NOW_MS,
  });
  assert.equal(status.overBudget, true);
  assert.equal(status.bypassDetected, false);
  assert.ok(
    status.alerts.some((alert) => alert.includes('超出目标档位')),
    '强模型显著超标时应正常触发占比超标提醒',
  );
  assert.match(status.modelReminder ?? '', /⚠️ \[AgentSidecar 监督提醒\]/);
});
