import fs from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  detectCurrentHostKind,
  formatActiveWorkflowPresetHint,
  normalizeMaxRepairRounds,
  normalizeMaxReviewRounds,
  type OrchestratorService,
} from '../core/orchestrator.js';
import {
  createDefaultWorkflowPresets,
  formatWorkflowPresetCatalog,
  formatWorkflowPresetStepsChain,
} from '../core/defaults.js';
import { formatEvalReportMarkdown } from '../core/evaluator.js';
import {
  DEFAULT_WEB_PORT,
  type HttpBridgeHandle,
} from './http-server.js';
import { APP_ID } from '../shared/version.js';
import { readSidecarEnv } from '../shared/env.js';
import type {
  AdapterProbeStatus,
  AnalyticsBucket,
  AnalyticsReport,
  MessageDeliveryMode,
  PipelinePhase,
  RatioProfileId,
  ReasoningEffort,
  SessionMonitorEntry,
  TelemetryConfig,
  TraceSpan,
} from '../shared/types.js';

export const APP_URI = 'ui://pinhaofan/workbench.html';

const PANE_UI_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'AgentSidecar', hideFloatingComposer: true },
    ],
  },
};

/** 左侧边栏独立全屏大页入口：AgentSidecar 总控（全局设置 / 本机 Agent / 生命周期 GC） */
const GLOBAL_UI_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [{ type: 'global', title: 'AgentSidecar 总控' }],
  },
};

/** 仅 UI 可见的私有工具：主 AI 完全不可见，真人在面板操作 0 Token 消耗 */
const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

function onOff(enabled: boolean): string {
  return enabled ? '开' : '关';
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

const CONVERSATION_ID_META_KEYS = [
  'conversationId',
  'cascadeId',
  'com.google.antigravity/conversationId',
  'antigravity/conversationId',
] as const;

/**
 * 从 MCP 请求 extra._meta 中提取宿主会话 ID：
 * 兼容 conversationId / cascadeId 与带命名空间前缀的会话键；
 * _meta 未命中时回退读取环境变量 ANTIGRAVITY_CONVERSATION_ID。
 */
export function extractConversationIdFromExtra(extra: unknown): string | undefined {
  if (extra && typeof extra === 'object') {
    const meta = (extra as { _meta?: unknown })._meta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const record = meta as Record<string, unknown>;
      for (const key of CONVERSATION_ID_META_KEYS) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
      for (const [key, value] of Object.entries(record)) {
        const lowerKey = key.toLowerCase();
        if (
          typeof value === 'string' &&
          value.trim() &&
          (lowerKey.endsWith('conversationid') || lowerKey.endsWith('cascadeid'))
        ) {
          return value.trim();
        }
      }
    }
  }
  const envId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  return envId || undefined;
}

/** 紧凑 Markdown 跨会话总览表（严控 Token） */
function formatMonitorSessionsMarkdown(sessions: SessionMonitorEntry[]): string {
  if (sessions.length === 0) {
    return '当前尚无会话流水线记录。';
  }
  const header =
    '| 会话 | 活跃 | 卡顿 | 强模型占比 | Token | 测评 | 告警 |\n' +
    '| --- | --- | --- | --- | --- | --- | --- |';
  const rows = sessions.map((s) => {
    const title = s.conversationTitle?.trim() || s.conversationId;
    const sessionLabel =
      title === s.conversationId
        ? escapeMdCell(s.conversationId)
        : `${escapeMdCell(title)}（${escapeMdCell(s.conversationId)}）`;
    const active = s.runningAgents + s.waitingHostAgents;
    const ratioPct = `${Math.round(s.actualStrongRatio * 100)}%/${Math.round(s.targetStrongRatio * 100)}%`;
    const evalLabel = s.evalScore !== undefined ? `${s.evalScore} 分` : '—';
    const alerts = s.alerts.length ? s.alerts.join('；') : '无';
    return `| ${sessionLabel} | ${active} | ${s.stalledAgents} | ${ratioPct} | ${s.totalTokens} | ${evalLabel} | ${escapeMdCell(alerts)} |`;
  });
  return `### 跨会话监控（${sessions.length} 个会话）\n\n${header}\n${rows.join('\n')}`;
}

/** 紧凑 Span 瀑布摘要（按耗时降序） */
function formatTraceSpansMarkdown(spans: TraceSpan[]): string {
  if (spans.length === 0) return '暂无链路追踪 Span。';
  const sorted = [...spans].sort(
    (a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0),
  );
  const lines = sorted.map((s) => {
    const duration = s.durationMs !== undefined ? `${Math.round(s.durationMs)}ms` : '进行中';
    const parts = [`[${s.kind}]`, s.name, duration, `状态=${s.status}`];
    if (s.model) parts.push(`模型=${s.model}`);
    return `- ${parts.join(' · ')}`;
  });
  return `### 链路追踪 Span（${spans.length} 条）\n\n${lines.join('\n')}`;
}

function formatKTokens(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (n >= 1000) {
    const k = n / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(n);
}

/** 构造带 `?pipeline=<id>` 的 Web 工作台直达链接（保留既有 query 与路径，绝不产生双 `?`） */
function buildPipelineDirectWebUrl(baseWebUrl: string, pipelineId: string): string {
  try {
    const u = new URL(baseWebUrl);
    u.searchParams.set('pipeline', pipelineId);
    return u.toString();
  } catch {
    const sep = baseWebUrl.includes('?') ? '&' : '?';
    return `${baseWebUrl}${sep}pipeline=${encodeURIComponent(pipelineId)}`;
  }
}

/**
 * v2.0.0：构造宿主右侧同屏自动跟随链接（?host=codex&follow=1），
 * 打开后自动跟随该宿主下最新活跃流水线（无需手动指定 pipelineId）。
 */
export function buildHostFollowWebUrl(baseWebUrl: string, host: string): string {
  try {
    const u = new URL(baseWebUrl);
    u.pathname = '/';
    u.search = '';
    u.searchParams.set('host', host);
    u.searchParams.set('follow', '1');
    return u.toString();
  } catch {
    const clean = baseWebUrl.replace(/\/+$/, '');
    return `${clean}/?host=${encodeURIComponent(host)}&follow=1`;
  }
}

/**
 * v2.4.0：构造宿主多窗口严格会话锁定链接（?host=codex&conversationId=<encodedConvId>），
 * 同一宿主的多个窗口并行打开看板时，各自锁死本会话，绝不被同宿主另一个窗口切走。
 */
export function buildHostConversationLockWebUrl(
  baseWebUrl: string,
  host: string,
  conversationId: string,
): string {
  try {
    const u = new URL(baseWebUrl);
    u.pathname = '/';
    u.search = '';
    u.searchParams.set('host', host);
    u.searchParams.set('conversationId', conversationId);
    return u.toString();
  } catch {
    const clean = baseWebUrl.replace(/\/+$/, '');
    return `${clean}/?host=${encodeURIComponent(host)}&conversationId=${encodeURIComponent(conversationId)}`;
  }
}

/**
 * v1.6.0：Codex CLI / 桌面端一键在系统默认浏览器打开 Web 工作台的安全校验：
 * 严格仅允许 http://127.0.0.1:<port>/... 或 http://localhost:<port>/... 环回地址，
 * 且 URL 中不得出现任何 shell 元字符 / 控制字符（防命令注入）。
 * v2.1.0：唯一放行 '&' 的情形是固定的同屏自动跟随查询（?host=codex&follow=1 / ?host=antigravity&follow=1），
 * 仍严格限定为根路径、精确查询串且值为受控枚举，其余任意 shell 元字符一律拒绝。
 * v2.4.0：额外放行受控字符集内的会话锁定查询（?host=<codex|antigravity>&conversationId=<安全字符>）。
 */
export function isSafeLoopbackWorkbenchUrl(url: string): boolean {
  const raw = (typeof url === 'string' ? url : '').trim();
  if (!raw) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return false;
  }
  if (!parsed.port) return false;
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  const SAFE_FOLLOW_SEARCHES = new Set([
    '?host=codex&follow=1',
    '?host=antigravity&follow=1',
  ]);
  const SAFE_CONVERSATION_LOCK_SEARCH =
    /^\?host=(?:codex|antigravity)&conversationId=[A-Za-z0-9._:-]+$/;
  const isKnownFollowQuery =
    parsed.pathname === '/' &&
    parsed.hash === '' &&
    (SAFE_FOLLOW_SEARCHES.has(parsed.search) ||
      SAFE_CONVERSATION_LOCK_SEARCH.test(parsed.search));
  const forbidden = isKnownFollowQuery
    ? /[\s\u0000-\u001f\u007f"'`$|<>^%!;()\\]/
    : /[\s\u0000-\u001f\u007f"'`$&|<>^%!;()\\]/;
  if (forbidden.test(raw)) return false;
  return true;
}

/**
 * v1.6.0：不开启 shell（shell: false）并用系统默认浏览器打开严格环回 Web 工作台 URL：
 * - Windows: cmd /d /s /c start "" "<safeLocalUrl>"（windowsVerbatimArguments 原样传参，URL 双引号包裹屏蔽 & 分隔符）
 * - macOS: open <safeLocalUrl>
 * - Linux: xdg-open <safeLocalUrl>
 * 任何不合法 URL 或启动失败都静默降级返回 false，绝不阻断 workbench_open 返回。
 */
export function openLocalWorkbenchInBrowser(url: string): boolean {
  try {
    if (!isSafeLoopbackWorkbenchUrl(url)) return false;
    const platform = process.platform;
    let command: string;
    let args: string[];
    if (platform === 'win32') {
      command = 'cmd';
      // v2.1.0：URL 以双引号包裹交给 start，防止 cmd 把 follow URL 中的 & 当成命令分隔符
      args = ['/d', '/s', '/c', `start "" "${url}"`];
    } else if (platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      ...(platform === 'win32' ? { windowsVerbatimArguments: true } : {}),
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** v2.1.0：跨平台用默认浏览器打开安全环回工作台 URL 的统一入口（等价 openLocalWorkbenchInBrowser，始终 shell: false） */
export const openUrlInDefaultBrowser = openLocalWorkbenchInBrowser;

function formatPercent(ratio: number): string {
  const safe = Number.isFinite(ratio) ? ratio : 0;
  return `${Math.round(safe * 100)}%`;
}

function formatAnalyticsBucketTable(
  title: string,
  buckets: AnalyticsBucket[],
  labelHeader: string,
): string {
  if (buckets.length === 0) return `### ${title}\n\n暂无数据。`;
  const header =
    `| ${labelHeader} | 运行 | 成功率 | Token | 缓存命中 | 浪费 | 平均耗时 | 首事件 |\n` +
    '| --- | --- | --- | --- | --- | --- | --- | --- |';
  const rows = buckets.slice(0, 8).map((bucket) => {
    const cache =
      bucket.avgCacheHitRate !== undefined
        ? formatPercent(bucket.avgCacheHitRate)
        : '—';
    const first =
      bucket.avgFirstEventMs !== undefined
        ? `${bucket.avgFirstEventMs}ms`
        : '—';
    return `| ${escapeMdCell(bucket.label)} | ${bucket.runs} | ${formatPercent(bucket.successRate)} | ${bucket.totalTokens} | ${cache} | ${bucket.wastedTokens} | ${bucket.avgDurationMs}ms | ${first} |`;
  });
  return `### ${title}\n\n${header}\n${rows.join('\n')}`;
}

/** 紧凑 Markdown 跨端全局数据分析摘要（模型可见只读工具 analytics_report 使用） */
function formatAnalyticsReportMarkdown(report: AnalyticsReport): string {
  const s = report.summary;
  const windowLabel =
    report.windowDays > 0 ? `近 ${report.windowDays} 天` : '全部时间';
  const lines: string[] = [];
  lines.push(
    `### 跨端全局数据分析（${windowLabel} · Schema v${report.schemaVersion}）`,
  );
  lines.push(
    `- 流水线：${s.totalPipelines} 条 | 子 Agent：${s.totalRuns} 次（成功 ${s.succeededRuns} / 失败 ${s.failedRuns}，成功率 ${formatPercent(s.successRate)}）`,
  );
  lines.push(
    `- Token：总量 ${s.totalTokens}（强模型 ${s.strongTokens} / 便宜 ${s.cheapTokens}），省流占比 ${formatPercent(s.savingsRatio)}，缓存命中 ${s.avgCacheHitRate !== undefined ? formatPercent(s.avgCacheHitRate) : '—'}，浪费 ${s.wastedTokens}`,
  );
  lines.push(
    `- 门禁覆盖率：${formatPercent(s.gateCoverageRate)} | 平均测评：${s.avgEvalScore !== undefined ? `${s.avgEvalScore} 分` : '—'}`,
  );
  if (report.legacyDataDetected) {
    lines.push(
      `- 旧目录待合并：${report.legacyDataDetected.pipelineCount} 条（${report.legacyDataDetected.dir}）`,
    );
  }
  lines.push('');
  lines.push(formatAnalyticsBucketTable('按宿主', report.byHost, '宿主'));
  lines.push('');
  lines.push(formatAnalyticsBucketTable('按模型（Top 8）', report.byModel, '模型'));
  lines.push('');
  lines.push(formatAnalyticsBucketTable('按阶段', report.byPhase, '阶段'));
  lines.push('');
  if (report.byErrorCategory.length > 0) {
    lines.push(`### 故障根因（${report.byErrorCategory.length} 类）`);
    lines.push(
      ...report.byErrorCategory.map((item) => {
        const sample = item.sample
          ? `，样例：${escapeMdCell(item.sample.slice(0, 80))}`
          : '';
        return `- ${item.category}：${item.count} 次，浪费 ${item.wastedTokens} Token${sample}`;
      }),
    );
  } else {
    lines.push('### 故障根因\n\n窗口内暂无失败/中止记录。');
  }
  lines.push('');
  if (report.dailyTrend.length > 0) {
    lines.push(`### 每日趋势（近 ${report.dailyTrend.length} 天）`);
    lines.push(
      ...report.dailyTrend.slice(-7).map(
        (point) =>
          `- ${point.date}：流水线 ${point.pipelines}，运行 ${point.runs}，Token ${point.totalTokens}（便宜 ${point.cheapTokens}），失败 ${point.failedRuns}`,
      ),
    );
  } else {
    lines.push('### 每日趋势\n\n暂无趋势数据。');
  }
  lines.push('');
  lines.push('### 优化建议');
  lines.push(...report.recommendations.map((item) => `- ${item}`));
  return lines.join('\n');
}

/**
 * 官方 MCP Tool Annotations：只读 / 查询类工具（大幅降低客户端重复授权弹窗）
 */
const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** 官方 MCP Tool Annotations：非破坏性编排工具（会改变状态但不破坏数据） */
const NON_DESTRUCTIVE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

function formatTelemetrySummary(cfg: TelemetryConfig): string {
  const governanceMode = cfg.governanceMode ?? 'enforce';
  const warnTokens = cfg.warnTokens ?? 10000;
  const askTokens = cfg.askTokens ?? 18000;
  const blockTokens = cfg.blockTokens ?? 28000;
  const askDirectFiles = cfg.askDirectFiles ?? 3;
  const blockDirectFiles = cfg.blockDirectFiles ?? 5;
  const stopGuardEnabled = cfg.stopGuardEnabled !== false;
  const bypassedCount = Array.isArray(cfg.bypassedConversations)
    ? cfg.bypassedConversations.length
    : 0;
  return (
    `- 链路追踪：${onOff(cfg.traceEnabled)}\n` +
    `- 0-Token 测评：${onOff(cfg.evalEnabled)}\n` +
    `- 跨会话监控：${onOff(cfg.crossSessionMonitorEnabled)}\n` +
    `- 主 AI 监督提醒：${onOff(cfg.supervisorEnabled !== false)}\n` +
    `- 治理模式：${governanceMode}\n` +
    `- 三级阈值：${formatKTokens(warnTokens)} / ${formatKTokens(askTokens)} / ${formatKTokens(blockTokens)}（提醒 / 询问 / 拦截）\n` +
    `- 直改文件门禁：审批 ≥ ${askDirectFiles} 文件 / 强拦 ≥ ${blockDirectFiles} 文件\n` +
    `- 实时比例 / 目标比例：面板统计当前实时比例，档位配置决定目标比例\n` +
    `- 防忘 Stop 钩子：${onOff(stopGuardEnabled)}\n` +
    `- 临时放行会话数：${bypassedCount}`
  );
}

const ADAPTER_CAPABILITY_LABELS: Array<
  [keyof AdapterProbeStatus['capabilities'], string]
> = [
  ['streaming', '流式'],
  ['resume', '续跑'],
  ['review', '审核'],
  ['metrics', '指标'],
  ['thinking', '思考'],
];

function formatAdapterCapabilities(
  caps: AdapterProbeStatus['capabilities'],
): string {
  return (
    ADAPTER_CAPABILITY_LABELS.filter(([key]) => caps[key])
      .map(([, label]) => label)
      .join('/') || '—'
  );
}

/** 紧凑适配器能力矩阵表（已注册项在前，未注册本机候选附后） */
function formatAdapterStatusMarkdown(statuses: AdapterProbeStatus[]): string {
  if (statuses.length === 0) return '当前尚未注册任何适配器。';
  const registeredCount = statuses.filter((item) => item.registered).length;
  const unregisteredCount = statuses.length - registeredCount;
  const header =
    '| 适配器 ID | 名称 | 已注册 | 本机可用性 | 真实路径 | 支持能力 | 安装提示 |\n' +
    '| --- | --- | --- | --- | --- | --- | --- |';
  const rows = statuses.map((item) => {
    const availability = item.available
      ? '✅ 可用'
      : `❌ 不可用${item.reason ? `（${escapeMdCell(item.reason)}）` : ''}`;
    const resolvedPath = item.resolvedPath
      ? `\`${escapeMdCell(item.resolvedPath)}\``
      : '—';
    const installHint = item.available
      ? '—'
      : item.installHint
        ? `${escapeMdCell(item.installHint)}${item.docsUrl ? `（${escapeMdCell(item.docsUrl)}）` : ''}`
        : '—';
    return (
      `| \`${escapeMdCell(item.id)}\` | ${escapeMdCell(item.displayName)} | ` +
      `${item.registered ? '是' : '否'} | ${availability} | ${resolvedPath} | ` +
      `${formatAdapterCapabilities(item.capabilities)} | ${installHint} |`
    );
  });
  const lines = [
    `### 适配器能力矩阵（已注册 ${registeredCount}，未注册候选 ${unregisteredCount}）`,
    '',
    header,
    ...rows,
  ];
  if (unregisteredCount > 0) {
    lines.push(
      '',
      '可用 `adapter_register_cli` 零代码接入上述本机 CLI，注册后立即生效无需重启。',
    );
  }
  return lines.join('\n');
}

/** 释放体积可读化（KB / MB） */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

/**
 * 模型可见工具返回前的统一收口：
 * 1) 自动记录主 AI 本次 MCP 交互的近似字符开销（用于主 AI 真实占比与绕过监督）；
 * 2) 若监督器给出 modelReminder，则直接拼在返回文本最顶部，让主 AI 第一时间收敛。
 */
function finalizeModelFacingText(
  orchestrator: OrchestratorService,
  pipelineId: string | undefined,
  rawText: string,
): string {
  orchestrator.recordMcpInteractionCost(pipelineId, rawText.length);
  const reminder = orchestrator.getSupervision(pipelineId)?.modelReminder?.trim();
  return reminder ? `${reminder}\n\n${rawText}` : rawText;
}

/* ------------------ 脱敏 Bug 汇报与本地插件升级辅助函数 ------------------ */

const DEFAULT_PLUGIN_DIR = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'agent-sidecar',
);

/** v2.0.0：旧品牌已安装插件目录（兼容老用户升级） */
const LEGACY_PLUGIN_DIR = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'agent-pinhaofan',
);

function moduleDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function looksLikeSourceRepo(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, 'plugin', 'plugin.json'));
  } catch {
    return false;
  }
}

/** 解析本地源码仓库目录：显式入参 > 环境变量 > 模块相对路径 > 当前工作目录 */
function resolveSourceRepoDir(explicit?: string): string | undefined {
  const candidates: string[] = [];
  if (explicit && explicit.trim()) candidates.push(path.resolve(explicit));
  const envDir = readSidecarEnv('SOURCE_REPO_DIR');
  if (envDir) candidates.push(path.resolve(envDir));
  const base = moduleDir();
  candidates.push(path.resolve(base, '..'), path.resolve(base, '..', '..'));
  candidates.push(process.cwd());
  for (const candidate of candidates) {
    if (looksLikeSourceRepo(candidate)) return candidate;
  }
  return explicit && explicit.trim() ? path.resolve(explicit) : undefined;
}

function readVersionFromDir(pluginDir: string): string | undefined {
  const files = [
    path.join(pluginDir, 'plugin.json'),
    path.join(pluginDir, 'package.json'),
  ];
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // 忽略损坏或不可读文件
    }
  }
  return undefined;
}

function readInstalledPluginVersion(pluginDir?: string): string | undefined {
  if (pluginDir && pluginDir.trim()) {
    return readVersionFromDir(pluginDir.trim());
  }
  return (
    readVersionFromDir(DEFAULT_PLUGIN_DIR) ??
    readVersionFromDir(LEGACY_PLUGIN_DIR)
  );
}

function pickStringField(
  obj: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function collectStringValues(
  value: unknown,
  depth = 0,
  out: string[] = [],
): string[] {
  if (depth > 5 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, depth + 1, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStringValues(item, depth + 1, out);
    }
  }
  return out;
}

const GITHUB_ISSUE_URL_RE =
  /https?:\/\/github\.com\/[^\s)"'<>]+\/issues\/new[^\s)"'<>]*/i;

function extractBugReportView(result: unknown): {
  markdown: string;
  issueUrl?: string;
} {
  const record: Record<string, unknown> =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {};
  let markdown = pickStringField(record, [
    'markdown',
    'body',
    'report',
    'text',
    'draftMarkdown',
    'draft',
    'content',
  ]);
  if (!markdown && typeof result === 'string') markdown = result;
  if (!markdown) markdown = JSON.stringify(result ?? {}, null, 2);

  let issueUrl: string | undefined;
  const rawIssue = pickStringField(record, [
    'issueUrl',
    'githubIssueUrl',
    'issueLink',
    'issue_url',
  ]);
  if (rawIssue) {
    const found = rawIssue.match(GITHUB_ISSUE_URL_RE);
    if (found) issueUrl = found[0];
  }
  if (!issueUrl) {
    for (const text of [markdown, ...collectStringValues(record)]) {
      const found = text.match(GITHUB_ISSUE_URL_RE);
      if (found) {
        issueUrl = found[0];
        break;
      }
    }
  }
  return { markdown, ...(issueUrl ? { issueUrl } : {}) };
}

function extractChangedFiles(result: unknown): string[] {
  const record: Record<string, unknown> =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {};
  const impact =
    record.impact && typeof record.impact === 'object' && !Array.isArray(record.impact)
      ? (record.impact as Record<string, unknown>)
      : undefined;
  const candidates = [
    record.changedFiles,
    impact?.changedFiles,
    record.updatedFiles,
    record.copiedFiles,
    record.files,
    record.changed,
    record.updated,
  ];
  const files: string[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    for (const item of candidate) {
      if (typeof item === 'string' && item.trim()) {
        files.push(item.trim());
      } else if (item && typeof item === 'object') {
        const recordItem = item as Record<string, unknown>;
        const file = pickStringField(recordItem, [
          'file',
          'path',
          'target',
          'relativePath',
          'dest',
        ]);
        if (file) files.push(file);
      }
    }
    if (files.length > 0) break;
  }
  return Array.from(new Set(files));
}

interface UpgradeGuidance {
  ui: boolean;
  mcp: boolean;
  conversation: boolean;
  restart: boolean;
}

/** 按变更文件路径分级：UI 秒生效 / MCP 热刷新 / 新对话规则与技能 / plugin.json 需重启 */
function computeUpgradeGuidance(changedFiles: string[]): UpgradeGuidance {
  const guidance: UpgradeGuidance = {
    ui: false,
    mcp: false,
    conversation: false,
    restart: false,
  };
  for (const raw of changedFiles) {
    const f = raw.replace(/\\/g, '/').toLowerCase();
    if (/(^|\/)(plugin\.json|mcp_config\.json)$/.test(f)) guidance.restart = true;
    if (/(^|\/)rules\/agents\.md$/.test(f) || f.endsWith('agents.md')) {
      guidance.conversation = true;
    }
    if (
      /(^|\/)(dist|bin)\/server\.mjs$/.test(f) ||
      /(^|\/)src\//.test(f) ||
      /(^|\/)skills\//.test(f) ||
      f.endsWith('skill.md')
    ) {
      guidance.mcp = true;
    }
    if (/(^|\/)(dist|bin)\/index\.html$/.test(f) || /(^|\/)ui\//.test(f)) {
      guidance.ui = true;
    }
  }
  return guidance;
}

function formatPluginUpgradeText(
  result: unknown,
  context: {
    dryRun: boolean;
    sourceRepoDir: string;
    installedVersion?: string;
    sourceVersion?: string;
    currentVersion: string;
  },
): string {
  const record: Record<string, unknown> =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {};
  const impact =
    record.impact && typeof record.impact === 'object' && !Array.isArray(record.impact)
      ? (record.impact as Record<string, unknown>)
      : undefined;
  const changedFiles = extractChangedFiles(result);
  const impactSummary =
    impact && typeof impact.summary === 'string' ? impact.summary : undefined;
  const impactHotReloadable = impact?.hotReloadable === true;
  const impactRequiresNewChat = impact?.requiresNewChat === true;
  const impactRequiresAppRestart = impact?.requiresAppRestart === true;
  const blockedByRunning = record.blockedByRunning === true;
  const failed = record.ok === false && !blockedByRunning;
  const sourceVersion =
    pickStringField(record, [
      'sourceVersion',
      'toVersion',
      'latestVersion',
      'versionTo',
    ]) ?? context.sourceVersion;
  const installedVersionFromResult = pickStringField(record, [
    'installedVersion',
    'fromVersion',
    'currentVersion',
    'versionFrom',
  ]);

  const lines: string[] = [];
  lines.push(`### 插件本地升级检查（当前版本 ${context.currentVersion}）`);
  lines.push(
    `- 模式：${context.dryRun ? '仅检查差异（dryRun，不写入任何文件）' : '执行本地升级'}`,
  );
  lines.push(`- 源码仓库：${context.sourceRepoDir}`);
  lines.push(
    `- 已安装版本：${installedVersionFromResult ?? context.installedVersion ?? '未知'}`,
  );
  if (sourceVersion) lines.push(`- 源码仓库版本：${sourceVersion}`);
  if (changedFiles.length > 0) {
    lines.push(`- 可热更新差异（${changedFiles.length} 个文件）：`);
    for (const file of changedFiles.slice(0, 40)) lines.push(`  - ${file}`);
    if (changedFiles.length > 40) {
      lines.push(`  - ...（其余 ${changedFiles.length - 40} 个已省略）`);
    }
  } else {
    lines.push('- 可热更新差异：未检测到文件差异。');
  }

  if (impactSummary) {
    lines.push(`- 影响分级：${impactSummary.slice(0, 500)}`);
  }
  const message = pickStringField(record, ['message']);
  if (message) lines.push(`- 结果说明：${message}`);

  if (blockedByRunning) {
    lines.push(
      '- ⛔ 运行态保护：检测到仍有运行中的本地子 Agent，已安全阻断升级（未写入任何文件）；请等待收尾后重试，或确认可中断时传 force: true 强制升级。',
    );
  } else if (failed) {
    lines.push(
      '- ❌ 升级未执行：请按上方结果说明修复（如缺少 dist/ 构建产物，请先在源码仓库运行 npm run build）。',
    );
  } else if (context.dryRun) {
    lines.push(
      `- ✅ 当前为只读检查，未写入任何文件；${
        changedFiles.length > 0
          ? `检测到 ${changedFiles.length} 个可更新文件`
          : '所有文件均为最新'
      }。确认无碍后调用 plugin_update_check({ sourceRepoDir, applyLocal: true }) 执行升级。`,
    );
  } else if (changedFiles.length > 0) {
    lines.push(
      `- ✅ 已执行本地升级，更新 ${changedFiles.length} 个文件到插件目录。`,
    );
  } else {
    lines.push('- ✅ 本地升级完成；插件目录已是最新，无需更新。');
  }

  const baseGuidance = computeUpgradeGuidance(changedFiles);
  const needUi = baseGuidance.ui;
  const needMcp = baseGuidance.mcp || impactHotReloadable;
  const needNewChat = baseGuidance.conversation || impactRequiresNewChat;
  const needRestart = baseGuidance.restart || impactRequiresAppRestart;

  lines.push('', '**是否需要刷新 MCP / 新开对话 / 重启 Antigravity：**');
  if (changedFiles.length === 0) {
    if (!blockedByRunning && !failed) {
      lines.push(
        '- 未检测到文件变更：无需刷新 MCP、无需新开对话、无需重启 Antigravity。',
      );
    } else {
      lines.push(
        '- 本次未写入任何文件：处理上方阻塞 / 失败后重试，再按差异确认生效方式。',
      );
    }
  } else {
    lines.push(
      needUi
        ? '- UI（ui/、bin/index.html 或 dist/index.html）：有变更 → 刷新右侧面板 / 浏览器页面即秒生效，无需重启。'
        : '- UI：未涉及变更，无需刷新页面。',
    );
    lines.push(
      needMcp
        ? '- MCP Server / Skill（src/、bin/server.mjs、dist/server.mjs、skills/）：有变更 → 需要刷新 MCP（在 IDE 中 RefreshMcpServers / 重连 MCP Server，或重启当前 MCP 客户端）后生效。'
        : '- MCP Server：未涉及变更，无需刷新 MCP。',
    );
    lines.push(
      needNewChat
        ? '- 对话规则（rules/、rules/AGENTS.md 或 plugin/rules/）：有变更 → 仅在新建对话时自动注入，请新开对话生效。'
        : '- 对话规则：未涉及变更，无需新开对话。',
    );
    lines.push(
      needRestart
        ? '- 插件清单 plugin.json / mcp_config.json：有变更 → 需要重启 Antigravity 重新加载插件清单与入口菜单。'
        : '- 插件清单 plugin.json：未变更，无需重启 Antigravity。',
    );
  }
  return lines.join('\n');
}

/**
 * 构建宿主无关 MCP Server（同时支持 Antigravity MCP Apps、Codex CLI、Claude Code 等）
 */
export function createSidecarMcpServer(
  orchestrator: OrchestratorService,
  loadUiHtml: () => string,
  /** v2.1.1：可选 HTTP 桥句柄（用于查询在线 SSE 看板客户端数，实现 Codex 看板在线防重提示；缺省按 0 处理） */
  httpBridge?: Pick<
    HttpBridgeHandle,
    'getActiveSseClientCount' | 'getLiveSseClientCount'
  > | null,
  /** v2.1.0：可选默认浏览器拉起实现（缺省使用 openUrlInDefaultBrowser；单测可注入 mock 验证不真正弹窗） */
  openInDefaultBrowserImpl?: (url: string) => boolean,
): McpServer {
  const server = new McpServer(
    { name: APP_ID, version: orchestrator.version },
    { capabilities: { resources: {}, tools: {} } },
  );

  // 1. 注册 MCP App 单文件 HTML 资源（Antigravity 在打开右侧 aux_pane 辅助面板时实时读取）
  server.registerResource(
    'pinhaofan-workbench',
    APP_URI,
    {
      title: 'AgentSidecar 工作台',
      description: '多 Agent 实时监控、AgentSidecar 占比仪表盘与真人异步插话界面',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: loadUiHtml(),
        },
      ],
    }),
  );

  // 2. 打开 / 刷新 AgentSidecar 右侧面板（所有参数必须可选，以便侧边栏和 "+" 菜单传 {} 也能打开）
  server.registerTool(
    'workbench_open',
    {
      title: '打开 AgentSidecar 多 Agent 监控台',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '在右侧辅助面板中打开 AgentSidecar（agent-sidecar）多 Agent 监控台，实时观察子 Agent 执行进度、AgentSidecar 模型占比，并允许真人直接发消息。',
      inputSchema: {
        pipelineId: z.string().optional().describe('可选：指定要聚焦的流水线 ID'),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于按会话严格隔离看板'),
        conversationTitle: z
          .string()
          .optional()
          .describe('可选：所属宿主会话标题'),
        openInBrowser: z
          .boolean()
          .optional()
          .describe(
            '可选三态：true=显式在系统默认浏览器打开固定 Web 工作台 URL（供纯终端 CLI 无内置浏览器场景）；false=绝不拉起浏览器；未传=Codex 环境不自动弹外部浏览器（0 个看板在线时返回 Codex 桌面端右侧内置浏览器打开指引，已有 N 个看板客户端在线时静默同步切换、不重复打开新页签）',
          ),
      },
      _meta: PANE_UI_META,
    },
    async ({ pipelineId, conversationId, openInBrowser }, extra) => {
      const resolvedConvId =
        conversationId?.trim() || extractConversationIdFromExtra(extra);
      const snap = await orchestrator.getSnapshot(pipelineId, 0, resolvedConvId, {
        viewMode: 'session',
        strictSessionScope: true,
      });
      const baseWebUrl = (
        snap.httpUrl || `http://127.0.0.1:${DEFAULT_WEB_PORT}`
      ).replace(/\/+$/, '');
      const explicitPipelineId =
        typeof pipelineId === 'string' ? pipelineId.trim() : '';
      const targetPipelineId =
        snap.activePipelineId ?? (explicitPipelineId || undefined);
      const directWebUrl = targetPipelineId
        ? buildPipelineDirectWebUrl(baseWebUrl, targetPipelineId)
        : baseWebUrl;
      const codexFollowUrl = buildHostFollowWebUrl(baseWebUrl, 'codex');
      // v2.4.0：拿到当前会话 ID 时，Codex 多窗口并行优先给出本会话专属锁定链接
      const codexConversationLockUrl = resolvedConvId
        ? buildHostConversationLockWebUrl(baseWebUrl, 'codex', resolvedConvId)
        : undefined;
      // v2.1.1：openInBrowser 三态：
      // - 显式 true：拉起外部系统默认浏览器（供纯终端无内置浏览器的 Codex CLI 使用）；
      // - 显式 false：绝不拉起；
      // - 未传 undefined：Codex 环境默认不弹外部浏览器，优先引导在 Codex 桌面端右侧内置浏览器/页面标签打开；
      //   在线 SSE 看板客户端为 0 时返回右侧内置浏览器打开指引；已有 N 个在线则静默同步切换、不重复打开新页签。
      const runtimeHostKind = detectCurrentHostKind();
      const inAntigravityRuntime = runtimeHostKind === 'antigravity';
      const activePipeline = targetPipelineId
        ? snap.pipelines.find((item) => item.id === targetPipelineId)
        : undefined;
      const activePipelineHostKind = String(activePipeline?.hostKind ?? '')
        .trim()
        .toLowerCase();
      const isCodexContext =
        !inAntigravityRuntime &&
        (runtimeHostKind === 'codex' ||
          activePipelineHostKind.includes('codex'));
      // v2.1.0：优先实时查询 SSE 看板客户端数（复用单例时跨进程探测），无实时访问器再回退启动快照
      let activeSseClients = 0;
      if (httpBridge) {
        if (typeof httpBridge.getLiveSseClientCount === 'function') {
          try {
            activeSseClients = await httpBridge.getLiveSseClientCount();
          } catch {
            activeSseClients = httpBridge.getActiveSseClientCount();
          }
        } else {
          activeSseClients = httpBridge.getActiveSseClientCount();
        }
      }

      const openInBrowserFn = openInDefaultBrowserImpl ?? openUrlInDefaultBrowser;
      // v2.1.2：Codex 宿主上下文统一使用带 ?host=codex&follow=1 的主链接，
      // 不再把裸地址（http://127.0.0.1:3777）放在显眼位置，避免 Codex 打开裸 URL 后落入 Antigravity 托管单例的默认聚焦串到其他会话。
      // v2.4.0：若拿到当前会话 ID，Codex 主链接优先切换为本会话专属锁定链接（多窗口并行不串台），
      // 同时仍保留全局跟随链接 ?host=codex&follow=1 供单看板自动跟随。
      const codexPrimaryUrl = codexConversationLockUrl ?? codexFollowUrl;
      const primaryOpenUrl = isCodexContext ? codexPrimaryUrl : directWebUrl;
      let openedInBrowser = false;
      let autoBrowserHint = '';
      if (openInBrowser === true) {
        // v2.1.1：仅显式 openInBrowser: true 才拉起外部系统默认浏览器（供纯终端无内置浏览器的 Codex CLI 使用）
        openedInBrowser = openInBrowserFn(primaryOpenUrl);
      } else if (openInBrowser === undefined && isCodexContext) {
        // v2.1.1：Codex 默认不再自动拉起外部系统浏览器，优先引导在 Codex 桌面端右侧内置浏览器/页面标签打开
        if (activeSseClients <= 0) {
          autoBrowserHint = `\n请优先使用 Codex 桌面端右侧内置浏览器/页面标签打开 AgentSidecar 看板：${codexPrimaryUrl}（${
            codexConversationLockUrl ? '多窗口并行时锁死本会话不串台，' : ''
          }不要只停留在对话内嵌小窗，也无需另开外部系统浏览器；若当前为纯终端 CLI 无内置浏览器，可传 openInBrowser: true 拉起系统浏览器）`;
        } else {
          // 已有浏览器或 Codex 右侧分屏在线：静默广播切换让在线看板刷新，绝不重复打开新标签页
          orchestrator.notifyWorkbenchChange(targetPipelineId);
          autoBrowserHint = `\n检测到已有 ${activeSseClients} 个看板客户端在线，已自动同步切换（无需重复打开新页签）。`;
        }
      }
      const codexHintLine = isCodexContext
        ? `Codex 右侧内置浏览器自动跟随主链接（自动锁定 Codex 宿主最新活跃流水线，请优先打开此链接）：${codexFollowUrl}${
            targetPipelineId
              ? `\n指定流水线直达链接（可选）：${directWebUrl}`
              : ''
          }`
        : `Web 工作台直达（Codex 桌面端请优先贴入右侧内置浏览器「新标签页 → 页面 URL」实现同屏，或直接在浏览器打开）：${directWebUrl}\nCodex 右侧内置浏览器自动跟随链接（自动聚焦 Codex 宿主下最新活跃流水线）：${codexFollowUrl}`;
      const openHintLine = `${
        openInBrowser === true && openedInBrowser
          ? '\n已自动在系统默认浏览器中打开上方 Web 工作台（如未弹出请手动复制链接打开，不影响本面板）。'
          : ''
      }${autoBrowserHint}`;
      const codexMainWebLine = codexConversationLockUrl
        ? `Codex 右侧内置浏览器会话锁定主链接（多窗口并行时锁死本会话不串台，请使用此链接）：${codexConversationLockUrl}\n全局自动跟随链接（单看板自动跟随 Codex 最新活跃流水线，可选）：${codexFollowUrl}${
            targetPipelineId
              ? `\n指定流水线直达链接（可选）：${directWebUrl}`
              : ''
          }`
        : targetPipelineId
          ? `Codex 右侧内置浏览器主链接（自动跟随 Codex 最新活跃流水线，请使用此链接）：${codexFollowUrl}\n指定流水线直达链接（可选）：${directWebUrl}`
          : `Codex 右侧内置浏览器主链接（自动跟随 Codex 最新活跃流水线，请使用此链接）：${codexFollowUrl}`;
      const webLine = isCodexContext
        ? `${codexMainWebLine}\n${openHintLine}`
        : targetPipelineId
          ? `Web 工作台直达链接（全端通用，支持 Codex CLI / 浏览器直接打开）：${directWebUrl}\n${codexHintLine}\nAgentSidecar 总控：${baseWebUrl}${openHintLine}`
          : `Web 工作台（全端通用，支持 Codex CLI / 浏览器直接打开）：${baseWebUrl}\n${codexHintLine}${openHintLine}`;
      const baseSummary =
        `AgentSidecar 监控台已就绪（共 ${snap.roles.length} 个角色模板，${snap.profiles.length} 个 AgentSidecar 档位）。\n${webLine}`;
      const availableCount = snap.availableSessions?.length ?? 0;
      const summary = snap.activePipelineId
        ? `${orchestrator.getPipelineDigest(snap.activePipelineId)}\n${webLine}`
        : !resolvedConvId && availableCount > 0
          ? `${baseSummary}\n面板可直接认领 ${availableCount} 个历史会话，或输入任务 0-Token 直启。`
          : baseSummary;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  // 2b. 打开左侧「AgentSidecar 总控」全屏大页（独占 global 入口，绝不复用右侧 aux_pane 入口）
  server.registerTool(
    'control_center_open',
    {
      title: '打开 AgentSidecar 总控（全局设置与生命周期管理）',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '在左侧边栏打开独立的「AgentSidecar 总控」全屏大页：全局设置中心、本机 Agent 注册与管理、宿主会话生命周期安全回收（GC）、适配器探测与版本升级入口。',
      inputSchema: {},
      _meta: GLOBAL_UI_META,
    },
    async () => {
      const snap = await orchestrator.getSnapshot(undefined, 0, undefined, {
        viewMode: 'global',
        strictSessionScope: false,
      });
      const webUrl = snap.httpUrl || `http://127.0.0.1:${DEFAULT_WEB_PORT}`;
      const summary =
        `AgentSidecar 总控已就绪（v${snap.version}）：共 ${snap.profiles.length} 个档位、${snap.roles.length} 个角色、${snap.adapters.length} 个适配器。\n` +
        `Web 工作台（全端通用，支持 Codex CLI / 浏览器直接打开）：${webUrl}`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  // 3. 创建一条 AgentSidecar 流水线
  server.registerTool(
    'pipeline_create',
    {
      title: '创建 AgentSidecar 流水线',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '按指定比例档位（ratio-1 / ratio-10 / ratio-20 / ratio-30 / ratio-60 / ratio-80 / mix-cheap-exec-strong-review）创建 0-Token 多 Agent 流水线。' +
        '支持 5 套标准化可选工作流模式，请在创建前按任务复杂度自主选型并传 workflowPresetId：' +
        'quick-fix（极速单兵：实现→0-Token 门禁；单文件小修/简单 Bug/文档）；' +
        'standard-dev（标准研发闭环，兼容别名 default：规划→编码→测试→独立只读审核→打回修复；常规功能开发）；' +
        'parallel-swarm（并行分工攻坚：架构拆解→多路零重叠并行实现→集成测试与门禁→独立只读审核→打回修复；跨前后端/多模块中大型迭代）；' +
        'race-compare（赛马优选：双路并行赛马实现→门禁对比→独立审核择优合入；疑难 Bug/关键算法/架构/UI 方案比选）；' +
        'audit-only（只读深度调研/审计：多路只读并行扫描→独立复核汇总；0 文件修改）。' +
        '未传 workflowPresetId 时默认取当前激活预设。',
      inputSchema: {
        title: z.string().describe('任务标题'),
        cwd: z.string().describe('目标工作区绝对路径'),
        profileId: z
          .string()
          .optional()
          .describe('AgentSidecar 档位 ID，默认 ratio-10'),
        hostKind: z
          .string()
          .optional()
          .describe('当前主控宿主类型，如 antigravity / codex'),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于按会话严格隔离看板'),
        conversationTitle: z
          .string()
          .optional()
          .describe('可选：所属宿主会话标题'),
        workflowPresetId: z
          .string()
          .optional()
          .describe(
            '可选：本次任务选用的工作流模式 ID（AI 按任务自主选型）：quick-fix=极速单兵（实现→0-Token 门禁，单文件小修/简单 Bug/文档）；standard-dev=标准研发闭环（兼容别名 default，规划→编码→测试→独立只读审核→打回修复，常规功能开发）；parallel-swarm=并行分工攻坚（架构拆解→多路零重叠并行实现→集成测试与门禁→独立只读审核→打回修复，跨前后端/多模块中大型迭代）；race-compare=赛马优选（双路并行赛马实现→门禁对比→独立审核择优合入，疑难 Bug/关键算法/架构/UI 方案比选）；audit-only=只读深度调研/审计（多路只读并行扫描→独立复核汇总，0 文件修改）。也可传用户自定义预设 ID；未传时默认取当前激活预设。',
          ),
        workflowReason: z
          .string()
          .optional()
          .describe(
            '可选：AI 自主选型理由（会持久化到流水线，并提示主 AI 在对话中向用户公示本次编排）',
          ),
      },
    },
    async ({
      title,
      cwd,
      profileId,
      hostKind,
      conversationId,
      conversationTitle,
      workflowPresetId,
      workflowReason,
    }) => {
      const pipeline = orchestrator.createPipeline({
        title,
        cwd,
        profileId: profileId as RatioProfileId | undefined,
        hostKind,
        conversationId,
        conversationTitle,
        ...(typeof workflowPresetId === 'string' && workflowPresetId.trim()
          ? { workflowPresetId }
          : {}),
        ...(typeof workflowReason === 'string' && workflowReason.trim()
          ? { workflowReason }
          : {}),
      });
      const snap = await orchestrator.getSnapshot(pipeline.id, 0, conversationId);
      const presetHint = formatActiveWorkflowPresetHint(orchestrator.getConfig());
      const chosenPresetName =
        pipeline.workflowPresetName ?? pipeline.workflowPresetId ?? '当前激活预设';
      const chosenPresetId = pipeline.workflowPresetId;
      const chosenChain = formatWorkflowPresetStepsChain(pipeline.workflowSteps);
      const chosenReason = pipeline.workflowReason?.trim();
      const catalog = formatWorkflowPresetCatalog([
        ...(orchestrator.getConfig().workflowPresets ?? []),
        ...createDefaultWorkflowPresets(),
      ]);
      const createLines = [
        `已创建 AgentSidecar 流水线 ${pipeline.id}（档位：${pipeline.profileId}，目录：${pipeline.cwd}）。`,
      ];
      if (presetHint) {
        createLines.push(`${presetHint}（请按该流程预设步骤顺序派发与推进）`);
      }
      createLines.push(
        [
          '本次工作流编排：',
          `- 选用模式：${chosenPresetName}${chosenPresetId ? `（${chosenPresetId}）` : ''}`,
          `- 步骤链：${chosenChain || '（当前预设无启用步骤）'}`,
          `- 选型理由：${chosenReason || '未提供（AI 自主选型模式下请用一句话说明选择理由）'}`,
        ].join('\n'),
      );
      if (catalog) {
        createLines.push(
          `可选工作流模式（5 套标准谱系 + 自定义，下次创建可传 workflowPresetId 切换）：\n${catalog}`,
        );
      }
      createLines.push(
        [
          '📣 请在对话中向用户简短公示本次编排：',
          `- 本次选用模式：${chosenPresetName}${chosenPresetId ? `（${chosenPresetId}）` : ''}`,
          `- 步骤链：${chosenChain || '（当前预设无启用步骤）'}`,
          `- 选型理由：${chosenReason || '未提供（请补充一句话说明为何选择该模式）'}`,
          '- 公示要求：开工前先用 1~2 句话说清「用了哪套模式、大致几步、为什么这样选」，再开始派发子 Agent。',
        ].join('\n'),
      );
      return {
        content: [
          {
            type: 'text',
            text: createLines.join('\n'),
          },
        ],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  // 4. 派发一个子 Agent（支持 AgentSidecar 自动路由、显式角色、思考深度、Skills 注入与宿主内部模型托管）
  server.registerTool(
    'agent_spawn',
    {
      title: '派发子 Agent 执行任务',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '按 AgentSidecar 档位或指定角色派发一个子 Agent（支持 DeepSeek/Reasonix、Codex、Grok API 及 Antigravity 内部多模型 host-delegated）。非阻塞异步运行，实时向监控面板推送事件流。',
      inputSchema: {
        pipelineId: z.string().optional().describe('流水线 ID；为空时自动新建'),
        title: z.string().optional().describe('新建流水线时的标题'),
        cwd: z.string().optional().describe('工作目录（未传 pipelineId 时必填）'),
        phase: z
          .enum(['plan', 'implement', 'repair', 'test', 'review'])
          .optional()
          .describe('所属阶段，用于按 AgentSidecar 档位自动选角，默认 implement'),
        roleId: z
          .string()
          .optional()
          .describe('可选：覆盖默认档位，显式指定角色 ID（如 executor-deepseek / reviewer-codex / worker-host-flash）'),
        prompt: z.string().describe('清晰具体的子任务指令'),
        reasoningEffort: z
          .enum(['low', 'medium', 'high', 'xhigh'])
          .optional()
          .describe('覆盖该子 Agent 的思考深度'),
        maxSteps: z.number().int().positive().optional().describe('覆盖最大工具步骤数'),
        skills: z
          .array(z.string())
          .optional()
          .describe('要自动注入给子 Agent 的 Skill 名称或 SKILL.md 路径列表'),
        mcpHints: z
          .array(z.string())
          .optional()
          .describe('提示子 Agent 优先使用的 MCP 能力列表'),
        consecutiveFailures: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('该阶段连续失败次数，用于触发 AgentSidecar 自动升级闸门'),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于按会话严格隔离看板'),
        conversationTitle: z
          .string()
          .optional()
          .describe('可选：所属宿主会话标题'),
        taskPattern: z
          .enum(['assign', 'race', 'handoff', 'review', 'rework'])
          .optional()
          .describe(
            '可选：任务拓扑语义（assign=分工 / race=赛马 / handoff=交接 / review=审核 / rework=打回修复）',
          ),
        taskGroup: z
          .string()
          .optional()
          .describe('可选：赛马/分工分组标识（同组节点共享分组，用于 DAG 连线归一）'),
        parentAgentIds: z
          .array(z.string())
          .optional()
          .describe(
            '可选：父 Agent ID 列表（支持 agent ID 或 gate:<id>；审核员/下游节点直接按这些父节点连边）',
          ),
      },
    },
    async (args) => {
      const { pipeline, agent, escalated } = await orchestrator.spawnAgent({
        pipelineId: args.pipelineId,
        title: args.title,
        cwd: args.cwd,
        phase: args.phase as PipelinePhase | undefined,
        roleId: args.roleId,
        prompt: args.prompt,
        reasoningEffort: args.reasoningEffort as ReasoningEffort | undefined,
        maxSteps: args.maxSteps,
        skills: args.skills,
        mcpHints: args.mcpHints,
        consecutiveFailures: args.consecutiveFailures,
        conversationId: args.conversationId,
        conversationTitle: args.conversationTitle,
        taskPattern: args.taskPattern,
        taskGroup: args.taskGroup,
        parentAgentIds: args.parentAgentIds,
      });

      const snap = await orchestrator.getSnapshot(pipeline.id, 0);
      const extraNote =
        agent.executionMode === 'host-delegated'
          ? `\n注意：该角色使用宿主内部模型 (${agent.model})，请由宿主调用官方子 Agent（如 invoke_subagent, Model="${agent.model}"）执行，完成后调用 agent_report_host_result(agentId="${agent.id}", ...) 回写结果。`
          : '';
      const displayLabel = agent.displayName?.trim() || agent.id;
      const rawText =
        `已派发子 Agent ${agent.id}（${displayLabel}） | 角色：${agent.roleLabel} | 模型：${agent.model} (${agent.adapter})` +
        (escalated ? ' [已触发失败升级]' : '') +
        extraNote;
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, pipeline.id, rawText),
          },
        ],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  // 5. 主 Agent 不打断向子 Agent 发送异步指令
  server.registerTool(
    'agent_send_message',
    {
      title: '向子 Agent 发送异步消息',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '主 Agent 非阻塞向指定子 Agent 投递补充指令。支持 steer（本轮后自动无损续跑）与 interrupt_and_resume（立刻软中止并按 session_id 续跑）。',
      inputSchema: {
        agentId: z.string().describe('目标子 Agent ID'),
        content: z.string().describe('指令内容'),
        mode: z
          .enum(['steer', 'followup', 'interrupt_and_resume'])
          .optional()
          .describe('投递模式，默认 steer'),
      },
    },
    async ({ agentId, content, mode }) => {
      const { message, agent } = await orchestrator.sendMessage({
        agentId,
        from: 'manager',
        content,
        mode: mode as MessageDeliveryMode | undefined,
      });
      return {
        content: [
          {
            type: 'text',
            text: `已向 ${agent.id} (${agent.roleLabel}) 投递消息 ${message.id}，模式=${message.mode}，当前状态=${agent.status}。`,
          },
        ],
      };
    },
  );

  // 6. 宿主内部多模型（host-delegated）状态/结果回写工具
  server.registerTool(
    'agent_report_host_result',
    {
      title: '回写宿主内部子模型执行结果',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '当角色采用 host-delegated（如 Antigravity 内部 flash / pro 子模型）时，由主 Agent 将阶段状态、结论摘要与消耗回写到 AgentSidecar 面板与占比统计。',
      inputSchema: {
        agentId: z.string(),
        status: z.enum(['running', 'completed', 'failed']),
        sessionId: z.string().optional(),
        summary: z.string().optional(),
        error: z.string().optional(),
        inputTokens: z.number().int().min(0).optional(),
        outputTokens: z.number().int().min(0).optional(),
        steps: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      const agent = orchestrator.reportHostAgentResult({
        agentId: args.agentId,
        status: args.status,
        sessionId: args.sessionId,
        summary: args.summary,
        error: args.error,
        metrics: {
          inputTokens: args.inputTokens ?? 0,
          outputTokens: args.outputTokens ?? 0,
          steps: args.steps ?? 1,
        },
      });
      return {
        content: [
          {
            type: 'text',
            text: `已更新宿主托管子 Agent ${agent.id} 状态为 ${agent.status}。`,
          },
        ],
      };
    },
  );

  // 7. 0-Token 确定性门禁（编译 / 单测 / Lint）
  server.registerTool(
    'pipeline_run_gate',
    {
      title: '运行 0-Token 确定性门禁',
      description:
        '在流水线工作目录执行编译、测试或检查命令（0 Token 消耗），并将绿灯/红灯与尾日志同步到看板。可按 build / regression / functional / check 标注门禁分层，便于防伪门禁测评统计。',
      inputSchema: {
        pipelineId: z.string(),
        name: z.string().describe('门禁名称，如 Maven 编译 / 单元测试'),
        command: z.string().describe('要执行的本地命令'),
        kind: z
          .enum(['build', 'regression', 'functional', 'check'])
          .optional()
          .describe(
            '可选：显式声明门禁分层（build 构建检查 / regression 历史回归 / functional 功能·实机验收 / check 基础检查）；不传时按名称与命令自动推断',
          ),
        targetAgentIds: z
          .array(z.string())
          .optional()
          .describe(
            '可选：声明该门禁检查的是哪些 Agent 的产出，用于在 DAG 中建立真实连线',
          ),
      },
    },
    async ({ pipelineId, name, command, kind, targetAgentIds }) => {
      const gate = await orchestrator.runGate({
        pipelineId,
        name,
        command,
        ...(kind ? { kind } : {}),
        ...(targetAgentIds && targetAgentIds.length > 0
          ? { targetAgentIds }
          : {}),
      });
      return {
        content: [
          {
            type: 'text',
            text: `门禁 [${gate.name}] ${gate.passed ? '通过' : '失败'} (exit=${gate.exitCode}, ${Math.round(gate.durationMs / 1000)}s, kind=${gate.kind ?? 'check'})\n${gate.passed ? '' : gate.outputTail.slice(-1500)}`,
          },
        ],
      };
    },
  );

  // 8. 高压缩比状态简报（主 AI 查进度严控 Token）
  server.registerTool(
    'pipeline_digest',
    {
      title: '获取 AgentSidecar 流水线压缩简报',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '返回高压缩比的流水线进度、强弱模型实测占比、门禁分层状态与子 Agent 结论摘要（< 500 Token），避免把原始日志灌入主上下文。',
      inputSchema: {
        pipelineId: z.string().optional(),
        agentId: z.string().optional(),
      },
    },
    async ({ pipelineId, agentId }) => {
      if (agentId) {
        const targetAgent = orchestrator.store.getAgent(agentId);
        const agentPipelineId = targetAgent?.pipelineId ?? pipelineId;
        const rawText = orchestrator.getAgentDigest(agentId);
        // v1.6.0：全员互知人名——简报显式带出子 Agent 拟人化 displayName
        const agentDisplayName = targetAgent?.displayName?.trim();
        const labeledText = agentDisplayName
          ? `【子 Agent：${agentDisplayName}（${agentId}）】\n${rawText}`
          : rawText;
        const presetHint = formatActiveWorkflowPresetHint(orchestrator.getConfig());
        const digestText = presetHint ? `${labeledText}\n${presetHint}` : labeledText;
        return {
          content: [
            {
              type: 'text',
              text: finalizeModelFacingText(orchestrator, agentPipelineId, digestText),
            },
          ],
        };
      }
      const list = orchestrator.store.listPipelines();
      const targetId = pipelineId ?? list[0]?.id;
      if (!targetId) {
        return { content: [{ type: 'text', text: '当前尚无 AgentSidecar 流水线。' }] };
      }
      const rawText = orchestrator.getPipelineDigest(targetId);
      const presetHint = formatActiveWorkflowPresetHint(orchestrator.getConfig());
      const digestText = presetHint ? `${rawText}\n${presetHint}` : rawText;
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, targetId, digestText),
          },
        ],
      };
    },
  );

  // 8b. 事件驱动等待子 Agent 进入终态（防主 AI 空口“等待收尾”即结束回合）
  server.registerTool(
    'pipeline_wait',
    {
      title: '等待流水线子 Agent 收尾（事件驱动）',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '事件驱动等待指定流水线（可按 agentIds 过滤）的子 Agent 进入终态：waitFor=all 等待全部收尾，waitFor=any 任意一个收尾即返回；' +
        'timeoutSeconds 默认 90 秒、最大 240 秒。存在 waiting_host 任务且本地无运行中任务时会立即返回并提醒主 AI 亲自执行宿主模型任务并调用 agent_report_host_result。' +
        '返回是否全部完成/超时、completed/failed/paused/waiting_host/running 分类 ID 与最新压缩 digest。',
      inputSchema: {
        pipelineId: z.string().describe('目标流水线 ID'),
        agentIds: z
          .array(z.string())
          .optional()
          .describe('可选：仅等待指定子 Agent ID 列表'),
        waitFor: z
          .enum(['all', 'any'])
          .optional()
          .describe('等待模式：all 等待全部收尾（默认），any 任意一个收尾即返回'),
        timeoutSeconds: z
          .number()
          .optional()
          .describe('可选：最长等待秒数，默认 90，最大 240'),
      },
    },
    async ({ pipelineId, agentIds, waitFor, timeoutSeconds }) => {
      const effectiveTimeout = Math.min(
        Math.max(
          Number.isFinite(timeoutSeconds) ? Math.trunc(timeoutSeconds ?? 90) : 90,
          1,
        ),
        240,
      );
      const result = await orchestrator.waitForPipeline({
        pipelineId,
        agentIds,
        waitFor,
        timeoutSeconds: effectiveTimeout,
      });

      const formatIds = (ids: string[] | undefined): string =>
        ids && ids.length > 0 ? ids.join(', ') : '无';
      const allTerminal =
        result.done &&
        result.runningIds.length === 0 &&
        result.waitingHostIds.length === 0;
      const lines: string[] = [];
      if (result.timedOut) {
        lines.push(
          `⏱ 流水线 ${result.pipelineId} 等待超时（${effectiveTimeout}s），尚未全部收尾。`,
        );
      } else if (allTerminal) {
        lines.push(`✅ 流水线 ${result.pipelineId} 已全部收尾。`);
      } else if (result.done) {
        lines.push(
          `⏳ 流水线 ${result.pipelineId} 已满足 ${waitFor ?? 'all'} 返回条件，但仍有未收尾任务（running=${result.runningIds.length}，waiting_host=${result.waitingHostIds.length}）。`,
        );
      } else {
        lines.push(`⏳ 流水线 ${result.pipelineId} 尚未全部收尾。`);
      }
      lines.push(
        `- completed: ${formatIds(result.completedIds)}`,
        `- failed: ${formatIds(result.failedIds)}`,
        `- paused: ${formatIds(result.pausedIds)}`,
        `- waiting_host: ${formatIds(result.waitingHostIds)}`,
        `- running: ${formatIds(result.runningIds)}`,
      );
      if (result.waitingHostIds.length > 0) {
        lines.push(
          `⚠️ 存在 ${result.waitingHostIds.length} 个 waiting_host 任务：请主 AI 立即亲自执行宿主模型任务并调用 \`agent_report_host_result\`，不要干等。`,
        );
      }
      const digest =
        result.digest?.trim() || orchestrator.getPipelineDigest(result.pipelineId);
      if (digest) lines.push('', digest);

      const rawText = lines.join('\n');
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, result.pipelineId, rawText),
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 9. 切换 AgentSidecar 档位（实时生效并回显各阶段角色映射）
  server.registerTool(
    'pipeline_set_profile',
    {
      title: '切换 AgentSidecar 档位',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '切换指定流水线的 AgentSidecar 比例档位（如 ratio-1 / ratio-10 / ratio-20 / ratio-60），返回新档位名称、目标强模型占比与各阶段默认角色映射表；后续派发的子 Agent 立即按新档位路由。',
      inputSchema: {
        pipelineId: z.string().describe('目标流水线 ID'),
        profileId: z.string().describe('目标 AgentSidecar 档位 ID'),
      },
    },
    async ({ pipelineId, profileId }) => {
      const pipeline = orchestrator.updatePipelineProfile(
        pipelineId,
        profileId as RatioProfileId,
      );
      const cfg = orchestrator.getConfig();
      const profile = cfg.profiles.find((p) => p.id === pipeline.profileId);
      if (!profile) {
        return {
          content: [
            {
              type: 'text',
              text: `已切换流水线 ${pipeline.id} 档位为 ${pipeline.profileId}（未找到档位详情）。`,
            },
          ],
        };
      }
      const phases: PipelinePhase[] = ['plan', 'implement', 'repair', 'test', 'review'];
      const mapping = phases
        .map((phase) => {
          const roleId = profile.phaseRoles[phase] ?? '(未配置)';
          const roleLabel = cfg.roles.find((r) => r.id === roleId)?.label;
          return `- ${phase}: ${roleId}${roleLabel ? ` (${roleLabel})` : ''}`;
        })
        .join('\n');
      return {
        content: [
          {
            type: 'text',
            text:
              `已切换流水线 ${pipeline.id} 档位为 ${profile.name}（${profile.id}）\n` +
              `目标强模型占比：${Math.round(profile.targetStrongRatio * 100)}%\n` +
              `各阶段默认角色映射：\n${mapping}`,
          },
        ],
      };
    },
  );

  // 10. 列出外部可导入会话（紧凑 Markdown，严控 Token）
  server.registerTool(
    'sessions_list',
    {
      title: '列出外部会话摘要',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '列出本机可导入的外部 AI 会话（pinhaofan / codex / reasonix / antigravity），返回紧凑 Markdown 列表（不刷屏）。可按 source 过滤与 limit 限制条数。',
      inputSchema: {
        source: z
          .string()
          .optional()
          .describe('可选：会话源 ID（pinhaofan / codex / reasonix / antigravity）'),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe('最多返回条数，默认 25'),
      },
    },
    async ({ source, limit }) => {
      const sessions = await orchestrator.listExternalSessions(source, limit ?? 25);
      if (sessions.length === 0) {
        return {
          content: [{ type: 'text', text: '暂无匹配的外部会话记录。' }],
        };
      }
      const lines = sessions.map((s) => {
        const meta = [
          `[${s.source}]`,
          `\`${s.sessionId}\``,
          s.title ? s.title.slice(0, 80) : '',
          s.model ? `模型=${s.model}` : '',
          s.updatedAt ? s.updatedAt.slice(0, 19) : '',
        ].filter(Boolean);
        return `- ${meta.join(' · ')}`;
      });
      return {
        content: [
          {
            type: 'text',
            text:
              `### 外部会话（${sessions.length} 条）\n\n${lines.join('\n')}\n\n` +
              '使用 session_import_digest(source, sessionId) 读取高压缩比摘要。',
          },
        ],
      };
    },
  );

  // 11. 导入外部会话高压缩比摘要
  server.registerTool(
    'session_import_digest',
    {
      title: '导入外部会话压缩摘要',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '读取指定外部会话的高压缩比摘要（<= 600 字），供主会话快速整合历史上下文，避免把原始日志灌入主上下文。',
      inputSchema: {
        source: z.string().describe('会话源 ID（pinhaofan / codex / reasonix / antigravity）'),
        sessionId: z.string().describe('外部会话 ID'),
      },
    },
    async ({ source, sessionId }) => {
      const digest = await orchestrator.getExternalSessionDigest(source, sessionId);
      return {
        content: [
          {
            type: 'text',
            text:
              digest ??
              `未找到外部会话：source=${source}, sessionId=${sessionId}（或该会话暂无可用摘要）。`,
          },
        ],
      };
    },
  );

  // 12. 0-Token 自治闭环（实现 -> 门禁 -> 自动修复 -> 收口，后台异步不阻塞）
  server.registerTool(
    'pipeline_run_loop',
    {
      title: '启动 0-Token 自治闭环（实现 + 门禁 + 自动审核 + 自动修复）',
      description:
        '启动 0-Token 自治闭环：立即派发首轮 implement 子 Agent，并在后台自动等待其完成、运行确定性门禁；' +
        '门禁失败会自动派发 repair 子 Agent（连续失败达到档位阈值会按 AgentSidecar 自动升级模型）；' +
        '门禁通过后默认自动派发独立只读审核子 Agent，审核 REJECT 时把 P0/P1 阻塞项回喂 repair 并重跑门禁与复核，' +
        '审核通过自动置为 completed，达到最大审核/修复轮数仍失败则置为 failed 并提示需要人工/主 AI 介入。' +
        '本工具立刻返回 pipelineId 与首轮子 Agent ID，不会阻塞等待。',
      inputSchema: {
        pipelineId: z.string().optional().describe('复用已有流水线 ID；不传则自动新建'),
        title: z.string().optional().describe('新建流水线时的标题'),
        cwd: z.string().optional().describe('工作目录（未传 pipelineId 时必填）'),
        profileId: z
          .string()
          .optional()
          .describe(
            'AgentSidecar 档位 ID（如 ratio-1 / ratio-10 / ratio-20 / ratio-60），默认 ratio-10',
          ),
        prompt: z.string().describe('首轮 implement 子 Agent 的任务指令'),
        gateName: z.string().describe('门禁名称，如 单元测试 / Maven 编译'),
        gateCommand: z.string().describe('门禁本地命令，如 npm test'),
        maxRepairRounds: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe('最大自动修复轮数，默认 2，上限 5'),
        enableAutoReview: z
          .boolean()
          .optional()
          .describe('可选：门禁通过后是否自动派发独立只读审核子 Agent，默认 true'),
        maxReviewRounds: z
          .number()
          .int()
          .min(0)
          .max(3)
          .optional()
          .describe('最大自动审核轮数，默认 1，上限 3，0 表示关闭自动审核'),
        skills: z
          .array(z.string())
          .optional()
          .describe('要自动注入给子 Agent 的 Skill 名称或 SKILL.md 路径列表'),
        reasoningEffort: z
          .enum(['low', 'medium', 'high', 'xhigh'])
          .optional()
          .describe('覆盖子 Agent 的思考深度'),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于按会话严格隔离看板'),
        conversationTitle: z
          .string()
          .optional()
          .describe('可选：所属宿主会话标题'),
      },
    },
    async (args) => {
      const { pipeline, initialAgentId } = await orchestrator.runAutonomousLoop({
        pipelineId: args.pipelineId,
        title: args.title,
        cwd: args.cwd,
        profileId: args.profileId as RatioProfileId | undefined,
        prompt: args.prompt,
        gateName: args.gateName,
        gateCommand: args.gateCommand,
        maxRepairRounds: args.maxRepairRounds,
        enableAutoReview: args.enableAutoReview,
        maxReviewRounds: args.maxReviewRounds,
        skills: args.skills,
        reasoningEffort: args.reasoningEffort as ReasoningEffort | undefined,
        conversationId: args.conversationId,
        conversationTitle: args.conversationTitle,
      });
      const effectiveMaxRepairRounds = normalizeMaxRepairRounds(args.maxRepairRounds);
      const effectiveMaxReviewRounds = normalizeMaxReviewRounds(args.maxReviewRounds);
      const reviewActive =
        args.enableAutoReview !== false && effectiveMaxReviewRounds > 0;
      const rawText =
        `已启动 0-Token 自治闭环：pipelineId=${pipeline.id} | 首轮子 Agent initialAgentId=${initialAgentId}。\n` +
        `门禁 [${args.gateName}] 将在首轮子 Agent 结束后自动执行；最多自动修复 ${effectiveMaxRepairRounds} 轮（默认 2，上限 5），` +
        `门禁失败会自动派发 repair 并按 AgentSidecar 档位升级模型；门禁通过自动收口 completed，耗尽修复轮数仍失败则收口 failed 并提示需要人工/主 AI 介入。\n` +
        `自动审核：${reviewActive ? `开启，最多 ${effectiveMaxReviewRounds} 轮（默认 1，上限 3）；审核 REJECT 会自动回喂 P0/P1 阻塞项修复并重跑门禁与复审，审核通过才收口 completed` : '关闭（通过后直接收口）'}。\n` +
        `本调用已立即返回，必须继续调用 pipeline_wait 等待终态（禁止空口说“等待收尾”就结束回合），也可用 pipeline_digest 或 workbench_open 查看进度。`;
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, pipeline.id, rawText),
          },
        ],
        structuredContent: {
          pipelineId: pipeline.id,
          initialAgentId,
          maxRepairRounds: effectiveMaxRepairRounds,
          enableAutoReview: reviewActive,
          maxReviewRounds: effectiveMaxReviewRounds,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // 13. 跨会话监控总览（实时聚合各宿主会话的流水线、卡顿与测评分数）
  server.registerTool(
    'monitor_sessions',
    {
      title: '跨会话监控总览',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '实时聚合本机各宿主会话的流水线进度：活跃/卡顿子 Agent 数、实时比例（强模型当前占比相对目标比例）、Token 消耗、0-Token 测评分数与告警，返回紧凑 Markdown 总览表。',
      inputSchema: {
        activeOnly: z
          .boolean()
          .optional()
          .describe('可选：仅返回存在活跃或卡顿子 Agent 的会话'),
        includeEval: z
          .boolean()
          .optional()
          .describe('可选：是否附带各会话的 0-Token 测评分数（默认附带）'),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('可选：最多返回的会话条数'),
      },
    },
    async ({ activeOnly, includeEval, limit }) => {
      const result = orchestrator.monitorSessions({ activeOnly, includeEval, limit });
      if (!result.enabled) {
        return {
          content: [
            {
              type: 'text',
              text: '跨会话监控已关闭（可通过 telemetry_configure 开启）',
            },
          ],
          structuredContent: {
            enabled: false,
            sessions: [],
          } as unknown as Record<string, unknown>,
        };
      }
      return {
        content: [
          { type: 'text', text: formatMonitorSessionsMarkdown(result.sessions) },
        ],
        structuredContent: {
          enabled: true,
          sessions: result.sessions,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // 14. 链路追踪 Span 瀑布摘要 + 0-Token 测评报告
  server.registerTool(
    'trace_eval_report',
    {
      title: '链路追踪与 0-Token 测评报告',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '返回指定流水线（默认最近一条）的链路追踪 Span 瀑布摘要与 0-Token 自动测评报告（总分、5 项检查、告警与优化建议），可按当前开关状态降级提示。',
      inputSchema: {
        pipelineId: z.string().optional().describe('可选：指定流水线 ID，默认最近一条'),
      },
    },
    async ({ pipelineId }) => {
      const payload = orchestrator.getTraceAndEval(pipelineId);
      const { telemetry } = payload;
      const structuredContent = payload as unknown as Record<string, unknown>;

      if (!telemetry.traceEnabled && !telemetry.evalEnabled) {
        return {
          content: [
            {
              type: 'text',
              text:
                '链路追踪与 0-Token 测评均已关闭。\n' +
                '可在对话中调用 telemetry_configure({ traceEnabled: true, evalEnabled: true }) 重新开启。',
            },
          ],
          structuredContent,
        };
      }

      const sections: string[] = [];
      if (!telemetry.traceEnabled) {
        sections.push('链路追踪已关闭（可用 telemetry_configure({ traceEnabled: true }) 开启）。');
      } else {
        sections.push(formatTraceSpansMarkdown(payload.spans));
      }

      if (!telemetry.evalEnabled) {
        sections.push('0-Token 测评已关闭（可用 telemetry_configure({ evalEnabled: true }) 开启）。');
      } else if (payload.evalReport) {
        sections.push(formatEvalReportMarkdown(payload.evalReport, payload.spans));
      } else {
        sections.push('当前流水线暂无可测评数据。');
      }

      return {
        content: [{ type: 'text', text: sections.join('\n\n') }],
        structuredContent,
      };
    },
  );

  // 14.1 跨端全局数据分析报告（模型可见只读工具：Antigravity + Codex 等全部宿主聚合）
  server.registerTool(
    'analytics_report',
    {
      title: '跨端全局数据分析报告',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '聚合 Antigravity、Codex 等全部宿主的遥测数据：成功率、强/便宜模型 Token 占比与省流比例、缓存命中率、浪费 Token、门禁覆盖率、0-Token 测评均分、按宿主/模型/阶段/故障根因维度统计、每日趋势与可执行中文优化建议，返回紧凑 Markdown 摘要。',
      inputSchema: {
        windowDays: z
          .number()
          .int()
          .min(0)
          .max(3650)
          .optional()
          .describe('可选：统计窗口天数（0 表示全部时间），默认 30'),
      },
    },
    async ({ windowDays }) => {
      const report = orchestrator.getAnalyticsReport(windowDays);
      return {
        content: [
          { type: 'text', text: formatAnalyticsReportMarkdown(report) },
        ],
        structuredContent: report as unknown as Record<string, unknown>,
      };
    },
  );

  // 15. 配置遥测开关（链路追踪 / 0-Token 测评 / 跨会话监控 / 主 AI 监督治理阈值）
  server.registerTool(
    'telemetry_configure',
    {
      title: '配置链路追踪、0-Token 测评与主 AI 监督开关',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '动态开关链路追踪（traces.jsonl 落盘）、0-Token 自动测评打分、跨会话监控与主 AI Token 消耗监督提醒；' +
        '同时支持配置治理模式（off/remind/ask/enforce）、提醒/询问/拦截三级 Token 阈值、直改文件数审批/强拦阈值（askDirectFiles / blockDirectFiles）、防忘 Stop 钩子开关，以及临时放行/恢复单个会话；未传字段保持原值。',
      inputSchema: {
        traceEnabled: z.boolean().optional().describe('可选：是否开启链路追踪落盘'),
        evalEnabled: z.boolean().optional().describe('可选：是否开启 0-Token 自动测评'),
        crossSessionMonitorEnabled: z
          .boolean()
          .optional()
          .describe('可选：是否允许跨会话全局监控'),
        supervisorEnabled: z
          .boolean()
          .optional()
          .describe('可选：是否开启主 AI Token 消耗追踪与超标/绕过监督提醒（默认开启）'),
        governanceMode: z
          .enum(['off', 'remind', 'ask', 'enforce'])
          .optional()
          .describe('可选：主 AI 消耗治理模式，off=仅统计 / remind=仅提醒 / ask=询问 / enforce=硬拦截（默认 enforce）'),
        warnTokens: z
          .number()
          .int()
          .min(1000)
          .max(500000)
          .optional()
          .describe('可选：一级提醒阈值（估算 Token，默认 10000）'),
        askTokens: z
          .number()
          .int()
          .min(2000)
          .max(500000)
          .optional()
          .describe('可选：二级询问阈值（估算 Token，默认 18000）'),
        blockTokens: z
          .number()
          .int()
          .min(3000)
          .max(500000)
          .optional()
          .describe('可选：三级拦截阈值（估算 Token，默认 28000）'),
        askDirectFiles: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('主 AI 连续直接改码达多少个不同文件时触发弹窗审批（默认 3）'),
        blockDirectFiles: z
          .number()
          .int()
          .min(2)
          .max(100)
          .optional()
          .describe('主 AI 连续直接改码达多少个不同文件时在 enforce 模式硬拦截（默认 5）'),
        stopGuardEnabled: z
          .boolean()
          .optional()
          .describe('可选：是否开启防忘 Stop 钩子（默认开启）'),
        bypassConversationId: z
          .string()
          .optional()
          .describe('可选：把该宿主会话加入临时放行名单（跳过消耗治理拦截）'),
        clearBypassConversationId: z
          .string()
          .optional()
          .describe('可选：把该宿主会话移出临时放行名单（恢复治理）'),
      },
    },
    async (args) => {
      const patch: Partial<TelemetryConfig> = {};
      if (args.traceEnabled !== undefined) patch.traceEnabled = args.traceEnabled;
      if (args.evalEnabled !== undefined) patch.evalEnabled = args.evalEnabled;
      if (args.crossSessionMonitorEnabled !== undefined) {
        patch.crossSessionMonitorEnabled = args.crossSessionMonitorEnabled;
      }
      if (args.supervisorEnabled !== undefined) {
        patch.supervisorEnabled = args.supervisorEnabled;
      }
      if (args.governanceMode !== undefined) {
        patch.governanceMode = args.governanceMode;
      }
      if (args.warnTokens !== undefined) patch.warnTokens = args.warnTokens;
      if (args.askTokens !== undefined) patch.askTokens = args.askTokens;
      if (args.blockTokens !== undefined) patch.blockTokens = args.blockTokens;
      if (args.askDirectFiles !== undefined) {
        patch.askDirectFiles = args.askDirectFiles;
      }
      if (args.blockDirectFiles !== undefined) {
        patch.blockDirectFiles = args.blockDirectFiles;
      }
      if (args.stopGuardEnabled !== undefined) {
        patch.stopGuardEnabled = args.stopGuardEnabled;
      }
      const addBypass = args.bypassConversationId?.trim();
      const clearBypass = args.clearBypassConversationId?.trim();
      if (addBypass || clearBypass) {
        const current = orchestrator.getTelemetryConfig();
        const nextBypass = new Set<string>(current.bypassedConversations ?? []);
        if (addBypass) nextBypass.add(addBypass);
        if (clearBypass) nextBypass.delete(clearBypass);
        patch.bypassedConversations = Array.from(nextBypass);
      }
      const cfg = orchestrator.updateTelemetryConfig(patch);
      return {
        content: [
          {
            type: 'text',
            text: `已更新遥测开关：\n${formatTelemetrySummary(cfg)}`,
          },
        ],
        structuredContent: { telemetry: cfg } as unknown as Record<string, unknown>,
      };
    },
  );

  // 16. 优雅收口流水线并自动生成 summary.md 交接总结
  server.registerTool(
    'pipeline_close',
    {
      title: '收口流水线并生成 summary.md 交接总结',
      description:
        '优雅停止指定流水线内仍在运行的子 Agent，自动生成 summary.md 交接总结文件并更新流水线状态（completed / archived），返回已停止子 Agent 数、summary.md 路径与压缩总结正文。',
      inputSchema: {
        pipelineId: z.string().describe('目标流水线 ID'),
        status: z
          .enum(['completed', 'archived'])
          .optional()
          .describe('收口后的流水线状态，默认 completed'),
        reason: z.string().optional().describe('可选：收口原因'),
      },
    },
    async ({ pipelineId, status, reason }) => {
      const result = await orchestrator.closePipeline({
        pipelineId,
        status,
        reason,
      });
      const stopped =
        result.stoppedAgentIds.length > 0
          ? `${result.stoppedAgentIds.length} 个（${result.stoppedAgentIds.join(', ')}）`
          : '0 个';
      const rawText =
        `已收口流水线 ${result.pipeline.id}（状态：${result.pipeline.status}）\n` +
        `- 已停止子 Agent 数：${stopped}\n` +
        `- summary.md 路径：${result.summaryPath}\n\n` +
        result.summaryMarkdown;
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, pipelineId, rawText),
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 17. 一键恢复中断任务（paused / 服务重启回收）
  server.registerTool(
    'pipeline_resume',
    {
      title: '一键恢复流水线内已暂停子 Agent',
      annotations: NON_DESTRUCTIVE_TOOL_ANNOTATIONS,
      description:
        '一键恢复指定流水线中处于 paused 状态的子 Agent（保留 sessionId 无损续跑，服务重启回收后可恢复），返回已恢复与跳过的子 Agent 清单。',
      inputSchema: {
        pipelineId: z.string().describe('目标流水线 ID'),
        agentIds: z
          .array(z.string())
          .optional()
          .describe('可选：仅恢复指定子 Agent ID 列表'),
        prompt: z
          .string()
          .optional()
          .describe('可选：续跑时附带的补充指令'),
      },
    },
    async ({ pipelineId, agentIds, prompt }) => {
      const result = await orchestrator.resumePipeline({
        pipelineId,
        agentIds,
        prompt,
      });
      const formatIds = (ids: string[]) =>
        ids.length > 0 ? ids.join(', ') : '无';
      const rawText =
        `流水线 ${result.pipelineId} 恢复完成：已恢复 ${result.resumedIds.length} 个，跳过 ${result.skippedIds.length} 个。\n` +
        `- 已恢复：${formatIds(result.resumedIds)}\n` +
        `- 已跳过：${formatIds(result.skippedIds)}`;
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, pipelineId, rawText),
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 18. 安全预览并清理历史运行目录 / 事件日志
  server.registerTool(
    'pipeline_cleanup',
    {
      title: '安全清理历史流水线运行数据',
      description:
        '按保留最新条数（keepLatest）、超龄天数（olderThanDays）与可选宿主会话（conversationId）筛选已完结流水线，跳过 active 及含 running / waiting_host 子 Agent 的流水线。传入非空 conversationId 时仅处理归属该会话的流水线；同时传入 conversationId 与 olderThanDays 且未显式传 keepLatest 时默认 keepLatest=0。默认 dryRun=true 仅预览不删磁盘；pruneEventsOnly=true 只删 events.jsonl 并完整保留 summary.md；dryRun=false 才真正删除超龄已完结目录。返回待清理/已清理清单、跳过活跃数与释放体积（KB/MB）。',
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe('可选：仅清理归属于该宿主会话 ID 的流水线（精确匹配）'),
        keepLatest: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('可选：保留最新的 N 条已完结流水线不清理'),
        olderThanDays: z
          .number()
          .min(0)
          .optional()
          .describe('可选：仅清理 updatedAt 早于 N 天前的已完结流水线'),
        dryRun: z
          .boolean()
          .optional()
          .describe('可选：仅预览不删除（默认 true，必须显式传 false 才真正删除）'),
        pruneEventsOnly: z
          .boolean()
          .optional()
          .describe('可选：只裁剪 events.jsonl，完整保留 summary.md 等交接文件'),
      },
    },
    async ({
      conversationId,
      keepLatest,
      olderThanDays,
      dryRun,
      pruneEventsOnly,
    }) => {
      const effectiveDryRun = dryRun ?? true;
      const trimmedConversationId = conversationId?.trim();
      const result = await orchestrator.cleanupPipelines({
        ...(trimmedConversationId
          ? { conversationId: trimmedConversationId }
          : {}),
        keepLatest,
        olderThanDays,
        dryRun: effectiveDryRun,
        pruneEventsOnly,
      });
      const lines: string[] = [];
      lines.push(
        result.dryRun
          ? `🔍 清理预览（dryRun）：命中 ${result.matched.length} 条，跳过活跃 ${result.skippedActiveCount} 条，预计释放 ${formatBytes(result.totalBytesFreed)}`
          : `🧹 清理完成：已清理 ${result.matched.length} 条，跳过活跃 ${result.skippedActiveCount} 条，释放 ${formatBytes(result.totalBytesFreed)}`,
      );
      if (result.pruneEventsOnly) {
        lines.push('- 模式：仅裁剪 events.jsonl，完整保留 summary.md');
      }
      if (result.matched.length > 0) {
        lines.push(
          `${result.dryRun ? '待清理' : '已清理'}清单：`,
          ...result.matched.map(
            (m) =>
              `- ${m.pipelineId} | ${m.title} | 状态=${m.status} | 更新于=${m.updatedAt.slice(0, 19)} | 释放=${formatBytes(m.bytesFreed)}`,
          ),
        );
      } else {
        lines.push('无符合条件的历史流水线。');
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 19. 适配器能力矩阵：探测本机可用 CLI 与已注册适配器
  server.registerTool(
    'adapters_status',
    {
      title: '探测适配器与本机可用 CLI 能力矩阵',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '探测所有已注册适配器与常见未注册本机 CLI（claude / pi / opencode / gemini）的真实可用性，返回紧凑 Markdown 能力矩阵表（适配器 ID、名称、是否已注册、本机可用性、真实路径、支持能力、安装提示）。未安装项会给出清晰安装命令，安装后运行 npx agent-sidecar doctor 复检。',
      inputSchema: {},
    },
    async () => {
      const statuses = orchestrator.probeAdapters();
      return {
        content: [
          { type: 'text', text: formatAdapterStatusMarkdown(statuses) },
        ],
        structuredContent: { adapters: statuses } as unknown as Record<string, unknown>,
      };
    },
  );

  // 20. 零代码注册自定义 CLI 适配器并立即热生效
  server.registerTool(
    'adapter_register_cli',
    {
      title: '零代码注册自定义 CLI 适配器',
      description:
        '声明式接入任意本机 CLI：传入 id、displayName、command、argsTemplate（支持 {cwd}/{model}/{prompt}/{sessionId}/{effort}/{maxSteps} 占位符）与 parser 等，校验后持久化写入 config.customClis 并立刻热注册，无需重启即可在角色 modelConfig.adapter 中引用该 id。' +
        'v1.4.0 起内置零配置配方（opencode / pi / claude / gemini）：只传 id（可选 command）即可自动补齐 argsTemplate / parser / displayName 并探测本机真实可执行路径。',
      inputSchema: {
        id: z
          .string()
          .describe(
            '适配器唯一 ID（角色 modelConfig.adapter 引用此 ID；opencode / pi / claude / gemini 可自动套用内置零配置配方）',
          ),
        displayName: z
          .string()
          .optional()
          .describe('适配器展示名称（缺省时命中内置配方自动填充，否则使用 id）'),
        command: z
          .string()
          .optional()
          .describe('本机可执行文件路径或 PATH 中的命令名（缺省或为空时自动探测本机真实路径）'),
        argsTemplate: z
          .array(z.string())
          .optional()
          .describe(
            '参数模板数组，支持 {cwd} / {model} / {prompt} / {sessionId} / {effort} / {maxSteps} 占位符（空占位符自动跳过；缺省或为空数组时按 id 自动套用内置零配置配方）',
          ),
        resumeArgsTemplate: z
          .array(z.string())
          .optional()
          .describe('可选：续跑参数模板；配置后自动获得 resume 能力'),
        parser: z
          .enum(['reasonix-stream', 'codex-json', 'dsh-line', 'plain-text'])
          .optional()
          .describe('CLI 输出解析器类型（缺省时命中内置配方自动填充）'),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe('可选：追加注入的环境变量'),
        staggerMs: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('可选：同目录启动错峰间隔（毫秒）'),
      },
    },
    async ({
      id,
      displayName,
      command,
      argsTemplate,
      resumeArgsTemplate,
      parser,
      env,
      staggerMs,
    }) => {
      const result = orchestrator.registerCustomCli({
        id,
        ...(displayName ? { displayName } : {}),
        ...(command ? { command } : {}),
        ...(argsTemplate ? { argsTemplate } : {}),
        ...(resumeArgsTemplate ? { resumeArgsTemplate } : {}),
        ...(parser ? { parser } : {}),
        ...(env ? { env } : {}),
        ...(staggerMs !== undefined ? { staggerMs } : {}),
      });
      const status = result.adapter;
      const availability = status.available
        ? '✅ 可用'
        : `❌ 不可用${status.reason ? `（${status.reason}）` : ''}`;
      const text = [
        `已注册自定义 CLI 适配器 \`${status.id}\`（${status.displayName}），立刻可用无需重启。`,
        `- 本机可用性：${availability}`,
        `- 真实路径：${status.resolvedPath ?? '—'}`,
        `- 支持能力：${formatAdapterCapabilities(status.capabilities)}`,
        `- 持久化：已写入 config.customClis，角色 modelConfig.adapter 可直接引用 \`${status.id}\``,
      ].join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 21. 生成脱敏 Bug 汇报草稿（模型可见，不声明 ui.resourceUri）
  server.registerTool(
    'bug_report_draft',
    {
      title: '生成脱敏 Bug 汇报草稿',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '汇总当前版本、适配器探测状态、目标流水线摘要、最近 error 事件与 0-Token 测评告警，自动脱敏 API Key / Bearer Token / 用户名路径 / 真实 IP（保留 127.0.0.1），返回可直接粘贴的 Bug 汇报 Markdown 与（若有）GitHub Issue 预填链接。',
      inputSchema: {
        pipelineId: z.string().optional().describe('可选：指定流水线 ID，默认最近一条流水线'),
        title: z.string().optional().describe('可选：Bug 标题'),
        notes: z.string().optional().describe('可选：复现步骤与补充备注'),
        repoUrl: z
          .string()
          .optional()
          .describe('可选：目标 GitHub 仓库地址，用于生成 Issue 预填链接'),
      },
    },
    async ({ pipelineId, title, notes, repoUrl }) => {
      const draft = orchestrator.draftBugReport({
        ...(pipelineId ? { pipelineId } : {}),
        ...(title ? { title } : {}),
        ...(notes ? { notes } : {}),
        ...(repoUrl ? { repoUrl } : {}),
      });
      const { markdown, issueUrl } = extractBugReportView(draft);
      const linkSection = issueUrl
        ? markdown.includes(issueUrl)
          ? ''
          : `\n\nGitHub Issue 预填链接：${issueUrl}`
        : '';
      const rawText = `${markdown}${linkSection}`;
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, pipelineId, rawText),
          },
        ],
        structuredContent: draft as unknown as Record<string, unknown>,
      };
    },
  );

  // 22. 本地插件热升级检查与应用（模型可见，不声明 ui.resourceUri）
  server.registerTool(
    'plugin_update_check',
    {
      title: '检查并热升级本地 AgentSidecar 插件',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      description:
        '检查本地源码仓库与已安装插件的版本及可热更新差异（默认 dryRun 只读预览，不写入任何文件）；传 applyLocal: true 时在运行态保护下执行本地分级升级（存在运行中的本地子 Agent 时会安全阻断，可用 force: true 强制）。返回变更文件清单，并明确告知是否需要刷新 MCP / 新开对话 / 重启 Antigravity。',
      inputSchema: {
        sourceRepoDir: z
          .string()
          .optional()
          .describe('可选：本地 agent-sidecar 源码仓库绝对路径；缺省时自动探测'),
        applyLocal: z
          .boolean()
          .optional()
          .describe('可选：true 时真正应用本地升级；默认 false 仅检查差异（dryRun）'),
        force: z
          .boolean()
          .optional()
          .describe('可选：true 时忽略运行中本地子 Agent 的运行态保护强制升级'),
      },
    },
    async ({ sourceRepoDir, applyLocal, force }) => {
      const dryRun = !applyLocal;
      const currentVersion = orchestrator.version;
      const installedVersion = readInstalledPluginVersion() ?? currentVersion;
      const resolvedSource = resolveSourceRepoDir(sourceRepoDir);

      if (!resolvedSource) {
        const lines = [
          `### 插件本地升级检查（当前版本 ${currentVersion}）`,
          `- 已安装目录：${DEFAULT_PLUGIN_DIR}`,
          `- 已安装 plugin.json 版本：${installedVersion}`,
          '- 未检测到本地源码仓库（缺少 sourceRepoDir，且未在环境变量 AGENT_SIDECAR_SOURCE_REPO_DIR（兼容 PINHAOFAN_SOURCE_REPO_DIR）、模块相对目录或当前工作目录找到含 plugin/plugin.json 的仓库）。',
          '- 本次未执行任何写入；请传入本机 agent-sidecar 源码仓库绝对路径 sourceRepoDir 后重试。',
        ];
        return {
          content: [
            {
              type: 'text',
              text: finalizeModelFacingText(orchestrator, undefined, lines.join('\n')),
            },
          ],
          structuredContent: {
            dryRun: true,
            sourceRepoDir: null,
            installedVersion,
            currentVersion,
            applied: false,
          } as unknown as Record<string, unknown>,
        };
      }

      const result = await orchestrator.upgradeFromLocalRepo({
        sourceRepoDir: resolvedSource,
        ...(typeof force === 'boolean' ? { force } : {}),
        dryRun,
      });
      const sourceRepoVersion = readInstalledPluginVersion(
        path.join(resolvedSource, 'plugin'),
      );
      const rawText = formatPluginUpgradeText(result, {
        dryRun,
        sourceRepoDir: resolvedSource,
        installedVersion,
        sourceVersion: sourceRepoVersion,
        currentVersion,
      });
      return {
        content: [
          {
            type: 'text',
            text: finalizeModelFacingText(orchestrator, undefined, rawText),
          },
        ],
        structuredContent: (result ?? {}) as unknown as Record<string, unknown>,
      };
    },
  );

  // ================= 仅 UI 可见工具（visibility: ["app"]，0 主 AI Token） =================

  server.registerTool(
    'ui_cleanup',
    {
      title: 'UI 按会话安全清理历史流水线（默认预览）',
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe('可选：仅清理归属于该宿主会话 ID 的流水线（精确匹配）'),
        keepLatest: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('可选：保留最新的 N 条已完结流水线不清理'),
        olderThanDays: z
          .number()
          .min(0)
          .optional()
          .describe('可选：仅清理 updatedAt 早于 N 天前的已完结流水线'),
        dryRun: z
          .boolean()
          .optional()
          .describe('可选：仅预览不删除（默认 true，必须显式传 false 才真正删除）'),
        pruneEventsOnly: z
          .boolean()
          .optional()
          .describe('可选：只裁剪 events.jsonl，完整保留 summary.md 等交接文件'),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      conversationId,
      keepLatest,
      olderThanDays,
      dryRun,
      pruneEventsOnly,
    }) => {
      const trimmedConversationId = conversationId?.trim();
      const result = await orchestrator.cleanupPipelines({
        ...(trimmedConversationId
          ? { conversationId: trimmedConversationId }
          : {}),
        keepLatest,
        olderThanDays,
        dryRun: dryRun ?? true,
        pruneEventsOnly,
      });
      const summary = result.dryRun
        ? `🔍 清理预览（dryRun）：命中 ${result.matched.length} 条，跳过活跃 ${result.skippedActiveCount} 条，预计释放 ${formatBytes(result.totalBytesFreed)}`
        : `🧹 清理完成：已清理 ${result.matched.length} 条，跳过活跃 ${result.skippedActiveCount} 条，释放 ${formatBytes(result.totalBytesFreed)}`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_snapshot',
    {
      title: 'UI 增量快照拉取',
      inputSchema: {
        pipelineId: z.string().optional(),
        sinceSeq: z.number().int().min(0).optional(),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于按会话严格隔离看板'),
        strictSessionScope: z
          .boolean()
          .optional()
          .describe('可选：严格会话隔离；未解析出会话时返回空流水线，绝不倾倒跨会话历史'),
      },
      _meta: APP_ONLY_META,
    },
    async (
      { pipelineId, sinceSeq, conversationId, strictSessionScope },
      extra,
    ) => {
      const explicitConvId = conversationId?.trim();
      // 显式 strictSessionScope:false（跨会话历史回放）不得被宿主 _meta 会话锁定，否则回放会找不到其他会话流水线
      const resolvedConvId =
        explicitConvId ||
        (strictSessionScope !== false
          ? extractConversationIdFromExtra(extra)
          : undefined);
      const snap = await orchestrator.getSnapshot(
        pipelineId,
        sinceSeq ?? 0,
        resolvedConvId,
        {
          strictSessionScope: strictSessionScope ?? true,
          viewMode: 'session',
        },
      );
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_human_message',
    {
      title: '真人直接向子 Agent 发消息',
      inputSchema: {
        agentId: z.string(),
        content: z.string(),
        mode: z.enum(['steer', 'followup', 'interrupt_and_resume']).optional(),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于严格校验流水线归属'),
        strictSessionScope: z
          .boolean()
          .optional()
          .describe('可选：是否严格会话隔离返回快照，默认 true'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ agentId, content, mode, conversationId, strictSessionScope }) => {
      const { agent } = await orchestrator.sendMessage({
        agentId,
        from: 'human',
        content,
        mode: mode as MessageDeliveryMode | undefined,
        conversationId,
      });
      const snap = await orchestrator.getSnapshot(agent.pipelineId, 0, conversationId, {
        strictSessionScope: strictSessionScope ?? true,
        viewMode: 'session',
      });
      return {
        content: [{ type: 'text', text: 'sent' }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_control_agent',
    {
      title: 'UI 暂停或续跑子 Agent',
      inputSchema: {
        agentId: z.string(),
        action: z.enum(['pause', 'resume']),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于严格校验流水线归属'),
        strictSessionScope: z
          .boolean()
          .optional()
          .describe('可选：是否严格会话隔离返回快照，默认 true'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ agentId, action, conversationId, strictSessionScope }) => {
      const agent = await orchestrator.controlAgent({
        agentId,
        action,
        conversationId,
      });
      const snap = await orchestrator.getSnapshot(agent.pipelineId, 0, conversationId, {
        strictSessionScope: strictSessionScope ?? true,
        viewMode: 'session',
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  // v1.0.0：节点级手动续跑 / 重试 / 汇报主 AI（app-only）
  server.registerTool(
    'ui_retry_agent',
    {
      title: 'UI 手动续跑 / 重试失败子 Agent 或汇报主 AI',
      inputSchema: {
        pipelineId: z.string(),
        agentId: z.string(),
        mode: z
          .enum(['resume', 'retry', 'report_host'])
          .describe(
            'resume=携带旧节点外部会话 --resume 新建续跑节点；retry=按原 prompt 新建重跑节点；report_host=写入待汇报并返回结构化诊断',
          ),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于严格校验流水线归属'),
        strictSessionScope: z
          .boolean()
          .optional()
          .describe('可选：是否严格会话隔离返回快照，默认 true'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pipelineId, agentId, mode, conversationId, strictSessionScope }) => {
      const result = await orchestrator.retryOrResumeAgent(
        pipelineId,
        agentId,
        mode,
        conversationId,
      );
      const snap = await orchestrator.getSnapshot(
        pipelineId,
        0,
        conversationId,
        {
          strictSessionScope: strictSessionScope ?? true,
          viewMode: 'session',
        },
      );
      return {
        content: [
          {
            type: 'text',
            text:
              result.reportText ??
              `已触发 ${mode}（节点 ${result.agent?.id ?? agentId}）`,
          },
        ],
        structuredContent: {
          ...(snap as unknown as Record<string, unknown>),
          retryResult: result as unknown as Record<string, unknown>,
        },
      };
    },
  );

  server.registerTool(
    'ui_get_digest',
    {
      title: 'UI 提取压缩摘要（用于挂载给主 AI 上下文）',
      inputSchema: {
        pipelineId: z.string().optional(),
        agentId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pipelineId, agentId }) => {
      const digest = agentId
        ? orchestrator.getAgentDigest(agentId)
        : pipelineId
          ? orchestrator.getPipelineDigest(pipelineId)
          : '';
      return {
        content: [{ type: 'text', text: digest }],
        structuredContent: { digest },
      };
    },
  );

  server.registerTool(
    'ui_list_sessions',
    {
      title: 'UI 列出外部会话',
      inputSchema: {
        source: z.string().optional(),
        limit: z.number().int().positive().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ source, limit }) => {
      const sessions = await orchestrator.listExternalSessions(source, limit ?? 25);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { sessions },
      };
    },
  );

  server.registerTool(
    'ui_get_external_digest',
    {
      title: 'UI 提取外部会话摘要',
      inputSchema: {
        source: z.string(),
        sessionId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ source, sessionId }) => {
      const digest =
        (await orchestrator.getExternalSessionDigest(source, sessionId)) ?? '';
      return {
        content: [{ type: 'text', text: digest }],
        structuredContent: { digest },
      };
    },
  );

  server.registerTool(
    'ui_get_trace_eval',
    {
      title: 'UI 拉取链路追踪与 0-Token 测评',
      inputSchema: {
        pipelineId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pipelineId }) => {
      const payload = orchestrator.getTraceAndEval(pipelineId);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_resume_pipeline',
    {
      title: 'UI 一键续跑已暂停子 Agent',
      inputSchema: {
        pipelineId: z.string(),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于严格校验流水线归属'),
        strictSessionScope: z
          .boolean()
          .optional()
          .describe('可选：是否严格会话隔离返回快照，默认 true'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pipelineId, conversationId, strictSessionScope }) => {
      await orchestrator.resumePipeline({ pipelineId, conversationId });
      const snap = await orchestrator.getSnapshot(pipelineId, 0, conversationId, {
        strictSessionScope: strictSessionScope ?? true,
        viewMode: 'session',
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_start_external_task',
    {
      title: '0-Token 外部主 Agent 异步派单（AgentSidecar 总控）',
      inputSchema: {
        title: z.string().optional(),
        cwd: z.string().describe('已存在的工作目录绝对路径'),
        prompt: z.string().describe('首轮 implement 子 Agent 的任务指令'),
        profileId: z
          .string()
          .optional()
          .describe('AgentSidecar 档位 ID，默认使用全局默认档位（ratio-10）'),
        gateCommands: z
          .array(z.object({ name: z.string(), command: z.string() }))
          .optional()
          .describe('可选：0-Token 门禁命令列表（name + command）'),
        enableAutoReview: z
          .boolean()
          .optional()
          .describe('可选：是否开启自动只读审核，默认 true'),
        maxRepairRounds: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe('可选：最大自动修复轮数，默认 2，上限 5'),
        maxReviewRounds: z
          .number()
          .int()
          .min(0)
          .max(3)
          .optional()
          .describe('可选：最大自动审核轮数，默认 1，上限 3'),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      title,
      cwd,
      prompt,
      profileId,
      gateCommands,
      enableAutoReview,
      maxRepairRounds,
      maxReviewRounds,
    }) => {
      const result = await orchestrator.startExternalManagerTask({
        ...(title ? { title } : {}),
        cwd,
        prompt,
        ...(profileId ? { profileId: profileId as RatioProfileId } : {}),
        ...(gateCommands ? { gateCommands } : {}),
        ...(enableAutoReview !== undefined ? { enableAutoReview } : {}),
        ...(maxRepairRounds !== undefined ? { maxRepairRounds } : {}),
        ...(maxReviewRounds !== undefined ? { maxReviewRounds } : {}),
      });
      return {
        content: [
          {
            type: 'text',
            text:
              `已创建外部主 Agent 任务：pipelineId=${result.pipelineId}（${result.title}，档位=${result.profileId}），` +
              '后台非阻塞执行「实现 → 门禁 → 自动审核 → 打回自修」闭环，主 AI 0 Token 消耗。',
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // ================= AgentSidecar 总控私有 UI 工具（visibility: ["app"]，0 主 AI Token） =================

  server.registerTool(
    'ui_global_overview',
    {
      title: '总控页聚合概览（含 24h 低频适配器探测与生命周期扫描）',
      inputSchema: {
        forceProbe: z
          .boolean()
          .optional()
          .describe('可选：true 时立即强制探测适配器（忽略 24h 低频缓存）'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ forceProbe }) => {
      const overview = await orchestrator.getGlobalOverview({
        ...(forceProbe !== undefined ? { forceProbe } : {}),
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_save_settings',
    {
      title: '保存全局设置（遥测 / 保留策略 / 运行时守卫 / 档位 / 角色 / 流程预设）',
      inputSchema: {
        telemetry: z.record(z.string(), z.unknown()).optional(),
        retention: z.record(z.string(), z.unknown()).optional(),
        runtime: z.record(z.string(), z.unknown()).optional(),
        profiles: z.array(z.record(z.string(), z.unknown())).optional(),
        roles: z.array(z.record(z.string(), z.unknown())).optional(),
        workflowPresets: z.array(z.record(z.string(), z.unknown())).optional(),
        activeWorkflowPresetId: z.string().optional(),
        resetWorkflowPresets: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const patch = {
        ...(args.telemetry ? { telemetry: args.telemetry } : {}),
        ...(args.retention ? { retention: args.retention } : {}),
        ...(args.runtime ? { runtime: args.runtime } : {}),
        ...(args.profiles ? { profiles: args.profiles } : {}),
        ...(args.roles ? { roles: args.roles } : {}),
        ...(args.workflowPresets ? { workflowPresets: args.workflowPresets } : {}),
        ...(args.activeWorkflowPresetId !== undefined
          ? { activeWorkflowPresetId: args.activeWorkflowPresetId }
          : {}),
        ...(args.resetWorkflowPresets !== undefined
          ? { resetWorkflowPresets: args.resetWorkflowPresets }
          : {}),
      } as unknown as Parameters<OrchestratorService['saveGlobalSettings']>[0];
      const overview = await orchestrator.saveGlobalSettings(patch);
      return {
        content: [{ type: 'text', text: 'saved' }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_probe_adapters',
    {
      title: '立即探测本机适配器与候选 CLI',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const adapters = orchestrator.probeAdapters();
      const newlyDiscoveredCount = adapters.filter(
        (item) => item.available && !item.registered,
      ).length;
      const lastProbeAt = orchestrator.getConfig().retention?.lastProbeAt;
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          adapters,
          newlyDiscoveredCount,
          ...(lastProbeAt ? { lastProbeAt } : {}),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_register_agent',
    {
      title: '从总控注册本机 Agent（自定义 CLI / 一键接入 / OpenAI 兼容 API）',
      inputSchema: {
        kind: z.enum(['cli', 'cli-quick', 'openai-compat']),
        id: z
          .string()
          .optional()
          .describe(
            'kind=cli-quick（或 kind=cli 未传 cli 配置）时必填：内置零配置配方 id，如 opencode / pi / claude / gemini',
          ),
        cli: z
          .object({
            id: z.string(),
            displayName: z.string().optional(),
            command: z.string().optional(),
            argsTemplate: z.array(z.string()).optional(),
            resumeArgsTemplate: z.array(z.string()).optional(),
            parser: z
              .enum(['reasonix-stream', 'codex-json', 'dsh-line', 'plain-text'])
              .optional(),
            env: z.record(z.string(), z.string()).optional(),
            staggerMs: z.number().int().min(0).optional(),
          })
          .optional(),
        spec: z
          .object({
            id: z.string(),
            displayName: z.string(),
            model: z.string(),
            costTier: z.enum(['cheap', 'standard', 'strong']),
            baseUrlEnv: z.string(),
            apiKeyEnv: z.string(),
            baseUrl: z.string().optional(),
            reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
            permissionMode: z
              .enum(['read-only', 'accept-edits', 'workspace-write', 'auto'])
              .optional(),
          })
          .optional(),
        costTier: z.enum(['cheap', 'standard', 'strong']).optional(),
        roleLabel: z.string().optional(),
        permissionMode: z
          .enum(['read-only', 'accept-edits', 'workspace-write', 'auto'])
          .optional(),
        defaultModel: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.kind === 'cli-quick') {
        const quickId = (args.id ?? args.cli?.id ?? '').trim();
        if (!quickId) throw new Error('kind=cli-quick 时必须提供 id');
        const { overview } = await orchestrator.quickRegisterDetectedCli(quickId);
        return {
          content: [{ type: 'text', text: 'registered' }],
          structuredContent: overview as unknown as Record<string, unknown>,
        };
      }
      if (args.kind === 'cli') {
        const cliInput =
          args.cli ?? (args.id?.trim() ? { id: args.id.trim() } : undefined);
        if (!cliInput) throw new Error('kind=cli 时必须提供 cli 配置或 id');
        const overview = await orchestrator.registerAgentFromUi({
          kind: 'cli',
          cli: cliInput,
          ...(args.costTier ? { costTier: args.costTier } : {}),
          ...(args.roleLabel ? { roleLabel: args.roleLabel } : {}),
          ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
          ...(args.defaultModel ? { defaultModel: args.defaultModel } : {}),
        });
        return {
          content: [{ type: 'text', text: 'registered' }],
          structuredContent: overview as unknown as Record<string, unknown>,
        };
      }
      if (!args.spec) throw new Error('kind=openai-compat 时必须提供 spec 配置');
      const overview = await orchestrator.registerAgentFromUi({
        kind: 'openai-compat',
        spec: args.spec,
      });
      return {
        content: [{ type: 'text', text: 'registered' }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_remove_agent',
    {
      title: '从总控删除自定义 Agent（保护内置核心适配器）',
      inputSchema: {
        id: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ id }) => {
      const overview = await orchestrator.removeCustomAgent(id);
      return {
        content: [{ type: 'text', text: 'removed' }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_lifecycle_cleanup',
    {
      title: '生命周期安全回收（瘦身大日志 / 清理孤儿 / 删除历史流水线）',
      inputSchema: {
        action: z.enum(['slim_logs', 'clean_orphans', 'delete_pipeline']),
        pipelineId: z.string().optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, pipelineId, dryRun }) => {
      const payload = await orchestrator.runLifecycleCleanup({
        action,
        ...(pipelineId ? { pipelineId } : {}),
        dryRun: dryRun ?? true,
      });
      const { result, overview } = payload;
      const freedBytes = result.totalBytesFreed;
      const affectedCount = result.matched.length;
      const message =
        affectedCount > 0
          ? result.dryRun
            ? `预演：可处理 ${affectedCount} 项，预计释放 ${freedBytes} 字节`
            : `已处理 ${affectedCount} 项，释放 ${freedBytes} 字节`
          : (result.skipped[0]?.reason ?? '没有需要清理的数据');
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: {
          ok: true,
          message,
          freedBytes,
          affectedCount,
          result,
          overview,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_check_upgrade',
    {
      title: '检查并应用本地安全热升级',
      inputSchema: {
        apply: z.boolean().optional().describe('可选：true 时真正应用升级，默认仅检查差异'),
        sourceRepoDir: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ apply, sourceRepoDir, force }) => {
      const dryRun = !apply;
      const currentVersion = orchestrator.version;
      const installedVersion = readInstalledPluginVersion() ?? currentVersion;
      const resolvedSource = resolveSourceRepoDir(sourceRepoDir);
      if (!resolvedSource) {
        return {
          content: [
            {
              type: 'text',
              text: '未检测到本地源码仓库（请传入 sourceRepoDir 或配置 AGENT_SIDECAR_SOURCE_REPO_DIR，兼容 PINHAOFAN_SOURCE_REPO_DIR）。',
            },
          ],
          structuredContent: {
            dryRun: true,
            sourceRepoDir: null,
            installedVersion,
            currentVersion,
            applied: false,
          } as unknown as Record<string, unknown>,
        };
      }
      const result = await orchestrator.upgradeFromLocalRepo({
        sourceRepoDir: resolvedSource,
        ...(typeof force === 'boolean' ? { force } : {}),
        dryRun,
      });
      const sourceRepoVersion = readInstalledPluginVersion(
        path.join(resolvedSource, 'plugin'),
      );
      const text = formatPluginUpgradeText(result, {
        dryRun,
        sourceRepoDir: resolvedSource,
        installedVersion,
        sourceVersion: sourceRepoVersion,
        currentVersion,
      });
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          ...(result ?? {}),
          dryRun,
          applied: !dryRun,
          installedVersion,
          currentVersion,
          sourceVersion: sourceRepoVersion ?? null,
          sourceRepoDir: resolvedSource,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_bug_report',
    {
      title: '生成脱敏 Bug 汇报草稿',
      inputSchema: {
        pipelineId: z.string().optional(),
        note: z.string().optional(),
        notes: z.string().optional(),
        title: z.string().optional(),
        repoUrl: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pipelineId, note, notes, title, repoUrl }) => {
      const draft = orchestrator.draftBugReport({
        ...(pipelineId ? { pipelineId } : {}),
        ...(title ? { title } : {}),
        ...(notes ?? note ? { notes: notes ?? note } : {}),
        ...(repoUrl ? { repoUrl } : {}),
      });
      const { markdown, issueUrl } = extractBugReportView(draft);
      const linkSection = issueUrl
        ? markdown.includes(issueUrl)
          ? ''
          : `\n\nGitHub Issue 预填链接：${issueUrl}`
        : '';
      return {
        content: [{ type: 'text', text: `${markdown}${linkSection}` }],
        structuredContent: draft as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_boss_chat',
    {
      title: '双模式无干扰 · 内部主 Agent 多轮需求沟通',
      inputSchema: {
        pipelineId: z
          .string()
          .optional()
          .describe('可选：复用已有流水线 ID；不传则自动新建'),
        cwd: z
          .string()
          .optional()
          .describe('可选：新建流水线时的工作目录（缺省 process.cwd()）'),
        title: z.string().optional().describe('可选：新建流水线时的标题'),
        message: z.string().describe('人类发给内部主 Agent 的需求消息'),
        roleId: z
          .string()
          .optional()
          .describe('可选：内部主 Agent 只读角色 ID，默认 reviewer-deepseek'),
        profileId: z
          .string()
          .optional()
          .describe('可选：新建流水线的 AgentSidecar 档位 ID'),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于绑定新流水线并严格校验归属'),
        autoDispatch: z
          .boolean()
          .optional()
          .describe('可选：内部主 Agent 输出 pinhaofan-dispatch 后是否自动派单，默认 true'),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      pipelineId,
      cwd,
      title,
      message,
      roleId,
      profileId,
      conversationId,
      autoDispatch,
    }) => {
      const result = await orchestrator.startOrChatBoss({
        ...(pipelineId ? { pipelineId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        message,
        ...(roleId ? { roleId } : {}),
        ...(profileId ? { profileId: profileId as RatioProfileId } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(autoDispatch !== undefined ? { autoDispatch } : {}),
      });
      return {
        content: [
          {
            type: 'text',
            text: `已发送给内部主 Agent（pipelineId=${result.pipelineId}，状态=${result.boss.status}）`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'ui_boss_dispatch',
    {
      title: '确认内部主 Agent 方案并派单执行（0-Token 自治闭环）',
      inputSchema: {
        pipelineId: z.string().describe('目标流水线 ID'),
        prompt: z
          .string()
          .optional()
          .describe('可选：显式任务指令；缺省从 boss-memory.md 与最近对话自动拼接'),
        gateCommands: z
          .array(z.object({ name: z.string(), command: z.string() }))
          .optional()
          .describe('可选：0-Token 门禁命令列表（name + command）'),
        enableAutoReview: z
          .boolean()
          .optional()
          .describe('可选：是否开启自动只读审核，默认沿用内部主 Agent 方案或 true'),
        conversationId: z
          .string()
          .optional()
          .describe('可选：所属宿主会话 ID，用于严格校验流水线归属'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pipelineId, prompt, gateCommands, enableAutoReview, conversationId }) => {
      const result = orchestrator.dispatchBossLoop({
        pipelineId,
        ...(prompt ? { prompt } : {}),
        ...(gateCommands ? { gateCommands } : {}),
        ...(enableAutoReview !== undefined ? { enableAutoReview } : {}),
        ...(conversationId ? { conversationId } : {}),
      });
      const snapshot = await orchestrator.getSnapshot(
        result.pipelineId,
        0,
        orchestrator.store.getPipeline(result.pipelineId)?.hostConversationId,
      );
      return {
        content: [
          {
            type: 'text',
            text: `已确认方案并启动自治闭环（pipelineId=${result.pipelineId}，状态=${result.boss.status}）`,
          },
        ],
        structuredContent: { ...result, snapshot } as unknown as Record<
          string,
          unknown
        >,
      };
    },
  );

  // 跨端全局数据分析报告（App-Only 私有工具，0-Token 面板直读）
  server.registerTool(
    'ui_analytics_report',
    {
      title: '跨端全局数据分析报告（面板）',
      inputSchema: {
        windowDays: z
          .number()
          .int()
          .min(0)
          .max(3650)
          .optional()
          .describe('可选：统计窗口天数（0 表示全部时间），默认 30'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ windowDays }) => {
      const report = orchestrator.getAnalyticsReport(windowDays);
      return {
        content: [
          { type: 'text', text: formatAnalyticsReportMarkdown(report) },
        ],
        structuredContent: report as unknown as Record<string, unknown>,
      };
    },
  );

  // 导出标准化遥测包（App-Only 私有工具：JSONL / OTLP JSON）
  server.registerTool(
    'ui_export_telemetry',
    {
      title: '导出标准化遥测包（JSONL / OTLP JSON）',
      inputSchema: {
        format: z.enum(['jsonl', 'otlp-json']).describe('导出格式'),
        windowDays: z
          .number()
          .int()
          .min(0)
          .max(3650)
          .optional()
          .describe('可选：统计窗口天数（0 表示全部时间），默认 30'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ format, windowDays }) => {
      const result = orchestrator.exportTelemetry(format, windowDays);
      return {
        content: [
          {
            type: 'text',
            text: `已生成 ${result.format} 遥测导出（${result.recordCount} 条记录，文件名：${result.filename}）`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 安全合并旧数据目录（App-Only 私有工具：只读复制、不覆盖现有流水线）
  server.registerTool(
    'ui_merge_legacy_data',
    {
      title: '安全合并旧数据目录（只读复制、不覆盖现有流水线）',
      inputSchema: {
        dryRun: z
          .boolean()
          .optional()
          .describe('可选：true 时仅预演不复制，默认 true'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ dryRun }) => {
      const result = orchestrator.importLegacyData(dryRun ?? true);
      const text = result.dryRun
        ? `预演完成：待合并 ${result.pipelineIds.length} 条，跳过已存在 ${result.skippedExisting} 条（源目录：${result.legacyDir}）`
        : `合并完成：已复制 ${result.copiedPipelines} 条，跳过已存在 ${result.skippedExisting} 条（源目录：${result.legacyDir}）`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  return server;
}

/** v2.3.0：标准新名 createSidecarMcpServer；保留旧名 createPinhaofanMcpServer 向后兼容旧调用方 */
export const createPinhaofanMcpServer = createSidecarMcpServer;
