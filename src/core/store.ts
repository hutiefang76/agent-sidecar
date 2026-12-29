import fs from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  AgentRunRecord,
  BossSessionState,
  InboxMessage,
  PipelineRecord,
  TraceSpan,
  WorkbenchConfig,
} from '../shared/types.js';
import { TELEMETRY_SCHEMA_VERSION } from '../shared/types.js';
import { resolveSidecarDataDir } from '../shared/paths.js';
import {
  createDefaultConfig,
  DEFAULT_TELEMETRY,
  normalizeRetention,
  normalizeRetryPolicy,
  normalizeRuntime,
  normalizeTelemetry,
} from './defaults.js';

/** 存储层抽象接口（开闭原则：后续可无缝替换为 SQLite / 远端同步而不动核心编排器） */
export interface RunStore {
  readonly dataDir: string;
  loadConfig(): WorkbenchConfig;
  saveConfig(config: WorkbenchConfig): void;
  listPipelines(): PipelineRecord[];
  getPipeline(pipelineId: string): PipelineRecord | undefined;
  savePipeline(pipeline: PipelineRecord): void;
  listAgents(pipelineId?: string): AgentRunRecord[];
  getAgent(agentId: string): AgentRunRecord | undefined;
  saveAgent(agent: AgentRunRecord): void;
  appendEvent(event: Omit<AgentEvent, 'seq'>): AgentEvent;
  listEvents(pipelineId: string, sinceSeq?: number, limit?: number): AgentEvent[];
  /** 按子 Agent 均衡采样事件，避免多 Agent 流水线中早期节点的事件流被尾部截断清零 */
  listBalancedEvents?(
    pipelineId: string,
    perAgentLimit?: number,
    maxTotal?: number,
  ): AgentEvent[];
  appendInbox(message: InboxMessage): void;
  updateInbox(pipelineId: string, message: InboxMessage): void;
  listInbox(pipelineId: string, agentId?: string): InboxMessage[];
  appendTraceSpan(span: TraceSpan): void;
  listTraceSpans(pipelineId: string, limit?: number): TraceSpan[];
  writePipelineSummary(pipelineId: string, markdown: string): string;
  readPipelineSummary(pipelineId: string): string | undefined;
  writeBossMemory(pipelineId: string, markdown: string): string;
  readBossMemory(pipelineId: string): string | undefined;
  saveBossState(pipelineId: string, state: BossSessionState): void;
  loadBossState(pipelineId: string): BossSessionState | undefined;
  deletePipelineDir(pipelineId: string): number;
  prunePipelineLogs(pipelineId: string): number;
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function readJsonlSafe<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed) as T);
    } catch {
      // 跳过异常半行，保证容错
    }
  }
  return rows;
}

function directorySizeBytes(dir: string): number {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += directorySizeBytes(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    } catch {
      // 单个条目异常不影响整体估算
    }
  }
  return total;
}

/** 轻量纯文件 JSONL 存储实现（零数据库依赖、断电不丢、多进程可读） */
export class JsonlRunStore implements RunStore {
  readonly dataDir: string;
  private readonly seqByPipeline = new Map<string, number>();

  constructor(dataDir?: string) {
    // v2.0.0：显式入参 > AGENT_SIDECAR_DATA_DIR/PINHAOFAN_DATA_DIR > 新默认目录 > 旧数据目录无损沿用
    this.dataDir = resolveSidecarDataDir(dataDir);
    ensureDir(this.dataDir);
    ensureDir(this.runsDir());
  }

  private configPath(): string {
    return path.join(this.dataDir, 'config.json');
  }

  private runsDir(): string {
    return path.join(this.dataDir, 'runs');
  }

  private pipelineDir(pipelineId: string): string {
    return path.join(this.runsDir(), pipelineId);
  }

  private agentsDir(pipelineId: string): string {
    return path.join(this.pipelineDir(pipelineId), 'agents');
  }

  private eventsPath(pipelineId: string): string {
    return path.join(this.pipelineDir(pipelineId), 'events.jsonl');
  }

  private inboxPath(pipelineId: string): string {
    return path.join(this.pipelineDir(pipelineId), 'inbox.jsonl');
  }

  private tracesPath(pipelineId: string): string {
    return path.join(this.pipelineDir(pipelineId), 'traces.jsonl');
  }

  private summaryPath(pipelineId: string): string {
    return path.join(this.pipelineDir(pipelineId), 'summary.md');
  }

  /** 路径安全：拒绝空值、路径穿越与非法文件名字符，并确保最终文件位于 runs/<pipelineId>/ 内 */
  private resolveSafePipelineFile(pipelineId: string, filename: string): string {
    const id = typeof pipelineId === 'string' ? pipelineId.trim() : '';
    if (
      !id ||
      id === '.' ||
      id === '..' ||
      id.includes('..') ||
      /[\\/:*?"<>|\u0000]/.test(id)
    ) {
      throw new Error(`非法流水线 ID: ${String(pipelineId)}`);
    }
    const runsRoot = path.resolve(this.runsDir());
    const target = path.resolve(runsRoot, id, filename);
    if (!target.startsWith(`${runsRoot}${path.sep}`)) {
      throw new Error(`非法流水线路径: ${String(pipelineId)}`);
    }
    return target;
  }

  private bossMemoryPath(pipelineId: string): string {
    return this.resolveSafePipelineFile(pipelineId, 'boss-memory.md');
  }

  private bossStatePath(pipelineId: string): string {
    return this.resolveSafePipelineFile(pipelineId, 'boss-state.json');
  }

  loadConfig(): WorkbenchConfig {
    const existing = readJsonSafe<WorkbenchConfig>(this.configPath());
    if (existing && Array.isArray(existing.roles) && Array.isArray(existing.profiles)) {
      // 向后兼容旧 config.json：缺失字段补齐默认值，且保留已保存的 false 布尔值
      return {
        ...existing,
        telemetry: {
          ...normalizeTelemetry(existing.telemetry),
          // 旧配置缺失 supervisorEnabled 时默认开启；显式保存的 false 绝不覆盖
          supervisorEnabled:
            existing.telemetry?.supervisorEnabled ??
            DEFAULT_TELEMETRY.supervisorEnabled ??
            true,
        },
        retention: normalizeRetention(existing.retention),
        runtime: normalizeRuntime(existing.runtime),
        retryPolicy: normalizeRetryPolicy(existing.retryPolicy),
        ...(Array.isArray(existing.openaiCompatAgents)
          ? { openaiCompatAgents: existing.openaiCompatAgents }
          : {}),
        schemaVersion: existing.schemaVersion ?? TELEMETRY_SCHEMA_VERSION,
      };
    }
    const defaults: WorkbenchConfig = {
      ...createDefaultConfig(),
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
    };
    this.saveConfig(defaults);
    return defaults;
  }

  saveConfig(config: WorkbenchConfig): void {
    writeJsonAtomic(this.configPath(), {
      ...config,
      schemaVersion: config.schemaVersion ?? TELEMETRY_SCHEMA_VERSION,
    });
  }

  listPipelines(): PipelineRecord[] {
    if (!fs.existsSync(this.runsDir())) return [];
    const results: PipelineRecord[] = [];
    for (const entry of fs.readdirSync(this.runsDir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = readJsonSafe<PipelineRecord>(
        path.join(this.runsDir(), entry.name, 'pipeline.json'),
      );
      if (p) results.push(p);
    }
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getPipeline(pipelineId: string): PipelineRecord | undefined {
    return readJsonSafe<PipelineRecord>(
      path.join(this.pipelineDir(pipelineId), 'pipeline.json'),
    );
  }

  savePipeline(pipeline: PipelineRecord): void {
    writeJsonAtomic(
      path.join(this.pipelineDir(pipeline.id), 'pipeline.json'),
      pipeline,
    );
  }

  listAgents(pipelineId?: string): AgentRunRecord[] {
    const pipelineIds = pipelineId
      ? [pipelineId]
      : this.listPipelines().map((p) => p.id);
    const out: AgentRunRecord[] = [];
    for (const pid of pipelineIds) {
      const dir = this.agentsDir(pid);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.json')) continue;
        const a = readJsonSafe<AgentRunRecord>(path.join(dir, file));
        if (a) out.push(a);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getAgent(agentId: string): AgentRunRecord | undefined {
    for (const p of this.listPipelines()) {
      const candidate = readJsonSafe<AgentRunRecord>(
        path.join(this.agentsDir(p.id), `${agentId}.json`),
      );
      if (candidate) return candidate;
    }
    return undefined;
  }

  saveAgent(agent: AgentRunRecord): void {
    writeJsonAtomic(
      path.join(this.agentsDir(agent.pipelineId), `${agent.id}.json`),
      agent,
    );
  }

  private nextSeq(pipelineId: string): number {
    let current = this.seqByPipeline.get(pipelineId);
    if (current === undefined) {
      const existing = readJsonlSafe<AgentEvent>(this.eventsPath(pipelineId));
      current = existing.length > 0 ? existing[existing.length - 1].seq : 0;
    }
    const next = current + 1;
    this.seqByPipeline.set(pipelineId, next);
    return next;
  }

  appendEvent(event: Omit<AgentEvent, 'seq'>): AgentEvent {
    const full: AgentEvent = {
      ...event,
      seq: this.nextSeq(event.pipelineId),
      schemaVersion: event.schemaVersion ?? TELEMETRY_SCHEMA_VERSION,
    };
    const file = this.eventsPath(event.pipelineId);
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, JSON.stringify(full) + '\n', 'utf8');
    return full;
  }

  listEvents(pipelineId: string, sinceSeq = 0, limit = 500): AgentEvent[] {
    const all = readJsonlSafe<AgentEvent>(this.eventsPath(pipelineId));
    const filtered = sinceSeq > 0 ? all.filter((e) => e.seq > sinceSeq) : all;
    if (filtered.length <= limit) return filtered;
    return filtered.slice(filtered.length - limit);
  }

  listBalancedEvents(
    pipelineId: string,
    perAgentLimit = 120,
    maxTotal = 800,
  ): AgentEvent[] {
    const all = readJsonlSafe<AgentEvent>(this.eventsPath(pipelineId));
    if (all.length <= maxTotal) return all;
    const buckets = new Map<string, AgentEvent[]>();
    for (const ev of all) {
      const key = ev.agentId || '__pipeline__';
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push(ev);
    }
    const bucketCap = Math.max(
      20,
      Math.min(perAgentLimit, Math.floor(maxTotal / Math.max(1, buckets.size))),
    );
    const merged: AgentEvent[] = [];
    for (const list of buckets.values()) {
      const slice = list.length > bucketCap ? list.slice(list.length - bucketCap) : list;
      merged.push(...slice);
    }
    merged.sort((a, b) => a.seq - b.seq);
    return merged;
  }

  appendInbox(message: InboxMessage): void {
    const file = this.inboxPath(message.pipelineId);
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, JSON.stringify(message) + '\n', 'utf8');
  }

  updateInbox(pipelineId: string, message: InboxMessage): void {
    const file = this.inboxPath(pipelineId);
    const all = readJsonlSafe<InboxMessage>(file);
    const next = all.map((m) => (m.id === message.id ? message : m));
    ensureDir(path.dirname(file));
    const content = next.map((m) => JSON.stringify(m)).join('\n') + (next.length ? '\n' : '');
    const tmpPath = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, file);
  }

  listInbox(pipelineId: string, agentId?: string): InboxMessage[] {
    const all = readJsonlSafe<InboxMessage>(this.inboxPath(pipelineId));
    return agentId ? all.filter((m) => m.agentId === agentId) : all;
  }

  appendTraceSpan(span: TraceSpan): void {
    const file = this.tracesPath(span.pipelineId);
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, JSON.stringify(span) + '\n', 'utf8');
  }

  listTraceSpans(pipelineId: string, limit = 500): TraceSpan[] {
    const rows = readJsonlSafe<TraceSpan>(this.tracesPath(pipelineId));
    // 相同 spanId 多次落盘（started -> finished）取最新一条状态合并
    const merged = new Map<string, TraceSpan>();
    for (const row of rows) {
      if (!row || typeof row.spanId !== 'string') continue;
      merged.set(row.spanId, row);
    }
    const ordered = Array.from(merged.values()).sort((a, b) =>
      a.startedAt.localeCompare(b.startedAt),
    );
    if (limit > 0 && ordered.length > limit) {
      return ordered.slice(ordered.length - limit);
    }
    return ordered;
  }

  writePipelineSummary(pipelineId: string, markdown: string): string {
    const file = this.summaryPath(pipelineId);
    ensureDir(path.dirname(file));
    const tmpPath = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, markdown, 'utf8');
    fs.renameSync(tmpPath, file);
    return path.resolve(file);
  }

  readPipelineSummary(pipelineId: string): string | undefined {
    const file = this.summaryPath(pipelineId);
    if (!fs.existsSync(file)) return undefined;
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }

  writeBossMemory(pipelineId: string, markdown: string): string {
    const file = this.bossMemoryPath(pipelineId);
    ensureDir(path.dirname(file));
    const content = typeof markdown === 'string' ? markdown : String(markdown ?? '');
    const tmpPath = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, file);
    return path.resolve(file);
  }

  readBossMemory(pipelineId: string): string | undefined {
    try {
      const file = this.bossMemoryPath(pipelineId);
      if (!fs.existsSync(file)) return undefined;
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }

  /**
   * 写入内部主 Agent 会话状态（boss-state.json 路径与格式保持向后兼容，绝不删旧文件）；
   * 与 boss-memory.md 双写并行，旧数据读取路径不变。
   */
  saveBossState(pipelineId: string, state: BossSessionState): void {
    const file = this.bossStatePath(pipelineId);
    writeJsonAtomic(file, { ...state, pipelineId });
  }

  /**
   * 读取内部主 Agent 会话状态：无缝兼容历史 boss-state.json（缺字段自动补齐，不抛异常、不改写旧文件）。
   */
  loadBossState(pipelineId: string): BossSessionState | undefined {
    try {
      const file = this.bossStatePath(pipelineId);
      const data = readJsonSafe<BossSessionState>(file);
      if (!data || typeof data !== 'object') return undefined;
      if (typeof data.status !== 'string' || !Array.isArray(data.messages)) {
        return undefined;
      }
      return {
        ...data,
        pipelineId: data.pipelineId || pipelineId,
        messages: data.messages,
      };
    } catch {
      return undefined;
    }
  }

  deletePipelineDir(pipelineId: string): number {
    const dir = this.pipelineDir(pipelineId);
    if (!fs.existsSync(dir)) return 0;
    const bytes = directorySizeBytes(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    this.seqByPipeline.delete(pipelineId);
    return bytes;
  }

  prunePipelineLogs(pipelineId: string): number {
    let freed = 0;
    let deleted = false;
    for (const file of [this.eventsPath(pipelineId), this.tracesPath(pipelineId)]) {
      try {
        if (!fs.existsSync(file)) continue;
        freed += fs.statSync(file).size;
        fs.unlinkSync(file);
        deleted = true;
      } catch {
        // 单个日志删除失败不影响另一个
      }
    }
    if (deleted) this.seqByPipeline.delete(pipelineId);
    return freed;
  }
}
