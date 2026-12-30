// 前后端与插件共享的单一事实类型定义（KISS + 宿主无关）

/** 前瞻性遥测数据结构版本（v2：故障根因分类 / 跨宿主聚合 / 缓存命中与首事件耗时） */
export const TELEMETRY_SCHEMA_VERSION = 2;

/* ------------------ v2.2.0 门禁分层模型（防伪门禁） ------------------ */

/**
 * 0-Token 门禁分层：
 * - build：构建/编译/类型/静态检查（如 tsc / npm run build / mvn compile / lint）
 * - regression：历史回归单测（如 npm test / mvn test / pytest / vitest）
 * - functional：功能/端到端/集成/冒烟/实机验收（如 e2e / playwright / acceptance）
 * - check：其余基础只读检查（如 git status / git diff / ls）
 */
export type GateKind = 'build' | 'regression' | 'functional' | 'check';

export const GATE_KINDS: readonly GateKind[] = [
  'build',
  'regression',
  'functional',
  'check',
] as const;

const GATE_FUNCTIONAL_PATTERN =
  /(e2e|playwright|cypress|ego-browser|acceptance|smoke|integration|functional|功能|实机|验收)/i;
const GATE_REGRESSION_PATTERN =
  /(npm\s+(run\s+)?test|pnpm\s+(run\s+)?test|yarn\s+(run\s+)?test|vitest|jest|pytest|mvn\s+.*test|gradle\s+test|go\s+test|cargo\s+test|node\s+.*--test|unit[-_]?test|regression|回归|单测|测试)/i;
const GATE_BUILD_PATTERN =
  /(tsc|typecheck|type-check|build|compile|lint|eslint|prettier|fmt|checkstyle|构建|编译)/i;

/**
 * 推断门禁分层（纯函数，前后端共享）：
 * 1. 显式传入合法 explicit 时优先使用；
 * 2. 功能/端到端/集成/冒烟/验收关键词 → functional；
 * 3. 单测/回归关键词 → regression；
 * 4. 构建/编译/类型/静态检查关键词 → build；
 * 5. 其余（git status / ls 等）→ check。
 */
export function inferGateKind(
  name: string,
  command: string,
  explicit?: GateKind,
): GateKind {
  if (explicit && (GATE_KINDS as readonly string[]).includes(explicit)) {
    return explicit;
  }
  const text = `${name ?? ''}\n${command ?? ''}`.toLowerCase();
  if (GATE_FUNCTIONAL_PATTERN.test(text)) return 'functional';
  if (GATE_REGRESSION_PATTERN.test(text)) return 'regression';
  if (GATE_BUILD_PATTERN.test(text)) return 'build';
  return 'check';
}

/** 故障根因结构化分类（跨宿主统一口径） */
export type ErrorCategory =
  | 'auth'
  | 'auth_missing'
  | 'lock_conflict'
  | 'cli_option'
  | 'cli_args'
  | 'invalid_args'
  | 'command_not_found'
  | 'killed'
  | 'approval'
  | 'timeout'
  | 'rate_limit'
  | 'gate_failed'
  | 'network'
  | 'aborted'
  | 'step_limit'
  | 'review_rejected'
  | 'unknown';

/** 失败诊断推荐下一步动作 */
export type FailureSuggestedAction =
  | 'resume'
  | 'retry'
  | 'repair'
  | 'report_host'
  | 'configure_auth';

/** 结构化失败诊断：严格区分真实根因与模型正常阶段汇报正文 */
export interface FailureDiagnosis {
  category: ErrorCategory;
  /** 一句话人话标题，如 "达到工具轮次上限（221 步）"、"缺少 DeepSeek 凭据" */
  title: string;
  /** 真实错误细节（stderr / 错误帧摘要，绝不拿模型正常总结正文冒充） */
  detail: string;
  exitCode?: number;
  /** 是否支持自动续跑/重试 */
  recoverable: boolean;
  /** 推荐下一步动作 */
  suggestedAction: FailureSuggestedAction;
  /** 是否属于达到轮次上限但已产出阶段性进展 */
  hitStepLimit?: boolean;
  /** v2.2.2：可直接展示的原始关键线索（如 Tool round limit reached (exit=1) / unknown option --foo / stderr 核心错误行） */
  rawClue?: string;
  /** v2.2.2：进程终止信号（如 SIGKILL / SIGTERM / SIGINT，若有） */
  exitSignal?: string;
}

/** 节点自动容错配置（挂在 WorkbenchConfig 上，可选，默认 maxAutoRetries: 2） */
export interface RetryPolicyConfig {
  /** 单个子 Agent 遇步数耗尽/瞬时错误时，默认自动续跑/重试次数（0~5，默认 2，即最多跑 3 轮） */
  maxAutoRetries: number;
  /** 遇步数耗尽（step_limit）且有外部会话 ID 时是否自动 --resume 接力续跑（默认 true） */
  autoResumeOnStepLimit: boolean;
  /** 重试耗尽后默认策略：汇报主 Agent 处理（绝不擅自偷偷切强模型） */
  exhaustedAction: 'report_host';
}

/* ------------------ v1.0.0 动态 DAG 图结构 ------------------ */

/**
 * v1.2.0：DAG 节点类型严格收敛为固定 4 类（不再有 report_boss / report_host / completed 假节点）。
 * 汇报与失败上报改为在真实节点上设置 reportedTo 并绘制 report 回连边。
 */
export type DagNodeKind =
  | 'external_host'    // 外部主 AI（Antigravity / Codex）
  | 'internal_boss'    // 内部主 Agent（项目经理 / Boss；v2.2.1 起仅真正激活内部主 Agent 时才生成，外部主直派两层模式不生成占位节点）
  | 'agent'            // 子 Agent 执行/续跑/修复/审核节点
  | 'gate';            // 0-Token 门禁节点

/** v1.2.0：任务拓扑语义统一 5 值（assign=分工 / race=赛马 / handoff=交接 / review=审核 / rework=打回修复） */
export type TaskPattern = 'assign' | 'race' | 'handoff' | 'review' | 'rework';

export type DagEdgeKind =
  | 'dispatch'         // 派发
  | 'parallel'         // 并行分支
  | 'resume'           // 步数上限自动/手动续跑
  | 'retry'            // 异常自动/手动重试
  | 'gate'             // 进入门禁检查
  | 'gate_pass'        // 门禁通过
  | 'gate_fail'        // 门禁失败打回修复
  | 'review'           // 进入独立审核
  | 'review_pass'      // 审核通过
  | 'review_reject'    // 审核打回修复
  | 'repair'           // 修复流转
  | 'report_boss'      // 汇报内部老大
  | 'report_host'      // 汇报外部主 AI 处理
  | 'finish';          // 流程闭环结束

/* ------------------ v1.1.0 唯一状态枚举 / 唯一连线枚举（单一真相源） ------------------ */

/** 唯一规范节点状态（前后端、DAG、MCP 共用同一套 6 态） */
export type CanonicalNodeStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'waiting_host';

export const CANONICAL_NODE_STATUSES: readonly CanonicalNodeStatus[] = [
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'waiting_host',
] as const;

export const CANONICAL_STATUS_META: Record<
  CanonicalNodeStatus,
  {
    label: string;
    tone: 'neutral' | 'info' | 'warn' | 'ok' | 'danger' | 'accent';
    order: number;
  }
> = {
  pending: { label: '未开始', tone: 'neutral', order: 0 },
  running: { label: '执行中', tone: 'info', order: 1 },
  paused: { label: '已暂停', tone: 'warn', order: 2 },
  completed: { label: '执行结束', tone: 'ok', order: 3 },
  failed: { label: '执行失败', tone: 'danger', order: 4 },
  waiting_host: { label: '待主控处理', tone: 'accent', order: 5 },
};

/** 将任意历史/别名状态归一为唯一规范 6 态（无法识别时兜底 pending） */
export function normalizeNodeStatus(raw?: string | null): CanonicalNodeStatus {
  const key = (raw ?? '').trim().toLowerCase();
  switch (key) {
    case 'pending':
    case 'queued':
    case 'waiting':
    case 'idle':
    case 'ready':
    case 'created':
      return 'pending';
    case 'running':
    case 'active':
    case 'working':
    case 'in_progress':
      return 'running';
    case 'paused':
    case 'aborted':
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'stopped':
      return 'paused';
    case 'completed':
    case 'done':
    case 'passed':
    case 'pass':
    case 'success':
    case 'ok':
      return 'completed';
    case 'failed':
    case 'fail':
    case 'error':
    case 'timeout':
    case 'timed_out':
      return 'failed';
    case 'waiting_host':
    case 'needs_host_review':
    case 'host_review':
      return 'waiting_host';
    default:
      return 'pending';
  }
}

/** 唯一规范连线语义（彻底终结任意随意的线标签） */
export type CanonicalEdgeKind =
  | 'assign'
  | 'race'
  | 'handoff'
  | 'review'
  | 'retry'
  | 'rework'
  | 'report'
  | 'delegate';

export const CANONICAL_EDGE_KINDS: readonly CanonicalEdgeKind[] = [
  'assign',
  'race',
  'handoff',
  'review',
  'retry',
  'rework',
  'report',
  'delegate',
] as const;

export const CANONICAL_EDGE_META: Record<
  CanonicalEdgeKind,
  {
    label: string;
    description: string;
    dashed: boolean;
    colorRole: CanonicalEdgeKind;
  }
> = {
  assign: {
    label: '分工',
    description: '不同任务分别派给多个 Agent 各做一件事',
    dashed: false,
    colorRole: 'assign',
  },
  race: {
    label: '赛马',
    description: '同一任务同时派给多个 Agent 并行竞争择优',
    dashed: true,
    colorRole: 'race',
  },
  handoff: {
    label: '交接',
    description: '上游完成后按顺序交接给下游（如规划→实现→测试）',
    dashed: false,
    colorRole: 'handoff',
  },
  review: {
    label: '审核',
    description: '执行完成后交给对应专属审核员审核',
    dashed: false,
    colorRole: 'review',
  },
  retry: {
    label: '重试',
    description: '同一节点失败或打断后的续跑 / 重试',
    dashed: true,
    colorRole: 'retry',
  },
  rework: {
    label: '打回',
    description: '审核或门禁未通过，打回执行者修复',
    dashed: true,
    colorRole: 'rework',
  },
  report: {
    label: '汇报',
    description: '完成后汇报给内部主 / 外部主或收口',
    dashed: true,
    colorRole: 'report',
  },
  delegate: {
    label: '委派',
    description: '外部主将任务委托给内部主 Agent 统筹调度',
    dashed: false,
    colorRole: 'delegate',
  },
};

/** 将任意历史连线值/中文提示归一为唯一规范 8 种连线语义（兜底 assign） */
export function normalizeEdgeKind(
  raw?: string | null,
  labelHint?: string | null,
): CanonicalEdgeKind {
  const key = (raw ?? '').trim().toLowerCase();
  const hint = (labelHint ?? '').trim().toLowerCase();
  if (key === '委派') return 'delegate';
  for (const kind of CANONICAL_EDGE_KINDS) {
    if (kind === key) return kind;
  }
  switch (key) {
    case 'delegate':
    case 'delegation':
      return 'delegate';
    case 'spawn':
      return 'assign';
    case 'parallel':
      return hint.includes('赛马') || hint.includes('race') ? 'race' : 'assign';
    case 'next_phase':
    case 'nextphase':
    case 'next-phase':
    case 'continue':
    case 'chain':
    case 'gate':
    case 'gate_pass':
      return 'handoff';
    case 'review_pair':
    case 'review_pass':
    case 'audit':
      return 'review';
    case 'auto_retry':
    case 'auto_continue':
    case 'resume':
      return 'retry';
    case 'repair':
    case 'reject':
    case 'fix_loop':
    case 'gate_fail':
    case 'review_reject':
      return 'rework';
    case 'report_boss':
    case 'report_host':
    case 'complete':
    case 'completed':
    case 'finish':
      return 'report';
    default:
      break;
  }
  const text = `${raw ?? ''} ${labelHint ?? ''}`.toLowerCase();
  if (text.includes('委派')) return 'delegate';
  if (text.includes('赛马')) return 'race';
  if (text.includes('审核') || text.includes('审查')) return 'review';
  if (text.includes('打回') || text.includes('修复')) return 'rework';
  if (text.includes('重试') || text.includes('续跑')) return 'retry';
  if (text.includes('汇报') || text.includes('收口') || text.includes('完成')) {
    return 'report';
  }
  if (text.includes('交接') || text.includes('下一阶段')) return 'handoff';
  return 'assign';
}

export interface DagNode {
  id: string;
  kind: DagNodeKind;
  title: string;
  subtitle?: string;
  status: 'idle' | 'running' | 'completed' | 'failed' | 'paused' | 'waiting_host' | 'needs_action';
  phase?: PipelinePhase;
  agentId?: string;
  model?: string;
  attempt?: number;
  maxAttempts?: number;
  steps?: number;
  tokens?: number;
  durationMs?: number;
  summary?: string;
  failureDiagnosis?: FailureDiagnosis;
  createdAt?: string;
  finishedAt?: string;
  /** 用于辅助节点展示额外元数据（如门禁命令、退出码、汇报原因） */
  meta?: Record<string, string | number | boolean>;
  /** v1.1.0：拟人化显示名（格式 角色-英文名，如 项目经理-Max / 程序员-Alex） */
  displayName?: string;
  /** v1.1.0：执行引擎显示名（如 Reasonix / DeepSeek Harness / Codex CLI） */
  harness?: string;
  /** v1.1.0：运行时动态捕获的真实模型原名（严禁翻译或截断） */
  actualModel?: string;
  /** v1.1.0：重试链根节点 ID（所有 agent 节点必填 agent.rootAgentId || agent.id） */
  rootAgentId?: string;
  /** v1.1.0：是否允许人工直聊（缺省按允许处理） */
  allowHumanChat?: boolean;
  /** v1.1.0：禁止人工直聊时的展示原因 */
  humanChatDisabledReason?: string;
  /** v1.1.0：是否标记为内部主 Agent / 项目经理 */
  isInternalBoss?: boolean;
  /** v1.1.0：唯一规范节点状态（由 normalizeNodeStatus 统一归一） */
  canonicalStatus?: CanonicalNodeStatus;
  /** v1.1.0：任务拓扑语义（分工/赛马/交接/审核/打回修复） */
  taskPattern?: TaskPattern;
  /** v1.1.0：赛马/分工分组标识（同组节点共享分组） */
  taskGroup?: string;
  /** v1.2.0：是否虚拟节点（外部主固定为虚拟入口；v2.2.1 起未激活内部主时不再生成虚拟 internal_boss 占位节点） */
  isVirtual?: boolean;
  /** v1.2.0：审核结论（与 canonicalStatus 进程状态严格分离） */
  reviewVerdict?: 'pass' | 'reject';
  /** v1.3.0：审核通过/打回的核心原因摘要（安全截断 <= 240 字，直出审核结论） */
  reviewReason?: string;
  /** v1.2.0：门禁结论（与 canonicalStatus 进程状态严格分离） */
  gatePassed?: boolean;
  /** v2.2.0：门禁分层（build / regression / functional / check） */
  gateKind?: GateKind;
  /** v1.3.0：门禁输出尾日志（直出失败原因） */
  gateOutputTail?: string;
  /** v1.3.0：门禁执行的命令 */
  gateCommand?: string;
  /** v1.3.0：门禁退出码 */
  gateExitCode?: number;
  /** v1.3.0：门禁耗时（毫秒） */
  gateDurationMs?: number;
  /** v1.3.0：该门禁检查的 Agent 产出 ID 列表（真实连线依据） */
  gateTargetAgentIds?: string[];
  /** v1.2.0：上报标记（不再建假节点，改在真实节点上标记并连 report 回连边） */
  reportedTo?: 'internal_boss' | 'external_host';
}

export interface DagEdge {
  id: string;
  from: string;
  to: string;
  kind: DagEdgeKind;
  /** v1.1.0：唯一规范连线语义（label 严格取自 CANONICAL_EDGE_META） */
  canonicalKind?: CanonicalEdgeKind;
  label: string;
  /** 是否为失败/打回/汇报类突出边 */
  emphasis?: 'normal' | 'retry' | 'danger' | 'success' | 'report';
}

export interface PipelineGraph {
  pipelineId: string;
  nodes: DagNode[];
  edges: DagEdge[];
  /** 当前等待外部主 AI / 内部老大处理的阻塞节点 ID（若有） */
  pendingReportNodeId?: string;
}

export type RatioProfileId =
  | 'ratio-1'
  | 'ratio-10'
  | 'ratio-20'
  | 'ratio-30'
  | 'ratio-60'
  | 'ratio-80'
  | 'mix-cheap-exec-strong-review'
  | (string & {});

export type RoleArchetype = 'manager' | 'executor' | 'reviewer' | 'custom';

export type PermissionMode = 'read-only' | 'accept-edits' | 'workspace-write' | 'auto';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export type CostTier = 'cheap' | 'standard' | 'strong';

export type ExecutionMode = 'local' | 'host-delegated';

/** 主会话 Token 计量来源口径（跨宿主统一） */
export type HostTokenSource =
  | 'codex_rollout' // Codex rollout JSONL total_token_usage 实测
  | 'antigravity_transcript' // Antigravity transcript.jsonl 日志估算
  | 'mcp_baseline' // 仅通过 MCP 工具交互字符数估算的保守基线
  | 'unlinked'; // 未关联到宿主会话文件且无记录

export type PipelinePhase = 'plan' | 'implement' | 'repair' | 'test' | 'review';

/** v1.3.0：流程预设步骤阶段（与 PipelinePhase 同口径） */
export type AgentPhase = 'plan' | 'implement' | 'repair' | 'test' | 'review';

/** v1.3.0：流程预设单个步骤（可持久化到 config.json） */
export interface WorkflowPresetStep {
  id: string;
  phase: AgentPhase;
  label: string;
  taskPattern?: TaskPattern;
  roleId?: string;
  enabled?: boolean;
}

/** v1.3.0：流程预设（内置模板 + 个人自定义配置，最多保存 5 套自定义） */
export interface WorkflowPreset {
  id: string;
  name: string;
  description?: string;
  builtin?: boolean;
  steps: WorkflowPresetStep[];
  updatedAt?: string;
}

export interface ModelConfig {
  /** 适配器 ID，如 reasonix / codex / host-delegated / openai-compat */
  adapter: string;
  /** 具体模型名，例如 deepseek-flash / gpt-5.3-codex / flash / pro / grok-3 */
  model: string;
  /** 思考深度（按适配器映射到 --effort / model_reasoning_effort 等） */
  reasoningEffort?: ReasoningEffort;
  /** 运行预设，如 reasonix 的 economy / balanced / delivery */
  preset?: string;
  temperature?: number;
  maxSteps?: number;
  /** 成本分级，用于拼好饭占比统计 */
  costTier: CostTier;
  /** 透传给适配器的扩展参数（开闭原则：无需改核心结构） */
  extra?: Record<string, string | number | boolean>;
}

export interface RoleSpec {
  id: string;
  archetype: RoleArchetype;
  label: string;
  description?: string;
  permissionMode: PermissionMode;
  modelConfig: ModelConfig;
  systemPromptAddon?: string;
  /** 可选自动注入的 Skill 路径或名称列表 */
  defaultSkills?: string[];
  /** 可选提示子 Agent 关注的 MCP 工具名列表 */
  defaultMcpHints?: string[];
  /** 连续失败后降级/升级的备用角色 ID */
  fallbackRoleId?: string;
  /** v1.1.0：是否允许人工直聊（缺省 undefined 时按允许处理，设为 false 则禁止人工直聊） */
  allowHumanChat?: boolean;
}

export interface EscalationPolicy {
  /** 同一阶段连续失败多少次后升级给更强角色或主 Agent */
  maxFailuresBeforeEscalate: number;
  /** 升级目标：角色 ID 或 'primary-host'（请求主 Agent 介入） */
  escalateTo: string;
}

export interface RatioProfile {
  id: RatioProfileId;
  name: string;
  description: string;
  /** 目标强模型 / 主 AI 占比（0.01 ~ 0.80） */
  targetStrongRatio: number;
  /** 各阶段默认指派的角色 ID */
  phaseRoles: Record<PipelinePhase, string>;
  /** 强模型估算 Token 上限（可选软告警） */
  strongTokenSoftCap?: number;
  escalation: EscalationPolicy;
}

export type AgentRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_host'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  costUsd?: number;
  steps: number;
  /** 当底层 CLI 不上报原生 Token 时，按字节兜底估算并标记为 true */
  estimated?: boolean;
  /** 缓存命中率（0..1），由 cachedTokens / inputTokens 计算 */
  cacheHitRate?: number;
  /** 首次收到思考/工具调用/助手消息事件距本轮启动的耗时（毫秒） */
  firstEventMs?: number;
  /** 单轮执行总耗时（毫秒） */
  durationMs?: number;
}

export interface AgentRunRecord {
  id: string;
  pipelineId: string;
  phase: PipelinePhase;
  roleId: string;
  roleLabel: string;
  archetype: RoleArchetype;
  adapter: string;
  executionMode: ExecutionMode;
  model: string;
  costTier: CostTier;
  reasoningEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  cwd: string;
  workspaceMode: 'shared' | 'worktree';
  status: AgentRunStatus;
  /** 外部或宿主会话 ID（用于 --resume 无损续跑） */
  sessionId?: string;
  /** 原始用户任务提示 */
  userPrompt: string;
  /** 经过 PromptPipeline 处理后的最终提示 */
  compiledPrompt: string;
  injectedSkills: string[];
  injectedMcpHints: string[];
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  exitCode?: number;
  summary?: string;
  error?: string;
  /** 故障根因分类（Schema v2，失败/中止时自动写入；旧记录可动态补算） */
  errorCategory?: ErrorCategory;
  /** 结构化失败诊断（v1.0.0：区分真实根因与正常阶段汇报） */
  failureDiagnosis?: FailureDiagnosis;
  /** DAG 血缘：前置依赖节点 ID（如 ['host:external']、['boss:internal']、['ag-xxx']、['gate:xxx']） */
  parentNodeIds?: string[];
  /** 入边语义类型 */
  edgeKind?: DagEdgeKind;
  /** 入边展示文案（如 自动续跑 (2/3)） */
  edgeLabel?: string;
  /** 当前节点是同一任务链的第几轮尝试（从 1 开始） */
  attempt?: number;
  /** 本任务链最大允许轮次，默认 1 + maxAutoRetries */
  maxAttempts?: number;
  /** 同任务重试链的初始节点 ID */
  rootAgentId?: string;
  /** 节点来源：外部主 AI / 内部老大 / 自动重试 / 自动续跑 / 自动闭环 */
  origin?: 'external_host' | 'internal_boss' | 'auto_retry' | 'auto_continue' | 'auto_loop';
  /** 失败已汇报对象（重试耗尽或不可自愈） */
  reportedTo?: 'internal_boss' | 'external_host';
  /** 用于 --resume 接力旧节点时明确声明的外部会话 ID（可选，实际续跑会话见 sessionId） */
  metrics: UsageMetrics;
  /** 遥测数据结构版本 */
  schemaVersion?: number;
  /** v1.1.0：拟人化名（格式 角色-英文名，如 程序员-Alex）；同一任务重试/续跑沿用同一拟人名 */
  displayName?: string;
  /** v1.1.0：执行引擎显示名（如 Reasonix / DeepSeek Harness / Codex CLI） */
  harness?: string;
  /** v1.1.0：运行时动态捕获的真实模型原名（如 deepseek-flash-1214），严禁翻译或截断 */
  actualModel?: string;
  /** v1.1.0：创建时从角色快照下来的对话权限（缺省按允许处理） */
  allowHumanChat?: boolean;
  /** v1.1.0：标记内部主 Agent / 项目经理（升级为一等公民节点） */
  isInternalBoss?: boolean;
  /** v1.1.0：可选语义清晰的父/前驱节点引用 */
  parentAgentId?: string;
  /** v1.1.0：任务拓扑语义（分工/赛马/交接/审核/打回修复） */
  taskPattern?: TaskPattern;
  /** v1.1.0：赛马/分工分组标识（同组节点共享分组） */
  taskGroup?: string;
  /** v1.1.0：可选父 Agent ID 列表（审核员/下游节点直接按这些父节点连边） */
  parentAgentIds?: string[];
  /** v1.2.0：审核结论（仅审核类子 Agent 自动落盘，与 status 进程状态严格分离） */
  reviewVerdict?: 'pass' | 'reject';
  /** v1.3.0：审核通过/打回的核心原因摘要（<= 240 字，审核结束时自动提取落盘） */
  reviewReason?: string;
}

export type AgentEventKind =
  | 'run_started'
  | 'status_changed'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'assistant_msg'
  | 'human_msg'
  | 'manager_msg'
  | 'metrics'
  | 'gate_result'
  | 'error';

export interface AgentEvent {
  seq: number;
  ts: string;
  pipelineId: string;
  agentId: string;
  kind: AgentEventKind;
  title?: string;
  text?: string;
  toolName?: string;
  filePath?: string;
  data?: Record<string, unknown>;
  /** 遥测数据结构版本 */
  schemaVersion?: number;
}

export type MessageSender = 'human' | 'manager' | 'system';

export type MessageDeliveryMode = 'steer' | 'followup' | 'interrupt_and_resume';

export interface InboxMessage {
  id: string;
  pipelineId: string;
  agentId: string;
  from: MessageSender;
  mode: MessageDeliveryMode;
  content: string;
  status: 'queued' | 'delivered' | 'acked';
  createdAt: string;
  deliveredAt?: string;
}

export interface GateCheckResult {
  id: string;
  name: string;
  command: string;
  /** v2.2.0：门禁分层（build / regression / functional / check），未显式传入时由名称与命令推断 */
  kind?: GateKind;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  outputTail: string;
  ts: string;
  /** v1.2.0：显式声明该门禁检查哪些 Agent 的产出（用于在 DAG 中建立真实连线） */
  targetAgentIds?: string[];
}

/** v2.2.0：门禁记录类型别名（与 GateCheckResult 同构，便于外部按 GateRunRecord 引用） */
export type GateRunRecord = GateCheckResult;

export interface PipelineRecord {
  id: string;
  title: string;
  cwd: string;
  hostKind: string;
  /** 所属宿主会话 ID（如 Antigravity Conversation ID），用于按会话严格隔离看板 */
  hostConversationId?: string;
  /** 所属宿主会话标题（便于展示对应关系） */
  hostConversationTitle?: string;
  /** 创建流水线时宿主会话 transcript.jsonl 的基线字节数（用于自动估算主 AI 真实增量 Token） */
  primaryHostBaselineBytes?: number;
  /** 主会话计量来源口径（Codex rollout 实测 / Antigravity 日志估算 / MCP 保守基线） */
  primaryHostTokenSource?: HostTokenSource;
  /** 外部宿主全会话累计参考 Token（如 Codex rollout total_token_usage 或 Antigravity 全会话估算） */
  primaryHostSessionTotalTokens?: number;
  /** Codex rollout 建流水线时记录的初始 total_token_usage，用于精准计算本流水线期间真实增量 */
  primaryHostBaselineTokens?: number;
  /** 固化的 Codex 主会话 rollout 文件路径（同轮建流水线即绑定，后续轮询优先直读，绝不误绑其他会话） */
  primaryHostRolloutPath?: string;
  /** 上次派发子 Agent 时宿主会话 transcript.jsonl 的字节数（用于检测主 AI 绕过拼好饭干重活） */
  lastSpawnHostBytes?: number;
  profileId: RatioProfileId;
  status: 'active' | 'paused' | 'completed' | 'failed' | 'archived';
  /** 流水线收口后自动生成的交接总结文件路径（summary.md） */
  summaryPath?: string;
  /** 内部老大（Boss Agent）自动沉淀的需求与进展记忆文件路径（boss-memory.md） */
  bossMemoryPath?: string;
  closedAt?: string;
  closeReason?: string;
  createdAt: string;
  updatedAt: string;
  agentIds: string[];
  gates: GateCheckResult[];
  /** 0-Token 门禁历史记录（用于 DAG 门禁节点与后续血缘） */
  gateHistory?: Array<{
    id: string;
    command: string;
    /** v2.2.0：门禁分层（构建 / 历史回归 / 功能验收 / 基础检查） */
    kind?: GateKind;
    passed: boolean;
    exitCode: number;
    durationMs: number;
    outputSnippet?: string;
    parentNodeIds?: string[];
    /** v1.2.0：该门禁检查的 Agent 产出 ID 列表（DAG 真实连线） */
    targetAgentIds?: string[];
    ts: string;
  }>;
  /** 重试耗尽 / 不可自愈时的结构化汇报（等待主 AI 或内部老大决策处理） */
  pendingHostReport?: {
    nodeId: string;
    reason: string;
    diagnosis?: FailureDiagnosis;
    agentId?: string;
    ts: string;
  };
  /** 该流水线触发来源：外部主 AI / 内部老大 */
  origin?: 'external_host' | 'internal_boss';
  /** v2.1.0：本次流水线选用的工作流预设 ID（内置 5 套之一、兼容别名解析后的标准 ID，或用户自定义预设 ID） */
  workflowPresetId?: string;
  /** v2.1.0：本次流水线选用的工作流预设展示名（开工公示用） */
  workflowPresetName?: string;
  /** v2.1.0：主 AI 自主选型理由（开工时向用户公示） */
  workflowReason?: string;
  /** v2.1.0：本次流水线固化的工作流步骤链（含阶段 / 标签 / 任务拓扑语义） */
  workflowSteps?: WorkflowPresetStep[];
  /** 主 Agent（宿主）估算的 Token 消耗，用于补齐全局拼好饭占比 */
  primaryHostMetrics: UsageMetrics;
  /** 遥测数据结构版本 */
  schemaVersion?: number;
}

/** 流水线精细化主/子账单摘要（主模型外部宿主 + 托管强模型 + 拼好饭便宜子 Agent 三账分离） */
export interface PipelineBillingSummary {
  /** 本流水线期间主模型（外部宿主 Antigravity/Codex + 托管宿主强模型）消耗的 Token */
  hostTokens: number;
  /** 本流水线内主会话外部宿主自身的 Token（不含拼好饭便宜子 Agent） */
  primaryHostTokens: number;
  /** 外部宿主全会话累计参考 Token（如 Codex rollout total_token_usage 或 Antigravity 全会话 transcript 估算） */
  sessionTotalHostTokens?: number;
  /** 拼好饭便宜模型子 Agent 累计消耗 Token */
  pinhaofanTokens: number;
  /** 总消耗 Token（hostTokens + pinhaofanTokens） */
  totalTokens: number;
  /** 主模型实时占比（0..1） */
  hostRatio: number;
  /** 拼好饭省流占比（0..1，即 1 - hostRatio，无消耗时为 0） */
  savedRatio: number;
  /** 主会话数据来源口径 */
  hostTokenSource: HostTokenSource;
  /** 主会话缓存命中率（0..1，如探针读到） */
  hostCacheHitRate?: number;
  /** 宿主名称标识，如 antigravity / codex */
  hostKind?: string;
  /** 子 Agent 总数与运行中数 */
  agentCount: number;
  runningAgents: number;
}

/** 面板未绑定宿主会话时用于「认领当前会话」的候选（按会话去重、按活跃度排序） */
export interface SessionCandidate {
  conversationId: string;
  conversationTitle?: string;
  latestPipelineId: string;
  latestTitle: string;
  cwd: string;
  status: PipelineRecord['status'];
  runningAgents: number;
  updatedAt: string;
}

export interface RatioBreakdown {
  targetStrongRatio: number;
  actualStrongRatio: number;
  strongTokens: number;
  standardTokens: number;
  cheapTokens: number;
  totalTokens: number;
  strongSteps: number;
  cheapSteps: number;
  byModel: Array<{
    model: string;
    costTier: CostTier;
    tokens: number;
    steps: number;
    share: number;
  }>;
  overBudget: boolean;
  /** 主会话外部宿主自身 Token（不含子 Agent） */
  primaryHostTokens?: number;
  /** 外部宿主全会话累计参考 Token */
  sessionTotalHostTokens?: number;
  /** 拼好饭省流占比（0..1） */
  savedRatio?: number;
  /** 主会话计量来源口径 */
  hostTokenSource?: HostTokenSource;
  /** 主会话缓存命中率（0..1） */
  hostCacheHitRate?: number;
  /** 宿主名称标识 */
  hostKind?: string;
}

export interface GitFileChange {
  status: string;
  path: string;
  absolutePath: string;
}

export type BossStatus =
  | 'idle'
  | 'thinking'
  | 'running_loop'
  | 'needs_host_review'
  | 'completed';

export interface BossMessageRecord {
  id: string;
  from: 'human' | 'boss' | 'system';
  text: string;
  ts: string;
  dispatched?: boolean;
  escalatedToHost?: boolean;
}

export interface BossSessionState {
  pipelineId: string;
  bossAgentId?: string;
  bossSessionId?: string;
  roleId: string;
  model: string;
  status: BossStatus;
  memoryMarkdown?: string;
  escalateReason?: string;
  updatedAt: string;
  messages: BossMessageRecord[];
}

export interface WorkbenchSnapshot {
  version: string;
  httpUrl?: string;
  /** 若本次快照已限定到单个宿主会话，返回该会话 ID */
  scopedConversationId?: string;
  activePipelineId?: string;
  pipelines: PipelineRecord[];
  agents: AgentRunRecord[];
  events: AgentEvent[];
  latestSeq: number;
  inbox: InboxMessage[];
  roles: RoleSpec[];
  profiles: RatioProfile[];
  ratio?: RatioBreakdown;
  gitChanges: GitFileChange[];
  /** 主 AI 占比与绕过行为监督告警（开启 supervisorEnabled 时返回） */
  supervisorAlerts?: string[];
  adapters: Array<{
    id: string;
    displayName: string;
    executionMode: ExecutionMode;
    capabilities: {
      streaming: boolean;
      resume: boolean;
      review: boolean;
      metrics: boolean;
      thinking: boolean;
    };
  }>;
  /** 当前快照视图模式：session=右侧会话面板，global=左侧「拼好饭总控」全屏总控页 */
  viewMode?: 'session' | 'global';
  /** 是否启用严格会话隔离（未解析出会话时返回空流水线，绝不倾倒跨会话历史） */
  strictSessionScope?: boolean;
  /** 严格会话隔离且未解析出当前会话时，附带可认领的会话候选（按活跃度排序去重） */
  availableSessions?: SessionCandidate[];
  /** 当前生效的全局运行时守卫配置 */
  runtime?: RuntimeGuardConfig;
  /** 最近一次探测中新发现的本机可用候选 Agent 数 */
  newlyDiscoveredAgents?: number;
  /** 当前活跃流水线的内部老大（Boss Agent）会话状态 */
  boss?: BossSessionState;
  /** 当前活跃流水线的动态 DAG 图（按实际运行内容生成，不写死空阶段框） */
  dag?: PipelineGraph;
  /** v1.3.0：流程预设列表（老配置自动补齐内置默认） */
  workflowPresets?: WorkflowPreset[];
  /** v1.3.0：当前生效的流程预设 ID */
  activeWorkflowPresetId?: string;
  /** v2.0.0：右侧同屏自动跟随模式命中的宿主类型（?host=codex&follow=1） */
  followHost?: string;
}

/** 原生 Hook 三级治理档位：off 关闭 / remind 仅提醒 / ask 超阈值强制确认 / enforce 超阈值硬拦截 */
export type GovernanceMode = 'off' | 'remind' | 'ask' | 'enforce';

export interface TelemetryConfig {
  /** 是否开启链路追踪落盘（traces.jsonl），关闭后零写入 */
  traceEnabled: boolean;
  /** 是否开启 0-Token 自动测评打分与异常检查，关闭后跳过计算 */
  evalEnabled: boolean;
  /** 是否允许跨会话全局监控，关闭后禁止扫描其他会话 */
  crossSessionMonitorEnabled: boolean;
  /** 是否开启主 AI Token 消耗追踪与超标监督提醒，默认开启，可随时关闭 */
  supervisorEnabled?: boolean;
  /** 原生 Hook 治理档位，默认 'enforce' */
  governanceMode?: GovernanceMode;
  /** 主 AI 会话增量估算 Token 提醒阈值（warn），默认 10000 */
  warnTokens?: number;
  /** 主 AI 会话增量估算 Token 审批阈值（ask），默认 18000 */
  askTokens?: number;
  /** 主 AI 会话增量估算 Token 强制拦截阈值（block），默认 28000 */
  blockTokens?: number;
  /** 主 AI 自上次派发廉价子 Agent 后准备直接修改第 N 个不同文件时弹窗 force_ask 审批，默认 3 */
  askDirectFiles?: number;
  /** 主 AI 自上次派发廉价子 Agent 后准备直接修改第 N 个不同文件且 enforce 模式时硬拦截，默认 5 */
  blockDirectFiles?: number;
  /** Stop 钩子防忘等守护：仍有运行中外部子 Agent 时阻止提前结束本轮回复，默认开启 */
  stopGuardEnabled?: boolean;
  /** 单会话逃生阀：列出的 conversationId 跳过原生 Hook 治理提醒与拦截，默认 [] */
  bypassedConversations?: string[];
}

export type CliOutputParserKind =
  | 'reasonix-stream'
  | 'codex-json'
  | 'dsh-line'
  | 'plain-text';

export interface CustomCliSpec {
  id: string;
  displayName: string;
  command: string;
  /** 支持占位符：{cwd} / {model} / {prompt} / {sessionId} / {effort} / {maxSteps} */
  argsTemplate: string[];
  resumeArgsTemplate?: string[];
  parser: CliOutputParserKind;
  env?: Record<string, string>;
  staggerMs?: number;
}

export interface AdapterProbeStatus {
  id: string;
  displayName: string;
  /** v1.1.0：执行引擎显示名（如 Reasonix / DeepSeek Harness / Codex CLI） */
  harness?: string;
  executionMode: ExecutionMode;
  available: boolean;
  resolvedPath?: string;
  reason?: string;
  registered: boolean;
  /** v2.0.0：本机未安装该 CLI 时的清晰安装提示（官方安装命令或说明） */
  installHint?: string;
  /** v2.0.0：可选的官方文档链接 */
  docsUrl?: string;
  capabilities: {
    streaming: boolean;
    resume: boolean;
    review: boolean;
    metrics: boolean;
    thinking: boolean;
  };
}

/** v2.0.0：适配器探测状态别名（与 AdapterProbeStatus 同构） */
export type AdapterStatus = AdapterProbeStatus;

/** v2.0.0：本机探测到的外部 CLI 描述（含安装提示与文档链接） */
export interface DiscoveredCli {
  id: string;
  displayName: string;
  command: string;
  installHint?: string;
  docsUrl?: string;
}

/** 宿主会话生命周期保留与自动探测配置 */
export interface RetentionConfig {
  /** 超过多少天视为过期（0 表示不按天数过期），默认 180 */
  retentionDays: number;
  /** 过期后的默认处理动作：仅瘦身大日志 / 删除全部，默认 slim_logs */
  expiredAction: 'slim_logs' | 'delete_all';
  /** 宿主会话已删除时是否同步清理残留流水线数据，默认 true */
  syncDeleteWithHost: boolean;
  /** 自动探测适配器的低频周期（小时，0 表示关闭自动探测），默认 24 */
  autoProbeHours: number;
  /** 上次自动/手动探测时间（ISO 字符串） */
  lastProbeAt?: string;
}

/** 全局运行时守卫配置：默认档位、并发上限、默认步数、全局系统提示词追加与轮询节奏 */
export interface RuntimeGuardConfig {
  /** 新建流水线默认档位，默认 ratio-10 */
  defaultProfileId: RatioProfileId;
  /** 单流水线最大并发运行子 Agent 数，默认 3 */
  maxConcurrentAgents: number;
  /** 角色未指定 maxSteps 时的默认步数上限，默认 80 */
  defaultMaxSteps: number;
  /** 自动追加到全部子 Agent 系统提示词末尾的全局附加提示词，默认空 */
  globalSystemAddon: string;
  /** 有运行中子 Agent 时的 UI 轮询间隔（毫秒），默认 1500 */
  pollRunningMs: number;
  /** 空闲时 UI 轮询间隔（毫秒），默认 4000 */
  pollIdleMs: number;
  /** 子 Agent 结束时是否自动通知，默认 false */
  autoNotifyOnFinish: boolean;
  /** 是否自动在主 AI 会话中提醒监督告警，默认 false */
  autoRemindSupervisor?: boolean;
}

/** OpenAI 兼容 API Agent 声明（只保存环境变量名，绝不保存明文 API Key） */
export interface OpenAiCompatSpec {
  id: string;
  displayName: string;
  model: string;
  costTier: CostTier;
  baseUrlEnv: string;
  apiKeyEnv: string;
  baseUrl?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode?: PermissionMode;
}

export interface WorkbenchConfig {
  roles: RoleSpec[];
  profiles: RatioProfile[];
  telemetry?: TelemetryConfig;
  customClis?: CustomCliSpec[];
  retention?: RetentionConfig;
  runtime?: RuntimeGuardConfig;
  openaiCompatAgents?: OpenAiCompatSpec[];
  /** 节点级自动续跑/重试策略（可选，缺省 maxAutoRetries=2 / autoResumeOnStepLimit=true） */
  retryPolicy?: RetryPolicyConfig;
  /** v1.3.0：流程预设列表（内置模板 + 个人自定义，缺省自动补齐内置默认） */
  workflowPresets?: WorkflowPreset[];
  /** v1.3.0：当前生效的流程预设 ID（v2.1.0 缺省 standard-dev，兼容旧别名 default-standard） */
  activeWorkflowPresetId?: string;
  /** 遥测数据结构版本 */
  schemaVersion?: number;
}

/** 宿主会话在 Antigravity brain 目录中的存活状态 */
export type HostConversationState = 'active' | 'missing' | 'unknown';

export interface LifecycleScanItem {
  pipelineId: string;
  title: string;
  conversationId?: string;
  conversationTitle?: string;
  status: PipelineRecord['status'];
  hostState: HostConversationState;
  runningAgents: number;
  ageDays: number;
  totalBytes: number;
  logBytes: number;
  updatedAt: string;
  recommendation: 'keep' | 'slim_logs' | 'delete_orphan';
  reason: string;
}

export interface LifecycleScanReport {
  scannedAt: string;
  totalPipelines: number;
  totalBytes: number;
  reclaimableLogBytes: number;
  orphanCount: number;
  orphanBytes: number;
  expiredCount: number;
  items: LifecycleScanItem[];
}

/** 左侧「拼好饭总控」全屏大页的聚合数据载荷 */
export interface GlobalOverviewPayload {
  version: string;
  httpUrl?: string;
  config: WorkbenchConfig;
  sessions: SessionMonitorEntry[];
  pipelines: PipelineRecord[];
  lifecycle: LifecycleScanReport;
  adapters: AdapterProbeStatus[];
  newlyDiscoveredCount: number;
  totalDiskBytes: number;
  /** 按 pipelineId 映射每一条流水线（无论活跃还是历史）的真实账单汇总 */
  pipelineBilling?: Record<string, PipelineBillingSummary>;
  /** 按 pipelineId 映射每条流水线的 0-Token 测评分数（便于总控列表展示历史流水线评分） */
  pipelineEvalScores?: Record<string, number>;
}

export type TraceSpanKind = 'pipeline' | 'agent_turn' | 'gate' | 'escalation';

export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  pipelineId: string;
  hostConversationId?: string;
  agentId?: string;
  adapter?: string;
  model?: string;
  costTier?: CostTier;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  status: 'running' | 'ok' | 'error' | 'aborted';
  attributes?: Record<string, string | number | boolean>;
  /** 遥测数据结构版本 */
  schemaVersion?: number;
}

export interface EvalCheckItem {
  ruleId: string;
  label: string;
  score: number;
  maxScore: number;
  severity: 'ok' | 'warn' | 'fail';
  detail: string;
  suggestion?: string;
}

export interface PipelineEvalReport {
  pipelineId: string;
  title: string;
  hostConversationId?: string;
  evaluatedAt: string;
  overallScore: number;
  grade: 'A' | 'B' | 'C' | 'D';
  checks: EvalCheckItem[];
  alerts: string[];
  suggestions: string[];
  traceSummary: {
    spanCount: number;
    totalDurationMs: number;
    slowestSpan?: { name: string; durationMs: number; kind: TraceSpanKind };
    escalationCount: number;
    gatePassRate?: number;
  };
}

export interface SessionMonitorEntry {
  conversationId: string;
  conversationTitle?: string;
  pipelineCount: number;
  activePipelineId: string;
  activePipelineTitle: string;
  cwd: string;
  profileId: RatioProfileId;
  runningAgents: number;
  waitingHostAgents: number;
  failedAgents: number;
  stalledAgents: number;
  actualStrongRatio: number;
  targetStrongRatio: number;
  totalTokens: number;
  updatedAt: string;
  evalScore?: number;
  alerts: string[];
}

export interface TraceEvalPayload {
  telemetry: TelemetryConfig;
  pipelineId?: string;
  spans: TraceSpan[];
  evalReport?: PipelineEvalReport;
}

export interface PipelineCloseResult {
  pipeline: PipelineRecord;
  stoppedAgentIds: string[];
  summaryPath: string;
  summaryMarkdown: string;
}

export interface PipelineResumeResult {
  pipelineId: string;
  resumedIds: string[];
  skippedIds: string[];
}

/** 可被探针识别的本机宿主 Harness 类型 */
export type HostKind = 'antigravity' | 'codex';

/** 历史流水线清理选项（支持按宿主会话 + 超龄天数定向清理） */
export interface PipelineCleanupOptions {
  keepLatest?: number;
  olderThanDays?: number;
  dryRun?: boolean;
  pruneEventsOnly?: boolean;
  /** 可选：仅清理归属于该宿主会话的流水线（按 hostConversationId 精确匹配） */
  conversationId?: string;
}

export interface PipelineCleanupResult {
  dryRun: boolean;
  pruneEventsOnly: boolean;
  matched: Array<{
    pipelineId: string;
    title: string;
    status: PipelineRecord['status'];
    updatedAt: string;
    bytesFreed: number;
  }>;
  skippedActiveCount: number;
  totalBytesFreed: number;
}

export interface ExternalSessionSummary {
  source: string;
  sessionId: string;
  title: string;
  cwd?: string;
  updatedAt: string;
  model?: string;
  preview?: string;
}

/* ------------------ Schema v2：跨端全局聚合分析 / 导出 / 旧目录合并契约 ------------------ */

export interface AnalyticsBucket {
  key: string;
  label: string;
  runs: number;
  succeeded: number;
  failed: number;
  successRate: number;
  totalTokens: number;
  cachedTokens: number;
  avgCacheHitRate?: number;
  wastedTokens: number;
  avgDurationMs: number;
  avgFirstEventMs?: number;
}

export interface AnalyticsErrorSummary {
  category: ErrorCategory;
  count: number;
  wastedTokens: number;
  sample?: string;
}

export interface AnalyticsDailyPoint {
  date: string;
  pipelines: number;
  runs: number;
  totalTokens: number;
  cheapTokens: number;
  failedRuns: number;
}

export interface AnalyticsReport {
  schemaVersion: number;
  generatedAt: string;
  windowDays: number;
  summary: {
    totalPipelines: number;
    totalRuns: number;
    succeededRuns: number;
    failedRuns: number;
    successRate: number;
    totalTokens: number;
    strongTokens: number;
    cheapTokens: number;
    savingsRatio: number;
    avgCacheHitRate?: number;
    wastedTokens: number;
    gateCoverageRate: number;
    avgEvalScore?: number;
  };
  byHost: AnalyticsBucket[];
  byModel: AnalyticsBucket[];
  byPhase: AnalyticsBucket[];
  byErrorCategory: AnalyticsErrorSummary[];
  dailyTrend: AnalyticsDailyPoint[];
  recommendations: string[];
  legacyDataDetected?: { dir: string; pipelineCount: number };
}

export interface TelemetryExportResult {
  format: 'jsonl' | 'otlp-json';
  filename: string;
  content: string;
  recordCount: number;
}

export interface LegacyMergeResult {
  copiedPipelines: number;
  skippedExisting: number;
  legacyDir: string;
  pipelineIds: string[];
  dryRun: boolean;
}
