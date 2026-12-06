// @ts-check
/**
 * 积木 AI 默认会话与消息 Drizzle 表结构定义：
 * 示范「业务插件自己定义 Drizzle Table Schema 并交由 Store.registerTable 建表落盘」的唯一范式，
 * 每张业务表均预留 ext_json 冗余扩展列，全部主键均强制采用 20 位时间有序编号（RecordUtils.generateId20）。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 会话元数据表（主键为 20 位时间有序会话编号）。 */
export const sessionsTable = sqliteCore.sqliteTable('sessions', {
  id: sqliteCore.text('id').primaryKey(),                         /** 20 位时间有序会话唯一编号 */
  botId: sqliteCore.text('bot_id').notNull(),                     /** 关联机器人配置 ID */
  botName: sqliteCore.text('bot_name').notNull(),                 /** 关联机器人显示名称 */
  originBotId: sqliteCore.text('origin_bot_id').notNull().default(''),      /** 来源机器人 ID */
  currentBotId: sqliteCore.text('current_bot_id').notNull().default(''),    /** 当前处理机器人 ID */
  handledBotIds: sqliteCore.text('handled_bot_ids').notNull().default('[]'), /** 历史处理机器人 ID JSON 数组 */
  workspace: sqliteCore.text('workspace').notNull(),              /** 绑定的工作区名称 */
  workspaceId: sqliteCore.text('workspace_id').notNull().default(''),        /** 关联工作区编号 */
  kind: sqliteCore.text('kind').notNull(),                        /** 会话类型（front / work） */
  channel: sqliteCore.text('channel').notNull(),                  /** 会话来源渠道（cli / http / feishu） */
  model: sqliteCore.text('model').notNull(),                      /** 使用的模型标识（provider/model） */
  state: sqliteCore.text('state').notNull(),                      /** 当前运行状态 */
  steps: sqliteCore.integer('steps').notNull(),                   /** 已累计模型推理步数 */
  reply: sqliteCore.text('reply').notNull(),                      /** 最近一轮回复文本 */
  metaJson: sqliteCore.text('meta_json').notNull(),               /** 扩展元数据 JSON 字符串 */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),   /** 预留扩展字段 JSON，未知新字段先落此列 */
  createdAt: sqliteCore.integer('created_at').notNull(),          /** 会话创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),          /** 会话最近更新毫秒时间戳 */
});

/** 会话消息流水表（主键为 20 位时间有序消息编号，按 sessionId + seq 递增还原）。 */
export const messagesTable = sqliteCore.sqliteTable('messages', {
  id: sqliteCore.text('id').primaryKey(),                         /** 20 位时间有序消息唯一编号 */
  sessionId: sqliteCore.text('session_id').notNull(),             /** 所属会话 ID */
  seq: sqliteCore.integer('seq').notNull(),                       /** 会话内单调递增消息序号 */
  role: sqliteCore.text('role').notNull(),                        /** 发送角色（user / assistant / toolResult） */
  text: sqliteCore.text('text').notNull(),                        /** 消息正文或工具输出文本 */
  toolCallsJson: sqliteCore.text('tool_calls_json').notNull(),    /** 序列化工具调用数组 JSON */
  toolCallId: sqliteCore.text('tool_call_id').notNull(),          /** 工具结果关联的调用 ID */
  isError: sqliteCore.integer('is_error').notNull(),              /** 是否表示工具报错（0/1） */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),   /** 预留扩展字段 JSON，未知新字段先落此列 */
  timestamp: sqliteCore.integer('timestamp').notNull(),           /** 消息写入毫秒时间戳 */
});

/** 机器人统一连续聊天消息表（主键为 20 位时间有序消息 ID）。 */
export const botMessagesTable = sqliteCore.sqliteTable('bot_messages', {
  id: sqliteCore.text('id').primaryKey(),                         /** 20 位时间有序聊天消息 ID */
  botId: sqliteCore.text('bot_id').notNull(),                     /** 所属机器人 ID */
  sessionId: sqliteCore.text('session_id').notNull().default(''), /** 关联执行的 20 位并发会话 ID */
  sender: sqliteCore.text('sender').notNull().default('user'),    /** 发言人标识 */
  role: sqliteCore.text('role').notNull(),                        /** 消息角色（user / assistant / toolResult / system） */
  channel: sqliteCore.text('channel').notNull().default('web'),   /** 来源渠道（web / feishu / cli） */
  content: sqliteCore.text('content').notNull().default(''),      /** 消息正文内容 */
  createdAt: sqliteCore.integer('created_at').notNull(),          /** 毫秒时间戳 */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),   /** 预留扩展字段 JSON */
});

/** sessions 表幂等建表 DDL（每列附对齐 SQL 中文注释，预留 ext_json 扩展列）。 */
export const SESSIONS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT    PRIMARY KEY,                    -- 20 位时间有序会话编号
  bot_id          TEXT    NOT NULL,                       -- 归属机器人 ID
  bot_name        TEXT    NOT NULL,                       -- 归属机器人展示名称
  origin_bot_id   TEXT    NOT NULL DEFAULT '',            -- 发起本会话的来源机器人 ID
  current_bot_id  TEXT    NOT NULL DEFAULT '',            -- 当前正在处理本会话的机器人 ID
  handled_bot_ids TEXT    NOT NULL DEFAULT '[]',          -- 历史处理过的机器人 ID 数组 JSON（去重保序）
  workspace       TEXT    NOT NULL,                       -- 关联工作区名称
  workspace_id    TEXT    NOT NULL DEFAULT '',            -- 关联工作区编号（兼容老库 meta_json.workspace）
  kind            TEXT    NOT NULL,                       -- 会话类型（front / work）
  channel         TEXT    NOT NULL,                       -- 来源渠道标识（http / cli / feishu）
  model           TEXT    NOT NULL,                       -- 当前会话绑定的模型标识
  state           TEXT    NOT NULL,                       -- 运行状态（idle / running / done / stopped / failed / archived）
  steps           INTEGER NOT NULL,                       -- 已推进的推理轮次数
  reply           TEXT    NOT NULL,                       -- 最近一次最终回复或中止说明
  meta_json       TEXT    NOT NULL,                       -- 序列化后的扩展元数据 JSON
  ext_json        TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  created_at      INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at      INTEGER NOT NULL                        -- 最近更新毫秒时间戳
);`.trim();

/** messages 表幂等建表 DDL（每列附对齐 SQL 中文注释，预留 ext_json 扩展列）。 */
export const MESSAGES_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  id              TEXT    PRIMARY KEY,                -- 20 位时间有序消息编号
  session_id      TEXT    NOT NULL,                   -- 所属会话编号
  seq             INTEGER NOT NULL,                   -- 会话内从 0 递增的消息序号
  role            TEXT    NOT NULL,                   -- 角色（user / assistant / toolResult）
  text            TEXT    NOT NULL,                   -- 消息正文或工具输出文本
  tool_calls_json TEXT    NOT NULL,                   -- 序列化工具调用数组 JSON
  tool_call_id    TEXT    NOT NULL,                   -- 工具结果关联的调用 ID
  is_error        INTEGER NOT NULL,                   -- 是否表示工具报错（0/1）
  ext_json        TEXT    NOT NULL DEFAULT '{}',      -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  timestamp       INTEGER NOT NULL                    -- 消息写入毫秒时间戳
);`.trim();

/** bot_messages 表幂等建表 DDL（每列附对齐 SQL 中文注释，预留 ext_json 扩展列）。 */
export const BOT_MESSAGES_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS bot_messages (
  id           TEXT    PRIMARY KEY,                    -- 20 位时间有序聊天消息 ID
  bot_id       TEXT    NOT NULL,                       -- 所属机器人 ID
  session_id   TEXT    NOT NULL DEFAULT '',            -- 关联执行的 20 位并发会话 ID
  sender       TEXT    NOT NULL DEFAULT 'user',        -- 发言人标识（如 user / assistant / 渠道发言人）
  role         TEXT    NOT NULL,                       -- 消息角色（user / assistant / toolResult / system）
  channel      TEXT    NOT NULL DEFAULT 'web',         -- 来源渠道（web / feishu / cli）
  content      TEXT    NOT NULL DEFAULT '',            -- 消息正文内容
  created_at   INTEGER NOT NULL,                       -- 毫秒时间戳
  ext_json     TEXT    NOT NULL DEFAULT '{}'           -- 预留扩展字段 JSON（如 toolCalls / toolCallId 等）
);`.trim();

/** 会话与消息表加速查询索引 DDL 列表。 */
export const SESSION_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions (bot_id, id DESC);',
  'CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages (session_id, seq ASC, id ASC);',
  'CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_created ON bot_messages(bot_id, created_at DESC, id DESC);',
];

/**
 * 读取扩展文本：从会话扩展字典中安全读取字符串字段。
 * 调用方：本文件 buildSessionSummary、formatSessionWriteSummary 以及 session-store/WriteHelper.js。
 * 建议英文：readMetaText
 * @param {{
 *   readonly meta: import('../../types/Types.ts').SessionMeta,
 *   readonly key: string,
 *   readonly fallback: string,
 * }} input 会话扩展元数据、字段键名与缺省兜底文本。
 * @returns {string} 提取到的非空字符串或兜底值。
 */
export function 读取扩展文本(input) {
  const value = input.meta[input.key];
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();

  return input.fallback;
}

/**
 * 解析关联会话状态文本为联合枚举（未知值返回 undefined）。
 * @param {unknown} rawState 原始状态值。
 * @returns {import('../../types/Types.ts').SessionState | undefined} 会话运行状态或 undefined。
 */
function parseOptionalSessionState(rawState) {
  if (
    rawState === 'idle'
    || rawState === 'running'
    || rawState === 'done'
    || rawState === 'stopped'
    || rawState === 'failed'
    || rawState === 'archived'
  ) {
    return rawState;
  }
  return undefined;
}

/**
 * 安全解析 JSON 字符串为 ToolCall 数组。
 * @param {unknown} rawJson JSON 字符串。
 * @returns {import('../../types/Types.ts').ToolCall[] | undefined} 工具调用列表或 undefined。
 */
function parseToolCallsJson(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) return undefined;

  /** 解析出的工具调用数组（损坏或空数组时为 undefined） @type {import('../../types/Types.ts').ToolCall[] | undefined} */
  let parsedList;
  try {
    /** JSON.parse 返回的原始未知值 @type {unknown} */
    const decoded = JSON.parse(rawJson);
    if (Array.isArray(decoded) && decoded.length > 0) {
      parsedList = /** @type {import('../../types/Types.ts').ToolCall[]} */ (decoded);
    }
  } catch {
    parsedList = undefined;
  }
  return parsedList;
}

/**
 * 解析并规整 handled_bot_ids JSON 数组（去重保序，并兜底补入来源与当前 Bot）。
 * 调用方：本文件 buildSessionSummary 及 src/plugins/session-store/SessionMapCore.js。
 * @param {{ readonly rawJson: unknown, readonly ensureIds: readonly string[] }} input JSON 原串与必含 Bot 列表。
 * @returns {string[]} 规整后的机器人 ID 数组。
 */
export function parseHandledBotIdsJson(input) {
  /** 反序列化后的原始机器人 ID 列表 @type {unknown} */
  let decoded = [];
  if (typeof input.rawJson === 'string' && input.rawJson.trim().length > 0) {
    try {
      decoded = JSON.parse(input.rawJson);
    } catch {
      decoded = [];
    }
  }
  return recordUtils.规整去重标识列表({
    rawList: decoded,
    ensureIds: input.ensureIds,
  });
}

/**
 * 安全反序列化 sessions.ext_json 为普通键值对象（损坏或历史缺列回退为空对象）。
 * 调用方：本文件 parseSessionExtState 及 src/plugins/session-store/WriteHelper.js。
 * @param {unknown} rawExtJson 原始 ext_json 字段值。
 * @returns {Record<string, unknown>} 规整后的扩展字段键值字典。
 */
export function parseExtJsonObject(rawExtJson) {
  if (typeof rawExtJson !== 'string' || rawExtJson.trim().length === 0) return {};

  try {
    /** JSON.parse 解码出的原始未知对象 @type {unknown} */
    const decoded = JSON.parse(rawExtJson);
    return recordUtils.toPlainObject(decoded);
  } catch {
    return {};
  }
}

/**
 * 从扩展字段中安全解析合法二维地图坐标点。
 * @param {unknown} rawPos 原始坐标字段值。
 * @returns {import('../../types/Types.ts').MapNodePosition | undefined} 规整坐标或 undefined。
 */
export function parseMapNodePosition(rawPos) {
  if (!recordUtils.isPlainObject(rawPos)) return undefined;

  const x = rawPos.x;
  const y = rawPos.y;
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    return { x: Math.round(x), y: Math.round(y) };
  }
  return undefined;
}

/**
 * 从 sessions.ext_json 与 state 统一解析标题、标题来源、归档状态、备注、划掉状态与 AI 坐标。
 * 调用方：本文件 buildSessionSummary、MapQueryHelper.js 与 WorkspaceStatsHelper.js。
 * @param {{ readonly rawExtJson: unknown, readonly rawState: unknown }} input 原始 ext_json 与 state 列值。
 * @returns {{
 *   readonly title?: string,
 *   readonly titleSource?: 'auto' | 'manual',
 *   readonly titleUpdatedAt?: number,
 *   readonly note?: string,
 *   readonly struck: boolean,
 *   readonly struckReason?: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 *   readonly archived: boolean,
 *   readonly archivedAt?: number,
 *   readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 *   readonly hasThinkingEffort: boolean,
 * }} 规整后的会话扩展快照。
 */
export function parseSessionExtState(input) {
  const ext = parseExtJsonObject(input.rawExtJson);                             // 反序列化后的 ext_json 字典
  let title;                                                                   // 规范化后的简短目的标题
  if (typeof ext.title === 'string' && ext.title.trim().length > 0) {
    title = ext.title.trim();
  }
  /** 合法标题来源标记 @type {'auto' | 'manual' | undefined} */
  let titleSource;
  if (title !== undefined && (ext.titleSource === 'auto' || ext.titleSource === 'manual')) {
    titleSource = ext.titleSource;
  }
  let titleUpdatedAt;                                                          // 标题更新毫秒时间戳
  if (typeof ext.titleUpdatedAt === 'number' && Number.isFinite(ext.titleUpdatedAt) && ext.titleUpdatedAt > 0) {
    titleUpdatedAt = ext.titleUpdatedAt;
  }

  let note;                                                                    // 地图节点备注说明
  if (typeof ext.note === 'string' && ext.note.trim().length > 0) {
    note = ext.note.trim();
  }
  const struck = ext.struck === true;                                          // 地图节点划掉删除线状态
  let struckReason;                                                            // 地图节点划掉原因
  if (struck && typeof ext.struckReason === 'string' && ext.struckReason.trim().length > 0) {
    struckReason = ext.struckReason.trim();
  }
  const aiPosition = parseMapNodePosition(ext.aiPosition);                     // AI 决策分配的地图坐标

  const archived = ext.archived === true || input.rawState === 'archived';
  let archivedAt;                                                              // 归档隐藏毫秒时间戳
  if (archived && typeof ext.archivedAt === 'number' && Number.isFinite(ext.archivedAt) && ext.archivedAt > 0) {
    archivedAt = ext.archivedAt;
  }
  const hasThinkingEffort = typeof ext.thinkingEffort === 'string' && ext.thinkingEffort.trim().length > 0;
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: ext.thinkingEffort });

  return {
    title,
    titleSource,
    titleUpdatedAt,
    note,
    struck,
    struckReason,
    aiPosition,
    archived,
    archivedAt,
    thinkingEffort,
    hasThinkingEffort,
  };
}

/**
 * 转为会话摘要：将数据库查询出的 sessions 表记录行转换为 StoredSessionSummary 结构。
 * 调用方：由 src/plugins/session-store/Index.js 的 listRecentSessions 与 getSessionDetail 调用。
 * @param {typeof sessionsTable.$inferSelect} dbRow Drizzle 查询出的会话记录。
 * @returns {import('../../types/Types.ts').StoredSessionSummary} 规整后的会话摘要对象。
 */
export function buildSessionSummary(dbRow) {

  //==========================================================
  //  1. 反序列化扩展元数据并规整会话运行状态
  //==========================================================
  /** 反序列化后的会话扩展元数据对象 @type {import('../../types/Types.ts').SessionMeta} */
  let parsedMeta = {};
  if (dbRow.metaJson.length > 0) {
    try {
      /** JSON.parse 产出的原始元数据值 @type {unknown} */
      const decoded = JSON.parse(dbRow.metaJson);
      parsedMeta = recordUtils.toPlainObject(decoded);
    } catch {
      parsedMeta = {};
    }
  }

  let state = parseOptionalSessionState(dbRow.state);                          // 规整后的会话运行状态枚举
  if (state === undefined) {
    state = 'idle';
  }

  //==========================================================
  //  2. 兼容老库解析多 Bot 归属三列与工作区标识
  //==========================================================
  let originBotId = '';                                                        // 来源机器人 ID
  if (typeof dbRow.originBotId === 'string' && dbRow.originBotId.trim().length > 0) {
    originBotId = dbRow.originBotId.trim();
  }
  if (originBotId.length === 0) {
    originBotId = 读取扩展文本({ meta: parsedMeta, key: 'originBotId', fallback: dbRow.botId });
  }

  let currentBotId = '';                                                       // 当前处理机器人 ID
  if (typeof dbRow.currentBotId === 'string' && dbRow.currentBotId.trim().length > 0) {
    currentBotId = dbRow.currentBotId.trim();
  }
  if (currentBotId.length === 0) {
    currentBotId = 读取扩展文本({ meta: parsedMeta, key: 'currentBotId', fallback: dbRow.botId });
  }

  const handledBotIds = parseHandledBotIdsJson({
    rawJson: dbRow.handledBotIds,
    ensureIds: [originBotId, currentBotId, dbRow.botId],
  });

  let workspaceId = '';                                                        // 关联工作区唯一标识
  if (typeof dbRow.workspaceId === 'string' && dbRow.workspaceId.trim().length > 0) {
    workspaceId = dbRow.workspaceId.trim();
  }
  if (workspaceId.length === 0) {
    workspaceId = 读取扩展文本({ meta: parsedMeta, key: 'workspaceId', fallback: '' });
  }
  if (workspaceId.length === 0) {
    workspaceId = 读取扩展文本({ meta: parsedMeta, key: 'workspace', fallback: '' });
  }
  if (workspaceId.length === 0 && typeof dbRow.workspace === 'string' && dbRow.workspace.trim().length > 0) {
    workspaceId = dbRow.workspace.trim();
  }
  const extState = parseSessionExtState({ rawExtJson: dbRow.extJson, rawState: dbRow.state });
  let thinkingEffort = extState.thinkingEffort;
  if (!extState.hasThinkingEffort && Object.hasOwn(parsedMeta, 'thinkingEffort')) {
    thinkingEffort = recordUtils.normalizeThinkingEffort({ value: parsedMeta.thinkingEffort });
  }

  return {
    id: dbRow.id,                  /** 20 位会话唯一 ID */
    botId: dbRow.botId,            /** 机器人 ID */
    botName: dbRow.botName,        /** 机器人名称 */
    originBotId,                   /** 来源机器人 ID */
    currentBotId,                  /** 当前处理机器人 ID */
    handledBotIds,                 /** 历史处理机器人 ID 列表 */
    workspace: dbRow.workspace,    /** 绑定工作区 */
    workspaceId,                   /** 关联工作区编号 */
    kind: dbRow.kind,              /** 会话类型 */
    channel: dbRow.channel,        /** 来源渠道 */
    model: dbRow.model,            /** 模型标识 */
    state,                         /** 会话状态 */
    steps: dbRow.steps,            /** 累计步数 */
    reply: dbRow.reply,            /** 最近回复摘要 */
    title: extState.title,                   /** 可选会话简短目的标题 */
    titleSource: extState.titleSource,       /** 可选标题来源标记 */
    note: extState.note,                     /** 可选地图节点备注 */
    struck: extState.struck,                 /** 可选地图节点划掉状态 */
    struckReason: extState.struckReason,     /** 可选地图节点划掉原因 */
    aiPosition: extState.aiPosition,         /** 可选 AI 决策地图坐标 */
    archived: extState.archived,             /** 会话是否已归档隐藏 */
    archivedAt: extState.archivedAt, /** 可选归档隐藏时间戳 */
    thinkingEffort,                  /** 模型思考强度档位 */
    meta: parsedMeta,              /** 扩展元数据 */
    createdAt: dbRow.createdAt,    /** 创建时间戳 */
    updatedAt: dbRow.updatedAt,    /** 更新时间戳 */
  };
}

/**
 * 转为会话消息：将数据库查询出的 messages 表记录行还原为 SessionMessage 对象。
 * 调用方：由 src/plugins/session-store/Index.js 的 getSessionMessages 调用。
 * @param {typeof messagesTable.$inferSelect} msgRow Drizzle 查询出的消息记录。
 * @returns {import('../../types/Types.ts').SessionMessage} 还原后的结构化会话消息。
 */
export function buildSessionMessage(msgRow) {
  /** 规范化后的会话消息发送角色 @type {'user' | 'assistant' | 'toolResult'} */
  let role = 'user';
  if (msgRow.role === 'assistant' || msgRow.role === 'toolResult') {
    role = msgRow.role;
  }

  const toolCalls = parseToolCallsJson(msgRow.toolCallsJson);                  // 解析后的助手工具调用数组
  let toolCallId;                                                              // 关联工具调用 ID（非空时赋值）
  if (msgRow.toolCallId.length > 0) {
    toolCallId = msgRow.toolCallId;
  }
  let isError;                                                                 // 工具执行是否失败标记
  if (role === 'toolResult') {
    isError = msgRow.isError === 1;
  }

  return {
    role,                        /** 消息发送角色 */
    text: msgRow.text,           /** 消息正文 */
    toolCalls,                   /** 可选工具调用数组 */
    toolCallId,                  /** 可选关联工具调用 ID */
    isError,                     /** 可选工具失败标识 */
    timestamp: msgRow.timestamp, /** 消息时间戳 */
  };
}

/**
 * 规整机器人聊天记录来源渠道名称（将内部 http/app 映射为 web）。
 * 调用方：本文件 buildBotChatMessage、WriteHelper.js 与 MessageQueryHelper.js。
 * @param {string} rawChannel 原始渠道字符串。
 * @returns {string} 规整后的渠道标识（web / feishu / cli 等）。
 */
export function normalizeBotChannel(rawChannel) {
  const clean = rawChannel.trim();
  if (clean.length === 0 || clean === 'http' || clean === 'app') return 'web';

  return clean;
}

/**
 * 将消息扩展字段（toolCalls / toolCallId / isError）序列化为 bot_messages.ext_json。
 * 调用方：由 src/plugins/session-store/WriteHelper.js 与 MessageQueryHelper.js 调用。
 * @param {import('../../types/Types.ts').SessionMessage} message 结构化消息对象。
 * @returns {string} JSON 字符串。
 */
export function buildMessageExtJson(message) {
  /** 待序列化存入 bot_messages.ext_json 的扩展字段字典 @type {Record<string, unknown>} */
  const ext = {};
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    ext.toolCalls = message.toolCalls;
  }
  if (message.toolCallId !== undefined && message.toolCallId.length > 0) {
    ext.toolCallId = message.toolCallId;
  }
  if (message.role === 'toolResult' || message.isError === true) {
    ext.isError = message.isError === true;
  }
  if (Object.keys(ext).length === 0) return '{}';

  return JSON.stringify(ext);
}

/**
 * 统一从 bot_messages 或兼容别名列（sessions JOIN messages）构建 BotChatMessage 对象。
 * 调用方：由 src/plugins/session-store/MessageQueryHelper.js 的 分页查询Bot消息 调用。
 * @param {Record<string, unknown>} row SQL 查询结果行。
 * @returns {import('../../types/Types.ts').BotChatMessage} 规整后的聊天流消息记录。
 */
export function buildBotChatMessage(row) {

  //==========================================================
  //  1. 规整角色并从老列与 ext_json 提取工具调用元数据
  //==========================================================
  /** 规范化后的聊天流消息角色 @type {'user' | 'assistant' | 'toolResult' | 'system'} */
  let role = 'user';
  if (row.role === 'assistant' || row.role === 'toolResult' || row.role === 'system') {
    role = row.role;
  }

  let toolCalls = parseToolCallsJson(row.tool_calls_json);                     // 可选工具调用数组
  let toolCallId;                                                              // 可选工具结果关联 ID
  const rawLegacyCallId = recordUtils.readStringField({ record: row, keys: ['tool_call_id'] });
  if (rawLegacyCallId.length > 0) {
    toolCallId = rawLegacyCallId;
  }
  let isError;                                                                 // 可选工具失败标识
  if (role === 'toolResult' && row.is_error !== undefined) {
    isError = Number(row.is_error) === 1;
  }

  if (typeof row.ext_json === 'string' && row.ext_json.trim().length > 0) {
    try {
      /** JSON.parse 返回的原始 ext_json 值 @type {unknown} */
      const decoded = JSON.parse(row.ext_json);
      const extObj = recordUtils.toPlainObject(decoded);
      if (Array.isArray(extObj.toolCalls) && extObj.toolCalls.length > 0) {
        toolCalls = /** @type {import('../../types/Types.ts').ToolCall[]} */ (extObj.toolCalls);
      }
      if (typeof extObj.toolCallId === 'string' && extObj.toolCallId.length > 0) {
        toolCallId = extObj.toolCallId;
      }
      if (typeof extObj.isError === 'boolean') {
        isError = extObj.isError;
      }
    } catch {
      // 忽略损坏的 ext_json，保留基础消息展示
    }
  }

  //==========================================================
  //  2. 提取关联会话运行快照与正文时间戳并组装标准返回对象
  //==========================================================
  let sessionSteps;                                                            // 关联会话累计推理步数
  if (typeof row.session_steps === 'number' && Number.isFinite(row.session_steps)) {
    sessionSteps = row.session_steps;
  }
  let sessionModel;                                                            // 关联会话模型标识
  if (typeof row.session_model === 'string' && row.session_model.trim().length > 0) {
    sessionModel = row.session_model.trim();
  }
  let content = '';                                                            // 消息正文内容
  if (typeof row.content === 'string') {
    content = row.content;
  }
  let createdAt = 0;                                                           // 毫秒创建时间
  if (typeof row.created_at === 'number' && Number.isFinite(row.created_at)) {
    createdAt = row.created_at;
  }
  const sessionExt = parseExtJsonObject(row.session_ext_json);
  const sessionMeta = parseExtJsonObject(row.session_meta_json);
  let rawEffort = sessionExt.thinkingEffort;
  if (typeof rawEffort !== 'string' || rawEffort.trim().length === 0) {
    rawEffort = sessionMeta.thinkingEffort;
  }
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });

  return {
    id: recordUtils.readStringField({ record: row, keys: ['id'] }),
    botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
    sessionId: recordUtils.readStringField({ record: row, keys: ['session_id'] }),
    sender: recordUtils.readStringField({ record: row, keys: ['sender'] }),
    role,
    channel: normalizeBotChannel(recordUtils.readStringField({ record: row, keys: ['channel'] })),
    content,
    createdAt,
    toolCalls,
    toolCallId,
    isError,
    sessionState: parseOptionalSessionState(row.session_state),
    sessionSteps,
    sessionModel,
    thinkingEffort,
  };
}

export { formatMessageWriteSummary, formatSessionWriteSummary } from './SessionExtWriteHelper.js';
