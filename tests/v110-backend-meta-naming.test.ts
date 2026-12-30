import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunResult,
} from '../src/adapters/registry.js';
import {
  parseReasonixStreamLine,
  type ReasonixParseState,
} from '../src/adapters/reasonix.js';
import { parseDshOutputLine, type DshParseState } from '../src/adapters/dsh.js';
import { parseCodexJsonLine, type CodexParseState } from '../src/adapters/codex.js';
import {
  ROLE_NAME_POOLS,
  assignAgentDisplayName,
  fallbackDisplayNameForAgent,
  normalizeHarnessLabel,
} from '../src/core/naming.js';
import {
  extractCodexSessionMeta,
  isUuidLike,
  readCodexSessionModel,
  resolveHostConversationTitle,
} from '../src/core/host-probe.js';
import {
  HUMAN_CHAT_DISABLED_REASON,
  buildPipelineDag,
} from '../src/core/dag.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { APP_VERSION } from '../src/shared/version.js';
import type {
  AgentEvent,
  AgentRunRecord,
  BossSessionState,
  PipelineRecord,
  RoleSpec,
} from '../src/shared/types.js';
import {
  CANONICAL_EDGE_KINDS,
  CANONICAL_EDGE_META,
  CANONICAL_NODE_STATUSES,
  CANONICAL_STATUS_META,
  normalizeEdgeKind,
  normalizeNodeStatus,
} from '../src/shared/types.js';

/* ------------------ 公共测试辅助 ------------------ */

type PartialEvent = Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>;

function collectCallbacks() {
  const events: PartialEvent[] = [];
  const models: string[] = [];
  const sessions: string[] = [];
  return {
    events,
    models,
    sessions,
    callbacks: {
      onEvent: (ev: PartialEvent) => events.push(ev),
      onSessionId: (sid: string) => sessions.push(sid),
      onMetrics: () => {},
      onModel: (model: string) => models.push(model),
    },
  };
}

function makeAgent(
  overrides: Partial<AgentRunRecord> & { id: string; pipelineId: string },
): AgentRunRecord {
  const iso = '2026-12-27T10:00:00.000Z';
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
    status: 'completed',
    userPrompt: '测试任务',
    compiledPrompt: '测试任务',
    injectedSkills: [],
    injectedMcpHints: [],
    createdAt: iso,
    updatedAt: iso,
    finishedAt: iso,
    metrics: { inputTokens: 100, outputTokens: 20, steps: 1 },
  };
  return { ...base, ...overrides } as AgentRunRecord;
}

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const iso = '2026-12-27T10:00:00.000Z';
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v110 单测流水线标题（绝不应混作外部主标题）',
    cwd: os.tmpdir(),
    hostKind: 'codex',
    profileId: 'ratio-10',
    status: 'active',
    createdAt: iso,
    updatedAt: iso,
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 120, outputTokens: 30, steps: 1 },
  };
  return { ...base, ...overrides } as PipelineRecord;
}

/** 永不结束的本地 Mock 适配器：让 Agent 保持 running，避免测试中触发后台续跑副作用 */
function makePendingAdapter(id: string): WorkerAdapter {
  return {
    id,
    displayName: `Pending ${id}`,
    harness: 'Reasonix',
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: false,
      metrics: true,
      thinking: false,
    },
    run() {
      const promise = new Promise<WorkerRunResult>(() => {});
      return { promise, abort() {} };
    },
  };
}

/* ------------------ 测试 1：版本号统一 2.4.1 ------------------ */

test('1. APP_VERSION === 2.4.1 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.4.1');
  assert.equal(pkg.version, '2.4.1');
  assert.equal(plugin.version, '2.4.1');
});

/* ------------------ 测试 2：拟人化命名与 harness 归一 ------------------ */

test('2. assignAgentDisplayName / fallbackDisplayNameForAgent / normalizeHarnessLabel', () => {
  assert.equal(ROLE_NAME_POOLS.boss.prefix, '项目经理');
  assert.equal(ROLE_NAME_POOLS.executor.prefix, '程序员');

  // 各角色拟人名
  assert.equal(
    assignAgentDisplayName({
      roleId: 'executor-deepseek',
      archetype: 'executor',
      phase: 'implement',
      existingNames: [],
    }),
    '程序员-Alex',
  );
  assert.equal(
    assignAgentDisplayName({
      roleId: 'reviewer-deepseek',
      archetype: 'reviewer',
      phase: 'review',
      existingNames: [],
    }),
    '审核员-Luna',
  );
  assert.equal(
    assignAgentDisplayName({
      roleId: 'tester-core',
      archetype: 'tester',
      phase: 'test',
      existingNames: [],
    }),
    '测试员-Sam',
  );
  assert.equal(
    assignAgentDisplayName({
      roleId: 'planner-core',
      archetype: 'planner',
      phase: 'plan',
      existingNames: [],
    }),
    '架构师-Leo',
  );
  assert.equal(
    assignAgentDisplayName({
      roleId: 'reviewer-deepseek',
      isInternalBoss: true,
      existingNames: [],
    }),
    '项目经理-Max',
  );

  // 同流水线不重名
  const used = new Set<string>();
  const first = assignAgentDisplayName({
    archetype: 'executor',
    phase: 'implement',
    existingNames: used,
  });
  used.add(first);
  const second = assignAgentDisplayName({
    archetype: 'executor',
    phase: 'implement',
    existingNames: used,
  });
  assert.equal(first, '程序员-Alex');
  assert.equal(second, '程序员-Evan');
  assert.notEqual(first, second);

  // 重试/续跑沿用 rootDisplayName（即使该名字已被其他节点占用）
  assert.equal(
    assignAgentDisplayName({
      archetype: 'executor',
      phase: 'repair',
      existingNames: ['程序员-Alex', '程序员-Evan'],
      rootDisplayName: '程序员-Alex',
    }),
    '程序员-Alex',
  );

  // 池耗尽追加数字后缀
  const exhausted = ROLE_NAME_POOLS.executor.names.map((n) => `程序员-${n}`);
  assert.equal(
    assignAgentDisplayName({
      archetype: 'executor',
      phase: 'implement',
      existingNames: exhausted,
    }),
    '程序员-Alex2',
  );
  assert.equal(
    assignAgentDisplayName({
      archetype: 'executor',
      phase: 'implement',
      existingNames: [...exhausted, '程序员-Alex2'],
    }),
    '程序员-Alex3',
  );

  // 历史老数据无 displayName 时确定性生成
  const legacyAgent = {
    id: 'ag-legacy-1',
    roleId: 'reviewer-codex',
    roleLabel: 'Codex CLI · 默认模型（高深度审核）',
    archetype: 'reviewer',
    phase: 'review',
  };
  const fallbackA = fallbackDisplayNameForAgent(legacyAgent, []);
  const fallbackB = fallbackDisplayNameForAgent(legacyAgent, []);
  assert.equal(fallbackA, fallbackB, '老数据兜底命名必须确定性');
  assert.match(fallbackA, /^审核员-/);
  assert.equal(
    fallbackDisplayNameForAgent({ ...legacyAgent, displayName: '审核员-Luna' }, []),
    '审核员-Luna',
  );
  // 跳过已占用名字
  const taken = ROLE_NAME_POOLS.reviewer.names.map((n) => `审核员-${n}`);
  assert.match(fallbackDisplayNameForAgent(legacyAgent, taken), /^审核员-.+\d+$/);

  // harness 归一
  assert.equal(normalizeHarnessLabel('reasonix'), 'Reasonix');
  assert.equal(normalizeHarnessLabel('dsh'), 'DeepSeek Harness');
  assert.equal(normalizeHarnessLabel('codex'), 'Codex CLI');
  assert.equal(normalizeHarnessLabel('openai-compat'), 'OpenAI 兼容 API');
  assert.equal(
    normalizeHarnessLabel('host-delegated', undefined, 'antigravity'),
    'Antigravity 内置',
  );
  assert.equal(
    normalizeHarnessLabel('host-delegated', undefined, 'codex'),
    'Codex 内置',
  );
  assert.equal(normalizeHarnessLabel('host-delegated'), '宿主内置');
  assert.equal(
    normalizeHarnessLabel('claude', 'Claude Code CLI (Beta)'),
    'Claude Code CLI',
  );
  assert.equal(normalizeHarnessLabel('my-cli'), 'my-cli');
});

/* ------------------ 测试 3：适配器动态捕获 actualModel 原名 ------------------ */

test('3. parseReasonixStreamLine / parseDshOutputLine / parseCodexJsonLine 动态捕获真实模型原名（不翻译、不截断）', () => {
  // Reasonix：含嵌套 session.model；仅首次/变更回调，绝不重复
  {
    const { callbacks, models, events } = collectCallbacks();
    const state: ReasonixParseState = {
      lastAssistantText: '',
      steps: 0,
      pendingThinking: '',
      pendingText: '',
    };
    parseReasonixStreamLine(
      JSON.stringify({ type: 'system', session: { model: 'deepseek-flash-1214' } }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['deepseek-flash-1214']);
    assert.equal(state.actualModel, 'deepseek-flash-1214');
    // 同帧重复不重复回调
    parseReasonixStreamLine(
      JSON.stringify({ type: 'system', model: 'deepseek-flash-1214' }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['deepseek-flash-1214']);
    // 变更时再次回调（保留真实原名）
    parseReasonixStreamLine(
      JSON.stringify({ type: 'usage', data: { model: 'deepseek-reasoner-0528' } }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['deepseek-flash-1214', 'deepseek-reasoner-0528']);
    assert.equal(state.actualModel, 'deepseek-reasoner-0528');
    assert.ok(events.length >= 0);
    // 空值 / 换行 / 超长异常值忽略
    parseReasonixStreamLine(
      JSON.stringify({ type: 'status', model: '  ' }),
      callbacks,
      state,
    );
    parseReasonixStreamLine(
      JSON.stringify({ type: 'status', model: 'bad\nmodel' }),
      callbacks,
      state,
    );
    parseReasonixStreamLine(
      JSON.stringify({ type: 'status', model: 'x'.repeat(121) }),
      callbacks,
      state,
    );
    assert.equal(state.actualModel, 'deepseek-reasoner-0528');
  }

  // dsh：system/init 帧被过滤为无事件，但仍必须在过滤前捕获模型
  {
    const { callbacks, models, events } = collectCallbacks();
    const state: DshParseState = {
      lastAssistantText: '',
      steps: 0,
      pendingText: '',
    };
    parseDshOutputLine(
      JSON.stringify({ type: 'system', model: 'deepseek-chat-2026' }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['deepseek-chat-2026']);
    assert.equal(events.length, 0, 'system 帧本身仍应被过滤，不产生事件');
    parseDshOutputLine(
      JSON.stringify({ type: 'init', init: { model: 'deepseek-reasoner-0121' } }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['deepseek-chat-2026', 'deepseek-reasoner-0121']);
    assert.equal(events.length, 0, 'init 帧本身仍应被过滤，不产生事件');
    parseDshOutputLine(
      JSON.stringify({ type: 'system', model: 'deepseek-reasoner-0121' }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['deepseek-chat-2026', 'deepseek-reasoner-0121']);
  }

  // codex：thread/item 模型字段捕获
  {
    const { callbacks, models } = collectCallbacks();
    const state: CodexParseState = { lastAssistantText: '', steps: 0 };
    parseCodexJsonLine(
      JSON.stringify({ type: 'turn.started', model: 'gpt-5.3-codex' }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['gpt-5.3-codex']);
    parseCodexJsonLine(
      JSON.stringify({ type: 'item.started', item: { type: 'reasoning', model: 'gpt-5.3-codex-mini' } }),
      callbacks,
      state,
    );
    assert.deepEqual(models, ['gpt-5.3-codex', 'gpt-5.3-codex-mini']);
    assert.equal(state.actualModel, 'gpt-5.3-codex-mini');
  }
});

/* ------------------ 测试 4：外部宿主会话标题与真实模型动态读取 ------------------ */

test('4. extractCodexSessionMeta / resolveHostConversationTitle / readCodexSessionModel（含 UUID 过滤与模板剥离）', () => {
  assert.equal(isUuidLike('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isUuidLike('{550e8400-e29b-41d4-a716-446655440000}'), true);
  assert.equal(isUuidLike('conv-abc'), false);
  assert.equal(isUuidLike(undefined), false);

  const paddedTitle = 'A'.repeat(80);
  const meta = extractCodexSessionMeta(
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'conv-codex-1', cwd: 'D:\\project\\demo', model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: '<user_instructions>Follow AGENTS.md</user_instructions>\n# AGENTS.md instructions for D:\\project\\demo',
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: '请修复登录页面的报错并补充单测' },
      }),
    ].join('\n'),
  );
  assert.equal(meta.id, 'conv-codex-1');
  assert.equal(meta.cwd, 'D:\\project\\demo');
  assert.equal(meta.model, 'gpt-5.3-codex');
  assert.equal(meta.title, '请修复登录页面的报错并补充单测');

  // 只有模板头的首条消息不得冒充标题；超长标题截断至 48 字
  const templateOnly = extractCodexSessionMeta(
    [
      JSON.stringify({ type: 'session_meta', payload: { id: 'conv-codex-2' } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<user_instructions>规则正文</user_instructions>' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: paddedTitle }],
        },
      }),
    ].join('\n'),
  );
  assert.equal(templateOnly.title?.length, 48);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v110-title-'));
  try {
    const sessionsRoot = path.join(tmpRoot, 'codex-sessions');
    const dayDir = path.join(sessionsRoot, '2026', '12', '27');
    fs.mkdirSync(dayDir, { recursive: true });
    const convId = 'conv-codex-title-1';
    const rolloutPath = path.join(dayDir, `rollout-2026-12-27-${convId}.jsonl`);
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: convId, cwd: 'D:\\project\\demo', model: 'gpt-5.4-codex' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', message: '重构订单结算模块并补齐单测' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 真实已有标题直接保留
    assert.equal(
      resolveHostConversationTitle({
        hostKind: 'codex',
        conversationId: convId,
        existingTitle: '我自己的真实标题',
        codexSessionsRoot: sessionsRoot,
      }),
      '我自己的真实标题',
    );
    // 占位标题被丢弃，改为从 rollout 解析真实标题
    assert.equal(
      resolveHostConversationTitle({
        hostKind: 'codex',
        conversationId: convId,
        existingTitle: '未命名',
        codexSessionsRoot: sessionsRoot,
      }),
      '重构订单结算模块并补齐单测',
    );
    // UUID 形状标题被过滤，改为从 rollout 解析真实标题
    assert.equal(
      resolveHostConversationTitle({
        hostKind: 'codex',
        conversationId: convId,
        existingTitle: '550e8400-e29b-41d4-a716-446655440000',
        codexSessionsRoot: sessionsRoot,
      }),
      '重构订单结算模块并补齐单测',
    );
    // 找不到返回 undefined（不抛异常）
    assert.equal(
      resolveHostConversationTitle({
        hostKind: 'codex',
        conversationId: 'conv-not-exists',
        codexSessionsRoot: sessionsRoot,
      }),
      undefined,
    );
    // 真实模型原名兜底读取
    assert.equal(readCodexSessionModel(convId, sessionsRoot), 'gpt-5.4-codex');

    // Antigravity transcript.jsonl 提取首条 <USER_REQUEST> 摘要
    const brainRoot = path.join(tmpRoot, 'brain');
    const agyConvId = 'conv-agy-1';
    const agyDir = path.join(
      brainRoot,
      agyConvId,
      '.system_generated',
      'logs',
    );
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'session_start', sessionId: agyConvId }),
        JSON.stringify({
          type: 'user_input',
          text: '<USER_REQUEST>\n  优化报表导出性能  \n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(
      resolveHostConversationTitle({
        hostKind: 'antigravity',
        conversationId: agyConvId,
        existingTitle: '550e8400-e29b-41d4-a716-446655440000',
        antigravityBrainRoot: brainRoot,
      }),
      '优化报表导出性能',
    );
    assert.equal(
      resolveHostConversationTitle({
        hostKind: 'antigravity',
        conversationId: 'conv-agy-missing',
        antigravityBrainRoot: brainRoot,
      }),
      undefined,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：buildPipelineDag 三层节点元数据 ------------------ */

test('5. buildPipelineDag 三层节点下发 displayName/harness/actualModel/rootAgentId/isInternalBoss/allowHumanChat 与禁止直聊原因', () => {
  const pipeline = makePipeline({
    id: 'pf-v110-dag-1',
    hostKind: 'codex',
    hostConversationTitle: '真实宿主会话标题',
  });
  const bossAgent = makeAgent({
    id: 'ag-boss',
    pipelineId: pipeline.id,
    roleId: 'reviewer-deepseek',
    archetype: 'reviewer',
    phase: 'plan',
    displayName: '项目经理-Max',
    harness: 'Reasonix',
    actualModel: 'deepseek-flash-1214',
    allowHumanChat: true,
    isInternalBoss: true,
    status: 'completed',
  });
  const agent1 = makeAgent({
    id: 'ag-worker-1',
    pipelineId: pipeline.id,
    displayName: '程序员-Alex',
    harness: 'Reasonix',
    actualModel: 'deepseek-flash-1214',
    allowHumanChat: true,
  });
  const agent2 = makeAgent({
    id: 'ag-worker-2',
    pipelineId: pipeline.id,
    roleId: 'executor-dsh',
    roleLabel: 'DeepSeek Harness (dsh) · deepseek-chat',
    adapter: 'dsh',
    model: 'deepseek-chat',
    displayName: undefined,
    harness: undefined,
    allowHumanChat: false,
    rootAgentId: 'ag-worker-1',
    parentAgentId: 'ag-worker-1',
    attempt: 2,
  });
  const boss: BossSessionState = {
    pipelineId: pipeline.id,
    bossAgentId: bossAgent.id,
    roleId: 'reviewer-deepseek',
    model: 'deepseek-flash',
    status: 'idle',
    updatedAt: '2026-12-27T10:05:00.000Z',
    messages: [
      {
        id: 'boss-msg-1',
        from: 'human',
        text: '帮我拆解任务',
        ts: '2026-12-27T10:00:30.000Z',
      },
    ],
  };

  const dag = buildPipelineDag(pipeline, [bossAgent, agent1, agent2], boss);
  const host = dag.nodes.find((n) => n.id === 'host:external');
  assert.ok(host);
  assert.equal(host!.title, '真实宿主会话标题', '外部主标题优先用动态宿主会话标题');
  assert.equal(host!.harness, 'Codex');
  assert.ok(!host!.title.includes(pipeline.title), '绝不混用 pipeline.title');

  const bossNode = dag.nodes.find((n) => n.id === 'boss:internal');
  assert.ok(bossNode, '应存在内部主 Agent 一等公民节点');
  assert.equal(bossNode!.kind, 'internal_boss');
  assert.equal(bossNode!.title, '项目经理-Max');
  assert.equal(bossNode!.displayName, '项目经理-Max');
  assert.equal(bossNode!.isInternalBoss, true);
  assert.equal(bossNode!.harness, 'Reasonix');
  assert.equal(bossNode!.actualModel, 'deepseek-flash-1214');
  assert.equal(bossNode!.rootAgentId, 'ag-boss');
  assert.equal(bossNode!.allowHumanChat, true);
  assert.equal(bossNode!.humanChatDisabledReason, undefined);

  const node1 = dag.nodes.find((n) => n.id === 'ag-worker-1');
  assert.ok(node1);
  assert.equal(node1!.displayName, '程序员-Alex');
  assert.equal(node1!.harness, 'Reasonix');
  assert.equal(node1!.actualModel, 'deepseek-flash-1214');
  assert.equal(node1!.rootAgentId, 'ag-worker-1', '无 rootAgentId 时必填自身 id');
  assert.equal(node1!.allowHumanChat, true);
  assert.equal(node1!.humanChatDisabledReason, undefined);
  assert.equal(node1!.isInternalBoss, false);

  const node2 = dag.nodes.find((n) => n.id === 'ag-worker-2');
  assert.ok(node2);
  assert.ok(node2!.displayName && node2!.displayName !== '程序员-Alex');
  assert.equal(node2!.harness, 'DeepSeek Harness', '缺失 harness 时按适配器归一');
  assert.equal(node2!.rootAgentId, 'ag-worker-1', '重试链沿用根节点 ID');
  assert.equal(node2!.allowHumanChat, false);
  assert.equal(node2!.humanChatDisabledReason, '当前角色已配置为禁止人工直聊');

  // 面向用户文案不再出现 “内部老大”
  for (const node of dag.nodes) {
    assert.ok(!node.title.includes('内部老大'), `节点标题不应含“内部老大”: ${node.title}`);
  }
  for (const edge of dag.edges) {
    assert.ok(!edge.label.includes('内部老大'), `边文案不应含“内部老大”: ${edge.label}`);
  }

  // 外部主标题为 UUID 时：优雅兜底且绝不使用 pipeline.title
  const uuidPipeline = makePipeline({
    id: 'pf-v110-dag-uuid',
    hostKind: 'antigravity',
    hostConversationTitle: '550e8400-e29b-41d4-a716-446655440000',
  });
  const uuidDag = buildPipelineDag(uuidPipeline, [agent1]);
  const uuidHost = uuidDag.nodes.find((n) => n.id === 'host:external');
  assert.ok(uuidHost);
  assert.equal(uuidHost!.title, 'Antigravity 主会话');
  assert.equal(uuidHost!.harness, 'Antigravity');
  assert.ok(!isUuidLike(uuidHost!.title));
  assert.notEqual(uuidHost!.title, uuidPipeline.title);
});

/* ------------------ 测试 6：sendMessage 人工直聊权限强校验 ------------------ */

async function setupPermissionTest(initialAllowHumanChat?: boolean) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v110-chat-'));
  const dataDir = path.join(tmpRoot, 'data');
  const workDir = path.join(tmpRoot, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const store = new JsonlRunStore(dataDir);
  const setExecutorAllow = (value: boolean | undefined): void => {
    const cfg = store.loadConfig();
    store.saveConfig({
      ...cfg,
      roles: cfg.roles.map((role) => {
        if (role.id !== 'executor-deepseek') return role;
        const nextRole: RoleSpec = { ...role };
        if (value === undefined) {
          delete nextRole.allowHumanChat;
        } else {
          nextRole.allowHumanChat = value;
        }
        return nextRole;
      }),
    });
  };
  setExecutorAllow(initialAllowHumanChat);
  const registry = new AdapterRegistry();
  registry.register(makePendingAdapter('reasonix'));
  const orch = new OrchestratorService({
    store,
    adapters: registry,
    brainRoot: path.join(tmpRoot, 'brain'),
    codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
  });
  const started = await orch.spawnAgent({
    title: 'v110 人工直聊权限测试',
    cwd: workDir,
    phase: 'implement',
    roleId: 'executor-deepseek',
    prompt: '待命任务',
  });
  return {
    tmpRoot,
    orch,
    agent: started.agent,
    setExecutorAllow,
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

test('6. sendMessage：allowHumanChat=false 拒绝 from=human 并抛出明确中文错误；true/缺省放行；角色改回 true 后放行', async () => {
  assert.equal(HUMAN_CHAT_DISABLED_REASON, '当前角色已配置为禁止人工直聊');

  // 场景 A：角色显式 allowHumanChat=false → 创建时快照为 false → 人工消息被拒绝
  {
    const ctx = await setupPermissionTest(false);
    try {
      assert.equal(ctx.agent.allowHumanChat, false, 'agent 应快照角色对话权限');
      await assert.rejects(
        () =>
          ctx.orch.sendMessage({
            agentId: ctx.agent.id,
            from: 'human',
            content: '你好，请帮我改一下',
          }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('当前角色已配置为禁止人工直聊'),
      );
      // manager 指令不被人为直聊权限阻断
      const sent = await ctx.orch.sendMessage({
        agentId: ctx.agent.id,
        from: 'manager',
        content: '主 Agent 继续调度',
      });
      assert.equal(sent.message.from, 'manager');

      // 角色重新改为 true 后，即使 agent 快照为 false 也放行
      ctx.setExecutorAllow(true);
      const allowed = await ctx.orch.sendMessage({
        agentId: ctx.agent.id,
        from: 'human',
        content: '角色已放开，继续',
      });
      assert.equal(allowed.message.from, 'human');
    } finally {
      ctx.cleanup();
    }
  }

  // 场景 B：角色在总控被显式改为 false（即使 agent 快照还是 true）立即拒绝
  {
    const ctx = await setupPermissionTest(true);
    try {
      assert.equal(ctx.agent.allowHumanChat, true);
      ctx.setExecutorAllow(false);
      await assert.rejects(
        () =>
          ctx.orch.sendMessage({
            agentId: ctx.agent.id,
            from: 'human',
            content: '总控已关闭该角色人工直聊',
          }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('当前角色已配置为禁止人工直聊'),
      );
    } finally {
      ctx.cleanup();
    }
  }

  // 场景 C：角色缺省 undefined → 按允许处理，放行人工消息
  {
    const ctx = await setupPermissionTest(undefined);
    try {
      assert.equal(ctx.agent.allowHumanChat, true, '角色权限缺省时按允许快照');
      const allowed = await ctx.orch.sendMessage({
        agentId: ctx.agent.id,
        from: 'human',
        content: '缺省权限应放行人工追问',
      });
      assert.equal(allowed.message.from, 'human');
    } finally {
      ctx.cleanup();
    }
  }
});

test('6b. startOrChatBoss：内部主 Agent 角色 allowHumanChat=false 时拒绝并抛出统一错误', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v110-boss-chat-'));
  const dataDir = path.join(tmpRoot, 'data');
  const workDir = path.join(tmpRoot, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const store = new JsonlRunStore(dataDir);
    const cfg = store.loadConfig();
    store.saveConfig({
      ...cfg,
      roles: cfg.roles.map((role) =>
        role.id === 'reviewer-deepseek' ? { ...role, allowHumanChat: false } : role,
      ),
    });
    const registry = new AdapterRegistry();
    registry.register(makePendingAdapter('reasonix'));
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      brainRoot: path.join(tmpRoot, 'brain'),
      codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
    });
    await assert.rejects(
      () => orch.startOrChatBoss({ cwd: workDir, message: '帮我看一下这个需求' }),
      (err: unknown) =>
        err instanceof Error && err.message === HUMAN_CHAT_DISABLED_REASON,
    );
    assert.equal(store.listPipelines().length, 0, '被拒绝时不应创建流水线');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 7：唯一规范节点状态枚举 ------------------ */

test('7. normalizeNodeStatus 全量旧值与兜底收敛到唯一 6 态，CANONICAL_STATUS_META 固定', () => {
  assert.deepEqual(
    [...CANONICAL_NODE_STATUSES],
    ['pending', 'running', 'paused', 'completed', 'failed', 'waiting_host'],
  );
  assert.deepEqual(
    CANONICAL_NODE_STATUSES.map((status) => CANONICAL_STATUS_META[status].label),
    ['未开始', '执行中', '已暂停', '执行结束', '执行失败', '待主控处理'],
  );
  assert.deepEqual(
    CANONICAL_NODE_STATUSES.map((status) => CANONICAL_STATUS_META[status].tone),
    ['neutral', 'info', 'warn', 'ok', 'danger', 'accent'],
  );
  assert.deepEqual(
    CANONICAL_NODE_STATUSES.map((status) => CANONICAL_STATUS_META[status].order),
    [0, 1, 2, 3, 4, 5],
  );

  const cases: Array<[string | null | undefined, string]> = [
    // pending 族
    ['pending', 'pending'],
    ['queued', 'pending'],
    ['waiting', 'pending'],
    ['idle', 'pending'],
    ['ready', 'pending'],
    ['created', 'pending'],
    // running 族
    ['running', 'running'],
    ['active', 'running'],
    ['working', 'running'],
    ['in_progress', 'running'],
    // paused 族
    ['paused', 'paused'],
    ['aborted', 'paused'],
    ['cancelled', 'paused'],
    ['canceled', 'paused'],
    ['interrupted', 'paused'],
    ['stopped', 'paused'],
    // completed 族
    ['completed', 'completed'],
    ['done', 'completed'],
    ['passed', 'completed'],
    ['pass', 'completed'],
    ['success', 'completed'],
    ['ok', 'completed'],
    // failed 族
    ['failed', 'failed'],
    ['fail', 'failed'],
    ['error', 'failed'],
    ['timeout', 'failed'],
    ['timed_out', 'failed'],
    // waiting_host 族
    ['waiting_host', 'waiting_host'],
    ['needs_host_review', 'waiting_host'],
    ['host_review', 'waiting_host'],
    // 大小写 / 空白 / 兜底
    ['  RUNNING ', 'running'],
    ['unknown_status', 'pending'],
    ['needs_action', 'pending'],
    ['', 'pending'],
    [null, 'pending'],
    [undefined, 'pending'],
  ];
  const canonicalSet = new Set<string>(CANONICAL_NODE_STATUSES);
  for (const [raw, expected] of cases) {
    const actual = normalizeNodeStatus(raw);
    assert.equal(actual, expected, `normalizeNodeStatus(${String(raw)})`);
    assert.ok(canonicalSet.has(actual), `必须收敛到唯一 6 态: ${actual}`);
  }
});

/* ------------------ 测试 8：唯一规范连线枚举 ------------------ */

test('8. normalizeEdgeKind 全量旧值/中文提示收敛到唯一 8 种边枚举，CANONICAL_EDGE_META 固定', () => {
  assert.deepEqual(
    [...CANONICAL_EDGE_KINDS],
    ['assign', 'race', 'handoff', 'review', 'retry', 'rework', 'report', 'delegate'],
  );
  assert.deepEqual(
    CANONICAL_EDGE_KINDS.map((kind) => CANONICAL_EDGE_META[kind].label),
    ['分工', '赛马', '交接', '审核', '重试', '打回', '汇报', '委派'],
  );
  for (const kind of CANONICAL_EDGE_KINDS) {
    const meta = CANONICAL_EDGE_META[kind];
    assert.equal(meta.colorRole, kind);
    assert.ok(meta.label.length > 0, `${kind} 必须有固定 label`);
    assert.ok(meta.description.length > 0, `${kind} 必须有语义说明`);
    assert.equal(typeof meta.dashed, 'boolean');
    // 精确枚举值优先原样返回
    assert.equal(normalizeEdgeKind(kind), kind);
  }

  const cases: Array<
    [string | null | undefined, string | null | undefined, string]
  > = [
    // 旧值兼容
    ['dispatch', null, 'assign'],
    ['spawn', null, 'assign'],
    ['parallel', null, 'assign'],
    ['parallel', '赛马', 'race'],
    ['parallel', 'race 竞争', 'race'],
    ['parallel', '并行执行', 'assign'],
    ['next_phase', null, 'handoff'],
    ['dispatch', '下一阶段派发', 'handoff'],
    ['continue', null, 'handoff'],
    ['chain', null, 'handoff'],
    ['gate', null, 'handoff'],
    ['gate_pass', null, 'handoff'],
    ['review_pair', null, 'review'],
    ['review_pass', null, 'review'],
    ['audit', null, 'review'],
    ['auto_retry', null, 'retry'],
    ['auto_continue', null, 'retry'],
    ['resume', null, 'retry'],
    ['repair', null, 'rework'],
    ['reject', null, 'rework'],
    ['fix_loop', null, 'rework'],
    ['gate_fail', null, 'rework'],
    ['review_reject', null, 'rework'],
    ['report_boss', null, 'report'],
    ['report_host', null, 'report'],
    ['complete', null, 'report'],
    ['completed', null, 'report'],
    ['finish', null, 'report'],
    // 中文提示兼容
    [undefined, '赛马并行', 'race'],
    ['legacy-edge', '专属审核', 'review'],
    ['legacy-edge', '审查未通过', 'review'],
    ['legacy-edge', '打回修复', 'rework'],
    ['legacy-edge', '返回修复', 'rework'],
    ['legacy-edge', '自动重试', 'retry'],
    ['legacy-edge', '步数上限续跑', 'retry'],
    ['legacy-edge', '汇报主 AI', 'report'],
    ['legacy-edge', '汇总收口', 'report'],
    ['legacy-edge', '流程完成', 'report'],
    ['legacy-edge', '下一阶段交接', 'handoff'],
    ['legacy-edge', '下一阶段派发', 'handoff'],
    // 兜底
    ['weird-edge', null, 'assign'],
    ['', null, 'assign'],
    [null, null, 'assign'],
    [undefined, undefined, 'assign'],
  ];
  const canonicalSet = new Set<string>(CANONICAL_EDGE_KINDS);
  for (const [raw, hint, expected] of cases) {
    const actual = normalizeEdgeKind(raw, hint);
    assert.equal(
      actual,
      expected,
      `normalizeEdgeKind(${String(raw)}, ${String(hint)})`,
    );
    assert.ok(canonicalSet.has(actual), `必须收敛到唯一 7 种边: ${actual}`);
  }
});

/* ------------------ 测试 9：buildPipelineDag 赛马/分工/专属审核拓扑与固定边标签 ------------------ */

test('9. buildPipelineDag：assign 分工 / race 赛马 / 专属审核（parentAgentIds + review）拓扑，边标签严格取自 CANONICAL_EDGE_META', () => {
  const pipeline = makePipeline({ id: 'pf-v110-topology' });
  const fixedLabels = new Set(
    Object.values(CANONICAL_EDGE_META).map((meta) => meta.label),
  );
  const assertCanonicalDag = (dag: ReturnType<typeof buildPipelineDag>): void => {
    for (const node of dag.nodes) {
      assert.ok(
        node.canonicalStatus &&
          (CANONICAL_NODE_STATUSES as readonly string[]).includes(node.canonicalStatus),
        `节点 ${node.id} 必须带唯一规范状态`,
      );
    }
    for (const edge of dag.edges) {
      assert.ok(
        edge.canonicalKind &&
          (CANONICAL_EDGE_KINDS as readonly string[]).includes(edge.canonicalKind),
        `边 ${edge.id} 必须带唯一规范连线语义`,
      );
      assert.ok(
        fixedLabels.has(edge.label),
        `边标签必须严格属于 CANONICAL_EDGE_META 固定集合: ${edge.label}`,
      );
      assert.notEqual(edge.label, '并行执行');
      assert.notEqual(edge.label, '下一阶段派发');
      assert.notEqual(edge.label, '派发');
    }
  };

  // 场景 A：3 个执行者 assign 分工（v2.2.1 两层直派：无显式父节点统一由 host:external 连 assign，不生成 boss:internal 占位节点）
  const assignAgents = [1, 2, 3].map((i) =>
    makeAgent({
      id: `ag-assign-${i}`,
      pipelineId: pipeline.id,
      phase: 'implement',
      taskPattern: 'assign',
      status: 'completed',
    }),
  );
  const dagAssign = buildPipelineDag(pipeline, assignAgents);
  assertCanonicalDag(dagAssign);
  for (const agent of assignAgents) {
    const node = dagAssign.nodes.find((n) => n.id === agent.id);
    assert.equal(node?.taskPattern, 'assign');
    assert.equal(node?.canonicalStatus, 'completed');
    const inbound = dagAssign.edges.filter((e) => e.to === agent.id);
    assert.equal(inbound.length, 1, `${agent.id} 应只有一条分工入边`);
    assert.equal(inbound[0].canonicalKind, 'assign');
    assert.equal(inbound[0].label, CANONICAL_EDGE_META.assign.label);
    assert.equal(inbound[0].from, 'host:external');
  }
  assert.equal(
    dagAssign.nodes.find((n) => n.id === 'host:external')?.canonicalStatus,
    'completed',
    '全部子节点结束时 external_host 归一为 completed',
  );
  assert.ok(
    !dagAssign.nodes.some((n) => n.id === 'boss:internal'),
    '未激活内部主 Agent 时两层直派图不应生成 boss:internal 占位节点',
  );
  assert.ok(
    !dagAssign.edges.some(
      (e) =>
        e.from === 'host:external' &&
        e.to === 'boss:internal' &&
        e.canonicalKind === 'delegate',
    ),
    '两层直派模式不应存在 host:external → boss:internal（委派）主干边',
  );

  // 场景 B：2 个同 taskGroup 节点 race 赛马
  const raceAgents = [
    makeAgent({
      id: 'ag-race-1',
      pipelineId: pipeline.id,
      phase: 'implement',
      taskPattern: 'race',
      taskGroup: 'race-group-1',
      status: 'running',
    }),
    makeAgent({
      id: 'ag-race-2',
      pipelineId: pipeline.id,
      phase: 'implement',
      taskPattern: 'race',
      taskGroup: 'race-group-1',
      status: 'completed',
    }),
  ];
  const dagRace = buildPipelineDag(pipeline, raceAgents);
  assertCanonicalDag(dagRace);
  assert.equal(
    dagRace.nodes.find((n) => n.id === 'host:external')?.canonicalStatus,
    'running',
    '存在运行中子节点时 external_host 归一为 running',
  );
  for (const agent of raceAgents) {
    const node = dagRace.nodes.find((n) => n.id === agent.id);
    assert.equal(node?.taskPattern, 'race');
    assert.equal(node?.taskGroup, 'race-group-1');
    const inbound = dagRace.edges.filter((e) => e.to === agent.id);
    assert.equal(inbound.length, 1, `${agent.id} 应只有一条赛马入边`);
    assert.equal(inbound[0].canonicalKind, 'race');
    assert.equal(inbound[0].label, CANONICAL_EDGE_META.race.label);
    assert.equal(inbound[0].label, '赛马');
  }

  // 场景 C：3 个执行者配 3 个专属审核者（parentAgentIds + taskPattern: 'review'）
  const executors = [1, 2, 3].map((i) =>
    makeAgent({
      id: `ag-exec-${i}`,
      pipelineId: pipeline.id,
      phase: 'implement',
      taskPattern: 'assign',
      status: 'completed',
    }),
  );
  const reviewers = [1, 2, 3].map((i) =>
    makeAgent({
      id: `ag-review-${i}`,
      pipelineId: pipeline.id,
      phase: 'review',
      roleId: 'reviewer-deepseek',
      roleLabel: 'Reasonix CLI · deepseek-flash（审核）',
      archetype: 'reviewer',
      taskPattern: 'review',
      parentAgentIds: [`ag-exec-${i}`],
      status: 'completed',
    }),
  );
  const dagReview = buildPipelineDag(pipeline, [...executors, ...reviewers]);
  assertCanonicalDag(dagReview);
  for (let i = 1; i <= 3; i += 1) {
    const inbound = dagReview.edges.filter((e) => e.to === `ag-review-${i}`);
    assert.equal(inbound.length, 1, `审核者 ${i} 应只绑定自己的专属执行者`);
    assert.equal(inbound[0].from, `ag-exec-${i}`);
    assert.equal(inbound[0].canonicalKind, 'review');
    assert.equal(inbound[0].label, CANONICAL_EDGE_META.review.label);
    assert.equal(inbound[0].label, '审核');
  }
  assert.equal(
    dagReview.edges.filter((e) => e.canonicalKind === 'review').length,
    3,
    '3 个专属审核者应各有一条 review 边',
  );
});
