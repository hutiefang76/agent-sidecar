import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  AgentRunRecord,
  ExternalSessionSummary,
  PipelineRecord,
  RatioBreakdown,
} from '../shared/types.js';
import type { RunStore } from './store.js';

/** 外部 AI 会话源只读插件接口（开闭原则：未来接入 Codex/Reasonix/Antigravity 历史会话只新增实现） */
export interface SessionSource {
  readonly sourceId: string;
  listRecentSessions(limit?: number): Promise<ExternalSessionSummary[]>;
  loadSessionDigest(sessionId: string): Promise<string | undefined>;
}

/** 内置会话源：读取本编排台已沉淀的全部子 Agent 会话 */
export class PinhaofanSessionSource implements SessionSource {
  readonly sourceId = 'pinhaofan';
  constructor(private readonly store: RunStore) {}

  async listRecentSessions(limit = 30): Promise<ExternalSessionSummary[]> {
    return this.store
      .listAgents()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((a) => ({
        source: this.sourceId,
        sessionId: a.sessionId ?? a.id,
        title: `[${a.roleLabel}] ${a.userPrompt.slice(0, 60)}`,
        cwd: a.cwd,
        updatedAt: a.updatedAt,
        model: `${a.model} (${a.adapter})`,
        preview: a.summary ?? a.error ?? a.status,
      }));
  }

  async loadSessionDigest(sessionId: string): Promise<string | undefined> {
    const agent = this.store
      .listAgents()
      .find((a) => a.id === sessionId || a.sessionId === sessionId);
    if (!agent) return undefined;
    const events = this.store
      .listEvents(agent.pipelineId, 0, 200)
      .filter((e) => e.agentId === agent.id);
    return synthesizeAgentDigest(agent, events);
  }
}

/* ---------------------------------- 外部只读文件会话源 ---------------------------------- */

interface SessionFileCandidate {
  filePath: string;
  mtimeMs: number;
  size: number;
}

interface SessionAnalysis {
  sessionId?: string;
  cwd?: string;
  title?: string;
  model?: string;
  firstUserText?: string;
  lastAssistantText?: string;
  lastAnyText?: string;
  messageCount: number;
}

interface ParsedSessionLine {
  sessionId?: string;
  cwd?: string;
  title?: string;
  model?: string;
  role?: 'user' | 'assistant';
  text?: string;
}

/** 递归收集指定扩展名的会话文件；目录不存在或不可读时安全忽略，并限制深度与文件数避免阻塞事件循环 */
function collectSessionFiles(
  roots: string[],
  extensions: string[],
  maxDepth = 5,
  maxFiles = 500,
): SessionFileCandidate[] {
  const allowed = new Set(extensions.map((e) => e.toLowerCase()));
  const files: SessionFileCandidate[] = [];
  const visitedDirs = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = roots.map((dir) => ({ dir, depth: 0 }));
  while (stack.length > 0 && files.length < maxFiles) {
    const current = stack.pop();
    if (!current) continue;
    const { dir, depth } = current;
    let realDir = '';
    try {
      if (!fs.existsSync(dir)) continue;
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (!realDir || visitedDirs.has(realDir)) continue;
    visitedDirs.add(realDir);

    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile() || !allowed.has(path.extname(entry.name).toLowerCase())) continue;
      try {
        const stat = fs.statSync(full);
        files.push({ filePath: full, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // 忽略不可读文件
      }
    }
  }
  return files;
}

const SESSION_FILE_CACHE_TTL_MS = 10_000;
const SESSION_FILE_INDEX_MAX = 500;

/** 写入会话文件索引并限制最大容量（超出时淘汰最旧条目） */
function setIndexEntry(index: Map<string, string>, key: string, value: string): void {
  if (index.has(key)) index.delete(key);
  index.set(key, value);
  while (index.size > SESSION_FILE_INDEX_MAX) {
    const oldest = index.keys().next().value;
    if (oldest === undefined) break;
    index.delete(oldest);
  }
}

/** 仅读取文件头部和尾部片段，避免外部会话超大时拖垮列表接口 */
function readFileHeadTail(
  filePath: string,
  headBytes = 64 * 1024,
  tailBytes = 64 * 1024,
): { head: string; tail: string } {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const headLen = Math.min(size, headBytes);
    const headBuf = Buffer.alloc(headLen);
    if (headLen > 0) fs.readSync(fd, headBuf, 0, headLen, 0);
    if (size <= headBytes + tailBytes) {
      return { head: headBuf.toString('utf8'), tail: '' };
    }
    const tailLen = Math.min(size, tailBytes);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, size - tailLen);
    return { head: headBuf.toString('utf8'), tail: tailBuf.toString('utf8') };
  } finally {
    fs.closeSync(fd);
  }
}

/** 读取用于摘要压缩的文本：小文件全量，超大文件采样头尾避免内存峰值 */
function readFileForDigest(filePath: string, maxTotalBytes = 2 * 1024 * 1024): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    // 用 fstat 读取同一 fd 的大小，消除 statSync + openSync 之间的 TOCTOU 竞争
    const stat = fs.fstatSync(fd);
    if (stat.size <= maxTotalBytes) {
      return fs.readFileSync(fd, 'utf8');
    }
    const headLen = Math.min(stat.size, 512 * 1024);
    const tailLen = Math.min(stat.size - headLen, maxTotalBytes - headLen);
    const headBuf = Buffer.alloc(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
    return `${headBuf.toString('utf8')}\n${tailBuf.toString('utf8')}`;
  } finally {
    fs.closeSync(fd);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function mapRole(role: unknown): 'user' | 'assistant' | undefined {
  if (typeof role !== 'string') return undefined;
  const r = role.toLowerCase();
  if (r === 'user' || r === 'human') return 'user';
  if (r === 'assistant' || r === 'agent' || r === 'ai' || r === 'model') return 'assistant';
  return undefined;
}

function contentToText(content: unknown): string | undefined {
  if (typeof content === 'string') return nonEmptyString(content);
  const rec = asRecord(content);
  if (rec) {
    return (
      nonEmptyString(rec.text) ??
      contentToText(rec.content) ??
      nonEmptyString(rec.message)
    );
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      const t = nonEmptyString(item);
      if (t) parts.push(t);
      continue;
    }
    const itemRec = asRecord(item);
    if (!itemRec) continue;
    const t = contentToText(itemRec.content) ?? contentToText(itemRec.text) ?? contentToText(itemRec.parts);
    if (t) parts.push(t);
  }
  const joined = parts.join('\n').trim();
  return joined || undefined;
}

/** 解析单行 Codex / Reasonix 会话记录（兼容 rollout、event_msg、chat messages 等形态） */
function parseSessionLine(line: string): ParsedSessionLine {
  const trimmed = line.trim();
  if (!trimmed) return {};
  let obj: Record<string, unknown>;
  try {
    const rec = asRecord(JSON.parse(trimmed) as unknown);
    if (!rec) return {};
    obj = rec;
  } catch {
    return {};
  }

  const payload = asRecord(obj.payload);
  const message = asRecord(obj.message) ?? asRecord(payload?.message);
  const type = (nonEmptyString(obj.type) ?? '').toLowerCase();
  const kind = (nonEmptyString(obj.kind) ?? '').toLowerCase();
  const payloadType = (nonEmptyString(payload?.type) ?? '').toLowerCase();

  const out: ParsedSessionLine = {};
  const sessionId =
    nonEmptyString(obj.thread_id) ??
    nonEmptyString(obj.session_id) ??
    nonEmptyString(obj.sessionId) ??
    nonEmptyString(payload?.thread_id) ??
    nonEmptyString(payload?.session_id) ??
    nonEmptyString(payload?.sessionId);
  if (sessionId) out.sessionId = sessionId;

  const cwd =
    nonEmptyString(obj.cwd) ??
    nonEmptyString(payload?.cwd) ??
    nonEmptyString(obj.working_directory) ??
    nonEmptyString(payload?.working_directory);
  if (cwd) out.cwd = cwd;

  const title = nonEmptyString(obj.title) ?? nonEmptyString(payload?.title);
  if (title) out.title = title;

  const model =
    nonEmptyString(obj.model) ??
    nonEmptyString(payload?.model) ??
    nonEmptyString(payload?.model_name) ??
    nonEmptyString(obj.model_name);
  if (model) out.model = model;

  let role: 'user' | 'assistant' | undefined;
  let text: string | undefined;

  if (type === 'response_item' && payload) {
    if (payloadType === 'message') {
      role = mapRole(payload.role);
      text = contentToText(payload.content);
    }
  } else if (type === 'event_msg' && payload) {
    if (payloadType === 'agent_message') {
      role = 'assistant';
      text = nonEmptyString(payload.message) ?? nonEmptyString(payload.text) ?? contentToText(payload.content);
    } else if (payloadType === 'user_message') {
      role = 'user';
      text = nonEmptyString(payload.message) ?? contentToText(payload.content);
    }
  } else if (type.startsWith('item.')) {
    // 兼容 codex exec --json 的 item.completed / item.started 事件
    const item = asRecord(obj.item);
    const itemType = (nonEmptyString(item?.type) ?? '').toLowerCase();
    if (item && itemType === 'agent_message') {
      role = 'assistant';
      text = nonEmptyString(item.text) ?? contentToText(item.content);
    } else if (item && itemType === 'user_message') {
      role = 'user';
      text = nonEmptyString(item.text) ?? contentToText(item.content);
    }
  }

  if (!text && message) {
    role = role ?? mapRole(message.role);
    text = contentToText(message.content) ?? nonEmptyString(message.text);
  }
  if (!text && (nonEmptyString(obj.role) || obj.content !== undefined)) {
    role = role ?? mapRole(obj.role);
    text = contentToText(obj.content) ?? nonEmptyString(obj.text);
  }
  if (
    !text &&
    (kind === 'message' ||
      kind === 'result' ||
      kind === 'assistant' ||
      kind === 'user' ||
      kind === 'assistant_msg' ||
      kind === 'human_msg')
  ) {
    role = role ?? (kind === 'user' || kind === 'human_msg' ? 'user' : 'assistant');
    text = contentToText(obj.content) ?? nonEmptyString(obj.text) ?? nonEmptyString(obj.result);
  }
  if (!text && (type === 'assistant' || type === 'user')) {
    role = role ?? type;
    text = contentToText(obj.content) ?? nonEmptyString(obj.text);
  }
  if (!text && type === 'message') {
    role = role ?? mapRole(obj.role);
    text = nonEmptyString(obj.text) ?? contentToText(obj.content) ?? nonEmptyString(payload?.text);
  }
  if (!text && type !== 'session_meta' && type !== 'session' && kind !== 'session') {
    const generic =
      nonEmptyString(obj.text) ??
      contentToText(obj.content) ??
      nonEmptyString(obj.message) ??
      nonEmptyString(payload?.text) ??
      contentToText(payload?.content) ??
      nonEmptyString(payload?.message);
    if (generic) {
      role = role ?? mapRole(obj.role) ?? mapRole(payload?.role);
      text = generic;
    }
  }

  if (text) {
    out.role = role ?? 'assistant';
    out.text = text;
  }
  return out;
}

function recordParsedLine(analysis: SessionAnalysis, parsed: ParsedSessionLine): void {
  if (parsed.sessionId && !analysis.sessionId) analysis.sessionId = parsed.sessionId;
  if (parsed.cwd && !analysis.cwd) analysis.cwd = parsed.cwd;
  if (parsed.title && !analysis.title) analysis.title = parsed.title;
  if (parsed.model && !analysis.model) analysis.model = parsed.model;
  if (!parsed.text) return;
  const text = parsed.text.replace(/\s+/g, ' ').trim();
  if (!text) return;
  analysis.messageCount += 1;
  analysis.lastAnyText = text;
  if (parsed.role === 'user') {
    if (!analysis.firstUserText) analysis.firstUserText = text;
  } else {
    analysis.lastAssistantText = text;
  }
}

function analyzeSessionLines(lines: string[], analysis: SessionAnalysis): void {
  for (const line of lines) {
    recordParsedLine(analysis, parseSessionLine(line));
  }
}

function extractMessageFromItem(item: unknown): { role?: 'user' | 'assistant'; text: string } | undefined {
  if (typeof item === 'string') {
    const t = nonEmptyString(item);
    return t ? { text: t } : undefined;
  }
  const rec = asRecord(item);
  if (!rec) return undefined;

  const kind = (nonEmptyString(rec.kind) ?? nonEmptyString(rec.type) ?? '').toLowerCase();
  const skipKinds = new Set([
    'tool_use',
    'tool_call',
    'tool_result',
    'thinking',
    'reasoning',
    'usage',
    'turn_status',
    'turn_started',
    'turn_phase',
    'stream_attempt',
  ]);
  if (skipKinds.has(kind)) return undefined;

  const nested = asRecord(rec.message);
  let role =
    mapRole(rec.role) ??
    mapRole(rec.sender) ??
    mapRole(rec.author) ??
    mapRole(nested?.role) ??
    mapRole(rec.type);
  if (!role) {
    if (kind === 'user' || kind === 'human' || kind === 'human_msg' || kind === 'user_message') {
      role = 'user';
    } else if (
      kind === 'assistant' ||
      kind === 'agent' ||
      kind === 'assistant_msg' ||
      kind === 'message' ||
      kind === 'result'
    ) {
      role = 'assistant';
    }
  }

  const candidates: unknown[] = [
    rec.content,
    rec.parts,
    rec.text,
    rec.delta,
    rec.result,
    nested?.content,
    nested?.text,
  ];
  let text: string | undefined;
  for (const candidate of candidates) {
    text = contentToText(candidate);
    if (text) break;
  }
  if (!text) return undefined;
  return { role, text: text.replace(/\s+/g, ' ').trim() };
}

/** 解析 Reasonix 会话文件（支持整份 JSON 会话对象/消息数组，也兼容 JSONL 多行） */
function analyzeReasonixContent(raw: string): SessionAnalysis {
  const analysis: SessionAnalysis = { messageCount: 0 };
  let whole: unknown = undefined;
  let wholeParsed = false;
  try {
    whole = JSON.parse(raw) as unknown;
    wholeParsed = true;
  } catch {
    wholeParsed = false;
  }

  if (wholeParsed) {
    if (Array.isArray(whole)) {
      for (const item of whole) {
        const msg = extractMessageFromItem(item);
        if (!msg) continue;
        recordParsedLine(analysis, { role: msg.role, text: msg.text });
      }
      return analysis;
    }
    const rec = asRecord(whole);
    if (rec) {
      const payload = asRecord(rec.payload);
      const messageLists = [rec.messages, rec.history, rec.events, rec.items, rec.turns].filter(
        (v): v is unknown[] => Array.isArray(v),
      );
      const hasMessageList = messageLists.length > 0;
      const meta = {
        sessionId:
          nonEmptyString(rec.sessionId) ??
          nonEmptyString(rec.session_id) ??
          nonEmptyString(rec.thread_id) ??
          nonEmptyString(payload?.sessionId) ??
          (hasMessageList || rec.role === undefined
            ? nonEmptyString(rec.id) ?? nonEmptyString(payload?.id)
            : undefined),
        cwd: nonEmptyString(rec.cwd) ?? nonEmptyString(payload?.cwd),
        title: nonEmptyString(rec.title) ?? nonEmptyString(payload?.title),
        model: nonEmptyString(rec.model) ?? nonEmptyString(payload?.model),
      };
      recordParsedLine(analysis, meta);
      if (hasMessageList) {
        for (const list of messageLists) {
          for (const item of list) {
            const msg = extractMessageFromItem(item);
            if (!msg) continue;
            recordParsedLine(analysis, { role: msg.role, text: msg.text });
          }
        }
      } else {
        const msg = extractMessageFromItem(rec);
        if (msg) recordParsedLine(analysis, { role: msg.role, text: msg.text });
      }
      return analysis;
    }
  }

  analyzeSessionLines(raw.split(/\r?\n/), analysis);
  return analysis;
}

function clipText(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`;
}

function fileStem(filePath: string): string {
  const base = path.basename(filePath);
  const ext = path.extname(base);
  return ext ? base.slice(0, base.length - ext.length) : base;
}

function toExternalSummary(
  source: string,
  sessionId: string,
  mtimeMs: number,
  analysis: SessionAnalysis,
): ExternalSessionSummary {
  const titleSource =
    analysis.title ?? analysis.firstUserText ?? analysis.lastAnyText ?? sessionId;
  const previewSource =
    analysis.lastAssistantText ?? analysis.lastAnyText ?? titleSource;
  return {
    source,
    sessionId,
    title: clipText(titleSource, 80),
    cwd: analysis.cwd,
    updatedAt: new Date(mtimeMs).toISOString(),
    model: analysis.model,
    preview: clipText(previewSource, 200),
  };
}

/** 将外部会话分析结果压缩为 <= 600 字摘要 */
function buildSessionDigest(
  kindLabel: string,
  sessionId: string,
  mtimeMs: number,
  analysis: SessionAnalysis,
): string {
  const title = clipText(
    analysis.title ?? analysis.firstUserText ?? analysis.lastAnyText ?? sessionId,
    80,
  );
  const lines: string[] = [`### ${kindLabel} 会话摘要：${title}`];
  const metaParts = [`Session：${sessionId}`];
  if (analysis.model) metaParts.push(`模型：${analysis.model}`);
  lines.push(`- ${metaParts.join(' | ')}`);
  if (analysis.cwd) lines.push(`- 工作目录：${analysis.cwd}`);
  lines.push(`- 最后更新：${new Date(mtimeMs).toISOString()}`);
  lines.push(`- 消息数：${analysis.messageCount}`);
  if (analysis.firstUserText) {
    lines.push(`- 用户请求：${clipText(analysis.firstUserText, 160)}`);
  }
  if (analysis.lastAssistantText) {
    lines.push(`- 最近回复：${clipText(analysis.lastAssistantText, 260)}`);
  }
  const digest = lines.join('\n');
  return digest.length > 600 ? `${digest.slice(0, 599)}…` : digest;
}

/** 外部会话源：只读扫描本机 Codex 会话记录（~/.codex/sessions/**\/*.jsonl） */
export class CodexSessionSource implements SessionSource {
  readonly sourceId = 'codex';
  private readonly sessionsRoot: string;
  private readonly fileIndex = new Map<string, string>();
  private cachedFiles: SessionFileCandidate[] | null = null;
  private cacheExpiresAt = 0;

  constructor(sessionsRoot?: string) {
    const envRoot = process.env.CODEX_HOME
      ? path.join(process.env.CODEX_HOME, 'sessions')
      : undefined;
    this.sessionsRoot =
      sessionsRoot ?? envRoot ?? path.join(os.homedir(), '.codex', 'sessions');
  }

  /** 目录扫描结果 10 秒 TTL 缓存，避免未命中时反复全量扫描磁盘 */
  private getSessionFiles(): SessionFileCandidate[] {
    const now = Date.now();
    if (this.cachedFiles && now < this.cacheExpiresAt) return this.cachedFiles;
    const files = collectSessionFiles([this.sessionsRoot], ['.jsonl']).sort(
      (a, b) => b.mtimeMs - a.mtimeMs,
    );
    this.cachedFiles = files;
    this.cacheExpiresAt = now + SESSION_FILE_CACHE_TTL_MS;
    return files;
  }

  async listRecentSessions(limit = 30): Promise<ExternalSessionSummary[]> {
    if (limit <= 0) return [];
    const files = this.getSessionFiles().slice(0, limit);
    const out: ExternalSessionSummary[] = [];
    for (const file of files) {
      try {
        const analysis = this.analyzeFile(file.filePath, 'summary');
        const sessionId = analysis.sessionId ?? fileStem(file.filePath);
        analysis.sessionId = sessionId;
        setIndexEntry(this.fileIndex, sessionId, file.filePath);
        out.push(toExternalSummary(this.sourceId, sessionId, file.mtimeMs, analysis));
      } catch {
        // 单个损坏文件不影响其余会话
      }
    }
    return out;
  }

  async loadSessionDigest(sessionId: string): Promise<string | undefined> {
    const file = this.findFile(sessionId);
    if (!file) return undefined;
    try {
      const analysis = this.analyzeFile(file.filePath, 'digest');
      const resolvedId = analysis.sessionId ?? sessionId;
      return buildSessionDigest('Codex', resolvedId, file.mtimeMs, analysis);
    } catch {
      return undefined;
    }
  }

  private findFile(sessionId: string): SessionFileCandidate | undefined {
    const cached = this.fileIndex.get(sessionId);
    if (cached && fs.existsSync(cached)) {
      try {
        const stat = fs.statSync(cached);
        return { filePath: cached, mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        // 缓存失效则重新扫描
      }
    }
    const files = this.getSessionFiles();
    for (const file of files) {
      if (fileStem(file.filePath) === sessionId) {
        setIndexEntry(this.fileIndex, sessionId, file.filePath);
        return file;
      }
    }
    for (const file of files) {
      try {
        const analysis = this.analyzeFile(file.filePath, 'summary');
        const id = analysis.sessionId ?? fileStem(file.filePath);
        setIndexEntry(this.fileIndex, id, file.filePath);
        if (id === sessionId) return file;
      } catch {
        // 忽略不可读文件
      }
    }
    return undefined;
  }

  private analyzeFile(filePath: string, mode: 'summary' | 'digest'): SessionAnalysis {
    const analysis: SessionAnalysis = { messageCount: 0 };
    if (mode === 'digest') {
      analyzeSessionLines(readFileForDigest(filePath).split(/\r?\n/), analysis);
      return analysis;
    }
    const { head, tail } = readFileHeadTail(filePath);
    analyzeSessionLines(head.split(/\r?\n/), analysis);
    if (tail) analyzeSessionLines(tail.split(/\r?\n/), analysis);
    return analysis;
  }
}

/** 外部会话源：只读扫描本机 Reasonix 会话记录（.reasonix / AppData Roaming） */
export class ReasonixSessionSource implements SessionSource {
  readonly sourceId = 'reasonix';
  private readonly sessionsRoots: string[];
  private readonly fileIndex = new Map<string, string>();
  private cachedFiles: SessionFileCandidate[] | null = null;
  private cacheExpiresAt = 0;

  constructor(sessionsRoots?: string[]) {
    this.sessionsRoots = sessionsRoots ?? [
      path.join(os.homedir(), '.reasonix', 'sessions'),
      path.join(os.homedir(), 'AppData', 'Roaming', 'reasonix', 'sessions'),
    ];
  }

  /** 目录扫描结果 10 秒 TTL 缓存，避免未命中时反复全量扫描磁盘 */
  private getSessionFiles(): SessionFileCandidate[] {
    const now = Date.now();
    if (this.cachedFiles && now < this.cacheExpiresAt) return this.cachedFiles;
    const files = collectSessionFiles(this.sessionsRoots, ['.json', '.jsonl']).sort(
      (a, b) => b.mtimeMs - a.mtimeMs,
    );
    this.cachedFiles = files;
    this.cacheExpiresAt = now + SESSION_FILE_CACHE_TTL_MS;
    return files;
  }

  async listRecentSessions(limit = 30): Promise<ExternalSessionSummary[]> {
    if (limit <= 0) return [];
    const files = this.getSessionFiles().slice(0, limit);
    const out: ExternalSessionSummary[] = [];
    for (const file of files) {
      try {
        const analysis = this.analyzeFile(file.filePath, 'summary');
        const sessionId = analysis.sessionId ?? fileStem(file.filePath);
        analysis.sessionId = sessionId;
        setIndexEntry(this.fileIndex, sessionId, file.filePath);
        out.push(toExternalSummary(this.sourceId, sessionId, file.mtimeMs, analysis));
      } catch {
        // 单个损坏文件不影响其余会话
      }
    }
    return out;
  }

  async loadSessionDigest(sessionId: string): Promise<string | undefined> {
    const file = this.findFile(sessionId);
    if (!file) return undefined;
    try {
      const analysis = this.analyzeFile(file.filePath, 'digest');
      const resolvedId = analysis.sessionId ?? sessionId;
      return buildSessionDigest('Reasonix', resolvedId, file.mtimeMs, analysis);
    } catch {
      return undefined;
    }
  }

  private findFile(sessionId: string): SessionFileCandidate | undefined {
    const cached = this.fileIndex.get(sessionId);
    if (cached && fs.existsSync(cached)) {
      try {
        const stat = fs.statSync(cached);
        return { filePath: cached, mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        // 缓存失效则重新扫描
      }
    }
    const files = this.getSessionFiles();
    for (const file of files) {
      if (fileStem(file.filePath) === sessionId) {
        setIndexEntry(this.fileIndex, sessionId, file.filePath);
        return file;
      }
    }
    for (const file of files) {
      try {
        const analysis = this.analyzeFile(file.filePath, 'summary');
        const id = analysis.sessionId ?? fileStem(file.filePath);
        setIndexEntry(this.fileIndex, id, file.filePath);
        if (id === sessionId) return file;
      } catch {
        // 忽略不可读文件
      }
    }
    return undefined;
  }

  private analyzeFile(filePath: string, mode: 'summary' | 'digest'): SessionAnalysis {
    if (mode === 'digest') {
      return analyzeReasonixContent(readFileForDigest(filePath));
    }
    // 整份 .json 会话对象：<= 2MB 直接整文件读取解析，避免 >128KB 时被切块逐行解析导致字段全丢
    if (!/\.jsonl$/i.test(filePath)) {
      try {
        if (fs.statSync(filePath).size <= 2 * 1024 * 1024) {
          return analyzeReasonixContent(fs.readFileSync(filePath, 'utf8'));
        }
      } catch {
        // 读取失败则回退头尾采样
      }
    }
    const { head, tail } = readFileHeadTail(filePath);
    if (!tail) {
      return analyzeReasonixContent(head);
    }
    const analysis: SessionAnalysis = { messageCount: 0 };
    analyzeSessionLines(head.split(/\r?\n/), analysis);
    analyzeSessionLines(tail.split(/\r?\n/), analysis);
    return analysis;
  }
}

/** 解析单行 Antigravity transcript.jsonl 记录（兼容 USER_INPUT / PLANNER_RESPONSE 与常见 role/content 形态） */
function parseAntigravityTranscriptLine(line: string): ParsedSessionLine {
  const trimmed = line.trim();
  if (!trimmed) return {};
  let obj: Record<string, unknown>;
  try {
    const rec = asRecord(JSON.parse(trimmed) as unknown);
    if (!rec) return {};
    obj = rec;
  } catch {
    return {};
  }

  const payload = asRecord(obj.payload) ?? asRecord(obj.data);
  const nestedMessage = asRecord(obj.message) ?? asRecord(payload?.message);

  const out: ParsedSessionLine = {};
  const sessionId =
    nonEmptyString(obj.session_id) ??
    nonEmptyString(obj.sessionId) ??
    nonEmptyString(obj.conversation_id) ??
    nonEmptyString(obj.conversationId) ??
    nonEmptyString(payload?.session_id) ??
    nonEmptyString(payload?.sessionId);
  if (sessionId) out.sessionId = sessionId;

  const cwd =
    nonEmptyString(obj.cwd) ??
    nonEmptyString(obj.workspace) ??
    nonEmptyString(payload?.cwd) ??
    nonEmptyString(payload?.workspace);
  if (cwd) out.cwd = cwd;

  const title = nonEmptyString(obj.title) ?? nonEmptyString(payload?.title);
  if (title) out.title = title;

  const model =
    nonEmptyString(obj.model) ??
    nonEmptyString(obj.model_name) ??
    nonEmptyString(obj.modelName) ??
    nonEmptyString(payload?.model) ??
    nonEmptyString(payload?.model_name);
  if (model) out.model = model;

  const typeHint = [
    nonEmptyString(obj.type),
    nonEmptyString(obj.kind),
    nonEmptyString(obj.role),
    nonEmptyString(payload?.type),
    nonEmptyString(payload?.role),
  ]
    .filter((v): v is string => Boolean(v))
    .join(' ')
    .toLowerCase();

  // 跳过工具调用/思考/用量等噪声行，避免污染摘要
  if (
    /(tool_use|tool_call|tool_result|function_call|function_response|thinking|reasoning|usage|metadata)/.test(
      typeHint,
    )
  ) {
    return out;
  }

  let role: 'user' | 'assistant' | undefined;
  if (/(user_input|user_message|human|\buser\b|\bprompt\b)/.test(typeHint)) {
    role = 'user';
  } else if (/(planner_response|assistant|agent|model|gemini|response)/.test(typeHint)) {
    role = 'assistant';
  } else {
    role =
      mapRole(obj.role) ??
      mapRole(payload?.role) ??
      mapRole(nestedMessage?.role);
  }

  const candidates: unknown[] = [
    obj.text,
    obj.content,
    obj.parts,
    obj.message,
    payload?.text,
    payload?.content,
    payload?.parts,
    payload?.message,
    nestedMessage?.text,
    nestedMessage?.content,
  ];
  let text: string | undefined;
  for (const candidate of candidates) {
    const t = contentToText(candidate);
    if (t) {
      text = t;
      break;
    }
  }

  if (text) {
    out.role = role ?? 'assistant';
    out.text = text;
  }
  return out;
}

interface AntigravitySessionCandidate {
  convId: string;
  filePath: string;
  mtimeMs: number;
}

const ANTIGRAVITY_MAX_SESSION_DIRS = 200;

/** 校验会话目录名，防止路径穿越（拒绝路径分隔符与 ..） */
function isSafeConversationId(sessionId: string): boolean {
  if (!sessionId.trim()) return false;
  if (sessionId === '.' || sessionId === '..') return false;
  if (sessionId.includes('..')) return false;
  return !/[\\/]/.test(sessionId);
}

/** 外部会话源：只读扫描本机 Antigravity 对话记录（<brainRoot>/<convId>/.system_generated/logs/transcript.jsonl） */
export class AntigravitySessionSource implements SessionSource {
  readonly sourceId = 'antigravity';
  private readonly brainRoot: string;
  private cachedSessions: AntigravitySessionCandidate[] | null = null;
  private cacheExpiresAt = 0;

  constructor(brainRoot?: string) {
    this.brainRoot =
      brainRoot ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  }

  /** 会话目录扫描结果 10 秒 TTL 缓存，最多扫描 200 个会话目录，避免超大历史目录拖慢列表接口 */
  private getSessionCandidates(): AntigravitySessionCandidate[] {
    const now = Date.now();
    if (this.cachedSessions && now < this.cacheExpiresAt) return this.cachedSessions;

    const candidates: AntigravitySessionCandidate[] = [];
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      if (!fs.existsSync(this.brainRoot)) {
        this.cachedSessions = [];
        this.cacheExpiresAt = now + SESSION_FILE_CACHE_TTL_MS;
        return this.cachedSessions;
      }
      entries = fs.readdirSync(this.brainRoot, { withFileTypes: true });
    } catch {
      this.cachedSessions = [];
      this.cacheExpiresAt = now + SESSION_FILE_CACHE_TTL_MS;
      return this.cachedSessions;
    }

    const sessionDirs = entries
      .filter((entry) => entry.isDirectory() && isSafeConversationId(entry.name))
      .slice(0, ANTIGRAVITY_MAX_SESSION_DIRS);

    for (const entry of sessionDirs) {
      const convId = entry.name;
      const filePath = this.transcriptPath(convId);
      if (!filePath) continue;
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size <= 0) continue;
        candidates.push({ convId, filePath, mtimeMs: stat.mtimeMs });
      } catch {
        // 该会话没有 transcript 或不可读，忽略
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.cachedSessions = candidates;
    this.cacheExpiresAt = now + SESSION_FILE_CACHE_TTL_MS;
    return candidates;
  }

  private transcriptPath(convId: string): string | undefined {
    if (!isSafeConversationId(convId)) return undefined;
    return path.join(
      this.brainRoot,
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
  }

  async listRecentSessions(limit = 30): Promise<ExternalSessionSummary[]> {
    if (limit <= 0) return [];
    const candidates = this.getSessionCandidates().slice(0, limit);
    const out: ExternalSessionSummary[] = [];
    for (const candidate of candidates) {
      try {
        const analysis = this.analyzeFile(candidate.filePath, 'summary');
        out.push(
          toExternalSummary(this.sourceId, candidate.convId, candidate.mtimeMs, analysis),
        );
      } catch {
        // 单个损坏文件不影响其余会话
      }
    }
    return out;
  }

  async loadSessionDigest(sessionId: string): Promise<string | undefined> {
    if (!isSafeConversationId(sessionId)) return undefined;
    const candidate = this.findCandidate(sessionId);
    if (!candidate) return undefined;
    try {
      const analysis = this.analyzeFile(candidate.filePath, 'digest');
      return buildSessionDigest('Antigravity', sessionId, candidate.mtimeMs, analysis);
    } catch {
      return undefined;
    }
  }

  private findCandidate(sessionId: string): AntigravitySessionCandidate | undefined {
    const cached = this.getSessionCandidates().find((c) => c.convId === sessionId);
    const filePath = cached?.filePath ?? this.transcriptPath(sessionId);
    if (!filePath) return undefined;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return undefined;
      return { convId: sessionId, filePath, mtimeMs: stat.mtimeMs };
    } catch {
      return undefined;
    }
  }

  private analyzeFile(filePath: string, mode: 'summary' | 'digest'): SessionAnalysis {
    const analysis: SessionAnalysis = { messageCount: 0 };
    const lines: string[] = [];
    if (mode === 'digest') {
      lines.push(...readFileForDigest(filePath).split(/\r?\n/));
    } else {
      const { head, tail } = readFileHeadTail(filePath);
      lines.push(...head.split(/\r?\n/));
      if (tail) lines.push(...tail.split(/\r?\n/));
    }
    for (const line of lines) {
      recordParsedLine(analysis, parseAntigravityTranscriptLine(line));
    }
    return analysis;
  }
}

export class SessionHub {
  private readonly sources = new Map<string, SessionSource>();

  register(source: SessionSource): void {
    this.sources.set(source.sourceId, source);
  }

  async listAll(limit = 30): Promise<ExternalSessionSummary[]> {
    const all: ExternalSessionSummary[] = [];
    for (const src of this.sources.values()) {
      try {
        all.push(...(await src.listRecentSessions(limit)));
      } catch {
        // 单个外部源读取失败不影响其他源
      }
    }
    return all
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  async getDigest(sourceId: string, sessionId: string): Promise<string | undefined> {
    const src = this.sources.get(sourceId);
    if (!src) return undefined;
    return src.loadSessionDigest(sessionId);
  }
}

/** 将单个子 Agent 的海量事件流压缩为 < 400 Token 的主会话交接简报 */
export function synthesizeAgentDigest(
  agent: AgentRunRecord,
  events: AgentEvent[],
): string {
  const touchedFiles = Array.from(
    new Set(events.map((e) => e.filePath).filter((f): f is string => Boolean(f))),
  ).slice(0, 20);
  const errors = events
    .filter((e) => e.kind === 'error')
    .slice(-3)
    .map((e) => (e.text ?? e.title ?? '').slice(0, 240));
  const lastMsgs = events
    .filter((e) => e.kind === 'assistant_msg')
    .slice(-2)
    .map((e) => (e.text ?? '').slice(0, 500));

  const lines = [
    `### 子 Agent 摘要：${agent.roleLabel} (${agent.id})`,
    `- 状态：${agent.status} | 阶段：${agent.phase} | 模型：${agent.model} (${agent.adapter})`,
    `- 消耗：steps=${agent.metrics.steps}, in=${agent.metrics.inputTokens}, out=${agent.metrics.outputTokens}`,
  ];
  if (agent.sessionId) lines.push(`- Session ID：${agent.sessionId}`);
  if (touchedFiles.length > 0) {
    lines.push(`- 涉及文件(${touchedFiles.length})：${touchedFiles.join(', ')}`);
  }
  if (agent.summary) {
    lines.push(`- 结论摘要：${agent.summary.slice(0, 700)}`);
  } else if (lastMsgs.length > 0) {
    lines.push(`- 最近输出：${lastMsgs.join(' / ')}`);
  }
  if (errors.length > 0) {
    lines.push(`- 报错记录：${errors.join(' | ')}`);
  }
  return lines.join('\n');
}

/** 生成整条流水线的高压缩简报（专供主 AI `pipeline_digest` 使用，严控 Token） */
export function synthesizePipelineDigest(params: {
  pipeline: PipelineRecord;
  agents: AgentRunRecord[];
  ratio: RatioBreakdown;
}): string {
  const { pipeline, agents, ratio } = params;
  const lines = [
    `## AgentSidecar 流水线简报：${pipeline.title} (${pipeline.id})`,
    `- 目录：${pipeline.cwd} | 档位：${pipeline.profileId} | 状态：${pipeline.status}`,
    `- 实时比例：${Math.round(ratio.actualStrongRatio * 100)}%（目标比例 ${Math.round(ratio.targetStrongRatio * 100)}%${ratio.overBudget ? '，已偏高' : ''}）| 总 Token：${ratio.totalTokens}`,
    `- 子 Agent 列表（共 ${agents.length} 个）：`,
  ];

  for (const a of agents) {
    const tail = a.error
      ? `报错: ${a.error.slice(0, 120)}`
      : a.summary
        ? a.summary.slice(0, 140)
        : `steps=${a.metrics.steps}`;
    lines.push(
      `  - [${a.status}] ${a.id} | ${a.phase}/${a.roleLabel} (${a.model}) -> ${tail}`,
    );
  }

  if (pipeline.gates.length > 0) {
    lines.push(`- 最近门禁：`);
    for (const g of pipeline.gates.slice(-5)) {
      lines.push(
        `  - ${g.passed ? 'PASS' : 'FAIL'} ${g.name} (exit=${g.exitCode}, ${Math.round(g.durationMs / 1000)}s)`,
      );
    }
  }

  const waitingHost = agents.filter((a) => a.status === 'waiting_host');
  if (waitingHost.length > 0) {
    lines.push(
      `- 待宿主主 AI 托管执行：${waitingHost.map((a) => `${a.id}(${a.model})`).join(', ')}`,
    );
  }

  return lines.join('\n');
}
