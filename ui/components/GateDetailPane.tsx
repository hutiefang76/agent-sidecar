import React from 'react';
import type {
  AgentRunRecord,
  DagNode,
  PipelineRecord,
} from '../../src/shared/types.js';
import {
  CANONICAL_STATUS_META,
  formatAgentDisplayName,
  groupGateAttempts,
  normalizeNodeStatus,
  type AgentRunWithV110,
  type DagNodeWithV110,
  type GateAttemptTab,
} from '../dag-layout.js';
import {
  GATE_KIND_META,
  formatGateCommandLabel,
  resolveGateKind,
  resolveGateVerificationNotice,
  type GateCoverageEntry,
  type GateVerificationNotice,
} from '../pipeline-helpers.js';

/** v1.3.0：门禁耗时友好格式 */
export function formatGateDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** v2.2.0：解析门禁节点分层（优先 node.gateKind / meta.gateKind，历史数据按标题 / 命令轻量推断） */
export function resolveGateKindForNode(node: DagNode, command?: string) {
  const ext = node as DagNodeWithV110;
  const resolvedCommand =
    command ??
    String(ext.gateCommand ?? node.meta?.command ?? node.title ?? '');
  return resolveGateKind({
    gateKind: ext.gateKind ?? node.meta?.gateKind,
    kind: node.meta?.kind,
    name: node.title,
    command: resolvedCommand,
    title: node.title,
  });
}

/** 门禁节点信息卡：4 色门禁分层徽标 + 命令 / 退出码 / 耗时（进程状态与业务结论严格分离） */
export function GateInfoCard({ node }: { node: DagNode }): React.ReactElement {
  const nodeExt = node as DagNodeWithV110;
  const canonicalStatus = normalizeNodeStatus(
    nodeExt.canonicalStatus ?? node.status,
  );
  const metaPassed = node.meta?.passed;
  const passed =
    typeof nodeExt.gatePassed === 'boolean'
      ? nodeExt.gatePassed
      : metaPassed !== undefined
        ? Boolean(metaPassed)
        : canonicalStatus === 'completed';
  const command = String(
    nodeExt.gateCommand ?? node.meta?.command ?? node.title ?? '',
  );
  const gateTitle = formatGateCommandLabel(command) || node.title;
  const gateKind = resolveGateKindForNode(node, command);
  const gateKindMeta = GATE_KIND_META[gateKind];
  const exitCode = nodeExt.gateExitCode ?? node.meta?.exitCode;
  const metaDuration = nodeExt.gateDurationMs ?? node.meta?.durationMs;
  const durationMs =
    typeof metaDuration === 'number' ? metaDuration : node.durationMs;
  return (
    <div className="fail-diag-card node-info-card gate-card">
      <div className="fail-diag-head">
        <span
          className={`fail-diag-cat gate-kind-badge gate-kind-${gateKind}`}
          title={`${gateKindMeta.label}：${gateKindMeta.description}`}
        >
          {gateKindMeta.label}
        </span>
        <strong className="fail-diag-title" title={command}>
          {gateTitle}
        </strong>
        <span className="spacer" />
        <span className={`badge status-${canonicalStatus}`}>
          {CANONICAL_STATUS_META[canonicalStatus].label}
        </span>
        {/* v1.2.0：进程状态与业务结论严格分离 */}
        <span
          className={`verdict-badge ${
            passed ? 'verdict-badge-pass' : 'verdict-badge-reject'
          }`}
        >
          {passed ? '门禁通过' : '门禁失败'}
        </span>
        <span className="fail-diag-exit">
          exit {exitCode !== undefined ? String(exitCode) : '—'}
        </span>
      </div>
      <pre className="fail-diag-detail">{command || '（无命令记录）'}</pre>
      <div className="fail-diag-meta-line">
        <span>
          耗时{' '}
          {typeof durationMs === 'number'
            ? formatGateDurationMs(durationMs)
            : '—'}
        </span>
        <span>{gateKindMeta.label} · 0-Token 确定性门禁</span>
      </div>
    </div>
  );
}

export interface GateDetailPaneProps {
  node: DagNode | undefined;
  pipeline: PipelineRecord | undefined;
  agents: AgentRunRecord[];
  gateAttemptKey: string | undefined;
  onGateAttemptKeyChange: (key: string) => void;
  onSelectTargetAgent: (agentId: string) => void;
  onOpenTextViewer: (
    title: string,
    text: string,
    opts?: { markdown?: boolean; mono?: boolean },
  ) => void;
  onCopyText: (text: string, successMessage?: string) => void;
}

/**
 * v1.3.0 门禁节点专属详情：
 * 直接展示命令 / 退出码 / 耗时 / 检查目标 Agent 列表 + 完整输出日志块（失败红色边框），
 * 同一门禁多次执行时按 gateHistory 聚合分 Tab（第 1 次 (失败) | 第 2 次 (通过)），彻底替换无用占位。
 */
export function GateDetailPane({
  node,
  pipeline,
  agents,
  gateAttemptKey,
  onGateAttemptKeyChange,
  onSelectTargetAgent,
  onOpenTextViewer,
  onCopyText,
}: GateDetailPaneProps): React.ReactElement | null {
  if (!node) return null;
  const nodeExt = node as DagNodeWithV110;
  const meta = node.meta ?? {};
  const gateCommand = String(nodeExt.gateCommand ?? meta.command ?? '').trim();
  const gateId = typeof meta.gateId === 'string' ? meta.gateId : '';
  const matchingGates = (pipeline?.gates ?? []).filter(
    (g) =>
      (gateId && g.id === gateId) ||
      (gateCommand && g.command.trim() === gateCommand),
  );
  const gateName =
    matchingGates.find((g) => typeof g.name === 'string' && g.name.trim())
      ?.name ?? '';
  const attempts = groupGateAttempts(
    pipeline,
    gateName || gateCommand
      ? {
          ...(gateName ? { name: gateName } : {}),
          ...(gateCommand ? { command: gateCommand } : {}),
        }
      : gateId
        ? { id: gateId }
        : {},
  );
  const metaPassed = meta.passed;
  const gatePassed =
    typeof nodeExt.gatePassed === 'boolean'
      ? nodeExt.gatePassed
      : metaPassed !== undefined
        ? Boolean(metaPassed)
        : normalizeNodeStatus(nodeExt.canonicalStatus ?? node.status) ===
          'completed';
  const fallbackExitCode =
    nodeExt.gateExitCode ??
    (typeof meta.exitCode === 'number' ? meta.exitCode : 0);
  const fallbackDurationMs =
    nodeExt.gateDurationMs ??
    (typeof meta.durationMs === 'number'
      ? meta.durationMs
      : node.durationMs ?? 0);
  const fallbackAttempt: GateAttemptTab = {
    index: 1,
    id: gateId || node.id,
    ...(gateName ? { name: gateName } : {}),
    command: gateCommand,
    passed: gatePassed,
    exitCode: fallbackExitCode,
    durationMs: fallbackDurationMs,
    outputTail: nodeExt.gateOutputTail ?? '',
    targetAgentIds: Array.isArray(nodeExt.gateTargetAgentIds)
      ? nodeExt.gateTargetAgentIds
      : [],
    ts: node.createdAt ?? '',
    statusLabel: gatePassed ? '通过' : '失败',
    label: `第 1 次 (${gatePassed ? '通过' : '失败'})`,
  };
  const list = attempts.length > 0 ? attempts : [fallbackAttempt];
  const selected =
    list.find((a) => `${a.id}#${a.index}` === gateAttemptKey) ??
    list[list.length - 1]!;
  const selectedGateKind = resolveGateKind({
    gateKind:
      selected.kind ?? nodeExt.gateKind ?? node.meta?.gateKind,
    kind: node.meta?.kind,
    name: selected.name ?? gateName,
    command: selected.command || gateCommand,
    title: node.title,
  });
  const selectedGateKindMeta = GATE_KIND_META[selectedGateKind];
  const targetAgents = selected.targetAgentIds
    .map((id) => agents.find((a) => a.id === id))
    .filter((a): a is AgentRunRecord => Boolean(a));

  return (
    <div className="stream-pane gate-detail-pane">
      <GateInfoCard node={node} />
      <div className="gate-detail-wrap">
        {list.length >= 2 && (
          <div
            className="attempt-tabs gate-attempt-tabs"
            role="tablist"
            aria-label="同名门禁历次执行"
          >
            {list.map((attempt) => {
              const key = `${attempt.id}#${attempt.index}`;
              const active = key === `${selected.id}#${selected.index}`;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`attempt-tab ${
                    attempt.passed ? 'pass' : 'fail'
                  } ${active ? 'active' : ''}`}
                  title={`${attempt.command} · exit ${attempt.exitCode} · ${formatGateDurationMs(attempt.durationMs)}${attempt.ts ? ` · ${attempt.ts}` : ''}`}
                  onClick={() => onGateAttemptKeyChange(key)}
                >
                  {attempt.label}
                </button>
              );
            })}
          </div>
        )}
        <div className="gate-detail-card">
          <div className="gate-detail-row">
            <span className="gate-detail-key">门禁命令</span>
            <code className="gate-detail-command" title={selected.command}>
              {selected.command || '（无命令记录）'}
            </code>
          </div>
          <div className="gate-detail-grid">
            <div className="gate-detail-metric">
              <span>门禁层级</span>
              <span
                className={`gate-kind-badge gate-kind-${selectedGateKind}`}
                title={`${selectedGateKindMeta.label}：${selectedGateKindMeta.description}`}
              >
                {selectedGateKindMeta.label}
              </span>
            </div>
            <div className="gate-detail-metric">
              <span>结论</span>
              <strong className={selected.passed ? 'ok' : 'bad'}>
                {selected.passed ? '门禁通过' : '门禁失败'}
              </strong>
            </div>
            <div className="gate-detail-metric">
              <span>退出码</span>
              <strong>{selected.exitCode}</strong>
            </div>
            <div className="gate-detail-metric">
              <span>耗时</span>
              <strong>{formatGateDurationMs(selected.durationMs)}</strong>
            </div>
            {selected.name && (
              <div className="gate-detail-metric">
                <span>门禁名</span>
                <strong title={selected.name}>{selected.name}</strong>
              </div>
            )}
          </div>
          {selected.targetAgentIds.length > 0 && (
            <div className="gate-detail-targets">
              <span className="gate-detail-key">检查目标 Agent</span>
              <div className="gate-target-list">
                {selected.targetAgentIds.map((id) => {
                  const matched = agents.find((a) => a.id === id);
                  const label = matched
                    ? formatAgentDisplayName({
                        displayName: (matched as AgentRunWithV110).displayName,
                        roleLabel: matched.roleLabel,
                        archetype: matched.archetype,
                        isInternalBoss: (matched as AgentRunWithV110)
                          .isInternalBoss,
                        id: matched.id,
                      })
                    : id;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="gate-target-chip"
                      disabled={!matched}
                      title={matched ? `点击直达 ${label}` : id}
                      onClick={() => {
                        if (!matched) return;
                        onSelectTargetAgent(matched.id);
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              {targetAgents.length > 0 && (
                <span className="gate-target-count">
                  共 {selected.targetAgentIds.length} 个检查目标
                </span>
              )}
            </div>
          )}
          <div className="gate-output-head">
            <span className="gate-output-title">
              门禁输出日志（完整失败原因）
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="overview-btn"
              onClick={() =>
                onOpenTextViewer(
                  `门禁输出 · ${
                    selected.name || selected.command || '0-Token 门禁'
                  }`,
                  selected.outputTail || '（本次门禁无输出日志）',
                  { mono: true },
                )
              }
              title="弹窗阅读完整门禁输出"
            >
              ⤢ 弹窗阅读
            </button>
            <button
              type="button"
              className="overview-btn"
              onClick={() =>
                onCopyText(
                  selected.outputTail || '',
                  '已复制门禁输出到剪贴板',
                )
              }
              title="一键复制完整门禁输出"
            >
              复制
            </button>
          </div>
          <pre
            className={`gate-output-block ${
              selected.passed ? 'pass' : 'fail'
            }`}
          >
            {selected.outputTail || '（本次门禁无输出日志）'}
          </pre>
        </div>
        <div className="gate-detail-hint">
          当前节点为 0-Token 确定性门禁，没有子 Agent 工具日志流；上方展示真实命令、退出码、耗时与完整失败输出。
        </div>
      </div>
    </div>
  );
}

/**
 * v2.2.0：当前流水线全部门禁记录的轻量覆盖视图（gateHistory 优先，老流水线回退 gates）。
 * 每条记录保留后端 kind（新字段）并交由 resolveGateKind 做历史数据兼容推断。
 */
export function collectGateCoverageGates(
  pipeline?: PipelineRecord | null,
): GateCoverageEntry[] {
  if (!pipeline) return [];
  const gates = pipeline.gates ?? [];
  const history = pipeline.gateHistory ?? [];
  const fullById = new Map(gates.map((gate) => [gate.id, gate]));
  type GateKindCarrier = {
    kind?: unknown;
    gateKind?: unknown;
    name?: unknown;
  };
  const extractKind = (
    ...sources: Array<GateKindCarrier | undefined>
  ): unknown => {
    for (const source of sources) {
      if (!source) continue;
      const raw = source.kind ?? source.gateKind;
      if (raw !== undefined && raw !== null && raw !== '') return raw;
    }
    return undefined;
  };
  if (history.length > 0) {
    return history.map((entry) => {
      const full = fullById.get(entry.id);
      const carrier = entry as unknown as GateKindCarrier;
      const fullCarrier = full as unknown as GateKindCarrier | undefined;
      return {
        passed: Boolean(entry.passed),
        name:
          (typeof carrier.name === 'string' ? carrier.name : '') ||
          full?.name ||
          '',
        command: String(entry.command ?? full?.command ?? ''),
        kind: extractKind(carrier, fullCarrier),
        gateKind: carrier.gateKind,
      };
    });
  }
  return gates.map((gate) => {
    const carrier = gate as unknown as GateKindCarrier;
    return {
      passed: Boolean(gate.passed),
      name: gate.name ?? '',
      command: gate.command ?? '',
      kind: extractKind(carrier),
      gateKind: carrier.gateKind,
    };
  });
}

/**
 * v2.2.1：0 门禁 / 浅门禁提醒统一口径（对齐后端口径）：
 * - 有代码改动且 0 门禁 → 「存在代码改动，尚未运行历史回归或功能验收门禁」；
 * - 有代码改动且仅通过 build / check → 「仅通过构建/基础检查，尚未验证历史回归与新功能」；
 * - 通过任一 regression / functional 门禁，或编码尚未结束（全部 running 且流水线仍 active）时不提醒。
 */
export function resolvePipelineGateCoverageNotice(
  gates: readonly GateCoverageEntry[],
  agents: AgentRunRecord[],
  pipelineStatus?: string,
): GateVerificationNotice {
  const codeChangeAgents = agents.filter(
    (agent) => (agent as AgentRunWithV110).isInternalBoss !== true,
  );
  return resolveGateVerificationNotice({
    gates,
    agents: codeChangeAgents,
    pipelineStatus,
  });
}

/**
 * v2.2.1：有代码改动但缺历史回归/功能验收门禁时的柔和琥珀提示
 * （0 门禁 / 仅通过构建检查分别精准提示；通过任一深层门禁后自动消失）。
 * 保持与迁移前完全一致的位置与样式（挂载在应用顶部横幅区域）。
 */
export function GateCoverageNotice({
  notice,
}: {
  notice: GateVerificationNotice;
}): React.ReactElement {
  return (
    <div
      className="gate-coverage-notice"
      role="status"
      title={
        notice.level === 'no_gate'
          ? '存在代码改动但尚未运行任何门禁；建议补充或通过历史回归、功能验收门禁后再收口。'
          : '当前通过的门禁仅覆盖构建 / 常规检查；建议补充或通过历史回归、功能验收门禁后再收口。'
      }
    >
      <span className="gate-coverage-notice-dot" aria-hidden="true" />
      <span className="gate-coverage-notice-text">
        {notice.message}
      </span>
    </div>
  );
}
