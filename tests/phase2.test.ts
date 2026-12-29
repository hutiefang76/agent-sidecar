import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OutputDisciplineMiddleware,
  PromptOptimizerMiddleware,
  PromptPipeline,
} from '../src/core/prompt-pipeline.js';
import { DEFAULT_ROLES } from '../src/core/defaults.js';
import { CodexSessionSource, ReasonixSessionSource } from '../src/core/sessions.js';
import { DshAdapter, parseDshOutputLine, resolveDshLaunch, type DshParseState } from '../src/adapters/dsh.js';
import { AdapterRegistry, type WorkerAdapter, type WorkerRunResult } from '../src/adapters/registry.js';
import { JsonlRunStore } from '../src/core/store.js';
import { OrchestratorService } from '../src/core/orchestrator.js';

/** 轮询等待条件成立，替代固定 setTimeout 降低异步时序抖动 */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const intervalMs = options.intervalMs ?? 10;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (await predicate()) return;
  throw new Error(`waitUntil 等待超时${options.label ? `: ${options.label}` : ''}`);
}

/* ------------------------------ 测试 1：PromptOptimizerMiddleware ------------------------------ */

test('1a. PromptOptimizerMiddleware deterministic 模式自动注入执行护栏', async () => {
  const pipeline = new PromptPipeline([new PromptOptimizerMiddleware()]);
  const compiled = await pipeline.compile({
    cwd: process.cwd(),
    role: DEFAULT_ROLES[1],
    userPrompt: '给用户模块补充导出接口',
  });
  assert.match(compiled.compiledPrompt, /# 执行护栏/);
  assert.match(compiled.compiledPrompt, /最小化变更/);
  assert.match(compiled.compiledPrompt, /不得跳过测试或吞错/);
  assert.match(compiled.compiledPrompt, /向后兼容接口/);

  // 用户输入已显式包含明确护栏标记时，不重复追加护栏
  const withConstraints = await pipeline.compile({
    cwd: process.cwd(),
    role: DEFAULT_ROLES[1],
    userPrompt: '修复登录接口，禁止跳过测试',
  });
  assert.doesNotMatch(withConstraints.compiledPrompt, /# 执行护栏/);

  // 收窄误判正则：普通表述“最小化变更/向后兼容”不再被误判为已有护栏
  const notGuardrail = await pipeline.compile({
    cwd: process.cwd(),
    role: DEFAULT_ROLES[1],
    userPrompt: '修复登录接口，要求最小化变更并保留向后兼容接口',
  });
  assert.match(notGuardrail.compiledPrompt, /# 执行护栏/);

  // 默认管线：优化器注册在 OutputDisciplineMiddleware 之前
  const defaultCompiled = await new PromptPipeline().compile({
    cwd: process.cwd(),
    role: DEFAULT_ROLES[1],
    userPrompt: '整理配置读取逻辑',
  });
  const guardIdx = defaultCompiled.compiledPrompt.indexOf('# 执行护栏');
  const taskIdx = defaultCompiled.compiledPrompt.indexOf('# 任务指令');
  assert.ok(guardIdx >= 0, '默认管线应包含执行护栏');
  assert.ok(taskIdx > guardIdx, '执行护栏应出现在任务指令之前');
  assert.match(defaultCompiled.compiledPrompt, /整理配置读取逻辑/);
});

test('1b. PromptOptimizerMiddleware llm 模式调用 refiner 并保留原始指令', async () => {
  const seen: Array<{ draft: string; cwd: string }> = [];
  const optimizer = new PromptOptimizerMiddleware({
    mode: 'llm',
    refiner: async (draft, ctx) => {
      seen.push({ draft, cwd: ctx.cwd });
      return '请重构标识符 AUTH_V2 对应的鉴权流程，并补充回归测试。';
    },
  });
  const pipeline = new PromptPipeline([
    optimizer,
    new OutputDisciplineMiddleware(),
  ]);
  const compiled = await pipeline.compile({
    cwd: process.cwd(),
    role: DEFAULT_ROLES[1],
    userPrompt: '重构 AUTH_V2',
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].draft, '重构 AUTH_V2');
  assert.equal(seen[0].cwd, process.cwd());
  assert.match(compiled.compiledPrompt, /# 优化后任务说明/);
  assert.match(compiled.compiledPrompt, /鉴权流程/);
  assert.doesNotMatch(compiled.compiledPrompt, /## 原始任务指令/);
  assert.match(compiled.compiledPrompt, /# 任务指令/);
  assert.match(compiled.compiledPrompt, /重构 AUTH_V2/);
  assert.equal(
    compiled.compiledPrompt.split('重构 AUTH_V2').length - 1,
    1,
    '原始指令应仅由 OutputDisciplineMiddleware 保留一次，不得重复拼接',
  );
  assert.doesNotMatch(compiled.compiledPrompt, /# 执行护栏/);
});

test('1c. PromptOptimizerMiddleware refiner 抛错时静默降级到 deterministic 护栏', async () => {
  const pipeline = new PromptPipeline([
    new PromptOptimizerMiddleware({
      mode: 'llm',
      refiner: async () => {
        throw new Error('LLM 暂不可用');
      },
    }),
    new OutputDisciplineMiddleware(),
  ]);
  const compiled = await pipeline.compile({
    cwd: process.cwd(),
    role: DEFAULT_ROLES[1],
    userPrompt: '修复分页越界',
  });

  assert.match(compiled.compiledPrompt, /# 执行护栏/);
  assert.match(compiled.compiledPrompt, /最小化变更/);
  assert.match(compiled.compiledPrompt, /不得跳过测试或吞错/);
  assert.match(compiled.compiledPrompt, /提示词优化器回退为确定性护栏/);
  assert.doesNotMatch(compiled.compiledPrompt, /# 优化后任务说明/);
  assert.match(compiled.compiledPrompt, /# 任务指令/);
  assert.match(compiled.compiledPrompt, /修复分页越界/);
});

test('1d. PromptOptimizerMiddleware read-only 角色只注入只读审查护栏', async () => {
  const readOnlyRole = DEFAULT_ROLES.find((r) => r.id === 'reviewer-deepseek');
  assert.ok(readOnlyRole, '应存在只读审核角色');
  assert.equal(readOnlyRole.permissionMode, 'read-only');

  const pipeline = new PromptPipeline([
    new PromptOptimizerMiddleware(),
    new OutputDisciplineMiddleware(),
  ]);
  const compiled = await pipeline.compile({
    cwd: process.cwd(),
    role: readOnlyRole,
    userPrompt: '审查登录模块的改动',
  });

  assert.match(compiled.compiledPrompt, /# 执行护栏/);
  assert.match(compiled.compiledPrompt, /禁止修改任何业务文件/);
  assert.match(compiled.compiledPrompt, /带证据的分级审查结论/);
  assert.doesNotMatch(compiled.compiledPrompt, /最小化变更/);
  assert.doesNotMatch(compiled.compiledPrompt, /不得跳过测试或吞错/);
});

/* ------------------------------ 测试 2：外部只读会话源 ------------------------------ */

test('2. CodexSessionSource 与 ReasonixSessionSource 列表与摘要（含缺失目录安全返回）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase2-sessions-'));
  try {
    const baseSec = Math.floor(Date.now() / 1000);

    // --- Codex fixture：递归目录 + thread_id 提取 + 文件名回退 ---
    const codexRoot = path.join(root, 'codex-sessions');
    const codexNested = path.join(codexRoot, '2026', '12', '25');
    fs.mkdirSync(codexNested, { recursive: true });

    const codexA = path.join(codexNested, 'rollout-aaa.jsonl');
    fs.writeFileSync(
      codexA,
      [
        JSON.stringify({
          timestamp: '2026-12-25T08:00:00.000Z',
          type: 'session_meta',
          thread_id: 'codex-sess-a',
          payload: { id: 'codex-sess-a', cwd: 'D:/proj/codex-a', model: 'gpt-5.3-codex' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '修复登录超时问题' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '已修复登录超时并补充回归测试' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const codexB = path.join(codexRoot, 'codex-file-fallback.jsonl');
    fs.writeFileSync(
      codexB,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { cwd: 'D:/proj/codex-b', model: 'gpt-5.3-codex' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '整理部署脚本' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '已整理部署脚本并补齐回滚步骤' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    fs.utimesSync(codexA, baseSec - 100, baseSec - 100);
    fs.utimesSync(codexB, baseSec - 10, baseSec - 10);

    const codex = new CodexSessionSource(codexRoot);
    assert.equal(codex.sourceId, 'codex');

    const codexList = await codex.listRecentSessions(10);
    assert.equal(codexList.length, 2);
    // 按修改时间降序：codexB 更新
    assert.equal(codexList[0].sessionId, 'codex-file-fallback');
    assert.equal(codexList[0].source, 'codex');
    assert.equal(codexList[0].cwd, 'D:/proj/codex-b');
    assert.match(codexList[0].title, /整理部署脚本/);

    assert.equal(codexList[1].sessionId, 'codex-sess-a');
    assert.equal(codexList[1].cwd, 'D:/proj/codex-a');
    assert.equal(codexList[1].model, 'gpt-5.3-codex');
    assert.match(codexList[1].title, /修复登录超时问题/);
    assert.match(codexList[1].preview ?? '', /已修复登录超时并补充回归测试/);

    const limited = await codex.listRecentSessions(1);
    assert.equal(limited.length, 1);
    assert.equal(limited[0].sessionId, 'codex-file-fallback');

    const codexDigest = await codex.loadSessionDigest('codex-sess-a');
    assert.ok(codexDigest, '应生成 Codex 会话摘要');
    assert.match(codexDigest, /Codex/);
    assert.match(codexDigest, /codex-sess-a/);
    assert.match(codexDigest, /修复登录超时问题/);
    assert.ok(codexDigest.length <= 600, `摘要应 <= 600 字，实际 ${codexDigest.length}`);
    assert.equal(await codex.loadSessionDigest('codex-not-exist'), undefined);

    const missingCodex = new CodexSessionSource(path.join(root, 'no-such-codex-dir'));
    assert.deepEqual(await missingCodex.listRecentSessions(), []);
    assert.equal(await missingCodex.loadSessionDigest('anything'), undefined);

    // --- Reasonix fixture：.json 会话对象 + .jsonl 事件流 ---
    const rsRoot = path.join(root, 'reasonix-sessions');
    fs.mkdirSync(rsRoot, { recursive: true });

    const rsJson = path.join(rsRoot, 'rs-json-1.json');
    fs.writeFileSync(
      rsJson,
      JSON.stringify(
        {
          sessionId: 'rs-json-1',
          title: '重构支付服务',
          cwd: 'D:/proj/pay',
          model: 'deepseek-flash',
          messages: [
            { role: 'user', content: '重构支付服务并保持兼容' },
            { role: 'assistant', content: '支付服务重构完成，单测全部通过' },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const rsJsonl = path.join(rsRoot, 'rs-jsonl-2.jsonl');
    fs.writeFileSync(
      rsJsonl,
      [
        JSON.stringify({
          kind: 'session',
          sessionId: 'rs-jsonl-2',
          cwd: 'D:/proj/rs2',
          model: 'deepseek-flash',
        }),
        JSON.stringify({ kind: 'human_msg', text: '补充边界测试' }),
        JSON.stringify({ kind: 'assistant_msg', text: '边界测试已补充并通过' }),
      ].join('\n') + '\n',
      'utf8',
    );

    fs.utimesSync(rsJson, baseSec - 50, baseSec - 50);
    fs.utimesSync(rsJsonl, baseSec - 20, baseSec - 20);

    const reasonix = new ReasonixSessionSource([
      path.join(root, 'no-such-reasonix-dir'),
      rsRoot,
    ]);
    assert.equal(reasonix.sourceId, 'reasonix');

    const rsList = await reasonix.listRecentSessions(10);
    assert.equal(rsList.length, 2);
    assert.equal(rsList[0].sessionId, 'rs-jsonl-2');
    assert.equal(rsList[0].source, 'reasonix');
    assert.equal(rsList[0].cwd, 'D:/proj/rs2');
    assert.match(rsList[0].title, /补充边界测试/);
    assert.match(rsList[0].preview ?? '', /边界测试已补充/);

    assert.equal(rsList[1].sessionId, 'rs-json-1');
    assert.equal(rsList[1].title, '重构支付服务');
    assert.equal(rsList[1].cwd, 'D:/proj/pay');
    assert.match(rsList[1].preview ?? '', /支付服务重构完成/);

    const rsDigest = await reasonix.loadSessionDigest('rs-json-1');
    assert.ok(rsDigest, '应生成 Reasonix 会话摘要');
    assert.match(rsDigest, /Reasonix/);
    assert.match(rsDigest, /rs-json-1/);
    assert.match(rsDigest, /支付服务重构完成/);
    assert.ok(rsDigest.length <= 600, `摘要应 <= 600 字，实际 ${rsDigest.length}`);

    const rsJsonlDigest = await reasonix.loadSessionDigest('rs-jsonl-2');
    assert.ok(rsJsonlDigest);
    assert.match(rsJsonlDigest, /rs-jsonl-2/);
    assert.match(rsJsonlDigest, /边界测试已补充/);
    assert.ok(rsJsonlDigest.length <= 600);

    assert.equal(await reasonix.loadSessionDigest('rs-not-exist'), undefined);

    const missingReasonix = new ReasonixSessionSource([
      path.join(root, 'missing-r1'),
      path.join(root, 'missing-r2'),
    ]);
    assert.deepEqual(await missingReasonix.listRecentSessions(), []);
    assert.equal(await missingReasonix.loadSessionDigest('anything'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------ 测试 3：DshAdapter ------------------------------ */

test('3. DshAdapter 基本属性与 parseDshOutputLine 解析逻辑', () => {
  const adapter = new DshAdapter();
  assert.equal(adapter.id, 'dsh');
  assert.equal(adapter.displayName, 'DeepSeek Harness (dsh)');
  assert.equal(adapter.executionMode, 'local');
  assert.deepEqual(adapter.capabilities, {
    streaming: true,
    resume: true,
    review: true,
    metrics: true,
    thinking: true,
  });
  assert.equal(typeof adapter.run, 'function');

  const events: Array<{
    kind: string;
    title?: string;
    text?: string;
    toolName?: string;
    filePath?: string;
  }> = [];
  const metrics: Array<{
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    costUsd?: number;
    steps?: number;
  }> = [];
  let sid = '';
  const callbacks = {
    onEvent: (e: (typeof events)[number]) => {
      events.push(e);
    },
    onSessionId: (s: string) => {
      sid = s;
    },
    onMetrics: (m: (typeof metrics)[number]) => {
      metrics.push(m);
    },
  };
  const state: DshParseState = {};

  // 会话 ID 提取，控制帧与用户回显被过滤
  parseDshOutputLine(
    JSON.stringify({ kind: 'init', session_id: 'dsh-sess-1' }),
    callbacks,
    state,
  );
  parseDshOutputLine(
    JSON.stringify({ kind: 'user_message', text: '回显应被忽略' }),
    callbacks,
    state,
  );
  assert.equal(sid, 'dsh-sess-1');
  assert.equal(events.length, 0);

  // 思考帧
  parseDshOutputLine(
    JSON.stringify({ kind: 'thinking', text: '先定位问题' }),
    callbacks,
    state,
  );
  assert.equal(events.at(-1)?.kind, 'thinking');
  assert.equal(events.at(-1)?.text, '先定位问题');

  // 工具调用 + 用量指标
  parseDshOutputLine(
    JSON.stringify({
      type: 'tool_use',
      name: 'Edit',
      input: { file_path: 'src/app.ts' },
      usage: { promptTokens: 1200, completionTokens: 300 },
    }),
    callbacks,
    state,
  );
  const toolEvent = events.at(-1);
  assert.equal(toolEvent?.kind, 'tool_call');
  assert.equal(toolEvent?.toolName, 'Edit');
  assert.equal(toolEvent?.filePath, 'src/app.ts');
  assert.ok(metrics.some((m) => m.inputTokens === 1200 && m.outputTokens === 300));
  assert.ok(metrics.some((m) => m.steps === 1));

  // 最终结果
  parseDshOutputLine(
    JSON.stringify({ kind: 'result', result: '任务完成' }),
    callbacks,
    state,
  );
  assert.equal(events.at(-1)?.kind, 'assistant_msg');
  assert.equal(events.at(-1)?.text, '任务完成');
  assert.equal(state.lastAssistantText, '任务完成');

  // 纯文本行回退
  parseDshOutputLine('纯文本输出行', callbacks, state);
  assert.equal(events.at(-1)?.kind, 'assistant_msg');
  assert.equal(events.at(-1)?.text, '纯文本输出行');

  // 错误帧
  parseDshOutputLine(
    JSON.stringify({ kind: 'error', message: '执行失败' }),
    callbacks,
    state,
  );
  assert.equal(events.at(-1)?.kind, 'error');
  assert.match(events.at(-1)?.text ?? '', /执行失败/);
});

test('3b. resolveDshLaunch 解析模拟 .cmd 为直连 exe 并拒绝未知 .cmd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase2-dsh-launch-'));
  try {
    const binDir = path.join(root, 'resources', 'runtime', 'cli', 'bin');
    const cliJsDir = path.join(
      root,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
    );
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cliJsDir, { recursive: true });

    const exePath = path.join(root, 'DeepSeek Harness.exe');
    const cliJsPath = path.join(cliJsDir, 'cli.js');
    const cmdPath = path.join(binDir, 'dsh.cmd');
    fs.writeFileSync(exePath, 'MOCK_EXE', 'utf8');
    fs.writeFileSync(cliJsPath, '// mock dsh cli', 'utf8');
    fs.writeFileSync(cmdPath, '@echo off\r\necho mock\r\n', 'utf8');

    const resolved = resolveDshLaunch(cmdPath);
    assert.equal(resolved.bin, path.win32.normalize(exePath));
    assert.deepEqual(resolved.prefixArgs, [
      '--expose-internals',
      path.win32.normalize(cliJsPath),
    ]);
    assert.deepEqual(resolved.env, { ELECTRON_RUN_AS_NODE: '1' });

    // 非 .cmd 目标原样透传
    const passthrough = resolveDshLaunch(exePath);
    assert.equal(passthrough.bin, exePath);
    assert.deepEqual(passthrough.prefixArgs, []);
    assert.equal(passthrough.env, undefined);

    // 未知 .cmd（缺少同相对位置的 exe）必须明确拒绝，不回退 cmd.exe /c 拼接
    const unknownDir = path.join(root, 'unknown-bin');
    fs.mkdirSync(unknownDir, { recursive: true });
    const unknownCmd = path.join(unknownDir, 'mystery.cmd');
    fs.writeFileSync(unknownCmd, '@echo off\r\necho hi\r\n', 'utf8');
    assert.throws(() => resolveDshLaunch(unknownCmd), /拒绝经由 cmd\.exe/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------ 测试 4：Orchestrator 累加与孤儿回收 ------------------------------ */

test('4a. Orchestrator 多轮 --resume Token 精准累加（5000 + 3000 = 8000）', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase2-tokens-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: Array<{ prompt: string; resumeSessionId?: string }> = [];
    const turnUsage = [
      { inputTokens: 5000, outputTokens: 500, cachedTokens: 1000, costUsd: 0.5, steps: 2 },
      { inputTokens: 3000, outputTokens: 300, cachedTokens: 200, costUsd: 0.25, steps: 1 },
    ];

    const mockAdapter: WorkerAdapter = {
      id: 'reasonix',
      displayName: 'Mock 累加适配器',
      executionMode: 'local',
      capabilities: {
        streaming: true,
        resume: true,
        review: false,
        metrics: true,
        thinking: false,
      },
      run(req, cb) {
        const turn = calls.length;
        calls.push({ prompt: req.prompt, resumeSessionId: req.resumeSessionId });
        const usage = turnUsage[Math.min(turn, turnUsage.length - 1)];
        cb.onSessionId('resume-sess-1');
        cb.onMetrics(usage);
        return {
          promise: Promise.resolve({
            exitCode: 0,
            sessionId: 'resume-sess-1',
            summary: `第 ${turn + 1} 轮完成`,
          }),
          abort() {},
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(mockAdapter);
    const orch = new OrchestratorService({ store, adapters: registry });
    const pipeline = orch.createPipeline({
      title: 'Token 累加测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });

    const spawned = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      prompt: '第一轮任务',
    });
    await waitUntil(
      () => calls.length === 1 && store.getAgent(spawned.agent.id)?.status === 'completed',
      { label: '第一轮完成' },
    );
    assert.equal(calls.length, 1);
    assert.equal(store.getAgent(spawned.agent.id)?.metrics.inputTokens, 5000);
    assert.equal(store.getAgent(spawned.agent.id)?.metrics.outputTokens, 500);
    assert.equal(store.getAgent(spawned.agent.id)?.metrics.cachedTokens, 1000);
    assert.equal(store.getAgent(spawned.agent.id)?.metrics.costUsd, 0.5);

    // 第二轮通过 followup 触发 --resume 续跑
    await orch.sendMessage({
      agentId: spawned.agent.id,
      from: 'human',
      content: '第二轮追加需求',
      mode: 'followup',
    });
    await waitUntil(
      () => calls.length === 2 && store.getAgent(spawned.agent.id)?.status === 'completed',
      { label: '第二轮完成' },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].resumeSessionId, 'resume-sess-1');
    assert.match(calls[1].prompt, /第二轮追加需求/);

    const latest = store.getAgent(spawned.agent.id);
    assert.ok(latest, '应能读取到子 Agent 记录');
    assert.equal(latest.metrics.inputTokens, 8000);
    assert.equal(latest.metrics.outputTokens, 800);
    assert.equal(latest.metrics.steps, 3);
    assert.equal(latest.metrics.cachedTokens, 1200);
    assert.equal(latest.metrics.costUsd, 0.75);
    assert.notEqual(latest.metrics.inputTokens, 5000);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('4b. Orchestrator 重启后自动回收孤儿 running 状态为 paused', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase2-orphan-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const now = new Date().toISOString();
    store.savePipeline({
      id: 'pf-orphan',
      title: '孤儿回收测试',
      cwd: tmpData,
      hostKind: 'antigravity',
      profileId: 'ratio-10',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      agentIds: ['ag-orphan'],
      gates: [],
      primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
    });
    store.saveAgent({
      id: 'ag-orphan',
      pipelineId: 'pf-orphan',
      phase: 'implement',
      roleId: 'executor-deepseek',
      roleLabel: '执行者（DeepSeek Flash）',
      archetype: 'executor',
      adapter: 'reasonix',
      executionMode: 'local',
      model: 'deepseek-flash',
      costTier: 'cheap',
      permissionMode: 'accept-edits',
      cwd: tmpData,
      workspaceMode: 'shared',
      status: 'running',
      sessionId: 'sess-orphan',
      userPrompt: '长时间运行任务',
      compiledPrompt: '长时间运行任务',
      injectedSkills: [],
      injectedMcpHints: [],
      createdAt: now,
      updatedAt: now,
      metrics: { inputTokens: 100, outputTokens: 20, steps: 3 },
    });

    // 模拟服务重启：新的 OrchestratorService 读取同一份落盘状态
    new OrchestratorService({ store, adapters: new AdapterRegistry() });

    const recovered = store.getAgent('ag-orphan');
    assert.ok(recovered);
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.sessionId, 'sess-orphan');

    const events = store.listEvents('pf-orphan', 0, 50);
    assert.ok(
      events.some((e) => e.kind === 'status_changed' && e.agentId === 'ag-orphan'),
      '应记录状态回收事件',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('4c. Orchestrator 显式 pause 后阻断 interrupt_and_resume 竞态重拉子进程', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase2-pause-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: string[] = [];
    const resolvers: Array<(r: WorkerRunResult) => void> = [];
    let abortCalls = 0;

    const mockAdapter: WorkerAdapter = {
      id: 'reasonix',
      displayName: 'Mock 可中止适配器',
      executionMode: 'local',
      capabilities: {
        streaming: true,
        resume: true,
        review: false,
        metrics: true,
        thinking: false,
      },
      run(req) {
        calls.push(req.prompt);
        return {
          promise: new Promise<WorkerRunResult>((resolve) => {
            resolvers.push(resolve);
          }),
          abort() {
            abortCalls += 1;
          },
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(mockAdapter);
    const orch = new OrchestratorService({ store, adapters: registry });
    const pipeline = orch.createPipeline({
      title: '暂停竞态测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    const spawned = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      prompt: '第一轮任务',
    });
    assert.equal(calls.length, 1);
    assert.equal(resolvers.length, 1);

    await orch.controlAgent({ agentId: spawned.agent.id, action: 'pause' });
    assert.equal(abortCalls, 1);

    // 暂停后仍投递 interrupt_and_resume：进入 interruptPending 并再次 abort 当前句柄
    await orch.sendMessage({
      agentId: spawned.agent.id,
      from: 'human',
      content: '中断并继续',
      mode: 'interrupt_and_resume',
    });
    assert.equal(abortCalls, 2);

    // 旧进程退出：虽然 wasInterrupt 为真且有排队消息，因已显式 paused 不得重拉
    resolvers[0]({ exitCode: 130, sessionId: 'pause-sess-1' });
    await waitUntil(
      () =>
        store
          .listEvents(pipeline.id, 0, 100)
          .some((e) => e.title?.includes('阶段结束')),
      { label: '旧进程结束事件落盘' },
    );

    assert.equal(calls.length, 1, '显式 paused 后不得因 wasInterrupt 重拉子进程');
    const agent = store.getAgent(spawned.agent.id);
    assert.equal(agent?.status, 'paused');
    const queued = store
      .listInbox(pipeline.id, spawned.agent.id)
      .filter((m) => m.status === 'queued');
    assert.equal(queued.length, 1, '消息应保持 queued，等待人工 resume 后再消费');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('4d. Orchestrator 对 resume:false 适配器不复用旧 sessionId', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase2-noresume-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const calls: Array<{ prompt: string; resumeSessionId?: string }> = [];

    const mockAdapter: WorkerAdapter = {
      id: 'reasonix',
      displayName: 'Mock 不支持续跑适配器',
      executionMode: 'local',
      capabilities: {
        streaming: true,
        resume: false,
        review: false,
        metrics: true,
        thinking: false,
      },
      run(req, cb) {
        calls.push({ prompt: req.prompt, resumeSessionId: req.resumeSessionId });
        const sid = calls.length === 1 ? 'noresume-sess-1' : 'noresume-sess-2';
        cb.onSessionId(sid);
        cb.onMetrics({ inputTokens: 100, outputTokens: 10, steps: 1 });
        return {
          promise: Promise.resolve({
            exitCode: 0,
            sessionId: sid,
            summary: `第 ${calls.length} 轮完成`,
          }),
          abort() {},
        };
      },
    };

    const registry = new AdapterRegistry();
    registry.register(mockAdapter);
    const orch = new OrchestratorService({ store, adapters: registry });
    const pipeline = orch.createPipeline({
      title: '不支持续跑测试',
      cwd: tmpData,
      profileId: 'ratio-10',
    });
    const spawned = await orch.spawnAgent({
      pipelineId: pipeline.id,
      phase: 'implement',
      prompt: '第一轮任务',
    });
    await waitUntil(
      () => calls.length === 1 && store.getAgent(spawned.agent.id)?.status === 'completed',
      { label: '第一轮完成' },
    );
    assert.equal(store.getAgent(spawned.agent.id)?.sessionId, 'noresume-sess-1');

    await orch.sendMessage({
      agentId: spawned.agent.id,
      from: 'human',
      content: '第二轮追加需求',
      mode: 'followup',
    });
    await waitUntil(
      () => calls.length === 2 && store.getAgent(spawned.agent.id)?.status === 'completed',
      { label: '第二轮完成' },
    );

    assert.equal(calls[1].resumeSessionId, undefined, 'resume:false 适配器不得复用旧 sessionId');
    assert.match(calls[1].prompt, /第二轮追加需求/);
    const events = store.listEvents(pipeline.id, 0, 200);
    assert.ok(
      events.some((e) => e.title === '开启新一轮（适配器不支持无损续跑）'),
      '事件标题应明确标注适配器不支持无损续跑',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
