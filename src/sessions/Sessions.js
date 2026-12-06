// @ts-check
/**
 * 积木 AI 会话骨架插件（Cordis Service: sessions）：
 * 1. 核心职责：管理单场会话状态机、appendMessages 排队、单循环互斥主循环、内存 LRU 缓存与单会话切片日志接管；
 * 2. 协作拆分：轮次调度与停跑收敛在 TurnHelper.js，循环推进与筛选在 LoopHelper.js，
 *    状态行构造与 Bot 切换在 StateHelper.js，两级切片日志接管器在 SessionTraceSink.js；
 * 3. 核心导出：Session（单场会话实例）、Sessions（会话管理骨架插件及能力声明 Sessions.manifest）。
 */
import * as cordis from 'cordis';
import * as sessionLoopHelper from './LoopHelper.js';
import * as sessionStateHelper from './StateHelper.js';
import * as sessionTurnHelper from './TurnHelper.js';
import * as recordUtils from '../utils/RecordUtils.js';
import * as sessionTraceSink from './SessionTraceSink.js';

/** 默认内存中保留的最近会话上限。 */
const DEFAULT_MAX_CACHED_SESSIONS = 200;

/**
 * 公共会话实例契约类型别名（用于类实现接口约束）。
 * @typedef {import('../types/Types.ts').SessionInstance} SessionInstance
 */

/**
 * 单场会话实例：持有消息历史、待搬运队列与单循环互斥主循环。
 * 调用方：由本文件 Sessions.create 创建缓存，供全仓渠道、工具与持久化插件使用。
 * @implements {SessionInstance}
 */
export class Session {
  /**
   * 构造单场会话实例（由 Sessions.create 统一创建与缓存）。
   * @param {import('../Bus.ts').Bus} bus 总线显式门面实例。
   * @param {import('../types/Types.ts').SessionRow} row 初始或恢复的会话状态行。
   */
  constructor(bus, row) {
    /** @readonly @type {import('../types/Types.ts').SessionRow} */
    this.row = row;
    /** @readonly @type {import('../types/Types.ts').SessionMessage[]} */
    this.messages = [];
    /** @readonly @type {import('../types/Types.ts').QueuedAppendMessage[]} */
    this.appendMessages = [];
    /** @private @readonly @type {import('../Bus.ts').Bus} */
    this.bus = bus;
    /**
     * 主循环互斥与中止控制状态容器（与 SessionTurnHelper 协同读写）。
     * @private
     * @readonly
     * @type {{
     *   loopRunning: boolean,
     *   stopRequested: boolean,
     *   rerunRequested: boolean,
     *   runGeneration: number,
     *   runStartedAt: number,
     *   abortController: AbortController | undefined,
     *   activeRunPromise: Promise<import('../types/Types.ts').SessionRow> | undefined,
     *   pendingRerunPromise: Promise<import('../types/Types.ts').SessionRow> | undefined,
     * }}
     */
    this.turnCtrl = {
      loopRunning: false,
      stopRequested: false,
      rerunRequested: false,
      runGeneration: 0,
      runStartedAt: 0,
      abortController: undefined,
      activeRunPromise: undefined,
      pendingRerunPromise: undefined,
    };
  }

  /**
   * 最近一次进入 running 的毫秒时间戳（供外部审计与只读探针观测）。
   * @returns {number} 毫秒时间戳。
   */
  get runStartedAt() {
    return this.turnCtrl.runStartedAt;
  }

  /**
   * 设置最近一次进入 running 的毫秒时间戳。
   * @param {number} val 毫秒时间戳。
   */
  set runStartedAt(val) {
    this.turnCtrl.runStartedAt = val;
  }

  /**
   * 内部主循环互斥锁运行态标记。
   * @returns {boolean} 主循环正在运行返回 true。
   */
  get loopRunning() {
    return this.turnCtrl.loopRunning;
  }

  /**
   * 更新内部主循环互斥锁运行态标记。
   * @param {boolean} val 运行态布尔值。
   */
  set loopRunning(val) {
    this.turnCtrl.loopRunning = val;
  }

  /**
   * 归一化读取当前会话生效的工作区编号（优先读取 meta.workspaceId，缺失时兼容回退 meta.workspace）。
   * @returns {string} 归一化后的工作区编号（未绑定工作区时返回空串）。
   */
  getWorkspaceId() {
    return sessionStateHelper.resolveSessionWorkspaceId(this);
  }

  /**
   * 将外置中继已落盘的消息与会话状态同步至内存快照（不重复派发持久化事件避免回环）。
   * @param {import('../types/Types.ts').ExternalSessionMessageInput} input 外置消息角色、正文、时间戳与可选目标状态。
   */
  applyExternalMessage(input) {
    sessionStateHelper.applyExternalSessionMessage({ session: this, input });
  }

  /**
   * 将当前会话状态切换为 running 并广播持久化（用于外置中继等待回复占位期间持续展示思考态）。
   * 建议英文：markRunning
   */
  标记运行中() {
    sessionTraceSink.runInSessionScope({
      bus: this.bus,
      sessionId: this.row.id,
      fn: () => {
        this.切换状态('running');
      },
    });
  }

  /**
   * 统一消息追加入口：校验非已归档状态后将消息顺序压入待搬运队列 appendMessages。
   * @param {import('../types/Types.ts').AppendMessageInput} input 待追加消息正文与可选时间戳。
   */
  appendMessage(input) {
    sessionTurnHelper.enqueueSessionAppend({
      row: this.row,
      appendMessages: this.appendMessages,
      input,
    });
  }

  /**
   * 兼容追加用户消息入口：委派给 appendMessage，非运行态立即搬运并广播持久化。
   * @param {string} text 用户输入消息文本。
   */
  send(text) {
    this.appendMessage({ content: text });
    if (this.row.state !== 'running' && !this.turnCtrl.loopRunning) {
      sessionTraceSink.runInSessionScope({
        bus: this.bus,
        sessionId: this.row.id,
        fn: () => {
          this.drainAppendMessages();
        },
      });
    }
  }

  /**
   * 外部或关口主动喊停本轮会话：中止进行中的异步请求并切为 stopped（不提前释放执行期互斥锁）。
   * @param {string} reason 终止原因说明。
   */
  stop(reason) {
    sessionTurnHelper.executeSessionStop({
      bus: this.bus,
      row: this.row,
      appendMessages: this.appendMessages,
      reason,
      markStoppedState: () => {
        this.turnCtrl.stopRequested = true;
        this.turnCtrl.rerunRequested = false;
        return this.turnCtrl.abortController;
      },
      isLoopRunning: () => this.turnCtrl.loopRunning,
      changeState: (nextState) => this.切换状态(nextState),
      drainQueue: () => this.drainAppendMessages(),
    });
  }

  /**
   * 切换当前正在处理的机器人 ID，同步更新展示名称并去重保序追加进 handledBotIds，变更时广播持久化。
   * @param {import('../types/Types.ts').SwitchCurrentBotInput} input 目标处理机器人 ID 与可选展示名称。
   */
  switchCurrentBot(input) {
    const changed = sessionStateHelper.applySwitchCurrentBot({ bus: this.bus, row: this.row, input });
    if (changed) {
      sessionTraceSink.runInSessionScope({
        bus: this.bus,
        sessionId: this.row.id,
        fn: () => {
          this.广播状态变化({ prevState: this.row.state, reason: '切换当前处理机器人并同步多 Bot 归属轨迹' });
        },
      });
    }
  }

  /**
   * 读取插件写入 session.row.meta 的自定义扩展字段。
   * 建议英文：getExtraData
   * @template [T=unknown]
   * @param {string} key 扩展数据键名。
   * @returns {T | undefined} 扩展数据值；不存在返回 undefined。
   */
  读取扩展数据(key) {
    if (!Object.hasOwn(this.row.meta, key)) return undefined;

    return /** @type {T} */ (this.row.meta[key]);
  }

  /**
   * 向 session.row.meta 写入插件自定义扩展键值对（禁止原型污染保留键）。
   * 建议英文：setExtraData
   * @param {import('../types/Types.ts').SessionExtraDataInput} input 扩展键名与可序列化值。
   */
  写入扩展数据(input) {
    if (recordUtils.RESERVED_PROTO_KEYS.has(input.key)) {
      throw new Error(`非法会话扩展键名：${input.key}`);
    }
    this.row.meta[input.key] = input.value;
  }

  /**
   * 推进会话主循环直到产回复、被关口喊停、达兜底上限或异常收敛为 failed（严格单循环互斥）。
   * @returns {Promise<import('../types/Types.ts').SessionRow>} 推进完成后的最终会话状态行快照。
   */
  run() {
    return sessionTurnHelper.runSessionMutex({
      bus: this.bus,
      session: this,
      ctrl: this.turnCtrl,
      runOneStep: (signal) => this.runOneStep(signal),
      changeState: (nextState) => this.切换状态(nextState),
      drainQueue: () => this.drainAppendMessages(),
    });
  }

  /**
   * 一次性将 appendMessages 队列中的待处理消息搬运至正式消息历史并广播持久化事件。
   * @private
   * @returns {number} 本次搬运的消息条数。
   */
  drainAppendMessages() {
    if (this.appendMessages.length === 0) return 0;

    const pending = this.appendMessages.splice(0, this.appendMessages.length);
    for (const item of pending) {
      this.追加消息({ role: item.role, text: item.content, timestamp: item.createdAt });
    }
    return pending.length;
  }

  /**
   * 驱动单步模型与工具链执行：委托 SessionLoopHelper 执行并保留本插件显式 Bus 事件语义。
   * @private
   * @param {AbortSignal} abortSignal 本轮运行的中止控制信号。
   * @returns {Promise<'continue' | 'halt'>} `'continue'` 继续下一步，`'halt'` 本轮终止。
   */
  async runOneStep(abortSignal) {
    return sessionLoopHelper.执行单步模型循环({
      bus: this.bus,
      session: this,
      abortSignal,
      isStopRequested: () => this.turnCtrl.stopRequested,
      hasPendingAppends: () => this.appendMessages.length > 0,
      drainQueue: () => this.drainAppendMessages(),
      emitBeforeModel: (chatRequest) =>
        this.bus.Emit({
          from: 'sessions',
          event: 'session/before-model',
          mode: 'serial',
          payload: chatRequest,
          reason: '关口一：模型调用前注入提示词、改写上下文或拦停',
        }),
      emitCallModel: (chatRequest) =>
        this.bus.Emit({
          from: 'sessions',
          event: 'session/call-model',
          mode: 'first',
          payload: chatRequest,
          reason: '执行阶段：派发首个模型运行服务回写 answer 并收口',
        }),
      emitAfterModel: (answeredRequest) =>
        this.bus.Emit({
          from: 'sessions',
          event: 'session/after-model',
          mode: 'serial',
          payload: answeredRequest,
          reason: '关口二：模型返回后审查、改写回答或拦停',
        }),
      emitAfterTool: (toolDone) =>
        this.bus.Emit({
          from: 'sessions',
          event: 'session/after-tool',
          mode: 'serial',
          payload: toolDone,
          reason: '关口四：工具执行后审查或改写输出',
        }),
      appendMessage: (msg) => this.追加消息(msg),
      changeState: (nextState) => this.切换状态(nextState),
      stopSession: (reason) => this.stop(reason),
    });
  }

  /**
   * 向会话内存历史追加消息并广播 session/new-message 通知。
   * 建议英文：appendMessage
   * @private
   * @param {import('../types/Types.ts').SessionMessage} newMessage 待追加的结构化会话消息。
   */
  追加消息(newMessage) {
    this.messages.push(newMessage);
    this.bus.Emit({
      from: 'sessions',
      event: 'session/new-message',
      mode: 'emit',
      payload: { session: this, message: newMessage },
      reason: '会话追加新消息，广播通知存储与旁听插件',
    });
  }

  /**
   * 广播会话状态或归属变化通知。
   * 建议英文：emitSessionChange
   * @private
   * @param {{
   *   readonly prevState: import('../types/Types.ts').SessionState,
   *   readonly reason: string,
   * }} input 变更前状态与日志原因。
   */
  广播状态变化(input) {
    this.bus.Emit({
      from: 'sessions',
      event: 'session/change',
      mode: 'emit',
      payload: { session: this, prevState: input.prevState },
      reason: input.reason,
    });
  }

  /**
   * 切换会话状态并在状态变化时广播 session/change 通知。
   * 建议英文：changeState
   * @private
   * @param {import('../types/Types.ts').SessionState} nextState 目标会话状态。
   */
  切换状态(nextState) {
    const prevState = this.row.state;
    if (prevState === nextState) return;

    this.row.state = nextState;
    this.广播状态变化({ prevState, reason: '会话状态发生迁移，广播最新运行状态快照' });
  }
}

/**
 * Cordis 会话管理骨架插件：创建、复用、缓存清理、索引会话实例并托管两级会话切片日志。
 * 调用方：由 src/Main.js 的 createApp 在骨架启动阶段通过 bus.mount 挂载，全仓经 Bus 访问。
 */
export class Sessions extends cordis.Service {
  /** 声明前置依赖 tools 骨架插件。 */
  static inject = ['tools'];

  /**
   * 插件能力声明：声明模型/工具六大事件语义与允许外部调用的会话管理方法白名单。
   * @type {import('../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'sessions',                                             /** 插件唯一名称 */
    serviceKey: 'sessions',                                       /** 挂载到 Cordis 上下文的服务键名 */
    summary: '管理会话状态机与模型/工具主循环，驱动 serial / first / emit 三类事件并托管切片日志', /** 插件核心职责 */
    inject: ['tools'],                                            /** 依赖 tools 骨架插件 */
    emits: [
      { event: 'session/before-model', mode: 'serial', description: '关口一：模型调用前改写上下文或拦停' },
      { event: 'session/call-model', mode: 'first', description: '执行阶段：首个给出回复的模型服务立即收口' },
      { event: 'session/after-model', mode: 'serial', description: '关口二：模型返回后审查或改写回答' },
      { event: 'session/after-tool', mode: 'serial', description: '关口四：工具执行后审查或改写结果' },
      { event: 'session/new-message', mode: 'emit', description: '通知：会话追加新消息后广播' },
      { event: 'session/change', mode: 'emit', description: '通知：会话状态迁移后广播' },
    ],                                                            /** 发出事件清单 */
    listens: [],                                                  /** 监听事件清单 */
    exports: [
      { name: 'create', kind: 'method', description: '创建或按 ID 复用内存会话实例' },
      { name: 'get', kind: 'method', description: '按会话 ID 获取缓存中的会话实例' },
      { name: 'peek', kind: 'method', description: '只读查看缓存中的会话实例（不刷新 LRU 顺序）' },
      { name: 'list', kind: 'method', description: '列出内存中全部会话的状态行快照' },
      { name: 'listInstances', kind: 'method', description: '按可选条件只读筛选内存会话实例列表（不污染 LRU）' },
      { name: 'listRunning', kind: 'method', description: '列出运行中会话：按机器人过滤 running 会话（可排除自身）' },
      { name: 'stopAllRunning', kind: 'method', description: '批量停止当前全部处于运行中的内存会话' },
      { name: 'getLogPath', kind: 'method', description: '查询指定会话对应的切片日志绝对路径' },
      { name: 'setArchived', kind: 'method', description: '设置会话归档隐藏或恢复状态并同步落盘' },
      { name: 'setTitle', kind: 'method', description: '设置会话简短目的标题（auto 不覆盖 manual）并同步落盘' },
    ],                                                            /** 对外服务成员白名单 */
  };

  /**
   * 初始化会话管理骨架插件：配置内存缓存上限、注册 Bus 会话切片日志接管器并绑定卸载清理。
   * @param {import('cordis').Context} ctx Cordis 上下文句柄。
   * @param {{ readonly maxCached?: number, readonly bus: import('../Bus.ts').Bus }} options 可选缓存上限与总线。
   */
  constructor(ctx, options) {
    super(ctx, 'sessions');
    // ── 步骤 1：绑定总线句柄并初始化内存会话 LRU 缓存表 ──
    /** @private @readonly @type {import('../Bus.ts').Bus} */
    this.bus = options.bus;
    /** @private @readonly @type {Map<string, Session>} */
    this.sessionRecords = new Map();                                           // 20 位 sessionId -> Session 缓存
    let maxCached = DEFAULT_MAX_CACHED_SESSIONS;                               // 内存中保留的最大近期会话条数
    if (options.maxCached !== undefined) maxCached = options.maxCached;
    /** @private @readonly @type {number} */
    this.maxCachedSessions = maxCached;

    // ── 步骤 2：向总线挂载单会话切片日志接管器（把带 sessionId 的日志自动分流至 logs/sessions/<id>.log）──
    /** @private @readonly */
    this.traceSink = new sessionTraceSink.SessionTraceSink({ bus: this.bus });
    this.bus.SetTraceSink(this.traceSink);

    // ── 步骤 3：绑定 Cordis 卸载钩子，停机时先中止全部运行中会话并摘除总线日志接管器 ──
    this.ctx.effect(() => {
      return () => {
        this.stopAllRunning('服务停机');
        this.bus.SetTraceSink(undefined);
      };
    });
  }

  /**
   * 创建或复用内存会话实例，并按容量上限清理最旧空闲会话。
   * @param {import('../types/Types.ts').CreateSessionOptions} [options] 可选会话 ID、类型、模型与种子数据。
   * @returns {Session} 创建或复用的 Session 实例。
   */
  create(options) {
    return sessionTurnHelper.createOrReuseSession({
      sessionRecords: this.sessionRecords,
      maxCachedSessions: this.maxCachedSessions,
      options,
      instantiate: (row) => new Session(this.bus, row),
    });
  }

  /**
   * 按会话 ID 查询缓存中的会话实例并刷新缓存顺位。
   * @param {string} sessionId 目标会话 ID。
   * @returns {Session | undefined} 命中的 Session 实例或 undefined。
   */
  get(sessionId) {
    const cached = this.sessionRecords.get(sessionId);
    if (cached !== undefined) {
      sessionStateHelper.刷新缓存顺序({ map: this.sessionRecords, key: sessionId, value: cached });
    }
    return cached;
  }

  /**
   * 只读查看缓存中的会话实例（不改写 LRU 缓存顺序，供轮询地图与聚合统计使用）。
   * @param {string} sessionId 目标会话 ID。
   * @returns {Session | undefined} 命中的 Session 实例或 undefined。
   */
  peek(sessionId) {
    return this.sessionRecords.get(sessionId);
  }

  /**
   * 列出当前内存缓存中全部会话的状态行快照。
   * @returns {import('../types/Types.ts').SessionRow[]} 内存会话状态行快照数组。
   */
  list() {
    /** @type {import('../types/Types.ts').SessionRow[]} */
    const rows = [];
    for (const item of this.sessionRecords.values()) rows.push(item.row);
    return rows;
  }

  /**
   * 按可选机器人、工作区与状态只读筛选内存会话实例列表（不改写 LRU 缓存顺序）。
   * @param {import('../types/Types.ts').SessionInstanceFilter} [filter] 可选过滤条件。
   * @returns {SessionInstance[]} 符合条件的内存会话实例数组。
   */
  listInstances(filter) {
    return sessionLoopHelper.筛选会话实例({ sessions: this.sessionRecords.values(), filter });
  }

  /**
   * 列出运行中会话：返回同一机器人下 running 状态的内存会话（排除指定会话），按 20 位 ID 升序。
   * @param {import('../types/Types.ts').RunningSessionQuery} query 机器人 ID 与需排除的会话 ID。
   * @returns {SessionInstance[]} 同机器人运行中会话实例列表。
   */
  listRunning(query) {
    return sessionLoopHelper.筛选运行中同Bot会话({ sessions: this.sessionRecords.values(), query });
  }

  /**
   * 批量停止当前全部处于 running 状态的内存会话。
   * @param {string} [reason] 写入被停止会话的终止原因（缺省为 '服务停机'）。
   * @returns {number} 本次实际触发停止的会话数量。
   */
  stopAllRunning(reason = '服务停机') {
    return sessionTurnHelper.stopAllRunningSessions({
      sessions: this.sessionRecords.values(),
      reason,
    });
  }

  /**
   * 查询指定会话对应的单会话切片日志文件绝对路径（托管于 SessionTraceSink）。
   * @param {string} sessionId 会话编号。
   * @returns {string} 切片日志绝对路径（禁用写盘或编号非法时为空串）。
   */
  getLogPath(sessionId) {
    return this.traceSink.getSessionLogPath(sessionId);
  }

  /**
   * 设置会话归档隐藏或恢复状态（停止运行中会话、更新内存缓存并经 session-store 写入 sessions.ext_json）。
   * @param {import('../types/Types.ts').SetSessionArchivedInput} input 会话编号与目标归档布尔值。
   * @returns {Promise<import('../types/Types.ts').SetSessionArchivedResult>} 生效后的归档状态与时间戳。
   */
  setArchived(input) {
    let memSession;
    if (recordUtils.isPlainObject(input) && typeof input.sessionId === 'string') {
      memSession = this.peek(input.sessionId.trim());
    }
    return sessionStateHelper.applySetSessionArchived({
      bus: this.bus,
      memSession,
      input,
    });
  }

  /**
   * 设置会话简短目的标题（规范化为单行 ≤30 字、auto 不覆盖 manual、更新内存缓存并经 session-store 落盘）。
   * @param {import('../types/Types.ts').SetSessionTitleInput} input 会话编号、候选标题与来源标记。
   * @returns {Promise<import('../types/Types.ts').SetSessionTitleResult>} 生效后的标题、来源与更新时间戳。
   */
  setTitle(input) {
    let memSession;
    if (recordUtils.isPlainObject(input) && typeof input.sessionId === 'string') {
      memSession = this.peek(input.sessionId.trim());
    }
    return sessionStateHelper.applySetSessionTitle({
      bus: this.bus,
      memSession,
      input,
    });
  }
}
