/**
 * Bots 外部协同 AI 回信镜像落库模块（归属 `agent-core/bots` L9 层）：
 * 负责将外部协同 AI / 远程友机的回信结果同步回写至 `sessions` / `messages`、触发 `session/change` 并刷新双轨留档。
 */
import * as crypto from 'node:crypto';
import type { SessionMessage, SessionState } from '../../../Sessions.ts';
import * as schema from '../BotsSchema.ts';
import * as channelInput from './ChannelInput.ts';
import * as persist from './Persist.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import type { BotSessionKind, MessageChannel, MirrorReplyMessageInput } from './Types.ts';

/**
 * 将外部协同 AI 的回信结果同步回写到 `bot_sessions` / `bot_messages` 并触发 `session/change`（零 DB 迁移）。
 * 若会话尚未存在且未提供 `createIfMissing` 则返回 false，不污染独立测试库表。
 * @param rt Bots 运行时状态容器。
 * @param input 回写目标会话、消息 ID、回执正文与终态的单对象入参（遵循 `#783` 规范）。
 * @returns 成功匹配并回写返回 true，目标会话不存在返回 false。
 */
export async function mirrorReplyMessage(rt: BotsRuntime, input: MirrorReplyMessageInput): Promise<boolean> {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) return false;

  const replyText = input.replyText.trim();
  if (replyText.length === 0) return false;

  return rt.sessionQueue.run(cleanSessionId, async () => {
    const existingStored = await store.getSession(rt, cleanSessionId);
    const cachedMem = rt.ctx.sessions.get(cleanSessionId);
    if (existingStored === undefined && cachedMem === undefined && input.createIfMissing === undefined) {
      return false;
    }

    const fallbackBot = rt.getBot(existingStored?.botId) ?? rt.botList[0] ?? sessionCodec.FALLBACK_BOT;
    const effectiveBotId = existingStored?.botId ?? input.createIfMissing?.id ?? fallbackBot.id;
    const effectiveBotName = existingStored?.botName ?? input.createIfMissing?.name ?? fallbackBot.name;
    const effectiveWorkspace = existingStored?.workspace ?? input.createIfMissing?.workspace ?? fallbackBot.workspace;
    const effectiveKind: BotSessionKind = sessionCodec.normalizeSessionKind(
      existingStored?.kind ?? cachedMem?.row.kind,
      'front',
    );
    const effectiveModel =
      existingStored?.model
      ?? cachedMem?.row.model
      ?? input.createIfMissing?.model
      ?? fallbackBot.model;
    const session = persist.resolveOrRestoreSession(rt, {
      sessionId: cleanSessionId,
      model: effectiveModel,
      kind: effectiveKind,
      stored: existingStored,
    });

    const prevState = session.row.state;
    const nextStatus: SessionState = input.status ?? 'done';
    const repliedAt = input.repliedAt ?? Date.now();
    let turnNodeId = '';
    if (nextStatus === 'done') {
      turnNodeId = `node_${crypto.randomBytes(6).toString('hex')}`;
    }

    const cleanWorkerId = input.workerId?.trim() ?? '';
    let replyFrom = input.from?.trim() ?? '';
    if (replyFrom.length === 0 && cleanWorkerId.length > 0) {
      replyFrom = `relay:${cleanWorkerId}`;
    }
    let replyChannel: MessageChannel | 'relay' | undefined = input.channel;
    if (replyChannel === undefined && (cleanWorkerId.length > 0 || replyFrom.toLowerCase().startsWith('relay:'))) {
      replyChannel = 'relay';
    }
    const assistantEntry: { -readonly [K in keyof SessionMessage]: SessionMessage[K] } = {
      role: 'assistant',
      text: replyText,
      timestamp: repliedAt,
    };
    if (replyFrom.length > 0) {
      assistantEntry.from = replyFrom;
    }
    if (replyChannel !== undefined) {
      assistantEntry.channel = replyChannel;
    }
    session.messages.push(assistantEntry);
    session.row.steps += 1;
    session.row.state = nextStatus;
    session.row.reply = replyText;
    if (Object.hasOwn(session.row.meta, 'relayPending')) {
      delete session.row.meta.relayPending;
    }

    const metaJson = JSON.stringify(session.row.meta);
    let targetMsgId = input.botMessageId?.trim() ?? '';

    await rt.ctx.db.transaction(async (tx) => {
      if (existingStored === undefined) {
        await tx.upsert(
          schema.botSessionsTable,
          {
            id: cleanSessionId,
            botId: effectiveBotId,
            botName: effectiveBotName,
            workspace: effectiveWorkspace,
            model: effectiveModel,
            state: nextStatus,
            steps: session.row.steps,
            reply: replyText,
            transcriptJson: JSON.stringify(session.messages),
            metaJson,
            kind: effectiveKind,
            originSessionId: '',
            forkFromNodeId: '',
            taskId: '',
            createdAt: repliedAt,
            updatedAt: repliedAt,
          },
          'id',
          ['state', 'steps', 'reply', 'transcriptJson', 'metaJson', 'updatedAt'],
        );
      }
      if (existingStored !== undefined) {
        await tx.updateWhere(
          schema.botSessionsTable,
          {
            state: nextStatus,
            steps: session.row.steps,
            reply: replyText,
            transcriptJson: JSON.stringify(session.messages),
            metaJson,
            updatedAt: repliedAt,
          },
          { id: cleanSessionId },
        );
      }

      if (targetMsgId.length === 0) {
        const pendingRows = await tx.findMany(schema.botMessagesTable, {
          where: { sessionId: cleanSessionId, status: 'pending' },
          orderBy: 'createdAt',
          orderDir: 'desc',
          limit: 1,
        });
        if (pendingRows.length > 0) {
          targetMsgId = pendingRows[0].id;
        }
      }

      if (targetMsgId.length > 0) {
        await tx.updateWhere(
          schema.botMessagesTable,
          {
            reply: replyText,
            status: nextStatus,
            turnNodeId,
            updatedAt: repliedAt,
          },
          { id: targetMsgId },
        );
      }
    });

    rt.ctx.emit('session/change', session, prevState);
    const channelForMd = channelInput.resolveSessionChannel({
      sessionId: cleanSessionId,
      meta: session.row.meta,
      transcript: session.messages,
    });
    persist.writeSessionMarkdownDualLogSafe(rt, {
      session,
      botId: effectiveBotId,
      botName: effectiveBotName,
      workspace: effectiveWorkspace,
      channel: channelForMd,
      updatedAt: repliedAt,
    });
    return true;
  });
}
