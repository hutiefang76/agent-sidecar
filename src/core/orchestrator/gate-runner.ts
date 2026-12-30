import type {
  AgentEvent,
  GateCheckResult,
  GateKind,
  PipelineRecord,
} from '../../shared/types.js';
import { inferGateKind } from '../../shared/types.js';
import type { GateRunner } from '../gates.js';
import type { PipelineTracer } from '../tracer.js';
import type { RunStore } from '../store.js';
import { summarizeAutonomousGateResults } from './retry-policy.js';

/* ------------------ 0-Token 确定性门禁执行模块（门禁层级 / gateHistory / 输出截断 / 结果事件） ------------------ */

/** 单条 gateHistory 保留的输出片段最大字符数 */
export const GATE_HISTORY_OUTPUT_SNIPPET_MAX_CHARS = 300;
/** 门禁失败事件落盘的输出尾部最大字符数 */
export const GATE_EVENT_OUTPUT_TAIL_MAX_CHARS = 800;
/** gateHistory 最多保留的最近记录数 */
export const GATE_HISTORY_LIMIT = 200;

export type GateEventInput = Omit<
  AgentEvent,
  'seq' | 'ts' | 'pipelineId' | 'agentId'
>;

/** 执行 0-Token 门禁所需的最小上下文（由 OrchestratorService 注入） */
export interface GateRunnerContext {
  store: RunStore;
  gateRunner: GateRunner;
  tracer: PipelineTracer;
  requirePipeline(id: string): PipelineRecord;
  traceIdFor(pipelineId: string): string;
  emitEvent(
    pipelineId: string,
    agentId: string,
    partial: GateEventInput,
  ): AgentEvent;
}

export interface RunGateInput {
  pipelineId: string;
  name: string;
  command: string;
  /** v2.2.0：显式声明门禁分层（build / regression / functional / check）；不传时按名称与命令自动推断 */
  kind?: GateKind;
  timeoutMs?: number;
  /** v1.0.0 DAG：该次门禁依赖的前置节点 ID（通常为触发门禁的子 Agent） */
  parentNodeIds?: string[];
  /** v1.2.0：显式声明该门禁检查哪些 Agent 的产出（与 parentNodeIds 兼容合并，用于 DAG 真实连线） */
  targetAgentIds?: string[];
}

/** 门禁层级推断：优先显式声明，缺省按名称与命令自动推断 */
export function resolveGateKind(
  name: string,
  command: string,
  explicit?: GateKind,
): GateKind {
  return inferGateKind(name, command, explicit);
}

/** 输出截断：仅保留末尾 maxChars 个字符（超长时截断头部，保留最接近失败现场的输出） */
export function truncateGateOutput(
  text: string | undefined,
  maxChars: number,
): string {
  const raw = typeof text === 'string' ? text : '';
  if (maxChars <= 0) return '';
  if (raw.length <= maxChars) return raw;
  return raw.slice(-maxChars);
}

/** 归一化门禁目标 Agent ID 列表（兼容合并 targetAgentIds 与 parentNodeIds，去重去空白） */
export function resolveGateTargetAgentIds(
  input: Pick<RunGateInput, 'targetAgentIds' | 'parentNodeIds'>,
): string[] {
  return Array.from(
    new Set(
      [...(input.targetAgentIds ?? []), ...(input.parentNodeIds ?? [])]
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );
}

/** 维护 pipeline.gateHistory：追加本次门禁记录并限制最多保留最近 GATE_HISTORY_LIMIT 条 */
export function recordGateHistory(
  pipeline: PipelineRecord,
  input: RunGateInput,
  result: GateCheckResult,
  gateKind: GateKind,
  targetAgentIds: string[],
): void {
  const gateHistoryEntry: NonNullable<PipelineRecord['gateHistory']>[number] = {
    id: result.id,
    command: input.command,
    kind: gateKind,
    passed: result.passed,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    ...(result.outputTail
      ? {
          outputSnippet: truncateGateOutput(
            result.outputTail,
            GATE_HISTORY_OUTPUT_SNIPPET_MAX_CHARS,
          ),
        }
      : {}),
    ...(targetAgentIds.length > 0
      ? { targetAgentIds: [...targetAgentIds] }
      : {}),
    ts: result.ts || new Date().toISOString(),
  };
  const nextGateHistory = [...(pipeline.gateHistory ?? []), gateHistoryEntry];
  pipeline.gateHistory =
    nextGateHistory.length > GATE_HISTORY_LIMIT
      ? nextGateHistory.slice(-GATE_HISTORY_LIMIT)
      : nextGateHistory;
}

/** 门禁结果事件落盘（失败时仅落盘截断后的输出尾部） */
export function recordGateResultEvent(
  ctx: GateRunnerContext,
  pipeline: PipelineRecord,
  result: GateCheckResult,
): void {
  const anchorAgentId = pipeline.agentIds[pipeline.agentIds.length - 1] ?? 'system';
  ctx.emitEvent(pipeline.id, anchorAgentId, {
    kind: 'gate_result',
    title: `${result.passed ? 'PASS' : 'FAIL'} 门禁: ${result.name}`,
    text: result.passed
      ? `命令通过 (${Math.round(result.durationMs / 1000)}s)`
      : truncateGateOutput(result.outputTail, GATE_EVENT_OUTPUT_TAIL_MAX_CHARS),
    data: { exitCode: result.exitCode, durationMs: result.durationMs },
  });
}

/** 执行 0-Token 确定性门禁（编译 / 单测 / Lint） */
export async function runGateWithContext(
  ctx: GateRunnerContext,
  input: RunGateInput,
): Promise<GateCheckResult> {
  const pipeline = ctx.requirePipeline(input.pipelineId);
  const gateKind = resolveGateKind(input.name, input.command, input.kind);
  const targetAgentIds = resolveGateTargetAgentIds(input);
  const gateSpan = ctx.tracer.enabled
    ? ctx.tracer.startSpan({
        traceId: ctx.traceIdFor(pipeline.id),
        kind: 'gate',
        name: `门禁 · ${input.name}`,
        pipelineId: pipeline.id,
        ...(pipeline.hostConversationId
          ? { hostConversationId: pipeline.hostConversationId }
          : {}),
        attributes: { command: input.command },
      })
    : undefined;
  let result: GateCheckResult;
  try {
    result = await ctx.gateRunner.run({
      name: input.name,
      command: input.command,
      cwd: pipeline.cwd,
      timeoutMs: input.timeoutMs,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.tracer.finishSpan(gateSpan, {
      status: 'error',
      attributes: { gateName: input.name, error: message.slice(0, 200) },
    });
    throw err;
  }
  if (targetAgentIds.length > 0) {
    result = { ...result, targetAgentIds: [...targetAgentIds] };
  }
  result = { ...result, kind: gateKind };
  pipeline.gates.push(result);
  recordGateHistory(pipeline, input, result, gateKind, targetAgentIds);
  pipeline.updatedAt = new Date().toISOString();
  ctx.store.savePipeline(pipeline);

  ctx.tracer.finishSpan(gateSpan, {
    status: result.passed ? 'ok' : 'error',
    attributes: {
      gateName: result.name,
      exitCode: result.exitCode,
      passed: result.passed,
      durationMs: result.durationMs,
    },
  });

  recordGateResultEvent(ctx, pipeline, result);
  return result;
}

/** 依次执行自治闭环门禁并汇总结果（未配置门禁视为通过） */
export async function runAutonomousGatesBatch(
  ctx: GateRunnerContext,
  pipelineId: string,
  gates: Array<{ name: string; command: string }>,
  parentAgentId?: string,
): Promise<{
  passed: boolean;
  failureTail: string;
  passedSummary: string;
  passedGateNodeIds: string[];
  failedGateNodeIds: string[];
}> {
  if (gates.length === 0) {
    return {
      passed: true,
      failureTail: '',
      passedSummary: '未配置门禁且实现子 Agent 已成功完成',
      passedGateNodeIds: [],
      failedGateNodeIds: [],
    };
  }
  const results: GateCheckResult[] = [];
  for (const gate of gates) {
    const result = await runGateWithContext(ctx, {
      pipelineId,
      name: gate.name,
      command: gate.command,
      ...(parentAgentId
        ? { parentNodeIds: [parentAgentId], targetAgentIds: [parentAgentId] }
        : {}),
    });
    results.push(result);
  }
  return summarizeAutonomousGateResults(results);
}
