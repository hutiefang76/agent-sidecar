import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import {
  BUILTIN_CLI_RECIPES,
  getBuiltinCliRecipe,
} from '../src/adapters/probe.js';
import { createDefaultConfig } from '../src/core/defaults.js';
import {
  OrchestratorService,
  formatActiveWorkflowPresetHint,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type { WorkbenchConfig, WorkflowPreset } from '../src/shared/types.js';
import { APP_VERSION } from '../src/shared/version.js';

function firstText(result: unknown): string {
  const content =
    (result as { content?: Array<{ type?: string; text?: string }> })?.content ?? [];
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string)
    .join('\n');
}

/* ------------------ 测试 1：版本号统一 2.1.0 ------------------ */

test('1. APP_VERSION === 2.1.0 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.1.0');
  assert.equal(pkg.version, '2.1.0');
  assert.equal(plugin.version, '2.1.0');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：内置零配置 CLI 配方 ------------------ */

test('2. getBuiltinCliRecipe 覆盖 opencode / pi / claude / gemini，均含非空 argsTemplate 且包含 {prompt}', () => {
  const expectedIds = ['opencode', 'pi', 'claude', 'gemini'] as const;
  for (const id of expectedIds) {
    const recipe = getBuiltinCliRecipe(id);
    assert.ok(recipe, `应存在内置零配置配方 ${id}`);
    assert.equal(recipe!.id, id);
    assert.ok(recipe!.displayName.trim().length > 0, `${id} 配方应包含 displayName`);
    assert.ok(recipe!.argsTemplate.length > 0, `${id} 的 argsTemplate 不能为空`);
    assert.ok(
      recipe!.argsTemplate.some((arg) => arg.includes('{prompt}')),
      `${id} 的 argsTemplate 必须包含 {prompt} 占位符`,
    );
    assert.ok(
      BUILTIN_CLI_RECIPES.some((item) => item.id === id),
      `${id} 应包含在 BUILTIN_CLI_RECIPES 常量中`,
    );
  }

  // opencode / pi / gemini 的最小零配置参数约定
  assert.deepEqual(getBuiltinCliRecipe('opencode')!.argsTemplate, ['run', '{prompt}']);
  assert.deepEqual(getBuiltinCliRecipe('pi')!.argsTemplate, ['-p', '{prompt}']);
  assert.deepEqual(getBuiltinCliRecipe('gemini')!.argsTemplate, [
    '-p',
    '{prompt}',
    '--output-format',
    'stream-json',
  ]);

  // claude 支持 --resume {sessionId} 续跑模板
  const claude = getBuiltinCliRecipe('claude')!;
  assert.ok(
    claude.resumeArgsTemplate?.some((arg) => arg.includes('{sessionId}')),
    'claude 配方应包含 {sessionId} 续跑模板',
  );

  // 大小写与空白容错，未知 id 返回 undefined
  assert.equal(getBuiltinCliRecipe('  OpenCode  ')?.id, 'opencode');
  assert.equal(getBuiltinCliRecipe('not-exist-cli'), undefined);

  // 返回副本，外部修改不得污染全局常量
  claude.argsTemplate.push('--mutated');
  assert.ok(
    !getBuiltinCliRecipe('claude')!.argsTemplate.includes('--mutated'),
    'getBuiltinCliRecipe 应返回独立副本',
  );
});

/* ------------------ 测试 3：registerCustomCli 自动套用内置配方并持久化 ------------------ */

test("3. registerCustomCli 仅传 id: 'opencode' + command（不传 argsTemplate / parser）时自动套用内置配方并持久化", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v140-recipe-'));
  try {
    const orch1 = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: new AdapterRegistry(),
    });
    const result = orch1.registerCustomCli({
      id: 'opencode',
      command: process.execPath,
    });
    assert.equal(result.adapter.id, 'opencode');
    assert.equal(result.adapter.displayName, 'OpenCode CLI');
    assert.equal(result.adapter.registered, true);
    assert.equal(result.adapter.available, true);

    const spec = result.config.customClis?.find((item) => item.id === 'opencode');
    assert.ok(spec, '应写入配置对象 customClis');
    assert.equal(spec!.displayName, 'OpenCode CLI');
    assert.deepEqual(spec!.argsTemplate, ['run', '{prompt}']);
    assert.equal(spec!.parser, 'plain-text');

    const hot = orch1.adapters.get('opencode');
    assert.ok(hot, '应向当前适配器表立刻热注册');
    assert.equal(hot!.displayName, 'OpenCode CLI');

    const persisted = JSON.parse(
      fs.readFileSync(path.join(tmpData, 'config.json'), 'utf8'),
    ) as WorkbenchConfig;
    const persistedSpec = persisted.customClis?.find((item) => item.id === 'opencode');
    assert.ok(persistedSpec, 'customClis 应持久化写入 config.json');
    assert.deepEqual(persistedSpec!.argsTemplate, ['run', '{prompt}']);
    assert.equal(persistedSpec!.parser, 'plain-text');
    assert.equal(persistedSpec!.command, process.execPath);

    // 新实例启动时应自动加载已持久化的内置配方 CLI
    const orch2 = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: new AdapterRegistry(),
    });
    assert.ok(
      orch2.adapters.get('opencode'),
      '新实例应自动加载已持久化的 opencode 适配器',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：激活流程预设指引 ------------------ */

test('4. formatActiveWorkflowPresetHint 按激活预设顺序输出步骤链，且忽略 enabled: false 的步骤', () => {
  const presets: WorkflowPreset[] = [
    {
      id: 'default-standard',
      name: '标准研发闭环（默认）',
      builtin: true,
      steps: [
        { id: 'plan', phase: 'plan', label: '规划扫描', taskPattern: 'assign' },
        { id: 'implement', phase: 'implement', label: '编码实现', taskPattern: 'handoff' },
        {
          id: 'disabled-repair',
          phase: 'repair',
          label: '临时禁用的修复步骤',
          taskPattern: 'rework',
          enabled: false,
        },
        { id: 'test', phase: 'test', label: '测试验证', taskPattern: 'handoff' },
        { id: 'review', phase: 'review', label: '独立只读审核', taskPattern: 'review' },
      ],
    },
    {
      id: 'race-custom',
      name: '赛马并行择优',
      steps: [
        { id: 'plan', phase: 'plan', label: '需求拆解', taskPattern: 'assign' },
        { id: 'implement', phase: 'implement', label: '双路赛马实现', taskPattern: 'race' },
        { id: 'test', phase: 'test', label: '最终验收', taskPattern: 'handoff' },
      ],
    },
  ];
  const config: WorkbenchConfig = {
    ...createDefaultConfig(),
    workflowPresets: presets,
    activeWorkflowPresetId: 'default-standard',
  };

  const hint = formatActiveWorkflowPresetHint(config);
  assert.ok(hint, '激活流程预设应返回执行步骤指引');
  assert.equal(
    hint,
    '当前激活流程预设「标准研发闭环（默认）」：1. 规划扫描(plan/assign) → 2. 编码实现(implement/handoff) → 3. 测试验证(test/handoff) → 4. 独立只读审核(review/review)',
  );
  assert.ok(!hint!.includes('临时禁用的修复步骤'), '必须忽略 enabled: false 的步骤');
  assert.ok(!hint!.includes('rework'), '禁用步骤的 taskPattern 不应出现在指引中');

  const raceHint = formatActiveWorkflowPresetHint({
    ...config,
    activeWorkflowPresetId: 'race-custom',
  });
  assert.equal(
    raceHint,
    '当前激活流程预设「赛马并行择优」：1. 需求拆解(plan/assign) → 2. 双路赛马实现(implement/race) → 3. 最终验收(test/handoff)',
  );

  // activeWorkflowPresetId 不存在时自动回退第一套预设
  const fallbackHint = formatActiveWorkflowPresetHint({
    ...config,
    activeWorkflowPresetId: 'not-exist-preset',
  });
  assert.equal(fallbackHint, hint);

  // 未显式配置流程预设的老配置同样输出内置默认预设指引
  const defaultHint = formatActiveWorkflowPresetHint(createDefaultConfig());
  assert.ok(
    defaultHint && defaultHint.includes('当前激活流程预设「标准研发闭环（默认）」'),
    '默认配置应输出内置默认流程预设指引',
  );

  // 全部步骤被禁用时返回 undefined
  const allDisabled = formatActiveWorkflowPresetHint({
    ...createDefaultConfig(),
    workflowPresets: [
      {
        id: 'all-disabled',
        name: '全部禁用',
        steps: [{ id: 's1', phase: 'plan', label: '禁用步骤', enabled: false }],
      },
    ],
    activeWorkflowPresetId: 'all-disabled',
  });
  assert.equal(allDisabled, undefined, '无可用启用步骤时应返回 undefined');
});

/* ------------------ 测试 5：quickRegisterDetectedCli 零参数一键接入 ------------------ */

test('5. quickRegisterDetectedCli 仅传 id 即自动探测本机路径、匹配内置配方并热注册持久化', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v140-quick-'));
  const originalPath = process.env.PATH;
  const fakeName = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';
  try {
    const fakeDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(fakeDir, { recursive: true });
    const fakePath = path.join(fakeDir, fakeName);
    fs.writeFileSync(fakePath, '');
    process.env.PATH = `${fakeDir}${path.delimiter}${originalPath ?? ''}`;

    const orch = new OrchestratorService({
      store: new JsonlRunStore(path.join(tmpRoot, 'data')),
      adapters: new AdapterRegistry(),
    });
    const { adapter, overview } = await orch.quickRegisterDetectedCli('opencode');
    assert.equal(adapter.id, 'opencode');
    assert.equal(adapter.registered, true);
    assert.equal(adapter.available, true);
    assert.equal(path.resolve(adapter.resolvedPath ?? ''), path.resolve(fakePath));

    const persisted = overview.config.customClis?.find((item) => item.id === 'opencode');
    assert.ok(persisted, 'quickRegisterDetectedCli 应持久化到 config.customClis');
    assert.deepEqual(persisted!.argsTemplate, ['run', '{prompt}']);
    assert.equal(persisted!.parser, 'plain-text');
    assert.equal(persisted!.command, path.resolve(fakePath));
    assert.ok(
      overview.config.roles.some((role) => role.id === 'agent-opencode'),
      '应同步创建可绑定阶段的 agent-opencode 角色',
    );

    await assert.rejects(
      () => orch.quickRegisterDetectedCli('not-a-recipe'),
      /内置零配置 CLI 配方/,
    );
    await assert.rejects(
      () => orch.quickRegisterDetectedCli('  '),
      /id 不能为空/,
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：MCP 零参数接入与流程预设闭环透传 ------------------ */

test('6. MCP adapter_register_cli 仅传 id + command 自动套用配方；pipeline_create 文本附带激活流程预设指引', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v140-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const orch = new OrchestratorService({
      store: new JsonlRunStore(path.join(tmpRoot, 'data')),
      adapters: new AdapterRegistry(),
    });
    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'v140-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const registerRes = await client.callTool({
      name: 'adapter_register_cli',
      arguments: {
        id: 'pi',
        command: process.execPath,
      },
    });
    const registerText = firstText(registerRes);
    assert.match(registerText, /Pi CLI/, '仅传 id + command 应自动补全内置配方名称');
    const registerStructured = (
      registerRes as {
        structuredContent?: {
          adapter?: { id?: string; displayName?: string; registered?: boolean };
          config?: WorkbenchConfig;
        };
      }
    ).structuredContent;
    assert.equal(registerStructured?.adapter?.id, 'pi');
    assert.equal(registerStructured?.adapter?.displayName, 'Pi CLI');
    assert.equal(registerStructured?.adapter?.registered, true);
    const piSpec = registerStructured?.config?.customClis?.find((item) => item.id === 'pi');
    assert.ok(piSpec, 'MCP 注册应持久化到 config.customClis');
    assert.deepEqual(piSpec!.argsTemplate, ['-p', '{prompt}']);
    assert.equal(piSpec!.parser, 'plain-text');

    const workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const createRes = await client.callTool({
      name: 'pipeline_create',
      arguments: { title: 'v140 流程预设闭环测试', cwd: workDir },
    });
    const createText = firstText(createRes);
    assert.match(
      createText,
      /当前激活流程预设「标准研发闭环（默认）」：1\. 规划扫描\(plan\/assign\) → 2\. 编码实现\(implement\/handoff\) → 3\. 测试验证\(test\/handoff\) → 4\. 独立只读审核\(review\/review\) → 5\. 打回修复\(repair\/rework\)/,
      'pipeline_create 返回文本应附带当前激活流程预设步骤指引',
    );
  } finally {
    await client?.close();
    await server?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
