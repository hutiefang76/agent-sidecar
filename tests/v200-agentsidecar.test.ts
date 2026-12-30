import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getCliInstallInfo, probeAdapters } from '../src/adapters/probe.js';
import {
  OrchestratorService,
  createDefaultAdapterRegistry,
} from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { hashDataDir, startHttpBridge } from '../src/hosts/http-server.js';
import {
  ENV_PREFIX,
  LEGACY_ENV_PREFIX,
  readSidecarEnv,
  readSidecarEnvAny,
} from '../src/shared/env.js';
import {
  dataDirHasHistory,
  defaultSidecarDataDir,
  legacySidecarDataDirs,
  resolveSidecarDataDir,
} from '../src/shared/paths.js';
import type { PipelineRecord } from '../src/shared/types.js';
import {
  APP_ID,
  APP_NAME,
  APP_VERSION,
  LEGACY_APP_ID,
  LEGACY_APP_NAME,
} from '../src/shared/version.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 当前测试文件绝对路径（开源脱敏扫描时用于排除本条规则定义块自身） */
const THIS_TEST_FILE = path.resolve(fileURLToPath(import.meta.url));
const PRIVACY_RULE_SPEC_START = '/* personal-privacy-rule-spec:start */';
const PRIVACY_RULE_SPEC_END = '/* personal-privacy-rule-spec:end */';

/* personal-privacy-rule-spec:start */
/**
 * 动态构造个人隐私红线规则（源码中不硬编码任何具体个人用户名）：
 * 1) 当前系统用户名（仅当长度 >= 4 且非通用词 root/admin/user/runner/vscode/node 时才检查）；
 * 2) 通用 Windows 个人盘符路径模式（排除文档示例中的 <name> 等占位符）；
 * 3) 通用个人工作盘路径模式。
 */
function buildPersonalPrivacyRules(): Array<{ label: string; pattern: RegExp }> {
  const rules: Array<{ label: string; pattern: RegExp }> = [];
  const genericUserNames = new Set(['root', 'admin', 'user', 'runner', 'vscode', 'node']);
  let username = '';
  try {
    username = os.userInfo().username ?? '';
  } catch {
    username = '';
  }
  const normalized = username.trim();
  if (normalized.length >= 4 && !genericUserNames.has(normalized.toLowerCase())) {
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rules.push({
      label: '当前系统个人用户名',
      // 词边界：仅拦截独立个人用户名与 C:\Users\<username>，避免误报公开 GitHub 仓库 URL 中的子串
      pattern: new RegExp('(?<![a-z0-9_])' + escaped + '(?![a-z0-9_])', 'i'),
    });
  }
  rules.push({
    label: 'Windows 个人用户目录路径',
    pattern: /[A-Z]:[\\/]+Users[\\/]+(?!(?:[<{$%]|(?:alice|bob|example|demo|user|dev|test)(?=[\\/\s"'`])))[^\s\\/"'`]+/i,
  });
  rules.push({
    label: '个人盘路径 D:\\Codex',
    pattern: /D:[\\/]+Codex(?![A-Za-z0-9_])/i,
  });
  rules.push({
    label: '个人盘路径 D:\\project\\agent-pinhaofan',
    pattern: /D:[\\/]+project[\\/]+agent-pinhaofan/i,
  });
  return rules;
}
/* personal-privacy-rule-spec:end */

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

function patchPipeline(
  store: JsonlRunStore,
  pipelineId: string,
  patch: Partial<PipelineRecord>,
): void {
  const rec = store.getPipeline(pipelineId);
  if (!rec) throw new Error(`未找到流水线 ${pipelineId}`);
  Object.assign(rec, patch);
  store.savePipeline(rec);
}

function restoreEnvValue(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/* ------------------ 测试 1：版本与品牌真源一致性 ------------------ */

test('1. 版本与品牌一致性：src/shared/version.ts、package.json、plugin/plugin.json 均为 2.4.0 / agent-sidecar / AgentSidecar', async () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
  ) as { name: string; version: string; bin?: Record<string, string> };
  const plugin = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'plugin', 'plugin.json'), 'utf8'),
  ) as { name: string; displayName: string; version: string };

  assert.equal(APP_VERSION, '2.4.0');
  assert.equal(APP_ID, 'agent-sidecar');
  assert.equal(APP_NAME, 'AgentSidecar');

  assert.equal(pkg.name, 'agent-sidecar');
  assert.equal(pkg.version, '2.4.0');
  assert.equal(pkg.bin?.['agent-sidecar'], './bin/agent-sidecar.mjs');

  assert.equal(plugin.name, 'agent-sidecar');
  assert.equal(plugin.displayName, 'AgentSidecar');
  assert.equal(plugin.version, '2.4.0');

  // 旧品牌兼容别名保留给老数据目录 / 旧鉴权头 / 旧环境变量
  assert.equal(LEGACY_APP_ID, 'agent-pinhaofan');
  assert.equal(LEGACY_APP_NAME, 'Agent拼好饭');

  const installModuleUrl = new URL('../scripts/install.mjs', import.meta.url).href;
  const installModule = (await import(installModuleUrl)) as {
    APP_NAME?: string;
    APP_DISPLAY_NAME?: string;
    readAppVersion?: () => string;
  };
  assert.equal(installModule.APP_NAME, 'agent-sidecar');
  assert.equal(installModule.APP_DISPLAY_NAME, 'AgentSidecar');
  assert.equal(installModule.readAppVersion?.(), '2.4.0');
});

/* ------------------ 测试 2：环境变量双前缀兼容与优先级 ------------------ */

test('2. 环境变量双前缀兼容：AGENT_SIDECAR_* 优先于 PINHAOFAN_*，空字符串视为未设置', () => {
  assert.equal(ENV_PREFIX, 'AGENT_SIDECAR_');
  assert.equal(LEGACY_ENV_PREFIX, 'PINHAOFAN_');

  assert.equal(
    readSidecarEnv('PORT', { AGENT_SIDECAR_PORT: '4001', PINHAOFAN_PORT: '3001' }),
    '4001',
    '新前缀 AGENT_SIDECAR_PORT 应优先于旧前缀',
  );
  assert.equal(
    readSidecarEnv('PORT', { PINHAOFAN_PORT: '3001' }),
    '3001',
    '未设置新前缀时应回退旧前缀 PINHAOFAN_PORT',
  );
  assert.equal(
    readSidecarEnv('PORT', { AGENT_SIDECAR_PORT: '   ', PINHAOFAN_PORT: '3001' }),
    '3001',
    '新前缀为空字符串时应回退旧前缀',
  );
  assert.equal(readSidecarEnv('PORT', {}), undefined);
  assert.equal(readSidecarEnv('', { AGENT_SIDECAR_: 'x' }), undefined);

  assert.equal(
    readSidecarEnvAny(['HTTP_PORT', 'PORT'], {
      AGENT_SIDECAR_HTTP_PORT: '5000',
      PINHAOFAN_HTTP_PORT: '3777',
    }),
    '5000',
  );
  assert.equal(
    readSidecarEnvAny(['HTTP_PORT', 'PORT'], { PINHAOFAN_HTTP_PORT: '3777' }),
    '3777',
  );
  assert.equal(
    readSidecarEnvAny(['HTTP_PORT', 'PORT'], { PINHAOFAN_PORT: '4000' }),
    '4000',
  );
  assert.equal(readSidecarEnvAny(['HTTP_PORT', 'PORT'], {}), undefined);
});

/* ------------------ 测试 3：数据目录平滑兼容 ------------------ */

test('3. 老数据目录平滑兼容：新目录不存在时自动沿用旧 agent-pinhaofan 历史数据；新目录有数据则优先；显式与环境变量优先', () => {
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    AGENT_SIDECAR_DATA_DIR: process.env.AGENT_SIDECAR_DATA_DIR,
    PINHAOFAN_DATA_DIR: process.env.PINHAOFAN_DATA_DIR,
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v200-home-'));
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.AGENT_SIDECAR_DATA_DIR;
    delete process.env.PINHAOFAN_DATA_DIR;

    const nextDir = path.join(
      home,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-sidecar',
    );
    const legacyAntigravityDir = path.join(
      home,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-pinhaofan',
    );
    const legacyHomeDir = path.join(home, '.agent-pinhaofan');

    assert.equal(defaultSidecarDataDir(), nextDir);
    assert.deepEqual(legacySidecarDataDirs(), [
      legacyAntigravityDir,
      legacyHomeDir,
    ]);

    // 场景 A：新旧目录都不存在 → 使用新目录
    assert.equal(dataDirHasHistory(nextDir), false);
    assert.equal(resolveSidecarDataDir(), nextDir);

    // 场景 B：新目录不存在但旧目录有 runs 历史数据 → 自动沿用旧目录
    fs.mkdirSync(path.join(legacyAntigravityDir, 'runs', 'run-legacy-1'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(legacyAntigravityDir, 'runs', 'run-legacy-1', 'pipeline.json'),
      '{}',
      'utf8',
    );
    assert.equal(dataDirHasHistory(legacyAntigravityDir), true);
    assert.equal(resolveSidecarDataDir(), legacyAntigravityDir);

    // 场景 C：新目录已有历史数据 → 优先新目录（即使旧目录也有数据）
    fs.mkdirSync(path.join(nextDir, 'runs', 'run-new-1'), { recursive: true });
    fs.writeFileSync(
      path.join(nextDir, 'runs', 'run-new-1', 'pipeline.json'),
      '{}',
      'utf8',
    );
    assert.equal(resolveSidecarDataDir(), nextDir);

    // 场景 D：仅旧品牌 ~/.agent-pinhaofan 目录存在历史数据 → 沿用该目录
    fs.rmSync(nextDir, { recursive: true, force: true });
    fs.rmSync(legacyAntigravityDir, { recursive: true, force: true });
    fs.mkdirSync(legacyHomeDir, { recursive: true });
    fs.writeFileSync(path.join(legacyHomeDir, 'config.json'), '{}', 'utf8');
    assert.equal(resolveSidecarDataDir(), legacyHomeDir);

    // 场景 E：显式 dataDir 最优先；显式传入不存在也不回退
    const explicitDir = path.join(home, 'explicit-data');
    assert.equal(resolveSidecarDataDir(explicitDir), explicitDir);

    // 场景 F：环境变量 PINHAOFAN_DATA_DIR 兜底，AGENT_SIDECAR_DATA_DIR 优先
    const legacyEnvDir = path.join(home, 'legacy-env-data');
    const nextEnvDir = path.join(home, 'new-env-data');
    process.env.PINHAOFAN_DATA_DIR = legacyEnvDir;
    assert.equal(resolveSidecarDataDir(), legacyEnvDir);
    process.env.AGENT_SIDECAR_DATA_DIR = nextEnvDir;
    assert.equal(resolveSidecarDataDir(), nextEnvDir);
    assert.equal(resolveSidecarDataDir(explicitDir), explicitDir);

    // 场景 G：Antigravity --data-dir=${PLUGIN_DATA}（.../plugin_data/agent-sidecar）无历史数据时，
    // 自动平滑回退到同级旧品牌目录 .../plugin_data/agent-pinhaofan，保证老用户升级后 0 数据丢失
    fs.rmSync(nextDir, { recursive: true, force: true });
    fs.rmSync(legacyAntigravityDir, { recursive: true, force: true });
    fs.mkdirSync(nextDir, { recursive: true });
    fs.mkdirSync(path.join(legacyAntigravityDir, 'runs', 'run-legacy-2'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(legacyAntigravityDir, 'runs', 'run-legacy-2', 'pipeline.json'),
      '{}',
      'utf8',
    );
    const explicitPluginData = path.join(
      home,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-sidecar',
    );
    assert.equal(dataDirHasHistory(explicitPluginData), false);
    assert.equal(resolveSidecarDataDir(explicitPluginData), legacyAntigravityDir);

    // 新目录一旦有历史数据则尊重显式新目录
    fs.mkdirSync(path.join(nextDir, 'runs', 'run-new-2'), { recursive: true });
    fs.writeFileSync(
      path.join(nextDir, 'runs', 'run-new-2', 'pipeline.json'),
      '{}',
      'utf8',
    );
    assert.equal(resolveSidecarDataDir(explicitPluginData), explicitPluginData);

    // 非 plugin_data/agent-sidecar 结构的任意自定义显式目录严格尊重，不回退
    const customSameBase = path.join(home, 'custom-data', 'agent-sidecar');
    assert.equal(resolveSidecarDataDir(customSameBase), customSameBase);
    assert.equal(resolveSidecarDataDir(explicitDir), explicitDir);
  } finally {
    restoreEnvValue('HOME', saved.HOME);
    restoreEnvValue('USERPROFILE', saved.USERPROFILE);
    restoreEnvValue('AGENT_SIDECAR_DATA_DIR', saved.AGENT_SIDECAR_DATA_DIR);
    restoreEnvValue('PINHAOFAN_DATA_DIR', saved.PINHAOFAN_DATA_DIR);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：HTTP /api/health 与双 Token 头 ------------------ */

test('4. HTTP /api/health 返回 app=agent-sidecar、version=2.4.0 且不泄露路径与 Token；x-sidecar-token 与 x-pinhaofan-token 均受支持', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v200-http-'));
  const orch = new OrchestratorService({
    store: new JsonlRunStore(tmpData),
    brainRoot: path.join(tmpData, 'brain'),
    codexSessionsRoot: path.join(tmpData, 'codex-sessions'),
    skipOrphanReconcile: true,
  });
  const bridge = await startHttpBridge(orch, loadUi, 0);
  try {
    const healthRes = await httpRequest({
      port: bridge.port,
      path: '/api/health',
    });
    assert.equal(healthRes.status, 200, '合法 Host + 无 Token 的 /api/health 应返回 200');
    const payload = JSON.parse(healthRes.body) as {
      ok?: boolean;
      app?: string;
      version?: string;
      dataDirHash?: string;
      [key: string]: unknown;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.app, 'agent-sidecar');
    assert.equal(payload.version, '2.4.0');
    assert.equal(typeof payload.dataDirHash, 'string');
    assert.equal(payload.dataDirHash, hashDataDir(tmpData));
    assert.equal('dataDir' in payload, false, '/api/health 严禁返回明文 dataDir 字段');
    assert.equal('token' in payload, false, '/api/health 严禁返回鉴权 Token');
    assert.ok(
      !healthRes.body.includes(tmpData),
      '/api/health 响应体不得泄露本机绝对路径或用户名',
    );
    assert.ok(
      !healthRes.body.includes(bridge.token),
      '/api/health 绝不能暴露任何鉴权 Token',
    );

    // 双 Token 头：新头与旧头均通过，缺失或错误必须 401
    const withNewHeader = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: { 'x-sidecar-token': bridge.token },
    });
    assert.equal(withNewHeader.status, 200, 'x-sidecar-token 应通过鉴权');

    const withLegacyHeader = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: { 'x-pinhaofan-token': bridge.token },
    });
    assert.equal(withLegacyHeader.status, 200, '旧 x-pinhaofan-token 头应继续兼容');

    const withoutToken = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
    });
    assert.equal(withoutToken.status, 401, '缺少 Token 必须返回 401');

    const wrongNewWithRightLegacy = await httpRequest({
      port: bridge.port,
      path: '/api/snapshot',
      headers: {
        'x-sidecar-token': 'wrong-token',
        'x-pinhaofan-token': bridge.token,
      },
    });
    assert.equal(
      wrongNewWithRightLegacy.status,
      401,
      'x-sidecar-token 存在时优先于旧头，错误的新头不得回退旧头',
    );

    // 首页 HTML 同时注入新旧双品牌 Token 读取入口
    const htmlRes = await httpRequest({ port: bridge.port, path: '/' });
    assert.equal(htmlRes.status, 200);
    assert.ok(
      htmlRes.body.includes(`name="sidecar-token" content="${bridge.token}"`),
      '首页应注入 sidecar-token meta',
    );
    assert.ok(
      htmlRes.body.includes(`name="pinhaofan-token" content="${bridge.token}"`),
      '首页应保留 pinhaofan-token meta 兼容旧 UI',
    );
    assert.ok(htmlRes.body.includes('__SIDECAR_TOKEN__'));
    assert.ok(htmlRes.body.includes('__PINHAOFAN_TOKEN__'));
  } finally {
    await bridge.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：Codex 自动跟随 ------------------ */

test('5. Codex 自动跟随：GET /api/snapshot?host=codex&follow=1 返回最新活跃 Codex 流水线与 followHost=codex', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v200-follow-'));
  try {
    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
      skipOrphanReconcile: true,
    });
    const codexOld = orch.createPipeline({
      title: 'Codex 旧任务',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-codex-old',
    });
    const codexNew = orch.createPipeline({
      title: 'Codex 新任务',
      cwd: tmpDir,
      hostKind: 'codex',
      conversationId: 'conv-codex-new',
    });
    const antigravityNewest = orch.createPipeline({
      title: 'Antigravity 最新任务',
      cwd: tmpDir,
      hostKind: 'antigravity',
      conversationId: 'conv-ag-new',
    });
    const baseMs = Date.now();
    patchPipeline(store, codexOld.id, {
      updatedAt: new Date(baseMs - 5 * 60_000).toISOString(),
    });
    patchPipeline(store, codexNew.id, {
      updatedAt: new Date(baseMs - 2 * 60_000).toISOString(),
    });
    patchPipeline(store, antigravityNewest.id, {
      updatedAt: new Date(baseMs - 10_000).toISOString(),
    });

    const bridge = await startHttpBridge(orch, loadUi, 0);
    try {
      const headers = { 'x-sidecar-token': bridge.token };
      const followRes = await httpRequest({
        port: bridge.port,
        path: `/api/snapshot?host=codex&follow=1&pipelineId=${encodeURIComponent(antigravityNewest.id)}`,
        headers,
      });
      assert.equal(followRes.status, 200);
      const followSnap = JSON.parse(followRes.body) as {
        followHost?: string;
        activePipelineId?: string;
        pipelines?: Array<{ id?: string; hostKind?: string }>;
      };
      assert.equal(followSnap.followHost, 'codex');
      assert.equal(
        followSnap.activePipelineId,
        codexNew.id,
        'follow=1 应命中该 host 下最新活跃 Codex 流水线，忽略固定 pipelineId 与其他 host',
      );
      assert.ok(Array.isArray(followSnap.pipelines));
      assert.ok(
        followSnap.pipelines!.length >= 2,
        'follow 快照应包含 all codex pipelines',
      );
      assert.ok(
        followSnap.pipelines!.every((p) =>
          (p.hostKind ?? '').trim().toLowerCase().includes('codex'),
        ),
        'follow=codex 时 pipelines 只能包含 codex 宿主流水线',
      );
      assert.ok(
        followSnap.pipelines!.every((p) => p.id !== antigravityNewest.id),
        'follow=codex 不得混入 Antigravity 流水线',
      );

      const noFollowRes = await httpRequest({
        port: bridge.port,
        path: '/api/snapshot?host=codex&follow=0',
        headers,
      });
      assert.equal(noFollowRes.status, 200);
      const noFollowSnap = JSON.parse(noFollowRes.body) as {
        followHost?: string;
      };
      assert.equal(
        noFollowSnap.followHost,
        undefined,
        'follow=0 不应进入自动跟随模式',
      );

      const invalidHostRes = await httpRequest({
        port: bridge.port,
        path: '/api/snapshot?host=evil&follow=1',
        headers,
      });
      assert.equal(invalidHostRes.status, 200);
      const invalidHostSnap = JSON.parse(invalidHostRes.body) as {
        followHost?: string;
      };
      assert.equal(
        invalidHostSnap.followHost,
        undefined,
        '非法 host 不得启用 followHost',
      );
    } finally {
      await bridge.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：installHint 与 CLI 执行 ------------------ */

test('6. 未安装 CLI 提供 installHint；bin/agent-sidecar.mjs --version、--help、doctor 可执行', () => {
  const cliIds = [
    'reasonix',
    'dsh',
    'codex',
    'claude',
    'gemini',
    'opencode',
    'pi',
  ];
  for (const id of cliIds) {
    const info = getCliInstallInfo(id);
    assert.ok(info, `${id} 应配置安装提示`);
    assert.ok(
      typeof info!.installHint === 'string' && info!.installHint.trim().length > 0,
      `${id} 的 installHint 不得为空`,
    );
  }

  const statuses = probeAdapters(createDefaultAdapterRegistry());
  assert.ok(statuses.length >= cliIds.length, '应返回本机 CLI 探测矩阵');
  const personalPrivacyRules = buildPersonalPrivacyRules();
  for (const status of statuses) {
    if (!cliIds.includes(status.id)) continue;
    assert.ok(
      typeof status.installHint === 'string' && status.installHint.trim().length > 0,
      `CLI ${status.id} 必须带 installHint`,
    );
    for (const rule of personalPrivacyRules) {
      assert.ok(
        !rule.pattern.test(status.installHint ?? ''),
        `CLI ${status.id} 的 installHint 不得含个人路径/用户名（命中「${rule.label}」）`,
      );
    }
  }

  const bin = path.join(ROOT_DIR, 'bin', 'agent-sidecar.mjs');
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, [bin, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });

  const version = runCli(['--version']);
  assert.equal(version.status, 0, version.stderr || String(version.error));
  const escapedVer = APP_VERSION.replace(/\./g, '\\.');
  assert.match(version.stdout, new RegExp(`agent-sidecar v${escapedVer}`));

  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr || String(help.error));
  assert.match(help.stdout, /AgentSidecar/);
  assert.match(help.stdout, /doctor/);
  assert.match(help.stdout, /install/);
  assert.match(help.stdout, /open/);
  assert.match(help.stdout, /serve/);

  const tmpPluginDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'sidecar-v200-doctor-'),
  );
  try {
    const doctor = runCli([
      'doctor',
      '--port',
      '1',
      '--plugin-dir',
      tmpPluginDir,
    ]);
    assert.equal(doctor.status, 0, doctor.stderr || String(doctor.error));
    assert.match(doctor.stdout, new RegExp(`AgentSidecar doctor（v${escapedVer}）`));
    assert.match(doctor.stdout, /Node\.js/);
    assert.match(doctor.stdout, /本机 CLI 矩阵/);
  } finally {
    fs.rmSync(tmpPluginDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 7：开源脱敏红线 ------------------ */

test('7. 开源脱敏红线：src/ui/bin/scripts/plugin/docs/tests/README/INSTALL 不含个人用户名与个人盘符路径', () => {
  const targets = [
    'src',
    'ui',
    'bin',
    'scripts',
    'plugin',
    'docs',
    'tests',
    'README.md',
    'INSTALL.md',
  ];
  const forbidden = buildPersonalPrivacyRules();
  const offenders: string[] = [];
  const visitedFiles = new Set<string>();

  const scan = (targetPath: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(targetPath);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(targetPath)) {
        if (name === 'node_modules' || name === '.git') continue;
        scan(path.join(targetPath, name));
      }
      return;
    }
    if (!stat.isFile()) return;
    const resolved = path.resolve(targetPath);
    if (visitedFiles.has(resolved)) return;
    visitedFiles.add(resolved);
    const content = fs.readFileSync(resolved, 'utf8');
    const lines = content.split(/\r?\n/);
    // 扫描到本测试文件自身时，排除隐私红线规则定义块（标记之间），避免规则定义行自命中
    let skipFrom = -1;
    let skipTo = -1;
    if (resolved === THIS_TEST_FILE) {
      const trimmedLines = lines.map((line) => line.trim());
      skipFrom = trimmedLines.indexOf(PRIVACY_RULE_SPEC_START);
      skipTo = trimmedLines.indexOf(PRIVACY_RULE_SPEC_END);
    }
    for (const rule of forbidden) {
      for (let i = 0; i < lines.length; i += 1) {
        if (skipFrom >= 0 && skipTo >= skipFrom && i >= skipFrom && i <= skipTo) {
          continue;
        }
        if (rule.pattern.test(lines[i])) {
          offenders.push(
            `${path.relative(ROOT_DIR, resolved)}:${i + 1} 命中「${rule.label}」`,
          );
        }
      }
    }
  };

  for (const target of targets) {
    scan(path.join(ROOT_DIR, target));
  }

  assert.deepEqual(
    offenders,
    [],
    `发现开源脱敏红线违规，请清理个人路径/用户名后重试：\n${offenders.join('\n')}`,
  );
});
