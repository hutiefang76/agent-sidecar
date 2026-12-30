import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunRequest,
} from '../src/adapters/registry.js';
import {
  CwdStartStagger,
  isReasonixSessionLockError,
  ReasonixAdapter,
} from '../src/adapters/reasonix.js';
import type { GateRunner } from '../src/core/gates.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type { TraceSpan } from '../src/shared/types.js';

interface MockMetrics {
  inputTokens: number;
  outputTokens: number;
  steps?: number;
}

function createMockLocalAdapter(id: string, metrics: MockMetrics): WorkerAdapter {
  return {
    id,
    displayName: `Mock ${id}`,
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: false,
      metrics: true,
      thinking: false,
    },
    run(req, callbacks) {
      callbacks.onSessionId(`mock-${id}-${req.agentId}`);
      callbacks.onMetrics({
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        steps: metrics.steps ?? 2,
      });
      callbacks.onEvent({ kind: 'assistant_msg', text: `完成: ${req.prompt.slice(0, 30)}` });
      return {
        promise: Promise.resolve({
          exitCode: 0,
          sessionId: `mock-${id}-${req.agentId}`,
          summary: 'Mock 轮次完成',
        }),
        abort() {},
      };
    },
  };
}

function createMockGateRunner(options: { passed: boolean; outputTail?: string }): GateRunner {
  let index = 0;
  return {
    async run(params: { name: string; command: string; cwd: string; timeoutMs?: number }) {
      index += 1;
      return {
        id: `gate-phase5-${index}`,
        name: params.name,
        command: params.command,
        passed: options.passed,
        exitCode: options.passed ? 0 : 1,
        durationMs: 12,
        outputTail:
          options.outputTail ?? (options.passed ? 'all good' : 'gate failed'),
        ts: new Date().toISOString(),
      };
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`等待条件超时（${timeoutMs}ms）`);
}

function findTracesFile(root: string): string | undefined {
  const direct = path.join(root, 'traces.jsonl');
  if (fs.existsSync(direct)) return direct;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === 'traces.jsonl') return full;
    }
  }
  return undefined;
}

function readTraceSpans(root: string): { file: string; spans: TraceSpan[] } {
  const file = findTracesFile(root) ?? path.join(root, 'traces.jsonl');
  if (!fs.existsSync(file)) return { file, spans: [] };
  const spans: TraceSpan[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      spans.push(JSON.parse(trimmed) as TraceSpan);
    } catch {
      // 跳过异常半行
    }
  }
  return { file, spans };
}

interface ToolWithMeta {
  name: string;
  title?: string;
  _meta?: Record<string, unknown>;
  inputSchema?: { properties?: Record<string, unknown> };
}

function firstText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

function createRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(
    createMockLocalAdapter('reasonix', { inputTokens: 400, outputTokens: 80 }),
  );
  registry.register(
    createMockLocalAdapter('codex', { inputTokens: 9000, outputTokens: 1000 }),
  );
  return registry;
}

/* ------------------ 测试 1：链路追踪与一键关闭 ------------------ */

test('1. 链路追踪默认写入 traces.jsonl（agent_turn / gate），关闭后零新增', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase5-trace-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createRegistry(),
      gateRunner: createMockGateRunner({ passed: true }),
    });

    const initialCfg = orch.getTelemetryConfig();
    assert.equal(initialCfg.traceEnabled, true, '链路追踪默认应开启');

    const { pipeline, agent } = await orch.spawnAgent({
      title: '链路追踪测试',
      cwd: tmpData,
      phase: 'implement',
      prompt: '实现订单导出功能',
    });
    await waitFor(() => store.getAgent(agent.id)?.status === 'completed');
    await orch.runGate({ pipelineId: pipeline.id, name: '单元测试', command: 'npm test' });

    await waitFor(
      () =>
        readTraceSpans(tmpData).spans.some((s) => s.kind === 'agent_turn') &&
        readTraceSpans(tmpData).spans.some((s) => s.kind === 'gate'),
    );

    const first = readTraceSpans(tmpData);
    const kinds = first.spans.map((s) => s.kind);
    assert.ok(first.spans.length > 0, 'traces.jsonl 应写入 Span');
    assert.ok(kinds.includes('agent_turn'), '应包含 agent_turn Span');
    assert.ok(kinds.includes('gate'), '应包含 gate Span');
    assert.ok(
      first.spans.every((s) => s.pipelineId === pipeline.id),
      'Span 应归属当前流水线',
    );
    const countBefore = first.spans.length;

    // 一键关闭链路追踪
    const disabled = orch.updateTelemetryConfig({ traceEnabled: false });
    assert.equal(disabled.traceEnabled, false, 'updateTelemetryConfig 应返回最新开关状态');
    assert.equal(orch.getTelemetryConfig().traceEnabled, false);

    const second = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      prompt: '关闭追踪后再执行一次',
    });
    await waitFor(() => store.getAgent(second.agent.id)?.status === 'completed');
    await orch.runGate({
      pipelineId: pipeline.id,
      name: '单元测试（关闭追踪）',
      command: 'npm test',
    });
    // 给可能存在的异步落盘留出时间，确认确实零写入
    await new Promise((resolve) => setTimeout(resolve, 80));

    const after = readTraceSpans(tmpData);
    assert.equal(after.file, first.file, '应写入同一个 traces.jsonl');
    assert.equal(
      after.spans.length,
      countBefore,
      '关闭 traceEnabled 后 traces.jsonl 不得新增任何 Span',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：0-Token 测评打分与关闭 ------------------ */

test('2. 0-Token 测评：省流+全通过拿高分，超支+失败门禁产生告警与建议，关闭后不返回报告', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase5-eval-'));
  try {
    const store = new JsonlRunStore(tmpData);
    let gatePass = true;
    const gateRunner: GateRunner = {
      async run(params: { name: string; command: string; cwd: string; timeoutMs?: number }) {
        return {
          id: `gate-phase5-eval-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: params.name,
          command: params.command,
          passed: gatePass,
          exitCode: gatePass ? 0 : 1,
          durationMs: 15,
          outputTail: gatePass
            ? 'all tests passed'
            : 'AssertionError: expected 200 but got 500',
          ts: new Date().toISOString(),
        };
      },
    };
    const orch = new OrchestratorService({
      store,
      adapters: createRegistry(),
      gateRunner,
    });

    // 场景 A：高省流（ratio-10 便宜执行）+ 门禁全通过
    const goodPipeline = orch.createPipeline({
      title: '省流通过',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    const goodSpawn = await orch.spawnAgent({
      pipelineId: goodPipeline.id,
      phase: 'implement',
      prompt: '低耗实现一个小功能',
    });
    await waitFor(() => store.getAgent(goodSpawn.agent.id)?.status === 'completed');
    gatePass = true;
    await orch.runGate({
      pipelineId: goodPipeline.id,
      name: '单元测试',
      command: 'npm test',
    });

    const goodPayload = orch.getTraceAndEval(goodPipeline.id);
    assert.ok(goodPayload.evalReport, '开启测评时应返回 evalReport');
    const goodReport = goodPayload.evalReport!;
    assert.equal(goodReport.pipelineId, goodPipeline.id);
    assert.equal(goodReport.checks.length, 6, '应包含 6 条检查项');
    assert.ok(
      goodReport.grade === 'A' || goodReport.grade === 'B',
      `高省流+门禁全通过应为 A/B 档，实际 ${goodReport.grade}（${goodReport.overallScore} 分）`,
    );
    assert.ok(
      goodReport.overallScore >= 75,
      `高省流+门禁全通过应为高分，实际 ${goodReport.overallScore}`,
    );

    // 场景 B：超支（ratio-1 档位却派发强模型 reviewer-codex）+ 门禁失败
    const badPipeline = orch.createPipeline({
      title: '超支失败',
      cwd: tmpData,
      profileId: 'ratio-1',
    });
    const badSpawn = await orch.spawnAgent({
      pipelineId: badPipeline.id,
      phase: 'review',
      roleId: 'reviewer-codex',
      prompt: '强模型深度审核',
    });
    await waitFor(() => store.getAgent(badSpawn.agent.id)?.status === 'completed');
    gatePass = false;
    await orch.runGate({
      pipelineId: badPipeline.id,
      name: '单元测试',
      command: 'npm test',
    });

    const badPayload = orch.getTraceAndEval(badPipeline.id);
    assert.ok(badPayload.evalReport, '开启测评时应返回 evalReport');
    const badReport = badPayload.evalReport!;
    assert.ok(badReport.alerts.length > 0, '超支+失败门禁应产生告警');
    assert.ok(badReport.suggestions.length > 0, '超支+失败门禁应产生优化建议');
    assert.ok(
      badReport.overallScore < goodReport.overallScore,
      `超支+失败门禁得分应低于省流+全通过（${badReport.overallScore} vs ${goodReport.overallScore}）`,
    );

    // 关闭 0-Token 测评
    orch.updateTelemetryConfig({ evalEnabled: false });
    const offPayload = orch.getTraceAndEval(badPipeline.id);
    assert.equal(offPayload.telemetry.evalEnabled, false);
    assert.equal(offPayload.evalReport, undefined, '关闭 evalEnabled 后不返回 evalReport');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：跨会话监控与关闭拦截 ------------------ */

test('3. 跨会话监控同时汇总 conv-A / conv-B，关闭后返回 { enabled: false, sessions: [] }', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase5-monitor-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createRegistry(),
      gateRunner: createMockGateRunner({ passed: true }),
    });

    const pipelineA = orch.createPipeline({
      title: 'A 会话任务',
      cwd: tmpData,
      conversationId: 'conv-A',
      conversationTitle: '会话 A',
    });
    const pipelineB = orch.createPipeline({
      title: 'B 会话任务',
      cwd: tmpData,
      conversationId: 'conv-B',
      conversationTitle: '会话 B',
    });

    const spawnA = await orch.spawnAgent({
      pipelineId: pipelineA.id,
      phase: 'implement',
      prompt: '实现 A 会话功能',
      conversationId: 'conv-A',
      conversationTitle: '会话 A',
    });
    const spawnB = await orch.spawnAgent({
      pipelineId: pipelineB.id,
      phase: 'implement',
      prompt: '实现 B 会话功能',
      conversationId: 'conv-B',
      conversationTitle: '会话 B',
    });
    await waitFor(() => store.getAgent(spawnA.agent.id)?.status === 'completed');
    await waitFor(() => store.getAgent(spawnB.agent.id)?.status === 'completed');

    const monitor = orch.monitorSessions();
    assert.equal(monitor.enabled, true, '默认应开启跨会话监控');
    const ids = monitor.sessions.map((s) => s.conversationId);
    assert.ok(ids.includes('conv-A'), '监控应包含 conv-A');
    assert.ok(ids.includes('conv-B'), '监控应包含 conv-B');
    assert.ok(monitor.sessions.length >= 2, '应同时汇总两个会话');

    const entryA = monitor.sessions.find((s) => s.conversationId === 'conv-A');
    assert.ok(entryA, '应存在 conv-A 汇总项');
    assert.equal(entryA!.conversationTitle, '会话 A');
    assert.equal(entryA!.activePipelineId, pipelineA.id);
    assert.ok(entryA!.pipelineCount >= 1);
    assert.ok(entryA!.totalTokens > 0, '应汇总会话 Token 消耗');

    const entryB = monitor.sessions.find((s) => s.conversationId === 'conv-B');
    assert.ok(entryB, '应存在 conv-B 汇总项');
    assert.equal(entryB!.conversationTitle, '会话 B');
    assert.equal(entryB!.activePipelineId, pipelineB.id);

    // 关闭跨会话监控后应被拦截
    orch.updateTelemetryConfig({ crossSessionMonitorEnabled: false });
    const off = orch.monitorSessions();
    assert.deepEqual(off, { enabled: false, sessions: [] });
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：MCP 工具注册校验 ------------------ */

test('4. MCP 注册 monitor_sessions / trace_eval_report / telemetry_configure / ui_get_trace_eval，且仅 workbench_open 声明 aux_pane', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase5-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createRegistry(),
      gateRunner: createMockGateRunner({ passed: true }),
    });

    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase5-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((t) => t.name);

    for (const expected of [
      'monitor_sessions',
      'trace_eval_report',
      'telemetry_configure',
      'ui_get_trace_eval',
    ]) {
      assert.ok(names.includes(expected), `应注册工具 ${expected}`);
    }

    // 模型可见工具不得声明 ui.visibility / ui.resourceUri
    for (const name of ['monitor_sessions', 'trace_eval_report', 'telemetry_configure']) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `应存在 ${name}`);
      const ui = tool!._meta?.ui as
        | { visibility?: string[]; resourceUri?: string }
        | undefined;
      assert.equal(ui?.visibility, undefined, `${name} 应对模型可见`);
      assert.equal(ui?.resourceUri, undefined, `${name} 不得声明 ui.resourceUri`);
    }

    // ui_get_trace_eval 仅 UI 可见且不声明 resourceUri
    const uiTool = tools.find((t) => t.name === 'ui_get_trace_eval');
    assert.ok(uiTool, '应存在 ui_get_trace_eval');
    const uiMeta = uiTool!._meta?.ui as
      | { visibility?: string[]; resourceUri?: string }
      | undefined;
    assert.deepEqual(uiMeta?.visibility, ['app'], 'ui_get_trace_eval 应为仅 UI 可见');
    assert.equal(uiMeta?.resourceUri, undefined, 'ui_get_trace_eval 不得声明 ui.resourceUri');

    // 参数 schema 校验
    assert.ok(
      tools.find((t) => t.name === 'monitor_sessions')?.inputSchema?.properties?.activeOnly,
      'monitor_sessions 应包含 activeOnly 参数',
    );
    assert.ok(
      tools.find((t) => t.name === 'monitor_sessions')?.inputSchema?.properties?.includeEval,
      'monitor_sessions 应包含 includeEval 参数',
    );
    assert.ok(
      tools.find((t) => t.name === 'monitor_sessions')?.inputSchema?.properties?.limit,
      'monitor_sessions 应包含 limit 参数',
    );
    assert.ok(
      tools.find((t) => t.name === 'trace_eval_report')?.inputSchema?.properties?.pipelineId,
      'trace_eval_report 应包含 pipelineId 参数',
    );
    for (const key of ['traceEnabled', 'evalEnabled', 'crossSessionMonitorEnabled']) {
      assert.ok(
        tools.find((t) => t.name === 'telemetry_configure')?.inputSchema?.properties?.[key],
        `telemetry_configure 应包含 ${key} 参数`,
      );
    }

    // 依然只有 workbench_open 声明右侧 aux_pane 入口（无 global）与 ui.resourceUri
    const entrypointTools = tools.filter((t) => {
      const antigravity = t._meta?.['com.google.antigravity/ui'] as
        | { entrypoints?: unknown[] }
        | undefined;
      return Array.isArray(antigravity?.entrypoints);
    });
    assert.deepEqual(
      entrypointTools.map((t) => t.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 entrypoints',
    );
    const openTool = tools.find((t) => t.name === 'workbench_open');
    assert.ok(openTool, '应存在 workbench_open');
    const antigravity = openTool!._meta?.['com.google.antigravity/ui'] as
      | { entrypoints?: Array<Record<string, unknown>> }
      | undefined;
    const entrypoints = antigravity?.entrypoints ?? [];
    assert.equal(entrypoints.length, 1, '仅应包含 1 个右侧辅助面板入口');
    assert.ok(
      entrypoints.every((e) => e.type === 'aux_pane'),
      '入口类型应为 aux_pane',
    );
    assert.ok(
      !entrypoints.some((e) => e.type === 'global'),
      '不得再声明 global 入口',
    );

    const resourceUriTools = tools.filter((t) => {
      const ui = t._meta?.ui as { resourceUri?: string } | undefined;
      return typeof ui?.resourceUri === 'string';
    });
    assert.deepEqual(
      resourceUriTools.map((t) => t.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 ui.resourceUri',
    );

    // 新工具可正常调用：关闭跨会话监控后 monitor_sessions 给出明确提示
    const configureRes = await client.callTool({
      name: 'telemetry_configure',
      arguments: { crossSessionMonitorEnabled: false },
    });
    assert.match(firstText(configureRes), /跨会话监控：关/);
    const monitorRes = await client.callTool({
      name: 'monitor_sessions',
      arguments: {},
    });
    assert.match(
      firstText(monitorRes),
      /跨会话监控已关闭（可通过 telemetry_configure 开启）/,
    );
    const uiRes = await client.callTool({
      name: 'ui_get_trace_eval',
      arguments: {},
    });
    const uiPayload = uiRes.structuredContent as
      | { telemetry?: { crossSessionMonitorEnabled?: boolean }; spans?: unknown[] }
      | undefined;
    assert.equal(uiPayload?.telemetry?.crossSessionMonitorEnabled, false);
    assert.ok(Array.isArray(uiPayload?.spans), 'ui_get_trace_eval 应返回 spans 数组');
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：Reasonix 并发启动错峰 ------------------ */

test('5. CwdStartStagger：同目录并发启动按 gapMs 错峰，不同目录并行不阻塞', async () => {
  const gapMs = 80;
  const stagger = new CwdStartStagger(gapMs);
  const base = path.join(os.tmpdir(), 'pinhaofan-stagger');

  // 同目录并发两次 acquire：第二次至少晚 gapMs 才被放行
  const sameDir = path.join(base, 'x');
  const times: number[] = [];
  const t0 = Date.now();
  const first = stagger.acquire(sameDir).then(() => times.push(Date.now() - t0));
  const second = stagger.acquire(sameDir).then(() => times.push(Date.now() - t0));
  await Promise.all([first, second]);
  times.sort((a, b) => a - b);
  assert.ok(
    times[1] - times[0] >= gapMs - 20,
    `同目录连续启动应错峰至少 ${gapMs}ms，实际间隔 ${times[1] - times[0]}ms`,
  );

  // 不同目录首次启动并行放行，不互相阻塞
  const t1 = Date.now();
  await Promise.all([
    stagger.acquire(path.join(base, 'c')),
    stagger.acquire(path.join(base, 'd')),
  ]);
  const parallelElapsed = Date.now() - t1;
  assert.ok(
    parallelElapsed < gapMs,
    `不同目录启动不应互相阻塞，实际耗时 ${parallelElapsed}ms`,
  );
});

/* ------------------ 测试 6：Reasonix 会话锁冲突自动退避重试 ------------------ */

test('6. isReasonixSessionLockError 识别锁冲突；ReasonixAdapter 遇锁冲突自动退避重试 1 次，abort 可中断退避', async () => {
  assert.equal(
    isReasonixSessionLockError(
      'Error: this session is in use by another Reasonix window or process',
    ),
    true,
    '应识别会话锁冲突文案',
  );
  assert.equal(isReasonixSessionLockError('all good'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-reasonix-lock-'));
  const prevJs = process.env.PINHAOFAN_REASONIX_JS;
  try {
    const retryScript = path.join(tmpDir, 'retry-reasonix.mjs');
    const retryCount = path.join(tmpDir, 'retry-count.txt');
    fs.writeFileSync(
      retryScript,
      `import fs from 'node:fs';
const countFile = ${JSON.stringify(retryCount)};
let n = 0;
try { n = Number(fs.readFileSync(countFile, 'utf8')) || 0; } catch {}
fs.writeFileSync(countFile, String(n + 1));
if (n === 0) {
  process.stderr.write('Error: this session is in use by another Reasonix window or process\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ kind: 'result', result: '重试后成功', session_id: 'sess-retry-ok' }) + '\\n');
process.exit(0);
`,
      'utf8',
    );
    process.env.PINHAOFAN_REASONIX_JS = retryScript;

    const request: WorkerRunRequest = {
      pipelineId: 'p-lock',
      agentId: 'a-lock',
      cwd: tmpDir,
      prompt: '你好',
      permissionMode: 'accept-edits',
      modelConfig: { adapter: 'reasonix', model: 'deepseek-flash', costTier: 'cheap' },
    };
    const adapter = new ReasonixAdapter({ staggerMs: 10, retryDelayMs: 20, maxLockRetries: 1 });
    const events: string[] = [];
    const handle = adapter.run(request, {
      onEvent: (e) => {
        events.push(`${e.kind}:${e.title ?? ''}`);
      },
      onSessionId: () => {},
      onMetrics: () => {},
    });
    const result = await handle.promise;
    assert.equal(result.exitCode, 0, '锁冲突重试后应成功');
    assert.equal(result.sessionId, 'sess-retry-ok');
    assert.equal(result.summary, '重试后成功');
    assert.ok(
      events.includes('status_changed:Reasonix 会话锁冲突，自动退避重试'),
      `应发出锁冲突重试状态事件，实际事件：${events.join(', ')}`,
    );
    assert.equal(
      fs.readFileSync(retryCount, 'utf8').trim(),
      '2',
      '锁冲突后应恰好重试 1 次（共启动 2 次）',
    );

    // abort() 可中断退避等待，且不再发起第二次启动
    const lockScript = path.join(tmpDir, 'always-lock-reasonix.mjs');
    const lockCount = path.join(tmpDir, 'always-lock-count.txt');
    fs.writeFileSync(
      lockScript,
      `import fs from 'node:fs';
const countFile = ${JSON.stringify(lockCount)};
let n = 0;
try { n = Number(fs.readFileSync(countFile, 'utf8')) || 0; } catch {}
fs.writeFileSync(countFile, String(n + 1));
process.stderr.write('Error: this session is in use by another Reasonix window or process\\n');
process.exit(1);
`,
      'utf8',
    );
    process.env.PINHAOFAN_REASONIX_JS = lockScript;

    let markStatus: (() => void) | undefined;
    const statusSeen = new Promise<void>((resolve) => {
      markStatus = resolve;
    });
    const slowAdapter = new ReasonixAdapter({
      staggerMs: 10,
      retryDelayMs: 5000,
      maxLockRetries: 1,
    });
    const slowHandle = slowAdapter.run(request, {
      onEvent: (e) => {
        if (e.kind === 'status_changed') markStatus?.();
      },
      onSessionId: () => {},
      onMetrics: () => {},
    });
    await statusSeen;
    const abortStarted = Date.now();
    slowHandle.abort();
    const abortedResult = await slowHandle.promise;
    const abortElapsed = Date.now() - abortStarted;
    assert.equal(abortedResult.exitCode, 130, 'abort 后应返回退出码 130');
    assert.ok(
      abortElapsed < 1000,
      `abort 应立即中断退避等待，实际耗时 ${abortElapsed}ms`,
    );
    assert.equal(
      fs.readFileSync(lockCount, 'utf8').trim(),
      '1',
      'abort 后不应再发起第二次启动',
    );
  } finally {
    if (prevJs === undefined) delete process.env.PINHAOFAN_REASONIX_JS;
    else process.env.PINHAOFAN_REASONIX_JS = prevJs;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
