import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterProbeStatus,
  AgentEvent,
  AgentPhase,
  AgentRunRecord,
  AgentRunStatus,
  AnalyticsReport,
  BossSessionState,
  CostTier,
  CustomCliSpec,
  DagEdgeKind,
  ErrorCategory,
  ExternalSessionSummary,
  FailureDiagnosis,
  GateCheckResult,
  GateKind,
  GitFileChange,
  GlobalOverviewPayload,
  HostKind,
  HostTokenSource,
  InboxMessage,
  LegacyMergeResult,
  LifecycleScanReport,
  MessageDeliveryMode,
  MessageSender,
  OpenAiCompatSpec,
  PermissionMode,
  PipelineCleanupOptions,
  PipelineCleanupResult,
  PipelineCloseResult,
  PipelinePhase,
  PipelineBillingSummary,
  PipelineRecord,
  PipelineEvalReport,
  PipelineResumeResult,
  RatioBreakdown,
  RatioProfile,
  RatioProfileId,
  ReasoningEffort,
  RetentionConfig,
  RetryPolicyConfig,
  RoleSpec,
  RuntimeGuardConfig,
  SessionCandidate,
  SessionMonitorEntry,
  TaskPattern,
  TelemetryConfig,
  TelemetryExportResult,
  TraceEvalPayload,
  UsageMetrics,
  WorkbenchConfig,
  WorkbenchSnapshot,
  WorkflowPreset,
  WorkflowPresetStep,
} from '../shared/types.js';
import { inferGateKind, TELEMETRY_SCHEMA_VERSION } from '../shared/types.js';
import { AdapterRegistry, type WorkerAdapter, type WorkerRunHandle } from '../adapters/registry.js';
import { APP_VERSION } from '../shared/version.js';
import { CustomCliAdapter } from '../adapters/custom-cli.js';
import {
  BUILTIN_CLI_RECIPES,
  LOCAL_CLI_FALLBACK_PRIORITY,
  getBuiltinCliRecipe,
  getCliInstallInfo,
  probeAdapters,
} from '../adapters/probe.js';
import { resolveLegacyMergeDir } from '../shared/paths.js';
import { CodexAdapter } from '../adapters/codex.js';
import { DshAdapter } from '../adapters/dsh.js';
import { HostDelegatedAdapter } from '../adapters/host-delegated.js';
import { OpenAICompatAdapter } from '../adapters/openai-compat.js';
import { ReasonixAdapter } from '../adapters/reasonix.js';
import { getGitFileChanges, ShellGateRunner, type GateRunner } from './gates.js';
import {
  classifyErrorCategory,
  computeAnalyticsReport,
  exportTelemetryBundle,
  mergeLegacyDataDir,
} from './analytics.js';
import {
  createDefaultHostProbeRegistry,
  isAntigravityConversationRunning,
  lookupAntigravityConversationTitle,
  refreshAntigravityConversationTitles,
  resolveHostConversationTitle,
  type HostProbeRegistry,
} from './host-probe.js';
import {
  DEFAULT_ACTIVE_WORKFLOW_PRESET_ID,
  DEFAULT_RETENTION,
  DEFAULT_ROLES,
  DEFAULT_RUNTIME,
  MAX_CUSTOM_WORKFLOW_PRESETS,
  WORKFLOW_PRESET_VALID_TASK_PATTERNS,
  createDefaultWorkflowPresets,
  findWorkflowPreset,
  normalizeRetention,
  normalizeRetryPolicy,
  normalizeRuntime,
  normalizeTelemetry,
  normalizeWorkflowPresets,
  resolveActiveWorkflowPresetId,
} from './defaults.js';
import { buildPipelineDag, HUMAN_CHAT_DISABLED_REASON } from './dag.js';
import {
  ROLE_NAME_POOLS,
  assignAgentDisplayName,
  fallbackDisplayNameForAgent,
  normalizeHarnessLabel,
} from './naming.js';
import {
  diagnoseAgentFailure,
  formatFailureDiagnosis,
  resolveRetryPolicy,
} from './failure-diagnosis.js';
import {
  executeSafeLifecycleCleanup,
  scanPipelineLifecycle,
  type LifecycleCleanupResult,
} from './lifecycle.js';
import {
  buildBugReportDraft,
  type BugReportDraftResult,
} from './diagnostics.js';
import {
  PipelineEvaluator,
  buildCrossSessionMonitor,
  hasSubstantiveCodeChange,
  resolveGateKind,
} from './evaluator.js';
import { PromptPipeline } from './prompt-pipeline.js';
import { computeRatioBreakdown, resolveRoleForPhase } from './routing.js';
import {
  estimateTokensFromBytes,
  evaluatePrimaryHostSupervision,
  measureConversationTranscriptBytes,
  type SupervisorStatus,
} from './supervisor.js';
import {
  AntigravitySessionSource,
  CodexSessionSource,
  PinhaofanSessionSource,
  ReasonixSessionSource,
  SessionHub,
  synthesizeAgentDigest,
  synthesizePipelineDigest,
} from './sessions.js';
import { JsonlRunStore, type RunStore } from './store.js';
import { PipelineTracer } from './tracer.js';
import { applyLocalPluginUpgrade } from './updater.js';

export type { HostKind, PipelineCleanupOptions };

export interface OrchestratorOptions {
  store?: RunStore;
  adapters?: AdapterRegistry;
  promptPipeline?: PromptPipeline;
  gateRunner?: GateRunner;
  version?: string;
  /** 默认宿主类型（如 'antigravity' / 'codex'），供 createPipeline 缺省 hostKind 时使用 */
  defaultHostKind?: string;
  /** 可选覆盖 Antigravity brain 根目录（单测注入临时目录用），缺省走系统默认路径 */
  brainRoot?: string;
  /** 可选覆盖 Codex sessions 根目录（单测注入临时目录用），缺省走 CODEX_HOME/~/.codex */
  codexSessionsRoot?: string;
  /** 可选覆盖跨宿主主会话探针注册表（开闭原则：默认注册 Antigravity + Codex） */
  hostProbes?: HostProbeRegistry;
  /**
   * 为 true 时跳过构造期的孤儿运行态回收：
   * 多宿主共享同一 dataDir 时，次级 MCP 实例绝不能把主实例正在运行的子 Agent 或内部主 Agent 状态误回收。
   */
  skipOrphanReconcile?: boolean;
  /** v1.0.0：节点级自动重试的短退避延迟（毫秒），默认 1500，单测可注入短延迟 */
  autoRetryBackoffMs?: number;
}

/** 自治闭环默认最大修复轮数 */
export const DEFAULT_AUTONOMOUS_MAX_REPAIR_ROUNDS = 2;
/** 自治闭环最大修复轮数上限 */
export const MAX_AUTONOMOUS_REPAIR_ROUNDS_LIMIT = 5;

/** 归一化自治闭环最大修复轮数：默认 2，上限 5 */
export function normalizeMaxRepairRounds(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_AUTONOMOUS_MAX_REPAIR_ROUNDS;
  }
  return Math.min(Math.max(Math.trunc(value), 0), MAX_AUTONOMOUS_REPAIR_ROUNDS_LIMIT);
}

/** 自治闭环默认最大自动审核轮数 */
export const DEFAULT_AUTONOMOUS_MAX_REVIEW_ROUNDS = 1;
/** 自治闭环最大自动审核轮数上限 */
export const MAX_AUTONOMOUS_REVIEW_ROUNDS_LIMIT = 3;

/** 归一化自治闭环最大自动审核轮数：默认 1，上限 3，允许 0 关闭 */
export function normalizeMaxReviewRounds(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_AUTONOMOUS_MAX_REVIEW_ROUNDS;
  }
  return Math.min(
    Math.max(Math.trunc(value), 0),
    MAX_AUTONOMOUS_REVIEW_ROUNDS_LIMIT,
  );
}

/**
 * v1.6.0：内部主 Agent 默认拟人名（未激活真实 Boss 时固定为 项目经理-Max），
 * 与 DAG 中 internal_boss 虚拟节点的展示名保持同一真源口径。
 */
export function defaultInternalBossDisplayName(): string {
  const pool = ROLE_NAME_POOLS.boss;
  return `${pool.prefix}-${pool.names[0] ?? 'Max'}`;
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

/** 自治闭环启动结果（审核闭环状态由后台异步原地回填） */
export interface AutonomousLoopResult {
  pipeline: PipelineRecord;
  initialAgentId: string;
  reviewEnabled?: boolean;
  reviewRoundsUsed?: number;
  reviewPassed?: boolean;
  reviewAgentIds?: string[];
  reviewVerdictSummary?: string;
  waitingHostReview?: boolean;
}

/** 0-Token 审核结论 */
export interface ReviewVerdict {
  passed: boolean;
  blockingFindings: string;
  reason: string;
}

const REVIEW_VERDICT_PASS_PATTERN = /VERDICT\s*[:：]\s*PASS\b/i;
const REVIEW_VERDICT_REJECT_PATTERN = /VERDICT\s*[:：]\s*REJECT\b/i;
const REVIEW_NEGATION_PREFIX_PATTERN =
  /^(?:无|没有|未发现|未检测到|未见|不存在|暂无|零|0\s*(?:个|项|条)?|none\b|no\b|n\/a\b)/iu;
const REVIEW_NEGATION_FOLLOW_PATTERN =
  /^(?:[\s:：,，。.;；\-—]*(?:任何|明显|实质性|严重|阻塞性?|阻断性?)?[\s]*)?(?:P[01](?:\s*[\/、,，和与&]\s*P[01])?|阻塞|阻断|缺陷|问题|发现|异常|项|条|个|\bblocking\b|\bfindings?\b|$)/iu;
const REVIEW_P0P1_ITEM_PATTERN =
  /^(?:P[01](?:\s*[\/、,，和与&]\s*P[01])?)(?=\s|[:：\-—.|*）)\]】]|$)/iu;
const REVIEW_P0P1_LABEL_PATTERN =
  /^(?:(?:阻塞性?|阻断性?)?(?:缺陷|问题|清单|项)(?:清单)?|blocking\s+findings?|findings?)[\s:：\-—]*/iu;

/** 判断 P0/P1 条目内容是否为“无 / 没有 / 0 个”等否定表述 */
function isNegatedReviewContent(raw: string): boolean {
  const cleaned = raw
    .trim()
    .replace(/^[\s:：\-—*•·|]+/, '')
    .replace(/^[（(\[【]\s*/, '')
    .replace(/[）)\]】]\s*$/, '')
    .trim();
  if (!cleaned) return true;
  const prefix = REVIEW_NEGATION_PREFIX_PATTERN.exec(cleaned);
  if (!prefix) return false;
  const rest = cleaned.slice(prefix[0].length);
  return REVIEW_NEGATION_FOLLOW_PATTERN.test(rest);
}

/** 去掉标题 / 列表 / 加粗等 Markdown 装饰，便于识别 P0/P1 条目行 */
function stripReviewMarkdownDecorations(line: string): string {
  let s = line.trim();
  s = s.replace(/^#{1,6}\s*/, '');
  s = s.replace(/^(?:[-*+•·]|\d+[.)、])\s+/, '');
  s = s.replace(/^(?:\*\*|__|\[)+/, '');
  return s.trim();
}

/**
 * 0-Token 审核结论解析器（纯函数）：
 * 1. 明确的 VERDICT: PASS（且不含 VERDICT: REJECT）直接通过；
 * 2. 明确的 VERDICT: REJECT 直接打回；
 * 3. 否则智能检测是否存在实质性 P0/P1 阻塞条目，排除“无 P0/P1 / 0 个 P0 / 无阻塞项”等否定句；
 *    未发现阻塞项时默认通过。
 */
export function parseReviewVerdict(text: string): ReviewVerdict {
  const raw = typeof text === 'string' ? text : '';
  const hasPass = REVIEW_VERDICT_PASS_PATTERN.test(raw);
  const hasReject = REVIEW_VERDICT_REJECT_PATTERN.test(raw);

  const lines = raw.split(/\r?\n/);
  const findings: string[] = [];
  let pending:
    | { markerLine: string; contentLines: string[] }
    | undefined = undefined;

  const flushPending = (): void => {
    if (!pending) return;
    const significant = pending.contentLines.filter((l) => l.trim().length > 0);
    const nonNegated = significant.filter(
      (l) => !isNegatedReviewContent(stripReviewMarkdownDecorations(l)),
    );
    if (nonNegated.length > 0) {
      findings.push(`${pending.markerLine}\n${nonNegated.join('\n')}`);
    }
    pending = undefined;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const isHeading = /^#{1,6}\s/.test(trimmed);
    const cleaned = stripReviewMarkdownDecorations(rawLine);
    const markerMatch = REVIEW_P0P1_ITEM_PATTERN.exec(cleaned);
    if (markerMatch) {
      flushPending();
      let rest = cleaned
        .slice(markerMatch[0].length)
        .replace(/^[\s:：\-—*•·|）)\]]+/, '')
        .trim();
      const labelMatch = REVIEW_P0P1_LABEL_PATTERN.exec(rest);
      if (labelMatch) {
        rest = rest
          .slice(labelMatch[0].length)
          .replace(/^[\s:：\-—*•·|）)\]]+/, '')
          .trim();
      }
      if (!rest) {
        pending = { markerLine: cleaned.trim(), contentLines: [] };
        continue;
      }
      if (!isNegatedReviewContent(rest)) {
        findings.push(rawLine.trim());
      }
      continue;
    }
    if (pending) {
      if (isHeading) {
        flushPending();
        continue;
      }
      if (!trimmed) continue;
      pending.contentLines.push(rawLine);
    }
  }
  flushPending();

  if (hasPass && !hasReject) {
    return {
      passed: true,
      blockingFindings: '',
      reason: '审核结论明确输出 VERDICT: PASS',
    };
  }
  if (hasReject) {
    const blocking =
      findings.join('\n').trim() || raw.trim().slice(0, 1500);
    return {
      passed: false,
      blockingFindings: blocking.slice(0, 2000),
      reason: '审核结论明确输出 VERDICT: REJECT',
    };
  }
  if (findings.length > 0) {
    return {
      passed: false,
      blockingFindings: findings.join('\n').trim().slice(0, 2000),
      reason: `检测到 ${findings.length} 条实质性 P0/P1 阻塞缺陷`,
    };
  }
  return {
    passed: true,
    blockingFindings: '',
    reason: '未检测到 P0/P1 阻塞缺陷，默认通过',
  };
}

/**
 * v1.2.0：从审核子 Agent 总结中解析「明确」审核结论：
 * - 明确输出 VERDICT: REJECT，或存在实质性 P0/P1 阻塞缺陷 → 'reject'；
 * - 明确输出 VERDICT: PASS（且非 REJECT）→ 'pass'；
 * - 其余情况（未明确输出结论且无 P0/P1 缺陷）→ undefined（不落盘）。
 */
export function resolveExplicitReviewVerdict(
  summary: string,
): 'pass' | 'reject' | undefined {
  const text = typeof summary === 'string' ? summary.trim() : '';
  if (!text) return undefined;
  const hasReject = REVIEW_VERDICT_REJECT_PATTERN.test(text);
  const hasPass = REVIEW_VERDICT_PASS_PATTERN.test(text);
  const verdict = parseReviewVerdict(text);
  if (hasReject || verdict.blockingFindings.trim().length > 0) return 'reject';
  if (hasPass) return 'pass';
  return undefined;
}

/** v1.3.0：审核原因摘要最大长度（字符） */
export const REVIEW_REASON_MAX_CHARS = 240;

/** 清洗审核文本中的 Markdown 装饰符号与多余空白 */
function cleanReviewReasonText(input: string): string {
  let s = typeof input === 'string' ? input : '';
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/\r/g, '');
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/^[ \t]*(?:[-*+•·]|\d+[.)、])[ \t]+/gm, '');
  s = s.replace(/^[\s>*_`~|#>]+/gm, '');
  s = s.replace(/[\s*_`~|]+$/gm, '');
  s = s.replace(/[ \t]+/g, ' ');
  s = s.replace(/\n{2,}/g, '\n');
  return s.trim();
}

/** 从门禁/审核文本中提取第一条实质性阻塞条目摘要（跳过标题与 VERDICT 行） */
function firstBlockingFindingSummary(blockingFindings: string): string {
  const rawLines = typeof blockingFindings === 'string' ? blockingFindings.split(/\r?\n/) : [];
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed)) continue;
    if (/^VERDICT\s*[:：]/i.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    const cleaned = cleanReviewReasonText(trimmed).replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    if (!/[\p{L}\p{N}]/u.test(cleaned)) continue;
    return cleaned;
  }
  return '';
}

/** 提取结论正文首句（跳过 VERDICT 行与标题行） */
function firstConclusionSentence(text: string): string {
  const cleaned = cleanReviewReasonText(text);
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^VERDICT\s*[:：]/i.test(line)) continue;
    const match = /[^。！？!?；;]+[。！？!?；;]?/.exec(line);
    const sentence = (match ? match[0] : line).trim();
    if (sentence && /[\p{L}\p{N}]/u.test(sentence)) return sentence;
  }
  return '';
}

/**
 * v1.3.0：从审核子 Agent 总结中提取简洁审核原因摘要（<= 240 字，清洗多余 Markdown 符号）：
 * 优先取 P0/P1 阻塞条目摘要，其次 verdict.reason，最后结论正文首句。
 */
export function extractReviewReason(summary: string): string {
  const text = typeof summary === 'string' ? summary : '';
  if (!text.trim()) return '';
  const verdict = parseReviewVerdict(text);
  const candidates: string[] = [];
  const blocking = verdict.blockingFindings.trim();
  if (blocking) {
    const firstFinding = firstBlockingFindingSummary(blocking);
    if (firstFinding) candidates.push(firstFinding);
  }
  if (verdict.reason) {
    const cleanedReason = cleanReviewReasonText(verdict.reason)
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanedReason) candidates.push(cleanedReason);
  }
  const conclusion = firstConclusionSentence(text);
  if (conclusion) candidates.push(conclusion);
  for (const candidate of candidates) {
    const oneLine = candidate.replace(/\s+/g, ' ').trim();
    if (!oneLine) continue;
    if (oneLine.length <= REVIEW_REASON_MAX_CHARS) return oneLine;
    return `${oneLine.slice(0, REVIEW_REASON_MAX_CHARS - 1).trimEnd()}…`;
  }
  return '';
}

/** 汇总自治闭环门禁：支持多门禁数组，兼容原有单 gateName/gateCommand 入参 */
function normalizeAutonomousGates(input: {
  gateName?: string;
  gateCommand?: string;
  gateCommands?: Array<{ name: string; command: string }>;
}): Array<{ name: string; command: string }> {
  const gates: Array<{ name: string; command: string }> = [];
  if (Array.isArray(input.gateCommands)) {
    for (const gate of input.gateCommands) {
      if (!gate || typeof gate.name !== 'string' || typeof gate.command !== 'string') {
        continue;
      }
      const name = gate.name.trim();
      const command = gate.command.trim();
      if (!name || !command) continue;
      gates.push({ name, command });
    }
  }
  if (
    gates.length === 0 &&
    typeof input.gateName === 'string' &&
    input.gateName.trim() &&
    typeof input.gateCommand === 'string' &&
    input.gateCommand.trim()
  ) {
    gates.push({
      name: input.gateName.trim(),
      command: input.gateCommand.trim(),
    });
  }
  return gates;
}

/** 内部主 Agent（Boss Agent）解析出的派单指令 */
export interface BossDispatchSpec {
  title?: string;
  prompt: string;
  gateCommands?: Array<{ name: string; command: string }>;
  enableAutoReview?: boolean;
}

export interface ParsedBossDirectives {
  dispatchSpec?: BossDispatchSpec;
  escalateReason?: string;
  memorySummary?: string;
}

const BOSS_DISPATCH_FENCE_PATTERN =
  /```[ \t]*pinhaofan-dispatch\b[ \t]*\r?\n?([\s\S]*?)```/gi;
const BOSS_ESCALATE_PATTERN =
  /ESCALATE_HOST[ \t]*[:：][ \t]*(?:([^\r\n]+)|(?:\r?\n)+[ \t]*([^\r\n]+))/i;
const BOSS_MEMORY_HEADING_PATTERN =
  /(?:^|\n)#{1,3}[ \t]*需求与进展摘要[^\r\n]*(?:\r?\n|$)/;
/** boss-memory.md 标题兼容：同时识别新版「内部主 Agent」与历史「内部老大」标题 */
const BOSS_MEMORY_TITLE_PATTERN =
  /(?:^|\n)#{1,3}[ \t]*(?:内部老大|内部主[ \t]*Agent)[ \t]*需求与进展记忆[^\r\n]*(?:\r?\n|$)/;
const BOSS_NEXT_HEADING_PATTERN = /\r?\n#{1,3}[ \t]+\S/;

/**
 * 0-Token 内部主 Agent 指令解析器（纯函数，强容错绝不抛异常）：
 * 1. 提取 ```pinhaofan-dispatch ... ``` 代码块内的 JSON（校验 prompt，过滤合法 gateCommands）；
 * 2. 提取 ESCALATE_HOST: 后的首段原因文本；
 * 3. 提取 `## 需求与进展摘要` 段落（缺失时回退正文前 800 字）作为 memorySummary。
 */
export function parseBossDirectives(text: string): ParsedBossDirectives {
  const raw = typeof text === 'string' ? text : '';
  const parsed: ParsedBossDirectives = {};
  if (!raw.trim()) return parsed;
  try {
    BOSS_DISPATCH_FENCE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BOSS_DISPATCH_FENCE_PATTERN.exec(raw)) !== null) {
      const jsonText = (match[1] ?? '').trim();
      if (!jsonText) continue;
      try {
        const data = JSON.parse(jsonText) as unknown;
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
        const record = data as Record<string, unknown>;
        const prompt =
          typeof record.prompt === 'string' ? record.prompt.trim() : '';
        if (!prompt) continue;
        const spec: BossDispatchSpec = { prompt };
        if (typeof record.title === 'string' && record.title.trim()) {
          spec.title = record.title.trim();
        }
        if (Array.isArray(record.gateCommands)) {
          const gates: Array<{ name: string; command: string }> = [];
          for (const item of record.gateCommands) {
            if (!item || typeof item !== 'object') continue;
            const gate = item as Record<string, unknown>;
            const name = typeof gate.name === 'string' ? gate.name.trim() : '';
            const command =
              typeof gate.command === 'string' ? gate.command.trim() : '';
            if (name && command) gates.push({ name, command });
          }
          if (gates.length > 0) spec.gateCommands = gates;
        }
        if (typeof record.enableAutoReview === 'boolean') {
          spec.enableAutoReview = record.enableAutoReview;
        }
        parsed.dispatchSpec = spec;
        break;
      } catch {
        // 忽略畸形 JSON 代码块，继续尝试后续代码块
      }
    }

    const escalateMatch = BOSS_ESCALATE_PATTERN.exec(raw);
    if (escalateMatch) {
      const reason = (escalateMatch[1] ?? escalateMatch[2] ?? '')
        .trim()
        .replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '')
        .trim();
      const firstParagraph = reason.split(/\n\s*\n/)[0]?.trim() ?? '';
      if (firstParagraph) {
        parsed.escalateReason = firstParagraph.slice(0, 500);
      }
    }

    const headingMatch = BOSS_MEMORY_HEADING_PATTERN.exec(raw);
    let summary = '';
    if (headingMatch) {
      const start = headingMatch.index + headingMatch[0].length;
      const rest = raw.slice(start);
      const nextHeading = BOSS_NEXT_HEADING_PATTERN.exec(rest);
      const section =
        nextHeading && nextHeading.index >= 0
          ? rest.slice(0, nextHeading.index)
          : rest;
      summary = section.trim();
    }
    if (!summary) {
      summary = raw.trim().slice(0, 800);
    }
    if (summary) {
      parsed.memorySummary = summary.slice(0, 2000);
    }
  } catch {
    // 强容错：任何异常都不向上抛出
  }
  return parsed;
}

/** 从已有 boss-memory.md 中回捞「需求与进展摘要」段落，避免不带新摘要的闭环回流覆盖历史结论 */
function extractBossMemorySummary(markdown: string): string {
  const raw = typeof markdown === 'string' ? markdown : '';
  const match = BOSS_MEMORY_HEADING_PATTERN.exec(raw);
  if (match) {
    const start = match.index + match[0].length;
    const rest = raw.slice(start);
    const nextHeading = BOSS_NEXT_HEADING_PATTERN.exec(rest);
    const section =
      nextHeading && nextHeading.index >= 0
        ? rest.slice(0, nextHeading.index)
        : rest;
    return section.trim();
  }
  // 历史兼容：无「需求与进展摘要」分段时回捞旧标题（内部老大）/新标题（内部主 Agent）下正文
  const titleMatch = BOSS_MEMORY_TITLE_PATTERN.exec(raw);
  if (!titleMatch) return '';
  const start = titleMatch.index + titleMatch[0].length;
  const rest = raw.slice(start);
  const nextHeading = BOSS_NEXT_HEADING_PATTERN.exec(rest);
  const section =
    nextHeading && nextHeading.index >= 0 ? rest.slice(0, nextHeading.index) : rest;
  return section.trim();
}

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

/** 检测当前宿主 Harness（Antigravity 优先，其次 Codex；无法识别返回 undefined） */
function detectCurrentHostKindImpl(
  env: Record<string, string | undefined>,
): HostKind | undefined {
  const hasEnv = (key: string): boolean => {
    const value = env[key];
    return typeof value === 'string' && value.trim().length > 0;
  };
  if (hasEnv('ANTIGRAVITY_LS_ADDRESS') || hasEnv('ANTIGRAVITY_CSRF_TOKEN')) {
    return 'antigravity';
  }
  if (hasEnv('CODEX_THREAD_ID') || hasEnv('CODEX_HOME')) {
    return 'codex';
  }
  return undefined;
}

/** 检测当前宿主 Harness（读取 process.env 或显式传入环境字典） */
export function detectCurrentHostKind(
  env: Record<string, string | undefined> = process.env,
): HostKind | undefined {
  return detectCurrentHostKindImpl(env);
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

/**
 * 0-Token 核心编排器（完全宿主无关：不依赖 Antigravity 或任何特定 IDE）
 * 负责：流水线管理、角色路由与拼好饭计量、子 Agent 生命周期、统一异步信箱与事件广播。
 */
export class OrchestratorService {
  readonly store: RunStore;
  readonly adapters: AdapterRegistry;
  readonly promptPipeline: PromptPipeline;
  readonly gateRunner: GateRunner;
  readonly sessionHub: SessionHub;
  readonly tracer: PipelineTracer;
  readonly evaluator: PipelineEvaluator;
  readonly hostProbes: HostProbeRegistry;
  readonly events = new EventEmitter();
  readonly version: string;

  private readonly activeHandles = new Map<string, WorkerRunHandle>();
  private readonly interruptPending = new Set<string>();
  /** 自治闭环返回对象 -> 后台完整收尾 Promise（供内部主 Agent 等待闭环结束后回流审核） */
  private readonly autonomousLoopCompletions = new WeakMap<
    AutonomousLoopResult,
    Promise<void>
  >();
  private readonly brainRoot?: string;
  /** v1.1.0：Codex sessions 根目录覆盖（标题/模型动态读取用，缺省走 CODEX_HOME/~/.codex） */
  private readonly codexSessionsRoot?: string;
  private readonly defaultHostKind: string;
  /** v1.0.0：自动重试短退避延迟（毫秒） */
  private readonly autoRetryBackoffMs: number;
  /** worktree cwd -> 最近一次 git status 改动清单（5 秒 TTL 节流，避免轮询反复 spawn git） */
  private readonly gitChangesCache = new Map<
    string,
    { at: number; files: GitFileChange[] }
  >();
  private telemetryCache: TelemetryConfig;
  private httpUrl?: string;
  /** 最近一次适配器探测结果的内存缓存（配合 24h 低频探测） */
  private adapterProbeCache?: { at: number; statuses: AdapterProbeStatus[] };
  /** 最近一次探测中新发现的本机候选 Agent 数（供面板提示） */
  private newlyDiscoveredAgentsCache = 0;

  constructor(opts: OrchestratorOptions = {}) {
    this.store = opts.store ?? new JsonlRunStore();
    this.brainRoot = opts.brainRoot;
    this.codexSessionsRoot = opts.codexSessionsRoot;
    this.defaultHostKind = opts.defaultHostKind?.trim() || 'antigravity';
    this.autoRetryBackoffMs =
      typeof opts.autoRetryBackoffMs === 'number' &&
      Number.isFinite(opts.autoRetryBackoffMs) &&
      opts.autoRetryBackoffMs >= 0
        ? opts.autoRetryBackoffMs
        : 1500;
    this.hostProbes =
      opts.hostProbes ??
      createDefaultHostProbeRegistry({
        ...(opts.brainRoot ? { brainRoot: opts.brainRoot } : {}),
        ...(opts.codexSessionsRoot
          ? { codexSessionsRoot: opts.codexSessionsRoot }
          : {}),
      });
    const initialConfig = this.store.loadConfig();
    this.telemetryCache = normalizeTelemetry(initialConfig.telemetry);
    this.tracer = new PipelineTracer(this.store, () => this.telemetryCache.traceEnabled);
    this.evaluator = new PipelineEvaluator();
    this.adapters = opts.adapters ?? createDefaultAdapterRegistry();
    this.registerConfiguredCustomClis(initialConfig.customClis);
    this.promptPipeline = opts.promptPipeline ?? new PromptPipeline();
    this.gateRunner = opts.gateRunner ?? new ShellGateRunner();
    this.sessionHub = new SessionHub();
    this.sessionHub.register(new PinhaofanSessionSource(this.store));
    this.sessionHub.register(new CodexSessionSource());
    this.sessionHub.register(new ReasonixSessionSource());
    this.sessionHub.register(new AntigravitySessionSource());
    this.version = opts.version ?? APP_VERSION;
    if (!opts.skipOrphanReconcile) {
      this.reconcileOrphanRuns();
    }
  }

  /** 服务重启后回收残留的无句柄 local 运行态与 Boss 卡死态，避免永久锁死 */
  private reconcileOrphanRuns(): void {
    const orphans = this.store
      .listAgents()
      .filter((a) => a.status === 'running' && a.executionMode === 'local');
    for (const agent of orphans) {
      agent.status = 'paused';
      agent.updatedAt = new Date().toISOString();
      this.store.saveAgent(agent);
      if (!this.store.getPipeline(agent.pipelineId)) continue;
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: '服务重启自动回收',
        text: agent.sessionId
          ? '检测到上次退出残留运行态，已自动置为 paused，可保留 sessionId 续跑。'
          : '检测到上次退出残留运行态，已自动置为 paused。',
      });
    }

    for (const pipeline of this.store.listPipelines()) {
      const boss = this.store.loadBossState(pipeline.id);
      if (!boss) continue;
      if (boss.status === 'thinking' || boss.status === 'running_loop') {
        const now = new Date().toISOString();
        const prevStatus = boss.status;
        boss.status = 'idle';
        boss.updatedAt = now;
        boss.messages.push({
          id: `bmsg-recover-${Date.now().toString(36)}`,
          from: 'system',
          text:
            prevStatus === 'thinking'
              ? '检测到服务重启导致上轮内部主 Agent 思考中断，已自动复位为待命，可继续对话。'
              : '检测到服务重启导致后台自治闭环中断，已自动复位为待命，可重新派单或续跑子 Agent。',
          ts: now,
        });
        this.store.saveBossState(pipeline.id, boss);
      }
    }
  }

  setHttpUrl(url: string): void {
    this.httpUrl = url;
  }

  /** 当前宿主 Harness 识别（ANTIGRAVITY_* 优先，其次 CODEX_*；无法识别返回 undefined） */
  detectCurrentHostKind(): HostKind | undefined {
    return detectCurrentHostKindImpl(process.env);
  }

  /** 按 pipelineId 聚合全部落盘子 Agent（一次 listAgents，供自动聚焦与运行态统计共用） */
  private groupAgentsByPipeline(): Map<string, AgentRunRecord[]> {
    const map = new Map<string, AgentRunRecord[]>();
    for (const agent of this.store.listAgents()) {
      const list = map.get(agent.pipelineId);
      if (list) list.push(agent);
      else map.set(agent.pipelineId, [agent]);
    }
    return map;
  }

  /**
   * 规范化子 Agent 运行态（只读副本，不回写磁盘）：
   * 跨进程遗留在磁盘上、非本进程 activeHandles 管理且超过 5 分钟无更新的 running 节点降级为 paused，
   * 避免多小时前已退出/崩溃的僵尸 running 被 UI 和统计误算为活跃运行中。
   */
  private normalizeAgentsRunningStatus(
    agents: AgentRunRecord[],
    options: EffectiveRunningOptions = {},
  ): AgentRunRecord[] {
    return agents.map((agent) => {
      if (
        agent.status === 'running' &&
        !isAgentEffectivelyRunning(agent, options)
      ) {
        return { ...agent, status: 'paused' as const };
      }
      return agent;
    });
  }

  /** 流水线当前是否正在运行：Antigravity 官方 runState=RUNNING 或仍含活跃 running 子 Agent */
  private isPipelineRunningNow(
    pipeline: PipelineRecord,
    agents: AgentRunRecord[],
    options: EffectiveRunningOptions = {},
  ): boolean {
    if (
      (pipeline.hostKind ?? '').trim().toLowerCase().includes('antigravity') &&
      isAntigravityConversationRunning(pipeline.hostConversationId)
    ) {
      return true;
    }
    return agents.some((agent) => isAgentEffectivelyRunning(agent, options));
  }

  /**
   * 自动聚焦最优流水线（未显式指定 pipelineId 时）：
   * ① 同当前 Harness 中正在运行的最近流水线（Antigravity RUN_STATE_RUNNING 或含 running 子 Agent）；
   * ② 其次同当前 Harness 下 updatedAt 最新的流水线；
   * ③ 若同 Harness 没有任何流水线，兜底全局最近更新的流水线。
   * 仅在候选列表为空（系统里真的一条流水线都没有）时返回 undefined。
   */
  private selectBestPipelineForCurrentHost(
    candidates: PipelineRecord[],
    opts: {
      agentsByPipeline?: Map<string, AgentRunRecord[]>;
      activeAgentIds?: ReadonlySet<string>;
      nowMs?: number;
    } = {},
  ): PipelineRecord | undefined {
    if (candidates.length === 0) return undefined;
    const nowMs = opts.nowMs ?? Date.now();
    const activeAgentIds =
      opts.activeAgentIds ?? new Set<string>(this.activeHandles.keys());
    const agentsByPipeline = opts.agentsByPipeline ?? this.groupAgentsByPipeline();
    const runningOpts: EffectiveRunningOptions = { activeAgentIds, nowMs };
    const sorted = [...candidates].sort((a, b) =>
      (b.updatedAt || '').localeCompare(a.updatedAt || ''),
    );
    const currentHost = this.detectCurrentHostKind();
    if (currentHost) {
      const sameHost = sorted.filter((pipeline) =>
        (pipeline.hostKind ?? '').trim().toLowerCase().includes(currentHost),
      );
      if (sameHost.length > 0) {
        const running = sameHost.find((pipeline) =>
          this.isPipelineRunningNow(
            pipeline,
            agentsByPipeline.get(pipeline.id) ?? [],
            runningOpts,
          ),
        );
        return running ?? sameHost[0];
      }
    }
    // 同 Harness 没有任何流水线（或当前无法识别 Harness）：兜底全局最近更新的流水线
    return sorted[0];
  }

  getConfig(): WorkbenchConfig {
    return this.store.loadConfig();
  }

  saveConfig(config: WorkbenchConfig): WorkbenchConfig {
    const telemetry = normalizeTelemetry(config.telemetry ?? this.telemetryCache);
    const retention = normalizeRetention(config.retention ?? DEFAULT_RETENTION);
    const runtime = normalizeRuntime(config.runtime ?? DEFAULT_RUNTIME);
    const next: WorkbenchConfig = {
      ...config,
      telemetry,
      retention,
      runtime,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.store.saveConfig(next);
    this.telemetryCache = telemetry;
    this.broadcastChange();
    return next;
  }

  /** 将配置文件里持久化的声明式自定义 CLI 自动热加载到适配器表 */
  private registerConfiguredCustomClis(specs?: CustomCliSpec[]): void {
    if (!Array.isArray(specs)) return;
    for (const spec of specs) {
      if (!spec || typeof spec.id !== 'string' || !spec.id.trim()) continue;
      if (typeof spec.command !== 'string' || !spec.command.trim()) continue;
      if (!Array.isArray(spec.argsTemplate) || spec.argsTemplate.length === 0) continue;
      this.adapters.register(new CustomCliAdapter(spec));
    }
  }

  /** 探测已注册适配器与常见未注册本机 CLI 的可用性矩阵 */
  probeAdapters(): AdapterProbeStatus[] {
    return probeAdapters(this.adapters);
  }

  /**
   * v1.4.0：归一化并补齐自定义 CLI 规格：
   * - argsTemplate 缺省/为空数组时，按 id 自动查找内置零配置配方，填充 displayName / argsTemplate / resumeArgsTemplate / parser；
   * - command 缺省/为空时，自动从本机 CLI 探测结果取真实可执行路径，未探测到才报错提示未安装。
   */
  private resolveCustomCliSpec(
    spec: Partial<CustomCliSpec> & { id: string },
  ): CustomCliSpec {
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    if (!id) throw new Error('自定义 CLI 适配器 id 不能为空');
    const recipe = getBuiltinCliRecipe(id);

    let argsTemplate = Array.isArray(spec.argsTemplate)
      ? spec.argsTemplate.filter((item): item is string => typeof item === 'string')
      : [];
    if (argsTemplate.length === 0 && recipe) {
      argsTemplate = [...recipe.argsTemplate];
    }
    if (argsTemplate.length === 0) {
      throw new Error(
        `自定义 CLI 适配器 argsTemplate 不能为空（内置零配置 id：${BUILTIN_CLI_RECIPES.map((item) => item.id).join(' / ')}）`,
      );
    }

    const parserCandidate = spec.parser ?? recipe?.parser;
    const validParsers: readonly string[] = [
      'reasonix-stream',
      'codex-json',
      'dsh-line',
      'plain-text',
    ];
    if (
      typeof parserCandidate !== 'string' ||
      !validParsers.includes(parserCandidate)
    ) {
      throw new Error(`自定义 CLI 适配器 parser 不支持: ${String(parserCandidate)}`);
    }

    let command = typeof spec.command === 'string' ? spec.command.trim() : '';
    if (!command) {
      const detected = this.probeAdapters().find(
        (item) => item.id === id && item.available && Boolean(item.resolvedPath),
      );
      command = detected?.resolvedPath?.trim() ?? '';
    }
    if (!command) {
      throw new Error(
        `自定义 CLI 适配器 command 不能为空，且未在本机探测到 ${recipe?.displayName ?? id} 可执行文件（可能未安装，请先安装或显式传入 command）`,
      );
    }

    let resumeArgsTemplate = Array.isArray(spec.resumeArgsTemplate)
      ? spec.resumeArgsTemplate.filter((item): item is string => typeof item === 'string')
      : [];
    if (resumeArgsTemplate.length === 0 && recipe?.resumeArgsTemplate?.length) {
      resumeArgsTemplate = [...recipe.resumeArgsTemplate];
    }

    return {
      id,
      displayName:
        (typeof spec.displayName === 'string' && spec.displayName.trim()) ||
        recipe?.displayName ||
        id,
      command,
      argsTemplate,
      ...(resumeArgsTemplate.length > 0 ? { resumeArgsTemplate } : {}),
      parser: parserCandidate as CustomCliSpec['parser'],
      ...(spec.env ? { env: { ...spec.env } } : {}),
      ...(typeof spec.staggerMs === 'number' && Number.isFinite(spec.staggerMs)
        ? { staggerMs: Math.max(0, Math.trunc(spec.staggerMs)) }
        : {}),
    };
  }

  /**
   * 零代码注册自定义 CLI 适配器：
   * 校验 id / command / argsTemplate 非空（缺省字段自动套用内置配方并探测本机路径），
   * 持久化写入 config.customClis，并立刻热注册到内存适配器表；返回最新配置与该适配器的实时探测状态。
   */
  registerCustomCli(spec: Partial<CustomCliSpec> & { id: string }): {
    config: WorkbenchConfig;
    adapter: AdapterProbeStatus;
  } {
    const normalized = this.resolveCustomCliSpec(spec);
    const id = normalized.id;

    const cfg = this.getConfig();
    const customClis = [...(cfg.customClis ?? [])];
    const idx = customClis.findIndex((item) => item.id === id);
    if (idx >= 0) customClis[idx] = normalized;
    else customClis.push(normalized);
    const config = this.saveConfig({ ...cfg, customClis });

    const customAdapter = new CustomCliAdapter(normalized);
    this.adapters.register(customAdapter);
    const probeStatus =
      this.probeAdapters().find((item) => item.id === id) ?? {
        id: customAdapter.id,
        displayName: customAdapter.displayName,
        executionMode: customAdapter.executionMode,
        available: false,
        reason: '热注册后未获取到探测状态',
        registered: true,
        capabilities: { ...customAdapter.capabilities },
      };
    return { config, adapter: probeStatus };
  }

  /**
   * v1.4.0：零参数一键接入内置配方 CLI（只需传 id）：
   * 自动探测本机真实可执行路径 + 匹配内置配方 + 热注册 + 持久化到 config.customClis，
   * 返回注册后的适配器信息与刷新后的总控概览。
   */
  async quickRegisterDetectedCli(id: string): Promise<{
    adapter: AdapterProbeStatus;
    overview: GlobalOverviewPayload;
  }> {
    const normalizedId = typeof id === 'string' ? id.trim() : '';
    if (!normalizedId) throw new Error('快速接入 CLI 适配器 id 不能为空');
    const recipe = getBuiltinCliRecipe(normalizedId);
    if (!recipe) {
      throw new Error(
        `未找到内置零配置 CLI 配方：${normalizedId}（支持 ${BUILTIN_CLI_RECIPES.map((item) => item.id).join(' / ')}）`,
      );
    }
    const detected = this.probeAdapters().find(
      (item) => item.id === recipe.id && item.available && Boolean(item.resolvedPath),
    );
    if (!detected?.resolvedPath) {
      throw new Error(
        `未在本机探测到 ${recipe.displayName} 可执行文件（可能未安装，请先安装后重试）`,
      );
    }
    const overview = await this.registerAgentFromUi({
      kind: 'cli',
      cli: {
        ...recipe,
        command: detected.resolvedPath,
      },
    });
    const adapter = overview.adapters.find((item) => item.id === recipe.id);
    if (!adapter) {
      throw new Error(`快速接入 ${recipe.displayName} 后未获取到适配器探测状态`);
    }
    return { adapter, overview };
  }

  /* ------------------ 全局总控（设置中心 / 本机 Agent 管理 / 生命周期 GC） ------------------ */

  /** 内置核心适配器 ID：不允许被误删或覆盖 */
  private static readonly BUILTIN_ADAPTER_IDS: readonly string[] = [
    'reasonix',
    'codex',
    'dsh',
    'host-delegated',
    'openai-compat',
  ];

  /** 必填内置角色安全底线：任何设置保存都不得把它们删空 */
  private static readonly REQUIRED_CORE_ROLE_IDS: readonly string[] = [
    'manager-host',
    'executor-deepseek',
    'reviewer-deepseek',
  ];

  private static readonly ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
  private static readonly AGENT_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;
  private static readonly VALID_PHASES: PipelinePhase[] = [
    'plan',
    'implement',
    'repair',
    'test',
    'review',
  ];
  /** v1.3.0：流程预设合法任务拓扑语义（与 TaskPattern 同口径） */
  private static readonly VALID_TASK_PATTERNS: readonly string[] =
    WORKFLOW_PRESET_VALID_TASK_PATTERNS;
  private static readonly VALID_PERMISSION_MODES: readonly string[] = [
    'read-only',
    'accept-edits',
    'workspace-write',
    'auto',
  ];
  private static readonly VALID_COST_TIERS: readonly string[] = [
    'cheap',
    'standard',
    'strong',
  ];
  private static readonly VALID_ARCHETYPES: readonly string[] = [
    'manager',
    'executor',
    'reviewer',
    'custom',
  ];

  /** 24h 低频自动探测：到期或显式强制时才真正扫描本机 CLI，其余命中内存缓存 */
  async getGlobalOverview(
    options: { forceProbe?: boolean } = {},
  ): Promise<GlobalOverviewPayload> {
    // v1.5.1：后台轻量刷新 Antigravity 官方对话标题（60 秒 TTL 节流，0 阻塞）
    void refreshAntigravityConversationTitles();
    const current = this.getConfig();
    const retention = normalizeRetention(current.retention);
    const runtime = normalizeRuntime(current.runtime);
    const now = Date.now();
    const lastProbeMs = retention.lastProbeAt
      ? Date.parse(retention.lastProbeAt)
      : Number.NaN;
    const autoDue =
      retention.autoProbeHours > 0 &&
      (!Number.isFinite(lastProbeMs) ||
        now - lastProbeMs >= retention.autoProbeHours * 3_600_000);

    let statuses: AdapterProbeStatus[];
    let nextRetention: RetentionConfig = retention;
    if (options.forceProbe || autoDue) {
      statuses = this.probeAdapters();
      nextRetention = { ...retention, lastProbeAt: new Date(now).toISOString() };
      this.adapterProbeCache = { at: now, statuses };
      // 轻量落盘最新探测时间，避免每次打开总控都重复探测
      this.store.saveConfig({ ...current, retention: nextRetention, runtime });
    } else if (this.adapterProbeCache) {
      statuses = this.adapterProbeCache.statuses;
    } else {
      statuses = this.probeAdapters();
      this.adapterProbeCache = { at: now, statuses };
    }

    const newlyDiscoveredCount = statuses.filter(
      (item) => item.available && !item.registered,
    ).length;
    this.newlyDiscoveredAgentsCache = newlyDiscoveredCount;

    const latestConfig = this.getConfig();
    const effectiveNowMs = Date.now();
    const activeAgentIds = new Set(this.activeHandles.keys());
    const effectiveRunningOptions: EffectiveRunningOptions = {
      activeAgentIds,
      nowMs: effectiveNowMs,
    };
    const sessions = this.monitorSessions({}).sessions;
    const lifecycle = scanPipelineLifecycle({
      store: this.store,
      retention: nextRetention,
      ...(this.brainRoot ? { brainRoot: this.brainRoot } : {}),
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
      isAgentRunning: (agent) =>
        isAgentEffectivelyRunning(agent, effectiveRunningOptions),
    });

    // 每条流水线（无论活跃还是历史）都基于真实子 Agent + 主会话数据计算账单，彻底消除历史流水线漏算
    const pipelines = this.store.listPipelines();
    const overviewAgentsByPipeline = this.groupAgentsByPipeline();
    // v1.5.1：优先用 Antigravity 官方 ConversationService 缓存的真实标题覆盖每条流水线，
    // 确保同主会话下所有历史流水线在总控树状视图中呈现与左侧对话列表一致的真实主会话名称。
    for (const pipeline of pipelines) {
      if (!pipeline.hostKind?.toLowerCase().includes('antigravity')) continue;
      const officialTitle = lookupAntigravityConversationTitle(
        pipeline.hostConversationId,
      );
      if (officialTitle) pipeline.hostConversationTitle = officialTitle;
    }
    const workflowPresets = normalizeWorkflowPresets(latestConfig.workflowPresets);
    const activeWorkflowPresetId = resolveActiveWorkflowPresetId(
      workflowPresets,
      latestConfig.activeWorkflowPresetId,
    );
    const pipelineBilling: Record<string, PipelineBillingSummary> = {};
    const pipelineEvalScores: Record<string, number> = {};
    const evalEnabled = this.telemetryCache.evalEnabled;
    for (const pipeline of pipelines) {
      const agents =
        overviewAgentsByPipeline.get(pipeline.id) ??
        this.store.listAgents(pipeline.id);
      pipelineBilling[pipeline.id] = computePipelineBilling(
        pipeline,
        agents,
        effectiveRunningOptions,
      );
      if (evalEnabled) {
        try {
          const report = this.buildEvalReport(pipeline.id);
          if (report && typeof report.overallScore === 'number') {
            pipelineEvalScores[pipeline.id] = report.overallScore;
          }
        } catch {
          // 单条流水线 0-Token 测评异常绝不影响总控载荷返回
        }
      }
    }

    return {
      version: this.version,
      ...(this.httpUrl ? { httpUrl: this.httpUrl } : {}),
      config: {
        ...latestConfig,
        retention: nextRetention,
        runtime: normalizeRuntime(latestConfig.runtime),
        retryPolicy: normalizeRetryPolicy(latestConfig.retryPolicy),
        workflowPresets,
        activeWorkflowPresetId,
      },
      sessions,
      pipelines,
      lifecycle,
      adapters: statuses,
      newlyDiscoveredCount,
      totalDiskBytes: lifecycle.totalBytes,
      pipelineBilling,
      pipelineEvalScores,
    };
  }

  private validateRoleSpec(role: unknown): RoleSpec {
    if (!role || typeof role !== 'object') {
      throw new Error('角色配置必须是对象');
    }
    const r = role as Partial<RoleSpec>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id) throw new Error('角色 id 不能为空');
    const label = typeof r.label === 'string' ? r.label.trim() : '';
    if (!label) throw new Error(`角色 ${id} 缺少 label`);
    if (
      typeof r.archetype !== 'string' ||
      !OrchestratorService.VALID_ARCHETYPES.includes(r.archetype)
    ) {
      throw new Error(`角色 ${id} 的 archetype 非法`);
    }
    if (
      typeof r.permissionMode !== 'string' ||
      !OrchestratorService.VALID_PERMISSION_MODES.includes(r.permissionMode)
    ) {
      throw new Error(`角色 ${id} 的 permissionMode 非法`);
    }
    const mc = r.modelConfig;
    if (!mc || typeof mc !== 'object') {
      throw new Error(`角色 ${id} 缺少 modelConfig`);
    }
    if (typeof mc.adapter !== 'string' || !mc.adapter.trim()) {
      throw new Error(`角色 ${id} 的 modelConfig.adapter 不能为空`);
    }
    if (typeof mc.model !== 'string' || !mc.model.trim()) {
      throw new Error(`角色 ${id} 的 modelConfig.model 不能为空`);
    }
    if (
      typeof mc.costTier !== 'string' ||
      !OrchestratorService.VALID_COST_TIERS.includes(mc.costTier)
    ) {
      throw new Error(`角色 ${id} 的 modelConfig.costTier 非法`);
    }
    if (r.allowHumanChat !== undefined && typeof r.allowHumanChat !== 'boolean') {
      throw new Error(`角色 ${id} 的 allowHumanChat 必须是布尔值`);
    }
    return {
      ...(r as RoleSpec),
      id,
      label,
      ...(typeof r.allowHumanChat === 'boolean'
        ? { allowHumanChat: r.allowHumanChat }
        : {}),
    };
  }

  private validateRatioProfile(profile: unknown, roleIds: Set<string>): RatioProfile {
    if (!profile || typeof profile !== 'object') {
      throw new Error('档位配置必须是对象');
    }
    const p = profile as Partial<RatioProfile>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!id) throw new Error('档位 id 不能为空');
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) throw new Error(`档位 ${id} 缺少 name`);
    const ratio = p.targetStrongRatio;
    if (
      typeof ratio !== 'number' ||
      !Number.isFinite(ratio) ||
      ratio < 0.01 ||
      ratio > 0.8
    ) {
      throw new Error(`档位 ${id} 的 targetStrongRatio 必须在 0.01~0.80 之间`);
    }
    const phaseRolesRaw = p.phaseRoles;
    if (!phaseRolesRaw || typeof phaseRolesRaw !== 'object') {
      throw new Error(`档位 ${id} 缺少 phaseRoles`);
    }
    const phaseRoles = {} as RatioProfile['phaseRoles'];
    for (const phase of OrchestratorService.VALID_PHASES) {
      const roleId = (phaseRolesRaw as Record<string, unknown>)[phase];
      if (typeof roleId !== 'string' || !roleId.trim()) {
        throw new Error(`档位 ${id} 缺少阶段 ${phase} 的角色映射`);
      }
      if (!roleIds.has(roleId)) {
        throw new Error(`档位 ${id} 的阶段 ${phase} 引用了不存在的角色: ${roleId}`);
      }
      phaseRoles[phase] = roleId;
    }
    const esc = p.escalation;
    if (
      !esc ||
      typeof esc !== 'object' ||
      typeof esc.maxFailuresBeforeEscalate !== 'number' ||
      !Number.isFinite(esc.maxFailuresBeforeEscalate) ||
      esc.maxFailuresBeforeEscalate < 1 ||
      typeof esc.escalateTo !== 'string' ||
      !esc.escalateTo.trim()
    ) {
      throw new Error(`档位 ${id} 的 escalation 配置非法`);
    }
    if (
      esc.escalateTo !== 'primary-host' &&
      !roleIds.has(esc.escalateTo)
    ) {
      throw new Error(`档位 ${id} 的升级目标角色不存在: ${esc.escalateTo}`);
    }
    if (
      p.strongTokenSoftCap !== undefined &&
      (typeof p.strongTokenSoftCap !== 'number' ||
        !Number.isFinite(p.strongTokenSoftCap) ||
        p.strongTokenSoftCap <= 0)
    ) {
      throw new Error(`档位 ${id} 的 strongTokenSoftCap 非法`);
    }
    return {
      id,
      name,
      description: typeof p.description === 'string' ? p.description : '',
      targetStrongRatio: ratio,
      phaseRoles,
      ...(p.strongTokenSoftCap !== undefined
        ? { strongTokenSoftCap: p.strongTokenSoftCap }
        : {}),
      escalation: {
        maxFailuresBeforeEscalate: Math.trunc(esc.maxFailuresBeforeEscalate),
        escalateTo: esc.escalateTo.trim(),
      },
    };
  }

  private validateRuntimePatch(
    base: RuntimeGuardConfig,
    patch: Partial<RuntimeGuardConfig> | undefined,
    profileIds: Set<string>,
  ): RuntimeGuardConfig {
    if (patch !== undefined && (patch === null || typeof patch !== 'object')) {
      throw new Error('runtime 配置必须是对象');
    }
    const p = patch ?? {};
    if (p.defaultProfileId !== undefined) {
      if (typeof p.defaultProfileId !== 'string' || !p.defaultProfileId.trim()) {
        throw new Error('runtime.defaultProfileId 必须是非空字符串');
      }
      if (!profileIds.has(p.defaultProfileId.trim())) {
        throw new Error(`runtime.defaultProfileId 引用了不存在的档位: ${p.defaultProfileId}`);
      }
    }
    const intRange = (
      value: unknown,
      name: string,
      min: number,
      max: number,
    ): void => {
      if (value === undefined) return;
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        Math.trunc(value) !== value ||
        value < min ||
        value > max
      ) {
        throw new Error(`runtime.${name} 必须是 ${min}~${max} 的整数`);
      }
    };
    intRange(p.maxConcurrentAgents, 'maxConcurrentAgents', 1, 50);
    intRange(p.defaultMaxSteps, 'defaultMaxSteps', 1, 1000);
    intRange(p.pollRunningMs, 'pollRunningMs', 200, 60000);
    intRange(p.pollIdleMs, 'pollIdleMs', 200, 60000);
    if (p.globalSystemAddon !== undefined) {
      if (typeof p.globalSystemAddon !== 'string') {
        throw new Error('runtime.globalSystemAddon 必须是字符串');
      }
      if (p.globalSystemAddon.length > 4000) {
        throw new Error('runtime.globalSystemAddon 长度不能超过 4000 字符');
      }
    }
    if (
      p.autoNotifyOnFinish !== undefined &&
      typeof p.autoNotifyOnFinish !== 'boolean'
    ) {
      throw new Error('runtime.autoNotifyOnFinish 必须是布尔值');
    }
    if (
      p.autoRemindSupervisor !== undefined &&
      typeof p.autoRemindSupervisor !== 'boolean'
    ) {
      throw new Error('runtime.autoRemindSupervisor 必须是布尔值');
    }
    return normalizeRuntime({ ...base, ...p });
  }

  private validateRetentionPatch(
    base: RetentionConfig,
    patch: Partial<RetentionConfig> | undefined,
  ): RetentionConfig {
    if (patch !== undefined && (patch === null || typeof patch !== 'object')) {
      throw new Error('retention 配置必须是对象');
    }
    const p = patch ?? {};
    if (p.retentionDays !== undefined) {
      if (
        typeof p.retentionDays !== 'number' ||
        !Number.isFinite(p.retentionDays) ||
        Math.trunc(p.retentionDays) !== p.retentionDays ||
        p.retentionDays < 0 ||
        p.retentionDays > 3650
      ) {
        throw new Error('retention.retentionDays 必须是 0~3650 的整数');
      }
    }
    if (
      p.expiredAction !== undefined &&
      p.expiredAction !== 'slim_logs' &&
      p.expiredAction !== 'delete_all'
    ) {
      throw new Error("retention.expiredAction 只能是 'slim_logs' 或 'delete_all'");
    }
    if (
      p.syncDeleteWithHost !== undefined &&
      typeof p.syncDeleteWithHost !== 'boolean'
    ) {
      throw new Error('retention.syncDeleteWithHost 必须是布尔值');
    }
    if (p.autoProbeHours !== undefined) {
      if (
        typeof p.autoProbeHours !== 'number' ||
        !Number.isFinite(p.autoProbeHours) ||
        p.autoProbeHours < 0 ||
        p.autoProbeHours > 720
      ) {
        throw new Error('retention.autoProbeHours 必须是 0~720 的数字');
      }
    }
    if (p.lastProbeAt !== undefined) {
      if (
        typeof p.lastProbeAt !== 'string' ||
        !Number.isFinite(Date.parse(p.lastProbeAt))
      ) {
        throw new Error('retention.lastProbeAt 必须是合法 ISO 时间字符串');
      }
    }
    return normalizeRetention({ ...base, ...p });
  }

  /** v1.3.0：严格校验单个流程预设（id / name / steps 至少 1 个，phase / taskPattern 必须合法） */
  private validateWorkflowPreset(raw: unknown): WorkflowPreset {
    if (!raw || typeof raw !== 'object') {
      throw new Error('流程预设必须是对象');
    }
    const p = raw as Partial<WorkflowPreset>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!id) throw new Error('流程预设 id 不能为空');
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) throw new Error(`流程预设 ${id} 缺少 name`);
    if (p.builtin !== undefined && typeof p.builtin !== 'boolean') {
      throw new Error(`流程预设 ${id} 的 builtin 必须是布尔值`);
    }
    const steps = this.validateWorkflowPresetSteps(p.steps, id);
    return {
      id,
      name,
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
      ...(typeof p.builtin === 'boolean' ? { builtin: p.builtin } : {}),
      steps,
      updatedAt: new Date().toISOString(),
    };
  }

  /** v1.3.0：严格校验流程预设步骤列表（至少 1 个 step，phase / taskPattern 必须合法） */
  private validateWorkflowPresetSteps(
    rawSteps: unknown,
    presetId: string,
  ): WorkflowPresetStep[] {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      throw new Error(`流程预设 ${presetId} 的 steps 至少需要 1 个步骤`);
    }
    const seenStepIds = new Set<string>();
    const steps: WorkflowPresetStep[] = [];
    for (const rawStep of rawSteps) {
      if (!rawStep || typeof rawStep !== 'object') {
        throw new Error(`流程预设 ${presetId} 的步骤必须是对象`);
      }
      const s = rawStep as Partial<WorkflowPresetStep>;
      const id = typeof s.id === 'string' ? s.id.trim() : '';
      if (!id) throw new Error(`流程预设 ${presetId} 存在缺少 id 的步骤`);
      if (seenStepIds.has(id)) {
        throw new Error(`流程预设 ${presetId} 的步骤 id 重复: ${id}`);
      }
      seenStepIds.add(id);
      const phase = typeof s.phase === 'string' ? s.phase.trim() : '';
      if (!(OrchestratorService.VALID_PHASES as readonly string[]).includes(phase)) {
        throw new Error(
          `流程预设 ${presetId} 的步骤 ${id} 缺少合法 phase（可选 plan/implement/repair/test/review）`,
        );
      }
      if (s.taskPattern !== undefined) {
        if (
          typeof s.taskPattern !== 'string' ||
          !OrchestratorService.VALID_TASK_PATTERNS.includes(s.taskPattern)
        ) {
          throw new Error(
            `流程预设 ${presetId} 的步骤 ${id} 的 taskPattern 非法（可选 assign/race/handoff/review/rework）`,
          );
        }
      }
      if (s.enabled !== undefined && typeof s.enabled !== 'boolean') {
        throw new Error(`流程预设 ${presetId} 的步骤 ${id} 的 enabled 必须是布尔值`);
      }
      if (s.roleId !== undefined && typeof s.roleId !== 'string') {
        throw new Error(`流程预设 ${presetId} 的步骤 ${id} 的 roleId 必须是字符串`);
      }
      steps.push({
        id,
        phase: phase as AgentPhase,
        label: (typeof s.label === 'string' && s.label.trim()) || id,
        ...(s.taskPattern ? { taskPattern: s.taskPattern as TaskPattern } : {}),
        ...(typeof s.roleId === 'string' && s.roleId.trim()
          ? { roleId: s.roleId.trim() }
          : {}),
        ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
      });
    }
    return steps;
  }

  /** 保存全局设置（设置中心）：严格校验后原子落盘并被下一次派发立刻生效 */
  async saveGlobalSettings(patch: {
    telemetry?: Partial<TelemetryConfig>;
    retention?: Partial<RetentionConfig>;
    runtime?: Partial<RuntimeGuardConfig>;
    retryPolicy?: Partial<RetryPolicyConfig>;
    profiles?: RatioProfile[];
    roles?: RoleSpec[];
    /** v1.3.0：流程预设列表（内置模板 + 个人自定义配置，自定义最多 5 套） */
    workflowPresets?: WorkflowPreset[];
    /** v1.3.0：切换当前生效的流程预设 ID（不存在时自动回退第一套） */
    activeWorkflowPresetId?: string;
    /** v1.3.0：一键重置流程预设为内置默认模板 */
    resetWorkflowPresets?: boolean;
  }): Promise<GlobalOverviewPayload> {
    const current = this.getConfig();
    if (patch.telemetry !== undefined) {
      if (patch.telemetry === null || typeof patch.telemetry !== 'object') {
        throw new Error('telemetry 配置必须是对象');
      }
      const t = patch.telemetry;
      for (const key of ['traceEnabled', 'evalEnabled', 'crossSessionMonitorEnabled', 'supervisorEnabled', 'stopGuardEnabled'] as const) {
        if (t[key] !== undefined && typeof t[key] !== 'boolean') {
          throw new Error(`telemetry.${key} 必须是布尔值`);
        }
      }
      if (
        t.governanceMode !== undefined &&
        !['off', 'remind', 'ask', 'enforce'].includes(t.governanceMode)
      ) {
        throw new Error('telemetry.governanceMode 只能是 off / remind / ask / enforce');
      }
      for (const key of ['warnTokens', 'askTokens', 'blockTokens', 'askDirectFiles', 'blockDirectFiles'] as const) {
        if (t[key] !== undefined) {
          if (
            typeof t[key] !== 'number' ||
            !Number.isFinite(t[key]) ||
            Math.trunc(t[key] as number) !== t[key]
          ) {
            throw new Error(`telemetry.${key} 必须是整数`);
          }
        }
      }
    }
    const telemetry = normalizeTelemetry(
      patch.telemetry
        ? { ...current.telemetry, ...patch.telemetry }
        : current.telemetry,
    );

    // 1) 角色：若提交则逐个校验，且必填内置角色安全底线不可缺失
    let nextRoles: RoleSpec[];
    if (patch.roles !== undefined) {
      if (!Array.isArray(patch.roles) || patch.roles.length === 0) {
        throw new Error('roles 不能为空数组');
      }
      const seen = new Set<string>();
      nextRoles = patch.roles.map((role) => {
        const normalized = this.validateRoleSpec(role);
        if (seen.has(normalized.id)) {
          throw new Error(`角色 id 重复: ${normalized.id}`);
        }
        seen.add(normalized.id);
        return normalized;
      });
    } else {
      nextRoles = current.roles;
    }
    const roleIds = new Set(nextRoles.map((r) => r.id));
    for (const required of OrchestratorService.REQUIRED_CORE_ROLE_IDS) {
      if (!roleIds.has(required)) {
        throw new Error(`必填内置角色不可删除: ${required}`);
      }
    }

    // 2) 档位：若提交则校验目标占比与角色引用
    let nextProfiles: RatioProfile[];
    if (patch.profiles !== undefined) {
      if (!Array.isArray(patch.profiles) || patch.profiles.length === 0) {
        throw new Error('profiles 不能为空数组');
      }
      const seen = new Set<string>();
      nextProfiles = patch.profiles.map((profile) => {
        const normalized = this.validateRatioProfile(profile, roleIds);
        if (seen.has(normalized.id)) {
          throw new Error(`档位 id 重复: ${normalized.id}`);
        }
        seen.add(normalized.id);
        return normalized;
      });
    } else {
      nextProfiles = current.profiles;
    }
    const profileIds = new Set(nextProfiles.map((p) => p.id));
    // 角色变更后核验既有档位引用仍完整，避免保存出悬空引用
    if (patch.roles !== undefined && patch.profiles === undefined) {
      for (const profile of nextProfiles) {
        for (const phase of OrchestratorService.VALID_PHASES) {
          const roleId = profile.phaseRoles?.[phase];
          if (!roleId || !roleIds.has(roleId)) {
            throw new Error(
              `档位 ${profile.id} 的阶段 ${phase} 引用了不存在的角色: ${String(roleId)}`,
            );
          }
        }
        const escTo = profile.escalation?.escalateTo;
        if (escTo !== 'primary-host' && (!escTo || !roleIds.has(escTo))) {
          throw new Error(`档位 ${profile.id} 的升级目标角色不存在: ${String(escTo)}`);
        }
      }
    }

    // 3) 运行时守卫与保留策略
    const runtime = this.validateRuntimePatch(
      normalizeRuntime(current.runtime),
      patch.runtime,
      profileIds,
    );
    const retention = this.validateRetentionPatch(
      normalizeRetention(current.retention),
      patch.retention,
    );
    // 3b) 节点级自动续跑/重试策略（maxAutoRetries 严格校验 0~5）
    let retryPolicy = normalizeRetryPolicy(current.retryPolicy);
    if (patch.retryPolicy !== undefined) {
      if (patch.retryPolicy === null || typeof patch.retryPolicy !== 'object') {
        throw new Error('retryPolicy 配置必须是对象');
      }
      const rp = patch.retryPolicy;
      if (rp.maxAutoRetries !== undefined) {
        if (
          typeof rp.maxAutoRetries !== 'number' ||
          !Number.isFinite(rp.maxAutoRetries) ||
          Math.trunc(rp.maxAutoRetries) !== rp.maxAutoRetries ||
          rp.maxAutoRetries < 0 ||
          rp.maxAutoRetries > 5
        ) {
          throw new Error('retryPolicy.maxAutoRetries 必须是 0~5 的整数');
        }
      }
      if (
        rp.autoResumeOnStepLimit !== undefined &&
        typeof rp.autoResumeOnStepLimit !== 'boolean'
      ) {
        throw new Error('retryPolicy.autoResumeOnStepLimit 必须是布尔值');
      }
      if (
        rp.exhaustedAction !== undefined &&
        rp.exhaustedAction !== 'report_host'
      ) {
        throw new Error("retryPolicy.exhaustedAction 只能是 'report_host'");
      }
      retryPolicy = normalizeRetryPolicy({
        ...retryPolicy,
        ...rp,
      });
    }

    // 3c) v1.3.0：流程预设持久化与严格校验（内置模板 + 个人自定义最多 5 套）
    let nextWorkflowPresets: WorkflowPreset[];
    if (patch.resetWorkflowPresets === true) {
      nextWorkflowPresets = createDefaultWorkflowPresets();
    } else if (patch.workflowPresets !== undefined) {
      if (!Array.isArray(patch.workflowPresets) || patch.workflowPresets.length === 0) {
        throw new Error('workflowPresets 不能为空数组');
      }
      const seenPresetIds = new Set<string>();
      nextWorkflowPresets = patch.workflowPresets.map((preset) => {
        const normalized = this.validateWorkflowPreset(preset);
        if (seenPresetIds.has(normalized.id)) {
          throw new Error(`流程预设 id 重复: ${normalized.id}`);
        }
        seenPresetIds.add(normalized.id);
        return normalized;
      });
      const customPresetCount = nextWorkflowPresets.filter(
        (preset) => preset.builtin !== true,
      ).length;
      if (customPresetCount > MAX_CUSTOM_WORKFLOW_PRESETS) {
        throw new Error(`最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人流程配置`);
      }
    } else {
      nextWorkflowPresets = normalizeWorkflowPresets(current.workflowPresets);
    }
    if (
      patch.activeWorkflowPresetId !== undefined &&
      typeof patch.activeWorkflowPresetId !== 'string'
    ) {
      throw new Error('activeWorkflowPresetId 必须是字符串');
    }
    const requestedActivePresetId =
      typeof patch.activeWorkflowPresetId === 'string'
        ? patch.activeWorkflowPresetId.trim()
        : undefined;
    const activePresetCandidate =
      requestedActivePresetId ??
      (patch.resetWorkflowPresets === true
        ? DEFAULT_ACTIVE_WORKFLOW_PRESET_ID
        : current.activeWorkflowPresetId);
    const nextActiveWorkflowPresetId = resolveActiveWorkflowPresetId(
      nextWorkflowPresets,
      activePresetCandidate,
    );

    const saved = this.saveConfig({
      ...current,
      roles: nextRoles,
      profiles: nextProfiles,
      telemetry,
      retention,
      runtime,
      retryPolicy,
      workflowPresets: nextWorkflowPresets,
      activeWorkflowPresetId: nextActiveWorkflowPresetId,
    });
    void saved;
    return this.getGlobalOverview();
  }

  /** 从 UI 注册本机 Agent（自定义 CLI 或 OpenAI 兼容 API），立刻持久化并热生效 */
  async registerAgentFromUi(
    input:
      | {
          kind: 'cli';
          cli: Partial<CustomCliSpec> & { id: string };
          costTier?: CostTier;
          roleLabel?: string;
          permissionMode?: PermissionMode;
          defaultModel?: string;
        }
      | { kind: 'openai-compat'; spec: OpenAiCompatSpec },
  ): Promise<GlobalOverviewPayload> {
    const cfg = this.getConfig();
    const roles = [...cfg.roles];

    if (input.kind === 'cli') {
      const cli = input.cli;
      if (!cli || typeof cli !== 'object') {
        throw new Error('缺少 cli 配置');
      }
      const id = typeof cli.id === 'string' ? cli.id.trim() : '';
      if (!OrchestratorService.AGENT_ID_RE.test(id)) {
        throw new Error('CLI Agent id 必须以字母开头，仅含字母、数字、下划线与短横线（2~40 位）');
      }
      if (OrchestratorService.BUILTIN_ADAPTER_IDS.includes(id)) {
        throw new Error(`不可覆盖内置核心适配器: ${id}`);
      }
      // v1.4.0：argsTemplate / parser / command 缺省时自动套用内置零配置配方并探测本机路径
      const normalizedCli = this.resolveCustomCliSpec({ ...cli, id });
      const costTier: CostTier = OrchestratorService.VALID_COST_TIERS.includes(
        input.costTier ?? 'standard',
      )
        ? (input.costTier ?? 'standard')
        : 'standard';
      const permissionMode: PermissionMode =
        input.permissionMode &&
        OrchestratorService.VALID_PERMISSION_MODES.includes(input.permissionMode)
          ? input.permissionMode
          : 'accept-edits';

      const customClis = [...(cfg.customClis ?? [])];
      const cliIdx = customClis.findIndex((item) => item.id === id);
      if (cliIdx >= 0) customClis[cliIdx] = normalizedCli;
      else customClis.push(normalizedCli);

      const roleId = `agent-${id}`;
      const nextRole: RoleSpec = {
        id: roleId,
        archetype: 'executor',
        label:
          (input.roleLabel && input.roleLabel.trim()) ||
          `${normalizedCli.displayName} · ${input.defaultModel?.trim() || '自定义 CLI'}`,
        description: `通过本机自定义 CLI (${normalizedCli.command}) 接入的 Agent`,
        permissionMode,
        modelConfig: {
          adapter: id,
          model: input.defaultModel?.trim() || 'default',
          costTier,
        },
      };
      const roleIdx = roles.findIndex((r) => r.id === roleId);
      if (roleIdx >= 0) roles[roleIdx] = nextRole;
      else roles.push(nextRole);

      this.saveConfig({ ...cfg, customClis, roles });
      this.adapters.register(new CustomCliAdapter(normalizedCli));
      return this.getGlobalOverview({ forceProbe: true });
    }

    if (input.kind === 'openai-compat') {
      const spec = input.spec;
      if (!spec || typeof spec !== 'object') {
        throw new Error('缺少 OpenAI 兼容 Agent 配置');
      }
      const id = typeof spec.id === 'string' ? spec.id.trim() : '';
      if (!OrchestratorService.AGENT_ID_RE.test(id)) {
        throw new Error('OpenAI 兼容 Agent id 必须以字母开头，仅含字母、数字、下划线与短横线（2~40 位）');
      }
      if (OrchestratorService.BUILTIN_ADAPTER_IDS.includes(id)) {
        throw new Error(`不可覆盖内置核心适配器: ${id}`);
      }
      const displayName =
        typeof spec.displayName === 'string' ? spec.displayName.trim() : '';
      if (!displayName) throw new Error('OpenAI 兼容 Agent 缺少 displayName');
      const model = typeof spec.model === 'string' ? spec.model.trim() : '';
      if (!model) throw new Error('OpenAI 兼容 Agent 缺少 model');
      const costTier: CostTier = OrchestratorService.VALID_COST_TIERS.includes(
        spec.costTier,
      )
        ? spec.costTier
        : (() => {
            throw new Error(`costTier 非法: ${String(spec.costTier)}`);
          })();

      const rawKeyEnv = typeof spec.apiKeyEnv === 'string' ? spec.apiKeyEnv.trim() : '';
      const rawBaseEnv =
        typeof spec.baseUrlEnv === 'string' ? spec.baseUrlEnv.trim() : '';
      for (const [label, value] of [
        ['apiKeyEnv', rawKeyEnv],
        ['baseUrlEnv', rawBaseEnv],
      ] as const) {
        if (/^(sk-|xai-|Bearer\s)/i.test(value)) {
          throw new Error(
            `禁止保存明文密钥（${label} 只允许填写环境变量名，如 MY_MODEL_API_KEY）`,
          );
        }
        if (!OrchestratorService.ENV_NAME_RE.test(value)) {
          throw new Error(
            `${label} 必须是合法环境变量名（大写字母开头，仅含大写字母、数字与下划线，2~64 位）`,
          );
        }
      }
      let baseUrl: string | undefined;
      if (spec.baseUrl !== undefined && spec.baseUrl !== '') {
        if (typeof spec.baseUrl !== 'string') {
          throw new Error('baseUrl 必须是字符串');
        }
        const trimmedUrl = spec.baseUrl.trim();
        if (!/^https?:\/\//i.test(trimmedUrl)) {
          throw new Error('baseUrl 仅允许 http:// 或 https:// 协议');
        }
        try {
          const parsed = new URL(trimmedUrl);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('bad protocol');
          }
          baseUrl = trimmedUrl.replace(/\/+$/, '');
        } catch {
          throw new Error(`baseUrl 不是合法 URL: ${trimmedUrl}`);
        }
      }
      if (
        spec.reasoningEffort !== undefined &&
        !['low', 'medium', 'high', 'xhigh'].includes(spec.reasoningEffort)
      ) {
        throw new Error(`reasoningEffort 非法: ${String(spec.reasoningEffort)}`);
      }
      if (
        spec.permissionMode !== undefined &&
        !OrchestratorService.VALID_PERMISSION_MODES.includes(spec.permissionMode)
      ) {
        throw new Error(`permissionMode 非法: ${String(spec.permissionMode)}`);
      }

      const normalizedSpec: OpenAiCompatSpec = {
        id,
        displayName,
        model,
        costTier,
        baseUrlEnv: rawBaseEnv,
        apiKeyEnv: rawKeyEnv,
        ...(baseUrl ? { baseUrl } : {}),
        ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
        ...(spec.permissionMode ? { permissionMode: spec.permissionMode } : {}),
      };
      // OpenAICompatAdapter 读取 extra.baseUrlEnv / apiKeyEnv / baseUrl
      const openaiCompatAgents = [...(cfg.openaiCompatAgents ?? [])];
      const idx = openaiCompatAgents.findIndex((item) => item.id === id);
      if (idx >= 0) openaiCompatAgents[idx] = normalizedSpec;
      else openaiCompatAgents.push(normalizedSpec);

      const roleId = `agent-${id}`;
      const permissionMode = normalizedSpec.permissionMode ?? 'read-only';
      const nextRole: RoleSpec = {
        id: roleId,
        archetype:
          permissionMode === 'read-only' ? 'reviewer' : 'executor',
        label: `${displayName} · ${model}`,
        description: `通过 OpenAI 兼容 API 接入（密钥来自环境变量 ${rawKeyEnv}）`,
        permissionMode,
        modelConfig: {
          adapter: 'openai-compat',
          model,
          costTier,
          ...(normalizedSpec.reasoningEffort
            ? { reasoningEffort: normalizedSpec.reasoningEffort }
            : {}),
          extra: {
            baseUrlEnv: rawBaseEnv,
            apiKeyEnv: rawKeyEnv,
            ...(baseUrl ? { baseUrl } : {}),
          },
        },
      };
      const roleIdx = roles.findIndex((r) => r.id === roleId);
      if (roleIdx >= 0) roles[roleIdx] = nextRole;
      else roles.push(nextRole);

      this.saveConfig({ ...cfg, openaiCompatAgents, roles });
      return this.getGlobalOverview();
    }

    throw new Error('不支持的 Agent 注册类型');
  }

  /** 删除自定义 CLI / OpenAI 兼容 Agent 及其对应角色（保护内置核心适配器不被误删） */
  async removeCustomAgent(id: string): Promise<GlobalOverviewPayload> {
    const raw = typeof id === 'string' ? id.trim() : '';
    if (!raw) throw new Error('Agent id 不能为空');
    if (
      OrchestratorService.BUILTIN_ADAPTER_IDS.includes(raw) ||
      OrchestratorService.REQUIRED_CORE_ROLE_IDS.includes(raw) ||
      DEFAULT_ROLES.some((role) => role.id === raw)
    ) {
      throw new Error(`内置核心适配器/角色不可删除: ${raw}`);
    }
    const targetId = raw.startsWith('agent-') ? raw.slice('agent-'.length) : raw;
    if (OrchestratorService.BUILTIN_ADAPTER_IDS.includes(targetId)) {
      throw new Error(`内置核心适配器/角色不可删除: ${raw}`);
    }
    const cfg = this.getConfig();
    const customClis = cfg.customClis ?? [];
    const openaiCompatAgents = cfg.openaiCompatAgents ?? [];
    const hasCli = customClis.some((item) => item.id === targetId);
    const hasOpenAi = openaiCompatAgents.some((item) => item.id === targetId);
    const roleId = `agent-${targetId}`;
    const hasRole = cfg.roles.some((role) => role.id === roleId);
    if (!hasCli && !hasOpenAi && !hasRole) {
      throw new Error(`未找到自定义 Agent: ${raw}`);
    }
    const nextClis = customClis.filter((item) => item.id !== targetId);
    const nextOpenAi = openaiCompatAgents.filter((item) => item.id !== targetId);
    const nextRoles = cfg.roles.filter((role) => role.id !== roleId);
    this.saveConfig({
      ...cfg,
      customClis: nextClis,
      openaiCompatAgents: nextOpenAi,
      roles: nextRoles,
    });
    return this.getGlobalOverview({ forceProbe: true });
  }

  /** 执行宿主会话生命周期安全 GC 并返回最新总控概览 */
  async runLifecycleCleanup(input: {
    action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
    pipelineId?: string;
    dryRun?: boolean;
  }): Promise<{ result: LifecycleCleanupResult; overview: GlobalOverviewPayload }> {
    const cfg = this.getConfig();
    const retention = normalizeRetention(cfg.retention);
    const result = executeSafeLifecycleCleanup({
      store: this.store,
      retention,
      action: input.action,
      ...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
      dryRun: input.dryRun ?? true,
      ...(this.brainRoot ? { brainRoot: this.brainRoot } : {}),
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
    });
    if (!result.dryRun && result.matched.length > 0) this.broadcastChange();
    const overview = await this.getGlobalOverview();
    return { result, overview };
  }

  /** 生命周期扫描只读报告（供总控页与诊断使用） */
  scanLifecycle(): LifecycleScanReport {
    const cfg = this.getConfig();
    const activeAgentIds = new Set(this.activeHandles.keys());
    const nowMs = Date.now();
    return scanPipelineLifecycle({
      store: this.store,
      retention: normalizeRetention(cfg.retention),
      ...(this.brainRoot ? { brainRoot: this.brainRoot } : {}),
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
      isAgentRunning: (agent) =>
        isAgentEffectivelyRunning(agent, { activeAgentIds, nowMs }),
    });
  }

  /* ------------------ 遥测总控 / 链路追踪 / 0-Token 测评 / 跨会话监控 ------------------ */

  getTelemetryConfig(): TelemetryConfig {
    return { ...this.telemetryCache };
  }

  updateTelemetryConfig(patch: Partial<TelemetryConfig>): TelemetryConfig {
    const prev = this.telemetryCache;
    // 通用合并：保留全部既有字段（含治理模式 / 三级阈值 / Stop 钩子 / 临时放行），仅覆盖显式传入的字段
    const merged: Record<string, unknown> = { ...prev };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value;
    }
    const next = normalizeTelemetry(merged as Partial<TelemetryConfig>);
    const cfg = this.getConfig();
    cfg.telemetry = next;
    this.store.saveConfig(cfg);
    this.telemetryCache = next;
    this.broadcastChange();
    return { ...next };
  }

  /**
   * 列出可认领的宿主会话候选（用于右侧面板未绑定会话时的认领卡片）：
   * - 仅取有非空 hostConversationId 的流水线，按会话去重分组（每组取最新 updatedAt 的流水线）；
   * - 统计该会话组内正在运行（running）的子 Agent 总数；
   * - 排序：有运行中优先，其次 updatedAt 降序，最多返回 limit 条。
   */
  listSessionCandidates(limit = 6): SessionCandidate[] {
    const pipelines = this.store.listPipelines();
    const groups = new Map<string, PipelineRecord[]>();
    for (const pipeline of pipelines) {
      const conversationId = pipeline.hostConversationId?.trim();
      if (!conversationId) continue;
      const existing = groups.get(conversationId);
      if (existing) existing.push(pipeline);
      else groups.set(conversationId, [pipeline]);
    }
    if (groups.size === 0) return [];

    const runningByPipeline = new Map<string, number>();
    const activeAgentIds = new Set(this.activeHandles.keys());
    const nowMs = Date.now();
    for (const agent of this.store.listAgents()) {
      if (
        !isAgentEffectivelyRunning(agent, {
          activeAgentIds,
          nowMs,
        })
      ) {
        continue;
      }
      runningByPipeline.set(
        agent.pipelineId,
        (runningByPipeline.get(agent.pipelineId) ?? 0) + 1,
      );
    }

    const candidates: SessionCandidate[] = [];
    for (const [conversationId, group] of groups) {
      const sorted = [...group].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      );
      const latest = sorted[0];
      if (!latest) continue;
      const officialTitle = lookupAntigravityConversationTitle(conversationId);
      const conversationTitle =
        officialTitle ||
        latest.hostConversationTitle?.trim() ||
        sorted
          .map((p) => p.hostConversationTitle?.trim())
          .find((title): title is string => Boolean(title));
      let runningAgents = 0;
      for (const pipeline of sorted) {
        runningAgents += runningByPipeline.get(pipeline.id) ?? 0;
      }
      candidates.push({
        conversationId,
        ...(conversationTitle ? { conversationTitle } : {}),
        latestPipelineId: latest.id,
        latestTitle: latest.title,
        cwd: latest.cwd,
        status: latest.status,
        runningAgents,
        updatedAt: latest.updatedAt,
      });
    }

    candidates.sort((a, b) => {
      const aRunning = a.runningAgents > 0 ? 1 : 0;
      const bRunning = b.runningAgents > 0 ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const max = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 6;
    return candidates.slice(0, max);
  }

  /** 跨会话全局监控：总控关闭时直接返回 { enabled: false, sessions: [] } */
  monitorSessions(opts: {
    activeOnly?: boolean;
    includeEval?: boolean;
    limit?: number;
  } = {}): { enabled: boolean; sessions: SessionMonitorEntry[] } {
    if (!this.telemetryCache.crossSessionMonitorEnabled) {
      return { enabled: false, sessions: [] };
    }
    const cfg = this.getConfig();
    const includeEval =
      opts.includeEval !== false && this.telemetryCache.evalEnabled;
    const activeAgentIds = new Set(this.activeHandles.keys());
    const nowMs = Date.now();
    const effectiveAgents = this.normalizeAgentsRunningStatus(
      this.store.listAgents(),
      { activeAgentIds, nowMs },
    );
    const sessions = buildCrossSessionMonitor({
      pipelines: this.store.listPipelines(),
      agents: effectiveAgents,
      profiles: cfg.profiles,
      includeEval,
      activeOnly: opts.activeOnly,
      limit: opts.limit,
      evalForPipeline: includeEval
        ? (pipelineId) => {
            const report = this.buildEvalReport(pipelineId);
            return report
              ? { overallScore: report.overallScore, alerts: report.alerts }
              : undefined;
          }
        : undefined,
    });
    return { enabled: true, sessions };
  }

  /** 链路追踪 + 0-Token 测评统一出口（严格尊重 traceEnabled / evalEnabled 开关） */
  getTraceAndEval(pipelineId?: string): TraceEvalPayload {
    const telemetry = this.getTelemetryConfig();
    const pid = pipelineId ?? this.store.listPipelines()[0]?.id;
    const spans =
      telemetry.traceEnabled && pid ? this.store.listTraceSpans(pid) : [];
    const evalReport =
      telemetry.evalEnabled && pid ? this.buildEvalReport(pid) : undefined;
    return {
      telemetry,
      ...(pid ? { pipelineId: pid } : {}),
      spans,
      ...(evalReport ? { evalReport } : {}),
    };
  }

  /* ------------------ Schema v2：跨端全局分析 / 遥测导出 / 旧目录合并 ------------------ */

  /** 生成跨宿主（Antigravity + Codex 等）全局聚合分析报告（0-Token 纯读） */
  getAnalyticsReport(windowDays = 30): AnalyticsReport {
    return computeAnalyticsReport({ store: this.store, windowDays });
  }

  /** 导出标准化遥测包（jsonl 或 otlp-json） */
  exportTelemetry(
    format: 'jsonl' | 'otlp-json',
    windowDays = 30,
  ): TelemetryExportResult {
    return exportTelemetryBundle({ store: this.store, format, windowDays });
  }

  /** 安全合并旧数据目录（优先旧品牌 plugin_data/agent-pinhaofan 或 ~/.agent-pinhaofan，dryRun 默认 true 更安全） */
  importLegacyData(dryRun = true, legacyDir?: string): LegacyMergeResult {
    const dir = legacyDir?.trim() || resolveLegacyMergeDir();
    return mergeLegacyDataDir({ targetStore: this.store, legacyDir: dir, dryRun });
  }

  private buildEvalReport(pipelineId: string): PipelineEvalReport | undefined {
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return undefined;
    const cfg = this.getConfig();
    const profile =
      cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
    const agents = this.store.listAgents(pipelineId);
    const ratio = profile
      ? computeRatioBreakdown(pipeline, agents, profile)
      : undefined;
    const spans = this.store.listTraceSpans(pipelineId);
    return this.evaluator.evaluate({ pipeline, agents, profile, ratio, spans });
  }

  private traceIdFor(pipelineId: string): string {
    return `tr-${pipelineId}`;
  }

  /** 仅在追踪开启时读取流水线的宿主会话绑定，关闭时不产生额外 IO */
  private traceHostConversationId(pipelineId: string): string | undefined {
    return this.store.getPipeline(pipelineId)?.hostConversationId;
  }

  upsertRole(role: RoleSpec): WorkbenchConfig {
    const cfg = this.getConfig();
    const idx = cfg.roles.findIndex((r) => r.id === role.id);
    if (idx >= 0) cfg.roles[idx] = role;
    else cfg.roles.push(role);
    return this.saveConfig(cfg);
  }

  upsertProfile(profile: RatioProfile): WorkbenchConfig {
    const cfg = this.getConfig();
    const idx = cfg.profiles.findIndex((p) => p.id === profile.id);
    if (idx >= 0) cfg.profiles[idx] = profile;
    else cfg.profiles.push(profile);
    return this.saveConfig(cfg);
  }

  createPipeline(input: {
    title: string;
    cwd: string;
    profileId?: RatioProfileId;
    hostKind?: string;
    conversationId?: string;
    conversationTitle?: string;
    /** v2.1.0：可选工作流模式 ID（内置 5 套 / 别名 default 等 / 用户自定义预设），缺省取当前激活预设 */
    workflowPresetId?: string;
    /** v2.1.0：AI 自主选型理由（持久化并用于向用户公示） */
    workflowReason?: string;
  }): PipelineRecord {
    const cfg = this.getConfig();
    const runtime = normalizeRuntime(cfg.runtime);
    const fallbackProfileId = cfg.profiles.some((p) => p.id === runtime.defaultProfileId)
      ? runtime.defaultProfileId
      : cfg.profiles.some((p) => p.id === 'ratio-10')
        ? 'ratio-10'
        : cfg.profiles[0]?.id ?? 'ratio-10';
    const profileId =
      input.profileId && cfg.profiles.some((p) => p.id === input.profileId)
        ? input.profileId
        : fallbackProfileId;
    const now = new Date().toISOString();
    const createdAtMs = Date.parse(now);
    const pipelineHostKind = input.hostKind ?? this.defaultHostKind;
    // v2.1.0：固化本次选用的工作流模式与步骤链（显式传入优先，缺省取当前激活预设；
    // 内置 5 套 + 兼容别名 default / default-standard / default-race-compare + 用户自定义预设均可解析）
    const configuredWorkflowPresets = normalizeWorkflowPresets(
      cfg.workflowPresets,
    );
    const workflowLookupPool: WorkflowPreset[] = [...configuredWorkflowPresets];
    for (const builtin of createDefaultWorkflowPresets()) {
      if (!workflowLookupPool.some((preset) => preset.id === builtin.id)) {
        workflowLookupPool.push(builtin);
      }
    }
    const requestedWorkflowId =
      typeof input.workflowPresetId === 'string' && input.workflowPresetId.trim()
        ? input.workflowPresetId.trim()
        : undefined;
    const activeWorkflowId = resolveActiveWorkflowPresetId(
      configuredWorkflowPresets,
      cfg.activeWorkflowPresetId,
    );
    const resolvedWorkflowPreset =
      (requestedWorkflowId
        ? findWorkflowPreset(workflowLookupPool, requestedWorkflowId)
        : undefined) ??
      findWorkflowPreset(workflowLookupPool, activeWorkflowId);
    const workflowReason =
      typeof input.workflowReason === 'string' &&
      input.workflowReason.trim().length > 0
        ? input.workflowReason.trim()
        : undefined;
    const resolvedConversationTitle = resolveHostConversationTitle({
      hostKind: pipelineHostKind,
      conversationId: input.conversationId,
      cwd: input.cwd,
      existingTitle: input.conversationTitle,
      ...(this.codexSessionsRoot
        ? { codexSessionsRoot: this.codexSessionsRoot }
        : {}),
      ...(this.brainRoot ? { antigravityBrainRoot: this.brainRoot } : {}),
    });
    // 建流水线瞬间立刻采样主会话探针（含 Codex 按 cwd 回退匹配 rollout + total_token_usage 基线）
    const probeSample = this.hostProbes.measure(
      pipelineHostKind,
      input.conversationId,
      {
        cwd: input.cwd,
        ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
      },
    );
    const baselineBytes = probeSample
      ? probeSample.bytes
      : input.conversationId
        ? measureConversationTranscriptBytes(input.conversationId, this.brainRoot)
        : undefined;
    const sessionTotalTokens =
      typeof probeSample?.totalTokens === 'number' && probeSample.totalTokens > 0
        ? probeSample.totalTokens
        : undefined;
    // 只要命中 Codex rollout（即使此刻文件尚无 token_count），立即固化 0 基线与文件路径：
    // 确保后续第一笔主会话消耗按 total_token_usage - 0 完整计入，绝不再漏计或误绑其他会话。
    const codexProbe =
      probeSample?.sourceKind === 'codex_rollout' ? probeSample : undefined;
    const codexBaselineTokens = codexProbe
      ? Math.max(0, codexProbe.totalTokens ?? 0)
      : undefined;
    const rawCodexRolloutPath = codexProbe?.sourcePath;
    const codexRolloutPath =
      typeof rawCodexRolloutPath === 'string' && rawCodexRolloutPath.trim()
        ? rawCodexRolloutPath.trim()
        : undefined;
    const hostTokenSource: HostTokenSource | undefined =
      probeSample?.sourceKind === 'antigravity_transcript'
        ? 'antigravity_transcript'
        : codexProbe
          ? 'codex_rollout'
          : undefined;
    const pipeline: PipelineRecord = {
      id: `pf-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      title: input.title.trim() || '未命名 AgentSidecar 任务',
      cwd: input.cwd,
      hostKind: pipelineHostKind,
      ...(input.conversationId ? { hostConversationId: input.conversationId } : {}),
      ...(resolvedConversationTitle
        ? { hostConversationTitle: resolvedConversationTitle }
        : {}),
      ...(baselineBytes !== undefined
        ? { primaryHostBaselineBytes: baselineBytes, lastSpawnHostBytes: baselineBytes }
        : {}),
      ...(hostTokenSource ? { primaryHostTokenSource: hostTokenSource } : {}),
      ...(sessionTotalTokens !== undefined
        ? { primaryHostSessionTotalTokens: sessionTotalTokens }
        : {}),
      ...(codexBaselineTokens !== undefined
        ? { primaryHostBaselineTokens: codexBaselineTokens }
        : {}),
      ...(codexRolloutPath ? { primaryHostRolloutPath: codexRolloutPath } : {}),
      profileId,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      agentIds: [],
      gates: [],
      gateHistory: [],
      ...(resolvedWorkflowPreset
        ? {
            workflowPresetId: resolvedWorkflowPreset.id,
            workflowPresetName: resolvedWorkflowPreset.name,
            workflowSteps: structuredClone(resolvedWorkflowPreset.steps),
          }
        : {}),
      ...(workflowReason ? { workflowReason } : {}),
      primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.store.savePipeline(pipeline);
    this.broadcastChange(pipeline.id);
    return pipeline;
  }

  updatePipelineProfile(
    pipelineId: string,
    profileId: RatioProfileId,
  ): PipelineRecord {
    const pipeline = this.requirePipeline(pipelineId);
    const cfg = this.getConfig();
    const profile = cfg.profiles.find((p) => p.id === profileId);
    if (!profile) {
      throw new Error(`未知 AgentSidecar 档位: ${profileId}`);
    }
    const oldProfileId = pipeline.profileId;
    pipeline.profileId = profileId;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);

    const anchorAgentId = pipeline.agentIds[pipeline.agentIds.length - 1] ?? 'system';
    this.emitEvent(pipeline.id, anchorAgentId, {
      kind: 'status_changed',
      title: '切换 AgentSidecar 档位',
      text: `${oldProfileId} -> ${profileId} (目标强模型占比 ${Math.round(profile.targetStrongRatio * 100)}%)`,
    });
    return pipeline;
  }

  recordPrimaryHostUsage(
    pipelineId: string,
    delta: { inputTokens?: number; outputTokens?: number; steps?: number },
  ): PipelineRecord {
    const pipeline = this.requirePipeline(pipelineId);
    pipeline.primaryHostMetrics.inputTokens += delta.inputTokens ?? 0;
    pipeline.primaryHostMetrics.outputTokens += delta.outputTokens ?? 0;
    pipeline.primaryHostMetrics.steps += delta.steps ?? 0;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);
    this.broadcastChange(pipeline.id);
    return pipeline;
  }

  /**
   * 跨宿主主会话字节测量：优先按 hostKind 走对应 HostUsageProbe（Antigravity / Codex），
   * 未注册该宿主或探针不可用时回退旧 Antigravity transcript.jsonl 测量（向后兼容）。
   */
  private measureHostConversationBytes(
    hostKind: string,
    conversationId?: string,
    opts?: { cwd?: string; createdAtMs?: number; updatedAtMs?: number },
  ): number {
    const sample = this.hostProbes.measure(hostKind, conversationId, opts);
    if (sample) return sample.bytes;
    if (!conversationId) return 0;
    return measureConversationTranscriptBytes(conversationId, this.brainRoot);
  }

  /**
   * 同步主 AI 宿主会话的真实增量消耗：
   * - Codex rollout：按 total_token_usage 与建库基线 primaryHostBaselineTokens 的差值精确增量；
   * - Antigravity transcript：保留原有相对 primaryHostBaselineBytes 的字节增长估算；
   * - 已收口（非 active）流水线直接跳过，且只读同步绝不修改 updatedAt（排序不被污染）。
   */
  private syncPrimaryHostUsage(pipeline: PipelineRecord): { currentBytes: number } {
    if (pipeline.status !== 'active') {
      return { currentBytes: 0 };
    }
    const enabled = this.getTelemetryConfig().supervisorEnabled !== false;
    if (!enabled) {
      return { currentBytes: 0 };
    }
    const createdAtMs = Date.parse(pipeline.createdAt);
    const probeSample = this.hostProbes.measure(
      pipeline.hostKind,
      pipeline.hostConversationId,
      {
        cwd: pipeline.cwd,
        ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
        ...(pipeline.primaryHostRolloutPath
          ? { preferredSourcePath: pipeline.primaryHostRolloutPath }
          : {}),
      },
    );
    let currentBytes = probeSample ? probeSample.bytes : 0;
    if (!probeSample && pipeline.hostConversationId) {
      currentBytes = measureConversationTranscriptBytes(
        pipeline.hostConversationId,
        this.brainRoot,
      );
    }

    const recordedTotal =
      pipeline.primaryHostMetrics.inputTokens +
      pipeline.primaryHostMetrics.outputTokens;
    let tokenIncreased = false;
    let metadataDirty = false;

    // 首次探测命中 rollout 但此前未固化路径时，补齐固化 primaryHostRolloutPath（不触碰 updatedAt）
    const probeRolloutPath =
      probeSample &&
      probeSample.sourceKind === 'codex_rollout' &&
      typeof probeSample.sourcePath === 'string'
        ? probeSample.sourcePath.trim()
        : '';
    if (probeRolloutPath && !pipeline.primaryHostRolloutPath) {
      pipeline.primaryHostRolloutPath = probeRolloutPath;
      metadataDirty = true;
    }

    if (
      probeSample &&
      typeof probeSample.cacheHitRate === 'number' &&
      pipeline.primaryHostMetrics.cacheHitRate !== probeSample.cacheHitRate
    ) {
      pipeline.primaryHostMetrics.cacheHitRate = probeSample.cacheHitRate;
      metadataDirty = true;
    }

    if (
      probeSample &&
      probeSample.sourceKind === 'codex_rollout' &&
      typeof probeSample.totalTokens === 'number' &&
      probeSample.totalTokens > 0
    ) {
      const sessionTotal = probeSample.totalTokens;
      if (pipeline.primaryHostSessionTotalTokens !== sessionTotal) {
        pipeline.primaryHostSessionTotalTokens = sessionTotal;
        metadataDirty = true;
      }
      if (pipeline.primaryHostTokenSource !== 'codex_rollout') {
        pipeline.primaryHostTokenSource = 'codex_rollout';
        metadataDirty = true;
      }
      if (pipeline.primaryHostBaselineTokens === undefined) {
        // 首次探测旧流水线：已有记录视为历史消耗，基线 = 当前全会话 total - 已记录，避免双倍计算
        pipeline.primaryHostBaselineTokens = Math.max(
          0,
          sessionTotal - recordedTotal,
        );
        metadataDirty = true;
      }
      if (pipeline.primaryHostBaselineBytes === undefined && currentBytes > 0) {
        pipeline.primaryHostBaselineBytes = currentBytes;
        metadataDirty = true;
      }
      const delta = Math.max(
        0,
        sessionTotal - pipeline.primaryHostBaselineTokens,
      );
      if (delta > recordedTotal) {
        pipeline.primaryHostMetrics.inputTokens += delta - recordedTotal;
        tokenIncreased = true;
      }
    } else if (probeSample?.sourceKind === 'codex_rollout') {
      // Codex rollout 尚无 token_count：不做字节估算，等真实 total_token_usage 出现后按 0 基线精确增量
    } else {
      if (probeSample && probeSample.sourceKind === 'antigravity_transcript') {
        if (pipeline.primaryHostSessionTotalTokens !== probeSample.estimatedTokens) {
          pipeline.primaryHostSessionTotalTokens = probeSample.estimatedTokens;
          metadataDirty = true;
        }
        if (pipeline.primaryHostTokenSource !== 'antigravity_transcript') {
          pipeline.primaryHostTokenSource = 'antigravity_transcript';
          metadataDirty = true;
        }
      }
      if (pipeline.primaryHostBaselineBytes === undefined && currentBytes > 0) {
        pipeline.primaryHostBaselineBytes = currentBytes;
        metadataDirty = true;
      }
      const baseline = pipeline.primaryHostBaselineBytes ?? currentBytes;
      const estimatedTotal = estimateTokensFromBytes(
        Math.max(0, currentBytes - baseline),
      );
      if (estimatedTotal > recordedTotal) {
        pipeline.primaryHostMetrics.inputTokens += estimatedTotal - recordedTotal;
        tokenIncreased = true;
      }
    }

    if (tokenIncreased) {
      // 仅当 Token 真正增加时才推进 updatedAt 并落盘
      pipeline.updatedAt = new Date().toISOString();
      this.store.savePipeline(pipeline);
    } else if (metadataDirty) {
      // 仅同步口径元数据（cacheHitRate / sessionTotal / source），绝不触碰 updatedAt
      this.store.savePipeline(pipeline);
    }
    return { currentBytes };
  }

  /**
   * MCP Server 每次工具交互时调用：记录保守基线 Token（即使无 transcript.jsonl 的宿主如 Codex，
   * 也能反映主 AI 真实消耗变化）。
   */
  recordMcpInteractionCost(pipelineId: string | undefined, approxChars: number): void {
    if (!pipelineId) return;
    if (this.getTelemetryConfig().supervisorEnabled === false) return;
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return;
    // 已收口流水线不再接收 MCP 交互计费，避免污染历史账单与 updatedAt 排序
    if (pipeline.status !== 'active') return;
    const chars = Number.isFinite(approxChars) && approxChars > 0 ? approxChars : 0;
    const tokens = Math.max(200, Math.round(chars / 3.5));
    pipeline.primaryHostMetrics.inputTokens += tokens;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);
    this.broadcastChange(pipeline.id);
  }

  /** 评估当前流水线的主 AI 监督状态（先同步真实消耗，再产出告警与提醒） */
  getSupervision(pipelineId?: string): SupervisorStatus {
    const enabled = this.getTelemetryConfig().supervisorEnabled !== false;
    const id = pipelineId ?? this.store.listPipelines()[0]?.id;
    const pipeline = id ? this.store.getPipeline(id) : undefined;
    if (!pipeline) {
      return { enabled, overBudget: false, bypassDetected: false, alerts: [] };
    }
    const { currentBytes } = this.syncPrimaryHostUsage(pipeline);
    const agents = this.store.listAgents(pipeline.id);
    const cfg = this.getConfig();
    const profile =
      cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
    const ratio: RatioBreakdown = profile
      ? computeRatioBreakdown(pipeline, agents, profile)
      : {
          targetStrongRatio: 0,
          actualStrongRatio: 0,
          strongTokens: 0,
          standardTokens: 0,
          cheapTokens: 0,
          totalTokens: 0,
          strongSteps: 0,
          cheapSteps: 0,
          byModel: [],
          overBudget: false,
        };
    const hasLocalAgents = agents.some(
      (a) =>
        a.status === 'waiting_host' ||
        (a.executionMode === 'local' &&
          (a.status === 'running' || a.status === 'queued')),
    );
    const telemetry = this.telemetryCache;
    // 将用户自定义治理阈值与遥测配置透传给监督器（未配置时由监督器回退默认阈值）
    const supervisionParams = {
      enabled,
      pipeline,
      ratio,
      currentTranscriptBytes: currentBytes,
      hasLocalAgents,
      telemetry,
      ...(typeof telemetry.warnTokens === 'number' && Number.isFinite(telemetry.warnTokens)
        ? { warnTokens: telemetry.warnTokens }
        : {}),
    };
    return evaluatePrimaryHostSupervision(
      supervisionParams as Parameters<typeof evaluatePrimaryHostSupervision>[0],
    );
  }

  /**
   * 事件驱动的流水线等待（毫秒级响应，不空等满超时）：
   * 供主 AI 调用，感知子 Agent 完成 / 等待宿主 / 超时，并返回最新简报。
   */
  async waitForPipeline(input: {
    pipelineId: string;
    agentIds?: string[];
    waitFor?: 'all' | 'any';
    timeoutSeconds?: number;
  }): Promise<{
    pipelineId: string;
    done: boolean;
    timedOut: boolean;
    completedIds: string[];
    failedIds: string[];
    pausedIds: string[];
    waitingHostIds: string[];
    runningIds: string[];
    digest: string;
  }> {
    const pipeline = this.requirePipeline(input.pipelineId);
    const waitFor: 'all' | 'any' = input.waitFor === 'any' ? 'any' : 'all';
    const rawTimeout = input.timeoutSeconds;
    const timeoutSeconds = Math.min(
      240,
      Math.max(
        1,
        typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
          ? Math.trunc(rawTimeout)
          : 90,
      ),
    );
    const explicitIds =
      input.agentIds && input.agentIds.length > 0
        ? new Set(input.agentIds)
        : undefined;

    const scopedAgents = (): AgentRunRecord[] => {
      const all = this.store.listAgents(pipeline.id);
      return explicitIds ? all.filter((a) => explicitIds.has(a.id)) : all;
    };
    const isBusy = (a: AgentRunRecord): boolean =>
      a.status === 'running' || a.status === 'queued';
    const targetsOf = (agents: AgentRunRecord[]): AgentRunRecord[] =>
      explicitIds ? agents : agents.filter((a) => a.executionMode === 'local');

    const initialInFlightIds = new Set(
      targetsOf(scopedAgents())
        .filter(isBusy)
        .map((a) => a.id),
    );

    return new Promise((resolve) => {
      let settled = false;
      let interval: ReturnType<typeof setInterval> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

      const buildResult = (done: boolean, timedOut: boolean) => {
        const agents = scopedAgents();
        const completedIds = agents
          .filter((a) => a.status === 'completed')
          .map((a) => a.id);
        const failedIds = agents
          .filter((a) => a.status === 'failed')
          .map((a) => a.id);
        // paused / aborted 同属人工中止态，一并归入 pausedIds
        const pausedIds = agents
          .filter((a) => a.status === 'paused' || a.status === 'aborted')
          .map((a) => a.id);
        const waitingHostIds = agents
          .filter((a) => a.status === 'waiting_host')
          .map((a) => a.id);
        const runningIds = agents.filter(isBusy).map((a) => a.id);
        let digest = '';
        try {
          digest = this.getPipelineDigest(pipeline.id);
        } catch {
          digest = '';
        }
        return {
          pipelineId: pipeline.id,
          done,
          timedOut,
          completedIds,
          failedIds,
          pausedIds,
          waitingHostIds,
          runningIds,
          digest,
        };
      };

      const cleanup = () => {
        if (interval) clearInterval(interval);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        this.events.off('change', onChange);
      };

      const finish = (done: boolean, timedOut: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(buildResult(done, timedOut));
      };

      const evaluate = () => {
        if (settled) return;
        const agents = scopedAgents();
        const targetAgents = targetsOf(agents);
        const inFlightTargets = targetAgents.filter(isBusy);
        const waitingHostAgents = agents.filter(
          (a) => a.status === 'waiting_host',
        );
        const localInFlight = agents.filter(
          (a) => a.executionMode === 'local' && isBusy(a),
        );

        // 条件 1：有 waiting_host 子 Agent 且所有本地子 Agent 均已不在途 -> 立刻返回提醒主 AI 别干等自己
        if (waitingHostAgents.length > 0 && localInFlight.length === 0) {
          finish(true, false);
          return;
        }

        if (waitFor === 'any') {
          // 原本就没有在途目标 -> 直接返回
          if (initialInFlightIds.size === 0) {
            finish(true, false);
            return;
          }
          const anyTerminal = targetAgents.some(
            (a) => initialInFlightIds.has(a.id) && this.isTerminalAgentStatus(a.status),
          );
          if (anyTerminal) {
            finish(true, false);
          }
          return;
        }

        // waitFor === 'all'（默认）：全部目标本地子 Agent 均非 running/queued
        if (inFlightTargets.length === 0) {
          finish(true, false);
        }
      };

      function onChange(payload: { pipelineId?: string } | undefined): void {
        if (!payload || !payload.pipelineId || payload.pipelineId === pipeline.id) {
          evaluate();
        }
      }

      this.events.on('change', onChange);
      // 安全定时兜底：外部状态变化（无事件触发）也能在 1s 内被感知
      interval = setInterval(evaluate, 1000);
      timeoutTimer = setTimeout(() => finish(false, true), timeoutSeconds * 1000);
      // 立即评估一次：条件已满足时毫秒级返回
      evaluate();
    });
  }

  /** 按拼好饭档位或显式角色派发一个子 Agent（异步运行，立刻返回记录） */
  async spawnAgent(input: {
    pipelineId?: string;
    title?: string;
    cwd?: string;
    phase?: PipelinePhase;
    roleId?: string;
    prompt: string;
    reasoningEffort?: ReasoningEffort;
    maxSteps?: number;
    skills?: string[];
    mcpHints?: string[];
    workspaceMode?: 'shared' | 'worktree';
    consecutiveFailures?: number;
    conversationId?: string;
    conversationTitle?: string;
    /** 内部选项：是否写入 pipeline.agentIds（自动只读审核旁路默认不写入，保持主实现链锚点稳定） */
    recordInPipelineAgentIds?: boolean;
    /** v1.0.0 DAG 血缘：前置依赖节点 ID 列表 */
    parentNodeIds?: string[];
    /** v1.0.0 入边语义类型 */
    edgeKind?: DagEdgeKind;
    /** v1.0.0 入边展示文案 */
    edgeLabel?: string;
    /** v1.0.0 当前任务链第几轮尝试（从 1 开始） */
    attempt?: number;
    /** v1.0.0 当前任务链最大允许轮次 */
    maxAttempts?: number;
    /** v1.0.0 同任务重试链初始节点 ID */
    rootAgentId?: string;
    /** v1.0.0 节点来源 */
    origin?: AgentRunRecord['origin'];
    /** v1.0.0 以 --resume 接力旧节点的外部会话（旧节点保持终态不被覆盖） */
    resumeSessionId?: string;
    /** v1.1.0：可选父/前驱节点引用（重试/续跑时指向上一轮尝试） */
    parentAgentId?: string;
    /** v1.1.0：是否标记为内部主 Agent（通常仅内部主 Agent 自身） */
    isInternalBoss?: boolean;
    /** v1.1.0：任务拓扑语义（分工/赛马/交接/审核/打回修复） */
    taskPattern?: AgentRunRecord['taskPattern'];
    /** v1.1.0：赛马/分工分组标识（同组节点共享分组） */
    taskGroup?: string;
    /** v1.1.0：可选父 Agent ID 列表（支持 agent ID 或 gate:<id>；审核员/下游节点直接按这些父节点连边） */
    parentAgentIds?: string[];
  }): Promise<{ pipeline: PipelineRecord; agent: AgentRunRecord; escalated: boolean }> {
    const cfg = this.getConfig();
    const pipeline = input.pipelineId
      ? this.requirePipeline(input.pipelineId)
      : this.createPipeline({
          title: input.title ?? input.prompt.slice(0, 48),
          cwd: input.cwd ?? process.cwd(),
          conversationId: input.conversationId,
          conversationTitle: input.conversationTitle,
        });

    // 复用已有流水线时，若原流水线尚未绑定宿主会话，则顺手补填
    if (!pipeline.hostConversationId && input.conversationId) {
      pipeline.hostConversationId = input.conversationId;
      if (input.conversationTitle && !pipeline.hostConversationTitle) {
        pipeline.hostConversationTitle = input.conversationTitle;
      }
    }
    if (input.pipelineId && input.conversationId) {
      this.assertPipelineAccess(pipeline, input.conversationId);
    }

    const runtime = normalizeRuntime(cfg.runtime);
    const profile =
      cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
    const phase: PipelinePhase = input.phase ?? 'implement';
    const resolved = resolveRoleForPhase({
      profile,
      roles: cfg.roles,
      phase,
      consecutiveFailures: input.consecutiveFailures ?? 0,
      overrideRoleId: input.roleId,
      hostKind: pipeline.hostKind,
    });

    const resolvedAdapter = this.adapters.get(resolved.role.modelConfig.adapter);
    if (resolvedAdapter?.executionMode !== 'host-delegated') {
      const liveLocalAgentsInPipeline = this.store
        .listAgents(pipeline.id)
        .filter(
          (a) =>
            a.executionMode === 'local' &&
            (a.status === 'running' || a.status === 'queued'),
        ).length;
      if (liveLocalAgentsInPipeline >= runtime.maxConcurrentAgents) {
        throw new Error(
          `当前流水线运行中的子 Agent 已达并发上限 ${runtime.maxConcurrentAgents}（${liveLocalAgentsInPipeline}/${runtime.maxConcurrentAgents}），请等待收尾或前往「AgentSidecar 总控」调高 maxConcurrentAgents`,
        );
      }
    }

    const globalAddon = runtime.globalSystemAddon.trim();
    const mergedSystemAddon = [resolved.role.systemPromptAddon, globalAddon]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n');
    const role: RoleSpec = {
      ...resolved.role,
      ...(mergedSystemAddon ? { systemPromptAddon: mergedSystemAddon } : {}),
      modelConfig: {
        ...resolved.role.modelConfig,
        reasoningEffort:
          input.reasoningEffort ?? resolved.role.modelConfig.reasoningEffort,
        maxSteps:
          input.maxSteps ??
          resolved.role.modelConfig.maxSteps ??
          runtime.defaultMaxSteps,
      },
    };

    let adapter = this.adapters.get(role.modelConfig.adapter);
    let adapterFallbackNote: string | undefined;
    // v2.0.0：惰性本机 CLI 探测——正常派发不再无条件全量扫描 PATH；
    // 仅当找不到目标适配器，或目标适配器（非 host-delegated）自报 isAvailable() === false 时，
    // 才按需调用 probeAdapters() 查找可回退 CLI，避免每次派发产生额外探测开销。
    let probeStatuses: AdapterProbeStatus[] | undefined;
    const getProbeStatuses = (): AdapterProbeStatus[] => {
      if (!probeStatuses) probeStatuses = this.probeAdapters();
      return probeStatuses;
    };

    // v2.0.0：动态本机 CLI 探测 + 自动回退
    // 若角色指向的适配器尚未注册但属于内置零配置 CLI 配方（claude / gemini / opencode / pi），
    // 本机已安装时自动套用配方热注册。
    if (!adapter) {
      const requestedId = role.modelConfig.adapter;
      const recipe = getBuiltinCliRecipe(requestedId);
      if (!recipe) {
        throw new Error(`未注册的适配器: ${requestedId}`);
      }
      const statuses = getProbeStatuses();
      const requestedStatus = statuses.find((item) => item.id === requestedId);
      if (requestedStatus?.available && requestedStatus.resolvedPath) {
        const autoAdapter = new CustomCliAdapter({
          id: recipe.id,
          displayName: recipe.displayName,
          command: requestedStatus.resolvedPath,
          argsTemplate: [...recipe.argsTemplate],
          ...(recipe.resumeArgsTemplate
            ? { resumeArgsTemplate: [...recipe.resumeArgsTemplate] }
            : {}),
          parser: recipe.parser,
        });
        this.adapters.register(autoAdapter);
        adapter = autoAdapter;
      } else {
        const fallback = this.pickFallbackAdapter(requestedId, statuses);
        if (!fallback) {
          throw new Error(
            this.buildNoLocalCliError(role, requestedId, requestedStatus?.reason),
          );
        }
        adapterFallbackNote =
          `角色 ${role.id} 指向的适配器「${recipe.displayName}」本机不可用` +
          `（${requestedStatus?.reason ?? '未安装'}），已自动回退到本机已安装的 ` +
          `${fallback.adapter.displayName}（${fallback.adapter.id}）` +
          `${fallback.status.resolvedPath ? `：${fallback.status.resolvedPath}` : ''}`;
        role.modelConfig = {
          ...role.modelConfig,
          adapter: fallback.adapter.id,
          model: this.defaultModelForFallbackAdapter(
            fallback.adapter.id,
            role.modelConfig.model,
          ),
        };
        adapter = fallback.adapter;
      }
    }
    if (!adapter) {
      throw new Error(`未注册的适配器: ${role.modelConfig.adapter}`);
    }
    const activeAdapter: WorkerAdapter = adapter;

    // 已注册的本地 CLI 适配器本机未安装/不可用时，自动回退到本机实际已安装的可用外部 CLI
    // （优先级 reasonix → dsh → codex → claude → gemini → opencode → pi），并在事件日志透明记录；
    // 若本机没有任何可用外部 CLI，抛出清晰友好的错误并列出安装命令与 doctor 指引。
    // host-delegated 由宿主内建模型托管，不依赖本机 CLI，绝不允许触发本地 CLI 回退。
    const isHostDelegatedAdapter =
      activeAdapter.executionMode === 'host-delegated' ||
      activeAdapter.id === 'host-delegated' ||
      role.modelConfig.adapter === 'host-delegated';
    // 适配器自报可用性（内置本地 CLI 适配器做纯文件系统快速自检，测试注入的 mock 适配器可显式声明）：
    // 仅当非宿主托管且显式声明不可用（isAvailable() === false）时，才惰性探测并回退到其他本机 CLI。
    let declaredAvailable: boolean | undefined;
    if (
      !isHostDelegatedAdapter &&
      activeAdapter.executionMode === 'local' &&
      activeAdapter.id !== 'openai-compat' &&
      typeof activeAdapter.isAvailable === 'function'
    ) {
      try {
        declaredAvailable = Boolean(await activeAdapter.isAvailable());
      } catch {
        declaredAvailable = undefined;
      }
    }
    if (
      !isHostDelegatedAdapter &&
      activeAdapter.executionMode === 'local' &&
      activeAdapter.id !== 'openai-compat' &&
      declaredAvailable === false
    ) {
      const statuses = getProbeStatuses();
      const targetProbeStatus = statuses.find(
        (item) => item.id === activeAdapter.id,
      );
      const fallback = this.pickFallbackAdapter(activeAdapter.id, statuses);
      if (!fallback) {
        throw new Error(
          this.buildNoLocalCliError(role, activeAdapter.id, targetProbeStatus?.reason),
        );
      }
      adapterFallbackNote =
        `角色 ${role.id} 指向的适配器「${activeAdapter.displayName}」本机不可用` +
        `（${targetProbeStatus?.reason ?? '未安装'}），已自动回退到本机已安装的 ` +
        `${fallback.adapter.displayName}（${fallback.adapter.id}）` +
        `${fallback.status.resolvedPath ? `：${fallback.status.resolvedPath}` : ''}`;
      role.modelConfig = {
        ...role.modelConfig,
        adapter: fallback.adapter.id,
        model: this.defaultModelForFallbackAdapter(
          fallback.adapter.id,
          role.modelConfig.model,
        ),
      };
      adapter = fallback.adapter;
    }

    // v1.1.0 拟人化命名 + 引擎/真实模型元数据 + 对话权限快照（v1.6.0：提前到编译前以便注入团队花名册）
    const agentId = `ag-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const existingPipelineAgents = this.store.listAgents(pipeline.id);
    const fallbackParentNode = [...(input.parentNodeIds ?? [])]
      .reverse()
      .map((nodeId) => this.store.getAgent(nodeId))
      .find((candidate): candidate is AgentRunRecord => Boolean(candidate));
    const resolvedParentAgentId = input.parentAgentId ?? fallbackParentNode?.id;
    const inheritRefId = input.rootAgentId ?? resolvedParentAgentId;
    const inheritedAgent =
      (inheritRefId
        ? existingPipelineAgents.find((a) => a.id === inheritRefId) ??
          this.store.getAgent(inheritRefId)
        : undefined) ?? (input.rootAgentId ? fallbackParentNode : undefined);
    const resolvedRootAgentId =
      input.rootAgentId ?? inheritedAgent?.rootAgentId ?? inheritRefId;
    const existingDisplayNames = existingPipelineAgents
      .map((a) => a.displayName)
      .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
    const displayName =
      (typeof inheritedAgent?.displayName === 'string'
        ? inheritedAgent.displayName.trim()
        : '') ||
      assignAgentDisplayName({
        roleId: role.id,
        roleLabel: role.label,
        archetype: role.archetype,
        phase,
        isInternalBoss: input.isInternalBoss === true,
        existingNames: existingDisplayNames,
      });
    const harness =
      (typeof adapter.harness === 'string' && adapter.harness.trim()) ||
      normalizeHarnessLabel(adapter.id, adapter.displayName, pipeline.hostKind);
    const allowHumanChat = role.allowHumanChat ?? true;

    // v1.6.0：全员互知人名——编译子 Agent prompt 时注入团队花名册、自身称呼与上游父节点拟人名
    const rosterBossAgent = existingPipelineAgents.find(
      (a) => a.isInternalBoss === true,
    );
    const rosterLine = buildTeamRosterSummary(
      pipeline,
      existingPipelineAgents,
      rosterBossAgent,
    );
    const parentRosterRecord =
      [
        ...(resolvedParentAgentId ? [resolvedParentAgentId] : []),
        ...(input.parentAgentIds ?? []),
        ...(input.parentNodeIds ?? []),
      ]
        .map(
          (nodeId) =>
            existingPipelineAgents.find((a) => a.id === nodeId) ??
            this.store.getAgent(nodeId),
        )
        .find((candidate): candidate is AgentRunRecord => Boolean(candidate)) ??
      fallbackParentNode;
    const parentRosterName = parentRosterRecord
      ? parentRosterRecord.displayName?.trim() ||
        fallbackDisplayNameForAgent(parentRosterRecord, [])
      : undefined;
    const teamContextLines = [
      '# 团队上下文契约（全员互知人名）',
      `${rosterLine}；你的称呼：${displayName}`,
      ...(parentRosterName ? [`上游交接自：${parentRosterName}`] : []),
    ];

    const compiled = await this.promptPipeline.compile({
      cwd: pipeline.cwd,
      role,
      userPrompt: input.prompt,
      skills: input.skills,
      mcpHints: input.mcpHints,
      contextSections: [teamContextLines.join('\n')],
    });

    const now = new Date().toISOString();
    const retryPolicy = resolveRetryPolicy(cfg.retryPolicy);
    const attempt = Math.max(1, Math.trunc(input.attempt ?? 1));
    const maxAttempts = Math.max(
      attempt,
      Math.trunc(input.maxAttempts ?? 1 + retryPolicy.maxAutoRetries),
    );
    const resolvedOrigin: AgentRunRecord['origin'] =
      input.origin ??
      (pipeline.origin === 'internal_boss' ||
      Boolean(this.store.loadBossState(pipeline.id)?.bossAgentId)
        ? 'internal_boss'
        : 'external_host');

    const agent: AgentRunRecord = {
      id: agentId,
      pipelineId: pipeline.id,
      phase,
      roleId: role.id,
      roleLabel: role.label,
      archetype: role.archetype,
      adapter: adapter.id,
      executionMode: adapter.executionMode,
      model: role.modelConfig.model,
      costTier: role.modelConfig.costTier,
      reasoningEffort: role.modelConfig.reasoningEffort,
      permissionMode: role.permissionMode,
      cwd: pipeline.cwd,
      workspaceMode: input.workspaceMode ?? 'shared',
      status: adapter.executionMode === 'host-delegated' ? 'waiting_host' : 'running',
      ...(input.resumeSessionId ? { sessionId: input.resumeSessionId } : {}),
      userPrompt: input.prompt,
      compiledPrompt: compiled.compiledPrompt,
      injectedSkills: compiled.resolvedSkills,
      injectedMcpHints: compiled.resolvedMcpHints,
      createdAt: now,
      updatedAt: now,
      metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
      ...(input.parentNodeIds && input.parentNodeIds.length > 0
        ? { parentNodeIds: [...input.parentNodeIds] }
        : {}),
      ...(input.edgeKind ? { edgeKind: input.edgeKind } : {}),
      ...(input.edgeLabel ? { edgeLabel: input.edgeLabel } : {}),
      attempt,
      maxAttempts,
      ...(resolvedRootAgentId ? { rootAgentId: resolvedRootAgentId } : {}),
      ...(resolvedParentAgentId ? { parentAgentId: resolvedParentAgentId } : {}),
      ...(resolvedOrigin ? { origin: resolvedOrigin } : {}),
      displayName,
      harness,
      allowHumanChat,
      ...(input.isInternalBoss === true ? { isInternalBoss: true } : {}),
      ...(input.taskPattern ? { taskPattern: input.taskPattern } : {}),
      ...(input.taskGroup && input.taskGroup.trim()
        ? { taskGroup: input.taskGroup.trim() }
        : {}),
      ...(input.parentAgentIds && input.parentAgentIds.length > 0
        ? { parentAgentIds: [...input.parentAgentIds] }
        : {}),
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };

    if (input.recordInPipelineAgentIds !== false) {
      pipeline.agentIds.push(agent.id);
    }
    pipeline.updatedAt = now;
    // 记录派发瞬间宿主会话 transcript/会话文件字节数，供监督器判断主 AI 是否绕过拼好饭干重活
    if (
      pipeline.hostConversationId ||
      pipeline.hostKind?.trim().toLowerCase() === 'codex'
    ) {
      const createdAtMs = Date.parse(pipeline.createdAt);
      const spawnBytes = this.measureHostConversationBytes(
        pipeline.hostKind,
        pipeline.hostConversationId,
        {
          cwd: pipeline.cwd,
          ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
        },
      );
      if (pipeline.primaryHostBaselineBytes === undefined && spawnBytes > 0) {
        pipeline.primaryHostBaselineBytes = spawnBytes;
      }
      pipeline.lastSpawnHostBytes = spawnBytes;
    }
    this.store.savePipeline(pipeline);
    this.store.saveAgent(agent);

    this.emitEvent(pipeline.id, agent.id, {
      kind: 'run_started',
      title: `启动 ${agent.roleLabel} (${agent.model})`,
      text: resolved.escalated
        ? `触发升级路由 -> ${agent.roleLabel} | 阶段=${phase}`
        : `阶段=${phase} | 思考深度=${agent.reasoningEffort ?? 'default'}`,
    });

    if (adapterFallbackNote) {
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'status_changed',
        title: '适配器自动回退',
        text: adapterFallbackNote,
        data: { requestedAdapter: resolved.role.modelConfig.adapter, fallbackAdapter: adapter.id },
      });
    }

    if (resolved.escalated && this.tracer.enabled) {
      this.tracer.recordInstantSpan({
        traceId: this.traceIdFor(pipeline.id),
        kind: 'escalation',
        name: `升级路由 -> ${agent.roleLabel} (${agent.model})`,
        pipelineId: pipeline.id,
        ...(pipeline.hostConversationId
          ? { hostConversationId: pipeline.hostConversationId }
          : {}),
        agentId: agent.id,
        adapter: agent.adapter,
        model: agent.model,
        costTier: agent.costTier,
        status: 'ok',
        attributes: {
          phase,
          roleId: agent.roleId,
          consecutiveFailures: input.consecutiveFailures ?? 0,
        },
      });
    }

    this.launchAdapterTurn(agent, role, compiled.compiledPrompt, input.resumeSessionId);
    return { pipeline, agent, escalated: resolved.escalated };
  }

  /**
   * 统一异步发消息（真人 & 主 Agent 共用）：
   * - steer / followup：写入信箱，若正在运行则本轮结束后自动 --resume 续跑；若已结束则立刻续跑。
   * - interrupt_and_resume：立刻软中止当前进程并用已落盘 sessionId 带新指令续跑。
   */
  async sendMessage(input: {
    agentId: string;
    from: MessageSender;
    content: string;
    mode?: MessageDeliveryMode;
    conversationId?: string;
  }): Promise<{ message: InboxMessage; agent: AgentRunRecord }> {
    const agent = this.requireAgent(input.agentId);
    const pipeline = this.store.getPipeline(agent.pipelineId);
    if (pipeline) this.assertPipelineAccess(pipeline, input.conversationId);
    // v1.1.0：人工直聊权限强校验（角色在总控被显式设为 false 立即拒绝；agent 快照为 false 且角色未重新改为 true 也拒绝）
    if (input.from === 'human') {
      const cfg = this.getConfig();
      const role = cfg.roles.find((r) => r.id === agent.roleId);
      const roleDisabled = role?.allowHumanChat === false;
      const agentSnapshotDisabled =
        agent.allowHumanChat === false && role?.allowHumanChat !== true;
      if (roleDisabled || agentSnapshotDisabled) {
        throw new Error(HUMAN_CHAT_DISABLED_REASON);
      }
    }
    const mode: MessageDeliveryMode = input.mode ?? 'steer';
    const message: InboxMessage = {
      id: `msg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      pipelineId: agent.pipelineId,
      agentId: agent.id,
      from: input.from,
      mode,
      content: input.content.trim(),
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.store.appendInbox(message);
    this.emitEvent(agent.pipelineId, agent.id, {
      kind: input.from === 'human' ? 'human_msg' : 'manager_msg',
      title:
        input.from === 'human'
          ? `真人指令 (${mode})`
          : `主 Agent 指令 (${mode})`,
      text: message.content,
    });

    const active = this.activeHandles.get(agent.id);
    if (active) {
      if (mode === 'interrupt_and_resume') {
        this.interruptPending.add(agent.id);
        active.abort();
      }
      // steer / followup 保持排队，等待当前 turn 结束自动消费
    } else if (agent.executionMode === 'local') {
      // 子 Agent 已空闲或暂停，立刻消费信箱续跑
      this.drainInboxAndResume(agent.id);
    }

    return { message, agent: this.requireAgent(agent.id) };
  }

  /** 控制子 Agent：暂停 / 中止 / 续跑 / 动态切换角色模型 */
  async controlAgent(input: {
    agentId: string;
    action: 'pause' | 'abort' | 'resume' | 'switch_role';
    roleId?: string;
    reasoningEffort?: ReasoningEffort;
    conversationId?: string;
  }): Promise<AgentRunRecord> {
    const agent = this.requireAgent(input.agentId);
    const pipeline = this.store.getPipeline(agent.pipelineId);
    if (pipeline) this.assertPipelineAccess(pipeline, input.conversationId);
    const handle = this.activeHandles.get(agent.id);

    if (input.action === 'pause' || input.action === 'abort') {
      if (handle) handle.abort();
      agent.status = input.action === 'pause' ? 'paused' : 'aborted';
      agent.updatedAt = new Date().toISOString();
      this.store.saveAgent(agent);
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: input.action === 'pause' ? '已暂停' : '已中止',
      });
      return agent;
    }

    if (input.action === 'switch_role') {
      const cfg = this.getConfig();
      const targetRole = input.roleId
        ? cfg.roles.find((r) => r.id === input.roleId)
        : cfg.roles.find((r) => r.id === agent.roleId);
      if (!targetRole) throw new Error(`未找到角色: ${input.roleId}`);
      const targetAdapter = this.adapters.get(targetRole.modelConfig.adapter);
      if (!targetAdapter) {
        throw new Error(`未注册的适配器: ${targetRole.modelConfig.adapter}`);
      }
      const prevAdapter = agent.adapter;
      agent.roleId = targetRole.id;
      agent.roleLabel = targetRole.label;
      agent.archetype = targetRole.archetype;
      agent.adapter = targetAdapter.id;
      agent.executionMode = targetAdapter.executionMode;
      if (prevAdapter !== targetAdapter.id) {
        // 适配器已变更：旧会话 ID 不再有效，清空避免跨适配器误续跑
        delete agent.sessionId;
      }
      agent.model = targetRole.modelConfig.model;
      agent.costTier = targetRole.modelConfig.costTier;
      agent.permissionMode = targetRole.permissionMode;
      agent.reasoningEffort =
        input.reasoningEffort ?? targetRole.modelConfig.reasoningEffort;
      agent.updatedAt = new Date().toISOString();
      this.store.saveAgent(agent);
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: `动态切换角色 -> ${agent.roleLabel} (${agent.model})`,
      });
      return agent;
    }

    // resume
    if (!handle && agent.executionMode === 'local') {
      this.drainInboxAndResume(agent.id, '请继续完成未竟任务并汇报最新进展。');
    }
    return this.requireAgent(agent.id);
  }

  /**
   * v1.0.0 节点级手动操作：为失败/受阻节点派生独立的续跑或重试后继节点，
   * 或将其失败根因结构化汇报给主 AI（旧节点始终保持终态不被覆盖）。
   */
  async retryOrResumeAgent(
    pipelineId: string,
    agentId: string,
    mode: 'resume' | 'retry' | 'report_host',
    conversationId?: string,
  ): Promise<{
    pipelineId: string;
    mode: 'resume' | 'retry' | 'report_host';
    agent?: AgentRunRecord;
    reportText?: string;
  }> {
    const pipeline = this.requirePipeline(pipelineId);
    this.assertPipelineAccess(pipeline, conversationId);
    if (pipeline.status === 'archived') {
      throw new Error(
        `流水线 ${pipeline.id} 已归档，禁止继续执行重试/续跑/汇报操作`,
      );
    }
    const source = this.requireAgent(agentId);
    if (source.pipelineId !== pipeline.id) {
      throw new Error(
        `子 Agent ${agentId} 不属于流水线 ${pipelineId}（实际属于 ${source.pipelineId}）`,
      );
    }
    const retryPolicy = resolveRetryPolicy(this.getConfig().retryPolicy);
    const currentAttempt = source.attempt ?? 1;
    const maxAttempts = source.maxAttempts ?? 1 + retryPolicy.maxAutoRetries;
    const rootAgentId = source.rootAgentId ?? source.id;
    const baseOrigin: AgentRunRecord['origin'] = this.resolveChainOrigin(
      pipeline,
      source,
    );

    if (mode === 'report_host') {
      const diagnosis =
        source.failureDiagnosis ??
        diagnoseAgentFailure({
          exitCode: source.exitCode,
          errorText: source.error ?? '',
          summaryText: source.summary,
          steps: source.metrics.steps,
          hasSessionId: Boolean(source.sessionId),
        });
      source.failureDiagnosis = diagnosis;
      const reason = `${diagnosis.title}（${diagnosis.category}）：${diagnosis.detail}`;
      const reported = this.reportAgentToHost(source, pipeline, diagnosis, reason);
      const reportText = [
        `## 需要主 AI 决策处理：子 Agent ${source.id} 失败`,
        `- 流水线：${pipeline.id} | 阶段：${source.phase} | 角色：${source.roleLabel} (${source.model})`,
        `- 尝试轮次：第 ${currentAttempt}/${maxAttempts} 轮 | 来源：${source.origin ?? 'unknown'}`,
        formatFailureDiagnosis(diagnosis),
        `- 已汇报对象：${reported.reportedTo === 'internal_boss' ? '内部主 Agent' : '外部主 AI'}`,
        source.summary
          ? `- 阶段进展摘要（非报错）：${source.summary.slice(0, 300)}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      return {
        pipelineId: pipeline.id,
        mode,
        agent: this.store.getAgent(source.id) ?? source,
        reportText,
      };
    }

    if (mode === 'resume' && !source.sessionId) {
      throw new Error(
        `子 Agent ${source.id} 没有可续跑的外部会话 ID，请改用 retry 或 report_host`,
      );
    }

    // 人工/主 AI 已作出决策：仅当待汇报记录归属于当前节点时才清理，避免误清另一节点的待汇报
    if (pipeline.pendingHostReport?.agentId === source.id) {
      delete pipeline.pendingHostReport;
      pipeline.updatedAt = new Date().toISOString();
      this.store.savePipeline(pipeline);
    }

    const prompt =
      mode === 'resume'
        ? '上一轮达到工具步数上限但已保存上下文，请基于当前工作区和已有进度继续完成剩余任务并汇总结果，不要重复已完成步骤。'
        : source.userPrompt;
    const spawned = await this.spawnAgent({
      pipelineId: pipeline.id,
      phase: source.phase,
      prompt,
      roleId: source.roleId,
      skills: source.injectedSkills,
      mcpHints: source.injectedMcpHints,
      reasoningEffort: source.reasoningEffort,
      parentNodeIds: [source.id],
      parentAgentId: source.id,
      edgeKind: mode === 'resume' ? 'resume' : 'retry',
      edgeLabel: mode === 'resume' ? '手动续跑' : '手动重试',
      attempt: currentAttempt + 1,
      maxAttempts: Math.max(maxAttempts, currentAttempt + 1),
      rootAgentId,
      origin: baseOrigin,
      ...(mode === 'resume' && source.sessionId
        ? { resumeSessionId: source.sessionId }
        : {}),
    });
    return {
      pipelineId: pipeline.id,
      mode,
      agent: spawned.agent,
    };
  }

  /** 宿主内部多模型（host-delegated）状态与结果回写接口 */
  reportHostAgentResult(input: {
    agentId: string;
    status: 'running' | 'completed' | 'failed';
    sessionId?: string;
    text?: string;
    summary?: string;
    error?: string;
    metrics?: Partial<UsageMetrics>;
  }): AgentRunRecord {
    const agent = this.requireAgent(input.agentId);
    if (input.sessionId) agent.sessionId = input.sessionId;
    if (input.metrics) {
      agent.metrics.inputTokens += input.metrics.inputTokens ?? 0;
      agent.metrics.outputTokens += input.metrics.outputTokens ?? 0;
      agent.metrics.steps += input.metrics.steps ?? 0;
    }
    agent.status = input.status;
    if (input.summary) agent.summary = input.summary;
    if (input.error) agent.error = input.error;
    agent.updatedAt = new Date().toISOString();
    if (input.status === 'completed' || input.status === 'failed') {
      agent.finishedAt = agent.updatedAt;
    }
    this.persistReviewVerdictIfApplicable(agent);
    this.store.saveAgent(agent);

    this.emitEvent(agent.pipelineId, agent.id, {
      kind: input.status === 'failed' ? 'error' : 'assistant_msg',
      title: `宿主模型回报 (${agent.model})`,
      text: input.text ?? input.summary ?? input.error ?? input.status,
    });

    if (
      this.tracer.enabled &&
      (input.status === 'completed' || input.status === 'failed')
    ) {
      const hostConversationId = this.traceHostConversationId(agent.pipelineId);
      this.tracer.recordInstantSpan({
        traceId: this.traceIdFor(agent.pipelineId),
        kind: 'agent_turn',
        name: `宿主模型回报 · ${agent.roleLabel} (${agent.model})`,
        pipelineId: agent.pipelineId,
        ...(hostConversationId ? { hostConversationId } : {}),
        agentId: agent.id,
        adapter: agent.adapter,
        model: agent.model,
        costTier: agent.costTier,
        status: input.status === 'completed' ? 'ok' : 'error',
        attributes: {
          hostReported: true,
          outcome: input.status,
          roleId: agent.roleId,
          phase: agent.phase,
          ...(input.error ? { error: input.error.slice(0, 200) } : {}),
        },
      });
    }

    return agent;
  }

  /** 执行 0-Token 确定性门禁（编译 / 单测 / Lint） */
  async runGate(input: {
    pipelineId: string;
    name: string;
    command: string;
    /** v2.2.0：显式声明门禁分层（build / regression / functional / check）；不传时按名称与命令自动推断 */
    kind?: GateKind;
    timeoutMs?: number;
    /** v1.0.0 DAG：该次门禁依赖的前置节点 ID（通常为触发门禁的子 Agent） */
    parentNodeIds?: string[];
    /** v1.2.0：显式声明该门禁检查哪些 Agent 的产出（与 parentNodeIds 兼容合并，用于 DAG 真实连线） */
    targetAgentIds?: string[];
  }): Promise<GateCheckResult> {
    const pipeline = this.requirePipeline(input.pipelineId);
    const gateKind = inferGateKind(input.name, input.command, input.kind);
    const targetAgentIds = Array.from(
      new Set(
        [...(input.targetAgentIds ?? []), ...(input.parentNodeIds ?? [])]
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
      ),
    );
    const gateSpan = this.tracer.enabled
      ? this.tracer.startSpan({
          traceId: this.traceIdFor(pipeline.id),
          kind: 'gate',
          name: `门禁 · ${input.name}`,
          pipelineId: pipeline.id,
          ...(pipeline.hostConversationId
            ? { hostConversationId: pipeline.hostConversationId }
            : {}),
          attributes: { command: input.command },
        })
      : undefined;
    let result: GateCheckResult;
    try {
      result = await this.gateRunner.run({
        name: input.name,
        command: input.command,
        cwd: pipeline.cwd,
        timeoutMs: input.timeoutMs,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.tracer.finishSpan(gateSpan, {
        status: 'error',
        attributes: { gateName: input.name, error: message.slice(0, 200) },
      });
      throw err;
    }
    if (targetAgentIds.length > 0) {
      result = { ...result, targetAgentIds: [...targetAgentIds] };
    }
    result = { ...result, kind: gateKind };
    pipeline.gates.push(result);
    const gateHistoryEntry: NonNullable<PipelineRecord['gateHistory']>[number] = {
      id: result.id,
      command: input.command,
      kind: gateKind,
      passed: result.passed,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      ...(result.outputTail
        ? { outputSnippet: result.outputTail.slice(-300) }
        : {}),
      ...(targetAgentIds.length > 0
        ? { targetAgentIds: [...targetAgentIds] }
        : {}),
      ts: result.ts || new Date().toISOString(),
    };
    const nextGateHistory = [...(pipeline.gateHistory ?? []), gateHistoryEntry];
    pipeline.gateHistory =
      nextGateHistory.length > 200
        ? nextGateHistory.slice(-200)
        : nextGateHistory;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);

    this.tracer.finishSpan(gateSpan, {
      status: result.passed ? 'ok' : 'error',
      attributes: {
        gateName: result.name,
        exitCode: result.exitCode,
        passed: result.passed,
        durationMs: result.durationMs,
      },
    });

    const anchorAgentId = pipeline.agentIds[pipeline.agentIds.length - 1] ?? 'system';
    this.emitEvent(pipeline.id, anchorAgentId, {
      kind: 'gate_result',
      title: `${result.passed ? 'PASS' : 'FAIL'} 门禁: ${result.name}`,
      text: result.passed
        ? `命令通过 (${Math.round(result.durationMs / 1000)}s)`
        : result.outputTail.slice(-800),
      data: { exitCode: result.exitCode, durationMs: result.durationMs },
    });
    return result;
  }

  /** 5 秒 TTL 节流读取工作区 git 改动清单，避免 UI 1.5s 轮询反复 spawn git status */
  private async getGitFileChangesCached(cwd: string): Promise<GitFileChange[]> {
    const now = Date.now();
    const cached = this.gitChangesCache.get(cwd);
    if (cached && now - cached.at < 5000) return cached.files;
    try {
      const files = await getGitFileChanges(cwd);
      this.gitChangesCache.set(cwd, { at: Date.now(), files });
      return files;
    } catch {
      // 异常时安全降级：返回空数组并写入短缓存，绝不阻断快照返回
      this.gitChangesCache.set(cwd, { at: Date.now(), files: [] });
      return [];
    }
  }

  /** 生成给 UI 增量拉取的完整快照（可按宿主会话严格隔离） */
  async getSnapshot(
    pipelineId?: string,
    sinceSeq = 0,
    conversationId?: string,
    options?: {
      strictSessionScope?: boolean;
      viewMode?: 'session' | 'global';
      /** v2.0.0：Codex 右侧同屏自动跟随（host=codex/antigravity），忽略 pipelineId 自动找该 host 最新活跃流水线 */
      followHost?: string;
    },
  ): Promise<WorkbenchSnapshot> {
    // v1.5.1：后台轻量刷新 Antigravity 官方对话标题（60 秒 TTL 节流，0 阻塞）
    void refreshAntigravityConversationTitles();
    const cfg = this.getConfig();
    const runtime = normalizeRuntime(cfg.runtime);
    const workflowPresets = normalizeWorkflowPresets(cfg.workflowPresets);
    const activeWorkflowPresetId = resolveActiveWorkflowPresetId(
      workflowPresets,
      cfg.activeWorkflowPresetId,
    );
    const viewMode: 'session' | 'global' = options?.viewMode ?? 'session';
    const strictSessionScope = options?.strictSessionScope === true;
    const followHost =
      typeof options?.followHost === 'string'
        ? options.followHost.trim().toLowerCase()
        : '';
    const allPipelines = this.store.listPipelines();
    let scopedConversationId = conversationId;
    if (!scopedConversationId && pipelineId && !followHost) {
      const target = allPipelines.find((p) => p.id === pipelineId);
      if (target?.hostConversationId) {
        scopedConversationId = target.hostConversationId;
      }
    }
    const adapterSummary = this.adapters.list().map((a) => ({
      id: a.id,
      displayName: a.displayName,
      executionMode: a.executionMode,
      capabilities: a.capabilities,
    }));

    // 严格会话隔离且未解析出会话：返回空快照，绝不倾倒全量跨会话历史（follow 模式按 host 自动定位，不适用严格隔离空返回）
    if (strictSessionScope && !scopedConversationId && !followHost) {
      return {
        version: this.version,
        httpUrl: this.httpUrl,
        scopedConversationId: undefined,
        activePipelineId: undefined,
        pipelines: [],
        agents: [],
        events: [],
        latestSeq: sinceSeq,
        inbox: [],
        roles: cfg.roles,
        profiles: cfg.profiles,
        ratio: undefined,
        gitChanges: [],
        adapters: adapterSummary,
        viewMode,
        strictSessionScope: true,
        availableSessions: this.listSessionCandidates(6),
        runtime,
        newlyDiscoveredAgents: this.newlyDiscoveredAgentsCache,
        boss: undefined,
        workflowPresets,
        activeWorkflowPresetId,
      };
    }

    let pipelines = scopedConversationId
      ? allPipelines.filter((p) => p.hostConversationId === scopedConversationId)
      : allPipelines;
    if (followHost) {
      pipelines = pipelines.filter((p) =>
        (p.hostKind ?? '').trim().toLowerCase().includes(followHost),
      );
    }
    const snapshotNowMs = Date.now();
    const snapshotActiveAgentIds = new Set(this.activeHandles.keys());
    const snapshotAgentsByPipeline = this.groupAgentsByPipeline();
    const selectionOpts = {
      agentsByPipeline: snapshotAgentsByPipeline,
      activeAgentIds: snapshotActiveAgentIds,
      nowMs: snapshotNowMs,
    };
    // 显式 pipelineId 优先；严格隔离下显式 ID 不属于当前会话时绝不回退（保留 P0-2 安全语义）。
    // followHost 模式：忽略固定 pipelineId，优先该 host 下含运行中子 Agent 的流水线，其次 updatedAt 最新。
    // 未显式指定目标时按当前 Harness 自动聚焦最优流水线（运行中优先 → 同 Harness 最新 → 全局最新），
    // 仅当候选列表本身为空（系统真的一条流水线都没有）时才返回空。
    const explicitPipeline =
      !followHost && pipelineId
        ? pipelines.find((p) => p.id === pipelineId)
        : undefined;
    let active: PipelineRecord | undefined = explicitPipeline;
    if (!active && followHost) {
      const sortedFollow = [...pipelines].sort((a, b) =>
        (b.updatedAt || '').localeCompare(a.updatedAt || ''),
      );
      const runningFollow = sortedFollow.find((pipeline) =>
        this.isPipelineRunningNow(
          pipeline,
          snapshotAgentsByPipeline.get(pipeline.id) ?? [],
          selectionOpts,
        ),
      );
      active = runningFollow ?? sortedFollow[0];
    }
    if (!active && !followHost) {
      active =
        pipelineId && strictSessionScope
          ? undefined
          : this.selectBestPipelineForCurrentHost(pipelines, selectionOpts);
    }

    // 实时同步主 AI 宿主会话真实消耗（只读 stat，无文件变化时不落盘），让占比条告别永远 0%
    if (active) this.syncPrimaryHostUsage(active);

    // v1.1.0：对缺失或 UUID 形状的宿主会话标题动态补全（真实标题解析带 30s 缓存，拿到新标题才写回磁盘）
    const resolvedHostTitle = active
      ? resolveHostConversationTitle({
          hostKind: active.hostKind,
          conversationId: active.hostConversationId,
          cwd: active.cwd,
          existingTitle: active.hostConversationTitle,
          ...(this.codexSessionsRoot
            ? { codexSessionsRoot: this.codexSessionsRoot }
            : {}),
          ...(this.brainRoot ? { antigravityBrainRoot: this.brainRoot } : {}),
        })
      : undefined;
    if (
      active &&
      resolvedHostTitle &&
      resolvedHostTitle !== active.hostConversationTitle
    ) {
      active.hostConversationTitle = resolvedHostTitle;
      try {
        this.store.savePipeline(active);
      } catch {
        // 标题写回失败不影响快照返回
      }
    }

    // v1.5.1：Antigravity 官方真实标题覆盖同主会话下所有流水线，
    // 确保总控树状视图与工作台顶栏统一呈现与左侧对话列表一致的真实主会话名称。
    for (const pipeline of pipelines) {
      if (!pipeline.hostKind?.toLowerCase().includes('antigravity')) continue;
      const officialTitle = lookupAntigravityConversationTitle(
        pipeline.hostConversationId,
      );
      if (officialTitle) pipeline.hostConversationTitle = officialTitle;
    }

    const agents = active
      ? this.normalizeAgentsRunningStatus(
          snapshotAgentsByPipeline.get(active.id) ??
            this.store.listAgents(active.id),
          {
            activeAgentIds: snapshotActiveAgentIds,
            nowMs: snapshotNowMs,
          },
        )
      : [];
    const boss = active ? this.store.loadBossState(active.id) : undefined;
    // v1.1.0：历史老 agent 缺失拟人化名 / 引擎名 / 对话权限时，在快照层补齐（不额外落盘）
    const snapshotRoleById = new Map(cfg.roles.map((role) => [role.id, role]));
    const snapshotAdapters = this.adapters.list();
    const snapshotAdapterById = new Map(snapshotAdapters.map((a) => [a.id, a]));
    const snapshotUsedNames = new Set<string>();
    for (const agent of agents) {
      const isBossAgent = Boolean(boss?.bossAgentId && boss.bossAgentId === agent.id);
      if (isBossAgent && agent.isInternalBoss !== true) {
        agent.isInternalBoss = true;
      }
      if (!agent.displayName || !agent.displayName.trim()) {
        agent.displayName = fallbackDisplayNameForAgent(
          { ...agent, isInternalBoss: agent.isInternalBoss === true || isBossAgent },
          snapshotUsedNames,
        );
      }
      snapshotUsedNames.add(agent.displayName);
      if (!agent.harness || !agent.harness.trim()) {
        const adapter = snapshotAdapterById.get(agent.adapter);
        agent.harness =
          (typeof adapter?.harness === 'string' && adapter.harness.trim()) ||
          normalizeHarnessLabel(
            agent.adapter,
            adapter?.displayName,
            active?.hostKind,
          );
      }
      if (agent.allowHumanChat === undefined) {
        agent.allowHumanChat =
          snapshotRoleById.get(agent.roleId)?.allowHumanChat ?? true;
      }
      // v1.3.0：历史审核 agent 已有 summary 但未落盘 reviewReason 时，按需推断一份（不写盘，只供展示）
      if (
        !agent.reviewReason &&
        (agent.phase === 'review' || agent.archetype === 'reviewer') &&
        typeof agent.summary === 'string' &&
        agent.summary.trim()
      ) {
        const inferredReason = extractReviewReason(agent.summary);
        if (inferredReason) agent.reviewReason = inferredReason;
      }
    }
    const events = active
      ? sinceSeq > 0
        ? this.store.listEvents(active.id, sinceSeq, 400)
        : (this.store.listBalancedEvents?.(active.id, 120, 800) ??
          this.store.listEvents(active.id, 0, 400))
      : [];
    const latestSeq =
      events.length > 0 ? events[events.length - 1].seq : sinceSeq;
    const inbox = active ? this.store.listInbox(active.id) : [];
    const profile =
      (active && cfg.profiles.find((p) => p.id === active.profileId)) ||
      cfg.profiles[0];
    const ratio = active
      ? computeRatioBreakdown(active, agents, profile)
      : undefined;
    const supervisorAlerts = active
      ? this.getSupervision(active.id).alerts
      : undefined;
    const gitChanges = active ? await this.getGitFileChangesCached(active.cwd) : [];
    const dag = active
      ? buildPipelineDag(active, agents, boss, {
          roles: cfg.roles,
          adapters: snapshotAdapters.map((a) => ({
            id: a.id,
            displayName: a.displayName,
            ...(a.harness ? { harness: a.harness } : {}),
          })),
          ...(active.hostConversationTitle
            ? { hostConversationTitle: active.hostConversationTitle }
            : {}),
        })
      : undefined;

    return {
      version: this.version,
      httpUrl: this.httpUrl,
      scopedConversationId,
      activePipelineId: active?.id,
      pipelines,
      agents,
      events,
      latestSeq,
      inbox,
      roles: cfg.roles,
      profiles: cfg.profiles,
      ratio,
      gitChanges,
      ...(supervisorAlerts !== undefined ? { supervisorAlerts } : {}),
      availableSessions: this.listSessionCandidates(6),
      adapters: adapterSummary,
      viewMode,
      ...(strictSessionScope ? { strictSessionScope: true } : {}),
      runtime,
      newlyDiscoveredAgents: this.newlyDiscoveredAgentsCache,
      boss,
      ...(dag ? { dag } : {}),
      workflowPresets,
      activeWorkflowPresetId,
      ...(followHost ? { followHost } : {}),
    };
  }

  getPipelineDigest(pipelineId: string): string {
    const pipeline = this.requirePipeline(pipelineId);
    const agents = this.store.listAgents(pipeline.id);
    const cfg = this.getConfig();
    const profile =
      cfg.profiles.find((p) => p.id === pipeline.profileId) ?? cfg.profiles[0];
    const ratio = computeRatioBreakdown(pipeline, agents, profile);
    const baseDigest = synthesizePipelineDigest({ pipeline, agents, ratio });
    // v2.2.0：门禁分层统计与防伪门禁提示（有门禁时展示分层计数；有代码改动却缺回归/功能验收时附提示）
    const gateTierDigest = this.buildGateTierDigest(pipeline, agents);
    const digestWithGateTier = gateTierDigest
      ? `${baseDigest}\n${gateTierDigest}`
      : baseDigest;
    // v1.6.0：全员互知人名——摘要中带出内部主（项目经理-Max）与各子 Agent 拟人化名称
    const rosterSection = formatTeamRosterDigestSection(pipeline, agents);
    const report = pipeline.pendingHostReport;
    let reportSection = '';
    if (report) {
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
      reportSection = lines.join('\n');
    }
    // 主 AI 已通过 pipeline_wait / pipeline_digest 看到结构化根因指引，限制总长度
    const hostReportBudget = reportSection
      ? Math.max(0, 1600 - reportSection.length)
      : 1200;
    const bossMemory = this.store.readBossMemory(pipeline.id)?.trim();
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

  /** v2.2.0：生成紧凑的门禁分层统计与防伪门禁提示（纯字符串拼接，0 Token） */
  private buildGateTierDigest(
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

  getAgentDigest(agentId: string): string {
    const agent = this.requireAgent(agentId);
    const events = this.store
      .listEvents(agent.pipelineId, 0, 200)
      .filter((e) => e.agentId === agent.id);
    return synthesizeAgentDigest(agent, events);
  }

  /* ------------------ 诊断脱敏 Bug 汇报与本地插件升级 ------------------ */

  /**
   * 生成已脱敏的 Bug 汇报草稿：汇总当前版本、适配器探测状态、目标流水线摘要、
   * 最近 error 事件与测评告警，再由 buildBugReportDraft 统一脱敏并附 GitHub Issue 预填链接。
   */
  draftBugReport(
    input: {
      pipelineId?: string;
      title?: string;
      notes?: string;
      repoUrl?: string;
    } = {},
  ): BugReportDraftResult {
    const targetPipelineId =
      input.pipelineId ?? this.store.listPipelines()[0]?.id;
    const pipeline = targetPipelineId
      ? this.store.getPipeline(targetPipelineId)
      : undefined;

    let pipelineDigest = '';
    let recentErrors: string[] = [];
    let evalAlerts: string[] = [];
    if (pipeline) {
      try {
        pipelineDigest = this.getPipelineDigest(pipeline.id);
      } catch {
        pipelineDigest = '';
      }
      recentErrors = this.store
        .listEvents(pipeline.id, 0, 2000)
        .filter((e) => e.kind === 'error')
        .slice(-5)
        .map((e) => [e.title, e.text].filter(Boolean).join(': ').trim())
        .filter((line) => line.length > 0);
      try {
        evalAlerts = this.getTraceAndEval(pipeline.id).evalReport?.alerts ?? [];
      } catch {
        evalAlerts = [];
      }
    }

    const draftInput = {
      version: this.version,
      adapters: this.probeAdapters(),
      pipelineDigest,
      recentErrors,
      evalAlerts,
      ...(input.title ? { title: input.title } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.repoUrl ? { repoUrl: input.repoUrl } : {}),
    };
    return buildBugReportDraft(draftInput);
  }

  /**
   * 从本地源码仓库升级已安装插件：先统计全量运行中的本地子 Agent 数量，
   * 交由 applyLocalPluginUpgrade 执行带运行态保护的分级升级（dryRun 时只检查差异）。
   */
  upgradeFromLocalRepo(input: {
    sourceRepoDir: string;
    pluginDir?: string;
    force?: boolean;
    dryRun?: boolean;
  }) {
    const activeRunningCount = this.store
      .listAgents()
      .filter((agent) => agent.executionMode === 'local' && agent.status === 'running')
      .length;
    const pluginDir =
      input.pluginDir && input.pluginDir.trim()
        ? path.resolve(input.pluginDir)
        : (() => {
            const nextDir = path.join(
              os.homedir(),
              '.gemini',
              'config',
              'plugins',
              'agent-sidecar',
            );
            const legacyDir = path.join(
              os.homedir(),
              '.gemini',
              'config',
              'plugins',
              'agent-pinhaofan',
            );
            return fs.existsSync(nextDir) ? nextDir : legacyDir;
          })();

    return applyLocalPluginUpgrade({
      sourceRepoDir: path.resolve(input.sourceRepoDir),
      pluginDir,
      activeRunningCount,
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
    });
  }

  /* ------------------ 流水线收口 / 恢复 / 清理 / 优雅退出 ------------------ */

  /**
   * 收口流水线：中止全部在途子进程、落盘高密度交接总结 summary.md，
   * 更新流水线终态与收口元信息并记录事件。
   */
  closePipeline(input: {
    pipelineId: string;
    status?: 'completed' | 'archived';
    reason?: string;
  }): PipelineCloseResult {
    const pipeline = this.requirePipeline(input.pipelineId);
    const now = new Date().toISOString();
    const reason = input.reason;

    // 1. 同步中止仍在运行/排队的子 Agent 及其本地子进程
    const stoppedAgentIds: string[] = [];
    for (const agent of this.store.listAgents(pipeline.id)) {
      if (agent.status !== 'running' && agent.status !== 'queued') continue;
      const handle = this.activeHandles.get(agent.id);
      if (handle) {
        try {
          handle.abort();
        } catch {
          // 子进程中止失败不阻断收口
        }
        this.activeHandles.delete(agent.id);
      }
      agent.status = 'aborted';
      agent.updatedAt = now;
      this.store.saveAgent(agent);
      stoppedAgentIds.push(agent.id);
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'status_changed',
        title: '流水线收口，中止在途子 Agent',
        text: reason ?? `流水线收口状态=${input.status ?? 'completed'}，子 Agent 已中止`,
      });
    }

    // 2. 更新流水线终态与收口元信息
    pipeline.status = input.status ?? 'completed';
    pipeline.closedAt = now;
    pipeline.closeReason = reason;
    pipeline.updatedAt = now;
    this.store.savePipeline(pipeline);

    // 3. 生成并落盘高密度交接总结
    const summaryMarkdown = this.buildPipelineSummaryMarkdown(pipeline, reason);
    const summaryPath = this.store.writePipelineSummary(pipeline.id, summaryMarkdown);
    pipeline.summaryPath = summaryPath;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);

    // 4. 记录收口事件
    const anchorAgentId =
      stoppedAgentIds[stoppedAgentIds.length - 1] ??
      pipeline.agentIds[pipeline.agentIds.length - 1] ??
      'system';
    this.emitEvent(pipeline.id, anchorAgentId, {
      kind: 'status_changed',
      title: `流水线已收口（${pipeline.status}）`,
      text: `${reason ?? '未指定退出原因'}\n交接总结：${summaryPath}`,
    });

    return {
      pipeline,
      stoppedAgentIds,
      summaryPath,
      summaryMarkdown,
    };
  }

  /** 服务恢复后续跑：筛选 paused 且 local 的子 Agent 按原 sessionId 续跑 */
  resumePipeline(input: {
    pipelineId: string;
    agentIds?: string[];
    prompt?: string;
    conversationId?: string;
  }): PipelineResumeResult {
    const pipeline = this.requirePipeline(input.pipelineId);
    this.assertPipelineAccess(pipeline, input.conversationId);
    const filterIds =
      input.agentIds && input.agentIds.length > 0
        ? new Set(input.agentIds)
        : undefined;
    const resumePrompt =
      input.prompt ?? '服务已恢复，请基于上次上下文继续完成未竟任务。';
    const resumedIds: string[] = [];
    const skippedIds: string[] = [];

    for (const agent of this.store.listAgents(pipeline.id)) {
      if (filterIds && !filterIds.has(agent.id)) continue;
      if (agent.status === 'paused' && agent.executionMode === 'local') {
        resumedIds.push(agent.id);
        this.drainInboxAndResume(agent.id, resumePrompt);
      } else {
        skippedIds.push(agent.id);
      }
    }
    return { pipelineId: pipeline.id, resumedIds, skippedIds };
  }

  /**
   * 清理历史流水线目录/日志：默认 dryRun 仅估算；active 或存在运行中/等待宿主
   * 子 Agent 的流水线绝不清理。
   * v1.6.1：支持按宿主会话定向清理（conversationId + olderThanDays，精确匹配 hostConversationId）；
   * 同时传入 conversationId 与 olderThanDays 且未显式指定 keepLatest 时，默认 keepLatest=0，
   * 允许清理该会话下所有超过 N 天的已结束历史流水线，但依然严格跳过 active / 仍含 running / waiting_host 的流水线。
   */
  cleanupPipelines(
    input: PipelineCleanupOptions = {},
  ): PipelineCleanupResult {
    const dryRun = input.dryRun ?? true;
    const pruneEventsOnly = input.pruneEventsOnly ?? false;
    const targetConversationId =
      typeof input.conversationId === 'string'
        ? input.conversationId.trim()
        : '';
    const hasConversationFilter = targetConversationId.length > 0;
    const olderThanDays =
      typeof input.olderThanDays === 'number' && Number.isFinite(input.olderThanDays)
        ? input.olderThanDays
        : undefined;
    const hasExplicitKeepLatest =
      typeof input.keepLatest === 'number' && Number.isFinite(input.keepLatest);
    const keepLatest = hasExplicitKeepLatest
      ? Math.max(0, Math.trunc(input.keepLatest as number))
      : hasConversationFilter && olderThanDays !== undefined
        ? 0
        : 20;
    const nowMs = Date.now();

    const allPipelines = this.store
      .listPipelines()
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const pipelines = hasConversationFilter
      ? allPipelines.filter(
          (p) => (p.hostConversationId ?? '').trim() === targetConversationId,
        )
      : allPipelines;

    // 安全红线：活跃流水线一律跳过（即使传入 conversationId 也绝不触碰活跃/运行中流水线）
    let skippedActiveCount = 0;
    const inactive: PipelineRecord[] = [];
    for (const p of pipelines) {
      const agents = this.store.listAgents(p.id);
      const hasLiveAgent = agents.some(
        (a) => a.status === 'running' || a.status === 'waiting_host',
      );
      if (p.status === 'active' || hasLiveAgent) {
        skippedActiveCount += 1;
        continue;
      }
      inactive.push(p);
    }

    const matched: PipelineCleanupResult['matched'] = [];
    let totalBytesFreed = 0;
    for (const pipeline of inactive.slice(keepLatest)) {
      if (olderThanDays !== undefined) {
        const updatedMs = Date.parse(pipeline.updatedAt);
        if (!Number.isFinite(updatedMs)) continue;
        if (nowMs - updatedMs <= olderThanDays * 86_400_000) continue;
      }
      const bytesFreed = dryRun
        ? this.estimatePipelineBytes(pipeline.id, pruneEventsOnly)
        : pruneEventsOnly
          ? this.store.prunePipelineLogs(pipeline.id)
          : this.store.deletePipelineDir(pipeline.id);
      matched.push({
        pipelineId: pipeline.id,
        title: pipeline.title,
        status: pipeline.status,
        updatedAt: pipeline.updatedAt,
        bytesFreed,
      });
      totalBytesFreed += bytesFreed;
    }

    if (!dryRun && matched.length > 0) this.broadcastChange();
    return {
      dryRun,
      pruneEventsOnly,
      matched,
      skippedActiveCount,
      totalBytesFreed,
    };
  }

  /** 服务优雅退出：中止所有本地在途子进程，将运行中子 Agent 置为 paused 待恢复 */
  shutdownGracefully(): void {
    const now = new Date().toISOString();
    for (const [agentId, handle] of Array.from(this.activeHandles.entries())) {
      try {
        handle.abort();
      } catch {
        // 单个子进程中止失败不阻断整体退出
      }
      const agent = this.store.getAgent(agentId);
      if (!agent) continue;
      if (agent.status !== 'running' && agent.status !== 'queued') continue;
      agent.status = 'paused';
      agent.updatedAt = now;
      this.store.saveAgent(agent);
      this.emitEvent(agent.pipelineId, agent.id, {
        kind: 'status_changed',
        title: '服务优雅退出，已暂停待恢复',
        text: '服务进程正在退出，已中止本地子进程并保留 sessionId，重启后可恢复续跑。',
      });
    }
  }

  /** 生成流水线交接总结 Markdown（复用流水线简报 + 子 Agent 摘要 + 门禁 + 测评） */
  private buildPipelineSummaryMarkdown(
    pipeline: PipelineRecord,
    closeReason?: string,
  ): string {
    const agents = this.store.listAgents(pipeline.id);
    const events = this.store.listEvents(pipeline.id, 0, 2000);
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
    lines.push(`- 退出原因：${closeReason?.trim() || '未指定（正常收口）'}`);
    lines.push('');

    lines.push('## 流水线简报');
    lines.push('');
    lines.push(this.getPipelineDigest(pipeline.id));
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
    let evalReport: PipelineEvalReport | undefined;
    try {
      evalReport = this.getTraceAndEval(pipeline.id).evalReport;
    } catch {
      evalReport = undefined;
    }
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

  /** 自治闭环/收口落盘 summary.md 并回写 pipeline.summaryPath */
  private persistPipelineSummary(
    pipelineId: string,
    reason?: string,
  ): string | undefined {
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return undefined;
    const summaryMarkdown = this.buildPipelineSummaryMarkdown(pipeline, reason);
    const summaryPath = this.store.writePipelineSummary(pipeline.id, summaryMarkdown);
    const now = new Date().toISOString();
    pipeline.summaryPath = summaryPath;
    if (reason) pipeline.closeReason = reason;
    if (!pipeline.closedAt) pipeline.closedAt = now;
    pipeline.updatedAt = now;
    this.store.savePipeline(pipeline);
    return summaryPath;
  }

  /** 估算清理可释放字节（dryRun 只读，绝不删文件） */
  private estimatePipelineBytes(pipelineId: string, pruneEventsOnly: boolean): number {
    const dir = path.join(this.store.dataDir, 'runs', pipelineId);
    if (pruneEventsOnly) {
      let total = 0;
      for (const name of ['events.jsonl', 'traces.jsonl']) {
        try {
          const stat = fs.statSync(path.join(dir, name));
          if (stat.isFile()) total += stat.size;
        } catch {
          // 文件不存在时按 0 计
        }
      }
      return total;
    }
    const walk = (target: string): number => {
      let total = 0;
      let entries: Dirent[];
      try {
        entries = fs.readdirSync(target, { withFileTypes: true });
      } catch {
        return 0;
      }
      for (const entry of entries) {
        const full = path.join(target, entry.name);
        try {
          if (entry.isDirectory()) total += walk(full);
          else if (entry.isFile()) total += fs.statSync(full).size;
        } catch {
          // 单个条目异常不影响整体估算
        }
      }
      return total;
    };
    return walk(dir);
  }

  /** 透传列出外部会话摘要（可按 source 过滤） */
  async listExternalSessions(
    source?: string,
    limit = 25,
  ): Promise<ExternalSessionSummary[]> {
    if (limit <= 0) return [];
    if (!source) return this.sessionHub.listAll(limit);
    const pool = await this.sessionHub.listAll(Math.max(limit, 100));
    return pool.filter((s) => s.source === source).slice(0, limit);
  }

  /** 透传读取指定外部会话的高压缩比摘要 */
  async getExternalSessionDigest(
    source: string,
    sessionId: string,
  ): Promise<string | undefined> {
    return this.sessionHub.getDigest(source, sessionId);
  }

  /**
   * 0-Token 自治闭环（彻底替代外部黑盒脚本）：
   * 立即创建/复用流水线并启动首轮 implement 子 Agent，随后在后台异步执行
   * 「等待子 Agent 终态 -> 确定性门禁 -> 失败自动 repair（连续失败触发拼好饭升级）-> 收口」循环。
   * 本方法绝不等待子 Agent 结束，可在 MCP 工具中安全调用而不触发超时。
   */
  async runAutonomousLoop(input: {
    pipelineId?: string;
    title?: string;
    cwd?: string;
    profileId?: RatioProfileId;
    prompt: string;
    gateName?: string;
    gateCommand?: string;
    gateCommands?: Array<{ name: string; command: string }>;
    maxRepairRounds?: number;
    enableAutoReview?: boolean;
    maxReviewRounds?: number;
    reviewRoleId?: string;
    skills?: string[];
    reasoningEffort?: ReasoningEffort;
    conversationId?: string;
    conversationTitle?: string;
  }): Promise<AutonomousLoopResult> {
    let pipeline: PipelineRecord;
    if (input.pipelineId) {
      pipeline = this.requirePipeline(input.pipelineId);
      if (input.conversationId) {
        this.assertPipelineAccess(pipeline, input.conversationId);
      }
      if (input.profileId && pipeline.profileId !== input.profileId) {
        const cfg = this.getConfig();
        if (cfg.profiles.some((p) => p.id === input.profileId)) {
          pipeline = this.updatePipelineProfile(pipeline.id, input.profileId);
        }
      }
      // 复用已有流水线时，若原流水线尚未绑定宿主会话，则顺手补填
      if (!pipeline.hostConversationId && input.conversationId) {
        pipeline.hostConversationId = input.conversationId;
        if (input.conversationTitle && !pipeline.hostConversationTitle) {
          pipeline.hostConversationTitle = input.conversationTitle;
        }
        pipeline.updatedAt = new Date().toISOString();
        this.store.savePipeline(pipeline);
      }
    } else {
      pipeline = this.createPipeline({
        title: input.title ?? input.prompt.slice(0, 48),
        cwd: input.cwd ?? process.cwd(),
        profileId: input.profileId,
        conversationId: input.conversationId,
        conversationTitle: input.conversationTitle,
      });
    }

    const gates = normalizeAutonomousGates(input);
    const { pipeline: startedPipeline, agent } = await this.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      prompt: input.prompt,
      skills: input.skills,
      reasoningEffort: input.reasoningEffort,
      conversationId: input.conversationId,
      conversationTitle: input.conversationTitle,
    });

    const pipelineId = startedPipeline.id;
    const initialAgentId = agent.id;
    const maxRepairRounds = normalizeMaxRepairRounds(input.maxRepairRounds);
    const maxReviewRounds = normalizeMaxReviewRounds(input.maxReviewRounds);
    const enableAutoReview = input.enableAutoReview !== false && maxReviewRounds > 0;
    const loopResult: AutonomousLoopResult = {
      pipeline: this.store.getPipeline(pipelineId) ?? startedPipeline,
      initialAgentId,
      reviewEnabled: enableAutoReview,
      reviewRoundsUsed: 0,
      reviewAgentIds: [],
    };

    void this.startAutonomousLoopBackground({
      pipelineId,
      initialAgentId,
      prompt: input.prompt,
      gates,
      maxRepairRounds,
      enableAutoReview,
      maxReviewRounds,
      reviewRoleId: input.reviewRoleId,
      skills: input.skills,
      reasoningEffort: input.reasoningEffort,
      loopResult,
    });

    return loopResult;
  }

  /**
   * 0% 主 AI 外部主 Agent 异步派单：同步校验 cwd 与 prompt，创建 external-manager 流水线后
   * 后台非阻塞触发完整自治闭环（实现 → 门禁 → 自动审核 → 打回自修），立即返回 pipelineId。
   */
  async startExternalManagerTask(input: {
    title?: string;
    cwd: string;
    prompt: string;
    profileId?: RatioProfileId;
    gateCommands?: Array<{ name: string; command: string }>;
    enableAutoReview?: boolean;
    maxRepairRounds?: number;
    maxReviewRounds?: number;
  }): Promise<{ pipelineId: string; title: string; profileId: RatioProfileId }> {
    const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (!cwd) throw new Error('外置任务 cwd 不能为空');
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(cwd).isDirectory();
    } catch {
      throw new Error(`外置任务工作目录不存在: ${cwd}`);
    }
    if (!isDirectory) {
      throw new Error(`外置任务 cwd 必须是目录: ${cwd}`);
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) throw new Error('外置任务 prompt 不能为空');

    const pipeline = this.createPipeline({
      title: input.title?.trim() || prompt.slice(0, 48),
      cwd,
      profileId: input.profileId,
      hostKind: 'external-manager',
    });
    const gates = normalizeAutonomousGates({ gateCommands: input.gateCommands });

    void this.runAutonomousLoop({
      pipelineId: pipeline.id,
      prompt,
      gateCommands: gates,
      enableAutoReview: input.enableAutoReview,
      maxRepairRounds: input.maxRepairRounds,
      maxReviewRounds: input.maxReviewRounds,
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const latest = this.store.getPipeline(pipeline.id);
        if (latest && latest.status === 'active') {
          latest.status = 'failed';
          latest.updatedAt = new Date().toISOString();
          this.store.savePipeline(latest);
          try {
            this.persistPipelineSummary(latest.id, message);
          } catch {
            // 收口总结落盘失败不影响异常记录
          }
        }
        this.emitEvent(pipeline.id, 'system', {
          kind: 'error',
          title: '外部主 Agent 任务启动失败：需要人工/主 AI 介入',
          text: message,
        });
      } catch {
        // 兜底日志失败也不再抛出，避免未处理 Promise 拒绝
      }
    });

    return {
      pipelineId: pipeline.id,
      title: pipeline.title,
      profileId: pipeline.profileId,
    };
  }

  /** 统一的自治闭环后台启动器：记录完整收尾 Promise，供内部主 Agent 等待闭环结束后回流审核 */
  private startAutonomousLoopBackground(params: {
    pipelineId: string;
    initialAgentId: string;
    prompt: string;
    gates: Array<{ name: string; command: string }>;
    maxRepairRounds: number;
    enableAutoReview: boolean;
    maxReviewRounds: number;
    reviewRoleId?: string;
    skills?: string[];
    reasoningEffort?: ReasoningEffort;
    loopResult?: AutonomousLoopResult;
  }): void {
    const { pipelineId, initialAgentId, loopResult } = params;
    const background = this.runAutonomousLoopBackground(params).catch(
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        try {
          if (loopResult) {
            loopResult.reviewPassed = false;
            loopResult.reviewVerdictSummary = `自治闭环内部异常: ${message}`;
          }
          const latest = this.store.getPipeline(pipelineId);
          if (latest && latest.status === 'active') {
            latest.status = 'failed';
            latest.updatedAt = new Date().toISOString();
            this.store.savePipeline(latest);
            try {
              this.persistPipelineSummary(latest.id, message);
            } catch {
              // 收口总结落盘失败不影响异常记录
            }
          }
          this.emitEvent(pipelineId, initialAgentId, {
            kind: 'error',
            title: '自治闭环内部异常：需要人工/主 AI 介入',
            text: message,
          });
        } catch {
          // 兜底日志失败也不再抛出，避免未捕获异常
        }
      },
    );
    if (loopResult) {
      this.autonomousLoopCompletions.set(loopResult, background);
    }
  }

  /* ------------------ 双模式无干扰 · 内部主 Agent（Boss Agent） ------------------ */

  private nextBossMessageId(): string {
    return `boss-msg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  }

  /** 选择内部主 Agent 可用的只读本地角色：默认 reviewer-deepseek，过滤 host-delegated */
  private pickBossRole(roleId?: string): RoleSpec | undefined {
    const cfg = this.getConfig();
    const preferredId = (roleId && roleId.trim()) || 'reviewer-deepseek';
    const ordered: RoleSpec[] = [];
    const push = (role: RoleSpec | undefined): void => {
      if (!role) return;
      if (ordered.some((item) => item.id === role.id)) return;
      ordered.push(role);
    };
    push(cfg.roles.find((role) => role.id === preferredId));
    push(cfg.roles.find((role) => role.id === 'reviewer-deepseek'));
    for (const role of cfg.roles) push(role);
    for (const role of ordered) {
      const adapter = this.adapters.get(role.modelConfig.adapter);
      if (adapter && adapter.executionMode !== 'host-delegated') return role;
    }
    return undefined;
  }

  /** 构造内部主 Agent 只读角色（强制 read-only 并注入精简清晰的多轮沟通/派单/升级指令） */
  private buildBossRole(baseRole: RoleSpec, runtime: RuntimeGuardConfig): RoleSpec {
    const globalAddon = runtime.globalSystemAddon.trim();
    const bossAddon = [
      '你是「内部主 Agent（Boss Agent）」：只读与人类多轮澄清需求、梳理边界、验收标准与风险，绝不直接修改代码或执行任何写入型命令。',
      '每次回复末尾必须附 `## 需求与进展摘要`（简洁列出当前目标、约束、已确认结论与待确认问题）。',
      '当人类确认方案、可以开始执行时，在回复末尾输出一个 ```pinhaofan-dispatch 代码块，内含 JSON：{"title":"任务标题","prompt":"给执行子 Agent 的完整任务说明","gateCommands":[{"name":"门禁名","command":"命令"}],"enableAutoReview":true}。',
      '若遇到需要主 AI 做架构拍板或超出只读边界的关键决策，输出单行 `ESCALATE_HOST: <原因>`。',
    ].join('\n');
    const mergedAddon = [bossAddon, baseRole.systemPromptAddon, globalAddon]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n');
    return {
      ...baseRole,
      label: `内部主 Agent · ${baseRole.label}`,
      permissionMode: 'read-only',
      systemPromptAddon: mergedAddon,
    };
  }

  /** 从子 Agent 结果/事件中提取内部主 Agent 最新一轮回复文本 */
  private extractAgentReply(
    agentId: string,
    sinceIso: string,
    summary?: string,
  ): string {
    const direct = typeof summary === 'string' ? summary.trim() : '';
    if (direct) return direct;
    try {
      const agent = this.store.getAgent(agentId);
      if (!agent) return '';
      const events = this.store
        .listEvents(agent.pipelineId, 0, 2000)
        .filter(
          (ev) =>
            ev.agentId === agentId &&
            ev.kind === 'assistant_msg' &&
            ev.ts >= sinceIso &&
            typeof ev.text === 'string' &&
            ev.text.trim().length > 0,
        );
      const last = events[events.length - 1];
      if (last?.text?.trim()) return last.text.trim();
      if (agent.error?.trim()) return agent.error.trim();
    } catch {
      // 回退读取异常时返回空文本
    }
    return '';
  }

  /** 执行一轮内部主 Agent 只读子 Agent 对话：首轮创建并记录 bossAgentId，后续轮次复用 sessionId 实现 --resume */
  private async runBossTurn(params: {
    pipeline: PipelineRecord;
    bossState: BossSessionState;
    humanMessage: string;
  }): Promise<{
    agentId: string;
    status: AgentRunStatus;
    replyText: string;
    sessionId?: string;
    error?: string;
    model: string;
  }> {
    const cfg = this.getConfig();
    const runtime = normalizeRuntime(cfg.runtime);
    const baseRole = this.pickBossRole(params.bossState.roleId);
    if (!baseRole) {
      throw new Error('未找到可用的内部主 Agent 只读角色（请至少配置一个非 host-delegated 角色）');
    }
    const role = this.buildBossRole(baseRole, runtime);
    const adapter = this.adapters.get(role.modelConfig.adapter);
    if (!adapter) {
      throw new Error(`未注册的内部主 Agent 适配器: ${role.modelConfig.adapter}`);
    }
    const pipeline = params.pipeline;
    const boss = params.bossState;
    const memory = this.store.readBossMemory(pipeline.id)?.trim();
    let agent = boss.bossAgentId
      ? this.store.getAgent(boss.bossAgentId)
      : undefined;
    if (agent && agent.pipelineId !== pipeline.id) agent = undefined;
    // v1.6.0：内部主 Agent 多轮对话注入团队花名册（全员互知人名，内部主也知晓全部同伴与阶段）
    const bossRosterLine = buildTeamRosterSummary(
      pipeline,
      this.store.listAgents(pipeline.id),
      agent,
      agent?.id,
    );
    const bossPrompt = [
      '# 内部主 Agent 多轮对话',
      '请严格只读，与人类多轮澄清需求；不要直接修改任何代码或文件。',
      ...(memory ? [`## 已有需求与进展记忆\n${memory.slice(0, 1500)}`] : []),
      `## 人类最新消息\n${params.humanMessage}`,
    ].join('\n\n');
    const compiled = await this.promptPipeline.compile({
      cwd: pipeline.cwd,
      role,
      userPrompt: bossPrompt,
      contextSections: [`# 团队花名册（全员互知人名）\n${bossRosterLine}`],
    });
    const now = new Date().toISOString();
    const bossExistingNames = this.store
      .listAgents(pipeline.id)
      .map((item) => item.displayName)
      .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
    const bossHarness =
      (typeof adapter.harness === 'string' && adapter.harness.trim()) ||
      normalizeHarnessLabel(adapter.id, adapter.displayName, pipeline.hostKind);
    const bossAllowHumanChat = role.allowHumanChat ?? true;

    if (!agent) {
      agent = {
        id: `ag-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
        pipelineId: pipeline.id,
        phase: 'plan',
        roleId: role.id,
        roleLabel: role.label,
        archetype: role.archetype,
        adapter: adapter.id,
        executionMode: adapter.executionMode,
        model: role.modelConfig.model,
        costTier: role.modelConfig.costTier,
        reasoningEffort: role.modelConfig.reasoningEffort,
        permissionMode: 'read-only',
        cwd: pipeline.cwd,
        workspaceMode: 'shared',
        status: adapter.executionMode === 'host-delegated' ? 'waiting_host' : 'running',
        userPrompt: params.humanMessage,
        compiledPrompt: compiled.compiledPrompt,
        injectedSkills: compiled.resolvedSkills,
        injectedMcpHints: compiled.resolvedMcpHints,
        createdAt: now,
        updatedAt: now,
        metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
        displayName: assignAgentDisplayName({
          isInternalBoss: true,
          roleId: role.id,
          roleLabel: role.label,
          archetype: role.archetype,
          phase: 'plan',
          existingNames: bossExistingNames,
        }),
        harness: bossHarness,
        allowHumanChat: bossAllowHumanChat,
        isInternalBoss: true,
      };
      if (!pipeline.agentIds.includes(agent.id)) pipeline.agentIds.push(agent.id);
      pipeline.updatedAt = now;
      this.store.savePipeline(pipeline);
      this.store.saveAgent(agent);
      boss.bossAgentId = agent.id;
      boss.roleId = role.id;
      boss.model = role.modelConfig.model;
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'run_started',
        title: `启动内部主 Agent ${role.label}`,
        text: `只读多轮需求沟通 | 模型=${role.modelConfig.model}`,
      });
      // 若 agent 文件丢失但历史 bossSessionId 仍在，同样优先复用历史会话实现 --resume
      const initialResumeSessionId = adapter.capabilities.resume
        ? boss.bossSessionId
        : undefined;
      this.launchAdapterTurn(
        agent,
        role,
        compiled.compiledPrompt,
        initialResumeSessionId,
      );
    } else {
      agent.status = 'running';
      agent.finishedAt = undefined;
      agent.error = undefined;
      agent.summary = undefined;
      agent.roleId = role.id;
      agent.roleLabel = role.label;
      agent.model = role.modelConfig.model;
      agent.costTier = role.modelConfig.costTier;
      agent.adapter = adapter.id;
      agent.executionMode = adapter.executionMode;
      agent.permissionMode = 'read-only';
      agent.userPrompt = params.humanMessage;
      agent.compiledPrompt = compiled.compiledPrompt;
      agent.injectedSkills = compiled.resolvedSkills;
      agent.injectedMcpHints = compiled.resolvedMcpHints;
      agent.updatedAt = now;
      // v1.1.0：兼容历史 boss-state.json 中的 bossAgentId（补齐内部主 Agent 标记与拟人化名）
      agent.isInternalBoss = true;
      if (!agent.displayName || !agent.displayName.trim()) {
        agent.displayName = fallbackDisplayNameForAgent(
          { ...agent, isInternalBoss: true },
          bossExistingNames,
        );
      }
      if (!agent.harness || !agent.harness.trim()) {
        agent.harness = bossHarness;
      }
      if (agent.allowHumanChat === undefined) {
        agent.allowHumanChat = bossAllowHumanChat;
      }
      this.store.saveAgent(agent);
      boss.roleId = role.id;
      boss.model = role.modelConfig.model;
      const supportsResume = adapter.capabilities.resume;
      const resumeSessionId = supportsResume
        ? (agent.sessionId ?? boss.bossSessionId)
        : undefined;
      this.emitEvent(pipeline.id, agent.id, {
        kind: 'status_changed',
        title: resumeSessionId ? '内部主 Agent 无损续跑' : '内部主 Agent 新一轮对话',
        text: resumeSessionId
          ? `沿用会话 ${resumeSessionId.slice(0, 24)} 继续多轮需求澄清`
          : '适配器不支持无损续跑，开启新一轮对话',
      });
      this.launchAdapterTurn(agent, role, compiled.compiledPrompt, resumeSessionId);
    }

    const agentId = agent.id;
    const status = await this.waitForAgentTerminal(agentId);
    const finished = this.store.getAgent(agentId);
    const replyText = this.extractAgentReply(
      agentId,
      now,
      finished?.summary,
    );
    return {
      agentId,
      status,
      replyText,
      sessionId: finished?.sessionId,
      error: finished?.error,
      model: role.modelConfig.model,
    };
  }

  /**
   * 双模式无干扰 · 内部主 Agent（Boss Agent）多轮持久对话入口：
   * 立即校验并持久化人类消息，后台启动只读 Boss 子 Agent（复用 bossSessionId --resume 持久记忆）后马上返回；
   * 回复完成后自动沉淀 boss-memory.md，并解析派单指令（自动触发自治闭环）或升级主 AI 终审。
   */
  async startOrChatBoss(input: {
    pipelineId?: string;
    cwd?: string;
    title?: string;
    message: string;
    roleId?: string;
    profileId?: RatioProfileId;
    conversationId?: string;
    conversationTitle?: string;
    autoDispatch?: boolean;
  }): Promise<{
    pipelineId: string;
    boss: BossSessionState;
    snapshot: WorkbenchSnapshot;
  }> {
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message) throw new Error('消息内容不能为空');

    // v1.1.0：内部主 Agent 人工直聊权限强校验（与 sendMessage 统一错误）
    const entryBossRole = this.pickBossRole(input.roleId);
    if (entryBossRole?.allowHumanChat === false) {
      throw new Error(HUMAN_CHAT_DISABLED_REASON);
    }

    let pipeline: PipelineRecord;
    const requestedPipelineId =
      typeof input.pipelineId === 'string' ? input.pipelineId.trim() : '';
    if (requestedPipelineId) {
      pipeline = this.requirePipeline(requestedPipelineId);
      if (input.conversationId) {
        this.assertPipelineAccess(pipeline, input.conversationId);
      }
    } else {
      const cwd =
        typeof input.cwd === 'string' && input.cwd.trim()
          ? input.cwd.trim()
          : process.cwd();
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(cwd).isDirectory();
      } catch {
        throw new Error(`工作目录不存在: ${cwd}`);
      }
      if (!isDirectory) throw new Error(`工作目录必须是目录: ${cwd}`);
      pipeline = this.createPipeline({
        title: input.title?.trim() || message.slice(0, 48),
        cwd,
        profileId: input.profileId,
        ...(input.conversationId
          ? {
              hostKind: this.defaultHostKind,
              conversationId: input.conversationId,
              conversationTitle: input.conversationTitle,
            }
          : { hostKind: 'external-manager' }),
      });
    }

    const pipelineId = pipeline.id;
    let boss = this.store.loadBossState(pipelineId);
    if (!boss || boss.pipelineId !== pipelineId) {
      const role = this.pickBossRole(input.roleId);
      boss = {
        pipelineId,
        roleId: role?.id ?? (input.roleId?.trim() || 'reviewer-deepseek'),
        model: role?.modelConfig.model ?? '',
        status: 'idle',
        messages: [],
        updatedAt: new Date().toISOString(),
      };
    } else if (
      input.roleId &&
      input.roleId.trim() &&
      input.roleId.trim() !== boss.roleId
    ) {
      const role = this.pickBossRole(input.roleId);
      if (role) {
        boss.roleId = role.id;
        boss.model = role.modelConfig.model;
      }
    }
    const effectiveBossRole = this.pickBossRole(boss.roleId);
    if (effectiveBossRole?.allowHumanChat === false) {
      throw new Error(HUMAN_CHAT_DISABLED_REASON);
    }
    if (boss.status === 'thinking') {
      throw new Error('内部主 Agent 正在思考上一条消息，请等待其回复后再发送下一条。');
    }

    const now = new Date().toISOString();
    boss.messages.push({
      id: this.nextBossMessageId(),
      from: 'human',
      text: message,
      ts: now,
    });
    boss.status = 'thinking';
    boss.escalateReason = undefined;
    boss.updatedAt = now;
    this.store.saveBossState(pipelineId, boss);
    this.broadcastChange(pipelineId);

    // 后台非阻塞运行只读 Boss 子 Agent，MCP 调用立即返回而不触发超时
    void this.runBossChatTurn(pipelineId, message, input.autoDispatch);

    const snapshot = await this.getSnapshot(
      pipelineId,
      0,
      pipeline.hostConversationId,
    );
    const latestBoss = this.store.loadBossState(pipelineId) ?? boss;
    return { pipelineId, boss: latestBoss, snapshot };
  }

  /** 后台处理一轮 Boss 回复：追加消息、沉淀记忆、自动派单或升级主 AI 终审 */
  private async runBossChatTurn(
    pipelineId: string,
    humanMessage: string,
    autoDispatch?: boolean,
  ): Promise<void> {
    try {
      const pipeline = this.store.getPipeline(pipelineId);
      if (!pipeline) throw new Error(`未找到流水线: ${pipelineId}`);
      const bossAtStart = this.store.loadBossState(pipelineId);
      if (!bossAtStart) throw new Error(`未找到内部主 Agent 会话状态: ${pipelineId}`);

      const outcome = await this.runBossTurn({
        pipeline,
        bossState: bossAtStart,
        humanMessage,
      });

      const latestPipeline = this.store.getPipeline(pipelineId) ?? pipeline;
      const boss = this.store.loadBossState(pipelineId) ?? bossAtStart;
      const ts = new Date().toISOString();
      const replyText =
        outcome.replyText.trim() ||
        (outcome.status === 'completed'
          ? '（内部主 Agent 未返回文本）'
          : `内部主 Agent 执行失败：${outcome.error ?? outcome.status}`);
      const parsed = parseBossDirectives(outcome.replyText);
      const shouldAutoDispatch =
        Boolean(parsed.dispatchSpec) && autoDispatch !== false;

      boss.messages.push({
        id: this.nextBossMessageId(),
        from: 'boss',
        text: replyText,
        ts,
        ...(shouldAutoDispatch ? { dispatched: true } : {}),
        ...(parsed.escalateReason && !shouldAutoDispatch
          ? { escalatedToHost: true }
          : {}),
      });
      if (outcome.sessionId) boss.bossSessionId = outcome.sessionId;
      if (outcome.agentId) boss.bossAgentId = outcome.agentId;
      if (outcome.model) boss.model = outcome.model;

      if (shouldAutoDispatch && parsed.dispatchSpec) {
        boss.status = 'running_loop';
        boss.escalateReason = undefined;
        boss.messages.push({
          id: this.nextBossMessageId(),
          from: 'system',
          text: `内部主 Agent 已下达派单指令，自动启动自治闭环：${parsed.dispatchSpec.title ?? parsed.dispatchSpec.prompt.slice(0, 60)}`,
          ts,
        });
        boss.updatedAt = ts;
        this.refreshBossMemory(latestPipeline, boss, parsed.memorySummary);
        this.store.saveBossState(pipelineId, boss);
        this.broadcastChange(pipelineId);
        this.startBossAutonomousLoopBackground(pipelineId, {
          prompt: parsed.dispatchSpec.prompt,
          ...(parsed.dispatchSpec.title
            ? { title: parsed.dispatchSpec.title }
            : {}),
          ...(parsed.dispatchSpec.gateCommands
            ? { gateCommands: parsed.dispatchSpec.gateCommands }
            : {}),
          enableAutoReview: parsed.dispatchSpec.enableAutoReview ?? true,
        });
        return;
      }

      if (parsed.escalateReason) {
        boss.status = 'needs_host_review';
        boss.escalateReason = parsed.escalateReason;
        boss.updatedAt = ts;
        this.refreshBossMemory(latestPipeline, boss, parsed.memorySummary);
        this.store.saveBossState(pipelineId, boss);
        this.broadcastChange(pipelineId);
        return;
      }

      if (parsed.dispatchSpec && autoDispatch === false) {
        boss.messages.push({
          id: this.nextBossMessageId(),
          from: 'system',
          text: '检测到内部主 Agent 已给出派单方案；自动派单已关闭，等待人类确认后点击「确认方案并派单执行」。',
          ts,
        });
      }
      boss.status = 'idle';
      boss.updatedAt = ts;
      this.refreshBossMemory(latestPipeline, boss, parsed.memorySummary);
      this.store.saveBossState(pipelineId, boss);
      this.broadcastChange(pipelineId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const pipeline = this.store.getPipeline(pipelineId);
        const boss = this.store.loadBossState(pipelineId);
        if (boss) {
          const ts = new Date().toISOString();
          boss.messages.push({
            id: this.nextBossMessageId(),
            from: 'system',
            text: `内部主 Agent 处理失败：${message}`,
            ts,
          });
          boss.status = 'idle';
          boss.updatedAt = ts;
          if (pipeline) this.refreshBossMemory(pipeline, boss);
          this.store.saveBossState(pipelineId, boss);
          this.broadcastChange(pipelineId);
        }
        if (pipeline) {
          this.emitEvent(pipelineId, boss?.bossAgentId ?? 'system', {
            kind: 'error',
            title: '内部主 Agent 对话失败',
            text: message,
          });
        }
      } catch {
        // 兜底：后台失败不再抛出未处理异常
      }
    }
  }

  /** 人类在 Boss 对话框点击「确认方案并派单执行」：立即把状态切为 running_loop 并后台跑自治闭环 */
  dispatchBossLoop(input: {
    pipelineId: string;
    prompt?: string;
    gateCommands?: Array<{ name: string; command: string }>;
    enableAutoReview?: boolean;
    conversationId?: string;
  }): { pipelineId: string; boss: BossSessionState } {
    const requestedPipelineId =
      typeof input.pipelineId === 'string' ? input.pipelineId.trim() : '';
    if (!requestedPipelineId) throw new Error('pipelineId 不能为空');
    const pipeline = this.requirePipeline(requestedPipelineId);
    if (input.conversationId) {
      this.assertPipelineAccess(pipeline, input.conversationId);
    }
    let boss = this.store.loadBossState(pipeline.id);
    if (!boss || boss.pipelineId !== pipeline.id) {
      const role = this.pickBossRole(undefined);
      boss = {
        pipelineId: pipeline.id,
        roleId: role?.id ?? 'reviewer-deepseek',
        model: role?.modelConfig.model ?? '',
        status: 'idle',
        updatedAt: new Date().toISOString(),
        messages: [],
      };
    }
    // v1.1.0：内部主 Agent 人工直聊权限强校验（与 sendMessage / startOrChatBoss 统一错误）
    const bossRole = this.pickBossRole(boss.roleId);
    if (bossRole?.allowHumanChat === false) {
      throw new Error(HUMAN_CHAT_DISABLED_REASON);
    }
    if (boss.status === 'thinking' || boss.status === 'running_loop') {
      throw new Error('内部主 Agent 正在思考或自治闭环正在执行，请等待完成后再派单。');
    }

    const lastBossMessage = [...boss.messages]
      .reverse()
      .find((message) => message.from === 'boss');
    const parsedLast = lastBossMessage
      ? parseBossDirectives(lastBossMessage.text)
      : {};
    const explicitPrompt =
      typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const prompt =
      explicitPrompt || this.buildBossDispatchPrompt(pipeline.id, boss);
    const fallbackGates =
      input.gateCommands && input.gateCommands.length > 0
        ? input.gateCommands
        : parsedLast.dispatchSpec?.gateCommands;
    const cleanedGates = normalizeAutonomousGates({ gateCommands: fallbackGates });
    const enableAutoReview =
      input.enableAutoReview ??
      parsedLast.dispatchSpec?.enableAutoReview ??
      true;

    const ts = new Date().toISOString();
    boss.status = 'running_loop';
    boss.escalateReason = undefined;
    if (pipeline.origin !== 'internal_boss') {
      pipeline.origin = 'internal_boss';
      pipeline.updatedAt = ts;
      this.store.savePipeline(pipeline);
    }
    boss.messages.push({
      id: this.nextBossMessageId(),
      from: 'system',
      text: '人类已确认方案，启动「执行 → 门禁 → 审核」自治闭环。',
      ts,
    });
    boss.updatedAt = ts;
    this.store.saveBossState(pipeline.id, boss);
    this.broadcastChange(pipeline.id);

    this.startBossAutonomousLoopBackground(pipeline.id, {
      prompt,
      ...(cleanedGates.length > 0 ? { gateCommands: cleanedGates } : {}),
      enableAutoReview,
    });
    return { pipelineId: pipeline.id, boss };
  }

  /** 未显式传 prompt 时，从 boss-memory.md + 最近 Boss/人类消息拼接任务说明 */
  private buildBossDispatchPrompt(
    pipelineId: string,
    boss: BossSessionState,
  ): string {
    const memory = this.store.readBossMemory(pipelineId)?.trim() ?? '';
    const recentMessages = boss.messages
      .filter((message) => message.from !== 'system')
      .slice(-8)
      .map((message) => {
        const label = message.from === 'human' ? '人类' : '内部主 Agent';
        const text = message.text.trim();
        const clipped =
          text.length > 800 ? `${text.slice(0, 800)}...(已截断)` : text;
        return `[${label}] ${clipped}`;
      });
    const parts: string[] = [];
    if (memory) {
      parts.push(`# 内部主 Agent 需求与进展记忆\n\n${memory.slice(0, 2000)}`);
    }
    if (recentMessages.length > 0) {
      parts.push(`# 最近对话要点\n\n${recentMessages.join('\n')}`);
    }
    return (
      parts.join('\n\n').trim() ||
      '请按照内部主 Agent 已确认的方案执行任务，并在完成后汇报改动清单。'
    );
  }

  /** 后台启动内部主 Agent 触发的自治闭环，完成后把闭环摘要回流到 boss.messages / boss-memory.md 并转 needs_host_review */
  private startBossAutonomousLoopBackground(
    pipelineId: string,
    options: {
      prompt: string;
      title?: string;
      gateCommands?: Array<{ name: string; command: string }>;
      enableAutoReview?: boolean;
    },
  ): void {
    void (async () => {
      try {
        const loopResult = await this.runAutonomousLoop({
          pipelineId,
          prompt: options.prompt,
          ...(options.title ? { title: options.title } : {}),
          ...(options.gateCommands
            ? { gateCommands: options.gateCommands }
            : {}),
          ...(options.enableAutoReview !== undefined
            ? { enableAutoReview: options.enableAutoReview }
            : {}),
        });
        const completion = this.autonomousLoopCompletions.get(loopResult);
        if (completion) await completion;
        this.finalizeBossAfterLoop(pipelineId, loopResult);
      } catch (err) {
        this.handleBossLoopFailure(pipelineId, err);
      }
    })();
  }

  private finalizeBossAfterLoop(
    pipelineId: string,
    loopResult: AutonomousLoopResult,
  ): void {
    try {
      const pipeline = this.store.getPipeline(pipelineId);
      const boss = this.store.loadBossState(pipelineId);
      if (!pipeline || !boss) return;
      const ts = new Date().toISOString();
      const summaryParts: string[] = [`流水线状态=${pipeline.status}`];
      const lastGate = pipeline.gates[pipeline.gates.length - 1];
      if (lastGate) {
        summaryParts.push(
          `最近门禁 [${lastGate.name}] ${lastGate.passed ? 'PASS' : 'FAIL'}(exit=${lastGate.exitCode})`,
        );
      }
      if (loopResult.reviewEnabled !== undefined) {
        summaryParts.push(`自动审核=${loopResult.reviewEnabled ? '开启' : '关闭'}`);
      }
      if (loopResult.reviewRoundsUsed !== undefined) {
        summaryParts.push(`审核轮数=${loopResult.reviewRoundsUsed}`);
      }
      if (loopResult.reviewPassed !== undefined) {
        summaryParts.push(`审核通过=${loopResult.reviewPassed ? '是' : '否'}`);
      }
      if (loopResult.waitingHostReview) {
        summaryParts.push('审核角色为 host-delegated，已移交宿主审阅');
      }
      if (loopResult.reviewVerdictSummary) {
        summaryParts.push(`审核结论=${loopResult.reviewVerdictSummary}`);
      }
      const agents = this.store.listAgents(pipelineId);
      const latestAgent = agents[agents.length - 1];
      const latestNote = latestAgent?.summary?.trim();
      if (latestNote) {
        summaryParts.push(`最新子 Agent 结论=${latestNote.slice(0, 400)}`);
      }
      const loopSummary = summaryParts.join('；');
      boss.messages.push({
        id: this.nextBossMessageId(),
        from: 'system',
        text: `自治闭环已完成：${loopSummary}`,
        ts,
      });
      boss.status = 'needs_host_review';
      boss.escalateReason = '内部执行→门禁→审核已完成，请主 AI 做最终关键审核';
      boss.updatedAt = ts;
      this.refreshBossMemory(pipeline, boss);
      this.store.saveBossState(pipelineId, boss);
      this.broadcastChange(pipelineId);
    } catch {
      // 回流状态落盘失败不影响闭环结果
    }
  }

  private handleBossLoopFailure(pipelineId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    try {
      const pipeline = this.store.getPipeline(pipelineId);
      const boss = this.store.loadBossState(pipelineId);
      const ts = new Date().toISOString();
      if (boss) {
        boss.messages.push({
          id: this.nextBossMessageId(),
          from: 'system',
          text: `自治闭环启动失败：${message}`,
          ts,
        });
        boss.status = 'needs_host_review';
        boss.escalateReason = `自治闭环启动失败：${message}，请主 AI/人工介入`;
        boss.updatedAt = ts;
        if (pipeline) this.refreshBossMemory(pipeline, boss);
        this.store.saveBossState(pipelineId, boss);
        this.broadcastChange(pipelineId);
      }
      if (pipeline) {
        this.emitEvent(pipelineId, boss?.bossAgentId ?? 'system', {
          kind: 'error',
          title: '内部主 Agent 派单执行自治闭环失败',
          text: message,
        });
      }
    } catch {
      // 兜底：后台失败不再抛出未处理异常
    }
  }

  /** 将本次需求摘要与最新对话要点写入 runs/<pipelineId>/boss-memory.md 并记录 pipeline.bossMemoryPath */
  private refreshBossMemory(
    pipeline: PipelineRecord,
    boss: BossSessionState,
    newSummary?: string,
  ): void {
    try {
      const existing =
        this.store.readBossMemory(pipeline.id) ?? boss.memoryMarkdown ?? '';
      const previousSummary = extractBossMemorySummary(existing);
      const summary =
        (newSummary && newSummary.trim()) || previousSummary || '';
      const ts = new Date().toISOString();
      const recent = boss.messages.slice(-12).map((message) => {
        const label =
          message.from === 'human'
            ? '人类'
            : message.from === 'boss'
              ? '内部主 Agent'
              : '系统';
        const compact = message.text.replace(/\s+/g, ' ').trim();
        const clipped =
          compact.length > 300
            ? `${compact.slice(0, 300)}...(已截断)`
            : compact;
        return `- [${label}] ${clipped}`;
      });
      const lines: string[] = [
        '# 内部主 Agent 需求与进展记忆',
        '',
        `- 流水线：${pipeline.id}（${pipeline.title}）`,
        `- 更新时间：${ts}`,
        '',
        '## 需求与进展摘要',
        '',
        summary ? summary.slice(0, 2000) : '（暂无摘要）',
        '',
        '## 最新对话要点',
        '',
        ...(recent.length > 0 ? recent : ['- （暂无对话）']),
        '',
      ];
      const markdown = lines.join('\n');
      const memoryPath = this.store.writeBossMemory(pipeline.id, markdown);
      pipeline.bossMemoryPath = memoryPath;
      pipeline.updatedAt = ts;
      this.store.savePipeline(pipeline);
      boss.memoryMarkdown = markdown;
    } catch {
      // 记忆落盘失败不阻断对话主流程
    }
  }

  private async runAutonomousLoopBackground(params: {
    pipelineId: string;
    initialAgentId: string;
    prompt: string;
    gates: Array<{ name: string; command: string }>;
    maxRepairRounds: number;
    enableAutoReview: boolean;
    maxReviewRounds: number;
    reviewRoleId?: string;
    skills?: string[];
    reasoningEffort?: ReasoningEffort;
    loopResult?: AutonomousLoopResult;
  }): Promise<void> {
    const {
      pipelineId,
      prompt,
      gates,
      maxRepairRounds,
      enableAutoReview,
      maxReviewRounds,
      reviewRoleId,
      skills,
      reasoningEffort,
      loopResult,
    } = params;

    const gateLabel = this.describeGatesForLog(gates);
    let currentAgentId = params.initialAgentId;
    let repairRound = 0;
    let reviewRound = 0;

    const updateResult = (patch: Partial<AutonomousLoopResult>): void => {
      if (loopResult) Object.assign(loopResult, patch);
    };

    while (true) {
      const status = await this.waitForAgentTerminal(currentAgentId);

      // v1.0.0：若当前节点失败后自动派生了独立的续跑/重试后继节点，沿新节点继续等待闭环
      if (status === 'failed') {
        const autoChild = this.findLatestAutoRetryChild(pipelineId, currentAgentId);
        if (autoChild) {
          currentAgentId = autoChild.id;
          continue;
        }
      }

      if (status === 'paused' || status === 'aborted') {
        this.emitEvent(pipelineId, currentAgentId, {
          kind: 'status_changed',
          title: '自治闭环已优雅退出',
          text: `检测到人工${status === 'paused' ? '暂停' : '中止'}，不再自动推进。`,
        });
        return;
      }

      let failureTail = '';
      let lastFailedGateNodeIds: string[] = [];

      if (status === 'completed') {
        const gateOutcome = await this.runAutonomousGates(
          pipelineId,
          gates,
          currentAgentId,
        );
        if (gateOutcome.passed) {
          // 门禁全部通过（或未配置门禁且实现成功）：未开启自动审核则直接绿灯收口
          if (!enableAutoReview || maxReviewRounds <= 0) {
            this.setPipelineStatus(pipelineId, 'completed');
            this.emitEvent(pipelineId, currentAgentId, {
              kind: 'status_changed',
              title: '✅ 自治闭环绿灯收口',
              text: `${gateOutcome.passedSummary}，流水线状态已置为 completed。`,
            });
            this.persistPipelineSummary(
              pipelineId,
              `${gateOutcome.passedSummary}，自治闭环绿灯收口`,
            );
            return;
          }

          // 解析审核角色（按当前档位 review 阶段角色，可显式 reviewRoleId 覆盖）
          const cfg = this.getConfig();
          const pipelineRecord = this.store.getPipeline(pipelineId);
          const profile =
            cfg.profiles.find((p) => p.id === pipelineRecord?.profileId) ??
            cfg.profiles[0];
          if (!profile) {
            this.failAutonomousLoop(
              pipelineId,
              currentAgentId,
              `未找到流水线档位配置: ${pipelineRecord?.profileId ?? 'unknown'}`,
              gateOutcome.passedSummary,
            );
            return;
          }
          const resolvedReview = resolveRoleForPhase({
            profile,
            roles: cfg.roles,
            phase: 'review',
            consecutiveFailures: 0,
            overrideRoleId: reviewRoleId,
            hostKind: pipelineRecord?.hostKind,
          });
          const reviewAdapter = this.adapters.get(
            resolvedReview.role.modelConfig.adapter,
          );

          // 审核角色为 host-delegated（如 ratio-60/80 的 worker-host-pro）：不死等，交还宿主主 AI 审阅
          if (reviewAdapter?.executionMode === 'host-delegated') {
            updateResult({
              waitingHostReview: true,
              reviewPassed: false,
              reviewVerdictSummary: `审核角色 ${resolvedReview.role.id} 属于 host-delegated，已移交主 AI/宿主审阅`,
            });
            this.emitEvent(pipelineId, currentAgentId, {
              kind: 'status_changed',
              title: '⏸ 自动审核已移交主 AI/宿主审阅',
              text:
                `审核角色 ${resolvedReview.role.label} (${resolvedReview.role.modelConfig.model}) 为 host-delegated，` +
                `不阻塞等待本地审核；流水线已暂停等待主 AI/宿主审阅（waitingHostReview=true, reviewPassed=false）。`,
              data: {
                waitingHostReview: true,
                reviewPassed: false,
                reviewRoleId: resolvedReview.role.id,
                reviewRound,
                maxReviewRounds,
              },
            });
            this.setPipelineStatus(pipelineId, 'paused');
            this.persistPipelineSummary(
              pipelineId,
              `自动审核角色 ${resolvedReview.role.id} 属于 host-delegated，已移交主 AI/宿主审阅`,
            );
            return;
          }

          reviewRound += 1;
          updateResult({ reviewRoundsUsed: reviewRound });
          const latestImpl = this.store.getAgent(currentAgentId);
          const reviewPrompt = this.buildReviewPrompt({
            reviewRound,
            maxReviewRounds,
            originalPrompt: prompt,
            gateSummary: gateOutcome.passedSummary,
            implementationSummary: latestImpl?.summary?.trim() || '(无摘要)',
          });
          this.emitEvent(pipelineId, currentAgentId, {
            kind: 'status_changed',
            title: `启动第 ${reviewRound}/${maxReviewRounds} 轮自动只读审核`,
            text: `审核角色：${resolvedReview.role.label} (${resolvedReview.role.modelConfig.model})`,
          });
          const reviewParentId =
            gateOutcome.passedGateNodeIds.length > 0
              ? gateOutcome.passedGateNodeIds[
                  gateOutcome.passedGateNodeIds.length - 1
                ]
              : currentAgentId;
          const reviewSpawn = await this.spawnAgent({
            pipelineId,
            phase: 'review',
            prompt: reviewPrompt,
            roleId: reviewRoleId,
            skills,
            reasoningEffort,
            // 审核旁路不写入 pipeline.agentIds，保持主实现链锚点与既有任务轮次统计向后兼容
            recordInPipelineAgentIds: false,
            parentNodeIds: [reviewParentId],
            edgeKind: 'review',
            edgeLabel: '提交独立审核',
          });
          const reviewAgentId = reviewSpawn.agent.id;
          if (loopResult) {
            loopResult.reviewAgentIds = loopResult.reviewAgentIds ?? [];
            loopResult.reviewAgentIds.push(reviewAgentId);
          }
          const reviewStatus = await this.waitForAgentTerminal(reviewAgentId);

          if (reviewStatus === 'paused' || reviewStatus === 'aborted') {
            this.emitEvent(pipelineId, reviewAgentId, {
              kind: 'status_changed',
              title: '自治闭环已优雅退出',
              text: `检测到人工${reviewStatus === 'paused' ? '暂停' : '中止'}审核子 Agent，不再自动推进。`,
            });
            return;
          }

          const reviewAgent = this.store.getAgent(reviewAgentId);
          const reviewText =
            reviewStatus === 'completed'
              ? (reviewAgent?.summary ?? '')
              : (reviewAgent?.error ?? reviewAgent?.summary ?? '');
          const verdict = parseReviewVerdict(reviewText);
          const reviewPassed = verdict.passed && reviewStatus === 'completed';
          updateResult({
            reviewPassed,
            reviewVerdictSummary: verdict.reason,
          });

          if (reviewPassed) {
            this.setPipelineStatus(pipelineId, 'completed');
            this.emitEvent(pipelineId, currentAgentId, {
              kind: 'status_changed',
              title: '✅ 自治闭环绿灯收口',
              text:
                `自动审核第 ${reviewRound}/${maxReviewRounds} 轮通过（${verdict.reason}）；` +
                `${gateOutcome.passedSummary}，流水线状态已置为 completed。`,
            });
            this.persistPipelineSummary(
              pipelineId,
              `自动审核第 ${reviewRound} 轮通过，${gateOutcome.passedSummary}，自治闭环绿灯收口`,
            );
            return;
          }

          const blocking =
            verdict.blockingFindings.trim() ||
            reviewAgent?.error ||
            reviewText.trim() ||
            `审核子 Agent ${reviewAgentId} 终止状态=${reviewStatus}`;

          // 审核打回修复边界：修复轮数已耗尽（含 maxRepairRounds=0）时绝不越界派发 repair
          if (repairRound >= maxRepairRounds) {
            this.failAutonomousLoop(
              pipelineId,
              reviewAgentId,
              `自动审核在第 ${reviewRound}/${maxReviewRounds} 轮未通过（${verdict.reason}），且已达最大修复轮数 ${maxRepairRounds}，不再派发 repair，需人工/主 AI 拍板。`,
              blocking,
            );
            return;
          }

          if (reviewRound >= maxReviewRounds) {
            this.failAutonomousLoop(
              pipelineId,
              reviewAgentId,
              `自动审核在第 ${reviewRound}/${maxReviewRounds} 轮仍未通过（${verdict.reason}），已达最大审核轮数，需人工/主 AI 拍板。`,
              blocking,
            );
            return;
          }

          // 审核打回：把 P0/P1 阻塞项回喂给 phase:'repair' 执行者修复，随后重跑全部门禁并进入下一轮审核
          repairRound += 1;
          const reviewRepairPrompt = this.buildReviewRepairPrompt({
            repairRound,
            maxRepairRounds,
            reviewRound,
            maxReviewRounds,
            blockingFindings: blocking,
            originalPrompt: prompt,
          });
          const reviewRepair = await this.spawnAgent({
            pipelineId,
            phase: 'repair',
            prompt: reviewRepairPrompt,
            skills,
            reasoningEffort,
            consecutiveFailures: reviewRound,
            parentNodeIds: [reviewAgentId],
            edgeKind: 'review_reject',
            edgeLabel: '审核打回 → 修复',
          });
          currentAgentId = reviewRepair.agent.id;
          continue;
        }

        failureTail = gateOutcome.failureTail || `门禁 [${gateLabel}] 未通过`;
        lastFailedGateNodeIds = gateOutcome.failedGateNodeIds;
      } else {
        // 子 Agent 执行失败：若仍有修复轮次则继续 repair，否则失败收口
        const failedAgent = this.store.getAgent(currentAgentId);
        failureTail =
          failedAgent?.error ??
          failedAgent?.summary ??
          `子 Agent ${currentAgentId} 终止状态=${status}`;
      }

      if (repairRound >= maxRepairRounds) {
        this.failAutonomousLoop(
          pipelineId,
          currentAgentId,
          status === 'completed'
            ? `门禁 [${gateLabel}] 仍失败，已达到最大修复轮数 ${maxRepairRounds}。`
            : `子 Agent 执行失败，已达到最大修复轮数 ${maxRepairRounds}。`,
          failureTail,
        );
        return;
      }

      repairRound += 1;
      const repairPrompt = this.buildRepairPrompt({
        repairRound,
        maxRepairRounds,
        gateName: gateLabel,
        gateCommand: this.describeGateCommands(gates),
        failureTail,
        originalPrompt: prompt,
      });
      const repairParentId =
        status === 'completed' && lastFailedGateNodeIds.length > 0
          ? lastFailedGateNodeIds[lastFailedGateNodeIds.length - 1]
          : currentAgentId;
      const repair = await this.spawnAgent({
        pipelineId,
        phase: 'repair',
        prompt: repairPrompt,
        skills,
        reasoningEffort,
        consecutiveFailures: repairRound,
        parentNodeIds: [repairParentId],
        edgeKind: status === 'completed' ? 'gate_fail' : 'repair',
        edgeLabel:
          status === 'completed' ? '门禁失败 → 修复' : '执行失败 → 修复',
      });
      currentAgentId = repair.agent.id;
    }
  }

  /** 等待指定子 Agent 进入终态（completed / failed / paused / aborted） */
  private waitForAgentTerminal(agentId: string): Promise<AgentRunStatus> {
    const current = this.store.getAgent(agentId);
    if (current && this.isTerminalAgentStatus(current.status)) {
      return Promise.resolve(current.status);
    }

    return new Promise<AgentRunStatus>((resolve) => {
      let settled = false;
      const finish = (status: AgentRunStatus) => {
        if (settled) return;
        settled = true;
        this.events.off('event', onEvent);
        resolve(status);
      };
      const check = () => {
        const agent = this.store.getAgent(agentId);
        if (agent && this.isTerminalAgentStatus(agent.status)) {
          finish(agent.status);
        }
      };
      const onEvent = (ev: AgentEvent) => {
        if (ev.agentId === agentId) check();
      };
      this.events.on('event', onEvent);
      // 防止监听注册前子 Agent 已瞬间完成导致永久等待
      check();
    });
  }

  /**
   * v1.2.0：审核类子 Agent 结束时自动落盘审核结论（agent.reviewVerdict）：
   * - phase === 'review' 或 archetype === 'reviewer'；
   * - 状态 completed 或已输出非空 summary（即使 exit=1 / failed 也按明确结论落盘）；
   * - 仅明确 VERDICT 或明确 P0/P1 缺陷才落盘，与进程状态严格分离。
   */
  private persistReviewVerdictIfApplicable(agent: AgentRunRecord): void {
    if (!(agent.phase === 'review' || agent.archetype === 'reviewer')) return;
    if (agent.status !== 'completed' && agent.status !== 'failed') return;
    const summary = typeof agent.summary === 'string' ? agent.summary.trim() : '';
    if (!summary) return;
    const verdict = resolveExplicitReviewVerdict(summary);
    if (!verdict) return;
    agent.reviewVerdict = verdict;
    const reason = extractReviewReason(summary);
    if (reason) agent.reviewReason = reason;
  }

  private isTerminalAgentStatus(status: AgentRunStatus): boolean {
    return (
      status === 'completed' ||
      status === 'failed' ||
      status === 'paused' ||
      status === 'aborted'
    );
  }

  private setPipelineStatus(
    pipelineId: string,
    status: PipelineRecord['status'],
  ): PipelineRecord | undefined {
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return undefined;
    pipeline.status = status;
    pipeline.updatedAt = new Date().toISOString();
    this.store.savePipeline(pipeline);
    return pipeline;
  }

  private failAutonomousLoop(
    pipelineId: string,
    agentId: string,
    reason: string,
    failureTail: string,
  ): void {
    const pipeline = this.store.getPipeline(pipelineId);
    const now = new Date().toISOString();
    if (pipeline) {
      const failedAgent = this.store.getAgent(agentId);
      const diagnosis =
        pipeline.pendingHostReport?.diagnosis ?? failedAgent?.failureDiagnosis;
      pipeline.pendingHostReport = {
        nodeId: agentId,
        reason,
        ...(diagnosis ? { diagnosis } : {}),
        agentId,
        ts: now,
      };
      pipeline.updatedAt = now;
      if (failedAgent) {
        failedAgent.reportedTo =
          failedAgent.origin === 'internal_boss' ? 'internal_boss' : 'external_host';
        failedAgent.updatedAt = now;
        this.store.saveAgent(failedAgent);
      }
      this.store.savePipeline(pipeline);
    }
    this.setPipelineStatus(pipelineId, 'failed');
    const tail = failureTail.trim().slice(-800);
    this.emitEvent(pipelineId, agentId, {
      kind: 'status_changed',
      title: '❌ 自治闭环失败：需要人工/主 AI 介入',
      text: tail ? `${reason}\n${tail}` : reason,
    });
    this.persistPipelineSummary(pipelineId, reason);
  }

  private buildRepairPrompt(params: {
    repairRound: number;
    maxRepairRounds: number;
    gateName: string;
    gateCommand: string;
    failureTail: string;
    originalPrompt: string;
  }): string {
    const tail = params.failureTail.trim().slice(-1500) || '(无输出)';
    return [
      `[自动修复第 ${params.repairRound}/${params.maxRepairRounds} 轮] 上一轮执行未通过门禁 [${params.gateName}]，请定位根因并做最小化修复。`,
      `门禁命令：${params.gateCommand}`,
      `门禁失败尾日志：\n${tail}`,
      `原始任务要求：\n${params.originalPrompt}`,
    ].join('\n\n');
  }

  /** 依次执行自治闭环门禁并汇总结果（未配置门禁视为通过） */
  private async runAutonomousGates(
    pipelineId: string,
    gates: Array<{ name: string; command: string }>,
    parentAgentId?: string,
  ): Promise<{
    passed: boolean;
    failureTail: string;
    passedSummary: string;
    passedGateNodeIds: string[];
    failedGateNodeIds: string[];
  }> {
    if (gates.length === 0) {
      return {
        passed: true,
        failureTail: '',
        passedSummary: '未配置门禁且实现子 Agent 已成功完成',
        passedGateNodeIds: [],
        failedGateNodeIds: [],
      };
    }
    const results: GateCheckResult[] = [];
    for (const gate of gates) {
      const result = await this.runGate({
        pipelineId,
        name: gate.name,
        command: gate.command,
        ...(parentAgentId
          ? { parentNodeIds: [parentAgentId], targetAgentIds: [parentAgentId] }
          : {}),
      });
      results.push(result);
    }
    const passedGateNodeIds = results
      .filter((result) => result.passed)
      .map((result) => `gate:${result.id}`);
    const failed = results.filter((result) => !result.passed);
    const failedGateNodeIds = failed.map((result) => `gate:${result.id}`);
    if (failed.length > 0) {
      const failureTail = failed
        .map(
          (result) =>
            `门禁 [${result.name}] 失败 (exit=${result.exitCode})\n${result.outputTail}`,
        )
        .join('\n\n');
      return {
        passed: false,
        failureTail,
        passedSummary: `门禁 [${failed[0].name}] 失败`,
        passedGateNodeIds: [],
        failedGateNodeIds,
      };
    }
    const passedSummary =
      results.length === 1
        ? `门禁 [${results[0].name}] 通过 (exit=${results[0].exitCode})`
        : `全部门禁通过：${results
            .map((result) => `${result.name}(exit=${result.exitCode})`)
            .join('、')}`;
    return {
      passed: true,
      failureTail: '',
      passedSummary,
      passedGateNodeIds,
      failedGateNodeIds: [],
    };
  }

  private describeGatesForLog(
    gates: Array<{ name: string; command: string }>,
  ): string {
    return gates.length === 0
      ? '未配置门禁'
      : gates.map((gate) => gate.name).join(' + ');
  }

  private describeGateCommands(
    gates: Array<{ name: string; command: string }>,
  ): string {
    return gates.length === 0
      ? '（无）'
      : gates.map((gate) => gate.command).join(' && ');
  }

  /** 构造自动只读审核子 Agent 的提示词（强制输出 VERDICT: PASS / REJECT 与 P0/P1 清单） */
  private buildReviewPrompt(params: {
    reviewRound: number;
    maxReviewRounds: number;
    originalPrompt: string;
    gateSummary: string;
    implementationSummary: string;
  }): string {
    const implSummary = params.implementationSummary.trim().slice(-800);
    return [
      `[自动只读审核 第 ${params.reviewRound}/${params.maxReviewRounds} 轮] 请作为独立只读审核者审查本轮改动，严禁修改任何文件。`,
      '请基于当前工作区 git diff 与相关文件，对照下面的原始任务要求、实现摘要与门禁结果，重点检查：正确性、安全性与会话隔离、向后兼容、测试覆盖。',
      `原始任务要求：\n${params.originalPrompt}`,
      `实现子 Agent 摘要：\n${implSummary || '(无摘要)'}`,
      `0-Token 门禁结果：${params.gateSummary}`,
      '请在回复末尾明确输出一行 `VERDICT: PASS` 或 `VERDICT: REJECT`；若为 REJECT，另起分级清单列出 P0/P1 阻塞缺陷（无阻塞项请写明“无 P0/P1 阻塞项”）。',
    ].join('\n\n');
  }

  /** 构造审核打回后的修复提示词：把审核者的 P0/P1 阻塞项回喂给 repair 执行者 */
  private buildReviewRepairPrompt(params: {
    repairRound: number;
    maxRepairRounds: number;
    reviewRound: number;
    maxReviewRounds: number;
    blockingFindings: string;
    originalPrompt: string;
  }): string {
    const findings =
      params.blockingFindings.trim().slice(-1500) || '(审核未给出具体阻塞项)';
    return [
      `[审核打回修复 第 ${params.repairRound}/${params.maxRepairRounds} 轮] 第 ${params.reviewRound}/${params.maxReviewRounds} 轮独立只读审核未通过，请按以下 P0/P1 阻塞项定位根因并做最小化修复。`,
      `审核阻塞项：\n${findings}`,
      `原始任务要求：\n${params.originalPrompt}`,
    ].join('\n\n');
  }

  /** 诊断分类映射到既有遥测错误分类（保持旧口径 auth/cli_option 向后兼容） */
  private diagnosisToErrorCategory(category: ErrorCategory): ErrorCategory {
    if (category === 'auth_missing') return 'auth';
    if (category === 'cli_args') return 'cli_option';
    return category;
  }

  /** 查找某节点失败后自动派生的最新续跑/重试子节点 */
  private findLatestAutoRetryChild(
    pipelineId: string,
    parentId: string,
  ): AgentRunRecord | undefined {
    const children = this.store
      .listAgents(pipelineId)
      .filter(
        (candidate) =>
          candidate.origin === 'auto_retry' &&
          (candidate.parentNodeIds ?? []).includes(parentId),
      )
      .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
    return children[children.length - 1];
  }

  /**
   * 解析节点所属任务链的真实源头（internal_boss / external_host）：
   * 沿 rootAgentId 与 parentNodeIds（visited 防环）向上回溯同链节点；
   * 链上任一节点为 internal_boss 即归属内部主 Agent，明确 external_host 则归属外部主 AI，
   * 均无法判定时回退流水线级 origin。
   */
  private resolveChainOrigin(
    pipeline: PipelineRecord,
    agent: AgentRunRecord,
  ): 'internal_boss' | 'external_host' {
    const agents = this.store.listAgents(pipeline.id);
    const byId = new Map<string, AgentRunRecord>();
    for (const item of agents) byId.set(item.id, item);
    byId.set(agent.id, agent);

    const visited = new Set<string>();
    const queue: AgentRunRecord[] = [agent];
    let sawExternalHost = false;
    while (queue.length > 0) {
      const cursor = queue.shift() as AgentRunRecord;
      if (visited.has(cursor.id)) continue;
      visited.add(cursor.id);
      if (cursor.origin === 'internal_boss') return 'internal_boss';
      if (cursor.origin === 'external_host') sawExternalHost = true;
      const nextIds: string[] = [];
      if (cursor.rootAgentId) nextIds.push(cursor.rootAgentId);
      if (Array.isArray(cursor.parentNodeIds)) nextIds.push(...cursor.parentNodeIds);
      for (const nextId of nextIds) {
        if (visited.has(nextId)) continue;
        const next = byId.get(nextId);
        if (next) queue.push(next);
      }
    }
    if (sawExternalHost) return 'external_host';
    return pipeline.origin === 'internal_boss' ? 'internal_boss' : 'external_host';
  }

  /**
   * 将失败节点结构化汇报给主 AI / 内部主 Agent，并写入 pipeline.pendingHostReport。
   * 绝不擅自切换更强模型乱烧钱，只负责把真实根因和阶段进展清晰上报决策。
   */
  private reportAgentToHost(
    agent: AgentRunRecord,
    pipeline: PipelineRecord,
    diagnosis?: FailureDiagnosis,
    reason?: string,
    targetOverride?: 'internal_boss' | 'external_host',
  ): { reportedTo: 'internal_boss' | 'external_host'; reason: string } {
    const reportedTo =
      targetOverride ?? this.resolveChainOrigin(pipeline, agent);
    const reasonText =
      reason?.trim() ||
      (diagnosis
        ? `${diagnosis.title}（${diagnosis.category}）`
        : '子 Agent 失败，需要主 AI 决策处理');
    const now = new Date().toISOString();
    agent.reportedTo = reportedTo;
    if (diagnosis) agent.failureDiagnosis = diagnosis;
    agent.updatedAt = now;
    pipeline.pendingHostReport = {
      nodeId: agent.id,
      reason: reasonText,
      ...(diagnosis ? { diagnosis } : {}),
      agentId: agent.id,
      ts: now,
    };
    pipeline.updatedAt = now;
    this.store.saveAgent(agent);
    this.store.savePipeline(pipeline);
    this.emitEvent(pipeline.id, agent.id, {
      kind: 'status_changed',
      title:
        reportedTo === 'internal_boss'
          ? '🟥 已汇报内部主 Agent 决策处理'
          : '🟥 已汇报外部主 AI 决策处理',
      text: [reasonText, diagnosis ? formatFailureDiagnosis(diagnosis) : '']
        .filter(Boolean)
        .join('\n'),
      data: {
        reportedTo,
        ...(diagnosis
          ? {
              category: diagnosis.category,
              recoverable: diagnosis.recoverable,
              suggestedAction: diagnosis.suggestedAction,
              hitStepLimit: diagnosis.hitStepLimit === true,
            }
          : {}),
      },
    });
    return { reportedTo, reason: reasonText };
  }

  /**
   * 节点级自动容错引擎（1A 自动续跑/重试 + 2 汇报主 AI）：
   * - step_limit 且有外部会话 ID：保持旧节点终态，自动派生独立 --resume 续跑节点；
   * - lock_conflict / timeout / rate_limit：短退避后派生独立重试节点；
   * - 不可自愈或重试耗尽：不擅自切强模型，写入 pendingHostReport 汇报主 AI 决策。
   */
  private async maybeAutoContinueOrReport(
    agent: AgentRunRecord,
  ): Promise<void> {
    if (agent.status !== 'failed') return;
    const diagnosis = agent.failureDiagnosis;
    if (!diagnosis) return;
    const pipeline = this.store.getPipeline(agent.pipelineId);
    if (!pipeline) return;
    if (
      pipeline.status === 'completed' ||
      pipeline.status === 'paused' ||
      pipeline.status === 'archived'
    ) {
      // 人工收口或暂停场景：保持现状，不自动派生新节点
      return;
    }
    const retryPolicy = resolveRetryPolicy(this.getConfig().retryPolicy);
    const currentAttempt = agent.attempt ?? 1;
    const maxAttempts = Math.max(
      currentAttempt,
      agent.maxAttempts ?? 1 + retryPolicy.maxAutoRetries,
    );
    const nextAttempt = currentAttempt + 1;
    const rootAgentId = agent.rootAgentId ?? agent.id;
    const canAutoRetry =
      diagnosis.recoverable &&
      currentAttempt < maxAttempts &&
      pipeline.status === 'active';

    if (canAutoRetry) {
      if (
        diagnosis.category === 'step_limit' &&
        retryPolicy.autoResumeOnStepLimit &&
        agent.sessionId
      ) {
        // 进入续跑前二次检查最新流水线状态，防止用户暂停/收口后仍被误拉起
        const latestPipeline = this.store.getPipeline(agent.pipelineId);
        if (latestPipeline?.status !== 'active') return;
        try {
          await this.spawnAgent({
            pipelineId: agent.pipelineId,
            phase: agent.phase,
            roleId: agent.roleId,
            prompt:
              '上一轮达到工具步数上限但已保存上下文，请基于当前工作区和已有进度继续完成剩余任务并汇总结果，不要重复已完成步骤。',
            skills: agent.injectedSkills.length > 0 ? agent.injectedSkills : undefined,
            reasoningEffort: agent.reasoningEffort,
            parentNodeIds: [agent.id],
            parentAgentId: agent.id,
            edgeKind: 'resume',
            edgeLabel: `步数上限 · 自动续跑 (${nextAttempt}/${maxAttempts})`,
            attempt: nextAttempt,
            maxAttempts,
            rootAgentId,
            origin: 'auto_retry',
            resumeSessionId: agent.sessionId,
          });
          return;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          this.emitEvent(pipeline.id, agent.id, {
            kind: 'error',
            title: '自动续跑节点派发失败，转为汇报主 AI',
            text: message,
          });
        }
      } else if (
        diagnosis.category === 'lock_conflict' ||
        diagnosis.category === 'timeout' ||
        diagnosis.category === 'rate_limit'
      ) {
        if (this.autoRetryBackoffMs > 0) {
          const stillActive = await new Promise<boolean>((resolve) => {
            setTimeout(() => {
              // 重试 timer 回调内二次检查最新流水线状态，用户已暂停/收口则不再自动拉起
              resolve(
                this.store.getPipeline(agent.pipelineId)?.status === 'active',
              );
            }, this.autoRetryBackoffMs);
          });
          if (!stillActive) return;
        } else if (this.store.getPipeline(agent.pipelineId)?.status !== 'active') {
          return;
        }
        // 派发前再次确认运行态与节点状态未被人工变更
        const latestAgent = this.store.getAgent(agent.id);
        if (latestAgent?.status !== 'failed') return;
        try {
          await this.spawnAgent({
            pipelineId: agent.pipelineId,
            phase: agent.phase,
            roleId: agent.roleId,
            prompt: agent.userPrompt,
            skills: agent.injectedSkills.length > 0 ? agent.injectedSkills : undefined,
            reasoningEffort: agent.reasoningEffort,
            parentNodeIds: [agent.id],
            parentAgentId: agent.id,
            edgeKind: 'retry',
            edgeLabel: `${diagnosis.title} · 自动重试 (${nextAttempt}/${maxAttempts})`,
            attempt: nextAttempt,
            maxAttempts,
            rootAgentId,
            origin: 'auto_retry',
          });
          return;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          this.emitEvent(pipeline.id, agent.id, {
            kind: 'error',
            title: '自动重试节点派发失败，转为汇报主 AI',
            text: message,
          });
        }
      }
    }

    // 不可自愈 / 重试耗尽 / 未启用自动续跑：明确汇报主 AI 决策处理（绝不擅自切强模型）
    const exhausted =
      diagnosis.recoverable && currentAttempt >= maxAttempts;
    const reason = `${diagnosis.title}（${diagnosis.category}）${
      exhausted
        ? `· 自动重试已耗尽（${currentAttempt}/${maxAttempts}）`
        : '· 不可自愈或未启用自动续跑'
    }，已汇报主 AI 决策处理`;
    const latestAgent = this.store.getAgent(agent.id) ?? agent;
    const latestPipeline = this.store.getPipeline(agent.pipelineId) ?? pipeline;
    this.reportAgentToHost(
      latestAgent,
      latestPipeline,
      diagnosis,
      reason,
    );
  }

  private launchAdapterTurn(
    agent: AgentRunRecord,
    role: RoleSpec,
    prompt: string,
    resumeSessionId: string | undefined,
  ): void {
    const adapter = this.adapters.get(agent.adapter);
    if (!adapter) return;

    const turnStartMs = Date.now();
    let firstEventRecorded = false;

    const turnHostConversationId = this.tracer.enabled
      ? this.traceHostConversationId(agent.pipelineId)
      : undefined;
    const turnSpan = this.tracer.enabled
      ? this.tracer.startSpan({
          traceId: this.traceIdFor(agent.pipelineId),
          kind: 'agent_turn',
          name: `${agent.roleLabel} · ${agent.model}`,
          pipelineId: agent.pipelineId,
          ...(turnHostConversationId ? { hostConversationId: turnHostConversationId } : {}),
          agentId: agent.id,
          adapter: agent.adapter,
          model: agent.model,
          costTier: agent.costTier,
          attributes: {
            phase: agent.phase,
            resumed: Boolean(resumeSessionId),
          },
        })
      : undefined;

    // 多轮 --resume 累加基线：本轮上报值视为轮内增量上界，写入 base + turn 避免重复或低估
    const baseline = this.requireAgent(agent.id);
    const baseIn = baseline.metrics.inputTokens;
    const baseOut = baseline.metrics.outputTokens;
    const baseSteps = baseline.metrics.steps;
    const baseCached = baseline.metrics.cachedTokens ?? 0;
    const baseCost = baseline.metrics.costUsd ?? 0;
    let turnIn = 0;
    let turnOut = 0;
    let turnSteps = 0;
    let turnCached = 0;
    let turnCost = 0;

    const handle = adapter.run(
      {
        pipelineId: agent.pipelineId,
        agentId: agent.id,
        cwd: agent.cwd,
        prompt,
        permissionMode: agent.permissionMode,
        modelConfig: {
          ...role.modelConfig,
          model: agent.model,
          reasoningEffort: agent.reasoningEffort,
        },
        resumeSessionId,
      },
      {
        onEvent: (partial) => {
          if (
            !firstEventRecorded &&
            (partial.kind === 'thinking' ||
              partial.kind === 'tool_call' ||
              partial.kind === 'assistant_msg')
          ) {
            firstEventRecorded = true;
            const eventAgent = this.store.getAgent(agent.id);
            if (eventAgent) {
              eventAgent.metrics.firstEventMs = Math.max(
                0,
                Date.now() - turnStartMs,
              );
              eventAgent.updatedAt = new Date().toISOString();
              this.store.saveAgent(eventAgent);
            }
          }
          this.emitEvent(agent.pipelineId, agent.id, partial);
        },
        onSessionId: (sid) => {
          const latest = this.requireAgent(agent.id);
          latest.sessionId = sid;
          latest.updatedAt = new Date().toISOString();
          this.store.saveAgent(latest);
        },
        onModel: (model) => {
          // v1.1.0：动态捕获真实模型原名并持久化（绝不翻译或截断）
          const captured =
            typeof model === 'string' ? model.trim() : '';
          if (!captured) return;
          const latest = this.requireAgent(agent.id);
          if (latest.actualModel === captured) return;
          latest.actualModel = captured;
          latest.updatedAt = new Date().toISOString();
          this.store.saveAgent(latest);
          this.emitEvent(agent.pipelineId, agent.id, {
            kind: 'status_changed',
            title: `捕获真实模型：${captured}`,
            data: { actualModel: captured },
          });
        },
        onMetrics: (partial) => {
          const latest = this.requireAgent(agent.id);
          if (partial.inputTokens !== undefined) {
            turnIn = Math.max(turnIn, partial.inputTokens);
            latest.metrics.inputTokens = baseIn + turnIn;
          }
          if (partial.outputTokens !== undefined) {
            turnOut = Math.max(turnOut, partial.outputTokens);
            latest.metrics.outputTokens = baseOut + turnOut;
          }
          if (partial.cachedTokens !== undefined) {
            turnCached = Math.max(turnCached, partial.cachedTokens);
            latest.metrics.cachedTokens = baseCached + turnCached;
          }
          if (partial.costUsd !== undefined) {
            turnCost = Math.max(turnCost, partial.costUsd);
            latest.metrics.costUsd = baseCost + turnCost;
          }
          if (partial.steps !== undefined) {
            turnSteps = Math.max(turnSteps, partial.steps);
            latest.metrics.steps = baseSteps + turnSteps;
          }
          if (latest.metrics.inputTokens > 0) {
            latest.metrics.cacheHitRate = Number(
              (
                (latest.metrics.cachedTokens ?? 0) / latest.metrics.inputTokens
              ).toFixed(4),
            );
          }
          latest.updatedAt = new Date().toISOString();
          this.store.saveAgent(latest);
          this.broadcastChange(agent.pipelineId);
        },
      },
    );

    if (adapter.executionMode === 'local') {
      this.activeHandles.set(agent.id, handle);
    }

    handle.promise
      .then(async (res) => {
        this.activeHandles.delete(agent.id);
        const latest = this.requireAgent(agent.id);
        if (res.sessionId) latest.sessionId = res.sessionId;
        if (res.summary) latest.summary = res.summary;
        if (res.error) latest.error = res.error;
        latest.exitCode = res.exitCode;
        latest.updatedAt = new Date().toISOString();
        latest.metrics.durationMs = Math.max(0, Date.now() - turnStartMs);
        latest.schemaVersion = latest.schemaVersion ?? TELEMETRY_SCHEMA_VERSION;

        if (res.waitingHost) {
          latest.status = 'waiting_host';
          this.store.saveAgent(latest);
          this.broadcastChange(latest.pipelineId);
          this.tracer.finishSpan(turnSpan, {
            status: 'ok',
            attributes: { waitingHost: true, exitCode: res.exitCode },
          });
          return;
        }

        const wasInterrupt = this.interruptPending.delete(agent.id);
        const explicitlyStopped =
          latest.status === 'paused' || latest.status === 'aborted';
        const pendingMessages = this.store
          .listInbox(latest.pipelineId, latest.id)
          .filter((m) => m.status === 'queued');

        if (
          !explicitlyStopped &&
          pendingMessages.length > 0 &&
          (wasInterrupt || latest.status !== 'aborted')
        ) {
          latest.status = 'running';
          this.store.saveAgent(latest);
          this.tracer.finishSpan(turnSpan, {
            status: res.exitCode === 0 ? 'ok' : 'error',
            attributes: { exitCode: res.exitCode, continued: true },
          });
          this.drainInboxAndResume(latest.id);
          return;
        }

        if (!explicitlyStopped) {
          latest.status = res.exitCode === 0 ? 'completed' : 'failed';
          latest.finishedAt = latest.updatedAt;
        }
        // 修复纯评审（steps=0）Bug：正常退出且已有总结文本或输出 Token 时至少记 1 步
        if (
          res.exitCode === 0 &&
          ((typeof latest.summary === 'string' &&
            latest.summary.trim().length > 0) ||
            latest.metrics.outputTokens > 0)
        ) {
          latest.metrics.steps = Math.max(1, latest.metrics.steps);
        }
        if (latest.metrics.inputTokens > 0) {
          latest.metrics.cacheHitRate = Number(
            (
              (latest.metrics.cachedTokens ?? 0) / latest.metrics.inputTokens
            ).toFixed(4),
          );
        }
        if (latest.status === 'failed' || latest.status === 'aborted') {
          if (latest.status === 'failed') {
            // v1.0.0：结构化失败诊断（绝不把模型正常阶段汇报正文塞成 error）
            const diagnosis =
              res.failureDiagnosis ??
              diagnoseAgentFailure({
                exitCode: res.exitCode,
                errorText: latest.error ?? res.error ?? '',
                summaryText: latest.summary,
                steps: latest.metrics.steps,
                hasSessionId: Boolean(latest.sessionId),
              });
            latest.failureDiagnosis = diagnosis;
            latest.error = `${diagnosis.title}：${diagnosis.detail}`;
            latest.errorCategory = this.diagnosisToErrorCategory(
              diagnosis.category,
            );
          } else {
            latest.errorCategory = classifyErrorCategory(
              latest.error ?? res.error,
              res.exitCode,
            );
          }
        }
        this.persistReviewVerdictIfApplicable(latest);
        this.store.saveAgent(latest);
        if (latest.status === 'failed' && !explicitlyStopped) {
          try {
            // 节点级自动续跑/重试，重试耗尽或不可自愈时汇报主 AI（绝不擅自切强模型）
            await this.maybeAutoContinueOrReport(latest);
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this.emitEvent(latest.pipelineId, latest.id, {
              kind: 'error',
              title: '节点自动续跑/汇报调度异常',
              text: message,
            });
          }
        }
        this.emitEvent(latest.pipelineId, latest.id, {
          kind: 'status_changed',
          title: `阶段结束: ${latest.status} (exit=${res.exitCode})`,
          text: res.error,
        });
        this.tracer.finishSpan(turnSpan, {
          status: explicitlyStopped
            ? 'aborted'
            : res.exitCode === 0
              ? 'ok'
              : 'error',
          attributes: {
            exitCode: res.exitCode,
            agentStatus: latest.status,
            ...(res.error ? { error: res.error.slice(0, 200) } : {}),
          },
        });
      })
      .catch((err: unknown) => {
        this.activeHandles.delete(agent.id);
        this.interruptPending.delete(agent.id);
        const message = err instanceof Error ? err.message : String(err);
        this.tracer.finishSpan(turnSpan, {
          status: 'error',
          attributes: { error: message.slice(0, 200) },
        });
        const latest = this.store.getAgent(agent.id);
        if (!latest) return;
        latest.status = 'failed';
        latest.error = `子 Agent 执行异常: ${message}`;
        latest.updatedAt = new Date().toISOString();
        latest.finishedAt = latest.updatedAt;
        latest.metrics.durationMs = Math.max(0, Date.now() - turnStartMs);
        latest.errorCategory = classifyErrorCategory(latest.error);
        latest.schemaVersion = latest.schemaVersion ?? TELEMETRY_SCHEMA_VERSION;
        this.store.saveAgent(latest);
        this.emitEvent(latest.pipelineId, latest.id, {
          kind: 'error',
          title: '子 Agent 执行异常',
          text: message,
        });
      });
  }

  private drainInboxAndResume(agentId: string, fallbackPrompt?: string): void {
    const agent = this.requireAgent(agentId);
    const cfg = this.getConfig();
    const role =
      cfg.roles.find((r) => r.id === agent.roleId) ?? cfg.roles[0];
    const queued = this.store
      .listInbox(agent.pipelineId, agent.id)
      .filter((m) => m.status === 'queued');

    const promptLines: string[] = [];
    const now = new Date().toISOString();
    for (const msg of queued) {
      const label = msg.from === 'human' ? '真人补充指令（最高优先级）' : '主 Agent 指令';
      promptLines.push(`[${label}] ${msg.content}`);
      msg.status = 'delivered';
      msg.deliveredAt = now;
      this.store.updateInbox(agent.pipelineId, msg);
    }

    const combinedPrompt =
      promptLines.length > 0
        ? `收到新指令，请立即在当前上下文中采纳并继续执行：\n\n${promptLines.join('\n\n')}`
        : (fallbackPrompt ?? '请继续执行。');

    agent.status = 'running';
    agent.updatedAt = now;
    this.store.saveAgent(agent);

    const adapter = this.adapters.get(agent.adapter);
    const supportsResume = adapter?.capabilities.resume ?? false;
    const resumeSessionId = supportsResume ? agent.sessionId : undefined;

    this.emitEvent(agent.pipelineId, agent.id, {
      kind: 'status_changed',
      title: !supportsResume
        ? '开启新一轮（适配器不支持无损续跑）'
        : resumeSessionId
          ? `无损续跑 (session=${resumeSessionId.slice(0, 18)})`
          : '开启后续轮次',
    });

    this.launchAdapterTurn(agent, role, combinedPrompt, resumeSessionId);
  }

  private emitEvent(
    pipelineId: string,
    agentId: string,
    partial: Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>,
  ): AgentEvent {
    const ev = this.store.appendEvent({
      ...partial,
      pipelineId,
      agentId,
      ts: new Date().toISOString(),
    });
    this.events.emit('event', ev);
    this.broadcastChange(pipelineId);
    return ev;
  }

  private broadcastChange(pipelineId?: string): void {
    this.events.emit('change', { pipelineId, ts: Date.now() });
  }

  /** v2.1.0：公开广播一次轻量变更事件（供 MCP workbench_open 静默推送切换，在线看板即时刷新，不重复弹窗） */
  notifyWorkbenchChange(pipelineId?: string): void {
    this.broadcastChange(pipelineId);
  }

  private requirePipeline(id: string): PipelineRecord {
    const p = this.store.getPipeline(id);
    if (!p) throw new Error(`未找到流水线: ${id}`);
    return p;
  }

  /** P0-2 严格会话归属校验：跨会话访问/操作流水线一律拒绝 */
  private assertPipelineAccess(
    pipeline: PipelineRecord,
    conversationId?: string,
  ): void {
    if (!conversationId || !pipeline.hostConversationId) return;
    if (pipeline.hostConversationId !== conversationId) {
      throw new Error(
        `越权访问：流水线不属于当前会话（pipelineId=${pipeline.id}, conversationId=${conversationId}）`,
      );
    }
  }

  /**
   * v2.0.0：按固定优先级挑选本机实际已安装且可用的外部 CLI 适配器：
   * reasonix → dsh → codex → claude → gemini → opencode → pi。
   * 对未注册但已安装的常见 CLI（claude/gemini/opencode/pi）自动套用内置零配置配方并热注册。
   */
  private pickFallbackAdapter(
    failedAdapterId: string,
    statuses: AdapterProbeStatus[],
  ): { adapter: WorkerAdapter; status: AdapterProbeStatus } | undefined {
    const byId = new Map(statuses.map((item) => [item.id, item]));
    for (const candidateId of LOCAL_CLI_FALLBACK_PRIORITY) {
      if (candidateId === failedAdapterId) continue;
      const status = byId.get(candidateId);
      if (!status?.available) continue;
      const registered = this.adapters.get(candidateId);
      if (
        registered &&
        registered.executionMode === 'local' &&
        registered.id !== 'openai-compat'
      ) {
        return { adapter: registered, status };
      }
      const recipe = getBuiltinCliRecipe(candidateId);
      const resolvedPath = status.resolvedPath?.trim();
      if (recipe && resolvedPath) {
        const fallbackAdapter = new CustomCliAdapter({
          id: recipe.id,
          displayName: recipe.displayName,
          command: resolvedPath,
          argsTemplate: [...recipe.argsTemplate],
          ...(recipe.resumeArgsTemplate
            ? { resumeArgsTemplate: [...recipe.resumeArgsTemplate] }
            : {}),
          parser: recipe.parser,
        });
        this.adapters.register(fallbackAdapter);
        return { adapter: fallbackAdapter, status };
      }
    }
    return undefined;
  }

  /** v2.0.0：回退到不同 CLI 时选用该 CLI 的通用默认模型，避免把原引擎模型名误传给不兼容 CLI */
  private defaultModelForFallbackAdapter(
    adapterId: string,
    fallbackModel: string | undefined,
  ): string {
    switch (adapterId) {
      case 'codex':
        return 'default';
      case 'reasonix':
        return 'deepseek-flash';
      case 'dsh':
        return 'deepseek-chat';
      default:
        return (fallbackModel ?? '').trim() || 'default';
    }
  }

  /** v2.0.0：本机没有任何可用外部 CLI 时输出清晰友好的安装指引错误 */
  private buildNoLocalCliError(
    role: RoleSpec,
    failedAdapterId: string,
    reason?: string,
  ): string {
    const hints = LOCAL_CLI_FALLBACK_PRIORITY.map((id) => {
      const info = getCliInstallInfo(id);
      return `- ${id}: ${info?.installHint ?? '请按官方文档安装并确保在 PATH 中'}`;
    }).join('\n');
    return (
      `无法派发子 Agent（角色 ${role.id}）：其适配器 "${failedAdapterId}" 在本机未安装或不可用` +
      `${reason ? `（${reason}）` : ''}，且未检测到任何可用的外部 CLI。\n` +
      `请先安装任一外部 CLI 后重试：\n${hints}\n` +
      '安装完成后请运行 `npx agent-sidecar doctor` 检查本机 CLI 与适配器状态。'
    );
  }

  private requireAgent(id: string): AgentRunRecord {
    const a = this.store.getAgent(id);
    if (!a) throw new Error(`未找到子 Agent: ${id}`);
    return a;
  }
}

export function createDefaultAdapterRegistry(): AdapterRegistry {
  const reg = new AdapterRegistry();
  reg.register(new ReasonixAdapter());
  reg.register(new CodexAdapter());
  reg.register(new DshAdapter());
  reg.register(new HostDelegatedAdapter());
  reg.register(new OpenAICompatAdapter());
  return reg;
}
