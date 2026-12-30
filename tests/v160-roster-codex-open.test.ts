import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunResult,
} from '../src/adapters/registry.js';
import { buildPipelineDag } from '../src/core/dag.js';
import {
  OrchestratorService,
  buildTeamRosterSummary,
  defaultInternalBossDisplayName,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import {
  isSafeLoopbackWorkbenchUrl,
  openLocalWorkbenchInBrowser,
} from '../src/hosts/mcp-server.js';
import type {
  AgentRunRecord,
  BossSessionState,
  PipelineRecord,
} from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';

/* ------------------ 公共测试辅助 ------------------ */

function makeAgent(
  overrides: Partial<AgentRunRecord> & { id: string; pipelineId: string },
): AgentRunRecord {
  const iso = '2026-12-27T10:00:00.000Z';
  const base: AgentRunRecord = {
    id: overrides.id,
    pipelineId: overrides.pipelineId,
    phase: 'implement',
    roleId: 'executor-deepseek',
    roleLabel: 'Reasonix CLI · deepseek-flash（执行）',
    archetype: 'executor',
    adapter: 'reasonix',
    executionMode: 'local',
    model: 'deepseek-flash',
    costTier: 'cheap',
    permissionMode: 'accept-edits',
    cwd: os.tmpdir(),
    workspaceMode: 'shared',
    status: 'completed',
    userPrompt: '测试任务',
    compiledPrompt: '测试任务',
    injectedSkills: [],
    injectedMcpHints: [],
    createdAt: iso,
    updatedAt: iso,
    finishedAt: iso,
    metrics: { inputTokens: 100, outputTokens: 20, steps: 1 },
  };
  return { ...base, ...overrides } as AgentRunRecord;
}

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  const iso = '2026-12-27T10:00:00.000Z';
  const base: PipelineRecord = {
    id: overrides.id,
    title: 'v1.6.0 花名册与 Codex 打开单测流水线',
    cwd: os.tmpdir(),
    hostKind: 'codex',
    profileId: 'ratio-10',
    status: 'active',
    createdAt: iso,
    updatedAt: iso,
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 120, outputTokens: 30, steps: 1 },
  };
  return { ...base, ...overrides } as PipelineRecord;
}

/** 永不结束的本地 Mock 适配器：让 Agent 保持 running，避免测试中触发真实引擎进程与后台续跑副作用 */
function makePendingAdapter(id: string): WorkerAdapter {
  return {
    id,
    displayName: `Pending ${id}`,
    harness: 'Reasonix',
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: false,
      metrics: true,
      thinking: false,
    },
    run() {
      const promise = new Promise<WorkerRunResult>(() => {});
      return { promise, abort() {} };
    },
  };
}

/* ------------------ 测试 1：版本号统一 2.4.0 ------------------ */

test('1. APP_VERSION === 2.4.0 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.4.0');
  assert.equal(pkg.version, '2.4.0');
  assert.equal(plugin.version, '2.4.0');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：外部主直派两层图隐藏 boss:internal 占位层；激活真实 Boss 后三层图 displayName 优先真实值 ------------------ */

test('2. buildPipelineDag：未激活真实 Boss 时两层直派图不生成 boss:internal（0 Token · 待激活）占位节点；激活后 displayName/title 优先使用真实 boss displayName', () => {
  assert.equal(defaultInternalBossDisplayName(), '项目经理-Max');

  const pipeline = makePipeline({ id: 'pf-v160-boss-virtual' });
  const directDag = buildPipelineDag(pipeline, []);
  const directBossNodes = directDag.nodes.filter(
    (n) => n.kind === 'internal_boss',
  );
  assert.equal(
    directBossNodes.length,
    0,
    '未激活真实 Boss 时绝不再生成 boss:internal 占位节点',
  );
  assert.ok(
    !directDag.nodes.some(
      (n) => n.id === 'boss:internal' || n.subtitle === '0 Token · 待激活',
    ),
    '两层直派图不应出现 boss:internal 或「0 Token · 待激活」占位卡',
  );
  assert.ok(
    !directDag.edges.some(
      (e) => e.from === 'boss:internal' || e.to === 'boss:internal',
    ),
    '两层直派图不得出现指向 / 来自 boss:internal 的边',
  );

  // 激活真实 Boss：优先使用真实 boss agent 的 displayName
  const bossAgent = makeAgent({
    id: 'ag-boss-v160',
    pipelineId: pipeline.id,
    phase: 'plan',
    roleId: 'reviewer-deepseek',
    roleLabel: '内部主 Agent · 审核员',
    archetype: 'reviewer',
    adapter: 'reasonix',
    model: 'deepseek-flash',
    status: 'completed',
    displayName: '项目经理-Claire',
    isInternalBoss: true,
  });
  const bossState: BossSessionState = {
    pipelineId: pipeline.id,
    bossAgentId: bossAgent.id,
    roleId: 'reviewer-deepseek',
    model: 'deepseek-flash',
    status: 'idle',
    updatedAt: '2026-12-27T10:05:00.000Z',
    messages: [],
  };
  const realDag = buildPipelineDag(pipeline, [bossAgent], bossState);
  const realBossNode = realDag.nodes.find((n) => n.id === 'boss:internal');
  assert.ok(realBossNode);
  assert.equal(realBossNode!.displayName, '项目经理-Claire');
  assert.equal(realBossNode!.title, '项目经理-Claire');
  assert.equal(realBossNode!.isVirtual, false);
});

/* ------------------ 测试 3：全员互知人名花名册（纯函数 + 子 Agent 编译 prompt 注入） ------------------ */

test('3. buildTeamRosterSummary 正确列出外部主、项目经理-Max 与子 Agent 拟人名；spawnAgent 编译后的 compiledPrompt 含自身称呼、团队花名册与上游交接人', async () => {
  // 3a. 纯函数直接校验
  const pipeline = makePipeline({ id: 'pf-v160-roster-pure', hostKind: 'codex' });
  const alex = makeAgent({
    id: 'ag-roster-1',
    pipelineId: pipeline.id,
    phase: 'implement',
    displayName: '程序员-Alex',
    status: 'completed',
  });
  const luna = makeAgent({
    id: 'ag-roster-2',
    pipelineId: pipeline.id,
    phase: 'review',
    roleId: 'reviewer-deepseek',
    roleLabel: 'Reasonix CLI · deepseek-flash（只读审核）',
    archetype: 'reviewer',
    displayName: '审核员-Luna',
    status: 'running',
  });
  const summary = buildTeamRosterSummary(pipeline, [alex, luna], undefined, alex.id);
  assert.ok(summary.includes('团队花名册：外部主(Codex)'), summary);
  assert.ok(summary.includes('内部主=项目经理-Max'), summary);
  assert.ok(summary.includes('程序员-Alex(implement/执行结束)'), summary);
  assert.ok(summary.includes('审核员-Luna(review/执行中)'), summary);
  assert.ok(summary.includes('你的称呼：程序员-Alex'), summary);

  // 3b. spawnAgent 编译后的 compiledPrompt 注入团队花名册与自身称呼
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v160-roster-'));
  try {
    const store = new JsonlRunStore(path.join(tmpRoot, 'data'));
    const workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const registry = new AdapterRegistry();
    registry.register(makePendingAdapter('reasonix'));
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      brainRoot: path.join(tmpRoot, 'brain'),
      codexSessionsRoot: path.join(tmpRoot, 'codex-sessions'),
      skipOrphanReconcile: true,
    });

    const first = await orch.spawnAgent({
      title: 'v160 花名册测试',
      cwd: workDir,
      phase: 'implement',
      roleId: 'executor-deepseek',
      prompt: '请实现导出 CSV 功能',
    });
    assert.match(
      first.agent.displayName ?? '',
      /^程序员-/,
      `第一个执行子 Agent 应分配程序员拟人名，实际=${first.agent.displayName}`,
    );
    const firstPrompt = first.agent.compiledPrompt;
    assert.ok(firstPrompt.includes('团队花名册：外部主('), '编译后 prompt 应含团队花名册');
    assert.ok(firstPrompt.includes('内部主=项目经理-Max'), '编译后 prompt 应含内部主 项目经理-Max');
    assert.ok(
      firstPrompt.includes(`你的称呼：${first.agent.displayName}`),
      '编译后 prompt 应含自身称呼',
    );

    const second = await orch.spawnAgent({
      pipelineId: first.pipeline.id,
      phase: 'review',
      roleId: 'reviewer-deepseek',
      prompt: '请只读审核实现',
      parentAgentIds: [first.agent.id],
    });
    assert.match(
      second.agent.displayName ?? '',
      /^审核员-/,
      `审核子 Agent 应分配审核员拟人名，实际=${second.agent.displayName}`,
    );
    const secondPrompt = second.agent.compiledPrompt;
    assert.ok(
      secondPrompt.includes(`你的称呼：${second.agent.displayName}`),
      '第二个子 Agent 应知道自己的称呼',
    );
    assert.ok(
      secondPrompt.includes(`${first.agent.displayName}(implement/`),
      '第二个子 Agent 花名册应列出已派发的同伴拟人名与状态',
    );
    assert.ok(
      secondPrompt.includes(`上游交接自：${first.agent.displayName}`),
      '第二个子 Agent 应显式知道上游交接自谁',
    );

    /* ------------------ 测试 4：getPipelineDigest 包含拟人化 displayName ------------------ */
    const digest = orch.getPipelineDigest(first.pipeline.id);
    assert.ok(
      digest.includes('内部主：项目经理-Max'),
      `getPipelineDigest 应带出 内部主：项目经理-Max，实际：${digest}`,
    );
    assert.ok(
      digest.includes(first.agent.displayName!),
      `getPipelineDigest 应包含子 Agent 拟人名 ${first.agent.displayName}`,
    );
    assert.ok(
      digest.includes(`- [${first.agent.status}] ${first.agent.displayName} (${first.agent.id})`),
      `getPipelineDigest 花名册应含 [status] 拟人名 (id) 格式，实际：${digest}`,
    );
    assert.ok(
      digest.includes(second.agent.displayName!),
      `getPipelineDigest 应包含审核子 Agent 拟人名 ${second.agent.displayName}`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：Codex 一键浏览器打开的安全环回白名单 ------------------ */

test('5. isSafeLoopbackWorkbenchUrl 严格仅允许 http://127.0.0.1:<port>/...（或 localhost），拒绝非环回 / shell 元字符 / 非 http 协议', () => {
  assert.equal(
    isSafeLoopbackWorkbenchUrl('http://127.0.0.1:3777/?pipeline=pf-v160-demo'),
    true,
  );
  assert.equal(
    isSafeLoopbackWorkbenchUrl('http://localhost:3777/?pipeline=pf-v160-demo'),
    true,
  );

  const unsafeUrls = [
    'http://evil.example.com:3777/?pipeline=x',
    'http://127.0.0.1.evil.com:3777/?pipeline=x',
    'https://127.0.0.1:3777/?pipeline=x',
    'file:///C:/Windows/system32/cmd.exe',
    'http://127.0.0.1:3777/?pipeline=x&calc.exe',
    'http://127.0.0.1:3777/?pipeline=x|whoami',
    'http://127.0.0.1:3777/?pipeline=%PATH%',
    'http://127.0.0.1:3777/?pipeline=x$(whoami)',
    'http://127.0.0.1:3777/?pipeline="x"',
    'http://127.0.0.1:3777/?pipeline=x;whoami',
    'http://127.0.0.1/?pipeline=x',
    'http://127.0.0.1:99999/?pipeline=x',
    '',
  ];
  for (const url of unsafeUrls) {
    assert.equal(
      isSafeLoopbackWorkbenchUrl(url),
      false,
      `应拒绝非安全环回 URL: ${url}`,
    );
  }
  // 不安全 URL 绝不触发 spawn，直接静默降级返回 false
  assert.equal(openLocalWorkbenchInBrowser('http://evil.example.com:3777/'), false);
  assert.equal(openLocalWorkbenchInBrowser('cmd /c calc'), false);
});
