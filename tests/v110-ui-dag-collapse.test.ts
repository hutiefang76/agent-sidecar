import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BAND_HEADER_GAP,
  CANONICAL_EDGE_KINDS,
  CANONICAL_EDGE_META,
  CANONICAL_NODE_STATUSES,
  CANONICAL_STATUS_META,
  computeDagLayout,
  dedupeDisplaySubtitle,
  formatAgentDisplayName,
  formatAgentModelMeta,
  formatExternalHostLabel,
  groupRetryChains,
  isUuidLike,
  normalizeEdgeKind,
  normalizeNodeStatus,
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

/** v1.1.0 后端新增可选字段（测试侧本地镜像，兼容 src 类型尚未同步时也能编译） */
type ExtDagNode = DagNode & {
  displayName?: string;
  harness?: string;
  actualModel?: string;
  rootAgentId?: string;
  allowHumanChat?: boolean;
  humanChatDisabledReason?: string;
  isInternalBoss?: boolean;
};

function node(
  id: string,
  kind: DagNodeKind,
  extra: Record<string, unknown> = {},
): ExtDagNode {
  return {
    id,
    kind,
    title: id,
    status: 'completed',
    ...extra,
  } as ExtDagNode;
}

function edge(
  from: string,
  to: string,
  kind: DagEdgeKind = 'dispatch',
  label: string = kind,
  emphasis?: DagEdge['emphasis'],
): DagEdge {
  return {
    id: `e:${from}->${to}:${kind}`,
    from,
    to,
    kind,
    label,
    ...(emphasis ? { emphasis } : {}),
  };
}

function graph(nodes: ExtDagNode[], edges: DagEdge[]): PipelineGraph {
  return {
    pipelineId: 'pf-v110-test',
    nodes: nodes as DagNode[],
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

function assertBezierEdges(layout: DagLayoutResult): void {
  for (const e of layout.edges) {
    assert.match(e.path, /^M .+ C .+, .+, .+$/, `边 ${e.id} 应为三次贝塞尔路径`);
    assert.ok(Number.isFinite(e.labelX) && Number.isFinite(e.labelY));
    assert.ok(e.markerEnd.startsWith('url(#dag-arrow-'));
    assert.ok(e.label.length > 0, `边 ${e.id} 应有语义标签`);
  }
}

/** 构造三层 + 同链 3 次重试的典型图：host → boss → [ag-r1(failed) → ag-r2(failed) → ag-r3(completed)] */
function retryChainGraph(): PipelineGraph {
  const host = node('host:external', 'external_host', {
    title: '外部主 AI（Codex）',
    harness: 'Codex CLI',
    actualModel: 'gpt-5.3-codex',
  });
  const boss = node('boss:internal', 'internal_boss', {
    title: '项目经理-Max',
    subtitle: '内部主 Agent（项目经理）',
  });
  const r1 = node('ag-r1', 'agent', {
    title: '程序员-Alex',
    status: 'failed',
    phase: 'implement',
    attempt: 1,
    rootAgentId: 'ag-r1',
    harness: 'Reasonix',
    actualModel: 'deepseek-flash-1214',
  });
  const r2 = node('ag-r2', 'agent', {
    title: '程序员-Alex',
    status: 'failed',
    phase: 'implement',
    attempt: 2,
    rootAgentId: 'ag-r1',
    harness: 'Reasonix',
    actualModel: 'deepseek-flash-1214',
  });
  const r3 = node('ag-r3', 'agent', {
    title: '程序员-Alex',
    status: 'completed',
    phase: 'implement',
    attempt: 3,
    rootAgentId: 'ag-r1',
    harness: 'Reasonix',
    actualModel: 'deepseek-flash-1214',
  });
  return graph(
    [host, boss, r1, r2, r3],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
      edge('boss:internal', 'ag-r1', 'dispatch', '派发'),
      edge('ag-r1', 'ag-r2', 'retry', '自动重试 (2/3)', 'retry'),
      edge('ag-r2', 'ag-r3', 'retry', '自动重试 (3/3)', 'retry'),
    ],
  );
}

/* ------------------ 测试 1：默认折叠同链重试 ------------------ */

test('1. computeDagLayout 默认折叠同链重试：只放置最新代表节点并携带准确链摘要，无节点重叠', () => {
  const g = retryChainGraph();

  // 纯函数分组结果：同链 3 个 agent 节点聚合为一条链
  const chains = groupRetryChains(g);
  assert.equal(chains.length, 1);
  assert.equal(chains[0]!.rootId, 'ag-r1');
  assert.equal(chains[0]!.representativeId, 'ag-r3');
  assert.deepEqual(
    chains[0]!.members.map((m) => m.id),
    ['ag-r1', 'ag-r2', 'ag-r3'],
  );

  const layout = computeDagLayout(g);
  const ids = layout.nodes.map((n) => n.id);
  assert.ok(ids.includes('ag-r3'), '折叠态应保留最新代表节点 ag-r3');
  assert.ok(!ids.includes('ag-r1'), '折叠态不应单独放置 ag-r1');
  assert.ok(!ids.includes('ag-r2'), '折叠态不应单独放置 ag-r2');
  assert.equal(layout.nodes.length, 3, 'host + boss + 折叠代表节点共 3 个布局节点');

  const rep = layout.nodeById['ag-r3']!;
  assert.ok(rep.retryChain, '代表节点应携带 retryChain 摘要');
  assert.equal(rep.retryChain!.rootId, 'ag-r1');
  assert.equal(rep.retryChain!.count, 3);
  assert.equal(rep.retryChain!.failedCount, 2);
  assert.equal(rep.retryChain!.completedCount, 1);
  assert.equal(rep.retryChain!.runningCount, 0);
  assert.equal(rep.retryChain!.pausedCount, 0);
  assert.equal(rep.retryChain!.latestStatus, 'completed');
  assert.equal(rep.retryChain!.summaryText, '执行 3 次 · 2 失败 / 1 成功');
  assert.deepEqual(rep.retryChain!.memberIds, ['ag-r1', 'ag-r2', 'ag-r3']);
  assert.deepEqual(rep.retryChain!.attempts, [1, 2, 3]);
  assert.equal(rep.attempt, 3);
  assert.equal(rep.chainRootId, 'ag-r1');

  // 折叠后不应残留链内的自环/隐藏边
  for (const layoutEdge of layout.edges) {
    assert.notEqual(layoutEdge.from, layoutEdge.to);
    assert.ok(layout.nodeById[layoutEdge.from], '边起点必须存在于布局中');
    assert.ok(layout.nodeById[layoutEdge.to], '边终点必须存在于布局中');
  }
  assertNoOverlap(layout);
  assertBezierEdges(layout);

  // 另一个链摘要样例：2 失败 / 1 运行中
  const runningGraph = graph(
    [
      node('ag-x1', 'agent', { status: 'failed', attempt: 1, rootAgentId: 'ag-x1' }),
      node('ag-x2', 'agent', { status: 'failed', attempt: 2, rootAgentId: 'ag-x1' }),
      node('ag-x3', 'agent', { status: 'running', attempt: 3, rootAgentId: 'ag-x1' }),
    ],
    [
      edge('ag-x1', 'ag-x2', 'retry', '自动重试 (2/3)', 'retry'),
      edge('ag-x2', 'ag-x3', 'retry', '自动重试 (3/3)', 'retry'),
    ],
  );
  const runningLayout = computeDagLayout(runningGraph);
  assert.equal(runningLayout.nodes.length, 1);
  assert.equal(
    runningLayout.nodes[0]!.retryChain?.summaryText,
    '执行 3 次 · 2 失败 / 1 运行中',
  );
  assert.equal(runningLayout.nodes[0]!.retryChain?.runningCount, 1);
  assertNoOverlap(runningLayout);
});

/* ------------------ 测试 2：传入 expandedChains 后原地横向展开一排 ------------------ */

test('2. computeDagLayout 传入 expandedChains 后同层横向展开一排：x 递增、y 相同、顺序正确、无重叠且含链内箭头边', () => {
  const g = retryChainGraph();

  const layout = computeDagLayout(g, { expandedChains: new Set(['ag-r1']) });
  assert.deepEqual(layout.expandedChains, ['ag-r1']);
  assert.equal(layout.nodes.length, 5, '展开后 host + boss + 3 次尝试全部放置');

  const r1 = layout.nodeById['ag-r1']!;
  const r2 = layout.nodeById['ag-r2']!;
  const r3 = layout.nodeById['ag-r3']!;
  assert.ok(r1 && r2 && r3, '展开后三次尝试节点都应存在');

  // 同一层横向一排
  assert.equal(r1.layer, r2.layer);
  assert.equal(r2.layer, r3.layer);
  assert.equal(r1.y, r2.y);
  assert.equal(r2.y, r3.y);
  assert.ok(r1.x < r2.x && r2.x < r3.x, '展开顺序应为第 1 次 → 第 2 次 → 第 3 次（x 递增）');
  assert.ok(r2.x - r1.x >= layout.nodeWidth, '相邻尝试节点不得重叠');
  assert.ok(r3.x - r2.x >= layout.nodeWidth, '相邻尝试节点不得重叠');

  // 位置顺序与 attempt 升序一致
  const ordered = [r1, r2, r3].sort((a, b) => a.x - b.x);
  assert.deepEqual(
    ordered.map((n) => n.attempt),
    [1, 2, 3],
  );
  assert.equal(r1.chainRootId, 'ag-r1');
  assert.equal(r2.chainRootId, 'ag-r1');
  assert.equal(r3.chainRootId, 'ag-r1');
  // 展开态不再把整条链折叠到代表节点上
  assert.equal(r3.retryChain, undefined);

  // 分层：host 0 < boss 1 < 展开链层（agent 层 >= 2）
  assert.ok(r1.layer >= 2);
  assert.ok(
    layout.nodeById['host:external']!.y < layout.nodeById['boss:internal']!.y,
  );
  assert.ok(layout.nodeById['boss:internal']!.y < r1.y);

  // 链内横向箭头边：原始 graph 里已存在 ag-r1→ag-r2 / ag-r2→ag-r3，应被保留并正确重定向
  const chainEdges = layout.edges.filter(
    (e) =>
      (e.from === 'ag-r1' && e.to === 'ag-r2') ||
      (e.from === 'ag-r2' && e.to === 'ag-r3'),
  );
  assert.equal(chainEdges.length, 2, '展开态应包含相邻尝试之间的链内箭头边');
  for (const ce of chainEdges) {
    assert.equal(ce.emphasis, 'retry');
    assert.match(ce.path, /^M .+ C /);
    assert.ok(ce.label.length > 0);
  }
  assertNoOverlap(layout);
  assertBezierEdges(layout);

  // 即使原始图没有声明链内边（仅 rootAgentId + attempt），展开态也应自动补齐链内横向箭头边
  const noChainEdgeGraph = graph(
    [
      node('host:external', 'external_host'),
      node('boss:internal', 'internal_boss'),
      node('ag-p1', 'agent', { status: 'failed', attempt: 1, rootAgentId: 'ag-p1' }),
      node('ag-p2', 'agent', { status: 'failed', attempt: 2, rootAgentId: 'ag-p1' }),
      node('ag-p3', 'agent', { status: 'completed', attempt: 3, rootAgentId: 'ag-p1' }),
    ],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发'),
      edge('boss:internal', 'ag-p1', 'dispatch', '派发'),
    ],
  );
  const autoEdgeLayout = computeDagLayout(noChainEdgeGraph, {
    expandedChains: new Set(['ag-p1']),
  });
  const autoEdges = autoEdgeLayout.edges.filter(
    (e) =>
      (e.from === 'ag-p1' && e.to === 'ag-p2') ||
      (e.from === 'ag-p2' && e.to === 'ag-p3'),
  );
  assert.equal(autoEdges.length, 2, '展开态应自动补齐链内横向箭头边');
  assert.ok(autoEdges.every((e) => e.label.includes('第') && e.label.includes('次')));
  assertNoOverlap(autoEdgeLayout);
  assertBezierEdges(autoEdgeLayout);
});

/* ------------------ 测试 3：三层架构强制分层 ------------------ */

test('3. 三层架构强制分层：external_host y < internal_boss y < agent y，并产出三层分组带', () => {
  const g = graph(
    [
      node('host:external', 'external_host', { title: '外部主 AI（Antigravity）' }),
      node('boss:internal', 'internal_boss', { title: '项目经理-Max' }),
      node('ag-1', 'agent', { title: '程序员-Alex', phase: 'implement' }),
      node('gate:1', 'gate', { title: 'npm test', status: 'completed' }),
    ],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
      edge('boss:internal', 'ag-1', 'dispatch', '派发'),
      edge('ag-1', 'gate:1', 'gate', '进入 0-Token 门禁'),
    ],
  );

  const layout = computeDagLayout(g);
  const host = layout.nodeById['host:external']!;
  const boss = layout.nodeById['boss:internal']!;
  const agent = layout.nodeById['ag-1']!;

  assert.equal(host.layer, 0, 'external_host 固定第 0 层');
  assert.equal(boss.layer, 1, 'internal_boss 固定第 1 层');
  assert.ok(agent.layer >= 2, '子 Agent 位于第 2+ 执行层');
  assert.ok(host.y < boss.y, 'external_host y 必须小于 internal_boss y');
  assert.ok(boss.y < agent.y, 'internal_boss y 必须小于 agent y');

  // 三层分组带标签清晰
  assert.deepEqual(
    layout.bands.map((b) => b.label),
    ['外部层', '内部主控', '执行与门禁'],
  );
  const execBand = layout.bands.find((b) => b.key === 'execution')!;
  assert.ok(execBand.layerFrom >= 2, '执行与门禁带应从第 2 层起覆盖子 Agent 与门禁节点');
  assert.ok(execBand.height > 0);
  // 分组带与层坐标一致（不重叠、按层递增）
  assert.ok(layout.bands[0]!.y < layout.bands[1]!.y);
  assert.ok(layout.bands[1]!.y < execBand.y);
  // v1.2.0：每个分组带顶部预留 BAND_HEADER_GAP 标题带高度，标签绝不被节点卡片遮挡
  for (const band of layout.bands) {
    const bandNodeYs = layout.nodes
      .filter((n) => n.layer >= band.layerFrom && n.layer <= band.layerTo)
      .map((n) => n.y);
    assert.ok(bandNodeYs.length > 0, `band ${band.key} 内应有节点`);
    assert.ok(
      band.y + BAND_HEADER_GAP <= Math.min(...bandNodeYs),
      `band ${band.key} 顶部应预留 ${BAND_HEADER_GAP}px 标题带`,
    );
  }

  assertNoOverlap(layout);
  assertBezierEdges(layout);
});

/* ------------------ 测试 4：拟人化命名、真实模型元信息与 UUID 识别 ------------------ */

test('4. formatAgentDisplayName / formatAgentModelMeta 原样直出真实模型名 / isUuidLike 识别冰冷 UUID', () => {
  // isUuidLike
  assert.equal(isUuidLike('3f2a8c9e-1b2d-4c5e-8f9a-0b1c2d3e4f5a'), true);
  assert.equal(isUuidLike(' 3F2A8C9E-1B2D-4C5E-8F9A-0B1C2D3E4F5A '), true);
  assert.equal(isUuidLike('项目经理-Max'), false);
  assert.equal(isUuidLike('ag-r1'), false);
  assert.equal(isUuidLike(''), false);
  assert.equal(isUuidLike(undefined), false);

  // formatAgentDisplayName：优先 displayName
  assert.equal(
    formatAgentDisplayName({ displayName: '审核员-Luna', id: 'ag-1' }),
    '审核员-Luna',
  );
  // 内部主 Agent 正式称呼
  assert.equal(
    formatAgentDisplayName({ isInternalBoss: true, id: 'boss:internal' }),
    '项目经理-Max',
  );
  assert.equal(
    formatAgentDisplayName({ roleLabel: '内部主 Agent', archetype: 'manager', id: 'b1' }),
    '项目经理-Max',
  );
  // 老数据缺失 displayName：基于 roleLabel / archetype / id 做确定性兜底
  const fallbackA = formatAgentDisplayName({
    roleLabel: '程序员',
    archetype: 'executor',
    id: 'ag-1',
  });
  const fallbackB = formatAgentDisplayName({
    roleLabel: '程序员',
    archetype: 'executor',
    id: 'ag-1',
  });
  assert.equal(fallbackA, fallbackB, '同名同 ID 兜底必须确定性一致');
  assert.match(fallbackA, /^程序员-[A-Za-z]+$/);
  assert.ok(!fallbackA.includes('…'), '兜底拟人名不得被省略号截断');

  const reviewer = formatAgentDisplayName({
    archetype: 'reviewer',
    id: 'ag-review-9',
  });
  assert.match(reviewer, /^审核员-[A-Za-z]+$/);

  // displayName 为冰冷 UUID 时忽略并走拟人化兜底
  const uuidDisplay = formatAgentDisplayName({
    displayName: '3f2a8c9e-1b2d-4c5e-8f9a-0b1c2d3e4f5a',
    roleLabel: '审核员',
    archetype: 'reviewer',
    id: 'ag-9',
  });
  assert.ok(!isUuidLike(uuidDisplay));
  assert.match(uuidDisplay, /^审核员-[A-Za-z]+$/);

  // formatAgentModelMeta：Harness · 真实模型原名，原样直出不翻译不截断
  assert.equal(
    formatAgentModelMeta({
      harness: 'Reasonix',
      actualModel: 'deepseek-flash-1214',
    }),
    'Reasonix · deepseek-flash-1214',
  );
  assert.equal(
    formatAgentModelMeta({
      harness: 'Codex CLI',
      actualModel: 'gpt-5.3-codex',
    }),
    'Codex CLI · gpt-5.3-codex',
  );
  assert.equal(
    formatAgentModelMeta({
      adapter: 'reasonix',
      model: 'deepseek-flash-1214',
    }),
    'Reasonix · deepseek-flash-1214',
  );
  // actualModel 优先于 model，且不改写模型名
  const meta = formatAgentModelMeta({
    harness: 'Codex CLI',
    actualModel: 'gpt-5.3-codex',
    model: 'codex-placeholder',
  });
  assert.equal(meta, 'Codex CLI · gpt-5.3-codex');
  assert.ok(!meta.includes('placeholder'));
  assert.equal(
    formatAgentModelMeta({ model: 'deepseek-flash-1214' }),
    'deepseek-flash-1214',
  );
  assert.equal(formatAgentModelMeta({}), '—');
  assert.equal(formatAgentModelMeta(undefined), '—');

  // 外部主会话名称：UUID 形状友好显示，绝不展示冰冷 UUID
  const uuidHost = formatExternalHostLabel({
    label: '3f2a8c9e-1b2d-4c5e-8f9a-0b1c2d3e4f5a',
    hostKind: 'antigravity',
  });
  assert.equal(uuidHost.hostKindName, 'Antigravity');
  assert.equal(uuidHost.sessionName, 'Antigravity 主会话');
  const namedHost = formatExternalHostLabel({
    label: '修复登录态同步',
    hostKind: 'codex',
  });
  assert.equal(namedHost.hostKindName, 'Codex');
  assert.equal(namedHost.sessionName, '修复登录态同步');
});

/* ------------------ 测试 5：老数据 attempt>=2 无 rootAgentId 时沿父边回溯成链 ------------------ */

test('5. 老数据缺少 rootAgentId 时，attempt >= 2 的 agent 沿父边回溯归入同一重试链并默认折叠', () => {
  const g = graph(
    [
      node('host:external', 'external_host'),
      node('ag-old-1', 'agent', { status: 'failed', attempt: 1, phase: 'implement' }),
      node('ag-old-2', 'agent', { status: 'completed', attempt: 2, phase: 'implement' }),
    ],
    [
      edge('host:external', 'ag-old-1', 'dispatch', '派发'),
      edge('ag-old-1', 'ag-old-2', 'resume', '步数上限 · 自动续跑 (2/3)', 'retry'),
    ],
  );

  const chains = groupRetryChains(g);
  assert.equal(chains.length, 1, '应沿父边回溯聚合为一条重试链');
  assert.equal(chains[0]!.rootId, 'ag-old-1');
  assert.equal(chains[0]!.representativeId, 'ag-old-2');

  const folded = computeDagLayout(g);
  assert.ok(!folded.nodeById['ag-old-1'], '默认折叠隐藏第 1 次尝试');
  const rep = folded.nodeById['ag-old-2']!;
  assert.ok(rep.retryChain);
  assert.equal(rep.retryChain!.count, 2);
  assert.equal(rep.retryChain!.summaryText, '执行 2 次 · 1 失败 / 1 成功');
  assertNoOverlap(folded);

  const expanded = computeDagLayout(g, {
    expandedChains: new Set(['ag-old-1']),
  });
  const e1 = expanded.nodeById['ag-old-1']!;
  const e2 = expanded.nodeById['ag-old-2']!;
  assert.equal(e1.y, e2.y, '展开后两次尝试位于同一层');
  assert.ok(e1.x < e2.x, '展开后按 attempt 升序从左到右排列');
  assertNoOverlap(expanded);
  assertBezierEdges(expanded);
});

/* ------------------ 测试 6：唯一 6 态节点状态枚举 ------------------ */

test('6. normalizeNodeStatus 映射到唯一 6 态，CANONICAL_STATUS_META 仅 6 个固定词', () => {
  assert.deepEqual(
    [...CANONICAL_NODE_STATUSES],
    ['pending', 'running', 'paused', 'completed', 'failed', 'waiting_host'],
  );
  assert.deepEqual(
    CANONICAL_NODE_STATUSES.map((s) => CANONICAL_STATUS_META[s].label),
    ['未开始', '执行中', '已暂停', '执行结束', '执行失败', '待主控处理'],
  );
  assert.equal(
    new Set(CANONICAL_NODE_STATUSES.map((s) => CANONICAL_STATUS_META[s].label))
      .size,
    6,
    '6 个状态标签必须唯一固定',
  );
  const aliases: Array<[string | null | undefined, string]> = [
    ['queued', 'pending'],
    ['idle', 'pending'],
    ['ready', 'pending'],
    ['active', 'running'],
    ['working', 'running'],
    ['aborted', 'paused'],
    ['cancelled', 'paused'],
    ['interrupted', 'paused'],
    ['done', 'completed'],
    ['passed', 'completed'],
    ['pass', 'completed'],
    ['success', 'completed'],
    ['error', 'failed'],
    ['fail', 'failed'],
    ['timeout', 'failed'],
    ['needs_host_review', 'waiting_host'],
    ['needs_action', 'pending'],
  ];
  for (const [raw, expected] of aliases) {
    assert.equal(
      normalizeNodeStatus(raw),
      expected,
      `normalizeNodeStatus(${String(raw)}) 应映射为 ${expected}`,
    );
  }
  for (const canonical of CANONICAL_NODE_STATUSES) {
    assert.equal(normalizeNodeStatus(canonical), canonical);
  }
  assert.equal(normalizeNodeStatus(''), 'pending');
  assert.equal(normalizeNodeStatus(undefined), 'pending');
  assert.equal(normalizeNodeStatus(null), 'pending');
});

/* ------------------ 测试 7：唯一 8 语义连线枚举 ------------------ */

test('7. normalizeEdgeKind 将旧值与中文标签全部归一化到唯一 8 枚举且标签唯一', () => {
  assert.deepEqual(
    [...CANONICAL_EDGE_KINDS],
    [
      'assign',
      'race',
      'handoff',
      'review',
      'retry',
      'rework',
      'report',
      'delegate',
    ],
  );
  assert.deepEqual(
    CANONICAL_EDGE_KINDS.map((k) => CANONICAL_EDGE_META[k].label),
    ['分工', '赛马', '交接', '审核', '重试', '打回', '汇报', '委派'],
  );
  assert.equal(
    new Set(CANONICAL_EDGE_KINDS.map((k) => CANONICAL_EDGE_META[k].label)).size,
    8,
    '8 种连线标签必须唯一',
  );
  const cases: Array<[string, string]> = [
    ['spawn', 'assign'],
    ['派发', 'assign'],
    ['dispatch', 'assign'],
    ['parallel', 'assign'],
    ['并行执行', 'assign'],
    ['next_phase', 'handoff'],
    ['下一阶段派发', 'handoff'],
    ['retry', 'retry'],
    ['resume', 'retry'],
    ['review', 'review'],
    ['review_pass', 'review'],
    ['review_reject', 'rework'],
    ['gate_fail', 'rework'],
    ['report_boss', 'report'],
    ['report_host', 'report'],
    ['finish', 'report'],
    ['delegate', 'delegate'],
    ['delegation', 'delegate'],
    ['委派', 'delegate'],
  ];
  for (const [raw, expected] of cases) {
    const normalized = normalizeEdgeKind(raw);
    assert.ok(
      CANONICAL_EDGE_KINDS.includes(normalized),
      `normalizeEdgeKind(${raw}) 必须落在唯一 8 枚举中`,
    );
    assert.equal(normalized, expected, `normalizeEdgeKind(${raw})`);
  }
  assert.equal(normalizeEdgeKind('parallel', '赛马'), 'race');
  assert.equal(normalizeEdgeKind('赛马'), 'race');
  assert.equal(normalizeEdgeKind('legacy-unknown', '并行执行'), 'assign');
  assert.equal(normalizeEdgeKind('', '下一阶段派发'), 'handoff');
  assert.equal(normalizeEdgeKind(null, '独立审核'), 'review');
  assert.equal(normalizeEdgeKind(undefined, '汇报主 AI'), 'report');
  assert.equal(normalizeEdgeKind('legacy-edge', '委派外部主任务'), 'delegate');

  // delegate（委派）元数据：外部主 → 内部主 Agent 实线委派边，绝不与「分工」混淆
  assert.equal(
    CANONICAL_EDGE_META.delegate.description,
    '外部主将任务委托给内部主 Agent 统筹调度',
  );
  assert.equal(CANONICAL_EDGE_META.delegate.dashed, false);
  assert.equal(CANONICAL_EDGE_META.delegate.colorRole, 'delegate');
  const delegateLayout = computeDagLayout(
    graph(
      [
        node('host:external', 'external_host'),
        node('boss:internal', 'internal_boss'),
      ],
      [
        {
          ...edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
          canonicalKind: 'delegate',
        },
      ],
    ),
  );
  const delegateEdge = delegateLayout.edges[0]!;
  assert.equal(delegateEdge.canonicalKind, 'delegate');
  assert.equal(delegateEdge.label, '委派');
  assert.equal(delegateEdge.markerEnd, 'url(#dag-arrow-delegate)');
});

/* ------------------ 测试 8：赛马组包围盒 + 专属审核竖直列对齐 ------------------ */

function raceAndReviewGraph(): PipelineGraph {
  return graph(
    [
      node('host:external', 'external_host', { title: '外部主 AI（Antigravity）' }),
      node('boss:internal', 'internal_boss', { title: '项目经理-Max' }),
      node('ex-1', 'agent', {
        title: '程序员-Alex',
        phase: 'implement',
        attempt: 1,
        taskGroup: 'race-alpha',
      }),
      node('ex-2', 'agent', {
        title: '程序员-Luna',
        phase: 'implement',
        attempt: 1,
        taskGroup: 'race-alpha',
      }),
      node('ex-3', 'agent', {
        title: '程序员-Nova',
        phase: 'implement',
        attempt: 1,
      }),
      node('rv-1', 'agent', { title: '审核员-Iris', phase: 'review', attempt: 1 }),
      node('rv-2', 'agent', { title: '审核员-Kai', phase: 'review', attempt: 1 }),
      node('rv-3', 'agent', { title: '审核员-Mia', phase: 'review', attempt: 1 }),
    ],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
      edge('boss:internal', 'ex-1', 'parallel', '赛马'),
      edge('boss:internal', 'ex-2', 'parallel', '赛马'),
      edge('boss:internal', 'ex-3', 'dispatch', '派发'),
      edge('ex-1', 'rv-1', 'review', '进入独立审核'),
      edge('ex-2', 'rv-2', 'review', '进入独立审核'),
      edge('ex-3', 'rv-3', 'review', '进入独立审核'),
    ],
  );
}

test('8. computeDagLayout 产出赛马组包围盒，且 review 专属审核节点 X 中心对齐对应执行者列', () => {
  const layout = computeDagLayout(raceAndReviewGraph());

  // 赛马对比组包围盒：>=2 个同 taskGroup 且关联 race 边
  assert.equal(layout.raceGroups.length, 1, '应产出 1 个赛马对比组包围盒');
  const raceGroup = layout.raceGroups[0]!;
  assert.equal(raceGroup.groupId, 'race-alpha');
  assert.deepEqual([...raceGroup.nodeIds].sort(), ['ex-1', 'ex-2']);
  const ex1 = layout.nodeById['ex-1']!;
  const ex2 = layout.nodeById['ex-2']!;
  assert.ok(ex1 && ex2);
  assert.ok(
    raceGroup.x <= Math.min(ex1.x, ex2.x) &&
      raceGroup.y <= Math.min(ex1.y, ex2.y),
    '赛马组包围盒左上角必须覆盖组内所有节点',
  );
  assert.ok(
    raceGroup.x + raceGroup.width >= Math.max(ex1.x + ex1.width, ex2.x + ex2.width) &&
      raceGroup.y + raceGroup.height >=
        Math.max(ex1.y + ex1.height, ex2.y + ex2.height),
    '赛马组包围盒右下角必须覆盖组内所有节点',
  );

  // 3 个执行者分别对应 3 个专属审核员：X 中心逐列竖直对齐
  for (const [execId, reviewId] of [
    ['ex-1', 'rv-1'],
    ['ex-2', 'rv-2'],
    ['ex-3', 'rv-3'],
  ] as const) {
    const execNode = layout.nodeById[execId]!;
    const reviewNode = layout.nodeById[reviewId]!;
    assert.ok(execNode && reviewNode);
    const execCenter = execNode.x + execNode.width / 2;
    const reviewCenter = reviewNode.x + reviewNode.width / 2;
    assert.ok(
      Math.abs(execCenter - reviewCenter) < 0.01,
      `${reviewId} 应与 ${execId} 竖直对齐（${reviewCenter} vs ${execCenter}）`,
    );
  }
  assertNoOverlap(layout);
  assertBezierEdges(layout);
});

/* ------------------ 测试 9：全部边标签/语义属于 CANONICAL_EDGE_META 固定集合 ------------------ */

test('9. computeDagLayout 全部边的 canonicalKind / label / emphasis 100% 读取 CANONICAL_EDGE_META', () => {
  const checkEdges = (layout: DagLayoutResult) => {
    assert.ok(layout.edges.length > 0, '应有边输出');
    for (const e of layout.edges) {
      assert.ok(
        CANONICAL_EDGE_KINDS.includes(e.canonicalKind),
        `边 ${e.id} 的 canonicalKind=${e.canonicalKind} 必须在唯一 8 枚举内`,
      );
      const meta = CANONICAL_EDGE_META[e.canonicalKind];
      assert.ok(
        e.label === meta.label || e.label.startsWith(meta.label),
        `边 ${e.id} 标签「${e.label}」必须属于固定集合「${meta.label}」词族`,
      );
      assert.equal(e.emphasis, meta.emphasis, `边 ${e.id} emphasis 必须来自 CANONICAL_EDGE_META`);
      assert.ok(e.markerEnd.startsWith('url(#dag-arrow-'));
    }
  };

  checkEdges(computeDagLayout(raceAndReviewGraph()));
  checkEdges(computeDagLayout(retryChainGraph()));

  // 展开态自动补齐的链内 retry 边也必须使用固定「重试」词族（保留 第 N 次 次数信息）
  const expanded = computeDagLayout(
    graph(
      [
        node('host:external', 'external_host'),
        node('ag-p1', 'agent', { status: 'failed', attempt: 1, rootAgentId: 'ag-p1' }),
        node('ag-p2', 'agent', { status: 'failed', attempt: 2, rootAgentId: 'ag-p1' }),
        node('ag-p3', 'agent', { status: 'completed', attempt: 3, rootAgentId: 'ag-p1' }),
      ],
      [edge('host:external', 'ag-p1', 'dispatch', '派发')],
    ),
    { expandedChains: new Set(['ag-p1']) },
  );
  checkEdges(expanded);
  const chainEdges = expanded.edges.filter((e) => e.canonicalKind === 'retry');
  assert.ok(chainEdges.length >= 2);
  for (const ce of chainEdges) {
    assert.ok(ce.label.startsWith(CANONICAL_EDGE_META.retry.label));
    assert.ok(ce.label.includes('第') && ce.label.includes('次'));
  }
});

/* ------------------ 测试 10：LR 模式专属审核节点水平行对齐且绝不与上游层重叠 ------------------ */

test('10. LR 模式下 plan + review 专属审核节点不重叠，Y 中心对齐且 X 坐标按层递增', () => {
  const g = graph(
    [
      node('host:external', 'external_host', { title: '外部主 AI（Codex）' }),
      node('boss:internal', 'internal_boss', { title: '项目经理-Max' }),
      node('ag-plan', 'agent', { title: '程序员-Alex', phase: 'plan' }),
      node('ag-review', 'agent', { title: '审核员-Luna', phase: 'review' }),
    ],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
      edge('boss:internal', 'ag-plan', 'dispatch', '派发'),
      edge('ag-plan', 'ag-review', 'review', '提交独立审核'),
    ],
  );

  const layout = computeDagLayout(g, { direction: 'LR' });
  const plan = layout.nodeById['ag-plan']!;
  const review = layout.nodeById['ag-review']!;
  assert.ok(plan && review, 'LR 模式下 ag-plan 与 ag-review 都应存在');
  assert.ok(
    !overlaps(plan, review),
    `LR 模式下 ag-plan 与 ag-review 不得重叠：${JSON.stringify({ plan, review })}`,
  );
  assert.ok(
    review.x > plan.x,
    `LR 模式审核节点 X 坐标必须按层递增，不得被改写到上游层（plan.x=${plan.x}, review.x=${review.x}）`,
  );
  assert.ok(review.layer > plan.layer, '审核节点应位于更深一层');
  const planCenterY = plan.y + plan.height / 2;
  const reviewCenterY = review.y + review.height / 2;
  assert.ok(
    Math.abs(planCenterY - reviewCenterY) < 0.01,
    `LR 模式审核节点应与执行者在同一水平行（Y 中心 ${reviewCenterY} vs ${planCenterY}）`,
  );
  assertNoOverlap(layout);
  assertBezierEdges(layout);
});

/* ------------------ 测试 11：卡片副标题严格去重（同一信息不重复出现 2 遍） ------------------ */

test('11. dedupeDisplaySubtitle 与已展示文本相同/被包含时返回空串，多段副标题仅剔除重复片段', () => {
  assert.equal(
    dedupeDisplaySubtitle('0 Token · 待激活', ['0 Token · 待激活']),
    '',
    '副标题与已展示文本完全相同时必须去掉',
  );
  assert.equal(
    dedupeDisplaySubtitle('0 Token · 待激活', [
      '内部主 Agent · 0 Token · 待激活',
    ]),
    '',
    '副标题已被已展示文本包含时必须去掉',
  );
  assert.equal(dedupeDisplaySubtitle('  ', ['内部主 Agent']), '');
  assert.equal(
    dedupeDisplaySubtitle('Reasonix · deepseek-flash · 状态=running', [
      'Reasonix · deepseek-flash',
    ]),
    '状态=running',
    '多段副标题仅剔除与 modelMeta 重复的片段',
  );
  assert.equal(
    dedupeDisplaySubtitle('外部主已委派 · 0 Token · 待激活', [
      '内部主 Agent',
      '0 Token · 待激活',
    ]),
    '外部主已委派',
  );
  assert.equal(
    dedupeDisplaySubtitle('独有副信息', ['内部主 Agent']),
    '独有副信息',
  );
});
