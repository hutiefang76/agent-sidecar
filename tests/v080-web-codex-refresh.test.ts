import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import {
  DEFAULT_WEB_PORT,
  hashDataDir,
  probeExistingPinhaofanHealth,
  startHttpBridge,
} from '../src/hosts/http-server.js';
import { APP_VERSION } from '../src/shared/version.js';
import type { AgentRunRecord } from '../src/shared/types.js';

interface SimpleHttpResponse {
  status: number;
  body: string;
}

function httpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const loadUi = (): string =>
  '<!doctype html><html><head><title>AgentSidecar</title></head><body><div id="root"></div></body></html>';

/* ------------------ 测试 1：GET /api/health 无需 Token，但非法 Host 仍 403 ------------------ */

test('1. GET /api/health 无需 Token 返回 ok/app/version/dataDirHash（不泄露明文路径），非法 Host 头仍返回 403', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v080-health-'));
  const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
  const bridge = await startHttpBridge(orch, loadUi, 0);
  try {
    const okRes = await httpRequest({
      port: bridge.port,
      path: '/api/health',
    });
    assert.equal(okRes.status, 200, '合法 Host + 无 Token 的 /api/health 应返回 200');
    const payload = JSON.parse(okRes.body) as {
      ok?: boolean;
      app?: string;
      version?: string;
      dataDirHash?: string;
      [key: string]: unknown;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.app, 'agent-sidecar');
    assert.equal(payload.version, APP_VERSION);
    assert.equal(typeof payload.dataDirHash, 'string', '/api/health 应返回 dataDirHash');
    assert.match(
      String(payload.dataDirHash),
      /^[0-9a-f]{16}$/,
      'dataDirHash 必须是 16 位十六进制哈希',
    );
    assert.equal(
      payload.dataDirHash,
      hashDataDir(tmpData),
      'dataDirHash 应与本地 hashDataDir(tmpData) 一致',
    );
    assert.equal('dataDir' in payload, false, '/api/health 严禁返回明文 dataDir 字段');
    assert.ok(
      !okRes.body.includes(tmpData),
      '/api/health 响应体不得泄露本机绝对路径或用户名',
    );
    assert.ok(
      !okRes.body.includes(bridge.getAuthToken()),
      '/api/health 绝不能暴露任何鉴权 Token',
    );

    // probeExistingPinhaofanHealth：同 dataDir 判定为 sameDataDir === true
    const probed = await probeExistingPinhaofanHealth(bridge.port, tmpData);
    assert.ok(probed, '应能探测到运行中的拼好饭实例');
    assert.equal(probed!.url, bridge.url);
    assert.equal(probed!.version, APP_VERSION);
    assert.equal(probed!.dataDirHash, hashDataDir(tmpData));
    assert.equal(probed!.sameDataDir, true, '相同 dataDir 应判定 sameDataDir=true');
    const probedOther = await probeExistingPinhaofanHealth(
      bridge.port,
      `${tmpData}-other`,
    );
    assert.equal(probedOther?.sameDataDir, false, '不同 dataDir 应判定 sameDataDir=false');

    const badHost = await httpRequest({
      port: bridge.port,
      path: '/api/health',
      headers: { host: 'evil.example.com' },
    });
    assert.equal(badHost.status, 403, '非法 Host 头即使访问 /api/health 也必须返回 403');

    // 其他 /api/* 仍需 Token（未放开 Token 校验）
    const snapshotNoToken = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
    });
    assert.equal(snapshotNoToken.status, 401, '/api/snapshot 仍必须校验 Token');
  } finally {
    await bridge.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：固定端口单例复用与优雅降级 ------------------ */

test('2. 同端口同 dataDir 命中 EADDRINUSE 自动复用单例；不同 dataDir 或非拼好饭占用时降级随机端口', async () => {
  const tmpDataA = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v080-reuse-a-'));
  const tmpDataB = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v080-reuse-b-'));
  const orchA = new OrchestratorService({ store: new JsonlRunStore(tmpDataA) });
  const bridgeA = await startHttpBridge(orchA, loadUi, 0);
  const extraClosers: Array<() => Promise<void>> = [];
  let thirdParty: http.Server | undefined;
  try {
    // 同端口 + 同 dataDir：第二个实例命中 EADDRINUSE 后直接复用既有单例
    const orchA2 = new OrchestratorService({ store: new JsonlRunStore(tmpDataA) });
    const bridgeReused = await startHttpBridge(orchA2, loadUi, bridgeA.port, {
      reuseExisting: true,
    });
    assert.equal(bridgeReused.reused, true, '同 dataDir 命中 EADDRINUSE 应复用既有单例');
    assert.equal(bridgeReused.url, bridgeA.url, '复用应返回相同的固定 URL');
    assert.equal(bridgeReused.port, bridgeA.port);
    assert.equal(bridgeReused.token, '', '复用句柄不持有 Token');
    assert.equal(bridgeReused.getAuthToken(), '');
    await bridgeReused.close();
    // 复用句柄 close 不应关闭原单例
    const stillAlive = await httpRequest({
      port: bridgeA.port,
      path: '/api/health',
    });
    assert.equal(stillAlive.status, 200, '复用句柄 close 后原单例必须继续存活');

    // 同端口但不同 dataDir：探测到 dataDir 不一致，自动降级绑定随机端口且不失败
    const orchB = new OrchestratorService({ store: new JsonlRunStore(tmpDataB) });
    const bridgeB = await startHttpBridge(orchB, loadUi, bridgeA.port, {
      reuseExisting: true,
    });
    extraClosers.push(() => bridgeB.close());
    assert.notEqual(bridgeB.reused, true, '不同 dataDir 不得复用既有单例');
    assert.notEqual(bridgeB.port, bridgeA.port, '不同 dataDir 应降级绑定随机端口');
    assert.notEqual(bridgeB.url, bridgeA.url);
    assert.ok(bridgeB.port > 0);
    const healthB = await httpRequest({ port: bridgeB.port, path: '/api/health' });
    assert.equal(healthB.status, 200);

    // 同端口被非拼好饭程序占用：同样优雅回退到随机端口，绝不阻塞启动
    thirdParty = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not pinhaofan');
    });
    await new Promise<void>((resolve, reject) => {
      thirdParty!.once('error', reject);
      thirdParty!.listen(0, '127.0.0.1', () => resolve());
    });
    const thirdPartyPort = (thirdParty.address() as { port: number }).port;
    const orchC = new OrchestratorService({ store: new JsonlRunStore(tmpDataA) });
    const bridgeC = await startHttpBridge(orchC, loadUi, thirdPartyPort, {
      reuseExisting: true,
    });
    extraClosers.push(() => bridgeC.close());
    assert.notEqual(bridgeC.reused, true, '非拼好饭占用不得被复用');
    assert.notEqual(bridgeC.port, thirdPartyPort, '应降级绑定随机端口');
    const healthC = await httpRequest({ port: bridgeC.port, path: '/api/health' });
    assert.equal(healthC.status, 200);
  } finally {
    for (const close of extraClosers) await close().catch(() => {});
    await bridgeA.close();
    if (thirdParty) {
      await new Promise<void>((resolve) => thirdParty!.close(() => resolve()));
    }
    fs.rmSync(tmpDataA, { recursive: true, force: true });
    fs.rmSync(tmpDataB, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：Codex 定向静态协作规则幂等围栏 ------------------ */

test('3. upsertCodexPinhaofanRules 首次追加、二次幂等 unchanged、旧块原地更新且 100% 保留用户原有内容', async () => {
  const installModuleUrl = new URL('../scripts/install.mjs', import.meta.url).href;
  const mod = (await import(installModuleUrl)) as {
    upsertCodexPinhaofanRules?: (existingMarkdown: string) => {
      content: string;
      action: 'created' | 'updated' | 'unchanged';
    };
  };
  assert.equal(
    typeof mod.upsertCodexPinhaofanRules,
    'function',
    'install.mjs 应导出 upsertCodexPinhaofanRules 纯函数',
  );
  const upsert = mod.upsertCodexPinhaofanRules!;

  const userRules = [
    '# 我自己的全局规则',
    '',
    '- 不要动我的自定义规则 A',
    '- 不要动我的自定义规则 B',
  ].join('\n');

  // 首次追加
  const first = upsert(userRules);
  assert.equal(first.action, 'created');
  assert.ok(first.content.startsWith(userRules), '既有用户规则应完整保留');
  assert.ok(first.content.includes('<!-- agent-pinhaofan:start -->'));
  assert.ok(first.content.includes('<!-- agent-pinhaofan:end -->'));
  assert.ok(first.content.includes('http://127.0.0.1:3777'));
  assert.ok(first.content.includes('pipeline_run_gate'));
  assert.ok(first.content.includes('pipeline_run_loop'));
  assert.ok(first.content.includes('reasonix') && first.content.includes('dsh'));
  const blockMatch = first.content.match(
    /<!-- agent-pinhaofan:start -->[\s\S]*<!-- agent-pinhaofan:end -->/,
  );
  assert.ok(blockMatch, '应包含完整围栏规则块');
  assert.ok(
    blockMatch![0].split('\n').length <= 18,
    '围栏规则块必须 <= 18 行',
  );

  // 二次幂等
  const second = upsert(first.content);
  assert.equal(second.action, 'unchanged');
  assert.equal(second.content, first.content);

  // 旧块原地更新：块前后用户内容 100% 保留
  const legacyBlock = [
    '<!-- agent-pinhaofan:start -->',
    '## 旧规则 v0.1',
    '- 旧规则内容',
    '<!-- agent-pinhaofan:end -->',
  ].join('\n');
  const beforeLegacy = '用户前置规则\n\n';
  const afterLegacy = '\n\n## 用户尾部规则\n- 不要删我\n';
  const withLegacy = `${beforeLegacy}${legacyBlock}${afterLegacy}`;
  const updated = upsert(withLegacy);
  assert.equal(updated.action, 'updated');
  assert.ok(updated.content.startsWith(beforeLegacy), '旧块之前用户内容必须原样保留');
  assert.ok(updated.content.endsWith(afterLegacy), '旧块之后用户内容必须原样保留');
  assert.ok(!updated.content.includes('旧规则内容'), '旧块内容应被原地替换');
  assert.ok(updated.content.includes('pipeline_run_loop'));
  assert.equal(
    updated.content.split('<!-- agent-pinhaofan:start -->').length - 1,
    1,
    '只应存在一个起始围栏标记',
  );
  assert.equal(
    updated.content.split('<!-- agent-pinhaofan:end -->').length - 1,
    1,
    '只应存在一个结束围栏标记',
  );
  assert.equal(upsert(updated.content).action, 'unchanged', '更新后应再次幂等');

  // 空文件
  const empty = upsert('');
  assert.equal(empty.action, 'created');
  assert.ok(empty.content.includes('<!-- agent-pinhaofan:start -->'));
  assert.ok(empty.content.includes('<!-- agent-pinhaofan:end -->'));
});

/* ------------------ 测试 5：多宿主共享 dataDir 时次级实例不得破坏活跃状态 ------------------ */

test('5. skipOrphanReconcile=true 时构造 OrchestratorService 不回收运行中的子 Agent 与内部老大状态；默认构造会回收', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v080-reconcile-'));
  try {
    const store = new JsonlRunStore(tmpData);
    const seeder = new OrchestratorService({ store });
    const pipeline = seeder.createPipeline({
      title: '共享 dataDir 活跃任务',
      cwd: tmpData,
    });
    const now = new Date().toISOString();
    const runningAgent: AgentRunRecord = {
      id: 'agent-active',
      pipelineId: pipeline.id,
      phase: 'implement',
      roleId: 'implementer',
      roleLabel: '实现',
      archetype: 'executor',
      adapter: 'reasonix',
      executionMode: 'local',
      model: 'deepseek-flash',
      costTier: 'cheap',
      permissionMode: 'accept-edits',
      cwd: tmpData,
      workspaceMode: 'shared',
      status: 'running',
      userPrompt: '正在执行的任务',
      compiledPrompt: '正在执行的任务',
      injectedSkills: [],
      injectedMcpHints: [],
      createdAt: now,
      updatedAt: now,
      metrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
    };
    store.saveAgent(runningAgent);
    store.saveBossState(pipeline.id, {
      pipelineId: pipeline.id,
      roleId: 'boss',
      model: 'deepseek-flash',
      status: 'thinking',
      updatedAt: now,
      messages: [],
    });

    // 次级实例（主实例正在固定端口运行）：必须跳过孤儿回收
    const secondary = new OrchestratorService({
      store: new JsonlRunStore(tmpData),
      skipOrphanReconcile: true,
    });
    assert.ok(secondary);
    assert.equal(
      store.getAgent(runningAgent.id)?.status,
      'running',
      'skipOrphanReconcile=true 不得把磁盘上 running 的子 Agent 改写为 paused',
    );
    assert.equal(
      store.loadBossState(pipeline.id)?.status,
      'thinking',
      'skipOrphanReconcile=true 不得把 boss-state.json 的 thinking 重置为 idle',
    );

    // 默认构造（独立启动实例）：执行孤儿回收
    const standalone = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
    assert.ok(standalone);
    assert.equal(
      store.getAgent(runningAgent.id)?.status,
      'paused',
      '默认构造应把残留 running 子 Agent 回收为 paused',
    );
    assert.equal(
      store.loadBossState(pipeline.id)?.status,
      'idle',
      '默认构造应把残留 thinking 内部老大复位为 idle',
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：AGENTS.md 围栏异常时禁止截断用户原有内容 ------------------ */

test('6. upsertCodexPinhaofanRules 遇到不完整或错序围栏标记时抛出异常，不截断后续用户规则', async () => {
  const installModuleUrl = new URL('../scripts/install.mjs', import.meta.url).href;
  const mod = (await import(installModuleUrl)) as {
    upsertCodexPinhaofanRules?: (existingMarkdown: string) => {
      content: string;
      action: 'created' | 'updated' | 'unchanged';
    };
  };
  const upsert = mod.upsertCodexPinhaofanRules!;
  assert.equal(typeof upsert, 'function');
  const expected = /不完整的 <!-- agent-pinhaofan:start --> \/ <!-- agent-pinhaofan:end --> 围栏标记/;

  // 仅有起始标记，缺少结束标记
  const onlyStart = [
    '# 我的全局规则',
    '',
    '<!-- agent-pinhaofan:start -->',
    '## 用户后续关键规则',
    '- 绝不能被截断的规则 A',
  ].join('\n');
  assert.throws(
    () => upsert(onlyStart),
    expected,
    '仅有起始标记时必须抛错，禁止从 startIdx 截断到文件末尾',
  );

  // 结束标记出现在起始标记之前（错序）
  const reversed = [
    '# 我的全局规则',
    '<!-- agent-pinhaofan:end -->',
    '中间内容',
    '<!-- agent-pinhaofan:start -->',
    '## 用户尾部关键规则',
    '- 绝不能被截断的规则 B',
  ].join('\n');
  assert.throws(
    () => upsert(reversed),
    expected,
    '结束标记在起始标记之前时必须抛错，禁止截断后续内容',
  );

  // 仅有结束标记，缺少起始标记
  const onlyEnd = [
    '# 我的全局规则',
    '<!-- agent-pinhaofan:end -->',
    '- 用户规则 C',
  ].join('\n');
  assert.throws(
    () => upsert(onlyEnd),
    expected,
    '仅有结束标记时必须抛错',
  );
});

/* ------------------ 测试 4：版本一致性校验与默认固定端口 ------------------ */

test('4. APP_VERSION 与 package.json、plugin/plugin.json 一致，且 DEFAULT_WEB_PORT === 3777', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string; scripts?: Record<string, string> };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };

  assert.equal(APP_VERSION, pkg.version, 'package.json 版本应与 APP_VERSION 一致');
  assert.equal(plugin.version, APP_VERSION, 'plugin/plugin.json 版本应与 APP_VERSION 一致');
  assert.equal(DEFAULT_WEB_PORT, 3777, '固定端口单例 Web 工作台默认端口应为 3777');
  assert.equal(
    pkg.scripts?.web,
    'node scripts/install.mjs web',
    'package.json 应提供 npm run web 启动脚本',
  );
});
