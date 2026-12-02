// @ts-check
/**
 * 积木 AI 默认会话持久化插件（Cordis Service: sessionStore，模块名 session-store）：
 * 自己定义表结构（SessionSchema.js）并调用 Store.注册数据表建表，
 * 经 Bus 监听 session/new-message 与 session/change 自动通过 Drizzle 落盘，并提供最近会话与消息读取接口。
 */
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../utils/RecordUtils.js';
import * as sessionSchema from '../utils/SessionSchema.js';

/** 默认查询最近会话条数上限。 */
const DEFAULT_RECENT_LIMIT = 100;

/** Cordis 会话持久化服务：自动同步内存会话与消息至 SQLite 并暴露历史查询接口。 */
export class SessionStore extends cordis.Service {
  static inject = ['store', 'sessions'];  /** 声明前置依赖 store 与 sessions 服务 */

  /**
   * 模块自声明能力清单：声明监听事件与外部渠道查询最近会话及消息的方法白名单。
   * @type {import('../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'session-store',                                                       /** 模块唯一名称 */
    serviceKey: 'sessionStore',                                                  /** 挂载到 Cordis 的服务键名 */
    summary: '注册 sessions/messages 表并自动落盘会话消息与状态，供渠道查询历史会话',    /** 模块核心职责 */
    inject: ['store', 'sessions'],                                               /** 依赖 store 与 sessions */
    emits: [],                                                                   /** 不发出新事件 */
    listens: [
      { event: 'session/new-message', handler: 'onNewMessage', description: '增量写入新消息与会话行' },
      { event: 'session/change', handler: 'onSessionChange', description: '同步会话状态迁移至数据库' },
    ],                                                                           /** 监听事件清单 */
    exports: [
      { name: '列出最近会话', kind: 'method', description: '按 20 位时间 ID 倒序查询最近持久化会话摘要' },
      { name: '读取会话详情', kind: 'method', description: '读取指定会话元数据及全部历史消息轨迹' },
      { name: '读取会话消息', kind: 'method', description: '读取指定会话按时间排列的历史消息列表' },
    ],                                                                           /** 对外服务成员白名单 */
  };

  /**
   * 初始化会话持久化插件：向 Store 注册业务表，读取 Drizzle db 并挂载事件监听。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'sessionStore');
    /** @private @readonly @type {import('../Bus.ts').Bus} */
    this.bus = config.bus;
    /** @private @readonly @type {Map<string, Promise<void>>} */
    this.writeTailBySession = new Map();
    /** @private @readonly @type {Set<Promise<void>>} */
    this.inFlightWrites = new Set();
    /** @private @type {boolean} */
    this.disposed = false;

    this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: '注册数据表',
      args: [
        {
          plugin: 'session-store',
          name: 'sessions',
          createSql: sessionSchema.SESSIONS_CREATE_SQL,
          indexes: [sessionSchema.SESSION_INDEXES_SQL[0]],
        },
      ],
      reason: '初始化注册 sessions 主数据表',
    });
    this.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: '注册数据表',
      args: [
        {
          plugin: 'session-store',
          name: 'messages',
          createSql: sessionSchema.MESSAGES_CREATE_SQL,
          indexes: [sessionSchema.SESSION_INDEXES_SQL[1]],
        },
      ],
      reason: '初始化注册 messages 消息流水表',
    });

    /** @private @readonly @type {import('drizzle-orm/sqlite-proxy').SqliteRemoteDatabase} */
    this.db = this.bus.readVal({
      from: 'session-store',
      plugin: 'store',
      key: 'db',
      reason: '获取共享 Drizzle ORM 实例进行强类型会话落盘与查询',
    });

    this.bus.on({
      module: 'session-store',
      event: 'session/new-message',
      handlerName: 'onNewMessage',
      reason: '会话追加消息时自动通过 Drizzle 持久化到 SQLite',
      handler: (payload) => {
        const messageSeq = payload.session.messages.length;
        this.enqueueSessionWrite(payload.session.row.id, async () => {
          await this.写入会话与消息(payload.session, payload.message, messageSeq);
        });
      },
    });
    this.bus.on({
      module: 'session-store',
      event: 'session/change',
      handlerName: 'onSessionChange',
      reason: '会话状态切换时自动同步最新状态、步数与回复到 SQLite',
      handler: (payload) => {
        this.enqueueSessionWrite(payload.session.row.id, async () => {
          await this.同步会话行(payload.session);
        });
      },
    });

    this.ctx.effect(() => {
      return async () => {
        this.disposed = true;
        await this.等待全部落盘();
      };
    });
  }

  /**
   * 按 20 位时间有序编号倒序列出最近会话摘要（默认最多 100 条）。
   * 建议英文：listRecentSessions
   * @param {import('../Types.ts').SessionListQuery} [query] 可选机器人过滤与条数限制。
   * @returns {Promise<import('../Types.ts').StoredSessionSummary[]>} 持久化会话摘要列表。
   */
  async 列出最近会话(query = {}) {
    await this.等待全部落盘();

    let maxRows = DEFAULT_RECENT_LIMIT;
    if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0) {
      maxRows = Math.min(query.limit, 500);
    }

    const baseQuery = this.db.select().from(sessionSchema.sessionsTable);
    let rows = /** @type {Array<typeof sessionSchema.sessionsTable.$inferSelect>} */ ([]);
    if (query.botId !== undefined && query.botId.trim().length > 0) {
      const cleanBotId = query.botId.trim();
      rows = await baseQuery
        .where(drizzle.eq(sessionSchema.sessionsTable.botId, cleanBotId))
        .orderBy(drizzle.desc(sessionSchema.sessionsTable.id))
        .limit(maxRows);
    }
    if (query.botId === undefined || query.botId.trim().length === 0) {
      rows = await baseQuery
        .orderBy(drizzle.desc(sessionSchema.sessionsTable.id))
        .limit(maxRows);
    }

    /** @type {import('../Types.ts').StoredSessionSummary[]} */
    const result = [];
    for (const row of rows) {
      result.push(sessionSchema.转为会话摘要(row));
    }
    return result;
  }

  /**
   * 按会话 ID 查询持久化详情与全部历史消息轨迹。
   * 建议英文：getSessionDetail
   * @param {string} sessionId 20 位会话唯一编号。
   * @returns {Promise<import('../Types.ts').StoredSessionDetail | undefined>} 会话完整详情或 undefined。
   */
  async 读取会话详情(sessionId) {
    await this.等待全部落盘();

    const cleanId = sessionId.trim();
    if (cleanId.length === 0) return undefined;

    const foundRow = await this.db
      .select()
      .from(sessionSchema.sessionsTable)
      .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId))
      .get();
    if (foundRow === undefined) return undefined;

    const summary = sessionSchema.转为会话摘要(foundRow);
    const transcript = await this.读取会话消息(cleanId);
    return {
      ...summary,
      transcript,    /** 按顺序排列的历史消息列表 */
    };
  }

  /**
   * 按时间与序号正序读取指定会话的持久化消息列表。
   * 建议英文：listSessionMessages
   * @param {string} sessionId 20 位会话唯一编号。
   * @param {number} [limit] 可选返回条数上限。
   * @returns {Promise<import('../Types.ts').SessionMessage[]>} 结构化会话消息列表。
   */
  async 读取会话消息(sessionId, limit) {
    await this.等待全部落盘();

    const cleanId = sessionId.trim();
    if (cleanId.length === 0) return [];

    let maxRows = 500;
    if (limit !== undefined && Number.isInteger(limit) && limit > 0) {
      maxRows = limit;
    }

    const msgRows = await this.db
      .select()
      .from(sessionSchema.messagesTable)
      .where(drizzle.eq(sessionSchema.messagesTable.sessionId, cleanId))
      .orderBy(
        drizzle.asc(sessionSchema.messagesTable.seq),
        drizzle.asc(sessionSchema.messagesTable.id),
      )
      .limit(maxRows);

    /** @type {import('../Types.ts').SessionMessage[]} */
    const messages = [];
    for (const msgRow of msgRows) {
      messages.push(sessionSchema.转为会话消息(msgRow));
    }
    return messages;
  }

  /**
   * 将单场会话的持久化任务按到达顺序串行化，防止同会话并发写入乱序。
   * 建议英文：enqueueSessionWrite
   * @private
   * @param {string} sessionId 会话编号。
   * @param {() => Promise<void>} taskFn 异步落盘任务。
   */
  enqueueSessionWrite(sessionId, taskFn) {
    if (this.disposed) return;

    //M 按会话维护尾随 Promise 链，保证同会话增量落盘严格有序而不同会话互不阻塞。
    let prev = this.writeTailBySession.get(sessionId);
    if (prev === undefined) {
      prev = Promise.resolve();
    }
    const nextTask = prev
      .then(async () => {
        if (!this.disposed) {
          await taskFn();
        }
      })
      .catch(() => {
        //G 防止单条落盘异常中断同会话后续持久化链。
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
   * 等待当前全部异步落盘队列清空（用于读取前对齐与停机前优雅刷盘）。
   * 建议英文：flushPendingWrites
   * @private
   * @returns {Promise<void>} 全部任务完成承诺。
   */
  async 等待全部落盘() {
    while (this.inFlightWrites.size > 0) {
      await Promise.allSettled([...this.inFlightWrites]);
    }
  }

  /**
   * 同步更新 sessions 表当前状态快照。
   * 建议英文：upsertSessionRow
   * @private
   * @param {import('../Types.ts').SessionInstance} session 内存会话实例。
   * @returns {Promise<void>} 写入完成承诺。
   */
  async 同步会话行(session) {
    const nowMs = Date.now();
    const row = session.row;
    const botId = sessionSchema.读取扩展文本(row.meta, 'botId', 'default');
    const botName = sessionSchema.读取扩展文本(row.meta, 'botName', botId);
    const workspace = sessionSchema.读取扩展文本(row.meta, 'workspace', 'default');
    const channel = sessionSchema.读取扩展文本(row.meta, 'channel', 'app');

    /** @type {Record<string, unknown>} */
    const safeMeta = {};
    for (const [key, val] of Object.entries(row.meta)) {
      //G systemPrompt 仅供当次推理注入，不重复冗余落盘或外泄。
      if (key === 'systemPrompt') {
        continue;
      }
      safeMeta[key] = val;
    }

    await this.db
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
        metaJson: JSON.stringify(safeMeta),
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
          metaJson: JSON.stringify(safeMeta),
          updatedAt: nowMs,
        },
      });
  }

  /**
   * 在写入会话行后增量向 messages 表写入一条带有 20 位有序主键的消息记录。
   * 建议英文：persistSessionAndMessage
   * @private
   * @param {import('../Types.ts').SessionInstance} session 所属会话实例。
   * @param {import('../Types.ts').SessionMessage} message 新增结构化消息。
   * @param {number} seq 同步捕获的会话消息序号。
   * @returns {Promise<void>} 写入完成承诺。
   */
  async 写入会话与消息(session, message, seq) {
    await this.同步会话行(session);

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

    await this.db.insert(sessionSchema.messagesTable).values({
      id: messageId,
      sessionId: session.row.id,
      seq,
      role: message.role,
      text: message.text,
      toolCallsJson,
      toolCallId,
      isError: isErrorFlag,
      timestamp: message.timestamp,
    });
  }
}
