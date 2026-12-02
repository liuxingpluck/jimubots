/**
 * 会话实时 SSE 推流总控中心（SseStreamHub）与 `GET /api/sessions/:id/events` 路由注册模块。
 */
import type * as cordis from 'cordis';
import type { Session, SessionState } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as security from '../../../utils/Security.ts';
import type { QueueChange, QueueSettled } from '../../agent-core/SessionQueue.ts';
import type { RelayMessageRecord } from '../../../types/Collab.ts';
import * as accessHelpers from './AccessHelpers.ts';
import * as parsers from './Parsers.ts';
import * as sseStreamMod from './SseSessionStream.ts';
import * as routeTypes from './Types.ts';

/**
 * 统一管理全量会话 SSE 订阅集合、推流统计与实时事件广播的管理器。
 */
export class SseStreamHub {
  private readonly ctx: cordis.Context;                                                          /** Cordis 上下文句柄 */
  private readonly asyncRuns: ReadonlyMap<string, routeTypes.AsyncRunState>;                     /** 异步运行态映射表 */
  private readonly isDisposed: () => boolean;                                                    /** 查询父服务是否已卸载 */
  private readonly sseStreamsBySession = new Map<
    string,
    Set<sseStreamMod.SseSessionStream>
  >();                                                                   /** sessionId -> 活跃 SSE 流 */
  private totalSseConnections = 0;                                       /** 累计 SSE 连接数 */
  private totalSseFramesSent = 0;                                        /** 累计 SSE 推送帧数 */
  private recentSseSessions: routeTypes.RecentSseSessionEntry[] = [];    /** 最近 SSE 推送会话清单 */

  /**
   * 构造 SSE 推流总控中心。
   * @param params Cordis 上下文、异步状态表与卸载状态访问器。
   */
  constructor(params: {
    readonly ctx: cordis.Context;                                               /** Cordis 插件上下文 */
    readonly asyncRuns: ReadonlyMap<string, routeTypes.AsyncRunState>;          /** 异步受理状态表 */
    readonly isDisposed: () => boolean;                                         /** 服务卸载状态访问器 */
  }) {
    this.ctx = params.ctx;
    this.asyncRuns = params.asyncRuns;
    this.isDisposed = params.isDisposed;
  }

  /**
   * 判断当前是否存在任何活跃 SSE 订阅会话（供 `internal/dispatch` / `trace/record` 快速短路）。
   * @returns 存在任意活跃流返回 true。
   */
  hasActiveStreams(): boolean {
    return this.sseStreamsBySession.size > 0;
  }

  /**
   * 判断指定会话是否存在活跃 SSE 订阅流。
   * @param sessionId 目标会话 ID。
   * @returns 存在订阅流返回 true。
   */
  hasStreamsForSession(sessionId: string): boolean {
    return this.sseStreamsBySession.has(sessionId);
  }

  /**
   * 递增累计已发送 SSE 数据帧计数器。
   */
  recordFrameSent(): void {
    this.totalSseFramesSent += 1;
  }

  /**
   * 关闭并清理当前所有活跃 SSE 长连接及其定时器和监听器。
   */
  closeAllSseStreams(): void {
    for (const streamSet of this.sseStreamsBySession.values()) {
      for (const stream of [...streamSet]) {
        stream.close();
      }
    }
    this.sseStreamsBySession.clear();
  }

  /**
   * 返回当前 SSE 实时推流运行态脱敏统计（供架构画布观测接口只读消费）。
   * @returns 在线连接数、累计连接/推帧计数与最近会话摘要。
   */
  getSseRuntimeStats(): routeTypes.SseRuntimeStats {
    let activeClients = 0;
    const activeSessions: string[] = [];
    for (const [sid, streamSet] of this.sseStreamsBySession.entries()) {
      if (streamSet.size > 0) {
        activeClients += streamSet.size;
        activeSessions.push(sid);
      }
    }
    return {
      activeClients,
      activeSessions,
      totalConnections: this.totalSseConnections,
      totalFramesSent: this.totalSseFramesSent,
      recentSessions: [...this.recentSseSessions],
    };
  }

  /**
   * 注册一个活跃 SSE 流到按 `sessionId` 索引的订阅集合中。
   * @param stream SSE 会话流控制器。
   */
  registerStream(stream: sseStreamMod.SseSessionStream): void {
    let streamSet = this.sseStreamsBySession.get(stream.sessionId);
    if (streamSet === undefined) {
      streamSet = new Set<sseStreamMod.SseSessionStream>();
      this.sseStreamsBySession.set(stream.sessionId, streamSet);
    }
    streamSet.add(stream);
    this.totalSseConnections += 1;
    this.recentSseSessions = [
      { sessionId: stream.sessionId, connectedAt: Date.now(), lastSeq: stream.getLastSentSeq() },
      ...this.recentSseSessions.filter((item) => item.sessionId !== stream.sessionId),
    ].slice(0, 20);
  }

  /**
   * 从订阅索引集合中注销已关闭的 SSE 流。
   * @param stream 已关闭的 SSE 会话流控制器。
   */
  unregisterStream(stream: sseStreamMod.SseSessionStream): void {
    const streamSet = this.sseStreamsBySession.get(stream.sessionId);
    if (streamSet === undefined) return;

    const finalSeq = stream.getLastSentSeq();
    if (finalSeq > 0) {
      this.recentSseSessions = this.recentSseSessions.map((item) => {
        if (item.sessionId !== stream.sessionId) return item;

        return { ...item, lastSeq: Math.max(item.lastSeq, finalSeq) };
      });
    }
    streamSet.delete(stream);
    if (streamSet.size === 0) {
      this.sseStreamsBySession.delete(stream.sessionId);
    }
  }

  /**
   * 触发指定会话下全部活跃 SSE 流拉取并推送最新 `trace` 增量事件。
   * @param sessionId 目标会话 ID。
   */
  pumpStreamsForSession(sessionId: string): void {
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined) return;

    for (const stream of [...streamSet]) {
      stream.schedulePump();
    }
  }

  /**
   * 处理 `session/change` 实时通知：向订阅流推送 `event: session`，并在非异步托管终态时触发收尾。
   * @param session 会话内存实例。
   * @param prevState 变更前状态。
   */
  handleSessionChange(session: Session, prevState: SessionState): void {
    const sessionId = session.row.id;
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    const asyncRun = this.asyncRuns.get(sessionId);
    const currentState = session.row.state;
    const hasQueuedAsyncSibling = asyncRun !== undefined && asyncRun.activeCount > 1;
    let broadcastState: SessionState = currentState;
    if (hasQueuedAsyncSibling && routeTypes.TERMINAL_SESSION_STATES.has(currentState)) {
      broadcastState = 'running';
    }
    const isTerminal = routeTypes.TERMINAL_SESSION_STATES.has(broadcastState);
    const relayPending = parsers.readRelayPendingFromSessions(session, undefined) ?? null;
    const sessionPayload: routeTypes.SseSessionEventPayload = {
      sessionId,
      state: broadcastState,
      status: broadcastState,
      prevState,
      botId: asyncRun?.botId,
      botName: asyncRun?.botName,
      steps: session.row.steps,
      reply: session.row.reply,
      model: session.row.model,
      kind: session.row.kind,
      relayPending,
      updatedAt: Date.now(),
    };

    for (const stream of [...streamSet]) {
      stream.schedulePump();
      stream.sendSessionEvent(sessionPayload, isTerminal);
    }

    //M 若当前会话正由 POST /api/message/async 托管运行，等 bots DB 事务落库后再由 executeAsyncMessage 收尾 done。
    if (isTerminal && (asyncRun === undefined || asyncRun.activeCount === 0)) {
      void this.finalizeStreamsForSession(sessionId);
    }
  }

  /**
   * 响应 `relay/message-replied`：立即向目标会话的全部活跃非收尾 SSE 流推送增量刷新帧（`#416`），
   * 确保同会话并发多条 Relay 回信逐条毫秒级呈现在桌面/Web 界面，无需等待全部挂起回执结束或按 F5。
   * @param repliedMessage 已回执的协同消息记录。
   * @returns 至少向一条活跃 SSE 流成功广播时返回 true。
   */
  broadcastRelayReplied(repliedMessage: RelayMessageRecord): boolean {
    const sid = (repliedMessage.sessionId ?? '').trim();
    if (sid.length === 0) return false;

    const streamSet = this.sseStreamsBySession.get(sid);
    if (streamSet === undefined || streamSet.size === 0) return false;

    const memSession = this.ctx.sessions.get(sid);
    const snapshot = accessHelpers.buildSessionSnapshot({
      sessionId: sid,
      asyncRuns: this.asyncRuns,
      memSession,
    });
    const replyText = repliedMessage.replyText ?? snapshot.sessionPayload.reply;
    const payload: routeTypes.SseSessionEventPayload = {
      ...snapshot.sessionPayload,
      reply: replyText,
      relayMessageId: repliedMessage.id,
      updatedAt: Date.now(),
    };

    let delivered = false;
    for (const stream of [...streamSet]) {
      if (stream.isClosed() || stream.isFinalizing()) {
        continue;
      }
      stream.schedulePump();
      stream.sendSessionEvent(payload, false);
      delivered = true;
    }
    return delivered;
  }

  /**
   * 响应 `session-queue/changed`：向目标会话的全部活跃 SSE 流推送 `event: queue` 实时排位与状态帧。
   * @param change 队列项状态变化载荷。
   */
  handleQueueChanged(change: QueueChange): void {
    const streamSet = this.sseStreamsBySession.get(change.sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    for (const stream of [...streamSet]) {
      stream.sendQueueEvent(change);
    }
  }

  /**
   * 响应 `session-queue/settled`：当该会话已无待处理队列项且内存会话非运行态时，收尾活跃 SSE 流防永久转圈。
   * @param settled 队列项终态通知载荷。
   */
  async handleQueueSettled(settled: QueueSettled): Promise<void> {
    const sessionId = settled.item.sessionId;
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    const asyncRun = this.asyncRuns.get(sessionId);
    if (asyncRun !== undefined && asyncRun.activeCount > 0) return;

    const memSession = this.ctx.sessions.get(sessionId);
    if (memSession !== undefined && memSession.row.state === 'running') return;

    const sessionQueueSvc = this.ctx.get('sessionQueue');
    if (sessionQueueSvc !== undefined) {
      const stillActive = await sessionQueueSvc.hasActiveItems(sessionId);
      if (stillActive) return;
    }

    if (!this.isDisposed()) {
      await this.finalizeStreamsForSession(sessionId);
    }
  }

  /**
   * 将指定会话的所有活跃 SSE 流排空 `trace` 后发送 `done` 并干净关闭。
   * @param sessionId 目标会话 ID。
   */
  async finalizeStreamsForSession(sessionId: string): Promise<void> {
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    const memSession = this.ctx.sessions.get(sessionId);
    const snapshot = accessHelpers.buildSessionSnapshot({
      sessionId,
      asyncRuns: this.asyncRuns,
      memSession,
    });
    const tasks: Array<Promise<void>> = [];
    for (const stream of [...streamSet]) {
      tasks.push(stream.flushAndFinalize(snapshot.sessionPayload, snapshot.donePayload));
    }
    await Promise.allSettled(tasks);
  }
}

/**
 * 注册 `GET /api/sessions/:id/events` 实时 SSE 事件流路由（受 SEC-01 P0-1 归属隔离与 T0 guest 禁推 trace 保护）。
 * @param deps 路由共享依赖对象。
 * @param hub SSE 推流总控中心实例。
 */
export function registerSessionStreamRoute(deps: routeTypes.WebApiRouteDeps, hub: SseStreamHub): void {
  const app = deps.server.getFastify();

  //M 4b. GET /api/sessions/:id/events：实时 SSE 事件流（受 SEC-01 P0-1 归属隔离与 T0 guest 禁推 trace 保护）。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/events', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权订阅会话 SSE 流');
    }
    if (deps.isDisposed()) {
      await reply.code(503).send({ ok: false, error: 'service_disposed' });
      return;
    }

    const sessionId = req.params.id.trim();
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
      return;
    }

    const parsedCursor = sseStreamMod.parseSseAfterSeq(req);
    if (!parsedCursor.ok) {
      await reply.code(400).send({ ok: false, error: parsedCursor.error });
      return;
    }

    const storedSession = await deps.ctx.bots.getSession(sessionId);
    const memSession = deps.ctx.sessions.get(sessionId);
    const asyncRun = deps.asyncRuns.get(sessionId);
    if (storedSession === undefined && memSession === undefined && asyncRun === undefined) {
      if (
        (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
        && requestAuth.role !== 'boss_admin'
      ) {
        security.requireBossAdmin(requestAuth);
      }
    }
    if (storedSession !== undefined || memSession !== undefined || asyncRun !== undefined) {
      accessHelpers.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId,
        storedSession,
        memSession,
        asyncRun,
      });
    }
    const traceService = deps.getTraceService();
    let hasTraceHistory = false;
    if (
      requestAuth.role === 'boss_admin'
      && storedSession === undefined
      && memSession === undefined
      && asyncRun === undefined
      && traceService !== undefined
    ) {
      const probeEvents = await traceService.querySessionTrace({ sessionId, limit: 1 });
      hasTraceHistory = probeEvents.length > 0;
    }

    if (storedSession === undefined && memSession === undefined && asyncRun === undefined && !hasTraceHistory) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    //G T0 核心修复：严禁向 guest 角色推送 event: trace（含 blobHash 与内部执行轨迹）。
    const allowTraceFrames = requestAuth.role !== 'guest';

    //M 建立并接管 SSE 长连接流：先排空历史增量 seq，再按实时状态推进或直接终结。
    const stream = new sseStreamMod.SseSessionStream({
      sessionId,
      req,
      reply,
      afterSeq: parsedCursor.afterSeq,
      getTraceService: () => deps.getTraceService(),
      allowTrace: allowTraceFrames,
      onClosed: (closedStream) => {
        hub.unregisterStream(closedStream);
      },
      onFrameSent: () => {
        hub.recordFrameSent();
      },
    });
    hub.registerStream(stream);
    stream.start(deps.getSseHeartbeatMs());

    const snapshot = accessHelpers.buildSessionSnapshot({
      sessionId,
      asyncRuns: deps.asyncRuns,
      memSession,
      storedSession,
    });
    const isRunningAsync = asyncRun !== undefined && asyncRun.activeCount > 0;
    const hasRelayPending =
      snapshot.sessionPayload.relayPending !== undefined && snapshot.sessionPayload.relayPending !== null;
    if (!isRunningAsync && !hasRelayPending && routeTypes.TERMINAL_SESSION_STATES.has(snapshot.state)) {
      await stream.flushAndFinalize(snapshot.sessionPayload, snapshot.donePayload);
      return;
    }

    stream.sendSessionEvent(snapshot.sessionPayload, false);
    if (allowTraceFrames) {
      stream.schedulePump();
    }
  });
}
