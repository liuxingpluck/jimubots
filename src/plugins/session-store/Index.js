// @ts-check
/**
 * 积木 AI 默认会话持久化插件（Cordis Service: sessionStore，插件名 session-store）：
 * 1. 核心职责：独占托管 sessions / messages / bot_messages 三张表的全部读写、地图组装与工作区聚合统计；
 * 2. 协作拆分：查询与外置写入门面见 SessionQueryFacade.js，Drizzle 落盘见 WriteHelper.js，
 *    老库迁移与聊天流分页见 MessageQueryHelper.js，会话地图组装见 MapQueryHelper.js，工作区统计见 WorkspaceStatsHelper.js；
 * 3. 核心导出：SessionStore 服务类（暴露 listRecentSessions / getSessionDetail / getSessionMessages /
 *    listBotMessages / flushSnapshot / recordExternalMessage / buildSessionMap / queryWorkspaceStats /
 *    getSessionWorkspaceInfo / updateSessionArchiveState / updateSessionTitle 共 12 个正式方法）。
 */
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as botChatArchive from './ChatArchive.js';
import * as mapQueryHelper from './MapQueryHelper.js';
import * as messageQueryHelper from './MessageQueryHelper.js';
import * as sessionSchema from './Schema.js';
import * as queryFacade from './SessionQueryFacade.js';
import * as workspaceStatsHelper from './WorkspaceStatsHelper.js';
import * as writeHelper from './WriteHelper.js';

/**
 * Cordis 会话持久化服务：独占 sessions / messages / bot_messages 三表读写并对外暴露正式领域查询接口。
 * 调用方：由 src/plugins/Index.js 在启用 enableStore 时挂载，全仓经 Bus 访问。
 */
export class SessionStore extends cordis.Service {
  /** 声明前置依赖 store、sessions 与 resources 服务。 */
  static inject = ['store', 'sessions', 'resources'];

  /**
   * 插件自声明能力清单：声明监听事件与全部会话读写、外置中继落盘、地图组装与工作区聚合方法白名单。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'session-store',                                                       /** 插件唯一名称 */
    serviceKey: 'sessionStore',                                                  /** 挂载到 Cordis 的服务键名 */
    summary: '独占托管 sessions/messages/bot_messages 三表读写、外置消息落盘、地图组装与按天归档', /** 插件核心职责 */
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
      { name: 'flushSnapshot', kind: 'method', description: '读前快照屏障：等待当前写批次落盘完成' },
      { name: 'recordExternalMessage', kind: 'method', description: '外置中继正式写消息（三表同步落盘与归档）' },
      { name: 'buildSessionMap', kind: 'method', description: '统一合并库与内存态组装机器人或工作区会话地图' },
      { name: 'queryWorkspaceStats', kind: 'method', description: '聚合统计全部工作区会话总数、运行态与最近活跃时间' },
      { name: 'getSessionWorkspaceInfo', kind: 'method', description: '查询单场会话所属工作区与运行状态' },
      { name: 'updateSessionArchiveState', kind: 'method', description: '持久化更新会话归档隐藏状态与时间戳' },
      { name: 'updateSessionTitle', kind: 'method', description: '持久化更新会话简短目的标题与来源标记' },
      { name: 'updateSessionMapMeta', kind: 'method', description: '持久化更新会话地图节点备注、划掉删除线状态与 AI 坐标' },
    ],                                                                           /** 对外服务成员白名单 */
  };

  /**
   * 初始化会话持久化插件：向 Store 登记三张表、单入口兼容旧库、启动一次性历史回填并挂载事件监听。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段通过 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'sessionStore');

    //==========================================================
    //  1. 绑定总线句柄并初始化串行写队列与在途任务追踪集合
    //==========================================================
    /**
     * 强类型总线显式门面实例。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 按会话 ID 维护的串行写盘尾随 Promise 链。
     * @private
     * @readonly
     * @type {Map<string, Promise<void>>}
     */
    this.writeTailBySession = new Map();
    /**
     * 当前尚未落盘完成的在途写任务集合。
     * @private
     * @readonly
     * @type {Set<Promise<void>>}
     */
    this.inFlightWrites = new Set();
    /**
     * 按会话缓存的下一条单调递增消息序号。
     * @private
     * @readonly
     * @type {Map<string, number>}
     */
    this.nextSeqBySession = new Map();
    /**
     * 插件是否已触发停机卸载标记。
     * @private
     * @type {boolean}
     */
    this.disposed = false;

    //==========================================================
    //  2. 向 Store 幂等登记三张核心表并单一入口兼容补齐旧库结构
    //==========================================================
    this.bus.CallFn({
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
    this.bus.CallFn({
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
    this.bus.CallFn({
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

    // 启动阶段单次检查并补齐老库多 Bot 三列、workspace_id 列、索引并一次性回填历史空工作区。
    messageQueryHelper.确保旧库结构与回填({ bus: this.bus });

    //==========================================================
    //  3. 初始化按天归档器、读取共享 Drizzle 实例并完成一次性历史回填
    //==========================================================
    const channelsRootDir = this.bus.CallFn({
      from: 'session-store',
      plugin: 'resources',
      fn: 'getRuntimeDir',
      args: ['channels'],
      reason: '初始化：确保全渠道平铺聊天归档根目录 channels 存在',
    });
    /**
     * 按天将全渠道对话归档至 channels/ Markdown 文件的归档器。
     * @private
     * @readonly
     * @type {botChatArchive.BotChatArchive}
     */
    this.chatArchive = new botChatArchive.BotChatArchive({ rootDir: channelsRootDir });

    /**
     * 共享 Drizzle SQLite ORM 实例。
     * @private
     * @readonly
     * @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase}
     */
    this.db = this.bus.ReadVal({
      from: 'session-store',
      plugin: 'store',
      key: 'db',
      reason: '初始化：获取共享 Drizzle ORM 实例进行强类型会话落盘与查询',
    });

    // 启动时收敛上次进程异常退出残留的 running 状态，防止前端刷新后永久等待不会到达的终态。
    this.bus.CallFn({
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

    // 启动时一次性将仅存在于旧 messages 表的历史消息补齐至 bot_messages，运行期零重复全表扫描。
    messageQueryHelper.回填未迁移消息({ bus: this.bus, db: this.db });

    //==========================================================
    //  4. 挂载会话消息与状态变更总线监听，并登记停机优雅刷盘钩子
    //==========================================================
    this.bus.On({
      module: 'session-store',
      event: 'session/new-message',
      handlerName: 'onNewMessage',
      reason: '会话追加消息时自动通过 Drizzle 持久化到 SQLite',
      handler: (payload) => {
        const sessionId = payload.session.row.id;
        void this.enqueueSessionWrite({
          sessionId,
          taskFn: () => {
            const nextSeq = this.分配下条序号({ sessionId });
            const appCfg = this.bus.ReadVal({
              from: 'session-store',
              plugin: 'resources',
              key: 'config',
              reason: '按配置解析聊天归档人头标识（master / friend）',
            });
            writeHelper.writeSessionAndMessage({
              db: this.db,
              chatArchive: this.chatArchive,
              config: appCfg,
              session: payload.session,
              message: payload.message,
              seq: nextSeq,
            });
          },
        });
        return sessionSchema.formatMessageWriteSummary(payload.message);
      },
    });
    this.bus.On({
      module: 'session-store',
      event: 'session/change',
      handlerName: 'onSessionChange',
      reason: '会话状态切换时自动同步最新状态、步数与回复到 SQLite',
      handler: (payload) => {
        void this.enqueueSessionWrite({
          sessionId: payload.session.row.id,
          taskFn: () => {
            writeHelper.saveSessionRow({ db: this.db, session: payload.session });
          },
        });
        return sessionSchema.formatSessionWriteSummary(payload.session);
      },
    });

    const archiveRef = this.chatArchive;                                       // 供卸载回调捕获归档器引用
    this.ctx.effect(() => {
      return async () => {
        this.disposed = true;
        await this.等待全部落盘();
        await archiveRef.close();
      };
    });
  }

  /**
   * 读前快照屏障：等待当前读取前既有的写批次落盘完成，消除写后读竞态。
   * 调用方：由 ch_web_api、workspaces 与自检探针按需经 bus.callFn 调用。
   * @returns {Promise<void>} 落盘完成承诺。
   */
  flushSnapshot() {
    return this.等待当前批次落盘();
  }

  /**
   * 列出最近会话：按 20 位时间有序编号倒序列出最近会话摘要（默认最多 100 条）。
   * 调用方：由 ch_web_api/SessionRoutes.js（GET /api/sessions）与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').SessionListQuery} [query] 可选机器人过滤与条数限制。
   * @returns {Promise<import('../../types/Types.ts').StoredSessionSummary[]>} 持久化会话摘要列表。
   */
  listRecentSessions(query) {
    return queryFacade.listRecentSessionsFromStore({
      db: this.db,
      waitFlush: () => this.等待当前批次落盘(),
      query,
    });
  }

  /**
   * 读取会话详情：按会话 ID 查询持久化详情与全部历史消息轨迹。
   * 调用方：由 ch_web_api/SessionRoutes.js（GET/POST /api/sessions/:id*）与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').SessionDetailQuery} query 包含 20 位会话唯一编号的查询对象。
   * @returns {Promise<import('../../types/Types.ts').StoredSessionDetail | undefined>} 会话完整详情或 undefined。
   */
  getSessionDetail(query) {
    return queryFacade.getSessionDetailFromStore({
      db: this.db,
      waitFlush: () => this.等待当前批次落盘(),
      query,
    });
  }

  /**
   * 读取会话消息：按时间与序号正序读取指定会话的持久化消息列表。
   * 调用方：由 ch_web_api/SessionRoutes.js（GET /api/sessions/:id/messages）与本类 getSessionDetail 调用。
   * @param {import('../../types/Types.ts').SessionMessagesQuery} query 会话编号与可选条数上限。
   * @returns {Promise<import('../../types/Types.ts').SessionMessage[]>} 结构化会话消息列表。
   */
  getSessionMessages(query) {
    return queryFacade.getSessionMessagesFromStore({
      db: this.db,
      waitFlush: () => this.等待当前批次落盘(),
      query,
    });
  }

  /**
   * 查询机器人聊天流：按复合索引分页读取 bot_messages 并支持 before 游标，按时间升序返回。
   * 调用方：由 ch_web_api/SessionRoutes.js（GET /api/bots/:botId/messages）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').BotMessagesQuery} query 机器人 ID、可选返回条数上限与可选向前分页游标。
   * @returns {Promise<import('../../types/Types.ts').BotChatMessage[]>} 按时间升序排列的连续聊天记录列表。
   */
  listBotMessages(query) {
    return queryFacade.listBotMessagesFromStore({
      bus: this.bus,
      waitFlush: () => this.等待当前批次落盘(),
      query,
    });
  }

  /**
   * 外置中继正式写消息入口：同步落盘 sessions、messages、bot_messages 与按天归档，并合法同步内存态。
   * 调用方：由 ch_web_api/RelayRoutes.js（POST /api/relay/inbox 与 POST /api/relay/reply）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').RecordExternalMessageInput} input 外置消息会话、机器人、渠道、角色与正文。
   * @returns {Promise<import('../../types/Types.ts').RecordExternalMessageResult>} 实际落库的会话编号与消息编号。
   */
  recordExternalMessage(input) {
    return queryFacade.recordExternalMessageInStore({
      bus: this.bus,
      db: this.db,
      chatArchive: this.chatArchive,
      data: input,
      enqueueSessionWrite: (task) => this.enqueueSessionWrite(task),
      allocateNextSeq: (args) => this.分配下条序号(args),
    });
  }

  /**
   * 统一组装机器人或工作区会话地图（合并库记录、内存实时运行态、消息统计与血缘连线）。
   * 调用方：由 ch_web_api/SessionMapRoute.js 与 workspaces/WorkspaceSessionOps.js 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').BuildSessionMapQuery} [query] 可选机器人、工作区与条数筛选条件。
   * @returns {Promise<import('../../types/Types.ts').BuiltSessionMapResult>} 图谱节点、连线与生成时间戳。
   */
  async buildSessionMap(query = {}) {
    await this.等待当前批次落盘();
    return mapQueryHelper.buildSessionMapGraph({ bus: this.bus, db: this.db, query });
  }

  /**
   * 聚合统计全部工作区的会话总数、运行中数量与最近活跃时间戳（已对齐内存实时运行态）。
   * 调用方：由 workspaces/WorkspaceOps.js（listWorkspaces）经 bus.callFn 调用。
   * @returns {Promise<Record<string, import('../../types/Types.ts').WorkspaceSessionStat>>} 按工作区 ID 索引的统计字典。
   */
  async queryWorkspaceStats() {
    await this.等待当前批次落盘();
    return workspaceStatsHelper.queryWorkspaceStatsFromStore({ bus: this.bus, db: this.db });
  }

  /**
   * 查询单场会话所属工作区与运行状态（优先命中内存零 SQL，未命中按主键查 sessions 表）。
   * 调用方：由 workspaces/WorkspaceSessionGuards.js 与 bots/ChannelInbox.js 分叉边界校验经 bus.callFn 调用。
   * @param {string} sessionId 目标 20 位会话编号。
   * @returns {Promise<import('../../types/Types.ts').SessionWorkspaceInfo | undefined>} 会话归属快照或 undefined。
   */
  getSessionWorkspaceInfo(sessionId) {
    return workspaceStatsHelper.getSessionWorkspaceInfoFromStore({
      bus: this.bus,
      db: this.db,
      sessionId,
      waitFlush: () => this.等待当前批次落盘(),
    });
  }

  /**
   * 串行执行单场会话同步落盘更新（统一等待批次刷盘、按需补写主行并透传真实错误）。
   * @private
   * @template T
   * @param {{
   *   readonly sessionId: string,
   *   readonly disposedError: string,
   *   readonly execute: (memSession: import('../../types/Types.ts').SessionInstance | undefined) => T,
   * }} input 会话编号、卸载提示语与同步写库回调。
   * @returns {Promise<T>} 写库回调返回的结果对象。
   */
  async runSerializedSessionUpdate(input) {
    if (this.disposed) {
      throw new Error(input.disposedError);
    }
    await this.等待当前批次落盘();
    /** 串行队列执行结果 @type {T | undefined} */
    let outcome;
    /** 队列任务内部抛出的业务异常 @type {unknown} */
    let taskError;
    await this.enqueueSessionWrite({
      sessionId: input.sessionId,
      taskFn: () => {
        try {
          const memSession = this.bus.CallFn({
            from: 'session-store',
            plugin: 'sessions',
            fn: 'peek',
            args: [input.sessionId],
            reason: '按需同步尚未首次落盘的内存会话主行后再更新扩展状态',
          });
          outcome = input.execute(memSession);
        } catch (err) {
          taskError = err;
        }
      },
    });
    if (taskError !== undefined) {
      if (taskError instanceof Error) {
        throw taskError;
      }
      throw new Error(recordUtils.getErrorMessage(taskError));
    }
    if (outcome === undefined) {
      throw new Error(`会话不存在：${input.sessionId}`);
    }
    return outcome;
  }

  /**
   * 持久化更新指定会话的归档隐藏状态与时间戳（先等在途写批次落盘再按会话串行更新）。
   * 调用方：由 src/Sessions.js 的 Sessions.setArchived 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').UpdateSessionArchiveStateInput} input 会话编号、归档开关与归档时间戳。
   * @returns {Promise<import('../../types/Types.ts').SetSessionArchivedResult>} 更新后的归档状态与时间戳。
   */
  updateSessionArchiveState(input) {
    return this.runSerializedSessionUpdate({
      sessionId: input.sessionId,
      disposedError: 'session-store 已卸载，无法更新归档状态',
      execute: (memSession) => writeHelper.updateSessionArchiveStateInDb({
        db: this.db,
        sessionId: input.sessionId,
        archived: input.archived,
        archivedAt: input.archivedAt,
        memSession,
      }),
    });
  }

  /**
   * 持久化更新指定会话的简短目的标题与来源（auto 绝不覆盖已有 manual 标题）。
   * 调用方：由 src/Sessions.js 的 Sessions.setTitle 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').UpdateSessionTitleInput} input 会话编号、标题、来源与更新时间戳。
   * @returns {Promise<import('../../types/Types.ts').SetSessionTitleResult>} 生效后的标题、来源与时间戳。
   */
  updateSessionTitle(input) {
    return this.runSerializedSessionUpdate({
      sessionId: input.sessionId,
      disposedError: 'session-store 已卸载，无法更新会话标题',
      execute: (memSession) => writeHelper.updateSessionTitleInDb({
        db: this.db,
        sessionId: input.sessionId,
        title: input.title,
        source: input.source,
        updatedAt: input.updatedAt,
        memSession,
      }),
    });
  }

  /**
   * 持久化更新会话地图节点的标题、备注、划掉状态与 AI 坐标。
   * 调用方：由 ch_web_api/SessionRoutes.js 与 plugins/decision/Index.js 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').UpdateSessionMapMetaInput} input 节点编号与待局部合并更新的地图元信息。
   * @returns {Promise<import('../../types/Types.ts').UpdateSessionMapMetaResult>} 生效后的节点元信息快照。
   */
  updateSessionMapMeta(input) {
    return this.runSerializedSessionUpdate({
      sessionId: input.sessionId,
      disposedError: 'session-store 已卸载，无法更新会话地图节点信息',
      execute: (memSession) => writeHelper.updateSessionMapMetaInDb({
        db: this.db,
        sessionId: input.sessionId,
        title: input.title,
        note: input.note,
        struck: input.struck,
        struckReason: input.struckReason,
        aiPosition: input.aiPosition,
        memSession,
      }),
    });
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
    let baseSeq = 0;                                                           // 数据库中已有最大消息序号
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
   * 将单场会话的持久化任务按到达顺序串行化，防止同会话并发写入乱序，并返回该任务的完成承诺。
   * 建议英文：enqueueSessionWrite
   * @private
   * @param {{ readonly sessionId: string, readonly taskFn: () => void }} input 会话编号与同步落盘任务。
   * @returns {Promise<void>} 当前写入任务执行完成承诺。
   */
  enqueueSessionWrite(input) {
    if (this.disposed) return Promise.resolve();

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
      .catch((/** 落盘回调抛出的未知异常对象 @type {unknown} */ writeError) => {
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
    return nextTask;
  }

  /**
   * 等待当前读取前既有的写批次快照完成，避免并发新写持续涌入导致读接口永久饥饿且不触发文件归档刷盘。
   * 建议英文：flushInFlightSnapshot
   * @private
   * @returns {Promise<void>} 当前快照批次完成承诺。
   */
  async 等待当前批次落盘() {
    if (this.inFlightWrites.size === 0) return;

    const snapshot = [...this.inFlightWrites];                                 // 仅等待读前已入队的写任务快照
    await Promise.allSettled(snapshot);
  }

  /**
   * 等待全部落盘：等待当前及后续新增异步落盘队列与按天聊天归档清空（仅用于停机优雅刷盘）。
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
}
