/**
 * v2.3.0 总控台「本机 Agent」Tab 子模块（从 ui/GlobalConsole.tsx 拆出，0 行为变更）：
 * 已安装/未安装 CLI 矩阵、一键复制官方安装命令、一键注册常见 CLI 与自定义 CLI 表单、
 * 以及 Codex 右侧同屏跟随地址一键复制条。
 */
import React, { useMemo } from 'react';
import type {
  AdapterProbeStatus,
  CliOutputParserKind,
  CostTier,
  CustomCliSpec,
  GlobalOverviewPayload,
  OpenAiCompatSpec,
} from '../../src/shared/types.js';
import type { WorkbenchTransport } from '../transport.js';
import { copyTextToClipboard } from '../clipboard.js';
import { COST_TIERS, formatDateTime, normalizeRetentionClient } from './shared.js';

const PARSERS: Array<[CliOutputParserKind, string]> = [
  ['reasonix-stream', 'reasonix-stream（Reasonix 流式）'],
  ['codex-json', 'codex-json（Codex JSON 行）'],
  ['dsh-line', 'dsh-line（DeepSeek Harness 行）'],
  ['plain-text', 'plain-text（纯文本）'],
];

const CAPABILITY_LABELS: Array<[keyof AdapterProbeStatus['capabilities'], string]> = [
  ['streaming', '流式'],
  ['resume', '续跑'],
  ['review', '审核'],
  ['metrics', '指标'],
  ['thinking', '思考'],
];

const BUILTIN_ADAPTER_IDS = new Set([
  'reasonix',
  'codex',
  'dsh',
  'host-delegated',
  'openai-compat',
]);

/** v2.0.0：Codex 右侧同屏自动跟随地址（贴入 Codex 桌面端右侧新标签页 URL） */
export const CODEX_FOLLOW_URL = 'http://127.0.0.1:3777/?host=codex&follow=1';

/** v2.0.0：常见本机 CLI 官方安装命令兜底（后端 installHint 优先） */
const FALLBACK_CLI_INSTALL_HINTS: Record<string, string> = {
  codex: 'npm i -g @openai/codex',
  claude: 'npm i -g @anthropic-ai/claude-code',
  gemini: 'npm i -g @google/gemini-cli',
  opencode: 'npm i -g opencode-ai',
  pi: 'npm i -g @mariozechner/pi-coding-agent',
  dsh: '请按 DeepSeek Harness 官方文档安装 dsh CLI，并确保 dsh 已加入 PATH',
  reasonix: '请按 Reasonix 官方文档安装 reasonix CLI，并确保 reasonix 已加入 PATH',
};

/** v2.0.0：常见 CLI 别名 → 官方安装命令兜底 */
const CLI_ALIAS_INSTALL_HINTS: Record<string, string> = {
  'claude-code': 'npm i -g @anthropic-ai/claude-code',
  'gemini-cli': 'npm i -g @google/gemini-cli',
  'opencode-cli': 'npm i -g opencode-ai',
  'pi-cli': 'npm i -g @mariozechner/pi-coding-agent',
  'deepseek-harness':
    '请按 DeepSeek Harness 官方文档安装 dsh CLI，并确保 dsh 已加入 PATH',
  deepseek:
    '请按 DeepSeek Harness 官方文档安装 dsh CLI，并确保 dsh 已加入 PATH',
};

/** 判断是否为外部 CLI 适配器（排除宿主托管与 OpenAI 兼容 API） */
function isExternalCliAdapter(adapter: {
  id: string;
  executionMode?: string;
}): boolean {
  const id = (adapter.id ?? '').trim().toLowerCase();
  if (!id) return false;
  if (id === 'host-delegated' || id === 'openai-compat') return false;
  if (adapter.executionMode && adapter.executionMode !== 'local') return false;
  return true;
}

/** 解析 CLI 官方安装命令：优先后端 installHint，其次内置常见 CLI 兜底 */
export function resolveCliInstallHint(adapter: {
  id: string;
  installHint?: string;
}): string {
  const raw =
    typeof adapter.installHint === 'string' ? adapter.installHint.trim() : '';
  if (raw) return raw;
  const key = (adapter.id ?? '').trim().toLowerCase();
  return FALLBACK_CLI_INSTALL_HINTS[key] ?? CLI_ALIAS_INSTALL_HINTS[key] ?? '';
}

const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export interface DisplayAdapter extends AdapterProbeStatus {
  removable?: boolean;
  note?: string;
  /** v2.0.0：后端下发的官方安装命令（未安装时展示并支持一键复制） */
  installHint?: string;
  /** v2.0.0：OpenAI 兼容 API 等非本机 CLI 适配器（不展示已安装/未安装 CLI 徽标） */
  notCli?: boolean;
}

export interface CliFormState {
  id: string;
  displayName: string;
  command: string;
  argsTemplate: string;
  parser: CliOutputParserKind;
  defaultModel: string;
  costTier: CostTier;
}

export interface ApiFormState {
  id: string;
  displayName: string;
  model: string;
  costTier: CostTier;
  baseUrlEnv: string;
  baseUrl: string;
  apiKeyEnv: string;
}

export const EMPTY_CLI_FORM: CliFormState = {
  id: '',
  displayName: '',
  command: '',
  argsTemplate: '',
  parser: 'plain-text',
  defaultModel: '',
  costTier: 'standard',
};

export const EMPTY_API_FORM: ApiFormState = {
  id: '',
  displayName: '',
  model: '',
  costTier: 'standard',
  baseUrlEnv: 'OPENAI_BASE_URL',
  baseUrl: '',
  apiKeyEnv: 'OPENAI_API_KEY',
};

/** 由总控概览构建本机 Agent 展示矩阵（含已注册适配器、自定义 CLI、OpenAI 兼容 API） */
export function computeAgentItems(
  overview: GlobalOverviewPayload | null,
): DisplayAdapter[] {
  const adapters = overview?.adapters ?? [];
  const customClis = overview?.config?.customClis ?? [];
  const openAiAgents = overview?.config?.openaiCompatAgents ?? [];
  const list: DisplayAdapter[] = adapters.map((adapter) => ({
    ...adapter,
    removable: !BUILTIN_ADAPTER_IDS.has(adapter.id),
  }));
  const known = new Set(list.map((item) => item.id));
  for (const cli of customClis) {
    if (known.has(cli.id)) continue;
    known.add(cli.id);
    list.push({
      id: cli.id,
      displayName: cli.displayName || cli.id,
      executionMode: 'local',
      available: false,
      reason: '已持久化配置，等待下次探测确认可执行文件',
      registered: true,
      capabilities: {
        streaming: true,
        resume: Boolean(cli.resumeArgsTemplate?.length),
        review: false,
        metrics: true,
        thinking: cli.parser !== 'plain-text',
      },
      removable: true,
      note: `命令：${cli.command}`,
    });
  }
  for (const spec of openAiAgents) {
    if (known.has(spec.id)) continue;
    known.add(spec.id);
    list.push({
      id: spec.id,
      displayName: `${spec.displayName} · ${spec.model}`,
      executionMode: 'local',
      available: true,
      reason: `OpenAI 兼容 API · 密钥环境变量 ${spec.apiKeyEnv}`,
      registered: true,
      capabilities: {
        streaming: true,
        resume: false,
        review: true,
        metrics: true,
        thinking: true,
      },
      removable: true,
      note: `Base URL 环境变量：${spec.baseUrlEnv}${
        spec.baseUrl ? ` · ${spec.baseUrl}` : ''
      }`,
      notCli: true,
    });
  }
  return list;
}

/** v2.0.0：复制 Codex 右侧同屏自动跟随地址 */
export function CodexFollowCopyBar({
  notify,
}: {
  notify: (msg: string) => void;
}): React.ReactElement {
  return (
    <div className="gc-follow-copy-bar" role="note">
      <div className="gc-follow-copy-text">
        <strong>Codex 右侧同屏跟随</strong>
        <span className="gc-muted">
          贴入 Codex 桌面端右侧新标签页 URL 即可同屏自动跟随
        </span>
      </div>
      <button
        type="button"
        className="gc-follow-copy-btn"
        title={CODEX_FOLLOW_URL}
        onClick={() => {
          void copyTextToClipboard(CODEX_FOLLOW_URL)
            .then((ok) =>
              notify(
                ok
                  ? '已复制 Codex 同屏跟随地址'
                  : '复制失败，请手动复制跟随地址',
              ),
            )
            .catch(() => notify('复制失败，请手动复制跟随地址'));
        }}
      >
        ⧉ 复制 Codex 同屏跟随地址
      </button>
    </div>
  );
}

export interface LocalAdaptersTabProps {
  overview: GlobalOverviewPayload | null;
  transport: WorkbenchTransport | null;
  busyKey: string;
  setBusyKey: React.Dispatch<React.SetStateAction<string>>;
  notify: (msg: string) => void;
  applyOverview: (
    ov: GlobalOverviewPayload,
    opts?: { forceSettings?: boolean; forceProfiles?: boolean },
  ) => void;
  onProbe: () => void;
  /* 本机 Agent Tab 跨页签保留的草稿状态（由总控壳层持有） */
  agentFormOpen: boolean;
  setAgentFormOpen: React.Dispatch<React.SetStateAction<boolean>>;
  agentFormMode: 'cli' | 'openai-compat';
  setAgentFormMode: React.Dispatch<React.SetStateAction<'cli' | 'openai-compat'>>;
  cliForm: CliFormState;
  setCliForm: React.Dispatch<React.SetStateAction<CliFormState>>;
  apiForm: ApiFormState;
  setApiForm: React.Dispatch<React.SetStateAction<ApiFormState>>;
  pendingRemoveAgentId: string;
  setPendingRemoveAgentId: React.Dispatch<React.SetStateAction<string>>;
}

export function LocalAdaptersTab({
  overview,
  transport,
  busyKey,
  setBusyKey,
  notify,
  applyOverview,
  onProbe,
  agentFormOpen,
  setAgentFormOpen,
  agentFormMode,
  setAgentFormMode,
  cliForm,
  setCliForm,
  apiForm,
  setApiForm,
  pendingRemoveAgentId,
  setPendingRemoveAgentId,
}: LocalAdaptersTabProps): React.ReactElement {
  const agentItems = useMemo<DisplayAdapter[]>(
    () => computeAgentItems(overview),
    [overview],
  );

  const registeredAgents = useMemo(
    () => agentItems.filter((item) => item.registered),
    [agentItems],
  );
  const candidateAgents = useMemo(
    () => agentItems.filter((item) => !item.registered),
    [agentItems],
  );
  const availableCandidates = useMemo(
    () => candidateAgents.filter((item) => item.available),
    [candidateAgents],
  );

  const handleQuickRegisterCli = async (candidate: AdapterProbeStatus) => {
    if (!transport) return;
    setBusyKey(`quick-register:${candidate.id}`);
    try {
      const ov = await transport.registerGlobalAgent({
        kind: 'cli-quick',
        id: candidate.id,
      });
      applyOverview(ov, {});
      notify(
        `已自动接入 ${candidate.displayName}（免填参数，即刻可用）`,
      );
    } catch (err) {
      notify(
        `一键接入 ${candidate.displayName} 失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleRemoveAgent = async (id: string) => {
    if (!transport) return;
    setBusyKey(`remove-agent:${id}`);
    try {
      const ov = await transport.removeAgent(id);
      applyOverview(ov, {});
      setPendingRemoveAgentId('');
      notify(`已删除自定义 Agent：${id}`);
    } catch (err) {
      notify(`删除 Agent 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleRegisterCli = async () => {
    if (!transport) return;
    const id = cliForm.id.trim();
    const displayName = cliForm.displayName.trim() || id;
    const command = cliForm.command.trim();
    const argsTemplate = cliForm.argsTemplate
      .split(/\r?\n|\s+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!AGENT_ID_RE.test(id)) {
      notify(
        'CLI Agent ID 必须为小写字母开头，仅含小写字母、数字与短横线（2~40 位）',
      );
      return;
    }
    if (!command) {
      notify('请填写可执行命令');
      return;
    }
    if (argsTemplate.length === 0) {
      notify(
        '参数模板不能为空：每行或空格分隔一个参数，支持 {cwd}/{model}/{prompt}/{sessionId}',
      );
      return;
    }
    const cli: CustomCliSpec = {
      id,
      displayName,
      command,
      argsTemplate,
      parser: cliForm.parser,
    };
    const payload: Record<string, unknown> = {
      kind: 'cli',
      cli,
      costTier: cliForm.costTier,
    };
    const defaultModel = cliForm.defaultModel.trim();
    if (defaultModel) payload.defaultModel = defaultModel;

    setBusyKey('register-agent');
    try {
      const ov = await transport.registerAgent(payload);
      applyOverview(ov, {});
      setCliForm(EMPTY_CLI_FORM);
      setAgentFormOpen(false);
      notify(`已接入本机 CLI：${displayName}，可在「拼法与角色」为阶段指定角色`);
    } catch (err) {
      notify(`接入本机 CLI 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleRegisterApi = async () => {
    if (!transport) return;
    const id = apiForm.id.trim();
    const displayName = apiForm.displayName.trim();
    const model = apiForm.model.trim();
    const baseUrlEnv = apiForm.baseUrlEnv.trim();
    const apiKeyEnv = apiForm.apiKeyEnv.trim();
    const baseUrl = apiForm.baseUrl.trim();
    if (!AGENT_ID_RE.test(id)) {
      notify(
        'OpenAI 兼容 Agent ID 必须为小写字母开头，仅含小写字母、数字与短横线（2~40 位）',
      );
      return;
    }
    if (!displayName) {
      notify('请填写显示名');
      return;
    }
    if (!model) {
      notify('请填写模型名');
      return;
    }
    if (!ENV_NAME_RE.test(baseUrlEnv)) {
      notify('Base URL 环境变量名必须是大写字母开头，仅含大写字母、数字与下划线');
      return;
    }
    if (!ENV_NAME_RE.test(apiKeyEnv)) {
      notify('API Key 环境变量名必须是大写字母开头，仅含大写字母、数字与下划线');
      return;
    }
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      notify('非敏感 Base URL 仅允许 http:// 或 https:// 协议');
      return;
    }
    const spec: OpenAiCompatSpec = {
      id,
      displayName,
      model,
      costTier: apiForm.costTier,
      baseUrlEnv,
      apiKeyEnv,
      ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
    };
    setBusyKey('register-agent');
    try {
      const ov = await transport.registerAgent({ kind: 'openai-compat', spec });
      applyOverview(ov, {});
      setApiForm(EMPTY_API_FORM);
      setAgentFormOpen(false);
      notify(`已接入 OpenAI 兼容 Agent：${displayName}（${model}）`);
    } catch (err) {
      notify(
        `接入 OpenAI 兼容 Agent 失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyKey('');
    }
  };

  /** v2.0.0：一键复制未安装 CLI 的官方安装命令 */
  const copyInstallHint = async (hint: string) => {
    const text = (hint ?? '').trim();
    if (!text) return;
    let copied = false;
    try {
      copied = await copyTextToClipboard(text);
    } catch {
      copied = false;
    }
    notify(
      copied ? `已复制安装命令：${text}` : '复制失败，请手动复制安装命令',
    );
  };

  const renderCliForm = () => (
    <div className="gc-form-wrap">
      <div className="gc-form-grid">
        <label className="gc-field">
          <span>ID</span>
          <input
            value={cliForm.id}
            placeholder="例如 my-cli"
            onChange={(e) => setCliForm((prev) => ({ ...prev, id: e.target.value }))}
          />
        </label>
        <label className="gc-field">
          <span>显示名</span>
          <input
            value={cliForm.displayName}
            placeholder="My CLI"
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, displayName: e.target.value }))
            }
          />
        </label>
        <label className="gc-field gc-field-wide">
          <span>可执行命令</span>
          <input
            value={cliForm.command}
            placeholder="my-cli 或绝对路径"
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, command: e.target.value }))
            }
          />
        </label>
        <label className="gc-field gc-field-wide">
          <span>
            参数模板
            <em>每行或空格分隔一个参数，支持 {'{cwd} {model} {prompt} {sessionId}'}</em>
          </span>
          <textarea
            rows={3}
            value={cliForm.argsTemplate}
            placeholder={'--prompt\n{prompt}'}
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, argsTemplate: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>输出解析器</span>
          <select
            value={cliForm.parser}
            onChange={(e) =>
              setCliForm((prev) => ({
                ...prev,
                parser: e.target.value as CliOutputParserKind,
              }))
            }
          >
            {PARSERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="gc-field">
          <span>默认模型</span>
          <input
            value={cliForm.defaultModel}
            placeholder="default"
            onChange={(e) =>
              setCliForm((prev) => ({ ...prev, defaultModel: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>成本档位</span>
          <select
            value={cliForm.costTier}
            onChange={(e) =>
              setCliForm((prev) => ({
                ...prev,
                costTier: e.target.value as CostTier,
              }))
            }
          >
            {COST_TIERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div className="gc-field gc-form-actions">
          <span className="spacer" />
          <button
            type="button"
            className="primary"
            disabled={busyKey === 'register-agent'}
            onClick={() => void handleRegisterCli()}
          >
            {busyKey === 'register-agent' ? '接入中...' : '接入本机 CLI'}
          </button>
        </div>
      </div>
      <div className="gc-field-hint">
        ID 需为小写字母开头、仅含小写字母/数字/短横线（2~40 位）；接入后可在「拼法与角色」为阶段指定角色。
      </div>
    </div>
  );

  const renderApiForm = () => (
    <div className="gc-form-wrap">
      <div className="gc-form-grid">
        <label className="gc-field">
          <span>ID</span>
          <input
            value={apiForm.id}
            placeholder="例如 my-api"
            onChange={(e) => setApiForm((prev) => ({ ...prev, id: e.target.value }))}
          />
        </label>
        <label className="gc-field">
          <span>显示名</span>
          <input
            value={apiForm.displayName}
            placeholder="My API Agent"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, displayName: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>模型名</span>
          <input
            value={apiForm.model}
            placeholder="grok-3"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, model: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>成本档位</span>
          <select
            value={apiForm.costTier}
            onChange={(e) =>
              setApiForm((prev) => ({
                ...prev,
                costTier: e.target.value as CostTier,
              }))
            }
          >
            {COST_TIERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="gc-field">
          <span>Base URL 环境变量名</span>
          <input
            value={apiForm.baseUrlEnv}
            placeholder="OPENAI_BASE_URL"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, baseUrlEnv: e.target.value }))
            }
          />
        </label>
        <label className="gc-field">
          <span>非敏感 Base URL（可选）</span>
          <input
            value={apiForm.baseUrl}
            placeholder="https://api.example.com/v1"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, baseUrl: e.target.value }))
            }
          />
        </label>
        <label className="gc-field gc-field-wide">
          <span>API Key 环境变量名</span>
          <input
            value={apiForm.apiKeyEnv}
            placeholder="OPENAI_API_KEY"
            onChange={(e) =>
              setApiForm((prev) => ({ ...prev, apiKeyEnv: e.target.value }))
            }
          />
        </label>
        <div className="gc-field gc-form-actions">
          <span className="spacer" />
          <button
            type="button"
            className="primary"
            disabled={busyKey === 'register-agent'}
            onClick={() => void handleRegisterApi()}
          >
            {busyKey === 'register-agent' ? '接入中...' : '接入 OpenAI 兼容 API'}
          </button>
        </div>
      </div>
      <div className="gc-field-hint gc-secret-hint">
        API Key 仅保存环境变量名，绝不明文落盘密钥；Base URL 环境变量名同样只填写变量名。
      </div>
    </div>
  );

  const retention = normalizeRetentionClient(overview?.config?.retention);
  const lastProbeAt = retention.lastProbeAt;
  const autoProbeText =
    retention.autoProbeHours > 0
      ? `每 ${retention.autoProbeHours} 小时自动探测`
      : '自动探测已关闭';
  return (
    <div className="gc-tab-panel">
      <div className="gc-card gc-agent-top">
        <div>
          <div className="gc-card-title">本机 Agent 自动发现</div>
          <div className="gc-card-desc">
            上次探测：{formatDateTime(lastProbeAt)} · {autoProbeText}
          </div>
        </div>
        <button
          type="button"
          disabled={busyKey === 'probe'}
          onClick={onProbe}
          title="忽略低频缓存，立即扫描本机 CLI 与候选适配器"
        >
          {busyKey === 'probe' ? '识别中...' : '立即识别本机 Agent'}
        </button>
      </div>

      {availableCandidates.length > 0 && (
        <div className="gc-agent-highlight" role="status">
          <div className="gc-agent-highlight-title">
            发现 {availableCandidates.length} 个本机 CLI 可一键接入
          </div>
          <div className="gc-agent-highlight-list">
            {availableCandidates.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className="gc-candidate-quick"
                disabled={busyKey === `quick-register:${candidate.id}`}
                title={candidate.resolvedPath ?? candidate.reason}
                onClick={() => void handleQuickRegisterCli(candidate)}
              >
                {busyKey === `quick-register:${candidate.id}`
                  ? '接入中...'
                  : `一键接入 ${candidate.displayName}`}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="gc-section-head">
        <h3>已接入适配器（{registeredAgents.length}）</h3>
        <span className="gc-muted">
          绿=已安装可用 · 琥珀=未安装（附官方安装命令） · 真实路径 · 能力标签
        </span>
      </div>
      {registeredAgents.length === 0 ? (
        <div className="gc-empty">尚未接入任何适配器。</div>
      ) : (
        <div className="gc-agent-grid">
          {registeredAgents.map((adapter) => {
            const cliAdapter =
              !adapter.notCli && isExternalCliAdapter(adapter);
            const installHint = cliAdapter
              ? resolveCliInstallHint(adapter)
              : '';
            const showMissing = cliAdapter && !adapter.available;
            const statusClass = adapter.available
              ? 'ok'
              : showMissing
                ? 'missing'
                : 'fail';
            return (
            <div className="gc-agent-card" key={adapter.id}>
              <div className="gc-agent-card-head">
                <span
                  className={`gc-status-light ${statusClass}`}
                  title={
                    adapter.available
                      ? '本机可用'
                      : showMissing
                        ? '本机未安装'
                        : '本机不可用'
                  }
                />
                <strong className="gc-agent-name" title={adapter.displayName}>
                  {adapter.displayName}
                </strong>
                <span className="badge">{adapter.id}</span>
                {cliAdapter && adapter.available && (
                  <span className="gc-cli-state-badge installed">已安装</span>
                )}
                {showMissing && (
                  <span className="gc-cli-state-badge missing">未安装</span>
                )}
                <span className="spacer" />
                {adapter.removable &&
                  (pendingRemoveAgentId === adapter.id ? (
                    <span className="gc-inline-confirm">
                      <button
                        type="button"
                        className="warn"
                        disabled={busyKey === `remove-agent:${adapter.id}`}
                        onClick={() => void handleRemoveAgent(adapter.id)}
                      >
                        {busyKey === `remove-agent:${adapter.id}`
                          ? '删除中...'
                          : '确认删除'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingRemoveAgentId('')}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="gc-ghost-danger"
                      disabled={Boolean(busyKey)}
                      onClick={() => setPendingRemoveAgentId(adapter.id)}
                      title="删除自定义 Agent（内置核心适配器受保护）"
                    >
                      删除
                    </button>
                  ))}
              </div>
              <div
                className="gc-agent-path gc-mono"
                title={adapter.resolvedPath ?? adapter.reason}
              >
                {adapter.available
                  ? adapter.resolvedPath ??
                    adapter.reason ??
                    '本机可用'
                  : adapter.resolvedPath ??
                    adapter.reason ??
                    (showMissing ? '未在本机 PATH 中找到可执行文件' : '不可用')}
              </div>
              {showMissing && installHint && (
                <div className="gc-install-hint">
                  <span className="gc-install-hint-label">安装命令</span>
                  <code className="gc-install-hint-code" title={installHint}>
                    {installHint}
                  </code>
                  <button
                    type="button"
                    className="gc-copy-install-btn"
                    title="一键复制官方安装命令"
                    onClick={() => void copyInstallHint(installHint)}
                  >
                    ⧉ 复制安装命令
                  </button>
                </div>
              )}
              <div className="gc-agent-caps">
                {CAPABILITY_LABELS.filter(([key]) => adapter.capabilities[key]).map(
                  ([key, label]) => (
                    <span key={key} className="gc-cap">
                      {label}
                    </span>
                  ),
                )}
                {CAPABILITY_LABELS.every(([key]) => !adapter.capabilities[key]) && (
                  <span className="gc-cap off">无特殊能力</span>
                )}
              </div>
              {adapter.note && <div className="gc-agent-note">{adapter.note}</div>}
            </div>
            );
          })}
        </div>
      )}

      <div className="gc-section-head">
        <h3>本机发现候选（未接入，{candidateAgents.length}）</h3>
        <span className="gc-muted">
          已探测到的常见 CLI：已安装可一键接入 / 未安装可直接复制官方安装命令
        </span>
      </div>
      {candidateAgents.length === 0 ? (
        <div className="gc-empty">未发现待接入候选 CLI。</div>
      ) : (
        <div className="gc-agent-grid">
          {candidateAgents.map((candidate) => {
            const cliAdapter = isExternalCliAdapter(candidate);
            const installHint = cliAdapter
              ? resolveCliInstallHint(candidate)
              : '';
            const showMissing = cliAdapter && !candidate.available;
            return (
            <div
              className={`gc-agent-card ${candidate.available ? '' : 'muted'}`}
              key={candidate.id}
            >
              <div className="gc-agent-card-head">
                <span
                  className={`gc-status-light ${
                    candidate.available
                      ? 'ok'
                      : showMissing
                        ? 'missing'
                        : 'fail'
                  }`}
                  title={candidate.available ? '本机已安装' : '本机未找到'}
                />
                <strong className="gc-agent-name">{candidate.displayName}</strong>
                <span className="badge">{candidate.id}</span>
                {candidate.available ? (
                  <span className="gc-cli-state-badge installed">已安装</span>
                ) : showMissing ? (
                  <span className="gc-cli-state-badge missing">未安装</span>
                ) : null}
                <span className="spacer" />
                {candidate.available && (
                  <button
                    type="button"
                    disabled={busyKey === `quick-register:${candidate.id}`}
                    onClick={() => void handleQuickRegisterCli(candidate)}
                    title="免填参数，自动使用内置配方接入该 CLI"
                  >
                    {busyKey === `quick-register:${candidate.id}`
                      ? '接入中...'
                      : '一键接入'}
                  </button>
                )}
              </div>
              <div
                className="gc-agent-path gc-mono"
                title={candidate.resolvedPath ?? candidate.reason}
              >
                {candidate.available
                  ? candidate.resolvedPath ?? candidate.reason ?? ''
                  : candidate.reason ??
                    (showMissing ? '未在本机 PATH 中找到可执行文件' : '')}
              </div>
              {showMissing && installHint && (
                <div className="gc-install-hint">
                  <span className="gc-install-hint-label">安装命令</span>
                  <code className="gc-install-hint-code" title={installHint}>
                    {installHint}
                  </code>
                  <button
                    type="button"
                    className="gc-copy-install-btn"
                    title="一键复制官方安装命令"
                    onClick={() => void copyInstallHint(installHint)}
                  >
                    ⧉ 复制安装命令
                  </button>
                </div>
              )}
            </div>
            );
          })}
        </div>
      )}

      <div className="gc-card gc-add-agent-card">
        <button
          type="button"
          className="gc-add-toggle"
          aria-expanded={agentFormOpen}
          onClick={() => setAgentFormOpen((open) => !open)}
        >
          <span>{agentFormOpen ? '▾' : '▸'}</span>
          <strong>高级：手工接入自定义私有 CLI / OpenAI 兼容 API</strong>
          <span className="gc-muted">
            常见本机 CLI 直接在上方点「一键接入」即可，无需展开
          </span>
        </button>
        {agentFormOpen && (
          <div className="gc-add-form">
            <div className="gc-seg" role="tablist" aria-label="添加 Agent 类型">
              <button
                type="button"
                className={`gc-seg-btn ${agentFormMode === 'cli' ? 'active' : ''}`}
                onClick={() => setAgentFormMode('cli')}
              >
                本机 CLI
              </button>
              <button
                type="button"
                className={`gc-seg-btn ${agentFormMode === 'openai-compat' ? 'active' : ''}`}
                onClick={() => setAgentFormMode('openai-compat')}
              >
                OpenAI 兼容 API
              </button>
            </div>
            {agentFormMode === 'cli' ? renderCliForm() : renderApiForm()}
          </div>
        )}
      </div>
    </div>
  );
}
