/**
 * Bots PeerApi 独立访客客服会话执行模块（归属 `agent-core/bots` L9 层）：
 * 按 `(botId, channel, accountId, peerId)` 映射到物理隔离 `peer_<hash>` 的受控 `guest` 会话，
 * 强剥离全部高危工具与宿主机信息，并执行回复后防泄露净化。
 */
import * as crypto from 'node:crypto';
import type { BotConfig } from '../../../utils/Checks.ts';
import * as security from '../../../utils/Security.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import * as schema from '../BotsSchema.ts';
import * as channelInput from './ChannelInput.ts';
import * as persist from './Persist.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as store from './Store.ts';
import type { ReceivePeerMessageInput, ReceivePeerMessageResult } from './Types.ts';

/**
 * 在同 `peer_<hash>` 会话串行锁内执行受控访客客服推理，严禁工具执行、宿主基因加载与敏感信息回显。
 * @param rt Bots 运行时状态容器。
 * @param params 已校验的访客消息执行上下文。
 * @returns 纯净文本客服回复与隔离 `sessionId`。
 */
async function processGuestPeerMessageLocked(
  rt: BotsRuntime,
  params: {
    readonly sessionId: string;               /** peer_<hash> 安全隔离会话 ID */
    readonly bot: BotConfig;                  /** 目标客服机器人配置 */
    readonly channel: string;                 /** 归一化渠道标识 */
    readonly accountId: string;               /** 外部账号 ID */
    readonly peerId: string;                  /** 外部访客 ID */
    readonly text: string;                    /** 访客纯文本咨询内容 */
    readonly overrideModel?: string;          /** 可选模型覆盖标识 */
    readonly storageWorkspaceName: string;    /** 落库占位工作区名称（不暴露给模型） */
  },
): Promise<ReceivePeerMessageResult> {
  const existingStored = await store.getSession(rt, params.sessionId);
  if (existingStored !== undefined) {
    if (existingStored.kind !== 'guest') {
      throw new security.SecurityError('SEC-01', 403, 'PeerApi 会话类型冲突，拒绝非 guest 会话接入');
    }
    const prevPeer = existingStored.meta.peerGuest;
    if (
      prevPeer !== undefined
      && (
        prevPeer.botId !== params.bot.id
        || prevPeer.channel !== params.channel
        || prevPeer.accountId !== params.accountId
        || prevPeer.peerId !== params.peerId
      )
    ) {
      throw new security.SecurityError('SEC-01', 403, 'PeerApi 隔离键归属不匹配，拒绝跨账号会话复用');
    }
  }

  const effectiveModel = params.overrideModel ?? params.bot.model;
  const session = persist.resolveOrRestoreSession(rt, {
    sessionId: params.sessionId,
    model: effectiveModel,
    kind: 'guest',
    stored: existingStored,
  });
  session.setMeta('peerGuest', {
    botId: params.bot.id,
    channel: params.channel,
    accountId: params.accountId,
    peerId: params.peerId,
  });
  session.setMeta('maxThinkingEffort', 'low');
  persist.syncSessionFallbackModelsMeta(rt, {
    session,
    bot: params.bot,
    effectiveModel,
    existingStored,
  });

  const turnStartIndex = session.messages.length;
  const messageId = `msg_${crypto.randomBytes(6).toString('hex')}`;
  const now = Date.now();
  const sender = `peer:${params.channel}:${params.accountId}:${params.peerId}`;
  const initialMetaJson = JSON.stringify(session.row.meta);

  await rt.ctx.db.transaction(async (tx) => {
    await tx.upsert(
      schema.botSessionsTable,
      {
        id: session.row.id,
        botId: params.bot.id,
        botName: params.bot.name,
        workspace: params.storageWorkspaceName,
        model: effectiveModel,
        state: session.row.state,
        steps: session.row.steps,
        reply: session.row.reply,
        transcriptJson: JSON.stringify(session.messages),
        metaJson: initialMetaJson,
        kind: 'guest',
        originSessionId: '',
        forkFromNodeId: '',
        taskId: '',
        createdAt: now,
        updatedAt: now,
      },
      'id',
      ['botId', 'botName', 'model', 'state', 'metaJson', 'updatedAt'],
    );

    await tx.insert(schema.botMessagesTable, {
      id: messageId,
      sessionId: session.row.id,
      botId: params.bot.id,
      botName: params.bot.name,
      sender,
      workspace: params.storageWorkspaceName,
      text: params.text,
      reply: '',
      status: 'pending',
      toolRecordsJson: '[]',
      turnNodeId: '',
      createdAt: now,
      updatedAt: now,
    });
  });

  rt.activeGuestPeerSessions.add(session.row.id);
  rt.activeGuestRawPrompts.set(session.row.id, params.bot.systemPrompt);
  rt.activeTurnBotIds.set(session.row.id, params.bot.id);

  try {
    session.send(params.text);
    const pushedUserMsg = session.messages[turnStartIndex];
    if (pushedUserMsg !== undefined && pushedUserMsg.role === 'user') {
      session.messages[turnStartIndex] = {
        ...pushedUserMsg,
        channel: 'http',
        from: sender,
      };
    }

    if (session.row.state === 'running') {
      session.row.state = 'idle';
    }
    const finalRow = await session.run();
    const doneAt = Date.now();
    let safeReply = channelInput.sanitizeGuestPeerText(finalRow.reply, params.bot.systemPrompt);
    if (finalRow.state === 'done' && safeReply.length === 0) {
      safeReply = '您好，请问有什么可以帮您？';
    }
    if (finalRow.state !== 'done') {
      safeReply = '客服模型暂时不可用，请稍后重试';
    }
    session.row.reply = safeReply;

    for (let idx = session.messages.length - 1; idx >= turnStartIndex; idx -= 1) {
      const msg = session.messages[idx];
      if (msg.role === 'assistant') {
        session.messages[idx] = {
          ...msg,
          text: safeReply,
          toolCalls: [],
        };
        break;
      }
    }

    await rt.ctx.db.transaction(async (tx) => {
      await tx.updateWhere(
        schema.botSessionsTable,
        {
          state: finalRow.state,
          steps: finalRow.steps,
          reply: safeReply,
          transcriptJson: JSON.stringify(session.messages),
          metaJson: JSON.stringify(session.row.meta),
          updatedAt: doneAt,
        },
        { id: session.row.id },
      );

      await tx.updateWhere(
        schema.botMessagesTable,
        {
          reply: safeReply,
          status: finalRow.state,
          toolRecordsJson: '[]',
          turnNodeId: '',
          updatedAt: doneAt,
        },
        { id: messageId },
      );
    });

    return {
      ok: finalRow.state === 'done',
      sessionId: session.row.id,
      reply: safeReply,
      botId: params.bot.id,
      channel: params.channel,
      accountId: params.accountId,
      peerId: params.peerId,
    };
  } catch (error: unknown) {
    const failAt = Date.now();
    const safeErr = channelInput.sanitizeGuestPeerText(sessionHelpers.getErrorSummary(error), params.bot.systemPrompt);
    session.row.state = 'failed';
    session.row.reply = safeErr;
    await rt.ctx.db.transaction(async (tx) => {
      await tx.updateWhere(
        schema.botSessionsTable,
        {
          state: 'failed',
          steps: session.row.steps,
          reply: safeErr,
          transcriptJson: JSON.stringify(session.messages),
          metaJson: JSON.stringify(session.row.meta),
          updatedAt: failAt,
        },
        { id: session.row.id },
      );

      await tx.updateWhere(
        schema.botMessagesTable,
        {
          reply: safeErr,
          status: 'failed',
          toolRecordsJson: '[]',
          turnNodeId: '',
          updatedAt: failAt,
        },
        { id: messageId },
      );
    });
    return {
      ok: false,
      sessionId: session.row.id,
      reply: '客服模型暂时不可用，请稍后重试',
      botId: params.bot.id,
      channel: params.channel,
      accountId: params.accountId,
      peerId: params.peerId,
    };
  } finally {
    rt.activeGuestPeerSessions.delete(session.row.id);
    rt.activeGuestRawPrompts.delete(session.row.id);
    rt.activeTurnBotIds.delete(session.row.id);
  }
}

/**
 * 独立访客客服消息入口（PeerApi，`#783` 单对象入参）：
 * 按 `(botId, channel, accountId, peerId)` 映射到隔离 `peer_<hash>` 的受控 `guest` 会话，
 * 强剥离全部高危/主人工具，跳过宿主机基因与路径自知，并对输出执行防路径/系统词泄露净化。
 * @param rt Bots 运行时状态容器。
 * @param input 客服消息入参（botId, channel, accountId, peerId, text, model?）。
 * @returns 仅含纯文本客服回复与隔离 `sessionId` 的响应对象。
 */
export async function receivePeerMessage(
  rt: BotsRuntime,
  input: ReceivePeerMessageInput,
): Promise<ReceivePeerMessageResult> {
  const botId = input.botId.trim();
  const channel = input.channel.trim().toLowerCase();
  const accountId = input.accountId.trim();
  const peerId = input.peerId.trim();
  const cleanText = input.text.trim();
  if (botId.length === 0 || channel.length === 0 || accountId.length === 0 || peerId.length === 0) {
    throw new Error('PeerApi 缺少非空 botId / channel / accountId / peerId');
  }
  if (
    channelInput.PEER_IDENTIFIER_FORBIDDEN_RE.test(botId)
    || channelInput.PEER_IDENTIFIER_FORBIDDEN_RE.test(channel)
    || channelInput.PEER_IDENTIFIER_FORBIDDEN_RE.test(accountId)
    || channelInput.PEER_IDENTIFIER_FORBIDDEN_RE.test(peerId)
  ) {
    throw new Error('PeerApi 标识字段禁止包含控制符或路径分隔符');
  }
  if (cleanText.length === 0 || cleanText.length > channelInput.MAX_PEER_MESSAGE_CHARS) {
    throw new Error(`访客消息 text 必须为 1~${String(channelInput.MAX_PEER_MESSAGE_CHARS)} 字符`);
  }

  const overrideModel = channelInput.normalizeModelOverride(input.model);
  const bot = rt.getBot(botId);
  if (bot === undefined) {
    throw new Error(`未找到客服机器人：${botId}`);
  }

  const wsInfo = rt.ctx.workspaces.getWorkspace(bot.workspace) ?? rt.ctx.workspaces.getWorkspace('default');
  const storageWorkspaceName = wsInfo?.name ?? 'default';
  const sessionId = channelInput.buildGuestPeerSessionId({
    botId: bot.id,
    channel,
    accountId,
    peerId,
  });

  return rt.sessionQueue.run(sessionId, async () => {
    return processGuestPeerMessageLocked(rt, {
      sessionId,
      bot,
      channel,
      accountId,
      peerId,
      text: cleanText,
      overrideModel,
      storageWorkspaceName,
    });
  });
}
