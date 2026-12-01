/**
 * 会话控制、队列对账与轨迹调试模式路由注册模块：
 * - `POST /api/sessions/:id/stop`
 * - `GET /api/sessions/:id/queue`
 * - `GET /api/sessions/:id/trace-mode`
 * - `POST /api/sessions/:id/trace-mode`
 */
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as checks from '../../../utils/Checks.ts';
import * as security from '../../../utils/Security.ts';
import * as accessHelpers from './AccessHelpers.ts';
import type * as routeTypes from './Types.ts';

/**
 * 注册会话停止、队列查询与轨迹调试模式路由。
 * @param deps 路由共享依赖对象。
 */
export function registerSessionActionRoutes(deps: routeTypes.WebApiRouteDeps): void {
  const app = deps.server.getFastify();

  //M 4c. POST /api/sessions/:id/stop：停止运行中会话、级联中止活跃蜂群并清理卡死 Relay 挂单（P0-1 + C6）。
  app.post<{ Params: { id: string } }>('/api/sessions/:id/stop', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权中止会话');
    }
    const sessionId = req.params.id.trim();
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
      return;
    }

    let stopReason = 'user_cancelled';
    if (checks.isRecord(req.body) && typeof req.body.reason === 'string' && req.body.reason.trim().length > 0) {
      stopReason = req.body.reason.trim();
    }

    const memSession = deps.ctx.sessions.get(sessionId);
    const storedSession = await deps.ctx.bots.getSession(sessionId);
    const asyncRun = deps.asyncRuns.get(sessionId);
    if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
      if (
        (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
        && requestAuth.role !== 'boss_admin'
      ) {
        security.requireBossAdmin(requestAuth);
      }
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    accessHelpers.assertTenantSessionAccess({
      auth: requestAuth,
      sessionId,
      storedSession,
      memSession,
      asyncRun,
    });

    let stopped = false;
    const isMemRunningBefore = memSession !== undefined && memSession.row.state === 'running';
    const isAsyncRunningBefore = asyncRun !== undefined && asyncRun.activeCount > 0;

    //G 0. 先于 Relay 关单与 Session.stop 持久化作废全部 pending 队列项并写 stop 标记，阻断后续排队轮次与迟到子会话结果。
    const sessionQueueSvc = deps.ctx.get('sessionQueue');
    if (sessionQueueSvc !== undefined) {
      try {
        const cancelRes = await sessionQueueSvc.cancelPending({
          sessionId,
          reason: stopReason,
        });
        if (cancelRes.cancelledIds.length > 0 || cancelRes.abortedInFlight === true) {
          stopped = true;
        }
      } catch {
        //G 队列作废异常绝不阻碍主停止流程继续执行。
      }
    }

    //G C6 修复：清理该会话名下全部挂起的 pendingRelayRuns 与数据库 pending 协同消息，避免会话永久卡死在 running。
    const clearedPendingRelayIds: number[] = [];
    for (const [relayMsgId, linkedRun] of [...deps.pendingRelayRuns.entries()]) {
      if (linkedRun.sessionId === sessionId) {
        if (deps.trySettlePendingRelayRun(relayMsgId) !== undefined) {
          clearedPendingRelayIds.push(relayMsgId);
        }
      }
    }
    const relaySvc = deps.ctx.get('relay');
    let dbClosedRelayCount = 0;
    if (relaySvc !== undefined) {
      try {
        const dbClosedIds = await relaySvc.closePendingMessagesForSession({
          sessionId,
          closeNote: stopReason,
        });
        dbClosedRelayCount = dbClosedIds.length;
        for (const closedId of dbClosedIds) {
          deps.markRelayRunSettled(closedId);
        }
        if (dbClosedIds.length > 0) {
          stopped = true;
        }
      } catch {
        //G 忽略单个 relay 关单异常，继续完成本地会话停止与计数回收。
      }
    }
    const hadRelayPending =
      clearedPendingRelayIds.length > 0
      || dbClosedRelayCount > 0
      || memSession?.getMeta<unknown>('relayPending') !== undefined
      || storedSession?.meta?.relayPending !== undefined;
    if (memSession !== undefined && Object.hasOwn(memSession.row.meta, 'relayPending')) {
      delete memSession.row.meta.relayPending;
    }
    if (hadRelayPending) {
      try {
        await deps.ctx.bots.clearSessionRelayPending({
          sessionId,
          nextState: 'stopped',
        });
      } catch {
        //G 忽略清理异常，继续完成停止响应。
      }
    }

    if (asyncRun !== undefined && clearedPendingRelayIds.length > 0) {
      asyncRun.activeCount = Math.max(0, asyncRun.activeCount - clearedPendingRelayIds.length);
      asyncRun.updatedAt = Date.now();
    }

    const isMemStillRunning = memSession !== undefined && memSession.row.state === 'running';
    if (isMemStillRunning) {
      memSession.stop(stopReason);
      if (asyncRun !== undefined) {
        //G C3 修复：递增 stopEpoch 并清零本代次计数，使正在退出的旧轮次 T1 绝不会误扣减后续新轮次 T2 的 activeCount。
        asyncRun.stopEpoch += 1;
        asyncRun.activeCount = 0;
        asyncRun.status = 'stopped';
        asyncRun.updatedAt = Date.now();
      }
      stopped = true;
    }
    if (!isMemStillRunning && (isMemRunningBefore || isAsyncRunningBefore || hadRelayPending)) {
      if (memSession !== undefined && memSession.row.state !== 'stopped') {
        memSession.stop(stopReason);
      }
      if (asyncRun !== undefined) {
        asyncRun.stopEpoch += 1;
        asyncRun.activeCount = 0;
        asyncRun.status = 'stopped';
        asyncRun.updatedAt = Date.now();
      }
      stopped = true;
      if (!deps.isDisposed()) {
        await deps.finalizeStreamsForSession(sessionId);
      }
    }

    let finalState = storedSession?.state ?? 'idle';
    if (asyncRun !== undefined) {
      finalState = asyncRun.status;
    }
    if (memSession !== undefined) {
      finalState = memSession.row.state;
    }

    await reply.code(200).send({
      ok: true,                  /** 停止请求处理成功标志 */
      sessionId,                 /** 目标会话 ID */
      stopped,                   /** 是否真实触发了停止（已终结会话为 false） */
      state: finalState,         /** 会话当前状态 */
    });
  });

  //M 4c2. GET /api/sessions/:id/queue：查询指定会话的持久化队列项状态（供刷新页面后与乐观气泡对账）。
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/sessions/:id/queue',
    async (req, reply) => {
      const requestAuth = deps.server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权查询会话队列');
      }
      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }
      const memSession = deps.ctx.sessions.get(sessionId);
      const storedSession = await deps.ctx.bots.getSession(sessionId);
      const asyncRun = deps.asyncRuns.get(sessionId);
      if (memSession !== undefined || storedSession !== undefined || asyncRun !== undefined) {
        accessHelpers.assertTenantSessionAccess({
          auth: requestAuth,
          sessionId,
          storedSession,
          memSession,
          asyncRun,
        });
      }
      if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
        if (requestAuth.role !== 'boss_admin') {
          throw new security.SecurityError('SEC-01', 403, '会话不存在或无权访问');
        }
      }
      let limit = 50;
      const rawLimit = req.query?.limit;
      if (typeof rawLimit === 'string' && rawLimit.trim().length > 0) {
        const parsedLimit = Number(rawLimit);
        if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
          limit = Math.min(parsedLimit, 200);
        }
      }
      const sessionQueueSvc = deps.ctx.get('sessionQueue');
      let queueItems: Array<{
        readonly id: number;              /** 队列项主键 ID */
        readonly kind: string;            /** 队列项类型 */
        readonly status: string;          /** 当前状态 */
        readonly attempts: number;        /** 认领次数 */
        readonly messageId: string;       /** 预分配消息 ID */
        readonly clientMsgId?: string;    /** 客户端幂等 ID */
        readonly returnTo: string;        /** 回传父会话 ID */
        readonly outcome?: unknown;       /** 终态结果摘要 */
        readonly createdAt: number;       /** 入队时间戳 */
      }> = [];
      if (sessionQueueSvc !== undefined) {
        const rows = await sessionQueueSvc.listForSession({ sessionId, limit });
        queueItems = rows.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          status: entry.status,
          attempts: entry.attempts,
          messageId: entry.messageId,
          ...(entry.origin.clientMsgId !== undefined && { clientMsgId: entry.origin.clientMsgId }),
          returnTo: entry.returnTo,
          ...(entry.outcome !== undefined && { outcome: entry.outcome }),
          createdAt: entry.createdAt,
        }));
      }
      await reply.code(200).send({
        ok: true,
        sessionId,
        items: queueItems,
      });
    },
  );

  //M 4d. GET /api/sessions/:id/trace-mode：查询单会话按需调试录制状态（受 SEC-01 保护，拒 guest/worker_relay）。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/trace-mode', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    accessHelpers.assertTraceControlAllowed(requestAuth);

    const sessionId = req.params.id.trim();
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
      return;
    }

    const memSession = deps.ctx.sessions.get(sessionId);
    const storedSession = await deps.ctx.bots.getSession(sessionId);
    const asyncRun = deps.asyncRuns.get(sessionId);
    if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
      if (
        (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
        && requestAuth.role !== 'boss_admin'
      ) {
        security.requireBossAdmin(requestAuth);
      }
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    accessHelpers.assertTenantSessionAccess({
      auth: requestAuth,
      sessionId,
      storedSession,
      memSession,
      asyncRun,
    });

    const traceService = deps.getTraceService();
    let enabled = false;
    if (memSession !== undefined) {
      enabled = memSession.getMeta<unknown>('traceEnabled') === true;
    }
    if (memSession === undefined && storedSession !== undefined) {
      enabled = storedSession.meta.traceEnabled === true;
    }
    if (memSession === undefined && storedSession === undefined && traceService !== undefined) {
      enabled = traceService.getSessionTraceEnabledCached({ sessionId }) === true;
    }

    await reply.code(200).send({
      ok: true,                                                    /** 查询成功标志 */
      sessionId,                                                   /** 目标会话 ID */
      enabled,                                                     /** 该会话是否持久开启事件轨迹录制 */
      recordMode: traceService?.getRecordMode() ?? 'on_demand',    /** 服务端全局 trace 录制模式 */
    });
  });

  //M 4e. POST /api/sessions/:id/trace-mode：持久化切换单会话按需调试录制开关（受 SEC-01 保护，即时生效）。
  app.post<{ Params: { id: string } }>('/api/sessions/:id/trace-mode', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    accessHelpers.assertTraceControlAllowed(requestAuth);

    const sessionId = req.params.id.trim();
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
      return;
    }
    if (!checks.isRecord(req.body) || typeof req.body.enabled !== 'boolean') {
      await reply.code(400).send({ ok: false, error: '参数 enabled 必须为布尔值' });
      return;
    }

    const memSession = deps.ctx.sessions.get(sessionId);
    const storedSession = await deps.ctx.bots.getSession(sessionId);
    const asyncRun = deps.asyncRuns.get(sessionId);
    if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
      if (
        (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
        && requestAuth.role !== 'boss_admin'
      ) {
        security.requireBossAdmin(requestAuth);
      }
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    accessHelpers.assertTenantSessionAccess({
      auth: requestAuth,
      sessionId,
      storedSession,
      memSession,
      asyncRun,
    });

    const enabled = req.body.enabled;
    const updateResult = await deps.ctx.bots.setSessionTraceEnabled({ sessionId, enabled });
    const traceService = deps.getTraceService();
    if (!updateResult.found && asyncRun !== undefined) {
      deps.ctx.bots.setPendingTraceEnabled({ sessionId, enabled });
      traceService?.setSessionTraceEnabled({ sessionId, enabled });
    }

    await reply.code(200).send({
      ok: true,                                                    /** 更新成功标志 */
      sessionId,                                                   /** 目标会话 ID */
      enabled,                                                     /** 更新后的开关状态 */
      recordMode: traceService?.getRecordMode() ?? 'on_demand',    /** 服务端全局 trace 录制模式 */
    });
  });
}
