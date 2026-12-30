import type {
  AgentRunRecord,
  HostKind,
  PipelineRecord,
} from '../../shared/types.js';
import {
  isAntigravityConversationRunning,
  lookupAntigravityConversationTitle,
  refreshAntigravityConversationTitles,
  resolveHostConversationTitle,
} from '../host-probe.js';
import {
  isAgentEffectivelyRunning,
  type EffectiveRunningOptions,
} from './digest-builder.js';

/* ------------------ 宿主识别 / 会话标题 / 自动聚焦与跟随目标解析（0-Token 纯函数） ------------------ */

/** 检测当前宿主 Harness（读取 process.env 或显式传入环境字典；Antigravity 优先，其次 Codex；无法识别返回 undefined） */
export function detectCurrentHostKind(
  env: Record<string, string | undefined> = process.env,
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

/** 后台轻量刷新 Antigravity 官方对话标题（60 秒 TTL 节流，0 阻塞） */
export function refreshAntigravityConversationTitlesInBackground(): void {
  void refreshAntigravityConversationTitles();
}

/** 流水线当前是否正在运行：Antigravity 官方 runState=RUNNING 或仍含活跃 running 子 Agent */
export function isPipelineRunningNow(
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
 * 规范化子 Agent 运行态（只读副本，不回写磁盘）：
 * 跨进程遗留在磁盘上、非本进程 activeHandles 管理且超过 5 分钟无更新的 running 节点降级为 paused，
 * 避免多小时前已退出/崩溃的僵尸 running 被 UI 和统计误算为活跃运行中。
 */
export function normalizeAgentsRunningStatus(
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

/**
 * 自动聚焦最优流水线（未显式指定 pipelineId 时）：
 * ① 同当前 Harness 中正在运行的最近流水线（Antigravity RUN_STATE_RUNNING 或含 running 子 Agent）；
 * ② 其次同当前 Harness 下 updatedAt 最新的流水线；
 * ③ 若同 Harness 没有任何流水线，兜底全局最近更新的流水线。
 * 仅在候选列表为空（系统里真的一条流水线都没有）时返回 undefined。
 */
export function selectBestPipelineForCurrentHost(
  candidates: PipelineRecord[],
  opts: {
    currentHost?: HostKind;
    agentsByPipeline?: Map<string, AgentRunRecord[]>;
    activeAgentIds?: ReadonlySet<string>;
    nowMs?: number;
  } = {},
): PipelineRecord | undefined {
  if (candidates.length === 0) return undefined;
  const nowMs = opts.nowMs ?? Date.now();
  const activeAgentIds = opts.activeAgentIds ?? new Set<string>();
  const agentsByPipeline = opts.agentsByPipeline ?? new Map<string, AgentRunRecord[]>();
  const runningOpts: EffectiveRunningOptions = { activeAgentIds, nowMs };
  const sorted = [...candidates].sort((a, b) =>
    (b.updatedAt || '').localeCompare(a.updatedAt || ''),
  );
  const currentHost = opts.currentHost;
  if (currentHost) {
    const sameHost = sorted.filter((pipeline) =>
      (pipeline.hostKind ?? '').trim().toLowerCase().includes(currentHost),
    );
    if (sameHost.length > 0) {
      const running = sameHost.find((pipeline) =>
        isPipelineRunningNow(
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

/** 归一化 URL 查询参数 followHost（小写去空白） */
export function normalizeFollowHostOption(value?: string): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** 流水线宿主是否匹配跟随目标 host（归一化后按 hostKind 精确 / 前缀变体包含匹配） */
export function pipelineMatchesFollowHost(
  pipeline: PipelineRecord,
  followHost: string,
): boolean {
  const host = normalizeFollowHostOption(followHost);
  if (!host) return true;
  const kind = (pipeline.hostKind ?? '').trim().toLowerCase();
  if (!kind) return false;
  return kind === host || kind.includes(host);
}

/**
 * 解析右侧同屏自动跟随参数（?host=codex&follow=1 与 ?host=codex 等价）：
 * - 显式传入合法宿主（codex / antigravity）即进入严格宿主跟随，绝不允许回退到其他宿主；
 * - 仅当 follow 显式为 false / 0 时才关闭跟随（向后兼容 ?host=codex&follow=0）；
 * - 非法 host 一律不启用跟随。
 */
export function resolveFollowHostParam(
  hostRaw: string,
  followRaw: string,
): 'codex' | 'antigravity' | undefined {
  const host = normalizeFollowHostOption(hostRaw);
  if (host !== 'codex' && host !== 'antigravity') return undefined;
  const follow = normalizeFollowHostOption(followRaw);
  if (follow === '0' || follow === 'false') return undefined;
  return host;
}

/** 解析本次快照作用域宿主会话 ID（未显式传 conversationId 时可由 pipelineId 反查） */
export function resolveScopedConversationId(params: {
  allPipelines: PipelineRecord[];
  pipelineId?: string;
  conversationId?: string;
  followHost: string;
}): string | undefined {
  let scopedConversationId = params.conversationId;
  if (!scopedConversationId && params.pipelineId && !params.followHost) {
    const target = params.allPipelines.find((p) => p.id === params.pipelineId);
    if (target?.hostConversationId) {
      scopedConversationId = target.hostConversationId;
    }
  }
  return scopedConversationId;
}

/** 按会话与 followHost 过滤候选流水线；followHost 存在时严格限定在该宿主流水线范围内（跨会话跟随，绝不混入其他宿主） */
export function filterPipelinesForScope(
  allPipelines: PipelineRecord[],
  scopedConversationId: string | undefined,
  followHost: string,
): PipelineRecord[] {
  const normalizedHost = normalizeFollowHostOption(followHost);
  if (normalizedHost) {
    return allPipelines.filter((p) => pipelineMatchesFollowHost(p, normalizedHost));
  }
  if (scopedConversationId) {
    return allPipelines.filter((p) => p.hostConversationId === scopedConversationId);
  }
  return allPipelines;
}

/** followHost 模式：忽略固定 pipelineId，优先该 host 下含运行中子 Agent 的流水线，其次 updatedAt 最新 */
export function resolveFollowTargetPipeline(
  pipelines: PipelineRecord[],
  agentsByPipeline: Map<string, AgentRunRecord[]>,
  activeAgentIds?: ReadonlySet<string>,
  nowMs?: number,
): PipelineRecord | undefined {
  const selectionOpts: EffectiveRunningOptions = {
    ...(activeAgentIds ? { activeAgentIds } : {}),
    ...(nowMs !== undefined ? { nowMs } : {}),
  };
  const sortedFollow = [...pipelines].sort((a, b) =>
    (b.updatedAt || '').localeCompare(a.updatedAt || ''),
  );
  const runningFollow = sortedFollow.find((pipeline) =>
    isPipelineRunningNow(
      pipeline,
      agentsByPipeline.get(pipeline.id) ?? [],
      selectionOpts,
    ),
  );
  return runningFollow ?? sortedFollow[0];
}

/** 解析快照目标流水线（显式 pipelineId 优先 → followHost 跟随 → 同 Harness 自动聚焦） */
export function resolveSnapshotFocus(params: {
  pipelines: PipelineRecord[];
  pipelineId?: string;
  followHost: string;
  strictSessionScope: boolean;
  agentsByPipeline: Map<string, AgentRunRecord[]>;
  activeAgentIds?: ReadonlySet<string>;
  nowMs?: number;
  currentHost?: HostKind;
}): PipelineRecord | undefined {
  const followHost = params.followHost;
  const explicitPipeline =
    !followHost && params.pipelineId
      ? params.pipelines.find((p) => p.id === params.pipelineId)
      : undefined;
  let active: PipelineRecord | undefined = explicitPipeline;
  if (!active && followHost) {
    // 严格宿主隔离：即使调用方传入未按 host 过滤的列表，也只在该 host 内选择；该 host 无流水线时返回空，绝不回退其他宿主
    const hostPipelines = params.pipelines.filter((p) =>
      pipelineMatchesFollowHost(p, followHost),
    );
    active = resolveFollowTargetPipeline(
      hostPipelines,
      params.agentsByPipeline,
      params.activeAgentIds,
      params.nowMs,
    );
  }
  if (!active && !followHost) {
    active =
      params.pipelineId && params.strictSessionScope
        ? undefined
        : selectBestPipelineForCurrentHost(params.pipelines, {
            ...(params.currentHost ? { currentHost: params.currentHost } : {}),
            agentsByPipeline: params.agentsByPipeline,
            ...(params.activeAgentIds ? { activeAgentIds: params.activeAgentIds } : {}),
            ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
          });
  }
  return active;
}

/**
 * v1.1.0：对缺失或 UUID 形状的宿主会话标题动态补全（真实标题解析带 30s 缓存，拿到新标题才写回磁盘）。
 */
export function resolvePipelineHostTitle(params: {
  pipeline: PipelineRecord;
  brainRoot?: string;
  codexSessionsRoot?: string;
}): string | undefined {
  return resolveHostConversationTitle({
    hostKind: params.pipeline.hostKind,
    conversationId: params.pipeline.hostConversationId,
    cwd: params.pipeline.cwd,
    existingTitle: params.pipeline.hostConversationTitle,
    ...(params.codexSessionsRoot
      ? { codexSessionsRoot: params.codexSessionsRoot }
      : {}),
    ...(params.brainRoot ? { antigravityBrainRoot: params.brainRoot } : {}),
  });
}

/**
 * v1.5.1：Antigravity 官方真实标题覆盖同主会话下所有流水线，
 * 确保总控树状视图与工作台顶栏统一呈现与左侧对话列表一致的真实主会话名称。
 */
export function applyAntigravityOfficialTitles(pipelines: PipelineRecord[]): void {
  for (const pipeline of pipelines) {
    if (!pipeline.hostKind?.toLowerCase().includes('antigravity')) continue;
    const officialTitle = lookupAntigravityConversationTitle(
      pipeline.hostConversationId,
    );
    if (officialTitle) pipeline.hostConversationTitle = officialTitle;
  }
}
