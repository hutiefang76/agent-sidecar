import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSidecarEnv } from './env.js';

/**
 * 数据目录解析（v2.0.0 老数据目录无损平滑兼容）：
 * 1) 显式传入 dataDir / --data-dir 最优先；若显式目录以 plugin_data/agent-sidecar 结尾且尚无历史数据，
 *    而同级的旧品牌目录 plugin_data/agent-pinhaofan 有历史数据，则自动平滑回退到旧目录（Antigravity 老用户 0 丢失）；
 * 2) 环境变量 AGENT_SIDECAR_DATA_DIR（旧 PINHAOFAN_DATA_DIR 兜底）；
 * 3) 新默认目录 ~/.gemini/antigravity/plugin_data/agent-sidecar 已存在且有数据则使用；
 * 4) 否则若旧目录（plugin_data/agent-pinhaofan 或 ~/.agent-pinhaofan）存在历史数据则自动沿用；
 * 5) 都不存在则新建 agent-sidecar 目录。
 */

/** 新品牌默认数据目录 */
export function defaultSidecarDataDir(): string {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'agent-sidecar',
  );
}

/** 旧品牌历史数据目录候选（按优先级排列，只读沿用，绝不删除） */
export function legacySidecarDataDirs(): string[] {
  return [
    path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-pinhaofan',
    ),
    path.join(os.homedir(), '.agent-pinhaofan'),
  ];
}

/** 判断目录是否存在且包含可用历史数据（runs / config.json / 任意条目） */
export function dataDirHasHistory(dir: string): boolean {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    const runsDir = path.join(dir, 'runs');
    try {
      if (
        fs.statSync(runsDir).isDirectory() &&
        fs.readdirSync(runsDir).length > 0
      ) {
        return true;
      }
    } catch {
      // runs 目录不存在时继续检查其他数据
    }
    if (fs.existsSync(path.join(dir, 'config.json'))) return true;
    // 空目录或仅含空 runs 目录不视为历史数据，避免空壳新目录压过已有历史的旧目录
    return fs.readdirSync(dir).some((name) => name !== 'runs');
  } catch {
    return false;
  }
}

/** 显式路径末尾多余分隔符归一化（保留盘符根如 C:\） */
function stripTrailingSeparators(dir: string): string {
  let normalized = dir.trim();
  while (
    normalized.length > 1 &&
    (normalized.endsWith('/') || normalized.endsWith('\\')) &&
    !/^[A-Za-z]:[\\/]$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Antigravity 主路径显式传参 `--data-dir=${PLUGIN_DATA}`：
 * 当显式目录以 `plugin_data/agent-sidecar`（或 `plugin_data\agent-sidecar`）结尾时，
 * 若新目录尚无历史数据而同级的旧品牌目录 `plugin_data/agent-pinhaofan` 有历史数据，
 * 自动平滑回退到旧目录，确保老用户升级后 0 数据丢失。
 */
function resolveExplicitLegacySibling(explicit: string): string {
  const normalized = stripTrailingSeparators(explicit);
  const segments = normalized.split(/[\\/]+/);
  const baseName = (segments[segments.length - 1] ?? '').toLowerCase();
  const parentName = (segments[segments.length - 2] ?? '').toLowerCase();
  if (baseName !== 'agent-sidecar' || parentName !== 'plugin_data') {
    return explicit;
  }
  if (dataDirHasHistory(normalized)) return explicit;
  const legacySibling = path.join(path.dirname(normalized), 'agent-pinhaofan');
  if (dataDirHasHistory(legacySibling)) return legacySibling;
  return explicit;
}

/** 解析默认数据目录（保持老用户历史流水线 0 丢失） */
export function resolveSidecarDataDir(explicit?: string): string {
  const fromExplicit = typeof explicit === 'string' ? explicit.trim() : '';
  if (fromExplicit) return resolveExplicitLegacySibling(fromExplicit);
  const fromEnv = readSidecarEnv('DATA_DIR');
  if (fromEnv) return fromEnv;
  const next = defaultSidecarDataDir();
  if (dataDirHasHistory(next)) return next;
  for (const legacy of legacySidecarDataDirs()) {
    if (dataDirHasHistory(legacy)) return legacy;
  }
  return next;
}

/** 旧数据合并默认目录：优先存在的旧品牌目录（含历史数据），否则回退 ~/.agent-pinhaofan */
export function resolveLegacyMergeDir(): string {
  for (const legacy of legacySidecarDataDirs()) {
    if (dataDirHasHistory(legacy)) return legacy;
  }
  return path.join(os.homedir(), '.agent-pinhaofan');
}
