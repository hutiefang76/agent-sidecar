import type {
  AgentRunRecord,
  CostTier,
  HostTokenSource,
  PipelinePhase,
  PipelineRecord,
  RatioBreakdown,
  RatioProfile,
  RoleSpec,
} from '../shared/types.js';

/** 根据拼好饭档位 + 当前阶段 + 连续失败次数解析应派发的角色（纯函数，0-Token） */
export function resolveRoleForPhase(params: {
  profile: RatioProfile;
  roles: RoleSpec[];
  phase: PipelinePhase;
  consecutiveFailures?: number;
  overrideRoleId?: string;
  /** 当前宿主类型；'codex' 时自动避免再起 codex 子进程（防套娃 401 / 审批冲突） */
  hostKind?: string;
}): { role: RoleSpec; escalated: boolean; escalateToPrimaryHost: boolean } {
  const {
    profile,
    roles,
    phase,
    consecutiveFailures = 0,
    overrideRoleId,
    hostKind,
  } = params;
  const byId = new Map(roles.map((r) => [r.id, r]));

  if (overrideRoleId) {
    const explicit = byId.get(overrideRoleId);
    if (explicit) {
      return { role: explicit, escalated: false, escalateToPrimaryHost: false };
    }
  }

  const isCodexHost = hostKind === 'codex';

  /**
   * Codex 宿主防套娃：目标角色仍指向 Codex CLI 适配器时自动改派低成本 DeepSeek 角色。
   * review/plan 阶段优先 reviewer-deepseek，其余阶段优先 executor-deepseek，找不到再回退 executor-dsh。
   */
  const avoidNestedCodex = (role: RoleSpec): RoleSpec => {
    if (!isCodexHost || role.modelConfig.adapter !== 'codex') return role;
    const candidateIds =
      phase === 'review' || phase === 'plan'
        ? ['reviewer-deepseek', 'executor-deepseek', 'executor-dsh']
        : ['executor-deepseek', 'executor-dsh'];
    for (const candidateId of candidateIds) {
      const candidate = byId.get(candidateId);
      if (candidate && candidate.modelConfig.adapter !== 'codex') {
        return candidate;
      }
    }
    return role;
  };

  const baseRoleId = profile.phaseRoles[phase] ?? profile.phaseRoles.implement;
  const baseRole = byId.get(baseRoleId) ?? roles[0];

  if (consecutiveFailures >= profile.escalation.maxFailuresBeforeEscalate) {
    const escalateTo = profile.escalation.escalateTo;
    // Codex 宿主下连败升级不再套一层 Codex 子进程，直接交回当前 Codex 宿主自己处理
    if (
      escalateTo === 'primary-host' ||
      (isCodexHost && escalateTo === 'executor-codex')
    ) {
      const hostRole = byId.get('manager-host') ?? baseRole;
      return { role: hostRole, escalated: true, escalateToPrimaryHost: true };
    }
    const target =
      byId.get(escalateTo) ??
      (baseRole.fallbackRoleId ? byId.get(baseRole.fallbackRoleId) : undefined);
    if (target && target.id !== baseRole.id) {
      return {
        role: avoidNestedCodex(target),
        escalated: true,
        escalateToPrimaryHost: false,
      };
    }
  }

  return {
    role: avoidNestedCodex(baseRole),
    escalated: false,
    escalateToPrimaryHost: false,
  };
}

/** 计算拼好饭实测占比：优先按真实 Token，Token 尚未上报时按步数权重估算 */
export function computeRatioBreakdown(
  pipeline: PipelineRecord,
  agents: AgentRunRecord[],
  profile: RatioProfile,
): RatioBreakdown {
  const primaryHostTokens =
    pipeline.primaryHostMetrics.inputTokens +
    pipeline.primaryHostMetrics.outputTokens;
  let strongTokens = primaryHostTokens;
  let standardTokens = 0;
  let cheapTokens = 0;
  let strongSteps = pipeline.primaryHostMetrics.steps;
  let cheapSteps = 0;

  const modelBuckets = new Map<
    string,
    { model: string; costTier: CostTier; tokens: number; steps: number }
  >();

  if (strongTokens > 0 || strongSteps > 0) {
    modelBuckets.set(`primary-host:${pipeline.hostKind}`, {
      model: `主AI (${pipeline.hostKind})`,
      costTier: 'strong',
      tokens: strongTokens,
      steps: strongSteps,
    });
  }

  for (const agent of agents) {
    const tokens = agent.metrics.inputTokens + agent.metrics.outputTokens;
    const steps = Math.max(agent.metrics.steps, agent.status === 'queued' ? 0 : 1);

    if (agent.costTier === 'strong') {
      strongTokens += tokens;
      strongSteps += steps;
    } else if (agent.costTier === 'standard') {
      standardTokens += tokens;
      strongSteps += Math.round(steps * 0.5);
      cheapSteps += Math.round(steps * 0.5);
    } else {
      cheapTokens += tokens;
      cheapSteps += steps;
    }

    const key = `${agent.adapter}:${agent.model}:${agent.costTier}`;
    const bucket = modelBuckets.get(key) ?? {
      model: `${agent.model} (${agent.adapter})`,
      costTier: agent.costTier,
      tokens: 0,
      steps: 0,
    };
    bucket.tokens += tokens;
    bucket.steps += steps;
    modelBuckets.set(key, bucket);
  }

  const totalTokens = strongTokens + standardTokens + cheapTokens;
  const totalSteps = strongSteps + cheapSteps;

  // 若尚无真实 Token 数据，用步数比例兜底展示，避免进度条全 0
  const actualStrongRatio =
    totalTokens > 0
      ? (strongTokens + standardTokens * 0.5) / totalTokens
      : totalSteps > 0
        ? strongSteps / totalSteps
        : 0;

  const byModel = Array.from(modelBuckets.values())
    .map((b) => ({
      ...b,
      share:
        totalTokens > 0
          ? b.tokens / totalTokens
          : totalSteps > 0
            ? b.steps / totalSteps
            : 0,
    }))
    .sort((a, b) => b.share - a.share);

  const overBudget =
    actualStrongRatio > profile.targetStrongRatio + 0.08 ||
    (profile.strongTokenSoftCap !== undefined &&
      strongTokens > profile.strongTokenSoftCap);

  const savedRatio =
    totalTokens > 0 ? (standardTokens + cheapTokens) / totalTokens : 0;
  const hostTokenSource: HostTokenSource =
    pipeline.primaryHostTokenSource ??
    (primaryHostTokens > 0 ? 'mcp_baseline' : 'unlinked');
  const hostCacheHitRate = pipeline.primaryHostMetrics.cacheHitRate;

  return {
    targetStrongRatio: profile.targetStrongRatio,
    actualStrongRatio: Number(actualStrongRatio.toFixed(4)),
    strongTokens,
    standardTokens,
    cheapTokens,
    totalTokens,
    strongSteps,
    cheapSteps,
    byModel,
    overBudget,
    primaryHostTokens,
    ...(pipeline.primaryHostSessionTotalTokens !== undefined
      ? { sessionTotalHostTokens: pipeline.primaryHostSessionTotalTokens }
      : {}),
    savedRatio,
    hostTokenSource,
    ...(typeof hostCacheHitRate === 'number' ? { hostCacheHitRate } : {}),
    hostKind: pipeline.hostKind,
  };
}
