import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FailureDiagnosis, PermissionMode, UsageMetrics } from '../shared/types.js';
import { readSidecarEnv } from '../shared/env.js';
import {
  diagnoseAgentFailure,
  looksLikeLongSummaryText,
} from '../core/failure-diagnosis.js';
import type {
  WorkerAdapter,
  WorkerRunCallbacks,
  WorkerRunHandle,
  WorkerRunRequest,
} from './registry.js';
import {
  createMetricsTracker,
  runCliProcess,
  type CliSpawnImpl,
  CwdStartStagger as CwdStartStaggerBase,
} from './cli-runner.js';
import { extractUsageMetrics } from './usage-normalizer.js';
import { resolveExecutableOnPath } from './probe.js';
import { unwrapWindowsCmd } from './cmd-unwrap.js';
import { asPlainRecord, normalizeCapturedModel } from '../core/naming.js';

export { CwdStartStagger } from './cli-runner.js';

function mapPermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case 'read-only':
      return 'read-only';
    case 'accept-edits':
      return 'acceptEdits';
    case 'workspace-write':
      return 'auto';
    case 'auto':
      return 'auto';
  }
}

function resolveReasonixEntry(): { bin: string; prefixArgs: string[]; error?: string } {
  const customJs = readSidecarEnv('REASONIX_JS');
  if (customJs && fs.existsSync(customJs)) {
    return { bin: process.execPath, prefixArgs: [customJs] };
  }
  if (process.platform === 'win32') {
    const resolved = resolveExecutableOnPath('reasonix');
    if (resolved) {
      const cmdCandidate = /\.(cmd|bat)$/i.test(resolved)
        ? resolved
        : fs.existsSync(`${resolved}.cmd`)
          ? `${resolved}.cmd`
          : undefined;
      let unwrapError: string | undefined;
      if (cmdCandidate) {
        const unwrapped = unwrapWindowsCmd(cmdCandidate);
        if (unwrapped.ok) {
          return { bin: unwrapped.bin, prefixArgs: unwrapped.prefixArgs };
        }
        unwrapError = unwrapped.error;
      }
      const relativeJs = path.join(
        path.dirname(resolved),
        'node_modules',
        'reasonix',
        'bin',
        'reasonix.js',
      );
      if (fs.existsSync(relativeJs)) {
        return { bin: process.execPath, prefixArgs: [relativeJs] };
      }
      if (/\.exe$/i.test(resolved)) {
        return { bin: resolved, prefixArgs: [] };
      }
      if (unwrapError) {
        return {
          bin: '',
          prefixArgs: [],
          error: `无法启动 Reasonix CLI：Windows 禁止直接拉起 .cmd/.bat（${cmdCandidate}），且安全解包失败：${unwrapError} 请配置环境变量 REASONIX_JS 指向 reasonix 脚本入口（node + 脚本路径）或安装 .exe 版本。`,
        };
      }
    }
    return { bin: 'reasonix.cmd', prefixArgs: [] };
  }
  return {
    bin: 'reasonix',
    prefixArgs: [],
  };
}

export interface ReasonixParseState {
  sessionId?: string;
  lastAssistantText: string;
  steps: number;
  pendingThinking: string;
  pendingText: string;
  /** v1.0.0：是否命中工具轮次/步数上限（命中后错误帧正文按阶段汇报保留，不当作真实报错） */
  hitStepLimit?: boolean;
  /** 命中的步数上限提示原文摘要 */
  stepLimitNotice?: string;
  /** 真实错误帧文本（来自 stdout JSON error 帧，供退出诊断精确识别 401/429/锁冲突/参数错误等根因） */
  lastErrorText?: string;
  /** v1.1.0：运行时动态捕获的真实模型原名（首次发现或变更时回调 onModel） */
  actualModel?: string;
}

/** 明确的引擎轮次上限信号（严格收窄，绝不误伤模型正常回复里提到的 step limit / max_steps） */
const REASONIX_STEP_LIMIT_SIGNAL_RE =
  /tool\s+round\s+limit\s+reached|max_tool_rounds|max(?:imum)?\s+tool\s+rounds|max\s+steps?\s+reached|step\s+limit\s+reached|工具轮次(?:达到|超过?)上限/i;

function matchesReasonixStepLimitSignal(text: string): boolean {
  return REASONIX_STEP_LIMIT_SIGNAL_RE.test(text);
}

export function flushReasonixBuffers(
  callbacks: WorkerRunCallbacks,
  state: ReasonixParseState,
  target: 'all' | 'thinking' | 'text' = 'all',
): void {
  if ((target === 'all' || target === 'thinking') && state.pendingThinking.trim()) {
    callbacks.onEvent({
      kind: 'thinking',
      title: '思考过程',
      text: state.pendingThinking.trim(),
    });
    state.pendingThinking = '';
  }
  if ((target === 'all' || target === 'text') && state.pendingText.trim()) {
    const text = state.pendingText.trim();
    // v2.2.2：真实 Reasonix 达到步数上限时会把提示拼在普通 assistant_msg 正文最开头
    noteStepLimit(state, text);
    state.lastAssistantText = text;
    callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text });
    state.pendingText = '';
  }
}

/** 标记命中的步数上限提示，保留原文摘要供失败诊断引用 */
function noteStepLimit(state: ReasonixParseState, text: string): void {
  if (!matchesReasonixStepLimitSignal(text)) return;
  state.hitStepLimit = true;
  if (state.stepLimitNotice) return;
  if (/tool\s+round\s+limit\s+reached/i.test(text)) {
    state.stepLimitNotice = 'Tool round limit reached';
    return;
  }
  const hitLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => matchesReasonixStepLimitSignal(line)) ?? text.trim();
  state.stepLimitNotice = hitLine.slice(0, 240);
}

/**
 * 扫描一帧 JSON 中可能携带步数上限提示的字段：
 * 优先检查明确的控制/错误/状态字段；仅错误/控制帧才进一步检查正文类字段，
 * 绝不盲扫普通代码片段或模型正常回复正文。
 */
function scanStepLimitInFrame(
  state: ReasonixParseState,
  obj: Record<string, unknown>,
): void {
  const kind = String(obj.kind ?? obj.type ?? obj.event ?? '').toLowerCase();
  const isErrorOrControlFrame =
    kind.includes('error') ||
    kind.includes('limit') ||
    kind === 'status' ||
    kind === 'notice' ||
    kind === 'warning' ||
    obj.is_error === true;

  for (const key of [
    'error',
    'error_message',
    'errorMessage',
    'status',
    'state',
    'notice',
    'warning',
    'reason',
  ]) {
    const val = obj[key];
    if (typeof val === 'string') noteStepLimit(state, val);
  }

  if (isErrorOrControlFrame) {
    for (const key of ['message', 'result', 'stderr']) {
      const val = obj[key];
      if (typeof val === 'string') noteStepLimit(state, val);
    }
  }
}

/**
 * 从流式帧中动态捕获真实模型原名（绝不翻译或截断）：
 * 支持顶层 model 以及 session/message/usage/data/result 嵌套 model 字段。
 */
function captureReasonixModel(
  obj: Record<string, unknown>,
  callbacks: WorkerRunCallbacks,
  state: ReasonixParseState,
): void {
  const candidates: unknown[] = [
    obj.model,
    asPlainRecord(obj.session)?.model,
    asPlainRecord(obj.message)?.model,
    asPlainRecord(obj.usage)?.model,
    asPlainRecord(obj.data)?.model,
    asPlainRecord(obj.result)?.model,
  ];
  for (const candidate of candidates) {
    const model = normalizeCapturedModel(candidate);
    if (!model) continue;
    if (state.actualModel !== model) {
      state.actualModel = model;
      callbacks.onModel?.(model);
    }
    return;
  }
}

/** 解析单行 Reasonix stream-json 输出为标准事件（导出以便单元测试） */
export function parseReasonixStreamLine(
  line: string,
  callbacks: WorkerRunCallbacks,
  state: ReasonixParseState,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    noteStepLimit(state, trimmed);
    state.pendingText += (state.pendingText ? '\n' : '') + trimmed;
    return;
  }
  scanStepLimitInFrame(state, obj);
  captureReasonixModel(obj, callbacks, state);

  const sid =
    (typeof obj.session_id === 'string' && obj.session_id) ||
    (typeof obj.sessionId === 'string' && obj.sessionId);
  if (sid && sid !== state.sessionId) {
    state.sessionId = sid;
    callbacks.onSessionId(sid);
  }

  const kind = String(obj.kind ?? obj.type ?? obj.event ?? '').toLowerCase();

  // 过滤协议控制帧与用户提示回显，避免刷屏污染阅读流
  if (
    kind === 'turn_status' ||
    kind === 'turn_started' ||
    kind === 'user_message' ||
    kind === 'turn_phase' ||
    kind === 'stream_attempt'
  ) {
    return;
  }

  // 提取使用量指标（跨 CLI 统一归一）
  const usage = (obj.usage ?? obj.metrics) as Record<string, unknown> | undefined;
  if (usage && typeof usage === 'object') {
    const partial = extractUsageMetrics(usage, obj);
    if (partial) callbacks.onMetrics(partial);
    if (kind === 'usage') {
      flushReasonixBuffers(callbacks, state, 'all');
      return;
    }
  }

  if (kind.includes('thinking') || kind.includes('reasoning')) {
    flushReasonixBuffers(callbacks, state, 'text');
    const chunk = String(obj.thinking ?? obj.text ?? obj.delta ?? '');
    if (chunk) state.pendingThinking += chunk;
    return;
  }

  // 真实 Reasonix 工具事件：tool_started 只是重复开始通知，直接忽略避免刷屏
  if (kind === 'tool_started') {
    return;
  }

  // 真实 Reasonix 工具调用首帧流式占位（partial=true）直接忽略；完整调用发 tool_call
  if (kind === 'tool_dispatch') {
    const tool = obj.tool as Record<string, unknown> | undefined;
    if (!tool || tool.partial === true) return;
    const parsedArgs = parseToolArgs(tool.args);
    flushReasonixBuffers(callbacks, state, 'all');
    state.steps += 1;
    callbacks.onMetrics({ steps: state.steps });
    const toolName = String(tool.name ?? 'tool');
    const filePath = extractFilePath(parsedArgs);
    callbacks.onEvent({
      kind: 'tool_call',
      toolName,
      filePath,
      title: filePath ? `${toolName} ${path.basename(filePath)}` : toolName,
      text: formatArgs(parsedArgs).slice(0, 800),
    });
    return;
  }

  // 真实 Reasonix 工具结果：toolName/args/output 均嵌套在 obj.tool 内
  if (kind.includes('tool_result') || kind === 'tool_end') {
    const tool = obj.tool as Record<string, unknown> | undefined;
    const toolName = String(tool?.name ?? obj.name ?? 'tool');
    const parsedArgs = parseToolArgs(tool?.args ?? obj.input);
    const filePath = extractFilePath(parsedArgs);
    const rawOut =
      tool?.output ??
      tool?.error ??
      obj.content ??
      obj.output ??
      obj.result ??
      obj.toolResult;
    const outStr = stringifyContent(rawOut) || '(无输出)';
    callbacks.onEvent({
      kind: 'tool_result',
      toolName,
      filePath,
      title: filePath
        ? `${toolName} ${path.basename(filePath)} · 结果`
        : `${toolName} · 结果`,
      text: outStr.slice(0, 1200),
    });
    return;
  }

  if (
    kind.includes('tool_use') ||
    kind.includes('tool_call') ||
    kind === 'tool_start'
  ) {
    flushReasonixBuffers(callbacks, state, 'all');
    state.steps += 1;
    callbacks.onMetrics({ steps: state.steps });
    const toolObj = (obj.toolCall ?? obj.tool ?? obj) as Record<string, unknown>;
    const toolName = String(
      toolObj.name ?? obj.name ?? obj.tool_name ?? 'tool',
    );
    const input = (toolObj.input ??
      toolObj.arguments ??
      obj.input ??
      obj.arguments ??
      {}) as Record<string, unknown>;
    const filePath = extractFilePath(input);
    callbacks.onEvent({
      kind: 'tool_call',
      toolName,
      filePath,
      title: filePath ? `${toolName} ${path.basename(filePath)}` : toolName,
      text: JSON.stringify(input).slice(0, 600),
    });
    return;
  }

  if (kind === 'error' || obj.is_error === true) {
    flushReasonixBuffers(callbacks, state, 'all');
    const primary = stringifyContent(obj.error ?? obj.message);
    const resultText = stringifyContent(obj.result ?? obj.text ?? obj.content);
    const combined = primary || resultText;
    const summaryCandidate = resultText || combined;
    const summaryLike =
      looksLikeLongSummaryText(summaryCandidate) ||
      looksLikeLongSummaryText(combined);
    // v1.0.0：命中工具轮次上限或错误帧正文实为模型长篇阶段总结时，
    // 正文保留为阶段性进度汇报（绝不丢弃、绝不误当报错），错误事件只写真实根因
    if (state.hitStepLimit || summaryLike) {
      if (summaryLike && summaryCandidate) {
        state.lastAssistantText = summaryCandidate;
        callbacks.onEvent({
          kind: 'assistant_msg',
          title: '阶段性进度汇报',
          text: summaryCandidate,
        });
      }
      const reasonText = state.hitStepLimit
        ? '工具轮次达到上限（Reasonix Tool round limit reached），已产出阶段性进度总结，可通过 --resume 接力续跑'
        : '输出被标记为错误，但正文是模型阶段性进度总结（非真实报错），请检查 stderr 与退出码';
      callbacks.onEvent({ kind: 'error', title: '执行错误', text: reasonText });
      return;
    }
    // 真实错误帧：保留原文供退出诊断精确分类（401/429/锁冲突/参数错误等）
    if (combined) state.lastErrorText = combined;
    const errText = combined || '未知执行错误';
    callbacks.onEvent({ kind: 'error', title: '执行错误', text: errText.slice(0, 1000) });
    return;
  }

  if (kind === 'result' || typeof obj.result === 'string') {
    flushReasonixBuffers(callbacks, state, 'thinking');
    state.pendingText = '';
    const topCost = extractUsageMetrics(undefined, obj);
    if (topCost) callbacks.onMetrics(topCost);
    const text = stringifyContent(obj.result);
    if (text) {
      noteStepLimit(state, text);
      state.lastAssistantText = text;
      callbacks.onEvent({ kind: 'assistant_msg', title: '阶段汇报', text });
    }
    return;
  }

  // 兼容嵌套 message.content 数组格式
  const msg = obj.message as Record<string, unknown> | undefined;
  if (msg && Array.isArray(msg.content)) {
    flushReasonixBuffers(callbacks, state, 'all');
    for (const block of msg.content as Array<Record<string, unknown>>) {
      const bt = String(block.type ?? '');
      if (bt === 'thinking' && typeof block.thinking === 'string') {
        callbacks.onEvent({ kind: 'thinking', title: '思考过程', text: block.thinking });
      } else if (bt === 'tool_use') {
        state.steps += 1;
        callbacks.onMetrics({ steps: state.steps });
        const toolName = String(block.name ?? 'tool');
        const input = (block.input ?? {}) as Record<string, unknown>;
        const filePath = extractFilePath(input);
        callbacks.onEvent({
          kind: 'tool_call',
          toolName,
          filePath,
          title: filePath ? `${toolName} ${path.basename(filePath)}` : toolName,
          text: JSON.stringify(input).slice(0, 600),
        });
      } else if (bt === 'text' && typeof block.text === 'string' && block.text.trim()) {
        noteStepLimit(state, block.text);
        state.lastAssistantText = block.text.trim();
        callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text: state.lastAssistantText });
      }
    }
    return;
  }

  // 流式文本分片（kind=message / delta）：聚合后再输出，避免一字一卡
  const chunk = typeof obj.text === 'string'
    ? obj.text
    : typeof obj.delta === 'string'
      ? obj.delta
      : '';
  if (chunk) {
    flushReasonixBuffers(callbacks, state, 'thinking');
    state.pendingText += chunk;
    // v2.2.2：助手普通文本开头含 Tool round limit reached 时立即标记步数上限
    noteStepLimit(state, state.pendingText);
    if (state.pendingText.length >= 480 && state.pendingText.includes('\n')) {
      flushReasonixBuffers(callbacks, state, 'text');
    }
  }
}

function extractFilePath(input: Record<string, unknown>): string | undefined {
  for (const key of ['path', 'file_path', 'Path', 'target_file', 'filename']) {
    if (typeof input[key] === 'string' && input[key]) {
      return input[key] as string;
    }
  }
  return undefined;
}

/** 解析工具参数：JSON 字符串尝试解析为对象，失败降级为 { raw }；对象原样返回 */
function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { raw };
    } catch {
      return { raw };
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

/** 将工具参数格式化为可读文本（纯 raw 字符串直接展示） */
function formatArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 1 && keys[0] === 'raw' && typeof args.raw === 'string') {
    return args.raw;
  }
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function stringifyContent(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val === null || val === undefined) return '';
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

const REASONIX_SESSION_LOCK_RE = /session is in use by another reasonix/i;

/** 检测 Reasonix 输出/报错是否命中会话锁冲突（导出以便单元测试） */
export function isReasonixSessionLockError(text: string): boolean {
  return REASONIX_SESSION_LOCK_RE.test(text);
}

/**
 * 在已构造的 Reasonix 参数中，于 `--resume <sid>` 后追加 `--copy`（幂等，原地修改）。
 * 命中会话锁冲突重试时使用：按 Reasonix 提示复制会话，避免与另一进程争抢同一会话锁。
 */
export function appendReasonixCopyFlag(args: string[]): boolean {
  const resumeIdx = args.indexOf('--resume');
  if (resumeIdx === -1 || args.includes('--copy')) return false;
  args.splice(resumeIdx + 2, 0, '--copy');
  return true;
}

export interface ReasonixAdapterOptions {
  /** 同 cwd 连续启动 Reasonix 的最小间隔（毫秒），默认 800 */
  staggerMs?: number;
  /** 会话锁冲突后的退避等待（毫秒），默认 1500 */
  retryDelayMs?: number;
  /** 会话锁冲突自动重试次数上限，默认 2 */
  maxLockRetries?: number;
  /** 测试注入：自定义 spawn 实现（默认 node:child_process.spawn） */
  spawnAttempt?: CliSpawnImpl;
}

/** DeepSeek / Reasonix 适配器：原生流式 JSON + 思考过程 + 精确 metrics + 无损 --resume */
export class ReasonixAdapter implements WorkerAdapter {
  readonly id = 'reasonix';
  readonly displayName = 'Reasonix (DeepSeek)';
  readonly harness = 'Reasonix';
  readonly executionMode = 'local' as const;
  readonly capabilities = {
    streaming: true,
    resume: true,
    review: false,
    metrics: true,
    thinking: true,
  };

  private readonly stagger: CwdStartStaggerBase;
  private readonly retryDelayMs: number;
  private readonly maxLockRetries: number;
  private readonly spawnAttempt?: CliSpawnImpl;

  constructor(opts: ReasonixAdapterOptions = {}) {
    this.stagger = new CwdStartStaggerBase(opts.staggerMs ?? 800);
    this.retryDelayMs = opts.retryDelayMs ?? 1500;
    this.maxLockRetries = opts.maxLockRetries ?? 2;
    this.spawnAttempt = opts.spawnAttempt;
  }

  /** 本机快速可用性自检（纯文件系统 PATH 扫描，不启子进程）：不可用时由编排器惰性探测回退 CLI */
  isAvailable(): boolean {
    const extras: string[] = [];
    const envJs = readSidecarEnv('REASONIX_JS');
    if (envJs) extras.push(envJs);
    return Boolean(resolveExecutableOnPath('reasonix', extras));
  }

  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
    const entry = resolveReasonixEntry();
    if (entry.error) {
      return {
        promise: Promise.resolve({
          exitCode: 1,
          sessionId: request.resumeSessionId,
          error: entry.error,
        }),
        abort() {},
      };
    }
    const { bin, prefixArgs } = entry;
    const metricsFile = path.join(
      os.tmpdir(),
      `pinhaofan-metrics-${request.agentId}-${Date.now()}.json`,
    );

    const args: string[] = [
      ...prefixArgs,
      'run',
      '--dir',
      request.cwd,
      '--model',
      request.modelConfig.model || 'deepseek-flash',
      '--permission-mode',
      mapPermissionMode(request.permissionMode),
      '--output-format',
      'stream-json',
      '--show-thinking',
      '--metrics',
      metricsFile,
    ];

    if (request.modelConfig.maxSteps && request.modelConfig.maxSteps > 0) {
      args.push('--max-steps', String(request.modelConfig.maxSteps));
    }
    if (request.modelConfig.reasoningEffort) {
      args.push('--effort', request.modelConfig.reasoningEffort);
    }
    if (request.modelConfig.preset) {
      args.push('--preset', request.modelConfig.preset);
    }
    if (request.resumeSessionId) {
      args.push('--resume', request.resumeSessionId);
    }
    args.push(request.prompt);

    const state: ReasonixParseState = {
      sessionId: request.resumeSessionId,
      lastAssistantText: '',
      steps: 0,
      pendingThinking: '',
      pendingText: '',
    };

    const tracker = createMetricsTracker(callbacks);
    let finalMetrics: Partial<UsageMetrics> | undefined;

    return runCliProcess({
      bin,
      args,
      cwd: request.cwd,
      promptForFallback: request.prompt,
      stagger: this.stagger,
      maxRetries: this.maxLockRetries,
      retryDelayMs: this.retryDelayMs,
      label: 'Reasonix',
      shouldRetry: (exitCode, stderrText) =>
        exitCode !== 0 && isReasonixSessionLockError(stderrText),
      onRetry: (attempt) => {
        if (request.resumeSessionId) appendReasonixCopyFlag(args);
        const withCopy = Boolean(request.resumeSessionId) && args.includes('--copy');
        tracker.callbacks.onEvent({
          kind: 'status_changed',
          title: withCopy
            ? 'Reasonix 会话锁冲突，自动复制会话重试'
            : 'Reasonix 会话锁冲突，自动退避重试',
          text: withCopy
            ? `检测到同目录会话锁冲突，已自动附加 --copy 并在 ${this.retryDelayMs}ms 后重试（第 ${attempt}/${this.maxLockRetries} 次）`
            : `检测到同目录会话锁冲突，${this.retryDelayMs}ms 后自动重试（第 ${attempt}/${this.maxLockRetries} 次）`,
        });
        // 清掉上次尝试残留的文本缓冲，避免污染重试输出
        state.pendingThinking = '';
        state.pendingText = '';
      },
      onLine: (line) => parseReasonixStreamLine(line, tracker.callbacks, state),
      onCloseBeforeResolve: (ctx) => {
        flushReasonixBuffers(tracker.callbacks, state, 'all');

        if (fs.existsSync(metricsFile)) {
          try {
            const raw = JSON.parse(fs.readFileSync(metricsFile, 'utf8')) as Record<
              string,
              unknown
            >;
            finalMetrics = {
              inputTokens: Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0,
              outputTokens: Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0,
              cachedTokens: Number(raw.cache_read_tokens ?? raw.cached_tokens ?? 0) || 0,
              costUsd: typeof raw.cost_usd === 'number' ? raw.cost_usd : undefined,
              steps: state.steps,
            };
            tracker.callbacks.onMetrics(finalMetrics);
          } catch {
            // 忽略指标文件解析异常
          } finally {
            try {
              fs.unlinkSync(metricsFile);
            } catch {
              // ignore
            }
          }
        }

        // v1.0.0：进程非零退出时输出结构化失败诊断（绝不拿正常阶段总结正文冒充报错）
        let failureDiagnosis: FailureDiagnosis | undefined;
        let stepLimitError: string | undefined;
        if (ctx.exitCode !== 0 && !ctx.aborted) {
          failureDiagnosis = diagnoseAgentFailure({
            exitCode: ctx.exitCode,
            exitSignal: ctx.exitSignal,
            errorText: [state.stepLimitNotice, state.lastErrorText]
              .filter(Boolean)
              .join('\n'),
            stderrText: ctx.stderrText,
            summaryText: state.lastAssistantText,
            steps: state.steps,
            hitStepLimit: state.hitStepLimit === true,
            hasSessionId: Boolean(state.sessionId),
          });
          if (failureDiagnosis.category === 'step_limit') {
            stepLimitError =
              '工具轮次达到上限（Reasonix Tool round limit reached），已产出阶段性进度总结，可通过 --resume 接力续跑';
          }
        }

        return {
          summary: state.lastAssistantText || undefined,
          metrics: finalMetrics,
          ...(failureDiagnosis ? { failureDiagnosis } : {}),
          ...(stepLimitError ? { error: stepLimitError } : {}),
        };
      },
      callbacks: tracker.callbacks,
      hasNativeMetrics: tracker.hasNativeMetrics,
      getSteps: () => state.steps || tracker.maxSteps(),
      getFallbackOutput: () => state.lastAssistantText,
      getSessionId: () => state.sessionId,
      spawnImpl: this.spawnAttempt,
    });
  }
}
