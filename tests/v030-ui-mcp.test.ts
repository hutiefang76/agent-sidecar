import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';

interface ToolWithAnnotations {
  name: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

function firstText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

async function connectMcp(tmpData: string): Promise<{
  client: Client;
  server: ReturnType<typeof createPinhaofanMcpServer>;
  orchestrator: OrchestratorService;
}> {
  const orchestrator = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
  const server = createPinhaofanMcpServer(orchestrator, () => '<!doctype html><html></html>');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v030-ui-mcp-test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server, orchestrator };
}

/* ------------------ 测试 1：telemetry_configure 治理配置与持久化 ------------------ */

test('1. telemetry_configure 配置治理模式/三级阈值/Stop 钩子/临时放行并持久化到 config.json', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v030-telemetry-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const ctx = await connectMcp(tmpData);
    client = ctx.client;
    server = ctx.server;
    const orch = ctx.orchestrator;

    const res = await client.callTool({
      name: 'telemetry_configure',
      arguments: {
        governanceMode: 'ask',
        warnTokens: 12000,
        askTokens: 20000,
        blockTokens: 32000,
        askDirectFiles: 2,
        blockDirectFiles: 4,
        stopGuardEnabled: false,
        bypassConversationId: 'conv-v030-test',
      },
    });
    const text = firstText(res);
    assert.match(text, /治理模式：ask/, '返回摘要应展示当前治理模式');
    assert.match(text, /12k \/ 20k \/ 32k/, '返回摘要应展示三级阈值');
    assert.match(
      text,
      /直改文件门禁：审批 ≥ 2 文件 \/ 强拦 ≥ 4 文件/,
      '返回摘要应展示直改文件门禁阈值',
    );
    assert.match(text, /实时比例 \/ 目标比例/, '返回摘要应使用实时比例/目标比例术语');
    assert.match(text, /防忘 Stop 钩子：关/, '返回摘要应展示 Stop 钩子关闭');
    assert.match(text, /临时放行会话数：1/, '返回摘要应展示临时放行会话数');

    const configPath = path.join(tmpData, 'config.json');
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      telemetry?: Record<string, unknown>;
    };
    assert.equal(persisted.telemetry?.governanceMode, 'ask', 'config.json 应持久化治理模式');
    assert.equal(persisted.telemetry?.warnTokens, 12000, 'config.json 应持久化 warnTokens');
    assert.equal(persisted.telemetry?.askTokens, 20000, 'config.json 应持久化 askTokens');
    assert.equal(persisted.telemetry?.blockTokens, 32000, 'config.json 应持久化 blockTokens');
    assert.equal(
      persisted.telemetry?.askDirectFiles,
      2,
      'config.json 应持久化 askDirectFiles',
    );
    assert.equal(
      persisted.telemetry?.blockDirectFiles,
      4,
      'config.json 应持久化 blockDirectFiles',
    );
    assert.equal(
      persisted.telemetry?.stopGuardEnabled,
      false,
      'config.json 应持久化 stopGuardEnabled',
    );
    assert.deepEqual(
      persisted.telemetry?.bypassedConversations,
      ['conv-v030-test'],
      'config.json 应持久化临时放行会话',
    );

    const live = orch.getTelemetryConfig();
    assert.equal(live.governanceMode, 'ask');
    assert.equal(live.warnTokens, 12000);
    assert.equal(live.askTokens, 20000);
    assert.equal(live.blockTokens, 32000);
    assert.equal(live.askDirectFiles, 2);
    assert.equal(live.blockDirectFiles, 4);
    assert.equal(live.stopGuardEnabled, false);
    assert.deepEqual(live.bypassedConversations, ['conv-v030-test']);

    // 清除临时放行：仅更新 bypassedConversations，其余字段保持原值
    const cleared = await client.callTool({
      name: 'telemetry_configure',
      arguments: { clearBypassConversationId: 'conv-v030-test' },
    });
    assert.match(firstText(cleared), /临时放行会话数：0/, '清除后临时放行数应为 0');

    const persistedAfterClear = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      telemetry?: Record<string, unknown>;
    };
    assert.deepEqual(
      persistedAfterClear.telemetry?.bypassedConversations ?? [],
      [],
      '清除后 config.json 不再包含该临时放行会话',
    );
    assert.equal(
      persistedAfterClear.telemetry?.governanceMode,
      'ask',
      '未传字段应保持原值（governanceMode）',
    );
    assert.equal(
      persistedAfterClear.telemetry?.stopGuardEnabled,
      false,
      '未传字段应保持原值（stopGuardEnabled）',
    );
    assert.equal(persistedAfterClear.telemetry?.warnTokens, 12000, '未传字段应保持原值（warnTokens）');
    assert.equal(
      persistedAfterClear.telemetry?.askDirectFiles,
      2,
      '未传字段应保持原值（askDirectFiles）',
    );
    assert.equal(
      persistedAfterClear.telemetry?.blockDirectFiles,
      4,
      '未传字段应保持原值（blockDirectFiles）',
    );
    assert.match(
      firstText(cleared),
      /直改文件门禁：审批 ≥ 2 文件 \/ 强拦 ≥ 4 文件/,
      '清除临时放行不应重置直改文件门禁阈值',
    );
  } finally {
    await client?.close();
    await server?.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：MCP Tool Annotations 只读 / 非破坏性注解 ------------------ */

test('2. MCP 只读工具声明 readOnlyHint:true 与 destructiveHint:false，编排工具声明非破坏性注解', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v030-annotations-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const ctx = await connectMcp(tmpData);
    client = ctx.client;
    server = ctx.server;

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithAnnotations[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of [
      'workbench_open',
      'pipeline_wait',
      'pipeline_digest',
      'monitor_sessions',
    ]) {
      const tool = byName.get(name);
      assert.ok(tool, `应注册只读工具 ${name}`);
      assert.equal(
        tool?.annotations?.readOnlyHint,
        true,
        `${name} 应声明 readOnlyHint: true`,
      );
      assert.equal(
        tool?.annotations?.destructiveHint,
        false,
        `${name} 应声明 destructiveHint: false`,
      );
      assert.equal(
        tool?.annotations?.idempotentHint,
        true,
        `${name} 应声明 idempotentHint: true`,
      );
      assert.equal(
        tool?.annotations?.openWorldHint,
        false,
        `${name} 应声明 openWorldHint: false`,
      );
    }

    for (const name of [
      'pipeline_create',
      'agent_spawn',
      'telemetry_configure',
      'pipeline_resume',
    ]) {
      const tool = byName.get(name);
      assert.ok(tool, `应注册非破坏性编排工具 ${name}`);
      assert.equal(
        tool?.annotations?.readOnlyHint,
        false,
        `${name} 应声明 readOnlyHint: false`,
      );
      assert.equal(
        tool?.annotations?.destructiveHint,
        false,
        `${name} 应声明 destructiveHint: false`,
      );
      assert.equal(
        tool?.annotations?.openWorldHint,
        false,
        `${name} 应声明 openWorldHint: false`,
      );
    }
  } finally {
    await client?.close();
    await server?.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：getSnapshot 5 秒 git 改动缓存 ------------------ */

test('3. orchestrator.getSnapshot 连续调用命中 git 改动缓存且正常返回快照', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v030-snapshot-'));
  const orchestrator = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
  try {
    const repoCwd = process.cwd();
    const pipeline = orchestrator.createPipeline({
      title: 'v030 git 缓存验证',
      cwd: repoCwd,
    });

    const first = await orchestrator.getSnapshot(pipeline.id);
    const second = await orchestrator.getSnapshot(pipeline.id);

    assert.equal(first.activePipelineId, pipeline.id, '首次快照应指向目标流水线');
    assert.equal(second.activePipelineId, pipeline.id, '二次快照应指向目标流水线');
    assert.ok(Array.isArray(first.gitChanges), '首次快照应返回 gitChanges 数组');
    assert.ok(Array.isArray(second.gitChanges), '二次快照应返回 gitChanges 数组');
    assert.deepEqual(second.gitChanges, first.gitChanges, '连续两次快照的 git 改动应一致');
    assert.equal(
      second.gitChanges,
      first.gitChanges,
      '5 秒 TTL 内第二次应命中缓存并复用同一数组引用',
    );

    const internals = orchestrator as unknown as {
      gitChangesCache: Map<string, { at: number; files: unknown[] }>;
    };
    assert.ok(internals.gitChangesCache instanceof Map, '应存在内部 gitChangesCache');
    const entry = internals.gitChangesCache.get(repoCwd);
    assert.ok(entry, '应写入 repoCwd 对应的 gitChangesCache 条目');
    assert.equal(entry?.files, first.gitChanges, '缓存条目应复用首次快照的 gitChanges 引用');
    assert.ok(typeof entry?.at === 'number' && entry.at > 0, '缓存条目应记录时间戳');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
