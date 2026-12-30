import type {
  FailureDiagnosis,
  RetryPolicyConfig,
} from '../shared/types.js';

/* ------------------ v1.0.0 高内聚失败诊断（0-Token 纯函数） ------------------ */

export interface DiagnoseAgentFailureInput {
  exitCode?: number;
  /** v2.2.2：进程终止信号（如 SIGKILL / SIGTERM / SIGINT） */
  exitSignal?: string;
  errorText?: string;
  stderrText?: string;
  summaryText?: string;
  steps?: number;
  hitStepLimit?: boolean;
  hasSessionId?: boolean;
  timedOut?: boolean;
}

/** Reasonix 工具轮次/步数上限提示（跨大小写、连字符与下划线兼容） */
export function matchesStepLimitNotice(text?: string): boolean {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return false;
  return /tool round limit reached|max[_-]?tool[_-]?rounds?|max[_-]?steps?\b|max steps reached|step limit|工具轮次(?:达到|超)?上限/i.test(
    raw,
  );
}

const LOCK_CONFLICT_RE =
  /session is in use|is in use by another|ebusy|\block(?:ed|ing)?\b|会话锁|锁冲突/i;
const AUTH_MISSING_RE =
  /401|unauthorized|missing_credential|not authenticated|api[ _-]?key|credential|token expired|缺少.*凭据|未授权/i;
const TIMEOUT_RE = /timeout|timed out|stalled|etimedout|超时/i;
const RATE_LIMIT_RE = /\b429\b|rate[ _-]?limit|too many requests|限流/i;
const CLI_ARGS_RE =
  /unknown option|unrecognized option|unrecognized|invalid option|unexpected argument|invalid argument|invalid flag|\bEINVAL\b|einval|参数不兼容/i;
const INVALID_ARGS_RE = /invalid argument|invalid flag|\bEINVAL\b|einval/i;
const COMMAND_NOT_FOUND_RE =
  /enoent|command not found|不是内部或外部命令|无法找到命令|not recognized as an internal or external command/i;
const KILLED_TEXT_RE = /out of memory|\boom\b|\bkilled\b|被.*终止|signal\s*[=:]?\s*sig(kill|term|int)/i;
const NETWORK_RE =
  /econnrefused|econnreset|enotfound|eai_again|fetch failed|network error|proxy|tls handshake|socket hang up/i;

const MAX_RAW_CLUE_LEN = 220;

/** 将原始线索压缩为单行并截断至 <= 220 字符 */
function sanitizeRawClue(text?: string): string {
  const oneLine = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  if (oneLine.length <= MAX_RAW_CLUE_LEN) return oneLine;
  return `${oneLine.slice(0, MAX_RAW_CLUE_LEN - 1)}…`;
}

function firstMatchingLine(text: string, pattern: RegExp): string {
  if (!text) return '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && pattern.test(trimmed)) return trimmed;
  }
  return '';
}

function firstMeaningfulLine(text?: string): string {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw || looksLikeLongSummaryText(raw)) return '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed) || /^```/.test(trimmed)) continue;
    return trimmed;
  }
  return '';
}

/**
 * 提取可直接展示的原始关键线索：
 * 优先匹配指定根因模式的核心原始行（stderr 优先，其次 errorText），
 * 其次取 stderr / errorText 的首条有效错误行，缺失时回退 fallback。
 */
function pickRawClue(params: {
  stderrText: string;
  errorText: string;
  pattern?: RegExp;
  fallback?: string;
}): string {
  const sources = [params.stderrText, params.errorText]
    .map((part) => part.trim())
    .filter(Boolean);
  if (params.pattern) {
    for (const src of sources) {
      const hit = firstMatchingLine(src, params.pattern);
      if (hit) return sanitizeRawClue(hit);
    }
  }
  for (const src of sources) {
    const line = firstMeaningfulLine(src);
    if (line) return sanitizeRawClue(line);
  }
  return sanitizeRawClue(params.fallback ?? '');
}

/** 常见终止信号 → 约定退出码（SIGKILL=137 / SIGTERM=143 / SIGINT=130） */
function signalToExitCode(signal: string): number | undefined {
  switch (signal.toUpperCase()) {
    case 'SIGKILL':
      return 137;
    case 'SIGTERM':
      return 143;
    case 'SIGINT':
      return 130;
    default:
      return undefined;
  }
}

const SIGNAL_NAME_BY_EXIT_CODE: Record<number, string> = {
  137: 'SIGKILL',
  143: 'SIGTERM',
};

/** 判断文本是否像模型产出的长篇 Markdown 阶段总结/汇报正文（而非短错误） */
export function looksLikeLongSummaryText(text?: string): boolean {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return false;
  const hasMarkdownHeading = /(^|\n)\s*#{1,4}\s+\S/.test(raw);
  const hasSummaryKeyword =
    /已完成|审查报告|阶段总结|进度汇报|总结报告|修改清单|交接总结/.test(raw);
  if (raw.length > 240 && (hasMarkdownHeading || hasSummaryKeyword)) return true;
  if (raw.length > 160 && hasMarkdownHeading) return true;
  return false;
}

const ERROR_LINE_RE =
  /error|failed|failure|exception|panic|denied|refused|invalid|not found|timeout|timed out|exceed|limit reached|abort|401|403|404|429|500|502|503|econn|einval|enoent|missing|unauthorized|无法|失败|错误|异常|超时|拒绝|缺少|上限/i;

/**
 * 提取"干净"的真实错误细节：
 * - 短错误原文保留（截取尾部，保证根因不被截断）；
 * - 长篇 Markdown 正常总结正文一律过滤标题/表格/代码围栏，仅保留含错误关键词的真实错误行；
 * - 找不到任何真实错误行时返回空串，绝不拿模型总结正文冒充报错。
 */
export function cleanErrorDetail(raw?: string, maxLen = 400): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (!looksLikeLongSummaryText(text) && text.length <= maxLen) {
    return text;
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const meaningful = lines.filter((line) => {
    if (/^#{1,6}\s/.test(line)) return false;
    if (/^```/.test(line)) return false;
    if (/^\|.*\|$/.test(line)) return false;
    if (/^[-*_]{3,}$/.test(line)) return false;
    // 长总结里的清单/步骤项一律跳过，避免模型正常总结混入错误细节
    if (/^(?:[-*+]|\d+[.)、])\s+/.test(line)) return false;
    return ERROR_LINE_RE.test(line);
  });
  if (meaningful.length > 0) {
    return meaningful.slice(-6).join(' ').slice(-maxLen);
  }
  if (!looksLikeLongSummaryText(text)) {
    return text.slice(-maxLen);
  }
  return '';
}

function withExitCode(
  diagnosis: Omit<FailureDiagnosis, 'exitCode' | 'exitSignal'>,
  exitCode?: number,
  exitSignal?: string,
): FailureDiagnosis {
  return {
    ...diagnosis,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(exitSignal ? { exitSignal } : {}),
  };
}

/**
 * Reasonix/CLI 子 Agent 失败诊断纯函数：
 * 严格区分 step_limit / killed / lock_conflict / auth_missing / timeout / rate_limit /
 * network / command_not_found / cli_args / invalid_args / unknown，
 * 绝不把模型正常阶段汇报正文当成报错，并直出可展示的原始关键线索 rawClue。
 */
export function diagnoseAgentFailure(
  input: DiagnoseAgentFailureInput,
): FailureDiagnosis {
  const errorText = typeof input.errorText === 'string' ? input.errorText : '';
  const stderrText = typeof input.stderrText === 'string' ? input.stderrText : '';
  const combined = [errorText, stderrText]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n');
  // 真实错误信号：过滤掉模型长篇 Markdown 正常总结正文，避免总结里的字眼触发误判
  const signalText = [errorText, stderrText]
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !looksLikeLongSummaryText(part))
    .join('\n');
  const exitCode =
    typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)
      ? input.exitCode
      : undefined;
  const exitSignal =
    typeof input.exitSignal === 'string' && input.exitSignal.trim()
      ? input.exitSignal.trim().toUpperCase()
      : undefined;
  const hasSession = input.hasSessionId === true;
  const steps =
    typeof input.steps === 'number' && Number.isFinite(input.steps) && input.steps > 0
      ? Math.trunc(input.steps)
      : 0;

  // 1) 工具轮次/步数上限：可通过 --resume 接力续跑，绝不是报错
  if (
    input.hitStepLimit === true ||
    matchesStepLimitNotice(signalText)
  ) {
    const hasSummary =
      looksLikeLongSummaryText(input.summaryText) ||
      (typeof input.summaryText === 'string' && input.summaryText.trim().length > 0);
    const title = hasSummary
      ? '达到工具轮次上限（已输出阶段性总结）'
      : '达到工具轮次上限';
    const cleaned = cleanErrorDetail(combined);
    const detail =
      cleaned && /tool round limit reached|max[_-]?tool|step limit|轮次/i.test(cleaned)
        ? cleaned
        : `Reasonix Tool round limit reached：工具轮次达到上限${steps > 0 ? `（${steps} 步）` : ''}，已产出阶段性进度总结，可通过 --resume 接力续跑`;
    return withExitCode(
      {
        category: 'step_limit',
        title,
        detail,
        rawClue: sanitizeRawClue(`Tool round limit reached (exit=${exitCode ?? 1})`),
        recoverable: hasSession,
        suggestedAction: hasSession ? 'resume' : 'retry',
        hitStepLimit: true,
      },
      exitCode,
      exitSignal,
    );
  }

  // 2) 进程被外部/系统终止：命中终止信号、137/143 退出码或 OOM/Killed 文本（新开干净实例重试）
  const signalName =
    exitSignal ?? (exitCode !== undefined ? SIGNAL_NAME_BY_EXIT_CODE[exitCode] : undefined);
  const killedByExitCode = exitCode === 137 || exitCode === 143;
  if (signalName || killedByExitCode || KILLED_TEXT_RE.test(signalText)) {
    const clueExitCode =
      exitCode ?? (signalName ? (signalToExitCode(signalName) ?? 1) : 1);
    const rawClue = signalName
      ? sanitizeRawClue(`signal=${signalName} (exit=${clueExitCode})`)
      : pickRawClue({
          stderrText,
          errorText,
          pattern: KILLED_TEXT_RE,
          fallback: `Out of memory / Killed (exit=${clueExitCode})`,
        });
    return withExitCode(
      {
        category: 'killed',
        title: '进程被外部或系统终止',
        detail:
          cleanErrorDetail(combined) ||
          rawClue ||
          `进程被外部或系统终止（signal=${signalName ?? 'unknown'}, exit=${clueExitCode}）`,
        rawClue,
        recoverable: true,
        suggestedAction: 'retry',
      },
      exitCode,
      exitSignal,
    );
  }

  // 3) CLI 会话锁冲突：短暂退避后自动重试
  if (LOCK_CONFLICT_RE.test(signalText)) {
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: LOCK_CONFLICT_RE,
      fallback: 'CLI 会话被另一进程占用（session is in use）',
    });
    return withExitCode(
      {
        category: 'lock_conflict',
        title: 'CLI 会话锁冲突',
        detail: cleanErrorDetail(combined) || rawClue || 'CLI 会话被另一进程占用（session is in use）',
        rawClue,
        recoverable: true,
        suggestedAction: 'retry',
      },
      exitCode,
      exitSignal,
    );
  }

  // 4) 凭据缺失/未授权：不可自愈，需要人工配置凭据
  if (AUTH_MISSING_RE.test(signalText)) {
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: AUTH_MISSING_RE,
      fallback: 'CLI 鉴权失败（401 / MISSING_CREDENTIAL）',
    });
    return withExitCode(
      {
        category: 'auth_missing',
        title: '模型凭据缺失或未授权',
        detail:
          cleanErrorDetail(combined) || rawClue || 'CLI 鉴权失败（401 / MISSING_CREDENTIAL）',
        rawClue,
        recoverable: false,
        suggestedAction: 'configure_auth',
      },
      exitCode,
      exitSignal,
    );
  }

  // 5) 执行超时：可重试
  if (input.timedOut === true || TIMEOUT_RE.test(signalText)) {
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: TIMEOUT_RE,
      fallback: '子 Agent 执行超过等待时限',
    });
    return withExitCode(
      {
        category: 'timeout',
        title: '子 Agent 执行超时',
        detail: cleanErrorDetail(combined) || rawClue || '子 Agent 执行超过等待时限',
        rawClue,
        recoverable: true,
        suggestedAction: 'retry',
      },
      exitCode,
      exitSignal,
    );
  }

  // 6) 模型接口限流：退避后重试
  if (RATE_LIMIT_RE.test(signalText)) {
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: RATE_LIMIT_RE,
      fallback: '模型接口返回 429 / rate limit',
    });
    return withExitCode(
      {
        category: 'rate_limit',
        title: '触发模型接口限流',
        detail: cleanErrorDetail(combined) || rawClue || '模型接口返回 429 / rate limit',
        rawClue,
        recoverable: true,
        suggestedAction: 'retry',
      },
      exitCode,
      exitSignal,
    );
  }

  // 7) 网络连接异常：可重试
  if (NETWORK_RE.test(signalText)) {
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: NETWORK_RE,
      fallback: '网络连接异常（ECONNREFUSED / ECONNRESET / TLS）',
    });
    return withExitCode(
      {
        category: 'network',
        title: '网络连接异常',
        detail: cleanErrorDetail(combined) || rawClue || '网络连接异常',
        rawClue,
        recoverable: true,
        suggestedAction: 'retry',
      },
      exitCode,
      exitSignal,
    );
  }

  // 8) 可执行文件/命令未找到：需要主 AI 修复启动命令
  if (COMMAND_NOT_FOUND_RE.test(signalText)) {
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: COMMAND_NOT_FOUND_RE,
      fallback: '命令未找到（ENOENT / command not found）',
    });
    return withExitCode(
      {
        category: 'command_not_found',
        title: '命令未找到',
        detail: cleanErrorDetail(combined) || rawClue || '命令未找到（ENOENT / command not found）',
        rawClue,
        recoverable: false,
        suggestedAction: 'report_host',
      },
      exitCode,
      exitSignal,
    );
  }

  // 9) CLI 启动参数错误：需要主 AI 适配或修正参数
  if (CLI_ARGS_RE.test(signalText)) {
    const category: FailureDiagnosis['category'] = INVALID_ARGS_RE.test(signalText)
      ? 'invalid_args'
      : 'cli_args';
    const rawClue = pickRawClue({
      stderrText,
      errorText,
      pattern: CLI_ARGS_RE,
      fallback: 'CLI 不识别当前启动参数',
    });
    return withExitCode(
      {
        category,
        title: '命令行参数错误',
        detail: cleanErrorDetail(combined) || rawClue || 'CLI 不识别当前启动参数',
        rawClue,
        recoverable: false,
        suggestedAction: 'report_host',
      },
      exitCode,
      exitSignal,
    );
  }

  // 10) 其他非零退出：仅保留干净 stderr / 真实错误行
  const stderrDetail = cleanErrorDetail(stderrText);
  const errorDetail = cleanErrorDetail(errorText);
  const markedSummaryNotice =
    errorText.includes('输出被标记为错误，但正文是模型阶段性进度总结') &&
    looksLikeLongSummaryText(input.summaryText);
  const hasCompleteSummary =
    looksLikeLongSummaryText(input.summaryText) ||
    looksLikeLongSummaryText(errorText);
  const summaryOnlyError =
    !errorDetail || looksLikeLongSummaryText(errorText) || markedSummaryNotice;
  if (
    exitCode === 1 &&
    !stderrDetail &&
    (hasCompleteSummary || markedSummaryNotice) &&
    summaryOnlyError
  ) {
    return withExitCode(
      {
        category: 'unknown',
        title: '进程以 exit=1 结束（模型已输出阶段性总结）',
        detail:
          '进程以 exit=1 结束（未捕获 stderr，但模型已输出阶段性总结，可能为 CLI 收尾状态异常或早先工具返回错误）',
        rawClue: sanitizeRawClue('exit=1 (stderr 为空，模型已输出阶段性总结)'),
        recoverable: false,
        suggestedAction: 'report_host',
      },
      exitCode,
      exitSignal,
    );
  }
  const detail =
    stderrDetail ||
    errorDetail ||
    `进程以非零退出码 ${exitCode ?? 1} 结束，未捕获到 stderr 错误详情`;
  const rawClue = pickRawClue({
    stderrText,
    errorText,
    fallback: detail,
  });
  return withExitCode(
    {
      category: 'unknown',
      title: `进程异常退出（exit=${exitCode ?? 1}）`,
      detail,
      rawClue,
      recoverable: false,
      suggestedAction: 'report_host',
    },
    exitCode,
    exitSignal,
  );
}

/** 将结构化诊断格式化为供主 AI / UI 阅读的精简文本 */
export function formatFailureDiagnosis(diagnosis: FailureDiagnosis): string {
  const lines = [
    `【根因分类】${diagnosis.category} · ${diagnosis.title}`,
    `【真实错误】${diagnosis.detail || '（无额外细节）'}`,
  ];
  if (diagnosis.rawClue) {
    lines.push(`【原始线索】${diagnosis.rawClue}`);
  }
  if (diagnosis.exitCode !== undefined) {
    lines.push(`【退出码】${diagnosis.exitCode}`);
  }
  if (diagnosis.exitSignal) {
    lines.push(`【终止信号】${diagnosis.exitSignal}`);
  }
  lines.push(
    `【可自愈】${diagnosis.recoverable ? '是' : '否'} · 【建议动作】${diagnosis.suggestedAction}`,
  );
  if (diagnosis.hitStepLimit) {
    lines.push('【阶段进展】已达到工具轮次上限，已保留阶段性进度总结，可通过 --resume 接力续跑。');
  }
  return lines.join('\n');
}

/** 读取当前配置中的节点级自动重试策略，缺省回退默认值 */
export function resolveRetryPolicy(
  policy?: Partial<RetryPolicyConfig> | null,
): RetryPolicyConfig {
  const maxAutoRetries =
    typeof policy?.maxAutoRetries === 'number' &&
    Number.isFinite(policy.maxAutoRetries)
      ? Math.min(Math.max(Math.trunc(policy.maxAutoRetries), 0), 5)
      : 2;
  return {
    maxAutoRetries,
    autoResumeOnStepLimit:
      typeof policy?.autoResumeOnStepLimit === 'boolean'
        ? policy.autoResumeOnStepLimit
        : true,
    exhaustedAction: 'report_host',
  };
}
