/**
 * Bots 外部协同入站镜像落库与 Relay 挂起态维护模块（归属 `agent-core/bots` L9 层）：
 * 负责将外部协同 AI / 远程友机入站消息轻量镜像写入 `sessions` / `messages`，以及更新或清理 `relayPending` 挂起状态。
 */
import * as crypto from 'node:crypto';
import type { SessionMessage, SessionState } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as checks from '../../../utils/Checks.ts';
import type { BotConfig } from '../../../utils/Checks.ts';
import * as schema from '../BotsSchema.ts';
import * as channelInput from './ChannelInput.ts';
import * as persist from './Persist.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import type {
  BotSessionKind,
  MessageChannel,
  MirrorInboundMessageInput,
  MirrorInboundMessageResult,
  RelayPendingMeta,
} from './Types.ts';

/**
 * 将飞书 Relay 或 Web `@@` 发往外部协同 AI 的用户消息轻量镜像写入 `bot_sessions` / `bot_messages`（零 DB 迁移，Web 端全量可见）。
 * @param rt Bots 运行时状态容器。
 * @param input 镜像入站消息单对象入参（遵循 `#783` 规范）。
 * @returns 所属会话 ID 与写入的 `bot_messages` 主键 ID。
 */
export async function mirrorInboundMessage(
  rt: BotsRuntime,
  input: MirrorInboundMessageInput,
): Promise<MirrorInboundMessageResult> {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) {
    throw new Error('mirrorInboundMessage 要求非空 sessionId');
  }

  const normalizedAttachments = channelInput.normalizeChatAttachments(input.attachments);
  let cleanText = input.text.trim();
  if (cleanText.length === 0 && normalizedAttachments.length > 0) {
    cleanText = `用户发送了 ${String(normalizedAttachments.length)} 个附件`;
  }
  if (cleanText.length === 0) {
    throw new Error('mirrorInboundMessage 要求非空消息 text');
  }

  return rt.sessionQueue.run(cleanSessionId, async () => {
    const existingStored = await store.getSession(rt, cleanSessionId);
    const memCached = rt.ctx.sessions.get(cleanSessionId);

    let botLookupKey = input.bot;
    if ((botLookupKey === undefined || botLookupKey.trim().length === 0) && existingStored !== undefined) {
      botLookupKey = existingStored.botId;
    }
    const matchedLocalBot = rt.getBot(botLookupKey) ?? rt.botList[0] ?? sessionCodec.FALLBACK_BOT;
    let bot: BotConfig = matchedLocalBot;
    if (input.botOverride !== undefined) {
      bot = {
        id: input.botOverride.id,
        name: input.botOverride.name,
        model: input.botOverride.model ?? matchedLocalBot.model,
        systemPrompt: '',
        workspace: input.botOverride.workspace ?? 'remote',
      };
    }

    let workspaceName = 'default';
    if (input.botOverride !== undefined) {
      workspaceName = (input.workspace ?? input.botOverride.workspace ?? 'remote').trim() || 'remote';
    }
    if (input.botOverride === undefined) {
      let candidateWs = input.workspace?.trim() ?? '';
      if (candidateWs.length === 0) {
        const memWs = memCached?.getMeta('workspace');
        if (typeof memWs === 'string' && memWs.trim().length > 0) {
          candidateWs = memWs.trim();
        }
      }
      if (candidateWs.length === 0 && typeof existingStored?.meta?.workspace === 'string') {
        candidateWs = existingStored.meta.workspace.trim();
      }
      if (candidateWs.length === 0 && existingStored !== undefined && existingStored.workspace.trim().length > 0) {
        candidateWs = existingStored.workspace.trim();
      }
      if (candidateWs.length === 0) {
        candidateWs = bot.workspace;
      }
      const resolvedWsInfo =
        rt.ctx.workspaces.getWorkspace(candidateWs)
        ?? rt.ctx.workspaces.getWorkspace(bot.workspace)
        ?? rt.ctx.workspaces.getWorkspace('default');
      workspaceName = resolvedWsInfo?.name ?? 'default';
    }

    const rawSender = (input.from ?? '').trim();
    let messageChannel: MessageChannel = channelInput.resolveChannelFromSender(rawSender);
    if (input.channel !== undefined) {
      messageChannel = input.channel;
    }
    if (input.channel === undefined && rawSender.length === 0 && channelInput.isFeishuSessionId(cleanSessionId)) {
      messageChannel = 'feishu';
    }

    let sessionChannel: MessageChannel = messageChannel;
    if (channelInput.isFeishuSessionId(cleanSessionId)) {
      sessionChannel = 'feishu';
    }

    let sender = rawSender;
    if (sender.length === 0) {
      sender = 'web';
      if (messageChannel === 'feishu') {
        sender = 'feishu:unknown';
      }
    }
    if (messageChannel === 'feishu' && channelInput.resolveChannelFromSender(sender) !== 'feishu') {
      sender = `feishu:${sender}`;
    }

    const effectiveKind: BotSessionKind = existingStored?.kind ?? 'front';
    let effectiveModel = existingStored?.model ?? bot.model;
    if (input.model !== undefined && input.model.trim().length > 0) {
      effectiveModel = input.model.trim();
    }

    const session = persist.resolveOrRestoreSession(rt, {
      sessionId: cleanSessionId,
      model: effectiveModel,
      kind: effectiveKind,
      stored: existingStored,
    });
    if (
      existingStored === undefined
      && channelHelpers.isPeerSessionId(cleanSessionId)
      && !Object.hasOwn(session.row.meta, 'ownerRole')
    ) {
      session.setMeta('ownerRole', 'boss_admin');
    }
    if (existingStored === undefined && input.owner !== undefined) {
      const hasExistingOwner =
        Object.hasOwn(session.row.meta, 'ownerUserId')
        || Object.hasOwn(session.row.meta, 'ownerUsername')
        || Object.hasOwn(session.row.meta, 'ownerRole');
      if (!hasExistingOwner) {
        if (typeof input.owner.ownerUserId === 'string' && input.owner.ownerUserId.trim().length > 0) {
          session.setMeta('ownerUserId', input.owner.ownerUserId.trim());
        }
        if (typeof input.owner.ownerUsername === 'string' && input.owner.ownerUsername.trim().length > 0) {
          session.setMeta('ownerUsername', input.owner.ownerUsername.trim());
        }
        if (typeof input.owner.ownerRole === 'string' && input.owner.ownerRole.trim().length > 0) {
          session.setMeta('ownerRole', input.owner.ownerRole.trim());
        }
      }
    }
    const prevState = session.row.state;
    const createdAt = input.createdAt ?? Date.now();
    let messageId = `msg_${crypto.randomBytes(6).toString('hex')}`;
    if (input.messageId !== undefined && /^msg_[0-9a-f]{12}$/u.test(input.messageId.trim())) {
      messageId = input.messageId.trim();
    }

    if (sessionChannel === 'feishu') {
      session.setMeta('channel', 'feishu');
    }
    if (sessionChannel === 'peer') {
      session.setMeta('channel', 'peer');
    }
    if (input.relayPending !== undefined) {
      session.setMeta('relayPending', sessionCodec.sanitizeRelayPendingMeta(input.relayPending));
    }
    const effectiveState: SessionState = input.initialState ?? 'running';
    session.row.state = effectiveState;
    const userEntry: { -readonly [K in keyof SessionMessage]: SessionMessage[K] } = {
      role: 'user',
      text: cleanText,
      timestamp: createdAt,
      channel: messageChannel,
      from: sender,
      messageId,
    };
    if (input.clientMsgId !== undefined && input.clientMsgId.trim().length > 0) {
      userEntry.clientMsgId = input.clientMsgId.trim();
    }
    if (normalizedAttachments.length > 0) {
      userEntry.attachments = normalizedAttachments;
    }
    session.messages.push(userEntry);

    const metaJson = JSON.stringify(session.row.meta);
    const effectiveTaskId = existingStored?.taskId ?? '';
    let initialMsgStatus = 'pending';
    if (effectiveState === 'done') {
      initialMsgStatus = 'done';
    }
    if (effectiveState === 'failed') {
      initialMsgStatus = 'failed';
    }

    await rt.ctx.db.transaction(async (tx) => {
      await tx.upsert(
        schema.botSessionsTable,
        {
          id: session.row.id,
          botId: bot.id,
          botName: bot.name,
          workspace: workspaceName,
          model: effectiveModel,
          state: effectiveState,
          steps: session.row.steps,
          reply: session.row.reply,
          transcriptJson: JSON.stringify(session.messages),
          metaJson,
          kind: effectiveKind,
          originSessionId: existingStored?.originSessionId ?? '',
          forkFromNodeId: existingStored?.forkFromNodeId ?? '',
          taskId: effectiveTaskId,
          createdAt,
          updatedAt: createdAt,
        },
        'id',
        ['botId', 'botName', 'workspace', 'model', 'state', 'transcriptJson', 'metaJson', 'updatedAt'],
      );

      await tx.insert(schema.botMessagesTable, {
        id: messageId,
        sessionId: session.row.id,
        botId: bot.id,
        botName: bot.name,
        sender,
        workspace: workspaceName,
        text: cleanText,
        reply: '',
        status: initialMsgStatus,
        toolRecordsJson: '[]',
        turnNodeId: '',
        createdAt,
        updatedAt: createdAt,
      });
    });

    rt.ctx.emit('session/change', session, prevState);
    persist.writeSessionMarkdownDualLogSafe(rt, {
      session,
      botId: bot.id,
      botName: bot.name,
      workspace: workspaceName,
      channel: messageChannel,
      updatedAt: createdAt,
    });

    return {
      sessionId: session.row.id,
      messageId,
    };
  });
}

/**
 * 清理指定会话（内存与持久化 `sessions` 表）中的过期 `relayPending` 元数据，并将卡在 `running` 的状态安全收敛为终态（C5/C6 修复）。
 * @param rt Bots 运行时状态容器。
 * @param input 会话 ID、目标收敛状态及可选匹配的 relayMessageId（`#783` 单对象入参）。
 */
export async function clearSessionRelayPending(
  rt: BotsRuntime,
  input: {
    readonly sessionId: string;           /** 目标会话唯一 ID */
    readonly nextState?: SessionState;    /** 收敛后的目标会话状态（默认 done） */
    readonly relayMessageId?: number;     /** 可选仅当 relayPending.relayMessageId 匹配时清理 */
  },
): Promise<void> {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) return;

  const targetState: SessionState = input.nextState ?? 'done';
  await rt.sessionQueue.run(cleanSessionId, async () => {
    const cachedMem = rt.ctx.sessions.get(cleanSessionId);
    if (cachedMem !== undefined) {
      const memPending = cachedMem.getMeta<unknown>('relayPending');
      let memRelayId: unknown;
      if (checks.isRecord(memPending)) {
        memRelayId = memPending.relayMessageId;
      }
      const shouldClearMem =
        input.relayMessageId === undefined
        || (memRelayId !== undefined && memRelayId === input.relayMessageId);
      if (shouldClearMem && Object.hasOwn(cachedMem.row.meta, 'relayPending')) {
        delete cachedMem.row.meta.relayPending;
      }
      if (shouldClearMem && cachedMem.row.state === 'running') {
        const prevState = cachedMem.row.state;
        cachedMem.row.state = targetState;
        rt.ctx.emit('session/change', cachedMem, prevState);
      }
    }

    const existingStored = await store.getSession(rt, cleanSessionId);
    if (existingStored === undefined) return;

    const storedPending = existingStored.meta.relayPending;
    const storedRelayId = storedPending?.relayMessageId;
    const shouldClearDb =
      input.relayMessageId === undefined
      || (storedRelayId !== undefined && storedRelayId === input.relayMessageId);
    if (!shouldClearDb) return;

    const nextMeta = sessionCodec.cloneSafeMeta(existingStored.meta);
    let changed = false;
    if (Object.hasOwn(nextMeta, 'relayPending')) {
      delete nextMeta.relayPending;
      changed = true;
    }
    let nextDbState = existingStored.state;
    if (existingStored.state === 'running') {
      nextDbState = targetState;
      changed = true;
    }
    if (!changed) return;

    await rt.ctx.db.updateWhere(
      schema.botSessionsTable,
      {
        state: nextDbState,
        metaJson: JSON.stringify(nextMeta),
        updatedAt: Date.now(),
      },
      { id: cleanSessionId },
    );
  });
}

/**
 * 轻量更新指定会话的 `relayPending` 挂起状态文案（例如 Spoke 收到 Hub `chat_status` 处理中通知），
 * 不产生额外消息气泡，仅刷新 `meta_json` 并触发 `session/change`。
 * @param rt Bots 运行时状态容器。
 * @param input 会话 ID 与新挂起元信息（`#783` 单对象入参）。
 */
export async function updateSessionRelayPending(
  rt: BotsRuntime,
  input: {
    readonly sessionId: string;                 /** 目标会话唯一 ID */
    readonly relayPending: RelayPendingMeta;    /** 更新后的挂起元信息 */
  },
): Promise<void> {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) return;

  const sanitized = sessionCodec.sanitizeRelayPendingMeta(input.relayPending);
  await rt.sessionQueue.run(cleanSessionId, async () => {
    const existingStored = await store.getSession(rt, cleanSessionId);
    const cachedMem = rt.ctx.sessions.get(cleanSessionId);
    if (existingStored === undefined && cachedMem === undefined) return;

    if (cachedMem !== undefined) {
      const prevState = cachedMem.row.state;
      cachedMem.setMeta('relayPending', sanitized);
      rt.ctx.emit('session/change', cachedMem, prevState);
    }

    if (existingStored !== undefined) {
      const nextMeta = sessionCodec.cloneSafeMeta(existingStored.meta);
      nextMeta.relayPending = sanitized;
      await rt.ctx.db.updateWhere(
        schema.botSessionsTable,
        {
          metaJson: JSON.stringify(nextMeta),
          updatedAt: Date.now(),
        },
        { id: cleanSessionId },
      );
    }
  });
}
