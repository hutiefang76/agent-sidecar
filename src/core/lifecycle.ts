import fs from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HostConversationState,
  LifecycleScanItem,
  LifecycleScanReport,
  PipelineRecord,
  RetentionConfig,
} from '../shared/types.js';
import type { AgentRunRecord } from '../shared/types.js';
import type { RunStore } from './store.js';
import { resolveCodexConversationState } from './host-probe.js';

export type { PipelineCleanupOptions } from '../shared/types.js';

/** 默认 Antigravity brain 根目录（与 supervisor.ts 保持一致） */
function defaultBrainRoot(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

/** 校验会话 ID 是否为安全的单段目录名（拒绝空值、路径遍历与绝对路径） */
export function isSafeHostConversationId(conversationId: string): boolean {
  if (!conversationId) return false;
  if (conversationId === '.' || conversationId === '..') return false;
  if (conversationId.includes('..')) return false;
  if (conversationId.includes('/') || conversationId.includes('\\')) return false;
  if (path.isAbsolute(conversationId)) return false;
  if (conversationId.includes('\0')) return false;
  return true;
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function fileSize(target: string): number {
  try {
    const stat = fs.statSync(target);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function directorySizeBytes(dir: string): number {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += directorySizeBytes(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    } catch {
      // 单条目异常不影响整体统计
    }
  }
  return total;
}

function pipelineDirOf(store: RunStore, pipelineId: string): string {
  return path.join(store.dataDir, 'runs', pipelineId);
}

/** 重日志文件：events.jsonl + traces.jsonl + inbox.jsonl */
export function measurePipelineLogBytes(store: RunStore, pipelineId: string): number {
  const dir = pipelineDirOf(store, pipelineId);
  return (
    fileSize(path.join(dir, 'events.jsonl')) +
    fileSize(path.join(dir, 'traces.jsonl')) +
    fileSize(path.join(dir, 'inbox.jsonl'))
  );
}

/** 仅可被瘦身裁剪的两类大日志：events.jsonl + traces.jsonl（保留 summary.md / pipeline.json / inbox） */
function measureSlimmableLogBytes(store: RunStore, pipelineId: string): number {
  const dir = pipelineDirOf(store, pipelineId);
  return (
    fileSize(path.join(dir, 'events.jsonl')) + fileSize(path.join(dir, 'traces.jsonl'))
  );
}

function countLiveAgents(
  store: RunStore,
  pipelineId: string,
  isAgentRunning?: (agent: AgentRunRecord) => boolean,
): number {
  return store
    .listAgents(pipelineId)
    .filter((a) => {
      if (!isAgentRunning) {
        return a.status === 'running' || a.status === 'queued';
      }
      if (a.status === 'running' || a.status === 'queued') {
        return isAgentRunning(a);
      }
      return false;
    }).length;
}

function resolveHostState(
  conversationId: string | undefined,
  root: string,
  hostKind?: string,
  codexOpts: { codexSessionsRoot?: string; codexHome?: string } = {},
): HostConversationState {
  if (!conversationId) return 'unknown';
  const trimmed = conversationId.trim();
  if (!isSafeHostConversationId(trimmed)) return 'unknown';
  const kind = (hostKind ?? '').trim().toLowerCase();
  if (kind.includes('codex')) {
    // Codex 会话存放在 sessions/YYYY/MM/DD/rollout-*.jsonl（以及 archived_sessions），
    // 绝不使用 Antigravity brain 目录判断，也绝不把未命中的活跃会话误报为 missing（宿主已删）。
    const codexState = resolveCodexConversationState(trimmed, {
      ...(codexOpts.codexSessionsRoot
        ? { codexSessionsRoot: codexOpts.codexSessionsRoot }
        : {}),
      ...(codexOpts.codexHome ? { codexHome: codexOpts.codexHome } : {}),
    });
    return codexState === 'active' ? 'active' : 'unknown';
  }
  const brainDir = path.join(root, trimmed);
  if (isDirectory(brainDir)) return 'active';
  if (isDirectory(root)) return 'missing';
  return 'unknown';
}

function computeAgeDays(pipeline: PipelineRecord, nowMs: number): number {
  const updatedMs = Date.parse(pipeline.updatedAt || pipeline.createdAt);
  if (!Number.isFinite(updatedMs)) return 0;
  const days = (nowMs - updatedMs) / 86_400_000;
  return days > 0 ? Number(days.toFixed(2)) : 0;
}

/**
 * 扫描全部流水线的宿主会话生命周期状态（纯只读，0-Token）：
 * - 识别 Antigravity brain 目录已删除的孤儿会话（hostState=missing）；
 * - 识别超过保留期且仍占用大日志体积的流水线；
 * - 运行中/活跃流水线一律建议保留。
 */
export function scanPipelineLifecycle(params: {
  store: RunStore;
  retention: RetentionConfig;
  brainRoot?: string;
  /** 可选覆盖 Codex 会话目录（单测注入临时目录用） */
  codexSessionsRoot?: string;
  codexHome?: string;
  /** 可选运行态判定（orchestrator 传入排除跨进程陈旧幽灵 running 的口径；默认按 status 原文） */
  isAgentRunning?: (agent: AgentRunRecord) => boolean;
  nowMs?: number;
}): LifecycleScanReport {
  const { store, retention } = params;
  const nowMs = params.nowMs ?? Date.now();
  const root = params.brainRoot || defaultBrainRoot();

  const items: LifecycleScanItem[] = [];
  let totalBytes = 0;
  let reclaimableLogBytes = 0;
  let orphanCount = 0;
  let orphanBytes = 0;
  let expiredCount = 0;

  for (const pipeline of store.listPipelines()) {
    const runningAgents = countLiveAgents(store, pipeline.id, params.isAgentRunning);
    const fullBytes = directorySizeBytes(pipelineDirOf(store, pipeline.id));
    const logBytes = measurePipelineLogBytes(store, pipeline.id);
    const ageDays = computeAgeDays(pipeline, nowMs);
    const hostState = resolveHostState(
      pipeline.hostConversationId,
      root,
      pipeline.hostKind,
      {
        ...(params.codexSessionsRoot
          ? { codexSessionsRoot: params.codexSessionsRoot }
          : {}),
        ...(params.codexHome ? { codexHome: params.codexHome } : {}),
      },
    );

    let recommendation: LifecycleScanItem['recommendation'] = 'keep';
    let reason = '活跃或运行中，保留数据';

    if (runningAgents > 0 || (pipeline.status === 'active' && hostState !== 'missing')) {
      recommendation = 'keep';
      reason =
        runningAgents > 0
          ? `仍有 ${runningAgents} 个运行中的子 Agent，必须保留`
          : '流水线处于活跃状态，必须保留';
    } else if (
      hostState === 'missing' &&
      retention.syncDeleteWithHost &&
      runningAgents === 0
    ) {
      recommendation = 'delete_orphan';
      reason = '宿主会话已删除，可安全回收残留数据';
    } else if (
      retention.retentionDays > 0 &&
      ageDays >= retention.retentionDays &&
      logBytes > 0
    ) {
      recommendation = 'slim_logs';
      reason = '已超过保留期，建议瘦身大日志并保留摘要';
    } else {
      recommendation = 'keep';
      reason = '保留期内，数据正常';
    }

    if (recommendation === 'delete_orphan') {
      orphanCount += 1;
      orphanBytes += fullBytes;
    } else if (recommendation === 'slim_logs') {
      expiredCount += 1;
      reclaimableLogBytes += logBytes;
    }
    totalBytes += fullBytes;

    items.push({
      pipelineId: pipeline.id,
      title: pipeline.title,
      ...(pipeline.hostConversationId
        ? { conversationId: pipeline.hostConversationId }
        : {}),
      ...(pipeline.hostConversationTitle
        ? { conversationTitle: pipeline.hostConversationTitle }
        : {}),
      status: pipeline.status,
      hostState,
      runningAgents,
      ageDays,
      totalBytes: fullBytes,
      logBytes,
      updatedAt: pipeline.updatedAt,
      recommendation,
      reason,
    });
  }

  return {
    scannedAt: new Date(nowMs).toISOString(),
    totalPipelines: items.length,
    totalBytes,
    reclaimableLogBytes,
    orphanCount,
    orphanBytes,
    expiredCount,
    items,
  };
}

export interface LifecycleCleanupMatched {
  pipelineId: string;
  title: string;
  action: 'slim_logs' | 'delete_orphan' | 'delete_pipeline';
  bytesFreed: number;
}

export interface LifecycleCleanupSkipped {
  pipelineId: string;
  reason: string;
}

export interface LifecycleCleanupResult {
  action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
  dryRun: boolean;
  matched: LifecycleCleanupMatched[];
  skipped: LifecycleCleanupSkipped[];
  totalBytesFreed: number;
}

/**
 * 跟随宿主会话生命周期的安全 GC 执行器：
 * 绝对安全底线：永不删除含 running/queued 子 Agent 的流水线；
 * - slim_logs：仅裁 events.jsonl / traces.jsonl（保留 summary.md 与 pipeline.json）；
 * - clean_orphans：仅清理 hostState=missing 且 runningAgents=0 的孤儿残留；
 * - delete_pipeline：仅允许删除非 active 且 runningAgents=0 的单条历史流水线。
 */
export function executeSafeLifecycleCleanup(params: {
  store: RunStore;
  retention: RetentionConfig;
  action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
  pipelineId?: string;
  dryRun?: boolean;
  brainRoot?: string;
  codexSessionsRoot?: string;
  codexHome?: string;
  nowMs?: number;
}): LifecycleCleanupResult {
  const { store, retention, action } = params;
  const dryRun = params.dryRun ?? true;
  const report = scanPipelineLifecycle({
    store,
    retention,
    ...(params.brainRoot ? { brainRoot: params.brainRoot } : {}),
    ...(params.codexSessionsRoot
      ? { codexSessionsRoot: params.codexSessionsRoot }
      : {}),
    ...(params.codexHome ? { codexHome: params.codexHome } : {}),
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
  });

  const matched: LifecycleCleanupMatched[] = [];
  const skipped: LifecycleCleanupSkipped[] = [];
  let totalBytesFreed = 0;

  if (action === 'slim_logs') {
    const targets = params.pipelineId
      ? report.items.filter((item) => item.pipelineId === params.pipelineId)
      : report.items.filter((item) => item.recommendation === 'slim_logs');
    if (params.pipelineId && targets.length === 0) {
      skipped.push({ pipelineId: params.pipelineId, reason: '未找到目标流水线' });
    }
    for (const item of targets) {
      const live = countLiveAgents(store, item.pipelineId);
      if (live > 0) {
        skipped.push({
          pipelineId: item.pipelineId,
          reason: `仍有 ${live} 个运行中的子 Agent，禁止裁剪日志`,
        });
        continue;
      }
      if (item.status === 'active') {
        skipped.push({
          pipelineId: item.pipelineId,
          reason: '活跃流水线禁止裁剪日志',
        });
        continue;
      }
      const slimmable = measureSlimmableLogBytes(store, item.pipelineId);
      if (slimmable <= 0) {
        skipped.push({
          pipelineId: item.pipelineId,
          reason: '无可裁剪的大日志（保留 summary.md 与 pipeline.json）',
        });
        continue;
      }
      const bytesFreed = dryRun
        ? slimmable
        : store.prunePipelineLogs(item.pipelineId);
      matched.push({
        pipelineId: item.pipelineId,
        title: item.title,
        action: 'slim_logs',
        bytesFreed,
      });
      totalBytesFreed += bytesFreed;
    }
  } else if (action === 'clean_orphans') {
    const targets = report.items.filter(
      (item) =>
        item.hostState === 'missing' &&
        item.runningAgents === 0 &&
        (!params.pipelineId || item.pipelineId === params.pipelineId),
    );
    for (const item of targets) {
      const live = countLiveAgents(store, item.pipelineId);
      if (live > 0) {
        skipped.push({
          pipelineId: item.pipelineId,
          reason: `仍有 ${live} 个运行中的子 Agent，禁止回收孤儿数据`,
        });
        continue;
      }
      const bytesFreed = dryRun
        ? directorySizeBytes(pipelineDirOf(store, item.pipelineId))
        : store.deletePipelineDir(item.pipelineId);
      matched.push({
        pipelineId: item.pipelineId,
        title: item.title,
        action: 'delete_orphan',
        bytesFreed,
      });
      totalBytesFreed += bytesFreed;
    }
  } else {
    // delete_pipeline：仅允许删除非 active 且无运行中子 Agent 的单条历史流水线
    const pipelineId = params.pipelineId?.trim();
    if (!pipelineId) {
      throw new Error('delete_pipeline 必须指定 pipelineId');
    }
    const pipeline = store.getPipeline(pipelineId);
    if (!pipeline) {
      throw new Error(`未找到流水线: ${pipelineId}`);
    }
    if (pipeline.status === 'active') {
      throw new Error('活跃中的流水线不可删除，请先收口后再试');
    }
    const live = countLiveAgents(store, pipelineId);
    if (live > 0) {
      throw new Error(`流水线仍有 ${live} 个运行中的子 Agent，禁止删除`);
    }
    const bytesFreed = dryRun
      ? directorySizeBytes(pipelineDirOf(store, pipelineId))
      : store.deletePipelineDir(pipelineId);
    matched.push({
      pipelineId,
      title: pipeline.title,
      action: 'delete_pipeline',
      bytesFreed,
    });
    totalBytesFreed += bytesFreed;
  }

  return { action, dryRun, matched, skipped, totalBytesFreed };
}
