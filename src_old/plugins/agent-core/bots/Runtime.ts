/**
 * Bots 运行时共享状态容器与机器人注册表模块（归属 `agent-core/bots` L3 层）：
 * 统一承载原 `BotsService` 的全部内存状态字典、串行队列、入站门面及动态机器人名单查询方法。
 */
import type * as cordis from 'cordis';
import type { BotConfig } from '../../../utils/Checks.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import * as botIngressMod from '../BotIngress.ts';
import type { BotGenePromptBundle } from '../Genes.ts';
import * as harnessPromptMod from '../HarnessPrompt.ts';
import * as turnPolicyMod from '../TurnPolicy.ts';
import type { TurnPolicy } from '../TurnPolicy.ts';
import * as sessionCodec from './SessionCodec.ts';
import type { TurnDebugRuntimeSnapshot } from './TraceDebug.ts';
import type { BotProfile, MessageChannel, ReceiveMessageInput, ReceiveMessageResult } from './Types.ts';

/** `BotsRuntime` 构造入参对象（遵循 `#783` 规范）。 */
export interface BotsRuntimeInit {
  readonly ctx: cordis.Context;                                                              /** Cordis 上下文句柄 */
  readonly rawConfig?: unknown;                                                              /** 可选 bots 插件级原始配置对象 */
  readonly receiveMessage: (input: ReceiveMessageInput) => Promise<ReceiveMessageResult>;    /** 门面主消息处理入口回调 */
}

/**
 * Bots 运行时状态容器：集中保存机器人名单、并发锁、活跃轮次上下文与入站门面，供 `bots/*` 各功能模块共享。
 */
export class BotsRuntime {
  readonly ctx: cordis.Context;                                                 /** Cordis 上下文句柄 */
  readonly pluginRawConfig: unknown;                                            /** 可选 bots 插件级原始配置对象 */
  readonly ingress: botIngressMod.BotIngress;                                   /** 统一入站队列与突发合并门面 */
  readonly botList: BotConfig[] = [];                                           /** 当前生效的动态机器人配置清单 */
  readonly sessionPrompts = new Map<string, string>();                          /** sessionId → 机器人系统提示词 */
  readonly activeTurnBotIds = new Map<string, string>();                        /** 本轮执行中的机器人 ID 映射 */
  readonly turnGeneBundles = new Map<string, BotGenePromptBundle>();            /** 本轮冻结的磁盘基因提示词包缓存 */
  readonly sessionQueue = new sessionHelpers.SerialKeyQueue();                  /** 同 sessionId 串行化队列锁 */
  readonly clampedThinkingSessions = new Set<string>();                         /** 运行期间主动尝试越权高思考被钳制的会话 */
  readonly autoThinkingSessions = new Set<string>();                            /** 仅由系统默认注入前台思考标记的会话集合 */
  readonly forkedSessionIds = new Set<string>();                                /** 已知分叉或派生会话 ID 集合（控制工具可见性） */
  readonly activeDebugSessions = new Set<string>();                             /** 本轮开启行内全链路调试追踪的活跃会话集合 */
  readonly activeTurnChannels = new Map<string, MessageChannel>();              /** 本轮执行中的入站渠道标识映射 */
  readonly activeTurnPolicies = new Map<string, TurnPolicy>();                  /** 本轮生效的单轮安全隔离策略映射 */
  readonly activeGuestPeerSessions = new Set<string>();                         /** 本轮处于 PeerApi 访客物理隔离沙箱的会话集合 */
  readonly activeGuestRawPrompts = new Map<string, string>();                   /** 访客会话原始机器人系统词 */
  readonly botManagedFallbackSessions = new Set<string>();                      /** 由 Bot 同步过 fallbackModels 的会话 */
  readonly pendingTraceEnabled = new Map<string, boolean>();                    /** 异步首轮尚未建库前暂存的单会话录制开关 */
  readonly latestSessionTraceToggle = new Map<string, boolean>();               /** 最近持久化调试开关内存镜像 */
  readonly sessionAllowedWorkspaces = new Map<string, readonly string[]>();     /** 非管理员会话绑定的授权工作区白名单边界 */
  readonly turnDebugSnapshots = new Map<string, TurnDebugRuntimeSnapshot>();    /** 本轮关口一运行配置快照 */
  historyToolRegistered = false;                                                /** 是否已向 ctx.tools 注册只读历史翻查工具 */

  /**
   * 创建 Bots 运行时状态容器并装配统一入站门面。
   * @param init 上下文、可选插件配置与主接收回调对象。
   */
  constructor(init: BotsRuntimeInit) {
    this.ctx = init.ctx;
    this.pluginRawConfig = init.rawConfig;
    this.ingress = new botIngressMod.BotIngress({
      ctx: init.ctx,
      receiveMessage: init.receiveMessage,
      pluginRawConfig: init.rawConfig,
    });
  }

  /**
   * 从 Resources 配置动态刷新机器人名单，并提前校验所有显式 `system_prompt_file` / 文件路径型 `system_prompt` 防穿越；
   * 遵循 H1 原子替换原则：全部校验通过后再一次性替换 `botList`，避免中途抛错导致原有有效机器人列表被半截清空。
   */
  syncBotsFromConfig(): void {
    const configured = this.ctx.resources.config.bots;
    if (configured.length === 0) {
      this.botList.length = 0;
      this.botList.push(sessionCodec.FALLBACK_BOT);
      return;
    }

    const rawBots = this.ctx.resources.config.raw.bots;
    const nextBots: BotConfig[] = [];
    for (const bot of configured) {
      //G 启动及热重载期即校验磁盘提示词路径安全边界（SEC-03），拦截目录穿越与符号链接逃逸。
      harnessPromptMod.resolveBotConfiguredSystemPrompt({
        dataDir: this.ctx.resources.root,
        botId: bot.id,
        botName: bot.name,
        fallbackInlinePrompt: bot.systemPrompt,
        rawBots,
      });
      nextBots.push(bot);
    }

    this.botList.length = 0;
    this.botList.push(...nextBots);
  }

  /**
   * 解析指定机器人的配置系统提示词（支持 `system_prompt_file`、`.md` 路径与内联文本，严格遵守 SEC-03）。
   * @param nameOrId 可选机器人 id 或名称（缺省取默认首位机器人）。
   * @returns 结构化提示词解析结果。
   */
  resolveBotSystemPrompt(nameOrId?: string): harnessPromptMod.ResolvedBotSystemPrompt {
    const bot = this.getBot(nameOrId) ?? sessionCodec.FALLBACK_BOT;
    return harnessPromptMod.resolveBotConfiguredSystemPrompt({
      dataDir: this.ctx.resources.root,
      botId: bot.id,
      botName: bot.name,
      fallbackInlinePrompt: bot.systemPrompt,
      rawBots: this.ctx.resources.config.raw.bots,
    });
  }

  /**
   * 列出当前生效的动态机器人摘要清单（零硬编码）。
   * @returns 机器人摘要数组。
   */
  listBots(): BotProfile[] {
    return this.botList.map((item) => ({
      id: item.id,                  /** 机器人配置 ID */
      name: item.name,              /** 机器人显示名 */
      model: item.model,            /** 默认模型标识 */
      workspace: item.workspace,    /** 绑定工作区名 */
    }));
  }

  /**
   * 按 id 或名称查找目标机器人；省略参数时返回名单中的默认首位机器人。
   * @param nameOrId 可选机器人 id 或名称。
   * @returns 匹配的机器人配置或 undefined。
   */
  getBot(nameOrId?: string): BotConfig | undefined {
    if (nameOrId === undefined || nameOrId.trim().length === 0) return this.botList[0];

    const target = nameOrId.trim();
    return this.botList.find((item) => item.id === target || item.name === target);
  }

  /**
   * 查询指定会话当前生效的单轮隔离策略（供后台子会话派发继承最小权限边界）。
   * @param sessionId 目标会话 ID。
   * @returns 当前生效的 `TurnPolicy` 或 undefined。
   */
  getActiveTurnPolicy(sessionId: string): TurnPolicy | undefined {
    const cleanSid = sessionId.trim();
    if (cleanSid.length === 0) return undefined;

    const activePolicy = this.activeTurnPolicies.get(cleanSid);
    if (activePolicy !== undefined) return activePolicy;

    const memSession = this.ctx.sessions.get(cleanSid);
    if (memSession !== undefined) return turnPolicyMod.readSessionTurnPolicy(memSession);

    return undefined;
  }
}
