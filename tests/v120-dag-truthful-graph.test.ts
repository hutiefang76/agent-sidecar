import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunRequest,
  type WorkerRunResult,
} from '../src/adapters/registry.js';
import { buildPipelineDag } from '../src/core/dag.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import type {
  AgentRunRecord,
  DagNodeKind,
  PipelineRecord,
  UsageMetrics,
} from '../src/shared/types.js';
import { normalizeEdgeKind } from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';

/* ------------------ 公共测试辅助 ------------------ */

const FIXED_NODE_KINDS: readonly DagNodeKind[] = [
  'external_host',
  'internal_boss',
  'agent',
  'gate',
];

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

interface ScriptStep {
  exitCode: number;
  sessionId?: string;
  onSession?: string;
  summary?: string;
  error?: string;
  metrics?: Partial<UsageMetrics>;
}

type ScriptHandler = (req: WorkerRunRequest, index: number) => ScriptStep;

/** 可编排多轮行为的本地 Mock 适配器 */
function makeScriptedAdapter(
  id: string,
  script: ScriptHandler[],
  calls: Array<{ prompt: string; resumeSessionId?: string }>,
): WorkerAdapter {
  let index = 0;
  return {
    id,
    displayName: `Scripted ${id}`,
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: false,
      metrics: true,
      thinking: false,
    },
    run(req, callbacks) {
      calls.push({ prompt: req.prompt, resumeSessionId: req.resumeSessionId });
      const stepAt = Math.min(index, script.length - 1);
      index += 1;
      const plan = script[stepAt](req, stepAt);
      if (plan.onSession) callbacks.onSessionId(plan.onSession);
      if (plan.metrics) callbacks.onMetrics(plan.metrics);
      const result: WorkerRunResult = {
        exitCode: plan.exitCode,
        ...((plan.sessionId ?? plan.onSession)
          ? { sessionId: plan.sessionId ?? plan.onSession }
          : {}),
        ...(plan.summary !== undefined ? { summary: plan.summary } : {}),
        ...(plan.error !== undefined ? { error: plan.error } : {}),
      };
      return { promise: Promise.resolve(result), abort() {} };
    },
  };
}

function makeAgent(
  overrides: Partial<AgentRunRecord> & { id: string; pipelineId: string },
): AgentRunRecord {
  const iso = '2026-12-27T10:00:00.000Z';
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

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const iso = '2026-12-27T10:00:00.000Z';
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v1.2.0 DAG 真实关系单测流水线',
    cwd: os.tmpdir(),
    hostKind: 'codex',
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

function assertOnlyFixedKinds(nodes: Array<{ kind: string }>, label: string): void {
  for (const node of nodes) {
    assert.ok(
      (FIXED_NODE_KINDS as readonly string[]).includes(node.kind),
      `${label}: 节点类型必须严格属于固定 4 类，实际=${node.kind}`,
    );
  }
}

/* ------------------ 测试 1：版本号统一 2.2.0 ------------------ */

test('1. APP_VERSION === 2.2.0 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.2.0');
  assert.equal(pkg.version, '2.2.0');
  assert.equal(plugin.version, '2.2.0');
});

/* ------------------ 测试 2：固定 4 类节点 + 恒存 internal_boss 虚拟中枢 ------------------ */

test('2. 固定 4 类节点：0 子 Agent、无 Boss 的流水线仍固定有 external_host + 虚拟 internal_boss（isVirtual/tokens=0）与主干分工边', () => {
  // 场景 A：0 个子 Agent、无 Boss
  const emptyPipeline = makePipeline({
    id: 'pf-v120-empty',
    hostKind: 'codex',
    status: 'active',
  });
  const emptyDag = buildPipelineDag(emptyPipeline, []);
  assertOnlyFixedKinds(emptyDag.nodes, '空流水线');
  const hostNodes = emptyDag.nodes.filter((n) => n.kind === 'external_host');
  assert.equal(hostNodes.length, 1, 'external_host 固定 1 个');
  assert.equal(hostNodes[0].id, 'host:external');
  assert.equal(hostNodes[0].isVirtual, true);
  assert.equal(hostNodes[0].canonicalStatus, 'pending');
  const bossNodes = emptyDag.nodes.filter((n) => n.kind === 'internal_boss');
  assert.equal(bossNodes.length, 1, 'internal_boss 固定 1 个（始终存在）');
  assert.equal(bossNodes[0].id, 'boss:internal');
  assert.equal(bossNodes[0].isVirtual, true, '未启用真实 Boss 时为待激活内部主 Agent');
  assert.equal(bossNodes[0].tokens, 0, '待激活内部主 Agent 0 Token');
  assert.equal(bossNodes[0].displayName, '项目经理-Max');
  assert.equal(bossNodes[0].title, '项目经理-Max');
  assert.equal(bossNodes[0].subtitle, '0 Token · 待激活');
  assert.equal(bossNodes[0].allowHumanChat, true, '允许详情页发消息一键激活');
  assert.equal(bossNodes[0].canonicalStatus, 'pending');
  const trunk = emptyDag.edges.find(
    (e) => e.from === 'host:external' && e.to === 'boss:internal',
  );
  assert.ok(trunk, '固定存在 external_host → internal_boss 边');
  assert.equal(trunk?.canonicalKind, 'delegate');
  assert.equal(trunk?.label, '委派');
  assert.equal(normalizeEdgeKind('delegate'), 'delegate');
  assert.equal(normalizeEdgeKind('委派'), 'delegate');

  // 场景 B：含子 Agent、门禁与失败上报的流水线，节点类型同样严格只属于固定 4 类
  const busyPipeline = makePipeline({
    id: 'pf-v120-busy',
    status: 'failed',
    gates: [
      {
        id: 'gate-busy-1',
        name: '编译',
        command: 'exit 0',
        passed: true,
        exitCode: 0,
        durationMs: 5,
        outputTail: 'ok',
        ts: '2026-12-27T10:00:05.000Z',
      },
    ],
    pendingHostReport: {
      nodeId: 'ag-busy-1',
      agentId: 'ag-busy-1',
      reason: '重试耗尽',
      ts: '2026-12-27T10:00:10.000Z',
    },
  });
  const busyAgent = makeAgent({
    id: 'ag-busy-1',
    pipelineId: busyPipeline.id,
    status: 'failed',
    reportedTo: 'external_host',
  });
  const busyDag = buildPipelineDag(busyPipeline, [busyAgent]);
  assertOnlyFixedKinds(busyDag.nodes, '含子 Agent 流水线');
  assert.equal(
    busyDag.nodes.filter((n) => n.kind === 'external_host').length,
    1,
  );
  assert.equal(
    busyDag.nodes.filter((n) => n.kind === 'internal_boss').length,
    1,
  );
  const busyKinds = busyDag.nodes.map((n) => n.kind as string);
  assert.ok(!busyKinds.includes('report_host'));
  assert.ok(!busyKinds.includes('report_boss'));
  assert.ok(!busyKinds.includes('completed'));
});

/* ------------------ 测试 3：零猜测（绝不按时间窗口猜测连线） ------------------ */

test('3. 零猜测：5 秒内连续创建 2 个无 parentAgentIds/无 taskGroup 的 Agent 互不连边，均从 internal_boss 分工连出；后续无显式父节点的 review/repair 也不按时间猜挂', () => {
  const t0 = Date.parse('2026-12-27T10:00:00.000Z');
  const at = (offsetMs: number): string => new Date(t0 + offsetMs).toISOString();
  const pipeline = makePipeline({
    id: 'pf-v120-zero-guess',
    status: 'active',
  });

  const a1 = makeAgent({
    id: 'ag-z1',
    pipelineId: pipeline.id,
    phase: 'implement',
    status: 'completed',
    createdAt: at(0),
    updatedAt: at(1000),
    finishedAt: at(1000),
  });
  // 与 a1 间隔 2s（< 5 秒窗口），同阶段、无 parentAgentIds、无 taskGroup
  const a2 = makeAgent({
    id: 'ag-z2',
    pipelineId: pipeline.id,
    phase: 'implement',
    status: 'running',
    createdAt: at(2000),
    updatedAt: at(3000),
  });
  // 后续无 parentAgentIds 的 review / repair Agent（紧接着创建）
  const reviewer = makeAgent({
    id: 'ag-z3',
    pipelineId: pipeline.id,
    phase: 'review',
    roleId: 'reviewer-deepseek',
    roleLabel: 'Reasonix CLI · deepseek-flash（审核）',
    archetype: 'reviewer',
    status: 'completed',
    createdAt: at(3500),
    updatedAt: at(4000),
    finishedAt: at(4000),
  });
  const repairer = makeAgent({
    id: 'ag-z4',
    pipelineId: pipeline.id,
    phase: 'repair',
    status: 'completed',
    createdAt: at(4200),
    updatedAt: at(4500),
    finishedAt: at(4500),
  });

  const dag = buildPipelineDag(pipeline, [a1, a2, reviewer, repairer]);
  assertOnlyFixedKinds(dag.nodes, '零猜测场景');

  for (const agent of [a1, a2, reviewer, repairer]) {
    const inbound = dag.edges.filter((e) => e.to === agent.id);
    assert.equal(inbound.length, 1, `${agent.id} 只应有一条真实入边（零猜测）`);
    assert.equal(inbound[0].from, 'boss:internal', `${agent.id} 应挂在 internal_boss 下`);
    assert.equal(inbound[0].canonicalKind, 'assign');
    assert.equal(inbound[0].label, '分工');
  }

  // 任意两节点之间绝不出现按时间窗口猜测的连线
  const ids = [a1.id, a2.id, reviewer.id, repairer.id];
  for (const from of ids) {
    for (const to of ids) {
      if (from === to) continue;
      assert.ok(
        !dag.edges.some((e) => e.from === from && e.to === to),
        `不得在 ${from} → ${to} 之间按时间猜测连线`,
      );
    }
  }

  // 虚拟 internal_boss 按子节点聚合状态：存在 running → running
  const bossNode = dag.nodes.find((n) => n.id === 'boss:internal');
  assert.equal(bossNode?.isVirtual, true);
  assert.equal(bossNode?.canonicalStatus, 'running');
});

/* ------------------ 测试 4：真实关系连线（赛马 / 审核 / 打回 / 门禁 targetAgentIds） ------------------ */

test('4. 真实关系连线：同 taskGroup → 赛马；显式 parentAgentIds + review → 审核；打回 → 打回；门禁 targetAgentIds → 验证，未声明目标挂 internal_boss（保留 assign 语义但标签为验证）', async () => {
  const pipeline = makePipeline({
    id: 'pf-v120-relations',
    status: 'completed',
  });
  const executor = makeAgent({
    id: 'ag-rel-exec',
    pipelineId: pipeline.id,
    phase: 'implement',
    taskPattern: 'assign',
    status: 'completed',
  });

  // (a) 同 taskGroup → race（赛马）
  const race1 = makeAgent({
    id: 'ag-rel-race-1',
    pipelineId: pipeline.id,
    phase: 'implement',
    taskPattern: 'race',
    taskGroup: 'race-group-v120',
    status: 'running',
  });
  const race2 = makeAgent({
    id: 'ag-rel-race-2',
    pipelineId: pipeline.id,
    phase: 'implement',
    // 未显式声明 taskPattern，仅共享非空 taskGroup 也应判为赛马
    taskGroup: 'race-group-v120',
    status: 'completed',
  });
  const raceDag = buildPipelineDag(pipeline, [race1, race2]);
  for (const agent of [race1, race2]) {
    const inbound = raceDag.edges.filter((e) => e.to === agent.id);
    assert.equal(inbound.length, 1, `${agent.id} 应只有一条赛马入边`);
    assert.equal(inbound[0].from, 'boss:internal');
    assert.equal(inbound[0].canonicalKind, 'race');
    assert.equal(inbound[0].label, '赛马');
  }

  // (b) 显式 parentAgentIds + taskPattern: 'review' → review（审核）
  const reviewer = makeAgent({
    id: 'ag-rel-reviewer',
    pipelineId: pipeline.id,
    phase: 'review',
    roleId: 'reviewer-deepseek',
    roleLabel: 'Reasonix CLI · deepseek-flash（审核）',
    archetype: 'reviewer',
    taskPattern: 'review',
    parentAgentIds: [executor.id],
    status: 'completed',
  });
  const reviewDag = buildPipelineDag(pipeline, [executor, reviewer]);
  const reviewInbound = reviewDag.edges.filter((e) => e.to === reviewer.id);
  assert.equal(reviewInbound.length, 1);
  assert.equal(reviewInbound[0].from, executor.id, '审核边必须来自显式声明的父 Agent');
  assert.equal(reviewInbound[0].canonicalKind, 'review');
  assert.equal(reviewInbound[0].label, '审核');

  // (c) 审核打回后 parentAgentIds: [reviewerId] + taskPattern: 'rework' → rework（打回）
  const rework = makeAgent({
    id: 'ag-rel-rework',
    pipelineId: pipeline.id,
    phase: 'repair',
    taskPattern: 'rework',
    parentAgentIds: [reviewer.id],
    status: 'completed',
  });
  const reworkDag = buildPipelineDag(pipeline, [executor, reviewer, rework]);
  const reworkInbound = reworkDag.edges.filter((e) => e.to === rework.id);
  assert.equal(reworkInbound.length, 1);
  assert.equal(reworkInbound[0].from, reviewer.id);
  assert.equal(reworkInbound[0].canonicalKind, 'rework');
  assert.equal(reworkInbound[0].label, '打回');

  // 未显式 taskPattern 的 repair 节点，若父节点是审核 agent 也判为打回
  const reworkByParent = makeAgent({
    id: 'ag-rel-rework-2',
    pipelineId: pipeline.id,
    phase: 'repair',
    parentAgentIds: [reviewer.id],
    status: 'completed',
  });
  const reworkDag2 = buildPipelineDag(pipeline, [executor, reviewer, reworkByParent]);
  const reworkInbound2 = reworkDag2.edges.filter((e) => e.to === reworkByParent.id);
  assert.equal(reworkInbound2.length, 1);
  assert.equal(reworkInbound2[0].from, reviewer.id);
  assert.equal(reworkInbound2[0].canonicalKind, 'rework');
  assert.equal(reworkInbound2[0].label, '打回');

  // (d) 门禁 targetAgentIds 透传落盘 + 真实连线
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v120-gate-'));
  try {
    const store = new JsonlRunStore(path.join(tmpRoot, 'data'));
    const orch = new OrchestratorService({
      store,
      adapters: new AdapterRegistry(),
      brainRoot: path.join(tmpRoot, 'brain'),
      codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
    });
    const gatePipeline = makePipeline({
      id: 'pf-v120-gate',
      cwd: tmpRoot,
      status: 'active',
    });
    store.savePipeline(gatePipeline);
    const g1 = makeAgent({ id: 'ag-gate-1', pipelineId: gatePipeline.id });
    const g2 = makeAgent({ id: 'ag-gate-2', pipelineId: gatePipeline.id });

    const gateWithTargets = await orch.runGate({
      pipelineId: gatePipeline.id,
      name: '目标门禁',
      command: 'exit 0',
      targetAgentIds: ['ag-gate-1', 'ag-gate-2'],
    });
    assert.equal(gateWithTargets.passed, true);
    assert.deepEqual(
      gateWithTargets.targetAgentIds,
      ['ag-gate-1', 'ag-gate-2'],
      'GateCheckResult.targetAgentIds 应透传落盘',
    );
    const storedAfterTargets = store.getPipeline(gatePipeline.id);
    assert.ok(storedAfterTargets);
    assert.deepEqual(
      storedAfterTargets!.gateHistory?.[0]?.targetAgentIds,
      ['ag-gate-1', 'ag-gate-2'],
      'pipeline.gateHistory 项应落盘 targetAgentIds',
    );
    const dagWithTargets = buildPipelineDag(storedAfterTargets!, [g1, g2]);
    const gateNodeId = `gate:${gateWithTargets.id}`;
    for (const targetId of ['ag-gate-1', 'ag-gate-2']) {
      const edge = dagWithTargets.edges.find(
        (e) => e.from === targetId && e.to === gateNodeId,
      );
      assert.ok(edge, `${targetId} → ${gateNodeId} 必须存在真实门禁连线`);
      assert.equal(edge?.canonicalKind, 'handoff');
      assert.equal(edge?.label, '验证');
    }
    assert.ok(
      !dagWithTargets.edges.some(
        (e) => e.from === 'boss:internal' && e.to === gateNodeId,
      ),
      '声明了 targetAgentIds 的门禁不应再挂 internal_boss',
    );
    const gateNode = dagWithTargets.nodes.find((n) => n.id === gateNodeId);
    assert.equal(gateNode?.canonicalStatus, 'completed');
    assert.equal(gateNode?.gatePassed, true);

    // 不传 targetAgentIds 的门禁：统一挂 internal_boss → gate（保留 assign 语义，标签仍为「验证」），绝不按时间猜挂到任意 Agent
    const gateNoTargets = await orch.runGate({
      pipelineId: gatePipeline.id,
      name: '无目标门禁',
      command: 'exit 0',
    });
    const storedAfterNoTargets = store.getPipeline(gatePipeline.id);
    assert.ok(storedAfterNoTargets);
    const dagNoTargets = buildPipelineDag(storedAfterNoTargets!, [g1, g2]);
    const gateNoTargetsNodeId = `gate:${gateNoTargets.id}`;
    const noTargetInbound = dagNoTargets.edges.filter(
      (e) => e.to === gateNoTargetsNodeId,
    );
    assert.equal(noTargetInbound.length, 1);
    assert.equal(noTargetInbound[0].from, 'boss:internal');
    assert.equal(noTargetInbound[0].canonicalKind, 'assign');
    assert.equal(noTargetInbound[0].label, '验证');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：结论与状态分离 + 审核结论落盘 + 失败上报回连边 ------------------ */

test('5. 结论与状态分离：VERDICT: REJECT 自动落盘 reviewVerdict=reject（进程状态仍 completed）；门禁失败 canonicalStatus=completed 且 gatePassed=false；失败上报不建假节点而是 reportedTo + report 回连边', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v120-verdict-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const store = new JsonlRunStore(dataDir);
    const calls: Array<{ prompt: string; resumeSessionId?: string }> = [];
    const adapter = makeScriptedAdapter(
      'reasonix',
      [
        () => ({
          exitCode: 0,
          summary: [
            '## 审核结论',
            '',
            'VERDICT: REJECT',
            '',
            '- P1: 缺少边界条件校验，需打回修复。',
          ].join('\n'),
          metrics: { inputTokens: 200, outputTokens: 60, steps: 2 },
        }),
      ],
      calls,
    );
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      brainRoot: path.join(tmpRoot, 'brain'),
      codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
    });

    const started = await orch.spawnAgent({
      title: 'v120 审核结论落盘测试',
      cwd: workDir,
      phase: 'review',
      roleId: 'reviewer-deepseek',
      prompt: '请审核本次改动并给出审核结论',
    });
    const pipelineId = started.pipeline.id;
    await waitFor(() => {
      const current = store.getAgent(started.agent.id);
      return current?.status === 'completed' || current?.status === 'failed';
    });

    const reviewAgent = store.getAgent(started.agent.id);
    assert.ok(reviewAgent, '审核子 Agent 记录必须存在');
    assert.equal(reviewAgent!.status, 'completed', '进程状态仍为执行结束 completed');
    assert.equal(
      reviewAgent!.reviewVerdict,
      'reject',
      'VERDICT: REJECT 必须自动落盘到 agent JSON 的 reviewVerdict',
    );

    const pipeline = store.getPipeline(pipelineId);
    assert.ok(pipeline);
    const dag = buildPipelineDag(pipeline!, store.listAgents(pipelineId));
    assertOnlyFixedKinds(dag.nodes, '审核结论场景');
    const reviewNode = dag.nodes.find((n) => n.id === reviewAgent!.id);
    assert.ok(reviewNode, '审核 Agent 应存在 DAG 节点');
    assert.equal(reviewNode!.canonicalStatus, 'completed', '进程状态与业务结论分离');
    assert.equal(reviewNode!.reviewVerdict, 'reject', '审核结论独立挂在节点上');

    // 门禁失败：进程状态 completed，失败结论由 gatePassed=false 表达
    const failedGate = await orch.runGate({
      pipelineId,
      name: '失败门禁',
      command: 'exit 1',
      targetAgentIds: [reviewAgent!.id],
    });
    assert.equal(failedGate.passed, false);
    const pipelineAfterGate = store.getPipeline(pipelineId);
    assert.ok(pipelineAfterGate);
    const dagAfterGate = buildPipelineDag(
      pipelineAfterGate!,
      store.listAgents(pipelineId),
    );
    const gateNodeId = `gate:${failedGate.id}`;
    const gateNode = dagAfterGate.nodes.find((n) => n.id === gateNodeId);
    assert.ok(gateNode, '失败门禁应生成 gate 节点');
    assert.equal(
      gateNode!.canonicalStatus,
      'completed',
      '门禁 exit=1 进程状态仍是执行结束 completed',
    );
    assert.equal(gateNode!.gatePassed, false, '失败结论由 gatePassed=false 表达');
    assert.ok(
      dagAfterGate.edges.some(
        (e) =>
          e.from === reviewAgent!.id &&
          e.to === gateNodeId &&
          e.canonicalKind === 'handoff' &&
          e.label === '验证',
      ),
      '门禁失败时 targetAgentIds 真实连线仍为验证边',
    );

    // 失败上报：不生成 report_host / report_boss 假节点，而是 reportedTo + report 回连边
    const failedAgent = makeAgent({
      id: 'ag-v120-failed',
      pipelineId: 'pf-v120-report',
      status: 'failed',
      reportedTo: 'external_host',
      error: '重试耗尽',
    });
    const reportPipeline = makePipeline({
      id: 'pf-v120-report',
      status: 'failed',
      pendingHostReport: {
        nodeId: failedAgent.id,
        agentId: failedAgent.id,
        reason: '重试耗尽，等待主 AI 决策',
        ts: '2026-12-27T10:00:10.000Z',
      },
    });
    const reportDag = buildPipelineDag(reportPipeline, [failedAgent]);
    assertOnlyFixedKinds(reportDag.nodes, '失败上报场景');
    const reportKinds = reportDag.nodes.map((n) => n.kind as string);
    assert.ok(!reportKinds.includes('report_host'), '失败上报不生成 report_host 节点');
    assert.ok(!reportKinds.includes('report_boss'), '失败上报不生成 report_boss 节点');
    const failedNode = reportDag.nodes.find((n) => n.id === failedAgent.id);
    assert.ok(failedNode, '失败 Agent 真实节点必须存在');
    assert.equal(failedNode!.reportedTo, 'external_host');
    assert.equal(failedNode!.canonicalStatus, 'failed');
    assert.ok(
      reportDag.edges.some(
        (e) =>
          e.from === failedAgent.id &&
          e.to === 'boss:internal' &&
          e.canonicalKind === 'report' &&
          e.label === '汇报',
      ),
      '失败节点应连一条 report 回连边到内部主 Agent',
    );
    assert.ok(
      reportDag.edges.some(
        (e) =>
          e.from === 'boss:internal' &&
          e.to === 'host:external' &&
          e.canonicalKind === 'report' &&
          e.label === '汇报',
      ),
      '上报外部主 AI 时应连一条 report 回连边到 host:external',
    );
    assert.equal(reportDag.pendingReportNodeId, failedAgent.id);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
