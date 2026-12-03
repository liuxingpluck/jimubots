// @ts-check
/**
 * 积木 AI 会话骨架服务（Cordis Service: sessions）：
 * 管理会话状态机与模型/工具三段式循环，全部跨模块调用与事件派发经 Bus 强类型门面执行。
 */
import * as cordis from 'cordis';
import * as recordUtils from './utils/RecordUtils.js';
import * as sessionUtils from './utils/SessionUtils.js';

/** 单场会话防极端死循环的默认安全步数上限（支持 meta.maxSteps 正整数覆盖）。 */
const MAX_LOOP_STEPS = 40;

/** 默认内存中保留的最近会话上限。 */
const DEFAULT_MAX_CACHED_SESSIONS = 200;

/**
 * @typedef {import('./Types.ts').SessionInstance} SessionInstance
 */

/**
 * 按 20 位会话 ID 升序比较（即按创建时间先后）。
 * 建议英文：compareSessionId
 * @param {import('./Types.ts').SessionInstance} left 左侧会话。
 * @param {import('./Types.ts').SessionInstance} right 右侧会话。
 * @returns {number} 排序比较值。
 */
function 按会话编号升序(left, right) {
  return left.row.id.localeCompare(right.row.id);
}

/**
 * 单场会话实例：持有消息历史与推进主循环。
 * @implements {SessionInstance}
 */
export class Session {
  /**
   * 构造单场会话实例（由 Sessions.create 统一创建与缓存）。
   * @param {import('./Bus.ts').Bus} bus 总线显式门面实例。
   * @param {import('./Types.ts').SessionRow} row 初始或恢复的会话状态行。
   */
  constructor(bus, row) {
    /** @readonly @type {import('./Types.ts').SessionRow} */
    this.row = row;
    /** @readonly @type {import('./Types.ts').SessionMessage[]} */
    this.messages = [];
    /** @readonly @type {import('./Types.ts').QueuedAppendMessage[]} */
    this.appendMessages = [];
    /** @private @readonly @type {import('./Bus.ts').Bus} */
    this.bus = bus;
    /** @private @type {AbortController | undefined} */
    this.abortController = undefined;
    /** @private @type {boolean} */
    this.stopRequested = false;
    /** @type {number} */
    this.runStartedAt = 0;
  }

  /**
   * 统一消息追加入口：校验非已归档状态后将消息顺序压入待搬运队列 appendMessages（运行中绝不直接改写 messages）。
   * @param {import('./Types.ts').AppendMessageInput} input 待追加消息正文与可选时间戳。
   */
  appendMessage(input) {
    if (this.row.state === 'archived') {
      throw new Error(`会话 ${this.row.id} 已归档，禁止追加消息`);
    }
    if (typeof input !== 'object' || input === null || typeof input.content !== 'string') {
      throw new Error('追加消息必须提供字符串类型的 content 字段');
    }
    let createdAt = Date.now();
    if (typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)) {
      createdAt = input.createdAt;
    }
    this.appendMessages.push({ role: 'user', content: input.content, createdAt });
  }

  /**
   * 兼容追加用户消息入口：委派给 appendMessage，非运行态立即搬运并广播持久化。
   * @param {string} text 用户输入消息文本。
   */
  send(text) {
    this.appendMessage({ content: text });
    if (this.row.state !== 'running') {
      this.bus.runWithSession({
        sessionId: this.row.id,
        fn: () => {
          this.drainAppendMessages();
        },
      });
    }
  }

  /**
   * 外部或关口主动喊停本轮会话：中止进行中的异步请求并切为 stopped。
   * @param {string} reason 终止原因说明。
   */
  stop(reason) {
    this.stopRequested = true;
    if (this.abortController !== undefined) {
      this.abortController.abort();
    }
    this.row.reply = reason;
    this.bus.runWithSession({
      sessionId: this.row.id,
      fn: () => {
        this.切换状态('stopped');
      },
    });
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
   * @param {import('./Types.ts').SessionExtraDataInput} input 扩展键名与可序列化值。
   */
  写入扩展数据(input) {
    // 拒绝写入原型污染保留键，确保会话扩展字典安全。
    if (recordUtils.RESERVED_PROTO_KEYS.has(input.key)) {
      throw new Error(`非法会话扩展键名：${input.key}`);
    }
    this.row.meta[input.key] = input.value;
  }

  /**
   * 推进会话主循环直到产回复、被关口喊停、达兜底上限或异常收敛为 failed。
   * @returns {Promise<import('./Types.ts').SessionRow>} 推进完成后的最终会话状态行快照。
   */
  async run() {
    // 拦截已归档会话启动，并防止同一会话实例并发重入主循环。
    if (this.row.state === 'archived') {
      throw new Error(`会话 ${this.row.id} 已归档，禁止继续运行`);
    }
    if (this.row.state === 'running') return this.row;

    return this.bus.runWithSession({
      sessionId: this.row.id,
      fn: async () => {
        this.stopRequested = false;
        this.abortController = new AbortController();
        const abortSignal = this.abortController.signal;
        this.runStartedAt = Date.now();
        this.切换状态('running');

        try {
          const maxLoopSteps = this.解析最大步数();
          for (let step = 0; step < maxLoopSteps; step += 1) {
            const stepOutcome = await this.runOneStep(abortSignal);
            if (stepOutcome === 'halt') return this.row;
          }
          this.row.reply = '停止：达到最大循环步数上限';
          this.切换状态('stopped');
          return this.row;
        } catch (loopError) {
          // 外部 stop 中止在途请求引发的异常属预期收尾：保持 stopped 状态与停止原因，不改判 failed。
          if (abortSignal.aborted || this.stopRequested) return this.row;

          // 捕获主循环未预料异常并收敛为 failed 状态，避免未处理拒绝拖垮进程。
          this.row.reply = recordUtils.getErrorMessage(loopError);
          this.切换状态('failed');
          return this.row;
        }
      },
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
   * 执行单步模型推理循环：依次经过 before-model（前置）、call-model（执行）与 after-model（后置），按需分派工具。
   * @private
   * @param {AbortSignal} abortSignal 本轮运行的中止控制信号。
   * @returns {Promise<'continue' | 'halt'>} `'continue'` 继续下一步，`'halt'` 本轮终止。
   */
  async runOneStep(abortSignal) {
    if (this.stopRequested || this.row.state !== 'running' || abortSignal.aborted) return 'halt';

    this.drainAppendMessages();
    this.row.steps += 1;
    const tools = this.bus.callFn({
      from: 'sessions',
      plugin: 'tools',
      fn: 'listForKind',
      args: [this.row.kind],
      reason: '读取当前会话类型可见的工具定义清单',
    });
    /** @type {import('./Types.ts').ChatRequest} */
    const chatRequest = {
      session: this,                    /** 当前关联的会话实例 */
      model: this.row.model,            /** 本轮使用的模型标识 */
      system: [],                       /** 待插件注入的系统提示词数组 */
      tools,                            /** 当前会话类型可见的工具清单 */
      messages: [...this.messages],     /** 截至本步的历史消息拷贝 */
      signal: abortSignal,              /** 本轮运行的中止控制信号 */
    };

    // 阶段一（前置关口）：仅询问各插件是否要改写提示词/上下文或拦停，绝不在此调模型。
    await this.bus.emit({
      from: 'sessions',
      event: 'session/before-model',
      mode: 'serial',
      payload: chatRequest,
      reason: '关口一：模型调用前注入提示词、改写上下文或拦停',
    });
    if (chatRequest.stop !== undefined) {
      this.stop(chatRequest.stop);
      return 'halt';
    }
    if (abortSignal.aborted || this.row.state !== 'running') return 'halt';

    // 阶段二（模型执行）：以 first 语义触发 session/call-model，首个回写并收口的模型服务立即结束。
    await this.bus.emit({
      from: 'sessions',
      event: 'session/call-model',
      mode: 'first',
      payload: chatRequest,
      reason: '执行阶段：派发首个模型运行服务回写 answer 并收口',
    });
    if (chatRequest.stop !== undefined) {
      this.stop(chatRequest.stop);
      return 'halt';
    }
    if (abortSignal.aborted || this.row.state !== 'running') return 'halt';

    // 无任何模型服务回写 answer 时显式收敛为 failed（严禁假回复兜底）。
    if (chatRequest.answer === undefined) {
      this.row.reply = '失败：未挂载响应 session/call-model 的模型服务';
      this.切换状态('failed');
      return 'halt';
    }

    // 阶段三（后置关口）：模型返回后允许各插件审查、改写或拦停。
    /** @type {import('./Types.ts').AnsweredRequest} */
    const answeredRequest = { ...chatRequest, answer: chatRequest.answer };
    await this.bus.emit({
      from: 'sessions',
      event: 'session/after-model',
      mode: 'serial',
      payload: answeredRequest,
      reason: '关口二：模型返回后审查、改写回答或拦停',
    });
    if (answeredRequest.stop !== undefined) {
      this.stop(answeredRequest.stop);
      return 'halt';
    }
    if (abortSignal.aborted || this.row.state !== 'running') return 'halt';

    const replyText = answeredRequest.answer.text;
    const toolCalls = answeredRequest.answer.toolCalls;
    this.追加消息({ role: 'assistant', text: replyText, toolCalls, timestamp: Date.now() });
    if (toolCalls.length === 0) {
      if (this.appendMessages.length > 0 && !this.stopRequested && !abortSignal.aborted) {
        return 'continue';
      }

      this.row.reply = replyText;
      this.切换状态('done');
      return 'halt';
    }
    return this.executeToolCalls({ toolCalls, signal: abortSignal });
  }

  /**
   * 顺序执行模型请求的工具调用，逐个经关口三/关口四审查并写入历史；中途喊停或抛错时为剩余调用补写中止结果。
   * @private
   * @param {{
   *   readonly toolCalls: readonly import('./Types.ts').ToolCall[],
   *   readonly signal: AbortSignal,
   * }} input 工具调用列表与中止控制信号。
   * @returns {Promise<'continue' | 'halt'>} 关口四喊停返回 `'halt'`，否则返回 `'continue'`。
   */
  async executeToolCalls(input) {
    let doneCount = 0;
    try {
      for (const toolCall of input.toolCalls) {
        // 经 Tools.execute 过关口三执行单个工具，再过关口四审查或改写结果后追加进历史。
        const toolOutcome = await this.bus.callFn({
          from: 'sessions',
          plugin: 'tools',
          fn: 'execute',
          args: [{ call: toolCall, session: this, signal: input.signal }],
          reason: '经关口三审查并执行单次工具调用',
        });
        /** @type {import('./Types.ts').ToolDone} */
        const toolDone = { session: this, call: toolCall, outcome: toolOutcome };
        await this.bus.emit({
          from: 'sessions',
          event: 'session/after-tool',
          mode: 'serial',
          payload: toolDone,
          reason: '关口四：工具执行后审查或改写输出',
        });
        this.追加消息({
          role: 'toolResult',
          text: toolDone.outcome.text,
          toolCallId: toolCall.id,
          isError: toolDone.outcome.isError,
          timestamp: Date.now(),
        });
        doneCount += 1;
        if (toolDone.stop !== undefined) {
          this.stop(toolDone.stop);
          return 'halt';
        }
        if (input.signal.aborted || this.row.state !== 'running') return 'halt';
      }
      return 'continue';
    } finally {
      // 中途喊停或抛错时，为剩余未回写结果的工具调用逐个补写中止结果，保证下轮 tool_calls 与 tool 消息成对。
      for (const skipped of input.toolCalls.slice(doneCount)) {
        const text = '未执行：本轮工具链已中止';
        this.追加消息({ role: 'toolResult', text, toolCallId: skipped.id, isError: true, timestamp: Date.now() });
      }
    }
  }

  /**
   * 向会话内存历史追加消息并广播 session/new-message 通知。
   * 建议英文：appendMessage
   * @private
   * @param {import('./Types.ts').SessionMessage} newMessage 待追加的结构化会话消息。
   */
  追加消息(newMessage) {
    this.messages.push(newMessage);
    this.bus.emit({
      from: 'sessions',
      event: 'session/new-message',
      mode: 'emit',
      payload: { session: this, message: newMessage },
      reason: '会话追加新消息，广播通知存储与旁听模块',
    });
  }

  /**
   * 切换会话状态并在状态变化时广播 session/change 通知。
   * 建议英文：changeState
   * @private
   * @param {import('./Types.ts').SessionState} nextState 目标会话状态。
   */
  切换状态(nextState) {
    const prevState = this.row.state;
    if (prevState === nextState) return;

    this.row.state = nextState;
    this.bus.emit({
      from: 'sessions',
      event: 'session/change',
      mode: 'emit',
      payload: { session: this, prevState },
      reason: '会话状态发生迁移，广播最新运行状态快照',
    });
  }

  /**
   * 解析单场会话允许的最大推理步数上限（默认 40，meta.maxSteps 为合法正整数时允许覆盖）。
   * 建议英文：resolveMaxLoopSteps
   * @private
   * @returns {number} 合法正整数步数上限。
   */
  解析最大步数() {
    const rawMax = this.读取扩展数据('maxSteps');
    if (typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax > 0) {
      return rawMax;
    }
    return MAX_LOOP_STEPS;
  }
}

/** Cordis 会话管理服务：创建、复用、缓存清理与索引会话实例。 */
export class Sessions extends cordis.Service {
  static inject = ['tools'];  /** 声明前置依赖 tools 骨架服务 */

  /**
   * 模块自声明能力清单：声明模型/工具六大事件语义与允许外部调用的会话管理方法白名单。
   * @type {import('./Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'sessions',                                             /** 模块唯一名称 */
    serviceKey: 'sessions',                                       /** 挂载到 Cordis 上下文的服务键名 */
    summary: '管理会话状态机与模型/工具主循环，驱动 serial / first / emit 三类事件',    /** 模块核心职责 */
    inject: ['tools'],                                            /** 依赖 tools 骨架服务 */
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
      { name: 'list', kind: 'method', description: '列出内存中全部会话的状态行快照' },
      { name: 'listRunning', kind: 'method', description: '列出运行中会话：按机器人过滤 running 会话（可排除自身）' },
      { name: 'getLogPath', kind: 'method', description: '查询指定会话对应的切片日志绝对路径' },
    ],                                                            /** 对外服务成员白名单 */
  };

  /**
   * 初始化会话管理服务、配置内存缓存上限并保存总线门面。
   * @param {import('cordis').Context} ctx Cordis 上下文句柄。
   * @param {{ readonly maxCached?: number, readonly bus: import('./Bus.ts').Bus }} options 可选缓存上限与总线。
   */
  constructor(ctx, options) {
    super(ctx, 'sessions');
    /** @private @readonly @type {import('./Bus.ts').Bus} */
    this.bus = options.bus;
    /** @private @readonly @type {Map<string, Session>} */
    this.sessionRecords = new Map();
    let maxCached = DEFAULT_MAX_CACHED_SESSIONS;
    if (options.maxCached !== undefined) {
      maxCached = options.maxCached;
    }
    /** @private @readonly @type {number} */
    this.maxCachedSessions = maxCached;

    // 停机或插件卸载时主动中止全部运行中会话，防止在途请求阻塞优雅关闭。
    this.ctx.effect(() => {
      return () => {
        for (const session of this.sessionRecords.values()) {
          if (session.row.state === 'running') {
            session.stop('服务停机');
          }
        }
      };
    });
  }

  /**
   * 创建或复用内存会话实例，并按容量上限清理最旧空闲会话。
   * @param {import('./Types.ts').CreateSessionOptions} [options] 可选会话 ID、类型、模型与种子数据。
   * @returns {Session} 创建或复用的 Session 实例。
   */
  create(options) {
    let sessionId = '';
    if (options !== undefined && options.id !== undefined) {
      sessionId = options.id;
    }
    if (sessionId.length === 0) {
      sessionId = recordUtils.generateId20();
    }

    const existing = this.sessionRecords.get(sessionId);
    // 命中已有会话时按需覆盖模型并刷新缓存顺序，避免重复创建同 ID 会话。
    if (existing !== undefined) {
      if (options !== undefined && options.model !== undefined) {
        existing.row.model = options.model;
      }
      sessionUtils.刷新缓存顺序({ map: this.sessionRecords, key: sessionId, value: existing });
      return existing;
    }

    const created = new Session(this.bus, sessionUtils.构造初始会话行({ id: sessionId, options }));
    if (options !== undefined && options.seed !== undefined && options.seed.messages !== undefined) {
      created.messages.push(...options.seed.messages);
    }
    sessionUtils.刷新缓存顺序({ map: this.sessionRecords, key: sessionId, value: created });
    this.清理多余空闲会话();
    return created;
  }

  /**
   * 按会话 ID 查询缓存中的会话实例并刷新缓存顺位。
   * @param {string} sessionId 目标会话 ID。
   * @returns {Session | undefined} 命中的 Session 实例或 undefined。
   */
  get(sessionId) {
    const cached = this.sessionRecords.get(sessionId);
    if (cached !== undefined) {
      sessionUtils.刷新缓存顺序({ map: this.sessionRecords, key: sessionId, value: cached });
    }
    return cached;
  }

  /**
   * 列出当前内存缓存中全部会话的状态行快照。
   * @returns {import('./Types.ts').SessionRow[]} 内存会话状态行快照数组。
   */
  list() {
    /** @type {import('./Types.ts').SessionRow[]} */
    const rows = [];
    for (const item of this.sessionRecords.values()) {
      rows.push(item.row);
    }
    return rows;
  }

  /**
   * 列出运行中会话：返回同一机器人下 running 状态的内存会话（排除指定会话），按 20 位 ID 升序。
   * @param {import('./Types.ts').RunningSessionQuery} query 机器人 ID 与需排除的会话 ID。
   * @returns {Session[]} 同机器人运行中会话实例列表。
   */
  listRunning(query) {
    /** @type {Session[]} */
    const matched = [];
    let expectedScope = '';
    if (typeof query.scopeKey === 'string') {
      expectedScope = query.scopeKey;
    }
    for (const session of this.sessionRecords.values()) {
      const isRunning = session.row.state === 'running';
      const isExcluded = session.row.id === query.excludeId;
      const isSameBot = session.读取扩展数据('botId') === query.botId;
      const rawScope = session.读取扩展数据('scopeKey');
      let sessionScope = '';
      if (typeof rawScope === 'string') {
        sessionScope = rawScope;
      }
      if (isRunning && !isExcluded && isSameBot && sessionScope === expectedScope) {
        matched.push(session);
      }
    }
    matched.sort(按会话编号升序);
    return matched;
  }

  /**
   * 查询指定会话对应的单会话切片日志文件绝对路径。
   * @param {string} sessionId 会话编号。
   * @returns {string} 切片日志绝对路径（禁用写盘或编号非法时为空串）。
   */
  getLogPath(sessionId) {
    return this.bus.getSessionLogPath(sessionId);
  }

  /**
   * 当缓存超过上限时，从最旧条目开始清理非 running 空闲会话。
   * 建议英文：cleanExtraIdleSessions
   * @private
   */
  清理多余空闲会话() {
    if (this.sessionRecords.size <= this.maxCachedSessions) return;

    for (const [id, session] of this.sessionRecords.entries()) {
      if (this.sessionRecords.size <= this.maxCachedSessions) {
        break;
      }
      // 仅清理非 running 会话，避免驱逐正在推进主循环的活跃实例。
      if (session.row.state !== 'running') {
        this.sessionRecords.delete(id);
      }
    }
  }
}
