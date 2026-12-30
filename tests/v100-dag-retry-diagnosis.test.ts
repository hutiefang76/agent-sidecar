import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunRequest,
  type WorkerRunResult,
} from '../src/adapters/registry.js';
import type { CliSpawnImpl } from '../src/adapters/cli-runner.js';
import {
  parseReasonixStreamLine,
  ReasonixAdapter,
  type ReasonixParseState,
} from '../src/adapters/reasonix.js';
import { buildPipelineDag } from '../src/core/dag.js';
import { diagnoseAgentFailure } from '../src/core/failure-diagnosis.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import type {
  AgentEvent,
  AgentRunRecord,
  BossSessionState,
  FailureDiagnosis,
  PipelineRecord,
  UsageMetrics,
} from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';

/* ------------------ 公共测试辅助 ------------------ */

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
  failureDiagnosis?: FailureDiagnosis;
  metrics?: Partial<UsageMetrics>;
  eventText?: string;
}

type ScriptHandler = (req: WorkerRunRequest, index: number) => ScriptStep;

/** 可编排多轮行为的本地 Mock 适配器（超限时重复最后一个脚本步骤） */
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
      if (plan.eventText) callbacks.onEvent({ kind: 'assistant_msg', text: plan.eventText });
      const result: WorkerRunResult = {
        exitCode: plan.exitCode,
        ...((plan.sessionId ?? plan.onSession)
          ? { sessionId: plan.sessionId ?? plan.onSession }
          : {}),
        ...(plan.summary !== undefined ? { summary: plan.summary } : {}),
        ...(plan.error !== undefined ? { error: plan.error } : {}),
        ...(plan.failureDiagnosis ? { failureDiagnosis: plan.failureDiagnosis } : {}),
      };
      return { promise: Promise.resolve(result), abort() {} };
    },
  };
}

const LONG_SUMMARY = [
  '## 已完成阶段性修改',
  '',
  '已完成以下改动并记录进度：',
  '- 修改 src/core/dag.ts 构建动态 DAG 节点与语义有向边',
  '- 修复 src/core/failure-diagnosis.ts 失败诊断逻辑',
  '- 更新 src/adapters/reasonix.ts 解析工具轮次上限提示',
  '- 补充 tests/v100-dag-retry-diagnosis.test.ts 单元测试',
  '- 整理 src/core/orchestrator.ts 节点级自动容错引擎',
  '当前剩余：等待执行完整门禁并汇总最终改动清单。',
].join('\n');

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
    title: 'DAG 单测流水线',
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

/* ------------------ 测试 2：Reasonix 步数上限 + 长总结不混入错误 ------------------ */

test('2. parseReasonixStreamLine + diagnoseAgentFailure：Tool round limit reached + 长篇正常总结 + is_error 归类 step_limit，总结保留为汇报而非报错', () => {
  const events: Array<Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>> = [];
  const callbacks = {
    onEvent: (ev: Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>) => events.push(ev),
    onSessionId: () => {},
    onMetrics: () => {},
  };
  const state: ReasonixParseState = {
    sessionId: 'rs-step-limit-1',
    lastAssistantText: '',
    steps: 221,
    pendingThinking: '',
    pendingText: '',
  };
  assert.ok(LONG_SUMMARY.length > 160, '测试用总结需超过 160 字');

  // 单帧：is_error=true 且 result 是模型长篇阶段总结；error 字段给出真实原因
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'error',
      is_error: true,
      error: 'Tool round limit reached (max_tool_rounds=221)',
      result: LONG_SUMMARY,
    }),
    callbacks,
    state,
  );

  assert.equal(state.hitStepLimit, true, '应标记命中工具轮次上限');
  assert.equal(
    state.lastAssistantText,
    LONG_SUMMARY,
    '长篇阶段总结必须完整保留为 lastAssistantText（绝不丢弃）',
  );
  const summaryEvent = events.find((ev) => ev.kind === 'assistant_msg');
  assert.ok(summaryEvent, '阶段总结应以 assistant_msg 保留展示');
  assert.equal(summaryEvent?.text, LONG_SUMMARY);
  const errorEvent = events.find((ev) => ev.kind === 'error');
  assert.ok(errorEvent, '必须仍产出 error 事件说明真实根因');
  assert.match(errorEvent?.text ?? '', /工具轮次达到上限/);
  assert.match(errorEvent?.text ?? '', /Reasonix Tool round limit reached/);
  assert.match(errorEvent?.text ?? '', /--resume/);
  assert.ok(
    !(errorEvent?.text ?? '').includes('## 已完成阶段性修改'),
    'error 事件绝不能把模型总结正文当报错',
  );

  const diagnosis = diagnoseAgentFailure({
    exitCode: 1,
    errorText: errorEvent?.text,
    stderrText: 'Tool round limit reached',
    summaryText: state.lastAssistantText,
    steps: 221,
    hitStepLimit: state.hitStepLimit === true,
    hasSessionId: true,
  });
  assert.equal(diagnosis.category, 'step_limit');
  assert.equal(diagnosis.hitStepLimit, true);
  assert.equal(diagnosis.recoverable, true);
  assert.equal(diagnosis.suggestedAction, 'resume');
  assert.equal(diagnosis.title, '工具轮次达到上限（221 步）');
  assert.match(diagnosis.detail, /Tool round limit reached/);
  assert.ok(!diagnosis.detail.includes('## 已完成阶段性修改'));

  // 无外部会话 ID 时：不可自动 resume，推荐 retry
  const noSession = diagnoseAgentFailure({
    exitCode: 1,
    stderrText: 'Tool round limit reached',
    steps: 221,
    hasSessionId: false,
  });
  assert.equal(noSession.category, 'step_limit');
  assert.equal(noSession.recoverable, false);
  assert.equal(noSession.suggestedAction, 'retry');

  // 对照：普通短错误仍保持原样
  const shortEvents: Array<Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>> = [];
  const shortState: ReasonixParseState = {
    lastAssistantText: '',
    steps: 0,
    pendingThinking: '',
    pendingText: '',
  };
  parseReasonixStreamLine(
    JSON.stringify({ type: 'error', is_error: true, error: 'boom: fatal failure at line 12' }),
    {
      onEvent: (ev) => shortEvents.push(ev),
      onSessionId: () => {},
      onMetrics: () => {},
    },
    shortState,
  );
  assert.equal(shortState.hitStepLimit, undefined);
  assert.equal(shortState.lastAssistantText, '');
  assert.equal(shortEvents.length, 1);
  assert.equal(shortEvents[0].kind, 'error');
  assert.match(shortEvents[0].text ?? '', /boom: fatal failure/);
});

/* ------------------ 测试 3：diagnoseAgentFailure 精确分类 ------------------ */

test('3. diagnoseAgentFailure 精确覆盖 auth_missing / lock_conflict / timeout / rate_limit / cli_args 与长总结过滤', () => {
  const auth = diagnoseAgentFailure({
    exitCode: 1,
    errorText: '401 Unauthorized: MISSING_CREDENTIAL',
  });
  assert.equal(auth.category, 'auth_missing');
  assert.equal(auth.title, '模型凭据缺失或未授权');
  assert.equal(auth.recoverable, false);
  assert.equal(auth.suggestedAction, 'configure_auth');

  const lock = diagnoseAgentFailure({
    exitCode: 1,
    stderrText: 'session is in use by another reasonix process',
  });
  assert.equal(lock.category, 'lock_conflict');
  assert.equal(lock.title, 'CLI 会话锁冲突');
  assert.equal(lock.recoverable, true);
  assert.equal(lock.suggestedAction, 'retry');

  const timeout = diagnoseAgentFailure({
    exitCode: 1,
    timedOut: true,
    stderrText: 'ETIMEDOUT: request timed out',
  });
  assert.equal(timeout.category, 'timeout');
  assert.equal(timeout.title, '子 Agent 执行超时');
  assert.equal(timeout.recoverable, true);
  assert.equal(timeout.suggestedAction, 'retry');

  const rateLimit = diagnoseAgentFailure({
    exitCode: 1,
    errorText: '429 Too Many Requests: rate limit exceeded',
  });
  assert.equal(rateLimit.category, 'rate_limit');
  assert.equal(rateLimit.title, '触发模型接口限流');
  assert.equal(rateLimit.recoverable, true);
  assert.equal(rateLimit.suggestedAction, 'retry');

  const cliArgs = diagnoseAgentFailure({
    exitCode: 2,
    stderrText: 'error: unknown option --max-rounds',
  });
  assert.equal(cliArgs.category, 'cli_args');
  assert.equal(cliArgs.title, 'CLI 启动参数不兼容');
  assert.equal(cliArgs.recoverable, false);
  assert.equal(cliArgs.suggestedAction, 'report_host');

  // 长篇 Markdown 正常总结不得冒充真实错误细节
  const unknown = diagnoseAgentFailure({
    exitCode: 7,
    errorText: LONG_SUMMARY,
    stderrText: 'fatal error: disk quota exceeded at line 42',
  });
  assert.equal(unknown.category, 'unknown');
  assert.equal(unknown.recoverable, false);
  assert.equal(unknown.suggestedAction, 'report_host');
  assert.equal(unknown.title, '进程异常退出（exit=7）');
  assert.match(unknown.detail, /disk quota exceeded/);
  assert.ok(!unknown.detail.includes('## 已完成阶段性修改'));
});

/* ------------------ 测试 4：节点级自动续跑链路（Mock 适配器） ------------------ */

test('4. 首轮 step_limit 失败后自动派生独立 --resume 第 2 轮节点并成功，旧节点保持终态且 DAG 边完整', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v100-resume-'));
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
          exitCode: 1,
          onSession: 'sess-step-limit-1',
          sessionId: 'sess-step-limit-1',
          error: 'Tool round limit reached (max_tool_rounds=221)',
          summary: LONG_SUMMARY,
          metrics: { inputTokens: 1200, outputTokens: 300, steps: 221 },
        }),
        (req) => ({
          exitCode: 0,
          onSession: req.resumeSessionId ?? 'sess-step-limit-1',
          summary: '## 剩余任务已完成\n\n已完成全部改动并汇报。',
          metrics: { inputTokens: 600, outputTokens: 120, steps: 12 },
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
      autoRetryBackoffMs: 0,
    });

    const started = await orch.spawnAgent({
      title: '自动续跑链路测试',
      cwd: workDir,
      phase: 'implement',
      prompt: '完成大型模块改造并汇总',
    });
    const pipelineId = started.pipeline.id;

    await waitFor(() => {
      const agents = store.listAgents(pipelineId);
      return (
        agents.length === 2 &&
        agents.every((a) => a.status === 'failed' || a.status === 'completed')
      );
    });

    const agents = store.listAgents(pipelineId);
    assert.equal(agents.length, 2, '应派生 1 个独立续跑节点（共 2 个节点）');
    const node1 = agents.find((a) => a.attempt === 1);
    const node2 = agents.find((a) => a.attempt === 2);
    assert.ok(node1, '应存在第 1 轮节点');
    assert.ok(node2, '应存在第 2 轮节点');

    // 第 1 轮节点：保持已结束终态，诊断准确，总结完整保留
    assert.equal(node1!.id, started.agent.id);
    assert.equal(node1!.status, 'failed', '旧节点必须保持 failed 终态不被覆盖');
    assert.equal(node1!.maxAttempts, 3, '默认 maxAutoRetries=2 → maxAttempts=3');
    assert.equal(node1!.failureDiagnosis?.category, 'step_limit');
    assert.equal(node1!.failureDiagnosis?.hitStepLimit, true);
    assert.equal(node1!.failureDiagnosis?.recoverable, true);
    assert.equal(node1!.failureDiagnosis?.suggestedAction, 'resume');
    assert.equal(node1!.failureDiagnosis?.title, '工具轮次达到上限（221 步）');
    assert.equal(node1!.summary, LONG_SUMMARY, '阶段总结正文必须完整保留在 summary');
    assert.ok(
      !(node1!.error ?? '').includes('## 已完成阶段性修改'),
      'error 字段绝不能混入正常总结正文',
    );
    assert.match(node1!.error ?? '', /工具轮次达到上限/);
    assert.equal(node1!.reportedTo, undefined);

    // 第 2 轮独立续跑节点：携带旧节点会话 --resume 接力
    assert.equal(node2!.status, 'completed');
    assert.deepEqual(node2!.parentNodeIds, [node1!.id]);
    assert.equal(node2!.edgeKind, 'resume');
    assert.match(node2!.edgeLabel ?? '', /步数上限 · 自动续跑 \(2\/3\)/);
    assert.equal(node2!.origin, 'auto_retry');
    assert.equal(node2!.rootAgentId, node1!.id);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].resumeSessionId, undefined, '首轮不应带 --resume');
    assert.equal(
      calls[1].resumeSessionId,
      'sess-step-limit-1',
      '第 2 轮必须携带旧节点外部会话 --resume 接力',
    );

    const pipeline = store.getPipeline(pipelineId);
    assert.ok(pipeline);
    assert.equal(pipeline!.pendingHostReport, undefined, '自动续跑成功后不应产生待汇报');

    const dag = buildPipelineDag(pipeline!, agents);
    assert.ok(dag.nodes.some((n) => n.id === 'host:external' && n.kind === 'external_host'));
    assert.ok(dag.nodes.some((n) => n.id === node1!.id && n.kind === 'agent'));
    assert.ok(dag.nodes.some((n) => n.id === node2!.id && n.kind === 'agent'));
    const resumeEdge = dag.edges.find(
      (e) => e.from === node1!.id && e.to === node2!.id,
    );
    assert.ok(resumeEdge, '应存在旧节点 → 新节点的续跑边');
    assert.equal(resumeEdge?.kind, 'resume');
    assert.equal(resumeEdge?.emphasis, 'retry');
    assert.ok(
      dag.edges.some(
        (e) =>
          e.from === 'boss:internal' &&
          e.to === node1!.id &&
          e.kind === 'dispatch' &&
          e.canonicalKind === 'assign' &&
          e.label === '分工',
      ),
      '首节点应由内部主 Agent（未启用真实 Boss 时为虚拟调度中枢）以分工边连出',
    );
    assert.ok(
      dag.edges.some(
        (e) =>
          e.from === 'host:external' &&
          e.to === 'boss:internal' &&
          e.canonicalKind === 'delegate',
      ),
      '固定主干边 host:external → boss:internal（委派）必须存在',
    );
    assert.ok(
      !dag.nodes.some((n) => {
        const kind = n.kind as string;
        return kind === 'report_host' || kind === 'report_boss' || kind === 'completed';
      }),
      '成功续跑后不应出现汇报 / 收口假节点',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：重试耗尽后汇报主 AI（绝不擅自切强模型） ------------------ */

test('5. 重试耗尽之后不擅自切换强模型，写入 pipeline.pendingHostReport 并在真实失败节点标记 reportedTo + report 回连边', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v100-report-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const store = new JsonlRunStore(dataDir);
    const weakCalls: Array<{ prompt: string; resumeSessionId?: string }> = [];
    const strongCalls: Array<{ prompt: string; resumeSessionId?: string }> = [];
    const weakAdapter = makeScriptedAdapter(
      'reasonix',
      [
        () => ({
          exitCode: 1,
          onSession: 'sess-lock-1',
          sessionId: 'sess-lock-1',
          error: 'session is in use by another reasonix process',
          metrics: { inputTokens: 300, outputTokens: 20, steps: 2 },
        }),
      ],
      weakCalls,
    );
    const strongAdapter = makeScriptedAdapter(
      'codex',
      [() => ({ exitCode: 0, summary: '强模型不应被偷偷调用' })],
      strongCalls,
    );
    const registry = new AdapterRegistry();
    registry.register(weakAdapter);
    registry.register(strongAdapter);

    const cfg = store.loadConfig();
    store.saveConfig({
      ...cfg,
      retryPolicy: {
        maxAutoRetries: 1,
        autoResumeOnStepLimit: true,
        exhaustedAction: 'report_host',
      },
    });
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      brainRoot: path.join(tmpRoot, 'brain'),
      codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
      autoRetryBackoffMs: 0,
    });

    const started = await orch.spawnAgent({
      title: '重试耗尽汇报测试',
      cwd: workDir,
      phase: 'implement',
      prompt: '处理存在会话锁冲突的任务',
    });
    const pipelineId = started.pipeline.id;

    await waitFor(() => {
      const agents = store.listAgents(pipelineId);
      return (
        agents.length === 2 &&
        agents.every((a) => a.status === 'failed') &&
        store.getPipeline(pipelineId)?.pendingHostReport !== undefined
      );
    });

    const agents = store.listAgents(pipelineId);
    assert.equal(agents.length, 2, 'maxAutoRetries=1 → 仅允许 1 次自动重试，共 2 个节点');
    assert.equal(strongCalls.length, 0, '重试耗尽后绝不擅自切换强模型');
    for (const agent of agents) {
      assert.equal(agent.roleId, 'executor-deepseek');
      assert.equal(agent.model, 'deepseek-flash');
      assert.equal(agent.costTier, 'cheap');
    }
    const node1 = agents.find((a) => a.attempt === 1);
    const node2 = agents.find((a) => a.attempt === 2);
    assert.ok(node1 && node2);
    assert.equal(node1!.failureDiagnosis?.category, 'lock_conflict');
    assert.equal(node1!.failureDiagnosis?.recoverable, true);
    assert.equal(node2!.status, 'failed');
    assert.equal(node2!.failureDiagnosis?.category, 'lock_conflict');
    assert.deepEqual(node2!.parentNodeIds, [node1!.id]);
    assert.equal(node2!.edgeKind, 'retry');
    assert.match(node2!.edgeLabel ?? '', /CLI 会话锁冲突 · 自动重试 \(2\/2\)/);
    assert.equal(node2!.origin, 'auto_retry');
    assert.equal(node2!.reportedTo, 'external_host');

    const pipeline = store.getPipeline(pipelineId);
    assert.ok(pipeline);
    assert.ok(pipeline!.pendingHostReport, '应写入 pendingHostReport 等待主 AI 决策');
    assert.equal(pipeline!.pendingHostReport?.nodeId, node2!.id);
    assert.equal(pipeline!.pendingHostReport?.agentId, node2!.id);
    assert.equal(pipeline!.pendingHostReport?.diagnosis?.category, 'lock_conflict');
    assert.match(pipeline!.pendingHostReport?.reason ?? '', /自动重试已耗尽（2\/2）/);

    const dag = buildPipelineDag(pipeline!, agents);
    const retryEdge = dag.edges.find(
      (e) => e.from === node1!.id && e.to === node2!.id,
    );
    assert.ok(retryEdge, '应存在自动重试边');
    assert.equal(retryEdge?.kind, 'retry');
    assert.equal(retryEdge?.canonicalKind, 'retry');
    assert.equal(retryEdge?.label, '重试');

    const nodeKinds = dag.nodes.map((n) => n.kind as string);
    assert.ok(!nodeKinds.includes('report_host'), 'v1.2.0 不再生成 report_host 假节点');
    assert.ok(!nodeKinds.includes('report_boss'), 'v1.2.0 不再生成 report_boss 假节点');

    const failedNode = dag.nodes.find((n) => n.id === node2!.id);
    assert.ok(failedNode, '失败末梢 agent 真实节点必须存在');
    assert.equal(failedNode?.reportedTo, 'external_host', '上报标记落在真实失败节点上');
    assert.equal(failedNode?.failureDiagnosis?.category, 'lock_conflict');

    const toBossEdge = dag.edges.find(
      (e) => e.from === node2!.id && e.to === 'boss:internal',
    );
    assert.ok(toBossEdge, '失败节点应连一条 report 回连边到内部主 Agent');
    assert.equal(toBossEdge?.canonicalKind, 'report');
    assert.equal(toBossEdge?.label, '汇报');

    const toHostEdge = dag.edges.find(
      (e) =>
        e.from === 'boss:internal' &&
        e.to === 'host:external' &&
        e.canonicalKind === 'report',
    );
    assert.ok(toHostEdge, '上报外部主 AI 时应存在内部主 → 外部主的 report 回连边');
    assert.equal(toHostEdge?.label, '汇报');
    assert.equal(dag.pendingReportNodeId, node2!.id);

    // 快照挂载 dag
    const snap = await orch.getSnapshot(pipelineId);
    assert.equal(snap.dag?.pipelineId, pipelineId);
    assert.ok(
      snap.dag?.nodes.some(
        (n) => n.id === node2!.id && n.reportedTo === 'external_host',
      ),
      '快照 DAG 中失败节点应带 reportedTo 标记（不生成假节点）',
    );
    assert.equal(snap.dag?.pendingReportNodeId, node2!.id);

    // pipeline_digest / pipeline_wait 的 digest 明确返回结构化失败根因与已汇报主 AI 指引
    const digest = orch.getPipelineDigest(pipelineId);
    assert.match(digest, /已汇报主 AI 处理/);
    assert.match(digest, /lock_conflict/);
    assert.match(digest, /重试耗尽/);

    // 手动 report_host 返回可直接同步给主 AI 的结构化诊断文本
    const manualReport = await orch.retryOrResumeAgent(
      pipelineId,
      node2!.id,
      'report_host',
    );
    assert.match(manualReport.reportText ?? '', /需要主 AI 决策处理/);
    assert.match(manualReport.reportText ?? '', /CLI 会话锁冲突/);

    // retryPolicy 越界校验（0..5）
    await assert.rejects(
      () => orch.saveGlobalSettings({ retryPolicy: { maxAutoRetries: 6 } }),
      /maxAutoRetries/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：buildPipelineDag 动态图完整性与零猜测真实连线 ------------------ */

test('6. buildPipelineDag：固定 4 类节点（external_host / internal_boss / agent / gate），零猜测真实关系连线与回连汇报边', () => {
  const fixedKinds = new Set(['external_host', 'internal_boss', 'agent', 'gate']);
  // ---- 场景 A：历史老流水线（无 parentNodeIds / 无 taskGroup），含门禁与已收口 ----
  const t0 = Date.parse('2026-12-27T10:00:00.000Z');
  const at = (offsetMs: number): string => new Date(t0 + offsetMs).toISOString();
  const pipelineA = makePipeline({
    id: 'pf-legacy',
    status: 'completed',
    hostKind: 'codex',
    gates: [
      {
        id: 'gate-legacy-1',
        name: '门禁',
        command: 'npm run typecheck',
        passed: true,
        exitCode: 0,
        durationMs: 1200,
        outputTail: 'ok',
        ts: at(30000),
      },
    ],
  });
  const agentsA: AgentRunRecord[] = [
    makeAgent({
      id: 'ag-a1',
      pipelineId: pipelineA.id,
      phase: 'implement',
      createdAt: at(0),
      updatedAt: at(20000),
      finishedAt: at(20000),
    }),
    makeAgent({
      id: 'ag-a2',
      pipelineId: pipelineA.id,
      phase: 'review',
      createdAt: at(60000),
      updatedAt: at(80000),
      finishedAt: at(80000),
    }),
    makeAgent({
      id: 'ag-a3',
      pipelineId: pipelineA.id,
      phase: 'repair',
      createdAt: at(120000),
      updatedAt: at(140000),
      finishedAt: at(140000),
    }),
    makeAgent({
      id: 'ag-a4',
      pipelineId: pipelineA.id,
      phase: 'implement',
      createdAt: at(180000),
      updatedAt: at(190000),
      finishedAt: at(190000),
    }),
    // 与 ag-a4 同阶段、启动间隔 1s（旧版按 5s 窗口猜并行；v1.2.0 零猜测：两者均独立从 internal_boss 分工连出）
    makeAgent({
      id: 'ag-a5',
      pipelineId: pipelineA.id,
      phase: 'implement',
      createdAt: at(181000),
      updatedAt: at(191000),
      finishedAt: at(191000),
    }),
  ];

  const dagA = buildPipelineDag(pipelineA, agentsA);
  // 1) 固定 4 类节点：不写死空阶段框，也绝不产生 report_host / report_boss / completed 假节点
  assert.ok(
    dagA.nodes.every((n) => fixedKinds.has(n.kind)),
    'DAG 节点类型必须严格属于固定 4 类',
  );
  const agentNodesA = dagA.nodes.filter((n) => n.kind === 'agent');
  assert.equal(agentNodesA.length, agentsA.length, '每个 agent 恰好一个节点，无额外空阶段节点');
  const hostNodesA = dagA.nodes.filter((n) => n.kind === 'external_host');
  assert.equal(hostNodesA.length, 1, 'external_host 固定 1 个');
  assert.equal(hostNodesA[0].id, 'host:external');
  assert.equal(hostNodesA[0].isVirtual, true, '外部主节点为虚拟入口');
  const bossNodesA = dagA.nodes.filter((n) => n.kind === 'internal_boss');
  assert.equal(bossNodesA.length, 1, 'internal_boss 固定 1 个');
  assert.equal(bossNodesA[0].id, 'boss:internal');
  assert.equal(bossNodesA[0].isVirtual, true, '未启用真实 Boss 时为虚拟调度中枢');
  assert.equal(bossNodesA[0].tokens, 0, '虚拟调度中枢 0 Token');
  assert.equal(bossNodesA[0].displayName, '项目经理-Max');
  assert.equal(bossNodesA[0].allowHumanChat, true);
  assert.equal(bossNodesA[0].canonicalStatus, 'completed', '虚拟内部主按全部子节点聚合状态');
  const trunkEdgeA = dagA.edges.find(
    (e) => e.from === 'host:external' && e.to === 'boss:internal',
  );
  assert.ok(trunkEdgeA, '固定主干边 external_host → internal_boss 必须存在');
  assert.equal(trunkEdgeA?.canonicalKind, 'delegate');
  assert.equal(trunkEdgeA?.label, '委派');
  const gateNodeA = dagA.nodes.find(
    (n) => n.kind === 'gate' && n.id === 'gate:gate-legacy-1',
  );
  assert.ok(gateNodeA, '应基于门禁记录生成 gate 节点');
  assert.equal(gateNodeA?.canonicalStatus, 'completed', '门禁跑完进程状态即 completed');
  assert.equal(gateNodeA?.gatePassed, true, '通过结论由 gatePassed 独立表达');
  assert.ok(
    !dagA.nodes.some((n) => n.id === 'finish:completed'),
    '不再生成 completed 收口假节点',
  );

  // 2) 零猜测：无 parentAgentIds / parentNodeIds 的节点统一从 internal_boss 分工连出
  const incoming = (to: string) => dagA.edges.filter((e) => e.to === to);
  for (const agent of agentsA) {
    const inbound = incoming(agent.id);
    assert.equal(
      inbound.length,
      1,
      `${agent.id} 应只有一条真实分工入边（不按时间猜测前驱）`,
    );
    assert.equal(inbound[0].from, 'boss:internal', `${agent.id} 应挂在 internal_boss 下`);
    assert.equal(inbound[0].canonicalKind, 'assign');
    assert.equal(inbound[0].label, '分工');
  }
  assert.ok(
    !dagA.edges.some(
      (e) =>
        (e.from === 'ag-a4' && e.to === 'ag-a5') ||
        (e.from === 'ag-a5' && e.to === 'ag-a4'),
    ),
    '同一时间窗内同阶段节点之间绝不按时间窗口猜测并行连线',
  );

  // 无 targetAgentIds 的旧门禁：挂 internal_boss（保留 assign 语义，边标签统一为「验证」），绝不按时间戳猜挂到任意 Agent
  const gateEdges = incoming('gate:gate-legacy-1');
  assert.equal(gateEdges.length, 1);
  assert.equal(gateEdges[0].from, 'boss:internal');
  assert.equal(gateEdges[0].canonicalKind, 'assign');
  assert.equal(gateEdges[0].label, '验证');

  // ---- 场景 B：0% 外置启动 + 内部老大 needs_host_review → 真实 boss 节点标记 reportedTo + report 回连边 ----
  const iso = at(200000);
  const boss: BossSessionState = {
    pipelineId: 'pf-boss-review',
    bossAgentId: 'ag-boss',
    roleId: 'reviewer-deepseek',
    model: 'deepseek-flash',
    status: 'needs_host_review',
    escalateReason: '审核通过，等待主 AI 确认收口',
    updatedAt: iso,
    messages: [
      {
        id: 'm-1',
        from: 'boss',
        text: '已汇总变更并完成审核，请主 AI 最终确认。',
        ts: iso,
        dispatched: true,
      },
    ],
  };
  const pipelineB = makePipeline({
    id: 'pf-boss-review',
    hostKind: 'external-manager',
    status: 'paused',
    createdAt: at(150000),
    updatedAt: iso,
  });
  const bossAgent = makeAgent({
    id: 'ag-boss-worker',
    pipelineId: pipelineB.id,
    origin: 'internal_boss',
    status: 'completed',
    createdAt: at(160000),
    updatedAt: at(190000),
    finishedAt: at(190000),
  });
  const dagB = buildPipelineDag(pipelineB, [bossAgent], boss);
  assert.ok(
    dagB.nodes.every((n) => fixedKinds.has(n.kind)),
    '节点类型必须严格属于固定 4 类',
  );
  const bossNodeB = dagB.nodes.find(
    (n) => n.id === 'boss:internal' && n.kind === 'internal_boss',
  );
  assert.ok(bossNodeB, '有 boss 对话记录时应存在 internal_boss 节点');
  assert.notEqual(bossNodeB?.isVirtual, true, '已启用真实 Boss 时不是虚拟调度中枢');
  const hostToBoss = dagB.edges.find(
    (e) => e.from === 'host:external' && e.to === 'boss:internal',
  );
  assert.ok(hostToBoss, 'host:external 应连向 boss:internal');
  assert.equal(hostToBoss?.canonicalKind, 'delegate');
  assert.equal(hostToBoss?.label, '委派');
  assert.equal(
    bossNodeB?.reportedTo,
    'external_host',
    'boss needs_host_review：在真实 boss 节点上标记 reportedTo（不建假节点）',
  );
  assert.ok(
    dagB.edges.some(
      (e) =>
        e.from === 'boss:internal' &&
        e.to === 'host:external' &&
        e.canonicalKind === 'report' &&
        e.label === '汇报',
    ),
    'boss:internal 应连一条 report 回连边到 host:external',
  );
  assert.ok(
    !dagB.nodes.some((n) => (n.kind as string) === 'report_host'),
    '不再生成 report_host 终审假节点',
  );
  assert.equal(dagB.pendingReportNodeId, 'boss:internal');

  // ---- 场景 C：internal_boss 链路的末梢失败 → 真实节点 reportedTo + report 回连边，不直接打扰外部主 AI ----
  const stepLimitDiagnosis = diagnoseAgentFailure({
    exitCode: 1,
    stderrText: 'Tool round limit reached',
    steps: 80,
    hitStepLimit: true,
    hasSessionId: true,
  });
  const pipelineC = makePipeline({
    id: 'pf-boss-failed',
    hostKind: 'external-manager',
    status: 'active',
  });
  const failedBossAgent = makeAgent({
    id: 'ag-boss-fail',
    pipelineId: pipelineC.id,
    origin: 'internal_boss',
    status: 'failed',
    reportedTo: 'internal_boss',
    failureDiagnosis: stepLimitDiagnosis,
    error: '工具轮次达到上限（80 步）：Tool round limit reached',
    createdAt: at(1000),
    updatedAt: at(2000),
  });
  // 仍处于运行态的内部老大（非 needs_host_review），避免混入外部主 AI 终审节点
  const runningBoss: BossSessionState = { ...boss, status: 'running_loop' };
  const dagC = buildPipelineDag(pipelineC, [failedBossAgent], runningBoss);
  assert.ok(
    dagC.nodes.every((n) => fixedKinds.has(n.kind)),
    '节点类型必须严格属于固定 4 类',
  );
  const failedNodeC = dagC.nodes.find((n) => n.id === failedBossAgent.id);
  assert.ok(failedNodeC, 'failedBossAgent 应为真实 agent 节点');
  assert.equal(failedNodeC?.reportedTo, 'internal_boss');
  assert.equal(failedNodeC?.failureDiagnosis?.category, 'step_limit');
  const reportEdgeC = dagC.edges.find(
    (e) => e.from === failedBossAgent.id && e.to === 'boss:internal',
  );
  assert.ok(reportEdgeC, '失败上报改为 report 回连边，不再生成 report_boss 假节点');
  assert.equal(reportEdgeC?.canonicalKind, 'report');
  assert.equal(reportEdgeC?.label, '汇报');
  assert.ok(
    !dagC.nodes.some((n) => (n.kind as string) === 'report_boss'),
    '不再生成 report_boss 假节点',
  );
  assert.ok(
    !dagC.nodes.some((n) => (n.kind as string) === 'report_host'),
    '仅上报内部主时不应生成 report_host 节点',
  );
  assert.ok(
    !dagC.edges.some(
      (e) =>
        e.from === 'boss:internal' &&
        e.to === 'host:external' &&
        e.canonicalKind === 'report',
    ),
    '尚未升级到外部主 AI 时不应连外部主汇报边',
  );
  assert.equal(dagC.pendingReportNodeId, undefined);
});

/* ------------------ 测试 7：P1-1 Reasonix stdout 错误帧精确诊断 + step limit 严格匹配 ------------------ */

function makeFakeChildProcess(lines: string[], exitCode: number): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  Object.assign(child, {
    stdout,
    stderr,
    pid: 4242,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  setImmediate(() => {
    for (const line of lines) {
      stdout.emit('data', Buffer.from(`${line}\n`, 'utf8'));
    }
    child.emit('close', exitCode);
  });
  return child;
}

test('7. P1-1 Reasonix stdout JSON error 帧返回 401 MISSING_CREDENTIAL（stderr 为空，exit=1）诊断 auth_missing；正常总结提及 step limit / max_steps 不误触发 hitStepLimit', async () => {
  // (a) 模型正常总结/代码片段提到 "step limit" 或 "max_steps" 不得误触发步数上限
  const normalEvents: Array<
    Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>
  > = [];
  const normalCallbacks = {
    onEvent: (
      ev: Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>,
    ) => normalEvents.push(ev),
    onSessionId: () => {},
    onMetrics: () => {},
  };
  const normalState: ReasonixParseState = {
    lastAssistantText: '',
    steps: 0,
    pendingThinking: '',
    pendingText: '',
  };
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'result',
      result:
        'Here is a discussion about step limit and max_steps configuration in normal output.',
    }),
    normalCallbacks,
    normalState,
  );
  parseReasonixStreamLine(
    'We also discussed step limit and max_steps handling in plain text.',
    normalCallbacks,
    normalState,
  );
  assert.equal(
    normalState.hitStepLimit,
    undefined,
    '正常总结提及 step limit / max_steps 不得误触发 hitStepLimit',
  );
  assert.equal(normalState.stepLimitNotice, undefined);

  // (b) 完整 ReasonixAdapter：stdout JSON error 帧携带 401，stderr 为空，exit=1
  const spawnAttempt: CliSpawnImpl = () =>
    makeFakeChildProcess(
      [
        JSON.stringify({
          type: 'error',
          is_error: true,
          result: '401 Unauthorized: MISSING_CREDENTIAL',
        }),
      ],
      1,
    );
  const adapter = new ReasonixAdapter({
    staggerMs: 0,
    retryDelayMs: 0,
    maxLockRetries: 0,
    spawnAttempt,
  });
  const adapterEvents: Array<
    Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>
  > = [];
  const handle = adapter.run(
    {
      pipelineId: 'p-p1-auth',
      agentId: 'a-p1-auth',
      cwd: os.tmpdir(),
      prompt: '测试 401 错误帧诊断',
      permissionMode: 'accept-edits',
      modelConfig: { adapter: 'reasonix', model: 'deepseek-flash', costTier: 'cheap' },
    },
    {
      onEvent: (ev) => adapterEvents.push(ev),
      onSessionId: () => {},
      onMetrics: () => {},
    },
  );
  const result = await handle.promise;
  assert.equal(result.exitCode, 1);
  assert.ok(result.failureDiagnosis, '非零退出必须输出结构化失败诊断');
  assert.equal(result.failureDiagnosis?.category, 'auth_missing');
  assert.equal(result.failureDiagnosis?.suggestedAction, 'configure_auth');
  assert.match(result.failureDiagnosis?.detail ?? '', /401|MISSING_CREDENTIAL/);
  const errorEvent = adapterEvents.find((ev) => ev.kind === 'error');
  assert.ok(errorEvent, '真实错误帧必须保留 error 事件');
  assert.match(errorEvent?.text ?? '', /401 Unauthorized: MISSING_CREDENTIAL/);
});

/* ------------------ 测试 8：P1-2 internal_boss 链 auto_retry 重试耗尽汇报内部老大 ------------------ */

test('8. P1-2 internal_boss 链节点命中 step_limit 自动派生 auto_retry 第 2 轮，重试耗尽后汇报内部老大而非外部主 AI', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v100-boss-chain-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const store = new JsonlRunStore(dataDir);
    const cfg = store.loadConfig();
    store.saveConfig({
      ...cfg,
      retryPolicy: {
        maxAutoRetries: 1,
        autoResumeOnStepLimit: true,
        exhaustedAction: 'report_host',
      },
    });
    const calls: Array<{ prompt: string; resumeSessionId?: string }> = [];
    const adapter = makeScriptedAdapter(
      'reasonix',
      [
        () => ({
          exitCode: 1,
          onSession: 'sess-boss-1',
          sessionId: 'sess-boss-1',
          error: 'Tool round limit reached (max_tool_rounds=221)',
          summary: LONG_SUMMARY,
          metrics: { inputTokens: 1200, outputTokens: 300, steps: 221 },
        }),
        (req) => ({
          exitCode: 1,
          onSession: req.resumeSessionId ?? 'sess-boss-1',
          sessionId: req.resumeSessionId ?? 'sess-boss-1',
          error: 'Tool round limit reached (max_tool_rounds=300)',
          summary: LONG_SUMMARY,
          metrics: { inputTokens: 900, outputTokens: 200, steps: 79 },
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
      autoRetryBackoffMs: 0,
    });

    const started = await orch.spawnAgent({
      title: '内部老大链重试耗尽汇报测试',
      cwd: workDir,
      phase: 'implement',
      prompt: '内部老大派发的长任务',
      origin: 'internal_boss',
    });
    const pipelineId = started.pipeline.id;

    await waitFor(() => {
      const agents = store.listAgents(pipelineId);
      return (
        agents.length === 2 &&
        agents.every((a) => a.status === 'failed') &&
        store.getPipeline(pipelineId)?.pendingHostReport !== undefined
      );
    });

    const agents = store.listAgents(pipelineId);
    const node1 = agents.find((a) => a.attempt === 1);
    const node2 = agents.find((a) => a.attempt === 2);
    assert.ok(node1 && node2);
    assert.equal(node1!.origin, 'internal_boss');
    assert.equal(node2!.origin, 'auto_retry');
    assert.deepEqual(node2!.parentNodeIds, [node1!.id]);
    assert.equal(node2!.edgeKind, 'resume');
    assert.equal(node2!.failureDiagnosis?.category, 'step_limit');
    assert.equal(
      node2!.reportedTo,
      'internal_boss',
      '内部老大链经 auto_retry 后重试耗尽仍必须汇报内部老大',
    );

    const pipeline = store.getPipeline(pipelineId);
    assert.ok(pipeline);
    assert.equal(pipeline!.pendingHostReport?.agentId, node2!.id);

    const dag = buildPipelineDag(pipeline!, agents);
    const nodeKinds = dag.nodes.map((n) => n.kind as string);
    assert.ok(!nodeKinds.includes('report_boss'), 'v1.2.0 不再生成 report_boss 假节点');
    assert.ok(
      !nodeKinds.includes('report_host'),
      '内部老大链失败不得误报给外部主 AI（不生成 report_host 节点）',
    );
    const failedNode = dag.nodes.find((n) => n.id === node2!.id);
    assert.ok(failedNode, '失败末梢节点必须存在');
    assert.equal(failedNode?.reportedTo, 'internal_boss');
    assert.ok(
      dag.edges.some(
        (e) =>
          e.from === node2!.id &&
          e.to === 'boss:internal' &&
          e.canonicalKind === 'report' &&
          e.label === '汇报',
      ),
      '应存在失败节点指向内部主 Agent 的 report 回连边',
    );
    assert.ok(
      !dag.edges.some(
        (e) =>
          e.from === 'boss:internal' &&
          e.to === 'host:external' &&
          e.canonicalKind === 'report',
      ),
      '内部主链失败不应连外部主汇报边',
    );
    assert.equal(dag.pendingReportNodeId, node2!.id);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
