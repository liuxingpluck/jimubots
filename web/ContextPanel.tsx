/**
 * JimuBots 主聊天页统一右侧工作台面板：
 * 聚焦当前选中 Bot 的 4 大专属上下文页签：「关联任务 | 事件轨迹 | 审批 | 状态与设置」，
 * 支持桌面默认展开停靠（>=1080px）、覆盖浮层切换、窄屏优雅抽屉降级与 localStorage 展开态记忆。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import * as sharedUi from '@web/SharedUi';
import * as api from './Api.ts';
import * as nativeLinks from './NativeLinks.ts';
import type * as types from './Types.ts';

/** 浏览器 localStorage 保存右侧关联面板展开偏好的键名。 */
const CONTEXT_PANEL_OPEN_STORAGE_KEY = 'jimubots.web.contextPanelOpen.v1';

/** 桌面右侧停靠最小视口宽度阈值（低于该宽度自动切为右侧 Drawer 防挤压聊天区）。 */
const INLINE_DOCK_MIN_WIDTH_PX = 1080;

/** 无显式本地偏好时，右侧工作台默认自动展开的宽屏最小视口宽度阈值（<=1439px 默认折叠以让出主聊天区宽度）。 */
const DEFAULT_EXPANDED_MIN_WIDTH_PX = 1440;

/** 存在 running 状态后台子会话时的静默刷新轮询周期（3 秒）。 */
const SUBSESSION_POLL_INTERVAL_MS = 3_000;

/** 关联清单面板最多展示的任务条数上限。 */
const MAX_DISPLAYED_CTLIST_ITEMS = 12;

/** 单条任务最多内联展示的标签数量（超出显示 +N）。 */
const MAX_INLINE_TASK_TAGS = 3;

/** 后台子会话状态展示元信息查表（遵循 JM003 禁 switch）。 */
const SUBSESSION_STATUS_META: Readonly<
  Record<types.SubSessionStatus, { readonly label: string; readonly badgeClass: string }>
> = {
  running: { label: '运行中', badgeClass: 'jb-ctx-badge--running' },
  done: { label: '已完成', badgeClass: 'jb-ctx-badge--done' },
  error: { label: '失败', badgeClass: 'jb-ctx-badge--error' },
};

/** 审批工单状态展示元信息查表（遵循 JM003 禁 switch）。 */
const PANEL_APPROVAL_STATUS_META: Readonly<
  Record<types.ApprovalStatus, { readonly label: string; readonly tagColor: string }>
> = {
  pending: { label: '待审批', tagColor: 'processing' },
  approved: { label: '已批准', tagColor: 'success' },
  rejected: { label: '已拒绝', tagColor: 'error' },
  timeout: { label: '已超时', tagColor: 'warning' },
  cancelled: { label: '已取消', tagColor: 'default' },
};

/** 风险等级展示元信息查表。 */
const PANEL_DECISION_RISK_META: Readonly<
  Record<
    types.DecisionRiskLevel,
    { readonly label: string; readonly tagColor: string; readonly strokeColor: string }
  >
> = {
  low: { label: '低风险', tagColor: 'success', strokeColor: '#34d399' },
  medium: { label: '中风险', tagColor: 'warning', strokeColor: '#fbbf24' },
  high: { label: '高风险', tagColor: 'error', strokeColor: '#f87171' },
};

/** 预审结论展示元信息查表。 */
const PANEL_DECISION_VERDICT_META: Readonly<
  Record<types.DecisionVerdict, { readonly label: string; readonly tagColor: string }>
> = {
  pass: { label: '建议放行', tagColor: 'success' },
  need_human: { label: '需人工复核', tagColor: 'warning' },
  reject: { label: '建议拒绝', tagColor: 'error' },
};

/** 模型 Token 用量统计来源展示标签查表（遵循 JM003 禁 switch）。 */
const MODEL_USAGE_SOURCE_LABEL: Readonly<Record<types.ModelUsageSource, string>> = {
  none: '未统计',
  upstream: '实测',
  estimated: '估算',
  mixed: '混合',
};

/** 右侧面板统一页签枚举（关联任务 / 事件轨迹 / 审批 / 状态与设置）。 */
export type ContextPanelTab = 'ctlist' | 'trace' | 'approval' | 'context' | 'subsessions';

/** 统一渲染的 4 个 Bot 专属清晰页签类型。 */
type VisibleContextTab = 'ctlist' | 'trace' | 'approval' | 'context';

/** 关联面板向主控制台透传的紧凑计数摘要。 */
export interface ContextPanelSummaryCounts {
  readonly subSessionCount: number;           /** 当前会话关联后台子会话总数 */
  readonly runningSubSessionCount: number;    /** 当前运行中后台子会话数量 */
  readonly relatedTaskCount: number;          /** 命中当前上下文的相关任务数 */
}

/** 右侧事件轨迹页签数据与动作契约。 */
export interface ContextPanelTraceProps {
  readonly events: readonly types.TraceEventItem[];                 /** 已加载的事件轨迹列表 */
  readonly latestSeq: number;                                       /** 当前最新 seq 游标 */
  readonly hasMore: boolean;                                        /** 是否仍有更早的历史事件可加载 */
  readonly loadingOlder: boolean;                                   /** 是否正在向前翻页加载更早记录 */
  readonly pluginAvailable: boolean;                                /** 服务端是否已挂载 trace 插件 */
  readonly loading: boolean;                                        /** 是否正在全量刷新轨迹 */
  readonly errorText: string | undefined;                           /** 加载失败提示文案 */
  readonly onlyKeyVars: boolean;                                    /** 是否仅显示关键变量变化事件 */
  readonly debugEnabled: boolean;                                   /** 本会话是否开启调试录制 */
  readonly recordMode: types.TraceRecordMode;                       /** 服务端全局录制模式 */
  readonly togglingDebugMode: boolean;                              /** 是否正在切换调试录制开关 */
  readonly clearingTrace: boolean;                                  /** 是否正在清空本会话轨迹 */
  readonly blobCache: ReadonlyMap<string, types.TraceBlobRecord>;   /** 去重快照本地缓存 */
  readonly loadingBlobHashes: ReadonlySet<string>;                  /** 正在加载中的快照哈希集合 */
  readonly blobErrors: ReadonlyMap<string, string>;                 /** 快照加载错误信息映射 */
  readonly expandedBlobHashes: ReadonlySet<string>;                 /** 当前展开的快照哈希集合 */
  readonly onChangeOnlyKeyVars: (nextOnlyKeyVars: boolean) => void; /** 切换仅关键变量筛选回调 */
  readonly onToggleDebugMode: (nextEnabled: boolean) => Promise<void>; /** 切换调试录制开关回调 */
  readonly onClearTrace: () => Promise<void>;                       /** 清空当前会话轨迹回调 */
  readonly onLoadOlder: () => Promise<void>;                        /** 向前翻页加载更早历史事件回调 */
  readonly onRefresh: () => Promise<void>;                          /** 手动刷新轨迹回调 */
  readonly onToggleBlob: (blobHash: string) => Promise<void>;       /** 展开或收起快照回调 */
}

/** 右侧人工审批页签数据与动作契约。 */
export interface ContextPanelApprovalProps {
  readonly approvals: readonly types.ApprovalRecord[];
  readonly pluginAvailable: boolean;
  readonly loading: boolean;
  readonly errorText: string | undefined;
  readonly statusFilter: 'all' | 'pending';
  readonly noteDrafts: ReadonlyMap<string, string>;
  readonly decidingId: string | undefined;
  readonly onChangeStatusFilter: (next: 'all' | 'pending') => void;
  readonly onChangeNoteDraft: (id: string, note: string) => void;
  readonly onDecide: (id: string, approve: boolean) => Promise<void>;
  readonly onRefresh: () => Promise<void>;
}

/** 右侧关联面板组件属性。 */
export interface ContextPanelProps {
  readonly open: boolean;                                                /** 面板当前是否展开 */
  readonly active: boolean;                                              /** Bots 聊天页与认证是否处于激活态 */
  readonly activeSessionId: string | undefined;                          /** 当前激活会话 ID */
  readonly activeWorkspace: string;                                      /** 当前会话绑定的工作区名称（未绑定为空串） */
  readonly activeBotId: string;                                          /** 当前机器人 ID */
  readonly activeBotName: string;                                        /** 当前机器人显示名称 */
  readonly activeBotAvatar?: string;                                     /** 当前机器人自定义图标 */
  readonly activeBotModel?: string;                                      /** 当前模型标识 */
  readonly activeChannel?: string;                                       /** 当前会话渠道标识（如 feishu） */
  readonly activeSessionKind?: types.BotSessionKind;                     /** 当前会话类型（front/background） */
  readonly activeSessionState?: types.SessionState;                      /** 当前会话运行状态 */
  readonly activeSteps?: number;                                         /** 当前会话累计推理步数 */
  readonly activeOriginSessionId?: string;                               /** 分叉来源会话 ID */
  readonly activeForkFromNodeId?: string;                                /** 分叉锚点节点 ID */
  readonly activeTaskId?: string;                                        /** 关联任务 ID */
  readonly activeSessionMeta?: Record<string, unknown>;                  /** 当前会话扩展元数据 */
  readonly workspaces: readonly types.WorkspaceProfile[];                /** 可选授权工作区列表 */
  readonly trace?: ContextPanelTraceProps;                               /** 事件轨迹页签上下文 */
  readonly approval?: ContextPanelApprovalProps;                         /** 人工审批页签上下文 */
  readonly rightOverlayMode?: types.ShellColumnMode;                     /** 当前右栏模式（dock / overlay） */
  readonly isAutoOverlay?: boolean;                                      /** 是否因视口窄/挤自动进入覆盖态 */
  readonly requestedTab?: {
    readonly tab: ContextPanelTab;    /** 外部请求跳转的目标页签 */
    readonly seq: number;             /** 递增触发序列 */
  };
  readonly isCompactViewport: boolean;                                   /** 是否手机端窄屏 */
  readonly onClose: () => void;                                          /** 折叠收起面板回调 */
  readonly onTabChange?: (tab: VisibleContextTab) => void;               /** 页签切换通知回调 */
  readonly onChangeBotAvatar?: (botId: string, nextEmoji: string) => void; /** 修改机器人图标回调 */
  readonly onToggleRightOverlayMode?: () => void;                        /** 切换停靠/浮层模式回调 */
  readonly onOpenSubSession: (subSessionId: string) => Promise<void>;    /** 点击后台子会话直达完整对话回调 */
  readonly onNavigateWorkspace?: () => void;                             /** 可选跳转至工作区浏览页回调 */
  readonly onNavigateTasks?: () => void;                                 /** 可选跳转至任务清单视图回调 */
  readonly onOpenCtlistWindow?: (href: string, title?: string) => Promise<void>; /** 原生窗口打开任务清单回调 */
  readonly onSummaryCountsChange?: (counts: ContextPanelSummaryCounts) => void;
}

/** 清单智能相关性筛选排序入参（#783 单对象入参）。 */
export interface RankLinkedCtlistInput {
  readonly items: readonly types.LinkedCtlistItem[];    /** 全量清单项 */
  readonly workspace: string;                           /** 当前绑定工作区名称 */
  readonly botId: string;                               /** 当前机器人 ID */
  readonly botName: string;                             /** 当前机器人显示名称 */
  readonly sessionId: string | undefined;               /** 当前会话 ID */
  readonly maxTotal?: number;                           /** 最多返回总条数（默认 12） */
}

/** 清单智能分组筛选结果。 */
export interface RankedLinkedCtlistResult {
  readonly relatedItems: readonly types.LinkedCtlistItem[];       /** 命中工作区/Bot/会话的相关任务 */
  readonly recentTodoItems: readonly types.LinkedCtlistItem[];    /** 补位展示的最近更新未完成待办 */
  readonly totalRelatedMatches: number;                           /** 命中上下文的相关任务总数（未截断） */
}

/**
 * 读取右侧关联面板初始展开状态：
 * - 若用户未保存过显式偏好，仅在宽屏（>=1440px）默认展开，<=1439px 默认折叠以把宝贵宽度留给聊天正文；
 * - 若用户曾手动展开，则在支持停靠的桌面宽度（>=1080px）恢复展开。
 * @returns 初始是否展开布尔值。
 */
export function readInitialContextPanelOpen(): boolean {
  const viewportWidth = getViewportWidth();
  try {
    const savedRaw = window.localStorage.getItem(CONTEXT_PANEL_OPEN_STORAGE_KEY);
    if (savedRaw === 'false' || savedRaw === '0') return false;
    if (savedRaw === 'true' || savedRaw === '1') return viewportWidth >= INLINE_DOCK_MIN_WIDTH_PX;
  } catch {
    return viewportWidth >= DEFAULT_EXPANDED_MIN_WIDTH_PX;
  }
  return viewportWidth >= DEFAULT_EXPANDED_MIN_WIDTH_PX;
}

/**
 * 将右侧关联面板展开/折叠偏好持久化至 localStorage。
 * @param nextOpen 最新展开状态。
 */
export function persistContextPanelOpen(nextOpen: boolean): void {
  try {
    let serialized = 'false';
    if (nextOpen) {
      serialized = 'true';
    }
    window.localStorage.setItem(CONTEXT_PANEL_OPEN_STORAGE_KEY, serialized);
  } catch {
    return;
  }
}

/**
 * 安全读取当前浏览器视口宽度（非浏览器环境兜底 1440）。
 * @returns 视口像素宽度。
 */
function getViewportWidth(): number {
  if (typeof window === 'undefined') return 1440;

  return window.innerWidth;
}

/**
 * 响应式探测当前视口是否窄于右侧内联停靠阈值（< 1080px 时使用 Drawer 防止挤压消息流）。
 * @returns 需要以 Drawer 形式展开返回 true。
 */
function useIsNarrowContextViewport(): boolean {
  const [narrow, setNarrow] = react.useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;

    return window.matchMedia(`(max-width: ${String(INLINE_DOCK_MIN_WIDTH_PX - 1)}px)`).matches;
  });

  react.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mediaQuery = window.matchMedia(`(max-width: ${String(INLINE_DOCK_MIN_WIDTH_PX - 1)}px)`);
    setNarrow(mediaQuery.matches);

    const handleMediaChange = (event: MediaQueryListEvent): void => {
      setNarrow(event.matches);
    };
    mediaQuery.addEventListener('change', handleMediaChange);
    return () => mediaQuery.removeEventListener('change', handleMediaChange);
  }, []);

  return narrow;
}

/** 将外部请求的页签 key 归一化为 5 个可见页签之一。 */
function normalizeVisibleTab(tab: ContextPanelTab): VisibleContextTab {
  if (tab === 'subsessions') return 'context';

  return tab;
}

/** 格式化快照变量字典的紧凑值。 */
function formatPanelFactValue(factValue: unknown): string {
  if (factValue === null) return 'null';
  if (factValue === undefined) return 'undefined';
  if (typeof factValue === 'string') return factValue;
  if (typeof factValue === 'number' || typeof factValue === 'boolean') return String(factValue);

  try {
    return JSON.stringify(factValue);
  } catch {
    return '[Unserializable]';
  }
}

/** 美化脱敏后的快照内容展示。 */
function formatPanelBlobContent(rawContent: string): string {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return rawContent;

  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    return JSON.stringify(parsedJson, null, 2);
  } catch {
    return rawContent;
  }
}

/**
 * 格式化模型 Token 用量紧凑读数（例如 `1.2K` / `2.5M`）。
 * @param rawTokens 原始 Token 计数。
 * @returns 紧凑展示字符串。
 */
function formatHealthTokenCount(rawTokens: number): string {
  if (!Number.isFinite(rawTokens) || rawTokens <= 0) return '0';
  if (rawTokens >= 1_000_000) return `${(rawTokens / 1_000_000).toFixed(1)}M`;
  if (rawTokens >= 1_000) return `${(rawTokens / 1_000).toFixed(1)}K`;

  return String(Math.round(rawTokens));
}

/**
 * 计算单个冷却中模型的实时剩余冷却秒数。
 * @param entry 模型健康度条目。
 * @param nowMs 当前毫秒时间戳。
 * @returns 剩余冷却秒数（非冷却态返回 0）。
 */
function computeModelCooldownSec(entry: types.ModelHealthEntry, nowMs: number): number {
  if (entry.state !== 'cooldown') return 0;

  if (entry.cooldownUntil !== null && Number.isFinite(entry.cooldownUntil)) {
    const deltaMs = entry.cooldownUntil - nowMs;
    if (deltaMs <= 0) return 0;

    return Math.ceil(deltaMs / 1000);
  }
  if (entry.cooldownRemainingMs <= 0) return 0;

  return Math.ceil(entry.cooldownRemainingMs / 1000);
}

/**
 * 判断当前会话来源渠道（飞书 / 网页）。
 * @param input 会话 ID、渠道字段与扩展元数据。
 * @returns 来源渠道枚举 `'feishu' | 'web'`。
 */
function resolveSessionSourceKind(input: {
  readonly sessionId: string | undefined;
  readonly channel?: string;
  readonly meta?: Record<string, unknown>;
}): 'feishu' | 'web' {
  if (input.channel !== undefined && input.channel.trim().toLowerCase() === 'feishu') {
    return 'feishu';
  }
  if (input.meta !== undefined && typeof input.meta.channel === 'string') {
    if (input.meta.channel.trim().toLowerCase() === 'feishu') return 'feishu';
  }
  if (input.sessionId !== undefined) {
    const cleanId = input.sessionId.trim();
    if (cleanId.startsWith('ses_feishu_') || cleanId.startsWith('feishu_')) return 'feishu';
  }
  return 'web';
}

/** 收集当前上下文的匹配关键词。 */
function collectContextMatchTokens(input: {
  readonly workspace: string;
  readonly botId: string;
  readonly botName: string;
  readonly sessionId: string | undefined;
}): string[] {
  const tokenSet = new Set<string>();
  const addCandidate = (rawValue: string | undefined, skipGenericDefault = false): void => {
    if (rawValue === undefined) return;

    const cleanVal = rawValue.trim().toLowerCase();
    if (cleanVal.length < 2) return;
    if (skipGenericDefault && cleanVal === 'default') return;

    tokenSet.add(cleanVal);
  };

  addCandidate(input.workspace, true);
  addCandidate(input.botId, false);
  addCandidate(input.botName, false);
  addCandidate(input.sessionId, false);
  return [...tokenSet];
}

/** 判断单条任务是否在标签或标题中命中上下文关键词。 */
function matchesCtlistContext(item: types.LinkedCtlistItem, matchTokens: readonly string[]): boolean {
  if (matchTokens.length === 0) return false;

  const lowerTitle = item.title.toLowerCase();
  const lowerTags = item.tags.map((tagEntry) => api.normalizeTagLabel(tagEntry).toLowerCase());
  for (const token of matchTokens) {
    if (lowerTitle.includes(token)) return true;

    for (const tagText of lowerTags) {
      if (tagText === token || tagText.includes(token)) return true;
    }
  }
  return false;
}

/**
 * 按「上下文相关任务优先 → 最近更新未完成待办补位」智能筛选并截断最多 12 条清单任务。
 * @param input 全量清单条目与当前会话上下文参数（#783 单对象入参）。
 * @returns 分组后的相关任务与最近待办列表。
 */
export function rankLinkedCtlistItems(input: RankLinkedCtlistInput): RankedLinkedCtlistResult {
  const maxTotal = input.maxTotal ?? MAX_DISPLAYED_CTLIST_ITEMS;
  const matchTokens = collectContextMatchTokens({
    workspace: input.workspace,
    botId: input.botId,
    botName: input.botName,
    sessionId: input.sessionId,
  });

  const matchedRelated: types.LinkedCtlistItem[] = [];
  const otherUndone: types.LinkedCtlistItem[] = [];
  for (const itemEntry of input.items) {
    if (matchesCtlistContext(itemEntry, matchTokens)) {
      matchedRelated.push(itemEntry);
      continue;
    }
    if (!itemEntry.done) {
      otherUndone.push(itemEntry);
    }
  }

  matchedRelated.sort((left, right) => {
    if (left.done !== right.done) {
      if (!left.done) return -1;

      return 1;
    }
    return right.updatedAt - left.updatedAt;
  });
  otherUndone.sort((left, right) => right.updatedAt - left.updatedAt);

  const relatedSlice = matchedRelated.slice(0, maxTotal);
  const remainingSlots = Math.max(0, maxTotal - relatedSlice.length);
  const recentTodoSlice = otherUndone.slice(0, remainingSlots);
  return {
    relatedItems: relatedSlice,
    recentTodoItems: recentTodoSlice,
    totalRelatedMatches: matchedRelated.length,
  };
}

/** 解析单行快速建任务输入，提取 `#标签` 并附带上下文标签。 */
function buildQuickCtlistCreatePayload(input: {
  readonly rawInput: string;
  readonly workspace: string;
  readonly botName: string;
}): { readonly title: string; readonly tags: string[] } {
  const parts = input.rawInput.trim().split(/\s+/u).filter((tok) => tok.length > 0);
  const titleWords: string[] = [];
  const collectedTags: string[] = [];

  for (const tok of parts) {
    if (tok.startsWith('#') && tok.length > 1) {
      const cleanTag = api.normalizeTagLabel(tok);
      if (cleanTag.length > 0) {
        collectedTags.push(cleanTag);
        continue;
      }
    }
    titleWords.push(tok);
  }

  const cleanWorkspace = input.workspace.trim();
  if (cleanWorkspace.length > 0 && cleanWorkspace.toLowerCase() !== 'default') {
    collectedTags.push(cleanWorkspace);
  }
  const cleanBotName = input.botName.trim();
  if (cleanBotName.length > 0 && cleanBotName !== '助手') {
    collectedTags.push(cleanBotName);
  }

  let cleanTitle = titleWords.join(' ').trim();
  if (cleanTitle.length === 0) {
    cleanTitle = input.rawInput.trim();
  }
  return {
    title: cleanTitle,
    tags: api.normalizeTagList(collectedTags),
  };
}

/** 将可选工作区列表与当前绑定工作区合并去重。 */
function buildSelectableWorkspaceNames(
  workspaces: readonly types.WorkspaceProfile[],
  activeWorkspace: string,
): string[] {
  const nameList: string[] = [];
  const seen = new Set<string>();
  const cleanActive = activeWorkspace.trim();
  if (cleanActive.length > 0) {
    seen.add(cleanActive);
    nameList.push(cleanActive);
  }
  for (const wsProfile of workspaces) {
    const cleanName = wsProfile.name.trim();
    if (cleanName.length > 0 && !seen.has(cleanName)) {
      seen.add(cleanName);
      nameList.push(cleanName);
    }
  }
  return nameList;
}

/** 单条关联任务行组件。 */
function CtlistTaskRow(props: {
  readonly item: types.LinkedCtlistItem;
  readonly onOpenCtlistWindow?: (href: string, title?: string) => Promise<void>;
}): react.JSX.Element {
  const { item } = props;
  const itemHref = api.resolveAppRelativeHref(`./ctlist/?item=${encodeURIComponent(item.id)}`);
  const visibleTags = item.tags.slice(0, MAX_INLINE_TASK_TAGS);
  const hiddenTagCount = Math.max(0, item.tags.length - visibleTags.length);

  let rowClass = 'jb-ctx-task-row';
  if (item.done) {
    rowClass = 'jb-ctx-task-row jb-ctx-task-row--done';
  }

  const handleOpenRow = (ev: react.MouseEvent<HTMLAnchorElement>): void => {
    ev.preventDefault();
    if (props.onOpenCtlistWindow !== undefined) {
      void props.onOpenCtlistWindow(itemHref, `任务 · ${item.title}`);
      return;
    }
    void nativeLinks.openExternalUrl(itemHref, {
      title: `任务 · ${item.title}`,
      kindHint: 'same_origin',
    });
  };

  return (
    <a
      href={itemHref}
      target="_blank"
      rel="noopener noreferrer"
      className={rowClass}
      title={`${item.title} · 点击查看详情`}
      onClick={handleOpenRow}
    >
      <span className="jb-ctx-task-row__check" aria-hidden="true">
        {item.done && <antdIcons.CheckCircleFilled className="jb-ctx-task-check--done" />}
        {!item.done && <span className="jb-ctx-task-check--todo" />}
      </span>
      <span className="jb-ctx-task-row__main">
        <span className="jb-ctx-task-row__title">{item.title}</span>
        {(visibleTags.length > 0 || item.blockCount > 0) && (
          <span className="jb-ctx-task-row__meta">
            {visibleTags.map((tagText) => (
              <span key={tagText} className="jb-ctx-tag-chip">
                #{tagText}
              </span>
            ))}
            {hiddenTagCount > 0 && <span className="jb-ctx-tag-chip">+{String(hiddenTagCount)}</span>}
            {item.blockCount > 0 && <span className="jb-ctx-block-chip">{String(item.blockCount)}块</span>}
          </span>
        )}
      </span>
      <span className="jb-ctx-task-row__ext" aria-hidden="true">
        <antdIcons.ExportOutlined />
      </span>
    </a>
  );
}

/** 渲染右侧「事件轨迹」页签内容。 */
function TracePanelView(props: {
  readonly activeSessionId: string | undefined;
  readonly trace: ContextPanelTraceProps;
}): react.JSX.Element {
  const { message } = antd.App.useApp();
  const traceProps = props.trace;
  let filterModeValue = 'all';
  if (traceProps.onlyKeyVars) {
    filterModeValue = 'keyvars';
  }
  let emptyTraceText = '日常对话默认不录制详细轨迹以节省存储。点亮输入栏 #调试 或开启上方「本会话调试录制」即可按需追踪。';
  if (traceProps.debugEnabled || traceProps.recordMode === 'all') {
    emptyTraceText = '当前会话已开启调试录制，下一轮对话产生事件后将按最新在顶倒序展示';
  }
  if (traceProps.onlyKeyVars) {
    emptyTraceText = '暂无包含关键变量变化的事件，可切回「全部事件」查看';
  }
  const sessionReady = props.activeSessionId !== undefined;
  const canClearTrace =
    sessionReady && traceProps.pluginAvailable && traceProps.events.length > 0 && !traceProps.clearingTrace;
  let blankTraceHintText = '发送首条消息或载入历史会话后，可在此查看完整运行轨迹';
  if (traceProps.debugEnabled) {
    blankTraceHintText = '已预先开启「本会话调试录制」：发送首条消息创建会话后将自动开始录制事件轨迹';
  }
  let modeLabel = '按需录制';
  if (traceProps.recordMode === 'all') {
    modeLabel = '全量模式';
  }
  if (traceProps.debugEnabled) {
    modeLabel = '本会话录制中';
  }

  return (
    <div className="jb-ctx-tab-fill">
      <div className="jb-ops-toolbar">
        <antd.Segmented
          size="small"
          value={filterModeValue}
          options={[
            { label: '全部事件', value: 'all' },
            { label: '仅关键变量', value: 'keyvars' },
          ]}
          onChange={(selectedValue) => {
            traceProps.onChangeOnlyKeyVars(selectedValue === 'keyvars');
          }}
        />
        <div className="jb-ops-toolbar__actions">
          <antd.Popconfirm
            title="清空当前会话轨迹？"
            description="仅删除当前会话已录制的事件轨迹，不影响其他会话。"
            okText="清空"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            disabled={!canClearTrace}
            onConfirm={() => void traceProps.onClearTrace()}
          >
            <antd.Button
              size="small"
              danger
              icon={<antdIcons.DeleteOutlined />}
              loading={traceProps.clearingTrace}
              disabled={!canClearTrace}
            >
              清空轨迹
            </antd.Button>
          </antd.Popconfirm>
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={traceProps.loading}
            disabled={!sessionReady}
            onClick={() => void traceProps.onRefresh()}
          >
            刷新
          </antd.Button>
        </div>
      </div>

      <div className="jb-ops-trace-controls">
        <label className="jb-trace-mode-switch">
          <antdIcons.BugOutlined />
          <span>本会话调试录制</span>
          <antd.Switch
            size="small"
            checked={traceProps.debugEnabled}
            loading={traceProps.togglingDebugMode}
            disabled={!traceProps.pluginAvailable || traceProps.togglingDebugMode}
            aria-label="本会话调试录制"
            onChange={(checked) => void traceProps.onToggleDebugMode(checked)}
          />
        </label>
        <span className="jb-mono-chip">{modeLabel}</span>
      </div>

      {props.activeSessionId !== undefined && traceProps.pluginAvailable && (
        <div className="jb-ops-meta-strip">
          <span className="jb-mono-chip">
            共 {String(traceProps.events.length)} 条 · 最新 seq #{String(traceProps.latestSeq)}
          </span>
        </div>
      )}

      {props.activeSessionId === undefined && (
        <div className="jb-ctx-empty">{blankTraceHintText}</div>
      )}

      {props.activeSessionId !== undefined && !traceProps.pluginAvailable && (
        <antd.Alert
          type="info"
          showIcon
          message="事件轨迹插件未挂载"
          description="当前服务端未启用 trace 路由。"
        />
      )}

      {props.activeSessionId !== undefined && traceProps.pluginAvailable && traceProps.errorText !== undefined && (
        <antd.Alert type="warning" showIcon message="读取事件轨迹失败" description={traceProps.errorText} />
      )}

      {props.activeSessionId !== undefined && traceProps.loading && traceProps.events.length === 0 && (
        <div className="jb-ops-loading">
          <antd.Spin size="small" />
          <span>正在加载事件轨迹…</span>
        </div>
      )}

      {props.activeSessionId !== undefined
        && traceProps.pluginAvailable
        && !traceProps.loading
        && traceProps.errorText === undefined
        && traceProps.events.length === 0 && (
          <div className="jb-ctx-empty">{emptyTraceText}</div>
        )}

      {traceProps.events.length > 0 && (
        <div className="jb-ctx-virtuoso-fill" aria-label="事件时间线">
          <virtuoso.Virtuoso
            className="jb-virtuoso-list"
            data={traceProps.events}
            computeItemKey={(_index, eventItem) => `${String(eventItem.seq)}-${eventItem.eventName}`}
            increaseViewportBy={500}
            components={{
              Footer: () => {
                if (!traceProps.hasMore) return null;

                return (
                  <div className="jb-trace-load-more">
                    <antd.Button
                      size="small"
                      block
                      icon={<antdIcons.HistoryOutlined />}
                      loading={traceProps.loadingOlder}
                      disabled={traceProps.loadingOlder || traceProps.loading}
                      onClick={() => void traceProps.onLoadOlder()}
                    >
                      加载更早记录
                    </antd.Button>
                  </div>
                );
              },
            }}
            itemContent={(_index, eventItem) => {
              const changedSet = new Set(eventItem.changedKeys);
              const factEntries = Object.entries(eventItem.facts);
              const blobHash = eventItem.blobHash;
              const hasBlob = blobHash !== null && blobHash.length > 0;
              const isBlobExpanded = hasBlob && traceProps.expandedBlobHashes.has(blobHash);
              const isBlobLoading = hasBlob && traceProps.loadingBlobHashes.has(blobHash);

              let cachedBlob: types.TraceBlobRecord | undefined;
              let blobError: string | undefined;
              if (hasBlob) {
                cachedBlob = traceProps.blobCache.get(blobHash);
                blobError = traceProps.blobErrors.get(blobHash);
              }
              const isCachedLocally = cachedBlob !== undefined;

              let blobBtnText = '展开快照';
              let blobBtnType: 'default' | 'link' = 'link';
              let blobBtnIcon = <antdIcons.EyeOutlined />;
              if (isBlobExpanded) {
                blobBtnText = '收起快照';
                blobBtnType = 'default';
                blobBtnIcon = <antdIcons.DownOutlined />;
              }
              if (!isBlobExpanded && isCachedLocally) {
                blobBtnText = '展开快照 (已缓存)';
              }

              return (
                <div className="jb-trace-vrow">
                  <article className="jb-trace-item">
                    <div className="jb-trace-item__head">
                      <span className="jb-trace-item__title">
                        <span className="jb-trace-seq">#{String(eventItem.seq)}</span>
                        <span className="jb-trace-name" title={eventItem.eventName}>
                          {eventItem.eventName}
                        </span>
                      </span>
                      <span className="jb-trace-time" title={sharedUi.formatFullDateTime(eventItem.createdAt)}>
                        {sharedUi.formatClockTime(eventItem.createdAt)}
                      </span>
                    </div>

                    <div className="jb-trace-source" title={eventItem.source}>
                      {eventItem.kind} · {eventItem.source}
                    </div>

                    {eventItem.changedKeys.length > 0 && (
                      <div className="jb-trace-changed-row">
                        <span className="jb-trace-label">关键变化</span>
                        <div className="jb-trace-changed-pills">
                          {eventItem.changedKeys.map((changedKey) => (
                            <span key={changedKey} className="jb-trace-changed-pill">
                              {changedKey}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {factEntries.length > 0 && (
                      <div className="jb-trace-facts">
                        {factEntries.map(([factKey, factVal]) => {
                          const isChangedFact = changedSet.has(factKey);
                          let factItemClass = 'jb-trace-fact';
                          if (isChangedFact) {
                            factItemClass = 'jb-trace-fact jb-trace-fact--changed';
                          }
                          const formattedFactVal = formatPanelFactValue(factVal);
                          return (
                            <div key={factKey} className={factItemClass}>
                              <span className="jb-trace-fact__k">{factKey}</span>
                              <span className="jb-trace-fact__v" title={formattedFactVal}>
                                {formattedFactVal}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {hasBlob && (
                      <div className="jb-trace-blob-area">
                        <div className="jb-trace-blob-bar">
                          <span className="jb-trace-blob-hash" title={blobHash}>
                            <antdIcons.CodeOutlined /> blob: {blobHash.slice(0, 10)}…
                          </span>
                          <antd.Button
                            size="small"
                            type={blobBtnType}
                            icon={blobBtnIcon}
                            loading={isBlobLoading}
                            onClick={() => void traceProps.onToggleBlob(blobHash)}
                          >
                            {blobBtnText}
                          </antd.Button>
                        </div>

                        {isBlobExpanded && (
                          <div className="jb-trace-blob-panel">
                            {isBlobLoading && cachedBlob === undefined && (
                              <div className="jb-ops-loading" style={{ padding: '10px 0' }}>
                                <antd.Spin size="small" />
                                <span>正在按需加载去重快照…</span>
                              </div>
                            )}

                            {blobError !== undefined && <antd.Alert type="info" showIcon message={blobError} />}

                            {cachedBlob !== undefined && (
                              <>
                                <div className="jb-trace-blob-panel__head">
                                  <span>安全脱敏快照 · {String(cachedBlob.byteLen)} B</span>
                                  <antd.Button
                                    size="small"
                                    type="text"
                                    icon={<antdIcons.CopyOutlined />}
                                    onClick={() => {
                                      void sharedUi.copyTextSafe(cachedBlob.content).then((copied) => {
                                        if (copied) {
                                          void message.success('快照内容已复制');
                                        }
                                      });
                                    }}
                                  >
                                    复制
                                  </antd.Button>
                                </div>
                                <pre className="jb-trace-blob-pre">{formatPanelBlobContent(cachedBlob.content)}</pre>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                </div>
              );
            }}
          />
        </div>
      )}
    </div>
  );
}

/** 渲染右侧「审批」页签内容（彻底去除内部工程代号，产品化表述）。 */
function ApprovalPanelView(props: { readonly approval: ContextPanelApprovalProps }): react.JSX.Element {
  const { message } = antd.App.useApp();
  const apProps = props.approval;
  const pendingCount = apProps.approvals.filter((entry) => entry.status === 'pending').length;

  const sortedApprovals = [...apProps.approvals].sort((leftItem, rightItem) => {
    const leftPending = leftItem.status === 'pending';
    const rightPending = rightItem.status === 'pending';
    if (leftPending && !rightPending) return -1;
    if (!leftPending && rightPending) return 1;

    return rightItem.createdAt - leftItem.createdAt;
  });

  let visibleApprovals = sortedApprovals;
  if (apProps.statusFilter === 'pending') {
    visibleApprovals = sortedApprovals.filter((entry) => entry.status === 'pending');
  }

  let emptyHint = '暂无审批工单记录';
  if (apProps.statusFilter === 'pending') {
    emptyHint = '当前没有待人工审批的工单';
  }

  return (
    <div className="jb-ctx-tab-fill">
      <div className="jb-ops-toolbar">
        <antd.Segmented
          size="small"
          value={apProps.statusFilter}
          options={[
            { label: `全部 (${String(apProps.approvals.length)})`, value: 'all' },
            { label: `待审批 (${String(pendingCount)})`, value: 'pending' },
          ]}
          onChange={(selectedValue) => {
            if (selectedValue === 'pending') {
              apProps.onChangeStatusFilter('pending');
              return;
            }
            apProps.onChangeStatusFilter('all');
          }}
        />
        <antd.Button
          size="small"
          icon={<antdIcons.ReloadOutlined />}
          loading={apProps.loading}
          onClick={() => void apProps.onRefresh()}
        >
          刷新
        </antd.Button>
      </div>

      <antd.Alert
        type="info"
        showIcon
        icon={<antdIcons.SafetyCertificateOutlined />}
        message="高危操作人工核验"
        description="高风险工具执行前需人工确认放行，预审评分仅作参考。"
      />

      {!apProps.pluginAvailable && <div className="jb-ctx-empty">当前服务端未启用人工审批插件</div>}

      {apProps.pluginAvailable && apProps.errorText !== undefined && (
        <antd.Alert type="warning" showIcon message="读取审批队列失败" description={apProps.errorText} />
      )}

      {apProps.pluginAvailable && apProps.loading && apProps.approvals.length === 0 && (
        <div className="jb-ops-loading">
          <antd.Spin size="small" />
          <span>正在刷新审批工单…</span>
        </div>
      )}

      {apProps.pluginAvailable
        && !apProps.loading
        && apProps.errorText === undefined
        && visibleApprovals.length === 0 && <div className="jb-ctx-empty">{emptyHint}</div>}

      {visibleApprovals.length > 0 && (
        <div className="jb-ctx-virtuoso-fill" aria-label="人工审批工单列表">
          <virtuoso.Virtuoso
            className="jb-virtuoso-list"
            data={visibleApprovals}
            computeItemKey={(_index, record) => record.id}
            increaseViewportBy={400}
            itemContent={(_index, record) => {
              const statusMeta = PANEL_APPROVAL_STATUS_META[record.status] ?? PANEL_APPROVAL_STATUS_META.pending;
              const isPending = record.status === 'pending';
              const isDeciding = apProps.decidingId === record.id;
              const noteDraft = apProps.noteDrafts.get(record.id) ?? '';
              const decision = record.decision;

              let cardClass = 'jb-approval-card';
              if (isPending) {
                cardClass = 'jb-approval-card jb-approval-card--pending';
              }

              return (
                <div className="jb-approval-vrow">
                  <article className={cardClass}>
                    <div className="jb-approval-card__head">
                      <span className="jb-approval-card__badges">
                        <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
                          {record.kind}
                        </antd.Tag>
                        <antd.Tag color={statusMeta.tagColor} style={{ marginInlineEnd: 0 }}>
                          {statusMeta.label}
                        </antd.Tag>
                      </span>
                      <span className="jb-trace-time" title={sharedUi.formatFullDateTime(record.createdAt)}>
                        {sharedUi.formatClockTime(record.createdAt)}
                      </span>
                    </div>

                    <div className="jb-approval-summary">{record.summary}</div>

                    <div className="jb-approval-meta">
                      <span className="jb-mono-chip" title={record.workspace}>
                        <antdIcons.FolderOutlined /> {record.workspace}
                      </span>
                      <button
                        type="button"
                        className="jb-mono-chip jb-mono-chip--btn"
                        title={`点击复制 sessionId: ${record.sessionId}`}
                        onClick={() => {
                          void sharedUi.copyTextSafe(record.sessionId).then((copied) => {
                            if (copied) {
                              void message.success(`已复制 ${record.sessionId}`);
                            }
                          });
                        }}
                      >
                        {record.sessionId.slice(0, 12)}…
                        <antdIcons.CopyOutlined />
                      </button>
                    </div>

                    {record.detail.trim().length > 0 && (
                      <pre className="jb-approval-detail-pre">{record.detail}</pre>
                    )}

                    {decision !== undefined && (() => {
                      const riskMeta =
                        PANEL_DECISION_RISK_META[decision.risk] ?? PANEL_DECISION_RISK_META.medium;
                      const verdictMeta =
                        PANEL_DECISION_VERDICT_META[decision.verdict] ?? PANEL_DECISION_VERDICT_META.need_human;
                      return (
                        <div className={`jb-decision-card jb-decision-card--${decision.risk}`}>
                          <div className="jb-decision-card__head">
                            <span className="jb-decision-card__title">
                              <antdIcons.SafetyCertificateOutlined />
                              <span>预审风险评估</span>
                            </span>
                            <span className="jb-decision-card__tags">
                              <antd.Tag color={riskMeta.tagColor} style={{ marginInlineEnd: 0 }}>
                                {riskMeta.label}
                              </antd.Tag>
                              <antd.Tag color={verdictMeta.tagColor} style={{ marginInlineEnd: 0 }}>
                                {verdictMeta.label}
                              </antd.Tag>
                            </span>
                          </div>
                          <div className="jb-decision-score-row">
                            <span className="jb-decision-score-val">
                              安全分 {String(Math.round(decision.score * 100))} / 100
                            </span>
                            <span className="jb-decision-model" title={decision.model}>
                              {decision.model} · {String(decision.elapsedMs)}ms
                            </span>
                          </div>
                          <antd.Progress
                            percent={Math.max(0, Math.min(100, Math.round(decision.score * 100)))}
                            size="small"
                            showInfo={false}
                            strokeColor={riskMeta.strokeColor}
                          />
                          <div className="jb-decision-reason">{decision.reason}</div>
                        </div>
                      );
                    })()}

                    {isPending && (
                      <div className="jb-approval-actions">
                        <antd.Input
                          size="small"
                          value={noteDraft}
                          disabled={isDeciding}
                          placeholder="可选：输入审批备注（审计记录）…"
                          onChange={(ev) => apProps.onChangeNoteDraft(record.id, ev.target.value)}
                        />
                        <div className="jb-approval-btns">
                          <antd.Button
                            type="primary"
                            size="small"
                            icon={<antdIcons.CheckOutlined />}
                            loading={isDeciding}
                            disabled={apProps.decidingId !== undefined && !isDeciding}
                            onClick={() => void apProps.onDecide(record.id, true)}
                          >
                            批准
                          </antd.Button>
                          <antd.Button
                            danger
                            size="small"
                            icon={<antdIcons.CloseOutlined />}
                            loading={isDeciding}
                            disabled={apProps.decidingId !== undefined && !isDeciding}
                            onClick={() => void apProps.onDecide(record.id, false)}
                          >
                            拒绝
                          </antd.Button>
                        </div>
                      </div>
                    )}

                    {!isPending && (
                      <div className="jb-approval-settled">
                        <span>决议说明：{record.note || '（无备注）'}</span>
                        {record.decidedAt !== null && (
                          <span>落定时间：{sharedUi.formatClockTime(record.decidedAt)}</span>
                        )}
                      </div>
                    )}
                  </article>
                </div>
              );
            }}
          />
        </div>
      )}
    </div>
  );
}

/**
 * 主聊天页右侧工作台面板：统一承接关联任务、事件轨迹、审批、状态与设置 4 大 Bot 专属页签。
 * @param props 组件属性。
 * @returns 右侧停靠面板、窄屏抽屉或 null（折叠时保持后台轻量计数同步）。
 */
export function ContextPanel(props: ContextPanelProps): react.JSX.Element | null {
  const { message } = antd.App.useApp();
  const isNarrowViewport = useIsNarrowContextViewport();

  const [subSessions, setSubSessions] = react.useState<types.SubSessionSummary[]>([]);
  const [subSessionsAvailable, setSubSessionsAvailable] = react.useState<boolean>(true);
  const [loadingSubSessions, setLoadingSubSessions] = react.useState<boolean>(false);

  const [ctlistItems, setCtlistItems] = react.useState<types.LinkedCtlistItem[]>([]);
  const [loadingCtlist, setLoadingCtlist] = react.useState<boolean>(false);

  const [spawnFormOpen, setSpawnFormOpen] = react.useState<boolean>(false);
  const [spawnTaskDraft, setSpawnTaskDraft] = react.useState<string>('');
  const [spawnWorkspaceDraft, setSpawnWorkspaceDraft] = react.useState<string>('');
  const [spawningSubSession, setSpawningSubSession] = react.useState<boolean>(false);

  const [quickTaskDraft, setQuickTaskDraft] = react.useState<string>('');
  const [creatingQuickTask, setCreatingQuickTask] = react.useState<boolean>(false);
  const [activeTab, setActiveTab] = react.useState<VisibleContextTab>('ctlist');
  const [metaExpanded, setMetaExpanded] = react.useState<boolean>(false);
  const [modelsHealth, setModelsHealth] = react.useState<types.ModelsHealthSnapshot | undefined>(undefined);
  const [loadingModelsHealth, setLoadingModelsHealth] = react.useState<boolean>(false);
  const [modelsHealthExpanded, setModelsHealthExpanded] = react.useState<boolean>(false);
  const [healthNowMs, setHealthNowMs] = react.useState<number>(() => Date.now());

  react.useEffect(() => {
    if (props.requestedTab !== undefined) {
      setActiveTab(normalizeVisibleTab(props.requestedTab.tab));
    }
  }, [props.requestedTab]);

  const activeSessionIdRef = react.useRef<string | undefined>(props.activeSessionId);
  activeSessionIdRef.current = props.activeSessionId;

  const hasRunningSubSessions = react.useMemo(() => {
    return subSessions.some((entry) => entry.status === 'running');
  }, [subSessions]);

  const rankedCtlist = react.useMemo(() => {
    return rankLinkedCtlistItems({
      items: ctlistItems,
      workspace: props.activeWorkspace,
      botId: props.activeBotId,
      botName: props.activeBotName,
      sessionId: props.activeSessionId,
      maxTotal: MAX_DISPLAYED_CTLIST_ITEMS,
    });
  }, [ctlistItems, props.activeWorkspace, props.activeBotId, props.activeBotName, props.activeSessionId]);

  const selectableWorkspaces = react.useMemo(() => {
    return buildSelectableWorkspaceNames(props.workspaces, props.activeWorkspace);
  }, [props.workspaces, props.activeWorkspace]);

  react.useEffect(() => {
    if (props.onSummaryCountsChange === undefined) return;

    const runningCount = subSessions.filter((entry) => entry.status === 'running').length;
    props.onSummaryCountsChange({
      subSessionCount: subSessions.length,
      runningSubSessionCount: runningCount,
      relatedTaskCount: rankedCtlist.totalRelatedMatches,
    });
  }, [subSessions, rankedCtlist.totalRelatedMatches, props.onSummaryCountsChange]);

  const refreshSubSessions = react.useCallback(
    async (options?: { readonly silent?: boolean; readonly signal?: AbortSignal }): Promise<void> => {
      const targetSessionId = activeSessionIdRef.current;
      if (targetSessionId === undefined || targetSessionId.trim().length === 0) {
        setSubSessions([]);
        setLoadingSubSessions(false);
        return;
      }

      const isSilent = options?.silent === true;
      if (!isSilent) {
        setLoadingSubSessions(true);
      }
      try {
        const listRes = await api.fetchSessionSubSessions({
          sessionId: targetSessionId,
          signal: options?.signal,
        });
        if (options?.signal?.aborted === true) return;
        if (activeSessionIdRef.current !== targetSessionId) return;

        setSubSessionsAvailable(listRes.available);
        setSubSessions([...listRes.subsessions]);
      } catch (loadError: unknown) {
        if (options?.signal?.aborted === true) return;
        if (loadError instanceof DOMException && loadError.name === 'AbortError') return;

        if (!isSilent) {
          void message.warning(`加载后台子会话失败：${sharedUi.getReadableError(loadError)}`);
        }
      } finally {
        if (options?.signal?.aborted !== true && !isSilent) {
          setLoadingSubSessions(false);
        }
      }
    },
    [message],
  );

  const refreshCtlistItems = react.useCallback(
    async (options?: { readonly silent?: boolean; readonly signal?: AbortSignal }): Promise<void> => {
      const isSilent = options?.silent === true;
      if (!isSilent) {
        setLoadingCtlist(true);
      }
      try {
        const fetchedItems = await api.fetchLinkedCtlistItems({ signal: options?.signal });
        if (options?.signal?.aborted === true) return;

        setCtlistItems(fetchedItems);
      } catch (loadError: unknown) {
        if (options?.signal?.aborted === true) return;
        if (loadError instanceof DOMException && loadError.name === 'AbortError') return;
      } finally {
        if (options?.signal?.aborted !== true && !isSilent) {
          setLoadingCtlist(false);
        }
      }
    },
    [],
  );

  /** 静默拉取全局模型运行健康态与冷却倒计时（接口不可用时优雅静默不弹错）。 */
  const refreshModelsHealth = react.useCallback(
    async (options?: { readonly silent?: boolean; readonly signal?: AbortSignal }): Promise<void> => {
      const isSilent = options?.silent === true;
      if (!isSilent) {
        setLoadingModelsHealth(true);
      }
      try {
        const snapshot = await api.fetchModelsHealth(options?.signal);
        if (options?.signal?.aborted === true) return;

        setModelsHealth(snapshot);
        setHealthNowMs(Date.now());
      } catch {
        if (options?.signal?.aborted === true) return;
      } finally {
        if (options?.signal?.aborted !== true && !isSilent) {
          setLoadingModelsHealth(false);
        }
      }
    },
    [],
  );

  const hasActiveModelCooldown = react.useMemo(() => {
    if (modelsHealth === undefined || !modelsHealth.available) return false;

    return modelsHealth.models.some((entry) => entry.state === 'cooldown' && entry.cooldownRemainingMs > 0);
  }, [modelsHealth]);

  react.useEffect(() => {
    setSpawnWorkspaceDraft(props.activeWorkspace.trim());
    if (!props.active) return;

    const controller = new AbortController();
    void refreshSubSessions({ silent: !props.open, signal: controller.signal });
    return () => controller.abort();
  }, [props.active, props.activeSessionId, props.activeWorkspace, props.open, refreshSubSessions]);

  react.useEffect(() => {
    if (!props.active || !hasRunningSubSessions || props.activeSessionId === undefined) return;

    const pollTimer = window.setInterval(() => {
      void refreshSubSessions({ silent: true });
    }, SUBSESSION_POLL_INTERVAL_MS);
    return () => window.clearInterval(pollTimer);
  }, [props.active, hasRunningSubSessions, props.activeSessionId, refreshSubSessions]);

  react.useEffect(() => {
    if (!props.active) return;

    const controller = new AbortController();
    void refreshCtlistItems({ silent: !props.open, signal: controller.signal });
    return () => controller.abort();
  }, [props.active, props.open, refreshCtlistItems]);

  react.useEffect(() => {
    if (!props.active || !props.open || activeTab !== 'context') return;

    const controller = new AbortController();
    void refreshModelsHealth({ silent: false, signal: controller.signal });
    return () => controller.abort();
  }, [props.active, props.open, activeTab, refreshModelsHealth]);

  react.useEffect(() => {
    if (!props.open || activeTab !== 'context' || !modelsHealthExpanded || !hasActiveModelCooldown) {
      return;
    }

    setHealthNowMs(Date.now());
    const cooldownTickTimer = window.setInterval(() => {
      setHealthNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(cooldownTickTimer);
  }, [props.open, activeTab, modelsHealthExpanded, hasActiveModelCooldown]);

  const handleRefreshAll = (): void => {
    void refreshSubSessions({ silent: false });
    void refreshCtlistItems({ silent: false });
    if (activeTab === 'context') {
      void refreshModelsHealth({ silent: false });
    }
    if (activeTab === 'trace' && props.trace !== undefined) {
      void props.trace.onRefresh();
    }
    if (activeTab === 'approval' && props.approval !== undefined) {
      void props.approval.onRefresh();
    }
  };

  const handleSubmitSpawn = async (): Promise<void> => {
    if (spawningSubSession) return;

    const targetSessionId = props.activeSessionId;
    if (targetSessionId === undefined || targetSessionId.trim().length === 0) {
      void message.warning('请先发送消息建立会话后再派发后台子会话');
      return;
    }
    const cleanTask = spawnTaskDraft.trim();
    if (cleanTask.length === 0) {
      void message.warning('请输入要派发的后台任务指令');
      return;
    }

    setSpawningSubSession(true);
    try {
      let chosenWorkspace = spawnWorkspaceDraft.trim();
      if (chosenWorkspace.length === 0) {
        chosenWorkspace = props.activeWorkspace.trim();
      }
      const spawnRes = await api.spawnSessionSubSession({
        sessionId: targetSessionId,
        task: cleanTask,
        bot: props.activeBotId || undefined,
        workspace: chosenWorkspace || undefined,
      });
      setSpawnTaskDraft('');
      setSpawnFormOpen(false);
      void message.success(spawnRes.message || '后台子会话已派发');
      await refreshSubSessions({ silent: true });
    } catch (spawnError: unknown) {
      void message.error(`派发后台子会话失败：${sharedUi.getReadableError(spawnError)}`);
    } finally {
      setSpawningSubSession(false);
    }
  };

  const handleSubmitQuickTask = async (): Promise<void> => {
    if (creatingQuickTask) return;

    const rawText = quickTaskDraft.trim();
    if (rawText.length === 0) return;

    setCreatingQuickTask(true);
    try {
      const payload = buildQuickCtlistCreatePayload({
        rawInput: rawText,
        workspace: props.activeWorkspace,
        botName: props.activeBotName,
      });
      const createdItem = await api.createQuickCtlistItem({
        title: payload.title,
        tags: payload.tags,
      });
      setQuickTaskDraft('');
      setCtlistItems((prevItems) => {
        const deduped = prevItems.filter((entry) => entry.id !== createdItem.id);
        return [createdItem, ...deduped];
      });
      void message.success(`已创建清单任务：${createdItem.title}`);
    } catch (createError: unknown) {
      void message.error(`创建清单任务失败：${sharedUi.getReadableError(createError)}`);
    } finally {
      setCreatingQuickTask(false);
    }
  };

  const handleSelectTab = (nextTab: VisibleContextTab): void => {
    setActiveTab(nextTab);
    props.onTabChange?.(nextTab);
  };

  if (!props.open) return null;

  const cleanWorkspace = props.activeWorkspace.trim();
  const matchedWorkspace = props.workspaces.find((wsEntry) => wsEntry.name === cleanWorkspace);
  const sourceKind = resolveSessionSourceKind({
    sessionId: props.activeSessionId,
    channel: props.activeChannel,
    meta: props.activeSessionMeta,
  });
  const isRefreshingAny =
    loadingSubSessions
    || loadingCtlist
    || loadingModelsHealth
    || props.trace?.loading === true
    || props.approval?.loading === true;
  const ctlistIndexHref = api.resolveAppRelativeHref('./ctlist/');
  const shownTaskTotal = rankedCtlist.relatedItems.length + rankedCtlist.recentTodoItems.length;
  const metaJsonKeys = Object.keys(props.activeSessionMeta ?? {});
  const isDrawerMode = props.isCompactViewport || isNarrowViewport;
  const pendingApprovalCount = (props.approval?.approvals ?? []).filter((item) => item.status === 'pending').length;

  const handleOpenCtlistHref = (targetHref: string, titleText: string): void => {
    if (props.onOpenCtlistWindow !== undefined) {
      void props.onOpenCtlistWindow(targetHref, titleText);
      return;
    }
    void nativeLinks.openExternalUrl(targetHref, {
      title: titleText,
      kindHint: 'same_origin',
      onBlocked: (reason) => void message.warning(reason),
    });
  };

  let dockBtnTooltip = '取消停靠（浮层覆盖中间聊天区）';
  if (props.rightOverlayMode === 'overlay') {
    dockBtnTooltip = '停靠回右侧栏（挤压布局）';
  }

  let workspaceLabel = '默认工作区';
  let workspaceNameClass = 'jb-ctx-ws-name jb-ctx-ws-name--empty';
  if (cleanWorkspace.length > 0) {
    workspaceLabel = cleanWorkspace;
    workspaceNameClass = 'jb-ctx-ws-name';
  }

  let spawnBtnTooltip = '派发新的后台子会话';
  if (props.activeSessionId === undefined) {
    spawnBtnTooltip = '请先发送消息建立会话';
  }

  let sourceLabel = '网页';
  let sourceBadgeClass = 'jb-ctx-source-pill jb-ctx-source-pill--web';
  if (sourceKind === 'feishu') {
    sourceLabel = '飞书';
    sourceBadgeClass = 'jb-ctx-source-pill jb-ctx-source-pill--feishu';
  }

  let sessionKindLabel = '前台即时';
  if (props.activeSessionKind === 'background') {
    sessionKindLabel = '后台异步';
  }

  let ctlistCountText: string | undefined;
  if (shownTaskTotal > 0) {
    ctlistCountText = String(shownTaskTotal);
  }
  let approvalCountText: string | undefined;
  if (pendingApprovalCount > 0) {
    approvalCountText = String(pendingApprovalCount);
  }

  const panelTabs: ReadonlyArray<{
    readonly key: VisibleContextTab;
    readonly label: string;
    readonly countText?: string;
    readonly activeDot?: boolean;
    readonly tourId?: string;
  }> = [
    {
      key: 'ctlist',
      label: '关联任务',
      countText: ctlistCountText,
    },
    {
      key: 'trace',
      label: '事件轨迹',
      tourId: 'bots-trace-drawer',
    },
    {
      key: 'approval',
      label: '审批',
      countText: approvalCountText,
      activeDot: pendingApprovalCount > 0,
      tourId: 'bots-approval-drawer',
    },
    {
      key: 'context',
      label: '状态与设置',
      activeDot: hasRunningSubSessions,
    },
  ];

  let dockButtonType: 'primary' | 'text' = 'text';
  if (props.rightOverlayMode === 'overlay') {
    dockButtonType = 'primary';
  }

  const resolvedBotAvatar = props.activeBotAvatar ?? api.resolveBotAvatarEmoji({
    botId: props.activeBotId,
    botName: props.activeBotName,
  });

  let chevronRotateStyle: string | undefined;
  if (metaExpanded) {
    chevronRotateStyle = 'rotate(180deg)';
  }
  let modelsHealthChevronStyle: string | undefined;
  if (modelsHealthExpanded) {
    modelsHealthChevronStyle = 'rotate(180deg)';
  }
  const modelHealthEntries = modelsHealth?.models ?? [];
  const modelsHealthAvailable = modelsHealth?.available === true;
  const activeCooldownTotal = modelsHealth?.activeCooldownCount ?? 0;

  const showInlineCloseBtn = isDrawerMode || props.rightOverlayMode === 'overlay';

  const panelInner = (
    <div className="jb-ctx-panel__inner">
      <div className="jb-ctx-topbar">
        <div className="jb-ctx-tabs" role="tablist" aria-label="右侧工作台视图切换">
          {panelTabs.map((tabItem) => {
            const isSelected = activeTab === tabItem.key;
            const sharedTabProps = {
              type: 'button' as const,
              role: 'tab',
              'aria-selected': isSelected,
              className: 'jb-ctx-tab-btn',
              'data-active': isSelected,
              onClick: () => handleSelectTab(tabItem.key),
            };
            const tabInner = (
              <>
                {tabItem.activeDot === true && <span className="jb-ctx-pulse-dot" aria-hidden="true" />}
                <span>{tabItem.label}</span>
                {tabItem.countText !== undefined && (
                  <span className="jb-ctx-tab-btn__count">{tabItem.countText}</span>
                )}
              </>
            );
            if (tabItem.key === 'trace') {
              return (
                <button key={tabItem.key} {...sharedTabProps} data-tour="bots-trace-drawer">
                  {tabInner}
                </button>
              );
            }
            if (tabItem.key === 'approval') {
              return (
                <button key={tabItem.key} {...sharedTabProps} data-tour="bots-approval-drawer">
                  {tabInner}
                </button>
              );
            }
            return (
              <button key={tabItem.key} {...sharedTabProps}>
                {tabInner}
              </button>
            );
          })}
        </div>

        <span className="jb-ctx-panel__head-actions">
          {!isDrawerMode && props.onToggleRightOverlayMode !== undefined && (
            <antd.Tooltip title={dockBtnTooltip}>
              <antd.Button
                size="small"
                type={dockButtonType}
                icon={<antdIcons.PushpinOutlined />}
                aria-label={dockBtnTooltip}
                onClick={props.onToggleRightOverlayMode}
              />
            </antd.Tooltip>
          )}
          <antd.Tooltip title="刷新当前工作台数据">
            <antd.Button
              size="small"
              type="text"
              loading={isRefreshingAny}
              icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新右侧工作台"
              onClick={handleRefreshAll}
            />
          </antd.Tooltip>
          {showInlineCloseBtn && (
            <antd.Tooltip title="收起右侧工作台">
              <antd.Button
                size="small"
                type="text"
                icon={<antdIcons.CloseOutlined />}
                aria-label="收起右侧栏"
                onClick={props.onClose}
              />
            </antd.Tooltip>
          )}
        </span>
      </div>

      <div className="jb-ctx-panel__body">
        {/* 页签 1：关联任务 */}
        {activeTab === 'ctlist' && (
          <section className="jb-ctx-card jb-ctx-card--tasks" aria-label="关联任务清单">
            <div className="jb-ctx-card__head">
              <span className="jb-ctx-card__title">
                <antdIcons.CheckSquareOutlined />
                <span>{props.activeBotName} · 关联任务</span>
                <span className="jb-ctx-count-pill">{String(shownTaskTotal)}</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {props.onNavigateTasks !== undefined && (
                  <button type="button" className="jb-ctx-link-btn" onClick={props.onNavigateTasks}>
                    <span>全部</span>
                    <antdIcons.RightOutlined />
                  </button>
                )}
                <a
                  href={ctlistIndexHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="jb-ctx-link-btn"
                  title="在新窗口打开任务清单"
                  onClick={(ev) => {
                    ev.preventDefault();
                    handleOpenCtlistHref(ctlistIndexHref, '积木AI 任务清单');
                  }}
                >
                  <antdIcons.ExportOutlined />
                </a>
              </span>
            </div>

            {props.activeTaskId !== undefined && props.activeTaskId.length > 0 && (
              <div className="jb-ctx-ws-root" title={`当前对话绑定任务：${props.activeTaskId}`}>
                当前绑定任务：{props.activeTaskId}
              </div>
            )}

            {shownTaskTotal === 0 && (
              <div className="jb-ctx-empty">
                {loadingCtlist && '正在加载关联任务…'}
                {!loadingCtlist && '暂无待办任务，可在下方输入框快速创建'}
              </div>
            )}

            {rankedCtlist.relatedItems.length > 0 && (
              <div className="jb-ctx-task-group">
                <div className="jb-ctx-task-group__label">
                  <span>相关任务</span>
                  <span className="jb-ctx-task-group__count">{String(rankedCtlist.relatedItems.length)}</span>
                </div>
                <div className="jb-ctx-task-list">
                  {rankedCtlist.relatedItems.map((taskEntry) => (
                    <CtlistTaskRow
                      key={taskEntry.id}
                      item={taskEntry}
                      onOpenCtlistWindow={props.onOpenCtlistWindow}
                    />
                  ))}
                </div>
              </div>
            )}

            {rankedCtlist.recentTodoItems.length > 0 && (
              <div className="jb-ctx-task-group">
                <div className="jb-ctx-task-group__label">
                  <span>最近待办</span>
                  <span className="jb-ctx-task-group__count">{String(rankedCtlist.recentTodoItems.length)}</span>
                </div>
                <div className="jb-ctx-task-list">
                  {rankedCtlist.recentTodoItems.map((taskEntry) => (
                    <CtlistTaskRow
                      key={taskEntry.id}
                      item={taskEntry}
                      onOpenCtlistWindow={props.onOpenCtlistWindow}
                    />
                  ))}
                </div>
              </div>
            )}

            <div className="jb-ctx-quick-add">
              <input
                type="text"
                className="jb-ctx-quick-add__input"
                value={quickTaskDraft}
                placeholder="+ 快速建任务（回车创建）"
                aria-label="快速新建任务"
                disabled={creatingQuickTask}
                onChange={(ev) => setQuickTaskDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                    ev.preventDefault();
                    void handleSubmitQuickTask();
                  }
                }}
              />
              <button
                type="button"
                className="jb-ctx-quick-add__btn"
                aria-label="提交新建任务"
                disabled={creatingQuickTask || quickTaskDraft.trim().length === 0}
                onClick={() => void handleSubmitQuickTask()}
              >
                <antdIcons.PlusOutlined />
              </button>
            </div>
          </section>
        )}

        {/* 页签 2：事件轨迹 */}
        {activeTab === 'trace' && props.trace !== undefined && (
          <TracePanelView activeSessionId={props.activeSessionId} trace={props.trace} />
        )}

        {/* 页签 3：人工审批 */}
        {activeTab === 'approval' && props.approval !== undefined && (
          <ApprovalPanelView approval={props.approval} />
        )}

        {/* 页签 4：状态与设置（机器人头像配置 + 工作区/模型/会话 ID/分叉 + 后台子会话 + 折叠高级元数据） */}
        {activeTab === 'context' && (
          <>
            <section className="jb-ctx-card" aria-label="机器人头像设置与当前状态">
              <div className="jb-ctx-card__head">
                <span className="jb-ctx-card__title">
                  <span className="jb-bot-avatar jb-bot-avatar--sm" aria-hidden="true">
                    {resolvedBotAvatar}
                  </span>
                  <span>{props.activeBotName} · 状态与设置</span>
                </span>
                <span className={sourceBadgeClass}>{sourceLabel}</span>
              </div>

              {props.activeBotId.length > 0 && props.onChangeBotAvatar !== undefined && (
                <div className="jb-ctx-avatar-picker" aria-label="切换当前机器人图标">
                  <span className="jb-ctx-avatar-picker__label">自定义机器人图标</span>
                  <div className="jb-ctx-avatar-grid">
                    {api.BOT_AVATAR_PRESETS.map((preset) => {
                      const isCurrent = preset.emoji === resolvedBotAvatar;
                      return (
                        <button
                          key={preset.key}
                          type="button"
                          className="jb-ctx-avatar-btn"
                          data-active={isCurrent}
                          title={preset.label}
                          aria-label={`设为 ${preset.label} (${preset.emoji})`}
                          onClick={() => props.onChangeBotAvatar?.(props.activeBotId, preset.emoji)}
                        >
                          {preset.emoji}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="jb-ctx-ws-box">
                <div className="jb-ctx-ws-box__main">
                  <span className={workspaceNameClass} title={workspaceLabel}>
                    工作区：{workspaceLabel}
                  </span>
                  {props.onNavigateWorkspace !== undefined && (
                    <button type="button" className="jb-ctx-link-btn" onClick={props.onNavigateWorkspace}>
                      <span>浏览文件</span>
                      <antdIcons.RightOutlined />
                    </button>
                  )}
                </div>

                {matchedWorkspace !== undefined && matchedWorkspace.root.trim().length > 0 && (
                  <div className="jb-ctx-ws-root" title={matchedWorkspace.root}>
                    {matchedWorkspace.root}
                  </div>
                )}

                <div className="jb-ctx-kv-list">
                  {props.activeBotModel !== undefined && props.activeBotModel.length > 0 && (
                    <div className="jb-ctx-kv-row">
                      <span className="jb-ctx-kv-row__k">当前模型</span>
                      <span className="jb-ctx-kv-row__v" title={props.activeBotModel}>
                        {props.activeBotModel}
                      </span>
                    </div>
                  )}

                  {props.activeSessionId !== undefined && (
                    <div className="jb-ctx-kv-row">
                      <span className="jb-ctx-kv-row__k">会话状态</span>
                      <span className="jb-ctx-kv-row__v">
                        {sessionKindLabel} · {String(props.activeSteps ?? 0)} 步
                      </span>
                    </div>
                  )}

                  {props.activeSessionId !== undefined && (
                    <div className="jb-ctx-kv-row">
                      <span className="jb-ctx-kv-row__k">会话 ID</span>
                      <button
                        type="button"
                        className="jb-ctx-copy-btn"
                        title={`点击复制 ${props.activeSessionId}`}
                        onClick={() => {
                          if (props.activeSessionId === undefined) return;

                          void sharedUi.copyTextSafe(props.activeSessionId).then((ok) => {
                            if (ok) {
                              void message.success(`已复制 ${props.activeSessionId}`);
                            }
                          });
                        }}
                      >
                        <span>{props.activeSessionId}</span>
                        <antdIcons.CopyOutlined />
                      </button>
                    </div>
                  )}

                  {props.activeOriginSessionId !== undefined && props.activeOriginSessionId.length > 0 && (
                    <div className="jb-ctx-kv-row">
                      <span className="jb-ctx-kv-row__k">分叉来源</span>
                      <button
                        type="button"
                        className="jb-ctx-link-btn"
                        onClick={() => void props.onOpenSubSession(props.activeOriginSessionId ?? '')}
                      >
                        <span>{props.activeOriginSessionId}</span>
                        <antdIcons.RightOutlined />
                      </button>
                    </div>
                  )}

                  {props.activeForkFromNodeId !== undefined && props.activeForkFromNodeId.length > 0 && (
                    <div className="jb-ctx-kv-row">
                      <span className="jb-ctx-kv-row__k">分叉节点</span>
                      <span className="jb-ctx-kv-row__v">{props.activeForkFromNodeId}</span>
                    </div>
                  )}
                </div>

                {props.workspaces.length > 1 && (
                  <div className="jb-ctx-ws-chips" aria-label="可用工作区列表">
                    {props.workspaces.slice(0, 8).map((wsItem) => {
                      const isCurrentWs = wsItem.name === cleanWorkspace;
                      return (
                        <span
                          key={wsItem.name}
                          className="jb-ctx-ws-chip"
                          data-active={isCurrentWs}
                          title={wsItem.root || wsItem.name}
                        >
                          {wsItem.name}
                        </span>
                      );
                    })}
                    {props.workspaces.length > 8 && (
                      <span className="jb-ctx-ws-chip">+{String(props.workspaces.length - 8)}</span>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* 后台子会话派发与追踪 */}
            <section className="jb-ctx-card" aria-label="后台子会话">
              <div className="jb-ctx-card__head">
                <span className="jb-ctx-card__title">
                  <antdIcons.BranchesOutlined />
                  <span>后台子会话</span>
                  <span className="jb-ctx-count-pill">{String(subSessions.length)}</span>
                  {hasRunningSubSessions && (
                    <span className="jb-ctx-pulse-dot" title="存在运行中子会话，每 3 秒自动刷新" />
                  )}
                </span>
                <antd.Tooltip title={spawnBtnTooltip}>
                  <button
                    type="button"
                    className="jb-ctx-mini-action"
                    disabled={props.activeSessionId === undefined || !subSessionsAvailable}
                    onClick={() => setSpawnFormOpen((prevOpen) => !prevOpen)}
                  >
                    <antdIcons.PlusOutlined />
                    <span>派发</span>
                  </button>
                </antd.Tooltip>
              </div>

              {spawnFormOpen && props.activeSessionId !== undefined && (
                <div className="jb-ctx-spawn-form">
                  <textarea
                    className="jb-ctx-spawn-form__textarea"
                    rows={2}
                    value={spawnTaskDraft}
                    placeholder="输入后台子会话任务指令（Ctrl+Enter 派发）…"
                    disabled={spawningSubSession}
                    onChange={(ev) => setSpawnTaskDraft(ev.target.value)}
                    onKeyDown={(ev) => {
                      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
                        ev.preventDefault();
                        void handleSubmitSpawn();
                      }
                    }}
                  />
                  <div className="jb-ctx-spawn-form__row">
                    <select
                      className="jb-ctx-spawn-form__select"
                      aria-label="选择目标工作区"
                      value={spawnWorkspaceDraft}
                      disabled={spawningSubSession}
                      onChange={(ev) => setSpawnWorkspaceDraft(ev.target.value)}
                    >
                      {selectableWorkspaces.length === 0 && <option value="">默认工作区</option>}
                      {selectableWorkspaces.map((wsName) => (
                        <option key={wsName} value={wsName}>
                          {wsName}
                        </option>
                      ))}
                    </select>
                    <div className="jb-ctx-spawn-form__btns">
                      <button
                        type="button"
                        className="jb-ctx-ghost-btn"
                        disabled={spawningSubSession}
                        onClick={() => setSpawnFormOpen(false)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="jb-ctx-primary-btn"
                        disabled={spawningSubSession || spawnTaskDraft.trim().length === 0}
                        onClick={() => void handleSubmitSpawn()}
                      >
                        {spawningSubSession && '派发中…'}
                        {!spawningSubSession && '派发'}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {props.activeSessionId === undefined && (
                <div className="jb-ctx-empty">发送首条消息建立会话后，可在此派发后台子会话</div>
              )}

              {props.activeSessionId !== undefined && !subSessionsAvailable && (
                <div className="jb-ctx-empty">当前后端未挂载后台子会话接口</div>
              )}

              {props.activeSessionId !== undefined && subSessionsAvailable && subSessions.length === 0 && (
                <div className="jb-ctx-empty">
                  {loadingSubSessions && '正在加载后台子会话…'}
                  {!loadingSubSessions && '暂无后台子会话，点击右上角「派发」启动异步任务'}
                </div>
              )}

              {subSessions.length > 0 && (
                <div className="jb-ctx-sub-list">
                  {subSessions.map((subEntry) => {
                    const statusMeta = SUBSESSION_STATUS_META[subEntry.status] ?? SUBSESSION_STATUS_META.running;
                    const displayTimeMs = subEntry.finishedAt ?? subEntry.createdAt;
                    const previewText = subEntry.error ?? subEntry.replyPreview;
                    let previewClass = 'jb-ctx-sub-item__preview';
                    if (subEntry.status === 'error') {
                      previewClass = 'jb-ctx-sub-item__preview jb-ctx-sub-item__preview--err';
                    }
                    return (
                      <button
                        key={subEntry.subSessionId}
                        type="button"
                        className="jb-ctx-sub-item"
                        title={`点击切换至子会话 ${subEntry.subSessionId}`}
                        onClick={() => void props.onOpenSubSession(subEntry.subSessionId)}
                      >
                        <div className="jb-ctx-sub-item__top">
                          <span className="jb-ctx-sub-item__title">{subEntry.title}</span>
                          <span className={`jb-ctx-badge ${statusMeta.badgeClass}`}>
                            {subEntry.status === 'running' && <span className="jb-ctx-badge__dot" aria-hidden="true" />}
                            <span>{statusMeta.label}</span>
                          </span>
                        </div>

                        <div className="jb-ctx-sub-item__meta">
                          <span>{subEntry.bot}</span>
                          <span>·</span>
                          <span className="jb-ctx-sub-item__ws">{subEntry.workspace}</span>
                          <span>·</span>
                          <span>{sharedUi.formatCompactTime(displayTimeMs)}</span>
                        </div>

                        {previewText !== undefined && previewText.length > 0 && (
                          <div className={previewClass}>{previewText}</div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 模型健康与冷却（可折叠，接口不可用时优雅静默不报错） */}
            <section className="jb-ctx-card" aria-label="模型健康与冷却">
              <div className="jb-ctx-card__head">
                <span className="jb-ctx-card__title">
                  <antdIcons.ThunderboltOutlined />
                  <span>模型健康与冷却</span>
                  <span className="jb-ctx-count-pill">{String(modelHealthEntries.length)}</span>
                  {activeCooldownTotal > 0 && (
                    <span className="jb-ctx-badge jb-ctx-badge--error">
                      冷却 {String(activeCooldownTotal)}
                    </span>
                  )}
                </span>
                <span className="jb-ctx-model-head-actions">
                  <button
                    type="button"
                    className="jb-ctx-mini-action"
                    disabled={loadingModelsHealth}
                    aria-label="刷新模型健康状态"
                    onClick={() => void refreshModelsHealth({ silent: false })}
                  >
                    <antdIcons.ReloadOutlined spin={loadingModelsHealth} />
                    <span>刷新</span>
                  </button>
                  <button
                    type="button"
                    className="jb-ctx-link-btn"
                    aria-expanded={modelsHealthExpanded}
                    onClick={() => setModelsHealthExpanded((prev) => !prev)}
                  >
                    <span>
                      {modelsHealthExpanded && '收起'}
                      {!modelsHealthExpanded && '展开'}
                    </span>
                    <antdIcons.DownOutlined
                      style={{
                        fontSize: 10,
                        transform: modelsHealthChevronStyle,
                        transition: 'transform 0.14s ease',
                      }}
                    />
                  </button>
                </span>
              </div>

              {!modelsHealthExpanded && activeCooldownTotal > 0 && (
                <div className="jb-ctx-model-hint">
                  当前 {String(activeCooldownTotal)} 个模型处于熔断冷却中，点击「展开」查看倒计时
                </div>
              )}

              {modelsHealthExpanded && loadingModelsHealth && modelsHealth === undefined && (
                <div className="jb-ctx-empty">正在读取模型运行态…</div>
              )}

              {modelsHealthExpanded && (!modelsHealthAvailable || modelHealthEntries.length === 0) && (
                <div className="jb-ctx-empty">暂无模型运行与冷却记录</div>
              )}

              {modelsHealthExpanded && modelsHealthAvailable && modelHealthEntries.length > 0 && (
                <div className="jb-ctx-model-list">
                  {modelHealthEntries.map((entry) => {
                    const remainSec = computeModelCooldownSec(entry, healthNowMs);
                    const isCooldown = entry.state === 'cooldown';
                    let badgeClass = 'jb-ctx-badge jb-ctx-badge--done';
                    let stateLabel = '健康';
                    if (isCooldown && remainSec > 0) {
                      badgeClass = 'jb-ctx-badge jb-ctx-badge--error';
                      stateLabel = `冷却 ${String(remainSec)}s`;
                    }
                    if (isCooldown && remainSec === 0) {
                      badgeClass = 'jb-ctx-badge jb-ctx-badge--muted';
                      stateLabel = '待恢复';
                    }
                    const usageLabel = MODEL_USAGE_SOURCE_LABEL[entry.usageSource] ?? '估算';
                    const tokenText = formatHealthTokenCount(entry.totalTokens);

                    return (
                      <div key={entry.model} className="jb-ctx-model-row">
                        <div className="jb-ctx-model-row__top">
                          <span className="jb-ctx-model-row__name" title={entry.model}>
                            {entry.model}
                          </span>
                          <span className={badgeClass}>{stateLabel}</span>
                        </div>
                        <div className="jb-ctx-model-row__meta">
                          <span>
                            调用 {String(entry.totalCalls)}（成功 {String(entry.successCount)} / 失败{' '}
                            {String(entry.failureCount)}）
                          </span>
                          <span>
                            Token {tokenText} · {usageLabel}
                          </span>
                        </div>
                        {entry.lastError.trim().length > 0 && (
                          <div className="jb-ctx-prog-card__err" title={entry.lastError}>
                            {entry.lastError}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 高级会话元数据（默认折叠保持清爽） */}
            <section className="jb-ctx-card" aria-label="高级会话元数据">
              <div className="jb-ctx-card__head">
                <span className="jb-ctx-card__title">
                  <antdIcons.CodeOutlined />
                  <span>高级元数据</span>
                  <span className="jb-ctx-count-pill">{String(metaJsonKeys.length)}</span>
                </span>
                {metaJsonKeys.length > 0 && (
                  <button
                    type="button"
                    className="jb-ctx-link-btn"
                    aria-expanded={metaExpanded}
                    onClick={() => setMetaExpanded((prev) => !prev)}
                  >
                    <span>
                      {metaExpanded && '收起'}
                      {!metaExpanded && '展开'}
                    </span>
                    <antdIcons.DownOutlined
                      style={{
                        fontSize: 10,
                        transform: chevronRotateStyle,
                        transition: 'transform 0.14s ease',
                      }}
                    />
                  </button>
                )}
              </div>
              {metaJsonKeys.length === 0 && <div className="jb-ctx-empty">当前会话暂无额外扩展元数据</div>}
              {metaJsonKeys.length > 0 && metaExpanded && (
                <pre className="jb-ctx-meta-pre">{JSON.stringify(props.activeSessionMeta, null, 2)}</pre>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );

  if (isDrawerMode) {
    let drawerSize: number | string = 340;
    if (props.isCompactViewport) {
      drawerSize = '100%';
    }
    return (
      <antd.Drawer
        open={props.open}
        placement="right"
        size={drawerSize}
        title={null}
        closable={false}
        onClose={props.onClose}
        styles={{
          body: { padding: 0, height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' },
        }}
      >
        {panelInner}
      </antd.Drawer>
    );
  }

  let asideClass = 'jb-ctx-panel';
  if (props.rightOverlayMode === 'overlay') {
    asideClass = 'jb-ctx-panel jb-ctx-panel--overlay';
  }

  return (
    <aside className={asideClass} aria-label="主聊天页右侧工作台面板">
      {panelInner}
    </aside>
  );
}
