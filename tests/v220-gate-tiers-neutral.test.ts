import fs from 'node:fs';
import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPipelineDag } from '../src/core/dag.js';
import { DEFAULT_TELEMETRY } from '../src/core/defaults.js';
import {
  PipelineEvaluator,
  hasSubstantiveCodeChange,
  resolveGateKind,
} from '../src/core/evaluator.js';
import {
  evaluateActionGovernanceDecision,
  evaluateGovernanceDecision,
  evaluatePrimaryHostSupervision,
} from '../src/core/supervisor.js';
import type {
  AgentRunRecord,
  GateCheckResult,
  PipelineRecord,
  RatioBreakdown,
} from '../src/shared/types.js';
import { inferGateKind } from '../src/shared/types.js';

/* ------------------ 公共测试辅助 ------------------ */

function makeGate(overrides: Partial<GateCheckResult> & { id: string }): GateCheckResult {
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

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const iso = '2026-12-30T10:00:00.000Z';
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v2.2.0 门禁分层测试流水线',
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

/* ------------------ 测试 1：inferGateKind 门禁分层推断 ------------------ */

test('1. inferGateKind：build / regression / functional / check 关键词识别与显式 kind 覆盖', () => {
  // build：构建 / 编译 / 类型 / 静态检查
  assert.equal(inferGateKind('构建检查', 'npm run build'), 'build');
  assert.equal(inferGateKind('Maven 编译', 'mvn compile'), 'build');
  assert.equal(inferGateKind('类型检查', 'tsc --noEmit'), 'build');
  assert.equal(inferGateKind('Lint', 'npx eslint .'), 'build');

  // regression：单测 / 回归
  assert.equal(inferGateKind('单元测试', 'npm test'), 'regression');
  assert.equal(inferGateKind('单测', 'mvn test'), 'regression');
  assert.equal(inferGateKind('pytest', 'pytest -q'), 'regression');
  assert.equal(inferGateKind('vitest', 'npx vitest run'), 'regression');

  // functional：功能 / 端到端 / 集成 / 冒烟 / 验收
  assert.equal(inferGateKind('E2E', 'npm run e2e'), 'functional');
  assert.equal(inferGateKind('验收脚本', 'node acceptance.py'), 'functional');
  assert.equal(inferGateKind('浏览器测试', 'npx playwright test'), 'functional');
  assert.equal(inferGateKind('实机验收', 'npm run acceptance'), 'functional');
  assert.equal(inferGateKind('冒烟测试', 'node smoke.mjs'), 'functional');

  // check：只读基础检查
  assert.equal(inferGateKind('Git 状态', 'git status'), 'check');
  assert.equal(inferGateKind('查看差异', 'git diff --stat'), 'check');
  assert.equal(inferGateKind('目录', 'ls'), 'check');

  // 显式 kind 优先于自动推断（即使命令像 build 也可被显式覆盖为 regression）
  assert.equal(inferGateKind('构建检查', 'npm run build', 'regression'), 'regression');
  assert.equal(inferGateKind('自定义', 'echo hi', 'functional'), 'functional');
  // 非法显式值回退自动推断
  assert.equal(
    inferGateKind('单元测试', 'npm test', 'not-a-kind' as never),
    'regression',
  );
});

/* ------------------ 测试 2：防「伪门禁」0-Token 测评 ------------------ */

test('2. evaluator 防伪门禁：有代码改动仅通过 build 触发告警并扣分；补充 regression 后告警消失；纯只读无改动不误报', () => {
  const evaluator = new PipelineEvaluator();

  // 场景 A：有代码改动 + 仅通过 build 门禁 → 触发防伪门禁告警并扣分
  const buildOnlyPipeline = makePipeline({
    id: 'pf-v220-build-only',
    gates: [
      makeGate({
        id: 'g-build',
        name: '构建检查',
        command: 'npm run build',
        kind: 'build',
        passed: true,
      }),
    ],
  });
  const implementAgent = makeAgent({
    id: 'ag-v220-impl',
    pipelineId: buildOnlyPipeline.id,
    phase: 'implement',
    status: 'completed',
  });
  assert.equal(
    hasSubstantiveCodeChange([implementAgent]),
    true,
    '已完成的 implement 节点应视为存在实质代码改动',
  );
  const buildOnlyReport = evaluator.evaluate({
    pipeline: buildOnlyPipeline,
    agents: [implementAgent],
    spans: [],
  });
  const buildOnlyCheck = buildOnlyReport.checks.find(
    (c) => c.ruleId === 'gate_verification_depth',
  );
  assert.ok(buildOnlyCheck, '应存在防伪门禁检查项 gate_verification_depth');
  assert.equal(buildOnlyCheck!.score, buildOnlyCheck!.maxScore - 15, '仅通过 build 应扣 15 分');
  assert.ok(
    buildOnlyCheck!.detail.includes('仅通过构建/基础检查，尚未执行历史回归或功能验收'),
    `防伪门禁告警文案应明确，实际：${buildOnlyCheck!.detail}`,
  );
  assert.ok(
    buildOnlyCheck!.suggestion?.includes('kind=regression') &&
      buildOnlyCheck!.suggestion?.includes('kind=functional'),
    `应给出补充回归/功能验收的可执行建议，实际：${buildOnlyCheck!.suggestion}`,
  );
  assert.ok(
    buildOnlyReport.overallScore < 95,
    `仅跑 build 不应拿 95+ 高分，实际 ${buildOnlyReport.overallScore}`,
  );
  assert.ok(
    buildOnlyReport.alerts.some((a) => a.includes('仅通过构建/基础检查')),
    '测评告警列表应包含防伪门禁告警',
  );

  // 场景 B：补充通过 regression 门禁后告警消失、检查项恢复满分
  const verifiedPipeline = makePipeline({
    id: 'pf-v220-verified',
    gates: [
      ...buildOnlyPipeline.gates,
      makeGate({
        id: 'g-regression',
        name: '历史回归单测',
        command: 'npm test',
        kind: 'regression',
        passed: true,
      }),
    ],
  });
  const verifiedReport = evaluator.evaluate({
    pipeline: verifiedPipeline,
    agents: [implementAgent],
    spans: [],
  });
  const verifiedCheck = verifiedReport.checks.find(
    (c) => c.ruleId === 'gate_verification_depth',
  );
  assert.equal(verifiedCheck!.score, verifiedCheck!.maxScore);
  assert.equal(verifiedCheck!.severity, 'ok');
  assert.ok(
    !verifiedReport.alerts.some((a) => a.includes('仅通过构建/基础检查')),
    '补充 regression 通过后防伪门禁告警应消失',
  );
  assert.ok(
    verifiedReport.overallScore > buildOnlyReport.overallScore,
    '补充历史回归后总分应高于仅 build',
  );

  // 场景 C：纯只读无代码改动（如 audit-only）不误报
  const auditPipeline = makePipeline({
    id: 'pf-v220-audit-only',
    gates: [
      makeGate({
        id: 'g-audit-build',
        name: '构建检查',
        command: 'npm run build',
        kind: 'build',
        passed: true,
      }),
    ],
  });
  const reviewAgent = makeAgent({
    id: 'ag-v220-review',
    pipelineId: auditPipeline.id,
    phase: 'review',
    archetype: 'reviewer',
    roleId: 'reviewer-deepseek',
    status: 'completed',
  });
  assert.equal(
    hasSubstantiveCodeChange([reviewAgent]),
    false,
    '只读 review 节点不应视为代码改动',
  );
  const auditReport = evaluator.evaluate({
    pipeline: auditPipeline,
    agents: [reviewAgent],
    spans: [],
  });
  const auditCheck = auditReport.checks.find(
    (c) => c.ruleId === 'gate_verification_depth',
  );
  assert.equal(auditCheck!.score, auditCheck!.maxScore, '纯只读流水线不应被扣分');
  assert.equal(auditCheck!.severity, 'ok');
  assert.ok(
    !auditReport.alerts.some((a) => a.includes('仅通过构建/基础检查')),
    '纯只读流水线不应触发防伪门禁告警',
  );

  // 门禁分层解析：缺省 kind 时按命令自动推断
  assert.equal(
    resolveGateKind({
      name: '单元测试',
      command: 'npm test',
    }),
    'regression',
  );
  assert.equal(
    resolveGateKind({
      name: '构建',
      command: 'npm run build',
      kind: 'build',
    }),
    'build',
  );
});

/* ------------------ 测试 3：DAG 门禁验证边与 gateKind 透传 ------------------ */

test('3. buildPipelineDag：Agent → Gate 边 label 为「验证」（不是「交接」），DagNode.gateKind 正确透传', () => {
  const agent = makeAgent({
    id: 'ag-v220-dag',
    pipelineId: 'pf-v220-dag',
    phase: 'implement',
    status: 'completed',
  });
  const buildGate = makeGate({
    id: 'g-v220-build',
    name: '构建检查',
    command: 'npm run build',
    kind: 'build',
    passed: true,
    targetAgentIds: [agent.id],
  });
  const regressionGate = makeGate({
    id: 'g-v220-regression',
    name: '单元测试',
    command: 'npm test',
    // 缺省 kind：应由命令自动推断为 regression
    kind: undefined,
    passed: true,
    targetAgentIds: [agent.id],
  });
  const functionalGate = makeGate({
    id: 'g-v220-e2e',
    name: '实机验收',
    command: 'npx playwright test',
    kind: 'functional',
    passed: false,
    targetAgentIds: [agent.id],
  });
  const pipeline = makePipeline({
    id: 'pf-v220-dag',
    agentIds: [agent.id],
    gates: [buildGate, regressionGate, functionalGate],
  });

  const dag = buildPipelineDag(pipeline, [agent]);

  // Agent → Gate 边 label 为「验证」且不是「交接」
  for (const gate of [buildGate, regressionGate, functionalGate]) {
    const gateNodeId = `gate:${gate.id}`;
    const edge = dag.edges.find(
      (e) => e.from === agent.id && e.to === gateNodeId,
    );
    assert.ok(edge, `${agent.id} → ${gateNodeId} 应存在真实门禁连线`);
    assert.equal(edge!.kind, 'gate', '门禁连线 kind 保持 gate 兼容');
    assert.equal(edge!.label, '验证', '指向门禁节点的边 label 必须为「验证」');
    assert.notEqual(edge!.label, '交接', '指向门禁节点的边不得标为「交接」');
  }

  // DagNode.gateKind 正确透传（显式 kind 与自动推断）
  const buildNode = dag.nodes.find((n) => n.id === 'gate:g-v220-build');
  const regressionNode = dag.nodes.find(
    (n) => n.id === 'gate:g-v220-regression',
  );
  const functionalNode = dag.nodes.find((n) => n.id === 'gate:g-v220-e2e');
  assert.equal(buildNode?.gateKind, 'build');
  assert.equal(regressionNode?.gateKind, 'regression');
  assert.equal(functionalNode?.gateKind, 'functional');

  // 非门禁边（AI 角色间串行接力）仍保持「交接」，不被误改成「验证」
  const nextAgent = makeAgent({
    id: 'ag-v220-next',
    pipelineId: 'pf-v220-dag',
    phase: 'test',
    status: 'completed',
    parentAgentIds: [agent.id],
  });
  const chainDag = buildPipelineDag(pipeline, [agent, nextAgent]);
  const handoffEdge = chainDag.edges.find(
    (e) => e.from === agent.id && e.to === nextAgent.id,
  );
  assert.equal(handoffEdge?.label, '交接', 'AI 角色间串行接力仍标「交接」');
});

/* ------------------ 测试 4：监督提醒文案全面中立化 ------------------ */

test('4. 监督/告警提醒文案已中立化：统一为「下沉给子 Agent 执行」，不再硬编码 DeepSeek', () => {
  // 1) 治理提醒（Token 阈值）文案
  const governance = evaluateGovernanceDecision({
    telemetry: { ...DEFAULT_TELEMETRY },
    conversationId: 'conv-v220-neutral',
    currentTranscriptBytes: 1000 + Math.ceil(10_000 * 3.5),
    baselineBytes: 1000,
    hasActiveCheapAgent: false,
  });
  assert.equal(governance.level, 'warn');
  assert.ok(governance.reason.includes('下沉给子 Agent 执行'));
  assert.ok(!/DeepSeek/.test(governance.reason), '治理提醒不得硬编码 DeepSeek');

  // 2) 动作级文件门禁提醒文案
  const action = evaluateActionGovernanceDecision({
    telemetry: { ...DEFAULT_TELEMETRY },
    conversationId: 'conv-v220-neutral',
    distinctEditedFilesCount: 3,
    hasActiveCheapAgent: false,
  });
  assert.equal(action.level, 'ask');
  assert.ok(action.reason.includes('下沉给子 Agent 执行'));
  assert.ok(!/DeepSeek/.test(action.reason), '动作门禁提醒不得硬编码 DeepSeek');

  // 3) 主会话监督状态提醒文案（强模型占比超标）
  const ratio: RatioBreakdown = {
    targetStrongRatio: 0.1,
    actualStrongRatio: 0.5,
    strongTokens: 1000,
    standardTokens: 0,
    cheapTokens: 1000,
    totalTokens: 2000,
    strongSteps: 1,
    cheapSteps: 1,
    byModel: [],
    overBudget: true,
  };
  const pipeline = makePipeline({
    id: 'pf-v220-supervisor',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
  });
  const status = evaluatePrimaryHostSupervision({
    enabled: true,
    pipeline,
    ratio,
    currentTranscriptBytes: 1000,
    hasLocalAgents: false,
  });
  assert.equal(status.overBudget, true);
  assert.ok(
    status.alerts.some((a) => a.includes('下沉给子 Agent 执行')),
    `监督告警应使用中立表述，实际：${status.alerts.join(' | ')}`,
  );
  assert.ok(status.modelReminder?.includes('下沉给子 Agent 执行'));
  assert.ok(
    !status.modelReminder?.includes('DeepSeek'),
    '监督提醒不得硬编码 DeepSeek',
  );

  // 4) 静态兜底：supervisor 源码不再包含「下沉给 DeepSeek」硬绑定文案
  const supervisorSource = fs.readFileSync(
    new URL('../src/core/supervisor.ts', import.meta.url),
    'utf8',
  );
  assert.ok(!supervisorSource.includes('下沉给 DeepSeek'));
  assert.ok(supervisorSource.includes('下沉给子 Agent 执行'));
});
