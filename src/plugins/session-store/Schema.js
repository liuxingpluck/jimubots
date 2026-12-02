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
  workspace: sqliteCore.text('workspace').notNull(),              /** 绑定的工作区名称 */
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

/** sessions 表幂等建表 DDL（每列附对齐 SQL 中文注释，预留 ext_json 扩展列）。 */
export const SESSIONS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT    PRIMARY KEY,                    -- 20 位时间有序会话编号
  bot_id      TEXT    NOT NULL,                       -- 归属机器人 ID
  bot_name    TEXT    NOT NULL,                       -- 归属机器人展示名称
  workspace   TEXT    NOT NULL,                       -- 关联工作区名称
  kind        TEXT    NOT NULL,                       -- 会话类型（front / back）
  channel     TEXT    NOT NULL,                       -- 来源渠道标识（http / cli / feishu）
  model       TEXT    NOT NULL,                       -- 当前会话绑定的模型标识
  state       TEXT    NOT NULL,                       -- 运行状态（idle / running / done / stopped / failed）
  steps       INTEGER NOT NULL,                       -- 已推进的推理轮次数
  reply       TEXT    NOT NULL,                       -- 最近一次最终回复或中止说明
  meta_json   TEXT    NOT NULL,                       -- 序列化后的扩展元数据 JSON
  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  created_at  INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at  INTEGER NOT NULL                        -- 最近更新毫秒时间戳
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

/** 会话与消息表加速查询索引 DDL 列表。 */
export const SESSION_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions (bot_id, id DESC);',
  'CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages (session_id, seq ASC, id ASC);',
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
      parsedMeta = recordUtils.转为普通对象(decoded);
    } catch {
      // 损坏或非对象 JSON 兜底回落为空扩展字典，防止历史查询整页失败。
      parsedMeta = {};
    }
  }

  /** @type {import('../../Types.ts').SessionState} */
  let state = 'idle';
  if (
    dbRow.state === 'running'
    || dbRow.state === 'done'
    || dbRow.state === 'stopped'
    || dbRow.state === 'failed'
  ) {
    state = dbRow.state;
  }

  return {
    id: dbRow.id,                  /** 20 位会话唯一 ID */
    botId: dbRow.botId,            /** 机器人 ID */
    botName: dbRow.botName,        /** 机器人名称 */
    workspace: dbRow.workspace,    /** 绑定工作区 */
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
  if (msgRow.role === 'assistant' || msgRow.role === 'toolResult') {
    role = msgRow.role;
  }

  /** @type {import('../../Types.ts').ToolCall[] | undefined} */
  let toolCalls;
  if (msgRow.toolCallsJson.length > 0) {
    try {
      /** @type {unknown} */
      const decoded = JSON.parse(msgRow.toolCallsJson);
      if (Array.isArray(decoded) && decoded.length > 0) {
        toolCalls = /** @type {import('../../Types.ts').ToolCall[]} */ (decoded);
      }
    } catch {
      toolCalls = undefined;
    }
  }

  let toolCallId;
  if (msgRow.toolCallId.length > 0) {
    toolCallId = msgRow.toolCallId;
  }
  let isError;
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
