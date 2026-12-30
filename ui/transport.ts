import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { APP_VERSION } from '../src/shared/version.js';
import type {
  AdapterProbeStatus,
  AgentRunRecord,
  AnalyticsReport,
  BossSessionState,
  DagEdge,
  DagNode,
  ExternalSessionSummary,
  GateCheckResult,
  GlobalOverviewPayload,
  LegacyMergeResult,
  MessageDeliveryMode,
  PipelinePhase,
  RoleSpec,
  TelemetryExportResult,
  TraceEvalPayload,
  WorkbenchConfig,
  WorkbenchSnapshot,
} from '../src/shared/types.js';

/* ------------------ v1.1.0 / v1.2.0 本地镜像类型（与后端并行落地的 optional 新字段对齐） ------------------ */

/** v1.2.0 节点固定 4 类本地镜像（彻底移除 report_boss / report_host / completed 假节点） */
export type DagNodeKindV120 = 'external_host' | 'internal_boss' | 'agent' | 'gate';

/** v1.2.0 任务拓扑语义本地镜像：在 v1.1.0 基础上补充 rework */
export type TaskPatternV120 = 'assign' | 'race' | 'handoff' | 'review' | 'rework';

/** v1.2.0 业务结论本地镜像（与进程状态严格分离） */
export type ReviewVerdictV120 = 'pass' | 'reject';

/** v1.1.0 `RoleSpec` 本地镜像扩展：角色级人工直聊开关（默认允许） */
export interface RoleSpecV110Extras {
  allowHumanChat?: boolean;
}

/** v1.1.0 `AgentRunRecord` 本地镜像扩展：拟人化命名、真实 Harness/模型、内部主 Agent 标记、赛马任务组 */
export interface AgentRunRecordV110Extras {
  displayName?: string;
  harness?: string;
  actualModel?: string;
  allowHumanChat?: boolean;
  isInternalBoss?: boolean;
  parentAgentId?: string;
  taskPattern?: TaskPatternV120;
  taskGroup?: string;
  parentAgentIds?: string[];
  /** v1.2.0：审核结论（与进程状态严格分离） */
  reviewVerdict?: ReviewVerdictV120;
  /** v1.3.0：审核通过 / 打回原因（结构化审核意见，缺省时 UI 从 summary 兜底提取） */
  reviewReason?: string;
}

/** v1.1.0 `DagNode` 本地镜像扩展：重试链 root、人工直聊权限与禁用原因、内部主 Agent 标记、唯一 6 态与赛马组 */
export interface DagNodeV110Extras {
  displayName?: string;
  harness?: string;
  actualModel?: string;
  rootAgentId?: string;
  allowHumanChat?: boolean;
  humanChatDisabledReason?: string;
  isInternalBoss?: boolean;
  canonicalStatus?: string;
  taskPattern?: TaskPatternV120;
  taskGroup?: string;
  /** v1.2.0：虚拟内部主中枢（未启用真实 Boss Agent，0 Token 虚拟调度） */
  isVirtual?: boolean;
  /** v1.2.0：审核结论（与进程状态严格分离） */
  reviewVerdict?: ReviewVerdictV120;
  /** v1.2.0：门禁结论（与进程状态严格分离） */
  gatePassed?: boolean;
  /** v1.2.0：失败/完成已汇报对象（取代旧 report_* 假节点） */
  reportedTo?: 'internal_boss' | 'external_host';
  /** v1.3.0：审核结论原因（审核通过 / 打回的具体说明） */
  reviewReason?: string;
  /** v1.3.0：门禁失败/通过的真实输出尾部（完整报错日志） */
  gateOutputTail?: string;
  /** v1.3.0：门禁实际执行命令 */
  gateCommand?: string;
  /** v1.3.0：门禁退出码 */
  gateExitCode?: number;
  /** v1.3.0：门禁耗时（毫秒） */
  gateDurationMs?: number;
  /** v1.3.0：该门禁检查的 Agent 产出 ID 列表 */
  gateTargetAgentIds?: string[];
}

/* ------------------ v1.3.0 工作流预设（WorkflowPreset）本地镜像契约 ------------------ */

/** v1.3.0 工作流预设单步（由后端 Agent A 落地；本类型宽松镜像，兼容额外字段） */
export interface WorkflowPresetStep {
  id?: string;
  roleId?: string;
  phase?: PipelinePhase | string;
  label?: string;
  title?: string;
  prompt?: string;
  gateCommand?: string;
  [key: string]: unknown;
}

/** v1.3.0 工作流预设（多步骤组合模板） */
export interface WorkflowPreset {
  id: string;
  name: string;
  description?: string;
  steps: WorkflowPresetStep[];
  [key: string]: unknown;
}

/** v1.3.0 `WorkbenchConfig` 本地镜像扩展：工作流预设配置 */
export interface WorkbenchConfigV130Extras {
  workflowPresets?: WorkflowPreset[];
  activeWorkflowPresetId?: string;
  resetWorkflowPresets?: boolean;
}

export type WorkbenchConfigV130 = WorkbenchConfig & WorkbenchConfigV130Extras;

/** v1.3.0：默认 HTTP 桥地址（浏览器打开新版用） */
export const DEFAULT_HTTP_WORKBENCH_URL = 'http://127.0.0.1:3777';

/** v1.3.0：拼装浏览器打开工作台的 URL（保留基础地址查询串，追加 ?pipeline=<id>） */
export function buildBrowserOpenUrl(
  baseUrl?: string,
  pipelineId?: string,
): string {
  const raw = (baseUrl ?? '').trim() || DEFAULT_HTTP_WORKBENCH_URL;
  const pid = (pipelineId ?? '').trim();
  try {
    const url = new URL(raw);
    if (pid) url.searchParams.set('pipeline', pid);
    return url.toString();
  } catch {
    if (!pid) return raw;
    const sep = raw.includes('?') ? '&' : '?';
    return `${raw}${sep}pipeline=${encodeURIComponent(pid)}`;
  }
}

/** v1.1.0 `DagEdge` 本地镜像扩展：唯一 7 种连线语义 */
export interface DagEdgeV110Extras {
  canonicalKind?: string;
}

/** v1.2.0 `GateCheckResult` 本地镜像扩展：门禁检查目标 Agent */
export interface GateCheckResultV120Extras {
  targetAgentIds?: string[];
}

export type RoleSpecV110 = RoleSpec & RoleSpecV110Extras;
export type AgentRunRecordV110 = AgentRunRecord & AgentRunRecordV110Extras;
export type DagNodeV110 = DagNode & DagNodeV110Extras;
export type DagEdgeV110 = DagEdge & DagEdgeV110Extras;
export type GateCheckResultV120 = GateCheckResult & GateCheckResultV120Extras;

export const SCOPED_CONV_STORAGE_KEY = 'pinhaofan_scoped_conv_id';

/**
 * v2.4.0：读取 URL 查询参数 conversationId（兼容 conversation 别名）。
 * URL 带该参数时，当前浏览器标签页自动永久锁定到该主会话（多窗口并行不串台）。
 */
export function readUrlLockedConversationId(): string | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    const params = new URLSearchParams(window.location.search || '');
    const raw = (
      params.get('conversationId') ??
      params.get('conversation') ??
      ''
    ).trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

/**
 * v2.0.0：右侧同屏自动跟随模式快照选项。
 * 传入 `followHost`（codex / antigravity）时 HTTP 通道请求
 * `/api/snapshot?host=<followHost>&follow=1`，自动跟随该宿主最新活跃流水线。
 */
export interface SnapshotFetchOptions {
  followHost?: string;
  follow?: boolean;
}

/** 读取本面板持久化的宿主会话绑定（URL 级会话锁定优先级最高；容错无痕/禁存储环境） */
export function readStoredScopedConvId(): string | undefined {
  const urlLocked = readUrlLockedConversationId();
  if (urlLocked) return urlLocked;
  try {
    const value = window.sessionStorage.getItem(SCOPED_CONV_STORAGE_KEY);
    return value && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 读取 HTTP 桥安全令牌（v2.0.0 品牌升级为 AgentSidecar，新旧注入方式双兼容）：
 * 1) 优先读取服务端注入的全局变量 window.__SIDECAR_TOKEN__（兼容旧 window.__PINHAOFAN_TOKEN__）；
 * 2) 其次读取 <meta name="sidecar-token" content="...">（兼容旧 name="pinhaofan-token"）；
 * 3) 最后读取 URL 查询参数 ?token=...。
 */
export function readHttpAuthToken(): string {
  try {
    if (typeof window !== 'undefined') {
      const w = window as unknown as {
        __SIDECAR_TOKEN__?: unknown;
        __PINHAOFAN_TOKEN__?: unknown;
      };
      const sidecar =
        typeof w.__SIDECAR_TOKEN__ === 'string' ? w.__SIDECAR_TOKEN__.trim() : '';
      if (sidecar) return sidecar;
      const legacy =
        typeof w.__PINHAOFAN_TOKEN__ === 'string'
          ? w.__PINHAOFAN_TOKEN__.trim()
          : '';
      if (legacy) return legacy;
    }
  } catch {
    // 忽略全局变量读取失败
  }
  try {
    const meta = document.querySelector(
      'meta[name="sidecar-token"], meta[name="pinhaofan-token"]',
    );
    const content = meta?.getAttribute('content')?.trim();
    if (content) return content;
  } catch {
    // 忽略 DOM 读取失败
  }
  try {
    const fromQuery = new URLSearchParams(window.location.search).get('token');
    if (fromQuery && fromQuery.trim()) return fromQuery.trim();
  } catch {
    // 忽略 URL 解析失败
  }
  return '';
}

/** 为同源 HTTP 请求统一附带鉴权头（token 为空时不附加；同时携带新旧双头兼容后端） */
function withHttpAuthHeaders(
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = readHttpAuthToken();
  if (token) {
    headers['x-sidecar-token'] = token;
    headers['x-pinhaofan-token'] = token;
  }
  return headers;
}

/* ------------------ v2.0.0 右侧同屏自动跟随运行时状态（供 SSE 回调读取） ------------------ */

let followRuntimeHost: string | undefined;
let followRuntimeRequested = false;
let followRuntimeActive = false;
/** v2.4.0：URL 级会话锁定（存在时所有快照请求强制带上该 conversationId 并严格隔离） */
let lockedRuntimeConversationId: string | undefined;

/**
 * 由 App 壳层同步跟随状态：
 * - host 为空 → 退出跟随模式（普通工作台）；
 * - active=true → 跟随 host 最新活跃流水线；
 * - active=false 且 host 存在 → 已暂停跟随（固定查看某条流水线，SSE 不抢覆盖，由轮询刷新）；
 * - lockedConversationId 存在 → URL 级会话锁定，优先按该主会话严格隔离。
 */
export function setFollowRuntimeState(
  host: string | undefined,
  active: boolean,
  lockedConversationId?: string,
): void {
  const trimmed = (host ?? '').trim();
  followRuntimeHost = trimmed || undefined;
  followRuntimeRequested = Boolean(followRuntimeHost);
  followRuntimeActive = Boolean(followRuntimeHost) && active;
  const locked = (lockedConversationId ?? '').trim();
  lockedRuntimeConversationId = locked || undefined;
}

export function getFollowRuntimeState(): {
  host?: string;
  requested: boolean;
  active: boolean;
  lockedConversationId?: string;
} {
  return {
    ...(followRuntimeHost ? { host: followRuntimeHost } : {}),
    requested: followRuntimeRequested,
    active: followRuntimeActive,
    ...(lockedRuntimeConversationId
      ? { lockedConversationId: lockedRuntimeConversationId }
      : {}),
  };
}

/** v2.4.0：解析当前标签页的会话锁定（运行时同步值优先，其次直接读 URL 查询参数） */
function resolveLockedConversationId(): string | undefined {
  return getFollowRuntimeState().lockedConversationId ?? readUrlLockedConversationId();
}

/** 规范化跟随宿主参数：仅接受 codex / antigravity，其余一律视为未指定 */
function normalizeFollowHostValue(value?: string): string {
  const host = (value ?? '').trim().toLowerCase();
  return host === 'codex' || host === 'antigravity' ? host : '';
}

/** 读取 HTTP 桥 SSE 流地址（token 以查询参数形式携带） */
function buildHttpStreamUrl(): string {
  const token = readHttpAuthToken();
  return token
    ? `/api/stream?token=${encodeURIComponent(token)}`
    : '/api/stream';
}

export interface StartExternalTaskInput {
  title?: string;
  cwd: string;
  prompt: string;
  profileId?: string;
  gateCommands?: Array<{ name: string; command: string }>;
  enableAutoReview?: boolean;
  maxReviewRounds?: number;
}

export interface StartExternalTaskResponse {
  pipelineId: string;
  title: string;
  profileId: string;
}

export interface UiHostCapabilities {
  mode: 'mcp-app' | 'http';
  canUpdateModelContext: boolean;
  canSendMessage: boolean;
  canOpenWorkspaceFile: boolean;
  /** v1.3.0：宿主是否声明支持打开外部链接（openLinks） */
  canOpenLink?: boolean;
}

export interface GlobalAgentProbeResponse {
  adapters: AdapterProbeStatus[];
  newlyDiscoveredCount: number;
  lastProbeAt?: string;
}

/**
 * v1.4.0 总控注册 Agent 入参：
 * - `{ kind: 'cli-quick'; id: string }`：零参数一键接入已探测到的本机 CLI（后端内置配方自动完成注册）；
 * - `kind: 'cli'`：传统自定义 CLI 配置，v1.4.0 起 `argsTemplate` 可选；
 * - `kind: 'openai-compat'` 与既有调用保持兼容。
 */
export type RegisterGlobalAgentInput = {
  kind?: 'cli-quick' | 'cli' | 'openai-compat' | (string & {});
  /** cli-quick 形态：直接传已探测到的候选 CLI id */
  id?: string;
  /** cli 形态：完整自定义 CLI 配置（argsTemplate 可选） */
  cli?: {
    id?: string;
    displayName?: string;
    command?: string;
    argsTemplate?: string[];
    parser?: string;
    [key: string]: unknown;
  };
  /** cli 形态（顶层兼容）：可选参数模板 */
  argsTemplate?: string[] | string;
  /** openai-compat 形态 */
  spec?: Record<string, unknown>;
  costTier?: string;
  defaultModel?: string;
  [key: string]: unknown;
};

export interface GlobalCleanupResponse {
  ok: boolean;
  message: string;
  freedBytes: number;
  affectedCount: number;
  overview: GlobalOverviewPayload;
}

/** v1.6.1：按主会话定向清理历史流水线入参（运行中/活跃流水线由后端自动跳过） */
export interface GlobalRunCleanupInput {
  conversationId?: string;
  olderThanDays?: number;
  dryRun?: boolean;
  /** 可选：仅裁剪事件日志而不删除整条流水线（兼容旧清理端点） */
  pruneEventsOnly?: boolean;
}

export interface GlobalUpgradeResponse {
  ok?: boolean;
  currentVersion?: string;
  sourceVersion?: string;
  hasUpdate?: boolean;
  message?: string;
  impact?: { summary?: string };
}

export interface GlobalBugReportResponse {
  markdown: string;
  issueUrl?: string;
}

/** 内部主 Agent 对话入参（0 宿主 Token；保留 /api/global/boss/chat 向后兼容；无 pipelineId 时自动新建流水线） */
export interface BossChatInput {
  pipelineId?: string;
  cwd?: string;
  title?: string;
  message: string;
  roleId?: string;
  profileId?: string;
  conversationId?: string;
  autoDispatch?: boolean;
}

export interface BossChatResponse {
  pipelineId: string;
  boss: BossSessionState;
  snapshot?: WorkbenchSnapshot;
}

/** 内部主 Agent（项目经理-Max）确认并派单执行（0-Token 自治闭环，API 路径保持 /api/global/boss/dispatch 不变）入参 */
export interface BossDispatchInput {
  pipelineId: string;
  prompt?: string;
  gateCommands?: Array<{ name: string; command: string }>;
  enableAutoReview?: boolean;
  conversationId?: string;
}

export interface BossDispatchResponse {
  pipelineId: string;
  boss: BossSessionState;
  /** MCP / HTTP 镜像附带的最新快照（可选，便于 UI 立即刷新） */
  snapshot?: WorkbenchSnapshot;
}

/** v1.0.0 节点级手动续跑 / 重跑 / 汇报主 AI 结果 */
export interface RetryAgentResult {
  pipelineId: string;
  mode: 'resume' | 'retry' | 'report_host';
  agent?: AgentRunRecord;
  reportText?: string;
}

export interface RetryAgentResponse extends WorkbenchSnapshot {
  retryResult?: RetryAgentResult;
}

/** 极简前端传输契约：只保留观察、真人发消息、暂停/续跑、摘要同步与文件跳转 */
export interface WorkbenchTransport {
  connect(onSnapshot: (snap: WorkbenchSnapshot) => void): Promise<UiHostCapabilities>;
  fetchSnapshot(
    pipelineId?: string,
    sinceSeq?: number,
    conversationId?: string,
    strictSessionScope?: boolean,
    options?: SnapshotFetchOptions,
  ): Promise<WorkbenchSnapshot>;
  /**
   * v2.0.0：快照获取别名（getSnapshot 支持传入 `{ followHost }`）。
   * HTTP 通道等价请求 `/api/snapshot?host=<followHost>&follow=1`，自动跟随宿主最新活跃流水线。
   */
  getSnapshot?(options?: SnapshotFetchOptions): Promise<WorkbenchSnapshot>;
  sendHumanMessage(input: {
    agentId: string;
    content: string;
    mode: MessageDeliveryMode;
    conversationId?: string;
    strictSessionScope?: boolean;
  }): Promise<WorkbenchSnapshot>;
  controlAgent(input: {
    agentId: string;
    action: 'pause' | 'resume';
    conversationId?: string;
    strictSessionScope?: boolean;
  }): Promise<WorkbenchSnapshot>;
  /** 一键续跑指定流水线内已暂停子 Agent，并返回最新快照（0 主 AI Token） */
  resumePipeline(
    pipelineId: string,
    conversationId?: string,
    strictSessionScope?: boolean,
  ): Promise<WorkbenchSnapshot>;
  /** 节点级手动续跑 / 重跑 / 汇报主 AI（v1.0.0，0 主 AI Token） */
  retryAgent(
    pipelineId: string,
    agentId: string,
    mode: 'resume' | 'retry' | 'report_host',
    conversationId?: string,
    strictSessionScope?: boolean,
  ): Promise<RetryAgentResponse>;
  /** 0% 主 AI 直派（外部主 Agent 直接派单）：0 主 AI Token 创建并启动流水线 */
  startExternalTask(input: StartExternalTaskInput): Promise<StartExternalTaskResponse>;
  getDigest(params: { pipelineId?: string; agentId?: string }): Promise<string>;
  syncDigestToHost(label: string, digest: string): Promise<boolean>;
  openFileInHost(absolutePath: string): Promise<boolean>;
  /** 只读列出外部历史会话（Codex / Reasonix / AgentSidecar），0 主 AI Token */
  listExternalSessions(source?: string, limit?: number): Promise<ExternalSessionSummary[]>;
  /** 只读获取指定外部会话的压缩摘要，0 主 AI Token */
  getExternalSessionDigest(source: string, sessionId: string): Promise<string>;
  /** 只读获取链路追踪 Span 与 0-Token 测评报告，0 主 AI Token */
  getTraceAndEval(pipelineId?: string): Promise<TraceEvalPayload>;
  /** 数据分析与优化洞察聚合报表（跨 Antigravity / Codex），0 主 AI Token */
  getAnalyticsReport(windowDays?: number): Promise<AnalyticsReport>;
  /** 一键导出遥测数据（JSONL / OTLP JSON），0 主 AI Token */
  exportTelemetry(
    format: 'jsonl' | 'otlp-json',
    windowDays?: number,
  ): Promise<TelemetryExportResult>;
  /** 一键安全合并旧默认目录历史流水线（不覆盖现有、不删源目录），0 主 AI Token */
  mergeLegacyData(dryRun?: boolean): Promise<LegacyMergeResult>;
  /** 全局总控聚合概览（24h 低频适配器探测 + 生命周期扫描），0 主 AI Token */
  getGlobalOverview(forceProbe?: boolean): Promise<GlobalOverviewPayload>;
  /** 保存全局设置（遥测 / 保留策略 / 运行时守卫 / 档位 / 角色），返回最新概览 */
  saveGlobalSettings(patch: Record<string, unknown>): Promise<GlobalOverviewPayload>;
  /** 立即探测本机适配器与候选 CLI */
  probeAdapters(): Promise<GlobalAgentProbeResponse>;
  /** 注册本机 CLI 或 OpenAI 兼容 API Agent */
  registerAgent(input: Record<string, unknown>): Promise<GlobalOverviewPayload>;
  /** v1.4.0：注册本机 CLI（支持零参数 cli-quick 一键接入）或 OpenAI 兼容 API Agent */
  registerGlobalAgent(input: RegisterGlobalAgentInput): Promise<GlobalOverviewPayload>;
  /** 删除自定义 Agent（内置核心受保护） */
  removeAgent(id: string): Promise<GlobalOverviewPayload>;
  /** 生命周期安全回收：瘦身大日志 / 清理孤儿 / 删除单条历史流水线 */
  runLifecycleCleanup(input: {
    action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
    pipelineId?: string;
    conversationId?: string;
    dryRun?: boolean;
  }): Promise<GlobalCleanupResponse>;
  /** v1.6.1：按主会话定向清理历史流水线（olderThanDays 超龄、跳过运行中），dryRun 仅预览 */
  runCleanup(input: GlobalRunCleanupInput): Promise<GlobalCleanupResponse>;
  /** 检查本地更新；apply=true 时执行安全热升级 */
  checkOrApplyUpgrade(apply?: boolean): Promise<GlobalUpgradeResponse>;
  /** 生成脱敏 Bug 汇报 Markdown 与 GitHub Issue 预填链接 */
  draftBugReport(input?: {
    pipelineId?: string;
    note?: string;
  }): Promise<GlobalBugReportResponse>;
  /** 双模式无干扰：直接和内部主 Agent（项目经理-Max）聊天（澄清需求 / 确认方案，0 宿主 Token） */
  chatWithBoss(input: BossChatInput): Promise<BossChatResponse>;
  /** 确认方案后让内部主 Agent（项目经理-Max）自动派发执行 → 0-Token 门禁 → 独立审核 → 打回自修 */
  dispatchBossLoop(input: BossDispatchInput): Promise<BossDispatchResponse>;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** 兼容扁平与嵌套两种生命周期清理返回，统一成 UI 契约形状 */
function normalizeCleanupResponse(raw: unknown): GlobalCleanupResponse {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const result = (
    obj.result && typeof obj.result === 'object' ? obj.result : {}
  ) as Record<string, unknown>;
  const overview = (obj.overview ?? {}) as GlobalOverviewPayload;
  const matched = Array.isArray(obj.matched)
    ? obj.matched
    : Array.isArray(result.matched)
      ? result.matched
      : [];
  const skipped = Array.isArray(obj.skipped)
    ? obj.skipped
    : Array.isArray(result.skipped)
      ? result.skipped
      : [];
  const affectedCount =
    typeof obj.affectedCount === 'number' ? obj.affectedCount : matched.length;
  const matchedFreed = matched.reduce((sum, item) => {
    const value = (item as { bytesFreed?: unknown } | null)?.bytesFreed;
    return sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  }, 0);
  const freedBytes =
    typeof obj.freedBytes === 'number'
      ? obj.freedBytes
      : typeof result.totalBytesFreed === 'number'
        ? result.totalBytesFreed
        : typeof obj.totalBytesFreed === 'number'
          ? obj.totalBytesFreed
          : matchedFreed;
  const ok = typeof obj.ok === 'boolean' ? obj.ok : true;
  let message = typeof obj.message === 'string' ? obj.message : '';
  if (!message) {
    const dryRun = obj.dryRun === true || result.dryRun === true;
    if (affectedCount > 0) {
      message = dryRun
        ? `预演：可处理 ${affectedCount} 项，预计释放 ${formatByteSize(freedBytes)}`
        : `已处理 ${affectedCount} 项，释放 ${formatByteSize(freedBytes)}`;
    } else {
      const skipReason = skipped
        .map((item) => {
          const reason = (item as { reason?: unknown } | null)?.reason;
          return typeof reason === 'string' ? reason : '';
        })
        .find(Boolean);
      message = skipReason ? `未执行清理：${skipReason}` : '没有需要清理的数据';
    }
  }
  return { ok, message, freedBytes, affectedCount, overview };
}

function normalizeProbeResponse(raw: unknown): GlobalAgentProbeResponse {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const adapters = Array.isArray(obj.adapters)
    ? (obj.adapters as AdapterProbeStatus[])
    : [];
  const derived = adapters.filter((item) => item.available && !item.registered).length;
  const newlyDiscoveredCount =
    typeof obj.newlyDiscoveredCount === 'number'
      ? obj.newlyDiscoveredCount
      : derived;
  const lastProbeAt =
    typeof obj.lastProbeAt === 'string' ? obj.lastProbeAt : undefined;
  return {
    adapters,
    newlyDiscoveredCount,
    ...(lastProbeAt ? { lastProbeAt } : {}),
  };
}

function normalizeUpgradeResponse(raw: unknown): GlobalUpgradeResponse {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const impactRaw =
    obj.impact && typeof obj.impact === 'object'
      ? (obj.impact as Record<string, unknown>)
      : undefined;
  const changedFiles =
    impactRaw && Array.isArray(impactRaw.changedFiles)
      ? impactRaw.changedFiles
      : [];
  const summary =
    impactRaw && typeof impactRaw.summary === 'string'
      ? impactRaw.summary
      : undefined;
  const currentVersion =
    typeof obj.currentVersion === 'string'
      ? obj.currentVersion
      : typeof obj.installedVersion === 'string'
        ? obj.installedVersion
        : undefined;
  const sourceVersion =
    typeof obj.sourceVersion === 'string' ? obj.sourceVersion : undefined;
  const hasUpdate =
    typeof obj.hasUpdate === 'boolean'
      ? obj.hasUpdate
      : changedFiles.length > 0;
  const message = typeof obj.message === 'string' ? obj.message : undefined;
  const ok = typeof obj.ok === 'boolean' ? obj.ok : undefined;
  return {
    ...(ok !== undefined ? { ok } : {}),
    ...(currentVersion ? { currentVersion } : {}),
    ...(sourceVersion ? { sourceVersion } : {}),
    hasUpdate,
    ...(message ? { message } : {}),
    ...(summary ? { impact: { summary } } : {}),
  };
}

function normalizeBugReportResponse(raw: unknown): GlobalBugReportResponse {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const markdown = typeof obj.markdown === 'string' ? obj.markdown : '';
  const issueUrl =
    typeof obj.issueUrl === 'string'
      ? obj.issueUrl
      : typeof obj.githubIssueUrl === 'string'
        ? obj.githubIssueUrl
        : undefined;
  return { markdown, ...(issueUrl ? { issueUrl } : {}) };
}

async function readHttpError(resp: Response): Promise<Error> {
  let detail = '';
  try {
    const text = await resp.text();
    if (text) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
        if (typeof parsed.error === 'string') detail = parsed.error;
        else if (typeof parsed.message === 'string') detail = parsed.message;
        else detail = text.slice(0, 300);
      } catch {
        detail = text.slice(0, 300);
      }
    }
  } catch {
    // 忽略读取错误体失败
  }
  return new Error(detail || `请求失败（HTTP ${resp.status}）`);
}

async function getJson<T>(url: string): Promise<T> {
  const resp = await fetch(url, { headers: withHttpAuthHeaders() });
  if (!resp.ok) throw await readHttpError(resp);
  return (await resp.json()) as T;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: withHttpAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body ?? {}),
  });
  if (!resp.ok) throw await readHttpError(resp);
  return (await resp.json()) as T;
}

function emptyTraceEval(): TraceEvalPayload {
  return {
    telemetry: {
      traceEnabled: false,
      evalEnabled: false,
      crossSessionMonitorEnabled: false,
    },
    spans: [],
  };
}

function normalizeTraceEvalPayload(raw: unknown): TraceEvalPayload {
  if (
    raw &&
    typeof raw === 'object' &&
    'telemetry' in raw &&
    (raw as { telemetry?: unknown }).telemetry
  ) {
    const obj = raw as Partial<TraceEvalPayload>;
    const telemetry = obj.telemetry as TraceEvalPayload['telemetry'];
    return {
      telemetry: {
        traceEnabled: Boolean(telemetry.traceEnabled),
        evalEnabled: Boolean(telemetry.evalEnabled),
        crossSessionMonitorEnabled: Boolean(telemetry.crossSessionMonitorEnabled),
      },
      ...(obj.pipelineId ? { pipelineId: obj.pipelineId } : {}),
      spans: Array.isArray(obj.spans) ? obj.spans : [],
      ...(obj.evalReport ? { evalReport: obj.evalReport } : {}),
    };
  }
  return emptyTraceEval();
}

function normalizeExternalSessions(raw: unknown): ExternalSessionSummary[] {
  if (Array.isArray(raw)) return raw as ExternalSessionSummary[];
  if (raw && typeof raw === 'object') {
    const candidate = (raw as { sessions?: unknown }).sessions;
    if (Array.isArray(candidate)) return candidate as ExternalSessionSummary[];
  }
  return [];
}

function extractDigestText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    const obj = raw as { digest?: unknown; text?: unknown };
    if (typeof obj.digest === 'string') return obj.digest;
    if (typeof obj.text === 'string') return obj.text;
  }
  return '';
}

function isIframeHost(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function toFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

class McpAppTransport implements WorkbenchTransport {
  private readonly app = new App(
    { name: 'agent-sidecar', version: APP_VERSION },
    {},
  );
  private caps: UiHostCapabilities = {
    mode: 'mcp-app',
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenWorkspaceFile: true,
    canOpenLink: false,
  };

  async connect(
    onSnapshot: (snap: WorkbenchSnapshot) => void,
  ): Promise<UiHostCapabilities> {
    this.app.ontoolresult = (result) => {
      const sc = (result as { structuredContent?: unknown }).structuredContent;
      if (
        sc &&
        typeof sc === 'object' &&
        'pipelines' in sc &&
        Array.isArray((sc as { agents?: unknown }).agents) &&
        Array.isArray((sc as { roles?: unknown }).roles)
      ) {
        onSnapshot(sc as WorkbenchSnapshot);
      }
    };
    this.app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    await this.app.connect();
    const ctx = this.app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const hostCaps = this.app.getHostCapabilities() as Record<string, unknown> | undefined;
    this.caps = {
      mode: 'mcp-app',
      canUpdateModelContext: Boolean(hostCaps?.updateModelContext),
      canSendMessage: Boolean(hostCaps?.message),
      canOpenWorkspaceFile: true,
      canOpenLink: Boolean(hostCaps?.openLinks),
    };
    return this.caps;
  }

  private async callUiTool<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const res = await this.app.callServerTool({ name, arguments: args });
    const payload = res as unknown as {
      isError?: boolean;
      content?: Array<{ type?: string; text?: string }>;
      structuredContent?: T;
    };
    if (payload.isError) {
      const text = (payload.content ?? [])
        .map((item) => (item && typeof item.text === 'string' ? item.text : ''))
        .filter(Boolean)
        .join('\n');
      throw new Error(text || `${name} 调用失败`);
    }
    return payload.structuredContent as T;
  }

  fetchSnapshot(
    pipelineId?: string,
    sinceSeq = 0,
    conversationId?: string,
    strictSessionScope?: boolean,
    _options?: SnapshotFetchOptions,
  ): Promise<WorkbenchSnapshot> {
    return this.callUiTool<WorkbenchSnapshot>('ui_snapshot', {
      ...(pipelineId ? { pipelineId } : {}),
      sinceSeq,
      ...(conversationId ? { conversationId } : {}),
      ...(strictSessionScope !== undefined ? { strictSessionScope } : {}),
    });
  }

  /** v2.0.0：getSnapshot 别名（MCP 通道无宿主跟随参数，保持与 fetchSnapshot 等价） */
  getSnapshot(options?: SnapshotFetchOptions): Promise<WorkbenchSnapshot> {
    return this.fetchSnapshot(undefined, 0, undefined, false, options);
  }

  sendHumanMessage(input: {
    agentId: string;
    content: string;
    mode: MessageDeliveryMode;
    conversationId?: string;
    strictSessionScope?: boolean;
  }): Promise<WorkbenchSnapshot> {
    return this.callUiTool<WorkbenchSnapshot>('ui_human_message', {
      agentId: input.agentId,
      content: input.content,
      mode: input.mode,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.strictSessionScope !== undefined
        ? { strictSessionScope: input.strictSessionScope }
        : {}),
    });
  }

  controlAgent(input: {
    agentId: string;
    action: 'pause' | 'resume';
    conversationId?: string;
    strictSessionScope?: boolean;
  }): Promise<WorkbenchSnapshot> {
    return this.callUiTool<WorkbenchSnapshot>('ui_control_agent', {
      agentId: input.agentId,
      action: input.action,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.strictSessionScope !== undefined
        ? { strictSessionScope: input.strictSessionScope }
        : {}),
    });
  }

  resumePipeline(
    pipelineId: string,
    conversationId?: string,
    strictSessionScope?: boolean,
  ): Promise<WorkbenchSnapshot> {
    return this.callUiTool<WorkbenchSnapshot>('ui_resume_pipeline', {
      pipelineId,
      ...(conversationId ? { conversationId } : {}),
      ...(strictSessionScope !== undefined ? { strictSessionScope } : {}),
    });
  }

  retryAgent(
    pipelineId: string,
    agentId: string,
    mode: 'resume' | 'retry' | 'report_host',
    conversationId?: string,
    strictSessionScope?: boolean,
  ): Promise<RetryAgentResponse> {
    const args: Record<string, unknown> = { pipelineId, agentId, mode };
    if (conversationId) args.conversationId = conversationId;
    if (strictSessionScope !== undefined) {
      args.strictSessionScope = strictSessionScope;
    }
    return this.callUiTool<RetryAgentResponse>('ui_retry_agent', args);
  }

  startExternalTask(
    input: StartExternalTaskInput,
  ): Promise<StartExternalTaskResponse> {
    return this.callUiTool<StartExternalTaskResponse>(
      'ui_start_external_task',
      input as unknown as Record<string, unknown>,
    );
  }

  async getDigest(params: {
    pipelineId?: string;
    agentId?: string;
  }): Promise<string> {
    const res = await this.callUiTool<{ digest?: string }>('ui_get_digest', params);
    return res?.digest ?? '';
  }

  async syncDigestToHost(label: string, digest: string): Promise<boolean> {
    if (!digest) return false;
    if (this.caps.canUpdateModelContext) {
      await this.app.updateModelContext({
        content: [
          {
            type: 'text',
            text: digest,
            _meta: {
              'com.google.antigravity/ui': {
                label,
                description: '来自 AgentSidecar 看板的压缩子 Agent 摘要',
              },
            },
          } as never,
        ],
      });
      return true;
    }
    if (this.caps.canSendMessage) {
      await this.app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: digest }],
      });
      return true;
    }
    return false;
  }

  async openFileInHost(absolutePath: string): Promise<boolean> {
    try {
      const req = {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: toFileUri(absolutePath) },
      } as unknown as Parameters<App['request']>[0];
      const result = await this.app.request(
        req,
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      return !result?.isError;
    } catch {
      return false;
    }
  }

  async listExternalSessions(
    source?: string,
    limit = 25,
  ): Promise<ExternalSessionSummary[]> {
    const args: Record<string, unknown> = { limit };
    if (source) args.source = source;
    const res = await this.callUiTool<unknown>('ui_list_sessions', args);
    return normalizeExternalSessions(res);
  }

  async getExternalSessionDigest(source: string, sessionId: string): Promise<string> {
    const res = await this.callUiTool<unknown>('ui_get_external_digest', {
      source,
      sessionId,
    });
    return extractDigestText(res);
  }

  async getTraceAndEval(pipelineId?: string): Promise<TraceEvalPayload> {
    const args: Record<string, unknown> = {};
    if (pipelineId) args.pipelineId = pipelineId;
    const res = await this.callUiTool<unknown>('ui_get_trace_eval', args);
    return normalizeTraceEvalPayload(res);
  }

  getAnalyticsReport(windowDays?: number): Promise<AnalyticsReport> {
    return this.callUiTool<AnalyticsReport>('ui_analytics_report', {
      ...(windowDays !== undefined ? { windowDays } : {}),
    });
  }

  exportTelemetry(
    format: 'jsonl' | 'otlp-json',
    windowDays?: number,
  ): Promise<TelemetryExportResult> {
    return this.callUiTool<TelemetryExportResult>('ui_export_telemetry', {
      format,
      ...(windowDays !== undefined ? { windowDays } : {}),
    });
  }

  mergeLegacyData(dryRun?: boolean): Promise<LegacyMergeResult> {
    return this.callUiTool<LegacyMergeResult>('ui_merge_legacy_data', {
      ...(dryRun !== undefined ? { dryRun } : {}),
    });
  }

  getGlobalOverview(forceProbe?: boolean): Promise<GlobalOverviewPayload> {
    return this.callUiTool<GlobalOverviewPayload>(
      'ui_global_overview',
      forceProbe ? { forceProbe: true } : {},
    );
  }

  saveGlobalSettings(patch: Record<string, unknown>): Promise<GlobalOverviewPayload> {
    return this.callUiTool<GlobalOverviewPayload>('ui_save_settings', patch);
  }

  async probeAdapters(): Promise<GlobalAgentProbeResponse> {
    const res = await this.callUiTool<unknown>('ui_probe_adapters', {});
    return normalizeProbeResponse(res);
  }

  registerAgent(input: Record<string, unknown>): Promise<GlobalOverviewPayload> {
    return this.callUiTool<GlobalOverviewPayload>('ui_register_agent', input);
  }

  registerGlobalAgent(
    input: RegisterGlobalAgentInput,
  ): Promise<GlobalOverviewPayload> {
    return this.registerAgent(input);
  }

  removeAgent(id: string): Promise<GlobalOverviewPayload> {
    return this.callUiTool<GlobalOverviewPayload>('ui_remove_agent', { id });
  }

  async runLifecycleCleanup(input: {
    action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
    pipelineId?: string;
    conversationId?: string;
    dryRun?: boolean;
  }): Promise<GlobalCleanupResponse> {
    const res = await this.callUiTool<unknown>('ui_lifecycle_cleanup', input);
    return normalizeCleanupResponse(res);
  }

  async runCleanup(input: GlobalRunCleanupInput): Promise<GlobalCleanupResponse> {
    const args: Record<string, unknown> = {};
    if (input.conversationId) args.conversationId = input.conversationId;
    if (
      typeof input.olderThanDays === 'number' &&
      Number.isFinite(input.olderThanDays)
    ) {
      args.olderThanDays = input.olderThanDays;
    }
    if (typeof input.dryRun === 'boolean') args.dryRun = input.dryRun;
    if (typeof input.pruneEventsOnly === 'boolean') {
      args.pruneEventsOnly = input.pruneEventsOnly;
    }
    const res = await this.callUiTool<unknown>('ui_cleanup', args);
    return normalizeCleanupResponse(res);
  }

  async checkOrApplyUpgrade(apply?: boolean): Promise<GlobalUpgradeResponse> {
    const res = await this.callUiTool<unknown>('ui_check_upgrade', {
      apply: Boolean(apply),
    });
    return normalizeUpgradeResponse(res);
  }

  async draftBugReport(input?: {
    pipelineId?: string;
    note?: string;
  }): Promise<GlobalBugReportResponse> {
    const res = await this.callUiTool<unknown>('ui_bug_report', input ?? {});
    return normalizeBugReportResponse(res);
  }

  chatWithBoss(input: BossChatInput): Promise<BossChatResponse> {
    const args: Record<string, unknown> = { message: input.message };
    if (input.pipelineId) args.pipelineId = input.pipelineId;
    if (input.cwd) args.cwd = input.cwd;
    if (input.title) args.title = input.title;
    if (input.roleId) args.roleId = input.roleId;
    if (input.profileId) args.profileId = input.profileId;
    if (input.conversationId) args.conversationId = input.conversationId;
    if (input.autoDispatch !== undefined) args.autoDispatch = input.autoDispatch;
    return this.callUiTool<BossChatResponse>('ui_boss_chat', args);
  }

  dispatchBossLoop(input: BossDispatchInput): Promise<BossDispatchResponse> {
    const args: Record<string, unknown> = { pipelineId: input.pipelineId };
    if (input.prompt) args.prompt = input.prompt;
    if (input.gateCommands) args.gateCommands = input.gateCommands;
    if (input.enableAutoReview !== undefined) {
      args.enableAutoReview = input.enableAutoReview;
    }
    if (input.conversationId) args.conversationId = input.conversationId;
    return this.callUiTool<BossDispatchResponse>('ui_boss_dispatch', args);
  }
}

class HttpWorkbenchTransport implements WorkbenchTransport {
  async connect(
    onSnapshot: (snap: WorkbenchSnapshot) => void,
  ): Promise<UiHostCapabilities> {
    const follow = getFollowRuntimeState();
    const lockedConvId = resolveLockedConversationId();
    const storedConvId =
      follow.host && !lockedConvId ? undefined : readStoredScopedConvId();
    // 修复 Web 镜像永久空白：浏览器直接打开 Web 镜像时没有会话绑定，不能传严格会话作用域
    // v2.0.0：跟随模式下请求 /api/snapshot?host=<host>&follow=1，忽略单会话绑定
    // v2.4.0：URL 级 conversationId 锁定时，强制只按该主会话严格隔离拉取
    const initial = lockedConvId
      ? await this.fetchSnapshot(undefined, 0, lockedConvId, true, {
          follow: false,
        })
      : follow.host && follow.active
        ? await this.fetchSnapshot(undefined, 0, undefined, false, {
            followHost: normalizeFollowHostValue(follow.host),
          })
        : await this.fetchSnapshot(
            undefined,
            0,
            storedConvId,
            Boolean(storedConvId),
          );
    onSnapshot(initial);
    try {
      const es = new EventSource(buildHttpStreamUrl());
      es.onmessage = async () => {
        try {
          const lockedConv = resolveLockedConversationId();
          if (lockedConv) {
            // v2.4.0：URL 级会话锁定，SSE 推送始终带锁定 conversationId 严格拉取，绝不被同宿主其他窗口或 Antigravity 切走
            onSnapshot(
              await this.fetchSnapshot(undefined, 0, lockedConv, true, {
                follow: false,
              }),
            );
            return;
          }
          const state = getFollowRuntimeState();
          if (state.host && state.active) {
            // v2.0.0：跟随 Codex/Antigravity 同屏自动切到最新活跃流水线；
            // v2.1.2：始终携带 followHost 请求，严格锁定该宿主，绝不被 Antigravity 推送切走
            onSnapshot(
              await this.fetchSnapshot(undefined, 0, undefined, false, {
                followHost: normalizeFollowHostValue(state.host),
              }),
            );
            return;
          }
          if (state.host && !state.active) {
            // 用户已暂停跟随：固定查看当前流水线，由 App 轮询刷新，不让 SSE 抢覆盖
            return;
          }
          const convId = readStoredScopedConvId();
          onSnapshot(
            await this.fetchSnapshot(undefined, 0, convId, Boolean(convId)),
          );
        } catch {
          // ignore
        }
      };
    } catch {
      // fallback polling
    }
    return {
      mode: 'http',
      canUpdateModelContext: false,
      canSendMessage: false,
      canOpenWorkspaceFile: false,
      canOpenLink: true,
    };
  }

  async fetchSnapshot(
    pipelineId?: string,
    sinceSeq = 0,
    conversationId?: string,
    strictSessionScope?: boolean,
    options?: SnapshotFetchOptions,
  ): Promise<WorkbenchSnapshot> {
    const lockedConvId = resolveLockedConversationId();
    const effectiveConversationId = lockedConvId || conversationId;
    const effectiveStrict = lockedConvId ? true : strictSessionScope;
    const q = new URLSearchParams();
    if (pipelineId) q.set('pipelineId', pipelineId);
    if (sinceSeq > 0) q.set('sinceSeq', String(sinceSeq));
    if (effectiveConversationId) q.set('conversationId', effectiveConversationId);
    if (effectiveStrict) q.set('strictSessionScope', '1');
    // v2.0.0：显式 followHost 优先（规范化合法宿主，严格锁定该宿主）；
    // 未指定 pipelineId/会话时若跟随运行时处于激活态自动附带（绝不被其他宿主推送切走）
    // v2.4.0：存在 URL 级会话锁定时禁止附带 host/follow，确保严格按 conversationId 隔离（优先于 follow=1）
    const followState = getFollowRuntimeState();
    const followHost = lockedConvId
      ? ''
      : (() => {
          const explicit = normalizeFollowHostValue(
            typeof options?.followHost === 'string' ? options.followHost : '',
          );
          if (explicit) return explicit;
          if (
            options?.follow === false ||
            pipelineId ||
            effectiveConversationId ||
            effectiveStrict ||
            !followState.active
          ) {
            return '';
          }
          return normalizeFollowHostValue(followState.host);
        })();
    if (followHost) {
      q.set('host', followHost);
      q.set('follow', '1');
    }
    const resp = await fetch(`/api/snapshot?${q.toString()}`, {
      headers: withHttpAuthHeaders(),
    });
    if (!resp.ok) throw await readHttpError(resp);
    return (await resp.json()) as WorkbenchSnapshot;
  }

  /**
   * v2.0.0：getSnapshot 别名，支持传入 `{ followHost }`：
   * HTTP 通道请求 `/api/snapshot?host=${followHost}&follow=1`。
   */
  getSnapshot(options?: SnapshotFetchOptions): Promise<WorkbenchSnapshot> {
    return this.fetchSnapshot(undefined, 0, undefined, false, options);
  }

  async sendHumanMessage(input: {
    agentId: string;
    content: string;
    mode: MessageDeliveryMode;
    conversationId?: string;
    strictSessionScope?: boolean;
  }): Promise<WorkbenchSnapshot> {
    const resp = await fetch('/api/message', {
      method: 'POST',
      headers: withHttpAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ...input, from: 'human' }),
    });
    if (!resp.ok) throw await readHttpError(resp);
    const convId = input.conversationId ?? readStoredScopedConvId();
    const strict = input.strictSessionScope ?? Boolean(convId);
    return this.fetchSnapshot(undefined, 0, convId, strict);
  }

  async controlAgent(input: {
    agentId: string;
    action: 'pause' | 'resume';
    conversationId?: string;
    strictSessionScope?: boolean;
  }): Promise<WorkbenchSnapshot> {
    const resp = await fetch('/api/control', {
      method: 'POST',
      headers: withHttpAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(input),
    });
    if (!resp.ok) throw await readHttpError(resp);
    const convId = input.conversationId ?? readStoredScopedConvId();
    const strict = input.strictSessionScope ?? Boolean(convId);
    return this.fetchSnapshot(undefined, 0, convId, strict);
  }

  async resumePipeline(
    pipelineId: string,
    conversationId?: string,
    strictSessionScope?: boolean,
  ): Promise<WorkbenchSnapshot> {
    const resp = await fetch('/api/pipeline/resume', {
      method: 'POST',
      headers: withHttpAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        pipelineId,
        ...(conversationId ? { conversationId } : {}),
        ...(strictSessionScope !== undefined ? { strictSessionScope } : {}),
      }),
    });
    if (!resp.ok) throw await readHttpError(resp);
    const convId = conversationId ?? readStoredScopedConvId();
    const strict = strictSessionScope ?? Boolean(convId);
    return this.fetchSnapshot(pipelineId, 0, convId, strict);
  }

  async retryAgent(
    pipelineId: string,
    agentId: string,
    mode: 'resume' | 'retry' | 'report_host',
    conversationId?: string,
    strictSessionScope?: boolean,
  ): Promise<RetryAgentResponse> {
    const raw = await postJson<
      RetryAgentResult | { retryResult?: RetryAgentResult }
    >('/api/agent/retry', {
      pipelineId,
      agentId,
      mode,
      ...(conversationId ? { conversationId } : {}),
    });
    const retryResult =
      raw && typeof raw === 'object' && 'retryResult' in raw && raw.retryResult
        ? raw.retryResult
        : (raw as RetryAgentResult);
    const convId = conversationId ?? readStoredScopedConvId();
    const strict = strictSessionScope ?? Boolean(convId);
    const snap = await this.fetchSnapshot(pipelineId, 0, convId, strict);
    return retryResult ? { ...snap, retryResult } : snap;
  }

  startExternalTask(
    input: StartExternalTaskInput,
  ): Promise<StartExternalTaskResponse> {
    return postJson<StartExternalTaskResponse>(
      '/api/global/external-task',
      input,
    );
  }

  async getDigest(params: {
    pipelineId?: string;
    agentId?: string;
  }): Promise<string> {
    const q = new URLSearchParams();
    if (params.agentId) q.set('agentId', params.agentId);
    if (params.pipelineId) q.set('pipelineId', params.pipelineId);
    const resp = await fetch(`/api/digest?${q.toString()}`, {
      headers: withHttpAuthHeaders(),
    });
    const data = (await resp.json()) as { digest?: string };
    return data.digest ?? '';
  }

  async syncDigestToHost(_label: string, digest: string): Promise<boolean> {
    if (!digest) return false;
    await navigator.clipboard?.writeText(digest).catch(() => undefined);
    return true;
  }

  async openFileInHost(_absolutePath: string): Promise<boolean> {
    return false;
  }

  async listExternalSessions(
    source?: string,
    limit = 25,
  ): Promise<ExternalSessionSummary[]> {
    const q = new URLSearchParams();
    if (source) q.set('source', source);
    q.set('limit', String(limit));
    try {
      const resp = await fetch(`/api/sessions?${q.toString()}`, {
        headers: withHttpAuthHeaders(),
      });
      if (!resp.ok) return [];
      return normalizeExternalSessions((await resp.json()) as unknown);
    } catch {
      return [];
    }
  }

  async getExternalSessionDigest(source: string, sessionId: string): Promise<string> {
    const q = new URLSearchParams();
    q.set('source', source);
    q.set('sessionId', sessionId);
    try {
      const resp = await fetch(`/api/sessions/digest?${q.toString()}`, {
        headers: withHttpAuthHeaders(),
      });
      if (!resp.ok) return '';
      return extractDigestText((await resp.json()) as unknown);
    } catch {
      return '';
    }
  }

  async getTraceAndEval(pipelineId?: string): Promise<TraceEvalPayload> {
    const q = new URLSearchParams();
    if (pipelineId) q.set('pipelineId', pipelineId);
    try {
      const resp = await fetch(`/api/trace?${q.toString()}`, {
        headers: withHttpAuthHeaders(),
      });
      if (!resp.ok) return emptyTraceEval();
      return normalizeTraceEvalPayload((await resp.json()) as unknown);
    } catch {
      return emptyTraceEval();
    }
  }

  async getAnalyticsReport(windowDays?: number): Promise<AnalyticsReport> {
    const q = new URLSearchParams();
    if (windowDays !== undefined) q.set('windowDays', String(windowDays));
    const query = q.toString();
    return getJson<AnalyticsReport>(
      `/api/global/analytics${query ? `?${query}` : ''}`,
    );
  }

  exportTelemetry(
    format: 'jsonl' | 'otlp-json',
    windowDays?: number,
  ): Promise<TelemetryExportResult> {
    return postJson<TelemetryExportResult>('/api/global/analytics/export', {
      format,
      ...(windowDays !== undefined ? { windowDays } : {}),
    });
  }

  mergeLegacyData(dryRun?: boolean): Promise<LegacyMergeResult> {
    return postJson<LegacyMergeResult>('/api/global/analytics/merge-legacy', {
      ...(dryRun !== undefined ? { dryRun } : {}),
    });
  }

  getGlobalOverview(forceProbe?: boolean): Promise<GlobalOverviewPayload> {
    return getJson<GlobalOverviewPayload>(
      `/api/global/overview${forceProbe ? '?forceProbe=1' : ''}`,
    );
  }

  saveGlobalSettings(patch: Record<string, unknown>): Promise<GlobalOverviewPayload> {
    return postJson<GlobalOverviewPayload>('/api/global/settings', patch);
  }

  async probeAdapters(): Promise<GlobalAgentProbeResponse> {
    const res = await postJson<unknown>('/api/global/adapters/probe', {});
    return normalizeProbeResponse(res);
  }

  registerAgent(input: Record<string, unknown>): Promise<GlobalOverviewPayload> {
    return postJson<GlobalOverviewPayload>('/api/global/agents/register', input);
  }

  registerGlobalAgent(
    input: RegisterGlobalAgentInput,
  ): Promise<GlobalOverviewPayload> {
    return this.registerAgent(input);
  }

  removeAgent(id: string): Promise<GlobalOverviewPayload> {
    return postJson<GlobalOverviewPayload>('/api/global/agents/remove', { id });
  }

  async runLifecycleCleanup(input: {
    action: 'slim_logs' | 'clean_orphans' | 'delete_pipeline';
    pipelineId?: string;
    conversationId?: string;
    dryRun?: boolean;
  }): Promise<GlobalCleanupResponse> {
    const res = await postJson<unknown>('/api/global/lifecycle/cleanup', input);
    return normalizeCleanupResponse(res);
  }

  async runCleanup(input: GlobalRunCleanupInput): Promise<GlobalCleanupResponse> {
    const body: Record<string, unknown> = {};
    if (input.conversationId) body.conversationId = input.conversationId;
    if (
      typeof input.olderThanDays === 'number' &&
      Number.isFinite(input.olderThanDays)
    ) {
      body.olderThanDays = input.olderThanDays;
    }
    if (typeof input.dryRun === 'boolean') body.dryRun = input.dryRun;
    if (typeof input.pruneEventsOnly === 'boolean') {
      body.pruneEventsOnly = input.pruneEventsOnly;
    }
    const res = await postJson<unknown>('/api/global/cleanup', body);
    return normalizeCleanupResponse(res);
  }

  async checkOrApplyUpgrade(apply?: boolean): Promise<GlobalUpgradeResponse> {
    const res = await postJson<unknown>('/api/global/upgrade', {
      apply: Boolean(apply),
    });
    return normalizeUpgradeResponse(res);
  }

  async draftBugReport(input?: {
    pipelineId?: string;
    note?: string;
  }): Promise<GlobalBugReportResponse> {
    const res = await postJson<unknown>('/api/global/bug-report', input ?? {});
    return normalizeBugReportResponse(res);
  }

  chatWithBoss(input: BossChatInput): Promise<BossChatResponse> {
    return postJson<BossChatResponse>('/api/global/boss/chat', input);
  }

  dispatchBossLoop(input: BossDispatchInput): Promise<BossDispatchResponse> {
    return postJson<BossDispatchResponse>('/api/global/boss/dispatch', input);
  }
}

export function createTransport(): WorkbenchTransport {
  return isIframeHost() ? new McpAppTransport() : new HttpWorkbenchTransport();
}
