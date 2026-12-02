/**
 * Bots 同会话串行队列内单轮推理主循环模块（归属 `agent-core/bots` L8 层）：
 * 负责在 `sessionQueue` 串行锁保护下完成会话恢复、归属与思考护栏初始化、入站事务落库、四关口推理循环与资源清理。
 */
import * as crypto from 'node:crypto';
import type { SessionMessage } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as checks from '../../../utils/Checks.ts';
import type { BotConfig } from '../../../utils/Checks.ts';
import type { TraceRecordPayload, TraceService } from '../../trace/index.ts';
import * as schema from '../BotsSchema.ts';
import * as genesMod from '../Genes.ts';
import type { TurnPolicy } from '../TurnPolicy.ts';
import * as channelInput from './ChannelInput.ts';
import * as persist from './Persist.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import type { CapturedDebugTraceEvent } from './TraceDebug.ts';
import * as traceDebug from './TraceDebug.ts';
import * as turnFinalize from './TurnFinalize.ts';
import type {
  BotSessionKind,
  ChatAttachment,
  MessageChannel,
  ReceiveMessageResult,
  SessionOwnerMeta,
  ThinkingEffort,
} from './Types.ts';

/** `processMessageLocked` 执行上下文参数对象（遵循 `#783` 规范）。 */
export interface ProcessMessageLockedParams {
  readonly sessionId: string;                          /** 会话唯一 ID */
  readonly cleanText: string;                          /** 校验后的非空用户消息文本 */
  readonly promptText: string;                         /** 剥离行内调试标签后送往大模型的纯净文本 */
  readonly traceDebugEnabled: boolean;                 /** 是否开启本轮行内全链路调试追踪 */
  readonly sender: string;                             /** 发送方标识 */
  readonly channel?: MessageChannel;                   /** 可选服务端核验后的真实传输渠道 */
  readonly bot: BotConfig;                             /** 目标机器人配置 */
  readonly workspaceName: string;                      /** 已核验工作区名称 */
  readonly hasExplicitWorkspace: boolean;              /** 本轮是否显式覆盖了工作区参数 */
  readonly requestedKind?: BotSessionKind;             /** 可选显式会话类型 */
  readonly taskId: string;                             /** 可选关联任务 ID */
  readonly requestedEffort?: ThinkingEffort;           /** 可选思考强度要求 */
  readonly overrideModel?: string;                     /** 可选单轮模型覆盖标识 */
  readonly attachments: readonly ChatAttachment[];     /** 已校验的本轮附件列表 */
  readonly traceEnabled?: boolean;                     /** 可选新建会话时写入 meta.traceEnabled 并同步开启录制 */
  readonly owner?: SessionOwnerMeta;                   /** 可选服务端依据 requestAuth 注入的只读归属元信息 */
  readonly turnPolicy?: TurnPolicy;                    /** 可选单轮安全隔离策略 */
  readonly actorRole?: string;                         /** 可选本轮核验触发者角色（仅当轮内存生效） */
  readonly messageId?: string;                         /** 可选队列层预分配消息主键 ID */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID */
  readonly shouldAbort?: () => boolean;                /** 可选队列层轮次启动前中止检查回调 */
}

/**
 * 在同 sessionId 串行队列锁保护下执行完整消息入库、四关口对话循环与原子状态落盘（异常亦回写 failed）。
 * @param rt Bots 运行时状态容器。
 * @param params 已校验的消息执行上下文参数。
 * @returns 本轮对话结果、turnNodeId 与工具调用明细。
 */
export async function processMessageLocked(
  rt: BotsRuntime,
  params: ProcessMessageLockedParams,
): Promise<ReceiveMessageResult> {
  const existingStored = await store.getSession(rt, params.sessionId);
  const messageChannel = params.channel ?? channelInput.resolveChannelFromSender(params.sender);
  const messageId = params.messageId ?? `msg_${crypto.randomBytes(6).toString('hex')}`;
  if (params.shouldAbort?.() === true) {
    return {
      ok: false,
      messageId,
      sessionId: params.sessionId,
      turnNodeId: '',
      bot: params.bot.name,
      reply: '',
      status: 'stopped',
      steps: existingStored?.steps ?? 0,
      toolRecords: [],
      channel: messageChannel,
    };
  }

  let effectiveKind: BotSessionKind = sessionCodec.normalizeSessionKind(params.requestedKind, 'front');
  if (existingStored !== undefined) {
    if (params.requestedKind !== undefined && params.requestedKind !== existingStored.kind) {
      throw new Error(`会话 ${params.sessionId} 类型为 ${existingStored.kind}，不可切换为 ${params.requestedKind}`);
    }
    effectiveKind = existingStored.kind;
  }

  const effectiveModel = params.overrideModel ?? params.bot.model;
  const wasCached = rt.ctx.sessions.get(params.sessionId) !== undefined;
  const session = persist.resolveOrRestoreSession(rt, {
    sessionId: params.sessionId,
    model: effectiveModel,
    kind: effectiveKind,
    stored: existingStored,
  });
  if (
    existingStored === undefined
    && channelHelpers.isPeerSessionId(params.sessionId)
    && !Object.hasOwn(session.row.meta, 'ownerRole')
  ) {
    session.setMeta('ownerRole', 'boss_admin');
  }
  //G 仅在新建会话首次落盘且尚未写入归属元信息时，由服务端依据 requestAuth 写入只读归属字段（不可覆写）。
  if (existingStored === undefined && params.owner !== undefined) {
    const hasExistingOwner =
      Object.hasOwn(session.row.meta, 'ownerUserId')
      || Object.hasOwn(session.row.meta, 'ownerUsername')
      || Object.hasOwn(session.row.meta, 'ownerRole');
    if (!hasExistingOwner) {
      if (typeof params.owner.ownerUserId === 'string' && params.owner.ownerUserId.trim().length > 0) {
        session.setMeta('ownerUserId', params.owner.ownerUserId.trim());
      }
      if (typeof params.owner.ownerUsername === 'string' && params.owner.ownerUsername.trim().length > 0) {
        session.setMeta('ownerUsername', params.owner.ownerUsername.trim());
      }
      if (typeof params.owner.ownerRole === 'string' && params.owner.ownerRole.trim().length > 0) {
        session.setMeta('ownerRole', params.owner.ownerRole.trim());
      }
    }
    const actorBoundary = rt.sessionAllowedWorkspaces.get(params.sessionId);
    if (
      actorBoundary !== undefined
      && actorBoundary.length > 0
      && !Object.hasOwn(session.row.meta, 'ownerAllowedWorkspaces')
    ) {
      session.setMeta('ownerAllowedWorkspaces', [...actorBoundary]);
    }
  }
  if (
    existingStored === undefined
    && typeof params.traceEnabled === 'boolean'
    && !Object.hasOwn(session.row.meta, 'traceEnabled')
    && !rt.latestSessionTraceToggle.has(params.sessionId)
  ) {
    session.setMeta('traceEnabled', params.traceEnabled);
  }
  if (!wasCached) {
    const hasExplicitStoredMeta =
      Object.hasOwn(session.row.meta, 'maxThinkingEffort')
      || Object.hasOwn(session.row.meta, 'thinkingEffort')
      || (existingStored !== undefined && existingStored.originSessionId.length > 0);
    if (!hasExplicitStoredMeta && params.requestedEffort === undefined && effectiveKind === 'front') {
      rt.autoThinkingSessions.add(params.sessionId);
    }
  }
  if (params.requestedEffort !== undefined || effectiveKind !== 'front') {
    rt.autoThinkingSessions.delete(params.sessionId);
  }

  //M 在调模型前写入并校验思考强度护栏（front 严格封顶 medium），供上游模型层读取。
  const existingMaxEffort = sessionCodec.parseThinkingEffort(session.row.meta.maxThinkingEffort, false);
  const desiredEffort = params.requestedEffort ?? existingMaxEffort;
  const effectiveMaxEffort = sessionCodec.clampThinkingEffortForKind(effectiveKind, desiredEffort);
  session.setMeta('maxThinkingEffort', effectiveMaxEffort);
  persist.syncSessionFallbackModelsMeta(rt, {
    session,
    bot: params.bot,
    effectiveModel,
    existingStored,
  });
  if (effectiveKind === 'front') {
    sessionCodec.guardFrontSessionMeta(session.row.meta);
  }

  const turnStartIndex = session.messages.length;
  const stepsBeforeTurn = session.row.steps;
  const now = Date.now();
  const effectiveTaskId = params.taskId || existingStored?.taskId || '';

  //M 1. 事务内合入最新 traceEnabled 后 UPSERT 会话并插入新消息记录，避免提前冻结 meta_json 覆盖并发开关。
  await rt.ctx.db.transaction(async (tx) => {
    const initialMetaJson = await persist.serializePersistMetaInTx(rt, tx, session);
    await tx.upsert(
      schema.botSessionsTable,
      {
        id: session.row.id,                                        /** 会话主键 ID */
        botId: params.bot.id,                                      /** 机器人配置 ID */
        botName: params.bot.name,                                  /** 机器人显示名 */
        workspace: params.workspaceName,                           /** 生效工作区名称 */
        model: effectiveModel,                                     /** 本轮实际模型标识（含单轮覆盖） */
        state: session.row.state,                                  /** 当前会话状态 */
        steps: session.row.steps,                                  /** 当前累计步数 */
        reply: session.row.reply,                                  /** 当前回复摘要 */
        transcriptJson: JSON.stringify(session.messages),          /** 序列化消息轨迹 */
        metaJson: initialMetaJson,                                 /** 序列化扩展元数据 */
        kind: effectiveKind,                                       /** 会话类型 */
        originSessionId: existingStored?.originSessionId ?? '',    /** 最初源会话 ID */
        forkFromNodeId: existingStored?.forkFromNodeId ?? '',      /** 分叉来源节点 ID */
        taskId: effectiveTaskId,                                   /** 可选关联任务 ID */
        createdAt: now,                                            /** 首次创建时间 */
        updatedAt: now,                                            /** 最近更新时间 */
      },
      'id',
      ['botId', 'botName', 'workspace', 'model', 'state', 'metaJson', 'taskId', 'updatedAt'],
    );

    await tx.insert(schema.botMessagesTable, {
      id: messageId,                      /** 消息主键 ID */
      sessionId: session.row.id,          /** 所属会话 ID */
      botId: params.bot.id,               /** 处理机器人 ID */
      botName: params.bot.name,           /** 处理机器人名 */
      sender: params.sender,              /** 发送方标识 */
      workspace: params.workspaceName,    /** 生效工作区名 */
      text: params.cleanText,             /** 入站消息正文 */
      reply: '',                          /** 初始空回复 */
      status: 'pending',                  /** 初始待处理状态 */
      toolRecordsJson: '[]',              /** 初始空工具记录 */
      turnNodeId: '',                     /** 完结后填充的可寻址节点 ID */
      createdAt: now,                     /** 创建毫秒时间戳 */
      updatedAt: now,                     /** 更新毫秒时间戳 */
    });
  });

  //M 2. 走完整 Cordis 四关口对话主循环；若抛未捕获异常亦保证 DB 原子回写 failed 再重抛。
  if (params.bot.systemPrompt.length > 0) {
    rt.sessionPrompts.set(session.row.id, params.bot.systemPrompt);
  }
  rt.activeTurnChannels.set(session.row.id, messageChannel);
  rt.activeTurnBotIds.set(session.row.id, params.bot.id);
  if (params.turnPolicy !== undefined) {
    rt.activeTurnPolicies.set(session.row.id, params.turnPolicy);
    session.setMeta('turnPolicy', params.turnPolicy);
  }
  const resolvedTurnActorRole = (params.turnPolicy?.role ?? params.actorRole ?? '').trim().toLowerCase();
  if (resolvedTurnActorRole.length > 0) {
    session.setMeta('activeActorRole', resolvedTurnActorRole);
  }
  if (resolvedTurnActorRole.length === 0) {
    delete session.row.meta.activeActorRole;
  }
  const genesSvc = genesMod.mountGenes({ ctx: rt.ctx });
  rt.turnGeneBundles.set(session.row.id, genesSvc.loadBotGenes({ botId: params.bot.id }));

  const turnStartMs = Date.now();
  const realtimeTraceEvents: CapturedDebugTraceEvent[] = [];
  let beforeTraceSeq = 0;
  let disposeTraceListener: (() => boolean) | undefined;
  let debugTurnStarted = false;
  const traceServiceForTurn: TraceService | undefined = rt.ctx.get('trace');
  if (traceServiceForTurn !== undefined) {
    traceServiceForTurn.setSessionTraceEnabled({
      sessionId: session.row.id,
      enabled: session.getMeta<unknown>('traceEnabled') === true,
    });
  }

  try {
    if (params.traceDebugEnabled) {
      if (traceServiceForTurn !== undefined) {
        traceServiceForTurn.beginSessionDebugTurn({ sessionId: session.row.id });
        debugTurnStarted = true;
      }
      rt.activeDebugSessions.add(session.row.id);
      beforeTraceSeq = await persist.getCurrentTraceCursorSeq(rt, session.row.id);
      disposeTraceListener = rt.ctx.on('trace/record', (payload: TraceRecordPayload) => {
        if (!checks.isRecord(payload) || payload.sessionId !== session.row.id) return;
        if (typeof payload.eventName !== 'string' || payload.eventName.trim().length === 0) return;

        realtimeTraceEvents.push({
          timestamp: Date.now(),
          eventName: payload.eventName.trim(),
          summary: traceDebug.summarizeTraceFields({
            facts: payload.facts,
            snapshot: payload.snapshot,
          }),
        });
      });
    }

    session.send(params.promptText);
    //M 为持久化轨迹中的本轮 user 消息附加渠道、来源、messageId、可选 clientMsgId 与附件，零表结构变更满足 #762。
    const pushedUserMsg = session.messages[turnStartIndex];
    if (pushedUserMsg !== undefined && pushedUserMsg.role === 'user') {
      const nextUserMsg: { -readonly [K in keyof SessionMessage]: SessionMessage[K] } = {
        ...pushedUserMsg,
        channel: messageChannel,
        from: params.sender,
        messageId,
      };
      if (params.clientMsgId !== undefined && params.clientMsgId.trim().length > 0) {
        nextUserMsg.clientMsgId = params.clientMsgId.trim();
      }
      if (params.attachments.length > 0) {
        nextUserMsg.attachments = params.attachments;
      }
      session.messages[turnStartIndex] = nextUserMsg;
    }

    if (params.shouldAbort?.() === true) {
      return await turnFinalize.finalizeTurnStopped(rt, {
        session,
        messageId,
        bot: params.bot,
        messageChannel,
      });
    }

    if (session.row.state === 'running') {
      session.row.state = 'idle';
    }
    const finalRow = await session.run();
    delete session.row.meta.turnPolicy;
    delete session.row.meta.activeActorRole;

    return await turnFinalize.finalizeTurnOk(rt, {
      session,
      finalRow,
      messageId,
      bot: params.bot,
      sender: params.sender,
      messageChannel,
      effectiveKind,
      workspaceName: params.workspaceName,
      hasExplicitWorkspace: params.hasExplicitWorkspace,
      turnStartIndex,
      stepsBeforeTurn,
      turnStartMs,
      traceDebugEnabled: params.traceDebugEnabled,
      beforeTraceSeq,
      realtimeTraceEvents,
    });
  } catch (error: unknown) {
    await turnFinalize.finalizeTurnFailed(rt, {
      session,
      error,
      messageId,
      bot: params.bot,
      messageChannel,
      workspaceName: params.workspaceName,
      hasExplicitWorkspace: params.hasExplicitWorkspace,
      turnStartIndex,
    });
    throw error;
  } finally {
    if (debugTurnStarted && traceServiceForTurn !== undefined) {
      traceServiceForTurn.endSessionDebugTurn({ sessionId: session.row.id });
    }
    if (disposeTraceListener !== undefined) {
      disposeTraceListener();
    }
    rt.activeDebugSessions.delete(session.row.id);
    rt.turnDebugSnapshots.delete(session.row.id);
    rt.activeTurnChannels.delete(session.row.id);
    rt.activeTurnPolicies.delete(session.row.id);
    delete session.row.meta.turnPolicy;
    delete session.row.meta.activeActorRole;
    rt.activeTurnBotIds.delete(session.row.id);
    rt.turnGeneBundles.delete(session.row.id);
    rt.sessionPrompts.delete(session.row.id);
    rt.clampedThinkingSessions.delete(session.row.id);
  }
}
