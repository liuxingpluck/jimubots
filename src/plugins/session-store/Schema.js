// @ts-check
/**
 * 积木 AI 默认会话与消息 Drizzle 表结构定义：
 * 示范「业务插件自己定义 Drizzle Table Schema 并交由 Store.registerTable 建表落盘」的唯一范式，
 * 每张业务表均预留 ext_json 冗余扩展列，全部主键均强制采用 20 位时间有序编号（RecordUtils.generateId20）。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionUtils from '../../utils/SessionUtils.js';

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
 * 建议英文：readMetaText
 * @param {{
 *   readonly meta: import('../../Types.ts').SessionMeta,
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
 * @returns {import('../../Types.ts').SessionState | undefined} 会话运行状态或 undefined。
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
 * @returns {import('../../Types.ts').ToolCall[] | undefined} 工具调用列表或 undefined。
 */
function parseToolCallsJson(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) return undefined;

  /** @type {import('../../Types.ts').ToolCall[] | undefined} */
  let parsedList;
  try {
    /** @type {unknown} */
    const decoded = JSON.parse(rawJson);
    if (Array.isArray(decoded) && decoded.length > 0) {
      parsedList = /** @type {import('../../Types.ts').ToolCall[]} */ (decoded);
    }
  } catch {
    parsedList = undefined;
  }
  return parsedList;
}

/**
 * 解析并规整 handled_bot_ids JSON 数组（去重保序，并兜底补入来源与当前 Bot）。
 * @param {{ readonly rawJson: unknown, readonly ensureIds: readonly string[] }} input JSON 原串与必含 Bot 列表。
 * @returns {string[]} 规整后的机器人 ID 数组。
 */
export function parseHandledBotIdsJson(input) {
  /** @type {unknown} */
  let decoded = [];
  if (typeof input.rawJson === 'string' && input.rawJson.trim().length > 0) {
    try {
      decoded = JSON.parse(input.rawJson);
    } catch {
      decoded = [];
    }
  }
  return sessionUtils.规整去重标识列表({
    rawList: decoded,
    ensureIds: input.ensureIds,
  });
}

/**
 * 转为会话摘要：将数据库查询出的 sessions 表记录行转换为 StoredSessionSummary 结构。
 * @param {typeof sessionsTable.$inferSelect} dbRow Drizzle 查询出的会话记录。
 * @returns {import('../../Types.ts').StoredSessionSummary} 规整后的会话摘要对象。
 */
export function buildSessionSummary(dbRow) {
  /** @type {import('../../Types.ts').SessionMeta} */
  let parsedMeta = {};
  if (dbRow.metaJson.length > 0) {
    try {
      /** @type {unknown} */
      const decoded = JSON.parse(dbRow.metaJson);
      parsedMeta = recordUtils.toPlainObject(decoded);
    } catch {
      parsedMeta = {};
    }
  }

  let state = parseOptionalSessionState(dbRow.state);
  if (state === undefined) state = 'idle';

  let originBotId = '';
  if (typeof dbRow.originBotId === 'string' && dbRow.originBotId.trim().length > 0) {
    originBotId = dbRow.originBotId.trim();
  }
  if (originBotId.length === 0) {
    originBotId = 读取扩展文本({ meta: parsedMeta, key: 'originBotId', fallback: dbRow.botId });
  }

  let currentBotId = '';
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

  let workspaceId = '';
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
    meta: parsedMeta,              /** 扩展元数据 */
    createdAt: dbRow.createdAt,    /** 创建时间戳 */
    updatedAt: dbRow.updatedAt,    /** 更新时间戳 */
  };
}

/**
 * 转为会话消息：将数据库查询出的 messages 表记录行还原为 SessionMessage 对象。
 * @param {typeof messagesTable.$inferSelect} msgRow Drizzle 查询出的消息记录。
 * @returns {import('../../Types.ts').SessionMessage} 还原后的结构化会话消息。
 */
export function buildSessionMessage(msgRow) {
  /** @type {'user' | 'assistant' | 'toolResult'} */
  let role = 'user';
  if (msgRow.role === 'assistant' || msgRow.role === 'toolResult') role = msgRow.role;

  const toolCalls = parseToolCallsJson(msgRow.toolCallsJson);
  let toolCallId;
  if (msgRow.toolCallId.length > 0) toolCallId = msgRow.toolCallId;
  let isError;
  if (role === 'toolResult') isError = msgRow.isError === 1;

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
 * @param {import('../../Types.ts').SessionMessage} message 结构化消息对象。
 * @returns {string} JSON 字符串。
 */
export function buildMessageExtJson(message) {
  /** @type {Record<string, unknown>} */
  const ext = {};
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) ext.toolCalls = message.toolCalls;
  if (message.toolCallId !== undefined && message.toolCallId.length > 0) ext.toolCallId = message.toolCallId;
  if (message.role === 'toolResult' || message.isError === true) ext.isError = message.isError === true;
  if (Object.keys(ext).length === 0) return '{}';

  return JSON.stringify(ext);
}

/**
 * 统一从 bot_messages 或兼容别名列（sessions JOIN messages）构建 BotChatMessage 对象。
 * @param {Record<string, unknown>} row SQL 查询结果行。
 * @returns {import('../../Types.ts').BotChatMessage} 规整后的聊天流消息记录。
 */
export function buildBotChatMessage(row) {
  /** @type {'user' | 'assistant' | 'toolResult' | 'system'} */
  let role = 'user';
  if (row.role === 'assistant' || row.role === 'toolResult' || row.role === 'system') role = row.role;

  let toolCalls = parseToolCallsJson(row.tool_calls_json);
  let toolCallId;
  const rawLegacyCallId = recordUtils.readStringField({ record: row, keys: ['tool_call_id'] });
  if (rawLegacyCallId.length > 0) toolCallId = rawLegacyCallId;
  let isError;
  if (role === 'toolResult' && row.is_error !== undefined) isError = Number(row.is_error) === 1;

  if (typeof row.ext_json === 'string' && row.ext_json.trim().length > 0) {
    try {
      /** @type {unknown} */
      const decoded = JSON.parse(row.ext_json);
      const extObj = recordUtils.toPlainObject(decoded);
      if (Array.isArray(extObj.toolCalls) && extObj.toolCalls.length > 0) {
        toolCalls = /** @type {import('../../Types.ts').ToolCall[]} */ (extObj.toolCalls);
      }
      if (typeof extObj.toolCallId === 'string' && extObj.toolCallId.length > 0) toolCallId = extObj.toolCallId;
      if (typeof extObj.isError === 'boolean') isError = extObj.isError;
    } catch {
      // 忽略损坏的 ext_json，保留基础消息展示
    }
  }

  let sessionSteps;
  if (typeof row.session_steps === 'number' && Number.isFinite(row.session_steps)) sessionSteps = row.session_steps;
  let sessionModel;
  if (typeof row.session_model === 'string' && row.session_model.trim().length > 0) {
    sessionModel = row.session_model.trim();
  }
  let content = '';
  if (typeof row.content === 'string') content = row.content;
  let createdAt = 0;
  if (typeof row.created_at === 'number' && Number.isFinite(row.created_at)) createdAt = row.created_at;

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
  };
}
