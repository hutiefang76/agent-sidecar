import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLI_BADGE_SEEN_TTL_MS,
  CLI_BADGE_SYNTHETIC_CANDIDATE_ID,
  PINHAOFAN_CLI_BADGE_SEEN_KEY,
  computeDagLayout,
  filterUnseenCliCandidateIds,
  groupGateChains,
  readCliBadgeSeenState,
  reduceTransitiveEdges,
  resolveCliBadgeReminder,
  writeCliBadgeSeenState,
  type CliBadgeSeenState,
  type DagLayoutNode,
  type DagLayoutResult,
} from '../ui/dag-layout.js';
import type {
  DagEdge,
  DagEdgeKind,
  DagNode,
  DagNodeKind,
  PipelineGraph,
} from '../src/shared/types.js';

/* ------------------ 测试辅助 ------------------ */

type NodeV140 = DagNode & {
  gateCommand?: string;
  gatePassed?: boolean;
};

function node(
  id: string,
  kind: DagNodeKind,
  extra: Partial<NodeV140> = {},
): NodeV140 {
  return {
    id,
    kind,
    title: id,
    status: 'completed',
    ...extra,
  };
}

function edge(
  from: string,
  to: string,
  kind: DagEdgeKind = 'dispatch',
  label: string = kind,
): DagEdge {
  return {
    id: `e:${from}->${to}:${kind}`,
    from,
    to,
    kind,
    label,
  };
}

function graph(nodes: NodeV140[], edges: DagEdge[]): PipelineGraph {
  return {
    pipelineId: 'pf-v140-reduction-focus',
    nodes: nodes as unknown as DagNode[],
    edges,
  };
}

function overlaps(a: DagLayoutNode, b: DagLayoutNode): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function assertNoOverlap(layout: DagLayoutResult): void {
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i]!;
      const b = layout.nodes[j]!;
      assert.ok(
        !overlaps(a, b),
        `节点 ${a.id} 与 ${b.id} 发生重叠：${JSON.stringify({ a, b })}`,
      );
    }
  }
}

/* ------------------ 测试 1：传递约简（Transitive Reduction） ------------------ */

test('1. reduceTransitiveEdges：Alex → Ryan → Gate 存在冗余直连 Alex → Gate 时精确约简，且保留 report / retry / rework 回边', () => {
  const original: DagEdge[] = [
    edge('alex', 'ryan', 'dispatch', '派发'),
    edge('ryan', 'gate', 'gate', '进入 0-Token 门禁'),
    edge('alex', 'gate', 'dispatch', '派发'),
  ];

  const reduced = reduceTransitiveEdges(original);
  assert.deepEqual(
    reduced.map((e) => `${e.from}->${e.to}`),
    ['alex->ryan', 'ryan->gate'],
    '应精确移除冗余直连边 Alex → Gate，保留 Alex → Ryan → Gate 链',
  );
  assert.ok(
    !reduced.some((e) => e.from === 'alex' && e.to === 'gate'),
    '冗余跨层斜线 Alex → Gate 必须被消除',
  );
  assert.equal(original.length, 3, '纯函数不得修改入参数组');

  // report / retry / rework 语义边即使存在替代路径也绝不被误删
  const protectedCases: Array<[DagEdgeKind, string]> = [
    ['report_host', '重试耗尽 · 汇报主 AI'],
    ['retry', '自动重试 (2/3)'],
    ['repair', '打回修复'],
  ];
  for (const [kind, label] of protectedCases) {
    const edges: DagEdge[] = [
      edge('alex', 'ryan', 'dispatch', '派发'),
      edge('ryan', 'gate', 'gate', '进入 0-Token 门禁'),
      edge('alex', 'gate', kind, label),
    ];
    const result = reduceTransitiveEdges(edges);
    assert.ok(
      result.some(
        (e) => e.from === 'alex' && e.to === 'gate' && e.kind === kind,
      ),
      `${kind}（${label}）边不得被传递约简误删`,
    );
    assert.ok(result.some((e) => e.from === 'alex' && e.to === 'ryan'));
    assert.ok(result.some((e) => e.from === 'ryan' && e.to === 'gate'));
  }

  // 环上的回边同样受保护不被误删（alex ⇄ ryan 形成环）
  const cyclic: DagEdge[] = [
    edge('alex', 'ryan', 'dispatch', '派发'),
    edge('ryan', 'alex', 'dispatch', '回边'),
  ];
  const reducedCyclic = reduceTransitiveEdges(cyclic);
  assert.equal(reducedCyclic.length, 2, '环上的边不得被传递约简误删');
});

/* ------------------ 测试 2：同名门禁默认折叠为 1 张代表卡 + 展开一排 ------------------ */

function gateChainGraph(): PipelineGraph {
  return graph(
    [
      node('alex', 'agent', { title: '程序员-Alex', phase: 'implement' }),
      node('ryan', 'agent', { title: '程序员-Ryan', phase: 'implement' }),
      // 故意乱序输入：最新一次 npm test 排在最前
      node('gate-test-3', 'gate', {
        title: 'npm test',
        gateCommand: 'npm test',
        gatePassed: true,
        createdAt: '2026-12-27T03:00:00.000Z',
      }),
      node('gate-test-1', 'gate', {
        title: '0-Token 门禁 · npm test',
        gateCommand: 'npm test',
        gatePassed: false,
        createdAt: '2026-12-27T01:00:00.000Z',
      }),
      node('gate-test-2', 'gate', {
        title: '单测门禁',
        gateCommand: 'npm  test',
        gatePassed: false,
        createdAt: '2026-12-27T02:00:00.000Z',
      }),
      node('gate-type-2', 'gate', {
        title: '0-Token 门禁 · npm run typecheck',
        gateCommand: 'npm run typecheck',
        gatePassed: true,
        createdAt: '2026-12-27T05:00:00.000Z',
      }),
      node('gate-type-1', 'gate', {
        title: 'typecheck',
        gateCommand: 'npm run typecheck',
        gatePassed: false,
        createdAt: '2026-12-27T04:00:00.000Z',
      }),
    ],
    [
      // 2 个 typecheck 门禁 × 2 个上游 = 4 条入边
      edge('alex', 'gate-type-1', 'gate', '进入 0-Token 门禁'),
      edge('alex', 'gate-type-2', 'gate', '进入 0-Token 门禁'),
      edge('ryan', 'gate-type-1', 'gate', '进入 0-Token 门禁'),
      edge('ryan', 'gate-type-2', 'gate', '进入 0-Token 门禁'),
      // 3 个 npm test 门禁 × 2 个上游 = 6 条入边
      edge('alex', 'gate-test-1', 'gate', '进入 0-Token 门禁'),
      edge('alex', 'gate-test-2', 'gate', '进入 0-Token 门禁'),
      edge('alex', 'gate-test-3', 'gate', '进入 0-Token 门禁'),
      edge('ryan', 'gate-test-1', 'gate', '进入 0-Token 门禁'),
      edge('ryan', 'gate-test-2', 'gate', '进入 0-Token 门禁'),
      edge('ryan', 'gate-test-3', 'gate', '进入 0-Token 门禁'),
    ],
  );
}

test('2. computeDagLayout 同名门禁默认折叠：2 个 typecheck + 3 个 npm test 收敛为 2 张代表门禁卡，入边去重', () => {
  const g = gateChainGraph();

  // 纯函数分组结果：按规范化命令 gateCommand 分组，取最新一次执行作代表
  const groups = groupGateChains(g);
  assert.equal(groups.length, 2, '应聚合出 2 个同名门禁组');
  const testGroup = groups.find((group) => group.groupKey === 'npm test')!;
  assert.ok(testGroup, '应存在 npm test 门禁组');
  assert.equal(testGroup.representativeId, 'gate-test-3', '代表取最新一次执行');
  assert.equal(testGroup.summary.count, 3);
  assert.equal(testGroup.summary.passedCount, 1);
  assert.equal(testGroup.summary.failedCount, 2);
  assert.equal(testGroup.summary.summaryText, '执行 3 次 · 2 失败 / 1 通过');
  assert.deepEqual(testGroup.summary.nodeIds, [
    'gate-test-1',
    'gate-test-2',
    'gate-test-3',
  ]);

  const typeGroup = groups.find(
    (group) => group.groupKey === 'npm run typecheck',
  )!;
  assert.ok(typeGroup, '应存在 npm run typecheck 门禁组');
  assert.equal(typeGroup.representativeId, 'gate-type-2');
  assert.equal(typeGroup.summary.count, 2);
  assert.equal(typeGroup.summary.passedCount, 1);
  assert.equal(typeGroup.summary.failedCount, 1);
  assert.equal(typeGroup.summary.summaryText, '执行 2 次 · 1 失败 / 1 通过');
  assert.deepEqual(typeGroup.summary.nodeIds, ['gate-type-1', 'gate-type-2']);

  // 布局默认折叠：每组仅保留 1 张代表卡，其余成员隐藏
  const layout = computeDagLayout(g);
  const ids = layout.nodes.map((n) => n.id);
  assert.ok(ids.includes('gate-test-3'), 'npm test 应保留最新代表卡 gate-test-3');
  assert.ok(ids.includes('gate-type-2'), 'typecheck 应保留最新代表卡 gate-type-2');
  assert.ok(!ids.includes('gate-test-1'));
  assert.ok(!ids.includes('gate-test-2'));
  assert.ok(!ids.includes('gate-type-1'));

  const testRep = layout.nodeById['gate-test-3']!;
  assert.ok(testRep.gateChain, '代表门禁卡必须携带 gateChain 摘要');
  assert.deepEqual(testRep.gateChain, {
    groupKey: 'npm test',
    count: 3,
    passedCount: 1,
    failedCount: 2,
    nodeIds: ['gate-test-1', 'gate-test-2', 'gate-test-3'],
    summaryText: '执行 3 次 · 2 失败 / 1 通过',
  });
  assert.equal(testRep.chainRootId, 'npm test');

  const typeRep = layout.nodeById['gate-type-2']!;
  assert.ok(typeRep.gateChain);
  assert.equal(typeRep.gateChain!.groupKey, 'npm run typecheck');
  assert.equal(typeRep.gateChain!.count, 2);
  assert.equal(typeRep.gateChain!.summaryText, '执行 2 次 · 1 失败 / 1 通过');

  // 入边收敛去重：6 条 npm test 入边 → 2 条（alex / ryan 各 1 条到代表卡）
  const testIncoming = layout.edges.filter((e) => e.to === 'gate-test-3');
  assert.equal(testIncoming.length, 2, 'npm test 入边应收敛去重为 2 条');
  assert.deepEqual(
    testIncoming.map((e) => e.from).sort(),
    ['alex', 'ryan'],
  );
  const typeIncoming = layout.edges.filter((e) => e.to === 'gate-type-2');
  assert.equal(typeIncoming.length, 2, 'typecheck 入边应收敛去重为 2 条');
  for (const hiddenId of [
    'gate-test-1',
    'gate-test-2',
    'gate-type-1',
  ]) {
    assert.ok(
      !layout.edges.some((e) => e.from === hiddenId || e.to === hiddenId),
      `隐藏门禁 ${hiddenId} 不应残留边`,
    );
  }
  assert.equal(layout.edges.length, 4, '2 组门禁收敛后仅剩 4 条极简入边');
  assertNoOverlap(layout);
});

test('2b. computeDagLayout 传入 expandedChains 后门禁组原地同层横向展开一排且无重叠，再点可收起', () => {
  const g = gateChainGraph();
  const expanded = computeDagLayout(g, {
    expandedChains: new Set(['npm test']),
  });

  const t1 = expanded.nodeById['gate-test-1']!;
  const t2 = expanded.nodeById['gate-test-2']!;
  const t3 = expanded.nodeById['gate-test-3']!;
  assert.ok(t1 && t2 && t3, '展开后 3 个 npm test 门禁节点全部放置');
  assert.equal(t1.layer, t2.layer);
  assert.equal(t2.layer, t3.layer);
  assert.equal(t1.y, t2.y, '展开组位于同一层同一水平线');
  assert.equal(t2.y, t3.y);
  assert.ok(
    t1.x < t2.x && t2.x < t3.x,
    '展开顺序按执行时间升序从左到右排列，无重叠',
  );
  assert.equal(t1.chainRootId, 'npm test');
  assert.equal(t3.chainRootId, 'npm test');
  assert.equal(t3.gateChain, undefined, '展开态不再折叠到代表卡上');

  // 仅展开 npm test，typecheck 组保持折叠
  assert.ok(expanded.nodeById['gate-type-2']);
  assert.ok(!expanded.nodeById['gate-type-1']);
  assert.ok(expanded.nodeById['gate-type-2']!.gateChain);
  assertNoOverlap(expanded);

  // 再次折叠（expandedChains 不含组 key）回到 1 张代表卡
  const collapsed = computeDagLayout(g, {
    expandedChains: new Set(['npm run typecheck']),
  });
  assert.ok(collapsed.nodeById['gate-test-3']);
  assert.ok(!collapsed.nodeById['gate-test-1']);
  assert.ok(collapsed.nodeById['gate-type-1']);
  assertNoOverlap(collapsed);
});

/* ------------------ 测试 3：总控徽标 7 天静默纯函数判定 ------------------ */

test('3. 总控 CLI 徽标 7 天静默：1 天内已看 → 0；超过 7 天 → 再次提醒；出现全新未见过 ID → 提醒', () => {
  assert.equal(PINHAOFAN_CLI_BADGE_SEEN_KEY, 'pinhaofan_cli_badge_seen_v1');
  assert.equal(CLI_BADGE_SEEN_TTL_MS, 7 * 24 * 60 * 60 * 1000);

  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const candidates = ['reasonix', 'codex', 'dsh'];
  const oneDayAgo = now - 24 * 60 * 60 * 1000;

  // 1) 已看过 1 天内且全部在 seenIds 内 → 0（完全不显示任何数字或红点）
  const seenRecently: CliBadgeSeenState = {
    seenAt: oneDayAgo,
    seenIds: [...candidates],
  };
  assert.equal(resolveCliBadgeReminder(candidates, seenRecently, now).count, 0);
  assert.deepEqual(filterUnseenCliCandidateIds(candidates, seenRecently, now), []);

  // 2) 超过 7 天 → 全部候选再次提醒
  const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
  const seenLongAgo: CliBadgeSeenState = {
    seenAt: eightDaysAgo,
    seenIds: [...candidates],
  };
  const reopened = resolveCliBadgeReminder(candidates, seenLongAgo, now);
  assert.equal(reopened.count, 3, '超过 7 天冷却期后必须再次提醒');
  assert.deepEqual(reopened.unreadIds, candidates);

  // 3) 出现全新未见过 ID → 仅提醒全新 ID
  const seenPartial: CliBadgeSeenState = {
    seenAt: oneDayAgo,
    seenIds: ['reasonix'],
  };
  const brandNew = resolveCliBadgeReminder(candidates, seenPartial, now);
  assert.equal(brandNew.count, 2, '出现全新未见过 ID 必须提醒');
  assert.deepEqual(brandNew.unreadIds, ['codex', 'dsh']);
  assert.deepEqual(
    filterUnseenCliCandidateIds(candidates, seenPartial, now),
    ['codex', 'dsh'],
  );

  // 从未看过 → 全部提醒
  assert.equal(resolveCliBadgeReminder(candidates, null, now).count, 3);
  // 正好到达 7 天边界 → 视为过期再次提醒
  const exactlySevenDays: CliBadgeSeenState = {
    seenAt: now - CLI_BADGE_SEEN_TTL_MS,
    seenIds: [...candidates],
  };
  assert.equal(resolveCliBadgeReminder(candidates, exactlySevenDays, now).count, 3);

  // 快照只有聚合数量（synthetic 占位 ID）时：7 天冷却期内静默
  assert.equal(
    resolveCliBadgeReminder(
      ['newly-discovered-cli'],
      seenPartial,
      now,
      CLI_BADGE_SEEN_TTL_MS,
      { synthetic: true },
    ).count,
    0,
  );

  // localStorage 共享 key 读写契约：{ seenAt, seenIds }
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  const written = writeCliBadgeSeenState(['reasonix', 'codex'], now, storage);
  assert.deepEqual(written, { seenAt: now, seenIds: ['reasonix', 'codex'] });
  const raw = store.get(PINHAOFAN_CLI_BADGE_SEEN_KEY);
  assert.ok(raw, '必须写入 pinhaofan_cli_badge_seen_v1');
  assert.deepEqual(JSON.parse(raw!), { seenAt: now, seenIds: ['reasonix', 'codex'] });
  assert.deepEqual(readCliBadgeSeenState(storage), written);

  // 回归断言（P1-1）：GlobalConsole 先写入真实候选 ID，App 点「⚙ 总控」再写入聚合占位 ID 时，
  // 合并写必须完整保留既有真实 seenIds，绝不覆盖冲掉，且 7 天冷却期内不得重新亮红点
  const sharedStore = new Map<string, string>();
  const sharedStorage = {
    getItem: (key: string) => sharedStore.get(key) ?? null,
    setItem: (key: string, value: string) => {
      sharedStore.set(key, value);
    },
  };
  const gcWrite = writeCliBadgeSeenState(['pi', 'opencode'], now, sharedStorage);
  assert.deepEqual(gcWrite, { seenAt: now, seenIds: ['pi', 'opencode'] });
  const appWrite = writeCliBadgeSeenState(
    [CLI_BADGE_SYNTHETIC_CANDIDATE_ID],
    now + 60_000,
    sharedStorage,
  );
  assert.equal(appWrite.seenAt, now + 60_000, '合并写需刷新最新 seenAt');
  assert.deepEqual(
    appWrite.seenIds,
    ['pi', 'opencode', CLI_BADGE_SYNTHETIC_CANDIDATE_ID],
    '合并写必须完整保留 GlobalConsole 先写入的真实候选 ID（pi / opencode）',
  );
  assert.deepEqual(
    readCliBadgeSeenState(sharedStorage),
    appWrite,
    '合并结果必须持久化到共享 key pinhaofan_cli_badge_seen_v1',
  );
  assert.equal(
    resolveCliBadgeReminder(
      ['pi', 'opencode'],
      readCliBadgeSeenState(sharedStorage),
      now + 60_000,
    ).count,
    0,
    '合并写后 7 天冷却期内真实候选不得重新亮红点',
  );
});
