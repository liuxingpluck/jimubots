// @ts-check
/**
 * 积木 AI 机器人插件（Cordis Service: bots，插件名 bots）：
 * 1. 监听 session/before-model，按「Harness 基础段 → 积木 AI 覆盖段 → 机器人自定义段 → 同机器人运行中会话段」注入；
 * 2. 向 tools 登记 listRunningSessions / stopSession / append_to_session 三个会话操控工具；
 * 3. 对外提供 receiveMessage 统一渠道收件入口与 1 秒连发合并，合并后只开跑一个 20 位 ID 会话并发直跑。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as channelPathUtils from '../../utils/ChannelPathUtils.js';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as channelInbox from './ChannelInbox.js';
import * as harnessPrompt from './HarnessPrompt.js';
import * as messageMerge from './MessageMerge.js';
import * as promptFilesHelper from './PromptFilesHelper.js';
import * as sessionReadableDoc from './SessionReadableDoc.js';
import * as sessionTitleHelper from './SessionTitleHelper.js';
import * as sessionTools from './SessionTools.js';

/**
 * Cordis 机器人服务：提供统一渠道收件、四段式系统提示词注入与异步目的标题提炼。
 * 调用方：由 src/plugins/Index.js 在核心骨架就绪后挂载，全仓经 Bus 调用 Bots.receiveMessage。
 */
export class Bots extends cordis.Service {
  /** 依赖资源、会话与工具骨架服务。 */
  static inject = ['resources', 'sessions', 'tools'];

  /**
   * 插件自声明能力清单：监听关口一注入提示词与会话终态自动提炼标题，对外暴露统一收件入口。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'bots',                                                  /** 插件唯一名称 */
    serviceKey: 'bots',                                            /** 挂载到 Cordis 的服务键名 */
    summary: '注入分段系统提示词与运行中会话感知，异步提炼标题并提供统一渠道收件',
    inject: ['resources', 'sessions', 'tools'],                    /** 前置服务依赖 */
    emits: [
      { event: 'relay/inbox-created', mode: 'emit', description: '外置中继新收件入库后广播唤醒长轮询监听' },
    ],                                                             /** 发出事件清单 */
    listens: [
      { event: 'session/before-model', handler: 'injectBotPrompt', description: '按序注入四类系统提示词段' },
      { event: 'session/change', handler: 'scheduleSessionTitle', description: '每轮对话完成后异步提炼简短目的标题' },
    ],                                                             /** 监听事件清单 */
    exports: [
      { name: 'receiveMessage', kind: 'method', description: '统一渠道收件入口：1 秒合并并开跑 20 位并发会话' },
      { name: 'getPromptFiles', kind: 'method', description: '查询指定机器人实际生效的提示词相对路径列表' },
      { name: 'getReadableSessionDoc', kind: 'method', description: '读取或动态渲染单场会话人类可读审计 Markdown 文档' },
    ],                                                             /** 对外服务成员白名单 */
  };

  /**
   * 构造机器人插件：创建合并器、登记三个会话工具、挂载关口一监听并绑定卸载清理。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段通过 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'bots');

    //==========================================================
    //  1. 绑定总线句柄、创建连发合并器并单点注册外置中继表
    //==========================================================
    /**
     * 强类型总线显式门面实例。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 1 秒固定窗口连发消息合并器实例。
     * @private
     * @readonly
     */
    this.merger = messageMerge.创建连发合并器({ windowMs: messageMerge.DEFAULT_MERGE_WINDOW_MS });
    /**
     * 停机时用于立即中止在途自动标题请求的中止控制器。
     * @private
     * @readonly
     */
    this.titleAbortController = new AbortController();
    /**
     * 机器人插件是否已卸载停机标记。
     * @private
     * @type {boolean}
     */
    this.disposed = false;
    /**
     * 独立系统提示词文件所在磁盘根目录（<dataDir>/prompts）。
     * @private
     * @readonly
     * @type {string}
     */
    this.promptsDir = promptFilesHelper.初始化提示词目录({ bus: this.bus });
    /**
     * 运行时总日志根目录（<dataDir>/logs），供可读会话审计文档落盘使用。
     * @private
     * @readonly
     * @type {string}
     */
    const logsRootDir = this.bus.CallFn({
      from: 'bots',
      plugin: 'resources',
      fn: 'getRuntimeDir',
      args: ['logs'],
      reason: '初始化：确保可读会话审计文档根目录 <dataDir>/logs 存在',
    });
    /**
     * 单场会话人类可读审计 Markdown 文档落盘与读取托管器。
     * @private
     * @readonly
     * @type {sessionReadableDoc.SessionReadableDocManager}
     */
    this.readableDoc = new sessionReadableDoc.SessionReadableDocManager({ logsRootDir });
    channelInbox.注册外置中继数据表({ bus: this.bus });

    //==========================================================
    //  2. 向 tools 登记 3 个会话感知与操控工具
    //==========================================================
    this.bus.CallFn({
      from: 'bots',
      plugin: 'tools',
      fn: 'register',
      args: [sessionTools.构造列出运行中会话工具({ bus: this.bus })],
      reason: '初始化：登记 listRunningSessions 会话查询工具',
    });
    this.bus.CallFn({
      from: 'bots',
      plugin: 'tools',
      fn: 'register',
      args: [sessionTools.构造停止会话工具({ bus: this.bus })],
      reason: '初始化：登记 stopSession 会话停止工具',
    });
    this.bus.CallFn({
      from: 'bots',
      plugin: 'tools',
      fn: 'register',
      args: [sessionTools.构造追加到会话工具({ bus: this.bus })],
      reason: '初始化：登记 append_to_session 会话追加消息工具',
    });

    //==========================================================
    //  3. 挂载关口一提示词注入监听并登记停机清理回调
    //==========================================================
    this.bus.On({
      module: 'bots',
      event: 'session/before-model',
      handlerName: 'injectBotPrompt',
      reason: '模型调用前注入分段系统提示词与同机器人运行中会话段',
      handler: (request) => this.injectBotPrompt(request),
    });
    this.bus.On({
      module: 'bots',
      event: 'session/change',
      handlerName: 'scheduleSessionTitle',
      reason: '每轮对话正常结束时静默异步提炼会话目的标题',
      handler: (payload) => {
        this.readableDoc.recordSessionChange(payload.session);
        sessionTitleHelper.scheduleSessionTitleUpdate({
          bus: this.bus,
          session: payload.session,
          signal: this.titleAbortController.signal,
          isDisposed: () => this.disposed,
        });
      },
    });

    const mergerRef = this.merger;                                             // 供卸载回调捕获合并器引用
    const titleAbortRef = this.titleAbortController;                           // 供卸载回调捕获标题请求中止器
    const readableDocRef = this.readableDoc;                                   // 供卸载回调捕获可读审计文档托管器
    this.ctx.effect(() => {
      return async () => {
        this.disposed = true;
        titleAbortRef.abort();
        mergerRef.clear();
        await readableDocRef.close();
      };
    });
  }

  /**
   * 统一渠道收件入口：校验正文与机器人/模型，按渠道+机器人+隔离域+分叉 1 秒合并后开跑 20 位并发会话。
   * 调用方：由 ch_web_api/SessionRoutes.js、ch_feishu/Index.js、workspaces 与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ReceiveMessageInput} input 渠道收件标准入参。
   * @returns {Promise<import('../../types/Types.ts').MergeOutcome>} 本条所在批次的派发结果。
   */
  receiveMessage(input) {
    return channelInbox.接收渠道消息({
      bus: this.bus,
      mergeMessage: this.merger.add,
      input,
      onRelayEnqueued: (payload) => {
        this.bus.Emit({
          from: 'bots',
          event: 'relay/inbox-created',
          mode: 'emit',
          payload,
          reason: '外置中继新收件入库，唤醒长轮询监听',
        });
      },
    });
  }

  /**
   * 查询指定机器人当前实际生效的提示词相对路径列表（不含动态运行中会话段，绝不泄露宿主机路径）。
   * 调用方：由 ch_web_api/ApiRoutes.js（GET /api/bots 与 PATCH /api/bots/:botId）经 bus.callFn 调用。
   * @param {string} botId 目标机器人唯一 ID。
   * @returns {string[]} 按注入顺序排列的提示词相对路径或来源标识数组。
   */
  getPromptFiles(botId) {
    const bot = this.bus.CallFn({
      from: 'bots',
      plugin: 'resources',
      fn: 'pickBot',
      args: [botId],
      reason: '读取机器人内联 systemPrompt 用于解析生效提示词列表',
    });
    let inlinePrompt = '';                                                     // 机器人内联系统提示词文本
    if (bot !== undefined) {
      inlinePrompt = bot.systemPrompt;
    }
    const resolved = promptFilesHelper.解析机器人提示词清单({
      promptsDir: this.promptsDir,
      botId,
      botSystemPrompt: inlinePrompt,
    });
    return [...resolved.paths];
  }

  /**
   * 读取或动态渲染指定会话的人类可读审计 Markdown 文档及各步合并系统提示词快照。
   * 调用方：由 ch_web_api/SessionRoutes.js（GET /api/sessions/:id/readable-md）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').GetReadableSessionDocInput} input 会话编号与可选持久化/内存详情。
   * @returns {Promise<import('../../types/Types.ts').SessionReadableDocResult | undefined>} 审计文档结果或 undefined。
   */
  async getReadableSessionDoc(input) {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return undefined;

    let memSession = input.memSession;
    if (memSession === undefined) {
      memSession = this.bus.CallFn({
        from: 'bots',
        plugin: 'sessions',
        fn: 'peek',
        args: [input.sessionId],
        reason: '只读查看内存中活跃会话快照以补全审计文档',
      });
    }
    let detail = input.detail;
    if (detail === undefined) {
      const storeOnline = this.bus.CallFn({
        from: 'bots',
        plugin: 'resources',
        fn: 'isPluginOnline',
        args: ['session-store'],
        reason: '读取审计文档前检测 session-store 是否在线',
      });
      if (storeOnline) {
        detail = await this.bus.CallFn({
          from: 'bots',
          plugin: 'sessionStore',
          fn: 'getSessionDetail',
          args: [{ sessionId: input.sessionId }],
          reason: '按会话编号读取持久化详情以动态渲染可读审计文档',
        });
      }
    }
    return this.readableDoc.getReadableDoc({
      sessionId: input.sessionId,
      detail,
      memSession,
    });
  }

  /**
   * 注入机器人提示词：第 1 段强制固定为 prompts/01_dsh_base.md，第 2 段为覆盖段，
   * 第 3 段优先加载 prompts/bots/<botId>.md（回退内联 systemPrompt），第 4 段追加同机器人运行中会话感知段，
   * 并把结构化 segments 与相对路径挂载到 request.promptTrace 供精简轨迹模板直出。
   * 调用方：本类构造期注册的 session/before-model（serial）事件监听，在每步调用模型前自动执行。
   * @private
   * @param {import('../../types/Types.ts').ChatRequest} request 关口一对话请求载荷。
   * @returns {string} 供总线 [HANDLE] 日志展示的提示词注入段数摘要（serial 派发自动吞返回值不短路）。
   */
  injectBotPrompt(request) {

    //==========================================================
    //  1. 从独立 prompts/ 目录加载前 3 段提示词并强制第 1 段为 DSH 基础段
    //==========================================================
    const session = request.session;                                 // 当前会话实例
    const botId = harnessPrompt.读取机器人编号({ session });         // 归属机器人 ID
    const beforeCount = request.system.length;                       // 注入前已有系统提示词段数
    const bot = this.bus.CallFn({
      from: 'bots',
      plugin: 'resources',
      fn: 'pickBot',
      args: [botId],
      reason: '读取当前会话所属机器人的自定义 systemPrompt',
    });
    let inlinePrompt = '';                                           // 配置中的内联系统提示词
    if (bot !== undefined) {
      inlinePrompt = bot.systemPrompt;
    }

    const resolvedPrompts = promptFilesHelper.解析机器人提示词清单({
      promptsDir: this.promptsDir,
      botId,
      botSystemPrompt: inlinePrompt,
    });
    for (const sectionText of resolvedPrompts.contents) {
      request.system.push(sectionText);
    }
    const segments = [...resolvedPrompts.segments];                  // 本轮完整注入提示词分段记录数组

    // 按人头只读注入 <dataDir>/memory/<person>/INDEX.md（限 4KB，与固定系统 prompts/ 严格隔离）
    try {
      const appCfg = this.bus.ReadVal({
        from: 'bots', plugin: 'resources', key: 'config', reason: '按配置解析当前对话人头以读取 memory/<person>/INDEX.md',
      });
      const meta = session.row.meta;
      const personTag = channelPathUtils.resolvePersonTag({
        config: appCfg,
        sender: typeof meta.sender === 'string' ? meta.sender : '',
        chatId: typeof meta.chatId === 'string' ? meta.chatId : '',
        isOwner: meta.isOwner === true,
        personTag: typeof meta.personTag === 'string' ? meta.personTag : '',
      });
      const memRoot = this.bus.CallFn({
        from: 'bots', plugin: 'resources', fn: 'getRuntimeDir', args: ['memory'], reason: '定位按人头隔离的 memory 目录',
      });
      const idxPath = path.resolve(memRoot, personTag, 'INDEX.md');
      if (pathGuard.严格位于目录内({ rootPath: memRoot, targetPath: idxPath, allowRoot: false })) {
        const stat = pathGuard.安全读取链接状态({ targetPath: idxPath });
        if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) {
          const rawMem = fs.readFileSync(idxPath, 'utf8').trim();
          if (rawMem.length > 0) {
            const clipped = rawMem.length > 4000 ? `${rawMem.slice(0, 4000)}\n…（完整记忆请用 memory_read 查看）` : rawMem;
            const memBlock = `## 当前对象长期记忆索引（memory/${personTag}/INDEX.md）\n\n${clipped}`;
            request.system.push(memBlock);
            segments.push({
              order: segments.length + 1,
              name: 'person_memory',
              path: `memory/${personTag}/INDEX.md`,
              chars: memBlock.length,
            });
          }
        }
      }
    } catch {
      // 记忆目录未初始化或缺失时不阻塞正常对话。
    }

    //==========================================================
    //  2. 按需追加同机器人运行中会话感知段并回写结构化提示词轨迹清单
    //==========================================================
    if (session.row.kind !== 'front' && session.row.kind !== 'work') {
      request.promptTrace = {
        promptDir: promptFilesHelper.PROMPT_DIR_PREFIX,
        segments,
      };
      this.readableDoc.recordBeforeModel(request);
      const injectedCount = request.system.length - beforeCount;     // 本次实际注入段数
      return `已注入${String(injectedCount)}段提示词(bot=${botId})`;
    }

    const others = sessionTools.查询同机器人运行中会话({ bus: this.bus, session });
    const runningSection = harnessPrompt.构造运行中会话段({
      currentId: session.row.id,
      sessions: others,
      nowMs: Date.now(),
    });
    if (runningSection.length > 0) {
      request.system.push(runningSection);
      segments.push({
        order: segments.length + 1,
        name: 'running_sessions',
        path: 'runtime:sessions',
        chars: runningSection.length,
      });
    }

    request.promptTrace = {
      promptDir: promptFilesHelper.PROMPT_DIR_PREFIX,
      segments,
    };
    this.readableDoc.recordBeforeModel(request);
    const injectedCount = request.system.length - beforeCount;       // 本次累计注入提示词段数
    return `已注入${String(injectedCount)}段提示词(bot=${botId})`;
  }
}
