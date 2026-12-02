/**
 * JimuBots v0.8.001 主界面聚合控制台入口：
 * 左侧固定极窄图标轨（Bots 对话 / Tasks 任务清单 / Workspace 工作区 3 模式一键切换 + 底部固定刷新/主题/设置/双版本徽标），
 * Bots 模式保留动态机器人、react-virtuoso 会话与消息虚拟流、Tiptap 富文本输入框、202+SSE 实时流及事件轨迹/审批双抽屉，
 * 移动端（< 768px）自动切换为顶部紧凑导航轨，确保 0 溢出。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactDomClient from 'react-dom/client';
import * as virtuoso from 'react-virtuoso';
import * as archNavMenu from '@web/ArchNavMenu';
import * as botSessionsTab from '@web/BotSessionsTab';
import * as botsSidebar from '@web/BotsSidebar';
import * as causalArchView from '@web/CausalArchView';
import * as chatTurnHelpers from '@web/ChatTurnHelpers';
import * as contextPanel from '@web/ContextPanel';
import * as desktopAttention from '@web/DesktopAttention';
import * as interactiveGuide from '@web/InteractiveGuide';
import * as peerNodeModal from '@web/PeerNodeModal';
import * as replyAckDrawer from '@web/ReplyAckDrawer';
import * as replyAutoAck from '@web/ReplyAutoAck';
import * as replyQuoteBar from '@web/ReplyQuoteBar';
import * as resizableColumns from '@web/ResizableColumns';
import * as sharedUi from '@web/SharedUi';
import * as skeletonSpineView from '@web/SkeletonSpineView';
import * as tasksView from '@web/TasksView';
import * as themeMod from '@web/Theme';
import * as tiptapComposer from '@web/TiptapComposer';
import * as titleBar from '@web/TitleBar';
import * as tutorialView from '@web/TutorialView';
import * as workspaceView from '@web/WorkspaceView';
import * as api from './Api.ts';
import * as botSelectionHelpers from './BotSelectionHelpers.ts';
import * as consoleCaps from './ConsoleCapabilities.ts';
import * as guideData from './GuideData.ts';
import * as nativeLinks from './NativeLinks.ts';
import * as nativeShell from './NativeShell.ts';
import * as sessionModel from './SessionModel.ts';
import type * as types from './Types.ts';

/** 浏览器 localStorage 保存最近激活主模式的键名。 */
const ACTIVE_MODE_STORAGE_KEY = 'jimubots.web.activeMode';

/** SSE 断线重连最大尝试次数与退避等待毫秒数。 */
const MAX_SSE_RECONNECT_ATTEMPTS = 5;
const SSE_RECONNECT_DELAY_MS = 800;

/** 后台健康探针与版本升级检测轮询周期（15 秒）。 */
export const HEALTH_POLL_INTERVAL_MS = 15_000;

/** 聊天视图静止期多渠道消息（如飞书）静默实时同步轮询周期（2.5 秒）。 */
const LIVE_CHAT_SYNC_INTERVAL_MS = 2_500;

/** 空闲态检测到后台版本升级后的自动刷新提示延迟时长（1.5 秒）。 */
const AUTO_RELOAD_DELAY_MS = 1_500;

/** 托管程序状态展示查表。 */
const PROGRAM_STATUS_META: Readonly<
  Record<types.ProgramRuntimeStatus, { readonly label: string; readonly tagColor: string }>
> = {
  running: { label: '运行中', tagColor: 'success' },        /** 外部托管程序运行正常 */
  starting: { label: '启动中', tagColor: 'processing' },    /** 正在拉起并等待健康探活 */
  stopped: { label: '未启动', tagColor: 'default' },        /** 进程未启动或已停止 */
  unhealthy: { label: '异常', tagColor: 'warning' },        /** 进程在线但健康探活失败 */
  unknown: { label: '探测中', tagColor: 'default' },        /** 尚未完成首次探活 */
  failed: { label: '启动失败', tagColor: 'error' },          /** 拉起失败或异常退出 */
};

/** 账号权限角色展示标签与色标查表（遵循 JM003 禁 switch）。 */
const AUTH_ROLE_META: Readonly<
  Record<types.AuthAccountRole, { readonly label: string; readonly tagColor: string }>
> = {
  boss_admin: { label: '管理员', tagColor: 'gold' },          /** 系统管理员账号 */
  member: { label: '普通成员', tagColor: 'blue' },            /** 普通团队协同成员 */
  guest: { label: '访客', tagColor: 'default' },              /** 受限访客账号 */
  worker_relay: { label: '节点中继', tagColor: 'purple' },    /** 远端执行节点中继 */
  anonymous: { label: '未登录', tagColor: 'warning' },        /** 匿名未登录态 */
};

/** 管理员新建或编辑账号可选角色清单。 */
const MANAGED_USER_ROLE_OPTIONS: ReadonlyArray<{
  readonly value: 'boss_admin' | 'member' | 'guest';    /** 角色标识 */
  readonly label: string;                               /** 中文选项文本 */
}> = [
  { value: 'member', label: '普通成员' },
  { value: 'guest', label: '访客' },
  { value: 'boss_admin', label: '管理员' },
];

/**
 * 将认证与账号管理异常格式化为清晰中文提示（针对 429 限流补充冷却秒数）。
 * @param caughtError 捕获的请求异常对象。
 * @returns 可展示给用户的中文错误摘要。
 */
function formatAuthErrorMessage(caughtError: unknown): string {
  if (caughtError instanceof api.JimuApiError) {
    if (
      (caughtError.statusCode === 429 || caughtError.code === 'RATE_LIMITED')
      && caughtError.retryAfterSec !== undefined
      && caughtError.retryAfterSec > 0
    ) {
      const baseText = caughtError.message.trim();
      if (baseText.includes(String(caughtError.retryAfterSec))) return baseText;

      return `${baseText}（请 ${String(caughtError.retryAfterSec)} 秒后重试）`;
    }
    return caughtError.message;
  }
  return sharedUi.getReadableError(caughtError);
}

/** 欢迎页快捷引导提问词。 */
const STARTER_PROMPTS: readonly string[] = [
  '请做个简短自我介绍，并列出你当前可用的模型与工具能力。',              /** 示例一：能力自检提问 */
  '用 GFM Markdown 表格对比本地工具调用与纯对话回复的适用场景。',    /** 示例二：验证表格渲染 */
  '帮我总结一条清晰的编码自检清单（含代码框示例）。',                 /** 示例三：验证代码块复制 */
];

/**
 * 读取上次选中的主模式（bots / tasks / workspace / tutorial），默认 bots。
 * @returns 合法主模式枚举。
 */
function readStoredActiveMode(): types.PrimaryConsoleMode {
  try {
    const savedMode = window.localStorage.getItem(ACTIVE_MODE_STORAGE_KEY);
    if (savedMode === 'tasks' || savedMode === 'workspace' || savedMode === 'tutorial') {
      return savedMode;
    }

    return 'bots';
  } catch {
    return 'bots';
  }
}

/**
 * 判断当前是否以独立工作台入口打开（命中 .../workbench/ 子路径或 ?view=workbench 参数）。
 * @returns 处于独立工作台模式返回 true。
 */
function detectStandaloneWorkbenchMode(): boolean {
  if (api.isStandaloneWorkbenchPath()) return true;

  try {
    if (typeof window !== 'undefined' && typeof window.location?.search === 'string') {
      return new URLSearchParams(window.location.search).get('view') === 'workbench';
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * 解析 CTList 页面相对入口地址（在独立工作台子路径下自适应升级为 `../ctlist/`）。
 * @param view 子视图模式（默认 `ctlist` 主清单，`decisions` 直达待拍板决策中心）。
 * @param standaloneWorkbench 是否处于独立工作台模式。
 * @returns 适配当前路径深度的可嵌入 CTList URL。
 */
export function resolveCtlistEmbedHref(
  view: 'ctlist' | 'decisions' = 'ctlist',
  standaloneWorkbench = false,
): string {
  let baseRel = './ctlist/';
  if (view === 'decisions') {
    baseRel = './ctlist/?view=decisions';
  }
  if (api.isStandaloneWorkbenchPath()) return api.resolveAppRelativeHref(baseRel);

  if (standaloneWorkbench && (typeof window === 'undefined' || window.location.pathname === '/')) {
    return `..${baseRel.slice(1)}`;
  }

  return api.resolveAppRelativeHref(baseRel);
}

/** 助手回复末尾全链路调试追踪附录起始标记匹配正则。 */
const DEBUG_TRACE_APPENDIX_RE = /(?:^|\n)(?:(?:---|\*\*\*|━━━+)\s*\n+)?(?:#{1,4}\s*)?\[本轮全链路调试追踪\][^\n]*/u;

/** 当前激活会话的轻量化同步指纹快照（用于无感增量合并去重）。 */
interface ActiveSessionSyncSnapshot {
  readonly id: string;                 /** 会话主键 ID */
  readonly state: types.SessionState;  /** 最近同步会话状态 */
  readonly steps: number;              /** 最近同步累计步数 */
  readonly updatedAt: number;          /** 最近同步更新毫秒时间戳 */
  readonly reply: string;              /** 最近同步回复摘要 */
  readonly transcriptLen: number;      /** 最近同步消息轨迹条数 */
  readonly lastMsgKey: string;         /** 末条轨迹消息内容指纹 */
  readonly relayPendingKey: string;    /** 外部 Relay AI 挂起态指纹 */
}

/**
 * 为持久化会话记录构造轻量化同步指纹快照。
 * @param record 服务端返回的完整会话记录。
 * @returns 同步指纹快照对象。
 */
function buildSessionSyncSnapshot(record: types.StoredSessionRecord): ActiveSessionSyncSnapshot {
  const lastMsg = record.transcript[record.transcript.length - 1];
  let lastMsgKey = '';
  if (lastMsg !== undefined) {
    const tailSnippet = lastMsg.text.slice(-32);
    const attCount = lastMsg.attachments?.length ?? 0;
    lastMsgKey =
      `${lastMsg.role}:${String(lastMsg.timestamp)}:${String(lastMsg.text.length)}:`
      + `${String(attCount)}:${tailSnippet}`;
  }
  const parsedRelay = api.parseRelayPendingMeta(record.meta?.relayPending);
  return {
    id: record.id,
    state: record.state,
    steps: record.steps,
    updatedAt: record.updatedAt,
    reply: record.reply,
    transcriptLen: record.transcript.length,
    lastMsgKey,
    relayPendingKey: sessionModel.buildRelayPendingCompareKey(parsedRelay),
  };
}

/**
 * 判断服务端新拉取的会话记录相比本地上次同步快照是否存在实质更新。
 * @param prevSnapshot 上次同步快照。
 * @param nextRecord 最新服务端会话记录。
 * @returns 存在新消息或状态/步数变化返回 true。
 */
function hasSessionRecordChanged(
  prevSnapshot: ActiveSessionSyncSnapshot | undefined,
  nextRecord: types.StoredSessionRecord,
): boolean {
  if (prevSnapshot === undefined) return true;

  const nextSnapshot = buildSessionSyncSnapshot(nextRecord);
  return (
    prevSnapshot.id !== nextSnapshot.id
    || prevSnapshot.state !== nextSnapshot.state
    || prevSnapshot.steps !== nextSnapshot.steps
    || prevSnapshot.updatedAt !== nextSnapshot.updatedAt
    || prevSnapshot.reply !== nextSnapshot.reply
    || prevSnapshot.transcriptLen !== nextSnapshot.transcriptLen
    || prevSnapshot.lastMsgKey !== nextSnapshot.lastMsgKey
    || prevSnapshot.relayPendingKey !== nextSnapshot.relayPendingKey
  );
}

/** 助手回复正文与内联 `#调试` 附录拆解结果。 */
interface SplitAssistantReplyResult {
  readonly mainMarkdown: string;    /** 助手正常回复正文 */
  readonly debugAppendix: string;   /** 提取出的全链路调试追踪附录（无则为空串） */
}

/**
 * 从助手回复文本中拆解 `[本轮全链路调试追踪]` 附录段，使正文与全链路等宽追踪块层次分明。
 * @param rawReplyText 助手完整回复文本。
 * @returns 拆解后的正文 Markdown 与调试附录文本。
 */
function splitAssistantDebugAppendix(rawReplyText: string): SplitAssistantReplyResult {
  if (!rawReplyText.includes('[本轮全链路调试追踪]')) {
    return { mainMarkdown: rawReplyText, debugAppendix: '' };
  }

  const matched = DEBUG_TRACE_APPENDIX_RE.exec(rawReplyText);
  if (matched === null || matched.index === undefined) {
    return { mainMarkdown: rawReplyText, debugAppendix: '' };
  }

  const mainMarkdown = rawReplyText.slice(0, matched.index).trimEnd();
  const markerPos = rawReplyText.indexOf('[本轮全链路调试追踪]', matched.index);
  if (markerPos < 0) return { mainMarkdown: rawReplyText, debugAppendix: '' };

  const afterMarker = rawReplyText.slice(markerPos + '[本轮全链路调试追踪]'.length);
  const cleanedAppendix = afterMarker.replace(/^\s*\r?\n/u, '').trim();
  if (cleanedAppendix.length === 0) return { mainMarkdown, debugAppendix: '[本轮全链路调试追踪]' };

  return {
    mainMarkdown,
    debugAppendix: cleanedAppendix,
  };
}

/** 助手回复内联全链路调试追踪附录块属性。 */
interface DebugTraceAppendixBlockProps {
  readonly content: string;    /** 全链路调试追踪等宽正文内容 */
}

/**
 * 清爽呈现助手回复中的 `[本轮全链路调试追踪]` 附录块（默认展开、等宽排版、支持一键复制与收起）。
 * @param props 组件属性。
 * @returns 全链路调试追踪卡片 DOM。
 */
function DebugTraceAppendixBlock(props: DebugTraceAppendixBlockProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const [expanded, setExpanded] = react.useState<boolean>(true);

  let chevronIcon = <antdIcons.RightOutlined />;
  if (expanded) {
    chevronIcon = <antdIcons.DownOutlined />;
  }

  return (
    <div className="jb-debug-trace-block" aria-label="本轮全链路调试追踪">
      <div className="jb-debug-trace-block__head">
        <button
          type="button"
          className="jb-debug-trace-block__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prevExpanded) => !prevExpanded)}
        >
          {chevronIcon}
          <antdIcons.NodeIndexOutlined />
          <span>本轮全链路调试追踪</span>
        </button>
        <span className="jb-debug-trace-block__actions">
          <antd.Tooltip title="复制调试追踪内容">
            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.CopyOutlined />}
              aria-label="复制本轮全链路调试追踪"
              onClick={() => {
                void sharedUi.copyTextSafe(`[本轮全链路调试追踪]\n${props.content}`).then((ok) => {
                  if (ok) {
                    void message.success('全链路调试追踪已复制');
                  }
                });
              }}
            />
          </antd.Tooltip>
        </span>
      </div>
      {expanded && <pre className="jb-debug-trace-block__pre">{props.content}</pre>}
    </div>
  );
}

/**
 * 持久化当前主模式偏好。
 * @param mode 目标主模式。
 */
function persistActiveMode(mode: types.PrimaryConsoleMode): void {
  try {
    window.localStorage.setItem(ACTIVE_MODE_STORAGE_KEY, mode);
  } catch {
    return;
  }
}

/**
 * 将未知状态字符串规整为前端合法 SessionState。
 * @param rawState 原始状态文本。
 * @returns 规整后的 SessionState。
 */
function normalizeSessionStateValue(rawState: unknown): types.SessionState {
  if (rawState === 'running' || rawState === 'done' || rawState === 'stopped' || rawState === 'failed') {
    return rawState;
  }
  return 'idle';
}

/**
 * 按全局 seq 合并去重事件轨迹列表并维持倒序排列（最新事件排最顶，SSE 实时流与全量拉取共用）。
 * @param prevEvents 当前内存已有事件列表。
 * @param incomingEvents 新到达或拉取到的事件列表。
 * @returns 合并去重并按 seq 倒序排序后的数组。
 */
function mergeTraceEvents(
  prevEvents: readonly types.TraceEventItem[],
  incomingEvents: readonly types.TraceEventItem[],
): types.TraceEventItem[] {
  if (incomingEvents.length === 0) {
    return [...prevEvents].sort((leftItem, rightItem) => rightItem.seq - leftItem.seq);
  }

  const mergedBySeq = new Map<number, types.TraceEventItem>();
  for (const item of prevEvents) {
    mergedBySeq.set(item.seq, item);
  }
  for (const item of incomingEvents) {
    mergedBySeq.set(item.seq, item);
  }
  const mergedList = [...mergedBySeq.values()];
  mergedList.sort((leftItem, rightItem) => rightItem.seq - leftItem.seq);
  return mergedList;
}

/**
 * 将实时 SSE `trace` 事件格式化为简洁的运行步骤提示文本。
 * @param traceEvent 实时收到的事件轨迹条目。
 * @returns 适合界面状态条展示的步骤描述文本。
 */
function formatLiveTraceStep(traceEvent: types.TraceEventItem): string {
  const toolName = traceEvent.facts.toolName;
  if (typeof toolName === 'string' && toolName.trim().length > 0) {
    return `#${String(traceEvent.seq)} ${traceEvent.eventName} (${toolName.trim()})`;
  }
  const stateText = traceEvent.facts.state;
  if (typeof stateText === 'string' && stateText.trim().length > 0) {
    return `#${String(traceEvent.seq)} ${traceEvent.eventName} [${stateText.trim()}]`;
  }
  return `#${String(traceEvent.seq)} ${traceEvent.eventName}`;
}

/**
 * 支持 AbortSignal 提前唤醒退出的轻量异步延时函数（用于 SSE 断线重连退避）。
 * @param delayMs 等待毫秒数。
 * @param abortSignal 可选取消信号。
 */
function sleepWithAbort(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  if (abortSignal?.aborted === true) return Promise.resolve();

  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      if (abortSignal !== undefined) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delayMs);

    /** 收到取消信号时立即清理定时器并退出等待。 */
    const onAbort = (): void => {
      window.clearTimeout(timer);
      resolve();
    };
    if (abortSignal !== undefined) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** 单张可折叠工具调用轨迹卡片属性。 */
interface ToolTraceCardProps {
  readonly traceItem: types.ChatToolTraceItem;    /** 工具调用与输出配对记录 */
  readonly defaultExpanded: boolean;              /** 是否默认展开参数与结果 */
}

/**
 * 可折叠的工具调用轨迹卡片：展示工具名、输入参数 JSON、输出结果与错误标识。
 * @param props 组件属性。
 * @returns 可折叠工具轨迹卡片 DOM。
 */
function ToolTraceCard(props: ToolTraceCardProps): react.JSX.Element {
  const { traceItem, defaultExpanded } = props;
  const [expanded, setExpanded] = react.useState(defaultExpanded);

  const argPreviewText = JSON.stringify(traceItem.arguments);
  let statusTagColor = 'success';
  let statusText = '成功';
  let statusIcon = <antdIcons.CheckCircleOutlined />;
  if (traceItem.isError) {
    statusTagColor = 'error';
    statusText = '失败';
    statusIcon = <antdIcons.CloseCircleOutlined />;
  }
  if (!traceItem.hasOutput && !traceItem.isError) {
    statusTagColor = 'default';
    statusText = '无回执';
    statusIcon = <antdIcons.ClockCircleOutlined />;
  }

  let chevronIcon = <antdIcons.RightOutlined />;
  if (expanded) {
    chevronIcon = <antdIcons.DownOutlined />;
  }

  let outputDisplayText = traceItem.output;
  if (outputDisplayText.length === 0) {
    outputDisplayText = '（无文本输出）';
  }

  let outputPreClass = 'jb-tool-io-pre';
  if (traceItem.isError) {
    outputPreClass = 'jb-tool-io-pre jb-tool-io-pre--error';
  }

  return (
    <div className="jb-tool-card" data-error={traceItem.isError}>
      <button
        type="button"
        className="jb-tool-card__toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prevExpanded) => !prevExpanded)}
      >
        <span className="jb-tool-card__title">
          {chevronIcon}
          <antdIcons.ToolOutlined />
          <span className="jb-tool-card__name">{traceItem.name}</span>
          <span className="jb-tool-card__preview">{argPreviewText}</span>
        </span>
        <span className="jb-tool-card__badges">
          <antd.Tag color={statusTagColor} icon={statusIcon} style={{ marginInlineEnd: 0 }}>
            {statusText}
          </antd.Tag>
        </span>
      </button>

      {expanded && (
        <div className="jb-tool-card__body">
          <div className="jb-tool-io-block">
            <span className="jb-tool-io-label">输入参数 ({traceItem.callId})</span>
            <pre className="jb-tool-io-pre">{JSON.stringify(traceItem.arguments, null, 2)}</pre>
          </div>
          <div className="jb-tool-io-block">
            <span className="jb-tool-io-label">输出结果</span>
            <pre className={outputPreClass}>{outputDisplayText}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

/** 可复用的账号密码 + 令牌双模式登录表单内容属性。 */
interface AuthLoginFormCardProps {
  readonly reasonHint: string;                                                     /** 顶部引导说明文案 */
  readonly defaultTab?: 'password' | 'token';                                      /** 默认选中的登录模式标签页 */
  readonly resetSignal: number;                                                    /** 递增时重置表单错误与临时密码 */
  readonly showCancelButton: boolean;                                              /** 是否展示取消/关闭按钮（弹窗态展示，全屏门户隐藏） */
  readonly savingToken?: boolean;                                                  /** 是否正在校验令牌 */
  readonly onCancel?: () => void;                                                  /** 取消/关闭按钮回调 */
  readonly onPasswordLoginSuccess: (res: types.LoginWithPasswordResponse) => void; /** 账号密码登录成功回调 */
  readonly onSaveToken: (nextToken: string) => void | Promise<void>;               /** 保存令牌回调 */
}

/**
 * 账号密码（默认）与 Bearer 令牌双模式登录表单主体（供全屏登录门户与切换账号弹窗共同复用）。
 * @param props 组件属性。
 * @returns 登录表单区域。
 */
function AuthLoginFormCard(props: AuthLoginFormCardProps): react.JSX.Element {
  const [activeTab, setActiveTab] = react.useState<'password' | 'token'>(props.defaultTab ?? 'password');
  const [usernameDraft, setUsernameDraft] = react.useState<string>('');
  const [passwordDraft, setPasswordDraft] = react.useState<string>('');
  const [submittingLogin, setSubmittingLogin] = react.useState<boolean>(false);
  const [loginErrorText, setLoginErrorText] = react.useState<string | undefined>(undefined);
  const [tokenDraft, setTokenDraft] = react.useState(() => api.getSavedAuthToken());

  react.useEffect(() => {
    setActiveTab(props.defaultTab ?? 'password');
    setTokenDraft(api.getSavedAuthToken());
    setLoginErrorText(undefined);
    setPasswordDraft('');
  }, [props.resetSignal, props.defaultTab]);

  /** 提交账号密码登录请求，401/429 清晰展示服务端中文提示。 */
  const handlePasswordSubmit = async (): Promise<void> => {
    const cleanUsername = usernameDraft.trim();
    if (cleanUsername.length === 0) {
      setLoginErrorText('请输入用户名');
      return;
    }
    if (passwordDraft.length === 0) {
      setLoginErrorText('请输入密码');
      return;
    }

    setSubmittingLogin(true);
    setLoginErrorText(undefined);
    try {
      const loginRes = await api.loginWithPassword({
        username: cleanUsername,
        password: passwordDraft,
      });
      setPasswordDraft('');
      props.onPasswordLoginSuccess(loginRes);
    } catch (loginError: unknown) {
      setLoginErrorText(formatAuthErrorMessage(loginError));
    } finally {
      setSubmittingLogin(false);
    }
  };

  return (
    <div className="jb-auth-card-body">
      <p className="jb-auth-modal__hint">{props.reasonHint}</p>
      <antd.Tabs
        activeKey={activeTab}
        onChange={(nextKey) => {
          if (nextKey === 'token') {
            setActiveTab('token');
            return;
          }
          setActiveTab('password');
        }}
        items={[
          {
            key: 'password',
            label: '👤 账号密码登录',
            children: (
              <form
                className="jb-auth-form"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void handlePasswordSubmit();
                }}
              >
                {loginErrorText !== undefined && (
                  <antd.Alert type="error" showIcon message={loginErrorText} />
                )}
                <div className="jb-auth-field">
                  <label className="jb-auth-field__label" htmlFor="jb-login-username-input">
                    用户名
                  </label>
                  <antd.Input
                    id="jb-login-username-input"
                    size="large"
                    prefix={<antdIcons.UserOutlined />}
                    value={usernameDraft}
                    placeholder="请输入用户名"
                    autoComplete="username"
                    name="jb-login-username"
                    onChange={(ev) => setUsernameDraft(ev.target.value)}
                  />
                </div>
                <div className="jb-auth-field">
                  <label className="jb-auth-field__label" htmlFor="jb-login-password-input">
                    密码
                  </label>
                  <antd.Input.Password
                    id="jb-login-password-input"
                    size="large"
                    prefix={<antdIcons.LockOutlined />}
                    value={passwordDraft}
                    placeholder="输入密码（支持 6 位以上密码）"
                    autoComplete="current-password"
                    name="jb-login-password"
                    onChange={(ev) => setPasswordDraft(ev.target.value)}
                    onPressEnter={() => void handlePasswordSubmit()}
                  />
                </div>
                <div className="jb-auth-form__actions">
                  {props.showCancelButton && props.onCancel !== undefined && (
                    <antd.Button onClick={props.onCancel}>关闭</antd.Button>
                  )}
                  <antd.Button
                    type="primary"
                    size="large"
                    block={!props.showCancelButton}
                    htmlType="submit"
                    loading={submittingLogin}
                  >
                    登录 JimuBots
                  </antd.Button>
                </div>
              </form>
            ),
          },
          {
            key: 'token',
            label: '🔑 令牌登录',
            children: (
              <div className="jb-auth-form">
                <div className="jb-auth-field">
                  <label className="jb-auth-field__label" htmlFor="jb-login-token-input">
                    Bearer 访问令牌
                  </label>
                  <antd.Input.Password
                    id="jb-login-token-input"
                    size="large"
                    prefix={<antdIcons.KeyOutlined />}
                    value={tokenDraft}
                    autoComplete="off"
                    name="jb-login-bearer-token"
                    placeholder="输入服务端配置的 Bearer Token（本机 127.0.0.1 可留空）…"
                    onChange={(ev) => setTokenDraft(ev.target.value)}
                    onPressEnter={() => void props.onSaveToken(tokenDraft)}
                  />
                </div>
                <div className="jb-auth-form__actions">
                  <antd.Button
                    danger
                    disabled={props.savingToken === true}
                    onClick={() => {
                      setTokenDraft('');
                      void props.onSaveToken('');
                    }}
                  >
                    清除令牌
                  </antd.Button>
                  {props.showCancelButton && props.onCancel !== undefined && (
                    <antd.Button onClick={props.onCancel}>关闭</antd.Button>
                  )}
                  <antd.Button
                    type="primary"
                    loading={props.savingToken === true}
                    onClick={() => void props.onSaveToken(tokenDraft)}
                  >
                    保存并进入
                  </antd.Button>
                </div>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

/** 未登录态干净全屏登录门户属性。 */
interface AuthGatePortalProps {
  readonly themeMode: types.ChatThemeMode;                                         /** 当前主题标识 */
  readonly kernelVersion: string;                                                  /** 后端版本号（用于品牌徽标展示） */
  readonly standaloneWorkbench: boolean;                                           /** 是否独立工作台入口 */
  readonly reasonHint: string;                                                     /** 引导登录提示语 */
  readonly defaultTab?: 'password' | 'token';                                      /** 默认选中的登录标签页 */
  readonly resetSignal: number;                                                    /** 表单状态重置计数 */
  readonly savingToken: boolean;                                                   /** 是否正在核验令牌 */
  readonly onPasswordLoginSuccess: (res: types.LoginWithPasswordResponse) => void; /** 账号密码登录成功回调 */
  readonly onSaveToken: (nextToken: string) => Promise<void>;                      /** 保存并核验令牌回调 */
}

/**
 * 未认证态全屏磨砂渐变登录门户（.jb-auth-gate）：
 * 彻底隔绝未认证状态下后台工作台空壳与未鉴权告警噪音，登录成功瞬间无缝进入完整控制台。
 * @param props 组件属性。
 * @returns 全屏登录门户容器。
 */
function AuthGatePortal(props: AuthGatePortalProps): react.JSX.Element {
  const themeDef = themeMod.getThemeDefinition(String(props.themeMode));
  let subtitleText = '智能对话 · 工作清单 · 授权工作区一体化控制台';
  if (props.standaloneWorkbench) {
    subtitleText = 'JimuBots 工作清单总控台';
  }

  return (
    <div className="jb-auth-gate">
      <div className="jb-auth-gate__top-tools">
        <titleBar.ThemeSwitcherPopover placement="bottomRight">
          <antd.Button
            size="small"
            className="jb-web-theme-pill"
            icon={<antdIcons.BgColorsOutlined />}
            aria-label="切换外观主题与毛玻璃"
          >
            {themeDef.label}
          </antd.Button>
        </titleBar.ThemeSwitcherPopover>
      </div>

      <main className="jb-auth-gate__card" aria-label="JimuBots 登录门户">
        <header className="jb-auth-gate__brand">
          <div className="jb-auth-gate__logo" aria-hidden="true">
            <antdIcons.RobotOutlined />
          </div>
          <div className="jb-auth-gate__brand-text">
            <div className="jb-auth-gate__title-row">
              <h1 className="jb-auth-gate__title">JimuBots</h1>
              <span className="jb-auth-gate__version">v{props.kernelVersion}</span>
            </div>
            <p className="jb-auth-gate__subtitle">{subtitleText}</p>
          </div>
        </header>

        <AuthLoginFormCard
          reasonHint={props.reasonHint}
          defaultTab={props.defaultTab}
          resetSignal={props.resetSignal}
          showCancelButton={false}
          savingToken={props.savingToken}
          onPasswordLoginSuccess={props.onPasswordLoginSuccess}
          onSaveToken={props.onSaveToken}
        />

        <footer className="jb-auth-gate__foot">
          <span>本机回环（127.0.0.1）免密直连 · 远端支持账号密码或 Bearer 令牌认证</span>
        </footer>
      </main>
    </div>
  );
}

/** 登录 JimuBots（账号密码 + 令牌双模式）弹窗属性（用于已登录态切换账号或配置令牌）。 */
interface TokenModalProps {
  readonly open: boolean;                                                          /** 弹窗是否显示 */
  readonly reasonHint: string;                                                     /** 弹出提示原因 */
  readonly defaultTab?: 'password' | 'token';                                      /** 默认选中的登录模式标签页 */
  readonly onPasswordLoginSuccess: (res: types.LoginWithPasswordResponse) => void; /** 账号密码登录成功回调 */
  readonly onSaveToken: (nextToken: string) => void;                               /** 保存令牌回调 */
  readonly onCancel: () => void;                                                   /** 关闭弹窗回调 */
}

/**
 * 双模式登录弹窗（复用 AuthLoginFormCard，用于已登录态切换账号或设置远端令牌）。
 * @param props 组件属性。
 * @returns AntD Modal 组件。
 */
function TokenAuthModal(props: TokenModalProps): react.JSX.Element {
  const [resetSignal, setResetSignal] = react.useState<number>(0);

  react.useEffect(() => {
    if (props.open) {
      setResetSignal((prev) => prev + 1);
    }
  }, [props.open]);

  return (
    <antd.Modal
      open={props.open}
      title="登录 JimuBots"
      width={440}
      className="jb-auth-modal"
      onCancel={props.onCancel}
      footer={null}
    >
      <AuthLoginFormCard
        reasonHint={props.reasonHint}
        defaultTab={props.defaultTab}
        resetSignal={resetSignal}
        showCancelButton
        onCancel={props.onCancel}
        onPasswordLoginSuccess={props.onPasswordLoginSuccess}
        onSaveToken={props.onSaveToken}
      />
    </antd.Modal>
  );
}

/** 当前账号卡片组件属性。 */
interface CurrentAccountSectionProps {
  readonly authMe: types.AuthMeResponse | undefined;                     /** 当前登录态快照 */
  readonly loadingAuthMe: boolean;                                       /** 是否正在探测当前账号 */
  readonly hasSavedToken: boolean;                                       /** 本地是否存有 Bearer 令牌 */
  readonly includeTourAnchors?: boolean;                                 /** 是否挂载引导 Tour 锚点 */
  readonly onOpenLoginModal: (tab?: 'password' | 'token') => void;       /** 打开登录弹窗回调 */
  readonly onLogout: () => Promise<void>;                                /** 退出登录回调 */
}

/**
 * 统一设置抽屉顶部「当前账号」卡片（展示昵称/@用户名/角色徽章、修改密码折叠表单与退出登录）。
 * @param props 组件属性。
 * @returns 当前账号信息区块。
 */
function CurrentAccountSection(props: CurrentAccountSectionProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const [changePwdOpen, setChangePwdOpen] = react.useState<boolean>(false);
  const [oldPwdDraft, setOldPwdDraft] = react.useState<string>('');
  const [newPwdDraft, setNewPwdDraft] = react.useState<string>('');
  const [confirmPwdDraft, setConfirmPwdDraft] = react.useState<string>('');
  const [savingPwd, setSavingPwd] = react.useState<boolean>(false);
  const [pwdErrorText, setPwdErrorText] = react.useState<string | undefined>(undefined);
  const [loggingOut, setLoggingOut] = react.useState<boolean>(false);

  const currentUser = props.authMe?.user;
  const isAuthenticated = props.authMe?.authenticated === true && currentUser !== undefined;
  const canChangePassword = isAuthenticated && currentUser.id.length > 0;
  const roleMeta = AUTH_ROLE_META[currentUser?.role ?? props.authMe?.role ?? 'anonymous'] ?? AUTH_ROLE_META.anonymous;

  /** 提交当前真实账号修改密码请求。 */
  const handleChangePassword = async (): Promise<void> => {
    if (oldPwdDraft.length === 0) {
      setPwdErrorText('请输入当前旧密码');
      return;
    }
    if (newPwdDraft.length < 6) {
      setPwdErrorText('新密码长度至少需要 6 位');
      return;
    }
    if (newPwdDraft !== confirmPwdDraft) {
      setPwdErrorText('两次输入的新密码不一致');
      return;
    }

    setSavingPwd(true);
    setPwdErrorText(undefined);
    try {
      await api.changeOwnPassword({
        oldPassword: oldPwdDraft,
        newPassword: newPwdDraft,
      });
      setOldPwdDraft('');
      setNewPwdDraft('');
      setConfirmPwdDraft('');
      setChangePwdOpen(false);
      void message.success('密码修改成功');
    } catch (changeErr: unknown) {
      setPwdErrorText(formatAuthErrorMessage(changeErr));
    } finally {
      setSavingPwd(false);
    }
  };

  /** 执行退出登录并防止重复点击。 */
  const handleLogoutClick = async (): Promise<void> => {
    if (loggingOut) return;

    setLoggingOut(true);
    try {
      await props.onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  const sectionBody = (
    <>
      <div className="jb-settings-card__row">
        <span className="jb-settings-section__title">当前账号</span>
        {props.authMe?.isLocal === true && (
          <antd.Tag color="cyan" style={{ marginInlineEnd: 0 }}>
            本机回环
          </antd.Tag>
        )}
      </div>
      <div className="jb-settings-card jb-account-card">
        {props.loadingAuthMe && props.authMe === undefined && (
          <span className="jb-settings-kv">正在探测当前账号身份…</span>
        )}
        {isAuthenticated && currentUser !== undefined && (
          <>
            <div className="jb-settings-card__row">
              <div className="jb-account-card__identity">
                <strong className="jb-account-card__name">{currentUser.displayName}</strong>
                {currentUser.username.length > 0 && (
                  <span className="jb-account-card__username">@{currentUser.username}</span>
                )}
              </div>
              <antd.Tag color={roleMeta.tagColor} style={{ marginInlineEnd: 0 }}>
                {roleMeta.label}
              </antd.Tag>
            </div>
            <div className="jb-account-card__actions">
              {canChangePassword && (
                <antd.Button
                  size="small"
                  icon={<antdIcons.LockOutlined />}
                  onClick={() => {
                    setChangePwdOpen((prevOpen) => !prevOpen);
                    setPwdErrorText(undefined);
                  }}
                >
                  {changePwdOpen && '收起改密'}
                  {!changePwdOpen && '修改密码'}
                </antd.Button>
              )}
              <antd.Button
                size="small"
                icon={<antdIcons.UserOutlined />}
                onClick={() => props.onOpenLoginModal('password')}
              >
                切换账号
              </antd.Button>
              <antd.Button
                size="small"
                danger
                icon={<antdIcons.LogoutOutlined />}
                loading={loggingOut}
                onClick={() => void handleLogoutClick()}
              >
                退出登录
              </antd.Button>
            </div>
            {canChangePassword && changePwdOpen && (
              <div className="jb-account-subform">
                {pwdErrorText !== undefined && (
                  <antd.Alert type="error" showIcon message={pwdErrorText} />
                )}
                <antd.Input.Password
                  size="small"
                  value={oldPwdDraft}
                  placeholder="输入当前旧密码"
                  autoComplete="current-password"
                  name="jb-change-old-password"
                  onChange={(ev) => setOldPwdDraft(ev.target.value)}
                />
                <antd.Input.Password
                  size="small"
                  value={newPwdDraft}
                  placeholder="输入新密码（至少 6 位）"
                  autoComplete="new-password"
                  name="jb-change-new-password"
                  onChange={(ev) => setNewPwdDraft(ev.target.value)}
                />
                <antd.Input.Password
                  size="small"
                  value={confirmPwdDraft}
                  placeholder="再次输入新密码确认"
                  autoComplete="new-password"
                  name="jb-change-confirm-password"
                  onChange={(ev) => setConfirmPwdDraft(ev.target.value)}
                  onPressEnter={() => void handleChangePassword()}
                />
                <div className="jb-account-subform__actions">
                  <antd.Button
                    size="small"
                    onClick={() => {
                      setChangePwdOpen(false);
                      setOldPwdDraft('');
                      setNewPwdDraft('');
                      setConfirmPwdDraft('');
                      setPwdErrorText(undefined);
                    }}
                  >
                    取消
                  </antd.Button>
                  <antd.Button
                    size="small"
                    type="primary"
                    loading={savingPwd}
                    onClick={() => void handleChangePassword()}
                  >
                    保存新密码
                  </antd.Button>
                </div>
              </div>
            )}
          </>
        )}
        {!isAuthenticated && !props.loadingAuthMe && (
          <div className="jb-settings-card__row">
            <span className="jb-settings-kv">当前未登录（支持账号密码或远端令牌登录）</span>
            <div className="jb-account-card__actions">
              <antd.Button
                size="small"
                type="primary"
                icon={<antdIcons.UserOutlined />}
                onClick={() => props.onOpenLoginModal('password')}
              >
                立即登录
              </antd.Button>
              {props.hasSavedToken && (
                <antd.Button
                  size="small"
                  danger
                  icon={<antdIcons.LogoutOutlined />}
                  loading={loggingOut}
                  onClick={() => void handleLogoutClick()}
                >
                  退出登录
                </antd.Button>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );

  if (props.includeTourAnchors === false) {
    return <section className="jb-settings-section">{sectionBody}</section>;
  }

  return (
    <section className="jb-settings-section" data-tour="auth-current-account">
      {sectionBody}
    </section>
  );
}

/** 管理员「用户与访客管理」区块属性。 */
interface ManagedUsersSectionProps {
  readonly currentUserId: string;                         /** 当前登录管理员 ID（防误删/误停用自己） */
  readonly users: readonly types.AuthUserProfile[];       /** 账号清单 */
  readonly loading: boolean;                              /** 是否正在加载列表 */
  readonly errorText: string | undefined;                 /** 列表加载错误文案 */
  readonly onRefreshUsers: () => Promise<void>;           /** 刷新账号列表回调 */
}

/**
 * 管理员专属「👥 用户与访客管理」面板：支持新建用户、重置密码、启用/停用切换与二次确认删除。
 * @param props 组件属性。
 * @returns 账号管理区块。
 */
function ManagedUsersSection(props: ManagedUsersSectionProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  const [newUsername, setNewUsername] = react.useState<string>('');
  const [newDisplayName, setNewDisplayName] = react.useState<string>('');
  const [newPassword, setNewPassword] = react.useState<string>('');
  const [newRole, setNewRole] = react.useState<'boss_admin' | 'member' | 'guest'>('member');
  const [creatingUser, setCreatingUser] = react.useState<boolean>(false);
  const [createErrorText, setCreateErrorText] = react.useState<string | undefined>(undefined);

  const [resetTargetId, setResetTargetId] = react.useState<string | undefined>(undefined);
  const [resetPwdDraft, setResetPwdDraft] = react.useState<string>('');
  const [busyUserId, setBusyUserId] = react.useState<string | undefined>(undefined);

  /** 提交新建用户账号并立即刷新账号列表。 */
  const handleCreateUser = async (): Promise<void> => {
    const cleanUsername = newUsername.trim();
    if (cleanUsername.length === 0) {
      setCreateErrorText('请输入用户名');
      return;
    }
    if (newPassword.length < 6) {
      setCreateErrorText('初始密码至少需要 6 位');
      return;
    }

    setCreatingUser(true);
    setCreateErrorText(undefined);
    try {
      let cleanDisplayName: string | undefined;
      if (newDisplayName.trim().length > 0) {
        cleanDisplayName = newDisplayName.trim();
      }
      const created = await api.createManagedUser({
        username: cleanUsername,
        password: newPassword,
        displayName: cleanDisplayName,
        role: newRole,
      });
      setNewUsername('');
      setNewDisplayName('');
      setNewPassword('');
      setNewRole('member');
      setCreateOpen(false);
      await props.onRefreshUsers();
      void message.success(`已新建账号 @${created.username}`);
    } catch (createErr: unknown) {
      setCreateErrorText(formatAuthErrorMessage(createErr));
    } finally {
      setCreatingUser(false);
    }
  };

  /** 切换指定账号的启用 / 停用状态。 */
  const handleToggleUserStatus = async (targetUser: types.AuthUserProfile): Promise<void> => {
    let nextStatus: types.AuthAccountStatus = 'disabled';
    if (targetUser.status === 'disabled') {
      nextStatus = 'active';
    }
    setBusyUserId(targetUser.id);
    try {
      await api.updateManagedUser(targetUser.id, { status: nextStatus });
      await props.onRefreshUsers();
      if (nextStatus === 'active') {
        void message.success(`已启用账号 @${targetUser.username}`);
        return;
      }
      void message.info(`已停用账号 @${targetUser.username}`);
    } catch (toggleErr: unknown) {
      void message.error(`切换状态失败：${formatAuthErrorMessage(toggleErr)}`);
    } finally {
      setBusyUserId(undefined);
    }
  };

  /** 提交管理员重置指定账号密码请求。 */
  const handleResetUserPassword = async (targetUser: types.AuthUserProfile): Promise<void> => {
    if (resetPwdDraft.length < 6) {
      void message.warning('重置密码至少需要 6 位');
      return;
    }
    setBusyUserId(targetUser.id);
    try {
      await api.updateManagedUser(targetUser.id, { password: resetPwdDraft });
      setResetTargetId(undefined);
      setResetPwdDraft('');
      void message.success(`已重置 @${targetUser.username} 的密码`);
    } catch (resetErr: unknown) {
      void message.error(`重置密码失败：${formatAuthErrorMessage(resetErr)}`);
    } finally {
      setBusyUserId(undefined);
    }
  };

  /** 删除指定用户账号并立即刷新列表。 */
  const handleDeleteUser = async (targetUser: types.AuthUserProfile): Promise<void> => {
    setBusyUserId(targetUser.id);
    try {
      await api.deleteManagedUser(targetUser.id);
      if (resetTargetId === targetUser.id) {
        setResetTargetId(undefined);
        setResetPwdDraft('');
      }
      await props.onRefreshUsers();
      void message.success(`已删除账号 @${targetUser.username}`);
    } catch (delErr: unknown) {
      void message.error(`删除账号失败：${formatAuthErrorMessage(delErr)}`);
    } finally {
      setBusyUserId(undefined);
    }
  };

  return (
    <section className="jb-settings-section" data-tour="auth-users-mgmt">
      <div className="jb-settings-card__row">
        <span className="jb-settings-section__title">
          👥 用户与访客管理 ({String(props.users.length)})
        </span>
        <div className="jb-account-card__actions">
          <antd.Button
            size="small"
            type="primary"
            icon={<antdIcons.PlusOutlined />}
            onClick={() => {
              setCreateOpen((prevOpen) => !prevOpen);
              setCreateErrorText(undefined);
            }}
          >
            新建用户
          </antd.Button>
          <antd.Tooltip title="刷新用户列表">
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={props.loading}
              onClick={() => void props.onRefreshUsers()}
            />
          </antd.Tooltip>
        </div>
      </div>

      {createOpen && (
        <div className="jb-settings-card jb-account-subform">
          {createErrorText !== undefined && (
            <antd.Alert type="error" showIcon message={createErrorText} />
          )}
          <div className="jb-form-grid-2">
            <antd.Input
              size="small"
              value={newUsername}
              placeholder="用户名（如 alice）"
              autoComplete="off"
              name="jb-new-user-username"
              onChange={(ev) => setNewUsername(ev.target.value)}
            />
            <antd.Input
              size="small"
              value={newDisplayName}
              placeholder="显示名（可选）"
              autoComplete="off"
              name="jb-new-user-displayname"
              onChange={(ev) => setNewDisplayName(ev.target.value)}
            />
          </div>
          <div className="jb-form-grid-2">
            <antd.Input.Password
              size="small"
              value={newPassword}
              placeholder="初始密码（≥6 位）"
              autoComplete="new-password"
              name="jb-new-user-password"
              onChange={(ev) => setNewPassword(ev.target.value)}
            />
            <antd.Select
              size="small"
              value={newRole}
              options={[...MANAGED_USER_ROLE_OPTIONS]}
              onChange={(val) => setNewRole(val)}
            />
          </div>
          <div className="jb-account-subform__actions">
            <antd.Button
              size="small"
              onClick={() => {
                setCreateOpen(false);
                setCreateErrorText(undefined);
              }}
            >
              取消
            </antd.Button>
            <antd.Button
              size="small"
              type="primary"
              loading={creatingUser}
              onClick={() => void handleCreateUser()}
            >
              创建账号
            </antd.Button>
          </div>
        </div>
      )}

      {props.errorText !== undefined && (
        <antd.Alert type="error" showIcon message={props.errorText} />
      )}

      {props.loading && props.users.length === 0 && (
        <div style={{ textAlign: 'center', padding: 12 }}>
          <antd.Spin size="small" />
        </div>
      )}

      {!props.loading && props.users.length === 0 && props.errorText === undefined && (
        <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>
          暂无已创建的用户账号，点击上方「+ 新建用户」添加。
        </span>
      )}

      <div className="jb-user-list">
        {props.users.map((userItem) => {
          const isSelf = props.currentUserId.length > 0 && userItem.id === props.currentUserId;
          const isDisabled = userItem.status === 'disabled';
          const isBusy = busyUserId === userItem.id;
          const isResetting = resetTargetId === userItem.id;
          const roleMeta = AUTH_ROLE_META[userItem.role] ?? AUTH_ROLE_META.member;
          let statusLabel = '启用';
          let statusColor = 'success';
          let toggleText = '停用';
          if (isDisabled) {
            statusLabel = '已停用';
            statusColor = 'error';
            toggleText = '启用';
          }

          return (
            <div key={userItem.id} className="jb-settings-card jb-user-card">
              <div className="jb-user-card__head">
                <div className="jb-user-card__identity">
                  <strong className="jb-user-card__name">{userItem.displayName}</strong>
                  <span className="jb-user-card__username">@{userItem.username}</span>
                </div>
                <div className="jb-user-card__tags">
                  {isSelf && (
                    <antd.Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                      当前
                    </antd.Tag>
                  )}
                  <antd.Tag color={roleMeta.tagColor} style={{ marginInlineEnd: 0 }}>
                    {roleMeta.label}
                  </antd.Tag>
                  <antd.Tag color={statusColor} style={{ marginInlineEnd: 0 }}>
                    {statusLabel}
                  </antd.Tag>
                </div>
              </div>

              <div className="jb-user-card__actions">
                <antd.Button
                  size="small"
                  icon={<antdIcons.KeyOutlined />}
                  disabled={isBusy}
                  onClick={() => {
                    if (isResetting) {
                      setResetTargetId(undefined);
                      setResetPwdDraft('');
                      return;
                    }
                    setResetTargetId(userItem.id);
                    setResetPwdDraft('');
                  }}
                >
                  重置密码
                </antd.Button>
                <antd.Button
                  size="small"
                  disabled={isSelf || isBusy}
                  loading={isBusy}
                  onClick={() => void handleToggleUserStatus(userItem)}
                >
                  {toggleText}
                </antd.Button>
                <antd.Popconfirm
                  title={`确认删除账号 @${userItem.username}？`}
                  description="删除后该账号将无法继续登录 JimuBots。"
                  okText="确认删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  disabled={isSelf || isBusy}
                  onConfirm={() => void handleDeleteUser(userItem)}
                >
                  <antd.Button
                    size="small"
                    danger
                    icon={<antdIcons.DeleteOutlined />}
                    disabled={isSelf || isBusy}
                  >
                    删除
                  </antd.Button>
                </antd.Popconfirm>
              </div>

              {isResetting && (
                <div className="jb-user-card__reset">
                  <antd.Input.Password
                    size="small"
                    value={resetPwdDraft}
                    placeholder={`输入 @${userItem.username} 的新密码（≥6 位）`}
                    autoComplete="new-password"
                    name="jb-reset-user-password"
                    onChange={(ev) => setResetPwdDraft(ev.target.value)}
                    onPressEnter={() => void handleResetUserPassword(userItem)}
                  />
                  <div className="jb-account-subform__actions">
                    <antd.Button
                      size="small"
                      onClick={() => {
                        setResetTargetId(undefined);
                        setResetPwdDraft('');
                      }}
                    >
                      取消
                    </antd.Button>
                    <antd.Button
                      size="small"
                      type="primary"
                      loading={isBusy}
                      onClick={() => void handleResetUserPassword(userItem)}
                    >
                      确认重置
                    </antd.Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** 统一设置抽屉（账号 / 配置 / 令牌 / 托管程序）属性。 */
interface SettingsDrawerProps {
  readonly open: boolean;                                               /** 抽屉是否打开 */
  readonly drawerSize: number | string;                                 /** 抽屉宽度（桌面 520 / 窄屏 100%） */
  readonly authMe: types.AuthMeResponse | undefined;                    /** 当前登录账号与权限快照 */
  readonly loadingAuthMe: boolean;                                      /** 是否正在加载当前账号 */
  readonly managedUsers: readonly types.AuthUserProfile[];              /** 管理员可见账号列表 */
  readonly loadingManagedUsers: boolean;                                /** 是否正在加载账号列表 */
  readonly managedUsersError: string | undefined;                       /** 账号列表加载错误文案 */
  readonly traceStats: types.TraceStorageStats | undefined;             /** 管理员事件轨迹存储统计 */
  readonly loadingTraceStats: boolean;                                  /** 是否正在加载轨迹存储统计 */
  readonly traceStatsAvailable: boolean;                                /** 服务端是否已挂载轨迹统计接口 */
  readonly traceStatsForbidden: boolean;                                /** 当前角色是否无轨迹存储管理权限 */
  readonly traceStatsError: string | undefined;                         /** 轨迹统计加载失败文案 */
  readonly pruningTraceStorage: boolean;                                /** 是否正在执行轨迹清理 */
  readonly settingsData: Record<string, unknown> | undefined;           /** 脱敏后的配置快照 */
  readonly programList: readonly types.ProgramSnapshot[];               /** 当前托管外部程序列表 */
  readonly controllingProgramKey: string | undefined;                   /** 正在启停/探活的程序操作键 */
  readonly hasSavedToken: boolean;                                      /** 本地是否已存有远端 Bearer 令牌 */
  readonly loading: boolean;                                            /** 是否正在加载配置 */
  readonly reloading: boolean;                                          /** 是否正在执行磁盘重读 */
  readonly onClose: () => void;                                         /** 关闭抽屉回调 */
  readonly onOpenTokenModal: (tab?: 'password' | 'token') => void;      /** 打开登录或令牌弹窗回调 */
  readonly onLogout: () => Promise<void>;                               /** 退出当前账号回调 */
  readonly onRefreshUsers: () => Promise<void>;                         /** 刷新用户账号列表回调 */
  readonly onRefreshTraceStats: () => Promise<void>;                    /** 刷新事件轨迹存储统计回调 */
  readonly onPruneTraceStorage: (
    params: types.PruneTraceStorageParams,
  ) => Promise<void>;                                                   /** 管理员执行轨迹清理回调 */
  readonly onRefresh: () => Promise<void>;                              /** 刷新脱敏快照回调 */
  readonly onReloadDisk: () => Promise<void>;                           /** 触发 POST ./api/settings/reload 回调 */
  readonly onOpenPeerNodeModal: () => void;                            /** 打开「节点互联 / 添加外部渠道 Bot」弹窗回调 */
  readonly onControlProgram: (
    name: string,
    action: 'start' | 'stop' | 'restart' | 'probe',
  ) => Promise<void>;                                                   /** 启停或重新探测托管程序回调 */
  readonly onOpenProgramWindow: (prog: types.ProgramSnapshot) => Promise<void>; /** 原生窗口打开外部服务回调 */
  readonly replyAckEnabled: boolean;                                    /** 是否开启 AI 回复人工已读确认 */
  readonly togglingReplyAck: boolean;                                   /** 是否正在保存已读确认开关 */
  readonly onToggleReplyAck: (nextEnabled: boolean) => Promise<void>;   /** 切换待阅回复开关回调 */
  readonly approvalMode: types.ApprovalMode;                            /** 当前节点级审批放行模式 */
  readonly approvalSettingsAvailable: boolean;                          /** 服务端是否支持审批模式配置 */
  readonly updatingApprovalMode: boolean;                               /** 是否正在保存审批模式 */
  readonly onChangeApprovalMode: (nextMode: types.ApprovalMode) => Promise<void>; /** 切换审批模式回调 */
  readonly capabilities?: consoleCaps.ConsoleCapabilities;              /** 可选功能模块开关 */
}

/**
 * 安全读取未知标量值为展示文本。
 * @param rawValue 未知字段值。
 * @param fallbackText 默认回退文本。
 * @returns 字符串展示文本。
 */
function readScalarText(rawValue: unknown, fallbackText: string): string {
  if (typeof rawValue === 'string' && rawValue.length > 0) return rawValue;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) return String(rawValue);
  if (typeof rawValue === 'boolean') return String(rawValue);

  return fallbackText;
}

/**
 * 解析脱敏配置中的 providers 字段用于卡片渲染。
 * @param settingsData 脱敏后的 settings 根对象。
 * @returns 标准化供应商条目列表。
 */
function parseSettingsProviders(
  settingsData: Record<string, unknown> | undefined,
): Array<{
  readonly id: string;                   /** 供应商标识 */
  readonly api: string;                  /** 协议类型 */
  readonly baseUrl: string;              /** 上游根地址 */
  readonly apiKey: string;               /** 脱敏后的密钥占位 */
  readonly models: readonly string[];    /** 已声明模型列表 */
}> {
  if (settingsData === undefined || !sharedUi.isPlainRecord(settingsData.providers)) return [];

  const result: Array<{
    readonly id: string;
    readonly api: string;
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly models: readonly string[];
  }> = [];
  for (const [providerId, rawProvider] of Object.entries(settingsData.providers)) {
    if (!sharedUi.isPlainRecord(rawProvider)) {
      continue;
    }
    const modelList: string[] = [];
    if (Array.isArray(rawProvider.models)) {
      for (const modelEntry of rawProvider.models) {
        if (typeof modelEntry === 'string') {
          modelList.push(modelEntry);
        }
      }
    }
    let apiType = '-';
    if (typeof rawProvider.api === 'string') {
      apiType = rawProvider.api;
    }
    let baseUrlText = '-';
    if (typeof rawProvider.base_url === 'string') {
      baseUrlText = rawProvider.base_url;
    }
    let apiKeyMask = '';
    if (typeof rawProvider.api_key === 'string') {
      apiKeyMask = rawProvider.api_key;
    }

    result.push({
      id: providerId,
      api: apiType,
      baseUrl: baseUrlText,
      apiKey: apiKeyMask,
      models: modelList,
    });
  }
  return result;
}

/**
 * 解析脱敏配置中的 bots 列表用于只读总览。
 * @param settingsData 脱敏后的 settings 根对象。
 * @returns 机器人配置摘要数组。
 */
function parseSettingsBots(
  settingsData: Record<string, unknown> | undefined,
): Array<{
  readonly id: string;              /** 机器人 ID */
  readonly name: string;            /** 机器人名称 */
  readonly model: string;           /** 模型标识 */
  readonly workspace: string;       /** 工作区 */
  readonly systemPrompt: string;    /** 系统提示词 */
}> {
  if (settingsData === undefined || !Array.isArray(settingsData.bots)) return [];

  const botEntries: Array<{
    readonly id: string;
    readonly name: string;
    readonly model: string;
    readonly workspace: string;
    readonly systemPrompt: string;
  }> = [];
  for (const rawBot of settingsData.bots) {
    if (!sharedUi.isPlainRecord(rawBot)) {
      continue;
    }
    let botId = '-';
    if (typeof rawBot.id === 'string') {
      botId = rawBot.id;
    }
    let botName = botId;
    if (typeof rawBot.name === 'string') {
      botName = rawBot.name;
    }
    let botModel = 'mock/echo';
    if (typeof rawBot.model === 'string') {
      botModel = rawBot.model;
    }
    let botWorkspace = 'default';
    if (typeof rawBot.workspace === 'string') {
      botWorkspace = rawBot.workspace;
    }
    let sysPrompt = '';
    if (typeof rawBot.system_prompt === 'string') {
      sysPrompt = rawBot.system_prompt;
    }
    botEntries.push({
      id: botId,
      name: botName,
      model: botModel,
      workspace: botWorkspace,
      systemPrompt: sysPrompt,
    });
  }
  return botEntries;
}

/**
 * 从脱敏配置 providers 的 models（拼接为 `<providerId>/<modelId>`）与各 bot 声明模型去重汇总可选模型列表。
 * @param settingsData 脱敏后的配置根对象。
 * @param botList 当前已加载的机器人列表。
 * @returns 去重且保持声明顺序的可用模型标识数组。
 */
function collectAvailableModels(
  settingsData: Record<string, unknown> | undefined,
  botList: readonly types.BotProfile[],
): string[] {
  const seenModels = new Set<string>();
  const collected: string[] = [];

  /** 将去空白后的非空模型标识写入去重集合。 */
  const pushUniqueModel = (rawModel: string): void => {
    const cleanModel = rawModel.trim();
    if (cleanModel.length === 0 || seenModels.has(cleanModel)) return;

    seenModels.add(cleanModel);
    collected.push(cleanModel);
  };

  for (const providerItem of parseSettingsProviders(settingsData)) {
    const providerPrefix = `${providerItem.id}/`;
    for (const rawModelId of providerItem.models) {
      const cleanId = rawModelId.trim();
      if (cleanId.length === 0) {
        continue;
      }
      let qualifiedModel = `${providerPrefix}${cleanId}`;
      if (cleanId.startsWith(providerPrefix)) {
        qualifiedModel = cleanId;
      }
      pushUniqueModel(qualifiedModel);
    }
  }

  for (const configuredBot of parseSettingsBots(settingsData)) {
    pushUniqueModel(configuredBot.model);
  }
  for (const liveBot of botList) {
    pushUniqueModel(liveBot.model);
  }

  return collected;
}

/** 基于授权令牌按需获取同源媒体或直接使用 Data URL / 本机回环 URL 的状态对象。 */
interface ResolvedMediaState {
  readonly src?: string;       /** 可直接赋给 DOM 元素的媒体地址 */
  readonly loading: boolean;   /** 远端鉴权拉取中标志 */
  readonly failed: boolean;    /** 路径越界或加载失败标志 */
}

/**
 * 解析并加载内联富媒体地址：本机或 Data URL 直接透传保留原生 Range 拖动，远端令牌经 Bearer 头拉取转 Blob URL。
 * @param rawMediaUrl 归一化后的同源只读媒体请求地址或 Data URL。
 * @returns 解析状态 `{ src, loading, failed }`。
 */
function useResolvedMediaState(rawMediaUrl: string | undefined): ResolvedMediaState {
  const needsAuthBlob =
    rawMediaUrl !== undefined
    && !rawMediaUrl.startsWith('data:')
    && !rawMediaUrl.startsWith('blob:')
    && api.getSavedAuthToken().length > 0;

  const [blobState, setBlobState] = react.useState<{
    readonly targetUrl?: string;
    readonly blobUrl?: string;
    readonly loading: boolean;
    readonly failed: boolean;
  }>({ loading: false, failed: rawMediaUrl === undefined });

  react.useEffect(() => {
    if (rawMediaUrl === undefined) {
      setBlobState({ loading: false, failed: true });
      return;
    }
    if (!needsAuthBlob) {
      setBlobState({ targetUrl: rawMediaUrl, loading: false, failed: false });
      return;
    }

    const controller = new AbortController();
    let createdBlobUrl: string | undefined;
    setBlobState({ targetUrl: rawMediaUrl, loading: true, failed: false });
    void api
      .fetchAuthorizedMediaBlobUrl({ mediaUrl: rawMediaUrl, signal: controller.signal })
      .then((nextBlobUrl) => {
        if (controller.signal.aborted) {
          URL.revokeObjectURL(nextBlobUrl);
          return;
        }
        createdBlobUrl = nextBlobUrl;
        setBlobState({ targetUrl: rawMediaUrl, blobUrl: nextBlobUrl, loading: false, failed: false });
      })
      .catch(() => {
        if (controller.signal.aborted) return;

        setBlobState({ targetUrl: rawMediaUrl, loading: false, failed: true });
      });

    return () => {
      controller.abort();
      if (createdBlobUrl !== undefined) {
        URL.revokeObjectURL(createdBlobUrl);
      }
    };
  }, [rawMediaUrl, needsAuthBlob]);

  if (rawMediaUrl === undefined) return { loading: false, failed: true };
  if (!needsAuthBlob) return { src: rawMediaUrl, loading: false, failed: false };
  if (blobState.targetUrl !== rawMediaUrl) return { loading: true, failed: false };

  return { src: blobState.blobUrl, loading: blobState.loading, failed: blobState.failed };
}

/** 单个内联富媒体条目展示组件属性。 */
interface InlineMediaEntryViewProps {
  readonly item: types.InlineMediaItem;                              /** 媒体渲染描述项 */
  readonly onPreviewImage: (img: types.LightboxImagePreview) => void; /** 点击图片灯箱放大回调 */
}

/**
 * 渲染单条图片/音频/视频内联预览控件，并在越界或加载失败时优雅退化为可复制路径徽章。
 * @param props 组件属性。
 * @returns 单条富媒体 DOM 元素。
 */
function InlineMediaEntryView(props: InlineMediaEntryViewProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const resolved = useResolvedMediaState(props.item.mediaUrl);
  const [domError, setDomError] = react.useState<boolean>(false);

  react.useEffect(() => {
    setDomError(false);
  }, [props.item.mediaUrl]);

  const handleCopyFallbackPath = (): void => {
    void sharedUi.copyTextSafe(props.item.rawPath).then((ok) => {
      if (ok) {
        void message.success('文件路径已复制');
      }
    });
  };

  if (resolved.failed || domError || (!resolved.loading && resolved.src === undefined)) {
    let mediaTypeIcon = <antdIcons.PictureOutlined />;
    if (props.item.kind === 'audio') {
      mediaTypeIcon = <antdIcons.SoundOutlined />;
    }
    if (props.item.kind === 'video') {
      mediaTypeIcon = <antdIcons.VideoCameraOutlined />;
    }
    return (
      <button
        type="button"
        className="jb-media-fallback-badge"
        title={`无法内联预览，点击复制原始路径：${props.item.rawPath}`}
        onClick={handleCopyFallbackPath}
      >
        {mediaTypeIcon}
        <span className="jb-media-fallback-badge__name">{props.item.name}</span>
        {props.item.durationLabel !== undefined && (
          <span className="jb-media-fallback-badge__meta">{props.item.durationLabel}</span>
        )}
        <span className="jb-media-fallback-badge__path">{props.item.rawPath}</span>
      </button>
    );
  }

  if (props.item.kind === 'image') {
    const imgTitle = `${props.item.name} · 点击查看大图`;
    return (
      <button
        type="button"
        className="jb-bubble-att-thumb"
        title={imgTitle}
        aria-label={`查看大图 ${props.item.name}`}
        onClick={() => {
          if (resolved.src === undefined) return;

          props.onPreviewImage({
            name: props.item.name,
            size: props.item.sizeBytes ?? 0,
            dataUrl: resolved.src,
          });
        }}
      >
        {resolved.src !== undefined && (
          <img
            src={resolved.src}
            alt={props.item.name}
            loading="lazy"
            className="jb-bubble-att-thumb__img"
            onError={() => setDomError(true)}
          />
        )}
        {resolved.src === undefined && (
          <span className="jb-inline-media-loading">
            <antd.Spin size="small" />
          </span>
        )}
      </button>
    );
  }

  if (props.item.kind === 'audio') {
    return (
      <div className="jb-inline-media-audio-card" aria-label={`音频 ${props.item.name}`}>
        <div className="jb-inline-media-card__head">
          <antdIcons.SoundOutlined />
          <span className="jb-inline-media-card__name">{props.item.name}</span>
          {props.item.durationLabel !== undefined && (
            <span className="jb-inline-media-card__meta">{props.item.durationLabel}</span>
          )}
        </div>
        <div className="jb-inline-media-audio-slot">
          {resolved.src !== undefined && (
            <audio
              controls
              preload="metadata"
              src={resolved.src}
              className="jb-inline-media-audio"
              onError={() => setDomError(true)}
            />
          )}
          {resolved.src === undefined && (
            <span className="jb-inline-media-loading">
              <antd.Spin size="small" />
              <span>音频加载中…</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="jb-inline-media-video-card" aria-label={`视频 ${props.item.name}`}>
      <div className="jb-inline-media-video-slot">
        {resolved.src !== undefined && (
          <video
            controls
            preload="metadata"
            playsInline
            src={resolved.src}
            className="jb-inline-media-video"
            onError={() => setDomError(true)}
          />
        )}
        {resolved.src === undefined && (
          <span className="jb-inline-media-loading">
            <antd.Spin size="small" />
            <span>视频加载中…</span>
          </span>
        )}
      </div>
      <div className="jb-inline-media-card__head">
        <antdIcons.VideoCameraOutlined />
        <span className="jb-inline-media-card__name">{props.item.name}</span>
        {props.item.durationLabel !== undefined && (
          <span className="jb-inline-media-card__meta">{props.item.durationLabel}</span>
        )}
      </div>
    </div>
  );
}

/** 聊天消息富媒体与普通文件附件统一渲染组件属性。 */
interface TurnMessageMediaBlockProps {
  readonly mediaItems: readonly types.InlineMediaItem[];           /** 解析出的内联图片/音频/视频项 */
  readonly fallbackFiles: readonly types.ChatAttachment[];         /** 其余非音视频图片普通文件胶囊 */
  readonly onPreviewImage: (img: types.LightboxImagePreview) => void; /** 点击图片灯箱预览回调 */
}

/**
 * 在用户消息或助手回复内统一渲染内联图片缩略图、原生音频/视频播放器、降级路径徽章及普通文件胶囊。
 * @param props 组件属性。
 * @returns 媒体展示容器 DOM（无内容时返回 null）。
 */
function TurnMessageMediaBlock(props: TurnMessageMediaBlockProps): react.JSX.Element | null {
  if (props.mediaItems.length === 0 && props.fallbackFiles.length === 0) return null;

  const imageItems: types.InlineMediaItem[] = [];
  const avItems: types.InlineMediaItem[] = [];
  for (const mediaItem of props.mediaItems) {
    if (mediaItem.kind === 'image') {
      imageItems.push(mediaItem);
      continue;
    }
    avItems.push(mediaItem);
  }

  return (
    <div className="jb-bubble-atts" aria-label="消息多媒体与附件">
      {imageItems.length > 0 && (
        <div className="jb-bubble-att-images">
          {imageItems.map((imgItem) => (
            <InlineMediaEntryView key={imgItem.id} item={imgItem} onPreviewImage={props.onPreviewImage} />
          ))}
        </div>
      )}

      {avItems.length > 0 && (
        <div className="jb-inline-media-stack">
          {avItems.map((avItem) => (
            <InlineMediaEntryView key={avItem.id} item={avItem} onPreviewImage={props.onPreviewImage} />
          ))}
        </div>
      )}

      {props.fallbackFiles.length > 0 && (
        <div className="jb-bubble-att-files">
          {props.fallbackFiles.map((fileAtt) => {
            const sizeLabel = tiptapComposer.formatAttachmentSize(fileAtt.size);
            return (
              <span
                key={fileAtt.id}
                className="jb-bubble-att-file"
                title={`${fileAtt.name} (${sizeLabel})`}
              >
                <antdIcons.FileTextOutlined />
                <span className="jb-bubble-att-file__name">{fileAtt.name}</span>
                <span className="jb-bubble-att-file__size">{sizeLabel}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 将字节数格式化为易读的存储容量文本（如 `512 B`、`14.2 KB`、`3.6 MB`）。
 * @param rawBytes 字节数值（null 表示不可读或未知）。
 * @returns 格式化容量字符串。
 */
function formatStorageBytes(rawBytes: number | null): string {
  if (rawBytes === null || !Number.isFinite(rawBytes) || rawBytes < 0) return '—';
  if (rawBytes < 1024) return `${String(Math.round(rawBytes))} B`;
  if (rawBytes < 1024 * 1024) return `${(rawBytes / 1024).toFixed(1)} KB`;
  if (rawBytes < 1024 * 1024 * 1024) return `${(rawBytes / (1024 * 1024)).toFixed(2)} MB`;

  return `${(rawBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * 管理员专属设置卡片：「事件轨迹存储管理」，展示录制模式、事件条数、去重缓存/孤儿块及估算占用，
 * 提供「清理 7 天前轨迹」与「清空全部历史轨迹与孤儿缓存（含二次确认）」一键瘦身工具。
 * @param props 轨迹统计数据与清理操作回调。
 * @returns 管理员存储管理卡片，无权限时优雅隐藏。
 */
function TraceStorageAdminSection(props: {
  readonly stats: types.TraceStorageStats | undefined;            /** 当前统计快照 */
  readonly loading: boolean;                                      /** 是否正在拉取统计 */
  readonly available: boolean;                                    /** 服务端是否支持统计接口 */
  readonly forbidden: boolean;                                    /** 是否无管理员权限（403） */
  readonly errorText: string | undefined;                         /** 加载失败错误提示 */
  readonly pruning: boolean;                                      /** 是否正在执行存储清理 */
  readonly onRefresh: () => Promise<void>;                        /** 刷新统计回调 */
  readonly onPrune: (params: types.PruneTraceStorageParams) => Promise<void>; /** 执行清理回调 */
}): react.JSX.Element | null {
  const [compactWal, setCompactWal] = react.useState<boolean>(true);
  if (props.forbidden) return null;

  const stats = props.stats;
  let modeLabel = '按需录制';
  let modeColor = 'blue';
  if (stats?.recordMode === 'all') {
    modeLabel = '全量录制';
    modeColor = 'gold';
  }
  const isStorageEmpty = stats !== undefined && stats.eventCount === 0 && stats.orphanBlobCount === 0;
  const hasPrunableData = !isStorageEmpty;

  return (
    <section className="jb-settings-section" aria-label="事件轨迹存储管理">
      <div className="jb-settings-card__row">
        <span className="jb-settings-section__title">事件轨迹存储管理</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {stats !== undefined && (
            <antd.Tag color={modeColor} style={{ marginInlineEnd: 0 }}>
              {modeLabel}
            </antd.Tag>
          )}
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={props.loading}
            disabled={props.pruning}
            onClick={() => void props.onRefresh()}
          >
            刷新
          </antd.Button>
        </span>
      </div>

      {!props.available && (
        <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>
          当前服务端未启用事件轨迹统计接口
        </span>
      )}

      {props.available && props.errorText !== undefined && (
        <antd.Alert type="warning" showIcon message="读取存储统计失败" description={props.errorText} />
      )}

      {props.available && props.loading && stats === undefined && (
        <div className="jb-ops-loading" style={{ padding: '12px 0' }}>
          <antd.Spin size="small" />
          <span>正在统计事件轨迹与缓存占用…</span>
        </div>
      )}

      {props.available && stats !== undefined && (
        <div className="jb-settings-card">
          <div className="jb-trace-storage-grid">
            <div className="jb-trace-storage-metric">
              <span className="jb-trace-storage-metric__label">事件条数 / 会话数</span>
              <span className="jb-trace-storage-metric__val">
                {String(stats.eventCount)} 条 · {String(stats.sessionCount)} 会话
              </span>
            </div>
            <div className="jb-trace-storage-metric">
              <span className="jb-trace-storage-metric__label">缓存块 / 孤儿缓存</span>
              <span className="jb-trace-storage-metric__val">
                {String(stats.blobCount)} 块 · 孤儿 {String(stats.orphanBlobCount)}
              </span>
            </div>
            <div className="jb-trace-storage-metric">
              <span className="jb-trace-storage-metric__label">快照缓存估算占用</span>
              <span className="jb-trace-storage-metric__val">{formatStorageBytes(stats.blobBytes)}</span>
            </div>
            <div className="jb-trace-storage-metric">
              <span className="jb-trace-storage-metric__label">主库 / WAL 文件占用</span>
              <span className="jb-trace-storage-metric__val">
                {formatStorageBytes(stats.dbFileBytes)} / {formatStorageBytes(stats.walFileBytes)}
              </span>
            </div>
          </div>

          <div style={{ marginTop: 4 }}>
            <antd.Checkbox
              checked={compactWal}
              disabled={props.pruning}
              onChange={(ev) => setCompactWal(ev.target.checked)}
            >
              <span style={{ fontSize: 12 }}>清理后自动整理 WAL 日志释放磁盘空间</span>
            </antd.Checkbox>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
            <antd.Popconfirm
              title="清理 7 天前历史轨迹？"
              description="将删除早于 7 天的事件轨迹，并自动回收已无引用的孤儿快照缓存。"
              okText="确认清理"
              cancelText="取消"
              disabled={props.pruning || !hasPrunableData}
              onConfirm={() => void props.onPrune({ olderThanDays: 7, compactWal })}
            >
              <antd.Button
                size="small"
                icon={<antdIcons.ClearOutlined />}
                loading={props.pruning}
                disabled={props.pruning || !hasPrunableData}
              >
                清理 7 天前轨迹
              </antd.Button>
            </antd.Popconfirm>

            <antd.Popconfirm
              title="确认清空全部历史轨迹与孤儿缓存？"
              description="将永久删除所有会话的历史事件轨迹并回收无引用缓存块，此操作不可撤销。"
              okText="确认清空"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              disabled={props.pruning || !hasPrunableData}
              onConfirm={() => void props.onPrune({ clearAll: true, compactWal })}
            >
              <antd.Button
                size="small"
                danger
                icon={<antdIcons.DeleteOutlined />}
                loading={props.pruning}
                disabled={props.pruning || !hasPrunableData}
              >
                清空全部历史轨迹与孤儿缓存
              </antd.Button>
            </antd.Popconfirm>

            <antd.Button
              size="small"
              loading={props.pruning}
              disabled={props.pruning}
              onClick={() => void props.onPrune({ compactWal: true })}
            >
              仅整理 WAL
            </antd.Button>
          </div>
        </div>
      )}
    </section>
  );
}

/** 本地 Magpie 与多 OpenAI 兼容供应商一键复制 YAML 预设模板（零密钥泄露）。 */
const MULTI_PROVIDER_MAGPIE_YAML_TEMPLATE = [
  'providers:',
  '  magpie:',
  '    api: openai-completions',
  '    base_url: http://127.0.0.1:3425/v1',
  '    api_key: magpie',
  '    models:',
  '      - gpt-4o-mini',
  '  deepseek:',
  '    api: openai-completions',
  '    base_url: https://api.deepseek.com/v1',
  '    api_key: "sk-your-deepseek-placeholder"',
  '    models:',
  '      - deepseek-chat',
].join('\n');

/**
 * 复制文本至浏览器剪贴板并弹窗提示（遵循 `#783`）。
 * @param text 待复制文本内容。
 * @param label 成功提示描述词。
 */
function copySettingsSnippet(text: string, label: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        void antd.message.success(`${label}已复制到剪贴板`);
      })
      .catch(() => {
        void antd.message.warning('当前浏览器拒绝自动复制，请手动选择模板复制');
      });
    return;
  }
  void antd.message.warning('当前环境不支持一键复制，请手动复制文本');
}

/**
 * 统一「账号 / 配置 / 托管程序」设置面板主体内容（供桌面抽屉与手机底部设置 Tab 共用）。
 * @param props 设置面板内容属性。
 * @returns 设置主体卡片集合。
 */
function SettingsContentBody(
  props: Omit<SettingsDrawerProps, 'open' | 'drawerSize' | 'onClose'> & { readonly includeTourAnchors?: boolean },
): react.JSX.Element {
  const providerList = parseSettingsProviders(props.settingsData);
  const configuredBots = parseSettingsBots(props.settingsData);
  const caps = props.capabilities ?? consoleCaps.createDefaultCapabilities();
  const currentUser = props.authMe?.user;
  const isBossAdmin = currentUser?.role === 'boss_admin' || props.authMe?.role === 'boss_admin';
  let serverSection: Record<string, unknown> | undefined;
  if (sharedUi.isPlainRecord(props.settingsData?.server)) {
    serverSection = props.settingsData?.server;
  }
  let workspacesSection: Record<string, unknown> | undefined;
  if (sharedUi.isPlainRecord(props.settingsData?.workspaces)) {
    workspacesSection = props.settingsData?.workspaces;
  }

  let tokenStatusText = '未设置（本机 127.0.0.1 默认免令牌直连）';
  if (props.hasSavedToken) {
    tokenStatusText = '已在浏览器保存 Bearer 访问令牌';
  }
  const tokenSectionCard = (
    <>
      <span className="jb-settings-section__title">远程访问令牌</span>
      <div className="jb-settings-card">
        <div className="jb-settings-card__row">
          <span className="jb-settings-kv">{tokenStatusText}</span>
          <antd.Button
            size="small"
            type="primary"
            icon={<antdIcons.KeyOutlined />}
            onClick={() => props.onOpenTokenModal('token')}
          >
            配置远程令牌
          </antd.Button>
        </div>
      </div>
    </>
  );

  return (
    <div className="jb-settings-body">
      {/* 0. 当前账号卡片（昵称 / @用户名 / 角色徽章 / 修改密码 / 退出登录） */}
      <CurrentAccountSection
        authMe={props.authMe}
        loadingAuthMe={props.loadingAuthMe}
        hasSavedToken={props.hasSavedToken}
        includeTourAnchors={props.includeTourAnchors}
        onOpenLoginModal={props.onOpenTokenModal}
        onLogout={props.onLogout}
      />

      {/* 0.5 管理员专属：用户与访客管理 */}
      {caps.userMgmt && isBossAdmin && (
        <ManagedUsersSection
          currentUserId={currentUser?.id ?? ''}
          users={props.managedUsers}
          loading={props.loadingManagedUsers}
          errorText={props.managedUsersError}
          onRefreshUsers={props.onRefreshUsers}
        />
      )}

      {/* 0.6 管理员专属：事件轨迹存储统计与清理 */}
      {caps.trace && isBossAdmin && (
        <TraceStorageAdminSection
          stats={props.traceStats}
          loading={props.loadingTraceStats}
          available={props.traceStatsAvailable}
          forbidden={props.traceStatsForbidden}
          errorText={props.traceStatsError}
          pruning={props.pruningTraceStorage}
          onRefresh={props.onRefreshTraceStats}
          onPrune={props.onPruneTraceStorage}
        />
      )}

      {/* 0.7 通用与界面设置：AI 回复人工已读确认（待阅收件箱） */}
      {(caps.replyAck || (caps.approvals && isBossAdmin && props.approvalSettingsAvailable)) && (
        <section className="jb-settings-section" aria-label="通用与界面设置">
          <span className="jb-settings-section__title">通用与界面设置</span>
          <div className="jb-settings-card">
            {caps.replyAck && (
              <div className="jb-settings-toggle-row">
                <div className="jb-settings-toggle-row__info">
                  <span className="jb-settings-toggle-row__title">AI 回复需要人工已读确认（待阅收件箱）</span>
                  <span className="jb-settings-toggle-row__desc">
                    默认关闭；开启后，内部 Bot 与外部 AI 回复均需手动勾选已读，并在顶栏汇聚待阅列表
                  </span>
                </div>
                <antd.Switch
                  checked={props.replyAckEnabled}
                  loading={props.togglingReplyAck}
                  aria-label="切换 AI 回复需要人工已读确认"
                  onChange={(checked) => void props.onToggleReplyAck(checked)}
                />
              </div>
            )}

            {caps.approvals && isBossAdmin && props.approvalSettingsAvailable && (
              <div className="jb-settings-approval-row">
                <div className="jb-settings-toggle-row__info">
                  <span className="jb-settings-toggle-row__title">安全审批放行模式（JEV 三层漏斗）</span>
                  <span className="jb-settings-toggle-row__desc">
                    默认「人工逐条审批 (manual)」；切换为「JEV 低风险自动放行 (ai_auto)」后，低风险且安全分 ≥ 85%
                    的操作自动放行，高危硬红线（config.yaml / .env / .ssh / 系统破坏 / 强推 / 访客等）仍强制拦截或转人工
                  </span>
                </div>
                <antd.Segmented
                  size="small"
                  block
                  disabled={props.updatingApprovalMode}
                  value={props.approvalMode}
                  options={[
                    { label: '人工逐条审批 (manual)', value: 'manual' },
                    { label: 'JEV 低风险自动放行 (ai_auto)', value: 'ai_auto' },
                  ]}
                  onChange={(selectedVal) => {
                    if (selectedVal === 'ai_auto' || selectedVal === 'manual') {
                      void props.onChangeApprovalMode(selectedVal);
                    }
                  }}
                />
              </div>
            )}
          </div>
        </section>
      )}

      <div className="jb-settings-actions">
        <antd.Button
          type="primary"
          icon={<antdIcons.ReloadOutlined />}
          loading={props.reloading}
          onClick={() => void props.onReloadDisk()}
        >
          重读 config.yaml 并热刷新
        </antd.Button>
        <antd.Button
          icon={<antdIcons.ApiOutlined />}
          loading={props.loading}
          onClick={() => void props.onRefresh()}
        >
          刷新快照
        </antd.Button>
        <antd.Button
          icon={<antdIcons.KeyOutlined />}
          onClick={() => props.onOpenTokenModal('token')}
        >
          配置远程令牌
        </antd.Button>
      </div>

      {/* 远程访问令牌入口卡片 */}
      {props.includeTourAnchors === false && <section className="jb-settings-section">{tokenSectionCard}</section>}
      {props.includeTourAnchors !== false && (
        <section className="jb-settings-section" data-tour="auth-token-fallback">
          {tokenSectionCard}
        </section>
      )}

      <antd.Alert
        type="info"
        showIcon
        icon={<antdIcons.SafetyCertificateOutlined />}
        message="凭证安全保护（服务端自动脱敏）"
        description="所有 api_key、token 与密码哈希等敏感凭证均已在服务端脱敏为 ***"
      />

      {props.loading && props.settingsData === undefined && (
        <div style={{ textAlign: 'center', padding: 24 }}>
          <antd.Spin />
        </div>
      )}

      {/* 1. 服务与工作区 */}
      {serverSection !== undefined && (
        <section className="jb-settings-section">
          <span className="jb-settings-section__title">服务与工作区</span>
          <div className="jb-settings-card">
            <span className="jb-settings-kv">
              listen: {readScalarText(serverSection.host, '127.0.0.1')}:
              {readScalarText(serverSection.port, '30186')} | token: {readScalarText(serverSection.token, '(未设)')}
            </span>
            {workspacesSection !== undefined && (
              <span className="jb-settings-kv">
                workspaces: {JSON.stringify(workspacesSection)}
              </span>
            )}
          </div>
        </section>
      )}

      {/* 2. 模型供应商（支持多个 OpenAI 兼容供应商与本地 Magpie 一键预设接入） */}
      <section className="jb-settings-section">
        <span className="jb-settings-section__title">模型供应商 ({String(providerList.length)})</span>
        {providerList.length === 0 && (
          <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>当前未配置外部模型供应商</span>
        )}
        {providerList.map((providerItem) => (
          <div key={providerItem.id} className="jb-settings-card">
            <div className="jb-settings-card__row">
              <strong>{providerItem.id}</strong>
              <antd.Tag style={{ marginInlineEnd: 0 }}>{providerItem.api}</antd.Tag>
            </div>
            <span className="jb-settings-kv">base_url: {providerItem.baseUrl}</span>
            <span className="jb-settings-kv">api_key: {providerItem.apiKey || '(未设置)'}</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 2 }}>
              {providerItem.models.map((modelName) => (
                <antd.Tag key={modelName} color="blue" style={{ marginInlineEnd: 0 }}>
                  {modelName}
                </antd.Tag>
              ))}
            </div>
          </div>
        ))}

        <div className="jb-settings-card jb-provider-guide">
          <div className="jb-settings-card__row">
            <strong>供应商配置与本地 Magpie 接入指南</strong>
            <antd.Button
              size="small"
              icon={<antdIcons.CopyOutlined />}
              onClick={() => copySettingsSnippet(MULTI_PROVIDER_MAGPIE_YAML_TEMPLATE, '多供应商 YAML 模板')}
            >
              一键复制模板
            </antd.Button>
          </div>
          <span className="jb-settings-kv">
            支持在 config.yaml 的 providers 下并行接入多个 OpenAI 兼容供应商；本地 Magpie 网关（默认端口
            http://127.0.0.1:3425/v1 ，默认密钥 magpie）可免公网 API 代理直接翻译 OpenAI / Anthropic / Gemini 协议。
          </span>
          <span className="jb-settings-kv">
            官网：https://usemagpie.ai/zh/ ｜ 下载与最新版：https://github.com/yetone/magpie-releases/releases/latest
          </span>
          <pre className="jb-peer-audit-pre">{MULTI_PROVIDER_MAGPIE_YAML_TEMPLATE}</pre>
        </div>
      </section>

      {/* 2.5 节点互联 / 添加外部渠道 Bot */}
      {caps.peerNode && (
        <section className="jb-settings-section">
          <div className="jb-settings-card__row">
            <span className="jb-settings-section__title">节点互联 / 添加外部渠道 Bot</span>
            <antd.Button
              size="small"
              type="primary"
              icon={<antdIcons.DeploymentUnitOutlined />}
              onClick={props.onOpenPeerNodeModal}
            >
              节点互联 / 导入配置
            </antd.Button>
          </div>
          <span className="jb-settings-kv">
            好友可通过 Hub 生成的一次性邀请链接一键接入为外部渠道 Bot（不覆盖本机已有供应商与 Bot 配置），主控管理员可在此统一管理友机节点与审计日志。
          </span>
        </section>
      )}

      {/* 3. 机器人配置 */}
      <section className="jb-settings-section">
        <span className="jb-settings-section__title">机器人配置 ({String(configuredBots.length)})</span>
        {configuredBots.length === 0 && (
          <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>使用默认兜底机器人配置</span>
        )}
        {configuredBots.map((botItem) => (
          <div key={botItem.id} className="jb-settings-card">
            <div className="jb-settings-card__row">
              <strong>
                {botItem.name} ({botItem.id})
              </strong>
              <antd.Tag style={{ marginInlineEnd: 0 }}>{botItem.workspace}</antd.Tag>
            </div>
            <span className="jb-settings-kv">model: {botItem.model}</span>
            {botItem.systemPrompt.length > 0 && (
              <span className="jb-settings-kv">system_prompt: {botItem.systemPrompt}</span>
            )}
          </div>
        ))}
      </section>

      {/* 4. 外部程序 */}
      {caps.programs && (
        <section className="jb-settings-section">
          <span className="jb-settings-section__title">外部程序 ({String(props.programList.length)})</span>
          {props.programList.length === 0 && (
            <span style={{ fontSize: 12, color: 'var(--jb-text-muted)' }}>暂无已注册的外部程序</span>
          )}
          {props.programList.map((progItem) => {
            const progMeta = PROGRAM_STATUS_META[progItem.status] ?? PROGRAM_STATUS_META.stopped;
            const openTargetHref = progItem.url ?? '';
            const isExternalProbe = progItem.mode === 'external_probe' || progItem.controllable === false;
            const canProbe =
              progItem.hasProbe === true || progItem.mode === 'external_probe' || progItem.controllable === false;
            let modeLabel = '托管';
            if (isExternalProbe) {
              modeLabel = '外部探活';
            }
            if (progItem.mode === 'managed' && progItem.detectedExternal === true) {
              modeLabel = '托管 (外部接入)';
            }
            let statusLabel = progMeta.label;
            if (progItem.detectedExternal === true) {
              statusLabel = '外部已运行';
              if (progItem.lastProbeLatencyMs !== undefined && progItem.lastProbeLatencyMs !== null) {
                statusLabel = `外部已运行 (${String(progItem.lastProbeLatencyMs)}ms)`;
              }
            }
            const isRunningLike =
              progItem.status === 'running' || progItem.status === 'starting' || progItem.status === 'unhealthy';
            const busyStart = props.controllingProgramKey === `${progItem.name}:start`;
            const busyStop = props.controllingProgramKey === `${progItem.name}:stop`;
            const busyRestart = props.controllingProgramKey === `${progItem.name}:restart`;
            const busyProbe = props.controllingProgramKey === `${progItem.name}:probe`;
            const anyBusy = busyStart || busyStop || busyRestart || busyProbe;

            return (
              <div key={progItem.name} className="jb-settings-card">
                <div className="jb-settings-card__row">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <strong>{progItem.title}</strong>
                    <antd.Tag style={{ marginInlineEnd: 0 }}>{modeLabel}</antd.Tag>
                  </span>
                  <antd.Tag color={progMeta.tagColor} style={{ marginInlineEnd: 0 }}>
                    {statusLabel}
                  </antd.Tag>
                </div>
                <span className="jb-settings-kv">
                  name: {progItem.name} | window: {progItem.windowMode}
                  {progItem.lastProbeLatencyMs !== undefined && progItem.lastProbeLatencyMs !== null && (
                    <> | {String(progItem.lastProbeLatencyMs)}ms</>
                  )}
                </span>
                {openTargetHref.length > 0 && <span className="jb-settings-kv">{openTargetHref}</span>}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                  {!isExternalProbe && !isRunningLike && (
                    <antd.Button
                      size="small"
                      type="primary"
                      loading={busyStart}
                      disabled={!progItem.enabled || anyBusy}
                      onClick={() => void props.onControlProgram(progItem.name, 'start')}
                    >
                      启动
                    </antd.Button>
                  )}
                  {!isExternalProbe && isRunningLike && (
                    <>
                      <antd.Button
                        size="small"
                        loading={busyStop}
                        disabled={anyBusy}
                        onClick={() => void props.onControlProgram(progItem.name, 'stop')}
                      >
                        停止
                      </antd.Button>
                      <antd.Button
                        size="small"
                        loading={busyRestart}
                        disabled={!progItem.enabled || anyBusy}
                        onClick={() => void props.onControlProgram(progItem.name, 'restart')}
                      >
                        重启
                      </antd.Button>
                    </>
                  )}
                  {canProbe && (
                    <antd.Button
                      size="small"
                      loading={busyProbe}
                      disabled={anyBusy}
                      onClick={() => void props.onControlProgram(progItem.name, 'probe')}
                    >
                      重新探测
                    </antd.Button>
                  )}
                  {openTargetHref.length > 0 && (
                    <antd.Button
                      size="small"
                      icon={<antdIcons.ExportOutlined />}
                      onClick={() => void props.onOpenProgramWindow(progItem)}
                    >
                      打开窗口
                    </antd.Button>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* 5. 原始脱敏 JSON */}
      {props.settingsData !== undefined && (
        <section className="jb-settings-section">
          <span className="jb-settings-section__title">完整脱敏 JSON 快照</span>
          <pre className="jb-settings-raw">{JSON.stringify(props.settingsData, null, 2)}</pre>
        </section>
      )}
    </div>
  );
}

/**
 * 统一「账号 / 配置 / 外部程序」设置抽屉组件。
 * @param props 组件属性。
 * @returns AntD Drawer 组件。
 */
function SettingsDrawer(props: SettingsDrawerProps): react.JSX.Element {
  const drawerCaps = props.capabilities ?? consoleCaps.createDefaultCapabilities();
  let drawerTitle = '账号与模型配置';
  if (drawerCaps.programs) {
    drawerTitle = '账号 / 配置 / 外部程序';
  }
  return (
    <antd.Drawer
      open={props.open}
      title={drawerTitle}
      size={props.drawerSize}
      onClose={props.onClose}
      styles={{ wrapper: { maxWidth: '100vw' }, body: { padding: '16px' } }}
    >
      <SettingsContentBody
        capabilities={props.capabilities}
        authMe={props.authMe}
        loadingAuthMe={props.loadingAuthMe}
        managedUsers={props.managedUsers}
        loadingManagedUsers={props.loadingManagedUsers}
        managedUsersError={props.managedUsersError}
        traceStats={props.traceStats}
        loadingTraceStats={props.loadingTraceStats}
        traceStatsAvailable={props.traceStatsAvailable}
        traceStatsForbidden={props.traceStatsForbidden}
        traceStatsError={props.traceStatsError}
        pruningTraceStorage={props.pruningTraceStorage}
        settingsData={props.settingsData}
        programList={props.programList}
        controllingProgramKey={props.controllingProgramKey}
        hasSavedToken={props.hasSavedToken}
        loading={props.loading}
        reloading={props.reloading}
        onOpenTokenModal={props.onOpenTokenModal}
        onLogout={props.onLogout}
        onRefreshUsers={props.onRefreshUsers}
        onRefreshTraceStats={props.onRefreshTraceStats}
        onPruneTraceStorage={props.onPruneTraceStorage}
        onRefresh={props.onRefresh}
        onReloadDisk={props.onReloadDisk}
        onOpenPeerNodeModal={props.onOpenPeerNodeModal}
        onControlProgram={props.onControlProgram}
        onOpenProgramWindow={props.onOpenProgramWindow}
        replyAckEnabled={props.replyAckEnabled}
        togglingReplyAck={props.togglingReplyAck}
        onToggleReplyAck={props.onToggleReplyAck}
        approvalMode={props.approvalMode}
        approvalSettingsAvailable={props.approvalSettingsAvailable}
        updatingApprovalMode={props.updatingApprovalMode}
        onChangeApprovalMode={props.onChangeApprovalMode}
      />
    </antd.Drawer>
  );
}

/** 手机端纯净机器人列表页属性（L1 仅展示机器人清单与直接导入入口，会话严格隔离在 L2 聊天页内）。 */
interface MobileConversationsPageProps {
  readonly botList: readonly types.BotProfile[];                                     /** 动态机器人列表 */
  readonly botAvatarMap: Readonly<Record<string, string>>;                           /** 机器人自定义图标映射 */
  readonly loadingBots: boolean;                                                     /** 是否正在加载机器人列表 */
  readonly selectedBotId: string;                                                    /** 当前选中的机器人 ID */
  readonly recentSessions: readonly types.LocalSessionSummary[];                     /** 前台会话摘要列表（用于显示每机器人最新会话标题） */
  readonly hiddenSessionIds: ReadonlySet<string>;                                    /** 本地隐藏会话集合 */
  readonly lastSessionByBot: Readonly<Record<string, string>>;                       /** 每机器人上次查看会话记忆 */
  readonly activityByBot: ReadonlyMap<string, sessionModel.BotActivitySummary>;      /** 每机器人活动徽标 */
  readonly canImportSpoke: boolean;                                                  /** 是否允许导入外部渠道 Bot */
  readonly loadingSessions: boolean;                                                 /** 是否正在同步服务端会话 */
  readonly onEnterBotChat: (botProfile: types.BotProfile) => void;                   /** 点击机器人进入全屏聊天 */
  readonly onOpenSpokeImport: () => void;                                            /** 打开 Spoke 快速导入弹窗 */
  readonly onRefreshAll: () => void;                                                 /** 刷新机器人与会话列表 */
}

/**
 * 手机端 L1 纯净机器人列表页：
 * 仅展示机器人清单、各自上次查看/最新会话标题与活动徽标，点击机器人后无缝切入 L2 全屏聊天页。
 * @param props 列表页属性与回调。
 * @returns 移动端机器人列表视图。
 */
function MobileConversationsPage(props: MobileConversationsPageProps): react.JSX.Element {
  const [searchKeyword, setSearchKeyword] = react.useState<string>('');
  const cleanQuery = searchKeyword.trim().toLowerCase();

  const filteredBots = react.useMemo(() => {
    if (cleanQuery.length === 0) return props.botList;

    return props.botList.filter((botItem) => {
      return (
        botItem.name.toLowerCase().includes(cleanQuery)
        || botItem.id.toLowerCase().includes(cleanQuery)
        || botItem.workspace.toLowerCase().includes(cleanQuery)
        || botItem.model.toLowerCase().includes(cleanQuery)
      );
    });
  }, [props.botList, cleanQuery]);

  return (
    <div className="jb-mobile-chats-page" data-tour="bots-selector" aria-label="移动端机器人列表">
      <div className="jb-mobile-chats__search-bar">
        <antd.Input
          allowClear
          size="middle"
          className="jb-mobile-chats__search-input"
          prefix={<antdIcons.SearchOutlined />}
          placeholder="搜索机器人助手…"
          autoComplete="off"
          value={searchKeyword}
          onChange={(ev) => setSearchKeyword(ev.target.value)}
        />
        <antd.Button
          icon={<antdIcons.ReloadOutlined spin={props.loadingBots || props.loadingSessions} />}
          aria-label="刷新机器人列表"
          onClick={props.onRefreshAll}
        />
        {props.canImportSpoke && (
          <antd.Button
            type="primary"
            icon={<antdIcons.UserAddOutlined />}
            aria-label="导入外部渠道 Bot"
            onClick={props.onOpenSpokeImport}
          >
            导入
          </antd.Button>
        )}
      </div>

      <div className="jb-mobile-chats__scroll">
        <section className="jb-mobile-chats__section" aria-label="机器人列表">
          <div className="jb-mobile-chats__section-head">
            <span>机器人助手 ({String(filteredBots.length)})</span>
          </div>

          {filteredBots.length === 0 && (
            <div className="jb-mobile-chats__empty">
              {props.loadingBots && '正在加载机器人列表…'}
              {!props.loadingBots && '暂无匹配的机器人助手'}
            </div>
          )}

          {filteredBots.map((botProfile) => {
            const botAvatar = api.resolveBotAvatarEmoji({
              botId: botProfile.id,
              botName: botProfile.name,
              customMap: props.botAvatarMap,
            });
            const primaryForBot = sessionModel.pickSessionForBotEntry({
              bot: botProfile,
              sessions: props.recentSessions.filter((entry) => api.isPrimarySelectableSession(entry)),
              hiddenIds: props.hiddenSessionIds,
              lastSessionByBot: props.lastSessionByBot,
              hasNewSessionDraft: false,
            });
            const isRemotePeer = botProfile.isRemotePeer === true;
            const remoteOnline =
              botProfile.remoteStatus?.connected === true && botProfile.remoteStatus.authenticated === true;
            let remoteDotClass = 'jb-bot-item__remote-dot jb-bot-item__remote-dot--reconnecting';
            if (remoteOnline) {
              remoteDotClass = 'jb-bot-item__remote-dot jb-bot-item__remote-dot--online';
            }
            let subText = botProfile.model;
            if (isRemotePeer) {
              subText = '远程主机 · 重连中…';
              if (remoteOnline) {
                subText = '远程主机 · 已连接';
              }
            }
            if (!isRemotePeer && botProfile.exclusiveHelper !== undefined) {
              subText = `被 ${botProfile.exclusiveHelper.displayName} 接管`;
            }
            if (primaryForBot !== undefined) {
              subText = primaryForBot.title;
            }
            let timeText = '开始';
            if (primaryForBot !== undefined) {
              timeText = sharedUi.formatCompactTime(primaryForBot.updatedAt);
            }
            const isSelected = botProfile.id === props.selectedBotId;
            const activity = props.activityByBot.get(botProfile.id);

            return (
              <button
                key={botProfile.id}
                type="button"
                className="jb-mobile-chat-row"
                data-active={isSelected}
                onClick={() => props.onEnterBotChat(botProfile)}
              >
                <span className="jb-mobile-chat-avatar" aria-hidden="true">
                  {isRemotePeer && <antdIcons.GlobalOutlined />}
                  {!isRemotePeer && botAvatar}
                </span>
                <span className="jb-mobile-chat-row__main">
                  <span className="jb-mobile-chat-row__top">
                    <span className="jb-mobile-chat-row__title-wrap">
                      <span className="jb-mobile-chat-row__title">{botProfile.name}</span>
                      {isRemotePeer && (
                        <span className="jb-bot-item__remote-badge">
                          <span className={remoteDotClass} aria-hidden="true" />
                          <span>远程</span>
                        </span>
                      )}
                      {!isRemotePeer && botProfile.exclusiveHelper !== undefined && (
                        <span className="jb-bot-item__takeover">
                          <span className="jb-bot-item__takeover-dot" aria-hidden="true" />
                          <span>被 {botProfile.exclusiveHelper.displayName} 接管</span>
                        </span>
                      )}
                      {!isRemotePeer && botProfile.exclusiveHelper === undefined && (
                        <span className="jb-bot-item__ws">{botProfile.workspace}</span>
                      )}
                    </span>
                    <span className="jb-mobile-chat-row__time">{timeText}</span>
                  </span>
                  <span className="jb-mobile-chat-row__bottom">
                    <span className="jb-mobile-chat-row__preview">
                      <span className="jb-mobile-chat-row__meta-text">{subText}</span>
                    </span>
                    <span className="jb-mobile-chat-row__right">
                      {activity !== undefined && activity.unackedCount > 0 && (
                        <span className="jb-bot-item__activity jb-bot-item__activity--unacked">
                          {String(activity.unackedCount)}
                        </span>
                      )}
                      {activity !== undefined && activity.unackedCount === 0 && activity.runningCount > 0 && (
                        <span className="jb-bot-item__activity jb-bot-item__activity--running" />
                      )}
                      {activity !== undefined
                        && activity.unackedCount === 0
                        && activity.runningCount === 0
                        && activity.relayPendingCount > 0 && (
                          <span className="jb-bot-item__activity jb-bot-item__activity--relay" />
                        )}
                      <antdIcons.RightOutlined />
                    </span>
                  </span>
                </span>
              </button>
            );
          })}
        </section>
      </div>
    </div>
  );
}

/** 手机端底部「⚙ 设置」Tab 完整设置页属性。 */
interface MobileSettingsViewProps extends Omit<SettingsDrawerProps, 'open' | 'drawerSize' | 'onClose'> {
  readonly modelsHealth: types.ModelsHealthSnapshot | undefined;    /** 全局模型健康与冷却快照 */
  readonly loadingModelsHealth: boolean;                              /** 是否正在加载模型健康态 */
  readonly onRefreshModelsHealth: () => Promise<void>;                /** 刷新模型健康态回调 */
  readonly onOpenArchTutorial: () => void;                            /** 跳转架构图谱与原理视图回调 */
}

/**
 * 手机端底部第四栏「⚙ 设置」完整视图：
 * 集成 4 套主题一键切换与毛玻璃、模型健康与冷却状态、账号权限、配置热重载与架构图谱入口。
 * @param props 移动端设置视图属性。
 * @returns 移动端设置页容器。
 */
function MobileSettingsView(props: MobileSettingsViewProps): react.JSX.Element {
  const [themeState, setThemeState] = react.useState<types.ThemePreferenceState>(() => themeMod.getThemeState());
  const [themeList, setThemeList] = react.useState<readonly types.ThemeDefinition[]>(() =>
    themeMod.listRegisteredThemes(),
  );

  react.useEffect(() => {
    setThemeState(themeMod.getThemeState());
    setThemeList(themeMod.listRegisteredThemes());
    return themeMod.subscribeThemeChange((nextState) => {
      setThemeState(nextState);
      setThemeList(themeMod.listRegisteredThemes());
    });
  }, []);

  const activeThemeDef = themeMod.getThemeDefinition(themeState.theme);
  const caps = props.capabilities ?? consoleCaps.createDefaultCapabilities();
  const modelList = props.modelsHealth?.models ?? [];
  const cooldownCount = props.modelsHealth?.activeCooldownCount ?? 0;

  return (
    <div className="jb-mobile-settings" aria-label="移动端系统设置">
      {/* 1. 外观主题切换与毛玻璃 */}
      <section className="jb-mobile-settings__card" aria-label="主题外观切换">
        <div className="jb-theme-popover__head">
          <span className="jb-theme-popover__title">界面外观与护眼主题</span>
          <span className="jb-theme-popover__badge">{activeThemeDef.label}</span>
        </div>

        <div className="jb-theme-grid" role="radiogroup" aria-label="选择颜色主题">
          {themeList.map((entry) => {
            const isSelected = entry.id === themeState.theme;
            return (
              <button
                key={entry.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className="jb-theme-option"
                data-active={isSelected}
                onClick={() => themeMod.setThemeMode(entry.id)}
              >
                <span
                  className="jb-theme-swatch"
                  style={{
                    background: entry.previewBg,
                    borderColor: entry.previewAccent,
                  }}
                  aria-hidden="true"
                >
                  <span className="jb-theme-swatch__inner" style={{ background: entry.previewSurface }} />
                  <span className="jb-theme-swatch__dot" style={{ background: entry.previewAccent }} />
                </span>
                <span className="jb-theme-option__meta">
                  <span className="jb-theme-option__name">{entry.label}</span>
                  <span className="jb-theme-option__desc">{entry.description}</span>
                </span>
                {isSelected && <antdIcons.CheckOutlined className="jb-theme-option__check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>

        <div className="jb-theme-popover__divider" />

        <div className="jb-theme-glass-row">
          <div className="jb-theme-glass-row__info">
            <span className="jb-theme-glass-row__label">毛玻璃质感</span>
            <span className="jb-theme-glass-row__hint">
              {activeThemeDef.allowGlass && '半透明层次叠加（护眼与暖纸自动平衡对比度）'}
              {!activeThemeDef.allowGlass && '当前护眼主题保持纯色零模糊'}
            </span>
          </div>
          <antd.Switch
            size="small"
            checked={themeState.glass && activeThemeDef.allowGlass}
            disabled={!activeThemeDef.allowGlass}
            aria-label="切换毛玻璃质感"
            onChange={(checked) => themeMod.setGlassEnabled(checked)}
          />
        </div>
      </section>

      {/* 2. 模型健康与冷却 */}
      {caps.modelsHealth && (
        <section className="jb-mobile-settings__card" aria-label="模型健康与冷却">
          <div className="jb-settings-card__row">
            <span className="jb-settings-section__title">
              <antdIcons.ThunderboltOutlined style={{ marginRight: 5 }} />
              模型健康 ({String(modelList.length)})
              {cooldownCount > 0 && (
                <antd.Tag color="warning" style={{ marginLeft: 6, marginInlineEnd: 0 }}>
                  冷却 {String(cooldownCount)}
                </antd.Tag>
              )}
            </span>
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={props.loadingModelsHealth}
              onClick={() => void props.onRefreshModelsHealth()}
            >
              刷新
            </antd.Button>
          </div>

          {modelList.length === 0 && (
            <span className="jb-settings-kv">
              {props.loadingModelsHealth && '正在读取模型健康快照…'}
              {!props.loadingModelsHealth && '暂无模型调用或冷却记录'}
            </span>
          )}

          {modelList.map((entry) => {
            const isCooldown = entry.state === 'cooldown';
            let tagColor = 'success';
            let stateText = '健康';
            if (isCooldown) {
              tagColor = 'warning';
              const sec = Math.max(0, Math.ceil(entry.cooldownRemainingMs / 1000));
              stateText = `冷却 ${String(sec)}s`;
            }
            return (
              <div key={entry.model} className="jb-settings-card">
                <div className="jb-settings-card__row">
                  <strong style={{ wordBreak: 'break-all' }}>{entry.model}</strong>
                  <antd.Tag color={tagColor} style={{ marginInlineEnd: 0 }}>
                    {stateText}
                  </antd.Tag>
                </div>
                <span className="jb-settings-kv">
                  调用 {String(entry.totalCalls)} · 成功 {String(entry.successCount)} / 失败{' '}
                  {String(entry.failureCount)} · Tokens {String(entry.totalTokens)}
                </span>
                {entry.lastError.trim().length > 0 && (
                  <span className="jb-settings-kv" style={{ color: 'var(--jb-err)' }}>
                    {entry.lastError}
                  </span>
                )}
              </div>
            );
          })}
        </section>
      )}

      {/* 3. 架构图谱与教程入口 */}
      {caps.arch && (
        <section className="jb-mobile-settings__card" aria-label="架构原理与图谱">
          <div className="jb-settings-card__row">
            <span className="jb-settings-section__title">架构原理与因果图谱</span>
            <antd.Button
              size="small"
              icon={<antdIcons.ApartmentOutlined />}
              onClick={props.onOpenArchTutorial}
            >
              查看架构
            </antd.Button>
          </div>
        </section>
      )}

      {/* 4. 账号、配置、供应商与外部程序 */}
      <SettingsContentBody
        capabilities={props.capabilities}
        includeTourAnchors={false}
        authMe={props.authMe}
        loadingAuthMe={props.loadingAuthMe}
        managedUsers={props.managedUsers}
        loadingManagedUsers={props.loadingManagedUsers}
        managedUsersError={props.managedUsersError}
        traceStats={props.traceStats}
        loadingTraceStats={props.loadingTraceStats}
        traceStatsAvailable={props.traceStatsAvailable}
        traceStatsForbidden={props.traceStatsForbidden}
        traceStatsError={props.traceStatsError}
        pruningTraceStorage={props.pruningTraceStorage}
        settingsData={props.settingsData}
        programList={props.programList}
        controllingProgramKey={props.controllingProgramKey}
        hasSavedToken={props.hasSavedToken}
        loading={props.loading}
        reloading={props.reloading}
        onOpenTokenModal={props.onOpenTokenModal}
        onLogout={props.onLogout}
        onRefreshUsers={props.onRefreshUsers}
        onRefreshTraceStats={props.onRefreshTraceStats}
        onPruneTraceStorage={props.onPruneTraceStorage}
        onRefresh={props.onRefresh}
        onReloadDisk={props.onReloadDisk}
        onOpenPeerNodeModal={props.onOpenPeerNodeModal}
        onControlProgram={props.onControlProgram}
        onOpenProgramWindow={props.onOpenProgramWindow}
        replyAckEnabled={props.replyAckEnabled}
        togglingReplyAck={props.togglingReplyAck}
        onToggleReplyAck={props.onToggleReplyAck}
        approvalMode={props.approvalMode}
        approvalSettingsAvailable={props.approvalSettingsAvailable}
        updatingApprovalMode={props.updatingApprovalMode}
        onChangeApprovalMode={props.onChangeApprovalMode}
      />
    </div>
  );
}

/**
 * 响应式监听当前视口是否满足桌面无遮挡右侧停靠「待阅回复」阈值（>= 1080px 且非手机紧凑态）。
 * @param isCompactViewport 是否为手机窄屏布局。
 * @returns 允许桌面右侧内联停靠返回 true。
 */
function useCanDockReplyAckDesktop(isCompactViewport: boolean): boolean {
  const [canDock, setCanDock] = react.useState<boolean>(() => {
    if (typeof window === 'undefined') return !isCompactViewport;

    return replyAckDrawer.shouldDockReplyAckPanel({
      viewportWidth: window.innerWidth,
      isCompactViewport,
    });
  });

  react.useEffect(() => {
    if (typeof window === 'undefined') return;

    const syncDockState = (): void => {
      setCanDock(
        replyAckDrawer.shouldDockReplyAckPanel({
          viewportWidth: window.innerWidth,
          isCompactViewport,
        }),
      );
    };
    syncDockState();

    if (typeof window.matchMedia !== 'function') {
      window.addEventListener('resize', syncDockState);
      return () => window.removeEventListener('resize', syncDockState);
    }

    const mediaQuery = window.matchMedia(
      `(min-width: ${String(replyAckDrawer.REPLY_ACK_DOCK_MIN_WIDTH_PX)}px)`,
    );
    mediaQuery.addEventListener('change', syncDockState);
    return () => mediaQuery.removeEventListener('change', syncDockState);
  }, [isCompactViewport]);

  return canDock;
}

/**
 * 监听当前视口是否为手机端窄屏（<= 768px），用于桌面图标轨与手机四栏 Tab 及单列微信/飞书风聊天切换。
 * @returns 窄屏返回 true，桌面宽屏返回 false。
 */
function useIsCompactViewport(): boolean {
  const [isCompact, setIsCompact] = react.useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;

    return window.matchMedia('(max-width: 768px)').matches;
  });

  react.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mediaQuery = window.matchMedia('(max-width: 768px)');
    setIsCompact(mediaQuery.matches);
    const handleMediaChange = (ev: MediaQueryListEvent): void => {
      setIsCompact(ev.matches);
    };
    mediaQuery.addEventListener('change', handleMediaChange);
    return () => mediaQuery.removeEventListener('change', handleMediaChange);
  }, []);

  return isCompact;
}

/** 连续发问乐观用户气泡状态枚举。 */
type PendingUserMessageStatus = 'queued' | 'accepted' | 'failed';

/** 连续发问模式下尚未落盘同步的乐观用户气泡条目。 */
interface PendingUserMessageItem {
  readonly localId: string;                                  /** 本地唯一气泡 ID */
  readonly sessionId: string;                                /** 目标会话 ID */
  readonly text: string;                                     /** 用户输入文本 */
  readonly attachments?: readonly types.ChatAttachment[];    /** 可选用户附件清单 */
  readonly createdAt: number;                                /** 发送毫秒时间戳 */
  readonly accepted: boolean;                                /** 服务端是否已返回 202 Accepted */
  readonly status: PendingUserMessageStatus;                 /** 当前乐观气泡投递状态 */
  readonly errorMessage?: string;                            /** 发送失败时的可读错误摘要 */
  readonly payload: types.SendMessagePayload;                /** 原始发送请求载荷（用于一键重试） */
  readonly fallbackSessionTitle: string;                     /** 本地会话列表摘要标题 */
  readonly isRelayBoundTurn: boolean;                        /** 本轮是否命中外部 AI 接管或 @@ 转发 */
  readonly optimisticRelayPending: boolean;                  /** 本次发送是否写入了乐观 relayPending 占位 */
  readonly initialAfterSeq: number;                          /** 启动 SSE 时的轨迹起点游标 */
  readonly overrideModel?: string;                           /** 本轮覆盖模型标识 */
  readonly targetWorkspace?: string;                         /** 本轮工作区标识 */
  readonly botDefaultModel: string;                          /** 当前 Bot 默认模型（本地摘要兜底用） */
}

/**
 * 为全新对话预先生成稳定的客户端 20 位时间有序会话 ID，确保空白页快速连发多条消息归属同一会话。
 * @returns 20 位数字会话 ID 字符串。
 */
function createClientSessionId(): string {
  return consoleCaps.createTimeOrderedSessionId();
}

/**
 * 将服务端持久化轨迹中新增的用户消息与本地乐观发送队列对账去重，消除连续发问时的重复或漏显气泡。
 * 失败状态（`failed`）条目始终保留在剩余队列中供用户一键重试或移除，永不静默丢弃。
 * @param params 持久化轨迹、当前本地乐观队列与基线用户消息条数。
 * @returns 剩余未确认落盘的乐观队列与更新后的基线用户消息条数。
 */
function reconcilePendingUserMessages(params: {
  readonly transcript: readonly types.SessionMessage[];
  readonly pendingList: readonly PendingUserMessageItem[];
  readonly baselineUserCount: number;
}): {
  readonly remaining: readonly PendingUserMessageItem[];
  readonly nextBaselineUserCount: number;
} {
  const persistedUserMsgs = params.transcript.filter((msgEntry) => msgEntry.role === 'user');
  if (params.pendingList.length === 0) {
    return {
      remaining: [],
      nextBaselineUserCount: persistedUserMsgs.length,
    };
  }

  const safeBaseline = Math.min(Math.max(0, params.baselineUserCount), persistedUserMsgs.length);
  const newPersistedUsers = persistedUserMsgs.slice(safeBaseline);
  if (newPersistedUsers.length === 0) {
    return {
      remaining: params.pendingList,
      nextBaselineUserCount: safeBaseline,
    };
  }

  const consumedIndices = new Set<number>();
  const remaining: PendingUserMessageItem[] = [];
  let highestMatchedIdx = -1;

  for (const pendingItem of params.pendingList) {
    if (pendingItem.status === 'failed') {
      remaining.push(pendingItem);
      continue;
    }

    const cleanPendingText = pendingItem.text.trim();
    const pendingAttCount = pendingItem.attachments?.length ?? 0;
    let matchedIdx = -1;

    for (let idx = 0; idx < newPersistedUsers.length; idx += 1) {
      if (consumedIndices.has(idx)) {
        continue;
      }
      const candidate = newPersistedUsers[idx];
      if (candidate === undefined) {
        continue;
      }
      const cleanCandidateText = candidate.text.trim();
      const textExactMatch = cleanPendingText.length > 0 && cleanCandidateText === cleanPendingText;
      const attachOnlyMatch =
        cleanPendingText.length === 0
        && pendingAttCount > 0
        && ((candidate.attachments?.length ?? 0) === pendingAttCount || cleanCandidateText.includes('附件'));
      if (textExactMatch || attachOnlyMatch) {
        matchedIdx = idx;
        break;
      }
    }

    if (matchedIdx >= 0) {
      consumedIndices.add(matchedIdx);
      if (matchedIdx > highestMatchedIdx) {
        highestMatchedIdx = matchedIdx;
      }
      continue;
    }
    remaining.push(pendingItem);
  }

  let nextBaseline = safeBaseline;
  if (highestMatchedIdx >= 0) {
    nextBaseline = safeBaseline + highestMatchedIdx + 1;
  }
  const hasRemainingActive = remaining.some((item) => item.status !== 'failed');
  if (!hasRemainingActive) {
    nextBaseline = persistedUserMsgs.length;
  }

  return {
    remaining,
    nextBaselineUserCount: nextBaseline,
  };
}

/** 主聊天消息流虚拟列表统一条目类型（已完结回合 / 乐观发送气泡 / 本地运行占位 / 外部 AI 静默说明行）。 */
type ChatStreamItem =
  | {
      readonly kind: 'turn';                 /** 已持久化或已收口回合 */
      readonly id: string;                   /** 稳定渲染主键 */
      readonly turn: types.ChatTurnDisplayItem;    /** 回合视图数据 */
      readonly showRelayDispatchChip: boolean;     /** 是否在用户回合脚注渲染外部 AI 派发胶囊 */
    }
  | {
      readonly kind: 'pending-user';                             /** 尚未落盘同步的乐观用户气泡 */
      readonly id: string;                                       /** 稳定渲染主键 */
      readonly text: string;                                     /** 用户输入文本 */
      readonly attachments?: readonly types.ChatAttachment[];    /** 用户附件清单 */
      readonly createdAt: number;                                /** 发送毫秒时间戳 */
      readonly accepted: boolean;                                /** 是否已收到后端 202 受理回执 */
      readonly status: PendingUserMessageStatus;                 /** 当前乐观气泡状态 */
      readonly errorMessage?: string;                            /** 发送失败可读摘要 */
      readonly isRelayBoundTurn: boolean;                        /** 是否发往外部 AI */
    }
  | {
      readonly kind: 'pending-assistant';              /** 本地模型推理占位卡片 */
      readonly id: string;                             /** 稳定渲染主键 */
      readonly liveStep?: string;                      /** 实时 SSE 步骤摘要 */
      readonly mode: 'sending' | 'running';            /** 本地运行模式 */
    }
  | {
      readonly kind: 'relay-note';                               /** 外部 AI 异步派发静默说明行（无转圈、不吸底） */
      readonly id: string;                                       /** 稳定渲染主键 */
      readonly workerName: string;                               /** 外部 AI 展示名 */
      readonly overdue: boolean;                                 /** 是否超过 90 秒软超时 */
      readonly relayPending: types.RelayPendingMeta | undefined; /** 派发元信息（供详情 Popover 展示） */
      readonly lastUserText: string;                             /** 最近一次提问原文（供一键复制） */
    };

/**
 * 主聊天虚拟列表顶部占位留白（替代容器自身 padding-top，保证 Virtuoso 高度计算精准）。
 * @returns 顶部间距占位元素。
 */
function ChatTimelineHead(): react.JSX.Element {
  return <div className="jb-messages-head" />;
}

/**
 * 主聊天虚拟列表底部占位留白（让末尾气泡与输入框间留出舒适呼吸空间）。
 * @returns 底部间距占位元素。
 */
function ChatTimelineFoot(): react.JSX.Element {
  return <div className="jb-messages-foot" />;
}

/** 主聊天虚拟滚动部件配置（模块级引用，避免渲染期间重建 Virtuoso）。 */
const CHAT_VIRTUOSO_PARTS: virtuoso.Components<ChatStreamItem> = {
  Header: ChatTimelineHead,
  Footer: ChatTimelineFoot,
};

/** 左侧固定极窄图标轨组件属性。 */
interface IconRailProps {
  readonly activeMode: types.PrimaryConsoleMode;    /** 当前激活的主模式 */
  readonly enabledModes?: readonly types.PrimaryConsoleMode[]; /** 允许展示的主模式导航列表 */
  readonly archSubTab: 'causal' | 'skeleton' | 'tutorial'; /** 当前激活的架构子视图（架构画布 / 骨架竖图 / 架构原理） */
  readonly themeMode: types.ChatThemeMode;          /** 当前激活主题 ID */
  readonly hotUpdatedVersion: string | undefined;   /** 探测到的后端热更新版本号 */
  readonly kernelVersion: string;                   /** 后端内核版本号 */
  readonly shellVersion: string;                    /** 壳子注入或 health 返回的壳子版本号 */
  readonly healthOnline: boolean;                   /** 后端服务是否在线 */
  readonly healthTooltip: string;                   /** 后端健康状态悬停详情 */
  readonly pendingApprovalCount: number;            /** 待人工审批计数 */
  readonly unackedReplyCount?: number;              /** 当前待阅未读 AI 回复条数（全局徽标） */
  readonly onSelectMode: (nextMode: types.PrimaryConsoleMode) => void; /** 切换主模式回调 */
  readonly onSelectArchSubTab: (nextSubTab: 'causal' | 'skeleton' | 'tutorial') => void; /** 切换架构子视图回调 */
  readonly onReloadPage: () => void;                /** 整页真刷新回调 */
  readonly onOpenSettings: () => void;              /** 打开统一设置抽屉回调 */
  readonly onOpenGuide: () => void;                 /** 打开交互式功能引导中心回调 */
}

/**
 * 左侧固定极窄图标轨（桌面 56px 常驻最左）：
 * 上方 4 个主模式切换图标（「架构」支持悬浮/点击/键盘焦点弹出「架构画布 / 架构原理」轻浮层），
 * 底部固定引导 / 刷新 / 主题毛玻璃弹出按钮 / 设置 / 版本徽标。
 * @param props 组件属性。
 * @returns IconRail DOM 结构。
 */
function IconRail(props: IconRailProps): react.JSX.Element {
  const isMainNative = nativeShell.isMainNativeWindow();
  const [archMenuOpen, setArchMenuOpen] = react.useState<boolean>(false);
  const enabledModeSet = new Set<types.PrimaryConsoleMode>(props.enabledModes ?? consoleCaps.DEFAULT_ENABLED_NAVS);
  const allModeItems: ReadonlyArray<{
    readonly mode: types.PrimaryConsoleMode;
    readonly label: string;
    readonly shortLabel: string;
    readonly tooltip: string;
    readonly icon: react.JSX.Element;
  }> = [
    {
      mode: 'bots',
      label: 'Bots',
      shortLabel: 'Bots',
      tooltip: 'Bots 对话模式',
      icon: <antdIcons.MessageOutlined />,
    },
    {
      mode: 'tasks',
      label: '任务清单',
      shortLabel: '任务',
      tooltip: '任务清单（Tasks 聚合模式）',
      icon: <antdIcons.CheckSquareOutlined />,
    },
    {
      mode: 'workspace',
      label: '工作区',
      shortLabel: '工作区',
      tooltip: '工作区文件、锁与记忆',
      icon: <antdIcons.FolderOpenOutlined />,
    },
    {
      mode: 'tutorial',
      label: '架构',
      shortLabel: '架构',
      tooltip: '架构',
      icon: <antdIcons.ApartmentOutlined />,
    },
  ];
  const modeItems = allModeItems.filter((item) => enabledModeSet.has(item.mode));

  let reloadBtnClass = 'jb-rail-btn';
  let reloadTooltip = '整页刷新（拉取最新控制台）';
  if (props.hotUpdatedVersion !== undefined) {
    reloadBtnClass = 'jb-rail-btn jb-rail-btn--hot';
    reloadTooltip = `检测到后端已更新至 v${props.hotUpdatedVersion}，点击整页刷新获取最新版本`;
  }

  const activeThemeDef = themeMod.getThemeDefinition(String(props.themeMode));
  let themeIcon = <antdIcons.MoonOutlined />;
  if (activeThemeDef.scheme === 'light') {
    themeIcon = <antdIcons.SunOutlined />;
  }
  const themeTooltip = `外观主题：${activeThemeDef.label}（点击切换 4 套主题与毛玻璃）`;

  let shellLabel = '独立网页（未接入桌面壳）';
  if (props.shellVersion.length > 0) {
    shellLabel = `v${props.shellVersion}`;
  }
  const versionTooltip = `内核 v${props.kernelVersion} · 壳子 ${shellLabel}`;

  let onlineDotClass = 'jb-status-dot jb-status-dot--err';
  if (props.healthOnline) {
    onlineDotClass = 'jb-status-dot jb-status-dot--ok';
  }

  let railClass = 'jb-rail';
  if (isMainNative) {
    railClass = 'jb-rail jb-rail--native';
  }

  return (
    <nav className={railClass} aria-label="主模式与全局控制导航轨">
      <div className="jb-rail__top">
        {!isMainNative && (
          <antd.Tooltip title={props.healthTooltip} placement="right">
            <div className="jb-rail__brand" data-tour="health-autoreload" aria-label="JimuBots 服务状态">
              <span aria-hidden="true">🤖</span>
              <span className={`jb-rail__health-dot ${onlineDotClass}`} />
            </div>
          </antd.Tooltip>
        )}

        <div className="jb-rail__modes" data-tour="nav-modes" role="tablist" aria-label="主工作模式切换">
          {modeItems.map((entry) => {
            const isActive = props.activeMode === entry.mode;
            const showDot = entry.mode === 'bots' && props.pendingApprovalCount > 0;
            if (entry.mode === 'tutorial') {
              const archFlyoutContent = (
                <archNavMenu.ArchFlyoutMenu
                  isActive={isActive}
                  archSubTab={props.archSubTab}
                  onSelectSubTab={props.onSelectArchSubTab}
                  onCloseMenu={() => setArchMenuOpen(false)}
                />
              );

              return (
                <antd.Popover
                  key={entry.mode}
                  open={archMenuOpen}
                  onOpenChange={setArchMenuOpen}
                  trigger={['hover', 'click']}
                  placement="rightTop"
                  arrow={false}
                  mouseEnterDelay={0.05}
                  mouseLeaveDelay={0.25}
                  styles={{ container: { padding: 0 } }}
                  content={archFlyoutContent}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-haspopup="menu"
                    aria-expanded={archMenuOpen}
                    aria-label="架构"
                    className="jb-rail-mode-btn"
                    data-active={isActive}
                    onClick={() => {
                      props.onSelectMode('tutorial');
                    }}
                  >
                    <span className="jb-rail-mode-btn__icon">{entry.icon}</span>
                    <span className="jb-rail-mode-btn__mobile-label">{entry.shortLabel}</span>
                  </button>
                </antd.Popover>
              );
            }
            let botsUnreadCount = 0;
            if (entry.mode === 'bots') {
              botsUnreadCount = props.unackedReplyCount ?? 0;
            }
            let modeTooltip = entry.tooltip;
            if (botsUnreadCount > 0) {
              modeTooltip = `${entry.tooltip} · 待阅回复 ${String(botsUnreadCount)} 条`;
            }
            return (
              <antd.Tooltip key={entry.mode} title={modeTooltip} placement="right">
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-label={entry.label}
                  className="jb-rail-mode-btn"
                  data-active={isActive}
                  onClick={() => props.onSelectMode(entry.mode)}
                >
                  {botsUnreadCount > 0 && (
                    <antd.Badge count={botsUnreadCount} overflowCount={99} size="small" offset={[4, -2]}>
                      <span className="jb-rail-mode-btn__icon">{entry.icon}</span>
                    </antd.Badge>
                  )}
                  {botsUnreadCount <= 0 && (
                    <antd.Badge dot={showDot} color="#fbbf24" offset={[2, -2]}>
                      <span className="jb-rail-mode-btn__icon">{entry.icon}</span>
                    </antd.Badge>
                  )}
                  <span className="jb-rail-mode-btn__mobile-label">{entry.shortLabel}</span>
                </button>
              </antd.Tooltip>
            );
          })}
        </div>
      </div>

      {/* 图标轨最底部固定操作区：桌面端隐去顶栏已承接的模式/状态/主题/版本，仅保留引导/刷新/设置 */}
      <div className="jb-rail__bottom">
        <antd.Tooltip title="交互式功能引导中心" placement="right">
          <button
            type="button"
            className="jb-rail-btn"
            data-tour="guide-entry"
            aria-label="打开交互式功能引导中心"
            onClick={props.onOpenGuide}
          >
            <antdIcons.QuestionCircleOutlined />
          </button>
        </antd.Tooltip>

        <antd.Tooltip title={reloadTooltip} placement="right">
          <antd.Badge dot={props.hotUpdatedVersion !== undefined} color="#ff4d4f" offset={[-3, 3]}>
            <button
              type="button"
              className={reloadBtnClass}
              aria-label="整页真刷新"
              onClick={props.onReloadPage}
            >
              <antdIcons.ReloadOutlined />
            </button>
          </antd.Badge>
        </antd.Tooltip>

        <div className="jb-rail__tool-group" data-tour="theme-and-settings">
          {!isMainNative && (
            <titleBar.ThemeSwitcherPopover placement="rightBottom">
              <button
                type="button"
                className="jb-rail-btn"
                title={themeTooltip}
                aria-label="切换主题与毛玻璃质感"
              >
                {themeIcon}
              </button>
            </titleBar.ThemeSwitcherPopover>
          )}

          <antd.Tooltip title="设置（用户与访客管理 / 凭证保护 / 外部程序）" placement="right">
            <button
              type="button"
              className="jb-rail-btn"
              aria-label="打开设置抽屉"
              onClick={props.onOpenSettings}
            >
              <antdIcons.SettingOutlined />
            </button>
          </antd.Tooltip>
        </div>

        {!isMainNative && (
          <antd.Tooltip title={versionTooltip} placement="right">
            <span className="jb-rail__version" aria-label={versionTooltip}>
              v{props.kernelVersion}
            </span>
          </antd.Tooltip>
        )}
      </div>
    </nav>
  );
}

/** 手机端极简顶栏模式中文标题查表（遵循 JM003 禁 switch）。 */
const MOBILE_MODE_TITLE_MAP: Readonly<Record<types.PrimaryConsoleMode, string>> = {
  bots: '对话',            /** Bots 对话模式 */
  tasks: '任务',           /** 工作清单模式 */
  workspace: '工作区',     /** Workspace 工作空间 */
  tutorial: '架构',        /** 平台架构视图 */
};

/** 手机端极简 44px 顶栏组件属性。 */
interface MobileHeaderProps {
  readonly activeMode: types.PrimaryConsoleMode;    /** 当前激活的主模式 */
  readonly mobileSettingsActive: boolean;           /** 是否处于底部设置页签 */
  readonly themeMode: types.ChatThemeMode;          /** 当前主题 ID */
  readonly hotUpdatedVersion: string | undefined;   /** 探测到的后端热更新版本号 */
  readonly healthOnline: boolean;                   /** 后端服务是否在线 */
  readonly healthTooltip: string;                   /** 后端健康状态详情 */
  readonly replyAckEnabled?: boolean;               /** 无原生顶栏时在移动端顶栏兜底展示待阅回复按钮 */
  readonly unackedReplyCount?: number;              /** 当前未读 AI 回复条数 */
  readonly onOpenReplyAckDrawer?: () => void;       /** 打开待阅回复抽屉回调 */
  readonly onReloadPage: () => void;                /** 整页刷新回调 */
  readonly onOpenGuide: () => void;                 /** 打开交互式功能引导中心回调 */
}

/**
 * 手机端（<= 768px）极简 44px 顶栏：左侧在线状态点 + 当前模式中文标题，右侧紧凑保留引导/刷新/多主题面板（设置统一由底部 4-Tab 进入）。
 * @param props 组件属性。
 * @returns 手机端顶部标题栏 DOM。
 */
function MobileHeader(props: MobileHeaderProps): react.JSX.Element {
  let modeTitle = MOBILE_MODE_TITLE_MAP[props.activeMode] ?? '对话';
  if (props.mobileSettingsActive) {
    modeTitle = '设置';
  }
  let onlineDotClass = 'jb-status-dot jb-status-dot--err';
  if (props.healthOnline) {
    onlineDotClass = 'jb-status-dot jb-status-dot--ok';
  }
  let reloadBtnClass = 'jb-mobile-header__btn';
  if (props.hotUpdatedVersion !== undefined) {
    reloadBtnClass = 'jb-mobile-header__btn jb-mobile-header__btn--hot';
  }
  const activeThemeDef = themeMod.getThemeDefinition(String(props.themeMode));
  let themeIcon = <antdIcons.MoonOutlined />;
  if (activeThemeDef.scheme === 'light') {
    themeIcon = <antdIcons.SunOutlined />;
  }

  return (
    <header className="jb-mobile-header" aria-label="移动端顶部状态栏">
      <div className="jb-mobile-header__brand" data-tour="health-autoreload" title={props.healthTooltip}>
        <span className={onlineDotClass} />
        <span className="jb-mobile-header__title">{modeTitle}</span>
      </div>

      <div className="jb-mobile-header__actions">
        {props.replyAckEnabled === true && props.onOpenReplyAckDrawer !== undefined && (
          <button
            type="button"
            className="jb-topbar-ack-btn"
            data-has-unread={(props.unackedReplyCount ?? 0) > 0}
            aria-label="打开待阅回复列表"
            onClick={props.onOpenReplyAckDrawer}
          >
            <antdIcons.InboxOutlined />
            <span
              className="jb-topbar-ack-btn__badge"
              data-has-unread={(props.unackedReplyCount ?? 0) > 0}
            >
              {String(props.unackedReplyCount ?? 0)}
            </span>
          </button>
        )}

        <button
          type="button"
          className="jb-mobile-header__btn"
          data-tour="guide-entry"
          aria-label="打开交互式功能引导中心"
          onClick={props.onOpenGuide}
        >
          <antdIcons.QuestionCircleOutlined />
        </button>

        <antd.Badge dot={props.hotUpdatedVersion !== undefined} color="#ff4d4f" offset={[-4, 4]}>
          <button
            type="button"
            className={reloadBtnClass}
            aria-label="刷新页面"
            onClick={props.onReloadPage}
          >
            <antdIcons.ReloadOutlined />
          </button>
        </antd.Badge>

        <span className="jb-mobile-header__tool-group" data-tour="theme-and-settings">
          <titleBar.ThemeSwitcherPopover placement="bottomRight">
            <button
              type="button"
              className="jb-mobile-header__btn"
              aria-label="切换主题与毛玻璃质感"
              title={`当前外观：${activeThemeDef.label}`}
            >
              {themeIcon}
            </button>
          </titleBar.ThemeSwitcherPopover>
        </span>
      </div>
    </header>
  );
}

/** 手机端底部固定 App TabBar 组件属性。 */
interface MobileTabBarProps {
  readonly activeMode: types.PrimaryConsoleMode;                         /** 当前激活的主模式 */
  readonly enabledModes?: readonly types.PrimaryConsoleMode[];           /** 允许展示的主模式导航列表 */
  readonly mobileSettingsActive: boolean;                                /** 是否选中底部「设置」页签 */
  readonly pendingApprovalCount: number;                                 /** 待审批计数（展示小红点） */
  readonly unackedReplyCount?: number;                                   /** 当前待阅未读 AI 回复条数 */
  readonly onSelectMode: (nextMode: types.PrimaryConsoleMode) => void;   /** 切换对话/任务/工作区回调 */
  readonly onSelectSettings: () => void;                                 /** 切换至设置页签回调 */
}

/**
 * 手机端（<= 768px）底部固定 56px App TabBar（含 safe-area-inset-bottom 安全区），
 * 等宽展示「对话 / 任务 / 工作区 / 设置」4 个大拇指一级导航。
 * @param props 组件属性。
 * @returns 底部固定导航栏 DOM。
 */
function MobileTabBar(props: MobileTabBarProps): react.JSX.Element {
  const enabledModeSet = new Set<types.PrimaryConsoleMode>(props.enabledModes ?? consoleCaps.DEFAULT_ENABLED_NAVS);
  const allTabItems: ReadonlyArray<{
    readonly key: 'bots' | 'tasks' | 'workspace' | 'settings';
    readonly label: string;
    readonly icon: react.JSX.Element;
  }> = [
    { key: 'bots', label: '对话', icon: <antdIcons.MessageOutlined /> },
    { key: 'tasks', label: '任务', icon: <antdIcons.CheckSquareOutlined /> },
    { key: 'workspace', label: '工作区', icon: <antdIcons.FolderOpenOutlined /> },
    { key: 'settings', label: '设置', icon: <antdIcons.SettingOutlined /> },
  ];
  const tabItems = allTabItems.filter((item) => item.key === 'settings' || enabledModeSet.has(item.key));

  return (
    <nav className="jb-mobile-tabbar" data-tour="nav-modes" role="tablist" aria-label="底部主导航栏">
      {tabItems.map((tabEntry) => {
        let isActive = !props.mobileSettingsActive && props.activeMode === tabEntry.key;
        if (tabEntry.key === 'settings') {
          isActive = props.mobileSettingsActive;
        }
        const showApprovalDot = tabEntry.key === 'bots' && props.pendingApprovalCount > 0;
        let botsUnreadCount = 0;
        if (tabEntry.key === 'bots') {
          botsUnreadCount = props.unackedReplyCount ?? 0;
        }
        return (
          <button
            key={tabEntry.key}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-label={tabEntry.label}
            className="jb-mobile-tabbar__item"
            data-active={isActive}
            onClick={() => {
              if (tabEntry.key === 'settings') {
                props.onSelectSettings();
                return;
              }
              props.onSelectMode(tabEntry.key);
            }}
          >
            {botsUnreadCount > 0 && (
              <antd.Badge count={botsUnreadCount} overflowCount={99} size="small" offset={[4, -2]}>
                <span className="jb-mobile-tabbar__icon">{tabEntry.icon}</span>
              </antd.Badge>
            )}
            {botsUnreadCount <= 0 && (
              <antd.Badge dot={showApprovalDot} color="#ff4d4f" offset={[2, -2]}>
                <span className="jb-mobile-tabbar__icon">{tabEntry.icon}</span>
              </antd.Badge>
            )}
            <span className="jb-mobile-tabbar__label">{tabEntry.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

/** 主界面内层容器属性。 */
interface ChatConsoleBodyProps {
  readonly themeMode: types.ChatThemeMode;                 /** 当前主题标识 */
}

/**
 * JimuBots 三模式聚合主控制台内层主体（运行在 AntD App 上下文内以使用 message 提示）。
 * @param props 组件属性。
 * @returns 左侧固定图标轨 + 3 模式独立主工作区界面。
 */
function ChatConsoleBody(props: ChatConsoleBodyProps): react.JSX.Element {
  //M 1. 主模式切换、独立工作台探测、服务端健康状态、动态版本热更新感知、机器人名单与托管程序列表。
  const { message } = antd.App.useApp();
  const standaloneWorkbench = react.useMemo<boolean>(() => detectStandaloneWorkbenchMode(), []);
  const [activeMode, setActiveMode] = react.useState<types.PrimaryConsoleMode>(() => {
    if (standaloneWorkbench) return 'tasks';

    return readStoredActiveMode();
  });
  const [healthStatus, setHealthStatus] = react.useState<types.HealthResponse | undefined>(undefined);
  const consoleCapabilities = react.useMemo(
    () => consoleCaps.parseConsoleCapabilities(healthStatus),
    [healthStatus],
  );
  const capabilitiesRef = react.useRef<consoleCaps.ConsoleCapabilities>(consoleCapabilities);
  capabilitiesRef.current = consoleCapabilities;

  react.useEffect(() => {
    if (healthStatus === undefined) return;
    if (consoleCapabilities.enabledNavs.includes(activeMode)) return;

    const fallbackMode = consoleCapabilities.enabledNavs[0] ?? 'bots';
    setActiveMode(fallbackMode);
  }, [healthStatus, consoleCapabilities.enabledNavs, activeMode]);
  const [healthOnline, setHealthOnline] = react.useState<boolean>(true);
  const loadedAppVersionRef = react.useRef<string | undefined>(undefined);
  const [hotUpdatedVersion, setHotUpdatedVersion] = react.useState<string | undefined>(undefined);
  const [tasksDirty, setTasksDirty] = react.useState<boolean>(false);
  const [mobileTaskDetailOpen, setMobileTaskDetailOpen] = react.useState<boolean>(false);
  const [flushingForReload, setFlushingForReload] = react.useState<boolean>(false);
  const tasksFlushSaveRef = react.useRef<tasksView.FlushTasksSaveFn | null>(null);
  const autoReloadScheduledRef = react.useRef<boolean>(false);
  const autoReloadTimerRef = react.useRef<number | undefined>(undefined);
  const [botList, setBotList] = react.useState<types.BotProfile[]>([]);
  const [botAvatarMap, setBotAvatarMap] = react.useState<Record<string, string>>(() =>
    api.loadBotAvatarMap(),
  );
  const [loadingBots, setLoadingBots] = react.useState<boolean>(true);
  const [selectedBotId, setSelectedBotId] = react.useState<string>(() => api.getSavedBotId());
  const userExplicitlySelectedBotRef = react.useRef<boolean>(false);
  const [programList, setProgramList] = react.useState<types.ProgramSnapshot[]>([]);
  const [controllingProgramKey, setControllingProgramKey] = react.useState<string | undefined>(undefined);
  const [workspaceList, setWorkspaceList] = react.useState<types.WorkspaceProfile[]>([]);
  const [contextPanelOpen, setContextPanelOpen] = react.useState<boolean>(() =>
    contextPanel.readInitialContextPanelOpen(),
  );
  const [activeContextTab, setActiveContextTab] = react.useState<contextPanel.VisibleContextTab>('sessions');
  const [contextPanelTabReq, setContextPanelTabReq] = react.useState<
    { readonly tab: contextPanel.ContextPanelTab; readonly seq: number } | undefined
  >(undefined);
  const [contextSummaryCounts, setContextSummaryCounts] = react.useState<contextPanel.ContextPanelSummaryCounts>({
    subSessionCount: 0,
    runningSubSessionCount: 0,
    relatedTaskCount: 0,
  });
  const [spokeImportOpen, setSpokeImportOpen] = react.useState<boolean>(false);
  const [peerNodeInitialTab, setPeerNodeInitialTab] = react.useState<'spoke' | 'hub'>('spoke');
  const [switcherOpen, setSwitcherOpen] = react.useState<boolean>(false);
  const [mobileSessionsDrawerOpen, setMobileSessionsDrawerOpen] = react.useState<boolean>(false);
  const [hiddenSessionIds, setHiddenSessionIds] = react.useState<Set<string>>(() =>
    sessionModel.loadHiddenSessionIds(),
  );
  const [lastSessionByBot, setLastSessionByBot] = react.useState<Record<string, string>>(() =>
    sessionModel.loadLastSessionByBot(),
  );
  const [newSessionNoticeByBot, setNewSessionNoticeByBot] = react.useState<Record<string, string>>({});
  const [subSessionCrumb, setSubSessionCrumb] = react.useState<
    { readonly parentSessionId: string; readonly parentTitle: string } | undefined
  >(undefined);
  const [relayClockNowMs, setRelayClockNowMs] = react.useState<number>(() => Date.now());
  const [mobileChatOpen, setMobileChatOpen] = react.useState<boolean>(false);
  const [mobileSettingsActive, setMobileSettingsActive] = react.useState<boolean>(false);
  const [tasksSubTab, setTasksSubTab] = react.useState<'ctlist' | 'decisions' | 'pool'>('ctlist');
  const [tasksCtlistMounted, setTasksCtlistMounted] = react.useState<boolean>(() => activeMode === 'tasks');
  const [archSubTab, setArchSubTab] = react.useState<'causal' | 'skeleton' | 'tutorial'>('causal');
  const [modelsHealth, setModelsHealth] = react.useState<types.ModelsHealthSnapshot | undefined>(undefined);
  const [loadingModelsHealth, setLoadingModelsHealth] = react.useState<boolean>(false);

  //M 2. Bots 对话模式：当前激活会话与本地/服务端合并的最近会话历史状态。
  const [recentSessions, setRecentSessions] = react.useState<types.LocalSessionSummary[]>(() => {
    const initialHidden = sessionModel.loadHiddenSessionIds();
    return api.loadLocalSessionList().filter((entry) => {
      const cleanId = entry.id.trim().toLowerCase();
      return entry.kind !== 'guest' && !cleanId.startsWith('peer_') && !initialHidden.has(entry.id);
    });
  });
  const [loadingServerSessions, setLoadingServerSessions] = react.useState<boolean>(false);
  const [serverSessionsInitialized, setServerSessionsInitialized] = react.useState<boolean>(false);
  const [activeSessionId, setActiveSessionId] = react.useState<string | undefined>(undefined);
  const [activeSessionBotId, setActiveSessionBotId] = react.useState<string | undefined>(undefined);
  const [activeTranscript, setActiveTranscript] = react.useState<readonly types.SessionMessage[]>([]);
  const [activeSessionState, setActiveSessionState] = react.useState<types.SessionState>('idle');
  const [activeSteps, setActiveSteps] = react.useState<number>(0);
  const [activeMeta, setActiveMeta] = react.useState<Record<string, unknown>>({});
  const [activeReply, setActiveReply] = react.useState<string>('');
  const [activeSessionBotLabel, setActiveSessionBotLabel] = react.useState<string | undefined>(undefined);
  const [activeSessionModelLabel, setActiveSessionModelLabel] = react.useState<string | undefined>(undefined);
  const [activeSessionWorkspace, setActiveSessionWorkspace] = react.useState<string | undefined>(undefined);
  const [activeSessionKind, setActiveSessionKind] = react.useState<types.BotSessionKind>('front');
  const [activeSessionChannel, setActiveSessionChannel] = react.useState<string | undefined>(undefined);
  const [activeOriginSessionId, setActiveOriginSessionId] = react.useState<string>('');
  const [activeForkFromNodeId, setActiveForkFromNodeId] = react.useState<string>('');
  const [activeTaskId, setActiveTaskId] = react.useState<string>('');
  const [activeLiveStep, setActiveLiveStep] = react.useState<string | undefined>(undefined);

  //M 2.5 多渠道统一流实时同步与跨 Bot 隔离所需的最新状态 Ref（防闭包陈旧与跨 Bot 竞态写入）。
  const userExplicitNewSessionRef = react.useRef<boolean>(false);
  const autoOpenedInitialSessionRef = react.useRef<boolean>(false);
  const recentSessionsRef = react.useRef<readonly types.LocalSessionSummary[]>(recentSessions);
  const hiddenSessionIdsRef = react.useRef<Set<string>>(hiddenSessionIds);
  const lastSessionByBotRef = react.useRef<Record<string, string>>(lastSessionByBot);
  const activeTranscriptRef = react.useRef<readonly types.SessionMessage[]>(activeTranscript);
  const activeSessionSnapshotRef = react.useRef<ActiveSessionSyncSnapshot | undefined>(undefined);
  const activeSessionBotIdRef = react.useRef<string | undefined>(undefined);
  const loadingSessionRef = react.useRef<boolean>(false);
  const botSessionFetchAbortRef = react.useRef<AbortController | null>(null);
  const botListRef = react.useRef<readonly types.BotProfile[]>(botList);
  const selectedBotRef = react.useRef<types.BotProfile | undefined>(undefined);

  recentSessionsRef.current = recentSessions;
  hiddenSessionIdsRef.current = hiddenSessionIds;
  lastSessionByBotRef.current = lastSessionByBot;
  activeTranscriptRef.current = activeTranscript;
  botListRef.current = botList;

  //M 3. 底部 Tiptap 输入框句柄、模型覆盖选择、乐观连发气泡队列、消息流虚拟列表控制与抽屉/弹窗开关状态。
  const tiptapComposerRef = react.useRef<tiptapComposer.TiptapComposerHandle | null>(null);
  const [quotedMessage, setQuotedMessage] = react.useState<replyQuoteBar.QuotedMessageRef | null>(null);
  const attentionCtrlRef = react.useRef<desktopAttention.DesktopAttentionController | null>(null);
  const autoAckCtrlRef = react.useRef<replyAutoAck.ReplyAutoAckController | null>(null);
  const refreshUnackedRepliesRef = react.useRef<
    (opts?: { readonly silent?: boolean; readonly sessionId?: string }) => Promise<void>
  >(async () => undefined);
  const [selectedModel, setSelectedModel] = react.useState<string>('');

  /** 选中一条历史消息作为引用回复对象并立即聚焦底部输入框（#414）。 */
  const handleQuoteMessage = react.useCallback((target: replyQuoteBar.QuotedMessageRef): void => {
    const cleanedPreview = replyQuoteBar.extractQuotePreview(target.preview);
    if (cleanedPreview.length === 0) return;

    setQuotedMessage({
      id: target.id,
      senderLabel: target.senderLabel,
      preview: cleanedPreview,
    });
    tiptapComposerRef.current?.focus();
  }, []);
  const [submittingPostCount, setSubmittingPostCount] = react.useState<number>(0);
  const [pendingUserMessages, setPendingUserMessages] = react.useState<readonly PendingUserMessageItem[]>([]);
  const pendingUserMessagesRef = react.useRef<readonly PendingUserMessageItem[]>([]);
  const pendingBaselineUserCountRef = react.useRef<number>(0);
  const pendingMsgSeqRef = react.useRef<number>(0);
  const sendPostChainRef = react.useRef<Promise<void>>(Promise.resolve());
  const sseWatchSessionIdRef = react.useRef<string | undefined>(undefined);
  const quickSyncTimerRef = react.useRef<number | undefined>(undefined);
  const [lightboxImage, setLightboxImage] = react.useState<types.LightboxImagePreview | undefined>(undefined);
  const [loadingSession, setLoadingSession] = react.useState<boolean>(false);
  const sseAbortRef = react.useRef<AbortController | null>(null);
  const sessionLoadSeqRef = react.useRef<number>(0);
  pendingUserMessagesRef.current = pendingUserMessages;

  const activeRelayPending = react.useMemo(() => {
    return api.parseRelayPendingMeta(activeMeta.relayPending);
  }, [activeMeta]);
  const activeRelayPendingRef = react.useRef<types.RelayPendingMeta | undefined>(activeRelayPending);
  activeRelayPendingRef.current = activeRelayPending;

  const activeSessionPendingBubbles = react.useMemo(() => {
    if (activeSessionId === undefined) return [];

    return pendingUserMessages.filter((item) => item.sessionId === activeSessionId);
  }, [pendingUserMessages, activeSessionId]);

  const runState = react.useMemo(() => {
    return sessionModel.deriveSessionRunState({
      sessionState: activeSessionState,
      relayPending: activeRelayPending,
      activePending: activeSessionPendingBubbles,
      submittingPostCount,
      nowMs: relayClockNowMs,
    });
  }, [activeSessionState, activeRelayPending, activeSessionPendingBubbles, submittingPostCount, relayClockNowMs]);

  react.useEffect(() => {
    if (runState.kind !== 'relay_dispatched') return undefined;

    setRelayClockNowMs(Date.now());
    const timer = window.setInterval(() => {
      setRelayClockNowMs(Date.now());
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [runState.kind]);

  const hasActiveInternalRun = runState.blocksHotReload;
  const isInternalLlmRunning = runState.canStop;

  /** 安全接收右侧工作台汇总计数（useCallback + 字段等值比对，严防渲染死循环）。 */
  const handleContextSummaryCounts = react.useCallback(
    (nextCounts: contextPanel.ContextPanelSummaryCounts): void => {
      setContextSummaryCounts((prevCounts) => {
        if (
          prevCounts.subSessionCount === nextCounts.subSessionCount
          && prevCounts.runningSubSessionCount === nextCounts.runningSubSessionCount
          && prevCounts.relatedTaskCount === nextCounts.relatedTaskCount
        ) {
          return prevCounts;
        }
        return nextCounts;
      });
    },
    [],
  );

  const [mobileNavOpen, setMobileNavOpen] = react.useState<boolean>(false);
  const [authChecked, setAuthChecked] = react.useState<boolean>(false);
  const [authRequired, setAuthRequired] = react.useState<boolean>(false);
  const [authGateResetSeq, setAuthGateResetSeq] = react.useState<number>(0);
  const [verifyingGateToken, setVerifyingGateToken] = react.useState<boolean>(false);
  const [tokenModalOpen, setTokenModalOpen] = react.useState<boolean>(false);
  const [tokenModalDefaultTab, setTokenModalDefaultTab] = react.useState<'password' | 'token'>('password');
  const [tokenModalHint, setTokenModalHint] = react.useState<string>(
    '请输入账号与密码登录 JimuBots；若需使用静态访问令牌，可切换至「🔑 令牌登录」：',
  );
  const [hasSavedToken, setHasSavedToken] = react.useState<boolean>(() => api.getSavedAuthToken().length > 0);
  const [authMe, setAuthMe] = react.useState<types.AuthMeResponse | undefined>(undefined);
  const [loadingAuthMe, setLoadingAuthMe] = react.useState<boolean>(false);
  const [managedUsers, setManagedUsers] = react.useState<types.AuthUserProfile[]>([]);
  const [loadingManagedUsers, setLoadingManagedUsers] = react.useState<boolean>(false);
  const [managedUsersError, setManagedUsersError] = react.useState<string | undefined>(undefined);
  const [tasksRefreshNonce, setTasksRefreshNonce] = react.useState<number>(0);

  //M 3.5 交互式引导目录抽屉与 antd.Tour 聚光灯控制状态。
  const [guideHubOpen, setGuideHubOpen] = react.useState<boolean>(false);
  const [completedGuideIds, setCompletedGuideIds] = react.useState<string[]>(() =>
    guideData.loadCompletedGuideIds(),
  );
  const [activeGuideTour, setActiveGuideTour] = react.useState<
    interactiveGuide.ActiveGuideTourState | undefined
  >(undefined);
  const guideSeqRef = react.useRef<number>(0);
  const [tasksGuideCmd, setTasksGuideCmd] = react.useState<tasksView.TasksGuideFocusCommand | undefined>(
    undefined,
  );
  const [wsGuideTabCmd, setWsGuideTabCmd] = react.useState<
    workspaceView.WorkspaceGuideTabCommand | undefined
  >(undefined);
  const [tutGuideTabReq, setTutGuideTabReq] = react.useState<tutorialView.TutorialTabRequest | undefined>(
    undefined,
  );
  const openSettingsDrawerRef = react.useRef<() => void>(() => undefined);
  const guidePrefsMutationRef = react.useRef<number>(0);

  const [settingsOpen, setSettingsOpen] = react.useState<boolean>(false);
  const [peerNodeModalOpen, setPeerNodeModalOpen] = react.useState<boolean>(false);
  const [settingsData, setSettingsData] = react.useState<Record<string, unknown> | undefined>(undefined);
  const [loadingSettings, setLoadingSettings] = react.useState<boolean>(false);
  const [reloadingSettings, setReloadingSettings] = react.useState<boolean>(false);

  //M 3.6 「待阅回复」可配置未读确认与已读勾选状态（默认关闭，开启后零遗漏汇聚内部 Bot 与外部 AI 回复）。
  const [replyAckEnabled, setReplyAckEnabled] = react.useState<boolean>(false);
  const [togglingReplyAck, setTogglingReplyAck] = react.useState<boolean>(false);
  const [replyAckDrawerOpen, setReplyAckDrawerOpen] = react.useState<boolean>(false);
  const [unackedReplies, setUnackedReplies] = react.useState<readonly types.UnackedReplyItem[]>([]);
  const [unackedTotalCount, setUnackedTotalCount] = react.useState<number>(0);
  const [activeSessionReplyAcks, setActiveSessionReplyAcks] = react.useState<
    readonly types.SessionReplyAckRef[]
  >([]);
  const [loadingUnackedReplies, setLoadingUnackedReplies] = react.useState<boolean>(false);
  const ackingMessageId: string | undefined = undefined;
  const [ackingAllReplies, setAckingAllReplies] = react.useState<boolean>(false);
  const [replyAckError, setReplyAckError] = react.useState<string | undefined>(undefined);
  const replyAckEnabledRef = react.useRef<boolean>(false);
  replyAckEnabledRef.current = replyAckEnabled;
  const unackedRepliesRef = react.useRef<readonly types.UnackedReplyItem[]>([]);
  unackedRepliesRef.current = unackedReplies;
  const unackedTotalCountRef = react.useRef<number>(0);
  unackedTotalCountRef.current = unackedTotalCount;
  const activeSessionReplyAcksRef = react.useRef<readonly types.SessionReplyAckRef[]>([]);
  activeSessionReplyAcksRef.current = activeSessionReplyAcks;
  const pendingOptimisticAckIdsRef = react.useRef<Set<string>>(new Set());
  const replyAckFetchSeqRef = react.useRef<number>(0);
  const pendingJumpTargetRef = react.useRef<replyAckDrawer.JumpToReplyTarget | undefined>(undefined);
  const pendingJumpLoadedSessionRef = react.useRef<string | undefined>(undefined);
  const pendingJumpTimerRef = react.useRef<number | undefined>(undefined);
  const correctiveJumpTimerRef = react.useRef<number | undefined>(undefined);
  const [jumpTriggerSeq, setJumpTriggerSeq] = react.useState<number>(0);
  const [flashingTurnId, setFlashingTurnId] = react.useState<string | undefined>(undefined);
  const flashTimerRef = react.useRef<number | undefined>(undefined);
  const [activeReplyAckMessageId, setActiveReplyAckMessageId] = react.useState<string | undefined>(undefined);

  //M 4. 右侧事件轨迹页签（trace）、向前翻页游标、管理员存储统计与 snapshots 内存缓存状态。
  const [traceOnlyKeyVars, setTraceOnlyKeyVars] = react.useState<boolean>(false);
  const [traceEvents, setTraceEvents] = react.useState<types.TraceEventItem[]>([]);
  const [traceLatestSeq, setTraceLatestSeq] = react.useState<number>(0);
  const [traceHasMore, setTraceHasMore] = react.useState<boolean>(false);
  const [traceOldestSeq, setTraceOldestSeq] = react.useState<number | null>(null);
  const [loadingOlderTrace, setLoadingOlderTrace] = react.useState<boolean>(false);
  const [tracePluginAvailable, setTracePluginAvailable] = react.useState<boolean>(true);
  const [traceDebugEnabled, setTraceDebugEnabled] = react.useState<boolean>(false);
  const [pendingNewSessionTraceEnabled, setPendingNewSessionTraceEnabled] = react.useState<boolean>(false);
  const [traceRecordMode, setTraceRecordMode] = react.useState<types.TraceRecordMode>('on_demand');
  const [togglingTraceDebugMode, setTogglingTraceDebugMode] = react.useState<boolean>(false);
  const [exportingSessionMd, setExportingSessionMd] = react.useState<boolean>(false);
  const exportSessionAbortRef = react.useRef<AbortController | null>(null);
  react.useEffect(() => {
    return () => {
      exportSessionAbortRef.current?.abort();
    };
  }, []);
  const [clearingTrace, setClearingTrace] = react.useState<boolean>(false);
  const [loadingTrace, setLoadingTrace] = react.useState<boolean>(false);
  const [traceError, setTraceError] = react.useState<string | undefined>(undefined);
  const [traceRefreshNonce, setTraceRefreshNonce] = react.useState<number>(0);
  const [traceStats, setTraceStats] = react.useState<types.TraceStorageStats | undefined>(undefined);
  const [loadingTraceStats, setLoadingTraceStats] = react.useState<boolean>(false);
  const [traceStatsAvailable, setTraceStatsAvailable] = react.useState<boolean>(true);
  const [traceStatsForbidden, setTraceStatsForbidden] = react.useState<boolean>(false);
  const [traceStatsError, setTraceStatsError] = react.useState<string | undefined>(undefined);
  const [pruningTraceStorage, setPruningTraceStorage] = react.useState<boolean>(false);
  const [blobCache, setBlobCache] = react.useState<Map<string, types.TraceBlobRecord>>(() => new Map());
  const [loadingBlobHashes, setLoadingBlobHashes] = react.useState<Set<string>>(() => new Set());
  const [blobErrors, setBlobErrors] = react.useState<Map<string, string>>(() => new Map());
  const [expandedBlobHashes, setExpandedBlobHashes] = react.useState<Set<string>>(() => new Set());
  const blobCacheRef = react.useRef<Map<string, types.TraceBlobRecord>>(new Map());
  const loadingBlobHashesRef = react.useRef<Set<string>>(new Set());
  const activeSessionIdRef = react.useRef<string | undefined>(undefined);
  const traceOnlyKeyVarsRef = react.useRef<boolean>(false);
  const highestTraceSeqRef = react.useRef<number>(0);
  const traceOldestSeqRef = react.useRef<number | null>(null);
  const traceHasMoreRef = react.useRef<boolean>(false);
  const loadingOlderTraceRef = react.useRef<boolean>(false);
  const traceFetchAbortRef = react.useRef<AbortController | null>(null);
  const traceFetchSeqRef = react.useRef<number>(0);
  const traceModeEpochRef = react.useRef<number>(0);
  const traceEventsRef = react.useRef<readonly types.TraceEventItem[]>(traceEvents);
  const traceLoadedContextRef = react.useRef<{ readonly sessionId: string; readonly onlyKeyVars: boolean } | null>(
    null,
  );
  const lastTraceEffectKeyRef = react.useRef<{
    readonly sessionId: string | undefined;
    readonly onlyKeyVars: boolean;
    readonly nonce: number;
  }>({
    sessionId: undefined,
    onlyKeyVars: false,
    nonce: 0,
  });
  const pendingNewSessionTraceEnabledRef = react.useRef<boolean>(false);

  activeSessionIdRef.current = activeSessionId;
  traceOnlyKeyVarsRef.current = traceOnlyKeyVars;
  traceOldestSeqRef.current = traceOldestSeq;
  traceHasMoreRef.current = traceHasMore;
  loadingOlderTraceRef.current = loadingOlderTrace;
  traceEventsRef.current = traceEvents;
  pendingNewSessionTraceEnabledRef.current = pendingNewSessionTraceEnabled;

  //M 5. 右侧人工审批队列页签（approval）状态、节点级审批模式与备注草稿。
  const [approvalList, setApprovalList] = react.useState<types.ApprovalRecord[]>([]);
  const [approvalPluginAvailable, setApprovalPluginAvailable] = react.useState<boolean>(true);
  const [approvalMode, setApprovalMode] = react.useState<types.ApprovalMode>('manual');
  const [approvalSettingsAvailable, setApprovalSettingsAvailable] = react.useState<boolean>(false);
  const [updatingApprovalMode, setUpdatingApprovalMode] = react.useState<boolean>(false);
  const [loadingApprovals, setLoadingApprovals] = react.useState<boolean>(false);
  const [approvalError, setApprovalError] = react.useState<string | undefined>(undefined);
  const [approvalStatusFilter, setApprovalStatusFilter] = react.useState<'all' | 'pending'>('all');
  const [approvalNoteDrafts, setApprovalNoteDrafts] = react.useState<Map<string, string>>(() => new Map());
  const [decidingApprovalId, setDecidingApprovalId] = react.useState<string | undefined>(undefined);
  const approvalAuthBlockedRef = react.useRef<boolean>(false);

  const isCompactViewport = useIsCompactViewport();
  const canDockReplyAckDesktop = useCanDockReplyAckDesktop(isCompactViewport);
  const workspaceRef = react.useRef<HTMLDivElement | null>(null);
  const fourCol = resizableColumns.useFourColumnResize({
    workspaceRef,
    rightPanelOpen: contextPanelOpen,
    isCompactViewport,
  });
  const chatVirtuosoRef = react.useRef<virtuoso.VirtuosoHandle | null>(null);
  const atBottomRef = react.useRef<boolean>(true);
  const [showScrollToBottom, setShowScrollToBottom] = react.useState<boolean>(false);
  const [chatListInstanceKey, setChatListInstanceKey] = react.useState<number>(0);

  /** 切换主模式（独立工作台模式不污染主控台 localStorage 记忆），同时收起移动端设置页与抽屉。 */
  const handleSelectPrimaryMode = react.useCallback(
    (nextMode: types.PrimaryConsoleMode): void => {
      let resolvedMode = nextMode;
      if (!capabilitiesRef.current.enabledNavs.includes(nextMode)) {
        resolvedMode = capabilitiesRef.current.enabledNavs[0] ?? 'bots';
      }
      setMobileSettingsActive(false);
      setActiveMode(resolvedMode);
      if (!standaloneWorkbench) {
        persistActiveMode(resolvedMode);
      }
      setMobileNavOpen(false);
    },
    [standaloneWorkbench],
  );

  /** 执行浏览器/桌面壳整页强制刷新，刷新前将未发草稿写入 localStorage 防丢字。 */
  const handleForceReloadPage = react.useCallback((): void => {
    tiptapComposerRef.current?.flushDraft();
    window.location.reload();
  }, []);

  /** 主动触发一次立即保存（任务脏改动落库 + 未发草稿落盘），保存成功后立即刷新页面。 */
  const handleSaveAndReloadNow = react.useCallback(async (): Promise<void> => {
    if (flushingForReload) return;

    setFlushingForReload(true);
    try {
      tiptapComposerRef.current?.flushDraft();
      let saveSucceeded = true;
      if (tasksFlushSaveRef.current !== null) {
        saveSucceeded = await tasksFlushSaveRef.current();
      }
      if (!saveSucceeded) {
        void message.error('当前任务保存失败，已暂缓刷新以防止丢字，请重试');
        return;
      }
      autoReloadScheduledRef.current = true;
      window.location.reload();
    } finally {
      setFlushingForReload(false);
    }
  }, [flushingForReload, message]);

  /** 拉取后端健康探针状态，并比对首次加载的内存版本感知后端升级。 */
  const refreshHealth = react.useCallback(async (): Promise<void> => {
    try {
      const healthResponse = await api.fetchHealth();
      setHealthStatus(healthResponse);
      setHealthOnline(healthResponse.ok);

      const cleanVersion = healthResponse.version.trim().replace(/^v/iu, '');
      if (cleanVersion.length > 0) {
        if (loadedAppVersionRef.current === undefined) {
          loadedAppVersionRef.current = cleanVersion;
        }
        if (loadedAppVersionRef.current !== cleanVersion) {
          setHotUpdatedVersion(cleanVersion);
        }
      }
    } catch {
      setHealthOnline(false);
    }
  }, []);

  //M 初始化桌面端新回复标题闪烁/任务栏提醒控制器（#413）与待阅自动已读控制器（#417）。
  react.useEffect(() => {
    const attentionCtrl = desktopAttention.createDesktopAttentionController({
      getAuthToken: api.getSavedAuthToken,
    });
    const autoAckCtrl = replyAutoAck.createReplyAutoAckController({
      isWindowActive: () => !attentionCtrl.isBackgrounded(),
      onAckSession: async (targetSid) => {
        await api.ackAllReplies({ sessionId: targetSid });
        await refreshUnackedRepliesRef.current({ silent: true, sessionId: activeSessionIdRef.current });
      },
    });
    attentionCtrlRef.current = attentionCtrl;
    autoAckCtrlRef.current = autoAckCtrl;
    return () => {
      attentionCtrl.dispose();
      autoAckCtrl.dispose();
      attentionCtrlRef.current = null;
      autoAckCtrlRef.current = null;
    };
  }, []);

  //M 同步页面标题（独立工作台固定标题，主控台动态拼接后端版本号），配合 #413 闪烁控制器保留真实原标题。
  react.useEffect(() => {
    if (typeof document === 'undefined') return;

    if (standaloneWorkbench) {
      const nextTitle = 'JimuBots · 工作清单总控台';
      if (attentionCtrlRef.current !== null) {
        attentionCtrlRef.current.setBaseTitle(nextTitle);
        return;
      }
      document.title = nextTitle;
      return;
    }
    if (healthStatus !== undefined && healthStatus.version.trim().length > 0) {
      const cleanVersion = healthStatus.version.trim().replace(/^v/iu, '');
      const nextTitle = `JimuBots v${cleanVersion} · 智能对话控制台`;
      if (attentionCtrlRef.current !== null) {
        attentionCtrlRef.current.setBaseTitle(nextTitle);
        return;
      }
      document.title = nextTitle;
    }
  }, [healthStatus, standaloneWorkbench]);

  //M 安全自动刷新状态机：后台版本升级且前台干净空闲时，1.5 秒轻提示后自动刷新；有未落盘状态时绝不打断。
  react.useEffect(() => {
    if (hotUpdatedVersion === undefined) return;

    const decision = api.evaluateAutoReloadDecision({
      loadedVersion: loadedAppVersionRef.current,
      latestVersion: hotUpdatedVersion,
      sending: hasActiveInternalRun,
      tasksDirty,
      reloadScheduled: autoReloadScheduledRef.current,
    });
    if (decision !== 'reload_now') return;

    autoReloadScheduledRef.current = true;
    tiptapComposerRef.current?.flushDraft();
    if (tasksFlushSaveRef.current !== null) {
      void tasksFlushSaveRef.current();
    }
    void message.info({
      key: 'jimubots-hot-update-notice',
      duration: 2,
      content: `检测到后台已升级至 v${hotUpdatedVersion}，正在自动刷新页面…`,
    });
    autoReloadTimerRef.current = window.setTimeout(() => {
      window.location.reload();
    }, AUTO_RELOAD_DELAY_MS);
  }, [hotUpdatedVersion, hasActiveInternalRun, tasksDirty, message]);

  //M 卸载时清理尚未执行的自动刷新定时器。
  react.useEffect(() => {
    return () => {
      if (autoReloadTimerRef.current !== undefined) {
        window.clearTimeout(autoReloadTimerRef.current);
        autoReloadTimerRef.current = undefined;
      }
    };
  }, []);

  //M 首次进入任务清单或待拍板子视图时惰性挂载 CTList iframe，切走保留现场零闪烁。
  react.useEffect(() => {
    if (activeMode === 'tasks' && tasksSubTab !== 'pool') {
      setTasksCtlistMounted(true);
    }
  }, [activeMode, tasksSubTab]);

  /** 拉取动态机器人清单并返回最新列表（供 Spoke 导入闭环做精确 diff）。 */
  const reloadBotList = react.useCallback(async (): Promise<readonly types.BotProfile[] | undefined> => {
    setLoadingBots(true);
    try {
      const fetchedBots = await api.fetchBots();
      botListRef.current = fetchedBots;
      setBotList(fetchedBots);
      setSelectedBotId((currentBotId) => {
        const nextBotId = botSelectionHelpers.resolvePreferredBotId({
          currentBotId,
          bots: fetchedBots,
          allowAutoSwitchToRemote: !userExplicitlySelectedBotRef.current,
        });
        if (nextBotId.length > 0 && nextBotId !== currentBotId) {
          api.saveSelectedBotId(nextBotId);
        }
        return nextBotId;
      });
      return fetchedBots;
    } catch (botsError: unknown) {
      //G 401 未鉴权时已由全屏登录门户接管，不再弹出红色「加载机器人列表失败」干扰提示。
      if (botsError instanceof api.JimuApiError && botsError.statusCode === 401) return undefined;

      void message.error(`加载机器人列表失败：${sharedUi.getReadableError(botsError)}`);
      return undefined;
    } finally {
      setLoadingBots(false);
    }
  }, [message]);

  /** 拉取动态机器人清单（Promise<void> 薄包装，兼容各处回调签名）。 */
  const refreshBots = react.useCallback(async (): Promise<void> => {
    await reloadBotList();
  }, [reloadBotList]);

  /** 按需拉取指定 Bot 的持久化会话列表（避免冷门 Bot 被全局 50/100 截断挤出），切 Bot 时自动 abort 旧请求。 */
  const fetchSessionsForBot = react.useCallback(
    async (botId: string): Promise<readonly types.LocalSessionSummary[]> => {
      const cleanBotId = botId.trim();
      if (cleanBotId.length === 0) return recentSessionsRef.current;

      botSessionFetchAbortRef.current?.abort();
      const controller = new AbortController();
      botSessionFetchAbortRef.current = controller;
      setLoadingServerSessions(true);
      try {
        const serverRes = await api.fetchServerSessions({
          botId: cleanBotId,
          limit: 50,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return recentSessionsRef.current;

        if (!serverRes.available || serverRes.sessions.length === 0) {
          return recentSessionsRef.current;
        }

        const merged = sessionModel.mergeLocalAndServerSessions(
          recentSessionsRef.current,
          serverRes.sessions,
          hiddenSessionIdsRef.current,
        );
        if (!sessionModel.areSessionSummaryListsEqual(recentSessionsRef.current, merged)) {
          recentSessionsRef.current = merged;
          setRecentSessions(merged);
          api.saveLocalSessionList(merged);
        }
        return merged;
      } catch {
        return recentSessionsRef.current;
      } finally {
        if (botSessionFetchAbortRef.current === controller) {
          botSessionFetchAbortRef.current = null;
          setLoadingServerSessions(false);
        }
      }
    },
    [],
  );

  /** 拉取服务端持久化会话摘要（GET ./api/sessions）并与本地缓存去重合并，支持跨设备查看桌面/飞书/蜂群会话。 */
  const refreshServerSessions = react.useCallback(async (): Promise<void> => {
    setLoadingServerSessions(true);
    try {
      const serverRes = await api.fetchServerSessions({ limit: 100 });
      if (!serverRes.available || serverRes.sessions.length === 0) return;

      setRecentSessions((prevList) => {
        const merged = sessionModel.mergeLocalAndServerSessions(
          prevList,
          serverRes.sessions,
          hiddenSessionIdsRef.current,
        );
        if (sessionModel.areSessionSummaryListsEqual(prevList, merged)) return prevList;

        recentSessionsRef.current = merged;
        api.saveLocalSessionList(merged);
        return merged;
      });
    } catch {
      //G 拉取服务端会话列表失败时静默保留本地缓存，避免阻断主界面使用。
    } finally {
      setLoadingServerSessions(false);
      setServerSessionsInitialized(true);
    }
  }, []);

  /** 拉取托管外部程序状态。 */
  const refreshPrograms = react.useCallback(async (): Promise<void> => {
    if (!capabilitiesRef.current.programs) {
      setProgramList([]);
      return;
    }
    try {
      const programs = await api.fetchPrograms();
      setProgramList(programs);
    } catch {
      setProgramList([]);
    }
  }, []);

  /** 刷新全局模型运行健康度与冷却状态快照（移动端设置页展示用）。 */
  const refreshModelsHealthSnapshot = react.useCallback(async (): Promise<void> => {
    if (!capabilitiesRef.current.modelsHealth) {
      setModelsHealth(undefined);
      return;
    }
    setLoadingModelsHealth(true);
    try {
      const snapshot = await api.fetchModelsHealth();
      setModelsHealth(snapshot);
    } catch {
      return;
    } finally {
      setLoadingModelsHealth(false);
    }
  }, []);

  /** 拉取授权工作区清单供主聊天右侧关联面板展示与子会话派发选择。 */
  const refreshWorkspaces = react.useCallback(async (): Promise<void> => {
    if (!capabilitiesRef.current.workspace) {
      setWorkspaceList([]);
      return;
    }
    try {
      const wsRes = await api.fetchWorkspaces();
      if (wsRes.available) {
        setWorkspaceList([...wsRes.workspaces]);
      }
    } catch {
      //G 工作区接口不可达时静默保留已有列表，不干扰主聊天交互。
    }
  }, []);

  /** 切换并持久化主聊天页右侧关联面板展开/折叠状态（展开工作台时自动让位关闭桌面停靠待阅面板）。 */
  const handleSetContextPanelOpen = react.useCallback((nextOpen: boolean): void => {
    if (nextOpen) {
      setReplyAckDrawerOpen(false);
    }
    setContextPanelOpen(nextOpen);
    contextPanel.persistContextPanelOpen(nextOpen);
  }, []);

  /** 使用 Tauri 原生隔离窗口打开外部程序（无链接时退回打开设置面板查看运行状态）。 */
  const handleOpenProgramWindow = react.useCallback(
    async (prog: types.ProgramSnapshot): Promise<void> => {
      const targetUrl = prog.url?.trim() ?? '';
      if (targetUrl.length === 0) {
        openSettingsDrawerRef.current();
        return;
      }
      await nativeLinks.openExternalUrl(targetUrl, {
        title: prog.title,
        name: prog.name,
        kindHint: 'program',
        onBlocked: (reason) => void message.warning(reason),
      });
    },
    [message],
  );

  /** 使用 Tauri 原生同源窗口打开 CTList 清单页面。 */
  const handleOpenCtlistWindow = react.useCallback(
    async (href?: string, title?: string): Promise<void> => {
      const targetHref = href ?? api.resolveAppRelativeHref('./ctlist/');
      await nativeLinks.openExternalUrl(targetHref, {
        title: title ?? '积木AI 内容任务清单 (CTList)',
        kindHint: 'same_origin',
        onBlocked: (reason) => void message.warning(reason),
      });
    },
    [message],
  );

  /** 执行托管外部插件的启停、重启或重新探测，并刷新列表状态。 */
  const handleControlProgram = react.useCallback(
    async (name: string, action: 'start' | 'stop' | 'restart' | 'probe'): Promise<void> => {
      const opKey = `${name}:${action}`;
      setControllingProgramKey(opKey);
      try {
        await api.controlProgramAction({ name, action });
        await refreshPrograms();
        const actionLabels: Readonly<Record<'start' | 'stop' | 'restart' | 'probe', string>> = {
          start: '已启动',
          stop: '已停止',
          restart: '已重启',
          probe: '探活完成',
        };
        void message.success(`${name} ${actionLabels[action]}`);
      } catch (ctrlErr: unknown) {
        if (action === 'probe' && ctrlErr instanceof api.JimuApiError && ctrlErr.statusCode === 404) {
          await refreshPrograms();
          void message.info('已刷新外部服务状态');
          return;
        }
        void message.error(`操作 ${name} 失败：${sharedUi.getReadableError(ctrlErr)}`);
      } finally {
        setControllingProgramKey(undefined);
      }
    },
    [message, refreshPrograms],
  );

  /** 探测当前登录身份（GET ./api/auth/me），404/401 安全降级为空。 */
  const refreshCurrentUser = react.useCallback(async (): Promise<types.AuthMeResponse | undefined> => {
    setLoadingAuthMe(true);
    try {
      const meRes = await api.fetchCurrentUser();
      setAuthMe(meRes);
      return meRes;
    } catch {
      setAuthMe(undefined);
      return undefined;
    } finally {
      setLoadingAuthMe(false);
    }
  }, []);

  /** 管理员拉取用户账号列表（GET ./api/users）。 */
  const refreshManagedUsers = react.useCallback(async (): Promise<void> => {
    if (!capabilitiesRef.current.userMgmt) {
      setManagedUsers([]);
      return;
    }
    setLoadingManagedUsers(true);
    setManagedUsersError(undefined);
    try {
      const usersList = await api.fetchUsersList();
      setManagedUsers(usersList);
    } catch (usersError: unknown) {
      setManagedUsersError(formatAuthErrorMessage(usersError));
    } finally {
      setLoadingManagedUsers(false);
    }
  }, []);

  /** 刷新脱敏配置快照（非管理员 403 静默跳过，启动静默拉取亦用于填充输入框可选模型列表）。 */
  const refreshSettings = react.useCallback(
    async (options?: { readonly silent?: boolean }): Promise<void> => {
      const isSilent = options?.silent === true;
      if (!isSilent) {
        setLoadingSettings(true);
      }
      try {
        const settingsRes = await api.fetchSettings();
        setSettingsData(settingsRes.settings);
      } catch (settingsError: unknown) {
        if (settingsError instanceof api.JimuApiError && settingsError.statusCode === 403) {
          setSettingsData(undefined);
          return;
        }
        if (!isSilent) {
          void message.error(`读取脱敏配置失败：${sharedUi.getReadableError(settingsError)}`);
        }
      } finally {
        if (!isSilent) {
          setLoadingSettings(false);
        }
      }
    },
    [message],
  );

  /** 立即中断并清理当前活跃的 SSE 订阅或发送请求连接（零泄漏）。 */
  const abortActiveSse = react.useCallback((): void => {
    sseWatchSessionIdRef.current = undefined;
    if (quickSyncTimerRef.current !== undefined) {
      window.clearTimeout(quickSyncTimerRef.current);
      quickSyncTimerRef.current = undefined;
    }
    if (sseAbortRef.current !== null) {
      sseAbortRef.current.abort();
      sseAbortRef.current = null;
    }
  }, []);

  /** 拉取当前会话事件轨迹（倒序最新在顶）；支持 `incremental` 增量补拉以保留已加载历史页，内建中止句柄与递增序号消除竞态。 */
  const refreshTrace = react.useCallback(
    async (
      targetSessionId: string | undefined,
      onlyKeyVarsFlag: boolean,
      refreshOptions?: { readonly incremental?: boolean },
    ): Promise<void> => {
      traceFetchAbortRef.current?.abort();
      const controller = new AbortController();
      traceFetchAbortRef.current = controller;
      traceFetchSeqRef.current += 1;
      const reqSeq = traceFetchSeqRef.current;

      if (!capabilitiesRef.current.trace || targetSessionId === undefined) {
        traceFetchAbortRef.current = null;
        traceLoadedContextRef.current = null;
        highestTraceSeqRef.current = 0;
        setTraceEvents([]);
        setTraceLatestSeq(0);
        setTraceHasMore(false);
        setTraceOldestSeq(null);
        setLoadingOlderTrace(false);
        setTraceError(undefined);
        setLoadingTrace(false);
        return;
      }

      const loadedContext = traceLoadedContextRef.current;
      let incrementalAfterSeq: number | undefined;
      if (
        refreshOptions?.incremental === true
        && loadedContext !== null
        && loadedContext.sessionId === targetSessionId
        && loadedContext.onlyKeyVars === onlyKeyVarsFlag
        && traceEventsRef.current.length > 0
      ) {
        let maxSeq = highestTraceSeqRef.current;
        for (const loadedItem of traceEventsRef.current) {
          if (loadedItem.seq > maxSeq) {
            maxSeq = loadedItem.seq;
          }
        }
        if (maxSeq > 0) {
          incrementalAfterSeq = maxSeq;
        }
      }

      setLoadingTrace(true);
      if (incrementalAfterSeq === undefined) {
        setLoadingOlderTrace(false);
      }
      setTraceError(undefined);
      try {
        const traceRes = await api.fetchSessionTrace({
          sessionId: targetSessionId,
          onlyKeyVars: onlyKeyVarsFlag,
          order: 'desc',
          afterSeq: incrementalAfterSeq,
          limit: 100,
          signal: controller.signal,
        });
        if (
          controller.signal.aborted
          || reqSeq !== traceFetchSeqRef.current
          || activeSessionIdRef.current !== targetSessionId
          || traceOnlyKeyVarsRef.current !== onlyKeyVarsFlag
        ) {
          return;
        }

        if (!traceRes.available) {
          traceLoadedContextRef.current = null;
          setTracePluginAvailable(false);
          setTraceEvents([]);
          setTraceLatestSeq(0);
          setTraceHasMore(false);
          setTraceOldestSeq(null);
          highestTraceSeqRef.current = 0;
          return;
        }
        setTracePluginAvailable(true);
        traceLoadedContextRef.current = {
          sessionId: targetSessionId,
          onlyKeyVars: onlyKeyVarsFlag,
        };

        if (incrementalAfterSeq !== undefined) {
          if (traceRes.events.length > 0) {
            setTraceEvents((prevEvents) => mergeTraceEvents(prevEvents, traceRes.events));
            highestTraceSeqRef.current = Math.max(highestTraceSeqRef.current, traceRes.latestSeq);
            setTraceLatestSeq((prevSeq) => Math.max(prevSeq, traceRes.latestSeq));
          }
          return;
        }

        setTraceHasMore(traceRes.hasMore);
        setTraceOldestSeq(traceRes.oldestSeq);
        setTraceEvents((prevEvents) => {
          if (sseAbortRef.current === null) return mergeTraceEvents([], traceRes.events);

          const newerLiveEvents = prevEvents.filter(
            (item) => item.sessionId === targetSessionId && item.seq > traceRes.latestSeq,
          );
          return mergeTraceEvents(newerLiveEvents, traceRes.events);
        });
        if (traceRes.events.length === 0 && sseAbortRef.current === null) {
          highestTraceSeqRef.current = traceRes.latestSeq;
          setTraceLatestSeq(traceRes.latestSeq);
          return;
        }
        highestTraceSeqRef.current = Math.max(highestTraceSeqRef.current, traceRes.latestSeq);
        setTraceLatestSeq((prevSeq) => Math.max(prevSeq, traceRes.latestSeq));
      } catch (traceLoadError: unknown) {
        if (reqSeq !== traceFetchSeqRef.current || activeSessionIdRef.current !== targetSessionId) {
          return;
        }
        if (controller.signal.aborted) return;
        if (traceLoadError instanceof DOMException && traceLoadError.name === 'AbortError') return;

        setTraceError(sharedUi.getReadableError(traceLoadError));
      } finally {
        if (traceFetchAbortRef.current === controller) {
          traceFetchAbortRef.current = null;
        }
        if (reqSeq === traceFetchSeqRef.current && activeSessionIdRef.current === targetSessionId) {
          setLoadingTrace(false);
        }
      }
    },
    [],
  );

  /** 向前翻页加载更早历史轨迹（使用 beforeSeq=oldestSeq 追加至列表底部，受 traceFetchSeqRef 防竞态保护）。 */
  const handleLoadOlderTrace = react.useCallback(async (): Promise<void> => {
    const targetSessionId = activeSessionIdRef.current;
    const cursorSeq = traceOldestSeqRef.current;
    const onlyKeyVarsFlag = traceOnlyKeyVarsRef.current;
    if (
      targetSessionId === undefined
      || cursorSeq === null
      || cursorSeq <= 1
      || !traceHasMoreRef.current
      || loadingOlderTraceRef.current
    ) {
      return;
    }

    traceFetchAbortRef.current?.abort();
    const controller = new AbortController();
    traceFetchAbortRef.current = controller;
    traceFetchSeqRef.current += 1;
    const reqSeq = traceFetchSeqRef.current;

    setLoadingOlderTrace(true);
    setTraceError(undefined);
    try {
      const olderRes = await api.fetchSessionTrace({
        sessionId: targetSessionId,
        onlyKeyVars: onlyKeyVarsFlag,
        order: 'desc',
        beforeSeq: cursorSeq,
        limit: 100,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted
        || reqSeq !== traceFetchSeqRef.current
        || activeSessionIdRef.current !== targetSessionId
        || traceOnlyKeyVarsRef.current !== onlyKeyVarsFlag
      ) {
        return;
      }

      if (!olderRes.available) {
        setTracePluginAvailable(false);
        setTraceHasMore(false);
        return;
      }

      if (olderRes.events.length === 0) {
        setTraceHasMore(false);
        return;
      }

      setTraceEvents((prevEvents) => mergeTraceEvents(prevEvents, olderRes.events));
      setTraceHasMore(olderRes.hasMore);
      if (olderRes.oldestSeq !== null) {
        setTraceOldestSeq(olderRes.oldestSeq);
      }
    } catch (olderError: unknown) {
      if (reqSeq !== traceFetchSeqRef.current || activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      if (controller.signal.aborted) return;
      if (olderError instanceof DOMException && olderError.name === 'AbortError') return;

      setTraceError(sharedUi.getReadableError(olderError));
    } finally {
      if (traceFetchAbortRef.current === controller) {
        traceFetchAbortRef.current = null;
      }
      if (reqSeq === traceFetchSeqRef.current && activeSessionIdRef.current === targetSessionId) {
        setLoadingOlderTrace(false);
      }
    }
  }, []);

  /** 拉取管理员事件轨迹存储统计（GET ./api/trace/stats）；403 时优雅隐藏卡片。 */
  const refreshTraceStats = react.useCallback(async (): Promise<void> => {
    if (!capabilitiesRef.current.trace) {
      setTraceStatsAvailable(false);
      return;
    }
    setLoadingTraceStats(true);
    setTraceStatsError(undefined);
    try {
      const statsRes = await api.fetchTraceStats();
      setTraceStatsAvailable(statsRes.available);
      setTraceStatsForbidden(statsRes.forbidden);
      if (statsRes.stats !== undefined) {
        setTraceStats(statsRes.stats);
        setTraceRecordMode(statsRes.stats.recordMode);
      }
    } catch (statsErr: unknown) {
      setTraceStatsError(sharedUi.getReadableError(statsErr));
    } finally {
      setLoadingTraceStats(false);
    }
  }, []);

  /** 管理员执行事件轨迹按天瘦身或全量清空并实时刷新统计（POST ./api/trace/prune）。 */
  const handlePruneTraceStorage = react.useCallback(
    async (params: types.PruneTraceStorageParams): Promise<void> => {
      setPruningTraceStorage(true);
      try {
        const res = await api.pruneTraceStorage(params);
        setTraceStats(res.statsAfter);
        setTraceStatsForbidden(false);
        setTraceStatsAvailable(true);
        setTraceStatsError(undefined);
        traceLoadedContextRef.current = null;
        setTraceRefreshNonce((prevNonce) => prevNonce + 1);
        let walSuffix = '';
        if (res.walCompacted) {
          walSuffix = '，WAL 日志已整理';
        }
        void message.success(
          `清理完成：删除 ${String(res.deletedEvents)} 条轨迹、回收 ${String(res.deletedOrphanBlobs)} 个孤儿缓存${walSuffix}`,
        );
      } catch (pruneErr: unknown) {
        if (pruneErr instanceof api.JimuApiError && pruneErr.statusCode === 403) {
          setTraceStatsForbidden(true);
          void message.warning('仅管理员可执行事件轨迹存储清理');
          return;
        }
        void message.error(`事件轨迹清理失败：${sharedUi.getReadableError(pruneErr)}`);
      } finally {
        setPruningTraceStorage(false);
      }
    },
    [message],
  );

  /** 拉取人工审批工单列表（404 时温和降级；401 暂停后台静默轮询待用户补填令牌）。 */
  const refreshApprovals = react.useCallback(
    async (options?: { readonly silent?: boolean; readonly signal?: AbortSignal }): Promise<void> => {
      if (!capabilitiesRef.current.approvals) {
        setApprovalPluginAvailable(false);
        setApprovalList([]);
        return;
      }
      const isSilent = options?.silent === true;
      if (!isSilent) {
        setLoadingApprovals(true);
        setApprovalError(undefined);
      }

      try {
        const approvalsRes = await api.fetchApprovals({ signal: options?.signal });
        if (options?.signal?.aborted === true) return;

        approvalAuthBlockedRef.current = false;
        if (!approvalsRes.available) {
          setApprovalPluginAvailable(false);
          setApprovalList([]);
          setApprovalError(undefined);
          return;
        }
        setApprovalPluginAvailable(true);
        setApprovalList([...approvalsRes.approvals]);
        setApprovalError(undefined);
      } catch (approvalLoadError: unknown) {
        if (options?.signal?.aborted === true) return;

        if (approvalLoadError instanceof DOMException && approvalLoadError.name === 'AbortError') {
          return;
        }

        if (approvalLoadError instanceof api.JimuApiError && approvalLoadError.statusCode === 401) {
          approvalAuthBlockedRef.current = true;
        }
        if (!isSilent) {
          setApprovalError(sharedUi.getReadableError(approvalLoadError));
        }
      } finally {
        if (options?.signal?.aborted !== true && !isSilent) {
          setLoadingApprovals(false);
        }
      }
    },
    [],
  );

  //M 首次挂载并发等待健康能力探测与身份认证，确保在触发业务请求前已就绪能力开关矩阵（防未挂载接口 404）。
  react.useEffect(() => {
    const controller = new AbortController();
    void Promise.allSettled([refreshHealth(), api.probeAuthStatus(controller.signal)]).then((settled) => {
      if (controller.signal.aborted) return;

      const probeOutcome = settled[1];
      if (probeOutcome.status === 'fulfilled') {
        const probeRes = probeOutcome.value;
        if (probeRes.status === 'unauthenticated') {
          setAuthMe(probeRes.me);
          setAuthRequired(true);
          setAuthChecked(true);
          setTokenModalDefaultTab('password');
          setTokenModalHint('请输入用户名与密码登录 JimuBots；也可切换至「🔑 令牌登录」输入 Bearer Token：');
          return;
        }
        if (probeRes.status === 'authenticated') {
          setAuthMe(probeRes.me);
        }
      }
      setAuthRequired(false);
      setAuthChecked(true);
    });

    const healthInterval = window.setInterval(() => {
      void refreshHealth();
    }, HEALTH_POLL_INTERVAL_MS);

    /** 页面从后台标签页切回前台时立即补探一次健康与版本状态。 */
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        void refreshHealth();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      controller.abort();
      window.clearInterval(healthInterval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refreshHealth]);

  //M 认证就绪且无需登录门户拦截后，再统一并发拉取机器人、会话、托管程序、脱敏模型清单与待审批数量。
  react.useEffect(() => {
    if (!authChecked || authRequired) return;

    void refreshBots();
    void refreshServerSessions();
    void refreshPrograms();
    void refreshWorkspaces();
    void refreshSettings({ silent: true });
    void refreshApprovals({ silent: true });
  }, [
    authChecked,
    authRequired,
    refreshBots,
    refreshServerSessions,
    refreshPrograms,
    refreshWorkspaces,
    refreshSettings,
    refreshApprovals,
  ]);

  //M 认证就绪或切换账号后拉取后端 SQLite 用户偏好，水合交互引导进度并预热任务筛选器/枚举组本地缓存。
  react.useEffect(() => {
    if (!authChecked || authRequired) return;

    const controller = new AbortController();
    const mutationBefore = guidePrefsMutationRef.current;
    void api.fetchUserPreferences(controller.signal).then((prefRes) => {
      if (controller.signal.aborted || prefRes === undefined) return;

      const remoteViews = api.normalizeTaskFilterViewsArray(prefRes.preferences.taskFilterViews);
      if (remoteViews !== undefined) {
        api.saveTaskFilterViews(remoteViews);
      }
      const remoteGroups = api.normalizeEnumTagGroupsArray(prefRes.preferences.enumTagGroups);
      if (remoteGroups !== undefined) {
        api.saveEnumTagGroups(remoteGroups);
      }
      if (guidePrefsMutationRef.current !== mutationBefore) return;

      const remoteGuides = guideData.normalizeCompletedGuideIds(prefRes.preferences.completedGuides);
      if (remoteGuides !== undefined) {
        const persistedGuides = guideData.saveCompletedGuideIds(remoteGuides);
        setCompletedGuideIds(persistedGuides);
      }
    });

    return () => controller.abort();
  }, [authChecked, authRequired, tasksRefreshNonce]);

  //M 审批队列自动同步：认证通过后，发送阻塞或右侧审批页签打开时高频轮询待审工单，空闲期低频更新徽标。
  const approvalTabOpen = contextPanelOpen && activeContextTab === 'approval';
  const traceTabOpen = contextPanelOpen && activeContextTab === 'trace';

  react.useEffect(() => {
    if (!authChecked || authRequired || !approvalPluginAvailable) return;

    let pollIntervalMs = 15_000;
    if (approvalTabOpen) {
      pollIntervalMs = 4_000;
    }
    if (hasActiveInternalRun) {
      pollIntervalMs = 2_000;
    }

    const approvalTimer = window.setInterval(() => {
      if (approvalAuthBlockedRef.current && !approvalTabOpen) return;

      void refreshApprovals({ silent: true });
    }, pollIntervalMs);
    return () => window.clearInterval(approvalTimer);
  }, [approvalPluginAvailable, approvalTabOpen, hasActiveInternalRun, refreshApprovals]);

  //M 组件卸载时立即中断任何活跃 SSE 流与未决轨迹查询，避免连接与监听器泄漏。
  react.useEffect(() => {
    return () => {
      abortActiveSse();
      traceFetchAbortRef.current?.abort();
    };
  }, [abortActiveSse]);

  //M 切换当前会话时立即重置轨迹/开关状态并递增 epoch，随后异步同步本会话调试录制开关状态。
  react.useEffect(() => {
    traceModeEpochRef.current += 1;
    const effectEpoch = traceModeEpochRef.current;
    setExpandedBlobHashes(new Set());
    setTraceError(undefined);
    setTraceDebugEnabled(false);
    setTraceEvents([]);
    setTraceLatestSeq(0);
    setTraceHasMore(false);
    setTraceOldestSeq(null);
    setLoadingOlderTrace(false);
    traceLoadedContextRef.current = null;
    highestTraceSeqRef.current = 0;
    if (activeSessionId === undefined || !authChecked || authRequired || !consoleCapabilities.trace) {
      return;
    }

    const controller = new AbortController();
    const targetSessionId = activeSessionId;
    void api
      .fetchSessionTraceMode({ sessionId: targetSessionId, signal: controller.signal })
      .then((modeRes) => {
        if (
          controller.signal.aborted
          || traceModeEpochRef.current !== effectEpoch
          || activeSessionIdRef.current !== targetSessionId
        ) {
          return;
        }

        if (modeRes.available) {
          setTraceDebugEnabled(modeRes.enabled);
          setTraceRecordMode(modeRes.recordMode);
          return;
        }
        setTraceDebugEnabled(false);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeSessionId, authChecked, authRequired, consoleCapabilities.trace]);

  //M 右侧「事件轨迹」页签打开期间，随当前会话切换、筛选切换与消息完成后自动刷新事件轨迹（同会话同筛选增量补拉以保历史页）。
  react.useEffect(() => {
    const prevKey = lastTraceEffectKeyRef.current;
    lastTraceEffectKeyRef.current = {
      sessionId: activeSessionId,
      onlyKeyVars: traceOnlyKeyVars,
      nonce: traceRefreshNonce,
    };
    if (!traceTabOpen) return;

    const isIncrementalNonceRefresh =
      prevKey.sessionId === activeSessionId
      && prevKey.onlyKeyVars === traceOnlyKeyVars
      && prevKey.nonce !== traceRefreshNonce;
    void refreshTrace(activeSessionId, traceOnlyKeyVars, {
      incremental: isIncrementalNonceRefresh,
    });
    return () => {
      traceFetchAbortRef.current?.abort();
    };
  }, [traceTabOpen, activeSessionId, traceOnlyKeyVars, traceRefreshNonce, refreshTrace]);

  //G 监听全局 401 未鉴权事件，立即切换至干净全屏登录门户，告别背后报错空壳。
  react.useEffect(() => {
    const onUnauthorized = (): void => {
      setAuthMe(undefined);
      setAuthRequired(true);
      setAuthChecked(true);
      setServerSessionsInitialized(false);
      autoOpenedInitialSessionRef.current = false;
      userExplicitNewSessionRef.current = false;
      setTokenModalOpen(false);
      setSettingsOpen(false);
      setTokenModalDefaultTab('password');
      setTokenModalHint('请登录 JimuBots 后继续访问（支持账号密码或远端 Bearer 令牌）：');
      setAuthGateResetSeq((prevSeq) => prevSeq + 1);
    };
    window.addEventListener('jimubots:unauthorized', onUnauthorized);
    return () => window.removeEventListener('jimubots:unauthorized', onUnauthorized);
  }, []);

  //M 在 Tauri 桌面壳内安装全页面 L1 链接拦截器并监听托盘聚焦嵌入式程序事件。
  react.useEffect(() => {
    const cleanupLinks = nativeLinks.installNativeLinkInterceptor((reason) => {
      void message.warning(reason);
    });

    let cancelled = false;
    let unlistenFocus: (() => void) | undefined;
    const tauriWin = window as unknown as {
      readonly __TAURI__?: {
        readonly event?: {
          readonly listen?: (
            eventName: string,
            cb: () => void,
          ) => Promise<() => void>;
        };
      };
    };
    const listenFn = tauriWin.__TAURI__?.event?.listen;
    if (typeof listenFn === 'function') {
      void listenFn('shell://focus-program', () => {
        openSettingsDrawerRef.current();
        void refreshPrograms();
      }).then((unlisten) => {
        if (cancelled) {
          unlisten();
          return;
        }
        unlistenFocus = unlisten;
      });
    }

    return () => {
      cancelled = true;
      cleanupLinks();
      unlistenFocus?.();
    };
  }, [message, refreshPrograms]);

  /** 将最近会话摘要插入或更新到本地列表并落盘 localStorage。 */
  const upsertLocalSession = react.useCallback((summary: types.LocalSessionSummary): void => {
    setRecentSessions((prevList) => {
      const existingItem = prevList.find((item) => item.id === summary.id);
      let resolvedChannel = summary.channel;
      if (resolvedChannel === undefined && existingItem?.channel !== undefined) {
        resolvedChannel = existingItem.channel;
      }
      const nextSummary: types.LocalSessionSummary = {
        ...summary,
        channel: resolvedChannel,
      };
      const filteredList = prevList.filter((item) => item.id !== summary.id);
      const nextList = sessionModel.capSessionsPerBot([nextSummary, ...filteredList]);
      recentSessionsRef.current = nextList;
      api.saveLocalSessionList(nextList);
      return nextList;
    });
  }, []);

  /** 将服务端返回的 StoredSessionRecord 完整同步到主聊天界面状态与本地最近会话缓存。 */
  const applyStoredSessionRecord = react.useCallback(
    (sessionRecord: types.StoredSessionRecord, fallbackTitleText?: string, syncBotSelection = true): void => {
      let resolvedKind: types.BotSessionKind = 'front';
      if (sessionRecord.kind === 'background' || sessionRecord.kind === 'guest') {
        resolvedKind = sessionRecord.kind;
      }
      let resolvedChannel = sessionRecord.channel;
      if (
        (resolvedChannel === undefined || resolvedChannel.trim().length === 0)
        && typeof sessionRecord.meta.channel === 'string'
      ) {
        resolvedChannel = sessionRecord.meta.channel;
      }
      if (resolvedChannel !== undefined) {
        resolvedChannel = resolvedChannel.trim();
        if (resolvedChannel.length === 0) {
          resolvedChannel = undefined;
        }
      }
      const originId = sessionRecord.originSessionId ?? '';
      const recordBotId = sessionRecord.botId.trim();
      const prevSameSession = activeSessionIdRef.current === sessionRecord.id;
      const prevAssistantCount = activeTranscriptRef.current.filter((entry) => entry.role === 'assistant').length;
      const nextAssistantCount = sessionRecord.transcript.filter((entry) => entry.role === 'assistant').length;
      const hasNewAssistantReply = prevSameSession && nextAssistantCount > prevAssistantCount;

      activeSessionIdRef.current = sessionRecord.id;
      activeSessionBotIdRef.current = recordBotId || undefined;
      activeTranscriptRef.current = sessionRecord.transcript;
      activeSessionSnapshotRef.current = buildSessionSyncSnapshot(sessionRecord);
      const otherFailedPending = pendingUserMessagesRef.current.filter(
        (item) => item.sessionId !== sessionRecord.id && item.status === 'failed',
      );
      const pendingForSession = pendingUserMessagesRef.current.filter((item) => item.sessionId === sessionRecord.id);
      const reconciledPending = reconcilePendingUserMessages({
        transcript: sessionRecord.transcript,
        pendingList: pendingForSession,
        baselineUserCount: pendingBaselineUserCountRef.current,
      });
      const mergedPending = [...otherFailedPending, ...reconciledPending.remaining];
      pendingBaselineUserCountRef.current = reconciledPending.nextBaselineUserCount;
      pendingUserMessagesRef.current = mergedPending;
      setPendingUserMessages(mergedPending);
      setActiveSessionId(sessionRecord.id);
      setActiveSessionBotId(recordBotId || undefined);
      setActiveTranscript(sessionRecord.transcript);
      setActiveSessionState(sessionRecord.state);
      setActiveSteps(sessionRecord.steps);
      setActiveMeta(sessionRecord.meta);
      setActiveReply(sessionRecord.reply);
      setActiveSessionBotLabel(sessionRecord.botName);
      setActiveSessionModelLabel(sessionRecord.model);
      setActiveSessionWorkspace(sessionRecord.workspace);
      setActiveSessionKind(resolvedKind);
      setActiveSessionChannel(resolvedChannel);
      setActiveOriginSessionId(originId);
      setActiveForkFromNodeId(sessionRecord.forkFromNodeId ?? '');
      setActiveTaskId(sessionRecord.taskId ?? '');

      //G L2 防跨 Bot 串会话：仅按严格 botId 匹配，彻底移除 botName 兜底。
      let resolvedOwnerBotId = selectedBotRef.current?.id ?? '';
      if (syncBotSelection && recordBotId.length > 0) {
        const matchedBot = botListRef.current.find((botEntry) => botEntry.id === recordBotId);
        if (matchedBot !== undefined) {
          resolvedOwnerBotId = matchedBot.id;
          selectedBotRef.current = matchedBot;
          setSelectedBotId(matchedBot.id);
          api.saveSelectedBotId(matchedBot.id);
        }
      }

      //M 记录该 Bot 最近查看的前台会话（必须满足严格归属不变量）。
      if (
        resolvedKind === 'front'
        && recordBotId.length > 0
        && recordBotId === resolvedOwnerBotId
      ) {
        const nextLastMap = sessionModel.setLastSessionForBot({
          prev: lastSessionByBotRef.current,
          botId: recordBotId,
          sessionId: sessionRecord.id,
        });
        lastSessionByBotRef.current = nextLastMap;
        setLastSessionByBot(nextLastMap);
        sessionModel.saveLastSessionByBot(nextLastMap);
      }

      const firstUserMessage = sessionRecord.transcript.find((msgEntry) => msgEntry.role === 'user');
      const rawTitleSource = firstUserMessage?.text ?? fallbackTitleText ?? sessionRecord.reply;
      upsertLocalSession({
        id: sessionRecord.id,
        title: sessionModel.buildSessionTitle(rawTitleSource),
        botId: sessionRecord.botId,
        botName: sessionRecord.botName,
        model: sessionRecord.model,
        workspace: sessionRecord.workspace,
        state: sessionRecord.state,
        steps: sessionRecord.steps,
        kind: resolvedKind,
        channel: resolvedChannel,
        originSessionId: originId,
        updatedAt: sessionRecord.updatedAt,
      });

      if (hasNewAssistantReply) {
        attentionCtrlRef.current?.notifyReplyArrived();
        if (replyAckEnabledRef.current) {
          void refreshUnackedRepliesRef.current({ silent: true, sessionId: sessionRecord.id });
        }
      }
    },
    [upsertLocalSession],
  );

  /** 处理实时 SSE `event: trace` 增量事件帧，实时更新右侧轨迹列表与当前执行步骤摘要。 */
  const handleLiveTraceEvent = react.useCallback(
    (targetSessionId: string, traceItem: types.TraceEventItem): void => {
      if (activeSessionIdRef.current !== targetSessionId) return;

      setTracePluginAvailable(true);
      highestTraceSeqRef.current = Math.max(highestTraceSeqRef.current, traceItem.seq);
      setTraceLatestSeq((prevSeq) => Math.max(prevSeq, traceItem.seq));
      setActiveLiveStep(formatLiveTraceStep(traceItem));

      if (!traceOnlyKeyVarsRef.current || traceItem.changedKeys.length > 0) {
        setTraceEvents((prevEvents) => mergeTraceEvents(prevEvents, [traceItem]));
      }
      if (traceItem.eventName.includes('approval')) {
        void refreshApprovals({ silent: true });
      }
    },
    [refreshApprovals],
  );

  /** 温和防抖拉取当前会话最新持久化轨迹，用于连发多条消息或外部 Relay 镜像落盘后无感收敛乐观气泡。 */
  const scheduleQuickSessionSync = react.useCallback(
    (targetSessionId: string, delayMs = 120): void => {
      if (quickSyncTimerRef.current !== undefined) {
        window.clearTimeout(quickSyncTimerRef.current);
      }
      quickSyncTimerRef.current = window.setTimeout(() => {
        quickSyncTimerRef.current = undefined;
        if (activeSessionIdRef.current !== targetSessionId) return;

        void api
          .fetchSession(targetSessionId)
          .then((freshSession) => {
            if (activeSessionIdRef.current !== targetSessionId) return;

            const prevLen = activeTranscriptRef.current.length;
            applyStoredSessionRecord(freshSession, undefined, false);
            if (freshSession.transcript.length > prevLen && (atBottomRef.current || prevLen === 0)) {
              window.requestAnimationFrame(() => {
                chatVirtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
              });
            }
          })
          .catch(() => {
            //G 忽略瞬时拉取波动，由 SSE 或 2.5 秒静默同步兜底。
          });
      }, delayMs);
    },
    [applyStoredSessionRecord],
  );

  /** 处理实时 SSE `event: session` 状态更新帧，实时同步运行态、步数、模型、会话类型与外部 Relay 挂起态。 */
  const handleLiveSessionEvent = react.useCallback(
    (targetSessionId: string, sessionPayload: types.SseSessionEventPayload): void => {
      if (activeSessionIdRef.current !== targetSessionId) return;

      const normalizedState = normalizeSessionStateValue(sessionPayload.state ?? sessionPayload.status);
      setActiveSessionState(normalizedState);
      setActiveSteps(sessionPayload.steps);
      if (sessionPayload.reply.length > 0) {
        setActiveReply(sessionPayload.reply);
      }
      if (sessionPayload.botName !== undefined && sessionPayload.botName.length > 0) {
        setActiveSessionBotLabel(sessionPayload.botName);
      }
      if (sessionPayload.model !== undefined && sessionPayload.model.length > 0) {
        setActiveSessionModelLabel(sessionPayload.model);
      }
      if (
        sessionPayload.kind === 'front'
        || sessionPayload.kind === 'background'
        || sessionPayload.kind === 'guest'
      ) {
        setActiveSessionKind(sessionPayload.kind);
      }
      if (sessionPayload.relayPending === null) {
        setActiveMeta((prevMeta) => {
          if (!Object.hasOwn(prevMeta, 'relayPending')) return prevMeta;

          const nextMeta = { ...prevMeta };
          delete nextMeta.relayPending;
          return nextMeta;
        });
      }
      if (sessionPayload.relayPending !== undefined && sessionPayload.relayPending !== null) {
        const nextPending = sessionPayload.relayPending;
        setActiveMeta((prevMeta) => ({ ...prevMeta, relayPending: nextPending }));
      }
      if (sessionPayload.steps > 0 && normalizedState === 'running') {
        setActiveLiveStep((prevStep) => prevStep ?? `推理中 · 已完成 ${String(sessionPayload.steps)} 步`);
      }
      const hasActivePendingForTarget = pendingUserMessagesRef.current.some(
        (item) => item.sessionId === targetSessionId && item.status !== 'failed',
      );
      if (
        hasActivePendingForTarget
        || sessionPayload.steps > 0
        || sessionPayload.relayPending !== undefined
        || sessionPayload.relayMessageId !== undefined
        || sessionPayload.reply.length > 0
      ) {
        scheduleQuickSessionSync(targetSessionId, 80);
      }
    },
    [scheduleQuickSessionSync],
  );

  /** 挂接并持续消费指定会话的 SSE 实时事件流，支持 ?afterSeq= 断线自动续传直至收到 done。 */
  const watchSessionEventsUntilDone = react.useCallback(
    async (
      sessionId: string,
      initialAfterSeq: number,
      abortSignal: AbortSignal,
    ): Promise<types.SseDoneEventPayload | undefined> => {
      let cursorSeq = initialAfterSeq;
      let attempt = 0;

      while (attempt <= MAX_SSE_RECONNECT_ATTEMPTS) {
        if (abortSignal.aborted) return undefined;

        try {
          const streamResult = await api.subscribeSessionEvents({
            sessionId,
            afterSeq: cursorSeq,
            signal: abortSignal,
            onTrace: (traceItem) => handleLiveTraceEvent(sessionId, traceItem),
            onSession: (sessionPayload) => handleLiveSessionEvent(sessionId, sessionPayload),
          });
          cursorSeq = Math.max(cursorSeq, streamResult.lastSeq);
          if (streamResult.receivedDone) return streamResult.donePayload;
          if (abortSignal.aborted) return undefined;
        } catch (streamError: unknown) {
          if (abortSignal.aborted) return undefined;

          if (streamError instanceof api.JimuApiError) {
            const nonRetryable =
              streamError.statusCode === 400
              || streamError.statusCode === 401
              || streamError.statusCode === 403
              || streamError.statusCode === 404;
            if (nonRetryable) {
              throw streamError;
            }
          }
        }

        attempt += 1;
        if (attempt > MAX_SSE_RECONNECT_ATTEMPTS) {
          break;
        }
        setActiveLiveStep(`连接波动，正在按 #${String(cursorSeq)} 断线续传…`);
        await sleepWithAbort(SSE_RECONNECT_DELAY_MS, abortSignal);
      }

      if (abortSignal.aborted) return undefined;

      const latestSnapshot = await api.fetchSession(sessionId, abortSignal);
      if (latestSnapshot.state !== 'running') {
        return {
          ok: latestSnapshot.state === 'done',
          sessionId: latestSnapshot.id,
          state: latestSnapshot.state,
          status: latestSnapshot.state,
          botId: latestSnapshot.botId,
          botName: latestSnapshot.botName,
          steps: latestSnapshot.steps,
          reply: latestSnapshot.reply,
          updatedAt: latestSnapshot.updatedAt,
        };
      }
      throw new Error('实时通道断开，已切换为后台同步，无需操作');
    },
    [handleLiveSessionEvent, handleLiveTraceEvent],
  );

  const selectedBot = botList.find((botEntry) => botEntry.id === selectedBotId) ?? botList[0];
  selectedBotRef.current = selectedBot;

  /**
   * 为指定会话确保存在唯一一条后台 SSE 实时监听流（若已监听同一会话则无缝复用，绝不打断或重连）。
   * 收到终态 `done` 后自动拉取最新完整会话轨迹、刷新轨迹/审批并释放监听器。
   */
  const ensureSessionSseWatcher = react.useCallback(
    (targetSessionId: string, initialAfterSeq = 0): void => {
      if (sseAbortRef.current !== null && sseWatchSessionIdRef.current === targetSessionId) return;

      abortActiveSse();
      const watchController = new AbortController();
      sseAbortRef.current = watchController;
      sseWatchSessionIdRef.current = targetSessionId;

      void watchSessionEventsUntilDone(targetSessionId, initialAfterSeq, watchController.signal)
        .then(async (donePayload) => {
          if (watchController.signal.aborted || activeSessionIdRef.current !== targetSessionId) {
            return;
          }

          try {
            const finalSnapshot = await api.fetchSession(targetSessionId, watchController.signal);
            if (watchController.signal.aborted || activeSessionIdRef.current !== targetSessionId) {
              return;
            }

            applyStoredSessionRecord(finalSnapshot, undefined, false);
          } catch {
            if (donePayload !== undefined && activeSessionIdRef.current === targetSessionId) {
              setActiveSessionState(normalizeSessionStateValue(donePayload.state ?? donePayload.status));
              setActiveSteps(donePayload.steps);
              if (donePayload.reply.length > 0) {
                setActiveReply(donePayload.reply);
              }
            }
          }
        })
        .catch((watchError: unknown) => {
          if (watchController.signal.aborted || activeSessionIdRef.current !== targetSessionId) {
            return;
          }
          if (activeRelayPendingRef.current !== undefined) return;

          void message.warning(`实时通道提示：${sharedUi.getReadableError(watchError)}`);
        })
        .finally(() => {
          if (sseAbortRef.current === watchController) {
            sseAbortRef.current = null;
            sseWatchSessionIdRef.current = undefined;
          }
          if (!watchController.signal.aborted && activeSessionIdRef.current === targetSessionId) {
            setActiveLiveStep(undefined);
            setTraceRefreshNonce((prevNonce) => prevNonce + 1);
            approvalAuthBlockedRef.current = false;
            void refreshApprovals({ silent: true });
          }
        });
    },
    [abortActiveSse, applyStoredSessionRecord, message, refreshApprovals, watchSessionEventsUntilDone],
  );

  /** 重置右侧主聊天区为空白待发起状态并断开当前活跃 SSE 连接（不单独标记用户主动新建）。 */
  const resetToBlankSession = react.useCallback((): void => {
    sessionLoadSeqRef.current += 1;
    exportSessionAbortRef.current?.abort();
    exportSessionAbortRef.current = null;
    setExportingSessionMd(false);
    traceFetchAbortRef.current?.abort();
    traceFetchAbortRef.current = null;
    traceFetchSeqRef.current += 1;
    traceModeEpochRef.current += 1;
    abortActiveSse();
    pendingJumpTargetRef.current = undefined;
    pendingJumpLoadedSessionRef.current = undefined;
    if (pendingJumpTimerRef.current !== undefined) {
      window.clearTimeout(pendingJumpTimerRef.current);
      pendingJumpTimerRef.current = undefined;
    }
    if (correctiveJumpTimerRef.current !== undefined) {
      window.clearTimeout(correctiveJumpTimerRef.current);
      correctiveJumpTimerRef.current = undefined;
    }
    setActiveReplyAckMessageId(undefined);
    //M UI-1 修复：新建空白对话时保留全部会话的失败气泡，绝不静默丢弃上一会话的失败消息。
    const retainedAllFailed = pendingUserMessagesRef.current.filter((item) => item.status === 'failed');
    activeSessionIdRef.current = undefined;
    activeSessionBotIdRef.current = undefined;
    loadingSessionRef.current = false;
    setLoadingSession(false);
    activeTranscriptRef.current = [];
    activeSessionSnapshotRef.current = undefined;
    pendingBaselineUserCountRef.current = 0;
    pendingUserMessagesRef.current = retainedAllFailed;
    highestTraceSeqRef.current = 0;
    atBottomRef.current = true;
    setShowScrollToBottom(false);
    setQuotedMessage(null);
    setChatListInstanceKey((prevKey) => prevKey + 1);
    setActiveSessionId(undefined);
    setActiveSessionBotId(undefined);
    setSubSessionCrumb(undefined);
    setActiveTranscript([]);
    setActiveSessionState('idle');
    setActiveSteps(0);
    setActiveMeta({});
    setActiveReply('');
    setActiveSessionBotLabel(undefined);
    setActiveSessionModelLabel(undefined);
    setActiveSessionWorkspace(undefined);
    setActiveSessionKind('front');
    setActiveSessionChannel(undefined);
    setActiveOriginSessionId('');
    setActiveForkFromNodeId('');
    setActiveTaskId('');
    setActiveLiveStep(undefined);
    setPendingUserMessages(retainedAllFailed);
    setTraceDebugEnabled(false);
    setPendingNewSessionTraceEnabled(false);
    setTogglingTraceDebugMode(false);
    setTraceEvents([]);
    setTraceLatestSeq(0);
    setTraceHasMore(false);
    setTraceOldestSeq(null);
    setLoadingOlderTrace(false);
    setTraceError(undefined);
    setExpandedBlobHashes(new Set());
    setMobileNavOpen(false);
  }, [abortActiveSse]);

  /** 用户主动点击「+ 新会话」按钮：进入空白新对话待发起状态，并暂缓自动汇聚旧会话。 */
  const handleStartNewSession = react.useCallback((): void => {
    userExplicitNewSessionRef.current = true;
    setSubSessionCrumb(undefined);
    resetToBlankSession();
  }, [resetToBlankSession]);

  /** 将已拉取好的持久化会话记录载入主视图（供 handleLoadSession 与 handleLookupSession 复用，避免二次请求）。 */
  const openFetchedSessionRecord = react.useCallback(
    (
      sessionRecord: types.StoredSessionRecord,
      options?: { readonly syncBotSelection?: boolean; readonly switchingSession?: boolean },
    ): void => {
      if (options?.switchingSession !== false) {
        setQuotedMessage(null);
        setChatListInstanceKey((prevKey) => prevKey + 1);
      }
      applyStoredSessionRecord(sessionRecord, undefined, options?.syncBotSelection !== false);

      //M #416：本地运行中或存在外部 AI Relay 挂起的会话一律接入 SSE，确保每条并发 Relay 回信毫秒级呈现。
      const hasRelayPending = api.parseRelayPendingMeta(sessionRecord.meta?.relayPending) !== undefined;
      if (sessionRecord.state === 'running' || hasRelayPending) {
        if (!hasRelayPending) {
          setActiveLiveStep('后台运行中，正在接收实时事件…');
        }
        ensureSessionSseWatcher(sessionRecord.id, 0);
      }
    },
    [applyStoredSessionRecord, ensureSessionSseWatcher],
  );

  /** 通过 GET /api/sessions/:id 加载服务端持久化的完整对话轨迹、步数、类型与分叉溯源字段。 */
  const handleLoadSession = react.useCallback(
    async (
      sessionId: string,
      options?: { readonly syncBotSelection?: boolean; readonly keepPendingJump?: boolean },
    ): Promise<void> => {
      userExplicitNewSessionRef.current = false;
      if (options?.keepPendingJump !== true) {
        pendingJumpTargetRef.current = undefined;
        pendingJumpLoadedSessionRef.current = undefined;
        if (pendingJumpTimerRef.current !== undefined) {
          window.clearTimeout(pendingJumpTimerRef.current);
          pendingJumpTimerRef.current = undefined;
        }
        if (correctiveJumpTimerRef.current !== undefined) {
          window.clearTimeout(correctiveJumpTimerRef.current);
          correctiveJumpTimerRef.current = undefined;
        }
        setActiveReplyAckMessageId(undefined);
      }
      const loadSeq = sessionLoadSeqRef.current + 1;
      sessionLoadSeqRef.current = loadSeq;
      const switchingSession = activeSessionIdRef.current !== sessionId;
      exportSessionAbortRef.current?.abort();
      exportSessionAbortRef.current = null;
      setExportingSessionMd(false);
      abortActiveSse();
      pendingBaselineUserCountRef.current = 0;
      const retainedFailedOnLoad = pendingUserMessagesRef.current.filter((item) => item.status === 'failed');
      pendingUserMessagesRef.current = retainedFailedOnLoad;
      setPendingUserMessages(retainedFailedOnLoad);
      setActiveLiveStep(undefined);

      if (switchingSession) {
        traceFetchAbortRef.current?.abort();
        traceFetchAbortRef.current = null;
        traceFetchSeqRef.current += 1;
        traceModeEpochRef.current += 1;
        highestTraceSeqRef.current = 0;
        setTraceDebugEnabled(false);
        setPendingNewSessionTraceEnabled(false);
        setTogglingTraceDebugMode(false);
        setTraceEvents([]);
        setTraceLatestSeq(0);
        setTraceHasMore(false);
        setTraceOldestSeq(null);
        setLoadingOlderTrace(false);
        setTraceError(undefined);
        setExpandedBlobHashes(new Set());
        atBottomRef.current = true;
        setShowScrollToBottom(false);
      }

      loadingSessionRef.current = true;
      setLoadingSession(true);
      setMobileNavOpen(false);
      try {
        const sessionRecord = await api.fetchSession(sessionId);
        if (sessionLoadSeqRef.current !== loadSeq) return;

        openFetchedSessionRecord(sessionRecord, {
          syncBotSelection: options?.syncBotSelection,
          switchingSession,
        });
        if (options?.keepPendingJump === true) {
          pendingJumpLoadedSessionRef.current = sessionRecord.id;
          setJumpTriggerSeq((prevSeq) => prevSeq + 1);
        }
      } catch (loadError: unknown) {
        if (sessionLoadSeqRef.current === loadSeq) {
          void message.error(`加载会话失败：${sharedUi.getReadableError(loadError)}`);
        }
      } finally {
        if (sessionLoadSeqRef.current === loadSeq) {
          loadingSessionRef.current = false;
          setLoadingSession(false);
        }
      }
    },
    [abortActiveSse, message, openFetchedSessionRecord],
  );

  /** 点击切换目标机器人：L3 同步解绑旧会话，优先恢复草稿或该 Bot 上次查看会话，并后台补拉该 Bot 列表。 */
  const handleSelectBot = react.useCallback(
    (targetBot: types.BotProfile): void => {
      //G L3 跨 Bot 写竞态防线：切 Bot 第一时间同步 detach 旧会话归属，阻断切入期间误写旧会话。
      activeSessionIdRef.current = undefined;
      activeSessionBotIdRef.current = undefined;
      setActiveSessionBotId(undefined);
      setSubSessionCrumb(undefined);
      setSelectedBotId(targetBot.id);
      setSelectedModel('');
      userExplicitlySelectedBotRef.current = true;
      selectedBotRef.current = targetBot;
      api.saveSelectedBotId(targetBot.id);
      setMobileNavOpen(false);
      userExplicitNewSessionRef.current = false;
      autoOpenedInitialSessionRef.current = true;
      setNewSessionNoticeByBot((prev) => {
        if (!Object.hasOwn(prev, targetBot.id)) return prev;

        const next = { ...prev };
        delete next[targetBot.id];
        return next;
      });

      const hasNewDraft = api.loadComposerDraft(`chat:new:${targetBot.id}`).trim().length > 0;
      const preferredForBot = sessionModel.pickSessionForBotEntry({
        bot: targetBot,
        sessions: recentSessionsRef.current,
        hiddenIds: hiddenSessionIdsRef.current,
        lastSessionByBot: lastSessionByBotRef.current,
        hasNewSessionDraft: hasNewDraft,
      });

      if (preferredForBot !== undefined) {
        void handleLoadSession(preferredForBot.id, { syncBotSelection: false });
        void fetchSessionsForBot(targetBot.id);
        return;
      }

      resetToBlankSession();
      void fetchSessionsForBot(targetBot.id).then((merged) => {
        if (selectedBotRef.current?.id !== targetBot.id) return;

        if (activeSessionIdRef.current !== undefined || userExplicitNewSessionRef.current || hasNewDraft) {
          return;
        }

        const freshMatch = sessionModel.pickSessionForBotEntry({
          bot: targetBot,
          sessions: merged,
          hiddenIds: hiddenSessionIdsRef.current,
          lastSessionByBot: lastSessionByBotRef.current,
          hasNewSessionDraft: false,
        });
        if (freshMatch !== undefined) {
          void handleLoadSession(freshMatch.id, { syncBotSelection: false });
        }
      });
    },
    [fetchSessionsForBot, handleLoadSession, resetToBlankSession],
  );

  /** Spoke 外部渠道导入成功闭环：刷新 Bot 列表，优先按返回的远程 Bot ID 或唯一新增项自动切换并聚焦输入。 */
  const handleSpokeImported = react.useCallback(
    async (importedEvent?: peerNodeModal.SpokeImportedEvent): Promise<boolean> => {
      const beforeIds = new Set(botListRef.current.map((entry) => entry.id));
      const fetched = await reloadBotList();
      if (fetched === undefined) return false;

      const targetBot = botSelectionHelpers.pickImportedRemoteBot({
        bots: fetched,
        beforeIds,
        importedResult: importedEvent?.result,
      });
      if (targetBot !== undefined) {
        setSpokeImportOpen(false);
        setPeerNodeModalOpen(false);
        handleSelectBot(targetBot);
        if (isCompactViewport) {
          setMobileChatOpen(true);
        }
        tiptapComposerRef.current?.setContent('');
        tiptapComposerRef.current?.focus();
        void message.success(`已接入 ${targetBot.name}，可直接开始对话`);
        return true;
      }
      return false;
    },
    [handleSelectBot, isCompactViewport, message, reloadBotList],
  );

  //M 首次进入应用完成机器人与服务端会话加载后，按 C.2 优先级自动进入当前选中 Bot 的目标会话。
  react.useEffect(() => {
    if (!authChecked || authRequired) return;
    if (loadingBots || !serverSessionsInitialized) return;
    if (autoOpenedInitialSessionRef.current) return;
    if (selectedBot === undefined) return;

    autoOpenedInitialSessionRef.current = true;
    if (activeSessionIdRef.current !== undefined || userExplicitNewSessionRef.current) return;
    if (submittingPostCount > 0 || pendingUserMessages.length > 0 || loadingSession) return;

    const hasNewDraft = api.loadComposerDraft(`chat:new:${selectedBot.id}`).trim().length > 0;
    const picked = sessionModel.pickSessionForBotEntry({
      bot: selectedBot,
      sessions: recentSessionsRef.current,
      hiddenIds: hiddenSessionIdsRef.current,
      lastSessionByBot: lastSessionByBotRef.current,
      hasNewSessionDraft: hasNewDraft,
    });
    if (picked !== undefined) {
      void handleLoadSession(picked.id, { syncBotSelection: false });
    }
  }, [
    authChecked,
    authRequired,
    loadingBots,
    serverSessionsInitialized,
    selectedBot,
    submittingPostCount,
    pendingUserMessages.length,
    loadingSession,
    handleLoadSession,
  ]);

  //M 聊天视图 2.5 秒低开销静默同步：实时汇聚飞书/外部 Relay 新消息与连发回执，绝不打断输入草稿或抢占当前焦点会话。
  react.useEffect(() => {
    if (!authChecked || authRequired) return;
    if (activeMode !== 'bots' || loadingSession) return;

    const controller = new AbortController();
    let syncInFlight = false;

    /** 执行单轮低开销静默多渠道同步（会话列表增量刷新 + 当前选中会话新消息无感合并）。 */
    const runSilentLiveSync = async (): Promise<void> => {
      if (controller.signal.aborted || syncInFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

      syncInFlight = true;
      try {
        const serverRes = await api.fetchServerSessions({ limit: 100, signal: controller.signal });
        if (controller.signal.aborted) return;

        let latestSessionsList = recentSessionsRef.current;
        const prevSessionIds = new Set(latestSessionsList.map((item) => item.id));
        if (serverRes.available && serverRes.sessions.length > 0) {
          const merged = sessionModel.mergeLocalAndServerSessions(
            latestSessionsList,
            serverRes.sessions,
            hiddenSessionIdsRef.current,
          );
          latestSessionsList = merged;
          if (!sessionModel.areSessionSummaryListsEqual(recentSessionsRef.current, merged)) {
            recentSessionsRef.current = merged;
            setRecentSessions(merged);
            api.saveLocalSessionList(merged);
          }
        }

        const currentBot = selectedBotRef.current;
        const currentSid = activeSessionIdRef.current;
        const composerDraft = (tiptapComposerRef.current?.getMarkdown() ?? '').trim();
        const hasComposerDraft = composerDraft.length > 0;

        //M L7 修复：空白页时自动进入当前 Bot 最新会话；已有查看中的会话时绝不抢焦点，仅在切换器展示轻量新会话提醒。
        if (currentBot !== undefined && !userExplicitNewSessionRef.current && !hasComposerDraft) {
          const latestForBot = sessionModel.findLatestSessionForBot(
            latestSessionsList,
            currentBot,
            hiddenSessionIdsRef.current,
          );
          const shouldAutoEnterBlank = currentSid === undefined && latestForBot !== undefined;
          const currentUpdatedAt = activeSessionSnapshotRef.current?.updatedAt ?? 0;
          const hasBrandNewExternalSession =
            currentSid !== undefined
            && latestForBot !== undefined
            && latestForBot.id !== currentSid
            && !prevSessionIds.has(latestForBot.id)
            && latestForBot.updatedAt >= currentUpdatedAt;

          if (shouldAutoEnterBlank && latestForBot !== undefined) {
            const incomingSession = await api.fetchSession(latestForBot.id, controller.signal);
            if (controller.signal.aborted) return;
            if (selectedBotRef.current?.id !== currentBot.id) return;
            if (activeSessionIdRef.current !== currentSid) return;
            if ((tiptapComposerRef.current?.getMarkdown() ?? '').trim().length > 0) return;

            atBottomRef.current = true;
            setShowScrollToBottom(false);
            applyStoredSessionRecord(incomingSession, undefined, false);
            window.requestAnimationFrame(() => {
              chatVirtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
            });
            return;
          }

          if (hasBrandNewExternalSession && latestForBot !== undefined) {
            let noticeLabel = '新会话已到达';
            if (sessionModel.isFeishuSessionMeta(latestForBot.id, latestForBot.channel)) {
              noticeLabel = '新会话 · 飞书';
            }
            setNewSessionNoticeByBot((prev) => {
              if (prev[currentBot.id] === noticeLabel) return prev;

              return { ...prev, [currentBot.id]: noticeLabel };
            });
          }
        }

        //M 当前已选中会话：若存在待确认乐观气泡（排除已失败气泡）或服务端摘要有变动/处于 running，静默拉取增量消息并滚到底部。
        const hasPendingOptimistic = pendingUserMessagesRef.current.some(
          (item) => item.sessionId === currentSid && item.status !== 'failed',
        );
        if (currentSid === undefined) return;

        if (sseAbortRef.current !== null && !hasPendingOptimistic && activeRelayPendingRef.current === undefined) {
          return;
        }

        const prevSnap = activeSessionSnapshotRef.current;
        const matchedServerItem = serverRes.sessions.find((item) => item.id === currentSid);
        if (
          !hasPendingOptimistic
          && matchedServerItem !== undefined
          && prevSnap !== undefined
          && prevSnap.id === currentSid
          && prevSnap.state !== 'running'
          && prevSnap.relayPendingKey === ''
          && matchedServerItem.state === prevSnap.state
          && matchedServerItem.steps === prevSnap.steps
          && matchedServerItem.updatedAt === prevSnap.updatedAt
          && matchedServerItem.reply === prevSnap.reply
          && sessionModel.buildRelayPendingCompareKey(matchedServerItem.relayPending) === prevSnap.relayPendingKey
        ) {
          return;
        }

        const freshRecord = await api.fetchSession(currentSid, controller.signal);
        if (controller.signal.aborted || activeSessionIdRef.current !== currentSid) return;

        if (!hasPendingOptimistic && !hasSessionRecordChanged(activeSessionSnapshotRef.current, freshRecord)) {
          return;
        }

        const prevTranscriptLen = activeTranscriptRef.current.length;
        const hasNewMessages = freshRecord.transcript.length > prevTranscriptLen;
        applyStoredSessionRecord(freshRecord, undefined, false);

        if (hasNewMessages && (atBottomRef.current || prevTranscriptLen === 0)) {
          window.requestAnimationFrame(() => {
            chatVirtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
          });
        }
      } catch {
        //G 静默同步偶发网络波动不弹错误提示，留待下轮 2.5 秒自动恢复。
      } finally {
        syncInFlight = false;
      }
    };

    const syncTimer = window.setInterval(() => {
      void runSilentLiveSync();
    }, LIVE_CHAT_SYNC_INTERVAL_MS);

    /** 标签页重新切回前台时立即补做一轮静默同步。 */
    const handleVisibilityLiveSync = (): void => {
      if (document.visibilityState === 'visible') {
        void runSilentLiveSync();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityLiveSync);

    return () => {
      controller.abort();
      window.clearInterval(syncTimer);
      document.removeEventListener('visibilitychange', handleVisibilityLiveSync);
    };
  }, [authChecked, authRequired, activeMode, loadingSession, applyStoredSessionRecord]);

  /** 按 sessionId 显式定位历史会话（L4 防静默跨 Bot：归属其他 Bot 时弹窗明确确认后再切换）。 */
  const handleLookupSession = react.useCallback(
    async (input: { readonly sessionId: string }): Promise<void> => {
      const cleanId = input.sessionId.trim();
      if (cleanId.length === 0 || cleanId.toLowerCase().startsWith('peer_')) {
        void message.warning('请输入合法的会话 ID（不支持 peer_ 隔离会话）');
        return;
      }

      try {
        const record = await api.fetchSession(cleanId);
        if (record.kind === 'guest') {
          void message.warning('访客会话不可在主窗口打开');
          return;
        }

        const currentBotId = selectedBotRef.current?.id ?? '';
        const recordBotId = record.botId.trim();
        const unhideAndOpen = (targetBot?: types.BotProfile): void => {
          const nextHidden = sessionModel.removeHiddenSessionId(hiddenSessionIdsRef.current, record.id);
          hiddenSessionIdsRef.current = nextHidden;
          setHiddenSessionIds(nextHidden);
          sessionModel.saveHiddenSessionIds(nextHidden);
          if (targetBot !== undefined) {
            selectedBotRef.current = targetBot;
            setSelectedBotId(targetBot.id);
            api.saveSelectedBotId(targetBot.id);
          }
          setSubSessionCrumb(undefined);
          openFetchedSessionRecord(record, { syncBotSelection: false, switchingSession: true });
        };

        if (recordBotId === currentBotId) {
          unhideAndOpen();
          return;
        }

        const ownerBot = botListRef.current.find((entry) => entry.id === recordBotId);
        if (ownerBot === undefined) {
          void message.warning(`该会话所属机器人（${record.botName || recordBotId || '未知'}）不在当前可用列表中`);
          return;
        }

        antd.Modal.confirm({
          title: '切换机器人并打开会话？',
          content: `该会话属于「${ownerBot.name}」，确认切换到该机器人并打开此会话吗？`,
          okText: `切换到 ${ownerBot.name} 并打开`,
          cancelText: '取消',
          onOk: () => {
            unhideAndOpen(ownerBot);
          },
        });
      } catch (lookupErr: unknown) {
        if (lookupErr instanceof api.JimuApiError && lookupErr.statusCode === 404) {
          void message.warning('未找到该会话，请核对 sessionId');
          return;
        }
        void message.error(`定位会话失败：${sharedUi.getReadableError(lookupErr)}`);
      }
    },
    [message, openFetchedSessionRecord],
  );

  /** 从当前列表隐藏指定会话（写入 hiddenSessions.v1 防 2.5 秒同步复活；隐藏活跃会话时回退同 Bot 下一条）。 */
  const handleHideSession = react.useCallback(
    (input: { readonly sessionId: string }): void => {
      const targetId = input.sessionId.trim();
      if (targetId.length === 0) return;

      const nextHidden = sessionModel.addHiddenSessionId(hiddenSessionIdsRef.current, targetId);
      hiddenSessionIdsRef.current = nextHidden;
      setHiddenSessionIds(nextHidden);
      sessionModel.saveHiddenSessionIds(nextHidden);

      const nextList = recentSessionsRef.current.filter((entry) => entry.id !== targetId);
      recentSessionsRef.current = nextList;
      setRecentSessions(nextList);
      api.saveLocalSessionList(nextList);

      if (activeSessionIdRef.current === targetId) {
        const currentBot = selectedBotRef.current;
        if (currentBot !== undefined) {
          const remaining = sessionModel.selectSessionsForBot({
            sessions: nextList,
            botId: currentBot.id,
            hiddenIds: nextHidden,
          });
          const nextFront = remaining.front[0];
          if (nextFront !== undefined) {
            void handleLoadSession(nextFront.id, { syncBotSelection: false });
            return;
          }
        }
        handleStartNewSession();
      }
    },
    [handleLoadSession, handleStartNewSession],
  );

  /** 从右栏「会话」页签或切换器打开会话（后台/子会话自动记录主会话返回面包屑且绝不静默切 Bot）。 */
  const handleOpenBotSession = react.useCallback(
    (input: botSessionsTab.OpenBotSessionInput): void => {
      const currentBotId = selectedBotRef.current?.id;
      if (currentBotId !== undefined) {
        setNewSessionNoticeByBot((prev) => {
          if (!Object.hasOwn(prev, currentBotId)) return prev;

          const next = { ...prev };
          delete next[currentBotId];
          return next;
        });
      }

      if (input.source === 'subsession' || input.source === 'background') {
        const fallbackParentId = input.parentSessionId ?? activeSessionIdRef.current;
        if (fallbackParentId !== undefined && fallbackParentId !== input.sessionId) {
          const parentEntry = recentSessionsRef.current.find((entry) => entry.id === fallbackParentId);
          setSubSessionCrumb({
            parentSessionId: fallbackParentId,
            parentTitle: parentEntry?.title ?? '主会话',
          });
        }
        void handleLoadSession(input.sessionId, { syncBotSelection: false });
        return;
      }

      setSubSessionCrumb(undefined);
      void handleLoadSession(input.sessionId, { syncBotSelection: false });
    },
    [handleLoadSession],
  );

  /** 打开右侧工作台并切至「会话」页签。 */
  const handleOpenSessionsPanelTab = react.useCallback((): void => {
    guideSeqRef.current += 1;
    setContextPanelOpen(true);
    setActiveContextTab('sessions');
    setContextPanelTabReq({ tab: 'sessions', seq: guideSeqRef.current });
  }, []);

  /** 降级使用异步 done 载荷或同步接口返回结果拼接本地兜底对话展示。 */
  const applyFallbackTurnResult = (params: {
    readonly sessionId: string;
    readonly userText: string;
    readonly attachments?: readonly types.ChatAttachment[];
    readonly model?: string;
    readonly replyText: string;
    readonly status: types.SessionState;
    readonly steps: number;
    readonly botName: string;
    readonly toolRecords: readonly types.ToolExecutionRecord[];
  }): void => {
    const nowTimestamp = Date.now();
    const fallbackAssistantMsg: types.SessionMessage = {
      role: 'assistant',
      text: params.replyText,
      toolCalls: params.toolRecords.map((recordItem) => ({
        id: recordItem.callId,
        name: recordItem.name,
        arguments: recordItem.arguments,
      })),
      timestamp: nowTimestamp,
    };
    const fallbackToolMsgs: types.SessionMessage[] = params.toolRecords.map((recordItem) => ({
      role: 'toolResult',
      text: recordItem.output,
      toolCallId: recordItem.callId,
      isError: recordItem.isError,
      timestamp: nowTimestamp,
    }));
    const fallbackModel = params.model ?? selectedBot?.model ?? '';
    let fallbackTitleSource = params.userText;
    if (fallbackTitleSource.trim().length === 0 && (params.attachments?.length ?? 0) > 0) {
      fallbackTitleSource = `[附件] ${params.attachments?.[0]?.name ?? '文件'}`;
    }
    setActiveTranscript((prevTranscript) => [
      ...prevTranscript,
      {
        role: 'user',
        text: params.userText,
        timestamp: nowTimestamp,
        from: 'web-ui',
        attachments: params.attachments,
      },
      ...fallbackToolMsgs,
      fallbackAssistantMsg,
    ]);
    setActiveSessionState(params.status);
    setActiveSteps(params.steps);
    setActiveReply(params.replyText);
    setActiveSessionBotLabel(params.botName);
    setActiveSessionModelLabel(fallbackModel);
    setActiveSessionWorkspace(selectedBot?.workspace ?? 'default');
    upsertLocalSession({
      id: params.sessionId,
      title: sessionModel.buildSessionTitle(fallbackTitleSource),
      botId: selectedBot?.id ?? '',
      botName: params.botName,
      model: fallbackModel,
      workspace: selectedBot?.workspace ?? 'default',
      state: params.status,
      steps: params.steps,
      kind: activeSessionKind,
      channel: activeSessionChannel,
      originSessionId: activeOriginSessionId,
      updatedAt: nowTimestamp,
    });
  };

  /**
   * 当某条乐观消息投递失败时，标记该气泡为 `failed` 并按需回滚运行态与乐观 relayPending，
   * 绝不静默删除用户文本，也不留下永不结束的转圈卡片或阻塞热更新。
   */
  const markPendingMessageFailed = (bubble: PendingUserMessageItem, sendError: unknown): void => {
    const readableError = sharedUi.getReadableError(sendError);
    const updatedList = pendingUserMessagesRef.current.map((item) => {
      if (item.localId !== bubble.localId) return item;

      return {
        ...item,
        accepted: false,
        status: 'failed' as const,
        errorMessage: readableError,
      };
    });
    pendingUserMessagesRef.current = updatedList;
    setPendingUserMessages(updatedList);

    const hasRemainingActivePending = updatedList.some(
      (item) => item.sessionId === bubble.sessionId && item.status !== 'failed',
    );
    if (!hasRemainingActivePending && activeSessionIdRef.current === bubble.sessionId) {
      const snap = activeSessionSnapshotRef.current;
      let restoredState: types.SessionState = 'idle';
      if (snap !== undefined && snap.id === bubble.sessionId) {
        restoredState = snap.state;
      }
      setActiveSessionState(restoredState);
      if (restoredState !== 'running') {
        setActiveLiveStep(undefined);
      }
      if (bubble.optimisticRelayPending) {
        setActiveMeta((prevMeta) => {
          const parsedPending = api.parseRelayPendingMeta(prevMeta.relayPending);
          if (
            parsedPending === undefined
            || parsedPending.matchedPrefix !== 'exclusive_bots'
            || parsedPending.relayMessageId !== undefined
          ) {
            return prevMeta;
          }
          const nextMeta = { ...prevMeta };
          delete nextMeta.relayPending;
          return nextMeta;
        });
      }
    }
    void message.error(`发送失败：${readableError}`);
  };

  /**
   * 将单条乐观气泡的 HTTP POST 投递排入 FIFO 串行链（新建发送与点击「↻ 重试」共用同一链路）。
   */
  const enqueuePendingMessagePost = async (bubble: PendingUserMessageItem): Promise<boolean> => {
    const targetSessionId = bubble.sessionId;
    const messagePayload = bubble.payload;

    const runHttpPost = async (): Promise<boolean> => {
      setSubmittingPostCount((prevCount) => prevCount + 1);
      try {
        let asyncAccepted: types.SendMessageAsyncResponse | undefined;
        try {
          asyncAccepted = await api.sendMessageAsync(messagePayload);
        } catch (asyncError: unknown) {
          const isUnsupportedAsync =
            asyncError instanceof api.JimuApiError
            && asyncError.statusCode === 404
            && (asyncError.code === 'HTTP_404' || asyncError.code === 'FST_ERR_NOT_FOUND');
          if (!isUnsupportedAsync) {
            throw asyncError;
          }
        }

        if (asyncAccepted === undefined) {
          //G 兼容不支持 /api/message/async 的极早期服务端，后台回退同步端点不阻塞后续输入。
          const syncResult = await api.sendMessage(messagePayload);
          if (activeSessionIdRef.current === targetSessionId) {
            try {
              const persistedSession = await api.fetchSession(syncResult.sessionId);
              if (activeSessionIdRef.current === targetSessionId) {
                applyStoredSessionRecord(persistedSession, bubble.fallbackSessionTitle, false);
              }
            } catch {
              applyFallbackTurnResult({
                sessionId: syncResult.sessionId,
                userText: bubble.text,
                attachments: bubble.attachments,
                model: bubble.overrideModel,
                replyText: syncResult.reply,
                status: syncResult.status,
                steps: syncResult.steps,
                botName: syncResult.bot,
                toolRecords: syncResult.toolRecords,
              });
            }
          }
          return true;
        }

        const acceptedSessionId = asyncAccepted.sessionId;
        const isStillOnTargetSession = activeSessionIdRef.current === targetSessionId;
        if (isStillOnTargetSession) {
          activeSessionIdRef.current = acceptedSessionId;
          setActiveSessionId(acceptedSessionId);
          setActiveSessionBotLabel(asyncAccepted.botName);
        }
        //M UI-1 修复：无论用户是否已切离原会话，均立即更新或清理该乐观气泡，绝不残留「发送中…」幽灵气泡。
        setPendingUserMessages((prevItems) => {
          let updated: PendingUserMessageItem[] = prevItems.filter((item) => item.localId !== bubble.localId);
          if (isStillOnTargetSession) {
            updated = prevItems.map((item) => {
              if (item.localId !== bubble.localId) return item;

              return {
                ...item,
                sessionId: acceptedSessionId,
                accepted: true,
                status: 'accepted' as const,
                errorMessage: undefined,
              };
            });
          }
          pendingUserMessagesRef.current = updated;
          return updated;
        });

        let localSteps = 0;
        let localKind: types.BotSessionKind = 'front';
        let localChannel: string | undefined;
        let localOriginSessionId = '';
        if (isStillOnTargetSession) {
          localSteps = activeSteps;
          localKind = activeSessionKind;
          localChannel = activeSessionChannel;
          localOriginSessionId = activeOriginSessionId;
        }
        upsertLocalSession({
          id: acceptedSessionId,
          title: sessionModel.buildSessionTitle(bubble.fallbackSessionTitle),
          botId: asyncAccepted.botId,
          botName: asyncAccepted.botName,
          model: bubble.overrideModel ?? bubble.botDefaultModel,
          workspace: bubble.targetWorkspace ?? 'default',
          state: 'running',
          steps: localSteps,
          kind: localKind,
          channel: localChannel,
          originSessionId: localOriginSessionId,
          updatedAt: Date.now(),
        });

        if (activeSessionIdRef.current === acceptedSessionId) {
          //M #416：无论内部 Bot 还是外部 Relay 派发，均复用单条 SSE 实时监听并发回信帧（外部 AI 仍免弹重连告警）。
          ensureSessionSseWatcher(acceptedSessionId, bubble.initialAfterSeq);
          if (bubble.isRelayBoundTurn) {
            scheduleQuickSessionSync(acceptedSessionId, 100);
          }
        }
        return true;
      } catch (sendError: unknown) {
        markPendingMessageFailed(bubble, sendError);
        //G 失败气泡已原位保留在消息流中并附带「↻ 重试 / × 移除」，返回 true 避免编辑器重复回填造成双份文本。
        return true;
      } finally {
        setSubmittingPostCount((prevCount) => Math.max(0, prevCount - 1));
      }
    };

    //M 仅串行化极速 HTTP POST（~5ms），确保连发多条按按下回车顺序入队，绝不等待模型或外部 AI 回复。
    let postResultPromise: Promise<boolean> = Promise.resolve(true);
    const prevChain = sendPostChainRef.current;
    sendPostChainRef.current = prevChain.then(async () => {
      postResultPromise = runHttpPost();
      await postResultPromise;
    });
    await sendPostChainRef.current;
    return postResultPromise;
  };

  /** 点击失败气泡的「↻ 重试」按钮：原地复原排队态并复用原始载荷重新投递。 */
  const handleRetryPendingMessage = (localId: string): void => {
    const targetItem = pendingUserMessagesRef.current.find(
      (item) => item.localId === localId && item.status === 'failed',
    );
    if (targetItem === undefined) return;

    const retryNow = Date.now();
    const retriedBubble: PendingUserMessageItem = {
      ...targetItem,
      createdAt: retryNow,
      accepted: false,
      status: 'queued',
      errorMessage: undefined,
    };
    const nextList = pendingUserMessagesRef.current.map((item) => {
      if (item.localId !== localId) return item;

      return retriedBubble;
    });
    pendingUserMessagesRef.current = nextList;
    setPendingUserMessages(nextList);

    if (activeSessionIdRef.current === targetItem.sessionId) {
      setActiveSessionState('running');
      const activeBotSnap = selectedBotRef.current ?? selectedBot;
      if (targetItem.optimisticRelayPending && activeBotSnap?.exclusiveHelper !== undefined) {
        const helperInfo = activeBotSnap.exclusiveHelper;
        setActiveMeta((prevMeta) => {
          if (api.parseRelayPendingMeta(prevMeta.relayPending) !== undefined) return prevMeta;

          return {
            ...prevMeta,
            relayPending: {
              workerId: helperInfo.workerId,
              displayName: helperInfo.displayName,
              matchedPrefix: 'exclusive_bots',
              forwardedAt: retryNow,
            },
          };
        });
      }
      if (!targetItem.isRelayBoundTurn) {
        setActiveLiveStep((prevStep) => prevStep ?? '正在重新发送…');
      }
    }

    void enqueuePendingMessagePost(retriedBubble);
  };

  /** 点击失败气泡的「× 移除」按钮：从消息流移除该失败条目，并在空白失败会话下保持干净 idle 状态。 */
  const handleDismissPendingMessage = (localId: string): void => {
    const removedItem = pendingUserMessagesRef.current.find((item) => item.localId === localId);
    const filtered = pendingUserMessagesRef.current.filter((item) => item.localId !== localId);
    pendingUserMessagesRef.current = filtered;
    setPendingUserMessages(filtered);

    if (removedItem !== undefined && activeSessionIdRef.current === removedItem.sessionId) {
      const hasAnyActiveForSession = filtered.some(
        (item) => item.sessionId === removedItem.sessionId && item.status !== 'failed',
      );
      if (!hasAnyActiveForSession && activeSessionSnapshotRef.current === undefined) {
        setActiveSessionState('idle');
        setActiveLiveStep(undefined);
      }
    }
  };

  /**
   * 非阻塞发送用户消息（像飞书/微信一样支持无限连续发问，永不锁死输入框）：
   * 立即追加乐观用户气泡并按 FIFO 顺序投递 POST ./api/message/async (202 Accepted)，
   * 返回 202 后即刻返回 true 释放发送周期，后台共享单条 SSE 流持续同步状态与回信。
   */
  const handleSendMessage = async (
    draftMarkdownText: string,
    attachedFiles?: readonly types.ChatAttachment[],
    sendOptions?: tiptapComposer.TiptapComposerSendOptions,
  ): Promise<boolean> => {
    const cleanedDraft = draftMarkdownText.trim();
    const normalizedAttachments = attachedFiles ?? [];
    const hasMessageInput = cleanedDraft.length > 0 || normalizedAttachments.length > 0;
    if (!hasMessageInput) return false;

    //G L3 跨 Bot 写入竞态防线：会话切换加载中、后台只读会话或归属不一致时阻止发送并保留草稿。
    if (loadingSessionRef.current) {
      void message.info('正在切换会话，请稍候片刻再发送');
      return false;
    }
    if (activeSessionKind === 'background') {
      void message.warning('后台任务会话仅供查看，请返回主会话继续对话');
      return false;
    }

    const activeBotSnapshot = selectedBotRef.current ?? selectedBot;
    const targetBotArg = activeBotSnapshot?.id;
    if (
      activeSessionBotIdRef.current !== undefined
      && targetBotArg !== undefined
      && activeSessionBotIdRef.current !== targetBotArg
    ) {
      void message.warning('会话归属不一致，已阻止发送');
      return false;
    }

    userExplicitNewSessionRef.current = false;
    const isBrandNewSession = activeSessionIdRef.current === undefined;
    let targetSessionId = activeSessionIdRef.current;
    if (targetSessionId === undefined) {
      targetSessionId = createClientSessionId();
      activeSessionIdRef.current = targetSessionId;
      activeSessionBotIdRef.current = targetBotArg;
      setActiveSessionId(targetSessionId);
      setActiveSessionBotId(targetBotArg);
      highestTraceSeqRef.current = 0;
      setTraceEvents([]);
      setTraceLatestSeq(0);
      setTraceHasMore(false);
      setTraceOldestSeq(null);
      setLoadingOlderTrace(false);
    }

    let initialAfterSeq = 0;
    if (!isBrandNewSession) {
      initialAfterSeq = highestTraceSeqRef.current;
    }

    const targetWorkspace = activeBotSnapshot?.workspace;
    const exclusiveHelperInfo = activeBotSnapshot?.exclusiveHelper;
    const isRemotePeerTurn = activeBotSnapshot?.isRemotePeer === true;
    const isRelayBoundTurn = exclusiveHelperInfo !== undefined || isRemotePeerTurn || cleanedDraft.startsWith('@@');

    let overrideModel: string | undefined;
    if (selectedModel.trim().length > 0 && exclusiveHelperInfo === undefined && !isRemotePeerTurn) {
      overrideModel = selectedModel.trim();
    }
    let attachmentsPayload: readonly types.ChatAttachment[] | undefined;
    if (normalizedAttachments.length > 0) {
      attachmentsPayload = normalizedAttachments;
    }
    let fallbackSessionTitle = cleanedDraft;
    if (fallbackSessionTitle.length === 0 && normalizedAttachments.length > 0) {
      fallbackSessionTitle = `[附件] ${normalizedAttachments[0]?.name ?? '文件'}`;
    }

    let debugFlag: boolean | undefined;
    if (sendOptions?.debug === true) {
      debugFlag = true;
    }
    let initialTraceFlag: boolean | undefined;
    if (isBrandNewSession && pendingNewSessionTraceEnabledRef.current) {
      initialTraceFlag = true;
      setPendingNewSessionTraceEnabled(false);
    }

    pendingMsgSeqRef.current += 1;
    const nowTimestamp = Date.now();
    const localBubbleId = `opt_${String(nowTimestamp)}_${String(pendingMsgSeqRef.current)}`;
    let outgoingText = cleanedDraft;
    if (quotedMessage !== null) {
      const quotePrefix = replyQuoteBar.buildQuotedMessagePrefix(quotedMessage);
      outgoingText = `${quotePrefix}${cleanedDraft}`;
      setQuotedMessage(null);
    }
    autoAckCtrlRef.current?.ackSessionOnSend(targetSessionId, replyAckEnabledRef.current);

    const messagePayload: types.SendMessagePayload = {
      text: outgoingText,
      bot: targetBotArg,
      from: 'web-ui',
      workspace: targetWorkspace,
      sessionId: targetSessionId,
      model: overrideModel,
      attachments: attachmentsPayload,
      debug: debugFlag,
      traceEnabled: initialTraceFlag,
      clientMsgId: localBubbleId,
    };
    const hasCurrentActivePending = pendingUserMessagesRef.current.some(
      (item) => item.sessionId === targetSessionId && item.status !== 'failed',
    );
    if (!hasCurrentActivePending) {
      pendingBaselineUserCountRef.current = activeTranscriptRef.current.filter((entry) => entry.role === 'user').length;
    }

    const optimisticRelayPending =
      (exclusiveHelperInfo !== undefined || isRemotePeerTurn)
      && api.parseRelayPendingMeta(activeMeta.relayPending) === undefined;

    const optimisticBubble: PendingUserMessageItem = {
      localId: localBubbleId,
      sessionId: targetSessionId,
      text: outgoingText,
      attachments: attachmentsPayload,
      createdAt: nowTimestamp,
      accepted: false,
      status: 'queued',
      payload: messagePayload,
      fallbackSessionTitle,
      isRelayBoundTurn,
      optimisticRelayPending,
      initialAfterSeq,
      overrideModel,
      targetWorkspace,
      botDefaultModel: activeBotSnapshot?.model ?? '',
    };
    const nextPendingList = [...pendingUserMessagesRef.current, optimisticBubble];
    pendingUserMessagesRef.current = nextPendingList;
    setPendingUserMessages(nextPendingList);

    atBottomRef.current = true;
    setShowScrollToBottom(false);
    setActiveSessionState('running');
    if (exclusiveHelperInfo !== undefined) {
      setActiveMeta((prevMeta) => {
        if (api.parseRelayPendingMeta(prevMeta.relayPending) !== undefined) return prevMeta;

        return {
          ...prevMeta,
          relayPending: {
            workerId: exclusiveHelperInfo.workerId,
            displayName: exclusiveHelperInfo.displayName,
            matchedPrefix: 'exclusive_bots',
            forwardedAt: nowTimestamp,
          },
        };
      });
    }
    if (exclusiveHelperInfo === undefined && isRemotePeerTurn && activeBotSnapshot !== undefined) {
      setActiveMeta((prevMeta) => {
        if (api.parseRelayPendingMeta(prevMeta.relayPending) !== undefined) return prevMeta;

        return {
          ...prevMeta,
          relayPending: {
            workerId: `remote:${activeBotSnapshot.remoteStatus?.nodeId ?? 'hub'}`,
            displayName: activeBotSnapshot.name,
            matchedPrefix: 'remote_peer',
            description: '已送达远程，处理中…',
            forwardedAt: nowTimestamp,
          },
        };
      });
    }
    if (!isRelayBoundTurn) {
      setActiveLiveStep((prevStep) => prevStep ?? '已发送，等待回复…');
    }
    window.requestAnimationFrame(() => {
      chatVirtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
    });

    return enqueuePendingMessagePost(optimisticBubble);
  };

  /** 主动停止正在运行的内部模型会话：调用 POST ./api/sessions/:id/stop 并中止当前 SSE 订阅。 */
  const handleStopSending = react.useCallback((): void => {
    const targetSessionId = activeSessionIdRef.current;
    abortActiveSse();
    setActiveLiveStep(undefined);

    if (targetSessionId === undefined) {
      void message.info('已中止当前发送请求');
      return;
    }

    setActiveSessionState('stopped');
    void api
      .stopSession(targetSessionId)
      .then(async (stopRes) => {
        if (stopRes.stopped) {
          void message.info('已停止当前会话执行');
        }
        try {
          const refreshed = await api.fetchSession(targetSessionId);
          if (activeSessionIdRef.current === targetSessionId) {
            applyStoredSessionRecord(refreshed, undefined, false);
          }
        } catch {
          //G 忽略停止后立即拉取轨迹的瞬时失败。
        }
      })
      .catch((stopErr: unknown) => {
        void message.warning(`停止会话请求异常：${sharedUi.getReadableError(stopErr)}`);
      });
  }, [abortActiveSse, applyStoredSessionRecord, message]);

  /** 登录成功或更新令牌后触发全量数据刷新（bots、tasks、sessions、me、programs、approvals、trace）。 */
  const triggerFullAuthRefresh = react.useCallback((): void => {
    approvalAuthBlockedRef.current = false;
    setHasSavedToken(api.getSavedAuthToken().length > 0);
    setTasksRefreshNonce((prevNonce) => prevNonce + 1);
    traceLoadedContextRef.current = null;
    setTraceRefreshNonce((prevNonce) => prevNonce + 1);
    void refreshHealth();
    void refreshBots();
    void refreshServerSessions();
    void refreshPrograms();
    void refreshWorkspaces();
    void refreshSettings({ silent: true });
    void refreshApprovals({ silent: true });
    void refreshCurrentUser().then((meRes) => {
      if (settingsOpen) {
        void refreshSettings();
        if (meRes?.user.role === 'boss_admin') {
          void refreshManagedUsers();
        }
      }
    });
  }, [
    refreshHealth,
    refreshBots,
    refreshServerSessions,
    refreshPrograms,
    refreshWorkspaces,
    refreshApprovals,
    refreshCurrentUser,
    refreshSettings,
    refreshManagedUsers,
    settingsOpen,
  ]);

  /** 退出当前登录账号：吊销会话并清空本地令牌，切回干净全屏登录门户。 */
  const handleLogoutCurrentUser = react.useCallback(async (): Promise<void> => {
    await api.logoutCurrentSession();
    setHasSavedToken(false);
    setAuthMe(undefined);
    setManagedUsers([]);
    setManagedUsersError(undefined);
    setServerSessionsInitialized(false);
    autoOpenedInitialSessionRef.current = false;
    userExplicitNewSessionRef.current = false;
    setSettingsOpen(false);
    setTokenModalOpen(false);
    setTokenModalDefaultTab('password');
    setTokenModalHint('已退出登录，请输入用户名和密码重新登录 JimuBots：');
    setAuthRequired(true);
    traceLoadedContextRef.current = null;
    setAuthGateResetSeq((prevSeq) => prevSeq + 1);
    void message.info('已退出登录');
  }, [message]);

  /** 全屏登录门户通过令牌登录时先核验令牌有效性，通过后再切换进入完整控制台。 */
  const handleGateSaveToken = react.useCallback(
    async (nextToken: string): Promise<void> => {
      const cleanToken = nextToken.trim();
      api.saveAuthToken(cleanToken);
      setHasSavedToken(cleanToken.length > 0);
      if (cleanToken.length === 0) {
        void message.info('已清除本地保存的令牌');
        return;
      }

      setVerifyingGateToken(true);
      try {
        const probeRes = await api.probeAuthStatus();
        if (probeRes.status === 'unauthenticated') {
          void message.error('令牌无效或已过期，请核对后重试');
          return;
        }
        setAuthMe(probeRes.me);
        setAuthRequired(false);
        approvalAuthBlockedRef.current = false;
        setTasksRefreshNonce((prevNonce) => prevNonce + 1);
        traceLoadedContextRef.current = null;
        setTraceRefreshNonce((prevNonce) => prevNonce + 1);
        void message.success('远端访问令牌已验证并进入工作台');
      } finally {
        setVerifyingGateToken(false);
      }
    },
    [message],
  );

  /** 打开登录 / 远端令牌弹窗（可指定默认标签页）。 */
  const handleOpenAuthModal = react.useCallback((preferredTab: 'password' | 'token' = 'password'): void => {
    setTokenModalDefaultTab(preferredTab);
    if (preferredTab === 'token') {
      setTokenModalHint('本机回环（127.0.0.1 / ::1）默认免令牌访问；远端访问可在此填写 Bearer Token：');
      setTokenModalOpen(true);
      return;
    }
    setTokenModalHint('请输入用户名与密码登录 JimuBots；也可切换至「🔑 令牌登录」使用 Bearer Token：');
    setTokenModalOpen(true);
  }, []);

  /** 打开统一设置抽屉并刷新当前账号、用户列表（管理员）、轨迹存储统计、脱敏配置与外部程序列表。 */
  const handleOpenSettingsDrawer = (): void => {
    setMobileSettingsActive(false);
    setSettingsOpen(true);
    void refreshSettings();
    void refreshPrograms();
    void refreshCurrentUser().then((meRes) => {
      if (meRes?.user.role === 'boss_admin' || meRes?.role === 'boss_admin') {
        void refreshManagedUsers();
        void refreshTraceStats();
      }
    });
  };
  openSettingsDrawerRef.current = handleOpenSettingsDrawer;

  /** 手机端切换到第四栏「⚙ 设置」完整视图并刷新外观/模型健康/账号配置与存储统计数据。 */
  const handleOpenMobileSettingsTab = (): void => {
    setMobileSettingsActive(true);
    setMobileNavOpen(false);
    void refreshModelsHealthSnapshot();
    void refreshSettings();
    void refreshPrograms();
    void refreshCurrentUser().then((meRes) => {
      if (meRes?.user.role === 'boss_admin' || meRes?.role === 'boss_admin') {
        void refreshManagedUsers();
        void refreshTraceStats();
      }
    });
  };

  /** 手机端在「对话」列表点击某机器人，切入其上次查看或最新会话（或空白会话）并进入全屏聊天页。 */
  const handleEnterBotChatMobile = (targetBot: types.BotProfile): void => {
    setMobileSettingsActive(false);
    handleSelectBot(targetBot);
    setMobileChatOpen(true);
  };

  /** 打开交互式功能引导目录中心（同时先收起正在播放的聚光灯以免叠层干扰）。 */
  const handleOpenGuideHub = react.useCallback((): void => {
    setActiveGuideTour(undefined);
    setMobileNavOpen(false);
    setGuideHubOpen(true);
  }, []);

  /** 启动指定专题或精准定位某一步聚光灯实地引导。 */
  const handleStartGuideTour = react.useCallback((topicId: string, stepIndex = 0): void => {
    setGuideHubOpen(false);
    guideSeqRef.current += 1;
    setActiveGuideTour({
      topicId,
      stepIndex,
      launchSeq: guideSeqRef.current,
    });
  }, []);

  /** 在聚光灯进入指定步骤前自动准备页面模式、设置抽屉、右侧工作台页签、任务详情或教程视角。 */
  const handlePrepareGuideStep = react.useCallback(
    (step: guideData.GuideStepSpec): void => {
      setMobileNavOpen(false);
      setMobileSettingsActive(false);
      handleSelectPrimaryMode(step.mode);

      if (step.mode === 'bots') {
        if (step.id === 'bots-selector') {
          setMobileChatOpen(false);
        }
        if (
          step.id === 'bots-context-bar'
          || step.id === 'bots-composer-stop'
          || step.id === 'bots-trace-drawer'
          || step.id === 'bots-approval-drawer'
        ) {
          setMobileChatOpen(true);
        }
      }

      if (step.openSettings === true) {
        openSettingsDrawerRef.current();
      }
      if (step.openSettings !== true) {
        setSettingsOpen(false);
      }

      if (step.id === 'bots-trace-drawer') {
        guideSeqRef.current += 1;
        setContextPanelOpen(true);
        setActiveContextTab('trace');
        setContextPanelTabReq({ tab: 'trace', seq: guideSeqRef.current });
      }
      if (step.id === 'bots-approval-drawer') {
        guideSeqRef.current += 1;
        setContextPanelOpen(true);
        setActiveContextTab('approval');
        setContextPanelTabReq({ tab: 'approval', seq: guideSeqRef.current });
      }

      if (step.mode === 'tasks' || step.tasksPaneFocus !== undefined) {
        setTasksSubTab('pool');
      }
      if (step.tasksPaneFocus !== undefined) {
        guideSeqRef.current += 1;
        setTasksGuideCmd({ focus: step.tasksPaneFocus, seq: guideSeqRef.current });
      }
      if (step.workspaceMobileTab !== undefined) {
        guideSeqRef.current += 1;
        setWsGuideTabCmd({ tab: step.workspaceMobileTab, seq: guideSeqRef.current });
      }
      if (step.tutorialTab !== undefined) {
        setArchSubTab('tutorial');
        guideSeqRef.current += 1;
        setTutGuideTabReq({ tab: step.tutorialTab, seq: guideSeqRef.current });
      }
    },
    [handleSelectPrimaryMode],
  );

  /** 走完专题最后一步时自动持久化完成状态到本地缓存与后端 SQLite 偏好并弹出轻提示。 */
  const handleFinishGuideTopic = react.useCallback(
    (topicId: string): void => {
      guidePrefsMutationRef.current += 1;
      const nextCompleted = guideData.markGuideCompleted(topicId);
      setCompletedGuideIds(nextCompleted);
      void api.patchUserPreferences({ completedGuides: nextCompleted });
      const finishedTopic = guideData.getGuideTopicById(topicId);
      setActiveGuideTour(undefined);
      void message.success(`🎉 已完成「${finishedTopic?.title ?? topicId}」实地引导！`);
    },
    [message],
  );

  /** 重置全部交互引导学习进度并同步写回后端 SQLite 偏好。 */
  const handleResetGuideProgress = react.useCallback((): void => {
    guidePrefsMutationRef.current += 1;
    const resetIds = guideData.resetCompletedGuides();
    setCompletedGuideIds(resetIds);
    void api.patchUserPreferences({ completedGuides: resetIds });
    void message.info('已重置交互引导学习进度');
  }, [message]);

  /** 修改指定机器人的自定义显示图标并本地持久化。 */
  const handleChangeBotAvatar = react.useCallback((botId: string, nextEmoji: string): void => {
    const updatedMap = api.saveBotAvatar({ botId, emoji: nextEmoji });
    setBotAvatarMap(updatedMap);
  }, []);

  /** 一键导出当前选中会话为 Obsidian 兼容 Markdown 文件。 */
  const handleExportActiveSessionMarkdown = async (): Promise<void> => {
    const targetSessionId = activeSessionIdRef.current;
    if (targetSessionId === undefined || targetSessionId.trim().length === 0) return;
    if (exportingSessionMd) return;

    exportSessionAbortRef.current?.abort();
    const controller = new AbortController();
    exportSessionAbortRef.current = controller;
    setExportingSessionMd(true);
    try {
      const exportResult = await api.exportSessionMarkdown(targetSessionId, controller.signal);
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

  /** 切换当前会话（或空白待新建会话）是否持续录制事件轨迹（POST ./api/sessions/:id/trace-mode）。 */
  const handleToggleTraceDebugMode = async (nextEnabled: boolean): Promise<void> => {
    const targetSessionId = activeSessionIdRef.current;
    if (targetSessionId === undefined) {
      traceModeEpochRef.current += 1;
      setPendingNewSessionTraceEnabled(nextEnabled);
      if (nextEnabled) {
        void message.success('已为下一新会话预设调试录制');
      }
      if (!nextEnabled) {
        void message.info('已取消下一新会话调试录制预设');
      }
      return;
    }
    if (togglingTraceDebugMode) return;

    traceModeEpochRef.current += 1;
    const toggleEpoch = traceModeEpochRef.current;
    setTogglingTraceDebugMode(true);
    try {
      const modeRes = await api.updateSessionTraceMode({
        sessionId: targetSessionId,
        enabled: nextEnabled,
      });
      if (traceModeEpochRef.current !== toggleEpoch || activeSessionIdRef.current !== targetSessionId) {
        return;
      }

      setTraceDebugEnabled(modeRes.enabled);
      setTraceRecordMode(modeRes.recordMode);
      if (modeRes.enabled) {
        void message.success('已开启本会话调试录制');
      }
      if (!modeRes.enabled) {
        void message.info('已关闭本会话调试录制');
      }
    } catch (toggleError: unknown) {
      if (traceModeEpochRef.current === toggleEpoch && activeSessionIdRef.current === targetSessionId) {
        void message.error(`切换调试录制状态失败：${sharedUi.getReadableError(toggleError)}`);
      }
    } finally {
      if (traceModeEpochRef.current === toggleEpoch) {
        setTogglingTraceDebugMode(false);
      }
    }
  };

  /** 清空当前会话已录制的事件轨迹（DELETE ./api/sessions/:id/trace），不影响其他会话。 */
  const handleClearSessionTrace = async (): Promise<void> => {
    const targetSessionId = activeSessionIdRef.current;
    if (targetSessionId === undefined || clearingTrace) return;

    const abortInflightTraceFetch = (): void => {
      traceFetchAbortRef.current?.abort();
      traceFetchAbortRef.current = null;
      traceFetchSeqRef.current += 1;
    };

    //G 立即中止所有在途轨迹拉取并递增请求序号，防止旧 GET 响应在清空后回填已删除事件。
    abortInflightTraceFetch();
    setLoadingTrace(false);
    setLoadingOlderTrace(false);
    setClearingTrace(true);
    try {
      const clearRes = await api.clearSessionTrace({ sessionId: targetSessionId });
      if (activeSessionIdRef.current !== targetSessionId) return;

      abortInflightTraceFetch();
      traceLoadedContextRef.current = null;
      setTraceEvents([]);
      setTraceLatestSeq(0);
      setTraceHasMore(false);
      setTraceOldestSeq(null);
      setLoadingTrace(false);
      setLoadingOlderTrace(false);
      highestTraceSeqRef.current = 0;
      setExpandedBlobHashes(new Set());
      setTraceError(undefined);
      void message.success(`已清空本会话 ${String(clearRes.deletedCount)} 条事件轨迹`);
    } catch (clearError: unknown) {
      void message.error(`清空会话轨迹失败：${sharedUi.getReadableError(clearError)}`);
    } finally {
      setClearingTrace(false);
    }
  };

  /** 按需展开或收起去重快照（命中前端内存哈希缓存时零网络请求）。 */
  const handleToggleTraceBlob = async (blobHash: string): Promise<void> => {
    if (expandedBlobHashes.has(blobHash)) {
      setExpandedBlobHashes((prevSet) => {
        const nextSet = new Set(prevSet);
        nextSet.delete(blobHash);
        return nextSet;
      });
      return;
    }

    setExpandedBlobHashes((prevSet) => {
      const nextSet = new Set(prevSet);
      nextSet.add(blobHash);
      return nextSet;
    });

    if (blobCacheRef.current.has(blobHash)) return;
    if (loadingBlobHashesRef.current.has(blobHash)) return;

    loadingBlobHashesRef.current.add(blobHash);
    setLoadingBlobHashes(new Set(loadingBlobHashesRef.current));
    setBlobErrors((prevMap) => {
      const nextMap = new Map(prevMap);
      nextMap.delete(blobHash);
      return nextMap;
    });

    try {
      const blobRecord = await api.fetchTraceBlob(blobHash);
      blobCacheRef.current.set(blobHash, blobRecord);
      setBlobCache(new Map(blobCacheRef.current));
    } catch (blobLoadError: unknown) {
      setBlobErrors((prevMap) => {
        const nextMap = new Map(prevMap);
        if (blobLoadError instanceof api.JimuApiError && blobLoadError.statusCode === 404) {
          nextMap.set(blobHash, '快照暂不可用（HTTP 404，可能已清理或未挂载 trace 插件）');
          return nextMap;
        }
        nextMap.set(blobHash, `加载快照失败：${sharedUi.getReadableError(blobLoadError)}`);
        return nextMap;
      });
    } finally {
      loadingBlobHashesRef.current.delete(blobHash);
      setLoadingBlobHashes(new Set(loadingBlobHashesRef.current));
    }
  };

  /** 更新单张待审工单的备注输入框草稿。 */
  const handleChangeApprovalNote = (requestId: string, nextNote: string): void => {
    setApprovalNoteDrafts((prevMap) => {
      const nextMap = new Map(prevMap);
      nextMap.set(requestId, nextNote);
      return nextMap;
    });
  };

  /** 提交人工审批批准或拒绝决议，并即时刷新工单列表。 */
  const handleDecideApproval = async (requestId: string, approve: boolean): Promise<void> => {
    const noteText = approvalNoteDrafts.get(requestId);
    setDecidingApprovalId(requestId);
    try {
      await api.decideApproval({
        requestId,
        approve,
        note: noteText,
      });
      setApprovalNoteDrafts((prevMap) => {
        const nextMap = new Map(prevMap);
        nextMap.delete(requestId);
        return nextMap;
      });
      if (approve) {
        void message.success('已批准该审批工单');
      }
      if (!approve) {
        void message.info('已拒绝该审批工单');
      }
      await refreshApprovals();
    } catch (decideError: unknown) {
      if (decideError instanceof api.JimuApiError && decideError.statusCode === 409) {
        void message.warning(sharedUi.getReadableError(decideError));
        await refreshApprovals();
        return;
      }
      void message.error(`提交审批决议失败：${sharedUi.getReadableError(decideError)}`);
      await refreshApprovals();
    } finally {
      setDecidingApprovalId(undefined);
    }
  };

  /** 读取节点级审批放行模式配置（GET ./api/approvals/settings；非管理员或未挂载时静默降级）。 */
  const refreshApprovalSettings = react.useCallback(async (): Promise<void> => {
    if (!capabilitiesRef.current.approvals) {
      setApprovalSettingsAvailable(false);
      return;
    }
    try {
      const cfg = await api.fetchApprovalSettings();
      setApprovalSettingsAvailable(cfg.available);
      setApprovalMode(cfg.mode);
    } catch {
      setApprovalSettingsAvailable(false);
    }
  }, []);

  /** 切换节点级审批放行模式（manual 人工逐条审批 / ai_auto JEV 低风险自动放行）。 */
  const handleChangeApprovalMode = react.useCallback(
    async (nextMode: types.ApprovalMode): Promise<void> => {
      setUpdatingApprovalMode(true);
      try {
        const updated = await api.updateApprovalSettings({ mode: nextMode });
        setApprovalMode(updated.mode);
        setApprovalSettingsAvailable(updated.available);
        if (updated.mode === 'ai_auto') {
          void message.success('已切换为「JEV 低风险自动放行 (ai_auto)」（硬红线仍强制拦截/转人工）');
          return;
        }
        void message.info('已切换为「人工逐条审批 (manual)」模式');
      } catch (err: unknown) {
        void message.error(`保存审批放行模式失败：${sharedUi.getReadableError(err)}`);
      } finally {
        setUpdatingApprovalMode(false);
      }
    },
    [message],
  );

  /** 拉取「待阅回复」功能配置开关状态（默认 false，服务端 404 时静默关闭）。 */
  const refreshReplyAckSettings = react.useCallback(async (): Promise<boolean> => {
    if (!capabilitiesRef.current.replyAck) {
      setReplyAckEnabled(false);
      return false;
    }
    try {
      const cfg = await api.fetchReplyAckSettings();
      setReplyAckEnabled(cfg.enabled);
      if (!cfg.enabled) {
        setReplyAckDrawerOpen(false);
        setUnackedReplies([]);
        setUnackedTotalCount(0);
        setActiveSessionReplyAcks([]);
        setReplyAckError(undefined);
      }
      return cfg.enabled;
    } catch {
      return replyAckEnabledRef.current;
    }
  }, []);

  /** 拉取全局未读 AI 回复列表及当前激活会话的气泡已读引用（单调序号防旧轮询回弹，并过滤仍在途的乐观已读项）。 */
  const refreshUnackedReplies = react.useCallback(
    async (options?: { readonly silent?: boolean; readonly sessionId?: string }): Promise<void> => {
      if (!capabilitiesRef.current.replyAck || !replyAckEnabledRef.current) return;

      const fetchSeq = replyAckFetchSeqRef.current + 1;
      replyAckFetchSeqRef.current = fetchSeq;
      const isSilent = options?.silent === true;
      if (!isSilent) {
        setLoadingUnackedReplies(true);
      }
      try {
        const targetSid = options?.sessionId ?? activeSessionIdRef.current;
        const result = await api.fetchUnackedReplies({
          limit: 100,
          sessionId: targetSid,
        });
        if (fetchSeq !== replyAckFetchSeqRef.current) return;

        if (!result.available) {
          setUnackedReplies([]);
          setUnackedTotalCount(0);
          setActiveSessionReplyAcks([]);
          return;
        }
        const inFlightSet = pendingOptimisticAckIdsRef.current;
        let filteredItems = result.items;
        let filteredTotal = result.totalCount;
        if (inFlightSet.size > 0) {
          const excludedCount = result.items.filter((item) => inFlightSet.has(item.messageId)).length;
          filteredItems = result.items.filter((item) => !inFlightSet.has(item.messageId));
          filteredTotal = Math.max(0, result.totalCount - excludedCount);
        }
        const incomingSessionRefs = result.sessionReplies ?? [];
        const mergedSessionRefs = incomingSessionRefs.map((ref) => {
          if (!inFlightSet.has(ref.messageId)) return ref;

          return {
            ...ref,
            acked: true,
            ackedAt: ref.ackedAt ?? Date.now(),
          };
        });
        setUnackedReplies(filteredItems);
        setUnackedTotalCount(filteredTotal);
        setActiveSessionReplyAcks(mergedSessionRefs);
        setReplyAckError(undefined);
      } catch (err: unknown) {
        if (fetchSeq !== replyAckFetchSeqRef.current) return;

        if (!isSilent) {
          setReplyAckError(`拉取待阅回复失败：${sharedUi.getReadableError(err)}`);
        }
      } finally {
        if (!isSilent && fetchSeq === replyAckFetchSeqRef.current) {
          setLoadingUnackedReplies(false);
        }
      }
    },
    [],
  );

  /** 在设置抽屉中切换「AI 回复需要人工已读确认」持久化开关。 */
  const handleToggleReplyAck = react.useCallback(
    async (nextEnabled: boolean): Promise<void> => {
      setTogglingReplyAck(true);
      try {
        const updated = await api.updateReplyAckSettings({ enabled: nextEnabled });
        replyAckEnabledRef.current = updated.enabled;
        setReplyAckEnabled(updated.enabled);
        if (updated.enabled) {
          void message.success('已开启「待阅回复」人工已读确认模式');
          await refreshUnackedReplies({ sessionId: activeSessionIdRef.current });
          return;
        }
        replyAckFetchSeqRef.current += 1;
        setReplyAckDrawerOpen(false);
        setUnackedReplies([]);
        setUnackedTotalCount(0);
        setActiveSessionReplyAcks([]);
        setReplyAckError(undefined);
        void message.info('已关闭「待阅回复」确认模式，恢复零打扰界面');
      } catch (err: unknown) {
        void message.error(`保存待阅回复开关失败：${sharedUi.getReadableError(err)}`);
      } finally {
        setTogglingReplyAck(false);
      }
    },
    [message, refreshUnackedReplies],
  );

  /**
   * 标记单条 AI 回复为已读或撤销已读（#189 瞬时乐观更新 <50ms）：
   * 立即在本地移除待阅卡片、递减未读计数并更新气泡徽章；后台异步发请求，仅失败时精确回滚并提示错误。
   */
  const handleAckSingleReply = react.useCallback(
    async (messageId: string, acked: boolean, sessionId?: string): Promise<void> => {
      replyAckFetchSeqRef.current += 1;
      const optimistic = replyAckDrawer.applyOptimisticReplyAck({
        unackedReplies: unackedRepliesRef.current,
        unackedTotalCount: unackedTotalCountRef.current,
        activeSessionReplyAcks: activeSessionReplyAcksRef.current,
        messageId,
        acked,
        nowMs: Date.now(),
      });
      unackedRepliesRef.current = optimistic.nextUnackedReplies;
      unackedTotalCountRef.current = optimistic.nextUnackedTotalCount;
      activeSessionReplyAcksRef.current = optimistic.nextActiveSessionReplyAcks;
      setUnackedReplies(optimistic.nextUnackedReplies);
      setUnackedTotalCount(optimistic.nextUnackedTotalCount);
      setActiveSessionReplyAcks(optimistic.nextActiveSessionReplyAcks);
      if (acked) {
        pendingOptimisticAckIdsRef.current.add(messageId);
      }

      try {
        await api.ackSingleReply({ messageId, acked, sessionId });
        pendingOptimisticAckIdsRef.current.delete(messageId);
        if (!acked) {
          void refreshUnackedReplies({ silent: true, sessionId: activeSessionIdRef.current });
        }
      } catch (err: unknown) {
        pendingOptimisticAckIdsRef.current.delete(messageId);
        const rolled = replyAckDrawer.rollbackOptimisticReplyAck({
          currentUnackedReplies: unackedRepliesRef.current,
          currentUnackedTotalCount: unackedTotalCountRef.current,
          currentActiveSessionReplyAcks: activeSessionReplyAcksRef.current,
          messageId,
          acked,
          removedItem: optimistic.removedItem,
          removedIndex: optimistic.removedIndex,
          previousSessionRef: optimistic.previousSessionRef,
        });
        unackedRepliesRef.current = rolled.nextUnackedReplies;
        unackedTotalCountRef.current = rolled.nextUnackedTotalCount;
        activeSessionReplyAcksRef.current = rolled.nextActiveSessionReplyAcks;
        setUnackedReplies(rolled.nextUnackedReplies);
        setUnackedTotalCount(rolled.nextUnackedTotalCount);
        setActiveSessionReplyAcks(rolled.nextActiveSessionReplyAcks);
        void message.error(`更新已读状态失败：${sharedUi.getReadableError(err)}`);
      }
    },
    [message, refreshUnackedReplies],
  );

  /** 一键将全部未读 AI 回复标为已读。 */
  const handleAckAllReplies = react.useCallback(async (): Promise<void> => {
    replyAckFetchSeqRef.current += 1;
    setAckingAllReplies(true);
    try {
      const res = await api.ackAllReplies();
      setUnackedReplies([]);
      setUnackedTotalCount(0);
      setActiveSessionReplyAcks((prev) =>
        prev.map((ref) => ({
          ...ref,
          acked: true,
          ackedAt: ref.ackedAt ?? Date.now(),
        })),
      );
      if (res.ackedCount > 0) {
        void message.success(`已将 ${String(res.ackedCount)} 条待阅回复标为已读`);
      }
      await refreshUnackedReplies({ silent: true, sessionId: activeSessionIdRef.current });
    } catch (err: unknown) {
      void message.error(`全部标为已读失败：${sharedUi.getReadableError(err)}`);
    } finally {
      setAckingAllReplies(false);
    }
  }, [message, refreshUnackedReplies]);

  /** 打开「待阅回复」收件箱（桌面宽屏自动停靠在聊天右侧零遮挡，窄屏以抽屉展开）并立即刷新最新列表。 */
  const handleOpenReplyAckDrawer = react.useCallback((): void => {
    if (canDockReplyAckDesktop) {
      setMobileSettingsActive(false);
      setActiveMode('bots');
    }
    setReplyAckDrawerOpen(true);
    void refreshUnackedReplies({ sessionId: activeSessionIdRef.current });
  }, [canDockReplyAckDesktop, refreshUnackedReplies]);

  /**
   * 从「待阅回复」收件箱精准跳转定位到目标会话与消息位置（#189）：
   * - 同会话（`target.sessionId === activeSessionIdRef.current`）零重载、零网络等待，直接原位两阶段居中定位（<16ms）；
   * - 跨会话仅切一次会话加载，加载完成后自动居中定位并触发 `.jb-turn--flash` 脉冲高亮。
   */
  const handleJumpToUnackedSession = react.useCallback(
    (target: replyAckDrawer.JumpToReplyTarget): void => {
      if (!canDockReplyAckDesktop) {
        setReplyAckDrawerOpen(false);
      }

      let resolvedReplyText = target.replyText;
      let resolvedCreatedAt = target.createdAt;
      if (resolvedReplyText === undefined || resolvedCreatedAt === undefined) {
        const matchedItem = unackedRepliesRef.current.find((entry) => entry.messageId === target.messageId);
        if (matchedItem !== undefined) {
          resolvedReplyText = resolvedReplyText ?? matchedItem.replyText;
          resolvedCreatedAt = resolvedCreatedAt ?? matchedItem.createdAt;
        }
      }
      if (resolvedReplyText === undefined || resolvedCreatedAt === undefined) {
        const matchedRef = activeSessionReplyAcksRef.current.find((entry) => entry.messageId === target.messageId);
        if (matchedRef !== undefined) {
          resolvedReplyText = resolvedReplyText ?? matchedRef.replyText;
          resolvedCreatedAt = resolvedCreatedAt ?? matchedRef.createdAt;
        }
      }

      const enrichedTarget: replyAckDrawer.JumpToReplyTarget = {
        sessionId: target.sessionId,
        messageId: target.messageId,
        replyText: resolvedReplyText,
        createdAt: resolvedCreatedAt,
      };
      pendingJumpTargetRef.current = enrichedTarget;
      if (pendingJumpTimerRef.current !== undefined) {
        window.clearTimeout(pendingJumpTimerRef.current);
      }
      if (correctiveJumpTimerRef.current !== undefined) {
        window.clearTimeout(correctiveJumpTimerRef.current);
        correctiveJumpTimerRef.current = undefined;
      }

      const expectedMsgId = target.messageId;
      pendingJumpTimerRef.current = window.setTimeout(() => {
        if (pendingJumpTargetRef.current?.messageId === expectedMsgId) {
          pendingJumpTargetRef.current = undefined;
          if (activeSessionIdRef.current === target.sessionId && !loadingSessionRef.current) {
            void message.info('该条回复早于当前已加载窗口');
          }
        }
        pendingJumpTimerRef.current = undefined;
      }, 2_200);

      setActiveReplyAckMessageId(target.messageId);
      setMobileSettingsActive(false);
      setActiveMode('bots');
      if (isCompactViewport) {
        setMobileChatOpen(true);
      }

      //M 同会话快速路径：严禁调用 handleLoadSession 重载，避免 Virtuoso 重置回底部与网络抖动。
      if (activeSessionIdRef.current === target.sessionId) {
        pendingJumpLoadedSessionRef.current = target.sessionId;
        setJumpTriggerSeq((prevSeq) => prevSeq + 1);
        return;
      }

      pendingJumpLoadedSessionRef.current = undefined;
      void handleLoadSession(target.sessionId, { keepPendingJump: true });
    },
    [canDockReplyAckDesktop, handleLoadSession, isCompactViewport, message],
  );

  //M 登录就绪后加载一次「待阅回复」与「审批放行模式」配置状态。
  react.useEffect(() => {
    if (!authChecked || authRequired) return;

    void refreshApprovalSettings();
    void refreshReplyAckSettings().then((enabled) => {
      if (enabled) {
        void refreshUnackedReplies({ silent: true, sessionId: activeSessionIdRef.current });
      }
    });
  }, [authChecked, authRequired, refreshApprovalSettings, refreshReplyAckSettings, refreshUnackedReplies]);

  refreshUnackedRepliesRef.current = refreshUnackedReplies;

  //M #417：窗口可见且聚焦、用户正停留在当前会话底部时，经 ~1.2 秒温和防抖自动将当前会话未读回复标为已读。
  const activeSessionUnreadCount = react.useMemo(() => {
    if (activeSessionId === undefined) return 0;

    return activeSessionReplyAcks.filter((ref) => !ref.acked).length;
  }, [activeSessionId, activeSessionReplyAcks]);

  react.useEffect(() => {
    const syncActiveViewAutoAck = (): void => {
      autoAckCtrlRef.current?.scheduleActiveViewAck({
        sessionId: activeSessionId ?? '',
        enabled: replyAckEnabled && activeMode === 'bots',
        atBottom: !showScrollToBottom && atBottomRef.current,
        unreadCount: activeSessionUnreadCount,
      });
    };
    syncActiveViewAutoAck();
    window.addEventListener('focus', syncActiveViewAutoAck);
    document.addEventListener('visibilitychange', syncActiveViewAutoAck);
    return () => {
      autoAckCtrlRef.current?.cancel();
      window.removeEventListener('focus', syncActiveViewAutoAck);
      document.removeEventListener('visibilitychange', syncActiveViewAutoAck);
    };
  }, [activeMode, activeSessionId, activeSessionUnreadCount, replyAckEnabled, showScrollToBottom]);

  //M 仅在开启「待阅回复」模式时，随会话切换/消息轨迹更新刷新已读映射，并每 12 秒轻轮询捕获外部 Relay 新回信。
  react.useEffect(() => {
    if (!authChecked || authRequired || !replyAckEnabled) return;

    void refreshUnackedReplies({ silent: true, sessionId: activeSessionId });
    const timer = window.setInterval(() => {
      void refreshUnackedReplies({ silent: true, sessionId: activeSessionIdRef.current });
    }, 12_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [authChecked, authRequired, replyAckEnabled, activeSessionId, activeTranscript.length, refreshUnackedReplies]);

  /** 触发服务端重读磁盘 config.yaml 并同步刷新前端机器人与程序列表。 */
  const handleReloadDiskConfig = async (): Promise<void> => {
    setReloadingSettings(true);
    try {
      const reloadRes = await api.reloadSettings();
      setSettingsData(reloadRes.settings);
      void message.success('已重新校验并热加载 config.yaml');
      await refreshBots();
      await refreshPrograms();
      await refreshHealth();
      await refreshApprovals({ silent: true });
      await refreshApprovalSettings();
      await refreshReplyAckSettings();
    } catch (reloadError: unknown) {
      void message.error(`重载配置失败：${sharedUi.getReadableError(reloadError)}`);
    } finally {
      setReloadingSettings(false);
    }
  };

  const activeExclusiveHelper = selectedBot?.exclusiveHelper;

  const activeChatWorkspace = activeSessionWorkspace ?? selectedBot?.workspace;

  const availableModels = react.useMemo(() => {
    return collectAvailableModels(settingsData, botList);
  }, [settingsData, botList]);

  const turnDisplayItems = react.useMemo(() => {
    return chatTurnHelpers.buildTurnDisplayItems(activeTranscript, activeSessionState, activeReply);
  }, [activeTranscript, activeSessionState, activeReply]);

  const assistantReplyAckMap = react.useMemo(() => {
    if (!replyAckEnabled) return new Map<string, types.SessionReplyAckRef>();

    return replyAckDrawer.matchAssistantTurnsToReplyAcks(turnDisplayItems, activeSessionReplyAcks);
  }, [replyAckEnabled, turnDisplayItems, activeSessionReplyAcks]);

  //M 全局键盘快捷键：Ctrl/⌘+K 唤起头部会话切换器、Ctrl/⌘+Shift+O 新建空白会话（无弹窗/抽屉遮挡且非输入法合成期生效）。
  react.useEffect(() => {
    if (activeMode !== 'bots' || !authChecked || authRequired) return undefined;

    const handleGlobalShortcut = (ev: KeyboardEvent): void => {
      if (ev.isComposing) return;

      if (
        settingsOpen
        || peerNodeModalOpen
        || spokeImportOpen
        || tokenModalOpen
        || guideHubOpen
        || replyAckDrawerOpen
        || mobileSessionsDrawerOpen
        || mobileNavOpen
      ) {
        return;
      }

      const hasMod = ev.metaKey || ev.ctrlKey;
      if (!hasMod || ev.altKey) return;

      const lowerKey = ev.key.toLowerCase();
      if (lowerKey === 'k' && !ev.shiftKey) {
        ev.preventDefault();
        setSwitcherOpen((prev) => !prev);
        return;
      }
      if (lowerKey === 'o' && ev.shiftKey) {
        ev.preventDefault();
        setSwitcherOpen(false);
        handleStartNewSession();
      }
    };

    window.addEventListener('keydown', handleGlobalShortcut);
    return () => window.removeEventListener('keydown', handleGlobalShortcut);
  }, [
    activeMode,
    authChecked,
    authRequired,
    settingsOpen,
    peerNodeModalOpen,
    spokeImportOpen,
    tokenModalOpen,
    guideHubOpen,
    replyAckDrawerOpen,
    mobileSessionsDrawerOpen,
    mobileNavOpen,
    handleStartNewSession,
  ]);

  const chatStreamItems = react.useMemo<ChatStreamItem[]>(() => {
    let lastAssistantIdx = -1;
    let latestUserText = '';
    for (let idx = 0; idx < turnDisplayItems.length; idx += 1) {
      const candidate = turnDisplayItems[idx];
      if (candidate?.role === 'assistant') {
        lastAssistantIdx = idx;
      }
      if (candidate?.role === 'user' && candidate.text.trim().length > 0) {
        latestUserText = candidate.text;
      }
    }

    const streamItems: ChatStreamItem[] = turnDisplayItems.map((turnItem, idx) => ({
      kind: 'turn',
      id: turnItem.id,
      turn: turnItem,
      showRelayDispatchChip:
        turnItem.role === 'user'
        && idx > lastAssistantIdx
        && activeRelayPending !== undefined,
    }));

    const visiblePendingMessages = pendingUserMessages.filter((pendingItem) => {
      //M UI-1 修复：空白新对话视图（activeSessionId === undefined）绝不渲染其他会话遗留的失败气泡。
      if (activeSessionId === undefined) return false;

      return pendingItem.sessionId === activeSessionId;
    });

    for (const pendingItem of visiblePendingMessages) {
      if (pendingItem.text.trim().length > 0) {
        latestUserText = pendingItem.text;
      }
      streamItems.push({
        kind: 'pending-user',
        id: pendingItem.localId,
        text: pendingItem.text,
        attachments: pendingItem.attachments,
        createdAt: pendingItem.createdAt,
        accepted: pendingItem.accepted,
        status: pendingItem.status,
        errorMessage: pendingItem.errorMessage,
        isRelayBoundTurn: pendingItem.isRelayBoundTurn,
      });
    }

    if (runState.kind === 'relay_dispatched' || runState.kind === 'relay_overdue') {
      const workerLabel =
        runState.relayWorkerName
        ?? activeExclusiveHelper?.displayName
        ?? '外部 AI';
      streamItems.push({
        kind: 'relay-note',
        id: 'relay-wait-note',
        workerName: workerLabel,
        overdue: runState.kind === 'relay_overdue',
        relayPending: activeRelayPending,
        lastUserText: latestUserText,
      });
      return streamItems;
    }

    if (runState.kind === 'delivering' && runState.blocksHotReload) {
      streamItems.push({
        kind: 'pending-assistant',
        id: 'pending-assistant-card',
        liveStep: activeLiveStep,
        mode: 'sending',
      });
      return streamItems;
    }

    if (runState.kind === 'local_streaming' && activeSessionId !== undefined) {
      streamItems.push({
        kind: 'pending-assistant',
        id: 'running-assistant-card',
        liveStep: activeLiveStep,
        mode: 'running',
      });
    }
    return streamItems;
  }, [
    turnDisplayItems,
    pendingUserMessages,
    activeExclusiveHelper,
    activeLiveStep,
    activeSessionId,
    activeRelayPending,
    runState,
  ]);

  //M 「待阅回复」四级精准定位 + 两阶段居中滚动（消除变高 Markdown 过冲）+ .jb-turn--flash 脉冲高亮。
  react.useEffect(() => {
    const pendingTarget = pendingJumpTargetRef.current;
    if (pendingTarget === undefined) return;
    if (activeSessionId !== pendingTarget.sessionId) return;
    if (chatStreamItems.length === 0) return;

    const turnEntries: replyAckDrawer.ReplyAckStreamTurnEntry[] = [];
    for (let idx = 0; idx < chatStreamItems.length; idx += 1) {
      const entry = chatStreamItems[idx];
      if (entry !== undefined && entry.kind === 'turn') {
        turnEntries.push({ index: idx, turn: entry.turn });
      }
    }

    const match = replyAckDrawer.findReplyAckStreamMatch({
      entries: turnEntries,
      targetMessageId: pendingTarget.messageId,
      targetReplyText: pendingTarget.replyText,
      targetCreatedAt: pendingTarget.createdAt,
      turnReplyAckMap: assistantReplyAckMap,
    });
    if (match === undefined) return;

    pendingJumpTargetRef.current = undefined;
    if (pendingJumpTimerRef.current !== undefined) {
      window.clearTimeout(pendingJumpTimerRef.current);
      pendingJumpTimerRef.current = undefined;
    }
    if (correctiveJumpTimerRef.current !== undefined) {
      window.clearTimeout(correctiveJumpTimerRef.current);
      correctiveJumpTimerRef.current = undefined;
    }

    const targetIndexSnapshot = match.index;
    const targetTurnIdSnapshot = match.turnId;
    window.requestAnimationFrame(() => {
      chatVirtuosoRef.current?.scrollToIndex({
        index: targetIndexSnapshot,
        align: 'center',
        behavior: 'auto',
      });
    });
    correctiveJumpTimerRef.current = window.setTimeout(() => {
      chatVirtuosoRef.current?.scrollToIndex({
        index: targetIndexSnapshot,
        align: 'center',
        behavior: 'auto',
      });
      correctiveJumpTimerRef.current = undefined;
    }, 120);

    setFlashingTurnId(targetTurnIdSnapshot);
    if (flashTimerRef.current !== undefined) {
      window.clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = window.setTimeout(() => {
      setFlashingTurnId((prevId) => {
        if (prevId === targetTurnIdSnapshot) return undefined;

        return prevId;
      });
      flashTimerRef.current = undefined;
    }, 2_000);
  }, [chatStreamItems, assistantReplyAckMap, jumpTriggerSeq, activeSessionId]);

  react.useEffect(() => {
    return () => {
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = undefined;
      }
      if (pendingJumpTimerRef.current !== undefined) {
        window.clearTimeout(pendingJumpTimerRef.current);
        pendingJumpTimerRef.current = undefined;
      }
      if (correctiveJumpTimerRef.current !== undefined) {
        window.clearTimeout(correctiveJumpTimerRef.current);
        correctiveJumpTimerRef.current = undefined;
      }
    };
  }, []);

  /** 点击悬浮「回到底部」按钮后平滑滚动到对话流最后一条。 */
  const handleScrollToBottom = (): void => {
    chatVirtuosoRef.current?.scrollToIndex({
      index: 'LAST',
      align: 'end',
      behavior: 'smooth',
    });
    atBottomRef.current = true;
    setShowScrollToBottom(false);
  };

  let healthTooltip = '后端 ./api/health 不可达（离线）';
  if (healthOnline && healthStatus !== undefined) {
    healthTooltip =
      `在线 :${String(healthStatus.port)} | 引擎: ${healthStatus.engine} | `
      + `内核 v${healthStatus.version} | 数据目录: ${healthStatus.dataDirName}`;
  }

  let opsDrawerSize: number | string = 520;
  if (isCompactViewport) {
    opsDrawerSize = '100%';
  }

  const pendingApprovalCount = approvalList.filter((entry) => entry.status === 'pending').length;
  const displayBotName = activeSessionBotLabel ?? selectedBot?.name ?? '助手';
  const displayModel = activeSessionModelLabel ?? selectedBot?.model ?? 'mock/echo';
  const displayWorkspace = activeSessionWorkspace ?? selectedBot?.workspace ?? 'default';
  let composerPlaceholder = `给 ${displayBotName}（${selectedModel || displayModel}）发消息…`;
  let contextPanelBotModel = displayModel;
  if (activeExclusiveHelper !== undefined) {
    composerPlaceholder = `给 ${displayBotName}（被 ${activeExclusiveHelper.displayName} 接管）发消息...`;
    contextPanelBotModel = `被 ${activeExclusiveHelper.displayName} 接管`;
  }
  if (activeSessionKind === 'background') {
    composerPlaceholder = '后台任务会话仅供查看，返回主会话继续对话';
  }
  const activeBotAvatar = api.resolveBotAvatarEmoji({
    botId: selectedBot?.id ?? selectedBotId,
    botName: displayBotName,
    customMap: botAvatarMap,
  });
  const activeSessionSummary = react.useMemo(() => {
    if (activeSessionId === undefined) return undefined;

    return recentSessions.find((entry) => entry.id === activeSessionId);
  }, [activeSessionId, recentSessions]);
  const headerSessionTitle = activeSessionSummary?.title ?? '新对话';
  const headerResponder = chatTurnHelpers.resolveResponderIdentity({
    botName: displayBotName,
    exclusiveHelper: activeExclusiveHelper,
    relayPending: activeRelayPending,
  });
  let globalUnackedBadgeCount = 0;
  if (replyAckEnabled && unackedTotalCount > 0) {
    globalUnackedBadgeCount = unackedTotalCount;
  }

  let togglePanelTooltip = '展开右侧工作台';
  let togglePanelIcon = <antdIcons.MenuFoldOutlined />;
  if (contextPanelOpen) {
    togglePanelTooltip = '收起右侧工作台';
    togglePanelIcon = <antdIcons.MenuUnfoldOutlined />;
  }

  let kernelVersion = '0.8.001';
  if (healthStatus !== undefined && healthStatus.version.trim().length > 0) {
    kernelVersion = healthStatus.version.trim().replace(/^v/iu, '');
  }

  let shellVersion = api.getInjectedShellVersion();
  if (shellVersion.length === 0 && typeof healthStatus?.shellVersion === 'string') {
    shellVersion = healthStatus.shellVersion.trim().replace(/^v/iu, '');
  }

  const effectiveRole = authMe?.user?.role ?? authMe?.role;
  const canImportSpoke = consoleCapabilities.peerNode && effectiveRole !== 'guest' && effectiveRole !== 'anonymous';
  const selectedBotIdSafe = selectedBot?.id ?? '';

  const activityByBot = react.useMemo(() => {
    let activeUnacked: readonly types.UnackedReplyItem[] = [];
    if (replyAckEnabled) {
      activeUnacked = unackedReplies;
    }
    return sessionModel.buildBotActivityMap({
      sessions: recentSessions,
      unackedItems: activeUnacked,
      bots: botList,
      hiddenIds: hiddenSessionIds,
    });
  }, [recentSessions, replyAckEnabled, unackedReplies, botList, hiddenSessionIds]);

  const activeBotSessionBuckets = react.useMemo(() => {
    return sessionModel.selectSessionsForBot({
      sessions: recentSessions,
      botId: selectedBotIdSafe,
      hiddenIds: hiddenSessionIds,
    });
  }, [recentSessions, selectedBotIdSafe, hiddenSessionIds]);

  const unackedCountBySession = react.useMemo(() => {
    const map = new Map<string, number>();
    if (!replyAckEnabled) return map;

    for (const item of unackedReplies) {
      const prev = map.get(item.sessionId) ?? 0;
      map.set(item.sessionId, prev + 1);
    }
    return map;
  }, [replyAckEnabled, unackedReplies]);

  //M 聊天头一键切换器圆点：仅指示「本 Bot 其它会话」有未读或运行中，避免与当前会话 live-step 重复。
  const otherSessionsSignal = react.useMemo<'none' | 'unacked' | 'running'>(() => {
    for (const sess of activeBotSessionBuckets.front) {
      if (sess.id === activeSessionId) {
        continue;
      }
      if ((unackedCountBySession.get(sess.id) ?? 0) > 0) return 'unacked';
    }
    for (const sess of activeBotSessionBuckets.front) {
      if (sess.id === activeSessionId) {
        continue;
      }
      if (sess.state === 'running' && sess.relayPending === undefined) return 'running';
    }
    return 'none';
  }, [activeBotSessionBuckets.front, activeSessionId, unackedCountBySession]);

  const runningBackgroundTotalForBot = react.useMemo(() => {
    const bgRunning = activeBotSessionBuckets.background.filter(
      (entry) => entry.state === 'running' && entry.relayPending === undefined,
    ).length;
    return Math.max(bgRunning, contextSummaryCounts.runningSubSessionCount);
  }, [activeBotSessionBuckets.background, contextSummaryCounts.runningSubSessionCount]);

  const activeBotNewSessionNotice = newSessionNoticeByBot[selectedBotIdSafe];

  const handleOpenSpokeImport = react.useCallback((): void => {
    setSpokeImportOpen(true);
  }, []);

  const handleOpenPeerNodeAdvanced = react.useCallback((): void => {
    setPeerNodeInitialTab('spoke');
    setPeerNodeModalOpen(true);
  }, []);

  let relayHeaderTooltip = `当前由${headerResponder.label}协同应答`;
  if (activeRelayPending !== undefined) {
    let msgIdSuffix = '';
    if (activeRelayPending.relayMessageId !== undefined) {
      msgIdSuffix = ` · #${String(activeRelayPending.relayMessageId)}`;
    }
    relayHeaderTooltip = `已派发 · 最近 ${sharedUi.formatClockTime(activeRelayPending.forwardedAt)}${msgIdSuffix}`;
  }

  const sidebarElement = (
    <botsSidebar.BotsSidebar
      botList={botList}
      botAvatarMap={botAvatarMap}
      loadingBots={loadingBots}
      selectedBotId={selectedBotIdSafe}
      activityByBot={activityByBot}
      canImportSpoke={canImportSpoke}
      onSelectBot={handleSelectBot}
      onChangeBotAvatar={handleChangeBotAvatar}
      onRefreshBots={refreshBots}
      onOpenSpokeImport={handleOpenSpokeImport}
    />
  );

  let loadingSessionIdProp: string | undefined;
  if (loadingSession) {
    loadingSessionIdProp = activeSessionId;
  }

  const botSessionsTabSharedProps: Omit<
    botSessionsTab.BotSessionsTabProps,
    'childSubSessions' | 'subSessionControls'
  > = {
    botId: selectedBotIdSafe,
    botName: selectedBot?.name ?? displayBotName,
    frontSessions: activeBotSessionBuckets.front,
    backgroundSessions: activeBotSessionBuckets.background,
    activeSessionId,
    loading: loadingServerSessions,
    loadingSessionId: loadingSessionIdProp,
    unackedCountBySession,
    newSessionNotice: activeBotNewSessionNotice,
    onNewSession: handleStartNewSession,
    onOpenSession: handleOpenBotSession,
    onLookupSession: handleLookupSession,
    onHideSession: handleHideSession,
    onRefresh: async () => {
      if (selectedBotIdSafe.length > 0) {
        await fetchSessionsForBot(selectedBotIdSafe);
        return;
      }
      await refreshServerSessions();
    },
  };

  let botsPaneClass = 'jb-mode-pane';
  if (activeMode !== 'bots') {
    botsPaneClass = 'jb-mode-pane jb-mode-pane--hidden';
  }
  let tasksPaneClass = 'jb-mode-pane';
  if (activeMode !== 'tasks') {
    tasksPaneClass = 'jb-mode-pane jb-mode-pane--hidden';
  }
  let workspacePaneClass = 'jb-mode-pane';
  if (activeMode !== 'workspace') {
    workspacePaneClass = 'jb-mode-pane jb-mode-pane--hidden';
  }
  let tutorialPaneClass = 'jb-mode-pane';
  if (activeMode !== 'tutorial') {
    tutorialPaneClass = 'jb-mode-pane jb-mode-pane--hidden';
  }

  const showMobileConversationsList =
    isCompactViewport && activeMode === 'bots' && !mobileSettingsActive && !mobileChatOpen;
  const showMobileChatScreen = isCompactViewport && activeMode === 'bots' && !mobileSettingsActive && mobileChatOpen;
  const showMobileSettingsView = isCompactViewport && mobileSettingsActive;
  const showMobileHeader = isCompactViewport && !showMobileChatScreen;
  let desktopSidebarTourId: string | undefined;
  if (!isCompactViewport) {
    desktopSidebarTourId = 'bots-selector';
  }
  let mobileMenuTourId: string | undefined;
  if (isCompactViewport && !showMobileConversationsList) {
    mobileMenuTourId = 'bots-selector';
  }

  if (showMobileSettingsView) {
    botsPaneClass = 'jb-mode-pane jb-mode-pane--hidden';
    tasksPaneClass = 'jb-mode-pane jb-mode-pane--hidden';
    workspacePaneClass = 'jb-mode-pane jb-mode-pane--hidden';
    tutorialPaneClass = 'jb-mode-pane jb-mode-pane--hidden';
  }

  const fallbackBotDraftKey = selectedBot?.id ?? (selectedBotId || 'default');
  let chatDraftKey = `chat:new:${fallbackBotDraftKey}`;
  if (activeSessionId !== undefined) {
    chatDraftKey = `chat:session:${activeSessionId}`;
  }
  let effectiveTraceDebugEnabled = traceDebugEnabled;
  if (activeSessionId === undefined) {
    effectiveTraceDebugEnabled = pendingNewSessionTraceEnabled;
  }

  let tutorialHostDisplay: 'flex' | 'none' = 'none';
  if (archSubTab === 'tutorial') {
    tutorialHostDisplay = 'flex';
  }
  let chatStageClass = 'jb-chat-stage';
  if (showMobileConversationsList) {
    chatStageClass = 'jb-chat-stage jb-chat-stage--mobile-hidden';
  }

  const upgradeReloadDecision = api.evaluateAutoReloadDecision({
    loadedVersion: loadedAppVersionRef.current,
    latestVersion: hotUpdatedVersion,
    sending: hasActiveInternalRun,
    tasksDirty,
    reloadScheduled: autoReloadScheduledRef.current,
  });
  const showUpgradeWaitBanner = hotUpdatedVersion !== undefined && upgradeReloadDecision === 'wait_save';
  const showMobileTabBar =
    isCompactViewport
    && !showMobileChatScreen
    && !(activeMode === 'tasks' && tasksSubTab === 'pool' && mobileTaskDetailOpen && !showMobileSettingsView);

  const ctlistEmbedHref = resolveCtlistEmbedHref('ctlist', standaloneWorkbench);
  const decisionsEmbedHref = resolveCtlistEmbedHref('decisions', standaloneWorkbench);
  let activeCtlistFrameSrc = ctlistEmbedHref;
  let activeCtlistWindowTitle = '积木AI 工作清单 (CTList)';
  if (tasksSubTab === 'decisions') {
    activeCtlistFrameSrc = decisionsEmbedHref;
    activeCtlistWindowTitle = '积木AI 待拍板决策中心 (CTList)';
  }

  let ctlistHostDisplay: 'flex' | 'none' = 'none';
  let tasksPoolHostDisplay: 'flex' | 'none' = 'none';
  if (tasksSubTab === 'pool') {
    tasksPoolHostDisplay = 'flex';
  }
  if (tasksSubTab !== 'pool') {
    ctlistHostDisplay = 'flex';
  }

  const hasNativeTitleBar = nativeShell.isMainNativeWindow();
  const titleBarElement = (
    <titleBar.TitleBar
      authenticated={authChecked && !authRequired}
      showProgramsPopover={consoleCapabilities.programs}
      kernelVersion={kernelVersion}
      shellVersion={shellVersion}
      healthOnline={healthOnline}
      healthTooltip={healthTooltip}
      programs={programList}
      controllingProgramKey={controllingProgramKey}
      onRefreshPrograms={refreshPrograms}
      onControlProgram={handleControlProgram}
      onLaunchProgramWindow={handleOpenProgramWindow}
      replyAckEnabled={replyAckEnabled}
      unackedReplyCount={unackedTotalCount}
      onOpenReplyAckDrawer={handleOpenReplyAckDrawer}
    />
  );

  //G 首次启动探测鉴权中：显示极简纯色底幕，防止在判定登录态前闪出工作台报错空壳。
  if (!authChecked) {
    return (
      <div className="jb-app-frame">
        {titleBarElement}
        <div className="jb-auth-boot" role="status" aria-live="polite">
          <antd.Spin size="large" />
          <span className="jb-auth-boot__text">正在连接 JimuBots…</span>
        </div>
      </div>
    );
  }

  //G 未登录态：直接渲染干净全屏磨砂登录门户，登录成功后瞬间切换进入完整控制台并拉齐数据。
  if (authRequired) {
    return (
      <div className="jb-app-frame">
        {titleBarElement}
        <AuthGatePortal
          themeMode={props.themeMode}
          kernelVersion={kernelVersion}
          standaloneWorkbench={standaloneWorkbench}
          reasonHint={tokenModalHint}
          defaultTab={tokenModalDefaultTab}
          resetSignal={authGateResetSeq}
          savingToken={verifyingGateToken}
          onPasswordLoginSuccess={(loginRes) => {
            setAuthMe({
              ok: true,
              authenticated: true,
              role: loginRes.user.role,
              isLocal: false,
              user: loginRes.user,
            });
            setHasSavedToken(true);
            approvalAuthBlockedRef.current = false;
            setAuthRequired(false);
            setTasksRefreshNonce((prevNonce) => prevNonce + 1);
            traceLoadedContextRef.current = null;
            setTraceRefreshNonce((prevNonce) => prevNonce + 1);
            void message.success(`欢迎回来，${loginRes.user.displayName}`);
          }}
          onSaveToken={handleGateSaveToken}
        />
      </div>
    );
  }

  let rightHandleOverlayOffset: number | undefined;
  if (fourCol.metrics.rightMode === 'overlay') {
    rightHandleOverlayOffset = fourCol.metrics.rightWidth;
  }
  const isReplyAckDockedDesktop =
    replyAckEnabled
    && replyAckDrawerOpen
    && canDockReplyAckDesktop
    && activeMode === 'bots'
    && !showMobileConversationsList;

  let navigateWorkspaceHandler: (() => void) | undefined;
  if (consoleCapabilities.workspace) {
    navigateWorkspaceHandler = () => handleSelectPrimaryMode('workspace');
  }
  let navigateTasksHandler: (() => void) | undefined;
  if (consoleCapabilities.tasks) {
    navigateTasksHandler = () => handleSelectPrimaryMode('tasks');
  }

  return (
    <div className="jb-app-frame">
      {titleBarElement}
      <div className="jb-shell">
      {/* 桌面端（>= 768px）：保持最左侧固定 56px 极窄图标轨 */}
      {!isCompactViewport && (
        <IconRail
          activeMode={activeMode}
          enabledModes={consoleCapabilities.enabledNavs}
          archSubTab={archSubTab}
          themeMode={props.themeMode}
          hotUpdatedVersion={hotUpdatedVersion}
          kernelVersion={kernelVersion}
          shellVersion={shellVersion}
          healthOnline={healthOnline}
          healthTooltip={healthTooltip}
          pendingApprovalCount={pendingApprovalCount}
          unackedReplyCount={globalUnackedBadgeCount}
          onSelectMode={handleSelectPrimaryMode}
          onSelectArchSubTab={(nextSubTab) => {
            setArchSubTab(nextSubTab);
            handleSelectPrimaryMode('tutorial');
          }}
          onReloadPage={handleForceReloadPage}
          onOpenSettings={handleOpenSettingsDrawer}
          onOpenGuide={handleOpenGuideHub}
        />
      )}

      {/* 手机端（<= 768px）：进入具体全屏聊天前显示极简 44px 顶部栏 */}
      {showMobileHeader && (
        <MobileHeader
          activeMode={activeMode}
          mobileSettingsActive={mobileSettingsActive}
          themeMode={props.themeMode}
          hotUpdatedVersion={hotUpdatedVersion}
          healthOnline={healthOnline}
          healthTooltip={healthTooltip}
          replyAckEnabled={replyAckEnabled && !hasNativeTitleBar}
          unackedReplyCount={unackedTotalCount}
          onOpenReplyAckDrawer={handleOpenReplyAckDrawer}
          onReloadPage={handleForceReloadPage}
          onOpenGuide={handleOpenGuideHub}
        />
      )}

      {/* 右侧四模式独立内容舞台 */}
      <div className="jb-main-stage">
        {/* 后台版本升级等待安全保存顶部提示条（不遮挡输入区） */}
        {showUpgradeWaitBanner && (
          <div className="jb-upgrade-banner" role="status" aria-live="polite">
            <span className="jb-upgrade-banner__text">
              <antdIcons.CloudSyncOutlined />
              <span>
                检测到后台已升级至 v{hotUpdatedVersion}，等待当前输入自动保存完成后将自动刷新
              </span>
            </span>
            <antd.Button
              size="small"
              type="primary"
              icon={<antdIcons.SaveOutlined />}
              loading={flushingForReload}
              onClick={() => void handleSaveAndReloadNow()}
            >
              立即保存并刷新
            </antd.Button>
          </div>
        )}

        {/* 模式 1：Bots 对话模式 */}
        <div className={botsPaneClass} aria-hidden={activeMode !== 'bots' || showMobileSettingsView}>
          <div ref={workspaceRef} className="jb-workspace" style={fourCol.workspaceStyle}>
            <aside
              className="jb-sidebar"
              data-tour={desktopSidebarTourId}
              aria-label="机器人与会话侧栏"
            >
              {sidebarElement}
            </aside>

            {showMobileConversationsList && (
              <MobileConversationsPage
                botList={botList}
                botAvatarMap={botAvatarMap}
                loadingBots={loadingBots}
                selectedBotId={selectedBotIdSafe}
                recentSessions={recentSessions}
                hiddenSessionIds={hiddenSessionIds}
                lastSessionByBot={lastSessionByBot}
                activityByBot={activityByBot}
                canImportSpoke={canImportSpoke}
                loadingSessions={loadingServerSessions}
                onEnterBotChat={handleEnterBotChatMobile}
                onOpenSpokeImport={handleOpenSpokeImport}
                onRefreshAll={() => {
                  void refreshBots();
                  void refreshServerSessions();
                }}
              />
            )}

            {fourCol.metrics.showLeftHandle && (
              <resizableColumns.SplitHandle
                side="left"
                label="拖拽调整左侧机器人与会话栏宽度"
                valueNow={fourCol.metrics.leftWidth}
                valueMin={fourCol.metrics.leftMinWidth}
                valueMax={fourCol.metrics.leftMaxWidth}
                dragging={fourCol.draggingSide === 'left'}
                onPointerDown={fourCol.startLeftDrag}
                onReset={fourCol.resetLeftWidth}
                onStepKey={(deltaPx, extreme) => fourCol.stepColumnWidth('left', deltaPx, extreme)}
              />
            )}

          <main className={chatStageClass}>
            {/* 极简单行聊天头：桌面保留标题与右侧面板开关，手机全屏聊天提供 ← 返回 + Bot 身份 + 详情抽屉 */}
            <div className="jb-context-bar jb-context-bar--minimal" data-tour="bots-context-bar">
              <div className="jb-context-bar__bot">
                {showMobileChatScreen && (
                  <>
                    <antd.Button
                      size="small"
                      type="text"
                      icon={<antdIcons.LeftOutlined />}
                      className="jb-mobile-back-btn"
                      aria-label="返回会话列表"
                      onClick={() => setMobileChatOpen(false)}
                    >
                      返回
                    </antd.Button>
                    <span className="jb-bot-avatar jb-bot-avatar--xs" aria-hidden="true">
                      {activeBotAvatar}
                    </span>
                    <div className="jb-mobile-chat-identity">
                      <span className="jb-mobile-chat-identity__name">
                        {displayBotName}
                        {headerResponder.kind === 'relay' && (
                          <span
                            className="jb-who-chip jb-who-chip--relay jb-who-chip--compact"
                            data-pending={activeRelayPending !== undefined}
                          >
                            <antdIcons.ApiOutlined />
                            <span>{headerResponder.label}</span>
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="jb-mobile-chat-identity__sub jb-mobile-chat-identity__sub-btn"
                        title={`切换 ${displayBotName} 的会话`}
                        aria-label={`切换 ${displayBotName} 的会话`}
                        onClick={() => setMobileSessionsDrawerOpen(true)}
                      >
                        <span>{headerSessionTitle}</span>
                        <antdIcons.DownOutlined className="jb-session-switcher__chev" />
                      </button>
                    </div>
                  </>
                )}

                {!showMobileChatScreen && (
                  <>
                    <antd.Button
                      size="small"
                      className="jb-mobile-menu-btn"
                      data-tour={mobileMenuTourId}
                      icon={<antdIcons.MenuOutlined />}
                      aria-label="打开机器人与会话菜单"
                      onClick={() => setMobileNavOpen(true)}
                    />
                    {headerResponder.kind === 'relay' && (
                      <antd.Tooltip title={relayHeaderTooltip}>
                        <span
                          className="jb-who-chip jb-who-chip--relay"
                          data-pending={activeRelayPending !== undefined}
                        >
                          <antdIcons.ApiOutlined />
                          <span>{headerResponder.label}</span>
                          {activeRelayPending !== undefined && (
                            <span className="jb-who-chip__relay-dot" aria-hidden="true" />
                          )}
                        </span>
                      </antd.Tooltip>
                    )}
                    {headerResponder.kind === 'internal' && (
                      <span
                        className="jb-who-chip jb-who-chip--internal"
                        title={`内部 Bot：${displayBotName}（${displayModel}）`}
                      >
                        <span aria-hidden="true">{activeBotAvatar}</span>
                        <span>{displayBotName}</span>
                      </span>
                    )}
                    <antd.Popover
                      open={switcherOpen}
                      onOpenChange={(nextOpen) => {
                        setSwitcherOpen(nextOpen);
                        if (nextOpen && selectedBotIdSafe.length > 0) {
                          void fetchSessionsForBot(selectedBotIdSafe);
                        }
                      }}
                      trigger="click"
                      placement="bottomLeft"
                      arrow={false}
                      styles={{ container: { padding: 0 } }}
                      content={
                        <botSessionsTab.SessionQuickSwitcher
                          botName={selectedBot?.name ?? displayBotName}
                          frontSessions={activeBotSessionBuckets.front}
                          runningBackgroundCount={runningBackgroundTotalForBot}
                          activeSessionId={activeSessionId}
                          newSessionNotice={activeBotNewSessionNotice}
                          onPick={handleOpenBotSession}
                          onNewSession={handleStartNewSession}
                          onOpenAllInPanel={handleOpenSessionsPanelTab}
                          onClose={() => setSwitcherOpen(false)}
                        />
                      }
                    >
                      <button
                        type="button"
                        className="jb-session-switcher"
                        aria-haspopup="listbox"
                        aria-expanded={switcherOpen}
                        aria-label={`切换 ${displayBotName} 的会话（Ctrl/⌘+K）`}
                      >
                        <span className="jb-session-switcher__title">{headerSessionTitle}</span>
                        {otherSessionsSignal !== 'none' && (
                          <span
                            className="jb-session-switcher__dot"
                            data-signal={otherSessionsSignal}
                            aria-hidden="true"
                          />
                        )}
                        <antdIcons.DownOutlined className="jb-session-switcher__chev" />
                      </button>
                    </antd.Popover>
                  </>
                )}

                {runState.kind === 'local_streaming' && activeLiveStep !== undefined && (
                  <span className="jb-live-step-pill" title={activeLiveStep}>
                    <antdIcons.SyncOutlined spin />
                    <span className="jb-live-step-pill__text">{activeLiveStep}</span>
                  </span>
                )}
              </div>

              <div className="jb-context-bar__drawers">
                {contextSummaryCounts.runningSubSessionCount > 0 && (
                  <antd.Tooltip title="当前会话存在运行中的后台子任务，点击查看">
                    <button
                      type="button"
                      className="jb-context-bar__bg-badge"
                      aria-label={`查看 ${String(contextSummaryCounts.runningSubSessionCount)} 个运行中后台子任务`}
                      onClick={handleOpenSessionsPanelTab}
                    >
                      <span className="jb-ctx-pulse-dot" aria-hidden="true" />
                      <span>后台 {String(contextSummaryCounts.runningSubSessionCount)}</span>
                    </button>
                  </antd.Tooltip>
                )}
                {/* 桌面原生主窗口已在顶栏 TitleBar 统一展示「待阅回复」胶囊，仅在无原生顶栏（纯 Web / 移动端）时于聊天头兜底渲染 */}
                {replyAckEnabled && !hasNativeTitleBar && (
                  <antd.Tooltip title="查看尚未人工确认已读的内部 Bot 与外部 AI 回复">
                    <button
                      type="button"
                      className="jb-topbar-ack-btn"
                      data-has-unread={unackedTotalCount > 0}
                      aria-label="打开待阅回复列表"
                      onClick={handleOpenReplyAckDrawer}
                    >
                      <antdIcons.InboxOutlined />
                      <span className="jb-btn-label">待阅回复</span>
                      <span
                        className="jb-topbar-ack-btn__badge"
                        data-has-unread={unackedTotalCount > 0}
                      >
                        {String(unackedTotalCount)}
                      </span>
                    </button>
                  </antd.Tooltip>
                )}
                {consoleCapabilities.exportSession && (
                  <antd.Tooltip title="导出当前会话为 Obsidian Markdown">
                    <antd.Button
                      size="small"
                      type="text"
                      icon={<antdIcons.DownloadOutlined />}
                      loading={exportingSessionMd}
                      disabled={activeSessionId === undefined || activeSessionId.trim().length === 0}
                      aria-label="导出当前会话为 Markdown"
                      onClick={() => void handleExportActiveSessionMarkdown()}
                    >
                      <span className="jb-btn-label">导出 MD</span>
                    </antd.Button>
                  </antd.Tooltip>
                )}
                <antd.Tooltip title="新会话（Ctrl/⌘+Shift+O）">
                  <antd.Button
                    size="small"
                    type="text"
                    icon={<antdIcons.PlusOutlined />}
                    aria-label="新会话"
                    onClick={handleStartNewSession}
                  />
                </antd.Tooltip>
                <antd.Tooltip title={togglePanelTooltip}>
                  <antd.Badge dot={!contextPanelOpen && pendingApprovalCount > 0} color="#ff4d4f" offset={[-2, 2]}>
                    <antd.Button
                      size="small"
                      type="text"
                      icon={togglePanelIcon}
                      aria-label={togglePanelTooltip}
                      aria-expanded={contextPanelOpen}
                      onClick={() => handleSetContextPanelOpen(!contextPanelOpen)}
                    />
                  </antd.Badge>
                </antd.Tooltip>
              </div>
            </div>

            {/* 后台子会话查看顶部面包屑（不切 Bot，一键回到原主会话） */}
            {subSessionCrumb !== undefined && (
              <div className="jb-subsession-breadcrumb" role="navigation" aria-label="后台子会话导航">
                <button
                  type="button"
                  className="jb-subsession-breadcrumb__back"
                  onClick={() => {
                    const targetParentId = subSessionCrumb.parentSessionId;
                    setSubSessionCrumb(undefined);
                    void handleLoadSession(targetParentId, { syncBotSelection: false });
                  }}
                >
                  <antdIcons.ArrowLeftOutlined />
                  <span>返回主会话「{subSessionCrumb.parentTitle}」</span>
                </button>
                <span className="jb-subsession-breadcrumb__meta">
                  后台任务 · {sessionModel.SESSION_STATE_META[activeSessionState]?.label ?? activeSessionState}
                </span>
              </div>
            )}

            {/* 消息流（react-virtuoso 虚拟滚动 + 悬浮回到底部） */}
            <div className="jb-messages-stage">
              {loadingSession && chatStreamItems.length === 0 && (
                <div className="jb-messages">
                  <div className="jb-messages__inner">
                    <div className="jb-pending-card">
                      <antd.Spin size="small" />
                      <span>正在拉取持久化会话轨迹…</span>
                    </div>
                  </div>
                </div>
              )}

              {!loadingSession && chatStreamItems.length === 0 && (
                <div className="jb-messages">
                  <div className="jb-messages__inner">
                    <section className="jb-welcome" aria-label="欢迎面板">
                      <div className="jb-welcome__head">
                        <div className="jb-welcome__badge">
                          <antdIcons.MessageOutlined />
                        </div>
                        <div>
                          <h2 className="jb-welcome__title">开始与 {displayBotName} 对话</h2>
                          {activeExclusiveHelper !== undefined && (
                            <p className="jb-welcome__sub">
                              当前由外部 AI「{activeExclusiveHelper.displayName}」接管直通 · 工作区：{displayWorkspace}
                            </p>
                          )}
                          {activeExclusiveHelper === undefined && (
                            <p className="jb-welcome__sub">
                              当前模型：{displayModel} · 工作区：{displayWorkspace}
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="jb-starter-grid">
                        {STARTER_PROMPTS.map((starterPrompt) => (
                          <button
                            key={starterPrompt}
                            type="button"
                            className="jb-starter-btn"
                            onClick={() => tiptapComposerRef.current?.setContent(starterPrompt)}
                          >
                            {starterPrompt}
                          </button>
                        ))}
                      </div>
                    </section>
                  </div>
                </div>
              )}

              {chatStreamItems.length > 0 && (
                <virtuoso.Virtuoso
                  key={chatListInstanceKey}
                  ref={chatVirtuosoRef}
                  className="jb-messages-virtuoso"
                  data={chatStreamItems}
                  components={CHAT_VIRTUOSO_PARTS}
                  computeItemKey={(_index, streamItem) => streamItem.id}
                  initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
                  followOutput={(isAtBottom) => {
                    if (pendingJumpTargetRef.current !== undefined) return false;
                    if (isAtBottom) return 'smooth';

                    return false;
                  }}
                  atBottomThreshold={48}
                  atBottomStateChange={(isAtBottom) => {
                    atBottomRef.current = isAtBottom;
                    setShowScrollToBottom(!isAtBottom);
                  }}
                  increaseViewportBy={800}
                  itemContent={(_index, streamItem) => {
                    if (streamItem.kind === 'pending-user') {
                      const parsedPending = api.parseMessageInlineMedia({
                        text: streamItem.text,
                        attachments: streamItem.attachments,
                        workspaces: workspaceList,
                        activeWorkspace: activeChatWorkspace,
                      });
                      const isFailedPending = streamItem.status === 'failed';
                      return (
                        <div className="jb-turn-vrow">
                          <div className="jb-turn-vrow__inner">
                            <div className="jb-turn jb-turn--user" data-status={streamItem.status}>
                              <div className="jb-user-bubble">
                                <TurnMessageMediaBlock
                                  mediaItems={parsedPending.mediaItems}
                                  fallbackFiles={parsedPending.fallbackFiles}
                                  onPreviewImage={setLightboxImage}
                                />
                                {parsedPending.cleanedText.length > 0 && (
                                  <sharedUi.MarkdownContent markdownText={parsedPending.cleanedText} />
                                )}
                              </div>
                              <div className="jb-turn__foot">
                                <span>你</span>
                                {!isFailedPending && streamItem.accepted && !streamItem.isRelayBoundTurn && (
                                  <span>已发送</span>
                                )}
                                {!isFailedPending && streamItem.accepted && streamItem.isRelayBoundTurn && (
                                  <span className="jb-relay-dispatch-chip">
                                    <span className="jb-relay-dispatch-chip__dot" aria-hidden="true" />
                                    <span>
                                      已派发 · 等待 {activeExclusiveHelper?.displayName ?? '外部 AI'}
                                    </span>
                                  </span>
                                )}
                                {!isFailedPending && !streamItem.accepted && <span>发送中…</span>}
                                {isFailedPending && (
                                  <span className="jb-turn__failed-bar">
                                    <antd.Tooltip title={streamItem.errorMessage ?? '网络或服务端异常，请重试'}>
                                      <span className="jb-failed-chip">发送失败</span>
                                    </antd.Tooltip>
                                    <button
                                      type="button"
                                      className="jb-failed-action-btn jb-failed-action-btn--retry"
                                      onClick={() => handleRetryPendingMessage(streamItem.id)}
                                    >
                                      ↻ 重试
                                    </button>
                                    <button
                                      type="button"
                                      className="jb-failed-action-btn jb-failed-action-btn--remove"
                                      onClick={() => handleDismissPendingMessage(streamItem.id)}
                                    >
                                      × 移除
                                    </button>
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    if (streamItem.kind === 'relay-note') {
                      const detailMeta = streamItem.relayPending;
                      let noteBodyText = `${streamItem.workerName} 正在异步处理。你可以继续发问或切换到别的会话，回复到达后会出现在这里`;
                      if (detailMeta?.matchedPrefix === 'remote_peer') {
                        noteBodyText = detailMeta.description?.trim() || '已送达远程，处理中…';
                      }
                      if (replyAckEnabled && detailMeta?.matchedPrefix !== 'remote_peer') {
                        noteBodyText = `${noteBodyText}并进入「待阅回复」`;
                      }
                      if (streamItem.overdue) {
                        noteBodyText = `${streamItem.workerName} 超过 90 秒仍未回执，回复到达后仍会推送`;
                      }

                      const detailPopoverContent = (
                        <div className="jb-relay-detail-pop">
                          <div className="jb-relay-detail-pop__row">
                            <span>外部节点</span>
                            <code>{detailMeta?.workerId ?? streamItem.workerName}</code>
                          </div>
                          {detailMeta?.relayMessageId !== undefined && (
                            <div className="jb-relay-detail-pop__row">
                              <span>派发单号</span>
                              <code>#{String(detailMeta.relayMessageId)}</code>
                            </div>
                          )}
                          {detailMeta !== undefined && detailMeta.forwardedAt > 0 && (
                            <div className="jb-relay-detail-pop__row">
                              <span>派发时间</span>
                              <code>{sharedUi.formatFullDateTime(detailMeta.forwardedAt)}</code>
                            </div>
                          )}
                          {detailMeta?.matchedPrefix !== undefined && (
                            <div className="jb-relay-detail-pop__row">
                              <span>匹配规则</span>
                              <code>{detailMeta.matchedPrefix}</code>
                            </div>
                          )}
                        </div>
                      );

                      return (
                        <div className="jb-turn-vrow">
                          <div className="jb-turn-vrow__inner">
                            <div className="jb-relay-note" data-overdue={streamItem.overdue} role="status">
                              <span className="jb-relay-dispatch-chip__dot" aria-hidden="true" />
                              <span className="jb-relay-note__text">{noteBodyText}</span>
                              <span className="jb-relay-note__actions">
                                {streamItem.lastUserText.length > 0 && (
                                  <button
                                    type="button"
                                    className="jb-relay-note__btn"
                                    onClick={() => {
                                      void sharedUi.copyTextSafe(streamItem.lastUserText).then((ok) => {
                                        if (ok) {
                                          void message.success('已复制最近提问内容');
                                        }
                                      });
                                    }}
                                  >
                                    复制问题
                                  </button>
                                )}
                                {detailMeta !== undefined && (
                                  <antd.Popover trigger="click" placement="topRight" content={detailPopoverContent}>
                                    <button type="button" className="jb-relay-note__btn">
                                      派发详情
                                    </button>
                                  </antd.Popover>
                                )}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    if (streamItem.kind === 'pending-assistant') {
                      let pendingTitle = `${displayBotName} 正在后台运行中…`;
                      if (streamItem.mode === 'sending') {
                        pendingTitle = `${displayBotName} 正在推理并执行工具循环…`;
                      }
                      return (
                        <div className="jb-turn-vrow">
                          <div className="jb-turn-vrow__inner">
                            <div className="jb-turn jb-turn--assistant">
                              <div className="jb-pending-card">
                                <antd.Spin size="small" />
                                <div className="jb-pending-card__content">
                                  <span>{pendingTitle}</span>
                                  {streamItem.liveStep !== undefined && (
                                    <span className="jb-pending-card__step">{streamItem.liveStep}</span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    const turnItem = streamItem.turn;
                    if (turnItem.role === 'user') {
                      const isFeishuMsg = sessionModel.isFeishuUserTurn(
                        turnItem,
                        activeSessionId,
                        activeSessionChannel,
                        activeMeta,
                      );
                      const parsedUserMedia = api.parseMessageInlineMedia({
                        text: turnItem.text,
                        attachments: turnItem.attachments,
                        workspaces: workspaceList,
                        activeWorkspace: activeChatWorkspace,
                      });
                      const relayChipWorkerName =
                        activeRelayPending?.displayName || activeRelayPending?.workerId || '外部 AI';
                      const relayChipTime = activeRelayPending?.forwardedAt ?? turnItem.timestamp;
                      const showRelayChip = streamItem.showRelayDispatchChip && activeRelayPending !== undefined;
                      let userSenderLabel = '你';
                      if (isFeishuMsg) {
                        userSenderLabel = '飞书用户';
                      }
                      const canQuoteUser = activeSessionKind !== 'background' && turnItem.text.trim().length > 0;
                      const showFootRow = !isFeishuMsg || showRelayChip || canQuoteUser;
                      return (
                        <div className="jb-turn-vrow">
                          <div className="jb-turn-vrow__inner">
                            <div className="jb-turn jb-turn--user">
                              {isFeishuMsg && (
                                <div className="jb-turn__source-row">
                                  <span
                                    className="jb-channel-pill jb-channel-pill--feishu"
                                    title={`来自飞书 · ${sharedUi.formatFullDateTime(turnItem.timestamp)}`}
                                  >
                                    <span className="jb-channel-pill__dot" aria-hidden="true" />
                                    <span>飞书 · {sharedUi.formatCompactTime(turnItem.timestamp)}</span>
                                  </span>
                                </div>
                              )}
                              <replyQuoteBar.MessageContextMenuWrapper
                                canQuote={canQuoteUser}
                                canCopy={turnItem.text.length > 0}
                                onQuote={() =>
                                  handleQuoteMessage({
                                    id: turnItem.id,
                                    senderLabel: userSenderLabel,
                                    preview: turnItem.text,
                                  })
                                }
                                onCopy={() => {
                                  void sharedUi.copyTextSafe(turnItem.text).then((ok) => {
                                    if (ok) {
                                      void message.success('消息已复制');
                                    }
                                  });
                                }}
                              >
                                <div className="jb-user-bubble">
                                  <TurnMessageMediaBlock
                                    mediaItems={parsedUserMedia.mediaItems}
                                    fallbackFiles={parsedUserMedia.fallbackFiles}
                                    onPreviewImage={setLightboxImage}
                                  />
                                  {parsedUserMedia.cleanedText.length > 0 && (
                                    <sharedUi.MarkdownContent markdownText={parsedUserMedia.cleanedText} />
                                  )}
                                </div>
                              </replyQuoteBar.MessageContextMenuWrapper>
                              {showFootRow && (
                                <div className="jb-turn__foot">
                                  {!isFeishuMsg && (
                                    <>
                                      <span>你</span>
                                      <span>{sharedUi.formatClockTime(turnItem.timestamp)}</span>
                                    </>
                                  )}
                                  {canQuoteUser && (
                                    <button
                                      type="button"
                                      className="jb-turn__foot-quote-btn"
                                      aria-label="引用回复该条消息"
                                      onClick={() =>
                                        handleQuoteMessage({
                                          id: turnItem.id,
                                          senderLabel: userSenderLabel,
                                          preview: turnItem.text,
                                        })
                                      }
                                    >
                                      <antdIcons.RollbackOutlined />
                                      <span>引用</span>
                                    </button>
                                  )}
                                  {streamItem.showRelayDispatchChip && activeRelayPending !== undefined && (
                                    <span
                                      className="jb-relay-dispatch-chip"
                                      data-overdue={runState.kind === 'relay_overdue'}
                                    >
                                      <span className="jb-relay-dispatch-chip__dot" aria-hidden="true" />
                                      <span>
                                        已派发至外部 AI · {relayChipWorkerName} · {sharedUi.formatClockTime(relayChipTime)}
                                      </span>
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    }

                    const hasTraces = turnItem.toolTraces.length > 0;
                    const splitReply = splitAssistantDebugAppendix(turnItem.text);
                    const matchedAckRef = assistantReplyAckMap.get(turnItem.id);
                    const turnResponder = chatTurnHelpers.resolveResponderIdentity({
                      botName: displayBotName,
                      exclusiveHelper: activeExclusiveHelper,
                      relayPending: activeRelayPending,
                      ackRef: matchedAckRef,
                      turnFrom: turnItem.from,
                      turnChannel: turnItem.channel,
                      allowSessionFallback: false,
                    });
                    const isFlashingTurn = flashingTurnId === turnItem.id;
                    const canQuoteAssistant =
                      activeSessionKind !== 'background' && splitReply.mainMarkdown.trim().length > 0;
                    const originQuestionText = matchedAckRef?.questionText || turnItem.replyToText;
                    const parsedReplyMedia = api.parseMessageInlineMedia({
                      text: splitReply.mainMarkdown,
                      attachments: turnItem.attachments,
                      workspaces: workspaceList,
                      activeWorkspace: activeChatWorkspace,
                    });
                    let assistantRowClass = 'jb-turn-vrow';
                    if (isFlashingTurn) {
                      assistantRowClass = 'jb-turn-vrow jb-turn--flash';
                    }
                    return (
                      <div className={assistantRowClass} data-flash={isFlashingTurn}>
                        <div className="jb-turn-vrow__inner">
                          <div className="jb-turn jb-turn--assistant">
                            <replyQuoteBar.MessageContextMenuWrapper
                              canQuote={canQuoteAssistant}
                              canCopy={turnItem.text.length > 0}
                              onQuote={() =>
                                handleQuoteMessage({
                                  id: turnItem.id,
                                  senderLabel: turnResponder.label,
                                  preview: splitReply.mainMarkdown,
                                })
                              }
                              onCopy={() => {
                                void sharedUi.copyTextSafe(turnItem.text).then((ok) => {
                                  if (ok) {
                                    void message.success('回复已复制');
                                  }
                                });
                              }}
                            >
                              <div className="jb-assistant-card">
                                <div className="jb-assistant-card__head">
                                  <span className="jb-assistant-card__who">
                                    {turnResponder.kind === 'relay' && (
                                      <span className="jb-who-chip jb-who-chip--relay" title={turnResponder.label}>
                                        <antdIcons.ApiOutlined />
                                        <span>{turnResponder.label}</span>
                                      </span>
                                    )}
                                    {turnResponder.kind === 'internal' && (
                                      <>
                                        <span className="jb-bot-avatar jb-bot-avatar--xs" aria-hidden="true">
                                          {activeBotAvatar}
                                        </span>
                                        <span>{displayBotName}</span>
                                      </>
                                    )}
                                    {hasTraces && (
                                      <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
                                        工具调用 ×{String(turnItem.toolTraces.length)}
                                      </antd.Tag>
                                    )}
                                    {turnItem.statusBadge === 'failed' && (
                                      <antd.Tag color="error" style={{ marginInlineEnd: 0 }}>
                                        异常终止
                                      </antd.Tag>
                                    )}
                                    {turnItem.statusBadge === 'stopped' && (
                                      <antd.Tag color="warning" style={{ marginInlineEnd: 0 }}>
                                        已拦截停止
                                      </antd.Tag>
                                    )}
                                  </span>

                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                    {replyAckEnabled && matchedAckRef !== undefined && !matchedAckRef.acked && (
                                      <button
                                        type="button"
                                        className="jb-reply-ack-chip jb-reply-ack-chip--unread"
                                        disabled={ackingMessageId === matchedAckRef.messageId}
                                        aria-label="确认该条回复已读"
                                        onClick={() =>
                                          void handleAckSingleReply(
                                            matchedAckRef.messageId,
                                            true,
                                            matchedAckRef.sessionId,
                                          )
                                        }
                                      >
                                        <span>未读 · ✓ 确认已读</span>
                                      </button>
                                    )}
                                    {replyAckEnabled && matchedAckRef !== undefined && matchedAckRef.acked && (
                                      <antd.Tooltip title="已确认已读（点击可撤销回未读）">
                                        <button
                                          type="button"
                                          className="jb-reply-ack-chip jb-reply-ack-chip--read"
                                          disabled={ackingMessageId === matchedAckRef.messageId}
                                          aria-label="撤销该条回复已读标记"
                                          onClick={() =>
                                            void handleAckSingleReply(
                                              matchedAckRef.messageId,
                                              false,
                                              matchedAckRef.sessionId,
                                            )
                                          }
                                        >
                                          <span>✓ 已读</span>
                                        </button>
                                      </antd.Tooltip>
                                    )}
                                    <span style={{ fontSize: 11, color: 'var(--jb-text-muted)' }}>
                                      {sharedUi.formatClockTime(turnItem.timestamp)}
                                    </span>
                                    {canQuoteAssistant && (
                                      <antd.Tooltip title="引用回复">
                                        <antd.Button
                                          size="small"
                                          type="text"
                                          icon={<antdIcons.RollbackOutlined />}
                                          aria-label="引用回复该条助手消息"
                                          onClick={() =>
                                            handleQuoteMessage({
                                              id: turnItem.id,
                                              senderLabel: turnResponder.label,
                                              preview: splitReply.mainMarkdown,
                                            })
                                          }
                                        />
                                      </antd.Tooltip>
                                    )}
                                    {turnItem.text.length > 0 && (
                                      <antd.Tooltip title="复制回复全文">
                                        <antd.Button
                                          size="small"
                                          type="text"
                                          icon={<antdIcons.CopyOutlined />}
                                          aria-label="复制助手回复"
                                          onClick={() => {
                                            void sharedUi.copyTextSafe(turnItem.text).then((ok) => {
                                              if (ok) {
                                                void message.success('回复已复制');
                                              }
                                            });
                                          }}
                                        />
                                      </antd.Tooltip>
                                    )}
                                  </span>
                                </div>

                                <replyQuoteBar.ReplyOriginQuoteLine text={originQuestionText} />

                                {turnItem.preambles.map((preambleText, preambleIdx) => (
                                  <div
                                    key={`${turnItem.id}-pre-${String(preambleIdx)}`}
                                    className="jb-assistant-preamble"
                                  >
                                    <sharedUi.MarkdownContent markdownText={preambleText} />
                                  </div>
                                ))}

                                {hasTraces && (
                                  <div className="jb-traces-wrap" aria-label="工具调用轨迹">
                                    {turnItem.toolTraces.map((traceEntry, traceIdx) => (
                                      <ToolTraceCard
                                        key={`${traceEntry.callId}-${String(traceIdx)}`}
                                        traceItem={traceEntry}
                                        defaultExpanded={traceEntry.isError || turnItem.toolTraces.length <= 2}
                                      />
                                    ))}
                                  </div>
                                )}

                                {parsedReplyMedia.cleanedText.length > 0 && (
                                  <sharedUi.MarkdownContent markdownText={parsedReplyMedia.cleanedText} />
                                )}

                                <TurnMessageMediaBlock
                                  mediaItems={parsedReplyMedia.mediaItems}
                                  fallbackFiles={parsedReplyMedia.fallbackFiles}
                                  onPreviewImage={setLightboxImage}
                                />

                                {splitReply.debugAppendix.length > 0 && (
                                  <DebugTraceAppendixBlock content={splitReply.debugAppendix} />
                                )}

                                {turnItem.errorNotice !== undefined && turnItem.statusBadge === 'stopped' && (
                                  <antd.Alert type="warning" showIcon message={turnItem.errorNotice} />
                                )}

                                {turnItem.errorNotice !== undefined && turnItem.statusBadge !== 'stopped' && (
                                  <antd.Alert type="error" showIcon message={turnItem.errorNotice} />
                                )}
                              </div>
                            </replyQuoteBar.MessageContextMenuWrapper>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                />
              )}

              {loadingSession && chatStreamItems.length > 0 && (
                <div className="jb-messages-loading-pill" role="status">
                  <antd.Spin size="small" />
                  <span>正在切换会话…</span>
                </div>
              )}

              {showScrollToBottom && chatStreamItems.length > 0 && (
                <button
                  type="button"
                  className="jb-scroll-bottom-btn"
                  onClick={handleScrollToBottom}
                >
                  <antdIcons.ArrowDownOutlined />
                  <span>回到底部</span>
                </button>
              )}
            </div>

            {/* 底部 Tiptap 富文本输入栏（非阻塞无限连续发问 + 引用回复横幅 + 独占接管状态展示 + 后台任务只读保护） */}
            <div className="jb-composer-wrap" data-tour="bots-composer-stop">
              <replyQuoteBar.ReplyQuoteBar quote={quotedMessage} onClear={() => setQuotedMessage(null)} />
              <tiptapComposer.TiptapComposer
                composerRef={tiptapComposerRef}
                active={activeMode === 'bots' && !showMobileConversationsList && !showMobileSettingsView}
                disabled={activeSessionKind === 'background'}
                draftKey={chatDraftKey}
                draftIdleMs={tasksView.AUTO_SAVE_IDLE_MS}
                botLabel={displayBotName}
                placeholder={composerPlaceholder}
                sending={false}
                allowContinuousSend={true}
                showStopButton={isInternalLlmRunning}
                exclusiveHelper={activeExclusiveHelper}
                modelOptions={availableModels}
                defaultModel={selectedBot?.model ?? displayModel}
                selectedModel={selectedModel}
                onChangeModel={setSelectedModel}
                enableAttachments={true}
                enableDebugToggle={consoleCapabilities.trace}
                onSend={handleSendMessage}
                onStop={handleStopSending}
              />
            </div>
          </main>

            {contextPanelOpen && !isReplyAckDockedDesktop && fourCol.metrics.showRightHandle && (
              <resizableColumns.SplitHandle
                side="right"
                label="拖拽调整右侧工作台面板宽度"
                valueNow={fourCol.metrics.rightWidth}
                valueMin={fourCol.metrics.rightMinWidth}
                valueMax={fourCol.metrics.rightMaxWidth}
                dragging={fourCol.draggingSide === 'right'}
                overlayOffsetPx={rightHandleOverlayOffset}
                onPointerDown={fourCol.startRightDrag}
                onReset={fourCol.resetRightWidth}
                onStepKey={(deltaPx, extreme) => fourCol.stepColumnWidth('right', deltaPx, extreme)}
              />
            )}

            <contextPanel.ContextPanel
              open={contextPanelOpen && !showMobileConversationsList && !isReplyAckDockedDesktop}
              active={activeMode === 'bots' && !showMobileSettingsView && authChecked && !authRequired}
              activeSessionId={activeSessionId}
              activeSessionBotId={activeSessionBotId}
              activeWorkspace={activeSessionWorkspace ?? selectedBot?.workspace ?? ''}
              activeBotId={selectedBotIdSafe}
              activeBotName={displayBotName}
              activeBotAvatar={activeBotAvatar}
              activeBotModel={contextPanelBotModel}
              activeChannel={activeSessionChannel}
              activeSessionKind={activeSessionKind}
              activeSessionState={activeSessionState}
              activeSteps={activeSteps}
              activeOriginSessionId={activeOriginSessionId}
              activeForkFromNodeId={activeForkFromNodeId}
              activeTaskId={activeTaskId}
              activeSessionMeta={activeMeta}
              workspaces={workspaceList}
              capabilities={consoleCapabilities}
              sessions={botSessionsTabSharedProps}
              trace={{
                events: traceEvents,
                latestSeq: traceLatestSeq,
                hasMore: traceHasMore,
                loadingOlder: loadingOlderTrace,
                pluginAvailable: tracePluginAvailable,
                loading: loadingTrace,
                errorText: traceError,
                onlyKeyVars: traceOnlyKeyVars,
                debugEnabled: effectiveTraceDebugEnabled,
                recordMode: traceRecordMode,
                togglingDebugMode: togglingTraceDebugMode,
                clearingTrace,
                blobCache,
                loadingBlobHashes,
                blobErrors,
                expandedBlobHashes,
                onChangeOnlyKeyVars: (nextOnlyKeyVars) => {
                  setTraceEvents([]);
                  setTraceLatestSeq(0);
                  setTraceHasMore(false);
                  setTraceOldestSeq(null);
                  setLoadingOlderTrace(false);
                  setTraceOnlyKeyVars(nextOnlyKeyVars);
                },
                onToggleDebugMode: handleToggleTraceDebugMode,
                onClearTrace: handleClearSessionTrace,
                onLoadOlder: handleLoadOlderTrace,
                onRefresh: () => refreshTrace(activeSessionIdRef.current, traceOnlyKeyVars),
                onToggleBlob: handleToggleTraceBlob,
              }}
              approval={{
                approvals: approvalList,
                approvalMode,
                pluginAvailable: approvalPluginAvailable,
                loading: loadingApprovals,
                errorText: approvalError,
                statusFilter: approvalStatusFilter,
                noteDrafts: approvalNoteDrafts,
                decidingId: decidingApprovalId,
                onChangeStatusFilter: (nextFilter) => setApprovalStatusFilter(nextFilter),
                onChangeNoteDraft: handleChangeApprovalNote,
                onDecide: handleDecideApproval,
                onRefresh: () => refreshApprovals(),
              }}
              rightOverlayMode={fourCol.metrics.rightMode}
              isAutoOverlay={fourCol.metrics.autoOverlay}
              requestedTab={contextPanelTabReq}
              isCompactViewport={isCompactViewport}
              onClose={() => handleSetContextPanelOpen(false)}
              onTabChange={(nextTab) => {
                setActiveContextTab(nextTab);
                if (nextTab === 'sessions' && selectedBotIdSafe.length > 0) {
                  void fetchSessionsForBot(selectedBotIdSafe);
                  return;
                }
                if (nextTab === 'trace') {
                  setTraceRefreshNonce((prevNonce) => prevNonce + 1);
                  return;
                }
                if (nextTab === 'approval') {
                  approvalAuthBlockedRef.current = false;
                  void refreshApprovals();
                }
              }}
              onChangeBotAvatar={handleChangeBotAvatar}
              onToggleRightOverlayMode={fourCol.toggleManualRightMode}
              onOpenSubSession={async (subSessionId) => {
                handleOpenBotSession({
                  sessionId: subSessionId,
                  source: 'subsession',
                  parentSessionId: activeSessionIdRef.current,
                });
              }}
              onNavigateWorkspace={navigateWorkspaceHandler}
              onNavigateTasks={navigateTasksHandler}
              onOpenCtlistWindow={handleOpenCtlistWindow}
              onSummaryCountsChange={handleContextSummaryCounts}
            />

            <replyAckDrawer.ReplyAckDrawer
              variant="docked"
              open={isReplyAckDockedDesktop}
              drawerSize={opsDrawerSize}
              items={unackedReplies}
              totalCount={unackedTotalCount}
              loading={loadingUnackedReplies}
              ackingMessageId={ackingMessageId}
              ackingAll={ackingAllReplies}
              activeMessageId={activeReplyAckMessageId}
              errorText={replyAckError}
              onClose={() => setReplyAckDrawerOpen(false)}
              onRefresh={() => refreshUnackedReplies({ sessionId: activeSessionIdRef.current })}
              onJumpToSession={handleJumpToUnackedSession}
              onAckReply={handleAckSingleReply}
              onAckAll={handleAckAllReplies}
            />
          </div>
        </div>

        {/* 模式 2：任务清单（默认直达全量 CTList 工作清单 + 待拍板中心 + SQLite 自动化任务池轻切换） */}
        <div className={tasksPaneClass} aria-hidden={activeMode !== 'tasks' || showMobileSettingsView}>
          {consoleCapabilities.tasks && (
            <div className="jb-tasks-unified">
              <div className="jb-tasks-subbar" role="navigation" aria-label="任务清单视图切换">
                <div className="jb-tasks-subbar__tabs" role="tablist" aria-label="任务清单子视图">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasksSubTab === 'ctlist'}
                    data-active={tasksSubTab === 'ctlist'}
                    className="jb-tasks-subbar__btn"
                    onClick={() => setTasksSubTab('ctlist')}
                  >
                    <antdIcons.UnorderedListOutlined />
                    <span>工作清单</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasksSubTab === 'decisions'}
                    data-active={tasksSubTab === 'decisions'}
                    className="jb-tasks-subbar__btn"
                    onClick={() => setTasksSubTab('decisions')}
                  >
                    <antdIcons.ThunderboltOutlined />
                    <span>待拍板</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasksSubTab === 'pool'}
                    data-active={tasksSubTab === 'pool'}
                    className="jb-tasks-subbar__btn"
                    onClick={() => setTasksSubTab('pool')}
                  >
                    <antdIcons.ScheduleOutlined />
                    <span>自动化任务池</span>
                  </button>
                </div>

                <div className="jb-tasks-subbar__actions">
                  <button
                    type="button"
                    className="jb-tasks-subbar__ext-btn"
                    title="在新窗口打开当前清单页面"
                    onClick={() => {
                      void handleOpenCtlistWindow(activeCtlistFrameSrc, activeCtlistWindowTitle);
                    }}
                  >
                    <antdIcons.ExportOutlined />
                    <span>新窗口打开</span>
                  </button>
                </div>
              </div>

              <div className="jb-tasks-host" style={{ display: ctlistHostDisplay }}>
                {tasksCtlistMounted && (
                  <iframe
                    className="jb-tasks-iframe"
                    src={activeCtlistFrameSrc}
                    title={activeCtlistWindowTitle}
                  />
                )}
              </div>

              <div className="jb-tasks-host" style={{ display: tasksPoolHostDisplay }}>
                <tasksView.TasksView
                  active={activeMode === 'tasks' && tasksSubTab === 'pool' && !showMobileSettingsView}
                  botList={botList}
                  isCompactViewport={isCompactViewport}
                  standaloneWorkbench={standaloneWorkbench}
                  refreshNonce={tasksRefreshNonce}
                  guideFocusCommand={tasksGuideCmd}
                  onDirtyStateChange={setTasksDirty}
                  flushSaveRef={tasksFlushSaveRef}
                  onMobileDetailOpenChange={setMobileTaskDetailOpen}
                />
              </div>
            </div>
          )}
        </div>

        {/* 模式 3：Workspace 工作区模式 */}
        <div className={workspacePaneClass} aria-hidden={activeMode !== 'workspace' || showMobileSettingsView}>
          {consoleCapabilities.workspace && (
            <workspaceView.WorkspaceView
              active={activeMode === 'workspace' && !showMobileSettingsView}
              isCompactViewport={isCompactViewport}
              guideTabCommand={wsGuideTabCmd}
            />
          )}
        </div>

        {/* 模式 4：全宽架构视图（桌面端由主导航「架构」悬浮浮层切换「架构画布 / 架构原理」，彻底去除左侧空栏） */}
        <div
          className={`${tutorialPaneClass} jb-mode-pane--arch`}
          aria-hidden={activeMode !== 'tutorial' || showMobileSettingsView}
        >
          {consoleCapabilities.arch && (
            <>
              {isCompactViewport && (
                <archNavMenu.ArchMobileSwitch
                  archSubTab={archSubTab}
                  onSelectSubTab={setArchSubTab}
                />
              )}

              {archSubTab === 'causal' && (
                <div className="jb-arch-host">
                  <causalArchView.CausalArchView
                    active={activeMode === 'tutorial' && archSubTab === 'causal' && !showMobileSettingsView}
                    isCompactViewport={isCompactViewport}
                    standaloneWorkbench={standaloneWorkbench}
                    onNavigateMode={(nextMode) => {
                      if (
                        nextMode === 'bots'
                        || nextMode === 'tasks'
                        || nextMode === 'workspace'
                        || nextMode === 'tutorial'
                      ) {
                        handleSelectPrimaryMode(nextMode);
                      }
                    }}
                  />
                </div>
              )}

              {archSubTab === 'skeleton' && (
                <div className="jb-arch-host">
                  <skeletonSpineView.SkeletonSpineView
                    active={activeMode === 'tutorial' && archSubTab === 'skeleton' && !showMobileSettingsView}
                    isCompactViewport={isCompactViewport}
                  />
                </div>
              )}

              <div
                className="jb-arch-host"
                style={{ display: tutorialHostDisplay }}
              >
                <tutorialView.TutorialView
                  active={activeMode === 'tutorial' && archSubTab === 'tutorial' && !showMobileSettingsView}
                  isCompactViewport={isCompactViewport}
                  kernelVersion={kernelVersion}
                  healthOnline={healthOnline}
                  botCount={botList.length}
                  standaloneWorkbench={standaloneWorkbench}
                  requestedTab={tutGuideTabReq}
                  completedGuideIds={completedGuideIds}
                  onNavigateMode={handleSelectPrimaryMode}
                  onOpenGuideHub={handleOpenGuideHub}
                  onStartGuideTopic={(topicId) => handleStartGuideTour(topicId, 0)}
                />
              </div>
            </>
          )}
        </div>

        {/* 手机端底部第四栏「⚙ 设置」完整设置页 */}
        {showMobileSettingsView && (
          <MobileSettingsView
            capabilities={consoleCapabilities}
            modelsHealth={modelsHealth}
            loadingModelsHealth={loadingModelsHealth}
            onRefreshModelsHealth={refreshModelsHealthSnapshot}
            onOpenArchTutorial={() => handleSelectPrimaryMode('tutorial')}
            authMe={authMe}
            loadingAuthMe={loadingAuthMe}
            managedUsers={managedUsers}
            loadingManagedUsers={loadingManagedUsers}
            managedUsersError={managedUsersError}
            traceStats={traceStats}
            loadingTraceStats={loadingTraceStats}
            traceStatsAvailable={traceStatsAvailable}
            traceStatsForbidden={traceStatsForbidden}
            traceStatsError={traceStatsError}
            pruningTraceStorage={pruningTraceStorage}
            settingsData={settingsData}
            programList={programList}
            controllingProgramKey={controllingProgramKey}
            hasSavedToken={hasSavedToken}
            loading={loadingSettings}
            reloading={reloadingSettings}
            onOpenTokenModal={(preferredTab) => handleOpenAuthModal(preferredTab ?? 'password')}
            onLogout={handleLogoutCurrentUser}
            onRefreshUsers={refreshManagedUsers}
            onRefreshTraceStats={refreshTraceStats}
            onPruneTraceStorage={handlePruneTraceStorage}
            onRefresh={refreshSettings}
            onReloadDisk={handleReloadDiskConfig}
            onOpenPeerNodeModal={() => setPeerNodeModalOpen(true)}
            onControlProgram={handleControlProgram}
            onOpenProgramWindow={handleOpenProgramWindow}
            replyAckEnabled={replyAckEnabled}
            togglingReplyAck={togglingReplyAck}
            onToggleReplyAck={handleToggleReplyAck}
            approvalMode={approvalMode}
            approvalSettingsAvailable={approvalSettingsAvailable}
            updatingApprovalMode={updatingApprovalMode}
            onChangeApprovalMode={handleChangeApprovalMode}
          />
        )}
      </div>

      {/* 手机端底部固定 56px App TabBar（进入具体全屏聊天或任务全屏详情时自动隐藏让出 100% 屏幕空间） */}
      {showMobileTabBar && (
        <MobileTabBar
          activeMode={activeMode}
          enabledModes={consoleCapabilities.enabledNavs}
          mobileSettingsActive={mobileSettingsActive}
          pendingApprovalCount={pendingApprovalCount}
          unackedReplyCount={globalUnackedBadgeCount}
          onSelectMode={handleSelectPrimaryMode}
          onSelectSettings={handleOpenMobileSettingsTab}
        />
      )}

      {/* 手机端窄屏抽屉式侧栏（Bots 模式机器人与最近会话） */}
      <antd.Drawer
        open={mobileNavOpen}
        placement="left"
        title="机器人与会话"
        size={300}
        onClose={() => setMobileNavOpen(false)}
        styles={{
          body: { padding: 0, height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' },
        }}
      >
        {sidebarElement}
      </antd.Drawer>

      {/* 统一设置抽屉（账号 / 配置 / 令牌 / 托管程序） */}
      <SettingsDrawer
        capabilities={consoleCapabilities}
        open={settingsOpen}
        drawerSize={opsDrawerSize}
        authMe={authMe}
        loadingAuthMe={loadingAuthMe}
        managedUsers={managedUsers}
        loadingManagedUsers={loadingManagedUsers}
        managedUsersError={managedUsersError}
        traceStats={traceStats}
        loadingTraceStats={loadingTraceStats}
        traceStatsAvailable={traceStatsAvailable}
        traceStatsForbidden={traceStatsForbidden}
        traceStatsError={traceStatsError}
        pruningTraceStorage={pruningTraceStorage}
        settingsData={settingsData}
        programList={programList}
        controllingProgramKey={controllingProgramKey}
        hasSavedToken={hasSavedToken}
        loading={loadingSettings}
        reloading={reloadingSettings}
        onClose={() => setSettingsOpen(false)}
        onOpenTokenModal={(preferredTab) => handleOpenAuthModal(preferredTab ?? 'password')}
        onLogout={handleLogoutCurrentUser}
        onRefreshUsers={refreshManagedUsers}
        onRefreshTraceStats={refreshTraceStats}
        onPruneTraceStorage={handlePruneTraceStorage}
        onRefresh={refreshSettings}
        onReloadDisk={handleReloadDiskConfig}
        onOpenPeerNodeModal={() => setPeerNodeModalOpen(true)}
        onControlProgram={handleControlProgram}
        onOpenProgramWindow={handleOpenProgramWindow}
        replyAckEnabled={replyAckEnabled}
        togglingReplyAck={togglingReplyAck}
        onToggleReplyAck={handleToggleReplyAck}
        approvalMode={approvalMode}
        approvalSettingsAvailable={approvalSettingsAvailable}
        updatingApprovalMode={updatingApprovalMode}
        onChangeApprovalMode={handleChangeApprovalMode}
      />

      {/* 「待阅回复」窄屏/移动端抽屉（桌面 >= 1080px 在主布局右侧内联停靠零遮挡） */}
      <replyAckDrawer.ReplyAckDrawer
        variant="drawer"
        open={replyAckEnabled && replyAckDrawerOpen && !isReplyAckDockedDesktop}
        drawerSize={opsDrawerSize}
        items={unackedReplies}
        totalCount={unackedTotalCount}
        loading={loadingUnackedReplies}
        ackingMessageId={ackingMessageId}
        ackingAll={ackingAllReplies}
        activeMessageId={activeReplyAckMessageId}
        errorText={replyAckError}
        onClose={() => setReplyAckDrawerOpen(false)}
        onRefresh={() => refreshUnackedReplies({ sessionId: activeSessionIdRef.current })}
        onJumpToSession={handleJumpToUnackedSession}
        onAckReply={handleAckSingleReply}
        onAckAll={handleAckAllReplies}
      />

      {/* 移动端 L2 聊天页底部 70% 会话切换抽屉（直接复用 BotSessionsTab，严格按当前 Bot 隔离） */}
      <antd.Drawer
        open={mobileSessionsDrawerOpen}
        placement="bottom"
        size="70%"
        title={`${selectedBot?.name ?? displayBotName} 的会话`}
        onClose={() => setMobileSessionsDrawerOpen(false)}
        styles={{
          body: { padding: 10, display: 'flex', flexDirection: 'column', overflowY: 'auto' },
        }}
      >
        <botSessionsTab.BotSessionsTab
          {...botSessionsTabSharedProps}
          childSubSessions={[]}
          onNewSession={() => {
            handleStartNewSession();
            setMobileSessionsDrawerOpen(false);
          }}
          onOpenSession={(openInput) => {
            handleOpenBotSession(openInput);
            setMobileSessionsDrawerOpen(false);
          }}
        />
      </antd.Drawer>

      {/* Bot 侧栏 1 步直达的轻量级 Spoke 快速导入弹窗 */}
      {consoleCapabilities.peerNode && (
        <peerNodeModal.SpokeQuickImportModal
          open={spokeImportOpen}
          isCompactViewport={isCompactViewport}
          onClose={() => setSpokeImportOpen(false)}
          onImported={handleSpokeImported}
          onOpenAdvanced={handleOpenPeerNodeAdvanced}
        />
      )}

      {/* 节点互联 / 添加外部渠道 Bot 完整弹窗 */}
      {consoleCapabilities.peerNode && (
        <peerNodeModal.PeerNodeModal
          open={peerNodeModalOpen}
          isBossAdmin={authMe?.role === 'boss_admin' || authMe?.user?.role === 'boss_admin'}
          initialTab={peerNodeInitialTab}
          botList={botList}
          onImported={(importedEvent) => {
            void handleSpokeImported(importedEvent);
          }}
          onClose={() => setPeerNodeModalOpen(false)}
        />
      )}

      {/* 登录 JimuBots 双模式弹窗（账号密码默认 + 令牌登录备用） */}
      <TokenAuthModal
        open={tokenModalOpen}
        reasonHint={tokenModalHint}
        defaultTab={tokenModalDefaultTab}
        onCancel={() => setTokenModalOpen(false)}
        onPasswordLoginSuccess={(loginRes) => {
          setTokenModalOpen(false);
          setAuthMe({
            ok: true,
            authenticated: true,
            role: loginRes.user.role,
            isLocal: false,
            user: loginRes.user,
          });
          triggerFullAuthRefresh();
          void message.success(`欢迎回来，${loginRes.user.displayName}`);
        }}
        onSaveToken={(nextToken) => {
          api.saveAuthToken(nextToken);
          setTokenModalOpen(false);
          triggerFullAuthRefresh();
          if (nextToken.trim().length > 0) {
            void message.success('远端访问令牌已保存');
            return;
          }
          void message.info('已清除本地保存的令牌');
        }}
      />

      {/* 交互式功能引导目录中心抽屉 */}
      <interactiveGuide.GuideHubDrawer
        open={guideHubOpen}
        drawerSize={opsDrawerSize}
        activeMode={activeMode}
        completedTopicIds={completedGuideIds}
        capabilities={consoleCapabilities}
        onClose={() => setGuideHubOpen(false)}
        onStartTour={handleStartGuideTour}
        onResetProgress={handleResetGuideProgress}
      />

      {/* 基于 antd.Tour 的实地聚光灯交互控制器 */}
      <interactiveGuide.InteractiveTourOverlay
        activeTour={activeGuideTour}
        isCompactViewport={isCompactViewport}
        capabilities={consoleCapabilities}
        onPrepareStep={handlePrepareGuideStep}
        onChangeStep={(nextStepIdx) => {
          setActiveGuideTour((prevTour) => {
            if (prevTour === undefined) return undefined;

            return {
              ...prevTour,
              stepIndex: nextStepIdx,
            };
          });
        }}
        onFinishTopic={handleFinishGuideTopic}
        onCloseTour={() => setActiveGuideTour(undefined)}
        onBackToHub={handleOpenGuideHub}
      />

      {/* 消息流图片附件点击放大灯箱预览 */}
      <antd.Modal
        open={lightboxImage !== undefined}
        title={lightboxImage?.name ?? '图片预览'}
        footer={null}
        centered
        width="auto"
        className="jb-lightbox-modal"
        onCancel={() => setLightboxImage(undefined)}
      >
        {lightboxImage?.dataUrl !== undefined && (
          <div className="jb-lightbox-body">
            <img src={lightboxImage.dataUrl} alt={lightboxImage.name} className="jb-lightbox-img" />
            <div className="jb-lightbox-meta">
              <span>{lightboxImage.name}</span>
              {lightboxImage.size > 0 && (
                <span>{tiptapComposer.formatAttachmentSize(lightboxImage.size)}</span>
              )}
            </div>
          </div>
        )}
      </antd.Modal>

      {fourCol.draggingSide !== undefined && <div className="jb-drag-shield" aria-hidden="true" />}
      </div>
    </div>
  );
}

/** 深色科技风 AntD Token（复用 Theme.ts 统一色源，保障静态核验兼容性）。 */
const DARK_ANTD_THEME_TOKEN = themeMod.DARK_ANTD_THEME_TOKEN;

/**
 * JimuBots 主聊天与控制台顶层根组件（支持 4 主题、毛玻璃质感与自定义插件主题实时热切换）。
 * @returns 挂载 ConfigProvider 与 AntD App 的根节点。
 */
export function JimuChatApp(): react.JSX.Element {
  const [themeState, setThemeState] = react.useState<types.ThemePreferenceState>(() =>
    themeMod.initThemeSystem(),
  );

  react.useEffect(() => {
    setThemeState(themeMod.initThemeSystem());
    return themeMod.subscribeThemeChange(setThemeState);
  }, []);

  const resolvedAntd = themeMod.resolveAntdThemeConfig(themeState.theme);
  let algorithm = antd.theme.defaultAlgorithm;
  let themeToken = resolvedAntd.token;
  if (resolvedAntd.isDark) {
    algorithm = antd.theme.darkAlgorithm;
    if (themeState.theme === 'dark') {
      themeToken = DARK_ANTD_THEME_TOKEN;
    }
  }

  return (
    <antd.ConfigProvider
      theme={{
        algorithm,
        token: themeToken,
      }}
    >
      <antd.App>
        <ChatConsoleBody themeMode={themeState.theme} />
      </antd.App>
    </antd.ConfigProvider>
  );
}

//M 在浏览器 DOM #root 容器就绪时挂载 JimuBots 三模式聚合主控制台应用。
const rootElement = document.getElementById('root');
if (rootElement !== null) {
  const reactRoot = reactDomClient.createRoot(rootElement);
  reactRoot.render(<JimuChatApp />);
}
