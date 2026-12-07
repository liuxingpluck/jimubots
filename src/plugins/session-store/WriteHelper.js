// @ts-check
/**
 * 积木 AI 会话持久化写入辅助工具（归属 session-store 插件目录）：
 * 1. 核心职责：承接 sessions 表 upsert、messages 与 bot_messages 双写、外置中继正式落盘、
 *    会话归档/标题持久化更新与按天归档；
 * 2. 拆出原因：从 session-store/Index.js 低耦合拆出纯 Drizzle 落库写入逻辑，确保两文件舒展可读；
 * 3. 核心导出：saveSessionRow / writeSessionAndMessage / writeExternalMessage /
 *    updateSessionArchiveStateInDb / updateSessionTitleInDb（均由 session-store/Index.js 调用）。
 */
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as botChatArchive from './ChatArchive.js';
import * as extWriteHelper from './SessionExtWriteHelper.js';
import * as sessionSchema from './Schema.js';

/**
 * 同步会话行：更新或插入 sessions 表当前状态快照与多 Bot 归属三列。
 * 调用方：由 src/plugins/session-store/Index.js 的 onSessionChange 及本文件 writeSessionAndMessage 调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 * }} input 共享 Drizzle 实例与内存会话实例。
 */
export function saveSessionRow(input) {

  //==========================================================
  //  1. 从会话扩展元数据中提取机器人、工作区与渠道归属字段
  //==========================================================
  const nowMs = Date.now();                                                    // 本次落库更新毫秒时间戳
  const row = input.session.row;                                               // 内存会话状态主行
  const botId = sessionSchema.读取扩展文本({ meta: row.meta, key: 'botId', fallback: 'default' });
  const botName = sessionSchema.读取扩展文本({ meta: row.meta, key: 'botName', fallback: botId });
  let workspaceId = input.session.getWorkspaceId();                            // 归一化生效工作区编号
  if (workspaceId.length === 0) {
    workspaceId = 'default';
  }
  const workspace = sessionSchema.读取扩展文本({ meta: row.meta, key: 'workspace', fallback: workspaceId });
  const channel = sessionSchema.读取扩展文本({ meta: row.meta, key: 'channel', fallback: 'app' });
  const originBotId = row.originBotId;                                         // 来源机器人 ID
  const currentBotId = row.currentBotId;                                       // 当前处理机器人 ID
  const handledBotIds = JSON.stringify(row.handledBotIds);                     // 历史处理机器人 JSON 数组
  const metaJson = JSON.stringify(row.meta);                                   // 序列化会话扩展元数据
  /** 仅首次插入时初始化的 sessions.ext_json 扩展字典 @type {Record<string, unknown>} */
  const initialExt = {};
  if (row.archived === true || row.meta.archived === true) {
    initialExt.archived = true;
  }
  if (typeof row.meta.archivedAt === 'number' && Number.isFinite(row.meta.archivedAt) && row.meta.archivedAt > 0) {
    initialExt.archivedAt = row.meta.archivedAt;
  }
  if (typeof row.meta.title === 'string' && row.meta.title.trim().length > 0) {
    initialExt.title = row.meta.title.trim();
  }
  if (row.meta.titleSource === 'auto' || row.meta.titleSource === 'manual') {
    initialExt.titleSource = row.meta.titleSource;
  }
  const hasMetaThinkingEffort = Object.hasOwn(row.meta, 'thinkingEffort');
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: row.meta.thinkingEffort });
  initialExt.thinkingEffort = thinkingEffort;
  let finalExtJson = JSON.stringify(initialExt);                               // 最终写入 sessions.ext_json 文本
  const existingRow = input.db
    .select({ extJson: sessionSchema.sessionsTable.extJson })
    .from(sessionSchema.sessionsTable)
    .where(drizzle.eq(sessionSchema.sessionsTable.id, row.id))
    .get();
  if (existingRow !== undefined) {
    const mergedExt = sessionSchema.parseExtJsonObject(existingRow.extJson);
    if (hasMetaThinkingEffort || typeof mergedExt.thinkingEffort !== 'string') {
      mergedExt.thinkingEffort = thinkingEffort;
    }
    finalExtJson = JSON.stringify(mergedExt);
  }

  //==========================================================
  //  2. 执行 sessions 表幂等写入（主键冲突时原地刷新状态与步数）
  //==========================================================
  input.db
    .insert(sessionSchema.sessionsTable)
    .values({
      id: row.id,
      botId,
      botName,
      originBotId,
      currentBotId,
      handledBotIds,
      workspace,
      workspaceId,
      kind: row.kind,
      channel,
      model: row.model,
      state: row.state,
      steps: row.steps,
      reply: row.reply,
      metaJson,
      extJson: finalExtJson,
      createdAt: nowMs,
      updatedAt: nowMs,
    })
    .onConflictDoUpdate({
      target: sessionSchema.sessionsTable.id,
      set: {
        botId,
        botName,
        originBotId,
        currentBotId,
        handledBotIds,
        workspace,
        workspaceId,
        model: row.model,
        state: row.state,
        steps: row.steps,
        reply: row.reply,
        metaJson,
        extJson: finalExtJson,
        updatedAt: nowMs,
      },
    })
    .run();
}

/**
 * 写入会话与消息：先同步会话主行，再向 messages 与 bot_messages 双写 20 位有序记录并追加按天归档。
 * 调用方：由 src/plugins/session-store/Index.js 的 onNewMessage 串行写队列任务调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly chatArchive: import('./ChatArchive.js').BotChatArchive,
 *   readonly config?: import('../../types/Types.ts').ConfigSnapshot,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly message: import('../../types/Types.ts').SessionMessage,
 *   readonly seq: number,
 * }} input Drizzle 实例、归档器、可选配置、会话实例、新增消息与递增序号。
 * @returns {void} 无返回值。
 */
export function writeSessionAndMessage(input) {

  //==========================================================
  //  1. 同步会话主行并向 messages 表写入结构化消息流水
  //==========================================================
  saveSessionRow({ db: input.db, session: input.session });

  const message = input.message;                                               // 本次待落盘的结构化消息
  const messageId = recordUtils.generateId20(new Date(message.timestamp));     // 20 位时间有序消息主键
  let toolCallsJson = '';                                                      // 序列化工具调用数组 JSON
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    toolCallsJson = JSON.stringify(message.toolCalls);
  }
  let toolCallId = '';                                                         // 工具结果关联调用 ID
  if (message.toolCallId !== undefined) {
    toolCallId = message.toolCallId;
  }
  let isErrorFlag = 0;                                                         // 工具失败布尔标记（0/1）
  if (message.isError === true) {
    isErrorFlag = 1;
  }

  input.db
    .insert(sessionSchema.messagesTable)
    .values({
      id: messageId,
      sessionId: input.session.row.id,
      seq: input.seq,
      role: message.role,
      text: message.text,
      toolCallsJson,
      toolCallId,
      isError: isErrorFlag,
      timestamp: message.timestamp,
    })
    .run();

  //==========================================================
  //  2. 双写 bot_messages 连续聊天流并触发 channels/ 按天归档（定时静默会话不刷聊天流）
  //==========================================================
  const meta = input.session.row.meta;
  const botId = sessionSchema.读取扩展文本({ meta, key: 'botId', fallback: 'default' });
  const rawChannel = sessionSchema.读取扩展文本({ meta, key: 'channel', fallback: 'web' });
  const channel = sessionSchema.normalizeBotChannel(rawChannel);               // 规整后的来源渠道标识
  const isSilent = meta.silent === true || rawChannel === 'scheduler';         // 定时静默后台会话标记
  const workspaceId = input.session.getWorkspaceId();                          // 归属工作区编号
  const metaSender = sessionSchema.读取扩展文本({ meta, key: 'sender', fallback: '' });
  const metaChatId = sessionSchema.读取扩展文本({ meta, key: 'chatId', fallback: '' });
  const explicitPersonTag = sessionSchema.读取扩展文本({ meta, key: 'personTag', fallback: '' });
  const isOwnerFlag = meta.isOwner === true;
  let sender = String(message.role);                                           // 聊天流展示发言人标识
  if (message.role === 'user') {
    sender = metaSender.length > 0 ? metaSender : 'user';
  }
  const personTag = botChatArchive.resolvePersonTag({
    config: input.config,
    sender: metaSender,
    chatId: metaChatId,
    isOwner: isOwnerFlag,
    personTag: explicitPersonTag,
  });

  if (!isSilent) {
    const extJson = sessionSchema.buildMessageExtJson(message);                // 序列化工具调用扩展列 JSON
    input.db
      .insert(sessionSchema.botMessagesTable)
      .values({
        id: messageId,
        botId,
        sessionId: input.session.row.id,
        sender,
        role: message.role,
        channel,
        content: message.text,
        createdAt: message.timestamp,
        extJson,
      })
      .run();
  }

  input.chatArchive.archiveMessage({
    botId,
    sessionId: input.session.row.id,
    channel: isSilent ? 'scheduler' : rawChannel,
    personTag,
    workspaceId,
    silent: isSilent,
    message,
  });
}

/**
 * 外置中继正式写入单条用户入站或助手回复（同步落盘 sessions、messages、bot_messages 与按天归档）。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.recordExternalMessage 在串行队列中调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly chatArchive: import('./ChatArchive.js').BotChatArchive,
 *   readonly sessionId: string,
 *   readonly botId: string,
 *   readonly botName: string,
 *   readonly workspaceId: string,
 *   readonly channel: string,
 *   readonly model: string,
 *   readonly role: 'user' | 'assistant',
 *   readonly text: string,
 *   readonly targetState: import('../../types/Types.ts').SessionState,
 *   readonly seq: number,
 *   readonly nowMs: number,
 * }} input 已归一化的外置消息落盘参数包。
 * @returns {string} 本次生成并落盘的 20 位有序消息编号。
 */
export function writeExternalMessage(input) {

  //==========================================================
  //  1. 幂等创建或刷新 sessions 主表行（助手回复同步刷新终态与回复摘要）
  //==========================================================
  const sessionsTbl = sessionSchema.sessionsTable;                             // sessions 表 Drizzle Schema
  const metaJson = JSON.stringify({
    botId: input.botId,
    botName: input.botName,
    workspace: input.workspaceId,
    workspaceId: input.workspaceId,
    channel: input.channel,
    relay: true,
  });
  let initialReply = '';                                                       // 新建会话行时的初始回复文本
  if (input.role === 'assistant') {
    initialReply = input.text;
  }

  input.db
    .insert(sessionsTbl)
    .values({
      id: input.sessionId,
      botId: input.botId,
      botName: input.botName,
      originBotId: input.botId,
      currentBotId: input.botId,
      handledBotIds: JSON.stringify([input.botId]),
      workspace: input.workspaceId,
      workspaceId: input.workspaceId,
      kind: 'front',
      channel: input.channel,
      model: input.model,
      state: input.targetState,
      steps: 0,
      reply: initialReply,
      metaJson,
      createdAt: input.nowMs,
      updatedAt: input.nowMs,
    })
    .onConflictDoNothing({ target: sessionsTbl.id })
    .run();

  if (input.role === 'assistant') {
    input.db
      .update(sessionsTbl)
      .set({
        state: input.targetState,
        reply: input.text,
        updatedAt: input.nowMs,
      })
      .where(drizzle.eq(sessionsTbl.id, input.sessionId))
      .run();
  }
  if (input.role === 'user') {
    input.db
      .update(sessionsTbl)
      .set({
        state: input.targetState,
        updatedAt: input.nowMs,
      })
      .where(drizzle.eq(sessionsTbl.id, input.sessionId))
      .run();
  }

  //==========================================================
  //  2. 同步双写 messages 与 bot_messages 并追加按天 Markdown 归档
  //==========================================================
  const messageId = recordUtils.generateId20(new Date(input.nowMs));           // 20 位时间有序消息主键
  input.db
    .insert(sessionSchema.messagesTable)
    .values({
      id: messageId,
      sessionId: input.sessionId,
      seq: input.seq,
      role: input.role,
      text: input.text,
      toolCallsJson: '',
      toolCallId: '',
      isError: 0,
      timestamp: input.nowMs,
    })
    .run();

  const normalizedChannel = sessionSchema.normalizeBotChannel(input.channel);  // 归一化后的渠道标识
  input.db
    .insert(sessionSchema.botMessagesTable)
    .values({
      id: messageId,
      botId: input.botId,
      sessionId: input.sessionId,
      sender: input.role,
      role: input.role,
      channel: normalizedChannel,
      content: input.text,
      createdAt: input.nowMs,
      extJson: '{}',
    })
    .run();

  input.chatArchive.archiveMessage({
    botId: input.botId,
    sessionId: input.sessionId,
    channel: normalizedChannel,
    message: {
      role: input.role,
      text: input.text,
      timestamp: input.nowMs,
    },
  });
  return messageId;
}

/**
 * 持久化更新指定会话的归档隐藏标记与时间戳（委派 SessionExtWriteHelper）。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly archived: boolean,
 *   readonly archivedAt: number,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 * }} input Drizzle 实例、归档更新入参与可选内存会话实例。
 * @returns {import('../../types/Types.ts').SetSessionArchivedResult} 更新后的归档状态与时间戳。
 */
export function updateSessionArchiveStateInDb(input) {
  return extWriteHelper.updateSessionArchiveStateInDb({
    ...input,
    ensureSaved: (session) => saveSessionRow({ db: input.db, session }),
  });
}

/**
 * 持久化更新指定会话的简短目的标题与来源（委派 SessionExtWriteHelper）。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly title: string,
 *   readonly source: 'auto' | 'manual',
 *   readonly updatedAt: number,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 * }} input Drizzle 实例、标题更新入参与可选内存会话实例。
 * @returns {import('../../types/Types.ts').SetSessionTitleResult} 生效后的标题、来源与更新时间戳。
 */
export function updateSessionTitleInDb(input) {
  return extWriteHelper.updateSessionTitleInDb({
    ...input,
    ensureSaved: (session) => saveSessionRow({ db: input.db, session }),
  });
}

/**
 * 持久化更新指定会话地图节点的编辑与划掉删除线元信息（委派 SessionExtWriteHelper）。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly title?: string,
 *   readonly note?: string,
 *   readonly struck?: boolean,
 *   readonly struckReason?: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 * }} input Drizzle 实例与待局部合并更新的地图节点字段。
 * @returns {import('../../types/Types.ts').UpdateSessionMapMetaResult} 生效后的节点元信息快照。
 */
export function updateSessionMapMetaInDb(input) {
  return extWriteHelper.updateSessionMapMetaInDb({
    ...input,
    ensureSaved: (session) => saveSessionRow({ db: input.db, session }),
  });
}
