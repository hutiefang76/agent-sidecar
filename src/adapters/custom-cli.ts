import type { CliOutputParserKind, CustomCliSpec, UsageMetrics } from '../shared/types.js';
import type {
  AdapterCapabilities,
  WorkerAdapter,
  WorkerRunCallbacks,
  WorkerRunHandle,
  WorkerRunRequest,
  WorkerRunResult,
} from './registry.js';
import {
  parseReasonixStreamLine,
  flushReasonixBuffers,
  type ReasonixParseState,
} from './reasonix.js';
import { parseCodexJsonLine, type CodexParseState } from './codex.js';
import { parseDshOutputLine, flushDshBuffers, type DshParseState } from './dsh.js';
import { CwdStartStagger, createMetricsTracker, runCliProcess } from './cli-runner.js';
import { resolveExecutableOnPath } from './probe.js';
import { unwrapWindowsCmd } from './cmd-unwrap.js';

const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const PURE_PLACEHOLDER_RE = /^\s*\{([A-Za-z][A-Za-z0-9]*)\}\s*$/;
const OPTION_FLAG_RE = /^--?[A-Za-z0-9][^\s=]*$/;
const WINDOWS_PS1_REJECT_ERROR =
  'Windows 下不支持直接执行 .ps1 脚本（spawn 不经过 shell），已拒绝以防绕过；请直接配置 .exe、node + .js 入口或经安全解包的 .cmd shim。';

/** 已约定的内置占位符集合；模板中未传值的占位符会被视为空 */
const KNOWN_PLACEHOLDERS = new Set([
  'cwd',
  'model',
  'prompt',
  'sessionId',
  'effort',
  'maxSteps',
]);

function placeholderValue(
  vars: Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (!KNOWN_PLACEHOLDERS.has(name)) return undefined;
  const raw = vars[name];
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw);
  return text.length > 0 ? text : undefined;
}

/**
 * 渲染声明式 CLI 参数模板（纯函数）：
 * - 替换 {cwd} / {model} / {prompt} / {sessionId} / {effort} / {maxSteps}；
 * - 纯占位符项（如 "{effort}"）未传值时整项跳过，并移除其紧邻的独立选项名（如 "--effort"）；
 * - 混合项（如 "--effort={effort}"）中任一已知占位符为空时整项跳过，避免空参数污染。
 */
export function renderCliArgs(
  template: string[],
  vars: Record<string, string | undefined>,
): string[] {
  const out: string[] = [];
  for (const item of template) {
    if (typeof item !== 'string') continue;
    const pure = PURE_PLACEHOLDER_RE.exec(item);
    if (pure) {
      const value = placeholderValue(vars, pure[1]);
      if (value === undefined) {
        const prev = out[out.length - 1];
        if (prev !== undefined && OPTION_FLAG_RE.test(prev)) out.pop();
        continue;
      }
      out.push(value);
      continue;
    }

    let missingKnown = false;
    const rendered = item.replace(PLACEHOLDER_RE, (match: string, name: string) => {
      if (!KNOWN_PLACEHOLDERS.has(name)) return match;
      const value = placeholderValue(vars, name);
      if (value === undefined) {
        missingKnown = true;
        return '';
      }
      return value;
    });
    if (missingKnown) continue;
    out.push(rendered);
  }
  return out;
}

/** 根据输出解析器与续跑模板自动推导适配器能力 */
export function deriveCustomCliCapabilities(spec: CustomCliSpec): AdapterCapabilities {
  const parser: CliOutputParserKind = spec.parser;
  return {
    streaming: true,
    resume: Boolean(spec.resumeArgsTemplate && spec.resumeArgsTemplate.length > 0),
    review: false,
    metrics: true,
    thinking:
      parser === 'reasonix-stream' || parser === 'codex-json' || parser === 'dsh-line',
  };
}

/**
 * 零代码声明式自定义 CLI 适配器：
 * 仅通过 CustomCliSpec（command + argsTemplate + parser）即可接入任意本机 CLI，
 * 复用统一进程底座 runCliProcess 处理错峰、逐行切分、abort 与无原生指标时的 Token 兜底估算。
 */
export class CustomCliAdapter implements WorkerAdapter {
  readonly id: string;
  readonly displayName: string;
  /** v1.1.0：自定义 CLI 的引擎显示名即其声明 displayName */
  readonly harness: string;
  readonly executionMode = 'local' as const;
  readonly capabilities: AdapterCapabilities;
  readonly spec: CustomCliSpec;
  private readonly stagger?: CwdStartStagger;

  constructor(spec: CustomCliSpec) {
    this.spec = spec;
    this.id = spec.id;
    this.displayName = spec.displayName || spec.id;
    this.harness = spec.displayName || spec.id;
    this.capabilities = deriveCustomCliCapabilities(spec);
    if (typeof spec.staggerMs === 'number' && spec.staggerMs > 0) {
      this.stagger = new CwdStartStagger(spec.staggerMs);
    }
  }

  /** 本机快速可用性自检（纯文件系统检查，不启子进程）：不可用时由编排器惰性探测回退 CLI */
  isAvailable(): boolean {
    return Boolean(resolveExecutableOnPath(this.spec.command));
  }

  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
    const template =
      request.resumeSessionId && this.spec.resumeArgsTemplate?.length
        ? this.spec.resumeArgsTemplate
        : this.spec.argsTemplate;
    const args = renderCliArgs(template, {
      cwd: request.cwd,
      model: request.modelConfig.model,
      prompt: request.prompt,
      sessionId: request.resumeSessionId,
      effort: request.modelConfig.reasoningEffort,
      maxSteps:
        request.modelConfig.maxSteps !== undefined
          ? String(request.modelConfig.maxSteps)
          : undefined,
    });

    let launchBin = this.spec.command;
    let launchArgs = args;
    let launchEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(this.spec.env ?? {}),
    };

    if (process.platform === 'win32') {
      const resolved = resolveExecutableOnPath(this.spec.command);
      const candidate = resolved ?? this.spec.command;
      const normalizedCandidate = candidate.replace(/^"+|"+$/g, '').trim();
      if (/\.ps1$/i.test(normalizedCandidate)) {
        callbacks.onEvent({ kind: 'error', text: WINDOWS_PS1_REJECT_ERROR });
        return {
          promise: Promise.resolve({ exitCode: 1, error: WINDOWS_PS1_REJECT_ERROR }),
          abort: () => {},
        };
      }
      if (/\.(?:cmd|bat)$/i.test(candidate)) {
        const unwrapped = unwrapWindowsCmd(candidate);
        if (!unwrapped.ok) {
          callbacks.onEvent({ kind: 'error', text: unwrapped.error });
          return {
            promise: Promise.resolve({ exitCode: 1, error: unwrapped.error }),
            abort: () => {},
          };
        }
        launchBin = unwrapped.bin;
        launchArgs = [...unwrapped.prefixArgs, ...args];
        // unwrapped.env（如 ELECTRON_RUN_AS_NODE=1）必须最后合并，避免被 spec.env 覆盖
        launchEnv = {
          ...process.env,
          ...(this.spec.env ?? {}),
          ...(unwrapped.env ?? {}),
        };
      } else if (resolved) {
        launchBin = resolved;
      }
    }

    const parser = this.spec.parser;
    const tracker = createMetricsTracker(callbacks);

    let finalSessionId: string | undefined = request.resumeSessionId;
    let nativeInput: number | undefined;
    let nativeOutput: number | undefined;
    let nativeCached: number | undefined;
    let nativeCost: number | undefined;

    const trackingCallbacks: WorkerRunCallbacks = {
      onEvent: (event) => tracker.callbacks.onEvent(event),
      onSessionId: (sessionId) => {
        finalSessionId = sessionId;
        tracker.callbacks.onSessionId(sessionId);
      },
      onMetrics: (partial) => {
        if (typeof partial.inputTokens === 'number') {
          nativeInput = Math.max(nativeInput ?? 0, partial.inputTokens);
        }
        if (typeof partial.outputTokens === 'number') {
          nativeOutput = Math.max(nativeOutput ?? 0, partial.outputTokens);
        }
        if (typeof partial.cachedTokens === 'number') {
          nativeCached = Math.max(nativeCached ?? 0, partial.cachedTokens);
        }
        if (typeof partial.costUsd === 'number') {
          nativeCost = Math.max(nativeCost ?? 0, partial.costUsd);
        }
        tracker.callbacks.onMetrics(partial);
      },
    };
    if (callbacks.onModel) {
      trackingCallbacks.onModel = (model: string) => callbacks.onModel?.(model);
    }

    const plainLines: string[] = [];
    const reasonixState: ReasonixParseState | undefined =
      parser === 'reasonix-stream'
        ? {
            ...(request.resumeSessionId ? { sessionId: request.resumeSessionId } : {}),
            lastAssistantText: '',
            steps: 0,
            pendingThinking: '',
            pendingText: '',
          }
        : undefined;
    const codexState: CodexParseState | undefined =
      parser === 'codex-json'
        ? {
            ...(request.resumeSessionId ? { sessionId: request.resumeSessionId } : {}),
            lastAssistantText: '',
            steps: 0,
          }
        : undefined;
    const dshState: DshParseState | undefined =
      parser === 'dsh-line'
        ? {
            ...(request.resumeSessionId ? { sessionId: request.resumeSessionId } : {}),
            lastAssistantText: '',
            steps: 0,
            pendingText: '',
          }
        : undefined;

    const feedLine = (line: string): void => {
      switch (parser) {
        case 'reasonix-stream':
          if (reasonixState) parseReasonixStreamLine(line, trackingCallbacks, reasonixState);
          break;
        case 'codex-json':
          if (codexState) parseCodexJsonLine(line, trackingCallbacks, codexState);
          break;
        case 'dsh-line':
          if (dshState) parseDshOutputLine(line, trackingCallbacks, dshState);
          break;
        case 'plain-text':
        default: {
          const trimmed = line.trim();
          if (!trimmed) break;
          plainLines.push(trimmed);
          trackingCallbacks.onEvent({
            kind: 'assistant_msg',
            title: '输出',
            text: trimmed,
          });
          break;
        }
      }
    };

    const lastAssistantText = (): string => {
      switch (parser) {
        case 'reasonix-stream':
          return reasonixState?.lastAssistantText.trim() ?? '';
        case 'codex-json':
          return codexState?.lastAssistantText.trim() ?? '';
        case 'dsh-line':
          return dshState?.lastAssistantText?.trim() ?? '';
        case 'plain-text':
        default:
          return plainLines.join('\n').trim();
      }
    };

    const capturedMetrics = (): Partial<UsageMetrics> | undefined => {
      const partial: Partial<UsageMetrics> = {};
      if (nativeInput !== undefined) partial.inputTokens = nativeInput;
      if (nativeOutput !== undefined) partial.outputTokens = nativeOutput;
      if (nativeCached !== undefined) partial.cachedTokens = nativeCached;
      if (nativeCost !== undefined) partial.costUsd = nativeCost;
      const steps = tracker.maxSteps();
      if (steps > 0) partial.steps = steps;
      return Object.keys(partial).length > 0 ? partial : undefined;
    };

    return runCliProcess({
      bin: launchBin,
      args: launchArgs,
      cwd: request.cwd,
      env: launchEnv,
      promptForFallback: request.prompt,
      stagger: this.stagger,
      onLine: feedLine,
      onCloseBeforeResolve: (): Partial<WorkerRunResult> => {
        if (reasonixState) flushReasonixBuffers(trackingCallbacks, reasonixState, 'all');
        if (dshState) flushDshBuffers(trackingCallbacks, dshState);
        const captured = capturedMetrics();
        const summary = lastAssistantText();
        return {
          ...(summary ? { summary } : {}),
          ...(captured ? { metrics: captured } : {}),
        };
      },
      callbacks: trackingCallbacks,
      label: this.displayName || this.spec.command,
      hasNativeMetrics: tracker.hasNativeMetrics,
      getSteps: () => tracker.maxSteps(),
      getFallbackOutput: () => lastAssistantText(),
      getSessionId: () => finalSessionId,
    });
  }
}
