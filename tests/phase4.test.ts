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
} from '../src/adapters/registry.js';
import type { GateRunner } from '../src/core/gates.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import {
  AntigravitySessionSource,
  CodexSessionSource,
} from '../src/core/sessions.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';

interface AdapterCall {
  adapterId: string;
  prompt: string;
  agentId: string;
  model: string;
}

function createMockLocalAdapter(id: string, calls: AdapterCall[]): WorkerAdapter {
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
      calls.push({
        adapterId: id,
        prompt: req.prompt,
        agentId: req.agentId,
        model: req.modelConfig.model,
      });
      callbacks.onSessionId(`mock-${id}-${req.agentId}`);
      callbacks.onMetrics({ inputTokens: 400, outputTokens: 80, steps: 2 });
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

function createMockGateRunner(
  script: Array<{ passed: boolean; exitCode?: number; outputTail?: string }>,
): { runner: GateRunner; calls: Array<{ name: string; command: string; cwd: string }> } {
  const calls: Array<{ name: string; command: string; cwd: string }> = [];
  let index = 0;
  return {
    calls,
    runner: {
      async run(params: { name: string; command: string; cwd: string; timeoutMs?: number }) {
        calls.push({ name: params.name, command: params.command, cwd: params.cwd });
        const step = script[Math.min(index, script.length - 1)] ?? { passed: true };
        index += 1;
        return {
          id: `gate-mock-${index}`,
          name: params.name,
          command: params.command,
          passed: step.passed,
          exitCode: step.exitCode ?? (step.passed ? 0 : 1),
          durationMs: 10,
          outputTail: step.outputTail ?? (step.passed ? 'all good' : 'gate failed'),
          ts: new Date().toISOString(),
        };
      },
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

/* ------------------ 测试 1：CodexSessionSource(CODEX_HOME) 与 AntigravitySessionSource ------------------ */

test('1. CodexSessionSource 优先使用 CODEX_HOME 且 AntigravitySessionSource 可从 brain 提取会话与摘要', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase4-sessions-'));
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    // ---- CodexSessionSource 优先使用 CODEX_HOME ----
    const codexHome = path.join(tmpRoot, 'codex-home');
    const codexSessionsDir = path.join(codexHome, 'sessions', '2026', '12', '25');
    fs.mkdirSync(codexSessionsDir, { recursive: true });
    const codexFile = path.join(codexSessionsDir, 'rollout-codex-env-1.jsonl');
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { session_id: 'codex-env-1', cwd: 'D:/proj/demo' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '修复登录超时' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '已定位并修复登录超时' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    process.env.CODEX_HOME = codexHome;

    const codexSource = new CodexSessionSource();
    const codexSessions = await codexSource.listRecentSessions(10);
    assert.equal(codexSessions.length, 1);
    assert.equal(codexSessions[0].source, 'codex');
    assert.equal(codexSessions[0].sessionId, 'codex-env-1');
    assert.equal(codexSessions[0].cwd, 'D:/proj/demo');
    assert.match(codexSessions[0].title, /修复登录超时/);
    assert.match(codexSessions[0].preview ?? '', /已定位并修复登录超时/);

    const codexDigest = await codexSource.loadSessionDigest('codex-env-1');
    assert.ok(codexDigest);
    assert.match(codexDigest, /Codex 会话摘要/);
    assert.ok(codexDigest.length <= 600, `Codex 摘要应 <= 600，实际 ${codexDigest.length}`);

    // 显式传入的 sessionsRoot 仍优先于 CODEX_HOME（保留向后兼容）
    const explicitRoot = path.join(tmpRoot, 'explicit-codex');
    fs.mkdirSync(explicitRoot, { recursive: true });
    const explicitSource = new CodexSessionSource(explicitRoot);
    assert.deepEqual(await explicitSource.listRecentSessions(10), []);

    // ---- AntigravitySessionSource ----
    const brainRoot = path.join(tmpRoot, 'brain');
    const writeTranscript = (convId: string, lines: unknown[], mtime: Date) => {
      const logDir = path.join(brainRoot, convId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const file = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
      fs.utimesSync(file, mtime, mtime);
      return file;
    };

    writeTranscript(
      'conv-alpha',
      [
        {
          type: 'USER_INPUT',
          cwd: 'D:/proj/antigravity',
          model: 'gemini-4-neon',
          content: [{ type: 'text', text: '帮我实现登录限流' }],
        },
        {
          type: 'PLANNER_RESPONSE',
          content: [{ type: 'text', text: '已实现登录限流并补充单元测试' }],
        },
      ],
      new Date('2026-12-25T10:00:00.000Z'),
    );
    writeTranscript(
      'conv-beta',
      [
        { type: 'user_message', content: '检查数据库迁移脚本' },
        { type: 'agent_message', content: '迁移脚本检查完毕' },
      ],
      new Date('2026-12-25T09:00:00.000Z'),
    );
    // 没有 transcript 的目录应被安全跳过
    fs.mkdirSync(path.join(brainRoot, 'conv-empty', '.system_generated', 'logs'), {
      recursive: true,
    });

    const antigravity = new AntigravitySessionSource(brainRoot);
    const sessions = await antigravity.listRecentSessions(10);
    assert.equal(sessions.length, 2);
    assert.deepEqual(
      sessions.map((s) => s.sessionId),
      ['conv-alpha', 'conv-beta'],
      '应按 transcript 修改时间降序排列',
    );
    const alpha = sessions[0];
    assert.equal(alpha.source, 'antigravity');
    assert.equal(alpha.cwd, 'D:/proj/antigravity');
    assert.equal(alpha.model, 'gemini-4-neon');
    assert.match(alpha.title, /帮我实现登录限流/);
    assert.match(alpha.preview ?? '', /已实现登录限流并补充单元测试/);

    // limit 限制
    const limited = await antigravity.listRecentSessions(1);
    assert.equal(limited.length, 1);
    assert.equal(limited[0].sessionId, 'conv-alpha');

    // 压缩摘要（<= 600 字）
    const alphaDigest = await antigravity.loadSessionDigest('conv-alpha');
    assert.ok(alphaDigest);
    assert.match(alphaDigest, /Antigravity 会话摘要/);
    assert.match(alphaDigest, /conv-alpha/);
    assert.match(alphaDigest, /帮我实现登录限流/);
    assert.match(alphaDigest, /已实现登录限流并补充单元测试/);
    assert.ok(
      alphaDigest.length <= 600,
      `Antigravity 摘要应 <= 600，实际 ${alphaDigest.length}`,
    );

    // 不存在/路径穿越的会话安全返回 undefined
    assert.equal(await antigravity.loadSessionDigest('conv-not-exist'), undefined);
    assert.equal(await antigravity.loadSessionDigest('../conv-alpha'), undefined);

    // brainRoot 不存在时安全返回空
    const missing = new AntigravitySessionSource(path.join(tmpRoot, 'no-such-brain'));
    assert.deepEqual(await missing.listRecentSessions(10), []);
    assert.equal(await missing.loadSessionDigest('conv-alpha'), undefined);
  } finally {
    if (prevCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = prevCodexHome;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：runAutonomousLoop 完整闭环与拼好饭升级 ------------------ */

test('2. runAutonomousLoop 门禁失败自动 repair 后通过收口 completed，连续失败触发拼好饭升级并收口 failed', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase4-loop-'));
  try {
    // ---- 场景 A：首轮门禁失败 -> 第 1 轮 repair -> 第 2 次门禁通过 -> completed ----
    const dataA = path.join(tmpRoot, 'data-a');
    const storeA = new JsonlRunStore(dataA);
    const callsA: AdapterCall[] = [];
    const registryA = new AdapterRegistry();
    registryA.register(createMockLocalAdapter('reasonix', callsA));
    registryA.register(createMockLocalAdapter('codex', callsA));
    const gateA = createMockGateRunner([
      {
        passed: false,
        exitCode: 1,
        outputTail: 'AssertionError: expected 2 to equal 3\n    at src/login.test.ts:42',
      },
      { passed: true, exitCode: 0, outputTail: 'all tests passed' },
    ]);
    const orchA = new OrchestratorService({
      store: storeA,
      adapters: registryA,
      gateRunner: gateA.runner,
    });

    const startedA = await orchA.runAutonomousLoop({
      title: '自治闭环收敛测试',
      cwd: dataA,
      profileId: 'ratio-10',
      prompt: '实现登录限流中间件',
      gateName: '单元测试',
      gateCommand: 'npm test',
      maxRepairRounds: 2,
    });
    assert.ok(startedA.initialAgentId.startsWith('ag-'));
    assert.equal(startedA.pipeline.profileId, 'ratio-10');
    const initialAgent = storeA.getAgent(startedA.initialAgentId);
    assert.ok(initialAgent);
    assert.equal(initialAgent.phase, 'implement');
    assert.equal(initialAgent.roleId, 'executor-deepseek', '首轮应按档位自动选角，不传 roleId');

    await waitFor(() => storeA.getPipeline(startedA.pipeline.id)?.status === 'completed');

    const pipelineA = storeA.getPipeline(startedA.pipeline.id);
    assert.ok(pipelineA);
    assert.equal(pipelineA.status, 'completed');

    const agentsA = pipelineA.agentIds.map((id) => {
      const agent = storeA.getAgent(id);
      assert.ok(agent, `应存在子 Agent ${id}`);
      return agent;
    });
    assert.equal(agentsA.length, 2, '应为 首轮 implement + 1 轮 repair');
    assert.equal(agentsA[0].id, startedA.initialAgentId);
    assert.equal(agentsA[1].phase, 'repair');
    assert.equal(agentsA[1].roleId, 'executor-deepseek');
    assert.equal(agentsA[1].adapter, 'reasonix');
    assert.match(agentsA[1].userPrompt, /自动修复第 1\/2 轮/);
    assert.match(agentsA[1].userPrompt, /AssertionError: expected 2 to equal 3/);

    assert.equal(gateA.calls.length, 2);
    assert.equal(gateA.calls[0].name, '单元测试');
    assert.equal(gateA.calls[0].command, 'npm test');
    assert.equal(gateA.calls[0].cwd, dataA);
    assert.equal(pipelineA.gates.length, 2);
    assert.equal(pipelineA.gates[0].passed, false);
    assert.equal(pipelineA.gates[1].passed, true);

    const eventsA = storeA.listEvents(pipelineA.id, 0, 500);
    const greenLight = eventsA.find(
      (e) =>
        e.kind === 'status_changed' &&
        /绿灯收口/.test(e.title ?? '') &&
        /completed/.test(e.text ?? ''),
    );
    assert.ok(greenLight, '门禁通过应记录 status_changed 绿灯收口事件');
    assert.equal(greenLight.agentId, agentsA[1].id, '收口事件应锚定到最新子 Agent');

    // ---- 场景 B：门禁持续失败 -> 第 2 轮 repair 达 ratio-10 阈值(2) 自动升级 executor-codex -> failed ----
    const dataB = path.join(tmpRoot, 'data-b');
    const storeB = new JsonlRunStore(dataB);
    const callsB: AdapterCall[] = [];
    const registryB = new AdapterRegistry();
    registryB.register(createMockLocalAdapter('reasonix', callsB));
    registryB.register(createMockLocalAdapter('codex', callsB));
    const gateB = createMockGateRunner([
      { passed: false, exitCode: 1, outputTail: 'compile error: cannot find name foo' },
    ]);
    const orchB = new OrchestratorService({
      store: storeB,
      adapters: registryB,
      gateRunner: gateB.runner,
    });

    const startedB = await orchB.runAutonomousLoop({
      title: '连续失败升级测试',
      cwd: dataB,
      profileId: 'ratio-10',
      prompt: '修复复杂并发缺陷',
      gateName: '编译',
      gateCommand: 'npm run build',
      maxRepairRounds: 2,
    });

    await waitFor(() => storeB.getPipeline(startedB.pipeline.id)?.status === 'failed');

    const pipelineB = storeB.getPipeline(startedB.pipeline.id);
    assert.ok(pipelineB);
    assert.equal(pipelineB.status, 'failed');

    const agentsB = pipelineB.agentIds.map((id) => {
      const agent = storeB.getAgent(id);
      assert.ok(agent, `应存在子 Agent ${id}`);
      return agent;
    });
    assert.equal(agentsB.length, 3, '应为 首轮 implement + 2 轮 repair');
    assert.equal(agentsB[0].phase, 'implement');
    assert.equal(agentsB[0].roleId, 'executor-deepseek');
    assert.equal(agentsB[1].phase, 'repair');
    assert.equal(agentsB[1].roleId, 'executor-deepseek', '第 1 轮修复未达阈值，仍由便宜模型执行');
    assert.equal(agentsB[2].phase, 'repair');
    assert.equal(agentsB[2].roleId, 'executor-codex', '连续失败达 ratio-10 阈值(2) 后自动升级');
    assert.equal(agentsB[2].adapter, 'codex');
    assert.equal(agentsB[2].costTier, 'standard');

    assert.equal(gateB.calls.length, 3, '首轮 + 2 轮修复各跑一次门禁');
    const eventsB = storeB.listEvents(pipelineB.id, 0, 500);
    const escalateEvent = eventsB.find((e) => /触发升级路由/.test(e.text ?? ''));
    assert.ok(escalateEvent, '应记录触发升级路由事件');
    const needHuman = eventsB.find(
      (e) =>
        e.kind === 'status_changed' &&
        /人工|主 AI/.test(`${e.title ?? ''} ${e.text ?? ''}`),
    );
    assert.ok(needHuman, '耗尽修复轮数后应记录需要人工/主 AI 介入的事件');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：MCP 工具注册与元数据边界 ------------------ */

interface ToolWithMeta {
  name: string;
  title?: string;
  _meta?: Record<string, unknown>;
  inputSchema?: { properties?: Record<string, unknown> };
}

function firstText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : [];
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

test('3. createPinhaofanMcpServer 注册 pipeline_run_loop 且依然只有 workbench_open 声明 entrypoints', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase4-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: AdapterCall[] = [];
    const registry = new AdapterRegistry();
    registry.register(createMockLocalAdapter('reasonix', calls));
    registry.register(createMockLocalAdapter('codex', calls));
    const gate = createMockGateRunner([{ passed: true, exitCode: 0, outputTail: 'passed' }]);
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      gateRunner: gate.runner,
    });

    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase4-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('pipeline_run_loop'), '应注册模型可见工具 pipeline_run_loop');

    // 依然只有 workbench_open 声明 entrypoints / resourceUri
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

    const resourceUriTools = tools.filter((t) => {
      const ui = t._meta?.ui as { resourceUri?: string } | undefined;
      return typeof ui?.resourceUri === 'string';
    });
    assert.deepEqual(
      resourceUriTools.map((t) => t.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 ui.resourceUri',
    );

    const loopTool = tools.find((t) => t.name === 'pipeline_run_loop');
    assert.ok(loopTool);
    const loopUiMeta = loopTool._meta?.ui as
      | { visibility?: string[]; resourceUri?: string }
      | undefined;
    assert.equal(loopUiMeta?.resourceUri, undefined, 'pipeline_run_loop 不得声明 ui.resourceUri');
    assert.equal(loopUiMeta?.visibility, undefined, 'pipeline_run_loop 应对模型可见');
    assert.ok(loopTool.inputSchema?.properties?.gateName, 'inputSchema 应包含 gateName');
    assert.ok(loopTool.inputSchema?.properties?.gateCommand, 'inputSchema 应包含 gateCommand');
    assert.ok(loopTool.inputSchema?.properties?.maxRepairRounds, 'inputSchema 应包含 maxRepairRounds');

    // 调用 pipeline_run_loop 验证参数对接、立即返回与 maxRepairRounds 说明
    const callRes = await client.callTool({
      name: 'pipeline_run_loop',
      arguments: {
        title: 'MCP 自治闭环测试',
        cwd: tmpData,
        profileId: 'ratio-10',
        prompt: '实现订单导出功能',
        gateName: '单元测试',
        gateCommand: 'npm test',
      },
    });
    const callText = firstText(callRes);
    const structured = callRes.structuredContent as
      | { pipelineId?: string; initialAgentId?: string; maxRepairRounds?: number }
      | undefined;
    assert.ok(structured?.pipelineId, '应返回 pipelineId');
    assert.ok(structured?.initialAgentId, '应返回 initialAgentId');
    assert.equal(structured?.maxRepairRounds, 2, '默认最大修复轮数为 2');
    assert.match(callText, new RegExp(structured!.pipelineId!));
    assert.match(callText, new RegExp(structured!.initialAgentId!));
    assert.match(callText, /最多自动修复 2 轮/);
    assert.match(callText, /上限 5/);

    // 等待后台闭环收口，避免清理临时目录后仍有后台写操作
    await waitFor(() => store.getPipeline(structured!.pipelineId!)?.status === 'completed');
    const pipeline = store.getPipeline(structured!.pipelineId!);
    assert.ok(pipeline);
    assert.equal(pipeline.status, 'completed');
    assert.equal(gate.calls.length, 1);
    assert.equal(gate.calls[0].name, '单元测试');
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：按宿主会话严格隔离快照 ------------------ */

test('4. getSnapshot 按宿主会话严格隔离流水线并在仅传 pipelineId 时自动推导会话范围', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase4-scope-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({ store });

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
    assert.equal(pipelineA.hostConversationId, 'conv-A');
    assert.equal(pipelineA.hostConversationTitle, '会话 A');
    assert.equal(pipelineB.hostConversationId, 'conv-B');

    // 显式 conversationId=conv-A：只返回 conv-A
    const snapA = await orch.getSnapshot(undefined, 0, 'conv-A');
    assert.equal(snapA.scopedConversationId, 'conv-A');
    assert.deepEqual(
      snapA.pipelines.map((p) => p.id),
      [pipelineA.id],
      'conv-A 快照不得包含其他会话的流水线',
    );
    assert.equal(snapA.activePipelineId, pipelineA.id);

    // 显式 conversationId=conv-B：只返回 conv-B
    const snapB = await orch.getSnapshot(undefined, 0, 'conv-B');
    assert.equal(snapB.scopedConversationId, 'conv-B');
    assert.deepEqual(
      snapB.pipelines.map((p) => p.id),
      [pipelineB.id],
      'conv-B 快照不得包含其他会话的流水线',
    );
    assert.equal(snapB.activePipelineId, pipelineB.id);

    // 仅传 pipelineId：自动推导其 hostConversationId 并隔离为 conv-A
    const snapAuto = await orch.getSnapshot(pipelineA.id, 0);
    assert.equal(snapAuto.scopedConversationId, 'conv-A');
    assert.deepEqual(
      snapAuto.pipelines.map((p) => p.id),
      [pipelineA.id],
      '传入 pipelineId 时应自动隔离到所属会话',
    );
    assert.equal(snapAuto.activePipelineId, pipelineA.id);

    // 不传会话也不传 pipelineId：返回全量，不设限
    const snapAll = await orch.getSnapshot();
    assert.equal(snapAll.scopedConversationId, undefined);
    assert.equal(snapAll.pipelines.length, 2);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：右侧辅助面板专属入口与命名 ------------------ */

test('5. workbench_open 仅声明右侧辅助面板入口（无 global）且命名为 AgentSidecar', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase4-pane-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({ store });
    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase4-pane-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const openTool = tools.find((t) => t.name === 'workbench_open');
    assert.ok(openTool, '应注册 workbench_open');

    const antigravity = openTool._meta?.['com.google.antigravity/ui'] as
      | { entrypoints?: Array<Record<string, unknown>> }
      | undefined;
    const entrypoints = antigravity?.entrypoints ?? [];
    assert.equal(entrypoints.length, 1, '仅应包含 1 个右侧辅助面板入口');
    assert.deepEqual(entrypoints, [
      { type: 'aux_pane', title: 'AgentSidecar', hideFloatingComposer: true },
    ]);
    assert.ok(
      !entrypoints.some((e) => e.type === 'global'),
      '不得再声明 global 入口',
    );
    assert.match(openTool.title ?? '', /AgentSidecar/, '标题应命名为 AgentSidecar');

    // 空参 {} 调用仍可打开右侧面板（供 "+" 菜单直接打开）
    const emptyRes = await client.callTool({ name: 'workbench_open', arguments: {} });
    assert.ok(
      typeof (emptyRes.structuredContent as Record<string, unknown> | undefined) === 'object',
      '空参调用应返回快照',
    );

    // 带 conversationId 调用时快照按会话隔离
    const pipelineA = orch.createPipeline({
      title: '会话隔离面板校验',
      cwd: tmpData,
      conversationId: 'conv-pane',
    });
    const scopedRes = await client.callTool({
      name: 'workbench_open',
      arguments: { conversationId: 'conv-pane' },
    });
    const scopedSnap = scopedRes.structuredContent as
      | { scopedConversationId?: string; activePipelineId?: string }
      | undefined;
    assert.equal(scopedSnap?.scopedConversationId, 'conv-pane');
    assert.equal(scopedSnap?.activePipelineId, pipelineA.id);
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
