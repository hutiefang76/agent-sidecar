import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  OrchestratorService,
  computePipelineBilling,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import {
  AntigravityHostProbe,
  CodexHostProbe,
} from '../src/core/host-probe.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import { APP_VERSION } from '../src/shared/version.js';
import type { AgentRunRecord } from '../src/shared/types.js';

/* ------------------ 公共测试辅助 ------------------ */

function codexSessionMetaLine(cwd: string, id: string): string {
  return JSON.stringify({
    timestamp: '2026-12-27T09:59:00.000Z',
    type: 'session_meta',
    payload: { id, cwd },
  });
}

function codexTokenCountLine(usage: {
  input: number;
  cached: number;
  output: number;
  total: number;
}): string {
  return JSON.stringify({
    timestamp: '2026-12-27T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: usage.input,
          cached_input_tokens: usage.cached,
          output_tokens: usage.output,
          total_tokens: usage.total,
        },
      },
    },
  });
}

function makeCompletedAgent(input: {
  id: string;
  pipelineId: string;
  costTier: AgentRunRecord['costTier'];
  inputTokens: number;
  outputTokens: number;
  steps?: number;
}): AgentRunRecord {
  const iso = '2026-12-27T00:00:00.000Z';
  return {
    id: input.id,
    pipelineId: input.pipelineId,
    phase: 'implement',
    roleId: 'executor-deepseek',
    roleLabel: '便宜执行',
    archetype: 'executor',
    adapter: 'reasonix',
    executionMode: 'local',
    model: 'deepseek-flash',
    costTier: input.costTier,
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
    metrics: {
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      steps: input.steps ?? 1,
    },
  };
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
  const client = new Client({ name: 'v090-ux-billing-test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

function extractToolText(result: unknown): string {
  const content =
    (result as { content?: Array<{ type?: string; text?: string }> })?.content ??
    [];
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string)
    .join('\n');
}

/* ------------------ 测试 1：版本号统一 2.3.0 ------------------ */

test('1. APP_VERSION === 2.3.0 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };

  assert.equal(APP_VERSION, '2.3.0');
  assert.equal(pkg.version, '2.3.0', 'package.json 版本应为 2.3.0');
  assert.equal(plugin.version, '2.3.0', 'plugin/plugin.json 版本应为 2.3.0');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：CodexHostProbe 按 cwd + 时间窗回退匹配 ------------------ */

test('2. CodexHostProbe 支持无 conversationId 按 cwd + 时间窗匹配 rollout 并读出 total_token_usage；Antigravity 返回来源口径', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-probe-'));
  try {
    const sessionsRoot = path.join(tmpDir, 'codex-sessions');
    const dayDir = path.join(sessionsRoot, '2026', '12', '27');
    fs.mkdirSync(dayDir, { recursive: true });

    const workspaceA = path.join(tmpDir, 'project-a');
    const workspaceB = path.join(tmpDir, 'project-b');
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });

    const nowSec = Date.now() / 1000;
    const oldAPath = path.join(dayDir, 'rollout-2026-12-27-old-a.jsonl');
    fs.writeFileSync(
      oldAPath,
      `${[
        codexSessionMetaLine(workspaceA, 'sess-old-a'),
        codexTokenCountLine({ input: 80, cached: 20, output: 20, total: 100 }),
      ].join('\n')}\n`,
      'utf8',
    );
    const bPath = path.join(dayDir, 'rollout-2026-12-27-old-b.jsonl');
    fs.writeFileSync(
      bPath,
      `${[
        codexSessionMetaLine(workspaceB, 'sess-old-b'),
        codexTokenCountLine({ input: 4000, cached: 1000, output: 1000, total: 5000 }),
      ].join('\n')}\n`,
      'utf8',
    );
    const recentAPath = path.join(dayDir, 'rollout-2026-12-27-recent-a.jsonl');
    fs.writeFileSync(
      recentAPath,
      `${[
        codexSessionMetaLine(workspaceA, 'sess-recent-a'),
        codexTokenCountLine({ input: 500, cached: 300, output: 100, total: 600 }),
        codexTokenCountLine({ input: 1000, cached: 600, output: 200, total: 1200 }),
      ].join('\n')}\n`,
      'utf8',
    );

    fs.utimesSync(oldAPath, nowSec - 7200, nowSec - 7200);
    fs.utimesSync(bPath, nowSec - 120, nowSec - 120);
    fs.utimesSync(recentAPath, nowSec - 60, nowSec - 60);

    const probe = new CodexHostProbe({ sessionsRoot });

    // 无 conversationId，仅凭 cwd + 时间窗匹配到最近的 A 项目 rollout
    const byCwd = probe.measure(undefined, {
      cwd: workspaceA,
      createdAtMs: Date.now(),
    });
    assert.ok(byCwd, '缺失 conversationId 时应按 cwd 匹配到 rollout');
    assert.equal(byCwd?.sourcePath, recentAPath);
    assert.equal(byCwd?.sourceKind, 'codex_rollout');
    assert.equal(byCwd?.inputTokens, 1000);
    assert.equal(byCwd?.outputTokens, 200);
    assert.equal(byCwd?.cachedTokens, 600);
    assert.equal(byCwd?.totalTokens, 1200);
    assert.equal(byCwd?.cacheHitRate, 0.6);
    assert.equal(byCwd?.bytes, fs.statSync(recentAPath).size);
    assert.equal(
      byCwd?.estimatedTokens,
      Math.round(fs.statSync(recentAPath).size / 3.5),
    );

    // cwd 路径规范化：斜杠差异 / 尾分隔符 / Windows 大小写差异
    const slashCwd = `${workspaceA.replace(/\\/g, '/')}/`;
    const bySlashCwd = probe.measure('', {
      cwd: slashCwd,
      createdAtMs: Date.now(),
    });
    assert.equal(bySlashCwd?.sourcePath, recentAPath);
    if (process.platform === 'win32') {
      const upperCwd = workspaceA.toUpperCase();
      const byUpperCwd = probe.measure(undefined, {
        cwd: upperCwd,
        createdAtMs: Date.now(),
      });
      assert.equal(
        byUpperCwd?.sourcePath,
        recentAPath,
        'Windows 下 cwd 比较应忽略大小写',
      );
    }

    // conversationId 未命中任何 rollout 时同样回退 cwd 匹配
    const byMissingId = probe.measure('conv-does-not-exist', {
      cwd: workspaceA,
      createdAtMs: Date.now(),
    });
    assert.equal(byMissingId?.sourcePath, recentAPath);
    assert.equal(byMissingId?.totalTokens, 1200);

    // B 项目应匹配到 B 的 rollout（total_tokens 5000）
    const byB = probe.measure(undefined, {
      cwd: workspaceB,
      createdAtMs: Date.now(),
    });
    assert.equal(byB?.sourcePath, bPath);
    assert.equal(byB?.totalTokens, 5000);

    // 安全：非法 conversationId 绝不借 cwd 回退绕过校验；无线索返回 undefined
    assert.equal(
      probe.measure('../evil', { cwd: workspaceA, createdAtMs: Date.now() }),
      undefined,
    );
    assert.equal(probe.measure(undefined), undefined);
    assert.equal(probe.measure(''), undefined);

    // Antigravity 探针返回来源口径与全会话估算总量
    const brainRoot = path.join(tmpDir, 'brain');
    const logDir = path.join(
      brainRoot,
      'conv-ag',
      '.system_generated',
      'logs',
    );
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'user', text: 'x'.repeat(700) })}\n`,
      'utf8',
    );
    const agProbe = new AntigravityHostProbe({ brainRoot });
    const agSample = agProbe.measure('conv-ag');
    assert.ok(agSample);
    assert.equal(agSample?.sourceKind, 'antigravity_transcript');
    assert.equal(agSample?.totalTokens, agSample?.estimatedTokens);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：Codex 流水线无 conversationId 增量计量 ------------------ */

test('3. OrchestratorService 在 Codex 流水线无 conversationId 但有 cwd 时按 rollout 实测增量更新 primaryHostMetrics 与 sessionTotal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-orch-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const workspace = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const codexRoot = path.join(tmpDir, 'codex-sessions');
    const dayDir = path.join(codexRoot, '2026', '12', '27');
    fs.mkdirSync(dayDir, { recursive: true });
    const rolloutPath = path.join(dayDir, 'rollout-v090-codex.jsonl');
    fs.writeFileSync(
      rolloutPath,
      `${[
        codexSessionMetaLine(workspace, 'codex-v090-sess'),
        codexTokenCountLine({ input: 800, cached: 500, output: 100, total: 900 }),
      ].join('\n')}\n`,
      'utf8',
    );

    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      codexSessionsRoot: codexRoot,
      brainRoot: path.join(tmpDir, 'brain'),
      skipOrphanReconcile: true,
    });

    const pipeline = orch.createPipeline({
      title: 'Codex 实测账单',
      cwd: workspace,
      hostKind: 'codex',
    });
    assert.equal(pipeline.hostConversationId, undefined);
    assert.equal(
      pipeline.primaryHostTokenSource,
      'codex_rollout',
      '建流水线时即应记录 codex_rollout 来源',
    );
    assert.equal(
      pipeline.primaryHostBaselineTokens,
      900,
      '建流水线应记录 rollout total_token_usage 基线',
    );
    assert.equal(pipeline.primaryHostSessionTotalTokens, 900);
    assert.equal(pipeline.primaryHostMetrics.inputTokens, 0);

    // 模拟 Codex 会话继续增长：total_token_usage 从 900 增至 1800
    fs.appendFileSync(
      rolloutPath,
      `${codexTokenCountLine({ input: 1500, cached: 900, output: 300, total: 1800 })}\n`,
      'utf8',
    );

    const snap = await orch.getSnapshot(pipeline.id);
    const saved = store.getPipeline(pipeline.id);
    assert.ok(saved);
    assert.equal(
      saved?.primaryHostMetrics.inputTokens,
      900,
      '增量 delta = 1800 - 900 = 900 应计入 primaryHostMetrics',
    );
    assert.equal(saved?.primaryHostMetrics.outputTokens, 0);
    assert.equal(saved?.primaryHostSessionTotalTokens, 1800);
    assert.equal(saved?.primaryHostBaselineTokens, 900);
    assert.equal(saved?.primaryHostTokenSource, 'codex_rollout');
    assert.equal(saved?.primaryHostMetrics.cacheHitRate, 0.6);

    assert.ok(snap.ratio, '快照应返回 ratio');
    assert.equal(snap.ratio?.primaryHostTokens, 900);
    assert.equal(snap.ratio?.sessionTotalHostTokens, 1800);
    assert.equal(snap.ratio?.hostTokenSource, 'codex_rollout');
    assert.equal(snap.ratio?.hostCacheHitRate, 0.6);
    assert.equal(snap.ratio?.hostKind, 'codex');
    assert.equal(snap.ratio?.savedRatio, 0);

    // 无新增 Token 时再次只读快照：不应继续累加或刷新 updatedAt
    const updatedAtAfterGrowth = saved?.updatedAt;
    const secondSnap = await orch.getSnapshot(pipeline.id);
    const afterSecond = store.getPipeline(pipeline.id);
    assert.equal(afterSecond?.primaryHostMetrics.inputTokens, 900);
    assert.equal(
      afterSecond?.updatedAt,
      updatedAtAfterGrowth,
      '0 增量只读同步不得修改 updatedAt',
    );
    assert.equal(secondSnap.ratio?.primaryHostTokens, 900);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：已收口流水线只读同步不篡改 updatedAt ------------------ */

test('4. 已收口（completed）流水线调用 getSnapshot / getSupervision 不会篡改 updatedAt 与历史 Token', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-closed-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const workspace = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const codexRoot = path.join(tmpDir, 'codex-sessions');
    const dayDir = path.join(codexRoot, '2026', '12', '27');
    fs.mkdirSync(dayDir, { recursive: true });
    const rolloutPath = path.join(dayDir, 'rollout-v090-closed.jsonl');
    fs.writeFileSync(
      rolloutPath,
      `${[
        codexSessionMetaLine(workspace, 'codex-v090-closed'),
        codexTokenCountLine({ input: 800, cached: 400, output: 200, total: 1000 }),
      ].join('\n')}\n`,
      'utf8',
    );

    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      codexSessionsRoot: codexRoot,
      brainRoot: path.join(tmpDir, 'brain'),
      skipOrphanReconcile: true,
    });

    const pipeline = orch.createPipeline({
      title: '已收口流水线',
      cwd: workspace,
      hostKind: 'codex',
    });
    const closedIso = '2026-01-01T00:00:00.000Z';
    const rec = store.getPipeline(pipeline.id);
    assert.ok(rec);
    rec!.status = 'completed';
    rec!.updatedAt = closedIso;
    rec!.closedAt = closedIso;
    store.savePipeline(rec!);

    // 收口后 rollout 又有大量增长，只读快照不得回写该历史流水线
    fs.appendFileSync(
      rolloutPath,
      `${codexTokenCountLine({ input: 4000, cached: 1000, output: 1000, total: 5000 })}\n`,
      'utf8',
    );

    const snap = await orch.getSnapshot(pipeline.id);
    const afterSnap = store.getPipeline(pipeline.id);
    assert.equal(afterSnap?.updatedAt, closedIso, '已收口流水线 updatedAt 不得被刷新');
    assert.equal(afterSnap?.primaryHostMetrics.inputTokens, 0);
    assert.equal(snap.ratio?.primaryHostTokens, 0);

    orch.getSupervision(pipeline.id);
    const afterSupervision = store.getPipeline(pipeline.id);
    assert.equal(
      afterSupervision?.updatedAt,
      closedIso,
      '已收口流水线 getSupervision 不得篡改 updatedAt',
    );
    assert.equal(afterSupervision?.primaryHostMetrics.inputTokens, 0);

    // 活跃流水线 0 增量只读同步同样不得修改 updatedAt
    const activeIso = '2026-01-02T00:00:00.000Z';
    const active = orch.createPipeline({
      title: '活跃无增量流水线',
      cwd: workspace,
      hostKind: 'codex',
    });
    const activeRec = store.getPipeline(active.id);
    assert.ok(activeRec);
    activeRec!.updatedAt = activeIso;
    store.savePipeline(activeRec!);
    await orch.getSnapshot(active.id);
    const activeAfter = store.getPipeline(active.id);
    assert.equal(
      activeAfter?.updatedAt,
      activeIso,
      '活跃流水线无 Token 增量时只读同步不得修改 updatedAt',
    );
    assert.equal(activeAfter?.primaryHostMetrics.inputTokens, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：getGlobalOverview().pipelineBilling 历史流水线不漏算 ------------------ */

test('5. getGlobalOverview().pipelineBilling 为非活跃历史流水线正确汇总 pinhaofanTokens + primaryHostTokens + savedRatio', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-billing-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'no-codex-sessions'),
      skipOrphanReconcile: true,
    });

    const pipeline = orch.createPipeline({
      title: '历史收口流水线',
      cwd: tmpDir,
    });
    const rec = store.getPipeline(pipeline.id);
    assert.ok(rec);
    rec!.status = 'completed';
    rec!.updatedAt = '2026-01-01T00:00:00.000Z';
    rec!.primaryHostMetrics = { inputTokens: 200, outputTokens: 100, steps: 2 };
    store.savePipeline(rec!);

    store.saveAgent(
      makeCompletedAgent({
        id: 'ag-cheap-1',
        pipelineId: pipeline.id,
        costTier: 'cheap',
        inputTokens: 300,
        outputTokens: 100,
      }),
    );
    store.saveAgent(
      makeCompletedAgent({
        id: 'ag-standard-1',
        pipelineId: pipeline.id,
        costTier: 'standard',
        inputTokens: 100,
        outputTokens: 20,
      }),
    );
    store.saveAgent(
      makeCompletedAgent({
        id: 'ag-strong-1',
        pipelineId: pipeline.id,
        costTier: 'strong',
        inputTokens: 80,
        outputTokens: 20,
      }),
    );

    const overview = await orch.getGlobalOverview();
    const billing = overview.pipelineBilling?.[pipeline.id];
    assert.ok(billing, 'pipelineBilling 必须包含非活跃历史流水线');
    assert.equal(billing!.pinhaofanTokens, 520, 'cheap 400 + standard 120');
    assert.equal(billing!.primaryHostTokens, 300);
    assert.equal(billing!.hostTokens, 400, 'primaryHost 300 + strong 子 Agent 100');
    assert.equal(billing!.totalTokens, 920);
    assert.ok(Math.abs(billing!.hostRatio - 400 / 920) < 1e-9);
    assert.ok(Math.abs(billing!.savedRatio - 520 / 920) < 1e-9);
    assert.equal(billing!.hostTokenSource, 'mcp_baseline');
    assert.equal(billing!.hostKind, 'antigravity');
    assert.equal(billing!.agentCount, 3);
    assert.equal(billing!.runningAgents, 0);

    // 直接调用纯函数辅助也保持一致
    const direct = computePipelineBilling(
      store.getPipeline(pipeline.id)!,
      store.listAgents(pipeline.id),
    );
    assert.deepEqual(direct, billing);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：workbench_open 直达链接带 ?pipeline= ------------------ */

test('6. workbench_open 在有 pipelineId 时返回文本携带 /?pipeline=<id> 直达链接并提示总控地址', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  const prevEnv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({
      store,
      brainRoot: tmpData,
      codexSessionsRoot: path.join(tmpData, 'no-codex'),
      skipOrphanReconcile: true,
    });
    orch.setHttpUrl('http://127.0.0.1:4567/');
    const pipeline = orch.createPipeline({
      title: '直达链接测试流水线',
      cwd: tmpData,
      conversationId: 'conv-v090',
      conversationTitle: 'v090 测试会话',
    });

    const ctx = await connectMcp(orch);
    client = ctx.client;
    server = ctx.server;

    const result = await client.callTool({
      name: 'workbench_open',
      arguments: {
        pipelineId: pipeline.id,
        conversationId: 'conv-v090',
      },
    });
    const text = extractToolText(result);
    const expectedLink = `http://127.0.0.1:4567/?pipeline=${encodeURIComponent(pipeline.id)}`;
    assert.ok(
      text.includes(expectedLink),
      `workbench_open 返回文本应包含直达链接 ${expectedLink}，实际：${text}`,
    );
    assert.ok(
      text.includes('http://127.0.0.1:4567'),
      '同时应提示总控可访问的 Web 地址',
    );
    assert.equal(text.includes('//?pipeline='), false, '不要出现双斜杠');
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnv;
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 7（P1-1 回归）：新建流水线时 rollout 尚无 token_count 不漏计 ------------------ */

test('7. P1-1：新建 Codex 流水线时 rollout 尚无 token_count，随后首次写入 15000 应完整计入且基线为 0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-p1-1-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const workspace = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const codexRoot = path.join(tmpDir, 'codex-sessions');
    const dayDir = path.join(codexRoot, '2026', '12', '27');
    fs.mkdirSync(dayDir, { recursive: true });
    const rolloutPath = path.join(dayDir, 'rollout-v090-p1-1.jsonl');
    // 仅含 session_meta，尚无 token_count
    fs.writeFileSync(
      rolloutPath,
      `${codexSessionMetaLine(workspace, 'codex-v090-p1-1-sess')}\n`,
      'utf8',
    );

    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      codexSessionsRoot: codexRoot,
      brainRoot: path.join(tmpDir, 'brain'),
      skipOrphanReconcile: true,
    });

    const pipeline = orch.createPipeline({
      title: 'P1-1 零漏计基线',
      cwd: workspace,
      hostKind: 'codex',
    });
    assert.equal(
      pipeline.primaryHostTokenSource,
      'codex_rollout',
      '命中 rollout 即使尚无 token_count 也应立即固定来源口径',
    );
    assert.equal(
      pipeline.primaryHostBaselineTokens,
      0,
      '尚无 token_count 时基线必须立即固化为 0，后续首笔消耗才不会漏计',
    );
    assert.equal(
      pipeline.primaryHostRolloutPath,
      rolloutPath,
      '命中 rollout 时必须立即固化 rollout 文件路径',
    );
    assert.equal(pipeline.primaryHostMetrics.inputTokens, 0);

    // 同轮后续首次写入 token_count（total=15000），触发同步应完整计入 15000
    fs.appendFileSync(
      rolloutPath,
      `${codexTokenCountLine({ input: 10000, cached: 2000, output: 5000, total: 15000 })}\n`,
      'utf8',
    );
    await orch.getSnapshot(pipeline.id);
    const saved = store.getPipeline(pipeline.id);
    assert.ok(saved);
    assert.equal(saved?.primaryHostBaselineTokens, 0, '基线应保持 0');
    assert.equal(
      saved?.primaryHostMetrics.inputTokens,
      15000,
      '第一笔主会话消耗 15000 必须完整计入，绝不漏计',
    );
    assert.equal(saved?.primaryHostSessionTotalTokens, 15000);
    assert.equal(saved?.primaryHostRolloutPath, rolloutPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 8（P1-2 回归）：不误绑旧 rollout + 固化路径后不串会话 ------------------ */

test('8. P1-2：同 cwd 的 3 天前旧 rollout 绝不误绑；固化 primaryHostRolloutPath 后新并发 rollout 不串会话', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v090-p1-2-'));
  try {
    /* 阶段 A：同 cwd 仅存在 3 天前旧 rollout（total=500000），Probe 绝不误绑 */
    const oldWorkspace = path.join(tmpDir, 'workspace-old');
    fs.mkdirSync(oldWorkspace, { recursive: true });
    const oldRoot = path.join(tmpDir, 'codex-sessions-old');
    const oldDayDir = path.join(oldRoot, '2026', '12', '24');
    fs.mkdirSync(oldDayDir, { recursive: true });
    const oldRolloutPath = path.join(oldDayDir, 'rollout-v090-old-3d.jsonl');
    fs.writeFileSync(
      oldRolloutPath,
      `${[
        codexSessionMetaLine(oldWorkspace, 'codex-v090-old-3d'),
        codexTokenCountLine({ input: 300000, cached: 100000, output: 200000, total: 500000 }),
      ].join('\n')}\n`,
      'utf8',
    );
    const nowSec = Date.now() / 1000;
    fs.utimesSync(oldRolloutPath, nowSec - 3 * 86400, nowSec - 3 * 86400);

    const oldProbe = new CodexHostProbe({ sessionsRoot: oldRoot });
    assert.equal(
      oldProbe.measure(undefined, { cwd: oldWorkspace, createdAtMs: Date.now() }),
      undefined,
      '传入 createdAtMs 时，时间窗外 3 天前的旧 rollout 绝不误绑',
    );
    assert.equal(
      oldProbe.measure(undefined, { cwd: oldWorkspace }),
      undefined,
      '未传 createdAtMs 时，超过 60 分钟的旧 rollout 绝不误绑',
    );

    /* 阶段 B：已固化 primaryHostRolloutPath 后，同 cwd 出现更新并发 rollout 仍读原绑定文件 */
    const dataDir = path.join(tmpDir, 'data');
    const workspace = path.join(tmpDir, 'workspace-bound');
    fs.mkdirSync(workspace, { recursive: true });
    const codexRoot = path.join(tmpDir, 'codex-sessions-bound');
    const dayDir = path.join(codexRoot, '2026', '12', '27');
    fs.mkdirSync(dayDir, { recursive: true });
    const boundPath = path.join(dayDir, 'rollout-v090-bound-a.jsonl');
    fs.writeFileSync(
      boundPath,
      `${[
        codexSessionMetaLine(workspace, 'codex-v090-bound-a'),
        codexTokenCountLine({ input: 700, cached: 300, output: 300, total: 1000 }),
      ].join('\n')}\n`,
      'utf8',
    );
    fs.utimesSync(boundPath, Math.floor(Date.now() / 1000) - 60, Math.floor(Date.now() / 1000) - 60);

    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      codexSessionsRoot: codexRoot,
      brainRoot: path.join(tmpDir, 'brain'),
      skipOrphanReconcile: true,
    });
    const pipeline = orch.createPipeline({
      title: 'P1-2 固化 rollout 路径',
      cwd: workspace,
      hostKind: 'codex',
    });
    assert.equal(pipeline.primaryHostRolloutPath, boundPath);
    assert.equal(pipeline.primaryHostBaselineTokens, 1000);

    // 同 cwd 出现另一个更新的并发 rollout（total=900000），不得串会话
    const concurrentPath = path.join(dayDir, 'rollout-v090-concurrent-b.jsonl');
    fs.writeFileSync(
      concurrentPath,
      `${[
        codexSessionMetaLine(workspace, 'codex-v090-concurrent-b'),
        codexTokenCountLine({ input: 500000, cached: 200000, output: 400000, total: 900000 }),
      ].join('\n')}\n`,
      'utf8',
    );

    // 原绑定文件继续增长：1000 -> 1500
    fs.appendFileSync(
      boundPath,
      `${codexTokenCountLine({ input: 1100, cached: 400, output: 400, total: 1500 })}\n`,
      'utf8',
    );

    const boundProbe = new CodexHostProbe({ sessionsRoot: codexRoot });
    const preferredSample = boundProbe.measure(undefined, {
      cwd: workspace,
      createdAtMs: Date.now(),
      preferredSourcePath: boundPath,
    });
    assert.equal(
      preferredSample?.sourcePath,
      boundPath,
      '传入 preferredSourcePath 时应直接读取原绑定文件',
    );
    assert.equal(
      preferredSample?.totalTokens,
      1500,
      '应读取原绑定 rollout 的 total_token_usage，而非并发文件 900000',
    );

    await orch.getSnapshot(pipeline.id);
    const saved = store.getPipeline(pipeline.id);
    assert.ok(saved);
    assert.equal(saved?.primaryHostRolloutPath, boundPath, '固化路径不得被并发文件替换');
    assert.equal(saved?.primaryHostSessionTotalTokens, 1500);
    assert.equal(
      saved?.primaryHostMetrics.inputTokens,
      500,
      '增量应为原绑定文件 1500 - 1000 = 500，绝不串入并发会话 900000',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
