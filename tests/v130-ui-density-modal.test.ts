import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAG_DENSITIES,
  DAG_DENSITY_SPECS,
  collectRetryAttempts,
  computeDagLayout,
  deriveReviewReason,
  groupGateAttempts,
  normalizeDagDensity,
  type DagDensity,
  type DagLayoutNode,
  type DagLayoutResult,
} from '../ui/dag-layout.js';
import type {
  AgentRunRecord,
  DagEdge,
  DagEdgeKind,
  DagNode,
  DagNodeKind,
  GateCheckResult,
  PipelineGraph,
  PipelineRecord,
  UsageMetrics,
} from '../src/shared/types.js';

/* ------------------ 测试辅助 ------------------ */

/** v1.3.0 后端新增可选字段本地镜像（兼容 src 类型尚未同步时也能通过类型检查） */
type NodeV130 = DagNode & {
  isVirtual?: boolean;
  reviewVerdict?: 'pass' | 'reject';
  gatePassed?: boolean;
  reportedTo?: 'internal_boss' | 'external_host';
  reviewReason?: string;
  gateOutputTail?: string;
  gateCommand?: string;
  gateExitCode?: number;
  gateDurationMs?: number;
  gateTargetAgentIds?: string[];
};

type AgentV130 = AgentRunRecord & {
  reviewReason?: string;
};

function node(
  id: string,
  kind: DagNodeKind,
  extra: Partial<NodeV130> = {},
): NodeV130 {
  return {
    id,
    kind,
    title: id,
    status: 'completed',
    ...extra,
  };
}

function edge(
  from: string,
  to: string,
  kind: DagEdgeKind = 'dispatch',
  label: string = kind,
): DagEdge {
  return {
    id: `e:${from}->${to}:${kind}`,
    from,
    to,
    kind,
    label,
  };
}

function graph(nodes: NodeV130[], edges: DagEdge[]): PipelineGraph {
  return {
    pipelineId: 'pf-v130-density',
    nodes: nodes as unknown as DagNode[],
    edges,
  };
}

function overlaps(a: DagLayoutNode, b: DagLayoutNode): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function assertNoOverlap(layout: DagLayoutResult): void {
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i]!;
      const b = layout.nodes[j]!;
      assert.ok(
        !overlaps(a, b),
        `节点 ${a.id} 与 ${b.id} 发生重叠：${JSON.stringify({ a, b })}`,
      );
    }
  }
}

function assertBezierEdges(layout: DagLayoutResult): void {
  for (const e of layout.edges) {
    assert.match(e.path, /^M .+ C .+, .+, .+$/, `边 ${e.id} 应为三次贝塞尔路径`);
    assert.ok(Number.isFinite(e.labelX) && Number.isFinite(e.labelY));
    assert.ok(Number.isFinite(e.labelX) && Number.isFinite(e.labelY));
  }
  for (const n of layout.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
    assert.ok(Number.isFinite(n.width) && Number.isFinite(n.height));
  }
}

/** 含并行分支 + 汇聚门禁的典型图（用于 3 档密度零重叠校验） */
function sampleGraph(): PipelineGraph {
  return graph(
    [
      node('host:external', 'external_host', { title: '外部主 AI（Codex）' }),
      node('boss:internal', 'internal_boss', {
        title: '内部主 Agent',
        isVirtual: true,
      }),
      node('ag-a', 'agent', {
        title: '程序员-Alex',
        phase: 'implement',
        status: 'completed',
      }),
      node('ag-b', 'agent', {
        title: '程序员-Luna',
        phase: 'implement',
        status: 'running',
      }),
      node('gate:1', 'gate', {
        title: '0-Token 门禁 · npm test',
        status: 'completed',
        gatePassed: true,
      }),
    ],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
      edge('boss:internal', 'ag-a', 'dispatch', '派发'),
      edge('boss:internal', 'ag-b', 'parallel', '并行执行'),
      edge('ag-a', 'gate:1', 'gate', '进入 0-Token 门禁'),
      edge('ag-b', 'gate:1', 'gate', '进入 0-Token 门禁'),
    ],
  );
}

function makeGate(extra: Partial<GateCheckResult> & { id: string }): GateCheckResult {
  return {
    id: extra.id,
    name: extra.name ?? '默认门禁',
    command: extra.command ?? 'npm test',
    passed: extra.passed ?? true,
    exitCode: extra.exitCode ?? 0,
    durationMs: extra.durationMs ?? 100,
    outputTail: extra.outputTail ?? '',
    ts: extra.ts ?? '2026-12-27T01:00:00.000Z',
    ...(extra.targetAgentIds ? { targetAgentIds: extra.targetAgentIds } : {}),
  };
}

function makePipeline(
  overrides: Partial<PipelineRecord> = {},
): PipelineRecord {
  return {
    id: 'pf-1',
    title: '测试流水线',
    cwd: 'D:/project/demo',
    hostKind: 'codex',
    profileId: 'ratio-10',
    status: 'active',
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T03:00:00.000Z',
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
    ...overrides,
  };
}

function makeMetrics(): UsageMetrics {
  return { inputTokens: 10, outputTokens: 20, steps: 3 };
}

function makeAgent(
  overrides: Partial<AgentV130> & { id: string },
): AgentV130 {
  const {
    id,
    pipelineId,
    phase,
    roleId,
    roleLabel,
    archetype,
    adapter,
    executionMode,
    model,
    costTier,
    permissionMode,
    cwd,
    workspaceMode,
    status,
    userPrompt,
    compiledPrompt,
    injectedSkills,
    injectedMcpHints,
    createdAt,
    updatedAt,
    metrics,
    ...rest
  } = overrides;
  return {
    id,
    pipelineId: pipelineId ?? 'pf-1',
    phase: phase ?? 'implement',
    roleId: roleId ?? 'executor',
    roleLabel: roleLabel ?? '程序员',
    archetype: archetype ?? 'executor',
    adapter: adapter ?? 'reasonix',
    executionMode: executionMode ?? 'local',
    model: model ?? 'deepseek-flash',
    costTier: costTier ?? 'cheap',
    permissionMode: permissionMode ?? 'workspace-write',
    cwd: cwd ?? 'D:/project/demo',
    workspaceMode: workspaceMode ?? 'shared',
    status: status ?? 'completed',
    userPrompt: userPrompt ?? '任务指令',
    compiledPrompt: compiledPrompt ?? '编译后的任务指令',
    injectedSkills: injectedSkills ?? [],
    injectedMcpHints: injectedMcpHints ?? [],
    createdAt: createdAt ?? '2026-12-27T01:00:00.000Z',
    updatedAt: updatedAt ?? createdAt ?? '2026-12-27T01:00:00.000Z',
    metrics: metrics ?? makeMetrics(),
    ...rest,
  };
}

/* ------------------ 测试 1：3 档密度布局递增尺寸 + 零重叠 ------------------ */

test('1. computeDagLayout 3 档密度（minimal / standard / detail）尺寸严格递增且零重叠', () => {
  assert.deepEqual([...DAG_DENSITIES], ['minimal', 'standard', 'detail']);
  assert.equal(normalizeDagDensity(undefined), 'standard');
  assert.equal(normalizeDagDensity('minimal'), 'minimal');
  assert.equal(normalizeDagDensity('detail'), 'detail');
  assert.equal(normalizeDagDensity('unknown-value'), 'standard');

  const specs = DAG_DENSITIES.map((density) => DAG_DENSITY_SPECS[density]);
  assert.ok(specs[0]!.nodeWidth < specs[1]!.nodeWidth);
  assert.ok(specs[1]!.nodeWidth < specs[2]!.nodeWidth);
  assert.ok(specs[0]!.nodeHeight < specs[1]!.nodeHeight);
  assert.ok(specs[1]!.nodeHeight < specs[2]!.nodeHeight);
  assert.ok(specs[0]!.nodeGap < specs[1]!.nodeGap);
  assert.ok(specs[1]!.nodeGap < specs[2]!.nodeGap);
  assert.ok(specs[0]!.layerGap < specs[1]!.layerGap);
  assert.ok(specs[1]!.layerGap < specs[2]!.layerGap);

  const layouts: Record<DagDensity, DagLayoutResult> = {
    minimal: computeDagLayout(sampleGraph(), { density: 'minimal' }),
    standard: computeDagLayout(sampleGraph(), { density: 'standard' }),
    detail: computeDagLayout(sampleGraph(), { density: 'detail' }),
  };

  for (const density of DAG_DENSITIES) {
    const layout = layouts[density];
    const spec = DAG_DENSITY_SPECS[density];
    assert.equal(layout.density, density);
    assert.equal(layout.nodeWidth, spec.nodeWidth, `${density} 默认宽度应取规格值`);
    assert.equal(layout.nodeHeight, spec.nodeHeight, `${density} 默认高度应取规格值`);
    assert.equal(layout.nodes.length, 5);
    for (const n of layout.nodes) {
      assert.equal(n.width, spec.nodeWidth);
      assert.equal(n.height, spec.nodeHeight);
    }
    assertNoOverlap(layout);
    assertBezierEdges(layout);
    // 每层 y 间距至少大于节点高度，确保跨层不重叠
    assert.ok(layout.height >= spec.nodeHeight * 3);
  }

  // 同一张图：尺寸与总画布随密度严格递增
  assert.ok(layouts.minimal.nodeWidth < layouts.standard.nodeWidth);
  assert.ok(layouts.standard.nodeWidth < layouts.detail.nodeWidth);
  assert.ok(layouts.minimal.nodeHeight < layouts.standard.nodeHeight);
  assert.ok(layouts.standard.nodeHeight < layouts.detail.nodeHeight);
  assert.ok(layouts.minimal.width < layouts.detail.width);
  assert.ok(layouts.minimal.height < layouts.standard.height);
  assert.ok(layouts.standard.height < layouts.detail.height);

  // 默认（未指定 density）走 standard
  assert.equal(computeDagLayout(sampleGraph()).density, 'standard');

  // 显式传入 nodeWidth / nodeHeight 仍优先覆盖密度默认值
  const custom = computeDagLayout(sampleGraph(), {
    density: 'minimal',
    nodeWidth: 200,
    nodeHeight: 100,
  });
  assert.equal(custom.nodeWidth, 200);
  assert.equal(custom.nodeHeight, 100);
  assert.equal(custom.density, 'minimal');
  assertNoOverlap(custom);
});

/* ------------------ 测试 2：DagLayoutNode 透传 v1.3.0 审核 / 门禁字段 ------------------ */

test('2. DagLayoutNode 正确透传 reviewReason / gateOutputTail / gateCommand / gateExitCode / gateDurationMs / gateTargetAgentIds', () => {
  const g = graph(
    [
      node('host:external', 'external_host'),
      node('ag-review', 'agent', {
        title: '审核员-Ava',
        phase: 'review',
        status: 'failed',
        reviewVerdict: 'reject',
        reviewReason: '缺少边界测试用例，需补充后重审',
      }),
      node('gate-fail', 'gate', {
        status: 'completed',
        gatePassed: false,
        gateOutputTail: 'FAIL tests/v130.test.ts\nAssertionError: expected 1 to equal 2',
        gateCommand: 'npm test',
        gateExitCode: 1,
        gateDurationMs: 2345,
        gateTargetAgentIds: ['ag-review', 'ag-other'],
      }),
      node('gate-pass', 'gate', {
        status: 'completed',
        gatePassed: true,
        gateOutputTail: '',
        gateCommand: 'npm run build',
        gateExitCode: 0,
        gateDurationMs: 0,
        gateTargetAgentIds: [],
      }),
      node('gate-legacy', 'gate', {
        status: 'completed',
        gatePassed: false,
        meta: {
          command: 'node -v',
          exitCode: 2,
          durationMs: 321,
          outputTail: 'legacy tail output',
        },
      }),
    ],
    [
      edge('host:external', 'ag-review', 'dispatch', '派发'),
      edge('ag-review', 'gate-fail', 'gate', '进入 0-Token 门禁'),
    ],
  );

  const layout = computeDagLayout(g, { density: 'standard' });

  const review = layout.nodeById['ag-review']!;
  assert.equal(review.reviewVerdict, 'reject');
  assert.equal(review.reviewReason, '缺少边界测试用例，需补充后重审');
  assert.equal(review.gateCommand, undefined, 'agent 节点不得凭空透传门禁字段');

  const gateFail = layout.nodeById['gate-fail']!;
  assert.equal(gateFail.gateOutputTail, 'FAIL tests/v130.test.ts\nAssertionError: expected 1 to equal 2');
  assert.equal(gateFail.gateCommand, 'npm test');
  assert.equal(gateFail.gateExitCode, 1);
  assert.equal(gateFail.gateDurationMs, 2345);
  assert.deepEqual(gateFail.gateTargetAgentIds, ['ag-review', 'ag-other']);
  assert.equal(gateFail.gatePassed, false);

  const gatePass = layout.nodeById['gate-pass']!;
  assert.equal(gatePass.gateExitCode, 0, 'exitCode=0 必须保留为数字 0 而不是 undefined');
  assert.equal(gatePass.gateDurationMs, 0, 'durationMs=0 必须保留为数字 0');
  assert.equal(gatePass.gateOutputTail, undefined, '空输出字符串不透传');
  assert.deepEqual(gatePass.gateTargetAgentIds, []);

  // 老数据兜底：DagNode.meta 上的 command / exitCode / durationMs / outputTail 由布局层回填
  const legacyGate = layout.nodeById['gate-legacy']!;
  assert.equal(legacyGate.gateCommand, 'node -v');
  assert.equal(legacyGate.gateExitCode, 2);
  assert.equal(legacyGate.gateDurationMs, 321);
  assert.equal(legacyGate.gateOutputTail, 'legacy tail output');

  const host = layout.nodeById['host:external']!;
  assert.equal(host.reviewReason, undefined);
  assert.equal(host.gateOutputTail, undefined);
  assert.equal(host.gateCommand, undefined);
  assert.equal(host.gateExitCode, undefined);
  assert.equal(host.gateDurationMs, undefined);
  assert.equal(host.gateTargetAgentIds, undefined);

  assertNoOverlap(layout);
});

/* ------------------ 测试 3：同名门禁历次聚合 + 重试链 Tab 数据提取 ------------------ */

test('3a. groupGateAttempts 按 name / command 聚合历次门禁记录，按时间升序并标注通过 / 失败', () => {
  const pipeline = makePipeline({
    gates: [
      makeGate({
        id: 'g-2',
        name: '单测门禁',
        command: 'npm test',
        passed: true,
        exitCode: 0,
        durationMs: 900,
        outputTail: 'PASS all tests (完整输出)',
        ts: '2026-12-27T02:00:00.000Z',
        targetAgentIds: ['ag-1'],
      }),
      makeGate({
        id: 'g-1',
        name: '单测门禁',
        command: 'npm test',
        passed: false,
        exitCode: 1,
        durationMs: 1200,
        outputTail: 'FAIL tests/a.test.ts: expected 1 to equal 2',
        ts: '2026-12-27T01:00:00.000Z',
      }),
      makeGate({
        id: 'g-3',
        name: '构建门禁',
        command: 'npm run build',
        passed: true,
        exitCode: 0,
        durationMs: 500,
        outputTail: 'build ok',
        ts: '2026-12-27T03:00:00.000Z',
      }),
    ],
    // 故意乱序写入 gateHistory，且 history 里只有 outputSnippet（完整输出应从 gates 回填）
    gateHistory: [
      {
        id: 'g-2',
        command: 'npm test',
        passed: true,
        exitCode: 0,
        durationMs: 900,
        outputSnippet: 'PASS all tests',
        ts: '2026-12-27T02:00:00.000Z',
      },
      {
        id: 'g-1',
        command: 'npm test',
        passed: false,
        exitCode: 1,
        durationMs: 1200,
        outputSnippet: 'FAIL tests/a.test.ts: ex...',
        ts: '2026-12-27T01:00:00.000Z',
      },
      {
        id: 'g-3',
        command: 'npm run build',
        passed: true,
        exitCode: 0,
        durationMs: 500,
        outputSnippet: 'build ok',
        ts: '2026-12-27T03:00:00.000Z',
      },
    ],
  });

  const attempts = groupGateAttempts(pipeline, {
    name: '单测门禁',
    command: 'npm test',
  });
  assert.equal(attempts.length, 2, '同名门禁 / 同 command 的 2 次执行应聚合为一组');
  assert.deepEqual(
    attempts.map((a) => a.label),
    ['第 1 次 (失败)', '第 2 次 (通过)'],
  );
  assert.deepEqual(
    attempts.map((a) => a.statusLabel),
    ['失败', '通过'],
  );
  assert.deepEqual(
    attempts.map((a) => a.passed),
    [false, true],
  );
  assert.deepEqual(
    attempts.map((a) => a.index),
    [1, 2],
  );
  // 按时间升序（即便 gateHistory 乱序）
  assert.equal(attempts[0]!.ts, '2026-12-27T01:00:00.000Z');
  assert.equal(attempts[1]!.ts, '2026-12-27T02:00:00.000Z');
  // 完整失败输出从 pipeline.gates.outputTail 回填，而不是截断的 outputSnippet
  assert.equal(
    attempts[0]!.outputTail,
    'FAIL tests/a.test.ts: expected 1 to equal 2',
  );
  assert.equal(attempts[0]!.exitCode, 1);
  assert.equal(attempts[0]!.durationMs, 1200);
  assert.equal(attempts[1]!.exitCode, 0);
  assert.equal(attempts[1]!.durationMs, 900);
  assert.deepEqual(attempts[1]!.targetAgentIds, ['ag-1']);

  // 仅按 command 字符串查询也能准确聚合
  const byCommand = groupGateAttempts(pipeline, 'npm test');
  assert.equal(byCommand.length, 2);
  assert.deepEqual(
    byCommand.map((a) => a.label),
    ['第 1 次 (失败)', '第 2 次 (通过)'],
  );

  // 其他 command 的同名/异名门禁不混入
  const buildAttempts = groupGateAttempts(pipeline, { command: 'npm run build' });
  assert.equal(buildAttempts.length, 1);
  assert.equal(buildAttempts[0]!.label, '第 1 次 (通过)');
  assert.equal(buildAttempts[0]!.name, '构建门禁');

  // 老流水线（没有 gateHistory，仅 gates）也能回退聚合
  const legacyPipeline = makePipeline({
    gates: [
      makeGate({
        id: 'old-1',
        name: '老门禁',
        command: 'npm test',
        passed: false,
        exitCode: 1,
        outputTail: 'old fail',
        ts: '2026-12-26T01:00:00.000Z',
      }),
      makeGate({
        id: 'old-2',
        name: '老门禁',
        command: 'npm test',
        passed: true,
        outputTail: 'old pass',
        ts: '2026-12-26T02:00:00.000Z',
      }),
    ],
  });
  const legacyAttempts = groupGateAttempts(legacyPipeline, {
    name: '老门禁',
    command: 'npm test',
  });
  assert.equal(legacyAttempts.length, 2);
  assert.deepEqual(
    legacyAttempts.map((a) => a.label),
    ['第 1 次 (失败)', '第 2 次 (通过)'],
  );
  // 空 pipeline 安全返回空数组
  assert.deepEqual(groupGateAttempts(null, 'npm test'), []);
});

test('3b. collectRetryAttempts 按 attempt / 时间升序聚合重试链并标注每次执行结果', () => {
  const agents: AgentV130[] = [
    makeAgent({
      id: 'ag-2',
      pipelineId: 'pf-1',
      rootAgentId: 'ag-1',
      attempt: 2,
      status: 'completed',
      userPrompt: '第二次尝试的输入',
      summary: '第二次执行结束结论',
      createdAt: '2026-12-27T02:00:00.000Z',
    }),
    makeAgent({
      id: 'ag-1',
      pipelineId: 'pf-1',
      rootAgentId: 'ag-1',
      attempt: 1,
      status: 'failed',
      userPrompt: '第一次尝试的输入',
      error: '工具轮次达到上限',
      createdAt: '2026-12-27T01:00:00.000Z',
    }),
    makeAgent({
      id: 'ag-other',
      pipelineId: 'pf-1',
      rootAgentId: 'ag-other',
      attempt: 1,
      status: 'completed',
      userPrompt: '独立任务',
      createdAt: '2026-12-27T01:30:00.000Z',
    }),
    makeAgent({
      id: 'ag-foreign',
      pipelineId: 'pf-2',
      rootAgentId: 'ag-1',
      attempt: 3,
      status: 'completed',
      createdAt: '2026-12-27T03:00:00.000Z',
    }),
  ];

  const tabs = collectRetryAttempts(agents, 'ag-2');
  assert.equal(tabs.length, 2, '只聚合同一流水线内同 rootAgentId 的 2 个节点');
  assert.deepEqual(
    tabs.map((t) => t.id),
    ['ag-1', 'ag-2'],
    '按 attempt 升序排列',
  );
  assert.deepEqual(
    tabs.map((t) => t.label),
    ['第 1 次 (执行失败)', '第 2 次 (执行结束)'],
  );
  assert.deepEqual(
    tabs.map((t) => t.status),
    ['failed', 'completed'],
  );
  assert.equal(tabs[0]!.userPrompt, '第一次尝试的输入');
  assert.equal(tabs[0]!.error, '工具轮次达到上限');
  assert.equal(tabs[1]!.userPrompt, '第二次尝试的输入');
  assert.equal(tabs[1]!.summary, '第二次执行结束结论');
  assert.deepEqual(
    tabs.map((t) => t.index),
    [1, 2],
  );
  assert.deepEqual(
    tabs.map((t) => t.attempt),
    [1, 2],
  );

  // 不在重试链 / 不存在 / 空列表时返回空数组（不渲染分 Tab）
  assert.deepEqual(collectRetryAttempts(agents, 'ag-other'), []);
  assert.deepEqual(collectRetryAttempts(agents, 'missing-id'), []);
  assert.deepEqual(collectRetryAttempts([], 'ag-1'), []);
  assert.deepEqual(collectRetryAttempts(null, 'ag-1'), []);
});

test('3c. deriveReviewReason 优先显式原因，缺省从 summary 首条 P0/P1 或结论句安全截断提取', () => {
  assert.equal(
    deriveReviewReason({
      reviewReason: '缺少回归测试，需补齐后重审',
      summary: '审核打回\nP0: 其他问题',
      reviewVerdict: 'reject',
    }),
    '缺少回归测试，需补齐后重审',
  );
  assert.equal(
    deriveReviewReason({
      reviewVerdict: 'reject',
      summary: '构建检查通过\nP1: 缺少边界单测，存在回归风险\n其余细节略',
    }),
    'P1: 缺少边界单测，存在回归风险',
  );
  assert.equal(
    deriveReviewReason({
      reviewVerdict: 'pass',
      summary: '实现符合需求且接口向后兼容\n附加说明',
    }),
    '实现符合需求且接口向后兼容',
  );
  const longLine = 'A'.repeat(160);
  const truncated = deriveReviewReason({ reviewReason: longLine }, 20);
  assert.equal(truncated, `${'A'.repeat(20)}…`);
  assert.equal(deriveReviewReason(null), '');
  assert.equal(deriveReviewReason({ summary: '' }), '');
});
