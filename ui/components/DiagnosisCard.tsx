import React from 'react';
import type {
  AgentRunRecord,
  DagNode,
  FailureDiagnosis,
  PipelineRecord,
} from '../../src/shared/types.js';
import type { WorkbenchBilling } from '../billing.js';
import {
  CANONICAL_STATUS_META,
  collectRetryAttempts,
  deriveReviewReason,
  dedupeDisplaySubtitle,
  formatAgentDisplayName,
  formatAgentModelMeta,
  normalizeNodeStatus,
  type AgentRunWithV110,
  type CanonicalNodeStatus,
  type DagNodeWithV110,
} from '../dag-layout.js';
import { errorCategoryLabel, type DAGRetryMode } from '../SwarmFlowView.js';
import { ExternalHostInfoCard } from './ExternalHostPane.js';
import { GateInfoCard } from './GateDetailPane.js';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const PHASE_LABELS: Record<string, string> = {
  plan: '规划',
  implement: '实现',
  repair: '修复',
  test: '测试',
  review: '评审',
};

function phaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? phase;
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? '';
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

/* ------------------ v2.2.2 诊断卡原始故障线索（向后兼容的可选扩展字段） ------------------ */

interface FailureDiagnosisRawClueExtras {
  rawClue?: string;
  rawError?: string;
  exitSignal?: string;
}

/**
 * v2.2.2：把诊断里的原始故障线索（rawClue / rawError / exitSignal）压成清爽单行，
 * 例如 `Tool round limit reached (exit=1)`、`signal=SIGKILL (exit=137)`、`unknown option --foo`。
 * 后端尚未产出这些字段时安全返回空串，不影响旧诊断卡展示。
 */
export function buildRawClueLine(diagnosis?: unknown): string {
  if (!diagnosis || typeof diagnosis !== 'object') return '';
  const d = diagnosis as FailureDiagnosisRawClueExtras;
  const clean = (value: unknown): string => {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  };
  const primary = clean(d.rawClue) || clean(d.rawError);
  const signal = clean(d.exitSignal);
  if (primary) {
    if (!signal || primary.includes(signal)) return primary;
    return `${primary} · ${
      signal.toLowerCase().startsWith('signal') ? signal : `signal=${signal}`
    }`;
  }
  if (signal) {
    return signal.toLowerCase().startsWith('signal') ? signal : `signal=${signal}`;
  }
  return '';
}

export interface DiagnosisCardProps {
  node?: DagNode;
  agent?: AgentRunRecord;
  diagnosis?: FailureDiagnosis;
  canonicalStatus: CanonicalNodeStatus;
  reviewVerdict?: 'pass' | 'reject';
  reviewReason?: string;
  reportedTo?: 'internal_boss' | 'external_host';
  replayReadOnly: boolean;
  retryBusyKey: string;
  onRetry: (node: DagNode, mode: DAGRetryMode) => void | Promise<void>;
}

/**
 * v2.2.2 唯一失败诊断卡：
 * 含根因中文徽标、exitCode / exitSignal、等宽 rawClue 原始线索行、
 * 以及「接力续跑 (--resume) / 新开重试 / 汇报主 AI 处理」动作区。
 */
export function DiagnosisCard({
  node,
  agent,
  diagnosis,
  canonicalStatus,
  reviewVerdict,
  reviewReason,
  reportedTo,
  replayReadOnly,
  retryBusyKey,
  onRetry,
}: DiagnosisCardProps): React.ReactElement {
  const targetNode: DagNode =
    node ??
    ({
      id: agent?.id ?? 'agent-unknown',
      kind: 'agent',
      title: agent?.roleLabel ?? '子 Agent',
      status: 'failed',
      ...(agent ? { agentId: agent.id } : {}),
    } as DagNode);
  const summary = node?.summary ?? agent?.summary;
  const exitCode = diagnosis?.exitCode ?? agent?.exitCode;
  const detail =
    diagnosis?.detail ||
    firstLine(agent?.error ?? '') ||
    '未捕获到更多错误详情';
  // v2.2.2：直出原始故障线索（真实死因），无需用户猜测
  const rawClueLine = buildRawClueLine(diagnosis);
  const rawClueDisplay =
    rawClueLine.length > 240 ? `${rawClueLine.slice(0, 240)}…` : rawClueLine;
  const busy = (mode: DAGRetryMode) =>
    retryBusyKey === `${targetNode.id}:${mode}`;
  const canResume = Boolean(agent?.sessionId);
  return (
    <div
      className={`fail-diag-card ${
        diagnosis ? `cat-${diagnosis.category}` : ''
      }`}
    >
      <div className="fail-diag-head">
        <span className="fail-diag-cat danger">
          {errorCategoryLabel(diagnosis?.category)}
        </span>
        <strong
          className="fail-diag-title"
          title={diagnosis?.title ?? detail}
        >
          {diagnosis?.title ?? '子 Agent 执行失败'}
        </strong>
        <span className="spacer" />
        <span className={`badge status-${canonicalStatus}`}>
          {CANONICAL_STATUS_META[canonicalStatus].label}
        </span>
        {reviewVerdict === 'pass' && (
          <span className="verdict-badge verdict-badge-pass">审核通过</span>
        )}
        {reviewVerdict === 'reject' && (
          <span className="verdict-badge verdict-badge-reject">审核打回</span>
        )}
        {reportedTo && (
          <span className="verdict-badge verdict-badge-reported">
            已汇报主控
          </span>
        )}
        {exitCode !== undefined && (
          <span className="fail-diag-exit">exit {exitCode}</span>
        )}
        {diagnosis && (
          <span
            className={`badge ${diagnosis.recoverable ? 'cheap' : 'over'}`}
          >
            {diagnosis.recoverable ? '可自愈' : '不可自愈'}
          </span>
        )}
      </div>
      <div className="fail-diag-label-row">
        <span className="fail-diag-label">真实错误细节</span>
        <span className="fail-diag-suggest">
          建议动作：
          {diagnosis?.suggestedAction === 'resume'
            ? '接力续跑 (--resume)'
            : diagnosis?.suggestedAction === 'retry'
              ? '新开重试'
              : diagnosis?.suggestedAction === 'configure_auth'
                ? '配置模型凭据'
                : '汇报主 AI 处理'}
        </span>
      </div>
      {rawClueDisplay && (
        <div className="fail-diag-rawclue" title={rawClueLine}>
          <span className="fail-diag-rawclue-label">原始线索</span>
          <code className="fail-diag-rawclue-code">{rawClueDisplay}</code>
        </div>
      )}
      {reviewVerdict && reviewReason && (
        <div
          className={`fail-diag-reason detail-review-reason ${reviewVerdict}`}
          title={reviewReason}
        >
          {reviewVerdict === 'pass' ? '审核通过' : '审核打回'}：{reviewReason}
        </div>
      )}
      <pre className="fail-diag-detail">{detail}</pre>
      {summary && (
        <details className="fail-diag-summary">
          <summary>阶段性已产出汇报（非报错，与上方错误根因独立）</summary>
          <pre className="fail-diag-summary-body">{summary}</pre>
        </details>
      )}
      {agent && !replayReadOnly && (
        <div className="fail-diag-actions">
          <button
            type="button"
            className="primary"
            disabled={!canResume || busy('resume')}
            title={
              canResume
                ? '携带旧节点外部会话 ID，以 --resume 新建独立续跑节点'
                : '该节点没有可续跑的外部会话 ID，请使用「新开重试」'
            }
            onClick={() => void onRetry(targetNode, 'resume')}
          >
            {busy('resume') ? '续跑中...' : '接力续跑 (--resume)'}
          </button>
          <button
            type="button"
            disabled={busy('retry')}
            title="按原任务提示新建独立重试节点"
            onClick={() => void onRetry(targetNode, 'retry')}
          >
            {busy('retry') ? '重试中...' : '新开重试'}
          </button>
          <button
            type="button"
            className="warn"
            disabled={busy('report_host')}
            title="生成结构化失败诊断并复制到主 Agent 决策处理"
            onClick={() => void onRetry(targetNode, 'report_host')}
          >
            {busy('report_host') ? '同步中...' : '汇报主 AI 处理'}
          </button>
        </div>
      )}
    </div>
  );
}

/** 内部主 Agent（项目经理-Max）节点信息卡 */
export function InternalBossInfoCard({
  node,
  bossAgent,
}: {
  node: DagNode;
  bossAgent?: AgentRunRecord;
}): React.ReactElement {
  const nodeExt = node as DagNodeWithV110;
  const bossAgentExt = bossAgent as AgentRunWithV110 | undefined;
  const canonicalStatus = normalizeNodeStatus(
    nodeExt.canonicalStatus ?? node.status,
  );
  const isVirtualBossNode = nodeExt.isVirtual === true;
  const bossName = formatAgentDisplayName({
    displayName: nodeExt.displayName ?? bossAgentExt?.displayName,
    isInternalBoss: true,
    kind: node.kind,
    isVirtual: isVirtualBossNode,
    title: node.title,
    id: bossAgent?.id ?? node.id,
  });
  const bossModelMeta = formatAgentModelMeta({
    harness: nodeExt.harness ?? bossAgentExt?.harness,
    actualModel: nodeExt.actualModel ?? bossAgentExt?.actualModel,
    model: node.model ?? bossAgent?.model,
    adapter: bossAgent?.adapter,
  });
  const latestSummary = node.summary ?? bossAgent?.summary;
  // 副标题严格去重：真实态与标题 / 模型元信息重复的 subtitle 绝不再重复渲染
  const bossSubtitleExtra = isVirtualBossNode
    ? ''
    : dedupeDisplaySubtitle(node.subtitle, [
        bossName,
        '项目经理',
        '内部主 Agent',
        bossModelMeta,
      ]);
  return (
    <div
      className={`fail-diag-card node-info-card boss-card ${
        isVirtualBossNode ? 'boss-card-virtual' : ''
      }`}
    >
      <div className="fail-diag-head">
        <span className="fail-diag-cat boss">项目经理</span>
        <strong className="fail-diag-title" title={bossName}>
          {bossName}
        </strong>
        <span className="spacer" />
        <span className={`badge status-${canonicalStatus}`}>
          {CANONICAL_STATUS_META[canonicalStatus].label}
        </span>
        {nodeExt.reportedTo && (
          <span className="verdict-badge verdict-badge-reported">
            {nodeExt.reportedTo === 'external_host'
              ? '已汇报外部主'
              : '已汇报主控'}
          </span>
        )}
      </div>
      {isVirtualBossNode ? (
        <>
          <div className="fail-diag-reason">
            当前由外部主直接委派，0 额外 Token；直接在下方发送消息即可一键激活项目经理-Max 接管协调。
          </div>
          {latestSummary && (
            <details className="fail-diag-summary">
              <summary>最新协调进展</summary>
              <pre className="fail-diag-summary-body">{latestSummary}</pre>
            </details>
          )}
        </>
      ) : (
        <>
          <div className="fail-diag-meta-line">
            <span title={bossModelMeta}>{bossModelMeta}</span>
            {bossAgent ? (
              <span>
                {bossAgent.metrics.steps} 步 ·{' '}
                {formatTokens(
                  bossAgent.metrics.inputTokens + bossAgent.metrics.outputTokens,
                )}{' '}
                tok
              </span>
            ) : (
              <span>就绪态 · 尚未创建运行记录</span>
            )}
          </div>
          {bossSubtitleExtra && (
            <div className="fail-diag-reason" title={bossSubtitleExtra}>
              {bossSubtitleExtra}
            </div>
          )}
          {latestSummary && (
            <details className="fail-diag-summary">
              <summary>最新项目经理-Max 进展</summary>
              <pre className="fail-diag-summary-body">{latestSummary}</pre>
            </details>
          )}
        </>
      )}
    </div>
  );
}

/** 子 Agent 非失败结论卡：审核通过 / 打回原因 / 已汇报主控 */
export function AgentVerdictCard({
  node,
  agent,
  canonicalStatus,
  reviewVerdict,
  reviewReason,
  reportedTo,
}: {
  node?: DagNode;
  agent?: AgentRunRecord;
  canonicalStatus: CanonicalNodeStatus;
  reviewVerdict?: 'pass' | 'reject';
  reviewReason?: string;
  reportedTo?: 'internal_boss' | 'external_host';
}): React.ReactElement {
  const agentRunExt = agent as AgentRunWithV110 | undefined;
  const verdictAgentTitle =
    node?.title ||
    (agent
      ? formatAgentDisplayName({
          displayName: agentRunExt?.displayName,
          roleLabel: agent.roleLabel,
          archetype: agent.archetype,
          isInternalBoss: agentRunExt?.isInternalBoss,
          id: agent.id,
        })
      : '子 Agent');
  const verdictPhaseText =
    node?.phase || agent?.phase
      ? phaseLabel((node?.phase ?? agent?.phase) as string)
      : '子 Agent';
  const verdictSummary = node?.summary ?? agent?.summary;
  const verdictReason = reviewReason || verdictSummary;
  return (
    <div className="fail-diag-card node-info-card verdict-card">
      <div className="fail-diag-head">
        <span className="fail-diag-cat info">{verdictPhaseText}</span>
        <strong className="fail-diag-title" title={verdictAgentTitle}>
          {verdictAgentTitle}
        </strong>
        <span className="spacer" />
        <span className={`badge status-${canonicalStatus}`}>
          {CANONICAL_STATUS_META[canonicalStatus].label}
        </span>
        {reviewVerdict === 'pass' && (
          <span className="verdict-badge verdict-badge-pass">审核通过</span>
        )}
        {reviewVerdict === 'reject' && (
          <span className="verdict-badge verdict-badge-reject">审核打回</span>
        )}
        {reportedTo && (
          <span className="verdict-badge verdict-badge-reported">
            已汇报主控
          </span>
        )}
      </div>
      {verdictReason && (
        <div
          className={`fail-diag-reason ${
            reviewVerdict ? `detail-review-reason ${reviewVerdict}` : ''
          }`}
          title={verdictReason}
        >
          {reviewVerdict ? `${reviewVerdict === 'pass' ? '审核通过' : '审核打回'}：` : ''}
          {firstLine(verdictReason)}
        </div>
      )}
    </div>
  );
}

/** v1.3.0：同重试链 Agent 分 Tab（第 1 次 / 第 2 次 … 一键切换查看每次尝试） */
export function RetryAttemptTabs({
  detailAgent,
  agents,
  onSelectAttempt,
}: {
  detailAgent?: AgentRunRecord;
  agents: AgentRunRecord[];
  onSelectAttempt: (attemptId: string) => void;
}): React.ReactElement | null {
  if (!detailAgent) return null;
  const attempts = collectRetryAttempts(agents, detailAgent.id);
  if (attempts.length < 2) return null;
  return (
    <div
      className="attempt-tabs retry-attempt-tabs"
      role="tablist"
      aria-label="同重试链历次尝试"
    >
      {attempts.map((attempt) => {
        const active = attempt.id === detailAgent.id;
        const tone =
          attempt.status === 'failed'
            ? 'fail'
            : attempt.status === 'completed'
              ? 'pass'
              : '';
        return (
          <button
            key={attempt.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={`attempt-tab ${tone} ${active ? 'active' : ''}`}
            title={attempt.error || attempt.summary || attempt.label}
            onClick={() => onSelectAttempt(attempt.id)}
          >
            {attempt.label}
          </button>
        );
      })}
    </div>
  );
}

export interface SelectedNodeCardProps {
  node?: DagNode;
  selectedNodeAgent?: AgentRunRecord;
  activeAgent?: AgentRunRecord;
  internalBossAgent?: AgentRunRecord;
  activePipeline?: PipelineRecord;
  workbenchBilling?: WorkbenchBilling;
  replayReadOnly: boolean;
  retryBusyKey: string;
  onRetry: (node: DagNode, mode: DAGRetryMode) => void | Promise<void>;
}

/**
 * 右侧详情顶部节点卡调度：固定 4 类节点（gate / external_host / internal_boss / agent）
 * 与子 Agent 失败诊断卡 / 审核结论卡。始终区分真实错误根因与阶段性已产出汇报。
 */
export function SelectedNodeCard({
  node,
  selectedNodeAgent,
  activeAgent,
  internalBossAgent,
  activePipeline,
  workbenchBilling,
  replayReadOnly,
  retryBusyKey,
  onRetry,
}: SelectedNodeCardProps): React.ReactElement | null {
  if (node && node.kind === 'gate') {
    return <GateInfoCard node={node} />;
  }

  if (node && node.kind === 'external_host') {
    return (
      <ExternalHostInfoCard
        node={node}
        pipeline={activePipeline}
        billing={workbenchBilling}
      />
    );
  }

  if (node && node.kind === 'internal_boss') {
    return <InternalBossInfoCard node={node} bossAgent={internalBossAgent} />;
  }

  // 子 Agent 节点：失败 / 结构化诊断 / 审核结论 / 已汇报时展示醒目信息卡
  const agent = selectedNodeAgent ?? activeAgent;
  const diagnosis = node?.failureDiagnosis ?? agent?.failureDiagnosis;
  const agentNodeExt = node as DagNodeWithV110 | undefined;
  const agentRunExt = (selectedNodeAgent ?? agent) as
    | AgentRunWithV110
    | undefined;
  // v1.2.0：业务结论与进程状态严格分离（reviewVerdict / reportedTo 独立于唯一 6 态进程徽标）
  const reviewVerdict =
    agentNodeExt?.reviewVerdict ?? agentRunExt?.reviewVerdict;
  // v1.3.0：审核通过 / 打回原因（无显式 reviewReason 时从 summary 兜底提取）
  const reviewReason = deriveReviewReason({
    reviewReason: agentNodeExt?.reviewReason ?? agentRunExt?.reviewReason,
    summary: node?.summary ?? agent?.summary,
    reviewVerdict,
  });
  const reportedTo = agentNodeExt?.reportedTo;
  const canonicalAgentStatus = normalizeNodeStatus(
    node ? agentNodeExt?.canonicalStatus ?? node.status : agent?.status,
  );
  const failed =
    canonicalAgentStatus === 'failed' ||
    normalizeNodeStatus(agent?.status) === 'failed' ||
    Boolean(diagnosis);
  if (!failed) {
    if (!reviewVerdict && !reportedTo) return null;
    return (
      <AgentVerdictCard
        node={node}
        agent={agent}
        canonicalStatus={canonicalAgentStatus}
        reviewVerdict={reviewVerdict}
        reviewReason={reviewReason}
        reportedTo={reportedTo}
      />
    );
  }
  return (
    <DiagnosisCard
      node={node}
      agent={agent}
      diagnosis={diagnosis}
      canonicalStatus={canonicalAgentStatus}
      reviewVerdict={reviewVerdict}
      reviewReason={reviewReason}
      reportedTo={reportedTo}
      replayReadOnly={replayReadOnly}
      retryBusyKey={retryBusyKey}
      onRetry={onRetry}
    />
  );
}

export interface AgentOverviewProps {
  node?: DagNode;
  agent?: AgentRunRecord;
  displayName: string;
  collapsed: boolean;
  open: { input?: boolean; output?: boolean };
  onToggleCollapsed: () => void;
  onToggleBlock: (block: 'input' | 'output') => void;
  onOpenTextViewer: (
    title: string,
    text: string,
    opts?: { markdown?: boolean; mono?: boolean },
  ) => void;
}

/**
 * v1.3.0：子 Agent 详情顶部「输入 / 输出 / 诊断」结构化概览区（在事件流筛选条上方）：
 * - 失败原因置顶红色诊断卡（根因分类 + 真实错误 + 处置按钮）；
 * - 上游指令（输入）agent.userPrompt：紧凑 2~3 行预览，可展开 / 「⤢ 弹窗阅读」；
 * - 最终结论 / 审核意见（输出）agent.summary：审核节点高亮 审核通过 / 审核打回 + reviewReason；
 * - 整区支持折叠，点击弹窗打开居中只读 TextViewerModal。
 */
export function AgentOverview({
  node,
  agent,
  displayName,
  collapsed,
  open,
  onToggleCollapsed,
  onToggleBlock,
  onOpenTextViewer,
}: AgentOverviewProps): React.ReactElement | null {
  if (!agent) return null;
  const agentExt = agent as AgentRunWithV110;
  const nodeExt =
    node?.kind === 'agent' ? (node as DagNodeWithV110) : undefined;
  const userPrompt = (agent.userPrompt ?? '').trim();
  const summary = (agent.summary ?? '').trim();
  const reviewVerdict = nodeExt?.reviewVerdict ?? agentExt.reviewVerdict;
  const reviewReason = deriveReviewReason({
    reviewReason: nodeExt?.reviewReason ?? agentExt.reviewReason,
    summary,
    reviewVerdict,
  });
  // v2.2.2：失败诊断卡已统一由上方唯一一份 renderSelectedNodeCard 承担，
  // 此处仅保留「输入 / 输出」两块，彻底消除重复渲染的第二份红框与 3 个按钮；
  // 若该节点既无输入也无输出，则整个概览区不渲染，仅展示唯一那份诊断卡。
  const hasOutput = Boolean(summary || reviewReason || reviewVerdict);
  if (!userPrompt && !hasOutput) return null;
  const inputOpen = Boolean(open.input);
  const outputOpen = Boolean(open.output);
  const verdictLabel =
    reviewVerdict === 'pass'
      ? '审核通过'
      : reviewVerdict === 'reject'
        ? '审核打回'
        : '';
  const outputText =
    summary ||
    (reviewReason ? `${verdictLabel}：${reviewReason}` : '') ||
    verdictLabel;
  return (
    <section
      className={`agent-overview-card ${collapsed ? 'collapsed' : ''}`}
      aria-label="输入 / 输出 / 诊断"
    >
      <div className="agent-overview-head">
        <strong className="agent-overview-title">输入 / 输出 / 诊断</strong>
        {reviewVerdict && (
          <span
            className={`verdict-badge ${
              reviewVerdict === 'pass'
                ? 'verdict-badge-pass'
                : 'verdict-badge-reject'
            }`}
          >
            {verdictLabel}
          </span>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="overview-btn"
          onClick={onToggleCollapsed}
          title={collapsed ? '展开结构化概览' : '折叠结构化概览'}
        >
          {collapsed ? '▾ 展开' : '▴ 折叠'}
        </button>
      </div>
      {!collapsed && (
        <div className="agent-overview-body">
          {userPrompt && (
            <div className="overview-block">
              <div className="overview-block-head">
                <span className="overview-block-tag input">
                  上游指令（输入）
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  className="overview-btn"
                  onClick={() => onToggleBlock('input')}
                  title="展开 / 收起输入指令"
                >
                  {inputOpen ? '收起' : '展开'}
                </button>
                <button
                  type="button"
                  className="overview-btn"
                  onClick={() =>
                    onOpenTextViewer(
                      `${displayName || agent.roleLabel} · 上游指令（输入）`,
                      userPrompt,
                      { markdown: true },
                    )
                  }
                  title="弹窗阅读完整输入指令"
                >
                  ⤢ 弹窗阅读
                </button>
              </div>
              <div
                className={`overview-block-text ${
                  inputOpen ? 'expanded' : 'collapsed'
                }`}
                onClick={() => onToggleBlock('input')}
                title={inputOpen ? '点击收起' : '点击展开完整上游指令'}
              >
                {userPrompt}
              </div>
            </div>
          )}
          {hasOutput && (
            <div className="overview-block">
              <div className="overview-block-head">
                <span className="overview-block-tag output">
                  最终结论 / 审核意见（输出）
                </span>
                {reviewVerdict && (
                  <span
                    className={`verdict-badge ${
                      reviewVerdict === 'pass'
                        ? 'verdict-badge-pass'
                        : 'verdict-badge-reject'
                    }`}
                  >
                    {verdictLabel}
                  </span>
                )}
                <span className="spacer" />
                <button
                  type="button"
                  className="overview-btn"
                  onClick={() => onToggleBlock('output')}
                  title="展开 / 收起最终结论"
                >
                  {outputOpen ? '收起' : '展开'}
                </button>
                <button
                  type="button"
                  className="overview-btn"
                  onClick={() =>
                    onOpenTextViewer(
                      `${displayName || agent.roleLabel} · 最终结论 / 审核意见（输出）`,
                      outputText,
                      { markdown: true },
                    )
                  }
                  title="弹窗阅读完整最终结论"
                >
                  ⤢ 弹窗阅读
                </button>
              </div>
              {reviewVerdict && reviewReason && (
                <div
                  className={`overview-review-reason ${reviewVerdict}`}
                  title={reviewReason}
                >
                  审核意见：{reviewReason}
                </div>
              )}
              <div
                className={`overview-block-text ${
                  outputOpen ? 'expanded' : 'collapsed'
                }`}
                onClick={() => onToggleBlock('output')}
                title={outputOpen ? '点击收起' : '点击展开完整最终结论'}
              >
                {outputText}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
