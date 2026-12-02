/**
 * 会话查询与导出路由注册模块：
 * - `GET /api/sessions`
 * - `GET /api/sessions/:id`
 * - `GET /api/sessions/:id/export`
 * - `GET /api/sessions/:id/messages`
 */
import type { SessionState } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as security from '../../../utils/Security.ts';
import type { MessageChannel } from '../../../types/AgentCore.ts';
import * as sessionExportMod from '../SessionExport.ts';
import * as accessHelpers from './AccessHelpers.ts';
import * as parsers from './Parsers.ts';
import * as routeTypes from './Types.ts';

/**
 * 注册会话列表、详情、导出与持久化消息查询路由。
 * @param deps 路由共享依赖对象。
 */
export function registerSessionListRoutes(deps: routeTypes.WebApiRouteDeps): void {
  const app = deps.server.getFastify();

  //M 3b. GET /api/sessions：跨端查询持久化与运行中会话列表（P0-1：按鉴权身份严格过滤可见会话）。
  app.get('/api/sessions', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权查询会话列表');
    }
    const parsedQuery = parsers.parseSessionsListQuery(req.query);
    if (!parsedQuery.ok) {
      await reply.code(400).send({ ok: false, error: parsedQuery.error });
      return;
    }

    const filter = parsedQuery.value;
    if (filter.kind === 'guest') {
      security.requireBossAdmin(requestAuth);
    }

    let dbQueryLimit = filter.limit;
    if (requestAuth.role !== 'boss_admin') {
      dbQueryLimit = routeTypes.MAX_SESSIONS_LIST_LIMIT;
    }

    const storedSessions = await deps.ctx.bots.listSessions({
      botId: filter.botId,
      workspace: filter.workspace,
      kind: filter.kind,
      excludeGuest: filter.kind !== 'guest',
      limit: dbQueryLimit,
    });

    const summaryMap = new Map<string, routeTypes.SessionListSummaryItem>();
    for (const stored of storedSessions) {
      if (filter.kind !== 'guest' && stored.kind === 'guest') {
        continue;
      }
      const memSession = deps.ctx.sessions.get(stored.id);
      const asyncRun = deps.asyncRuns.get(stored.id);
      if (
        !accessHelpers.isTenantSessionVisible({
          auth: requestAuth,
          sessionId: stored.id,
          storedSession: stored,
          memSession,
          asyncRun,
        })
      ) {
        continue;
      }
      let liveState = stored.state;
      if (memSession?.row.state === 'running' || (asyncRun !== undefined && asyncRun.activeCount > 0)) {
        liveState = 'running';
      }
      const relayPending = parsers.readRelayPendingFromSessions(memSession, stored);
      summaryMap.set(stored.id, {
        id: stored.id,                                   /** 会话主键 ID */
        botId: stored.botId,                             /** 机器人配置 ID */
        botName: stored.botName,                         /** 机器人显示名 */
        workspace: stored.workspace,                     /** 绑定工作区名 */
        model: stored.model,                             /** 当前模型标识 */
        kind: stored.kind,                               /** 会话类型 */
        channel: stored.channel,                         /** 会话来源渠道标识 */
        state: liveState,                                /** 综合运行状态 */
        steps: memSession?.row.steps ?? stored.steps,    /** 累计推理步数 */
        reply: stored.reply,                             /** 最近一轮回复摘要 */
        taskId: stored.taskId,                           /** 关联任务 ID */
        originSessionId: stored.originSessionId,         /** 最初源会话 ID */
        forkFromNodeId: stored.forkFromNodeId,           /** 分叉锚点节点 ID */
        maxThinkingEffort: stored.maxThinkingEffort,     /** 思考强度上限 */
        relayPending,                                    /** 可选外部 Relay AI 挂起态 */
        createdAt: stored.createdAt,                     /** 创建毫秒时间戳 */
        updatedAt: stored.updatedAt,                     /** 更新毫秒时间戳 */
      });
    }

    //M 补齐刚通过 /api/message/async 受理但尚未完成首次落库的活跃会话，确保跨端立刻可见（同样受 P0-1 过滤）。
    for (const asyncRun of deps.asyncRuns.values()) {
      if (summaryMap.has(asyncRun.sessionId)) {
        continue;
      }
      if (filter.kind !== 'guest' && asyncRun.kind === 'guest') {
        continue;
      }
      if (filter.botId !== undefined && asyncRun.botId !== filter.botId) {
        continue;
      }
      if (filter.workspace !== undefined && asyncRun.workspace !== filter.workspace) {
        continue;
      }
      if (filter.kind !== undefined && asyncRun.kind !== filter.kind) {
        continue;
      }
      const memSession = deps.ctx.sessions.get(asyncRun.sessionId);
      if (
        !accessHelpers.isTenantSessionVisible({
          auth: requestAuth,
          sessionId: asyncRun.sessionId,
          memSession,
          asyncRun,
        })
      ) {
        continue;
      }
      const relayPending = parsers.readRelayPendingFromSessions(memSession, undefined);
      let asyncLiveState: SessionState = memSession?.row.state ?? asyncRun.status;
      if (asyncRun.activeCount > 0) {
        asyncLiveState = 'running';
      }
      summaryMap.set(asyncRun.sessionId, {
        id: asyncRun.sessionId,
        botId: asyncRun.botId,
        botName: asyncRun.botName,
        workspace: asyncRun.workspace,
        model: memSession?.row.model ?? '',
        kind: asyncRun.kind,
        channel: asyncRun.channel,
        state: asyncLiveState,
        steps: memSession?.row.steps ?? asyncRun.lastResult?.steps ?? 0,
        reply: memSession?.row.reply ?? asyncRun.lastResult?.reply ?? asyncRun.lastError ?? '',
        taskId: '',
        originSessionId: '',
        forkFromNodeId: '',
        maxThinkingEffort: 'medium',
        relayPending,
        createdAt: asyncRun.createdAt,
        updatedAt: asyncRun.updatedAt,
      });
    }

    const sessions = [...summaryMap.values()]
      .sort((itemA, itemB) => itemB.updatedAt - itemA.updatedAt)
      .slice(0, filter.limit);
    await reply.code(200).send({
      ok: true,                    /** 查询成功标志 */
      count: sessions.length,      /** 返回会话条数 */
      sessions,                    /** 会话摘要列表 */
    });
  });

  //M 4. GET /api/sessions/:id：按 ID 异步查询持久化会话轨迹与状态（P0-1 Fail-Closed 多租户校验）。
  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    const sessionId = req.params.id;
    const record = await deps.ctx.bots.getSession(sessionId);
    const memSession = deps.ctx.sessions.get(sessionId);
    const asyncRun = deps.asyncRuns.get(sessionId);
    if (record === undefined && memSession === undefined && asyncRun === undefined) {
      if (
        (sessionId.trim().startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId.trim()))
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
      storedSession: record,
      memSession,
      asyncRun,
    });

    if (record !== undefined) {
      const memRelayPending = parsers.readRelayPendingFromSessions(memSession, undefined);
      let mergedMeta = record.meta;
      if (memRelayPending !== undefined && record.meta.relayPending === undefined) {
        mergedMeta = { ...record.meta, relayPending: memRelayPending };
      }
      let nextState = record.state;
      if (memSession?.row.state === 'running' || (asyncRun !== undefined && asyncRun.activeCount > 0)) {
        nextState = 'running';
      }
      let sessionSnapshot = record;
      if (nextState !== record.state || mergedMeta !== record.meta) {
        sessionSnapshot = { ...record, state: nextState, meta: mergedMeta };
      }
      await reply.code(200).send({
        ok: true,                      /** 查询成功标志 */
        session: sessionSnapshot,      /** 会话轨迹与状态快照 */
      });
      return;
    }

    if (asyncRun !== undefined) {
      const memMeta: Record<string, unknown> = { ...(memSession?.row.meta ?? {}) };
      const asyncOwner = asyncRun.owner;
      if (asyncOwner !== undefined) {
        const hasOwnerInMem =
          Object.hasOwn(memMeta, 'ownerUserId')
          || Object.hasOwn(memMeta, 'ownerUsername')
          || Object.hasOwn(memMeta, 'ownerRole');
        if (!hasOwnerInMem) {
          if (asyncOwner.ownerUserId !== undefined) {
            memMeta.ownerUserId = asyncOwner.ownerUserId;
          }
          if (asyncOwner.ownerUsername !== undefined) {
            memMeta.ownerUsername = asyncOwner.ownerUsername;
          }
          if (asyncOwner.ownerRole !== undefined) {
            memMeta.ownerRole = asyncOwner.ownerRole;
          }
        }
      }
      let asyncDetailState: SessionState = memSession?.row.state ?? asyncRun.status;
      if (asyncRun.activeCount > 0) {
        asyncDetailState = 'running';
      }
      await reply.code(200).send({
        ok: true,
        session: {
          id: asyncRun.sessionId,
          botId: asyncRun.botId,
          botName: asyncRun.botName,
          workspace: asyncRun.workspace,
          model: memSession?.row.model ?? '',
          state: asyncDetailState,
          steps: memSession?.row.steps ?? asyncRun.lastResult?.steps ?? 0,
          reply: memSession?.row.reply ?? asyncRun.lastResult?.reply ?? asyncRun.lastError ?? '',
          transcript: memSession?.messages ?? [],
          meta: memMeta,
          kind: asyncRun.kind,
          channel: asyncRun.channel,
          originSessionId: '',
          forkFromNodeId: '',
          taskId: '',
          maxThinkingEffort: 'medium',
          createdAt: asyncRun.createdAt,
          updatedAt: asyncRun.updatedAt,
        },
      });
      return;
    }

    await reply.code(404).send({ ok: false, error: 'session_not_found' });
  });

  //M 4.1. GET /api/sessions/:id/export：一键导出会话为 Obsidian Markdown 或脱敏 JSON（严守 SEC-01 角色与会话归属边界）。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/export', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    const sessionId = req.params.id.trim();

    //G 先行执行匿名/角色预检：匿名返回 401，guest / worker_relay 先验返回 403，绝不触发后续会话探测。
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'guest' || requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, '当前角色无权导出会话记录');
    }

    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
      return;
    }

    const parsedFormat = sessionExportMod.parseSessionExportFormat(req.query);
    if (!parsedFormat.ok) {
      await reply.code(400).send({ ok: false, error: parsedFormat.error });
      return;
    }

    //G 对 member 访问 peer_* / ses_peer_* 统一返回 404，与无权/不存在会话保持完全一致的状态码与错误体，消除存在性 Oracle。
    if (
      requestAuth.role === 'member'
      && (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
    ) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    const storedSession = await deps.ctx.bots.getSession(sessionId);
    const memSession = deps.ctx.sessions.get(sessionId);
    const asyncRun = deps.asyncRuns.get(sessionId);

    if (storedSession === undefined && memSession === undefined && asyncRun === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    const snapshot = accessHelpers.buildExportableSessionSnapshot({
      sessionId,
      storedSession,
      memSession,
      asyncRun,
    });

    //G 对 member 执行严格 Fail-Closed 归属与工作区校验；无权时统一收敛为 404 消除 403/404 存在性 Oracle。
    try {
      sessionExportMod.assertSessionExportAllowed({
        auth: requestAuth,
        sessionId,
        storedKind: storedSession?.kind,
        memKind: memSession?.row.kind,
        asyncKind: asyncRun?.kind,
        workspace: snapshot.workspace,
        sessionMeta: snapshot.meta,
      });
    } catch (err: unknown) {
      if (err instanceof security.SecurityError && requestAuth.role === 'member') {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }
      throw err;
    }

    const exportHeaders = sessionExportMod.buildSessionExportHeaders({
      sessionId,
      format: parsedFormat.format,
    });

    if (parsedFormat.format === 'json') {
      const jsonPayload = sessionExportMod.formatSessionAsJson({ session: snapshot });
      await reply.code(200).headers(exportHeaders).send(JSON.stringify(jsonPayload, null, 2));
      return;
    }

    const markdownDoc = sessionExportMod.formatSessionAsMarkdown({ session: snapshot });
    await reply.code(200).headers(exportHeaders).send(markdownDoc);
  });

  //M 4a. GET /api/sessions/:id/messages：按会话 ID 查询持久化消息明细列表（guest 会话强制 boss_admin）。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/messages', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    const sessionId = req.params.id.trim();
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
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
      if (requestAuth.role !== 'boss_admin') {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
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
    const messages = await deps.ctx.bots.listSessionMessages(sessionId);
    if (
      storedSession === undefined
      && memSession === undefined
      && asyncRun === undefined
      && messages.length === 0
    ) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    let sessionChannel: MessageChannel = 'http';
    if (channelHelpers.isFeishuSessionId(sessionId)) {
      sessionChannel = 'feishu';
    }
    if (storedSession !== undefined) {
      sessionChannel = storedSession.channel;
    }
    if (storedSession === undefined && asyncRun !== undefined) {
      sessionChannel = asyncRun.channel;
    }

    await reply.code(200).send({
      ok: true,                   /** 查询成功标志 */
      sessionId,                  /** 目标会话 ID */
      channel: sessionChannel,    /** 会话来源渠道标识 */
      count: messages.length,     /** 消息记录条数 */
      messages,                   /** 按时间升序排列的持久化消息列表 */
    });
  });
}
