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
  type WorkerRunResult,
} from '../src/adapters/registry.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import type { SessionSource } from '../src/core/sessions.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type {
  ExecutionMode,
  ExternalSessionSummary,
} from '../src/shared/types.js';

function createMockAdapter(
  id: string,
  executionMode: ExecutionMode = 'local',
): WorkerAdapter {
  return {
    id,
    displayName: `Mock ${id}`,
    executionMode,
    capabilities: {
      streaming: true,
      resume: false,
      review: false,
      metrics: true,
      thinking: false,
    },
    run() {
      // 永不 resolve，避免测试结束后异步回写临时目录
      return {
        promise: new Promise<WorkerRunResult>(() => {}),
        abort() {},
      };
    },
  };
}

function createMockRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(createMockAdapter('reasonix', 'local'));
  registry.register(createMockAdapter('codex', 'local'));
  registry.register(createMockAdapter('host-delegated', 'host-delegated'));
  return registry;
}

function createMockSessionSource(
  sourceId: string,
  sessions: ExternalSessionSummary[],
  digests: Record<string, string>,
): SessionSource {
  return {
    sourceId,
    async listRecentSessions(limit = 30) {
      return sessions.slice(0, limit);
    },
    async loadSessionDigest(sessionId: string) {
      return digests[sessionId];
    },
  };
}

/* ------------------------------ 测试 1：档位真实生效端到端 ------------------------------ */

test('1. 档位切换实时生效：默认角色路由、目标占比与失败升级', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase3-profile-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createMockRegistry(),
    });
    const pipeline = orch.createPipeline({
      title: '档位端到端测试',
      cwd: tmpData,
      profileId: 'ratio-1',
    });
    const pid = pipeline.id;

    // ratio-1：review 阶段默认落到便宜只读审核者
    const r1 = await orch.spawnAgent({
      pipelineId: pid,
      phase: 'review',
      prompt: '初审改动',
    });
    assert.equal(r1.agent.roleId, 'reviewer-deepseek');
    assert.equal(r1.agent.costTier, 'cheap');
    const snap1 = await orch.getSnapshot(pid);
    assert.equal(snap1.ratio?.targetStrongRatio, 0.01);

    // 切到 ratio-20：review 阶段自动升级到 Codex 高深度强模型
    orch.updatePipelineProfile(pid, 'ratio-20');
    const r20 = await orch.spawnAgent({
      pipelineId: pid,
      phase: 'review',
      prompt: '深度审核改动',
    });
    assert.equal(r20.agent.roleId, 'reviewer-codex');
    assert.equal(r20.agent.costTier, 'strong');
    assert.equal(r20.agent.reasoningEffort, 'high');
    const snap20 = await orch.getSnapshot(pid);
    assert.equal(snap20.ratio?.targetStrongRatio, 0.2);

    // 档位切换在事件流中可见（锚定最新子 Agent）
    const switchEvents = store
      .listEvents(pid, 0, 200)
      .filter((e) => e.kind === 'status_changed' && e.title === '切换 AgentSidecar 档位');
    const switchEvent = switchEvents.find((e) => (e.text ?? '').includes('ratio-1 -> ratio-20'));
    assert.ok(switchEvent, '应写入档位切换事件');
    assert.equal(switchEvent.agentId, r1.agent.id, '事件应锚定到最新子 Agent');
    assert.match(switchEvent.text ?? '', /20%/);

    // 切到 ratio-60：implement 默认 executor-codex，review 默认宿主强模型 Pro
    orch.updatePipelineProfile(pid, 'ratio-60');
    const r60Implement = await orch.spawnAgent({
      pipelineId: pid,
      phase: 'implement',
      prompt: '实现核心模块',
    });
    assert.equal(r60Implement.agent.roleId, 'executor-codex');
    const r60Review = await orch.spawnAgent({
      pipelineId: pid,
      phase: 'review',
      prompt: '宿主强模型审核',
    });
    assert.equal(r60Review.agent.roleId, 'worker-host-pro');
    assert.equal(r60Review.agent.executionMode, 'host-delegated');
    assert.equal(r60Review.agent.status, 'waiting_host');
    const snap60 = await orch.getSnapshot(pid);
    assert.equal(snap60.ratio?.targetStrongRatio, 0.6);

    // 切到 ratio-10：repair 连续失败 2 次必须触发自动升级到 executor-codex
    await orch.saveGlobalSettings({ runtime: { maxConcurrentAgents: 6 } });
    orch.updatePipelineProfile(pid, 'ratio-10');
    const r10Repair = await orch.spawnAgent({
      pipelineId: pid,
      phase: 'repair',
      prompt: '修复失败用例',
      consecutiveFailures: 2,
    });
    assert.equal(r10Repair.escalated, true, '连续失败应触发升级');
    assert.equal(r10Repair.agent.roleId, 'executor-codex');
    const snap10 = await orch.getSnapshot(pid);
    assert.equal(snap10.ratio?.targetStrongRatio, 0.1);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------------------ 测试 2：外部会话透传接口 ------------------------------ */

test('2. listExternalSessions 按 source 过滤且 getExternalSessionDigest 正确读取摘要', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase3-sessions-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createMockRegistry(),
    });

    const codexSessions: ExternalSessionSummary[] = [
      {
        source: 'codex',
        sessionId: 'codex-1',
        title: '修复登录超时',
        cwd: 'D:/proj/codex',
        updatedAt: '2026-12-25T10:00:00.000Z',
        model: 'gpt-5.3-codex',
        preview: '已修复登录超时',
      },
    ];
    const reasonixSessions: ExternalSessionSummary[] = [
      {
        source: 'reasonix',
        sessionId: 'rs-1',
        title: '重构支付服务',
        cwd: 'D:/proj/pay',
        updatedAt: '2026-12-25T09:00:00.000Z',
        model: 'deepseek-flash',
        preview: '重构完成',
      },
      {
        source: 'reasonix',
        sessionId: 'rs-2',
        title: '补充边界测试',
        cwd: 'D:/proj/pay',
        updatedAt: '2026-12-25T08:00:00.000Z',
        model: 'deepseek-flash',
        preview: '边界测试通过',
      },
    ];
    orch.sessionHub.register(
      createMockSessionSource('antigravity', [], {}),
    );
    orch.sessionHub.register(
      createMockSessionSource('codex', codexSessions, {
        'codex-1': '### Codex 会话摘要：修复登录超时',
      }),
    );
    orch.sessionHub.register(
      createMockSessionSource('reasonix', reasonixSessions, {
        'rs-1': '### Reasonix 会话摘要：重构支付服务',
      }),
    );

    // 不传 source：合并全部来源并按更新时间倒序
    const all = await orch.listExternalSessions();
    assert.deepEqual(
      all.map((s) => `${s.source}:${s.sessionId}`),
      ['codex:codex-1', 'reasonix:rs-1', 'reasonix:rs-2'],
    );

    // 按 source 过滤
    const codexOnly = await orch.listExternalSessions('codex');
    assert.equal(codexOnly.length, 1);
    assert.ok(codexOnly.every((s) => s.source === 'codex'));
    assert.equal(codexOnly[0].sessionId, 'codex-1');

    const reasonixOnly = await orch.listExternalSessions('reasonix', 1);
    assert.equal(reasonixOnly.length, 1);
    assert.equal(reasonixOnly[0].sessionId, 'rs-1');

    assert.deepEqual(await orch.listExternalSessions('unknown-source'), []);

    // 摘要读取
    const codexDigest = await orch.getExternalSessionDigest('codex', 'codex-1');
    assert.equal(codexDigest, '### Codex 会话摘要：修复登录超时');
    const rsDigest = await orch.getExternalSessionDigest('reasonix', 'rs-1');
    assert.equal(rsDigest, '### Reasonix 会话摘要：重构支付服务');
    assert.equal(await orch.getExternalSessionDigest('reasonix', 'rs-not-exist'), undefined);
    assert.equal(await orch.getExternalSessionDigest('unknown-source', 'codex-1'), undefined);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------------------ 测试 3：MCP 工具注册与元数据边界 ------------------------------ */

interface ToolWithMeta {
  name: string;
  _meta?: Record<string, unknown>;
}

function firstText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : [];
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

test('3. createPinhaofanMcpServer 注册 Phase 3 工具且仅 workbench_open 声明 entrypoints', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase3-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      adapters: createMockRegistry(),
    });
    orch.sessionHub.register(
      createMockSessionSource(
        'codex',
        [
          {
            source: 'codex',
            sessionId: 'codex-mcp-1',
            title: 'MCP 会话测试',
            updatedAt: '2026-12-25T12:00:00.000Z',
            model: 'gpt-5.3-codex',
            preview: '预览内容',
          },
        ],
        { 'codex-mcp-1': '### Codex 会话摘要：MCP 会话测试' },
      ),
    );

    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase3-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((t) => t.name);

    for (const expected of [
      'workbench_open',
      'pipeline_set_profile',
      'sessions_list',
      'session_import_digest',
      'ui_list_sessions',
      'ui_get_external_digest',
      'ui_snapshot',
      'ui_get_digest',
    ]) {
      assert.ok(names.includes(expected), `应注册工具 ${expected}`);
    }

    // 仅 workbench_open 声明 entrypoints / resourceUri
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

    // UI 私有工具必须是 app 可见，模型工具不得声明 visibility
    const uiOnly = ['ui_list_sessions', 'ui_get_external_digest'];
    for (const name of uiOnly) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `应存在 ${name}`);
      const ui = tool._meta?.ui as { visibility?: string[] } | undefined;
      assert.deepEqual(ui?.visibility, ['app'], `${name} 应为仅 UI 可见`);
    }
    for (const name of ['pipeline_set_profile', 'sessions_list', 'session_import_digest']) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `应存在 ${name}`);
      const ui = tool._meta?.ui as { visibility?: string[]; resourceUri?: string } | undefined;
      assert.equal(ui?.visibility, undefined, `${name} 不应限制为仅 UI 可见`);
      assert.equal(ui?.resourceUri, undefined, `${name} 不得声明 ui.resourceUri`);
    }

    // 调用新工具验证返回结构
    const pipeline = orch.createPipeline({
      title: 'MCP 档位工具测试',
      cwd: tmpData,
      profileId: 'ratio-1',
    });
    const setProfile = await client.callTool({
      name: 'pipeline_set_profile',
      arguments: { pipelineId: pipeline.id, profileId: 'ratio-20' },
    });
    const setText = firstText(setProfile);
    assert.match(setText, /ratio-20/);
    assert.match(setText, /目标强模型占比：20%/);
    assert.match(setText, /review: reviewer-codex/);
    assert.match(setText, /plan: reviewer-deepseek/);

    const listRes = await client.callTool({
      name: 'sessions_list',
      arguments: { source: 'codex', limit: 5 },
    });
    const listText = firstText(listRes);
    assert.match(listText, /外部会话/);
    assert.match(listText, /codex-mcp-1/);
    assert.doesNotMatch(listText, /reasonix/);

    const digestRes = await client.callTool({
      name: 'session_import_digest',
      arguments: { source: 'codex', sessionId: 'codex-mcp-1' },
    });
    const digestText = firstText(digestRes);
    assert.equal(digestText, '### Codex 会话摘要：MCP 会话测试');

    const uiListRes = await client.callTool({
      name: 'ui_list_sessions',
      arguments: { source: 'codex' },
    });
    const uiSessions = (uiListRes.structuredContent as { sessions?: Array<{ sessionId: string }> })
      ?.sessions;
    assert.ok(Array.isArray(uiSessions), 'ui_list_sessions 应返回 structuredContent.sessions');
    assert.equal(uiSessions?.[0].sessionId, 'codex-mcp-1');

    const uiDigestRes = await client.callTool({
      name: 'ui_get_external_digest',
      arguments: { source: 'codex', sessionId: 'codex-mcp-1' },
    });
    const uiDigest = (uiDigestRes.structuredContent as { digest?: string })?.digest;
    assert.equal(uiDigest, '### Codex 会话摘要：MCP 会话测试');
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
