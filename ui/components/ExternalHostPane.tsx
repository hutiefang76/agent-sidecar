import React from 'react';
import type {
  DagNode,
  HostTokenSource,
  PipelineRecord,
} from '../../src/shared/types.js';
import {
  hostTokenSourceLabel,
  type WorkbenchBilling,
} from '../billing.js';
import {
  CANONICAL_STATUS_META,
  cleanExternalHostSubtitle,
  dedupeDisplaySubtitle,
  formatExternalHostLabel,
  normalizeNodeStatus,
  type DagNodeWithV110,
} from '../dag-layout.js';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * v1.1.0 外部主节点专属信息卡：
 * 保持 v2.1.1 清理后的清爽无空占位样式（主会话无真实消耗时隐藏 Token 相关展示）。
 */
export function ExternalHostInfoCard({
  node,
  pipeline,
  billing,
}: {
  node: DagNode;
  pipeline?: PipelineRecord;
  billing?: WorkbenchBilling;
}): React.ReactElement {
  const nodeExt = node as DagNodeWithV110;
  const canonicalStatus = normalizeNodeStatus(
    nodeExt.canonicalStatus ?? node.status,
  );
  const hostKind = String(
    node.meta?.hostKind ??
      nodeExt.harness ??
      pipeline?.hostKind ??
      billing?.hostKind ??
      '',
  );
  const hostLabel = formatExternalHostLabel({
    label: nodeExt.displayName ?? node.title,
    hostConversationTitle: String(
      node.meta?.hostConversationTitle ??
        pipeline?.hostConversationTitle ??
        '',
    ),
    title: node.title,
    hostKind,
  });
  const metaHostTokens =
    typeof node.meta?.hostTokens === 'number'
      ? node.meta.hostTokens
      : undefined;
  const rawPrimaryHostTokenCandidates: Array<number | undefined> = [
    node.tokens,
    metaHostTokens,
    billing?.primaryHostTokens,
    (pipeline?.primaryHostMetrics?.inputTokens ?? 0) +
      (pipeline?.primaryHostMetrics?.outputTokens ?? 0),
  ];
  // v2.1.1：主会话尚未产生真实消耗（<= 0）时完全隐藏 Token 相关展示
  const primaryHostTokens =
    rawPrimaryHostTokenCandidates.find(
      (value): value is number =>
        typeof value === 'number' && Number.isFinite(value) && value > 0,
    ) ?? 0;
  const sessionTotalRaw =
    typeof billing?.sessionTotalHostTokens === 'number'
      ? billing.sessionTotalHostTokens
      : pipeline?.primaryHostSessionTotalTokens;
  const sessionTotalHostTokens =
    typeof sessionTotalRaw === 'number' &&
    Number.isFinite(sessionTotalRaw) &&
    sessionTotalRaw > 0 &&
    sessionTotalRaw !== primaryHostTokens
      ? sessionTotalRaw
      : undefined;
  const tokenSource = String(
    node.meta?.hostTokenSource ??
      pipeline?.primaryHostTokenSource ??
      billing?.hostTokenSource ??
      '',
  );
  const rawTokenSourceLabel = tokenSource
    ? hostTokenSourceLabel(tokenSource as HostTokenSource)
    : '';
  // v2.1.1：「未关联」属于空占位口径，不渲染「估算来源 / 未关联」空卡片
  const tokenSourceDisplay =
    rawTokenSourceLabel && rawTokenSourceLabel !== '未关联'
      ? rawTokenSourceLabel
      : '';
  const cleanSubtitle = cleanExternalHostSubtitle(node.subtitle);
  // 副标题严格去重：与已展示的宿主类型 / 会话标题 / Token / 估算来源重复的信息不再二次渲染
  const cleanSubtitleExtra = dedupeDisplaySubtitle(cleanSubtitle, [
    hostLabel.sessionName,
    hostLabel.hostKindName,
    primaryHostTokens > 0
      ? `主会话 Token ${formatTokens(primaryHostTokens)}`
      : '',
    primaryHostTokens > 0
      ? `主会话 ${formatTokens(primaryHostTokens)}`
      : '',
    sessionTotalHostTokens !== undefined
      ? `全会话参考 Token：${sessionTotalHostTokens}`
      : '',
    sessionTotalHostTokens !== undefined
      ? `全会话参考 Token：${formatTokens(sessionTotalHostTokens)}`
      : '',
    tokenSourceDisplay,
  ]);
  return (
    <div className="fail-diag-card node-info-card host-card">
      <div className="fail-diag-head">
        <span className="fail-diag-cat info">外部宿主</span>
        <strong className="fail-diag-title" title={hostLabel.sessionName}>
          {hostLabel.sessionName}
        </strong>
        <span className="spacer" />
        <span className={`badge status-${canonicalStatus}`}>
          {CANONICAL_STATUS_META[canonicalStatus].label}
        </span>
      </div>
      <div className="host-meta-grid">
        <div className="host-meta-item">
          <span className="host-meta-label">宿主类型</span>
          <strong className="host-meta-value">{hostLabel.hostKindName}</strong>
        </div>
        <div className="host-meta-item">
          <span className="host-meta-label">真实会话标题</span>
          <strong className="host-meta-value" title={hostLabel.sessionName}>
            {hostLabel.sessionName}
          </strong>
        </div>
        {primaryHostTokens > 0 && (
          <div className="host-meta-item">
            <span className="host-meta-label">主会话 Token</span>
            <strong className="host-meta-value">
              {formatTokens(primaryHostTokens)}
            </strong>
          </div>
        )}
        {sessionTotalHostTokens !== undefined && (
          <div className="host-meta-item">
            <span className="host-meta-label">全会话参考 Token</span>
            <strong className="host-meta-value">
              {formatTokens(sessionTotalHostTokens)}
            </strong>
          </div>
        )}
        {tokenSourceDisplay && (
          <div className="host-meta-item">
            <span className="host-meta-label">估算来源</span>
            <strong className="host-meta-value">{tokenSourceDisplay}</strong>
          </div>
        )}
      </div>
      {cleanSubtitleExtra && (
        <div className="fail-diag-reason" title={cleanSubtitleExtra}>
          {cleanSubtitleExtra}
        </div>
      )}
    </div>
  );
}

export type ExternalHostPaneDetailTab = 'stream' | 'status' | 'eval';

/**
 * v1.1.0 外部主节点专属概览面板：
 * 选中 external_host 时只展示主会话概览卡片 + 快速切换到本流水线的状态 / 测评标签，
 * 绝不把其他子 Agent 的工具日志流与输入框错贴在外部主卡片下面；
 * v1.3.0：移除混入其他历史的外部会话 Tab，统一改跳 AgentSidecar 总控。
 */
export function ExternalHostPane({
  node,
  pipeline,
  billing,
  detailTab,
  onOpenGlobal,
  onSelectDetailTab,
}: {
  node: DagNode;
  pipeline?: PipelineRecord;
  billing?: WorkbenchBilling;
  detailTab: ExternalHostPaneDetailTab;
  onOpenGlobal: () => void;
  onSelectDetailTab: (tab: 'status' | 'eval') => void;
}): React.ReactElement {
  return (
    <div className="stream-pane external-host-pane">
      <ExternalHostInfoCard node={node} pipeline={pipeline} billing={billing} />
      <div className="host-quick-actions">
        <span className="spacer" />
        <button
          type="button"
          onClick={onOpenGlobal}
          title="打开 AgentSidecar 总控（查看全部会话与历史，绝不混入当前流水线）"
        >
          ⚙ 打开总控 →
        </button>
        <button
          type="button"
          className={detailTab === 'status' ? 'active' : ''}
          onClick={() => onSelectDetailTab('status')}
          title="查看主模型 vs AgentSidecar 消耗账单与工作区改动"
        >
          状态与改动
        </button>
        <button
          type="button"
          className={detailTab === 'eval' ? 'active' : ''}
          onClick={() => onSelectDetailTab('eval')}
          title="查看链路追踪 Span 与 0-Token 测评报告"
        >
          链路测评
        </button>
      </div>
    </div>
  );
}
