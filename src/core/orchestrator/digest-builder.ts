import type {
  AgentEvent,
  AgentRunRecord,
  AgentRunStatus,
  GateKind,
  HostTokenSource,
  PipelineBillingSummary,
  PipelineEvalReport,
  PipelineRecord,
  RatioBreakdown,
  WorkbenchConfig,
} from '../../shared/types.js';
import {
  normalizeWorkflowPresets,
  resolveActiveWorkflowPresetId,
} from '../defaults.js';
import { hasSubstantiveCodeChange, resolveGateKind } from '../evaluator.js';
import { fallbackDisplayNameForAgent } from '../naming.js';
import { synthesizeAgentDigest, synthesizePipelineDigest } from '../sessions.js';
import { defaultInternalBossDisplayName } from './boss-coordinator.js';

/* ------------------ 流水线摘要 / 团队花名册 / 门禁分层统计（0-Token 纯函数） ------------------ */

/**
 * 跨进程幽灵 running 阈值（毫秒）：非本进程 activeHandles 管理的 running 节点
 * 超过此时间无任何更新（或已有 finishedAt）时，视为陈旧僵尸，不计入活跃运行中计数。
 */
export const STALE_RUNNING_AGENT_MS = 5 * 60 * 1000;

export interface EffectiveRunningOptions {
  /** 当前进程真实持有存活句柄的 agentId 集合（本进程管理的运行中节点永远算活跃） */
  activeAgentIds?: ReadonlySet<string>;
  nowMs?: number;
}

/** 判断子 Agent 是否真正处于活跃运行中（排除跨进程僵尸 running 状态） */
export function isAgentEffectivelyRunning(
  agent: AgentRunRecord,
  options: EffectiveRunningOptions = {},
): boolean {
  if (!agent || agent.status !== 'running') return false;
  if (options.activeAgentIds?.has(agent.id)) return true;
  if (
    agent.finishedAt ||
    (typeof (agent as unknown as Record<string, unknown>).completedAt ===
      'string' &&
      String((agent as unknown as Record<string, unknown>).completedAt).trim())
  ) {
    return false;
  }
  const updatedMs = Date.parse(agent.updatedAt || agent.createdAt || '');
  if (!Number.isFinite(updatedMs)) return false;
  const nowMs = options.nowMs ?? Date.now();
  return nowMs - updatedMs <= STALE_RUNNING_AGENT_MS;
}

/**
 * 统一流水线主/子账单计算辅助函数（纯函数，0-Token）：
 * - pinhaofanTokens：所有 costTier !== 'strong' 的便宜/标准子 Agent Token 之和；
 * - strongSubAgentTokens：所有 costTier === 'strong' 的子 Agent Token 之和；
 * - primaryHostTokens：主会话外部宿主自身 Token；
 * - hostTokens = primaryHostTokens + strongSubAgentTokens；
 * - totalTokens = hostTokens + pinhaofanTokens；
 * - hostRatio / savedRatio 按总量实时折算（无消耗时为 0）；
 * - runningAgents：按活跃运行态口径统计（可传入 activeAgentIds 排除跨进程僵尸）.
 */
export function computePipelineBilling(
  pipeline: PipelineRecord,
  agents: AgentRunRecord[],
  options: EffectiveRunningOptions = {},
): PipelineBillingSummary {
  const primaryHostTokens =
    (pipeline.primaryHostMetrics?.inputTokens ?? 0) +
    (pipeline.primaryHostMetrics?.outputTokens ?? 0);
  let pinhaofanTokens = 0;
  let strongSubAgentTokens = 0;
  let runningAgents = 0;
  for (const agent of agents) {
    const tokens =
      (agent.metrics?.inputTokens ?? 0) + (agent.metrics?.outputTokens ?? 0);
    if (agent.costTier === 'strong') {
      strongSubAgentTokens += tokens;
    } else {
      pinhaofanTokens += tokens;
    }
    if (isAgentEffectivelyRunning(agent, options)) runningAgents += 1;
  }
  const hostTokens = primaryHostTokens + strongSubAgentTokens;
  const totalTokens = hostTokens + pinhaofanTokens;
  const hostRatio = totalTokens > 0 ? hostTokens / totalTokens : 0;
  const savedRatio = totalTokens > 0 ? pinhaofanTokens / totalTokens : 0;
  let hostTokenSource: HostTokenSource;
  if (pipeline.primaryHostTokenSource) {
    hostTokenSource = pipeline.primaryHostTokenSource;
  } else if (primaryHostTokens > 0) {
    hostTokenSource = 'mcp_baseline';
  } else {
    hostTokenSource = 'unlinked';
  }
  const hostCacheHitRate = pipeline.primaryHostMetrics?.cacheHitRate;
  return {
    hostTokens,
    primaryHostTokens,
    ...(pipeline.primaryHostSessionTotalTokens !== undefined
      ? { sessionTotalHostTokens: pipeline.primaryHostSessionTotalTokens }
      : {}),
    pinhaofanTokens,
    totalTokens,
    hostRatio,
    savedRatio,
    hostTokenSource,
    ...(typeof hostCacheHitRate === 'number' ? { hostCacheHitRate } : {}),
    ...(pipeline.hostKind ? { hostKind: pipeline.hostKind } : {}),
    agentCount: agents.length,
    runningAgents,
  };
}

const ROSTER_STATUS_LABELS: Record<AgentRunStatus, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_host: '等待主控处理',
  paused: '已暂停',
  completed: '执行结束',
  failed: '失败',
  aborted: '已中止',
};

/** 花名册里的外部主展示名（与 DAG 外部主 harness 口径一致） */
function rosterHostLabel(hostKind?: string): string {
  const raw = (hostKind ?? '').trim();
  const kind = raw.toLowerCase();
  if (kind.includes('codex')) return 'Codex';
  if (kind.includes('antigravity')) return 'Antigravity';
  if (kind === 'external-manager') return '外部主 Agent';
  return raw || '宿主主会话';
}

function sortAgentsByCreatedAt(agents: AgentRunRecord[]): AgentRunRecord[] {
  return [...agents].sort((a, b) => {
    const ta = Date.parse(a.createdAt ?? '');
    const tb = Date.parse(b.createdAt ?? '');
    const diff = (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0);
    if (diff !== 0) return diff;
    return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
  });
}

/**
 * v1.6.0：生成紧凑 1~2 行团队花名册（全员互知人名，0-Token 纯函数）：
 * - 标注外部主、内部主（未激活真实 Boss 时为 项目经理-Max）与流水线内各子 Agent 的拟人名/阶段/状态；
 * - 传入 currentAgentId 时追加「你的称呼：xxx」，让子 Agent 明确自己的拟人名。
 */
export function buildTeamRosterSummary(
  pipeline: PipelineRecord,
  agents: AgentRunRecord[],
  bossAgent?: AgentRunRecord | null,
  currentAgentId?: string,
): string {
  const hostLabel = rosterHostLabel(pipeline.hostKind);
  const bossRecord =
    bossAgent ?? agents.find((agent) => agent.isInternalBoss === true);
  const bossName =
    (typeof bossRecord?.displayName === 'string' && bossRecord.displayName.trim()) ||
    defaultInternalBossDisplayName();
  const usedNames: string[] = [];
  const memberParts: string[] = [];
  let currentName: string | undefined;
  for (const agent of sortAgentsByCreatedAt(agents)) {
    if (
      agent.isInternalBoss === true ||
      (bossRecord && agent.id === bossRecord.id)
    ) {
      continue;
    }
    const displayName = fallbackDisplayNameForAgent(agent, usedNames);
    usedNames.push(displayName);
    if (currentAgentId && agent.id === currentAgentId) {
      currentName = displayName;
    }
    const statusLabel = ROSTER_STATUS_LABELS[agent.status] ?? agent.status;
    memberParts.push(`${displayName}(${agent.phase}/${statusLabel})`);
  }
  const members =
    memberParts.length > 0 ? memberParts.join('、') : '暂无已派发子 Agent';
  const head = `团队花名册：外部主(${hostLabel}) | 内部主=${bossName} | 成员：${members}`;
  return currentName ? `${head}；你的称呼：${currentName}` : head;
}

/** v1.6.0：供 pipeline_digest 展示的团队花名册段落（内部主 + 每个子 Agent 拟人名与 ID） */
export function formatTeamRosterDigestSection(
  pipeline: PipelineRecord,
  agents: AgentRunRecord[],
): string {
  const bossAgent = agents.find((agent) => agent.isInternalBoss === true);
  const bossName =
    (typeof bossAgent?.displayName === 'string' && bossAgent.displayName.trim()) ||
    defaultInternalBossDisplayName();
  const lines: string[] = [
    '\n\n## 团队花名册（全员互知人名）',
    `内部主：${bossName} | 外部主：${rosterHostLabel(pipeline.hostKind)}`,
  ];
  const usedNames: string[] = [];
  const children = sortAgentsByCreatedAt(agents).filter(
    (agent) => agent.isInternalBoss !== true,
  );
  for (const agent of children.slice(0, 12)) {
    const displayName = fallbackDisplayNameForAgent(agent, usedNames);
    usedNames.push(displayName);
    const statusLabel = ROSTER_STATUS_LABELS[agent.status] ?? agent.status;
    lines.push(
      `- [${agent.status}] ${displayName} (${agent.id}) | ${agent.phase}/${statusLabel}`,
    );
  }
  if (children.length > 12) {
    lines.push(`- …另有 ${children.length - 12} 个子 Agent`);
  }
  return lines.join('\n');
}

/**
 * v1.4.0：读取当前激活流程预设并生成紧凑步骤指引（1~2 行），
 * 过滤 enabled === false 的步骤，供主 AI 在创建/查看流水线时自动遵循总控拖拽的流程预设。
 */
export function formatActiveWorkflowPresetHint(
  config: WorkbenchConfig,
): string | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const presets = normalizeWorkflowPresets(config.workflowPresets);
  const activeId = resolveActiveWorkflowPresetId(
    presets,
    config.activeWorkflowPresetId,
  );
  const preset = presets.find((item) => item.id === activeId);
  if (!preset) return undefined;
  const steps = preset.steps.filter((step) => step.enabled !== false);
  if (steps.length === 0) return undefined;
  const chain = steps
    .map((step, index) => {
      const pattern = step.taskPattern ? `/${step.taskPattern}` : '';
      return `${index + 1}. ${step.label}(${step.phase}${pattern})`;
    })
    .join(' → ');
  return `当前激活流程预设「${preset.name}」：${chain}`;
}

/** v2.2.0：生成紧凑的门禁分层统计与防伪门禁提示（纯字符串拼接，0 Token） */
export function buildGateTierDigest(
  pipeline: PipelineRecord,
  agents: AgentRunRecord[],
): string {
  const gates = pipeline.gates ?? [];
  const lines: string[] = [];
  const passedByKind: Record<GateKind, number> = {
    build: 0,
    regression: 0,
    functional: 0,
    check: 0,
  };
  for (const gate of gates) {
    if (!gate.passed) continue;
    passedByKind[resolveGateKind(gate)] += 1;
  }
  if (gates.length > 0) {
    const parts = [
      `构建 ${passedByKind.build}`,
      `历史回归 ${passedByKind.regression}`,
      `功能验收 ${passedByKind.functional}`,
    ];
    if (passedByKind.check > 0) parts.push(`基础检查 ${passedByKind.check}`);
    lines.push(`- 门禁分层：${parts.join(' · ')}`);
  }
  if (hasSubstantiveCodeChange(agents)) {
    const verified =
      passedByKind.regression > 0 || passedByKind.functional > 0;
    if (!verified) {
      lines.push(
        '- ⚠️ 已有代码改动但尚未通过历史回归或功能验收（禁止仅凭 build 宣称完成）',
      );
    }
  }
  return lines.join('\n');
}

/** 构造已汇报主 AI 处理的失败根因段落（供 pipeline_digest 使用） */
export function buildHostReportDigestSection(
  report: PipelineRecord['pendingHostReport'],
): string {
  if (!report) return '';
  const target =
    report.diagnosis && report.diagnosis.recoverable
      ? '重试耗尽 / 等待决策'
      : '不可自愈 / 等待决策';
  const lines = [
    '\n\n## 已汇报主 AI 处理的失败根因（请主 AI 决策）',
    `- 节点：${report.nodeId}${report.agentId && report.agentId !== report.nodeId ? `（agent=${report.agentId}）` : ''}`,
    `- 原因：${report.reason}`,
  ];
  if (report.diagnosis) {
    lines.push(`- 根因分类：${report.diagnosis.category} · ${report.diagnosis.title}`);
    if (report.diagnosis.detail) {
      lines.push(`- 真实错误：${report.diagnosis.detail.slice(0, 300)}`);
    }
    lines.push(
      `- 建议动作：${report.diagnosis.suggestedAction} | 可自愈：${report.diagnosis.recoverable ? '是' : '否'} | ${target}`,
    );
  }
  lines.push(
    '- 处置指引：已汇报主 AI 处理（未擅自切换强模型）；可选择 `resume` 续跑、`retry` 重试或人工介入。',
  );
  return lines.join('\n');
}

/** 组装流水线压缩简报（基础简报 + 门禁分层 + 失败汇报 + 内部主记忆 + 团队花名册） */
export function buildPipelineDigest(params: {
  pipeline: PipelineRecord;
  agents: AgentRunRecord[];
  ratio: RatioBreakdown;
  bossMemory?: string;
}): string {
  const { pipeline, agents, ratio } = params;
  const baseDigest = synthesizePipelineDigest({ pipeline, agents, ratio });
  // v2.2.0：门禁分层统计与防伪门禁提示（有门禁时展示分层计数；有代码改动却缺回归/功能验收时附提示）
  const gateTierDigest = buildGateTierDigest(pipeline, agents);
  const digestWithGateTier = gateTierDigest
    ? `${baseDigest}\n${gateTierDigest}`
    : baseDigest;
  // v1.6.0：全员互知人名——摘要中带出内部主（项目经理-Max）与各子 Agent 拟人化名称
  const rosterSection = formatTeamRosterDigestSection(pipeline, agents);
  const reportSection = buildHostReportDigestSection(pipeline.pendingHostReport);
  // 主 AI 已通过 pipeline_wait / pipeline_digest 看到结构化根因指引，限制总长度
  const hostReportBudget = reportSection
    ? Math.max(0, 1600 - reportSection.length)
    : 1200;
  const bossMemory = params.bossMemory;
  const composeBoss = (base: string): string => {
    if (!bossMemory) return `${base}${reportSection}`;
    const sectionHeader = '\n\n## 内部主 Agent 需求与进展记忆\n\n';
    const budget = Math.max(0, hostReportBudget - sectionHeader.length);
    const clipped = bossMemory.slice(0, budget);
    return `${base}${reportSection}${sectionHeader}${clipped}`;
  };
  if (!bossMemory && !reportSection) return `${digestWithGateTier}${rosterSection}`;
  return `${composeBoss(digestWithGateTier)}${rosterSection}`;
}

/** 生成流水线交接总结 Markdown（复用流水线简报 + 子 Agent 摘要 + 门禁 + 测评） */
export function buildPipelineSummaryMarkdown(params: {
  pipeline: PipelineRecord;
  agents: AgentRunRecord[];
  events: AgentEvent[];
  digest: string;
  evalReport?: PipelineEvalReport;
  closeReason?: string;
}): string {
  const { pipeline, agents, events } = params;
  const eventsByAgent = new Map<string, AgentEvent[]>();
  for (const ev of events) {
    const list = eventsByAgent.get(ev.agentId);
    if (list) list.push(ev);
    else eventsByAgent.set(ev.agentId, [ev]);
  }

  const lines: string[] = [];
  lines.push(`# AgentSidecar 流水线交接总结：${pipeline.title}`);
  lines.push('');
  lines.push(`- 流水线 ID：${pipeline.id}`);
  lines.push(`- 状态：${pipeline.status}`);
  lines.push(`- 工作目录：${pipeline.cwd}`);
  lines.push(`- 档位：${pipeline.profileId}`);
  lines.push(`- 收口时间：${new Date().toISOString()}`);
  lines.push(`- 退出原因：${params.closeReason?.trim() || '未指定（正常收口）'}`);
  lines.push('');

  lines.push('## 流水线简报');
  lines.push('');
  lines.push(params.digest);
  lines.push('');

  lines.push('## 子 Agent 摘要');
  lines.push('');
  if (agents.length === 0) {
    lines.push('- （无子 Agent）');
    lines.push('');
  } else {
    for (const agent of agents) {
      lines.push(synthesizeAgentDigest(agent, eventsByAgent.get(agent.id) ?? []));
      lines.push('');
    }
  }

  const touchedFiles = Array.from(
    new Set(events.map((e) => e.filePath).filter((f): f is string => Boolean(f))),
  );
  lines.push('## 涉及文件');
  lines.push('');
  if (touchedFiles.length === 0) {
    lines.push('- （无文件变更记录）');
  } else {
    for (const file of touchedFiles) lines.push(`- ${file}`);
  }
  lines.push('');

  lines.push('## 门禁结果');
  lines.push('');
  if (pipeline.gates.length === 0) {
    lines.push('- （未执行门禁）');
  } else {
    for (const gate of pipeline.gates) {
      lines.push(
        `- ${gate.passed ? 'PASS' : 'FAIL'} ${gate.name} (exit=${gate.exitCode}, ${Math.round(gate.durationMs / 1000)}s)`,
      );
      if (!gate.passed && gate.outputTail.trim()) {
        lines.push('  ```');
        for (const row of gate.outputTail.trim().slice(-600).split(/\r?\n/)) {
          lines.push(`  ${row}`);
        }
        lines.push('  ```');
      }
    }
  }
  lines.push('');

  lines.push('## 0-Token 测评');
  lines.push('');
  const evalReport = params.evalReport;
  if (!evalReport) {
    lines.push('- （测评未开启或暂无测评报告）');
  } else {
    lines.push(`- 总分：${evalReport.overallScore}/100（${evalReport.grade} 档）`);
    if (evalReport.alerts.length > 0) {
      lines.push(`- 告警：${evalReport.alerts.join('；')}`);
    }
    if (evalReport.suggestions.length > 0) {
      lines.push(`- 优化建议：${evalReport.suggestions.join('；')}`);
    }
  }

  return lines.join('\n') + '\n';
}
