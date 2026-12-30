import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import type { GateCheckResult, GitFileChange } from '../shared/types.js';

/** v2.2.0：门禁分层纯函数同时从 gates 模块再导出一份，便于前后端按域引用 */
export { GATE_KINDS, inferGateKind, type GateKind } from '../shared/types.js';

/** 0-Token 确定性门禁接口（开闭原则：编译、单测、Lint、自定义脚本皆可实现） */
export interface GateRunner {
  run(params: {
    name: string;
    command: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<GateCheckResult>;
}

export class ShellGateRunner implements GateRunner {
  async run(params: {
    name: string;
    command: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<GateCheckResult> {
    const start = Date.now();
    const timeoutMs = params.timeoutMs ?? 10 * 60_000;
    const isWin = process.platform === 'win32';
    const bin = isWin ? 'cmd.exe' : 'sh';
    const args = isWin ? ['/d', '/s', '/c', params.command] : ['-c', params.command];

    return new Promise<GateCheckResult>((resolve) => {
      const child = spawn(bin, args, {
        cwd: params.cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      const append = (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (output.length > 24_000) {
          output = output.slice(output.length - 16_000);
        }
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeoutMs);

      child.on('close', (code) => {
        clearTimeout(timer);
        const exitCode = timedOut ? 124 : (code ?? 1);
        resolve({
          id: `gate-${crypto.randomUUID().slice(0, 8)}`,
          name: params.name,
          command: params.command,
          passed: exitCode === 0,
          exitCode,
          durationMs: Date.now() - start,
          outputTail: output.slice(-4000),
          ts: new Date().toISOString(),
        });
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          id: `gate-${crypto.randomUUID().slice(0, 8)}`,
          name: params.name,
          command: params.command,
          passed: false,
          exitCode: 1,
          durationMs: Date.now() - start,
          outputTail: String(err),
          ts: new Date().toISOString(),
        });
      });
    });
  }
}

/** 轻量读取工作区 git 改动文件清单（0-Token） */
export async function getGitFileChanges(cwd: string): Promise<GitFileChange[]> {
  return new Promise((resolve) => {
    const child = spawn('git', ['status', '--porcelain=v1'], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve([]);
    }, 3000);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve([]);
        return;
      }
      const list: GitFileChange[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        if (rawLine.length < 4) continue;
        const status = rawLine.slice(0, 2).trim() || 'M';
        let rel = rawLine.slice(3).trim();
        if (rel.includes(' -> ')) {
          rel = rel.split(' -> ').pop()!.trim();
        }
        rel = rel.replace(/^"|"$/g, '');
        list.push({
          status,
          path: rel,
          absolutePath: path.resolve(cwd, rel),
        });
      }
      resolve(list.slice(0, 200));
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve([]);
    });
  });
}
