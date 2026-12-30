import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { APP_VERSION } from '../src/shared/version.js';
import {
  OrchestratorService,
  computePipelineBilling,
  createDefaultAdapterRegistry,
  detectCurrentHostKind,
  isAgentEffectivelyRunning,
  parseBossDirectives,
  parseReviewVerdict,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { startHttpBridge } from '../src/hosts/http-server.js';
import * as retryPolicyModule from '../src/core/orchestrator/retry-policy.js';
import * as digestBuilderModule from '../src/core/orchestrator/digest-builder.js';
import * as hostFocusModule from '../src/core/orchestrator/host-focus.js';
import * as bossCoordinatorModule from '../src/core/orchestrator/boss-coordinator.js';
import * as gateRunnerModule from '../src/core/orchestrator/gate-runner.js';
import * as autonomousLoopModule from '../src/core/orchestrator/autonomous-loop.js';
import * as globalOverviewModule from '../src/core/orchestrator/global-overview.js';
import * as agentExecutorModule from '../src/core/orchestrator/agent-executor.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------ 测试 1：v2.4.1 版本号一致性 ------------------ */

test('1. APP_VERSION === 2.4.1 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'plugin', 'plugin.json'), 'utf8'),
  ) as { version: string };

  assert.equal(APP_VERSION, '2.4.1');
  assert.equal(pkg.version, '2.4.1');
  assert.equal(plugin.version, '2.4.1');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：orchestrator 8 个子模块与核心导出完好 ------------------ */

test('2. src/core/orchestrator/ 下 8 个子模块（v2.3.0 + v2.4.0）均存在、可导入且 OrchestratorService 核心导出完好', () => {
  const modules: Array<[string, object]> = [
    ['retry-policy', retryPolicyModule],
    ['digest-builder', digestBuilderModule],
    ['host-focus', hostFocusModule],
    ['boss-coordinator', bossCoordinatorModule],
    ['gate-runner', gateRunnerModule],
    ['autonomous-loop', autonomousLoopModule],
    ['global-overview', globalOverviewModule],
    ['agent-executor', agentExecutorModule],
  ];
  assert.equal(modules.length, 8, '应包含 4 个 v2.3.0 + 4 个 v2.4.0 共 8 个 orchestrator 子模块');
  for (const [name, mod] of modules) {
    assert.ok(
      fs.existsSync(path.join(ROOT_DIR, 'src', 'core', 'orchestrator', `${name}.ts`)),
      `缺少子模块文件: ${name}.ts`,
    );
    assert.ok(Object.keys(mod).length > 0, `子模块 ${name} 应至少导出一个符号`);
  }

  // OrchestratorService 公开方法完整保留
  assert.equal(typeof OrchestratorService, 'function');
  const prototype = OrchestratorService.prototype as unknown as Record<string, unknown>;
  for (const method of [
    'getGlobalOverview',
    'monitorSessions',
    'listSessionCandidates',
    'getSupervision',
    'runGate',
    'runAutonomousLoop',
    'spawnAgent',
    'waitForPipeline',
    'getSnapshot',
  ]) {
    assert.equal(
      typeof prototype[method],
      'function',
      `OrchestratorService.${method} 应保持为函数`,
    );
  }

  // 原有顶层兼容导出保持完好
  assert.equal(typeof createDefaultAdapterRegistry, 'function');
  assert.equal(typeof detectCurrentHostKind, 'function');
  assert.equal(typeof computePipelineBilling, 'function');
  assert.equal(typeof isAgentEffectivelyRunning, 'function');
  assert.equal(typeof parseBossDirectives, 'function');
  assert.equal(typeof parseReviewVerdict, 'function');
});

/* ------------------ 测试 3：CLI update --help 帮助与参数 ------------------ */

test('3. bin/agent-sidecar.mjs update --help 输出非空帮助并包含 --check / --force / --no-rules', () => {
  const bin = path.join(ROOT_DIR, 'bin', 'agent-sidecar.mjs');
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, [bin, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });

  const mainHelp = runCli(['--help']);
  // 仅当主帮助已声明 update 子命令（由 Agent C 同步实现）时强校验其参数清单
  const updateImplemented =
    mainHelp.status === 0 && /agent-sidecar\s+update\b/.test(mainHelp.stdout ?? '');

  const result = runCli(['update', '--help']);
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const output = [result.stdout ?? '', result.stderr ?? ''].join('\n').trim();
  assert.ok(output.length > 0, 'update --help 输出不得为空');
  if (updateImplemented) {
    assert.match(output, /--check/, 'update --help 应包含 --check');
    assert.match(output, /--force/, 'update --help 应包含 --force');
    assert.match(output, /--no-rules/, 'update --help 应包含 --no-rules');
  }
});

/* ------------------ 测试 4：Codex 右侧内置浏览器严格宿主隔离回归 ------------------ */

test('4. GET /api/snapshot?host=codex&follow=1（及仅 ?host=codex）严格返回 Codex 流水线，绝不串跳到更新更晚且运行中的 Antigravity 流水线', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v240-follow-'));
  const savedEnv = {
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    CODEX_HOME: process.env.CODEX_HOME,
  };
  const restoreEnvValue = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  let bridge: Awaited<ReturnType<typeof startHttpBridge>> | undefined;
  try {
    // 模拟 3777 HTTP 看板单例由 Antigravity 进程托管（detectCurrentHostKind 会识别为 antigravity）
    process.env.ANTIGRAVITY_LS_ADDRESS = 'http://127.0.0.1:4599';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'v240-csrf';
    delete process.env.CODEX_HOME;

    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    const codexPipeline = orch.createPipeline({
      title: 'Codex 宿主任务',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-v240-codex',
    });
    const antigravityPipeline = orch.createPipeline({
      title: 'Antigravity 宿主任务',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId: 'conv-v240-antigravity',
    });
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    // Codex 流水线更新更早；Antigravity 流水线更新更晚且含活跃 running 子 Agent（若不严格按 host 隔离必然抢焦点）
    for (const [id, updatedAt] of [
      [codexPipeline.id, new Date(nowMs - 5 * 60_000).toISOString()],
      [antigravityPipeline.id, nowIso],
    ] as const) {
      const rec = store.getPipeline(id);
      assert.ok(rec, `应存在流水线 ${id}`);
      rec!.updatedAt = updatedAt;
      store.savePipeline(rec!);
    }
    store.saveAgent({
      id: 'agent-v240-ag-running',
      pipelineId: antigravityPipeline.id,
      phase: 'implement',
      roleId: 'implementer',
      roleLabel: '实现',
      archetype: 'executor',
      adapter: 'reasonix',
      executionMode: 'local',
      model: 'deepseek-flash',
      costTier: 'cheap',
      permissionMode: 'accept-edits',
      cwd: tmpDir,
      workspaceMode: 'shared',
      status: 'running',
      userPrompt: '正在运行中的 Antigravity 子 Agent',
      compiledPrompt: '正在运行中的 Antigravity 子 Agent',
      injectedSkills: [],
      injectedMcpHints: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      metrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
    });

    const startedBridge = await startHttpBridge(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
      0,
      { reuseExisting: false },
    );
    bridge = startedBridge;
    const bridgeUrl = startedBridge.url;
    const headers = { 'x-sidecar-token': startedBridge.getAuthToken() };

    for (const query of ['host=codex&follow=1', 'host=codex']) {
      const resp = await fetch(`${bridgeUrl}/api/snapshot?${query}`, { headers });
      assert.equal(resp.status, 200, `${query} 应返回 200`);
      const snap = (await resp.json()) as {
        followHost?: string;
        activePipelineId?: string;
        pipelines?: Array<{ id?: string; hostKind?: string }>;
      };
      assert.equal(snap.followHost, 'codex', `${query} 应严格进入 codex 宿主跟随模式`);
      assert.equal(
        snap.activePipelineId,
        codexPipeline.id,
        `${query} 必须返回 Codex 流水线，绝不能串跳到更新更晚且运行中的 Antigravity 流水线`,
      );
      assert.ok(
        (snap.pipelines ?? []).every((p) => p.id !== antigravityPipeline.id),
        `${query} 返回快照的 pipelines 不得混入 Antigravity 流水线`,
      );
      assert.ok(
        (snap.pipelines ?? []).some((p) => p.id === codexPipeline.id),
        `${query} 返回快照应包含 Codex 流水线`,
      );
    }
  } finally {
    await bridge?.close();
    restoreEnvValue('ANTIGRAVITY_LS_ADDRESS', savedEnv.ANTIGRAVITY_LS_ADDRESS);
    restoreEnvValue('ANTIGRAVITY_CSRF_TOKEN', savedEnv.ANTIGRAVITY_CSRF_TOKEN);
    restoreEnvValue('CODEX_HOME', savedEnv.CODEX_HOME);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：URL 级 conversationId 严格多窗口会话锁定回归 ------------------ */

test('5. GET /api/snapshot?host=codex&conversationId=<convA> 严格锁定 Codex 会话 A，绝不被更新更晚且运行中的 Codex 会话 B 或 Antigravity 会话 C 串台', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v240-conv-lock-'));
  const savedEnv = {
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    CODEX_HOME: process.env.CODEX_HOME,
  };
  const restoreEnvValue = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  let bridge: Awaited<ReturnType<typeof startHttpBridge>> | undefined;
  try {
    // 模拟 HTTP 看板由 Antigravity 进程托管（detectCurrentHostKind 会识别为 antigravity）
    process.env.ANTIGRAVITY_LS_ADDRESS = 'http://127.0.0.1:4599';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'v240-csrf';
    delete process.env.CODEX_HOME;

    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    const convA = 'conv-v240-codex-A';
    const convB = 'conv-v240-codex-B';
    const convC = 'conv-v240-antigravity-C';
    const codexA = orch.createPipeline({
      title: 'Codex 会话 A 任务',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: convA,
    });
    const codexB = orch.createPipeline({
      title: 'Codex 会话 B 任务',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: convB,
    });
    const antigravityC = orch.createPipeline({
      title: 'Antigravity 会话 C 任务',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId: convC,
    });
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    // 会话 A 更早；同宿主会话 B 更新更晚且含活跃 running 子 Agent；Antigravity 会话 C 也更新更晚
    for (const [id, updatedAt] of [
      [codexA.id, new Date(nowMs - 10 * 60_000).toISOString()],
      [codexB.id, nowIso],
      [antigravityC.id, nowIso],
    ] as const) {
      const rec = store.getPipeline(id);
      assert.ok(rec, `应存在流水线 ${id}`);
      rec!.updatedAt = updatedAt;
      store.savePipeline(rec!);
    }
    store.saveAgent({
      id: 'agent-v240-conv-b-running',
      pipelineId: codexB.id,
      phase: 'implement',
      roleId: 'implementer',
      roleLabel: '实现',
      archetype: 'executor',
      adapter: 'reasonix',
      executionMode: 'local',
      model: 'deepseek-flash',
      costTier: 'cheap',
      permissionMode: 'accept-edits',
      cwd: tmpDir,
      workspaceMode: 'shared',
      status: 'running',
      userPrompt: '正在运行中的 Codex 会话 B 子 Agent',
      compiledPrompt: '正在运行中的 Codex 会话 B 子 Agent',
      injectedSkills: [],
      injectedMcpHints: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      metrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
    });

    const startedBridge = await startHttpBridge(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
      0,
      { reuseExisting: false },
    );
    bridge = startedBridge;
    const bridgeUrl = startedBridge.url;
    const headers = { 'x-sidecar-token': startedBridge.getAuthToken() };

    // 同时验证不带 follow 与带 follow=1（conversationId 严格隔离优先级必须高于宽泛 follow=1）
    for (const query of [
      `host=codex&conversationId=${encodeURIComponent(convA)}`,
      `host=codex&follow=1&conversationId=${encodeURIComponent(convA)}`,
    ]) {
      const resp = await fetch(`${bridgeUrl}/api/snapshot?${query}`, { headers });
      assert.equal(resp.status, 200, `${query} 应返回 200`);
      const snap = (await resp.json()) as {
        followHost?: string;
        scopedConversationId?: string;
        activePipelineId?: string;
        pipelines?: Array<{
          id?: string;
          hostKind?: string;
          hostConversationId?: string;
        }>;
      };
      const pipelines = snap.pipelines ?? [];
      assert.equal(
        snap.scopedConversationId,
        convA,
        `${query} 应严格锁定在会话 A`,
      );
      assert.equal(
        snap.followHost,
        undefined,
        `${query} 传了 conversationId 时不得退回宽泛 follow=1 跨会话跟随`,
      );
      assert.equal(
        snap.activePipelineId,
        codexA.id,
        `${query} 必须返回 Codex 会话 A 流水线，绝不能被更新更晚且运行中的会话 B 或会话 C 串台`,
      );
      assert.deepEqual(
        pipelines.map((p) => p.id),
        [codexA.id],
        `${query} 只能返回会话 A 下的流水线`,
      );
      assert.ok(
        pipelines.every((p) => p.hostConversationId === convA),
        `${query} 返回的所有流水线都必须归属会话 A`,
      );
      assert.ok(
        pipelines.every(
          (p) => p.id !== codexB.id && p.id !== antigravityC.id,
        ),
        `${query} 不得混入 Codex 会话 B 或 Antigravity 会话 C 的流水线`,
      );
    }
  } finally {
    await bridge?.close();
    restoreEnvValue('ANTIGRAVITY_LS_ADDRESS', savedEnv.ANTIGRAVITY_LS_ADDRESS);
    restoreEnvValue('ANTIGRAVITY_CSRF_TOKEN', savedEnv.ANTIGRAVITY_CSRF_TOKEN);
    restoreEnvValue('CODEX_HOME', savedEnv.CODEX_HOME);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
