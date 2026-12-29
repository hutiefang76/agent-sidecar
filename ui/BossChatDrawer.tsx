import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  BossMessageRecord,
  BossSessionState,
  BossStatus,
  PipelineRecord,
  RoleSpec,
  WorkbenchSnapshot,
} from '../src/shared/types.js';
import { SimpleMarkdown } from './markdown.js';
import { CANONICAL_STATUS_META, normalizeNodeStatus } from './dag-layout.js';
import type { WorkbenchTransport } from './transport.js';

export interface BossChatDrawerProps {
  pipeline?: PipelineRecord;
  boss?: BossSessionState;
  roles: RoleSpec[];
  defaultCwd?: string;
  conversationId?: string;
  readOnly?: boolean;
  transport: WorkbenchTransport | null;
  onBossUpdated: (res: {
    pipelineId: string;
    boss: BossSessionState;
    snapshot?: WorkbenchSnapshot;
  }) => void;
  onOpenSwarm: () => void;
  onSyncHostReview: () => Promise<void>;
  notify: (msg: string) => void;
  /** v1.1.0：无缝内嵌到统一右侧节点详情（去掉重复大标题、紧凑排版） */
  embedded?: boolean;
  /** v1.1.0：仅保留派单 / 终审推送与角色选择（已有内部主 Agent 记录时，统一输入框由节点详情提供） */
  actionsOnly?: boolean;
}

const BOSS_STATUS_LABELS: Record<BossStatus, string> = {
  idle: CANONICAL_STATUS_META.pending.label,
  thinking: CANONICAL_STATUS_META.running.label,
  running_loop: CANONICAL_STATUS_META.running.label,
  needs_host_review: CANONICAL_STATUS_META.waiting_host.label,
  completed: CANONICAL_STATUS_META.completed.label,
};

/** 允许作为内部主 Agent 的角色：只读角色，或显式列出的廉价可执行角色 */
const BOSS_ALLOWED_EXTRA_ROLES = new Set([
  'reviewer-deepseek',
  'reviewer-codex',
  'executor-dsh',
]);

const DEFAULT_BOSS_ROLE_ID = 'reviewer-deepseek';
const HUMAN_CHAT_DISABLED_REASON = '当前角色已配置为禁止人工直聊';

function isBossEligibleRole(role: RoleSpec): boolean {
  return role.permissionMode === 'read-only' || BOSS_ALLOWED_EXTRA_ROLES.has(role.id);
}

function resolveDefaultRoleId(roleOptions: RoleSpec[], preferred?: string): string {
  if (preferred && roleOptions.some((r) => r.id === preferred)) return preferred;
  if (roleOptions.some((r) => r.id === DEFAULT_BOSS_ROLE_ID)) return DEFAULT_BOSS_ROLE_ID;
  return roleOptions[0]?.id ?? DEFAULT_BOSS_ROLE_ID;
}

function bossStatusLabel(status?: BossStatus): string {
  if (!status) return CANONICAL_STATUS_META.pending.label;
  return (
    BOSS_STATUS_LABELS[status] ??
    CANONICAL_STATUS_META[normalizeNodeStatus(status)].label
  );
}

function formatMsgTime(ts?: string): string {
  if (!ts) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts.slice(11, 19);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function abbreviateTitle(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  if (!line) return '内部主 Agent 对话';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/**
 * 内部主 Agent（项目经理-Max）对话室：跳过主 AI 澄清需求、确认方案，
 * 谈妥后一键派发执行 → 0-Token 门禁 → 独立审核 → 打回自修（全程 0 宿主 Token）。
 * v1.1.0：不再使用「内部老大」随意称呼；支持 embedded / actionsOnly 模式无缝融入统一右侧节点详情。
 */
export function BossChatDrawer({
  pipeline,
  boss,
  roles,
  defaultCwd,
  conversationId,
  readOnly = false,
  transport,
  onBossUpdated,
  onOpenSwarm,
  onSyncHostReview,
  notify,
  embedded = false,
  actionsOnly = false,
}: BossChatDrawerProps): React.ReactElement {
  const roleOptions = useMemo(() => {
    const eligible = roles.filter(isBossEligibleRole);
    return eligible.length > 0 ? eligible : roles;
  }, [roles]);

  const [roleId, setRoleId] = useState<string>(() =>
    resolveDefaultRoleId(roleOptions, boss?.roleId),
  );
  const [cwd, setCwd] = useState<string>(() => defaultCwd ?? '');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [syncingReview, setSyncingReview] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  /** 未绑定流水线时首次发消息新建的流水线 ID（父级快照未及时回推时的本地兜底） */
  const [localPipelineId, setLocalPipelineId] = useState('');
  const msgListRef = useRef<HTMLDivElement | null>(null);
  /** 防快速连点重入（state 更新尚未刷新 disabled 前的同帧双击） */
  const inFlightRef = useRef(false);
  /** 上一次已跟随的后端 boss.roleId，避免轮询刷新 roles 时覆盖用户手选角色 */
  const lastBossRoleRef = useRef<string | undefined>(undefined);

  // 同步默认/切换后的内部主 Agent 角色（优先后端 boss.roleId；仅在其变化时跟随）
  useEffect(() => {
    setRoleId((cur) => {
      const preferred = boss?.roleId;
      if (preferred && preferred !== lastBossRoleRef.current) {
        lastBossRoleRef.current = preferred;
        if (roleOptions.some((r) => r.id === preferred)) return preferred;
      }
      if (roleOptions.some((r) => r.id === cur)) return cur;
      return resolveDefaultRoleId(roleOptions, preferred);
    });
  }, [boss?.roleId, roleOptions]);

  // 未绑定流水线时，cwd 默认取最近会话目录（用户已填写时不覆盖）
  useEffect(() => {
    setCwd((cur) => (cur.trim() ? cur : defaultCwd ?? ''));
  }, [defaultCwd]);

  // 切换流水线 / 内部主 Agent 会话时收拢记忆折叠区
  useEffect(() => {
    setMemoryOpen(false);
  }, [boss?.pipelineId]);

  const status: BossStatus = boss?.status ?? 'idle';
  const thinking = status === 'thinking';
  const needsHostReview = status === 'needs_host_review';
  const messages: BossMessageRecord[] = boss?.messages ?? [];
  const boundPipelineId =
    pipeline?.id ?? boss?.pipelineId ?? (localPipelineId || undefined);
  const hasPipeline = Boolean(boundPipelineId);
  const memoryText = boss?.memoryMarkdown?.trim() ?? '';
  const selectedRole = useMemo(
    () => roleOptions.find((role) => role.id === roleId) ?? roleOptions[0],
    [roleOptions, roleId],
  );
  const chatDisabledReason =
    selectedRole?.allowHumanChat === false ? HUMAN_CHAT_DISABLED_REASON : '';

  // 有新消息时自动滚到底部（下一帧再修正一次，兼容 Markdown 高度变化）
  const lastMessageId = messages[messages.length - 1]?.id ?? '';
  useEffect(() => {
    const el = msgListRef.current;
    if (!el) return;
    const scrollToEnd = () => {
      el.scrollTop = el.scrollHeight;
    };
    scrollToEnd();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(scrollToEnd);
    }
  }, [messages.length, lastMessageId]);

  const handleSend = async () => {
    if (chatDisabledReason) {
      notify(chatDisabledReason);
      return;
    }
    const text = draft.trim();
    if (!text) {
      notify('请先输入要告诉内部主 Agent 的内容');
      return;
    }
    if (!transport) {
      notify('尚未连接宿主，无法发送');
      return;
    }
    if (sending || thinking) return;
    if (inFlightRef.current) return;
    const targetCwd = (pipeline?.cwd || cwd.trim() || defaultCwd || '').trim();
    inFlightRef.current = true;
    setSending(true);
    try {
      const res = await transport.chatWithBoss({
        ...(boundPipelineId ? { pipelineId: boundPipelineId } : {}),
        ...(boundPipelineId
          ? {}
          : {
              ...(targetCwd ? { cwd: targetCwd } : {}),
              title: abbreviateTitle(text),
            }),
        message: text,
        ...(roleId ? { roleId } : {}),
        ...(conversationId ? { conversationId } : {}),
      });
      setDraft('');
      setLocalPipelineId(res.pipelineId);
      onBossUpdated(res);
      if (!boundPipelineId) notify('已发给内部主 Agent，并自动新建了流水线');
    } catch (err) {
      notify(`发送给内部主 Agent 失败: ${String(err)}`);
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  };

  const canDispatch =
    hasPipeline &&
    messages.length > 0 &&
    status !== 'running_loop' &&
    status !== 'thinking' &&
    Boolean(transport) &&
    !sending &&
    !chatDisabledReason;

  const handleDispatch = async () => {
    if (chatDisabledReason) {
      notify(chatDisabledReason);
      return;
    }
    if (!transport || !boundPipelineId) {
      notify('尚未绑定流水线，无法派单');
      return;
    }
    if (!canDispatch || dispatching || inFlightRef.current) return;
    inFlightRef.current = true;
    setDispatching(true);
    try {
      const res = await transport.dispatchBossLoop({
        pipelineId: boundPipelineId,
        ...(conversationId ? { conversationId } : {}),
      });
      onBossUpdated(res);
      notify('已确认派单：内部主 Agent 将自动执行 → 门禁 → 审核');
      onOpenSwarm();
    } catch (err) {
      notify(`确认派单失败: ${String(err)}`);
    } finally {
      inFlightRef.current = false;
      setDispatching(false);
    }
  };

  const handleSyncReview = async () => {
    if (syncingReview) return;
    setSyncingReview(true);
    try {
      await onSyncHostReview();
    } catch (err) {
      notify(`交主 AI 终审失败: ${String(err)}`);
    } finally {
      setSyncingReview(false);
    }
  };

  return (
    <section
      className={`boss-panel ${embedded ? 'boss-panel-embedded' : ''} ${
        actionsOnly ? 'boss-panel-actions-only' : ''
      }`}
      aria-label="内部主 Agent 对话（项目经理-Max）"
    >
      <header className="boss-head">
        <div className="boss-head-main">
          <strong className="boss-title">
            🧑‍💼 内部主 Agent · 项目经理-Max（跳过主 AI · 0 宿主 Token）
          </strong>
          <span className={`badge boss-status-badge boss-status-${status}`}>
            {bossStatusLabel(status)}
          </span>
        </div>
        {roleOptions.length > 0 && (
          <select
            className="boss-role-select"
            title="选择内部主 Agent 角色（只读角色，或 reviewer-deepseek / reviewer-codex / executor-dsh）"
            value={roleId}
            disabled={sending}
            onChange={(e) => setRoleId(e.target.value)}
          >
            {roleOptions.map((role) => (
              <option key={role.id} value={role.id}>
                {role.label}
              </option>
            ))}
          </select>
        )}
      </header>

      {chatDisabledReason && (
        <div className="boss-sys-note boss-chat-disabled-hint" role="alert">
          <span className="boss-sys-text">{chatDisabledReason}</span>
        </div>
      )}

      {!actionsOnly && memoryText && (
        <div className="boss-memory">
          <button
            type="button"
            className={`boss-memory-toggle ${memoryOpen ? 'open' : ''}`}
            aria-expanded={memoryOpen}
            title="自动沉淀的需求与进展记忆（boss-memory.md），主 AI 随时可读"
            onClick={() => setMemoryOpen((v) => !v)}
          >
            <span className="ev-chevron" aria-hidden="true">
              {memoryOpen ? '▾' : '▸'}
            </span>
            📝 需求与进展记忆（点击展开 · 主 AI 随时可读）
          </button>
          {memoryOpen && (
            <div className="boss-memory-body">
              <SimpleMarkdown text={boss?.memoryMarkdown ?? ''} />
            </div>
          )}
        </div>
      )}

      {!actionsOnly && (
        <div className="boss-msg-list" ref={msgListRef}>
          {messages.length === 0 ? (
            <div className="boss-empty">
              <div className="boss-empty-title">💬 直接和内部主 Agent 聊</div>
              <div className="boss-empty-desc">
                直接把想法发给内部主 Agent（项目经理-Max），他会帮你澄清需求、确认方案，谈妥后自动派发执行→门禁→审核，全程不烧主 AI 额度。
              </div>
            </div>
          ) : (
            messages.map((msg, idx) => {
              const key = `${msg.id}-${idx}`;
              const time = formatMsgTime(msg.ts);
              if (msg.from === 'system') {
                return (
                  <div key={key} className="boss-sys-note">
                    <span className="boss-sys-text">{msg.text}</span>
                    {time && <span className="boss-msg-time">{time}</span>}
                  </div>
                );
              }
              if (msg.from === 'human') {
                return (
                  <div key={key} className="boss-msg-row human">
                    <div className="boss-bubble-human">
                      <div className="boss-bubble-text">{msg.text}</div>
                      <div className="boss-msg-meta">
                        <span>我</span>
                        {time && <span className="boss-msg-time">{time}</span>}
                      </div>
                    </div>
                  </div>
                );
              }
              return (
                <div key={key} className="boss-msg-row boss">
                  <div className="boss-bubble-boss">
                    <div className="boss-bubble-meta">
                      <span className="boss-msg-src">🧑‍💼 内部主 Agent</span>
                      {msg.dispatched && (
                        <span className="boss-msg-tag">已派单</span>
                      )}
                      {msg.escalatedToHost && (
                        <span className="boss-msg-tag warn">已交主 AI 终审</span>
                      )}
                      {time && <span className="boss-msg-time">{time}</span>}
                    </div>
                    <SimpleMarkdown text={msg.text} />
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {readOnly ? (
        <div className="replay-composer-hint">
          只读查看（历史详情 / 其他宿主会话）：不能向内部主 Agent 发送消息或派单；可查看对话与记忆，或点击顶部返回回到工作台。
        </div>
      ) : (
      <footer className="boss-composer">
        {!actionsOnly && !hasPipeline && (
          <input
            type="text"
            className="boss-cwd-input"
            placeholder="工作目录 cwd（未绑定流水线时用于新建，默认取最近会话目录）"
            value={cwd}
            disabled={sending || Boolean(chatDisabledReason)}
            onChange={(e) => setCwd(e.target.value)}
          />
        )}
        <div className={`boss-composer-box ${actionsOnly ? 'boss-composer-box-actions' : ''}`}>
          {!actionsOnly && (
            <textarea
              className="boss-textarea"
              placeholder="把想法直接发给内部主 Agent，例如：帮我加一个导出 CSV 的功能，先确认方案再开工"
              value={draft}
              disabled={sending || Boolean(chatDisabledReason)}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
          )}
          <div className="boss-actions">
            {!actionsOnly && (
              <>
                <span className="composer-kbd">
                  Ctrl+Enter 发送 · 0 宿主 Token
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  className="primary boss-send-btn"
                  disabled={
                    sending ||
                    thinking ||
                    !draft.trim() ||
                    !transport ||
                    Boolean(chatDisabledReason)
                  }
                  title={
                    chatDisabledReason ||
                    '把消息发给内部主 Agent（思考中时自动防重入）'
                  }
                  onClick={() => void handleSend()}
                >
                  {sending ? '内部主 Agent 思考中...' : '发送给内部主 Agent'}
                </button>
              </>
            )}
            {actionsOnly && <span className="spacer" />}
            <button
              type="button"
              className="boss-dispatch-btn"
              disabled={!canDispatch || dispatching || Boolean(chatDisabledReason)}
              title={
                chatDisabledReason ||
                '确认方案后让内部主 Agent 自动派发执行 → 0-Token 门禁 → 独立审核 → 打回自修'
              }
              onClick={() => void handleDispatch()}
            >
              {dispatching ? '派单中...' : '确认并派单执行'}
            </button>
            <button
              type="button"
              className={`boss-review-btn ${needsHostReview ? 'highlight' : ''}`}
              disabled={syncingReview || !boss}
              title="把含 boss-memory.md 的压缩流水线摘要推回主对话，交主 AI 终审"
              onClick={() => void handleSyncReview()}
            >
              {syncingReview ? '推送中...' : '交主 AI 终审'}
            </button>
          </div>
        </div>
      </footer>
      )}
    </section>
  );
}
