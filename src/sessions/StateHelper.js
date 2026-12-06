// @ts-check
/**
 * 积木 AI 会话状态行构造与归属维护辅助文件（紧邻 src/Sessions.js，专属 Sessions 骨架）：
 * 1. 核心职责：承接初始 SessionRow 构造、多 Bot 切换与展示名同步、外置消息内存同步、
 *    工作区编号归一化读取、LRU 缓存顺位刷新以及会话归档隐藏与标题规范化；
 * 2. 核心导出：构造初始会话行 / applySwitchCurrentBot / applyExternalSessionMessage /
 *    resolveSessionWorkspaceId / 刷新缓存顺序 / normalizeSessionTitle /
 *    applySetSessionArchived / applySetSessionTitle（全部由 src/Sessions.js 独占调用）。
 */
import * as recordUtils from '../utils/RecordUtils.js';

/** 会话目的标题最大保留字符数。 */
const MAX_SESSION_TITLE_CHARS = 30;

/**
 * 从多个候选取值中读取第一个非空字符串（去除首尾空白）。
 * 建议英文：readFirstNonEmptyText
 * @param {readonly unknown[]} candidates 候选值列表。
 * @returns {string} 命中的首个非空字符串，否则返回空串。
 */
function 读取首个非空文本(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return '';
}

/**
 * 依据 CreateSessionOptions 构建初始 SessionRow（过滤原型污染键、归一多 Bot 三列与初始状态）。
 * 调用方：由 src/Sessions.js 的 Sessions.create 在创建新会话实例时调用。
 * 建议英文：buildInitialSessionRow
 * @param {{
 *   readonly id: string,
 *   readonly options?: import('../types/Types.ts').CreateSessionOptions,
 * }} input 会话唯一 ID 与可选创建/恢复参数。
 * @returns {import('../types/Types.ts').SessionRow} 初始会话状态行快照。
 */
export function 构造初始会话行(input) {
  const id = input.id;
  const options = input.options;

  //==========================================================
  //  1. 规整初始运行态与原型安全的扩展元数据字典
  //==========================================================
  /** 归一化后的初始运行态 @type {import('../types/Types.ts').SessionState} */
  let initialState = 'idle';
  if (options !== undefined && options.seed !== undefined && options.seed.state !== undefined) {
    initialState = options.seed.state;
  }
  // 历史种子残留的 running 状态已无存活执行循环，恢复时降级为 idle 防重入死锁。
  if (initialState === 'running') {
    initialState = 'idle';
  }

  /** 原始扩展元数据输入对象 @type {Record<string, unknown> | undefined} */
  let rawMeta;
  if (options !== undefined) {
    rawMeta = options.meta;
    if (options.seed !== undefined && options.seed.meta !== undefined) {
      rawMeta = options.seed.meta;
    }
  }

  /** 过滤原型污染键后的安全元数据字典 @type {import('../types/Types.ts').SessionMeta} */
  const initialMeta = {};
  if (rawMeta !== undefined) {
    for (const [key, value] of Object.entries(rawMeta)) {
      if (recordUtils.RESERVED_PROTO_KEYS.has(key)) {
        continue;
      }
      initialMeta[key] = value;
    }
  }

  //==========================================================
  //  2. 解析会话类型、模型、步数与多 Bot 归属三列
  //==========================================================
  let sessionKind = 'front';                                                   // 会话类型标识
  if (options !== undefined && options.kind !== undefined) {
    sessionKind = options.kind;
  }
  let sessionModel = '';                                                       // 绑定模型标识
  if (options !== undefined && options.model !== undefined) {
    sessionModel = options.model;
  }
  let initialSteps = 0;                                                        // 累计执行步数
  if (options !== undefined && options.seed !== undefined && options.seed.steps !== undefined) {
    initialSteps = options.seed.steps;
  }
  let initialReply = '';                                                       // 最近一轮回复文本
  if (options !== undefined && options.seed !== undefined && options.seed.reply !== undefined) {
    initialReply = options.seed.reply;
  }

  let optOrigin;
  let optCurrent;
  let optHandled;
  let seedOrigin;
  let seedCurrent;
  let seedHandled;
  if (options !== undefined) {
    optOrigin = options.originBotId;
    optCurrent = options.currentBotId;
    optHandled = options.handledBotIds;
    if (options.seed !== undefined) {
      seedOrigin = options.seed.originBotId;
      seedCurrent = options.seed.currentBotId;
      seedHandled = options.seed.handledBotIds;
    }
  }
  const metaBotId = initialMeta.botId;
  const originBotId = 读取首个非空文本([optOrigin, seedOrigin, initialMeta.originBotId, metaBotId]);
  const currentBotId = 读取首个非空文本([optCurrent, seedCurrent, initialMeta.currentBotId, metaBotId, originBotId]);
  let rawHandled = initialMeta.handledBotIds;
  if (seedHandled !== undefined) {
    rawHandled = seedHandled;
  }
  if (optHandled !== undefined) {
    rawHandled = optHandled;
  }
  const handledBotIds = recordUtils.规整去重标识列表({
    rawList: rawHandled,
    ensureIds: [originBotId, currentBotId],
  });
  if (originBotId.length > 0) initialMeta.originBotId = originBotId;
  if (currentBotId.length > 0) initialMeta.currentBotId = currentBotId;
  if (handledBotIds.length > 0) initialMeta.handledBotIds = [...handledBotIds];

  let initialArchived = initialState === 'archived' || initialMeta.archived === true;
  if (options !== undefined && options.seed !== undefined) {
    if (options.seed.archived === true) {
      initialArchived = true;
    }
    if (options.seed.archivedAt !== undefined) {
      initialMeta.archivedAt = options.seed.archivedAt;
    }
    if (options.seed.title !== undefined) {
      initialMeta.title = options.seed.title;
    }
    if (options.seed.titleSource !== undefined) {
      initialMeta.titleSource = options.seed.titleSource;
    }
  }
  if (initialArchived) {
    initialMeta.archived = true;
  }

  /** 归一化后的初始模型思考强度档位来源值 @type {unknown} */
  let rawEffort = initialMeta.thinkingEffort;
  if (options !== undefined) {
    if (options.seed !== undefined && options.seed.thinkingEffort !== undefined) {
      rawEffort = options.seed.thinkingEffort;
    }
    if (options.thinkingEffort !== undefined) {
      rawEffort = options.thinkingEffort;
    }
  }
  initialMeta.thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });

  return {
    id,                       /** 会话唯一 ID */
    kind: sessionKind,        /** 会话类型（默认 front） */
    model: sessionModel,      /** 绑定模型标识（由配置或调用方显式指定） */
    state: initialState,      /** 归一化后的初始运行状态 */
    steps: initialSteps,      /** 累计执行步数 */
    reply: initialReply,      /** 最近一轮最终回复或终止原因 */
    originBotId,              /** 来源机器人 ID */
    currentBotId,             /** 当前处理机器人 ID */
    handledBotIds,            /** 历史处理机器人 ID 列表 */
    archived: initialArchived, /** 会话是否已归档隐藏 */
    meta: initialMeta,        /** 插件扩展元数据 */
  };
}

/**
 * 解析切换当前处理机器人时的最新展示名称（优先入参 botName，缺省经 resources.pickBot 查找，回退 botId）。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly botName?: string,
 * }} input 总线门面、目标机器人 ID 与可选显式展示名称。
 * @returns {string} 规整后的机器人展示名称。
 */
function resolveBotDisplayName(input) {
  if (typeof input.botName === 'string' && input.botName.trim().length > 0) {
    return input.botName.trim();
  }
  try {
    const picked = input.bus.CallFn({
      from: 'sessions',
      plugin: 'resources',
      fn: 'pickBot',
      args: [input.botId],
      reason: '切换当前处理机器人时同步解析最新机器人展示名称',
    });
    if (picked !== undefined && picked.name.trim().length > 0) {
      return picked.name.trim();
    }
  } catch {
    // 独立测试场景未挂载 resources 时回退使用 botId 作为展示名称。
  }
  return input.botId;
}

/**
 * 校验并执行当前处理机器人切换（更新 originBotId / currentBotId / handledBotIds 与 meta.botName）。
 * 调用方：由 src/Sessions.js 的 Session.switchCurrentBot 调用。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly row: import('../types/Types.ts').SessionRow,
 *   readonly input: import('../types/Types.ts').SwitchCurrentBotInput,
 * }} params 总线门面、目标会话状态行与切换入参。
 * @returns {boolean} 机器人归属或名称是否实际发生变化（用于决定是否广播 session/change）。
 */
export function applySwitchCurrentBot(params) {
  const { bus, row, input } = params;
  if (row.state === 'archived' || row.archived === true) {
    throw new Error(`会话 ${row.id} 已归档，禁止切换处理机器人`);
  }
  if (typeof input !== 'object' || input === null || typeof input.botId !== 'string') {
    throw new Error('切换当前处理机器人必须提供字符串类型的 botId');
  }
  const nextBotId = input.botId.trim();                                        // 规整后的目标机器人 ID
  if (nextBotId.length === 0) {
    throw new Error('切换当前处理机器人时 botId 不能为空');
  }
  if (row.originBotId.length === 0) {
    row.originBotId = nextBotId;
  }

  const nextBotName = resolveBotDisplayName({ bus, botId: nextBotId, botName: input.botName });
  const prevBotName = row.meta.botName;
  const changed = row.currentBotId !== nextBotId || prevBotName !== nextBotName;
  row.currentBotId = nextBotId;
  if (!row.handledBotIds.includes(nextBotId)) {
    row.handledBotIds.push(nextBotId);
  }
  row.meta.originBotId = row.originBotId;
  row.meta.currentBotId = row.currentBotId;
  row.meta.handledBotIds = [...row.handledBotIds];
  row.meta.botId = nextBotId;
  row.meta.botName = nextBotName;
  return changed;
}

/**
 * 将外置中继已落盘的消息与状态同步至内存会话快照（仅更新内存，不派发持久化事件防回环）。
 * 调用方：由 src/Sessions.js 的 Session.applyExternalMessage 调用。
 * @param {{
 *   readonly session: import('../types/Types.ts').SessionInstance,
 *   readonly input: import('../types/Types.ts').ExternalSessionMessageInput,
 * }} params 内存会话实例与外置消息入参。
 */
export function applyExternalSessionMessage(params) {
  const { session, input } = params;
  session.messages.push({
    role: input.role,
    text: input.text,
    timestamp: input.timestamp,
  });
  if (input.role === 'assistant') {
    session.row.reply = input.text;
  }
  if (input.state !== undefined) {
    session.row.state = input.state;
    return;
  }
  if (input.role === 'assistant') {
    session.row.state = 'done';
  }
}

/**
 * 归一化读取会话扩展元数据中的生效工作区编号（优先 workspaceId，兼容回退 workspace）。
 * 调用方：由 src/Sessions.js 的 Session.getWorkspaceId 调用。
 * @param {import('../types/Types.ts').SessionInstance} session 目标会话实例。
 * @returns {string} 归一化后的工作区编号（未绑定时返回空串）。
 */
export function resolveSessionWorkspaceId(session) {
  const rawWsId = session.读取扩展数据('workspaceId');
  if (typeof rawWsId === 'string' && rawWsId.trim().length > 0) return rawWsId.trim();

  const rawWs = session.读取扩展数据('workspace');
  if (typeof rawWs === 'string' && rawWs.trim().length > 0) return rawWs.trim();

  return '';
}

/**
 * 刷新 Map 条目的最近使用缓存顺序（删后重插移到队尾）。
 * 调用方：由 src/Sessions.js 的 Sessions.create 与 Sessions.get 调用。
 * 建议英文：refreshCacheOrder
 * @template K, V
 * @param {{ readonly map: Map<K, V>, readonly key: K, readonly value: V }} input 目标 Map 容器与键值对。
 */
export function 刷新缓存顺序(input) {
  input.map.delete(input.key);
  input.map.set(input.key, input.value);
}

/**
 * 规范化会话目的标题为单行纯文本（去除换行与首尾空白，截断至最多 30 个字符）。
 * 调用方：由本文件 applySetSessionTitle 及 session-store 调用。
 * @param {string} rawTitle 原始候选标题文本。
 * @returns {string} 规整后的单行标题文本。
 */
export function normalizeSessionTitle(rawTitle) {
  const singleLine = rawTitle.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  if (singleLine.length <= MAX_SESSION_TITLE_CHARS) return singleLine;

  return singleLine.slice(0, MAX_SESSION_TITLE_CHARS).trim();
}

/**
 * 安全探测 session-store 插件当前是否已挂载在线（纯内存模式或测试模式可能未挂载）。
 * @param {import('../Bus.ts').Bus} bus 总线显式门面实例。
 * @returns {boolean} session-store 在线返回 true，否则返回 false。
 */
function isSessionStoreOnline(bus) {
  try {
    return bus.CallFn({
      from: 'sessions',
      plugin: 'resources',
      fn: 'isPluginOnline',
      args: ['session-store'],
      reason: '更新会话归档状态或标题前检查 session-store 插件是否在线',
    });
  } catch {
    return false;
  }
}

/**
 * 校验并提取合法会话编号（复用 SAFE_SESSION_ID_RE 白名单正则）。
 * @param {unknown} rawSessionId 原始会话编号入参。
 * @returns {string} 校验通过的干净会话编号。
 */
function assertValidSessionId(rawSessionId) {
  if (typeof rawSessionId !== 'string') {
    throw new Error('sessionId 必须为字符串');
  }
  const cleanId = rawSessionId.trim();                                         // 裁剪空白后的会话编号
  if (!recordUtils.SAFE_SESSION_ID_RE.test(cleanId)) {
    throw new Error(`无效的 sessionId：${cleanId}`);
  }
  return cleanId;
}

/**
 * 从内存会话实例读取已有的标题、来源与更新时间戳快照。
 * @param {import('../types/Types.ts').SessionInstance} session 内存会话实例。
 * @returns {{
 *   readonly title: string,
 *   readonly titleSource: import('../types/Types.ts').SessionTitleSource,
 *   readonly titleUpdatedAt: number,
 * }} 内存标题快照。
 */
function readMemoryTitleState(session) {
  const rawTitle = session.读取扩展数据('title');
  let title = '';                                                              // 规整后的现有标题文本
  if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
    title = normalizeSessionTitle(rawTitle);
  }
  const rawSource = session.读取扩展数据('titleSource');
  /** 现有标题来源标记 @type {import('../types/Types.ts').SessionTitleSource} */
  let titleSource = '';
  if (title.length > 0 && (rawSource === 'auto' || rawSource === 'manual')) {
    titleSource = rawSource;
  }
  const rawUpdatedAt = session.读取扩展数据('titleUpdatedAt');
  let titleUpdatedAt = 0;                                                      // 现有标题更新时间戳
  if (typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0) {
    titleUpdatedAt = rawUpdatedAt;
  }
  return { title, titleSource, titleUpdatedAt };
}

/**
 * 将已确认生效的标题、来源与更新时间同步写入内存会话扩展字段。
 * @param {{
 *   readonly session: import('../types/Types.ts').SessionInstance,
 *   readonly title: string,
 *   readonly titleSource: import('../types/Types.ts').SessionTitleSource,
 *   readonly titleUpdatedAt: number,
 * }} input 会话实例与已生效标题字段。
 */
function syncMemoryTitleState(input) {
  input.session.写入扩展数据({ key: 'title', value: input.title });
  input.session.写入扩展数据({ key: 'titleSource', value: input.titleSource });
  input.session.写入扩展数据({ key: 'titleUpdatedAt', value: input.titleUpdatedAt });
}

/**
 * 设置会话归档隐藏或恢复状态：校验参数、停止在途运行会话、经 sessionStore 落盘并更新内存缓存。
 * 调用方：由 src/Sessions.js 的 Sessions.setArchived 方法调用。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly memSession: import('../types/Types.ts').SessionInstance | undefined,
 *   readonly input: import('../types/Types.ts').SetSessionArchivedInput,
 * }} params 总线门面、可选内存会话实例与归档设置入参。
 * @returns {Promise<import('../types/Types.ts').SetSessionArchivedResult>} 归档状态与时间戳回执。
 */
export async function applySetSessionArchived(params) {

  //==========================================================
  //  1. 校验 sessionId 与 archived 布尔参数并计算归档时间戳
  //==========================================================
  const { bus, memSession, input } = params;
  if (!recordUtils.isPlainObject(input)) {
    throw new Error('设置会话归档状态入参必须为对象');
  }
  const sessionId = assertValidSessionId(input.sessionId);
  if (typeof input.archived !== 'boolean') {
    throw new Error('archived 必须为布尔值');
  }
  let archivedAt = 0;                                                          // 归档毫秒时间戳（恢复为 0）
  if (input.archived) {
    archivedAt = Date.now();
  }

  //==========================================================
  //  2. 若待归档会话仍在运行则先中止，并驱动 session-store 持久化落盘
  //==========================================================
  if (memSession !== undefined && input.archived && memSession.row.state === 'running') {
    memSession.stop('会话已归档隐藏');
  }

  /** 最终确认的归档回执 @type {import('../types/Types.ts').SetSessionArchivedResult} */
  let result = { sessionId, archived: input.archived, archivedAt };
  const storeOnline = isSessionStoreOnline(bus);
  if (storeOnline) {
    result = await bus.CallFn({
      from: 'sessions',
      plugin: 'sessionStore',
      fn: 'updateSessionArchiveState',
      args: [{ sessionId, archived: input.archived, archivedAt }],
      reason: '更新会话归档隐藏状态并持久化写入 sessions.ext_json',
    });
  }
  if (!storeOnline && memSession === undefined) {
    throw new Error(`会话不存在：${sessionId}`);
  }

  //==========================================================
  //  3. 同步更新内存 LRU 缓存实例的 archived 与扩展字段
  //==========================================================
  if (memSession !== undefined) {
    memSession.row.archived = result.archived;
    if (!result.archived && memSession.row.state === 'archived') {
      memSession.row.state = 'stopped';
    }
    memSession.写入扩展数据({ key: 'archived', value: result.archived });
    memSession.写入扩展数据({ key: 'archivedAt', value: result.archivedAt });
  }
  return result;
}

/**
 * 设置会话简短目的标题：规范化文本、保护手动标题不被自动覆盖、同步内存并经 sessionStore 落盘。
 * 调用方：由 src/Sessions.js 的 Sessions.setTitle 方法调用。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly memSession: import('../types/Types.ts').SessionInstance | undefined,
 *   readonly input: import('../types/Types.ts').SetSessionTitleInput,
 * }} params 总线门面、可选内存会话实例与标题设置入参。
 * @returns {Promise<import('../types/Types.ts').SetSessionTitleResult>} 生效后的标题、来源与更新时间戳。
 */
export async function applySetSessionTitle(params) {

  //==========================================================
  //  1. 校验入参、规范化单行标题并校验自动/手动覆盖优先级
  //==========================================================
  const { bus, memSession, input } = params;
  if (!recordUtils.isPlainObject(input)) {
    throw new Error('设置会话标题入参必须为对象');
  }
  const sessionId = assertValidSessionId(input.sessionId);
  if (typeof input.title !== 'string') {
    throw new Error('title 必须为字符串');
  }
  if (input.source !== 'auto' && input.source !== 'manual') {
    throw new Error('source 必须为 auto 或 manual');
  }

  const normalizedTitle = normalizeSessionTitle(input.title);                  // 单行纯文本标题（<=30 字）
  if (memSession !== undefined) {
    const memState = readMemoryTitleState(memSession);
    if (input.source === 'auto' && memState.titleSource === 'manual' && memState.title.length > 0) {
      return {
        sessionId,
        title: memState.title,
        titleSource: 'manual',
        titleUpdatedAt: memState.titleUpdatedAt,
      };
    }
    if (input.source === 'auto' && normalizedTitle.length === 0) {
      return {
        sessionId,
        title: memState.title,
        titleSource: memState.titleSource,
        titleUpdatedAt: memState.titleUpdatedAt,
      };
    }
  }

  let nextTitle = normalizedTitle;                                             // 最终写入标题文本
  /** 最终写入标题来源标记 @type {import('../types/Types.ts').SessionTitleSource} */
  let nextSource = input.source;
  let nextUpdatedAt = Date.now();                                              // 标题更新毫秒时间戳
  if (input.source === 'manual' && normalizedTitle.length === 0) {
    nextTitle = '';
    nextSource = '';
    nextUpdatedAt = 0;
  }

  //==========================================================
  //  2. 驱动 session-store 落盘并同步回写内存缓存实例
  //==========================================================
  if (isSessionStoreOnline(bus)) {
    const persisted = await bus.CallFn({
      from: 'sessions',
      plugin: 'sessionStore',
      fn: 'updateSessionTitle',
      args: [{ sessionId, title: nextTitle, source: input.source, updatedAt: nextUpdatedAt }],
      reason: '更新会话目的标题并持久化写入 sessions.ext_json',
    });
    if (memSession !== undefined) {
      syncMemoryTitleState({
        session: memSession,
        title: persisted.title,
        titleSource: persisted.titleSource,
        titleUpdatedAt: persisted.titleUpdatedAt,
      });
    }
    return persisted;
  }

  if (memSession === undefined) {
    throw new Error(`会话不存在：${sessionId}`);
  }
  syncMemoryTitleState({
    session: memSession,
    title: nextTitle,
    titleSource: nextSource,
    titleUpdatedAt: nextUpdatedAt,
  });
  return {
    sessionId,
    title: nextTitle,
    titleSource: nextSource,
    titleUpdatedAt: nextUpdatedAt,
  };
}
