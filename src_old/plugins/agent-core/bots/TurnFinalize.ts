/**
 * Bots 单轮对话终态收尾与原子落盘模块（归属 `agent-core/bots` L7 层）：
 * 负责正常完成（含行内全链路调试追踪块回写）、轮前中止（stopped）与异常兜底（failed）三类终态的事务持久化与双轨留档。
 */
import * as crypto from 'node:crypto';
import type { Session, SessionRow } from '../../../Sessions.ts';
import * as checks from '../../../utils/Checks.ts';
import type { BotConfig } from '../../../utils/Checks.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import * as schema from '../BotsSchema.ts';
import * as persist from './Persist.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import type { CapturedDebugTraceEvent } from './TraceDebug.ts';
import * as traceDebug from './TraceDebug.ts';
import type { BotSessionKind, MessageChannel, ReceiveMessageResult } from './Types.ts';

/**
 * 轮次启动前被队列层中止时，清理临时元信息并将 `sessions` / `messages` 原子回写为 `stopped`。
 * @param rt Bots 运行时状态容器。
 * @param input 当前会话、消息 ID、机器人与渠道上下文。
 * @returns 已中止的对话回执。
 */
export async function finalizeTurnStopped(
  rt: BotsRuntime,
  input: {
    readonly session: Session;                  /** 内存会话实例 */
    readonly messageId: string;                 /** 当前持久化消息 ID */
    readonly bot: BotConfig;                    /** 当前机器人配置 */
    readonly messageChannel: MessageChannel;    /** 本轮入站渠道标识 */
  },
): Promise<ReceiveMessageResult> {
  const { session, messageId, bot, messageChannel } = input;
  delete session.row.meta.turnPolicy;
  delete session.row.meta.activeActorRole;
  session.row.state = 'stopped';
  const stopAt = Date.now();
  await rt.ctx.db.transaction(async (tx) => {
    const stopMetaJson = await persist.serializePersistMetaInTx(rt, tx, session);
    await tx.updateWhere(
      schema.botSessionsTable,
      {
        state: 'stopped',
        metaJson: stopMetaJson,
        updatedAt: stopAt,
      },
      { id: session.row.id },
    );
    await tx.updateWhere(
      schema.botMessagesTable,
      {
        status: 'stopped',
        updatedAt: stopAt,
      },
      { id: messageId },
    );
  });
  return {
    ok: false,
    messageId,
    sessionId: session.row.id,
    turnNodeId: '',
    bot: bot.name,
    reply: '',
    status: 'stopped',
    steps: session.row.steps,
    toolRecords: [],
    channel: messageChannel,
  };
}

/**
 * 正常完成一轮对话后的收尾流程：提取工具明细、按需追加调试追踪块、生成 `turnNodeId`、事务回写库表并写 Markdown 双轨留档。
 * @param rt Bots 运行时状态容器。
 * @param input 本轮对话执行上下文与 `session.run()` 终态快照。
 * @returns 本轮对话最终回执。
 */
export async function finalizeTurnOk(
  rt: BotsRuntime,
  input: {
    readonly session: Session;                                            /** 内存会话实例 */
    readonly finalRow: SessionRow;                                        /** session.run() 返回的终态行 */
    readonly messageId: string;                                           /** 当前持久化消息 ID */
    readonly bot: BotConfig;                                              /** 目标机器人配置 */
    readonly sender: string;                                              /** 消息发送方标识 */
    readonly messageChannel: MessageChannel;                              /** 入站渠道标识 */
    readonly effectiveKind: BotSessionKind;                               /** 生效会话类型 */
    readonly workspaceName: string;                                       /** 轮初工作区名称 */
    readonly hasExplicitWorkspace: boolean;                               /** 是否显式覆盖工作区 */
    readonly turnStartIndex: number;                                      /** 本轮起始轨迹下标 */
    readonly stepsBeforeTurn: number;                                     /** 轮初累计步数 */
    readonly turnStartMs: number;                                         /** 轮初启动毫秒时间戳 */
    readonly traceDebugEnabled: boolean;                                  /** 是否启用本轮行内调试追踪 */
    readonly beforeTraceSeq: number;                                      /** 本轮启动前 trace 游标序号 */
    readonly realtimeTraceEvents: readonly CapturedDebugTraceEvent[];     /** 实时捕获的 trace/record 事件 */
  },
): Promise<ReceiveMessageResult> {
  const { session, finalRow, messageId, bot, messageChannel } = input;
  const turnMessages = session.messages.slice(input.turnStartIndex);
  const toolRecords = sessionCodec.extractToolRecords(turnMessages);
  const doneAt = Date.now();

  let finalReply = finalRow.reply;
  if (input.traceDebugEnabled) {
    const mergedTrace = await persist.buildMergedDebugTraceEvents(rt, {
      sessionId: session.row.id,
      afterSeq: input.beforeTraceSeq,
      realtimeEvents: input.realtimeTraceEvents,
    });
    const debugSnap = rt.turnDebugSnapshots.get(session.row.id);
    const rawFingerprints: unknown = session.row.meta.promptFingerprints;
    let systemMd5 = debugSnap?.systemMd5 ?? '';
    if (checks.isRecord(rawFingerprints) && typeof rawFingerprints.beforeModelSystem === 'string') {
      if (rawFingerprints.beforeModelSystem.length > 0) {
        systemMd5 = rawFingerprints.beforeModelSystem;
      }
    }
    const turnSteps = Math.max(0, finalRow.steps - input.stepsBeforeTurn);
    const elapsedMs = Math.max(0, doneAt - input.turnStartMs);
    const debugBlock = traceDebug.formatDebugTraceBlock({
      channel: messageChannel,
      sender: input.sender,
      sessionId: session.row.id,
      botName: bot.name,
      botId: bot.id,
      model: debugSnap?.model ?? finalRow.model,
      thinkingLabel: debugSnap?.thinkingLabel
        ?? sessionCodec.resolveEffectiveMaxThinking(input.effectiveKind, session.row.meta),
      workspace: debugSnap?.workspace ?? input.workspaceName,
      systemMd5,
      toolRecords,
      traceEvents: mergedTrace.events,
      omittedEventCount: mergedTrace.omittedCount,
      status: finalRow.state,
      turnSteps,
      elapsedMs,
    });

    if (finalReply.length > 0) {
      finalReply = `${finalReply}\n\n${debugBlock}`;
    }
    if (finalReply.length === 0) {
      finalReply = debugBlock;
    }
    session.row.reply = finalReply;

    //M 同步将调试追踪块回写到本轮持久化 assistant 最终消息正文，确保飞书与桌面端聊天记录一致可见。
    for (let idx = session.messages.length - 1; idx >= input.turnStartIndex; idx -= 1) {
      const candidateMsg = session.messages[idx];
      const hasPendingCalls = candidateMsg.toolCalls !== undefined && candidateMsg.toolCalls.length > 0;
      if (candidateMsg.role === 'assistant' && !hasPendingCalls) {
        session.messages[idx] = {
          ...candidateMsg,
          text: finalReply,
        };
        break;
      }
    }
  }

  let turnNodeId = '';
  if (finalRow.state === 'done') {
    turnNodeId = `node_${crypto.randomBytes(6).toString('hex')}`;
  }
  const persistedWorkspace = persist.resolvePersistedTurnWorkspace(rt, {
    session,
    fallbackWorkspace: input.workspaceName,
    hasExplicitWorkspace: input.hasExplicitWorkspace,
  });

  //M 正常完成一轮对话后，同一事务合入最新 traceEnabled 后回写状态、工作区、轨迹、meta 与本条消息节点 ID。
  await rt.ctx.db.transaction(async (tx) => {
    const finalMetaJson = await persist.serializePersistMetaInTx(rt, tx, session);
    await tx.updateWhere(
      schema.botSessionsTable,
      {
        workspace: persistedWorkspace,                       /** 本轮生效或动态绑定工作区 */
        state: finalRow.state,                               /** 终态状态 */
        steps: finalRow.steps,                               /** 最新累计步数 */
        reply: finalReply,                                   /** 最新最终回复 */
        transcriptJson: JSON.stringify(session.messages),    /** 更新完整轨迹 */
        metaJson: finalMetaJson,                             /** 更新扩展元数据 */
        updatedAt: doneAt,                                   /** 完成时间 */
      },
      { id: session.row.id },
    );

    await tx.updateWhere(
      schema.botMessagesTable,
      {
        workspace: persistedWorkspace,                   /** 本轮生效工作区名 */
        reply: finalReply,                               /** 本轮最终回复 */
        status: finalRow.state,                          /** 本轮终态状态 */
        toolRecordsJson: JSON.stringify(toolRecords),    /** 工具调用明细 */
        turnNodeId,                                      /** 完结轮次可寻址节点 ID */
        updatedAt: doneAt,                               /** 完成时间 */
      },
      { id: messageId },
    );
  });

  persist.writeSessionMarkdownDualLogSafe(rt, {
    session,
    botId: bot.id,
    botName: bot.name,
    workspace: persistedWorkspace,
    channel: messageChannel,
    updatedAt: doneAt,
  });

  return {
    ok: finalRow.state === 'done',    /** 是否以 done 正常结束 */
    messageId,                        /** 持久化消息 ID */
    sessionId: session.row.id,        /** 所属会话 ID */
    turnNodeId,                       /** 本轮完结可寻址节点 ID */
    bot: bot.name,                    /** 处理机器人显示名 */
    reply: finalReply,                /** 最终回复文本 */
    status: finalRow.state,           /** 会话终止状态 */
    steps: finalRow.steps,            /** 累计推理步数 */
    toolRecords,                      /** 本轮工具调用明细 */
    channel: messageChannel,          /** 本轮消息来源渠道标识 */
  };
}

/**
 * 单轮对话抛错时的异常兜底收尾：在事务内合入最新 `traceEnabled` 后原子回写 `failed` 并刷新双轨留档。
 * @param rt Bots 运行时状态容器。
 * @param input 当前会话、异常对象及本轮持久化上下文。
 */
export async function finalizeTurnFailed(
  rt: BotsRuntime,
  input: {
    readonly session: Session;                  /** 内存会话实例 */
    readonly error: unknown;                    /** 捕获的未处理异常 */
    readonly messageId: string;                 /** 当前持久化消息 ID */
    readonly bot: BotConfig;                    /** 当前机器人配置 */
    readonly messageChannel: MessageChannel;    /** 入站渠道标识 */
    readonly workspaceName: string;             /** 轮初工作区名称 */
    readonly hasExplicitWorkspace: boolean;     /** 是否显式覆盖工作区 */
    readonly turnStartIndex: number;            /** 本轮起始轨迹下标 */
  },
): Promise<void> {
  const { session, messageId, bot, messageChannel } = input;
  delete session.row.meta.turnPolicy;
  delete session.row.meta.activeActorRole;
  //G 异常兜底：即使关口钩子强抛未捕获错误，也要在事务内合并最新 traceEnabled 后原子回写 failed，避免永久卡死。
  const errSummary = sessionHelpers.getErrorSummary(input.error);
  session.row.reply = errSummary;
  session.row.state = 'failed';
  const failAt = Date.now();
  const turnMessages = session.messages.slice(input.turnStartIndex);
  const toolRecords = sessionCodec.extractToolRecords(turnMessages);
  const failWorkspace = persist.resolvePersistedTurnWorkspace(rt, {
    session,
    fallbackWorkspace: input.workspaceName,
    hasExplicitWorkspace: input.hasExplicitWorkspace,
  });

  await rt.ctx.db.transaction(async (tx) => {
    const failMetaJson = await persist.serializePersistMetaInTx(rt, tx, session);
    await tx.updateWhere(
      schema.botSessionsTable,
      {
        workspace: failWorkspace,                            /** 保留本轮绑定工作区 */
        state: 'failed',                                     /** 失败兜底状态 */
        steps: session.row.steps,                            /** 已执行步数 */
        reply: errSummary,                                   /** 异常摘要写入回复 */
        transcriptJson: JSON.stringify(session.messages),    /** 保留已产生轨迹 */
        metaJson: failMetaJson,                              /** 保留当前扩展元数据 */
        updatedAt: failAt,                                   /** 失败回写时间 */
      },
      { id: session.row.id },
    );

    await tx.updateWhere(
      schema.botMessagesTable,
      {
        workspace: failWorkspace,                        /** 保留本轮绑定工作区 */
        reply: errSummary,                               /** 异常摘要写入消息回复 */
        status: 'failed',                                /** 消息标记为失败 */
        toolRecordsJson: JSON.stringify(toolRecords),    /** 保留已完成工具明细 */
        turnNodeId: '',                                  /** 失败轮次不产生可分叉节点 */
        updatedAt: failAt,                               /** 失败回写时间 */
      },
      { id: messageId },
    );
  });
  persist.writeSessionMarkdownDualLogSafe(rt, {
    session,
    botId: bot.id,
    botName: bot.name,
    workspace: failWorkspace,
    channel: messageChannel,
    updatedAt: failAt,
  });
}
