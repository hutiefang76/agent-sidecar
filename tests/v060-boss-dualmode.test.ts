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
  parseBossDirectives,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { startHttpBridge } from '../src/hosts/http-server.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';

interface ScriptedCall {
  agentId: string;
  prompt: string;
  resumeSessionId?: string;
  model: string;
  permissionMode: string;
}

/** 可脚本化的双模式 mock 适配器：按提示词区分内部老大对话 / 实现 / 自动审核 / 打回修复 */
function createBossDualModeAdapter(
  id: string,
  calls: ScriptedCall[],
  options: {
    bossReplies?: string[];
    reviewSummaries?: string[];
  } = {},
): WorkerAdapter {
  let bossIndex = 0;
  let reviewIndex = 0;
  return {
    id,
    displayName: `BossDualMode ${id}`,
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
        ...(req.resumeSessionId ? { resumeSessionId: req.resumeSessionId } : {}),
        model: req.modelConfig.model,
        permissionMode: req.permissionMode,
      });
      const isBoss = req.prompt.includes('内部主 Agent 多轮对话');
      const sessionId = isBoss
        ? (req.resumeSessionId ?? `boss-session-${id}-1`)
        : (req.resumeSessionId ?? `scripted-${id}-${req.agentId}`);
      callbacks.onSessionId(sessionId);
      callbacks.onMetrics({ inputTokens: 240, outputTokens: 60, steps: 1 });
      callbacks.onEvent({
        kind: 'assistant_msg',
        text: `输出: ${req.prompt.slice(0, 24)}`,
      });

      let summary = '执行完成：已按任务要求修改并汇报改动清单';
      if (isBoss) {
        const scripted =
          options.bossReplies?.[
            Math.min(bossIndex, Math.max((options.bossReplies?.length ?? 1) - 1, 0))
          ];
        summary =
          scripted ??
          [
            '我先确认需求边界：目标、验收标准与约束是什么？',
            '',
            '## 需求与进展摘要',
            '目标：待澄清；待确认：目标、验收标准与约束。',
          ].join('\n');
        bossIndex += 1;
      } else if (req.prompt.includes('自动只读审核')) {
        const scripted =
          options.reviewSummaries?.[
            Math.min(
              reviewIndex,
              Math.max((options.reviewSummaries?.length ?? 1) - 1, 0),
            )
          ];
        summary = scripted ?? '复查通过：无 P0/P1 阻塞项。\nVERDICT: PASS';
        reviewIndex += 1;
      } else if (req.prompt.includes('审核打回修复')) {
        summary = '已按审核阻塞项完成修复';
      }

      return {
        promise: Promise.resolve({ exitCode: 0, sessionId, summary }),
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
          outputTail:
            step.outputTail ?? (step.passed ? 'all good' : 'gate failed'),
          ts: new Date().toISOString(),
        };
      },
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 8000,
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

interface ToolWithMeta {
  name: string;
  _meta?: Record<string, unknown>;
  inputSchema?: { properties?: Record<string, unknown> };
}

/* ------------------ 测试 1：0-Token 内部老大指令解析器 ------------------ */

test('1. parseBossDirectives 解析合法 dispatch JSON、畸形 JSON 容错、ESCALATE_HOST 与需求摘要', () => {
  const raw = [
    '好的，可以开始派单。',
    '```pinhaofan-dispatch',
    JSON.stringify({
      title: '导出功能',
      prompt: '实现订单导出接口并补齐单测',
      gateCommands: [
        { name: '单元测试', command: 'npm test' },
        { name: '', command: 'ignored' },
        { name: '缺少命令', command: '' },
        { name: '  类型检查 ', command: ' npx tsc --noEmit ' },
      ],
      enableAutoReview: false,
    }),
    '```',
    '',
    '## 需求与进展摘要',
    '目标：实现订单导出；验收：单测通过。',
    'ESCALATE_HOST: 需要主 AI 确认数据库分表架构',
  ].join('\n');

  const parsed = parseBossDirectives(raw);
  assert.ok(parsed.dispatchSpec);
  assert.equal(parsed.dispatchSpec?.title, '导出功能');
  assert.equal(parsed.dispatchSpec?.prompt, '实现订单导出接口并补齐单测');
  assert.deepEqual(parsed.dispatchSpec?.gateCommands, [
    { name: '单元测试', command: 'npm test' },
    { name: '类型检查', command: 'npx tsc --noEmit' },
  ]);
  assert.equal(parsed.dispatchSpec?.enableAutoReview, false);
  assert.equal(parsed.escalateReason, '需要主 AI 确认数据库分表架构');
  assert.match(parsed.memorySummary ?? '', /目标：实现订单导出/);

  // 畸形 JSON 容错：绝不抛异常且不产出 dispatchSpec
  const malformed = parseBossDirectives(
    '准备执行\n```pinhaofan-dispatch\n{ not valid json }\n```\n其余文本',
  );
  assert.equal(malformed.dispatchSpec, undefined);
  assert.match(malformed.memorySummary ?? '', /准备执行/);

  // prompt 为空或 gateCommands 结构非法时忽略
  const missingPrompt = parseBossDirectives(
    '```pinhaofan-dispatch\n{"title":"x","prompt":"   ","gateCommands":"bad"}\n```',
  );
  assert.equal(missingPrompt.dispatchSpec, undefined);

  const empty = parseBossDirectives('');
  assert.deepEqual(empty, {});
  const nullable = parseBossDirectives(undefined as unknown as string);
  assert.deepEqual(nullable, {});

  // 中文全角冒号 ESCALATE_HOST
  const escalateColon = parseBossDirectives('ESCALATE_HOST：需要主 AI 架构拍板\n第二行补充');
  assert.equal(escalateColon.escalateReason, '需要主 AI 架构拍板');

  // 容错：ESCALATE_HOST 冒号后换行，取下一行首段作为原因
  const escalateNextLine = parseBossDirectives('ESCALATE_HOST:\n需要主 AI 拍板分表架构');
  assert.equal(escalateNextLine.escalateReason, '需要主 AI 拍板分表架构');

  // 容错：单行 pinhaofan-dispatch 代码块同样可解析
  const singleLineFence = parseBossDirectives(
    '可以开干\n```pinhaofan-dispatch {"prompt":"实现单行派单"}\n```',
  );
  assert.equal(singleLineFence.dispatchSpec?.prompt, '实现单行派单');

  // 无摘要标题时回退正文前 800 字
  const longText = '甲'.repeat(1000);
  const fallback = parseBossDirectives(longText);
  assert.equal(fallback.memorySummary?.length, 800);
});

/* ------------------ 测试 2：多轮 --resume 持久化 + 自动记忆沉淀 ------------------ */

test('2. startOrChatBoss 多轮 --resume 持久化、boss-memory.md 自动落盘、getPipelineDigest 自动包含 Boss 记忆', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v060-boss-chat-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: ScriptedCall[] = [];
    const reply1 = [
      '先确认边界：需要支持哪些导出格式？',
      '',
      '## 需求与进展摘要',
      '目标：订单导出；待确认：格式与分页上限。',
    ].join('\n');
    const reply2 = [
      '已记录：CSV 导出、每页 100 条。',
      '',
      '## 需求与进展摘要',
      '目标：CSV 订单导出；约束：每页 100 条；待确认：权限范围。',
    ].join('\n');
    const registry = new AdapterRegistry();
    registry.register(
      createBossDualModeAdapter('reasonix', calls, { bossReplies: [reply1, reply2] }),
    );
    registry.register(
      createBossDualModeAdapter('codex', calls, { bossReplies: [reply1, reply2] }),
    );
    const orch = new OrchestratorService({ store, adapters: registry });

    await assert.rejects(
      () => orch.startOrChatBoss({ cwd: tmpData, message: '   ' }),
      /消息内容不能为空/,
    );
    await assert.rejects(
      () =>
        orch.startOrChatBoss({
          cwd: path.join(tmpData, 'missing-dir'),
          message: '你好',
        }),
      /工作目录不存在/,
    );

    const first = await orch.startOrChatBoss({
      cwd: tmpData,
      title: '内部老大双模式对话',
      message: '我想实现订单导出功能，先聊聊边界',
    });
    assert.ok(first.pipelineId.startsWith('pf-'));
    assert.ok(
      first.boss.messages.some(
        (message) => message.from === 'human' && message.text.includes('订单导出'),
      ),
    );
    assert.ok(first.snapshot);
    assert.equal(first.snapshot.activePipelineId, first.pipelineId);
    assert.equal(
      store.getPipeline(first.pipelineId)?.hostKind,
      'external-manager',
    );

    await waitFor(() => {
      const state = store.loadBossState(first.pipelineId);
      return (
        state?.status === 'idle' &&
        state.messages.some((message) => message.from === 'boss')
      );
    });

    const second = await orch.startOrChatBoss({
      pipelineId: first.pipelineId,
      message: '确认：CSV 导出，每页 100 条',
    });
    assert.equal(second.pipelineId, first.pipelineId);
    assert.equal(second.boss.pipelineId, first.pipelineId);
    await waitFor(() => {
      const state = store.loadBossState(first.pipelineId);
      return (
        state?.status === 'idle' &&
        state.messages.filter((message) => message.from === 'boss').length >= 2
      );
    });

    const bossCalls = calls.filter((call) =>
      call.prompt.includes('内部主 Agent 多轮对话'),
    );
    assert.equal(bossCalls.length, 2, '应完成两轮 Boss 对话');
    assert.equal(bossCalls[0].permissionMode, 'read-only', '内部老大必须强制只读');
    assert.equal(bossCalls[1].permissionMode, 'read-only', '内部老大必须强制只读');
    assert.equal(
      bossCalls[1].resumeSessionId,
      'boss-session-reasonix-1',
      '第二轮必须复用 sessionId 做 --resume 持久记忆',
    );

    const bossState = store.loadBossState(first.pipelineId);
    assert.ok(bossState?.bossAgentId);
    assert.equal(bossState?.bossSessionId, 'boss-session-reasonix-1');
    assert.equal(bossState?.status, 'idle');
    assert.equal(
      bossState?.messages.filter((message) => message.from === 'boss').length,
      2,
    );

    const memory = store.readBossMemory(first.pipelineId);
    assert.ok(memory, 'boss-memory.md 应自动落盘');
    assert.match(memory ?? '', /内部主 Agent 需求与进展记忆/);
    assert.match(memory ?? '', /CSV 订单导出/);
    assert.match(memory ?? '', /每页 100 条/);
    const pipelineAfter = store.getPipeline(first.pipelineId);
    assert.ok(
      pipelineAfter?.bossMemoryPath?.endsWith('boss-memory.md'),
      'pipeline.bossMemoryPath 应记录记忆文件路径',
    );
    assert.ok(fs.existsSync(pipelineAfter!.bossMemoryPath!));

    const digest = orch.getPipelineDigest(first.pipelineId);
    assert.match(digest, /## 内部主 Agent 需求与进展记忆/);
    assert.match(digest, /CSV 订单导出/);
    assert.ok(
      digest.includes((memory ?? '').slice(0, 50)),
      'digest 应自动包含 Boss 记忆内容',
    );

    const snap = await orch.getSnapshot(first.pipelineId);
    assert.equal(snap.boss?.status, 'idle');
    assert.ok((snap.boss?.messages.length ?? 0) >= 4);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：Boss 自动派单闭环 + 主 AI 终审回流 ------------------ */

test('3. Boss 输出 pinhaofan-dispatch 后自动触发 执行→门禁→审核 闭环并在收尾后转 needs_host_review', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v060-boss-loop-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: ScriptedCall[] = [];
    const dispatchReply = [
      '方案已确认，立即派单。',
      '```pinhaofan-dispatch',
      JSON.stringify({
        title: '订单导出 API',
        prompt: '实现订单导出 API 并补齐单元测试',
        gateCommands: [{ name: '单元测试', command: 'npm test' }],
        enableAutoReview: true,
      }),
      '```',
      '',
      '## 需求与进展摘要',
      '目标：订单导出 API；验收：门禁 npm test 通过 + 只读审核通过。',
    ].join('\n');
    const registry = new AdapterRegistry();
    registry.register(
      createBossDualModeAdapter('reasonix', calls, { bossReplies: [dispatchReply] }),
    );
    registry.register(
      createBossDualModeAdapter('codex', calls, { bossReplies: [dispatchReply] }),
    );
    const gate = createMockGateRunner([{ passed: true, exitCode: 0 }]);
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      gateRunner: gate.runner,
    });

    const started = await orch.startOrChatBoss({
      cwd: tmpData,
      title: '内部老大自动派单闭环',
      message: '方案确认，请直接开干并跑单元测试',
      autoDispatch: true,
    });
    assert.ok(started.pipelineId);

    await waitFor(
      () => store.loadBossState(started.pipelineId)?.status === 'needs_host_review',
      8000,
    );

    const pipeline = store.getPipeline(started.pipelineId);
    assert.equal(pipeline?.status, 'completed', '自治闭环应跑完并绿灯收口');
    const agents = store.listAgents(started.pipelineId);
    assert.ok(
      agents.some((agent) => agent.phase === 'implement'),
      '应派发 implement 子 Agent',
    );
    const reviewAgents = agents.filter((agent) => agent.phase === 'review');
    assert.equal(reviewAgents.length, 1, '自动审核应执行 1 轮并通过');
    assert.equal(reviewAgents[0].roleId, 'reviewer-deepseek');
    assert.equal(reviewAgents[0].permissionMode, 'read-only');
    assert.equal(gate.calls.length, 1);
    assert.equal(gate.calls[0].name, '单元测试');

    const bossState = store.loadBossState(started.pipelineId);
    assert.equal(bossState?.status, 'needs_host_review');
    assert.match(
      bossState?.escalateReason ?? '',
      /内部执行→门禁→审核已完成，请主 AI 做最终关键审核/,
    );
    assert.ok(
      bossState?.messages.some(
        (message) => message.from === 'boss' && message.dispatched === true,
      ),
      '触发派单的 Boss 消息应标记 dispatched=true',
    );
    const loopSystemMessage = bossState?.messages.find(
      (message) =>
        message.from === 'system' && message.text.includes('自治闭环已完成'),
    );
    assert.ok(loopSystemMessage, '闭环完成后应向 boss.messages 追加闭环摘要');
    assert.match(loopSystemMessage?.text ?? '', /流水线状态=completed/);
    assert.match(loopSystemMessage?.text ?? '', /审核通过=是/);

    const memory = store.readBossMemory(started.pipelineId) ?? '';
    assert.match(memory, /自治闭环已完成/);
    assert.match(memory, /订单导出 API/);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：maxRepairRounds=0 审核打回边界 ------------------ */

test('4. runAutonomousLoop 在 maxRepairRounds=0 时审核打回不会越界派发 repair，直接 failed 收口并输出阻塞项', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v060-repair-boundary-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: ScriptedCall[] = [];
    const rejectSummary =
      '发现 P1 阻塞缺陷：\n### P1\n- 未校验导出权限导致越权\nVERDICT: REJECT';
    const registry = new AdapterRegistry();
    registry.register(
      createBossDualModeAdapter('reasonix', calls, {
        reviewSummaries: [rejectSummary],
      }),
    );
    registry.register(
      createBossDualModeAdapter('codex', calls, {
        reviewSummaries: [rejectSummary],
      }),
    );
    const gate = createMockGateRunner([{ passed: true, exitCode: 0 }]);
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      gateRunner: gate.runner,
    });

    const started = await orch.runAutonomousLoop({
      title: 'maxRepairRounds=0 审核打回边界',
      cwd: tmpData,
      profileId: 'ratio-10',
      prompt: '实现导出权限校验',
      gateName: '单元测试',
      gateCommand: 'npm test',
      maxRepairRounds: 0,
      enableAutoReview: true,
      maxReviewRounds: 2,
    });

    await waitFor(() => store.getPipeline(started.pipeline.id)?.status === 'failed');
    const pipeline = store.getPipeline(started.pipeline.id);
    assert.equal(pipeline?.status, 'failed');

    const agents = store.listAgents(started.pipeline.id);
    const repairAgents = agents.filter((agent) => agent.phase === 'repair');
    const reviewAgents = agents.filter((agent) => agent.phase === 'review');
    assert.equal(reviewAgents.length, 1, '应只执行 1 轮审核');
    assert.equal(
      repairAgents.length,
      0,
      'maxRepairRounds=0 时审核打回不得越界派发 repair',
    );
    assert.equal(gate.calls.length, 1, '审核打回后不应重跑门禁');

    const events = store.listEvents(started.pipeline.id, 0, 500);
    const failedEvent = events.find(
      (event) =>
        event.kind === 'status_changed' && /最大修复轮数/.test(event.text ?? ''),
    );
    assert.ok(failedEvent, '失败事件应说明达到最大修复轮数 0');
    assert.match(failedEvent?.text ?? '', /最大修复轮数 0/);
    assert.match(
      failedEvent?.text ?? '',
      /未校验导出权限导致越权/,
      '应输出审核阻塞项',
    );
    assert.equal(
      pipeline?.agentIds.length,
      1,
      '仅首轮 implement 计入 pipeline.agentIds，不越界新增 repair',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：MCP 仅 app 可见工具 + HTTP Token 保护 ------------------ */

test('5. 注册 ui_boss_chat / ui_boss_dispatch（仅 app 可见）且 HTTP /api/global/boss/chat 无 token 返回 401、合法 token 返回 200', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v060-boss-hosts-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  let bridge: Awaited<ReturnType<typeof startHttpBridge>> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: ScriptedCall[] = [];
    const registry = new AdapterRegistry();
    const reply = [
      '收到，我先确认需求边界。',
      '',
      '## 需求与进展摘要',
      '目标：验证双模式入口；结论：只读沟通。',
    ].join('\n');
    registry.register(
      createBossDualModeAdapter('reasonix', calls, { bossReplies: [reply] }),
    );
    registry.register(
      createBossDualModeAdapter('codex', calls, { bossReplies: [reply] }),
    );
    const orch = new OrchestratorService({ store, adapters: registry });

    server = createPinhaofanMcpServer(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'v060-boss-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    for (const name of ['ui_boss_chat', 'ui_boss_dispatch']) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, `应注册 ${name}`);
      const ui = tool?._meta?.ui as { visibility?: string[] } | undefined;
      assert.deepEqual(ui?.visibility, ['app'], `${name} 必须仅 app 可见`);
    }
    const chatTool = tools.find((item) => item.name === 'ui_boss_chat');
    assert.ok(chatTool?.inputSchema?.properties?.message);
    assert.ok(chatTool?.inputSchema?.properties?.pipelineId);
    assert.ok(chatTool?.inputSchema?.properties?.autoDispatch);
    const dispatchTool = tools.find((item) => item.name === 'ui_boss_dispatch');
    assert.ok(dispatchTool?.inputSchema?.properties?.pipelineId);
    assert.ok(dispatchTool?.inputSchema?.properties?.prompt);

    const chatRes = await client.callTool({
      name: 'ui_boss_chat',
      arguments: {
        cwd: tmpData,
        title: 'MCP 内部老大对话',
        message: '先澄清订单导出需求',
      },
    });
    const structured = chatRes.structuredContent as
      | {
          pipelineId?: string;
          boss?: { messages?: Array<{ from?: string; text?: string }> };
          snapshot?: { boss?: { status?: string } };
        }
      | undefined;
    assert.ok(structured?.pipelineId);
    assert.ok(
      structured?.boss?.messages?.some((message) => message.from === 'human'),
      'MCP 返回应包含人类消息',
    );
    await waitFor(
      () => store.loadBossState(structured!.pipelineId!)?.status === 'idle',
    );

    bridge = await startHttpBridge(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
      0,
    );
    const validHost = `127.0.0.1:${bridge.port}`;
    const token = bridge.getAuthToken();

    const noToken = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/boss/chat',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: tmpData, message: '无 token 应被拒绝' }),
    });
    assert.equal(noToken.status, 401, '无 token 的 /api/global/boss/chat 应返回 401');

    const noTokenDispatch = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/boss/dispatch',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ pipelineId: structured!.pipelineId }),
    });
    assert.equal(noTokenDispatch.status, 401, '无 token 的 /api/global/boss/dispatch 应返回 401');

    const ok = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/boss/chat',
      headers: {
        host: validHost,
        origin: `http://127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: JSON.stringify({
        cwd: tmpData,
        title: 'HTTP 内部老大对话',
        message: '通过 HTTP 聊需求',
      }),
    });
    assert.equal(ok.status, 200, '带合法 token 的 /api/global/boss/chat 应返回 200');
    const payload = JSON.parse(ok.body) as {
      pipelineId?: string;
      boss?: { messages?: Array<{ from?: string }> };
      snapshot?: { boss?: unknown };
    };
    assert.ok(payload.pipelineId?.startsWith('pf-'));
    assert.ok(payload.boss?.messages?.some((message) => message.from === 'human'));
    assert.ok(payload.snapshot?.boss, '返回快照应附带 boss 状态');
    await waitFor(
      () => store.loadBossState(payload.pipelineId!)?.status === 'idle',
    );
  } finally {
    await bridge?.close();
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
