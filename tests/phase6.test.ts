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
import { HostDelegatedAdapter } from '../src/adapters/host-delegated.js';
import { createDefaultConfig } from '../src/core/defaults.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import {
  PromptOptimizerMiddleware,
  type PromptCompileContext,
} from '../src/core/prompt-pipeline.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';

/** 可控制延迟的本地 Mock 适配器（用于验证事件驱动即时唤醒与超时） */
function createDelayedLocalAdapter(id: string, delayMs: number): WorkerAdapter {
  return {
    id,
    displayName: `Delayed ${id}`,
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: false,
      metrics: true,
      thinking: false,
    },
    run(req, callbacks) {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let resolveRun: (result: WorkerRunResult) => void = () => {};
      const promise = new Promise<WorkerRunResult>((resolve) => {
        resolveRun = resolve;
      });
      const finish = (result: WorkerRunResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolveRun(result);
      };
      const sessionId = `mock-${id}-${req.agentId}`;
      timer = setTimeout(() => {
        callbacks.onSessionId(sessionId);
        callbacks.onMetrics({ inputTokens: 400, outputTokens: 80, steps: 2 });
        callbacks.onEvent({
          kind: 'assistant_msg',
          text: `完成: ${req.prompt.slice(0, 30)}`,
        });
        finish({ exitCode: 0, sessionId, summary: 'Mock 延迟轮次完成' });
      }, delayMs);
      return {
        promise,
        abort() {
          finish({ exitCode: 130, sessionId, error: 'aborted' });
        },
      };
    },
  };
}

function makeRegistry(delayMs: number): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(createDelayedLocalAdapter('reasonix', delayMs));
  registry.register(createDelayedLocalAdapter('codex', delayMs));
  registry.register(new HostDelegatedAdapter());
  return registry;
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

/* ------------------ 测试 1：pipeline_wait 事件驱动即时唤醒 / 超时 / waiting_host ------------------ */

test('1. pipeline_wait 事件驱动：50ms 完成即时唤醒、超时返回 timedOut、waiting_host 立刻返回', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase6-wait-'));
  try {
    // ---- 场景 A：Mock 适配器 50ms 完成，waitForPipeline 远小于超时时间立刻返回 ----
    const dataFast = path.join(tmpRoot, 'fast');
    const orchFast = new OrchestratorService({
      store: new JsonlRunStore(dataFast),
      adapters: makeRegistry(50),
    });
    const fastPipeline = orchFast.createPipeline({
      title: '即时唤醒测试',
      cwd: dataFast,
      profileId: 'ratio-10',
    });
    const fastSpawn = await orchFast.spawnAgent({
      pipelineId: fastPipeline.id,
      phase: 'implement',
      prompt: '快速完成一个小任务',
    });
    const fastStart = Date.now();
    const fastResult = await orchFast.waitForPipeline({
      pipelineId: fastPipeline.id,
      timeoutSeconds: 5,
    });
    const fastElapsed = Date.now() - fastStart;
    assert.equal(fastResult.done, true, '子 Agent 完成后应返回 done: true');
    assert.equal(fastResult.timedOut, false, '即时唤醒不应标记超时');
    assert.ok(
      fastResult.completedIds.includes(fastSpawn.agent.id),
      `completedIds 应包含 ${fastSpawn.agent.id}，实际 ${JSON.stringify(fastResult.completedIds)}`,
    );
    assert.deepEqual(fastResult.runningIds, [], '收尾后 runningIds 应为空');
    assert.ok(
      fastElapsed < 1500,
      `应在远小于 5s 超时时间内立刻返回，实际 ${fastElapsed}ms`,
    );
    assert.ok(fastResult.digest.includes(fastPipeline.id), '应返回最新压缩 digest');

    // ---- 场景 B：超时返回 timedOut: true ----
    const dataSlow = path.join(tmpRoot, 'slow');
    const orchSlow = new OrchestratorService({
      store: new JsonlRunStore(dataSlow),
      adapters: makeRegistry(3000),
    });
    const slowPipeline = orchSlow.createPipeline({
      title: '超时测试',
      cwd: dataSlow,
      profileId: 'ratio-10',
    });
    const slowSpawn = await orchSlow.spawnAgent({
      pipelineId: slowPipeline.id,
      phase: 'implement',
      prompt: '需要较长时间的任务',
    });
    const slowStart = Date.now();
    const slowResult = await orchSlow.waitForPipeline({
      pipelineId: slowPipeline.id,
      timeoutSeconds: 1,
    });
    const slowElapsed = Date.now() - slowStart;
    assert.equal(slowResult.timedOut, true, '超过 timeoutSeconds 应返回 timedOut: true');
    assert.equal(slowResult.done, false, '超时不应标记 done');
    assert.ok(
      slowResult.runningIds.includes(slowSpawn.agent.id),
      '超时后 runningIds 应仍包含运行中的子 Agent',
    );
    assert.ok(
      slowElapsed >= 800 && slowElapsed < 2500,
      `应在约 1s 超时后返回，实际 ${slowElapsed}ms`,
    );
    // 清理仍在延迟中的子 Agent，避免残留定时器
    await orchSlow.controlAgent({ agentId: slowSpawn.agent.id, action: 'abort' });

    // ---- 场景 C：存在 waiting_host 且本地无运行中任务时立刻返回并带出 waitingHostIds ----
    const dataHost = path.join(tmpRoot, 'host');
    const orchHost = new OrchestratorService({
      store: new JsonlRunStore(dataHost),
      adapters: makeRegistry(50),
    });
    const hostPipeline = orchHost.createPipeline({
      title: '宿主托管测试',
      cwd: dataHost,
      profileId: 'ratio-10',
    });
    const hostSpawn = await orchHost.spawnAgent({
      pipelineId: hostPipeline.id,
      phase: 'implement',
      roleId: 'worker-host-flash',
      prompt: '需要宿主模型执行的任务',
    });
    assert.equal(hostSpawn.agent.status, 'waiting_host');
    const hostStart = Date.now();
    const hostResult = await orchHost.waitForPipeline({
      pipelineId: hostPipeline.id,
      timeoutSeconds: 10,
    });
    const hostElapsed = Date.now() - hostStart;
    assert.equal(hostResult.timedOut, false, '存在 waiting_host 时应立刻返回而非等满超时');
    assert.ok(
      hostResult.waitingHostIds.includes(hostSpawn.agent.id),
      `waitingHostIds 应包含 ${hostSpawn.agent.id}，实际 ${JSON.stringify(hostResult.waitingHostIds)}`,
    );
    assert.deepEqual(hostResult.runningIds, [], '本地无运行中任务时 runningIds 应为空');
    assert.ok(
      hostElapsed < 800,
      `waiting_host 且本地无运行中任务时应立刻返回，实际 ${hostElapsed}ms`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：主 AI 真实消耗追踪与监督告警 ------------------ */

test('2. 主 AI 真实消耗追踪：追加 120KB transcript 触发超占比与绕过告警，关闭 supervisorEnabled 后清空', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase6-supervisor-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const brainRoot = path.join(tmpRoot, 'brain');
    const convId = 'conv-phase6';
    const logDir = path.join(brainRoot, convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptFile = path.join(logDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ type: 'USER_INPUT', content: '开始一个任务' }) + '\n',
      'utf8',
    );

    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      adapters: makeRegistry(50),
      brainRoot,
    });
    const pipeline = orch.createPipeline({
      title: '主 AI 监督测试',
      cwd: dataDir,
      profileId: 'ratio-10',
      conversationId: convId,
      conversationTitle: '监督测试会话',
    });
    assert.equal(pipeline.hostConversationId, convId);
    assert.ok(
      (pipeline.primaryHostBaselineBytes ?? 0) > 0,
      '创建流水线时应记录 transcript 基线字节数',
    );

    // 模拟主 AI 绕过拼好饭偷跑干重活：向 transcript.jsonl 追加约 120KB 内容
    const appendChunk =
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'x'.repeat(120 * 1024) }) +
      '\n';
    fs.appendFileSync(transcriptFile, appendChunk, 'utf8');

    const snap = await orch.getSnapshot(pipeline.id);
    assert.ok(snap.ratio, '应返回占比数据');
    assert.ok(
      snap.ratio!.strongTokens > 0,
      `主 AI 真实增量应折算进 strongTokens，实际 ${snap.ratio!.strongTokens}`,
    );
    assert.ok(
      snap.ratio!.actualStrongRatio > 0,
      `actualStrongRatio 应大于 0，实际 ${snap.ratio!.actualStrongRatio}`,
    );

    const alerts = snap.supervisorAlerts ?? [];
    assert.ok(
      alerts.length >= 2,
      `应同时触发超占比与绕过告警，实际：${JSON.stringify(alerts)}`,
    );
    const alertText = alerts.join('；');
    assert.match(alertText, /超出目标档位/, '应触发强模型占比超支告警');
    assert.match(alertText, /疑似绕过/, '应触发疑似绕过拼好饭干重活告警');

    const supervision = orch.getSupervision(pipeline.id);
    assert.equal(supervision.enabled, true);
    assert.equal(supervision.overBudget, true);
    assert.equal(supervision.bypassDetected, true);
    assert.ok(
      supervision.modelReminder?.includes('⚠️ [AgentSidecar 监督提醒]'),
      '监督器应产出模型提醒文案',
    );

    // 关闭监督提醒后告警清空
    const offCfg = orch.updateTelemetryConfig({ supervisorEnabled: false });
    assert.equal(offCfg.supervisorEnabled, false);
    const snapOff = await orch.getSnapshot(pipeline.id);
    assert.equal(
      (snapOff.supervisorAlerts ?? []).length,
      0,
      '关闭 supervisorEnabled 后 supervisorAlerts 应清空',
    );
    assert.equal(orch.getSupervision(pipeline.id).enabled, false);
    assert.equal(orch.getSupervision(pipeline.id).alerts.length, 0);

    // 重新开启后告警应恢复
    orch.updateTelemetryConfig({ supervisorEnabled: true });
    const snapOn = await orch.getSnapshot(pipeline.id);
    assert.ok(
      (snapOn.supervisorAlerts ?? []).length >= 1,
      '重新开启 supervisorEnabled 后告警应恢复',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：生产环境安全护栏自动注入 ------------------ */

test('3. PromptOptimizerMiddleware 命中“生产服务器/备份”自动注入生产环境安全护栏，普通编码不误注入', async () => {
  const cfg = createDefaultConfig();
  const role = cfg.roles.find((r) => r.id === 'executor-deepseek');
  assert.ok(role, '默认配置应包含 executor-deepseek');
  const middleware = new PromptOptimizerMiddleware();

  const compile = async (prompt: string): Promise<string> => {
    const ctx: PromptCompileContext = {
      cwd: os.tmpdir(),
      role: role!,
      userPrompt: prompt,
      skills: [],
      mcpHints: [],
      sections: [],
      resolvedSkills: [],
      resolvedMcpHints: [],
    };
    await middleware.apply(ctx);
    return ctx.sections.join('\n\n');
  };

  const prodServer = await compile('登录生产服务器排查 nginx 502 日志并给出根因');
  assert.ok(
    prodServer.includes('# 生产环境安全护栏'),
    '命中“生产服务器”应自动注入 # 生产环境安全护栏',
  );
  assert.ok(prodServer.includes('# 执行护栏'), '常规执行护栏也应保留');

  const backup = await compile('把数据库备份到临时目录并校验文件完整性');
  assert.ok(
    backup.includes('# 生产环境安全护栏'),
    '命中“备份”关键词应自动注入 # 生产环境安全护栏',
  );

  const normal = await compile('实现订单导出功能并补充对应单元测试');
  assert.ok(
    !normal.includes('# 生产环境安全护栏'),
    '普通编码任务不得误注入生产环境安全护栏',
  );
  assert.ok(normal.includes('# 执行护栏'), '普通编码任务仍应有常规执行护栏');
});

/* ------------------ 测试 4：MCP 工具注册、supervisorEnabled 与监督提醒置顶 ------------------ */

test('4. MCP 注册 pipeline_wait 且 telemetry_configure 支持 supervisorEnabled，超占比时返回文本自动带出监督提醒', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase6-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const orch = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: makeRegistry(50),
    });
    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase6-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('pipeline_wait'), '应注册 pipeline_wait 工具');

    const waitTool = tools.find((t) => t.name === 'pipeline_wait');
    assert.ok(waitTool, '应存在 pipeline_wait');
    const uiMeta = waitTool!._meta?.ui as
      | { visibility?: string[]; resourceUri?: string }
      | undefined;
    assert.equal(uiMeta?.visibility, undefined, 'pipeline_wait 应对模型可见');
    assert.equal(uiMeta?.resourceUri, undefined, 'pipeline_wait 不得声明 ui.resourceUri');
    for (const key of ['pipelineId', 'agentIds', 'waitFor', 'timeoutSeconds']) {
      assert.ok(
        waitTool!.inputSchema?.properties?.[key],
        `pipeline_wait 应包含 ${key} 参数`,
      );
    }

    const telemetryTool = tools.find((t) => t.name === 'telemetry_configure');
    assert.ok(telemetryTool, '应存在 telemetry_configure');
    assert.ok(
      telemetryTool!.inputSchema?.properties?.supervisorEnabled,
      'telemetry_configure 应包含 supervisorEnabled 参数',
    );

    const pipeline = orch.createPipeline({
      title: 'MCP 监督测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });

    // 默认开启语义：显式传 true 返回文案应显示“主 AI 监督提醒：开”
    const onRes = await client.callTool({
      name: 'telemetry_configure',
      arguments: { supervisorEnabled: true },
    });
    assert.match(firstText(onRes), /主 AI 监督提醒：开/);
    const onPayload = onRes.structuredContent as
      | { telemetry?: { supervisorEnabled?: boolean } }
      | undefined;
    assert.equal(onPayload?.telemetry?.supervisorEnabled, true);

    // 仅主 AI 交互、无子 Agent 产出 -> 强模型占比 100% 超占比，返回文本最顶部自动拼监督提醒
    const digestRes = await client.callTool({
      name: 'pipeline_digest',
      arguments: { pipelineId: pipeline.id },
    });
    const digestText = firstText(digestRes);
    assert.ok(
      digestText.startsWith('⚠️ [AgentSidecar 监督提醒]'),
      `返回文本最顶部应拼上监督提醒，实际开头：${digestText.slice(0, 120)}`,
    );

    // 关闭监督开关后文案同步为“关”，返回文本不再带监督提醒
    const offRes = await client.callTool({
      name: 'telemetry_configure',
      arguments: { supervisorEnabled: false },
    });
    assert.match(firstText(offRes), /主 AI 监督提醒：关/);
    const offPayload = offRes.structuredContent as
      | { telemetry?: { supervisorEnabled?: boolean } }
      | undefined;
    assert.equal(offPayload?.telemetry?.supervisorEnabled, false);
    const digestOffRes = await client.callTool({
      name: 'pipeline_digest',
      arguments: { pipelineId: pipeline.id },
    });
    assert.ok(
      !firstText(digestOffRes).includes('⚠️ [AgentSidecar 监督提醒]'),
      '关闭 supervisorEnabled 后不得再注入监督提醒',
    );

    // 重新开启监督，派发 waiting_host 任务并验证 pipeline_wait 立即返回宿主执行提醒与监督提醒
    await client.callTool({
      name: 'telemetry_configure',
      arguments: { supervisorEnabled: true },
    });
    const spawnRes = await client.callTool({
      name: 'agent_spawn',
      arguments: {
        pipelineId: pipeline.id,
        phase: 'implement',
        roleId: 'worker-host-flash',
        prompt: '请执行宿主模型任务并回写结果',
      },
    });
    const spawnPayload = spawnRes.structuredContent as
      | { agents?: Array<{ id: string; status: string }> }
      | undefined;
    const hostAgent = spawnPayload?.agents?.find((a) => a.status === 'waiting_host');
    assert.ok(hostAgent, '应派发 waiting_host 子 Agent');

    const waitStart = Date.now();
    const waitRes = await client.callTool({
      name: 'pipeline_wait',
      arguments: { pipelineId: pipeline.id, timeoutSeconds: 10 },
    });
    const waitElapsed = Date.now() - waitStart;
    const waitText = firstText(waitRes);
    assert.ok(
      waitElapsed < 1000,
      `存在 waiting_host 且本地无运行任务时 pipeline_wait 应立刻返回，实际 ${waitElapsed}ms`,
    );
    assert.match(waitText, /waiting_host/);
    assert.match(waitText, /不要干等/);
    assert.match(waitText, /agent_report_host_result/);
    assert.match(
      waitText,
      /⚠️ \[AgentSidecar 监督提醒\]/,
      '超占比时 pipeline_wait 返回文本也应带出监督提醒',
    );
    const waitPayload = waitRes.structuredContent as
      | { waitingHostIds?: string[]; timedOut?: boolean; digest?: string }
      | undefined;
    assert.equal(waitPayload?.timedOut, false);
    assert.ok(
      waitPayload?.waitingHostIds?.includes(hostAgent!.id),
      'structuredContent.waitingHostIds 应包含 waiting_host 子 Agent',
    );
    assert.ok(
      (waitPayload?.digest ?? '').length > 0,
      'pipeline_wait 应返回最新压缩 digest',
    );
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
