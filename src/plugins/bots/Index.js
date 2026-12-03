// @ts-check
/**
 * 积木 AI 机器人插件（Cordis Service: bots，模块名 bots）：
 * 1. 监听 session/before-model，按「Harness 基础段 → 积木 AI 覆盖段 → 机器人自定义段 → 同机器人运行中会话段」注入；
 * 2. 向 tools 登记 listRunningSessions / stopSession / append_to_session 三个会话操控工具；
 * 3. 对外提供 receiveMessage 统一渠道收件入口与 1 秒连发合并，合并后只开跑一个 20 位 ID 会话并发直跑。
 */
import * as cordis from 'cordis';
import * as channelInbox from './ChannelInbox.js';
import * as harnessPrompt from './HarnessPrompt.js';
import * as messageMerge from './MessageMerge.js';
import * as sessionTools from './SessionTools.js';

/** Cordis 机器人服务。 */
export class Bots extends cordis.Service {
  static inject = ['resources', 'sessions', 'tools'];  /** 依赖资源、会话与工具骨架服务 */

  /**
   * 模块自声明能力清单：监听关口一注入提示词，对外暴露统一收件入口与连发合并方法。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'bots',                                                  /** 模块唯一名称 */
    serviceKey: 'bots',                                            /** 挂载到 Cordis 的服务键名 */
    summary: '注入分段系统提示词与运行中会话感知，登记会话操控工具并提供统一渠道收件',
    inject: ['resources', 'sessions', 'tools'],                    /** 前置服务依赖 */
    emits: [],                                                     /** 不主动发出事件 */
    listens: [
      { event: 'session/before-model', handler: 'injectBotPrompt', description: '按序注入四类系统提示词段' },
    ],                                                             /** 监听事件清单 */
    exports: [
      { name: '合并连发消息', kind: 'method', description: '1 秒固定窗口内同键碎片合并后只派发一次' },
      { name: 'receiveMessage', kind: 'method', description: '统一渠道收件入口：1 秒合并并开跑 20 位并发会话' },
    ],                                                             /** 对外服务成员白名单 */
  };

  /**
   * 构造机器人插件：创建合并器、登记两个会话工具、挂载关口一监听并绑定卸载清理。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'bots');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;
    /** @private @readonly @type {messageMerge.连发合并器} */
    this.merger = new messageMerge.连发合并器({ windowMs: messageMerge.DEFAULT_MERGE_WINDOW_MS });

    this.bus.callFn({
      from: 'bots',
      plugin: 'tools',
      fn: 'register',
      args: [sessionTools.构造列出运行中会话工具({ bus: this.bus })],
      reason: '初始化：登记 listRunningSessions 会话查询工具',
    });
    this.bus.callFn({
      from: 'bots',
      plugin: 'tools',
      fn: 'register',
      args: [sessionTools.构造停止会话工具({ bus: this.bus })],
      reason: '初始化：登记 stopSession 会话停止工具',
    });
    this.bus.callFn({
      from: 'bots',
      plugin: 'tools',
      fn: 'register',
      args: [sessionTools.构造追加到会话工具({ bus: this.bus })],
      reason: '初始化：登记 append_to_session 会话追加消息工具',
    });
    this.bus.on({
      module: 'bots',
      event: 'session/before-model',
      handlerName: 'injectBotPrompt',
      reason: '模型调用前注入分段系统提示词与同机器人运行中会话段',
      handler: (request) => {
        this.injectBotPrompt(request);
      },
    });

    const mergerRef = this.merger;
    this.ctx.effect(() => {
      return () => {
        mergerRef.close();
      };
    });
  }

  /**
   * 合并连发消息：交给 1 秒固定窗口合并器，窗口到期只派发一次。
   * 建议英文：mergeMessage
   * @param {import('../../Types.ts').MergeMessageInput} input 分组键、正文与派发回调。
   * @returns {Promise<import('../../Types.ts').MergeOutcome>} 本条所在批次的派发结果。
   */
  合并连发消息(input) {
    return this.merger.add(input);
  }

  /**
   * 统一渠道收件入口：校验正文与机器人/模型，按渠道+机器人+隔离域+分叉 1 秒合并后开跑 20 位并发会话。
   * @param {import('../../Types.ts').ReceiveMessageInput} input 渠道收件标准入参。
   * @returns {Promise<import('../../Types.ts').MergeOutcome>} 本条所在批次的派发结果。
   */
  receiveMessage(input) {
    return channelInbox.接收渠道消息({ bus: this.bus, merger: this.merger, input });
  }

  /**
   * 注入机器人提示词：基础段与覆盖段必注入；自定义段与运行中会话段非空才追加（动态段放最后以保住前缀缓存）。
   * @private
   * @param {import('../../Types.ts').ChatRequest} request 关口一对话请求载荷。
   */
  injectBotPrompt(request) {
    const session = request.session;
    const botId = harnessPrompt.读取机器人编号({ session });
    request.system.push(harnessPrompt.HARNESS_BASE_PROMPT);
    request.system.push(harnessPrompt.JIMU_OVERRIDE_PROMPT);

    const bot = this.bus.callFn({
      from: 'bots',
      plugin: 'resources',
      fn: 'pickBot',
      args: [botId],
      reason: '读取当前会话所属机器人的自定义 systemPrompt',
    });
    if (bot !== undefined && bot.systemPrompt.trim().length > 0) {
      request.system.push(bot.systemPrompt.trim());
    }

    if (session.row.kind !== 'front' && session.row.kind !== 'work') return;

    const others = sessionTools.查询同机器人运行中会话({ bus: this.bus, session });
    const runningSection = harnessPrompt.构造运行中会话段({
      currentId: session.row.id,
      sessions: others,
      nowMs: Date.now(),
    });
    if (runningSection.length > 0) {
      request.system.push(runningSection);
    }
  }
}
