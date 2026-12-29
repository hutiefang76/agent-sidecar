import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearAntigravityConversationTitleCache,
  isSafeAntigravityLoopbackAddress,
  lookupAntigravityConversationTitle,
  refreshAntigravityConversationTitles,
  resolveHostConversationTitle,
  seedAntigravityConversationTitlesForTest,
} from '../src/core/host-probe.js';
import { APP_VERSION } from '../src/shared/version.js';

/* ------------------ 测试 1：版本号统一 2.0.0 ------------------ */

test('1. APP_VERSION === 2.0.0 且与 package.json、plugin/plugin.json 一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert.equal(APP_VERSION, '2.0.0');
  assert.equal(pkg.version, '2.0.0');
  assert.equal(plugin.version, '2.0.0');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(plugin.version, APP_VERSION);
});

/* ------------------ 测试 2：官方 ConversationService 标题直读（mock fetch + SSRF 拒绝 + 静默失败 + TTL） ------------------ */

test('2. refreshAntigravityConversationTitles 解析 annotations.title 与 state.summary 回退，严格拒绝非环回地址，失败静默返回 0 且 60s TTL 节流', async () => {
  clearAntigravityConversationTitleCache();

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(
      JSON.stringify({
        conversations: [
          {
            id: 'conv-official-a',
            annotations: { title: '  官方标题 A  ' },
            state: { summary: 'state.summary 不应优先' },
          },
          {
            id: 'conv-official-b',
            annotations: { title: '   ' },
            state: { summary: '摘要回退 B' },
          },
          {
            id: 'conv-no-title',
            annotations: {},
            state: {},
          },
          {
            annotations: { title: '缺少 id 的条目应忽略' },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const applied = await refreshAntigravityConversationTitles({
    force: true,
    fetchImpl: mockFetch,
    lsAddress: '127.0.0.1:8123',
    csrfToken: 'csrf-test-token',
  });
  assert.equal(applied, 2, '应只写入含真实标题的 2 条会话');
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'http://127.0.0.1:8123/product.v1.ConversationService/ListConversations',
  );
  assert.equal(calls[0].init?.method, 'POST');
  const headers = (calls[0].init?.headers ?? {}) as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['Connect-Protocol-Version'], '1');
  assert.equal(headers['x-antigravity-csrf-token'], 'csrf-test-token');
  const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
  assert.deepEqual(body, { pageSize: 100, includeArchived: true });

  assert.equal(lookupAntigravityConversationTitle('conv-official-a'), '官方标题 A');
  assert.equal(lookupAntigravityConversationTitle('conv-official-b'), '摘要回退 B');
  assert.equal(lookupAntigravityConversationTitle('conv-no-title'), undefined);
  assert.equal(lookupAntigravityConversationTitle(''), undefined);
  assert.equal(lookupAntigravityConversationTitle(undefined), undefined);

  // 60 秒 TTL 节流：未 force 时不再发起请求
  let ttlFetchCount = 0;
  const ttlFetch = (async () => {
    ttlFetchCount += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const throttled = await refreshAntigravityConversationTitles({
    fetchImpl: ttlFetch,
    lsAddress: 'localhost:8123',
    csrfToken: 'csrf-test-token',
  });
  assert.equal(throttled, 0);
  assert.equal(ttlFetchCount, 0, 'TTL 窗口内不应再发起网络请求');

  // SSRF 防护：非环回地址一律拒绝，且绝不发起 fetch
  clearAntigravityConversationTitleCache();
  const unsafeAddresses = [
    'evil.example.com:8080',
    '10.0.0.5:9000',
    '192.168.1.20:8123',
    'localhost:80/path',
    'localhost.evil.com:80',
    '127.0.0.1.nip.io:80',
    'http://localhost:8080',
    '127.0.0.1@evil.com:80',
    'localhost:0',
    'localhost:99999',
    'localhost',
    '::1:8080',
    '',
  ];
  let unsafeFetchCount = 0;
  const spyFetch = (async () => {
    unsafeFetchCount += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  for (const address of unsafeAddresses) {
    assert.equal(
      isSafeAntigravityLoopbackAddress(address),
      false,
      `应拒绝非安全环回地址: ${address}`,
    );
    const count = await refreshAntigravityConversationTitles({
      force: true,
      fetchImpl: spyFetch,
      lsAddress: address,
      csrfToken: 'csrf-test-token',
    });
    assert.equal(count, 0);
  }
  assert.equal(unsafeFetchCount, 0, '拒绝非环回地址时绝不能调用 fetch');
  assert.equal(isSafeAntigravityLoopbackAddress('localhost:8080'), true);
  assert.equal(isSafeAntigravityLoopbackAddress('127.0.0.1:1'), true);

  // 网络 / 解析失败静默吞掉并返回 0
  clearAntigravityConversationTitleCache();
  const failingFetch = (async () =>
    new Response('boom', { status: 500 })) as typeof fetch;
  assert.equal(
    await refreshAntigravityConversationTitles({
      force: true,
      fetchImpl: failingFetch,
      lsAddress: 'localhost:8123',
      csrfToken: 'csrf-test-token',
    }),
    0,
  );

  clearAntigravityConversationTitleCache();
  const throwingFetch = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  assert.equal(
    await refreshAntigravityConversationTitles({
      force: true,
      fetchImpl: throwingFetch,
      lsAddress: 'localhost:8123',
      csrfToken: 'csrf-test-token',
    }),
    0,
  );

  // 缺少 lsAddress 或 csrfToken 时不发起请求
  clearAntigravityConversationTitleCache();
  const savedLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const savedCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    let missingFetchCount = 0;
    const missingFetch = (async () => {
      missingFetchCount += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    assert.equal(
      await refreshAntigravityConversationTitles({ force: true, fetchImpl: missingFetch }),
      0,
    );
    assert.equal(missingFetchCount, 0);
  } finally {
    if (savedLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = savedLs;
    if (savedCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = savedCsrf;
    clearAntigravityConversationTitleCache();
  }
});

/* ------------------ 测试 3：resolveHostConversationTitle 优先级 ------------------ */

test('3. resolveHostConversationTitle 对 Antigravity 会话优先返回官方缓存真实标题（覆盖 AI 临时标题），未命中正常降级到 existingTitle / transcript.jsonl', () => {
  const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v151-title-'));
  try {
    clearAntigravityConversationTitleCache();
    seedAntigravityConversationTitlesForTest({
      'conv-official-1': '与左侧一致的官方会话标题',
    });

    // 命中官方缓存：最高优先级，覆盖 AI 临时标题
    const official = resolveHostConversationTitle({
      hostKind: 'antigravity',
      conversationId: 'conv-official-1',
      existingTitle: 'AI 临时编的标题',
      antigravityBrainRoot: brainRoot,
    });
    assert.equal(official, '与左侧一致的官方会话标题');

    // 未命中官方缓存：正常保留非 UUID 非占位的 existingTitle
    const fallbackExisting = resolveHostConversationTitle({
      hostKind: 'antigravity',
      conversationId: 'conv-not-cached-1',
      existingTitle: 'AI 临时编的标题',
      antigravityBrainRoot: brainRoot,
    });
    assert.equal(fallbackExisting, 'AI 临时编的标题');

    // 未命中官方缓存且 existingTitle 为 UUID：降级读取 transcript.jsonl 首条用户消息
    const transcriptDir = path.join(
      brainRoot,
      '550e8400-e29b-41d4-a716-446655440001',
      '.system_generated',
      'logs',
    );
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(transcriptDir, 'transcript.jsonl'),
      `${JSON.stringify({
        type: 'user_input',
        text: '请帮我修复登录问题。后面还有补充说明',
      })}\n`,
      'utf8',
    );
    const fallbackTranscript = resolveHostConversationTitle({
      hostKind: 'antigravity',
      conversationId: '550e8400-e29b-41d4-a716-446655440001',
      existingTitle: '550e8400-e29b-41d4-a716-446655440001',
      antigravityBrainRoot: brainRoot,
    });
    assert.equal(fallbackTranscript, '请帮我修复登录问题');
  } finally {
    clearAntigravityConversationTitleCache();
    fs.rmSync(brainRoot, { recursive: true, force: true });
  }
});
