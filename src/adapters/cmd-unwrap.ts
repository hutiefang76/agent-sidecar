import fs from 'node:fs';
import path from 'node:path';

export type UnwrappedLaunch =
  | { ok: true; bin: string; prefixArgs: string[]; env?: Record<string, string> }
  | { ok: false; error: string };

const UNWRAP_FAILED_ERROR =
  '无法将 .cmd 安全解包为直连可执行文件，为防命令注入已拒绝通过 cmd.exe 执行，请直接配置 node + 脚本路径或 .exe 路径。';

/** 最多允许的链式 `.cmd` 转发递归层数 */
const MAX_UNWRAP_DEPTH = 3;

/** 危险解释器黑名单：解包结果绝不指向这些文件（不区分大小写） */
const DANGEROUS_INTERPRETERS = new Set([
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'wscript.exe',
  'cscript.exe',
  'mshta.exe',
  'rundll32.exe',
]);

/** ELECTRON_RUN_AS_NODE=1 精确值边界匹配（避免误匹配 10 等） */
const ELECTRON_RUN_AS_NODE_RE = /\bELECTRON_RUN_AS_NODE\s*=\s*1(?:\s|"|$)/i;

function isDangerousInterpreter(candidate: string): boolean {
  const cleaned = candidate.trim().replace(/^["']+|["']+$/g, '');
  const base = path.win32.basename(cleaned).toLowerCase();
  return DANGEROUS_INTERPRETERS.has(base);
}

function dangerousInterpreterError(name: string): UnwrappedLaunch {
  return {
    ok: false,
    error: `无法将 .cmd 安全解包：检测到危险解释器 ${name}，为防命令注入已拒绝通过 cmd.exe 执行。`,
  };
}

function isExistingFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/** 兼容 Electron asar 归档内部路径（普通 fs.statSync 无法直接探测 asar 内文件） */
function existsIncludingAsar(target: string): boolean {
  if (isExistingFile(target)) return true;
  const normalized = target.replace(/\\/g, '/');
  const match = /^(.*?\.asar)(?:\/|$)/i.exec(normalized);
  if (match) {
    try {
      return fs.statSync(match[1]).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

/** 把 .cmd 内以 %~dp0 / %dp0% 开头的相对路径展开为绝对路径 */
function expandCmdPath(raw: string, cmdDir: string): string {
  const unquoted = raw.replace(/^"+|"+$/g, '');
  const base = cmdDir.endsWith(path.sep) ? cmdDir : cmdDir + path.sep;
  const replaced = unquoted
    .replace(/%~dp0/gi, () => base)
    .replace(/%dp0%/gi, () => base)
    .replace(/[\\/]/g, path.sep);
  return path.resolve(replaced);
}

/** 以 cmd 语义做轻量分词：尊重双引号，并在空白与 & | ( ) < > 处断词 */
function tokenizeCmdLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuote = false;
  const flush = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuote) {
        flush();
        inQuote = false;
      } else {
        flush();
        inQuote = true;
      }
      continue;
    }
    if (inQuote) {
      current += ch;
      continue;
    }
    if (
      /\s/.test(ch) ||
      ch === '&' ||
      ch === '|' ||
      ch === '(' ||
      ch === ')' ||
      ch === '<' ||
      ch === '>'
    ) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

/** 注释 / 回显行：REM ...、:: ...、@echo ...（含 echo ...） */
function isCommentLine(trimmed: string): boolean {
  if (/^(?:@?\s*rem(?:\s|$)|::)/i.test(trimmed)) return true;
  if (/^@?echo(?:\s|$|\.)/i.test(trimmed)) return true;
  return false;
}

/** 纯 SET 赋值行：用于过滤掉仅设置变量、不实际启动进程的行 */
function isPureSetLine(trimmed: string): boolean {
  if (!/^@?set(?:\s|$)/i.test(trimmed)) return false;
  return !/[&|]/.test(trimmed) && !/%\*/.test(trimmed);
}

interface ParsedCmdLines {
  nonCommentLines: string[];
  executableLines: string[];
  /** 优先解析的实际执行行（含 %* 的转发行），无此类行时回退到全部执行行 */
  primaryLines: string[];
}

function parseCmdScriptLines(content: string): ParsedCmdLines {
  const nonCommentLines: string[] = [];
  const executableLines: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (isCommentLine(trimmed)) continue;
    nonCommentLines.push(trimmed);
    if (isPureSetLine(trimmed)) continue;
    executableLines.push(trimmed);
  }
  const withForward = executableLines.filter((line) => /%\*/.test(line));
  return {
    nonCommentLines,
    executableLines,
    primaryLines: withForward.length > 0 ? withForward : executableLines,
  };
}

function findDangerousInterpreter(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    for (const rawToken of tokenizeCmdLine(line)) {
      const token = rawToken.replace(/^@+/, '');
      if (!token) continue;
      if (isDangerousInterpreter(token)) {
        return path.win32.basename(token.replace(/[\\/]+$/, '')).toLowerCase();
      }
    }
  }
  return undefined;
}

interface CmdPathCandidates {
  exePaths: string[];
  scriptPaths: string[];
  chainPaths: string[];
}

/** 从给定执行行中提取可直连的 exe / js 入口与可递归解包的链式 .cmd/.bat */
function collectCmdCandidates(
  lines: readonly string[],
  cmdDir: string,
): CmdPathCandidates {
  const exePaths: string[] = [];
  const scriptPaths: string[] = [];
  const chainPaths: string[] = [];
  const pushUnique = (list: string[], value: string): void => {
    if (!list.includes(value)) list.push(value);
  };

  for (const line of lines) {
    for (const rawToken of tokenizeCmdLine(line)) {
      const token = rawToken.replace(/^@+/, '');
      if (!token || token === '%*' || token.startsWith(':')) continue;
      const hasDp0 = /%~dp0|%dp0%/i.test(token);
      const leftover = token.replace(/%~dp0/gi, '').replace(/%dp0%/gi, '');
      if (/%[A-Za-z_][A-Za-z0-9_:]*%/.test(leftover)) continue;
      const extMatch = /\.([A-Za-z0-9]+)$/.exec(token);
      if (!extMatch) continue;
      const ext = extMatch[1].toLowerCase();
      if (
        ext !== 'exe' &&
        ext !== 'js' &&
        ext !== 'mjs' &&
        ext !== 'cjs' &&
        ext !== 'cmd' &&
        ext !== 'bat'
      ) {
        continue;
      }
      const looksLikePath =
        hasDp0 || /^[A-Za-z]:[\\/]/.test(token) || /[\\/]/.test(token);
      // 仅对显式路径或链式 .cmd/.bat 目标解析，避免误把普通词识别为入口
      if (!looksLikePath && ext !== 'cmd' && ext !== 'bat') continue;
      const resolved = expandCmdPath(token, cmdDir);
      if (ext === 'exe') {
        pushUnique(exePaths, resolved);
      } else if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
        pushUnique(scriptPaths, resolved);
      } else {
        pushUnique(chainPaths, resolved);
      }
    }
  }
  return { exePaths, scriptPaths, chainPaths };
}

function unwrapWindowsCmdInternal(
  cmdPath: string,
  depth: number,
  visited: Set<string>,
): UnwrappedLaunch {
  if (depth > MAX_UNWRAP_DEPTH) {
    return { ok: false, error: UNWRAP_FAILED_ERROR };
  }
  const resolvedCmdPath = path.resolve(cmdPath);
  const visitKey =
    process.platform === 'win32' ? resolvedCmdPath.toLowerCase() : resolvedCmdPath;
  if (visited.has(visitKey)) {
    return { ok: false, error: UNWRAP_FAILED_ERROR };
  }
  if (!isExistingFile(resolvedCmdPath)) {
    return { ok: false, error: '找不到命令文件: ' + cmdPath };
  }
  if (isDangerousInterpreter(resolvedCmdPath)) {
    return dangerousInterpreterError(
      path.win32.basename(resolvedCmdPath).toLowerCase(),
    );
  }
  if (!/\.(?:cmd|bat)$/i.test(resolvedCmdPath)) {
    return { ok: true, bin: resolvedCmdPath, prefixArgs: [] };
  }

  let content: string;
  try {
    content = fs.readFileSync(resolvedCmdPath, 'utf8');
  } catch {
    return { ok: false, error: UNWRAP_FAILED_ERROR };
  }

  const cmdDir = path.dirname(resolvedCmdPath);
  const parsed = parseCmdScriptLines(content);

  // 危险解释器黑名单：任何实际执行行引用这些解释器一律拒绝
  const dangerous = findDangerousInterpreter(parsed.executableLines);
  if (dangerous) {
    return dangerousInterpreterError(dangerous);
  }

  const candidates = collectCmdCandidates(parsed.primaryLines, cmdDir);
  const nextVisited = new Set(visited);
  nextVisited.add(visitKey);

  // 链式 .cmd/.bat 转发（如 call "<局部 bin 目录>\opencode.cmd" %*）
  for (const chainPath of candidates.chainPaths) {
    if (!isExistingFile(chainPath)) continue;
    return unwrapWindowsCmdInternal(chainPath, depth + 1, nextVisited);
  }

  const electronMode = parsed.nonCommentLines.some((line) =>
    ELECTRON_RUN_AS_NODE_RE.test(line),
  );

  // a) Electron ELECTRON_RUN_AS_NODE=1 模式（如 dsh.cmd）
  if (electronMode) {
    const exe = candidates.exePaths.find((candidate) => isExistingFile(candidate));
    const entry = candidates.scriptPaths.find((candidate) =>
      existsIncludingAsar(candidate),
    );
    if (!exe || !entry) {
      return { ok: false, error: UNWRAP_FAILED_ERROR };
    }
    if (isDangerousInterpreter(exe)) {
      return dangerousInterpreterError(path.win32.basename(exe).toLowerCase());
    }
    const prefixArgs: string[] = [];
    if (/--expose-internals/i.test(content)) prefixArgs.push('--expose-internals');
    prefixArgs.push(entry);
    return {
      ok: true,
      bin: exe,
      prefixArgs,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  // b) npm / pnpm / yarn Node shim 模式（如 pi.cmd / opencode.cmd / npm.cmd）
  const script = candidates.scriptPaths.find((candidate) =>
    isExistingFile(candidate),
  );
  if (script) {
    const siblingNode = path.join(cmdDir, 'node.exe');
    const nodeExe = isExistingFile(siblingNode) ? siblingNode : process.execPath;
    return { ok: true, bin: nodeExe, prefixArgs: [script] };
  }

  // c) 直接转发 .exe 模式
  const exe = candidates.exePaths.find((candidate) => isExistingFile(candidate));
  if (exe) {
    if (isDangerousInterpreter(exe)) {
      return dangerousInterpreterError(path.win32.basename(exe).toLowerCase());
    }
    return { ok: true, bin: exe, prefixArgs: [] };
  }

  return { ok: false, error: UNWRAP_FAILED_ERROR };
}

/**
 * 安全解包 Windows `.cmd` / `.bat` shim 为直连可执行文件（绝不使用 `cmd.exe /c`）：
 * a) Electron `ELECTRON_RUN_AS_NODE=1` 模式（如 dsh.cmd）：exe + 可选 --expose-internals + js 入口；
 * b) npm / pnpm / yarn Node shim 模式：同目录 node.exe 或当前 node + 脚本入口；
 * c) 直接转发 `.exe` 模式：直接启动真实存在的 .exe；
 * d) 链式 `.cmd`/`.bat` 转发：最多递归 3 层并维护 visited 防循环引用；
 * 任何结果指向 cmd.exe / powershell.exe 等危险解释器，或均无法安全解包时返回失败，交由调用方报错拒绝。
 */
export function unwrapWindowsCmd(cmdPath: string): UnwrappedLaunch {
  return unwrapWindowsCmdInternal(cmdPath, 0, new Set<string>());
}
