import crypto from 'node:crypto';
import { TELEMETRY_SCHEMA_VERSION, type TraceSpan } from '../shared/types.js';
import type { RunStore } from './store.js';

export type SpanResultStatus = 'ok' | 'error' | 'aborted';

/**
 * 0-Token 链路追踪器：
 * - 可关闭总控：isEnabled() 返回 false 时所有方法立即 no-op（零写入、零计算）；
 * - 同一 spanId 先落盘 running，结束时再追加合并状态，读侧按 spanId 取最新。
 */
export class PipelineTracer {
  constructor(
    private readonly store: RunStore,
    private readonly isEnabled: () => boolean,
  ) {}

  /** 当前是否开启追踪（供编排器决定是否做额外上下文读取，关闭时零开销） */
  get enabled(): boolean {
    return this.isEnabled();
  }

  startSpan(
    input: Omit<TraceSpan, 'spanId' | 'startedAt' | 'status'>,
  ): TraceSpan | undefined {
    if (!this.isEnabled()) return undefined;
    const span: TraceSpan = {
      ...input,
      spanId: `sp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      startedAt: new Date().toISOString(),
      status: 'running',
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.store.appendTraceSpan(span);
    return span;
  }

  finishSpan(
    span: TraceSpan | undefined,
    result: {
      status: SpanResultStatus;
      attributes?: Record<string, string | number | boolean>;
    },
  ): void {
    if (!span || !this.isEnabled()) return;
    const endedAtMs = Date.now();
    const startedAtMs = Date.parse(span.startedAt);
    const durationMs = Number.isFinite(startedAtMs)
      ? Math.max(0, endedAtMs - startedAtMs)
      : 0;
    const finished: TraceSpan = {
      ...span,
      status: result.status,
      endedAt: new Date(endedAtMs).toISOString(),
      durationMs,
      ...(result.attributes || span.attributes
        ? { attributes: { ...(span.attributes ?? {}), ...(result.attributes ?? {}) } }
        : {}),
      schemaVersion: span.schemaVersion ?? TELEMETRY_SCHEMA_VERSION,
    };
    this.store.appendTraceSpan(finished);
  }

  /** 记录瞬时事件 Span（如 escalation 升级跃迁），关闭时直接 no-op */
  recordInstantSpan(
    input: Omit<TraceSpan, 'spanId' | 'startedAt' | 'endedAt' | 'durationMs'>,
  ): void {
    if (!this.isEnabled()) return;
    const now = new Date().toISOString();
    const span: TraceSpan = {
      ...input,
      spanId: `sp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.store.appendTraceSpan(span);
  }
}
