import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleHookPayload } from '../src/bin/hook.js';
import {
  DEFAULT_PROFILES,
  DEFAULT_ROLES,
  DEFAULT_TELEMETRY,
  normalizeTelemetry,
} from '../src/core/defaults.js';
import { resolveRoleForPhase } from '../src/core/routing.js';
import {
  evaluateActionGovernanceDecision,
  evaluateGovernanceDecision,
} from '../src/core/supervisor.js';
import {
  applyLocalPluginUpgrade,
  classifyUpgradeImpact,
} from '../src/core/updater.js';
import type { TelemetryConfig } from '../src/shared/types.js';

const BYTES_PER_TOKEN = 3.5;

function bytesForTokens(tokens: number): number {
  return Math.ceil(tokens * BYTES_PER_TOKEN);
}

function telemetryOf(
  overrides: Partial<TelemetryConfig> = {},
): TelemetryConfig {
  return normalizeTelemetry({ ...DEFAULT_TELEMETRY, ...overrides });
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonFile(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function writeTextFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writePipelineFixture(
  dataDir: string,
  pipelineId: string,
  opts: {
    hostConversationId: string;
    baselineBytes?: number;
    lastSpawnHostBytes?: number;
    status?: string;
  },
): void {
  writeJsonFile(path.join(dataDir, 'runs', pipelineId, 'pipeline.json'), {
    id: pipelineId,
    title: 'fixture-pipeline',
    cwd: dataDir,
    hostKind: 'antigravity',
    hostConversationId: opts.hostConversationId,
    primaryHostBaselineBytes: opts.baselineBytes,
    lastSpawnHostBytes: opts.lastSpawnHostBytes,
    profileId: 'ratio-10',
    status: opts.status ?? 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
  });
}

function writeAgentFixture(
  dataDir: string,
  pipelineId: string,
  agentId: string,
  opts: {
    costTier?: 'cheap' | 'standard' | 'strong';
    status?: string;
    executionMode?: 'local' | 'host-delegated';
    createdAt?: string;
  } = {},
): void {
  const createdAt = opts.createdAt ?? new Date().toISOString();
  writeJsonFile(
    path.join(dataDir, 'runs', pipelineId, 'agents', `${agentId}.json`),
    {
      id: agentId,
      pipelineId,
      phase: 'implement',
      roleId: 'executor-deepseek',
      roleLabel: 'fixture-agent',
      archetype: 'executor',
      adapter: 'reasonix',
      executionMode: opts.executionMode ?? 'local',
      model: 'deepseek-flash',
      costTier: opts.costTier ?? 'cheap',
      permissionMode: 'accept-edits',
      cwd: dataDir,
      workspaceMode: 'shared',
      status: opts.status ?? 'running',
      userPrompt: 'fixture',
      compiledPrompt: 'fixture',
      injectedSkills: [],
      injectedMcpHints: [],
      createdAt,
      updatedAt: createdAt,
      metrics: { inputTokens: 0, outputTokens: 0, steps: 0 },
    },
  );
}

interface ActionStateEntry {
  resetKey: string;
  editedFiles: string[];
}

function readActionStateFile(
  statePath: string,
): Record<string, ActionStateEntry> {
  return JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<
    string,
    ActionStateEntry
  >;
}

/* ------------------ 1. ratio 档位 plan 角色修复 ------------------ */

test('v0.3.0 档位修复：ratio-10 / ratio-20 / mix 的 plan 阶段默认路由到 reviewer-deepseek', () => {
  for (const profileId of [
    'ratio-10',
    'ratio-20',
    'mix-cheap-exec-strong-review',
  ]) {
    const profile = DEFAULT_PROFILES.find((item) => item.id === profileId);
    assert.ok(profile, `应存在档位 ${profileId}`);
    assert.equal(profile.phaseRoles.plan, 'reviewer-deepseek');
    const routed = resolveRoleForPhase({
      profile,
      roles: DEFAULT_ROLES,
      phase: 'plan',
    });
    assert.equal(routed.role.id, 'reviewer-deepseek');
    assert.equal(routed.role.permissionMode, 'read-only');
    for (const hostRoleId of ['manager-host', 'worker-host-pro']) {
      const explicit = resolveRoleForPhase({
        profile,
        roles: DEFAULT_ROLES,
        phase: 'plan',
        overrideRoleId: hostRoleId,
      });
      assert.equal(explicit.role.id, hostRoleId);
    }
  }

  const ratio30 = DEFAULT_PROFILES.find((item) => item.id === 'ratio-30');
  assert.ok(ratio30);
  assert.equal(ratio30.phaseRoles.plan, 'manager-host');
});

/* ------------------ 2. Token 级治理决策（兼容保留） ------------------ */

test('evaluateGovernanceDecision 覆盖 ok/warn/ask/block、自定义阈值、会话豁免、活跃廉价子 Agent 与 off 模式', () => {
  const base = {
    telemetry: telemetryOf(),
    conversationId: 'conv-gov',
    baselineBytes: 1000,
    hasActiveCheapAgent: false,
  };

  const ok = evaluateGovernanceDecision({
    ...base,
    currentTranscriptBytes: 1000 + bytesForTokens(5000),
  });
  assert.equal(ok.level, 'ok');
  assert.equal(ok.mode, 'enforce');
  assert.ok(ok.deltaTokens >= 4900 && ok.deltaTokens <= 5100);

  const warn = evaluateGovernanceDecision({
    ...base,
    currentTranscriptBytes: 1000 + bytesForTokens(10000),
  });
  assert.equal(warn.level, 'warn');
  assert.match(warn.reason, /pipeline_create/);
  assert.match(warn.reason, /agent_spawn/);
  assert.match(warn.reason, /DeepSeek/);
  assert.match(warn.reason, /telemetry_configure/);
  assert.match(warn.reason, /bypassedConversations/);
  assert.ok(warn.modelReminder && warn.modelReminder.includes(warn.reason));

  const ask = evaluateGovernanceDecision({
    ...base,
    currentTranscriptBytes: 1000 + bytesForTokens(18000),
  });
  assert.equal(ask.level, 'ask');

  const block = evaluateGovernanceDecision({
    ...base,
    currentTranscriptBytes: 1000 + bytesForTokens(28000),
  });
  assert.equal(block.level, 'block');
  assert.match(block.modelReminder ?? '', /强制管控/);

  const custom = evaluateGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ warnTokens: 100, askTokens: 200, blockTokens: 300 }),
    currentTranscriptBytes: 1000 + bytesForTokens(250),
  });
  assert.equal(custom.level, 'ask');

  const bypassed = evaluateGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ bypassedConversations: ['conv-gov'] }),
    currentTranscriptBytes: 1000 + bytesForTokens(50000),
  });
  assert.equal(bypassed.level, 'ok');
  assert.equal(bypassed.bypassed, true);

  const activeCheap = evaluateGovernanceDecision({
    ...base,
    hasActiveCheapAgent: true,
    currentTranscriptBytes: 1000 + bytesForTokens(50000),
  });
  assert.equal(activeCheap.level, 'ok');
  assert.equal(activeCheap.hasActiveCheapAgent, true);

  const offMode = evaluateGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ governanceMode: 'off' }),
    currentTranscriptBytes: 1000 + bytesForTokens(50000),
  });
  assert.equal(offMode.level, 'ok');
  assert.equal(offMode.mode, 'off');

  const disabled = evaluateGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ supervisorEnabled: false }),
    currentTranscriptBytes: 1000 + bytesForTokens(50000),
  });
  assert.equal(disabled.level, 'ok');

  const fixedThresholds = normalizeTelemetry({
    warnTokens: 30000,
    askTokens: 20000,
    blockTokens: 10000,
  });
  assert.equal(fixedThresholds.warnTokens, 10000);
  assert.equal(fixedThresholds.askTokens, 18000);
  assert.equal(fixedThresholds.blockTokens, 28000);

  const cleaned = normalizeTelemetry({
    bypassedConversations: [' conv-a ', 'conv-a', '', '  ', 'conv-b'],
  });
  assert.deepEqual(cleaned.bypassedConversations, ['conv-a', 'conv-b']);
  assert.equal(cleaned.governanceMode, 'enforce');
  assert.equal(cleaned.stopGuardEnabled, true);
});

/* ------------------ 3. 动作级文件门禁决策（v0.3.1） ------------------ */

test('v0.3.1 evaluateActionGovernanceDecision 按直改不同文件数分级，并尊重豁免/活跃子 Agent/off 模式与默认阈值归一', () => {
  assert.equal(DEFAULT_TELEMETRY.askDirectFiles, 3);
  assert.equal(DEFAULT_TELEMETRY.blockDirectFiles, 5);
  const defaults = normalizeTelemetry({});
  assert.equal(defaults.askDirectFiles, 3);
  assert.equal(defaults.blockDirectFiles, 5);

  const fixedInvalid = normalizeTelemetry({
    askDirectFiles: 4,
    blockDirectFiles: 3,
  });
  assert.equal(fixedInvalid.askDirectFiles, 4);
  assert.equal(fixedInvalid.blockDirectFiles, 6);

  const fixedLargeAsk = normalizeTelemetry({
    askDirectFiles: 6,
    blockDirectFiles: 4,
  });
  assert.equal(fixedLargeAsk.askDirectFiles, 6);
  assert.equal(fixedLargeAsk.blockDirectFiles, 8);

  const fallbackBad = normalizeTelemetry({
    askDirectFiles: 0,
    blockDirectFiles: -5,
  });
  assert.equal(fallbackBad.askDirectFiles, 3);
  assert.equal(fallbackBad.blockDirectFiles, 5);

  const base = {
    telemetry: telemetryOf(),
    conversationId: 'conv-action',
    hasActiveCheapAgent: false,
  };
  const at = (distinctEditedFilesCount: number) =>
    evaluateActionGovernanceDecision({ ...base, distinctEditedFilesCount });

  assert.equal(at(0).level, 'ok');
  assert.equal(at(2).level, 'ok');
  const ask = at(3);
  assert.equal(ask.level, 'ask');
  assert.match(ask.reason, /3 个不同文件/);
  assert.match(ask.reason, /审批阈值 3 \/ 强拦阈值 5/);
  assert.match(ask.reason, /pipeline_create/);
  assert.match(ask.reason, /agent_spawn/);
  assert.match(ask.reason, /DeepSeek/);
  assert.match(ask.reason, /telemetry_configure/);
  assert.match(ask.reason, /单会话豁免/);
  assert.match(ask.modelReminder ?? '', /动作审批/);

  const block = at(5);
  assert.equal(block.level, 'block');
  assert.match(block.modelReminder ?? '', /动作门禁/);

  const bypassed = evaluateActionGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ bypassedConversations: ['conv-action'] }),
    distinctEditedFilesCount: 9,
  });
  assert.equal(bypassed.level, 'ok');
  assert.equal(bypassed.bypassed, true);

  const activeCheap = evaluateActionGovernanceDecision({
    ...base,
    hasActiveCheapAgent: true,
    distinctEditedFilesCount: 9,
  });
  assert.equal(activeCheap.level, 'ok');
  assert.equal(activeCheap.hasActiveCheapAgent, true);

  const offMode = evaluateActionGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ governanceMode: 'off' }),
    distinctEditedFilesCount: 9,
  });
  assert.equal(offMode.level, 'ok');
  assert.equal(offMode.mode, 'off');

  const disabled = evaluateActionGovernanceDecision({
    ...base,
    telemetry: telemetryOf({ supervisorEnabled: false }),
    distinctEditedFilesCount: 9,
  });
  assert.equal(disabled.level, 'ok');

  const custom = telemetryOf({ askDirectFiles: 2, blockDirectFiles: 4 });
  assert.equal(
    evaluateActionGovernanceDecision({
      ...base,
      telemetry: custom,
      distinctEditedFilesCount: 1,
    }).level,
    'ok',
  );
  assert.equal(
    evaluateActionGovernanceDecision({
      ...base,
      telemetry: custom,
      distinctEditedFilesCount: 2,
    }).level,
    'ask',
  );
  assert.equal(
    evaluateActionGovernanceDecision({
      ...base,
      telemetry: custom,
      distinctEditedFilesCount: 4,
    }).level,
    'block',
  );
});

/* ------------------ 4. 原生 Hooks 事件处理：KV 缓存零破坏与动作级计数 ------------------ */

test('v0.3.1 plugin/hooks.json 仅注册 PreToolUse(edit_file|write_file) 与 Stop，绝不含 SessionStart / PreInvocation', () => {
  const hooksJsonPath = path.resolve(process.cwd(), 'plugin', 'hooks.json');
  const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<
    string,
    Record<string, unknown>
  >;
  const hookDef = parsed['agent-sidecar-governance'];
  assert.ok(hookDef, 'hooks.json 顶层必须使用命名 Hook 对象包裹事件');
  assert.deepEqual(
    Object.keys(hookDef).sort(),
    ['PreToolUse', 'Stop'],
    '只应注册 PreToolUse 与 Stop，保证 100% KV 缓存零破坏',
  );
  assert.equal('SessionStart' in hookDef, false);
  assert.equal('PreInvocation' in hookDef, false);

  const preToolUse = hookDef.PreToolUse as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(preToolUse) && preToolUse.length === 1);
  assert.equal(preToolUse[0].matcher, 'edit_file|write_file');
  const preHooks = preToolUse[0].hooks as Array<Record<string, unknown>>;
  assert.equal(preHooks.length, 1);
  assert.equal(preHooks[0].type, 'command');
  assert.equal(preHooks[0].command, 'node ./bin/hook.mjs');
  assert.equal(preHooks[0].timeout, 5);

  const stop = hookDef.Stop as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(stop) && stop.length === 1);
  assert.equal(stop[0].type, 'command');
  assert.equal(stop[0].command, 'node ./bin/hook.mjs');
  assert.equal(stop[0].timeout, 5);
});

test('v0.3.1 SessionStart 与 PreInvocation 零前缀破坏：任何条件下均返回空对象 {}', () => {
  const tmpRoot = makeTempDir('pinhaofan-hook-zero-inject-');
  const dataDir = path.join(tmpRoot, 'data');
  try {
    assert.deepEqual(
      handleHookPayload(
        { hookEventName: 'SessionStart', conversationId: 'conv-s1' },
        { dataDir },
      ),
      {},
    );
    assert.deepEqual(
      handleHookPayload(
        { hookEventName: 'PreInvocation', conversationId: 'conv-s1' },
        { dataDir },
      ),
      {},
    );

    // 即使存在运行中廉价子 Agent 与历史流水线，也不注入任何动态消息
    writePipelineFixture(dataDir, 'pipe-zero', {
      hostConversationId: 'conv-s1',
      baselineBytes: 1000,
    });
    writeAgentFixture(dataDir, 'pipe-zero', 'agent-zero', {
      costTier: 'cheap',
      status: 'running',
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    assert.deepEqual(
      handleHookPayload(
        { hookEventName: 'PreInvocation', conversationId: 'conv-s1' },
        { dataDir },
      ),
      {},
    );
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: { governanceMode: 'enforce' },
    });
    assert.deepEqual(
      handleHookPayload(
        { hookEventName: 'SessionStart', conversationId: 'conv-s1' },
        { dataDir },
      ),
      {},
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.3.1 PreToolUse 动作级文件计数：allow/force_ask/deny、去重、派发重置、单会话豁免与非改码工具放行', () => {
  const tmpRoot = makeTempDir('pinhaofan-hook-action-');
  const dataDir = path.join(tmpRoot, 'data');
  const artifactDir = path.join(tmpRoot, 'artifact');
  const conversationId = 'conv-act';
  try {
    writePipelineFixture(dataDir, 'pipe-act', {
      hostConversationId: conversationId,
      baselineBytes: 1000,
    });

    const callTool = (
      name: string,
      args: Record<string, unknown>,
      id = 'toolu_x',
      field: 'args' | 'arguments' = 'args',
    ): Record<string, unknown> =>
      handleHookPayload(
        {
          hookEventName: 'PreToolUse',
          conversationId,
          artifactDirectoryPath: artifactDir,
          toolCall: { id, name, [field]: args },
        },
        { dataDir },
      );

    const statePath = path.join(
      artifactDir,
      'scratch',
      '.pinhaofan_hook_state.json',
    );
    const editedFilesOf = (): string[] =>
      readActionStateFile(statePath)[conversationId]?.editedFiles ?? [];

    // 非改码工具（只读、命令、编排、搜索）一律直接 allow，且不产生计数状态
    assert.deepEqual(
      callTool('read_file', { Path: 'src/read-only.ts' }, 'toolu_ro'),
      { decision: 'allow' },
    );
    assert.deepEqual(
      callTool(
        'run_command',
        { CommandLine: 'git status; Remove-Item -Force foo.txt' },
        'toolu_cmd',
      ),
      { decision: 'allow' },
    );
    assert.deepEqual(
      callTool('mcp_agent_pinhaofan_agent_spawn', { prompt: 'x' }, 'toolu_pfh'),
      { decision: 'allow' },
    );
    assert.deepEqual(
      callTool('search_code', { path: 'src/whatever.ts' }, 'toolu_search'),
      { decision: 'allow' },
    );
    assert.equal(
      fs.existsSync(statePath),
      false,
      '非改码工具不应创建动作计数状态文件',
    );

    // 第 1 个不同文件：allow
    assert.equal(
      callTool('write_file', { Path: 'src/a.ts' }, 'toolu_1').decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 1);

    // 重复改同一个文件（相对路径变体）：不重复累加
    assert.equal(
      callTool('edit_file', { path: './src/a.ts' }, 'toolu_2').decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 1);

    // 第 2 个不同文件：allow
    assert.equal(
      callTool('edit_file', { filePath: 'src/b.ts' }, 'toolu_3').decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 2);

    // 第 3 个不同文件：force_ask 审批，并先记录该文件
    const third = callTool(
      'edit_file',
      { target_file: 'src/c.ts' },
      'toolu_4',
    );
    assert.equal(third.decision, 'force_ask');
    assert.match(String(third.reason ?? ''), /动作审批/);
    assert.match(String(third.reason ?? ''), /pipeline_create/);
    assert.match(String(third.reason ?? ''), /agent_spawn/);
    assert.match(String(third.reason ?? ''), /DeepSeek/);
    assert.match(String(third.reason ?? ''), /telemetry_configure/);
    assert.match(String(third.reason ?? ''), /单会话豁免/);
    assert.equal(editedFilesOf().length, 3);

    // 第 4 个不同文件（兼容 toolCall.arguments 字段）：force_ask
    const fourth = callTool(
      'write_file',
      { TargetFile: 'src/d.ts' },
      'toolu_5',
    );
    assert.equal(fourth.decision, 'force_ask');
    assert.equal(editedFilesOf().length, 4);

    // 第 5 个不同文件（兼容 toolCall.arguments 包装）：enforce 模式硬 deny，且被拒文件不写入计数
    const fifth = callTool(
      'edit_file',
      { Path: 'src/e.ts' },
      'toolu_6',
      'arguments',
    );
    assert.equal(fifth.decision, 'deny');
    assert.match(String(fifth.reason ?? ''), /动作门禁/);
    assert.match(String(fifth.reason ?? ''), /pipeline_create/);
    assert.equal(
      editedFilesOf().length,
      4,
      '被拒绝的文件不应写入 editedFiles，保持真实计数',
    );

    // 再次编辑已记录的 src/d.ts：仍为 4 个不同文件 -> force_ask（证明被拒文件没有计数）
    assert.equal(
      callTool('edit_file', { Path: 'src/d.ts' }, 'toolu_7').decision,
      'force_ask',
    );
    // 再次尝试第 5 个文件 src/e.ts：仍然 deny
    assert.equal(
      callTool('edit_file', { Path: 'src/e.ts' }, 'toolu_8').decision,
      'deny',
    );

    // ask 模式：block 级降级为 force_ask，不硬拒，并记录该文件
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: { governanceMode: 'ask' },
    });
    const askModeFifth = callTool('edit_file', { Path: 'src/e.ts' }, 'toolu_9');
    assert.equal(askModeFifth.decision, 'force_ask');
    assert.equal(editedFilesOf().length, 5);

    // remind / off 模式：一律放行（仍记录计数）
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: { governanceMode: 'remind' },
    });
    assert.equal(
      callTool('edit_file', { Path: 'src/z1.ts' }, 'toolu_10').decision,
      'allow',
    );
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: { governanceMode: 'off' },
    });
    assert.equal(
      callTool('edit_file', { Path: 'src/z2.ts' }, 'toolu_11').decision,
      'allow',
    );

    // 派发新廉价子 Agent（createdAt 推进）后计数自动归零：恢复 enforce 后新文件重新从 1 计
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: { governanceMode: 'enforce' },
    });
    writeAgentFixture(dataDir, 'pipe-act', 'agent-cheap-new', {
      costTier: 'cheap',
      status: 'completed',
      executionMode: 'local',
      createdAt: '2026-12-26T10:00:00.000Z',
    });
    const afterSpawn = callTool(
      'write_file',
      { Path: 'src/f.ts' },
      'toolu_12',
    );
    assert.equal(afterSpawn.decision, 'allow');
    assert.equal(
      editedFilesOf().length,
      1,
      '派发新廉价子 Agent 后计数应自动归零',
    );

    // 单会话 bypassedConversations 放行：连续修改 5 个新文件（累计 6 个）全部 allow
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: {
        governanceMode: 'enforce',
        bypassedConversations: [conversationId],
      },
    });
    for (const file of ['g', 'h', 'i', 'j', 'k']) {
      const res = callTool(
        'edit_file',
        { Path: `src/${file}.ts` },
        `toolu_bypass_${file}`,
      );
      assert.equal(
        res.decision,
        'allow',
        `单会话豁免后 ${file}.ts 应放行`,
      );
    }

    // 无路径参数时按 toolCall.id 计一次，不崩溃
    const noPathRes = callTool('edit_file', {}, 'toolu_nopath');
    assert.ok(
      noPathRes.decision === 'allow' || noPathRes.decision === 'force_ask',
    );

    // 状态文件按 artifactDirectoryPath/scratch 落盘并包含 resetKey
    const entry = readActionStateFile(statePath)[conversationId];
    assert.ok(entry);
    assert.equal(typeof entry.resetKey, 'string');
    assert.ok(entry.resetKey.includes('2026-12-26T10:00:00.000Z|'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.3.1 PreToolUse 在已有运行中廉价子 Agent 时按 ok 放行且重置计数', () => {
  const tmpRoot = makeTempDir('pinhaofan-hook-active-cheap-');
  const dataDir = path.join(tmpRoot, 'data');
  const conversationId = 'conv-active-cheap';
  try {
    writePipelineFixture(dataDir, 'pipe-cheap', {
      hostConversationId: conversationId,
      baselineBytes: 1000,
    });
    writeAgentFixture(dataDir, 'pipe-cheap', 'agent-running', {
      costTier: 'cheap',
      status: 'running',
      executionMode: 'local',
      createdAt: '2026-12-26T11:00:00.000Z',
    });
    for (const file of ['a', 'b', 'c', 'd', 'e', 'f']) {
      const res = handleHookPayload(
        {
          hookEventName: 'PreToolUse',
          conversationId,
          toolCall: { id: `toolu_${file}`, name: 'edit_file', args: { path: `${file}.ts` } },
        },
        { dataDir },
      );
      assert.equal(res.decision, 'allow', `有运行中廉价子 Agent 时应放行 ${file}.ts`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.3.1 PreToolUse 临时草稿/测试目录豁免：artifact scratch 连续 6 个临时脚本全程 allow 且不计数，项目源码第 3/5 个仍触发 force_ask / deny', () => {
  const tmpRoot = makeTempDir('pinhaofan-hook-scratch-exempt-');
  const dataDir = path.join(tmpRoot, 'data');
  const artifactDir = path.join(tmpRoot, 'artifact');
  const conversationId = 'conv-scratch';
  try {
    writePipelineFixture(dataDir, 'pipe-scratch', {
      hostConversationId: conversationId,
      baselineBytes: 1000,
    });

    const callTool = (
      name: string,
      args: Record<string, unknown>,
      id: string,
    ): Record<string, unknown> =>
      handleHookPayload(
        {
          hookEventName: 'PreToolUse',
          conversationId,
          artifactDirectoryPath: artifactDir,
          toolCall: { id, name, args },
        },
        { dataDir },
      );

    const statePath = path.join(
      artifactDir,
      'scratch',
      '.pinhaofan_hook_state.json',
    );
    const editedFilesOf = (): string[] => {
      if (!fs.existsSync(statePath)) return [];
      return readActionStateFile(statePath)[conversationId]?.editedFiles ?? [];
    };

    // 主 AI 连续写入 artifactDirectoryPath/scratch/test1.mjs .. test6.mjs：全部 allow 且不计入
    for (let index = 1; index <= 6; index += 1) {
      const res = callTool(
        'write_file',
        { Path: path.join(artifactDir, 'scratch', `test${index}.mjs`) },
        `toolu_scratch_${index}`,
      );
      assert.equal(
        res.decision,
        'allow',
        `scratch/test${index}.mjs 应直接豁免放行`,
      );
      assert.equal(
        editedFilesOf().length,
        0,
        `scratch/test${index}.mjs 不应计入 editedFiles`,
      );
    }

    // Antigravity brain 临时草稿路径同样豁免且不计数
    const brainScratchFile = path.join(
      tmpRoot,
      '.gemini',
      'antigravity',
      'brain',
      'conv-scratch',
      'scratch',
      'draft.mjs',
    );
    assert.equal(
      callTool('write_file', { Path: brainScratchFile }, 'toolu_brain_draft')
        .decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 0);

    // 第 1 个项目源码文件：allow（累计 1）
    assert.equal(
      callTool(
        'write_file',
        { Path: 'src/guard-a.ts' },
        'toolu_guard_a',
      ).decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 1);

    // 中间再写临时脚本：仍 allow 且不改变项目文件计数
    assert.equal(
      callTool(
        'write_file',
        { Path: path.join(artifactDir, 'scratch', 'test7.mjs') },
        'toolu_scratch_7',
      ).decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 1);

    // 第 2 个项目源码文件：allow（累计 2）
    assert.equal(
      callTool(
        'edit_file',
        { filePath: 'src/guard-b.ts' },
        'toolu_guard_b',
      ).decision,
      'allow',
    );
    assert.equal(editedFilesOf().length, 2);

    // 第 3 个项目源码文件：正常触发 force_ask 审批
    const third = callTool(
      'edit_file',
      { Path: 'src/guard-c.ts' },
      'toolu_guard_c',
    );
    assert.equal(third.decision, 'force_ask');
    assert.match(String(third.reason ?? ''), /动作审批/);
    assert.equal(editedFilesOf().length, 3);

    // 第 4 个项目源码文件：force_ask（累计 4）
    const fourth = callTool(
      'write_file',
      { Path: 'src/guard-d.ts' },
      'toolu_guard_d',
    );
    assert.equal(fourth.decision, 'force_ask');
    assert.equal(editedFilesOf().length, 4);

    // 第 5 个项目源码文件：正常触发 enforce 硬 deny，且被拒文件不计入
    const fifth = callTool(
      'edit_file',
      { Path: 'src/guard-e.ts' },
      'toolu_guard_e',
    );
    assert.equal(fifth.decision, 'deny');
    assert.match(String(fifth.reason ?? ''), /动作门禁/);
    assert.equal(editedFilesOf().length, 4);

    // 前缀碰撞目录 scratch2 不享受豁免：作为第 5 个不同路径仍被 deny
    const prefixCollision = callTool(
      'write_file',
      { Path: path.join(artifactDir, 'scratch2', 'not-exempt.ts') },
      'toolu_scratch2_collision',
    );
    assert.equal(
      prefixCollision.decision,
      'deny',
      'scratch2 不得因前缀命中 scratch 豁免',
    );
    assert.equal(editedFilesOf().length, 4);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 5. Stop 钩子防忘等 ------------------ */

test('handleHookPayload Stop 在存在运行中外部子 Agent 时返回 continue，continuationActive 时放行防死循环', () => {
  const tmpRoot = makeTempDir('pinhaofan-hook-stop-');
  const dataDir = path.join(tmpRoot, 'data');
  try {
    writePipelineFixture(dataDir, 'pipe-stop', {
      hostConversationId: 'conv-stop',
      baselineBytes: 1000,
    });
    writeAgentFixture(dataDir, 'pipe-stop', 'agent-running', {
      costTier: 'cheap',
      status: 'running',
      executionMode: 'local',
    });
    writeAgentFixture(dataDir, 'pipe-stop', 'agent-host', {
      costTier: 'strong',
      status: 'running',
      executionMode: 'host-delegated',
    });

    const basePayload = {
      hookEventName: 'Stop',
      conversationId: 'conv-stop',
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    };
    const continued = handleHookPayload(basePayload, { dataDir });
    assert.equal(continued.decision, 'continue');
    assert.match(String(continued.reason ?? ''), /1 个外部子 Agent/);
    assert.match(String(continued.reason ?? ''), /pipeline_wait/);

    // 已有 continuationActive：返回 {} 防死循环
    assert.deepEqual(
      handleHookPayload({ ...basePayload, continuationActive: true }, { dataDir }),
      {},
    );
    // 非 NO_TOOL_CALL 终止原因：不干预
    assert.deepEqual(
      handleHookPayload(
        { ...basePayload, terminationReason: 'MAX_STEPS' },
        { dataDir },
      ),
      {},
    );

    // stopGuardEnabled=false 关闭防忘等守护
    writeJsonFile(path.join(dataDir, 'config.json'), {
      telemetry: { stopGuardEnabled: false },
    });
    assert.deepEqual(handleHookPayload(basePayload, { dataDir }), {});
    fs.rmSync(path.join(dataDir, 'config.json'), { force: true });

    // 子 Agent 全部完成：返回 {}
    writeAgentFixture(dataDir, 'pipe-stop', 'agent-running', {
      costTier: 'cheap',
      status: 'completed',
      executionMode: 'local',
    });
    assert.deepEqual(handleHookPayload(basePayload, { dataDir }), {});
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 6. 升级分级与 Hook 热更新同步 ------------------ */

test('classifyUpgradeImpact 识别 hooks.json 与 bin/hook.mjs，applyLocalPluginUpgrade 同步 hook 产物与 hooks.json', () => {
  const hooksConfigImpact = classifyUpgradeImpact(['hooks.json']);
  assert.equal(hooksConfigImpact.requiresNewChat, true);
  assert.equal(hooksConfigImpact.requiresAppRestart, false);
  assert.match(hooksConfigImpact.summary, /hooks\.json/);

  const hookBinImpact = classifyUpgradeImpact(['bin/hook.mjs']);
  assert.equal(hookBinImpact.hotReloadable, true);
  assert.equal(hookBinImpact.requiresNewChat, false);
  assert.equal(hookBinImpact.requiresAppRestart, false);
  assert.match(hookBinImpact.summary, /hook\.mjs|钩子/);

  const combined = classifyUpgradeImpact(['bin/hook.mjs', 'hooks.json']);
  assert.equal(combined.requiresNewChat, true);
  assert.equal(combined.hotReloadable, true);
  assert.equal(combined.requiresAppRestart, false);

  const tmpRoot = makeTempDir('pinhaofan-hook-upgrade-');
  const sourceRepoDir = path.join(tmpRoot, 'source');
  const pluginDir = path.join(tmpRoot, 'plugin');
  try {
    writeTextFile(
      path.join(sourceRepoDir, 'plugin', 'plugin.json'),
      '{"name":"agent-pinhaofan","version":"0.3.0"}',
    );
    writeTextFile(
      path.join(sourceRepoDir, 'plugin', 'hooks.json'),
      '{"SessionStart":[]}',
    );
    writeTextFile(path.join(sourceRepoDir, 'dist', 'server.mjs'), '// SERVER\n');
    writeTextFile(
      path.join(sourceRepoDir, 'dist', 'index.html'),
      '<html></html>\n',
    );
    writeTextFile(path.join(sourceRepoDir, 'dist', 'hook.mjs'), '// HOOK\n');
    fs.mkdirSync(pluginDir, { recursive: true });

    const result = applyLocalPluginUpgrade({
      sourceRepoDir,
      pluginDir,
      activeRunningCount: 0,
    });
    assert.equal(result.ok, true, result.message);
    const changed = result.impact?.changedFiles ?? [];
    assert.ok(changed.includes('bin/hook.mjs'), '应同步 dist/hook.mjs -> bin/hook.mjs');
    assert.ok(changed.includes('hooks.json'), '应同步 plugin/hooks.json -> hooks.json');
    assert.equal(
      fs.readFileSync(path.join(pluginDir, 'bin', 'hook.mjs'), 'utf8'),
      '// HOOK\n',
    );
    assert.equal(
      fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'),
      '{"SessionStart":[]}',
    );

    // 源缺少 dist/hook.mjs 时向后兼容跳过（不失败）
    const legacySource = path.join(tmpRoot, 'legacy-source');
    const legacyPlugin = path.join(tmpRoot, 'legacy-plugin');
    writeTextFile(
      path.join(legacySource, 'plugin', 'plugin.json'),
      '{"name":"agent-pinhaofan","version":"0.3.0"}',
    );
    writeTextFile(path.join(legacySource, 'dist', 'server.mjs'), '// SERVER\n');
    writeTextFile(
      path.join(legacySource, 'dist', 'index.html'),
      '<html></html>\n',
    );
    fs.mkdirSync(legacyPlugin, { recursive: true });
    const legacyResult = applyLocalPluginUpgrade({
      sourceRepoDir: legacySource,
      pluginDir: legacyPlugin,
      activeRunningCount: 0,
    });
    assert.equal(legacyResult.ok, true, legacyResult.message);
    assert.equal(fs.existsSync(path.join(legacyPlugin, 'bin', 'hook.mjs')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
