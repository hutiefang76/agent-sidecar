import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunRequest,
} from '../src/adapters/registry.js';
import type { GateRunner } from '../src/core/gates.js';
import {
  OrchestratorService,
  parseReviewVerdict,
} from '../src/core/orchestrator.js';
import { evaluatePrimaryHostSupervision } from '../src/core/supervisor.js';
import { JsonlRunStore } from '../src/core/store.js';
import { startHttpBridge } from '../src/hosts/http-server.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type { RatioBreakdown } from '../src/shared/types.js';

interface AdapterCall {
  agentId: string;
  prompt: string;
  model: string;
}

/** 可脚本化的本地 mock 适配器：审核子 Agent 按 reviewSummaries 顺序返回审核结论 */
function createReviewAwareAdapter(
  id: string,
  calls: AdapterCall[],
  reviewSummaries: string[],
): WorkerAdapter {
  let reviewIndex = 0;
  return {
    id,
    displayName: `ReviewAware ${id}`,
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: true,
      metrics: true,
      thinking: false,
    },
    run(req: WorkerRunRequest, callbacks) {
      calls.push({
        agentId: req.agentId,
        prompt: req.prompt,
        model: req.modelConfig.model,
      });
      callbacks.onSessionId(`scripted-${id}-${req.agentId}`);
      callbacks.onMetrics({ inputTokens: 300, outputTokens: 60, steps: 1 });
      callbacks.onEvent({
        kind: 'assistant_msg',
        text: `完成: ${req.prompt.slice(0, 24)}`,
      });

      let summary = '执行完成：已按任务要求修改并汇报改动清单';
      if (req.prompt.includes('自动只读审核')) {
        summary =
          reviewSummaries[Math.min(reviewIndex, reviewSummaries.length - 1)] ??
          '无 P0/P1 阻塞项\nVERDICT: PASS';
        reviewIndex += 1;
      } else if (req.prompt.includes('审核打回修复')) {
        summary = '已按审核阻塞项完成修复';
      }

      return {
        promise: Promise.resolve({
          exitCode: 0,
          sessionId: `scripted-${id}-${req.agentId}`,
          summary,
        }),
        abort() {},
      };
    },
  };
}

function createMockGateRunner(
  script: Array<{ passed: boolean; exitCode?: number; outputTail?: string }>,
): {
  runner: GateRunner;
  calls: Array<{ name: string; command: string; cwd: string }>;
} {
  const calls: Array<{ name: string; command: string; cwd: string }> = [];
  let index = 0;
  return {
    calls,
    runner: {
      async run(params: {
        name: string;
        command: string;
        cwd: string;
        timeoutMs?: number;
      }) {
        calls.push({
          name: params.name,
          command: params.command,
          cwd: params.cwd,
        });
        const step =
          script[Math.min(index, script.length - 1)] ?? { passed: true };
        index += 1;
        return {
          id: `gate-mock-${index}`,
          name: params.name,
          command: params.command,
          passed: step.passed,
          exitCode: step.exitCode ?? (step.passed ? 0 : 1),
          durationMs: 5,
          outputTail: step.outputTail ?? (step.passed ? 'all good' : 'gate failed'),
          ts: new Date().toISOString(),
        };
      },
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`等待条件超时（${timeoutMs}ms）`);
}

interface SimpleHttpResponse {
  status: number;
  body: string;
}

function httpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

interface ToolResultShape {
  isError?: boolean;
  content?: Array<{ text?: string }>;
  structuredContent?: Record<string, unknown>;
}

function firstToolText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

async function connectMcp(orch: OrchestratorService): Promise<{
  client: Client;
  server: ReturnType<typeof createPinhaofanMcpServer>;
}> {
  const server = createPinhaofanMcpServer(
    orch,
    () => '<!doctype html><html><head></head><body></body></html>',
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v050-test-client', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

/* ------------------ 测试 1：HTTP 桥安全加固 ------------------ */

test('1. 本地 HTTP 桥安全加固：Token 401 / Host 403 / Origin 403 / text/plain 415 / 超 1MB 413 / 合法请求 200 且首页注入 token meta', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v050-http-'));
  const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
  const bridge = await startHttpBridge(
    orch,
    () =>
      '<!doctype html><html><head><title>AgentSidecar</title></head><body><div id="root"></div></body></html>',
    0,
  );
  try {
    const token = bridge.getAuthToken();
    assert.ok(token.length >= 48, 'Token 应为 24 字节随机 hex（至少 48 字符）');
    assert.equal(bridge.token, token);
    assert.equal(bridge.url, `http://127.0.0.1:${bridge.port}`);

    const validHost = `127.0.0.1:${bridge.port}`;
    const authHeaders = {
      host: validHost,
      'x-pinhaofan-token': token,
    };

    // 首页 HTML 注入 pinhaofan-token meta
    const home = await httpRequest({
      port: bridge.port,
      path: '/',
      headers: { host: validHost },
    });
    assert.equal(home.status, 200);
    assert.ok(
      home.body.includes(
        `<meta name="pinhaofan-token" content="${token}">`,
      ),
      '首页 HTML 应注入 pinhaofan-token meta',
    );

    // 无 Token -> 401
    const noToken = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: { host: validHost },
    });
    assert.equal(noToken.status, 401, '缺少 Token 的 /api 请求应返回 401');

    // 错误 Token -> 401
    const wrongToken = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: { host: validHost, 'x-pinhaofan-token': `${token.slice(0, 8)}wrong` },
    });
    assert.equal(wrongToken.status, 401, '非法 Token 应返回 401');

    // 非法 Host -> 403（防 DNS Rebinding）
    const badHost = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: { host: 'evil.example.com', 'x-pinhaofan-token': token },
    });
    assert.equal(badHost.status, 403, '非法 Host 应返回 403');

    // 跨站 Origin -> 403
    const badOrigin = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/adapters/probe',
      headers: {
        host: validHost,
        origin: 'http://evil.example.com',
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403, '跨站 Origin 应返回 403');

    // Content-Type: text/plain 写请求 -> 415（阻断跨站简单 POST）
    const plainPost = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/adapters/probe',
      headers: {
        host: validHost,
        'content-type': 'text/plain',
        'x-pinhaofan-token': token,
      },
      body: '{}',
    });
    assert.equal(plainPost.status, 415, 'text/plain 写请求应返回 415');

    // 超大 Body（> 1 MB）-> 413
    const oversizeBody = JSON.stringify({
      pad: 'x'.repeat(1_048_576 + 1024),
    });
    const tooLarge = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/pipeline',
      headers: {
        host: validHost,
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: oversizeBody,
    });
    assert.equal(tooLarge.status, 413, '超过 1MB 的 Body 应返回 413');

    // 合法 Token + application/json + 同源 Origin -> 200
    const okPost = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/telemetry',
      headers: {
        host: validHost,
        origin: `http://127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: JSON.stringify({ supervisorEnabled: true }),
    });
    assert.equal(okPost.status, 200, '合法写请求应返回 200');
    const okPayload = JSON.parse(okPost.body) as {
      telemetry?: { supervisorEnabled?: boolean };
    };
    assert.equal(okPayload.telemetry?.supervisorEnabled, true);

    const okSnapshot = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: authHeaders,
    });
    assert.equal(okSnapshot.status, 200, '携带合法 Token 的 GET /api/snapshot 应返回 200');
  } finally {
    await bridge.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：P0-2 严格会话隔离 ------------------ */

test('2. P0-2 严格会话隔离：跨会话 ui_human_message / ui_control_agent / ui_resume_pipeline 被拒绝且快照不泄露，getSnapshot 不回退 pipelines[0]', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v050-scope-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: AdapterCall[] = [];
    const registry = new AdapterRegistry();
    registry.register(createReviewAwareAdapter('reasonix', calls, ['VERDICT: PASS']));
    registry.register(createReviewAwareAdapter('codex', calls, ['VERDICT: PASS']));
    const orch = new OrchestratorService({ store, adapters: registry });

    const pipelineA = orch.createPipeline({
      title: 'A 会话任务',
      cwd: tmpData,
      conversationId: 'conv-A',
    });
    const pipelineB = orch.createPipeline({
      title: 'B 会话任务',
      cwd: tmpData,
      conversationId: 'conv-B',
    });
    const spawned = await orch.spawnAgent({
      pipelineId: pipelineB.id,
      prompt: '为 B 会话执行任务',
    });
    const agentB = spawned.agent;

    const ctx = await connectMcp(orch);
    client = ctx.client;
    server = ctx.server;

    // 跨会话 ui_human_message -> 拒绝
    const humanRes = (await client.callTool({
      name: 'ui_human_message',
      arguments: {
        agentId: agentB.id,
        content: '跨会话越权指令',
        conversationId: 'conv-A',
      },
    })) as unknown as ToolResultShape;
    assert.equal(humanRes.isError, true, '跨会话 ui_human_message 应被拒绝');
    assert.match(firstToolText(humanRes), /流水线不属于当前会话/);

    // 跨会话 ui_control_agent -> 拒绝
    const controlRes = (await client.callTool({
      name: 'ui_control_agent',
      arguments: {
        agentId: agentB.id,
        action: 'pause',
        conversationId: 'conv-A',
      },
    })) as unknown as ToolResultShape;
    assert.equal(controlRes.isError, true, '跨会话 ui_control_agent 应被拒绝');
    assert.match(firstToolText(controlRes), /流水线不属于当前会话/);
    assert.notEqual(
      store.getAgent(agentB.id)?.status,
      'paused',
      '被拒绝的跨会话 pause 不得改变其他会话子 Agent 状态',
    );

    // 跨会话 ui_resume_pipeline -> 拒绝
    const resumeRes = (await client.callTool({
      name: 'ui_resume_pipeline',
      arguments: { pipelineId: pipelineB.id, conversationId: 'conv-A' },
    })) as unknown as ToolResultShape;
    assert.equal(resumeRes.isError, true, '跨会话 ui_resume_pipeline 应被拒绝');
    assert.match(firstToolText(resumeRes), /流水线不属于当前会话/);

    // 直接调用 orchestrator 同样拒绝
    await assert.rejects(
      () =>
        orch.sendMessage({
          agentId: agentB.id,
          from: 'human',
          content: '越权',
          conversationId: 'conv-A',
        }),
      /流水线不属于当前会话/,
    );
    await assert.rejects(
      () =>
        orch.controlAgent({
          agentId: agentB.id,
          action: 'pause',
          conversationId: 'conv-A',
        }),
      /流水线不属于当前会话/,
    );
    assert.throws(
      () =>
        orch.resumePipeline({
          pipelineId: pipelineB.id,
          conversationId: 'conv-A',
        }),
      /流水线不属于当前会话/,
    );

    // getSnapshot 严格模式：显式 pipelineId 属于其他会话时绝不回退 pipelines[0]
    const strictMismatch = await orch.getSnapshot(pipelineB.id, 0, 'conv-A', {
      strictSessionScope: true,
      viewMode: 'session',
    });
    assert.equal(strictMismatch.scopedConversationId, 'conv-A');
    assert.equal(
      strictMismatch.activePipelineId,
      undefined,
      '不匹配的 pipelineId 不得回退到 pipelines[0]',
    );
    assert.deepEqual(strictMismatch.agents, []);
    assert.deepEqual(strictMismatch.events, []);
    assert.deepEqual(strictMismatch.inbox, []);
    assert.ok(
      strictMismatch.pipelines.every((p) => p.id !== pipelineB.id),
      '严格会话快照不得泄露其他会话流水线',
    );
    assert.deepEqual(
      strictMismatch.pipelines.map((p) => p.id),
      [pipelineA.id],
    );

    // 不存在的 pipelineId + 严格模式：同样不回退到 pipelines[0]
    const strictMissing = await orch.getSnapshot('pf-does-not-exist', 0, 'conv-A', {
      strictSessionScope: true,
    });
    assert.equal(strictMissing.activePipelineId, undefined);
    assert.deepEqual(strictMissing.agents, []);

    // 本会话 pipelineId 正常命中
    const strictMatch = await orch.getSnapshot(pipelineB.id, 0, 'conv-B', {
      strictSessionScope: true,
    });
    assert.equal(strictMatch.activePipelineId, pipelineB.id);
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：已收口流水线不再误报监督告警 ------------------ */

test('3. 已收口（completed / failed / archived）流水线调用 evaluatePrimaryHostSupervision 返回空告警', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v050-supervisor-'));
  try {
    const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
    const pipeline = orch.createPipeline({
      title: '已收口流水线监督测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    pipeline.primaryHostBaselineBytes = 0;
    pipeline.lastSpawnHostBytes = 0;
    const ratio: RatioBreakdown = {
      targetStrongRatio: 0.1,
      actualStrongRatio: 0.9,
      strongTokens: 900,
      standardTokens: 0,
      cheapTokens: 100,
      totalTokens: 1000,
      strongSteps: 9,
      cheapSteps: 1,
      byModel: [],
      overBudget: true,
    };

    // 活跃流水线仍应产生告警（确认判定条件确实命中）
    const activeStatus = evaluatePrimaryHostSupervision({
      enabled: true,
      pipeline,
      ratio,
      currentTranscriptBytes: 10_000_000,
      hasLocalAgents: false,
    });
    assert.ok(activeStatus.alerts.length > 0, '活跃流水线应仍能触发监督告警');
    assert.equal(activeStatus.overBudget, true);
    assert.equal(activeStatus.bypassDetected, true);

    for (const status of ['completed', 'failed', 'archived'] as const) {
      pipeline.status = status;
      const result = evaluatePrimaryHostSupervision({
        enabled: true,
        pipeline,
        ratio,
        currentTranscriptBytes: 10_000_000,
        hasLocalAgents: false,
      });
      assert.equal(result.modelReminder, undefined);
      assert.deepEqual(
        result,
        { enabled: true, overBudget: false, bypassDetected: false, alerts: [] },
        `${status} 流水线不应再产生任何监督告警`,
      );
    }
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：0-Token 审核结论解析器 ------------------ */

test('4. parseReviewVerdict 正确区分 VERDICT: PASS / REJECT、无 P0/P1 否定句与真实 P0/P1 阻塞条目', () => {
  const explicitPass = parseReviewVerdict('审查通过，无阻塞项。\nVERDICT: PASS');
  assert.equal(explicitPass.passed, true);
  assert.equal(explicitPass.blockingFindings, '');
  assert.match(explicitPass.reason, /PASS/);

  const lowerPass = parseReviewVerdict('审查完成\nverdict: pass');
  assert.equal(lowerPass.passed, true, 'VERDICT 判定应大小写不敏感');

  const explicitReject = parseReviewVerdict(
    '发现跨会话越权隐患：\n### P0\n- sendMessage 未校验 conversationId\nVERDICT: REJECT',
  );
  assert.equal(explicitReject.passed, false);
  assert.match(explicitReject.blockingFindings, /conversationId/);
  assert.match(explicitReject.reason, /REJECT/);

  const negated = parseReviewVerdict(
    '审查完成：无 P0/P1 阻塞项。\n- 0 个 P0\n- 暂无阻塞项\n- 没有 P0/P1 缺陷',
  );
  assert.equal(negated.passed, true, '否定句不应被误判为阻塞缺陷');
  assert.equal(negated.blockingFindings, '');

  const negatedHeadings = parseReviewVerdict(
    '### P0 阻塞项\n无\n### P1\n（无）',
  );
  assert.equal(negatedHeadings.passed, true, '空/否定标题段不应判为阻塞');

  const realP1 = parseReviewVerdict(
    '## P1 阻塞缺陷：缺少 x-pinhaofan-token 校验\n其余部分良好',
  );
  assert.equal(realP1.passed, false, '真实 P1 条目应判定不通过');
  assert.match(realP1.blockingFindings, /x-pinhaofan-token/);

  const boldP0 = parseReviewVerdict('**P0** 空指针崩溃');
  assert.equal(boldP0.passed, false, '加粗 P0 条目应判定不通过');

  const plainNone = parseReviewVerdict('已完成只读审查，代码改动整体符合要求。');
  assert.equal(plainNone.passed, true, '未发现阻塞项时默认通过');
});

/* ------------------ 测试 5：完整「执行→门禁→自动审核→打回自修→复审」闭环 ------------------ */

test('5. runAutonomousLoop 完成 执行 → 门禁 → 自动审核(REJECT) → 自动修复 → 重跑门禁 → 复审(PASS) 并收口 completed', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v050-loop-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: AdapterCall[] = [];
    const reviewSummaries = [
      '发现跨会话越权风险：\n### P0\n- repair 提示未覆盖 conversationId 校验\nVERDICT: REJECT',
      '复查通过：无 P0/P1 阻塞项。\nVERDICT: PASS',
    ];
    const registry = new AdapterRegistry();
    registry.register(
      createReviewAwareAdapter('reasonix', calls, reviewSummaries),
    );
    registry.register(createReviewAwareAdapter('codex', calls, reviewSummaries));
    const gate = createMockGateRunner([{ passed: true, exitCode: 0 }]);
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      gateRunner: gate.runner,
    });

    const started = await orch.runAutonomousLoop({
      title: '自动审核打回自修闭环',
      cwd: tmpData,
      profileId: 'ratio-10',
      prompt: '实现幂等导出接口并补齐会话隔离',
      gateName: '单元测试',
      gateCommand: 'npm test',
      maxRepairRounds: 2,
      enableAutoReview: true,
      maxReviewRounds: 2,
    });
    assert.equal(started.reviewEnabled, true);

    await waitFor(
      () => store.getPipeline(started.pipeline.id)?.status === 'completed',
    );
    const pipeline = store.getPipeline(started.pipeline.id);
    assert.ok(pipeline);
    assert.equal(pipeline.status, 'completed');

    assert.equal(
      gate.calls.length,
      2,
      '门禁应运行两次：首轮实现通过后 + 审核打回修复后重跑',
    );
    assert.equal(gate.calls[0].name, '单元测试');

    const agents = store.listAgents(pipeline.id);
    const reviewAgents = agents.filter((agent) => agent.phase === 'review');
    const repairAgents = agents.filter((agent) => agent.phase === 'repair');
    assert.equal(reviewAgents.length, 2, '应完成 2 轮自动只读审核');
    assert.equal(repairAgents.length, 1, '审核 REJECT 应自动回喂 1 轮 repair 修复');
    for (const reviewAgent of reviewAgents) {
      assert.equal(reviewAgent.roleId, 'reviewer-deepseek');
      assert.equal(reviewAgent.permissionMode, 'read-only');
    }
    assert.match(
      repairAgents[0].userPrompt,
      /审核打回修复/,
      '审核打回应派发审核修复提示词',
    );
    assert.match(
      repairAgents[0].userPrompt,
      /conversationId 校验/,
      '修复提示词应包含审核者的 P0/P1 阻塞项',
    );

    // 后台完成后启动结果原地回填审核闭环状态
    assert.equal(started.reviewPassed, true);
    assert.equal(started.reviewRoundsUsed, 2);
    assert.equal(started.reviewAgentIds?.length, 2);
    assert.equal(started.waitingHostReview, undefined);

    const events = store.listEvents(pipeline.id, 0, 1000);
    assert.ok(
      events.some((ev) => /第 1\/2 轮自动只读审核/.test(ev.title ?? '')),
      '应记录第 1 轮审核启动事件',
    );
    assert.ok(
      events.some((ev) => /第 2\/2 轮自动只读审核/.test(ev.title ?? '')),
      '应记录第 2 轮审核启动事件',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：0% 外置总管异步派单 ------------------ */

test('6. startExternalManagerTask 同步校验后非阻塞返回 pipelineId，并在后台跑完自治闭环', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v050-external-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: AdapterCall[] = [];
    const registry = new AdapterRegistry();
    registry.register(
      createReviewAwareAdapter('reasonix', calls, ['无 P0/P1 阻塞项\nVERDICT: PASS']),
    );
    registry.register(
      createReviewAwareAdapter('codex', calls, ['无 P0/P1 阻塞项\nVERDICT: PASS']),
    );
    const gate = createMockGateRunner([{ passed: true, exitCode: 0 }]);
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      gateRunner: gate.runner,
    });

    await assert.rejects(
      () =>
        orch.startExternalManagerTask({
          cwd: path.join(tmpData, 'no-such-dir'),
          prompt: '任务',
        }),
      /工作目录不存在/,
    );
    await assert.rejects(
      () =>
        orch.startExternalManagerTask({
          cwd: tmpData,
          prompt: '   ',
        }),
      /prompt 不能为空/,
    );

    const startedAt = Date.now();
    const started = await orch.startExternalManagerTask({
      title: '外置总管异步派单',
      cwd: tmpData,
      prompt: '实现外置总管任务并补齐测试',
      profileId: 'ratio-10',
      gateCommands: [{ name: '单元测试', command: 'npm test' }],
      maxRepairRounds: 1,
      maxReviewRounds: 1,
    });
    assert.ok(Date.now() - startedAt < 2000, '外置派单应立即返回而非等待闭环结束');
    assert.ok(started.pipelineId.startsWith('pf-'));
    assert.equal(started.title, '外置总管异步派单');
    assert.equal(started.profileId, 'ratio-10');

    const created = store.getPipeline(started.pipelineId);
    assert.ok(created);
    assert.equal(created.hostKind, 'external-manager');
    assert.equal(created.title, '外置总管异步派单');

    await waitFor(() => store.getPipeline(started.pipelineId)?.status === 'completed');
    const finalPipeline = store.getPipeline(started.pipelineId);
    assert.equal(finalPipeline?.status, 'completed');

    const agents = store.listAgents(started.pipelineId);
    assert.ok(agents.some((agent) => agent.phase === 'implement'));
    assert.ok(agents.some((agent) => agent.phase === 'review'));
    assert.equal(gate.calls.length, 1);
    assert.equal(gate.calls[0].name, '单元测试');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
