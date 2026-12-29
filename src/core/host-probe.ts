import fs from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultBrainRoot,
  estimateTokensFromBytes,
  isSafeConversationId,
} from './supervisor.js';
import type { HostTokenSource } from '../shared/types.js';

/**
 * 跨宿主主会话计量探针（开闭原则）：
 * 新增宿主（Antigravity / Codex / 其他）只需实现 HostUsageProbe 并注册到 HostProbeRegistry，
 * 核心编排器与监督器无需感知具体宿主目录结构。
 */

/** 单次主会话探针采样结果（只读，绝不包含任何密钥或会话正文） */
export interface HostUsageSample {
  bytes: number;
  estimatedTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  /** 真实总 Token（优先 total_tokens，否则 inputTokens + outputTokens；Antigravity 为全会话估算） */
  totalTokens?: number;
  cachedTokens?: number;
  cacheHitRate?: number;
  /** 主会话计量来源口径 */
  sourceKind: HostTokenSource;
  sourcePath?: string;
}

/** 探针采样选项：Codex 在缺少 conversationId 时按 cwd + 时间窗回退匹配 rollout 文件 */
export interface HostProbeMeasureOptions {
  cwd?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  /** 固化的宿主会话源文件路径（Codex rollout）：位于 sessionsRoot 内且存在时直接读取，不再全盘扫描 */
  preferredSourcePath?: string;
}

export interface HostUsageProbe {
  readonly hostKind: string;
  measure(
    conversationId?: string,
    opts?: HostProbeMeasureOptions,
  ): HostUsageSample | undefined;
}

/** 严格单段安全会话 ID：拒绝空值、路径遍历、绝对路径与 Windows 非法文件名字符 */
function sanitizeConversationId(conversationId?: string): string | undefined {
  if (typeof conversationId !== 'string') return undefined;
  const trimmed = conversationId.trim();
  if (!trimmed) return undefined;
  if (!isSafeConversationId(trimmed)) return undefined;
  if (/[\\/:*?"<>|\u0000]/.test(trimmed)) return undefined;
  return trimmed;
}

/** 默认 Codex 会话根目录：优先 CODEX_HOME/sessions，其次 ~/.codex/sessions（跨平台，不硬编码本机路径） */
function defaultCodexSessionsRoot(): string {
  const codexHome = process.env.CODEX_HOME?.trim();
  const candidates: string[] = [];
  if (codexHome) candidates.push(path.join(codexHome, 'sessions'));
  candidates.push(path.join(os.homedir(), '.codex', 'sessions'));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // 尝试下一个候选目录
    }
  }
  return candidates[0];
}

const MAX_CODEX_SCAN_DEPTH = 6;
const MAX_CODEX_SCAN_FILES = 4000;
const MAX_HEAD_BYTES = 32 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_CONTENT_CANDIDATES = 60;
/** Codex rollout 目录扫描内存缓存 TTL（毫秒），防止高频轮询反复递归扫描 */
const COLLECT_JSONL_CACHE_TTL_MS = 2000;
const collectJsonlCache = new Map<
  string,
  { at: number; files: string[] }
>();

function safeStat(filePath: string): Stats | undefined {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function readHeadText(filePath: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const read = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/** 递归收集 .jsonl 会话文件（限制深度与总量，跳过符号链接防止环路；按根目录 2000ms TTL 内存缓存） */
function collectJsonlFiles(root: string): string[] {
  const cacheKey = normalizeHostPath(root) ?? root;
  const now = Date.now();
  const cached = collectJsonlCache.get(cacheKey);
  if (cached && now - cached.at < COLLECT_JSONL_CACHE_TTL_MS) {
    return cached.files;
  }
  const out: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0 && out.length < MAX_CODEX_SCAN_FILES) {
    const current = stack.pop();
    if (!current) break;
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= MAX_CODEX_SCAN_FILES) break;
      const full = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (current.depth < MAX_CODEX_SCAN_DEPTH) {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }
  collectJsonlCache.set(cacheKey, { at: now, files: out });
  return out;
}

interface CodexTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

const USAGE_CONTAINER_KEYS = [
  'total_token_usage',
  'last_token_usage',
  'token_usage',
  'usage',
  'info',
  'payload',
  'data',
  'metrics',
];

/** 从一个 JSON 对象树中递归提取 token 用量（优先 total_token_usage / last_token_usage 等容器） */
function extractTokenUsage(value: unknown): CodexTokenUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i--) {
      const found = extractTokenUsage(value[i]);
      if (found) return found;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const inputRaw = obj.input_tokens ?? obj.inputTokens;
  if (
    typeof inputRaw === 'number' &&
    Number.isFinite(inputRaw) &&
    inputRaw >= 0
  ) {
    const cachedRaw =
      obj.cached_input_tokens ??
      obj.cachedInputTokens ??
      obj.cache_read_input_tokens ??
      obj.cached_tokens ??
      obj.cachedTokens ??
      0;
    const cachedValid =
      typeof cachedRaw === 'number' &&
      Number.isFinite(cachedRaw) &&
      cachedRaw >= 0
        ? cachedRaw
        : 0;
    const outputRaw = obj.output_tokens ?? obj.outputTokens ?? 0;
    const outputValid =
      typeof outputRaw === 'number' &&
      Number.isFinite(outputRaw) &&
      outputRaw >= 0
        ? outputRaw
        : 0;
    // Codex 的 reasoning_output_tokens 通常已包含在 output_tokens 中，绝不重复相加
    const totalRaw = obj.total_tokens ?? obj.totalTokens;
    const totalValid =
      typeof totalRaw === 'number' &&
      Number.isFinite(totalRaw) &&
      totalRaw > 0
        ? totalRaw
        : 0;
    const inputTokens = Math.round(inputRaw);
    const outputTokens = Math.round(outputValid);
    return {
      inputTokens,
      outputTokens,
      cachedTokens: Math.round(cachedValid),
      totalTokens: totalValid > 0 ? Math.round(totalValid) : inputTokens + outputTokens,
    };
  }
  for (const key of USAGE_CONTAINER_KEYS) {
    if (key in obj) {
      const found = extractTokenUsage(obj[key]);
      if (found) return found;
    }
  }
  for (const [key, val] of Object.entries(obj)) {
    if (USAGE_CONTAINER_KEYS.includes(key)) continue;
    const found = extractTokenUsage(val);
    if (found) return found;
  }
  return undefined;
}

/** 从 Codex JSONL 会话文件末尾解析最后一次 token_count / usage 记录 */
function parseCodexUsageFromTail(filePath: string): CodexTokenUsage | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return undefined;
    const start = Math.max(0, stat.size - MAX_TAIL_BYTES);
    const length = stat.size - start;
    const buf = Buffer.alloc(length);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, length, start);
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        const usage = extractTokenUsage(parsed);
        if (usage) return usage;
      } catch {
        // 跳过截断的半行或异常行
      }
    }
  } catch {
    // 读取失败时安静降级为仅字节测量
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
  return undefined;
}

/** 剥离 Windows 长路径前缀（\\?\ 与 \\?\UNC\） */
function stripWindowsLongPathPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${value.slice(8)}`;
  }
  if (value.startsWith('\\\\?\\')) {
    return value.slice(4);
  }
  return value;
}

/**
 * 规范化宿主路径用于比较：
 * 优先 fs.realpathSync.native 消解 junction / 符号链接别名（失败回退 path.resolve），
 * 剥离 \\?\ 前缀、统一斜杠、去尾分隔符（保留根盘符），Windows 忽略大小写。
 */
function normalizeHostPath(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let resolved = stripWindowsLongPathPrefix(trimmed);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    try {
      resolved = path.resolve(resolved);
    } catch {
      // 保留原始剥离前缀后的路径
    }
  }
  let value = stripWindowsLongPathPrefix(resolved).replace(/\\/g, '/');
  while (value.length > 1 && value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value.toLowerCase();
}

/** 从 JSON 对象树中提取 cwd 字段（优先 payload.cwd / 顶层 cwd） */
function extractCwdField(value: unknown, depth = 0): string | undefined {
  if (!value || typeof value !== 'object' || depth > 4) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractCwdField(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.cwd === 'string' && obj.cwd.trim()) return obj.cwd.trim();
  for (const key of ['payload', 'session_meta', 'meta', 'data', 'info']) {
    if (key in obj) {
      const found = extractCwdField(obj[key], depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

/** 从 rollout 文件头部提取 session_meta 的 cwd（JSON 解析优先，正则兜底） */
function extractSessionMetaCwd(headText: string): string | undefined {
  if (!headText) return undefined;
  const firstLine = headText.split(/\r?\n/, 1)[0]?.trim();
  if (firstLine && firstLine.startsWith('{')) {
    try {
      const parsed = JSON.parse(firstLine) as unknown;
      const cwd = extractCwdField(parsed);
      if (cwd) return cwd;
    } catch {
      // 第一行可能被截断或损坏，继续正则兜底
    }
  }
  const match = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(headText);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

/** Codex 按 cwd 回退匹配时的时间窗缓冲（10 分钟） */
const CWD_TIME_WINDOW_MS = 10 * 60 * 1000;
/** 未提供 createdAtMs 时，按 cwd 回退匹配仅接受最近 60 分钟内有更新的 rollout 文件 */
const CWD_RECENT_WINDOW_MS = 60 * 60 * 1000;

/**
 * Antigravity 宿主探针：
 * 只读测量 ~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl 字节数。
 */
export class AntigravityHostProbe implements HostUsageProbe {
  readonly hostKind = 'antigravity';
  private readonly brainRoot: string;

  constructor(opts: { brainRoot?: string } = {}) {
    this.brainRoot = opts.brainRoot?.trim() || defaultBrainRoot();
  }

  measure(conversationId?: string): HostUsageSample | undefined {
    const id = sanitizeConversationId(conversationId);
    if (!id) return undefined;
    const transcriptPath = path.join(
      this.brainRoot,
      id,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    const stat = safeStat(transcriptPath);
    if (!stat) return undefined;
    const estimatedTokens = estimateTokensFromBytes(stat.size);
    return {
      bytes: stat.size,
      estimatedTokens,
      totalTokens: estimatedTokens,
      sourceKind: 'antigravity_transcript',
      sourcePath: transcriptPath,
    };
  }
}

/**
 * Codex 宿主探针：
 * 只读扫描 CODEX_HOME/sessions（默认 ~/.codex/sessions）查找对应会话 .jsonl，
 * 测量字节数并从 JSONL 末尾解析最后一次 token_count / usage（含 input_tokens / cached_input_tokens）。
 * 绝不输出任何会话正文或密钥内容。
 */
export class CodexHostProbe implements HostUsageProbe {
  readonly hostKind = 'codex';
  private readonly sessionsRoot: string;

  constructor(opts: { sessionsRoot?: string } = {}) {
    this.sessionsRoot = opts.sessionsRoot?.trim() || defaultCodexSessionsRoot();
  }

  /** 校验固化路径是否严格位于 sessionsRoot 内（realpath 解析别名，防路径穿越与符号链接越界） */
  private isPathWithinSessionsRoot(candidate: string): boolean {
    const rootNorm = normalizeHostPath(this.sessionsRoot);
    const fileNorm = normalizeHostPath(candidate);
    if (!rootNorm || !fileNorm) return false;
    if (fileNorm === rootNorm) return false;
    const prefix = rootNorm.endsWith('/') ? rootNorm : `${rootNorm}/`;
    return fileNorm.startsWith(prefix);
  }

  /**
   * 只读测量 Codex 会话文件：
   * 1) 传入 preferredSourcePath 且位于 sessionsRoot 内、文件存在时直接读取，不再全盘扫描；
   * 2) 优先按 conversationId 匹配文件名（或最近文件头部包含会话 ID）；
   * 3) conversationId 为空或未命中时，按 opts.cwd + 时间窗回退匹配 rollout 文件的 session_meta.cwd，
   *    绝不把时间窗外的历史老会话误绑给新流水线，并读取真实 total_token_usage（input/output/cached/total）。
   */
  measure(
    conversationId?: string,
    opts?: HostProbeMeasureOptions,
  ): HostUsageSample | undefined {
    const rawId = typeof conversationId === 'string' ? conversationId.trim() : '';
    let id: string | undefined;
    if (rawId) {
      id = sanitizeConversationId(rawId);
      // 非法会话 ID（含路径遍历等）直接拒绝，绝不借 cwd 回退绕过校验
      if (!id) return undefined;
    }
    const cwdHint = normalizeHostPath(opts?.cwd);
    let matched:
      | { file: string; stat: Stats }
      | undefined;

    // 0) 已固化的 rollout 路径优先直读：位于 sessionsRoot 内且文件存在时跳过全盘扫描
    const rawPreferred = opts?.preferredSourcePath;
    const preferredSourcePath =
      typeof rawPreferred === 'string' ? rawPreferred.trim() : '';
    if (preferredSourcePath) {
      const preferredStat = safeStat(preferredSourcePath);
      if (
        preferredStat &&
        this.isPathWithinSessionsRoot(preferredSourcePath)
      ) {
        matched = { file: preferredSourcePath, stat: preferredStat };
      }
    }

    if (!matched && !id && !cwdHint) return undefined;
    if (!matched) {
      try {
        if (!fs.existsSync(this.sessionsRoot)) return undefined;
        const files = collectJsonlFiles(this.sessionsRoot);
        if (files.length === 0) return undefined;
        const candidates: Array<{ file: string; stat: Stats }> = [];
        for (const file of files) {
          const stat = safeStat(file);
          if (stat) candidates.push({ file, stat });
        }
        candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

        if (id) {
          // 1) 文件名包含会话 ID（或与会话 ID 同名）优先，取最近修改的文件
          const byName = candidates.filter((item) => {
            const base = path.basename(item.file, '.jsonl');
            return base === id || base.includes(id);
          });
          if (byName.length > 0) {
            const preferred =
              cwdHint && byName.length > 1
                ? byName.find((item) => {
                    const cwd = extractSessionMetaCwd(
                      readHeadText(item.file, MAX_HEAD_BYTES),
                    );
                    return normalizeHostPath(cwd) === cwdHint;
                  })
                : undefined;
            matched = preferred ?? byName[0];
          } else {
            // 2) 回退读取最近会话文件头部，匹配包含 session_meta.id / conversationId 的 JSONL
            for (const item of candidates.slice(0, MAX_CONTENT_CANDIDATES)) {
              if (readHeadText(item.file, MAX_HEAD_BYTES).includes(id)) {
                matched = item;
                break;
              }
            }
          }
        }

        // 3) 关键补齐：按 cwd + 时间窗回退匹配 rollout 文件（覆盖 Codex CLI 无 conversationId 场景）
        //    严禁回退到时间窗外的任意旧文件，避免把历史老会话误绑给新建流水线
        if (!matched && cwdHint) {
          const cwdMatches: Array<{ file: string; stat: Stats }> = [];
          for (const item of candidates.slice(0, MAX_CONTENT_CANDIDATES)) {
            const cwd = extractSessionMetaCwd(readHeadText(item.file, MAX_HEAD_BYTES));
            if (cwd && normalizeHostPath(cwd) === cwdHint) {
              cwdMatches.push(item);
            }
          }
          if (cwdMatches.length > 0) {
            const createdAtMs = opts?.createdAtMs;
            const threshold =
              typeof createdAtMs === 'number' && Number.isFinite(createdAtMs)
                ? createdAtMs - CWD_TIME_WINDOW_MS
                : Date.now() - CWD_RECENT_WINDOW_MS;
            matched = cwdMatches.find((item) => item.stat.mtimeMs >= threshold);
          }
        }
      } catch {
        return undefined;
      }
    }
    if (!matched) return undefined;

    const bytes = matched.stat.size;
    const sample: HostUsageSample = {
      bytes,
      estimatedTokens: estimateTokensFromBytes(bytes),
      sourceKind: 'codex_rollout',
      sourcePath: matched.file,
    };
    const usage = parseCodexUsageFromTail(matched.file);
    if (usage) {
      sample.inputTokens = usage.inputTokens;
      sample.outputTokens = usage.outputTokens;
      sample.cachedTokens = usage.cachedTokens;
      sample.totalTokens = usage.totalTokens;
      if (usage.inputTokens > 0) {
        sample.cacheHitRate = Number(
          (usage.cachedTokens / usage.inputTokens).toFixed(4),
        );
      }
    }
    return sample;
  }
}

/* ------------------ v1.1.0 外部宿主会话标题与真实模型动态读取 ------------------ */

/** 标题/模型探测只读文件头部上限（64KB），避免读取完整超大日志 */
const MAX_TITLE_HEAD_BYTES = 64 * 1024;
/** 会话标题解析内存缓存 TTL（30 秒），避免快照高频轮询反复读盘 */
const HOST_TITLE_CACHE_TTL_MS = 30_000;
/** 从会话标题提取的最大字数 */
const MAX_CONVERSATION_TITLE_LEN = 48;

const hostTitleCache = new Map<string, { at: number; title: string | undefined }>();
const codexModelCache = new Map<string, { at: number; model: string | undefined }>();

/** 明显占位标题（不是真实会话标题） */
const PLACEHOLDER_TITLE_SET = new Set([
  '未命名',
  '未命名会话',
  '未命名任务',
  '新会话',
  '新对话',
  'untitled',
  'untitled session',
  'codex-session',
  'antigravity-session',
  'unknown',
  'session',
  'conversation',
]);

function nonEmptyHostString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function hostRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** 判断字符串是否纯 UUID（如 550e8400-e29b-41d4-a716-446655440000） */
export function isUuidLike(text?: string): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i.test(
    trimmed,
  );
}

/** 是否明显占位标题（未命名 / codex-session 等） */
export function isPlaceholderConversationTitle(title?: string): boolean {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim().toLowerCase();
  if (!trimmed) return true;
  return PLACEHOLDER_TITLE_SET.has(trimmed);
}

/** 将任意消息 content 形态（字符串 / 块数组 / 嵌套对象）转为纯文本 */
function contentToPlainText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim());
        continue;
      }
      const rec = hostRecord(item);
      if (!rec) continue;
      const text = nonEmptyHostString(rec.text) ?? nonEmptyHostString(rec.content);
      if (text) parts.push(text);
    }
    const joined = parts.join('\n').trim();
    return joined || undefined;
  }
  const rec = hostRecord(value);
  if (!rec) return undefined;
  const direct = nonEmptyHostString(rec.text) ?? nonEmptyHostString(rec.content);
  if (direct) return direct;
  return contentToPlainText(rec.content);
}

/**
 * 清洗会话标题候选文本：
 * - 优先提取 <USER_REQUEST> 块内正文；
 * - 剥离 <user_instructions> / <environment_context> 等模板块及 # AGENTS.md 等模板头；
 * - 去除多余空白与 Markdown 标题/代码围栏，取首句并截断至 48 字。
 */
function cleanConversationTitle(
  raw: string,
  maxLen = MAX_CONVERSATION_TITLE_LEN,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let text = raw;
  const userRequestMatch = /<\s*USER_REQUEST\s*>([\s\S]*?)<\s*\/\s*USER_REQUEST\s*>/i.exec(text);
  if (userRequestMatch) {
    text = userRequestMatch[1];
  } else {
    // 无 USER_REQUEST 块且明显是 AGENTS.md / 指令模板包裹文本：视为无效候选
    if (
      /<\s*user_instructions\b/i.test(text) ||
      /(^|\n)\s*#\s*AGENTS\.md\b/i.test(text) ||
      /AGENTS\.md\s+instructions/i.test(text)
    ) {
      return undefined;
    }
  }
  // 去除整块模板标签（连同其内容）
  text = text.replace(
    /<\s*(user_instructions|environment_context|instructions|system|developer|context)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi,
    '\n',
  );
  // 去除剩余标签本身（保留 USER_REQUEST 等标签内部正文）
  text = text.replace(/<\s*\/?\s*[A-Za-z_][\w-]*(?:\s[^>]*)?>/g, '\n');
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  let chosen = '';
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^```/.test(line)) continue;
    if (/^\/?(AGENTS\.md|CLAUDE\.md)\b/i.test(line)) continue;
    chosen = line;
    break;
  }
  if (!chosen) return undefined;
  const firstSentence = chosen.split(/[。！？!?；;]/)[0]?.trim() || chosen;
  const title =
    firstSentence.length > maxLen
      ? firstSentence.slice(0, maxLen)
      : firstSentence;
  return title.trim() || undefined;
}

function extractCodexUserTextFromRecord(
  obj: Record<string, unknown>,
  type: string,
  payload: Record<string, unknown> | undefined,
): string | undefined {
  const payloadType = String(payload?.type ?? '').toLowerCase();
  if (type === 'event_msg' && payloadType === 'user_message') {
    return (
      nonEmptyHostString(payload?.message) ??
      contentToPlainText(payload?.content)
    );
  }
  if (type === 'response_item' && payloadType === 'message') {
    const role = String(payload?.role ?? '').toLowerCase();
    if (role === 'user') return contentToPlainText(payload?.content);
    return undefined;
  }
  if (type === 'user' || type === 'user_message') {
    return (
      nonEmptyHostString(obj.text) ??
      contentToPlainText(obj.content) ??
      contentToPlainText(obj.message)
    );
  }
  const msg = hostRecord(obj.message);
  if (msg && String(msg.role ?? '').toLowerCase() === 'user') {
    return nonEmptyHostString(msg.text) ?? contentToPlainText(msg.content);
  }
  if (String(obj.role ?? '').toLowerCase() === 'user') {
    return nonEmptyHostString(obj.text) ?? contentToPlainText(obj.content);
  }
  return undefined;
}

export interface CodexSessionMeta {
  id?: string;
  cwd?: string;
  model?: string;
  title?: string;
}

/**
 * 解析 Codex rollout 文件头部：提取首行 session_meta 的 id / cwd / model / title，
 * 并继续扫描后续行找第一条用户消息提取简洁标题（剥离模板头与多余空白，最长 48 字）。
 */
export function extractCodexSessionMeta(headText: string): CodexSessionMeta {
  const result: CodexSessionMeta = {};
  if (typeof headText !== 'string' || !headText.trim()) return result;
  const lines = headText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload =
      hostRecord(obj.payload) ??
      hostRecord(obj.session_meta) ??
      hostRecord(obj.data);
    const type = String(obj.type ?? obj.kind ?? '').toLowerCase();

    const meta = payload ?? obj;
    if (!result.id) {
      const id =
        nonEmptyHostString(meta.id) ??
        nonEmptyHostString(obj.session_id) ??
        nonEmptyHostString(obj.sessionId) ??
        nonEmptyHostString(obj.thread_id);
      if (id) result.id = id;
    }
    if (!result.cwd) {
      const cwd =
        nonEmptyHostString(meta.cwd) ??
        nonEmptyHostString(obj.cwd) ??
        extractCwdField(obj);
      if (cwd) result.cwd = cwd;
    }
    if (!result.model) {
      const model =
        nonEmptyHostString(meta.model) ??
        nonEmptyHostString(meta.model_name) ??
        nonEmptyHostString(obj.model);
      if (model) result.model = model;
    }
    if (!result.title) {
      const explicitTitle =
        nonEmptyHostString(meta.title) ?? nonEmptyHostString(obj.title);
      if (explicitTitle) {
        const cleaned = cleanConversationTitle(explicitTitle);
        if (cleaned) result.title = cleaned;
      }
    }
    if (result.title) continue;
    const userText = extractCodexUserTextFromRecord(obj, type, payload);
    if (userText) {
      const cleaned = cleanConversationTitle(userText);
      if (cleaned) result.title = cleaned;
    }
  }
  return result;
}

/** 在 Codex sessions 根目录内查找对应会话的 rollout 文件（按会话 ID 优先，其次 cwd） */
function findCodexRolloutFile(
  conversationId: string | undefined,
  cwd: string | undefined,
  root: string,
): { file: string; head?: string } | undefined {
  try {
    if (!fs.existsSync(root)) return undefined;
    const files = collectJsonlFiles(root);
    if (files.length === 0) return undefined;
    const candidates: Array<{ file: string; stat: Stats }> = [];
    for (const file of files) {
      const stat = safeStat(file);
      if (stat) candidates.push({ file, stat });
    }
    candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

    const safeId = sanitizeConversationId(conversationId);
    if (safeId) {
      // 1) 文件名包含会话 ID 优先
      for (const item of candidates) {
        const base = path.basename(item.file, '.jsonl');
        if (base === safeId || base.includes(safeId)) {
          const head = readHeadText(item.file, MAX_TITLE_HEAD_BYTES);
          if (!head) continue;
          const metaId = extractCodexSessionMeta(head).id;
          if (metaId && metaId !== safeId) continue;
          return { file: item.file, head };
        }
      }
      // 2) 回退扫描最近文件头部是否包含会话 ID
      for (const item of candidates.slice(0, MAX_CONTENT_CANDIDATES)) {
        const head = readHeadText(item.file, MAX_TITLE_HEAD_BYTES);
        if (head && head.includes(safeId)) return { file: item.file, head };
      }
      return undefined;
    }

    const cwdNorm = normalizeHostPath(cwd);
    if (!cwdNorm) return undefined;
    for (const item of candidates.slice(0, MAX_CONTENT_CANDIDATES)) {
      const head = readHeadText(item.file, MAX_TITLE_HEAD_BYTES);
      if (!head) continue;
      const metaCwd = extractSessionMetaCwd(head);
      if (metaCwd && normalizeHostPath(metaCwd) === cwdNorm) {
        return { file: item.file, head };
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 汇总 Codex 会话候选根目录（sessions / archived_sessions，含 CODEX_HOME 与 ~/.codex） */
function collectCodexSessionRoots(opts: {
  codexSessionsRoot?: string;
  codexHome?: string;
} = {}): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir?: string) => {
    const trimmed = typeof dir === 'string' ? dir.trim() : '';
    if (!trimmed) return;
    let key: string;
    try {
      key = normalizeHostPath(trimmed) ?? path.resolve(trimmed);
    } catch {
      key = path.resolve(trimmed);
    }
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(trimmed);
  };

  const explicitRoot = opts.codexSessionsRoot?.trim();
  if (explicitRoot) {
    add(explicitRoot);
    // 同目录兄弟 archived_sessions 也一并探测
    add(path.join(path.dirname(explicitRoot), 'archived_sessions'));
  }

  const homes: string[] = [];
  const explicitHome = opts.codexHome?.trim();
  if (explicitHome) {
    homes.push(explicitHome);
  } else if (!explicitRoot) {
    const envHome = process.env.CODEX_HOME?.trim();
    if (envHome) homes.push(envHome);
    homes.push(path.join(os.homedir(), '.codex'));
  }
  for (const home of homes) {
    add(path.join(home, 'sessions'));
    add(path.join(home, 'archived_sessions'));
  }
  return roots;
}

/**
 * Codex 会话存在性检测（只读、保守）：
 * - 存在的会话（sessions/YYYY/MM/DD/rollout-*.jsonl 或 archived_sessions，按文件名 / session_meta 匹配 ID）→ 'active'；
 * - 无法确定宿主目录、目录不存在或超大目录可能截断扫描时 → 'unknown'，绝不误报 'missing'（宿主已删）。
 */
export function resolveCodexConversationState(
  conversationId: string | undefined,
  opts: { codexSessionsRoot?: string; codexHome?: string } = {},
): 'active' | 'missing' | 'unknown' {
  const id = sanitizeConversationId(conversationId);
  if (!id) return 'unknown';
  const roots = collectCodexSessionRoots(opts);
  const existingRoots: string[] = [];
  for (const root of roots) {
    try {
      if (fs.statSync(root).isDirectory()) existingRoots.push(root);
    } catch {
      // 目录不存在时跳过
    }
  }
  if (existingRoots.length === 0) return 'unknown';
  const idLower = id.toLowerCase();
  for (const root of existingRoots) {
    let files: string[] = [];
    try {
      files = collectJsonlFiles(root);
    } catch {
      files = [];
    }
    // Codex rollout 文件名默认携带会话 ID（rollout-YYYY-MM-DDThh-mm-ss-<uuid>.jsonl）
    for (const file of files) {
      if (path.basename(file).toLowerCase().includes(idLower)) return 'active';
    }
    if (files.length >= MAX_CODEX_SCAN_FILES) {
      continue;
    }
    // 文件名未命中时，抽查最近文件头部 session_meta.id（限制读取上限，避免全量正文扫描）
    const candidates: Array<{ file: string; mtimeMs: number }> = [];
    for (const file of files) {
      const stat = safeStat(file);
      if (stat) candidates.push({ file, mtimeMs: stat.mtimeMs });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of candidates.slice(0, MAX_CONTENT_CANDIDATES)) {
      const head = readHeadText(item.file, MAX_HEAD_BYTES);
      if (head && head.toLowerCase().includes(idLower)) return 'active';
    }
  }
  // 保守策略：Codex 会话目录可能通过 junction / 别名挂载或被扫描上限截断，
  // 未命中时统一返回 unknown（绝不让活跃会话被误标「宿主已删」）。
  return 'unknown';
}

/** 从 Antigravity transcript 单行记录中提取用户消息正文 */
function extractAntigravityUserText(
  obj: Record<string, unknown>,
): string | undefined {
  const payload = hostRecord(obj.payload) ?? hostRecord(obj.data);
  const message =
    hostRecord(obj.message) ?? hostRecord(payload?.message);
  const typeHint = [
    obj.type,
    obj.kind,
    obj.role,
    payload?.type,
    payload?.role,
    message?.role,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
    .toLowerCase();
  if (!/(user_input|user_message|human|\buser\b|\bprompt\b)/.test(typeHint)) {
    return undefined;
  }
  if (/(tool_use|tool_call|tool_result|thinking|reasoning)/.test(typeHint)) {
    return undefined;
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
    message?.text,
    message?.content,
  ];
  for (const candidate of candidates) {
    const text = contentToPlainText(candidate);
    if (text) return text;
  }
  return undefined;
}

/** 从 Antigravity brain 目录 transcript.jsonl 头部提取首条用户消息标题 */
function resolveAntigravityConversationTitle(
  conversationId: string | undefined,
  brainRoot: string,
): string | undefined {
  const id = sanitizeConversationId(conversationId);
  if (!id) return undefined;
  const transcriptPath = path.join(
    brainRoot,
    id,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!safeStat(transcriptPath)) return undefined;
  const head = readHeadText(transcriptPath, MAX_TITLE_HEAD_BYTES);
  if (!head.trim()) return undefined;
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const text = extractAntigravityUserText(obj);
    if (!text) continue;
    const cleaned = cleanConversationTitle(text);
    if (cleaned) return cleaned;
  }
  return undefined;
}

/* ------------------ v1.5.1 Antigravity 官方 ConversationService 真实对话标题（只读缓存） ------------------ */

/** Antigravity 语言服务器地址环境变量（仅允许 localhost / 127.0.0.1 环回地址） */
const ANTIGRAVITY_LS_ADDRESS_ENV = 'ANTIGRAVITY_LS_ADDRESS';
const ANTIGRAVITY_CSRF_TOKEN_ENV = 'ANTIGRAVITY_CSRF_TOKEN';
/** 官方会话标题列表刷新 TTL（60 秒节流，绝不造成性能压力） */
const ANTIGRAVITY_TITLE_REFRESH_TTL_MS = 60_000;
/** 官方列表请求超时（1500ms）与最大缓存条目（512 条 LRU） */
const ANTIGRAVITY_TITLE_FETCH_TIMEOUT_MS = 1500;
const ANTIGRAVITY_TITLE_CACHE_MAX_ENTRIES = 512;

/** Antigravity 会话缓存条目（标题 / 运行态 / 最近更新时间） */
export interface AntigravityConversationMeta {
  id: string;
  title?: string;
  /** 运行态，如 RUN_STATE_RUNNING */
  runState?: string;
  /** 最近更新时间（毫秒时间戳） */
  updateTime?: number;
}

const antigravityConversationCache = new Map<string, AntigravityConversationMeta>();
let antigravityTitleCacheAt = 0;
let antigravityTitleRefreshInFlight: Promise<number> | undefined;

/** 严格校验 lsAddress 为安全环回地址（localhost:<port> 或 127.0.0.1:<port>），防止 SSRF */
export function isSafeAntigravityLoopbackAddress(address?: string): boolean {
  if (typeof address !== 'string') return false;
  const match = /^(localhost|127\.0\.0\.1):(\d{1,5})$/i.exec(address.trim());
  if (!match) return false;
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function trimAntigravityConversationCache(): void {
  while (antigravityConversationCache.size > ANTIGRAVITY_TITLE_CACHE_MAX_ENTRIES) {
    const oldest = antigravityConversationCache.keys().next().value;
    if (oldest === undefined) break;
    antigravityConversationCache.delete(oldest);
  }
}

/** 写入 / 合并官方会话元数据（LRU 更新；缺省字段不覆盖旧值） */
function upsertAntigravityConversationMeta(meta: AntigravityConversationMeta): void {
  const id = typeof meta.id === 'string' ? meta.id.trim() : '';
  if (!id) return;
  const existing = antigravityConversationCache.get(id);
  const title = nonEmptyHostString(meta.title) ?? existing?.title;
  const runState = nonEmptyHostString(meta.runState) ?? existing?.runState;
  const updateTime =
    typeof meta.updateTime === 'number' && Number.isFinite(meta.updateTime)
      ? meta.updateTime
      : existing?.updateTime;
  if (!title && !runState && updateTime === undefined) return;
  const next: AntigravityConversationMeta = { id };
  if (title) next.title = title;
  if (runState) next.runState = runState;
  if (updateTime !== undefined) next.updateTime = updateTime;
  if (antigravityConversationCache.has(id)) {
    antigravityConversationCache.delete(id);
  }
  antigravityConversationCache.set(id, next);
  trimAntigravityConversationCache();
}

/** O(1) 同步查询官方缓存中的会话元数据（命中时刷新 LRU 次序，返回只读副本） */
export function getAntigravityConversationMeta(
  conversationId?: string,
): AntigravityConversationMeta | undefined {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id) return undefined;
  const meta = antigravityConversationCache.get(id);
  if (!meta) return undefined;
  antigravityConversationCache.delete(id);
  antigravityConversationCache.set(id, meta);
  return { ...meta };
}

/** 同步列出当前缓存的 Antigravity 官方会话元数据（只读副本，LRU 顺序） */
export function listCachedAntigravityConversations(): AntigravityConversationMeta[] {
  return Array.from(antigravityConversationCache.values()).map((meta) => ({
    ...meta,
  }));
}

/** O(1) 同步查询官方缓存中的真实对话标题（命中时刷新 LRU 次序） */
export function lookupAntigravityConversationTitle(
  conversationId?: string,
): string | undefined {
  const meta = getAntigravityConversationMeta(conversationId);
  return meta?.title;
}

/** 判断 Antigravity 官方缓存中的会话是否处于运行态（RUN_STATE_RUNNING 等） */
export function isAntigravityConversationRunning(
  conversationId?: string,
): boolean {
  const meta = getAntigravityConversationMeta(conversationId);
  const raw = meta?.runState?.trim().toUpperCase();
  if (!raw) return false;
  if (
    raw.includes('NOT_RUNNING') ||
    raw.includes('IDLE') ||
    raw.includes('STOPPED') ||
    raw.includes('COMPLETED') ||
    raw.includes('FINISHED') ||
    raw.includes('PAUSED')
  ) {
    return false;
  }
  return raw === 'RUNNING' || /(?:^|_)RUNNING$/.test(raw);
}

/** 解析 Antigravity 官方 updateTime（支持毫秒/秒数字、ISO 字符串与 protobuf {seconds,nanos}） */
function parseAntigravityUpdateTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return undefined;
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  const rec = hostRecord(value);
  if (rec) {
    const secondsRaw = rec.seconds ?? rec.second;
    const seconds =
      typeof secondsRaw === 'number'
        ? secondsRaw
        : typeof secondsRaw === 'string'
          ? Number(secondsRaw)
          : Number.NaN;
    if (Number.isFinite(seconds)) {
      const nanosRaw = rec.nanos;
      const nanos =
        typeof nanosRaw === 'number' && Number.isFinite(nanosRaw) ? nanosRaw : 0;
      return Math.round(seconds * 1000 + nanos / 1e6);
    }
  }
  return undefined;
}

/** 从 Connect RPC 响应体中提取会话元数据（id / 标题 / runState / updateTime 毫秒时间戳） */
function extractAntigravityConversationMetas(
  payload: unknown,
): AntigravityConversationMeta[] {
  const root = hostRecord(payload);
  const conversations = root ? root.conversations : undefined;
  const items = root ? root.items : undefined;
  const listRaw: unknown[] = Array.isArray(payload)
    ? (payload as unknown[])
    : Array.isArray(conversations)
      ? (conversations as unknown[])
      : Array.isArray(items)
        ? (items as unknown[])
        : [];
  const entries: AntigravityConversationMeta[] = [];
  for (const item of listRaw) {
    const wrapped = hostRecord(item);
    const conv = hostRecord(wrapped?.conversation) ?? wrapped;
    if (!conv) continue;
    const id =
      nonEmptyHostString(conv.id) ??
      nonEmptyHostString(conv.conversationId) ??
      nonEmptyHostString(wrapped?.id);
    if (!id) continue;
    const annotations =
      hostRecord(conv.annotations) ?? hostRecord(wrapped?.annotations);
    const state = hostRecord(conv.state) ?? hostRecord(wrapped?.state);
    const title =
      nonEmptyHostString(annotations?.title) ??
      nonEmptyHostString(state?.summary) ??
      nonEmptyHostString(wrapped?.title);
    const runState =
      nonEmptyHostString(conv.runState) ??
      nonEmptyHostString(conv.run_state) ??
      nonEmptyHostString(state?.runState) ??
      nonEmptyHostString(state?.run_state) ??
      nonEmptyHostString(wrapped?.runState) ??
      nonEmptyHostString(wrapped?.run_state);
    const updateTime = parseAntigravityUpdateTime(
      conv.updateTime ??
        conv.update_time ??
        conv.updatedAt ??
        conv.lastActiveTime ??
        state?.updateTime ??
        state?.update_time ??
        state?.updatedAt ??
        state?.lastActiveTime ??
        wrapped?.updateTime ??
        wrapped?.update_time ??
        wrapped?.updatedAt,
    );
    const meta: AntigravityConversationMeta = { id };
    if (title) meta.title = title;
    if (runState) meta.runState = runState;
    if (updateTime !== undefined) meta.updateTime = updateTime;
    entries.push(meta);
  }
  return entries;
}

export interface RefreshAntigravityConversationTitlesOptions {
  force?: boolean;
  fetchImpl?: typeof fetch;
  lsAddress?: string;
  csrfToken?: string;
}

/**
 * 只读刷新 Antigravity 官方 ConversationService 对话标题列表：
 * - 需要 ANTIGRAVITY_LS_ADDRESS（严格环回校验）与 ANTIGRAVITY_CSRF_TOKEN；
 * - 60 秒 TTL 节流 + 进行中去重 + 1500ms 超时；
 * - 任何网络 / 解析失败静默吞掉并返回 0，绝不影响主流程。
 * 返回本次写入缓存的标题条目数。
 */
export async function refreshAntigravityConversationTitles(
  opts: RefreshAntigravityConversationTitlesOptions = {},
): Promise<number> {
  const lsAddress = (
    opts.lsAddress ??
    process.env[ANTIGRAVITY_LS_ADDRESS_ENV] ??
    ''
  ).trim();
  const csrfToken = (
    opts.csrfToken ??
    process.env[ANTIGRAVITY_CSRF_TOKEN_ENV] ??
    ''
  ).trim();
  if (!lsAddress || !csrfToken) return 0;
  if (!isSafeAntigravityLoopbackAddress(lsAddress)) return 0;
  const now = Date.now();
  if (
    opts.force !== true &&
    antigravityTitleCacheAt > 0 &&
    now - antigravityTitleCacheAt < ANTIGRAVITY_TITLE_REFRESH_TTL_MS
  ) {
    return 0;
  }
  if (antigravityTitleRefreshInFlight) {
    return antigravityTitleRefreshInFlight;
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return 0;
  const run = (async (): Promise<number> => {
    try {
      const response = await fetchFn(
        `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
          body: JSON.stringify({ pageSize: 100, includeArchived: true }),
          signal: AbortSignal.timeout(ANTIGRAVITY_TITLE_FETCH_TIMEOUT_MS),
        },
      );
      if (!response || !response.ok) return 0;
      const payload: unknown = await response.json();
      const entries = extractAntigravityConversationMetas(payload);
      let titledCount = 0;
      for (const entry of entries) {
        if (entry.title) titledCount += 1;
        upsertAntigravityConversationMeta(entry);
      }
      return titledCount;
    } catch {
      return 0;
    } finally {
      antigravityTitleCacheAt = Date.now();
    }
  })();
  antigravityTitleRefreshInFlight = run;
  void run.then(
    () => {
      if (antigravityTitleRefreshInFlight === run) {
        antigravityTitleRefreshInFlight = undefined;
      }
    },
    () => {
      if (antigravityTitleRefreshInFlight === run) {
        antigravityTitleRefreshInFlight = undefined;
      }
    },
  );
  return run;
}

/**
 * 单测专用：注入官方会话元数据缓存
 * 支持 Record<id, title>、[id, title][] 或 { id, title?, runState?, updateTime? }[]，并标记为刚刷新。
 */
export function seedAntigravityConversationTitlesForTest(entries: unknown): void {
  const metas: AntigravityConversationMeta[] = [];
  const pushMeta = (
    rawId: unknown,
    rawTitle?: unknown,
    rec?: Record<string, unknown> | undefined,
  ) => {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) return;
    const title =
      nonEmptyHostString(rawTitle) ?? nonEmptyHostString(rec?.title);
    const runState =
      nonEmptyHostString(rec?.runState) ??
      nonEmptyHostString(rec?.run_state);
    const updateTime = parseAntigravityUpdateTime(
      rec?.updateTime ?? rec?.update_time,
    );
    const meta: AntigravityConversationMeta = { id };
    if (title) meta.title = title;
    if (runState) meta.runState = runState;
    if (updateTime !== undefined) meta.updateTime = updateTime;
    metas.push(meta);
  };
  if (Array.isArray(entries)) {
    for (const item of entries) {
      if (Array.isArray(item)) {
        const extra = hostRecord(item[2]);
        pushMeta(item[0], item[1], extra);
        continue;
      }
      const rec = hostRecord(item);
      if (rec) pushMeta(rec.id, rec.title, rec);
    }
  } else if (entries && typeof entries === 'object') {
    for (const [id, value] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof value === 'string') {
        pushMeta(id, value);
      } else {
        const rec = hostRecord(value);
        pushMeta(id, rec?.title, rec);
      }
    }
  }
  for (const meta of metas) upsertAntigravityConversationMeta(meta);
  antigravityTitleCacheAt = Date.now();
}

/** 单测专用：清空官方会话元数据缓存与节流状态 */
export function clearAntigravityConversationTitleCache(): void {
  antigravityConversationCache.clear();
  antigravityTitleCacheAt = 0;
  antigravityTitleRefreshInFlight = undefined;
}

export interface ResolveHostConversationTitleOptions {
  hostKind?: string;
  conversationId?: string;
  cwd?: string;
  existingTitle?: string;
  codexSessionsRoot?: string;
  antigravityBrainRoot?: string;
  /** v1.5.1：为 true 时忽略 existingTitle，优先使用宿主 Harness 解析出的真实标题 */
  preferHarnessTitle?: boolean;
}

/**
 * 动态解析外部宿主会话真实标题（只读头部前 64KB、不抛异常、带 30 秒内存缓存）：
 * - Antigravity：官方 ConversationService 缓存真实标题最高优先级（优于 existingTitle）；
 * - existingTitle 非空且不是纯 UUID / 明显占位时直接保留（preferHarnessTitle 开启时跳过）；
 * - Codex 按 conversationId 匹配 rollout-*.jsonl 头部 session_meta / 首条用户消息；
 * - Antigravity 未命中官方缓存时按 conversationId 读取 transcript.jsonl 提取首条用户消息摘要；
 * - 找不到返回 undefined。
 */
export function resolveHostConversationTitle(
  opts: ResolveHostConversationTitleOptions,
): string | undefined {
  const hostKind = (opts.hostKind ?? '').trim().toLowerCase();
  const conversationId =
    typeof opts.conversationId === 'string' ? opts.conversationId.trim() : '';
  // v1.5.1：Antigravity 官方真实标题最高优先级，确保与左侧 Antigravity 对话列表 100% 一致
  if (hostKind.includes('antigravity') && conversationId) {
    const officialTitle = lookupAntigravityConversationTitle(conversationId);
    if (officialTitle) return officialTitle;
  }
  const existing =
    typeof opts.existingTitle === 'string' ? opts.existingTitle.trim() : '';
  const preferHarnessTitle = opts.preferHarnessTitle === true;
  if (
    !preferHarnessTitle &&
    existing &&
    !isUuidLike(existing) &&
    !isPlaceholderConversationTitle(existing)
  ) {
    return existing;
  }
  const cwd = typeof opts.cwd === 'string' ? opts.cwd.trim() : '';
  const codexRoot = opts.codexSessionsRoot?.trim() || defaultCodexSessionsRoot();
  const brainRoot = opts.antigravityBrainRoot?.trim() || defaultBrainRoot();
  const cacheKey = [
    hostKind,
    conversationId,
    cwd,
    preferHarnessTitle ? 'harness' : 'auto',
    hostKind.includes('codex') ? (normalizeHostPath(codexRoot) ?? codexRoot) : '',
    hostKind.includes('antigravity')
      ? (normalizeHostPath(brainRoot) ?? brainRoot)
      : '',
  ].join('|');
  const now = Date.now();
  const cached = hostTitleCache.get(cacheKey);
  if (cached && now - cached.at < HOST_TITLE_CACHE_TTL_MS) {
    return cached.title;
  }
  let title: string | undefined;
  try {
    if (hostKind.includes('codex')) {
      const found = findCodexRolloutFile(conversationId || undefined, cwd || undefined, codexRoot);
      if (found) {
        const head =
          found.head ?? readHeadText(found.file, MAX_TITLE_HEAD_BYTES);
        title = extractCodexSessionMeta(head).title;
      }
    } else if (hostKind.includes('antigravity')) {
      title = resolveAntigravityConversationTitle(conversationId, brainRoot);
    }
  } catch {
    title = undefined;
  }
  if (hostTitleCache.size >= 256) {
    const firstKey = hostTitleCache.keys().next().value;
    if (firstKey !== undefined) hostTitleCache.delete(firstKey);
  }
  hostTitleCache.set(cacheKey, { at: now, title });
  return title;
}

/**
 * 从 Codex rollout 文件头部 session_meta 读取真实模型原名（供 codex 适配器兜底，绝不翻译或截断）。
 * 只读头部 64KB、不抛异常、找不到返回 undefined。
 */
export function readCodexSessionModel(
  conversationId: string,
  codexSessionsRoot?: string,
): string | undefined {
  const id =
    typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id) return undefined;
  const root = codexSessionsRoot?.trim() || defaultCodexSessionsRoot();
  const cacheKey = `${id}|${normalizeHostPath(root) ?? root}`;
  const now = Date.now();
  const cached = codexModelCache.get(cacheKey);
  if (cached && now - cached.at < HOST_TITLE_CACHE_TTL_MS) {
    return cached.model;
  }
  let model: string | undefined;
  try {
    const found = findCodexRolloutFile(id, undefined, root);
    if (found) {
      const head =
        found.head ?? readHeadText(found.file, MAX_TITLE_HEAD_BYTES);
      model = extractCodexSessionMeta(head).model;
    }
  } catch {
    model = undefined;
  }
  if (codexModelCache.size >= 256) {
    const firstKey = codexModelCache.keys().next().value;
    if (firstKey !== undefined) codexModelCache.delete(firstKey);
  }
  codexModelCache.set(cacheKey, { at: now, model });
  return model;
}

/** 跨宿主探针注册表（按 hostKind 路由，未注册返回 undefined） */
export class HostProbeRegistry {
  private readonly probes = new Map<string, HostUsageProbe>();

  register(probe: HostUsageProbe): this {
    const key = probe.hostKind?.trim().toLowerCase();
    if (key) this.probes.set(key, probe);
    return this;
  }

  get(hostKind?: string): HostUsageProbe | undefined {
    const key = hostKind?.trim().toLowerCase();
    if (!key) return undefined;
    return this.probes.get(key);
  }

  measure(
    hostKind: string | undefined,
    conversationId?: string,
    opts?: HostProbeMeasureOptions,
  ): HostUsageSample | undefined {
    const probe = this.get(hostKind);
    if (!probe) return undefined;
    try {
      return probe.measure(conversationId, opts);
    } catch {
      return undefined;
    }
  }
}

/** 默认探针注册表：Antigravity + Codex（可通过参数注入单测临时根目录） */
export function createDefaultHostProbeRegistry(
  opts: { brainRoot?: string; codexSessionsRoot?: string } = {},
): HostProbeRegistry {
  const registry = new HostProbeRegistry();
  registry.register(
    new AntigravityHostProbe(opts.brainRoot ? { brainRoot: opts.brainRoot } : {}),
  );
  registry.register(
    new CodexHostProbe(
      opts.codexSessionsRoot ? { sessionsRoot: opts.codexSessionsRoot } : {},
    ),
  );
  return registry;
}
