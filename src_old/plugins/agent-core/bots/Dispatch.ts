/**
 * Bots 入站消息路由分派模块（归属 `agent-core/bots` L10 层）：
 * 负责 Mode A 友机负责人插话转发、Web `@@` / 独占外部协同机器人路由、A1 隔离封口及同会话串行排队推理分派。
 */
import * as crypto from 'node:crypto';
import type { PeerOwnerInterjectEvent } from '../../../types/PeerNode.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import type { BotConfig } from '../../../utils/Checks.ts';
import * as mirror from './Mirror.ts';
import * as mirrorReply from './MirrorReply.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as traceDebug from './TraceDebug.ts';
import * as turnLoop from './TurnLoop.ts';
import type {
  BotSessionKind,
  ChatAttachment,
  MessageChannel,
  ReceiveMessageInput,
  ReceiveMessageResult,
  StoredSessionRecord,
  ThinkingEffort,
} from './Types.ts';

/** `dispatchReceiveMessage` 入站分派上下文参数对象（遵循 `#783` 规范）。 */
export interface DispatchReceiveMessageContext {
  readonly input: ReceiveMessageInput;                          /** 原始入站入参 */
  readonly cleanText: string;                                   /** 清洗后的非空消息正文 */
  readonly normalizedAttachments: readonly ChatAttachment[];    /** 校验后的附件列表 */
  readonly overrideModel?: string;                              /** 可选单轮模型覆盖 */
  readonly requestedKind?: BotSessionKind;                      /** 可选会话类型 */
  readonly requestedEffort?: ThinkingEffort;                    /** 可选思考强度 */
  readonly targetSessionId: string;                             /** 目标会话 ID */
  readonly existingSession?: StoredSessionRecord;               /** 已有持久化会话记录 */
  readonly bot: BotConfig;                                      /** 命中的机器人配置 */
  readonly workspaceName: string;                               /** 已校验工作区名称 */
  readonly hasExplicitWorkspace: boolean;                       /** 是否显式指定工作区 */
  readonly sender: string;                                      /** 发送方标识 */
  readonly messageChannel: MessageChannel;                      /** 归一化渠道标识 */
  readonly validatedMessageId?: string;                         /** 可选预分配消息 ID */
  readonly cleanClientMsgId?: string;                           /** 可选客户端幂等消息 ID */
}

/**
 * 执行 `receiveMessage` 入口校验完成后的实际分派与串行队列推理（供 `traceFn` 零开销包装复用）。
 * @param rt Bots 运行时状态容器。
 * @param ctx 已校验的入站分派上下文参数对象。
 * @returns 最终回复与持久化回执。
 */
export async function dispatchReceiveMessage(
  rt: BotsRuntime,
  ctx: DispatchReceiveMessageContext,
): Promise<ReceiveMessageResult> {
  const {
    input,
    cleanText,
    normalizedAttachments,
    overrideModel,
    requestedKind,
    requestedEffort,
    targetSessionId,
    existingSession,
    bot,
    workspaceName,
    hasExplicitWorkspace,
    sender,
    messageChannel,
    validatedMessageId,
    cleanClientMsgId,
  } = ctx;
  const wsInfo = { name: workspaceName };

  //M Mode A 负责人随时插话：当主控端负责人在 `ses_peer_<targetBotId>_<nodeId>` 会话中直接发消息（非 `@@` 外部指令、非友机入站），
  //M 直接经 `peer-node/owner-interject` 转发给该特定友机并原地记档；若友机离线/暂停/吊销或转发失败，严禁回退触发全权限主人 AI 轮次（A1 封口）。
  if (
    channelHelpers.isPeerSessionId(targetSessionId)
    && messageChannel !== 'peer'
    && !cleanText.startsWith('@@')
  ) {
    if (sender.startsWith('subsession:')) {
      return {
        ok: false,
        messageId: validatedMessageId ?? `msg_${crypto.randomBytes(6).toString('hex')}`,
        sessionId: targetSessionId,
        turnNodeId: '',
        bot: bot.name,
        reply: 'Mode A 友机隔离会话禁止由后台子会话结果触发负责人插话或主人 AI 执行',
        status: 'failed',
        steps: existingSession?.steps ?? 0,
        toolRecords: [],
        channel: messageChannel,
      };
    }
    const interjectEvent: PeerOwnerInterjectEvent = {
      sessionId: targetSessionId,
      botId: bot.id,
      text: cleanText,
      senderName: '主机负责人',
      handled: false,
    };
    await rt.ctx.serial('peer-node/owner-interject', interjectEvent);
    if (interjectEvent.handled) {
      const mirrored = await mirror.mirrorInboundMessage(rt, {
        sessionId: targetSessionId,
        bot: bot.id,
        text: cleanText,
        from: sender,
        channel: 'http',
        workspace: wsInfo.name,
        model: overrideModel,
        attachments: normalizedAttachments,
        initialState: 'done',
        owner: input.owner,
        messageId: validatedMessageId,
        clientMsgId: cleanClientMsgId,
      });
      return {
        ok: true,
        messageId: mirrored.messageId,
        sessionId: targetSessionId,
        turnNodeId: '',
        bot: bot.name,
        reply: '',
        status: 'done',
        steps: existingSession?.steps ?? 0,
        toolRecords: [],
        channel: messageChannel,
        routedTo: `peer:${interjectEvent.targetNodeId ?? ''}`,
      };
    }

    const failMessage =
      interjectEvent.errorMessage?.trim()
      || '远程友机节点未在线、已暂停或已吊销，消息未能送达（已拦截本地 AI 执行）';
    const mirroredFailed = await mirror.mirrorInboundMessage(rt, {
      sessionId: targetSessionId,
      bot: bot.id,
      text: cleanText,
      from: sender,
      channel: 'http',
      workspace: wsInfo.name,
      model: overrideModel,
      attachments: normalizedAttachments,
      initialState: 'failed',
      owner: input.owner,
      messageId: validatedMessageId,
      clientMsgId: cleanClientMsgId,
    });
    await mirrorReply.mirrorReplyMessage(rt, {
      sessionId: targetSessionId,
      botMessageId: mirroredFailed.messageId,
      replyText: failMessage,
      from: 'system:peer-interject',
      channel: 'http',
      status: 'failed',
    });
    return {
      ok: false,
      messageId: mirroredFailed.messageId,
      sessionId: targetSessionId,
      turnNodeId: '',
      bot: bot.name,
      reply: failMessage,
      status: 'failed',
      steps: existingSession?.steps ?? 0,
      toolRecords: [],
      channel: messageChannel,
    };
  }

  //M Web / HTTP 聊天入口支持 `@@agr` / `@@worker-a` / `@@worker-b` / `@@claude` 直接点名外部协同 AI，
  //M 以及对配置在 `relay.exclusive_bots` 中的独占机器人免 `@@` 前缀直发至对应外部助手。
  if (messageChannel !== 'feishu' && messageChannel !== 'peer') {
    const relayService = rt.ctx.get('relay');
    if (relayService !== undefined) {
      let dispatched: Awaited<ReturnType<typeof relayService.tryDispatchWebMention>>;
      if (cleanText.startsWith('@@')) {
        dispatched = await relayService.tryDispatchWebMention({
          sessionId: targetSessionId,
          text: cleanText,
          bot: bot.id,
          from: sender,
          workspace: wsInfo.name,
          model: overrideModel,
          attachments: normalizedAttachments,
          owner: input.owner,
          messageId: validatedMessageId,
          clientMsgId: cleanClientMsgId,
        });
      }
      if (dispatched === undefined) {
        dispatched = await relayService.tryDispatchExclusiveWebBot({
          sessionId: targetSessionId,
          text: cleanText,
          bot: bot.id,
          from: sender,
          workspace: wsInfo.name,
          model: overrideModel,
          attachments: normalizedAttachments,
          owner: input.owner,
          messageId: validatedMessageId,
          clientMsgId: cleanClientMsgId,
        });
      }
      if (dispatched !== undefined) {
        return {
          ok: true,
          messageId: dispatched.botMessageId,
          sessionId: targetSessionId,
          turnNodeId: '',
          bot: dispatched.workerId,
          reply: dispatched.ackText,
          status: 'running',
          steps: 0,
          toolRecords: [],
          channel: messageChannel,
          routedTo: dispatched.workerId,
          relayMessageId: dispatched.relayMessageId,
        };
      }
    }
  }

  //G A1 纵深封口：任何非友机入站消息（含未命中外部助手的 `@@` 文本）均严禁在 `ses_peer_*` 会话内回落到全权限主人 AI 推理。
  if (channelHelpers.isPeerSessionId(targetSessionId) && messageChannel !== 'peer') {
    const failMessage = 'Mode A 友机隔离会话禁止回退执行本地全权限 AI 推理';
    const mirroredFailed = await mirror.mirrorInboundMessage(rt, {
      sessionId: targetSessionId,
      bot: bot.id,
      text: cleanText,
      from: sender,
      channel: 'http',
      workspace: wsInfo.name,
      model: overrideModel,
      attachments: normalizedAttachments,
      initialState: 'failed',
      owner: input.owner,
      messageId: validatedMessageId,
      clientMsgId: cleanClientMsgId,
    });
    await mirrorReply.mirrorReplyMessage(rt, {
      sessionId: targetSessionId,
      botMessageId: mirroredFailed.messageId,
      replyText: failMessage,
      from: 'system:peer-interject',
      channel: 'http',
      status: 'failed',
    });
    return {
      ok: false,
      messageId: mirroredFailed.messageId,
      sessionId: targetSessionId,
      turnNodeId: '',
      bot: bot.name,
      reply: failMessage,
      status: 'failed',
      steps: existingSession?.steps ?? 0,
      toolRecords: [],
      channel: messageChannel,
    };
  }

  const debugAuthorized = traceDebug.isTraceDebugAuthorized({
    messageChannel,
    sessionId: targetSessionId,
    turnPolicy: input.turnPolicy,
    actor: input.actor,
  });
  let promptText = cleanText;
  let traceDebugEnabled = false;
  if (debugAuthorized) {
    const parsedDebugTag = traceDebug.parseInlineTraceDebugTag(cleanText);
    traceDebugEnabled = parsedDebugTag.enabled || input.debug === true;
    promptText = parsedDebugTag.promptText;
  }
  const effectiveActorRole = input.turnPolicy?.role ?? input.actor?.role;
  //M 同 sessionId 请求在队列内严格串行执行，避免并发写穿状态或消息轨迹乱序。
  return rt.sessionQueue.run(targetSessionId, async () => {
    return turnLoop.processMessageLocked(rt, {
      sessionId: targetSessionId,                   /** 目标会话 ID */
      cleanText,                                    /** 校验后的非空入站文本 */
      promptText,                                   /** 剥离行内调试标签后送往模型的纯净文本 */
      traceDebugEnabled,                            /** 是否启用本轮全链路调试追踪 */
      sender,                                       /** 消息发送方标识 */
      channel: messageChannel,                      /** 服务端核验后的真实传输渠道 */
      bot,                                          /** 生效机器人配置 */
      workspaceName: wsInfo.name,                   /** 已校验工作区名称 */
      hasExplicitWorkspace,                         /** 本轮是否显式覆盖了工作区参数 */
      requestedKind,                                /** 可选会话类型要求 */
      taskId: input.taskId?.trim() ?? '',           /** 可选关联任务 ID */
      requestedEffort,                              /** 可选思考强度要求 */
      overrideModel,                                /** 可选单轮模型覆盖标识 */
      attachments: normalizedAttachments,           /** 已校验的本轮附件列表 */
      traceEnabled: input.traceEnabled,             /** 可选新建会话时直接持久化开启调试录制 */
      owner: input.owner,                           /** 服务端依据 requestAuth 注入的只读新建会话归属信息 */
      turnPolicy: input.turnPolicy,                 /** 可选单轮安全隔离策略 */
      actorRole: effectiveActorRole,                /** 可选本轮核验触发者角色（供 JEV 严格白名单校验） */
      messageId: validatedMessageId,                /** 可选队列层预分配消息主键 ID */
      clientMsgId: cleanClientMsgId,                /** 可选客户端幂等消息 ID */
      shouldAbort: input.shouldAbort,               /** 可选队列层轮次启动前中止检查回调 */
    });
  });
}
