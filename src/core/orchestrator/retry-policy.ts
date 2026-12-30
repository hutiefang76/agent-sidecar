import type {
  AgentEvent,
  AgentRunRecord,
  ErrorCategory,
  FailureDiagnosis,
  GateCheckResult,
  PipelineRecord,
  RetryPolicyConfig,
} from '../../shared/types.js';
import { diagnoseAgentFailure, formatFailureDiagnosis } from '../failure-diagnosis.js';

/* ------------------ 失败重试 / 续跑策略 / 审核结论纯函数与助手 ------------------ */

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
export function normalizeAutonomousGates(input: {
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

/** 达到工具步数上限后以 --resume 续跑的标准提示词 */
export const STEP_LIMIT_RESUME_PROMPT =
  '上一轮达到工具步数上限但已保存上下文，请基于当前工作区和已有进度继续完成剩余任务并汇总结果，不要重复已完成步骤。';

/** 从 Agent 记录构造失败诊断（复用既有失败诊断纯函数） */
export function diagnoseAgentRecord(agent: AgentRunRecord): FailureDiagnosis {
  return diagnoseAgentFailure({
    exitCode: agent.exitCode,
    errorText: agent.error ?? '',
    summaryText: agent.summary,
    steps: agent.metrics.steps,
    hasSessionId: Boolean(agent.sessionId),
  });
}

const FRESH_SESSION_UNSAFE_CATEGORIES = new Set<string>([
  'cli_args',
  'invalid_args',
  'command_not_found',
  'killed',
  'lock_conflict',
  'session_lock',
]);

/**
 * v2.2.2：判断重试/续跑时是否应放弃旧 sessionId、新开干净子 Agent：
 * - 本轮失败节点本身就是通过 --resume 续跑却依然失败 → 不再死磕旧会话；
 * - 根因属于不适合复用旧会话的类别（参数错误/命令未找到/被终止/会话锁）→ 新开干净实例。
 */
export function shouldUseFreshSession(
  agent: AgentRunRecord,
  diagnosis: FailureDiagnosis,
): boolean {
  if (agent.edgeKind === 'resume') return true;
  return FRESH_SESSION_UNSAFE_CATEGORIES.has(String(diagnosis.category));
}

/** 可自动短退避重试的瞬时/可重启类根因 */
const AUTO_RETRY_TRANSIENT_CATEGORIES = new Set<string>([
  'lock_conflict',
  'timeout',
  'rate_limit',
  'network',
  'killed',
  'cli_args',
  'invalid_args',
  'command_not_found',
]);

export type RetryDecision =
  | {
      kind: 'resume_step_limit';
      currentAttempt: number;
      maxAttempts: number;
      nextAttempt: number;
      rootAgentId: string;
      prompt: string;
      edgeLabel: string;
    }
  | {
      kind: 'fresh_step_limit';
      currentAttempt: number;
      maxAttempts: number;
      nextAttempt: number;
      rootAgentId: string;
      edgeLabel: string;
    }
  | {
      kind: 'auto_retry';
      currentAttempt: number;
      maxAttempts: number;
      nextAttempt: number;
      rootAgentId: string;
      transientResume: boolean;
      resumedFailedAgain: boolean;
      edgeKind: 'resume' | 'retry';
      edgeLabel: string;
    }
  | {
      kind: 'report';
      currentAttempt: number;
      maxAttempts: number;
      exhausted: boolean;
      reason: string;
    };

/** 构造重试耗尽/不可自愈的汇报原因文案 */
export function buildRetryReportReason(params: {
  diagnosis: FailureDiagnosis;
  currentAttempt: number;
  maxAttempts: number;
}): { exhausted: boolean; reason: string } {
  const exhausted =
    params.diagnosis.recoverable && params.currentAttempt >= params.maxAttempts;
  const reason = `${params.diagnosis.title}（${params.diagnosis.category}）${
    exhausted
      ? `· 自动重试已耗尽（${params.currentAttempt}/${params.maxAttempts}）`
      : '· 不可自愈或未启用自动续跑'
  }，已汇报主 AI 决策处理`;
  return { exhausted, reason };
}

/**
 * 节点级自动重试/续跑决策（纯函数，不产生副作用）：
 * - step_limit 且有旧会话且可续跑 → resume_step_limit；
 * - step_limit 且旧会话不可复用 → fresh_step_limit（放弃旧 sessionId）；
 * - 瞬时/可重启根因 → auto_retry（rate_limit/network 且旧会话可复用时 --resume，否则新开）；
 * - 其余 → report（汇报主 AI 决策）。
 */
export function resolveRetryDecision(params: {
  agent: AgentRunRecord;
  diagnosis: FailureDiagnosis;
  pipelineStatus: PipelineRecord['status'];
  retryPolicy: RetryPolicyConfig;
}): RetryDecision {
  const { agent, diagnosis, pipelineStatus, retryPolicy } = params;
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
    pipelineStatus === 'active';

  if (canAutoRetry) {
    const preferFreshSession = shouldUseFreshSession(agent, diagnosis);
    if (
      diagnosis.category === 'step_limit' &&
      !preferFreshSession &&
      retryPolicy.autoResumeOnStepLimit &&
      agent.sessionId
    ) {
      return {
        kind: 'resume_step_limit',
        currentAttempt,
        maxAttempts,
        nextAttempt,
        rootAgentId,
        prompt: STEP_LIMIT_RESUME_PROMPT,
        edgeLabel: `步数上限 · 自动续跑 (${nextAttempt}/${maxAttempts})`,
      };
    }
    if (
      diagnosis.category === 'step_limit' &&
      preferFreshSession &&
      retryPolicy.autoResumeOnStepLimit
    ) {
      return {
        kind: 'fresh_step_limit',
        currentAttempt,
        maxAttempts,
        nextAttempt,
        rootAgentId,
        edgeLabel: `${diagnosis.title} · 新开干净实例重试 (${nextAttempt}/${maxAttempts})`,
      };
    }
    if (AUTO_RETRY_TRANSIENT_CATEGORIES.has(diagnosis.category)) {
      const transientResume =
        !preferFreshSession &&
        (diagnosis.category === 'rate_limit' || diagnosis.category === 'network') &&
        Boolean(agent.sessionId);
      const resumedFailedAgain = agent.edgeKind === 'resume';
      return {
        kind: 'auto_retry',
        currentAttempt,
        maxAttempts,
        nextAttempt,
        rootAgentId,
        transientResume,
        resumedFailedAgain,
        edgeKind: transientResume ? 'resume' : 'retry',
        edgeLabel: resumedFailedAgain
          ? `${diagnosis.title} · 新开干净实例重试 (${nextAttempt}/${maxAttempts})`
          : `${diagnosis.title} · 自动重试 (${nextAttempt}/${maxAttempts})`,
      };
    }
  }

  const report = buildRetryReportReason({ diagnosis, currentAttempt, maxAttempts });
  return {
    kind: 'report',
    currentAttempt,
    maxAttempts,
    exhausted: report.exhausted,
    reason: report.reason,
  };
}

/** 续跑再失败/放弃旧会话时的事件说明文案 */
export function buildFreshSessionRetryNotice(
  diagnosis: FailureDiagnosis,
  nextAttempt: number,
  maxAttempts: number,
): string {
  return `上一轮通过 --resume 续跑后仍失败（${diagnosis.title}），已清空旧 sessionId，新开全新子 Agent 继续任务（第 ${nextAttempt}/${maxAttempts} 轮）。`;
}

/** 查找某节点失败后自动派生的最新续跑/重试子节点 */
export function findLatestAutoRetryChild(
  agents: AgentRunRecord[],
  parentId: string,
): AgentRunRecord | undefined {
  const children = agents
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
export function resolveChainOrigin(
  pipeline: PipelineRecord,
  agent: AgentRunRecord,
  agents: AgentRunRecord[],
): 'internal_boss' | 'external_host' {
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

/** 诊断分类映射到既有遥测错误分类（保持旧口径 auth/cli_option 向后兼容） */
export function diagnosisToErrorCategory(category: ErrorCategory): ErrorCategory {
  if (category === 'auth_missing') return 'auth';
  if (category === 'cli_args') return 'cli_option';
  if (category === 'invalid_args' || category === 'command_not_found') {
    return 'cli_option';
  }
  return category;
}

/** 解析汇报原因：显式原因优先，其次诊断标题与分类，兜底通用文案 */
export function resolveHostReportReason(
  diagnosis?: FailureDiagnosis,
  reason?: string,
): string {
  return (
    reason?.trim() ||
    (diagnosis
      ? `${diagnosis.title}（${diagnosis.category}）`
      : '子 Agent 失败，需要主 AI 决策处理')
  );
}

/** 构造 pipeline.pendingHostReport 结构化汇报记录 */
export function buildPendingHostReport(params: {
  agentId: string;
  reasonText: string;
  diagnosis?: FailureDiagnosis;
  nowIso: string;
}): NonNullable<PipelineRecord['pendingHostReport']> {
  return {
    nodeId: params.agentId,
    reason: params.reasonText,
    ...(params.diagnosis ? { diagnosis: params.diagnosis } : {}),
    agentId: params.agentId,
    ts: params.nowIso,
  };
}

/** 构造「已汇报内部主 Agent / 外部主 AI」状态事件（纯消息组装） */
export function buildHostReportEvent(params: {
  reportedTo: 'internal_boss' | 'external_host';
  reasonText: string;
  diagnosis?: FailureDiagnosis;
}): Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'> {
  const data: Record<string, unknown> = {
    reportedTo: params.reportedTo,
    ...(params.diagnosis
      ? {
          category: params.diagnosis.category,
          recoverable: params.diagnosis.recoverable,
          suggestedAction: params.diagnosis.suggestedAction,
          hitStepLimit: params.diagnosis.hitStepLimit === true,
        }
      : {}),
  };
  return {
    kind: 'status_changed',
    title:
      params.reportedTo === 'internal_boss'
        ? '🟥 已汇报内部主 Agent 决策处理'
        : '🟥 已汇报外部主 AI 决策处理',
    text: [
      params.reasonText,
      params.diagnosis ? formatFailureDiagnosis(params.diagnosis) : '',
    ]
      .filter(Boolean)
      .join('\n'),
    data,
  };
}

/** 构造手动 report_host 返回的汇报正文 */
export function buildHostFailureReportText(params: {
  pipeline: PipelineRecord;
  agent: AgentRunRecord;
  diagnosis: FailureDiagnosis;
  currentAttempt: number;
  maxAttempts: number;
  reportedTo: 'internal_boss' | 'external_host';
}): string {
  const { pipeline, agent, diagnosis } = params;
  return [
    `## 需要主 AI 决策处理：子 Agent ${agent.id} 失败`,
    `- 流水线：${pipeline.id} | 阶段：${agent.phase} | 角色：${agent.roleLabel} (${agent.model})`,
    `- 尝试轮次：第 ${params.currentAttempt}/${params.maxAttempts} 轮 | 来源：${agent.origin ?? 'unknown'}`,
    formatFailureDiagnosis(diagnosis),
    `- 已汇报对象：${params.reportedTo === 'internal_boss' ? '内部主 Agent' : '外部主 AI'}`,
    agent.summary
      ? `- 阶段进展摘要（非报错）：${agent.summary.slice(0, 300)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 门禁日志展示名：未配置门禁时返回「未配置门禁」 */
export function describeGatesForLog(
  gates: Array<{ name: string; command: string }>,
): string {
  return gates.length === 0
    ? '未配置门禁'
    : gates.map((gate) => gate.name).join(' + ');
}

/** 门禁命令串接（修复提示词用） */
export function describeGateCommands(
  gates: Array<{ name: string; command: string }>,
): string {
  return gates.length === 0
    ? '（无）'
    : gates.map((gate) => gate.command).join(' && ');
}

/** 构造门禁失败后的自动修复提示词 */
export function buildRepairPrompt(params: {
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

/** 构造自动只读审核子 Agent 的提示词（强制输出 VERDICT: PASS / REJECT 与 P0/P1 清单） */
export function buildReviewPrompt(params: {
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
export function buildReviewRepairPrompt(params: {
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

/** 汇总自治闭环门禁执行结果（通过/失败文案与 DAG 门禁节点 ID） */
export function summarizeAutonomousGateResults(results: GateCheckResult[]): {
  passed: boolean;
  failureTail: string;
  passedSummary: string;
  passedGateNodeIds: string[];
  failedGateNodeIds: string[];
} {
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
