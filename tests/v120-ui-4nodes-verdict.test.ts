import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BAND_HEADER_GAP,
  DAG_NODE_KINDS_V120,
  computeDagLayout,
  normalizeDagNodeKind,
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

/* ------------------ v1.2.0 固定 4 类节点 + 虚拟内部主中枢 + 结论/状态分离 测试辅助 ------------------ */

/** v1.2.0 后端新增可选字段本地镜像（兼容 src 类型尚未同步时也能编译） */
type NodeV120 = DagNode & {
  isVirtual?: boolean;
  reviewVerdict?: 'pass' | 'reject';
  gatePassed?: boolean;
  reportedTo?: 'internal_boss' | 'external_host';
};

function node(
  id: string,
  kind: DagNodeKind,
  extra: Partial<NodeV120> = {},
): NodeV120 {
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

function graph(nodes: NodeV120[], edges: DagEdge[]): PipelineGraph {
  return {
    pipelineId: 'pf-v120-four-nodes',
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

/** 典型固定 4 类节点图：external_host(0) → internal_boss(1, 虚拟) → agent(2+) → gate(2+) */
function fourKindGraph(): PipelineGraph {
  const host = node('host:external', 'external_host', {
    title: '外部主 AI（Codex）',
    status: 'completed',
  });
  const boss = node('boss:internal', 'internal_boss', {
    title: '内部主 Agent · 虚拟调度中枢（0 Token）',
    status: 'idle',
    isVirtual: true,
  });
  const exec = node('ag-1', 'agent', {
    title: '程序员-Alex',
    status: 'completed',
    phase: 'implement',
    reviewVerdict: 'pass',
  });
  const gate = node('gate:1', 'gate', {
    title: 'npm test',
    status: 'completed',
    gatePassed: true,
  });
  return graph(
    [host, boss, exec, gate],
    [
      edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
      edge('boss:internal', 'ag-1', 'dispatch', '派发'),
      edge('ag-1', 'gate:1', 'gate', '进入 0-Token 门禁'),
    ],
  );
}

/* ------------------ 测试 1：固定 4 类节点分层硬约束 ------------------ */

test('1. 固定 4 类节点布局：external_host=0、internal_boss=1、agent/gate 强制 >=2，三层 y 严格递增', () => {
  const layout = computeDagLayout(fourKindGraph());
  const host = layout.nodeById['host:external']!;
  const boss = layout.nodeById['boss:internal']!;
  const agent = layout.nodeById['ag-1']!;
  const gate = layout.nodeById['gate:1']!;

  assert.equal(host.kind, 'external_host');
  assert.equal(boss.kind, 'internal_boss');
  assert.equal(agent.kind, 'agent');
  assert.equal(gate.kind, 'gate');

  assert.equal(host.layer, 0, 'external_host 强制第 0 层');
  assert.equal(boss.layer, 1, 'internal_boss 强制第 1 层');
  assert.ok(agent.layer >= 2, 'agent 节点必须强制位于第 2 层及以下');
  assert.ok(gate.layer >= 2, 'gate 节点必须强制位于第 2 层及以下');

  assert.ok(host.y < boss.y, 'external_host.y 必须小于 internal_boss.y');
  assert.ok(boss.y < agent.y, 'internal_boss.y 必须小于 agent.y');
  assert.ok(boss.y < gate.y, 'internal_boss.y 必须小于 gate.y');

  // 虚拟内部主中枢标记透传
  assert.equal(boss.isVirtual, true, 'internal_boss 应透传 isVirtual=true');

  // 全部布局节点的 kind 只能是固定 4 类
  for (const n of layout.nodes) {
    assert.ok(
      DAG_NODE_KINDS_V120.includes(n.kind),
      `节点 ${n.id} 的 kind=${n.kind} 必须在固定 4 类内`,
    );
  }

  assert.deepEqual(
    layout.bands.map((b) => b.label),
    ['外部层', '内部主控', '执行与门禁'],
  );
  assertNoOverlap(layout);
});

test('1b. 即使缺少 external_host / internal_boss，agent 与 gate 也绝不落到第 0 / 第 1 层', () => {
  // 无 host、无 boss：仅 agent → gate
  const noHostBoss = computeDagLayout(
    graph(
      [
        node('ag-a', 'agent', { reviewVerdict: 'pass' }),
        node('gate-a', 'gate', { gatePassed: true }),
      ],
      [edge('ag-a', 'gate-a', 'gate', '进入 0-Token 门禁')],
    ),
  );
  assert.ok(noHostBoss.nodeById['ag-a']!.layer >= 2, '无主控时 agent 也必须 >=2 层');
  assert.ok(noHostBoss.nodeById['gate-a']!.layer >= 2, '无主控时 gate 也必须 >=2 层');

  // 有 host 但无 boss：host → agent 直派也不允许 agent 落到第 1 层
  const hostDirect = computeDagLayout(
    graph(
      [node('host:external', 'external_host'), node('ag-direct', 'agent')],
      [edge('host:external', 'ag-direct', 'dispatch', '派发')],
    ),
  );
  assert.equal(hostDirect.nodeById['host:external']!.layer, 0);
  assert.ok(
    hostDirect.nodeById['ag-direct']!.layer >= 2,
    'host 直派 agent 时 agent 也绝不能与第 1 层主控位撞层',
  );
});

test('1c. 遗留假节点 kind（report_boss / report_host / completed）安全兜底为 agent，不再产出假节点类型', () => {
  assert.deepEqual(
    [...DAG_NODE_KINDS_V120],
    ['external_host', 'internal_boss', 'agent', 'gate'],
  );
  assert.equal(normalizeDagNodeKind('report_boss'), 'agent');
  assert.equal(normalizeDagNodeKind('report_host'), 'agent');
  assert.equal(normalizeDagNodeKind('completed'), 'agent');
  assert.equal(normalizeDagNodeKind('external_host'), 'external_host');
  assert.equal(normalizeDagNodeKind('internal_boss'), 'internal_boss');
  assert.equal(normalizeDagNodeKind('gate'), 'gate');

  const legacyGraph = graph(
    [
      node('host:external', 'external_host'),
      node('legacy-report', 'report_host' as unknown as DagNodeKind),
    ],
    [edge('host:external', 'legacy-report', 'report_host', '汇报主 AI', 'report')],
  );
  const layout = computeDagLayout(legacyGraph);
  const legacy = layout.nodeById['legacy-report']!;
  assert.equal(legacy.kind, 'agent');
  assert.ok(legacy.layer >= 2);
});

/* ------------------ 测试 2：分组带顶部留白（标签绝不被节点遮挡） ------------------ */

test('2. 每个分组带顶部预留 BAND_HEADER_GAP 标题带：band.y + 18 <= 该 band 内最小节点 y', () => {
  const layout = computeDagLayout(fourKindGraph());
  assert.equal(BAND_HEADER_GAP, 22, 'BAND_HEADER_GAP 固定为 22px');
  assert.ok(layout.bands.length >= 3, '应产出外部层 / 内部主控 / 执行与门禁三层分组带');

  for (const band of layout.bands) {
    const bandNodeYs = layout.nodes
      .filter((n) => n.layer >= band.layerFrom && n.layer <= band.layerTo)
      .map((n) => n.y);
    assert.ok(bandNodeYs.length > 0, `band ${band.key} 内必须存在节点`);
    const minNodeY = Math.min(...bandNodeYs);
    // 标签至少占 18px 高度，必须完整落在节点上方的顶部留白带内
    assert.ok(
      band.y + 18 <= minNodeY,
      `band ${band.key} 顶部留白不足（band.y=${band.y}, minNodeY=${minNodeY}）`,
    );
    // 完整预留 BAND_HEADER_GAP 标题带高度
    assert.ok(
      band.y + BAND_HEADER_GAP <= minNodeY,
      `band ${band.key} 顶部必须预留 ${BAND_HEADER_GAP}px 标题带`,
    );
    assert.ok(band.height > 0, `band ${band.key} 高度必须为正`);
  }

  // 三层带按 y 严格递增，且首层带顶部不越过画布
  for (let i = 1; i < layout.bands.length; i += 1) {
    assert.ok(
      layout.bands[i - 1]!.y < layout.bands[i]!.y,
      '分组带必须按层递增排列',
    );
  }
  const firstBand = layout.bands[0]!;
  assert.ok(
    firstBand.y >= 0,
    `首个分组带 y 不得越出画布边界（y=${firstBand.y}）`,
  );
});

/* ------------------ 测试 3：业务结论字段透传（与进程状态分离） ------------------ */

test('3. DagLayoutNode 正确透传 isVirtual / reviewVerdict / gatePassed / reportedTo，且不污染缺失字段', () => {
  const layout = computeDagLayout(
    graph(
      [
        node('host:external', 'external_host'),
        node('boss:internal', 'internal_boss', {
          isVirtual: true,
          reportedTo: 'external_host',
        }),
        node('ag-pass', 'agent', {
          status: 'completed',
          phase: 'review',
          reviewVerdict: 'pass',
          reportedTo: 'internal_boss',
        }),
        node('ag-reject', 'agent', {
          status: 'failed',
          phase: 'review',
          reviewVerdict: 'reject',
        }),
        node('gate-pass', 'gate', { status: 'completed', gatePassed: true }),
        node('gate-fail', 'gate', { status: 'completed', gatePassed: false }),
      ],
      [
        edge('host:external', 'boss:internal', 'dispatch', '派发内部主 Agent'),
        edge('boss:internal', 'ag-pass', 'dispatch', '派发'),
        edge('boss:internal', 'ag-reject', 'dispatch', '派发'),
        edge('ag-pass', 'gate-pass', 'gate', '进入 0-Token 门禁'),
        edge('ag-reject', 'gate-fail', 'gate', '进入 0-Token 门禁'),
      ],
    ),
  );

  const boss = layout.nodeById['boss:internal']!;
  assert.equal(boss.isVirtual, true);
  assert.equal(boss.reportedTo, 'external_host');
  assert.equal(boss.reviewVerdict, undefined);
  assert.equal(boss.gatePassed, undefined);

  const pass = layout.nodeById['ag-pass']!;
  assert.equal(pass.reviewVerdict, 'pass', '审核通过结论必须透传到布局节点');
  assert.equal(pass.reportedTo, 'internal_boss');
  assert.equal(pass.canonicalStatus, 'completed', '进程状态仍独立保留唯一 6 态');

  const reject = layout.nodeById['ag-reject']!;
  assert.equal(reject.reviewVerdict, 'reject', '审核打回结论必须透传到布局节点');
  assert.equal(reject.canonicalStatus, 'failed', '失败进程状态与审核打回结论分离');
  assert.equal(reject.reportedTo, undefined, '未上报节点不得凭空透传 reportedTo');

  const gatePass = layout.nodeById['gate-pass']!;
  assert.equal(gatePass.gatePassed, true);
  const gateFail = layout.nodeById['gate-fail']!;
  assert.equal(gateFail.gatePassed, false);

  const host = layout.nodeById['host:external']!;
  assert.equal(host.isVirtual, undefined);
  assert.equal(host.reviewVerdict, undefined);
  assert.equal(host.gatePassed, undefined);
  assert.equal(host.reportedTo, undefined);

  for (const n of layout.nodes) {
    if (n.kind === 'agent' || n.kind === 'gate') {
      assert.ok(n.layer >= 2, `节点 ${n.id} 应位于第 2 层及以下`);
    }
  }
  assertNoOverlap(layout);
});
