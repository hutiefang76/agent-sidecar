import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DshAdapter,
  buildDshArgs,
  mapDshPermissionMode,
  parseDshOutputLine,
  resolveDshBin,
  resolveDshLaunch,
  type DshParseState,
} from '../src/adapters/dsh.js';
import type { WorkerRunCallbacks, WorkerRunRequest } from '../src/adapters/registry.js';
import type { PermissionMode } from '../src/shared/types.js';

type RecordedEvent = Parameters<WorkerRunCallbacks['onEvent']>[0];
type RecordedMetrics = Parameters<WorkerRunCallbacks['onMetrics']>[0];

function createRecordingCallbacks(): {
  callbacks: WorkerRunCallbacks;
  events: RecordedEvent[];
  sessionIds: string[];
  metrics: RecordedMetrics[];
} {
  const events: RecordedEvent[] = [];
  const sessionIds: string[] = [];
  const metrics: RecordedMetrics[] = [];
  const callbacks: WorkerRunCallbacks = {
    onEvent: (event) => {
      events.push(event);
    },
    onSessionId: (sessionId) => {
      sessionIds.push(sessionId);
    },
    onMetrics: (partial) => {
      metrics.push(partial);
    },
  };
  return { callbacks, events, sessionIds, metrics };
}

/** dsh 0.3.0-rc.4 headless 不支持 --dir；cwd 只能由子进程 cwd 传递，不得附带任何目录授权参数 */
const FORBIDDEN_DIR_FLAGS = [
  '--dir',
  '--cwd',
  '-C',
  '--working-dir',
  '--add-dir',
  '--allowed-dir',
  '--allow-dir',
];

/** 校验 dsh headless argv 的核心契约（对 buildDshArgs 保持宽松，只约束实机必需参数与提示词完整性） */
function assertDshArgv(
  args: readonly string[],
  expected: { permission: 'read-only' | 'workspace-write'; prompt: string },
): void {
  const profileIdx = args.indexOf('--profile');
  assert.ok(profileIdx >= 0, 'argv 缺少 --profile');
  assert.equal(args[profileIdx + 1], 'headless', 'profile 必须固定为 headless');

  assert.ok(args.includes('--json'), 'argv 缺少 --json');

  const permIdx = args.indexOf('--permission-mode');
  assert.ok(permIdx >= 0, 'argv 缺少 --permission-mode');
  assert.equal(args[permIdx + 1], expected.permission);

  for (const flag of FORBIDDEN_DIR_FLAGS) {
    assert.ok(!args.includes(flag), `dsh 不支持目录参数，argv 不应包含 ${flag}`);
  }

  assert.equal(
    args.filter((arg) => arg === '--').length,
    1,
    'argv 应且仅应包含一个 -- 提示词分隔符',
  );
  const separatorIdx = args.lastIndexOf('--');
  assert.ok(separatorIdx >= 0, 'argv 缺少 -- 提示词分隔符');
  assert.deepEqual(
    args.slice(separatorIdx + 1),
    [expected.prompt],
    'prompt 必须作为完整单个 argv 元素保留在 -- 之后',
  );
}

function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/* ------------------------------ buildDshArgs 参数契约 ------------------------------ */

test('dsh headless 参数：只读模式映射为 read-only，且不追加任何目录参数', () => {
  const prompt = '只读排查项目，禁止写入\n包含 --dir D:/work "带 空格" && echo %PATH% | cat';
  const args = buildDshArgs([], { permissionMode: 'read-only', prompt });

  assertDshArgv(args, { permission: 'read-only', prompt });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'read-only');
});

test('dsh headless 参数：非只读权限模式全部映射为 workspace-write', () => {
  const nonReadOnly: PermissionMode[] = ['workspace-write', 'accept-edits', 'auto'];
  for (const permissionMode of nonReadOnly) {
    const prompt = `执行 ${permissionMode} 任务 --profile headless --dir C:/tmp & echo done`;
    const args = buildDshArgs([], { permissionMode, prompt });

    assertDshArgv(args, { permission: 'workspace-write', prompt });
  }
});

test('mapDshPermissionMode：仅 read-only 保持只读，其余统一 workspace-write', () => {
  assert.equal(mapDshPermissionMode('read-only'), 'read-only');

  const others: PermissionMode[] = ['workspace-write', 'accept-edits', 'auto'];
  for (const mode of others) {
    assert.equal(mapDshPermissionMode(mode), 'workspace-write');
  }
});

test('buildDshArgs：保留 prefixArgs 并兼容 --session-id 续跑参数且 prompt 仍在 -- 之后', () => {
  const prompt = '继续上次任务，完整保留提示词';
  const prefixArgs = ['--expose-internals', 'cli.js'];
  const args = buildDshArgs(prefixArgs, {
    permissionMode: 'workspace-write',
    prompt,
    resumeSessionId: 'dsh-session-77',
  });

  assert.deepEqual(args.slice(0, prefixArgs.length), prefixArgs);
  const sessionIdx = args.indexOf('--session-id');
  assert.ok(sessionIdx >= 0, '传入 resumeSessionId 时应附带 --session-id');
  assert.equal(args[sessionIdx + 1], 'dsh-session-77');
  assert.ok(sessionIdx < args.lastIndexOf('--'), '--session-id 必须位于 -- 提示词分隔符之前');

  assertDshArgv(args.slice(prefixArgs.length), { permission: 'workspace-write', prompt });
});

/* ------------------------------ JSON 事件解析契约 ------------------------------ */

test('parseDshOutputLine：session/status 控制帧更新会话，但不伪装为助手内容', () => {
  const { callbacks, events, sessionIds } = createRecordingCallbacks();
  const state: DshParseState = {};

  parseDshOutputLine(
    JSON.stringify({ type: 'session', sessionId: 'dsh-session-real-1', cwd: 'D:/project/demo' }),
    callbacks,
    state,
  );
  parseDshOutputLine(
    JSON.stringify({ type: 'status', phase: 'thinking', turn: 1 }),
    callbacks,
    state,
  );
  parseDshOutputLine(
    JSON.stringify({ type: 'status', phase: 'tool', turn: 2 }),
    callbacks,
    state,
  );

  assert.deepEqual(sessionIds, ['dsh-session-real-1']);
  assert.equal(events.length, 0, '控制帧不应产生助手消息或错误事件');
  assert.equal(state.sessionId, 'dsh-session-real-1');
});

test('parseDshOutputLine：final 帧只输出 text 正文，不叠加控制帧 JSON 原文', () => {
  const { callbacks, events, sessionIds } = createRecordingCallbacks();
  const state: DshParseState = {};

  parseDshOutputLine(
    JSON.stringify({ type: 'session', sessionId: 'dsh-session-real-1', cwd: 'D:/project/demo' }),
    callbacks,
    state,
  );
  parseDshOutputLine(
    JSON.stringify({
      type: 'final',
      sessionId: 'dsh-session-real-1',
      reason: 'completed',
      text: '最终回答正文',
    }),
    callbacks,
    state,
  );

  assert.deepEqual(sessionIds, ['dsh-session-real-1']);
  assert.equal(events.length, 1, '仅 final 输出助手消息，不叠加控制帧');
  assert.equal(events[0]?.kind, 'assistant_msg');
  assert.equal(events[0]?.text, '最终回答正文');
  assert.doesNotMatch(events[0]?.text ?? '', /"type":"final"/);
  assert.equal(state.lastAssistantText, '最终回答正文');
});

test('parseDshOutputLine：final 帧首次携带 sessionId 时仍能正确上报会话', () => {
  const { callbacks, events, sessionIds } = createRecordingCallbacks();
  const state: DshParseState = {};

  parseDshOutputLine(
    JSON.stringify({
      type: 'final',
      sessionId: 'dsh-session-from-final',
      reason: 'completed',
      text: '完成',
    }),
    callbacks,
    state,
  );

  assert.deepEqual(sessionIds, ['dsh-session-from-final']);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'assistant_msg');
  assert.equal(events[0]?.text, '完成');
});

/* ------------------------------ 模拟子进程：cwd 与整段 argv ------------------------------ */

test(
  'DshAdapter 模拟子进程：cwd 固定使用 request.cwd，argv 保留完整 prompt 且无目录参数',
  { timeout: 15_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-dsh-headless-'));
    const workdir = path.join(root, 'project work dir');
    fs.mkdirSync(workdir, { recursive: true });

    const stubPath = path.join(root, 'dsh-stub.mjs');
    const recordPath = path.join(root, 'stub-record.json');
    // 模拟 dsh 桩：记录真实 cwd 与 argv，并按 dsh headless 真实 JSON 帧格式输出 session/status/final
    const stubSource = [
      "import fs from 'node:fs';",
      "import process from 'node:process';",
      'const recordPath = process.env.PINHAOFAN_DSH_STUB_RECORD;',
      "const sessionId = 'stub-dsh-session-1';",
      'const record = {',
      '  cwd: process.cwd(),',
      '  realCwd: fs.realpathSync.native(process.cwd()),',
      '  argv: process.argv.slice(2),',
      '};',
      'if (recordPath) {',
      "  fs.writeFileSync(recordPath, JSON.stringify(record), 'utf8');",
      '}',
      'const frames = [',
      "  { type: 'session', sessionId, cwd: record.cwd },",
      "  { type: 'status', phase: 'running', turn: 1 },",
      "  { type: 'final', sessionId, reason: 'completed', text: 'stub-final-answer-42' },",
      '];',
      'for (const frame of frames) {',
      '  process.stdout.write(`${JSON.stringify(frame)}\\n`);',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(stubPath, stubSource, 'utf8');

    const previousBin = process.env.PINHAOFAN_DSH_BIN;
    const previousRecord = process.env.PINHAOFAN_DSH_STUB_RECORD;
    try {
      process.env.PINHAOFAN_DSH_BIN = stubPath;
      process.env.PINHAOFAN_DSH_STUB_RECORD = recordPath;

      const prompt =
        '检查只读参数 --dir D:/never\n第二行 带 空格 & | %PATH% 整段保留';
      const request: WorkerRunRequest = {
        pipelineId: 'pipeline-dsh-headless',
        agentId: 'agent-dsh-headless',
        cwd: workdir,
        prompt,
        permissionMode: 'read-only',
        modelConfig: { adapter: 'dsh', model: 'dsh-headless', costTier: 'cheap' },
      };
      const { callbacks, events, sessionIds } = createRecordingCallbacks();
      const adapter = new DshAdapter();

      const result = await adapter.run(request, callbacks).promise;

      assert.equal(result.exitCode, 0);
      assert.ok(fs.existsSync(recordPath), '桩进程应记录 cwd 与 argv');
      const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
        cwd: string;
        realCwd: string;
        argv: string[];
      };

      assert.equal(
        canonicalPath(record.realCwd),
        canonicalPath(fs.realpathSync.native(workdir)),
        '子进程 cwd 必须等于 request.cwd',
      );
      assertDshArgv(record.argv, { permission: 'read-only', prompt });
      assert.deepEqual(
        record.argv,
        buildDshArgs([], request),
        '子进程收到的 argv 应与 buildDshArgs 完全一致',
      );

      assert.deepEqual(sessionIds, ['stub-dsh-session-1']);
      const assistantEvents = events.filter((event) => event.kind === 'assistant_msg');
      assert.equal(assistantEvents.length, 1, 'session/status 控制帧不应伪装为助手消息');
      assert.equal(assistantEvents[0]?.text, 'stub-final-answer-42');
      assert.equal(result.sessionId, 'stub-dsh-session-1');
    } finally {
      if (previousBin === undefined) delete process.env.PINHAOFAN_DSH_BIN;
      else process.env.PINHAOFAN_DSH_BIN = previousBin;
      if (previousRecord === undefined) delete process.env.PINHAOFAN_DSH_STUB_RECORD;
      else process.env.PINHAOFAN_DSH_STUB_RECORD = previousRecord;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

/* ------------------------------ v2.4.1 回归：Windows 裸 dsh.cmd 解析 ------------------------------ */

test(
  'v2.4.1 回归：Windows PATH 中的 dsh.cmd 可被 resolveDshBin / resolveDshLaunch 解析为 DeepSeek Harness.exe 直连启动',
  { skip: process.platform !== 'win32' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-dsh-cmd-'));
    const originalPath = process.env.PATH;
    const originalNewBin = process.env.AGENT_SIDECAR_DSH_BIN;
    const originalLegacyBin = process.env.PINHAOFAN_DSH_BIN;
    try {
      // 模拟真实安装布局：<root>/DeepSeek Harness.exe + <root>/resources/runtime/cli/bin/dsh.cmd
      const exePath = path.join(root, 'DeepSeek Harness.exe');
      fs.writeFileSync(exePath, '');
      const resourcesDir = path.join(root, 'resources');
      fs.mkdirSync(resourcesDir, { recursive: true });
      // 模拟 Electron asar 归档（普通 Node 无法直接 stat asar 内文件，由 asar 兼容判定识别）
      fs.writeFileSync(path.join(resourcesDir, 'app.asar'), '');
      const binDir = path.join(resourcesDir, 'runtime', 'cli', 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const cmdPath = path.join(binDir, 'dsh.cmd');
      fs.writeFileSync(
        cmdPath,
        [
          '@echo off',
          'setlocal',
          'set ELECTRON_RUN_AS_NODE=1',
          '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
        ].join('\r\n'),
        'utf8',
      );

      delete process.env.AGENT_SIDECAR_DSH_BIN;
      delete process.env.PINHAOFAN_DSH_BIN;
      process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;

      const expectedCliJs = path.win32.resolve(
        binDir,
        '..',
        '..',
        '..',
        'app.asar',
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'dsh-desktop-host',
        'lib',
        'cli.js',
      );

      const resolved = resolveDshBin();
      assert.equal(
        canonicalPath(resolved.bin),
        canonicalPath(cmdPath),
        'resolveDshBin 应返回 PATH 中的完整 dsh.cmd 路径，而不是裸名 dsh.cmd',
      );

      const assertLaunch = (
        launch: ReturnType<typeof resolveDshLaunch>,
        label: string,
      ): void => {
        assert.equal(
          canonicalPath(launch.bin),
          canonicalPath(exePath),
          `${label} 应解析到 DeepSeek Harness.exe`,
        );
        assert.ok(
          launch.prefixArgs.includes('--expose-internals'),
          `${label} 应带 --expose-internals`,
        );
        assert.ok(
          launch.prefixArgs.some(
            (arg) =>
              /cli\.js$/i.test(arg) && canonicalPath(arg) === canonicalPath(expectedCliJs),
          ),
          `${label} 应指向 app.asar 内的 cli.js`,
        );
        assert.equal(
          launch.env?.ELECTRON_RUN_AS_NODE,
          '1',
          `${label} 必须注入 ELECTRON_RUN_AS_NODE=1`,
        );
      };

      assertLaunch(resolveDshLaunch(resolved.bin), 'resolveDshLaunch(resolveDshBin().bin)');
      assertLaunch(resolveDshLaunch('dsh.cmd'), "resolveDshLaunch('dsh.cmd')");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalNewBin === undefined) delete process.env.AGENT_SIDECAR_DSH_BIN;
      else process.env.AGENT_SIDECAR_DSH_BIN = originalNewBin;
      if (originalLegacyBin === undefined) delete process.env.PINHAOFAN_DSH_BIN;
      else process.env.PINHAOFAN_DSH_BIN = originalLegacyBin;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
