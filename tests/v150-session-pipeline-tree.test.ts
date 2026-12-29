import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHarnessCategoryFilters,
  filterByHarnessCategory,
  formatSessionGroupTitle,
  formatShortSessionId,
  groupPipelinesBySession,
  resolveHarnessCategory,
  sessionHostShortLabel,
  stripRedundantHostSessionPrefix,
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
    hostConversationId: 'conv-antigravity-1',
    hostConversationTitle: '拼好饭工作台 1:N 升级',
    hostKind: 'antigravity',
    ...overrides,
  };
}

test('1. 同一主会话下 4 条流水线聚合为一个分组，并按 updatedAt 降序排列', () => {
  const groups = groupPipelinesBySession([
    pipelineFixture({
      id: 'p-110',
      title: 'v1.1.0 工作区三栏',
      status: 'archived',
      updatedAt: '2026-11-20T10:00:00.000Z',
    }),
    pipelineFixture({
      id: 'p-140',
      title: 'v1.4.0 聚焦与徽标',
      status: 'completed',
      updatedAt: '2026-12-20T10:00:00.000Z',
    }),
    pipelineFixture({
      id: 'p-120',
      title: 'v1.2.0 真实 DAG',
      status: 'completed',
      updatedAt: '2026-11-28T10:00:00.000Z',
    }),
    pipelineFixture({
      id: 'p-130',
      title: 'v1.3.0 信息密度',
      status: 'completed',
      updatedAt: '2026-12-05T10:00:00.000Z',
      activeCount: 2,
    }),
  ]);

  assert.equal(groups.length, 1, '4 条同会话流水线只应聚合为 1 个主会话分组');
  const group = groups[0]!;
  assert.equal(group.sessionKey, 'conv-antigravity-1');
  assert.equal(group.conversationId, 'conv-antigravity-1');
  assert.equal(group.hostKind, 'antigravity');
  assert.equal(group.title, '拼好饭工作台 1:N 升级');
  assert.deepEqual(
    group.pipelines.map((p) => p.id),
    ['p-140', 'p-130', 'p-120', 'p-110'],
    '组内流水线必须按 updatedAt 降序（最新在前）',
  );
  assert.equal(group.latestUpdatedAt, '2026-12-20T10:00:00.000Z');
  assert.equal(group.runningCount, 2, 'runningCount 应累加显式 activeCount');
});

test('2. 不同主会话严格隔离为独立分组，运行中/最新主会话排前', () => {
  const groups = groupPipelinesBySession([
    pipelineFixture({
      id: 'ag-1',
      title: 'Antigravity 会话流水线',
      hostConversationId: 'conv-ag',
      hostConversationTitle: 'Antigravity 开发对话',
      hostKind: 'antigravity',
      status: 'completed',
      updatedAt: '2026-12-26T08:00:00.000Z',
    }),
    pipelineFixture({
      id: 'codex-1',
      title: 'Codex 会话流水线',
      hostConversationId: 'conv-codex',
      hostConversationTitle: 'Codex 迁移对话',
      hostKind: 'codex',
      status: 'active',
      updatedAt: '2026-12-27T09:00:00.000Z',
    }),
    pipelineFixture({
      id: 'standalone-1',
      title: '0-Token 直启任务',
      hostConversationId: undefined,
      hostConversationTitle: undefined,
      hostKind: '',
      status: 'completed',
      updatedAt: '2026-12-25T09:00:00.000Z',
    }),
  ]);

  assert.deepEqual(
    groups.map((g) => g.sessionKey),
    ['conv-codex', 'conv-ag', 'standalone'],
    '应按最新更新时间降序排列，standalone 单独成组',
  );

  const codex = groups.find((g) => g.sessionKey === 'conv-codex')!;
  const ag = groups.find((g) => g.sessionKey === 'conv-ag')!;
  const standalone = groups.find((g) => g.sessionKey === 'standalone')!;

  assert.deepEqual(codex.pipelines.map((p) => p.id), ['codex-1']);
  assert.equal(codex.runningCount, 1, 'status=active 且无 activeCount 时记为 1 条运行中');
  assert.equal(codex.hostKind, 'codex');
  assert.equal(codex.title, 'Codex 迁移对话');

  assert.deepEqual(ag.pipelines.map((p) => p.id), ['ag-1']);
  assert.equal(ag.runningCount, 0);
  assert.equal(ag.hostKind, 'antigravity');
  assert.equal(ag.title, 'Antigravity 开发对话');

  assert.deepEqual(standalone.pipelines.map((p) => p.id), ['standalone-1']);
  assert.equal(standalone.conversationId, undefined);
  assert.equal(standalone.title, '主会话');
});

test('3. UUID 形状的 hostConversationTitle 优雅兜底为宿主名，不暴露冰冷 UUID', () => {
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  const groups = groupPipelinesBySession([
    pipelineFixture({
      id: 'p-uuid',
      hostConversationId: 'conv-uuid',
      hostConversationTitle: uuid,
      hostKind: 'codex',
      updatedAt: '2026-12-27T11:00:00.000Z',
    }),
    pipelineFixture({
      id: 'p-blank',
      hostConversationId: 'conv-blank',
      hostConversationTitle: '   ',
      hostKind: 'antigravity',
      updatedAt: '2026-12-27T10:00:00.000Z',
    }),
  ]);

  for (const group of groups) {
    assert.ok(!group.title.includes(uuid), '分组标题绝不能直接露出 UUID');
  }
  assert.equal(
    groups.find((g) => g.sessionKey === 'conv-uuid')!.title,
    'Codex 主会话',
  );
  assert.equal(
    groups.find((g) => g.sessionKey === 'conv-blank')!.title,
    'Antigravity 主会话',
  );

  assert.equal(
    formatSessionGroupTitle({
      hostConversationTitle: uuid,
      hostKind: 'antigravity',
    }),
    'Antigravity 主会话',
  );
  assert.equal(
    formatSessionGroupTitle({
      hostConversationTitle: '真实主会话标题',
      hostKind: 'codex',
    }),
    '真实主会话标题',
  );
  assert.equal(sessionHostShortLabel('codex'), 'Codex');
  assert.equal(sessionHostShortLabel('antigravity'), 'Antigravity');
  assert.equal(sessionHostShortLabel(''), '');
});

test('4. formatShortSessionId 截取 UUID 前 8 位、空值返回 undefined；兜底标题去重不误伤真实名称', () => {
  const uuid = '4c9902fb-9a1e-4a7d-8c2f-1b2c3d4e5f60';
  assert.equal(formatShortSessionId(uuid), '4c9902fb');
  assert.equal(formatShortSessionId('123e4567-e89b-12d3-a456-426614174000'), '123e4567');
  assert.equal(formatShortSessionId('  conv-antigravity-123  '), 'conv-ant');
  assert.equal(formatShortSessionId(''), undefined);
  assert.equal(formatShortSessionId('   '), undefined);
  assert.equal(formatShortSessionId(undefined), undefined);

  assert.equal(stripRedundantHostSessionPrefix('Codex 主会话', 'codex'), '主会话');
  assert.equal(
    stripRedundantHostSessionPrefix('Antigravity 主会话', 'antigravity'),
    '主会话',
  );
  assert.equal(
    stripRedundantHostSessionPrefix('Codex 迁移对话', 'codex'),
    'Codex 迁移对话',
    '真实对话名称（即使以宿主名开头）也不得被裁掉',
  );
  assert.equal(stripRedundantHostSessionPrefix('主会话'), '主会话');
});

test('5. groupPipelinesBySession 主会话与组内流水线均严格按最新时间倒序（乱序输入）', () => {
  const groups = groupPipelinesBySession([
    pipelineFixture({
      id: 'old-conv-p1',
      hostConversationId: 'conv-old',
      hostConversationTitle: '较早主会话',
      hostKind: 'codex',
      updatedAt: '2026-12-20T10:00:00.000Z',
    }),
    pipelineFixture({
      id: 'new-conv-p1',
      hostConversationId: 'conv-new',
      hostConversationTitle: '最新主会话',
      hostKind: 'antigravity',
      updatedAt: '2026-12-27T12:00:00.000Z',
    }),
    pipelineFixture({
      id: 'mid-conv-p1',
      hostConversationId: 'conv-mid',
      hostConversationTitle: '中间主会话',
      hostKind: 'codex',
      updatedAt: '2026-12-25T10:00:00.000Z',
    }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.sessionKey),
    ['conv-new', 'conv-mid', 'conv-old'],
    '主会话必须严格按 latestUpdatedAt 倒序（最新在最上面）',
  );

  const multi = groupPipelinesBySession([
    pipelineFixture({
      id: 'm-1',
      updatedAt: '2026-12-21T10:00:00.000Z',
    }),
    pipelineFixture({
      id: 'm-3',
      updatedAt: '2026-12-28T10:00:00.000Z',
    }),
    pipelineFixture({
      id: 'm-2',
      updatedAt: '2026-12-25T10:00:00.000Z',
    }),
  ]);
  assert.deepEqual(
    multi[0]!.pipelines.map((p) => p.id),
    ['m-3', 'm-2', 'm-1'],
    '同一主会话内流水线必须严格按 updatedAt 倒序（最新在最上面）',
  );
  assert.equal(multi[0]!.latestUpdatedAt, '2026-12-28T10:00:00.000Z');
});

test('6. 按 Harness 分类聚合：仅渲染实际有分组的分类，并可精准过滤主会话', () => {
  const groups = groupPipelinesBySession([
    pipelineFixture({
      id: 'ag-1',
      hostConversationId: 'conv-ag-1',
      hostConversationTitle: 'Antigravity 会话 A',
      hostKind: 'antigravity',
      updatedAt: '2026-12-27T09:00:00.000Z',
    }),
    pipelineFixture({
      id: 'ag-2',
      hostConversationId: 'conv-ag-2',
      hostConversationTitle: 'Antigravity 会话 B',
      hostKind: 'antigravity',
      updatedAt: '2026-12-26T09:00:00.000Z',
    }),
    pipelineFixture({
      id: 'codex-1',
      hostConversationId: 'conv-codex-1',
      hostConversationTitle: 'Codex 会话',
      hostKind: 'codex',
      updatedAt: '2026-12-27T08:00:00.000Z',
    }),
  ]);

  assert.equal(resolveHarnessCategory('antigravity'), 'antigravity');
  assert.equal(resolveHarnessCategory('Codex'), 'codex');
  assert.equal(resolveHarnessCategory('cursor'), 'other');
  assert.equal(resolveHarnessCategory(undefined), 'other');

  assert.deepEqual(
    buildHarnessCategoryFilters(groups),
    [
      { key: 'all', label: '全部', count: 3 },
      { key: 'antigravity', label: 'Antigravity', count: 2 },
      { key: 'codex', label: 'Codex', count: 1 },
    ],
    '仅渲染实际有分组的 Harness 分类（无「其他」分组时不渲染「其他」）',
  );

  assert.deepEqual(
    filterByHarnessCategory(groups, 'antigravity').map((g) => g.sessionKey),
    ['conv-ag-1', 'conv-ag-2'],
  );
  assert.deepEqual(
    filterByHarnessCategory(groups, 'codex').map((g) => g.sessionKey),
    ['conv-codex-1'],
  );
  assert.deepEqual(
    filterByHarnessCategory(groups, 'all').map((g) => g.sessionKey),
    groups.map((g) => g.sessionKey),
    '「全部」保持原有最新时间倒序',
  );

  const withOther = groupPipelinesBySession([
    ...groups.map((g) => ({
      id: g.pipelines[0]!.id,
      title: g.pipelines[0]!.title,
      status: 'completed',
      updatedAt: g.latestUpdatedAt,
      hostConversationId: g.conversationId,
      hostConversationTitle: g.title,
      hostKind: g.hostKind,
    })),
    pipelineFixture({
      id: 'standalone-1',
      hostConversationId: undefined,
      hostConversationTitle: undefined,
      hostKind: '',
      updatedAt: '2026-12-28T09:00:00.000Z',
    }),
  ]);
  assert.deepEqual(
    buildHarnessCategoryFilters(withOther).map((f) => `${f.label}(${f.count})`),
    ['全部(4)', 'Antigravity(2)', 'Codex(1)', '其他(1)'],
    '独立流水线归入「其他」分类且顺序固定',
  );
  assert.deepEqual(
    filterByHarnessCategory(withOther, 'other').map((g) => g.sessionKey),
    ['standalone'],
  );
});
