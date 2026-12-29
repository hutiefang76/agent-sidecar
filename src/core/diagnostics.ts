import os from 'node:os';
import type { AdapterProbeStatus } from '../shared/types.js';

interface RedactResult {
  text: string;
  count: number;
}

/** 敏感键名后缀（覆盖 KEY / TOKEN / SECRET / PASSWORD / SIGNATURE / SIG / AUTHORIZATION / COOKIE 等） */
const SENSITIVE_KEY_SUFFIX =
  '(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|SIGNATURE|SIG|AUTH(?:ORIZATION)?|COOKIE)';

/**
 * 敏感 键=值 / 键: 值 脱敏：
 * - 键前缀限定 {0,40} 且带词边界，避免 O(n²) ReDoS；
 * - 覆盖 JSON / Header 带引号键（如 "apiKey": "..."）与带引号值；
 * - 裸值遇到空白、引号、& ; , } ] [ { 即停止，QueryString 不吞掉后续参数。
 */
const SENSITIVE_ASSIGNMENT_RE = new RegExp(
  `\\b([A-Za-z0-9_-]{0,40}${SENSITIVE_KEY_SUFFIX})\\s*(["']?)\\s*([:=]\\s*)(?!(?:["']?)\\[REDACTED\\])(?:"([^"\\r\\n]*)"|'([^'\\r\\n]*)'|([^\\s"'&;,}\\]\\[{]+))`,
  'gi',
);

/** 非环回 IPv6 候选（含压缩形式 ::），由回调决定是否脱敏并保留 ::1 */
const IPV6_RE =
  /(?<![0-9a-f:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}|(?:[0-9a-f]{1,4}:){1,4}(?::[0-9a-f]{1,4}){1,3}|(?:[0-9a-f]{1,4}:){1,3}(?::[0-9a-f]{1,4}){1,4}|(?:[0-9a-f]{1,4}:){1,2}(?::[0-9a-f]{1,4}){1,5}|[0-9a-f]{1,4}:(?::[0-9a-f]{1,4}){1,6}|:(?:(?::[0-9a-f]{1,4}){1,7}|:))(?![0-9a-f:])/gi;

/** 对敏感信息执行脱敏并统计替换次数（内部复用，保证 redactedCount 精确） */
function redactWithCount(input: string): RedactResult {
  let text = typeof input === 'string' ? input : String(input ?? '');
  let count = 0;

  const replaceLiteral = (pattern: RegExp, replacement: string): void => {
    text = text.replace(pattern, () => {
      count += 1;
      return replacement;
    });
  };

  // 1) 常见前缀 API Key / Token（Bearer / Basic 不区分大小写）
  replaceLiteral(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
  replaceLiteral(/xai-[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
  replaceLiteral(/ghp_[A-Za-z0-9]{16,}/g, '[REDACTED]');
  replaceLiteral(/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]');
  replaceLiteral(/AKIA[0-9A-Z]{16}/g, '[REDACTED]');
  replaceLiteral(/AIza[A-Za-z0-9_-]{20,}/g, '[REDACTED]');
  replaceLiteral(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED]');

  // 2) 键值型敏感信息（JSON / Header / QueryString / 环境变量，含带引号键与带引号值）
  text = text.replace(
    SENSITIVE_ASSIGNMENT_RE,
    (
      _match: string,
      key: string,
      keyQuote: string,
      separator: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
    ) => {
      count += 1;
      if (doubleQuoted !== undefined) {
        return `${key}${keyQuote}${separator}"[REDACTED]"`;
      }
      if (singleQuoted !== undefined) {
        return `${key}${keyQuote}${separator}'[REDACTED]'`;
      }
      return `${key}${keyQuote}${separator}[REDACTED]`;
    },
  );

  // 3) URL userinfo 脱敏：scheme://user:pass@host -> scheme://<USER>:[REDACTED]@host
  if (text.includes('://')) {
    text = text.replace(
      /([a-z][a-z0-9+.-]{0,31}:\/\/)([^:@\s/]+):([^@\s/]+)@/gi,
      (_match, scheme: string) => {
        count += 1;
        return `${scheme}<USER>:[REDACTED]@`;
      },
    );
  }

  // 4) 本地用户名路径脱敏（Windows 不区分大小写，用户名段允许含空格）
  text = text.replace(
    /([A-Za-z]:[\\/]+users[\\/]+)(?!<USER>)([^\\/\r\n"']+)/gi,
    (_match, prefix: string) => {
      count += 1;
      return `${prefix}<USER>`;
    },
  );
  text = text.replace(/\/Users\/(?!<USER>)([^/\s"']+)/g, () => {
    count += 1;
    return '/Users/<USER>';
  });
  text = text.replace(/\/home\/(?!<USER>)([^/\s"']+)/g, () => {
    count += 1;
    return '/home/<USER>';
  });

  // 5) 非环回 IPv4 地址脱敏（保留 127.0.0.1 与 0.0.0.0；先于 IPv6 处理以免切断 IPv4 映射地址）
  text = text.replace(
    /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g,
    (match, a: string, b: string, c: string, d: string) => {
      const parts = [a, b, c, d].map((part) => Number(part));
      if (parts.some((part) => part > 255)) return match;
      if (match === '127.0.0.1' || match === '0.0.0.0') return match;
      count += 1;
      return '<IP>';
    },
  );

  // 6) 非环回 IPv6 地址脱敏（保留 ::1）
  text = text.replace(IPV6_RE, (match) => {
    const normalized = match.toLowerCase();
    if (normalized === '::1' || normalized === '::') return match;
    count += 1;
    return '<IP>';
  });

  return { text, count };
}

/** 脱敏文本中的 API Key / Token、URL userinfo、本地用户名路径与非环回 IPv4/IPv6 地址（纯函数） */
export function redactSensitiveText(text: string): string {
  return redactWithCount(text).text;
}

export interface BugReportDraftResult {
  title: string;
  markdown: string;
  githubIssueUrl?: string;
  redactedCount: number;
}

const MAX_ISSUE_BODY_CHARS = 1600;
const ISSUE_BODY_TRUNCATION_SUFFIX = '\n...(已截断)';

/**
 * 校验并规范化 repoUrl：仅允许 http: / https: 协议，拒绝 javascript: 等危险协议；
 * 失败返回 undefined。
 */
function normalizeAllowedRepoUrl(rawRepo: string): string | undefined {
  try {
    const parsed = new URL(rawRepo);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    parsed.pathname = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');
    parsed.search = '';
    parsed.hash = '';
    parsed.username = '';
    parsed.password = '';
    const base = parsed.toString().replace(/\/+$/, '');
    return base || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 生成已脱敏的结构化缺陷反馈 Markdown，并在提供 repoUrl 时拼接安全的 GitHub Issue 新建链接。
 */
export function buildBugReportDraft(params: {
  version: string;
  title?: string;
  notes?: string;
  repoUrl?: string;
  adapters: AdapterProbeStatus[];
  pipelineDigest?: string;
  recentErrors?: string[];
  evalAlerts?: string[];
}): BugReportDraftResult {
  let redactedCount = 0;
  const redact = (input: string): string => {
    const result = redactWithCount(input);
    redactedCount += result.count;
    return result.text;
  };

  const version = redact(params.version);
  const titleInput = params.title?.trim();
  const rawTitle = titleInput
    ? titleInput
    : `AgentSidecar v${version} 版本问题反馈`;
  const title = redact(rawTitle);
  const notesInput = params.notes?.trim();
  const notes = notesInput ? redact(notesInput) : '';
  const digestInput = params.pipelineDigest?.trim();
  const pipelineDigest = digestInput ? redact(digestInput) : '';
  const recentErrors = (params.recentErrors ?? []).map((item) => redact(item));
  const evalAlerts = (params.evalAlerts ?? []).map((item) => redact(item));

  const adapterLines = (params.adapters ?? []).map((adapter) => {
    const availability = adapter.available ? '可用' : '不可用';
    const registration = adapter.registered ? '已注册' : '未注册';
    const displayName = redact(adapter.displayName);
    const adapterId = redact(adapter.id);
    const extras: string[] = [];
    if (adapter.resolvedPath) {
      extras.push(`路径: ${redact(adapter.resolvedPath)}`);
    }
    if (adapter.reason) {
      extras.push(`说明: ${redact(adapter.reason)}`);
    }
    const suffix = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
    return `- ${displayName} (${adapterId}) · ${adapter.executionMode} · ${availability} · ${registration}${suffix}`;
  });

  const sections: string[] = [];
  sections.push(`# ${title}`);
  sections.push(
    [
      '## 环境信息',
      `- 产品版本：AgentSidecar v${version}`,
      `- 操作系统：${os.type()} ${os.release()} (${os.arch()})`,
      `- Node.js：${process.version}`,
      `- 运行平台：${process.platform}`,
    ].join('\n'),
  );
  sections.push(
    [
      '## 本机适配器状态',
      ...(adapterLines.length > 0
        ? adapterLines
        : ['- （未提供适配器探测结果）']),
    ].join('\n'),
  );

  const pipelineLines: string[] = ['## 流水线与测评告警'];
  if (pipelineDigest) {
    pipelineLines.push('### 流水线摘要', pipelineDigest);
  }
  if (evalAlerts.length > 0) {
    pipelineLines.push(
      '### 测评告警',
      ...evalAlerts.map((item) => `- ${item}`),
    );
  }
  if (!pipelineDigest && evalAlerts.length === 0) {
    pipelineLines.push('- （无流水线摘要与测评告警）');
  }
  sections.push(pipelineLines.join('\n'));

  sections.push(
    [
      '## 脱敏错误日志',
      ...(recentErrors.length > 0
        ? recentErrors.map((item) => `- ${item}`)
        : ['- （无近期错误日志）']),
    ].join('\n'),
  );

  sections.push(
    ['## 用户补充描述', notes || '（未填写）'].join('\n'),
  );

  sections.push(
    [
      '## 提交与自愈流程提示',
      '- 以上内容已自动脱敏（API Key / Token、本地用户名路径、非环回 IP）。',
      '- 提交 Issue 后，可将 Issue 链接交给 AgentSidecar 自愈流水线，自动起草 Draft PR 修复。',
      '- 如涉及私有仓库或凭据，请在提交前再次人工确认。',
    ].join('\n'),
  );

  const markdown = sections.join('\n\n');

  let githubIssueUrl: string | undefined;
  const rawRepo = params.repoUrl?.trim();
  if (rawRepo) {
    const cleanRepo = normalizeAllowedRepoUrl(rawRepo);
    if (cleanRepo) {
      const bodyForUrl =
        markdown.length > MAX_ISSUE_BODY_CHARS
          ? markdown.slice(
              0,
              MAX_ISSUE_BODY_CHARS - ISSUE_BODY_TRUNCATION_SUFFIX.length,
            ) + ISSUE_BODY_TRUNCATION_SUFFIX
          : markdown;
      githubIssueUrl = `${cleanRepo}/issues/new?title=${encodeURIComponent(
        title,
      )}&body=${encodeURIComponent(bodyForUrl)}`;
    }
  }

  return {
    title,
    markdown,
    ...(githubIssueUrl ? { githubIssueUrl } : {}),
    redactedCount,
  };
}
