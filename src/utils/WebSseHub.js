// @ts-check
/**
 * 积木 AI HTTP 渠道轻量级单会话 SSE 推流管理中心：
 * 负责维护订阅连接池、发送 session/done 事件帧与 20s 心跳保活，并在结束或断开时清理句柄。
 */

/** 终态会话状态集合。 */
const TERMINAL_STATES = new Set(['done', 'stopped', 'failed']);

/** SSE 心跳保活周期毫秒数。 */
const SSE_HEARTBEAT_MS = 20_000;

/**
 * @typedef {{
 *   readonly state: string,
 *   readonly steps: number,
 *   readonly reply: string,
 *   readonly botId: string,
 *   readonly botName: string,
 *   readonly model: string,
 *   readonly kind: string,
 * }} SseInitialSnapshot
 */

/**
 * 格式化单条 SSE 数据帧文本。
 * @param {string} eventName 事件类型名。
 * @param {unknown} payload JSON 载荷对象。
 * @returns {string} 标准 SSE 帧字符串。
 */
function formatSseFrame(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** 轻量级单会话 SSE 订阅流管理中心。 */
export class WebSseHub {
  /** 初始化订阅流映射表。 */
  constructor() {
    /** @private @readonly @type {Map<string, Set<{ write: (chunk: string) => void, end: () => void }>>} */
    this.streamsBySession = new Map();
  }

  /**
   * 为请求建立实时 SSE 响应流，并在流终结或断开时自动回收定时器与句柄。
   * @param {string} sessionId 目标会话编号。
   * @param {import('fastify').FastifyRequest} req Fastify 请求对象。
   * @param {import('fastify').FastifyReply} reply Fastify 响应对象。
   * @param {SseInitialSnapshot} snapshot 当前会话状态快照。
   */
  attachStream(sessionId, req, reply, snapshot) {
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
    /** @type {Set<{ write: (chunk: string) => void, end: () => void }> | undefined} */
    let activeGroup = this.streamsBySession.get(sessionId);
    if (activeGroup === undefined) {
      activeGroup = new Set();
      this.streamsBySession.set(sessionId, activeGroup);
    }

    /** @type {{ write: (chunk: string) => void, end: () => void }} */
    const handle = {
      /** 写入 SSE 文本块。 */
      write(chunk) {
        if (!closed && !reply.raw.writableEnded) {
          reply.raw.write(chunk);
        }
      },
      /** 结束当前 SSE 响应流并触发资源释放。 */
      end() {
        cleanup();
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      },
    };

    const cleanup = () => {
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
    handle.write(formatSseFrame('session', sessionPayload));

    if (TERMINAL_STATES.has(snapshot.state)) {
      handle.write(
        formatSseFrame('done', {
          ok: snapshot.state === 'done',
          sessionId,
          state: snapshot.state,
          status: snapshot.state,
          botId: snapshot.botId,
          botName: snapshot.botName,
          steps: snapshot.steps,
          reply: snapshot.reply,
          updatedAt: Date.now(),
        }),
      );
      handle.end();
    }
  }

  /**
   * 在会话状态迁移时向订阅流推送 `session` 帧，终态自动补发 `done` 帧并收尾关闭。
   * @param {import('../Types.ts').SessionInstance} session 内存会话实例。
   * @param {string} prevState 迁移前状态。
   */
  broadcastSessionChange(session, prevState) {
    const sessionId = session.row.id;
    const group = this.streamsBySession.get(sessionId);
    if (group === undefined || group.size === 0) return;

    const botId = session.读取扩展数据('botId');
    const botName = session.读取扩展数据('botName');
    const nowMs = Date.now();
    const sessionFrame = formatSseFrame('session', {
      sessionId,
      state: session.row.state,
      status: session.row.state,
      prevState,
      botId,
      botName,
      steps: session.row.steps,
      reply: session.row.reply,
      model: session.row.model,
      kind: session.row.kind,
      updatedAt: nowMs,
    });

    const isTerminal = TERMINAL_STATES.has(session.row.state);
    let doneFrame = '';
    if (isTerminal) {
      doneFrame = formatSseFrame('done', {
        ok: session.row.state === 'done',
        sessionId,
        state: session.row.state,
        status: session.row.state,
        botId,
        botName,
        steps: session.row.steps,
        reply: session.row.reply,
        updatedAt: nowMs,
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
