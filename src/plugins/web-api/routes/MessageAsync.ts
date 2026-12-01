/**
 * 异步消息受理路由注册模块：`POST /api/message/async`（202 Accepted 与幂等重放 200）。
 */
import * as crypto from 'node:crypto';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as security from '../../../utils/Security.ts';
import type { BotSessionKind, MessageChannel, ReceiveMessageInput } from '../../../types/AgentCore.ts';
import type { EnqueueResult } from '../../agent-core/SessionQueue.ts';
import type {} from '../../peer-node/index.ts';
import * as sessionExportMod from '../SessionExport.ts';
import * as accessHelpers from './AccessHelpers.ts';
import * as parsers from './Parsers.ts';
import * as routeTypes from './Types.ts';

/**
 * 注册 `POST /api/message/async` 异步受理路由。
 * @param deps 路由共享依赖对象。
 */
export function registerMessageAsyncRoute(deps: routeTypes.WebApiRouteDeps): void {
  const app = deps.server.getFastify();

  //M 2b. POST /api/message/async：校验入参后先落库 session_queue 持久化再秒回 HTTP 202 Accepted（重复 clientMsgId 幂等回 200）。
  app.post('/api/message/async', { bodyLimit: routeTypes.MESSAGE_ROUTE_BODY_LIMIT }, async (req, reply) => {
    const requestArrivedAt = Date.now();
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权调用异步对话接口');
    }
    if (deps.isDisposed()) {
      await reply.code(503).send({ ok: false, error: 'service_disposed' });
      return;
    }

    const parsedBody = parsers.parseMessageBody(req.body);
    if (!parsedBody.ok) {
      await reply.code(400).send({ ok: false, error: parsedBody.error });
      return;
    }

    const payload = parsedBody.value;
    const serverOwner = parsers.buildSessionOwnerFromAuth(requestAuth);
    let targetSessionId = `ses_${crypto.randomBytes(4).toString('hex')}`;
    if (payload.sessionId !== undefined && payload.sessionId.trim().length > 0) {
      targetSessionId = payload.sessionId.trim();
    }

    const existingStored = await deps.ctx.bots.getSession(targetSessionId);
    const existingAsync = deps.asyncRuns.get(targetSessionId);
    const memSession = deps.ctx.sessions.get(targetSessionId);
    let existingKind: BotSessionKind | undefined = existingStored?.kind;
    if (existingKind === undefined && memSession !== undefined) {
      const rawMemKind = memSession.row.kind;
      if (rawMemKind === 'front' || rawMemKind === 'background' || rawMemKind === 'guest') {
        existingKind = rawMemKind;
      }
    }
    if (existingKind === undefined && existingAsync !== undefined) {
      existingKind = existingAsync.kind;
    }
    if (existingKind === 'guest' || targetSessionId.startsWith('peer_')) {
      throw new security.SecurityError('SEC-01', 403, 'PeerApi 访客隔离会话禁止经常规异步对话接口续聊');
    }
    //G P0-1：续聊已有会话或 Mode A 友机隔离会话前必须通过多租户归属与工作区校验，阻断跨租户会话劫持。
    if (
      existingStored !== undefined
      || memSession !== undefined
      || existingAsync !== undefined
      || channelHelpers.isPeerSessionId(targetSessionId)
    ) {
      accessHelpers.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId: targetSessionId,
        storedSession: existingStored,
        memSession,
        asyncRun: existingAsync,
      });
    }
    if (payload.kind !== undefined && existingKind !== undefined && payload.kind !== existingKind) {
      await reply.code(400).send({
        ok: false,
        error: `会话 ${targetSessionId} 类型为 ${existingKind}，不可切换为 ${payload.kind}`,
      });
      return;
    }

    let botLookupKey = payload.bot;
    if (botLookupKey === undefined && existingStored !== undefined) {
      botLookupKey = existingStored.botId;
    }
    if (botLookupKey === undefined && existingAsync !== undefined) {
      botLookupKey = existingAsync.botId;
    }

    //M Spoke 远程机器人主框异步直发路径（Mode A 非流式：落本地会话 + 发 chat_send，立即秒回 202 Accepted）。
    const peerNodeForAsync = deps.ctx.get('peerNode');
    const remoteBotForAsync = peerNodeForAsync?.getRemoteBotProfile();
    if (
      peerNodeForAsync !== undefined
      && remoteBotForAsync !== undefined
      && botLookupKey === remoteBotForAsync.id
    ) {
      try {
        let explicitSid: string | undefined;
        if (payload.sessionId !== undefined && payload.sessionId.trim().length > 0) {
          explicitSid = payload.sessionId.trim();
        }
        const dispatched = await peerNodeForAsync.dispatchRemoteBotChat({
          sessionId: explicitSid,
          text: payload.text,
          from: payload.from,
          clientMsgId: payload.clientMsgId,
          owner: serverOwner,
        });
        await reply.code(202).send({
          ok: true,
          accepted: true,
          sessionId: dispatched.sessionId,
          botId: dispatched.botId,
          botName: dispatched.botName,
          status: 'running',
          messageId: dispatched.messageId,
        });
        return;
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        await reply.code(400).send({ ok: false, error: parsers.getErrorMessage(error) });
        return;
      }
    }

    const resolvedBot = deps.ctx.bots.getBot(botLookupKey);
    if (resolvedBot === undefined) {
      await reply.code(400).send({ ok: false, error: `未找到指定机器人：${String(botLookupKey)}` });
      return;
    }

    let defaultWs = resolvedBot.workspace;
    if (existingStored !== undefined && existingStored.workspace.trim().length > 0) {
      defaultWs = existingStored.workspace;
    }
    if (typeof existingStored?.meta?.workspace === 'string' && existingStored.meta.workspace.trim().length > 0) {
      defaultWs = existingStored.meta.workspace.trim();
    }
    const memWsRaw = deps.ctx.sessions.get(targetSessionId)?.getMeta('workspace');
    if (typeof memWsRaw === 'string' && memWsRaw.trim().length > 0) {
      defaultWs = memWsRaw.trim();
    }
    if (existingStored === undefined && existingAsync !== undefined) {
      defaultWs = existingAsync.workspace;
    }

    const wsName = (payload.workspace ?? defaultWs).trim();
    //G P0-1：先校验目标工作区是否在调用者 allowedWorkspaces 白名单内（403），再校验工作区登记存在性。
    sessionExportMod.assertWorkspaceAllowedForAuth({
      auth: requestAuth,
      workspace: wsName,
    });
    const wsInfo = deps.ctx.workspaces.getWorkspace(wsName);
    if (wsInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${wsName}`);
    }

    const effectiveKind: BotSessionKind = payload.kind ?? existingKind ?? 'front';
    let effectiveChannel: MessageChannel = 'http';
    if (channelHelpers.isFeishuSessionId(targetSessionId)) {
      effectiveChannel = 'feishu';
    }

    const isAdminDebugAllowed = requestAuth.verified && requestAuth.role === 'boss_admin';
    const effectiveDebugFlag = isAdminDebugAllowed && payload.debug === true;
    const asyncInput: ReceiveMessageInput & { readonly actor?: security.AuthContext } = {
      text: payload.text,
      bot: resolvedBot.id,
      from: payload.from,
      channel: 'http',
      workspace: wsInfo.name,
      sessionId: targetSessionId,
      kind: payload.kind,
      taskId: payload.taskId,
      thinkingEffort: payload.thinkingEffort,
      model: payload.model,
      attachments: payload.attachments,
      debug: effectiveDebugFlag,
      traceEnabled: payload.traceEnabled,
      owner: serverOwner,
      actor: requestAuth,
      clientMsgId: payload.clientMsgId,
    };

    const sessionQueueSvc = deps.ctx.get('sessionQueue');
    let queueHandle: EnqueueResult | undefined;
    if (sessionQueueSvc !== undefined) {
      let claimKey = `web:async:${crypto.randomBytes(8).toString('hex')}`;
      if (payload.clientMsgId !== undefined) {
        claimKey = `web:${requestAuth.userId ?? 'local'}:${payload.clientMsgId}`;
      }
      queueHandle = await sessionQueueSvc.enqueue({
        sessionId: targetSessionId,
        claimKey,
        kind: 'user',
        observedAt: requestArrivedAt,
        awaitResult: true,
        origin: {
          channel: 'http',
          ...(payload.clientMsgId !== undefined && { clientMsgId: payload.clientMsgId }),
        },
        input: {
          text: payload.text,
          bot: resolvedBot.id,
          from: payload.from,
          channel: 'http',
          workspace: wsInfo.name,
          kind: payload.kind,
          taskId: payload.taskId,
          thinkingEffort: payload.thinkingEffort,
          model: payload.model,
          attachments: payload.attachments,
          debug: effectiveDebugFlag,
          traceEnabled: payload.traceEnabled,
          owner: serverOwner,
          actor: parsers.buildPersistedQueueActor(requestAuth),
        },
      });
      if (queueHandle.duplicate) {
        let dupStatus = queueHandle.item.status;
        if (dupStatus === 'pending' || dupStatus === 'processing') {
          dupStatus = 'running' as typeof dupStatus;
        }
        await reply.code(200).send({
          ok: true,
          duplicate: true,
          accepted: true,
          sessionId: queueHandle.item.sessionId,
          botId: resolvedBot.id,
          botName: resolvedBot.name,
          status: dupStatus,
          messageId: queueHandle.item.messageId,
          queueItemId: queueHandle.item.id,
          queueStatus: queueHandle.item.status,
          position: queueHandle.position,
        });
        return;
      }
    }

    const runState = deps.markAsyncRunStarted({
      sessionId: targetSessionId,    /** 新建或续接的会话唯一 ID */
      botId: resolvedBot.id,         /** 受理机器人 ID */
      botName: resolvedBot.name,     /** 受理机器人显示名 */
      workspace: wsInfo.name,        /** 已核验工作区名 */
      kind: effectiveKind,           /** 会话类型 */
      channel: effectiveChannel,     /** 来源渠道标识 */
      ...(existingStored === undefined && memSession === undefined && { owner: serverOwner }),
    });

    if (existingStored === undefined && memSession === undefined && payload.traceEnabled === true) {
      deps.ctx.bots.setPendingTraceEnabled({ sessionId: targetSessionId, enabled: true });
      deps.getTraceService()?.setSessionTraceEnabled({ sessionId: targetSessionId, enabled: true });
    }

    //M 后台异步启动执行循环，严禁 await 阻塞当前 HTTP 请求响应（彻底消除 60s 网关超时）。
    void deps.executeAsyncMessage(runState, asyncInput, queueHandle);

    await reply.code(202).send({
      ok: true,                                                          /** 异步受理成功标志 */
      accepted: true,                                                    /** 请求已进入后台异步执行标志 */
      sessionId: targetSessionId,                                        /** 所属会话 ID */
      botId: resolvedBot.id,                                             /** 实际受理机器人 ID */
      botName: resolvedBot.name,                                         /** 实际受理机器人显示名 */
      status: 'running',                                                 /** 初始执行状态 */
      ...(queueHandle !== undefined && {
        messageId: queueHandle.item.messageId,                           /** 预分配服务端消息 ID */
        queueItemId: queueHandle.item.id,                                /** 持久化队列项主键 ID */
        queueStatus: queueHandle.item.status,                            /** 队列当前状态 */
        position: queueHandle.position,                                  /** 同会话 pending 排位 */
      }),
    });
  });
}
