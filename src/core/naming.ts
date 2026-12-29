/**
 * v1.1.0 拟人化命名与执行引擎名归一（0-Token 纯函数，无副作用）：
 * - 每个子 Agent / 内部主 Agent 都有稳定中文角色前缀 + 英文拟人名（如 项目经理-Max、程序员-Alex）；
 * - 同一重试/续跑链复用 rootDisplayName，保持同一个拟人名；
 * - harness 展示名与实际模型名分离：harness 是引擎显示名，actualModel 保留真实模型原名。
 */

/** 角色命名池键名 */
export type RoleNamePoolKey =
  | 'boss'
  | 'planner'
  | 'tester'
  | 'reviewer'
  | 'executor'
  | 'assistant';

export interface RoleNamePool {
  /** 中文角色前缀（拟人化的「岗位」） */
  prefix: string;
  /** 可选英文名池（顺序即优先分配顺序） */
  names: readonly string[];
}

/** 各角色拟人名池（导出便于前端/单测复用） */
export const ROLE_NAME_POOLS: Record<RoleNamePoolKey, RoleNamePool> = {
  boss: {
    prefix: '项目经理',
    names: ['Max', 'Claire', 'Grace', 'Henry', 'Iris', 'Jack'],
  },
  planner: {
    prefix: '架构师',
    names: ['Leo', 'Mia', 'Noah', 'Eva', 'Lucas', 'Ruby'],
  },
  tester: {
    prefix: '测试员',
    names: ['Sam', 'Chloe', 'Eli', 'Aria', 'Finn', 'Jade'],
  },
  reviewer: {
    prefix: '审核员',
    names: ['Luna', 'Owen', 'Tess', 'Hugo', 'Vera', 'Theo'],
  },
  executor: {
    prefix: '程序员',
    names: ['Alex', 'Evan', 'Zoe', 'Ryan', 'Liam', 'Nora', 'Cole', 'Maya'],
  },
  assistant: {
    prefix: '助手',
    names: ['Ada', 'Ben', 'Kai', 'Joy', 'Jay', 'Ivy'],
  },
};

export interface AssignAgentDisplayNameOptions {
  roleId?: string;
  roleLabel?: string;
  archetype?: string;
  phase?: string;
  isInternalBoss?: boolean;
  existingNames: Iterable<string>;
  /** 同任务链根节点的拟人名：非空时直接复用（重试/续跑保持同一个拟人名） */
  rootDisplayName?: string;
  /** 可选确定性种子（缺省回退 roleId / roleLabel） */
  seed?: string;
}

const BOSS_ROLE_HINT_RE = /boss|manager|项目经理|协调/i;

function normalizeRoleText(roleId?: string, roleLabel?: string): string {
  return [roleId ?? '', roleLabel ?? ''].join(' ').trim();
}

/** 按角色语义挑选命名池（内部主 Agent 优先） */
export function pickRoleNamePool(opts: {
  roleId?: string;
  roleLabel?: string;
  archetype?: string;
  phase?: string;
  isInternalBoss?: boolean;
}): RoleNamePool {
  const roleText = normalizeRoleText(opts.roleId, opts.roleLabel);
  if (opts.isInternalBoss || BOSS_ROLE_HINT_RE.test(roleText)) {
    return ROLE_NAME_POOLS.boss;
  }
  if (opts.archetype === 'planner' || opts.phase === 'plan') {
    return ROLE_NAME_POOLS.planner;
  }
  if (opts.archetype === 'tester' || opts.phase === 'test') {
    return ROLE_NAME_POOLS.tester;
  }
  if (opts.archetype === 'reviewer' || opts.phase === 'review') {
    return ROLE_NAME_POOLS.reviewer;
  }
  if (
    opts.archetype === 'executor' ||
    opts.phase === 'implement' ||
    opts.phase === 'repair'
  ) {
    return ROLE_NAME_POOLS.executor;
  }
  return ROLE_NAME_POOLS.assistant;
}

function toExistingNameSet(existingNames: Iterable<string> | undefined): Set<string> {
  const set = new Set<string>();
  if (!existingNames) return set;
  try {
    for (const raw of existingNames) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (trimmed) set.add(trimmed);
    }
  } catch {
    // 不可迭代时按空集处理
  }
  return set;
}

function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/** 池耗尽后的确定性数字后缀：优先 程序员-Alex2 / 程序员-Alex3 …，逐个名字顺延 */
function pickFallbackName(pool: RoleNamePool, existing: Set<string>, startIndex: number): string {
  const ordered: string[] = [];
  for (const name of pool.names) ordered.push(name);
  for (let i = 0; i < ordered.length; i += 1) {
    const baseName = ordered[(startIndex + i) % ordered.length];
    for (let suffix = 2; suffix < 10000; suffix += 1) {
      const candidate = `${pool.prefix}-${baseName}${suffix}`;
      if (!existing.has(candidate)) return candidate;
    }
  }
  return `${pool.prefix}-${ordered[startIndex % ordered.length]}${Date.now()}`;
}

/**
 * 为子 Agent 分配拟人化显示名：
 * - 传入 rootDisplayName 非空时直接复用；
 * - 否则从对应角色名字池选取未使用名字，池耗尽则追加递增数字后缀。
 */
export function assignAgentDisplayName(
  opts: AssignAgentDisplayNameOptions,
): string {
  const rootName = typeof opts.rootDisplayName === 'string' ? opts.rootDisplayName.trim() : '';
  if (rootName) return rootName;
  const existing = toExistingNameSet(opts.existingNames);
  const pool = pickRoleNamePool(opts);
  for (const name of pool.names) {
    const candidate = `${pool.prefix}-${name}`;
    if (!existing.has(candidate)) return candidate;
  }
  return pickFallbackName(pool, existing, 0);
}

export interface DisplayNameAgentLike {
  id?: string;
  roleId?: string;
  roleLabel?: string;
  archetype?: string;
  phase?: string;
  isInternalBoss?: boolean;
  displayName?: string;
}

/**
 * 历史老数据缺少 displayName 时的确定性兜底命名：
 * 以 agent.id / roleId 作为确定性种子挑选名字池起点，跳过 existingNames 已占用名字。
 */
export function fallbackDisplayNameForAgent(
  agent: DisplayNameAgentLike,
  existingNames: Iterable<string> = [],
): string {
  const direct =
    typeof agent?.displayName === 'string' ? agent.displayName.trim() : '';
  if (direct) return direct;
  const existing = toExistingNameSet(existingNames);
  const pool = pickRoleNamePool({ ...agent });
  const seed = [agent?.id, agent?.roleId, agent?.roleLabel, pool.prefix]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('|');
  const start = pool.names.length > 0 ? hashSeed(seed) % pool.names.length : 0;
  for (let i = 0; i < pool.names.length; i += 1) {
    const name = `${pool.prefix}-${pool.names[(start + i) % pool.names.length]}`;
    if (!existing.has(name)) return name;
  }
  return pickFallbackName(pool, existing, start);
}

/**
 * 归一化运行时捕获的真实模型原名：
 * 仅接受非空字符串，去除首尾空白，拒绝含换行或超长（>120）的异常值；绝不翻译、缩写或改写模型名。
 */
export function normalizeCapturedModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return undefined;
  if (/[\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

/** 取对象字段的嵌套子对象（非对象返回 undefined） */
export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** 去掉显示名尾部的括号补充说明，如 `Reasonix (DeepSeek)` -> `Reasonix` */function stripBracketSuffix(label: string): string {
  const stripped = label
    .replace(/\s*[（(][^（）()]*[）)]\s*$/u, '')
    .trim();
  return stripped || label;
}

/**
 * 归一化执行引擎显示名（harness）：
 * 常见适配器使用稳定中文/英文显示名，其余回退适配器声明名（去括号补充）或适配器 ID。
 */
export function normalizeHarnessLabel(
  adapterId: string,
  adapterDisplayName?: string,
  hostKind?: string,
): string {
  const id = typeof adapterId === 'string' ? adapterId.trim().toLowerCase() : '';
  if (id === 'reasonix') return 'Reasonix';
  if (id === 'dsh' || id === 'deepseek-harness') return 'DeepSeek Harness';
  if (id === 'codex') return 'Codex CLI';
  if (id === 'openai-compat') return 'OpenAI 兼容 API';
  if (id === 'host-delegated') {
    const host = (hostKind ?? '').toLowerCase();
    if (host.includes('antigravity')) return 'Antigravity 内置';
    if (host.includes('codex')) return 'Codex 内置';
    return '宿主内置';
  }
  const display =
    typeof adapterDisplayName === 'string' ? adapterDisplayName.trim() : '';
  if (display) return stripBracketSuffix(display);
  return adapterId;
}
