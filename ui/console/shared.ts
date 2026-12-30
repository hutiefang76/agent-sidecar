/**
 * v2.3.0 总控台共享工具（从 ui/GlobalConsole.tsx 拆出，0 行为变更）：
 * 纯格式化、配置归一化与剪贴板复制兜底，供总控壳层与各 Tab 子模块复用。
 */
import type {
  CostTier,
  RetentionConfig,
  RetryPolicyConfig,
  RuntimeGuardConfig,
  TelemetryConfig,
} from '../../src/shared/types.js';
import { copyTextToClipboard } from '../clipboard.js';

/** 后端 RuntimeGuardConfig 可选字段的本地扩展（工作包 A 新增） */
export type RuntimeDraft = RuntimeGuardConfig & { autoRemindSupervisor?: boolean };

export const COST_TIERS: Array<[CostTier, string]> = [
  ['cheap', '廉价'],
  ['standard', '标准'],
  ['strong', '强模型'],
];

export function cloneDeep<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatUpdatedAt(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateTime(iso?: string): string {
  if (!iso) return '尚未探测';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatClockTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function shortId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 18) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-6)}`;
}

export function costTierLabel(tier: CostTier): string {
  return COST_TIERS.find(([key]) => key === tier)?.[1] ?? tier;
}

export function parsePositiveInt(value: string, fallback: number, min = 1, max = 9999): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const truncated = Math.trunc(parsed);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

/** 体积友好显示（B / KB / MB / GB） */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** v1.6.1：截断短标签（总长不超过 max 字，超长以 … 收尾） */
export function truncateLabel(text: string, max = 10): string {
  const value = (text ?? '').trim();
  if (!value) return '';
  if (max <= 0) return '';
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

/** v1.6.1：查找与完整会话 ID 匹配的 DOM 元素（用于复制失败时兜底选中） */
export function findSessionIdElement(text: string): HTMLElement | null {
  if (!text) return null;
  try {
    const nodes = document.querySelectorAll<HTMLElement>('[data-session-id]');
    for (const node of nodes) {
      if (node.dataset.sessionId === text) return node;
    }
  } catch {
    // 忽略 DOM 查询失败
  }
  return null;
}

/** v1.6.1：选中指定元素文本，便于用户直接 Ctrl+C */
export function selectElementText(element: HTMLElement | null): boolean {
  if (!element) return false;
  try {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (!selection) return false;
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  } catch {
    return false;
  }
}

/**
 * 复制文本并在失败时兜底选中 DOM 节点文本（供会话 ID、脱敏 Bug 汇报等复用）。
 * 行为与 v1.6.1 总控台内联实现保持一致。
 */
export async function copyTextWithFallback(
  text: string,
  notify: (msg: string) => void,
  okMessage?: string,
  fallbackElement?: HTMLElement | null,
): Promise<void> {
  if (!text) return;
  let copied = false;
  try {
    copied = await copyTextToClipboard(text);
  } catch {
    copied = false;
  }
  if (copied) {
    notify(
      !okMessage || okMessage === '已复制会话 ID'
        ? `已复制会话 ID: ${text.slice(0, 8)}`
        : okMessage,
    );
    return;
  }
  notify('请按 Ctrl+C 复制');
  const pickTarget = () => fallbackElement ?? findSessionIdElement(text);
  const target = pickTarget();
  if (target) {
    selectElementText(target);
  } else if (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function'
  ) {
    window.requestAnimationFrame(() => {
      selectElementText(pickTarget());
    });
  }
}

export function normalizeTelemetryClient(
  raw?: Partial<TelemetryConfig> | null,
): TelemetryConfig {
  const p = raw ?? {};
  return {
    traceEnabled: typeof p.traceEnabled === 'boolean' ? p.traceEnabled : true,
    evalEnabled: typeof p.evalEnabled === 'boolean' ? p.evalEnabled : true,
    crossSessionMonitorEnabled:
      typeof p.crossSessionMonitorEnabled === 'boolean'
        ? p.crossSessionMonitorEnabled
        : true,
    supervisorEnabled:
      typeof p.supervisorEnabled === 'boolean' ? p.supervisorEnabled : true,
    governanceMode:
      p.governanceMode === 'off' ||
      p.governanceMode === 'remind' ||
      p.governanceMode === 'ask' ||
      p.governanceMode === 'enforce'
        ? p.governanceMode
        : 'enforce',
    warnTokens: typeof p.warnTokens === 'number' ? p.warnTokens : 10000,
    askTokens: typeof p.askTokens === 'number' ? p.askTokens : 18000,
    blockTokens: typeof p.blockTokens === 'number' ? p.blockTokens : 28000,
    askDirectFiles: typeof p.askDirectFiles === 'number' ? p.askDirectFiles : 3,
    blockDirectFiles:
      typeof p.blockDirectFiles === 'number' ? p.blockDirectFiles : 5,
    stopGuardEnabled: p.stopGuardEnabled !== false,
    bypassedConversations: Array.isArray(p.bypassedConversations)
      ? p.bypassedConversations.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export function normalizeRetentionClient(
  raw?: Partial<RetentionConfig> | null,
): RetentionConfig {
  const p = raw ?? {};
  return {
    retentionDays:
      typeof p.retentionDays === 'number' && Number.isFinite(p.retentionDays)
        ? p.retentionDays
        : 180,
    expiredAction: p.expiredAction === 'delete_all' ? 'delete_all' : 'slim_logs',
    syncDeleteWithHost: p.syncDeleteWithHost !== false,
    autoProbeHours:
      typeof p.autoProbeHours === 'number' && Number.isFinite(p.autoProbeHours)
        ? p.autoProbeHours
        : 24,
    ...(typeof p.lastProbeAt === 'string' ? { lastProbeAt: p.lastProbeAt } : {}),
  };
}

export function normalizeRuntimeClient(
  raw?: Partial<RuntimeDraft> | null,
): RuntimeDraft {
  const p = raw ?? {};
  return {
    defaultProfileId:
      typeof p.defaultProfileId === 'string' && p.defaultProfileId.trim()
        ? p.defaultProfileId
        : 'ratio-10',
    maxConcurrentAgents:
      typeof p.maxConcurrentAgents === 'number' ? p.maxConcurrentAgents : 3,
    defaultMaxSteps:
      typeof p.defaultMaxSteps === 'number' ? p.defaultMaxSteps : 80,
    globalSystemAddon:
      typeof p.globalSystemAddon === 'string' ? p.globalSystemAddon : '',
    pollRunningMs:
      typeof p.pollRunningMs === 'number' ? p.pollRunningMs : 1500,
    pollIdleMs: typeof p.pollIdleMs === 'number' ? p.pollIdleMs : 4000,
    autoNotifyOnFinish: p.autoNotifyOnFinish === true,
    autoRemindSupervisor: p.autoRemindSupervisor === true,
  };
}

export function normalizeRetryPolicyClient(
  raw?: Partial<RetryPolicyConfig> | null,
): RetryPolicyConfig {
  const p = raw ?? {};
  const maxAutoRetries =
    typeof p.maxAutoRetries === 'number' && Number.isFinite(p.maxAutoRetries)
      ? Math.min(5, Math.max(0, Math.trunc(p.maxAutoRetries)))
      : 2;
  return {
    maxAutoRetries,
    autoResumeOnStepLimit:
      typeof p.autoResumeOnStepLimit === 'boolean'
        ? p.autoResumeOnStepLimit
        : true,
    exhaustedAction: 'report_host',
  };
}
