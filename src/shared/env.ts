/**
 * 环境变量前缀兼容工具（v2.0.0 品牌升级）：
 * 统一优先读取新前缀 AGENT_SIDECAR_*，缺失时兜底兼容旧前缀 PINHAOFAN_*，
 * 保证老用户既有环境变量配置升级后继续生效。
 */
export const ENV_PREFIX = 'AGENT_SIDECAR_';
export const LEGACY_ENV_PREFIX = 'PINHAOFAN_';

/** 读取单个环境变量后缀：新前缀优先，旧前缀兜底，空字符串视为未设置 */
export function readSidecarEnv(
  suffix: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const key = String(suffix ?? '').trim().toUpperCase();
  if (!key) return undefined;
  const next = env[`${ENV_PREFIX}${key}`]?.trim();
  if (next) return next;
  const legacy = env[`${LEGACY_ENV_PREFIX}${key}`]?.trim();
  return legacy || undefined;
}

/** 读取多个候选后缀（新/旧前缀按 suffix 顺序依次尝试，用于 PORT / HTTP_PORT 等别名） */
export function readSidecarEnvAny(
  suffixes: string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const suffix of suffixes) {
    const value = readSidecarEnv(suffix, env);
    if (value) return value;
  }
  return undefined;
}
