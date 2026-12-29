import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { CustomCliAdapter, renderCliArgs } from '../src/adapters/custom-cli.js';
import {
  estimateFallbackMetrics,
  extractUsageMetrics,
} from '../src/adapters/usage-normalizer.js';
import {
  COMMON_UNREGISTERED_CLIS,
  probeAdapters,
  resolveExecutableOnPath,
} from '../src/adapters/probe.js';
import {
  OrchestratorService,
  createDefaultAdapterRegistry,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import type {
  AdapterProbeStatus,
  CustomCliSpec,
  UsageMetrics,
  WorkbenchConfig,
} from '../src/shared/types.js';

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

/* ------------------ 测试 1：跨 CLI 指标归一化与兜底估算 ------------------ */

test('1. extractUsageMetrics 统一归一化多字段别名，estimateFallbackMetrics 返回 estimated: true', () => {
  const camel = extractUsageMetrics(
    {
      promptTokens: 120,
      completionTokens: 30,
      cacheHitTokens: 12,
    },
    { total_cost_usd: 0.0123 },
  );
  assert.ok(camel, '应返回归一化指标对象');
  assert.equal(camel!.inputTokens, 120);
  assert.equal(camel!.outputTokens, 30);
  assert.equal(camel!.cachedTokens, 12);
  assert.equal(camel!.costUsd, 0.0123);

  const snake = extractUsageMetrics({
    input_tokens: 88,
    output_tokens: 21,
    cache_read_input_tokens: 7,
    cost_usd: 0.004,
  });
  assert.ok(snake, '应兼容 snake_case 指标字段');
  assert.equal(snake!.inputTokens, 88);
  assert.equal(snake!.outputTokens, 21);
  assert.equal(snake!.cachedTokens, 7);
  assert.equal(snake!.costUsd, 0.004);

  assert.equal(extractUsageMetrics(undefined), undefined, '全部缺失时应返回 undefined');
  assert.equal(
    extractUsageMetrics({ unrelated: 'value' }),
    undefined,
    '无有效数值字段时应返回 undefined',
  );

  const fallback = estimateFallbackMetrics('请修复这个类型错误', 'hello:hi', 0);
  assert.equal(fallback.estimated, true, '兜底估算必须标记 estimated: true');
  assert.ok((fallback.inputTokens ?? 0) > 0, '应估算出正数输入 Token');
  assert.ok((fallback.outputTokens ?? 0) > 0, '应估算出正数输出 Token');
  assert.equal(fallback.steps, 1, 'steps 至少为 1');
});

/* ------------------ 测试 2：renderCliArgs 占位符替换与空占位符跳过 ------------------ */

test('2. renderCliArgs 替换占位符并跳过空占位符与悬空选项名', () => {
  const rendered = renderCliArgs(
    [
      'run',
      '--dir',
      '{cwd}',
      '--model',
      '{model}',
      '--effort',
      '{effort}',
      '--max-steps',
      '{maxSteps}',
      '--session',
      '{sessionId}',
      '--prompt={prompt}',
      '--fixed',
      'ok',
    ],
    { cwd: '/tmp/ws', model: 'deepseek-flash', prompt: '修复 bug' },
  );
  assert.deepEqual(rendered, [
    'run',
    '--dir',
    '/tmp/ws',
    '--model',
    'deepseek-flash',
    '--prompt=修复 bug',
    '--fixed',
    'ok',
  ]);

  const full = renderCliArgs(
    ['--session', '{sessionId}', '--effort={effort}', '--max-steps', '{maxSteps}'],
    { sessionId: 'sess-1', effort: 'high', maxSteps: '80' },
  );
  assert.deepEqual(full, [
    '--session',
    'sess-1',
    '--effort=high',
    '--max-steps',
    '80',
  ]);

  // 混合项中的空占位符整项跳过，避免 --effort= 之类的空值污染
  const mixedEmpty = renderCliArgs(['--flag', 'x', '--effort={effort}', '{prompt}', 'tail'], {
    prompt: '',
  });
  assert.deepEqual(mixedEmpty, ['--flag', 'x', 'tail']);

  // prompt 中带 $ 等特殊字符也会按字面量替换
  const weird = renderCliArgs(['{prompt}'], { prompt: 'price $& $1 {cwd}' });
  assert.deepEqual(weird, ['price $& $1 {cwd}']);
});

/* ------------------ 测试 3：CustomCliAdapter 真实运行 Node 命令 ------------------ */

test('3. CustomCliAdapter 真实运行跨平台 Node 命令，捕获输出并自动兜底估算 Token', async () => {
  const spec: CustomCliSpec = {
    id: 'node-echo-test',
    displayName: 'Node Echo Test',
    command: process.execPath,
    argsTemplate: ['-e', 'console.log("hello:" + process.argv[1])', '{prompt}'],
    parser: 'plain-text',
  };
  const adapter = new CustomCliAdapter(spec);
  assert.equal(adapter.id, 'node-echo-test');
  assert.equal(adapter.displayName, 'Node Echo Test');
  assert.equal(adapter.executionMode, 'local');
  assert.equal(adapter.capabilities.resume, false);
  assert.equal(adapter.capabilities.thinking, false);

  const events: Array<{ kind: string; text?: string }> = [];
  const metricCalls: Array<Partial<UsageMetrics>> = [];
  const handle = adapter.run(
    {
      pipelineId: 'pf-phase8',
      agentId: 'ag-phase8',
      cwd: process.cwd(),
      prompt: 'hi',
      permissionMode: 'read-only',
      modelConfig: { adapter: spec.id, model: 'node-test', costTier: 'cheap' },
    },
    {
      onEvent: (event) =>
        events.push({
          kind: event.kind,
          ...(event.text ? { text: event.text } : {}),
        }),
      onSessionId: () => {},
      onMetrics: (partial) => metricCalls.push(partial),
    },
  );

  const result = await handle.promise;
  assert.equal(
    result.exitCode,
    0,
    `Node 命令应正常退出${result.error ? `，实际错误：${result.error}` : ''}`,
  );
  assert.equal(result.summary, 'hello:hi', '应捕获完整输出作为 summary');
  assert.ok(
    events.some(
      (event) => event.kind === 'assistant_msg' && event.text?.includes('hello:hi'),
    ),
    '应把纯文本输出上报为 assistant_msg 事件',
  );

  const finalMetrics = result.metrics ?? metricCalls[metricCalls.length - 1];
  assert.equal(
    finalMetrics?.estimated,
    true,
    '无原生指标时应自动兜底估算并标记 estimated: true',
  );
  assert.ok((finalMetrics?.inputTokens ?? 0) > 0, '应兜底估算输入 Token');
  assert.ok((finalMetrics?.outputTokens ?? 0) > 0, '应兜底估算输出 Token');
  assert.ok(
    metricCalls.some((partial) => partial.estimated === true),
    '应通过 onMetrics 回调上报带 estimated 标记的兜底指标',
  );
});

/* ------------------ 测试 4：registerCustomCli 持久化与自动加载 ------------------ */

test('4. OrchestratorService.registerCustomCli 校验、持久化并在新实例启动时自动加载', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase8-custom-'));
  const baseSpec: CustomCliSpec = {
    id: 'node-custom',
    displayName: 'Node 自定义 CLI',
    command: process.execPath,
    argsTemplate: ['-e', 'console.log(process.argv[1])', '{prompt}'],
    resumeArgsTemplate: ['-e', 'console.log(process.argv[1])', '{sessionId}', '{prompt}'],
    parser: 'plain-text',
    env: { PINHAOFAN_PHASE8_CUSTOM: '1' },
    staggerMs: 10,
  };
  try {
    const orch1 = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: new AdapterRegistry(),
    });

    assert.throws(
      () => orch1.registerCustomCli({ ...baseSpec, id: '  ' }),
      /id/,
      '空 id 应被拒绝',
    );
    assert.throws(
      () => orch1.registerCustomCli({ ...baseSpec, command: ' ' }),
      /command/,
      '空 command 应被拒绝',
    );
    assert.throws(
      () => orch1.registerCustomCli({ ...baseSpec, argsTemplate: [] }),
      /argsTemplate/,
      '空 argsTemplate 应被拒绝',
    );

    const registered = orch1.registerCustomCli(baseSpec);
    assert.equal(registered.adapter.id, 'node-custom');
    assert.equal(registered.adapter.registered, true);
    assert.equal(registered.adapter.available, true);
    assert.equal(
      registered.adapter.resolvedPath,
      path.resolve(process.execPath),
      '探测状态应返回真实可执行路径',
    );
    assert.ok(
      registered.config.customClis?.some((item) => item.id === 'node-custom'),
      '应写入配置对象 customClis',
    );

    const hotAdapter = orch1.adapters.get('node-custom');
    assert.ok(hotAdapter, '应向当前适配器表立刻热注册');
    assert.equal(hotAdapter!.executionMode, 'local');
    assert.equal(hotAdapter!.capabilities.resume, true, '配置 resumeArgsTemplate 后应具备续跑能力');

    const persisted = JSON.parse(
      fs.readFileSync(path.join(tmpData, 'config.json'), 'utf8'),
    ) as WorkbenchConfig;
    const persistedSpec = persisted.customClis?.find((item) => item.id === 'node-custom');
    assert.ok(persistedSpec, 'customClis 应持久化写入 config.json');
    assert.equal(persistedSpec!.parser, 'plain-text');
    assert.deepEqual(persistedSpec!.resumeArgsTemplate, baseSpec.resumeArgsTemplate);
    assert.deepEqual(persistedSpec!.env, baseSpec.env);

    // 新实例启动时应从 config.customClis 自动加载
    const orch2 = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: new AdapterRegistry(),
    });
    const autoLoaded = orch2.adapters.get('node-custom');
    assert.ok(autoLoaded, '新实例应自动注册已持久化的自定义 CLI');
    assert.equal(autoLoaded!.displayName, 'Node 自定义 CLI');
    assert.equal(autoLoaded!.capabilities.resume, true);

    // 同 id 再次注册应覆盖而非重复追加
    const updated = orch2.registerCustomCli({
      ...baseSpec,
      displayName: 'Node 自定义 CLI v2',
    });
    assert.equal(
      updated.config.customClis?.filter((item) => item.id === 'node-custom').length,
      1,
      '同 id 注册应覆盖已有配置',
    );
    assert.equal(orch2.adapters.get('node-custom')?.displayName, 'Node 自定义 CLI v2');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：probeAdapters 与 MCP 工具注册校验 ------------------ */

test('5. probeAdapters 本机探测与 MCP 工具 adapters_status / adapter_register_cli 注册校验', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase8-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  const originalPath = process.env.PATH;
  const restorePath = (): void => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  };
  try {
    // 5a. resolveExecutableOnPath：额外候选 + PATH 扫描（Windows 自动补扩展名）
    const fakeName = process.platform === 'win32' ? 'fakecli.cmd' : 'fakecli';
    const fakePath = path.join(tmpData, fakeName);
    fs.writeFileSync(fakePath, '');
    assert.equal(
      resolveExecutableOnPath('fakecli-extra', [fakePath]),
      path.resolve(fakePath),
      '应能在 extraCandidates 中找到真实文件',
    );
    assert.equal(
      resolveExecutableOnPath(fakePath),
      path.resolve(fakePath),
      '绝对路径应直接命中',
    );
    process.env.PATH = `${tmpData}${path.delimiter}${originalPath ?? ''}`;
    assert.equal(
      resolveExecutableOnPath('fakecli'),
      path.resolve(fakePath),
      '应能扫描 PATH 找到可执行文件',
    );
    restorePath();

    // 5b. probeAdapters：已注册项能力与宿主管控项默认可用
    const orch = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      adapters: createDefaultAdapterRegistry(),
    });
    const statuses = orch.probeAdapters();
    assert.deepEqual(
      probeAdapters(orch.adapters).map((item) => item.id),
      statuses.map((item) => item.id),
      'orchestrator.probeAdapters 应透传 probeAdapters 结果',
    );
    const byId = new Map(statuses.map((item) => [item.id, item]));
    for (const id of ['reasonix', 'codex', 'dsh', 'host-delegated', 'openai-compat']) {
      assert.ok(byId.has(id), `应包含已注册适配器 ${id}`);
      assert.equal(byId.get(id)!.registered, true);
    }
    const hostDelegated = byId.get('host-delegated')!;
    assert.equal(hostDelegated.available, true, 'host-delegated 默认可用');
    assert.equal(hostDelegated.reason, '由当前宿主平台内置模型托管');

    const lastRegisteredIndex = statuses.reduce(
      (last, item, index) => (item.registered ? index : last),
      -1,
    );
    for (const candidate of COMMON_UNREGISTERED_CLIS) {
      const found = statuses.find((item) => item.id === candidate.id);
      assert.ok(found, `应探测未注册常见 CLI 候选 ${candidate.id}`);
      assert.equal(found!.registered, false, `${candidate.id} 应为 registered: false`);
      assert.ok(
        statuses.indexOf(found!) > lastRegisteredIndex,
        `${candidate.id} 应附在已注册项末尾`,
      );
      if (found!.available) {
        assert.ok(found!.resolvedPath, 'available=true 时必须有真实路径');
      }
    }

    // 5c. MCP 工具注册与调用
    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase8-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((tool) => tool.name);
    for (const expected of ['adapters_status', 'adapter_register_cli', 'workbench_open']) {
      assert.ok(names.includes(expected), `应注册工具 ${expected}`);
    }

    // 模型可见工具不得声明 ui.visibility / ui.resourceUri
    for (const name of ['adapters_status', 'adapter_register_cli']) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, `应存在 ${name}`);
      const ui = tool!._meta?.ui as
        | { visibility?: string[]; resourceUri?: string }
        | undefined;
      assert.equal(ui?.visibility, undefined, `${name} 应对模型可见`);
      assert.equal(ui?.resourceUri, undefined, `${name} 不得声明 ui.resourceUri`);
    }

    const propsOf = (name: string) =>
      tools.find((tool) => tool.name === name)?.inputSchema?.properties ?? {};
    for (const key of [
      'id',
      'displayName',
      'command',
      'argsTemplate',
      'resumeArgsTemplate',
      'parser',
      'env',
      'staggerMs',
    ]) {
      assert.ok(
        propsOf('adapter_register_cli')[key],
        `adapter_register_cli 应包含 ${key} 参数`,
      );
    }

    // 依然只有 workbench_open 声明右侧 aux_pane 入口与 ui.resourceUri
    const entrypointTools = tools.filter((tool) => {
      const antigravity = tool._meta?.['com.google.antigravity/ui'] as
        | { entrypoints?: unknown[] }
        | undefined;
      return Array.isArray(antigravity?.entrypoints);
    });
    assert.deepEqual(
      entrypointTools.map((tool) => tool.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 entrypoints',
    );
    const openTool = tools.find((item) => item.name === 'workbench_open');
    const entrypoints =
      (
        openTool?._meta?.['com.google.antigravity/ui'] as
          | { entrypoints?: Array<Record<string, unknown>> }
          | undefined
      )?.entrypoints ?? [];
    assert.ok(
      entrypoints.every((entry) => entry.type === 'aux_pane'),
      '入口类型应为 aux_pane',
    );
    const resourceUriTools = tools.filter((tool) => {
      const ui = tool._meta?.ui as { resourceUri?: string } | undefined;
      return typeof ui?.resourceUri === 'string';
    });
    assert.deepEqual(
      resourceUriTools.map((tool) => tool.name),
      ['workbench_open', 'control_center_open'],
      '仅 workbench_open 与 control_center_open 可声明 ui.resourceUri',
    );

    // 调用 adapters_status 返回紧凑能力矩阵
    const statusRes = await client.callTool({ name: 'adapters_status', arguments: {} });
    const statusText = firstText(statusRes);
    assert.match(statusText, /适配器能力矩阵/, '返回文本应包含能力矩阵标题');
    assert.match(statusText, /host-delegated/, '返回文本应列出 host-delegated');
    const statusStructured = (
      statusRes as { structuredContent?: { adapters?: AdapterProbeStatus[] } }
    ).structuredContent;
    assert.ok(
      Array.isArray(statusStructured?.adapters) && statusStructured!.adapters!.length > 0,
      'structuredContent 应携带适配器状态数组',
    );

    // 调用 adapter_register_cli 零代码接入并立刻热注册
    const registerRes = await client.callTool({
      name: 'adapter_register_cli',
      arguments: {
        id: 'mcp-node-custom',
        displayName: 'MCP Node 自定义 CLI',
        command: process.execPath,
        argsTemplate: ['-e', 'console.log("mcp-ok")'],
        parser: 'plain-text',
      },
    });
    const registerText = firstText(registerRes);
    assert.match(registerText, /mcp-node-custom/, '返回文本应回显适配器 ID');
    assert.match(registerText, /立刻可用无需重启/, '应提示立刻生效无需重启');
    assert.ok(orch.adapters.get('mcp-node-custom'), 'MCP 注册后应立刻出现在适配器表');
    const registerStructured = (
      registerRes as {
        structuredContent?: { adapter?: AdapterProbeStatus; config?: WorkbenchConfig };
      }
    ).structuredContent;
    assert.equal(registerStructured?.adapter?.id, 'mcp-node-custom');
    assert.equal(registerStructured?.adapter?.registered, true);
    assert.ok(
      registerStructured?.config?.customClis?.some((item) => item.id === 'mcp-node-custom'),
      'MCP 注册应持久化到 config.customClis',
    );

    // 注册后再次探测应能看到新适配器
    const afterRegister = await client.callTool({
      name: 'adapters_status',
      arguments: {},
    });
    assert.match(firstText(afterRegister), /mcp-node-custom/, '注册后能力矩阵应包含新适配器');
  } finally {
    restorePath();
    await client?.close();
    await server?.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
