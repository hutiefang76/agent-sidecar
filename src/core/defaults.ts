import type {
  AgentPhase,
  GovernanceMode,
  PipelinePhase,
  RatioProfile,
  RetentionConfig,
  RetryPolicyConfig,
  RoleSpec,
  RuntimeGuardConfig,
  TaskPattern,
  TelemetryConfig,
  WorkbenchConfig,
  WorkflowPreset,
  WorkflowPresetStep,
} from '../shared/types.js';

/** 内置默认角色注册表：显式标明“客户端 · 官方真实模型名”，彻底解耦角色与模型 */
export const DEFAULT_ROLES: RoleSpec[] = [
  {
    id: 'manager-host',
    allowHumanChat: true,
    archetype: 'manager',
    label: 'Antigravity · 当前主模型（管理者）',
    description: '由当前主对话所选模型（如 Gemini Neon 高 / Claude Opus 5.5）执行拆解与终审',
    permissionMode: 'read-only',
    modelConfig: {
      adapter: 'host-delegated',
      model: 'inherit',
      reasoningEffort: 'high',
      costTier: 'strong',
    },
    systemPromptAddon: '你是管理者角色：负责拆解边界清晰的子任务、核对关键契约，不陷入机械性大批量改码。',
  },
  {
    id: 'executor-deepseek',
    allowHumanChat: true,
    archetype: 'executor',
    label: 'Reasonix CLI · deepseek-flash（执行）',
    description: '通过本机 Reasonix CLI 调用 DeepSeek Flash，负责批量编码、重构、单测与修复循环',
    permissionMode: 'accept-edits',
    modelConfig: {
      adapter: 'reasonix',
      model: 'deepseek-flash',
      reasoningEffort: 'medium',
      preset: 'balanced',
      maxSteps: 80,
      costTier: 'cheap',
    },
    systemPromptAddon: '你是执行者角色：严格按任务范围修改文件，禁止无关重构或跳过测试，完成后简明汇报改动清单。',
    fallbackRoleId: 'executor-codex',
  },
  {
    id: 'executor-codex',
    allowHumanChat: true,
    archetype: 'executor',
    label: 'Codex CLI · 默认模型（执行）',
    description: '通过本机 OpenAI Codex CLI 执行疑难模块或接管 DeepSeek 连续失败的修复任务',
    permissionMode: 'workspace-write',
    modelConfig: {
      adapter: 'codex',
      model: 'default',
      reasoningEffort: 'medium',
      maxSteps: 60,
      costTier: 'standard',
    },
    systemPromptAddon: '你是高阶执行者角色：定位根因并做最小化精准修改，优先保证编译与测试通过。',
  },
  {
    id: 'reviewer-deepseek',
    allowHumanChat: true,
    archetype: 'reviewer',
    label: 'Reasonix CLI · deepseek-flash（只读审核）',
    description: '通过本机 Reasonix CLI 调用 DeepSeek Flash 做低成本只读初审',
    permissionMode: 'read-only',
    modelConfig: {
      adapter: 'reasonix',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      preset: 'balanced',
      maxSteps: 40,
      costTier: 'cheap',
    },
    systemPromptAddon: '你是独立只读审核者：绝不修改文件，逐条对照需求与 git diff 输出分级缺陷清单。',
    fallbackRoleId: 'reviewer-codex',
  },
  {
    id: 'reviewer-codex',
    allowHumanChat: true,
    archetype: 'reviewer',
    label: 'Codex CLI · 默认模型（高深度审核）',
    description: '“便宜执行 + 贵审核”主力，通过 Codex CLI 高思考深度做严格只读审查',
    permissionMode: 'read-only',
    modelConfig: {
      adapter: 'codex',
      model: 'default',
      reasoningEffort: 'high',
      maxSteps: 40,
      costTier: 'strong',
      extra: { useReviewSubcommand: true },
    },
    systemPromptAddon: '你是高标准架构与代码审核者：只读检查正确性、并发安全、向后兼容与测试覆盖。',
  },
  {
    id: 'worker-host-flash',
    allowHumanChat: true,
    archetype: 'executor',
    label: 'Antigravity · Gemini Hydrogen (Medium)',
    description: 'Antigravity 内建高速 Gemini 4 Hydrogen 子 Agent（走 Gemini 额度池）',
    permissionMode: 'workspace-write',
    modelConfig: {
      adapter: 'host-delegated',
      model: 'Gemini Hydrogen (Medium)',
      reasoningEffort: 'medium',
      costTier: 'standard',
    },
    systemPromptAddon: '你是 Antigravity 内建高速协作 Agent：聚焦子任务并回报结构化结论与修改文件清单。',
  },
  {
    id: 'worker-host-carbon',
    allowHumanChat: true,
    archetype: 'executor',
    label: 'Antigravity · Gemini Carbon (Medium)',
    description: 'Antigravity 内建前沿 Gemini 4 Carbon 子 Agent（走 Gemini 额度池）',
    permissionMode: 'workspace-write',
    modelConfig: {
      adapter: 'host-delegated',
      model: 'Gemini Carbon (Medium)',
      reasoningEffort: 'medium',
      costTier: 'strong',
    },
    systemPromptAddon: '你是 Antigravity 内建中坚开发/分析 Agent：精准解决复杂逻辑问题。',
  },
  {
    id: 'worker-host-pro',
    allowHumanChat: true,
    archetype: 'reviewer',
    label: 'Antigravity · Gemini Neon (High)',
    description: 'Antigravity 内建旗舰 Gemini 4 Neon (High) 子 Agent，负责深度只读审核与疑难诊断',
    permissionMode: 'read-only',
    modelConfig: {
      adapter: 'host-delegated',
      model: 'Gemini Neon (High)',
      reasoningEffort: 'high',
      costTier: 'strong',
    },
    systemPromptAddon: '你是 Antigravity 旗舰审核/诊断专家：输出可验证的根因分析与分级缺陷清单。',
  },
  {
    id: 'reviewer-grok',
    allowHumanChat: true,
    archetype: 'reviewer',
    label: 'xAI API · grok-3（只读审核）',
    description: '通过 OpenAI 兼容 API 调用 xAI Grok 3 提供异构模型审查视角',
    permissionMode: 'read-only',
    modelConfig: {
      adapter: 'openai-compat',
      model: 'grok-3',
      reasoningEffort: 'high',
      costTier: 'standard',
      extra: {
        baseUrlEnv: 'GROK_BASE_URL',
        apiKeyEnv: 'GROK_API_KEY',
      },
    },
    systemPromptAddon: '你是外部异构审核者：从不同模型视角审视逻辑漏洞、隐含假设与边界风险。',
  },
  {
    id: 'executor-dsh',
    allowHumanChat: true,
    archetype: 'executor',
    label: 'DeepSeek Harness (dsh) · deepseek-chat',
    description: '通过本机 DeepSeek Harness (dsh) 客户端直连执行低成本任务',
    permissionMode: 'accept-edits',
    modelConfig: {
      adapter: 'dsh',
      model: 'deepseek-chat',
      reasoningEffort: 'medium',
      maxSteps: 60,
      costTier: 'cheap',
    },
    systemPromptAddon: '你是执行者角色：严格按任务范围修改文件，禁止无关重构或跳过测试，完成后简明汇报改动清单。',
    fallbackRoleId: 'executor-codex',
  },
];

/** 内置拼好饭档位（1% / 10% / 20% / 30% / 60% / 80% + 便宜执行贵审核） */
export const DEFAULT_PROFILES: RatioProfile[] = [
  {
    id: 'ratio-1',
    name: '1% 极致托管',
    description: '主 AI 仅发 1 次令并看终态摘要，全链路下沉 Reasonix DeepSeek 自主闭环',
    targetStrongRatio: 0.01,
    phaseRoles: {
      plan: 'executor-deepseek',
      implement: 'executor-deepseek',
      repair: 'executor-deepseek',
      test: 'executor-deepseek',
      review: 'reviewer-deepseek',
    },
    escalation: { maxFailuresBeforeEscalate: 3, escalateTo: 'executor-codex' },
  },
  {
    id: 'ratio-10',
    name: '10% 极致省流（推荐日常）',
    description: '主 AI 负责拆解与终审，编码、修复循环与初审全部下沉 Reasonix DeepSeek',
    targetStrongRatio: 0.1,
    phaseRoles: {
      plan: 'reviewer-deepseek',
      implement: 'executor-deepseek',
      repair: 'executor-deepseek',
      test: 'executor-deepseek',
      review: 'reviewer-deepseek',
    },
    escalation: { maxFailuresBeforeEscalate: 2, escalateTo: 'executor-codex' },
  },
  {
    id: 'ratio-20',
    name: '20% 省流稳健',
    description: 'Reasonix DeepSeek 批量干活，关键审核交给 Codex CLI 高深度把关',
    targetStrongRatio: 0.2,
    phaseRoles: {
      plan: 'reviewer-deepseek',
      implement: 'executor-deepseek',
      repair: 'executor-deepseek',
      test: 'executor-deepseek',
      review: 'reviewer-codex',
    },
    escalation: { maxFailuresBeforeEscalate: 2, escalateTo: 'executor-codex' },
  },
  {
    id: 'ratio-30',
    name: '30% 核心把关',
    description: '主 AI + Codex CLI 管设计与修错审核，适合中大型改造',
    targetStrongRatio: 0.3,
    phaseRoles: {
      plan: 'manager-host',
      implement: 'executor-deepseek',
      repair: 'executor-codex',
      test: 'executor-deepseek',
      review: 'reviewer-codex',
    },
    escalation: { maxFailuresBeforeEscalate: 2, escalateTo: 'primary-host' },
  },
  {
    id: 'ratio-60',
    name: '60% 强模型主力',
    description: '主力实现用 Codex CLI，审核用 Antigravity Gemini Neon (High)，DeepSeek 补测试',
    targetStrongRatio: 0.6,
    phaseRoles: {
      plan: 'manager-host',
      implement: 'executor-codex',
      repair: 'executor-codex',
      test: 'executor-deepseek',
      review: 'worker-host-pro',
    },
    escalation: { maxFailuresBeforeEscalate: 1, escalateTo: 'primary-host' },
  },
  {
    id: 'ratio-80',
    name: '80% 高难攻坚',
    description: '全链路强模型主导（Gemini Hydrogen/Neon + Codex CLI）',
    targetStrongRatio: 0.8,
    phaseRoles: {
      plan: 'manager-host',
      implement: 'worker-host-flash',
      repair: 'executor-codex',
      test: 'executor-codex',
      review: 'worker-host-pro',
    },
    escalation: { maxFailuresBeforeEscalate: 1, escalateTo: 'primary-host' },
  },
  {
    id: 'mix-cheap-exec-strong-review',
    name: '混搭：便宜执行 + 贵审核',
    description: '执行与反复修错用 Reasonix DeepSeek，最终审核强制由高深度强模型把关',
    targetStrongRatio: 0.25,
    phaseRoles: {
      plan: 'reviewer-deepseek',
      implement: 'executor-deepseek',
      repair: 'executor-deepseek',
      test: 'executor-deepseek',
      review: 'reviewer-codex',
    },
    escalation: { maxFailuresBeforeEscalate: 2, escalateTo: 'worker-host-pro' },
  },
];

const DEFAULT_GOVERNANCE_MODE: GovernanceMode = 'enforce';
const DEFAULT_WARN_TOKENS = 10000;
const DEFAULT_ASK_TOKENS = 18000;
const DEFAULT_BLOCK_TOKENS = 28000;
const DEFAULT_ASK_DIRECT_FILES = 3;
const DEFAULT_BLOCK_DIRECT_FILES = 5;
const GOVERNANCE_MODES: readonly GovernanceMode[] = [
  'off',
  'remind',
  'ask',
  'enforce',
];

/** 遥测总控默认配置：链路追踪 / 0-Token 测评 / 跨会话监控 / 主 AI 监督器与三级治理默认全部开启，可一键关闭 */
export const DEFAULT_TELEMETRY: TelemetryConfig = {
  traceEnabled: true,
  evalEnabled: true,
  crossSessionMonitorEnabled: true,
  supervisorEnabled: true,
  governanceMode: DEFAULT_GOVERNANCE_MODE,
  warnTokens: DEFAULT_WARN_TOKENS,
  askTokens: DEFAULT_ASK_TOKENS,
  blockTokens: DEFAULT_BLOCK_TOKENS,
  askDirectFiles: DEFAULT_ASK_DIRECT_FILES,
  blockDirectFiles: DEFAULT_BLOCK_DIRECT_FILES,
  stopGuardEnabled: true,
  bypassedConversations: [],
};

/** 生命周期保留与低频探测默认配置 */
export const DEFAULT_RETENTION: RetentionConfig = {
  retentionDays: 180,
  expiredAction: 'slim_logs',
  syncDeleteWithHost: true,
  autoProbeHours: 24,
};

/** 全局运行时守卫默认配置 */
export const DEFAULT_RUNTIME: RuntimeGuardConfig = {
  defaultProfileId: 'ratio-10',
  maxConcurrentAgents: 3,
  defaultMaxSteps: 80,
  globalSystemAddon: '',
  pollRunningMs: 1500,
  pollIdleMs: 4000,
  autoNotifyOnFinish: false,
  autoRemindSupervisor: false,
};

/** 节点级自动容错默认配置：最多自动续跑/重试 2 次，耗尽后汇报主 Agent 决策 */
export const DEFAULT_RETRY_POLICY: RetryPolicyConfig = {
  maxAutoRetries: 2,
  autoResumeOnStepLimit: true,
  exhaustedAction: 'report_host',
};

/** 节点级自动容错策略取值范围上限 */
export const MAX_AUTO_RETRIES_LIMIT = 5;

/* ------------------ v1.3.0 流程预设（内置模板 + 个人自定义配置） ------------------ */

/** 非内置（个人自定义）流程预设最大保存套数 */
export const MAX_CUSTOM_WORKFLOW_PRESETS = 5;

/** 默认生效流程预设 ID（v2.1.0：标准研发闭环 standard-dev；老配置的 default-standard 走别名兼容） */
export const DEFAULT_ACTIVE_WORKFLOW_PRESET_ID = 'standard-dev';

/** v2.1.0：内置 5 套标准化可选工作流模式 ID（固定展示顺序，供 AI 启动时自主选型） */
export const BUILTIN_WORKFLOW_PRESET_IDS: readonly string[] = [
  'quick-fix',
  'standard-dev',
  'parallel-swarm',
  'race-compare',
  'audit-only',
] as const;

/** v2.1.0：流程预设兼容别名（旧内置 ID / 对外常用别名 → 标准 5 套 ID） */
export const WORKFLOW_PRESET_ALIASES: Readonly<Record<string, string>> = {
  default: 'standard-dev',
  'default-standard': 'standard-dev',
  'default-race-compare': 'race-compare',
};

/** 流程预设合法阶段（与 PipelinePhase 同口径） */
export const WORKFLOW_PRESET_VALID_PHASES: readonly AgentPhase[] = [
  'plan',
  'implement',
  'repair',
  'test',
  'review',
] as const;

/** 流程预设合法任务拓扑语义 */
export const WORKFLOW_PRESET_VALID_TASK_PATTERNS: readonly TaskPattern[] = [
  'assign',
  'race',
  'handoff',
  'review',
  'rework',
] as const;

/** 内置精选流程预设模板（v2.1.0：升级为 5 套标准化可选工作流谱系） */
export const DEFAULT_WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    id: 'standard-dev',
    name: '标准研发闭环（默认）',
    description: '规划 → 编码 → 测试 → 独立只读审核 → 打回修复；代码改动须「构建检查(build) + 历史回归(regression) + 必要功能/实机验收(functional) + 独立只读审核」，严禁仅凭 build 宣称完成；适用：常规功能开发',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '规划扫描', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '编码实现', taskPattern: 'handoff' },
      { id: 'test', phase: 'test', label: '测试验证', taskPattern: 'handoff' },
      { id: 'review', phase: 'review', label: '独立只读审核', taskPattern: 'review' },
      { id: 'repair', phase: 'repair', label: '打回修复', taskPattern: 'rework' },
    ],
  },
  {
    id: 'quick-fix',
    name: '极速单兵',
    description: '实现(implement/assign) → 0-Token 门禁；适用：单文件小修、简单 Bug、文档改动',
    builtin: true,
    steps: [
      { id: 'implement', phase: 'implement', label: '极速单兵实现', taskPattern: 'assign' },
    ],
  },
  {
    id: 'parallel-swarm',
    name: '并行分工攻坚',
    description:
      '架构拆解 → 多路零重叠并行实现 → 集成测试与门禁 → 独立只读审核 → 打回修复；代码改动须「构建检查(build) + 历史回归(regression) + 必要功能/实机验收(functional) + 独立只读审核」，严禁仅凭 build 宣称完成；适用：跨前后端/多模块中大型迭代',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '架构拆解', taskPattern: 'assign' },
      {
        id: 'implement',
        phase: 'implement',
        label: '多路零重叠并行实现',
        taskPattern: 'assign',
      },
      { id: 'test', phase: 'test', label: '集成测试与门禁', taskPattern: 'handoff' },
      { id: 'review', phase: 'review', label: '独立只读审核', taskPattern: 'review' },
      { id: 'repair', phase: 'repair', label: '打回修复', taskPattern: 'rework' },
    ],
  },
  {
    id: 'race-compare',
    name: '赛马优选',
    description:
      '双路并行赛马实现 → 门禁对比 → 独立审核择优合入；适用：疑难 Bug、关键算法/架构/UI 方案比选',
    builtin: true,
    steps: [
      { id: 'implement', phase: 'implement', label: '双路并行赛马实现', taskPattern: 'race' },
      { id: 'test', phase: 'test', label: '门禁对比', taskPattern: 'handoff' },
      { id: 'review', phase: 'review', label: '独立审核择优合入', taskPattern: 'review' },
    ],
  },
  {
    id: 'audit-only',
    name: '只读深度调研/审计',
    description:
      '多路只读并行扫描 → 独立复核汇总；适用：代码审计、安全排查、故障根因定位，0 文件修改',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '多路只读并行扫描', taskPattern: 'assign' },
      { id: 'review', phase: 'review', label: '独立复核汇总', taskPattern: 'review' },
    ],
  },
];

/** 生成内置流程预设深拷贝（供 Reset 与老配置补齐使用） */
export function createDefaultWorkflowPresets(): WorkflowPreset[] {
  return structuredClone(DEFAULT_WORKFLOW_PRESETS);
}

/** 归一化已持久化的流程预设：缺失/非法项安全剔除，整体缺失时回退内置默认（向后兼容旧 config.json） */
export function normalizeWorkflowPresets(input?: unknown): WorkflowPreset[] {
  if (!Array.isArray(input)) return createDefaultWorkflowPresets();
  const out: WorkflowPreset[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<WorkflowPreset>;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    const steps: WorkflowPresetStep[] = [];
    const stepIds = new Set<string>();
    for (const rawStep of Array.isArray(raw.steps) ? raw.steps : []) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const step = rawStep as Partial<WorkflowPresetStep>;
      const stepId = typeof step.id === 'string' ? step.id.trim() : '';
      const phase = typeof step.phase === 'string' ? step.phase.trim() : '';
      if (!stepId || stepIds.has(stepId)) continue;
      if (!(WORKFLOW_PRESET_VALID_PHASES as readonly string[]).includes(phase)) continue;
      if (
        step.taskPattern !== undefined &&
        !(WORKFLOW_PRESET_VALID_TASK_PATTERNS as readonly string[]).includes(step.taskPattern)
      ) {
        continue;
      }
      stepIds.add(stepId);
      steps.push({
        id: stepId,
        phase: phase as PipelinePhase,
        label: (typeof step.label === 'string' && step.label.trim()) || stepId,
        ...(step.taskPattern ? { taskPattern: step.taskPattern } : {}),
        ...(typeof step.roleId === 'string' && step.roleId.trim()
          ? { roleId: step.roleId.trim() }
          : {}),
        ...(typeof step.enabled === 'boolean' ? { enabled: step.enabled } : {}),
      });
    }
    if (steps.length === 0) continue;
    seen.add(id);
    out.push({
      id,
      name,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(typeof raw.builtin === 'boolean' ? { builtin: raw.builtin } : {}),
      steps,
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    });
  }
  return out.length > 0 ? out : createDefaultWorkflowPresets();
}

/** 解析生效流程预设 ID：候选（含兼容别名）不存在时自动回退第一套预设 ID */
export function resolveActiveWorkflowPresetId(
  presets: WorkflowPreset[],
  candidate?: string,
): string {
  const list = presets.length > 0 ? presets : createDefaultWorkflowPresets();
  const hit = findWorkflowPreset(list, candidate);
  if (hit) return hit.id;
  return list[0].id;
}

/** v2.1.0：按 ID 或兼容别名查找流程预设（仅在传入预设列表中解析，绝不返回列表之外的 ID） */
export function findWorkflowPreset(
  presets: readonly WorkflowPreset[] | undefined,
  candidate?: string,
): WorkflowPreset | undefined {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (!trimmed) return undefined;
  const list = Array.isArray(presets) && presets.length > 0 ? presets : createDefaultWorkflowPresets();
  const direct = list.find((preset) => preset.id === trimmed);
  if (direct) return direct;
  const aliasId = WORKFLOW_PRESET_ALIASES[trimmed.toLowerCase()];
  if (!aliasId) return undefined;
  return list.find((preset) => preset.id === aliasId);
}

/** v2.1.0：将流程预设步骤链渲染为紧凑可读文本（忽略 enabled === false 的禁用步骤） */
export function formatWorkflowPresetStepsChain(
  steps: readonly WorkflowPresetStep[] | undefined,
): string {
  if (!Array.isArray(steps)) return '';
  return steps
    .filter((step) => Boolean(step) && step.enabled !== false)
    .map((step, index) => {
      const pattern = step.taskPattern ? `/${step.taskPattern}` : '';
      return `${index + 1}. ${step.label}(${step.phase}${pattern})`;
    })
    .join(' → ');
}

function formatWorkflowPresetCatalogLine(preset: WorkflowPreset): string {
  const chain = formatWorkflowPresetStepsChain(preset.steps) || '（无启用步骤）';
  const description = preset.description?.trim();
  return `- ${preset.id}（${preset.name}）：${chain}${description ? `｜${description}` : ''}`;
}

/** v2.1.0：构造内置 5 套工作流模式清单（附用户自定义预设），供 AI 启动时自主选型与向用户公示 */
export function formatWorkflowPresetCatalog(
  presets?: readonly WorkflowPreset[],
): string {
  const list =
    Array.isArray(presets) && presets.length > 0
      ? presets
      : createDefaultWorkflowPresets();
  const usable = list.filter(
    (preset) => Boolean(preset) && Boolean(preset.id) && Array.isArray(preset.steps),
  );
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const id of BUILTIN_WORKFLOW_PRESET_IDS) {
    const preset = usable.find((item) => item.id === id);
    if (!preset || seen.has(preset.id)) continue;
    seen.add(preset.id);
    lines.push(formatWorkflowPresetCatalogLine(preset));
  }
  for (const preset of usable) {
    if (seen.has(preset.id)) continue;
    seen.add(preset.id);
    lines.push(formatWorkflowPresetCatalogLine(preset));
  }
  return lines.join('\n');
}

/** 归一化节点级自动容错策略：缺省回退默认值，maxAutoRetries 约束在 0~5 */
export function normalizeRetryPolicy(
  partial?: Partial<RetryPolicyConfig> | null,
): RetryPolicyConfig {
  const p: Partial<RetryPolicyConfig> = partial ?? {};
  const rawRetries =
    typeof p.maxAutoRetries === 'number' && Number.isFinite(p.maxAutoRetries)
      ? Math.trunc(p.maxAutoRetries)
      : DEFAULT_RETRY_POLICY.maxAutoRetries;
  const maxAutoRetries = Math.min(
    Math.max(rawRetries, 0),
    MAX_AUTO_RETRIES_LIMIT,
  );
  return {
    maxAutoRetries,
    autoResumeOnStepLimit:
      typeof p.autoResumeOnStepLimit === 'boolean'
        ? p.autoResumeOnStepLimit
        : DEFAULT_RETRY_POLICY.autoResumeOnStepLimit,
    exhaustedAction: 'report_host',
  };
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  return truncated >= 0 ? truncated : fallback;
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : fallback;
}

function normalizeGovernanceMode(value: unknown): GovernanceMode {
  return typeof value === 'string' &&
    (GOVERNANCE_MODES as readonly string[]).includes(value)
    ? (value as GovernanceMode)
    : DEFAULT_GOVERNANCE_MODE;
}

function normalizeBypassedConversations(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 归一化遥测开关与三级治理阈值：缺省字段回退默认值，已保存的 false 布尔值绝不覆盖 */
export function normalizeTelemetry(
  partial?: Partial<TelemetryConfig> | null,
): TelemetryConfig {
  const p: Partial<TelemetryConfig> = partial ?? {};
  let warnTokens = normalizePositiveInt(p.warnTokens, DEFAULT_WARN_TOKENS);
  let askTokens = normalizePositiveInt(p.askTokens, DEFAULT_ASK_TOKENS);
  let blockTokens = normalizePositiveInt(p.blockTokens, DEFAULT_BLOCK_TOKENS);
  if (!(warnTokens < askTokens && askTokens < blockTokens)) {
    // 阈值组合不满足严格递增时整体回退默认三档，避免产生无法判级的配置
    warnTokens = DEFAULT_WARN_TOKENS;
    askTokens = DEFAULT_ASK_TOKENS;
    blockTokens = DEFAULT_BLOCK_TOKENS;
  }
  const askDirectFiles = normalizePositiveInt(
    p.askDirectFiles,
    DEFAULT_ASK_DIRECT_FILES,
  );
  let blockDirectFiles = normalizePositiveInt(
    p.blockDirectFiles,
    DEFAULT_BLOCK_DIRECT_FILES,
  );
  if (blockDirectFiles < askDirectFiles) {
    // 强拦阈值不得小于审批阈值，否则回退到 askDirectFiles + 2 与 5 的较大值
    blockDirectFiles = Math.max(askDirectFiles + 2, 5);
  }
  return {
    traceEnabled:
      typeof p.traceEnabled === 'boolean'
        ? p.traceEnabled
        : DEFAULT_TELEMETRY.traceEnabled,
    evalEnabled:
      typeof p.evalEnabled === 'boolean'
        ? p.evalEnabled
        : DEFAULT_TELEMETRY.evalEnabled,
    crossSessionMonitorEnabled:
      typeof p.crossSessionMonitorEnabled === 'boolean'
        ? p.crossSessionMonitorEnabled
        : DEFAULT_TELEMETRY.crossSessionMonitorEnabled,
    supervisorEnabled:
      typeof p.supervisorEnabled === 'boolean'
        ? p.supervisorEnabled
        : DEFAULT_TELEMETRY.supervisorEnabled,
    governanceMode: normalizeGovernanceMode(p.governanceMode),
    warnTokens,
    askTokens,
    blockTokens,
    askDirectFiles,
    blockDirectFiles,
    stopGuardEnabled:
      typeof p.stopGuardEnabled === 'boolean'
        ? p.stopGuardEnabled
        : (DEFAULT_TELEMETRY.stopGuardEnabled ?? true),
    bypassedConversations: normalizeBypassedConversations(
      p.bypassedConversations,
    ),
  };
}

/** 归一化生命周期保留配置：缺省字段回退默认值，非法值安全兜底 */
export function normalizeRetention(
  partial?: Partial<RetentionConfig> | null,
): RetentionConfig {
  const p: Partial<RetentionConfig> = partial ?? {};
  const expiredAction: RetentionConfig['expiredAction'] =
    p.expiredAction === 'delete_all' || p.expiredAction === 'slim_logs'
      ? p.expiredAction
      : DEFAULT_RETENTION.expiredAction;
  const lastProbeAt =
    typeof p.lastProbeAt === 'string' && Number.isFinite(Date.parse(p.lastProbeAt))
      ? p.lastProbeAt
      : undefined;
  return {
    retentionDays: normalizeNonNegativeInt(
      p.retentionDays,
      DEFAULT_RETENTION.retentionDays,
    ),
    expiredAction,
    syncDeleteWithHost:
      typeof p.syncDeleteWithHost === 'boolean'
        ? p.syncDeleteWithHost
        : DEFAULT_RETENTION.syncDeleteWithHost,
    autoProbeHours: normalizeNonNegativeInt(
      p.autoProbeHours,
      DEFAULT_RETENTION.autoProbeHours,
    ),
    ...(lastProbeAt ? { lastProbeAt } : {}),
  };
}

/** 归一化全局运行时守卫配置：缺省字段回退默认值，数值做安全区间约束 */
export function normalizeRuntime(
  partial?: Partial<RuntimeGuardConfig> | null,
): RuntimeGuardConfig {
  const p: Partial<RuntimeGuardConfig> = partial ?? {};
  const defaultProfileId =
    typeof p.defaultProfileId === 'string' && p.defaultProfileId.trim()
      ? p.defaultProfileId.trim()
      : DEFAULT_RUNTIME.defaultProfileId;
  const maxConcurrentAgents = Math.min(
    Math.max(
      normalizePositiveInt(p.maxConcurrentAgents, DEFAULT_RUNTIME.maxConcurrentAgents),
      1,
    ),
    50,
  );
  const defaultMaxSteps = Math.min(
    Math.max(
      normalizePositiveInt(p.defaultMaxSteps, DEFAULT_RUNTIME.defaultMaxSteps),
      1,
    ),
    1000,
  );
  const pollRunningMs = Math.min(
    Math.max(
      normalizePositiveInt(p.pollRunningMs, DEFAULT_RUNTIME.pollRunningMs),
      200,
    ),
    60000,
  );
  const pollIdleMs = Math.min(
    Math.max(normalizePositiveInt(p.pollIdleMs, DEFAULT_RUNTIME.pollIdleMs), 200),
    60000,
  );
  const globalSystemAddon =
    typeof p.globalSystemAddon === 'string' ? p.globalSystemAddon : '';
  return {
    defaultProfileId,
    maxConcurrentAgents,
    defaultMaxSteps,
    globalSystemAddon,
    pollRunningMs,
    pollIdleMs,
    autoNotifyOnFinish:
      typeof p.autoNotifyOnFinish === 'boolean'
        ? p.autoNotifyOnFinish
        : DEFAULT_RUNTIME.autoNotifyOnFinish,
    autoRemindSupervisor:
      typeof p.autoRemindSupervisor === 'boolean'
        ? p.autoRemindSupervisor
        : (DEFAULT_RUNTIME.autoRemindSupervisor ?? false),
  };
}

export function createDefaultConfig(): WorkbenchConfig {
  return {
    roles: structuredClone(DEFAULT_ROLES),
    profiles: structuredClone(DEFAULT_PROFILES),
    telemetry: structuredClone(DEFAULT_TELEMETRY),
    retention: structuredClone(DEFAULT_RETENTION),
    runtime: structuredClone(DEFAULT_RUNTIME),
    retryPolicy: structuredClone(DEFAULT_RETRY_POLICY),
    workflowPresets: createDefaultWorkflowPresets(),
    activeWorkflowPresetId: DEFAULT_ACTIVE_WORKFLOW_PRESET_ID,
  };
}
