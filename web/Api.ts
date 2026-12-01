/**
 * JimuBots 主聊天与控制台网页 REST API 客户端：
 * 自动携带本地或远端 Bearer 令牌，统一处理 401 鉴权拦截、会话本地摘要缓存及配置重载。
 */
import type * as types from './Types.ts';

/** 浏览器 localStorage 中保存远端 Bearer 访问令牌的键名。 */
const TOKEN_STORAGE_KEY = 'jimubots.web.token';

/** 浏览器 localStorage 中保存最近会话摘要列表的键名。 */
const SESSIONS_STORAGE_KEY = 'jimubots.web.sessions';

/** 浏览器 localStorage 中记录上次选中机器人 ID 的键名。 */
const SELECTED_BOT_STORAGE_KEY = 'jimubots.web.selectedBot';

/** 本地浏览器缓存保留的最近会话最大条数上限（配合每 Bot 30 条上限，避免冷门 Bot 被挤出）。 */
const MAX_LOCAL_SESSIONS = 300;

/** 浏览器 localStorage 中保存动态任务标签筛选器的键名。 */
const TASK_FILTERS_STORAGE_KEY = 'jimubots.web.taskFilterViews.v1';

/** 浏览器 localStorage 中保存任务跟帖默认发布身份的键名。 */
const TASK_REPLY_IDENTITY_KEY = 'jimubots.web.taskReplyIdentity.v1';

/** 浏览器 localStorage 中保存编辑器未发草稿的统一键名前缀。 */
const COMPOSER_DRAFT_STORAGE_PREFIX = 'jimubots.web.draft.';

/** 浏览器 localStorage 中保存自定义枚举下拉标签组的键名。 */
const ENUM_TAG_GROUPS_STORAGE_KEY = 'jimubots.web.enumTagGroups.v1';

/** 浏览器 localStorage 中保存任务三栏拖拽宽度的键名。 */
const TASKS_PANE_WIDTHS_STORAGE_KEY = 'jimubots.web.tasksPaneWidths.v1';

/** 浏览器 localStorage 中保存 Bots 四栏拖拽宽度与停靠偏好的键名。 */
export const SHELL_COLUMNS_STORAGE_KEY = 'jimubots.web.shellColumns.v1';

/** 浏览器 localStorage 中保存各机器人自定义图标/头像映射的键名。 */
export const BOT_AVATARS_STORAGE_KEY = 'jimubots.web.botAvatars.v1';

/** 最左固定图标轨不可拖动宽度常量（56px）。 */
export const SHELL_RAIL_WIDTH_PX = 56;

/** 中间聊天主区最小保留宽度常量（420px）。 */
export const SHELL_CENTER_MIN_WIDTH_PX = 420;

/** 桌面端 Bots 左栏（机器人与会话）拖拽宽度范围常量（默认 288，区间 220..440）。 */
export const SHELL_LEFT_WIDTH_BOUNDS = {
  defaultWidth: 288,    /** 默认左栏宽度 */
  minWidth: 220,        /** 最小左栏宽度 */
  maxWidth: 440,        /** 最大左栏宽度 */
} as const;

/** 桌面端 Bots 右栏（工作台/关联面板）拖拽宽度范围常量（默认 296，区间 260..640）。 */
export const SHELL_RIGHT_WIDTH_BOUNDS = {
  defaultWidth: 296,    /** 默认右栏宽度 */
  minWidth: 260,        /** 最小右栏宽度 */
  maxWidth: 640,        /** 最大右栏宽度 */
} as const;

/** 桌面端任务左侧视图栏拖拽宽度范围常量（默认 210，区间 160..280）。 */
export const TASKS_LEFT_WIDTH_BOUNDS = {
  defaultWidth: 210,    /** 默认左侧宽度 */
  minWidth: 160,        /** 最小左侧宽度 */
  maxWidth: 280,        /** 最大左侧宽度 */
} as const;

/** 桌面端任务中间清单栏拖拽宽度范围常量（默认 340，区间 240..560）。 */
export const TASKS_MIDDLE_WIDTH_BOUNDS = {
  defaultWidth: 340,    /** 默认中间宽度 */
  minWidth: 240,        /** 最小中间宽度 */
  maxWidth: 560,        /** 最大中间宽度 */
} as const;

/** 预置 4 组默认枚举下拉标签组（支持用户在「标签属性设置」弹窗中自由增删改）。 */
export const DEFAULT_ENUM_TAG_GROUPS: readonly types.EnumTagGroupDef[] = [
  {
    id: 'enum-status',
    name: '状态',
    options: ['待办', '进行中', '待拍板', '阻塞', '已完成'],
    color: 'blue',
  },
  {
    id: 'enum-priority',
    name: '优先级',
    options: ['P0', 'P1', 'P2', 'P3'],
    color: 'gold',
  },
  {
    id: 'enum-type',
    name: '类型',
    options: ['AI任务', '仅人工', '决策', '记忆', '知识'],
    color: 'purple',
  },
  {
    id: 'enum-agent',
    name: '中控',
    options: ['主控', '协作节点'],
    color: 'cyan',
  },
];

/** 前台版本升级智能自动刷新判定结论枚举。 */
export type AutoReloadDecision = 'idle' | 'reload_now' | 'wait_save';

/** 前台版本升级智能自动刷新状态机判定入参。 */
export interface AutoReloadDecisionInput {
  readonly loadedVersion: string | undefined;    /** 页面首次加载时记录的内存版本号 */
  readonly latestVersion: string | undefined;    /** 最近一次健康探针返回的后端版本号 */
  readonly sending: boolean;                     /** 主聊天是否正在发送或等待回复 */
  readonly tasksDirty: boolean;                  /** 任务详情是否存在尚未落盘的脏改动 */
  readonly reloadScheduled?: boolean;            /** 是否已经调度过自动刷新定时器（防重复触发） */
}

/** 首次初始化预置的可自由编辑删除的示例任务标签筛选器。 */
const DEFAULT_TASK_FILTER_VIEWS: readonly types.SavedTaskFilterView[] = [
  {
    id: 'preset-pending-decision',    /** 示例筛选器 1：待拍板 */
    name: '待拍板',                   /** 显示名称 */
    includeTags: ['待拍板'],          /** 包含标签 */
    excludeTags: [],                  /** 无排除标签 */
    matchMode: 'and',                 /** 匹配模式 */
  },
  {
    id: 'preset-ai-collab',           /** 示例筛选器 2：AI 协同 */
    name: 'AI 协同',                  /** 显示名称 */
    includeTags: ['AI', '进行中'],    /** 同时包含 AI 与进行中 */
    excludeTags: [],                  /** 无排除标签 */
    matchMode: 'and',                 /** AND 全匹配 */
  },
  {
    id: 'preset-human-only',          /** 示例筛选器 3：个人仅人工 */
    name: '个人仅人工',               /** 显示名称 */
    includeTags: ['仅人工'],          /** 包含仅人工标签 */
    excludeTags: [],                  /** 无排除标签 */
    matchMode: 'or',                  /** OR 匹配 */
  },
];

/** JimuBots 前端请求异常（携带 HTTP 状态码、服务端安全错误码、可选 409 冲突明细与 429 冷却秒数）。 */
export class JimuApiError extends Error {
  readonly statusCode: number;                                 /** HTTP 响应状态码 */
  readonly code: string;                                       /** 服务端错误码（如 UNAUTHORIZED / RATE_LIMITED） */
  readonly conflicts?: readonly types.TaskLockConflictDetail[];  /** 可选 409 占坑互斥锁冲突明细 */
  readonly retryAfterSec?: number;                             /** 可选 429 限流冷却等待秒数 */

  /**
   * 构造前端 REST API 异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 服务端错误编码。
   * @param message 中文错误描述。
   * @param conflicts 可选 409 冲突明细。
   * @param retryAfterSec 可选 429 冷却等待秒数。
   */
  constructor(
    statusCode: number,
    code: string,
    message: string,
    conflicts?: readonly types.TaskLockConflictDetail[],
    retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'JimuApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.conflicts = conflicts;
    this.retryAfterSec = retryAfterSec;
  }
}

/**
 * 从 URL 查询参数或浏览器 localStorage 读取远端 Bearer 令牌。
 * @returns 已保存的令牌字符串（未设置返回空串）。
 */
export function getSavedAuthToken(): string {
  try {
    //M 优先读取 URL 查询参数 `?token=` 并持久化，支持扫码或一键携带令牌直连。
    const queryToken = new URLSearchParams(window.location.search).get('token');
    if (queryToken !== null && queryToken.trim().length > 0) {
      const cleanedQueryToken = queryToken.trim();
      window.localStorage.setItem(TOKEN_STORAGE_KEY, cleanedQueryToken);
      return cleanedQueryToken;
    }

    const storedToken = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    if (storedToken !== null) return storedToken.trim();

    return '';
  } catch {
    //G 隐私模式或禁用 localStorage 时安全降级为空令牌（本机回环仍可免令牌使用）。
    return '';
  }
}

/**
 * 将远端访问令牌写入或清空 localStorage。
 * @param nextToken 新令牌字符串（空串表示清除）。
 */
export function saveAuthToken(nextToken: string): void {
  try {
    const cleanedToken = nextToken.trim();
    if (cleanedToken.length === 0) {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(TOKEN_STORAGE_KEY, cleanedToken);
  } catch {
    return;
  }
}

/**
 * 读取用户上次选中的机器人 ID 偏好。
 * @returns 上次选中的机器人 ID（无则返回空串）。
 */
export function getSavedBotId(): string {
  try {
    return window.localStorage.getItem(SELECTED_BOT_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * 保存用户选中的机器人 ID 偏好到 localStorage。
 * @param botId 机器人 ID。
 */
export function saveSelectedBotId(botId: string): void {
  try {
    window.localStorage.setItem(SELECTED_BOT_STORAGE_KEY, botId);
  } catch {
    return;
  }
}

/**
 * 从浏览器 localStorage 读取指定键名对应的编辑器未发草稿（异常或无记录时静默返回空串）。
 * @param draftKey 草稿业务键名（如 `chat:session:ses_xxx` 或 `task-reply:task_xxx`）。
 * @returns 已暂存的草稿 Markdown 文本（无则返回空串）。
 */
export function loadComposerDraft(draftKey: string): string {
  const cleanKey = draftKey.trim();
  if (cleanKey.length === 0) return '';

  try {
    const storedDraft = window.localStorage.getItem(`${COMPOSER_DRAFT_STORAGE_PREFIX}${cleanKey}`);
    if (storedDraft !== null) return storedDraft;

    return '';
  } catch {
    return '';
  }
}

/**
 * 将编辑器未发草稿写入浏览器 localStorage（空白内容自动清理对应键，异常静默降级）。
 * @param draftKey 草稿业务键名。
 * @param content 当前编辑器 Markdown 草稿正文。
 */
export function saveComposerDraft(draftKey: string, content: string): void {
  const cleanKey = draftKey.trim();
  if (cleanKey.length === 0) return;

  const storageKey = `${COMPOSER_DRAFT_STORAGE_PREFIX}${cleanKey}`;
  try {
    if (content.trim().length === 0) {
      window.localStorage.removeItem(storageKey);
      return;
    }
    window.localStorage.setItem(storageKey, content);
  } catch {
    return;
  }
}

/**
 * 清除指定业务键名对应的编辑器本地草稿（消息或跟帖发送成功后立即调用）。
 * @param draftKey 草稿业务键名。
 */
export function clearComposerDraft(draftKey: string): void {
  const cleanKey = draftKey.trim();
  if (cleanKey.length === 0) return;

  try {
    window.localStorage.removeItem(`${COMPOSER_DRAFT_STORAGE_PREFIX}${cleanKey}`);
  } catch {
    return;
  }
}

/**
 * 规整版本号字符串（去首尾空白与可选前导 `v` 字符）。
 * @param rawVersion 原始版本号字符串。
 * @returns 规范化后的纯版本号文本。
 */
function normalizeAppVersionText(rawVersion: string | undefined): string {
  if (rawVersion === undefined) return '';

  return rawVersion.trim().replace(/^v/iu, '');
}

/**
 * 纯函数判定后台版本升级后的前台安全自动刷新策略：
 * 版本未变或已安排刷新返回 `'idle'`；存在发送中或未保存编辑返回 `'wait_save'`；干净空闲返回 `'reload_now'`。
 * @param input 当前页面版本、服务端探测版本与未落盘工作态标记。
 * @returns 智能自动刷新决策状态（`'idle' | 'reload_now' | 'wait_save'`）。
 */
export function evaluateAutoReloadDecision(input: AutoReloadDecisionInput): AutoReloadDecision {
  const loadedVer = normalizeAppVersionText(input.loadedVersion);
  const latestVer = normalizeAppVersionText(input.latestVersion);
  if (loadedVer.length === 0 || latestVer.length === 0) return 'idle';
  if (loadedVer === latestVer) return 'idle';

  const hasPendingWork = input.sending || input.tasksDirty;
  if (hasPendingWork) return 'wait_save';
  if (input.reloadScheduled === true) return 'idle';

  return 'reload_now';
}

/**
 * 规整并校验未知来源的 `relayPending` 外部 AI 转发挂起元数据（来自 `session.meta.relayPending`、会话摘要或 SSE）。
 * @param rawValue 原始元数据值。
 * @returns 规整后的 RelayPendingMeta；缺失有效 workerId 时返回 undefined。
 */
export function parseRelayPendingMeta(rawValue: unknown): types.RelayPendingMeta | undefined {
  if (!isPlainRecord(rawValue)) return undefined;

  if (typeof rawValue.workerId !== 'string' || rawValue.workerId.trim().length === 0) {
    return undefined;
  }

  const workerId = rawValue.workerId.trim();
  let displayName = workerId;
  if (typeof rawValue.displayName === 'string' && rawValue.displayName.trim().length > 0) {
    displayName = rawValue.displayName.trim();
  }
  let helperName: string | undefined;
  if (typeof rawValue.helperName === 'string' && rawValue.helperName.trim().length > 0) {
    helperName = rawValue.helperName.trim();
  }
  const prefixes: string[] = [];
  if (Array.isArray(rawValue.prefixes)) {
    for (const item of rawValue.prefixes) {
      if (typeof item === 'string' && item.trim().length > 0) {
        prefixes.push(item.trim());
      }
    }
  }
  let matchedPrefix: string | undefined;
  if (typeof rawValue.matchedPrefix === 'string' && rawValue.matchedPrefix.trim().length > 0) {
    matchedPrefix = rawValue.matchedPrefix.trim();
  }
  let description: string | undefined;
  if (typeof rawValue.description === 'string' && rawValue.description.trim().length > 0) {
    description = rawValue.description.trim();
  }
  let kind: string | undefined;
  if (typeof rawValue.kind === 'string' && rawValue.kind.trim().length > 0) {
    kind = rawValue.kind.trim();
  }
  const capabilities: string[] = [];
  if (Array.isArray(rawValue.capabilities)) {
    for (const cap of rawValue.capabilities) {
      if (typeof cap === 'string' && cap.trim().length > 0) {
        capabilities.push(cap.trim());
      }
    }
  }
  let relayMessageId: number | undefined;
  if (
    typeof rawValue.relayMessageId === 'number'
    && Number.isSafeInteger(rawValue.relayMessageId)
    && rawValue.relayMessageId > 0
  ) {
    relayMessageId = rawValue.relayMessageId;
  }
  let forwardedAt = Date.now();
  if (typeof rawValue.forwardedAt === 'number' && Number.isFinite(rawValue.forwardedAt)) {
    forwardedAt = rawValue.forwardedAt;
  }

  let prefixesOut: readonly string[] | undefined;
  if (prefixes.length > 0) {
    prefixesOut = prefixes;
  }
  let capabilitiesOut: readonly string[] | undefined;
  if (capabilities.length > 0) {
    capabilitiesOut = capabilities;
  }

  return {
    workerId,
    displayName,
    helperName,
    prefixes: prefixesOut,
    matchedPrefix,
    description,
    kind,
    capabilities: capabilitiesOut,
    relayMessageId,
    forwardedAt,
  };
}

/**
 * 将注册的外部 AI 元数据格式化为高可读性身份标签，例如 `协作者 (relay · Worker)`（自动去重避免重复词）。
 * @param pending 已校验的外部 Relay AI 挂起元数据。
 * @returns 展示身份字符串。
 */
export function formatRelayPendingLabel(pending: types.RelayPendingMeta): string {
  const primary = pending.displayName.trim() || pending.workerId.trim();
  const seenLower = new Set<string>([primary.toLowerCase()]);
  const detailParts: string[] = [];

  const pushDetail = (candidate: string | undefined): void => {
    if (candidate === undefined) return;

    const clean = candidate.trim();
    if (clean.length === 0) return;

    const lower = clean.toLowerCase();
    if (seenLower.has(lower)) return;

    seenLower.add(lower);
    detailParts.push(clean);
  };

  pushDetail(pending.kind);
  if (pending.prefixes !== undefined && pending.prefixes.length > 0) {
    pushDetail(pending.prefixes[0]);
  }
  pushDetail(pending.matchedPrefix);
  pushDetail(pending.helperName);
  pushDetail(pending.workerId);

  if (detailParts.length === 0) return primary;

  return `${primary} (${detailParts.slice(0, 3).join(' · ')})`;
}

/**
 * 从 localStorage 安全读取最近会话摘要列表（按更新时间降序）。
 * @returns 本地缓存的最近会话摘要数组。
 */
export function loadLocalSessionList(): types.LocalSessionSummary[] {
  try {
    const rawJson = window.localStorage.getItem(SESSIONS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return [];

    const parsedValue: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsedValue)) return [];

    //M 逐条校验本地缓存条目字段类型，防止脏数据导致界面渲染报错。
    const validEntries: types.LocalSessionSummary[] = [];
    for (const rawEntry of parsedValue) {
      if (typeof rawEntry !== 'object' || rawEntry === null) {
        continue;
      }
      const candidate = rawEntry as Partial<types.LocalSessionSummary>;
      if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
        continue;
      }
      let sessionTitle = candidate.id;
      if (typeof candidate.title === 'string' && candidate.title.length > 0) {
        sessionTitle = candidate.title;
      }
      let sessionBotId = '';
      if (typeof candidate.botId === 'string') {
        sessionBotId = candidate.botId;
      }
      let sessionBotName = '助手';
      if (typeof candidate.botName === 'string' && candidate.botName.length > 0) {
        sessionBotName = candidate.botName;
      }
      let sessionModel = '';
      if (typeof candidate.model === 'string') {
        sessionModel = candidate.model;
      }
      let sessionWorkspace = 'default';
      if (typeof candidate.workspace === 'string' && candidate.workspace.length > 0) {
        sessionWorkspace = candidate.workspace;
      }
      let sessionSteps = 0;
      if (typeof candidate.steps === 'number' && Number.isFinite(candidate.steps)) {
        sessionSteps = candidate.steps;
      }
      let sessionKind: types.BotSessionKind | undefined;
      if (candidate.kind === 'front' || candidate.kind === 'background' || candidate.kind === 'guest') {
        sessionKind = candidate.kind;
      }
      let sessionChannel: string | undefined;
      if (typeof candidate.channel === 'string' && candidate.channel.trim().length > 0) {
        sessionChannel = candidate.channel.trim();
      }
      let originSessionId: string | undefined;
      if (typeof candidate.originSessionId === 'string' && candidate.originSessionId.length > 0) {
        originSessionId = candidate.originSessionId;
      }
      let sessionUpdatedAt = Date.now();
      if (typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)) {
        sessionUpdatedAt = candidate.updatedAt;
      }
      const relayPending = parseRelayPendingMeta(candidate.relayPending);

      validEntries.push({
        id: candidate.id,                      /** 会话主键 ID */
        title: sessionTitle,                   /** 会话摘要标题 */
        botId: sessionBotId,                   /** 关联机器人 ID */
        botName: sessionBotName,               /** 关联机器人显示名称 */
        model: sessionModel,                   /** 使用模型标识 */
        workspace: sessionWorkspace,           /** 绑定工作区名称 */
        state: candidate.state ?? 'done',      /** 最近已知会话状态 */
        steps: sessionSteps,                   /** 累计推理步数 */
        kind: sessionKind,                     /** 会话类型 */
        channel: sessionChannel,               /** 可选会话渠道标识 */
        originSessionId,                       /** 最初源会话 ID */
        relayPending,                          /** 可选外部 Relay AI 挂起元信息 */
        updatedAt: sessionUpdatedAt,           /** 最近活跃毫秒时间戳 */
      });
    }
    validEntries.sort((leftItem, rightItem) => rightItem.updatedAt - leftItem.updatedAt);
    return validEntries.slice(0, MAX_LOCAL_SESSIONS);
  } catch {
    return [];
  }
}

/**
 * 将最近会话摘要列表持久化写入 localStorage。
 * @param sessionList 会话摘要数组。
 */
export function saveLocalSessionList(sessionList: readonly types.LocalSessionSummary[]): void {
  try {
    const boundedList = sessionList.slice(0, MAX_LOCAL_SESSIONS);
    window.localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(boundedList));
  } catch {
    return;
  }
}

/** 独立工作台子路径匹配正则（匹配 .../workbench、.../workbench/ 或 .../workbench/index.html）。 */
const STANDALONE_WORKBENCH_PATH_RE = /\/workbench\/?(?:index\.html)?$/u;

/**
 * 判断当前页面或指定 pathname 是否位于独立工作台子路径下（兼容公网子路径反代如 /v8/workbench/）。
 * @param pathname 可选显式路径字符串，省略时自动读取 window.location.pathname。
 * @returns 处于独立工作台路径返回 true。
 */
export function isStandaloneWorkbenchPath(pathname?: string): boolean {
  let targetPath = pathname;
  if (targetPath === undefined && typeof window !== 'undefined' && typeof window.location?.pathname === 'string') {
    targetPath = window.location.pathname;
  }
  if (targetPath === undefined || targetPath.length === 0) return false;

  return STANDALONE_WORKBENCH_PATH_RE.test(targetPath);
}

/**
 * 将主应用相对链接（如 `./arch/`）按当前页面路径深度自适应解析（独立工作台子路径下自动升一级为 `../`）。
 * @param relativeHref 相对主服务根目录的链接地址。
 * @param pathname 可选显式路径字符串（用于单测或覆盖默认位置）。
 * @returns 适配当前路径深度的可访问链接。
 */
export function resolveAppRelativeHref(relativeHref: string, pathname?: string): string {
  const trimmedHref = relativeHref.trim();
  if (!trimmedHref.startsWith('./')) return trimmedHref;
  if (isStandaloneWorkbenchPath(pathname)) return `..${trimmedHref.slice(1)}`;

  return trimmedHref;
}

/**
 * 将相对或根路径 API 地址规范化为自适应深度的相对路径，兼容公网子路径（`/v8/`）与独立工作台子路径（`.../workbench/`）。
 * @param routePath 服务端接口路径。
 * @param pathname 可选显式页面路径（默认读取当前浏览器路径）。
 * @returns 规范化后的相对请求路径。
 */
export function resolveRelativeRoutePath(routePath: string, pathname?: string): string {
  let normalizedRoute = routePath;
  if (normalizedRoute.startsWith('/')) {
    normalizedRoute = `.${normalizedRoute}`;
  }
  if (normalizedRoute.startsWith('./') && isStandaloneWorkbenchPath(pathname)) {
    return `..${normalizedRoute.slice(1)}`;
  }
  return normalizedRoute;
}

/**
 * 构建统一携带远端 Bearer 令牌与可选 JSON Content-Type 的请求头对象。
 * @param initHeaders 原始请求头配置。
 * @param hasJsonBody 是否附带 JSON 请求体。
 * @returns 规范化后的 Headers 对象。
 */
function buildAuthorizedHeaders(initHeaders?: HeadersInit, hasJsonBody = false): Headers {
  const savedToken = getSavedAuthToken();
  const requestHeaders = new Headers(initHeaders);
  //M 若本地存有远端访问令牌且未显式覆盖 Authorization 头，则自动附加 Bearer 令牌。
  if (savedToken.length > 0 && !requestHeaders.has('authorization')) {
    requestHeaders.set('authorization', `Bearer ${savedToken}`);
  }
  //M 显式标记桌面/浏览器交互请求头（配合同源 Origin 防护本机子进程无感自批 P0-a′）。
  if (!requestHeaders.has('x-jimubots-ui')) {
    requestHeaders.set('x-jimubots-ui', '1');
  }
  if (hasJsonBody && !requestHeaders.has('content-type')) {
    requestHeaders.set('content-type', 'application/json');
  }
  return requestHeaders;
}

/**
 * 从非 2xx HTTP 响应构造强类型 JimuApiError，并在 401 时按需派发全局登录弹窗事件。
 * @param httpResponse Fetch 返回的非成功响应对象。
 * @param suppressUnauthorizedEvent 是否抑制全局 401 弹窗广播（用于登录表单与 /api/auth/me 探活）。
 * @returns 构造好的 JimuApiError 实例。
 */
async function buildApiErrorFromResponse(
  httpResponse: Response,
  suppressUnauthorizedEvent = false,
): Promise<JimuApiError> {
  const parsedBody = (await httpResponse.json().catch(() => ({}))) as {
    error?: string;                               /** 错误摘要 */
    code?: string;                                /** 错误码 */
    conflicts?: types.TaskLockConflictDetail[];   /** 409 互斥锁冲突明细 */
    retryAfterSec?: number;                       /** 429 限流冷却秒数 */
  };
  //G 认证拦截：收到 401 时广播未鉴权事件，唤醒界面登录弹窗供用户账号密码或令牌登录。
  if (!suppressUnauthorizedEvent && httpResponse.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('jimubots:unauthorized'));
  }
  const errorMessage = parsedBody.error ?? `请求失败（HTTP ${String(httpResponse.status)}）`;
  const errorCode = parsedBody.code ?? `HTTP_${String(httpResponse.status)}`;
  let conflictDetails: readonly types.TaskLockConflictDetail[] | undefined;
  if (Array.isArray(parsedBody.conflicts)) {
    conflictDetails = parsedBody.conflicts;
  }
  let retryAfterSec: number | undefined;
  if (typeof parsedBody.retryAfterSec === 'number' && Number.isFinite(parsedBody.retryAfterSec)) {
    retryAfterSec = parsedBody.retryAfterSec;
  }
  return new JimuApiError(httpResponse.status, errorCode, errorMessage, conflictDetails, retryAfterSec);
}

/**
 * 统一发起 JimuBots JSON API 请求并解析响应（自动附加 Bearer 令牌与 401 事件派发）。
 * @param routePath 服务端相对接口路径（如 `./api/bots`）。
 * @param requestInit Fetch 请求选项。
 * @param suppressUnauthorizedEvent 是否抑制全局 401 弹窗广播。
 * @returns 解析后的强类型 JSON 对象。
 */
async function requestJson<T>(
  routePath: string,
  requestInit: RequestInit = {},
  suppressUnauthorizedEvent = false,
): Promise<T> {
  const requestHeaders = buildAuthorizedHeaders(requestInit.headers, requestInit.body !== undefined);
  const resolvedPath = resolveRelativeRoutePath(routePath);
  const httpResponse = await fetch(resolvedPath, {
    ...requestInit,             /** 透传请求方法、信号与请求体等配置 */
    headers: requestHeaders,    /** 注入鉴权与 JSON 请求头 */
  });
  if (!httpResponse.ok) {
    const apiError = await buildApiErrorFromResponse(httpResponse, suppressUnauthorizedEvent);
    throw apiError;
  }

  const parsedBody = (await httpResponse.json().catch(() => ({}))) as T;
  return parsedBody;
}

/**
 * 拉取后端健康探针状态（GET ./api/health）。
 * @param abortSignal 可选取消信号。
 * @returns 后端健康状态响应。
 */
export function fetchHealth(abortSignal?: AbortSignal): Promise<types.HealthResponse> {
  return requestJson<types.HealthResponse>('./api/health', { signal: abortSignal });
}

/**
 * 判断会话摘要是否属于主聊天窗可选入及侧栏常规列表可展示的前台会话；
 * 明确排除 `guest`、`background` 与 `peer_` 隔离会话，防止主窗口误切入只读会话。
 * @param session 会话摘要或最小会话标识对象。
 * @returns 允许作为常规主对话展示和选入返回 true。
 */
export function isPrimarySelectableSession(
  session: Pick<types.LocalSessionSummary, 'id' | 'kind'>,
): boolean {
  const trimmedId = session.id.trim().toLowerCase();
  if (trimmedId.length === 0 || trimmedId.startsWith('peer_')) return false;
  if (session.kind === 'guest' || session.kind === 'background') return false;

  return true;
}

/**
 * 拉取全局模型运行态、熔断冷却倒计时与 Token 用量估算快照（GET ./api/models/health）；
 * 若后端未挂载或请求不可用，静默降级返回 `available: false` 与空列表。
 * @param abortSignal 可选取消请求信号。
 * @returns 模型健康与冷却快照。
 */
export async function fetchModelsHealth(abortSignal?: AbortSignal): Promise<types.ModelsHealthSnapshot> {
  const emptySnapshot: types.ModelsHealthSnapshot = {
    ok: false,
    available: false,
    generatedAt: Date.now(),
    totalModels: 0,
    activeCooldownCount: 0,
    models: [],
  };
  try {
    const payload = await requestJson<{
      readonly ok?: boolean;
      readonly available?: boolean;
      readonly generatedAt?: number;
      readonly totalModels?: number;
      readonly activeCooldownCount?: number;
      readonly models?: readonly types.ModelHealthEntry[];
    }>('./api/models/health', { signal: abortSignal }, true);
    if (payload.available !== true || !Array.isArray(payload.models)) {
      return {
        ...emptySnapshot,
        ok: payload.ok === true,
      };
    }

    let resolvedGeneratedAt = Date.now();
    if (typeof payload.generatedAt === 'number' && Number.isFinite(payload.generatedAt)) {
      resolvedGeneratedAt = payload.generatedAt;
    }
    let resolvedTotal = payload.models.length;
    if (typeof payload.totalModels === 'number' && Number.isFinite(payload.totalModels)) {
      resolvedTotal = payload.totalModels;
    }
    let resolvedCooldown = 0;
    if (typeof payload.activeCooldownCount === 'number' && Number.isFinite(payload.activeCooldownCount)) {
      resolvedCooldown = payload.activeCooldownCount;
    }

    return {
      ok: payload.ok === true,
      available: true,
      generatedAt: resolvedGeneratedAt,
      totalModels: resolvedTotal,
      activeCooldownCount: resolvedCooldown,
      models: payload.models,
    };
  } catch {
    return emptySnapshot;
  }
}

/**
 * 规整并校验 `GET /api/bots` 返回的独占机器人外部 AI 接管信息（`exclusiveHelper`）。
 * @param rawValue 原始未知值。
 * @returns 合法的 BotExclusiveHelperInfo 或 undefined。
 */
export function parseBotExclusiveHelperInfo(rawValue: unknown): types.BotExclusiveHelperInfo | undefined {
  if (!isPlainRecord(rawValue)) return undefined;

  if (typeof rawValue.workerId !== 'string' || rawValue.workerId.trim().length === 0) {
    return undefined;
  }

  const workerId = rawValue.workerId.trim();
  let displayName = workerId;
  if (typeof rawValue.displayName === 'string' && rawValue.displayName.trim().length > 0) {
    displayName = rawValue.displayName.trim();
  }
  return { workerId, displayName };
}

/**
 * 从后端动态拉取当前全部机器人清单（GET ./api/bots）。
 * @param abortSignal 可选取消信号。
 * @returns 机器人摘要数组（含可选 `exclusiveHelper` 外部 AI 接管信息）。
 */
export async function fetchBots(abortSignal?: AbortSignal): Promise<types.BotProfile[]> {
  const botsPayload = await requestJson<{
    readonly ok: boolean;                                            /** 请求成功标记 */
    readonly bots: ReadonlyArray<Record<string, unknown>>;           /** 动态机器人数组 */
  }>('./api/bots', { signal: abortSignal });
  let rawList: ReadonlyArray<Record<string, unknown>> = [];
  if (Array.isArray(botsPayload.bots)) {
    rawList = botsPayload.bots;
  }
  const normalized: types.BotProfile[] = [];
  for (const item of rawList) {
    if (!isPlainRecord(item) || typeof item.id !== 'string') {
      continue;
    }
    const botId = item.id.trim();
    if (botId.length === 0) {
      continue;
    }
    let botName = botId;
    if (typeof item.name === 'string' && item.name.trim().length > 0) {
      botName = item.name.trim();
    }
    let botModel = '';
    if (typeof item.model === 'string') {
      botModel = item.model.trim();
    }
    let botWorkspace = 'default';
    if (typeof item.workspace === 'string' && item.workspace.trim().length > 0) {
      botWorkspace = item.workspace.trim();
    }
    const exclusiveHelper = parseBotExclusiveHelperInfo(item.exclusiveHelper);
    normalized.push({
      id: botId,
      name: botName,
      model: botModel,
      workspace: botWorkspace,
      ...(exclusiveHelper !== undefined && { exclusiveHelper }),
    });
  }
  return normalized;
}

/**
 * 规范化发往 /api/message 与 /api/message/async 的入站载荷，按需透传非空 model 与 attachments。
 * @param messagePayload 原始入站消息请求体。
 * @returns 清理空覆盖字段后的请求体对象。
 */
function buildSendMessageRequestBody(messagePayload: types.SendMessagePayload): types.SendMessagePayload {
  let cleanModel: string | undefined;
  if (messagePayload.model !== undefined && messagePayload.model.trim().length > 0) {
    cleanModel = messagePayload.model.trim();
  }
  let cleanAttachments: readonly types.ChatAttachment[] | undefined;
  if (messagePayload.attachments !== undefined && messagePayload.attachments.length > 0) {
    cleanAttachments = messagePayload.attachments;
  }
  let debugFlag: boolean | undefined;
  if (messagePayload.debug === true) {
    debugFlag = true;
  }
  let traceEnabledFlag: boolean | undefined;
  if (messagePayload.traceEnabled !== undefined) {
    traceEnabledFlag = messagePayload.traceEnabled === true;
  }
  let cleanClientMsgId: string | undefined;
  if (messagePayload.clientMsgId !== undefined && messagePayload.clientMsgId.trim().length > 0) {
    cleanClientMsgId = messagePayload.clientMsgId.trim();
  }

  return {
    text: messagePayload.text,
    bot: messagePayload.bot,
    from: messagePayload.from,
    workspace: messagePayload.workspace,
    sessionId: messagePayload.sessionId,
    kind: messagePayload.kind,
    taskId: messagePayload.taskId,
    thinkingEffort: messagePayload.thinkingEffort,
    model: cleanModel,
    attachments: cleanAttachments,
    debug: debugFlag,
    traceEnabled: traceEnabledFlag,
    clientMsgId: cleanClientMsgId,
  };
}

/**
 * 向后端发送一条真实用户对话消息并等待完整推理与工具循环结果（POST ./api/message）。
 * @param messagePayload 入站消息参数（支持可选 model 与 attachments）。
 * @param abortSignal 可选取消请求信号。
 * @returns 回复结果、持久化 sessionId 与工具调用记录。
 */
export function sendMessage(
  messagePayload: types.SendMessagePayload,
  abortSignal?: AbortSignal,
): Promise<types.SendMessageResponse> {
  const normalizedBody = buildSendMessageRequestBody(messagePayload);
  return requestJson<types.SendMessageResponse>('./api/message', {
    method: 'POST',                            /** 以 POST 提交用户入站对话消息 */
    body: JSON.stringify(normalizedBody),      /** 序列化消息内容、模型覆盖与附件 */
    signal: abortSignal,                       /** 可选取消请求信号 */
  });
}

/**
 * 异步提交一条用户消息并在服务端后台运行，立即返回 HTTP 202 与 sessionId（POST ./api/message/async）。
 * @param messagePayload 入站消息参数（支持可选 model 与 attachments）。
 * @param abortSignal 可选取消请求信号。
 * @returns 202 异步受理结果。
 */
export function sendMessageAsync(
  messagePayload: types.SendMessagePayload,
  abortSignal?: AbortSignal,
): Promise<types.SendMessageAsyncResponse> {
  const normalizedBody = buildSendMessageRequestBody(messagePayload);
  return requestJson<types.SendMessageAsyncResponse>('./api/message/async', {
    method: 'POST',                            /** 以 POST 提交异步对话任务 */
    body: JSON.stringify(normalizedBody),      /** 序列化消息内容、模型覆盖与附件 */
    signal: abortSignal,                       /** 可选取消请求信号 */
  });
}

/**
 * 按会话 ID 拉取持久化会话完整消息轨迹、步数、状态与扩展 meta（GET ./api/sessions/:id）。
 * @param sessionId 目标会话唯一 ID。
 * @param abortSignal 可选取消信号。
 * @returns 持久化会话完整记录。
 */
export async function fetchSession(
  sessionId: string,
  abortSignal?: AbortSignal,
): Promise<types.StoredSessionRecord> {
  const sessionPayload = await requestJson<{
    readonly ok: boolean;                           /** 请求成功标记 */
    readonly session: types.StoredSessionRecord;    /** 持久化会话对象 */
  }>(`./api/sessions/${encodeURIComponent(sessionId)}`, { signal: abortSignal });
  return sessionPayload.session;
}

/** 导出会话 Markdown 文件的结果摘要。 */
export interface ExportSessionMarkdownResult {
  readonly filename: string;    /** 触发下载的安全文件名 */
  readonly bytes: number;       /** 导出的 UTF-8 文本字节大小 */
}

/**
 * 从响应头 `Content-Disposition` 安全提取 `.md` 下载文件名，缺省或非法时回落为 `session-<safeId>.md`。
 * @param headerValue 服务端返回的 Content-Disposition 响应头原文。
 * @param fallbackSessionId 回退用的会话主键 ID。
 * @returns 仅含安全 ASCII 字符的 `.md` 文件名。
 */
export function parseExportFilenameFromHeader(headerValue: string | null, fallbackSessionId: string): string {
  if (headerValue !== null && headerValue.trim().length > 0) {
    const quotedMatch = /filename="([^"\r\n]+)"/iu.exec(headerValue);
    const bareMatch = /filename=([^\s;\r\n]+)/iu.exec(headerValue);
    const rawCandidate = (quotedMatch?.[1] ?? bareMatch?.[1] ?? '').trim();
    const safeCandidate = rawCandidate.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
    if (safeCandidate.length > 0 && safeCandidate.toLowerCase().endsWith('.md')) {
      return safeCandidate;
    }
  }

  const safeId =
    fallbackSessionId
      .trim()
      .replace(/[^A-Za-z0-9_-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 64) || 'export';
  return `session-${safeId}.md`;
}

/**
 * 调用后端 `GET ./api/sessions/:id/export?format=md` 导出 Obsidian 兼容 Markdown，
 * 自动携带当前认证头与 `AbortSignal`，通过浏览器 Blob 触发 `.md` 文件下载并及时释放 ObjectURL。
 * @param sessionId 目标会话唯一 ID。
 * @param abortSignal 可选取消请求信号。
 * @returns 已触发下载的文件名与字节大小。
 */
export async function exportSessionMarkdown(
  sessionId: string,
  abortSignal?: AbortSignal,
): Promise<ExportSessionMarkdownResult> {
  const cleanId = sessionId.trim();
  if (cleanId.length === 0) {
    throw new JimuApiError(400, 'INVALID_SESSION_ID', '会话 ID 不能为空');
  }

  const requestHeaders = buildAuthorizedHeaders(undefined, false);
  const resolvedPath = resolveRelativeRoutePath(`./api/sessions/${encodeURIComponent(cleanId)}/export?format=md`);
  const httpResponse = await fetch(resolvedPath, {
    method: 'GET',
    headers: requestHeaders,
    signal: abortSignal,
  });
  if (!httpResponse.ok) {
    const apiError = await buildApiErrorFromResponse(httpResponse, false);
    throw apiError;
  }

  const markdownText = await httpResponse.text();
  const filename = parseExportFilenameFromHeader(httpResponse.headers.get('content-disposition'), cleanId);
  const mdBlob = new Blob([markdownText], { type: 'text/markdown; charset=utf-8' });

  if (typeof document !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(mdBlob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    const cleanupDownload = (): void => {
      anchor.remove();
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    };
    try {
      anchor.click();
    } finally {
      //M 延迟 1000ms 释放临时节点与 Blob URL，兼容 Tauri WebView2 与 Safari 异步下载管线。
      if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
        window.setTimeout(cleanupDownload, 1000);
      }
      if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
        setTimeout(cleanupDownload, 1000);
      }
    }
  }

  return {
    filename,
    bytes: mdBlob.size,
  };
}

/**
 * 规整单条服务端会话摘要记录，过滤缺失主键的脏条目。
 * @param rawSession 后端返回的原始会话摘要对象。
 * @returns 规整后的 ServerSessionSummary 或 undefined。
 */
function normalizeServerSessionSummary(rawSession: unknown): types.ServerSessionSummary | undefined {
  if (!isPlainRecord(rawSession)) return undefined;
  if (typeof rawSession.id !== 'string' || rawSession.id.trim().length === 0) return undefined;

  let botId = '';
  if (typeof rawSession.botId === 'string') {
    botId = rawSession.botId;
  }
  let botName = '助手';
  if (typeof rawSession.botName === 'string' && rawSession.botName.trim().length > 0) {
    botName = rawSession.botName.trim();
  }
  let workspace = 'default';
  if (typeof rawSession.workspace === 'string' && rawSession.workspace.trim().length > 0) {
    workspace = rawSession.workspace.trim();
  }
  let kind: types.BotSessionKind | undefined;
  if (rawSession.kind === 'front' || rawSession.kind === 'background' || rawSession.kind === 'guest') {
    kind = rawSession.kind;
  }
  let steps = 0;
  if (typeof rawSession.steps === 'number' && Number.isFinite(rawSession.steps)) {
    steps = rawSession.steps;
  }
  let reply = '';
  if (typeof rawSession.reply === 'string') {
    reply = rawSession.reply;
  }
  let createdAt = Date.now();
  if (typeof rawSession.createdAt === 'number' && Number.isFinite(rawSession.createdAt)) {
    createdAt = rawSession.createdAt;
  }
  let updatedAt = createdAt;
  if (typeof rawSession.updatedAt === 'number' && Number.isFinite(rawSession.updatedAt)) {
    updatedAt = rawSession.updatedAt;
  }
  let taskId: string | undefined;
  if (typeof rawSession.taskId === 'string' && rawSession.taskId.trim().length > 0) {
    taskId = rawSession.taskId.trim();
  }
  let model: string | undefined;
  if (typeof rawSession.model === 'string' && rawSession.model.trim().length > 0) {
    model = rawSession.model.trim();
  }
  let channel: string | undefined;
  if (typeof rawSession.channel === 'string' && rawSession.channel.trim().length > 0) {
    channel = rawSession.channel.trim();
  }
  let originSessionId: string | undefined;
  if (typeof rawSession.originSessionId === 'string' && rawSession.originSessionId.trim().length > 0) {
    originSessionId = rawSession.originSessionId.trim();
  }
  const relayPending = parseRelayPendingMeta(rawSession.relayPending);

  return {
    id: rawSession.id.trim(),                           /** 会话主键 ID */
    botId,                                              /** 关联机器人 ID */
    botName,                                            /** 关联机器人显示名 */
    workspace,                                          /** 绑定工作区 */
    kind,                                               /** 会话类型 */
    state: normalizeSessionState(rawSession.state),     /** 当前运行态 */
    steps,                                              /** 累计推理步数 */
    reply,                                              /** 最新回复摘要 */
    updatedAt,                                          /** 最近更新时间戳 */
    createdAt,                                          /** 创建时间戳 */
    taskId,                                             /** 可选关联任务 ID */
    model,                                              /** 可选模型标识 */
    channel,                                            /** 可选会话渠道标识 */
    originSessionId,                                    /** 可选源会话 ID */
    relayPending,                                       /** 可选外部 Relay AI 挂起元信息 */
  };
}

/**
 * 拉取服务端持久化会话列表（GET ./api/sessions?botId=&workspace=&kind=&limit=100）；404 时温和降级。
 * @param params 可选过滤条件与取消信号。
 * @returns 服务端会话摘要列表包装。
 */
export async function fetchServerSessions(
  params: types.FetchServerSessionsParams = {},
): Promise<types.ServerSessionsListResult> {
  const queryParams = new URLSearchParams();
  if (params.botId !== undefined && params.botId.trim().length > 0) {
    queryParams.set('botId', params.botId.trim());
  }
  if (params.workspace !== undefined && params.workspace.trim().length > 0) {
    queryParams.set('workspace', params.workspace.trim());
  }
  if (params.kind !== undefined) {
    queryParams.set('kind', params.kind);
  }
  let limitCount = 100;
  if (params.limit !== undefined && Number.isInteger(params.limit) && params.limit > 0) {
    limitCount = params.limit;
  }
  queryParams.set('limit', String(limitCount));

  const routeUrl = `./api/sessions?${queryParams.toString()}`;
  try {
    const rawPayload = await requestJson<{
      readonly ok?: boolean;                /** 请求成功标记 */
      readonly sessions?: readonly unknown[];  /** 服务端会话原始数组 */
    }>(routeUrl, { signal: params.signal });
    const parsedSessions: types.ServerSessionSummary[] = [];
    if (Array.isArray(rawPayload.sessions)) {
      for (const rawEntry of rawPayload.sessions) {
        const normalized = normalizeServerSessionSummary(rawEntry);
        if (normalized !== undefined) {
          parsedSessions.push(normalized);
        }
      }
    }
    parsedSessions.sort((left, right) => right.updatedAt - left.updatedAt);
    return {
      available: true,
      sessions: parsedSessions,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { available: false, sessions: [] };
    }
    throw caughtError;
  }
}


/**
 * 请求服务端立即停止正在运行中的会话（POST ./api/sessions/:id/stop）。
 * @param sessionId 目标会话唯一 ID。
 * @returns 停止执行后的最新会话状态响应。
 */
export async function stopSession(sessionId: string): Promise<types.StopSessionResponse> {
  const encodedId = encodeURIComponent(sessionId);
  const stopPayload = await requestJson<{
    readonly ok: boolean;             /** 请求成功标记 */
    readonly sessionId: string;       /** 会话主键 ID */
    readonly stopped: boolean;        /** 是否实际中止运行中任务 */
    readonly state: unknown;          /** 停止后的会话状态 */
  }>(`./api/sessions/${encodedId}/stop`, {
    method: 'POST',                   /** 以 POST 触发运行中会话安全中止 */
  });
  return {
    ok: stopPayload.ok === true,
    sessionId: stopPayload.sessionId,
    stopped: stopPayload.stopped === true,
    state: normalizeSessionState(stopPayload.state),
  };
}

/**
 * 获取经脱敏处理后的完整服务端配置快照（GET ./api/settings）。
 * @param abortSignal 可选取消信号。
 * @returns 脱敏配置响应。
 */
export function fetchSettings(abortSignal?: AbortSignal): Promise<types.SettingsSnapshotResponse> {
  return requestJson<types.SettingsSnapshotResponse>('./api/settings', { signal: abortSignal });
}

/**
 * 触发服务端重新读取并校验磁盘 config.yaml，热刷新机器人与供应商配置（POST ./api/settings/reload）。
 * @returns 重载结果与最新脱敏配置快照。
 */
export function reloadSettings(): Promise<types.ReloadSettingsResponse> {
  return requestJson<types.ReloadSettingsResponse>('./api/settings/reload', {
    method: 'POST',    /** 以 POST 触发服务端重读 config.yaml */
  });
}

/**
 * 拉取托管外部程序状态清单（GET ./api/programs）；若当前服务端未挂载 programs 插件则返回空数组。
 * @param abortSignal 可选取消信号。
 * @returns 托管程序状态快照列表。
 */
export async function fetchPrograms(abortSignal?: AbortSignal): Promise<types.ProgramSnapshot[]> {
  try {
    const programsPayload = await requestJson<{
      readonly ok: boolean;                          /** 请求成功标记 */
      readonly programs: types.ProgramSnapshot[];    /** 托管程序快照数组 */
    }>('./api/programs', { signal: abortSignal });
    return programsPayload.programs;
  } catch (caughtError: unknown) {
    //G 当未启用 programs 插件时接口返回 404，安全降级为空清单（401 鉴权错误仍继续上抛触发令牌弹窗）。
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) return [];

    throw caughtError;
  }
}

/**
 * 触发托管外部程序的启停、重启或立即探活操作（POST ./api/programs/:name/{start|stop|restart|probe}）。
 * @param input 目标程序名与动作类型（#783 单对象入参）。
 * @returns 更新后的程序快照（如后端返回）。
 */
export async function controlProgramAction(input: {
  readonly name: string;                                         /** 托管程序唯一名称 */
  readonly action: 'start' | 'stop' | 'restart' | 'probe';       /** 控制动作 */
}): Promise<types.ProgramSnapshot | undefined> {
  const cleanName = input.name.trim();
  if (cleanName.length === 0) return undefined;

  const encodedName = encodeURIComponent(cleanName);
  const resPayload = await requestJson<{
    readonly ok: boolean;                      /** 请求成功标记 */
    readonly program?: types.ProgramSnapshot;  /** 更新后的程序快照 */
  }>(`./api/programs/${encodedName}/${input.action}`, {
    method: 'POST',                            /** 以 POST 触发程序生命周期控制或探活 */
  });
  return resPayload.program;
}

/**
 * 按会话 ID 拉取单会话事件轨迹与关键变量变化（GET ./api/trace/events?sessionId=...&order=desc&limit=100）；
 * 若服务端尚未挂载 trace 插件返回 404，则温和降级返回 available=false。
 * @param params 会话轨迹查询参数（含 sessionId、order、limit 与 onlyKeyVars）。
 * @returns 结构化轨迹查询结果。
 */
export async function fetchSessionTrace(params: types.FetchSessionTraceParams): Promise<types.SessionTraceResult> {
  const searchParams = new URLSearchParams();
  searchParams.set('sessionId', params.sessionId);
  let sortOrder: types.TraceSortOrder = 'desc';
  if (params.order === 'asc') {
    sortOrder = 'asc';
  }
  searchParams.set('order', sortOrder);

  let onlyKeyVarsFlag = '0';
  if (params.onlyKeyVars === true) {
    onlyKeyVarsFlag = '1';
  }
  searchParams.set('onlyKeyVars', onlyKeyVarsFlag);
  if (params.afterSeq !== undefined) {
    searchParams.set('afterSeq', String(params.afterSeq));
  }
  if (params.beforeSeq !== undefined) {
    searchParams.set('beforeSeq', String(params.beforeSeq));
  }
  let limitCount = 100;
  if (params.limit !== undefined) {
    limitCount = params.limit;
  }
  searchParams.set('limit', String(limitCount));

  const routeUrl = `./api/trace/events?${searchParams.toString()}`;
  try {
    const tracePayload = await requestJson<{
      readonly ok: boolean;                             /** 请求成功标记 */
      readonly sessionId: string | null;                /** 查询的目标会话 ID */
      readonly count: number;                           /** 本次返回条数 */
      readonly latestSeq: number;                       /** 本批次最大 seq 游标 */
      readonly oldestSeq?: number | null;               /** 本批次最小 seq 游标 */
      readonly hasMore?: boolean;                       /** 是否仍有更早或更多连续记录 */
      readonly events: types.TraceEventItem[];          /** 脱敏事件轨迹数组 */
    }>(routeUrl, { signal: params.signal });

    let oldestSeq: number | null = null;
    if (typeof tracePayload.oldestSeq === 'number' && Number.isSafeInteger(tracePayload.oldestSeq)) {
      oldestSeq = tracePayload.oldestSeq;
    }
    if (oldestSeq === null && tracePayload.events.length > 0) {
      for (const eventItem of tracePayload.events) {
        if (oldestSeq === null || eventItem.seq < oldestSeq) {
          oldestSeq = eventItem.seq;
        }
      }
    }

    return {
      available: true,                                      /** trace 插件已挂载 */
      sessionId: tracePayload.sessionId ?? params.sessionId, /** 目标会话 ID */
      count: tracePayload.count,                            /** 轨迹条数 */
      latestSeq: tracePayload.latestSeq,                    /** 最新序号 */
      oldestSeq,                                            /** 本批次最早序号 */
      hasMore: tracePayload.hasMore === true,               /** 是否仍有更多记录 */
      events: tracePayload.events,                          /** 事件列表 */
    };
  } catch (caughtError: unknown) {
    //G 服务端未挂载 trace 插件返回 404 时温和降级，401 鉴权错误仍上抛触发令牌弹窗。
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return {
        available: false,                  /** 标记服务端尚未挂载 trace 插件 */
        sessionId: params.sessionId,       /** 查询目标会话 ID */
        count: 0,                          /** 空条数 */
        latestSeq: 0,                      /** 空游标 */
        oldestSeq: null,                   /** 空最早游标 */
        hasMore: false,                    /** 无更多记录 */
        events: [],                        /** 空事件列表 */
      };
    }
    throw caughtError;
  }
}

/**
 * 规整服务端返回的事件轨迹存储统计字段。
 * @param raw 原始统计字段对象。
 * @returns 强类型 TraceStorageStats 对象。
 */
function normalizeTraceStorageStats(raw: {
  readonly eventCount?: unknown;      /** 事件总数 */
  readonly sessionCount?: unknown;    /** 会话总数 */
  readonly blobCount?: unknown;       /** 缓存块总数 */
  readonly orphanBlobCount?: unknown; /** 孤儿缓存块数 */
  readonly blobBytes?: unknown;       /** 缓存字节数 */
  readonly recordMode?: unknown;      /** 录制模式 */
  readonly dbFileBytes?: unknown;     /** 主库文件字节数 */
  readonly walFileBytes?: unknown;    /** WAL 文件字节数 */
}): types.TraceStorageStats {
  let recordMode: types.TraceRecordMode = 'on_demand';
  if (raw.recordMode === 'all') {
    recordMode = 'all';
  }
  let dbFileBytes: number | null = null;
  if (typeof raw.dbFileBytes === 'number' && Number.isFinite(raw.dbFileBytes)) {
    dbFileBytes = raw.dbFileBytes;
  }
  let walFileBytes: number | null = null;
  if (typeof raw.walFileBytes === 'number' && Number.isFinite(raw.walFileBytes)) {
    walFileBytes = raw.walFileBytes;
  }

  return {
    eventCount: Number(raw.eventCount ?? 0),
    sessionCount: Number(raw.sessionCount ?? 0),
    blobCount: Number(raw.blobCount ?? 0),
    orphanBlobCount: Number(raw.orphanBlobCount ?? 0),
    blobBytes: Number(raw.blobBytes ?? 0),
    recordMode,
    dbFileBytes,
    walFileBytes,
  };
}

/**
 * 拉取管理员事件轨迹存储统计快照（GET ./api/trace/stats）；
 * 非管理员收到 403 或未挂载插件收到 404 时温和降级，不打断设置页浏览。
 * @param input 可选取消信号（`#783` 单对象入参）。
 * @returns 包含权限与可用性标记的存储统计结果。
 */
export async function fetchTraceStats(input?: {
  readonly signal?: AbortSignal;    /** 可选取消请求信号 */
}): Promise<types.TraceStatsResult> {
  try {
    const payload = await requestJson<{
      readonly ok: boolean;               /** 请求成功标记 */
      readonly eventCount?: unknown;      /** 事件总数 */
      readonly sessionCount?: unknown;    /** 会话总数 */
      readonly blobCount?: unknown;       /** 缓存块总数 */
      readonly orphanBlobCount?: unknown; /** 孤儿缓存块数 */
      readonly blobBytes?: unknown;       /** 缓存总字节数 */
      readonly recordMode?: unknown;      /** 录制模式 */
      readonly dbFileBytes?: unknown;     /** 主库文件字节大小 */
      readonly walFileBytes?: unknown;    /** WAL 文件字节大小 */
    }>('./api/trace/stats', { signal: input?.signal });
    return {
      available: true,
      forbidden: false,
      stats: normalizeTraceStorageStats(payload),
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 403) {
      return { available: true, forbidden: true };
    }
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { available: false, forbidden: false };
    }
    throw caughtError;
  }
}

/**
 * 管理员执行事件轨迹按天清理或全量清空并回收孤儿缓存（POST ./api/trace/prune）。
 * @param input 清理策略参数（`#783` 单对象入参）。
 * @returns 删除条数、WAL 整理结果及最新统计快照。
 */
export async function pruneTraceStorage(
  input: types.PruneTraceStorageParams,
): Promise<types.PruneTraceStorageResult> {
  const payload = await requestJson<{
    readonly ok: boolean;                      /** 请求成功标记 */
    readonly deletedEvents: number;            /** 删除的事件条数 */
    readonly deletedOrphanBlobs: number;       /** 回收的孤儿缓存数 */
    readonly walCompacted: boolean;            /** WAL 是否整理完成 */
    readonly statsAfter: Record<string, unknown>; /** 清理后的最新统计 */
  }>('./api/trace/prune', {
    method: 'POST',
    body: JSON.stringify({
      olderThanDays: input.olderThanDays,
      clearAll: input.clearAll,
      compactWal: input.compactWal,
    }),
  });
  return {
    ok: payload.ok === true,
    deletedEvents: Number(payload.deletedEvents ?? 0),
    deletedOrphanBlobs: Number(payload.deletedOrphanBlobs ?? 0),
    walCompacted: payload.walCompacted === true,
    statsAfter: normalizeTraceStorageStats(payload.statsAfter),
  };
}

/**
 * 查询单会话按需事件轨迹持续录制开关状态（GET ./api/sessions/:id/trace-mode）。
 * 服务端尚未同步该会话或未挂载路由（404）时温和降级返回 available=false。
 * @param input 目标会话 ID 与可选取消信号（`#783` 单对象入参）。
 * @returns 单会话调试录制模式状态。
 */
export async function fetchSessionTraceMode(input: {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly signal?: AbortSignal; /** 可选取消信号 */
}): Promise<types.SessionTraceModeResult> {
  const encodedId = encodeURIComponent(input.sessionId);
  try {
    const modePayload = await requestJson<{
      readonly ok: boolean;             /** 请求成功标记 */
      readonly sessionId: string;       /** 会话主键 ID */
      readonly enabled: boolean;        /** 是否已开启本会话调试录制 */
      readonly recordMode?: unknown;    /** 服务端全局 trace 录制模式 */
    }>(`./api/sessions/${encodedId}/trace-mode`, { signal: input.signal });
    let recordMode: types.TraceRecordMode = 'on_demand';
    if (modePayload.recordMode === 'all') {
      recordMode = 'all';
    }
    return {
      available: true,
      sessionId: modePayload.sessionId || input.sessionId,
      enabled: modePayload.enabled === true,
      recordMode,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return {
        available: false,
        sessionId: input.sessionId,
        enabled: false,
        recordMode: 'on_demand',
      };
    }
    throw caughtError;
  }
}

/**
 * 持久化切换单会话事件轨迹持续录制开关（POST ./api/sessions/:id/trace-mode）。
 * @param input 目标会话 ID 与开关布尔值（`#783` 单对象入参）。
 * @returns 更新后的单会话调试录制状态。
 */
export async function updateSessionTraceMode(input: {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly enabled: boolean;     /** 是否启用本会话调试录制 */
}): Promise<types.SessionTraceModeResult> {
  const encodedId = encodeURIComponent(input.sessionId);
  const modePayload = await requestJson<{
    readonly ok: boolean;             /** 请求成功标记 */
    readonly sessionId: string;       /** 会话主键 ID */
    readonly enabled: boolean;        /** 最新开关状态 */
    readonly recordMode?: unknown;    /** 服务端全局 trace 录制模式 */
  }>(`./api/sessions/${encodedId}/trace-mode`, {
    method: 'POST',
    body: JSON.stringify({ enabled: input.enabled }),
  });
  let recordMode: types.TraceRecordMode = 'on_demand';
  if (modePayload.recordMode === 'all') {
    recordMode = 'all';
  }
  return {
    available: true,
    sessionId: modePayload.sessionId || input.sessionId,
    enabled: modePayload.enabled === true,
    recordMode,
  };
}

/**
 * 仅清空指定会话已录制的事件轨迹记录（DELETE ./api/sessions/:id/trace）。
 * @param input 目标会话 ID（`#783` 单对象入参）。
 * @returns 清空条数与确认信息。
 */
export function clearSessionTrace(input: {
  readonly sessionId: string;    /** 目标会话 ID */
}): Promise<types.ClearSessionTraceResult> {
  const encodedId = encodeURIComponent(input.sessionId);
  return requestJson<types.ClearSessionTraceResult>(`./api/sessions/${encodedId}/trace`, {
    method: 'DELETE',
  });
}


/**
 * 按内容哈希懒加载经脱敏处理的去重快照正文（GET ./api/trace/blobs/:hash）。
 * @param blobHash 快照内容 SHA-256 哈希。
 * @param abortSignal 可选取消信号。
 * @returns 脱敏去重快照完整记录。
 */
export async function fetchTraceBlob(
  blobHash: string,
  abortSignal?: AbortSignal,
): Promise<types.TraceBlobRecord> {
  const encodedHash = encodeURIComponent(blobHash);
  const blobPayload = await requestJson<{
    readonly ok: boolean;                  /** 请求成功标记 */
    readonly blob: types.TraceBlobRecord;  /** 已脱敏快照记录 */
  }>(`./api/trace/blobs/${encodedHash}`, { signal: abortSignal });
  return blobPayload.blob;
}

/**
 * 拉取人工审批工单列表（GET ./api/approvals）；
 * 若服务端尚未挂载 approval 插件返回 404，则温和降级返回 available=false。
 * @param params 可选状态筛选与取消信号。
 * @returns 审批工单列表响应。
 */
export async function fetchApprovals(params: types.FetchApprovalsParams = {}): Promise<types.ApprovalsListResult> {
  let routeUrl = './api/approvals';
  if (params.status !== undefined) {
    const searchParams = new URLSearchParams();
    searchParams.set('status', params.status);
    routeUrl = `./api/approvals?${searchParams.toString()}`;
  }

  try {
    const approvalsPayload = await requestJson<{
      readonly ok: boolean;                             /** 请求成功标记 */
      readonly approvals: types.ApprovalRecord[];       /** 审批工单快照数组 */
    }>(routeUrl, { signal: params.signal });
    return {
      available: true,                             /** approval 插件已挂载 */
      approvals: approvalsPayload.approvals,       /** 工单列表快照 */
    };
  } catch (caughtError: unknown) {
    //G 服务端未挂载 approval 插件返回 404 时温和降级，401 鉴权错误仍上抛触发令牌弹窗。
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return {
        available: false,    /** 标记服务端尚未挂载 approval 插件 */
        approvals: [],       /** 空工单列表 */
      };
    }
    throw caughtError;
  }
}


/**
 * 提交人工审批决议（POST ./api/approvals/:id/decide），严格受鉴权保护。
 * @param params 审批工单 ID、批准结论与可选备注。
 * @returns 更新后的终态审批工单记录。
 */
export async function decideApproval(params: types.DecideApprovalParams): Promise<types.ApprovalRecord> {
  const requestBody: {
    approve: boolean;    /** 是否批准执行 */
    note?: string;       /** 可选审批意见备注 */
  } = {
    approve: params.approve,
  };
  if (params.note !== undefined && params.note.trim().length > 0) {
    requestBody.note = params.note.trim();
  }

  const encodedId = encodeURIComponent(params.requestId);
  const decidePayload = await requestJson<{
    readonly ok: boolean;                       /** 请求成功标记 */
    readonly approval: types.ApprovalRecord;    /** 落定后的审批工单快照 */
  }>(`./api/approvals/${encodedId}/decide`, {
    method: 'POST',                          /** 以 POST 提交人工审批决议 */
    body: JSON.stringify(requestBody),       /** 序列化审批结论与可选备注 */
  });
  return decidePayload.approval;
}

/**
 * 读取节点级审批放行模式配置（GET ./api/approvals/settings；服务端未挂载或非管理员时温和降级为 manual）。
 * @param abortSignal 可选取消请求信号。
 * @returns 审批模式配置快照。
 */
export async function fetchApprovalSettings(abortSignal?: AbortSignal): Promise<types.ApprovalSettings> {
  try {
    const res = await requestJson<{
      readonly ok?: boolean;
      readonly mode?: string;
      readonly source?: 'db' | 'config';
      readonly configDefault?: string;
    }>('./api/approvals/settings', { signal: abortSignal }, true);
    let mode: types.ApprovalMode = 'manual';
    if (res.mode === 'ai_auto') {
      mode = 'ai_auto';
    }
    let configDefault: types.ApprovalMode = 'manual';
    if (res.configDefault === 'ai_auto') {
      configDefault = 'ai_auto';
    }
    let source: 'db' | 'config' = 'config';
    if (res.source === 'db') {
      source = 'db';
    }
    return {
      available: true,
      mode,
      source,
      configDefault,
    };
  } catch (err: unknown) {
    if (err instanceof JimuApiError && (err.statusCode === 404 || err.statusCode === 403)) {
      return {
        available: false,
        mode: 'manual',
        source: 'config',
        configDefault: 'manual',
      };
    }
    throw err;
  }
}

/**
 * 持久化更新节点级审批放行模式（PUT ./api/approvals/settings，仅限显式管理员鉴权或桌面同源交互）。
 * @param params 包含目标审批模式（manual / ai_auto）的单对象入参。
 * @returns 更新后的生效审批模式快照。
 */
export async function updateApprovalSettings(params: {
  readonly mode: types.ApprovalMode;    /** 目标审批模式 */
}): Promise<types.ApprovalSettings> {
  const res = await requestJson<{
    readonly ok?: boolean;
    readonly mode?: string;
    readonly source?: 'db' | 'config';
    readonly configDefault?: string;
  }>('./api/approvals/settings', {
    method: 'PUT',
    body: JSON.stringify({ mode: params.mode }),
  });
  let mode: types.ApprovalMode = 'manual';
  if (res.mode === 'ai_auto') {
    mode = 'ai_auto';
  }
  let configDefault: types.ApprovalMode = 'manual';
  if (res.configDefault === 'ai_auto') {
    configDefault = 'ai_auto';
  }
  let source: 'db' | 'config' = 'db';
  if (res.source === 'config') {
    source = 'config';
  }
  return {
    available: true,
    mode,
    source,
    configDefault,
  };
}

/** 单次 SSE 响应流帧解析状态。 */
interface SseParserState {
  eventId?: string;                          /** 当前帧 id 字段 */
  eventName: string;                         /** 当前帧 event 类型 */
  dataLines: string[];                       /** 当前帧累积的 data 文本行 */
  lastSeq: number;                           /** 已解析出的最大 trace seq 游标 */
  receivedDone: boolean;                     /** 是否已收到终态 done 事件 */
  donePayload?: types.SseDoneEventPayload;   /** 终态 done 载荷 */
}

/**
 * 判断未知值是否为非数组普通对象。
 * @param rawValue 待检查的值。
 * @returns 普通字典对象返回 true。
 */
function isPlainRecord(rawValue: unknown): rawValue is Record<string, unknown> {
  if (typeof rawValue !== 'object' || rawValue === null) return false;

  return !Array.isArray(rawValue);
}

/**
 * 将未知会话状态字符串规范化为前端支持的 SessionState 枚举。
 * @param rawState 原始状态值。
 * @returns 合法的 SessionState。
 */
function normalizeSessionState(rawState: unknown): types.SessionState {
  if (rawState === 'running' || rawState === 'done' || rawState === 'stopped' || rawState === 'failed') {
    return rawState;
  }
  return 'idle';
}

/**
 * 校验并提取 SSE `event: trace` 帧中的结构化事件轨迹条目。
 * @param rawValue JSON 解析后的载荷对象。
 * @returns 规整后的 TraceEventItem，格式不符返回 undefined。
 */
function parseTraceEventPayload(rawValue: unknown): types.TraceEventItem | undefined {
  if (!isPlainRecord(rawValue)) return undefined;
  if (typeof rawValue.seq !== 'number' || !Number.isFinite(rawValue.seq)) return undefined;
  if (typeof rawValue.eventName !== 'string') return undefined;

  let sessionId: string | null = null;
  if (typeof rawValue.sessionId === 'string') {
    sessionId = rawValue.sessionId;
  }
  let eventKind = 'dispatch';
  if (typeof rawValue.kind === 'string') {
    eventKind = rawValue.kind;
  }
  let eventSource = '';
  if (typeof rawValue.source === 'string') {
    eventSource = rawValue.source;
  }
  let facts: Record<string, unknown> = {};
  if (isPlainRecord(rawValue.facts)) {
    facts = rawValue.facts;
  }
  const changedKeys: string[] = [];
  if (Array.isArray(rawValue.changedKeys)) {
    for (const keyItem of rawValue.changedKeys) {
      if (typeof keyItem === 'string') {
        changedKeys.push(keyItem);
      }
    }
  }
  let blobHash: string | null = null;
  if (typeof rawValue.blobHash === 'string') {
    blobHash = rawValue.blobHash;
  }
  let createdAt = Date.now();
  if (typeof rawValue.createdAt === 'number' && Number.isFinite(rawValue.createdAt)) {
    createdAt = rawValue.createdAt;
  }

  return {
    seq: rawValue.seq,                  /** 全局单调递增事件序号 */
    sessionId,                          /** 关联会话 ID */
    eventName: rawValue.eventName,      /** 事件名称 */
    kind: eventKind,                    /** 事件分类标识 */
    source: eventSource,                /** 事件来源模块 */
    facts,                              /** 已脱敏变量字典 */
    changedKeys,                        /** 关键变化变量键列表 */
    blobHash,                           /** 关联快照内容哈希 */
    createdAt,                          /** 入库毫秒时间戳 */
  };
}

/**
 * 校验并提取 SSE `event: session` 帧中的会话状态更新载荷。
 * @param rawValue JSON 解析后的载荷对象。
 * @returns 规整后的 SseSessionEventPayload，格式不符返回 undefined。
 */
function parseSseSessionPayload(rawValue: unknown): types.SseSessionEventPayload | undefined {
  if (!isPlainRecord(rawValue) || typeof rawValue.sessionId !== 'string') return undefined;

  const normalizedState = normalizeSessionState(rawValue.state ?? rawValue.status);
  let steps = 0;
  if (typeof rawValue.steps === 'number' && Number.isFinite(rawValue.steps)) {
    steps = rawValue.steps;
  }
  let reply = '';
  if (typeof rawValue.reply === 'string') {
    reply = rawValue.reply;
  }
  let updatedAt = Date.now();
  if (typeof rawValue.updatedAt === 'number' && Number.isFinite(rawValue.updatedAt)) {
    updatedAt = rawValue.updatedAt;
  }

  let prevState: string | undefined;
  if (typeof rawValue.prevState === 'string') {
    prevState = rawValue.prevState;
  }
  let botId: string | undefined;
  if (typeof rawValue.botId === 'string') {
    botId = rawValue.botId;
  }
  let botName: string | undefined;
  if (typeof rawValue.botName === 'string') {
    botName = rawValue.botName;
  }
  let model: string | undefined;
  if (typeof rawValue.model === 'string') {
    model = rawValue.model;
  }
  let kind: string | undefined;
  if (typeof rawValue.kind === 'string') {
    kind = rawValue.kind;
  }
  let relayPending: types.RelayPendingMeta | null | undefined;
  if (rawValue.relayPending === null) {
    relayPending = null;
  }
  if (rawValue.relayPending !== undefined && rawValue.relayPending !== null) {
    const parsedPending = parseRelayPendingMeta(rawValue.relayPending);
    if (parsedPending !== undefined) {
      relayPending = parsedPending;
    }
  }

  return {
    sessionId: rawValue.sessionId,    /** 会话唯一 ID */
    state: normalizedState,           /** 当前运行状态 */
    status: normalizedState,          /** 状态兼容字段 */
    prevState,                        /** 变更前旧状态 */
    botId,                            /** 所属机器人 ID */
    botName,                          /** 所属机器人显示名 */
    steps,                            /** 累计推理步数 */
    reply,                            /** 当前回复或摘要 */
    model,                            /** 当前绑定模型 */
    kind,                             /** 会话类型 */
    relayPending,                     /** 外部 Relay AI 挂起元信息 */
    updatedAt,                        /** 更新时间戳 */
  };
}

/**
 * 校验并提取 SSE `event: done` 帧中的终态完成载荷。
 * @param rawValue JSON 解析后的载荷对象。
 * @returns 规整后的 SseDoneEventPayload，格式不符返回 undefined。
 */
function parseSseDonePayload(rawValue: unknown): types.SseDoneEventPayload | undefined {
  if (!isPlainRecord(rawValue) || typeof rawValue.sessionId !== 'string') return undefined;

  const normalizedState = normalizeSessionState(rawValue.state ?? rawValue.status);
  let steps = 0;
  if (typeof rawValue.steps === 'number' && Number.isFinite(rawValue.steps)) {
    steps = rawValue.steps;
  }
  let reply = '';
  if (typeof rawValue.reply === 'string') {
    reply = rawValue.reply;
  }
  let updatedAt = Date.now();
  if (typeof rawValue.updatedAt === 'number' && Number.isFinite(rawValue.updatedAt)) {
    updatedAt = rawValue.updatedAt;
  }

  let botId: string | undefined;
  if (typeof rawValue.botId === 'string') {
    botId = rawValue.botId;
  }
  let botName: string | undefined;
  if (typeof rawValue.botName === 'string') {
    botName = rawValue.botName;
  }
  let messageId: string | undefined;
  if (typeof rawValue.messageId === 'string') {
    messageId = rawValue.messageId;
  }
  let turnNodeId: string | undefined;
  if (typeof rawValue.turnNodeId === 'string') {
    turnNodeId = rawValue.turnNodeId;
  }
  let errorText: string | undefined;
  if (typeof rawValue.error === 'string') {
    errorText = rawValue.error;
  }
  let relayPending: types.RelayPendingMeta | null | undefined;
  if (rawValue.relayPending === null) {
    relayPending = null;
  }
  if (rawValue.relayPending !== undefined && rawValue.relayPending !== null) {
    const parsedPending = parseRelayPendingMeta(rawValue.relayPending);
    if (parsedPending !== undefined) {
      relayPending = parsedPending;
    }
  }

  return {
    ok: rawValue.ok === true,         /** 是否正常完成 */
    sessionId: rawValue.sessionId,    /** 会话唯一 ID */
    state: normalizedState,           /** 终态状态 */
    status: normalizedState,          /** 状态兼容字段 */
    botId,                            /** 机器人 ID */
    botName,                          /** 机器人显示名 */
    steps,                            /** 累计推理步数 */
    reply,                            /** 最终回复文本 */
    messageId,                        /** 持久化消息 ID */
    turnNodeId,                       /** 完结轮次节点 ID */
    relayPending,                     /** 外部 Relay AI 挂起元信息 */
    error: errorText,                 /** 失败错误摘要 */
    updatedAt,                        /** 完结时间戳 */
  };
}

/**
 * 冲刷一条完整 SSE 事件帧并分派给对应的强类型业务回调。
 * @param parserState SSE 解析器状态。
 * @param params 订阅参数与事件回调集合。
 */
function flushSseEventBuffer(
  parserState: SseParserState,
  params: types.SubscribeSessionEventsParams,
): void {
  if (parserState.dataLines.length === 0) {
    parserState.eventId = undefined;
    parserState.eventName = 'message';
    return;
  }

  const eventIdText = parserState.eventId;
  const eventName = parserState.eventName;
  const rawData = parserState.dataLines.join('\n');
  parserState.eventId = undefined;
  parserState.eventName = 'message';
  parserState.dataLines = [];

  if (eventIdText !== undefined && /^\d+$/u.test(eventIdText)) {
    const parsedEventIdSeq = Number(eventIdText);
    if (Number.isSafeInteger(parsedEventIdSeq)) {
      parserState.lastSeq = Math.max(parserState.lastSeq, parsedEventIdSeq);
    }
  }

  let parsedPayload: unknown = rawData;
  try {
    parsedPayload = JSON.parse(rawData);
  } catch {
    //G 非 JSON 数据保留原始字符串，避免单个畸形帧阻断后续流消费。
  }

  if (eventName === 'trace') {
    const traceItem = parseTraceEventPayload(parsedPayload);
    if (traceItem !== undefined) {
      parserState.lastSeq = Math.max(parserState.lastSeq, traceItem.seq);
      params.onTrace?.(traceItem);
    }
    return;
  }

  if (eventName === 'session') {
    const sessionPayload = parseSseSessionPayload(parsedPayload);
    if (sessionPayload !== undefined) {
      params.onSession?.(sessionPayload);
    }
    return;
  }

  if (eventName === 'done') {
    const donePayload = parseSseDonePayload(parsedPayload);
    if (donePayload !== undefined) {
      parserState.receivedDone = true;
      parserState.donePayload = donePayload;
      params.onDone?.(donePayload);
    }
  }
}

/**
 * 按 WHATWG SSE 规范解析单行文本（处理注释行、id、event、data 与空行帧边界）。
 * @param rawLine 原始行文本（可含尾部 `\r`）。
 * @param parserState SSE 解析器状态。
 * @param params 订阅参数与回调集合。
 */
function consumeSseLine(
  rawLine: string,
  parserState: SseParserState,
  params: types.SubscribeSessionEventsParams,
): void {
  let line = rawLine;
  if (line.endsWith('\r')) {
    line = line.slice(0, -1);
  }
  if (line.length === 0) {
    flushSseEventBuffer(parserState, params);
    return;
  }
  if (line.startsWith(':')) {
    params.onComment?.(line.slice(1).trim());
    return;
  }

  const colonIdx = line.indexOf(':');
  let fieldName = line;
  let fieldValue = '';
  if (colonIdx >= 0) {
    fieldName = line.slice(0, colonIdx);
    fieldValue = line.slice(colonIdx + 1);
    if (fieldValue.startsWith(' ')) {
      fieldValue = fieldValue.slice(1);
    }
  }

  if (fieldName === 'id') {
    parserState.eventId = fieldValue.trim();
    return;
  }
  if (fieldName === 'event') {
    const cleanEventName = fieldValue.trim();
    if (cleanEventName.length > 0) {
      parserState.eventName = cleanEventName;
    }
    return;
  }
  if (fieldName === 'data') {
    parserState.dataLines.push(fieldValue);
  }
}

/**
 * 判断可选 AbortSignal 当前是否已进入中止状态（避免 TS 跨 await 误窄化 aborted 属性）。
 * @param abortSignal 可选取消信号。
 * @returns 已中止返回 true。
 */
function isSignalAborted(abortSignal?: AbortSignal): boolean {
  return abortSignal?.aborted === true;
}

/**
 * 通过 fetch + ReadableStream（自动携带 Authorization Bearer 头）实时消费会话 SSE 事件流。
 * @param params 目标会话 ID、续传起点 afterSeq、取消信号及各事件回调。
 * @returns 本次 SSE 流消费摘要（是否收到 done、最大 seq 及终态载荷）。
 */
export async function subscribeSessionEvents(
  params: types.SubscribeSessionEventsParams,
): Promise<types.SubscribeSessionEventsResult> {
  const initialSeq = Math.max(0, Math.floor(params.afterSeq ?? 0));
  if (isSignalAborted(params.signal)) {
    return {
      receivedDone: false,
      endedCleanly: false,
      lastSeq: initialSeq,
    };
  }

  const encodedSessionId = encodeURIComponent(params.sessionId);
  let routeUrl = `./api/sessions/${encodedSessionId}/events`;
  if (initialSeq > 0) {
    const queryParams = new URLSearchParams();
    queryParams.set('afterSeq', String(initialSeq));
    routeUrl = `${routeUrl}?${queryParams.toString()}`;
  }

  const requestHeaders = buildAuthorizedHeaders({ accept: 'text/event-stream' }, false);
  const resolvedPath = resolveRelativeRoutePath(routeUrl);

  let httpResponse: Response;
  try {
    httpResponse = await fetch(resolvedPath, {
      method: 'GET',
      headers: requestHeaders,
      signal: params.signal,
    });
  } catch (fetchError: unknown) {
    if (isSignalAborted(params.signal)) {
      return {
        receivedDone: false,
        endedCleanly: false,
        lastSeq: initialSeq,
      };
    }
    throw fetchError;
  }

  if (!httpResponse.ok) {
    const apiError = await buildApiErrorFromResponse(httpResponse);
    throw apiError;
  }
  if (httpResponse.body === null) {
    throw new JimuApiError(500, 'SSE_NO_BODY', '服务端未返回可读 SSE 响应流');
  }

  const reader = httpResponse.body.getReader();
  const decoder = new TextDecoder();
  const parserState: SseParserState = {
    eventName: 'message',    /** 默认 SSE 事件名 */
    dataLines: [],           /** 帧数据缓冲 */
    lastSeq: initialSeq,     /** 最大已处理 seq */
    receivedDone: false,     /** 终态标记 */
  };

  let lineBuffer = '';
  let streamEndedCleanly = false;
  let cancelStarted = false;

  /** 单次幂等取消底层 ReadableStream 读取，防止重复 cancel 产生流状态异常。 */
  const cancelStreamOnce = (): Promise<void> => {
    if (cancelStarted || streamEndedCleanly) return Promise.resolve();

    cancelStarted = true;
    return reader.cancel('aborted').catch(() => undefined);
  };

  //M 监听 AbortSignal，在组件卸载或切换会话时第一时间 cancel 底层响应流，零泄漏断开。
  const handleAbort = (): void => {
    void cancelStreamOnce();
  };
  if (params.signal !== undefined) {
    if (isSignalAborted(params.signal)) {
      handleAbort();
    }
    params.signal.addEventListener('abort', handleAbort, { once: true });
  }

  try {
    while (!parserState.receivedDone) {
      if (isSignalAborted(params.signal)) {
        break;
      }
      const readStep = await reader.read();
      if (readStep.done) {
        streamEndedCleanly = true;
        break;
      }
      lineBuffer += decoder.decode(readStep.value, { stream: true });
      let newlineIdx = lineBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const rawLine = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        consumeSseLine(rawLine, parserState, params);
        newlineIdx = lineBuffer.indexOf('\n');
      }
    }

    if (!parserState.receivedDone && !isSignalAborted(params.signal)) {
      lineBuffer += decoder.decode();
      if (lineBuffer.length > 0) {
        for (const tailLine of lineBuffer.split('\n')) {
          consumeSseLine(tailLine, parserState, params);
        }
      }
      if (parserState.dataLines.length > 0) {
        flushSseEventBuffer(parserState, params);
      }
    }
  } catch (streamError: unknown) {
    if (!isSignalAborted(params.signal)) {
      throw streamError;
    }
  } finally {
    if (params.signal !== undefined) {
      params.signal.removeEventListener('abort', handleAbort);
    }
    await cancelStreamOnce();
    try {
      reader.releaseLock();
    } catch {
      //G 忽略已释放锁时的异常。
    }
  }

  return {
    receivedDone: parserState.receivedDone,    /** 是否收到 done 事件 */
    endedCleanly: streamEndedCleanly,          /** 响应流是否自然读完 */
    lastSeq: parserState.lastSeq,              /** 本次收到的最大 seq */
    donePayload: parserState.donePayload,      /** 终态 done 载荷 */
  };
}

/**
 * 读取桌面壳子注入的 `window.__JIMUBOTS_SHELL_VERSION__` 版本字符串。
 * @returns 清理后的壳子版本号（未注入返回空串）。
 */
export function getInjectedShellVersion(): string {
  if (typeof window === 'undefined') return '';

  const shellWindow = window as { readonly __JIMUBOTS_SHELL_VERSION__?: unknown };
  if (typeof shellWindow.__JIMUBOTS_SHELL_VERSION__ !== 'string') return '';

  return shellWindow.__JIMUBOTS_SHELL_VERSION__.trim().replace(/^v/iu, '');
}

/**
 * 规整单个标签文本：去除前后空白与前导 `#` 号。
 * @param rawTag 原始标签输入。
 * @returns 清理后的纯标签名。
 */
export function normalizeTagLabel(rawTag: string): string {
  return rawTag.trim().replace(/^#+/u, '').trim();
}

/**
 * 规整标签数组并保持顺序去重。
 * @param rawTags 原始标签数组。
 * @returns 清理去重后的标签数组。
 */
export function normalizeTagList(rawTags: readonly string[]): string[] {
  const seen = new Set<string>();
  const cleanedList: string[] = [];
  for (const rawEntry of rawTags) {
    const cleaned = normalizeTagLabel(rawEntry);
    if (cleaned.length === 0 || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    cleanedList.push(cleaned);
  }
  return cleanedList;
}

/**
 * 校验并规整未知来源（localStorage 或后端 preferences）的动态任务标签筛选器数组。
 * @param rawValue 原始数组值（非数组或 undefined 时返回 undefined 以保留本地兜底）。
 * @returns 合法 SavedTaskFilterView 数组或 undefined。
 */
export function normalizeTaskFilterViewsArray(
  rawValue: unknown,
): types.SavedTaskFilterView[] | undefined {
  if (!Array.isArray(rawValue)) return undefined;

  const validViews: types.SavedTaskFilterView[] = [];
  for (const rawItem of rawValue) {
    if (!isPlainRecord(rawItem)) {
      continue;
    }
    if (typeof rawItem.id !== 'string' || typeof rawItem.name !== 'string') {
      continue;
    }
    const viewName = rawItem.name.trim();
    if (rawItem.id.trim().length === 0 || viewName.length === 0) {
      continue;
    }
    let matchMode: types.TaskFilterMatchMode = 'and';
    if (rawItem.matchMode === 'or') {
      matchMode = 'or';
    }
    const includeRaw: string[] = [];
    if (Array.isArray(rawItem.includeTags)) {
      for (const tagItem of rawItem.includeTags) {
        if (typeof tagItem === 'string') {
          includeRaw.push(tagItem);
        }
      }
    }
    const excludeRaw: string[] = [];
    if (Array.isArray(rawItem.excludeTags)) {
      for (const tagItem of rawItem.excludeTags) {
        if (typeof tagItem === 'string') {
          excludeRaw.push(tagItem);
        }
      }
    }
    validViews.push({
      id: rawItem.id.trim(),
      name: viewName,
      includeTags: normalizeTagList(includeRaw),
      excludeTags: normalizeTagList(excludeRaw),
      matchMode,
    });
  }
  return validViews;
}

/**
 * 从 localStorage 读取用户保存的动态任务标签筛选器列表（首次初始化返回可编辑删改的预置示例）。
 * @returns 动态标签筛选器数组。
 */
export function loadSavedTaskFilterViews(): types.SavedTaskFilterView[] {
  try {
    const rawJson = window.localStorage.getItem(TASK_FILTERS_STORAGE_KEY);
    if (rawJson === null) {
      const seeded = DEFAULT_TASK_FILTER_VIEWS.map((view) => ({
        ...view,
        includeTags: [...view.includeTags],
        excludeTags: [...view.excludeTags],
      }));
      window.localStorage.setItem(TASK_FILTERS_STORAGE_KEY, JSON.stringify(seeded));
      return seeded;
    }
    if (rawJson.trim().length === 0) return [];

    const parsed: unknown = JSON.parse(rawJson);
    return normalizeTaskFilterViewsArray(parsed) ?? [];
  } catch {
    return [];
  }
}

/**
 * 将用户的动态任务标签筛选器列表持久化到 localStorage。
 * @param filterViews 动态筛选器数组。
 */
export function saveTaskFilterViews(filterViews: readonly types.SavedTaskFilterView[]): void {
  try {
    window.localStorage.setItem(TASK_FILTERS_STORAGE_KEY, JSON.stringify(filterViews));
  } catch {
    return;
  }
}

/**
 * 读取任务跟帖区的最近发布身份偏好（默认：管理员 / boss）。
 * @returns 保存的身份对象。
 */
export function loadTaskReplyIdentity(): types.TaskReplyIdentity {
  try {
    const rawJson = window.localStorage.getItem(TASK_REPLY_IDENTITY_KEY);
    if (rawJson !== null && rawJson.trim().length > 0) {
      const parsed: unknown = JSON.parse(rawJson);
      if (isPlainRecord(parsed) && typeof parsed.author === 'string' && parsed.author.trim().length > 0) {
        let role: types.TaskReplyRole = 'boss';
        if (parsed.role === 'human' || parsed.role === 'bot' || parsed.role === 'boss') {
          role = parsed.role;
        }
        return { author: parsed.author.trim(), role };
      }
    }
  } catch {
    //G 禁用 localStorage 时回退默认身份。
  }
  return { author: '管理员', role: 'boss' };
}

/**
 * 保存任务跟帖发布身份偏好到 localStorage。
 * @param identity 发布身份配置。
 */
export function saveTaskReplyIdentity(identity: types.TaskReplyIdentity): void {
  try {
    window.localStorage.setItem(TASK_REPLY_IDENTITY_KEY, JSON.stringify(identity));
  } catch {
    return;
  }
}

/**
 * 从任务 `meta.replies` 安全解析标准协同跟帖列表（按创建时间升序）。
 * @param taskMeta 任务的扩展元数据对象。
 * @returns 合法 TaskReplyEntry 数组。
 */
export function parseTaskReplies(taskMeta: Readonly<Record<string, unknown>>): types.TaskReplyEntry[] {
  const rawReplies = taskMeta.replies;
  if (!Array.isArray(rawReplies)) return [];

  const parsedReplies: types.TaskReplyEntry[] = [];
  for (let idx = 0; idx < rawReplies.length; idx += 1) {
    const entry: unknown = rawReplies[idx];
    if (!isPlainRecord(entry) || typeof entry.content !== 'string') {
      continue;
    }
    let replyId = `rep_${String(idx)}`;
    if (typeof entry.id === 'string' && entry.id.trim().length > 0) {
      replyId = entry.id.trim();
    }
    let author = '协作者';
    if (typeof entry.author === 'string' && entry.author.trim().length > 0) {
      author = entry.author.trim();
    }
    let role: types.TaskReplyRole = 'human';
    if (entry.role === 'boss' || entry.role === 'human' || entry.role === 'bot') {
      role = entry.role;
    }
    let createdAt = Date.now();
    if (typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)) {
      createdAt = entry.createdAt;
    }
    parsedReplies.push({
      id: replyId,
      author,
      role,
      content: entry.content,
      createdAt,
    });
  }
  parsedReplies.sort((left, right) => left.createdAt - right.createdAt);
  return parsedReplies;
}

/**
 * 拉取统一任务列表（GET ./api/tasks）；服务端未挂载 tasks 插件返回 404 时温和降级。
 * @param params 可选服务端筛选参数与取消信号。
 * @returns 任务列表响应包装。
 */
export async function fetchTasks(
  params: {
    readonly executor?: types.TaskExecutor;    /** 可选执行主体筛选 */
    readonly status?: types.TaskStatus;        /** 可选状态筛选 */
    readonly q?: string;                       /** 可选关键词 */
    readonly signal?: AbortSignal;             /** 可选取消信号 */
  } = {},
): Promise<types.TasksListResult> {
  const queryParams = new URLSearchParams();
  if (params.executor !== undefined) {
    queryParams.set('executor', params.executor);
  }
  if (params.status !== undefined) {
    queryParams.set('status', params.status);
  }
  if (params.q !== undefined && params.q.trim().length > 0) {
    queryParams.set('query', params.q.trim());
  }

  let routeUrl = './api/tasks';
  const queryText = queryParams.toString();
  if (queryText.length > 0) {
    routeUrl = `./api/tasks?${queryText}`;
  }

  try {
    const tasksPayload = await requestJson<{
      readonly ok: boolean;                        /** 请求成功标记 */
      readonly tasks: readonly types.TaskRecord[]; /** 任务记录数组 */
    }>(routeUrl, { signal: params.signal });
    let taskList: readonly types.TaskRecord[] = [];
    if (Array.isArray(tasksPayload.tasks)) {
      taskList = tasksPayload.tasks;
    }
    return {
      available: true,
      tasks: taskList,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { available: false, tasks: [] };
    }
    throw caughtError;
  }
}


/**
 * 创建一条新任务记录（POST ./api/tasks）。
 * @param taskInput 创建参数。
 * @returns 已落库的 TaskRecord。
 */
export async function createTask(taskInput: types.CreateTaskInput): Promise<types.TaskRecord> {
  const payload = await requestJson<{
    readonly ok: boolean;             /** 请求成功标记 */
    readonly task: types.TaskRecord;  /** 新建任务记录 */
  }>('./api/tasks', {
    method: 'POST',
    body: JSON.stringify({ ...taskInput, actor: 'human' }),
  });
  return payload.task;
}

/**
 * 局部更新任务字段、标签、状态或协同跟帖（PATCH ./api/tasks/:id）。
 * @param taskId 目标任务主键 ID。
 * @param patchInput 局部更新载荷。
 * @returns 更新后的最新 TaskRecord。
 */
export async function updateTask(
  taskId: string,
  patchInput: types.UpdateTaskInput,
): Promise<types.TaskRecord> {
  const encodedId = encodeURIComponent(taskId);
  const payload = await requestJson<{
    readonly ok: boolean;             /** 请求成功标记 */
    readonly task: types.TaskRecord;  /** 更新后的任务记录 */
  }>(`./api/tasks/${encodedId}`, {
    method: 'PATCH',
    body: JSON.stringify({ ...patchInput, actor: 'human' }),
  });
  return payload.task;
}

/**
 * 规整节点网址列表数组（去除空项与重复 URL）。
 * @param rawList 未知来源的链接数组。
 * @returns 合法去重后的 TaskNodeLink 数组。
 */
function normalizeTaskLinksArray(rawList: readonly unknown[]): types.TaskNodeLink[] {
  const seenUrls = new Set<string>();
  const normalizedLinks: types.TaskNodeLink[] = [];
  for (const rawEntry of rawList) {
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    if (typeof rawEntry.url !== 'string' || rawEntry.url.trim().length === 0) {
      continue;
    }
    const cleanUrl = rawEntry.url.trim();
    if (seenUrls.has(cleanUrl)) {
      continue;
    }
    seenUrls.add(cleanUrl);

    let cleanLabel = cleanUrl;
    if (typeof rawEntry.label === 'string' && rawEntry.label.trim().length > 0) {
      cleanLabel = rawEntry.label.trim();
    }
    let cleanKind: string | undefined;
    if (typeof rawEntry.kind === 'string' && rawEntry.kind.trim().length > 0) {
      cleanKind = rawEntry.kind.trim();
    }
    normalizedLinks.push({
      label: cleanLabel,
      url: cleanUrl,
      kind: cleanKind,
    });
  }
  return normalizedLinks;
}

/**
 * 兼容读取任务节点网址列表（优先读取一等字段 `task.links`，缺省时向下兼容读取旧 `task.meta.links`）。
 * @param taskRecord 任务记录或含 links/meta 的对象。
 * @returns 规范化去重后的节点网址数组。
 */
export function parseTaskLinks(
  taskRecord: Pick<types.TaskRecord, 'links' | 'meta'>,
): types.TaskNodeLink[] {
  if (Array.isArray(taskRecord.links) && taskRecord.links.length > 0) {
    return normalizeTaskLinksArray(taskRecord.links);
  }
  const legacyLinks = taskRecord.meta.links;
  if (Array.isArray(legacyLinks) && legacyLinks.length > 0) {
    return normalizeTaskLinksArray(legacyLinks);
  }
  return [];
}

/**
 * 原子追加一条任务协同跟帖回复（POST ./api/tasks/:id/replies），根治并发覆盖 meta 竞态。
 * @param params 目标任务 ID、发布者名称、身份角色与 Markdown 正文。
 * @returns 服务端事务落库后的完整任务记录与新写入跟帖。
 */
export async function appendTaskReply(
  params: types.AppendTaskReplyParams,
): Promise<types.AppendTaskReplyResponse> {
  const encodedId = encodeURIComponent(params.taskId);
  return requestJson<types.AppendTaskReplyResponse>(`./api/tasks/${encodedId}/replies`, {
    method: 'POST',
    body: JSON.stringify({
      author: params.author,
      role: params.role,
      content: params.content,
    }),
  });
}

/**
 * 导出服务端任务全集本地快照（GET ./api/tasks/export），供一键下载留底。
 * @param abortSignal 可选取消请求信号。
 * @returns 包含导出时间、版本号、数量与全量任务的快照对象。
 */
export function exportTasksSnapshot(abortSignal?: AbortSignal): Promise<types.TasksExportSnapshot> {
  return requestJson<types.TasksExportSnapshot>('./api/tasks/export', { signal: abortSignal });
}

/**
 * 永久删除指定任务（DELETE ./api/tasks/:id）。
 * @param taskId 目标任务 ID。
 */
export async function deleteTask(taskId: string): Promise<void> {
  const encodedId = encodeURIComponent(taskId);
  await requestJson<{ readonly ok: boolean }>(`./api/tasks/${encodedId}`, {
    method: 'DELETE',
  });
}

/**
 * 规整单个工作区摘要条目。
 * @param rawItem 未知工作区对象。
 * @returns 规整后的 WorkspaceProfile 或 undefined。
 */
function normalizeWorkspaceEntry(rawItem: unknown): types.WorkspaceProfile | undefined {
  if (typeof rawItem === 'string' && rawItem.trim().length > 0) {
    return { name: rawItem.trim(), root: '' };
  }
  if (!isPlainRecord(rawItem)) return undefined;
  if (typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0) return undefined;

  let rootPath = '';
  if (typeof rawItem.root === 'string') {
    rootPath = rawItem.root;
  }
  if (rootPath.length === 0 && typeof rawItem.path === 'string') {
    rootPath = rawItem.path;
  }
  return { name: rawItem.name.trim(), root: rootPath };
}

/**
 * 拉取授权工作区清单（GET ./api/workspaces）；老版本后端返回 404 时温和降级。
 * @param abortSignal 可选取消信号。
 * @returns 授权工作区清单结果。
 */
export async function fetchWorkspaces(abortSignal?: AbortSignal): Promise<types.WorkspacesListResult> {
  try {
    const rawPayload = await requestJson<unknown>('./api/workspaces', { signal: abortSignal });
    let rawList: unknown[] = [];
    if (Array.isArray(rawPayload)) {
      rawList = rawPayload;
    }
    if (isPlainRecord(rawPayload)) {
      if (Array.isArray(rawPayload.workspaces)) {
        rawList = rawPayload.workspaces;
      }
      if (rawList.length === 0 && Array.isArray(rawPayload.items)) {
        rawList = rawPayload.items;
      }
    }

    const workspaces: types.WorkspaceProfile[] = [];
    for (const rawEntry of rawList) {
      const normalized = normalizeWorkspaceEntry(rawEntry);
      if (normalized !== undefined) {
        workspaces.push(normalized);
      }
    }
    return { available: true, workspaces };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { available: false, workspaces: [] };
    }
    throw caughtError;
  }
}


/**
 * 拼接父路径与子条目名称为标准 `/` 分隔的相对路径。
 * @param parentPath 当前相对目录路径（根目录传空串或 `.`）。
 * @param entryName 当前条目名称。
 * @returns 规整后的相对路径。
 */
function joinRelativeWorkspacePath(parentPath: string, entryName: string): string {
  const cleanName = entryName.replace(/\/+$/u, '').replace(/^\/+/u, '');
  const cleanParent = parentPath.trim().replace(/^\/+|\/+$/u, '');
  if (cleanParent.length === 0 || cleanParent === '.') return cleanName;

  return `${cleanParent}/${cleanName}`;
}

/**
 * 规整单个工作区目录树条目。
 * @param rawEntry 后端返回的原始树节点。
 * @param currentDirPath 当前目录相对路径。
 * @returns 规整后的 WorkspaceTreeEntry 或 undefined。
 */
function normalizeTreeEntry(rawEntry: unknown, currentDirPath: string): types.WorkspaceTreeEntry | undefined {
  if (!isPlainRecord(rawEntry)) return undefined;
  if (typeof rawEntry.name !== 'string' || rawEntry.name.trim().length === 0) return undefined;

  const rawName = rawEntry.name.trim();
  const endsWithSlash = rawName.endsWith('/');
  const cleanName = rawName.replace(/\/+$/u, '');
  const isDir =
    rawEntry.isDir === true
    || rawEntry.type === 'dir'
    || rawEntry.type === 'directory'
    || rawEntry.kind === 'dir'
    || rawEntry.kind === 'directory'
    || endsWithSlash;

  let relPath = joinRelativeWorkspacePath(currentDirPath, cleanName);
  if (typeof rawEntry.path === 'string' && rawEntry.path.trim().length > 0) {
    relPath = rawEntry.path.trim().replace(/^\/+|\/+$/u, '');
  }

  let sizeBytes: number | null = null;
  if (typeof rawEntry.size === 'number' && Number.isFinite(rawEntry.size)) {
    sizeBytes = rawEntry.size;
  }

  let updatedAt: number | null = null;
  if (typeof rawEntry.mtimeMs === 'number' && Number.isFinite(rawEntry.mtimeMs)) {
    updatedAt = rawEntry.mtimeMs;
  }
  if (updatedAt === null && typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)) {
    updatedAt = rawEntry.updatedAt;
  }

  return {
    name: cleanName,
    path: relPath,
    isDir,
    size: sizeBytes,
    updatedAt,
  };
}

/**
 * 列出指定工作区目录内容（GET ./api/workspaces/:name/tree?path=...）；兼容 404 温和降级。
 * @param params 工作区名、相对子路径与取消信号。
 * @returns 目录条目列表结果。
 */
export async function fetchWorkspaceTree(params: {
  readonly workspaceName: string;    /** 授权工作区名称 */
  readonly path?: string;            /** 相对工作区子路径（根目录默认 `.`） */
  readonly signal?: AbortSignal;     /** 可选取消信号 */
}): Promise<types.WorkspaceTreeResult> {
  const cleanDir = (params.path ?? '').trim().replace(/^\/+|\/+$/u, '');
  let queryPath = '.';
  if (cleanDir.length > 0 && cleanDir !== '.') {
    queryPath = cleanDir;
  }

  const encodedWs = encodeURIComponent(params.workspaceName);
  const queryParams = new URLSearchParams();
  queryParams.set('path', queryPath);
  const routeUrl = `./api/workspaces/${encodedWs}/tree?${queryParams.toString()}`;

  try {
    const rawPayload = await requestJson<unknown>(routeUrl, { signal: params.signal });
    let rawEntries: unknown[] = [];
    if (Array.isArray(rawPayload)) {
      rawEntries = rawPayload;
    }
    if (isPlainRecord(rawPayload)) {
      if (Array.isArray(rawPayload.entries)) {
        rawEntries = rawPayload.entries;
      }
      if (rawEntries.length === 0 && Array.isArray(rawPayload.items)) {
        rawEntries = rawPayload.items;
      }
      if (rawEntries.length === 0 && Array.isArray(rawPayload.files)) {
        rawEntries = rawPayload.files;
      }
      if (rawEntries.length === 0 && Array.isArray(rawPayload.tree)) {
        rawEntries = rawPayload.tree;
      }
    }

    const entries: types.WorkspaceTreeEntry[] = [];
    for (const rawEntry of rawEntries) {
      const normalized = normalizeTreeEntry(rawEntry, cleanDir);
      if (normalized !== undefined) {
        entries.push(normalized);
      }
    }
    entries.sort((leftItem, rightItem) => {
      if (leftItem.isDir !== rightItem.isDir) {
        if (leftItem.isDir) return -1;

        return 1;
      }
      return leftItem.name.localeCompare(rightItem.name);
    });

    return {
      available: true,
      path: cleanDir,
      entries,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return {
        available: false,
        path: cleanDir,
        entries: [],
        errorHint: caughtError.message,
      };
    }
    throw caughtError;
  }
}


/**
 * 只读拉取工作区文本文件内容（GET ./api/workspaces/:name/file?path=...）；兼容 404 温和降级。
 * @param params 工作区名、文件相对路径与取消信号。
 * @returns 文件预览内容结果。
 */
export async function fetchWorkspaceFile(params: {
  readonly workspaceName: string;    /** 授权工作区名称 */
  readonly path: string;             /** 文件相对路径 */
  readonly signal?: AbortSignal;     /** 可选取消信号 */
}): Promise<types.WorkspaceFileResult> {
  const encodedWs = encodeURIComponent(params.workspaceName);
  const queryParams = new URLSearchParams();
  queryParams.set('path', params.path);
  const routeUrl = `./api/workspaces/${encodedWs}/file?${queryParams.toString()}`;

  try {
    const rawPayload = await requestJson<unknown>(routeUrl, { signal: params.signal });
    if (!isPlainRecord(rawPayload)) {
      return {
        available: true,
        path: params.path,
        content: '',
        byteLen: 0,
        truncated: false,
        isBinary: false,
      };
    }

    let contentText = '';
    if (typeof rawPayload.content === 'string') {
      contentText = rawPayload.content;
    }
    if (contentText.length === 0 && typeof rawPayload.text === 'string') {
      contentText = rawPayload.text;
    }

    let byteLen = contentText.length;
    if (typeof rawPayload.byteLen === 'number' && Number.isFinite(rawPayload.byteLen)) {
      byteLen = rawPayload.byteLen;
    }
    if (typeof rawPayload.size === 'number' && Number.isFinite(rawPayload.size)) {
      byteLen = rawPayload.size;
    }

    const isBinary = rawPayload.isBinary === true || rawPayload.binary === true;
    const truncated = rawPayload.truncated === true;
    return {
      available: true,
      path: params.path,
      content: contentText,
      byteLen,
      truncated,
      isBinary,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return {
        available: false,
        path: params.path,
        content: '',
        byteLen: 0,
        truncated: false,
        isBinary: false,
        errorHint: caughtError.message,
      };
    }
    throw caughtError;
  }
}


/**
 * 拉取当前活跃蜂群工作区读写锁快照（GET ./api/swarm/locks）；404 时温和降级。
 * @param params 可选按工作区筛选参数与取消信号。
 * @returns 活跃锁列表结果。
 */
export async function fetchSwarmLocks(
  params: {
    readonly workspace?: string;    /** 可选按工作区过滤 */
    readonly signal?: AbortSignal;  /** 可选取消信号 */
  } = {},
): Promise<types.SwarmLocksResult> {
  let routeUrl = './api/swarm/locks';
  if (params.workspace !== undefined && params.workspace.trim().length > 0) {
    const queryParams = new URLSearchParams();
    queryParams.set('workspace', params.workspace.trim());
    routeUrl = `./api/swarm/locks?${queryParams.toString()}`;
  }

  try {
    const locksPayload = await requestJson<{
      readonly ok: boolean;                                /** 请求成功标记 */
      readonly locks: readonly types.SwarmLockSnapshot[];  /** 活跃读写锁列表 */
    }>(routeUrl, { signal: params.signal });
    let locks: readonly types.SwarmLockSnapshot[] = [];
    if (Array.isArray(locksPayload.locks)) {
      locks = locksPayload.locks;
    }
    return { available: true, locks };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { available: false, locks: [] };
    }
    throw caughtError;
  }
}


/**
 * 按关键词检索关联记忆（GET ./api/memory/search?q=...）；404 时温和降级。
 * @param params 检索关键词、可选 scope、条数上限与取消信号。
 * @returns 记忆检索结果。
 */
export async function searchMemory(params: {
  readonly q: string;                /** 检索关键词 */
  readonly scope?: string;           /** 可选隔离域过滤 */
  readonly limit?: number;           /** 可选最大返回条数 */
  readonly signal?: AbortSignal;     /** 可选取消信号 */
}): Promise<types.MemorySearchResult> {
  const queryParams = new URLSearchParams();
  if (params.q.trim().length > 0) {
    queryParams.set('q', params.q.trim());
  }
  if (params.scope !== undefined && params.scope.trim().length > 0) {
    queryParams.set('scope', params.scope.trim());
  }
  if (params.limit !== undefined && Number.isInteger(params.limit) && params.limit > 0) {
    queryParams.set('limit', String(params.limit));
  }

  let routeUrl = './api/memory/search';
  const queryText = queryParams.toString();
  if (queryText.length > 0) {
    routeUrl = `./api/memory/search?${queryText}`;
  }

  try {
    const searchPayload = await requestJson<{
      readonly ok?: boolean;
      readonly engine?: string;
      readonly degraded?: boolean;
      readonly warning?: string;
      readonly total?: number;
      readonly items?: readonly types.MemorySearchHit[];
    }>(routeUrl, { signal: params.signal });
    let items: readonly types.MemorySearchHit[] = [];
    if (Array.isArray(searchPayload.items)) {
      items = searchPayload.items;
    }
    return {
      available: true,
      ok: searchPayload.ok !== false,
      engine: searchPayload.engine ?? 'fts5',
      degraded: searchPayload.degraded === true,
      warning: searchPayload.warning,
      total: searchPayload.total ?? items.length,
      items,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return {
        available: false,
        ok: false,
        engine: 'fts5',
        degraded: true,
        total: 0,
        items: [],
      };
    }
    throw caughtError;
  }
}


//=== 账号登录认证与用户账号管理客户端接口 ===

/**
 * 规范化未知账号角色字段（非法值回退为 anonymous）。
 * @param rawRole 原始角色值。
 * @returns 合法 AuthAccountRole。
 */
function normalizeAuthAccountRole(rawRole: unknown): types.AuthAccountRole {
  if (rawRole === 'boss_admin' || rawRole === 'member' || rawRole === 'guest') return rawRole;
  if (rawRole === 'worker_relay' || rawRole === 'anonymous') return rawRole;

  return 'anonymous';
}

/**
 * 规范化未知账号状态字段（仅 disabled 判为停用，其余默认 active）。
 * @param rawStatus 原始状态值。
 * @returns 合法 AuthAccountStatus。
 */
function normalizeAuthAccountStatus(rawStatus: unknown): types.AuthAccountStatus {
  if (rawStatus === 'disabled') return 'disabled';

  return 'active';
}

/**
 * 规范化后端返回的单个账号资料对象。
 * @param rawUser 原始账号对象。
 * @param fallbackRole 缺省角色回退值。
 * @returns 强类型 AuthUserProfile。
 */
function normalizeAuthUserProfile(
  rawUser: unknown,
  fallbackRole: types.AuthAccountRole = 'anonymous',
): types.AuthUserProfile {
  if (!isPlainRecord(rawUser)) {
    return {
      id: '',
      username: 'anonymous',
      displayName: '未登录访客',
      role: fallbackRole,
      status: 'active',
      allowedWorkspaces: [],
    };
  }

  let userId = '';
  if (typeof rawUser.id === 'string') {
    userId = rawUser.id.trim();
  }
  let usernameText = '';
  if (typeof rawUser.username === 'string') {
    usernameText = rawUser.username.trim();
  }
  let displayNameText = usernameText;
  if (typeof rawUser.displayName === 'string' && rawUser.displayName.trim().length > 0) {
    displayNameText = rawUser.displayName.trim();
  }
  if (displayNameText.length === 0) {
    displayNameText = '本机管理员';
  }

  const allowedWorkspaces: string[] = [];
  if (Array.isArray(rawUser.allowedWorkspaces)) {
    for (const wsEntry of rawUser.allowedWorkspaces) {
      if (typeof wsEntry === 'string' && wsEntry.trim().length > 0) {
        allowedWorkspaces.push(wsEntry.trim());
      }
    }
  }

  let createdAt: number | undefined;
  if (typeof rawUser.createdAt === 'number' && Number.isFinite(rawUser.createdAt)) {
    createdAt = rawUser.createdAt;
  }
  let updatedAt: number | undefined;
  if (typeof rawUser.updatedAt === 'number' && Number.isFinite(rawUser.updatedAt)) {
    updatedAt = rawUser.updatedAt;
  }

  return {
    id: userId,
    username: usernameText,
    displayName: displayNameText,
    role: normalizeAuthAccountRole(rawUser.role ?? fallbackRole),
    status: normalizeAuthAccountStatus(rawUser.status),
    allowedWorkspaces,
    createdAt,
    updatedAt,
  };
}

/**
 * 使用用户名与密码登录 JimuBots（POST ./api/auth/login），成功后自动持久化 Bearer 会话令牌。
 * @param params 登录用户名与密码。
 * @returns 登录成功响应（含签发令牌、过期时间与当前用户资料）。
 */
export async function loginWithPassword(
  params: types.LoginWithPasswordParams,
): Promise<types.LoginWithPasswordResponse> {
  const loginPayload = await requestJson<{
    readonly ok?: boolean;         /** 请求成功标记 */
    readonly token?: string;       /** 签发的 Bearer 令牌 */
    readonly expiresAt?: number;   /** 过期毫秒时间戳 */
    readonly user?: unknown;       /** 账号资料对象 */
  }>(
    './api/auth/login',
    {
      method: 'POST',
      body: JSON.stringify({
        username: params.username.trim(),
        password: params.password,
      }),
    },
    true,
  );
  let issuedToken = '';
  if (typeof loginPayload.token === 'string') {
    issuedToken = loginPayload.token.trim();
  }
  if (issuedToken.length > 0) {
    saveAuthToken(issuedToken);
  }
  let expiresAt = 0;
  if (typeof loginPayload.expiresAt === 'number' && Number.isFinite(loginPayload.expiresAt)) {
    expiresAt = loginPayload.expiresAt;
  }
  return {
    ok: loginPayload.ok !== false,
    token: issuedToken,
    expiresAt,
    user: normalizeAuthUserProfile(loginPayload.user, 'member'),
  };
}

/**
 * 注销当前登录会话（POST ./api/auth/logout）；无论网络与服务端返回结果如何均清空本地 Bearer 令牌。
 */
export async function logoutCurrentSession(): Promise<void> {
  try {
    await requestJson<{ readonly ok?: boolean }>(
      './api/auth/logout',
      { method: 'POST' },
      true,
    );
  } catch {
    //G 忽略离线、404 或过期令牌导致的吊销异常，确保本地令牌必定清空。
  } finally {
    saveAuthToken('');
  }
}

/** 启动阶段身份探活结果结构（区分已认证、需登录、旧版后端无此接口）。 */
export interface AuthProbeResult {
  readonly status: 'authenticated' | 'unauthenticated' | 'unsupported';    /** 启动鉴权探测结论 */
  readonly me?: types.AuthMeResponse;                                      /** 已返回的身份详情快照 */
}

/**
 * 启动期探测当前认证状态（GET ./api/auth/me）：
 * 明确区分「200 已认证」「401/200未认证需展示登录门户」与「404旧版兼容」，不触发全局弹窗。
 * @param abortSignal 可选取消请求信号。
 * @returns 启动鉴权探测结果。
 */
export async function probeAuthStatus(abortSignal?: AbortSignal): Promise<AuthProbeResult> {
  try {
    const mePayload = await requestJson<{
      readonly ok?: boolean;              /** 请求成功标记 */
      readonly authenticated?: boolean;   /** 是否已认证 */
      readonly role?: unknown;            /** 权限角色 */
      readonly isLocal?: boolean;         /** 是否源自本机回环 */
      readonly user?: unknown;            /** 当前账号资料 */
    }>('./api/auth/me', { signal: abortSignal }, true);
    const resolvedRole = normalizeAuthAccountRole(mePayload.role);
    const normalizedUser = normalizeAuthUserProfile(mePayload.user, resolvedRole);
    const normalizedMe: types.AuthMeResponse = {
      ok: mePayload.ok !== false,
      authenticated: mePayload.authenticated === true,
      role: resolvedRole,
      isLocal: mePayload.isLocal === true,
      user: normalizedUser,
    };
    if (!normalizedMe.authenticated) return { status: 'unauthenticated', me: normalizedMe };

    return { status: 'authenticated', me: normalizedMe };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 401) {
      return { status: 'unauthenticated' };
    }
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { status: 'unsupported' };
    }
    return { status: 'unsupported' };
  }
}

/**
 * 探测当前已认证身份与账号资料（GET ./api/auth/me）；404/401 时安全返回 undefined 而不触发全局弹窗。
 * @param abortSignal 可选取消请求信号。
 * @returns 当前登录态与账号资料响应，未认证或旧版服务端返回 undefined。
 */
export async function fetchCurrentUser(abortSignal?: AbortSignal): Promise<types.AuthMeResponse | undefined> {
  try {
    const mePayload = await requestJson<{
      readonly ok?: boolean;              /** 请求成功标记 */
      readonly authenticated?: boolean;   /** 是否已认证 */
      readonly role?: unknown;            /** 权限角色 */
      readonly isLocal?: boolean;         /** 是否源自本机回环 */
      readonly user?: unknown;            /** 当前账号资料 */
    }>('./api/auth/me', { signal: abortSignal }, true);
    const resolvedRole = normalizeAuthAccountRole(mePayload.role);
    const normalizedUser = normalizeAuthUserProfile(mePayload.user, resolvedRole);
    return {
      ok: mePayload.ok !== false,
      authenticated: mePayload.authenticated === true,
      role: resolvedRole,
      isLocal: mePayload.isLocal === true,
      user: normalizedUser,
    };
  } catch (caughtError: unknown) {
    if (
      caughtError instanceof JimuApiError
      && (caughtError.statusCode === 404 || caughtError.statusCode === 401)
    ) {
      return undefined;
    }
    throw caughtError;
  }
}


/**
 * 当前登录真实账号修改自身密码（POST ./api/auth/change-password）。
 * @param params 旧密码与新密码参数。
 */
export async function changeOwnPassword(params: types.ChangePasswordParams): Promise<void> {
  await requestJson<{ readonly ok?: boolean }>(
    './api/auth/change-password',
    {
      method: 'POST',
      body: JSON.stringify({
        oldPassword: params.oldPassword,
        newPassword: params.newPassword,
      }),
    },
    true,
  );
}

/**
 * 规范化后端 GET/PATCH ./api/auth/preferences 返回对象。
 * @param rawPayload 服务端 JSON 原始响应。
 * @returns 强类型 UserPreferencesResponse。
 */
function normalizeUserPreferencesResponse(rawPayload: unknown): types.UserPreferencesResponse {
  if (!isPlainRecord(rawPayload)) {
    return {
      ok: false,
      persisted: false,
      username: '',
      preferences: {},
    };
  }
  let username = '';
  if (typeof rawPayload.username === 'string') {
    username = rawPayload.username;
  }
  let preferences: Record<string, unknown> = {};
  if (isPlainRecord(rawPayload.preferences)) {
    preferences = { ...rawPayload.preferences };
  }
  return {
    ok: rawPayload.ok !== false,
    persisted: rawPayload.persisted === true,
    username,
    preferences,
  };
}

/**
 * 拉取当前登录账号的跨设备偏好配置（GET ./api/auth/preferences）；
 * 404/401、取消或网络异常时安全降级返回 undefined，不触发全局未授权弹窗。
 * @param abortSignal 可选取消请求信号。
 * @returns 服务端偏好响应或 undefined。
 */
export async function fetchUserPreferences(
  abortSignal?: AbortSignal,
): Promise<types.UserPreferencesResponse | undefined> {
  try {
    const rawPayload = await requestJson<unknown>(
      './api/auth/preferences',
      { signal: abortSignal },
      true,
    );
    return normalizeUserPreferencesResponse(rawPayload);
  } catch {
    return undefined;
  }
}

/**
 * 增量合并写回当前登录账号的跨设备偏好配置（PATCH ./api/auth/preferences）；
 * 后台静默同步不打断前台交互，发生任何错误均安全降级返回 undefined 而不抛出未捕获异常。
 * @param patch 需要增量更新的偏好键值对象（不会覆盖未传入的键）。
 * @returns 服务端合并后的最新偏好响应或 undefined。
 */
export async function patchUserPreferences(
  patch: Readonly<Record<string, unknown>>,
): Promise<types.UserPreferencesResponse | undefined> {
  try {
    const rawPayload = await requestJson<unknown>(
      './api/auth/preferences',
      {
        method: 'PATCH',
        body: JSON.stringify({ preferences: patch }),
      },
      true,
    );
    return normalizeUserPreferencesResponse(rawPayload);
  } catch {
    return undefined;
  }
}

/**
 * 管理员拉取全部账号列表（GET ./api/users，仅站点管理员可访问）。
 * @param abortSignal 可选取消请求信号。
 * @returns 账号资料数组。
 */
export async function fetchUsersList(abortSignal?: AbortSignal): Promise<types.AuthUserProfile[]> {
  const usersPayload = await requestJson<{
    readonly ok?: boolean;             /** 请求成功标记 */
    readonly users?: readonly unknown[];  /** 原始账号资料数组 */
  }>('./api/users', { signal: abortSignal });
  const parsedUsers: types.AuthUserProfile[] = [];
  if (Array.isArray(usersPayload.users)) {
    for (const rawUser of usersPayload.users) {
      parsedUsers.push(normalizeAuthUserProfile(rawUser, 'member'));
    }
  }
  return parsedUsers;
}

/**
 * 管理员创建新账号（POST ./api/users，仅站点管理员可访问）。
 * @param params 新建账号用户名、密码、显示名与角色。
 * @returns 服务端创建的账号资料。
 */
export async function createManagedUser(
  params: types.CreateManagedUserParams,
): Promise<types.AuthUserProfile> {
  const createPayload = await requestJson<{
    readonly ok?: boolean;      /** 请求成功标记 */
    readonly user?: unknown;    /** 创建完成的账号资料 */
  }>('./api/users', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  return normalizeAuthUserProfile(createPayload.user, params.role ?? 'member');
}

/**
 * 管理员更新指定账号信息、角色、启停状态或重置密码（PATCH ./api/users/:id）。
 * @param userId 目标用户主键 ID。
 * @param params 局部更新字段对象。
 * @returns 更新后的账号资料。
 */
export async function updateManagedUser(
  userId: string,
  params: types.UpdateManagedUserParams,
): Promise<types.AuthUserProfile> {
  const encodedUserId = encodeURIComponent(userId);
  const updatePayload = await requestJson<{
    readonly ok?: boolean;      /** 请求成功标记 */
    readonly user?: unknown;    /** 更新后的账号资料 */
  }>(`./api/users/${encodedUserId}`, {
    method: 'PATCH',
    body: JSON.stringify(params),
  });
  return normalizeAuthUserProfile(updatePayload.user, params.role ?? 'member');
}

/**
 * 管理员永久删除指定账号（DELETE ./api/users/:id）。
 * @param userId 目标用户主键 ID。
 */
export async function deleteManagedUser(userId: string): Promise<void> {
  const encodedUserId = encodeURIComponent(userId);
  await requestJson<{ readonly ok?: boolean }>(`./api/users/${encodedUserId}`, {
    method: 'DELETE',
  });
}

//=== 任务枚举下拉标签（#属性.值）、统一搜索解析与三栏宽度持久化 ===

/** 任务底层 status 字段到默认 `#状态.值` 的反向映射表（遵循 JM003 禁 switch）。 */
const TASK_STATUS_TO_ENUM_VALUE: Readonly<Record<types.TaskStatus, string>> = {
  inbox: '待办',       /** 收集箱回退显示待办 */
  todo: '待办',        /** 待办 */
  doing: '进行中',     /** 进行中 */
  blocked: '阻塞',     /** 阻塞 */
  done: '已完成',      /** 已完成 */
  cancelled: '已完成', /** 取消视为结束态 */
};

/** `#状态.值` 到任务底层 status 字段的正向同步映射表。 */
const ENUM_VALUE_TO_TASK_STATUS: Readonly<Record<string, types.TaskStatus>> = {
  待办: 'todo',         /** 同步待办 */
  进行中: 'doing',      /** 同步进行中 */
  阻塞: 'blocked',      /** 同步阻塞 */
  已完成: 'done',       /** 同步已完成 */
};

/** `#优先级.值` 到任务底层 priority 数字的正向同步映射表。 */
const ENUM_VALUE_TO_PRIORITY: Readonly<Record<string, number>> = {
  P0: 0,    /** 最高紧急 */
  P1: 1,    /** 高优 */
  P2: 2,    /** 常规 */
  P3: 3,    /** 低优 */
};

/** 任务底层 priority 数字到 `#优先级.值` 的反向映射表。 */
const PRIORITY_TO_ENUM_VALUE: Readonly<Record<number, string>> = {
  0: 'P0',    /** 0 -> P0 */
  1: 'P1',    /** 1 -> P1 */
  2: 'P2',    /** 2 -> P2 */
  3: 'P3',    /** 3 -> P3 */
};

/** `#中控.值` 到 targetAgent 标识的正向映射表。 */
const ENUM_VALUE_TO_TARGET_AGENT: Readonly<Record<string, string>> = {
  主控: 'coordinator',       /** 主控调度节点 */
  协作节点: 'worker',        /** 外部协作节点 */
};

/** targetAgent 标识到 `#中控.值` 的反向映射表。 */
const TARGET_AGENT_TO_ENUM_VALUE: Readonly<Record<string, string>> = {
  coordinator: '主控',       /** coordinator -> 主控 */
  worker: '协作节点',        /** worker -> 协作节点 */
};

/**
 * 将数字夹紧至闭区间 `[minValue, maxValue]` 内并取整。
 * @param rawValue 原始数值。
 * @param minValue 最小值。
 * @param maxValue 最大值。
 * @returns 合法整数宽度。
 */
/**
 * 整数区间钳制辅助函数（上限低于下限时自动以下限为准，防止极窄视口越界）。
 * @param rawValue 原始数值。
 * @param minValue 下限。
 * @param maxValue 上限。
 * @returns 钳制后的整数。
 */
export function clampInteger(rawValue: number, minValue: number, maxValue: number): number {
  const safeMax = Math.max(minValue, maxValue);
  return Math.min(safeMax, Math.max(minValue, Math.round(rawValue)));
}

/**
 * 克隆一份预置默认枚举标签组（防止外部直接修改只读模板）。
 * @returns 默认 4 组枚举标签数组。
 */
export function cloneDefaultEnumTagGroups(): types.EnumTagGroupDef[] {
  return DEFAULT_ENUM_TAG_GROUPS.map((group) => ({
    id: group.id,
    name: group.name,
    options: [...group.options],
    color: group.color,
  }));
}

/**
 * 校验并规整未知来源（localStorage 或后端 preferences）的自定义枚举下拉标签组数组。
 * @param rawValue 原始数组值（非数组、空数组或全部无效时返回 undefined 以保留本地默认）。
 * @returns 合法 EnumTagGroupDef 数组或 undefined。
 */
export function normalizeEnumTagGroupsArray(rawValue: unknown): types.EnumTagGroupDef[] | undefined {
  if (!Array.isArray(rawValue)) return undefined;

  const validGroups: types.EnumTagGroupDef[] = [];
  const seenNames = new Set<string>();
  for (const rawEntry of rawValue) {
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    if (typeof rawEntry.name !== 'string') {
      continue;
    }
    const cleanName = normalizeTagLabel(rawEntry.name).replace(/\./gu, '');
    if (cleanName.length === 0 || seenNames.has(cleanName.toLowerCase())) {
      continue;
    }
    seenNames.add(cleanName.toLowerCase());

    const rawOptions: string[] = [];
    if (Array.isArray(rawEntry.options)) {
      for (const optEntry of rawEntry.options) {
        if (typeof optEntry === 'string') {
          const cleanOpt = normalizeTagLabel(optEntry);
          if (cleanOpt.length > 0 && !rawOptions.includes(cleanOpt)) {
            rawOptions.push(cleanOpt);
          }
        }
      }
    }

    let groupId = `enum_${String(validGroups.length + 1)}`;
    if (typeof rawEntry.id === 'string' && rawEntry.id.trim().length > 0) {
      groupId = rawEntry.id.trim();
    }
    let colorValue: string | undefined;
    if (typeof rawEntry.color === 'string' && rawEntry.color.trim().length > 0) {
      colorValue = rawEntry.color.trim();
    }

    validGroups.push({
      id: groupId,
      name: cleanName,
      options: rawOptions,
      color: colorValue,
    });
  }
  if (validGroups.length === 0) return undefined;

  return validGroups;
}

/**
 * 从 localStorage 读取用户维护的枚举下拉标签组列表（首次自动初始化为预置 4 组）。
 * @returns 合法的枚举标签组数组。
 */
export function loadEnumTagGroups(): types.EnumTagGroupDef[] {
  try {
    const rawJson = window.localStorage.getItem(ENUM_TAG_GROUPS_STORAGE_KEY);
    if (rawJson === null) {
      const seeded = cloneDefaultEnumTagGroups();
      window.localStorage.setItem(ENUM_TAG_GROUPS_STORAGE_KEY, JSON.stringify(seeded));
      return seeded;
    }
    if (rawJson.trim().length === 0) return cloneDefaultEnumTagGroups();

    const parsed: unknown = JSON.parse(rawJson);
    return normalizeEnumTagGroupsArray(parsed) ?? cloneDefaultEnumTagGroups();
  } catch {
    return cloneDefaultEnumTagGroups();
  }
}

/**
 * 将用户维护的枚举下拉标签组持久化至 localStorage。
 * @param groups 枚举标签组数组。
 */
export function saveEnumTagGroups(groups: readonly types.EnumTagGroupDef[]): void {
  try {
    window.localStorage.setItem(ENUM_TAG_GROUPS_STORAGE_KEY, JSON.stringify(groups));
  } catch {
    return;
  }
}

/**
 * 读取桌面端任务三栏拖拽宽度偏好（越界或缺失回退默认值）。
 * @returns 归一化后的左栏与中栏宽度。
 */
export function loadTasksPaneWidths(): types.TasksPaneWidths {
  const defaults: types.TasksPaneWidths = {
    leftWidth: TASKS_LEFT_WIDTH_BOUNDS.defaultWidth,
    middleWidth: TASKS_MIDDLE_WIDTH_BOUNDS.defaultWidth,
  };
  try {
    const rawJson = window.localStorage.getItem(TASKS_PANE_WIDTHS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return defaults;

    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed)) return defaults;

    let leftWidth = defaults.leftWidth;
    if (typeof parsed.leftWidth === 'number' && Number.isFinite(parsed.leftWidth)) {
      leftWidth = clampInteger(
        parsed.leftWidth,
        TASKS_LEFT_WIDTH_BOUNDS.minWidth,
        TASKS_LEFT_WIDTH_BOUNDS.maxWidth,
      );
    }
    let middleWidth = defaults.middleWidth;
    if (typeof parsed.middleWidth === 'number' && Number.isFinite(parsed.middleWidth)) {
      middleWidth = clampInteger(
        parsed.middleWidth,
        TASKS_MIDDLE_WIDTH_BOUNDS.minWidth,
        TASKS_MIDDLE_WIDTH_BOUNDS.maxWidth,
      );
    }
    return { leftWidth, middleWidth };
  } catch {
    return defaults;
  }
}

/**
 * 持久化桌面端任务三栏拖拽宽度至 localStorage。
 * @param widths 最新左右栏宽度配置。
 */
export function saveTasksPaneWidths(widths: types.TasksPaneWidths): void {
  try {
    const clamped: types.TasksPaneWidths = {
      leftWidth: clampInteger(
        widths.leftWidth,
        TASKS_LEFT_WIDTH_BOUNDS.minWidth,
        TASKS_LEFT_WIDTH_BOUNDS.maxWidth,
      ),
      middleWidth: clampInteger(
        widths.middleWidth,
        TASKS_MIDDLE_WIDTH_BOUNDS.minWidth,
        TASKS_MIDDLE_WIDTH_BOUNDS.maxWidth,
      ),
    };
    window.localStorage.setItem(TASKS_PANE_WIDTHS_STORAGE_KEY, JSON.stringify(clamped));
  } catch {
    return;
  }
}

/**
 * 读取桌面端 Bots 四栏拖拽宽度与右栏停靠模式偏好（缺失、损坏或越界自动钳制回退）。
 * @returns 归一化后的四栏偏好配置。
 */
export function loadShellColumnPrefs(): types.ShellColumnPrefs {
  const defaults: types.ShellColumnPrefs = {
    leftWidth: SHELL_LEFT_WIDTH_BOUNDS.defaultWidth,
    rightWidth: SHELL_RIGHT_WIDTH_BOUNDS.defaultWidth,
    rightMode: 'dock',
  };
  try {
    const rawJson = window.localStorage.getItem(SHELL_COLUMNS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return defaults;

    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed)) return defaults;

    let leftWidth = defaults.leftWidth;
    if (typeof parsed.leftWidth === 'number' && Number.isFinite(parsed.leftWidth)) {
      leftWidth = clampInteger(
        parsed.leftWidth,
        SHELL_LEFT_WIDTH_BOUNDS.minWidth,
        SHELL_LEFT_WIDTH_BOUNDS.maxWidth,
      );
    }
    let rightWidth = defaults.rightWidth;
    if (typeof parsed.rightWidth === 'number' && Number.isFinite(parsed.rightWidth)) {
      rightWidth = clampInteger(
        parsed.rightWidth,
        SHELL_RIGHT_WIDTH_BOUNDS.minWidth,
        SHELL_RIGHT_WIDTH_BOUNDS.maxWidth,
      );
    }
    let rightMode: types.ShellColumnMode = 'dock';
    if (parsed.rightMode === 'overlay') {
      rightMode = 'overlay';
    }
    return { leftWidth, rightWidth, rightMode };
  } catch {
    return defaults;
  }
}

/**
 * 将桌面端 Bots 四栏拖拽宽度与停靠模式偏好写入 localStorage（强制钳制越界值）。
 * @param prefs 最新四栏配置。
 */
export function saveShellColumnPrefs(prefs: types.ShellColumnPrefs): void {
  try {
    let normalizedMode: types.ShellColumnMode = 'dock';
    if (prefs.rightMode === 'overlay') {
      normalizedMode = 'overlay';
    }
    const clamped: types.ShellColumnPrefs = {
      leftWidth: clampInteger(
        prefs.leftWidth,
        SHELL_LEFT_WIDTH_BOUNDS.minWidth,
        SHELL_LEFT_WIDTH_BOUNDS.maxWidth,
      ),
      rightWidth: clampInteger(
        prefs.rightWidth,
        SHELL_RIGHT_WIDTH_BOUNDS.minWidth,
        SHELL_RIGHT_WIDTH_BOUNDS.maxWidth,
      ),
      rightMode: normalizedMode,
    };
    window.localStorage.setItem(SHELL_COLUMNS_STORAGE_KEY, JSON.stringify(clamped));
  } catch {
    return;
  }
}

/** 右栏作为浮动覆盖层时的最大允许宽度上限（px）。 */
const OVERLAY_RIGHT_MAX_PX = 720;

/** 覆盖模式至少为中间聊天区保留的可点击露出宽度（px）。 */
const OVERLAY_CENTER_PEEK_PX = 120;

/** 窄桌面断点阈值（低于 1080px 右栏退回 Drawer，低于 1280px 右栏优先覆盖防挤碎中间区）。 */
const NARROW_DRAWER_VIEWPORT_PX = 1080;
const OVERLAY_DEFAULT_VIEWPORT_PX = 1280;

/** 四栏响应式布局计算入参（#783 单对象入参）。 */
export interface ComputeWorkspaceLayoutInput {
  readonly workspaceWidth: number;                 /** `.jb-workspace` 容器像素宽度 */
  readonly leftWidth: number;                      /** 期望左栏宽度 */
  readonly rightWidth: number;                     /** 期望右栏宽度 */
  readonly rightPanelOpen: boolean;                /** 右侧面板是否展开 */
  readonly manualRightMode: types.ShellColumnMode; /** 用户显式选择的右栏模式 */
  readonly isCompactViewport: boolean;             /** 是否手机端窄屏（<768px） */
}

/** 四栏响应式布局计算结果。 */
export interface WorkspaceColumnMetrics {
  readonly leftWidth: number;                   /** 生效左栏宽度 */
  readonly leftMinWidth: number;                /** 当前视口左栏最小宽度 */
  readonly leftMaxWidth: number;                /** 当前视口左栏最大宽度 */
  readonly rightWidth: number;                  /** 生效右栏宽度 */
  readonly rightMinWidth: number;               /** 当前视口右栏最小宽度 */
  readonly rightMaxWidth: number;               /** 当前视口右栏最大宽度 */
  readonly rightMode: types.ShellColumnMode;    /** 当前生效右栏模式（dock / overlay） */
  readonly autoOverlay: boolean;                /** 是否因空间不足自动进入覆盖态 */
  readonly showLeftHandle: boolean;             /** 是否渲染左手柄 */
  readonly showRightHandle: boolean;            /** 是否渲染右手柄 */
}

/**
 * 纯函数计算当前视口与偏好下的四栏实时宽度、上限及挤压/覆盖模式（支持单测 `T-L-02` 验证）。
 * @param input 当前工作区容器宽度、左右偏好宽度及面板开关状态。
 * @returns 归一化后的四栏尺寸与模式信息。
 */
export function computeWorkspaceLayoutMetrics(input: ComputeWorkspaceLayoutInput): WorkspaceColumnMetrics {
  const leftMinWidth = SHELL_LEFT_WIDTH_BOUNDS.minWidth;
  const rightMinWidth = SHELL_RIGHT_WIDTH_BOUNDS.minWidth;

  if (input.isCompactViewport || input.workspaceWidth <= 0) {
    return {
      leftWidth: clampInteger(input.leftWidth, leftMinWidth, SHELL_LEFT_WIDTH_BOUNDS.maxWidth),
      leftMinWidth,
      leftMaxWidth: SHELL_LEFT_WIDTH_BOUNDS.maxWidth,
      rightWidth: clampInteger(input.rightWidth, rightMinWidth, SHELL_RIGHT_WIDTH_BOUNDS.maxWidth),
      rightMinWidth,
      rightMaxWidth: SHELL_RIGHT_WIDTH_BOUNDS.maxWidth,
      rightMode: 'dock',
      autoOverlay: false,
      showLeftHandle: false,
      showRightHandle: false,
    };
  }

  const approxViewportWidth = input.workspaceWidth + SHELL_RAIL_WIDTH_PX;
  const isRightDrawerViewport = approxViewportWidth < NARROW_DRAWER_VIEWPORT_PX;

  let leftMaxWidth: number = SHELL_LEFT_WIDTH_BOUNDS.maxWidth;
  if (isRightDrawerViewport) {
    leftMaxWidth = Math.min(360, Math.max(leftMinWidth, input.workspaceWidth - 340));
  }
  const effectiveLeft = clampInteger(input.leftWidth, leftMinWidth, leftMaxWidth);

  if (!input.rightPanelOpen || isRightDrawerViewport) {
    return {
      leftWidth: effectiveLeft,
      leftMinWidth,
      leftMaxWidth,
      rightWidth: clampInteger(input.rightWidth, rightMinWidth, SHELL_RIGHT_WIDTH_BOUNDS.maxWidth),
      rightMinWidth,
      rightMaxWidth: SHELL_RIGHT_WIDTH_BOUNDS.maxWidth,
      rightMode: 'dock',
      autoOverlay: false,
      showLeftHandle: true,
      showRightHandle: false,
    };
  }

  const availableDockRight = input.workspaceWidth - effectiveLeft - SHELL_CENTER_MIN_WIDTH_PX;
  const maxOverlayRight = Math.max(
    rightMinWidth,
    Math.min(OVERLAY_RIGHT_MAX_PX, input.workspaceWidth - effectiveLeft - OVERLAY_CENTER_PEEK_PX),
  );
  const clampedRightWanted = clampInteger(input.rightWidth, rightMinWidth, maxOverlayRight);

  if (input.manualRightMode === 'overlay') {
    return {
      leftWidth: effectiveLeft,
      leftMinWidth,
      leftMaxWidth,
      rightWidth: clampedRightWanted,
      rightMinWidth,
      rightMaxWidth: maxOverlayRight,
      rightMode: 'overlay',
      autoOverlay: false,
      showLeftHandle: true,
      showRightHandle: true,
    };
  }

  const preferAutoOverlay =
    approxViewportWidth < OVERLAY_DEFAULT_VIEWPORT_PX
    || availableDockRight < rightMinWidth
    || clampedRightWanted > availableDockRight;

  if (preferAutoOverlay) {
    return {
      leftWidth: effectiveLeft,
      leftMinWidth,
      leftMaxWidth,
      rightWidth: clampedRightWanted,
      rightMinWidth,
      rightMaxWidth: maxOverlayRight,
      rightMode: 'overlay',
      autoOverlay: true,
      showLeftHandle: true,
      showRightHandle: true,
    };
  }

  const dockCap = Math.min(SHELL_RIGHT_WIDTH_BOUNDS.maxWidth, availableDockRight);
  const effectiveRight = clampInteger(clampedRightWanted, rightMinWidth, dockCap);
  return {
    leftWidth: effectiveLeft,
    leftMinWidth,
    leftMaxWidth,
    rightWidth: effectiveRight,
    rightMinWidth,
    rightMaxWidth: maxOverlayRight,
    rightMode: 'dock',
    autoOverlay: false,
    showLeftHandle: true,
    showRightHandle: true,
  };
}

/**
 * 读取任务在指定枚举属性组下的当前值（优先匹配 `task.tags` 中的 `属性名.值`，缺省时智能回退底层字段）。
 * @param task 任务记录或其核心字段子集。
 * @param groupName 属性组名称（如 `状态` / `优先级` / `类型` / `中控` 或自定义组名）。
 * @returns 当前属性值或 undefined。
 */
export function getEnumTagValue(
  task: Pick<types.TaskRecord, 'tags' | 'status' | 'priority' | 'executor' | 'humanOnly' | 'targetAgent'>,
  groupName: string,
): string | undefined {
  const cleanGroup = normalizeTagLabel(groupName);
  if (cleanGroup.length === 0) return undefined;

  const prefixLower = `${cleanGroup.toLowerCase()}.`;
  for (const rawTag of task.tags) {
    const cleanTag = normalizeTagLabel(rawTag);
    if (cleanTag.toLowerCase().startsWith(prefixLower)) {
      const valuePart = cleanTag.slice(cleanGroup.length + 1).trim();
      if (valuePart.length > 0) return valuePart;
    }
  }

  //M 向下兼容尚未打点号标签的旧任务：从底层核心字段智能推断初始值。
  if (cleanGroup === '状态') return TASK_STATUS_TO_ENUM_VALUE[task.status];
  if (cleanGroup === '优先级') return PRIORITY_TO_ENUM_VALUE[task.priority];

  if (cleanGroup === '类型') {
    if (task.humanOnly || task.executor === 'human') return '仅人工';
    if (task.executor === 'bot') return 'AI任务';
  }
  if (cleanGroup === '中控') {
    const rawAgent = (task.targetAgent ?? '').trim();
    const agentKey = rawAgent.toLowerCase();
    if (agentKey.length > 0) return TARGET_AGENT_TO_ENUM_VALUE[agentKey] ?? rawAgent;
  }
  return undefined;
}

/**
 * 纯函数替换标签数组中指定属性组前缀（`属性名.*`）的枚举值，同时完整保留其余无关标签。
 * @param tags 原始标签数组。
 * @param groupName 属性组名称（如 `状态`）。
 * @param nextValue 新属性值（传 undefined 或空串表示清除该属性组标签）。
 * @returns 更新去重后的标签数组。
 */
export function replaceEnumTagInList(
  tags: readonly string[],
  groupName: string,
  nextValue: string | undefined,
): string[] {
  const cleanGroup = normalizeTagLabel(groupName);
  if (cleanGroup.length === 0) return normalizeTagList(tags);

  const prefixLower = `${cleanGroup.toLowerCase()}.`;
  const keptTags = tags.filter((rawTag) => {
    const cleanTag = normalizeTagLabel(rawTag);
    return !cleanTag.toLowerCase().startsWith(prefixLower);
  });

  const cleanVal = normalizeTagLabel(nextValue ?? '');
  if (cleanVal.length === 0) return normalizeTagList(keptTags);

  return normalizeTagList([...keptTags, `${cleanGroup}.${cleanVal}`]);
}

/** 任务枚举标签推断与更新所需的最小核心字段子集。 */
export type TaskEnumTagSource = Pick<
  types.TaskRecord,
  'tags' | 'status' | 'priority' | 'executor' | 'humanOnly' | 'targetAgent'
>;

/** 构造枚举标签增量更新入参。 */
export interface BuildEnumTagPatchParams {
  readonly task: TaskEnumTagSource;         /** 目标任务核心字段快照 */
  readonly groupName: string;               /** 枚举属性组名称（如 状态 / 优先级） */
  readonly nextValue: string | undefined;   /** 新选中的属性值（undefined 表示清除） */
}

/**
 * 构造枚举属性下拉变更请求体：替换 `属性名.*` 标签并智能双向同步 `status`/`priority`/`executor`/`targetAgent`。
 * @param params 目标任务、属性组名与新选中的值（undefined 表示清除）。
 * @returns 可直接提交给 `PATCH ./api/tasks/:id` 的增量更新对象。
 */
export function buildEnumTagPatch(params: BuildEnumTagPatchParams): types.UpdateTaskInput {
  const cleanGroup = normalizeTagLabel(params.groupName);
  const cleanVal = normalizeTagLabel(params.nextValue ?? '');
  const nextTags = replaceEnumTagInList(params.task.tags, cleanGroup, cleanVal);
  let nextStatus: types.TaskStatus | undefined;
  let nextPriority: number | undefined;
  let nextExecutor: types.TaskExecutor | undefined;
  let nextHumanOnly: boolean | undefined;
  let nextPatrol: types.TaskPatrolMode | undefined;
  let nextTargetAgent: string | undefined;

  if (cleanGroup === '状态') {
    const mappedStatus = ENUM_VALUE_TO_TASK_STATUS[cleanVal];
    if (mappedStatus !== undefined) {
      nextStatus = mappedStatus;
    }
    if (cleanVal === '待拍板' && params.task.status === 'done') {
      nextStatus = 'todo';
    }
  }
  if (cleanGroup === '优先级') {
    const mappedPrio = ENUM_VALUE_TO_PRIORITY[cleanVal.toUpperCase()];
    if (mappedPrio !== undefined) {
      nextPriority = mappedPrio;
    }
  }
  if (cleanGroup === '类型') {
    if (cleanVal === '仅人工') {
      nextExecutor = 'human';
      nextHumanOnly = true;
      nextPatrol = 'none';
    }
    if (cleanVal === 'AI任务') {
      nextExecutor = 'bot';
      nextHumanOnly = false;
    }
  }
  if (cleanGroup === '中控') {
    if (cleanVal.length === 0) {
      nextTargetAgent = '';
    }
    if (cleanVal.length > 0) {
      nextTargetAgent = ENUM_VALUE_TO_TARGET_AGENT[cleanVal] ?? cleanVal;
    }
  }

  return {
    tags: nextTags,
    status: nextStatus,
    priority: nextPriority,
    executor: nextExecutor,
    humanOnly: nextHumanOnly,
    patrol: nextPatrol,
    targetAgent: nextTargetAgent,
  };
}

/**
 * 解析单行快速新建任务输入（例如 `修登录样式 #优先级.P1 #前端`）：
 * 自动剥离 `#标签` 进入 `tags` 并同步已知枚举属性字段，剩余文本作为纯净标题。
 * @param rawInput 用户在单行快速新建框中输入的原始文本。
 * @param extraTags 可选自动附带的上下文标签。
 * @returns 可直接提交给 `POST ./api/tasks` 的创建入参。
 */
export function buildQuickAddTaskPayload(
  rawInput: string,
  extraTags: readonly string[] = [],
): types.CreateTaskInput {
  const parts = rawInput.trim().split(/\s+/u).filter((token) => token.length > 0);
  const titleWords: string[] = [];
  const extractedTags: string[] = [...extraTags];
  for (const token of parts) {
    if (token.startsWith('#') && token.length > 1) {
      const cleanTag = normalizeTagLabel(token);
      if (cleanTag.length > 0) {
        extractedTags.push(cleanTag);
        continue;
      }
    }
    titleWords.push(token);
  }

  let cleanTitle = titleWords.join(' ').trim();
  if (cleanTitle.length === 0) {
    cleanTitle = rawInput.trim();
  }
  const normalizedTags = normalizeTagList(extractedTags);

  let resolvedStatus: types.TaskStatus = 'todo';
  let resolvedPriority = 1;
  let resolvedExecutor: types.TaskExecutor = 'human';
  let resolvedHumanOnly = false;
  let resolvedTargetAgent = '';
  for (const tagItem of normalizedTags) {
    if (tagItem.startsWith('状态.')) {
      const mappedStatus = ENUM_VALUE_TO_TASK_STATUS[tagItem.slice(3)];
      if (mappedStatus !== undefined) {
        resolvedStatus = mappedStatus;
      }
    }
    if (tagItem.startsWith('优先级.')) {
      const mappedPrio = ENUM_VALUE_TO_PRIORITY[tagItem.slice(4).toUpperCase()];
      if (mappedPrio !== undefined) {
        resolvedPriority = mappedPrio;
      }
    }
    if (tagItem === '类型.仅人工') {
      resolvedExecutor = 'human';
      resolvedHumanOnly = true;
    }
    if (tagItem === '类型.AI任务') {
      resolvedExecutor = 'bot';
      resolvedHumanOnly = false;
    }
    if (tagItem.startsWith('中控.')) {
      const rawAgentVal = tagItem.slice(3).trim();
      if (rawAgentVal.length > 0) {
        resolvedTargetAgent = ENUM_VALUE_TO_TARGET_AGENT[rawAgentVal] ?? rawAgentVal;
      }
    }
  }

  return {
    title: cleanTitle,
    status: resolvedStatus,
    priority: resolvedPriority,
    executor: resolvedExecutor,
    humanOnly: resolvedHumanOnly,
    targetAgent: resolvedTargetAgent,
    tags: normalizedTags,
  };
}

/**
 * 解析顶部统一搜索栏的输入文本与已选标签胶囊，产出结构化的严格 AND 检索条件。
 * @param rawQuery 搜索输入框中的自由文本（可混合 `#标签` 与多个空格分隔关键词）。
 * @param selectedTags 搜索框中已固化的 `#标签` 胶囊列表。
 * @returns 归一化后的 `{ tags, keywords }` 结构。
 */
export function parseTaskSearchInput(
  rawQuery: string,
  selectedTags: readonly string[] = [],
): types.ParsedTaskSearchQuery {
  const collectedTags: string[] = [...selectedTags];
  const collectedKeywords: string[] = [];
  const rawTokens = rawQuery.trim().split(/\s+/u).filter((tok) => tok.length > 0);
  for (const tok of rawTokens) {
    if (tok.startsWith('#') && tok.length > 1) {
      const cleanTag = normalizeTagLabel(tok);
      if (cleanTag.length > 0) {
        collectedTags.push(cleanTag);
        continue;
      }
    }
    collectedKeywords.push(tok.toLowerCase());
  }

  return {
    tags: normalizeTagList(collectedTags),
    keywords: collectedKeywords,
  };
}

/**
 * 收集任务的有效标签小写集合（含显式 `task.tags` 与旧字段映射的虚拟枚举标签，确保统一检索零遗漏）。
 * @param taskRecord 待检索任务记录。
 * @returns 小写归一化标签集合。
 */
function buildEffectiveTaskTagSet(taskRecord: types.TaskRecord): Set<string> {
  const tagSet = new Set<string>();
  for (const rawTag of taskRecord.tags) {
    const cleanTag = normalizeTagLabel(rawTag).toLowerCase();
    if (cleanTag.length > 0) {
      tagSet.add(cleanTag);
    }
  }
  const virtualGroups: readonly string[] = ['状态', '优先级', '类型', '中控'];
  for (const groupName of virtualGroups) {
    const effectiveVal = getEnumTagValue(taskRecord, groupName);
    if (effectiveVal !== undefined && effectiveVal.length > 0) {
      tagSet.add(`${groupName}.${effectiveVal}`.toLowerCase());
    }
  }
  if (taskRecord.pinnedEntry === true) {
    tagSet.add('常驻入口');
  }
  return tagSet;
}

/**
 * 校验单条任务是否满足统一搜索栏的全部 `#标签` 与关键词（全部严格 AND；关键词模糊匹配标题与正文）。
 * @param taskRecord 待检查任务记录。
 * @param query 解析后的统一检索条件。
 * @returns 全部条件同时命中返回 true。
 */
export function matchesTaskSearchQuery(
  taskRecord: types.TaskRecord,
  query: types.ParsedTaskSearchQuery,
): boolean {
  if (query.tags.length > 0) {
    const tagSet = buildEffectiveTaskTagSet(taskRecord);
    const allTagsMatched = query.tags.every((requiredTag) =>
      tagSet.has(normalizeTagLabel(requiredTag).toLowerCase()),
    );
    if (!allTagsMatched) return false;
  }

  if (query.keywords.length === 0) return true;

  const searchableText = `${taskRecord.title}\n${taskRecord.description}`.toLowerCase();
  return query.keywords.every((kw) => searchableText.includes(kw));
}

//=== 右侧关联面板 API：后台子会话派发/追踪与 CTList 快捷读写（#956）

/**
 * 规整单条后台子会话状态枚举。
 * @param rawStatus 服务端返回的原始状态值。
 * @returns 合法 SubSessionStatus 枚举。
 */
function normalizeSubSessionStatus(rawStatus: unknown): types.SubSessionStatus {
  if (rawStatus === 'running' || rawStatus === 'done' || rawStatus === 'error') return rawStatus;

  return 'running';
}

/**
 * 规整单条后台子会话追踪记录（过滤缺失主键的损坏条目）。
 * @param rawRecord 后端返回的原始子会话记录对象。
 * @returns 规整后的 SubSessionSummary 或 undefined。
 */
function normalizeSubSessionSummary(rawRecord: unknown): types.SubSessionSummary | undefined {
  if (!isPlainRecord(rawRecord)) return undefined;

  if (typeof rawRecord.subSessionId !== 'string' || rawRecord.subSessionId.trim().length === 0) {
    return undefined;
  }

  let parentSessionId = '';
  if (typeof rawRecord.parentSessionId === 'string') {
    parentSessionId = rawRecord.parentSessionId.trim();
  }
  let bot = '';
  if (typeof rawRecord.bot === 'string') {
    bot = rawRecord.bot.trim();
  }
  let workspace = '';
  if (typeof rawRecord.workspace === 'string') {
    workspace = rawRecord.workspace.trim();
  }
  let title = rawRecord.subSessionId.trim();
  if (typeof rawRecord.title === 'string' && rawRecord.title.trim().length > 0) {
    title = rawRecord.title.trim();
  }
  let createdAt = Date.now();
  if (typeof rawRecord.createdAt === 'number' && Number.isFinite(rawRecord.createdAt)) {
    createdAt = rawRecord.createdAt;
  }
  let replyPreview: string | undefined;
  if (typeof rawRecord.replyPreview === 'string' && rawRecord.replyPreview.trim().length > 0) {
    replyPreview = rawRecord.replyPreview.trim();
  }
  let errorText: string | undefined;
  if (typeof rawRecord.error === 'string' && rawRecord.error.trim().length > 0) {
    errorText = rawRecord.error.trim();
  }
  let finishedAt: number | undefined;
  if (typeof rawRecord.finishedAt === 'number' && Number.isFinite(rawRecord.finishedAt)) {
    finishedAt = rawRecord.finishedAt;
  }

  return {
    subSessionId: rawRecord.subSessionId.trim(),
    parentSessionId,
    title,
    bot,
    workspace,
    status: normalizeSubSessionStatus(rawRecord.status),
    replyPreview,
    error: errorText,
    createdAt,
    finishedAt,
  };
}

/**
 * 查询指定会话关联的全部后台子会话状态列表（GET ./api/sessions/:id/subsessions）；404 时温和降级。
 * @param params 包含父会话 ID 与可选取消信号的单对象入参（#783）。
 * @returns 后台子会话列表查询结果（含是否可用标记）。
 */
export async function fetchSessionSubSessions(
  params: types.FetchSessionSubSessionsParams,
): Promise<types.SessionSubSessionsResult> {
  const cleanSessionId = params.sessionId.trim();
  if (cleanSessionId.length === 0) return { available: true, parentSessionId: '', subsessions: [] };

  const encodedId = encodeURIComponent(cleanSessionId);
  try {
    const rawPayload = await requestJson<{
      readonly ok?: boolean;
      readonly parentSessionId?: string;
      readonly subsessions?: readonly unknown[];
    }>(`./api/sessions/${encodedId}/subsessions`, { signal: params.signal });
    const parsedList: types.SubSessionSummary[] = [];
    if (Array.isArray(rawPayload.subsessions)) {
      for (const rawEntry of rawPayload.subsessions) {
        const normalized = normalizeSubSessionSummary(rawEntry);
        if (normalized !== undefined) {
          parsedList.push(normalized);
        }
      }
    }
    parsedList.sort((left, right) => right.createdAt - left.createdAt);
    return {
      available: true,
      parentSessionId: rawPayload.parentSessionId ?? cleanSessionId,
      subsessions: parsedList,
    };
  } catch (caughtError: unknown) {
    if (caughtError instanceof JimuApiError && caughtError.statusCode === 404) {
      return { available: false, parentSessionId: cleanSessionId, subsessions: [] };
    }
    throw caughtError;
  }
}


/**
 * 为指定父会话异步派发一条后台子会话（POST ./api/sessions/:id/subsessions），立即返回 running 状态。
 * @param params 包含父会话 ID、任务正文与可选机器人/工作区/标题的单对象入参（#783）。
 * @returns 即时派发受理结果（含新建 subSessionId）。
 */
export async function spawnSessionSubSession(
  params: types.SpawnSessionSubSessionParams,
): Promise<types.SpawnSessionSubSessionResponse> {
  const cleanSessionId = params.sessionId.trim();
  const cleanTask = params.task.trim();
  const requestBody: Record<string, unknown> = { task: cleanTask };
  if (params.bot !== undefined && params.bot.trim().length > 0) {
    requestBody.bot = params.bot.trim();
  }
  if (params.workspace !== undefined && params.workspace.trim().length > 0) {
    requestBody.workspace = params.workspace.trim();
  }
  if (params.title !== undefined && params.title.trim().length > 0) {
    requestBody.title = params.title.trim();
  }
  if (params.notifyOnComplete !== undefined) {
    requestBody.notifyOnComplete = params.notifyOnComplete;
  }

  const encodedId = encodeURIComponent(cleanSessionId);
  const rawResponse = await requestJson<{
    readonly ok?: boolean;
    readonly subSessionId?: string;
    readonly status?: unknown;
    readonly message?: string;
  }>(`./api/sessions/${encodedId}/subsessions`, {
    method: 'POST',
    body: JSON.stringify(requestBody),
  });
  return {
    ok: rawResponse.ok === true,
    subSessionId: rawResponse.subSessionId ?? '',
    status: normalizeSubSessionStatus(rawResponse.status),
    message: rawResponse.message ?? '后台子会话已启动',
  };
}

/**
 * 规整单条 CTList 清单记录为右侧关联面板使用的精简结构。
 * @param rawEntry 后端 GET/POST ./api/ctlist/items 返回的单条原始清单项。
 * @returns 规整后的 LinkedCtlistItem 或 undefined。
 */
function normalizeLinkedCtlistItem(rawEntry: unknown): types.LinkedCtlistItem | undefined {
  if (!isPlainRecord(rawEntry)) return undefined;
  if (typeof rawEntry.id !== 'string' || rawEntry.id.trim().length === 0) return undefined;

  let parentId: string | null = null;
  if (typeof rawEntry.parentId === 'string' && rawEntry.parentId.trim().length > 0) {
    parentId = rawEntry.parentId.trim();
  }
  let title = rawEntry.id.trim();
  if (typeof rawEntry.title === 'string' && rawEntry.title.trim().length > 0) {
    title = rawEntry.title.trim();
  }
  const rawTags: string[] = [];
  if (Array.isArray(rawEntry.tags)) {
    for (const tagCandidate of rawEntry.tags) {
      if (typeof tagCandidate === 'string') {
        rawTags.push(tagCandidate);
      }
    }
  }
  let createdAt: number | undefined;
  if (typeof rawEntry.createdAt === 'number' && Number.isFinite(rawEntry.createdAt)) {
    createdAt = rawEntry.createdAt;
  }
  let updatedAt = createdAt ?? Date.now();
  if (typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)) {
    updatedAt = rawEntry.updatedAt;
  }
  let blockCount = 0;
  if (Array.isArray(rawEntry.blocks)) {
    blockCount = rawEntry.blocks.length;
  }

  return {
    id: rawEntry.id.trim(),
    parentId,
    title,
    done: rawEntry.done === true,
    tags: normalizeTagList(rawTags),
    updatedAt,
    createdAt,
    blockCount,
  };
}

/**
 * 拉取 CTList 全量清单项精简摘要（GET ./api/ctlist/items）；静默容错，404 或未挂载插件时返回空数组。
 * @param params 可选取消请求信号的单对象入参（#783）。
 * @returns 规整后的 CTList 清单摘要数组。
 */
export async function fetchLinkedCtlistItems(
  params: types.FetchLinkedCtlistItemsParams = {},
): Promise<types.LinkedCtlistItem[]> {
  try {
    const rawPayload = await requestJson<{
      readonly ok?: boolean;
      readonly items?: readonly unknown[];
    }>('./api/ctlist/items', { signal: params.signal });
    const parsedItems: types.LinkedCtlistItem[] = [];
    if (Array.isArray(rawPayload.items)) {
      for (const rawEntry of rawPayload.items) {
        const normalized = normalizeLinkedCtlistItem(rawEntry);
        if (normalized !== undefined) {
          parsedItems.push(normalized);
        }
      }
    }
    return parsedItems;
  } catch (caughtError: unknown) {
    if (caughtError instanceof DOMException && caughtError.name === 'AbortError') {
      throw caughtError;
    }
    if (caughtError instanceof JimuApiError && (caughtError.statusCode === 404 || caughtError.statusCode === 501)) {
      return [];
    }
    return [];
  }
}

/**
 * 快速新建一条 CTList 任务清单项（POST ./api/ctlist/items）。
 * @param params 包含标题、可选标签与可选父任务 ID 的单对象入参（#783）。
 * @returns 服务端创建并落盘后的清单任务摘要。
 */
export async function createQuickCtlistItem(
  params: types.CreateQuickCtlistItemParams,
): Promise<types.LinkedCtlistItem> {
  const cleanTitle = params.title.trim();
  const requestBody: Record<string, unknown> = { title: cleanTitle };
  if (params.tags !== undefined && params.tags.length > 0) {
    const normalizedTags = normalizeTagList(params.tags);
    if (normalizedTags.length > 0) {
      requestBody.tags = normalizedTags;
    }
  }
  if (params.parentId !== undefined) {
    requestBody.parentId = params.parentId;
  }

  const rawResponse = await requestJson<{
    readonly ok?: boolean;
    readonly item?: unknown;
  }>('./api/ctlist/items', {
    method: 'POST',
    body: JSON.stringify(requestBody),
  });
  const normalizedItem = normalizeLinkedCtlistItem(rawResponse.item);
  if (normalizedItem === undefined) {
    throw new Error('创建清单任务失败：服务端返回数据格式异常');
  }
  return normalizedItem;
}

//=== 聊天消息内联富媒体解析与沙箱 URL 映射（v0.8.030） ===

/** 匹配消息正文中的 `[图片] @<path>`、`[视频...] @<path>`、`[音频...] @<path>`、`[语音...] @<path>` 令牌。 */
const INLINE_MEDIA_TOKEN_RE = /\[(图片|视频|音频|语音)(?:\s+([^\]]+))?\]\s+@(?:(?:"([^"\r\n]+)")|([^\s\r\n]+))/gu;

/** 从附件 `textPreview` 提取 `[已落盘：<path>]` 原始路径的正则。 */
const SAVED_PATH_PREVIEW_RE = /^\[已落盘：([^\]\r\n]+)\]/u;

/** 支持内联缩略图预览的安全图片扩展名集合。 */
const INLINE_IMAGE_EXT_SET = new Set<string>([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
]);

/** 支持内联播放的安全音频扩展名集合。 */
const INLINE_AUDIO_EXT_SET = new Set<string>([
  '.mp3',
  '.wav',
  '.ogg',
  '.opus',
  '.m4a',
  '.aac',
  '.flac',
  '.amr',
]);

/** 支持内联播放的安全视频扩展名集合。 */
const INLINE_VIDEO_EXT_SET = new Set<string>([
  '.mp4',
  '.m4v',
  '.webm',
  '.mov',
  '.mkv',
  '.avi',
]);

/**
 * 提取路径末段文件名及小写扩展名。
 * @param rawPath 原始文件路径。
 * @returns 文件名与小写点号后缀。
 */
function extractPathFileMeta(rawPath: string): { readonly fileName: string; readonly extLower: string } {
  const normalized = rawPath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  const lastSlash = normalized.lastIndexOf('/');
  let fileName = normalized;
  if (lastSlash >= 0) {
    fileName = normalized.slice(lastSlash + 1);
  }
  const dotIdx = fileName.lastIndexOf('.');
  let extLower = '';
  if (dotIdx >= 0) {
    extLower = fileName.slice(dotIdx).toLowerCase();
  }
  return { fileName: fileName || rawPath.trim(), extLower };
}

/**
 * 依据正文媒体标签名、附件 MIME 或扩展名判定内联富媒体类型（图片/音频/视频）。
 * @param input 标签前缀词、可选 MIME 类型及文件路径。
 * @returns 富媒体类型或 undefined（非音视频图片文件）。
 */
function detectInlineMediaKind(input: {
  readonly tagName?: string;
  readonly mimeType?: string;
  readonly filePath: string;
}): types.InlineMediaKind | undefined {
  if (input.tagName === '图片') return 'image';
  if (input.tagName === '视频') return 'video';
  if (input.tagName === '音频' || input.tagName === '语音') return 'audio';

  const mimeLower = ((input.mimeType ?? '').split(';')[0] ?? '').trim().toLowerCase();
  if (mimeLower.startsWith('image/') && mimeLower !== 'image/svg+xml') return 'image';
  if (mimeLower.startsWith('audio/')) return 'audio';
  if (mimeLower.startsWith('video/')) return 'video';

  const { extLower } = extractPathFileMeta(input.filePath);
  if (INLINE_IMAGE_EXT_SET.has(extLower)) return 'image';
  if (INLINE_AUDIO_EXT_SET.has(extLower)) return 'audio';
  if (INLINE_VIDEO_EXT_SET.has(extLower)) return 'video';

  return undefined;
}

/**
 * 构造指向后端受权限与路径边界守卫的 `./api/media/inbox` 查询地址。
 * @param relPath 已归一化并通过白名单段核验的相对路径。
 * @param workspace 可选明确所属工作区名称。
 * @returns 适配当前页面深度的同源只读媒体 URL。
 */
function buildInboxMediaRoute(relPath: string, workspace?: string): string {
  const query = new URLSearchParams();
  query.set('path', relPath);
  if (workspace !== undefined && workspace.trim().length > 0) {
    query.set('workspace', workspace.trim());
  }
  return resolveRelativeRoutePath(`./api/media/inbox?${query.toString()}`);
}

/**
 * 校验相对路径片段中不包含空段、`.` 或 `..` 目录穿越段。
 * @param relPath 归一化 `/` 分隔的相对路径。
 * @returns 合法安全相对路径返回 true。
 */
function isSafeRelSegments(relPath: string): boolean {
  if (relPath.length === 0 || relPath.includes('\0')) return false;

  const segments = relPath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') return false;
  }
  return true;
}

/**
 * 将入站消息里携带的文件路径安全归一化为受路径边界保护的 `./api/media/inbox?path=...` 请求地址；
 * 仅放行已匹配 `<dataDir>/channels/` 或已登记工作区内的合法媒体路径，越界路径返回 undefined（前端退化为路径徽章）。
 * @param input 原始路径文本、已知工作区列表与当前活跃工作区名（`#783` 单对象入参）。
 * @returns 同源只读媒体请求 URL 或 undefined。
 */
export function resolveInboxMediaRequestUrl(input: {
  readonly rawPath: string;                              /** 消息或附件携带的原始路径 */
  readonly workspaces?: readonly types.WorkspaceProfile[]; /** 已登记工作区清单（含物理 root） */
  readonly activeWorkspace?: string;                     /** 当前会话关联工作区名称 */
}): string | undefined {
  const cleanedRaw = input.rawPath.trim().replace(/^["']|["']$/gu, '');
  if (cleanedRaw.length === 0 || cleanedRaw.includes('\0')) return undefined;

  const normalized = cleanedRaw.replace(/\\/gu, '/');
  const normLower = normalized.toLowerCase();

  //M 1. 优先匹配已知工作区绝对根路径前缀，剥离为相对路径 + workspace 参数。
  if (input.workspaces !== undefined) {
    for (const ws of input.workspaces) {
      const wsRoot = ws.root.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
      if (wsRoot.length === 0) {
        continue;
      }
      const wsRootPrefix = `${wsRoot.toLowerCase()}/`;
      if (!normLower.startsWith(wsRootPrefix)) {
        continue;
      }
      const relPart = normalized.slice(wsRoot.length + 1);
      if (!isSafeRelSegments(relPart)) return undefined;

      const mediaKind = detectInlineMediaKind({ filePath: relPart });
      if (mediaKind === undefined) return undefined;

      return buildInboxMediaRoute(relPart, ws.name);
    }
  }

  //M 2. 提取 `<dataDir>/channels/...`、`workspaces/<name>/...`、`workspace/...` 或 `media-gen/...` 锚点相对路径。
  let anchoredRel: string | undefined;
  const anchorMarkers = ['channels/', 'workspaces/', 'workspace/', 'media-gen/'] as const;
  for (const marker of anchorMarkers) {
    if (normalized.startsWith(marker)) {
      anchoredRel = normalized;
      break;
    }
    const markerIdx = normalized.lastIndexOf(`/${marker}`);
    if (markerIdx >= 0) {
      anchoredRel = normalized.slice(markerIdx + 1);
      break;
    }
  }
  if (anchoredRel !== undefined) {
    if (!isSafeRelSegments(anchoredRel)) return undefined;

    const mediaKind = detectInlineMediaKind({ filePath: anchoredRel });
    if (mediaKind === undefined) return undefined;

    return buildInboxMediaRoute(anchoredRel);
  }

  //M 3. 纯相对路径（不含前导 `/`、驱动盘符或 `..`）映射为当前活跃工作区内相对媒体文件。
  const hasDriveOrAbs = /^[A-Za-z]:/u.test(normalized) || normalized.startsWith('/');
  if (!hasDriveOrAbs && isSafeRelSegments(normalized)) {
    const mediaKind = detectInlineMediaKind({ filePath: normalized });
    if (mediaKind === undefined) return undefined;

    if (input.activeWorkspace !== undefined && input.activeWorkspace.trim().length > 0) {
      return buildInboxMediaRoute(normalized, input.activeWorkspace.trim());
    }
    return buildInboxMediaRoute(`workspace/${normalized}`);
  }

  return undefined;
}

/**
 * 解析单条消息正文与 `attachments` 数组中的图片/音频/视频内联渲染项：
 * 1. 自动识别 `[图片] @<path>`、`[视频...] @<path>`、`[音频...] @<path>`、`[语音...] @<path>`（含空格引号路径）；
 * 2. 兼容携带 `dataUrl` 的图片附件与 `[已落盘：<path>]` 富媒体附件，自动去重合并避免重复显示；
 * 3. 从 Markdown 展示文本中剥离已提取的媒体标签，剩余普通文件保留在 `fallbackFiles` 中渲染。
 * @param input 原始正文、可选附件列表、工作区清单与当前活跃工作区名（`#783` 单对象入参）。
 * @returns 净化后的正文、去重富媒体列表与普通非媒体附件列表。
 */
export function parseMessageInlineMedia(input: {
  readonly text: string;                                 /** 原始消息正文 */
  readonly attachments?: readonly types.ChatAttachment[];  /** 可选随消息附带的附件清单 */
  readonly workspaces?: readonly types.WorkspaceProfile[]; /** 已登记工作区清单 */
  readonly activeWorkspace?: string;                     /** 当前活跃工作区名称 */
}): {
  readonly cleanedText: string;                          /** 剥离内联媒体令牌后的干净文本 */
  readonly mediaItems: readonly types.InlineMediaItem[]; /** 去重后的图片/音频/视频渲染项 */
  readonly fallbackFiles: readonly types.ChatAttachment[]; /** 其余非内联媒体的普通文件附件 */
} {
  const attList = input.attachments ?? [];
  const dataUrlByLowerName = new Map<string, types.ChatAttachment>();
  for (const att of attList) {
    if (att.dataUrl !== undefined && att.dataUrl.trim().length > 0) {
      dataUrlByLowerName.set(att.name.trim().toLowerCase(), att);
    }
  }

  const mediaItems: types.InlineMediaItem[] = [];
  const consumedAttIds = new Set<string>();
  const seenKeys = new Set<string>();

  const tagRe = new RegExp(INLINE_MEDIA_TOKEN_RE.source, 'gu');
  const strippedText = input.text.replace(
    tagRe,
    (
      _fullMatch: string,
      tagName: string,
      durationLabel: string | undefined,
      quotedPath: string | undefined,
      barePath: string | undefined,
    ): string => {
      const rawPath = (quotedPath ?? barePath ?? '').trim();
      if (rawPath.length === 0) return '';

      const { fileName } = extractPathFileMeta(rawPath);
      const lowerFileName = fileName.toLowerCase();
      const matchedKind = detectInlineMediaKind({ tagName, filePath: rawPath }) ?? 'image';
      const dedupKey = `${matchedKind}:${lowerFileName}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        const matchingDataAtt = dataUrlByLowerName.get(lowerFileName);
        let mediaUrl: string | undefined;
        let sizeBytes: number | undefined;
        if (matchingDataAtt !== undefined && matchingDataAtt.dataUrl !== undefined) {
          mediaUrl = matchingDataAtt.dataUrl;
          sizeBytes = matchingDataAtt.size;
          consumedAttIds.add(matchingDataAtt.id);
        }
        if (mediaUrl === undefined) {
          mediaUrl = resolveInboxMediaRequestUrl({
            rawPath,
            workspaces: input.workspaces,
            activeWorkspace: input.activeWorkspace,
          });
        }
        mediaItems.push({
          id: `inline_${String(mediaItems.length)}_${fileName}`,
          kind: matchedKind,
          name: fileName,
          rawPath,
          mediaUrl,
          durationLabel: durationLabel?.trim(),
          sizeBytes,
        });
      }
      return '';
    },
  );

  //M 标记正文内已引用到的音频/视频附件，避免又被重复渲染为普通文件胶囊。
  for (const att of attList) {
    const attNameLower = att.name.trim().toLowerCase();
    const attKind = detectInlineMediaKind({ mimeType: att.mimeType, filePath: att.name });
    if (attKind !== undefined && seenKeys.has(`${attKind}:${attNameLower}`)) {
      consumedAttIds.add(att.id);
    }
  }

  const fallbackFiles: types.ChatAttachment[] = [];
  for (const att of attList) {
    if (consumedAttIds.has(att.id)) {
      continue;
    }

    if (att.kind === 'image' && att.dataUrl !== undefined && att.dataUrl.trim().length > 0) {
      const dedupKey = `image:${att.name.trim().toLowerCase()}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        mediaItems.push({
          id: att.id,
          kind: 'image',
          name: att.name,
          rawPath: att.name,
          mediaUrl: att.dataUrl.trim(),
          sizeBytes: att.size,
        });
      }
      continue;
    }

    let previewSavedPath = '';
    if (typeof att.textPreview === 'string') {
      const savedMatch = SAVED_PATH_PREVIEW_RE.exec(att.textPreview.trim());
      if (savedMatch !== null && typeof savedMatch[1] === 'string') {
        previewSavedPath = savedMatch[1].trim();
      }
    }
    const candidatePath = previewSavedPath || att.name;
    const detectedKind = detectInlineMediaKind({ mimeType: att.mimeType, filePath: candidatePath });
    if (detectedKind !== undefined && previewSavedPath.length > 0) {
      const dedupKey = `${detectedKind}:${att.name.trim().toLowerCase()}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        mediaItems.push({
          id: att.id,
          kind: detectedKind,
          name: att.name,
          rawPath: candidatePath,
          mediaUrl: resolveInboxMediaRequestUrl({
            rawPath: candidatePath,
            workspaces: input.workspaces,
            activeWorkspace: input.activeWorkspace,
          }),
          sizeBytes: att.size,
        });
      }
      continue;
    }

    fallbackFiles.push(att);
  }

  const cleanedText = strippedText
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  return {
    cleanedText,
    mediaItems,
    fallbackFiles,
  };
}

/** 内置精选机器人图标预设列表（供侧栏与右侧面板一键换肤切换）。 */
export const BOT_AVATAR_PRESETS: readonly types.BotAvatarPreset[] = [
  { key: 'robot', emoji: '🤖', label: '智能助手' },
  { key: 'brain', emoji: '🧠', label: '深度思考' },
  { key: 'bolt', emoji: '⚡', label: '极速响应' },
  { key: 'owl', emoji: '🦉', label: '代码审查' },
  { key: 'fox', emoji: '🦊', label: '创意策划' },
  { key: 'wrench', emoji: '🛠️', label: '工程构建' },
  { key: 'compass', emoji: '🧭', label: '架构导航' },
  { key: 'memo', emoji: '📝', label: '文档梳理' },
  { key: 'scope', emoji: '🔬', label: '问题排查' },
  { key: 'shield', emoji: '🛡️', label: '安全守护' },
  { key: 'rocket', emoji: '🚀', label: '发布部署' },
  { key: 'target', emoji: '🎯', label: '任务攻坚' },
];

/**
 * 从浏览器 localStorage 安全读取「机器人 ID -> 自定义图标 Emoji」映射表。
 * @returns 归一化后的映射字典（禁用存储或损坏时返回空对象）。
 */
export function loadBotAvatarMap(): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    const rawJson = window.localStorage.getItem(BOT_AVATARS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return result;

    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed)) return result;

    for (const [botId, avatarVal] of Object.entries(parsed)) {
      const cleanId = botId.trim();
      if (cleanId.length === 0 || typeof avatarVal !== 'string') {
        continue;
      }
      const cleanEmoji = avatarVal.trim();
      if (cleanEmoji.length > 0 && cleanEmoji.length <= 16) {
        result[cleanId] = cleanEmoji;
      }
    }
    return result;
  } catch {
    return result;
  }
}

/**
 * 保存或清除指定机器人的自定义图标并持久化写入 localStorage（#783 单对象入参）。
 * @param input 包含 botId 与新图标字符串的单对象入参。
 * @returns 最新完整的机器人图标映射字典。
 */
export function saveBotAvatar(input: {
  readonly botId: string;
  readonly emoji: string;
}): Record<string, string> {
  const nextMap = loadBotAvatarMap();
  const cleanId = input.botId.trim();
  if (cleanId.length === 0) return nextMap;

  const cleanEmoji = input.emoji.trim();
  if (cleanEmoji.length === 0) {
    delete nextMap[cleanId];
  }
  if (cleanEmoji.length > 0) {
    nextMap[cleanId] = cleanEmoji.slice(0, 16);
  }
  try {
    window.localStorage.setItem(BOT_AVATARS_STORAGE_KEY, JSON.stringify(nextMap));
  } catch {
    return nextMap;
  }
  return nextMap;
}

/**
 * 解析机器人的展示图标：优先使用用户持久化指定的自定义图标，缺省按 ID 稳定映射内置精选预设。
 * @param input 机器人 ID、可选名称与自定义图标映射。
 * @returns 图标字符（如 `🤖` / `🧭`）。
 */
export function resolveBotAvatarEmoji(input: {
  readonly botId: string;
  readonly botName?: string;
  readonly customMap?: Readonly<Record<string, string>>;
}): string {
  const cleanId = input.botId.trim();
  if (cleanId.length > 0 && input.customMap !== undefined) {
    const custom = input.customMap[cleanId];
    if (typeof custom === 'string' && custom.trim().length > 0) return custom.trim();
  }
  const seed = cleanId || input.botName?.trim() || 'default';
  let hash = 2166136261;
  for (let idx = 0; idx < seed.length; idx += 1) {
    hash ^= seed.charCodeAt(idx);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const preset = BOT_AVATAR_PRESETS[hash % BOT_AVATAR_PRESETS.length];
  return preset?.emoji ?? '🤖';
}

/**
 * 使用 Bearer 鉴权头拉取远端受保护的只读媒体资源并生成浏览器 Blob URL（远端免暴露 URL 令牌）。
 * @param input 目标相对请求地址与可选 AbortSignal（`#783` 单对象入参）。
 * @returns 可直接赋给 img/audio/video 的 `blob:...` 地址。
 */
export async function fetchAuthorizedMediaBlobUrl(input: {
  readonly mediaUrl: string;       /** 同源媒体接口相对路径 */
  readonly signal?: AbortSignal;   /** 可选取消请求信号 */
}): Promise<string> {
  const requestHeaders = buildAuthorizedHeaders(undefined, false);
  const resolvedPath = resolveRelativeRoutePath(input.mediaUrl);
  const httpResponse = await fetch(resolvedPath, {
    method: 'GET',
    headers: requestHeaders,
    signal: input.signal,
  });
  if (!httpResponse.ok) {
    const apiError = await buildApiErrorFromResponse(httpResponse, true);
    throw apiError;
  }

  const mediaBlob = await httpResponse.blob();
  return URL.createObjectURL(mediaBlob);
}

/** MediaRecorder 录音 MIME 候选优先级清单（兼顾 Chrome / iOS Safari / 微信 WebView）。 */
const AUDIO_RECORDER_MIME_CANDIDATES: readonly string[] = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
];

/**
 * 按当前浏览器能力挑选最适合录音转写的音频容器 MIME 类型。
 * @param isTypeSupported 检测 MIME 是否受浏览器 MediaRecorder 支持的回调函数。
 * @returns 首选 MIME 类型，均不支持时返回 undefined（交由浏览器默认编码）。
 */
export function pickSupportedAudioRecorderMimeType(
  isTypeSupported: (mimeType: string) => boolean,
): string | undefined {
  for (const candidateMime of AUDIO_RECORDER_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(candidateMime)) return candidateMime;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * 将语音识别/转写文本智能追加拼接到输入框现有 Markdown 正文末尾。
 * @param input 现有输入框正文与新识别出的语音文本（#783 单对象入参）。
 * @returns 合并后的干净正文文本。
 */
export function mergeVoiceTranscriptText(input: {
  readonly baseText: string;      /** 原有输入框正文 */
  readonly spokenText: string;    /** 本轮识别或转写出的文字 */
}): string {
  const cleanSpoken = input.spokenText.trim();
  const cleanBase = input.baseText.trimEnd();
  if (cleanSpoken.length === 0) return input.baseText;
  if (cleanBase.length === 0) return cleanSpoken;

  const endsWithWhitespace = /\s$/u.test(input.baseText);
  if (endsWithWhitespace) return `${cleanBase} ${cleanSpoken}`;

  const lastChar = cleanBase.slice(-1);
  const firstChar = cleanSpoken.slice(0, 1);
  const needsAsciiGap = /[A-Za-z0-9]/u.test(lastChar) && /[A-Za-z0-9]/u.test(firstChar);
  if (needsAsciiGap) return `${cleanBase} ${cleanSpoken}`;

  return `${cleanBase}${cleanSpoken}`;
}

/**
 * 将录音秒数格式化为紧凑的 `MM:SS` 时长文本。
 * @param totalSeconds 已录制总秒数。
 * @returns 形如 `00:05` 的紧凑时钟字符串。
 */
export function formatAudioRecordingClock(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * 调用后端语音转文字兜底接口（POST ./api/audio/transcribe），供不支持浏览器原生 SpeechRecognition 的移动端使用。
 * @param params Base64/Data URL 音频、MIME 与可选语言及供应商提示（#783 单对象入参）。
 * @returns 转写结果文本与实际供应商信息。
 */
export async function transcribeAudio(
  params: types.TranscribeAudioParams,
): Promise<types.TranscribeAudioResponse> {
  const payload: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
    providerId?: string;
  } = {
    audioBase64: params.audioBase64,
  };
  if (params.mimeType !== undefined && params.mimeType.trim().length > 0) {
    payload.mimeType = params.mimeType.trim();
  }
  if (params.language !== undefined && params.language.trim().length > 0) {
    payload.language = params.language.trim();
  }
  if (params.providerId !== undefined && params.providerId.trim().length > 0) {
    payload.providerId = params.providerId.trim();
  }

  return requestJson<types.TranscribeAudioResponse>('./api/audio/transcribe', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal: params.signal,
  });
}

/**
 * 拉取架构画布 4 条链路的历次运行历史与脱敏变量快照（GET ./api/arch/snapshots）；
 * 服务端未挂载、未登录或网络异常时优雅降级返回 `available: false` 与空列表，绝不阻塞画布渲染。
 * @param params 查询条数上限与可选取消信号（#783 单对象入参）。
 * @returns 四链路脱敏历史聚合快照。
 */
export async function fetchArchSnapshots(
  params: {
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<types.ArchSnapshotsResult> {
  const fallback: types.ArchSnapshotsResult = {
    available: false,
    ok: false,
    generatedAt: Date.now(),
    version: '',
    recordMode: 'on_demand',
    currentBootId: '',
    plugins: [],
    pluginContracts: {},
    boots: [],
    messages: [],
    patrols: [],
    streams: [],
  };
  try {
    const query = new URLSearchParams();
    if (params.limit !== undefined && Number.isInteger(params.limit) && params.limit > 0) {
      query.set('limit', String(params.limit));
    }
    let routePath = './api/arch/snapshots';
    const qs = query.toString();
    if (qs.length > 0) {
      routePath = `./api/arch/snapshots?${qs}`;
    }
    const raw = await requestJson<{
      readonly ok?: boolean;
      readonly generatedAt?: number;
      readonly version?: string;
      readonly recordMode?: string;
      readonly currentBootId?: string;
      readonly runtimeBase?: types.ArchRuntimeBase;
      readonly plugins?: readonly types.ArchPluginSummary[];
      readonly pluginContracts?: Readonly<Record<string, types.PluginContractSnapshot>>;
      readonly boots?: readonly types.ArchSnapshotRecord[];
      readonly messages?: readonly types.ArchSnapshotRecord[];
      readonly patrols?: readonly types.ArchSnapshotRecord[];
      readonly streams?: readonly types.ArchSnapshotRecord[];
    }>(routePath, { signal: params.signal }, true);

    let generatedAt = Date.now();
    if (typeof raw.generatedAt === 'number') {
      generatedAt = raw.generatedAt;
    }
    let version = '';
    if (typeof raw.version === 'string') {
      version = raw.version;
    }
    let recordMode = 'on_demand';
    if (typeof raw.recordMode === 'string') {
      recordMode = raw.recordMode;
    }
    let currentBootId = '';
    if (typeof raw.currentBootId === 'string') {
      currentBootId = raw.currentBootId;
    }
    let plugins: readonly types.ArchPluginSummary[] = [];
    if (Array.isArray(raw.plugins)) {
      plugins = raw.plugins;
    }
    let pluginContracts: Readonly<Record<string, types.PluginContractSnapshot>> = {};
    if (
      raw.pluginContracts !== undefined
      && raw.pluginContracts !== null
      && typeof raw.pluginContracts === 'object'
    ) {
      pluginContracts = raw.pluginContracts;
    }
    let boots: readonly types.ArchSnapshotRecord[] = [];
    if (Array.isArray(raw.boots)) {
      boots = raw.boots;
    }
    let messages: readonly types.ArchSnapshotRecord[] = [];
    if (Array.isArray(raw.messages)) {
      messages = raw.messages;
    }
    let patrols: readonly types.ArchSnapshotRecord[] = [];
    if (Array.isArray(raw.patrols)) {
      patrols = raw.patrols;
    }
    let streams: readonly types.ArchSnapshotRecord[] = [];
    if (Array.isArray(raw.streams)) {
      streams = raw.streams;
    }

    return {
      available: raw.ok === true,
      ok: raw.ok === true,
      generatedAt,
      version,
      recordMode,
      currentBootId,
      runtimeBase: raw.runtimeBase,
      plugins,
      pluginContracts,
      boots,
      messages,
      patrols,
      streams,
    };
  } catch {
    return fallback;
  }
}

/**
 * 判断 API 异常是否为扩展插件未挂载引起的 HTTP 404。
 * @param err 捕获的错误对象。
 * @returns 属于 404 未挂载返回 true。
 */
function isPluginRouteMissingError(err: unknown): boolean {
  return err instanceof JimuApiError && err.statusCode === 404;
}

/**
 * 查询本机 Spoke 外部渠道节点连接状态（插件未启用时优雅降级返回 `available: false`）。
 * @param abortSignal 可选取消请求信号。
 * @returns 插件可用标记及当前 Spoke 状态快照。
 */
export async function fetchPeerSpokeStatus(
  abortSignal?: AbortSignal,
): Promise<{ readonly available: boolean; readonly status?: types.SpokeStatusSnapshot }> {
  try {
    const res = await requestJson<{ readonly ok?: boolean; readonly status?: types.SpokeStatusSnapshot }>(
      './api/peer/spoke/status',
      { signal: abortSignal },
      true,
    );
    return { available: true, status: res.status };
  } catch (err: unknown) {
    if (isPluginRouteMissingError(err)) return { available: false };

    throw err;
  }
}

/**
 * 查询本机 Spoke 近期本地对话历史（GET ./api/peer/spoke/messages）。
 * @param limit 最大返回条数。
 * @param abortSignal 可选取消请求信号。
 * @returns 插件可用状态与本地消息数组。
 */
export async function fetchPeerSpokeMessages(
  limit = 100,
  abortSignal?: AbortSignal,
): Promise<{ readonly available: boolean; readonly messages: readonly types.SpokeMessageEntry[] }> {
  try {
    const res = await requestJson<{ readonly ok?: boolean; readonly messages?: readonly types.SpokeMessageEntry[] }>(
      `./api/peer/spoke/messages?limit=${String(limit)}`,
      { signal: abortSignal },
      true,
    );
    let list: readonly types.SpokeMessageEntry[] = [];
    if (Array.isArray(res.messages)) {
      list = res.messages;
    }
    return { available: true, messages: list };
  } catch (err: unknown) {
    if (isPluginRouteMissingError(err)) return { available: false, messages: [] };

    throw err;
  }
}

/**
 * 通过本机 Spoke 隧道向 Hub 发送一条文本消息（POST ./api/peer/spoke/send）。
 * @param text 发送文本正文。
 * @returns 落盘后的消息记录及即时投递状态。
 */
export async function sendPeerSpokeMessage(
  text: string,
): Promise<{ readonly ok: boolean; readonly message: types.SpokeMessageEntry; readonly sentOverWs: boolean }> {
  return requestJson<{ readonly ok: boolean; readonly message: types.SpokeMessageEntry; readonly sentOverWs: boolean }>(
    './api/peer/spoke/send',
    {
      method: 'POST',
      body: JSON.stringify({ text }),
    },
  );
}

/**
 * 导入 Hub 下发的一次性邀请链接或 `.yaml` 文本并合并进本机 `config.yaml`（绝不覆盖已有供应商与 Bot 配置）。
 * 抑制全局 401 登出广播，避免远端 Hub 侧鉴权失败透传 401 时把当前控制台误登出。
 * @param params 包含可选 `inviteUrl`、`yamlText` 与 `signal` 的单对象入参。
 * @returns 导入结果摘要与最新连接状态。
 */
export async function importPeerSpokeConfig(params: {
  readonly inviteUrl?: string;
  readonly yamlText?: string;
  readonly signal?: AbortSignal;
}): Promise<types.ImportSpokeConfigResponse> {
  const payload: { inviteUrl?: string; yamlText?: string } = {};
  if (params.inviteUrl !== undefined) {
    payload.inviteUrl = params.inviteUrl;
  }
  if (params.yamlText !== undefined) {
    payload.yamlText = params.yamlText;
  }
  return requestJson<types.ImportSpokeConfigResponse>(
    './api/peer/spoke/import-config',
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: params.signal,
    },
    true,
  );
}

/**
 * 列出 Hub 侧登记的所有友机节点列表（GET ./api/peer/nodes）。
 * @param abortSignal 可选取消请求信号。
 * @returns 插件可用标记及节点摘要数组。
 */
export async function fetchPeerNodes(
  abortSignal?: AbortSignal,
): Promise<{ readonly available: boolean; readonly nodes: readonly types.PeerNodeSummary[] }> {
  try {
    const res = await requestJson<{ readonly ok?: boolean; readonly nodes?: readonly types.PeerNodeSummary[] }>(
      './api/peer/nodes',
      { signal: abortSignal },
      true,
    );
    let nodes: readonly types.PeerNodeSummary[] = [];
    if (Array.isArray(res.nodes)) {
      nodes = res.nodes;
    }
    return { available: true, nodes };
  } catch (err: unknown) {
    if (isPluginRouteMissingError(err)) return { available: false, nodes: [] };

    throw err;
  }
}

/**
 * 在 Hub 侧登记新的友机节点（POST ./api/peer/nodes）。
 * @param params 节点 ID、可选展示名、Worker ID 与工具白名单。
 * @returns 创建后的节点安全摘要。
 */
export async function createPeerNode(params: {
  readonly nodeId: string;
  readonly displayName?: string;
  readonly workerId?: string;
  readonly targetBotId?: string;
  readonly targetBotName?: string;
  readonly allowedTools?: readonly types.PeerToolName[];
}): Promise<types.PeerNodeSummary> {
  const res = await requestJson<{ readonly ok: boolean; readonly node: types.PeerNodeSummary }>('./api/peer/nodes', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  return res.node;
}

/**
 * 切换 Hub 侧友机节点的启停/吊销状态（POST ./api/peer/nodes/:nodeId/status）。
 * @param params 包含 `nodeId` 与 `status` 的入参。
 * @returns 更新后节点摘要。
 */
export async function updatePeerNodeStatus(params: {
  readonly nodeId: string;
  readonly status: types.PeerNodeStatus;
}): Promise<types.PeerNodeSummary> {
  const res = await requestJson<{ readonly ok: boolean; readonly node: types.PeerNodeSummary }>(
    `./api/peer/nodes/${encodeURIComponent(params.nodeId)}/status`,
    {
      method: 'POST',
      body: JSON.stringify({ status: params.status }),
    },
  );
  return res.node;
}

/**
 * 列出 Hub 侧友机邀请记录（GET ./api/peer/invites）。
 * @param abortSignal 可选取消请求信号。
 * @returns 邀请记录数组。
 */
export async function fetchPeerInvites(abortSignal?: AbortSignal): Promise<readonly types.PeerInviteRecord[]> {
  const res = await requestJson<{ readonly ok?: boolean; readonly invites?: readonly types.PeerInviteRecord[] }>(
    './api/peer/invites',
    { signal: abortSignal },
    true,
  );
  let invites: readonly types.PeerInviteRecord[] = [];
  if (Array.isArray(res.invites)) {
    invites = res.invites;
  }
  return invites;
}

/**
 * 为指定友机节点生成限时限次配置邀请链接（POST ./api/peer/invites）。
 * @param params 节点 ID、公开地址、有效期小时数与最大使用次数。
 * @returns 生成的邀请记录。
 */
export async function createPeerInvite(params: {
  readonly nodeId: string;
  readonly publicBaseUrl?: string;
  readonly targetBotId?: string;
  readonly targetBotName?: string;
  readonly ttlHours?: number;
  readonly maxUses?: number;
}): Promise<types.PeerInviteRecord> {
  const res = await requestJson<{ readonly ok: boolean; readonly invite: types.PeerInviteRecord }>(
    './api/peer/invites',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
  );
  return res.invite;
}

/**
 * 读取指定友机节点的工具调用与对话审计摘要（GET ./api/peer/nodes/:nodeId/audit）。
 * @param nodeId 目标节点 ID。
 * @param limit 返回条目数上限。
 * @returns 脱敏审计快照。
 */
export async function fetchPeerNodeAudit(nodeId: string, limit = 30): Promise<types.PeerNodeAuditSnapshot> {
  const res = await requestJson<{ readonly ok: boolean } & types.PeerNodeAuditSnapshot>(
    `./api/peer/nodes/${encodeURIComponent(nodeId)}/audit?limit=${String(limit)}`,
  );
  let toolAudits: readonly types.PeerToolAuditEntry[] = [];
  if (Array.isArray(res.toolAudits)) {
    toolAudits = res.toolAudits;
  }
  let chatFiles: readonly string[] = [];
  if (Array.isArray(res.chatFiles)) {
    chatFiles = res.chatFiles;
  }
  let recentChatLines: readonly string[] = [];
  if (Array.isArray(res.recentChatLines)) {
    recentChatLines = res.recentChatLines;
  }
  return {
    nodeId: res.nodeId,
    toolAudits,
    chatFiles,
    recentChatLines,
  };
}

/**
 * 获取可直接复制使用的 Nginx HTTPS + WebSocket 反向代理配置片段（GET ./api/peer/nginx-snippet）。
 * @param publicBaseUrl 可选 Hub 公开根地址。
 * @returns Nginx `server {}` 配置字符串。
 */
export async function fetchPeerNginxSnippet(publicBaseUrl?: string): Promise<string> {
  let route = './api/peer/nginx-snippet';
  if (publicBaseUrl !== undefined && publicBaseUrl.trim().length > 0) {
    route = `./api/peer/nginx-snippet?publicBaseUrl=${encodeURIComponent(publicBaseUrl.trim())}`;
  }
  const res = await requestJson<{ readonly ok: boolean; readonly snippet: string }>(route);
  return res.snippet ?? '';
}

/**
 * 读取「待阅回复」配置开关状态（GET ./api/ui/reply-ack/settings；旧版服务端 404 时温和降级关闭）。
 * @param abortSignal 可选取消请求信号。
 * @returns 待阅回复配置快照。
 */
export async function fetchReplyAckSettings(abortSignal?: AbortSignal): Promise<types.ReplyAckSettings> {
  try {
    const res = await requestJson<{
      readonly ok?: boolean;
      readonly enabled?: boolean;
      readonly enabledSince?: number | null;
      readonly source?: 'db' | 'config';
      readonly configDefault?: boolean;
    }>('./api/ui/reply-ack/settings', { signal: abortSignal }, true);
    let source: 'db' | 'config' = 'config';
    if (res.source === 'db') {
      source = 'db';
    }
    let enabledSince: number | null = null;
    if (typeof res.enabledSince === 'number' && Number.isFinite(res.enabledSince)) {
      enabledSince = res.enabledSince;
    }
    return {
      available: true,
      enabled: res.enabled === true,
      enabledSince,
      source,
      configDefault: res.configDefault === true,
    };
  } catch (err: unknown) {
    if (isPluginRouteMissingError(err)) {
      return {
        available: false,
        enabled: false,
        enabledSince: null,
        source: 'config',
        configDefault: false,
      };
    }
    throw err;
  }
}

/**
 * 持久化更新「待阅回复」配置开关（PUT ./api/ui/reply-ack/settings）。
 * @param params 包含 `enabled` 与可选 `enabledSince` 的更新入参。
 * @returns 更新后的生效配置快照。
 */
export async function updateReplyAckSettings(params: {
  readonly enabled: boolean;                  /** 目标开启状态 */
  readonly enabledSince?: number | null;      /** 可选起始追踪时间戳 */
}): Promise<types.ReplyAckSettings> {
  const payload: Record<string, unknown> = { enabled: params.enabled };
  if (params.enabledSince !== undefined) {
    payload.enabledSince = params.enabledSince;
  }
  const res = await requestJson<{
    readonly ok?: boolean;
    readonly enabled?: boolean;
    readonly enabledSince?: number | null;
    readonly source?: 'db' | 'config';
    readonly configDefault?: boolean;
  }>('./api/ui/reply-ack/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  let source: 'db' | 'config' = 'db';
  if (res.source === 'config') {
    source = 'config';
  }
  let enabledSince: number | null = null;
  if (typeof res.enabledSince === 'number' && Number.isFinite(res.enabledSince)) {
    enabledSince = res.enabledSince;
  }
  return {
    available: true,
    enabled: res.enabled === true,
    enabledSince,
    source,
    configDefault: res.configDefault === true,
  };
}

/**
 * 拉取全部未读 AI 回复问答对列表及可选当前会话已读引用（GET ./api/replies/unacked）。
 * @param params 查询条数上限、可选当前会话 ID 与取消信号。
 * @returns 未读回复列表与已读状态快照。
 */
export async function fetchUnackedReplies(params?: {
  readonly limit?: number;          /** 返回条数上限（默认 100） */
  readonly sessionId?: string;      /** 可选当前激活会话 ID（用于气泡已读徽章匹配） */
  readonly signal?: AbortSignal;    /** 可选取消请求信号 */
}): Promise<types.UnackedRepliesResult> {
  const search = new URLSearchParams();
  if (params?.limit !== undefined && Number.isInteger(params.limit) && params.limit > 0) {
    search.set('limit', String(params.limit));
  }
  if (params?.sessionId !== undefined && params.sessionId.trim().length > 0) {
    search.set('sessionId', params.sessionId.trim());
  }
  let route = './api/replies/unacked';
  const queryStr = search.toString();
  if (queryStr.length > 0) {
    route = `./api/replies/unacked?${queryStr}`;
  }
  try {
    const res = await requestJson<{
      readonly ok?: boolean;
      readonly enabled?: boolean;
      readonly enabledSince?: number | null;
      readonly totalCount?: number;
      readonly items?: readonly types.UnackedReplyItem[];
      readonly ackedMessageIds?: readonly string[];
      readonly sessionReplies?: readonly types.SessionReplyAckRef[];
    }>(route, { signal: params?.signal }, true);
    let enabledSince: number | null = null;
    if (typeof res.enabledSince === 'number' && Number.isFinite(res.enabledSince)) {
      enabledSince = res.enabledSince;
    }
    let items: readonly types.UnackedReplyItem[] = [];
    if (Array.isArray(res.items)) {
      items = res.items;
    }
    let ackedMessageIds: readonly string[] = [];
    if (Array.isArray(res.ackedMessageIds)) {
      ackedMessageIds = res.ackedMessageIds;
    }
    let sessionReplies: readonly types.SessionReplyAckRef[] | undefined;
    if (Array.isArray(res.sessionReplies)) {
      sessionReplies = res.sessionReplies;
    }
    let totalCount = items.length;
    if (typeof res.totalCount === 'number' && Number.isFinite(res.totalCount)) {
      totalCount = res.totalCount;
    }
    return {
      available: true,
      enabled: res.enabled === true,
      enabledSince,
      totalCount,
      items,
      ackedMessageIds,
      sessionReplies,
    };
  } catch (err: unknown) {
    if (isPluginRouteMissingError(err)) {
      return {
        available: false,
        enabled: false,
        enabledSince: null,
        totalCount: 0,
        items: [],
        ackedMessageIds: [],
      };
    }
    throw err;
  }
}

/**
 * 标记单条 AI 回复为已读或撤销已读（POST ./api/replies/:messageId/ack）。
 * @param params 消息主键 ID、目标已读态（默认 true）与可选会话 ID。
 * @returns 更新后的单条已读状态。
 */
export async function ackSingleReply(params: {
  readonly messageId: string;    /** 目标消息主键 ID */
  readonly acked?: boolean;      /** true=确认已读，false=撤销已读 */
  readonly sessionId?: string;   /** 可选所属会话 ID */
}): Promise<types.AckSingleReplyResult> {
  const body: Record<string, unknown> = { acked: params.acked !== false };
  if (params.sessionId !== undefined && params.sessionId.trim().length > 0) {
    body.sessionId = params.sessionId.trim();
  }
  const encodedId = encodeURIComponent(params.messageId.trim());
  return requestJson<types.AckSingleReplyResult>(`./api/replies/${encodedId}/ack`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * 一键批量确认全部（或指定会话/ID 列表）待阅回复为已读（POST ./api/replies/ack-all）。
 * @param params 可选会话 ID 或消息 ID 列表。
 * @returns 批量确认结果。
 */
export async function ackAllReplies(params?: {
  readonly sessionId?: string;                /** 可选仅确认指定会话 */
  readonly messageIds?: readonly string[];    /** 可选显式指定消息 ID 集合 */
}): Promise<types.AckAllRepliesResult> {
  const body: Record<string, unknown> = {};
  if (params?.sessionId !== undefined && params.sessionId.trim().length > 0) {
    body.sessionId = params.sessionId.trim();
  }
  if (params?.messageIds !== undefined && params.messageIds.length > 0) {
    body.messageIds = params.messageIds;
  }
  return requestJson<types.AckAllRepliesResult>('./api/replies/ack-all', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}
