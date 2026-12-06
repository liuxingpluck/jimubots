// @ts-check
/**
 * 积木 AI 会话扩展列更新与落盘轨迹格式化辅助工具（归属 session-store 插件目录）：
 * 1. 核心职责：承接 sessions.ext_json 的归档/标题/地图节点元信息更新，以及写入日志单行轨迹摘要格式化；
 * 2. 拆出原因：保持 Schema.js 与 WriteHelper.js 远低于 600 行体量红线；
 * 3. 核心导出：updateSessionArchiveStateInDb / updateSessionTitleInDb / updateSessionMapMetaInDb /
 *    formatSessionWriteSummary / formatMessageWriteSummary（由 Schema.js 与 WriteHelper.js 重导出或调用）。
 */
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionSchema from './Schema.js';

/** 会话目的标题最大保留字符数。 */
const MAX_TITLE_CHARS = 30;

/** 消息落库轨迹摘要正文最大保留字符数。 */
const MAX_MESSAGE_TRACE_CHARS = 40;

//==========================================================
//  1. 会话主行按需补写辅助
//==========================================================

/**
 * 按主键读取 sessions 行；若尚未首次落盘且内存会话实例在线，则先经回调幂等补写主行再返回。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 *   readonly ensureSaved: (session: import('../../types/Types.ts').SessionInstance) => void,
 * }} input Drizzle 实例、会话编号、可选内存会话实例及补写主行回调。
 * @returns {typeof sessionSchema.sessionsTable.$inferSelect} 已落盘的 sessions 主表行。
 */
function loadOrEnsureSessionRow(input) {
  const sessionsTbl = sessionSchema.sessionsTable;                             // sessions 表 Drizzle Schema
  let existingRow = input.db
    .select()
    .from(sessionsTbl)
    .where(drizzle.eq(sessionsTbl.id, input.sessionId))
    .get();
  if (existingRow === undefined && input.memSession !== undefined) {
    input.ensureSaved(input.memSession);
    existingRow = input.db
      .select()
      .from(sessionsTbl)
      .where(drizzle.eq(sessionsTbl.id, input.sessionId))
      .get();
  }
  if (existingRow === undefined) {
    throw new Error(`会话不存在：${input.sessionId}`);
  }
  return existingRow;
}

//==========================================================
//  2. sessions.ext_json 归档、标题与地图元信息局部持久化
//==========================================================

/**
 * 持久化更新指定会话的归档隐藏标记与时间戳（写入 sessions.ext_json，零新表零改表）。
 * 调用方：由 src/plugins/session-store/Index.js 经 WriteHelper.js 调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly archived: boolean,
 *   readonly archivedAt: number,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 *   readonly ensureSaved: (session: import('../../types/Types.ts').SessionInstance) => void,
 * }} input Drizzle 实例、归档更新入参、可选内存会话与补写回调。
 * @returns {import('../../types/Types.ts').SetSessionArchivedResult} 更新后的归档状态与时间戳。
 */
export function updateSessionArchiveStateInDb(input) {
  const sessionsTbl = sessionSchema.sessionsTable;                             // sessions 表 Drizzle Schema
  const existingRow = loadOrEnsureSessionRow({
    db: input.db,
    sessionId: input.sessionId,
    memSession: input.memSession,
    ensureSaved: input.ensureSaved,
  });

  const ext = sessionSchema.parseExtJsonObject(existingRow.extJson);           // 合并前的扩展字段字典
  ext.archived = input.archived;
  ext.archivedAt = input.archivedAt;

  let nextState = existingRow.state;                                           // 更新后的运行状态文本
  if (input.archived && existingRow.state === 'running') {
    nextState = 'stopped';
  }
  if (!input.archived && existingRow.state === 'archived') {
    nextState = 'stopped';
  }

  input.db
    .update(sessionsTbl)
    .set({
      state: nextState,
      extJson: JSON.stringify(ext),
      updatedAt: Date.now(),
    })
    .where(drizzle.eq(sessionsTbl.id, input.sessionId))
    .run();

  return {
    sessionId: input.sessionId,
    archived: input.archived,
    archivedAt: input.archivedAt,
  };
}

/**
 * 持久化更新指定会话的简短目的标题与来源（auto 绝不覆盖已有非空 manual 标题）。
 * 调用方：由 src/plugins/session-store/Index.js 经 WriteHelper.js 调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly title: string,
 *   readonly source: 'auto' | 'manual',
 *   readonly updatedAt: number,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 *   readonly ensureSaved: (session: import('../../types/Types.ts').SessionInstance) => void,
 * }} input Drizzle 实例、标题更新入参、可选内存会话与补写回调。
 * @returns {import('../../types/Types.ts').SetSessionTitleResult} 生效后的标题、来源与更新时间戳。
 */
export function updateSessionTitleInDb(input) {
  const sessionsTbl = sessionSchema.sessionsTable;                             // sessions 表 Drizzle Schema
  const existingRow = loadOrEnsureSessionRow({
    db: input.db,
    sessionId: input.sessionId,
    memSession: input.memSession,
    ensureSaved: input.ensureSaved,
  });

  const ext = sessionSchema.parseExtJsonObject(existingRow.extJson);           // 合并前的扩展字段字典
  let existingTitle = '';                                                      // 库内已存在的标题文本
  if (typeof ext.title === 'string' && ext.title.trim().length > 0) {
    existingTitle = ext.title.trim();
  }
  /** 库内已存在的标题来源标记 @type {import('../../types/Types.ts').SessionTitleSource} */
  let existingSource = '';
  if (existingTitle.length > 0 && (ext.titleSource === 'auto' || ext.titleSource === 'manual')) {
    existingSource = ext.titleSource;
  }
  let existingUpdatedAt = 0;                                                   // 库内已有标题更新时间戳
  if (typeof ext.titleUpdatedAt === 'number' && Number.isFinite(ext.titleUpdatedAt) && ext.titleUpdatedAt > 0) {
    existingUpdatedAt = ext.titleUpdatedAt;
  }

  if (input.source === 'auto' && existingSource === 'manual' && existingTitle.length > 0) {
    return {
      sessionId: input.sessionId,
      title: existingTitle,
      titleSource: 'manual',
      titleUpdatedAt: existingUpdatedAt,
    };
  }

  const normalized = input.title.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  const cleanTitle = normalized.slice(0, MAX_TITLE_CHARS).trim();              // 规范化且截断 ≤30 字标题
  if (input.source === 'auto' && cleanTitle.length === 0) {
    return {
      sessionId: input.sessionId,
      title: existingTitle,
      titleSource: existingSource,
      titleUpdatedAt: existingUpdatedAt,
    };
  }

  let nextTitle = cleanTitle;                                                  // 最终落盘标题文本
  /** 最终落盘标题来源标记 @type {import('../../types/Types.ts').SessionTitleSource} */
  let nextSource = input.source;
  let nextUpdatedAt = input.updatedAt;                                         // 最终落盘标题时间戳
  if (input.source === 'manual' && cleanTitle.length === 0) {
    nextTitle = '';
    nextSource = '';
    nextUpdatedAt = 0;
  }

  ext.title = nextTitle;
  ext.titleSource = nextSource;
  ext.titleUpdatedAt = nextUpdatedAt;
  input.db
    .update(sessionsTbl)
    .set({
      extJson: JSON.stringify(ext),
      updatedAt: Date.now(),
    })
    .where(drizzle.eq(sessionsTbl.id, input.sessionId))
    .run();

  return {
    sessionId: input.sessionId,
    title: nextTitle,
    titleSource: nextSource,
    titleUpdatedAt: nextUpdatedAt,
  };
}

/**
 * 持久化更新指定会话地图节点的编辑与划掉删除线元信息（标题、备注、划掉状态与 AI 指定坐标）。
 * 调用方：由 src/plugins/session-store/Index.js 经 WriteHelper.js 调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly title?: string,
 *   readonly note?: string,
 *   readonly struck?: boolean,
 *   readonly struckReason?: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 *   readonly ensureSaved: (session: import('../../types/Types.ts').SessionInstance) => void,
 * }} input Drizzle 实例与待局部合并更新的地图节点字段。
 * @returns {import('../../types/Types.ts').UpdateSessionMapMetaResult} 生效后的节点元信息快照。
 */
export function updateSessionMapMetaInDb(input) {
  const sessionsTbl = sessionSchema.sessionsTable;                             // sessions 表 Drizzle Schema
  const existingRow = loadOrEnsureSessionRow({
    db: input.db,
    sessionId: input.sessionId,
    memSession: input.memSession,
    ensureSaved: input.ensureSaved,
  });
  const ext = sessionSchema.parseExtJsonObject(existingRow.extJson);           // 合并前的扩展字段字典

  if (typeof input.title === 'string') {
    const cleanTitle = input.title.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim().slice(0, 30);
    ext.title = cleanTitle;
    if (cleanTitle.length > 0) {
      ext.titleSource = 'manual';
      ext.titleUpdatedAt = Date.now();
    }
    if (cleanTitle.length === 0) {
      ext.titleSource = '';
      ext.titleUpdatedAt = 0;
    }
    if (input.memSession !== undefined) {
      input.memSession.写入扩展数据({ key: 'title', value: cleanTitle });
      input.memSession.写入扩展数据({ key: 'titleSource', value: ext.titleSource });
    }
  }

  if (typeof input.note === 'string') {
    const cleanNote = input.note.trim().slice(0, 400);
    ext.note = cleanNote;
    if (input.memSession !== undefined) {
      input.memSession.写入扩展数据({ key: 'note', value: cleanNote });
    }
  }

  if (typeof input.struck === 'boolean') {
    ext.struck = input.struck;
    if (input.memSession !== undefined) {
      input.memSession.写入扩展数据({ key: 'struck', value: input.struck });
    }
    if (!input.struck) {
      delete ext.struckReason;
      if (input.memSession !== undefined) {
        input.memSession.写入扩展数据({ key: 'struckReason', value: undefined });
      }
    }
  }

  if (typeof input.struckReason === 'string' && ext.struck === true) {
    const cleanReason = input.struckReason.trim().slice(0, 120);
    ext.struckReason = cleanReason;
    if (input.memSession !== undefined) {
      input.memSession.写入扩展数据({ key: 'struckReason', value: cleanReason });
    }
  }

  const parsedPos = sessionSchema.parseMapNodePosition(input.aiPosition);
  if (parsedPos !== undefined) {
    ext.aiPosition = parsedPos;
    if (input.memSession !== undefined) {
      input.memSession.写入扩展数据({ key: 'aiPosition', value: parsedPos });
    }
  }

  input.db
    .update(sessionsTbl)
    .set({
      extJson: JSON.stringify(ext),
      updatedAt: Date.now(),
    })
    .where(drizzle.eq(sessionsTbl.id, input.sessionId))
    .run();

  const merged = sessionSchema.parseSessionExtState({
    rawExtJson: JSON.stringify(ext),
    rawState: existingRow.state,
  });
  return {
    sessionId: input.sessionId,
    title: merged.title,
    titleSource: merged.titleSource,
    note: merged.note,
    struck: merged.struck,
    struckReason: merged.struckReason,
    aiPosition: merged.aiPosition,
  };
}

//==========================================================
//  3. 会话与消息落库单行轨迹摘要格式化
//==========================================================

/**
 * 格式化会话落库单行轨迹摘要，展示写入 sessions 表的状态、步数、模型与工作区。
 * 调用方：src/plugins/session-store/Index.js 的 session/change 监听回调（onSessionChange）。
 * @param {import('../../types/Types.ts').SessionInstance} session 内存会话实例。
 * @returns {string} 极简中文落库摘要字符串。
 */
export function formatSessionWriteSummary(session) {
  const row = session.row;                                           // 当前会话核心状态行
  let workspace = session.getWorkspaceId();                          // 当前生效的工作区标识
  if (workspace.length === 0) {
    workspace = 'default';
  }
  return `sessions表入队更新 state=${row.state} steps=${String(row.steps)} model=${row.model} workspace=${workspace}`;
}

/**
 * 格式化消息落库单行轨迹摘要，剥离潜在密钥凭证并截断正文至 40 字。
 * 调用方：src/plugins/session-store/Index.js 的 session/new-message 监听回调（onNewMessage）。
 * @param {import('../../types/Types.ts').SessionMessage} message 新增的结构化会话消息。
 * @returns {string} 极简中文消息落库摘要字符串。
 */
export function formatMessageWriteSummary(message) {
  const scrubbed = recordUtils.scrubSecretText({ text: message.text });        // 脱敏后的消息正文
  const preview = recordUtils.clipSingleLine({ text: scrubbed, maxChars: MAX_MESSAGE_TRACE_CHARS });

  let toolSuffix = '';                                               // 可选工具调用数量后缀
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    toolSuffix = ` tools=${String(message.toolCalls.length)}`;
  }
  return `messages表入队写入 role=${message.role} text="${preview}"${toolSuffix}`;
}
