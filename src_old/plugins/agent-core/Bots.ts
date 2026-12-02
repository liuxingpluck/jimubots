/**
 * 动态机器人名单与消息分派核心门面模块（Cordis Service: bots，归属 agent-core 插件）：
 * 零硬编码人名，动态加载 config.yaml 机器人表，经方言无关异步 DbService 持久化、串行排队同 sessionId 续聊，
 * 支持统一 `front / background` 会话、任意轮次节点分叉（Session Fork）、后台派生（spawnBackgroundSession）与前台思考档封顶护栏，
 * 并严格遵循 `#762` 铁律在启动时校验 `schema_version`（空库建最新版，老库不匹配立即 Fail-Fast 退出）。
 */
import * as cordis from 'cordis';
import type { ChatRequest, SessionMeta, SessionState } from '../../Sessions.ts';
import type { BotConfig } from '../../utils/Checks.ts';
import * as paramDiff from '../../utils/ParamDiff.ts';
import * as spanContext from '../../utils/SpanContext.ts';
import * as schema from './BotsSchema.ts';
import type { BotSessionRow } from './BotsSchema.ts';
import type * as qt from './BotIngressTypes.ts';
import * as genesMod from './Genes.ts';
import type * as harnessPromptMod from './HarnessPrompt.ts';
import type { TurnPolicy } from './TurnPolicy.ts';
import * as accessMod from './bots/Access.ts';
import * as dispatchMod from './bots/Dispatch.ts';
import * as forkMod from './bots/Fork.ts';
import * as gatesMod from './bots/Gates.ts';
import * as guestPeerMod from './bots/GuestPeer.ts';
import * as historyToolMod from './bots/HistoryTool.ts';
import * as mirrorMod from './bots/Mirror.ts';
import * as mirrorReplyMod from './bots/MirrorReply.ts';
import * as receiveInputMod from './bots/ReceiveInput.ts';
import * as runtimeMod from './bots/Runtime.ts';
import * as storeMod from './bots/Store.ts';
import type {
  BindSessionWorkspaceInput,
  BotProfile,
  ForkSessionInput,
  ForkSessionResult,
  ListSessionsInput,
  MirrorInboundMessageInput,
  MirrorInboundMessageResult,
  MirrorReplyMessageInput,
  MountBotsInput,
  ReadSessionHistoryInput,
  ReadSessionHistoryResult,
  ReceiveMessageInput,
  ReceiveMessageResult,
  ReceivePeerMessageInput,
  ReceivePeerMessageResult,
  RelayPendingMeta,
  SetSessionTraceEnabledInput,
  SetSessionTraceEnabledResult,
  SpawnBackgroundSessionInput,
  SpawnBackgroundSessionResult,
  StoredMessageRecord,
  StoredSessionRecord,
} from './bots/Types.ts';

export * from './bots/Types.ts';
export {
  buildGuestPeerSessionId,
  isFeishuSessionId,
  normalizeChatAttachments,
  normalizeModelOverride,
  resolveChannelFromSender,
  resolveSessionChannel,
  sanitizeGuestPeerText,
  type BuildGuestPeerSessionIdInput,
} from './bots/ChannelInput.ts';
export {
  isTraceDebugAuthorized,
  parseInlineTraceDebugTag,
  type TraceDebugAuthCheckInput,
} from './bots/TraceDebug.ts';

declare module 'cordis' {
  interface Context {
    bots: BotsService;  /** 动态机器人名单、会话分叉与持久化分派服务 */
  }
}

/**
 * 机器人编排与持久化服务：管理动态机器人名单、前/后台会话、节点分叉、异步方言无关持久化与串行续聊。
 */
export class BotsService extends cordis.Service {
  private readonly rt: runtimeMod.BotsRuntime;  /** 共享运行时状态容器与入站门面 */

  /**
   * 初始化机器人编排服务：同步配置名单、挂载基因与技能服务、注册工具与模型前后关口守卫钩子。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选 bots 插件原始配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'bots');
    this.rt = new runtimeMod.BotsRuntime({
      ctx,
      rawConfig,
      receiveMessage: (input) => this.receiveMessage(input),
    });
    genesMod.mountGenes({ ctx });
    this.rt.syncBotsFromConfig();
    historyToolMod.registerHistoryTool(this.rt);
    ctx.effect(() => () => {
      this.rt.ingress.dispose();
    });
    ctx.on('config/reloaded', () => {
      gatesMod.handleConfigReloaded(this.rt);
    });
    //M 关口一（前置优先）：先于 model-pi/context-fit 注入磁盘基因与稳定前缀、执行默认 100 条活跃窗口与思考档封顶。
    ctx.on(
      'session/before-model',
      async (req: ChatRequest) => {
        await gatesMod.handleBeforeModel(this.rt, req);
      },
      { prepend: true },
    );
    //M 关口二：模型返回后拦截 guest 访客会话中的任何工具调用，并核验 front 会话思考强度上限。
    ctx.on('session/after-model', (req: ChatRequest) => {
      gatesMod.handleAfterModel(this.rt, req);
    });
    //G 关口三：对 PeerApi 访客会话及飞书非主人 guest 轮次强制拒绝越权工具调用（纵深防御，阻断模型幻觉直调）。
    ctx.on(
      'session/before-tool',
      (gate) => {
        gatesMod.handleBeforeTool(this.rt, gate);
      },
      { prepend: true },
    );
  }

  /**
   * 校验 bots 插件数据库表结构版本（严守 `#762` 铁律）：
   * 1. 全新空库：直接建立最新版（v3）表结构并写入 `schema_version`；
   * 2. 版本一致：正常放行启动；
   * 3. 版本不匹配或已有旧业务表但缺少 `schema_version`：立即 Fail-Fast 报错退出，绝不执行在线 ALTER TABLE。
   */
  async init(): Promise<void> {
    genesMod.mountGenes({ ctx: this.ctx });
    historyToolMod.registerHistoryTool(this.rt);
    await this.ctx.db.ensureSchemaVersion(
      schema.BOTS_SCHEMA_COMPONENT,
      schema.BOTS_SCHEMA_VERSION,
      async () => {
        await this.ctx.db.executeDdl(schema.BOTS_LATEST_DDL);
      },
      async () => {
        const hasSessionsTable = await this.ctx.db.tableExists(schema.botSessionsTable.tableName);
        if (hasSessionsTable) return true;

        return this.ctx.db.tableExists(schema.botMessagesTable.tableName);
      },
    );

    //M R6 零停机补建二级索引：在不改动 schema_version=3 的前提下，确保存量 v3 SQLite 库与全新库均具备 messages 高频查询索引。
    if (this.ctx.db.dialect === 'sqlite') {
      await this.ctx.db.executeDdl(
        [
          'CREATE INDEX IF NOT EXISTS `idx_messages_session_id_updated_at` ON `messages` (`session_id`, `updated_at`);',
          '--> statement-breakpoint',
          'CREATE INDEX IF NOT EXISTS `idx_messages_updated_at` ON `messages` (`updated_at`);',
          '--> statement-breakpoint',
          'CREATE INDEX IF NOT EXISTS `idx_messages_turn_node_id` ON `messages` (`turn_node_id`);',
        ].join('\n'),
      );
    }
  }

  /**
   * 从 Resources 配置动态刷新机器人名单，并提前校验所有显式提示词路径防穿越。
   */
  syncBotsFromConfig(): void {
    this.rt.syncBotsFromConfig();
  }

  /**
   * 解析指定机器人的配置系统提示词（支持 `system_prompt_file`、`.md` 路径与内联文本，严格遵守 SEC-03）。
   * @param nameOrId 可选机器人 id 或名称（缺省取默认首位机器人）。
   * @returns 结构化提示词解析结果。
   */
  resolveBotSystemPrompt(nameOrId?: string): harnessPromptMod.ResolvedBotSystemPrompt {
    return this.rt.resolveBotSystemPrompt(nameOrId);
  }

  /**
   * 列出当前生效的动态机器人摘要清单（零硬编码）。
   * @returns 机器人摘要数组。
   */
  listBots(): BotProfile[] {
    return this.rt.listBots();
  }

  /**
   * 按 id 或名称查找目标机器人；省略参数时返回名单中的默认首位机器人。
   * @param nameOrId 可选机器人 id 或名称。
   * @returns 匹配的机器人配置或 undefined。
   */
  getBot(nameOrId?: string): BotConfig | undefined {
    return this.rt.getBot(nameOrId);
  }

  /**
   * 查询指定会话当前生效的单轮隔离策略（供后台子会话派发继承最小权限边界）。
   * @param sessionId 目标会话 ID。
   * @returns 当前生效的 `TurnPolicy` 或 undefined。
   */
  getActiveTurnPolicy(sessionId: string): TurnPolicy | undefined {
    return this.rt.getActiveTurnPolicy(sessionId);
  }

  /**
   * 接收一条用户消息：校验文本/类型/机器人/工作区 -> 按 sessionId 串行排队 -> 落盘并执行四关口循环。
   * @param input 入站消息载荷（单对象入参 `#783`）。
   * @returns 最终回复、本轮节点 turnNodeId 与持久化标识。
   */
  async receiveMessage(input: ReceiveMessageInput): Promise<ReceiveMessageResult> {
    const normalized = await receiveInputMod.normalizeReceiveInput(this.rt, input);
    const { dispatchCtx, traceParams, isDebug } = normalized;
    return spanContext.traceFn({
      anchorKey: 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
      sessionId: dispatchCtx.targetSessionId,
      params: traceParams,
      run: async (): Promise<ReceiveMessageResult> => {
        const result = await dispatchMod.dispatchReceiveMessage(this.rt, dispatchCtx);
        traceParams.status = result.status;
        traceParams.replyLength = result.reply.length;
        traceParams.replyText = paramDiff.redactParamString(result.reply, 4000).text;
        traceParams.replyPreview = paramDiff.buildRedactedTextPreview(result.reply, 120);
        traceParams.steps = result.steps;
        traceParams.toolCount = result.toolRecords.length;
        traceParams.usedToolNames = result.toolRecords.map((item) => item.name);
        let routeDecision = `local:${dispatchCtx.bot.id}`;
        if (result.routedTo !== undefined && result.routedTo.length > 0) {
          routeDecision = `route:${result.routedTo}`;
        }
        traceParams.routeDecision = routeDecision;
        if (result.routedTo !== undefined && result.routedTo.length > 0) {
          traceParams.routedTo = result.routedTo;
          traceParams.routeTarget = result.routedTo;
        }
        if (isDebug) {
          traceParams.answerPreview = paramDiff.buildRedactedTextPreview(result.reply, 160);
          if (result.routedTo !== undefined && result.routedTo.length > 0) {
            traceParams.matchedRouteRule = `bot:${result.routedTo}`;
          }
        }
        return result;
      },
    });
  }

  /**
   * 独立访客客服消息入口（PeerApi，`#783` 单对象入参）。
   * @param input 客服消息入参（botId, channel, accountId, peerId, text, model?）。
   * @returns 仅含纯文本客服回复与隔离 `sessionId` 的响应对象。
   */
  async receivePeerMessage(input: ReceivePeerMessageInput): Promise<ReceivePeerMessageResult> {
    return guestPeerMod.receivePeerMessage(this.rt, input);
  }

  /**
   * 从源会话的指定节点（或最新节点）无损分叉全新会话（支持跨 Bot 挑历史中间节点，原会话零改动零污染）。
   * @param input 分叉参数对象（单对象入参 `#783`）。
   * @returns 新创建的分叉会话完整摘要。
   */
  async forkSession(input: ForkSessionInput): Promise<ForkSessionResult> {
    return forkMod.forkSession(this.rt, input);
  }

  /**
   * 便捷封装前台会话一键派生后台子会话（带原会话最近快照 + 前台建议 brief + kind='background' + 溯源血缘）。
   * @param input 派生后台子会话参数（单对象入参 `#783`）。
   * @returns 新创建的后台子会话信息。
   */
  async spawnBackgroundSession(input: SpawnBackgroundSessionInput): Promise<SpawnBackgroundSessionResult> {
    return forkMod.spawnBackgroundSession(this.rt, input);
  }

  /**
   * 按关键词或向前游标翻查指定会话（或分叉源会话）的更早历史消息，突破默认最近 100 条截断限制。
   * @param input 翻查历史消息参数（单对象入参 `#783`）。
   * @returns 命中的历史消息列表、原始下标与下一页游标。
   */
  async readSessionHistory(input: ReadSessionHistoryInput): Promise<ReadSessionHistoryResult> {
    return historyToolMod.readSessionHistory(this.rt, input);
  }

  /**
   * 按消息 ID 从数据库异步查询持久化消息、最终回复与工具调用记录。
   * @param id 消息 ID。
   * @returns 消息记录或 undefined。
   */
  async getMessage(id: string): Promise<StoredMessageRecord | undefined> {
    return storeMod.getMessage(this.rt, id);
  }

  /**
   * 按会话 ID 查询全部持久化消息明细（按创建时间升序）。
   * @param sessionId 会话唯一 ID。
   * @returns 消息记录数组。
   */
  async listSessionMessages(sessionId: string): Promise<StoredMessageRecord[]> {
    return storeMod.listSessionMessages(this.rt, sessionId);
  }

  /**
   * 按会话 ID 查询全部持久化消息明细（`listSessionMessages` 语义别名，返回含 `channel` / `from` 的消息数组）。
   * @param sessionId 会话唯一 ID。
   * @returns 消息记录数组。
   */
  async getSessionMessages(sessionId: string): Promise<StoredMessageRecord[]> {
    return storeMod.listSessionMessages(this.rt, sessionId);
  }

  /**
   * 持久化一条由协同蜂群等上游服务派生的初始子会话记录到 sessions 表（封装写表边界，避免跨插件值导入 BotsSchema）。
   * @param row 完整子会话物理行记录。
   */
  async persistSeededChildSession(row: BotSessionRow): Promise<void> {
    return storeMod.persistSeededChildSession(this.rt, row);
  }

  /**
   * 将因服务重启中断而滞留在 `pending` 的消息标记为 `failed`，并在对应会话仍滞留 `running` 时一并收敛终态。
   * @param input 目标消息 ID 与中断原因单对象入参（`#783`）。
   */
  async markInterruptedMessage(input: {
    readonly messageId: string;    /** 中断消息主键 ID */
    readonly reason: string;       /** 中文中断原因说明 */
  }): Promise<void> {
    return storeMod.markInterruptedMessage(this.rt, input);
  }

  /**
   * 按会话 ID 从数据库异步查询持久化会话状态、完整消息轨迹与分叉溯源字段。
   * @param id 会话 ID。
   * @returns 会话记录或 undefined。
   */
  async getSession(id: string): Promise<StoredSessionRecord | undefined> {
    return storeMod.getSession(this.rt, id);
  }

  /**
   * 仅读取指定会话的 `meta_json` 扩展元数据（避免加载数十 MB 的 `transcript_json`，供恢复与补偿路径毫秒级扫描）。
   * @param id 会话 ID。
   * @returns 反序列化后的 `SessionMeta` 或 undefined（会话不存在时）。
   */
  async getSessionMeta(id: string): Promise<SessionMeta | undefined> {
    return storeMod.getSessionMeta(this.rt, id);
  }

  /**
   * 列出数据库中已持久化的会话记录（省略参数时按创建时间升序全量返回；传入筛选对象时按更新时间降序返回）。
   * @param input 可选筛选与条数限制参数对象（`#783`）。
   * @returns 会话记录列表。
   */
  async listSessions(input?: ListSessionsInput): Promise<StoredSessionRecord[]> {
    return storeMod.listSessions(this.rt, input);
  }

  /**
   * 查询指定会话关联的授权工作区白名单边界（优先内存 LRU 缓存，次选内存与持久化 `meta.ownerAllowedWorkspaces`）。
   * @param sessionId 目标会话唯一 ID。
   * @param stored 可选已查得的持久化会话记录（避免重复读库）。
   * @returns 非空工作区白名单数组或 undefined（无限制）。
   */
  getSessionAllowedWorkspaces(
    sessionId: string,
    stored?: StoredSessionRecord,
  ): readonly string[] | undefined {
    return storeMod.getSessionAllowedWorkspaces(this.rt, sessionId, stored);
  }

  /**
   * 绑定并持久化会话的活跃工作区名称（供 `create_workspace` / `use_workspace` 在工具执行期直接调用）。
   * @param input 会话 ID 与已登记工作区名称（单对象入参 `#783`）。
   */
  async bindSessionWorkspace(input: BindSessionWorkspaceInput): Promise<void> {
    return accessMod.bindSessionWorkspace(this.rt, input);
  }

  /**
   * 将飞书 Relay 或 Web `@@` 发往外部协同 AI 的用户消息轻量镜像写入 `bot_sessions` / `bot_messages`（零 DB 迁移）。
   * @param input 镜像入站消息单对象入参（遵循 `#783` 规范）。
   * @returns 所属会话 ID 与写入的 `bot_messages` 主键 ID。
   */
  async mirrorInboundMessage(input: MirrorInboundMessageInput): Promise<MirrorInboundMessageResult> {
    return mirrorMod.mirrorInboundMessage(this.rt, input);
  }

  /**
   * 清理指定会话（内存与持久化 `sessions` 表）中的过期 `relayPending` 元数据，并将卡在 `running` 的状态安全收敛为终态。
   * @param input 会话 ID、目标收敛状态及可选匹配的 relayMessageId（`#783` 单对象入参）。
   */
  async clearSessionRelayPending(input: {
    readonly sessionId: string;           /** 目标会话唯一 ID */
    readonly nextState?: SessionState;    /** 收敛后的目标会话状态（默认 done） */
    readonly relayMessageId?: number;     /** 可选仅当 relayPending.relayMessageId 匹配时清理 */
  }): Promise<void> {
    return mirrorMod.clearSessionRelayPending(this.rt, input);
  }

  /**
   * 轻量更新指定会话的 `relayPending` 挂起状态文案，仅刷新 `meta_json` 并触发 `session/change`。
   * @param input 会话 ID 与新挂起元信息（`#783` 单对象入参）。
   */
  async updateSessionRelayPending(input: {
    readonly sessionId: string;                 /** 目标会话唯一 ID */
    readonly relayPending: RelayPendingMeta;    /** 更新后的挂起元信息 */
  }): Promise<void> {
    return mirrorMod.updateSessionRelayPending(this.rt, input);
  }

  /**
   * 将外部协同 AI 的回信结果同步回写到 `bot_sessions` / `bot_messages` 并触发 `session/change`（零 DB 迁移）。
   * @param input 回写目标会话、消息 ID、回执正文与终态的单对象入参（遵循 `#783` 规范）。
   * @returns 成功匹配并回写返回 true，目标会话不存在返回 false。
   */
  async mirrorReplyMessage(input: MirrorReplyMessageInput): Promise<boolean> {
    return mirrorReplyMod.mirrorReplyMessage(this.rt, input);
  }

  /**
   * 登记异步首轮尚未建库前收到的单会话调试录制状态，待会话实例化时立即合并注入。
   * @param input 目标会话 ID 与启用开关对象（`#783`）。
   */
  setPendingTraceEnabled(input: SetSessionTraceEnabledInput): void {
    accessMod.setPendingTraceEnabled(this.rt, input);
  }

  /**
   * 即时切换并持久化单会话 `session.meta.traceEnabled`（支持前台与后台会话，零 DB 迁移 `#762`）。
   * @param input 会话 ID 与目标开关布尔值（`#783`）。
   * @returns 会话是否存在与最新生效开关状态。
   */
  async setSessionTraceEnabled(input: SetSessionTraceEnabledInput): Promise<SetSessionTraceEnabledResult> {
    return accessMod.setSessionTraceEnabled(this.rt, input);
  }

  /**
   * 统一消息入站入口：经内部队列或防抖合并门面派发，无队列时自动降级直跑。
   * @param input 入队参数对象（`#783`）。
   * @returns 入队回执与终态 Promise。
   */
  async enqueueMessage(input: qt.EnqueueInput): Promise<qt.EnqueueResult> {
    return this.rt.ingress.enqueueMessage(input);
  }

  /**
   * 取消指定会话的防抖缓冲消息及全部待处理持久化队列项。
   * @param input 目标会话 ID 与停止原因。
   * @returns 停止标记 ID 与已作废项列表。
   */
  async cancelSessionPending(input: qt.CancelPendingInput): Promise<qt.CancelPendingResult> {
    return this.rt.ingress.cancelSessionPending(input);
  }

  /**
   * 列出指定会话的最近持久化队列项（未挂载队列时返回空数组）。
   * @param input 包含目标会话 ID 与条数上限的单对象入参。
   * @returns 队列项快照数组。
   */
  async listSessionQueue(input: qt.ListQueueItemsInput): Promise<qt.QueueItem[]> {
    return this.rt.ingress.listSessionQueue(input);
  }

  /**
   * 查询指定会话是否存在待合并缓冲或未终结队列项。
   * @param sessionId 目标会话 ID。
   * @returns 存在活跃任务返回 true。
   */
  async hasSessionActiveQueue(sessionId: string): Promise<boolean> {
    return this.rt.ingress.hasSessionActiveQueue(sessionId);
  }

  /**
   * 按全局幂等键查询已登记的队列项（供渠道层跨重启早期去重）。
   * @param claimKey 全局幂等键。
   * @returns 已存在的队列项或 undefined。
   */
  async findQueuedByClaim(claimKey: string): Promise<qt.QueueItem | undefined> {
    return this.rt.ingress.findQueuedByClaim(claimKey);
  }

  /**
   * 读取当前生效的突发连发防抖合并窗口毫秒数（0 表示关闭）。
   * @returns 窗口毫秒数。
   */
  getCoalesceWindowMs(): number {
    return this.rt.ingress.getCoalesceWindowMs();
  }

  /**
   * 动态设置突发连发防抖合并窗口毫秒数（<=0 关闭）。
   * @param windowMs 窗口毫秒数。
   */
  setCoalesceWindowMs(windowMs: number): void {
    this.rt.ingress.setCoalesceWindowMs(windowMs);
  }
}

/**
 * 幂等挂载 bots 机器人编排与持久化服务，并异步执行 `#762` schema_version 校验（已挂载时直接返回）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export async function mountBots(input: MountBotsInput): Promise<void> {
  if (input.ctx.get('bots') !== undefined) return;

  const service = new BotsService(input.ctx, input.rawConfig);
  await service.init();
}
