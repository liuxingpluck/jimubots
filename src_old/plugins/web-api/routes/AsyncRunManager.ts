/**
 * 异步消息受理状态 LRU 管理器与 Relay 协同回执原子结算控制器（C3/C4/C5/C6 竞态防线）。
 */
import type * as cordis from 'cordis';
import type { SessionState } from '../../../Sessions.ts';
import * as paramDiff from '../../../utils/ParamDiff.ts';
import type * as security from '../../../utils/Security.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import * as spanContext from '../../../utils/SpanContext.ts';
import type { ReceiveMessageInput, ReceiveMessageResult } from '../../../types/AgentCore.ts';
import type { RelayMessageRecord } from '../../../types/Collab.ts';
import type { EnqueueResult } from '../../agent-core/BotIngressTypes.ts';
import * as webChatLoggerMod from '../WebChatLogger.ts';
import * as parsers from './Parsers.ts';
import * as routeTypes from './Types.ts';

/**
 * 集中管理后台异步对话受理记录、挂起 Relay 映射与去重结清集合的状态管理器。
 */
export class AsyncRunManager {
  readonly asyncRuns = new Map<string, routeTypes.AsyncRunState>();           /** sessionId -> 异步状态 */
  readonly pendingRelayRuns = new Map<number, routeTypes.AsyncRunState>();    /** relayId -> 挂起状态 */
  private readonly settledRelayRunIds = new Set<number>();                    /** C3/C4 已结清去重集合，杜绝双重递减 */
  private readonly ctx: cordis.Context;                                       /** Cordis 插件上下文句柄 */
  private readonly isDisposed: () => boolean;                                 /** 服务卸载状态查询器 */
  private readonly finalizeStreams: (sessionId: string) => Promise<void>;     /** 终结指定会话 SSE 回调 */

  /**
   * 构造异步对话运行态管理器。
   * @param params Cordis 上下文、卸载状态查询器与 SSE 收尾回调。
   */
  constructor(params: {
    readonly ctx: cordis.Context;                                                /** Cordis 插件上下文 */
    readonly isDisposed: () => boolean;                                          /** 查询服务是否已卸载 */
    readonly finalizeStreamsForSession: (sessionId: string) => Promise<void>;    /** 收尾指定会话 SSE 流回调 */
  }) {
    this.ctx = params.ctx;
    this.isDisposed = params.isDisposed;
    this.finalizeStreams = params.finalizeStreamsForSession;
  }

  /**
   * 清空全部内存中的异步受理与挂起 Relay 追踪表（供插件停机时调用）。
   */
  clear(): void {
    this.pendingRelayRuns.clear();
    this.settledRelayRunIds.clear();
    this.asyncRuns.clear();
  }

  /**
   * 将指定 Relay 消息 ID 记入有界已结清集合（C3/C4 去重守卫，最多保留 5000 条防内存增长）。
   * @param relayMessageId 协同消息整数 ID。
   */
  markRelayRunSettled(relayMessageId: number): void {
    this.settledRelayRunIds.add(relayMessageId);
    if (this.settledRelayRunIds.size > 5000) {
      const oldest = this.settledRelayRunIds.values().next().value;
      if (oldest !== undefined) {
        this.settledRelayRunIds.delete(oldest);
      }
    }
  }

  /**
   * 原子认领并结清一条挂起中的 Relay 异步追踪（C3/C4 核心不变量：同一 relayMessageId 最多返回一次非空 runState）。
   * @param relayMessageId 协同消息整数 ID。
   * @returns 首次认领成功时返回对应的 AsyncRunState；已被其他路径结清或未登记返回 undefined。
   */
  trySettlePendingRelayRun(relayMessageId: number): routeTypes.AsyncRunState | undefined {
    if (this.settledRelayRunIds.has(relayMessageId)) {
      this.pendingRelayRuns.delete(relayMessageId);
      return undefined;
    }
    const runState = this.pendingRelayRuns.get(relayMessageId);
    if (runState === undefined) return undefined;

    this.pendingRelayRuns.delete(relayMessageId);
    this.markRelayRunSettled(relayMessageId);
    return runState;
  }

  /**
   * 登记并递增指定会话的后台异步受理状态（超出容量时仅淘汰已终结的旧记录）。
   * @param params 会话受理元信息。
   * @returns 更新后的 AsyncRunState 引用。
   */
  markAsyncRunStarted(params: routeTypes.MarkAsyncRunStartedParams): routeTypes.AsyncRunState {
    const now = Date.now();
    const existing = this.asyncRuns.get(params.sessionId);
    if (existing !== undefined) {
      existing.botId = params.botId;
      existing.botName = params.botName;
      existing.workspace = params.workspace;
      existing.channel = params.channel;
      existing.activeCount += 1;
      existing.status = 'running';
      existing.lastResult = undefined;
      existing.lastError = undefined;
      existing.updatedAt = now;
      sessionHelpers.touchLruEntry(this.asyncRuns, params.sessionId, existing);
      return existing;
    }

    const created: routeTypes.AsyncRunState = {
      sessionId: params.sessionId,
      botId: params.botId,
      botName: params.botName,
      workspace: params.workspace,
      kind: params.kind,
      channel: params.channel,
      ...(params.owner !== undefined && { owner: params.owner }),
      activeCount: 1,
      stopEpoch: 0,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    };
    sessionHelpers.touchLruEntry(this.asyncRuns, params.sessionId, created);
    this.pruneFinishedAsyncRuns();
    return created;
  }

  /**
   * 在容量超出上限时淘汰最早的已终结异步受理缓存记录（永不淘汰 activeCount > 0 的运行中记录）。
   */
  private pruneFinishedAsyncRuns(): void {
    if (this.asyncRuns.size <= routeTypes.MAX_CACHED_ASYNC_RUNS) return;

    for (const [runSessionId, runEntry] of this.asyncRuns.entries()) {
      if (this.asyncRuns.size <= routeTypes.MAX_CACHED_ASYNC_RUNS) {
        break;
      }
      if (runEntry.activeCount > 0) {
        continue;
      }
      this.asyncRuns.delete(runSessionId);
    }
  }

  /**
   * 在后台异步执行单轮机器人对话，结束后更新运行状态并收尾该会话所有 SSE 流。
   * @param runState 异步受理状态引用。
   * @param input 传给 bots.receiveMessage 的单对象参数。
   * @param queueHandle 可选持久化队列入队句柄。
   */
  async executeAsyncMessage(
    runState: routeTypes.AsyncRunState,
    input: ReceiveMessageInput & { readonly actor?: security.AuthContext },
    queueHandle?: EnqueueResult,
  ): Promise<void> {
    const turnEpoch = runState.stopEpoch;
    let handedOffToRelay = false;
    let turnTerminalState: SessionState = 'done';
    const webLogDataDir = webChatLoggerMod.resolveWebChatDataDir(this.ctx);
    webChatLoggerMod.appendWebChatLog({
      dataDir: webLogDataDir,
      channel: runState.channel,
      botId: runState.botId,
      sessionId: runState.sessionId,
      role: 'user',
      senderName: input.from,
      text: input.text,
      attachments: input.attachments,
    });
    try {
      const isAdminDebugAllowed = input.actor?.verified === true && input.actor.role === 'boss_admin';
      const isDebug = isAdminDebugAllowed && (paramDiff.isStackDocDebugText(input.text) || input.debug === true);
      const asyncTraceParams: Record<string, unknown> = {
        channel: 'web',
        endpoint: '/api/message/async',
        botId: runState.botId,
        sessionId: runState.sessionId,
        workspace: runState.workspace,
        model: input.model ?? '',
        userText: paramDiff.redactParamString(input.text, 2000).text,
        userTextPreview: paramDiff.buildRedactedTextPreview(input.text, 120),
        isDebug,
        attachmentCount: input.attachments?.length ?? 0,
        textLength: input.text.length,
        status: 'running',
      };
      const result = await spanContext.traceFn({
        anchorKey: 'turn/src/plugins/web-api/index.ts#WebApiService',
        sessionId: runState.sessionId,
        params: asyncTraceParams,
        run: async (): Promise<ReceiveMessageResult> => {
          let turnResult: ReceiveMessageResult | undefined;
          if (queueHandle !== undefined) {
            const settled = await queueHandle.settled;
            if (settled.error !== undefined) {
              if (settled.error instanceof Error) {
                throw settled.error;
              }
              throw new Error(parsers.getErrorMessage(settled.error));
            }
            turnResult = settled.receiveResult ?? {
              ok: settled.outcome.ok,
              messageId: settled.outcome.messageId,
              sessionId: runState.sessionId,
              turnNodeId: settled.outcome.turnNodeId ?? '',
              bot: runState.botName,
              reply: settled.outcome.reply,
              status: settled.outcome.status,
              steps: 0,
              toolRecords: [],
              channel: runState.channel,
              routedTo: settled.outcome.routedTo,
              relayMessageId: settled.outcome.relayMessageId,
            };
          }
          if (turnResult === undefined) {
            turnResult = await this.ctx.bots.receiveMessage(input);
          }
          asyncTraceParams.status = turnResult.status;
          asyncTraceParams.replyLength = turnResult.reply.length;
          asyncTraceParams.replyText = paramDiff.redactParamString(turnResult.reply, 4000).text;
          asyncTraceParams.replyPreview = paramDiff.buildRedactedTextPreview(turnResult.reply, 120);
          let routeDecision = `local:${runState.botId}`;
          if (turnResult.routedTo !== undefined && turnResult.routedTo.length > 0) {
            routeDecision = `route:${turnResult.routedTo}`;
          }
          asyncTraceParams.routeDecision = routeDecision;
          if (turnResult.routedTo !== undefined && turnResult.routedTo.length > 0) {
            asyncTraceParams.routeTarget = turnResult.routedTo;
          }
          return turnResult;
        },
      });
      if (this.isDisposed()) return;

      //G C3/C6 防复活与防代次串扣：若在 receiveMessage 期间触发了 /stop，新产生的外发 relay 消息必须立即关单，且不覆写后续新轮次状态。
      if (runState.stopEpoch !== turnEpoch) {
        if (result.status === 'running' && result.relayMessageId !== undefined) {
          const relaySvcForStop = this.ctx.get('relay');
          this.markRelayRunSettled(result.relayMessageId);
          if (relaySvcForStop !== undefined) {
            try {
              await relaySvcForStop.closePendingMessagesForSession({
                sessionId: runState.sessionId,
                closeNote: 'stopped_during_dispatch',
              });
            } catch {
              //G 忽略并发关单异常。
            }
          }
          try {
            await this.ctx.bots.clearSessionRelayPending({
              sessionId: runState.sessionId,
              nextState: 'stopped',
              relayMessageId: result.relayMessageId,
            });
          } catch {
            //G 忽略清理异常。
          }
        }
        return;
      }

      runState.lastResult = result;
      runState.lastError = undefined;
      turnTerminalState = parsers.toNormalizedState(result.status);
      runState.updatedAt = Date.now();
      if (result.status !== 'running' && result.reply.trim().length > 0) {
        let replyRole: 'assistant' | 'relay' = 'assistant';
        if (result.routedTo !== undefined && result.routedTo.length > 0) {
          replyRole = 'relay';
        }
        webChatLoggerMod.appendWebChatLog({
          dataDir: webLogDataDir,
          channel: runState.channel,
          botId: runState.botId,
          sessionId: runState.sessionId,
          role: replyRole,
          senderName: result.bot || runState.botName,
          text: result.reply,
        });
      }

      if (result.status === 'running' && result.relayMessageId !== undefined) {
        const relayMsgId = result.relayMessageId;
        //M 先同步登记 pendingRelayRuns 再核查状态，避免并发 replyMessage 错过通知。
        if (!this.settledRelayRunIds.has(relayMsgId)) {
          this.pendingRelayRuns.set(relayMsgId, runState);
        }
        const relaySvc = this.ctx.get('relay');
        const currentRelay = await relaySvc?.getMessage({ id: relayMsgId });
        if (this.isDisposed()) return;

        if (runState.stopEpoch !== turnEpoch) {
          this.trySettlePendingRelayRun(relayMsgId);
          return;
        }

        if (currentRelay === undefined || currentRelay.state === 'pending') {
          if (this.pendingRelayRuns.has(relayMsgId) && !this.settledRelayRunIds.has(relayMsgId)) {
            handedOffToRelay = true;
            runState.status = 'running';
          }
          if (!this.pendingRelayRuns.has(relayMsgId) || this.settledRelayRunIds.has(relayMsgId)) {
            //G C3 修复：await 期间已被事件处理器或 stop 认领并扣减 activeCount，跳过 finally 再次递减。
            handedOffToRelay = true;
          }
        }
        if (currentRelay !== undefined && currentRelay.state !== 'pending') {
          //G C3 + C4 修复：只要 state !== 'pending'（replied 或 closed），均经 trySettlePendingRelayRun 原子认领；
          //G 若返回 undefined 说明事件处理器已结清并递减，必须置 handedOffToRelay = true 绝不双重递减！
          const claimed = this.trySettlePendingRelayRun(relayMsgId);
          if (claimed === undefined) {
            handedOffToRelay = true;
          }
          if (claimed !== undefined && currentRelay.state === 'replied') {
            turnTerminalState = 'done';
            const relayReplyText = currentRelay.replyText ?? '';
            runState.lastResult = {
              ...result,
              ok: true,
              status: 'done',
              reply: relayReplyText,
              steps: Math.max(1, result.steps),
            };
            runState.updatedAt = Date.now();
            webChatLoggerMod.appendWebChatLog({
              dataDir: webLogDataDir,
              channel: runState.channel,
              botId: runState.botId,
              sessionId: runState.sessionId,
              role: 'relay',
              senderName: currentRelay.toWorker,
              text: relayReplyText,
            });
          }
          if (claimed !== undefined && currentRelay.state !== 'replied') {
            turnTerminalState = 'done';
            runState.updatedAt = Date.now();
          }
        }
      }
    } catch (error: unknown) {
      if (this.isDisposed()) return;

      if (runState.stopEpoch === turnEpoch) {
        runState.lastError = parsers.getErrorMessage(error);
        turnTerminalState = 'failed';
        runState.updatedAt = Date.now();
      }
    } finally {
      if (runState.stopEpoch !== turnEpoch) {
        //G C3 修复：该轮次已被 /stop 提前结算，绝不可扣减后续新轮次 T2 的 activeCount；仅当无新轮次时收尾 SSE。
        if (runState.activeCount === 0 && !this.isDisposed()) {
          await this.finalizeStreams(runState.sessionId);
        }
      }
      if (runState.stopEpoch === turnEpoch && !handedOffToRelay) {
        runState.activeCount = Math.max(0, runState.activeCount - 1);
        runState.updatedAt = Date.now();
        if (runState.activeCount > 0) {
          //M 同会话仍有排队中的后续轮次或待回信 Relay，保持 running 绝不提前翻转终态。
          runState.status = 'running';
        }
        if (runState.activeCount === 0) {
          runState.status = turnTerminalState;
          if (!this.isDisposed()) {
            await this.finalizeStreams(runState.sessionId);
          }
        }
      }
    }
  }

  /**
   * 响应 Relay 外部 AI 回信事件：若存在挂起的异步 `@@` / `exclusive_bots` 运行追踪，更新终态回复并收尾全部 SSE 订阅流。
   * @param repliedMessage 已回执的协同消息记录。
   */
  handleRelayMessageReplied(repliedMessage: RelayMessageRecord): boolean {
    const runState = this.trySettlePendingRelayRun(repliedMessage.id);
    if (runState === undefined) return false;

    const prevResult = runState.lastResult;
    const replyText = repliedMessage.replyText ?? '';
    webChatLoggerMod.appendWebChatLog({
      dataDir: webChatLoggerMod.resolveWebChatDataDir(this.ctx),
      channel: runState.channel,
      botId: runState.botId,
      sessionId: runState.sessionId,
      role: 'relay',
      senderName: repliedMessage.toWorker,
      text: replyText,
    });
    runState.lastError = undefined;
    runState.updatedAt = Date.now();
    runState.lastResult = {
      ok: true,
      messageId: prevResult?.messageId ?? '',
      sessionId: runState.sessionId,
      turnNodeId: prevResult?.turnNodeId ?? '',
      bot: repliedMessage.toWorker,
      reply: replyText,
      status: 'done',
      steps: Math.max(1, prevResult?.steps ?? 1),
      toolRecords: prevResult?.toolRecords ?? [],
      channel: runState.channel,
      routedTo: repliedMessage.toWorker,
      relayMessageId: repliedMessage.id,
    };
    runState.activeCount = Math.max(0, runState.activeCount - 1);
    if (runState.activeCount === 0) {
      runState.status = 'done';
      if (!this.isDisposed()) {
        void this.finalizeStreams(runState.sessionId);
      }
      return true;
    }

    runState.status = 'running';
    void this.reconcileClosedPendingRelayRuns(runState);
    return true;
  }

  /**
   * 响应 `relay/message-closed` 事件（C5 修复：支持跨会话 `alsoCloseIds` 与 stop 关单）：
   * 原子结清挂起计数、清理过期 `relayPending` 并在 `activeCount` 归零时收尾 SSE。
   * @param closedMessage 被关闭的协同消息记录。
   */
  handleRelayMessageClosed(closedMessage: RelayMessageRecord): void {
    const runState = this.trySettlePendingRelayRun(closedMessage.id);
    if (runState === undefined) return;

    const memSession = this.ctx.sessions.get(runState.sessionId);
    const pendingMeta = parsers.readRelayPendingFromSessions(memSession, undefined);
    if (memSession !== undefined && pendingMeta?.relayMessageId === closedMessage.id) {
      delete memSession.row.meta.relayPending;
    }

    runState.activeCount = Math.max(0, runState.activeCount - 1);
    runState.updatedAt = Date.now();
    if (runState.activeCount === 0) {
      if (runState.status !== 'stopped') {
        runState.status = 'done';
      }
      if (!this.isDisposed()) {
        void this.finalizeStreams(runState.sessionId);
      }
      return;
    }

    runState.status = 'running';
    void this.reconcileClosedPendingRelayRuns(runState);
  }

  /**
   * 核对同会话名下其余挂起的 Relay 协同消息：若已被 `alsoCloseIds` 批量关单，经原子去重结清并回收计数。
   * @param runState 所属会话的异步运行状态引用。
   */
  private async reconcileClosedPendingRelayRuns(runState: routeTypes.AsyncRunState): Promise<void> {
    const relaySvc = this.ctx.get('relay');
    if (relaySvc === undefined || this.isDisposed()) return;

    const siblingRelayIds: number[] = [];
    for (const [relayMsgId, linkedRun] of this.pendingRelayRuns.entries()) {
      if (linkedRun === runState) {
        siblingRelayIds.push(relayMsgId);
      }
    }
    if (siblingRelayIds.length === 0) return;

    let settledCount = 0;
    for (const siblingId of siblingRelayIds) {
      if (this.isDisposed() || !this.pendingRelayRuns.has(siblingId)) {
        continue;
      }
      try {
        const msgRecord = await relaySvc.getMessage({ id: siblingId });
        if (msgRecord === undefined || msgRecord.state !== 'pending') {
          if (this.trySettlePendingRelayRun(siblingId) !== undefined) {
            settledCount += 1;
          }
        }
      } catch {
        //G 忽略单条状态核查异常，留待后续回信或轮询同步。
      }
    }

    if (settledCount === 0 || this.isDisposed()) return;

    runState.activeCount = Math.max(0, runState.activeCount - settledCount);
    runState.updatedAt = Date.now();
    if (runState.activeCount === 0) {
      if (runState.status !== 'stopped') {
        runState.status = 'done';
      }
      await this.finalizeStreams(runState.sessionId);
    }
  }
}
