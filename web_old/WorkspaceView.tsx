/**
 * JimuBots v0.8.034 工作区与多会话工作台（WorkspaceView）：
 * - 左栏：项目工作区文件夹树（支持新建空白项目目录 / 绑定本机已有文件夹 / 移除登记不删磁盘）
 *   与归属各工作区的全部对话会话列表（按 workspace 分组、一键在指定工作区新建会话）；
 * - 中右主区：默认「💬 对话会话」主视图（读取 ./api/sessions/:id/messages 并直接绑定工作区发消息续聊）
 *   + 轻量切换「📁 目录文件」（虚拟目录树与只读代码预览）+「🧠 记忆与锁」（蜂群读写锁与语义记忆检索）；
 * - 完整保留全部 data-tour 交互引导锚点与原有 WorkspaceViewProps 向后兼容签名。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import * as sharedUi from '@web/SharedUi';
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** 手机端文件子视图两段切换枚举（向后兼容旧版导出契约）。 */
export type MobileWorkspaceTab = 'tree' | 'preview';

/** 交互引导驱动工作区移动端页签切换指令（向后兼容旧版导出契约）。 */
export interface WorkspaceGuideTabCommand {
  readonly tab: MobileWorkspaceTab;    /** 目标页签（tree 目录树 / preview 预览与记忆） */
  readonly seq: number;                /** 自增指令序号 */
}

/** WorkspaceView 主区顶部轻量标签页枚举。 */
export type WorkspaceMainTab = 'sessions' | 'files' | 'locks';

/** WorkspaceView 组件属性契约。 */
export interface WorkspaceViewProps {
  readonly active: boolean;                                                      /** 当前主模式是否激活 */
  readonly isCompactViewport: boolean;                                           /** 是否为手机端窄屏（< 768px） */
  readonly guideTabCommand?: WorkspaceGuideTabCommand;                           /** 交互引导驱动切页指令 */
  readonly onOpenSession?: (sessionId: string, workspaceName: string) => void;   /** 可选在 Bots 主窗打开会话回调 */
}

/** 归属于工作区的会话列表统一视图条目（融合服务端摘要、本地标题与草稿新会话）。 */
interface WorkspaceSessionListItem {
  readonly id: string;                 /** 会话唯一 ID */
  readonly title: string;              /** 会话显示标题 */
  readonly botId: string;              /** 关联机器人 ID */
  readonly botName: string;            /** 关联机器人显示名称 */
  readonly workspace: string;          /** 绑定工作区名称 */
  readonly state: types.SessionState;  /** 当前运行态 */
  readonly steps: number;              /** 累计推理步数 */
  readonly updatedAt: number;          /** 最近活跃毫秒时间戳 */
  readonly kind?: types.BotSessionKind; /** 会话类型（front / background） */
  readonly channel?: string;           /** 会话来源渠道（如 feishu / http） */
  readonly isDraft: boolean;           /** 是否尚未发送首条消息的本地新建草稿 */
}

/** `GET ./api/sessions/:id/messages` 单条持久化消息结构。 */
interface SessionStoredMessageItem {
  readonly id: string;                                         /** 消息主键 ID */
  readonly sessionId: string;                                  /** 所属会话 ID */
  readonly botId: string;                                      /** 机器人 ID */
  readonly botName: string;                                    /** 机器人显示名 */
  readonly sender: string;                                     /** 发送方标识 */
  readonly from: string;                                       /** 入站来源标识 */
  readonly channel: string;                                    /** 入站渠道标识 */
  readonly workspace: string;                                  /** 生效工作区名称 */
  readonly text: string;                                       /** 用户输入正文 */
  readonly reply: string;                                      /** 助手最终回复文本 */
  readonly status: string;                                     /** 回合结束状态 */
  readonly toolRecords: readonly types.ToolExecutionRecord[];  /** 本轮工具调用与输出记录 */
  readonly createdAt: number;                                  /** 创建毫秒时间戳 */
  readonly updatedAt: number;                                  /** 更新毫秒时间戳 */
}

/** 新建工作区弹窗模式枚举。 */
type AddWorkspaceMode = 'create' | 'bind';

/** 会话运行态展示徽标配置结构。 */
interface SessionStatusBadgeMeta {
  readonly label: string;      /** 中文状态短标签 */
  readonly tagColor: string;   /** AntD Tag 颜色标识 */
  readonly dotClass: string;   /** 侧栏状态圆点修饰类名 */
}

/** 会话状态与展示徽标映射表（遵循 JM003 禁 switch）。 */
const SESSION_STATUS_META: Readonly<Record<types.SessionState, SessionStatusBadgeMeta>> = {
  idle: { label: '待发送', tagColor: 'default', dotClass: 'jb-ws-dot--idle' },
  running: { label: '运行中', tagColor: 'processing', dotClass: 'jb-ws-dot--running' },
  done: { label: '已完成', tagColor: 'success', dotClass: 'jb-ws-dot--done' },
  stopped: { label: '已停止', tagColor: 'warning', dotClass: 'jb-ws-dot--stopped' },
  failed: { label: '已失败', tagColor: 'error', dotClass: 'jb-ws-dot--failed' },
};

/** 合法工作区名称约束正则（与服务端 Checks.SAFE_WORKSPACE_NAME 对齐）。 */
const SAFE_WORKSPACE_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/u;

/** 隔离作用域内联样式表（完全基于 --jb-* CSS 变量，兼容全部 4 套内建与自定义主题）。 */
const WORKSPACE_SCOPED_CSS = `
.jb-ws-list-pane--projects {
  flex: 0 0 296px;
  width: 296px;
  padding: 10px 8px;
}
.jb-ws-proj-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.jb-ws-session-filter {
  margin-bottom: 8px;
  flex: 0 0 auto;
}
.jb-ws-filter-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 10px 8px;
  border-radius: 8px;
  border: 1px dashed var(--jb-border-strong);
  font-size: 12px;
  color: var(--jb-text-muted);
}
.jb-ws-proj-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
}
.jb-ws-proj-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-radius: 10px;
  border: 1px solid var(--jb-border);
  background: var(--jb-bg-surface);
  padding: 6px;
  transition: border-color 0.14s ease, background 0.14s ease;
}
.jb-ws-proj-group[data-active="true"] {
  border-color: var(--jb-accent-border);
  background: var(--jb-bg-elevated);
}
.jb-ws-proj-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 3px 4px;
  border-radius: 7px;
  cursor: pointer;
}
.jb-ws-proj-card:hover {
  background: var(--jb-bg-surface-hover);
}
.jb-ws-proj-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.jb-ws-proj-card__title-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--jb-text-primary);
  font: inherit;
  font-size: 13px;
  font-weight: 650;
  text-align: left;
  cursor: pointer;
}
.jb-ws-proj-card__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jb-ws-proj-card__count {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--jb-accent-soft);
  color: var(--jb-accent);
  font-size: 10.5px;
  font-weight: 650;
  line-height: 16px;
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}
.jb-ws-proj-card__actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.jb-ws-proj-card__path {
  padding-left: 19px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  color: var(--jb-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jb-ws-proj-sessions {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-left: 10px;
  border-left: 1.5px solid var(--jb-border-strong);
  margin-left: 8px;
}
.jb-ws-sess-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--jb-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.jb-ws-sess-row:hover {
  background: var(--jb-bg-surface-hover);
  color: var(--jb-text-primary);
}
.jb-ws-sess-row[data-active="true"] {
  background: var(--jb-bg-surface-active);
  border-color: var(--jb-accent-border);
  color: var(--jb-text-primary);
}
.jb-ws-sess-row__top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.jb-ws-sess-row__title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 560;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jb-ws-sess-row__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-left: 13px;
  font-size: 11px;
  color: var(--jb-text-muted);
  font-variant-numeric: tabular-nums;
}
.jb-ws-sess-empty-btn {
  border: 1px dashed var(--jb-border-strong);
  background: transparent;
  color: var(--jb-text-muted);
  border-radius: 6px;
  padding: 5px 8px;
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.jb-ws-sess-empty-btn:hover {
  border-color: var(--jb-accent-border);
  color: var(--jb-accent);
  background: var(--jb-accent-soft);
}
.jb-ws-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: 0 0 7px;
}
.jb-ws-dot--idle { background: var(--jb-text-muted); }
.jb-ws-dot--running { background: var(--jb-accent); box-shadow: 0 0 6px var(--jb-accent); }
.jb-ws-dot--done { background: var(--jb-ok); }
.jb-ws-dot--stopped { background: var(--jb-warn); }
.jb-ws-dot--failed { background: var(--jb-err); }
.jb-ws-main-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--jb-bg-stage);
}
.jb-ws-chat-shell {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.jb-ws-chat-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--jb-border);
  background: var(--jb-bg-elevated);
  flex: 0 0 auto;
}
.jb-ws-chat-bar__info {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  min-width: 0;
  flex: 1;
}
.jb-ws-chat-bar__path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--jb-text-muted);
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jb-ws-chat-bar__actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.jb-ws-chat-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.jb-ws-chat-empty-card {
  margin: auto;
  max-width: 520px;
  width: 100%;
  padding: 24px 22px;
  border-radius: 14px;
  border: 1px solid var(--jb-border-strong);
  background: var(--jb-bg-surface);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.jb-ws-chat-empty-card__title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--jb-text-primary);
}
.jb-ws-chat-empty-card__desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--jb-text-secondary);
}
.jb-ws-chat-empty-card__path {
  width: 100%;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--jb-border);
  background: var(--jb-code-bg);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--jb-text-secondary);
  overflow-wrap: anywhere;
}
.jb-ws-turn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 920px;
  width: 100%;
  margin: 0 auto;
}
.jb-ws-bubble-user-wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
}
.jb-ws-bubble-user {
  max-width: 82%;
  padding: 9px 13px;
  border-radius: 12px 12px 3px 12px;
  border: 1px solid var(--jb-border-user-bubble);
  background: var(--jb-bg-user-bubble);
  color: var(--jb-text-user-bubble);
  font-size: 13.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.jb-ws-bubble-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--jb-text-muted);
}
.jb-ws-assistant-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 11px;
  border: 1px solid var(--jb-border);
  background: var(--jb-bg-surface);
}
.jb-ws-assistant-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--jb-text-secondary);
}
.jb-ws-tool-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.jb-ws-tool-details {
  border-radius: 8px;
  border: 1px solid var(--jb-border);
  background: var(--jb-bg-elevated);
  padding: 5px 9px;
  font-size: 12px;
}
.jb-ws-tool-details summary {
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--jb-text-primary);
}
.jb-ws-tool-pre {
  margin: 6px 0 0;
  padding: 7px 9px;
  border-radius: 6px;
  background: var(--jb-code-bg);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.45;
  overflow-x: auto;
  max-height: 220px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.jb-ws-composer-dock {
  flex: 0 0 auto;
  padding: 10px 20px 14px;
  border-top: 1px solid var(--jb-border);
  background: var(--jb-bg-topbar);
}
.jb-ws-composer-inner {
  max-width: 920px;
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--jb-border-strong);
  background: var(--jb-bg-surface);
}
.jb-ws-composer-inner:focus-within {
  border-color: var(--jb-accent);
  box-shadow: 0 0 0 2px var(--jb-accent-soft);
}
.jb-ws-composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.jb-ws-composer-left {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.jb-ws-files-shell {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.jb-ws-files-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 14px;
  border-bottom: 1px solid var(--jb-border);
  background: var(--jb-bg-elevated);
  flex: 0 0 auto;
}
.jb-ws-files-body {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.jb-ws-locks-shell {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  padding: 12px;
  overflow: hidden;
}
.jb-ws-locks-shell .jb-ws-ops-grid {
  flex: 1;
  min-height: 0;
}
@media (max-width: 768px) {
  .jb-ws-chat-scroll { padding: 12px; }
  .jb-ws-composer-dock { padding: 8px 12px 10px; }
  .jb-ws-locks-shell .jb-ws-ops-grid {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }
}
`;

/**
 * 构造携带鉴权 Bearer 令牌与可选 JSON Content-Type 的请求头对象。
 * @param hasJsonBody 是否附带 JSON 请求体。
 * @returns 规范化后的 Headers 实例。
 */
function buildWsAuthHeaders(hasJsonBody: boolean): Headers {
  const headers = new Headers();
  const savedToken = api.getSavedAuthToken();
  if (savedToken.length > 0) {
    headers.set('authorization', `Bearer ${savedToken}`);
  }
  if (hasJsonBody) {
    headers.set('content-type', 'application/json');
  }
  return headers;
}

/**
 * 统一解析工作区扩展 REST 请求响应并处理 401 全局登录唤醒事件。
 * @param response Fetch 响应对象。
 * @returns 解析后的 JSON 载荷。
 */
async function readWsJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('jimubots:unauthorized'));
    }
    const errBody = (await response.json().catch(() => ({}))) as {
      readonly error?: string;    /** 服务端可读错误文本 */
      readonly code?: string;     /** 服务端安全错误编码 */
    };
    const msg = errBody.error ?? `请求失败（HTTP ${String(response.status)}）`;
    const code = errBody.code ?? `HTTP_${String(response.status)}`;
    throw new api.JimuApiError(response.status, code, msg);
  }

  return (await response.json().catch(() => ({}))) as T;
}

/**
 * 通过 `POST ./api/workspaces` 新增沙箱空白项目目录或绑定本机已有文件夹。
 * @param input 工作区名称、可选本机路径与目录不存在时是否自动创建标志。
 * @returns 注册生效后的工作区摘要对象。
 */
async function createOrBindWorkspaceApi(input: {
  readonly name: string;               /** 工作区名称 */
  readonly path?: string;              /** 可选本机目录路径 */
  readonly createIfMissing?: boolean;  /** 不存在时是否自动创建 */
}): Promise<types.WorkspaceProfile> {
  const payload: { name: string; path?: string; createIfMissing?: boolean } = {
    name: input.name.trim(),
  };
  if (input.path !== undefined && input.path.trim().length > 0) {
    payload.path = input.path.trim();
  }
  if (input.createIfMissing === true) {
    payload.createIfMissing = true;
  }

  const endpoint = api.resolveRelativeRoutePath('./api/workspaces');
  const httpRes = await fetch(endpoint, {
    method: 'POST',
    headers: buildWsAuthHeaders(true),
    body: JSON.stringify(payload),
  });
  const parsed = await readWsJsonOrThrow<{
    readonly ok?: boolean;
    readonly workspace?: { readonly name?: string; readonly root?: string };
  }>(httpRes);
  const wsName = parsed.workspace?.name?.trim() || payload.name;
  const wsRoot = parsed.workspace?.root?.trim() || '';
  return { name: wsName, root: wsRoot };
}

/**
 * 通过 `DELETE ./api/workspaces/:name` 仅移除工作区列表登记（绝不删除磁盘原文件）。
 * @param workspaceName 待解绑的工作区名称。
 */
async function deleteWorkspaceRegistrationApi(workspaceName: string): Promise<void> {
  const encoded = encodeURIComponent(workspaceName.trim());
  const endpoint = api.resolveRelativeRoutePath(`./api/workspaces/${encoded}`);
  const httpRes = await fetch(endpoint, {
    method: 'DELETE',
    headers: buildWsAuthHeaders(false),
  });
  await readWsJsonOrThrow<{ readonly ok?: boolean }>(httpRes);
}

/**
 * 规整单条 `GET ./api/sessions/:id/messages` 返回的持久化消息记录。
 * @param rawEntry 服务端返回的原始消息记录。
 * @returns 规整后的 SessionStoredMessageItem 或 undefined。
 */
function normalizeStoredMessageItem(rawEntry: unknown): SessionStoredMessageItem | undefined {
  if (!sharedUi.isPlainRecord(rawEntry)) return undefined;
  if (typeof rawEntry.id !== 'string' || rawEntry.id.trim().length === 0) return undefined;

  let sessionId = '';
  if (typeof rawEntry.sessionId === 'string') {
    sessionId = rawEntry.sessionId.trim();
  }
  let botId = '';
  if (typeof rawEntry.botId === 'string') {
    botId = rawEntry.botId.trim();
  }
  let botName = '助手';
  if (typeof rawEntry.botName === 'string' && rawEntry.botName.trim().length > 0) {
    botName = rawEntry.botName.trim();
  }
  let sender = '';
  if (typeof rawEntry.sender === 'string') {
    sender = rawEntry.sender;
  }
  let from = sender;
  if (typeof rawEntry.from === 'string' && rawEntry.from.length > 0) {
    from = rawEntry.from;
  }
  let channel = 'http';
  if (typeof rawEntry.channel === 'string' && rawEntry.channel.trim().length > 0) {
    channel = rawEntry.channel.trim();
  }
  let workspace = 'default';
  if (typeof rawEntry.workspace === 'string' && rawEntry.workspace.trim().length > 0) {
    workspace = rawEntry.workspace.trim();
  }
  let text = '';
  if (typeof rawEntry.text === 'string') {
    text = rawEntry.text;
  }
  let reply = '';
  if (typeof rawEntry.reply === 'string') {
    reply = rawEntry.reply;
  }
  let status = 'done';
  if (typeof rawEntry.status === 'string' && rawEntry.status.trim().length > 0) {
    status = rawEntry.status.trim();
  }
  let createdAt = Date.now();
  if (typeof rawEntry.createdAt === 'number' && Number.isFinite(rawEntry.createdAt)) {
    createdAt = rawEntry.createdAt;
  }
  let updatedAt = createdAt;
  if (typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)) {
    updatedAt = rawEntry.updatedAt;
  }

  const toolRecords: types.ToolExecutionRecord[] = [];
  if (Array.isArray(rawEntry.toolRecords)) {
    for (let idx = 0; idx < rawEntry.toolRecords.length; idx += 1) {
      const rec: unknown = rawEntry.toolRecords[idx];
      if (!sharedUi.isPlainRecord(rec) || typeof rec.name !== 'string') {
        continue;
      }
      let callId = `tc_${String(idx)}`;
      if (typeof rec.callId === 'string' && rec.callId.trim().length > 0) {
        callId = rec.callId.trim();
      }
      let argsObj: Record<string, unknown> = {};
      if (sharedUi.isPlainRecord(rec.arguments)) {
        argsObj = rec.arguments;
      }
      let outputText = '';
      if (typeof rec.output === 'string') {
        outputText = rec.output;
      }
      toolRecords.push({
        callId,
        name: rec.name,
        arguments: argsObj,
        output: outputText,
        isError: rec.isError === true,
      });
    }
  }

  return {
    id: rawEntry.id.trim(),
    sessionId,
    botId,
    botName,
    sender,
    from,
    channel,
    workspace,
    text,
    reply,
    status,
    toolRecords,
    createdAt,
    updatedAt,
  };
}

/**
 * 判断可选 AbortSignal 是否已进入中止状态（避免 TS 跨 await 误窄化 aborted 属性）。
 * @param signal 可选取消信号。
 * @returns 已中止返回 true。
 */
function isAbortSignalCancelled(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/**
 * 拉取指定会话的消息历史明细（GET ./api/sessions/:id/messages）。
 * @param params 会话 ID 与可选取消信号。
 * @returns 按时间升序排列的持久化消息数组。
 */
async function fetchSessionMessagesApi(params: {
  readonly sessionId: string;       /** 目标会话主键 ID */
  readonly signal?: AbortSignal;    /** 可选取消请求信号 */
}): Promise<{ readonly available: boolean; readonly messages: readonly SessionStoredMessageItem[] }> {
  const encodedId = encodeURIComponent(params.sessionId.trim());
  const endpoint = api.resolveRelativeRoutePath(`./api/sessions/${encodedId}/messages`);
  const httpRes = await fetch(endpoint, {
    method: 'GET',
    headers: buildWsAuthHeaders(false),
    signal: params.signal,
  });
  if (httpRes.status === 404) return { available: false, messages: [] };

  const parsed = await readWsJsonOrThrow<{
    readonly ok?: boolean;
    readonly messages?: readonly unknown[];
  }>(httpRes);
  const messages: SessionStoredMessageItem[] = [];
  if (Array.isArray(parsed.messages)) {
    for (const rawEntry of parsed.messages) {
      const normalized = normalizeStoredMessageItem(rawEntry);
      if (normalized !== undefined) {
        messages.push(normalized);
      }
    }
  }
  messages.sort((left, right) => left.createdAt - right.createdAt);
  return { available: true, messages };
}

/**
 * 将 `StoredSessionRecord.transcript` 转换为兜底消息展示条目（兼容分叉会话或旧版本响应）。
 * @param record 完整持久化会话记录。
 * @returns 转换后的消息列表。
 */
function buildMessagesFromTranscript(record: types.StoredSessionRecord): SessionStoredMessageItem[] {
  const result: SessionStoredMessageItem[] = [];
  let cursor = 0;

  while (cursor < record.transcript.length) {
    const current = record.transcript[cursor];
    if (current === undefined) {
      cursor += 1;
      continue;
    }
    if (current.role !== 'user') {
      cursor += 1;
      continue;
    }

    const userText = current.text;
    const userTs = current.timestamp;
    const userChannel = current.channel ?? record.channel ?? 'http';
    const userFrom = current.from ?? 'web-ui';
    cursor += 1;

    const toolResults = new Map<string, { readonly output: string; readonly isError: boolean }>();
    const assistantTexts: string[] = [];
    const collectedCalls: types.ToolCall[] = [];
    let endTs = userTs;

    while (cursor < record.transcript.length && record.transcript[cursor]?.role !== 'user') {
      const stepMsg = record.transcript[cursor];
      if (stepMsg !== undefined) {
        endTs = stepMsg.timestamp;
        if (stepMsg.role === 'toolResult' && stepMsg.toolCallId !== undefined) {
          toolResults.set(stepMsg.toolCallId, {
            output: stepMsg.text,
            isError: stepMsg.isError === true,
          });
        }
        if (stepMsg.role === 'assistant') {
          if (stepMsg.toolCalls !== undefined) {
            collectedCalls.push(...stepMsg.toolCalls);
          }
          if (stepMsg.text.trim().length > 0) {
            assistantTexts.push(stepMsg.text);
          }
        }
      }
      cursor += 1;
    }

    const toolRecords: types.ToolExecutionRecord[] = collectedCalls.map((callItem) => {
      const matched = toolResults.get(callItem.id);
      return {
        callId: callItem.id,
        name: callItem.name,
        arguments: callItem.arguments,
        output: matched?.output ?? '',
        isError: matched?.isError === true,
      };
    });

    const finalReply = assistantTexts[assistantTexts.length - 1] ?? '';
    result.push({
      id: `transcript-${String(result.length)}-${String(userTs)}`,
      sessionId: record.id,
      botId: record.botId,
      botName: record.botName,
      sender: userFrom,
      from: userFrom,
      channel: userChannel,
      workspace: record.workspace,
      text: userText,
      reply: finalReply,
      status: record.state,
      toolRecords,
      createdAt: userTs,
      updatedAt: endTs,
    });
  }

  return result;
}

/**
 * 截取简洁单行会话标题。
 * @param rawText 首条提问或回复摘要。
 * @param fallbackId 兜底会话 ID。
 * @returns 不超过 34 字符的标题文本。
 */
function formatWorkspaceSessionTitle(rawText: string, fallbackId: string): string {
  const clean = rawText.replace(/\s+/gu, ' ').trim();
  if (clean.length === 0) return fallbackId;
  if (clean.length <= 34) return clean;

  return `${clean.slice(0, 34)}…`;
}

/**
 * 生成工作区新建会话用的随机本地会话 ID（与服务端 `ses_xxxxxxxx` 格式对齐）。
 * @returns 唯一会话 ID。
 */
function generateWorkspaceSessionId(): string {
  const bytes = new Uint8Array(4);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `ses_${hex}`;
  }
  const fallbackHex = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  return `ses_${fallbackHex}`;
}

/**
 * 计算当前相对路径的上一级父目录路径（根目录返回空串）。
 * @param currentPath 当前目录相对路径。
 * @returns 父级目录相对路径。
 */
function getParentRelativePath(currentPath: string): string {
  const clean = currentPath.trim().replace(/^\/+|\/+$/u, '');
  if (clean.length === 0 || clean === '.') return '';

  const lastSlash = clean.lastIndexOf('/');
  if (lastSlash < 0) return '';

  return clean.slice(0, lastSlash);
}

/**
 * 拆解相对路径为可逐级跳转的面包屑片段数组。
 * @param currentPath 当前目录相对路径。
 * @returns 逐级片段（含显示名与完整相对路径）。
 */
function getBreadcrumbSegments(
  currentPath: string,
): Array<{ readonly label: string; readonly targetPath: string }> {
  const clean = currentPath.trim().replace(/^\/+|\/+$/u, '');
  if (clean.length === 0 || clean === '.') return [];

  const parts = clean.split('/').filter((segment) => segment.length > 0);
  const result: Array<{ readonly label: string; readonly targetPath: string }> = [];
  let accPath = '';
  for (const part of parts) {
    if (accPath.length === 0) {
      accPath = part;
      result.push({ label: part, targetPath: accPath });
      continue;
    }
    accPath = `${accPath}/${part}`;
    result.push({ label: part, targetPath: accPath });
  }
  return result;
}

/** 左侧「项目工作区 → 多会话树」侧栏组件属性。 */
interface WorkspaceProjectTreePanelProps {
  readonly workspaces: readonly types.WorkspaceProfile[];               /** 已登记项目工作区列表 */
  readonly available: boolean;                                          /** 工作区列表接口是否可用 */
  readonly loading: boolean;                                            /** 是否正在加载工作区 */
  readonly loadingSessions: boolean;                                    /** 是否正在加载会话列表 */
  readonly selectedWsName: string;                                      /** 当前选中的工作区名称 */
  readonly activeSessionId: string | undefined;                         /** 当前选中的会话 ID */
  readonly sessionsByWorkspace: ReadonlyMap<string, readonly WorkspaceSessionListItem[]>; /** 按工作区分组的会话映射 */
  readonly collapsedWorkspaces: ReadonlySet<string>;                    /** 已折叠的工作区名称集合 */
  readonly removingWorkspaceName: string | undefined;                   /** 正在移除登记的工作区名 */
  readonly onSelectWorkspace: (wsName: string) => void;                 /** 点击工作区卡片回调 */
  readonly onToggleCollapse: (wsName: string) => void;                  /** 折叠/展开工作区下会话列表回调 */
  readonly onSelectSession: (wsName: string, sessionId: string) => void; /** 点击会话项回调 */
  readonly onNewSessionInWorkspace: (wsName: string) => void;           /** 在指定工作区一键新建会话回调 */
  readonly onOpenAddModal: () => void;                                  /** 打开新增/绑定工作区弹窗回调 */
  readonly onRemoveWorkspace: (wsName: string) => Promise<void>;        /** 移除非 default 工作区登记回调 */
  readonly onRefresh: () => Promise<void>;                              /** 刷新工作区与会话列表回调 */
}

/**
 * 左侧「项目工作区 → 多会话树」侧栏面板（复用于桌面左栏与移动端 Drawer）。
 * @param props 面板属性。
 * @returns 项目文件夹与会话树 DOM。
 */
function WorkspaceProjectTreePanel(props: WorkspaceProjectTreePanelProps): react.JSX.Element {
  const [sessionFilterText, setSessionFilterText] = react.useState<string>('');
  const normalizedFilter = sessionFilterText.trim().toLowerCase();
  const isFiltering = normalizedFilter.length > 0;

  const filteredEntries = react.useMemo(() => {
    return props.workspaces.map((wsEntry) => {
      const allSessions = props.sessionsByWorkspace.get(wsEntry.name) ?? [];
      if (!isFiltering) return { wsEntry, sessions: allSessions, totalCount: allSessions.length };

      const matchedSessions = allSessions.filter((sessItem) => {
        if (sessItem.isDraft || sessItem.id === props.activeSessionId) return true;

        return (
          sessItem.title.toLowerCase().includes(normalizedFilter)
          || sessItem.id.toLowerCase().includes(normalizedFilter)
          || sessItem.botName.toLowerCase().includes(normalizedFilter)
        );
      });
      return { wsEntry, sessions: matchedSessions, totalCount: allSessions.length };
    });
  }, [props.workspaces, props.sessionsByWorkspace, props.activeSessionId, isFiltering, normalizedFilter]);

  const visibleWorkspaceEntries = react.useMemo(() => {
    if (!isFiltering) return filteredEntries;

    return filteredEntries.filter((item) => {
      return item.sessions.length > 0 || item.wsEntry.name.toLowerCase().includes(normalizedFilter);
    });
  }, [filteredEntries, isFiltering, normalizedFilter]);

  return (
    <div className="jb-ws-list-panel">
      <div className="jb-section-head">
        <span className="jb-section-head__title">
          <antdIcons.FolderOpenOutlined /> 项目工作区 ({String(props.workspaces.length)})
        </span>
        <div className="jb-ws-proj-head-actions">
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.PlusOutlined />}
            onClick={props.onOpenAddModal}
          >
            添加工作区
          </antd.Button>
          <antd.Tooltip title="刷新工作区与会话列表">
            <antd.Button
              type="text"
              size="small"
              loading={props.loading || props.loadingSessions}
              icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新工作区列表"
              onClick={() => void props.onRefresh()}
            />
          </antd.Tooltip>
        </div>
      </div>

      {props.available && props.workspaces.length > 0 && (
        <div className="jb-ws-session-filter">
          <antd.Input
            size="small"
            allowClear
            prefix={<antdIcons.FilterOutlined />}
            value={sessionFilterText}
            placeholder="筛选会话…"
            aria-label="筛选工作区会话"
            autoComplete="off"
            onChange={(ev) => setSessionFilterText(ev.target.value)}
          />
        </div>
      )}

      {!props.available && (
        <antd.Alert
          type="info"
          showIcon
          icon={<antdIcons.InfoCircleOutlined />}
          message="工作区列表接口暂未启用"
          description="当前后端对 ./api/workspaces 返回 404，记忆与锁面板仍可使用。"
        />
      )}

      {props.available && props.loading && props.workspaces.length === 0 && (
        <div className="jb-ops-loading">
          <antd.Spin size="small" />
          <span>加载项目工作区…</span>
        </div>
      )}

      {props.available && !props.loading && props.workspaces.length === 0 && (
        <div className="jb-filter-empty">暂无已登记工作区，点击右上角「+ 添加工作区」开始</div>
      )}

      {isFiltering && visibleWorkspaceEntries.length === 0 && props.workspaces.length > 0 && (
        <div className="jb-ws-filter-empty">
          <span>未找到匹配的会话</span>
          <antd.Button type="link" size="small" onClick={() => setSessionFilterText('')}>
            清空筛选
          </antd.Button>
        </div>
      )}

      <div className="jb-ws-proj-list">
        {visibleWorkspaceEntries.map(({ wsEntry, sessions: wsSessions, totalCount }) => {
          const isSelectedWs = wsEntry.name === props.selectedWsName;
          const isCollapsed = !isFiltering && props.collapsedWorkspaces.has(wsEntry.name);
          const isDefaultWs = wsEntry.name === 'default';
          const isRemovingThis = props.removingWorkspaceName === wsEntry.name;

          let countBadgeTitle = `共 ${String(totalCount)} 条会话`;
          if (isFiltering) {
            countBadgeTitle = `匹配 ${String(wsSessions.length)} / ${String(totalCount)} 条会话`;
          }

          let folderIcon = <antdIcons.FolderOutlined style={{ color: 'var(--jb-warn)', flex: '0 0 auto' }} />;
          if (!isCollapsed || isSelectedWs) {
            folderIcon = <antdIcons.FolderOpenOutlined style={{ color: 'var(--jb-accent)', flex: '0 0 auto' }} />;
          }

          let collapseIcon = <antdIcons.DownOutlined />;
          if (isCollapsed) {
            collapseIcon = <antdIcons.RightOutlined />;
          }

          return (
            <div key={wsEntry.name} className="jb-ws-proj-group" data-active={isSelectedWs}>
              <div
                className="jb-ws-proj-card"
                title={wsEntry.root || wsEntry.name}
                onClick={() => props.onSelectWorkspace(wsEntry.name)}
              >
                <div className="jb-ws-proj-card__top">
                  <antd.Button
                    type="text"
                    size="small"
                    style={{ width: 20, height: 20, padding: 0, flex: '0 0 20px' }}
                    icon={collapseIcon}
                    aria-label={`展开或折叠 ${wsEntry.name}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      props.onToggleCollapse(wsEntry.name);
                    }}
                  />
                  <button
                    type="button"
                    className="jb-ws-proj-card__title-btn"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      props.onSelectWorkspace(wsEntry.name);
                    }}
                  >
                    {folderIcon}
                    <span className="jb-ws-proj-card__name">{wsEntry.name}</span>
                    {isDefaultWs && (
                      <antd.Tag style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: '16px', paddingInline: 5 }}>
                        默认
                      </antd.Tag>
                    )}
                    <span className="jb-ws-proj-card__count" title={countBadgeTitle}>
                      {String(wsSessions.length)}
                    </span>
                  </button>

                  <div className="jb-ws-proj-card__actions" onClick={(ev) => ev.stopPropagation()}>
                    <antd.Tooltip title={`在「${wsEntry.name}」新建会话`}>
                      <antd.Button
                        type="text"
                        size="small"
                        icon={<antdIcons.PlusOutlined />}
                        aria-label={`在 ${wsEntry.name} 新建会话`}
                        onClick={() => props.onNewSessionInWorkspace(wsEntry.name)}
                      />
                    </antd.Tooltip>
                    {!isDefaultWs && (
                      <antd.Popconfirm
                        title={`移除工作区「${wsEntry.name}」登记？`}
                        description="仅解绑工作区登记，绝不会删除磁盘上的任何原目录或文件。"
                        okText="确认移除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void props.onRemoveWorkspace(wsEntry.name)}
                      >
                        <antd.Tooltip title="移除登记（不删磁盘文件）">
                          <antd.Button
                            type="text"
                            size="small"
                            danger
                            loading={isRemovingThis}
                            icon={<antdIcons.DeleteOutlined />}
                            aria-label={`移除工作区 ${wsEntry.name} 登记`}
                          />
                        </antd.Tooltip>
                      </antd.Popconfirm>
                    )}
                  </div>
                </div>

                {wsEntry.root.length > 0 && (
                  <div className="jb-ws-proj-card__path" title={wsEntry.root}>
                    {wsEntry.root}
                  </div>
                )}
              </div>

              {!isCollapsed && (
                <div className="jb-ws-proj-sessions">
                  {wsSessions.length === 0 && !isFiltering && (
                    <button
                      type="button"
                      className="jb-ws-sess-empty-btn"
                      onClick={() => props.onNewSessionInWorkspace(wsEntry.name)}
                    >
                      + 暂无会话，点击新建对话
                    </button>
                  )}

                  {wsSessions.length === 0 && isFiltering && (
                    <div style={{ padding: '4px 6px', fontSize: 11.5, color: 'var(--jb-text-muted)' }}>
                      该工作区下无匹配会话
                    </div>
                  )}

                  {wsSessions.map((sessItem) => {
                    const isSessionActive =
                      isSelectedWs && props.activeSessionId !== undefined && sessItem.id === props.activeSessionId;
                    const statusMeta = SESSION_STATUS_META[sessItem.state];
                    const isFeishu =
                      sessItem.channel?.toLowerCase() === 'feishu' || sessItem.id.startsWith('ses_feishu_');
                    const isBackground = sessItem.kind === 'background';

                    return (
                      <button
                        key={sessItem.id}
                        type="button"
                        className="jb-ws-sess-row"
                        data-active={isSessionActive}
                        title={`${sessItem.title} (${sessItem.id})`}
                        onClick={() => props.onSelectSession(wsEntry.name, sessItem.id)}
                      >
                        <div className="jb-ws-sess-row__top">
                          <span className={`jb-ws-dot ${statusMeta.dotClass}`} />
                          <span className="jb-ws-sess-row__title">{sessItem.title}</span>
                        </div>
                        <div className="jb-ws-sess-row__meta">
                          <span>{sessItem.botName}</span>
                          <span>·</span>
                          <span>{String(sessItem.steps)} 步</span>
                          <span>·</span>
                          <span>{sharedUi.formatCompactTime(sessItem.updatedAt)}</span>
                          {sessItem.isDraft && <span className="jb-session-mini-tag">草稿</span>}
                          {isFeishu && <span className="jb-session-mini-tag jb-session-mini-tag--feishu">飞书</span>}
                          {isBackground && <span className="jb-session-mini-tag">后台</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * JimuBots Workspace 工作台：项目文件夹分组管理多会话 + 目录文件浏览 + 蜂群读写锁与语义记忆检索。
 * @param props 组件属性。
 * @returns Workspace 完整视图 DOM。
 */
export function WorkspaceView(props: WorkspaceViewProps): react.JSX.Element {
  const { message } = antd.App.useApp();

  //M 1. 主标签页与左侧工作区列表、折叠状态与添加/移除状态。
  const [mainTab, setMainTab] = react.useState<WorkspaceMainTab>('sessions');
  const [workspaces, setWorkspaces] = react.useState<types.WorkspaceProfile[]>([]);
  const [workspacesAvailable, setWorkspacesAvailable] = react.useState<boolean>(true);
  const [loadingWorkspaces, setLoadingWorkspaces] = react.useState<boolean>(false);
  const [wsListError, setWsListError] = react.useState<string | undefined>(undefined);
  const [selectedWsName, setSelectedWsName] = react.useState<string>('');
  const [collapsedWorkspaces, setCollapsedWorkspaces] = react.useState<Set<string>>(() => new Set());
  const [removingWorkspaceName, setRemovingWorkspaceName] = react.useState<string | undefined>(undefined);
  const [mobileWsDrawerOpen, setMobileWsDrawerOpen] = react.useState<boolean>(false);
  const [mobileTab, setMobileTab] = react.useState<MobileWorkspaceTab>('tree');

  //M 新增/绑定工作区弹窗状态。
  const [addModalOpen, setAddModalOpen] = react.useState<boolean>(false);
  const [addWsMode, setAddWsMode] = react.useState<AddWorkspaceMode>('create');
  const [addWsName, setAddWsName] = react.useState<string>('');
  const [addWsPath, setAddWsPath] = react.useState<string>('');
  const [addWsCreateIfMissing, setAddWsCreateIfMissing] = react.useState<boolean>(false);
  const [addWsSubmitting, setAddWsSubmitting] = react.useState<boolean>(false);
  const [addWsError, setAddWsError] = react.useState<string | undefined>(undefined);

  //M 2. 会话分组列表、当前选中会话、消息流与直接对话输入状态。
  const [serverSessions, setServerSessions] = react.useState<types.ServerSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = react.useState<boolean>(false);
  const [draftSessions, setDraftSessions] = react.useState<WorkspaceSessionListItem[]>([]);
  const [sessionTitleOverrides, setSessionTitleOverrides] = react.useState<Record<string, string>>({});
  const [activeSessionId, setActiveSessionId] = react.useState<string | undefined>(undefined);
  const [sessionMessages, setSessionMessages] = react.useState<SessionStoredMessageItem[]>([]);
  const [loadingSessionMessages, setLoadingSessionMessages] = react.useState<boolean>(false);
  const [exportingSessionMd, setExportingSessionMd] = react.useState<boolean>(false);
  const exportSessionAbortRef = react.useRef<AbortController | null>(null);
  react.useEffect(() => {
    return () => {
      exportSessionAbortRef.current?.abort();
    };
  }, []);
  const [sessionMessagesError, setSessionMessagesError] = react.useState<string | undefined>(undefined);

  const [botsList, setBotsList] = react.useState<types.BotProfile[]>([]);
  const [selectedBotId, setSelectedBotId] = react.useState<string>('');
  const [composerText, setComposerText] = react.useState<string>('');
  const [sendingMessage, setSendingMessage] = react.useState<boolean>(false);
  const [pendingUserText, setPendingUserText] = react.useState<string | undefined>(undefined);
  const [activeLiveStep, setActiveLiveStep] = react.useState<string | undefined>(undefined);

  //M 3. 目录树与只读文本文件预览状态。
  const [currentDirPath, setCurrentDirPath] = react.useState<string>('');
  const [treeAvailable, setTreeAvailable] = react.useState<boolean>(true);
  const [treeEntries, setTreeEntries] = react.useState<types.WorkspaceTreeEntry[]>([]);
  const [loadingTree, setLoadingTree] = react.useState<boolean>(false);
  const [treeError, setTreeError] = react.useState<string | undefined>(undefined);
  const [treeFilterText, setTreeFilterText] = react.useState<string>('');

  const [selectedFilePath, setSelectedFilePath] = react.useState<string | undefined>(undefined);
  const [filePreview, setFilePreview] = react.useState<types.WorkspaceFileResult | undefined>(undefined);
  const [loadingFile, setLoadingFile] = react.useState<boolean>(false);
  const [fileError, setFileError] = react.useState<string | undefined>(undefined);
  const [renderMarkdownFile, setRenderMarkdownFile] = react.useState<boolean>(false);

  //M 4. 活跃读写锁与关联记忆快搜状态。
  const [locksAvailable, setLocksAvailable] = react.useState<boolean>(true);
  const [locksList, setLocksList] = react.useState<types.SwarmLockSnapshot[]>([]);
  const [loadingLocks, setLoadingLocks] = react.useState<boolean>(false);
  const [filterLocksByCurrentWs, setFilterLocksByCurrentWs] = react.useState<boolean>(false);

  const [memoryQuery, setMemoryQuery] = react.useState<string>('');
  const [memoryScopeToWs, setMemoryScopeToWs] = react.useState<boolean>(false);
  const [memoryResult, setMemoryResult] = react.useState<types.MemorySearchResult | undefined>(undefined);
  const [loadingMemory, setLoadingMemory] = react.useState<boolean>(false);
  const [memoryError, setMemoryError] = react.useState<string | undefined>(undefined);

  const treeRequestIdRef = react.useRef<number>(0);
  const fileRequestIdRef = react.useRef<number>(0);
  const memoryRequestIdRef = react.useRef<number>(0);
  const messagesRequestIdRef = react.useRef<number>(0);
  const memoryInitialLoadedRef = react.useRef<boolean>(false);
  const activeRunRef = react.useRef<{ controller: AbortController; workspace: string; sessionId: string } | null>(
    null,
  );
  const activeSessionIdRef = react.useRef<string | undefined>(activeSessionId);
  const selectedWsNameRef = react.useRef<string>(selectedWsName);
  const chatScrollRef = react.useRef<HTMLDivElement | null>(null);

  react.useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  react.useEffect(() => {
    selectedWsNameRef.current = selectedWsName;
  }, [selectedWsName]);

  //M 响应交互引导步骤切换工作区子页签，保证文件树/预览/锁/记忆锚点可见。
  react.useEffect(() => {
    if (props.guideTabCommand === undefined) return;

    setMobileWsDrawerOpen(false);
    setMobileTab(props.guideTabCommand.tab);
    setMainTab('files');
  }, [props.guideTabCommand]);

  /** 刷新授权工作区列表。 */
  const refreshWorkspaces = react.useCallback(async (abortSignal?: AbortSignal): Promise<void> => {
    setLoadingWorkspaces(true);
    setWsListError(undefined);
    try {
      const wsRes = await api.fetchWorkspaces(abortSignal);
      if (abortSignal?.aborted === true) return;

      setWorkspacesAvailable(wsRes.available);
      setWorkspaces([...wsRes.workspaces]);
      setSelectedWsName((prevName) => {
        if (prevName.length > 0 && wsRes.workspaces.some((w) => w.name === prevName)) {
          selectedWsNameRef.current = prevName;
          return prevName;
        }
        const fallbackWs = wsRes.workspaces[0]?.name ?? '';
        selectedWsNameRef.current = fallbackWs;
        return fallbackWs;
      });
    } catch (err: unknown) {
      if (abortSignal?.aborted === true) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;

      setWsListError(sharedUi.getReadableError(err));
    } finally {
      if (abortSignal?.aborted !== true) {
        setLoadingWorkspaces(false);
      }
    }
  }, []);

  /** 刷新跨工作区服务端持久化会话清单（GET ./api/sessions?limit=200）。 */
  const refreshSessions = react.useCallback(async (abortSignal?: AbortSignal): Promise<void> => {
    setLoadingSessions(true);
    try {
      const sessionsRes = await api.fetchServerSessions({ limit: 200, signal: abortSignal });
      if (abortSignal?.aborted === true) return;

      if (sessionsRes.available) {
        setServerSessions([...sessionsRes.sessions]);
      }
    } catch (err: unknown) {
      if (abortSignal?.aborted === true) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
    } finally {
      if (abortSignal?.aborted !== true) {
        setLoadingSessions(false);
      }
    }
  }, []);

  /** 拉取可用机器人列表以支持直接对话选择。 */
  const refreshBots = react.useCallback(async (abortSignal?: AbortSignal): Promise<void> => {
    try {
      const loadedBots = await api.fetchBots(abortSignal);
      if (abortSignal?.aborted === true) return;

      setBotsList(loadedBots);
      setSelectedBotId((prevId) => {
        if (prevId.length > 0 && loadedBots.some((b) => b.id === prevId)) return prevId;

        return loadedBots[0]?.id ?? '';
      });
    } catch {
      //G 机器人列表不可用时保持空数组，发消息时交给服务端默认路由。
    }
  }, []);

  /** 加载指定会话的完整消息历史（优先 ./api/sessions/:id/messages，空列表时兼容回退 transcript）。 */
  const loadSessionMessages = react.useCallback(
    async (sessionId: string, abortSignal?: AbortSignal): Promise<void> => {
      const cleanId = sessionId.trim();
      if (cleanId.length === 0) return;

      const reqId = messagesRequestIdRef.current + 1;
      messagesRequestIdRef.current = reqId;
      setLoadingSessionMessages(true);
      setSessionMessagesError(undefined);
      try {
        const msgRes = await fetchSessionMessagesApi({ sessionId: cleanId, signal: abortSignal });
        if (isAbortSignalCancelled(abortSignal) || messagesRequestIdRef.current !== reqId) return;

        let loadedItems = [...msgRes.messages];
        if (loadedItems.length === 0) {
          try {
            const fullSession = await api.fetchSession(cleanId, abortSignal);
            if (isAbortSignalCancelled(abortSignal) || messagesRequestIdRef.current !== reqId) {
              return;
            }

            loadedItems = buildMessagesFromTranscript(fullSession);
          } catch {
            //G 尚未落库的草稿新会话允许保留空消息列表。
          }
        }
        setSessionMessages(loadedItems);
        const firstText = loadedItems[0]?.text ?? '';
        if (firstText.trim().length > 0) {
          setSessionTitleOverrides((prev) => ({
            ...prev,
            [cleanId]: formatWorkspaceSessionTitle(firstText, cleanId),
          }));
        }
      } catch (err: unknown) {
        if (abortSignal?.aborted === true || messagesRequestIdRef.current !== reqId) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;

        setSessionMessagesError(sharedUi.getReadableError(err));
      } finally {
        if (abortSignal?.aborted !== true && messagesRequestIdRef.current === reqId) {
          setLoadingSessionMessages(false);
        }
      }
    },
    [],
  );

  /** 加载目录内容（GET ./api/workspaces/:name/tree?path=...），带递增请求号防乱序覆盖。 */
  const loadDirectoryTree = react.useCallback(
    async (wsName: string, dirPath: string, abortSignal?: AbortSignal): Promise<void> => {
      if (wsName.length === 0) return;

      const reqId = treeRequestIdRef.current + 1;
      treeRequestIdRef.current = reqId;
      setLoadingTree(true);
      setTreeError(undefined);
      try {
        const res = await api.fetchWorkspaceTree({
          workspaceName: wsName,
          path: dirPath,
          signal: abortSignal,
        });
        if (abortSignal?.aborted === true || treeRequestIdRef.current !== reqId) return;

        setTreeAvailable(res.available);
        setTreeEntries([...res.entries]);
        if (!res.available && res.errorHint !== undefined) {
          setTreeError(res.errorHint);
        }
      } catch (err: unknown) {
        if (abortSignal?.aborted === true || treeRequestIdRef.current !== reqId) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;

        setTreeError(sharedUi.getReadableError(err));
      } finally {
        if (abortSignal?.aborted !== true && treeRequestIdRef.current === reqId) {
          setLoadingTree(false);
        }
      }
    },
    [],
  );

  /** 加载只读文件预览（GET ./api/workspaces/:name/file?path=...），带递增请求号丢弃过期大文件响应。 */
  const loadFilePreview = react.useCallback(
    async (wsName: string, filePath: string): Promise<void> => {
      if (wsName.length === 0) return;

      const reqId = fileRequestIdRef.current + 1;
      fileRequestIdRef.current = reqId;
      setSelectedFilePath(filePath);
      setLoadingFile(true);
      setFileError(undefined);
      setRenderMarkdownFile(false);
      try {
        const previewRes = await api.fetchWorkspaceFile({
          workspaceName: wsName,
          path: filePath,
        });
        if (fileRequestIdRef.current !== reqId) return;

        setFilePreview(previewRes);
      } catch (err: unknown) {
        if (fileRequestIdRef.current !== reqId) return;

        setFileError(sharedUi.getReadableError(err));
        setFilePreview(undefined);
      } finally {
        if (fileRequestIdRef.current === reqId) {
          setLoadingFile(false);
        }
      }
    },
    [],
  );

  /** 刷新活跃蜂群读写锁快照（GET ./api/swarm/locks）。 */
  const refreshSwarmLocks = react.useCallback(async (abortSignal?: AbortSignal): Promise<void> => {
    setLoadingLocks(true);
    try {
      const locksRes = await api.fetchSwarmLocks({ signal: abortSignal });
      if (abortSignal?.aborted === true) return;

      setLocksAvailable(locksRes.available);
      setLocksList([...locksRes.locks]);
    } catch (err: unknown) {
      if (abortSignal?.aborted === true) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;

      setLocksList([]);
    } finally {
      if (abortSignal?.aborted !== true) {
        setLoadingLocks(false);
      }
    }
  }, []);

  /** 执行关联记忆检索（GET ./api/memory/search?q=...），带请求序号防止慢响应覆写新结果。 */
  const runMemorySearch = react.useCallback(
    async (overrideQuery?: string, abortSignal?: AbortSignal): Promise<void> => {
      const reqId = memoryRequestIdRef.current + 1;
      memoryRequestIdRef.current = reqId;
      const effectiveQuery = (overrideQuery ?? memoryQuery).trim();
      setLoadingMemory(true);
      setMemoryError(undefined);
      try {
        let scopeArg: string | undefined;
        if (memoryScopeToWs && selectedWsName.length > 0) {
          scopeArg = `workspace:${selectedWsName}`;
        }
        const searchRes = await api.searchMemory({
          q: effectiveQuery,
          scope: scopeArg,
          limit: 20,
          signal: abortSignal,
        });
        if (abortSignal?.aborted === true || memoryRequestIdRef.current !== reqId) return;

        setMemoryResult(searchRes);
      } catch (err: unknown) {
        if (abortSignal?.aborted === true || memoryRequestIdRef.current !== reqId) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;

        setMemoryError(sharedUi.getReadableError(err));
      } finally {
        if (abortSignal?.aborted !== true && memoryRequestIdRef.current === reqId) {
          setLoadingMemory(false);
        }
      }
    },
    [memoryQuery, memoryScopeToWs, selectedWsName],
  );

  //M 激活 Workspace 模式时拉取工作区清单、会话列表、机器人列表与读写锁。
  react.useEffect(() => {
    if (!props.active) return;

    const controller = new AbortController();
    void refreshWorkspaces(controller.signal);
    void refreshSessions(controller.signal);
    void refreshBots(controller.signal);
    void refreshSwarmLocks(controller.signal);
    return () => controller.abort();
  }, [props.active, refreshWorkspaces, refreshSessions, refreshBots, refreshSwarmLocks]);

  //M 独立记忆检索防抖副作用：首次激活立即拉取，后续关键词输入 300ms 防抖避免频繁请求。
  react.useEffect(() => {
    if (!props.active) return;

    const controller = new AbortController();
    let delayMs = 300;
    if (!memoryInitialLoadedRef.current) {
      memoryInitialLoadedRef.current = true;
      delayMs = 0;
    }
    const timer = window.setTimeout(() => {
      void runMemorySearch(undefined, controller.signal);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [props.active, runMemorySearch]);

  //M 当选中工作区或当前子路径变动时重新加载目录树。
  react.useEffect(() => {
    if (!props.active || selectedWsName.length === 0) return;

    const controller = new AbortController();
    void loadDirectoryTree(selectedWsName, currentDirPath, controller.signal);
    return () => controller.abort();
  }, [props.active, selectedWsName, currentDirPath, loadDirectoryTree]);

  //M 组件卸载时中断正在进行的发送 SSE 流并清理在途运行句柄。
  react.useEffect(() => {
    return () => {
      activeRunRef.current?.controller.abort();
      activeRunRef.current = null;
    };
  }, []);

  /** 按工作区汇总会话列表（合并服务端持久化摘要、本地标题缓存与草稿新会话）。 */
  const sessionsByWorkspace = react.useMemo<Map<string, WorkspaceSessionListItem[]>>(() => {
    const localTitleMap = new Map<string, string>();
    for (const localEntry of api.loadLocalSessionList()) {
      if (localEntry.title.trim().length > 0 && localEntry.title !== localEntry.id) {
        localTitleMap.set(localEntry.id, localEntry.title);
      }
    }

    const grouped = new Map<string, WorkspaceSessionListItem[]>();
    const seenIds = new Set<string>();

    for (const srvEntry of serverSessions) {
      if (srvEntry.kind === 'guest' || srvEntry.id.toLowerCase().startsWith('peer_')) {
        continue;
      }
      seenIds.add(srvEntry.id);
      const wsKey = srvEntry.workspace.trim() || 'default';
      let titleText = sessionTitleOverrides[srvEntry.id] ?? localTitleMap.get(srvEntry.id);
      if (titleText === undefined || titleText.trim().length === 0) {
        titleText = formatWorkspaceSessionTitle(srvEntry.reply, srvEntry.id);
      }
      const item: WorkspaceSessionListItem = {
        id: srvEntry.id,
        title: titleText,
        botId: srvEntry.botId,
        botName: srvEntry.botName || '助手',
        workspace: wsKey,
        state: srvEntry.state,
        steps: srvEntry.steps,
        updatedAt: srvEntry.updatedAt,
        kind: srvEntry.kind,
        channel: srvEntry.channel,
        isDraft: false,
      };
      const bucket = grouped.get(wsKey) ?? [];
      bucket.push(item);
      grouped.set(wsKey, bucket);
    }

    for (const draftEntry of draftSessions) {
      if (seenIds.has(draftEntry.id)) {
        continue;
      }
      const bucket = grouped.get(draftEntry.workspace) ?? [];
      bucket.push(draftEntry);
      grouped.set(draftEntry.workspace, bucket);
    }

    for (const bucket of grouped.values()) {
      bucket.sort((left, right) => {
        if (left.isDraft !== right.isDraft) {
          if (left.isDraft) return -1;

          return 1;
        }
        return right.updatedAt - left.updatedAt;
      });
    }
    return grouped;
  }, [serverSessions, draftSessions, sessionTitleOverrides]);

  //M 当选中工作区变更且当前未锁定本工作区有效会话时，自动聚焦该工作区最新会话。
  react.useEffect(() => {
    if (!props.active || selectedWsName.length === 0 || activeRunRef.current !== null) return;

    const wsSessions = sessionsByWorkspace.get(selectedWsName) ?? [];
    if (activeSessionId !== undefined && wsSessions.some((s) => s.id === activeSessionId)) return;

    const firstSession = wsSessions[0];
    if (firstSession === undefined) {
      activeSessionIdRef.current = undefined;
      setActiveSessionId(undefined);
      setSessionMessages([]);
      setSessionMessagesError(undefined);
      return;
    }

    activeSessionIdRef.current = firstSession.id;
    setActiveSessionId(firstSession.id);
    if (firstSession.isDraft) {
      setSessionMessages([]);
      setSessionMessagesError(undefined);
      return;
    }

    const controller = new AbortController();
    void loadSessionMessages(firstSession.id, controller.signal);
    return () => controller.abort();
  }, [props.active, selectedWsName, activeSessionId, sessionsByWorkspace, loadSessionMessages]);

  //M 选中已有非草稿会话后加载其历史消息，并随消息增长平滑滚动到底部。
  react.useEffect(() => {
    if (chatScrollRef.current === null) return;

    chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
  }, [sessionMessages.length, pendingUserText, activeLiveStep]);

  /** 立即中止当前在途发送流并同步清空占位态，防止切工作区或切会话后跨会话串写。 */
  const cancelActiveRun = (): void => {
    activeRunRef.current?.controller.abort();
    activeRunRef.current = null;
    setSendingMessage(false);
    setPendingUserText(undefined);
    setActiveLiveStep(undefined);
  };

  /** 切换工作区时重置目录预览状态，并自动聚焦该工作区下的最新会话。 */
  const handleSelectWorkspace = (wsName: string): void => {
    exportSessionAbortRef.current?.abort();
    exportSessionAbortRef.current = null;
    setExportingSessionMd(false);
    cancelActiveRun();
    selectedWsNameRef.current = wsName;
    setSelectedWsName(wsName);
    setCurrentDirPath('');
    setTreeFilterText('');
    setSelectedFilePath(undefined);
    setFilePreview(undefined);
    setFileError(undefined);
    setMobileWsDrawerOpen(false);
    setCollapsedWorkspaces((prev) => {
      if (!prev.has(wsName)) return prev;

      const next = new Set(prev);
      next.delete(wsName);
      return next;
    });

    const wsSessions = sessionsByWorkspace.get(wsName) ?? [];
    const targetSession = wsSessions[0];
    if (targetSession === undefined) {
      messagesRequestIdRef.current += 1;
      activeSessionIdRef.current = undefined;
      setActiveSessionId(undefined);
      setSessionMessages([]);
      setSessionMessagesError(undefined);
      return;
    }
    activeSessionIdRef.current = targetSession.id;
    setActiveSessionId(targetSession.id);
    if (targetSession.isDraft) {
      messagesRequestIdRef.current += 1;
      setSessionMessages([]);
      setSessionMessagesError(undefined);
      return;
    }
    void loadSessionMessages(targetSession.id);
  };

  /** 折叠或展开工作区下挂接的会话树。 */
  const handleToggleCollapseWorkspace = (wsName: string): void => {
    setCollapsedWorkspaces((prev) => {
      const next = new Set(prev);
      if (next.has(wsName)) {
        next.delete(wsName);
        return next;
      }
      next.add(wsName);
      return next;
    });
  };

  /** 点击左侧工作区下的某条会话，立刻在主区加载该会话消息流。 */
  const handleSelectSession = (wsName: string, sessionId: string): void => {
    exportSessionAbortRef.current?.abort();
    exportSessionAbortRef.current = null;
    setExportingSessionMd(false);
    cancelActiveRun();
    selectedWsNameRef.current = wsName;
    setSelectedWsName(wsName);
    setCurrentDirPath('');
    setSelectedFilePath(undefined);
    setFilePreview(undefined);
    setFileError(undefined);
    activeSessionIdRef.current = sessionId;
    setActiveSessionId(sessionId);
    setMainTab('sessions');
    setMobileWsDrawerOpen(false);

    const wsSessions = sessionsByWorkspace.get(wsName) ?? [];
    const matched = wsSessions.find((s) => s.id === sessionId);
    if (matched?.botId !== undefined && matched.botId.length > 0) {
      setSelectedBotId(matched.botId);
    }
    if (matched?.isDraft === true) {
      messagesRequestIdRef.current += 1;
      setSessionMessages([]);
      setSessionMessagesError(undefined);
      return;
    }
    void loadSessionMessages(sessionId);
  };

  /** 在指定工作区一键新建一条绑定会话并展开聚焦到中间对话工作台。 */
  const handleNewSessionInWorkspace = (wsName: string): void => {
    exportSessionAbortRef.current?.abort();
    exportSessionAbortRef.current = null;
    setExportingSessionMd(false);
    cancelActiveRun();
    messagesRequestIdRef.current += 1;
    const newId = generateWorkspaceSessionId();
    const activeBot = botsList.find((b) => b.id === selectedBotId) ?? botsList[0];
    const draftItem: WorkspaceSessionListItem = {
      id: newId,
      title: '新对话',
      botId: activeBot?.id ?? '',
      botName: activeBot?.name ?? '助手',
      workspace: wsName,
      state: 'idle',
      steps: 0,
      updatedAt: Date.now(),
      kind: 'front',
      isDraft: true,
    };
    setDraftSessions((prev) => [draftItem, ...prev.filter((d) => d.workspace !== wsName || !d.isDraft)]);
    selectedWsNameRef.current = wsName;
    setSelectedWsName(wsName);
    activeSessionIdRef.current = newId;
    setActiveSessionId(newId);
    setSessionMessages([]);
    setSessionMessagesError(undefined);
    setMainTab('sessions');
    setMobileWsDrawerOpen(false);
    setCollapsedWorkspaces((prev) => {
      if (!prev.has(wsName)) return prev;

      const next = new Set(prev);
      next.delete(wsName);
      return next;
    });
  };

  /** 打开新增/绑定工作区弹窗并重置表单。 */
  const handleOpenAddWorkspaceModal = (): void => {
    setAddWsMode('create');
    setAddWsName('');
    setAddWsPath('');
    setAddWsCreateIfMissing(false);
    setAddWsError(undefined);
    setAddModalOpen(true);
  };

  /** 提交新增空白项目目录或绑定本机已有文件夹。 */
  const handleSubmitAddWorkspace = async (): Promise<void> => {
    const cleanName = addWsName.trim();
    if (cleanName.length === 0) {
      setAddWsError('请输入工作区名称');
      return;
    }
    if (!SAFE_WORKSPACE_NAME_RE.test(cleanName)) {
      setAddWsError('工作区名称仅允许字母、数字、下划线、短横线与中文');
      return;
    }
    if (cleanName === 'default') {
      setAddWsError('default 为内置默认工作区保留名，请更换其他名称');
      return;
    }

    const cleanPath = addWsPath.trim();
    if (addWsMode === 'bind' && cleanPath.length === 0) {
      setAddWsError('请输入要绑定的本机文件夹路径');
      return;
    }

    setAddWsSubmitting(true);
    setAddWsError(undefined);
    let targetBindPath: string | undefined;
    if (addWsMode === 'bind') {
      targetBindPath = cleanPath;
    }
    try {
      const created = await createOrBindWorkspaceApi({
        name: cleanName,
        path: targetBindPath,
        createIfMissing: addWsMode === 'create' || addWsCreateIfMissing,
      });
      setAddModalOpen(false);
      void message.success(`工作区「${created.name}」已添加`);
      await refreshWorkspaces();
      handleSelectWorkspace(created.name);
      setMainTab('sessions');
    } catch (err: unknown) {
      setAddWsError(sharedUi.getReadableError(err));
    } finally {
      setAddWsSubmitting(false);
    }
  };

  /** 移除工作区登记（默认只解绑登记绝不删除磁盘原文件）。 */
  const handleRemoveWorkspace = async (wsName: string): Promise<void> => {
    setRemovingWorkspaceName(wsName);
    try {
      await deleteWorkspaceRegistrationApi(wsName);
      void message.success(`已移除工作区「${wsName}」登记（磁盘原文件未改动）`);
      setDraftSessions((prev) => prev.filter((d) => d.workspace !== wsName));
      await refreshWorkspaces();
      if (selectedWsNameRef.current === wsName || selectedWsName === wsName) {
        cancelActiveRun();
        messagesRequestIdRef.current += 1;
        selectedWsNameRef.current = 'default';
        activeSessionIdRef.current = undefined;
        setSelectedWsName('default');
        setActiveSessionId(undefined);
        setSessionMessages([]);
        setCurrentDirPath('');
        setSelectedFilePath(undefined);
        setFilePreview(undefined);
      }
    } catch (err: unknown) {
      void message.error(`移除失败：${sharedUi.getReadableError(err)}`);
    } finally {
      setRemovingWorkspaceName(undefined);
    }
  };

  /** 在当前工作区直接发送对话消息并实时流式/刷新展示回复（强绑定 runToken 防跨会话串写）。 */
  const handleSendWorkspaceMessage = async (): Promise<void> => {
    const cleanText = composerText.trim();
    const targetWorkspace = selectedWsNameRef.current || selectedWsName;
    if (cleanText.length === 0 || sendingMessage || targetWorkspace.length === 0) return;

    const currentSessionId = activeSessionIdRef.current ?? activeSessionId;
    const resolvedSessionId = currentSessionId ?? generateWorkspaceSessionId();
    if (currentSessionId === undefined) {
      const activeBot = botsList.find((b) => b.id === selectedBotId) ?? botsList[0];
      setDraftSessions((prev) => [
        {
          id: resolvedSessionId,
          title: formatWorkspaceSessionTitle(cleanText, resolvedSessionId),
          botId: activeBot?.id ?? '',
          botName: activeBot?.name ?? '助手',
          workspace: targetWorkspace,
          state: 'running',
          steps: 0,
          updatedAt: Date.now(),
          kind: 'front',
          isDraft: true,
        },
        ...prev,
      ]);
      activeSessionIdRef.current = resolvedSessionId;
      setActiveSessionId(resolvedSessionId);
    }

    activeRunRef.current?.controller.abort();
    const controller = new AbortController();
    const runToken = {
      controller,
      workspace: targetWorkspace,
      sessionId: resolvedSessionId,
    };
    activeRunRef.current = runToken;

    /** 判断当前发送轮次是否仍为活跃运行令牌且未在切换后失效。 */
    const isRunActive = (): boolean => {
      return activeRunRef.current?.controller === controller && !isAbortSignalCancelled(controller.signal);
    };

    setComposerText('');
    setSendingMessage(true);
    setPendingUserText(cleanText);
    setActiveLiveStep('正在提交至工作区会话…');
    setSessionMessagesError(undefined);
    setSessionTitleOverrides((prev) => {
      if (Object.hasOwn(prev, resolvedSessionId)) return prev;

      return { ...prev, [resolvedSessionId]: formatWorkspaceSessionTitle(cleanText, resolvedSessionId) };
    });

    try {
      const payload: types.SendMessagePayload = {
        text: cleanText,
        bot: selectedBotId.trim() || undefined,
        from: 'web-ui',
        workspace: targetWorkspace,
        sessionId: resolvedSessionId,
      };

      let asyncAccepted: types.SendMessageAsyncResponse | undefined;
      try {
        asyncAccepted = await api.sendMessageAsync(payload, controller.signal);
      } catch (asyncErr: unknown) {
        if (!isRunActive()) return;

        const isUnsupportedAsync =
          asyncErr instanceof api.JimuApiError
          && asyncErr.statusCode === 404
          && (asyncErr.code === 'HTTP_404' || asyncErr.code === 'FST_ERR_NOT_FOUND');
        if (!isUnsupportedAsync) {
          throw asyncErr;
        }
      }

      if (!isRunActive()) return;

      if (asyncAccepted === undefined) {
        setActiveLiveStep('同步推理执行中…');
        const syncRes = await api.sendMessage(payload, controller.signal);
        if (!isRunActive()) return;

        runToken.sessionId = syncRes.sessionId;
        activeSessionIdRef.current = syncRes.sessionId;
        setActiveSessionId(syncRes.sessionId);
        setDraftSessions((prev) => prev.filter((d) => d.id !== syncRes.sessionId));
        await Promise.all([
          loadSessionMessages(syncRes.sessionId, controller.signal),
          refreshSessions(controller.signal),
        ]);
        return;
      }

      const acceptedSessionId = asyncAccepted.sessionId;
      runToken.sessionId = acceptedSessionId;
      activeSessionIdRef.current = acceptedSessionId;
      setActiveSessionId(acceptedSessionId);
      setDraftSessions((prev) => prev.filter((d) => d.id !== acceptedSessionId));
      setActiveLiveStep('已受理，正在监听实时执行步骤…');

      await api.subscribeSessionEvents({
        sessionId: acceptedSessionId,
        signal: controller.signal,
        onTrace: (traceItem) => {
          if (!isRunActive()) return;

          const toolName = traceItem.facts.toolName;
          if (typeof toolName === 'string' && toolName.trim().length > 0) {
            setActiveLiveStep(`#${String(traceItem.seq)} ${traceItem.eventName} (${toolName.trim()})`);
            return;
          }
          setActiveLiveStep(`#${String(traceItem.seq)} ${traceItem.eventName}`);
        },
        onSession: (sessPayload) => {
          if (!isRunActive()) return;

          if (sessPayload.steps > 0) {
            setActiveLiveStep(`推理中 · 已完成 ${String(sessPayload.steps)} 步`);
          }
        },
      });
      if (!isRunActive()) return;

      await Promise.all([
        loadSessionMessages(acceptedSessionId, controller.signal),
        refreshSessions(controller.signal),
      ]);
    } catch (sendErr: unknown) {
      if (!isRunActive()) return;

      void message.error(`发送失败：${sharedUi.getReadableError(sendErr)}`);
      setComposerText(cleanText);
    } finally {
      if (activeRunRef.current?.controller === controller) {
        activeRunRef.current = null;
        if (!isAbortSignalCancelled(controller.signal)) {
          setPendingUserText(undefined);
          setActiveLiveStep(undefined);
          setSendingMessage(false);
        }
      }
    }
  };

  /** 停止当前正在运行中的工作区会话（优先取 activeRunRef 绑定的真实 sessionId，避免误杀其他会话）。 */
  const handleStopWorkspaceMessage = (): void => {
    const targetId = activeRunRef.current?.sessionId ?? activeSessionIdRef.current ?? activeSessionId;
    cancelActiveRun();
    if (targetId === undefined) return;

    void api
      .stopSession(targetId)
      .then(() => {
        void message.info('已请求停止当前会话');
        if (activeSessionIdRef.current === targetId) {
          void loadSessionMessages(targetId);
        }
        void refreshSessions();
      })
      .catch((stopErr: unknown) => {
        void message.warning(`停止失败：${sharedUi.getReadableError(stopErr)}`);
      });
  };

  /** 点击目录树中某一项：目录进入下级，文件加载只读预览并在手机端自动切入预览页。 */
  const handleClickTreeEntry = (entry: types.WorkspaceTreeEntry): void => {
    if (entry.isDir) {
      setCurrentDirPath(entry.path);
      setTreeFilterText('');
      return;
    }
    if (props.isCompactViewport) {
      setMobileTab('preview');
    }
    void loadFilePreview(selectedWsName, entry.path);
  };

  const visibleTreeEntries = react.useMemo<types.WorkspaceTreeEntry[]>(() => {
    const kw = treeFilterText.trim().toLowerCase();
    if (kw.length === 0) return treeEntries;

    return treeEntries.filter((entry) => entry.name.toLowerCase().includes(kw));
  }, [treeEntries, treeFilterText]);

  const visibleLocks = react.useMemo<types.SwarmLockSnapshot[]>(() => {
    if (!filterLocksByCurrentWs || selectedWsName.length === 0) return locksList;

    return locksList.filter((lock) => lock.workspace === selectedWsName);
  }, [locksList, filterLocksByCurrentWs, selectedWsName]);

  const activeWorkspace = workspaces.find((w) => w.name === selectedWsName);
  const currentWsSessions = sessionsByWorkspace.get(selectedWsName) ?? [];
  const activeSessionSummary = currentWsSessions.find((s) => s.id === activeSessionId);
  const canExportActiveSession =
    activeSessionId !== undefined && activeSessionId.trim().length > 0 && activeSessionSummary?.isDraft !== true;

  /** 一键导出当前工作区选中会话为 Obsidian 兼容 Markdown 文件。 */
  const handleExportWorkspaceSessionMarkdown = async (): Promise<void> => {
    if (!canExportActiveSession || activeSessionId === undefined || exportingSessionMd) return;

    exportSessionAbortRef.current?.abort();
    const controller = new AbortController();
    exportSessionAbortRef.current = controller;
    setExportingSessionMd(true);
    try {
      const exportResult = await api.exportSessionMarkdown(activeSessionId, controller.signal);
      if (controller.signal.aborted) return;

      void message.success(`已导出会话 Markdown：${exportResult.filename}`);
    } catch (exportError: unknown) {
      if (controller.signal.aborted) return;

      void message.error(`导出会话失败：${sharedUi.getReadableError(exportError)}`);
    } finally {
      if (exportSessionAbortRef.current === controller) {
        exportSessionAbortRef.current = null;
        setExportingSessionMd(false);
      }
    }
  };

  const breadcrumbs = getBreadcrumbSegments(currentDirPath);
  const parentDirPath = getParentRelativePath(currentDirPath);
  const isAtRootDir = currentDirPath.trim().length === 0 || currentDirPath.trim() === '.';
  const isMarkdownPreviewable =
    selectedFilePath !== undefined
    && (selectedFilePath.toLowerCase().endsWith('.md') || selectedFilePath.toLowerCase().endsWith('.mdx'));

  const showTreePane = !props.isCompactViewport || mobileTab === 'tree';
  const showRightPane = !props.isCompactViewport || mobileTab === 'preview';

  let mdToggleLabel = 'Markdown 渲染';
  if (renderMarkdownFile) {
    mdToggleLabel = '源码模式';
  }

  let sendPlaceholder = '选择左侧工作区后可直接输入指令…';
  if (selectedWsName.length > 0) {
    sendPlaceholder = `在项目工作区「${selectedWsName}」中直接对话或下达编码任务（Enter 发送，Shift+Enter 换行）…`;
  }

  let activeSessionStatusBadge: SessionStatusBadgeMeta | undefined;
  if (activeSessionSummary !== undefined) {
    activeSessionStatusBadge = SESSION_STATUS_META[activeSessionSummary.state];
  }

  const wsSidebarNode = (
    <WorkspaceProjectTreePanel
      workspaces={workspaces}
      available={workspacesAvailable}
      loading={loadingWorkspaces}
      loadingSessions={loadingSessions}
      selectedWsName={selectedWsName}
      activeSessionId={activeSessionId}
      sessionsByWorkspace={sessionsByWorkspace}
      collapsedWorkspaces={collapsedWorkspaces}
      removingWorkspaceName={removingWorkspaceName}
      onSelectWorkspace={handleSelectWorkspace}
      onToggleCollapse={handleToggleCollapseWorkspace}
      onSelectSession={handleSelectSession}
      onNewSessionInWorkspace={handleNewSessionInWorkspace}
      onOpenAddModal={handleOpenAddWorkspaceModal}
      onRemoveWorkspace={handleRemoveWorkspace}
      onRefresh={async () => {
        await Promise.all([refreshWorkspaces(), refreshSessions()]);
      }}
    />
  );

  return (
    <div className="jb-ws-shell">
      <style>{WORKSPACE_SCOPED_CSS}</style>

      {/* 顶部栏：当前工作区标识 + 轻量主区标签切换 + 全局刷新 */}
      <header className="jb-mode-header">
        <div className="jb-mode-header__left">
          {props.isCompactViewport && (
            <antd.Button
              size="small"
              icon={<antdIcons.DatabaseOutlined />}
              aria-label="切换项目工作区与会话"
              onClick={() => setMobileWsDrawerOpen(true)}
            />
          )}
          <span className="jb-mode-header__title">📁 Workspace</span>
          {selectedWsName.length > 0 && (
            <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
              {selectedWsName}
            </antd.Tag>
          )}
        </div>

        <div className="jb-mode-header__filters">
          <antd.Segmented
            size="small"
            value={mainTab}
            options={[
              { label: '💬 对话会话', value: 'sessions' },
              { label: '📁 目录文件', value: 'files' },
              { label: '🧠 记忆与锁', value: 'locks' },
            ]}
            onChange={(val) => {
              if (val === 'files' || val === 'locks' || val === 'sessions') {
                setMainTab(val);
              }
            }}
          />
        </div>

        <div className="jb-mode-header__right">
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={loadingWorkspaces || loadingSessions || loadingTree || loadingLocks}
            onClick={() => {
              void refreshWorkspaces();
              void refreshSessions();
              void refreshSwarmLocks();
              if (selectedWsName.length > 0) {
                void loadDirectoryTree(selectedWsName, currentDirPath);
              }
              if (activeSessionId !== undefined && activeSessionSummary?.isDraft !== true) {
                void loadSessionMessages(activeSessionId);
              }
            }}
          >
            <span className="jb-btn-label">刷新</span>
          </antd.Button>
        </div>
      </header>

      {/* 主体：左栏（项目工作区树 + 会话列表） + 中右主区 */}
      <div className="jb-ws-body">
        {!props.isCompactViewport && (
          <aside className="jb-ws-list-pane jb-ws-list-pane--projects" aria-label="项目工作区与会话列表">
            {wsSidebarNode}
          </aside>
        )}

        <main className="jb-ws-main-pane">
          {/* 标签 1（默认）：💬 对话会话 */}
          {mainTab === 'sessions' && (
            <section className="jb-ws-chat-shell" aria-label="工作区会话对话">
              <div className="jb-ws-chat-bar">
                <div className="jb-ws-chat-bar__info">
                  <strong>{activeSessionSummary?.title ?? (selectedWsName || '工作区会话')}</strong>
                  {activeSessionStatusBadge !== undefined && (
                    <antd.Tag color={activeSessionStatusBadge.tagColor} style={{ marginInlineEnd: 0 }}>
                      {activeSessionStatusBadge.label}
                    </antd.Tag>
                  )}
                  {activeSessionSummary !== undefined && (
                    <span className="jb-mono-chip">{String(activeSessionSummary.steps)} 步</span>
                  )}
                  {activeWorkspace !== undefined && activeWorkspace.root.length > 0 && (
                    <span className="jb-ws-chat-bar__path" title={activeWorkspace.root}>
                      {activeWorkspace.root}
                    </span>
                  )}
                </div>

                <div className="jb-ws-chat-bar__actions">
                  <antd.Tooltip title="导出当前会话为 Obsidian Markdown">
                    <antd.Button
                      size="small"
                      icon={<antdIcons.DownloadOutlined />}
                      loading={exportingSessionMd}
                      disabled={!canExportActiveSession}
                      aria-label="导出当前会话为 Markdown"
                      onClick={() => void handleExportWorkspaceSessionMarkdown()}
                    >
                      导出 MD
                    </antd.Button>
                  </antd.Tooltip>
                  {props.onOpenSession !== undefined
                    && activeSessionId !== undefined
                    && activeSessionSummary?.isDraft !== true && (
                      <antd.Button
                        size="small"
                        icon={<antdIcons.ExportOutlined />}
                        onClick={() => props.onOpenSession?.(activeSessionId, selectedWsName)}
                      >
                        主窗打开
                      </antd.Button>
                    )}
                  {selectedWsName.length > 0 && (
                    <antd.Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<antdIcons.PlusOutlined />}
                      onClick={() => handleNewSessionInWorkspace(selectedWsName)}
                    >
                      新建会话
                    </antd.Button>
                  )}
                </div>
              </div>

              <div className="jb-ws-chat-scroll" ref={chatScrollRef}>
                {wsListError !== undefined && (
                  <antd.Alert type="warning" showIcon message="工作区查询失败" description={wsListError} />
                )}

                {selectedWsName.length > 0 && activeSessionId === undefined && pendingUserText === undefined && (
                  <div className="jb-ws-chat-empty-card">
                    <h3 className="jb-ws-chat-empty-card__title">
                      工作区「{selectedWsName}」暂无对话会话
                    </h3>
                    <p className="jb-ws-chat-empty-card__desc">
                      每个工作区都是独立项目文件夹，可在同一文件夹下并行维护多个任务对话，所有文件操作自动锁定在工作区目录边界内。
                    </p>
                    {activeWorkspace !== undefined && activeWorkspace.root.length > 0 && (
                      <div className="jb-ws-chat-empty-card__path">{activeWorkspace.root}</div>
                    )}
                    <antd.Button
                      type="primary"
                      icon={<antdIcons.MessageOutlined />}
                      onClick={() => handleNewSessionInWorkspace(selectedWsName)}
                    >
                      在此工作区开始新对话
                    </antd.Button>
                  </div>
                )}

                {activeSessionId !== undefined && loadingSessionMessages && sessionMessages.length === 0 && (
                  <div className="jb-ops-loading">
                    <antd.Spin size="small" />
                    <span>正在加载会话消息…</span>
                  </div>
                )}

                {activeSessionId !== undefined && sessionMessagesError !== undefined && (
                  <antd.Alert type="warning" showIcon message="读取会话消息失败" description={sessionMessagesError} />
                )}

                {activeSessionId !== undefined
                  && !loadingSessionMessages
                  && sessionMessagesError === undefined
                  && sessionMessages.length === 0
                  && pendingUserText === undefined && (
                    <div className="jb-ws-chat-empty-card">
                      <h3 className="jb-ws-chat-empty-card__title">
                        新对话已绑定工作区「{selectedWsName}」
                      </h3>
                      <p className="jb-ws-chat-empty-card__desc">
                        在下方输入框发送第一条消息即可启动该会话（支持多轮续聊与文件工具调用）。
                      </p>
                      {activeWorkspace !== undefined && activeWorkspace.root.length > 0 && (
                        <div className="jb-ws-chat-empty-card__path">{activeWorkspace.root}</div>
                      )}
                    </div>
                  )}

                {sessionMessages.map((msgEntry) => {
                  const isFeishuMsg = msgEntry.channel.toLowerCase() === 'feishu';
                  const hasFailedStatus = msgEntry.status === 'failed' || msgEntry.status === 'stopped';
                  let replyTagColor = 'default';
                  if (msgEntry.status === 'failed') {
                    replyTagColor = 'error';
                  }
                  if (msgEntry.status === 'stopped') {
                    replyTagColor = 'warning';
                  }

                  return (
                    <div key={msgEntry.id} className="jb-ws-turn">
                      {msgEntry.text.trim().length > 0 && (
                        <div className="jb-ws-bubble-user-wrap">
                          <div className="jb-ws-bubble-user">{msgEntry.text}</div>
                          <div className="jb-ws-bubble-meta">
                            {isFeishuMsg && (
                              <span className="jb-session-mini-tag jb-session-mini-tag--feishu">飞书</span>
                            )}
                            <span>{sharedUi.formatCompactTime(msgEntry.createdAt)}</span>
                          </div>
                        </div>
                      )}

                      {(msgEntry.reply.trim().length > 0 || msgEntry.toolRecords.length > 0 || hasFailedStatus) && (
                        <div className="jb-ws-assistant-block">
                          <div className="jb-ws-assistant-head">
                            <span>
                              <antdIcons.RobotOutlined /> <strong>{msgEntry.botName || '助手'}</strong>
                            </span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              {hasFailedStatus && (
                                <antd.Tag color={replyTagColor} style={{ marginInlineEnd: 0 }}>
                                  {msgEntry.status}
                                </antd.Tag>
                              )}
                              <span>{sharedUi.formatCompactTime(msgEntry.updatedAt)}</span>
                            </div>
                          </div>

                          {msgEntry.toolRecords.length > 0 && (
                            <div className="jb-ws-tool-list">
                              {msgEntry.toolRecords.map((toolRec) => {
                                let toolTagColor = 'success';
                                let toolStatusText = '成功';
                                if (toolRec.isError) {
                                  toolTagColor = 'error';
                                  toolStatusText = '失败';
                                }

                                return (
                                  <details key={toolRec.callId} className="jb-ws-tool-details">
                                    <summary>
                                      <antdIcons.ToolOutlined />
                                      <span>{toolRec.name}</span>
                                      <antd.Tag color={toolTagColor} style={{ marginInlineEnd: 0 }}>
                                        {toolStatusText}
                                      </antd.Tag>
                                    </summary>
                                    <pre className="jb-ws-tool-pre">{JSON.stringify(toolRec.arguments, null, 2)}</pre>
                                    {toolRec.output.length > 0 && (
                                      <pre className="jb-ws-tool-pre">{toolRec.output}</pre>
                                    )}
                                  </details>
                                );
                              })}
                            </div>
                          )}

                          {msgEntry.reply.trim().length > 0 && (
                            <sharedUi.MarkdownContent markdownText={msgEntry.reply} />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {pendingUserText !== undefined && (
                  <div className="jb-ws-turn">
                    <div className="jb-ws-bubble-user-wrap">
                      <div className="jb-ws-bubble-user">{pendingUserText}</div>
                    </div>
                    <div className="jb-ws-assistant-block">
                      <div className="jb-ws-assistant-head">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                          <antd.Spin size="small" />
                          <span>{activeLiveStep ?? '正在处理工作区请求…'}</span>
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* 底部直接发消息输入框（显式绑定 activeWorkspace 与 sessionId） */}
              <div className="jb-ws-composer-dock">
                <div className="jb-ws-composer-inner">
                  <antd.Input.TextArea
                    value={composerText}
                    disabled={selectedWsName.length === 0 || sendingMessage}
                    autoSize={{ minRows: 2, maxRows: 5 }}
                    placeholder={sendPlaceholder}
                    variant="borderless"
                    onChange={(ev) => setComposerText(ev.target.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                        ev.preventDefault();
                        void handleSendWorkspaceMessage();
                      }
                    }}
                  />
                  <div className="jb-ws-composer-foot">
                    <div className="jb-ws-composer-left">
                      <span className="jb-mono-chip">工作区: {selectedWsName || '-'}</span>
                      {botsList.length > 0 && (
                        <select
                          className="jb-composer__model-select"
                          aria-label="选择执行机器人"
                          value={selectedBotId}
                          disabled={sendingMessage}
                          onChange={(ev) => setSelectedBotId(ev.target.value)}
                        >
                          {botsList.map((botItem) => (
                            <option key={botItem.id} value={botItem.id}>
                              {botItem.name} ({botItem.model})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {sendingMessage && (
                        <antd.Button
                          size="small"
                          danger
                          icon={<antdIcons.StopOutlined />}
                          onClick={handleStopWorkspaceMessage}
                        >
                          停止
                        </antd.Button>
                      )}
                      <antd.Button
                        size="small"
                        type="primary"
                        icon={<antdIcons.SendOutlined />}
                        disabled={selectedWsName.length === 0 || composerText.trim().length === 0 || sendingMessage}
                        loading={sendingMessage}
                        onClick={() => void handleSendWorkspaceMessage()}
                      >
                        发送
                      </antd.Button>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* 标签 2：📁 目录文件（完整保留虚拟目录树与只读代码预览） */}
          {mainTab === 'files' && (
            <div className="jb-ws-files-shell">
              <div className="jb-ws-files-subbar">
                <div className="jb-ws-breadcrumb-bar">
                  <antd.Button
                    size="small"
                    icon={<antdIcons.UpOutlined />}
                    disabled={isAtRootDir || selectedWsName.length === 0}
                    onClick={() => setCurrentDirPath(parentDirPath)}
                  >
                    上级
                  </antd.Button>
                  <antd.Breadcrumb
                    items={[
                      {
                        title: (
                          <button
                            type="button"
                            className="jb-crumb-btn"
                            onClick={() => setCurrentDirPath('')}
                          >
                            <antdIcons.HomeOutlined /> {selectedWsName || 'root'}
                          </button>
                        ),
                      },
                      ...breadcrumbs.map((seg) => ({
                        title: (
                          <button
                            type="button"
                            className="jb-crumb-btn"
                            onClick={() => setCurrentDirPath(seg.targetPath)}
                          >
                            {seg.label}
                          </button>
                        ),
                      })),
                    ]}
                  />
                </div>

                {props.isCompactViewport && (
                  <antd.Segmented
                    size="small"
                    value={mobileTab}
                    options={[
                      { label: '目录', value: 'tree' },
                      { label: '预览', value: 'preview' },
                    ]}
                    onChange={(val) => {
                      if (val === 'preview') {
                        setMobileTab('preview');
                        return;
                      }
                      setMobileTab('tree');
                    }}
                  />
                )}
              </div>

              <div className="jb-ws-files-body">
                {showTreePane && (
                  <section className="jb-ws-tree-pane" data-tour="ws-selector-tree" aria-label="目录文件列表">
                    <div className="jb-ws-tree-toolbar">
                      <antd.Input
                        size="small"
                        allowClear
                        prefix={<antdIcons.SearchOutlined />}
                        placeholder="过滤当前目录文件名…"
                        value={treeFilterText}
                        onChange={(ev) => setTreeFilterText(ev.target.value)}
                      />
                      <span className="jb-mono-chip">{String(visibleTreeEntries.length)} 项</span>
                    </div>

                    {!workspacesAvailable && (
                      <div style={{ padding: 12 }}>
                        <antd.Alert
                          type="info"
                          showIcon
                          icon={<antdIcons.InfoCircleOutlined />}
                          message="当前后端未提供工作区目录接口 (HTTP 404)"
                          description="升级包含 ./api/workspaces 路由的服务后即可浏览文件树。"
                        />
                      </div>
                    )}

                    {workspacesAvailable && !treeAvailable && (
                      <div style={{ padding: 12 }}>
                        <antd.Alert
                          type="info"
                          showIcon
                          icon={<antdIcons.InfoCircleOutlined />}
                          message="目录树接口返回 404（降级提示）"
                          description={treeError ?? '当前后端版本暂未挂载 ./api/workspaces/:name/tree 路由。'}
                        />
                      </div>
                    )}

                    {workspacesAvailable && treeAvailable && treeError !== undefined && (
                      <div style={{ padding: 12 }}>
                        <antd.Alert type="warning" showIcon message="读取目录失败" description={treeError} />
                      </div>
                    )}

                    {workspacesAvailable && treeAvailable && loadingTree && treeEntries.length === 0 && (
                      <div className="jb-ops-loading">
                        <antd.Spin size="small" />
                        <span>正在读取目录…</span>
                      </div>
                    )}

                    {workspacesAvailable && treeAvailable && (
                      <div className="jb-ws-tree-virtuoso-wrap">
                        {!isAtRootDir && (
                          <button
                            type="button"
                            className="jb-tree-row jb-tree-row--parent"
                            onClick={() => setCurrentDirPath(parentDirPath)}
                          >
                            <antdIcons.UpOutlined />
                            <span>.. 返回上一级</span>
                          </button>
                        )}

                        {!loadingTree && visibleTreeEntries.length === 0 && treeError === undefined && (
                          <div className="jb-filter-empty">当前目录为空或无匹配条目</div>
                        )}

                        {visibleTreeEntries.length > 0 && (
                          <virtuoso.Virtuoso
                            className="jb-virtuoso-list"
                            data={visibleTreeEntries}
                            computeItemKey={(_index, entry) => entry.path}
                            increaseViewportBy={400}
                            itemContent={(_index, entry) => {
                              const isActiveFile = !entry.isDir && entry.path === selectedFilePath;
                              let entryIcon = <antdIcons.FileTextOutlined className="jb-tree-icon-file" />;
                              if (entry.isDir) {
                                entryIcon = <antdIcons.FolderOutlined className="jb-tree-icon-dir" />;
                              }

                              return (
                                <div className="jb-tree-vrow">
                                  <button
                                    type="button"
                                    className="jb-tree-row"
                                    data-active={isActiveFile}
                                    onClick={() => handleClickTreeEntry(entry)}
                                  >
                                    <span className="jb-tree-row__left">
                                      {entryIcon}
                                      <span className="jb-tree-row__name" title={entry.path}>
                                        {entry.name}
                                      </span>
                                    </span>
                                    {!entry.isDir && entry.size !== null && (
                                      <span className="jb-tree-row__size">{sharedUi.formatByteSize(entry.size)}</span>
                                    )}
                                    {entry.isDir && <antdIcons.RightOutlined className="jb-tree-row__arrow" />}
                                  </button>
                                </div>
                              );
                            }}
                          />
                        )}
                      </div>
                    )}
                  </section>
                )}

                {showRightPane && (
                  <section className="jb-ws-right-pane" aria-label="文件只读预览">
                    <div className="jb-ws-preview-card" data-tour="ws-file-preview">
                      <div className="jb-ws-preview-card__head">
                        <div className="jb-ws-preview-card__title">
                          {props.isCompactViewport && (
                            <antd.Button
                              size="small"
                              icon={<antdIcons.ArrowLeftOutlined />}
                              onClick={() => setMobileTab('tree')}
                            >
                              文件目录
                            </antd.Button>
                          )}
                          <antdIcons.CodeOutlined />
                          <span className="jb-ws-preview-path" title={selectedFilePath ?? '未选择文件'}>
                            {selectedFilePath ?? '只读文件预览'}
                          </span>
                          {filePreview !== undefined && filePreview.available && (
                            <span className="jb-mono-chip">{sharedUi.formatByteSize(filePreview.byteLen)}</span>
                          )}
                          {filePreview?.truncated === true && (
                            <antd.Tag color="warning" style={{ marginInlineEnd: 0 }}>
                              已截断
                            </antd.Tag>
                          )}
                        </div>

                        {filePreview !== undefined && filePreview.available && !filePreview.isBinary && (
                          <div className="jb-ws-preview-card__actions">
                            {isMarkdownPreviewable && (
                              <antd.Button
                                size="small"
                                onClick={() => setRenderMarkdownFile((prev) => !prev)}
                              >
                                {mdToggleLabel}
                              </antd.Button>
                            )}
                            <antd.Button
                              size="small"
                              icon={<antdIcons.CopyOutlined />}
                              onClick={() => {
                                void sharedUi.copyTextSafe(filePreview.content).then((ok) => {
                                  if (ok) {
                                    void message.success('文件内容已复制');
                                  }
                                });
                              }}
                            >
                              复制
                            </antd.Button>
                          </div>
                        )}
                      </div>

                      <div className="jb-ws-preview-card__body">
                        {selectedFilePath === undefined && (
                          <div className="jb-ws-preview-empty">
                            <antd.Empty
                              image={antd.Empty.PRESENTED_IMAGE_SIMPLE}
                              description="在左侧目录中点击任意文本文件进行只读预览"
                            />
                          </div>
                        )}

                        {selectedFilePath !== undefined && loadingFile && (
                          <div className="jb-ops-loading">
                            <antd.Spin size="small" />
                            <span>正在加载文件内容…</span>
                          </div>
                        )}

                        {selectedFilePath !== undefined && !loadingFile && fileError !== undefined && (
                          <antd.Alert type="warning" showIcon message="文件读取失败" description={fileError} />
                        )}

                        {selectedFilePath !== undefined
                          && !loadingFile
                          && filePreview !== undefined
                          && !filePreview.available && (
                            <antd.Alert
                              type="info"
                              showIcon
                              icon={<antdIcons.InfoCircleOutlined />}
                              message="文件预览接口不可用 (HTTP 404)"
                              description={filePreview.errorHint ?? '当前后端暂未提供 ./api/workspaces/:name/file 路由。'}
                            />
                          )}

                        {selectedFilePath !== undefined
                          && !loadingFile
                          && filePreview !== undefined
                          && filePreview.available
                          && filePreview.isBinary && (
                            <antd.Alert
                              type="info"
                              showIcon
                              message="二进制文件暂不支持文本预览"
                              description={`文件大小：${sharedUi.formatByteSize(filePreview.byteLen)}`}
                            />
                          )}

                        {selectedFilePath !== undefined
                          && !loadingFile
                          && filePreview !== undefined
                          && filePreview.available
                          && !filePreview.isBinary
                          && renderMarkdownFile && <sharedUi.MarkdownContent markdownText={filePreview.content} />}

                        {selectedFilePath !== undefined
                          && !loadingFile
                          && filePreview !== undefined
                          && filePreview.available
                          && !filePreview.isBinary
                          && !renderMarkdownFile && <pre className="jb-ws-code-pre">{filePreview.content}</pre>}
                      </div>
                    </div>
                  </section>
                )}
              </div>
            </div>
          )}

          {/* 标签 3：🧠 记忆与锁（收归辅助观测面板） */}
          {mainTab === 'locks' && (
            <div className="jb-ws-locks-shell">
              <div className="jb-ws-ops-grid">
                <div className="jb-ws-subpanel" data-tour="ws-swarm-locks">
                  <div className="jb-ws-subpanel__head">
                    <span className="jb-ws-subpanel__title">
                      <antdIcons.LockOutlined /> 活跃读写锁 ({String(visibleLocks.length)})
                    </span>
                    <div className="jb-ws-subpanel__tools">
                      {selectedWsName.length > 0 && (
                        <antd.Checkbox
                          checked={filterLocksByCurrentWs}
                          onChange={(ev) => setFilterLocksByCurrentWs(ev.target.checked)}
                        >
                          仅 {selectedWsName}
                        </antd.Checkbox>
                      )}
                      <antd.Button
                        size="small"
                        type="text"
                        loading={loadingLocks}
                        icon={<antdIcons.ReloadOutlined />}
                        aria-label="刷新读写锁"
                        onClick={() => void refreshSwarmLocks()}
                      />
                    </div>
                  </div>

                  <div className="jb-ws-subpanel__body">
                    {!locksAvailable && (
                      <antd.Alert type="info" showIcon message="蜂群锁插件（swarm）未挂载 (404)" />
                    )}
                    {locksAvailable && visibleLocks.length === 0 && (
                      <div className="jb-filter-empty">当前无活跃工作区读写锁</div>
                    )}
                    {locksAvailable
                      && visibleLocks.map((lockItem) => {
                        let lockColor = 'blue';
                        let lockLabel = '只读 readonly';
                        if (lockItem.lockMode === 'write') {
                          lockColor = 'error';
                          lockLabel = '独占写 write';
                        }
                        return (
                          <div key={lockItem.lockId} className="jb-ws-lock-row">
                            <div className="jb-ws-lock-row__top">
                              <antd.Tag color={lockColor} style={{ marginInlineEnd: 0 }}>
                                {lockLabel}
                              </antd.Tag>
                              <strong>{lockItem.workspace}</strong>
                              <span className="jb-mono-chip">{lockItem.workerName}</span>
                            </div>
                            <div className="jb-ws-lock-row__meta">
                              <span>batch: {lockItem.batchId}</span>
                              <span>session: {lockItem.childSessionId}</span>
                              <span>{sharedUi.formatClockTime(lockItem.acquiredAt)}</span>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>

                <div className="jb-ws-subpanel" data-tour="ws-memory-search">
                  <div className="jb-ws-subpanel__head">
                    <span className="jb-ws-subpanel__title">
                      <antdIcons.SearchOutlined /> 关联记忆快搜
                      {memoryResult !== undefined && memoryResult.available && (
                        <span className="jb-mono-chip">{memoryResult.engine}</span>
                      )}
                    </span>
                    {selectedWsName.length > 0 && (
                      <antd.Checkbox
                        checked={memoryScopeToWs}
                        onChange={(ev) => setMemoryScopeToWs(ev.target.checked)}
                      >
                        限当前工作区
                      </antd.Checkbox>
                    )}
                  </div>

                  <div className="jb-ws-memory-search-bar">
                    <antd.Input
                      size="small"
                      allowClear
                      value={memoryQuery}
                      placeholder="输入关键词检索记忆（留空查最近条目）…"
                      onChange={(ev) => setMemoryQuery(ev.target.value)}
                      onPressEnter={() => void runMemorySearch()}
                    />
                    <antd.Button
                      size="small"
                      type="primary"
                      loading={loadingMemory}
                      onClick={() => void runMemorySearch()}
                    >
                      检索
                    </antd.Button>
                  </div>

                  <div className="jb-ws-subpanel__body">
                    {memoryError !== undefined && (
                      <antd.Alert type="warning" showIcon message="记忆检索失败" description={memoryError} />
                    )}

                    {memoryResult !== undefined && !memoryResult.available && (
                      <antd.Alert type="info" showIcon message="记忆插件（memory）未挂载 (404)" />
                    )}

                    {memoryResult !== undefined
                      && memoryResult.available
                      && memoryResult.degraded
                      && memoryResult.warning !== undefined && (
                        <antd.Alert type="warning" showIcon message={memoryResult.warning} />
                      )}

                    {memoryResult !== undefined
                      && memoryResult.available
                      && memoryResult.items.length === 0
                      && !loadingMemory && <div className="jb-filter-empty">未命中关联记忆条目</div>}

                    {memoryResult !== undefined
                      && memoryResult.available
                      && memoryResult.items.map((hitItem) => (
                        <div key={`${hitItem.docId}-${String(hitItem.version)}`} className="jb-ws-memory-hit">
                          <div className="jb-ws-memory-hit__head">
                            <strong className="jb-ws-memory-hit__title">{hitItem.title || hitItem.docId}</strong>
                            <span className="jb-ws-memory-hit__badges">
                              <antd.Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                                {hitItem.matchSource}
                              </antd.Tag>
                              <span className="jb-mono-chip">{hitItem.scope}</span>
                            </span>
                          </div>
                          <div className="jb-ws-memory-hit__snippet">{hitItem.content}</div>
                          {hitItem.tags.length > 0 && (
                            <div className="jb-ws-memory-hit__tags">
                              {hitItem.tags.map((tagName) => (
                                <span key={tagName} className="jb-task-tag-chip">
                                  #{tagName}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* 添加 / 绑定工作区弹窗 */}
      <antd.Modal
        open={addModalOpen}
        title="添加项目工作区"
        footer={null}
        onCancel={() => {
          if (!addWsSubmitting) {
            setAddModalOpen(false);
          }
        }}
      >
        <div className="jb-auth-form">
          <antd.Segmented
            block
            value={addWsMode}
            options={[
              { label: '新建空白项目目录', value: 'create' },
              { label: '绑定本机已有文件夹路径', value: 'bind' },
            ]}
            onChange={(val) => {
              setAddWsError(undefined);
              if (val === 'bind') {
                setAddWsMode('bind');
                return;
              }
              setAddWsMode('create');
            }}
          />

          <div className="jb-auth-field">
            <label className="jb-auth-field__label" htmlFor="jb-add-ws-name">
              工作区名称
            </label>
            <antd.Input
              id="jb-add-ws-name"
              value={addWsName}
              placeholder="例如 my-project 或 后端重构项目"
              onChange={(ev) => setAddWsName(ev.target.value)}
              onPressEnter={() => void handleSubmitAddWorkspace()}
            />
            <span className="jb-form-hint">仅支持字母、数字、下划线、短横线与中文，不可包含路径分隔符</span>
          </div>

          {addWsMode === 'bind' && (
            <div className="jb-auth-field">
              <label className="jb-auth-field__label" htmlFor="jb-add-ws-path">
                本机文件夹路径
              </label>
              <antd.Input
                id="jb-add-ws-path"
                value={addWsPath}
                placeholder="输入本机绝对路径或相对数据目录的子路径"
                onChange={(ev) => setAddWsPath(ev.target.value)}
                onPressEnter={() => void handleSubmitAddWorkspace()}
              />
              <antd.Checkbox
                checked={addWsCreateIfMissing}
                onChange={(ev) => setAddWsCreateIfMissing(ev.target.checked)}
              >
                若目标文件夹不存在则自动创建
              </antd.Checkbox>
            </div>
          )}

          {addWsMode === 'create' && (
            <div className="jb-form-hint">将在服务端工作区目录自动创建独立项目文件夹，可立即发起多条绑定会话。</div>
          )}

          {addWsError !== undefined && (
            <antd.Alert type="error" showIcon message={addWsError} />
          )}

          <div className="jb-auth-form__actions">
            <antd.Button
              disabled={addWsSubmitting}
              onClick={() => setAddModalOpen(false)}
            >
              取消
            </antd.Button>
            <antd.Button
              type="primary"
              loading={addWsSubmitting}
              onClick={() => void handleSubmitAddWorkspace()}
            >
              确认添加
            </antd.Button>
          </div>
        </div>
      </antd.Modal>

      {/* 手机端项目工作区与会话抽屉 */}
      <antd.Drawer
        open={mobileWsDrawerOpen}
        placement="left"
        title="项目工作区与会话"
        size={300}
        onClose={() => setMobileWsDrawerOpen(false)}
        styles={{ body: { padding: 10, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
        {wsSidebarNode}
      </antd.Drawer>
    </div>
  );
}
