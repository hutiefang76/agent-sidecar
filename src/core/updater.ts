import fs from 'node:fs';
import path from 'node:path';

/**
 * 语义化版本比较（仅比较 x.y.z 主次修订号，忽略前导 v）：
 * a < b 返回 -1，相等返回 0，a > b 返回 1。
 */
export function compareSemver(a: string, b: string): number {
  const parse = (value: string): [number, number, number] => {
    const cleaned = value.trim().replace(/^v/i, '');
    const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(cleaned);
    if (!match) return [0, 0, 0];
    return [
      Number(match[1] ?? 0),
      Number(match[2] ?? 0),
      Number(match[3] ?? 0),
    ];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

export interface UpgradeImpact {
  hotReloadable: boolean;
  requiresNewChat: boolean;
  requiresAppRestart: boolean;
  changedFiles: string[];
  summary: string;
}

function normalizeChangedPath(file: string): string {
  return file
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

/**
 * 根据插件内变更文件列表（相对插件根，如 bin/server.mjs、skills/...）判定升级生效方式：
 * - 仅 bin/index.html：热重开右侧面板即生效；
 * - bin/server.mjs 或 skills/：RefreshMcpServers 热刷新；
 * - bin/hook.mjs：原生 Hook 执行器，立即对后续钩子调用生效；
 * - rules/AGENTS.md 或 hooks.json：新开对话自动生效；
 * - plugin.json 或 mcp_config.json：需重启一次 Antigravity 刷新桌面端入口菜单。
 */
export function classifyUpgradeImpact(changedFiles: string[]): UpgradeImpact {
  const files = changedFiles
    .map(normalizeChangedPath)
    .filter((file) => file.length > 0);
  const onlyUi =
    files.length > 0 &&
    files.every((file) => /(?:^|\/)bin\/index\.html$/i.test(file));
  const hasServer = files.some((file) =>
    /(?:^|\/)bin\/server\.mjs$/i.test(file),
  );
  const hasSkills = files.some((file) => /(?:^|\/)skills(?:\/|$)/i.test(file));
  const hasHookScript = files.some((file) =>
    /(?:^|\/)bin\/hook\.mjs$/i.test(file),
  );
  const hasHooksConfig = files.some((file) =>
    /(?:^|\/)hooks\.json$/i.test(file),
  );
  const hasRules = files.some((file) =>
    /(?:^|\/)rules\/AGENTS\.md$/i.test(file),
  );
  const hasManifest = files.some((file) =>
    /(?:^|\/)(?:plugin\.json|mcp_config\.json)$/i.test(file),
  );

  const hasMcpOrSkills = hasServer || hasSkills;
  const hotReloadable = hasMcpOrSkills || hasHookScript;
  const requiresNewChat = hasRules || hasHooksConfig;
  const requiresAppRestart = hasManifest;

  const summaryParts: string[] = [];
  if (onlyUi) {
    summaryParts.push(
      '仅界面资源（bin/index.html）变更：无需重启 MCP 或 Antigravity，重开右侧面板即生效。',
    );
  } else {
    if (hasMcpOrSkills) {
      summaryParts.push(
        'MCP 服务端或技能文件变更：可调用 RefreshMcpServers 热刷新即生效。',
      );
    }
    if (hasHookScript) {
      summaryParts.push(
        '原生钩子执行器（bin/hook.mjs）变更：立即对后续钩子调用生效，无需重启或刷新 MCP。',
      );
    }
    if (hasRules) {
      summaryParts.push(
        '规则文件（rules/AGENTS.md）变更：新开对话自动生效。',
      );
    }
    if (hasHooksConfig) {
      summaryParts.push(
        '原生钩子配置（hooks.json）变更：新开对话自动生效。',
      );
    }
    if (requiresAppRestart) {
      summaryParts.push(
        '插件入口配置（plugin.json / mcp_config.json）变更：需重启一次 Antigravity 刷新桌面端入口菜单。',
      );
    }
    if (summaryParts.length === 0) {
      summaryParts.push(
        files.length === 0
          ? '未检测到文件变更。'
          : '未检测到需要热刷新或重启的关键文件变更。',
      );
    }
  }

  return {
    hotReloadable,
    requiresNewChat,
    requiresAppRestart,
    changedFiles: [...changedFiles],
    summary: summaryParts.join(' '),
  };
}

interface SyncItem {
  rel: string;
  src: string;
  dest: string;
}

function isExistingFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function listRelativeFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(
          path.relative(rootDir, fullPath).split(path.sep).join('/'),
        );
      }
    }
  };
  walk(rootDir);
  return files.sort((a, b) => a.localeCompare(b));
}

function fileContentDiffers(src: string, dest: string): boolean {
  let srcStat: fs.Stats;
  let destStat: fs.Stats;
  try {
    srcStat = fs.statSync(src);
  } catch {
    return true;
  }
  try {
    destStat = fs.statSync(dest);
  } catch {
    return true;
  }
  if (!destStat.isFile()) return true;
  // 先比对文件大小，避免大小不同时仍读取整份文件
  if (srcStat.size !== destStat.size) return true;
  const srcBuf = fs.readFileSync(src);
  const destBuf = fs.readFileSync(dest);
  return !srcBuf.equals(destBuf);
}

let tempCounter = 0;

/** 同目录临时文件 + rename 原子覆盖，避免升级中断留下半写文件 */
function atomicCopyFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  tempCounter += 1;
  const tempPath = `${dest}.tmp-${process.pid}-${Date.now()}-${tempCounter}`;
  try {
    fs.copyFileSync(src, tempPath);
    fs.renameSync(tempPath, dest);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // 临时文件清理失败不覆盖原始错误
    }
    throw error;
  }
}

function canonicalComparePath(target: string): string {
  let resolved = path.resolve(target);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // 目录尚不存在时退回 path.resolve 结果
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 判断两路径是否相同或存在任意方向嵌套（入参须已 path.resolve / 规范化大小写） */
function isSameOrNestedPath(a: string, b: string): boolean {
  if (a === b) return true;
  const aWithSep = a.endsWith(path.sep) ? a : `${a}${path.sep}`;
  const bWithSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return aWithSep.startsWith(bWithSep) || bWithSep.startsWith(aWithSep);
}

/** 校验升级源目录与插件目录参数、存在性与重叠关系；返回错误消息或 undefined */
function validateUpgradeDirectories(
  sourceRepoDir: string,
  pluginDir: string,
): string | undefined {
  if (
    typeof sourceRepoDir !== 'string' ||
    sourceRepoDir.trim().length === 0 ||
    typeof pluginDir !== 'string' ||
    pluginDir.trim().length === 0
  ) {
    return '升级源目录或插件目录参数为空或非法。';
  }
  let sourceStat: fs.Stats | undefined;
  try {
    sourceStat = fs.statSync(sourceRepoDir);
  } catch {
    sourceStat = undefined;
  }
  if (!sourceStat || !sourceStat.isDirectory()) {
    return `升级源目录不存在或不是目录：${sourceRepoDir}`;
  }
  try {
    const pluginStat = fs.lstatSync(pluginDir);
    if (pluginStat.isSymbolicLink()) {
      return `插件目录不能是符号链接，拒绝越界写入：${pluginDir}`;
    }
    if (!pluginStat.isDirectory()) {
      return `插件目录路径已存在但不是目录：${pluginDir}`;
    }
  } catch {
    // 插件目录尚不存在时允许后续创建
  }
  const canonicalSource = canonicalComparePath(sourceRepoDir);
  const canonicalPlugin = canonicalComparePath(pluginDir);
  if (isSameOrNestedPath(canonicalSource, canonicalPlugin)) {
    return `升级源目录与插件目录不能相同或相互嵌套：源=${sourceRepoDir}，目标=${pluginDir}`;
  }
  return undefined;
}

/** 扫描目标插件目录树中已存在的符号链接（含目录自身），防止沿 symlink 越界写入 */
function findSymlinkInTargetTree(rootDir: string): string | undefined {
  const root = path.resolve(rootDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    return undefined;
  }
  if (rootStat.isSymbolicLink()) return root;
  if (!rootStat.isDirectory()) return root;
  const walk = (dir: string, depth: number): string | undefined => {
    if (depth > 32) return undefined;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) return fullPath;
      if (stat.isDirectory()) {
        const nested = walk(fullPath, depth + 1);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  return walk(root, 0);
}

interface DestinationBackup {
  existed: boolean;
  content?: Buffer;
  mode?: number;
}

/** 用备份内容原子恢复目标文件（回滚专用） */
function atomicRestoreFile(dest: string, backup: DestinationBackup): void {
  if (!backup.existed) {
    try {
      fs.unlinkSync(dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return;
  }
  if (backup.content === undefined) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  tempCounter += 1;
  const tempPath = `${dest}.rollback-${process.pid}-${Date.now()}-${tempCounter}`;
  try {
    if (backup.mode !== undefined) {
      fs.writeFileSync(tempPath, backup.content, { mode: backup.mode });
    } else {
      fs.writeFileSync(tempPath, backup.content);
    }
    fs.renameSync(tempPath, dest);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // 临时文件清理失败不覆盖原始错误
    }
    throw error;
  }
}

/**
 * 将本地仓库构建产物与 plugin/ 目录热升级到已安装的插件目录：
 * - 有运行中的子 Agent 时默认阻止覆盖，需显式 force=true；
 * - 逐文件内容比对得出精确 changedFiles，再判定升级影响；
 * - dryRun 只预演不写盘；否则原子替换有差异的文件。
 */
export function applyLocalPluginUpgrade(params: {
  sourceRepoDir: string;
  pluginDir: string;
  activeRunningCount: number;
  force?: boolean;
  dryRun?: boolean;
}): {
  ok: boolean;
  blockedByRunning?: boolean;
  impact?: UpgradeImpact;
  message: string;
} {
  const { sourceRepoDir, pluginDir, activeRunningCount } = params;
  const force = params.force === true;
  const dryRun = params.dryRun === true;

  const dirValidationError = validateUpgradeDirectories(sourceRepoDir, pluginDir);
  if (dirValidationError) {
    return { ok: false, message: dirValidationError };
  }

  if (activeRunningCount > 0 && !force) {
    return {
      ok: false,
      blockedByRunning: true,
      message: `当前仍有 ${activeRunningCount} 个运行中的子 Agent，已阻止热升级以防中断在途任务；请等待收尾后再升级，或显式传 force=true。`,
    };
  }

  const serverSrc = path.join(sourceRepoDir, 'dist', 'server.mjs');
  const uiSrc = path.join(sourceRepoDir, 'dist', 'index.html');
  const pluginSrcDir = path.join(sourceRepoDir, 'plugin');

  const missing: string[] = [];
  if (!isExistingFile(serverSrc)) missing.push('dist/server.mjs');
  if (!isExistingFile(uiSrc)) missing.push('dist/index.html');
  if (!isExistingDirectory(pluginSrcDir)) missing.push('plugin/');
  if (missing.length > 0) {
    return {
      ok: false,
      message: `升级源缺少必要构建产物或插件目录：${missing.join('、')}；请先在仓库执行 npm run build 后重试。`,
    };
  }

  let pluginFiles: string[];
  try {
    pluginFiles = listRelativeFiles(pluginSrcDir);
  } catch (error) {
    return {
      ok: false,
      message: `读取插件源目录失败：${errorMessage(error)}`,
    };
  }

  const itemMap = new Map<string, SyncItem>();
  for (const rel of pluginFiles) {
    itemMap.set(rel, {
      rel,
      src: path.join(pluginSrcDir, ...rel.split('/')),
      dest: path.join(pluginDir, ...rel.split('/')),
    });
  }
  // dist 构建产物映射到插件 bin/ 目录（始终以最新构建产物为准）
  itemMap.set('bin/server.mjs', {
    rel: 'bin/server.mjs',
    src: serverSrc,
    dest: path.join(pluginDir, 'bin', 'server.mjs'),
  });
  itemMap.set('bin/index.html', {
    rel: 'bin/index.html',
    src: uiSrc,
    dest: path.join(pluginDir, 'bin', 'index.html'),
  });
  // 原生 Hook 执行器：dist/hook.mjs -> bin/hook.mjs（旧构建缺少该产物时跳过，保持向后兼容）
  const hookSrc = path.join(sourceRepoDir, 'dist', 'hook.mjs');
  if (isExistingFile(hookSrc)) {
    itemMap.set('bin/hook.mjs', {
      rel: 'bin/hook.mjs',
      src: hookSrc,
      dest: path.join(pluginDir, 'bin', 'hook.mjs'),
    });
  }

  const items = Array.from(itemMap.values()).sort((a, b) =>
    a.rel.localeCompare(b.rel),
  );

  const symlinkPath = findSymlinkInTargetTree(pluginDir);
  if (symlinkPath) {
    return {
      ok: false,
      message: `插件目录或其已有子目录/文件存在符号链接，已拒绝升级以防越界写入：${symlinkPath}`,
    };
  }

  const changedItems: SyncItem[] = [];
  try {
    for (const item of items) {
      if (fileContentDiffers(item.src, item.dest)) changedItems.push(item);
    }
  } catch (error) {
    return {
      ok: false,
      message: `升级前比对文件失败：${errorMessage(error)}`,
    };
  }

  const changedFiles = changedItems.map((item) => item.rel);
  const impact = classifyUpgradeImpact(changedFiles);

  if (dryRun) {
    const countNote =
      changedItems.length > 0
        ? `检测到 ${changedItems.length} 个文件需要更新`
        : '所有文件均为最新，无需更新';
    return {
      ok: true,
      impact,
      message: `预演（dryRun）：${countNote}。${impact.summary}`,
    };
  }

  if (changedItems.length === 0) {
    return {
      ok: true,
      impact,
      message: `插件目录 ${pluginDir} 已是最新，无需更新。${impact.summary}`,
    };
  }

  const lockPath = path.join(pluginDir, '.upgrade.lock');
  let lockFd: number | undefined;
  let lockAcquired = false;
  const releaseLock = (): void => {
    if (lockFd !== undefined) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // 关闭锁文件描述符失败不覆盖原始结果
      }
      lockFd = undefined;
    }
    if (lockAcquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 锁文件已不存在时不覆盖原始结果
      }
      lockAcquired = false;
    }
  };

  try {
    fs.mkdirSync(pluginDir, { recursive: true });
    lockFd = fs.openSync(lockPath, 'wx');
    lockAcquired = true;
    fs.writeFileSync(
      lockFd,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8',
    );
  } catch (error) {
    releaseLock();
    return {
      ok: false,
      impact,
      message: `升级被并发锁阻止或无法创建锁文件 ${lockPath}：${errorMessage(error)}`,
    };
  }

  try {
    // 写入前先记录所有待覆盖文件的原内容（新建文件记录 existed=false），用于失败回滚
    const backups = new Map<string, DestinationBackup>();
    try {
      for (const item of changedItems) {
        let stat: fs.Stats | undefined;
        try {
          stat = fs.lstatSync(item.dest);
        } catch {
          stat = undefined;
        }
        if (stat && stat.isSymbolicLink()) {
          return {
            ok: false,
            impact,
            message: `目标文件是符号链接，拒绝覆盖：${item.dest}`,
          };
        }
        if (stat && !stat.isFile()) {
          return {
            ok: false,
            impact,
            message: `目标路径已存在但不是普通文件，无法升级：${item.dest}`,
          };
        }
        if (stat) {
          backups.set(item.dest, {
            existed: true,
            content: fs.readFileSync(item.dest),
            mode: stat.mode & 0o777,
          });
        } else {
          backups.set(item.dest, { existed: false });
        }
      }
    } catch (error) {
      return {
        ok: false,
        impact,
        message: `升级前备份目标文件失败，未写入任何文件：${errorMessage(error)}`,
      };
    }

    const applied: SyncItem[] = [];
    try {
      for (const item of changedItems) {
        atomicCopyFile(item.src, item.dest);
        applied.push(item);
      }
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const item of applied) {
        const backup = backups.get(item.dest);
        if (!backup) continue;
        try {
          atomicRestoreFile(item.dest, backup);
        } catch (rollbackError) {
          rollbackErrors.push(`${item.rel}: ${errorMessage(rollbackError)}`);
        }
      }
      const rollbackNote =
        rollbackErrors.length === 0
          ? '已回滚所有已改动文件'
          : `回滚部分失败：${rollbackErrors.join('；')}`;
      return {
        ok: false,
        impact,
        message: `升级写入失败：${errorMessage(error)}；${rollbackNote}。`,
      };
    }

    return {
      ok: true,
      impact,
      message: `已更新 ${changedItems.length} 个文件到 ${pluginDir}。${impact.summary}`,
    };
  } finally {
    releaseLock();
  }
}
