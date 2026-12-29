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
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import {
  createPinhaofanMcpServer,
  extractConversationIdFromExtra,
} from '../src/hosts/mcp-server.js';
import type { SessionCandidate } from '../src/shared/types.js';

/** 永不完成的本地 mock 适配器：把子 Agent 保持在 running 态供候选排序验证 */
function createPendingRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  for (const id of ['reasonix', 'codex', 'dsh', 'host-delegated', 'openai-compat']) {
    const adapter: WorkerAdapter = {
      id,
      displayName: `Pending ${id}`,
      executionMode: 'local',
      capabilities: {
        streaming: true,
        resume: true,
        review: false,
        metrics: true,
        thinking: false,
      },
      run() {
        return {
          promise: new Promise(() => {
            /* 保持 running 态，不触发收尾 */
          }),
          abort() {},
        };
      },
    };
    registry.register(adapter);
  }
  return registry;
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
  const client = new Client({ name: 'v051-pane-binding-test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

function freezeUpdatedAt(
  store: JsonlRunStore,
  pipelineId: string,
  iso: string,
): void {
  const rec = store.getPipeline(pipelineId);
  assert.ok(rec, `流水线 ${pipelineId} 应存在`);
  store.savePipeline({ ...rec, updatedAt: iso });
}

type ToolCallParams = Parameters<Client['callTool']>[0];

function callToolWithMeta(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): ReturnType<Client['callTool']> {
  const params = meta
    ? { name, arguments: args, _meta: meta }
    : { name, arguments: args };
  return client.callTool(params as unknown as ToolCallParams);
}

/* ------------------ 测试 1：_meta / 环境变量提取会话 ID ------------------ */

test('1. extractConversationIdFromExtra 支持 _meta 多种会话键与环境变量回退', () => {
  const prevEnv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;

    assert.equal(
      extractConversationIdFromExtra({ _meta: { conversationId: 'conv-meta-1' } }),
      'conv-meta-1',
    );
    assert.equal(
      extractConversationIdFromExtra({
        _meta: { 'com.google.antigravity/conversationId': 'conv-meta-2' },
      }),
      'conv-meta-2',
    );
    assert.equal(
      extractConversationIdFromExtra({
        _meta: { 'antigravity/conversationId': 'conv-meta-3' },
      }),
      'conv-meta-3',
    );
    assert.equal(
      extractConversationIdFromExtra({ _meta: { cascadeId: 'conv-cascade' } }),
      'conv-cascade',
    );
    assert.equal(
      extractConversationIdFromExtra({ _meta: { conversationId: '  conv-trim  ' } }),
      'conv-trim',
    );
    assert.equal(extractConversationIdFromExtra({}), undefined);
    assert.equal(extractConversationIdFromExtra(undefined), undefined);
    assert.equal(
      extractConversationIdFromExtra({ _meta: { conversationId: '   ' } }),
      undefined,
    );

    process.env.ANTIGRAVITY_CONVERSATION_ID = 'conv-env-1';
    assert.equal(extractConversationIdFromExtra({}), 'conv-env-1');
    assert.equal(extractConversationIdFromExtra({ _meta: {} }), 'conv-env-1');
    assert.equal(
      extractConversationIdFromExtra({
        _meta: { conversationId: 'conv-meta-wins' },
      }),
      'conv-meta-wins',
      '_meta 命中时优先于环境变量',
    );
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnv;
  }
});

/* ------------------ 测试 2：workbench_open / ui_snapshot 自动绑定与兜底候选 ------------------ */

test('2. workbench_open 未绑定时返回空流水线 + 活跃度排序候选，_meta 带会话时自动绑定', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v051-pane-'));
  const prevEnv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createPendingRegistry(),
      brainRoot: tmpData,
    });
    const pAOld = orch.createPipeline({
      title: 'A 旧任务',
      cwd: tmpData,
      conversationId: 'conv-A',
      conversationTitle: '会话 A',
    });
    const pB = orch.createPipeline({
      title: 'B 最新任务',
      cwd: tmpData,
      conversationId: 'conv-B',
      conversationTitle: '会话 B',
    });
    const pANew = orch.createPipeline({
      title: 'A 新任务',
      cwd: tmpData,
      conversationId: 'conv-A',
      conversationTitle: '会话 A',
    });
    orch.createPipeline({ title: '未绑定任务', cwd: tmpData });

    // A 会话中有一个运行中的子 Agent（虽然会话更新时间更早，也应排在最前）
    const spawned = await orch.spawnAgent({
      pipelineId: pANew.id,
      prompt: '保持运行中的 A 会话任务',
    });
    assert.equal(spawned.agent.status, 'running');

    freezeUpdatedAt(store, pAOld.id, '2026-01-01T00:00:00.000Z');
    freezeUpdatedAt(store, pANew.id, '2026-01-02T00:00:00.000Z');
    freezeUpdatedAt(store, pB.id, '2026-01-03T00:00:00.000Z');

    const ctx = await connectMcp(orch);
    client = ctx.client;
    server = ctx.server;

    const emptyOpen = await callToolWithMeta(client, 'workbench_open', {});
    const emptySnap = emptyOpen.structuredContent as
      | {
          pipelines?: unknown[];
          agents?: unknown[];
          events?: unknown[];
          strictSessionScope?: boolean;
          availableSessions?: SessionCandidate[];
        }
      | undefined;
    assert.equal(emptySnap?.strictSessionScope, true);
    assert.deepEqual(emptySnap?.pipelines, [], '无会话绑定时绝不能返回跨会话流水线');
    assert.deepEqual(emptySnap?.agents, []);
    assert.deepEqual(emptySnap?.events, []);
    const candidates = emptySnap?.availableSessions ?? [];
    assert.equal(candidates.length, 2, '按会话去重且忽略未绑定会话的流水线');
    assert.equal(candidates[0]?.conversationId, 'conv-A');
    assert.equal(candidates[0]?.latestPipelineId, pANew.id);
    assert.equal(candidates[0]?.latestTitle, 'A 新任务');
    assert.equal(candidates[0]?.conversationTitle, '会话 A');
    assert.equal(candidates[0]?.cwd, tmpData);
    assert.equal(candidates[0]?.status, 'active');
    assert.equal(candidates[0]?.runningAgents, 1);
    assert.equal(candidates[1]?.conversationId, 'conv-B');
    assert.equal(candidates[1]?.latestPipelineId, pB.id);
    assert.equal(candidates[1]?.runningAgents, 0);

    // 宿主 _meta 注入 conversationId：workbench_open 自动绑定精确会话
    const metaOpen = await callToolWithMeta(
      client,
      'workbench_open',
      {},
      { conversationId: 'conv-B' },
    );
    const metaSnap = metaOpen.structuredContent as
      | {
          scopedConversationId?: string;
          activePipelineId?: string;
          pipelines?: Array<{ id: string }>;
        }
      | undefined;
    assert.equal(metaSnap?.scopedConversationId, 'conv-B');
    assert.equal(metaSnap?.activePipelineId, pB.id);
    assert.deepEqual(metaSnap?.pipelines?.map((p) => p.id), [pB.id]);

    // 命名空间 _meta 键（com.google.antigravity/conversationId）同样自动绑定
    const metaNsOpen = await callToolWithMeta(
      client,
      'workbench_open',
      {},
      { 'com.google.antigravity/conversationId': 'conv-A' },
    );
    const metaNsSnap = metaNsOpen.structuredContent as
      | {
          scopedConversationId?: string;
          activePipelineId?: string;
          pipelines?: Array<{ id: string }>;
        }
      | undefined;
    assert.equal(metaNsSnap?.scopedConversationId, 'conv-A');
    assert.equal(metaNsSnap?.activePipelineId, pANew.id);
    assert.deepEqual(
      metaNsSnap?.pipelines?.map((p) => p.id).sort(),
      [pAOld.id, pANew.id].sort(),
    );

    // ui_snapshot 无会话绑定：严格空快照 + availableSessions（面板不会空手而归）
    const uiEmpty = await callToolWithMeta(client, 'ui_snapshot', {});
    const uiEmptySnap = uiEmpty.structuredContent as
      | {
          strictSessionScope?: boolean;
          pipelines?: unknown[];
          availableSessions?: SessionCandidate[];
        }
      | undefined;
    assert.equal(uiEmptySnap?.strictSessionScope, true);
    assert.deepEqual(uiEmptySnap?.pipelines, []);
    assert.equal(uiEmptySnap?.availableSessions?.[0]?.conversationId, 'conv-A');

    // ui_snapshot 带 _meta 同样自动绑定宿主会话
    const uiMeta = await callToolWithMeta(
      client,
      'ui_snapshot',
      {},
      { conversationId: 'conv-B' },
    );
    const uiMetaSnap = uiMeta.structuredContent as
      | { scopedConversationId?: string; pipelines?: Array<{ id: string }> }
      | undefined;
    assert.equal(uiMetaSnap?.scopedConversationId, 'conv-B');
    assert.deepEqual(uiMetaSnap?.pipelines?.map((p) => p.id), [pB.id]);

    // 显式 strictSessionScope:false（跨会话历史回放）不得被宿主 _meta 会话锁死
    const replayRes = await callToolWithMeta(
      client,
      'ui_snapshot',
      { pipelineId: pB.id, strictSessionScope: false },
      { conversationId: 'conv-A' },
    );
    const replaySnap = replayRes.structuredContent as
      | { activePipelineId?: string }
      | undefined;
    assert.equal(
      replaySnap?.activePipelineId,
      pB.id,
      '显式非严格回放应能查看其他会话流水线',
    );
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnv;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：listSessionCandidates 去重分组与运行中优先 ------------------ */

test('3. listSessionCandidates 按会话去重取最新、统计运行中子 Agent 并优先排序', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v051-cand-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createPendingRegistry(),
      brainRoot: tmpData,
    });
    const c1Old = orch.createPipeline({
      title: '会话1 旧任务',
      cwd: tmpData,
      conversationId: 'conv-1',
      conversationTitle: '会话一',
    });
    const c1New = orch.createPipeline({
      title: '会话1 新任务',
      cwd: tmpData,
      conversationId: 'conv-1',
      conversationTitle: '会话一',
    });
    const c2 = orch.createPipeline({
      title: '会话2 最新任务',
      cwd: tmpData,
      conversationId: 'conv-2',
      conversationTitle: '会话二',
    });
    const c3 = orch.createPipeline({
      title: '会话3 任务',
      cwd: tmpData,
      conversationId: 'conv-3',
    });
    orch.createPipeline({
      title: '未绑定会话任务',
      cwd: tmpData,
      conversationId: '   ',
    });

    // 同会话两条流水线各有一个运行中子 Agent -> 该组 runningAgents 合计 2
    await orch.spawnAgent({ pipelineId: c1Old.id, prompt: '运行中的旧任务' });
    await orch.spawnAgent({ pipelineId: c1New.id, prompt: '运行中的新任务' });

    freezeUpdatedAt(store, c1Old.id, '2026-02-01T00:00:00.000Z');
    freezeUpdatedAt(store, c3.id, '2026-02-02T00:00:00.000Z');
    freezeUpdatedAt(store, c2.id, '2026-02-03T00:00:00.000Z');
    freezeUpdatedAt(store, c1New.id, '2026-02-04T00:00:00.000Z');

    const candidates = orch.listSessionCandidates(6);
    assert.equal(
      candidates.length,
      3,
      '同会话去重后只保留一个候选，未绑定 / 空白会话被忽略',
    );
    assert.deepEqual(
      candidates.map((c) => c.conversationId),
      ['conv-1', 'conv-2', 'conv-3'],
      '有运行中优先，其余按 updatedAt 降序',
    );
    const first = candidates[0];
    assert.equal(first?.latestPipelineId, c1New.id, '每组取最新 updatedAt 的流水线');
    assert.equal(first?.latestTitle, '会话1 新任务');
    assert.equal(first?.conversationTitle, '会话一');
    assert.equal(first?.cwd, tmpData);
    assert.equal(first?.status, c1New.status);
    assert.equal(first?.runningAgents, 2, '统计该会话组全部运行中子 Agent');
    assert.equal(first?.updatedAt, '2026-02-04T00:00:00.000Z');
    assert.equal(candidates[1]?.runningAgents, 0);
    assert.equal(candidates[1]?.latestPipelineId, c2.id);
    assert.equal(candidates[2]?.latestPipelineId, c3.id);
    assert.equal(candidates[2]?.conversationTitle, undefined, '无会话标题时不伪造');

    const limited = orch.listSessionCandidates(2);
    assert.deepEqual(
      limited.map((c) => c.conversationId),
      ['conv-1', 'conv-2'],
      'limit 参数应限制返回条数',
    );
    assert.deepEqual(orch.listSessionCandidates(0), [], 'limit=0 返回空数组');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
