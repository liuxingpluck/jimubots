/**
 * 单个会话的实时 SSE 推送流控制器、游标解析与标准帧格式化模块。
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as checks from '../../../utils/Checks.ts';
import type { TraceEventItem } from '../../../types/Trace.ts';
import type { QueueChange } from '../../agent-core/BotIngressTypes.ts';
import type { TraceService } from '../../trace/index.ts';
import * as routeTypes from './Types.ts';

/**
 * 解析 SSE 断线续传游标（`Last-Event-ID` 有效非负整数优先于 `?afterSeq=`，避免 EventSource 重连回放重复帧）。
 * @param req Fastify 请求对象。
 * @returns 非负整数起点游标或 400 错误提示。
 */
export function parseSseAfterSeq(
  req: FastifyRequest,
): { readonly ok: true; readonly afterSeq: number } | { readonly ok: false; readonly error: string } {
  //G 红军 P2-2：浏览器 EventSource 重连会携带原 URL（含 ?afterSeq=0）与最新 Last-Event-ID，必须优先采用 Last-Event-ID。
  const rawLastEventId = req.headers['last-event-id'];
  let lastEventText: string | undefined;
  if (typeof rawLastEventId === 'string') {
    lastEventText = rawLastEventId.trim();
  }
  if (Array.isArray(rawLastEventId) && typeof rawLastEventId[0] === 'string') {
    lastEventText = rawLastEventId[0].trim();
  }
  if (lastEventText !== undefined && lastEventText.length > 0 && routeTypes.NON_NEGATIVE_INT_RE.test(lastEventText)) {
    const parsedHeaderSeq = Number(lastEventText);
    if (Number.isSafeInteger(parsedHeaderSeq)) return { ok: true, afterSeq: parsedHeaderSeq };
  }

  if (checks.isRecord(req.query) && req.query.afterSeq !== undefined && req.query.afterSeq !== '') {
    if (typeof req.query.afterSeq !== 'string' || !routeTypes.NON_NEGATIVE_INT_RE.test(req.query.afterSeq.trim())) {
      return { ok: false, error: 'afterSeq 必须为非负整数' };
    }
    const parsedQuerySeq = Number(req.query.afterSeq.trim());
    if (!Number.isSafeInteger(parsedQuerySeq)) return { ok: false, error: 'afterSeq 超出安全整数范围' };

    return { ok: true, afterSeq: parsedQuerySeq };
  }

  return { ok: true, afterSeq: 0 };
}

/**
 * 构造单条标准 SSE 数据帧字符串。
 * @param input 事件名、可选序号 ID 与 JSON 载荷。
 * @returns 符合 `text/event-stream` 规范的帧文本。
 */
export function formatSseFrame(input: {
  readonly id?: string;       /** 可选事件序号 ID */
  readonly event: string;     /** 事件类型名 */
  readonly data: unknown;     /** JSON 序列化载荷 */
}): string {
  let frame = '';
  if (input.id !== undefined) {
    frame += `id: ${input.id}\n`;
  }
  frame += `event: ${input.event}\n`;
  frame += `data: ${JSON.stringify(input.data)}\n\n`;
  return frame;
}

/**
 * 单个会话的实时 SSE 推送流控制器：
 * 负责串行化 `ctx.trace` 增量 `seq` 推送、会话状态广播、心跳保活，并在客户端断开或插件停机时彻底释放资源。
 */
export class SseSessionStream {
  readonly sessionId: string;                                            /** 订阅的目标会话 ID */
  private readonly req: FastifyRequest;                                  /** 原始请求对象（用于监听 close） */
  private readonly reply: FastifyReply;                                  /** Fastify 响应对象（hijack 后直写 raw） */
  private readonly getTraceService: () => TraceService | undefined;      /** 按需获取可选 trace 服务 */
  private readonly allowTrace: boolean;                                  /** T0 安全开关：guest 账号严禁推送 event: trace */
  private readonly onClosed: (stream: SseSessionStream) => void;         /** 清理注销回调 */
  private readonly onFrameSent: (() => void) | undefined;                /** 实际发出 SSE 数据帧时的统计回调 */
  private lastSentSeq: number;                                           /** 当前流已发出的最大 trace seq 游标 */
  private closed = false;                                                /** 流是否已关闭 */
  private finalizing = false;                                            /** 流是否已进入终态收尾阶段 */
  private sentTerminalSession = false;                                   /** 是否已向该流发出终态 session 事件 */
  private sentDoneEvent = false;                                         /** 是否已发出 done 事件 */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;    /** 定期心跳定时器 */
  private pollTimer: ReturnType<typeof setInterval> | undefined;         /** 可选 trace 兜底轮询定时器 */
  private pumpTail: Promise<void> = Promise.resolve();                   /** 串行化 trace 查询与推送的 Promise 链 */
  private pumpQueued = false;                                            /** 是否有尚未启动的待排空请求 */
  private readonly handleRawClose: () => void;                           /** 绑定到 req.raw / reply.raw 的断开清理句柄 */

  /**
   * 构造单个 SSE 会话流控制器。
   * @param params 会话 ID、Fastify 请求/响应对象、起始游标与清理回调。
   */
  constructor(params: {
    readonly sessionId: string;                                      /** 目标会话 ID */
    readonly req: FastifyRequest;                                    /** Fastify 请求对象 */
    readonly reply: FastifyReply;                                    /** Fastify 响应对象 */
    readonly afterSeq: number;                                       /** 断线续传起始游标 */
    readonly getTraceService: () => TraceService | undefined;        /** 可选 trace 服务访问器 */
    readonly allowTrace?: boolean;                                   /** 是否允许推送 event: trace（guest 必须为 false） */
    readonly onClosed: (stream: SseSessionStream) => void;           /** 流关闭注销回调 */
    readonly onFrameSent?: () => void;                               /** 可选真实发送 SSE 帧计数回调 */
  }) {
    this.sessionId = params.sessionId;
    this.req = params.req;
    this.reply = params.reply;
    this.lastSentSeq = params.afterSeq;
    this.getTraceService = params.getTraceService;
    this.allowTrace = params.allowTrace !== false;
    this.onClosed = params.onClosed;
    this.onFrameSent = params.onFrameSent;
    this.handleRawClose = (): void => {
      this.close();
    };
  }

  /**
   * 启动 SSE 响应头传输、挂接断开监听器并启动心跳与轨迹增量推送定时器。
   * @param heartbeatMs 心跳间隔毫秒数。
   */
  start(heartbeatMs: number): void {
    this.reply.hijack();
    this.reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',    /** 标准 SSE 媒体类型 */
      'cache-control': 'no-cache, no-transform',             /** 禁止代理缓存或改写流 */
      connection: 'keep-alive',                              /** 保持长连接 */
      'x-accel-buffering': 'no',                             /** 禁用 Nginx 响应缓冲 */
    });
    this.reply.raw.flushHeaders?.();
    //M 立即发送轻量 SSE 注释帧，使反向代理与客户端 fetch 在首条模型输出前即刻就绪。
    this.writeRaw(': stream-open\n\n');

    //M 监听底层连接关闭与响应结束事件，第一时间回收定时器防泄漏。
    this.req.raw.on('close', this.handleRawClose);
    this.reply.raw.on('close', this.handleRawClose);

    this.heartbeatTimer = setInterval(() => {
      this.writeRaw(': ping\n\n');
    }, heartbeatMs);
    this.heartbeatTimer.unref();

    if (this.allowTrace && this.getTraceService() !== undefined) {
      this.pollTimer = setInterval(() => {
        this.schedulePump();
      }, routeTypes.TRACE_FALLBACK_POLL_MS);
      this.pollTimer.unref();
    }
  }

  /**
   * 获取当前已发送的最大 trace seq 游标（供架构观测统计读取）。
   * @returns 最近推送的 seq 游标。
   */
  getLastSentSeq(): number {
    return this.lastSentSeq;
  }

  /**
   * 判定流是否已经关闭。
   * @returns 已关闭返回 true。
   */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * 判定是否已进入终态收尾阶段。
   * @returns 正在或已完成收尾返回 true。
   */
  isFinalizing(): boolean {
    return this.finalizing;
  }

  /**
   * 调度一次异步串行 trace 增量拉取并推送给客户端（同流合并抖动、绝不并发重发）。
   */
  schedulePump(): void {
    if (!this.allowTrace || this.closed || this.finalizing || this.pumpQueued) return;
    if (this.getTraceService() === undefined) return;

    this.pumpQueued = true;
    this.pumpTail = this.pumpTail
      .then(async () => {
        this.pumpQueued = false;
        await this.drainTraceEvents();
      })
      .catch(() => {
        //G 忽略流终止过程中产生的查询或写入竞态异常，确保链不断裂。
      });
  }

  /**
   * 向客户端推送一条 `event: session` 状态更新帧。
   * @param payload 会话状态载荷。
   * @param isTerminal 是否属于终态状态更新。
   */
  sendSessionEvent(payload: routeTypes.SseSessionEventPayload, isTerminal: boolean): void {
    if (this.closed) return;

    if (isTerminal) {
      this.sentTerminalSession = true;
    }
    this.writeRaw(formatSseFrame({ event: 'session', data: payload }), true);
  }

  /**
   * 向客户端推送一条 `event: queue` 持久化队列状态变化帧。
   * @param payload 队列状态变化载荷。
   */
  sendQueueEvent(payload: QueueChange): void {
    if (this.closed) return;

    this.writeRaw(formatSseFrame({ event: 'queue', data: payload }), true);
  }

  /**
   * 排空所有挂起 trace 事件，并在需要时补发终态 `session` 事件与 `done` 事件后干净关闭连接。
   * @param sessionPayload 终态会话快照载荷。
   * @param donePayload 终态完成载荷。
   */
  async flushAndFinalize(
    sessionPayload: routeTypes.SseSessionEventPayload,
    donePayload: routeTypes.SseDoneEventPayload,
  ): Promise<void> {
    if (this.closed || this.finalizing) return;

    this.finalizing = true;
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }

    this.pumpTail = this.pumpTail
      .then(async () => {
        if (!this.allowTrace) return;

        const traceService = this.getTraceService();
        if (traceService !== undefined && !this.closed) {
          await traceService.flush();
          await this.drainTraceEvents();
        }
      })
      .catch(() => {
        //G 终态收尾阶段的 trace 异常绝不阻碍 done 发送与连接关闭。
      });
    await this.pumpTail;

    if (this.closed) return;

    if (!this.sentTerminalSession) {
      this.sendSessionEvent(sessionPayload, true);
    }
    if (!this.sentDoneEvent) {
      this.sentDoneEvent = true;
      this.writeRaw(formatSseFrame({ event: 'done', data: donePayload }), true);
    }
    this.close();
  }

  /**
   * 彻底清理心跳/轮询定时器、摘除事件监听并安全关闭底层 HTTP 响应流。
   */
  close(): void {
    if (this.closed) return;

    this.closed = true;
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.req.raw.off('close', this.handleRawClose);
    this.reply.raw.off('close', this.handleRawClose);
    this.onClosed(this);

    if (!this.reply.raw.writableEnded && !this.reply.raw.destroyed) {
      try {
        this.reply.raw.end();
      } catch {
        //G 忽略已半开/断开套接字的收尾异常。
      }
    }
  }

  /**
   * 按 `lastSentSeq` 增量拉取并发送全部尚未推送的 `TraceEventItem`（严格单调去重）。
   */
  private async drainTraceEvents(): Promise<void> {
    if (!this.allowTrace) return;

    const traceService = this.getTraceService();
    if (traceService === undefined || this.closed) return;

    while (!this.closed) {
      const batch: TraceEventItem[] = await traceService.querySessionTrace({
        sessionId: this.sessionId,
        afterSeq: this.lastSentSeq,
        limit: routeTypes.TRACE_BATCH_LIMIT,
      });
      if (this.closed || batch.length === 0) {
        break;
      }
      for (const item of batch) {
        if (this.closed) {
          break;
        }
        if (item.seq <= this.lastSentSeq) {
          continue;
        }
        this.lastSentSeq = item.seq;
        this.writeRaw(
          formatSseFrame({
            id: String(item.seq),
            event: 'trace',
            data: item,
          }),
          true,
        );
      }
      if (batch.length < routeTypes.TRACE_BATCH_LIMIT) {
        break;
      }
    }
  }

  /**
   * 安全写入原始 SSE 文本块；若底层套接字已关闭则自动触发资源清理，实际发出数据帧时触发帧计数回调。
   * @param chunk SSE 文本块。
   * @param isDataFrame 是否属于真实业务 SSE 数据帧（session / trace / done；注释心跳为 false）。
   */
  private writeRaw(chunk: string, isDataFrame = false): void {
    if (this.closed) return;

    if (this.reply.raw.writableEnded || this.reply.raw.destroyed) {
      this.close();
      return;
    }

    try {
      this.reply.raw.write(chunk);
      if (isDataFrame) {
        this.onFrameSent?.();
      }
    } catch {
      this.close();
    }
  }
}
