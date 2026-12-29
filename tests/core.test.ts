import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PROFILES, DEFAULT_ROLES } from '../src/core/defaults.js';
import { computeRatioBreakdown, resolveRoleForPhase } from '../src/core/routing.js';
import { PromptPipeline, type PromptMiddleware } from '../src/core/prompt-pipeline.js';
import { flushReasonixBuffers, parseReasonixStreamLine } from '../src/adapters/reasonix.js';
import { parseCodexJsonLine } from '../src/adapters/codex.js';
import { JsonlRunStore } from '../src/core/store.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { AdapterRegistry, type WorkerAdapter } from '../src/adapters/registry.js';
import { HostDelegatedAdapter } from '../src/adapters/host-delegated.js';

test('拼好饭路由：10% 档位默认派给 DeepSeek，连败达阈值后自动升级', () => {
  const profile = DEFAULT_PROFILES.find((p) => p.id === 'ratio-10')!;
  const normal = resolveRoleForPhase({
    profile,
    roles: DEFAULT_ROLES,
    phase: 'implement',
    consecutiveFailures: 0,
  });
  assert.equal(normal.role.id, 'executor-deepseek');
  assert.equal(normal.escalated, false);

  const escalated = resolveRoleForPhase({
    profile,
    roles: DEFAULT_ROLES,
    phase: 'repair',
    consecutiveFailures: 2,
  });
  assert.equal(escalated.role.id, 'executor-codex');
  assert.equal(escalated.escalated, true);
});

test('混搭档位：便宜执行 + 贵审核正确路由到不同成本模型', () => {
  const mix = DEFAULT_PROFILES.find((p) => p.id === 'mix-cheap-exec-strong-review')!;
  const exec = resolveRoleForPhase({ profile: mix, roles: DEFAULT_ROLES, phase: 'implement' });
  const rev = resolveRoleForPhase({ profile: mix, roles: DEFAULT_ROLES, phase: 'review' });
  assert.equal(exec.role.modelConfig.costTier, 'cheap');
  assert.equal(rev.role.modelConfig.costTier, 'strong');
});

test('PromptPipeline 支持开闭原则扩展中间件与 Skill 文件注入', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-skill-'));
  const skillFile = path.join(tmpDir, 'SKILL.md');
  fs.writeFileSync(skillFile, '# Demo Skill\n遵守极简原则', 'utf8');

  const pipeline = new PromptPipeline();
  const optimizerMw: PromptMiddleware = {
    name: 'mock-optimizer',
    apply(ctx) {
      ctx.sections.push('# 自动优化提示词\n已强化验收边界');
    },
  };
  pipeline.use(optimizerMw, 'output-discipline');

  const compiled = await pipeline.compile({
    cwd: tmpDir,
    role: DEFAULT_ROLES[1],
    userPrompt: '重构支付服务',
    skills: [skillFile],
    mcpHints: ['code-search'],
  });

  assert.match(compiled.compiledPrompt, /Demo Skill/);
  assert.match(compiled.compiledPrompt, /自动优化提示词/);
  assert.match(compiled.compiledPrompt, /code-search/);
  assert.deepEqual(compiled.resolvedSkills, [skillFile]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Reasonix 与 Codex 流式事件解析器能正确归一化事件与 Token 指标', () => {
  const events: Array<{ kind: string; title?: string; filePath?: string }> = [];
  let sid = '';
  let tokens = 0;

  const rState = {
    sessionId: undefined as string | undefined,
    lastAssistantText: '',
    steps: 0,
    pendingThinking: '',
    pendingText: '',
  };
  parseReasonixStreamLine(
    JSON.stringify({ kind: 'user_message', sessionId: 'rs-001', text: '回显应被忽略' }),
    { onEvent: (e) => events.push(e), onSessionId: (s) => (sid = s), onMetrics: () => {} },
    rState,
  );
  parseReasonixStreamLine(
    JSON.stringify({ kind: 'message', text: '你好' }),
    { onEvent: (e) => events.push(e), onSessionId: () => {}, onMetrics: () => {} },
    rState,
  );
  parseReasonixStreamLine(
    JSON.stringify({ kind: 'message', text: '世界' }),
    { onEvent: (e) => events.push(e), onSessionId: () => {}, onMetrics: () => {} },
    rState,
  );
  flushReasonixBuffers(
    { onEvent: (e) => events.push(e), onSessionId: () => {}, onMetrics: () => {} },
    rState,
  );
  parseReasonixStreamLine(
    JSON.stringify({
      type: 'tool_use',
      session_id: 'rs-001',
      name: 'Edit',
      input: { file_path: 'src/app.ts' },
      usage: { promptTokens: 1200, completionTokens: 300 },
    }),
    {
      onEvent: (e) => events.push(e),
      onSessionId: (s) => (sid = s),
      onMetrics: (m) => (tokens += (m.inputTokens ?? 0) + (m.outputTokens ?? 0)),
    },
    rState,
  );
  assert.equal(sid, 'rs-001');
  assert.equal(tokens, 1500);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'assistant_msg');
  assert.equal(events[1].kind, 'tool_call');
  assert.equal(events[1].filePath, 'src/app.ts');

  const cEvents: Array<{ kind: string }> = [];
  let cSid = '';
  const cState = { sessionId: undefined as string | undefined, lastAssistantText: '', steps: 0 };
  parseCodexJsonLine(
    JSON.stringify({ type: 'thread.started', thread_id: 'th-999' }),
    { onEvent: (e) => cEvents.push(e), onSessionId: (s) => (cSid = s), onMetrics: () => {} },
    cState,
  );
  parseCodexJsonLine(
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '审查通过' } }),
    { onEvent: (e) => cEvents.push(e), onSessionId: () => {}, onMetrics: () => {} },
    cState,
  );
  assert.equal(cSid, 'th-999');
  assert.equal(cEvents[0].kind, 'assistant_msg');
});

test('Orchestrator：支持异步信箱续跑、宿主内部模型托管与拼好饭占比统计', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-store-'));
  const store = new JsonlRunStore(tmpData);
  const calls: Array<{ prompt: string; resumeSessionId?: string }> = [];

  const mockAdapter: WorkerAdapter = {
    id: 'reasonix',
    displayName: 'Mock DeepSeek',
    executionMode: 'local',
    capabilities: { streaming: true, resume: true, review: false, metrics: true, thinking: true },
    run(req, cb) {
      calls.push({ prompt: req.prompt, resumeSessionId: req.resumeSessionId });
      cb.onSessionId('mock-sess-1');
      cb.onMetrics({ inputTokens: 8000, outputTokens: 2000, steps: 5 });
      cb.onEvent({ kind: 'assistant_msg', text: `完成: ${req.prompt.slice(0, 20)}` });
      return {
        promise: Promise.resolve({
          exitCode: 0,
          sessionId: 'mock-sess-1',
          summary: 'Mock 阶段完成',
        }),
        abort() {},
      };
    },
  };

  const registry = new AdapterRegistry();
  registry.register(mockAdapter);
  registry.register(new HostDelegatedAdapter());

  const orch = new OrchestratorService({ store, adapters: registry });
  const pipeline = orch.createPipeline({
    title: '测试流水线',
    cwd: tmpData,
    profileId: 'ratio-10',
  });

  // 1. 派发廉价执行者
  const spawned = await orch.spawnAgent({
    pipelineId: pipeline.id,
    phase: 'implement',
    prompt: '实现核心逻辑',
  });
  await new Promise((r) => setTimeout(r, 40));

  // 2. 真人发消息追问 -> 自动按 sessionId 续跑
  await orch.sendMessage({
    agentId: spawned.agent.id,
    from: 'human',
    content: '顺手补一个空值判断',
    mode: 'followup',
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resumeSessionId, 'mock-sess-1');
  assert.match(calls[1].prompt, /顺手补一个空值判断/);

  // 3. 派发宿主内部多模型（host-delegated）并回写结果
  const hostAgent = await orch.spawnAgent({
    pipelineId: pipeline.id,
    phase: 'review',
    roleId: 'worker-host-pro',
    prompt: '审核刚才的改动',
  });
  assert.equal(hostAgent.agent.status, 'waiting_host');

  orch.reportHostAgentResult({
    agentId: hostAgent.agent.id,
    status: 'completed',
    summary: '未发现回归风险',
    metrics: { inputTokens: 1000, outputTokens: 200, steps: 1 },
  });

  const snap = await orch.getSnapshot(pipeline.id, 0);
  const ratio = computeRatioBreakdown(
    snap.pipelines[0],
    snap.agents,
    snap.profiles.find((p) => p.id === 'ratio-10')!,
  );
  assert.ok(ratio.totalTokens >= 11_200);
  assert.ok(ratio.actualStrongRatio < 0.2, `期望强模型占比 < 20%，实际 ${ratio.actualStrongRatio}`);

  const digest = orch.getPipelineDigest(pipeline.id);
  assert.match(digest, /测试流水线/);
  assert.match(digest, /未发现回归风险/);

  fs.rmSync(tmpData, { recursive: true, force: true });
});
