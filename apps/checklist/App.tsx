/**
 * 积木清单（v0.8.011 极简两栏 + 固有排序子任务树 + 顶部多类型块工具栏 + React Flow 画布/导图 + 块内双链跳转）：
 * - 左栏：总数标题 + 一键折叠/展开全部 + 账号浮层 + 📖 引导 + 深/浅色切换 + 回车快速新建 + 稳定升序子任务树；
 * - 中间：可拖拽调宽分隔线（200~640px，双击复位，自动记忆）；
 * - 右栏头部：返回上一节点 + 上级面包屑与移为顶级 + 大号无边框标题（3s 自动存）+ `+ 子任务` / 保存态 / 删除 + 单行横向标签栏；
 * - 顶部块工具栏：`+ 文本块` / `+ 画布块` / `+ 导图块` + 块计数 + `↑ 顶部` / `↓ 底部`；
 * - 右栏主体：`react-virtuoso` 无限虚拟渲染块流 + 前 3 块默认全展开 + 可扩展多类型块引擎（GFM/Tiptap + `@xyflow/react` 画布/导图 + 自定义 JSON 兜底）+ 块内 `[[双链]]` 跳转；
 * - 自动接通 `../api/auth/me` 获取真实身份签名，401 切回居中极简登录框，15s `../api/health` 升版静默刷新。
 */
import * as React from 'react';
import * as reactDom from 'react-dom';
import * as reactDomClient from 'react-dom/client';
import * as reactMarkdown from 'react-markdown';
import * as virtuoso from 'react-virtuoso';
import * as remarkGfm from 'remark-gfm';
import * as blockRegistryMod from './BlockRegistry.tsx';
import * as checklistGuideMod from './ChecklistGuide.tsx';
import * as checklistImageMod from './ChecklistImage.tsx';
import * as navRailMod from './ChecklistNavRail.tsx';
import * as topicModelMod from './ChecklistTopicModel.ts';
import * as decisionCenterMod from './DecisionCenter.tsx';
import * as blockEditorMod from './TiptapBlockEditor.tsx';
import * as topicBlocksMod from './TopicBlocksView.tsx';
import * as workerTokensMod from './WorkerTokensModal.tsx';

/** 块作者角色类型别名。 */
type ChecklistBlockAuthorRole = blockRegistryMod.ChecklistBlockAuthorRole;

/** AI 署名块审核状态类型别名（#915）。 */
type ChecklistBlockReviewStatus = blockRegistryMod.ChecklistBlockReviewStatus;

/** AI 署名块审核标注记录别名（#915）。 */
type ChecklistBlockReview = blockRegistryMod.ChecklistBlockReview;

/** 单块（Cell）结构别名（含多类型 type、结构化 data 与可选 AI 审核标注 review）。 */
type ChecklistBlock = blockRegistryMod.ChecklistBlock;

/** 多 AI 占坑租约锁结构别名。 */
type ChecklistItemClaim = navRailMod.ChecklistItemClaim;

/** 多 AI 竞标单条申标方案记录。 */
interface ChecklistAuctionBid {
  readonly agent: string;               /** 申标 AI 代理名称 */
  readonly model?: string;              /** 可选使用模型标识（如 gpt-5.3-codex / grok-4） */
  readonly skills?: readonly string[];  /** 可选擅长技能标签列表 */
  readonly tools?: readonly string[];   /** 可选拟使用工具列表（如 bash / web） */
  readonly plan?: string;               /** 可选简短执行计划 */
  readonly submittedAt?: number;        /** 可选申标毫秒时间戳 */
}

/** 公平票选单条投票记录。 */
interface ChecklistAuctionVote {
  readonly voter: string;         /** 投票方 AI 代理名称 */
  readonly targetAgent?: string;  /** 所投目标 AI 代理名称（后端标准字段） */
  readonly target?: string;       /** 兼容别名：所投目标 AI 代理名称 */
  readonly reason?: string;       /** 可选投票理由说明 */
  readonly votedAt?: number;      /** 可选投票毫秒时间戳 */
}

/** 清单任务 5 秒抢标窗口与公平票选协议状态（与 v0.8.017 后端契约对齐）。 */
interface ChecklistAuctionState {
  readonly status: 'bidding' | 'voting' | 'decided';    /** 当前竞标阶段（抢标中 / 公平票选中 / 已胜出结算） */
  readonly openedAt?: number;                           /** 可选首标开启毫秒时间戳 */
  readonly bidWindowMs?: number;                        /** 可选抢标窗口时长（默认 5000ms） */
  readonly bidEndsAt: number;                           /** 5 秒抢标窗口截止毫秒时间戳 */
  readonly voteWindowMs?: number;                       /** 可选投票窗口时长 */
  readonly voteEndsAt?: number;                         /** 可选投票窗口截止毫秒时间戳 */
  readonly bids: readonly ChecklistAuctionBid[];        /** 全部参与竞标的 AI 方案列表 */
  readonly votes: readonly ChecklistAuctionVote[];      /** 投票明细列表 */
  readonly winner?: string;                             /** 最终胜出 AI 代理名称 */
  readonly decidedAt?: number;                          /** 可选结算毫秒时间戳 */
  readonly decisionSummary?: string;                    /** 最终结算说明摘要 */
}

/** 单条清单记录结构（含 sortOrder 固有排序、parentId 层级关系、claim 占坑锁、auction 竞标态、decision 拍板态、blocks 块流与懒加载摘要标记）。 */
interface ChecklistItem {
  readonly id: string;                                          /** 清单项主键 ID */
  readonly sortOrder?: number;                                  /** 可选固有排序号（升序） */
  readonly parentId?: string | null;                            /** 可选父任务主键 ID（顶级为 null/undefined） */
  readonly title: string;                                       /** 清单标题 */
  readonly content: string;                                     /** 兼容正文摘要 */
  readonly tags: string[];                                      /** 标签列表（不含前导 #） */
  readonly done: boolean;                                       /** 是否已完成 */
  readonly blocks: ChecklistBlock[];                            /** Jupyter 块式共写内容列表 */
  readonly blockCount?: number;                                 /** 摘要模式下服务端返回的实际块总数 */
  readonly hasBlocks?: boolean;                                 /** 摘要模式下服务端返回的含块标记 */
  readonly summaryPreview?: string;                             /** 摘要模式下服务端返回的简短截断预览文本 */
  readonly searchMatched?: boolean;                             /** 服务端全文搜索模式下直接命中标记 */
  readonly matchedSnippet?: string;                             /** 服务端全文搜索模式下命中上下文摘要片段 */
  readonly _summaryOnly?: boolean;                              /** 前端内部标记：该条目当前仅含摘要，尚未拉取完整 blocks */
  readonly claim?: ChecklistItemClaim;                          /** 可选多 AI 占坑租约锁状态 */
  readonly auction?: ChecklistAuctionState;                     /** 可选 5 秒抢标与公平票选状态 */
  readonly decision?: decisionCenterMod.ChecklistItemDecision;  /** 可选统一决策拍板中心载荷 */
  readonly createdAt: number;                                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                                   /** 最近更新毫秒时间戳 */
}

/** 接口返回的单条清单原始载荷（同时兼容 `?summary=1` 摘要条目与完整明细条目）。 */
interface RawChecklistApiItem {
  readonly id: string;                                          /** 清单项主键 ID */
  readonly sortOrder?: number;                                  /** 可选固有排序号 */
  readonly parentId?: string | null;                            /** 可选父任务 ID */
  readonly title: string;                                       /** 清单标题 */
  readonly content?: string;                                    /** 完整模式下的正文摘要（摘要模式省略） */
  readonly tags: string[];                                      /** 标签列表 */
  readonly done: boolean;                                       /** 是否已完成 */
  readonly blocks?: ChecklistBlock[];                           /** 完整模式下的块列表（摘要模式省略） */
  readonly blockCount?: number;                                 /** 摘要模式下的块总数 */
  readonly hasBlocks?: boolean;                                 /** 摘要模式下的含块标记 */
  readonly summaryPreview?: string;                             /** 摘要模式下的截断预览文本 */
  readonly searchMatched?: boolean;                             /** 服务端全文搜索直接命中标记 */
  readonly matchedSnippet?: string;                             /** 服务端全文搜索命中上下文片段 */
  readonly claim?: ChecklistItemClaim;                          /** 可选占坑锁状态 */
  readonly auction?: ChecklistAuctionState;                     /** 可选竞标状态 */
  readonly decision?: decisionCenterMod.ChecklistItemDecision;  /** 可选决策载荷 */
  readonly createdAt: number;                                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                                   /** 最近更新毫秒时间戳 */
}

/** 当前登录账号公开身份信息。 */
interface AuthUserInfo {
  readonly id: string;            /** 用户主键 ID（或合成 ID local:/token:） */
  readonly username: string;      /** 登录用户名 */
  readonly displayName: string;   /** 展示名称 */
  readonly role: string;          /** 账号角色 */
}

/** 左侧树形清单展平后的单行渲染节点。 */
interface VisibleTreeNode {
  readonly item: ChecklistItem;      /** 对应清单记录 */
  readonly depth: number;            /** 节点深度（顶级为 0） */
  readonly hasChildren: boolean;     /** 是否拥有子任务 */
  readonly isCollapsed: boolean;     /** 当前是否处于折叠状态 */
  readonly doneChildCount: number;   /** 已完成子孙任务数 */
  readonly totalChildCount: number;  /** 子孙任务总数 */
  readonly isDirectMatch: boolean;   /** 筛选模式下是否直接命中筛选条件 */
  readonly isFilterContext: boolean; /** 筛选模式下是否仅作为祖先上下文展示 */
}

/** 通用二次确认弹窗配置。 */
interface ConfirmDialogState {
  readonly title: string;                    /** 弹窗标题 */
  readonly message: string;                  /** 确认说明正文 */
  readonly confirmLabel: string;             /** 确认按钮文案 */
  readonly danger?: boolean;                 /** 是否为高危红色确认态 */
  readonly onConfirm: () => Promise<void>;   /** 确认后执行的异步操作 */
}

/** 左侧任务树拖拽落点方位。 */
type TreeDropPosition = 'before' | 'inside' | 'after';

/** 左侧任务树当前悬停拖拽落点指示。 */
interface TreeDropIndicator {
  readonly targetId: string;            /** 悬停目标任务 ID */
  readonly position: TreeDropPosition;  /** 落点方位（上 25% 前 / 中 50% 子级 / 下 25% 后） */
}

/** 拖拽落盘单条排序/层级更新指令。 */
interface TreeOrderPatchEntry {
  readonly id: string;                 /** 待持久化任务 ID */
  readonly parentId?: string | null;   /** 新父节点 ID（仅主拖动项传入） */
  readonly sortOrder: number;          /** 新固有排序权重 */
}

/** 拖拽落点规划结果（含单次原子更新或兄弟重排兜底计划）。 */
interface TreeDropPlan {
  readonly nextParentId: string | null;                   /** 拖动项落位后的目标父节点 ID */
  readonly nextSortOrder: number;                         /** 拖动项落位后的目标排序权重 */
  readonly patchEntries: readonly TreeOrderPatchEntry[];  /** 需要持久化到服务端的更新指令 */
}

/** 主题模式枚举（与主控制台 4 套内置主题严格对齐）。 */
type ThemeMode = 'dark' | 'claude-warm' | 'eyecare-green' | 'pure-white';

/** 移动端当前显示视图。 */
type MobileView = 'list' | 'detail';

/** 顶层应用模式（工作清单主界面 / 待拍板极简决策卡片中心）。 */
type ChecklistPageMode = 'checklist' | 'decisions';

/** 共享主系统 Bearer 令牌存储键名（直接复用当前登录态）。 */
const WEB_TOKEN_STORAGE_KEY = 'jimubots.web.token';

/** 主控制台主题持久化主键名（与 web/Theme.ts 对齐）。 */
const MAIN_THEME_STORAGE_KEY = 'jb.theme';

/** 主控制台向后兼容旧版主题键名（与 web/Theme.ts 对齐）。 */
const LEGACY_MAIN_THEME_STORAGE_KEY = 'jimubots.web.theme';

/** 清单独立主题持久化键名（兜底兼容）。 */
const THEME_STORAGE_KEY = 'jimubots.checklist.theme';

/** 同源跨窗/嵌页主题实时同步频道名称（与 web/Theme.ts 对齐）。 */
const THEME_BROADCAST_CHANNEL = 'jb-theme';

/** 当前页面广播发送者标识（用于防回环）。 */
const CHECKLIST_THEME_SENDER_ID = `chk_theme_${Math.random().toString(36).slice(2, 10)}`;

/** 桌面端左栏拖拽宽度持久化键名。 */
const SIDEBAR_WIDTH_STORAGE_KEY = 'jimubots.checklist.sidebarWidth';

/** 本机显示名兜底覆盖存储键名（当合成身份或无改名权限时生效）。 */
const LOCAL_DISPLAY_NAME_KEY = 'jimubots.checklist.displayNameOverride';

/** 当前选中任务 ID 持久化键名（#903 刷新自动恢复）。 */
const SELECTED_ITEM_STORAGE_KEY = 'jimubots.checklist.selectedId';

/** 左栏折叠节点 ID 列表持久化键名（#903 刷新自动恢复）。 */
const COLLAPSED_IDS_STORAGE_KEY = 'jimubots.checklist.collapsedIds';

/** 顶层入口布局模式持久化键名（主题块总览 / 树形清单）。 */
const LAYOUT_MODE_STORAGE_KEY = 'jimubots.checklist.layoutMode';

/** 主题块总览分组方式持久化键名（按主题树 / 按标签）。 */
const TOPIC_GROUPING_STORAGE_KEY = 'jimubots.checklist.topicGrouping';

/** 左栏默认宽度、最小宽度、最大宽度与右栏最小保底宽度（像素）。 */
const DEFAULT_SIDEBAR_WIDTH = 320;
const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 640;
const MIN_DETAIL_WIDTH = 360;

/** 相对清单条目接口路径（自动兼容 `/checklist/` 与 `/v8/checklist/` 反代子路径）。 */
const ITEMS_API_URL = '../api/checklist/items';

/** 首屏与静默热同步使用的轻量摘要接口路径（剔除大体积 blocks，点击详情按需懒加载）。 */
const ITEMS_SUMMARY_API_URL = `${ITEMS_API_URL}?summary=1`;

/** 服务端全文检索防抖延迟毫秒数（即时本地筛选 + 220ms 后静默补全深层块命中）。 */
const SERVER_SEARCH_DEBOUNCE_MS = 220;

/** 服务端全文检索查询词 `q` 最大长度上限（与服务端 200 字符上限保持一致）。 */
const MAX_SERVER_SEARCH_QUERY_CHARS = 200;

/** 服务端全文检索静默补全结果快照。 */
interface ServerChecklistSearchState {
  readonly query: string;                         /** 对应的去空白原始查询词 */
  readonly matchedIds: ReadonlySet<string>;       /** 服务端直接命中的清单项 ID 集合 */
  readonly items: readonly ChecklistItem[];       /** 服务端返回的摘要条目与祖先链列表 */
}

/** 相对统一决策拍板中心接口路径。 */
const DECISIONS_API_URL = '../api/decisions';

/** 相对知识库文档列表查询接口路径（供 CTList 知识引用选择器拉取候选文档）。 */
const KNOWLEDGE_DOCS_API_URL = '../api/knowledge/docs?limit=100';

/** 相对知识库三栏显式反向链接接口路径（供 `kb_ref` 块增删时 best-effort 双向同步）。 */
const KNOWLEDGE_LINKS_API_URL = '../api/knowledge/links';

/** 知识库文档选择器候选文档轻量摘要记录。 */
interface KnowledgeDocPickerItem {
  readonly id: string;                  /** 知识库文档 ID */
  readonly title: string;               /** 知识库文档标题 */
  readonly docType: string;             /** 文档类型（markdown / canvas / tutorial） */
  readonly tags: readonly string[];     /** 归一化标签列表 */
  readonly updatedAt: number;           /** 最近更新毫秒时间戳 */
  readonly snippet: string;             /** 可选文档摘要片段 */
}

/** 相对已注册外部协作节点查询接口路径（GET ../api/relay/workers）。 */
const RELAY_WORKERS_API_URL = '../api/relay/workers';

/** 动态拉取的外部协作节点摘要记录（来自 GET ../api/relay/workers）。 */
interface RelayWorkerRecord {
  readonly workerId: string;                          /** 外部协作节点唯一 ID */
  readonly displayName: string;                       /** 节点显示名称 */
  readonly status: 'online' | 'stale' | 'offline';    /** 租约在线状态 */
  readonly capabilities: readonly string[];           /** 节点申报的能力标签列表 */
}

/** 相对登录接口路径。 */
const LOGIN_API_URL = '../api/auth/login';

/** 相对登出接口路径。 */
const LOGOUT_API_URL = '../api/auth/logout';

/** 相对当前账号查询接口路径。 */
const AUTH_ME_API_URL = '../api/auth/me';

/** 相对用户资料更新接口前缀。 */
const USERS_API_URL = '../api/users';

/** 相对健康探针接口路径。 */
const HEALTH_API_URL = '../api/health';

/** 相对清单修订号轻量元信息接口路径（用于 10 秒无感热同步）。 */
const META_API_URL = '../api/checklist/meta';

/** 标题停手自动保存防抖时长（毫秒）。 */
const TITLE_AUTOSAVE_DELAY_MS = 3_000;

/** 后台版本探活轮询间隔（毫秒）。 */
const HEALTH_POLL_INTERVAL_MS = 15_000;

/** 后台数据修订号无感热同步轮询间隔（毫秒）。 */
const DATA_SYNC_INTERVAL_MS = 10_000;

/** 块流滚动超过此阈值（px）时展示动态吸顶活动块标题栏。 */
const STICKY_HEADER_SCROLL_THRESHOLD_PX = 28;

/** 块阅读态超过此高度（px）自动优雅折叠并展示展开/收起按钮。 */
const BLOCK_COLLAPSE_THRESHOLD_PX = 360;

/** 默认缺省人名（仅当 auth/me 无显示名且无用户名时兜底）。 */
const FALLBACK_AUTHOR_NAME = '管理员';

/** 轻量 HTTP 请求异常。 */
class ChecklistHttpError extends Error {
  readonly statusCode: number;    /** HTTP 状态码 */

  /**
   * 构造清单 HTTP 异常。
   * @param message 错误说明。
   * @param statusCode HTTP 状态码。
   */
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'ChecklistHttpError';
    this.statusCode = statusCode;
  }
}

/**
 * 将中间任务树左栏宽度限制在安全范围内，确保右侧正文区保留足够编辑宽度。
 * @param rawWidth 原始像素宽度。
 * @param reserveNavRail 是否预留最左侧 220px 虚拟目录筛选栏宽度。
 * @returns 限制后的整数像素宽度。
 */
function clampSidebarWidth(rawWidth: number, reserveNavRail = false): number {
  if (!Number.isFinite(rawWidth)) return DEFAULT_SIDEBAR_WIDTH;

  let navRailOffset = 0;
  if (reserveNavRail) {
    navRailOffset = navRailMod.NAV_RAIL_WIDTH_PX;
  }
  let upperBound = MAX_SIDEBAR_WIDTH;
  if (
    typeof window !== 'undefined'
    && window.innerWidth > MIN_SIDEBAR_WIDTH + MIN_DETAIL_WIDTH + navRailOffset
  ) {
    upperBound = Math.min(MAX_SIDEBAR_WIDTH, window.innerWidth - MIN_DETAIL_WIDTH - navRailOffset);
  }
  const bounded = Math.max(MIN_SIDEBAR_WIDTH, Math.min(upperBound, Math.round(rawWidth)));
  return bounded;
}

/**
 * 从 localStorage 读取上次拖好的左栏宽度。
 * @returns 合法像素宽度。
 */
function readStoredSidebarWidth(): number {
  try {
    const rawText = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (rawText === null) return DEFAULT_SIDEBAR_WIDTH;

    const parsed = Number(rawText);
    return clampSidebarWidth(parsed);
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

/**
 * 将左栏宽度持久化到 localStorage。
 * @param widthPx 合法像素宽度。
 */
function writeStoredSidebarWidth(widthPx: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(widthPx)));
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 读取地址栏查询参数 `?item=` 指定的任务 ID。
 * @returns 清理后的任务 ID 或 null。
 */
function readUrlSelectedItemId(): string | null {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const rawItemId = searchParams.get('item');
    if (rawItemId === null) return null;

    const trimmedId = rawItemId.trim();
    if (trimmedId.length === 0) return null;

    return trimmedId;
  } catch {
    return null;
  }
}

/**
 * 用 replaceState 将当前选中任务 ID 同步到地址栏 `?item=<id>`（不触发刷新、不污染浏览器后退栈）。
 * @param itemId 目标任务 ID（无选中时为 null）。
 */
function syncUrlSelectedItemId(itemId: string | null): void {
  try {
    const nextUrl = new URL(window.location.href);
    if (itemId !== null && itemId.trim().length > 0) {
      nextUrl.searchParams.set('item', itemId.trim());
    }
    if (itemId === null || itemId.trim().length === 0) {
      nextUrl.searchParams.delete('item');
    }
    const nextRelativeUrl = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
    const currentRelativeUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextRelativeUrl !== currentRelativeUrl) {
      window.history.replaceState(null, '', nextRelativeUrl);
    }
  } catch {
    //G 忽略受限历史环境异常。
  }
}

/**
 * 读取初始清单布局模式（`topics` 主题块总览 / `tree` 树形清单）：
 * - 优先响应 URL `?view=tree` / `?view=topics`；
 * - 若 URL 携带直达任务参数 `?item=`，直接进入 `tree` 保持 100% 深度链接兼容；
 * - 其次恢复 `localStorage` 记忆偏好，首次默认进入「主题块总览」。
 * @returns 初始布局模式。
 */
function readInitialLayoutMode(): topicModelMod.ChecklistLayoutMode {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const rawView = (searchParams.get('view') ?? '').trim().toLowerCase();
    if (rawView === 'tree') return 'tree';
    if (rawView === 'topics') return 'topics';

    const rawItemId = (searchParams.get('item') ?? '').trim();
    if (rawItemId.length > 0) return 'tree';

    const storedMode = window.localStorage.getItem(LAYOUT_MODE_STORAGE_KEY);
    if (storedMode === 'tree' || storedMode === 'topics') return storedMode;
  } catch {
    return 'topics';
  }
  return 'topics';
}

/** 主题块总览未激活时的共享空列表常量（C9 避免无效重算与引用抖动）。 */
const EMPTY_TOPIC_BLOCKS: readonly topicModelMod.TopicBlockSummary[] = [];

/** 主题块总览未激活时的共享空统计常量。 */
const EMPTY_TOPIC_OVERVIEW_STATS: topicModelMod.TopicOverviewStats = {
  topicCount: 0,
  totalItems: 0,
  todoCount: 0,
  activeClaimCount: 0,
  pendingDecisionCount: 0,
  doneCount: 0,
};

/**
 * 将用户主动切换的布局模式持久化至 localStorage。
 * @param mode 目标布局模式。
 */
function writeStoredLayoutMode(mode: topicModelMod.ChecklistLayoutMode): void {
  try {
    window.localStorage.setItem(LAYOUT_MODE_STORAGE_KEY, mode);
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 读取主题块总览的分组方式偏好（默认 `'root_and_custom'`）。
 * @returns 合法分组模式。
 */
function readStoredTopicGroupingMode(): topicModelMod.TopicGroupingMode {
  try {
    const storedGrouping = window.localStorage.getItem(TOPIC_GROUPING_STORAGE_KEY);
    if (storedGrouping === 'by_tag' || storedGrouping === 'root_and_custom') {
      return storedGrouping;
    }
  } catch {
    return 'root_and_custom';
  }
  return 'root_and_custom';
}

/**
 * 将主题块总览的分组方式偏好写入 localStorage。
 * @param groupingMode 目标分组模式。
 */
function writeStoredTopicGroupingMode(groupingMode: topicModelMod.TopicGroupingMode): void {
  try {
    window.localStorage.setItem(TOPIC_GROUPING_STORAGE_KEY, groupingMode);
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 读取地址栏查询参数 `?view=` 以决定初始界面模式（`decisions` 进入待拍板卡片中心）。
 * @returns 顶层界面模式。
 */
function readUrlPageMode(): ChecklistPageMode {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const rawView = (searchParams.get('view') ?? '').trim().toLowerCase();
    if (rawView === 'decisions') return 'decisions';
  } catch {
    return 'checklist';
  }
  return 'checklist';
}

/**
 * 读取地址栏查询参数 `?id=` 指定的待拍板重点卡片 ID。
 * @returns 卡片 ID 或 null。
 */
function readUrlDecisionCardId(): string | null {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const rawId = (searchParams.get('id') ?? '').trim();
    if (rawId.length > 0) return rawId;
  } catch {
    return null;
  }
  return null;
}

/**
 * 使用 replaceState 同步当前顶层界面模式至地址栏 `?view=decisions`（返回清单时清理 `view` 与 `id`）。
 * @param mode 目标顶层界面模式。
 */
function syncUrlPageMode(mode: ChecklistPageMode): void {
  try {
    const nextUrl = new URL(window.location.href);
    if (mode === 'decisions') {
      nextUrl.searchParams.set('view', 'decisions');
    }
    if (mode === 'checklist') {
      nextUrl.searchParams.delete('view');
      nextUrl.searchParams.delete('id');
    }
    const nextRelativeUrl = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
    const currentRelativeUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextRelativeUrl !== currentRelativeUrl) {
      window.history.replaceState(null, '', nextRelativeUrl);
    }
  } catch {
    //G 忽略受限历史环境异常。
  }
}

/**
 * 从 localStorage 读取上次选中的任务 ID。
 * @returns 已保存的任务 ID 或 null。
 */
function readStoredSelectedId(): string | null {
  try {
    const rawId = window.localStorage.getItem(SELECTED_ITEM_STORAGE_KEY);
    if (rawId === null) return null;

    const trimmedId = rawId.trim();
    if (trimmedId.length === 0) return null;

    return trimmedId;
  } catch {
    return null;
  }
}

/**
 * 将当前选中任务 ID 持久化到 localStorage。
 * @param itemId 当前选中任务 ID（为空则清除）。
 */
function writeStoredSelectedId(itemId: string | null): void {
  try {
    if (itemId === null || itemId.trim().length === 0) {
      window.localStorage.removeItem(SELECTED_ITEM_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(SELECTED_ITEM_STORAGE_KEY, itemId.trim());
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 从 localStorage 读取左栏折叠节点 ID 集合。
 * @returns 已保存的折叠节点 ID 集合。
 */
function readStoredCollapsedIds(): ReadonlySet<string> {
  try {
    const rawJson = window.localStorage.getItem(COLLAPSED_IDS_STORAGE_KEY);
    if (rawJson === null) return new Set();

    const parsedValue: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsedValue)) return new Set();

    const validIds: string[] = [];
    for (const candidate of parsedValue) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        validIds.push(candidate.trim());
      }
    }
    return new Set(validIds);
  } catch {
    return new Set();
  }
}

/**
 * 将左栏折叠节点 ID 集合持久化到 localStorage。
 * @param collapsedIds 当前折叠节点 ID 集合。
 */
function writeStoredCollapsedIds(collapsedIds: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_IDS_STORAGE_KEY, JSON.stringify(Array.from(collapsedIds)));
  } catch {
    //G 忽略隐私模式或禁用存储异常。
  }
}

/**
 * 判断未知值是否为普通对象记录（供多视角结构化载荷安全提取）。
 * @param candidate 待检测值。
 * @returns 是否为非空非数组对象。
 */
function isPlainDataRecord(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
}

/**
 * 构造结构化视角更新 PATCH 载荷：始终写入 `views[activeView]`，当且仅当该视角为默认引擎时同步写入 `data`（以及可选块级 `title`/`content`）。
 * @param activeView 当前激活视角类型名。
 * @param defaultViewType 该块默认优先展示引擎类型名。
 * @param nextData 当前视角最新结构化载荷。
 * @param extraFields 可选默认视角透传字段（`title` 与 `content`）。
 * @returns 符合后端契约的多视角增量更新载荷。
 */
function buildStructuredViewPatch(
  activeView: string,
  defaultViewType: string,
  nextData: Record<string, unknown>,
  extraFields?: {
    readonly title?: string;      /** 可选块标题 */
    readonly content?: string;    /** 可选块正文或摘录 */
  },
): blockRegistryMod.BlockPatchPayload {
  const viewsPatch: Record<string, unknown> = {};
  viewsPatch[activeView] = nextData;
  if (activeView === defaultViewType) {
    return {
      views: viewsPatch,
      data: nextData,
      ...(extraFields?.title !== undefined && { title: extraFields.title }),
      ...(extraFields?.content !== undefined && { content: extraFields.content }),
    };
  }
  return { views: viewsPatch };
}

/**
 * 读取本地存储的共享 Bearer 令牌。
 * @returns 令牌字符串（无则返回空串）。
 */
function readStoredToken(): string {
  try {
    const rawToken = window.localStorage.getItem(WEB_TOKEN_STORAGE_KEY);
    if (rawToken !== null) return rawToken.trim();
  } catch {
    return '';
  }
  return '';
}

/**
 * 写入共享 Bearer 令牌至 localStorage。
 * @param rawToken 登录返回的会话令牌。
 */
function saveStoredToken(rawToken: string): void {
  const cleanedToken = rawToken.trim();
  try {
    if (cleanedToken.length === 0) {
      window.localStorage.removeItem(WEB_TOKEN_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(WEB_TOKEN_STORAGE_KEY, cleanedToken);
  } catch {
    return;
  }
}

/**
 * 读取本机覆盖显示名（仅在合成身份或无服务端改名权限时使用）。
 * @returns 本机显示名覆盖文本（无则返回空串）。
 */
function readLocalDisplayNameOverride(): string {
  try {
    const rawName = window.localStorage.getItem(LOCAL_DISPLAY_NAME_KEY);
    if (rawName !== null) return rawName.trim();
  } catch {
    return '';
  }
  return '';
}

/**
 * 保存或清除本机覆盖显示名。
 * @param displayName 目标显示名（空串表示清除）。
 */
function writeLocalDisplayNameOverride(displayName: string): void {
  const trimmed = displayName.trim();
  try {
    if (trimmed.length === 0) {
      window.localStorage.removeItem(LOCAL_DISPLAY_NAME_KEY);
      return;
    }
    window.localStorage.setItem(LOCAL_DISPLAY_NAME_KEY, trimmed);
  } catch {
    return;
  }
}

/** 4 套内置主题展示与跨窗同步元信息查表。 */
interface ChecklistThemeMeta {
  readonly label: string;                   /** 主题中文名 */
  readonly scheme: 'dark' | 'light';        /** 底层亮暗色方案 */
  readonly metaColor: string;               /** 浏览器 theme-color 色值 */
  readonly icon: string;                    /** 顶栏循环切换按钮图标 */
  readonly desiredBackdrop: 'mica' | 'none';/** 桌面壳材质偏好 */
  readonly next: ThemeMode;                 /** 下一轮点击切换的目标主题 */
}

const THEME_META_MAP: Readonly<Record<ThemeMode, ChecklistThemeMeta>> = {
  dark: {
    label: '暗黑科技风',
    scheme: 'dark',
    metaColor: '#0f1117',
    icon: '☾',
    desiredBackdrop: 'mica',
    next: 'claude-warm',
  },
  'claude-warm': {
    label: '暖纸阅读',
    scheme: 'light',
    metaColor: '#FAF9F5',
    icon: '📜',
    desiredBackdrop: 'none',
    next: 'eyecare-green',
  },
  'eyecare-green': {
    label: '青瓷护眼',
    scheme: 'light',
    metaColor: '#F2F7F3',
    icon: '🌿',
    desiredBackdrop: 'none',
    next: 'pure-white',
  },
  'pure-white': {
    label: '极简纯白',
    scheme: 'light',
    metaColor: '#ffffff',
    icon: '☀',
    desiredBackdrop: 'mica',
    next: 'dark',
  },
};

/**
 * 规整主题标识：兼容 `'light'` 自动映射为 `'pure-white'`，缺失或非法则回退 `'dark'`。
 * @param rawTheme 原始主题字符串。
 * @returns 规整后的四主题枚举值。
 */
function normalizeChecklistTheme(rawTheme: string | null | undefined): ThemeMode {
  if (typeof rawTheme !== 'string') return 'dark';

  const clean = rawTheme.trim();
  if (clean === 'light' || clean === 'pure-white') return 'pure-white';
  if (clean === 'claude-warm' || clean === 'eyecare-green' || clean === 'dark') return clean;

  return 'dark';
}

/**
 * 将四主题枚举规整为多类型可视化块（如 React Flow 画布）所需的亮暗枚举。
 * @param themeMode 当前清单主题。
 * @returns `'dark'` 或 `'light'`。
 */
function toBlockThemeMode(themeMode: ThemeMode): blockRegistryMod.BlockThemeMode {
  if (themeMode === 'dark') return 'dark';

  return 'light';
}

/**
 * 读取与主台同步的本地主题偏好（优先读取 `jb.theme` 与 `jimubots.web.theme`，最后回退清单独立键，默认 `'dark'`）。
 * @returns 当前主题模式。
 */
function readStoredTheme(): ThemeMode {
  try {
    const primaryTheme = window.localStorage.getItem(MAIN_THEME_STORAGE_KEY);
    if (primaryTheme !== null && primaryTheme.trim().length > 0) {
      return normalizeChecklistTheme(primaryTheme);
    }
    const legacyWebTheme = window.localStorage.getItem(LEGACY_MAIN_THEME_STORAGE_KEY);
    if (legacyWebTheme !== null && legacyWebTheme.trim().length > 0) {
      return normalizeChecklistTheme(legacyWebTheme);
    }
    const savedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme !== null && savedTheme.trim().length > 0) {
      return normalizeChecklistTheme(savedTheme);
    }
  } catch {
    return 'dark';
  }
  return 'dark';
}

/**
 * 将用户主动切换的主题写回主台共享键与清单兼容键。
 * @param themeMode 目标主题模式。
 */
function persistStoredTheme(themeMode: ThemeMode): void {
  try {
    window.localStorage.setItem(MAIN_THEME_STORAGE_KEY, themeMode);
    let legacyValue: string = themeMode;
    if (themeMode === 'pure-white') {
      legacyValue = 'light';
    }
    window.localStorage.setItem(LEGACY_MAIN_THEME_STORAGE_KEY, legacyValue);
    window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
  } catch {
    return;
  }
}

/**
 * 通过 `BroadcastChannel('jb-theme')` 向主台与同源窗口同步清单内主动切换的主题。
 * @param themeMode 目标主题模式。
 */
function broadcastChecklistTheme(themeMode: ThemeMode): void {
  if (typeof BroadcastChannel !== 'function') return;

  const meta = THEME_META_MAP[themeMode];
  try {
    const channel = new BroadcastChannel(THEME_BROADCAST_CHANNEL);
    channel.postMessage({
      type: 'theme',
      theme: themeMode,
      glass: false,
      desiredBackdrop: meta.desiredBackdrop,
      ts: Date.now(),
      senderId: CHECKLIST_THEME_SENDER_ID,
    });
    channel.close();
  } catch {
    return;
  }
}

/**
 * 将主题实时应用至 HTML 根节点 `dataset.theme`、`colorScheme` 与移动端状态栏 `theme-color`。
 * @param themeMode 目标主题模式。
 */
function applyDocumentTheme(themeMode: ThemeMode): void {
  if (typeof document === 'undefined' || !document.documentElement) return;

  const meta = THEME_META_MAP[themeMode];
  document.documentElement.dataset.theme = themeMode;
  document.documentElement.style.colorScheme = meta.scheme;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta !== null) {
    themeMeta.setAttribute('content', meta.metaColor);
  }
}

/**
 * 判断用户 ID 是否为本机回环或固定令牌合成身份。
 * @param userId 用户 ID 字符串。
 * @returns 是否为合成 ID。
 */
function isSyntheticUserId(userId: string): boolean {
  const trimmed = userId.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('local:')) return true;
  if (trimmed.startsWith('token:')) return true;

  return false;
}

/**
 * 计算当前登录用户在块流署名时使用的显示名称。
 * @param authUser 当前认证用户对象。
 * @param localOverride 本机覆盖显示名。
 * @returns 最终人名。
 */
function resolveCurrentAuthorName(authUser: AuthUserInfo | null, localOverride: string): string {
  const trimmedOverride = localOverride.trim();
  if (trimmedOverride.length > 0) return trimmedOverride;

  if (authUser !== null) {
    const displayName = authUser.displayName.trim();
    if (displayName.length > 0) return displayName;

    const username = authUser.username.trim();
    if (username.length > 0) return username;
  }
  return FALLBACK_AUTHOR_NAME;
}

/**
 * 格式化保存时间为 `HH:mm:ss`。
 * @param timestampMs 毫秒时间戳。
 * @returns 格式化时间文本。
 */
function formatClockTime(timestampMs: number): string {
  const dateObj = new Date(timestampMs);
  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  const seconds = String(dateObj.getSeconds()).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

/**
 * 格式化块更新时间为简洁日期时间（当天显示 `HH:mm`，跨天显示 `MM-DD HH:mm`）。
 * @param timestampMs 毫秒时间戳。
 * @returns 简洁时间文本。
 */
function formatCellTime(timestampMs: number): string {
  const targetDate = new Date(timestampMs);
  const nowDate = new Date();
  const hours = String(targetDate.getHours()).padStart(2, '0');
  const minutes = String(targetDate.getMinutes()).padStart(2, '0');
  const isSameDay = targetDate.getFullYear() === nowDate.getFullYear()
    && targetDate.getMonth() === nowDate.getMonth()
    && targetDate.getDate() === nowDate.getDate();
  if (isSameDay) return `${hours}:${minutes}`;

  const month = String(targetDate.getMonth() + 1).padStart(2, '0');
  const day = String(targetDate.getDate()).padStart(2, '0');
  return `${month}-${day} ${hours}:${minutes}`;
}

/**
 * 按固有稳定升序排列清单数组（严禁已完成沉底或按 updatedAt 倒序跳位）：
 * 1. 若两者均有有限 sortOrder 且不等，按 sortOrder 升序；
 * 2. 仅一方有 sortOrder 则有者在前；
 * 3. 否则按 createdAt 升序；
 * 4. 最后按 id.localeCompare 升序（天然兼容 20 位时间数字 ID）。
 * @param sourceItems 原始清单列表。
 * @returns 排序后的新数组。
 */
function sortChecklistRecords(sourceItems: readonly ChecklistItem[]): ChecklistItem[] {
  const copiedList = [...sourceItems];
  copiedList.sort((leftRecord, rightRecord) => {
    const leftOrder = leftRecord.sortOrder;
    const rightOrder = rightRecord.sortOrder;
    const leftHasOrder = typeof leftOrder === 'number' && Number.isFinite(leftOrder);
    const rightHasOrder = typeof rightOrder === 'number' && Number.isFinite(rightOrder);
    if (leftHasOrder && rightHasOrder && leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }
    if (leftHasOrder && !rightHasOrder) return -1;
    if (!leftHasOrder && rightHasOrder) return 1;
    if (leftRecord.createdAt !== rightRecord.createdAt) {
      return leftRecord.createdAt - rightRecord.createdAt;
    }
    return leftRecord.id.localeCompare(rightRecord.id);
  });
  return copiedList;
}

/**
 * 收集全量清单树中所有拥有有效子任务的父节点 ID 列表（供「折叠全部 / 展开全部」使用）。
 * @param sourceItems 全量扁平清单记录。
 * @returns 所有有子节点的父项 ID 数组。
 */
function collectCollapsibleParentIds(sourceItems: readonly ChecklistItem[]): string[] {
  const itemById = new Map<string, ChecklistItem>();
  for (const record of sourceItems) {
    itemById.set(record.id, record);
  }

  const parentIdSet = new Set<string>();
  for (const record of sourceItems) {
    const rawParentId = record.parentId ?? null;
    const hasValidParent = rawParentId !== null
      && rawParentId.length > 0
      && rawParentId !== record.id
      && itemById.has(rawParentId)
      && !hasParentCycle(record, itemById);
    if (hasValidParent && rawParentId !== null) {
      parentIdSet.add(rawParentId);
    }
  }
  return [...parentIdSet];
}

/**
 * 检测某清单项沿 parentId 向上追溯是否存在环路。
 * @param startItem 待检测条目。
 * @param itemById 全量条目索引表。
 * @returns 是否构成环路。
 */
function hasParentCycle(startItem: ChecklistItem, itemById: ReadonlyMap<string, ChecklistItem>): boolean {
  const visitedIds = new Set<string>([startItem.id]);
  let cursorParentId = startItem.parentId ?? null;
  while (cursorParentId !== null && cursorParentId.length > 0) {
    if (visitedIds.has(cursorParentId)) return true;

    visitedIds.add(cursorParentId);
    const parentRecord = itemById.get(cursorParentId);
    if (parentRecord === undefined) return false;

    cursorParentId = parentRecord.parentId ?? null;
  }
  return false;
}

/**
 * 格式化多 AI 占坑锁悬停提示文本（展示代理名、备注与租约截止时间）。
 * @param claim 有效占坑锁对象。
 * @returns 中文悬停提示文案。
 */
function buildClaimTooltip(claim: ChecklistItemClaim): string {
  const leaseText = formatClockTime(claim.leaseUntil);
  let tipText = `AI ${claim.agent} 处理中（租约至 ${leaseText}）`;
  if (claim.note !== undefined && claim.note.trim().length > 0) {
    tipText = `${tipText} · ${claim.note.trim()}`;
  }
  return tipText;
}

/**
 * 将扁平清单数组构造为按同级排序的层级树，并按折叠集合与智能筛选结果展平为可见节点列表。
 * 根项为 parentId 为空、父项不存在或存在环路的条目；子任务进度统计覆盖全部子孙任务。
 * 筛选生效时仅保留 directMatchIds ∪ ancestorContextIds，并临时强制展开含命中子孙的祖先路径。
 * @param sourceItems 全量扁平清单记录。
 * @param collapsedIds 当前处于折叠状态的父任务 ID 集合。
 * @param filterMatch 可选智能筛选结果。
 * @returns 可见层级树渲染列表。
 */
function buildVisibleTreeNodes(
  sourceItems: readonly ChecklistItem[],
  collapsedIds: ReadonlySet<string>,
  filterMatch?: navRailMod.FilterMatchResult,
): VisibleTreeNode[] {
  const isFilterActive = filterMatch !== undefined && filterMatch.hasActiveFilter;
  const itemById = new Map<string, ChecklistItem>();
  for (const record of sourceItems) {
    itemById.set(record.id, record);
  }

  const rootItems: ChecklistItem[] = [];
  const childrenByParent = new Map<string, ChecklistItem[]>();
  for (const record of sourceItems) {
    const rawParentId = record.parentId ?? null;
    const hasValidParent = rawParentId !== null
      && rawParentId.length > 0
      && rawParentId !== record.id
      && itemById.has(rawParentId)
      && !hasParentCycle(record, itemById);

    if (!hasValidParent) {
      rootItems.push(record);
      continue;
    }

    const existingBucket = childrenByParent.get(rawParentId);
    if (existingBucket !== undefined) {
      existingBucket.push(record);
      continue;
    }
    childrenByParent.set(rawParentId, [record]);
  }

  const sortedRoots = sortChecklistRecords(rootItems);
  const sortedChildrenMap = new Map<string, ChecklistItem[]>();
  for (const [parentId, bucket] of childrenByParent.entries()) {
    sortedChildrenMap.set(parentId, sortChecklistRecords(bucket));
  }

  const descendantStatsCache = new Map<string, { readonly done: number; readonly total: number }>();

  /** 递归计算某节点的子孙完成数与子孙总数。 */
  const computeDescendantStats = (nodeId: string): { readonly done: number; readonly total: number } => {
    const cached = descendantStatsCache.get(nodeId);
    if (cached !== undefined) return cached;

    const directChildren = sortedChildrenMap.get(nodeId);
    if (directChildren === undefined || directChildren.length === 0) {
      const zeroStats = { done: 0, total: 0 };
      descendantStatsCache.set(nodeId, zeroStats);
      return zeroStats;
    }

    let doneSum = 0;
    let totalSum = 0;
    for (const childItem of directChildren) {
      totalSum += 1;
      if (childItem.done) {
        doneSum += 1;
      }
      const subStats = computeDescendantStats(childItem.id);
      doneSum += subStats.done;
      totalSum += subStats.total;
    }
    const resultStats = { done: doneSum, total: totalSum };
    descendantStatsCache.set(nodeId, resultStats);
    return resultStats;
  };

  const visibleNodes: VisibleTreeNode[] = [];

  /** 深度优先遍历并按折叠态与筛选集合输出可见节点。 */
  const visitNode = (record: ChecklistItem, depth: number): void => {
    if (isFilterActive && !filterMatch.allowedIds.has(record.id)) return;

    const rawDirectChildren = sortedChildrenMap.get(record.id) ?? [];
    let renderedChildren = rawDirectChildren;
    if (isFilterActive) {
      renderedChildren = rawDirectChildren.filter((child) => filterMatch.allowedIds.has(child.id));
    }

    const hasChildren = renderedChildren.length > 0;
    let isCollapsed = collapsedIds.has(record.id);
    if (isFilterActive && hasChildren) {
      isCollapsed = false;
    }
    const isDirectMatch = isFilterActive && filterMatch.directMatchIds.has(record.id);
    const isFilterContext = isFilterActive && !isDirectMatch;
    const stats = computeDescendantStats(record.id);

    visibleNodes.push({
      item: record,
      depth,
      hasChildren,
      isCollapsed,
      doneChildCount: stats.done,
      totalChildCount: stats.total,
      isDirectMatch,
      isFilterContext,
    });

    if (!hasChildren || isCollapsed) return;

    for (const childRecord of renderedChildren) {
      visitNode(childRecord, depth + 1);
    }
  };

  for (const rootRecord of sortedRoots) {
    visitNode(rootRecord, 0);
  }
  return visibleNodes;
}

/**
 * 计算选中条目的祖先路径（从最顶层祖先到直接父项，自动防环）。
 * @param targetItem 当前选中的清单条目。
 * @param allItems 全量清单列表。
 * @returns 祖先条目数组（顶级条目返回空数组）。
 */
function buildAncestorChain(
  targetItem: ChecklistItem | undefined,
  allItems: readonly ChecklistItem[],
): ChecklistItem[] {
  if (targetItem === undefined) return [];

  const itemById = new Map<string, ChecklistItem>();
  for (const record of allItems) {
    itemById.set(record.id, record);
  }

  const ancestors: ChecklistItem[] = [];
  const visitedIds = new Set<string>([targetItem.id]);
  let cursorParentId = targetItem.parentId ?? null;

  while (cursorParentId !== null && cursorParentId.length > 0) {
    if (visitedIds.has(cursorParentId)) break;

    const parentRecord = itemById.get(cursorParentId);
    if (parentRecord === undefined) break;

    visitedIds.add(parentRecord.id);
    ancestors.unshift(parentRecord);
    cursorParentId = parentRecord.parentId ?? null;
  }
  return ancestors;
}

/**
 * 判断单条清单项是否拥有合法有限数字 sortOrder。
 * @param record 清单记录。
 * @returns 是否具备有限排序权重。
 */
function hasFiniteSortOrder(record: ChecklistItem): boolean {
  return typeof record.sortOrder === 'number' && Number.isFinite(record.sortOrder);
}

/**
 * 归一化计算清单项在树中的有效父节点 ID（父项缺失、自指或成环时归一化为 null）。
 * @param record 清单记录。
 * @param itemMap 全量条目索引表。
 * @returns 有效父任务 ID 或 null（顶级）。
 */
function getNormalizedParentId(
  record: ChecklistItem,
  itemMap: ReadonlyMap<string, ChecklistItem>,
): string | null {
  const rawParentId = record.parentId ?? null;
  if (rawParentId === null || rawParentId.length === 0) return null;
  if (rawParentId === record.id || !itemMap.has(rawParentId)) return null;
  if (hasParentCycle(record, itemMap)) return null;

  return rawParentId;
}

/**
 * 判断候选节点是否为指定祖先节点的子孙节点（沿 parentId 向上追溯并防环）。
 * @param candidateId 候选目标节点 ID。
 * @param ancestorId 待检测祖先节点 ID。
 * @param itemMap 全量条目索引表。
 * @returns 若 candidateId 位于 ancestorId 的子树中返回 true，否则返回 false。
 */
function isDescendantOf(
  candidateId: string,
  ancestorId: string,
  itemMap: ReadonlyMap<string, ChecklistItem>,
): boolean {
  if (candidateId === ancestorId) return false;

  const candidateRecord = itemMap.get(candidateId);
  if (candidateRecord === undefined) return false;

  const visitedIds = new Set<string>([candidateId]);
  let cursorParentId = candidateRecord.parentId ?? null;
  while (cursorParentId !== null && cursorParentId.length > 0) {
    if (cursorParentId === ancestorId) return true;
    if (visitedIds.has(cursorParentId)) return false;

    visitedIds.add(cursorParentId);
    const parentRecord = itemMap.get(cursorParentId);
    if (parentRecord === undefined) return false;

    cursorParentId = parentRecord.parentId ?? null;
  }
  return false;
}

/**
 * 根据鼠标纵坐标在目标行中的相对比例（0~1）判定三区落点方位。
 * @param ratio 相对纵坐标比例。
 * @returns 上 25% 返回 before，下 25% 返回 after，中间 50% 返回 inside。
 */
function computeDropPositionFromRatio(ratio: number): TreeDropPosition {
  if (ratio < 0.25) return 'before';
  if (ratio > 0.75) return 'after';

  return 'inside';
}

/**
 * 将目标父节点下的新兄弟序列整体重排为 10, 20, 30, ...，生成仅包含变更项的 PATCH 列表。
 * @param rebalanceInput 重排入参（含拖动项、新父节点 ID 与已排好序的完整新兄弟数组）。
 * @returns 完整拖拽落点规划。
 */
function buildRebalancedSiblingPlan(rebalanceInput: {
  readonly draggedId: string;                     /** 被拖动任务 ID */
  readonly nextParentId: string | null;           /** 目标父节点 ID */
  readonly orderedSiblings: readonly ChecklistItem[]; /** 含拖动项在内的完整新兄弟序列 */
}): TreeDropPlan {
  const patchEntries: TreeOrderPatchEntry[] = [];
  let draggedSortOrder = 10;

  for (let idx = 0; idx < rebalanceInput.orderedSiblings.length; idx += 1) {
    const siblingRecord = rebalanceInput.orderedSiblings[idx];
    if (siblingRecord === undefined) {
      continue;
    }
    const targetSortOrder = (idx + 1) * 10;
    if (siblingRecord.id === rebalanceInput.draggedId) {
      draggedSortOrder = targetSortOrder;
      patchEntries.push({
        id: siblingRecord.id,
        parentId: rebalanceInput.nextParentId,
        sortOrder: targetSortOrder,
      });
      continue;
    }
    if (!hasFiniteSortOrder(siblingRecord) || siblingRecord.sortOrder !== targetSortOrder) {
      patchEntries.push({
        id: siblingRecord.id,
        sortOrder: targetSortOrder,
      });
    }
  }

  return {
    nextParentId: rebalanceInput.nextParentId,
    nextSortOrder: draggedSortOrder,
    patchEntries,
  };
}

/**
 * 计算左侧任务树拖拽放手后的目标父节点、稳定 sortOrder 及持久化 PATCH 指令列表。
 * 支持三区落点（before / inside / after）与底部空白区移为顶级（targetId 为 null）；
 * 优先单次中点 PATCH 原子完成，遇间隙过小（≤ 0.0001）或兄弟缺失 sortOrder 时自动重排为 10, 20, 30, ...。
 * @param dropInput 拖拽落点规划入参。
 * @returns 规划结果；非法落点或原地未变化时返回 null。
 */
function computeTreeDropPlan(dropInput: {
  readonly allItems: readonly ChecklistItem[];      /** 全量扁平清单记录 */
  readonly draggedId: string;                       /** 被拖动任务 ID */
  readonly targetId: string | null;                 /** 悬停目标任务 ID（底部移为顶级时为 null） */
  readonly position: TreeDropPosition;              /** 三区落点方位 */
}): TreeDropPlan | null {
  const itemMap = new Map<string, ChecklistItem>();
  for (const record of dropInput.allItems) {
    itemMap.set(record.id, record);
  }

  const draggedRecord = itemMap.get(dropInput.draggedId);
  if (draggedRecord === undefined) return null;

  const currentParentId = getNormalizedParentId(draggedRecord, itemMap);
  let nextParentId: string | null = null;
  let targetRecord: ChecklistItem | undefined;

  if (dropInput.targetId !== null) {
    if (dropInput.targetId === dropInput.draggedId) return null;
    if (isDescendantOf(dropInput.targetId, dropInput.draggedId, itemMap)) return null;

    targetRecord = itemMap.get(dropInput.targetId);
    if (targetRecord === undefined) return null;

    nextParentId = getNormalizedParentId(targetRecord, itemMap);
    if (dropInput.position === 'inside') {
      nextParentId = targetRecord.id;
    }
  }

  //M 收集目标父节点下全部既有同级节点（按固有顺序排序）。
  const allTargetSiblings: ChecklistItem[] = [];
  for (const record of dropInput.allItems) {
    if (getNormalizedParentId(record, itemMap) === nextParentId) {
      allTargetSiblings.push(record);
    }
  }
  const sortedAllSiblings = sortChecklistRecords(allTargetSiblings);
  const siblingsWithoutDragged = sortedAllSiblings.filter((record) => record.id !== dropInput.draggedId);

  let allSiblingsHaveOrder = true;
  for (const siblingRecord of siblingsWithoutDragged) {
    if (!hasFiniteSortOrder(siblingRecord)) {
      allSiblingsHaveOrder = false;
      break;
    }
  }

  //M 场景一：放入子级（inside）或拖至底部空白区移为顶级末尾（targetId === null）。
  if (dropInput.targetId === null || dropInput.position === 'inside') {
    if (currentParentId === nextParentId) {
      const lastSibling = sortedAllSiblings[sortedAllSiblings.length - 1];
      if (lastSibling !== undefined && lastSibling.id === dropInput.draggedId) return null;
    }

    if (siblingsWithoutDragged.length === 0) {
      return {
        nextParentId,
        nextSortOrder: 10,
        patchEntries: [{ id: dropInput.draggedId, parentId: nextParentId, sortOrder: 10 }],
      };
    }

    if (allSiblingsHaveOrder) {
      let maxOrder = Number.NEGATIVE_INFINITY;
      for (const siblingRecord of siblingsWithoutDragged) {
        if (siblingRecord.sortOrder !== undefined && siblingRecord.sortOrder > maxOrder) {
          maxOrder = siblingRecord.sortOrder;
        }
      }
      const appendedOrder = maxOrder + 10;
      return {
        nextParentId,
        nextSortOrder: appendedOrder,
        patchEntries: [{ id: dropInput.draggedId, parentId: nextParentId, sortOrder: appendedOrder }],
      };
    }

    return buildRebalancedSiblingPlan({
      draggedId: dropInput.draggedId,
      nextParentId,
      orderedSiblings: [...siblingsWithoutDragged, draggedRecord],
    });
  }

  //M 场景二：排在目标节点之前（before）或之后（after）。
  if (targetRecord === undefined) return null;

  if (currentParentId === nextParentId) {
    const origDraggedIdx = sortedAllSiblings.findIndex((record) => record.id === dropInput.draggedId);
    const origTargetIdx = sortedAllSiblings.findIndex((record) => record.id === targetRecord.id);
    if (dropInput.position === 'before' && origDraggedIdx === origTargetIdx - 1) return null;
    if (dropInput.position === 'after' && origDraggedIdx === origTargetIdx + 1) return null;
  }

  const targetIndex = siblingsWithoutDragged.findIndex((record) => record.id === targetRecord.id);
  if (targetIndex < 0) return null;

  let insertIndex = targetIndex;
  if (dropInput.position === 'after') {
    insertIndex = targetIndex + 1;
  }

  const prevSibling = siblingsWithoutDragged[insertIndex - 1];
  const nextSibling = siblingsWithoutDragged[insertIndex];

  if (allSiblingsHaveOrder) {
    if (prevSibling === undefined && nextSibling !== undefined && nextSibling.sortOrder !== undefined) {
      const headOrder = nextSibling.sortOrder - 10;
      return {
        nextParentId,
        nextSortOrder: headOrder,
        patchEntries: [{ id: dropInput.draggedId, parentId: nextParentId, sortOrder: headOrder }],
      };
    }

    if (prevSibling !== undefined && nextSibling === undefined && prevSibling.sortOrder !== undefined) {
      const tailOrder = prevSibling.sortOrder + 10;
      return {
        nextParentId,
        nextSortOrder: tailOrder,
        patchEntries: [{ id: dropInput.draggedId, parentId: nextParentId, sortOrder: tailOrder }],
      };
    }

    if (
      prevSibling !== undefined
      && nextSibling !== undefined
      && prevSibling.sortOrder !== undefined
      && nextSibling.sortOrder !== undefined
    ) {
      const orderGap = nextSibling.sortOrder - prevSibling.sortOrder;
      if (orderGap > 0.0001) {
        const midpointOrder = (prevSibling.sortOrder + nextSibling.sortOrder) / 2;
        return {
          nextParentId,
          nextSortOrder: midpointOrder,
          patchEntries: [{ id: dropInput.draggedId, parentId: nextParentId, sortOrder: midpointOrder }],
        };
      }
    }
  }

  const reorderedSiblings = [
    ...siblingsWithoutDragged.slice(0, insertIndex),
    draggedRecord,
    ...siblingsWithoutDragged.slice(insertIndex),
  ];
  return buildRebalancedSiblingPlan({
    draggedId: dropInput.draggedId,
    nextParentId,
    orderedSiblings: reorderedSiblings,
  });
}

/**
 * 发起带共享 Bearer 令牌的 JSON 请求。
 * @param requestSpec 请求地址、方法与可选 JSON 请求体。
 * @returns 解析后的 JSON 响应对象。
 */
async function requestJson<T>(requestSpec: {
  readonly url: string;         /** 相对接口地址 */
  readonly method?: string;     /** HTTP 方法（默认 GET） */
  readonly body?: unknown;      /** 可选 JSON 请求体 */
}): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  const authToken = readStoredToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }

  let bodyText: string | undefined;
  if (requestSpec.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    bodyText = JSON.stringify(requestSpec.body);
  }

  const response = await fetch(requestSpec.url, {
    method: requestSpec.method ?? 'GET',
    headers,
    body: bodyText,
    cache: 'no-store',
  });

  let parsedPayload: unknown = null;
  try {
    parsedPayload = await response.json();
  } catch {
    parsedPayload = null;
  }

  if (!response.ok) {
    let errorMessage = `请求失败（HTTP ${String(response.status)}）`;
    if (typeof parsedPayload === 'object' && parsedPayload !== null) {
      const errField = (parsedPayload as { error?: unknown }).error;
      if (typeof errField === 'string' && errField.trim().length > 0) {
        errorMessage = errField;
      }
    }
    throw new ChecklistHttpError(errorMessage, response.status);
  }

  return parsedPayload as T;
}

/** 知识库文档列表拉取结果（支持服务未启用时的优雅降级态）。 */
type FetchKnowledgeDocsPickerResult =
  | {
      readonly available: true;                             /** 知识库服务可用标志 */
      readonly docs: readonly KnowledgeDocPickerItem[];     /** 可选文档摘要数组 */
    }
  | {
      readonly available: false;                            /** 知识库服务不可用或需重新登录 */
      readonly unauthorized?: boolean;                      /** 是否因 401 会话失效 */
      readonly reason: string;                              /** 面向用户的中文降级提示 */
    };

/**
 * 拉取知识库候选文档列表（`GET ../api/knowledge/docs?limit=100`），带认证头与 `AbortSignal`；
 * 当知识库服务未启动或返回 404/502/503 时平滑返回降级结果，绝不抛未捕获异常崩页。
 * @param fetchSpec 包含可选取消信号的参数对象。
 * @returns 文档列表或降级状态对象。
 */
async function fetchKnowledgeDocsForPicker(fetchSpec: {
  readonly signal: AbortSignal;    /** 取消信号（防竞态与弹窗关闭后脏写） */
}): Promise<FetchKnowledgeDocsPickerResult> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  const authToken = readStoredToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }

  let response: Response;
  try {
    response = await fetch(KNOWLEDGE_DOCS_API_URL, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: fetchSpec.signal,
    });
  } catch (thrownError: unknown) {
    if (thrownError instanceof DOMException && thrownError.name === 'AbortError') {
      throw thrownError;
    }
    return {
      available: false,
      reason: '知识库服务当前未启用，可手动输入文档 ID',
    };
  }

  if (response.status === 401) {
    return {
      available: false,
      unauthorized: true,
      reason: '登录状态已失效，请重新登录',
    };
  }

  if (response.status === 404 || response.status === 502 || response.status === 503 || response.status === 504) {
    return {
      available: false,
      reason: '知识库服务当前未启用，可手动输入文档 ID',
    };
  }

  let parsedPayload: unknown = null;
  try {
    parsedPayload = await response.json();
  } catch {
    return {
      available: false,
      reason: '知识库服务当前未启用，可手动输入文档 ID',
    };
  }

  if (!response.ok || !isPlainDataRecord(parsedPayload) || !Array.isArray(parsedPayload.docs)) {
    return {
      available: false,
      reason: '知识库服务当前未启用，可手动输入文档 ID',
    };
  }

  const normalizedDocs: KnowledgeDocPickerItem[] = [];
  for (const rawEntry of parsedPayload.docs) {
    if (!isPlainDataRecord(rawEntry)) continue;
    if (!blockRegistryMod.isSafeKbRefDocId(rawEntry.id)) continue;

    let docTitle = rawEntry.id;
    if (typeof rawEntry.title === 'string' && rawEntry.title.trim().length > 0) {
      docTitle = rawEntry.title.trim();
    }
    let docType = 'markdown';
    if (typeof rawEntry.docType === 'string' && rawEntry.docType.trim().length > 0) {
      docType = rawEntry.docType.trim();
    }
    const tags: string[] = [];
    if (Array.isArray(rawEntry.tags)) {
      for (const rawTag of rawEntry.tags) {
        if (typeof rawTag === 'string' && rawTag.trim().length > 0) {
          tags.push(rawTag.trim());
        }
      }
    }
    let updatedAt = 0;
    if (typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)) {
      updatedAt = rawEntry.updatedAt;
    }
    let snippet = '';
    if (typeof rawEntry.snippet === 'string') {
      snippet = rawEntry.snippet.trim();
    }
    normalizedDocs.push({
      id: rawEntry.id,
      title: docTitle,
      docType,
      tags,
      updatedAt,
      snippet,
    });
  }

  return {
    available: true,
    docs: normalizedDocs,
  };
}

/**
 * 以 best-effort 方式向知识库三栏反链接口同步 `kb_ref` 显式关联边（创建或解绑）：
 * 任何网络或服务异常一律静默返回 false，绝不阻塞或回滚 CTList 任务块的保存与删除。
 * @param syncSpec 同步动作、清单项 ID、文档 ID 与可选标题/摘录。
 * @returns 远端反链同步成功返回 true，失败或跳过返回 false。
 */
async function syncKnowledgeBacklinkBestEffort(syncSpec: {
  readonly action: 'create' | 'delete';    /** 同步动作（绑定或解绑） */
  readonly itemId: string;                 /** 来源 CTList 任务 ID */
  readonly docId: string;                  /** 目标知识文档 ID */
  readonly label?: string;                 /** 可选展示标签 */
  readonly snippet?: string;               /** 可选摘录上下文 */
}): Promise<boolean> {
  if (!blockRegistryMod.isSafeKbRefDocId(syncSpec.docId)) return false;

  const cleanItemId = syncSpec.itemId.trim();
  if (cleanItemId.length === 0) return false;

  const srcUrn = `jimu://ctlist/${cleanItemId}`;
  const dstUrn = `jimu://kb/${syncSpec.docId}`;
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  const authToken = readStoredToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }

  try {
    if (syncSpec.action === 'create') {
      headers['content-type'] = 'application/json; charset=utf-8';
      const payload: Record<string, unknown> = {
        srcUrn,
        dstUrn,
        linkType: 'kb_ref',
      };
      const cleanLabel = (syncSpec.label ?? '').trim();
      if (cleanLabel.length > 0) {
        payload.label = cleanLabel;
      }
      const cleanSnippet = (syncSpec.snippet ?? '').trim();
      if (cleanSnippet.length > 0) {
        payload.snippet = cleanSnippet;
      }
      const response = await fetch(KNOWLEDGE_LINKS_API_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
      return response.ok;
    }

    const deleteUrl = `${KNOWLEDGE_LINKS_API_URL}?srcUrn=${encodeURIComponent(srcUrn)}`
      + `&dstUrn=${encodeURIComponent(dstUrn)}&linkType=kb_ref`;
    const response = await fetch(deleteUrl, {
      method: 'DELETE',
      headers,
      cache: 'no-store',
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 将后端返回的原始清单条目（摘要或完整明细）归一化为前端 `ChecklistItem`，并准确标记 `_summaryOnly`。
 * @param rawItem 后端返回的单条原始清单对象。
 * @returns 归一化后的前端 `ChecklistItem`。
 */
function normalizeChecklistItemFromApi(rawItem: RawChecklistApiItem): ChecklistItem {
  if (Array.isArray(rawItem.blocks)) {
    return {
      ...rawItem,
      content: typeof rawItem.content === 'string' ? rawItem.content : '',
      blocks: rawItem.blocks,
      blockCount: rawItem.blocks.length,
      hasBlocks: rawItem.blocks.length > 0,
      _summaryOnly: false,
    };
  }

  let summaryPreview = '';
  if (typeof rawItem.summaryPreview === 'string') {
    summaryPreview = rawItem.summaryPreview;
  }
  let blockCount = 0;
  if (typeof rawItem.blockCount === 'number' && Number.isFinite(rawItem.blockCount) && rawItem.blockCount >= 0) {
    blockCount = rawItem.blockCount;
  }
  let hasBlocks = blockCount > 0;
  if (typeof rawItem.hasBlocks === 'boolean') {
    hasBlocks = rawItem.hasBlocks;
  }
  let contentFallback = summaryPreview;
  if (typeof rawItem.content === 'string') {
    contentFallback = rawItem.content;
  }
  return {
    ...rawItem,
    content: contentFallback,
    blocks: [],
    blockCount,
    hasBlocks,
    summaryPreview,
    _summaryOnly: true,
  };
}

/**
 * 发起支持弱 `ETag` / `If-None-Match` 304 条件缓存的清单摘要列表拉取请求。
 * @param fetchSpec 目标接口地址与可选上一次缓存的弱 ETag。
 * @returns 304 命中标记或最新归一化清单列表与新 ETag。
 */
async function fetchChecklistSummaryListWithEtag(fetchSpec: {
  readonly url: string;                    /** 摘要列表接口地址 */
  readonly ifNoneMatch: string | null;     /** 可选上一次响应的 ETag */
}): Promise<
  | { readonly notModified: true; readonly etag: string | null }
  | { readonly notModified: false; readonly etag: string | null; readonly items: ChecklistItem[] }
> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  const authToken = readStoredToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }
  if (fetchSpec.ifNoneMatch !== null && fetchSpec.ifNoneMatch.trim().length > 0) {
    headers['if-none-match'] = fetchSpec.ifNoneMatch.trim();
  }

  const response = await fetch(fetchSpec.url, {
    method: 'GET',
    headers,
    cache: 'no-store',
  });
  const responseEtag = response.headers.get('etag');
  if (response.status === 304) {
    return {
      notModified: true,
      etag: responseEtag ?? fetchSpec.ifNoneMatch,
    };
  }

  let parsedPayload: unknown = null;
  try {
    parsedPayload = await response.json();
  } catch {
    parsedPayload = null;
  }

  if (!response.ok) {
    let errorMessage = `请求失败（HTTP ${String(response.status)}）`;
    if (typeof parsedPayload === 'object' && parsedPayload !== null) {
      const errField = (parsedPayload as { error?: unknown }).error;
      if (typeof errField === 'string' && errField.trim().length > 0) {
        errorMessage = errField;
      }
    }
    throw new ChecklistHttpError(errorMessage, response.status);
  }

  const rawItems = (parsedPayload as { readonly items?: readonly RawChecklistApiItem[] }).items ?? [];
  const normalizedItems = rawItems.map((entry) => normalizeChecklistItemFromApi(entry));
  return {
    notModified: false,
    etag: responseEtag,
    items: normalizedItems,
  };
}

/**
 * 发起服务端全文摘要检索请求（`GET ../api/checklist/items?summary=1&q=...`），用于静默补全深层块正文命中结果。
 * @param searchSpec 包含检索词与可选取消信号的参数对象。
 * @returns 归一化后的摘要条目列表与直接命中 ID 集合。
 */
async function fetchChecklistServerSearch(searchSpec: {
  readonly query: string;          /** 非空检索关键词 */
  readonly signal?: AbortSignal;   /** 可选 AbortSignal 防竞态取消 */
}): Promise<{
  readonly items: ChecklistItem[];
  readonly matchedIds: ReadonlySet<string>;
}> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  const authToken = readStoredToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }

  const clampedQuery = Array.from(searchSpec.query).slice(0, MAX_SERVER_SEARCH_QUERY_CHARS).join('');
  const response = await fetch(`${ITEMS_SUMMARY_API_URL}&q=${encodeURIComponent(clampedQuery)}`, {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal: searchSpec.signal,
  });

  let parsedPayload: unknown = null;
  try {
    parsedPayload = await response.json();
  } catch {
    parsedPayload = null;
  }

  if (!response.ok) {
    let errorMessage = `搜索失败（HTTP ${String(response.status)}）`;
    if (typeof parsedPayload === 'object' && parsedPayload !== null) {
      const errField = (parsedPayload as { error?: unknown }).error;
      if (typeof errField === 'string' && errField.trim().length > 0) {
        errorMessage = errField;
      }
    }
    throw new ChecklistHttpError(errorMessage, response.status);
  }

  const rawItems = (parsedPayload as { readonly items?: readonly RawChecklistApiItem[] }).items ?? [];
  const normalizedItems: ChecklistItem[] = [];
  const directMatchedIds = new Set<string>();
  let hasExplicitMatchFlag = false;
  for (const rawEntry of rawItems) {
    const normalized = normalizeChecklistItemFromApi(rawEntry);
    normalizedItems.push(normalized);
    if (rawEntry.searchMatched === true) {
      hasExplicitMatchFlag = true;
      directMatchedIds.add(normalized.id);
    }
  }
  if (!hasExplicitMatchFlag) {
    for (const item of normalizedItems) {
      directMatchedIds.add(item.id);
    }
  }
  return {
    items: normalizedItems,
    matchedIds: directMatchedIds,
  };
}

/**
 * 拉取清单后端最新修订号（GET ../api/checklist/meta，携带共享 Bearer 令牌，极轻 ~80 字节）。
 * @returns 规范化修订号字符串（网络异常或接口未就绪时返回 null，绝不打断交互）。
 */
async function fetchChecklistMetaRevision(): Promise<string | null> {
  try {
    const metaPayload = await requestJson<{
      readonly ok?: boolean;
      readonly revision?: unknown;
    }>({ url: META_API_URL });
    if (typeof metaPayload.revision === 'string') {
      const trimmedRevision = metaPayload.revision.trim();
      if (trimmedRevision.length > 0) return trimmedRevision;
    }
    if (typeof metaPayload.revision === 'number' && Number.isFinite(metaPayload.revision)) {
      return String(metaPayload.revision);
    }
    return null;
  } catch (thrownError: unknown) {
    if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
      throw thrownError;
    }
    return null;
  }
}

/** Virtuoso 底部轻量呼吸留白组件（24px）。 */
function VirtuosoSpacerFooter(): React.JSX.Element {
  return <div className="chk-virtuoso-footer" aria-hidden="true" />;
}

/** Virtuoso 稳定组件配置对象。 */
const VIRTUOSO_COMPONENTS: virtuoso.Components<ChecklistBlock> = {
  Footer: VirtuosoSpacerFooter,
};

/**
 * 计算单块是否处于展开态：前 3 个块（index < 3）默认展开，第 4 块起默认收起；
 * 若块 ID 在 `toggledBlockIds` 集合中则翻转默认态。
 * @param blockIndex 块在列表中的索引（0-based）。
 * @param blockId 块主键 ID。
 * @param toggledBlockIds 用户手动切换过折叠状态的块 ID 集合。
 * @returns 是否展开全文。
 */
function computeBlockExpanded(
  blockIndex: number,
  blockId: string,
  toggledBlockIds: ReadonlySet<string>,
): boolean {
  const isUserToggled = toggledBlockIds.has(blockId);
  if (blockIndex < 3) return !isUserToggled;

  return isUserToggled;
}

/**
 * 将单行非代码片段中的 `[[目标]]` 或 `[[目标|展示文案]]` 替换为内部锚点链接 `[展示文案](#item:目标)`。
 * @param plainSegment 非代码纯文本片段。
 * @returns 替换后的文本片段。
 */
function replaceWikiLinksInPlainSegment(plainSegment: string): string {
  return plainSegment.replace(/\[\[([^\]\[\r\n]+)\]\]/gu, (_fullMatch, rawInner: string) => {
    const pipeIndex = rawInner.indexOf('|');
    let rawTarget = rawInner.trim();
    let displayLabel = rawTarget;
    if (pipeIndex >= 0) {
      rawTarget = rawInner.slice(0, pipeIndex).trim();
      const customLabel = rawInner.slice(pipeIndex + 1).trim();
      if (customLabel.length > 0) {
        displayLabel = customLabel;
      }
    }
    if (rawTarget.length === 0) return _fullMatch;

    return `[${displayLabel}](#item:${encodeURIComponent(rawTarget)})`;
  });
}

/**
 * 预处理单行 Markdown，跳过所有行内代码片段（`` `...` ``）仅转换普通文本中的 Wiki 双链。
 * @param lineText 单行 Markdown 原文。
 * @returns 预处理后的单行文本。
 */
function preprocessWikiLinksInLine(lineText: string): string {
  if (!lineText.includes('[[')) return lineText;

  let outputParts = '';
  let cursor = 0;
  let plainStart = 0;
  const totalLen = lineText.length;

  while (cursor < totalLen) {
    if (lineText[cursor] !== '`') {
      cursor += 1;
      continue;
    }

    if (cursor > plainStart) {
      outputParts += replaceWikiLinksInPlainSegment(lineText.slice(plainStart, cursor));
    }

    let tickCount = 0;
    while (cursor + tickCount < totalLen && lineText[cursor + tickCount] === '`') {
      tickCount += 1;
    }
    const closingMarker = '`'.repeat(tickCount);
    const closeIndex = lineText.indexOf(closingMarker, cursor + tickCount);
    if (closeIndex < 0) {
      outputParts += lineText.slice(cursor);
      return outputParts;
    }

    const codeEnd = closeIndex + tickCount;
    outputParts += lineText.slice(cursor, codeEnd);
    cursor = codeEnd;
    plainStart = codeEnd;
  }

  if (plainStart < totalLen) {
    outputParts += replaceWikiLinksInPlainSegment(lineText.slice(plainStart));
  }
  return outputParts;
}

/**
 * 在送入 react-markdown 前安全预处理 Wiki `[[双链]]` 语法，自动排除围栏代码块与行内代码。
 * @param markdownSource 原始 Markdown 文本。
 * @returns 预处理后的 Markdown 文本。
 */
function preprocessWikiLinks(markdownSource: string): string {
  if (!markdownSource.includes('[[')) return markdownSource;

  const lines = markdownSource.split('\n');
  const outputLines: string[] = [];
  let activeFenceChar = '';
  let activeFenceLen = 0;

  for (const lineText of lines) {
    const trimmedStart = lineText.replace(/^ {0,3}/u, '');
    if (activeFenceChar.length === 0) {
      const openMatch = /^(`{3,}|~{3,})/u.exec(trimmedStart);
      if (openMatch !== null && openMatch[1] !== undefined) {
        activeFenceChar = openMatch[1][0] ?? '`';
        activeFenceLen = openMatch[1].length;
        outputLines.push(lineText);
        continue;
      }
      outputLines.push(preprocessWikiLinksInLine(lineText));
      continue;
    }

    const closePattern = new RegExp(`^${activeFenceChar}{${String(activeFenceLen)},}\\s*$`, 'u');
    if (closePattern.test(trimmedStart)) {
      activeFenceChar = '';
      activeFenceLen = 0;
    }
    outputLines.push(lineText);
  }

  return outputLines.join('\n');
}

/**
 * 从链接 href 中解析清单内部跳转目标（支持 `#item:<目标>` 与 `checklist://<目标>`）。
 * @param rawHref 链接 href 属性值。
 * @returns 解码后的目标标识或 null。
 */
function extractInternalJumpTarget(rawHref: string | undefined): string | null {
  if (typeof rawHref !== 'string') return null;

  let encodedTarget = '';
  if (rawHref.startsWith('#item:')) {
    encodedTarget = rawHref.slice('#item:'.length);
  }
  if (rawHref.startsWith('checklist://')) {
    encodedTarget = rawHref.slice('checklist://'.length);
  }
  if (encodedTarget.length === 0) return null;

  try {
    const decoded = decodeURIComponent(encodedTarget).trim();
    if (decoded.length > 0) return decoded;
  } catch {
    const fallbackTrimmed = encodedTarget.trim();
    if (fallbackTrimmed.length > 0) return fallbackTrimmed;
  }
  return null;
}

/**
 * react-markdown 安全 URL 转换器：放行 `#item:` 与 `checklist://` 内部链接，其余交由默认白名单清洗。
 * @param rawUrl 原始链接地址。
 * @returns 安全 URL 字符串。
 */
function transformChecklistMarkdownUrl(rawUrl: string): string {
  if (rawUrl.startsWith('#item:')) return rawUrl;
  if (rawUrl.startsWith('checklist://')) return rawUrl;

  return reactMarkdown.defaultUrlTransform(rawUrl);
}

/**
 * 在全量清单中按 ID、精确标题或前缀标题匹配内部跳转目标项。
 * @param rawTarget 跳转目标标识（节点 ID 或标题）。
 * @param allItems 全量清单数组。
 * @returns 命中的清单项或 undefined。
 */
function findChecklistJumpTarget(
  rawTarget: string,
  allItems: readonly ChecklistItem[],
): ChecklistItem | undefined {
  const cleanQuery = rawTarget.trim();
  if (cleanQuery.length === 0) return undefined;

  const lowerQuery = cleanQuery.toLowerCase();
  const exactIdMatch = allItems.find((record) => record.id === cleanQuery);
  if (exactIdMatch !== undefined) return exactIdMatch;

  const caseInsensitiveIdMatch = allItems.find((record) => record.id.toLowerCase() === lowerQuery);
  if (caseInsensitiveIdMatch !== undefined) return caseInsensitiveIdMatch;

  const exactTitleMatch = allItems.find((record) => record.title.trim() === cleanQuery);
  if (exactTitleMatch !== undefined) return exactTitleMatch;

  const caseInsensitiveTitleMatch = allItems.find((record) => record.title.trim().toLowerCase() === lowerQuery);
  if (caseInsensitiveTitleMatch !== undefined) return caseInsensitiveTitleMatch;

  return allItems.find((record) => record.title.trim().toLowerCase().startsWith(lowerQuery));
}

/**
 * 阅读态 Markdown `<img>` 自定义渲染器：接入 ChecklistAuthImage 支持 Bearer 鉴权与灯箱放大。
 * @param imgProps HTML img 属性。
 * @returns 鉴权图片组件。
 */
function MarkdownAuthImg(imgProps: React.ImgHTMLAttributes<HTMLImageElement>): React.JSX.Element {
  let srcText = '';
  if (typeof imgProps.src === 'string') {
    srcText = imgProps.src;
  }
  let altText = '';
  if (typeof imgProps.alt === 'string') {
    altText = imgProps.alt;
  }
  return <checklistImageMod.ChecklistAuthImage src={srcText} alt={altText} />;
}

/** 抢标 / 公平票选实时状态条属性。 */
interface AuctionStatusCardProps {
  readonly itemId: string;                  /** 当前选中任务主键 ID */
  readonly auction: ChecklistAuctionState;  /** 竞标与票选实时状态 */
  readonly nowMs: number;                   /** 当前毫秒时间戳（驱动剩余秒数倒计时） */
}

/**
 * 计算竞标或投票窗口距离截止时间的剩余整秒数（下限归零）。
 * @param deadlineMs 窗口截止毫秒时间戳。
 * @param nowMs 当前毫秒时间戳。
 * @returns 剩余整秒数（≥ 0）。
 */
function computeAuctionRemainingSeconds(deadlineMs: number | undefined, nowMs: number): number {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) return 0;

  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1_000));
}

/**
 * 渲染右侧详情头下方的「抢标 / 票选状态条」（AuctionStatusCard）：
 * - 收起一行展示实时阶段摘要与剩余倒计时；
 * - 展开分两小块展示全部竞标 AI 方案（AI 名、模型、技能标签、简短计划）与投票明细及最终结算说明。
 * @param props 任务 ID、竞标状态与当前时间戳。
 * @returns 抢标状态条元素。
 */
function AuctionStatusCard(props: AuctionStatusCardProps): React.JSX.Element {
  const { itemId, auction, nowMs } = props;
  const [expanded, setExpanded] = React.useState<boolean>(false);

  //M 切换任务时默认收起详情面板，保持右侧头部紧凑清爽。
  React.useEffect(() => {
    setExpanded(false);
  }, [itemId]);

  const bidList = auction.bids;
  const voteList = auction.votes;
  const bidCount = bidList.length;
  const voteCount = voteList.length;

  let cardModifier = 'is-decided';
  let summaryText = '';
  if (auction.status === 'bidding') {
    const remainSec = computeAuctionRemainingSeconds(auction.bidEndsAt, nowMs);
    cardModifier = 'is-bidding';
    summaryText = `⚡ 5 秒抢标中（已申标 ${String(bidCount)} 个 AI · 剩余 ${String(remainSec)}s）`;
  }
  if (auction.status === 'voting') {
    const remainSec = computeAuctionRemainingSeconds(auction.voteEndsAt, nowMs);
    cardModifier = 'is-voting';
    summaryText = `🗳 公平票选中（已投票 ${String(voteCount)}/${String(bidCount)} · 剩余 ${String(remainSec)}s）`;
  }
  if (auction.status === 'decided') {
    let winnerName = '待确认';
    if (auction.winner !== undefined && auction.winner.trim().length > 0) {
      winnerName = auction.winner.trim();
    }
    cardModifier = 'is-decided';
    summaryText = `🏆 竞标胜出：${winnerName}（共 ${String(bidCount)} 个 AI 参与）`;
  }

  let toggleButtonLabel = '展开明细 ▾';
  if (expanded) {
    toggleButtonLabel = '收起 ▴';
  }

  return (
    <section
      className={`chk-auction-card ${cardModifier}`}
      aria-label="多 AI 抢标与公平票选状态"
    >
      <div className="chk-auction-summary-row">
        <span className="chk-auction-summary-text">{summaryText}</span>
        <button
          type="button"
          className="chk-auction-toggle-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {toggleButtonLabel}
        </button>
      </div>

      {expanded && (
        <div className="chk-auction-details">
          <div className="chk-auction-panel">
            <div className="chk-auction-panel-title">竞标 AI 方案（{bidCount}）</div>
            {bidCount === 0 && (
              <div className="chk-auction-panel-empty">暂无 AI 提交申标方案</div>
            )}
            {bidCount > 0 && (
              <div className="chk-auction-bids-list">
                {bidList.map((bidEntry, bidIdx) => {
                  const isWinnerBid = auction.winner !== undefined && auction.winner === bidEntry.agent;
                  let bidCardClass = 'chk-auction-bid-item';
                  if (isWinnerBid) {
                    bidCardClass = 'chk-auction-bid-item is-winner';
                  }
                  const bidSkills = bidEntry.skills ?? [];
                  const bidTools = bidEntry.tools ?? [];
                  return (
                    <div key={`${bidEntry.agent}-${String(bidIdx)}`} className={bidCardClass}>
                      <div className="chk-auction-bid-head">
                        <span className="chk-auction-bid-agent">
                          {isWinnerBid && '🏆 '}
                          🤖 {bidEntry.agent}
                        </span>
                        {bidEntry.model !== undefined && bidEntry.model.trim().length > 0 && (
                          <span className="chk-auction-bid-model">{bidEntry.model}</span>
                        )}
                      </div>
                      {(bidSkills.length > 0 || bidTools.length > 0) && (
                        <div className="chk-auction-bid-skills">
                          {bidSkills.map((skillTag) => (
                            <span key={`skill-${skillTag}`} className="chk-auction-skill-chip">
                              {skillTag}
                            </span>
                          ))}
                          {bidTools.map((toolTag) => (
                            <span key={`tool-${toolTag}`} className="chk-auction-skill-chip">
                              🔧 {toolTag}
                            </span>
                          ))}
                        </div>
                      )}
                      {bidEntry.plan !== undefined && bidEntry.plan.trim().length > 0 && (
                        <p className="chk-auction-bid-plan">{bidEntry.plan}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="chk-auction-panel">
            <div className="chk-auction-panel-title">公平票选与结算明细（{voteCount}）</div>
            {voteCount === 0 && (
              <div className="chk-auction-panel-empty">暂无投票记录</div>
            )}
            {voteCount > 0 && (
              <div className="chk-auction-votes-list">
                {voteList.map((voteEntry, voteIdx) => {
                  let voteTargetName = (voteEntry.targetAgent ?? '').trim();
                  if (voteTargetName.length === 0) {
                    voteTargetName = (voteEntry.target ?? '').trim();
                  }
                  if (voteTargetName.length === 0) {
                    voteTargetName = '未知候选 AI';
                  }
                  return (
                    <div
                      key={`${voteEntry.voter}-${voteTargetName}-${String(voteIdx)}`}
                      className="chk-auction-vote-item"
                    >
                      <div className="chk-auction-vote-pair">
                        <span className="chk-auction-vote-agent">{voteEntry.voter}</span>
                        <span className="chk-auction-vote-arrow" aria-hidden="true">→</span>
                        <span className="chk-auction-vote-target">{voteTargetName}</span>
                      </div>
                      {voteEntry.reason !== undefined && voteEntry.reason.trim().length > 0 && (
                        <div className="chk-auction-vote-reason">{voteEntry.reason}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {auction.decisionSummary !== undefined && auction.decisionSummary.trim().length > 0 && (
              <div className="chk-auction-decision-box">
                <span className="chk-auction-decision-label">结算说明：</span>
                <span>{auction.decisionSummary}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** `+ 视角` 菜单浮层定位坐标。 */
interface AddViewMenuPosition {
  readonly top: number;    /** 距视口顶部像素 */
  readonly left: number;   /** 距视口左侧像素 */
}

/** 单个 Jupyter 块视图属性（支持同块多视角切换、设默认引擎与 `+ 视角` 追加）。 */
interface BlockCellViewProps {
  readonly itemId: string;                                                                        /** 所属清单任务 ID（显式捕获，避免异步保存漂移） */
  readonly block: ChecklistBlock;                                                                 /** 当前块数据 */
  readonly index: number;                                                                         /** 块在列表中的索引（0-based） */
  readonly themeMode: ThemeMode;                                                                  /** 当前主题模式 */
  readonly activeView: string | undefined;                                                        /** 当前手动切换的展示视角（缺省跟默认引擎） */
  readonly autoEditView: boolean;                                                                 /** 是否在新追加视角挂载后自动进入编辑态 */
  readonly isSelected: boolean;                                                                   /** 是否为当前点击选中的块卡片 */
  readonly isEditing: boolean;                                                                    /** 是否处于原地 Tiptap 编辑态 */
  readonly isExpanded: boolean;                                                                   /** 是否已展开超长正文 */
  readonly editorHandleRef: React.Ref<blockEditorMod.TiptapBlockEditorHandle>;                    /** 编辑态句柄引用 */
  readonly onSelectBlock: (blockId: string) => void;                                              /** 点击选中当前块卡片回调 */
  readonly onStartEdit: (blockId: string) => void;                                                /** 进入 Markdown 编辑态回调 */
  readonly onSaveBlockTitle: (blockId: string, nextTitle: string) => Promise<void>;               /** 保存统一块标题回调 */
  readonly onTitleEditingChange: (isEditingTitle: boolean) => void;                               /** 块标题行内编辑态变化回调 */
  readonly onSwitchView: (blockId: string, viewType: string) => void;                             /** 切换块当前查看视角回调 */
  readonly onSetDefaultView: (blockId: string, viewType: string) => void;                         /** 将当前查看视角设为块默认引擎回调 */
  readonly onAddView: (blockId: string, newViewType: string) => void;                             /** 为当前块追加新视角回调 */
  readonly onInsertBelow: (blockId: string) => void;                                              /** 在下方插入新块回调 */
  readonly onDeleteBlock: (blockId: string) => void;                                              /** 删除当前块回调 */
  readonly onToggleExpand: (blockId: string) => void;                                             /** 切换展开/收起回调 */
  readonly onBlockDirtyChange: (isDirty: boolean) => void;                                        /** 块编辑脏态回调 */
  readonly onAutoSaveBlock: (blockId: string, markdownText: string) => Promise<void>;             /** 文本视角自动保存回调 */
  readonly onFinishEditBlock: (blockId: string, markdownText: string) => Promise<void>;           /** 文本视角保存并退出编辑态回调 */
  readonly onSaveStructuredView: (saveSpec: {
    readonly itemId: string;
    readonly blockId: string;
    readonly activeView: string;
    readonly defaultViewType: string;
    readonly nextData: Record<string, unknown>;
    readonly title?: string;
    readonly content?: string;
  }) => Promise<void>;                                                                             /** 结构化视角增量保存回调 */
  readonly onJumpToInternalItem: (rawTarget: string) => void;                                     /** 块内双链/锚点快速跳转回调 */
  readonly onReviewBlock: (
    blockId: string,
    reviewInput: {
      readonly status: ChecklistBlockReviewStatus;
      readonly note?: string;
    },
  ) => Promise<void>;                                                                             /** 管理员对 AI 署名块提交认可/批注/打回回调（#915） */
}

/**
 * 单个 Jupyter 块（Cell）卡片组件：
 * - 支持一信息多视角同块切换（仅当块拥有 >= 2 个视角时显示紧凑视角胶囊栏，单视角绝不堆冗余标签）；
 * - 支持将当前查看视角「设为默认」优先展示引擎，以及通过 `+ 视角` 为同一个块追加新视角；
 * - 通过 BlockRegistry 动态分发渲染 `markdown` / `table` / `todo` / `arch` / `flow` / `mindmap` / `image` / `custom:*`；
 * - 对 AI 署名块提供底边审核标注展示及一键认可 / 批注 / 打回修改交互（#915）。
 * @param props 块卡片属性。
 * @returns 单个块卡片元素。
 */
function BlockCellView(props: BlockCellViewProps): React.JSX.Element {
  const {
    itemId,
    block,
    index,
    themeMode,
    activeView: requestedView,
    autoEditView,
    isSelected,
    isEditing,
    isExpanded,
    onSaveBlockTitle,
    onTitleEditingChange,
    onSaveStructuredView,
    onJumpToInternalItem,
    onReviewBlock,
  } = props;
  const [isOverflowing, setIsOverflowing] = React.useState<boolean>(false);
  const [addMenuOpen, setAddMenuOpen] = React.useState<boolean>(false);
  const [addMenuPos, setAddMenuPos] = React.useState<AddViewMenuPosition>({ top: 0, left: 0 });
  const [editingTitle, setEditingTitle] = React.useState<boolean>(false);
  const [titleDraft, setTitleDraft] = React.useState<string>('');
  const [reviewFormOpen, setReviewFormOpen] = React.useState<boolean>(false);
  const [reviewNoteDraft, setReviewNoteDraft] = React.useState<string>('');
  const [submittingReview, setSubmittingReview] = React.useState<boolean>(false);
  const contentMeasureRef = React.useRef<HTMLDivElement | null>(null);
  const addViewBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const addViewMenuRef = React.useRef<HTMLDivElement | null>(null);
  const titleInputRef = React.useRef<HTMLInputElement | null>(null);
  const titleCancelRef = React.useRef<boolean>(false);
  const titleSubmittingRef = React.useRef<boolean>(false);

  const explicitBlockTitle = (block.title ?? '').trim();

  //M 块标题进入编辑态时自动聚焦并全选文字，退出或卸载时同步通知父级。
  React.useEffect(() => {
    onTitleEditingChange(editingTitle);
    if (!editingTitle) return;

    const inputEl = titleInputRef.current;
    if (inputEl !== null) {
      inputEl.focus();
      inputEl.select();
    }
    return () => {
      onTitleEditingChange(false);
    };
  }, [editingTitle, onTitleEditingChange]);

  /** 点击块标题或 `+ 标题` 进入紧凑行内编辑态。 */
  const handleStartTitleEdit = (clickEvent: React.MouseEvent<HTMLButtonElement>): void => {
    clickEvent.stopPropagation();
    titleCancelRef.current = false;
    setTitleDraft(explicitBlockTitle);
    setEditingTitle(true);
  };

  /** 提交块标题编辑（回车或失焦立即 PATCH，与旧值一致时跳过冗余请求）。 */
  const commitTitleEdit = async (): Promise<void> => {
    if (titleCancelRef.current) {
      titleCancelRef.current = false;
      setEditingTitle(false);
      return;
    }
    if (titleSubmittingRef.current) return;

    const trimmedNext = titleDraft.trim();
    setEditingTitle(false);
    if (trimmedNext === explicitBlockTitle) return;

    titleSubmittingRef.current = true;
    try {
      await onSaveBlockTitle(block.id, trimmedNext);
    } finally {
      titleSubmittingRef.current = false;
    }
  };

  /** 处理块标题行内输入框回车保存与 Escape 取消。 */
  const handleTitleInputKeyDown = (keyboardEvent: React.KeyboardEvent<HTMLInputElement>): void => {
    keyboardEvent.stopPropagation();
    if (keyboardEvent.key === 'Escape') {
      keyboardEvent.preventDefault();
      titleCancelRef.current = true;
      setTitleDraft(explicitBlockTitle);
      setEditingTitle(false);
      return;
    }
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

    keyboardEvent.preventDefault();
    void commitTitleEdit();
  };

  const defaultViewType = blockRegistryMod.normalizeBlockType(block.type);
  const viewTypes = React.useMemo(() => blockRegistryMod.resolveBlockViewTypes(block), [block]);
  const hasMultipleViews = viewTypes.length >= 2;

  let activeView = defaultViewType;
  if (requestedView !== undefined && viewTypes.includes(requestedView)) {
    activeView = requestedView;
  }

  const rendererSpec = blockRegistryMod.resolveBlockRenderer(activeView);
  const isMarkdownView = rendererSpec.supportsMarkdownEdit;
  const rawViewPayload = blockRegistryMod.getBlockViewPayload(block, activeView);

  let markdownText = '';
  if (typeof rawViewPayload === 'string') {
    markdownText = rawViewPayload;
  }

  let structuredViewData: Record<string, unknown> | undefined;
  if (isPlainDataRecord(rawViewPayload)) {
    structuredViewData = rawViewPayload;
  }

  const viewProjectedBlock = React.useMemo<ChecklistBlock>(
    () => ({
      ...block,
      type: activeView,
      data: structuredViewData,
    }),
    [block, activeView, structuredViewData],
  );

  const missingAddableViews = React.useMemo(
    () => blockRegistryMod.ADDABLE_BLOCK_VIEWS.filter((option) => !viewTypes.includes(option.type)),
    [viewTypes],
  );

  const processedMarkdown = React.useMemo(() => {
    if (!isMarkdownView || markdownText.trim().length === 0) return '';

    return preprocessWikiLinks(markdownText);
  }, [markdownText, isMarkdownView]);

  const markdownComponents = React.useMemo<reactMarkdown.Components>(
    () => ({
      img: MarkdownAuthImg,
      a: (anchorProps) => {
        const jumpTarget = extractInternalJumpTarget(anchorProps.href);
        if (jumpTarget !== null) {
          return (
            <a
              href={anchorProps.href}
              className="chk-internal-link"
              title={`跳转到节点：${jumpTarget}`}
              onClick={(clickEvent) => {
                clickEvent.preventDefault();
                clickEvent.stopPropagation();
                onJumpToInternalItem(jumpTarget);
              }}
            >
              <span className="chk-internal-link-icon" aria-hidden="true">↗</span>
              <span>{anchorProps.children}</span>
            </a>
          );
        }
        return (
          <a href={anchorProps.href} target="_blank" rel="noopener noreferrer">
            {anchorProps.children}
          </a>
        );
      },
    }),
    [onJumpToInternalItem],
  );

  //M 监听外部点击、Escape 与滚动，自动关闭 `+ 视角` 下拉菜单。
  React.useEffect(() => {
    if (!addMenuOpen) return;

    const handleOutsideMouseDown = (mouseEvent: MouseEvent): void => {
      const targetNode = mouseEvent.target as Node | null;
      if (targetNode === null) return;
      if (addViewBtnRef.current !== null && addViewBtnRef.current.contains(targetNode)) return;
      if (addViewMenuRef.current !== null && addViewMenuRef.current.contains(targetNode)) return;

      setAddMenuOpen(false);
    };

    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;

      setAddMenuOpen(false);
    };

    const handleViewportChange = (): void => {
      setAddMenuOpen(false);
    };

    window.addEventListener('mousedown', handleOutsideMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleViewportChange, true);
    window.addEventListener('resize', handleViewportChange);
    return () => {
      window.removeEventListener('mousedown', handleOutsideMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [addMenuOpen]);

  /** 切换打开/关闭 `+ 视角` 下拉菜单，并基于按钮坐标计算防溢出定位。 */
  const handleToggleAddViewMenu = (clickEvent: React.MouseEvent<HTMLButtonElement>): void => {
    clickEvent.stopPropagation();
    if (addMenuOpen) {
      setAddMenuOpen(false);
      return;
    }
    const triggerEl = addViewBtnRef.current;
    if (triggerEl === null) return;

    const btnRect = triggerEl.getBoundingClientRect();
    const menuWidth = 148;
    const estimatedHeight = Math.max(88, missingAddableViews.length * 34 + 14);
    let nextLeft = Math.round(btnRect.right - menuWidth);
    if (nextLeft < 10) {
      nextLeft = 10;
    }
    if (nextLeft + menuWidth > window.innerWidth - 10) {
      nextLeft = Math.max(10, window.innerWidth - menuWidth - 10);
    }

    let nextTop = Math.round(btnRect.bottom + 6);
    if (nextTop + estimatedHeight > window.innerHeight - 10) {
      nextTop = Math.max(10, Math.round(btnRect.top - estimatedHeight - 6));
    }
    setAddMenuPos({ top: nextTop, left: nextLeft });
    setAddMenuOpen(true);
  };

  /** 结构化渲染器保存代理：仅写入当前激活视角 `views[activeView]`（默认视角同步写 `data` 及可选 `title`/`content`），显式绑定 `itemId` 防漂移。 */
  const handleProjectedSaveBlock = React.useCallback(
    async (targetBlockId: string, patchPayload: blockRegistryMod.BlockPatchPayload): Promise<void> => {
      let nextData: Record<string, unknown> = {};
      if (isPlainDataRecord(patchPayload.data)) {
        nextData = patchPayload.data;
      }
      await onSaveStructuredView({
        itemId,
        blockId: targetBlockId,
        activeView,
        defaultViewType,
        nextData,
        ...(patchPayload.title !== undefined && { title: patchPayload.title }),
        ...(patchPayload.content !== undefined && { content: patchPayload.content }),
      });
    },
    [activeView, defaultViewType, itemId, onSaveStructuredView],
  );

  //M 仅对 Markdown 阅读态测量自然高度，超过 360px 时触发优雅折叠/收起按钮。
  React.useLayoutEffect(() => {
    if (!isMarkdownView || isEditing) {
      setIsOverflowing(false);
      return;
    }
    const contentNode = contentMeasureRef.current;
    if (contentNode === null) return;

    const measureOverflow = (): void => {
      const naturalHeight = contentNode.scrollHeight;
      setIsOverflowing(naturalHeight > BLOCK_COLLAPSE_THRESHOLD_PX + 4);
    };
    measureOverflow();

    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      measureOverflow();
    });
    observer.observe(contentNode);
    return () => {
      observer.disconnect();
    };
  }, [markdownText, isEditing, isExpanded, isMarkdownView]);

  let cellClassName = 'chk-cell is-human';
  let roleIcon = '👤';
  if (block.authorRole === 'ai') {
    cellClassName = 'chk-cell is-ai';
    roleIcon = '🤖';
  }
  if (isSelected) {
    cellClassName = `${cellClassName} is-selected`;
  }
  if (isEditing && isMarkdownView) {
    cellClassName = `${cellClassName} is-editing`;
  }

  const shouldCollapse = isMarkdownView && !isEditing && isOverflowing && !isExpanded;
  let bodyClassName = 'chk-cell-body';
  if (shouldCollapse) {
    bodyClassName = 'chk-cell-body is-collapsed';
  }

  const isViewingNonDefault = activeView !== defaultViewType;

  /** 提交管理员对当前 AI 块的审核结论（认可 / 批注 / 打回修改）。 */
  const handleSubmitBlockReview = async (
    targetStatus: ChecklistBlockReviewStatus,
    rawNoteText: string,
  ): Promise<void> => {
    if (submittingReview) return;

    const cleanNote = rawNoteText.trim();
    setSubmittingReview(true);
    try {
      await onReviewBlock(block.id, {
        status: targetStatus,
        ...(cleanNote.length > 0 && { note: cleanNote }),
      });
      setReviewFormOpen(false);
    } finally {
      setSubmittingReview(false);
    }
  };

  /** 展开或收起 AI 块底部的批注/打回输入框。 */
  const handleToggleReviewForm = (clickEvent: React.MouseEvent<HTMLButtonElement>): void => {
    clickEvent.stopPropagation();
    if (reviewFormOpen) {
      setReviewFormOpen(false);
      return;
    }
    setReviewNoteDraft((block.review?.note ?? '').trim());
    setReviewFormOpen(true);
  };

  let reviewStatusClassName = 'chk-cell-review-status';
  let reviewStatusSummary = '';
  if (block.review !== undefined) {
    const cleanReviewNote = (block.review.note ?? '').trim();
    if (block.review.status === 'approved') {
      reviewStatusClassName = 'chk-cell-review-status is-approved';
      reviewStatusSummary = `✓ ${block.review.reviewer} 已认可`;
      if (cleanReviewNote.length > 0) {
        reviewStatusSummary = `${reviewStatusSummary}：${cleanReviewNote}`;
      }
    }
    if (block.review.status === 'changes_requested') {
      reviewStatusClassName = 'chk-cell-review-status is-changes-requested';
      reviewStatusSummary = `✎ ${block.review.reviewer} 已打回修改`;
      if (cleanReviewNote.length > 0) {
        reviewStatusSummary = `✎ ${block.review.reviewer} 打回修改：${cleanReviewNote}`;
      }
    }
    if (block.review.status === 'commented') {
      reviewStatusClassName = 'chk-cell-review-status is-commented';
      reviewStatusSummary = `💬 ${block.review.reviewer} 已批注`;
      if (cleanReviewNote.length > 0) {
        reviewStatusSummary = `💬 ${block.review.reviewer} 批注：${cleanReviewNote}`;
      }
    }
  }

  let approveBtnClassName = 'chk-cell-review-btn is-approve';
  if (block.review?.status === 'approved') {
    approveBtnClassName = 'chk-cell-review-btn is-approve is-active';
  }
  let annotateBtnClassName = 'chk-cell-review-btn is-annotate';
  if (reviewFormOpen) {
    annotateBtnClassName = 'chk-cell-review-btn is-annotate is-active';
  }

  return (
    <div className="chk-cell-slot">
      <article
        className={cellClassName}
        onClick={() => props.onSelectBlock(block.id)}
      >
        <header className="chk-cell-head">
          <div className="chk-cell-head-left">
            <div className="chk-cell-meta">
              <span className="chk-cell-author">
                <span aria-hidden="true">{roleIcon}</span>
                <span>{block.author}</span>
              </span>
              {!hasMultipleViews && (
                <span
                  className={`chk-cell-type-badge ${rendererSpec.badgeClassName}`}
                  title={`块类型：${rendererSpec.type}`}
                >
                  {rendererSpec.label}
                </span>
              )}
              <span className="chk-cell-seq">#{index + 1}</span>
              <span className="chk-cell-time">{formatCellTime(block.updatedAt)}</span>
            </div>

            <div className="chk-block-title-slot">
              {editingTitle && (
                <input
                  ref={titleInputRef}
                  type="text"
                  className="chk-block-title-input"
                  placeholder="输入块标题，回车保存…"
                  aria-label="编辑块标题"
                  value={titleDraft}
                  onClick={(clickEvent) => clickEvent.stopPropagation()}
                  onChange={(changeEvent) => setTitleDraft(changeEvent.target.value)}
                  onKeyDown={handleTitleInputKeyDown}
                  onBlur={() => {
                    void commitTitleEdit();
                  }}
                />
              )}
              {!editingTitle && explicitBlockTitle.length > 0 && (
                <button
                  type="button"
                  className="chk-block-title-btn"
                  title={`块标题：${explicitBlockTitle}（点击修改）`}
                  onClick={handleStartTitleEdit}
                >
                  <span className="chk-block-title-pin" aria-hidden="true">📌</span>
                  <span className="chk-block-title-text">{explicitBlockTitle}</span>
                </button>
              )}
              {!editingTitle && explicitBlockTitle.length === 0 && (
                <button
                  type="button"
                  className="chk-block-title-add-btn"
                  title="为本块添加标题"
                  onClick={handleStartTitleEdit}
                >
                  + 标题
                </button>
              )}
            </div>

            {hasMultipleViews && (
              <div className="chk-view-bar">
                <div className="chk-view-tabs" role="tablist" aria-label="块多视角切换">
                  {viewTypes.map((viewKey) => {
                    const tabSpec = blockRegistryMod.resolveBlockRenderer(viewKey);
                    const isTabActive = viewKey === activeView;
                    const isTabDefault = viewKey === defaultViewType;
                    let tabClassName = `chk-view-tab ${tabSpec.badgeClassName}`;
                    if (isTabActive) {
                      tabClassName = `${tabClassName} is-active`;
                    }
                    let tabTitle = `切换到「${tabSpec.label}」视角`;
                    if (isTabDefault) {
                      tabTitle = `「${tabSpec.label}」视角（默认优先展示引擎）`;
                    }
                    return (
                      <button
                        key={viewKey}
                        type="button"
                        role="tab"
                        aria-selected={isTabActive}
                        className={tabClassName}
                        title={tabTitle}
                        onClick={(clickEvent) => {
                          clickEvent.stopPropagation();
                          props.onSwitchView(block.id, viewKey);
                        }}
                      >
                        <span>{tabSpec.label}</span>
                        {isTabDefault && (
                          <span className="chk-view-default-star" aria-label="默认引擎">★</span>
                        )}
                      </button>
                    );
                  })}
                </div>
                {isViewingNonDefault && (
                  <button
                    type="button"
                    className="chk-set-default-view-btn"
                    title={`将「${rendererSpec.label}」设为该块的默认优先展示引擎`}
                    onClick={(clickEvent) => {
                      clickEvent.stopPropagation();
                      props.onSetDefaultView(block.id, activeView);
                    }}
                  >
                    设为默认
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="chk-cell-actions">
            {isMarkdownView && !isEditing && (
              <button
                type="button"
                className="chk-cell-act-btn"
                onClick={() => props.onStartEdit(block.id)}
              >
                编辑
              </button>
            )}
            {missingAddableViews.length > 0 && (
              <button
                ref={addViewBtnRef}
                type="button"
                className="chk-cell-act-btn chk-add-view-btn"
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                title="为同一块追加新的呈现视角（一信息多视角）"
                onClick={handleToggleAddViewMenu}
              >
                + 视角
              </button>
            )}
            <button
              type="button"
              className="chk-cell-act-btn"
              onClick={() => props.onInsertBelow(block.id)}
            >
              下方插块
            </button>
            <button
              type="button"
              className="chk-cell-act-btn is-danger"
              onClick={() => props.onDeleteBlock(block.id)}
            >
              删除
            </button>
          </div>
        </header>

        {addMenuOpen && missingAddableViews.length > 0 && reactDom.createPortal(
          <div
            ref={addViewMenuRef}
            className="chk-add-view-menu"
            role="menu"
            aria-label="为当前块追加新视角"
            style={{
              top: `${String(addMenuPos.top)}px`,
              left: `${String(addMenuPos.left)}px`,
            }}
          >
            <div className="chk-add-view-menu-title">追加视角到本块</div>
            {missingAddableViews.map((viewOption) => (
              <button
                key={viewOption.type}
                type="button"
                role="menuitem"
                className="chk-add-view-item"
                onClick={(clickEvent) => {
                  clickEvent.stopPropagation();
                  setAddMenuOpen(false);
                  props.onAddView(block.id, viewOption.type);
                }}
              >
                <span className={`chk-add-view-dot ${viewOption.badgeClassName}`} aria-hidden="true" />
                <span>{viewOption.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}

        {!isMarkdownView && rendererSpec.render !== undefined && (
          <div key={`${block.id}:${activeView}`} className="chk-cell-structured-body">
            {rendererSpec.render({
              block: viewProjectedBlock,
              themeMode: toBlockThemeMode(themeMode),
              autoEdit: autoEditView,
              onDirtyChange: props.onBlockDirtyChange,
              onSaveBlock: handleProjectedSaveBlock,
              onNavigateItem: onJumpToInternalItem,
            })}
          </div>
        )}

        {isMarkdownView && isEditing && (
          <blockEditorMod.TiptapBlockEditor
            key={`${block.id}:markdown`}
            blockId={block.id}
            initialMarkdown={markdownText}
            autoFocus
            editorHandleRef={props.editorHandleRef}
            onDirtyChange={props.onBlockDirtyChange}
            onAutoSave={(nextMarkdown) => props.onAutoSaveBlock(block.id, nextMarkdown)}
            onFinishEdit={(nextMarkdown) => props.onFinishEditBlock(block.id, nextMarkdown)}
          />
        )}

        {isMarkdownView && !isEditing && (
          <div
            className={bodyClassName}
            onDoubleClick={() => props.onStartEdit(block.id)}
            title="双击进入编辑"
          >
            <div ref={contentMeasureRef} className="chk-cell-md">
              {markdownText.trim().length === 0 && (
                <div className="chk-cell-placeholder">
                  双击此处开始输入 Markdown、粘贴截图或写入 [[节点双链]]…
                </div>
              )}
              {markdownText.trim().length > 0 && (
                <reactMarkdown.default
                  remarkPlugins={[remarkGfm.default]}
                  components={markdownComponents}
                  urlTransform={transformChecklistMarkdownUrl}
                >
                  {processedMarkdown}
                </reactMarkdown.default>
              )}
            </div>
            {shouldCollapse && (
              <div className="chk-cell-fade">
                <button
                  type="button"
                  className="chk-cell-expand-btn"
                  onClick={(clickEvent) => {
                    clickEvent.stopPropagation();
                    props.onToggleExpand(block.id);
                  }}
                >
                  展开全文
                </button>
              </div>
            )}
            {isOverflowing && isExpanded && (
              <div className="chk-cell-collapse-bar">
                <button
                  type="button"
                  className="chk-cell-expand-btn"
                  onClick={(clickEvent) => {
                    clickEvent.stopPropagation();
                    props.onToggleExpand(block.id);
                  }}
                >
                  收起
                </button>
              </div>
            )}
          </div>
        )}

        {block.authorRole === 'ai' && (
          <footer
            className="chk-cell-review-wrap"
            onClick={(clickEvent) => clickEvent.stopPropagation()}
          >
            <div className="chk-cell-review-bar">
              <div className="chk-cell-review-left">
                {block.review !== undefined && (
                  <span className={reviewStatusClassName}>
                    <span className="chk-cell-review-text">{reviewStatusSummary}</span>
                    <span className="chk-cell-review-time">{formatCellTime(block.review.reviewedAt)}</span>
                  </span>
                )}
                {block.review === undefined && (
                  <span className="chk-cell-review-idle">AI 产出待审核</span>
                )}
              </div>

              <div className="chk-cell-review-actions">
                <button
                  type="button"
                  className={approveBtnClassName}
                  disabled={submittingReview}
                  title="标记认可该 AI 块产出"
                  onClick={(clickEvent) => {
                    clickEvent.stopPropagation();
                    void handleSubmitBlockReview('approved', '');
                  }}
                >
                  ✓ 认可
                </button>
                <button
                  type="button"
                  className={annotateBtnClassName}
                  disabled={submittingReview}
                  aria-expanded={reviewFormOpen}
                  title="写审核批注或打回让 AI 按要求修改"
                  onClick={handleToggleReviewForm}
                >
                  ✎ 批注/打回
                </button>
              </div>
            </div>

            {reviewFormOpen && (
              <div className="chk-cell-review-composer">
                <input
                  type="text"
                  className="chk-cell-review-input"
                  placeholder="输入给 AI 的审核批注或修改要求…"
                  value={reviewNoteDraft}
                  disabled={submittingReview}
                  autoFocus
                  onChange={(changeEvent) => setReviewNoteDraft(changeEvent.target.value)}
                  onKeyDown={(keyboardEvent) => {
                    if (keyboardEvent.key === 'Escape') {
                      keyboardEvent.preventDefault();
                      setReviewFormOpen(false);
                    }
                  }}
                />
                <button
                  type="button"
                  className="chk-cell-review-submit is-comment"
                  disabled={submittingReview}
                  onClick={() => {
                    void handleSubmitBlockReview('commented', reviewNoteDraft);
                  }}
                >
                  仅批注
                </button>
                <button
                  type="button"
                  className="chk-cell-review-submit is-reject"
                  disabled={submittingReview}
                  onClick={() => {
                    void handleSubmitBlockReview('changes_requested', reviewNoteDraft);
                  }}
                >
                  打回让 AI 重改
                </button>
                <button
                  type="button"
                  className="chk-cell-review-cancel"
                  disabled={submittingReview}
                  onClick={() => setReviewFormOpen(false)}
                >
                  取消
                </button>
              </div>
            )}
          </footer>
        )}
      </article>
    </div>
  );
}

/**
 * 积木清单根应用组件：两栏子任务树 + 拖拽分栏 + 账号身份 + 单行标签栏 + Jupyter 块流 + 聚光灯引导。
 * @returns React 渲染元素。
 */
function ChecklistApp(): React.JSX.Element {
  const [themeMode, setThemeMode] = React.useState<ThemeMode>(() => readStoredTheme());
  const [needsLogin, setNeedsLoginState] = React.useState<boolean>(false);
  const [loginUsername, setLoginUsername] = React.useState<string>('');
  const [loginPassword, setLoginPassword] = React.useState<string>('');
  const [loginError, setLoginError] = React.useState<string>('');
  const [loginPending, setLoginPending] = React.useState<boolean>(false);

  const [currentUser, setCurrentUser] = React.useState<AuthUserInfo | null>(null);
  const [localDisplayNameOverride, setLocalDisplayNameOverride] = React.useState<string>(
    () => readLocalDisplayNameOverride(),
  );
  const [accountPopoverOpen, setAccountPopoverOpen] = React.useState<boolean>(false);
  const [displayNameDraft, setDisplayNameDraft] = React.useState<string>('');
  const [savingDisplayName, setSavingDisplayName] = React.useState<boolean>(false);
  const [accountNoticeText, setAccountNoticeText] = React.useState<string>('');
  const [accountNoticeIsError, setAccountNoticeIsError] = React.useState<boolean>(false);

  const [guideOpen, setGuideOpen] = React.useState<boolean>(false);
  const [workerTokensOpen, setWorkerTokensOpen] = React.useState<boolean>(false);
  const [workerTokensInitialTab, setWorkerTokensInitialTab] = React.useState<
    workerTokensMod.WorkerTokensModalTab
  >('tokens');

  const [items, setItems] = React.useState<ChecklistItem[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [loadError, setLoadError] = React.useState<string>('');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [hydratingItemId, setHydratingItemId] = React.useState<string | null>(null);
  const [hydrateErrorItemId, setHydrateErrorItemId] = React.useState<string | null>(null);
  const [hydrateErrorText, setHydrateErrorText] = React.useState<string>('');
  const [mobileView, setMobileView] = React.useState<MobileView>('list');

  const [collapsedIds, setCollapsedIds] = React.useState<ReadonlySet<string>>(() => readStoredCollapsedIds());
  const [inlineSubtaskParentId, setInlineSubtaskParentId] = React.useState<string | null>(null);
  const [inlineSubtaskDraft, setInlineSubtaskDraft] = React.useState<string>('');
  const [creatingSubtask, setCreatingSubtask] = React.useState<boolean>(false);

  const [detailSubtaskOpen, setDetailSubtaskOpen] = React.useState<boolean>(false);
  const [detailSubtaskDraft, setDetailSubtaskDraft] = React.useState<string>('');

  const [quickTitle, setQuickTitle] = React.useState<string>('');
  const [creating, setCreating] = React.useState<boolean>(false);

  const [draftTitle, setDraftTitle] = React.useState<string>('');
  const [tagDraft, setTagDraft] = React.useState<string>('');
  const [saveStatusText, setSaveStatusText] = React.useState<string>('');
  const [saveIsError, setSaveIsError] = React.useState<boolean>(false);

  const [selectedBlockId, setSelectedBlockId] = React.useState<string | null>(null);
  const [editingBlockId, setEditingBlockId] = React.useState<string | null>(null);
  const [activeViewByBlockId, setActiveViewByBlockId] = React.useState<Record<string, string>>({});
  const [autoEditViewKey, setAutoEditViewKey] = React.useState<string | null>(null);
  const [copiedItemId, setCopiedItemId] = React.useState<boolean>(false);
  const [toggledBlockIds, setToggledBlockIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [navHistory, setNavHistory] = React.useState<string[]>([]);
  const [addingBlock, setAddingBlock] = React.useState<boolean>(false);
  const [sidebarWidth, setSidebarWidth] = React.useState<number>(() => readStoredSidebarWidth());
  const [isResizingSplit, setIsResizingSplit] = React.useState<boolean>(false);

  const [topVisibleBlockIndex, setTopVisibleBlockIndex] = React.useState<number>(0);
  const [stickyBarVisible, setStickyBarVisible] = React.useState<boolean>(false);
  const [stickyOutlineOpen, setStickyOutlineOpen] = React.useState<boolean>(false);
  const [virtuosoScroller, setVirtuosoScroller] = React.useState<HTMLElement | null>(null);
  const [manualSyncing, setManualSyncing] = React.useState<boolean>(false);
  const [syncNoticeText, setSyncNoticeText] = React.useState<string>('');
  const [syncNoticeIsError, setSyncNoticeIsError] = React.useState<boolean>(false);

  const [confirmDialog, setConfirmDialog] = React.useState<ConfirmDialogState | null>(null);
  const [confirmDialogPending, setConfirmDialogPending] = React.useState<boolean>(false);

  const [kbPickerOpen, setKbPickerOpen] = React.useState<boolean>(false);
  const [kbPickerLoading, setKbPickerLoading] = React.useState<boolean>(false);
  const [kbPickerDocs, setKbPickerDocs] = React.useState<readonly KnowledgeDocPickerItem[]>([]);
  const [kbPickerDegraded, setKbPickerDegraded] = React.useState<boolean>(false);
  const [kbPickerDegradedReason, setKbPickerDegradedReason] = React.useState<string>('');
  const [kbPickerManualMode, setKbPickerManualMode] = React.useState<boolean>(false);
  const [kbPickerSearch, setKbPickerSearch] = React.useState<string>('');
  const [kbPickerSelectedDocId, setKbPickerSelectedDocId] = React.useState<string>('');
  const [kbPickerManualDocId, setKbPickerManualDocId] = React.useState<string>('');
  const [kbPickerManualTitle, setKbPickerManualTitle] = React.useState<string>('');
  const [kbPickerAnchor, setKbPickerAnchor] = React.useState<string>('');
  const [kbPickerNote, setKbPickerNote] = React.useState<string>('');
  const [kbPickerError, setKbPickerError] = React.useState<string>('');
  const [kbPickerSubmitting, setKbPickerSubmitting] = React.useState<boolean>(false);

  const [draggingItemId, setDraggingItemId] = React.useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = React.useState<TreeDropIndicator | null>(null);
  const [isRootDropZoneActive, setIsRootDropZoneActive] = React.useState<boolean>(false);

  const [navOpen, setNavOpen] = React.useState<boolean>(() => navRailMod.readStoredNavOpen());
  const [mobileNavOpen, setMobileNavOpen] = React.useState<boolean>(false);
  const [smartView, setSmartView] = React.useState<navRailMod.SmartViewId>(
    navRailMod.DEFAULT_CHECKLIST_SMART_VIEW,
  );
  const [selectedTags, setSelectedTags] = React.useState<string[]>([]);
  const [searchQuery, setSearchQuery] = React.useState<string>('');
  const [serverSearchState, setServerSearchState] = React.useState<ServerChecklistSearchState | null>(null);
  const [activeSavedViewId, setActiveSavedViewId] = React.useState<string | null>(null);
  const [savedViews, setSavedViews] = React.useState<navRailMod.SavedVirtualView[]>(
    () => navRailMod.readStoredSavedViews(),
  );
  const [nowTickMs, setNowTickMs] = React.useState<number>(() => Date.now());
  const [releasingClaimId, setReleasingClaimId] = React.useState<string | null>(null);

  const [pageMode, setPageMode] = React.useState<ChecklistPageMode>(() => readUrlPageMode());
  const [layoutMode, setLayoutMode] = React.useState<topicModelMod.ChecklistLayoutMode>(
    () => readInitialLayoutMode(),
  );
  const [topicGroupingMode, setTopicGroupingMode] = React.useState<topicModelMod.TopicGroupingMode>(
    () => readStoredTopicGroupingMode(),
  );
  const [topicSearchQuery, setTopicSearchQuery] = React.useState<string>('');
  const [activeTopicId, setActiveTopicId] = React.useState<string | null>(null);
  const [activeTopicSnapshot, setActiveTopicSnapshot] = React.useState<topicModelMod.TopicBlockSummary | null>(null);
  const [focusedTopicTagModalOpen, setFocusedTopicTagModalOpen] = React.useState<boolean>(false);
  const [savingFocusedTopicTags, setSavingFocusedTopicTags] = React.useState<boolean>(false);
  const [focusDecisionId, setFocusDecisionId] = React.useState<string | null>(() => readUrlDecisionCardId());
  const [decisions, setDecisions] = React.useState<decisionCenterMod.DecisionCardRecord[]>([]);
  const [decisionPendingCount, setDecisionPendingCount] = React.useState<number>(0);
  const [decisionResolvedCount, setDecisionResolvedCount] = React.useState<number>(0);
  const [decisionsLoading, setDecisionsLoading] = React.useState<boolean>(false);
  const [decisionsError, setDecisionsError] = React.useState<string>('');

  const [dispatchTarget, setDispatchTarget] = React.useState<string>('');
  const [dispatchMessage, setDispatchMessage] = React.useState<string>('');
  const [dispatchingItem, setDispatchingItem] = React.useState<boolean>(false);
  const [relayWorkers, setRelayWorkers] = React.useState<RelayWorkerRecord[]>([]);

  const navOpenRef = React.useRef<boolean>(navOpen);
  navOpenRef.current = navOpen;

  const smartViewRef = React.useRef<navRailMod.SmartViewId>(smartView);
  smartViewRef.current = smartView;

  const layoutModeRef = React.useRef<topicModelMod.ChecklistLayoutMode>(layoutMode);
  layoutModeRef.current = layoutMode;

  const activeTopicIdRef = React.useRef<string | null>(activeTopicId);
  activeTopicIdRef.current = activeTopicId;

  const sidebarWidthRef = React.useRef<number>(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  const itemsRef = React.useRef<ChecklistItem[]>(items);
  itemsRef.current = items;

  const confirmDialogPendingRef = React.useRef<boolean>(confirmDialogPending);
  confirmDialogPendingRef.current = confirmDialogPending;

  const draggingItemIdRef = React.useRef<string | null>(draggingItemId);
  draggingItemIdRef.current = draggingItemId;

  const editingBlockIdRef = React.useRef<string | null>(editingBlockId);
  editingBlockIdRef.current = editingBlockId;

  const needsLoginRef = React.useRef<boolean>(needsLogin);
  needsLoginRef.current = needsLogin;

  const sidebarListRef = React.useRef<HTMLDivElement | null>(null);
  const copyIdTimerRef = React.useRef<number | null>(null);
  const syncNoticeTimerRef = React.useRef<number | null>(null);
  const accountPopoverRef = React.useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = React.useRef<HTMLButtonElement | null>(null);
  const stickyOutlineTriggerRef = React.useRef<HTMLButtonElement | null>(null);
  const stickyOutlinePopoverRef = React.useRef<HTMLDivElement | null>(null);
  const creatingSubtaskRef = React.useRef<boolean>(false);
  const knownRevisionRef = React.useRef<string | null>(null);
  const syncingDataRef = React.useRef<boolean>(false);
  const editingBlockTitleRef = React.useRef<boolean>(false);
  const itemsSummaryEtagRef = React.useRef<string | null>(null);
  const inflightHydrateMapRef = React.useRef<Map<string, Promise<ChecklistItem | undefined>>>(new Map());
  const hydrateSeqByItemRef = React.useRef<Map<string, number>>(new Map());
  const globalHydrateSeqRef = React.useRef<number>(0);
  const authSessionEpochRef = React.useRef<number>(0);
  const searchRequestSeqRef = React.useRef<number>(0);
  const searchAbortControllerRef = React.useRef<AbortController | null>(null);
  const kbPickerRequestSeqRef = React.useRef<number>(0);
  const kbPickerAbortControllerRef = React.useRef<AbortController | null>(null);

  /** 统一更新登录门户状态并维护认证会话代际号：切回登出/401 态时递增代际并清空摘要 ETag、在途详情与搜索缓存，阻断旧会话响应回写。 */
  const setNeedsLogin = React.useCallback((nextNeedsLogin: boolean): void => {
    if (nextNeedsLogin) {
      authSessionEpochRef.current += 1;
      searchRequestSeqRef.current += 1;
      searchAbortControllerRef.current?.abort();
      searchAbortControllerRef.current = null;
      kbPickerRequestSeqRef.current += 1;
      kbPickerAbortControllerRef.current?.abort();
      kbPickerAbortControllerRef.current = null;
      needsLoginRef.current = true;
      itemsSummaryEtagRef.current = null;
      inflightHydrateMapRef.current.clear();
      hydrateSeqByItemRef.current.clear();
      setServerSearchState(null);
      setHydratingItemId(null);
      setKbPickerOpen(false);
    }
    if (!nextNeedsLogin) {
      needsLoginRef.current = false;
    }
    setNeedsLoginState(nextNeedsLogin);
  }, []);

  /** 清理同步提示定时器。 */
  const clearSyncNoticeTimer = React.useCallback((): void => {
    if (syncNoticeTimerRef.current !== null) {
      window.clearTimeout(syncNoticeTimerRef.current);
      syncNoticeTimerRef.current = null;
    }
  }, []);

  /** 展示短暂轻提示并在 2.4 秒后自动淡出。 */
  const showSyncNotice = React.useCallback(
    (message: string, isError = false): void => {
      clearSyncNoticeTimer();
      setSyncNoticeIsError(isError);
      setSyncNoticeText(message);
      syncNoticeTimerRef.current = window.setTimeout(() => {
        syncNoticeTimerRef.current = null;
        setSyncNoticeText('');
        setSyncNoticeIsError(false);
      }, 2_400);
    },
    [clearSyncNoticeTimer],
  );

  /** 清理任务 ID 复制提示恢复定时器。 */
  const clearCopyIdTimer = React.useCallback((): void => {
    if (copyIdTimerRef.current !== null) {
      window.clearTimeout(copyIdTimerRef.current);
      copyIdTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    return () => {
      clearCopyIdTimer();
      clearSyncNoticeTimer();
    };
  }, [clearCopyIdTimer, clearSyncNoticeTimer]);

  /** 复制当前任务 ID 到剪贴板并短暂提示 1.5 秒。 */
  const handleCopySelectedId = React.useCallback(
    async (itemId: string): Promise<void> => {
      let copiedOk = false;
      try {
        if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(itemId);
          copiedOk = true;
        }
      } catch {
        copiedOk = false;
      }

      if (!copiedOk) {
        try {
          const fallbackInput = document.createElement('textarea');
          fallbackInput.value = itemId;
          fallbackInput.setAttribute('readonly', 'true');
          fallbackInput.style.position = 'fixed';
          fallbackInput.style.opacity = '0';
          document.body.appendChild(fallbackInput);
          fallbackInput.select();
          document.execCommand('copy');
          document.body.removeChild(fallbackInput);
          copiedOk = true;
        } catch {
          copiedOk = false;
        }
      }
      if (!copiedOk) return;

      setCopiedItemId(true);
      clearCopyIdTimer();
      copyIdTimerRef.current = window.setTimeout(() => {
        copyIdTimerRef.current = null;
        setCopiedItemId(false);
      }, 1_500);
    },
    [clearCopyIdTimer],
  );

  const currentAuthorName = React.useMemo(
    () => resolveCurrentAuthorName(currentUser, localDisplayNameOverride),
    [currentUser, localDisplayNameOverride],
  );

  /** 开始鼠标拖动左右分栏分隔线。 */
  const handleSplitPointerDown = React.useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;

    event.preventDefault();
    const startClientX = event.clientX;
    const startWidth = sidebarWidthRef.current;
    setIsResizingSplit(true);

    const handleMove = (moveEvent: PointerEvent): void => {
      const nextWidth = clampSidebarWidth(
        startWidth + (moveEvent.clientX - startClientX),
        navOpenRef.current,
      );
      sidebarWidthRef.current = nextWidth;
      setSidebarWidth(nextWidth);
    };

    const handleUp = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      setIsResizingSplit(false);
      writeStoredSidebarWidth(sidebarWidthRef.current);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
  }, []);

  /** 双击分隔线恢复默认左栏宽度。 */
  const handleSplitDoubleClick = React.useCallback((): void => {
    const resetWidth = clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, navOpenRef.current);
    sidebarWidthRef.current = resetWidth;
    setSidebarWidth(resetWidth);
    writeStoredSidebarWidth(resetWidth);
  }, []);

  //M 数据更新与定时刷新 nowTickMs，确保 AI 占坑租约与「最近 24 小时」计数实时准确。
  React.useEffect(() => {
    setNowTickMs(Date.now());
  }, [items]);

  React.useEffect(() => {
    const intervalId = window.setInterval(() => {
      setNowTickMs(Date.now());
    }, 30_000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, []);

  //M 当存在活跃抢标（bidding）或票选（voting）任务时启用 1 秒高频节拍，保证剩余秒数平滑倒计时。
  const hasActiveAuction = React.useMemo(() => {
    for (const record of items) {
      if (record.auction === undefined) continue;
      if (record.auction.status === 'bidding' || record.auction.status === 'voting') {
        return true;
      }
    }
    return false;
  }, [items]);

  React.useEffect(() => {
    if (!hasActiveAuction) return;

    const tickIntervalId = window.setInterval(() => {
      setNowTickMs(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(tickIntervalId);
    };
  }, [hasActiveAuction]);

  const selectedIdRef = React.useRef<string | null>(null);
  const draftTitleRef = React.useRef<string>('');
  const titleDirtyRef = React.useRef<boolean>(false);
  const blockDirtyRef = React.useRef<boolean>(false);
  const savingRef = React.useRef<boolean>(false);
  const titleTimerRef = React.useRef<number | null>(null);
  const knownVersionRef = React.useRef<string | null>(null);
  const activeBlockEditorRef = React.useRef<blockEditorMod.TiptapBlockEditorHandle | null>(null);
  const virtuosoRef = React.useRef<virtuoso.VirtuosoHandle | null>(null);

  const itemByIdMap = React.useMemo(() => {
    const map = new Map<string, ChecklistItem>();
    for (const record of items) {
      map.set(record.id, record);
    }
    return map;
  }, [items]);

  const itemByIdMapRef = React.useRef<ReadonlyMap<string, ChecklistItem>>(itemByIdMap);
  itemByIdMapRef.current = itemByIdMap;

  const activeServerSearch = React.useMemo((): ServerChecklistSearchState | null => {
    const trimmedQuery = searchQuery.trim();
    if (trimmedQuery.length === 0 || serverSearchState === null) return null;
    if (serverSearchState.query !== trimmedQuery) return null;

    return serverSearchState;
  }, [searchQuery, serverSearchState]);

  const itemsForFilter = React.useMemo((): readonly ChecklistItem[] => {
    if (activeServerSearch === null) return items;

    const remoteById = new Map<string, ChecklistItem>();
    for (const remoteItem of activeServerSearch.items) {
      remoteById.set(remoteItem.id, remoteItem);
    }

    const existingIdSet = new Set<string>();
    let hasSnippetOverride = false;
    const mergedExisting: ChecklistItem[] = [];
    for (const record of items) {
      existingIdSet.add(record.id);
      const remoteMatch = remoteById.get(record.id);
      if (
        remoteMatch !== undefined
        && remoteMatch.matchedSnippet !== undefined
        && remoteMatch.matchedSnippet.trim().length > 0
      ) {
        hasSnippetOverride = true;
        mergedExisting.push({
          ...record,
          matchedSnippet: remoteMatch.matchedSnippet,
        });
        continue;
      }
      mergedExisting.push(record);
    }

    const remoteExtraItems: ChecklistItem[] = [];
    for (const remoteItem of activeServerSearch.items) {
      if (!existingIdSet.has(remoteItem.id)) {
        remoteExtraItems.push(remoteItem);
      }
    }
    if (remoteExtraItems.length === 0 && !hasSnippetOverride) return items;
    if (remoteExtraItems.length === 0) return mergedExisting;

    return sortChecklistRecords([...mergedExisting, ...remoteExtraItems]);
  }, [items, activeServerSearch]);

  const searchIndex = React.useMemo(
    () => navRailMod.buildChecklistSearchIndex(itemsForFilter),
    [itemsForFilter],
  );

  const smartViewCounts = React.useMemo(
    () => navRailMod.computeSmartViewCounts(items, nowTickMs),
    [items, nowTickMs],
  );

  const tagFacets = React.useMemo(
    () => navRailMod.computeTagFacets(items),
    [items],
  );

  //M C9：仅在主题块总览或存在聚焦主题横幅时计算 buildTopicBlocks，树形清单下零冗余重算。
  const needTopicBlocks = layoutMode === 'topics' || activeTopicId !== null;
  const needTopicOverview = layoutMode === 'topics' && activeTopicId === null;

  const allTopicBlocks = React.useMemo((): readonly topicModelMod.TopicBlockSummary[] => {
    if (!needTopicBlocks) return EMPTY_TOPIC_BLOCKS;

    return topicModelMod.buildTopicBlocks({
      items,
      customTopics: savedViews,
      groupingMode: topicGroupingMode,
      nowMs: nowTickMs,
    });
  }, [needTopicBlocks, items, savedViews, topicGroupingMode, nowTickMs]);

  const filteredTopicBlocks = React.useMemo((): readonly topicModelMod.TopicBlockSummary[] => {
    if (!needTopicOverview) return EMPTY_TOPIC_BLOCKS;

    return topicModelMod.filterTopicBlocks(allTopicBlocks, topicSearchQuery, itemByIdMap);
  }, [needTopicOverview, allTopicBlocks, topicSearchQuery, itemByIdMap]);

  const topicOverviewStats = React.useMemo((): topicModelMod.TopicOverviewStats => {
    if (!needTopicOverview) return EMPTY_TOPIC_OVERVIEW_STATS;

    return topicModelMod.computeTopicOverviewStats(items, filteredTopicBlocks, nowTickMs);
  }, [needTopicOverview, items, filteredTopicBlocks, nowTickMs]);

  const activeTopicScope = React.useMemo((): topicModelMod.TopicBlockSummary | null => {
    if (activeTopicId === null) return null;

    const liveMatched = allTopicBlocks.find((block) => block.id === activeTopicId);
    if (liveMatched !== undefined) return liveMatched;

    //G C7：若聚焦的顶层根任务已被删除或降级为子节点（或自定义主题已删除），立即返回 null，杜绝僵尸横幅与死父节点新建。
    if (activeTopicSnapshot !== null) {
      if (activeTopicSnapshot.kind === 'root_tree' && activeTopicSnapshot.rootItemId !== undefined) {
        const rootRecord = itemByIdMap.get(activeTopicSnapshot.rootItemId);
        if (rootRecord === undefined) return null;
        const rawParentId = rootRecord.parentId ?? null;
        if (
          rawParentId !== null
          && rawParentId.trim().length > 0
          && rawParentId !== rootRecord.id
          && itemByIdMap.has(rawParentId)
        ) {
          return null;
        }
      }
      if (activeTopicSnapshot.kind === 'custom_tag' && activeTopicSnapshot.savedViewId !== undefined) {
        if (!savedViews.some((entry) => entry.id === activeTopicSnapshot.savedViewId)) {
          return null;
        }
      }
    }

    return activeTopicSnapshot;
  }, [activeTopicId, allTopicBlocks, activeTopicSnapshot, itemByIdMap, savedViews]);

  const activeTopicScopeIds = React.useMemo((): ReadonlySet<string> | null => {
    if (activeTopicScope === null) return null;

    return topicModelMod.getTopicScopeItemIds(activeTopicScope, itemsForFilter);
  }, [activeTopicScope, itemsForFilter]);

  const scopedItemsForTree = React.useMemo((): readonly ChecklistItem[] => {
    if (activeTopicScopeIds === null) return itemsForFilter;

    return itemsForFilter.filter((record) => activeTopicScopeIds.has(record.id));
  }, [itemsForFilter, activeTopicScopeIds]);

  const scopedSmartViewCounts = React.useMemo(
    () => navRailMod.computeSmartViewCounts(scopedItemsForTree, nowTickMs),
    [scopedItemsForTree, nowTickMs],
  );

  const filterMatch = React.useMemo(
    () =>
      navRailMod.evaluateChecklistFilter({
        items: scopedItemsForTree,
        smartView,
        selectedTags,
        searchQuery,
        nowMs: nowTickMs,
        searchIndex,
        extraSearchMatchedIds: activeServerSearch?.matchedIds,
      }),
    [scopedItemsForTree, smartView, selectedTags, searchQuery, nowTickMs, searchIndex, activeServerSearch],
  );

  const visibleTreeNodes = React.useMemo(
    () => buildVisibleTreeNodes(scopedItemsForTree, collapsedIds, filterMatch),
    [scopedItemsForTree, collapsedIds, filterMatch],
  );

  //M 搜索词非空时先即时本地筛选，220ms 防抖后静默请求服务端全文摘要搜索补全深层块正文命中（带会话代际与请求序号防竞态）。
  React.useEffect(() => {
    const trimmedQuery = searchQuery.trim();
    if (trimmedQuery.length === 0 || needsLogin) {
      searchRequestSeqRef.current += 1;
      searchAbortControllerRef.current?.abort();
      searchAbortControllerRef.current = null;
      setServerSearchState(null);
      return;
    }

    const requestEpoch = authSessionEpochRef.current;
    const requestSeq = searchRequestSeqRef.current + 1;
    searchRequestSeqRef.current = requestSeq;
    searchAbortControllerRef.current?.abort();
    searchAbortControllerRef.current = null;

    const debounceTimerId = window.setTimeout(() => {
      if (
        authSessionEpochRef.current !== requestEpoch
        || needsLoginRef.current
        || searchRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      const controller = new AbortController();
      searchAbortControllerRef.current = controller;
      void (async (): Promise<void> => {
        try {
          const searchResult = await fetchChecklistServerSearch({
            query: trimmedQuery,
            signal: controller.signal,
          });
          if (
            authSessionEpochRef.current !== requestEpoch
            || needsLoginRef.current
            || searchRequestSeqRef.current !== requestSeq
          ) {
            return;
          }
          setServerSearchState({
            query: trimmedQuery,
            matchedIds: searchResult.matchedIds,
            items: searchResult.items,
          });
        } catch (thrownError: unknown) {
          if (thrownError instanceof DOMException && thrownError.name === 'AbortError') return;
          if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
            if (authSessionEpochRef.current === requestEpoch) {
              setNeedsLogin(true);
            }
            return;
          }
          //G 静默检索失败时保留既有本地筛选结果，不打断用户输入。
        } finally {
          if (searchAbortControllerRef.current === controller) {
            searchAbortControllerRef.current = null;
          }
        }
      })();
    }, SERVER_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(debounceTimerId);
      searchAbortControllerRef.current?.abort();
      searchAbortControllerRef.current = null;
    };
  }, [searchQuery, needsLogin, setNeedsLogin]);

  /** 桌面端折叠/展开最左侧筛选栏，移动端 <768px 切换轻抽屉覆层。 */
  const handleToggleNavRail = React.useCallback((): void => {
    if (window.innerWidth < 768) {
      setMobileNavOpen((prev) => !prev);
      return;
    }
    setNavOpen((prev) => {
      const nextOpen = !prev;
      navOpenRef.current = nextOpen;
      navRailMod.writeStoredNavOpen(nextOpen);
      const clampedWidth = clampSidebarWidth(sidebarWidthRef.current, nextOpen);
      if (clampedWidth !== sidebarWidthRef.current) {
        sidebarWidthRef.current = clampedWidth;
        setSidebarWidth(clampedWidth);
      }
      return nextOpen;
    });
  }, []);

  /** 关闭移动端筛选抽屉。 */
  const handleCloseMobileNavDrawer = React.useCallback((): void => {
    setMobileNavOpen(false);
  }, []);

  /** 切换内置 6 大虚拟目录（移动端选中后自动关闭抽屉）。 */
  const handleSelectSmartView = React.useCallback((nextView: navRailMod.SmartViewId): void => {
    setSmartView(nextView);
    setActiveSavedViewId(null);
    setMobileNavOpen(false);
  }, []);

  /** 应用自定义虚拟目录预设条件（移动端选中后自动关闭抽屉）。 */
  const handleApplySavedView = React.useCallback((savedView: navRailMod.SavedVirtualView): void => {
    setSmartView(savedView.smartView ?? 'all');
    setSelectedTags([...(savedView.tags ?? [])]);
    setSearchQuery(savedView.searchQuery ?? '');
    setActiveSavedViewId(savedView.id);
    setMobileNavOpen(false);
  }, []);

  /** 更新顶部实时关键词搜索内容。 */
  const handleSearchQueryChange = React.useCallback((nextQuery: string): void => {
    setSearchQuery(nextQuery);
    setActiveSavedViewId(null);
  }, []);

  /** 切换多选标签筛选云中的单个标签（AND 组合）。 */
  const handleToggleFilterTag = React.useCallback((tagName: string): void => {
    const cleaned = navRailMod.normalizeChecklistTag(tagName);
    if (cleaned.length === 0) return;

    setActiveSavedViewId(null);
    setSelectedTags((prevTags) => {
      if (prevTags.includes(cleaned)) {
        return prevTags.filter((entry) => entry !== cleaned);
      }
      return [...prevTags, cleaned];
    });
  }, []);

  /** 一键清空额外筛选条件，恢复默认未完成优先视图。 */
  const handleClearAllFilters = React.useCallback((): void => {
    setSmartView(navRailMod.DEFAULT_CHECKLIST_SMART_VIEW);
    setSelectedTags([]);
    setSearchQuery('');
    setActiveSavedViewId(null);
  }, []);

  /** 将当前生效的筛选条件保存为新的自定义虚拟目录并持久化。 */
  const handleSaveCurrentView = React.useCallback(
    (viewName: string): void => {
      const cleanName = viewName.trim();
      if (cleanName.length === 0) return;

      let viewSmart: navRailMod.SmartViewId | undefined;
      if (smartView !== 'all') {
        viewSmart = smartView;
      }
      let viewTags: string[] | undefined;
      if (selectedTags.length > 0) {
        viewTags = [...selectedTags];
      }
      let viewQuery: string | undefined;
      const trimmedSearch = searchQuery.trim();
      if (trimmedSearch.length > 0) {
        viewQuery = trimmedSearch;
      }
      const createdView: navRailMod.SavedVirtualView = {
        id: `view_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        smartView: viewSmart,
        tags: viewTags,
        searchQuery: viewQuery,
      };
      setSavedViews((prevViews) => {
        const nextViews = [...prevViews, createdView];
        navRailMod.writeStoredSavedViews(nextViews);
        return nextViews;
      });
      setActiveSavedViewId(createdView.id);
      showSyncNotice(`已保存虚拟目录「${cleanName}」`);
    },
    [smartView, selectedTags, searchQuery, showSyncNotice],
  );

  /** 删除指定自定义虚拟目录并同步持久化。 */
  const handleDeleteSavedView = React.useCallback((viewId: string): void => {
    setSavedViews((prevViews) => {
      const nextViews = prevViews.filter((entry) => entry.id !== viewId);
      navRailMod.writeStoredSavedViews(nextViews);
      return nextViews;
    });
    setActiveSavedViewId((prevId) => {
      if (prevId === viewId) return null;

      return prevId;
    });
  }, []);

  const collapsibleParentIds = React.useMemo(
    () => collectCollapsibleParentIds(items),
    [items],
  );

  const isBossAdminUser = currentUser !== null && currentUser.role === 'boss_admin';

  const topLevelRootOptions = React.useMemo((): workerTokensMod.ChecklistRootOption[] => {
    const topLevelRecords = items.filter(
      (record) => record.parentId === null || record.parentId === undefined || record.parentId.trim().length === 0,
    );
    return sortChecklistRecords(topLevelRecords).map((record) => ({
      id: record.id,
      title: record.title,
    }));
  }, [items]);

  const hasAnyCollapsedNode = React.useMemo(() => {
    for (const parentId of collapsibleParentIds) {
      if (collapsedIds.has(parentId)) return true;
    }
    return false;
  }, [collapsibleParentIds, collapsedIds]);

  const selectedItem = React.useMemo(() => {
    if (selectedId === null) return undefined;

    return itemsForFilter.find((record) => record.id === selectedId);
  }, [itemsForFilter, selectedId]);

  const ancestorChain = React.useMemo(
    () => buildAncestorChain(selectedItem, itemsForFilter),
    [selectedItem, itemsForFilter],
  );

  /** 递增指定条目的详情拉取序号，使此前尚未返回的旧 `GET /items/:id` 响应自动失效。 */
  const bumpHydrateSeqForItem = React.useCallback((itemId: string): number => {
    globalHydrateSeqRef.current += 1;
    const nextSeq = globalHydrateSeqRef.current;
    hydrateSeqByItemRef.current.set(itemId, nextSeq);
    return nextSeq;
  }, []);

  /** 用服务端返回的最新清单项替换列表中的旧条目并保持排序一致（写入时同步递增条目序号防在途 GET 逆向覆盖）。 */
  const upsertItemInList = React.useCallback(
    (
      updatedRecord: RawChecklistApiItem,
      upsertOptions?: { readonly skipHydrateSeqBump?: boolean },
    ): void => {
      const normalizedRecord = normalizeChecklistItemFromApi(updatedRecord);
      if (upsertOptions?.skipHydrateSeqBump !== true) {
        bumpHydrateSeqForItem(normalizedRecord.id);
        inflightHydrateMapRef.current.delete(normalizedRecord.id);
      }
      setItems((prevItems) => {
        let replacedFound = false;
        const mapped = prevItems.map((record) => {
          if (record.id === normalizedRecord.id) {
            replacedFound = true;
            return normalizedRecord;
          }
          return record;
        });
        if (!replacedFound) {
          mapped.unshift(normalizedRecord);
        }
        return sortChecklistRecords(mapped);
      });
      if (normalizedRecord._summaryOnly !== true) {
        setHydratingItemId((prevHydratingId) => {
          if (prevHydratingId === normalizedRecord.id) return null;

          return prevHydratingId;
        });
        setHydrateErrorItemId((prevErrId) => {
          if (prevErrId === normalizedRecord.id) {
            setHydrateErrorText('');
            return null;
          }
          return prevErrId;
        });
      }
    },
    [bumpHydrateSeqForItem],
  );

  /**
   * 按需从 `GET /api/checklist/items/:id` 懒加载单条清单项的完整 `blocks` 明细并合并回状态：
   * - 同项并发请求自动去重，结合 `authSessionEpochRef`、`hydrateSeqByItemRef` 与 `updatedAt` 比较彻底阻断登出/切号与滞后响应覆盖；
   * - 失败时保留摘要态并记录可读错误，支持用户点击重试而不丢失磁盘数据。
   */
  const hydrateItemDetail = React.useCallback(
    async (
      targetItemId: string,
      hydrateOptions?: { readonly force?: boolean; readonly skipFollowUp?: boolean },
    ): Promise<ChecklistItem | undefined> => {
      const cleanId = targetItemId.trim();
      if (cleanId.length === 0 || needsLoginRef.current) return undefined;

      const forceReload = hydrateOptions?.force === true;
      const existingRecord = itemByIdMapRef.current.get(cleanId);
      if (!forceReload && existingRecord !== undefined && existingRecord._summaryOnly !== true) {
        return existingRecord;
      }

      if (!forceReload) {
        const existingPromise = inflightHydrateMapRef.current.get(cleanId);
        if (existingPromise !== undefined) return existingPromise;
      }

      const requestEpoch = authSessionEpochRef.current;
      const requestSeq = bumpHydrateSeqForItem(cleanId);

      if (selectedIdRef.current === cleanId) {
        setHydratingItemId(cleanId);
        setHydrateErrorItemId((prevErrId) => {
          if (prevErrId === cleanId) {
            setHydrateErrorText('');
            return null;
          }
          return prevErrId;
        });
      }

      const fetchTask = (async (): Promise<ChecklistItem | undefined> => {
        try {
          const responseData = await requestJson<{
            readonly ok: boolean;
            readonly item: RawChecklistApiItem;
          }>({
            url: `${ITEMS_API_URL}/${encodeURIComponent(cleanId)}`,
            method: 'GET',
          });
          if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
            return undefined;
          }
          const hydratedItem = normalizeChecklistItemFromApi(responseData.item);
          //G 防乱序竞态：仅当本请求仍是该条目最新一次详情拉取时才写回状态。
          if (hydrateSeqByItemRef.current.get(cleanId) !== requestSeq) {
            return itemByIdMapRef.current.get(cleanId) ?? hydratedItem;
          }

          let itemToPersist: ChecklistItem = hydratedItem;
          let shouldFollowUpHydrate = false;
          const currentLocal = itemByIdMapRef.current.get(cleanId);
          if (currentLocal !== undefined && currentLocal.updatedAt > hydratedItem.updatedAt) {
            if (currentLocal._summaryOnly !== true) {
              //G 本地已有更新且完整的版本，拒绝以滞后详情覆盖。
              return currentLocal;
            }
            //G 本地仅摘要元数据较新，先保留较新元数据并安全合入 blocks，随后在后台补拉一次最新详情。
            itemToPersist = {
              ...hydratedItem,
              title: currentLocal.title,
              done: currentLocal.done,
              tags: currentLocal.tags,
              sortOrder: currentLocal.sortOrder,
              parentId: currentLocal.parentId,
              updatedAt: currentLocal.updatedAt,
              _summaryOnly: false,
            };
            shouldFollowUpHydrate = hydrateOptions?.skipFollowUp !== true;
          }

          upsertItemInList(itemToPersist, { skipHydrateSeqBump: true });
          if (selectedIdRef.current === cleanId && !titleDirtyRef.current) {
            draftTitleRef.current = itemToPersist.title;
            setDraftTitle(itemToPersist.title);
            if (!blockDirtyRef.current) {
              setSaveIsError(false);
              setSaveStatusText(`已保存 ${formatClockTime(itemToPersist.updatedAt)}`);
            }
          }
          if (shouldFollowUpHydrate) {
            window.setTimeout(() => {
              if (authSessionEpochRef.current === requestEpoch && !needsLoginRef.current) {
                void hydrateItemDetail(cleanId, { force: true, skipFollowUp: true });
              }
            }, 0);
          }
          return itemToPersist;
        } catch (thrownError: unknown) {
          if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
            if (authSessionEpochRef.current === requestEpoch) {
              setNeedsLogin(true);
            }
            return undefined;
          }
          if (
            authSessionEpochRef.current === requestEpoch
            && !needsLoginRef.current
            && hydrateSeqByItemRef.current.get(cleanId) === requestSeq
            && selectedIdRef.current === cleanId
          ) {
            let errorMessage = '加载任务详情失败，请重试';
            if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
              errorMessage = thrownError.message.trim();
            }
            setHydrateErrorItemId(cleanId);
            setHydrateErrorText(errorMessage);
          }
          return undefined;
        } finally {
          if (
            authSessionEpochRef.current === requestEpoch
            && hydrateSeqByItemRef.current.get(cleanId) === requestSeq
          ) {
            inflightHydrateMapRef.current.delete(cleanId);
            setHydratingItemId((prevHydratingId) => {
              if (prevHydratingId === cleanId) return null;

              return prevHydratingId;
            });
          }
        }
      })();

      inflightHydrateMapRef.current.set(cleanId, fetchTask);
      return fetchTask;
    },
    [bumpHydrateSeqForItem, setNeedsLogin, upsertItemInList],
  );

  /** 管理员一键强制释放多 AI 占坑锁（POST ../api/checklist/items/:id/release { force: true }）。 */
  const handleReleaseItemClaim = React.useCallback(
    async (itemId: string): Promise<void> => {
      if (releasingClaimId === itemId) return;

      setReleasingClaimId(itemId);
      try {
        const releaseResponse = await requestJson<{
          readonly ok?: boolean;
          readonly item?: ChecklistItem;
        }>({
          url: `${ITEMS_API_URL}/${encodeURIComponent(itemId)}/release`,
          method: 'POST',
          body: { force: true },
        });
        if (releaseResponse.item !== undefined) {
          upsertItemInList(releaseResponse.item);
        }
        if (releaseResponse.item === undefined) {
          bumpHydrateSeqForItem(itemId);
          inflightHydrateMapRef.current.delete(itemId);
          setItems((prevItems) =>
            prevItems.map((record) => {
              if (record.id !== itemId) return record;

              return { ...record, claim: undefined };
            }),
          );
        }
        setNowTickMs(Date.now());
        showSyncNotice('已释放 AI 占坑锁');
      } catch (thrownError: unknown) {
        if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
          setNeedsLogin(true);
          return;
        }
        showSyncNotice('释放占坑锁失败，请稍后重试', true);
      } finally {
        setReleasingClaimId((prevId) => {
          if (prevId === itemId) return null;

          return prevId;
        });
      }
    },
    [releasingClaimId, showSyncNotice, upsertItemInList],
  );

  /** 清除标题防抖计时器。 */
  const clearTitleTimer = React.useCallback((): void => {
    if (titleTimerRef.current !== null) {
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = null;
    }
  }, []);

  /** 将右侧编辑态重置至指定清单项，并同步持久化选中 ID 与地址栏 `?item=` 参数。 */
  const syncEditorToItem = React.useCallback(
    (targetItem: ChecklistItem | undefined): void => {
      clearTitleTimer();
      titleDirtyRef.current = false;
      blockDirtyRef.current = false;
      setSaveIsError(false);
      setTagDraft('');
      setDetailSubtaskOpen(false);
      setDetailSubtaskDraft('');
      setSelectedBlockId(null);
      setEditingBlockId(null);
      setActiveViewByBlockId({});
      setAutoEditViewKey(null);
      clearCopyIdTimer();
      setCopiedItemId(false);
      setToggledBlockIds(new Set());
      setTopVisibleBlockIndex(0);
      setStickyBarVisible(false);
      setStickyOutlineOpen(false);
      editingBlockTitleRef.current = false;
      virtuosoRef.current?.scrollTo({ top: 0 });
      if (targetItem === undefined) {
        selectedIdRef.current = null;
        draftTitleRef.current = '';
        setSelectedId(null);
        setDraftTitle('');
        setSaveStatusText('');
        writeStoredSelectedId(null);
        syncUrlSelectedItemId(null);
        return;
      }
      selectedIdRef.current = targetItem.id;
      draftTitleRef.current = targetItem.title;
      setSelectedId(targetItem.id);
      setDraftTitle(targetItem.title);
      setSaveStatusText(`已保存 ${formatClockTime(targetItem.updatedAt)}`);
      writeStoredSelectedId(targetItem.id);
      //G C5：在主题块总览态（未聚焦具体主题）下不往地址栏写 `?item=`，避免刷新时覆盖用户的 topics 偏好。
      if (layoutModeRef.current !== 'topics' || activeTopicIdRef.current !== null) {
        syncUrlSelectedItemId(targetItem.id);
      }
    },
    [clearCopyIdTimer, clearTitleTimer],
  );

  /** 展开指定清单项的全部祖先父节点，确保其在左侧树中可见。 */
  const expandAncestorsOfItem = React.useCallback(
    (targetRecord: ChecklistItem, allItems: readonly ChecklistItem[]): void => {
      const targetAncestors = buildAncestorChain(targetRecord, allItems);
      if (targetAncestors.length === 0) return;

      setCollapsedIds((prevSet) => {
        let changed = false;
        const nextSet = new Set(prevSet);
        for (const ancestorNode of targetAncestors) {
          if (nextSet.delete(ancestorNode.id)) {
            changed = true;
          }
        }
        if (!changed) return prevSet;

        return nextSet;
      });
    },
    [],
  );

  /** 在下一帧把左栏对应任务行平滑滚动到可视区（block: 'nearest'）。 */
  const scrollSidebarRowIntoView = React.useCallback((targetItemId: string): void => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const listContainer = sidebarListRef.current;
        if (listContainer === null) return;

        const rowNodes = listContainer.querySelectorAll<HTMLElement>('.chk-row[data-item-id]');
        for (const rowNode of rowNodes) {
          if (rowNode.dataset.itemId === targetItemId) {
            rowNode.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            return;
          }
        }
      });
    });
  }, []);

  /** 拉取当前已鉴权账号信息（GET ../api/auth/me）。 */
  const loadCurrentUser = React.useCallback(async (): Promise<void> => {
    try {
      const meResponse = await requestJson<{
        readonly ok: boolean;
        readonly role?: string;
        readonly user?: {
          readonly id?: unknown;
          readonly username?: unknown;
          readonly displayName?: unknown;
          readonly role?: unknown;
        };
      }>({ url: AUTH_ME_API_URL });

      const rawUser = meResponse.user;
      let userId = '';
      let username = '';
      let displayName = '';
      let userRole = meResponse.role ?? 'member';

      if (rawUser !== undefined) {
        if (typeof rawUser.id === 'string') {
          userId = rawUser.id.trim();
        }
        if (typeof rawUser.username === 'string') {
          username = rawUser.username.trim();
        }
        if (typeof rawUser.displayName === 'string') {
          displayName = rawUser.displayName.trim();
        }
        if (typeof rawUser.role === 'string' && rawUser.role.trim().length > 0) {
          userRole = rawUser.role.trim();
        }
      }

      setCurrentUser({
        id: userId,
        username,
        displayName,
        role: userRole,
      });
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
      }
    }
  }, []);

  /** 立即落盘当前未保存的标题修改。 */
  const flushTitleSave = React.useCallback(async (): Promise<void> => {
    clearTitleTimer();
    const targetItemId = selectedIdRef.current;
    if (!titleDirtyRef.current || targetItemId === null) return;

    const titleToSave = draftTitleRef.current.trim();
    if (titleToSave.length === 0) {
      setSaveIsError(true);
      setSaveStatusText('标题不能为空');
      return;
    }

    titleDirtyRef.current = false;
    savingRef.current = true;
    setSaveIsError(false);
    setSaveStatusText('保存中…');
    try {
      const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}`,
        method: 'PATCH',
        body: { title: titleToSave },
      });
      upsertItemInList(responseData.item);
      if (selectedIdRef.current === targetItemId && !titleDirtyRef.current && !blockDirtyRef.current) {
        setSaveIsError(false);
        setSaveStatusText(`已保存 ${formatClockTime(responseData.item.updatedAt)}`);
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      if (selectedIdRef.current === targetItemId) {
        titleDirtyRef.current = true;
        setSaveIsError(true);
        setSaveStatusText('保存失败');
      }
    } finally {
      savingRef.current = false;
    }
  }, [clearTitleTimer, upsertItemInList]);

  /** 切项/切块/快捷键前统一落盘标题与当前激活的块编辑器。 */
  const flushAllPendingEdits = React.useCallback(async (): Promise<void> => {
    if (activeBlockEditorRef.current !== null) {
      await activeBlockEditorRef.current.flushIfDirty();
    }
    await flushTitleSave();
  }, [flushTitleSave]);

  /** 调度标题 3 秒防抖保存。 */
  const scheduleTitleAutosave = React.useCallback((): void => {
    clearTitleTimer();
    titleDirtyRef.current = true;
    setSaveIsError(false);
    setSaveStatusText('编辑中…');
    titleTimerRef.current = window.setTimeout(() => {
      void flushTitleSave();
    }, TITLE_AUTOSAVE_DELAY_MS);
  }, [clearTitleTimer, flushTitleSave]);

  /** 通用保存单个块补丁（支持文本块 content 与结构化块 type + data）。 */
  const persistBlockPatch = React.useCallback(
    async (
      itemId: string,
      blockId: string,
      patchPayload: blockRegistryMod.BlockPatchPayload,
      rethrowOnFailure = false,
    ): Promise<void> => {
      savingRef.current = true;
      setSaveIsError(false);
      setSaveStatusText('保存中…');
      try {
        const responseData = await requestJson<{
          readonly ok: boolean;
          readonly item: ChecklistItem;
          readonly block: ChecklistBlock;
        }>({
          url: `${ITEMS_API_URL}/${encodeURIComponent(itemId)}/blocks/${encodeURIComponent(blockId)}`,
          method: 'PATCH',
          body: patchPayload,
        });
        upsertItemInList(responseData.item);
        blockDirtyRef.current = false;
        if (selectedIdRef.current === itemId && !titleDirtyRef.current) {
          setSaveIsError(false);
          setSaveStatusText(`已保存 ${formatClockTime(responseData.block.updatedAt)}`);
        }
      } catch (thrownError: unknown) {
        if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
          setNeedsLogin(true);
          return;
        }
        setSaveIsError(true);
        setSaveStatusText('保存失败');
        if (rethrowOnFailure) {
          throw thrownError;
        }
      } finally {
        savingRef.current = false;
      }
    },
    [upsertItemInList],
  );

  /** 保存单个 Markdown 文本视角内容（同步写入 `content` 与 `views.markdown`）。 */
  const persistBlockContent = React.useCallback(
    async (itemId: string, blockId: string, markdownText: string): Promise<void> => {
      await persistBlockPatch(itemId, blockId, {
        content: markdownText,
        views: { markdown: markdownText },
      });
    },
    [persistBlockPatch],
  );

  /** 拉取当前已注册的外部协作节点清单（GET ../api/relay/workers），不可用时优雅静默降级为空列表。 */
  const loadRelayWorkers = React.useCallback(async (): Promise<void> => {
    try {
      const responseData = await requestJson<{
        readonly ok?: boolean;
        readonly workers?: readonly unknown[];
      }>({ url: RELAY_WORKERS_API_URL });
      const parsed: RelayWorkerRecord[] = [];
      if (Array.isArray(responseData.workers)) {
        for (const rawEntry of responseData.workers) {
          if (typeof rawEntry !== 'object' || rawEntry === null) continue;

          const obj = rawEntry as Record<string, unknown>;
          const workerId = typeof obj.workerId === 'string' ? obj.workerId.trim() : '';
          if (workerId.length === 0) continue;

          let displayName = workerId;
          if (typeof obj.displayName === 'string' && obj.displayName.trim().length > 0) {
            displayName = obj.displayName.trim();
          }
          let status: 'online' | 'stale' | 'offline' = 'offline';
          if (obj.status === 'online' || obj.status === 'stale' || obj.status === 'offline') {
            status = obj.status;
          }
          const capabilities: string[] = [];
          if (Array.isArray(obj.capabilities)) {
            for (const cap of obj.capabilities) {
              if (typeof cap === 'string' && cap.trim().length > 0) {
                capabilities.push(cap.trim());
              }
            }
          }
          parsed.push({ workerId, displayName, status, capabilities });
        }
      }
      const statusWeight = (status: 'online' | 'stale' | 'offline'): number => {
        if (status === 'online') return 0;
        if (status === 'stale') return 1;

        return 2;
      };
      parsed.sort((left, right) => {
        const diff = statusWeight(left.status) - statusWeight(right.status);
        if (diff !== 0) return diff;

        return left.displayName.localeCompare(right.displayName);
      });
      setRelayWorkers(parsed);
    } catch {
      setRelayWorkers([]);
    }
  }, []);

  /** 拉取统一决策拍板中心卡片列表（GET ../api/decisions，待拍板自动置顶）。 */
  const loadDecisions = React.useCallback(async (): Promise<void> => {
    setDecisionsLoading(true);
    setDecisionsError('');
    try {
      const responseData = await requestJson<{
        readonly ok: boolean;
        readonly pendingCount: number;
        readonly resolvedCount: number;
        readonly decisions: decisionCenterMod.DecisionCardRecord[];
      }>({ url: DECISIONS_API_URL });
      setDecisions(responseData.decisions);
      setDecisionPendingCount(responseData.pendingCount);
      setDecisionResolvedCount(responseData.resolvedCount);
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      let message = '加载待拍板决策卡片失败';
      if (thrownError instanceof Error && thrownError.message.length > 0) {
        message = thrownError.message;
      }
      setDecisionsError(message);
    } finally {
      setDecisionsLoading(false);
    }
  }, []);

  /** 静默热同步最新清单数据：带认证代际守卫，按需走摘要 + ETag 304，绝不回退本地较新版本也不卸载当前编辑区。 */
  const syncChecklistDataSilently = React.useCallback(
    async (syncOptions?: {
      readonly isManual?: boolean;          /** 是否为用户点击 ↻ 手动触发 */
      readonly nextRevision?: string | null; /** 已探测到的目标修订号 */
    }): Promise<void> => {
      if (syncingDataRef.current || needsLoginRef.current) return;

      const requestEpoch = authSessionEpochRef.current;
      const isManual = syncOptions?.isManual === true;
      syncingDataRef.current = true;
      if (isManual) {
        setManualSyncing(true);
      }
      try {
        const summaryResult = await fetchChecklistSummaryListWithEtag({
          url: ITEMS_SUMMARY_API_URL,
          ifNoneMatch: itemsSummaryEtagRef.current,
        });
        if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
          return;
        }
        itemsSummaryEtagRef.current = summaryResult.etag;
        setNeedsLogin(false);
        void loadDecisions();

        if (!summaryResult.notModified) {
          const previousById = new Map<string, ChecklistItem>();
          for (const prevRecord of itemsRef.current) {
            previousById.set(prevRecord.id, prevRecord);
          }

          let selectedNeedsRehydrate = false;
          const activeSelectedId = selectedIdRef.current;
          const mergedItems = summaryResult.items.map((nextSummary) => {
            const prevRecord = previousById.get(nextSummary.id);
            if (prevRecord !== undefined && prevRecord._summaryOnly !== true && nextSummary.updatedAt < prevRecord.updatedAt) {
              //G 本地完整记录较远端摘要更新，保留本地版本绝不逆向回退。
              return prevRecord;
            }
            if (
              prevRecord !== undefined
              && prevRecord._summaryOnly !== true
              && prevRecord.updatedAt === nextSummary.updatedAt
            ) {
              return {
                ...nextSummary,
                content: prevRecord.content,
                blocks: prevRecord.blocks,
                blockCount: prevRecord.blocks.length,
                hasBlocks: prevRecord.blocks.length > 0,
                _summaryOnly: false,
              };
            }
            if (
              prevRecord !== undefined
              && prevRecord._summaryOnly !== true
              && activeSelectedId !== null
              && nextSummary.id === activeSelectedId
            ) {
              //G 当前选中项在远端已变更：先保留本地 blocks 与 _summaryOnly: false 防卸载 Virtuoso 编辑器，再后台静默拉取最新详情。
              selectedNeedsRehydrate = true;
              return {
                ...nextSummary,
                content: prevRecord.content,
                blocks: prevRecord.blocks,
                blockCount: prevRecord.blocks.length,
                hasBlocks: prevRecord.blocks.length > 0,
                _summaryOnly: false,
              };
            }
            if (activeSelectedId !== null && nextSummary.id === activeSelectedId) {
              selectedNeedsRehydrate = true;
            }
            return nextSummary;
          });

          const sortedItems = sortChecklistRecords(mergedItems);
          setItems(sortedItems);

          if (activeSelectedId !== null) {
            const updatedSelected = sortedItems.find((record) => record.id === activeSelectedId);
            if (updatedSelected !== undefined) {
              if (!titleDirtyRef.current) {
                draftTitleRef.current = updatedSelected.title;
                setDraftTitle(updatedSelected.title);
              }
              if (selectedNeedsRehydrate || updatedSelected._summaryOnly === true) {
                void hydrateItemDetail(activeSelectedId, { force: true });
              }
            }
            if (updatedSelected === undefined) {
              syncEditorToItem(undefined);
            }
          }
        }

        const passedRevision = syncOptions?.nextRevision ?? null;
        if (passedRevision !== null && passedRevision.length > 0) {
          knownRevisionRef.current = passedRevision;
        }
        if (passedRevision === null || passedRevision.length === 0) {
          try {
            const fetchedRevision = await fetchChecklistMetaRevision();
            if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
              return;
            }
            if (fetchedRevision !== null) {
              knownRevisionRef.current = fetchedRevision;
            }
          } catch {
            //G 忽略修订号补读异常，避免干扰已成功刷新的列表。
          }
        }

        if (isManual && authSessionEpochRef.current === requestEpoch && !needsLoginRef.current) {
          showSyncNotice(`已同步最新数据 ${formatClockTime(Date.now())}`);
        }
      } catch (thrownError: unknown) {
        if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
          if (authSessionEpochRef.current === requestEpoch) {
            setNeedsLogin(true);
          }
          return;
        }
        if (isManual && authSessionEpochRef.current === requestEpoch && !needsLoginRef.current) {
          showSyncNotice('同步失败，请稍后重试', true);
        }
      } finally {
        syncingDataRef.current = false;
        if (isManual) {
          setManualSyncing(false);
        }
      }
    },
    [hydrateItemDetail, loadDecisions, setNeedsLogin, showSyncNotice, syncEditorToItem],
  );

  /** 首屏加载轻量清单摘要列表（`?summary=1` 秒开树与筛选），带认证代际守卫，恢复有效选中项后按需懒加载完整 blocks。 */
  const loadChecklistItems = React.useCallback(async (): Promise<void> => {
    const requestEpoch = authSessionEpochRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const summaryResult = await fetchChecklistSummaryListWithEtag({
        url: ITEMS_SUMMARY_API_URL,
        ifNoneMatch: null,
      });
      if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
        return;
      }
      itemsSummaryEtagRef.current = summaryResult.etag;
      let loadedSummaries: ChecklistItem[] = [];
      if (!summaryResult.notModified) {
        loadedSummaries = summaryResult.items;
      }
      const sortedItems = sortChecklistRecords(loadedSummaries);
      setItems(sortedItems);
      setNeedsLogin(false);

      //M 首次成功拉取列表时同步记录一次最新 revision，供 10 秒无感热同步比对。
      void (async (): Promise<void> => {
        try {
          const initialRevision = await fetchChecklistMetaRevision();
          if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
            return;
          }
          if (initialRevision !== null) {
            knownRevisionRef.current = initialRevision;
          }
        } catch {
          //G 忽略首次 revision 探测异常。
        }
      })();

      const selectionResult = navRailMod.resolveInitialChecklistSelection({
        items: sortedItems,
        smartView: smartViewRef.current,
        nowMs: Date.now(),
        currentSelectedId: selectedIdRef.current,
        urlItemId: readUrlSelectedItemId(),
        storedItemId: readStoredSelectedId(),
      });
      if (selectionResult.selectedItem !== undefined) {
        if (selectionResult.requiredSmartView !== undefined) {
          setSmartView(selectionResult.requiredSmartView);
          setActiveSavedViewId(null);
        }
        expandAncestorsOfItem(selectionResult.selectedItem, sortedItems);
        syncEditorToItem(selectionResult.selectedItem);
        scrollSidebarRowIntoView(selectionResult.selectedItem.id);
        void hydrateItemDetail(selectionResult.selectedItem.id);
        return;
      }

      if (selectionResult.urlTargetMissing === true) {
        showSyncNotice('链接指向的事项不存在或已删除', true);
      }
      if (selectionResult.shouldClearStaleSelection || selectedIdRef.current !== null) {
        syncEditorToItem(undefined);
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        if (authSessionEpochRef.current === requestEpoch) {
          setNeedsLogin(true);
        }
        return;
      }
      if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
        return;
      }
      let message = '加载清单失败';
      if (thrownError instanceof Error && thrownError.message.length > 0) {
        message = thrownError.message;
      }
      setLoadError(message);
    } finally {
      if (authSessionEpochRef.current === requestEpoch) {
        setLoading(false);
      }
    }
  }, [expandAncestorsOfItem, hydrateItemDetail, scrollSidebarRowIntoView, setNeedsLogin, showSyncNotice, syncEditorToItem]);

  //M 初始化主题到 DOM，并监听主台 BroadcastChannel('jb-theme') 与 storage 跨窗实时同步。
  React.useEffect(() => {
    applyDocumentTheme(themeMode);
  }, [themeMode]);

  React.useEffect(() => {
    let channel: BroadcastChannel | undefined;
    if (typeof BroadcastChannel === 'function') {
      try {
        channel = new BroadcastChannel(THEME_BROADCAST_CHANNEL);
        channel.onmessage = (messageEvent: MessageEvent<unknown>): void => {
          const payload = messageEvent.data as {
            readonly type?: unknown;
            readonly theme?: unknown;
            readonly senderId?: unknown;
          } | null;
          if (payload === null || typeof payload !== 'object' || payload.type !== 'theme') return;
          if (payload.senderId === CHECKLIST_THEME_SENDER_ID) return;
          if (typeof payload.theme !== 'string') return;

          const syncedTheme = normalizeChecklistTheme(payload.theme);
          setThemeMode((prevTheme) => {
            if (prevTheme === syncedTheme) return prevTheme;

            return syncedTheme;
          });
        };
      } catch {
        channel = undefined;
      }
    }

    const handleStorageSync = (storageEvent: StorageEvent): void => {
      const changedKey = storageEvent.key;
      if (
        changedKey !== null
        && changedKey !== MAIN_THEME_STORAGE_KEY
        && changedKey !== LEGACY_MAIN_THEME_STORAGE_KEY
        && changedKey !== THEME_STORAGE_KEY
      ) {
        return;
      }
      const nextTheme = readStoredTheme();
      setThemeMode((prevTheme) => {
        if (prevTheme === nextTheme) return prevTheme;

        return nextTheme;
      });
    };

    window.addEventListener('storage', handleStorageSync);
    return () => {
      window.removeEventListener('storage', handleStorageSync);
      if (channel !== undefined) {
        try {
          channel.close();
        } catch {
          //G 忽略关闭通道异常。
        }
      }
    };
  }, []);

  //M 左栏折叠状态变更时自动持久化到 localStorage（覆盖单节点切折、全折全展与自动展祖）。
  React.useEffect(() => {
    writeStoredCollapsedIds(collapsedIds);
  }, [collapsedIds]);

  //M 首次进入并发拉取清单列表、当前账号信息、待拍板决策卡片与外部协作节点列表。
  React.useEffect(() => {
    void loadChecklistItems();
    void loadCurrentUser();
    void loadDecisions();
    void loadRelayWorkers();
  }, [loadChecklistItems, loadCurrentUser, loadDecisions, loadRelayWorkers]);

  //M 打开具体任务详情时刷新外部协作节点在线态，并在条目仍为摘要态时按需拉取完整 blocks 明细。
  React.useEffect(() => {
    if (selectedItem === undefined || needsLogin) return;

    void loadRelayWorkers();
    if (selectedItem._summaryOnly === true) {
      void hydrateItemDetail(selectedItem.id);
    }
  }, [selectedItem?.id, selectedItem?._summaryOnly, needsLogin, hydrateItemDetail, loadRelayWorkers]);

  //M 监听点击外部或按 Escape 关闭账号浮层。
  React.useEffect(() => {
    if (!accountPopoverOpen) return;

    const handlePointerDown = (pointerEvent: MouseEvent): void => {
      const targetNode = pointerEvent.target as Node | null;
      if (targetNode === null) return;
      if (accountPopoverRef.current !== null && accountPopoverRef.current.contains(targetNode)) return;
      if (accountTriggerRef.current !== null && accountTriggerRef.current.contains(targetNode)) return;

      setAccountPopoverOpen(false);
    };

    const handleEsc = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;

      setAccountPopoverOpen(false);
    };

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [accountPopoverOpen]);

  //M 监听按 Escape 取消关闭通用二次确认弹窗（提交中禁止误关）。
  React.useEffect(() => {
    if (confirmDialog === null) return;

    const handleConfirmEsc = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;
      if (confirmDialogPendingRef.current) return;

      keyboardEvent.preventDefault();
      setConfirmDialog(null);
    };

    window.addEventListener('keydown', handleConfirmEsc);
    return () => {
      window.removeEventListener('keydown', handleConfirmEsc);
    };
  }, [confirmDialog]);

  //M 监听 Ctrl+S / Cmd+S 立即保存标题与激活块。
  React.useEffect(() => {
    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      const isSaveShortcut = (keyboardEvent.ctrlKey || keyboardEvent.metaKey)
        && keyboardEvent.key.toLowerCase() === 's';
      if (!isSaveShortcut) return;

      keyboardEvent.preventDefault();
      void flushAllPendingEdits();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [flushAllPendingEdits]);

  //M 卸载清理标题防抖定时器。
  React.useEffect(() => {
    return () => {
      clearTitleTimer();
    };
  }, [clearTitleTimer]);

  //M 每 15 秒探测 ../api/health：若后台升版且当前无未保存改动，静默刷新页面。
  React.useEffect(() => {
    let disposed = false;
    const probeHealthVersion = async (): Promise<void> => {
      try {
        const healthRes = await fetch(HEALTH_API_URL, { cache: 'no-store' });
        if (!healthRes.ok || disposed) return;

        const healthData = (await healthRes.json()) as { readonly version?: unknown };
        let serverVersion = '';
        if (typeof healthData.version === 'string') {
          serverVersion = healthData.version.trim();
        }
        if (serverVersion.length === 0) return;

        if (knownVersionRef.current === null) {
          knownVersionRef.current = serverVersion;
          return;
        }
        if (
          knownVersionRef.current !== serverVersion
          && !titleDirtyRef.current
          && !blockDirtyRef.current
          && !savingRef.current
        ) {
          window.location.reload();
        }
      } catch {
        return;
      }
    };

    void probeHealthVersion();
    const intervalId = window.setInterval(() => {
      void probeHealthVersion();
    }, HEALTH_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(intervalId);
    };
  }, []);

  //M 每 10 秒轮询 ../api/checklist/meta：修订号变化且本地无脏态/编辑态时，静默热同步列表数据。
  React.useEffect(() => {
    let disposed = false;
    const pollDataRevision = async (): Promise<void> => {
      if (disposed || needsLoginRef.current || syncingDataRef.current) return;

      let latestRevision: string | null = null;
      try {
        latestRevision = await fetchChecklistMetaRevision();
      } catch (thrownError: unknown) {
        if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
          setNeedsLogin(true);
        }
        return;
      }
      if (disposed || latestRevision === null) return;

      if (knownRevisionRef.current === null) {
        knownRevisionRef.current = latestRevision;
        return;
      }
      if (knownRevisionRef.current === latestRevision) return;
      if (
        needsLoginRef.current
        || titleDirtyRef.current
        || blockDirtyRef.current
        || savingRef.current
        || editingBlockIdRef.current !== null
        || editingBlockTitleRef.current
      ) {
        return;
      }
      await syncChecklistDataSilently({ isManual: false, nextRevision: latestRevision });
    };

    const intervalId = window.setInterval(() => {
      void pollDataRevision();
    }, DATA_SYNC_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(intervalId);
    };
  }, [syncChecklistDataSilently]);

  //M 监听 Virtuoso 真实滚动容器 scrollTop，超过 28px 时展示紧凑动态吸顶条，回顶自动隐藏。
  React.useEffect(() => {
    if (virtuosoScroller === null) {
      setStickyBarVisible(false);
      return;
    }

    const syncStickyState = (): void => {
      const nextVisible = virtuosoScroller.scrollTop > STICKY_HEADER_SCROLL_THRESHOLD_PX;
      setStickyBarVisible(nextVisible);
      if (!nextVisible) {
        setStickyOutlineOpen(false);
      }
    };

    syncStickyState();
    virtuosoScroller.addEventListener('scroll', syncStickyState, { passive: true });
    return () => {
      virtuosoScroller.removeEventListener('scroll', syncStickyState);
    };
  }, [virtuosoScroller]);

  //M 监听外部点击与 Escape 自动关闭「本页块目录」浮层。
  React.useEffect(() => {
    if (!stickyOutlineOpen) return;

    const handleOutsideMouseDown = (mouseEvent: MouseEvent): void => {
      const targetNode = mouseEvent.target as Node | null;
      if (targetNode === null) return;
      if (stickyOutlineTriggerRef.current !== null && stickyOutlineTriggerRef.current.contains(targetNode)) return;
      if (stickyOutlinePopoverRef.current !== null && stickyOutlinePopoverRef.current.contains(targetNode)) return;

      setStickyOutlineOpen(false);
    };

    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;

      setStickyOutlineOpen(false);
    };

    window.addEventListener('mousedown', handleOutsideMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handleOutsideMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [stickyOutlineOpen]);

  /** 捕获 Virtuoso 实际滚动 DOM 元素以监听 scrollTop。 */
  const handleVirtuosoScrollerRef = React.useCallback((scrollerEl: HTMLElement | Window | null): void => {
    if (scrollerEl instanceof HTMLElement) {
      setVirtuosoScroller(scrollerEl);
      return;
    }
    if (scrollerEl === null) {
      setVirtuosoScroller(null);
    }
  }, []);

  /** 点击左栏 `↻` 立即同步最新数据（先安全落盘未保存编辑再拉新数据）。 */
  const handleManualSyncData = React.useCallback(async (): Promise<void> => {
    if (syncingDataRef.current) return;

    await flushAllPendingEdits();
    await syncChecklistDataSilently({ isManual: true });
  }, [flushAllPendingEdits, syncChecklistDataSilently]);

  /** 轮换切换 4 套外观主题并同步至主台 `jb-theme` 频道与持久化存储。 */
  const handleToggleTheme = (): void => {
    const nextTheme = THEME_META_MAP[themeMode].next;
    persistStoredTheme(nextTheme);
    broadcastChecklistTheme(nextTheme);
    setThemeMode(nextTheme);
  };

  /** 打开或关闭轻量账号浮层。 */
  const handleToggleAccountPopover = (): void => {
    if (accountPopoverOpen) {
      setAccountPopoverOpen(false);
      return;
    }
    setDisplayNameDraft(currentAuthorName);
    setAccountNoticeText('');
    setAccountNoticeIsError(false);
    setAccountPopoverOpen(true);
  };

  /** 保存修改后的显示名（真实用户走 PATCH ../api/users/:id，合成身份或受限时优雅回退本机覆盖）。 */
  const handleSaveDisplayName = async (formEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    formEvent.preventDefault();
    const trimmedName = displayNameDraft.trim();
    if (trimmedName.length === 0) {
      setAccountNoticeIsError(true);
      setAccountNoticeText('显示名不能为空');
      return;
    }

    setSavingDisplayName(true);
    setAccountNoticeText('');
    setAccountNoticeIsError(false);

    const canPatchBackend = currentUser !== null && !isSyntheticUserId(currentUser.id);
    if (!canPatchBackend) {
      writeLocalDisplayNameOverride(trimmedName);
      setLocalDisplayNameOverride(trimmedName);
      setCurrentUser((prevUser) => {
        if (prevUser === null) return prevUser;

        return { ...prevUser, displayName: trimmedName };
      });
      setAccountNoticeIsError(false);
      setAccountNoticeText('当前为本机/令牌合成身份，已在本机生效');
      setSavingDisplayName(false);
      return;
    }

    try {
      const responseData = await requestJson<{
        readonly ok: boolean;
        readonly user?: {
          readonly id?: unknown;
          readonly username?: unknown;
          readonly displayName?: unknown;
          readonly role?: unknown;
        };
      }>({
        url: `${USERS_API_URL}/${encodeURIComponent(currentUser.id)}`,
        method: 'PATCH',
        body: { displayName: trimmedName },
      });

      writeLocalDisplayNameOverride('');
      setLocalDisplayNameOverride('');
      let nextDisplayName = trimmedName;
      if (typeof responseData.user?.displayName === 'string' && responseData.user.displayName.trim().length > 0) {
        nextDisplayName = responseData.user.displayName.trim();
      }
      setCurrentUser((prevUser) => {
        if (prevUser === null) return prevUser;

        return { ...prevUser, displayName: nextDisplayName };
      });
      setDisplayNameDraft(nextDisplayName);
      setAccountNoticeIsError(false);
      setAccountNoticeText('已保存至账号资料');
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setAccountPopoverOpen(false);
        setNeedsLogin(true);
        return;
      }
      writeLocalDisplayNameOverride(trimmedName);
      setLocalDisplayNameOverride(trimmedName);
      setAccountNoticeIsError(false);
      setAccountNoticeText('后台权限受限，已切换为本机显示名生效');
    } finally {
      setSavingDisplayName(false);
    }
  };

  /** 退出并切换账号（调用 POST ../api/auth/logout，递增认证代际、清理本地令牌并切回极简登录门户）。 */
  const handleLogoutAndSwitch = async (): Promise<void> => {
    setAccountPopoverOpen(false);
    await flushAllPendingEdits();
    //G 立即递增认证会话代际并标记登出态，阻断退出期间任何在途同步/详情/搜索请求回写或复活登录态。
    authSessionEpochRef.current += 1;
    searchRequestSeqRef.current += 1;
    searchAbortControllerRef.current?.abort();
    searchAbortControllerRef.current = null;
    kbPickerRequestSeqRef.current += 1;
    kbPickerAbortControllerRef.current?.abort();
    kbPickerAbortControllerRef.current = null;
    setKbPickerOpen(false);
    needsLoginRef.current = true;
    knownRevisionRef.current = null;
    itemsSummaryEtagRef.current = null;
    inflightHydrateMapRef.current.clear();
    hydrateSeqByItemRef.current.clear();
    setServerSearchState(null);
    try {
      await requestJson<{ readonly ok: boolean }>({
        url: LOGOUT_API_URL,
        method: 'POST',
      });
    } catch {
      //G 即使会话已失效仍继续本地退出清理。
    }
    saveStoredToken('');
    writeLocalDisplayNameOverride('');
    setLocalDisplayNameOverride('');
    setCurrentUser(null);
    setHydratingItemId(null);
    setHydrateErrorItemId(null);
    setHydrateErrorText('');
    setItems([]);
    setNavHistory([]);
    syncEditorToItem(undefined);
    setLoginPassword('');
    setLoginError('');
    setNeedsLogin(true);
  };

  /** 提交极简登录表单。 */
  const handleLoginSubmit = async (formEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    formEvent.preventDefault();
    const trimmedUser = loginUsername.trim();
    if (trimmedUser.length === 0 || loginPassword.length === 0) {
      setLoginError('请输入账号和密码');
      return;
    }

    setLoginPending(true);
    setLoginError('');
    try {
      const loginData = await requestJson<{ readonly ok: boolean; readonly token?: string }>({
        url: LOGIN_API_URL,
        method: 'POST',
        body: { username: trimmedUser, password: loginPassword },
      });
      if (typeof loginData.token !== 'string' || loginData.token.trim().length === 0) {
        setLoginError('登录响应缺少会话令牌');
        return;
      }
      //G 切换账号登录前递增代际并清空旧会话缓存，严防旧账号在途响应跨账号污染。
      authSessionEpochRef.current += 1;
      searchRequestSeqRef.current += 1;
      searchAbortControllerRef.current?.abort();
      searchAbortControllerRef.current = null;
      kbPickerRequestSeqRef.current += 1;
      kbPickerAbortControllerRef.current?.abort();
      kbPickerAbortControllerRef.current = null;
      setKbPickerOpen(false);
      knownRevisionRef.current = null;
      itemsSummaryEtagRef.current = null;
      inflightHydrateMapRef.current.clear();
      hydrateSeqByItemRef.current.clear();
      setServerSearchState(null);
      saveStoredToken(loginData.token);
      writeLocalDisplayNameOverride('');
      setLocalDisplayNameOverride('');
      setLoginPassword('');
      setNeedsLogin(false);
      await Promise.all([loadChecklistItems(), loadCurrentUser(), loadDecisions(), loadRelayWorkers()]);
    } catch (thrownError: unknown) {
      let message = '登录失败，请检查账号密码';
      if (thrownError instanceof Error && thrownError.message.length > 0) {
        message = thrownError.message;
      }
      setLoginError(message);
    } finally {
      setLoginPending(false);
    }
  };

  /** 快速新建顶级清单项（回车立即 POST 并选中新项）。 */
  const handleQuickCreateKeyDown = async (
    keyboardEvent: React.KeyboardEvent<HTMLInputElement>,
  ): Promise<void> => {
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

    const trimmedTitle = quickTitle.trim();
    if (trimmedTitle.length === 0 || creating) return;

    keyboardEvent.preventDefault();
    setCreating(true);
    setLoadError('');
    try {
      await flushAllPendingEdits();
      const createBody: Record<string, unknown> = { title: trimmedTitle };
      if (activeTopicScope !== null) {
        if (
          activeTopicScope.kind === 'root_tree'
          && activeTopicScope.rootItemId !== undefined
          && itemByIdMapRef.current.has(activeTopicScope.rootItemId)
        ) {
          createBody.parentId = activeTopicScope.rootItemId;
        } else if (
          (activeTopicScope.kind === 'custom_tag' || activeTopicScope.kind === 'tag_facet')
          && activeTopicScope.tags.length > 0
        ) {
          createBody.tags = [...activeTopicScope.tags];
        }
      }
      const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
        url: ITEMS_API_URL,
        method: 'POST',
        body: createBody,
      });
      const createdItem = responseData.item;
      if (typeof createBody.parentId === 'string') {
        expandParentNode(createBody.parentId);
      }
      setQuickTitle('');
      if (smartViewRef.current === 'done') {
        setSmartView(navRailMod.DEFAULT_CHECKLIST_SMART_VIEW);
      }
      upsertItemInList(createdItem);
      syncEditorToItem(createdItem);
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setLoadError('新建失败，请稍后重试');
    } finally {
      setCreating(false);
    }
  };

  /** 切换父任务折叠/展开状态。 */
  const handleToggleCollapse = (
    clickEvent: React.MouseEvent<HTMLButtonElement>,
    parentItemId: string,
  ): void => {
    clickEvent.stopPropagation();
    setCollapsedIds((prevSet) => {
      const nextSet = new Set(prevSet);
      if (nextSet.has(parentItemId)) {
        nextSet.delete(parentItemId);
        return nextSet;
      }
      nextSet.add(parentItemId);
      return nextSet;
    });
  };

  /** 确保某父节点处于展开态。 */
  const expandParentNode = (parentItemId: string): void => {
    setCollapsedIds((prevSet) => {
      if (!prevSet.has(parentItemId)) return prevSet;

      const nextSet = new Set(prevSet);
      nextSet.delete(parentItemId);
      return nextSet;
    });
  };

  /** 在指定父任务下创建子任务并选中新子任务。 */
  const createSubtaskUnderParent = async (parentItemId: string, rawTitle: string): Promise<boolean> => {
    const trimmedTitle = rawTitle.trim();
    if (trimmedTitle.length === 0 || creatingSubtaskRef.current) return false;

    creatingSubtaskRef.current = true;
    setCreatingSubtask(true);
    setLoadError('');
    try {
      await flushAllPendingEdits();
      const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
        url: ITEMS_API_URL,
        method: 'POST',
        body: { title: trimmedTitle, parentId: parentItemId },
      });
      const createdSubtask = responseData.item;
      expandParentNode(parentItemId);
      if (smartViewRef.current === 'done') {
        setSmartView(navRailMod.DEFAULT_CHECKLIST_SMART_VIEW);
      }
      upsertItemInList(createdSubtask);
      syncEditorToItem(createdSubtask);
      setMobileView('detail');
      return true;
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return false;
      }
      setLoadError('创建子任务失败，请稍后重试');
      return false;
    } finally {
      creatingSubtaskRef.current = false;
      setCreatingSubtask(false);
    }
  };

  /** 点击左侧行悬停 `+` 按钮：在该行下方展开轻量行内子任务输入框。 */
  const handleOpenInlineSubtask = (
    clickEvent: React.MouseEvent<HTMLButtonElement>,
    parentItemId: string,
  ): void => {
    clickEvent.stopPropagation();
    expandParentNode(parentItemId);
    setInlineSubtaskParentId(parentItemId);
    setInlineSubtaskDraft('');
  };

  /** 处理左侧行内子任务输入框回车提交或 Esc 取消。 */
  const handleInlineSubtaskKeyDown = async (
    keyboardEvent: React.KeyboardEvent<HTMLInputElement>,
    parentItemId: string,
  ): Promise<void> => {
    if (keyboardEvent.key === 'Escape') {
      keyboardEvent.preventDefault();
      setInlineSubtaskParentId(null);
      setInlineSubtaskDraft('');
      return;
    }
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

    keyboardEvent.preventDefault();
    const createdOk = await createSubtaskUnderParent(parentItemId, inlineSubtaskDraft);
    if (createdOk) {
      setInlineSubtaskParentId(null);
      setInlineSubtaskDraft('');
    }
  };

  /** 处理右侧详情头部行内子任务输入框回车提交或 Esc 取消。 */
  const handleDetailSubtaskKeyDown = async (
    keyboardEvent: React.KeyboardEvent<HTMLInputElement>,
    parentItemId: string,
  ): Promise<void> => {
    if (keyboardEvent.key === 'Escape') {
      keyboardEvent.preventDefault();
      setDetailSubtaskOpen(false);
      setDetailSubtaskDraft('');
      return;
    }
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

    keyboardEvent.preventDefault();
    const createdOk = await createSubtaskUnderParent(parentItemId, detailSubtaskDraft);
    if (createdOk) {
      setDetailSubtaskOpen(false);
      setDetailSubtaskDraft('');
    }
  };

  /** 后台静默刷新本地已知 revision（与 10 秒无感热同步无缝对齐）。 */
  const syncKnownRevisionInBackground = React.useCallback((): void => {
    void (async (): Promise<void> => {
      try {
        const latestRevision = await fetchChecklistMetaRevision();
        if (latestRevision !== null) {
          knownRevisionRef.current = latestRevision;
        }
      } catch {
        //G 忽略修订号补读异常，交由 10 秒轮询自然收敛。
      }
    })();
  }, []);

  /** 取消关闭通用二次确认弹窗（异步执行期间禁止关闭）。 */
  const handleCancelConfirmDialog = (): void => {
    if (confirmDialogPendingRef.current) return;

    setConfirmDialog(null);
  };

  /** 点击确认按钮并执行弹窗绑定的异步动作。 */
  const handleExecuteConfirmDialog = async (): Promise<void> => {
    if (confirmDialog === null || confirmDialogPendingRef.current) return;

    const activeDialog = confirmDialog;
    setConfirmDialogPending(true);
    try {
      await activeDialog.onConfirm();
    } finally {
      setConfirmDialogPending(false);
      setConfirmDialog(null);
    }
  };

  /** 执行将指定子任务移为顶级任务（PATCH parentId: null）。 */
  const executePromoteItemToRoot = async (targetItemId: string): Promise<void> => {
    setSaveIsError(false);
    setSaveStatusText('更新层级中…');
    try {
      const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}`,
        method: 'PATCH',
        body: { parentId: null },
      });
      upsertItemInList(responseData.item);
      syncKnownRevisionInBackground();
      if (selectedIdRef.current === targetItemId && !titleDirtyRef.current && !blockDirtyRef.current) {
        setSaveIsError(false);
        setSaveStatusText(`已移为顶级 ${formatClockTime(responseData.item.updatedAt)}`);
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setSaveIsError(true);
      setSaveStatusText('移为顶级失败');
    }
  };

  /** 点击「移为顶级」时弹出二次确认框。 */
  const handlePromoteToRoot = (): void => {
    if (selectedItem === undefined) return;

    const targetItemId = selectedItem.id;
    const targetTitle = selectedItem.title;
    const directParent = ancestorChain[ancestorChain.length - 1];
    let parentTitle = '上级任务';
    if (directParent !== undefined && directParent.title.length > 0) {
      parentTitle = directParent.title;
    }

    setConfirmDialog({
      title: '确认移为顶级',
      message: `确定将「${targetTitle}」移出「${parentTitle}」并设为顶级任务吗？`,
      confirmLabel: '确认移为顶级',
      danger: false,
      onConfirm: async (): Promise<void> => {
        await executePromoteItemToRoot(targetItemId);
      },
    });
  };

  /** 清理左侧任务树拖拽视觉状态。 */
  const clearTreeDragState = React.useCallback((): void => {
    draggingItemIdRef.current = null;
    setDraggingItemId(null);
    setDropIndicator(null);
    setIsRootDropZoneActive(false);
  }, []);

  /** 执行左侧任务树拖拽放手后的乐观更新与服务端持久化。 */
  const commitTreeDrop = async (dropParams: {
    readonly draggedId: string;            /** 被拖动任务 ID */
    readonly targetId: string | null;      /** 悬停目标任务 ID（底部移为顶级时为 null） */
    readonly position: TreeDropPosition;   /** 三区落点方位 */
  }): Promise<void> => {
    const previousItems = itemsRef.current;
    const dropPlan = computeTreeDropPlan({
      allItems: previousItems,
      draggedId: dropParams.draggedId,
      targetId: dropParams.targetId,
      position: dropParams.position,
    });
    if (dropPlan === null) return;

    const patchById = new Map<string, TreeOrderPatchEntry>();
    for (const patchEntry of dropPlan.patchEntries) {
      patchById.set(patchEntry.id, patchEntry);
    }

    //M 1. 先乐观更新前端 items（即时零闪烁反馈）；若放入某节点子级则自动展开它。
    const optimisticItems = sortChecklistRecords(
      previousItems.map((record) => {
        const patchEntry = patchById.get(record.id);
        if (patchEntry === undefined) return record;

        let resolvedParentId = record.parentId;
        if (patchEntry.parentId !== undefined) {
          resolvedParentId = patchEntry.parentId;
        }
        return {
          ...record,
          parentId: resolvedParentId,
          sortOrder: patchEntry.sortOrder,
        };
      }),
    );
    setItems(optimisticItems);

    if (dropParams.targetId !== null && dropParams.position === 'inside') {
      const targetParentId = dropParams.targetId;
      setCollapsedIds((prevSet) => {
        if (!prevSet.has(targetParentId)) return prevSet;

        const nextSet = new Set(prevSet);
        nextSet.delete(targetParentId);
        return nextSet;
      });
    }

    //M 2. 并发 PATCH 落盘所有涉及的条目，并用服务端返回刷新本地状态与 revision。
    try {
      const patchPromises = dropPlan.patchEntries.map((patchEntry) => {
        const requestBody: { parentId?: string | null; sortOrder: number } = {
          sortOrder: patchEntry.sortOrder,
        };
        if (patchEntry.parentId !== undefined) {
          requestBody.parentId = patchEntry.parentId;
        }
        return requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
          url: `${ITEMS_API_URL}/${encodeURIComponent(patchEntry.id)}`,
          method: 'PATCH',
          body: requestBody,
        });
      });

      const patchResponses = await Promise.all(patchPromises);
      const updatedById = new Map<string, ChecklistItem>();
      for (const responseItem of patchResponses) {
        const normalizedServerItem = normalizeChecklistItemFromApi(responseItem.item);
        updatedById.set(normalizedServerItem.id, normalizedServerItem);
        bumpHydrateSeqForItem(normalizedServerItem.id);
        inflightHydrateMapRef.current.delete(normalizedServerItem.id);
      }

      setItems((latestItems) => {
        const mergedList = latestItems.map((record) => {
          const serverRecord = updatedById.get(record.id);
          if (serverRecord !== undefined) return serverRecord;

          return record;
        });
        return sortChecklistRecords(mergedList);
      });
      syncKnownRevisionInBackground();

      const primaryUpdated = updatedById.get(dropParams.draggedId);
      if (
        primaryUpdated !== undefined
        && selectedIdRef.current === dropParams.draggedId
        && !titleDirtyRef.current
        && !blockDirtyRef.current
      ) {
        setSaveIsError(false);
        setSaveStatusText(`已调整位置 ${formatClockTime(primaryUpdated.updatedAt)}`);
      }
    } catch (thrownError: unknown) {
      setItems(previousItems);
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      showSyncNotice('拖拽调序保存失败，已恢复原位', true);
    }
  };

  /** 开始拖动左侧任务树单行。 */
  const handleTreeRowDragStart = (
    dragEvent: React.DragEvent<HTMLDivElement>,
    itemId: string,
  ): void => {
    draggingItemIdRef.current = itemId;
    setDraggingItemId(itemId);
    setDropIndicator(null);
    setIsRootDropZoneActive(false);
    dragEvent.dataTransfer.effectAllowed = 'move';
    dragEvent.dataTransfer.setData('text/plain', itemId);
  };

  /** 拖动经过左侧任务树目标行时，按纵坐标三区判定合法落点并防自身/子孙成环。 */
  const handleTreeRowDragOver = (
    dragEvent: React.DragEvent<HTMLDivElement>,
    targetId: string,
  ): void => {
    const draggedId = draggingItemIdRef.current;
    if (draggedId === null) return;

    const currentMap = itemByIdMapRef.current;
    if (targetId === draggedId || isDescendantOf(targetId, draggedId, currentMap)) {
      setDropIndicator((prevIndicator) => {
        if (prevIndicator === null) return prevIndicator;

        return null;
      });
      return;
    }

    dragEvent.preventDefault();
    dragEvent.stopPropagation();
    dragEvent.dataTransfer.dropEffect = 'move';

    const rowRect = dragEvent.currentTarget.getBoundingClientRect();
    const safeHeight = Math.max(1, rowRect.height);
    const ratio = (dragEvent.clientY - rowRect.top) / safeHeight;
    const nextPosition = computeDropPositionFromRatio(ratio);

    setDropIndicator((prevIndicator) => {
      if (prevIndicator !== null && prevIndicator.targetId === targetId && prevIndicator.position === nextPosition) {
        return prevIndicator;
      }
      return { targetId, position: nextPosition };
    });
    if (isRootDropZoneActive) {
      setIsRootDropZoneActive(false);
    }
  };

  /** 拖动离开目标行区域时清理对应高亮（忽略内部子元素冒泡防闪烁）。 */
  const handleTreeRowDragLeave = (
    dragEvent: React.DragEvent<HTMLDivElement>,
    targetId: string,
  ): void => {
    const relatedNode = dragEvent.relatedTarget;
    if (relatedNode instanceof Node && dragEvent.currentTarget.contains(relatedNode)) return;

    setDropIndicator((prevIndicator) => {
      if (prevIndicator === null || prevIndicator.targetId !== targetId) return prevIndicator;

      return null;
    });
  };

  /** 在左侧任务树目标行上放手，落位为前同级 / 目标子任务 / 后同级。 */
  const handleTreeRowDrop = (
    dragEvent: React.DragEvent<HTMLDivElement>,
    targetId: string,
  ): void => {
    dragEvent.preventDefault();
    dragEvent.stopPropagation();

    const draggedId = draggingItemIdRef.current;
    const currentMap = itemByIdMapRef.current;
    const rowRect = dragEvent.currentTarget.getBoundingClientRect();
    const safeHeight = Math.max(1, rowRect.height);
    const ratio = (dragEvent.clientY - rowRect.top) / safeHeight;
    const dropPosition = computeDropPositionFromRatio(ratio);

    clearTreeDragState();
    if (draggedId === null) return;
    if (targetId === draggedId || isDescendantOf(targetId, draggedId, currentMap)) return;

    void commitTreeDrop({
      draggedId,
      targetId,
      position: dropPosition,
    });
  };

  /** 拖拽结束或取消时统一清空所有拖拽状态。 */
  const handleTreeRowDragEnd = (): void => {
    clearTreeDragState();
  };

  /** 拖动悬停在左侧列表底部空白区（支持将子任务移为顶级末尾或顶级项移至末尾）。 */
  const handleRootDropZoneDragOver = (dragEvent: React.DragEvent<HTMLDivElement>): void => {
    const draggedId = draggingItemIdRef.current;
    if (draggedId === null) return;

    dragEvent.preventDefault();
    dragEvent.stopPropagation();
    dragEvent.dataTransfer.dropEffect = 'move';
    setDropIndicator((prevIndicator) => {
      if (prevIndicator === null) return prevIndicator;

      return null;
    });
    if (!isRootDropZoneActive) {
      setIsRootDropZoneActive(true);
    }
  };

  /** 拖动离开底部空白区时取消高亮。 */
  const handleRootDropZoneDragLeave = (dragEvent: React.DragEvent<HTMLDivElement>): void => {
    const relatedNode = dragEvent.relatedTarget;
    if (relatedNode instanceof Node && dragEvent.currentTarget.contains(relatedNode)) return;

    setIsRootDropZoneActive(false);
  };

  /** 在底部空白区放手，将当前拖动项移为顶级任务末尾。 */
  const handleRootDropZoneDrop = (dragEvent: React.DragEvent<HTMLDivElement>): void => {
    dragEvent.preventDefault();
    dragEvent.stopPropagation();

    const draggedId = draggingItemIdRef.current;
    clearTreeDragState();
    if (draggedId === null) return;

    void commitTreeDrop({
      draggedId,
      targetId: null,
      position: 'after',
    });
  };

  /** 点击列表项选中（先 flush 旧项标题和块编辑防串写）。 */
  const handleSelectRow = async (targetRecord: ChecklistItem): Promise<void> => {
    if (selectedIdRef.current !== targetRecord.id) {
      await flushAllPendingEdits();
      syncEditorToItem(targetRecord);
    }
    setMobileView('detail');
  };

  /** 移动端返回清单列表前先落盘当前全部编辑态。 */
  const handleMobileBack = async (): Promise<void> => {
    await flushAllPendingEdits();
    setEditingBlockId(null);
    setMobileView('list');
  };

  /** 点击小圆圈立即勾选或取消完成。 */
  const handleToggleDone = async (
    clickEvent: React.MouseEvent<HTMLButtonElement>,
    targetRecord: ChecklistItem,
  ): Promise<void> => {
    clickEvent.stopPropagation();
    try {
      const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetRecord.id)}`,
        method: 'PATCH',
        body: { done: !targetRecord.done },
      });
      upsertItemInList(responseData.item);
      if (selectedIdRef.current === responseData.item.id && !titleDirtyRef.current && !blockDirtyRef.current) {
        setSaveStatusText(`已保存 ${formatClockTime(responseData.item.updatedAt)}`);
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setLoadError('更新完成状态失败');
    }
  };

  /** 修改右侧标题输入。 */
  const handleTitleChange = (changeEvent: React.ChangeEvent<HTMLInputElement>): void => {
    const nextValue = changeEvent.target.value;
    draftTitleRef.current = nextValue;
    setDraftTitle(nextValue);
    scheduleTitleAutosave();
  };

  /** 立即 PATCH 当前项的新标签列表（返回是否真正持久化成功，C1 严禁失败时假成功）。 */
  const persistTagsNow = async (targetItemId: string, nextTags: string[]): Promise<boolean> => {
    try {
      const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}`,
        method: 'PATCH',
        body: { tags: nextTags },
      });
      upsertItemInList(responseData.item);
      if (selectedIdRef.current === responseData.item.id && !titleDirtyRef.current && !blockDirtyRef.current) {
        setSaveIsError(false);
        setSaveStatusText(`已保存 ${formatClockTime(responseData.item.updatedAt)}`);
      }
      return true;
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return false;
      }
      setSaveIsError(true);
      setSaveStatusText('标签保存失败');
      return false;
    }
  };

  /** 回车添加标签（去除前导 #、大小写无关去重并立即落盘，C8）。 */
  const handleTagInputKeyDown = async (
    keyboardEvent: React.KeyboardEvent<HTMLInputElement>,
  ): Promise<void> => {
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;
    if (selectedItem === undefined) return;

    keyboardEvent.preventDefault();
    const cleanedTag = tagDraft.trim().replace(/^#+/u, '').trim();
    const cleanedLower = cleanedTag.toLowerCase();
    const alreadyHasTag = selectedItem.tags.some(
      (existingTag) => navRailMod.normalizeChecklistTag(existingTag).toLowerCase() === cleanedLower,
    );
    if (cleanedTag.length === 0 || alreadyHasTag) {
      setTagDraft('');
      return;
    }
    const nextTags = [...selectedItem.tags, cleanedTag];
    setTagDraft('');
    await persistTagsNow(selectedItem.id, nextTags);
  };

  /** 移除指定标签并立即落盘。 */
  const handleRemoveTag = async (tagToRemove: string): Promise<void> => {
    if (selectedItem === undefined) return;

    const nextTags = selectedItem.tags.filter((tagText) => tagText !== tagToRemove);
    await persistTagsNow(selectedItem.id, nextTags);
  };

  /** 执行删除指定清单项，并将直接子任务同步提升至上一级；同时 best-effort 解除该任务关联的知识库反向链接。 */
  const executeDeleteItemById = async (targetId: string): Promise<void> => {
    clearTitleTimer();
    titleDirtyRef.current = false;
    blockDirtyRef.current = false;
    setEditingBlockId(null);
    try {
      const deleteResp = await requestJson<{
        readonly ok: boolean;
        readonly deleted: boolean;
        readonly id: string;
        readonly removedKbRefLinks?: ReadonlyArray<{
          readonly itemId: string;
          readonly docId: string;
        }>;
      }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetId)}`,
        method: 'DELETE',
      });
      const currentList = itemsRef.current;
      const deletedRecord = currentList.find((record) => record.id === targetId);
      const promotedParentId = deletedRecord?.parentId ?? null;
      const remainingItems: ChecklistItem[] = [];
      for (const record of currentList) {
        if (record.id === targetId) {
          continue;
        }
        if (record.parentId === targetId) {
          remainingItems.push({ ...record, parentId: promotedParentId });
          continue;
        }
        remainingItems.push(record);
      }
      const sortedRemaining = sortChecklistRecords(remainingItems);
      setItems(sortedRemaining);
      syncKnownRevisionInBackground();

      //G C7：若删除的正是当前聚焦的顶层主题根任务，立即清理聚焦态；否则优先在当前主题作用域内选取下一条。
      const deletedFocusedRoot =
        activeTopicScope !== null
        && activeTopicScope.kind === 'root_tree'
        && activeTopicScope.rootItemId === targetId;
      let candidateItemsForNextSelection: readonly ChecklistItem[] = sortedRemaining;
      if (deletedFocusedRoot) {
        activeTopicIdRef.current = null;
        setActiveTopicId(null);
        setActiveTopicSnapshot(null);
        setFocusedTopicTagModalOpen(false);
        if (layoutModeRef.current === 'topics') {
          syncUrlSelectedItemId(null);
        }
      } else if (activeTopicScope !== null) {
        const nextScopeIds = topicModelMod.getTopicScopeItemIds(activeTopicScope, sortedRemaining);
        if (nextScopeIds.size > 0) {
          candidateItemsForNextSelection = sortedRemaining.filter((record) => nextScopeIds.has(record.id));
        }
      }

      const nextFilterMatch = navRailMod.evaluateChecklistFilter({
        items: candidateItemsForNextSelection,
        smartView: smartViewRef.current,
        selectedTags,
        searchQuery,
        nowMs: Date.now(),
        searchIndex: navRailMod.buildChecklistSearchIndex(candidateItemsForNextSelection),
        extraSearchMatchedIds: activeServerSearch?.matchedIds,
      });
      const nextTree = buildVisibleTreeNodes(candidateItemsForNextSelection, collapsedIds, nextFilterMatch);
      syncEditorToItem(nextTree[0]?.item);
      setMobileView('list');

      //M 后端已汇总被删任务的去重 `kb_ref` 引用清单（覆盖未 hydrate 直接删除的场景），异步 best-effort 解绑知识库反链。
      if (Array.isArray(deleteResp.removedKbRefLinks) && deleteResp.removedKbRefLinks.length > 0) {
        const linksToRemove = deleteResp.removedKbRefLinks;
        void (async (): Promise<void> => {
          for (const refLink of linksToRemove) {
            await syncKnowledgeBacklinkBestEffort({
              action: 'delete',
              itemId: refLink.itemId,
              docId: refLink.docId,
            });
          }
        })();
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setSaveIsError(true);
      setSaveStatusText('删除失败');
    }
  };

  /** 点击「删除」按钮时弹出红色危险二次确认框。 */
  const handleDeleteSelected = (): void => {
    if (selectedItem === undefined) return;

    const targetId = selectedItem.id;
    const targetTitle = selectedItem.title;
    setConfirmDialog({
      title: '确认删除任务',
      message: `确定删除「${targetTitle}」吗？若包含子任务，子任务将安全提升至上一级，不会丢失。`,
      confirmLabel: '确认删除',
      danger: true,
      onConfirm: async (): Promise<void> => {
        await executeDeleteItemById(targetId);
      },
    });
  };

  /** 一键折叠或展开左侧树中全部有子任务的父节点。 */
  const handleToggleCollapseAll = (): void => {
    if (hasAnyCollapsedNode) {
      setCollapsedIds(new Set());
      return;
    }
    setCollapsedIds(new Set(collapsibleParentIds));
  };

  /** 响应块内双链 `[[...]]` 或锚点 `[文字](#item:ID)` 跳转并记录返回历史栈。 */
  const handleJumpToInternalItem = React.useCallback(
    async (rawTarget: string): Promise<void> => {
      const currentItems = itemsRef.current;
      const matchedItem = findChecklistJumpTarget(rawTarget, currentItems);
      if (matchedItem === undefined) {
        setSaveIsError(true);
        setSaveStatusText(`未找到目标节点：${rawTarget}`);
        return;
      }
      const previousId = selectedIdRef.current;
      if (previousId === matchedItem.id) return;

      await flushAllPendingEdits();
      if (!navRailMod.matchesSmartView(matchedItem, smartViewRef.current, Date.now())) {
        setSmartView('all');
        setActiveSavedViewId(null);
      }
      expandAncestorsOfItem(matchedItem, currentItems);
      if (previousId !== null) {
        setNavHistory((prevStack) => [...prevStack.slice(-49), previousId]);
      }
      syncEditorToItem(matchedItem);
      scrollSidebarRowIntoView(matchedItem.id);
      setMobileView('detail');
    },
    [expandAncestorsOfItem, flushAllPendingEdits, scrollSidebarRowIntoView, syncEditorToItem],
  );

  /** 从导航历史栈返回上一个查看的清单节点。 */
  const handleNavigateBack = async (): Promise<void> => {
    if (navHistory.length === 0) return;

    const currentItems = itemsRef.current;
    let nextStack = [...navHistory];
    let targetItem: ChecklistItem | undefined;
    while (nextStack.length > 0 && targetItem === undefined) {
      const poppedId = nextStack.pop();
      if (poppedId === undefined) continue;

      targetItem = currentItems.find((record) => record.id === poppedId);
    }
    setNavHistory(nextStack);
    if (targetItem === undefined) return;

    await flushAllPendingEdits();
    if (!navRailMod.matchesSmartView(targetItem, smartViewRef.current, Date.now())) {
      setSmartView('all');
      setActiveSavedViewId(null);
    }
    expandAncestorsOfItem(targetItem, currentItems);
    syncEditorToItem(targetItem);
    scrollSidebarRowIntoView(targetItem.id);
    setMobileView('detail');
  };

  /** 在末尾或指定块下方新建块（支持 markdown / flow / mindmap 类型与初始结构化数据）。 */
  const handleAddBlock = async (addOptions?: {
    readonly blockType?: string;                       /** 块类型（默认 markdown） */
    readonly initialData?: Record<string, unknown>;    /** 可选结构化初始数据 */
    readonly insertAfterBlockId?: string;              /** 可选插入锚点块 ID */
  }): Promise<void> => {
    if (selectedItem === undefined || addingBlock) return;

    const targetItemId = selectedItem.id;
    const resolvedType = blockRegistryMod.normalizeBlockType(addOptions?.blockType);
    setAddingBlock(true);
    try {
      //G 防丢数据保护：在尚未拉取完整 blocks 明细前，必须先完成详情 hydration 才能新建块。
      if (selectedItem._summaryOnly === true) {
        const hydratedItem = await hydrateItemDetail(targetItemId);
        if (hydratedItem === undefined || hydratedItem._summaryOnly === true) {
          setSaveIsError(true);
          setSaveStatusText('详情尚未加载完成，请稍后重试');
          return;
        }
      }
      await flushAllPendingEdits();
      const requestBody: {
        readonly type: string;
        readonly content: string;
        readonly data?: Record<string, unknown>;
        readonly author: string;
        readonly authorRole: ChecklistBlockAuthorRole;
        readonly insertAfterBlockId?: string;
      } = {
        type: resolvedType,
        content: '',
        data: addOptions?.initialData,
        author: currentAuthorName,
        authorRole: 'human',
        insertAfterBlockId: addOptions?.insertAfterBlockId,
      };
      const responseData = await requestJson<{
        readonly ok: boolean;
        readonly item: ChecklistItem;
        readonly block: ChecklistBlock;
      }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}/blocks`,
        method: 'POST',
        body: requestBody,
      });
      upsertItemInList(responseData.item);
      if (resolvedType === 'markdown') {
        setEditingBlockId(responseData.block.id);
      }
      setSelectedBlockId(responseData.block.id);
      if (resolvedType !== 'markdown') {
        setEditingBlockId(null);
      }
      setSaveIsError(false);
      setSaveStatusText(`已保存 ${formatClockTime(responseData.block.updatedAt)}`);

      const newBlockIndex = responseData.item.blocks.findIndex(
        (blockRecord) => blockRecord.id === responseData.block.id,
      );
      if (newBlockIndex >= 0) {
        window.requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({
            index: newBlockIndex,
            align: 'end',
            behavior: 'smooth',
          });
        });
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setSaveIsError(true);
      setSaveStatusText('新建块失败');
    } finally {
      setAddingBlock(false);
    }
  };

  /** 进入指定块的编辑态（进入前确认已完成详情 hydration 且先刷盘旧块防丢字）。 */
  const handleStartEditBlock = async (targetBlockId: string): Promise<void> => {
    if (selectedItem !== undefined && selectedItem._summaryOnly === true) {
      const hydratedItem = await hydrateItemDetail(selectedItem.id);
      if (hydratedItem === undefined || hydratedItem._summaryOnly === true) return;
    }
    setSelectedBlockId(targetBlockId);
    if (editingBlockId === targetBlockId) return;

    if (activeBlockEditorRef.current !== null) {
      await activeBlockEditorRef.current.flushIfDirty();
    }
    setEditingBlockId(targetBlockId);
  };

  const canWriteKbRefBlock = !needsLogin
    && currentUser !== null
    && currentUser.role !== 'guest'
    && currentUser.role !== 'worker_relay';
  let kbRefToolbarTitle = '从知识库选择或输入文档 ID，插入双向关联的知识文档引用块';
  if (!canWriteKbRefBlock) {
    kbRefToolbarTitle = '当前账号无权关联知识文档';
  }
  if (canWriteKbRefBlock && selectedItem?._summaryOnly === true) {
    kbRefToolbarTitle = '请等待任务详情加载完成后再关联知识文档';
  }

  const filteredKbPickerDocs = React.useMemo(() => {
    const cleanKeyword = kbPickerSearch.trim().toLowerCase();
    if (cleanKeyword.length === 0) return kbPickerDocs;

    return kbPickerDocs.filter((docItem) => {
      if (docItem.title.toLowerCase().includes(cleanKeyword)) return true;
      if (docItem.id.toLowerCase().includes(cleanKeyword)) return true;

      for (const tagItem of docItem.tags) {
        if (tagItem.toLowerCase().includes(cleanKeyword)) return true;
      }
      return false;
    });
  }, [kbPickerDocs, kbPickerSearch]);

  React.useEffect(() => {
    return () => {
      kbPickerRequestSeqRef.current += 1;
      kbPickerAbortControllerRef.current?.abort();
      kbPickerAbortControllerRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    if (!kbPickerOpen) return;

    const handlePickerKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key === 'Escape' && !kbPickerSubmitting) {
        kbPickerRequestSeqRef.current += 1;
        kbPickerAbortControllerRef.current?.abort();
        kbPickerAbortControllerRef.current = null;
        setKbPickerOpen(false);
      }
    };
    window.addEventListener('keydown', handlePickerKeyDown);
    return () => {
      window.removeEventListener('keydown', handlePickerKeyDown);
    };
  }, [kbPickerOpen, kbPickerSubmitting]);

  /** 关闭知识文档选择器弹窗并中止在途拉取请求。 */
  const handleCloseKbRefPicker = (): void => {
    if (kbPickerSubmitting) return;

    kbPickerRequestSeqRef.current += 1;
    kbPickerAbortControllerRef.current?.abort();
    kbPickerAbortControllerRef.current = null;
    setKbPickerOpen(false);
    setKbPickerError('');
  };

  /** 打开轻量知识文档选择器弹窗：仅在条目已完成 hydration 且当前用户具备写权限时允许打开。 */
  const handleOpenKbRefPicker = (): void => {
    if (selectedItem === undefined || selectedItem._summaryOnly === true || addingBlock || !canWriteKbRefBlock) {
      return;
    }

    kbPickerAbortControllerRef.current?.abort();
    const requestEpoch = authSessionEpochRef.current;
    const requestSeq = kbPickerRequestSeqRef.current + 1;
    kbPickerRequestSeqRef.current = requestSeq;
    const controller = new AbortController();
    kbPickerAbortControllerRef.current = controller;

    setKbPickerOpen(true);
    setKbPickerLoading(true);
    setKbPickerDocs([]);
    setKbPickerDegraded(false);
    setKbPickerDegradedReason('');
    setKbPickerManualMode(false);
    setKbPickerSearch('');
    setKbPickerSelectedDocId('');
    setKbPickerManualDocId('');
    setKbPickerManualTitle('');
    setKbPickerAnchor('');
    setKbPickerNote('');
    setKbPickerError('');

    void (async (): Promise<void> => {
      try {
        const result = await fetchKnowledgeDocsForPicker({ signal: controller.signal });
        if (
          authSessionEpochRef.current !== requestEpoch
          || needsLoginRef.current
          || kbPickerRequestSeqRef.current !== requestSeq
        ) {
          return;
        }
        if (!result.available) {
          if (result.unauthorized === true) {
            setKbPickerOpen(false);
            setNeedsLogin(true);
            return;
          }
          setKbPickerDocs([]);
          setKbPickerDegraded(true);
          setKbPickerDegradedReason(result.reason);
          setKbPickerManualMode(true);
          return;
        }
        setKbPickerDocs(result.docs);
        setKbPickerDegraded(false);
        setKbPickerDegradedReason('');
        if (result.docs.length > 0 && result.docs[0] !== undefined) {
          setKbPickerSelectedDocId(result.docs[0].id);
          setKbPickerManualMode(false);
        }
        if (result.docs.length === 0) {
          setKbPickerManualMode(true);
        }
      } catch (thrownError: unknown) {
        if (thrownError instanceof DOMException && thrownError.name === 'AbortError') return;
        if (
          authSessionEpochRef.current !== requestEpoch
          || needsLoginRef.current
          || kbPickerRequestSeqRef.current !== requestSeq
        ) {
          return;
        }
        setKbPickerDocs([]);
        setKbPickerDegraded(true);
        setKbPickerDegradedReason('知识库服务当前未启用，可手动输入文档 ID');
        setKbPickerManualMode(true);
      } finally {
        if (kbPickerAbortControllerRef.current === controller) {
          kbPickerAbortControllerRef.current = null;
        }
        if (
          authSessionEpochRef.current === requestEpoch
          && !needsLoginRef.current
          && kbPickerRequestSeqRef.current === requestSeq
        ) {
          setKbPickerLoading(false);
        }
      }
    })();
  };

  /** 确认新建 `kb_ref` 知识文档引用块：先持久化到 CTList，再 best-effort 写入知识库双向反链。 */
  const handleConfirmKbRefBlock = async (): Promise<void> => {
    if (
      selectedItem === undefined
      || selectedItem._summaryOnly === true
      || addingBlock
      || kbPickerSubmitting
      || !canWriteKbRefBlock
    ) {
      return;
    }

    const useManualInput = kbPickerDegraded || kbPickerManualMode;
    let targetDocId = kbPickerSelectedDocId.trim();
    let resolvedTitle = '';
    if (!useManualInput) {
      const matchedDoc = kbPickerDocs.find((docItem) => docItem.id === targetDocId);
      if (matchedDoc !== undefined) {
        resolvedTitle = matchedDoc.title;
      }
    }
    if (useManualInput) {
      targetDocId = kbPickerManualDocId.trim();
      resolvedTitle = kbPickerManualTitle.trim();
    }

    if (!blockRegistryMod.isSafeKbRefDocId(targetDocId)) {
      setKbPickerError('文档 ID 格式无效：仅允许 1~128 位字母、数字、点、下划线或短横线，且禁止包含 .. 或斜杠');
      return;
    }
    if (resolvedTitle.length === 0) {
      resolvedTitle = targetDocId;
    }
    const cleanAnchor = kbPickerAnchor.trim().replace(/^#+/u, '').trim();
    let hasControlCharInAnchor = false;
    for (let idx = 0; idx < cleanAnchor.length; idx += 1) {
      const code = cleanAnchor.charCodeAt(idx);
      if (code <= 0x1f || code === 0x7f) {
        hasControlCharInAnchor = true;
        break;
      }
    }
    if (cleanAnchor.length > 128 || hasControlCharInAnchor) {
      setKbPickerError('小节锚点长度不能超过 128 个字符且不能含控制字符');
      return;
    }
    const cleanNote = kbPickerNote.trim();

    const targetItemId = selectedItem.id;
    const requestEpoch = authSessionEpochRef.current;
    setKbPickerSubmitting(true);
    setAddingBlock(true);
    setKbPickerError('');
    try {
      await flushAllPendingEdits();
      if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
        return;
      }
      const kbRefData = blockRegistryMod.createInitialKbRefData({
        docId: targetDocId,
        title: resolvedTitle,
        headingAnchor: cleanAnchor,
      });
      const responseData = await requestJson<{
        readonly ok: boolean;
        readonly item: ChecklistItem;
        readonly block: ChecklistBlock;
      }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}/blocks`,
        method: 'POST',
        body: {
          type: 'kb_ref',
          title: resolvedTitle,
          content: cleanNote,
          data: kbRefData,
          author: currentAuthorName,
          authorRole: 'human',
        },
      });

      if (authSessionEpochRef.current !== requestEpoch || needsLoginRef.current) {
        return;
      }

      upsertItemInList(responseData.item);
      setSelectedBlockId(responseData.block.id);
      setEditingBlockId(null);
      setKbPickerOpen(false);
      setSaveIsError(false);
      setSaveStatusText(`已保存 ${formatClockTime(responseData.block.updatedAt)}`);

      const newBlockIndex = responseData.item.blocks.findIndex(
        (blockRecord) => blockRecord.id === responseData.block.id,
      );
      if (newBlockIndex >= 0) {
        window.requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({
            index: newBlockIndex,
            align: 'end',
            behavior: 'smooth',
          });
        });
      }

      //M best-effort 异步写入知识库双向反链（失败仅静默提示，绝不阻塞或回滚已落盘的 CTList 引用块）。
      void (async (): Promise<void> => {
        const synced = await syncKnowledgeBacklinkBestEffort({
          action: 'create',
          itemId: targetItemId,
          docId: targetDocId,
          label: resolvedTitle,
          snippet: cleanNote,
        });
        if (!synced && authSessionEpochRef.current === requestEpoch && !needsLoginRef.current) {
          showSyncNotice('已保存引用块（知识库反链暂未同步）', false);
        }
      })();
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setKbPickerOpen(false);
        setNeedsLogin(true);
        return;
      }
      let message = '关联知识文档失败，请稍后重试';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message;
      }
      setKbPickerError(message);
    } finally {
      setKbPickerSubmitting(false);
      setAddingBlock(false);
    }
  };

  /** 删除指定块（若删除的是 `kb_ref` 块且同任务无其余指向同一文档的引用块，则 best-effort 解绑知识库反链）。 */
  const handleDeleteBlock = async (targetBlockId: string): Promise<void> => {
    if (selectedItem === undefined) return;

    const targetItemId = selectedItem.id;
    const targetBlockRecord = selectedItem.blocks.find((blockRecord) => blockRecord.id === targetBlockId);
    let deletedKbRefDocId: string | null = null;
    if (
      targetBlockRecord !== undefined
      && blockRegistryMod.normalizeBlockType(targetBlockRecord.type) === 'kb_ref'
      && isPlainDataRecord(targetBlockRecord.data)
      && blockRegistryMod.isSafeKbRefDocId(targetBlockRecord.data.docId)
    ) {
      deletedKbRefDocId = targetBlockRecord.data.docId;
    }
    if (editingBlockId === targetBlockId) {
      blockDirtyRef.current = false;
      setEditingBlockId(null);
    }
    if (selectedBlockId === targetBlockId) {
      setSelectedBlockId(null);
    }
    try {
      const responseData = await requestJson<{
        readonly ok: boolean;
        readonly item: ChecklistItem;
        readonly deletedBlockId: string;
      }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}/blocks/${encodeURIComponent(targetBlockId)}`,
        method: 'DELETE',
      });
      upsertItemInList(responseData.item);
      setToggledBlockIds((prevSet) => {
        if (!prevSet.has(targetBlockId)) return prevSet;

        const nextSet = new Set(prevSet);
        nextSet.delete(targetBlockId);
        return nextSet;
      });
      setActiveViewByBlockId((prevMap) => {
        if (prevMap[targetBlockId] === undefined) return prevMap;

        const nextMap = { ...prevMap };
        delete nextMap[targetBlockId];
        return nextMap;
      });
      if (!titleDirtyRef.current && !blockDirtyRef.current) {
        setSaveIsError(false);
        setSaveStatusText(`已保存 ${formatClockTime(responseData.item.updatedAt)}`);
      }
      if (deletedKbRefDocId !== null) {
        const stillReferencesSameDoc = responseData.item.blocks.some(
          (blockRecord) =>
            blockRegistryMod.normalizeBlockType(blockRecord.type) === 'kb_ref'
            && isPlainDataRecord(blockRecord.data)
            && blockRecord.data.docId === deletedKbRefDocId,
        );
        if (!stillReferencesSameDoc) {
          void syncKnowledgeBacklinkBestEffort({
            action: 'delete',
            itemId: targetItemId,
            docId: deletedKbRefDocId,
          });
        }
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setSaveIsError(true);
      setSaveStatusText('删除块失败');
    }
  };

  /** 管理员对指定 AI 署名块提交认可 / 批注 / 打回修改（#915）。 */
  const handleReviewBlock = async (
    targetBlockId: string,
    reviewInput: {
      readonly status: ChecklistBlockReviewStatus;
      readonly note?: string;
    },
  ): Promise<void> => {
    if (selectedItem === undefined) return;

    const targetItemId = selectedItem.id;
    const cleanNote = (reviewInput.note ?? '').trim();
    const requestPayload: Record<string, unknown> = {
      status: reviewInput.status,
      reviewer: currentAuthorName,
    };
    if (cleanNote.length > 0) {
      requestPayload.note = cleanNote;
    }

    try {
      const responseData = await requestJson<{
        readonly ok: boolean;
        readonly item?: ChecklistItem;
        readonly block?: ChecklistBlock;
        readonly review?: ChecklistBlockReview;
      }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(targetItemId)}/blocks/${encodeURIComponent(targetBlockId)}/review`,
        method: 'POST',
        body: requestPayload,
      });

      if (responseData.item !== undefined) {
        upsertItemInList(responseData.item);
      }
      if (responseData.item === undefined) {
        const resolvedReview: ChecklistBlockReview = responseData.block?.review ?? responseData.review ?? {
          status: reviewInput.status,
          ...(cleanNote.length > 0 && { note: cleanNote }),
          reviewer: currentAuthorName,
          reviewedAt: Date.now(),
        };
        bumpHydrateSeqForItem(targetItemId);
        inflightHydrateMapRef.current.delete(targetItemId);
        setItems((prevItems) => prevItems.map((record) => {
          if (record.id !== targetItemId) return record;

          const nextBlocks = record.blocks.map((blockEntry) => {
            if (blockEntry.id !== targetBlockId) return blockEntry;
            if (responseData.block !== undefined) return responseData.block;

            return {
              ...blockEntry,
              review: resolvedReview,
            };
          });
          return {
            ...record,
            blocks: nextBlocks,
            updatedAt: Date.now(),
          };
        }));
      }

      if (!titleDirtyRef.current && !blockDirtyRef.current) {
        setSaveIsError(false);
        let feedbackText = '✓ 已认可 AI 块';
        if (reviewInput.status === 'commented') {
          feedbackText = '💬 已提交审核批注';
        }
        if (reviewInput.status === 'changes_requested') {
          feedbackText = '✎ 已打回让 AI 修改';
        }
        setSaveStatusText(feedbackText);
      }
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      setSaveIsError(true);
      setSaveStatusText('提交审核标注失败');
    }
  };

  /** 切换单个块的展开/收起状态（记录在 toggledBlockIds 中翻转前 3 块/后继块默认态）。 */
  const handleToggleExpandBlock = (targetBlockId: string): void => {
    setToggledBlockIds((prevSet) => {
      const nextSet = new Set(prevSet);
      if (nextSet.has(targetBlockId)) {
        nextSet.delete(targetBlockId);
        return nextSet;
      }
      nextSet.add(targetBlockId);
      return nextSet;
    });
  };

  /** 块编辑脏态同步到顶部轻量状态栏。 */
  const handleBlockDirtyChange = React.useCallback((isDirty: boolean): void => {
    blockDirtyRef.current = isDirty;
    if (isDirty) {
      setSaveIsError(false);
      setSaveStatusText('编辑中…');
    }
  }, []);

  /** 文本块 3 秒自动保存回调。 */
  const handleAutoSaveBlock = React.useCallback(
    async (targetBlockId: string, markdownText: string): Promise<void> => {
      const currentItemId = selectedIdRef.current;
      if (currentItemId === null) return;

      await persistBlockContent(currentItemId, targetBlockId, markdownText);
    },
    [persistBlockContent],
  );

  /** 结构化视角（表格/清单/图解/画布/导图/图片/知识引用/自定义）增量保存回调：显式绑定所属 itemId，默认视角同步写 `data` 与可选 `title`/`content`。 */
  const handleSaveStructuredViewBlock = React.useCallback(
    async (saveSpec: {
      readonly itemId: string;
      readonly blockId: string;
      readonly activeView: string;
      readonly defaultViewType: string;
      readonly nextData: Record<string, unknown>;
      readonly title?: string;
      readonly content?: string;
    }): Promise<void> => {
      const requestEpoch = authSessionEpochRef.current;
      const patchPayload = buildStructuredViewPatch(
        saveSpec.activeView,
        saveSpec.defaultViewType,
        saveSpec.nextData,
        {
          title: saveSpec.title,
          content: saveSpec.content,
        },
      );
      await persistBlockPatch(saveSpec.itemId, saveSpec.blockId, patchPayload, true);

      //M `kb_ref` 卡片更新标题或摘录落盘成功后，异步 best-effort 同步知识库反链元数据（不阻塞主保存流程）。
      if (
        authSessionEpochRef.current === requestEpoch
        && !needsLoginRef.current
        && saveSpec.activeView === 'kb_ref'
        && blockRegistryMod.isSafeKbRefDocId(saveSpec.nextData.docId)
      ) {
        let syncLabel = '';
        if (typeof saveSpec.title === 'string' && saveSpec.title.trim().length > 0) {
          syncLabel = saveSpec.title.trim();
        }
        if (syncLabel.length === 0 && typeof saveSpec.nextData.title === 'string') {
          syncLabel = saveSpec.nextData.title.trim();
        }
        let syncSnippet = '';
        if (typeof saveSpec.content === 'string') {
          syncSnippet = saveSpec.content.trim();
        }
        void syncKnowledgeBacklinkBestEffort({
          action: 'create',
          itemId: saveSpec.itemId,
          docId: saveSpec.nextData.docId,
          label: syncLabel,
          snippet: syncSnippet,
        });
      }
    },
    [persistBlockPatch],
  );

  /** 原地切换单个块的当前查看视角（切换前若正在编辑该块文本视角则先刷盘）。 */
  const handleSwitchBlockView = React.useCallback(
    async (targetBlockId: string, nextViewType: string): Promise<void> => {
      if (editingBlockId === targetBlockId) {
        if (activeBlockEditorRef.current !== null) {
          await activeBlockEditorRef.current.flushIfDirty();
        }
        setEditingBlockId(null);
      }
      setAutoEditViewKey(null);
      setActiveViewByBlockId((prevMap) => ({
        ...prevMap,
        [targetBlockId]: nextViewType,
      }));
    },
    [editingBlockId],
  );

  /** 将当前查看视角设为该块的默认优先展示引擎（PATCH `{ type: targetView }`）。 */
  const handleSetDefaultBlockView = React.useCallback(
    async (targetBlockId: string, targetViewType: string): Promise<void> => {
      const currentItemId = selectedIdRef.current;
      if (currentItemId === null) return;

      if (editingBlockId === targetBlockId && activeBlockEditorRef.current !== null) {
        await activeBlockEditorRef.current.flushIfDirty();
      }
      await persistBlockPatch(currentItemId, targetBlockId, { type: targetViewType });
    },
    [editingBlockId, persistBlockPatch],
  );

  /** 通过 `+ 视角` 为同一个块追加一个新视角并立即切到该视角编辑。 */
  const handleAddBlockView = React.useCallback(
    async (targetBlockId: string, newViewType: string): Promise<void> => {
      const currentItemId = selectedIdRef.current;
      if (currentItemId === null) return;

      if (editingBlockId === targetBlockId) {
        if (activeBlockEditorRef.current !== null) {
          await activeBlockEditorRef.current.flushIfDirty();
        }
        setEditingBlockId(null);
      }

      let fallbackTitle = draftTitleRef.current.trim();
      if (fallbackTitle.length === 0) {
        fallbackTitle = '中心主题';
      }
      const initialViewPayload = blockRegistryMod.createInitialViewPayload(newViewType, fallbackTitle);
      const viewsPatch: Record<string, unknown> = {};
      viewsPatch[newViewType] = initialViewPayload;

      await persistBlockPatch(currentItemId, targetBlockId, { views: viewsPatch });
      setSelectedBlockId(targetBlockId);
      setActiveViewByBlockId((prevMap) => ({
        ...prevMap,
        [targetBlockId]: newViewType,
      }));
      if (newViewType === 'markdown') {
        setAutoEditViewKey(null);
        setEditingBlockId(targetBlockId);
        return;
      }
      setAutoEditViewKey(`${targetBlockId}:${newViewType}`);
    },
    [editingBlockId, persistBlockPatch],
  );

  /** 文本块完成编辑回调：保存内容并退回阅读态。 */
  const handleFinishEditBlock = React.useCallback(
    async (targetBlockId: string, markdownText: string): Promise<void> => {
      const currentItemId = selectedIdRef.current;
      if (currentItemId !== null) {
        await persistBlockContent(currentItemId, targetBlockId, markdownText);
      }
      setEditingBlockId((prevId) => {
        if (prevId === targetBlockId) return null;

        return prevId;
      });
    },
    [persistBlockContent],
  );

  /** 保存单个块的统一标题（PATCH `{ title }`，全类型块通用）。 */
  const handleSaveBlockTitle = React.useCallback(
    async (targetBlockId: string, nextTitle: string): Promise<void> => {
      const currentItemId = selectedIdRef.current;
      if (currentItemId === null) return;

      await persistBlockPatch(currentItemId, targetBlockId, { title: nextTitle.trim() });
    },
    [persistBlockPatch],
  );

  /** 记录当前是否有块处于行内块标题编辑中（供 10s 热同步避让）。 */
  const handleBlockTitleEditingChange = React.useCallback((isEditingTitle: boolean): void => {
    editingBlockTitleRef.current = isEditingTitle;
  }, []);

  /** 顶部工具栏快捷滚到顶部块。 */
  const handleScrollToTop = (): void => {
    if (selectedItem === undefined || selectedItem.blocks.length === 0) return;

    virtuosoRef.current?.scrollToIndex({ index: 0, align: 'start', behavior: 'smooth' });
  };

  /** 顶部工具栏快捷滚到底部块。 */
  const handleScrollToBottom = (): void => {
    if (selectedItem === undefined || selectedItem.blocks.length === 0) return;

    virtuosoRef.current?.scrollToIndex({
      index: selectedItem.blocks.length - 1,
      align: 'end',
      behavior: 'smooth',
    });
  };

  /** 切换顶层页面模式（工作清单 <-> 待拍板极简决策卡片中心），并同步 URL `?view=decisions`。 */
  const handleSwitchPageMode = React.useCallback(
    async (nextMode: ChecklistPageMode): Promise<void> => {
      if (nextMode === 'decisions') {
        await flushAllPendingEdits();
        setPageMode('decisions');
        syncUrlPageMode('decisions');
        void loadDecisions();
        return;
      }
      setPageMode('checklist');
      setFocusDecisionId(null);
      syncUrlPageMode('checklist');
    },
    [flushAllPendingEdits, loadDecisions],
  );

  /** 在决策卡片中心提交管理员拍板结果（POST ../api/decisions/:id/resolve）。 */
  const handleResolveDecision = React.useCallback(
    async (
      resolveInput: decisionCenterMod.SubmitDecisionResolutionInput,
    ): Promise<decisionCenterMod.SubmitDecisionResolutionResult> => {
      try {
        const resPayload = await requestJson<{
          readonly ok: boolean;
          readonly item?: ChecklistItem;
          readonly decision: decisionCenterMod.DecisionCardRecord;
        }>({
          url: `${DECISIONS_API_URL}/${encodeURIComponent(resolveInput.cardId)}/resolve`,
          method: 'POST',
          body: {
            selectedOption: resolveInput.selectedOption,
            ...(resolveInput.note !== undefined && resolveInput.note.length > 0 && { note: resolveInput.note }),
            resolvedBy: currentAuthorName,
          },
        });
        if (resPayload.item !== undefined) {
          upsertItemInList(resPayload.item);
        }
        await loadDecisions();
        showSyncNotice('已拍板提交并写入任务留痕');
        return { ok: true };
      } catch (thrownError: unknown) {
        if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
          setNeedsLogin(true);
          return { ok: false, error: '登录已失效，请重新登录' };
        }
        let errText = '提交拍板失败，请稍后重试';
        if (thrownError instanceof Error && thrownError.message.length > 0) {
          errText = thrownError.message;
        }
        return { ok: false, error: errText };
      }
    },
    [currentAuthorName, loadDecisions, showSyncNotice, upsertItemInList],
  );

  /** 从决策卡片中心跳转查看绑定的 CTList 清单项完整块流。 */
  const handleOpenItemFromDecision = React.useCallback(
    (itemId: string): void => {
      const targetRecord = itemsRef.current.find((record) => record.id === itemId);
      setPageMode('checklist');
      setLayoutMode('tree');
      writeStoredLayoutMode('tree');
      setActiveTopicId(null);
      setActiveTopicSnapshot(null);
      setFocusDecisionId(null);
      syncUrlPageMode('checklist');
      if (targetRecord !== undefined) {
        if (!navRailMod.matchesSmartView(targetRecord, smartViewRef.current, Date.now())) {
          setSmartView('all');
          setActiveSavedViewId(null);
        }
        expandAncestorsOfItem(targetRecord, itemsRef.current);
        syncEditorToItem(targetRecord);
        scrollSidebarRowIntoView(targetRecord.id);
        setMobileView('detail');
      }
    },
    [expandAncestorsOfItem, scrollSidebarRowIntoView, syncEditorToItem],
  );

  /** 切换清单顶层视图布局（主题块总览 ⇄ 全量树形清单），切到树形时退出单主题聚焦恢复全量兼容视图。 */
  const handleSwitchLayoutMode = React.useCallback(
    async (nextLayout: topicModelMod.ChecklistLayoutMode): Promise<void> => {
      if (nextLayout === 'topics') {
        await flushAllPendingEdits();
        //G C5：切回主题块总览时清理地址栏 `?item=`，避免刷新时被旧深度链接永久劫持回 tree 模式。
        syncUrlSelectedItemId(null);
      }
      setPageMode('checklist');
      syncUrlPageMode('checklist');
      layoutModeRef.current = nextLayout;
      activeTopicIdRef.current = null;
      setLayoutMode(nextLayout);
      writeStoredLayoutMode(nextLayout);
      setActiveTopicId(null);
      setActiveTopicSnapshot(null);
      setFocusedTopicTagModalOpen(false);
    },
    [flushAllPendingEdits],
  );

  /** 切换主题块总览的分组模式（按主题树 / 按标签）并写入 localStorage。 */
  const handleTopicGroupingModeChange = React.useCallback(
    (nextGrouping: topicModelMod.TopicGroupingMode): void => {
      setTopicGroupingMode(nextGrouping);
      writeStoredTopicGroupingMode(nextGrouping);
    },
    [],
  );

  /** 从主题块卡片（或下拉预览任务）进入「聚焦单主题模式」，自动锁定左树作用域并选中首条活跃任务或目标任务。 */
  const handleEnterTopic = React.useCallback(
    (topic: topicModelMod.TopicBlockSummary, focusItemId?: string): void => {
      setPageMode('checklist');
      activeTopicIdRef.current = topic.id;
      setActiveTopicId(topic.id);
      setActiveTopicSnapshot(topic);
      setSelectedTags([]);
      setSearchQuery('');
      setActiveSavedViewId(null);

      const currentItems = itemsRef.current;
      const scopeIds = topicModelMod.getTopicScopeItemIds(topic, currentItems);

      let chosenItem: ChecklistItem | undefined;
      if (focusItemId !== undefined) {
        chosenItem = currentItems.find((record) => record.id === focusItemId);
      }
      if (chosenItem === undefined && topic.previewTasks.length > 0) {
        const firstPreviewId = topic.previewTasks[0]?.id;
        if (firstPreviewId !== undefined) {
          chosenItem = currentItems.find((record) => record.id === firstPreviewId);
        }
      }
      if (chosenItem === undefined && topic.rootItemId !== undefined) {
        chosenItem = currentItems.find((record) => record.id === topic.rootItemId);
      }
      if (chosenItem === undefined) {
        chosenItem = currentItems.find((record) => scopeIds.has(record.id));
      }

      //G C6：进入主题时重置过严的 smartView（如 ai_ready / ai_claimed / recent / done），避免非空主题出现幽灵空列表。
      if (topic.todoCount === 0 || chosenItem?.done === true) {
        setSmartView('all');
      } else if (smartViewRef.current !== 'todo' && smartViewRef.current !== 'all') {
        setSmartView('todo');
      }

      if (topic.rootItemId !== undefined) {
        expandParentNode(topic.rootItemId);
      }
      if (chosenItem !== undefined) {
        expandAncestorsOfItem(chosenItem, currentItems);
        syncEditorToItem(chosenItem);
        setMobileView(focusItemId !== undefined ? 'detail' : 'list');
      } else {
        setMobileView('list');
      }
    },
    [expandAncestorsOfItem, syncEditorToItem],
  );

  /** 从聚焦主题模式返回全部主题块总览（先落盘未保存编辑并清理 `?item=`，C5）。 */
  const handleBackToAllTopics = React.useCallback(async (): Promise<void> => {
    await flushAllPendingEdits();
    layoutModeRef.current = 'topics';
    activeTopicIdRef.current = null;
    syncUrlSelectedItemId(null);
    setActiveTopicId(null);
    setActiveTopicSnapshot(null);
    setFocusedTopicTagModalOpen(false);
    setLayoutMode('topics');
    writeStoredLayoutMode('topics');
  }, [flushAllPendingEdits]);

  /** 在主题块卡片或聚焦条内 PATCH 更新顶层根任务的标签列表（C1：仅持久化成功才提示成功，失败抛错保持弹窗打开）。 */
  const handleUpdateRootTopicTags = React.useCallback(
    async (rootItemId: string, nextTags: string[]): Promise<void> => {
      const savedOk = await persistTagsNow(rootItemId, nextTags);
      if (!savedOk) {
        showSyncNotice('主题标签保存失败，请检查登录状态或网络后重试', true);
        throw new Error('主题标签保存失败，请重试');
      }
      showSyncNotice('已保存主题标签');
    },
    [showSyncNotice],
  );

  /** 在主题块总览中新建一条顶层主题根任务（POST ../api/checklist/items）。 */
  const handleCreateRootTopic = React.useCallback(
    async (input: topicBlocksMod.CreateRootTopicInput): Promise<void> => {
      try {
        const responseData = await requestJson<{ readonly ok: boolean; readonly item: ChecklistItem }>({
          url: ITEMS_API_URL,
          method: 'POST',
          body: {
            title: input.title,
            tags: [...input.tags],
          },
        });
        upsertItemInList(responseData.item);
        showSyncNotice(`已创建主题「${responseData.item.title}」`);
      } catch (thrownError: unknown) {
        if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
          setNeedsLogin(true);
          return;
        }
        showSyncNotice('创建主题失败，请稍后重试', true);
      }
    },
    [setNeedsLogin, showSyncNotice, upsertItemInList],
  );

  /** 在主题块总览中新建一个自定义标签主题块（与 SavedVirtualView 共享持久化存储）。 */
  const handleCreateCustomTopic = React.useCallback(
    (input: topicBlocksMod.SaveCustomTopicInput): void => {
      const createdView: navRailMod.SavedVirtualView = {
        id: `topic_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`,
        name: input.name,
        tags: [...input.tags],
        color: input.color,
      };
      setSavedViews((prevViews) => {
        const nextViews = [...prevViews, createdView];
        navRailMod.writeStoredSavedViews(nextViews);
        return nextViews;
      });
      showSyncNotice(`已创建标签主题「${input.name}」`);
    },
    [showSyncNotice],
  );

  /** 更新已有自定义标签主题块的名称、标签与强调色。 */
  const handleUpdateCustomTopic = React.useCallback(
    (savedViewId: string, input: topicBlocksMod.SaveCustomTopicInput): void => {
      setSavedViews((prevViews) => {
        const nextViews = prevViews.map((entry) => {
          if (entry.id !== savedViewId) return entry;

          return {
            ...entry,
            name: input.name,
            tags: [...input.tags],
            color: input.color,
          };
        });
        navRailMod.writeStoredSavedViews(nextViews);
        return nextViews;
      });
      showSyncNotice(`已更新主题「${input.name}」`);
    },
    [showSyncNotice],
  );

  /** 删除自定义标签主题块；若当前正处于该主题聚焦态则一并退出聚焦返回总览。 */
  const handleDeleteCustomTopic = React.useCallback(
    (savedViewId: string): void => {
      handleDeleteSavedView(savedViewId);
      if (activeTopicId === `custom:${savedViewId}`) {
        layoutModeRef.current = 'topics';
        activeTopicIdRef.current = null;
        syncUrlSelectedItemId(null);
        setActiveTopicId(null);
        setActiveTopicSnapshot(null);
        setLayoutMode('topics');
        writeStoredLayoutMode('topics');
      }
      showSyncNotice('已删除自定义标签主题');
    },
    [activeTopicId, handleDeleteSavedView, showSyncNotice],
  );

  //M C7：聚焦主题根任务被删除或降级（不再是顶层根），或自定义主题被删除时，自动退出单主题聚焦避免僵尸横幅。
  React.useEffect(() => {
    if (activeTopicId === null || activeTopicSnapshot === null) return;

    if (activeTopicSnapshot.kind === 'root_tree' && activeTopicSnapshot.rootItemId !== undefined) {
      const rootRecord = itemByIdMap.get(activeTopicSnapshot.rootItemId);
      const rawParentId = rootRecord?.parentId ?? null;
      const isDemoted =
        rootRecord !== undefined
        && rawParentId !== null
        && rawParentId.trim().length > 0
        && rawParentId !== rootRecord.id
        && itemByIdMap.has(rawParentId);
      if (rootRecord === undefined || isDemoted) {
        activeTopicIdRef.current = null;
        setActiveTopicId(null);
        setActiveTopicSnapshot(null);
        setFocusedTopicTagModalOpen(false);
        if (layoutModeRef.current === 'topics') {
          syncUrlSelectedItemId(null);
        }
        showSyncNotice(
          rootRecord === undefined ? '当前聚焦主题已删除，已退出主题聚焦' : '当前主题已移入其他父任务，已退出主题聚焦',
        );
      }
      return;
    }

    if (activeTopicSnapshot.kind === 'custom_tag' && activeTopicSnapshot.savedViewId !== undefined) {
      const stillExists = savedViews.some((entry) => entry.id === activeTopicSnapshot.savedViewId);
      if (!stillExists) {
        activeTopicIdRef.current = null;
        setActiveTopicId(null);
        setActiveTopicSnapshot(null);
        setFocusedTopicTagModalOpen(false);
        if (layoutModeRef.current === 'topics') {
          syncUrlSelectedItemId(null);
        }
        showSyncNotice('当前自定义主题已删除，已退出主题聚焦');
      }
    }
  }, [activeTopicId, activeTopicSnapshot, itemByIdMap, savedViews, showSyncNotice]);

  /** 从任务详情头便捷派单栏向目标协作节点投递任务并回写派单回执块。 */
  const handleDispatchExternalAi = async (): Promise<void> => {
    if (selectedItem === undefined || dispatchingItem) return;

    const cleanTarget = dispatchTarget.trim();
    if (cleanTarget.length === 0) {
      setSaveIsError(true);
      setSaveStatusText('请填写派单目标节点（例如 @worker-id）');
      return;
    }

    setDispatchingItem(true);
    setSaveIsError(false);
    setSaveStatusText(`正在派单给 ${cleanTarget}…`);
    try {
      await flushAllPendingEdits();
      const dispatchRes = await requestJson<{
        readonly ok: boolean;
        readonly item: ChecklistItem;
        readonly dispatched: { readonly workerId: string; readonly displayName: string; readonly relayMessageId: number };
      }>({
        url: `${ITEMS_API_URL}/${encodeURIComponent(selectedItem.id)}/dispatch`,
        method: 'POST',
        body: {
          target: cleanTarget,
          ...(dispatchMessage.trim().length > 0 && { message: dispatchMessage.trim() }),
          author: currentAuthorName,
        },
      });
      upsertItemInList(dispatchRes.item);
      setDispatchMessage('');
      setSaveIsError(false);
      setSaveStatusText(
        `已派单给 ${dispatchRes.dispatched.displayName}（#${String(dispatchRes.dispatched.relayMessageId)}）`,
      );
    } catch (thrownError: unknown) {
      if (thrownError instanceof ChecklistHttpError && thrownError.statusCode === 401) {
        setNeedsLogin(true);
        return;
      }
      let errMsg = '派单失败';
      if (thrownError instanceof Error && thrownError.message.length > 0) {
        errMsg = thrownError.message;
      }
      setSaveIsError(true);
      setSaveStatusText(errMsg);
    } finally {
      setDispatchingItem(false);
    }
  };

  //G 未鉴权状态：展示居中极简账号密码登录框。
  if (needsLogin) {
    return (
      <div className="chk-login-page">
        <form
          className="chk-login-card"
          onSubmit={(formEvent) => {
            void handleLoginSubmit(formEvent);
          }}
        >
          <h1 className="chk-login-title">CTList · 内容任务清单</h1>
          <input
            className="chk-login-field"
            type="text"
            placeholder="账号"
            autoComplete="username"
            value={loginUsername}
            onChange={(event) => setLoginUsername(event.target.value)}
            autoFocus
          />
          <input
            className="chk-login-field"
            type="password"
            placeholder="密码"
            autoComplete="current-password"
            value={loginPassword}
            onChange={(event) => setLoginPassword(event.target.value)}
          />
          {loginError.length > 0 && <div className="chk-login-error">{loginError}</div>}
          <button className="chk-login-submit" type="submit" disabled={loginPending}>
            {loginPending && '登录中…'}
            {!loginPending && '登录'}
          </button>
        </form>
      </div>
    );
  }

  //G 待拍板极简大按钮决策卡片中心视图（兼容 ?view=decisions 与 /decisions 直达）。
  if (pageMode === 'decisions') {
    return (
      <div className="chk-decision-shell">
        <decisionCenterMod.DecisionCenter
          decisions={decisions}
          pendingCount={decisionPendingCount}
          resolvedCount={decisionResolvedCount}
          loading={decisionsLoading}
          errorText={decisionsError}
          focusCardId={focusDecisionId}
          isBossAdmin={isBossAdminUser}
          nowMs={nowTickMs}
          onResolveDecision={handleResolveDecision}
          onOpenChecklistItem={handleOpenItemFromDecision}
          onRefresh={() => {
            void loadDecisions();
          }}
          onBackToChecklist={() => {
            void handleSwitchPageMode('checklist');
          }}
        />
      </div>
    );
  }

  const activeThemeMeta = THEME_META_MAP[themeMode];
  const themeIconText = activeThemeMeta.icon;
  const themeAriaLabel = `当前主题：${activeThemeMeta.label}（点击切换至${THEME_META_MAP[activeThemeMeta.next].label}）`;

  //G 主题块总览入口视图（兼容 ⇄ 传统树形清单；当用户进入单主题聚焦态时无缝切入两栏树+块编辑区）。
  if (layoutMode === 'topics' && activeTopicScope === null) {
    return (
      <topicBlocksMod.TopicBlocksView
        blocks={filteredTopicBlocks}
        overviewStats={topicOverviewStats}
        groupingMode={topicGroupingMode}
        searchQuery={topicSearchQuery}
        loading={loading}
        manualSyncing={manualSyncing}
        syncNoticeText={syncNoticeText}
        syncNoticeIsError={syncNoticeIsError}
        decisionPendingCount={decisionPendingCount}
        tagFacets={tagFacets}
        themeIconText={themeIconText}
        themeAriaLabel={themeAriaLabel}
        currentAuthorName={currentAuthorName}
        onGroupingModeChange={handleTopicGroupingModeChange}
        onSearchQueryChange={setTopicSearchQuery}
        onSwitchToTree={() => {
          void handleSwitchLayoutMode('tree');
        }}
        onSwitchToDecisions={() => {
          void handleSwitchPageMode('decisions');
        }}
        onEnterTopic={handleEnterTopic}
        onUpdateRootTags={handleUpdateRootTopicTags}
        onCreateRootTopic={handleCreateRootTopic}
        onCreateCustomTopic={handleCreateCustomTopic}
        onUpdateCustomTopic={handleUpdateCustomTopic}
        onDeleteCustomTopic={handleDeleteCustomTopic}
        onManualSync={() => {
          void handleManualSyncData();
        }}
        onToggleTheme={handleToggleTheme}
      />
    );
  }

  let statusClassName = 'chk-save-status';
  if (saveIsError) {
    statusClassName = 'chk-save-status is-error';
  }

  let accountNoticeClassName = 'chk-account-notice';
  if (accountNoticeIsError) {
    accountNoticeClassName = 'chk-account-notice is-error';
  }

  const isSelectedSummaryPending = selectedItem?._summaryOnly === true;
  const isSelectedHydrateError =
    isSelectedSummaryPending
    && selectedItem !== undefined
    && hydrateErrorItemId === selectedItem.id
    && hydrateErrorText.length > 0;
  const isSelectedHydrating =
    isSelectedSummaryPending
    && !isSelectedHydrateError
    && (selectedItem === undefined || hydratingItemId === null || hydratingItemId === selectedItem.id);

  let blockCount = selectedItem?.blocks.length ?? 0;
  if (isSelectedSummaryPending && typeof selectedItem?.blockCount === 'number') {
    blockCount = selectedItem.blockCount;
  }

  let shellClassName = 'chk-shell';
  if (isResizingSplit) {
    shellClassName = 'chk-shell is-resizing';
  }
  const shellStyle = { '--chk-sidebar-width': `${String(sidebarWidth)}px` } as React.CSSProperties;

  let displayUsernameLabel = '@local';
  if (currentUser !== null && currentUser.username.length > 0) {
    displayUsernameLabel = `@${currentUser.username}`;
  }
  let displayRoleLabel = 'member';
  if (currentUser !== null && currentUser.role.length > 0) {
    displayRoleLabel = currentUser.role;
  }

  let collapseAllLabel = '折叠全部';
  let collapseAllTitle = '一键折叠全部有子任务的节点';
  if (hasAnyCollapsedNode) {
    collapseAllLabel = '展开全部';
    collapseAllTitle = '一键展开全部已折叠节点';
  }
  const hasBreadcrumbBar = navHistory.length > 0 || ancestorChain.length > 0;
  let itemIdBadgeClass = 'chk-item-id-btn';
  let itemIdBadgeText = '';
  if (selectedItem !== undefined) {
    itemIdBadgeText = `ID: ${selectedItem.id}`;
  }
  if (copiedItemId) {
    itemIdBadgeClass = 'chk-item-id-btn is-copied';
    itemIdBadgeText = '已复制 ID';
  }

  let syncBtnClassName = 'chk-sync-btn';
  if (manualSyncing) {
    syncBtnClassName = 'chk-sync-btn is-syncing';
  }
  let syncNoticeClassName = 'chk-sync-notice';
  if (syncNoticeIsError) {
    syncNoticeClassName = 'chk-sync-notice is-error';
  }

  //M 计算当前滚动状态下吸顶条绑定的活动块与视角信息。
  let safeStickyIndex = topVisibleBlockIndex;
  const totalSelectedBlocks = selectedItem?.blocks.length ?? 0;
  if (totalSelectedBlocks > 0) {
    if (safeStickyIndex >= totalSelectedBlocks) {
      safeStickyIndex = totalSelectedBlocks - 1;
    }
    if (safeStickyIndex < 0) {
      safeStickyIndex = 0;
    }
  }
  if (totalSelectedBlocks === 0) {
    safeStickyIndex = 0;
  }

  const activeStickyBlock = selectedItem?.blocks[safeStickyIndex];
  const showStickyHeader = stickyBarVisible && totalSelectedBlocks > 0 && activeStickyBlock !== undefined;
  let stickyDisplayTitle = '';
  let stickyDefaultView = 'markdown';
  let stickyActiveView = 'markdown';
  let stickyViewTypes: string[] = [];
  let stickyIsMarkdown = true;
  if (activeStickyBlock !== undefined) {
    stickyDisplayTitle = blockRegistryMod.getBlockDisplayTitle(activeStickyBlock, safeStickyIndex);
    stickyDefaultView = blockRegistryMod.normalizeBlockType(activeStickyBlock.type);
    stickyViewTypes = blockRegistryMod.resolveBlockViewTypes(activeStickyBlock);
    stickyActiveView = stickyDefaultView;
    const requestedStickyView = activeViewByBlockId[activeStickyBlock.id];
    if (requestedStickyView !== undefined && stickyViewTypes.includes(requestedStickyView)) {
      stickyActiveView = requestedStickyView;
    }
    const stickyRendererSpec = blockRegistryMod.resolveBlockRenderer(stickyActiveView);
    stickyIsMarkdown = stickyRendererSpec.supportsMarkdownEdit;
  }

  /** 从吸顶条点击「编辑」：滚到当前活动块顶部并进入编辑态。 */
  const handleStickyEditBlock = (): void => {
    if (activeStickyBlock === undefined) return;

    setStickyOutlineOpen(false);
    virtuosoRef.current?.scrollToIndex({
      index: safeStickyIndex,
      align: 'start',
      behavior: 'smooth',
    });
    if (stickyIsMarkdown) {
      void handleStartEditBlock(activeStickyBlock.id);
      return;
    }
    setSelectedBlockId(activeStickyBlock.id);
    setAutoEditViewKey(null);
    window.requestAnimationFrame(() => {
      setAutoEditViewKey(`${activeStickyBlock.id}:${stickyActiveView}`);
    });
  };

  /** 从吸顶条点击「回到块顶」或目录项：平滑滚动到目标块起点。 */
  const handleScrollToBlockIndex = (targetIndex: number): void => {
    setStickyOutlineOpen(false);
    virtuosoRef.current?.scrollToIndex({
      index: targetIndex,
      align: 'start',
      behavior: 'smooth',
    });
  };

  let draggingHasParent = false;
  if (draggingItemId !== null) {
    const draggedRecord = itemByIdMap.get(draggingItemId);
    if (draggedRecord !== undefined && getNormalizedParentId(draggedRecord, itemByIdMap) !== null) {
      draggingHasParent = true;
    }
  }

  let rootDropZoneClassName = 'chk-root-drop-zone';
  if (draggingHasParent) {
    rootDropZoneClassName = `${rootDropZoneClassName} is-visible`;
  }
  if (isRootDropZoneActive) {
    rootDropZoneClassName = `${rootDropZoneClassName} is-over`;
  }

  let rootDropZoneLabel = '';
  if (draggingHasParent) {
    rootDropZoneLabel = '拖到此处移为顶级';
  }
  if (!draggingHasParent && isRootDropZoneActive) {
    rootDropZoneLabel = '拖到此处移至末尾';
  }

  let confirmBtnClassName = 'chk-confirm-btn is-primary';
  let confirmBtnLabel = '';
  if (confirmDialog !== null) {
    if (confirmDialog.danger === true) {
      confirmBtnClassName = 'chk-confirm-btn is-danger';
    }
    confirmBtnLabel = confirmDialog.confirmLabel;
    if (confirmDialogPending) {
      confirmBtnLabel = '处理中…';
    }
  }

  const isBasicStatusView = smartView === 'todo' || smartView === 'all' || smartView === 'done';
  const hasExtraFilter = activeSavedViewId !== null
    || selectedTags.length > 0
    || searchQuery.trim().length > 0
    || !isBasicStatusView;

  let navToggleBtnClassName = 'chk-nav-toggle-btn';
  if (navOpen) {
    navToggleBtnClassName = `${navToggleBtnClassName} is-open`;
  }
  if (hasExtraFilter) {
    navToggleBtnClassName = `${navToggleBtnClassName} has-filter`;
  }

  let selectedActiveClaim: ChecklistItemClaim | null = null;
  if (selectedItem !== undefined && navRailMod.isActiveItemClaim(selectedItem.claim, nowTickMs)) {
    selectedActiveClaim = selectedItem.claim;
  }
  const isReleasingSelectedClaim = selectedItem !== undefined && releasingClaimId === selectedItem.id;
  let releaseClaimBtnLabel = '释放锁';
  if (isReleasingSelectedClaim) {
    releaseClaimBtnLabel = '释放中…';
  }

  return (
    <div className={shellClassName} data-mobile-view={mobileView} style={shellStyle}>
      {/* 最左栏：可折叠虚拟目录与标签多选筛选栏（桌面端 220px，移动端轻抽屉覆层） */}
      <navRailMod.ChecklistNavRail
        desktopOpen={navOpen}
        mobileOpen={mobileNavOpen}
        items={items}
        nowMs={nowTickMs}
        smartView={smartView}
        selectedTags={selectedTags}
        searchQuery={searchQuery}
        activeSavedViewId={activeSavedViewId}
        savedViews={savedViews}
        smartViewCounts={smartViewCounts}
        tagFacets={tagFacets}
        hasActiveFilter={hasExtraFilter}
        onSearchQueryChange={handleSearchQueryChange}
        onSelectSmartView={handleSelectSmartView}
        onApplySavedView={handleApplySavedView}
        onSaveCurrentView={handleSaveCurrentView}
        onDeleteSavedView={handleDeleteSavedView}
        onToggleTag={handleToggleFilterTag}
        onClearAllFilters={handleClearAllFilters}
        onCloseMobileDrawer={handleCloseMobileNavDrawer}
      />

      {/* 中间栏：顶部标题与工具栏 + 回车新建 + 状态切换 + 筛选状态条 + 层级子任务树 */}
      <aside className="chk-sidebar">
        <header className="chk-sidebar-header" data-tour="chk-sidebar-header">
          <div className="chk-brand-row">
            <button
              type="button"
              className={navToggleBtnClassName}
              data-tour="chk-nav-toggle"
              aria-expanded={navOpen || mobileNavOpen}
              title="展开或收起左侧虚拟目录与标签筛选栏"
              onClick={handleToggleNavRail}
            >
              ☰ 视图
            </button>
            <h1
              className="chk-brand-title"
              title={`未完成 ${String(smartViewCounts.todo)} 项 / 总计 ${String(items.length)} 项`}
            >
              <span>CTList</span>
              <span className="chk-brand-count">
                未完成 {smartViewCounts.todo} / 总计 {items.length}
              </span>
            </h1>
          </div>
          <div className="chk-sidebar-tools">
            <div className="chk-account-anchor">
              <button
                ref={accountTriggerRef}
                type="button"
                className="chk-account-btn"
                data-tour="chk-account"
                title={`当前账号：${currentAuthorName}（点击管理身份或切号）`}
                onClick={handleToggleAccountPopover}
              >
                <span aria-hidden="true">👤</span>
                <span className="chk-account-name">{currentAuthorName}</span>
              </button>

              {accountPopoverOpen && (
                <div
                  ref={accountPopoverRef}
                  className="chk-account-popover"
                  role="dialog"
                  aria-label="账号与身份管理"
                >
                  <div className="chk-account-pop-head">
                    <div className="chk-account-pop-ident">
                      <span className="chk-account-pop-display">{currentAuthorName}</span>
                      <span className="chk-account-pop-user">{displayUsernameLabel}</span>
                    </div>
                    <span className="chk-account-role-pill">{displayRoleLabel}</span>
                  </div>

                  <form
                    className="chk-account-form"
                    onSubmit={(formEvent) => {
                      void handleSaveDisplayName(formEvent);
                    }}
                  >
                    <label className="chk-account-label" htmlFor="chk-display-name-input">
                      修改显示名（用于写块署名）
                    </label>
                    <div className="chk-account-input-row">
                      <input
                        id="chk-display-name-input"
                        className="chk-account-input"
                        type="text"
                        placeholder="输入显示名"
                        value={displayNameDraft}
                        disabled={savingDisplayName}
                        onChange={(event) => setDisplayNameDraft(event.target.value)}
                      />
                      <button
                        type="submit"
                        className="chk-account-save-btn"
                        disabled={savingDisplayName}
                      >
                        {savingDisplayName && '保存中'}
                        {!savingDisplayName && '保存'}
                      </button>
                    </div>
                    {accountNoticeText.length > 0 && (
                      <div className={accountNoticeClassName}>{accountNoticeText}</div>
                    )}
                  </form>

                  <div className="chk-account-pop-foot">
                    {isBossAdminUser && !needsLogin && (
                      <>
                        <button
                          type="button"
                          className="chk-account-tokens-btn"
                          onClick={() => {
                            setWorkerTokensInitialTab('tokens');
                            setAccountPopoverOpen(false);
                            setWorkerTokensOpen(true);
                          }}
                        >
                          🔑 AI 协同令牌
                        </button>
                        <button
                          type="button"
                          className="chk-account-tokens-btn"
                          onClick={() => {
                            setWorkerTokensInitialTab('users');
                            setAccountPopoverOpen(false);
                            setWorkerTokensOpen(true);
                          }}
                        >
                          👥 成员账号与目录权限
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="chk-account-logout-btn"
                      onClick={() => {
                        void handleLogoutAndSwitch();
                      }}
                    >
                      退出 / 切换账号
                    </button>
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              className="chk-collapse-all-btn"
              disabled={collapsibleParentIds.length === 0}
              title={collapseAllTitle}
              onClick={handleToggleCollapseAll}
            >
              {collapseAllLabel}
            </button>

            <button
              type="button"
              className="chk-guide-trigger-btn"
              title="打开页面聚光灯使用引导"
              onClick={() => setGuideOpen(true)}
            >
              📖 引导
            </button>

            <a
              href="../playground/"
              target="_blank"
              rel="noopener noreferrer"
              className="chk-guide-trigger-btn"
              title="打开 JimuBots 双形态学习系统"
              style={{ textDecoration: 'none' }}
            >
              🎮 学习
            </a>

            <button
              type="button"
              className={syncBtnClassName}
              disabled={manualSyncing}
              title="立即同步最新数据"
              aria-label="立即同步最新数据"
              onClick={() => {
                void handleManualSyncData();
              }}
            >
              <span className="chk-sync-glyph" aria-hidden="true">↻</span>
            </button>

            <button
              type="button"
              className="chk-theme-btn"
              onClick={handleToggleTheme}
              title={themeAriaLabel}
              aria-label={themeAriaLabel}
            >
              {themeIconText}
            </button>
          </div>
        </header>

        {syncNoticeText.length > 0 && (
          <div className={syncNoticeClassName} role="status" aria-live="polite">
            {syncNoticeText}
          </div>
        )}

        <div className="chk-view-switcher" role="navigation" aria-label="工作模式切换">
          <button
            type="button"
            className="chk-view-switch-btn"
            title="返回主题块总览卡片视图"
            onClick={() => {
              void handleSwitchLayoutMode('topics');
            }}
          >
            <span>🧩 主题块</span>
          </button>
          <button
            type="button"
            className={`chk-view-switch-btn${activeTopicScope === null ? ' is-active' : ''}`}
            title="显示全量树形清单视图"
            onClick={() => {
              void handleSwitchLayoutMode('tree');
            }}
          >
            <span>🌲 树形</span>
          </button>
          <button
            type="button"
            className="chk-view-switch-btn"
            title="进入极简大按钮待拍板决策卡片视图（?view=decisions）"
            onClick={() => {
              void handleSwitchPageMode('decisions');
            }}
          >
            <span>⚡ 待拍板</span>
            {decisionPendingCount > 0 && (
              <span className="chk-view-switch-badge">{decisionPendingCount}</span>
            )}
          </button>
        </div>

        {activeTopicScope !== null && (
          <div
            className={`chk-focused-topic-banner is-accent-${activeTopicScope.color}`}
            role="region"
            aria-label="当前聚焦主题栏"
          >
            <div className="chk-focused-topic-top">
              <button
                type="button"
                className="chk-focused-topic-back"
                onClick={() => {
                  void handleBackToAllTopics();
                }}
              >
                ← 返回全部主题块
              </button>
              <div className="chk-focused-topic-actions">
                {activeTopicScope.canEditTags && (
                  <button
                    type="button"
                    className="chk-focused-topic-action-btn"
                    title="编辑当前主题标签"
                    onClick={() => setFocusedTopicTagModalOpen(true)}
                  >
                    🏷 编辑标签
                  </button>
                )}
                <button
                  type="button"
                  className="chk-focused-topic-action-btn"
                  title="退出单主题聚焦，查看全量树形清单"
                  onClick={() => {
                    void handleSwitchLayoutMode('tree');
                  }}
                >
                  全量树
                </button>
              </div>
            </div>
            <div className="chk-focused-topic-title-row">
              <span className="chk-focused-topic-title" title={activeTopicScope.title}>
                当前主题「{activeTopicScope.title}」
              </span>
            </div>
            <div className="chk-focused-topic-meta">
              <span>总 {activeTopicScope.totalCount}</span>
              <span>待办 {activeTopicScope.todoCount}</span>
              {activeTopicScope.activeClaimCount > 0 && (
                <span className="is-claim">正在弄 {activeTopicScope.activeClaimCount}</span>
              )}
              {activeTopicScope.pendingDecisionCount > 0 && (
                <span className="is-decision">待拍板 {activeTopicScope.pendingDecisionCount}</span>
              )}
              <span className="is-done">已完成 {activeTopicScope.doneCount}</span>
            </div>
          </div>
        )}

        <div className="chk-quick-create" data-tour="chk-quick-create">
          <input
            className="chk-quick-input"
            type="text"
            placeholder={
              activeTopicScope !== null
                ? `+ 在「${activeTopicScope.title}」中回车新建…`
                : '+ 输入标题，回车新建...'
            }
            value={quickTitle}
            disabled={creating}
            onChange={(event) => setQuickTitle(event.target.value)}
            onKeyDown={(event) => {
              void handleQuickCreateKeyDown(event);
            }}
          />
        </div>

        <div className="chk-status-tabs" role="tablist" aria-label="清单状态视图">
          {[
            {
              id: 'todo' as const,
              label: '未完成',
              count: activeTopicScope !== null ? scopedSmartViewCounts.todo : smartViewCounts.todo,
            },
            {
              id: 'all' as const,
              label: '全部',
              count: activeTopicScope !== null ? scopedItemsForTree.length : items.length,
            },
            {
              id: 'done' as const,
              label: '已完成',
              count: activeTopicScope !== null ? scopedSmartViewCounts.done : smartViewCounts.done,
            },
          ].map((tabSpec) => {
            const isTabActive = activeSavedViewId === null && smartView === tabSpec.id;
            let tabClassName = 'chk-status-tab';
            if (isTabActive) {
              tabClassName = 'chk-status-tab is-active';
            }
            return (
              <button
                key={tabSpec.id}
                type="button"
                role="tab"
                aria-selected={isTabActive}
                className={tabClassName}
                onClick={() => handleSelectSmartView(tabSpec.id)}
              >
                <span>{tabSpec.label}</span>
                <span className="chk-status-tab-count">{tabSpec.count}</span>
              </button>
            );
          })}
        </div>

        {hasExtraFilter && (
          <div className="chk-filter-banner" role="status" aria-live="polite">
            <span className="chk-filter-banner-text">
              命中 {filterMatch.matchedCount} / {items.length} 条
            </span>
            <button
              type="button"
              className="chk-filter-banner-clear"
              onClick={handleClearAllFilters}
            >
              恢复未完成视图
            </button>
          </div>
        )}

        <div ref={sidebarListRef} className="chk-list" data-tour="chk-list" role="list">
          {loading && items.length === 0 && <div className="chk-list-empty">加载中…</div>}
          {!loading && items.length === 0 && <div className="chk-list-empty">还没有清单项，在上方输入新建</div>}
          {!loading && items.length > 0 && visibleTreeNodes.length === 0 && hasExtraFilter && (
            <div className="chk-list-empty">
              <div>当前筛选条件下无匹配任务</div>
              <button
                type="button"
                className="chk-filter-empty-clear"
                onClick={handleClearAllFilters}
              >
                恢复未完成视图
              </button>
            </div>
          )}
          {!loading && items.length > 0 && visibleTreeNodes.length === 0 && !hasExtraFilter && smartView === 'todo' && (
            <div className="chk-list-empty">
              <div>当前全部任务已完成</div>
              <button
                type="button"
                className="chk-filter-empty-clear"
                onClick={() => handleSelectSmartView('all')}
              >
                查看全部任务（{items.length}）
              </button>
            </div>
          )}
          {!loading && items.length > 0 && visibleTreeNodes.length === 0 && !hasExtraFilter && smartView === 'done' && (
            <div className="chk-list-empty">
              <div>暂无已完成任务</div>
              <button
                type="button"
                className="chk-filter-empty-clear"
                onClick={() => handleSelectSmartView('todo')}
              >
                返回未完成（{smartViewCounts.todo}）
              </button>
            </div>
          )}
          {visibleTreeNodes.map((treeNode) => {
            const record = treeNode.item;
            const isDraggingRow = draggingItemId === record.id;
            const isDropTarget = dropIndicator !== null && dropIndicator.targetId === record.id;
            const isDropBefore = isDropTarget && dropIndicator.position === 'before';
            const isDropInside = isDropTarget && dropIndicator.position === 'inside';
            const isDropAfter = isDropTarget && dropIndicator.position === 'after';

            let rowClassName = 'chk-row';
            if (record.id === selectedId) {
              rowClassName = `${rowClassName} is-selected`;
            }
            if (treeNode.isFilterContext) {
              rowClassName = `${rowClassName} is-filter-context`;
            }
            if (treeNode.isDirectMatch) {
              rowClassName = `${rowClassName} is-filter-match`;
            }
            if (isDraggingRow) {
              rowClassName = `${rowClassName} is-dragging`;
            }
            if (isDropBefore) {
              rowClassName = `${rowClassName} is-drop-before`;
            }
            if (isDropInside) {
              rowClassName = `${rowClassName} is-drop-inside`;
            }
            if (isDropAfter) {
              rowClassName = `${rowClassName} is-drop-after`;
            }
            let activeRowClaim: ChecklistItemClaim | null = null;
            if (navRailMod.isActiveItemClaim(record.claim, nowTickMs)) {
              activeRowClaim = record.claim;
            }
            let circleClassName = 'chk-circle-btn';
            let titleClassName = 'chk-row-title';
            let circleAriaLabel = '标记完成';
            if (record.done) {
              circleClassName = 'chk-circle-btn is-done';
              titleClassName = 'chk-row-title is-done';
              circleAriaLabel = '取消完成';
            }
            let badgeClassName = 'chk-subtask-badge';
            if (treeNode.hasChildren && treeNode.doneChildCount === treeNode.totalChildCount) {
              badgeClassName = 'chk-subtask-badge is-complete';
            }
            let collapseGlyph = '▾';
            let collapseAriaLabel = '折叠子任务';
            if (treeNode.isCollapsed) {
              collapseGlyph = '▸';
              collapseAriaLabel = '展开子任务';
            }

            const guideLevels: number[] = [];
            for (let level = 0; level < treeNode.depth; level += 1) {
              guideLevels.push(level);
            }
            let rowMatchedSnippet = '';
            if (
              searchQuery.trim().length > 0
              && typeof record.matchedSnippet === 'string'
              && record.matchedSnippet.trim().length > 0
            ) {
              rowMatchedSnippet = record.matchedSnippet.trim();
            }

            return (
              <React.Fragment key={record.id}>
                <div
                  className={rowClassName}
                  data-item-id={record.id}
                  style={{ paddingLeft: `${String(10 + treeNode.depth * 18)}px` }}
                  role="listitem"
                  draggable={!filterMatch.hasActiveFilter}
                  onDragStart={(dragEvent) => handleTreeRowDragStart(dragEvent, record.id)}
                  onDragOver={(dragEvent) => handleTreeRowDragOver(dragEvent, record.id)}
                  onDragLeave={(dragEvent) => handleTreeRowDragLeave(dragEvent, record.id)}
                  onDrop={(dragEvent) => handleTreeRowDrop(dragEvent, record.id)}
                  onDragEnd={handleTreeRowDragEnd}
                  onClick={() => {
                    void handleSelectRow(record);
                  }}
                >
                  {guideLevels.map((level) => (
                    <span
                      key={level}
                      className="chk-tree-guide"
                      style={{ left: `${String(17 + level * 18)}px` }}
                      aria-hidden="true"
                    />
                  ))}

                  {treeNode.hasChildren && (
                    <button
                      type="button"
                      className="chk-tree-toggle"
                      aria-label={collapseAriaLabel}
                      onClick={(clickEvent) => handleToggleCollapse(clickEvent, record.id)}
                    >
                      {collapseGlyph}
                    </button>
                  )}
                  {!treeNode.hasChildren && <span className="chk-tree-spacer" aria-hidden="true" />}

                  <button
                    type="button"
                    className={circleClassName}
                    aria-label={circleAriaLabel}
                    onClick={(event) => {
                      void handleToggleDone(event, record);
                    }}
                  >
                    {record.done && '✓'}
                  </button>

                  <span className="chk-row-main">
                    <span className={titleClassName}>{record.title}</span>
                    {rowMatchedSnippet.length > 0 && (
                      <span className="chk-row-snippet" title={rowMatchedSnippet}>
                        {rowMatchedSnippet}
                      </span>
                    )}
                  </span>

                  {isDropInside && (
                    <span className="chk-drop-inside-pill" aria-hidden="true">
                      放入子级
                    </span>
                  )}

                  {!isDropInside && record.auction?.status === 'bidding' && (
                    <span
                      className="chk-auction-pill is-bidding"
                      title="5 秒抢标窗口进行中"
                    >
                      ⚡ 竞标中
                    </span>
                  )}

                  {!isDropInside && record.auction?.status === 'voting' && (
                    <span
                      className="chk-auction-pill is-voting"
                      title="AI 公平票选进行中"
                    >
                      🗳 票选中
                    </span>
                  )}

                  {!isDropInside && activeRowClaim !== null && (
                    <span
                      className="chk-claim-pill is-row"
                      title={buildClaimTooltip(activeRowClaim)}
                    >
                      🔒 {activeRowClaim.agent}
                    </span>
                  )}

                  {!isDropInside && treeNode.hasChildren && (
                    <span
                      className={badgeClassName}
                      title={`子任务进度：已完成 ${String(treeNode.doneChildCount)} / 共 ${String(treeNode.totalChildCount)}`}
                    >
                      {treeNode.doneChildCount}/{treeNode.totalChildCount}
                    </span>
                  )}

                  {!isDropInside && (
                    <button
                      type="button"
                      className="chk-row-add-sub"
                      title="添加子任务"
                      aria-label="添加子任务"
                      onClick={(clickEvent) => handleOpenInlineSubtask(clickEvent, record.id)}
                    >
                      +
                    </button>
                  )}
                </div>

                {inlineSubtaskParentId === record.id && (
                  <div
                    className="chk-inline-subtask-row"
                    style={{ paddingLeft: `${String(10 + (treeNode.depth + 1) * 18)}px` }}
                  >
                    <input
                      className="chk-inline-subtask-input"
                      type="text"
                      placeholder="输入子任务标题，回车创建…"
                      value={inlineSubtaskDraft}
                      disabled={creatingSubtask}
                      autoFocus
                      onChange={(event) => setInlineSubtaskDraft(event.target.value)}
                      onKeyDown={(event) => {
                        void handleInlineSubtaskKeyDown(event, record.id);
                      }}
                      onBlur={() => {
                        if (creatingSubtaskRef.current) return;

                        setInlineSubtaskParentId(null);
                        setInlineSubtaskDraft('');
                      }}
                    />
                  </div>
                )}
              </React.Fragment>
            );
          })}
          {items.length > 0 && !filterMatch.hasActiveFilter && (
            <div
              className={rootDropZoneClassName}
              onDragOver={handleRootDropZoneDragOver}
              onDragLeave={handleRootDropZoneDragLeave}
              onDrop={handleRootDropZoneDrop}
              aria-hidden={draggingItemId === null}
            >
              {rootDropZoneLabel.length > 0 && (
                <span className="chk-root-drop-zone-label">{rootDropZoneLabel}</span>
              )}
            </div>
          )}
        </div>

        {loadError.length > 0 && <div className="chk-error-note">{loadError}</div>}
      </aside>

      {/* 左右分栏可拖拽分隔线（桌面端显示，双击复位默认宽度） */}
      <div
        className="chk-splitter"
        data-tour="chk-splitter"
        role="separator"
        aria-orientation="vertical"
        aria-label="左右拖动调整清单与正文宽度（双击恢复默认）"
        title="左右拖动调宽（双击复位）"
        onPointerDown={handleSplitPointerDown}
        onDoubleClick={handleSplitDoubleClick}
      />

      {/* 右栏：面包屑与标题 + 单行标签栏 + Jupyter 块式虚拟滚动共写流 + 居中悬浮操作条 */}
      <main className="chk-detail">
        <div className="chk-mobile-bar">
          <button
            type="button"
            className="chk-back-btn"
            onClick={() => {
              void handleMobileBack();
            }}
          >
            ← 返回
          </button>
          <button
            type="button"
            className="chk-back-btn"
            onClick={() => {
              void handleSwitchPageMode('decisions');
            }}
          >
            ⚡ 待拍板 ({decisionPendingCount})
          </button>
          <span className={statusClassName}>{saveStatusText}</span>
        </div>

        {selectedItem === undefined && (
          <div className="chk-detail-empty">从左侧新建或选择一条清单</div>
        )}

        {selectedItem !== undefined && (
          <div className="chk-detail-inner">
            {hasBreadcrumbBar && (
              <nav className="chk-breadcrumb" aria-label="导航返回与父任务路径">
                <div className="chk-breadcrumb-left">
                  {navHistory.length > 0 && (
                    <button
                      type="button"
                      className="chk-nav-back-btn"
                      title="返回上一个跳转前查看的节点"
                      onClick={() => {
                        void handleNavigateBack();
                      }}
                    >
                      ← 返回上一节点
                    </button>
                  )}
                  {ancestorChain.length > 0 && (
                    <div className="chk-breadcrumb-trail">
                      {ancestorChain.map((ancestorRecord) => (
                        <React.Fragment key={ancestorRecord.id}>
                          <button
                            type="button"
                            className="chk-breadcrumb-link"
                            onClick={() => {
                              void handleSelectRow(ancestorRecord);
                            }}
                          >
                            {ancestorRecord.title}
                          </button>
                          <span className="chk-breadcrumb-sep" aria-hidden="true">/</span>
                        </React.Fragment>
                      ))}
                    </div>
                  )}
                </div>
                {ancestorChain.length > 0 && (
                  <button
                    type="button"
                    className="chk-promote-btn"
                    title="解除父子归属，移为顶级任务"
                    onClick={handlePromoteToRoot}
                  >
                    移为顶级
                  </button>
                )}
              </nav>
            )}

            <div className="chk-detail-head">
              <input
                className="chk-title-input"
                type="text"
                placeholder="输入清单标题"
                value={draftTitle}
                onChange={handleTitleChange}
              />
              <div className="chk-head-actions">
                {selectedActiveClaim !== null && (
                  <span
                    className="chk-claim-pill is-detail"
                    title={buildClaimTooltip(selectedActiveClaim)}
                  >
                    <span className="chk-claim-label">
                      🔒 {selectedActiveClaim.agent} 处理中
                    </span>
                    <button
                      type="button"
                      className="chk-claim-release-btn"
                      disabled={isReleasingSelectedClaim}
                      title="管理员强制释放当前 AI 占坑锁"
                      onClick={() => {
                        void handleReleaseItemClaim(selectedItem.id);
                      }}
                    >
                      {releaseClaimBtnLabel}
                    </button>
                  </span>
                )}
                <button
                  type="button"
                  className={itemIdBadgeClass}
                  title={`点击复制任务 ID：${selectedItem.id}`}
                  onClick={() => {
                    void handleCopySelectedId(selectedItem.id);
                  }}
                >
                  {itemIdBadgeText}
                </button>
                <span className={statusClassName}>{saveStatusText}</span>
                <button
                  type="button"
                  className="chk-subtask-head-btn"
                  onClick={() => {
                    setDetailSubtaskOpen((prev) => !prev);
                    setDetailSubtaskDraft('');
                  }}
                >
                  + 子任务
                </button>
                <button
                  type="button"
                  className="chk-delete-btn"
                  onClick={handleDeleteSelected}
                >
                  删除
                </button>
              </div>
            </div>

            {detailSubtaskOpen && (
              <div className="chk-detail-subtask-bar">
                <input
                  className="chk-detail-subtask-input"
                  type="text"
                  placeholder={`给「${selectedItem.title}」新建子任务，回车提交…`}
                  value={detailSubtaskDraft}
                  disabled={creatingSubtask}
                  autoFocus
                  onChange={(event) => setDetailSubtaskDraft(event.target.value)}
                  onKeyDown={(event) => {
                    void handleDetailSubtaskKeyDown(event, selectedItem.id);
                  }}
                />
                <button
                  type="button"
                  className="chk-detail-subtask-cancel"
                  onClick={() => {
                    setDetailSubtaskOpen(false);
                    setDetailSubtaskDraft('');
                  }}
                >
                  取消
                </button>
              </div>
            )}

            {/* 顶部单行横向标签栏：左侧固定添加输入框，右侧单行横向展示已有标签胶囊 */}
            <div className="chk-tags-row" data-tour="chk-tags-row">
              <input
                className="chk-tag-input"
                type="text"
                placeholder="+ 输入标签回车添加"
                value={tagDraft}
                onChange={(event) => setTagDraft(event.target.value)}
                onKeyDown={(event) => {
                  void handleTagInputKeyDown(event);
                }}
              />
              <div className="chk-tags-pills" aria-label="已有标签列表">
                {selectedItem.tags.length === 0 && (
                  <span className="chk-tags-empty">暂无标签</span>
                )}
                {selectedItem.tags.map((tagText) => (
                  <span key={tagText} className="chk-tag-pill">
                    <span>#{tagText}</span>
                    <button
                      type="button"
                      className="chk-tag-remove"
                      aria-label={`移除标签 ${tagText}`}
                      onClick={() => {
                        void handleRemoveTag(tagText);
                      }}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </div>

            {/* 实时多 AI 抢标 / 公平票选状态条（标签行与顶部块操作栏之间） */}
            {selectedItem.auction !== undefined && (
              <AuctionStatusCard
                itemId={selectedItem.id}
                auction={selectedItem.auction}
                nowMs={nowTickMs}
              />
            )}

            {/* 外部协作节点快捷一键派单栏（动态拉取 GET /api/relay/workers，回执自动回写到本任务块流） */}
            <div className="chk-dispatch-bar" role="region" aria-label="外部协作节点一键派单">
              <span className="chk-dispatch-label">🚀 派单：</span>
              {relayWorkers.length > 0 && (
                <div className="chk-dispatch-presets">
                  {relayWorkers.map((worker) => {
                    const normalizedTarget = dispatchTarget.trim().replace(/^@+/u, '').toLowerCase();
                    const isActive =
                      normalizedTarget === worker.workerId.toLowerCase()
                      || normalizedTarget === worker.displayName.toLowerCase();
                    let chipClass = 'chk-dispatch-chip';
                    if (isActive) {
                      chipClass = 'chk-dispatch-chip is-active';
                    }
                    let buttonLabel = `@${worker.workerId}`;
                    if (worker.displayName !== worker.workerId) {
                      buttonLabel = `${worker.displayName} (@${worker.workerId})`;
                    }
                    let statusDotClass = 'chk-dispatch-dot is-offline';
                    let statusDesc = '离线';
                    if (worker.status === 'online') {
                      statusDotClass = 'chk-dispatch-dot is-online';
                      statusDesc = '在线';
                    }
                    if (worker.status === 'stale') {
                      statusDotClass = 'chk-dispatch-dot is-stale';
                      statusDesc = '租约待续';
                    }
                    const capHint = worker.capabilities.length > 0 ? ` · ${worker.capabilities.join(', ')}` : '';
                    return (
                      <button
                        key={worker.workerId}
                        type="button"
                        className={chipClass}
                        disabled={dispatchingItem}
                        title={`${worker.displayName} (@${worker.workerId}) · ${statusDesc}${capHint}`}
                        onClick={() => setDispatchTarget(`@${worker.workerId}`)}
                      >
                        <span className={statusDotClass} aria-hidden="true" />
                        <span>{buttonLabel}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <input
                type="text"
                className={
                  relayWorkers.length === 0
                    ? 'chk-dispatch-target-input is-wide'
                    : 'chk-dispatch-target-input'
                }
                placeholder="输入目标节点（例如 @worker-id）"
                value={dispatchTarget}
                disabled={dispatchingItem}
                onChange={(event) => setDispatchTarget(event.target.value)}
              />
              <input
                type="text"
                className="chk-dispatch-msg-input"
                placeholder="输入派单指令（留空则派发本任务摘要），或直接在块内写 @worker-id…"
                value={dispatchMessage}
                disabled={dispatchingItem}
                onChange={(event) => setDispatchMessage(event.target.value)}
                onKeyDown={(keyboardEvent) => {
                  if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

                  keyboardEvent.preventDefault();
                  void handleDispatchExternalAi();
                }}
              />
              <button
                type="button"
                className="chk-dispatch-submit-btn"
                disabled={dispatchingItem || dispatchTarget.trim().length === 0}
                onClick={() => {
                  void handleDispatchExternalAi();
                }}
              >
                {dispatchingItem && '派单中…'}
                {!dispatchingItem && '立即派单'}
              </button>
            </div>

            {/* 顶部块操作栏：单行标签栏正下方、块流舞台正上方，直接新建文本/图片/清单/表格/图解/画布/导图块与首尾快跳 */}
            <div
              className="chk-block-toolbar"
              data-tour="chk-block-toolbar"
              role="toolbar"
              aria-label="多类型块新建与快捷定位"
            >
              <div className="chk-block-toolbar-left">
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-primary"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    void handleAddBlock({ blockType: 'markdown' });
                  }}
                >
                  + 文本块
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-image"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    void handleAddBlock({
                      blockType: 'image',
                      initialData: blockRegistryMod.createInitialImageData(),
                    });
                  }}
                >
                  + 图片块
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-todo"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    void handleAddBlock({
                      blockType: 'todo',
                      initialData: blockRegistryMod.createInitialTodoData(),
                    });
                  }}
                >
                  + 清单块
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-table"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    void handleAddBlock({
                      blockType: 'table',
                      initialData: blockRegistryMod.createInitialTableData(),
                    });
                  }}
                >
                  + 表格块
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-arch"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    void handleAddBlock({
                      blockType: 'arch',
                      initialData: blockRegistryMod.createInitialArchData(),
                    });
                  }}
                >
                  + 架构图解
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-flow"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    void handleAddBlock({
                      blockType: 'flow',
                      initialData: blockRegistryMod.createInitialFlowData(),
                    });
                  }}
                >
                  + 画布块
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-mindmap"
                  disabled={addingBlock || isSelectedSummaryPending}
                  onClick={() => {
                    let rootTitle = selectedItem.title;
                    if (draftTitle.trim().length > 0) {
                      rootTitle = draftTitle.trim();
                    }
                    void handleAddBlock({
                      blockType: 'mindmap',
                      initialData: blockRegistryMod.createInitialMindmapData(rootTitle),
                    });
                  }}
                >
                  + 导图块
                </button>
                <button
                  type="button"
                  className="chk-toolbar-create-btn is-kb-ref"
                  disabled={addingBlock || isSelectedSummaryPending || !canWriteKbRefBlock}
                  title={kbRefToolbarTitle}
                  onClick={handleOpenKbRefPicker}
                >
                  + 关联知识文档
                </button>
              </div>
              <div className="chk-block-toolbar-right">
                <span className="chk-toolbar-count">{blockCount} 块</span>
                <button
                  type="button"
                  className="chk-toolbar-nav-btn"
                  disabled={blockCount === 0 || isSelectedSummaryPending}
                  onClick={handleScrollToTop}
                  title="滚动到首块"
                >
                  ↑ 顶部
                </button>
                <button
                  type="button"
                  className="chk-toolbar-nav-btn"
                  disabled={blockCount === 0 || isSelectedSummaryPending}
                  onClick={handleScrollToBottom}
                  title="滚动到末块"
                >
                  ↓ 底部
                </button>
              </div>
            </div>

            <div className="chk-cells-stage" data-tour="chk-cells-stage">
              {showStickyHeader && activeStickyBlock !== undefined && (
                <div className="chk-sticky-bar" role="region" aria-label="当前活动块快捷吸顶条">
                  <div className="chk-sticky-left">
                    <div className="chk-sticky-outline-anchor">
                      <button
                        ref={stickyOutlineTriggerRef}
                        type="button"
                        className="chk-sticky-outline-trigger"
                        aria-haspopup="menu"
                        aria-expanded={stickyOutlineOpen}
                        title="点击展开本页块目录快速跳转"
                        onClick={() => setStickyOutlineOpen((prev) => !prev)}
                      >
                        <span className="chk-sticky-seq">#{safeStickyIndex + 1}</span>
                        <span className="chk-sticky-sep" aria-hidden="true">·</span>
                        <span className="chk-sticky-title">{stickyDisplayTitle}</span>
                        <span className="chk-sticky-caret" aria-hidden="true">▾</span>
                      </button>

                      {stickyOutlineOpen && (
                        <div
                          ref={stickyOutlinePopoverRef}
                          className="chk-sticky-outline-popover"
                          role="menu"
                          aria-label="本页块目录"
                        >
                          <div className="chk-sticky-outline-head">
                            本页块目录（{selectedItem.blocks.length}）
                          </div>
                          <div className="chk-sticky-outline-list">
                            {selectedItem.blocks.map((outlineBlock, outlineIndex) => {
                              const outlineTitle = blockRegistryMod.getBlockDisplayTitle(
                                outlineBlock,
                                outlineIndex,
                              );
                              const outlineDefaultType = blockRegistryMod.normalizeBlockType(outlineBlock.type);
                              const outlineSpec = blockRegistryMod.resolveBlockRenderer(outlineDefaultType);
                              let outlineItemClass = 'chk-sticky-outline-item';
                              if (outlineIndex === safeStickyIndex) {
                                outlineItemClass = 'chk-sticky-outline-item is-current';
                              }
                              return (
                                <button
                                  key={outlineBlock.id}
                                  type="button"
                                  role="menuitem"
                                  className={outlineItemClass}
                                  onClick={() => handleScrollToBlockIndex(outlineIndex)}
                                >
                                  <span className="chk-sticky-outline-seq">#{outlineIndex + 1}</span>
                                  <span className="chk-sticky-outline-name">{outlineTitle}</span>
                                  <span
                                    className={`chk-cell-type-badge ${outlineSpec.badgeClassName}`}
                                  >
                                    {outlineSpec.label}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {stickyViewTypes.length >= 2 && (
                    <div className="chk-sticky-mid">
                      <div className="chk-view-bar is-sticky">
                        <div className="chk-view-tabs" role="tablist" aria-label="活动块多视角切换">
                          {stickyViewTypes.map((viewKey) => {
                            const tabSpec = blockRegistryMod.resolveBlockRenderer(viewKey);
                            const isTabActive = viewKey === stickyActiveView;
                            const isTabDefault = viewKey === stickyDefaultView;
                            let tabClassName = `chk-view-tab ${tabSpec.badgeClassName}`;
                            if (isTabActive) {
                              tabClassName = `${tabClassName} is-active`;
                            }
                            let tabTitle = `切换到「${tabSpec.label}」视角`;
                            if (isTabDefault) {
                              tabTitle = `「${tabSpec.label}」视角（默认优先展示引擎）`;
                            }
                            return (
                              <button
                                key={viewKey}
                                type="button"
                                role="tab"
                                aria-selected={isTabActive}
                                className={tabClassName}
                                title={tabTitle}
                                onClick={() => {
                                  void handleSwitchBlockView(activeStickyBlock.id, viewKey);
                                }}
                              >
                                <span>{tabSpec.label}</span>
                                {isTabDefault && (
                                  <span className="chk-view-default-star" aria-label="默认引擎">★</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                        {stickyActiveView !== stickyDefaultView && (
                          <button
                            type="button"
                            className="chk-set-default-view-btn"
                            title="将当前视角设为默认优先展示引擎"
                            onClick={() => {
                              void handleSetDefaultBlockView(activeStickyBlock.id, stickyActiveView);
                            }}
                          >
                            设为默认
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="chk-sticky-right">
                    <button
                      type="button"
                      className="chk-sticky-act-btn is-primary"
                      title="进入当前活动块编辑"
                      onClick={handleStickyEditBlock}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="chk-sticky-act-btn"
                      title={`滚动到块 #${String(safeStickyIndex + 1)} 顶部`}
                      onClick={() => handleScrollToBlockIndex(safeStickyIndex)}
                    >
                      回到块顶
                    </button>
                  </div>
                </div>
              )}

              {isSelectedHydrating && (
                <div className="chk-cells-hydrating" role="status" aria-live="polite">
                  <div className="chk-hydrate-title">正在按需加载完整内容块（共 {blockCount} 块）…</div>
                  {selectedItem.summaryPreview !== undefined && selectedItem.summaryPreview.length > 0 && (
                    <div className="chk-hydrate-preview">{selectedItem.summaryPreview}</div>
                  )}
                </div>
              )}

              {isSelectedHydrateError && (
                <div className="chk-cells-hydrate-error" role="alert">
                  <div className="chk-hydrate-title">加载详情失败：{hydrateErrorText}</div>
                  <button
                    type="button"
                    className="chk-hydrate-retry-btn"
                    onClick={() => {
                      void hydrateItemDetail(selectedItem.id, { force: true });
                    }}
                  >
                    重新加载详情
                  </button>
                </div>
              )}

              {!isSelectedSummaryPending && selectedItem.blocks.length === 0 && (
                <div className="chk-cells-empty">
                  还没有内容块，点击上方「+ 文本块 / + 图片块 / + 清单块 / + 表格块 / + 架构图解 / + 画布块 / + 导图块」开始人机共写
                </div>
              )}

              {!isSelectedSummaryPending && selectedItem.blocks.length > 0 && (
                <virtuoso.Virtuoso
                  ref={virtuosoRef}
                  scrollerRef={handleVirtuosoScrollerRef}
                  rangeChanged={({ startIndex }) => setTopVisibleBlockIndex(startIndex)}
                  className="chk-virtuoso"
                  data={selectedItem.blocks}
                  computeItemKey={(_index, blockRecord) => blockRecord.id}
                  components={VIRTUOSO_COMPONENTS}
                  itemContent={(blockIndex, blockRecord) => {
                    const currentActiveView = activeViewByBlockId[blockRecord.id];
                    const effectiveView = currentActiveView ?? blockRegistryMod.normalizeBlockType(blockRecord.type);
                    const shouldAutoEdit = autoEditViewKey === `${blockRecord.id}:${effectiveView}`;
                    return (
                      <BlockCellView
                        itemId={selectedItem.id}
                        block={blockRecord}
                        index={blockIndex}
                        themeMode={themeMode}
                        activeView={currentActiveView}
                        autoEditView={shouldAutoEdit}
                        isSelected={selectedBlockId === blockRecord.id}
                        isEditing={editingBlockId === blockRecord.id}
                        isExpanded={computeBlockExpanded(blockIndex, blockRecord.id, toggledBlockIds)}
                        editorHandleRef={activeBlockEditorRef}
                        onSelectBlock={(blockId) => setSelectedBlockId(blockId)}
                        onStartEdit={(blockId) => {
                          void handleStartEditBlock(blockId);
                        }}
                        onSaveBlockTitle={handleSaveBlockTitle}
                        onTitleEditingChange={handleBlockTitleEditingChange}
                        onSwitchView={(blockId, viewType) => {
                          void handleSwitchBlockView(blockId, viewType);
                        }}
                        onSetDefaultView={(blockId, viewType) => {
                          void handleSetDefaultBlockView(blockId, viewType);
                        }}
                        onAddView={(blockId, newViewType) => {
                          void handleAddBlockView(blockId, newViewType);
                        }}
                        onInsertBelow={(blockId) => {
                          void handleAddBlock({ blockType: 'markdown', insertAfterBlockId: blockId });
                        }}
                        onDeleteBlock={(blockId) => {
                          void handleDeleteBlock(blockId);
                        }}
                        onToggleExpand={handleToggleExpandBlock}
                        onBlockDirtyChange={handleBlockDirtyChange}
                        onAutoSaveBlock={handleAutoSaveBlock}
                        onFinishEditBlock={handleFinishEditBlock}
                        onSaveStructuredView={handleSaveStructuredViewBlock}
                        onJumpToInternalItem={(rawTarget) => {
                          void handleJumpToInternalItem(rawTarget);
                        }}
                        onReviewBlock={handleReviewBlock}
                      />
                    );
                  }}
                />
              )}
            </div>
          </div>
        )}
      </main>

      {/* 页面内 9 步聚光灯使用引导 */}
      <checklistGuideMod.ChecklistGuide
        open={guideOpen}
        onClose={() => setGuideOpen(false)}
      />

      {/* 多 AI 独立协同令牌与成员访客管理弹窗（Portal 挂载到 document.body） */}
      <workerTokensMod.WorkerTokensModal
        open={workerTokensOpen}
        initialTab={workerTokensInitialTab}
        isBossAdmin={isBossAdminUser}
        rootItems={topLevelRootOptions}
        onClose={() => setWorkerTokensOpen(false)}
        onUnauthorized={() => setNeedsLogin(true)}
      />

      {/* 通用轻量二次确认弹窗（移为顶级 / 删除任务） */}
      {confirmDialog !== null
        && reactDom.createPortal(
          <div
            className="chk-confirm-backdrop"
            role="presentation"
            onClick={handleCancelConfirmDialog}
          >
            <div
              className="chk-confirm-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="chk-confirm-dialog-title"
              aria-describedby="chk-confirm-dialog-message"
              onClick={(clickEvent) => clickEvent.stopPropagation()}
            >
              <h2 id="chk-confirm-dialog-title" className="chk-confirm-title">
                {confirmDialog.title}
              </h2>
              <p id="chk-confirm-dialog-message" className="chk-confirm-message">
                {confirmDialog.message}
              </p>
              <div className="chk-confirm-actions">
                <button
                  type="button"
                  className="chk-confirm-btn"
                  disabled={confirmDialogPending}
                  autoFocus
                  onClick={handleCancelConfirmDialog}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={confirmBtnClassName}
                  disabled={confirmDialogPending}
                  onClick={() => {
                    void handleExecuteConfirmDialog();
                  }}
                >
                  {confirmBtnLabel}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* 轻量知识文档选择器弹窗（支持检索知识库文档或服务未启用时降级手动输入 docId） */}
      {kbPickerOpen
        && reactDom.createPortal(
          <div
            className="chk-confirm-backdrop"
            role="presentation"
            onClick={handleCloseKbRefPicker}
          >
            <div
              className="chk-kbpicker-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="chk-kbpicker-dialog-title"
              onClick={(clickEvent) => clickEvent.stopPropagation()}
            >
              <div className="chk-kbpicker-head">
                <h2 id="chk-kbpicker-dialog-title" className="chk-kbpicker-title">
                  关联知识文档
                </h2>
                {!kbPickerDegraded && kbPickerDocs.length > 0 && (
                  <button
                    type="button"
                    className="chk-kbpicker-mode-btn"
                    onClick={() => {
                      setKbPickerManualMode((prev) => !prev);
                      setKbPickerError('');
                    }}
                  >
                    {kbPickerManualMode && '切换文档列表选择'}
                    {!kbPickerManualMode && '手动输入文档 ID'}
                  </button>
                )}
              </div>

              {kbPickerDegraded && (
                <div className="chk-kbpicker-banner" role="status">
                  {kbPickerDegradedReason || '知识库服务当前未启用，可手动输入文档 ID'}
                </div>
              )}

              {kbPickerLoading && (
                <div className="chk-kbpicker-empty">正在加载知识库文档列表…</div>
              )}

              {!kbPickerLoading && !kbPickerDegraded && !kbPickerManualMode && (
                <>
                  <input
                    type="search"
                    className="chk-kbref-input"
                    value={kbPickerSearch}
                    placeholder="按文档标题、ID 或标签筛选知识文档…"
                    autoFocus
                    onChange={(changeEvent) => setKbPickerSearch(changeEvent.target.value)}
                  />
                  <div className="chk-kbpicker-list" role="listbox" aria-label="知识库候选文档列表">
                    {filteredKbPickerDocs.length === 0 && (
                      <div className="chk-kbpicker-empty">未找到匹配的知识文档，可切换「手动输入文档 ID」</div>
                    )}
                    {filteredKbPickerDocs.map((docItem) => {
                      const isSelectedDoc = kbPickerSelectedDocId === docItem.id;
                      let itemClassName = 'chk-kbpicker-item';
                      if (isSelectedDoc) {
                        itemClassName = 'chk-kbpicker-item is-selected';
                      }
                      return (
                        <button
                          key={docItem.id}
                          type="button"
                          role="option"
                          aria-selected={isSelectedDoc}
                          className={itemClassName}
                          onClick={() => {
                            setKbPickerSelectedDocId(docItem.id);
                            setKbPickerError('');
                          }}
                        >
                          <div className="chk-kbpicker-item-top">
                            <span className="chk-kbpicker-item-title">{docItem.title}</span>
                            <span className="chk-kbpicker-item-id">{docItem.id}</span>
                          </div>
                          {docItem.tags.length > 0 && (
                            <div className="chk-kbpicker-item-tags">
                              {docItem.tags.slice(0, 6).map((tagText) => (
                                <span key={tagText} className="chk-kbpicker-tag">
                                  #{tagText}
                                </span>
                              ))}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {!kbPickerLoading && (kbPickerDegraded || kbPickerManualMode) && (
                <div className="chk-kbpicker-form">
                  <label className="chk-kbref-field">
                    <span>知识文档 ID（必填）</span>
                    <input
                      type="text"
                      className="chk-kbref-input"
                      value={kbPickerManualDocId}
                      maxLength={128}
                      autoFocus
                      placeholder="例如 kb_0123456789ab 或 arch-guide"
                      onChange={(changeEvent) => {
                        setKbPickerManualDocId(changeEvent.target.value);
                        setKbPickerError('');
                      }}
                    />
                  </label>
                  <label className="chk-kbref-field">
                    <span>文档标题（可选，缺省显示文档 ID）</span>
                    <input
                      type="text"
                      className="chk-kbref-input"
                      value={kbPickerManualTitle}
                      maxLength={160}
                      placeholder="输入便于检索的文档标题"
                      onChange={(changeEvent) => setKbPickerManualTitle(changeEvent.target.value)}
                    />
                  </label>
                </div>
              )}

              {!kbPickerLoading && (
                <div className="chk-kbpicker-form">
                  <label className="chk-kbref-field">
                    <span>小节锚点（可选）</span>
                    <input
                      type="text"
                      className="chk-kbref-input"
                      value={kbPickerAnchor}
                      maxLength={128}
                      placeholder="如 sec-design 或 验收标准"
                      onChange={(changeEvent) => setKbPickerAnchor(changeEvent.target.value)}
                    />
                  </label>
                  <label className="chk-kbref-field">
                    <span>摘录 / 引用说明（可选）</span>
                    <textarea
                      className="chk-kbref-textarea"
                      rows={2}
                      value={kbPickerNote}
                      placeholder="简要记录引用原因或关键结论…"
                      onChange={(changeEvent) => setKbPickerNote(changeEvent.target.value)}
                    />
                  </label>
                </div>
              )}

              {kbPickerError.length > 0 && <div className="chk-kbref-error">{kbPickerError}</div>}

              <div className="chk-confirm-actions">
                <button
                  type="button"
                  className="chk-confirm-btn"
                  disabled={kbPickerSubmitting}
                  onClick={handleCloseKbRefPicker}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="chk-confirm-btn is-primary"
                  disabled={
                    kbPickerLoading
                    || kbPickerSubmitting
                    || (!(kbPickerDegraded || kbPickerManualMode) && kbPickerSelectedDocId.trim().length === 0)
                    || ((kbPickerDegraded || kbPickerManualMode) && kbPickerManualDocId.trim().length === 0)
                  }
                  onClick={() => {
                    void handleConfirmKbRefBlock();
                  }}
                >
                  {kbPickerSubmitting && '正在关联…'}
                  {!kbPickerSubmitting && '确认插入引用块'}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {focusedTopicTagModalOpen
        && activeTopicScope !== null
        && activeTopicScope.canEditTags
        && reactDom.createPortal(
          <topicBlocksMod.TopicTagEditModal
            topic={activeTopicScope}
            tagFacets={tagFacets}
            saving={savingFocusedTopicTags}
            onSaveRootTags={async (rootItemId, nextTags) => {
              setSavingFocusedTopicTags(true);
              try {
                await handleUpdateRootTopicTags(rootItemId, nextTags);
              } finally {
                setSavingFocusedTopicTags(false);
              }
            }}
            onSaveCustomTopic={handleUpdateCustomTopic}
            onDeleteCustomTopic={handleDeleteCustomTopic}
            onClose={() => setFocusedTopicTagModalOpen(false)}
          />,
          document.body,
        )}
    </div>
  );
}

const rootElement = document.getElementById('root');
if (rootElement !== null) {
  applyDocumentTheme(readStoredTheme());
  reactDomClient.createRoot(rootElement).render(
    <React.StrictMode>
      <ChecklistApp />
    </React.StrictMode>,
  );
}
