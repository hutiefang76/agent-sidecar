import type {
  WorkerAdapter,
  WorkerRunCallbacks,
  WorkerRunHandle,
  WorkerRunRequest,
} from './registry.js';

/**
 * 宿主托管适配器（Host-Delegated Adapter）：
 * 用于合规接入 Antigravity 内部多模型（flash_lite / flash / pro / inherit）或 Codex 内建子 Agent。
 * 原理：内核生成标准待办工单并挂入事件泳道，宿主主 Agent 调用官方 invoke_subagent 执行，
 * 再通过 MCP 工具 `agent_report_host_result` 回写事件与消耗，实现内外模型同屏观测与统一拼好饭计量。
 */
export class HostDelegatedAdapter implements WorkerAdapter {
  readonly id = 'host-delegated';
  readonly displayName = '宿主内部模型（Antigravity / 主平台）';
  readonly harness = '宿主内置';
  readonly executionMode = 'host-delegated' as const;
  readonly capabilities = {
    streaming: true,
    resume: true,
    review: true,
    metrics: true,
    thinking: true,
  };

  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
    const model = request.modelConfig.model || 'flash';
    callbacks.onEvent({
      kind: 'status_changed',
      title: `等待宿主调度内部模型 (${model})`,
      text: [
        `请由宿主主 Agent 使用官方子 Agent 接口（如 Antigravity 的 invoke_subagent, Model="${model}"）执行本任务，`,
        `执行完毕或产生阶段结论后调用 \`agent_report_host_result\` 回写 agentId="${request.agentId}"。`,
      ].join('\n'),
      data: {
        hostDispatch: {
          agentId: request.agentId,
          pipelineId: request.pipelineId,
          model,
          reasoningEffort: request.modelConfig.reasoningEffort,
          resumeSessionId: request.resumeSessionId,
        },
      },
    });

    return {
      promise: Promise.resolve({
        exitCode: 0,
        sessionId: request.resumeSessionId,
        waitingHost: true,
      }),
      abort() {
        // 宿主托管态的中止由编排器直接更新状态记录
      },
    };
  }
}
