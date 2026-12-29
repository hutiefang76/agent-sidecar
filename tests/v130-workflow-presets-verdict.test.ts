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
import {
  DEFAULT_WORKFLOW_PRESETS,
  createDefaultWorkflowPresets,
} from '../src/core/defaults.js';
import type { GateRunner } from '../src/core/gates.js';
import {
  OrchestratorService,
  REVIEW_REASON_MAX_CHARS,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import type {
  AgentRunRecord,
  BossSessionState,
  GateCheckResult,
  PipelineRecord,
  UsageMetrics,
  WorkflowPreset,
} from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';

/* ------------------ 公共测试辅助 ------------------ */

const ISO = '2026-12-27T10:00:00.000Z';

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
    createdAt: ISO,
    updatedAt: ISO,
    finishedAt: ISO,
    metrics: { inputTokens: 100, outputTokens: 20, steps: 1 },
  };
  return { ...base, ...overrides } as AgentRunRecord;
}

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v1.3.0 测试流水线',
    cwd: os.tmpdir(),
    hostKind: 'codex',
    profileId: 'ratio-10',
    status: 'completed',
    createdAt: ISO,
    updatedAt: ISO,
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 120, outputTokens: 30, steps: 1 },
  };
  return { ...base, ...overrides } as PipelineRecord;
}

function makeCustomPreset(index: number): WorkflowPreset {
  return {
    id: `custom-preset-${index}`,
    name: `个人流程 ${index}`,
    description: `测试自定义流程预设 ${index}`,
    steps: [
      { id: 'plan', phase: 'plan', label: '规划', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '实现', taskPattern: 'handoff' },
      { id: 'review', phase: 'review', label: '审核', taskPattern: 'review' },
    ],
  };
}

/* ------------------ 测试 1：版本号统一 2.0.0 ------------------ */

test('1. APP_VERSION === 2.0.0 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.0.0');
  assert.equal(pkg.version, '2.0.0');
  assert.equal(plugin.version, '2.0.0');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：审核原因自动提取 + DAG reviewReason 透传 ------------------ */

test('2. 审核 Agent 输出 VERDICT: REJECT + P1 缺陷时落盘 reviewReason，DAG 节点正确透传', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v130-verdict-'));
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
      title: 'v130 审核原因提取测试',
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
    assert.equal(reviewAgent!.reviewVerdict, 'reject', 'VERDICT: REJECT 必须落盘');
    assert.ok(
      typeof reviewAgent!.reviewReason === 'string' &&
        reviewAgent!.reviewReason.trim().length > 0,
      'reviewReason 必须非空并持久化到 agent JSON',
    );
    assert.ok(
      reviewAgent!.reviewReason!.includes('缺少边界条件校验'),
      `reviewReason 应包含 P1 核心原因，实际=${reviewAgent!.reviewReason}`,
    );
    assert.ok(
      !reviewAgent!.reviewReason!.includes('##') &&
        !reviewAgent!.reviewReason!.includes('**'),
      'reviewReason 不应残留多余 Markdown 符号',
    );
    assert.ok(
      reviewAgent!.reviewReason!.length <= REVIEW_REASON_MAX_CHARS,
      `reviewReason 长度不得超过 ${REVIEW_REASON_MAX_CHARS}`,
    );

    const pipeline = store.getPipeline(pipelineId);
    assert.ok(pipeline);
    const dag = buildPipelineDag(pipeline!, store.listAgents(pipelineId));
    const reviewNode = dag.nodes.find((n) => n.id === reviewAgent!.id);
    assert.ok(reviewNode, '审核 Agent 应存在 DAG 节点');
    assert.equal(reviewNode!.reviewVerdict, 'reject');
    assert.equal(
      reviewNode!.reviewReason,
      reviewAgent!.reviewReason,
      'DAG 节点必须透传 agent.reviewReason',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：门禁失败 DagNode 透传门禁输出与元数据 ------------------ */

test('3. 门禁失败时 DagNode 透传 gateOutputTail / gateCommand / gateExitCode / gateDurationMs / gateTargetAgentIds', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v130-gate-'));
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
          summary: '实现完成',
          metrics: { inputTokens: 120, outputTokens: 30, steps: 2 },
        }),
      ],
      calls,
    );
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const gateOutput = 'src/foo.ts(12,5): error TS2322: Type mismatch\n';
    const fakeGateRunner: GateRunner = {
      async run(params) {
        const result: GateCheckResult = {
          id: 'gate-v130-fail',
          name: params.name,
          command: params.command,
          passed: false,
          exitCode: 2,
          durationMs: 123,
          outputTail: gateOutput,
          ts: new Date().toISOString(),
        };
        return result;
      },
    };
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      gateRunner: fakeGateRunner,
      brainRoot: path.join(tmpRoot, 'brain'),
      codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
    });

    const started = await orch.spawnAgent({
      title: 'v130 门禁透传测试',
      cwd: workDir,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '请实现功能并在完成后通过门禁',
    });
    const pipelineId = started.pipeline.id;
    await waitFor(() => {
      const current = store.getAgent(started.agent.id);
      return current?.status === 'completed' || current?.status === 'failed';
    });

    const gateResult = await orch.runGate({
      pipelineId,
      name: '类型检查',
      command: 'npm run typecheck',
      targetAgentIds: [started.agent.id],
    });
    assert.equal(gateResult.passed, false);

    const pipeline = store.getPipeline(pipelineId);
    assert.ok(pipeline);
    const dag = buildPipelineDag(pipeline!, store.listAgents(pipelineId));
    const gateNode = dag.nodes.find((n) => n.id === `gate:${gateResult.id}`);
    assert.ok(gateNode, '失败门禁应生成 gate 节点');
    assert.equal(gateNode!.gatePassed, false);
    assert.equal(gateNode!.gateOutputTail, gateOutput, '必须透传完整门禁输出尾日志');
    assert.equal(gateNode!.gateCommand, 'npm run typecheck');
    assert.equal(gateNode!.gateExitCode, 2);
    assert.equal(gateNode!.gateDurationMs, 123);
    assert.deepEqual(gateNode!.gateTargetAgentIds, [started.agent.id]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：流程预设持久化（上限 5 套 / 切换 / 一键重置） ------------------ */

test('4. saveGlobalSettings 支持最多 5 套自定义 workflowPresets（第 6 套拒绝）、切换 activeWorkflowPresetId、resetWorkflowPresets 一键恢复默认', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v130-presets-'));
  try {
    const store = new JsonlRunStore(path.join(tmpRoot, 'data'));
    const orch = new OrchestratorService({ store });

    // 默认配置自动补齐内置预设
    const initial = await orch.getGlobalOverview();
    assert.equal(initial.config.activeWorkflowPresetId, 'default-standard');
    assert.equal(initial.config.workflowPresets?.length, DEFAULT_WORKFLOW_PRESETS.length);
    assert.ok(
      initial.config.workflowPresets?.some((p) => p.id === 'default-standard'),
      '应包含内置默认流程预设 default-standard',
    );
    assert.ok(
      initial.config.workflowPresets?.some((p) => p.id === 'default-race-compare'),
      '应包含内置赛马预设 default-race-compare',
    );

    // 5 套自定义 + 2 套内置 = 合法
    const builtins = createDefaultWorkflowPresets();
    const custom5 = [1, 2, 3, 4, 5].map((i) => makeCustomPreset(i));
    const saved5 = await orch.saveGlobalSettings({
      workflowPresets: [...builtins, ...custom5],
    });
    const persisted5 = saved5.config.workflowPresets ?? [];
    assert.equal(persisted5.length, builtins.length + 5);
    for (const custom of custom5) {
      assert.ok(
        persisted5.some((p) => p.id === custom.id),
        `自定义流程预设 ${custom.id} 必须持久化`,
      );
    }

    // 第 6 套自定义必须被拒绝
    const custom6 = [...custom5, makeCustomPreset(6)];
    await assert.rejects(
      () =>
        orch.saveGlobalSettings({
          workflowPresets: [...createDefaultWorkflowPresets(), ...custom6],
        }),
      /最多保存 5 套个人流程配置/,
      '超过 5 套自定义应抛出清晰中文错误',
    );

    // 非法 phase 校验
    await assert.rejects(
      () =>
        orch.saveGlobalSettings({
          workflowPresets: [
            {
              id: 'bad-preset',
              name: '非法预设',
              steps: [{ id: 'step-1', phase: 'not-a-phase' as never, label: '坏步骤' }],
            },
          ],
        }),
      /phase/,
    );

    // 切换生效预设
    const switched = await orch.saveGlobalSettings({
      activeWorkflowPresetId: 'custom-preset-3',
    });
    assert.equal(switched.config.activeWorkflowPresetId, 'custom-preset-3');

    // 切换到不存在的预设 ID → 自动回退第一套预设 ID
    const fallback = await orch.saveGlobalSettings({
      activeWorkflowPresetId: 'not-exist-preset',
    });
    assert.equal(
      fallback.config.activeWorkflowPresetId,
      fallback.config.workflowPresets?.[0]?.id,
      '不存在的 activeWorkflowPresetId 必须回退第一套预设 ID',
    );

    // 快照同样补齐 workflowPresets 与 activeWorkflowPresetId
    const snapshot = await orch.getSnapshot();
    assert.ok(
      Array.isArray(snapshot.workflowPresets) && snapshot.workflowPresets.length > 0,
      'getSnapshot 必须暴露补齐后的 workflowPresets',
    );
    assert.equal(typeof snapshot.activeWorkflowPresetId, 'string');

    // 一键重置为内置默认
    const reset = await orch.saveGlobalSettings({ resetWorkflowPresets: true });
    assert.equal(reset.config.workflowPresets?.length, DEFAULT_WORKFLOW_PRESETS.length);
    assert.deepEqual(
      reset.config.workflowPresets?.map((p) => p.id),
      DEFAULT_WORKFLOW_PRESETS.map((p) => p.id),
    );
    assert.equal(reset.config.activeWorkflowPresetId, 'default-standard');
    assert.ok(
      !reset.config.workflowPresets?.some((p) => p.id.startsWith('custom-preset-')),
      '重置后不应残留个人自定义预设',
    );

    // 重新加载仍能读到持久化后的默认预设
    const reloaded = new OrchestratorService({
      store: new JsonlRunStore(path.join(tmpRoot, 'data')),
    });
    const snapshotAfterReload = await reloaded.getSnapshot();
    assert.equal(snapshotAfterReload.activeWorkflowPresetId, 'default-standard');
    assert.equal(
      snapshotAfterReload.workflowPresets?.length,
      DEFAULT_WORKFLOW_PRESETS.length,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：aggregateChildStatus 对 paused / waiting_host 不误判为 pending ------------------ */

test('5. aggregateChildStatus 对 paused / waiting_host 子节点不误判为 pending', () => {
  const pausedAgent = makeAgent({
    id: 'ag-v130-paused',
    pipelineId: 'pf-v130-paused',
    status: 'paused',
  });
  const pausedPipeline = makePipeline({
    id: 'pf-v130-paused',
    status: 'paused',
    agentIds: [pausedAgent.id],
  });
  const pausedDag = buildPipelineDag(pausedPipeline, [pausedAgent]);
  const pausedHost = pausedDag.nodes.find((n) => n.id === 'host:external');
  assert.ok(pausedHost);
  assert.equal(
    pausedHost!.canonicalStatus,
    'paused',
    '存在 paused 子节点时聚合状态必须为 paused 而非 pending',
  );
  const virtualBoss = pausedDag.nodes.find((n) => n.id === 'boss:internal');
  assert.equal(virtualBoss?.canonicalStatus, 'paused');

  const waitingAgent = makeAgent({
    id: 'ag-v130-waiting',
    pipelineId: 'pf-v130-waiting',
    status: 'waiting_host',
  });
  const waitingPipeline = makePipeline({
    id: 'pf-v130-waiting',
    status: 'active',
    agentIds: [waitingAgent.id],
  });
  const waitingDag = buildPipelineDag(waitingPipeline, [waitingAgent]);
  const waitingHost = waitingDag.nodes.find((n) => n.id === 'host:external');
  assert.ok(waitingHost);
  assert.equal(
    waitingHost!.canonicalStatus,
    'waiting_host',
    '存在 waiting_host 子节点时聚合状态必须为 waiting_host 而非 pending',
  );

  // waiting_host 优先于 paused
  const mixedPaused = makeAgent({
    id: 'ag-v130-mix-paused',
    pipelineId: 'pf-v130-mix',
    status: 'paused',
  });
  const mixedWaiting = makeAgent({
    id: 'ag-v130-mix-waiting',
    pipelineId: 'pf-v130-mix',
    status: 'waiting_host',
  });
  const mixedDag = buildPipelineDag(
    makePipeline({ id: 'pf-v130-mix', status: 'active' }),
    [mixedPaused, mixedWaiting],
  );
  const mixedHost = mixedDag.nodes.find((n) => n.id === 'host:external');
  assert.equal(mixedHost?.canonicalStatus, 'waiting_host');
});

/* ------------------ 测试 6：真实 Boss 自身不可自愈失败上报落在 boss:internal ------------------ */

test('6. 真实 Boss 自身不可自愈失败时 reportedTo 标到 boss:internal 并补 report 回连边，pendingReportNodeId=boss:internal', () => {
  const bossAgent = makeAgent({
    id: 'ag-v130-boss',
    pipelineId: 'pf-v130-boss',
    phase: 'plan',
    roleId: 'manager-host',
    roleLabel: 'Antigravity · 当前主模型（管理者）',
    archetype: 'manager',
    adapter: 'host-delegated',
    executionMode: 'host-delegated',
    model: 'inherit',
    costTier: 'strong',
    permissionMode: 'read-only',
    status: 'failed',
    isInternalBoss: true,
    error: '不可自愈失败',
  });
  const bossState: BossSessionState = {
    pipelineId: 'pf-v130-boss',
    bossAgentId: bossAgent.id,
    roleId: 'manager-host',
    model: 'inherit',
    status: 'completed',
    updatedAt: ISO,
    messages: [],
  };
  const pipeline = makePipeline({
    id: 'pf-v130-boss',
    status: 'failed',
    agentIds: [bossAgent.id],
    pendingHostReport: {
      nodeId: bossAgent.id,
      agentId: bossAgent.id,
      reason: '内部主 Agent 不可自愈失败，等待主 AI 决策',
      ts: ISO,
    },
  });
  const dag = buildPipelineDag(pipeline, [bossAgent], bossState);
  const bossNode = dag.nodes.find((n) => n.id === 'boss:internal');
  assert.ok(bossNode, 'boss:internal 节点必须存在');
  assert.equal(bossNode!.isVirtual, false, '真实 Boss 节点不能是虚拟节点');
  assert.equal(bossNode!.reportedTo, 'external_host');
  assert.equal(dag.pendingReportNodeId, 'boss:internal');
  assert.ok(
    dag.edges.some(
      (e) =>
        e.from === 'boss:internal' &&
        e.to === 'host:external' &&
        e.canonicalKind === 'report',
    ),
    '必须补 boss:internal → host:external 的 report 边',
  );
});
