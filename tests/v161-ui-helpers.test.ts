import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPipelineDisplayStatus,
  groupPipelinesBySession,
  type SessionPipelineInput,
} from '../ui/pipeline-helpers.js';

function pipelineFixture(
  overrides: Partial<SessionPipelineInput> & { id: string },
): SessionPipelineInput {
  return {
    title: `流水线 ${overrides.id}`,
    status: 'completed',
    updatedAt: '2026-12-27T10:00:00.000Z',
    createdAt: '2026-12-27T09:00:00.000Z',
    hostConversationId: 'conv-default',
    hostConversationTitle: '默认主会话',
    hostKind: 'codex',
    ...overrides,
  };
}

test('1. groupPipelinesBySession 严格三级排序：isCurrent 永远第一 → 活跃会话其次 → 最新更新时间倒序', () => {
  const groups = groupPipelinesBySession([
    // ③ 非活跃、更新时间最新（仍应排在活跃会话之后）
    pipelineFixture({
      id: 'idle-newest',
      hostConversationId: 'conv-idle-newest',
      hostConversationTitle: '非活跃最新会话',
      status: 'completed',
      updatedAt: '2026-12-28T12:00:00.000Z',
    }),
    // ② 活跃会话 A：运行中子 Agent 最多，但更新时间较早（应先于 B）
    pipelineFixture({
      id: 'active-a',
      hostConversationId: 'conv-active-a',
      hostConversationTitle: '活跃会话 A',
      status: 'active',
      activeCount: 3,
      updatedAt: '2026-12-20T08:00:00.000Z',
    }),
    // ② 活跃会话 B：运行中子 Agent 较少，但更新时间更新
    pipelineFixture({
      id: 'active-b',
      hostConversationId: 'conv-active-b',
      hostConversationTitle: '活跃会话 B',
      status: 'active',
      activeCount: 1,
      updatedAt: '2026-12-27T08:00:00.000Z',
    }),
    // ① 当前会话：已结束且更新时间最早，仍必须永远排第一
    pipelineFixture({
      id: 'current-old',
      hostConversationId: 'conv-current',
      hostConversationTitle: '当前会话',
      status: 'completed',
      updatedAt: '2026-12-01T08:00:00.000Z',
      isCurrent: true,
    }),
    // ③ 非活跃、更新时间居中
    pipelineFixture({
      id: 'idle-mid',
      hostConversationId: 'conv-idle-mid',
      hostConversationTitle: '非活跃中间会话',
      status: 'archived',
      updatedAt: '2026-12-27T10:00:00.000Z',
    }),
  ]);

  assert.deepEqual(
    groups.map((group) => group.sessionKey),
    [
      'conv-current',
      'conv-active-a',
      'conv-active-b',
      'conv-idle-newest',
      'conv-idle-mid',
    ],
    '必须满足：isCurrent 永远第一 → runningCount > 0 活跃会话其次（按 runningCount / latestUpdatedAt 倒序）→ 其余按 latestUpdatedAt 倒序',
  );

  assert.equal(groups[0]!.isCurrent, true, '当前会话分组应标记 isCurrent=true');
  assert.equal(groups[0]!.runningCount, 0, '当前会话即使已结束且无运行中，也必须排在第一位');
  assert.equal(
    groups.find((group) => group.sessionKey === 'conv-active-a')!.runningCount,
    3,
  );
  assert.equal(
    groups.find((group) => group.sessionKey === 'conv-active-b')!.runningCount,
    1,
  );
  assert.equal(groups[1]!.latestUpdatedAt, '2026-12-20T08:00:00.000Z');
  assert.equal(groups[2]!.latestUpdatedAt, '2026-12-27T08:00:00.000Z');
  assert.equal(groups[3]!.runningCount, 0);
  assert.equal(groups[4]!.runningCount, 0);
  assert.ok(
    groups[3]!.latestUpdatedAt.localeCompare(groups[4]!.latestUpdatedAt) > 0,
    '非活跃会话必须按最近更新时间倒序排列',
  );
});

test('2. groupPipelinesBySession 支持通过 currentConversationId 识别当前会话并永远置顶', () => {
  const groups = groupPipelinesBySession(
    [
      pipelineFixture({
        id: 'active-newer',
        hostConversationId: 'conv-active',
        hostConversationTitle: '活跃会话',
        status: 'active',
        activeCount: 2,
        updatedAt: '2026-12-28T09:00:00.000Z',
      }),
      pipelineFixture({
        id: 'bound-older',
        hostConversationId: 'conv-bound',
        hostConversationTitle: '当前绑定会话',
        status: 'completed',
        updatedAt: '2026-11-01T09:00:00.000Z',
      }),
      pipelineFixture({
        id: 'idle-newer',
        hostConversationId: 'conv-idle',
        hostConversationTitle: '普通会话',
        status: 'completed',
        updatedAt: '2026-12-27T09:00:00.000Z',
      }),
    ],
    { currentConversationId: 'conv-bound' },
  );

  assert.deepEqual(
    groups.map((group) => group.sessionKey),
    ['conv-bound', 'conv-active', 'conv-idle'],
    'options.currentConversationId 匹配的分组必须置顶，其余按活跃 → 更新时间倒序',
  );
  assert.equal(groups[0]!.isCurrent, true);
  assert.equal(groups[1]!.isCurrent, false);
  assert.equal(groups[2]!.isCurrent, false);
});

test('3. getPipelineDisplayStatus 统一前端状态展示：运行中 / 待收口 / 已收口 / 已归档', () => {
  assert.deepEqual(
    getPipelineDisplayStatus({ status: 'active', runningAgents: 2 }),
    { label: '运行中', tone: 'running' },
    'active 且有运行中子 Agent 才显示蓝色运行中',
  );
  assert.deepEqual(
    getPipelineDisplayStatus({ status: 'active', runningAgents: 0 }),
    { label: '待收口', tone: 'idle' },
    'active 但 0 个运行中子 Agent 不得标成运行中，应显示待收口',
  );
  assert.notEqual(
    getPipelineDisplayStatus({ status: 'active', runningAgents: 0 }).tone,
    'running',
    '待收口不得与顶部 KPI「运行中子 Agent」产生矛盾',
  );
  assert.deepEqual(
    getPipelineDisplayStatus({ status: 'completed', runningAgents: 0 }),
    { label: '已收口', tone: 'done' },
  );
  assert.deepEqual(
    getPipelineDisplayStatus({ status: 'archived', runningAgents: 0 }),
    { label: '已归档', tone: 'archived' },
  );
});
