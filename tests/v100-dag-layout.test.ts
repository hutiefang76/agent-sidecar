import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDagLayout,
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

function node(
  id: string,
  kind: DagNodeKind,
  extra: Partial<DagNode> = {},
): DagNode {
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

function graph(nodes: DagNode[], edges: DagEdge[]): PipelineGraph {
  return { pipelineId: 'pf-layout-test', nodes, edges };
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

function assertBezierLayout(layout: DagLayoutResult): void {
  for (const e of layout.edges) {
    assert.match(e.path, /^M .+ C .+, .+, .+$/, `边 ${e.id} 应为三次贝塞尔路径`);
    assert.ok(Number.isFinite(e.labelX) && Number.isFinite(e.labelY));
    assert.ok(e.markerEnd.startsWith('url(#dag-arrow-'));
    assert.ok(e.label.length > 0);
  }
  for (const n of layout.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
    assert.ok(Number.isFinite(n.width) && Number.isFinite(n.height));
  }
}

/* ------------------ 测试 1：线性链路严格分层且不重叠 ------------------ */

test('1. 线性链路（外部主 AI → 执行 → 自动续跑 → 0-Token 门禁）分层严格递增、坐标无重叠', () => {
  const host = node('host:external', 'external_host', { title: '外部主 AI（Codex）' });
  const exec = node('ag-1', 'agent', { status: 'failed', phase: 'implement' });
  const resume = node('ag-2', 'agent', { status: 'completed', phase: 'implement' });
  const gate = node('gate:final', 'gate', { status: 'completed' });

  const layout = computeDagLayout(
    graph(
      [host, exec, resume, gate],
      [
        edge('host:external', 'ag-1', 'dispatch', '派发'),
        edge('ag-1', 'ag-2', 'resume', '步数上限 · 自动续跑 (2/3)', 'retry'),
        edge('ag-2', 'gate:final', 'report_host', '重试耗尽 · 汇报主 AI', 'report'),
      ],
    ),
  );

  assert.equal(layout.direction, 'TB');
  assert.equal(layout.nodes.length, 4);
  assert.equal(layout.edges.length, 3);
  const layer = (id: string): number => layout.nodeById[id]!.layer;
  assert.ok(layer('host:external') < layer('ag-1'));
  assert.ok(layer('ag-1') < layer('ag-2'));
  assert.ok(layer('ag-2') < layer('gate:final'));
  assert.equal(layer('host:external'), 0, '入口节点必须在第 0 层');
  // v1.2.0 固定 4 类节点硬约束：agent / gate 强制第 2 层及以下（第 1 层无 internal_boss 时可为空）
  assert.ok(layer('ag-1') >= 2, 'agent 节点必须位于第 2 层及以下');
  assert.ok(layer('gate:final') >= 2, 'gate 节点必须位于第 2 层及以下');
  // 严格递增：每个非空层恰好一个节点（第 1 层为保留的空内部主控层）
  assert.deepEqual(
    layout.layers.map((ids) => ids.length),
    [1, 0, 1, 1, 1],
  );

  // 单节点层水平居中
  for (const n of layout.nodes) {
    const center = n.x + n.width / 2;
    assert.ok(
      Math.abs(center - layout.width / 2) < 0.5,
      `单节点层应水平居中：${n.id} center=${center} width=${layout.width}`,
    );
  }
  assertNoOverlap(layout);
  assertBezierLayout(layout);

  // 语义配色映射：resume=retry 虚线，report=report 加粗
  const resumeEdge = layout.edges.find((e) => e.id.includes('ag-1->ag-2'))!;
  assert.equal(resumeEdge.emphasis, 'retry');
  assert.equal(resumeEdge.markerEnd, 'url(#dag-arrow-retry)');
  const reportEdge = layout.edges.find((e) => e.to === 'gate:final')!;
  assert.equal(reportEdge.emphasis, 'report');
  assert.equal(reportEdge.markerEnd, 'url(#dag-arrow-report)');
});

/* ------------------ 测试 2：并行分支与汇聚 ------------------ */

test('2. 并行分支与汇聚：同层并列不重叠，汇聚层居中', () => {
  const host = node('host:external', 'external_host');
  const parallelA = node('ag-a', 'agent', { status: 'running', phase: 'implement' });
  const parallelB = node('ag-b', 'agent', { status: 'running', phase: 'implement' });
  const review = node('ag-review', 'agent', { status: 'completed', phase: 'review' });
  const finish = node('gate:finish', 'gate', {
    title: '汇总收口 · 0-Token 门禁',
  });

  const layout = computeDagLayout(
    graph(
      [host, parallelA, parallelB, review, finish],
      [
        edge('host:external', 'ag-a', 'dispatch', '派发'),
        edge('host:external', 'ag-b', 'parallel', '并行执行', 'normal'),
        edge('ag-a', 'ag-review', 'review', '提交独立审核'),
        edge('ag-b', 'ag-review', 'review', '提交独立审核'),
        edge('ag-review', 'gate:finish', 'finish', '汇总收口', 'success'),
      ],
    ),
  );

  assert.equal(layout.nodeById['host:external']!.layer, 0);
  // v1.2.0 固定 4 类节点硬约束：agent / gate 强制第 2 层及以下
  assert.equal(layout.nodeById['ag-a']!.layer, 2);
  assert.equal(layout.nodeById['ag-b']!.layer, 2);
  assert.equal(layout.nodeById['ag-review']!.layer, 3);
  assert.equal(layout.nodeById['gate:finish']!.layer, 4);

  // 同层并列：y 相同，x 不同
  const a = layout.nodeById['ag-a']!;
  const b = layout.nodeById['ag-b']!;
  assert.equal(a.y, b.y, '并行分支节点应处于同一水平层');
  assert.notEqual(a.x, b.x, '并行分支节点应横向并列');
  assert.ok(Math.abs(a.x - b.x) >= layout.nodeWidth, '并行节点不得重叠');

  // 并行层整体居中
  const parallelCenter = (a.x + b.x + layout.nodeWidth) / 2;
  assert.ok(
    Math.abs(parallelCenter - layout.width / 2) < 0.5,
    '并行层整体应水平居中',
  );

  // 汇聚层（review）与收口层居中
  const reviewNode = layout.nodeById['ag-review']!;
  const reviewCenter = reviewNode.x + reviewNode.width / 2;
  const finishNode = layout.nodeById['gate:finish']!;
  assert.ok(Math.abs(reviewCenter - layout.width / 2) < 0.5, '汇聚层应居中');
  assert.ok(
    Math.abs(finishNode.x + finishNode.width / 2 - layout.width / 2) < 0.5,
    '收口层应居中',
  );
  assertNoOverlap(layout);
  assertBezierLayout(layout);
});

/* ------------------ 测试 3：回边/环路优雅容错 ------------------ */

test('3. 存在回边/环路时优雅容错不死循环，所有节点仍产出坐标与曲线', () => {
  const host = node('host:external', 'external_host');
  const a = node('ag-a', 'agent');
  const b = node('ag-b', 'agent');
  const c = node('ag-c', 'agent');

  const layout = computeDagLayout(
    graph(
      [host, a, b, c],
      [
        edge('host:external', 'ag-a', 'dispatch', '派发'),
        edge('ag-a', 'ag-b', 'repair', '打回修复'),
        edge('ag-b', 'ag-c', 'review', '提交独立审核'),
        // 明文回边：ag-c → ag-a 形成环
        edge('ag-c', 'ag-a', 'review_reject', '审核打回 → 修复', 'danger'),
        // 自环防御
        { id: 'self', from: 'ag-b', to: 'ag-b', kind: 'retry', label: '自环' },
      ],
    ),
  );

  assert.equal(layout.nodes.length, 4);
  assert.equal(layout.nodeById['host:external']!.layer, 0);
  assertNoOverlap(layout);
  assertBezierLayout(layout);

  // 所有层号必须有限且不越界
  for (const n of layout.nodes) {
    assert.ok(Number.isInteger(n.layer));
    assert.ok(n.layer >= 0 && n.layer <= layout.nodes.length);
  }
  // 回边应被标记为 reversed 并仍然生成曲线
  const backEdge = layout.edges.find(
    (e) => e.from === 'ag-c' && e.to === 'ag-a',
  );
  assert.ok(backEdge, '回边仍应产出布局边');
  assert.equal(backEdge!.reversed, true);
  assert.equal(backEdge!.emphasis, 'danger');
  assert.match(backEdge!.path, /^M .+ C /);
});

/* ------------------ 测试 4：空图安全返回 ------------------ */

test('4. 空图安全返回零崩溃，字段完整', () => {
  const layout = computeDagLayout({ pipelineId: 'empty', nodes: [], edges: [] });
  assert.deepEqual(layout.nodes, []);
  assert.deepEqual(layout.edges, []);
  assert.deepEqual(layout.layers, []);
  assert.deepEqual(layout.nodeById, {});
  assert.ok(layout.width > 0 && Number.isFinite(layout.width));
  assert.ok(layout.height > 0 && Number.isFinite(layout.height));
  assert.equal(layout.direction, 'TB');

  // undefined 防御
  const fromUndefined = computeDagLayout(undefined, { direction: 'LR' });
  assert.deepEqual(fromUndefined.nodes, []);
  assert.equal(fromUndefined.direction, 'LR');
});

/* ------------------ 附加：LR 模式与 internal_boss 第 1 层 ------------------ */

test('5. LR 模式同层纵向排布，internal_boss 固定在第 1 层', () => {
  const host = node('host:external', 'external_host');
  const boss = node('boss:internal', 'internal_boss');
  const plan = node('ag-plan', 'agent', { phase: 'plan' });
  const review = node('ag-review', 'agent', { phase: 'review' });

  const layout = computeDagLayout(
    graph(
      [host, boss, plan, review],
      [
        edge('host:external', 'boss:internal', 'dispatch', '派发内部老大'),
        edge('boss:internal', 'ag-plan', 'dispatch', '派发'),
        edge('ag-plan', 'ag-review', 'review', '提交独立审核'),
      ],
    ),
    { direction: 'LR' },
  );

  assert.equal(layout.direction, 'LR');
  assert.equal(layout.nodeById['host:external']!.layer, 0);
  assert.equal(layout.nodeById['boss:internal']!.layer, 1);
  assert.ok(layout.nodeById['ag-plan']!.layer >= 2);
  // LR 模式：同层纵向排布，层级体现在 x 坐标
  assert.ok(layout.nodeById['ag-plan']!.x > layout.nodeById['boss:internal']!.x);
  assertNoOverlap(layout);
  assertBezierLayout(layout);
});
