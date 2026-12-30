import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { buildPipelineDag } from '../src/core/dag.js';
import { DEFAULT_PROFILES } from '../src/core/defaults.js';
import { PipelineEvaluator } from '../src/core/evaluator.js';
import type {
  AgentRunRecord,
  BossSessionState,
  GateCheckResult,
  PipelineRecord,
} from '../src/shared/types.js';
import { inferGateKind } from '../src/shared/types.js';

/* ------------------ 公共测试辅助 ------------------ */

function makeAgent(
  overrides: Partial<AgentRunRecord> & { id: string; pipelineId: string },
): AgentRunRecord {
  const iso = '2026-12-30T10:00:00.000Z';
  const base: AgentRunRecord = {
    id: overrides.id,
    pipelineId: overrides.pipelineId,
    phase: 'implement',
    roleId: 'executor-deepseek',
    roleLabel: 'Reasonix CLI · deepseek-flash（执行）',
    archetype: 'executor',
    adapter: 'reasonix',
    executionMode: 'local',
    model: 'deepseek-flash',
    costTier: 'cheap',
    permissionMode: 'accept-edits',
    cwd: os.tmpdir(),
    workspaceMode: 'shared',
    status: 'completed',
    userPrompt: '测试任务',
    compiledPrompt: '测试任务',
    injectedSkills: [],
    injectedMcpHints: [],
    createdAt: iso,
    updatedAt: iso,
    finishedAt: iso,
    metrics: { inputTokens: 100, outputTokens: 20, steps: 1 },
  };
  return { ...base, ...overrides } as AgentRunRecord;
}

function makeGate(
  overrides: Partial<GateCheckResult> & { id: string },
): GateCheckResult {
  const base: GateCheckResult = {
    id: overrides.id,
    name: '门禁',
    command: 'npm test',
    kind: 'regression',
    passed: true,
    exitCode: 0,
    durationMs: 100,
    outputTail: 'ok',
    ts: '2026-12-30T10:00:00.000Z',
  };
  return { ...base, ...overrides };
}

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const iso = '2026-12-30T10:00:00.000Z';
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v2.2.1 直派两层 DAG 与审校 P2 收口测试流水线',
    cwd: os.tmpdir(),
    hostKind: 'antigravity',
    profileId: 'ratio-10',
    status: 'completed',
    createdAt: iso,
    updatedAt: iso,
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 120, outputTokens: 30, steps: 1 },
  };
  return { ...base, ...overrides } as PipelineRecord;
}

/* ------------------ 测试 1：外部主直派两层图不生成 boss:internal 占位节点 ------------------ */

test('1. 外部主直派两层图：未激活内部主时 buildPipelineDag 不含 boss:internal，顶层子 Agent 与门禁直接由 host:external 连出', () => {
  const pipeline = makePipeline({
    id: 'pf-v221-direct',
    gates: [
      makeGate({
        id: 'g-v221-direct',
        name: '构建检查',
        command: 'npm run build',
        kind: 'build',
        passed: true,
      }),
    ],
  });
  const worker = makeAgent({
    id: 'ag-v221-worker',
    pipelineId: pipeline.id,
    phase: 'implement',
    taskPattern: 'assign',
    status: 'completed',
  });
  const racerA = makeAgent({
    id: 'ag-v221-race-a',
    pipelineId: pipeline.id,
    phase: 'implement',
    taskPattern: 'race',
    taskGroup: 'race-v221',
    status: 'completed',
  });
  const racerB = makeAgent({
    id: 'ag-v221-race-b',
    pipelineId: pipeline.id,
    phase: 'implement',
    taskPattern: 'race',
    taskGroup: 'race-v221',
    status: 'completed',
  });

  const dag = buildPipelineDag(pipeline, [worker, racerA, racerB]);

  assert.equal(
    dag.nodes.some((n) => n.id === 'boss:internal'),
    false,
    '未激活内部主 Agent 时绝不生成 boss:internal 节点',
  );
  assert.equal(
    dag.nodes.some((n) => n.kind === 'internal_boss'),
    false,
    '两层直派图不含任何 internal_boss 节点',
  );
  assert.ok(
    !dag.nodes.some((n) => n.subtitle === '0 Token · 待激活'),
    '不得出现「0 Token · 待激活」占位卡',
  );
  assert.ok(
    !dag.edges.some(
      (e) => e.from === 'boss:internal' || e.to === 'boss:internal',
    ),
    '两层直派图不得出现指向 / 来自 boss:internal 的边',
  );
  assert.equal(
    dag.nodes.filter((n) => n.kind === 'external_host').length,
    1,
    'external_host 固定 1 个',
  );

  const workerEdge = dag.edges.find(
    (e) => e.from === 'host:external' && e.to === worker.id,
  );
  assert.ok(workerEdge, '顶层无显式父节点的子 Agent 应由 host:external 直接连出');
  assert.equal(workerEdge!.kind, 'dispatch');
  assert.equal(workerEdge!.canonicalKind, 'assign');
  assert.equal(workerEdge!.label, '分工');

  for (const racer of [racerA, racerB]) {
    const raceEdge = dag.edges.find(
      (e) => e.from === 'host:external' && e.to === racer.id,
    );
    assert.ok(raceEdge, `赛马节点 ${racer.id} 应由 host:external 直接连出`);
    assert.equal(raceEdge!.kind, 'parallel');
    assert.equal(raceEdge!.canonicalKind, 'race');
    assert.equal(raceEdge!.label, '赛马');
  }

  const gateEdges = dag.edges.filter((e) => e.to === 'gate:g-v221-direct');
  assert.equal(gateEdges.length, 1, '直接触发的门禁应有一条入边');
  assert.equal(gateEdges[0].from, 'host:external');
  assert.equal(gateEdges[0].kind, 'gate');
  assert.equal(gateEdges[0].canonicalKind, 'assign');
  assert.equal(gateEdges[0].label, '验证');
});

/* ------------------ 测试 2：激活 Boss 后三层图含 boss:internal（项目经理-Max） ------------------ */

test('2. 激活内部主（真实 bossAgent 或 bossState.messages.length > 0）时生成三层图 host:external → boss:internal（项目经理-Max）→ 子 Agent；bossState 仅空壳未激活仍为两层', () => {
  // 场景 A：存在真实 bossAgent（未指定 displayName，应回退默认拟人名 项目经理-Max）
  const pipelineA = makePipeline({ id: 'pf-v221-three-a' });
  const bossAgent = makeAgent({
    id: 'ag-v221-boss',
    pipelineId: pipelineA.id,
    phase: 'plan',
    roleId: 'reviewer-deepseek',
    roleLabel: '内部主 Agent（项目经理）',
    archetype: 'reviewer',
    status: 'completed',
    isInternalBoss: true,
  });
  const workerA = makeAgent({
    id: 'ag-v221-three-worker-a',
    pipelineId: pipelineA.id,
    phase: 'implement',
    status: 'completed',
  });
  const dagA = buildPipelineDag(pipelineA, [bossAgent, workerA]);
  const bossNodeA = dagA.nodes.find((n) => n.id === 'boss:internal');
  assert.ok(bossNodeA, '真实 bossAgent 存在时应生成 boss:internal 节点');
  assert.equal(bossNodeA!.kind, 'internal_boss');
  assert.equal(bossNodeA!.displayName, '项目经理-Max');
  assert.equal(bossNodeA!.title, '项目经理-Max');
  assert.equal(bossNodeA!.isVirtual, false, '激活真实 Boss 后不再是虚拟占位节点');
  const delegateA = dagA.edges.find(
    (e) => e.from === 'host:external' && e.to === 'boss:internal',
  );
  assert.ok(delegateA, '三层模式必须存在 host:external → boss:internal 委派主干边');
  assert.equal(delegateA!.canonicalKind, 'delegate');
  assert.equal(delegateA!.label, '委派');
  const workerInboundA = dagA.edges.filter((e) => e.to === workerA.id);
  assert.equal(workerInboundA.length, 1);
  assert.equal(
    workerInboundA[0].from,
    'boss:internal',
    '三层模式无显式父节点的子 Agent 应由 boss:internal 分工连出',
  );
  assert.equal(workerInboundA[0].canonicalKind, 'assign');
  assert.equal(workerInboundA[0].label, '分工');

  // 场景 B：无 bossAgent，但 bossState 中有真实对话消息（messages.length > 0）→ 三层
  const bossState: BossSessionState = {
    pipelineId: 'pf-v221-three-b',
    roleId: 'reviewer-deepseek',
    model: 'deepseek-flash',
    status: 'running_loop',
    updatedAt: '2026-12-30T10:05:00.000Z',
    messages: [
      {
        id: 'msg-v221-1',
        from: 'human',
        text: '请拆解任务并调度子 Agent',
        ts: '2026-12-30T10:00:30.000Z',
      },
    ],
  };
  const pipelineB = makePipeline({ id: 'pf-v221-three-b' });
  const workerB = makeAgent({
    id: 'ag-v221-three-worker-b',
    pipelineId: pipelineB.id,
    phase: 'implement',
    status: 'completed',
  });
  const dagB = buildPipelineDag(pipelineB, [workerB], bossState);
  const bossNodeB = dagB.nodes.find((n) => n.id === 'boss:internal');
  assert.ok(bossNodeB, 'bossState 有真实对话消息时应生成 boss:internal 节点');
  assert.equal(bossNodeB!.kind, 'internal_boss');
  assert.equal(bossNodeB!.displayName, '项目经理-Max');
  assert.equal(bossNodeB!.title, '项目经理-Max');
  assert.ok(
    dagB.edges.some(
      (e) =>
        e.from === 'host:external' &&
        e.to === 'boss:internal' &&
        e.canonicalKind === 'delegate',
    ),
    'bossState 激活后同样应存在 host:external → boss:internal 委派边',
  );
  assert.ok(
    dagB.edges.some(
      (e) =>
        e.from === 'boss:internal' &&
        e.to === workerB.id &&
        e.canonicalKind === 'assign',
    ),
    'bossState 激活后子 Agent 应由 boss:internal 分工连出',
  );

  // 场景 C：bossState 存在但 messages 为空且无 bossAgent → 仍为两层，不生成占位节点
  const emptyBossState: BossSessionState = {
    pipelineId: 'pf-v221-three-c',
    roleId: 'reviewer-deepseek',
    model: 'deepseek-flash',
    status: 'idle',
    updatedAt: '2026-12-30T10:05:00.000Z',
    messages: [],
  };
  const pipelineC = makePipeline({ id: 'pf-v221-three-c' });
  const workerC = makeAgent({
    id: 'ag-v221-three-worker-c',
    pipelineId: pipelineC.id,
    phase: 'implement',
    status: 'completed',
  });
  const dagC = buildPipelineDag(pipelineC, [workerC], emptyBossState);
  assert.equal(
    dagC.nodes.some((n) => n.id === 'boss:internal'),
    false,
    'bossState 无消息且无真实 Boss Agent 时不应生成 boss:internal 占位节点',
  );
  assert.ok(
    dagC.edges.some(
      (e) =>
        e.from === 'host:external' &&
        e.to === workerC.id &&
        e.canonicalKind === 'assign',
    ),
    '未激活场景遵循两层直派：子 Agent 直接由 host:external 连出',
  );
});

/* ------------------ 测试 3：evaluator 0 门禁精准告警 + functional 通过恢复满分 ------------------ */

test('3. evaluator 防伪门禁：代码有改动 + 0 门禁返回精准「尚未执行任何验证门禁」告警；补充 functional 门禁通过后恢复满分', () => {
  const evaluator = new PipelineEvaluator();
  const pipeline = makePipeline({ id: 'pf-v221-eval-zero-gates' });
  const implementAgent = makeAgent({
    id: 'ag-v221-eval-impl',
    pipelineId: pipeline.id,
    phase: 'implement',
    status: 'completed',
  });

  const zeroGateReport = evaluator.evaluate({
    pipeline,
    agents: [implementAgent],
    spans: [],
  });
  const zeroGateCheck = zeroGateReport.checks.find(
    (c) => c.ruleId === 'gate_verification_depth',
  );
  assert.ok(zeroGateCheck, '应存在 gate_verification_depth 检查项');
  assert.equal(
    zeroGateCheck!.score,
    zeroGateCheck!.maxScore - 15,
    '有代码改动但 0 门禁应扣 15 分',
  );
  assert.equal(zeroGateCheck!.severity, 'warn');
  assert.equal(
    zeroGateCheck!.detail,
    '存在代码改动但尚未执行任何验证门禁（请补充历史回归或功能验收）',
  );
  assert.ok(
    zeroGateReport.alerts.some((a) =>
      a.includes('存在代码改动但尚未执行任何验证门禁'),
    ),
    '测评告警应精准指出尚未执行任何验证门禁',
  );
  assert.ok(
    !zeroGateReport.alerts.some((a) => a.includes('仅通过构建/基础检查')),
    '0 门禁场景不应误用「仅通过构建/基础检查」文案',
  );

  // 补充 functional 门禁通过 → 检查项恢复满分、告警消失
  const functionalPipeline = makePipeline({
    id: 'pf-v221-eval-functional',
    gates: [
      makeGate({
        id: 'g-v221-functional',
        name: '实机验收',
        command: 'npx playwright test',
        kind: 'functional',
        passed: true,
      }),
    ],
  });
  const functionalReport = evaluator.evaluate({
    pipeline: functionalPipeline,
    agents: [implementAgent],
    spans: [],
  });
  const functionalCheck = functionalReport.checks.find(
    (c) => c.ruleId === 'gate_verification_depth',
  );
  assert.ok(functionalCheck, '应存在 gate_verification_depth 检查项');
  assert.equal(
    functionalCheck!.score,
    functionalCheck!.maxScore,
    '补充 functional 门禁通过后应恢复满分',
  );
  assert.equal(functionalCheck!.severity, 'ok');
  assert.ok(
    functionalCheck!.detail.includes('已通过历史回归/功能验收门禁'),
    `恢复满分文案应说明已通过验收门禁，实际：${functionalCheck!.detail}`,
  );
  assert.ok(
    !functionalReport.alerts.some((a) => a.includes('尚未执行任何验证门禁')),
    'functional 通过后不应再出现「尚未执行任何验证门禁」告警',
  );
});

/* ------------------ 测试 4：门禁分层映射回归 ------------------ */

test('4. 门禁分层映射：git status → check、mvn compile / npm run build → build、npm test → regression、playwright → functional', () => {
  assert.equal(inferGateKind('Git 状态', 'git status'), 'check');
  assert.equal(inferGateKind('Maven 编译', 'mvn compile'), 'build');
  assert.equal(inferGateKind('构建检查', 'npm run build'), 'build');
  assert.equal(inferGateKind('单元测试', 'npm test'), 'regression');
  assert.equal(inferGateKind('浏览器测试', 'npx playwright test'), 'functional');
});

/* ------------------ 测试 5：档位 description 中立化 ------------------ */

test('5. 档位 description 中立化：ratio-1 / ratio-10 不再硬编码 Reasonix DeepSeek，统一为「下沉低成本子 Agent」', () => {
  const ratio1 = DEFAULT_PROFILES.find((p) => p.id === 'ratio-1');
  const ratio10 = DEFAULT_PROFILES.find((p) => p.id === 'ratio-10');
  assert.ok(ratio1 && ratio10);
  assert.ok(
    ratio1!.description.includes('全链路下沉低成本子 Agent'),
    `ratio-1 描述应中立化为「全链路下沉低成本子 Agent」，实际：${ratio1!.description}`,
  );
  assert.ok(
    ratio10!.description.includes('全部下沉低成本子 Agent'),
    `ratio-10 描述应中立化为「全部下沉低成本子 Agent」，实际：${ratio10!.description}`,
  );
  assert.ok(
    !ratio1!.description.includes('Reasonix DeepSeek'),
    'ratio-1 描述不得硬编码 Reasonix DeepSeek',
  );
  assert.ok(
    !ratio10!.description.includes('Reasonix DeepSeek'),
    'ratio-10 描述不得硬编码 Reasonix DeepSeek',
  );
});
