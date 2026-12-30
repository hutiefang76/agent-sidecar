import type {
  AgentEvent,
  ExecutionMode,
  FailureDiagnosis,
  ModelConfig,
  PermissionMode,
  UsageMetrics,
} from '../shared/types.js';

export interface AdapterCapabilities {
  streaming: boolean;
  resume: boolean;
  review: boolean;
  metrics: boolean;
  thinking: boolean;
}

export interface WorkerRunRequest {
  pipelineId: string;
  agentId: string;
  cwd: string;
  prompt: string;
  permissionMode: PermissionMode;
  modelConfig: ModelConfig;
  resumeSessionId?: string;
}

export interface WorkerRunCallbacks {
  onEvent(event: Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>): void;
  onSessionId(sessionId: string): void;
  onMetrics(partial: Partial<UsageMetrics>): void;
  /** v1.1.0：运行时动态捕获的真实模型原名（如 deepseek-flash-1214），绝不翻译/截断 */
  onModel?(model: string): void;
}

export interface WorkerRunResult {
  exitCode: number;
  sessionId?: string;
  summary?: string;
  error?: string;
  /** v1.0.0：结构化失败诊断（区分真实根因与模型正常阶段汇报正文） */
  failureDiagnosis?: FailureDiagnosis;
  /** v2.2.2：进程退出信号（Node child.on('close') 的 signal，如 SIGKILL / SIGTERM / SIGINT） */
  exitSignal?: string;
  metrics?: Partial<UsageMetrics>;
  /** 仅 host-delegated 适配器返回 true，表示等待宿主主 AI 回调完成 */
  waitingHost?: boolean;
}

export interface WorkerRunHandle {
  promise: Promise<WorkerRunResult>;
  abort(): void;
}

/** 统一 Worker 适配器接口（开闭原则：接入 dsh / Claude / OpenCode 只需新增一个实现类） */
export interface WorkerAdapter {
  readonly id: string;
  readonly displayName: string;
  /** v1.1.0：执行引擎显示名（如 Reasonix / DeepSeek Harness / Codex CLI / 宿主内置） */
  readonly harness?: string;
  readonly executionMode: ExecutionMode;
  readonly capabilities: AdapterCapabilities;
  /**
   * 可选：适配器自报当前是否可用（例如测试注入的 mock 适配器）。
   * 返回 true 时编排器绝不触发“本机未安装 CLI 自动回退”。
   */
  isAvailable?(): boolean | Promise<boolean>;
  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, WorkerAdapter>();

  register(adapter: WorkerAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): WorkerAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): WorkerAdapter[] {
    return Array.from(this.adapters.values());
  }
}
