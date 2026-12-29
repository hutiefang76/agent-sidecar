import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPercent,
  formatPercentValue,
  formatTokensCompact,
  hostKindLabel,
  hostTokenSourceLabel,
  hostTokenSourceShortLabel,
  resolvePipelineBillingView,
  resolveWorkbenchBilling,
} from '../ui/billing.js';
import {
  buildPipelineSearchUrl,
  parsePipelineIdFromSearch,
  resolvePipelineOpenDecision,
  sortByLatestTime,
  sortPipelinesLatestFirst,
} from '../ui/pipeline-helpers.js';
import type { PipelineRecord, RatioBreakdown } from '../src/shared/types.js';

function ratioFixture(overrides: Partial<RatioBreakdown> = {}): RatioBreakdown {
  return {
    targetStrongRatio: 0.1,
    actualStrongRatio: 0.125,
    strongTokens: 100,
    standardTokens: 50,
    cheapTokens: 850,
    totalTokens: 1000,
    strongSteps: 2,
    cheapSteps: 8,
    byModel: [],
    overBudget: true,
    primaryHostTokens: 80,
    sessionTotalHostTokens: 2000,
    savedRatio: 0.9,
    hostTokenSource: 'codex_rollout',
    hostCacheHitRate: 0.42,
    hostKind: 'codex',
    ...overrides,
  };
}

function pipelineFixture(
  overrides: Partial<PipelineRecord> = {},
): PipelineRecord {
  return {
    id: 'p-1',
    title: '示例流水线',
    cwd: 'D:\\project\\demo',
    hostKind: 'codex',
    profileId: 'ratio-10',
    status: 'active',
    createdAt: '2026-12-27T10:00:00.000Z',
    updatedAt: '2026-12-27T10:05:00.000Z',
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 60, outputTokens: 40, steps: 1 },
    ...overrides,
  };
}

test('1. 主会话口径标签与宿主名标签', () => {
  assert.equal(hostTokenSourceLabel('codex_rollout'), 'Codex 实测');
  assert.equal(hostTokenSourceLabel('antigravity_transcript'), '日志估算');
  assert.equal(hostTokenSourceLabel('mcp_baseline'), 'MCP 基线');
  assert.equal(hostTokenSourceLabel('unlinked'), '未关联');
  assert.equal(hostTokenSourceLabel(undefined), '未关联');

  assert.equal(hostTokenSourceShortLabel('codex_rollout'), '实测');
  assert.equal(hostTokenSourceShortLabel('antigravity_transcript'), '估算');
  assert.equal(hostTokenSourceShortLabel('mcp_baseline'), '基线');
  assert.equal(hostTokenSourceShortLabel(undefined), '未关联');

  assert.equal(hostKindLabel('codex'), 'Codex');
  assert.equal(hostKindLabel('antigravity'), 'Antigravity');
  assert.equal(hostKindLabel('external-manager'), 'external-manager');
  assert.equal(hostKindLabel(undefined), '主会话');
});

test('2. 百分比与 Token 紧凑格式不产生多余小数位', () => {
  assert.equal(formatPercentValue(0.998), '99.8%');
  assert.equal(formatPercentValue(0.002), '0.2%');
  assert.equal(formatPercentValue(0.1), '10%');
  assert.equal(formatPercentValue(0), '0%');
  assert.equal(formatPercentValue(undefined), '—');
  assert.equal(clampPercent(1.4), 100);
  assert.equal(clampPercent(-0.2), 0);
  assert.equal(formatTokensCompact(980), '980');
  assert.equal(formatTokensCompact(12400), '12.4k');
  assert.equal(formatTokensCompact(6_400_000), '6.4M');
});

test('3. 工作台账单口径：主模型 vs 拼好饭 + 省流占比一致', () => {
  const pipeline = pipelineFixture();
  const billing = resolveWorkbenchBilling(ratioFixture(), pipeline);
  assert.ok(billing);
  assert.equal(billing!.hostTokens, 100);
  assert.equal(billing!.primaryHostTokens, 80);
  assert.equal(billing!.pinhaofanTokens, 900);
  assert.ok(Math.abs(billing!.hostRatio - 0.1) < 1e-9);
  assert.equal(billing!.savedRatio, 0.9);
  assert.equal(billing!.hostTokenSource, 'codex_rollout');
  assert.equal(billing!.hostKind, 'codex');
  assert.equal(billing!.sessionTotalHostTokens, 2000);
  assert.equal(billing!.hostCacheHitRate, 0.42);
  assert.equal(billing!.targetStrongRatio, 0.1);
  assert.equal(billing!.overBudget, true);
  assert.equal(resolveWorkbenchBilling(undefined, pipeline), undefined);

  // 缺少扩展字段的旧后端：从 strong/standard/cheap 与 pipeline 字段安全回退
  const legacy = resolveWorkbenchBilling(
    ratioFixture({
      primaryHostTokens: undefined,
      sessionTotalHostTokens: undefined,
      savedRatio: undefined,
      hostTokenSource: undefined,
      hostCacheHitRate: undefined,
      hostKind: undefined,
    }),
    pipelineFixture({ hostKind: 'antigravity' }),
  );
  assert.ok(legacy);
  assert.equal(legacy!.primaryHostTokens, 100);
  assert.equal(legacy!.pinhaofanTokens, 900);
  assert.equal(legacy!.savedRatio, 0.9);
  assert.equal(legacy!.hostKind, 'antigravity');
  assert.equal(legacy!.hostTokenSource, 'mcp_baseline');
});

test('4. 总控列表账单视图：优先 pipelineBilling，缺失时回退不漏算', () => {
  const pipeline = pipelineFixture({
    primaryHostTokenSource: 'codex_rollout',
    primaryHostSessionTotalTokens: 5000,
  });
  const fromBackend = resolvePipelineBillingView(pipeline, {
    hostTokens: 400,
    primaryHostTokens: 300,
    sessionTotalHostTokens: 5000,
    pinhaofanTokens: 520,
    totalTokens: 920,
    hostRatio: 400 / 920,
    savedRatio: 520 / 920,
    hostTokenSource: 'codex_rollout',
    hostKind: 'codex',
    hostCacheHitRate: 0.5,
    agentCount: 3,
    runningAgents: 0,
  });
  assert.equal(fromBackend.pinhaofanTokens, 520);
  assert.equal(fromBackend.hostTokens, 400);
  assert.equal(fromBackend.hostTokenSource, 'codex_rollout');
  assert.equal(fromBackend.sessionTotalHostTokens, 5000);

  const fallback = resolvePipelineBillingView(pipeline, undefined, 1000);
  assert.equal(fallback.hostTokens, 100);
  assert.equal(fallback.pinhaofanTokens, 900);
  assert.equal(fallback.totalTokens, 1000);
  assert.equal(fallback.hostTokenSource, 'codex_rollout');
  assert.ok(Math.abs(fallback.savedRatio - 0.9) < 1e-9);
});

test('5. 场景化打开按钮决策：进入工作台 / 只读查看 / 查看详情', () => {
  const activeOwn = { status: 'active' as const, hostConversationId: 'conv-a' };
  const activeOther = { status: 'active' as const, hostConversationId: 'conv-b' };
  const done = { status: 'completed' as const, hostConversationId: 'conv-a' };

  // 独立 Web 未绑定会话：活跃流水线 → 进入工作台（可交互）
  const web = resolvePipelineOpenDecision(activeOther, {
    hostMode: 'http',
    boundConversationId: undefined,
  });
  assert.equal(web.kind, 'workspace');
  assert.equal(web.label, '进入工作台');

  // 已绑定本会话：本会话活跃 → 进入工作台
  const own = resolvePipelineOpenDecision(activeOwn, {
    hostMode: 'mcp-app',
    boundConversationId: 'conv-a',
  });
  assert.equal(own.kind, 'workspace');
  assert.equal(own.label, '进入工作台');

  // 已绑定本会话：其他会话活跃 → 只读查看
  const other = resolvePipelineOpenDecision(activeOther, {
    hostMode: 'mcp-app',
    boundConversationId: 'conv-a',
  });
  assert.equal(other.kind, 'readonly');
  assert.equal(other.label, '只读查看');

  // 已结束的流水线一律 查看详情
  const detail = resolvePipelineOpenDecision(done, {
    hostMode: 'http',
    boundConversationId: undefined,
  });
  assert.equal(detail.kind, 'detail');
  assert.equal(detail.label, '查看详情');
});

test('6. 全部流水线默认按最新时间倒序（updatedAt 相等回退 createdAt）', () => {
  const list = [
    { id: 'old', createdAt: '2026-12-27T01:00:00.000Z', updatedAt: '2026-12-27T02:00:00.000Z' },
    { id: 'newest', createdAt: '2026-12-27T09:00:00.000Z', updatedAt: '2026-12-27T10:00:00.000Z' },
    { id: 'tie-older', createdAt: '2026-12-27T03:00:00.000Z', updatedAt: '2026-12-27T05:00:00.000Z' },
    { id: 'tie-newer', createdAt: '2026-12-27T04:00:00.000Z', updatedAt: '2026-12-27T05:00:00.000Z' },
  ];
  const sorted = sortPipelinesLatestFirst(list).map((item) => item.id);
  assert.deepEqual(sorted, ['newest', 'tie-newer', 'tie-older', 'old']);

  const rows = sortByLatestTime(
    [
      { id: 'a', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'c', updatedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'b', updatedAt: '2026-01-02T00:00:00.000Z' },
    ],
    (row) => row.updatedAt,
  ).map((row) => row.id);
  assert.deepEqual(rows, ['c', 'b', 'a']);
});

test('7. ?pipeline= 解析与轻同步 URL 保留 token/hash', () => {
  assert.equal(parsePipelineIdFromSearch('?pipeline=abc-123'), 'abc-123');
  assert.equal(
    parsePipelineIdFromSearch('?token=t0k&pipeline=abc-123&x=1'),
    'abc-123',
  );
  assert.equal(parsePipelineIdFromSearch('?pipeline='), undefined);
  assert.equal(parsePipelineIdFromSearch(''), undefined);

  assert.equal(
    buildPipelineSearchUrl(
      'http://127.0.0.1:3777/?token=t0k&pipeline=old#flow',
      'new-id',
    ),
    '/?token=t0k&pipeline=new-id#flow',
  );
  assert.equal(
    buildPipelineSearchUrl(
      'http://127.0.0.1:3777/?token=t0k&pipeline=old',
      undefined,
    ),
    '/?token=t0k',
  );
});
