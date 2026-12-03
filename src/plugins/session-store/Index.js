// @ts-check
/**
 * 积木 AI 默认会话持久化插件（Cordis Service: sessionStore，模块名 session-store）：
 * 自持 Schema.js 表定义并调用 Store.registerTable 建表，
 * 经 Bus 监听 session/new-message 与 session/change 自动通过 Drizzle 落盘，并提供最近会话与消息读取接口。
 */
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as botChatArchive from './ChatArchive.js';
import * as sessionSchema from './Schema.js';

/** 默认查询最近会话条数上限。 */
const DEFAULT_RECENT_LIMIT = 100;

/** 默认查询机器人连续聊天流消息条数上限。 */
const DEFAULT_BOT_MESSAGES_LIMIT = 200;

/** Cordis 会话持久化服务：自动同步内存会话与消息至 SQLite 并暴露历史查询接口。 */
export class SessionStore extends cordis.Service {
  static inject = ['store', 'sessions', 'resources'];  /** 声明前置依赖 store、sessions 与 resources 服务 */

  /**
   * 模块自声明能力清单：声明监听事件与外部渠道查询最近会话及消息的方法白名单。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'session-store',                                                       /** 模块唯一名称 */
    serviceKey: 'sessionStore',                                                  /** 挂载到 Cordis 的服务键名 */
    summary: '注册 sessions/messages/bot_messages 表并落盘聊天记录与按天归档',    /** 模块核心职责 */
    inject: ['store', 'sessions', 'resources'],                                  /** 依赖 store、sessions 与 resources */
    emits: [],                                                                   /** 不发出新事件 */
    listens: [
      { event: 'session/new-message', handler: 'onNewMessage', description: '增量写入新消息、机器人聊天流与按天归档' },
      { event: 'session/change', handler: 'onSessionChange', description: '同步会话状态迁移至数据库' },
    ],                                                                           /** 监听事件清单 */
    exports: [
      { name: 'listRecentSessions', kind: 'method', description: '列出最近会话：按 20 位时间 ID 倒序查询最近会话' },
      { name: 'getSessionDetail', kind: 'method', description: '读取会话详情：读取指定会话元数据及历史消息' },
      { name: 'getSessionMessages', kind: 'method', description: '读取会话消息：读取指定会话按时间排列的消息' },
      { name: 'listBotMessages', kind: 'method', description: '查询机器人聊天流：按时间升序返回统一聊天记录' },
    ],                                                                           /** 对外服务成员白名单 */
  };

  /**
   * 初始化会话持久化插件：向 Store 注册业务表，读取 Drizzle db 并挂载事件监听。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'sessionStore');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;
    /** @private @readonly @type {Map<string, Promise<void>>} */
    this.writeTailBySession = new Map();
    /** @private @readonly @type {Set<Promise<void>>} */
    this.inFlightWrites = new Set();
    /** @private @readonly @type {Map<string, number>} */
    this.nextSeqBySession = new Map();
    /** @private @type {boolean} */
    this.disposed = false;

    this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'registerTable',
      args: [
        {
          plugin: 'session-store',
          name: 'sessions',
          createSql: sessionSchema.SESSIONS_CREATE_SQL,
          indexes: [sessionSchema.SESSION_INDEXES_SQL[0]],
        },
      ],
      reason: '初始化：注册 sessions 主数据表',
    });
    this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'registerTable',
      args: [
        {
          plugin: 'session-store',
          name: 'messages',
          createSql: sessionSchema.MESSAGES_CREATE_SQL,
          indexes: [sessionSchema.SESSION_INDEXES_SQL[1]],
        },
      ],
      reason: '初始化：注册 messages 消息流水表',
    });
    this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'registerTable',
      args: [
        {
          plugin: 'session-store',
          name: 'bot_messages',
          createSql: sessionSchema.BOT_MESSAGES_CREATE_SQL,
          indexes: [sessionSchema.SESSION_INDEXES_SQL[2]],
        },
      ],
      reason: '初始化：注册 bot_messages 机器人统一聊天消息表',
    });

    const botsRootDir = this.bus.callFn({
      from: 'session-store',
      plugin: 'resources',
      fn: 'getRuntimeDir',
      args: ['bots'],
      reason: '初始化：确保机器人按天聊天归档根目录 bots 存在',
    });
    /** @private @readonly @type {botChatArchive.BotChatArchive} */
    this.chatArchive = new botChatArchive.BotChatArchive({ rootDir: botsRootDir });

    /** @private @readonly @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase} */
    this.db = this.bus.readVal({
      from: 'session-store',
      plugin: 'store',
      key: 'db',
      reason: '初始化：获取共享 Drizzle ORM 实例进行强类型会话落盘与查询',
    });
    // 启动时收敛上次进程异常退出残留的 running 状态，防止前端刷新后永久等待不会到达的 done 帧。
    this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'runSql',
      args: [
        {
          sql: "UPDATE sessions SET state = 'stopped', "
            + "reply = CASE WHEN reply = '' THEN '上次服务重启前未完成' ELSE reply END "
            + "WHERE state = 'running'",
        },
      ],
      reason: '初始化：收敛历史遗留 running 会话为 stopped 防止前端永久挂起',
    });

    this.bus.on({
      module: 'session-store',
      event: 'session/new-message',
      handlerName: 'onNewMessage',
      reason: '会话追加消息时自动通过 Drizzle 持久化到 SQLite',
      handler: (payload) => {
        const sessionId = payload.session.row.id;
        this.enqueueSessionWrite({
          sessionId,
          taskFn: () => {
            const nextSeq = this.分配下条序号({ sessionId });
            this.writeSessionAndMessage({
              session: payload.session,
              message: payload.message,
              seq: nextSeq,
            });
          },
        });
      },
    });
    this.bus.on({
      module: 'session-store',
      event: 'session/change',
      handlerName: 'onSessionChange',
      reason: '会话状态切换时自动同步最新状态、步数与回复到 SQLite',
      handler: (payload) => {
        this.enqueueSessionWrite({
          sessionId: payload.session.row.id,
          taskFn: () => {
            this.saveSessionRow(payload.session);
          },
        });
      },
    });

    const archiveRef = this.chatArchive;
    this.ctx.effect(() => {
      return async () => {
        this.disposed = true;
        await this.等待全部落盘();
        await archiveRef.close();
      };
    });
  }

  /**
   * 列出最近会话：按 20 位时间有序编号倒序列出最近会话摘要（默认最多 100 条）。
   * @param {import('../../Types.ts').SessionListQuery} [query] 可选机器人过滤与条数限制。
   * @returns {Promise<import('../../Types.ts').StoredSessionSummary[]>} 持久化会话摘要列表。
   */
  async listRecentSessions(query = {}) {
    await this.等待全部落盘();

    let maxRows = DEFAULT_RECENT_LIMIT;
    if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0) {
      maxRows = Math.min(query.limit, 500);
    }

    const baseQuery = this.db.select().from(sessionSchema.sessionsTable);
    let rows = /** @type {Array<typeof sessionSchema.sessionsTable.$inferSelect>} */ ([]);
    if (query.botId !== undefined && query.botId.trim().length > 0) {
      const cleanBotId = query.botId.trim();
      rows = baseQuery
        .where(drizzle.eq(sessionSchema.sessionsTable.botId, cleanBotId))
        .orderBy(drizzle.desc(sessionSchema.sessionsTable.id))
        .limit(maxRows)
        .all();
    }
    if (query.botId === undefined || query.botId.trim().length === 0) {
      rows = baseQuery
        .orderBy(drizzle.desc(sessionSchema.sessionsTable.id))
        .limit(maxRows)
        .all();
    }

    /** @type {import('../../Types.ts').StoredSessionSummary[]} */
    const result = [];
    for (const row of rows) {
      result.push(sessionSchema.buildSessionSummary(row));
    }
    return result;
  }

  /**
   * 读取会话详情：按会话 ID 查询持久化详情与全部历史消息轨迹。
   * @param {import('../../Types.ts').SessionDetailQuery} query 包含 20 位会话唯一编号的查询对象。
   * @returns {Promise<import('../../Types.ts').StoredSessionDetail | undefined>} 会话完整详情或 undefined。
   */
  async getSessionDetail(query) {
    await this.等待全部落盘();

    const cleanId = query.sessionId.trim();
    if (cleanId.length === 0) return undefined;

    const foundRow = this.db
      .select()
      .from(sessionSchema.sessionsTable)
      .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId))
      .get();
    if (foundRow === undefined) return undefined;

    const summary = sessionSchema.buildSessionSummary(foundRow);
    const transcript = await this.getSessionMessages({ sessionId: cleanId });
    return {
      ...summary,
      transcript,    /** 按顺序排列的历史消息列表 */
    };
  }

  /**
   * 读取会话消息：按时间与序号正序读取指定会话的持久化消息列表。
   * @param {import('../../Types.ts').SessionMessagesQuery} query 会话编号与可选条数上限。
   * @returns {Promise<import('../../Types.ts').SessionMessage[]>} 结构化会话消息列表。
   */
  async getSessionMessages(query) {
    await this.等待全部落盘();

    const cleanId = query.sessionId.trim();
    if (cleanId.length === 0) return [];

    let maxRows = 500;
    if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0) {
      maxRows = query.limit;
    }

    const descRows = this.db
      .select()
      .from(sessionSchema.messagesTable)
      .where(drizzle.eq(sessionSchema.messagesTable.sessionId, cleanId))
      .orderBy(
        drizzle.desc(sessionSchema.messagesTable.seq),
        drizzle.desc(sessionSchema.messagesTable.id),
      )
      .limit(maxRows)
      .all();
    // 先按最新倒序截取尾部上下文，再反转为升序还原模型所需的对话时间流。
    descRows.reverse();

    /** @type {import('../../Types.ts').SessionMessage[]} */
    const messages = [];
    for (const msgRow of descRows) {
      messages.push(sessionSchema.buildSessionMessage(msgRow));
    }
    return messages;
  }

  /**
   * 查询机器人聊天流：优先读取 bot_messages 并自动补齐仅存在旧 sessions+messages 的历史消息，按时间升序返回。
   * @param {import('../../Types.ts').BotMessagesQuery} query 机器人 ID 与可选返回条数上限。
   * @returns {Promise<import('../../Types.ts').BotChatMessage[]>} 按时间升序排列的连续聊天记录列表。
   */
  async listBotMessages(query) {
    await this.等待全部落盘();

    const cleanBotId = query.botId.trim();
    if (cleanBotId.length === 0) return [];

    let maxRows = DEFAULT_BOT_MESSAGES_LIMIT;
    if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0) {
      maxRows = Math.min(query.limit, 500);
    }

    const botSql = [
      'SELECT bm.id, bm.bot_id, bm.session_id, bm.sender, bm.role, bm.channel, bm.content,',
      'bm.created_at, bm.ext_json,',
      's.state AS session_state, s.steps AS session_steps, s.model AS session_model',
      'FROM bot_messages bm',
      'LEFT JOIN sessions s ON bm.session_id = s.id',
      'WHERE bm.bot_id = ?',
      'ORDER BY bm.created_at DESC, bm.id DESC',
      'LIMIT ?',
    ].join(' ');
    const botRows = this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: botSql, params: [cleanBotId, maxRows] }],
      reason: '查询机器人统一连续聊天消息表',
    });

    const legacySql = [
      'SELECT m.id, s.bot_id, m.session_id, m.role AS sender, m.role, s.channel, m.text AS content,',
      'm.timestamp AS created_at, m.tool_calls_json, m.tool_call_id, m.is_error, m.seq,',
      's.state AS session_state, s.steps AS session_steps, s.model AS session_model',
      'FROM messages m',
      'INNER JOIN sessions s ON m.session_id = s.id',
      'WHERE s.bot_id = ?',
      'AND NOT EXISTS (SELECT 1 FROM bot_messages bm WHERE bm.id = m.id)',
      'ORDER BY m.timestamp DESC, m.seq DESC, m.id DESC',
      'LIMIT ?',
    ].join(' ');
    const legacyRows = this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: legacySql, params: [cleanBotId, maxRows] }],
      reason: '补齐仅存在历史 sessions+messages 表的聊天记录',
    });

    /** @type {Map<string, import('../../Types.ts').BotChatMessage>} */
    const byId = new Map();
    /** @type {Map<string, number>} */
    const seqById = new Map();
    for (const row of legacyRows) {
      const item = sessionSchema.buildBotChatMessage(row);
      if (item.id.length > 0) {
        byId.set(item.id, item);
        if (typeof row.seq === 'number' && Number.isFinite(row.seq)) seqById.set(item.id, row.seq);
      }
    }
    for (const row of botRows) {
      const item = sessionSchema.buildBotChatMessage(row);
      if (item.id.length > 0) byId.set(item.id, item);
    }

    const sorted = [...byId.values()].sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
      if (left.sessionId === right.sessionId) {
        const leftSeq = seqById.get(left.id);
        const rightSeq = seqById.get(right.id);
        if (leftSeq !== undefined && rightSeq !== undefined && leftSeq !== rightSeq) return leftSeq - rightSeq;
      }
      return left.id.localeCompare(right.id);
    });

    if (sorted.length > maxRows) return sorted.slice(sorted.length - maxRows);

    return sorted;
  }

  /**
   * 分配指定会话的下一条单调递增消息序号（首次从数据库 MAX(seq) 初始化）。
   * 建议英文：allocateNextSeq
   * @private
   * @param {{ readonly sessionId: string }} input 目标 20 位会话编号。
   * @returns {number} 下一条应持久化写入的递增消息序号。
   */
  分配下条序号(input) {
    const cachedNext = this.nextSeqBySession.get(input.sessionId);
    if (cachedNext !== undefined) {
      this.nextSeqBySession.set(input.sessionId, cachedNext + 1);
      return cachedNext;
    }

    const maxRow = this.db
      .select({ maxSeq: drizzle.max(sessionSchema.messagesTable.seq) })
      .from(sessionSchema.messagesTable)
      .where(drizzle.eq(sessionSchema.messagesTable.sessionId, input.sessionId))
      .get();
    let baseSeq = 0;
    if (maxRow !== undefined && maxRow.maxSeq !== null) {
      const parsedMax = Number(maxRow.maxSeq);
      if (Number.isFinite(parsedMax)) {
        baseSeq = parsedMax;
      }
    }
    const nextSeq = baseSeq + 1;
    this.nextSeqBySession.set(input.sessionId, nextSeq + 1);
    return nextSeq;
  }

  /**
   * 将单场会话的持久化任务按到达顺序串行化，防止同会话并发写入乱序。
   * 建议英文：enqueueSessionWrite
   * @private
   * @param {{ readonly sessionId: string, readonly taskFn: () => void }} input 会话编号与同步落盘任务。
   */
  enqueueSessionWrite(input) {
    if (this.disposed) return;

    const sessionId = input.sessionId;
    // 按会话维护尾随 Promise 链，保证同会话增量落盘严格有序而不同会话互不阻塞。
    let prev = this.writeTailBySession.get(sessionId);
    if (prev === undefined) {
      prev = Promise.resolve();
    }
    // 已入队的任务在停机排干期间必须继续执行落盘，避免丢失停机瞬间最后几条消息。
    const nextTask = prev
      .then(() => {
        input.taskFn();
      })
      .catch((/** @type {unknown} */ writeError) => {
        // 记录落盘异常并继续释放同会话后续队列，防止单次报错永久卡死写链。
        console.error(`[session-store] 持久化写入失败（${sessionId}）：${recordUtils.getErrorMessage(writeError)}`);
      });

    this.writeTailBySession.set(sessionId, nextTask);
    this.inFlightWrites.add(nextTask);
    void nextTask.finally(() => {
      this.inFlightWrites.delete(nextTask);
      if (this.writeTailBySession.get(sessionId) === nextTask) {
        this.writeTailBySession.delete(sessionId);
      }
    });
  }

  /**
   * 等待全部落盘：等待当前全部异步落盘队列与按天聊天归档清空（用于读取前对齐与停机前优雅刷盘）。
   * 建议英文：flushPendingWrites
   * @private
   * @returns {Promise<void>} 全部任务完成承诺。
   */
  async 等待全部落盘() {
    while (this.inFlightWrites.size > 0) {
      await Promise.allSettled([...this.inFlightWrites]);
    }
    await this.chatArchive.flush();
  }

  /**
   * 同步会话行：更新或插入 sessions 表当前状态快照。
   * @private
   * @param {import('../../Types.ts').SessionInstance} session 内存会话实例。
   */
  saveSessionRow(session) {
    const nowMs = Date.now();
    const row = session.row;
    const botId = sessionSchema.读取扩展文本({ meta: row.meta, key: 'botId', fallback: 'default' });
    const botName = sessionSchema.读取扩展文本({ meta: row.meta, key: 'botName', fallback: botId });
    const workspace = sessionSchema.读取扩展文本({ meta: row.meta, key: 'workspace', fallback: 'default' });
    const channel = sessionSchema.读取扩展文本({ meta: row.meta, key: 'channel', fallback: 'app' });
    const metaJson = JSON.stringify(row.meta);

    this.db
      .insert(sessionSchema.sessionsTable)
      .values({
        id: row.id,
        botId,
        botName,
        workspace,
        kind: row.kind,
        channel,
        model: row.model,
        state: row.state,
        steps: row.steps,
        reply: row.reply,
        metaJson,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .onConflictDoUpdate({
        target: sessionSchema.sessionsTable.id,
        set: {
          botId,
          botName,
          workspace,
          model: row.model,
          state: row.state,
          steps: row.steps,
          reply: row.reply,
          metaJson,
          updatedAt: nowMs,
        },
      })
      .run();
  }

  /**
   * 写入会话与消息：在写入会话行后增量向 messages 表写入一条带有 20 位有序主键的消息记录。
   * @private
   * @param {{
   *   readonly session: import('../../Types.ts').SessionInstance,
   *   readonly message: import('../../Types.ts').SessionMessage,
   *   readonly seq: number,
   * }} input 会话实例、新增消息与序号。
   */
  writeSessionAndMessage(input) {
    this.saveSessionRow(input.session);

    const message = input.message;
    const messageId = recordUtils.generateId20(new Date(message.timestamp));
    let toolCallsJson = '';
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      toolCallsJson = JSON.stringify(message.toolCalls);
    }
    let toolCallId = '';
    if (message.toolCallId !== undefined) {
      toolCallId = message.toolCallId;
    }
    let isErrorFlag = 0;
    if (message.isError === true) {
      isErrorFlag = 1;
    }

    this.db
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

    const meta = input.session.row.meta;
    const botId = sessionSchema.读取扩展文本({ meta, key: 'botId', fallback: 'default' });
    const rawChannel = sessionSchema.读取扩展文本({ meta, key: 'channel', fallback: 'web' });
    const channel = sessionSchema.normalizeBotChannel(rawChannel);
    let sender = String(message.role);
    if (message.role === 'user') {
      sender = sessionSchema.读取扩展文本({ meta, key: 'sender', fallback: 'user' });
    }
    const extJson = sessionSchema.buildMessageExtJson(message);

    this.db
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

    this.chatArchive.archiveMessage({
      botId,
      sessionId: input.session.row.id,
      channel,
      message,
    });
  }
}
