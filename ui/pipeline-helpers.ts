// 流水线列表排序、打开语义与 ?pipeline= 直达 URL 的纯函数辅助（0-Token，可单测）
import {
  GATE_KINDS,
  inferGateKind as inferSharedGateKind,
  type GateKind,
  type PipelineRecord,
} from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';
import { isUuidLike, normalizeNodeStatus } from './dag-layout.js';

export type { GateKind };
export { GATE_KINDS };

/** 按最新时间倒序：updatedAt 降序，相等时按 createdAt 降序 */
export function sortByLatestTime<T>(
  list: readonly T[],
  getUpdatedAt: (item: T) => string | undefined,
  getCreatedAt?: (item: T) => string | undefined,
): T[] {
  return [...list].sort((a, b) => {
    const updated = (getUpdatedAt(b) ?? '').localeCompare(getUpdatedAt(a) ?? '');
    if (updated !== 0) return updated;
    const created = (getCreatedAt?.(b) ?? '').localeCompare(getCreatedAt?.(a) ?? '');
    return created;
  });
}

/** 流水线记录默认「最新优先」排序 */
export function sortPipelinesLatestFirst<
  T extends { updatedAt?: string; createdAt?: string },
>(list: readonly T[]): T[] {
  return sortByLatestTime(
    list,
    (item) => item.updatedAt,
    (item) => item.createdAt,
  );
}

export type PipelineOpenKind = 'workspace' | 'readonly' | 'detail';

export interface PipelineOpenDecision {
  kind: PipelineOpenKind;
  label: '进入工作台' | '只读查看' | '查看详情';
  hint: string;
}

export interface PipelineOpenContext {
  /** 宿主模式：http=独立浏览器 Web 工作台；mcp-app=宿主侧边栏面板 */
  hostMode: string;
  /** 当前面板已绑定的宿主会话 ID；undefined 表示独立 Web 未绑定会话 */
  boundConversationId?: string;
}

/**
 * 场景化打开决策：
 * - 独立 Web 未绑定会话 + active → 进入工作台（可交互，实时观察 + 直聊子 Agent / 内部主 Agent）；
 * - 已绑定会话且流水线属于本会话 + active → 进入工作台（本会话聚焦）；
 * - 已绑定会话且流水线属于其他会话 + active → 只读查看（跨会话只读，实时刷新）；
 * - 非 active（completed / failed / archived / paused 等）→ 查看详情（只读历史详情）。
 */
export function resolvePipelineOpenDecision(
  pipeline: Pick<PipelineRecord, 'status' | 'hostConversationId'>,
  ctx: PipelineOpenContext,
): PipelineOpenDecision {
  const hasBound = Boolean(ctx.boundConversationId);
  const webUnbound = ctx.hostMode === 'http' && !hasBound;
  const crossSession =
    hasBound && pipeline.hostConversationId !== ctx.boundConversationId;
  if (pipeline.status === 'active') {
    if (webUnbound || !crossSession) {
      return {
        kind: 'workspace',
        label: '进入工作台',
        hint: webUnbound
          ? '以可交互模式进入该流水线工作台：实时观察流程图、直聊内部主 Agent 或子 Agent'
          : '在本会话工作台聚焦该流水线，实时观察与直聊',
      };
    }
    return {
      kind: 'readonly',
      label: '只读查看',
      hint: '跨会话只读查看该活跃流水线（实时刷新，不影响本会话）',
    };
  }
  return {
    kind: 'detail',
    label: '查看详情',
    hint: crossSession
      ? '只读查看其他会话的历史详情：完整流程图、节点日志、改动、账单与测评'
      : '只读查看历史详情：完整流程图、节点日志、改动、账单与测评',
  };
}

/* ------------------ v1.5.0：主会话 1 : N 流水线分层聚合（纯函数，可单测） ------------------ */

/** 分组内单条流水线的精简展示信息 */
export interface SessionPipelineSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  createdAt?: string;
  /** 该流水线当前运行中的 Agent 数（后端下发时优先使用，否则按 status === 'active' 估算） */
  activeCount?: number;
}

/** groupPipelinesBySession 的输入：PipelineRecord 的子集（兼容后端真实记录与单测夹具） */
export interface SessionPipelineInput extends SessionPipelineSummary {
  hostConversationId?: string;
  hostConversationTitle?: string;
  hostKind?: string;
  /** v1.6.1：是否属于当前 AI 自动关联的主会话（true 时永远排在最前） */
  isCurrent?: boolean;
}

/** 一个主会话（宿主对话）及其名下的全部流水线（1 : N） */
export interface SessionGroup {
  sessionKey: string;
  conversationId?: string;
  hostKind: string;
  title: string;
  pipelines: SessionPipelineSummary[];
  runningCount: number;
  latestUpdatedAt: string;
  /** v1.6.1：是否当前会话相关（永远排在最前）；保持可选以兼容既有调用方构造 */
  isCurrent?: boolean;
}

/** v1.6.1：groupPipelinesBySession 可选上下文 */
export interface GroupPipelinesOptions {
  /** 当前 AI 自动关联的主会话 ID；匹配的分组 isCurrent=true，永远排在最前 */
  currentConversationId?: string;
}

/* ------------------ v1.6.1：流水线展示状态统一口径（纯函数，可单测） ------------------ */

export type PipelineDisplayTone =
  | 'running'
  | 'idle'
  | 'done'
  | 'archived'
  | 'paused'
  | 'failed';

export interface PipelineDisplayStatus {
  label: string;
  tone: PipelineDisplayTone;
}

/**
 * v1.6.1：统一前端流水线状态展示：
 * - active 且存在运行中子 Agent → 运行中（蓝）
 * - active 但 0 个运行中子 Agent → 待收口（中性，避免与 KPI「运行中子 Agent」矛盾）
 * - completed → 已收口
 * - archived → 已归档
 * - paused / failed 保留既有语义
 */
export function getPipelineDisplayStatus(pipeline: {
  status: string;
  runningAgents: number;
}): PipelineDisplayStatus {
  const runningAgents =
    typeof pipeline.runningAgents === 'number' &&
    Number.isFinite(pipeline.runningAgents)
      ? Math.max(0, pipeline.runningAgents)
      : 0;
  switch (pipeline.status) {
    case 'active':
      return runningAgents > 0
        ? { label: '运行中', tone: 'running' }
        : { label: '待收口', tone: 'idle' };
    case 'completed':
      return { label: '已收口', tone: 'done' };
    case 'archived':
      return { label: '已归档', tone: 'archived' };
    case 'paused':
      return { label: '已暂停', tone: 'paused' };
    case 'failed':
      return { label: '已失败', tone: 'failed' };
    default:
      return { label: pipeline.status || '未知', tone: 'idle' };
  }
}

/** 宿主名称短标：codex -> Codex，antigravity -> Antigravity，其余原样；缺失/standalone 返回空串 */
export function sessionHostShortLabel(hostKind?: string): string {
  const raw = (hostKind ?? '').trim();
  const lower = raw.toLowerCase();
  if (!lower || lower === 'standalone' || lower === 'main') return '';
  if (lower === 'codex') return 'Codex';
  if (lower === 'antigravity') return 'Antigravity';
  return raw;
}

/**
 * v1.5.1 Harness 会话短 ID 药丸：取 `conversationId` 前 8 位（UUID 即首段 8 hex）；
 * 缺失 / 空白返回 undefined，空值不渲染药丸。
 */
export function formatShortSessionId(conversationId?: string): string | undefined {
  const raw = (conversationId ?? '').trim();
  if (!raw) return undefined;
  return raw.slice(0, 8);
}

/**
 * v1.5.1 头部已有 `[宿主]` 徽章时的主会话标题：
 * 兜底标题 `<宿主> 主会话`（如 `Codex 主会话` / `Antigravity 主会话`）不再重复宿主前缀，
 * 直接展示 `主会话`；真实对话名称（如 `Codex 迁移对话`）保持原样，不误裁真实名称。
 */
export function stripRedundantHostSessionPrefix(
  title: string,
  hostKind?: string,
): string {
  const normalized = (title ?? '').trim();
  const host = sessionHostShortLabel(hostKind);
  if (host && normalized === `${host} 主会话`) return '主会话';
  return normalized || '主会话';
}

/**
 * 主会话友好标题：
 * - 优先真实非 UUID 的 hostConversationTitle；
 * - UUID 形状或缺失时兜底为 `<宿主> 主会话`（如 `Antigravity 主会话` / `Codex 主会话`），
 *   绝不直接暴露冰冷 UUID。
 */
export function formatSessionGroupTitle(input: {
  hostConversationTitle?: string;
  hostKind?: string;
}): string {
  const title = (input.hostConversationTitle ?? '').trim();
  if (title && !isUuidLike(title)) return title;
  const host = sessionHostShortLabel(input.hostKind);
  return host ? `${host} 主会话` : '主会话';
}

function isActivePipelineSummary(pipeline: SessionPipelineSummary): boolean {
  return pipeline.status === 'active';
}

function pipelineRunningWeight(pipeline: SessionPipelineSummary): number {
  if (typeof pipeline.activeCount === 'number' && Number.isFinite(pipeline.activeCount)) {
    return Math.max(0, pipeline.activeCount);
  }
  return isActivePipelineSummary(pipeline) ? 1 : 0;
}

/**
 * 将扁平流水线列表按 `hostConversationId || 'standalone'` 聚合成主会话分组：
 * - 同一主会话下的多条流水线（如 v1.1.0 ~ v1.4.0）归到同一个 SessionGroup；
 * - 组内流水线按 updatedAt 降序（同时间戳时运行中优先，再按 createdAt 降序）；
 * - v1.6.1 分组严格三级排序：① isCurrent 永远最前 → ② runningCount > 0 活跃会话
 *   按 runningCount / latestUpdatedAt 倒序 → ③ 其余按 latestUpdatedAt 倒序；
 * - 标题优先真实非 UUID 的 hostConversationTitle，否则兜底 `<宿主> 主会话`。
 */
export function groupPipelinesBySession(
  pipelines: readonly SessionPipelineInput[],
  options: GroupPipelinesOptions = {},
): SessionGroup[] {
  const currentConversationId = (options.currentConversationId ?? '').trim();
  const buckets = new Map<
    string,
    {
      conversationId?: string;
      hostKind: string;
      hostTitle?: string;
      isCurrent?: boolean;
      pipelines: SessionPipelineSummary[];
    }
  >();

  for (const pipeline of pipelines) {
    const conversationId =
      (pipeline.hostConversationId ?? '').trim() || undefined;
    const sessionKey = conversationId || 'standalone';
    let bucket = buckets.get(sessionKey);
    if (!bucket) {
      bucket = {
        ...(conversationId ? { conversationId } : {}),
        hostKind: (pipeline.hostKind ?? '').trim(),
        pipelines: [],
      };
      buckets.set(sessionKey, bucket);
    }
    if (!bucket.hostKind && pipeline.hostKind?.trim()) {
      bucket.hostKind = pipeline.hostKind.trim();
    }
    const rawTitle = (pipeline.hostConversationTitle ?? '').trim();
    if (!bucket.hostTitle && rawTitle && !isUuidLike(rawTitle)) {
      bucket.hostTitle = rawTitle;
    }
    const isCurrent =
      pipeline.isCurrent === true ||
      Boolean(
        currentConversationId &&
          conversationId &&
          conversationId === currentConversationId,
      );
    if (isCurrent) bucket.isCurrent = true;
    const summary: SessionPipelineSummary = {
      id: pipeline.id,
      title: pipeline.title,
      status: pipeline.status,
      updatedAt: pipeline.updatedAt,
      ...(pipeline.createdAt ? { createdAt: pipeline.createdAt } : {}),
      ...(typeof pipeline.activeCount === 'number'
        ? { activeCount: pipeline.activeCount }
        : {}),
    };
    bucket.pipelines.push(summary);
  }

  const groups: SessionGroup[] = [];
  for (const [sessionKey, bucket] of buckets) {
    const sorted = [...bucket.pipelines].sort((a, b) => {
      const updated = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
      if (updated !== 0) return updated;
      const aRunning = isActivePipelineSummary(a);
      const bRunning = isActivePipelineSummary(b);
      if (aRunning !== bRunning) return aRunning ? -1 : 1;
      return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
    });
    const runningCount = sorted.reduce(
      (sum, item) => sum + pipelineRunningWeight(item),
      0,
    );
    groups.push({
      sessionKey,
      ...(bucket.conversationId ? { conversationId: bucket.conversationId } : {}),
      hostKind: bucket.hostKind,
      title: formatSessionGroupTitle({
        hostConversationTitle: bucket.hostTitle,
        hostKind: bucket.hostKind,
      }),
      pipelines: sorted,
      runningCount,
      latestUpdatedAt: sorted[0]?.updatedAt ?? '',
      isCurrent: bucket.isCurrent === true,
    });
  }

  /* v1.6.1：严格三级排序 — ① 当前会话永远第一 → ② 活跃会话（runningCount > 0） → ③ 最近更新时间倒序 */
  return groups.sort((a, b) => {
    const aCurrent = a.isCurrent === true;
    const bCurrent = b.isCurrent === true;
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
    const aActive = a.runningCount > 0;
    const bActive = b.runningCount > 0;
    if (aActive !== bActive) return aActive ? -1 : 1;
    if (aActive && bActive && b.runningCount !== a.runningCount) {
      return b.runningCount - a.runningCount;
    }
    const latest = b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
    if (latest !== 0) return latest;
    return a.sessionKey.localeCompare(b.sessionKey);
  });
}

/* ------------------ v1.5.1：总控按 Harness 分类筛选（纯函数，可单测） ------------------ */

/** 顶层 Harness 分类键：all / antigravity / codex / 其他 */
export type HarnessCategoryKey = 'all' | 'antigravity' | 'codex' | 'other';

export interface HarnessCategoryFilter {
  key: HarnessCategoryKey;
  label: string;
  count: number;
}

const HARNESS_CATEGORY_LABELS: Record<HarnessCategoryKey, string> = {
  all: '全部',
  antigravity: 'Antigravity',
  codex: 'Codex',
  other: '其他',
};

/** 分类展示顺序：全部 → Antigravity → Codex → 其他 */
const HARNESS_CATEGORY_ORDER: ReadonlyArray<Exclude<HarnessCategoryKey, 'all'>> = [
  'antigravity',
  'codex',
  'other',
];

/** 将宿主类型归并到顶层 Harness 分类：antigravity / codex / 其他（含独立流水线与未知宿主） */
export function resolveHarnessCategory(
  hostKind?: string,
): Exclude<HarnessCategoryKey, 'all'> {
  const lower = (hostKind ?? '').trim().toLowerCase();
  if (lower === 'antigravity') return 'antigravity';
  if (lower === 'codex') return 'codex';
  return 'other';
}

/**
 * 按 Harness 分类聚合主会话分组，返回 `全部 (总数)` + 实际有分组的分类胶囊：
 * 仅渲染 count > 0 的 Harness 分类，顺序固定 全部 / Antigravity / Codex / 其他。
 */
export function buildHarnessCategoryFilters(
  groups: readonly { hostKind?: string }[],
): HarnessCategoryFilter[] {
  const counts = new Map<Exclude<HarnessCategoryKey, 'all'>, number>();
  for (const group of groups) {
    const key = resolveHarnessCategory(group.hostKind);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const filters: HarnessCategoryFilter[] = [
    { key: 'all', label: HARNESS_CATEGORY_LABELS.all, count: groups.length },
  ];
  for (const key of HARNESS_CATEGORY_ORDER) {
    const count = counts.get(key) ?? 0;
    if (count > 0) {
      filters.push({ key, label: HARNESS_CATEGORY_LABELS[key], count });
    }
  }
  return filters;
}

/** 按 Harness 分类精准过滤主会话分组；`all` 原样返回（新数组，保持原排序） */
export function filterByHarnessCategory<T extends { hostKind?: string }>(
  groups: readonly T[],
  category: HarnessCategoryKey,
): T[] {
  if (category === 'all') return [...groups];
  return groups.filter(
    (group) => resolveHarnessCategory(group.hostKind) === category,
  );
}

/** 解析 URL 查询串中的 ?pipeline=<id>；缺失或空白返回 undefined */
export function parsePipelineIdFromSearch(search: string): string | undefined {
  try {
    const value = new URLSearchParams(search).get('pipeline');
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** 同步 ?pipeline=<id> 后的相对 URL（保留 token 等其他参数与 hash）；pipelineId 为空则删除该参数 */
export function buildPipelineSearchUrl(href: string, pipelineId?: string): string {
  const url = new URL(href);
  if (pipelineId) url.searchParams.set('pipeline', pipelineId);
  else url.searchParams.delete('pipeline');
  return `${url.pathname}${url.search}${url.hash}`;
}

/* ------------------ v2.1.1：门禁命令轻量可读化（纯函数，可单测） ------------------ */

/**
 * 把一长串原始门禁命令行（如 `mvn -o -q -Dbridge.test.fork-count=1 test`）
 * 归一化为人类可读的短标签（如 `Maven test`），让 DAG 门禁卡片保持极简；
 * 完整原始命令仍在 title 提示与点击后的门禁详情面板中完整展示。
 */
export function formatGateCommandLabel(command?: string | null): string {
  const raw = (command ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  const tokens = raw.split(' ').map((token) => token.toLowerCase());

  // Maven：只保留生命周期 goal，忽略 -D 参数与 -f/-pl 等选项
  const mvnIndex = tokens.findIndex((token) =>
    /^(?:mvn|mvnw|mvn\.cmd|mvnw\.cmd)$/.test(token),
  );
  if (mvnIndex >= 0) {
    const goals = new Set([
      'clean',
      'validate',
      'compile',
      'test-compile',
      'test',
      'package',
      'verify',
      'install',
      'deploy',
      'integration-test',
      'site',
    ]);
    let goal = '';
    for (let i = mvnIndex + 1; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (/^(?:&&|\|\||\||;)$/.test(token)) break;
      if (token.startsWith('-') || token.includes('=')) continue;
      if (goals.has(token)) goal = token;
    }
    return goal ? `Maven ${goal}` : 'Maven';
  }

  // npm / pnpm / yarn：识别 test / run <script>
  const packageTool = /\b(npm|pnpm|yarn)\b/.exec(lower)?.[1];
  if (packageTool) {
    const match = new RegExp(
      `\\b${packageTool}\\s+(run\\s+)?([a-z][\\w:.-]*)`,
      'i',
    ).exec(raw);
    const hasRun = Boolean(match?.[1]);
    const script = (match?.[2] ?? '').toLowerCase();
    if (script) {
      if (script === 'test' || script === 'start') return `${packageTool} ${script}`;
      if (hasRun) return `${packageTool} run ${script}`;
      if (['install', 'ci', 'i', 'exec', 'dlx', 'add'].includes(script)) {
        return packageTool;
      }
      return `${packageTool} ${script}`;
    }
    return packageTool;
  }

  if (/\b(?:npx\s+)?tsc\b/.test(lower)) return 'tsc 类型检查';
  if (/\bvitest\b/.test(lower)) return 'Vitest 测试';
  if (/\bjest\b/.test(lower)) return 'Jest 测试';
  if (/\bnode\s+--test\b/.test(lower)) return 'Node 测试';
  const cargoSub = /\bcargo\s+(test|build|check)\b/.exec(lower)?.[1];
  if (cargoSub) return `Cargo ${cargoSub}`;
  if (/\b(?:python\s+-m\s+)?pytest\b/.test(lower)) return 'pytest';
  if (/\bgo\s+test\b/.test(lower)) return 'go test';
  if (/\beslint\b/.test(lower)) return 'ESLint';
  return raw.length > 36 ? `${raw.slice(0, 36)}…` : raw;
}

const GATE_DURATION_ONLY_RE = /^\d+(?:\.\d+)?\s*(?:ms|s|m|h)$/i;
const GATE_MINUTE_SECOND_ONLY_RE = /^\d+(?:\.\d+)?\s*(?:m|h)\s*\d+(?:\.\d+)?\s*s$/i;

/**
 * v2.1.1：剔除门禁子标题中重复的纯耗时片段（原始毫秒数 148704ms / 148.7s / 2m 28s）：
 * 卡片中部已展示可读耗时，底部摘要与详情身份条不再重复原始毫秒数；无剩余有意义摘要时返回空串。
 */
export function stripGateDurationNoise(text?: string | null): string {
  if (typeof text !== 'string') return '';
  return text
    .split(/\s*[·|・]\s*/)
    .map((part) => part.trim())
    .filter(
      (part) =>
        Boolean(part) &&
        !GATE_DURATION_ONLY_RE.test(part) &&
        !GATE_MINUTE_SECOND_ONLY_RE.test(part),
    )
    .join(' · ');
}

/* ------------------ 版本号比较纯函数（从 App.tsx / GlobalConsole.tsx 抽离，零 DOM / 零 CSS 依赖） ------------------ */

/** 解析 `x.y.z` 三段数字版本号；缺失或非法返回 undefined */
export function parseSemver(version?: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec((version ?? '').trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 判断服务端版本是否严格新于前端版本（逐段比较 x.y.z）：
 * 任一方缺失或非法时返回 false，避免服务端版本较旧时误报「发现新版」。
 */
export function isServerVersionNewer(
  serverVer?: string,
  clientVer?: string,
): boolean {
  const server = parseSemver(serverVer);
  const client = parseSemver(clientVer);
  if (!server || !client) return false;
  for (let i = 0; i < 3; i += 1) {
    if (server[i] > client[i]) return true;
    if (server[i] < client[i]) return false;
  }
  return false;
}

/**
 * 判断服务端下发版本是否已比当前前端编译版本新：
 * 仅在命中时展示顶栏温和提示，绝不自动静默 reload（避免冲丢正在写的草稿）。
 */
export function hasNewerUiVersion(
  serverVersion?: string,
  clientVersion: string = APP_VERSION,
): boolean {
  return isServerVersionNewer(serverVersion, clientVersion);
}

/* ------------------ v2.2.0：门禁分层（构建检查 / 历史回归 / 功能验收 / 常规检查） ------------------ */

export interface GateKindMeta {
  kind: GateKind;
  /** 分层徽标文案（构建检查 / 历史回归 / 功能验收 / 常规检查） */
  label: string;
  /** 语气标识（对应徽标配色：温和灰蓝 / 清爽绿青 / 醒目紫靛 / 低调中性灰） */
  tone: GateKind;
  description: string;
}

export const GATE_KIND_META: Record<GateKind, GateKindMeta> = {
  build: {
    kind: 'build',
    label: '构建检查',
    tone: 'build',
    description: '编译 / 构建 / 类型 / 静态检查（如 tsc、eslint、mvn compile），不代表功能已完成验收',
  },
  regression: {
    kind: 'regression',
    label: '历史回归',
    tone: 'regression',
    description: '运行既有测试集（如 npm test / pytest / vitest），验证本次改动未破坏历史行为',
  },
  functional: {
    kind: 'functional',
    label: '功能验收',
    tone: 'functional',
    description: '端到端 / 集成 / 冒烟 / 实机验收（如 e2e / playwright），验证新功能真实可用',
  },
  check: {
    kind: 'check',
    label: '常规检查',
    tone: 'check',
    description: 'git status / git diff / 目录等基础只读检查',
  },
};

export const GATE_KIND_LABELS: Record<GateKind, string> = {
  build: GATE_KIND_META.build.label,
  regression: GATE_KIND_META.regression.label,
  functional: GATE_KIND_META.functional.label,
  check: GATE_KIND_META.check.label,
};

/** 校验任意值是否为合法门禁分层枚举；非法 / 缺省返回 undefined */
export function normalizeGateKind(raw?: unknown): GateKind | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  return (GATE_KINDS as readonly string[]).includes(key)
    ? (key as GateKind)
    : undefined;
}

export function isGateKind(raw?: unknown): raw is GateKind {
  return normalizeGateKind(raw) !== undefined;
}

/**
 * 历史无 gateKind 字段时的轻量兼容推断：
 * 与 src/shared/types.ts 共享同一规则（显式 kind 优先 → 功能验收 → 历史回归 → 构建检查 → 常规检查），
 * 避免前端徽标与后端防伪门禁口径漂移。
 */
export function inferGateKind(
  name?: string | null,
  command?: string | null,
  explicit?: unknown,
): GateKind {
  return inferSharedGateKind(
    name ?? '',
    command ?? '',
    normalizeGateKind(explicit),
  );
}

export interface GateKindInput {
  /** 后端 DagNode.gateKind（新字段） */
  gateKind?: unknown;
  /** 后端 GateRunRecord.kind（新字段） */
  kind?: unknown;
  name?: unknown;
  command?: unknown;
  title?: unknown;
}

/** 解析门禁分层：优先后端显式 gateKind / kind，历史数据缺失时按名称 / 命令轻量推断 */
export function resolveGateKind(input?: GateKindInput | null): GateKind {
  if (!input) return 'check';
  const explicit =
    normalizeGateKind(input.gateKind) ?? normalizeGateKind(input.kind);
  if (explicit) return explicit;
  const name = typeof input.name === 'string' ? input.name : '';
  const title = typeof input.title === 'string' ? input.title : '';
  const command = typeof input.command === 'string' ? input.command : '';
  return inferGateKind(`${name} ${title}`.trim(), command);
}

/** 分层徽标文案（兼容直接传枚举 / 命令文本 / 空值） */
export function gateKindLabel(input?: unknown): string {
  const explicit = normalizeGateKind(input);
  if (explicit) return GATE_KIND_META[explicit].label;
  const text = typeof input === 'string' ? input : '';
  return GATE_KIND_META[inferGateKind(text)].label;
}

export interface GateCoverageEntry {
  passed?: boolean;
  name?: string;
  command?: string;
  title?: string;
  kind?: unknown;
  gateKind?: unknown;
}

export interface AgentChangeLike {
  phase?: string;
  status?: string;
  filesTouched?: readonly unknown[] | null;
}

/** 是否存在已通过的历史回归 / 功能验收门禁（任一通过即视为已做深层验证） */
export function hasPassedDeepVerificationGate(
  gates: readonly GateCoverageEntry[] | null | undefined,
): boolean {
  if (!Array.isArray(gates)) return false;
  return gates.some((gate) => {
    if (!gate || gate.passed !== true) return false;
    const kind = resolveGateKind(gate);
    return kind === 'regression' || kind === 'functional';
  });
}

/** v2.2.1：改了代码但 0 门禁时的精准提示文案 */
export const GATE_VERIFICATION_NO_GATE_MESSAGE =
  '存在代码改动，尚未运行历史回归或功能验收门禁';
/** v2.2.1：仅通过构建/基础检查时的精准提示文案 */
export const GATE_VERIFICATION_SHALLOW_MESSAGE =
  '仅通过构建/基础检查，尚未验证历史回归与新功能';

export type GateVerificationNoticeLevel = 'none' | 'no_gate' | 'shallow';

export interface GateVerificationNoticeInput {
  gates?: readonly GateCoverageEntry[] | null;
  agents?: readonly AgentChangeLike[] | null;
  /** v2.2.1：当前流水线状态（非 active 视为已收口，编码阶段已结束） */
  pipelineStatus?: string | null;
}

export interface GateVerificationNotice {
  needed: boolean;
  level: GateVerificationNoticeLevel;
  /** 无需提醒时为空串；需要提醒时返回两句精准文案之一 */
  message: string;
}

/** 该子 Agent 是否已完成实质编码（implement / repair 且进程状态 completed） */
export function isFinishedCodingAgent(
  agent?: AgentChangeLike | null,
): boolean {
  if (!agent) return false;
  const phase =
    typeof agent.phase === 'string' ? agent.phase.trim().toLowerCase() : '';
  if (phase !== 'implement' && phase !== 'repair') return false;
  return normalizeNodeStatus(agent.status) === 'completed';
}

/**
 * v2.2.1：是否存在实质代码改动（与后端口径对齐）：
 * - 任一子 Agent 有非空 filesTouched；
 * - 或存在已完成的 implement / repair 子 Agent。
 */
export function hasSubstantiveCodeChanges(
  agents?: readonly AgentChangeLike[] | null,
): boolean {
  if (!Array.isArray(agents)) return false;
  return agents.some((agent) => {
    if (!agent) return false;
    if (Array.isArray(agent.filesTouched) && agent.filesTouched.length > 0) {
      return true;
    }
    return isFinishedCodingAgent(agent);
  });
}

/**
 * v2.2.1：0 门禁 / 浅门禁提醒统一判定（布尔 + 精准文案）：
 * - 需要存在实质代码改动（filesTouched 非空 或 已完成 implement / repair 子 Agent）；
 * - 避免刚开始写代码就弹黄条：仅当存在已完成的 implement / repair 节点，
 *   或流水线已收口（非 active）且存在代码改动时才提醒；
 * - 不存在任何已通过的 regression / functional 门禁时均需提醒，区分两句文案：
 *   - 已通过门禁为 0 条 → `存在代码改动，尚未运行历史回归或功能验收门禁`；
 *   - 仅通过 build / check → `仅通过构建/基础检查，尚未验证历史回归与新功能`；
 * - 一旦通过任一 regression / functional 门禁立即返回无需提醒（提示消失）。
 */
export function resolveGateVerificationNotice(
  input?: GateVerificationNoticeInput | null,
): GateVerificationNotice {
  const none: GateVerificationNotice = {
    needed: false,
    level: 'none',
    message: '',
  };
  const agents = Array.isArray(input?.agents) ? input!.agents! : [];
  if (!hasSubstantiveCodeChanges(agents)) return none;

  const hasFinishedCoding = agents.some((agent) =>
    isFinishedCodingAgent(agent),
  );
  const pipelineStatus = (input?.pipelineStatus ?? '').trim().toLowerCase();
  const pipelineSettled =
    Boolean(pipelineStatus) && pipelineStatus !== 'active';
  if (!hasFinishedCoding && !pipelineSettled) return none;

  const gates = Array.isArray(input?.gates) ? input!.gates! : [];
  const passedGates = gates.filter((gate) => gate && gate.passed === true);
  if (hasPassedDeepVerificationGate(passedGates)) return none;
  if (passedGates.length === 0) {
    return {
      needed: true,
      level: 'no_gate',
      message: GATE_VERIFICATION_NO_GATE_MESSAGE,
    };
  }
  return {
    needed: true,
    level: 'shallow',
    message: GATE_VERIFICATION_SHALLOW_MESSAGE,
  };
}

/**
 * v2.2.1：缺历史回归 / 功能验收提醒（布尔判定，兼容既有调用方）：
 * 判定细则与文案见 `resolveGateVerificationNotice`。
 */
export function needsGateVerificationNotice(
  input?: GateVerificationNoticeInput | null,
): boolean {
  return resolveGateVerificationNotice(input).needed;
}
