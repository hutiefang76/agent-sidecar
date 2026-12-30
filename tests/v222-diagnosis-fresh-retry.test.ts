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
  flushReasonixBuffers,
  parseReasonixStreamLine,
  ReasonixAdapter,
  type ReasonixParseState,
} from '../src/adapters/reasonix.js';
import { diagnoseAgentFailure } from '../src/core/failure-diagnosis.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import type {
  AgentEvent,
  FailureDiagnosis,
  UsageMetrics,
} from '../src/shared/types.js';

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
  '- 修改 src/core/failure-diagnosis.ts 精准分类故障根因',
  '- 更新 src/adapters/reasonix.ts 识别普通助手文本中的步数上限提示',
  '- 补充 tests/v222-diagnosis-fresh-retry.test.ts 单元测试',
  '当前剩余：等待最终汇总。',
].join('\n');

function makeFakeChildProcess(
  lines: string[],
  exitCode: number | null,
  signal: NodeJS.Signals | null = null,
): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  Object.assign(child, {
    stdout,
    stderr,
    pid: 5252,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  setImmediate(() => {
    for (const line of lines) {
      stdout.emit('data', Buffer.from(`${line}\n`, 'utf8'));
    }
    child.emit('close', exitCode, signal);
  });
  return child;
}

/* ------------------ 测试 1：Reasonix 普通 assistant_msg 开头步数上限提示 ------------------ */

test('1. Reasonix 普通 assistant_msg 开头含 Tool round limit reached 时精准诊断为 step_limit（非 unknown）且直出 rawClue', async () => {
  const events: Array<Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>> = [];
  const callbacks = {
    onEvent: (ev: Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>) =>
      events.push(ev),
    onSessionId: () => {},
    onMetrics: () => {},
  };
  const state: ReasonixParseState = {
    sessionId: 'rs-v222-step-limit',
    lastAssistantText: '',
    steps: 221,
    pendingThinking: '',
    pendingText: '',
  };
  const assistantText = [
    'Tool round limit reached; asking the assistant to summarize progress.',
    '',
    LONG_SUMMARY,
  ].join('\n');

  // 真实场景：普通助手文本帧开头拼上步数上限提示，stderr 为空，进程 exit=1
  parseReasonixStreamLine(
    JSON.stringify({ type: 'message', text: assistantText }),
    callbacks,
    state,
  );
  flushReasonixBuffers(callbacks, state, 'all');

  assert.equal(state.hitStepLimit, true, '助手文本含 Tool round limit reached 必须命中步数上限');
  assert.equal(state.stepLimitNotice, 'Tool round limit reached');
  assert.ok(
    events.some((ev) => ev.kind === 'assistant_msg' && (ev.text ?? '').includes('Tool round limit reached')),
    '助手阶段性总结必须保留为 assistant_msg',
  );

  const diagnosis = diagnoseAgentFailure({
    exitCode: 1,
    errorText: [state.stepLimitNotice, state.lastErrorText].filter(Boolean).join('\n'),
    stderrText: '',
    summaryText: state.lastAssistantText,
    steps: state.steps,
    hitStepLimit: state.hitStepLimit === true,
    hasSessionId: Boolean(state.sessionId),
  });
  assert.notEqual(diagnosis.category, 'unknown', '绝不能再落入未知故障');
  assert.equal(diagnosis.category, 'step_limit');
  assert.equal(diagnosis.hitStepLimit, true);
  assert.match(diagnosis.title, /达到工具轮次上限/);
  assert.ok(
    (diagnosis.rawClue ?? '').includes('Tool round limit reached'),
    'rawClue 必须直出 Tool round limit reached',
  );
  assert.equal(diagnosis.rawClue, 'Tool round limit reached (exit=1)');

  // 端到端适配器：stderr 为空、exit=1、助手文本开头含提示 → step_limit
  const adapter = new ReasonixAdapter({
    staggerMs: 0,
    retryDelayMs: 0,
    maxLockRetries: 0,
    spawnAttempt: () =>
      makeFakeChildProcess(
        [JSON.stringify({ type: 'message', text: assistantText })],
        1,
      ),
  });
  const handle = adapter.run(
    {
      pipelineId: 'p-v222-adapter',
      agentId: 'a-v222-adapter',
      cwd: os.tmpdir(),
      prompt: '测试普通助手文本中的步数上限提示',
      permissionMode: 'accept-edits',
      modelConfig: { adapter: 'reasonix', model: 'deepseek-flash', costTier: 'cheap' },
    },
    {
      onEvent: () => {},
      onSessionId: () => {},
      onMetrics: () => {},
    },
  );
  const result = await handle.promise;
  assert.equal(result.exitCode, 1);
  assert.equal(result.failureDiagnosis?.category, 'step_limit');
  assert.equal(result.failureDiagnosis?.rawClue, 'Tool round limit reached (exit=1)');
});

/* ------------------ 测试 2：精准分类与 rawClue 直出 ------------------ */

test('2. cli_args / killed / command_not_found 精准分类与 rawClue 输出，且 exitSignal 透传到失败诊断', async () => {
  const cliArgs = diagnoseAgentFailure({
    exitCode: 2,
    stderrText: 'error: unknown option --bad-flag',
  });
  assert.equal(cliArgs.category, 'cli_args');
  assert.equal(cliArgs.title, '命令行参数错误');
  assert.match(cliArgs.rawClue ?? '', /unknown option --bad-flag/);

  const invalidArgs = diagnoseAgentFailure({
    exitCode: 1,
    stderrText: 'invalid argument: --max-rounds must be positive',
  });
  assert.equal(invalidArgs.category, 'invalid_args');
  assert.equal(invalidArgs.title, '命令行参数错误');
  assert.match(invalidArgs.rawClue ?? '', /invalid argument: --max-rounds/);

  const killed = diagnoseAgentFailure({
    exitCode: 137,
    exitSignal: 'SIGKILL',
  });
  assert.equal(killed.category, 'killed');
  assert.equal(killed.title, '进程被外部或系统终止');
  assert.equal(killed.rawClue, 'signal=SIGKILL (exit=137)');
  assert.equal(killed.exitSignal, 'SIGKILL');

  const killedByCode = diagnoseAgentFailure({
    exitCode: 137,
    stderrText: 'Killed',
  });
  assert.equal(killedByCode.category, 'killed');
  assert.equal(killedByCode.rawClue, 'signal=SIGKILL (exit=137)');

  const notFound = diagnoseAgentFailure({
    exitCode: 1,
    stderrText: 'spawn reasonix ENOENT',
  });
  assert.equal(notFound.category, 'command_not_found');
  assert.equal(notFound.title, '命令未找到');
  assert.match(notFound.rawClue ?? '', /ENOENT/);

  // 原始线索必须单行且 <= 220 字符
  const longClue = diagnoseAgentFailure({
    exitCode: 7,
    stderrText: `fatal error: ${'x'.repeat(400)}`,
  });
  assert.ok((longClue.rawClue ?? '').length <= 220, 'rawClue 必须截断到 <= 220 字符');
  assert.ok(!(longClue.rawClue ?? '').includes('\n'), 'rawClue 必须是单行');

  // cli-runner 将 Node close 回调的 signal 透传到 WorkerRunResult.exitSignal
  const spawnAttempt: CliSpawnImpl = () => makeFakeChildProcess([], null, 'SIGKILL');
  const adapter = new ReasonixAdapter({
    staggerMs: 0,
    retryDelayMs: 0,
    maxLockRetries: 0,
    spawnAttempt,
  });
  const handle = adapter.run(
    {
      pipelineId: 'p-v222-killed',
      agentId: 'a-v222-killed',
      cwd: os.tmpdir(),
      prompt: '测试进程被 SIGKILL 终止',
      permissionMode: 'accept-edits',
      modelConfig: { adapter: 'reasonix', model: 'deepseek-flash', costTier: 'cheap' },
    },
    {
      onEvent: () => {},
      onSessionId: () => {},
      onMetrics: () => {},
    },
  );
  const result = await handle.promise;
  assert.equal(result.exitCode, 137);
  assert.equal(result.exitSignal, 'SIGKILL');
  assert.equal(result.failureDiagnosis?.category, 'killed');
  assert.equal(result.failureDiagnosis?.rawClue, 'signal=SIGKILL (exit=137)');
});

/* ------------------ 测试 3：续跑再失败自动新开干净子 Agent ------------------ */

test('3. 续跑再次失败时编排器自动放弃旧 sessionId 新开干净子 Agent（同 rootAgentId 链、attempt 递增、不传旧 sessionId）', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v222-fresh-'));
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
          onSession: 'sess-old-v222',
          sessionId: 'sess-old-v222',
          error: 'Tool round limit reached (max_tool_rounds=221)',
          summary: LONG_SUMMARY,
          metrics: { inputTokens: 1200, outputTokens: 300, steps: 221 },
        }),
        (req) => ({
          exitCode: 1,
          onSession: req.resumeSessionId ?? 'sess-old-v222',
          sessionId: req.resumeSessionId ?? 'sess-old-v222',
          error: 'Tool round limit reached (max_tool_rounds=300)',
          summary: LONG_SUMMARY,
          metrics: { inputTokens: 900, outputTokens: 200, steps: 80 },
        }),
        () => ({
          exitCode: 0,
          onSession: 'sess-fresh-v222',
          sessionId: 'sess-fresh-v222',
          summary: '## 全部完成\n\n已基于当前工作区完成剩余任务并汇总。',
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
      title: 'v2.2.2 续跑再失败新开干净实例测试',
      cwd: workDir,
      phase: 'implement',
      prompt: '完成大型模块改造并汇总',
    });
    const pipelineId = started.pipeline.id;

    await waitFor(() => {
      const agents = store.listAgents(pipelineId);
      return (
        agents.length === 3 &&
        agents.every((a) => a.status === 'failed' || a.status === 'completed')
      );
    });

    const agents = store.listAgents(pipelineId);
    assert.equal(agents.length, 3, '第 1 轮失败 → 第 2 轮续跑失败 → 第 3 轮新开干净实例');
    const node1 = agents.find((a) => a.attempt === 1);
    const node2 = agents.find((a) => a.attempt === 2);
    const node3 = agents.find((a) => a.attempt === 3);
    assert.ok(node1 && node2 && node3, '应存在 attempt 1/2/3 三个节点');

    assert.equal(node1!.id, started.agent.id);
    assert.equal(node1!.status, 'failed');
    assert.equal(node1!.failureDiagnosis?.category, 'step_limit');

    // 第 2 轮：首次触达 step_limit → 走 --resume 接力续跑
    assert.equal(node2!.status, 'failed');
    assert.equal(node2!.edgeKind, 'resume');
    assert.deepEqual(node2!.parentNodeIds, [node1!.id]);
    assert.equal(node2!.rootAgentId, node1!.id);
    assert.equal(node2!.failureDiagnosis?.category, 'step_limit');

    // 第 3 轮：续跑再失败 → 放弃旧 sessionId，新开干净子 Agent（同 rootAgentId 链、attempt 递增）
    assert.equal(node3!.status, 'completed');
    assert.equal(node3!.attempt, 3);
    assert.equal(node3!.edgeKind, 'retry');
    assert.equal(node3!.rootAgentId, node1!.id);
    assert.deepEqual(node3!.parentNodeIds, [node2!.id]);
    assert.match(node3!.edgeLabel ?? '', /新开干净实例重试/);
    assert.equal(node3!.sessionId, 'sess-fresh-v222');

    assert.equal(calls.length, 3);
    assert.equal(calls[0].resumeSessionId, undefined, '首轮不应带 --resume');
    assert.equal(calls[1].resumeSessionId, 'sess-old-v222', '首次续跑应携带旧会话');
    assert.equal(
      calls[2].resumeSessionId,
      undefined,
      '续跑再次失败必须放弃旧 sessionId，不向新子 Agent 传入旧会话',
    );

    const events = store.listEvents(pipelineId);
    assert.ok(
      events.some(
        (ev) =>
          (ev.title ?? '').includes('新开干净实例重试') ||
          (ev.text ?? '').includes('新开干净实例重试'),
      ),
      '事件日志必须备注「新开干净实例重试」',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
