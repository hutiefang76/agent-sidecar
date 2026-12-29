import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunCallbacks,
  type WorkerRunHandle,
  type WorkerRunRequest,
  type WorkerRunResult,
} from '../src/adapters/registry.js';
import {
  parseReasonixStreamLine,
  type ReasonixParseState,
} from '../src/adapters/reasonix.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type { AgentEvent } from '../src/shared/types.js';

const CAPABILITIES = {
  streaming: true,
  resume: true,
  review: false,
  metrics: true,
  thinking: false,
};

/** 挂起型本地 Mock 适配器：不建 timer，仅等待 abort（用于测试优雅停止 / 活跃跳过） */
function createHangingAdapter(
  id: string,
): WorkerAdapter & { aborted: string[] } {
  const aborted: string[] = [];
  const adapter: WorkerAdapter = {
    id,
    displayName: `Hanging ${id}`,
    executionMode: 'local',
    capabilities: CAPABILITIES,
    run(req: WorkerRunRequest): WorkerRunHandle {
      const sessionId = `hang-${id}-${req.agentId}`;
      let settled = false;
      let resolveRun: (result: WorkerRunResult) => void = () => {};
      const promise = new Promise<WorkerRunResult>((resolve) => {
        resolveRun = resolve;
      });
      return {
        promise,
        abort() {
          if (settled) return;
          settled = true;
          aborted.push(req.agentId);
          resolveRun({ exitCode: 130, sessionId, error: 'aborted' });
        },
      };
    },
  };
  return Object.assign(adapter, { aborted });
}

/** 支持 resume 的快速本地 Mock 适配器：记录每次 run 的 resumeSessionId */
function createResumeAwareAdapter(
  id: string,
): WorkerAdapter & {
  runs: Array<{ agentId: string; resumeSessionId?: string }>;
} {
  const runs: Array<{ agentId: string; resumeSessionId?: string }> = [];
  const adapter: WorkerAdapter = {
    id,
    displayName: `ResumeAware ${id}`,
    executionMode: 'local',
    capabilities: CAPABILITIES,
    run(req: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
      runs.push({
        agentId: req.agentId,
        ...(req.resumeSessionId ? { resumeSessionId: req.resumeSessionId } : {}),
      });
      const sessionId = req.resumeSessionId ?? `sess-${id}-${req.agentId}`;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let resolveRun: (result: WorkerRunResult) => void = () => {};
      const promise = new Promise<WorkerRunResult>((resolve) => {
        resolveRun = resolve;
      });
      const finish = (result: WorkerRunResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolveRun(result);
      };
      timer = setTimeout(() => {
        callbacks.onSessionId(sessionId);
        callbacks.onMetrics({ inputTokens: 120, outputTokens: 30, steps: 1 });
        callbacks.onEvent({
          kind: 'assistant_msg',
          title: '输出',
          text: `完成: ${req.prompt.slice(0, 24)}`,
        });
        finish({ exitCode: 0, sessionId, summary: 'Mock 轮次完成' });
      }, 20);
      return {
        promise,
        abort() {
          finish({ exitCode: 130, sessionId, error: 'aborted' });
        },
      };
    },
  };
  return Object.assign(adapter, { runs });
}

function createRegistry(
  reasonix: WorkerAdapter,
  codex: WorkerAdapter = reasonix,
): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register({ ...reasonix, id: 'reasonix' });
  registry.register({ ...codex, id: 'codex' });
  return registry;
}

interface ToolWithMeta {
  name: string;
  title?: string;
  _meta?: Record<string, unknown>;
  inputSchema?: { properties?: Record<string, unknown> };
}

function firstText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const block = content[0] as { text?: string } | undefined;
  return block?.text ?? '';
}

/* ------------------ 测试 1：真实 Reasonix 工具帧解析 ------------------ */

test('1. parseReasonixStreamLine 解析真实 Reasonix 工具帧（忽略 partial/tool_started，解析 tool_dispatch 与嵌套 tool_result）', () => {
  const events: Array<Omit<AgentEvent, 'seq' | 'ts' | 'pipelineId' | 'agentId'>> = [];
  const metricSteps: number[] = [];
  const callbacks: WorkerRunCallbacks = {
    onEvent: (ev) => events.push(ev),
    onSessionId: () => {},
    onMetrics: (partial) => {
      if (partial.steps !== undefined) metricSteps.push(partial.steps);
    },
  };
  const state: ReasonixParseState = {
    lastAssistantText: '',
    steps: 0,
    pendingThinking: '',
    pendingText: '',
  };

  // 半成品分片帧与启动态帧必须忽略，不得产生事件或递增 steps
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'tool_dispatch',
      tool: {
        name: 'read_file',
        partial: true,
        args: { file_path: 'src/early.ts' },
      },
    }),
    callbacks,
    state,
  );
  parseReasonixStreamLine(
    JSON.stringify({ type: 'tool_started', tool: { name: 'read_file' } }),
    callbacks,
    state,
  );
  assert.equal(events.length, 0, 'partial tool_dispatch 与 tool_started 应被忽略');
  assert.equal(state.steps, 0, '被忽略的帧不得递增 steps');

  // 完整 tool_dispatch：递增 steps，提取 filePath 与参数
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'tool_dispatch',
      tool: {
        name: 'edit_file',
        args: {
          file_path: 'src/core/demo.ts',
          old_string: 'const a = 1;',
          new_string: 'const a = 2;',
        },
      },
    }),
    callbacks,
    state,
  );
  assert.equal(state.steps, 1, '完整 tool_dispatch 应递增 steps');
  assert.deepEqual(metricSteps, [1], '应上报 steps 指标');
  assert.equal(events.length, 1, '应产生 1 条 tool_call 事件');
  const callEv = events[0];
  assert.equal(callEv.kind, 'tool_call');
  assert.equal(callEv.toolName, 'edit_file');
  assert.equal(callEv.filePath, 'src/core/demo.ts');
  assert.ok(
    callEv.title?.includes('edit_file') && callEv.title?.includes('demo.ts'),
    `tool_call title 应含工具名与文件名，实际：${callEv.title}`,
  );
  assert.ok(
    callEv.text?.includes('src/core/demo.ts'),
    `tool_call text 应包含参数 filePath，实际：${callEv.text}`,
  );
  assert.ok(
    callEv.text?.includes('old_string'),
    `tool_call text 应包含具体参数，实际：${callEv.text}`,
  );

  // tool_result：读取嵌套 obj.tool.name、obj.tool.output 与文件路径
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'tool_result',
      tool: {
        name: 'read_file',
        args: { file_path: 'src/core/demo.ts' },
        output: 'export const demo = 1;',
      },
    }),
    callbacks,
    state,
  );
  assert.equal(events.length, 2, '应产生 1 条 tool_result 事件');
  const resEv = events[1];
  assert.equal(resEv.kind, 'tool_result');
  assert.equal(resEv.toolName, 'read_file');
  assert.equal(resEv.filePath, 'src/core/demo.ts');
  assert.equal(resEv.text, 'export const demo = 1;');
  assert.ok(
    resEv.title?.includes('read_file') && resEv.title?.includes('demo.ts'),
    `tool_result title 应含工具名与文件名，实际：${resEv.title}`,
  );

  // 空输出回退 '(无输出)'
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'tool_result',
      tool: {
        name: 'edit_file',
        args: { file_path: 'src/core/demo.ts' },
        output: '',
      },
    }),
    callbacks,
    state,
  );
  assert.equal(events.length, 3, '应产生空输出 tool_result 事件');
  const emptyEv = events[2];
  assert.equal(emptyEv.kind, 'tool_result');
  assert.equal(emptyEv.toolName, 'edit_file');
  assert.equal(emptyEv.filePath, 'src/core/demo.ts');
  assert.equal(emptyEv.text, '(无输出)', '空输出应回退为 (无输出)');
});

/* ------------------ 测试 2：closePipeline 优雅收口 + summary.md ------------------ */

test('2. closePipeline 优雅停止运行中子 Agent、落盘 summary.md 并更新状态与 summaryPath', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase7-close-'));
  try {
    const hanging = createHangingAdapter('reasonix');
    const orch = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: createRegistry(hanging, hanging),
    });
    const pipeline = orch.createPipeline({
      title: '优雅收口测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    const { agent } = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '执行一个长任务用于测试优雅收口',
    });
    assert.equal(orch.store.getAgent(agent.id)?.status, 'running');

    const result = await orch.closePipeline({
      pipelineId: pipeline.id,
      status: 'completed',
      reason: '单测优雅收口',
    });

    assert.ok(
      result.stoppedAgentIds.includes(agent.id),
      `stoppedAgentIds 应包含运行中 agent ${agent.id}，实际 ${JSON.stringify(result.stoppedAgentIds)}`,
    );
    assert.ok(
      hanging.aborted.includes(agent.id),
      '应真正调用运行中容器的 abort()',
    );

    assert.equal(result.pipeline.status, 'completed', '流水线状态应更新为 completed');
    assert.ok(result.pipeline.closedAt, '应写入 closedAt');
    assert.ok(
      result.pipeline.closeReason?.includes('单测优雅收口'),
      `应记录 closeReason，实际 ${result.pipeline.closeReason}`,
    );
    assert.equal(
      result.pipeline.summaryPath,
      result.summaryPath,
      'pipeline.summaryPath 应与返回的 summaryPath 一致',
    );
    assert.ok(result.summaryPath.endsWith('summary.md'), '总结文件应为 summary.md');
    assert.ok(fs.existsSync(result.summaryPath), 'summary.md 应已落盘');
    assert.ok(result.summaryMarkdown.trim().length > 0, '压缩总结正文不应为空');

    const persisted = orch.store.getPipeline(pipeline.id);
    assert.equal(persisted?.status, 'completed', '存储中流水线状态应为 completed');
    assert.equal(persisted?.summaryPath, result.summaryPath, '存储中应保留 summaryPath');

    const readBack = await orch.store.readPipelineSummary(pipeline.id);
    assert.equal(readBack, result.summaryMarkdown, 'store.readPipelineSummary 应能读回 summary.md');
    assert.ok(
      readBack?.includes(pipeline.id),
      'summary.md 应包含流水线标识以便交接追溯',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：resumePipeline 一键恢复并复用 sessionId ------------------ */

test('3. resumePipeline 一键恢复多个 paused 子 Agent 并复用原 sessionId', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase7-resume-'));
  try {
    const quick = createResumeAwareAdapter('reasonix');
    const orch = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: createRegistry(quick, quick),
    });
    const pipeline = orch.createPipeline({
      title: '一键续跑测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });

    const spawnA = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '第一项任务',
    });
    const spawnB = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      roleId: 'executor-codex',
      prompt: '第二项任务',
    });
    const spawnC = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '第三项已完成任务（不应被恢复）',
    });

    const waited = await orch.waitForPipeline({
      pipelineId: pipeline.id,
      timeoutSeconds: 8,
    });
    assert.equal(waited.done, true, '初始批次应全部完成');

    const originalSessionIds = new Map<string, string>();
    for (const id of [spawnA.agent.id, spawnB.agent.id, spawnC.agent.id]) {
      const stored = orch.store.getAgent(id);
      assert.ok(stored?.sessionId, `初始轮次应落盘 sessionId: ${id}`);
      originalSessionIds.set(id, stored!.sessionId!);
    }

    // 模拟服务重启回收：把 A、B 置为 paused（保留 sessionId），C 保持 completed
    for (const id of [spawnA.agent.id, spawnB.agent.id]) {
      const agent = orch.store.getAgent(id)!;
      agent.status = 'paused';
      agent.updatedAt = new Date().toISOString();
      orch.store.saveAgent(agent);
    }

    const result = await orch.resumePipeline({ pipelineId: pipeline.id });

    assert.ok(
      result.resumedIds.includes(spawnA.agent.id) &&
        result.resumedIds.includes(spawnB.agent.id),
      `应恢复两个 paused 子 Agent，实际 ${JSON.stringify(result.resumedIds)}`,
    );
    assert.ok(
      !result.resumedIds.includes(spawnC.agent.id),
      'completed 子 Agent 不应被恢复',
    );
    assert.ok(Array.isArray(result.skippedIds), '应返回 skippedIds 数组');

    // 等待恢复后的两轮完成
    await orch.waitForPipeline({
      pipelineId: pipeline.id,
      agentIds: [spawnA.agent.id, spawnB.agent.id],
      timeoutSeconds: 8,
    });

    for (const id of [spawnA.agent.id, spawnB.agent.id]) {
      const resumedRuns = quick.runs.filter((r) => r.agentId === id);
      assert.ok(resumedRuns.length >= 2, `agent ${id} 应至少有 2 次运行记录`);
      const second = resumedRuns[1];
      assert.equal(
        second.resumeSessionId,
        originalSessionIds.get(id),
        `续跑应复用原 sessionId（agent ${id}）`,
      );
      assert.ok(
        quick.runs.some((r) => r.agentId === id && r.resumeSessionId),
        `续跑请求应携带 resumeSessionId（agent ${id}）`,
      );
      assert.equal(
        orch.store.getAgent(id)?.sessionId,
        originalSessionIds.get(id),
        `续跑完成后 sessionId 应保持不变（agent ${id}）`,
      );
    }
    assert.equal(
      quick.runs.filter((r) => r.agentId === spawnC.agent.id).length,
      1,
      'completed 子 Agent 不应被重复拉起',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：cleanupPipelines 安全清理 ------------------ */

test('4. cleanupPipelines 跳过 active/含 running 流水线，dryRun 不删盘，pruneEventsOnly 保留 summary.md，非 dryRun 真删', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase7-cleanup-'));
  try {
    const hanging = createHangingAdapter('reasonix');
    const quick = createResumeAwareAdapter('codex');
    const orch = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: createRegistry(hanging, quick),
    });

    // A：status=active，且含 running 子 Agent（即使时间很旧也必须跳过）
    const activePipeline = orch.createPipeline({
      title: '活跃流水线A',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    const activeSpawn = await orch.spawnAgent({
      pipelineId: activePipeline.id,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '长时间运行中的任务',
    });

    // B：已完结超龄流水线（收口生成 summary.md 与 events.jsonl）
    const donePipeline = orch.createPipeline({
      title: '已完结超龄流水线B',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    await orch.spawnAgent({
      pipelineId: donePipeline.id,
      phase: 'implement',
      roleId: 'executor-codex',
      prompt: '快速完成的任务',
    });
    await orch.waitForPipeline({ pipelineId: donePipeline.id, timeoutSeconds: 8 });
    const closed = await orch.closePipeline({
      pipelineId: donePipeline.id,
      status: 'completed',
      reason: '清理测试收口',
    });
    const summaryPathB = closed.summaryPath;
    const pipelineDirB = path.dirname(summaryPathB);
    const eventsPathB = path.join(pipelineDirB, 'events.jsonl');
    assert.ok(fs.existsSync(summaryPathB), 'B 应收口生成 summary.md');
    assert.ok(fs.existsSync(eventsPathB), 'B 应生成 events.jsonl');

    // C：已标记 completed 超龄，但仍含 running 子 Agent（必须严格跳过）
    const runningMarkedDone = orch.createPipeline({
      title: '含运行中子Agent的流水线C',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    await orch.spawnAgent({
      pipelineId: runningMarkedDone.id,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '仍处于运行中的任务',
    });

    const oldIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    // 把 A、B、C 都设为 40 天前更新，确保时间窗口命中（能否清理取决于状态与 running 保护）
    for (const id of [activePipeline.id, donePipeline.id, runningMarkedDone.id]) {
      const p = orch.store.getPipeline(id)!;
      p.updatedAt = oldIso;
      if (id === donePipeline.id) p.closedAt = oldIso;
      if (id === runningMarkedDone.id) {
        p.status = 'completed';
        p.closedAt = oldIso;
      }
      orch.store.savePipeline(p);
    }

    // 1) dryRun: true 只预览，不删除磁盘目录
    const preview = await orch.cleanupPipelines({
      keepLatest: 0,
      olderThanDays: 7,
      dryRun: true,
    });
    assert.equal(preview.dryRun, true);
    assert.deepEqual(
      preview.matched.map((m) => m.pipelineId),
      [donePipeline.id],
      `仅超龄已完结且无 running 子 Agent 的 B 应匹配，实际 ${JSON.stringify(preview.matched)}`,
    );
    assert.ok(
      preview.totalBytesFreed > 0,
      `dryRun 也应估算释放体积，实际 ${preview.totalBytesFreed}`,
    );
    assert.ok(
      preview.skippedActiveCount >= 1,
      `应统计跳过活跃流水线数，实际 ${preview.skippedActiveCount}`,
    );
    assert.ok(fs.existsSync(summaryPathB), 'dryRun 不应删除 summary.md');
    assert.ok(fs.existsSync(eventsPathB), 'dryRun 不应删除 events.jsonl');
    assert.ok(fs.existsSync(pipelineDirB), 'dryRun 不应删除流水线目录');

    // 2) pruneEventsOnly: true 删除 events.jsonl，但完整保留 summary.md
    const pruned = await orch.cleanupPipelines({
      keepLatest: 0,
      olderThanDays: 7,
      dryRun: false,
      pruneEventsOnly: true,
    });
    assert.equal(pruned.pruneEventsOnly, true);
    assert.deepEqual(
      pruned.matched.map((m) => m.pipelineId),
      [donePipeline.id],
      'pruneEventsOnly 仍只应命中 B',
    );
    assert.equal(fs.existsSync(eventsPathB), false, 'pruneEventsOnly 应删除 events.jsonl');
    assert.ok(fs.existsSync(summaryPathB), 'pruneEventsOnly 应完整保留 summary.md');
    assert.equal(
      await orch.store.readPipelineSummary(donePipeline.id),
      closed.summaryMarkdown,
      'pruneEventsOnly 后 summary.md 内容不应丢失',
    );
    assert.ok(fs.existsSync(pipelineDirB), 'pruneEventsOnly 不应删除流水线目录');

    // 3) dryRun: false 真正删除超龄已完结目录，仍跳过 active / 含 running 的流水线
    const removed = await orch.cleanupPipelines({
      keepLatest: 0,
      olderThanDays: 7,
      dryRun: false,
    });
    assert.equal(removed.dryRun, false);
    assert.deepEqual(
      removed.matched.map((m) => m.pipelineId),
      [donePipeline.id],
      '真正清理也只能命中 B',
    );
    assert.equal(
      orch.store.getPipeline(donePipeline.id),
      undefined,
      'B 的流水线目录应已被删除',
    );
    assert.equal(fs.existsSync(pipelineDirB), false, 'B 的磁盘目录应已删除');

    assert.ok(
      orch.store.getPipeline(activePipeline.id),
      'active 流水线 A 必须被跳过保留',
    );
    assert.equal(
      orch.store.getAgent(activeSpawn.agent.id)?.status,
      'running',
      'A 中子 Agent 应保持运行态不被清理影响',
    );
    assert.ok(
      orch.store.getPipeline(runningMarkedDone.id),
      '含 running 子 Agent 的流水线 C 即使状态 completed 也必须被跳过保留',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：MCP 工具注册校验 ------------------ */

test('5. MCP 注册 pipeline_close / pipeline_resume / pipeline_cleanup / ui_resume_pipeline，且依然只有 workbench_open 声明 aux_pane', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase7-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const store = new JsonlRunStore(tmpData);
    const quick = createResumeAwareAdapter('reasonix');
    const orch = new OrchestratorService({
      store,
      adapters: createRegistry(quick, quick),
    });

    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase7-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((t) => t.name);

    for (const expected of [
      'pipeline_close',
      'pipeline_resume',
      'pipeline_cleanup',
      'ui_resume_pipeline',
    ]) {
      assert.ok(names.includes(expected), `应注册工具 ${expected}`);
    }

    // 模型可见工具不得声明 ui.visibility / ui.resourceUri
    for (const name of ['pipeline_close', 'pipeline_resume', 'pipeline_cleanup']) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `应存在 ${name}`);
      const ui = tool!._meta?.ui as
        | { visibility?: string[]; resourceUri?: string }
        | undefined;
      assert.equal(ui?.visibility, undefined, `${name} 应对模型可见`);
      assert.equal(ui?.resourceUri, undefined, `${name} 不得声明 ui.resourceUri`);
    }

    // ui_resume_pipeline 仅 UI 可见且不声明 resourceUri
    const uiTool = tools.find((t) => t.name === 'ui_resume_pipeline');
    assert.ok(uiTool, '应存在 ui_resume_pipeline');
    const uiMeta = uiTool!._meta?.ui as
      | { visibility?: string[]; resourceUri?: string }
      | undefined;
    assert.deepEqual(uiMeta?.visibility, ['app'], 'ui_resume_pipeline 应为仅 UI 可见');
    assert.equal(uiMeta?.resourceUri, undefined, 'ui_resume_pipeline 不得声明 ui.resourceUri');

    // 参数 schema 校验
    const propsOf = (name: string) =>
      tools.find((t) => t.name === name)?.inputSchema?.properties ?? {};
    for (const key of ['pipelineId', 'status', 'reason']) {
      assert.ok(propsOf('pipeline_close')[key], `pipeline_close 应包含 ${key} 参数`);
    }
    for (const key of ['pipelineId', 'agentIds', 'prompt']) {
      assert.ok(propsOf('pipeline_resume')[key], `pipeline_resume 应包含 ${key} 参数`);
    }
    for (const key of ['keepLatest', 'olderThanDays', 'dryRun', 'pruneEventsOnly']) {
      assert.ok(propsOf('pipeline_cleanup')[key], `pipeline_cleanup 应包含 ${key} 参数`);
    }
    assert.ok(
      propsOf('ui_resume_pipeline').pipelineId,
      'ui_resume_pipeline 应包含 pipelineId 参数',
    );

    // 依然只有 workbench_open 声明右侧 aux_pane 入口（无 global）与 ui.resourceUri
    const entrypointTools = tools.filter((t) => {
      const antigravity = t._meta?.['com.google.antigravity/ui'] as
        | { entrypoints?: unknown[] }
        | undefined;
      return Array.isArray(antigravity?.entrypoints);
    });
    assert.deepEqual(
      entrypointTools.map((t) => t.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 entrypoints',
    );
    const openTool = tools.find((t) => t.name === 'workbench_open');
    assert.ok(openTool, '应存在 workbench_open');
    const antigravity = openTool!._meta?.['com.google.antigravity/ui'] as
      | { entrypoints?: Array<Record<string, unknown>> }
      | undefined;
    const entrypoints = antigravity?.entrypoints ?? [];
    assert.equal(entrypoints.length, 1, '仅应包含 1 个右侧辅助面板入口');
    assert.ok(
      entrypoints.every((e) => e.type === 'aux_pane'),
      '入口类型应为 aux_pane',
    );
    assert.ok(
      !entrypoints.some((e) => e.type === 'global'),
      '不得再声明 global 入口',
    );

    const resourceUriTools = tools.filter((t) => {
      const ui = t._meta?.ui as { resourceUri?: string } | undefined;
      return typeof ui?.resourceUri === 'string';
    });
    assert.deepEqual(
      resourceUriTools.map((t) => t.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 ui.resourceUri',
    );

    // pipeline_cleanup 默认 dryRun: true（不传 dryRun 时只预览不删盘）
    const cleanupRes = await client.callTool({
      name: 'pipeline_cleanup',
      arguments: { olderThanDays: 30 },
    });
    const cleanupStructured = (cleanupRes as {
      structuredContent?: { dryRun?: boolean };
    }).structuredContent;
    assert.equal(cleanupStructured?.dryRun, true, 'pipeline_cleanup 默认应 dryRun: true');
    assert.match(firstText(cleanupRes), /dryRun/, '返回文本应明确标注 dryRun 预览模式');
  } finally {
    await client?.close();
    await server?.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
