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
import {
  executeSafeLifecycleCleanup,
  scanPipelineLifecycle,
} from '../src/core/lifecycle.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type { RatioProfile, RetentionConfig } from '../src/shared/types.js';

interface ToolWithMeta {
  name: string;
  title?: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema?: { properties?: Record<string, unknown> };
  _meta?: Record<string, unknown>;
}

function firstText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

function createMockRegistry(options: {
  pending?: boolean;
  captured?: Array<{ prompt: string; model: string; maxSteps?: number }>;
} = {}): AdapterRegistry {
  const make = (id: string): WorkerAdapter => ({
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
      options.captured?.push({
        prompt: req.prompt,
        model: req.modelConfig.model,
        ...(req.modelConfig.maxSteps !== undefined
          ? { maxSteps: req.modelConfig.maxSteps }
          : {}),
      });
      if (options.pending) {
        return {
          promise: new Promise(() => {
            /* 保持 running 态用于验证并发上限 */
          }),
          abort() {},
        };
      }
      callbacks.onSessionId(`mock-${id}-${req.agentId}`);
      callbacks.onMetrics({ inputTokens: 100, outputTokens: 20, steps: 1 });
      return {
        promise: Promise.resolve({
          exitCode: 0,
          sessionId: `mock-${id}-${req.agentId}`,
          summary: 'ok',
        }),
        abort() {},
      };
    },
  });
  const registry = new AdapterRegistry();
  for (const id of ['reasonix', 'codex', 'dsh', 'host-delegated', 'openai-compat']) {
    registry.register(make(id));
  }
  return registry;
}

/* ------------------ 测试 1：strictSessionScope 严格会话隔离 ------------------ */

test('1. strictSessionScope=true 未传会话返回空流水线，传入会话只返回本会话', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v040-scope-'));
  try {
    const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
    const pipelineA = orch.createPipeline({
      title: 'A 会话',
      cwd: tmpData,
      conversationId: 'conv-A',
    });
    orch.createPipeline({ title: 'B 会话', cwd: tmpData, conversationId: 'conv-B' });

    // 严格隔离 + 无会话：绝不倾倒跨会话历史
    const strictEmpty = await orch.getSnapshot(undefined, 0, undefined, {
      strictSessionScope: true,
      viewMode: 'session',
    });
    assert.equal(strictEmpty.scopedConversationId, undefined);
    assert.deepEqual(strictEmpty.pipelines, [], '严格隔离无会话时 pipelines 必须为空');
    assert.deepEqual(strictEmpty.agents, []);
    assert.deepEqual(strictEmpty.events, []);
    assert.equal(strictEmpty.strictSessionScope, true);
    assert.equal(strictEmpty.viewMode, 'session');
    assert.ok(strictEmpty.runtime, '快照应附带 runtime 配置');
    assert.equal(strictEmpty.runtime?.maxConcurrentAgents, 3);
    assert.ok(strictEmpty.roles.length > 0 && strictEmpty.profiles.length > 0);

    // 非严格模式仍返回全量（向后兼容）
    const loose = await orch.getSnapshot();
    assert.equal(loose.pipelines.length, 2);

    // 传入 conversationId：仅返回本会话
    const scopedA = await orch.getSnapshot(undefined, 0, 'conv-A', {
      strictSessionScope: true,
      viewMode: 'session',
    });
    assert.equal(scopedA.scopedConversationId, 'conv-A');
    assert.deepEqual(
      scopedA.pipelines.map((p) => p.id),
      [pipelineA.id],
      '只应返回 conv-A 的流水线',
    );
    assert.equal(scopedA.activePipelineId, pipelineA.id);
    assert.equal(scopedA.strictSessionScope, true);

    // 传入其他会话且无记录：返回空，不泄露
    const scopedOther = await orch.getSnapshot(undefined, 0, 'conv-none', {
      strictSessionScope: true,
    });
    assert.deepEqual(scopedOther.pipelines, []);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：生命周期扫描与安全 GC ------------------ */

test('2. scanPipelineLifecycle 识别孤儿/超期/运行中，executeSafeLifecycleCleanup 安全回收', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v040-lifecycle-'));
  const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v040-brain-'));
  fs.mkdirSync(path.join(brainRoot, 'conv-live'), { recursive: true });
  try {
    const store = new JsonlRunStore(tmpData);
    const orch = new OrchestratorService({ store, brainRoot });
    const oldIso = new Date(Date.now() - 200 * 86_400_000).toISOString();
    const retention: RetentionConfig = {
      retentionDays: 30,
      expiredAction: 'slim_logs',
      syncDeleteWithHost: true,
      autoProbeHours: 24,
    };

    const writeLogs = (pipelineId: string) => {
      const dir = path.join(tmpData, 'runs', pipelineId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'events.jsonl'), 'e'.repeat(2048), 'utf8');
      fs.writeFileSync(path.join(dir, 'traces.jsonl'), 't'.repeat(1024), 'utf8');
      fs.writeFileSync(path.join(dir, 'summary.md'), '# 交接总结\n', 'utf8');
    };

    const active = orch.createPipeline({
      title: '活跃流水线',
      cwd: tmpData,
      conversationId: 'conv-live',
    });
    const orphan = orch.createPipeline({
      title: '孤儿流水线',
      cwd: tmpData,
      conversationId: 'conv-dead',
    });
    const expired = orch.createPipeline({
      title: '超期流水线',
      cwd: tmpData,
      conversationId: 'conv-live',
    });
    const running = orch.createPipeline({
      title: '运行中孤儿流水线',
      cwd: tmpData,
      conversationId: 'conv-dead',
    });
    const traversal = orch.createPipeline({
      title: '非法会话 ID',
      cwd: tmpData,
      conversationId: '../escape',
    });

    const markOldCompleted = (id: string) => {
      const p = store.getPipeline(id)!;
      p.status = 'completed';
      p.updatedAt = oldIso;
      store.savePipeline(p);
    };
    markOldCompleted(orphan.id);
    markOldCompleted(expired.id);
    markOldCompleted(running.id);
    markOldCompleted(traversal.id);
    writeLogs(orphan.id);
    writeLogs(expired.id);
    writeLogs(running.id);

    // 为 running 流水线写入一个 running 子 Agent
    store.saveAgent({
      id: 'ag-running-1',
      pipelineId: running.id,
      phase: 'implement',
      roleId: 'executor-deepseek',
      roleLabel: 'mock',
      archetype: 'executor',
      adapter: 'reasonix',
      executionMode: 'local',
      model: 'deepseek-flash',
      costTier: 'cheap',
      permissionMode: 'accept-edits',
      cwd: tmpData,
      workspaceMode: 'shared',
      status: 'running',
      userPrompt: '跑起来',
      compiledPrompt: '跑起来',
      injectedSkills: [],
      injectedMcpHints: [],
      createdAt: oldIso,
      updatedAt: oldIso,
      metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
    });

    const report = scanPipelineLifecycle({
      store,
      retention,
      brainRoot,
      nowMs: Date.now(),
    });
    const byId = new Map(report.items.map((item) => [item.pipelineId, item]));

    assert.equal(byId.get(active.id)?.hostState, 'active');
    assert.equal(byId.get(active.id)?.recommendation, 'keep');

    const orphanItem = byId.get(orphan.id)!;
    assert.equal(orphanItem.hostState, 'missing');
    assert.equal(orphanItem.recommendation, 'delete_orphan');
    assert.match(orphanItem.reason, /宿主会话已删除/);
    assert.ok(orphanItem.totalBytes > 0);
    assert.ok(orphanItem.logBytes > 0);
    assert.ok(orphanItem.ageDays >= 190);

    const expiredItem = byId.get(expired.id)!;
    assert.equal(expiredItem.hostState, 'active');
    assert.equal(expiredItem.recommendation, 'slim_logs');
    assert.match(expiredItem.reason, /超过保留期/);

    const runningItem = byId.get(running.id)!;
    assert.equal(runningItem.runningAgents, 1);
    assert.equal(runningItem.recommendation, 'keep');

    assert.equal(byId.get(traversal.id)?.hostState, 'unknown');
    assert.ok(report.orphanCount >= 1);
    assert.ok(report.orphanBytes > 0);
    assert.ok(report.expiredCount >= 1);
    assert.ok(report.reclaimableLogBytes >= 3072);

    // slim_logs：只裁 events.jsonl / traces.jsonl，保留 summary.md 与 pipeline.json
    const slim = executeSafeLifecycleCleanup({
      store,
      retention,
      action: 'slim_logs',
      dryRun: false,
      brainRoot,
    });
    assert.ok(slim.matched.some((m) => m.pipelineId === expired.id));
    const expiredDir = path.join(tmpData, 'runs', expired.id);
    assert.equal(fs.existsSync(path.join(expiredDir, 'events.jsonl')), false);
    assert.equal(fs.existsSync(path.join(expiredDir, 'traces.jsonl')), false);
    assert.equal(fs.existsSync(path.join(expiredDir, 'summary.md')), true, 'summary.md 必须保留');
    assert.equal(fs.existsSync(path.join(expiredDir, 'pipeline.json')), true, 'pipeline.json 必须保留');
    assert.equal(
      fs.existsSync(path.join(tmpData, 'runs', orphan.id, 'events.jsonl')),
      true,
      'slim_logs 不得触碰孤儿流水线',
    );

    // clean_orphans：只清理 hostState=missing 且 runningAgents=0 的孤儿
    const clean = executeSafeLifecycleCleanup({
      store,
      retention,
      action: 'clean_orphans',
      dryRun: false,
      brainRoot,
    });
    assert.ok(clean.matched.some((m) => m.pipelineId === orphan.id));
    assert.equal(store.getPipeline(orphan.id), undefined, '孤儿流水线应被回收');
    assert.equal(fs.existsSync(path.join(tmpData, 'runs', orphan.id)), false);
    assert.ok(store.getPipeline(running.id), '运行中流水线绝不能被清理');
    assert.equal(
      fs.existsSync(path.join(tmpData, 'runs', running.id, 'events.jsonl')),
      true,
    );
    assert.ok(store.getPipeline(active.id), '活跃流水线绝不能被清理');

    // delete_pipeline：仅允许删除非 active 且无运行中子 Agent 的历史流水线
    assert.throws(
      () =>
        executeSafeLifecycleCleanup({
          store,
          retention,
          action: 'delete_pipeline',
          pipelineId: active.id,
          dryRun: false,
          brainRoot,
        }),
      /活跃/,
    );
    assert.throws(
      () =>
        executeSafeLifecycleCleanup({
          store,
          retention,
          action: 'delete_pipeline',
          pipelineId: running.id,
          dryRun: false,
          brainRoot,
        }),
      /运行中/,
    );
    const history = orch.createPipeline({
      title: '历史流水线',
      cwd: tmpData,
      conversationId: 'conv-live',
    });
    const hp = store.getPipeline(history.id)!;
    hp.status = 'completed';
    store.savePipeline(hp);
    const deleted = executeSafeLifecycleCleanup({
      store,
      retention,
      action: 'delete_pipeline',
      pipelineId: history.id,
      dryRun: false,
      brainRoot,
    });
    assert.equal(deleted.matched.length, 1);
    assert.equal(store.getPipeline(history.id), undefined);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(brainRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：全局设置持久化 + 并发上限 + 全局提示词 ------------------ */

test('3. saveGlobalSettings 持久化自定义档位/保留/并发/门禁，并发上限阻止超额 spawnAgent', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v040-settings-'));
  try {
    const captured: Array<{ prompt: string; model: string; maxSteps?: number }> = [];
    const orch = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: createMockRegistry({ pending: true, captured }),
    });

    const baseConfig = orch.getConfig();
    const ratio10 = baseConfig.profiles.find((p) => p.id === 'ratio-10')!;
    const customProfile: RatioProfile = {
      ...ratio10,
      name: '15% 自定义省流',
      targetStrongRatio: 0.15,
      phaseRoles: { ...ratio10.phaseRoles, review: 'reviewer-codex' },
    };

    const overview = await orch.saveGlobalSettings({
      telemetry: {
        governanceMode: 'ask',
        warnTokens: 11000,
        askTokens: 19000,
        blockTokens: 30000,
      },
      retention: {
        retentionDays: 45,
        expiredAction: 'delete_all',
        syncDeleteWithHost: false,
        autoProbeHours: 12,
      },
      runtime: {
        defaultProfileId: 'ratio-10',
        maxConcurrentAgents: 1,
        defaultMaxSteps: 55,
        globalSystemAddon: '全局追加词：所有子 Agent 必须遵守总控约定。',
        pollRunningMs: 1200,
        pollIdleMs: 5000,
        autoNotifyOnFinish: true,
      },
      profiles: [customProfile, ...baseConfig.profiles.filter((p) => p.id !== 'ratio-10')],
    });

    const cfg = overview.config;
    assert.equal(cfg.profiles.find((p) => p.id === 'ratio-10')?.targetStrongRatio, 0.15);
    assert.equal(cfg.profiles.find((p) => p.id === 'ratio-10')?.phaseRoles.review, 'reviewer-codex');
    assert.equal(cfg.retention?.retentionDays, 45);
    assert.equal(cfg.retention?.expiredAction, 'delete_all');
    assert.equal(cfg.retention?.syncDeleteWithHost, false);
    assert.equal(cfg.retention?.autoProbeHours, 12);
    assert.equal(cfg.runtime?.maxConcurrentAgents, 1);
    assert.equal(cfg.runtime?.defaultMaxSteps, 55);
    assert.equal(cfg.runtime?.pollRunningMs, 1200);
    assert.equal(cfg.runtime?.autoNotifyOnFinish, true);
    assert.equal(cfg.telemetry?.governanceMode, 'ask');
    assert.equal(cfg.telemetry?.warnTokens, 11000);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(tmpData, 'config.json'), 'utf8'),
    ) as {
      retention?: Record<string, unknown>;
      runtime?: Record<string, unknown>;
      telemetry?: Record<string, unknown>;
      profiles?: Array<{ id: string; targetStrongRatio: number }>;
    };
    assert.equal(persisted.retention?.retentionDays, 45);
    assert.equal(persisted.runtime?.maxConcurrentAgents, 1);
    assert.equal(persisted.runtime?.defaultMaxSteps, 55);
    assert.equal(persisted.telemetry?.governanceMode, 'ask');
    assert.equal(
      persisted.profiles?.find((p) => p.id === 'ratio-10')?.targetStrongRatio,
      0.15,
    );

    // 严格校验：targetStrongRatio 越界拒绝
    await assert.rejects(
      () =>
        orch.saveGlobalSettings({
          profiles: [{ ...customProfile, targetStrongRatio: 0.95 }],
        }),
      /targetStrongRatio/,
    );
    // 严格校验：必填内置角色不可删空
    await assert.rejects(
      () =>
        orch.saveGlobalSettings({
          roles: baseConfig.roles.filter((r) => r.id !== 'executor-deepseek'),
        }),
      /必填内置角色/,
    );
    // 严格校验：并发上限非法
    await assert.rejects(
      () => orch.saveGlobalSettings({ runtime: { maxConcurrentAgents: 0 } }),
      /maxConcurrentAgents/,
    );

    // 并发上限生效：maxConcurrentAgents=1 时第二次 spawnAgent 必须失败
    const pipeline = orch.createPipeline({ title: '并发上限测试', cwd: tmpData });
    const first = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      prompt: '第一个任务',
    });
    assert.equal(first.agent.status, 'running');
    await assert.rejects(
      () =>
        orch.spawnAgent({
          pipelineId: pipeline.id,
          phase: 'implement',
          prompt: '第二个任务',
        }),
      /并发上限/,
    );
    // 全局系统提示词自动追加
    assert.match(first.agent.compiledPrompt, /全局追加词：所有子 Agent 必须遵守总控约定/);

    // 使用未指定 maxSteps 的角色：应回退到 runtime.defaultMaxSteps
    const status = orch.saveGlobalSettings({
      runtime: { maxConcurrentAgents: 3, defaultMaxSteps: 66 },
    });
    await status;
    const hostPipeline = orch.createPipeline({ title: '默认步数测试', cwd: tmpData });
    const hostSpawn = await orch.spawnAgent({
      pipelineId: hostPipeline.id,
      roleId: 'worker-host-flash',
      prompt: '宿主托管任务',
    });
    assert.equal(hostSpawn.agent.model, 'Gemini Hydrogen (Medium)');
    assert.equal(
      captured[captured.length - 1]?.maxSteps,
      66,
      '角色未指定 maxSteps 时应采用 runtime.defaultMaxSteps',
    );

    // 新建流水线默认档位使用 runtime.defaultProfileId
    await orch.saveGlobalSettings({
      runtime: { defaultProfileId: 'ratio-20' },
    });
    const defaultProfilePipeline = orch.createPipeline({
      title: '默认档位测试',
      cwd: tmpData,
    });
    assert.equal(defaultProfilePipeline.profileId, 'ratio-20');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：本机 Agent 注册与删除 ------------------ */

test('4. registerAgentFromUi 支持 OpenAI 兼容与自定义 CLI，拒绝明文密钥/非法环境变量名并可删除', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v040-agents-'));
  try {
    const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });

    // 合法 OpenAI 兼容 Agent
    const afterOpenAi = await orch.registerAgentFromUi({
      kind: 'openai-compat',
      spec: {
        id: 'grok-test',
        displayName: 'xAI Grok 测试',
        model: 'grok-3',
        costTier: 'standard',
        baseUrlEnv: 'GROK_BASE_URL',
        apiKeyEnv: 'GROK_API_KEY',
        baseUrl: 'https://api.x.ai/v1',
        reasoningEffort: 'high',
        permissionMode: 'read-only',
      },
    });
    const spec = afterOpenAi.config.openaiCompatAgents?.find((s) => s.id === 'grok-test');
    assert.ok(spec, '应持久化 OpenAI 兼容 Agent 声明');
    assert.equal(spec?.apiKeyEnv, 'GROK_API_KEY');
    const openaiRole = afterOpenAi.config.roles.find((r) => r.id === 'agent-grok-test');
    assert.ok(openaiRole, '应自动创建对应角色');
    assert.equal(openaiRole?.modelConfig.adapter, 'openai-compat');
    assert.equal(openaiRole?.modelConfig.model, 'grok-3');
    assert.equal(openaiRole?.permissionMode, 'read-only');
    assert.equal(openaiRole?.modelConfig.extra?.apiKeyEnv, 'GROK_API_KEY');

    const persistedRaw = fs.readFileSync(path.join(tmpData, 'config.json'), 'utf8');
    assert.equal(/sk-[A-Za-z0-9]{8,}/.test(persistedRaw), false, 'config.json 不得出现明文密钥');

    // 拒绝明文密钥
    await assert.rejects(
      () =>
        orch.registerAgentFromUi({
          kind: 'openai-compat',
          spec: {
            id: 'leak-key',
            displayName: '明文 Key',
            model: 'grok-3',
            costTier: 'standard',
            baseUrlEnv: 'GROK_BASE_URL',
            apiKeyEnv: 'sk-abcdef1234567890abcdef',
          },
        }),
      /明文密钥|环境变量名/,
    );
    // 拒绝非法环境变量名（小写 / 非法字符）
    await assert.rejects(
      () =>
        orch.registerAgentFromUi({
          kind: 'openai-compat',
          spec: {
            id: 'bad-env',
            displayName: '非法环境变量',
            model: 'grok-3',
            costTier: 'standard',
            baseUrlEnv: 'bad-url-env',
            apiKeyEnv: '1KEY',
          },
        }),
      /环境变量名/,
    );
    // 拒绝非 http(s) baseUrl
    await assert.rejects(
      () =>
        orch.registerAgentFromUi({
          kind: 'openai-compat',
          spec: {
            id: 'bad-url',
            displayName: '非法 URL',
            model: 'grok-3',
            costTier: 'standard',
            baseUrlEnv: 'GROK_BASE_URL',
            apiKeyEnv: 'GROK_API_KEY',
            baseUrl: 'ftp://example.com/v1',
          },
        }),
      /baseUrl/,
    );

    // 自定义 CLI Agent
    const afterCli = await orch.registerAgentFromUi({
      kind: 'cli',
      cli: {
        id: 'my-cli',
        displayName: 'My CLI',
        command: 'node',
        argsTemplate: ['{prompt}'],
        parser: 'plain-text',
      },
      costTier: 'cheap',
      roleLabel: 'My CLI · 执行',
      permissionMode: 'accept-edits',
      defaultModel: 'my-model',
    });
    assert.ok(afterCli.config.customClis?.some((c) => c.id === 'my-cli'));
    const cliRole = afterCli.config.roles.find((r) => r.id === 'agent-my-cli');
    assert.ok(cliRole, '应自动创建自定义 CLI 角色');
    assert.equal(cliRole?.modelConfig.adapter, 'my-cli');
    assert.equal(cliRole?.modelConfig.costTier, 'cheap');
    assert.equal(cliRole?.modelConfig.model, 'my-model');
    const cliStatus = afterCli.adapters.find((a) => a.id === 'my-cli');
    assert.ok(cliStatus?.registered, '自定义 CLI 应立刻热注册到适配器表');

    // 保护内置核心适配器/角色
    await assert.rejects(() => orch.removeCustomAgent('reasonix'), /内置|不可删除/);
    await assert.rejects(
      () => orch.removeCustomAgent('executor-deepseek'),
      /内置|不可删除/,
    );

    // 删除自定义 Agent
    const afterRemoveCli = await orch.removeCustomAgent('my-cli');
    assert.equal(
      afterRemoveCli.config.customClis?.some((c) => c.id === 'my-cli') ?? false,
      false,
    );
    assert.equal(
      afterRemoveCli.config.roles.some((r) => r.id === 'agent-my-cli'),
      false,
    );
    const afterRemoveOpenAi = await orch.removeCustomAgent('agent-grok-test');
    assert.equal(
      afterRemoveOpenAi.config.openaiCompatAgents?.some((s) => s.id === 'grok-test') ?? false,
      false,
    );
    assert.equal(
      afterRemoveOpenAi.config.roles.some((r) => r.id === 'agent-grok-test'),
      false,
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：MCP Server 总控入口与私有 UI 工具 ------------------ */

test('5. MCP 注册：workbench_open 独占 aux_pane、control_center_open 独占 global、总控 UI 工具仅 app 可见', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v040-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const orchestrator = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
    });
    server = createPinhaofanMcpServer(orchestrator, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'v040-backend-test', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    // workbench_open 独占 aux_pane「AgentSidecar」
    const workbench = byName.get('workbench_open');
    assert.ok(workbench, '应注册 workbench_open');
    const workbenchEntries =
      (
        workbench!._meta?.['com.google.antigravity/ui'] as
          | { entrypoints?: Array<Record<string, unknown>> }
          | undefined
      )?.entrypoints ?? [];
    assert.deepEqual(workbenchEntries, [
      { type: 'aux_pane', title: 'AgentSidecar', hideFloatingComposer: true },
    ]);

    // control_center_open 独占 global「AgentSidecar 总控」
    const controlCenter = byName.get('control_center_open');
    assert.ok(controlCenter, '应注册 control_center_open');
    const globalEntries =
      (
        controlCenter!._meta?.['com.google.antigravity/ui'] as
          | { entrypoints?: Array<Record<string, unknown>> }
          | undefined
      )?.entrypoints ?? [];
    assert.deepEqual(globalEntries, [{ type: 'global', title: 'AgentSidecar 总控' }]);
    assert.equal(controlCenter?.annotations?.readOnlyHint, true);
    assert.equal(controlCenter?.annotations?.destructiveHint, false);

    // 所有带 entrypoints 的工具恰好是这两个，且各自独占一种入口类型
    const entrypointTools = tools.filter((tool) => {
      const antigravity = tool._meta?.['com.google.antigravity/ui'] as
        | { entrypoints?: unknown[] }
        | undefined;
      return Array.isArray(antigravity?.entrypoints);
    });
    assert.deepEqual(
      entrypointTools.map((tool) => tool.name),
      ['workbench_open', 'control_center_open'],
    );

    // 总控私有 UI 工具均声明 visibility: ['app']
    for (const name of [
      'ui_global_overview',
      'ui_save_settings',
      'ui_probe_adapters',
      'ui_register_agent',
      'ui_remove_agent',
      'ui_lifecycle_cleanup',
      'ui_check_upgrade',
      'ui_bug_report',
      'ui_snapshot',
    ]) {
      const tool = byName.get(name);
      assert.ok(tool, `应注册 ${name}`);
      const ui = tool!._meta?.ui as
        | { visibility?: string[]; resourceUri?: string }
        | undefined;
      assert.deepEqual(ui?.visibility, ['app'], `${name} 必须仅 app 可见`);
      assert.equal(ui?.resourceUri, undefined, `${name} 不得声明 ui.resourceUri`);
    }
    assert.ok(
      byName.get('ui_snapshot')?.inputSchema?.properties?.strictSessionScope,
      'ui_snapshot 应支持 strictSessionScope 参数',
    );

    // workbench_open 快照带 viewMode:'session'、strictSessionScope:true，且未传会话时不倾倒跨会话历史
    const pipeline = orchestrator.createPipeline({
      title: 'MCP 会话流水线',
      cwd: tmpData,
      conversationId: 'conv-mcp',
    });
    const emptyOpen = await client.callTool({
      name: 'workbench_open',
      arguments: {},
    });
    const emptySnap = emptyOpen.structuredContent as
      | {
          viewMode?: string;
          strictSessionScope?: boolean;
          pipelines?: unknown[];
          runtime?: { maxConcurrentAgents?: number };
        }
      | undefined;
    assert.equal(emptySnap?.viewMode, 'session');
    assert.equal(emptySnap?.strictSessionScope, true);
    assert.deepEqual(emptySnap?.pipelines, [], '无会话时不应返回其他会话的流水线');
    assert.ok(emptySnap?.runtime, '快照应带 runtime');

    const scopedOpen = await client.callTool({
      name: 'workbench_open',
      arguments: { conversationId: 'conv-mcp' },
    });
    const scopedSnap = scopedOpen.structuredContent as
      | { pipelines?: Array<{ id: string }>; scopedConversationId?: string }
      | undefined;
    assert.equal(scopedSnap?.scopedConversationId, 'conv-mcp');
    assert.deepEqual(
      scopedSnap?.pipelines?.map((p) => p.id),
      [pipeline.id],
    );

    // control_center_open 返回 viewMode:'global' 快照
    const globalRes = await client.callTool({
      name: 'control_center_open',
      arguments: {},
    });
    const globalSnap = globalRes.structuredContent as
      | { viewMode?: string; strictSessionScope?: boolean }
      | undefined;
    assert.equal(globalSnap?.viewMode, 'global');
    assert.equal(globalSnap?.strictSessionScope, undefined);
    assert.match(firstText(globalRes), /AgentSidecar 总控/);

    // ui_global_overview 返回总控聚合载荷
    const overviewRes = await client.callTool({
      name: 'ui_global_overview',
      arguments: {},
    });
    const overview = overviewRes.structuredContent as
      | {
          version?: string;
          config?: { runtime?: { maxConcurrentAgents?: number } };
          lifecycle?: { totalPipelines?: number };
          adapters?: unknown[];
          sessions?: unknown[];
          newlyDiscoveredCount?: number;
          totalDiskBytes?: number;
        }
      | undefined;
    assert.ok(overview?.version);
    assert.equal(overview?.config?.runtime?.maxConcurrentAgents, 3);
    assert.ok(Array.isArray(overview?.adapters));
    assert.ok(Array.isArray(overview?.sessions));
    assert.equal(typeof overview?.newlyDiscoveredCount, 'number');
    assert.equal(typeof overview?.totalDiskBytes, 'number');
    assert.ok((overview?.lifecycle?.totalPipelines ?? 0) >= 1);

    // ui_save_settings 与 ui_lifecycle_cleanup、ui_bug_report 可正常调用
    const saveRes = await client.callTool({
      name: 'ui_save_settings',
      arguments: { runtime: { maxConcurrentAgents: 2 } },
    });
    const savedOverview = saveRes.structuredContent as
      | { config?: { runtime?: { maxConcurrentAgents?: number } } }
      | undefined;
    assert.equal(savedOverview?.config?.runtime?.maxConcurrentAgents, 2);

    const cleanupRes = await client.callTool({
      name: 'ui_lifecycle_cleanup',
      arguments: { action: 'slim_logs', dryRun: true },
    });
    const cleanupPayload = cleanupRes.structuredContent as
      | { result?: { action?: string; dryRun?: boolean }; overview?: unknown }
      | undefined;
    assert.equal(cleanupPayload?.result?.action, 'slim_logs');
    assert.equal(cleanupPayload?.result?.dryRun, true);
    assert.ok(cleanupPayload?.overview);

    const bugRes = await client.callTool({
      name: 'ui_bug_report',
      arguments: { pipelineId: pipeline.id, note: '总控页测试备注' },
    });
    assert.match(firstText(bugRes), /环境信息|Bug|AgentSidecar/);
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
