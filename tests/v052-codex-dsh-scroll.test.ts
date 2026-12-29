import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DshAdapter } from '../src/adapters/dsh.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import {
  ReasonixAdapter,
  appendReasonixCopyFlag,
} from '../src/adapters/reasonix.js';
import type { WorkerRunCallbacks } from '../src/adapters/registry.js';
import { DEFAULT_PROFILES, DEFAULT_ROLES } from '../src/core/defaults.js';
import { resolveRoleForPhase } from '../src/core/routing.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import { JsonlRunStore } from '../src/core/store.js';
import { APP_VERSION } from '../src/shared/version.js';
import type { PermissionMode } from '../src/shared/types.js';

interface CapturedEvent {
  kind: string;
  title?: string;
  text?: string;
  toolName?: string;
}

function makeCallbacks(): WorkerRunCallbacks & { events: CapturedEvent[] } {
  const events: CapturedEvent[] = [];
  return {
    events,
    onEvent: (event) => {
      events.push({
        kind: event.kind,
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.text !== undefined ? { text: event.text } : {}),
        ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      });
    },
    onSessionId: () => {},
    onMetrics: () => {},
  };
}

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

/* ------------------ 测试 1：DshAdapter 真实 headless 参数 ------------------ */

test('1. DshAdapter 参数不含 --dir，含 --json/--permission-mode/--approval-policy，续跑带 --session-id', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v052-dsh-'));
  const prevBin = process.env.PINHAOFAN_DSH_BIN;
  try {
    const argsFile = path.join(tmpDir, 'dsh-args.json');
    const mockScript = path.join(tmpDir, 'mock-dsh.mjs');
    fs.writeFileSync(
      mockScript,
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ kind: 'init', session_id: 'dsh-sess-1' }) + '\\n');
process.stdout.write(JSON.stringify({ kind: 'result', result: 'dsh ok', session_id: 'dsh-sess-1' }) + '\\n');
`,
      'utf8',
    );
    process.env.PINHAOFAN_DSH_BIN = mockScript;

    const adapter = new DshAdapter();
    assert.equal(adapter.capabilities.resume, true, 'dsh 应支持 --session-id 续跑');
    assert.equal(adapter.capabilities.review, true, 'dsh 只读模式下应支持审核');

    const runOnce = async (patch: {
      prompt: string;
      permissionMode: PermissionMode;
      resumeSessionId?: string;
    }): Promise<string[]> => {
      const handle = adapter.run(
        {
          pipelineId: 'p-dsh',
          agentId: 'a-dsh',
          cwd: tmpDir,
          prompt: patch.prompt,
          permissionMode: patch.permissionMode,
          modelConfig: { adapter: 'dsh', model: 'deepseek-chat', costTier: 'cheap' },
          ...(patch.resumeSessionId ? { resumeSessionId: patch.resumeSessionId } : {}),
        },
        makeCallbacks(),
      );
      const result = await handle.promise;
      assert.equal(result.exitCode, 0, `mock dsh 应成功退出: ${result.error ?? ''}`);
      return JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[];
    };

    const args = await runOnce({ prompt: '修复登录', permissionMode: 'accept-edits' });
    assert.ok(!args.includes('--dir'), `不应再传 --dir，实际参数: ${args.join(' ')}`);
    assert.equal(args[args.indexOf('--profile') + 1], 'headless');
    assert.ok(args.includes('--json'), '应启用 --json');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'workspace-write');
    assert.equal(args[args.indexOf('--approval-policy') + 1], 'never');
    assert.equal(args[args.length - 2], '--');
    assert.equal(args[args.length - 1], '修复登录');
    assert.ok(!args.includes('--session-id'), '首次运行不应传 --session-id');

    const roArgs = await runOnce({ prompt: '只读审查', permissionMode: 'read-only' });
    assert.equal(roArgs[roArgs.indexOf('--permission-mode') + 1], 'read-only');

    const autoArgs = await runOnce({ prompt: '自动模式', permissionMode: 'auto' });
    assert.equal(autoArgs[autoArgs.indexOf('--permission-mode') + 1], 'workspace-write');

    const resumeArgs = await runOnce({
      prompt: '继续修复',
      permissionMode: 'workspace-write',
      resumeSessionId: 'dsh-sess-9',
    });
    assert.equal(resumeArgs[resumeArgs.indexOf('--session-id') + 1], 'dsh-sess-9');
  } finally {
    restoreEnv('PINHAOFAN_DSH_BIN', prevBin);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：CodexAdapter 非交互审批与 CODEX_HOME ------------------ */

test('2. CodexAdapter 默认追加 -c approval_policy="never" 并透传 CODEX_HOME', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v052-codex-'));
  const prevJs = process.env.PINHAOFAN_CODEX_JS;
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    const argsFile = path.join(tmpDir, 'codex-args.json');
    const envFile = path.join(tmpDir, 'codex-env.json');
    const mockScript = path.join(tmpDir, 'mock-codex.mjs');
    fs.writeFileSync(
      mockScript,
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME ?? null }));
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex ok' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
`,
      'utf8',
    );
    const sandboxHome = path.join(tmpDir, 'codex-home');
    process.env.PINHAOFAN_CODEX_JS = mockScript;
    process.env.CODEX_HOME = sandboxHome;

    const adapter = new CodexAdapter();
    const handle = adapter.run(
      {
        pipelineId: 'p-codex',
        agentId: 'a-codex',
        cwd: tmpDir,
        prompt: '审查 diff',
        permissionMode: 'read-only',
        modelConfig: {
          adapter: 'codex',
          model: 'default',
          reasoningEffort: 'high',
          costTier: 'strong',
          extra: { useReviewSubcommand: true },
        },
      },
      makeCallbacks(),
    );
    const result = await handle.promise;
    assert.equal(result.exitCode, 0, `mock codex 应成功退出: ${result.error ?? ''}`);

    const args = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[];
    assert.equal(args[0], 'exec');
    assert.ok(args.includes('--json'));
    const hasNeverPolicy = args.some(
      (arg, idx) => arg === '-c' && args[idx + 1] === 'approval_policy="never"',
    );
    assert.ok(
      hasNeverPolicy,
      `exec 应默认追加 -c approval_policy="never"，实际参数: ${args.join(' ')}`,
    );
    assert.equal(args[args.indexOf('-s') + 1], 'read-only');
    assert.ok(args.includes('review'), '应保留 review 子命令');

    const env = JSON.parse(fs.readFileSync(envFile, 'utf8')) as {
      CODEX_HOME: string | null;
    };
    assert.equal(env.CODEX_HOME, sandboxHome, '子进程应继承 CODEX_HOME 登录态');
  } finally {
    restoreEnv('PINHAOFAN_CODEX_JS', prevJs);
    restoreEnv('CODEX_HOME', prevCodexHome);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 3：Codex 宿主防套娃路由 ------------------ */

test("3. resolveRoleForPhase 在 hostKind='codex' 下避免套娃调 Codex，连败升级交回 primary-host", () => {
  const ratio10 = DEFAULT_PROFILES.find((p) => p.id === 'ratio-10')!;
  const ratio20 = DEFAULT_PROFILES.find((p) => p.id === 'ratio-20')!;
  const ratio60 = DEFAULT_PROFILES.find((p) => p.id === 'ratio-60')!;

  // 非 Codex 宿主：保持原参数解析
  const nativeReview = resolveRoleForPhase({
    profile: ratio20,
    roles: DEFAULT_ROLES,
    phase: 'review',
  });
  assert.equal(nativeReview.role.id, 'reviewer-codex');

  // Codex 宿主 review 阶段：原 reviewer-codex 自动改派 reviewer-deepseek
  const codexReview = resolveRoleForPhase({
    profile: ratio20,
    roles: DEFAULT_ROLES,
    phase: 'review',
    hostKind: 'codex',
  });
  assert.equal(codexReview.role.id, 'reviewer-deepseek');
  assert.notEqual(codexReview.role.modelConfig.adapter, 'codex');
  assert.equal(codexReview.escalated, false);

  // Codex 宿主 implement 阶段：ratio-60 原 executor-codex 自动改派 executor-deepseek
  const codexImpl = resolveRoleForPhase({
    profile: ratio60,
    roles: DEFAULT_ROLES,
    phase: 'implement',
    hostKind: 'codex',
  });
  assert.equal(codexImpl.role.id, 'executor-deepseek');
  assert.notEqual(codexImpl.role.modelConfig.adapter, 'codex');

  // Codex 宿主连败升级 executor-codex -> 交回 primary-host
  const escalated = resolveRoleForPhase({
    profile: ratio10,
    roles: DEFAULT_ROLES,
    phase: 'repair',
    consecutiveFailures: 2,
    hostKind: 'codex',
  });
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.escalateToPrimaryHost, true);
  assert.equal(escalated.role.id, 'manager-host');

  // 非 Codex 宿主连败升级行为不变
  const escalatedNative = resolveRoleForPhase({
    profile: ratio10,
    roles: DEFAULT_ROLES,
    phase: 'repair',
    consecutiveFailures: 2,
  });
  assert.equal(escalatedNative.role.id, 'executor-codex');
  assert.equal(escalatedNative.escalateToPrimaryHost, false);

  // 显式 overrideRoleId 仍尊重显式指定
  const explicit = resolveRoleForPhase({
    profile: ratio20,
    roles: DEFAULT_ROLES,
    phase: 'review',
    overrideRoleId: 'executor-codex',
    hostKind: 'codex',
  });
  assert.equal(explicit.role.id, 'executor-codex');

  // 找不到 executor-deepseek 时回退 executor-dsh
  const withoutDeepseek = DEFAULT_ROLES.filter((r) => r.id !== 'executor-deepseek');
  const fallbackDsh = resolveRoleForPhase({
    profile: ratio60,
    roles: withoutDeepseek,
    phase: 'implement',
    hostKind: 'codex',
  });
  assert.equal(fallbackDsh.role.id, 'executor-dsh');
});

/* ------------------ 测试 4：版本号唯一真源 ------------------ */

test('4. APP_VERSION 与 package.json、plugin/plugin.json、orchestrator 默认版本完全一致', () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const plugin = JSON.parse(
    fs.readFileSync(new URL('../plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { version: string };

  assert.ok(APP_VERSION.trim().length > 0, 'APP_VERSION 不应为空');
  assert.equal(pkg.version, APP_VERSION, 'package.json 版本应与 APP_VERSION 一致');
  assert.equal(plugin.version, APP_VERSION, 'plugin/plugin.json 版本应与 APP_VERSION 一致');

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v052-version-'));
  try {
    const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
    assert.equal(orch.version, APP_VERSION, 'orchestrator 默认版本应为 APP_VERSION');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：Reasonix --resume 锁冲突重试 + --copy ------------------ */

test('5. ReasonixAdapter 在 --resume 命中锁冲突时自动重试（最多 2 次）并携带 --copy', async () => {
  // 纯函数幂等性
  const sample = ['run', '--dir', '/tmp/p', '--resume', 'sess-1', '继续'];
  assert.equal(appendReasonixCopyFlag(sample), true);
  assert.deepEqual(sample, [
    'run',
    '--dir',
    '/tmp/p',
    '--resume',
    'sess-1',
    '--copy',
    '继续',
  ]);
  assert.equal(appendReasonixCopyFlag(sample), false, '幂等：不重复追加 --copy');
  const noResume = ['run', '--dir', '/tmp/p', '继续'];
  assert.equal(appendReasonixCopyFlag(noResume), false);
  assert.deepEqual(noResume, ['run', '--dir', '/tmp/p', '继续']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-v052-reasonix-'));
  const prevJs = process.env.PINHAOFAN_REASONIX_JS;
  try {
    const argsLog = path.join(tmpDir, 'reasonix-args.jsonl');
    const countFile = path.join(tmpDir, 'reasonix-count.txt');
    const mockScript = path.join(tmpDir, 'mock-reasonix.mjs');
    fs.writeFileSync(
      mockScript,
      `import fs from 'node:fs';
const argsLog = ${JSON.stringify(argsLog)};
const countFile = ${JSON.stringify(countFile)};
fs.appendFileSync(argsLog, JSON.stringify(process.argv.slice(2)) + '\\n');
let n = 0;
try { n = Number(fs.readFileSync(countFile, 'utf8')) || 0; } catch {}
fs.writeFileSync(countFile, String(n + 1));
if (n < 2) {
  process.stderr.write('Error: this session is in use by another Reasonix window or process. rerun with --copy to continue in a duplicated session\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ kind: 'init', session_id: 'sess-orig' }) + '\\n');
process.stdout.write(JSON.stringify({ kind: 'result', result: 'copy 重试成功', session_id: 'sess-orig' }) + '\\n');
process.exit(0);
`,
      'utf8',
    );
    process.env.PINHAOFAN_REASONIX_JS = mockScript;

    const adapter = new ReasonixAdapter({
      staggerMs: 10,
      retryDelayMs: 20,
      maxLockRetries: 2,
    });
    const handle = adapter.run(
      {
        pipelineId: 'p-rs',
        agentId: 'a-rs',
        cwd: tmpDir,
        prompt: '继续改完',
        permissionMode: 'accept-edits',
        modelConfig: { adapter: 'reasonix', model: 'deepseek-flash', costTier: 'cheap' },
        resumeSessionId: 'sess-orig',
      },
      makeCallbacks(),
    );
    const result = await handle.promise;
    assert.equal(result.exitCode, 0, `锁冲突重试 2 次后应成功: ${result.error ?? ''}`);
    assert.equal(result.summary, 'copy 重试成功');

    const attempts = fs
      .readFileSync(argsLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(attempts.length, 3, '应共启动 3 次（首次 + 2 次重试）');
    const resume0 = attempts[0].indexOf('--resume');
    assert.equal(attempts[0][resume0 + 1], 'sess-orig');
    assert.ok(!attempts[0].includes('--copy'), '首次尝试不应携带 --copy');

    for (const attempt of attempts.slice(1)) {
      const resumeIdx = attempt.indexOf('--resume');
      assert.equal(attempt[resumeIdx + 1], 'sess-orig');
      assert.equal(attempt[resumeIdx + 2], '--copy', '--copy 应紧跟 --resume <sid>');
      assert.equal(attempt.filter((arg) => arg === '--copy').length, 1);
      assert.equal(attempt[attempt.length - 1], '继续改完');
    }
  } finally {
    restoreEnv('PINHAOFAN_REASONIX_JS', prevJs);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
