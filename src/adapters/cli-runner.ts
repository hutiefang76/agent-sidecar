import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import path from 'node:path';
import type { WorkerRunCallbacks, WorkerRunHandle, WorkerRunResult } from './registry.js';
import { estimateFallbackMetrics } from './usage-normalizer.js';

/** 可注入的 spawn 实现（默认 node:child_process.spawn），便于单测替换 */
export type CliSpawnImpl = (
  bin: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

function normalizeStaggerCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 按规范化 cwd 维护启动错峰队列：
 * 同 cwd 连续两次 acquire 至少间隔 gapMs，不同 cwd 互不阻塞。
 * 传入 AbortSignal 可取消等待中的定时器。
 */
export class CwdStartStagger {
  private readonly gapMs: number;
  private readonly lastScheduledAt = new Map<string, number>();

  constructor(gapMs = 350) {
    this.gapMs = gapMs;
  }

  acquire(cwd: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Reasonix start stagger aborted'));
    }
    const key = normalizeStaggerCwd(cwd);
    const now = Date.now();
    const prev = this.lastScheduledAt.get(key);
    const targetAt = prev === undefined ? now : Math.max(now, prev + this.gapMs);
    this.lastScheduledAt.set(key, targetAt);
    const delay = targetAt - now;
    if (delay <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        reject(new Error('Reasonix start stagger aborted'));
      };
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delay);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** 原生计量包装器：追踪是否收到真实 Token/cost 指标（steps 不算）与最大步骤数 */
export interface TrackedMetricsCallbacks {
  callbacks: WorkerRunCallbacks;
  hasNativeMetrics: () => boolean;
  maxSteps: () => number;
}

export function createMetricsTracker(callbacks: WorkerRunCallbacks): TrackedMetricsCallbacks {
  let native = false;
  let steps = 0;
  const wrapped: WorkerRunCallbacks = {
    onEvent: (event) => callbacks.onEvent(event),
    onSessionId: (sessionId) => callbacks.onSessionId(sessionId),
    onMetrics: (partial) => {
      if (
        partial.inputTokens !== undefined ||
        partial.outputTokens !== undefined ||
        partial.cachedTokens !== undefined ||
        partial.costUsd !== undefined
      ) {
        native = true;
      }
      if (typeof partial.steps === 'number' && partial.steps > steps) {
        steps = partial.steps;
      }
      callbacks.onMetrics(partial);
    },
  };
  if (callbacks.onModel) {
    wrapped.onModel = (model: string) => callbacks.onModel?.(model);
  }
  return {
    callbacks: wrapped,
    hasNativeMetrics: () => native,
    maxSteps: () => steps,
  };
}

export interface CliCloseContext {
  exitCode: number;
  aborted: boolean;
  stderrText: string;
  hasNativeMetrics: boolean;
  stdoutBytes: number;
  /** v2.2.2：进程终止信号（Node child.on('close') 的 signal，如 SIGKILL / SIGTERM / SIGINT） */
  exitSignal?: string;
}

/** 将 Node 终止信号映射为通用 POSIX 退出码（如 SIGKILL → 137） */
function signalExitCode(signal: string): number | undefined {
  switch (signal.toUpperCase()) {
    case 'SIGKILL':
      return 137;
    case 'SIGTERM':
      return 143;
    case 'SIGINT':
      return 130;
    default:
      return undefined;
  }
}

export interface CliProcessAttemptSpec {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  promptForFallback: string;
  stagger?: CwdStartStagger;
  maxRetries?: number;
  retryDelayMs?: number;
  shouldRetry?: (exitCode: number, stderrText: string) => boolean;
  onRetry?: (attempt: number) => void;
  onLine: (line: string) => void;
  onCloseBeforeResolve?: (ctx: CliCloseContext) => Partial<WorkerRunResult> | void;
  callbacks: WorkerRunCallbacks;
  spawnImpl?: CliSpawnImpl;
  /** 进程标签：用于错误提示（如 Reasonix / Codex CLI） */
  label?: string;
  /** 适配器侧追踪的原生指标状态；缺省由 callbacks 包装检测 */
  hasNativeMetrics?: () => boolean;
  /** 供兜底估算使用的步骤数 */
  getSteps?: () => number;
  /** 供兜底估算使用的最终输出文本 */
  getFallbackOutput?: () => string;
  /** 当前会话 ID（提前返回或 abort 时一并返回） */
  getSessionId?: () => string | undefined;
}

interface CliAttemptOutcome {
  result: WorkerRunResult;
  stderrText: string;
  stdoutBytes: number;
}

const FORCE_KILL_DELAY_MS = 1500;

/**
 * 统一本地 CLI 进程底座：
 * 错峰启动 → spawn → stdout 逐行切分 / stderr 尾缓冲 → 可取消退避重试 → 统一 abort。
 * 进程退出且未收到原生 Token 指标时，自动按字节估算兜底并标记 estimated=true。
 */
export function runCliProcess(spec: CliProcessAttemptSpec): WorkerRunHandle {
  const {
    bin,
    args,
    cwd,
    env,
    promptForFallback,
    stagger,
    maxRetries = 0,
    retryDelayMs = 0,
    shouldRetry,
    onRetry,
    onLine,
    onCloseBeforeResolve,
    callbacks,
    spawnImpl = spawn as CliSpawnImpl,
    label = bin,
  } = spec;

  let aborted = false;
  let currentChild: ChildProcess | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const abortCtrl = new AbortController();

  // 统一追踪指标：即使适配器未提供 hasNativeMetrics，也能从回调中识别原生计量
  let localHasNative = false;
  let localMaxSteps = 0;
  const originalOnMetrics = callbacks.onMetrics;
  callbacks.onMetrics = (partial) => {
    if (
      partial.inputTokens !== undefined ||
      partial.outputTokens !== undefined ||
      partial.cachedTokens !== undefined ||
      partial.costUsd !== undefined
    ) {
      localHasNative = true;
    }
    if (typeof partial.steps === 'number' && partial.steps > localMaxSteps) {
      localMaxSteps = partial.steps;
    }
    originalOnMetrics(partial);
  };
  const nativeDetected = (): boolean => spec.hasNativeMetrics?.() ?? localHasNative;

  const clearForceKill = (): void => {
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
    }
  };

  const killCurrentChild = (): void => {
    const child = currentChild;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // 进程可能已退出
    }
    if (process.platform === 'win32' && child.pid) {
      // Windows 下 Electron 宿主可能派生工具子进程：超时后强制结束整棵进程树，避免孤儿残留
      forceKillTimer = setTimeout(() => {
        forceKillTimer = undefined;
        if (child.exitCode !== null || child.signalCode !== null) return;
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {});
      }, FORCE_KILL_DELAY_MS);
      forceKillTimer.unref?.();
    }
  };

  const earlyAbortResult = (): WorkerRunResult => ({
    exitCode: 130,
    sessionId: spec.getSessionId?.(),
  });

  const waitForRetry = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (aborted || abortCtrl.signal.aborted) {
        resolve(false);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(false);
      };
      timer = setTimeout(() => {
        abortCtrl.signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, retryDelayMs);
      abortCtrl.signal.addEventListener('abort', onAbort, { once: true });
    });

  const spawnOnce = (): Promise<CliAttemptOutcome> =>
    new Promise<CliAttemptOutcome>((resolve) => {
      // 防御性包裹同步 spawn：Windows 在 shell:false 下拉起 .cmd/.bat 会同步抛出 EINVAL，
      // 转换为清晰的中文错误结果，避免晦涩的未处理异常中断流水线。
      const spawned = (() => {
        try {
          return {
            ok: true as const,
            child: spawnImpl(bin, args, {
              cwd,
              env,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            }),
          };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          const detail = err instanceof Error ? err.message : String(err);
          const errorMessage =
            code === 'EINVAL'
              ? `无法启动 ${label}：Windows 禁止在不经过 shell 的情况下直接拉起 .cmd/.bat 文件（EINVAL）。请确认 .cmd 安全解包成功，或通过 *_JS 环境变量（如 REASONIX_JS / CODEX_JS）配置 node + 脚本入口路径。`
              : `无法启动 ${label}: ${detail}`;
          return { ok: false as const, errorMessage };
        }
      })();
      if (!spawned.ok) {
        resolve({
          result: {
            exitCode: 1,
            sessionId: spec.getSessionId?.(),
            error: spawned.errorMessage,
          },
          stderrText: '',
          stdoutBytes: 0,
        });
        return;
      }
      const child = spawned.child;
      currentChild = child;

      let stdoutBuf = '';
      let stderrText = '';
      let stdoutBytes = 0;

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stdoutBytes += chunk.length;
        stdoutBuf += text;
        let nl = stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          onLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
        if (stderrText.length > 8000) stderrText = stderrText.slice(-6000);
      });

      child.on('close', (code, signal) => {
        clearForceKill();
        currentChild = undefined;
        if (stdoutBuf.trim()) {
          onLine(stdoutBuf);
        }
        // v2.2.2：透传进程终止信号，便于失败诊断精确区分“被外部/系统终止”
        const exitSignal =
          typeof signal === 'string' && signal.trim() ? signal.trim() : undefined;
        const exitCode = aborted
          ? 130
          : (code ?? (exitSignal ? (signalExitCode(exitSignal) ?? 1) : 1));
        const closeExtra = onCloseBeforeResolve?.({
          exitCode,
          aborted,
          stderrText,
          hasNativeMetrics: nativeDetected(),
          stdoutBytes,
          ...(exitSignal ? { exitSignal } : {}),
        });
        const extra: Partial<WorkerRunResult> =
          closeExtra !== null && typeof closeExtra === 'object' ? closeExtra : {};
        const result: WorkerRunResult = {
          exitCode,
          ...(exitSignal ? { exitSignal } : {}),
          sessionId: spec.getSessionId?.() ?? extra.sessionId,
          summary: extra.summary,
          error:
            exitCode !== 0 && !aborted
              ? stderrText.trim().slice(-1000) || `${label} exited with code ${exitCode}`
              : undefined,
        };
        if (extra.exitSignal !== undefined) result.exitSignal = extra.exitSignal;
        if (extra.sessionId !== undefined) result.sessionId = extra.sessionId;
        if (extra.summary !== undefined) result.summary = extra.summary;
        if (extra.error !== undefined) result.error = extra.error;
        if (extra.failureDiagnosis !== undefined) {
          result.failureDiagnosis = extra.failureDiagnosis;
        }
        if (extra.metrics !== undefined) result.metrics = extra.metrics;
        if (extra.exitCode !== undefined) result.exitCode = extra.exitCode;
        if (extra.waitingHost !== undefined) result.waitingHost = extra.waitingHost;
        resolve({ result, stderrText, stdoutBytes });
      });

      child.on('error', (err) => {
        clearForceKill();
        currentChild = undefined;
        resolve({
          result: {
            exitCode: 1,
            sessionId: spec.getSessionId?.(),
            error: `无法启动 ${label}: ${err.message}`,
          },
          stderrText,
          stdoutBytes,
        });
      });
    });

  const execute = async (): Promise<WorkerRunResult> => {
    if (stagger) {
      try {
        await stagger.acquire(cwd, abortCtrl.signal);
      } catch {
        return earlyAbortResult();
      }
    }
    if (aborted) return earlyAbortResult();

    let retries = 0;
    for (;;) {
      const outcome = await spawnOnce();
      const canRetry =
        !aborted &&
        outcome.result.exitCode !== 0 &&
        retries < maxRetries &&
        (shouldRetry?.(outcome.result.exitCode, outcome.stderrText) ?? false);
      if (canRetry) {
        retries += 1;
        onRetry?.(retries);
        const waited = await waitForRetry();
        if (!waited) return earlyAbortResult();
        continue;
      }

      // 兜底 Token 估算：无原生指标、未中止、且有输出或成功退出
      const hasOutput = outcome.stdoutBytes > 0 || outcome.result.exitCode === 0;
      if (!nativeDetected() && !aborted && hasOutput) {
        const outputText = spec.getFallbackOutput?.() ?? '';
        const steps = spec.getSteps?.() ?? localMaxSteps;
        const fallback = estimateFallbackMetrics(promptForFallback, outputText, steps);
        callbacks.onMetrics(fallback);
        return {
          ...outcome.result,
          metrics: { ...(outcome.result.metrics ?? {}), ...fallback },
        };
      }
      return outcome.result;
    }
  };

  return {
    promise: execute(),
    abort() {
      if (aborted) return;
      aborted = true;
      abortCtrl.abort();
      clearForceKill();
      killCurrentChild();
    },
  };
}
