#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { OrchestratorService } from '../core/orchestrator.js';
import { APP_VERSION } from '../shared/version.js';
import { readSidecarEnv, readSidecarEnvAny } from '../shared/env.js';
import { resolveSidecarDataDir } from '../shared/paths.js';
import { JsonlRunStore } from '../core/store.js';
import {
  DEFAULT_WEB_PORT,
  probeExistingPinhaofanHealth,
  startHttpBridge,
} from '../hosts/http-server.js';
import type { HttpBridgeHandle } from '../hosts/http-server.js';
import { createPinhaofanMcpServer } from '../hosts/mcp-server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArg(flag: string): string | undefined {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return undefined;
}

function loadUiHtml(): string {
  const candidates = [
    readSidecarEnv('UI_HTML'),
    path.resolve(__dirname, 'index.html'),
    path.resolve(__dirname, '../dist/index.html'),
    path.resolve(__dirname, '../assets/ui.html'),
  ].filter((p): p is string => Boolean(p));

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, 'utf8');
    }
  }
  return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h3>AgentSidecar UI 未构建</h3><p>请先运行 <code>npm run build</code>。</p></body></html>`;
}

async function main(): Promise<void> {
  // v2.0.0：--data-dir 优先；其次 AGENT_SIDECAR_DATA_DIR / PINHAOFAN_DATA_DIR；
  // 否则优先新默认目录，新目录无历史数据时自动沿用旧品牌数据目录（老用户流水线 0 丢失）。
  const dataDir = resolveSidecarDataDir(
    parseArg('--data-dir') ?? parseArg('--data_dir'),
  );
  const defaultHostKind =
    parseArg('--host-kind') ??
    parseArg('--host_kind') ??
    readSidecarEnv('HOST_KIND') ??
    'antigravity';
  const httpOnly = process.argv.includes('--http-only');
  const explicitPortRaw = parseArg('--port');
  const envPortRaw = readSidecarEnvAny(['HTTP_PORT', 'PORT']);
  // 未显式传 --port 且未设 AGENT_SIDECAR_HTTP_PORT / AGENT_SIDECAR_PORT（旧前缀兼容）时默认固定端口 3777（单例复用）；
  // 显式 --port=0（或 AGENT_SIDECAR_HTTP_PORT=0）仍绑定随机端口，供隔离测试使用。
  const httpPort =
    explicitPortRaw !== undefined && explicitPortRaw !== ''
      ? Number(explicitPortRaw)
      : envPortRaw !== undefined && envPortRaw !== ''
        ? Number(envPortRaw)
        : DEFAULT_WEB_PORT;
  const reuseExisting = httpPort > 0;

  const store = new JsonlRunStore(dataDir);
  // 共享 dataDir 且固定端口已有同 dataDir 的单例在运行时，本进程只是次级入口：
  // 必须跳过启动期孤儿回收，避免把主实例正在运行的子 Agent / 内部老大状态误重置。
  let skipOrphanReconcile = false;
  if (reuseExisting && httpPort > 0) {
    try {
      const existing = await probeExistingPinhaofanHealth(httpPort, store.dataDir);
      if (existing?.sameDataDir === true) {
        skipOrphanReconcile = true;
      }
    } catch {
      // 探测失败按独立实例处理
    }
  }
  const orchestrator = new OrchestratorService({
    store,
    version: APP_VERSION,
    defaultHostKind,
    ...(skipOrphanReconcile ? { skipOrphanReconcile: true } : {}),
  });

  // 优雅退出：收到中断/终止信号时暂停在途子 Agent 并落盘，再安全退出
  const handleShutdownSignal = (signal: string): void => {
    try {
      orchestrator.shutdownGracefully();
    } catch (err) {
      process.stderr.write(`[agent-sidecar] 优雅退出处理异常: ${String(err)}\n`);
    }
    process.stderr.write(
      `[agent-sidecar] 收到 ${signal}，已暂停在途子 Agent 并退出\n`,
    );
    process.exit(0);
  };
  process.once('SIGINT', () => handleShutdownSignal('SIGINT'));
  process.once('SIGTERM', () => handleShutdownSignal('SIGTERM'));

  // 启动本地轻量 HTTP/SSE 镜像（若沙箱禁绑端口则静默退化，不影响 MCP stdio）
  // v2.1.0：保留 HTTP 桥句柄供 MCP workbench_open 查询在线 SSE 看板客户端数（Codex 智能自动拉起防重）
  let httpBridgeHandle: HttpBridgeHandle | undefined;
  try {
    const httpHandle = await startHttpBridge(orchestrator, loadUiHtml, httpPort, {
      reuseExisting,
    });
    httpBridgeHandle = httpHandle;
    if (httpOnly) {
      if (httpHandle.reused) {
        process.stderr.write(
          `[agent-sidecar] 已复用运行中的固定 Web 工作台: ${httpHandle.url}\n`,
        );
      } else {
        process.stderr.write(`[agent-sidecar] Web 控制台已启动: ${httpHandle.url}\n`);
      }
      return;
    }
  } catch (err) {
    if (httpOnly) {
      process.stderr.write(`[agent-sidecar] HTTP 启动失败: ${String(err)}\n`);
      process.exit(1);
    }
  }

  const mcpServer = createPinhaofanMcpServer(
    orchestrator,
    loadUiHtml,
    httpBridgeHandle,
  );
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[agent-sidecar] 致命错误: ${String(err)}\n`);
  process.exit(1);
});
