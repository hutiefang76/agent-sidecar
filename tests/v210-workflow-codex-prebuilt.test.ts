import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  BUILTIN_WORKFLOW_PRESET_IDS,
  DEFAULT_WORKFLOW_PRESETS,
  WORKFLOW_PRESET_VALID_PHASES,
  WORKFLOW_PRESET_VALID_TASK_PATTERNS,
  findWorkflowPreset,
} from '../src/core/defaults.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { startHttpBridge } from '../src/hosts/http-server.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import { APP_VERSION } from '../src/shared/version.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

function extractToolText(result: unknown): string {
  const content =
    (result as { content?: Array<{ type?: string; text?: string }> })?.content ??
    [];
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string)
    .join('\n');
}

function restoreEnvValue(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/* ------------------ 测试 1：版本一致性 ------------------ */

test('1. 版本一致性：src/shared/version.ts、package.json、plugin/plugin.json 均为 2.4.0', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'plugin', 'plugin.json'), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.4.0');
  assert.equal(pkg.version, '2.4.0');
  assert.equal(plugin.version, '2.4.0');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：5 套内置工作流谱系 ------------------ */

test('2. 5 套内置工作流谱系全部存在且步骤合法，兼容别名 default 指向 standard-dev', () => {
  assert.deepEqual([...BUILTIN_WORKFLOW_PRESET_IDS], [
    'quick-fix',
    'standard-dev',
    'parallel-swarm',
    'race-compare',
    'audit-only',
  ]);

  for (const id of BUILTIN_WORKFLOW_PRESET_IDS) {
    const preset = DEFAULT_WORKFLOW_PRESETS.find((item) => item.id === id);
    assert.ok(preset, `应存在内置工作流谱系 ${id}`);
    assert.equal(preset!.builtin, true, `${id} 必须标记为 builtin`);
    assert.ok(preset!.name.trim().length > 0, `${id} 必须有非空名称`);
    assert.ok(
      Array.isArray(preset!.steps) && preset!.steps.length > 0,
      `${id} 必须至少包含 1 个步骤`,
    );
    const seenStepIds = new Set<string>();
    for (const step of preset!.steps) {
      assert.ok(step.id.trim().length > 0, `${id} 步骤 id 不能为空`);
      assert.ok(!seenStepIds.has(step.id), `${id} 步骤 id 不得重复: ${step.id}`);
      seenStepIds.add(step.id);
      assert.ok(
        (WORKFLOW_PRESET_VALID_PHASES as readonly string[]).includes(step.phase),
        `${id} 步骤 ${step.id} 的 phase 非法: ${step.phase}`,
      );
      assert.ok(step.label.trim().length > 0, `${id} 步骤 ${step.id} 缺少 label`);
      if (step.taskPattern !== undefined) {
        assert.ok(
          (WORKFLOW_PRESET_VALID_TASK_PATTERNS as readonly string[]).includes(
            step.taskPattern,
          ),
          `${id} 步骤 ${step.id} 的 taskPattern 非法: ${step.taskPattern}`,
        );
      }
    }
  }

  const quickFix = DEFAULT_WORKFLOW_PRESETS.find((item) => item.id === 'quick-fix');
  assert.equal(quickFix?.steps.length, 1, 'quick-fix 应为单步极速单兵');
  assert.equal(quickFix?.steps[0]?.phase, 'implement');
  assert.equal(quickFix?.steps[0]?.taskPattern, 'assign');

  const alias = findWorkflowPreset(DEFAULT_WORKFLOW_PRESETS, 'default');
  assert.equal(alias?.id, 'standard-dev', '别名 default 应解析为标准研发闭环');
});

/* ------------------ 测试 3：createPipeline 工作流字段持久化 ------------------ */

test('3. orchestrator.createPipeline 持久化 workflowPresetId / workflowPresetName / workflowReason / workflowSteps', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v210-workflow-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const store = new JsonlRunStore(dataDir);
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    const reason = '跨前后端多模块迭代，采用并行分工攻坚缩短交付周期';
    const pipeline = orch.createPipeline({
      title: 'v2.1.0 工作流持久化测试',
      cwd: tmpDir,
      hostKind: 'codex',
      workflowPresetId: 'parallel-swarm',
      workflowReason: reason,
    });
    const expected = DEFAULT_WORKFLOW_PRESETS.find(
      (item) => item.id === 'parallel-swarm',
    );
    assert.ok(expected, '应存在内置 parallel-swarm 预设');

    assert.equal(pipeline.workflowPresetId, 'parallel-swarm');
    assert.equal(pipeline.workflowPresetName, expected!.name);
    assert.equal(pipeline.workflowReason, reason);
    assert.deepEqual(pipeline.workflowSteps, expected!.steps);

    const reloaded = store.getPipeline(pipeline.id);
    assert.ok(reloaded, 'store 应能读回刚创建的流水线');
    assert.equal(reloaded!.workflowPresetId, 'parallel-swarm');
    assert.equal(reloaded!.workflowPresetName, expected!.name);
    assert.equal(reloaded!.workflowReason, reason);
    assert.deepEqual(reloaded!.workflowSteps, expected!.steps);

    // 落盘校验：新 store 实例从磁盘重新读取
    const reopened = new JsonlRunStore(dataDir).getPipeline(pipeline.id);
    assert.ok(reopened, '流水线应已持久化到磁盘');
    assert.equal(reopened!.workflowPresetId, 'parallel-swarm');
    assert.equal(reopened!.workflowPresetName, expected!.name);
    assert.equal(reopened!.workflowReason, reason);
    assert.deepEqual(reopened!.workflowSteps, expected!.steps);

    // 别名 default 解析与持久化
    const aliasPipeline = orch.createPipeline({
      title: 'v2.1.0 别名工作流测试',
      cwd: tmpDir,
      hostKind: 'codex',
      workflowPresetId: 'default',
      workflowReason: '常规功能开发',
    });
    assert.equal(aliasPipeline.workflowPresetId, 'standard-dev');
    assert.equal(aliasPipeline.workflowReason, '常规功能开发');
    assert.ok(
      Array.isArray(aliasPipeline.workflowSteps) &&
        aliasPipeline.workflowSteps!.length > 0,
      '别名 default 也应固化 standard-dev 步骤链',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：health sseClients 与 SSE 计数 ------------------ */

test('4. GET /api/health 返回 sseClients 且不泄露本地路径；getActiveSseClientCount 准确反映 0 -> 1 -> 0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v210-health-'));
  const dataDir = path.join(tmpDir, 'data');
  const orch = new OrchestratorService({
    store: new JsonlRunStore(dataDir),
    brainRoot: path.join(tmpDir, 'brain'),
    codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
    skipOrphanReconcile: true,
  });
  const bridge = await startHttpBridge(
    orch,
    () => '<!doctype html><html><head></head><body></body></html>',
    0,
    { reuseExisting: false },
  );
  let sseController: AbortController | undefined;
  try {
    assert.equal(bridge.getActiveSseClientCount(), 0, '初始无 SSE 连接时应为 0');

    const health0Res = await fetch(`${bridge.url}/api/health`);
    assert.equal(health0Res.status, 200);
    const raw0 = await health0Res.text();
    const json0 = JSON.parse(raw0) as Record<string, unknown>;
    assert.equal(json0.ok, true);
    assert.equal(json0.app, 'agent-sidecar');
    assert.equal(json0.version, '2.4.0');
    assert.equal(typeof json0.sseClients, 'number', 'sseClients 必须是数值');
    assert.equal(json0.sseClients, 0);
    assert.equal('dataDir' in json0, false, '/api/health 不得返回明文 dataDir');
    assert.equal('token' in json0, false, '/api/health 不得返回鉴权 Token');
    assert.ok(!raw0.includes(tmpDir), '/api/health 不得泄露本机绝对路径');
    assert.ok(!raw0.includes(dataDir), '/api/health 不得泄露数据目录路径');
    assert.ok(
      !raw0.includes(path.resolve(dataDir).replace(/\\/g, '/')),
      '/api/health 不得泄露正斜杠路径',
    );
    assert.ok(
      !raw0.includes(dataDir.replace(/\\/g, '\\\\')),
      '/api/health 不得泄露 JSON 转义后的 Windows 路径',
    );
    assert.ok(
      !raw0.includes(path.basename(tmpDir)),
      '/api/health 不得泄露临时目录名',
    );
    const homeDir = os.homedir();
    if (typeof homeDir === 'string' && homeDir.length >= 4) {
      assert.ok(!raw0.includes(homeDir), '/api/health 不得泄露用户主目录路径');
      assert.ok(
        !raw0.includes(homeDir.replace(/\\/g, '\\\\')),
        '/api/health 不得泄露 JSON 转义后的用户主目录路径',
      );
    }
    assert.ok(!raw0.includes(bridge.getAuthToken()), '/api/health 不得泄露鉴权 Token');

    // 建立 1 条 SSE 连接：0 -> 1
    sseController = new AbortController();
    const sseRes = await fetch(
      `${bridge.url}/api/stream?token=${encodeURIComponent(bridge.getAuthToken())}`,
      {
        signal: sseController.signal,
        headers: { Accept: 'text/event-stream' },
      },
    );
    assert.equal(sseRes.status, 200, 'SSE 连接应返回 200');
    assert.ok(sseRes.body, 'SSE 响应应包含可读流');
    const sseReader = sseRes.body!.getReader();
    const firstChunk = await sseReader.read();
    assert.equal(firstChunk.done, false, 'SSE 首包应包含 ready 事件');
    await waitFor(() => bridge.getActiveSseClientCount() === 1);

    const health1Res = await fetch(`${bridge.url}/api/health`);
    const json1 = (await health1Res.json()) as Record<string, unknown>;
    assert.equal(json1.sseClients, 1, '在线 1 个 SSE 客户端时 health 应返回 1');

    // 断开 SSE 连接：1 -> 0
    sseController.abort();
    await sseReader.cancel().catch(() => {});
    await waitFor(() => bridge.getActiveSseClientCount() === 0);

    const health2Res = await fetch(`${bridge.url}/api/health`);
    const json2 = (await health2Res.json()) as Record<string, unknown>;
    assert.equal(json2.sseClients, 0, '断开后 health 的 sseClients 应回到 0');
  } finally {
    sseController?.abort();
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：workbench_open Codex 优先内置右侧浏览器策略 ------------------ */

test('5. workbench_open 在 Codex 宿主下：未传 openInBrowser 不弹外部浏览器（0 SSE 返回右侧内置浏览器指引、>=1 SSE 返回已在线提示），显式 true 才拉起、false 绝不拉起', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v210-open-'));
  const savedEnv = {
    CODEX_HOME: process.env.CODEX_HOME,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
  };
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    // 模拟 Codex 宿主环境（且不在 Antigravity 运行时），避免影响其他宿主判断
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;

    const orch = new OrchestratorService({
      store: new JsonlRunStore(path.join(tmpDir, 'data')),
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    let activeSseClients = 0;
    const openedUrls: string[] = [];
    const mockOpener = (url: string): boolean => {
      openedUrls.push(url);
      return true;
    };
    server = createPinhaofanMcpServer(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
      { getActiveSseClientCount: () => activeSseClients },
      mockOpener,
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'v210-workbench-open-test', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    // 0 SSE 客户端且未传 openInBrowser：不拉起外部浏览器，返回 Codex 右侧内置浏览器打开指引
    activeSseClients = 0;
    const res0 = await client.callTool({ name: 'workbench_open', arguments: {} });
    assert.equal(
      openedUrls.length,
      0,
      'Codex 下未传 openInBrowser 时不得自动拉起外部系统浏览器',
    );
    const text0 = extractToolText(res0);
    assert.match(
      text0,
      /请优先使用 Codex 桌面端右侧内置浏览器\/页面标签打开 AgentSidecar 看板/,
      '0 SSE 时应返回 Codex 右侧内置浏览器打开指引',
    );
    assert.ok(
      text0.includes('http://127.0.0.1:3777/?host=codex&follow=1'),
      `指引应包含 Codex 跟随看板地址，实际：${text0}`,
    );
    assert.match(
      text0,
      /openInBrowser: true/,
      '指引应说明纯终端 CLI 可显式传 openInBrowser: true 拉起系统浏览器',
    );
    assert.ok(
      !text0.includes('已自动在默认浏览器打开'),
      '未传 openInBrowser 时返回摘要不应声称已自动拉起浏览器',
    );

    // >= 1 SSE 客户端且未传 openInBrowser：不拉起，返回已在线并已自动同步切换提示
    activeSseClients = 1;
    const res1 = await client.callTool({ name: 'workbench_open', arguments: {} });
    assert.equal(
      openedUrls.length,
      0,
      '已有 SSE 客户端在线时不得拉起外部浏览器',
    );
    const text1 = extractToolText(res1);
    assert.match(
      text1,
      /检测到已有 1 个看板客户端在线，已自动同步切换（无需重复打开新页签）/,
      '应提示已有看板客户端在线且已自动同步切换',
    );

    // 显式 openInBrowser: false：即使 0 SSE 也绝不拉起
    activeSseClients = 0;
    const res2 = await client.callTool({
      name: 'workbench_open',
      arguments: { openInBrowser: false },
    });
    assert.equal(
      openedUrls.length,
      0,
      '显式 openInBrowser:false 时绝不拉起浏览器',
    );
    assert.ok(
      !extractToolText(res2).includes('已自动在默认浏览器打开'),
      'openInBrowser:false 返回摘要不应声称已打开浏览器',
    );

    // 显式 openInBrowser: true：才调用 mock opener 拉起外部系统浏览器
    const res3 = await client.callTool({
      name: 'workbench_open',
      arguments: { openInBrowser: true },
    });
    assert.equal(
      openedUrls.length,
      1,
      '显式 openInBrowser:true 才应触发外部浏览器拉起',
    );
    const opened = new URL(openedUrls[0]);
    assert.equal(opened.hostname, '127.0.0.1');
    assert.match(
      extractToolText(res3),
      /已自动在系统默认浏览器中打开/,
      '显式 true 返回摘要应提示已打开工作台',
    );
  } finally {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    restoreEnvValue('CODEX_HOME', savedEnv.CODEX_HOME);
    restoreEnvValue('ANTIGRAVITY_LS_ADDRESS', savedEnv.ANTIGRAVITY_LS_ADDRESS);
    restoreEnvValue('ANTIGRAVITY_CSRF_TOKEN', savedEnv.ANTIGRAVITY_CSRF_TOKEN);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：install --no-rules 跳过 AGENTS.md 写入 ------------------ */

test('6. bin/agent-sidecar.mjs install --no-rules 跳过 AGENTS.md 写入（既有规则原样保留、缺失时不创建）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v210-install-'));
  try {
    const cliPath = path.join(ROOT_DIR, 'bin', 'agent-sidecar.mjs');
    assert.ok(fs.existsSync(cliPath), 'bin/agent-sidecar.mjs 必须存在');

    const codexHome = path.join(tmpDir, 'codex-home');
    const pluginDir = path.join(tmpDir, 'plugin');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });

    const env: Record<string, string | undefined> = {
      ...process.env,
      CODEX_HOME: codexHome,
    };
    delete env.ANTIGRAVITY_LS_ADDRESS;
    delete env.ANTIGRAVITY_CSRF_TOKEN;

    // 已有 AGENTS.md：--no-rules 必须原样保留，不追加围栏规则块
    const agentsPath = path.join(codexHome, 'AGENTS.md');
    const sentinel = '# 用户既有全局规则\n\n- 保留本文件原样内容。\n';
    fs.writeFileSync(agentsPath, sentinel, 'utf8');
    const runExisting = spawnSync(
      process.execPath,
      [
        cliPath,
        'install',
        '--codex-rules-apply',
        '--no-rules',
        '--plugin-dir',
        pluginDir,
        '--data-dir',
        dataDir,
      ],
      { env, encoding: 'utf8', timeout: 60000, windowsHide: true },
    );
    assert.equal(
      runExisting.status,
      0,
      `install --no-rules 应以 0 退出，stderr=${String(runExisting.stderr ?? '')}`,
    );
    assert.match(
      String(runExisting.stdout ?? ''),
      /跳过改写 Codex AGENTS\.md/,
      'stdout 应提示跳过改写 AGENTS.md',
    );
    assert.equal(
      fs.readFileSync(agentsPath, 'utf8'),
      sentinel,
      '--no-rules 不得改写既有 AGENTS.md',
    );
    assert.ok(
      !fs.readFileSync(agentsPath, 'utf8').includes('<!-- agent-pinhaofan:start -->'),
      '--no-rules 不得向 AGENTS.md 写入围栏规则块',
    );

    // AGENTS.md 不存在：--no-rules 也不得创建
    const emptyCodexHome = path.join(tmpDir, 'codex-home-empty');
    fs.mkdirSync(emptyCodexHome, { recursive: true });
    const runMissing = spawnSync(
      process.execPath,
      [
        cliPath,
        'install',
        '--codex-rules-apply',
        '--no-rules',
        '--plugin-dir',
        pluginDir,
        '--data-dir',
        dataDir,
      ],
      {
        env: { ...env, CODEX_HOME: emptyCodexHome },
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
      },
    );
    assert.equal(
      runMissing.status,
      0,
      `install --no-rules 应以 0 退出，stderr=${String(runMissing.stderr ?? '')}`,
    );
    assert.equal(
      fs.existsSync(path.join(emptyCodexHome, 'AGENTS.md')),
      false,
      '--no-rules 不得创建 AGENTS.md',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 7：中立化规则文本 + 预编译打包脚本 ------------------ */

test('7. 协作规则文本已中立化（不含硬编码偏向 DeepSeek 委派），scripts/pack-prebuilt.mjs 存在且语法合法', async () => {
  const installModuleUrl = new URL('../scripts/install.mjs', import.meta.url).href;
  const installModule = (await import(installModuleUrl)) as {
    CODEX_PINHAOFAN_RULES_BLOCK?: string;
  };
  const rulesText = installModule.CODEX_PINHAOFAN_RULES_BLOCK ?? '';
  assert.ok(rulesText.length > 0, '应导出 Codex 协作规则块');

  const pluginRules = fs.readFileSync(
    path.join(ROOT_DIR, 'plugin', 'rules', 'AGENTS.md'),
    'utf8',
  );

  const texts: Array<[string, string]> = [
    ['CODEX_PINHAOFAN_RULES_BLOCK', rulesText],
    ['plugin/rules/AGENTS.md', pluginRules],
  ];
  for (const [label, text] of texts) {
    assert.ok(
      !/优先[^\n。]{0,20}(委派|交给|路由|分派)[^\n。]{0,20}DeepSeek/i.test(text),
      `${label} 不得硬编码"优先委派给 DeepSeek"类偏向`,
    );
    assert.ok(
      !/优先委派给\s*DeepSeek/i.test(text),
      `${label} 不得包含"优先委派给 DeepSeek"硬编码`,
    );
    assert.ok(
      !/优先[^\n。]{0,12}DeepSeek/i.test(text),
      `${label} 不得硬编码偏向 DeepSeek`,
    );
    assert.ok(
      text.includes('不偏向单一模型'),
      `${label} 应明确声明路由不偏向单一模型`,
    );
    for (const id of BUILTIN_WORKFLOW_PRESET_IDS) {
      assert.ok(text.includes(id), `${label} 应包含工作流谱系 ${id}`);
    }
  }

  const packScript = path.join(ROOT_DIR, 'scripts', 'pack-prebuilt.mjs');
  assert.ok(fs.existsSync(packScript), 'scripts/pack-prebuilt.mjs 必须存在');
  const syntaxCheck = spawnSync(process.execPath, ['--check', packScript], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(
    syntaxCheck.status,
    0,
    `scripts/pack-prebuilt.mjs 语法应合法: ${String(syntaxCheck.stderr ?? '')}`,
  );
});
