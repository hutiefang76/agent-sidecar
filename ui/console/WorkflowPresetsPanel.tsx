/**
 * v2.3.0 总控台「流程预设」管理面板（从 ui/GlobalConsole.tsx 拆出，0 行为变更）：
 * 5 套内置谱系展示、拖拽排序、最多 5 套自定义预设与一键恢复默认。
 */
import React, { useMemo } from 'react';
import type {
  GlobalOverviewPayload,
  RoleSpec,
  TaskPattern,
  WorkflowPreset,
  WorkflowPresetStep,
} from '../../src/shared/types.js';
import type { WorkbenchTransport } from '../transport.js';
import { cloneDeep } from './shared.js';

/* ---------------------- v1.3.0 流程预设（拼法与角色） ---------------------- */

const MAX_CUSTOM_WORKFLOW_PRESETS = 5;

const WORKFLOW_PHASE_OPTIONS: Array<{ id: WorkflowPresetStep['phase']; label: string }> = [
  { id: 'plan', label: '规划' },
  { id: 'implement', label: '实现' },
  { id: 'test', label: '测试' },
  { id: 'review', label: '审核' },
  { id: 'repair', label: '修复' },
];

const WORKFLOW_TASK_PATTERN_OPTIONS: Array<{ id: TaskPattern; label: string }> = [
  { id: 'assign', label: '分工' },
  { id: 'race', label: '赛马' },
  { id: 'handoff', label: '交接' },
  { id: 'review', label: '审核' },
  { id: 'rework', label: '打回' },
];

/**
 * 内置默认流程预设兜底（与后端 createDefaultWorkflowPresets 同一份模板）：
 * 仅在概览尚未下发 workflowPresets 字段时用于展示，避免空白画布。
 * v2.1.0：完整覆盖 5 套内置工作流谱系（极速单兵 / 标准研发闭环 / 并行分工攻坚 / 赛马优选 / 只读深度审计）。
 */
export const FALLBACK_WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    id: 'default-solo-fast',
    name: '极速单兵',
    description:
      '单兵直推的极速路径：一名执行者直连门禁快速收口，适合小修小改与明确单点任务',
    builtin: true,
    steps: [
      { id: 'implement', phase: 'implement', label: '单兵直推实现', taskPattern: 'handoff' },
      { id: 'test', phase: 'test', label: '门禁快速验收', taskPattern: 'handoff' },
    ],
  },
  {
    id: 'default-standard',
    name: '标准研发闭环',
    description:
      '规划 → 编码 → 测试 → 独立只读审核 → 打回修复的完整闭环，适合常规功能开发',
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
    id: 'default-parallel-split',
    name: '并行分工攻坚',
    description:
      '先拆解再并行分工实现、统一汇总审核验收，适合可切分的中大型任务攻坚',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '需求拆解分工', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '并行分工实现', taskPattern: 'assign' },
      { id: 'review', phase: 'review', label: '汇总只读审核', taskPattern: 'review' },
      { id: 'test', phase: 'test', label: '统一门禁验收', taskPattern: 'handoff' },
    ],
  },
  {
    id: 'default-race-compare',
    name: '赛马优选',
    description:
      '多路并行赛马实现，独立审核对比择优，最终验收收口，适合方案不确定需比稿的任务',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '需求拆解', taskPattern: 'assign' },
      { id: 'implement', phase: 'implement', label: '双路赛马实现', taskPattern: 'race' },
      { id: 'review', phase: 'review', label: '对比审核择优', taskPattern: 'review' },
      { id: 'test', phase: 'test', label: '最终验收', taskPattern: 'handoff' },
    ],
  },
  {
    id: 'default-audit-readonly',
    name: '只读深度审计',
    description:
      '只读扫描与独立复核，不落任何代码改动，适合安全审计、故障复盘与代码体检',
    builtin: true,
    steps: [
      { id: 'plan', phase: 'plan', label: '审计范围扫描', taskPattern: 'assign' },
      { id: 'review', phase: 'review', label: '只读深度审计', taskPattern: 'review' },
      { id: 'test', phase: 'test', label: '复核与结论报告', taskPattern: 'handoff' },
    ],
  },
];

/** v2.1.0：工作流谱系图标判定（与工作台编排公示条同一套语义关键词） */
const WORKFLOW_PRESET_ICON_RULES: Array<{ pattern: RegExp; icon: string }> = [
  { pattern: /极速|单兵|快修|轻量|solo|speed|fast|quick/i, icon: '⚡' },
  { pattern: /标准|闭环|默认|standard|default/i, icon: '🧭' },
  { pattern: /并行|分工|攻坚|parallel|split|swarm/i, icon: '🔀' },
  { pattern: /赛马|择优|对比|race/i, icon: '🏁' },
  { pattern: /只读|审计|体检|巡检|audit|readonly|read-only/i, icon: '🔍' },
];

function workflowPresetIcon(preset: { id?: string; name?: string }): string {
  const haystack = `${preset.name ?? ''} ${preset.id ?? ''}`;
  return (
    WORKFLOW_PRESET_ICON_RULES.find((rule) => rule.pattern.test(haystack))?.icon ??
    '🧩'
  );
}

function workflowPhaseLabel(phase: WorkflowPresetStep['phase']): string {
  return WORKFLOW_PHASE_OPTIONS.find((opt) => opt.id === phase)?.label ?? phase;
}

function workflowTaskPatternLabel(pattern?: TaskPattern): string {
  if (!pattern) return '自动';
  return (
    WORKFLOW_TASK_PATTERN_OPTIONS.find((opt) => opt.id === pattern)?.label ?? pattern
  );
}

/** 归一化后端下发的流程预设：非法/重复项安全剔除，空列表回退内置默认模板 */
export function normalizeWorkflowPresetList(raw: unknown): WorkflowPreset[] {
  if (!Array.isArray(raw)) return cloneDeep(FALLBACK_WORKFLOW_PRESETS);
  const out: WorkflowPreset[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Partial<WorkflowPreset>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!id || !name || seenIds.has(id)) continue;
    const steps: WorkflowPresetStep[] = [];
    const seenStepIds = new Set<string>();
    for (const rawStep of Array.isArray(p.steps) ? p.steps : []) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const s = rawStep as Partial<WorkflowPresetStep>;
      const stepId = typeof s.id === 'string' ? s.id.trim() : '';
      if (!stepId || seenStepIds.has(stepId)) continue;
      const phase = WORKFLOW_PHASE_OPTIONS.some((opt) => opt.id === s.phase)
        ? (s.phase as WorkflowPresetStep['phase'])
        : 'implement';
      const taskPattern = WORKFLOW_TASK_PATTERN_OPTIONS.some(
        (opt) => opt.id === s.taskPattern,
      )
        ? (s.taskPattern as TaskPattern)
        : undefined;
      seenStepIds.add(stepId);
      steps.push({
        id: stepId,
        phase,
        label:
          typeof s.label === 'string' && s.label.trim()
            ? s.label.trim()
            : workflowPhaseLabel(phase),
        ...(taskPattern ? { taskPattern } : {}),
        ...(typeof s.roleId === 'string' && s.roleId.trim()
          ? { roleId: s.roleId.trim() }
          : {}),
        ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
      });
    }
    if (steps.length === 0) continue;
    seenIds.add(id);
    out.push({
      id,
      name,
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
      ...(typeof p.builtin === 'boolean' ? { builtin: p.builtin } : {}),
      steps,
      ...(typeof p.updatedAt === 'string' ? { updatedAt: p.updatedAt } : {}),
    });
  }
  return out.length > 0 ? out : cloneDeep(FALLBACK_WORKFLOW_PRESETS);
}

export interface PresetDialogState {
  mode: 'saveAs' | 'rename';
  name: string;
  targetId?: string;
}

export interface WorkflowPresetsPanelProps {
  transport: WorkbenchTransport | null;
  busyKey: string;
  setBusyKey: React.Dispatch<React.SetStateAction<string>>;
  notify: (msg: string) => void;
  applyOverview: (
    ov: GlobalOverviewPayload,
    opts?: { forceSettings?: boolean; forceProfiles?: boolean },
  ) => void;
  roles: RoleSpec[];
  presetDrafts: WorkflowPreset[];
  setPresetDrafts: React.Dispatch<React.SetStateAction<WorkflowPreset[]>>;
  activePresetIdDraft: string;
  setActivePresetIdDraft: React.Dispatch<React.SetStateAction<string>>;
  previewPresetId: string;
  setPreviewPresetId: React.Dispatch<React.SetStateAction<string>>;
  presetDirty: boolean;
  presetDirtyRef: React.MutableRefObject<boolean>;
  setPresetDirty: React.Dispatch<React.SetStateAction<boolean>>;
  presetDragIndex: number | null;
  setPresetDragIndex: React.Dispatch<React.SetStateAction<number | null>>;
  presetDragOverIndex: number | null;
  setPresetDragOverIndex: React.Dispatch<React.SetStateAction<number | null>>;
  presetDialog: PresetDialogState | null;
  setPresetDialog: React.Dispatch<React.SetStateAction<PresetDialogState | null>>;
  presetPendingDeleteId: string;
  setPresetPendingDeleteId: React.Dispatch<React.SetStateAction<string>>;
  presetResetConfirm: boolean;
  setPresetResetConfirm: React.Dispatch<React.SetStateAction<boolean>>;
}

export function WorkflowPresetsPanel({
  transport,
  busyKey,
  setBusyKey,
  notify,
  applyOverview,
  roles,
  presetDrafts,
  setPresetDrafts,
  activePresetIdDraft,
  setActivePresetIdDraft,
  previewPresetId,
  setPreviewPresetId,
  presetDirty,
  presetDirtyRef,
  setPresetDirty,
  presetDragIndex,
  setPresetDragIndex,
  presetDragOverIndex,
  setPresetDragOverIndex,
  presetDialog,
  setPresetDialog,
  presetPendingDeleteId,
  setPresetPendingDeleteId,
  presetResetConfirm,
  setPresetResetConfirm,
}: WorkflowPresetsPanelProps): React.ReactElement {
  const markPresetDirty = () => {
    presetDirtyRef.current = true;
    setPresetDirty(true);
  };

  /* v1.3.0：当前预览/编辑的流程预设与个人配置数量 */
  const currentWorkflowPreset = useMemo(
    () =>
      presetDrafts.find((preset) => preset.id === previewPresetId) ??
      presetDrafts[0],
    [presetDrafts, previewPresetId],
  );
  const customWorkflowPresetCount = useMemo(
    () => presetDrafts.filter((preset) => preset.builtin !== true).length,
    [presetDrafts],
  );

  /* ---------------------- v1.3.0 流程预设可视化拖拽编排 ---------------------- */

  const updateCurrentWorkflowPreset = (
    updater: (preset: WorkflowPreset) => WorkflowPreset,
  ) => {
    if (!currentWorkflowPreset || currentWorkflowPreset.builtin === true) return;
    const targetId = currentWorkflowPreset.id;
    setPresetDrafts((prev) =>
      prev.map((preset) =>
        preset.id === targetId ? updater(cloneDeep(preset)) : preset,
      ),
    );
    markPresetDirty();
  };

  const updateWorkflowStep = (index: number, patch: Partial<WorkflowPresetStep>) => {
    updateCurrentWorkflowPreset((preset) => ({
      ...preset,
      steps: preset.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    }));
  };

  const moveWorkflowStep = (from: number, to: number) => {
    if (from === to) return;
    if (!currentWorkflowPreset || currentWorkflowPreset.builtin === true) return;
    const total = currentWorkflowPreset.steps.length;
    if (from < 0 || from >= total || to < 0 || to >= total) return;
    updateCurrentWorkflowPreset((preset) => {
      if (from >= preset.steps.length || to >= preset.steps.length) return preset;
      const steps = [...preset.steps];
      const [moved] = steps.splice(from, 1);
      if (!moved) return preset;
      steps.splice(to, 0, moved);
      return { ...preset, steps };
    });
  };

  const addWorkflowStep = () => {
    updateCurrentWorkflowPreset((preset) => {
      const base = Date.now().toString(36);
      let stepId = `wf-step-${base}`;
      let suffix = 1;
      while (preset.steps.some((step) => step.id === stepId)) {
        stepId = `wf-step-${base}-${suffix}`;
        suffix += 1;
      }
      const nextStep: WorkflowPresetStep = {
        id: stepId,
        phase: 'implement',
        label: `新增阶段 ${preset.steps.length + 1}`,
        taskPattern: 'handoff',
        enabled: true,
      };
      return { ...preset, steps: [...preset.steps, nextStep] };
    });
  };

  const removeWorkflowStep = (index: number) => {
    if (!currentWorkflowPreset || currentWorkflowPreset.builtin === true) return;
    if (currentWorkflowPreset.steps.length <= 1) {
      notify('流程至少需要保留 1 个阶段节点');
      return;
    }
    updateCurrentWorkflowPreset((preset) => ({
      ...preset,
      steps: preset.steps.filter((_, i) => i !== index),
    }));
  };

  /** 保存前规整：空标题回退阶段名、修正名称空白，保证与后端严格校验对齐 */
  const buildWorkflowPresetPayloadList = (
    presets: WorkflowPreset[],
  ): WorkflowPreset[] =>
    presets.map((preset) => {
      const copy = cloneDeep(preset);
      return {
        ...copy,
        name: copy.name.trim() || copy.id,
        steps: copy.steps.map((step) => ({
          ...step,
          label: step.label.trim() || workflowPhaseLabel(step.phase),
        })),
      };
    });

  const saveWorkflowPresetPayload = async (
    payload: Record<string, unknown>,
    successMessage: string,
    busy: string,
  ): Promise<boolean> => {
    if (!transport) {
      notify('当前未连接宿主，无法保存流程预设');
      return false;
    }
    setBusyKey(busy);
    try {
      const ov = await transport.saveGlobalSettings(payload);
      presetDirtyRef.current = false;
      setPresetDirty(false);
      applyOverview(ov, {});
      notify(successMessage);
      return true;
    } catch (err) {
      notify(`保存流程预设失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setBusyKey('');
    }
  };

  const validateWorkflowDraftSteps = (presets: WorkflowPreset[]): boolean => {
    const emptyPreset = presets.find((preset) => preset.steps.length === 0);
    if (emptyPreset) {
      notify(`流程预设「${emptyPreset.name}」至少需要保留 1 个阶段节点`);
      return false;
    }
    return true;
  };

  /** 保存当前流程配置（内置模板 + 个人配置整套原子持久化） */
  const handleSaveWorkflowPresets = async () => {
    if (presetDrafts.length === 0) return;
    if (!validateWorkflowDraftSteps(presetDrafts)) return;
    const activeId = presetDrafts.some((preset) => preset.id === activePresetIdDraft)
      ? activePresetIdDraft
      : presetDrafts[0]?.id ?? '';
    const payloadList = buildWorkflowPresetPayloadList(presetDrafts);
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: activeId },
      '流程预设已保存并立即生效',
      'save-workflow-presets',
    );
  };

  /** 设为默认生效（顺带持久化当前草稿，避免丢失未保存编排） */
  const handleActivateWorkflowPreset = async (presetId: string) => {
    const target = presetDrafts.find((preset) => preset.id === presetId);
    if (!target) return;
    if (!validateWorkflowDraftSteps(presetDrafts)) return;
    const payloadList = buildWorkflowPresetPayloadList(presetDrafts);
    const ok = await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: presetId },
      `已将流程预设「${target.name}」设为默认生效`,
      'activate-workflow-preset',
    );
    if (ok) {
      setActivePresetIdDraft(presetId);
      setPreviewPresetId(presetId);
    }
  };

  const selectWorkflowPresetForPreview = (presetId: string) => {
    setPreviewPresetId(presetId);
    setPresetPendingDeleteId('');
    setPresetDialog(null);
    setPresetDragIndex(null);
    setPresetDragOverIndex(null);
  };

  const openWorkflowSaveAsDialog = () => {
    if (!currentWorkflowPreset) return;
    if (customWorkflowPresetCount >= MAX_CUSTOM_WORKFLOW_PRESETS) {
      notify(
        `最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置，请先删除或覆盖现有配置`,
      );
      return;
    }
    const baseName = `${currentWorkflowPreset.name} 副本`.trim().slice(0, 40);
    setPresetPendingDeleteId('');
    setPresetDialog({ mode: 'saveAs', name: baseName });
  };

  const openWorkflowRenameDialog = (preset: WorkflowPreset) => {
    if (preset.builtin === true) {
      notify('内置模板不支持重命名，仅可复制另存为个人配置');
      return;
    }
    setPresetPendingDeleteId('');
    setPresetDialog({ mode: 'rename', name: preset.name, targetId: preset.id });
  };

  const handleConfirmWorkflowDialog = async () => {
    const dialog = presetDialog;
    if (!dialog) return;
    const name = dialog.name.trim();
    if (!name) {
      notify('请填写流程预设名称');
      return;
    }
    const duplicated = presetDrafts.some(
      (preset) =>
        preset.name.trim() === name &&
        !(dialog.mode === 'rename' && preset.id === dialog.targetId),
    );
    if (duplicated) {
      notify(`已存在同名流程预设「${name}」，请更换名称`);
      return;
    }

    if (dialog.mode === 'rename') {
      const targetId = dialog.targetId;
      if (!targetId) return;
      const target = presetDrafts.find((preset) => preset.id === targetId);
      if (!target || target.builtin === true) {
        notify('内置模板不支持重命名，仅可复制另存为个人配置');
        return;
      }
      const nextPresets = presetDrafts.map((preset) =>
        preset.id === targetId
          ? { ...cloneDeep(preset), name, updatedAt: new Date().toISOString() }
          : preset,
      );
      const payloadList = buildWorkflowPresetPayloadList(nextPresets);
      setPresetDrafts(nextPresets);
      setPresetDialog(null);
      markPresetDirty();
      await saveWorkflowPresetPayload(
        { workflowPresets: payloadList, activeWorkflowPresetId: activePresetIdDraft },
        `已重命名个人流程预设为「${name}」`,
        'save-workflow-presets',
      );
      return;
    }

    /* saveAs：将当前步骤编排复制为新个人配置 */
    if (customWorkflowPresetCount >= MAX_CUSTOM_WORKFLOW_PRESETS) {
      notify(
        `最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置，请先删除或覆盖现有配置`,
      );
      return;
    }
    const base = currentWorkflowPreset;
    if (!base || base.steps.length === 0) {
      notify('当前预设没有阶段节点，无法另存为个人配置');
      return;
    }
    const stamp = Date.now().toString(36);
    let newId = `custom-${stamp}`;
    let suffix = 1;
    while (presetDrafts.some((preset) => preset.id === newId)) {
      newId = `custom-${stamp}-${suffix}`;
      suffix += 1;
    }
    const newPreset: WorkflowPreset = {
      id: newId,
      name,
      description: `基于「${base.name}」另存`,
      builtin: false,
      steps: cloneDeep(base.steps),
      updatedAt: new Date().toISOString(),
    };
    const nextPresets = [...presetDrafts, newPreset];
    const payloadList = buildWorkflowPresetPayloadList(nextPresets);
    setPresetDrafts(nextPresets);
    setPreviewPresetId(newId);
    setPresetDialog(null);
    markPresetDirty();
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: activePresetIdDraft },
      `已另存个人流程配置「${name}」`,
      'save-workflow-presets',
    );
  };

  /** 覆盖保存：将当前画布编排写回当前个人配置 */
  const handleOverwriteWorkflowPreset = async () => {
    const target = currentWorkflowPreset;
    if (!target) return;
    if (target.builtin === true) {
      notify('内置模板只读，请先「另存为个人配置」后再编辑保存');
      return;
    }
    if (!validateWorkflowDraftSteps(presetDrafts)) return;
    const updatedAt = new Date().toISOString();
    const nextPresets = presetDrafts.map((preset) =>
      preset.id === target.id ? { ...cloneDeep(preset), updatedAt } : preset,
    );
    const payloadList = buildWorkflowPresetPayloadList(nextPresets);
    setPresetDrafts(nextPresets);
    markPresetDirty();
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: activePresetIdDraft },
      `已覆盖保存个人流程配置「${target.name}」`,
      'save-workflow-presets',
    );
  };

  const handleDeleteWorkflowPreset = async (presetId: string) => {
    const target = presetDrafts.find((preset) => preset.id === presetId);
    if (!target) {
      setPresetPendingDeleteId('');
      return;
    }
    if (target.builtin === true) {
      notify('内置模板不可删除，仅可复制另存为个人配置');
      setPresetPendingDeleteId('');
      return;
    }
    const nextPresets = presetDrafts.filter((preset) => preset.id !== presetId);
    if (nextPresets.length === 0) {
      notify('至少需要保留一套流程预设');
      return;
    }
    const nextActive =
      activePresetIdDraft === presetId ? nextPresets[0].id : activePresetIdDraft;
    const nextPreview =
      previewPresetId === presetId ? nextPresets[0].id : previewPresetId;
    const payloadList = buildWorkflowPresetPayloadList(nextPresets);
    setPresetDrafts(nextPresets);
    setActivePresetIdDraft(nextActive);
    setPreviewPresetId(nextPreview);
    setPresetPendingDeleteId('');
    setPresetDialog(null);
    markPresetDirty();
    await saveWorkflowPresetPayload(
      { workflowPresets: payloadList, activeWorkflowPresetId: nextActive },
      `已删除个人流程配置「${target.name}」`,
      'save-workflow-presets',
    );
  };

  /** ↺ Reset 恢复默认：一键调用 saveGlobalSettings({ resetWorkflowPresets: true }) */
  const handleResetWorkflowPresets = async () => {
    if (!transport) {
      notify('当前未连接宿主，无法恢复默认流程预设');
      return;
    }
    setBusyKey('reset-workflow-presets');
    try {
      const ov = await transport.saveGlobalSettings({ resetWorkflowPresets: true });
      presetDirtyRef.current = false;
      setPresetDirty(false);
      setPresetDialog(null);
      setPresetPendingDeleteId('');
      setPresetResetConfirm(false);
      const serverPresets = ov.config?.workflowPresets;
      applyOverview(ov, {});
      if (!Array.isArray(serverPresets)) {
        const defaults = cloneDeep(FALLBACK_WORKFLOW_PRESETS);
        setPresetDrafts(defaults);
        setActivePresetIdDraft(defaults[0]?.id ?? '');
        setPreviewPresetId(defaults[0]?.id ?? '');
      }
      notify('已恢复内置默认流程预设');
    } catch (err) {
      notify(`恢复默认流程预设失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  /* 拖拽编排（原生 HTML5 Drag & Drop，带视觉占位反馈） */
  const handleWorkflowDragStart = (
    e: React.DragEvent<HTMLDivElement>,
    index: number,
  ) => {
    if (currentWorkflowPreset?.builtin === true) {
      e.preventDefault();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('input, select, textarea, button')
    ) {
      e.preventDefault();
      return;
    }
    setPresetDragIndex(index);
    setPresetDragOverIndex(index);
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
    } catch {
      // 某些宿主环境限制 dataTransfer 写入，降级使用 state 传递索引
    }
  };

  const handleWorkflowDragOver = (
    e: React.DragEvent<HTMLDivElement>,
    index: number,
  ) => {
    if (currentWorkflowPreset?.builtin === true || presetDragIndex === null) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = 'move';
    } catch {
      // 忽略只读 dataTransfer
    }
    if (presetDragOverIndex !== index) setPresetDragOverIndex(index);
  };

  const handleWorkflowDrop = (
    e: React.DragEvent<HTMLDivElement>,
    index: number,
  ) => {
    e.preventDefault();
    if (currentWorkflowPreset?.builtin === true) return;
    let parsed = Number.NaN;
    try {
      const raw = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
      if (raw) parsed = Number(raw);
    } catch {
      // 忽略读取失败，退回 state 中记录的拖拽起点
    }
    const from = Number.isInteger(parsed) ? parsed : presetDragIndex;
    setPresetDragIndex(null);
    setPresetDragOverIndex(null);
    if (from === null || from < 0 || from === index) return;
    moveWorkflowStep(from, index);
  };

  const handleWorkflowDragEnd = () => {
    setPresetDragIndex(null);
    setPresetDragOverIndex(null);
  };

  /* v1.3.0：流程预设编排卡片（槽位切换 + 可视化拖拽画布 + 个人配置管理 + Reset） */
  const current = currentWorkflowPreset;
  const customCount = customWorkflowPresetCount;
  const customFull = customCount >= MAX_CUSTOM_WORKFLOW_PRESETS;
  const readonly = current?.builtin === true;
  const presetBusy =
    busyKey === 'save-workflow-presets' ||
    busyKey === 'activate-workflow-preset' ||
    busyKey === 'reset-workflow-presets';
  const pendingDeletePreset = presetPendingDeleteId
    ? presetDrafts.find((preset) => preset.id === presetPendingDeleteId)
    : undefined;
  const builtinPresetDrafts = presetDrafts.filter(
    (preset) => preset.builtin === true,
  );

  return (
    <div className="gc-card wp-card">
      <div className="gc-card-head">
        <div>
          <div className="gc-card-title">流程预设编排（拖拽可视化）</div>
          <div className="gc-card-desc">
            内置 5 套工作流谱系（极速单兵 / 标准研发闭环 / 并行分工攻坚 / 赛马优选 /
            只读深度审计）+ 最多 {MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置；可鼠标拖拽或点击 ← / →
            调整阶段顺序，点击「保存当前流程配置」原子持久化并立即生效。
          </div>
        </div>
        <div className="wp-head-actions">
          <button
            type="button"
            className="wp-btn-danger"
            disabled={busyKey === 'reset-workflow-presets'}
            title="一键恢复内置默认流程预设（带轻确认，个人配置将被清除）"
            onClick={() => {
              setPresetPendingDeleteId('');
              setPresetResetConfirm(true);
            }}
          >
            ↺ Reset 恢复默认
          </button>
        </div>
      </div>

      {presetResetConfirm && (
        <div
          className="wp-confirm-row"
          role="alertdialog"
          aria-label="确认恢复默认流程预设"
        >
          <span>
            确认恢复内置默认流程预设？当前 {customCount} 套个人配置与未保存的编排修改将被清除。
          </span>
          <span className="spacer" />
          <button
            type="button"
            disabled={presetBusy}
            onClick={() => setPresetResetConfirm(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={presetBusy}
            onClick={() => void handleResetWorkflowPresets()}
          >
            {busyKey === 'reset-workflow-presets' ? '恢复中...' : '确认恢复默认'}
          </button>
        </div>
      )}

      <div className="wp-slots">
        <div className="wp-slots-list" role="tablist" aria-label="流程预设槽位">
          {presetDrafts.map((preset) => {
            const isActive = preset.id === activePresetIdDraft;
            const isSelected = preset.id === current?.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`wp-slot ${isSelected ? 'selected' : ''} ${
                  isActive ? 'active' : ''
                }`}
                title={`${workflowPresetIcon(preset)} ${preset.name}${
                  preset.description ? `：${preset.description}` : ''
                }`}
                onClick={() => selectWorkflowPresetForPreview(preset.id)}
              >
                <span className="wp-slot-icon" aria-hidden="true">
                  {workflowPresetIcon(preset)}
                </span>
                <span className="wp-slot-name">{preset.name}</span>
                <span
                  className={`wp-slot-tag ${
                    preset.builtin === true ? 'builtin' : 'custom'
                  }`}
                >
                  {preset.builtin === true ? '内置' : '个人'}
                </span>
                {isActive && <span className="wp-slot-badge">当前生效</span>}
              </button>
            );
          })}
        </div>
        <span className="wp-slot-meta gc-muted">
          个人配置 {customCount}/{MAX_CUSTOM_WORKFLOW_PRESETS}
        </span>
      </div>

      {/* v2.1.0：内置工作流谱系速览（完整呈现 5 套内置预设及适用场景，点击可切换预览） */}
      {builtinPresetDrafts.length > 0 && (
        <div className="wp-lineage" aria-label="内置工作流谱系">
          <span className="wp-lineage-title">内置工作流谱系</span>
          <div className="wp-lineage-list">
            {builtinPresetDrafts.map((preset) => {
              const isSelected = preset.id === current?.id;
              const isActive = preset.id === activePresetIdDraft;
              return (
                <button
                  key={`lineage-${preset.id}`}
                  type="button"
                  className={`wp-lineage-chip ${isSelected ? 'selected' : ''} ${
                    isActive ? 'active' : ''
                  }`}
                  title={`${preset.name}${
                    preset.description ? `：${preset.description}` : ''
                  }`}
                  onClick={() => selectWorkflowPresetForPreview(preset.id)}
                >
                  <span className="wp-lineage-icon" aria-hidden="true">
                    {workflowPresetIcon(preset)}
                  </span>
                  <span className="wp-lineage-name">{preset.name}</span>
                  {preset.description && (
                    <span className="wp-lineage-desc">{preset.description}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {!current && <div className="gc-empty">尚未加载流程预设配置。</div>}

      {current && (
        <>
          <div className="wp-current-bar">
            <div className="wp-current-info">
              <strong>
                <span aria-hidden="true">{workflowPresetIcon(current)}</span>{' '}
                {current.name}
              </strong>
              <span className="wp-hint">
                {readonly
                  ? '内置模板只读 · 可「另存为个人配置」后自由编排'
                  : '个人配置 · 可拖拽编排阶段节点'}
              </span>
              {current.description && (
                <span className="gc-muted">{current.description}</span>
              )}
            </div>
            <div className="wp-current-actions">
              <button
                type="button"
                className="primary"
                disabled={presetBusy || current.id === activePresetIdDraft}
                title={
                  current.id === activePresetIdDraft
                    ? '该预设已是当前生效流程'
                    : '设为默认生效流程预设并持久化'
                }
                onClick={() => void handleActivateWorkflowPreset(current.id)}
              >
                {busyKey === 'activate-workflow-preset'
                  ? '生效中...'
                  : current.id === activePresetIdDraft
                    ? '已是当前生效'
                    : '设为默认生效'}
              </button>
              <button
                type="button"
                disabled={customFull || presetBusy}
                title={
                  customFull
                    ? `最多保存 ${MAX_CUSTOM_WORKFLOW_PRESETS} 套个人配置，请先删除或覆盖现有配置`
                    : '将当前步骤编排另存为个人配置'
                }
                onClick={openWorkflowSaveAsDialog}
              >
                ＋ 另存为个人配置
              </button>
              {readonly ? (
                <button
                  type="button"
                  disabled
                  title="内置模板不可删除，仅可复制另存为个人配置"
                >
                  删除
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={presetBusy}
                    title="重命名此个人配置"
                    onClick={() => openWorkflowRenameDialog(current)}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    disabled={presetBusy}
                    title="用当前画布编排覆盖保存此个人配置"
                    onClick={() => void handleOverwriteWorkflowPreset()}
                  >
                    覆盖保存
                  </button>
                  <button
                    type="button"
                    className="wp-btn-danger"
                    disabled={presetBusy}
                    title="删除此个人配置"
                    onClick={() => setPresetPendingDeleteId(current.id)}
                  >
                    删除
                  </button>
                </>
              )}
            </div>
          </div>

          {customFull && (
            <div className="wp-limit-tip">
              最多保存 5 套个人配置，请先删除或覆盖现有配置（当前 {customCount}/
              {MAX_CUSTOM_WORKFLOW_PRESETS}）。
            </div>
          )}

          {pendingDeletePreset && pendingDeletePreset.builtin !== true && (
            <div
              className="wp-confirm-row danger"
              role="alertdialog"
              aria-label="确认删除个人流程预设"
            >
              <span>
                确认删除个人配置「{pendingDeletePreset.name}」？删除后不可恢复。
              </span>
              <span className="spacer" />
              <button
                type="button"
                disabled={presetBusy}
                onClick={() => setPresetPendingDeleteId('')}
              >
                取消
              </button>
              <button
                type="button"
                className="wp-btn-danger"
                disabled={presetBusy}
                onClick={() => void handleDeleteWorkflowPreset(pendingDeletePreset.id)}
              >
                确认删除
              </button>
            </div>
          )}

          {presetDialog && (
            <div
              className="wp-dialog"
              role="dialog"
              aria-label={
                presetDialog.mode === 'saveAs' ? '另存为个人配置' : '重命名个人配置'
              }
            >
              <div className="wp-dialog-title">
                {presetDialog.mode === 'saveAs' ? '另存为个人配置' : '重命名个人配置'}
              </div>
              <div className="wp-dialog-body">
                <input
                  autoFocus
                  type="text"
                  draggable={false}
                  value={presetDialog.name}
                  maxLength={40}
                  placeholder="请输入流程预设名称（最多 40 字）"
                  aria-label="流程预设名称"
                  onChange={(e) =>
                    setPresetDialog((prev) =>
                      prev ? { ...prev, name: e.target.value } : prev,
                    )
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleConfirmWorkflowDialog();
                    } else if (e.key === 'Escape') {
                      setPresetDialog(null);
                    }
                  }}
                />
                <span className="gc-muted">
                  {presetDialog.mode === 'saveAs'
                    ? `将复制「${current.name}」的当前步骤编排为新个人配置`
                    : '仅修改个人配置名称，不影响阶段编排'}
                </span>
              </div>
              <div className="wp-dialog-actions">
                <button type="button" onClick={() => setPresetDialog(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={presetBusy || !presetDialog.name.trim()}
                  onClick={() => void handleConfirmWorkflowDialog()}
                >
                  {presetBusy
                    ? '保存中...'
                    : presetDialog.mode === 'saveAs'
                      ? '保存为个人配置'
                      : '确认重命名'}
                </button>
              </div>
            </div>
          )}

          <div
            className="wp-canvas"
            role="list"
            aria-label={`流程编排画布：${current.name}`}
          >
            {current.steps.length === 0 && (
              <div className="wp-canvas-empty">
                当前预设暂无阶段节点，请点击下方「＋ 添加阶段节点」开始编排。
              </div>
            )}
            {current.steps.map((step, index) => {
              const dragging = presetDragIndex === index;
              const dragOver =
                presetDragOverIndex === index &&
                presetDragIndex !== null &&
                presetDragIndex !== index;
              const stepDisabled = step.enabled === false;
              const knownRole = step.roleId
                ? roles.some((role) => role.id === step.roleId)
                : true;
              return (
                <React.Fragment key={step.id}>
                  {index > 0 && (
                    <span className="wp-arrow" aria-hidden="true">
                      →
                    </span>
                  )}
                  <div
                    role="listitem"
                    className={`wp-node ${dragging ? 'dragging' : ''} ${
                      dragOver ? 'drag-over' : ''
                    } ${stepDisabled ? 'step-disabled' : ''} ${
                      readonly ? 'readonly' : ''
                    }`}
                    draggable={!readonly}
                    aria-label={`阶段节点 ${index + 1}：${
                      step.label || workflowPhaseLabel(step.phase)
                    }`}
                    onDragStart={(e) => handleWorkflowDragStart(e, index)}
                    onDragOver={(e) => handleWorkflowDragOver(e, index)}
                    onDrop={(e) => handleWorkflowDrop(e, index)}
                    onDragEnd={handleWorkflowDragEnd}
                  >
                    <div className="wp-node-head">
                      <span className="wp-node-index">{index + 1}.</span>
                      <span className="wp-node-title" title={step.label}>
                        {step.label || '未命名阶段'}
                      </span>
                      <span
                        className={`wp-pattern-badge ${
                          step.taskPattern ?? 'auto'
                        }`}
                      >
                        {workflowTaskPatternLabel(step.taskPattern)}
                      </span>
                      <span
                        className="wp-node-drag"
                        title={
                          readonly ? '内置模板只读' : '按住拖拽调整阶段顺序'
                        }
                        aria-hidden="true"
                      >
                        ⋮⋮
                      </span>
                    </div>

                    <label className="wp-field">
                      <span>节点标题</span>
                      <input
                        type="text"
                        draggable={false}
                        value={step.label}
                        maxLength={40}
                        disabled={readonly}
                        placeholder="例如：规划扫描"
                        onChange={(e) =>
                          updateWorkflowStep(index, { label: e.target.value })
                        }
                      />
                    </label>
                    <label className="wp-field">
                      <span>阶段</span>
                      <select
                        draggable={false}
                        value={step.phase}
                        disabled={readonly}
                        onChange={(e) =>
                          updateWorkflowStep(index, {
                            phase: e.target.value as WorkflowPresetStep['phase'],
                          })
                        }
                      >
                        {WORKFLOW_PHASE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.id} {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="wp-field">
                      <span>拓扑连线方式</span>
                      <select
                        draggable={false}
                        value={step.taskPattern ?? ''}
                        disabled={readonly}
                        onChange={(e) =>
                          updateWorkflowStep(index, {
                            taskPattern: (e.target.value || undefined) as
                              | TaskPattern
                              | undefined,
                          })
                        }
                      >
                        <option value="">自动（继承阶段）</option>
                        {WORKFLOW_TASK_PATTERN_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.id} {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="wp-field">
                      <span>指定角色</span>
                      <select
                        draggable={false}
                        value={step.roleId ?? ''}
                        disabled={readonly}
                        onChange={(e) =>
                          updateWorkflowStep(index, {
                            roleId: e.target.value || undefined,
                          })
                        }
                      >
                        <option value="">按当前档位自动选角</option>
                        {step.roleId && !knownRole && (
                          <option value={step.roleId}>
                            {step.roleId}（角色不存在）
                          </option>
                        )}
                        {roles.map((role) => (
                          <option key={role.id} value={role.id}>
                            {role.label} · {role.modelConfig.model}
                          </option>
                        ))}
                      </select>
                    </label>

                    <div className="wp-node-foot">
                      <button
                        type="button"
                        className="wp-mini-btn"
                        disabled={readonly || index === 0}
                        aria-label={`上移阶段节点 ${index + 1}`}
                        title="上移（前移）"
                        onClick={() => moveWorkflowStep(index, index - 1)}
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        className="wp-mini-btn"
                        disabled={
                          readonly || index === current.steps.length - 1
                        }
                        aria-label={`下移阶段节点 ${index + 1}`}
                        title="下移（后移）"
                        onClick={() => moveWorkflowStep(index, index + 1)}
                      >
                        →
                      </button>
                      <label
                        className="gc-check wp-toggle"
                        title="启用 / 禁用该阶段节点"
                      >
                        <input
                          type="checkbox"
                          checked={step.enabled !== false}
                          disabled={readonly}
                          onChange={(e) =>
                            updateWorkflowStep(index, {
                              enabled: e.target.checked,
                            })
                          }
                        />
                        {step.enabled !== false ? '已启用' : '已禁用'}
                      </label>
                      <button
                        type="button"
                        className="wp-node-remove"
                        disabled={readonly}
                        title={
                          readonly
                            ? '内置模板只读，请先另存为个人配置'
                            : '删除该阶段节点'
                        }
                        onClick={() => removeWorkflowStep(index)}
                      >
                        删除节点
                      </button>
                    </div>
                  </div>
                </React.Fragment>
              );
            })}
          </div>

          <div className="wp-foot">
            <button
              type="button"
              disabled={readonly || presetBusy}
              title={
                readonly
                  ? '内置模板只读，请先「另存为个人配置」'
                  : '在流程末尾添加一个阶段节点'
              }
              onClick={addWorkflowStep}
            >
              ＋ 添加阶段节点
            </button>
            <span className="spacer" />
            <span className="gc-muted">
              {presetDirty
                ? '流程预设草稿有未保存修改'
                : '流程预设已与后端同步'}
            </span>
            <button
              type="button"
              className="primary"
              disabled={presetBusy}
              title="保存当前流程配置到全局设置"
              onClick={() => void handleSaveWorkflowPresets()}
            >
              {busyKey === 'save-workflow-presets'
                ? '保存中...'
                : '保存当前流程配置'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
