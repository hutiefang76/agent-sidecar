import type {
  AgentRunRecord,
  EvalCheckItem,
  GateCheckResult,
  GateKind,
  PipelineEvalReport,
  PipelineRecord,
  RatioBreakdown,
  RatioProfile,
  SessionMonitorEntry,
  TraceSpan,
} from '../shared/types.js';
import { inferGateKind } from '../shared/types.js';
import { computeRatioBreakdown } from './routing.js';

/** 子 Agent 卡顿判定阈值：running 且超过 10 分钟无更新 */
export const STALL_THRESHOLD_MS = 10 * 60_000;
/** 超大 Token 浪费阈值：单子 Agent 超过 2M tok 且失败 */
export const LARGE_AGENT_TOKEN_THRESHOLD = 2_000_000;

export interface EvalContext {
  pipeline: PipelineRecord;
  agents: AgentRunRecord[];
  profile?: RatioProfile;
  /** 已算好的拼好饭占比；缺省时内部按 profile/agents 兜底计算 */
  ratio?: RatioBreakdown;
  spans: TraceSpan[];
  /** 便于测试注入的当前时间戳（毫秒） */
  nowMs?: number;
}

/** 0-Token 测评规则接口（开闭原则：新增检查项只需实现并 register，不改核心类） */
export interface EvalRule {
  readonly id: string;
  readonly label: string;
  evaluate(ctx: EvalContext): EvalCheckItem;
}

const FALLBACK_PROFILE: RatioProfile = {
  id: 'ratio-eval-fallback',
  name: '测评兜底档位',
  description: '仅用于缺少档位时的测评占比兜底计算',
  targetStrongRatio: 0.2,
  phaseRoles: {
    plan: 'manager-host',
    implement: 'executor-deepseek',
    repair: 'executor-deepseek',
    test: 'executor-deepseek',
    review: 'reviewer-deepseek',
  },
  escalation: { maxFailuresBeforeEscalate: 2, escalateTo: 'primary-host' },
};

function clampScore(score: number, maxScore: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(maxScore, Math.round(score)));
}

function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatDuration(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function agentTokens(agent: AgentRunRecord): number {
  return agent.metrics.inputTokens + agent.metrics.outputTokens;
}

function isStale(updatedAt: string, nowMs: number): boolean {
  const ts = Date.parse(updatedAt);
  return Number.isFinite(ts) && nowMs - ts > STALL_THRESHOLD_MS;
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/** 相同 spanId 取最新一条（listTraceSpans 已合并，这里再做一次防御以兼容任意调用方） */
function dedupeSpans(spans: TraceSpan[]): TraceSpan[] {
  const merged = new Map<string, TraceSpan>();
  for (const span of spans) {
    if (!span || typeof span.spanId !== 'string') continue;
    merged.set(span.spanId, span);
  }
  return Array.from(merged.values()).sort((a, b) =>
    a.startedAt.localeCompare(b.startedAt),
  );
}

function resolveRatio(ctx: EvalContext): RatioBreakdown {
  if (ctx.ratio) return ctx.ratio;
  return computeRatioBreakdown(
    ctx.pipeline,
    ctx.agents,
    ctx.profile ?? FALLBACK_PROFILE,
  );
}

function findSlowestSpan(
  spans: TraceSpan[],
): TraceSpan | undefined {
  let slowest: TraceSpan | undefined;
  for (const span of spans) {
    const d = span.durationMs ?? 0;
    if (!slowest || d > (slowest.durationMs ?? 0)) slowest = span;
  }
  return slowest;
}

/* ------------------ 内置 6 条 0-Token 规则（每条 20 分，合计 120 分，overallScore 归一化为 0-100 百分制） ------------------ */

/** 1) AgentSidecar 省流达成度：实测强模型占比 vs 目标占比 */
const ratioAdherenceRule: EvalRule = {
  id: 'ratio-adherence',
  label: 'AgentSidecar 省流达成度',
  evaluate(ctx: EvalContext): EvalCheckItem {
    const maxScore = 20;
    const ratio = resolveRatio(ctx);
    const target = ratio.targetStrongRatio;
    const actual = ratio.actualStrongRatio;
    const excess = actual - target;
    const tolerance = 0.02;

    if (excess <= tolerance) {
      return {
        ruleId: 'ratio-adherence',
        label: 'AgentSidecar 省流达成度',
        score: maxScore,
        maxScore,
        severity: 'ok',
        detail: `强模型占比实测 ${pct(actual)}，目标 ${pct(target)}，省流达标`,
      };
    }

    const penalty = Math.min(
      maxScore,
      Math.round(((excess - tolerance) / 0.18) * maxScore),
    );
    const score = clampScore(maxScore - penalty, maxScore);
    return {
      ruleId: 'ratio-adherence',
      label: 'AgentSidecar 省流达成度',
      score,
      maxScore,
      severity: score <= 10 ? 'fail' : 'warn',
      detail: `强模型占比超标：实测 ${pct(actual)} > 目标 ${pct(target)}（超 ${Math.round(excess * 100)} 个百分点）`,
      suggestion:
        '将实现/修复阶段继续下沉低成本角色，或调低思考深度与 maxSteps；必要时切换更低占比档位，并核对主 Agent Token 上报是否准确。',
    };
  },
};

/** 2) 门禁通过率：基于 0-Token 确定性门禁结果计算 */
const gatePassRateRule: EvalRule = {
  id: 'gate-pass-rate',
  label: '门禁通过率',
  evaluate(ctx: EvalContext): EvalCheckItem {
    const maxScore = 20;
    const gates = ctx.pipeline.gates ?? [];
    if (gates.length === 0) {
      return {
        ruleId: 'gate-pass-rate',
        label: '门禁通过率',
        score: 16,
        maxScore,
        severity: 'warn',
        detail: '尚未执行任何 0-Token 门禁，缺少确定性质量护栏',
        suggestion:
          '建议在关键阶段后加入编译/单测 0-Token 门禁（如 npm run typecheck && npm test）。',
      };
    }
    const passed = gates.filter((g) => g.passed).length;
    const rate = passed / gates.length;
    const failedNames = Array.from(
      new Set(gates.filter((g) => !g.passed).map((g) => g.name)),
    );
    return {
      ruleId: 'gate-pass-rate',
      label: '门禁通过率',
      score: clampScore(rate * maxScore, maxScore),
      maxScore,
      severity: rate >= 1 ? 'ok' : rate >= 0.5 ? 'warn' : 'fail',
      detail: `门禁通过率 ${pct(rate)}（${passed}/${gates.length}）${
        failedNames.length > 0 ? `，失败项：${failedNames.join('、')}` : ''
      }`,
      ...(rate < 1
        ? { suggestion: '查看失败门禁日志并优先修复根因，避免同类失败重复消耗 Token。' }
        : {}),
    };
  },
};

/** 3) 子 Agent 可靠性：统计失败/中止占比 */
const agentReliabilityRule: EvalRule = {
  id: 'agent-reliability',
  label: '子 Agent 可靠性',
  evaluate(ctx: EvalContext): EvalCheckItem {
    const maxScore = 20;
    const total = ctx.agents.length;
    if (total === 0) {
      return {
        ruleId: 'agent-reliability',
        label: '子 Agent 可靠性',
        score: maxScore,
        maxScore,
        severity: 'ok',
        detail: '尚未派发子 Agent',
      };
    }
    const bad = ctx.agents.filter(
      (a) => a.status === 'failed' || a.status === 'aborted',
    );
    const rate = (total - bad.length) / total;
    return {
      ruleId: 'agent-reliability',
      label: '子 Agent 可靠性',
      score: clampScore(rate * maxScore, maxScore),
      maxScore,
      severity: bad.length === 0 ? 'ok' : rate >= 0.5 ? 'warn' : 'fail',
      detail: `子 Agent 可靠性 ${pct(rate)}（成功 ${total - bad.length}/${total}，失败或中止 ${bad.length}）`,
      ...(bad.length > 0
        ? {
            suggestion:
              '查看失败子 Agent 事件流定位根因；连续失败时缩小任务粒度或切换备份角色。',
          }
        : {}),
    };
  },
};

/** 4) 耗时与卡顿检查：卡顿子 Agent 与最慢 Span */
const latencyHotspotRule: EvalRule = {
  id: 'latency-hotspot',
  label: '耗时与卡顿检查',
  evaluate(ctx: EvalContext): EvalCheckItem {
    const maxScore = 20;
    const nowMs = ctx.nowMs ?? Date.now();
    const spans = dedupeSpans(ctx.spans);
    const stalled = ctx.agents.filter(
      (a) => a.status === 'running' && isStale(a.updatedAt, nowMs),
    );
    const slowest = findSlowestSpan(spans);

    let score = maxScore;
    let severity: EvalCheckItem['severity'] = 'ok';
    let detail: string;
    let suggestion: string | undefined;

    if (stalled.length > 0) {
      score -= Math.min(12, stalled.length * 6);
      severity = 'fail';
      detail = `发现 ${stalled.length} 个卡顿子 Agent（running 且超过 10 分钟无更新）`;
      suggestion =
        '检查卡顿子 Agent 的进程与事件流，必要时中止并带 sessionId 续跑或切换角色。';
    } else if (
      slowest &&
      slowest.durationMs !== undefined &&
      slowest.durationMs > 5 * 60_000
    ) {
      score -= 4;
      severity = 'warn';
      detail = `最慢 Span 为 [${slowest.kind}] ${slowest.name}（${formatDuration(slowest.durationMs)}），超过 5 分钟`;
      suggestion = '耗时集中在单个 Span，可缩小任务边界或调低 maxSteps / 思考深度。';
    } else {
      detail =
        slowest && slowest.durationMs !== undefined
          ? `无卡顿子 Agent；最慢 Span 为 [${slowest.kind}] ${slowest.name}（${formatDuration(slowest.durationMs)}）`
          : '无卡顿子 Agent；暂无链路 Span 数据';
    }

    return {
      ruleId: 'latency-hotspot',
      label: '耗时与卡顿检查',
      score: clampScore(score, maxScore),
      maxScore,
      severity,
      detail,
      ...(suggestion ? { suggestion } : {}),
    };
  },
};

/** 5) Token 效率：检测超大 Token 且失败的浪费点 */
const tokenEfficiencyRule: EvalRule = {
  id: 'token-efficiency',
  label: 'Token 效率',
  evaluate(ctx: EvalContext): EvalCheckItem {
    const maxScore = 20;
    const expensive = ctx.agents.filter(
      (a) => agentTokens(a) > LARGE_AGENT_TOKEN_THRESHOLD && a.status === 'failed',
    );
    if (expensive.length > 0) {
      const wasted = expensive.reduce((sum, a) => sum + agentTokens(a), 0);
      const score = clampScore(maxScore - Math.min(maxScore, expensive.length * 8), maxScore);
      return {
        ruleId: 'token-efficiency',
        label: 'Token 效率',
        score,
        maxScore,
        severity: 'fail',
        detail: `检测到 ${expensive.length} 个超大 Token 且失败的子 Agent（单次 > ${formatTokens(LARGE_AGENT_TOKEN_THRESHOLD)} tok），浪费约 ${formatTokens(wasted)} tok`,
        suggestion:
          '将大任务拆小为有界子任务，并调低 maxSteps / 思考深度，避免超长上下文失败后重跑浪费 Token。',
      };
    }
    const maxPerAgent = ctx.agents.reduce(
      (max, a) => Math.max(max, agentTokens(a)),
      0,
    );
    return {
      ruleId: 'token-efficiency',
      label: 'Token 效率',
      score: maxScore,
      maxScore,
      severity: 'ok',
      detail: `无明显 Token 浪费（最大单 Agent 消耗 ${formatTokens(maxPerAgent)} tok）`,
    };
  },
};

/** v2.2.0：是否存在实质代码改动（用于防「伪门禁」判定；纯只读/审计流水线不误报） */
export function hasSubstantiveCodeChange(agents: AgentRunRecord[]): boolean {
  for (const agent of agents ?? []) {
    const touched = (agent as AgentRunRecord & { filesTouched?: unknown })
      .filesTouched;
    if (Array.isArray(touched) && touched.length > 0) return true;
    if (
      agent.status === 'completed' &&
      (agent.phase === 'implement' || agent.phase === 'repair')
    ) {
      return true;
    }
  }
  return false;
}

/** v2.2.0：解析单条门禁分层（显式 kind 优先，否则按名称与命令推断） */
export function resolveGateKind(
  gate: Pick<GateCheckResult, 'name' | 'command' | 'kind'>,
): GateKind {
  return inferGateKind(gate.name ?? '', gate.command ?? '', gate.kind);
}

/** 6) 防「伪门禁」：有实质代码改动时，仅通过 build/check 不足以宣称完成 */
const gateVerificationDepthRule: EvalRule = {
  id: 'gate_verification_depth',
  label: '真门禁覆盖',
  evaluate(ctx: EvalContext): EvalCheckItem {
    const maxScore = 20;
    if (!hasSubstantiveCodeChange(ctx.agents ?? [])) {
      return {
        ruleId: 'gate_verification_depth',
        label: '真门禁覆盖',
        score: maxScore,
        maxScore,
        severity: 'ok',
        detail: '未检测到实质代码改动（只读/审计类流水线），无需历史回归或功能验收',
      };
    }
    const gates = ctx.pipeline.gates ?? [];
    const penalty = 15;
    // v2.2.1：区分「有代码改动但 0 门禁」与「仅通过 build/check」两类伪门禁形态，告警文案精准对应
    if (gates.length === 0) {
      return {
        ruleId: 'gate_verification_depth',
        label: '真门禁覆盖',
        score: clampScore(maxScore - penalty, maxScore),
        maxScore,
        severity: 'warn',
        detail: '存在代码改动但尚未执行任何验证门禁（请补充历史回归或功能验收）',
        suggestion:
          '请补充运行历史回归单测（kind=regression）或功能/实机验收（kind=functional）',
      };
    }
    const passedGates = gates.filter((g) => g.passed);
    // v2.3.0：区分「门禁全部失败（未通过任何验证门禁）」与「仅通过 build/check」
    if (passedGates.length === 0) {
      return {
        ruleId: 'gate_verification_depth',
        label: '真门禁覆盖',
        score: clampScore(maxScore - penalty, maxScore),
        maxScore,
        severity: 'warn',
        detail: `已执行 ${gates.length} 条门禁但全部失败（未通过任何验证门禁）`,
        suggestion:
          '请先修复失败门禁，并补充运行历史回归单测（kind=regression）或功能/实机验收（kind=functional）',
      };
    }
    const passedKinds = new Set<GateKind>(
      passedGates.map((g) => resolveGateKind(g)),
    );
    if (passedKinds.has('regression') || passedKinds.has('functional')) {
      return {
        ruleId: 'gate_verification_depth',
        label: '真门禁覆盖',
        score: maxScore,
        maxScore,
        severity: 'ok',
        detail: `已通过历史回归/功能验收门禁（通过分层：${Array.from(passedKinds).join('、')}）`,
      };
    }
    return {
      ruleId: 'gate_verification_depth',
      label: '真门禁覆盖',
      score: clampScore(maxScore - penalty, maxScore),
      maxScore,
      severity: 'warn',
      detail:
        '仅通过构建/基础检查，尚未执行历史回归或功能验收（禁止仅凭 build 宣称完成）',
      suggestion:
        '请补充运行历史回归单测（kind=regression）或功能/实机验收（kind=functional）',
    };
  },
};

/** 默认内置规则集（6 条 × 20 分 = 120 分，overallScore 归一化为 0-100 百分制） */
export const DEFAULT_EVAL_RULES: EvalRule[] = [
  ratioAdherenceRule,
  gatePassRateRule,
  agentReliabilityRule,
  latencyHotspotRule,
  tokenEfficiencyRule,
  gateVerificationDepthRule,
];

/**
 * 0-Token 流水线测评器（规则引擎，纯计算零 Token）：
 * - 支持 register 动态扩展规则（开闭原则）；
 * - overallScore 为 0-100 归一化百分制，grade 阈值：>=85 A, >=70 B, >=55 C, else D。
 */
export class PipelineEvaluator {
  private readonly rules = new Map<string, EvalRule>();

  constructor(rules: EvalRule[] = DEFAULT_EVAL_RULES) {
    for (const rule of rules) this.register(rule);
  }

  register(rule: EvalRule): this {
    this.rules.set(rule.id, rule);
    return this;
  }

  listRules(): EvalRule[] {
    return Array.from(this.rules.values());
  }

  evaluate(ctx: EvalContext): PipelineEvalReport {
    const spans = dedupeSpans(ctx.spans);
    const ratio = resolveRatio(ctx);
    const enriched: EvalContext = { ...ctx, ratio, spans };

    const checks: EvalCheckItem[] = [];
    for (const rule of this.rules.values()) {
      try {
        const raw = rule.evaluate(enriched);
        checks.push({
          ruleId: raw.ruleId || rule.id,
          label: raw.label || rule.label,
          maxScore: raw.maxScore,
          score: clampScore(raw.score, raw.maxScore),
          severity: raw.severity,
          detail: raw.detail,
          ...(raw.suggestion ? { suggestion: raw.suggestion } : {}),
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        checks.push({
          ruleId: rule.id,
          label: rule.label,
          score: 0,
          maxScore: 20,
          severity: 'warn',
          detail: `规则执行异常：${message}`,
        });
      }
    }

    const totalMax = checks.reduce((sum, c) => sum + c.maxScore, 0);
    const totalScore = checks.reduce((sum, c) => sum + c.score, 0);
    const overallScore =
      totalMax > 0 ? Math.round((totalScore / totalMax) * 100) : 0;
    const grade: PipelineEvalReport['grade'] =
      overallScore >= 85
        ? 'A'
        : overallScore >= 70
          ? 'B'
          : overallScore >= 55
            ? 'C'
            : 'D';

    const alerts = checks
      .filter((c) => c.severity !== 'ok')
      .map((c) => `[${c.label}] ${c.detail}`);
    const suggestions: string[] = [];
    for (const c of checks) {
      if (c.suggestion && !suggestions.includes(c.suggestion)) {
        suggestions.push(c.suggestion);
      }
    }

    const slowest = findSlowestSpan(spans);
    const totalDurationMs = spans.reduce(
      (sum, s) => sum + (typeof s.durationMs === 'number' ? s.durationMs : 0),
      0,
    );
    const escalationCount = spans.filter((s) => s.kind === 'escalation').length;
    const gates = ctx.pipeline.gates ?? [];
    const gatePassRate =
      gates.length > 0
        ? Number((gates.filter((g) => g.passed).length / gates.length).toFixed(4))
        : undefined;

    return {
      pipelineId: ctx.pipeline.id,
      title: ctx.pipeline.title,
      ...(ctx.pipeline.hostConversationId
        ? { hostConversationId: ctx.pipeline.hostConversationId }
        : {}),
      evaluatedAt: new Date().toISOString(),
      overallScore,
      grade,
      checks,
      alerts,
      suggestions,
      traceSummary: {
        spanCount: spans.length,
        totalDurationMs,
        ...(slowest && slowest.durationMs !== undefined
          ? {
              slowestSpan: {
                name: slowest.name,
                durationMs: slowest.durationMs,
                kind: slowest.kind,
              },
            }
          : {}),
        escalationCount,
        ...(gatePassRate !== undefined ? { gatePassRate } : {}),
      },
    };
  }
}

/** 高压缩比 Markdown 测评报告（适合主 AI 直接阅读，严控 Token） */
export function formatEvalReportMarkdown(
  report: PipelineEvalReport,
  spans: TraceSpan[],
): string {
  const lines: string[] = [];
  lines.push(
    `### 0-Token 自动测评：${escapeMdCell(report.title)}（${report.overallScore}/100 · ${report.grade} 档）`,
  );
  lines.push('');

  const summary = report.traceSummary;
  const summaryParts = [
    `Span ${summary.spanCount} 条`,
    `总耗时 ${formatDuration(summary.totalDurationMs)}`,
    summary.slowestSpan
      ? `最慢 [${summary.slowestSpan.kind}] ${escapeMdCell(summary.slowestSpan.name)} (${formatDuration(summary.slowestSpan.durationMs)})`
      : '无慢 Span',
    `升级 ${summary.escalationCount} 次`,
    `门禁通过率 ${
      summary.gatePassRate !== undefined
        ? `${Math.round(summary.gatePassRate * 100)}%`
        : '—'
    }`,
  ];
  lines.push(`- 摘要：${summaryParts.join(' · ')}`);
  if (report.alerts.length > 0) {
    lines.push(`- 告警：${report.alerts.map((a) => escapeMdCell(a)).join('；')}`);
  }
  if (report.suggestions.length > 0) {
    lines.push(
      `- 建议：${report.suggestions.map((s) => escapeMdCell(s)).join('；')}`,
    );
  }
  lines.push('');

  lines.push('| 检查项 | 得分 | 级别 | 说明 |');
  lines.push('| --- | --- | --- | --- |');
  for (const check of report.checks) {
    lines.push(
      `| ${escapeMdCell(check.label)} | ${check.score}/${check.maxScore} | ${check.severity} | ${escapeMdCell(check.detail)} |`,
    );
  }

  const slowestSpans = dedupeSpans(spans)
    .filter((s) => typeof s.durationMs === 'number')
    .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
    .slice(0, 5);
  if (slowestSpans.length > 0) {
    lines.push('');
    lines.push(
      `**最慢 Span Top ${slowestSpans.length}**：${slowestSpans
        .map(
          (s) =>
            `[${s.kind}] ${escapeMdCell(s.name)} ${formatDuration(s.durationMs ?? 0)}`,
        )
        .join('；')}`,
    );
  }

  return lines.join('\n');
}

/* ------------------ 跨会话全局监控 ------------------ */

export interface CrossSessionMonitorInput {
  pipelines: PipelineRecord[];
  agents: AgentRunRecord[];
  profiles: RatioProfile[];
  /** 是否附带 0-Token 测评分数与告警（默认 true） */
  includeEval?: boolean;
  /** 仅返回存在活跃或卡顿子 Agent 的会话 */
  activeOnly?: boolean;
  limit?: number;
  /** 可选测评回调（由编排器在 evalEnabled 时注入） */
  evalForPipeline?: (
    pipelineId: string,
  ) => { overallScore: number; alerts: string[] } | undefined;
  nowMs?: number;
}

/**
 * 聚合全量流水线，按宿主会话（hostConversationId ?? '(未绑定会话)'）分组：
 * 计算活跃运行数、等待宿主数、失败数、卡顿数、强弱模型占比、总 Token，
 * 可选附带 evalScore 与告警，按 updatedAt 倒序返回。
 */
export function buildCrossSessionMonitor(
  input: CrossSessionMonitorInput,
): SessionMonitorEntry[] {
  const nowMs = input.nowMs ?? Date.now();
  const profileById = new Map<string, RatioProfile>();
  for (const p of input.profiles) profileById.set(p.id, p);
  const defaultProfile = input.profiles[0];

  const agentsByPipeline = new Map<string, AgentRunRecord[]>();
  for (const agent of input.agents) {
    const list = agentsByPipeline.get(agent.pipelineId);
    if (list) list.push(agent);
    else agentsByPipeline.set(agent.pipelineId, [agent]);
  }

  const groups = new Map<string, PipelineRecord[]>();
  for (const pipeline of input.pipelines) {
    const key = pipeline.hostConversationId ?? '(未绑定会话)';
    const list = groups.get(key);
    if (list) list.push(pipeline);
    else groups.set(key, [pipeline]);
  }

  const entries: SessionMonitorEntry[] = [];
  for (const [conversationId, pipelines] of groups) {
    const sorted = [...pipelines].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const active = sorted[0];
    if (!active) continue;

    const allAgents = sorted.flatMap(
      (p) => agentsByPipeline.get(p.id) ?? [],
    );
    const runningAgents = allAgents.filter((a) => a.status === 'running').length;
    const waitingHostAgents = allAgents.filter(
      (a) => a.status === 'waiting_host',
    ).length;
    const failedAgents = allAgents.filter((a) => a.status === 'failed').length;
    const stalledAgents = allAgents.filter(
      (a) => a.status === 'running' && isStale(a.updatedAt, nowMs),
    ).length;

    let strongTokens = 0;
    let standardTokens = 0;
    let cheapTokens = 0;
    let strongSteps = 0;
    let totalSteps = 0;
    for (const p of sorted) {
      const profile = profileById.get(p.profileId) ?? defaultProfile;
      if (!profile) continue;
      const ratio = computeRatioBreakdown(
        p,
        agentsByPipeline.get(p.id) ?? [],
        profile,
      );
      strongTokens += ratio.strongTokens;
      standardTokens += ratio.standardTokens;
      cheapTokens += ratio.cheapTokens;
      strongSteps += ratio.strongSteps;
      totalSteps += ratio.strongSteps + ratio.cheapSteps;
    }
    const totalTokens = strongTokens + standardTokens + cheapTokens;
    const actualStrongRatio =
      totalTokens > 0
        ? (strongTokens + standardTokens * 0.5) / totalTokens
        : totalSteps > 0
          ? strongSteps / totalSteps
          : 0;
    const activeProfile = profileById.get(active.profileId) ?? defaultProfile;
    const targetStrongRatio = activeProfile?.targetStrongRatio ?? 0.2;

    const conversationTitle =
      active.hostConversationTitle ??
      sorted.find((p) => p.hostConversationTitle)?.hostConversationTitle;

    const alerts: string[] = [];
    if (failedAgents > 0) alerts.push(`${failedAgents} 个子 Agent 失败`);
    if (stalledAgents > 0) {
      alerts.push(`${stalledAgents} 个子 Agent 卡顿（超过 10 分钟无更新）`);
    }
    if (waitingHostAgents > 0) {
      alerts.push(`${waitingHostAgents} 个子 Agent 等待宿主回报`);
    }
    if (actualStrongRatio > targetStrongRatio + 0.08) {
      alerts.push(
        `强模型占比超标 ${Math.round(actualStrongRatio * 100)}% > 目标 ${Math.round(targetStrongRatio * 100)}%`,
      );
    }

    let evalScore: number | undefined;
    const evalForPipeline = input.evalForPipeline;
    if (input.includeEval !== false && evalForPipeline) {
      const evaluation = evalForPipeline(active.id);
      if (evaluation) {
        evalScore = evaluation.overallScore;
        for (const alert of evaluation.alerts) alerts.push(alert);
      }
    }

    if (
      input.activeOnly &&
      runningAgents === 0 &&
      waitingHostAgents === 0 &&
      stalledAgents === 0
    ) {
      continue;
    }

    const updatedAt = sorted.reduce(
      (latest, p) => (p.updatedAt > latest ? p.updatedAt : latest),
      active.updatedAt,
    );

    entries.push({
      conversationId,
      ...(conversationTitle ? { conversationTitle } : {}),
      pipelineCount: pipelines.length,
      activePipelineId: active.id,
      activePipelineTitle: active.title,
      cwd: active.cwd,
      profileId: active.profileId,
      runningAgents,
      waitingHostAgents,
      failedAgents,
      stalledAgents,
      actualStrongRatio: Number(actualStrongRatio.toFixed(4)),
      targetStrongRatio,
      totalTokens,
      updatedAt,
      ...(evalScore !== undefined ? { evalScore } : {}),
      alerts: Array.from(new Set(alerts)),
    });
  }

  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (input.limit && input.limit > 0) {
    return entries.slice(0, Math.floor(input.limit));
  }
  return entries;
}
