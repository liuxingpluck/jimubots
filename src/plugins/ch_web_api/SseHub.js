// @ts-check
/**
 * 积木 AI HTTP 渠道轻量级单会话 SSE 推流管理中心（归属 ch_web_api 插件目录）：
 * 负责维护订阅连接池、发送 session/done 事件帧与 20s 心跳保活，并在结束或断开时清理句柄。
 */

/** 终态会话状态集合。 */
const TERMINAL_STATES = new Set(['done', 'stopped', 'failed', 'archived']);

/** SSE 心跳保活周期毫秒数。 */
const SSE_HEARTBEAT_MS = 20_000;

/**
 * 单会话 SSE 首次建连推流所需的会话状态快照结构。
 * @typedef {Object} SseInitialSnapshot
 * @property {string} state 当前会话运行状态（idle / running / done / stopped / failed / archived）。
 * @property {number} steps 已累计执行的模型推理步数。
 * @property {string} reply 最近一轮回复文本或终止原因说明。
 * @property {string} botId 关联机器人配置 ID。
 * @property {string} botName 关联机器人显示名称。
 * @property {string} model 当前绑定的模型标识（provider/model）。
 * @property {string} kind 会话类型标识（front / work）。
 */

/**
 * 单个活跃 SSE 客户端连接句柄契约。
 * @typedef {Object} SseStreamHandle
 * @property {(chunk: string) => void} write 向客户端响应流写入 SSE 文本帧或心跳注释。
 * @property {() => void} end 清理心跳定时器并优雅结束当前 SSE 响应流。
 */

/**
 * 格式化单条 SSE 数据帧文本。
 * @param {{ readonly eventName: string, readonly payload: unknown }} input 事件类型名与 JSON 载荷对象。
 * @returns {string} 标准 SSE 帧字符串。
 */
function formatSseFrame(input) {
  return `event: ${input.eventName}\ndata: ${JSON.stringify(input.payload)}\n\n`;
}

/** 轻量级单会话 SSE 订阅流管理中心。 */
export class WebSseHub {
  /** 初始化订阅流映射表。 */
  constructor() {
    /** @private @readonly @type {Map<string, Set<SseStreamHandle>>} */
    this.streamsBySession = new Map();
  }

  /**
   * 为请求建立实时 SSE 响应流，并在流终结或断开时自动回收定时器与句柄。
   * @param {{
   *   readonly sessionId: string,
   *   readonly req: import('fastify').FastifyRequest,
   *   readonly reply: import('fastify').FastifyReply,
   *   readonly snapshot: SseInitialSnapshot,
   * }} input 会话编号、HTTP 请求响应对象与状态快照。
   * @returns {void} 无返回值。
   */
  attachStream(input) {
    const sessionId = input.sessionId;
    const req = input.req;
    const reply = input.reply;
    const snapshot = input.snapshot;
    // 接管 Fastify 底层响应流，自行下发 SSE 响应头并维持持久连接。
    void reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    if (typeof reply.raw.flushHeaders === 'function') {
      reply.raw.flushHeaders();
    }
    reply.raw.write(': stream-open\n\n');

    let closed = false;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let heartbeat;
    /** @type {Set<SseStreamHandle> | undefined} */
    let activeGroup = this.streamsBySession.get(sessionId);
    if (activeGroup === undefined) {
      activeGroup = new Set();
      this.streamsBySession.set(sessionId, activeGroup);
    }

    /** @type {SseStreamHandle} */
    const handle = {
      /**
       * 向当前连接的客户端响应流写入单段 SSE 数据帧或心跳注释。
       * @param {string} chunk 待写入的 SSE 文本块。
       * @returns {void} 无返回值。
       */
      write(chunk) {
        if (!closed && !reply.raw.writableEnded) {
          reply.raw.write(chunk);
        }
      },
      /**
       * 结束当前 SSE 响应流并触发定时器与连接句柄资源释放。
       * @returns {void} 无返回值。
       */
      end() {
        cleanup();
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      },
    };

    /**
     * 幂等释放心跳定时器并从会话订阅池摘除当前连接句柄。
     * @returns {void} 无返回值。
     */
    const cleanup = () => {
      // 防止 req.close / reply.close / end() 多路径并发触发导致重复清理。
      if (closed) return;

      closed = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
      }
      if (activeGroup !== undefined) {
        activeGroup.delete(handle);
        if (activeGroup.size === 0) {
          this.streamsBySession.delete(sessionId);
        }
      }
    };

    heartbeat = setInterval(() => {
      handle.write(': ping\n\n');
    }, SSE_HEARTBEAT_MS);
    // 调用 unref() 避免空转心跳定时器阻止服务端优雅停机退出。
    heartbeat.unref();

    req.raw.on('close', cleanup);
    reply.raw.on('close', cleanup);
    activeGroup.add(handle);

    const sessionPayload = {
      sessionId,
      state: snapshot.state,
      status: snapshot.state,
      botId: snapshot.botId,
      botName: snapshot.botName,
      steps: snapshot.steps,
      reply: snapshot.reply,
      model: snapshot.model,
      kind: snapshot.kind,
      updatedAt: Date.now(),
    };
    handle.write(formatSseFrame({ eventName: 'session', payload: sessionPayload }));

    // 若建连瞬间会话已到达终态，首推 session 后立即补发 done 并收口关闭连接。
    if (TERMINAL_STATES.has(snapshot.state)) {
      handle.write(
        formatSseFrame({
          eventName: 'done',
          payload: {
            ok: snapshot.state === 'done',
            sessionId,
            state: snapshot.state,
            status: snapshot.state,
            botId: snapshot.botId,
            botName: snapshot.botName,
            steps: snapshot.steps,
            reply: snapshot.reply,
            updatedAt: Date.now(),
          },
        }),
      );
      handle.end();
    }
  }

  /**
   * 在会话状态迁移时向订阅流推送 `session` 帧，终态自动补发 `done` 帧并收尾关闭。
   * @param {{
   *   readonly session: import('../../Types.ts').SessionInstance,
   *   readonly prevState: string,
   * }} input 会话实例与迁移前状态。
   */
  broadcastSessionChange(input) {
    const session = input.session;
    const sessionId = session.row.id;
    const group = this.streamsBySession.get(sessionId);
    if (group === undefined || group.size === 0) return;

    const botId = session.读取扩展数据('botId');
    const botName = session.读取扩展数据('botName');
    const nowMs = Date.now();
    const sessionFrame = formatSseFrame({
      eventName: 'session',
      payload: {
        sessionId,
        state: session.row.state,
        status: session.row.state,
        prevState: input.prevState,
        botId,
        botName,
        steps: session.row.steps,
        reply: session.row.reply,
        model: session.row.model,
        kind: session.row.kind,
        updatedAt: nowMs,
      },
    });

    const isTerminal = TERMINAL_STATES.has(session.row.state);
    let doneFrame = '';
    if (isTerminal) {
      doneFrame = formatSseFrame({
        eventName: 'done',
        payload: {
          ok: session.row.state === 'done',
          sessionId,
          state: session.row.state,
          status: session.row.state,
          botId,
          botName,
          steps: session.row.steps,
          reply: session.row.reply,
          updatedAt: nowMs,
        },
      });
    }

    for (const client of [...group]) {
      client.write(sessionFrame);
      if (isTerminal) {
        client.write(doneFrame);
        client.end();
      }
    }
  }

  /** 关闭全部活跃 SSE 长连接（停机清理用）。 */
  closeAll() {
    for (const group of this.streamsBySession.values()) {
      for (const client of [...group]) {
        client.end();
      }
    }
    this.streamsBySession.clear();
  }
}
