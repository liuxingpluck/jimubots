/**
 * 机器人统一消息入站门面与活跃窗口辅助模块（`#426` / `#429` / `#430`，归属 `agent-core` 插件）：
 * 彻底移除重型 `session_queue` SQLite 表，提供轻量进程内幂等去重、可配置 1 秒突发防抖合并器（`MessageCoalescer`）、
 * 直接非阻塞派发至 `bots.receiveMessage`、停止中止与 SSE 状态同步事件，全面服务 `web-api` 与 `feishu`。
 */
import * as crypto from 'node:crypto';
import type * as cordis from 'cordis';
import type { Session, SessionMessage } from '../../Sessions.ts';
import * as checks from '../../utils/Checks.ts';
import type * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { ReceiveMessageInput, ReceiveMessageResult } from './Bots.ts';
import type * as bt from './BotIngressTypes.ts';
import * as coalescerMod from './MessageCoalescer.ts';

export * from './BotIngressTypes.ts';

/** claimKey 最大允许长度。 */
const MAX_CLAIM_KEY_LENGTH = 191;

/** 内存幂等去重表最大容量（超出时按 FIFO 淘汰最旧记录）。 */
const MAX_CLAIM_INDEX_ENTRIES = 2000;

/** 单会话最近入站条目内存缓存上限。 */
const MAX_RECENT_ITEMS_PER_SESSION = 50;

/** 内存保留最近入站条目的会话数上限。 */
const MAX_TRACKED_SESSIONS = 500;

/** `BotIngress` 构造依赖参数对象（`#783`）。 */
export interface BotIngressDeps {
  readonly ctx: cordis.Context;                                                              /** Cordis 上下文句柄 */
  readonly receiveMessage: (input: ReceiveMessageInput) => Promise<ReceiveMessageResult>;    /** Bots 主执行入口 */
  readonly pluginRawConfig?: unknown;                                                        /** 可选插件原始配置 */
}

/** 活跃窗口上限解析入参对象（`#783`）。 */
export interface ResolveActiveWindowLimitInput {
  readonly ctx: cordis.Context;         /** Cordis 上下文句柄 */
  readonly botId: string;               /** 当前机器人 ID */
  readonly session: Session;            /** 当前内存会话实例 */
  readonly pluginRawConfig: unknown;    /** 插件级可选原始配置对象 */
  readonly defaultLimit: number;        /** 未配置时的默认窗口条数 */
}

/** 解析非负整数毫秒配置值；非法或未配置时返回 undefined。 */
function parseNonNegativeMs(rawVal: unknown): number | undefined {
  if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) return undefined;

  return Math.floor(rawVal);
}

/** 解析正整数活跃消息窗口上限配置；非法或未配置时返回 undefined。 */
function parsePositiveWindowLimit(rawVal: unknown): number | undefined {
  if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || !Number.isInteger(rawVal) || rawVal < 1) {
    return undefined;
  }
  return rawVal;
}

/** 从记录对象按候选键顺序提取首个合法正整数窗口上限。 */
function pickPositiveLimit(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = parsePositiveWindowLimit(record[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

/** 校验全局幂等键合法性（非空、≤191 字符、不含控制字符）。 */
function assertClaimKey(claimKey: string): void {
  const cleanKey = claimKey.trim();
  if (cleanKey.length === 0 || cleanKey.length > MAX_CLAIM_KEY_LENGTH || /[\0\r\n]/u.test(cleanKey)) {
    throw new Error(`bots.enqueueMessage：非法的 claimKey（长度须在 1-${String(MAX_CLAIM_KEY_LENGTH)} 且无控制字符）`);
  }
}

/** 将轻量鉴权投影还原为 `Bots.receiveMessage` 可消费的 `AuthContext`。 */
function toAuthContext(actor: bt.PersistedActor | undefined): security.AuthContext | undefined {
  if (actor === undefined) return undefined;

  return {
    verified: true,
    isLocal: actor.isLocal,
    role: actor.role,
    ...(actor.userId !== undefined && { userId: actor.userId }),
    ...(actor.username !== undefined && { username: actor.username }),
    ...(actor.allowedWorkspaces !== undefined && { allowedWorkspaces: [...actor.allowedWorkspaces] }),
    reason: 'bot_ingress',
  };
}

/** 解析入站突发合并防抖窗口毫秒数（优先插件配置 -> `config.raw.session` -> 默认 0）。 */
export function resolveCoalesceWindowMs(ctx: cordis.Context, pluginRawConfig: unknown): number {
  if (checks.isRecord(pluginRawConfig)) {
    const fromPlugin = parseNonNegativeMs(pluginRawConfig.coalesceWindowMs)
      ?? parseNonNegativeMs(pluginRawConfig.coalesce_window_ms);
    if (fromPlugin !== undefined) return fromPlugin;
  }

  const rawRoot = ctx.resources.config.raw;
  if (checks.isRecord(rawRoot) && checks.isRecord(rawRoot.session)) {
    const fromSession = parseNonNegativeMs(rawRoot.session.coalesceWindowMs)
      ?? parseNonNegativeMs(rawRoot.session.coalesce_window_ms);
    if (fromSession !== undefined) return fromSession;
  }
  return 0;
}

/** 解析当前会话生效的活跃消息滑动窗口上限（会话元数据 -> Bot 配置 -> 插件配置 -> 默认值）。 */
export function resolveActiveWindowLimit(input: ResolveActiveWindowLimitInput): number {
  const fromSession = parsePositiveWindowLimit(input.session.getMeta<unknown>('activeWindowMessages'))
    ?? parsePositiveWindowLimit(input.session.getMeta<unknown>('maxContextMessages'));
  if (fromSession !== undefined) return fromSession;

  const botKeys = [
    'recent_messages_limit',
    'recentMessagesLimit',
    'active_window_messages',
    'activeWindowMessages',
    'max_context_messages',
    'maxContextMessages',
  ] as const;
  const rawBots = input.ctx.resources.config.raw.bots;
  if (Array.isArray(rawBots)) {
    for (const rawBot of rawBots) {
      if (!checks.isRecord(rawBot)) {
        continue;
      }
      const idText = typeof rawBot.id === 'string' && rawBot.id.trim();
      const nameText = typeof rawBot.name === 'string' && rawBot.name.trim();
      if (idText !== input.botId && nameText !== input.botId) {
        continue;
      }
      const fromBot = pickPositiveLimit(rawBot, botKeys);
      if (fromBot !== undefined) return fromBot;
    }
  }

  if (checks.isRecord(input.pluginRawConfig)) {
    const pluginKeys = [
      'recentMessagesLimit',
      'recent_messages_limit',
      'activeWindowMessages',
      'active_window_messages',
      'maxRecentMessages',
      'max_recent_messages',
    ] as const;
    const fromPlugin = pickPositiveLimit(input.pluginRawConfig, pluginKeys);
    if (fromPlugin !== undefined) return fromPlugin;
  }
  return input.defaultLimit;
}

/** 对发往大模型的 `req.messages` 执行最近 N 条活跃窗口截断，并剥离切片头部孤儿 `toolResult`。 */
export function applyActiveMessageWindow(messages: SessionMessage[], limit: number): void {
  if (messages.length <= limit) return;

  let sliced = messages.slice(messages.length - limit);
  while (sliced.length > 1 && sliced[0]?.role === 'toolResult') {
    sliced = sliced.slice(1);
  }
  messages.splice(0, messages.length, ...sliced);
}

/** 构造停止/取消终态结果摘要。 */
function buildStoppedOutcome(messageId: string, reason: string): bt.QueueOutcome {
  return { ok: false, status: 'stopped', reply: '', messageId, reason };
}

/** 构造初始入站任务项快照。 */
function buildIngressItem(input: bt.EnqueueInput, itemId: number, now: number): bt.QueueItem {
  return {
    id: itemId,
    sessionId: input.sessionId,
    claimKey: input.claimKey,
    kind: input.kind,
    status: 'pending',
    attempts: 0,
    messageId: `msg_${crypto.randomBytes(6).toString('hex')}`,
    input: input.input,
    origin: input.origin,
    returnTo: input.returnTo ?? '',
    observedAt: input.observedAt ?? now,
    createdAt: now,
  };
}

/**
 * 机器人轻量统一入站门面（无 SQLite `session_queue` 表）：
 * 提供内存幂等去重、1 秒防抖连发合并、非阻塞直跑 `bots.receiveMessage`、取消中止与状态事件广播。
 */
export class BotIngress {
  private readonly deps: BotIngressDeps;                                   /** 上下文与主执行回调依赖 */
  private readonly coalescer: coalescerMod.MessageCoalescer;               /** 突发消息防抖合并器 */
  private readonly claimIndex = new Map<string, bt.QueueItem>();           /** claimKey -> 幂等去重快照 */
  private readonly itemsBySession = new Map<string, bt.QueueItem[]>();     /** sessionId -> 最近入站条目 */
  private readonly activeCounts = new Map<string, number>();               /** sessionId -> 在途轮次计数 */
  private readonly stopEpochs = new Map<string, number>();                 /** sessionId -> 停止代次 */
  private nextItemSeq = 1;                                                 /** 进程内单调条目序号 */
  private disposed = false;                                                /** 门面已销毁标志 */

  /** 构造机器人统一消息入站门面。 */
  constructor(deps: BotIngressDeps) {
    this.deps = deps;
    const initialWindowMs = resolveCoalesceWindowMs(deps.ctx, deps.pluginRawConfig);
    this.coalescer = new coalescerMod.MessageCoalescer({ windowMs: initialWindowMs });
  }

  /** 读取当前生效的突发消息防抖合并窗口毫秒数（0 表示关闭）。 */
  getCoalesceWindowMs(): number {
    return this.coalescer.getWindowMs();
  }

  /** 动态设置突发消息防抖合并窗口毫秒数（<=0 关闭）。 */
  setCoalesceWindowMs(windowMs: number): void {
    this.coalescer.setWindowMs(windowMs);
  }

  /** 配置热重载时重新同步防抖合并窗口配置。 */
  syncFromConfig(): void {
    this.coalescer.setWindowMs(resolveCoalesceWindowMs(this.deps.ctx, this.deps.pluginRawConfig));
  }

  /** 销毁入站门面，释放全部防抖定时器并清空内存状态。 */
  dispose(): void {
    this.disposed = true;
    this.coalescer.dispose();
    this.activeCounts.clear();
  }

  /** 统一消息入站入口：校验幂等键后，在窗口内防抖合并或在窗口外直接非阻塞派发至 `bots.receiveMessage`。 */
  async enqueueMessage(input: bt.EnqueueInput): Promise<bt.EnqueueResult> {
    assertClaimKey(input.claimKey);
    const cleanClaimKey = input.claimKey.trim();
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) {
      throw new Error('bots.enqueueMessage：sessionId 不能为空');
    }

    const existing = this.claimIndex.get(cleanClaimKey);
    if (existing !== undefined) {
      const dupOutcome = existing.outcome ?? buildStoppedOutcome(existing.messageId, existing.status);
      return {
        item: existing,
        duplicate: true,
        position: 0,
        settled: Promise.resolve({
          item: existing,
          outcome: dupOutcome,
          delivered: input.awaitResult === true,
          recovered: false,
        }),
      };
    }

    const normalized: bt.EnqueueInput = { ...input, sessionId: cleanSessionId, claimKey: cleanClaimKey };
    const item = buildIngressItem(normalized, this.nextSeq(), Date.now());
    const launchEpoch = this.stopEpochs.get(cleanSessionId) ?? 0;
    this.recordClaim(item);
    this.emitChanged(item);

    const shouldCoalesce = this.coalescer.getWindowMs() > 0 && normalized.kind === 'user';
    if (!shouldCoalesce) {
      this.recordSessionItem(item);
      const settled = Promise.resolve().then(() => this.runTurn(normalized, item, launchEpoch));
      return { item, duplicate: false, position: 0, settled };
    }

    const botKey = normalized.input.bot?.trim() || 'default';
    const settled = this.coalescer
      .submit<bt.QueueSettled>({
        entry: {
          botId: botKey,
          sessionId: cleanSessionId,
          text: normalized.input.text,
          attachments: normalized.input.attachments,
        },
        dispatch: async (batch): Promise<bt.QueueSettled> => {
          this.recordSessionItem(item);
          const merged: bt.EnqueueInput = {
            ...normalized,
            input: { ...normalized.input, text: batch.text, attachments: batch.attachments },
          };
          return this.runTurn(merged, item, launchEpoch);
        },
      })
      .then((outcome): bt.QueueSettled => {
        if (outcome.cancelled) {
          const stopOutcome = buildStoppedOutcome(item.messageId, outcome.reason);
          const cancelledItem: bt.QueueItem = {
            ...item,
            status: 'cancelled',
            input: { text: '' },
            outcome: stopOutcome,
          };
          this.updateStoredItem(cancelledItem);
          this.emitChanged(cancelledItem);
          const payload: bt.QueueSettled = {
            item: cancelledItem,
            outcome: stopOutcome,
            delivered: true,
            recovered: false,
          };
          this.emitSettled(payload);
          return payload;
        }
        if (outcome.result.item.id !== item.id) {
          const mergedItem: bt.QueueItem = {
            ...item,
            status: outcome.result.item.status,
            input: { text: '' },
            outcome: { ...outcome.result.outcome, mergedInto: outcome.result.item.id },
          };
          this.updateStoredItem(mergedItem);
        }
        return outcome.result;
      });

    return { item, duplicate: false, position: 0, settled };
  }

  /** 取消指定会话的防抖缓冲消息并递增停止代次、中止在途会话运行。 */
  async cancelSessionPending(input: bt.CancelPendingInput): Promise<bt.CancelPendingResult> {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) {
      return { stopMarkerId: 0, cancelledIds: [], abortedInFlight: false };
    }

    const nextEpoch = (this.stopEpochs.get(cleanSessionId) ?? 0) + 1;
    this.stopEpochs.set(cleanSessionId, nextEpoch);
    const cancelledBuffered = this.coalescer.cancel(cleanSessionId, input.reason);
    let abortedInFlight = cancelledBuffered > 0 || (this.activeCounts.get(cleanSessionId) ?? 0) > 0;
    const liveMem = this.deps.ctx.get('sessions')?.get(cleanSessionId);
    if (liveMem !== undefined && liveMem.row.state === 'running') {
      liveMem.stop(input.reason);
      abortedInFlight = true;
    }
    return { stopMarkerId: nextEpoch, cancelledIds: [], abortedInFlight };
  }

  /** 列出指定会话的最近入站条目（按 id 升序返回）。 */
  async listSessionQueue(input: bt.ListQueueItemsInput): Promise<bt.QueueItem[]> {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return [];

    let limit = MAX_RECENT_ITEMS_PER_SESSION;
    if (input.limit !== undefined && Number.isInteger(input.limit) && input.limit > 0) {
      limit = Math.min(input.limit, 200);
    }
    const list = this.itemsBySession.get(cleanSessionId) ?? [];
    if (list.length <= limit) return [...list];

    return list.slice(list.length - limit);
  }

  /** 查询指定会话是否存在待合并缓冲或在途执行轮次。 */
  async hasSessionActiveQueue(sessionId: string): Promise<boolean> {
    const cleanSessionId = sessionId.trim();
    if (cleanSessionId.length === 0) return false;

    return this.coalescer.hasPending(cleanSessionId) || (this.activeCounts.get(cleanSessionId) ?? 0) > 0;
  }

  /** 按全局幂等键查询最近已受理的入站条目。 */
  async findQueuedByClaim(claimKey: string): Promise<bt.QueueItem | undefined> {
    const cleanKey = claimKey.trim();
    if (cleanKey.length === 0) return undefined;

    return this.claimIndex.get(cleanKey);
  }

  /** 分配进程内单调递增条目序号。 */
  private nextSeq(): number {
    const id = this.nextItemSeq;
    this.nextItemSeq += 1;
    return id;
  }

  /** 写入有界幂等去重索引。 */
  private recordClaim(item: bt.QueueItem): void {
    this.claimIndex.set(item.claimKey, item);
    if (this.claimIndex.size > MAX_CLAIM_INDEX_ENTRIES) {
      const oldestKey = this.claimIndex.keys().next().value;
      if (oldestKey !== undefined) {
        this.claimIndex.delete(oldestKey);
      }
    }
  }

  /** 写入会话最近入站条目环形缓存。 */
  private recordSessionItem(item: bt.QueueItem): void {
    let list = this.itemsBySession.get(item.sessionId);
    if (list === undefined) {
      list = [];
      this.itemsBySession.set(item.sessionId, list);
      if (this.itemsBySession.size > MAX_TRACKED_SESSIONS) {
        const oldestSid = this.itemsBySession.keys().next().value;
        if (oldestSid !== undefined) {
          this.itemsBySession.delete(oldestSid);
        }
      }
    }
    list.push(item);
    if (list.length > MAX_RECENT_ITEMS_PER_SESSION) {
      list.shift();
    }
  }

  /** 原地刷新索引与会话缓存中的条目终态快照。 */
  private updateStoredItem(updated: bt.QueueItem): void {
    if (this.claimIndex.has(updated.claimKey)) {
      this.claimIndex.set(updated.claimKey, updated);
    }
    const list = this.itemsBySession.get(updated.sessionId);
    if (list === undefined) return;

    const idx = list.findIndex((entry) => entry.id === updated.id);
    if (idx >= 0) {
      list[idx] = updated;
    }
  }

  /** 执行单轮 `bots.receiveMessage` 并广播变更与终态事件。 */
  private async runTurn(
    input: bt.EnqueueInput,
    item: bt.QueueItem,
    launchEpoch: number,
  ): Promise<bt.QueueSettled> {
    const sid = input.sessionId;
    if (this.disposed || (this.stopEpochs.get(sid) ?? 0) !== launchEpoch) {
      const stopOutcome = buildStoppedOutcome(item.messageId, 'stopped_before_run');
      const cancelledItem: bt.QueueItem = { ...item, status: 'cancelled', input: { text: '' }, outcome: stopOutcome };
      this.updateStoredItem(cancelledItem);
      this.emitChanged(cancelledItem);
      const settled: bt.QueueSettled = {
        item: cancelledItem,
        outcome: stopOutcome,
        delivered: input.awaitResult === true,
        recovered: false,
      };
      this.emitSettled(settled);
      return settled;
    }

    this.activeCounts.set(sid, (this.activeCounts.get(sid) ?? 0) + 1);
    const processingItem: bt.QueueItem = { ...item, status: 'processing', attempts: 1 };
    this.updateStoredItem(processingItem);
    this.emitChanged(processingItem);
    try {
      let effectiveChannel = input.input.channel;
      if (effectiveChannel === undefined && (input.origin.channel === 'http' || input.origin.channel === 'feishu')) {
        effectiveChannel = input.origin.channel;
      }
      const receiveResult = await this.deps.receiveMessage({
        text: input.input.text,
        bot: input.input.bot,
        from: input.input.from,
        channel: effectiveChannel,
        workspace: input.input.workspace,
        sessionId: sid,
        kind: input.input.kind,
        taskId: input.input.taskId,
        thinkingEffort: input.input.thinkingEffort,
        model: input.input.model,
        attachments: input.input.attachments,
        debug: input.input.debug,
        traceEnabled: input.input.traceEnabled,
        owner: input.input.owner,
        actor: toAuthContext(input.input.actor),
        turnPolicy: input.input.turnPolicy,
        messageId: item.messageId,
        clientMsgId: input.origin.clientMsgId,
        shouldAbort: () => this.disposed || (this.stopEpochs.get(sid) ?? 0) !== launchEpoch,
      });
      const outcome: bt.QueueOutcome = {
        ok: receiveResult.ok,
        status: receiveResult.status,
        reply: receiveResult.reply,
        messageId: receiveResult.messageId,
        ...(receiveResult.turnNodeId.length > 0 && { turnNodeId: receiveResult.turnNodeId }),
        ...(receiveResult.relayMessageId !== undefined && { relayMessageId: receiveResult.relayMessageId }),
        ...(receiveResult.routedTo !== undefined && { routedTo: receiveResult.routedTo }),
      };
      const doneItem: bt.QueueItem = { ...processingItem, status: 'done', input: { text: '' }, outcome };
      this.updateStoredItem(doneItem);
      this.emitChanged(doneItem);
      const settled: bt.QueueSettled = {
        item: doneItem,
        outcome,
        delivered: input.awaitResult === true,
        recovered: false,
        receiveResult,
      };
      this.emitSettled(settled);
      return settled;
    } catch (error: unknown) {
      const outcome: bt.QueueOutcome = {
        ok: false,
        status: 'failed',
        reply: '',
        messageId: item.messageId,
        deadReason: 'error',
        reason: sessionHelpers.getErrorSummary(error),
      };
      const deadItem: bt.QueueItem = { ...processingItem, status: 'dead', input: { text: '' }, outcome };
      this.updateStoredItem(deadItem);
      this.emitChanged(deadItem);
      const settled: bt.QueueSettled = {
        item: deadItem,
        outcome,
        delivered: input.awaitResult === true,
        recovered: false,
        error,
      };
      this.emitSettled(settled);
      return settled;
    } finally {
      const nextCount = (this.activeCounts.get(sid) ?? 1) - 1;
      if (nextCount <= 0) {
        this.activeCounts.delete(sid);
      }
      if (nextCount > 0) {
        this.activeCounts.set(sid, nextCount);
      }
    }
  }

  /** 安全广播 `session-queue/changed` 状态事件。 */
  private emitChanged(item: bt.QueueItem): void {
    if (this.disposed || typeof this.deps.ctx.emit !== 'function') return;

    this.deps.ctx.emit('session-queue/changed', {
      sessionId: item.sessionId,
      itemId: item.id,
      ...(item.origin.clientMsgId !== undefined && { clientMsgId: item.origin.clientMsgId }),
      messageId: item.messageId,
      kind: item.kind,
      status: item.status,
      pending: this.coalescer.getPendingCount(item.sessionId),
      updatedAt: Date.now(),
    });
  }

  /** 安全广播 `session-queue/settled` 终态事件。 */
  private emitSettled(settled: bt.QueueSettled): void {
    if (this.disposed || typeof this.deps.ctx.emit !== 'function') return;

    this.deps.ctx.emit('session-queue/settled', settled);
  }
}
