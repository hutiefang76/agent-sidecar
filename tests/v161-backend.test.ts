import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearAntigravityConversationTitleCache,
  getAntigravityConversationMeta,
  listCachedAntigravityConversations,
  refreshAntigravityConversationTitles,
  resolveCodexConversationState,
  seedAntigravityConversationTitlesForTest,
} from '../src/core/host-probe.js';
import { scanPipelineLifecycle } from '../src/core/lifecycle.js';
import {
  OrchestratorService,
  detectCurrentHostKind,
  isAgentEffectivelyRunning,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import type {
  AgentRunRecord,
  PipelineRecord,
  RetentionConfig,
} from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';

/* ------------------ 公共测试辅助 ------------------ */

function makeAgentRecord(
  overrides: Partial<AgentRunRecord> & { id: string; pipelineId: string },
): AgentRunRecord {
  const iso = new Date().toISOString();
  const base: AgentRunRecord = {
    id: overrides.id,
    pipelineId: overrides.pipelineId,
    phase: 'implement',
    roleId: 'executor-deepseek',
    roleLabel: 'Reasonix CLI · deepseek-flash（执行）',
    archetype: 'executor',
    adapter: 'reasonix',
    executionMode: 'local',
    model: 'deepseek-flash',
    costTier: 'cheap',
    permissionMode: 'accept-edits',
    cwd: os.tmpdir(),
    workspaceMode: 'shared',
    status: 'running',
    userPrompt: '测试任务',
    compiledPrompt: '测试任务',
    injectedSkills: [],
    injectedMcpHints: [],
    createdAt: iso,
    updatedAt: iso,
    metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
  };
  return { ...base, ...overrides } as AgentRunRecord;
}

function patchPipeline(
  store: JsonlRunStore,
  pipelineId: string,
  patch: Partial<PipelineRecord>,
): void {
  const rec = store.getPipeline(pipelineId);
  if (!rec) throw new Error(`未找到流水线 ${pipelineId}`);
  Object.assign(rec, patch);
  store.savePipeline(rec);
}

/* ------------------ 测试 1：版本号统一 2.1.0 ------------------ */

test('1. v2.1.0 版本号与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.1.0');
  assert.equal(pkg.version, '2.1.0');
  assert.equal(plugin.version, '2.1.0');
});

/* ------------------ 测试 2：按会话定向时间范围清理 ------------------ */

test('2. cleanupPipelines({ conversationId, olderThanDays: 7 }) 仅清理目标会话超过 7 天的已结束流水线，绝不触碰其他会话与活跃/运行中流水线', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v161-cleanup-'));
  try {
    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    const oldIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const recentIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

    const targetOldCompleted = orch.createPipeline({
      title: '目标会话-超龄已结束',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-target',
    });
    const targetRecentCompleted = orch.createPipeline({
      title: '目标会话-最近已结束',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-target',
    });
    const targetActive = orch.createPipeline({
      title: '目标会话-活跃中',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-target',
    });
    const targetRunningAgent = orch.createPipeline({
      title: '目标会话-含运行中子Agent',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-target',
    });
    const otherOldCompleted = orch.createPipeline({
      title: '其他会话-超龄已结束',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-other',
    });

    patchPipeline(store, targetOldCompleted.id, {
      status: 'completed',
      updatedAt: oldIso,
    });
    patchPipeline(store, targetRecentCompleted.id, {
      status: 'completed',
      updatedAt: recentIso,
    });
    patchPipeline(store, targetActive.id, {
      status: 'active',
      updatedAt: oldIso,
    });
    patchPipeline(store, targetRunningAgent.id, {
      status: 'completed',
      updatedAt: oldIso,
    });
    patchPipeline(store, otherOldCompleted.id, {
      status: 'completed',
      updatedAt: oldIso,
    });
    store.saveAgent(
      makeAgentRecord({
        id: 'ag-target-running-v161',
        pipelineId: targetRunningAgent.id,
        status: 'running',
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    );

    // dryRun 预览：只命中目标会话超龄已结束流水线
    const preview = orch.cleanupPipelines({
      conversationId: 'conv-target',
      olderThanDays: 7,
      dryRun: true,
    });
    assert.deepEqual(
      preview.matched.map((m) => m.pipelineId),
      [targetOldCompleted.id],
      '仅应匹配目标会话下超过 7 天的已结束流水线（默认 keepLatest=0）',
    );
    assert.equal(preview.skippedActiveCount, 2, '目标会话中的 active 与含 running 子 Agent 流水线应被跳过');
    assert.equal(store.listPipelines().length, 5, 'dryRun 不得删除任何磁盘流水线');

    // dryRun=false 真正清理：只删除目标会话超龄已结束流水线
    const actual = orch.cleanupPipelines({
      conversationId: 'conv-target',
      olderThanDays: 7,
      dryRun: false,
    });
    assert.deepEqual(
      actual.matched.map((m) => m.pipelineId),
      [targetOldCompleted.id],
    );
    assert.equal(store.getPipeline(targetOldCompleted.id), undefined);
    assert.ok(store.getPipeline(targetRecentCompleted.id), '最近 2 天的目标会话流水线不得被清理');
    assert.ok(store.getPipeline(targetActive.id), 'active 流水线绝不得被清理');
    assert.ok(
      store.getPipeline(targetRunningAgent.id),
      '仍含 running 子 Agent 的流水线绝不得被清理',
    );
    assert.ok(
      store.getPipeline(otherOldCompleted.id),
      '其他会话的旧流水线绝不得被触碰',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：Antigravity ConversationService 元数据缓存 ------------------ */

test('3. refreshAntigravityConversationTitles 保留 runState 与 updateTime（毫秒时间戳），并导出 getAntigravityConversationMeta / listCachedAntigravityConversations', async () => {
  clearAntigravityConversationTitleCache();
  const updateMs = 1_766_800_000_000;
  const nestedIso = '2026-12-27T10:00:00.000Z';
  const mockFetch = (async (
    _input: string | URL | Request,
    _init?: RequestInit,
  ) =>
    new Response(
      JSON.stringify({
        conversations: [
          {
            id: 'conv-meta-running',
            annotations: { title: '运行中的会话' },
            state: {
              summary: '不应优先',
              runState: 'RUN_STATE_RUNNING',
              updateTime: updateMs,
            },
          },
          {
            id: 'conv-meta-idle',
            annotations: { title: '空闲会话' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: updateMs - 10_000 },
          },
          {
            conversation: {
              id: 'conv-meta-nested',
              annotations: { title: '' },
              state: { summary: '嵌套摘要标题', runState: 'RUN_STATE_RUNNING' },
              updateTime: nestedIso,
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

  const applied = await refreshAntigravityConversationTitles({
    force: true,
    fetchImpl: mockFetch,
    lsAddress: '127.0.0.1:8123',
    csrfToken: 'csrf-v161',
  });
  assert.equal(applied, 3);
  const runningMeta = getAntigravityConversationMeta('conv-meta-running');
  assert.equal(runningMeta?.title, '运行中的会话');
  assert.equal(runningMeta?.runState, 'RUN_STATE_RUNNING');
  assert.equal(runningMeta?.updateTime, updateMs);
  const idleMeta = getAntigravityConversationMeta('conv-meta-idle');
  assert.equal(idleMeta?.runState, 'RUN_STATE_IDLE');
  assert.equal(idleMeta?.updateTime, updateMs - 10_000);
  const nestedMeta = getAntigravityConversationMeta('conv-meta-nested');
  assert.equal(nestedMeta?.title, '嵌套摘要标题');
  assert.equal(nestedMeta?.updateTime, Date.parse(nestedIso));

  const cached = listCachedAntigravityConversations();
  assert.ok(cached.some((item) => item.id === 'conv-meta-running'));
  assert.ok(cached.some((item) => item.id === 'conv-meta-nested'));

  clearAntigravityConversationTitleCache();
  seedAntigravityConversationTitlesForTest({
    'conv-meta-seeded': {
      title: 'seed 会话',
      runState: 'RUN_STATE_RUNNING',
      updateTime: updateMs,
    },
  });
  assert.equal(
    getAntigravityConversationMeta('conv-meta-seeded')?.runState,
    'RUN_STATE_RUNNING',
  );
  clearAntigravityConversationTitleCache();
});

/* ------------------ 测试 4：同 Harness 自动聚焦 ------------------ */

test('4. getSnapshot 未显式指定目标时按当前 Harness 自动聚焦：运行中优先 → 同 Harness 最新 → 兜底全局最新', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v161-focus-'));
  const savedEnv = {
    ls: process.env.ANTIGRAVITY_LS_ADDRESS,
    csrf: process.env.ANTIGRAVITY_CSRF_TOKEN,
    thread: process.env.CODEX_THREAD_ID,
    home: process.env.CODEX_HOME,
  };
  const restoreEnv = () => {
    const assign = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    assign('ANTIGRAVITY_LS_ADDRESS', savedEnv.ls);
    assign('ANTIGRAVITY_CSRF_TOKEN', savedEnv.csrf);
    assign('CODEX_THREAD_ID', savedEnv.thread);
    assign('CODEX_HOME', savedEnv.home);
  };
  try {
    assert.equal(detectCurrentHostKind({}), undefined);
    assert.equal(
      detectCurrentHostKind({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:8123' }),
      'antigravity',
    );
    assert.equal(detectCurrentHostKind({ ANTIGRAVITY_CSRF_TOKEN: 't' }), 'antigravity');
    assert.equal(detectCurrentHostKind({ CODEX_HOME: os.tmpdir() }), 'codex');
    assert.equal(detectCurrentHostKind({ CODEX_THREAD_ID: 'thread-1' }), 'codex');

    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    delete process.env.CODEX_HOME;
    process.env.CODEX_THREAD_ID = 'thread-v161-focus';
    assert.equal(detectCurrentHostKind(), 'codex');

    clearAntigravityConversationTitleCache();
    seedAntigravityConversationTitlesForTest({
      'conv-ag-running': {
        title: 'AG 运行中会话',
        runState: 'RUN_STATE_RUNNING',
        updateTime: Date.now(),
      },
    });

    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });

    const agOld = orch.createPipeline({
      title: 'AG 较旧',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId: 'conv-ag-old',
    });
    const agRunning = orch.createPipeline({
      title: 'AG 运行中',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId: 'conv-ag-running',
    });
    const agNew = orch.createPipeline({
      title: 'AG 最新',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId: 'conv-ag-new',
    });
    const codexRunning = orch.createPipeline({
      title: 'Codex 运行中（较旧）',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-codex-running',
    });
    const codexIdle = orch.createPipeline({
      title: 'Codex 空闲（最新）',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-codex-idle',
    });

    const baseMs = Date.now();
    patchPipeline(store, agOld.id, {
      updatedAt: new Date(baseMs - 9 * 60_000).toISOString(),
    });
    patchPipeline(store, agRunning.id, {
      updatedAt: new Date(baseMs - 4 * 60_000).toISOString(),
    });
    patchPipeline(store, agNew.id, {
      updatedAt: new Date(baseMs - 1 * 60_000).toISOString(),
    });
    patchPipeline(store, codexRunning.id, {
      updatedAt: new Date(baseMs - 9 * 60_000).toISOString(),
    });
    patchPipeline(store, codexIdle.id, {
      updatedAt: new Date(baseMs - 3 * 60_000).toISOString(),
    });

    const liveAgent = makeAgentRecord({
      id: 'ag-codex-running-v161',
      pipelineId: codexRunning.id,
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    store.saveAgent(liveAgent);

    // ① 同 Harness（codex）中有运行中子 Agent 的较旧流水线优先于更新的空闲 codex 流水线与其他 Harness
    const snapRunning = await orch.getSnapshot();
    assert.equal(
      snapRunning.activePipelineId,
      codexRunning.id,
      '同 Harness 正在运行的流水线应优先自动聚焦',
    );

    // ② 无运行中的同 Harness 流水线 → 取同 Harness 下 updatedAt 最新（不跨到更新的 Antigravity）
    store.saveAgent({
      ...liveAgent,
      status: 'completed',
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const snapLatestSameHost = await orch.getSnapshot();
    assert.equal(
      snapLatestSameHost.activePipelineId,
      codexIdle.id,
      '无运行中时应选同 Harness 下 updatedAt 最新的流水线',
    );

    // ③ 同 Harness 没有任何流水线 → 兜底全局最近更新的流水线
    store.deletePipelineDir(codexIdle.id);
    store.deletePipelineDir(codexRunning.id);
    const snapFallback = await orch.getSnapshot();
    assert.equal(
      snapFallback.activePipelineId,
      agNew.id,
      '同 Harness 无流水线时应兜底全局 updatedAt 最新的流水线',
    );

    // ④ 切到 Antigravity Harness：同 Harness 内 Antigravity runState=RUNNING 优先于更新的空闲流水线
    delete process.env.CODEX_THREAD_ID;
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:8123';
    const snapAntigravity = await orch.getSnapshot();
    assert.equal(
      snapAntigravity.activePipelineId,
      agRunning.id,
      'Antigravity 官方 runState=RUN_STATE_RUNNING 的流水线应优先自动聚焦',
    );
  } finally {
    clearAntigravityConversationTitleCache();
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：Codex 会话存在性检测不误报宿主已删 ------------------ */

test('5. Codex 活跃会话（sessions/YYYY/MM/DD/rollout-*.jsonl）被识别为 active，未知情况返回 unknown 而不是 missing（宿主已删）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v161-codex-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const brainRoot = path.join(tmpDir, 'brain');
    fs.mkdirSync(brainRoot, { recursive: true });
    const codexHome = path.join(tmpDir, 'codex-home');
    const sessionsRoot = path.join(codexHome, 'sessions');
    const activeConversationId = '01a2bb43-3a4c-7cb1-866d-42a4bdaa2cd4';
    const unknownConversationId = '11111111-2222-4333-8444-555555555555';
    const rolloutDir = path.join(sessionsRoot, '2026', '12', '28');
    fs.mkdirSync(rolloutDir, { recursive: true });
    fs.writeFileSync(
      path.join(
        rolloutDir,
        `rollout-2026-12-28T10-00-00-${activeConversationId}.jsonl`,
      ),
      `${JSON.stringify({
        type: 'session_meta',
        payload: { id: activeConversationId, cwd: tmpDir },
      })}\n`,
      'utf8',
    );

    assert.equal(
      resolveCodexConversationState(activeConversationId, {
        codexSessionsRoot: sessionsRoot,
      }),
      'active',
      '存在的 Codex 会话必须识别为 active',
    );
    assert.equal(
      resolveCodexConversationState(unknownConversationId, {
        codexSessionsRoot: sessionsRoot,
      }),
      'unknown',
      '未命中 Codex 会话时宁可返回 unknown，绝不返回 missing',
    );
    assert.equal(
      resolveCodexConversationState(activeConversationId, {
        codexSessionsRoot: path.join(tmpDir, 'not-exist-sessions'),
      }),
      'unknown',
      '无法确定宿主目录时返回 unknown',
    );

    // 归档目录 archived_sessions 中的会话也能被识别为 active
    const archivedId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const archivedDir = path.join(codexHome, 'archived_sessions');
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      path.join(archivedDir, `rollout-2026-11-01T09-00-00-${archivedId}.jsonl`),
      `${JSON.stringify({
        type: 'session_meta',
        payload: { id: archivedId, cwd: tmpDir },
      })}\n`,
      'utf8',
    );
    assert.equal(
      resolveCodexConversationState(archivedId, {
        codexHome,
        codexSessionsRoot: sessionsRoot,
      }),
      'active',
      'archived_sessions 中的 Codex 会话也必须识别为 active',
    );

    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      brainRoot,
      codexSessionsRoot: sessionsRoot,
      skipOrphanReconcile: true,
    });
    const activePipeline = orch.createPipeline({
      title: 'Codex 活跃会话流水线',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: activeConversationId,
    });
    const unknownPipeline = orch.createPipeline({
      title: 'Codex 未知会话流水线',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: unknownConversationId,
    });
    const retention: RetentionConfig = {
      retentionDays: 30,
      expiredAction: 'slim_logs',
      syncDeleteWithHost: true,
      autoProbeHours: 24,
    };
    const report = scanPipelineLifecycle({
      store,
      retention,
      brainRoot,
      codexSessionsRoot: sessionsRoot,
      nowMs: Date.now(),
    });
    const activeItem = report.items.find(
      (item) => item.pipelineId === activePipeline.id,
    );
    assert.ok(activeItem);
    assert.equal(activeItem!.hostState, 'active');
    assert.notEqual(activeItem!.recommendation, 'delete_orphan');

    const unknownItem = report.items.find(
      (item) => item.pipelineId === unknownPipeline.id,
    );
    assert.ok(unknownItem);
    assert.notEqual(
      unknownItem!.hostState,
      'missing',
      '未命中的 Codex 会话不得被误标为宿主已删（missing）',
    );
    assert.equal(unknownItem!.hostState, 'unknown');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：跨进程陈旧 running 不计入活跃运行中计数 ------------------ */

test('6. 过期跨进程陈旧 running 子 Agent 不计入 runningAgents，getGlobalOverview 的 pipelineBilling / sessions / lifecycle 口径一致，快照展示降级为 paused', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v161-stale-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const brainRoot = path.join(tmpDir, 'brain');
    const conversationId = 'conv-v161-stale-running';
    fs.mkdirSync(path.join(brainRoot, conversationId), { recursive: true });
    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      brainRoot,
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    const pipeline = orch.createPipeline({
      title: '跨进程陈旧 running 口径测试',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId,
    });

    const staleIso = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const freshIso = new Date().toISOString();
    const staleAgent = makeAgentRecord({
      id: 'ag-stale-running-v161',
      pipelineId: pipeline.id,
      status: 'running',
      createdAt: staleIso,
      updatedAt: staleIso,
    });
    const freshAgent = makeAgentRecord({
      id: 'ag-fresh-running-v161',
      pipelineId: pipeline.id,
      status: 'running',
      createdAt: freshIso,
      updatedAt: freshIso,
    });
    const finishedButRunning = makeAgentRecord({
      id: 'ag-finished-running-v161',
      pipelineId: pipeline.id,
      status: 'running',
      createdAt: freshIso,
      updatedAt: freshIso,
      finishedAt: freshIso,
    });
    store.saveAgent(staleAgent);
    store.saveAgent(freshAgent);
    store.saveAgent(finishedButRunning);

    // 纯函数口径：陈旧跨进程 running 与已带 finishedAt 的 running 都不算活跃
    const opts = { activeAgentIds: new Set<string>(), nowMs: Date.now() };
    assert.equal(isAgentEffectivelyRunning(staleAgent, opts), false);
    assert.equal(isAgentEffectivelyRunning(finishedButRunning, opts), false);
    assert.equal(isAgentEffectivelyRunning(freshAgent, opts), true);
    // 本进程 activeHandles 持有的 running 即使时间较旧也算活跃
    assert.equal(
      isAgentEffectivelyRunning(staleAgent, {
        activeAgentIds: new Set([staleAgent.id]),
        nowMs: Date.now(),
      }),
      true,
    );

    const overview = await orch.getGlobalOverview();
    const billing = overview.pipelineBilling?.[pipeline.id];
    assert.ok(billing, '总控应包含该流水线账单');
    assert.equal(
      billing!.runningAgents,
      1,
      'pipelineBilling.runningAgents 只应统计 1 个真正活跃的 running 子 Agent',
    );
    const sessionEntry = overview.sessions.find(
      (item) => item.conversationId === conversationId,
    );
    assert.ok(sessionEntry, '跨会话监控应包含目标会话');
    assert.equal(
      sessionEntry!.runningAgents,
      1,
      'getGlobalOverview().sessions 的 runningAgents 应与 pipelineBilling 口径一致',
    );
    const lifecycleItem = overview.lifecycle.items.find(
      (item) => item.pipelineId === pipeline.id,
    );
    assert.ok(lifecycleItem);
    assert.equal(
      lifecycleItem!.runningAgents,
      1,
      'getGlobalOverview().lifecycle 的 runningAgents 应与 pipelineBilling / sessions 口径一致',
    );

    const snapshot = await orch.getSnapshot(pipeline.id);
    const staleInSnap = snapshot.agents.find((agent) => agent.id === staleAgent.id);
    const freshInSnap = snapshot.agents.find((agent) => agent.id === freshAgent.id);
    assert.equal(staleInSnap?.status, 'paused', '陈旧跨进程 running 展示应降级为 paused');
    assert.equal(freshInSnap?.status, 'running', '活跃 running 子 Agent 保持 running');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
