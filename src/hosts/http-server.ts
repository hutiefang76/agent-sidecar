import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { OrchestratorService } from '../core/orchestrator.js';
import { resolveFollowHostParam } from '../core/orchestrator/host-focus.js';
import { APP_ID, LEGACY_APP_ID } from '../shared/version.js';
import { readSidecarEnv, readSidecarEnvAny } from '../shared/env.js';
import type {
  CostTier,
  CustomCliSpec,
  GateKind,
  MessageDeliveryMode,
  OpenAiCompatSpec,
  PermissionMode,
  PipelinePhase,
  RatioProfileId,
  ReasoningEffort,
  TelemetryConfig,
} from '../shared/types.js';

export interface HttpBridgeHandle {
  url: string;
  port: number;
  /** 本次本地 HTTP 桥的随机鉴权 Token（供同源 UI 附带 x-sidecar-token，兼容旧 x-pinhaofan-token） */
  token: string;
  /** 只读访问器：获取本次 HTTP 桥鉴权 Token */
  getAuthToken(): string;
  /** v2.1.0：只读访问器：返回当前活跃的 SSE 看板客户端连接数（供 Codex 智能自动拉起防重） */
  getActiveSseClientCount(): number;
  /** v2.1.0：实时查询当前活跃的 SSE 看板客户端连接数（复用单例时跨进程探测，绝不返回过时快照） */
  getLiveSseClientCount?: () => Promise<number>;
  /** 为 true 表示未抢占端口，直接复用了同 dataDir 的既有固定端口单例 */
  reused?: boolean;
  close(): Promise<void>;
}

/** 固定端口单例 Web 工作台默认端口（覆盖 Codex CLI / 终端 / 全场景） */
export const DEFAULT_WEB_PORT = 3777;

/** 请求体硬上限：1 MB，防止本地桥被超大 Body 打爆内存 */
export const MAX_BODY_BYTES = 1_048_576;

/** 已有拼好饭实例的健康探测结果（绝不包含明文 dataDir，仅含哈希） */
export interface ExistingPinhaofanHealth {
  url: string;
  version?: string;
  sameDataDir: boolean;
  dataDirHash?: string;
  /** v2.1.0：探测时刻该实例在线 SSE 看板客户端数（老版本 /api/health 未提供该字段时省略） */
  sseClients?: number;
}

/**
 * 归一化 dataDir 并计算 16 位 sha256 哈希（跨进程一致性比较用）：
 * - path.resolve 归一化；
 * - Windows 下忽略大小写并去除末尾多余分隔符，但保留根盘符（如 c:\）；
 * - 绝不向客户端返回明文路径或用户名。
 */
export function hashDataDir(dir: string): string {
  let normalized = path.resolve(dir);
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  while (
    normalized.length > 1 &&
    (normalized.endsWith(path.sep) || normalized.endsWith('/')) &&
    !/^[a-z]:[\\/]$/i.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * 探测端口上是否已有 AgentSidecar Web 工作台在运行（带超时，失败/非本应用一律返回 undefined）。
 * 兼容旧品牌 app='agent-pinhaofan' 的运行中单例；通过 dataDirHash 判断是否与本地 dataDir 相同，不依赖明文 dataDir 字段。
 */
export async function probeExistingPinhaofanHealth(
  port: number,
  dataDir?: string,
  timeoutMs = 1200,
): Promise<ExistingPinhaofanHealth | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
    });
    if (resp.status !== 200) return undefined;
    const json = (await resp.json()) as {
      ok?: unknown;
      app?: unknown;
      version?: unknown;
      dataDirHash?: unknown;
      sseClients?: unknown;
    };
    if (
      json?.ok !== true ||
      (json?.app !== APP_ID && json?.app !== LEGACY_APP_ID)
    ) {
      return undefined;
    }
    const remoteHash =
      typeof json.dataDirHash === 'string' ? json.dataDirHash : undefined;
    // v2.1.0：解析在线 SSE 看板客户端数（仅纯计数，兼容老版本无此字段）
    const remoteSseClients =
      typeof json.sseClients === 'number' &&
      Number.isFinite(json.sseClients) &&
      json.sseClients >= 0
        ? Math.trunc(json.sseClients)
        : undefined;
    return {
      url: `http://127.0.0.1:${port}`,
      version: typeof json.version === 'string' ? json.version : undefined,
      dataDirHash: remoteHash,
      sameDataDir: dataDir !== undefined && remoteHash === hashDataDir(dataDir),
      ...(remoteSseClients !== undefined ? { sseClients: remoteSseClients } : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

class HttpRequestError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpRequestError';
  }
}

/** 恒定时间比较 Token，长度不同或缺失直接判否 */
function timingSafeTokenEqual(
  provided: string | string[] | undefined,
  expected: string,
): boolean {
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (typeof value !== 'string' || !value) return false;
  const a = Buffer.from(value, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * 将同源页面鉴权 Token 注入首页 HTML（双品牌兼容）：
 * - 保留旧 meta name="pinhaofan-token"（旧版 UI 仍可读取）；
 * - 新增 meta name="sidecar-token"；
 * - 同时注入全局变量 window.__SIDECAR_TOKEN__ 与 window.__PINHAOFAN_TOKEN__。
 */
function injectTokenMeta(html: string, token: string): string {
  const existingPinhaofanMeta = /<meta[^>]+name=["']pinhaofan-token["']/i.test(html);
  const existingSidecarMeta = /<meta[^>]+name=["']sidecar-token["']/i.test(html);
  const metaTags = [
    existingPinhaofanMeta
      ? ''
      : `<meta name="pinhaofan-token" content="${token}">`,
    existingSidecarMeta ? '' : `<meta name="sidecar-token" content="${token}">`,
  ]
    .filter(Boolean)
    .join('\n    ');
  const tokenLiteral = JSON.stringify(token);
  const scriptTag = html.includes('__SIDECAR_TOKEN__')
    ? ''
    : `<script>window.__SIDECAR_TOKEN__=${tokenLiteral};window.__PINHAOFAN_TOKEN__=${tokenLiteral};</script>`;
  const injected = [metaTags, scriptTag].filter(Boolean).join('\n    ');
  if (!injected) return html;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (matched) => `${matched}\n    ${injected}`);
  }
  return `${injected}\n${html}`;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        // 超出上限立刻停止缓存并拒绝（413），同时丢弃剩余请求体避免阻塞连接
        cleanup();
        req.resume();
        reject(
          new HttpRequestError(
            413,
            `请求体超过 ${MAX_BODY_BYTES} 字节上限（1 MB）`,
          ),
        );
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new HttpRequestError(400, '请求体不是合法 JSON'));
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 本地轻量 HTTP + SSE 服务（供浏览器看板、Codex CLI 宿主的 Web 界面及跨进程观测）
 * 与 Antigravity MCP App 共享完全同一份前端 HTML 与核心编排器。
 */
export async function startHttpBridge(
  orchestrator: OrchestratorService,
  loadUiHtml: () => string,
  preferredPort = Number(readSidecarEnvAny(['HTTP_PORT', 'PORT']) ?? 0),
  opts?: { reuseExisting?: boolean },
): Promise<HttpBridgeHandle> {
  const authToken = crypto.randomBytes(24).toString('hex');
  let boundPort = preferredPort;
  const sseClients = new Set<http.ServerResponse>();

  const onChange = (payload: { pipelineId?: string; ts: number }) => {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  orchestrator.events.on('change', onChange);

  const server = http.createServer(async (req, res) => {
    try {
      // 1) Host 头校验（防 DNS Rebinding）：仅允许本机回环地址与绑定端口
      const hostHeader = String(req.headers.host ?? '').trim().toLowerCase();
      const allowedHosts = [
        `127.0.0.1:${boundPort}`,
        `localhost:${boundPort}`,
        `[::1]:${boundPort}`,
      ];
      if (!allowedHosts.includes(hostHeader)) {
        sendJson(res, 403, { error: '非法 Host 头：仅允许本机回环地址访问' });
        return;
      }

      // 2) 非 GET/HEAD 请求校验 Origin 头：存在则必须严格同源
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        const origin = req.headers.origin;
        if (typeof origin === 'string' && origin.trim()) {
          const normalizedOrigin = origin.trim().toLowerCase();
          const allowedOrigins = [
            `http://127.0.0.1:${boundPort}`,
            `http://localhost:${boundPort}`,
          ];
          if (!allowedOrigins.includes(normalizedOrigin)) {
            sendJson(res, 403, { error: '非法 Origin 头：已拒绝跨站请求' });
            return;
          }
        }
      }

      const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;

      // 2b) 只读轻量健康检查（位于 Host 校验之后、Token 校验之前；绝不暴露敏感信息或 Token）
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          app: APP_ID,
          version: orchestrator.version,
          dataDirHash: hashDataDir(orchestrator.store.dataDir),
          // v2.1.0：在线看板 SSE 客户端连接数（纯计数，绝不泄露任何本地路径或 Token）
          sseClients: sseClients.size,
        });
        return;
      }

      // 3) 所有 /api/* 路由强制校验 Token（仅 /api/stream SSE 允许查询参数 ?token=）
      // v2.0.0：新头 x-sidecar-token 优先，同时兼容旧头 x-pinhaofan-token
      if (pathname.startsWith('/api/')) {
        const sidecarHeader = req.headers['x-sidecar-token'];
        const legacyHeader = req.headers['x-pinhaofan-token'];
        const pickFirst = (value: string | string[] | undefined): string | undefined =>
          Array.isArray(value) ? value[0] : value;
        let providedToken: string | undefined =
          pickFirst(sidecarHeader) || pickFirst(legacyHeader);
        if (pathname === '/api/stream' && !providedToken) {
          providedToken = url.searchParams.get('token') ?? undefined;
        }
        if (!timingSafeTokenEqual(providedToken, authToken)) {
          sendJson(res, 401, {
            error: '缺少或非法的 x-sidecar-token（兼容 x-pinhaofan-token）鉴权令牌',
          });
          return;
        }
      }

      // 4) POST/PUT 写请求强制要求 application/json，阻断 text/plain 跨站简单请求
      if ((method === 'POST' || method === 'PUT') && pathname.startsWith('/api/')) {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!contentType.includes('application/json')) {
          req.resume();
          sendJson(res, 415, {
            error: '仅支持 Content-Type: application/json 的写请求',
          });
          return;
        }
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = injectTokenMeta(loadUiHtml(), authToken);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ ready: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/snapshot') {
        const pipelineId = url.searchParams.get('pipelineId') ?? undefined;
        const sinceSeq = Number(url.searchParams.get('sinceSeq') ?? '0') || 0;
        const conversationIdRaw = (url.searchParams.get('conversationId') ?? '').trim();
        const conversationId = conversationIdRaw || undefined;
        // v2.4.0：显式 conversationId（URL 级多窗口会话锁）严格隔离优先级高于宽泛 follow=1 跨会话跟随
        const conversationLocked = Boolean(conversationId);
        const strictRaw = url.searchParams.get('strictSessionScope');
        const strictSessionScope =
          strictRaw === '1' || strictRaw === 'true' ? true : undefined;
        const viewModeRaw = url.searchParams.get('viewMode');
        const viewMode =
          viewModeRaw === 'global' || viewModeRaw === 'session'
            ? viewModeRaw
            : undefined;
        // v2.0.0：Codex 右侧同屏自动跟随模式（?host=codex&follow=1，仅传 ?host=codex 同样严格跟随）
        // 显式传入合法 host 时忽略固定 pipelineId，严格只在该 host 下定位最新活跃流水线，绝不回退其他宿主；
        // 仅 follow=0 / false 显式关闭跟随（向后兼容）。
        // v2.4.0：同时传入 conversationId 时，优先按 conversationId 严格隔离（禁止被 follow=1 跨会话切走）。
        const hostRaw = (url.searchParams.get('host') ?? '').trim().toLowerCase();
        const followRaw = (url.searchParams.get('follow') ?? '').trim().toLowerCase();
        const followHost = conversationLocked
          ? undefined
          : resolveFollowHostParam(hostRaw, followRaw);
        const effectiveStrict = conversationLocked ? true : strictSessionScope;
        const snap = await orchestrator.getSnapshot(
          followHost ? undefined : pipelineId,
          sinceSeq,
          conversationId,
          followHost !== undefined ||
            effectiveStrict !== undefined ||
            viewMode !== undefined
            ? {
                ...(effectiveStrict !== undefined
                  ? { strictSessionScope: effectiveStrict }
                  : {}),
                ...(viewMode !== undefined ? { viewMode } : {}),
                ...(followHost !== undefined ? { followHost } : {}),
              }
            : undefined,
        );
        sendJson(
          res,
          200,
          followHost !== undefined ? { ...snap, followHost } : snap,
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pipeline') {
        const body = await readJsonBody(req);
        const pipeline = orchestrator.createPipeline({
          title: String(body.title ?? '新 AgentSidecar 任务'),
          cwd: String(body.cwd ?? process.cwd()),
          profileId: body.profileId as RatioProfileId | undefined,
          hostKind: String(body.hostKind ?? 'web'),
          // v2.1.0：可选工作流模式与选型理由透传（内置 5 套 / 别名 default / 自定义预设；未传取当前激活预设）
          ...(typeof body.workflowPresetId === 'string' &&
          body.workflowPresetId.trim()
            ? { workflowPresetId: body.workflowPresetId }
            : {}),
          ...(typeof body.workflowReason === 'string' && body.workflowReason.trim()
            ? { workflowReason: body.workflowReason }
            : {}),
        });
        sendJson(res, 200, { pipeline });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/profile') {
        const body = await readJsonBody(req);
        const pipeline = orchestrator.updatePipelineProfile(
          String(body.pipelineId),
          String(body.profileId) as RatioProfileId,
        );
        sendJson(res, 200, { pipeline });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/spawn') {
        const body = await readJsonBody(req);
        const result = await orchestrator.spawnAgent({
          pipelineId: body.pipelineId ? String(body.pipelineId) : undefined,
          title: body.title ? String(body.title) : undefined,
          cwd: body.cwd ? String(body.cwd) : undefined,
          phase: body.phase as PipelinePhase | undefined,
          roleId: body.roleId ? String(body.roleId) : undefined,
          prompt: String(body.prompt ?? ''),
          reasoningEffort: body.reasoningEffort as ReasoningEffort | undefined,
          maxSteps: typeof body.maxSteps === 'number' ? body.maxSteps : undefined,
          skills: Array.isArray(body.skills) ? body.skills.map(String) : undefined,
          mcpHints: Array.isArray(body.mcpHints) ? body.mcpHints.map(String) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/message') {
        const body = await readJsonBody(req);
        const result = await orchestrator.sendMessage({
          agentId: String(body.agentId),
          from: body.from === 'manager' ? 'manager' : 'human',
          content: String(body.content ?? ''),
          mode: (body.mode as MessageDeliveryMode | undefined) ?? 'steer',
          conversationId:
            typeof body.conversationId === 'string' && body.conversationId
              ? body.conversationId
              : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pipeline/close') {
        const body = await readJsonBody(req);
        const status =
          body.status === 'archived'
            ? 'archived'
            : body.status === 'completed'
              ? 'completed'
              : undefined;
        const result = await orchestrator.closePipeline({
          pipelineId: String(body.pipelineId),
          status,
          reason: body.reason ? String(body.reason) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pipeline/resume') {
        const body = await readJsonBody(req);
        const result = await orchestrator.resumePipeline({
          pipelineId: String(body.pipelineId),
          agentIds: Array.isArray(body.agentIds)
            ? body.agentIds.map(String)
            : undefined,
          prompt: body.prompt ? String(body.prompt) : undefined,
          conversationId:
            typeof body.conversationId === 'string' && body.conversationId
              ? body.conversationId
              : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (
        req.method === 'POST' &&
        (pathname === '/api/cleanup' || pathname === '/api/global/cleanup')
      ) {
        const body = await readJsonBody(req);
        const conversationId =
          typeof body.conversationId === 'string' && body.conversationId.trim()
            ? body.conversationId.trim()
            : undefined;
        const result = await orchestrator.cleanupPipelines({
          keepLatest:
            typeof body.keepLatest === 'number' ? body.keepLatest : undefined,
          olderThanDays:
            typeof body.olderThanDays === 'number' ? body.olderThanDays : undefined,
          dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : true,
          pruneEventsOnly:
            typeof body.pruneEventsOnly === 'boolean'
              ? body.pruneEventsOnly
              : undefined,
          ...(conversationId ? { conversationId } : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/control') {
        const body = await readJsonBody(req);
        const agent = await orchestrator.controlAgent({
          agentId: String(body.agentId),
          action: body.action as 'pause' | 'abort' | 'resume' | 'switch_role',
          roleId: body.roleId ? String(body.roleId) : undefined,
          reasoningEffort: body.reasoningEffort as ReasoningEffort | undefined,
          conversationId:
            typeof body.conversationId === 'string' && body.conversationId
              ? body.conversationId
              : undefined,
        });
        sendJson(res, 200, { agent });
        return;
      }

      // v1.0.0：节点级手动续跑 / 重试 / 汇报主 AI（全局 Token 鉴权 + 严格会话归属校验）
      if (req.method === 'POST' && pathname === '/api/agent/retry') {
        const body = await readJsonBody(req);
        const modeRaw = String(body.mode ?? '');
        if (modeRaw !== 'resume' && modeRaw !== 'retry' && modeRaw !== 'report_host') {
          sendJson(res, 400, {
            error: "mode 只能是 'resume' / 'retry' / 'report_host'",
          });
          return;
        }
        const result = await orchestrator.retryOrResumeAgent(
          String(body.pipelineId),
          String(body.agentId),
          modeRaw,
          typeof body.conversationId === 'string' && body.conversationId
            ? body.conversationId
            : undefined,
        );
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/gate') {
        const body = await readJsonBody(req);
        const targetAgentIds = Array.isArray(body.targetAgentIds)
          ? body.targetAgentIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : undefined;
        const kindRaw =
          typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
        const kind: GateKind | undefined = (
          ['build', 'regression', 'functional', 'check'] as readonly string[]
        ).includes(kindRaw)
          ? (kindRaw as GateKind)
          : undefined;
        const gate = await orchestrator.runGate({
          pipelineId: String(body.pipelineId),
          name: String(body.name ?? '自定义检查'),
          command: String(body.command ?? ''),
          ...(kind ? { kind } : {}),
          ...(targetAgentIds && targetAgentIds.length > 0
            ? { targetAgentIds }
            : {}),
        });
        sendJson(res, 200, { gate });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/digest') {
        const agentId = url.searchParams.get('agentId');
        const pipelineId = url.searchParams.get('pipelineId');
        const digest = agentId
          ? orchestrator.getAgentDigest(agentId)
          : pipelineId
            ? orchestrator.getPipelineDigest(pipelineId)
            : '';
        sendJson(res, 200, { digest });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        const source = url.searchParams.get('source') ?? undefined;
        const limitRaw = Number(url.searchParams.get('limit') ?? '25');
        const limit =
          Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 25;
        const sessions = await orchestrator.listExternalSessions(source, limit);
        sendJson(res, 200, { sessions });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions/digest') {
        const source = url.searchParams.get('source') ?? '';
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const digest =
          source && sessionId
            ? await orchestrator.getExternalSessionDigest(source, sessionId)
            : undefined;
        sendJson(res, 200, { digest: digest ?? '' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/monitor') {
        const activeOnlyRaw = url.searchParams.get('activeOnly');
        const includeEvalRaw = url.searchParams.get('includeEval');
        const limitRaw = Number(url.searchParams.get('limit') ?? '');
        const result = orchestrator.monitorSessions({
          activeOnly:
            activeOnlyRaw === null
              ? undefined
              : activeOnlyRaw === 'true' || activeOnlyRaw === '1',
          includeEval:
            includeEvalRaw === null
              ? undefined
              : includeEvalRaw === 'true' || includeEvalRaw === '1',
          limit:
            Number.isFinite(limitRaw) && limitRaw > 0
              ? Math.floor(limitRaw)
              : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/trace') {
        const pipelineId = url.searchParams.get('pipelineId') ?? undefined;
        const payload = orchestrator.getTraceAndEval(pipelineId ?? undefined);
        sendJson(res, 200, payload);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/adapters/status') {
        sendJson(res, 200, { adapters: orchestrator.probeAdapters() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/diagnostics/bug-report') {
        const pipelineId = url.searchParams.get('pipelineId') ?? undefined;
        const title = url.searchParams.get('title') ?? undefined;
        const notes = url.searchParams.get('notes') ?? undefined;
        const repoUrl = url.searchParams.get('repoUrl') ?? undefined;
        const draft = orchestrator.draftBugReport({
          ...(pipelineId ? { pipelineId } : {}),
          ...(title ? { title } : {}),
          ...(notes ? { notes } : {}),
          ...(repoUrl ? { repoUrl } : {}),
        });
        sendJson(res, 200, draft);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/global/overview') {
        const forceRaw = url.searchParams.get('forceProbe');
        const overview = await orchestrator.getGlobalOverview({
          forceProbe: forceRaw === '1' || forceRaw === 'true',
        });
        sendJson(res, 200, overview);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/settings') {
        const body = await readJsonBody(req);
        const overview = await orchestrator.saveGlobalSettings(
          body as unknown as Parameters<OrchestratorService['saveGlobalSettings']>[0],
        );
        sendJson(res, 200, overview);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/adapters/probe') {
        const adapters = orchestrator.probeAdapters();
        const newlyDiscoveredCount = adapters.filter(
          (item) => item.available && !item.registered,
        ).length;
        const lastProbeAt = orchestrator.getConfig().retention?.lastProbeAt;
        sendJson(res, 200, {
          adapters,
          newlyDiscoveredCount,
          ...(lastProbeAt ? { lastProbeAt } : {}),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/agents/register') {
        const body = await readJsonBody(req);
        if (body.kind === 'openai-compat') {
          const overview = await orchestrator.registerAgentFromUi({
            kind: 'openai-compat',
            spec: body.spec as OpenAiCompatSpec,
          });
          sendJson(res, 200, overview);
          return;
        }
        const cliBody =
          body.cli && typeof body.cli === 'object' && !Array.isArray(body.cli)
            ? (body.cli as Partial<CustomCliSpec>)
            : undefined;
        const topLevelId = typeof body.id === 'string' ? body.id.trim() : '';
        const cliBodyId = typeof cliBody?.id === 'string' ? cliBody.id.trim() : '';
        const quickId = topLevelId || cliBodyId;
        // v1.4.0：{ kind: 'cli-quick', id } 零参数一键接入内置配方 CLI
        if (body.kind === 'cli-quick') {
          const { overview } = await orchestrator.quickRegisterDetectedCli(quickId);
          sendJson(res, 200, overview);
          return;
        }
        // v1.4.0：kind='cli' 仅传 { id } 或 cli 缺省 argsTemplate / command 时自动套用内置零配置配方
        const cliInput: (Partial<CustomCliSpec> & { id: string }) | undefined = cliBody
          ? { ...cliBody, id: cliBodyId || topLevelId }
          : quickId
            ? { id: quickId }
            : undefined;
        if (!cliInput) {
          sendJson(res, 400, { error: '缺少 cli 配置或 id' });
          return;
        }
        const overview = await orchestrator.registerAgentFromUi({
          kind: 'cli',
          cli: cliInput,
          ...(typeof body.costTier === 'string'
            ? { costTier: body.costTier as CostTier }
            : {}),
          ...(typeof body.roleLabel === 'string'
            ? { roleLabel: body.roleLabel }
            : {}),
          ...(typeof body.permissionMode === 'string'
            ? { permissionMode: body.permissionMode as PermissionMode }
            : {}),
          ...(typeof body.defaultModel === 'string'
            ? { defaultModel: body.defaultModel }
            : {}),
        });
        sendJson(res, 200, overview);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/agents/remove') {
        const body = await readJsonBody(req);
        const overview = await orchestrator.removeCustomAgent(String(body.id ?? ''));
        sendJson(res, 200, overview);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/lifecycle/cleanup') {
        const body = await readJsonBody(req);
        const action = body.action;
        if (
          action !== 'slim_logs' &&
          action !== 'clean_orphans' &&
          action !== 'delete_pipeline'
        ) {
          sendJson(res, 400, {
            error: "action 只能是 'slim_logs' | 'clean_orphans' | 'delete_pipeline'",
          });
          return;
        }
        const payload = await orchestrator.runLifecycleCleanup({
          action,
          ...(typeof body.pipelineId === 'string' && body.pipelineId
            ? { pipelineId: body.pipelineId }
            : {}),
          dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : true,
        });
        const { result, overview } = payload;
        sendJson(res, 200, {
          ok: true,
          message:
            result.matched.length > 0
              ? result.dryRun
                ? `预演：可处理 ${result.matched.length} 项，预计释放 ${result.totalBytesFreed} 字节`
                : `已处理 ${result.matched.length} 项，释放 ${result.totalBytesFreed} 字节`
              : (result.skipped[0]?.reason ?? '没有需要清理的数据'),
          freedBytes: result.totalBytesFreed,
          affectedCount: result.matched.length,
          result,
          overview,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/upgrade') {
        const body = await readJsonBody(req);
        const dryRun = body.apply !== true;
        const sourceRepoDir =
          (typeof body.sourceRepoDir === 'string' && body.sourceRepoDir.trim()) ||
          readSidecarEnv('SOURCE_REPO_DIR') ||
          process.cwd();
        const pluginDir =
          typeof body.pluginDir === 'string' && body.pluginDir.trim()
            ? body.pluginDir
            : undefined;
        const result = orchestrator.upgradeFromLocalRepo({
          sourceRepoDir,
          ...(pluginDir ? { pluginDir } : {}),
          ...(typeof body.force === 'boolean' ? { force: body.force } : {}),
          dryRun,
        });
        sendJson(res, 200, {
          ...result,
          dryRun,
          applied: !dryRun,
          sourceRepoDir,
          currentVersion: orchestrator.version,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/bug-report') {
        const body = await readJsonBody(req);
        const notes =
          typeof body.notes === 'string'
            ? body.notes
            : typeof body.note === 'string'
              ? body.note
              : undefined;
        const draft = orchestrator.draftBugReport({
          ...(typeof body.pipelineId === 'string' && body.pipelineId
            ? { pipelineId: body.pipelineId }
            : {}),
          ...(typeof body.title === 'string' && body.title
            ? { title: body.title }
            : {}),
          ...(notes ? { notes } : {}),
          ...(typeof body.repoUrl === 'string' && body.repoUrl
            ? { repoUrl: body.repoUrl }
            : {}),
        });
        sendJson(res, 200, draft);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/telemetry') {
        const body = await readJsonBody(req);
        const patch: Partial<TelemetryConfig> = {};
        if (typeof body.traceEnabled === 'boolean') {
          patch.traceEnabled = body.traceEnabled;
        }
        if (typeof body.evalEnabled === 'boolean') {
          patch.evalEnabled = body.evalEnabled;
        }
        if (typeof body.crossSessionMonitorEnabled === 'boolean') {
          patch.crossSessionMonitorEnabled = body.crossSessionMonitorEnabled;
        }
        if (typeof body.supervisorEnabled === 'boolean') {
          patch.supervisorEnabled = body.supervisorEnabled;
        }
        const telemetry = orchestrator.updateTelemetryConfig(patch);
        sendJson(res, 200, { telemetry });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/external-task') {
        const body = await readJsonBody(req);
        const gateCommands = Array.isArray(body.gateCommands)
          ? body.gateCommands
              .filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item && typeof item === 'object'),
              )
              .map((item) => ({
                name: String(item.name ?? ''),
                command: String(item.command ?? ''),
              }))
          : undefined;
        const result = await orchestrator.startExternalManagerTask({
          ...(typeof body.title === 'string' && body.title.trim()
            ? { title: body.title }
            : {}),
          cwd: String(body.cwd ?? ''),
          prompt: String(body.prompt ?? ''),
          ...(typeof body.profileId === 'string' && body.profileId.trim()
            ? { profileId: body.profileId as RatioProfileId }
            : {}),
          ...(gateCommands ? { gateCommands } : {}),
          ...(typeof body.enableAutoReview === 'boolean'
            ? { enableAutoReview: body.enableAutoReview }
            : {}),
          ...(typeof body.maxRepairRounds === 'number'
            ? { maxRepairRounds: body.maxRepairRounds }
            : {}),
          ...(typeof body.maxReviewRounds === 'number'
            ? { maxReviewRounds: body.maxReviewRounds }
            : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/boss/chat') {
        const body = await readJsonBody(req);
        const result = await orchestrator.startOrChatBoss({
          ...(typeof body.pipelineId === 'string' && body.pipelineId.trim()
            ? { pipelineId: body.pipelineId.trim() }
            : {}),
          ...(typeof body.cwd === 'string' && body.cwd.trim()
            ? { cwd: body.cwd.trim() }
            : {}),
          ...(typeof body.title === 'string' && body.title.trim()
            ? { title: body.title.trim() }
            : {}),
          message: String(body.message ?? ''),
          ...(typeof body.roleId === 'string' && body.roleId.trim()
            ? { roleId: body.roleId.trim() }
            : {}),
          ...(typeof body.profileId === 'string' && body.profileId.trim()
            ? { profileId: body.profileId as RatioProfileId }
            : {}),
          ...(typeof body.conversationId === 'string' && body.conversationId.trim()
            ? { conversationId: body.conversationId.trim() }
            : {}),
          ...(typeof body.conversationTitle === 'string' && body.conversationTitle.trim()
            ? { conversationTitle: body.conversationTitle.trim() }
            : {}),
          ...(typeof body.autoDispatch === 'boolean'
            ? { autoDispatch: body.autoDispatch }
            : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/boss/dispatch') {
        const body = await readJsonBody(req);
        const gateCommands = Array.isArray(body.gateCommands)
          ? body.gateCommands
              .filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item && typeof item === 'object'),
              )
              .map((item) => ({
                name: String(item.name ?? ''),
                command: String(item.command ?? ''),
              }))
          : undefined;
        const result = orchestrator.dispatchBossLoop({
          pipelineId: String(body.pipelineId ?? ''),
          ...(typeof body.prompt === 'string' && body.prompt.trim()
            ? { prompt: body.prompt.trim() }
            : {}),
          ...(gateCommands ? { gateCommands } : {}),
          ...(typeof body.enableAutoReview === 'boolean'
            ? { enableAutoReview: body.enableAutoReview }
            : {}),
          ...(typeof body.conversationId === 'string' && body.conversationId.trim()
            ? { conversationId: body.conversationId.trim() }
            : {}),
        });
        const snapshot = await orchestrator.getSnapshot(
          result.pipelineId,
          0,
          orchestrator.store.getPipeline(result.pipelineId)?.hostConversationId,
        );
        sendJson(res, 200, { ...result, snapshot });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/global/analytics') {
        const raw = url.searchParams.get('windowDays');
        const parsed =
          raw === null || raw.trim() === '' ? 30 : Number(raw);
        const windowDays =
          Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 30;
        sendJson(res, 200, orchestrator.getAnalyticsReport(windowDays));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/global/analytics/export') {
        const body = await readJsonBody(req);
        const format: 'jsonl' | 'otlp-json' | undefined =
          body.format === 'jsonl'
            ? 'jsonl'
            : body.format === 'otlp-json'
              ? 'otlp-json'
              : undefined;
        if (!format) {
          sendJson(res, 400, {
            error: "format 只能是 'jsonl' 或 'otlp-json'",
          });
          return;
        }
        const rawWindow = body.windowDays;
        const parsedWindow =
          typeof rawWindow === 'number'
            ? rawWindow
            : typeof rawWindow === 'string' && rawWindow.trim()
              ? Number(rawWindow)
              : 30;
        const windowDays =
          Number.isFinite(parsedWindow) && parsedWindow >= 0
            ? Math.floor(parsedWindow)
            : 30;
        sendJson(res, 200, orchestrator.exportTelemetry(format, windowDays));
        return;
      }

      if (
        req.method === 'POST' &&
        pathname === '/api/global/analytics/merge-legacy'
      ) {
        const body = await readJsonBody(req);
        const dryRun = typeof body.dryRun === 'boolean' ? body.dryRun : true;
        sendJson(res, 200, orchestrator.importLegacyData(dryRun));
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      // v2.4.1：已写出响应头（如根路由已 writeHead 后异常）时不得二次写头，直接收尾防止服务崩溃
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpRequestError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof Error && err.message.includes('流水线不属于当前会话')) {
        sendJson(res, 403, { error: err.message });
        return;
      }
      // v1.1.0：人工直聊权限拒绝返回 403 与清晰中文错误
      if (
        err instanceof Error &&
        err.message.includes('当前角色已配置为禁止人工直聊')
      ) {
        sendJson(res, 403, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const listenOn = (port: number): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const bound = server.address() as AddressInfo;
        boundPort = bound.port;
        resolve(bound.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  try {
    await listenOn(preferredPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EADDRINUSE' || preferredPort <= 0) {
      orchestrator.events.off('change', onChange);
      throw err;
    }
    // 固定端口被占用：探测是否同 dataDir 的 AgentSidecar Workbench 单例在运行，命中则直接复用
    const existing = await probeExistingPinhaofanHealth(
      preferredPort,
      orchestrator.store.dataDir,
    );
    const allowReuse = opts?.reuseExisting !== false;
    if (existing && existing.sameDataDir && allowReuse) {
      orchestrator.events.off('change', onChange);
      const reusedUrl = existing.url;
      // v2.1.0：复用既有单例时回传探测时刻该实例的在线 SSE 看板客户端快照数（老版本无字段按 0）
      const reusedSseClients =
        typeof existing.sseClients === 'number' &&
        Number.isFinite(existing.sseClients) &&
        existing.sseClients >= 0
          ? Math.trunc(existing.sseClients)
          : 0;
      orchestrator.setHttpUrl(reusedUrl);
      // v2.1.0：实时查询复用单例上的在线 SSE 客户端数（800ms 超时，探测失败兜底返回 0）
      const getLiveSseClientCount = async (): Promise<number> => {
        try {
          const live = await probeExistingPinhaofanHealth(preferredPort, undefined, 800);
          if (
            live &&
            typeof live.sseClients === 'number' &&
            Number.isFinite(live.sseClients) &&
            live.sseClients >= 0
          ) {
            return Math.trunc(live.sseClients);
          }
          return 0;
        } catch {
          return 0;
        }
      };
      return {
        url: reusedUrl,
        port: preferredPort,
        token: '',
        getAuthToken: () => '',
        getActiveSseClientCount: () => reusedSseClients,
        getLiveSseClientCount,
        reused: true,
        close: async () => {},
      };
    }
    // 被其他程序或不同 dataDir 占用：优雅降级到随机端口，绝不阻塞 MCP 启动
    try {
      await listenOn(0);
    } catch (fallbackErr) {
      orchestrator.events.off('change', onChange);
      throw fallbackErr;
    }
  }

  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;
  orchestrator.setHttpUrl(url);

  return {
    url,
    port: addr.port,
    token: authToken,
    getAuthToken: () => authToken,
    getActiveSseClientCount: () => sseClients.size,
    getLiveSseClientCount: () => Promise.resolve(sseClients.size),
    async close() {
      orchestrator.events.off('change', onChange);
      for (const res of sseClients) res.end();
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 兼容别名：与 startHttpBridge 等价，返回含 token 字段与 getAuthToken() 的句柄 */
export const createHttpWorkbenchServer = startHttpBridge;
