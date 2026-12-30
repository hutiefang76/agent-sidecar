import React, { useMemo } from 'react';
import type { AgentRunRecord, PipelineRecord } from '../../src/shared/types.js';
import { normalizeNodeStatus } from '../dag-layout.js';

/* ------------------ v2.1.0 工作流编排公示条（Workflow Plan Strip） ------------------ */

/** v2.1.0 流水线可选携带的工作流编排字段（旧历史流水线无此字段时保持干净隐藏） */
export interface PipelineWorkflowExtras {
  workflowPresetId?: string;
  workflowPresetName?: string;
  workflowReason?: string;
  workflowSteps?: ReadonlyArray<unknown>;
}

/** v2.1.0 内置工作流谱系展示元数据（图标 / 名称 / 适用场景） */
export type WorkflowPresetMetaKey =
  | 'solo'
  | 'standard'
  | 'parallel'
  | 'race'
  | 'audit'
  | 'custom';

export interface WorkflowPresetMeta {
  key: WorkflowPresetMetaKey;
  icon: string;
  defaultName: string;
  scenario: string;
}

const WORKFLOW_PRESET_META_LIST: ReadonlyArray<
  WorkflowPresetMeta & { pattern: RegExp }
> = [
  {
    key: 'solo',
    icon: '⚡',
    defaultName: '极速单兵',
    scenario: '单兵直推的极速路径，跳过冗余阶段，适合小修小改与明确单点任务',
    pattern: /极速|单兵|快修|轻量|solo|speed|fast|quick/i,
  },
  {
    key: 'standard',
    icon: '🧭',
    defaultName: '标准研发闭环',
    scenario: '规划 → 实现 → 测试 → 独立只读审核 → 打回修复，适合常规功能开发',
    pattern: /标准|闭环|默认|standard|default/i,
  },
  {
    key: 'parallel',
    icon: '🔀',
    defaultName: '并行分工攻坚',
    scenario: '先拆解再并行分工实现，统一收口验收，适合可切分的中大型任务',
    pattern: /并行|分工|攻坚|parallel|split|swarm/i,
  },
  {
    key: 'race',
    icon: '🏁',
    defaultName: '赛马优选',
    scenario: '多路赛马并行实现、对比择优收口，适合方案不确定需比稿的任务',
    pattern: /赛马|择优|对比|race/i,
  },
  {
    key: 'audit',
    icon: '🔍',
    defaultName: '只读深度审计',
    scenario: '只读扫描、独立复核不落改动，适合安全审计、故障复盘与代码体检',
    pattern: /只读|审计|体检|巡检|audit|readonly|read-only/i,
  },
];

/** 根据预设 ID / 名称解析工作流派系展示元数据（未知预设安全回退自定义样式） */
export function resolveWorkflowPresetMeta(
  presetId?: string,
  presetName?: string,
): WorkflowPresetMeta {
  const haystack = `${presetName ?? ''} ${presetId ?? ''}`;
  if (haystack.trim()) {
    const matched = WORKFLOW_PRESET_META_LIST.find((item) =>
      item.pattern.test(haystack),
    );
    if (matched) {
      return {
        key: matched.key,
        icon: matched.icon,
        defaultName: matched.defaultName,
        scenario: matched.scenario,
      };
    }
  }
  return {
    key: 'custom',
    icon: '🧩',
    defaultName: '自定义工作流',
    scenario: '按当前流程预设编排执行的组合工作流',
  };
}

export type WorkflowPlanStepStatus = 'completed' | 'running' | 'failed' | 'pending';

export interface WorkflowPlanStepView {
  key: string;
  label: string;
  phase?: string;
  status: WorkflowPlanStepStatus;
}

export interface WorkflowPlanSummary {
  presetId?: string;
  presetName: string;
  meta: WorkflowPresetMeta;
  reason?: string;
  steps: WorkflowPlanStepView[];
}

const PHASE_LABELS: Record<string, string> = {
  plan: '规划',
  implement: '实现',
  repair: '修复',
  test: '测试',
  review: '评审',
};

function phaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? phase;
}

function normalizeWorkflowStepStatus(
  raw: unknown,
): WorkflowPlanStepStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (
    ['completed', 'complete', 'done', 'passed', 'pass', 'success', 'succeeded', 'finished'].includes(
      value,
    )
  ) {
    return 'completed';
  }
  if (
    ['running', 'active', 'in_progress', 'doing', 'executing', 'started', 'waiting_host'].includes(
      value,
    )
  ) {
    return 'running';
  }
  if (['failed', 'fail', 'error', 'aborted', 'rejected', 'timeout'].includes(value)) {
    return 'failed';
  }
  if (['pending', 'queued', 'todo', 'waiting', 'idle'].includes(value)) {
    return 'pending';
  }
  return undefined;
}

/** 依据当前流水线已存在的 agents 阶段（phase / taskGroup）推导计划步骤状态 */
function deriveWorkflowStepStatusFromAgents(
  step: { id?: string; phase?: string; label?: string },
  agents: AgentRunRecord[],
): WorkflowPlanStepStatus | undefined {
  if (!Array.isArray(agents) || agents.length === 0) return undefined;
  const matched = agents.filter((agent) => {
    if (!agent) return false;
    if (step.id && agent.taskGroup === step.id) return true;
    if (step.phase && agent.phase === step.phase) return true;
    return false;
  });
  if (matched.length === 0) return undefined;
  let hasRunning = false;
  let hasFailed = false;
  let completed = 0;
  for (const agent of matched) {
    const canonical = normalizeNodeStatus(agent.status);
    if (canonical === 'running' || canonical === 'waiting_host') hasRunning = true;
    else if (canonical === 'failed') hasFailed = true;
    else if (canonical === 'completed') completed += 1;
  }
  if (hasRunning) return 'running';
  if (hasFailed) return 'failed';
  if (completed === matched.length) return 'completed';
  return 'pending';
}

/** 读取流水线工作流编排信息并组装公示条视图模型；旧流水线无任何工作流字段时返回 null */
export function resolveWorkflowPlanSummary(
  pipeline?: PipelineRecord | null,
  agents: AgentRunRecord[] = [],
): WorkflowPlanSummary | null {
  if (!pipeline) return null;
  const extras = pipeline as unknown as PipelineWorkflowExtras;
  const presetId =
    typeof extras.workflowPresetId === 'string' ? extras.workflowPresetId.trim() : '';
  const presetName =
    typeof extras.workflowPresetName === 'string'
      ? extras.workflowPresetName.trim()
      : '';
  const reason =
    typeof extras.workflowReason === 'string' ? extras.workflowReason.trim() : '';
  const rawSteps = Array.isArray(extras.workflowSteps) ? extras.workflowSteps : [];

  const steps: WorkflowPlanStepView[] = [];
  rawSteps.forEach((raw, index) => {
    let stepId: string | undefined;
    let phase: string | undefined;
    let label = '';
    let explicitStatus: WorkflowPlanStepStatus | undefined;
    if (typeof raw === 'string') {
      label = raw.trim();
    } else if (raw && typeof raw === 'object') {
      const record = raw as Record<string, unknown>;
      stepId =
        typeof record.id === 'string' && record.id.trim()
          ? record.id.trim()
          : undefined;
      phase =
        typeof record.phase === 'string' && record.phase.trim()
          ? record.phase.trim()
          : undefined;
      const rawLabel = record.label ?? record.title ?? record.name;
      label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
      explicitStatus =
        normalizeWorkflowStepStatus(record.status) ??
        normalizeWorkflowStepStatus(record.state);
      if (!explicitStatus && typeof record.completed === 'boolean') {
        explicitStatus = record.completed ? 'completed' : undefined;
      }
      if (!explicitStatus && typeof record.done === 'boolean') {
        explicitStatus = record.done ? 'completed' : undefined;
      }
    }
    if (!label && phase) label = phaseLabel(phase);
    if (!label) label = `步骤 ${index + 1}`;
    const status =
      explicitStatus ??
      deriveWorkflowStepStatusFromAgents({ id: stepId, phase, label }, agents) ??
      'pending';
    steps.push({
      key: stepId ? `${index + 1}-${stepId}` : `${index + 1}-${label}`,
      label,
      ...(phase ? { phase } : {}),
      status,
    });
  });

  if (!presetName && !presetId && steps.length === 0) return null;
  const meta = resolveWorkflowPresetMeta(presetId, presetName);
  return {
    ...(presetId ? { presetId } : {}),
    presetName: presetName || meta.defaultName,
    meta,
    ...(reason ? { reason } : {}),
    steps,
  };
}

const WORKFLOW_PLAN_STATUS_LABELS: Record<WorkflowPlanStepStatus, string> = {
  completed: '已完成',
  running: '进行中',
  failed: '异常',
  pending: '待执行',
};

/** v2.1.0 工作台 DAG 流程图顶部「工作流编排公示条」：纯展示、不撑高画布，旧流水线保持干净隐藏 */
export function WorkflowPlanStrip({
  pipeline,
  agents,
}: {
  pipeline?: PipelineRecord;
  agents: AgentRunRecord[];
}): React.ReactElement | null {
  const summary = useMemo(
    () => resolveWorkflowPlanSummary(pipeline, agents),
    [pipeline, agents],
  );
  if (!summary) return null;
  const doneCount = summary.steps.filter((step) => step.status === 'completed').length;
  const runningCount = summary.steps.filter((step) => step.status === 'running').length;
  return (
    <div
      className={`wf-plan-strip wf-plan-tone-${summary.meta.key}`}
      role="group"
      aria-label={`工作流编排：${summary.presetName}`}
    >
      <span
        className="wf-plan-badge"
        title={`${summary.meta.icon} ${summary.presetName} · ${summary.meta.scenario}`}
      >
        <span className="wf-plan-badge-icon" aria-hidden="true">
          {summary.meta.icon}
        </span>
        <span className="wf-plan-badge-name">{summary.presetName}</span>
      </span>
      {summary.steps.length > 0 && (
        <ol className="wf-plan-steps" aria-label="工作流计划步骤">
          {summary.steps.map((step, index) => (
            <li
              key={step.key}
              className={`wf-plan-step wf-plan-step-${step.status}`}
              title={`步骤 ${index + 1}：${step.label}（${
                WORKFLOW_PLAN_STATUS_LABELS[step.status]
              }）${step.phase ? ` · ${phaseLabel(step.phase)}` : ''}`}
            >
              {index > 0 && (
                <span className="wf-plan-arrow" aria-hidden="true">
                  →
                </span>
              )}
              <span className="wf-plan-step-num">{index + 1}.</span>
              <i className="wf-plan-step-dot" aria-hidden="true" />
              <span className="wf-plan-step-label">{step.label}</span>
            </li>
          ))}
        </ol>
      )}
      {summary.steps.length > 0 && (
        <span
          className="wf-plan-progress"
          title={`已完成 ${doneCount} / ${summary.steps.length} 个阶段${
            runningCount > 0 ? `（${runningCount} 个进行中）` : ''
          }`}
        >
          {doneCount}/{summary.steps.length}
        </span>
      )}
      {summary.reason && (
        <span className="wf-plan-reason" title={`AI 选用该工作流模式的理由：${summary.reason}`}>
          <span className="wf-plan-reason-icon" aria-hidden="true">
            💡
          </span>
          <span className="wf-plan-reason-text">{summary.reason}</span>
        </span>
      )}
    </div>
  );
}
