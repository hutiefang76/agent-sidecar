import fs from 'node:fs';
import path from 'node:path';
import type { PermissionMode } from '../shared/types.js';
import { readSidecarEnv } from '../shared/env.js';
import type {
  WorkerAdapter,
  WorkerRunCallbacks,
  WorkerRunHandle,
  WorkerRunRequest,
} from './registry.js';
import { createMetricsTracker, runCliProcess } from './cli-runner.js';
import { extractUsageMetrics } from './usage-normalizer.js';
import { resolveExecutableOnPath } from './probe.js';
import { unwrapWindowsCmd } from './cmd-unwrap.js';
import { asPlainRecord, normalizeCapturedModel } from '../core/naming.js';
import { readCodexSessionModel } from '../core/host-probe.js';

function mapCodexSandbox(mode: PermissionMode): string {
  switch (mode) {
    case 'read-only':
      return 'read-only';
    case 'accept-edits':
    case 'workspace-write':
    case 'auto':
      return 'workspace-write';
  }
}

function resolveCodexEntry(): { bin: string; prefixArgs: string[]; error?: string } {
  const customJs = readSidecarEnv('CODEX_JS');
  if (customJs && fs.existsSync(customJs)) {
    return { bin: process.execPath, prefixArgs: [customJs] };
  }
  if (process.platform === 'win32') {
    // v2.1.0：Windows Node 24 下 spawn('*.cmd', { shell: false }) 会报 EINVAL，
    // 与 reasonix.ts 保持一致：安全解包 codex.cmd 为直连 exe / node + 脚本入口
    const resolved = resolveExecutableOnPath('codex');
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
        '@openai',
        'codex',
        'bin',
        'codex.js',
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
          error: `无法启动 Codex CLI：Windows 禁止直接拉起 .cmd/.bat（${cmdCandidate}），且安全解包失败：${unwrapError} 请配置环境变量 CODEX_JS 指向 codex 脚本入口（node + 脚本路径）或安装 .exe 版本。`,
        };
      }
    }
    return { bin: 'codex.cmd', prefixArgs: [] };
  }
  return {
    bin: 'codex',
    prefixArgs: [],
  };
}

/** 构造 `codex exec ...` 参数（纯函数，导出便于单测） */
export function buildCodexArgs(
  prefixArgs: string[],
  request: Pick<
    WorkerRunRequest,
    'cwd' | 'permissionMode' | 'modelConfig' | 'resumeSessionId' | 'prompt'
  >,
): string[] {
  const args: string[] = [
    ...prefixArgs,
    'exec',
    '--json',
    '-C',
    request.cwd,
    '-s',
    mapCodexSandbox(request.permissionMode),
    // 非交互 exec 默认关闭审批：避免全局 approval_policy="on-request" 导致工具调用被立即拒绝
    '-c',
    'approval_policy="never"',
  ];

  if (request.modelConfig.model && request.modelConfig.model !== 'default') {
    args.push('-m', request.modelConfig.model);
  }
  if (request.modelConfig.reasoningEffort) {
    args.push(
      '-c',
      `model_reasoning_effort="${request.modelConfig.reasoningEffort}"`,
    );
  }

  const useReview = Boolean(request.modelConfig.extra?.useReviewSubcommand);
  if (request.resumeSessionId) {
    args.push('resume', request.resumeSessionId, request.prompt);
  } else if (useReview) {
    args.push('review', request.prompt);
  } else {
    args.push(request.prompt);
  }
  return args;
}

/** v1.1.0：Codex 流解析状态（actualModel 可选，向后兼容旧调用方） */
export interface CodexParseState {
  sessionId?: string;
  lastAssistantText: string;
  steps: number;
  /** 运行时动态捕获的真实模型原名 */
  actualModel?: string;
}

/** 从 codex --json 帧中动态捕获真实模型原名（不翻译、不截断） */
function captureCodexModel(
  obj: Record<string, unknown>,
  callbacks: WorkerRunCallbacks,
  state: CodexParseState,
): void {
  const candidates: unknown[] = [
    obj.model,
    asPlainRecord(obj.thread)?.model,
    asPlainRecord(obj.item)?.model,
    asPlainRecord(obj.session)?.model,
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

/** 从 Codex rollout 文件头部 session_meta 兜底读取真实模型原名（静默失败） */
function fallbackCodexModelFromRollout(
  sessionId: string | undefined,
  callbacks: WorkerRunCallbacks,
  state: CodexParseState,
  force = false,
): void {
  if (!sessionId || (state.actualModel && !force)) return;
  try {
    const model = readCodexSessionModel(sessionId);
    if (!model) return;
    if (state.actualModel !== model || force) {
      state.actualModel = model;
      callbacks.onModel?.(model);
    }
  } catch {
    // 只读兜底，绝不因读取失败影响执行
  }
}

/** 解析单行 `codex exec --json` 事件为标准 AgentEvent（导出便于单测） */
export function parseCodexJsonLine(
  line: string,
  callbacks: WorkerRunCallbacks,
  state: CodexParseState,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    callbacks.onEvent({ kind: 'assistant_msg', text: trimmed });
    return;
  }

  captureCodexModel(obj, callbacks, state);

  const type = String(obj.type ?? '');
  if (type === 'thread.started' && typeof obj.thread_id === 'string') {
    state.sessionId = obj.thread_id;
    callbacks.onSessionId(obj.thread_id);
    // 流帧未给出真实模型时，轻量从 rollout 文件头部 session_meta 兜底解析
    fallbackCodexModelFromRollout(obj.thread_id, callbacks, state);
    return;
  }

  if (type === 'turn.completed') {
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (usage) {
      const partial = extractUsageMetrics(usage, obj) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
      };
      callbacks.onMetrics({ ...partial, steps: state.steps });
    }
    return;
  }

  if (type === 'item.started' || type === 'item.completed') {
    const item = obj.item as Record<string, unknown> | undefined;
    if (!item) return;
    const itemType = String(item.type ?? '');

    if (itemType === 'reasoning') {
      const text = String(item.text ?? '').trim();
      if (text) callbacks.onEvent({ kind: 'thinking', text });
      return;
    }

    if (itemType === 'command_execution') {
      if (type === 'item.started') {
        state.steps += 1;
        callbacks.onMetrics({ steps: state.steps });
        callbacks.onEvent({
          kind: 'tool_call',
          toolName: 'shell',
          title: `Shell: ${String(item.command ?? '').slice(0, 80)}`,
          text: String(item.command ?? ''),
        });
      } else {
        callbacks.onEvent({
          kind: 'tool_result',
          toolName: 'shell',
          title: `exit=${String(item.exit_code ?? 0)}`,
          text: String(item.aggregated_output ?? '').slice(0, 800),
        });
      }
      return;
    }

    if (itemType === 'file_change') {
      state.steps += 1;
      callbacks.onMetrics({ steps: state.steps });
      const changes = Array.isArray(item.changes)
        ? (item.changes as Array<Record<string, unknown>>)
        : [];
      const firstPath =
        changes.length > 0 && typeof changes[0].path === 'string'
          ? changes[0].path
          : undefined;
      callbacks.onEvent({
        kind: 'tool_call',
        toolName: 'file_change',
        filePath: firstPath,
        title: firstPath ? `Edit ${path.basename(firstPath)}` : 'File Change',
        text: changes.map((c) => `${c.kind ?? 'M'} ${c.path ?? ''}`).join('\n'),
      });
      return;
    }

    if (itemType === 'agent_message') {
      const text = String(item.text ?? '').trim();
      if (text) {
        state.lastAssistantText = text;
        callbacks.onEvent({ kind: 'assistant_msg', text });
      }
      return;
    }
  }

  if (type === 'error' || type === 'turn.failed') {
    const errMsg = String(
      (obj.error as Record<string, unknown> | undefined)?.message ??
        obj.message ??
        trimmed,
    );
    callbacks.onEvent({ kind: 'error', text: errMsg.slice(0, 1000) });
  }
}

/** OpenAI Codex CLI 适配器：原生 --json 事件流 / resume 续跑 / review 审核 / 思考深度 */
export class CodexAdapter implements WorkerAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';
  readonly harness = 'Codex CLI';
  readonly executionMode = 'local' as const;
  readonly capabilities = {
    streaming: true,
    resume: true,
    review: true,
    metrics: true,
    thinking: true,
  };

  /** 本机快速可用性自检（纯文件系统 PATH 扫描，不启子进程）：不可用时由编排器惰性探测回退 CLI */
  isAvailable(): boolean {
    const extras: string[] = [];
    const envJs = readSidecarEnv('CODEX_JS');
    if (envJs) extras.push(envJs);
    return Boolean(resolveExecutableOnPath('codex', extras));
  }

  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
    const entry = resolveCodexEntry();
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
    const args = buildCodexArgs(prefixArgs, request);

    const state: CodexParseState = {
      sessionId: request.resumeSessionId,
      lastAssistantText: '',
      steps: 0,
    };
    const tracker = createMetricsTracker(callbacks);

    return runCliProcess({
      bin,
      args,
      cwd: request.cwd,
      // 透传完整进程环境（含用户本机登录态所在的 CODEX_HOME），确保复用既有 Codex 登录
      env: { ...process.env },
      promptForFallback: request.prompt,
      label: 'Codex CLI',
      onLine: (line) => parseCodexJsonLine(line, tracker.callbacks, state),
      onCloseBeforeResolve: () => {
        // 结束前仍未捕获到模型名时，再尝试从 rollout 头部 session_meta 兜底解析一次
        fallbackCodexModelFromRollout(state.sessionId, tracker.callbacks, state);
        return {
          summary: state.lastAssistantText || undefined,
        };
      },
      callbacks: tracker.callbacks,
      hasNativeMetrics: tracker.hasNativeMetrics,
      getSteps: () => state.steps || tracker.maxSteps(),
      getFallbackOutput: () => state.lastAssistantText,
      getSessionId: () => state.sessionId,
    });
  }
}
