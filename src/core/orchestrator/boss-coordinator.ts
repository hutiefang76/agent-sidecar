import crypto from 'node:crypto';
import type {
  AgentEvent,
  AgentRunRecord,
  AgentRunStatus,
  BossMessageRecord,
  BossSessionState,
  PipelineRecord,
  RoleSpec,
  RuntimeGuardConfig,
} from '../../shared/types.js';
import { assignAgentDisplayName, fallbackDisplayNameForAgent, ROLE_NAME_POOLS } from '../naming.js';

/* ------------------ 内部主 Agent（项目经理-Max / Boss）纯函数与助手 ------------------ */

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
 * v1.6.0：内部主 Agent 默认拟人名（未激活真实 Boss 时固定为 项目经理-Max），
 * 与 DAG 中 internal_boss 虚拟节点的展示名保持同一真源口径。
 */
export function defaultInternalBossDisplayName(): string {
  const pool = ROLE_NAME_POOLS.boss;
  return `${pool.prefix}-${pool.names[0] ?? 'Max'}`;
}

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
export function extractBossMemorySummary(markdown: string): string {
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

/** 生成内部主 Agent 消息 ID */
export function nextBossMessageId(): string {
  return `boss-msg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}

/** 选择内部主 Agent 可用的只读本地角色：默认 reviewer-deepseek，过滤 host-delegated */
export function pickBossRoleFromConfig(params: {
  roles: RoleSpec[];
  getAdapter: (adapterId: string) => { executionMode?: string } | undefined;
  roleId?: string;
}): RoleSpec | undefined {
  const preferredId = (params.roleId && params.roleId.trim()) || 'reviewer-deepseek';
  const ordered: RoleSpec[] = [];
  const push = (role: RoleSpec | undefined): void => {
    if (!role) return;
    if (ordered.some((item) => item.id === role.id)) return;
    ordered.push(role);
  };
  push(params.roles.find((role) => role.id === preferredId));
  push(params.roles.find((role) => role.id === 'reviewer-deepseek'));
  for (const role of params.roles) push(role);
  for (const role of ordered) {
    const adapter = params.getAdapter(role.modelConfig.adapter);
    if (adapter && adapter.executionMode !== 'host-delegated') return role;
  }
  return undefined;
}

/** 构造内部主 Agent 只读角色（强制 read-only 并注入精简清晰的多轮沟通/派单/升级指令） */
export function buildBossRole(baseRole: RoleSpec, runtime: RuntimeGuardConfig): RoleSpec {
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

/** 构造内部主 Agent 多轮对话 prompt（注入已有需求记忆与人类最新消息） */
export function buildBossConversationPrompt(params: {
  memory?: string;
  humanMessage: string;
}): string {
  const memory = params.memory;
  return [
    '# 内部主 Agent 多轮对话',
    '请严格只读，与人类多轮澄清需求；不要直接修改任何代码或文件。',
    ...(memory ? [`## 已有需求与进展记忆\n${memory.slice(0, 1500)}`] : []),
    `## 人类最新消息\n${params.humanMessage}`,
  ].join('\n\n');
}

/** 生成初始 boss 会话状态（首次对话/首次派单共用） */
export function createIdleBossState(params: {
  pipelineId: string;
  role?: RoleSpec;
  fallbackRoleId: string;
  nowIso?: string;
  includeUpdatedAtFirst?: boolean;
}): BossSessionState {
  const updatedAt = params.nowIso ?? new Date().toISOString();
  return {
    pipelineId: params.pipelineId,
    roleId: params.role?.id ?? params.fallbackRoleId,
    model: params.role?.modelConfig.model ?? '',
    status: 'idle',
    messages: [],
    updatedAt,
  };
}

/** 创建内部主 Agent 子 Agent 记录（首轮对话） */
export function createBossAgentRecord(params: {
  pipeline: PipelineRecord;
  role: RoleSpec;
  adapter: {
    id: string;
    executionMode: AgentRunRecord['executionMode'];
  };
  compiled: {
    compiledPrompt: string;
    resolvedSkills: string[];
    resolvedMcpHints: string[];
  };
  humanMessage: string;
  nowIso: string;
  existingNames: string[];
  harness: string;
  allowHumanChat: boolean;
}): AgentRunRecord {
  const { pipeline, role, adapter } = params;
  return {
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
    compiledPrompt: params.compiled.compiledPrompt,
    injectedSkills: params.compiled.resolvedSkills,
    injectedMcpHints: params.compiled.resolvedMcpHints,
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
    metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
    displayName: assignAgentDisplayName({
      isInternalBoss: true,
      roleId: role.id,
      roleLabel: role.label,
      archetype: role.archetype,
      phase: 'plan',
      existingNames: params.existingNames,
    }),
    harness: params.harness,
    allowHumanChat: params.allowHumanChat,
    isInternalBoss: true,
  };
}

/** 归一化历史 bossAgent 的拟人名 / 引擎名 / 对话权限字段（不落盘，由调用方保存） */
export function normalizeBossAgentIdentity(params: {
  agent: AgentRunRecord;
  existingNames: string[];
  harness: string;
  allowHumanChat: boolean;
}): void {
  const { agent } = params;
  // v1.1.0：兼容历史 boss-state.json 中的 bossAgentId（补齐内部主 Agent 标记与拟人化名）
  agent.isInternalBoss = true;
  if (!agent.displayName || !agent.displayName.trim()) {
    agent.displayName = fallbackDisplayNameForAgent(
      { ...agent, isInternalBoss: true },
      params.existingNames,
    );
  }
  if (!agent.harness || !agent.harness.trim()) {
    agent.harness = params.harness;
  }
  if (agent.allowHumanChat === undefined) {
    agent.allowHumanChat = params.allowHumanChat;
  }
}

/** 从事件列表中提取内部主 Agent 最新一轮回复文本 */
export function selectAgentReplyFromEvents(params: {
  agentId: string;
  sinceIso: string;
  events: AgentEvent[];
  agentError?: string;
  summary?: string;
}): string {
  const direct = typeof params.summary === 'string' ? params.summary.trim() : '';
  if (direct) return direct;
  const events = params.events.filter(
    (ev) =>
      ev.agentId === params.agentId &&
      ev.kind === 'assistant_msg' &&
      ev.ts >= params.sinceIso &&
      typeof ev.text === 'string' &&
      ev.text.trim().length > 0,
  );
  const last = events[events.length - 1];
  if (last?.text?.trim()) return last.text.trim();
  if (params.agentError?.trim()) return params.agentError.trim();
  return '';
}

/** 生成未显式传入 prompt 时的内部主 Agent 派单任务说明 */
export function buildBossDispatchPrompt(params: {
  memory?: string;
  messages: BossMessageRecord[];
}): string {
  const memory = (params.memory ?? '').trim();
  const recentMessages = params.messages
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

/** 生成 boss-memory.md 的 Markdown 正文（需求与进展摘要 + 最新对话要点） */
export function buildBossMemoryMarkdown(params: {
  pipeline: PipelineRecord;
  boss: BossSessionState;
  existing: string;
  newSummary?: string;
  ts: string;
}): string {
  const previousSummary = extractBossMemorySummary(params.existing);
  const summary =
    (params.newSummary && params.newSummary.trim()) || previousSummary || '';
  const recent = params.boss.messages.slice(-12).map((message) => {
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
    `- 流水线：${params.pipeline.id}（${params.pipeline.title}）`,
    `- 更新时间：${params.ts}`,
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
  return lines.join('\n');
}

/** 汇总自治闭环完成后的单行摘要（回写 boss 消息与记忆） */
export function buildBossLoopSummary(params: {
  pipeline: PipelineRecord;
  loopResult: AutonomousLoopResult;
  agents: AgentRunRecord[];
}): string {
  const { pipeline, loopResult } = params;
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
  const latestAgent = params.agents[params.agents.length - 1];
  const latestNote = latestAgent?.summary?.trim();
  if (latestNote) {
    summaryParts.push(`最新子 Agent 结论=${latestNote.slice(0, 400)}`);
  }
  return summaryParts.join('；');
}

/** 解析内部主 Agent 回复文本（空回复时按终态给出兜底文案） */
export function resolveBossReplyText(outcome: {
  replyText: string;
  status: AgentRunStatus;
  error?: string;
}): string {
  return (
    outcome.replyText.trim() ||
    (outcome.status === 'completed'
      ? '（内部主 Agent 未返回文本）'
      : `内部主 Agent 执行失败：${outcome.error ?? outcome.status}`)
  );
}

/** 构造内部主 Agent 回复消息记录 */
export function buildBossReplyMessage(params: {
  parsed: ParsedBossDirectives;
  replyText: string;
  shouldAutoDispatch: boolean;
  ts: string;
}): BossMessageRecord {
  return {
    id: nextBossMessageId(),
    from: 'boss',
    text: params.replyText,
    ts: params.ts,
    ...(params.shouldAutoDispatch ? { dispatched: true } : {}),
    ...(params.parsed.escalateReason && !params.shouldAutoDispatch
      ? { escalatedToHost: true }
      : {}),
  };
}

/** 归一化内部主 Agent 回复后的状态流转决策（纯函数，不修改状态） */
export function resolveBossReplyActions(
  parsed: ParsedBossDirectives,
  autoDispatch?: boolean,
): {
  shouldAutoDispatch: boolean;
  status: 'running_loop' | 'needs_host_review' | 'idle';
  escalate: boolean;
  dispatchDisabledNotice: boolean;
} {
  const shouldAutoDispatch = Boolean(parsed.dispatchSpec) && autoDispatch !== false;
  if (shouldAutoDispatch) {
    return {
      shouldAutoDispatch: true,
      status: 'running_loop',
      escalate: false,
      dispatchDisabledNotice: false,
    };
  }
  if (parsed.escalateReason) {
    return {
      shouldAutoDispatch: false,
      status: 'needs_host_review',
      escalate: true,
      dispatchDisabledNotice: false,
    };
  }
  return {
    shouldAutoDispatch: false,
    status: 'idle',
    escalate: false,
    dispatchDisabledNotice: Boolean(parsed.dispatchSpec) && autoDispatch === false,
  };
}
