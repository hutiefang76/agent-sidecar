import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AdapterRegistry,
  type WorkerAdapter,
  type WorkerRunRequest,
} from '../src/adapters/registry.js';
import {
  classifyErrorCategory,
  computeAnalyticsReport,
  exportTelemetryBundle,
  mergeLegacyDataDir,
} from '../src/core/analytics.js';
import {
  AntigravityHostProbe,
  CodexHostProbe,
  HostProbeRegistry,
  createDefaultHostProbeRegistry,
} from '../src/core/host-probe.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { startHttpBridge } from '../src/hosts/http-server.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import {
  TELEMETRY_SCHEMA_VERSION,
  type AgentRunRecord,
  type PipelineRecord,
} from '../src/shared/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW_MS = Date.parse('2026-12-27T12:00:00.000Z');

function isoAt(daysAgo: number, plusMs = 0): string {
  return new Date(FIXED_NOW_MS - daysAgo * DAY_MS + plusMs).toISOString();
}

function makePipeline(
  overrides: Partial<PipelineRecord> & { id: string },
): PipelineRecord {
  return {
    title: `Pipeline ${overrides.id}`,
    cwd: process.cwd(),
    hostKind: 'antigravity',
    profileId: 'ratio-10',
    status: 'completed',
    createdAt: isoAt(1),
    updatedAt: isoAt(1),
    agentIds: [],
    gates: [],
    primaryHostMetrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<AgentRunRecord> & { id: string; pipelineId: string },
): AgentRunRecord {
  return {
    phase: 'implement',
    roleId: 'executor-deepseek',
    roleLabel: 'DeepSeek 执行',
    archetype: 'executor',
    adapter: 'reasonix',
    executionMode: 'local',
    model: 'deepseek-flash',
    costTier: 'cheap',
    permissionMode: 'workspace-write',
    cwd: process.cwd(),
    workspaceMode: 'shared',
    status: 'completed',
    userPrompt: '执行任务',
    compiledPrompt: '执行任务',
    injectedSkills: [],
    injectedMcpHints: [],
    createdAt: isoAt(1),
    updatedAt: isoAt(1),
    metrics: { inputTokens: 0, outputTokens: 0, steps: 1 },
    ...overrides,
  };
}

function createAnalyticsFixture(baseDir: string): {
  store: JsonlRunStore;
  legacyDir: string;
  nowMs: number;
} {
  const store = new JsonlRunStore(path.join(baseDir, 'store'));
  const legacyDir = path.join(baseDir, 'legacy');

  const pAg = makePipeline({
    id: 'pf-ag-1',
    title: 'Antigravity 流水线',
    cwd: baseDir,
    hostKind: 'antigravity',
    createdAt: isoAt(2),
    updatedAt: isoAt(1),
    agentIds: ['ag-a1', 'ag-a2'],
    gates: [
      {
        id: 'gate-1',
        name: '单元测试',
        command: 'npm test',
        passed: true,
        exitCode: 0,
        durationMs: 120,
        outputTail: 'ok',
        ts: isoAt(1),
      },
    ],
  });
  const pCodex = makePipeline({
    id: 'pf-codex-1',
    title: 'Codex 流水线',
    cwd: baseDir,
    hostKind: 'codex',
    createdAt: isoAt(2, 3_600_000),
    updatedAt: isoAt(1),
    primaryHostMetrics: {
      inputTokens: 1500,
      outputTokens: 500,
      cachedTokens: 300,
      steps: 2,
    },
  });
  const pOld = makePipeline({
    id: 'pf-old-1',
    title: '旧流水线',
    cwd: baseDir,
    hostKind: 'antigravity',
    createdAt: isoAt(60),
    updatedAt: isoAt(60),
    gates: [
      {
        id: 'gate-old',
        name: '旧门禁',
        command: 'echo ok',
        passed: true,
        exitCode: 0,
        durationMs: 1,
        outputTail: 'ok',
        ts: isoAt(60),
      },
    ],
  });
  store.savePipeline(pAg);
  store.savePipeline(pCodex);
  store.savePipeline(pOld);

  const a1 = makeAgent({
    id: 'ag-a1',
    pipelineId: pAg.id,
    roleLabel: '实现',
    archetype: 'executor',
    model: 'deepseek-flash',
    costTier: 'cheap',
    status: 'completed',
    createdAt: isoAt(2),
    updatedAt: isoAt(2, 60_000),
    finishedAt: isoAt(2, 60_000),
    exitCode: 0,
    summary: '完成',
    // 旧 v1 风格指标：缺少 durationMs / cacheHitRate，由分析器动态补算
    metrics: { inputTokens: 1000, outputTokens: 500, cachedTokens: 600, steps: 3, firstEventMs: 150 },
  });
  const a2 = makeAgent({
    id: 'ag-a2',
    pipelineId: pAg.id,
    phase: 'review',
    roleId: 'reviewer-grok',
    roleLabel: '审核',
    archetype: 'reviewer',
    adapter: 'openai-compat',
    model: 'gpt-5',
    costTier: 'strong',
    status: 'failed',
    createdAt: isoAt(1),
    updatedAt: isoAt(1, 5_000),
    finishedAt: isoAt(1, 5_000),
    exitCode: 1,
    error: '401 Unauthorized: MISSING_CREDENTIAL',
    metrics: { inputTokens: 2000, outputTokens: 500, steps: 1 },
  });
  const b1 = makeAgent({
    id: 'ag-b1',
    pipelineId: pCodex.id,
    phase: 'test',
    roleLabel: '测试',
    model: 'deepseek-flash',
    costTier: 'cheap',
    status: 'completed',
    createdAt: isoAt(1),
    updatedAt: isoAt(1, 1000),
    finishedAt: isoAt(1, 1000),
    exitCode: 0,
    metrics: { inputTokens: 500, outputTokens: 100, cachedTokens: 100, steps: 1 },
  });
  const b2 = makeAgent({
    id: 'ag-b2',
    pipelineId: pCodex.id,
    phase: 'implement',
    roleLabel: '实现',
    model: 'deepseek-flash',
    costTier: 'cheap',
    status: 'aborted',
    createdAt: isoAt(1),
    updatedAt: isoAt(1, 2000),
    finishedAt: isoAt(1, 2000),
    exitCode: 124,
    error: 'command timed out',
    metrics: { inputTokens: 300, outputTokens: 50, steps: 1 },
  });
  const oldAgent = makeAgent({
    id: 'ag-old',
    pipelineId: pOld.id,
    model: 'deepseek-flash',
    costTier: 'cheap',
    status: 'completed',
    createdAt: isoAt(60),
    updatedAt: isoAt(60, 500),
    finishedAt: isoAt(60, 500),
    metrics: { inputTokens: 60, outputTokens: 40, steps: 1 },
  });
  for (const agent of [a1, a2, b1, b2, oldAgent]) store.saveAgent(agent);

  const legacyRuns = path.join(legacyDir, 'runs');
  fs.mkdirSync(path.join(legacyRuns, 'pf-legacy-1'), { recursive: true });
  fs.writeFileSync(
    path.join(legacyRuns, 'pf-legacy-1', 'pipeline.json'),
    JSON.stringify(
      makePipeline({
        id: 'pf-legacy-1',
        title: '旧版遗留',
        createdAt: isoAt(90),
        updatedAt: isoAt(90),
      }),
    ),
    'utf8',
  );
  fs.mkdirSync(path.join(legacyRuns, pAg.id), { recursive: true });
  fs.writeFileSync(
    path.join(legacyRuns, pAg.id, 'pipeline.json'),
    JSON.stringify(pAg),
    'utf8',
  );
  fs.mkdirSync(path.join(legacyRuns, 'badjson'), { recursive: true });
  fs.writeFileSync(
    path.join(legacyRuns, 'badjson', 'pipeline.json'),
    '{ invalid json',
    'utf8',
  );
  return { store, legacyDir, nowMs: FIXED_NOW_MS };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 8000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`等待条件超时（${timeoutMs}ms）`);
}

interface SimpleHttpResponse {
  status: number;
  body: string;
}

function httpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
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
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

interface ToolWithMeta {
  name: string;
  _meta?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema?: { properties?: Record<string, unknown> };
}

function firstText(res: unknown): string {
  const content =
    (res as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  return content.map((item) => item.text ?? '').join('\n');
}

function otlpAttrValue(
  attributes: Array<Record<string, unknown>>,
  key: string,
): unknown {
  const found = attributes.find((item) => item.key === key) as
    | { value?: Record<string, unknown> }
    | undefined;
  const value = found?.value;
  if (!value) return undefined;
  return (
    value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue
  );
}

/* ------------------ 测试 1：九类故障根因确定性分类 ------------------ */

test('1. classifyErrorCategory 覆盖全部 9 类故障枚举且确定性匹配', () => {
  assert.equal(classifyErrorCategory('401 Unauthorized: MISSING_CREDENTIAL'), 'auth');
  assert.equal(classifyErrorCategory('API key invalid; token expired'), 'auth');

  assert.equal(classifyErrorCategory('session is in use by another process'), 'lock_conflict');
  assert.equal(classifyErrorCategory('EBUSY: resource busy'), 'lock_conflict');

  assert.equal(classifyErrorCategory('error: unknown option --dir'), 'cli_option');
  assert.equal(classifyErrorCategory('spawn ENOENT'), 'cli_option');

  assert.equal(classifyErrorCategory('approval rejected by user'), 'approval');
  assert.equal(classifyErrorCategory('permission denied'), 'approval');

  assert.equal(classifyErrorCategory('command timed out after 60s'), 'timeout');
  assert.equal(classifyErrorCategory('ETIMEDOUT'), 'timeout');

  assert.equal(classifyErrorCategory('Gate failed: npm test exit code 1'), 'gate_failed');
  assert.equal(classifyErrorCategory('门禁未通过：tsc exit code 2'), 'gate_failed');

  assert.equal(classifyErrorCategory('proxy TLS handshake failed'), 'network');
  assert.equal(classifyErrorCategory('connect ECONNREFUSED 127.0.0.1:443'), 'network');

  assert.equal(classifyErrorCategory('process aborted by signal'), 'aborted');
  assert.equal(classifyErrorCategory('', 130), 'aborted');
  assert.equal(classifyErrorCategory(undefined, 130), 'aborted');

  assert.equal(classifyErrorCategory('something completely unexpected'), 'unknown');
  assert.equal(classifyErrorCategory('', 0), 'unknown');
  assert.equal(classifyErrorCategory(), 'unknown');
});

/* ------------------ 测试 2：跨宿主探针注册表与安全解析 ------------------ */

test('2. HostProbeRegistry：Antigravity + Codex 探针解析真实 JSONL token_count 并拒绝路径遍历', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v070-probe-'));
  try {
    const brainRoot = path.join(tmpDir, 'brain');
    const convId = 'conv-abc-123';
    const transcriptDir = path.join(
      brainRoot,
      convId,
      '.system_generated',
      'logs',
    );
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'user', text: 'x'.repeat(700) })}\n`,
      'utf8',
    );
    const transcriptSize = fs.statSync(transcriptPath).size;

    const sessionsRoot = path.join(tmpDir, 'codex-sessions');
    const sessionDir = path.join(sessionsRoot, '2026', '12', '27');
    fs.mkdirSync(sessionDir, { recursive: true });
    const codexPath = path.join(
      sessionDir,
      'rollout-2026-12-27T10-00-00-conv-codex-001.jsonl',
    );
    const codexLines = [
      JSON.stringify({
        timestamp: '2026-12-27T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'conv-codex-001', cwd: 'D:\\project\\demo' },
      }),
      JSON.stringify({
        timestamp: '2026-12-27T10:00:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 200,
              cached_input_tokens: 100,
              output_tokens: 20,
              total_tokens: 220,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-27T10:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 600,
              output_tokens: 200,
              total_tokens: 1200,
            },
            last_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 80,
              output_tokens: 30,
              total_tokens: 130,
            },
          },
        },
      }),
      JSON.stringify({ type: 'assistant', text: 'API_KEY=sk-test-secret-xyz' }),
    ];
    fs.writeFileSync(codexPath, `${codexLines.join('\n')}\n`, 'utf8');
    const codexSize = fs.statSync(codexPath).size;

    const byNamePath = path.join(
      sessionDir,
      'rollout-2026-12-27-conv-by-name.jsonl',
    );
    fs.writeFileSync(
      byNamePath,
      `${JSON.stringify({ type: 'event_msg', payload: { type: 'noop' } })}\n`,
      'utf8',
    );

    const byContentPath = path.join(
      sessionDir,
      'rollout-2026-12-27-other.jsonl',
    );
    fs.writeFileSync(
      byContentPath,
      `${JSON.stringify({
        type: 'session_meta',
        payload: { id: 'conv-in-content', cwd: 'D:\\project\\other' },
      })}\n`,
      'utf8',
    );

    const antigravity = new AntigravityHostProbe({ brainRoot });
    assert.equal(antigravity.hostKind, 'antigravity');
    const agSample = antigravity.measure(convId);
    assert.ok(agSample);
    assert.equal(agSample?.bytes, transcriptSize);
    assert.equal(agSample?.estimatedTokens, Math.round(transcriptSize / 3.5));
    assert.ok(agSample?.sourcePath?.endsWith('transcript.jsonl'));
    assert.equal(antigravity.measure('../evil'), undefined);
    assert.equal(antigravity.measure('..'), undefined);
    assert.equal(antigravity.measure(''), undefined);
    assert.equal(antigravity.measure('a/b'), undefined);
    assert.equal(antigravity.measure('a\\b'), undefined);
    assert.equal(antigravity.measure(undefined), undefined);

    const codex = new CodexHostProbe({ sessionsRoot });
    assert.equal(codex.hostKind, 'codex');
    const codexSample = codex.measure('conv-codex-001');
    assert.ok(codexSample);
    assert.equal(codexSample?.bytes, codexSize);
    assert.equal(codexSample?.estimatedTokens, Math.round(codexSize / 3.5));
    assert.equal(codexSample?.sourcePath, codexPath);
    assert.equal(codexSample?.inputTokens, 1000);
    assert.equal(codexSample?.cachedTokens, 600);
    assert.equal(codexSample?.cacheHitRate, 0.6);
    assert.ok(
      !JSON.stringify(codexSample).includes('sk-test-secret-xyz'),
      '探针采样绝不能暴露会话正文/密钥',
    );

    const byName = codex.measure('conv-by-name');
    assert.ok(byName);
    assert.equal(byName?.bytes, fs.statSync(byNamePath).size);
    assert.equal(byName?.inputTokens, undefined);
    assert.equal(byName?.cacheHitRate, undefined);

    const byContent = codex.measure('conv-in-content');
    assert.ok(byContent);
    assert.equal(byContent?.bytes, fs.statSync(byContentPath).size);

    assert.equal(codex.measure('../conv-codex-001'), undefined);
    assert.equal(codex.measure('..\\conv-codex-001'), undefined);
    assert.equal(codex.measure('a/b'), undefined);
    assert.equal(codex.measure(''), undefined);
    assert.equal(codex.measure(undefined), undefined);

    const registry = createDefaultHostProbeRegistry({
      brainRoot,
      codexSessionsRoot: sessionsRoot,
    });
    assert.ok(registry.get('antigravity') instanceof AntigravityHostProbe);
    assert.ok(registry.get('codex') instanceof CodexHostProbe);
    assert.equal(registry.measure('antigravity', convId)?.bytes, transcriptSize);
    assert.equal(registry.measure('codex', 'conv-codex-001')?.inputTokens, 1000);
    assert.equal(registry.measure('unknown-host', convId), undefined);
    assert.equal(registry.measure('CODEX', '../evil'), undefined);

    const custom = new HostProbeRegistry();
    assert.equal(custom.measure('codex', 'conv-codex-001'), undefined);
    custom.register(new CodexHostProbe({ sessionsRoot }));
    assert.equal(custom.get('CODEX'), custom.get('codex'));
    assert.equal(
      custom.measure('codex', 'conv-codex-001')?.cacheHitRate,
      0.6,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：跨端全局聚合分析 ------------------ */

test('3. computeAnalyticsReport：跨 Antigravity + Codex 聚合指标、故障根因、趋势、建议与旧目录探测', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v070-analytics-'));
  try {
    const { store, legacyDir, nowMs } = createAnalyticsFixture(tmpDir);
    const report = computeAnalyticsReport({
      store,
      windowDays: 30,
      legacyDataDir: legacyDir,
      nowMs,
    });

    assert.equal(report.schemaVersion, TELEMETRY_SCHEMA_VERSION);
    assert.equal(report.schemaVersion, 2);
    assert.equal(report.windowDays, 30);
    assert.equal(report.generatedAt, new Date(nowMs).toISOString());

    assert.equal(report.summary.totalPipelines, 2);
    assert.equal(report.summary.totalRuns, 4);
    assert.equal(report.summary.succeededRuns, 2);
    assert.equal(report.summary.failedRuns, 2);
    assert.equal(report.summary.successRate, 0.5);
    assert.equal(report.summary.totalTokens, 6950);
    assert.equal(report.summary.strongTokens, 4500);
    assert.equal(report.summary.cheapTokens, 2450);
    assert.equal(report.summary.savingsRatio, 0.3525);
    assert.equal(report.summary.avgCacheHitRate, 0.2);
    assert.equal(report.summary.wastedTokens, 2850);
    assert.equal(report.summary.gateCoverageRate, 0.5);
    assert.equal(typeof report.summary.avgEvalScore, 'number');

    const agBucket = report.byHost.find((b) => b.key === 'antigravity');
    assert.ok(agBucket);
    assert.equal(agBucket?.label, 'Antigravity');
    assert.equal(agBucket?.runs, 2);
    assert.equal(agBucket?.succeeded, 1);
    assert.equal(agBucket?.failed, 1);
    assert.equal(agBucket?.successRate, 0.5);
    assert.equal(agBucket?.totalTokens, 4000);
    assert.equal(agBucket?.cachedTokens, 600);
    assert.equal(agBucket?.avgCacheHitRate, 0.3);
    assert.equal(agBucket?.wastedTokens, 2500);
    assert.equal(agBucket?.avgDurationMs, 32500);
    assert.equal(agBucket?.avgFirstEventMs, 150);

    const codexBucket = report.byHost.find((b) => b.key === 'codex');
    assert.ok(codexBucket);
    assert.equal(codexBucket?.label, 'Codex');
    assert.equal(codexBucket?.runs, 2);
    assert.equal(codexBucket?.failed, 1);
    assert.equal(codexBucket?.totalTokens, 2950);
    assert.equal(codexBucket?.cachedTokens, 400);
    assert.equal(codexBucket?.avgCacheHitRate, 0.1);
    assert.equal(codexBucket?.wastedTokens, 350);

    const flash = report.byModel.find((b) => b.key === 'deepseek-flash');
    assert.ok(flash);
    assert.equal(flash?.runs, 3);
    assert.equal(flash?.succeeded, 2);
    assert.equal(flash?.failed, 1);
    assert.equal(flash?.totalTokens, 2450);
    assert.equal(flash?.wastedTokens, 350);
    const gpt5 = report.byModel.find((b) => b.key === 'gpt-5');
    assert.ok(gpt5);
    assert.equal(gpt5?.runs, 1);
    assert.equal(gpt5?.failed, 1);
    assert.equal(gpt5?.totalTokens, 2500);

    const implementBucket = report.byPhase.find((b) => b.key === 'implement');
    assert.ok(implementBucket);
    assert.equal(implementBucket?.label, '实现');
    assert.equal(implementBucket?.runs, 2);
    assert.equal(implementBucket?.succeeded, 1);
    assert.equal(implementBucket?.failed, 1);
    assert.equal(implementBucket?.totalTokens, 1850);
    assert.equal(report.byPhase.find((b) => b.key === 'review')?.failed, 1);
    assert.equal(report.byPhase.find((b) => b.key === 'test')?.succeeded, 1);

    assert.equal(report.byErrorCategory.length, 2);
    assert.equal(report.byErrorCategory[0].category, 'auth');
    assert.equal(report.byErrorCategory[0].count, 1);
    assert.equal(report.byErrorCategory[0].wastedTokens, 2500);
    assert.match(report.byErrorCategory[0].sample ?? '', /401/);
    const timeoutError = report.byErrorCategory.find(
      (item) => item.category === 'timeout',
    );
    assert.ok(timeoutError);
    assert.equal(timeoutError?.count, 1);
    assert.equal(timeoutError?.wastedTokens, 350);
    assert.match(timeoutError?.sample ?? '', /timed out/);

    assert.equal(report.dailyTrend.length, 2);
    const dates = report.dailyTrend.map((point) => point.date);
    assert.deepEqual(dates, [...dates].sort());
    const firstPoint = report.dailyTrend[0];
    assert.equal(firstPoint.date, isoAt(2).slice(0, 10));
    assert.equal(firstPoint.pipelines, 2);
    assert.equal(firstPoint.runs, 1);
    assert.equal(firstPoint.totalTokens, 3500);
    assert.equal(firstPoint.cheapTokens, 1500);
    const lastPoint = report.dailyTrend[1];
    assert.equal(lastPoint.date, isoAt(1).slice(0, 10));
    assert.equal(lastPoint.runs, 3);
    assert.equal(lastPoint.failedRuns, 2);
    assert.equal(lastPoint.cheapTokens, 950);
    assert.equal(lastPoint.totalTokens, 3450);

    assert.ok(
      report.recommendations.some(
        (item) => item.includes('故障占比最高') && item.includes('认证'),
      ),
      '应针对最高频故障类给出治理建议',
    );
    assert.ok(
      report.recommendations.some((item) => item.includes('旧目录')),
      '应提示旧目录待合并数据',
    );
    assert.ok(
      report.recommendations.some((item) => item.includes('浪费')),
      '应提示浪费 Token 偏高',
    );
    assert.ok(
      report.recommendations.some((item) => item.includes('缓存命中率')),
      '应提示缓存命中率偏低',
    );

    assert.ok(report.legacyDataDetected);
    assert.equal(report.legacyDataDetected?.dir, path.resolve(legacyDir));
    assert.equal(report.legacyDataDetected?.pipelineCount, 1);

    const sameDirReport = computeAnalyticsReport({
      store,
      windowDays: 30,
      legacyDataDir: store.dataDir,
      nowMs,
    });
    assert.equal(sameDirReport.legacyDataDetected, undefined);

    const allTime = computeAnalyticsReport({
      store,
      windowDays: 0,
      legacyDataDir: legacyDir,
      nowMs,
    });
    assert.equal(allTime.windowDays, 0);
    assert.equal(allTime.summary.totalPipelines, 3);
    assert.equal(allTime.summary.totalRuns, 5);
    assert.equal(allTime.summary.totalTokens, 7050);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 4：JSONL 与 OTLP JSON 导出 ------------------ */

test('4. exportTelemetryBundle：jsonl 每行可解析且带 schemaVersion=2，otlp-json 符合标准结构', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v070-export-'));
  try {
    const { store } = createAnalyticsFixture(tmpDir);
    const jsonl = exportTelemetryBundle({
      store,
      format: 'jsonl',
      windowDays: 30,
    });
    assert.equal(jsonl.format, 'jsonl');
    assert.ok(jsonl.filename.endsWith('.jsonl'));
    assert.ok(jsonl.recordCount > 0);
    const lines = jsonl.content.split('\n').filter((line) => line.trim());
    assert.equal(lines.length, jsonl.recordCount);
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const record of records) {
      assert.equal(record.schemaVersion, 2);
      assert.ok(['pipeline', 'agent', 'span'].includes(String(record.recordType)));
    }
    const pipelineRecord = records.find(
      (record) =>
        record.recordType === 'pipeline' && record.pipelineId === 'pf-ag-1',
    ) as unknown as
      | {
          hostKind?: string;
          metrics?: { totalTokens?: number; wastedTokens?: number };
        }
      | undefined;
    assert.ok(pipelineRecord);
    assert.equal(pipelineRecord?.hostKind, 'antigravity');
    assert.equal(pipelineRecord?.metrics?.totalTokens, 4000);
    assert.equal(pipelineRecord?.metrics?.wastedTokens, 2500);

    const failedAgentRecord = records.find(
      (record) =>
        record.recordType === 'agent' && record.agentId === 'ag-a2',
    ) as unknown as
      | {
          hostKind?: string;
          model?: string;
          errorCategory?: string;
          metrics?: { durationMs?: number; wastedTokens?: number };
        }
      | undefined;
    assert.ok(failedAgentRecord);
    assert.equal(failedAgentRecord?.hostKind, 'antigravity');
    assert.equal(failedAgentRecord?.model, 'gpt-5');
    assert.equal(failedAgentRecord?.errorCategory, 'auth');
    assert.equal(failedAgentRecord?.metrics?.wastedTokens, 2500);
    assert.ok(
      typeof failedAgentRecord?.metrics?.durationMs === 'number' &&
        failedAgentRecord.metrics.durationMs >= 5000,
    );

    const legacyAgentRecord = records.find(
      (record) =>
        record.recordType === 'agent' && record.agentId === 'ag-a1',
    ) as unknown as
      | {
          metrics?: {
            cacheHitRate?: number;
            durationMs?: number;
            firstEventMs?: number;
          };
        }
      | undefined;
    assert.ok(legacyAgentRecord);
    assert.equal(legacyAgentRecord?.metrics?.cacheHitRate, 0.6);
    assert.equal(legacyAgentRecord?.metrics?.durationMs, 60000);
    assert.equal(legacyAgentRecord?.metrics?.firstEventMs, 150);

    const otlp = exportTelemetryBundle({
      store,
      format: 'otlp-json',
      windowDays: 30,
    });
    assert.equal(otlp.format, 'otlp-json');
    assert.ok(otlp.filename.endsWith('.otlp.json'));
    const parsed = JSON.parse(otlp.content) as {
      resourceSpans?: Array<{
        resource?: { attributes?: Array<Record<string, unknown>> };
        scopeSpans?: Array<{
          scope?: { name?: string; version?: string };
          spans?: Array<Record<string, unknown>>;
        }>;
      }>;
    };
    assert.ok(Array.isArray(parsed.resourceSpans));
    assert.equal(parsed.resourceSpans?.length, 1);
    const resourceSpan = parsed.resourceSpans?.[0];
    assert.ok(resourceSpan?.resource?.attributes);
    assert.equal(
      otlpAttrValue(resourceSpan?.resource?.attributes ?? [], 'service.name'),
      'agent-sidecar',
    );
    const scopeSpan = resourceSpan?.scopeSpans?.[0];
    assert.equal(scopeSpan?.scope?.name, 'agent-sidecar');
    assert.ok(scopeSpan?.scope?.version);
    const spans = scopeSpan?.spans ?? [];
    assert.ok(spans.length > 0);
    assert.equal(otlp.recordCount, spans.length);
    for (const span of spans) {
      assert.match(String(span.traceId), /^[0-9a-f]{32}$/);
      assert.match(String(span.spanId), /^[0-9a-f]{16}$/);
      assert.ok(typeof span.startTimeUnixNano === 'string');
      assert.ok(typeof span.endTimeUnixNano === 'string');
      assert.ok(Array.isArray(span.attributes));
      assert.ok(span.status && typeof span.status === 'object');
    }
    assert.ok(spans.some((span) => Boolean(span.parentSpanId)));
    const failedSpan = spans.find(
      (span) =>
        otlpAttrValue(
          (span.attributes as Array<Record<string, unknown>>) ?? [],
          'pinhaofan.agent.id',
        ) === 'ag-a2',
    );
    assert.ok(failedSpan);
    assert.equal(
      otlpAttrValue(
        (failedSpan?.attributes as Array<Record<string, unknown>>) ?? [],
        'pinhaofan.error.category',
      ),
      'auth',
    );
    assert.equal((failedSpan?.status as { code?: number } | undefined)?.code, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：旧目录安全合并 ------------------ */

test('5. mergeLegacyDataDir：幂等复制缺失流水线、不覆盖已存在且拒绝同目录/嵌套目录', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v070-merge-'));
  try {
    const targetDir = path.join(tmpDir, 'target');
    const legacyDir = path.join(tmpDir, 'legacy');
    const targetStore = new JsonlRunStore(targetDir);
    targetStore.savePipeline(
      makePipeline({
        id: 'existing-1',
        title: 'target-existing',
        createdAt: isoAt(5),
        updatedAt: isoAt(5),
      }),
    );

    const legacyRuns = path.join(legacyDir, 'runs');
    fs.mkdirSync(path.join(legacyRuns, 'legacy-1'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyRuns, 'legacy-1', 'pipeline.json'),
      JSON.stringify(
        makePipeline({
          id: 'legacy-1',
          title: 'legacy-title',
          createdAt: isoAt(10),
          updatedAt: isoAt(10),
        }),
      ),
      'utf8',
    );
    fs.writeFileSync(
      path.join(legacyRuns, 'legacy-1', 'events.jsonl'),
      `${JSON.stringify({ seq: 1, kind: 'run_started' })}\n`,
      'utf8',
    );
    fs.mkdirSync(path.join(legacyRuns, 'existing-1'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyRuns, 'existing-1', 'pipeline.json'),
      JSON.stringify(
        makePipeline({
          id: 'existing-1',
          title: 'legacy-existing',
          createdAt: isoAt(10),
          updatedAt: isoAt(10),
        }),
      ),
      'utf8',
    );
    fs.mkdirSync(path.join(legacyRuns, 'no-pipeline'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyRuns, 'no-pipeline', 'notes.txt'),
      'nothing',
      'utf8',
    );
    fs.mkdirSync(path.join(legacyRuns, 'bad-json'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyRuns, 'bad-json', 'pipeline.json'),
      '{ not json',
      'utf8',
    );

    const dryRun = mergeLegacyDataDir({
      targetStore,
      legacyDir,
      dryRun: true,
    });
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.copiedPipelines, 0);
    assert.equal(dryRun.skippedExisting, 1);
    assert.deepEqual(dryRun.pipelineIds, ['legacy-1']);
    assert.equal(dryRun.legacyDir, path.resolve(legacyDir));
    assert.equal(
      fs.existsSync(path.join(targetDir, 'runs', 'legacy-1')),
      false,
      'dryRun 不得写入目标目录',
    );

    const merged = mergeLegacyDataDir({
      targetStore,
      legacyDir,
      dryRun: false,
    });
    assert.equal(merged.dryRun, false);
    assert.equal(merged.copiedPipelines, 1);
    assert.equal(merged.skippedExisting, 1);
    assert.deepEqual(merged.pipelineIds, ['legacy-1']);
    assert.equal(targetStore.getPipeline('legacy-1')?.title, 'legacy-title');
    assert.equal(
      targetStore.getPipeline('existing-1')?.title,
      'target-existing',
      '绝不覆盖目标库已存在流水线',
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, 'runs', 'legacy-1', 'events.jsonl')),
      true,
      '应递归复制流水线目录内容',
    );
    assert.equal(
      fs.existsSync(path.join(legacyRuns, 'legacy-1', 'pipeline.json')),
      true,
      '只读复制，不删除源目录',
    );

    const again = mergeLegacyDataDir({
      targetStore,
      legacyDir,
      dryRun: false,
    });
    assert.equal(again.copiedPipelines, 0);
    assert.equal(again.skippedExisting, 2);
    assert.deepEqual(again.pipelineIds, []);

    assert.throws(
      () => mergeLegacyDataDir({ targetStore, legacyDir: targetDir }),
      /相同或存在嵌套/,
    );
    const nestedLegacy = path.join(targetDir, 'nested-legacy');
    fs.mkdirSync(nestedLegacy, { recursive: true });
    assert.throws(
      () => mergeLegacyDataDir({ targetStore, legacyDir: nestedLegacy }),
      /相同或存在嵌套/,
    );
    const innerTargetStore = new JsonlRunStore(
      path.join(legacyDir, 'inner-target'),
    );
    assert.throws(
      () => mergeLegacyDataDir({ targetStore: innerTargetStore, legacyDir }),
      /相同或存在嵌套/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：编排器 Schema v2 打标与纯评审 steps 修复 ------------------ */

function createMetricsAdapter(id: string): WorkerAdapter {
  return {
    id,
    displayName: `Metrics ${id}`,
    executionMode: 'local',
    capabilities: {
      streaming: true,
      resume: true,
      review: true,
      metrics: true,
      thinking: true,
    },
    run(req: WorkerRunRequest, callbacks) {
      const sessionId = `sess-${req.agentId}`;
      callbacks.onSessionId(sessionId);
      if (req.prompt.includes('FAIL_AUTH')) {
        callbacks.onMetrics({
          inputTokens: 1200,
          outputTokens: 100,
          cachedTokens: 300,
          steps: 1,
        });
        callbacks.onEvent({ kind: 'thinking', text: '检查凭据中' });
        return {
          promise: Promise.resolve({
            exitCode: 1,
            sessionId,
            error: '401 Unauthorized: MISSING_CREDENTIAL',
          }),
          abort() {},
        };
      }
      // 纯文本评审：只输出 assistant_msg 与 summary，不主动上报 steps
      callbacks.onEvent({ kind: 'assistant_msg', text: 'VERDICT: PASS' });
      callbacks.onMetrics({
        inputTokens: 1000,
        outputTokens: 200,
        cachedTokens: 400,
      });
      return {
        promise: Promise.resolve({
          exitCode: 0,
          sessionId,
          summary: '评审通过：无 P0/P1 阻塞项。\nVERDICT: PASS',
        }),
        abort() {},
      };
    },
  };
}

test('6. 编排器纯文本评审自动保证 metrics.steps>=1，并记录 durationMs/firstEventMs/cacheHitRate/errorCategory/schemaVersion=2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v070-orch-'));
  try {
    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const registry = new AdapterRegistry();
    registry.register(createMetricsAdapter('reasonix'));
    registry.register(createMetricsAdapter('codex'));
    const orch = new OrchestratorService({
      store,
      adapters: registry,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
    });
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    const started = await orch.spawnAgent({
      title: '纯文本评审',
      cwd: workDir,
      phase: 'review',
      prompt: '请只读评审当前改动并给出 VERDICT',
    });
    assert.equal(started.pipeline.schemaVersion, TELEMETRY_SCHEMA_VERSION);
    assert.equal(started.agent.schemaVersion, TELEMETRY_SCHEMA_VERSION);

    await waitFor(() => store.getAgent(started.agent.id)?.status === 'completed');
    const done = store.getAgent(started.agent.id);
    assert.ok(done);
    assert.ok(done!.metrics.steps >= 1, '纯文本评审步骤数必须至少为 1');
    assert.equal(typeof done!.metrics.durationMs, 'number');
    assert.ok((done!.metrics.durationMs ?? -1) >= 0);
    assert.equal(typeof done!.metrics.firstEventMs, 'number');
    assert.ok((done!.metrics.firstEventMs ?? -1) >= 0);
    assert.equal(done!.metrics.cacheHitRate, 0.4);
    assert.equal(done!.schemaVersion, TELEMETRY_SCHEMA_VERSION);
    assert.equal(done!.errorCategory, undefined);

    const pipeline = store.getPipeline(started.pipeline.id);
    assert.equal(pipeline?.schemaVersion, TELEMETRY_SCHEMA_VERSION);
    const events = store.listEvents(started.pipeline.id, 0, 100);
    assert.ok(events.length > 0);
    assert.ok(events.every((event) => event.schemaVersion === TELEMETRY_SCHEMA_VERSION));
    const spans = store.listTraceSpans(started.pipeline.id);
    assert.ok(spans.length > 0);
    assert.ok(spans.every((span) => span.schemaVersion === TELEMETRY_SCHEMA_VERSION));

    const failedStart = await orch.spawnAgent({
      pipelineId: started.pipeline.id,
      cwd: workDir,
      phase: 'review',
      prompt: 'FAIL_AUTH 请处理错误凭据',
    });
    await waitFor(() => store.getAgent(failedStart.agent.id)?.status === 'failed');
    const failed = store.getAgent(failedStart.agent.id);
    assert.ok(failed);
    assert.equal(failed!.errorCategory, 'auth');
    assert.equal(failed!.schemaVersion, TELEMETRY_SCHEMA_VERSION);
    assert.equal(failed!.metrics.cacheHitRate, 0.25);
    assert.equal(typeof failed!.metrics.durationMs, 'number');
    assert.ok((failed!.metrics.durationMs ?? -1) >= 0);

    const report = orch.getAnalyticsReport(30);
    assert.equal(report.schemaVersion, 2);
    assert.equal(report.summary.totalPipelines, 1);
    assert.equal(report.summary.totalRuns, 2);
    assert.equal(report.summary.failedRuns, 1);
    const exported = orch.exportTelemetry('jsonl', 30);
    assert.equal(exported.format, 'jsonl');
    const merged = orch.importLegacyData(true, path.join(tmpDir, 'no-legacy'));
    assert.equal(merged.dryRun, true);
    assert.equal(merged.copiedPipelines, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 7：MCP 工具注解 + HTTP 路由鉴权守卫 ------------------ */

test('7. MCP 注册 analytics_report（只读）与 3 个 app-only 工具；HTTP 路由无 token 返回 401、合法 token 返回 200', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v070-hosts-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  let bridge: Awaited<ReturnType<typeof startHttpBridge>> | undefined;
  try {
    const store = new JsonlRunStore(path.join(tmpDir, 'data'));
    const orch = new OrchestratorService({
      store,
      brainRoot: path.join(tmpDir, 'brain'),
      codexSessionsRoot: path.join(tmpDir, 'codex-sessions'),
    });

    server = createPinhaofanMcpServer(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'v070-analytics-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    for (const name of [
      'analytics_report',
      'ui_analytics_report',
      'ui_export_telemetry',
      'ui_merge_legacy_data',
    ]) {
      assert.ok(
        tools.find((tool) => tool.name === name),
        `应注册 ${name}`,
      );
    }
    const analyticsTool = tools.find((tool) => tool.name === 'analytics_report');
    assert.ok(analyticsTool);
    assert.equal(analyticsTool?.annotations?.readOnlyHint, true);
    assert.equal(analyticsTool?.annotations?.destructiveHint, false);
    assert.equal(analyticsTool?.annotations?.idempotentHint, true);
    assert.equal(analyticsTool?.annotations?.openWorldHint, false);
    assert.ok(analyticsTool?.inputSchema?.properties?.windowDays);
    const analyticsUi = analyticsTool?._meta?.ui as
      | { visibility?: string[] }
      | undefined;
    assert.notDeepEqual(analyticsUi?.visibility, ['app']);

    for (const name of [
      'ui_analytics_report',
      'ui_export_telemetry',
      'ui_merge_legacy_data',
    ]) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, `应注册 ${name}`);
      const ui = tool?._meta?.ui as { visibility?: string[] } | undefined;
      assert.deepEqual(ui?.visibility, ['app'], `${name} 必须仅 app 可见`);
    }

    const reportRes = await client.callTool({
      name: 'analytics_report',
      arguments: { windowDays: 0 },
    });
    const reportStructured = reportRes.structuredContent as
      | { schemaVersion?: number }
      | undefined;
    assert.equal(reportStructured?.schemaVersion, 2);
    assert.match(firstText(reportRes), /跨端全局数据分析/);
    assert.match(firstText(reportRes), /优化建议/);

    const uiReportRes = await client.callTool({
      name: 'ui_analytics_report',
      arguments: {},
    });
    assert.equal(
      (uiReportRes.structuredContent as { schemaVersion?: number } | undefined)
        ?.schemaVersion,
      2,
    );

    const exportRes = await client.callTool({
      name: 'ui_export_telemetry',
      arguments: { format: 'jsonl', windowDays: 30 },
    });
    const exportStructured = exportRes.structuredContent as
      | { format?: string; filename?: string; recordCount?: number }
      | undefined;
    assert.equal(exportStructured?.format, 'jsonl');
    assert.ok(exportStructured?.filename?.endsWith('.jsonl'));
    assert.equal(typeof exportStructured?.recordCount, 'number');

    const mergeRes = await client.callTool({
      name: 'ui_merge_legacy_data',
      arguments: { dryRun: true },
    });
    const mergeStructured = mergeRes.structuredContent as
      | { dryRun?: boolean; copiedPipelines?: number }
      | undefined;
    assert.equal(mergeStructured?.dryRun, true);
    assert.equal(mergeStructured?.copiedPipelines, 0);

    bridge = await startHttpBridge(
      orch,
      () => '<!doctype html><html><head></head><body></body></html>',
      0,
    );
    const validHost = `127.0.0.1:${bridge.port}`;
    const token = bridge.getAuthToken();

    const noTokenAnalytics = await httpRequest({
      port: bridge.port,
      method: 'GET',
      path: '/api/global/analytics?windowDays=30',
      headers: { host: validHost },
    });
    assert.equal(noTokenAnalytics.status, 401);

    const noTokenExport = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/analytics/export',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'jsonl' }),
    });
    assert.equal(noTokenExport.status, 401);

    const noTokenMerge = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/analytics/merge-legacy',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(noTokenMerge.status, 401);

    const okAnalytics = await httpRequest({
      port: bridge.port,
      method: 'GET',
      path: '/api/global/analytics?windowDays=30',
      headers: { host: validHost, 'x-pinhaofan-token': token },
    });
    assert.equal(okAnalytics.status, 200);
    const analyticsPayload = JSON.parse(okAnalytics.body) as {
      schemaVersion?: number;
    };
    assert.equal(analyticsPayload.schemaVersion, 2);

    const okExport = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/analytics/export',
      headers: {
        host: validHost,
        origin: `http://127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: JSON.stringify({ format: 'otlp-json', windowDays: 0 }),
    });
    assert.equal(okExport.status, 200);
    const exportPayload = JSON.parse(okExport.body) as {
      format?: string;
      content?: string;
    };
    assert.equal(exportPayload.format, 'otlp-json');
    const otlpBody = JSON.parse(exportPayload.content ?? '{}') as {
      resourceSpans?: unknown[];
    };
    assert.ok(Array.isArray(otlpBody.resourceSpans));

    const badExport = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/analytics/export',
      headers: {
        host: validHost,
        origin: `http://127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: JSON.stringify({ format: 'xml' }),
    });
    assert.equal(badExport.status, 400);

    const okMerge = await httpRequest({
      port: bridge.port,
      method: 'POST',
      path: '/api/global/analytics/merge-legacy',
      headers: {
        host: validHost,
        origin: `http://127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'x-pinhaofan-token': token,
      },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(okMerge.status, 200);
    const mergePayload = JSON.parse(okMerge.body) as {
      dryRun?: boolean;
      copiedPipelines?: number;
    };
    assert.equal(mergePayload.dryRun, true);
    assert.equal(mergePayload.copiedPipelines, 0);
  } finally {
    await bridge?.close();
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
