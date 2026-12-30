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

export interface DshLaunchSpec {
  bin: string;
  prefixArgs: string[];
  env?: Record<string, string>;
}

/** 解析 dsh 可执行文件：AGENT_SIDECAR_DSH_BIN（旧 PINHAOFAN_DSH_BIN 兜底）> PATH 中的 dsh */
export function resolveDshBin(): { bin: string; prefixArgs: string[] } {
  const envBin = readSidecarEnv('DSH_BIN');
  if (envBin) {
    if (/\.(?:c|m)?js$/i.test(envBin) && fs.existsSync(envBin)) {
      return { bin: process.execPath, prefixArgs: [envBin] };
    }
    return { bin: envBin, prefixArgs: [] };
  }
  if (process.platform === 'win32') {
    // v2.4.1：Windows 下先解析为 PATH 中的真实完整路径；直接返回裸名 'dsh.cmd'
    // 会让 path.win32.dirname 退化为 '.'，导致找不到同安装根目录的 DeepSeek Harness.exe
    const resolved = resolveExecutableOnPath('dsh');
    if (resolved) {
      if (!/\.(?:cmd|bat|exe)$/i.test(resolved)) {
        const cmdVariant = `${resolved}.cmd`;
        if (fs.existsSync(cmdVariant)) {
          return { bin: cmdVariant, prefixArgs: [] };
        }
      }
      return { bin: resolved, prefixArgs: [] };
    }
    return { bin: 'dsh.cmd', prefixArgs: [] };
  }
  return { bin: 'dsh', prefixArgs: [] };
}

/** 判断路径是否存在；兼容 Electron asar 归档内部路径（普通 Node 无法直接 stat asar 内文件） */
function pathExistsIncludingAsar(target: string): boolean {
  try {
    if (fs.existsSync(target)) return true;
  } catch {
    // 忽略异常，继续尝试 asar 归档判定
  }
  const normalized = target.replace(/\\/g, '/');
  const match = /^(.*?\.asar)(?:\/|$)/i.exec(normalized);
  if (match) {
    try {
      return fs.statSync(match[1]).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 把启动目标解析为直连可执行文件（纯函数，导出便于单测）。
 * - 非 .cmd/.bat：原样返回，走原生 spawn(shell: false)。
 * - 已知 dsh .cmd/.bat：绕过 cmd.exe，直接启动 `DeepSeek Harness.exe --expose-internals cli.js`
 *   并注入 ELECTRON_RUN_AS_NODE=1，彻底免疫换行截断、`&`/`|` 注入和 `%VAR%` 展开。
 * - 未知 .cmd/.bat 且无法解析出直连可执行文件：直接抛错拒绝，不再拼 cmd.exe /c。
 */
export function resolveDshLaunch(binPath: string): DshLaunchSpec {
  const trimmed = binPath.trim();
  if (!/\.(?:cmd|bat)$/i.test(trimmed)) {
    return { bin: trimmed, prefixArgs: [] };
  }
  // v2.4.1：裸名（如 'dsh.cmd'）先经 PATH 解析为真实绝对路径，避免 dirname 退化为 '.'
  let targetCmdPath = trimmed;
  if (!path.win32.isAbsolute(trimmed)) {
    const direct = resolveExecutableOnPath(trimmed);
    const fromPath =
      direct && /\.(?:cmd|bat)$/i.test(direct) ? direct : resolveExecutableOnPath('dsh');
    if (fromPath && /\.(?:cmd|bat)$/i.test(fromPath)) {
      targetCmdPath = fromPath;
    }
  }
  const normalized = path.win32.normalize(targetCmdPath);
  const binDir = path.win32.dirname(normalized);
  const exePath = path.win32.resolve(binDir, '..', '..', '..', '..', 'DeepSeek Harness.exe');
  const cliJsPath = path.win32.resolve(
    binDir,
    '..',
    '..',
    '..',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js',
  );
  let exeExists = false;
  try {
    exeExists = fs.statSync(exePath).isFile();
  } catch {
    exeExists = false;
  }
  if (exeExists && pathExistsIncludingAsar(cliJsPath)) {
    return {
      bin: exePath,
      prefixArgs: ['--expose-internals', cliJsPath],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  // v2.4.1：固定相对结构未命中时，尝试通用安全解包（同样严禁经 cmd.exe / shell: true 执行）
  const unwrapped = unwrapWindowsCmd(normalized);
  if (unwrapped.ok) {
    return {
      bin: unwrapped.bin,
      prefixArgs: unwrapped.prefixArgs,
      ...(unwrapped.env ? { env: unwrapped.env } : {}),
    };
  }
  throw new Error(
    `无法解析 dsh 启动目标：未知的 Windows 脚本 ${trimmed}（缺少同相对位置的 DeepSeek Harness.exe 或 cli.js）；为避免命令注入，拒绝经由 cmd.exe 执行。`,
  );
}

/** 将拼好饭权限模式映射为 dsh headless 的真实 `--permission-mode` 取值 */
export function mapDshPermissionMode(
  mode: PermissionMode,
): 'read-only' | 'workspace-write' {
  return mode === 'read-only' ? 'read-only' : 'workspace-write';
}

/**
 * 构造 dsh headless 真实参数（纯函数，导出便于单测）：
 * `dsh --profile headless --json --permission-mode <read-only|workspace-write>
 *      --approval-policy never [--session-id <id>] -- <prompt>`
 * 注意：工作目录由 runCliProcess({ cwd }) 传入，dsh 不存在 `--dir` 参数。
 */
export function buildDshArgs(
  prefixArgs: string[],
  request: Pick<WorkerRunRequest, 'permissionMode' | 'resumeSessionId' | 'prompt'>,
): string[] {
  const args: string[] = [
    ...prefixArgs,
    '--profile',
    'headless',
    '--json',
    '--permission-mode',
    mapDshPermissionMode(request.permissionMode),
    '--approval-policy',
    'never',
  ];
  if (request.resumeSessionId) {
    args.push('--session-id', request.resumeSessionId);
  }
  args.push('--', request.prompt);
  return args;
}

export interface DshParseState {
  sessionId?: string;
  lastAssistantText?: string;
  steps?: number;
  pendingText?: string;
  /** v1.1.0：运行时动态捕获的真实模型原名（含被过滤的 system/init 帧） */
  actualModel?: string;
}

function stringifyValue(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val === null || val === undefined) return '';
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function extractFilePath(input: Record<string, unknown>): string | undefined {
  for (const key of ['file_path', 'filePath', 'path', 'Path', 'target_file', 'filename']) {
    if (typeof input[key] === 'string' && input[key]) {
      return input[key] as string;
    }
  }
  return undefined;
}

function extractText(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim());
      } else if (item && typeof item === 'object') {
        const block = item as Record<string, unknown>;
        if (typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim());
      }
    }
    return parts.join('\n');
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text.trim();
    if (typeof obj.content === 'string') return obj.content.trim();
    return extractText(obj.content);
  }
  return '';
}

function parseMaybeJsonObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed: unknown = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw: val };
    }
  }
  return {};
}

/** 将未刷出的流式增量文本合并输出为一条 assistant_msg 事件 */
export function flushDshBuffers(
  callbacks: WorkerRunCallbacks,
  state: DshParseState,
): void {
  const pending = (state.pendingText ?? '').trim();
  state.pendingText = '';
  if (!pending) return;
  state.lastAssistantText = pending;
  callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text: pending });
}

function handleDshContentBlocks(
  blocks: unknown[],
  callbacks: WorkerRunCallbacks,
  state: DshParseState,
): void {
  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as Record<string, unknown>;
    const bt = String(block.type ?? '').toLowerCase();
    if (bt === 'thinking' || bt === 'reasoning') {
      const chunk = String(block.thinking ?? block.text ?? '').trim();
      if (chunk) callbacks.onEvent({ kind: 'thinking', title: '思考过程', text: chunk });
    } else if (bt === 'tool_use' || bt === 'tool_call' || bt === 'function_call') {
      state.steps = (state.steps ?? 0) + 1;
      callbacks.onMetrics({ steps: state.steps });
      const toolName = String(block.name ?? block.tool_name ?? 'tool');
      const input = parseMaybeJsonObject(block.input ?? block.arguments);
      const filePath = extractFilePath(input);
      callbacks.onEvent({
        kind: 'tool_call',
        toolName,
        filePath,
        title: filePath ? `${toolName} ${path.basename(filePath)}` : toolName,
        text: JSON.stringify(input).slice(0, 600),
      });
    } else if (bt === 'text' && typeof block.text === 'string' && block.text.trim()) {
      const text = block.text.trim();
      state.lastAssistantText = text;
      callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text });
    }
  }
}

/**
 * 在过滤 system/init 帧之前动态捕获真实模型原名（绝不翻译或截断）：
 * 支持 obj.model / data.model / init.model / message.model / usage.model / session.model。
 */
function captureDshModel(
  obj: Record<string, unknown>,
  callbacks: WorkerRunCallbacks,
  state: DshParseState,
): void {
  const candidates: unknown[] = [
    obj.model,
    asPlainRecord(obj.data)?.model,
    asPlainRecord(obj.init)?.model,
    asPlainRecord(obj.message)?.model,
    asPlainRecord(obj.usage)?.model,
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

/** 解析单行 dsh headless 输出（JSON 事件或纯文本）为标准事件（导出以便单元测试） */
export function parseDshOutputLine(
  line: string,
  callbacks: WorkerRunCallbacks,
  state: DshParseState,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  let obj: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      flushDshBuffers(callbacks, state);
      const text = typeof parsed === 'string' ? parsed.trim() || trimmed : trimmed;
      state.lastAssistantText = text;
      callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text });
      return;
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    // 非 JSON 行：纯文本直接作为输出上报
    flushDshBuffers(callbacks, state);
    state.lastAssistantText = trimmed;
    callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text: trimmed });
    return;
  }

  const sid =
    (typeof obj.session_id === 'string' && obj.session_id) ||
    (typeof obj.sessionId === 'string' && obj.sessionId) ||
    (typeof obj.session === 'string' && obj.session) ||
    undefined;
  if (sid && sid !== state.sessionId) {
    state.sessionId = sid;
    callbacks.onSessionId(sid);
  }

  const kind = String(obj.kind ?? obj.type ?? obj.event ?? '').toLowerCase();

  // v1.1.0：在过滤 system/init 等控制帧之前捕获真实模型原名
  captureDshModel(obj, callbacks, state);

  // 过滤协议控制帧与用户提示回显，避免刷屏污染阅读流
  if (
    kind === 'turn_status' ||
    kind === 'turn_started' ||
    kind === 'turn_phase' ||
    kind === 'user_message' ||
    kind === 'stream_attempt' ||
    kind === 'system' ||
    kind === 'init'
  ) {
    return;
  }

  // 提取使用量指标（跨 CLI 统一归一）
  const usageRaw = obj.usage ?? obj.metrics ?? obj.token_usage;
  if (usageRaw && typeof usageRaw === 'object') {
    const partial = extractUsageMetrics(usageRaw as Record<string, unknown>, obj);
    if (partial) callbacks.onMetrics(partial);
    if (kind === 'usage' || kind === 'metrics') {
      flushDshBuffers(callbacks, state);
      return;
    }
  }

  if (kind === 'error' || kind.includes('error') || obj.is_error === true) {
    flushDshBuffers(callbacks, state);
    const errText = stringifyValue(obj.error ?? obj.message ?? obj.result ?? obj.text);
    callbacks.onEvent({
      kind: 'error',
      title: '执行错误',
      text: (errText || trimmed).slice(0, 1000),
    });
    return;
  }

  const isThinkingKind = kind.includes('thinking') || kind.includes('reasoning');
  const thinkingText =
    typeof obj.thinking === 'string'
      ? obj.thinking
      : typeof obj.reasoning_content === 'string'
        ? obj.reasoning_content
        : '';
  if (isThinkingKind || thinkingText) {
    flushDshBuffers(callbacks, state);
    const chunk = (
      thinkingText ||
      (typeof obj.text === 'string'
        ? obj.text
        : typeof obj.delta === 'string'
          ? obj.delta
          : '')
    ).trim();
    if (chunk) callbacks.onEvent({ kind: 'thinking', title: '思考过程', text: chunk });
    // 同时携带正文（text）的混合帧继续向下解析正文；纯思考帧到此为止
    const hasOtherText = thinkingText
      ? typeof obj.text === 'string' && obj.text.trim().length > 0
      : false;
    if (isThinkingKind || !hasOtherText) return;
  }

  if (
    kind.includes('tool_result') ||
    kind.includes('function_result') ||
    kind === 'tool_end' ||
    kind === 'tool_output'
  ) {
    const content = stringifyValue(
      obj.content ?? obj.output ?? obj.result ?? obj.toolResult ?? obj.tool_result,
    );
    const toolName =
      typeof obj.name === 'string'
        ? obj.name
        : typeof obj.tool_name === 'string'
          ? obj.tool_name
          : undefined;
    callbacks.onEvent({
      kind: 'tool_result',
      toolName,
      text: content.slice(0, 800),
    });
    return;
  }

  if (
    kind.includes('tool_call') ||
    kind.includes('tool_use') ||
    kind.includes('function_call') ||
    kind === 'tool_start' ||
    kind === 'tool'
  ) {
    flushDshBuffers(callbacks, state);
    state.steps = (state.steps ?? 0) + 1;
    callbacks.onMetrics({ steps: state.steps });
    const toolObj = (obj.toolCall ?? obj.tool ?? obj.function ?? obj) as Record<
      string,
      unknown
    >;
    const toolName = String(
      toolObj.name ?? obj.name ?? obj.tool_name ?? obj.toolName ?? 'tool',
    );
    const input = parseMaybeJsonObject(
      toolObj.input ?? toolObj.arguments ?? obj.input ?? obj.arguments,
    );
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

  if (
    kind === 'result' ||
    kind === 'final' ||
    kind === 'answer' ||
    kind === 'summary' ||
    kind === 'done' ||
    typeof obj.result === 'string'
  ) {
    flushDshBuffers(callbacks, state);
    const rawResult = obj.result ?? obj.answer ?? obj.summary ?? obj.text ?? obj.content;
    const resultText = extractText(rawResult) || stringifyValue(rawResult);
    const topCost = extractUsageMetrics(undefined, obj);
    if (topCost) callbacks.onMetrics(topCost);
    if (resultText) {
      state.lastAssistantText = resultText;
      callbacks.onEvent({ kind: 'assistant_msg', title: '阶段汇报', text: resultText });
    }
    return;
  }

  // 兼容嵌套 message.content 数组格式
  const msg = obj.message;
  if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
    const msgObj = msg as Record<string, unknown>;
    if (Array.isArray(msgObj.content)) {
      flushDshBuffers(callbacks, state);
      handleDshContentBlocks(msgObj.content as unknown[], callbacks, state);
      return;
    }
  }
  if (Array.isArray(obj.content)) {
    flushDshBuffers(callbacks, state);
    handleDshContentBlocks(obj.content as unknown[], callbacks, state);
    return;
  }

  // 流式文本分片（delta）：聚合后再输出，避免一字一卡
  if (kind.includes('delta') || typeof obj.delta === 'string') {
    const chunk =
      typeof obj.delta === 'string'
        ? obj.delta
        : typeof obj.text === 'string'
          ? obj.text
          : '';
    if (chunk) {
      state.pendingText = (state.pendingText ?? '') + chunk;
      if (
        (state.pendingText.length >= 480 && state.pendingText.includes('\n')) ||
        kind.endsWith('_end') ||
        kind === 'message_end'
      ) {
        flushDshBuffers(callbacks, state);
      }
    } else if (kind.endsWith('_end')) {
      flushDshBuffers(callbacks, state);
    }
    return;
  }

  // 完整文本消息（message / assistant / text / output / content）
  const text = extractText(obj.text ?? obj.message ?? obj.content);
  if (text) {
    flushDshBuffers(callbacks, state);
    state.lastAssistantText = text;
    callbacks.onEvent({ kind: 'assistant_msg', title: '输出', text });
  }
}

/** DeepSeek Harness (dsh) 适配器：headless profile 流式输出解析 */
export class DshAdapter implements WorkerAdapter {
  readonly id = 'dsh';
  readonly displayName = 'DeepSeek Harness (dsh)';
  readonly harness = 'DeepSeek Harness';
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
    const resolved = resolveDshBin();
    const script = resolved.prefixArgs.find((arg) => /\.(?:c|m)?js$/i.test(arg));
    if (script) {
      try {
        if (fs.statSync(script).isFile()) return true;
      } catch {
        // 脚本不存在时继续回退 PATH 扫描
      }
    }
    return Boolean(resolveExecutableOnPath(resolved.bin));
  }

  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
    const resolved = resolveDshBin();
    let launch: DshLaunchSpec;
    try {
      launch = resolveDshLaunch(resolved.bin);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        promise: Promise.resolve({ exitCode: 1, error: message }),
        abort() {},
      };
    }
    const args = buildDshArgs(
      [...resolved.prefixArgs, ...launch.prefixArgs],
      request,
    );

    const state: DshParseState = {
      sessionId: request.resumeSessionId,
      lastAssistantText: '',
      steps: 0,
      pendingText: '',
    };
    const tracker = createMetricsTracker(callbacks);

    return runCliProcess({
      bin: launch.bin,
      args,
      cwd: request.cwd,
      env: { ...process.env, ...launch.env },
      promptForFallback: request.prompt,
      label: 'DeepSeek Harness (dsh)',
      onLine: (line) => parseDshOutputLine(line, tracker.callbacks, state),
      onCloseBeforeResolve: () => {
        flushDshBuffers(tracker.callbacks, state);
        return {
          summary: state.lastAssistantText || undefined,
        };
      },
      callbacks: tracker.callbacks,
      hasNativeMetrics: tracker.hasNativeMetrics,
      getSteps: () => state.steps ?? tracker.maxSteps(),
      getFallbackOutput: () => state.lastAssistantText ?? '',
      getSessionId: () => state.sessionId,
    });
  }
}
