/**
 * 同步对话、访客客服（PeerApi）与持久化消息单条查询路由注册模块：
 * - `POST /api/peer/message`
 * - `POST /api/message`
 * - `GET /api/messages/:id`
 */
import * as crypto from 'node:crypto';
import type { Session } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as paramDiff from '../../../utils/ParamDiff.ts';
import * as security from '../../../utils/Security.ts';
import * as spanContext from '../../../utils/SpanContext.ts';
import type { ReceiveMessageResult, StoredSessionRecord } from '../../../types/AgentCore.ts';
import type {} from '../../peer-node/index.ts';
import * as sessionExportMod from '../SessionExport.ts';
import * as webChatLoggerMod from '../WebChatLogger.ts';
import * as accessHelpers from './AccessHelpers.ts';
import * as parsers from './Parsers.ts';
import * as routeTypes from './Types.ts';

/**
 * 注册同步消息、访客客服与单条消息查询路由。
 * @param deps 路由共享依赖对象。
 */
export function registerMessageRoutes(deps: routeTypes.WebApiRouteDeps): void {
  const app = deps.server.getFastify();

  //M 1c. POST /api/peer/message：独立访客客服接口（受 SEC-01 requireBossAdmin 保护，强制 guest 零工具物理隔离）。
  app.post('/api/peer/message', { bodyLimit: routeTypes.PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
    security.requireBossAdmin(deps.server.getRequestAuth(req));

    const parsedPeer = parsers.parsePeerMessageBody(req.body);
    if (!parsedPeer.ok) {
      await reply.code(400).send({ ok: false, error: parsedPeer.error });
      return;
    }

    const payload = parsedPeer.value;
    try {
      const peerResult = await deps.ctx.bots.receivePeerMessage({
        botId: payload.botId,
        channel: payload.channel,
        accountId: payload.accountId,
        peerId: payload.peerId,
        text: payload.text,
        model: payload.model,
      });
      if (!peerResult.ok) {
        await reply.code(502).send({
          ok: false,
          sessionId: peerResult.sessionId,
          error: peerResult.reply || '客服模型响应异常，请稍后重试',
        });
        return;
      }
      await reply.code(200).send(peerResult);
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      const safeErr = channelHelpers.sanitizeGuestPeerText(parsers.getErrorMessage(error));
      await reply.code(400).send({ ok: false, error: safeErr });
    }
  });

  //M 2. POST /api/message：收消息并经 bots + sessions 四关口闭环持久化（受 SEC-01 P0-1 归属与工作区白名单保护）。
  app.post('/api/message', { bodyLimit: routeTypes.MESSAGE_ROUTE_BODY_LIMIT }, async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权调用对话接口');
    }

    const parsedBody = parsers.parseMessageBody(req.body);
    if (!parsedBody.ok) {
      await reply.code(400).send({ ok: false, error: parsedBody.error });
      return;
    }

    const payload = parsedBody.value;
    const serverOwner = parsers.buildSessionOwnerFromAuth(requestAuth);

    //G P0-1 入口预检：若指定续聊已有会话，先校验会话归属与工作区权限，阻断跨租户会话劫持。
    const requestedSid = payload.sessionId?.trim() ?? '';
    let existingStoredForSync: StoredSessionRecord | undefined;
    let memSessionForSync: Session | undefined;
    let existingAsyncForSync: routeTypes.AsyncRunState | undefined;
    if (requestedSid.length > 0) {
      existingStoredForSync = await deps.ctx.bots.getSession(requestedSid);
      memSessionForSync = deps.ctx.sessions.get(requestedSid);
      existingAsyncForSync = deps.asyncRuns.get(requestedSid);
      if (
        existingStoredForSync !== undefined
        || memSessionForSync !== undefined
        || existingAsyncForSync !== undefined
        || requestedSid.startsWith('peer_')
        || channelHelpers.isPeerSessionId(requestedSid)
      ) {
        accessHelpers.assertTenantSessionAccess({
          auth: requestAuth,
          sessionId: requestedSid,
          storedSession: existingStoredForSync,
          memSession: memSessionForSync,
          asyncRun: existingAsyncForSync,
        });
      }
    }

    //G P0-1 入口工作区白名单预检：无论显式传 workspace 还是沿用机器人默认工作区均受 allowedWorkspaces 约束。
    let syncBotLookup = payload.bot;
    if (syncBotLookup === undefined && existingStoredForSync !== undefined) {
      syncBotLookup = existingStoredForSync.botId;
    }
    if (syncBotLookup === undefined && existingAsyncForSync !== undefined) {
      syncBotLookup = existingAsyncForSync.botId;
    }

    //M Spoke 远程机器人主框直发路径（Mode A 非流式：写入本地会话并经反向 WS 发送 chat_send，立即返回处理中回执）。
    const peerNodeForSync = deps.ctx.get('peerNode');
    const remoteBotForSync = peerNodeForSync?.getRemoteBotProfile();
    if (
      peerNodeForSync !== undefined
      && remoteBotForSync !== undefined
      && syncBotLookup === remoteBotForSync.id
    ) {
      try {
        let remoteSyncSid: string | undefined;
        if (requestedSid.length > 0) {
          remoteSyncSid = requestedSid;
        }
        const dispatched = await peerNodeForSync.dispatchRemoteBotChat({
          sessionId: remoteSyncSid,
          text: payload.text,
          from: payload.from,
          clientMsgId: payload.clientMsgId,
          owner: serverOwner,
        });
        await reply.code(200).send({
          ok: true,
          messageId: dispatched.messageId,
          sessionId: dispatched.sessionId,
          turnNodeId: '',
          bot: dispatched.botName,
          reply: dispatched.statusMessage,
          status: 'running',
          steps: 0,
          toolRecords: [],
          channel: 'http',
          routedTo: `remote:${remoteBotForSync.remoteStatus.nodeId}`,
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

    const previewBot = deps.ctx.bots.getBot(syncBotLookup);
    let previewWs = payload.workspace?.trim() ?? '';
    if (previewWs.length === 0) {
      previewWs = accessHelpers.resolveSessionWorkspace(
        existingStoredForSync,
        memSessionForSync,
        existingAsyncForSync,
      );
    }
    if (previewWs.length === 0 && previewBot !== undefined) {
      previewWs = previewBot.workspace.trim();
    }
    const hasAllowedWorkspaceLimit =
      requestAuth.allowedWorkspaces !== undefined && requestAuth.allowedWorkspaces.length > 0;
    if (previewWs.length > 0 || hasAllowedWorkspaceLimit) {
      sessionExportMod.assertWorkspaceAllowedForAuth({
        auth: requestAuth,
        workspace: previewWs,
      });
    }

    //M 调度机器人收消息并持久化全链路记录（优先经 sessionQueue 共用同会话 FIFO）；SecurityError 交由统一错误处理器映射状态码。
    try {
      const requestArrivedAt = Date.now();
      const sessionQueueSvc = deps.ctx.get('sessionQueue');
      const isAdminDebugAllowed = requestAuth.verified && requestAuth.role === 'boss_admin';
      const effectiveDebugFlag = isAdminDebugAllowed && payload.debug === true;
      const isDebug = isAdminDebugAllowed && (paramDiff.isStackDocDebugText(payload.text) || effectiveDebugFlag);
      const syncTraceParams: Record<string, unknown> = {
        channel: 'web',
        endpoint: '/api/message',
        botId: payload.bot ?? '',
        sessionId: payload.sessionId ?? '',
        workspace: payload.workspace ?? '',
        model: payload.model ?? '',
        userText: paramDiff.redactParamString(payload.text, 2000).text,
        userTextPreview: paramDiff.buildRedactedTextPreview(payload.text, 120),
        isDebug,
        attachmentCount: payload.attachments?.length ?? 0,
        textLength: payload.text.length,
        status: 'running',
      };
      const syncResult = await spanContext.traceFn({
        anchorKey: 'turn/src/plugins/web-api/index.ts#WebApiService',
        sessionId: payload.sessionId?.trim() ?? '',
        params: syncTraceParams,
        run: async (): Promise<ReceiveMessageResult> => {
          let result: ReceiveMessageResult | undefined;
          if (sessionQueueSvc !== undefined) {
            let syncSessionId = `ses_${crypto.randomBytes(4).toString('hex')}`;
            if (payload.sessionId !== undefined && payload.sessionId.trim().length > 0) {
              syncSessionId = payload.sessionId.trim();
            }
            let syncClaimKey = `web:sync:${crypto.randomBytes(8).toString('hex')}`;
            if (payload.clientMsgId !== undefined) {
              syncClaimKey = `web:${requestAuth.userId ?? 'local'}:${payload.clientMsgId}`;
            }
            const handle = await sessionQueueSvc.enqueue({
              sessionId: syncSessionId,
              claimKey: syncClaimKey,
              kind: 'user',
              observedAt: requestArrivedAt,
              awaitResult: true,
              origin: {
                channel: 'http',
                ...(payload.clientMsgId !== undefined && { clientMsgId: payload.clientMsgId }),
              },
              input: {
                text: payload.text,
                bot: payload.bot,
                from: payload.from,
                channel: 'http',
                workspace: payload.workspace,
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
            const settled = await handle.settled;
            if (settled.error !== undefined) {
              if (settled.error instanceof Error) {
                throw settled.error;
              }
              throw new Error(parsers.getErrorMessage(settled.error));
            }
            result = settled.receiveResult ?? {
              ok: settled.outcome.ok,
              messageId: settled.outcome.messageId,
              sessionId: handle.item.sessionId,
              turnNodeId: settled.outcome.turnNodeId ?? '',
              bot: previewBot?.name ?? payload.bot ?? 'default',
              reply: settled.outcome.reply,
              status: settled.outcome.status,
              steps: 0,
              toolRecords: [],
              channel: 'http',
              routedTo: settled.outcome.routedTo,
              relayMessageId: settled.outcome.relayMessageId,
            };
          }
          if (result === undefined) {
            result = await deps.ctx.bots.receiveMessage({
              text: payload.text,                        /** 用户发送的原始消息文本 */
              bot: payload.bot,                          /** 可选目标机器人名称或 ID */
              from: payload.from,                        /** 可选发信来源或发送者标识 */
              channel: 'http',                           /** 服务端强制声明 HTTP 渠道（防 R-01 伪造 from 绕过 A1） */
              workspace: payload.workspace,              /** 可选覆盖绑定的工作区名称 */
              sessionId: payload.sessionId,              /** 可选复用的历史会话 ID */
              kind: payload.kind,                        /** 可选会话类型 */
              taskId: payload.taskId,                    /** 可选任务 ID */
              thinkingEffort: payload.thinkingEffort,    /** 可选思考强度 */
              model: payload.model,                      /** 可选单轮模型覆盖标识 */
              attachments: payload.attachments,          /** 可选图片或文本文件附件列表 */
              debug: effectiveDebugFlag,                 /** 仅 boss_admin 允许单轮开启全链路事件轨迹调试录制 */
              traceEnabled: payload.traceEnabled,        /** 可选新建会话时直接持久化开启调试录制 */
              owner: serverOwner,                        /** 服务端依据 requestAuth 强制写入的只读会话归属信息 */
              actor: requestAuth,                        /** 服务端鉴权上下文（服务层纵深校验归属与工作区边界） */
              clientMsgId: payload.clientMsgId,          /** 可选客户端幂等消息 ID */
            });
          }
          syncTraceParams.sessionId = result.sessionId;
          syncTraceParams.status = result.status;
          syncTraceParams.replyLength = result.reply.length;
          syncTraceParams.replyText = paramDiff.redactParamString(result.reply, 4000).text;
          syncTraceParams.replyPreview = paramDiff.buildRedactedTextPreview(result.reply, 120);
          let routeDecision = `local:${result.bot}`;
          if (result.routedTo !== undefined && result.routedTo.length > 0) {
            routeDecision = `route:${result.routedTo}`;
          }
          syncTraceParams.routeDecision = routeDecision;
          if (result.routedTo !== undefined && result.routedTo.length > 0) {
            syncTraceParams.routeTarget = result.routedTo;
          }
          return result;
        },
      });
      const dataDir = webChatLoggerMod.resolveWebChatDataDir(deps.ctx);
      const logBotId = previewBot?.id ?? payload.bot ?? syncResult.bot;
      webChatLoggerMod.appendWebChatLog({
        dataDir,
        channel: syncResult.channel,
        botId: logBotId,
        sessionId: syncResult.sessionId,
        role: 'user',
        senderName: payload.from,
        text: payload.text,
        attachments: payload.attachments,
        timestampMs: requestArrivedAt,
      });
      if (syncResult.status !== 'running' && syncResult.reply.trim().length > 0) {
        let syncReplyRole: 'assistant' | 'relay' = 'assistant';
        if (syncResult.routedTo !== undefined && syncResult.routedTo.length > 0) {
          syncReplyRole = 'relay';
        }
        webChatLoggerMod.appendWebChatLog({
          dataDir,
          channel: syncResult.channel,
          botId: logBotId,
          sessionId: syncResult.sessionId,
          role: syncReplyRole,
          senderName: syncResult.bot,
          text: syncResult.reply,
        });
      }
      await reply.code(200).send(syncResult);
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      await reply.code(400).send({ ok: false, error: parsers.getErrorMessage(error) });
    }
  });

  //M 3. GET /api/messages/:id：按 ID 异步查询持久化消息、回复与工具执行记录（受 SEC-01 P0-1 租户隔离保护）。
  app.get<{ Params: { id: string } }>('/api/messages/:id', async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    const record = await deps.ctx.bots.getMessage(req.params.id);
    if (record === undefined) {
      await reply.code(404).send({ ok: false, error: 'message_not_found' });
      return;
    }
    const parentSession = await deps.ctx.bots.getSession(record.sessionId);
    const memSession = deps.ctx.sessions.get(record.sessionId);
    const asyncRun = deps.asyncRuns.get(record.sessionId);
    accessHelpers.assertTenantSessionAccess({
      auth: requestAuth,
      sessionId: record.sessionId,
      storedSession: parentSession,
      memSession,
      asyncRun,
      fallbackWorkspace: record.workspace,
    });
    await reply.code(200).send({
      ok: true,           /** 查询成功标志 */
      message: record,    /** 消息及关联工具执行记录 */
    });
  });
}
