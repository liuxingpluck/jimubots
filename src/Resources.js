// @ts-check
/**
 * 积木 AI 资源骨架插件（Cordis Service: resources）：
 * 1. 核心职责：无损加载与重载 config.yaml，提供模型/机器人解析、插件能力声明与事件台账查询及安全运行目录管理；
 * 2. 关键常量：CONFIG_FILE_NAME（默认主配置文件名 config.yaml）；
 * 3. 核心类：Resources（及静态能力声明 Resources.manifest）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as botConfigWriter from './utils/BotConfigWriter.js';
import * as configParser from './utils/ConfigParser.js';
import * as recordUtils from './utils/RecordUtils.js';

/** 数据根目录下主配置文件默认文件名。 */
const CONFIG_FILE_NAME = 'config.yaml';

/**
 * Cordis 资源骨架插件：直读 config.yaml、提供供应商/机器人/在线插件与能力声明查询及运行目录管理。
 * 调用方：由 src/Main.js 的 createApp 及 src/Check_App.ts 通过 bus.mount 挂载实例化。
 */
export class Resources extends cordis.Service {
  /**
   * 插件能力声明：声明配置广播事件与全部允许外部调用的成员白名单。
   * @type {import('./types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'resources',                                    /** 插件唯一名称 */
    serviceKey: 'resources',                              /** 挂载到 Cordis 上下文的服务键名 */
    summary: '无损加载 config.yaml，提供配置解析、目录管理与插件/事件清单查询',    /** 插件核心职责 */
    inject: [],                                           /** 无前置依赖服务 */
    emits: [
      { event: 'resources/config-reloaded', mode: 'emit', description: '磁盘配置重载完成后广播最新配置快照' },
    ],                                                                           /** 发出事件清单 */
    listens: [],                                                                 /** 监听事件清单 */
    exports: [
      { name: 'root', kind: 'readonly', description: '数据根目录绝对路径' },
      { name: 'configPath', kind: 'readonly', description: 'config.yaml 完整磁盘路径' },
      { name: 'config', kind: 'readonly', description: '当前只读加载的配置快照' },
      { name: 'reloadConfig', kind: 'method', description: '重载磁盘 config.yaml 并广播通知' },
      { name: 'resolveModel', kind: 'method', description: '按 provider/model 解析供应商与纯模型名' },
      { name: 'pickBot', kind: 'method', description: '按 ID 或名称定位机器人配置' },
      { name: 'resolveBotAndModel', kind: 'method', description: '统一按优先级解析目标机器人、工作区、模型与外置节点' },
      { name: 'updateBotConfig', kind: 'method', description: '局部更新机器人配置并无损写回 config.yaml 后热重载生效' },
      { name: 'updateDevConfig', kind: 'method', description: '局部更新开发源码目录与编辑器路径并写回 config.yaml 后热重载' },
      { name: 'recordPluginStatus', kind: 'method', description: '登记已挂载插件的在线或失败状态' },
      { name: 'recordModuleManifest', kind: 'method', description: '登记插件能力声明并绑定卸载清理' },
      { name: 'listModuleManifests', kind: 'method', description: '查询全部已挂载插件的能力声明' },
      { name: 'recordEventBinding', kind: 'method', description: '登记插件对指定事件的响应函数' },
      { name: 'listEventBindings', kind: 'method', description: '查询指定事件或全部事件的响应清单' },
      { name: 'listOnlinePlugins', kind: 'method', description: '单函数查询全部在线插件状态列表' },
      { name: 'isPluginOnline', kind: 'method', description: '判断指定插件当前是否已挂载在线' },
      { name: 'getRuntimeDir', kind: 'method', description: '校验并按需创建运行时子目录' },
    ],                                                                           /** 对外服务成员白名单 */
  };

  /**
   * 初始化资源骨架插件：无损加载配置并自登记插件能力声明。
   * 调用方：由 src/Main.js 的 createApp 在骨架启动阶段首个通过 bus.mount 挂载实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文句柄。
   * @param {{
   *   readonly dir: string,
   *   readonly configPath?: string,
   *   readonly configYaml?: string,
   *   readonly bus?: import('./Bus.ts').Bus,
   * }} options 数据目录、可选配置路径与总线实例。
   */
  constructor(ctx, options) {
    super(ctx, 'resources');

    //==========================================================
    //  1. 绑定总线句柄并解析数据根目录与配置文件路径
    //==========================================================
    /**
     * 强类型总线门面引用（用于在配置重载后经总线广播通知）。
     * @private
     * @readonly
     * @type {import('./Bus.ts').Bus | undefined}
     */
    this.bus = options.bus;
    /**
     * 运行时数据根目录绝对路径。
     * @readonly
     * @type {string}
     */
    this.root = path.resolve(options.dir);

    let resolvedConfigPath = path.join(this.root, CONFIG_FILE_NAME); // 生效的 config.yaml 完整磁盘路径
    if (options.configPath !== undefined) {
      resolvedConfigPath = path.resolve(options.configPath);
    }
    /**
     * 当前生效的 config.yaml 完整磁盘路径。
     * @readonly
     * @type {string}
     */
    this.configPath = resolvedConfigPath;

    //==========================================================
    //  2. 无损解析初始配置快照（保留未知字段至 config.raw）
    //==========================================================
    /**
     * 当前是否使用内联 configYaml 内存模式（无磁盘 config.yaml 写回目标）。
     * @private
     * @readonly
     * @type {boolean}
     */
    this.hasInlineConfigYaml = options.configYaml !== undefined;
    // 按优先级内联解析初始配置快照：显式内联 YAML > 磁盘 config.yaml > 空配置（免去单调用跨文件跳转）。
    let initialRawYaml = '';                                                   // 待解析的初始 YAML 文本
    if (options.configYaml !== undefined) {
      initialRawYaml = options.configYaml;
    }
    if (options.configYaml === undefined && fs.existsSync(this.configPath)) {
      initialRawYaml = fs.readFileSync(this.configPath, 'utf8');
    }
    /**
     * 当前只读生效的配置快照（含未用字段 raw）。
     * @type {import('./types/Types.ts').ConfigSnapshot}
     */
    this.config = configParser.parseConfigYaml(initialRawYaml);

    //==========================================================
    //  3. 初始化插件状态/事件/能力声明台账并自登记
    //==========================================================
    /**
     * 已挂载插件的在线或失败状态台账（对外统一经 listOnlinePlugins 查询）。
     * @private
     * @readonly
     * @type {import('./types/Types.ts').PluginStatus[]}
     */
    this.pluginStatus = [];
    /**
     * 插件与 Cordis 事件响应函数的实时绑定台账（对外统一经 listEventBindings 查询）。
     * @private
     * @readonly
     * @type {import('./types/Types.ts').EventBinding[]}
     */
    this.eventBindings = [];
    /**
     * 已挂载插件的能力声明台账（对外统一经 listModuleManifests 查询）。
     * @private
     * @readonly
     * @type {import('./types/Types.ts').ModuleManifest[]}
     */
    this.moduleManifests = [];
    this.recordModuleManifest(Resources.manifest);
  }

  /**
   * 从磁盘重新读取 config.yaml 并经总线广播 resources/config-reloaded 事件通知插件刷新。
   * 调用方：由 ch_web_api/ApiRoutes.js（POST /api/settings/reload）经 bus.callFn 调用。
   * @returns {import('./types/Types.ts').ConfigSnapshot} 最新解析的配置快照。
   */
  reloadConfig() {

    //==========================================================
    //  1. 重读磁盘 config.yaml 并刷新内存配置快照
    //==========================================================
    const nextConfig = configParser.parseConfigYaml(fs.readFileSync(this.configPath, 'utf8'));
    this.config = nextConfig;

    //==========================================================
    //  2. 经总线广播配置重载事件通知各插件同步刷新
    //==========================================================
    if (this.bus !== undefined) {
      this.bus.Emit({
        from: 'resources',
        event: 'resources/config-reloaded',
        mode: 'emit',
        payload: nextConfig,
        reason: '磁盘 config.yaml 重载完成，广播最新配置快照',
      });
    }
    return nextConfig;
  }

  /**
   * 按完整模型标识（格式 `provider/model`，支持嵌套斜杠）解析上游供应商配置与纯模型名。
   * 调用方：由 plugins/model-runner/Index.js 在发起模型请求前经 bus.callFn 调用。
   * @param {string} fullModel 完整模型标识字符串。
   * @returns {import('./types/Types.ts').ResolvedModelTarget | undefined} 命中的供应商与纯模型名；未找到时返回 undefined。
   */
  resolveModel(fullModel) {

    //==========================================================
    //  1. 拆解 provider/model 分隔符并拦截非法格式
    //==========================================================
    const slashIndex = fullModel.indexOf('/');
    // 必须包含有效 provider/model 分隔斜杠，缺失前缀或模型名直接返回未命中。
    if (slashIndex <= 0 || slashIndex >= fullModel.length - 1) return undefined;

    const providerId = fullModel.slice(0, slashIndex).trim();    // 第一段作为供应商 ID
    const modelId = fullModel.slice(slashIndex + 1).trim();      // 剩余部分作为上游模型名

    //==========================================================
    //  2. 查表匹配供应商配置并返回解析结果
    //==========================================================
    const provider = this.config.providers[providerId];
    // 配置中不存在对应供应商时返回 undefined，由上游调用方显式报错。
    if (provider === undefined) return undefined;

    return {
      provider,     /** 命中的供应商配置 */
      modelId,      /** 上游纯模型名称 */
      fullModel,    /** 原始完整模型标识 */
    };
  }

  /**
   * 按 ID 或显示名定位机器人配置（省略时默认取第一个机器人）。
   * 调用方：由 bots、ch_web_api、ch_feishu、workspaces 与本类 resolveBotAndModel 经 bus.callFn 或内部调用。
   * @param {string} [botId] 可选机器人 ID 或显示名。
   * @returns {import('./types/Types.ts').BotConfig | undefined} 命中的 BotConfig 或 undefined。
   */
  pickBot(botId) {
    if (botId !== undefined) {
      return this.config.bots.find((bot) => bot.id === botId || bot.name === botId);
    }
    return this.config.bots[0];
  }

  /**
   * 局部更新指定机器人配置：严格校验入参后使用 yaml.parseDocument 无损写回 config.yaml 并热重载；
   * 若为无磁盘 config.yaml 的内存测试模式，则直接更新内存配置快照并广播重载事件。
   * 调用方：由 ch_web_api/ApiRoutes.js（PATCH /api/bots/:botId）及回归探针经 bus.callFn 调用。
   * @param {import('./types/Types.ts').UpdateBotConfigInput} input 目标机器人 ID 与局部更新补丁。
   * @returns {import('./types/Types.ts').BotConfig} 生效后的最新机器人配置。
   */
  updateBotConfig(input) {

    //==========================================================
    //  1. 校验 botId 存在性与局部补丁字段合法性
    //==========================================================
    if (!recordUtils.isPlainObject(input) || typeof input.botId !== 'string' || input.botId.trim().length === 0) {
      throw botConfigWriter.创建带状态码错误({ statusCode: 400, message: 'botId 不能为空' });
    }
    const cleanBotId = input.botId.trim();                                     // 规整后的目标机器人 ID
    const existingBot = this.config.bots.find((bot) => bot.id === cleanBotId); // 当前配置命中的机器人条目
    if (existingBot === undefined) {
      throw botConfigWriter.创建带状态码错误({ statusCode: 404, message: `找不到机器人：${cleanBotId}` });
    }
    const validated = botConfigWriter.校验与规整Bot补丁({
      existingBot,
      patch: input.patch,
    });

    //==========================================================
    //  2. 有磁盘 config.yaml 时无损写回并热重载；纯内存模式直接更新内存快照
    //==========================================================
    if (!this.hasInlineConfigYaml && fs.existsSync(this.configPath)) {
      const diskYamlText = fs.readFileSync(this.configPath, 'utf8');
      const nextYamlText = botConfigWriter.无损写回BotYaml({
        yamlText: diskYamlText,
        targetBotId: existingBot.id,
        nextBot: validated.nextBot,
        patch: validated.normalizedPatch,
      });
      botConfigWriter.原子写入文件({ filePath: this.configPath, content: nextYamlText });
      this.reloadConfig();
      const reloadedBot = this.config.bots.find((bot) => bot.id === existingBot.id);
      if (reloadedBot !== undefined) return reloadedBot;

      return validated.nextBot;
    }

    const nextConfig = botConfigWriter.内存更新配置快照({
      config: this.config,
      botId: existingBot.id,
      nextBot: validated.nextBot,
    });
    this.config = nextConfig;
    if (this.bus !== undefined) {
      this.bus.Emit({
        from: 'resources',
        event: 'resources/config-reloaded',
        mode: 'emit',
        payload: nextConfig,
        reason: '内存模式下更新机器人配置并广播最新配置快照',
      });
    }
    return validated.nextBot;
  }

  /**
   * 局部更新 dev.source_dir 与 dev.editor_path 并无损写回 config.yaml 后热重载生效。
   * 调用方：由 ch_web_api/ApiRoutes.js（PATCH /api/settings/dev）及自检探针经 bus.callFn 调用。
   * @param {import('./types/Types.ts').UpdateDevConfigInput} input 源码目录与编辑器路径补丁对象。
   * @returns {import('./types/Types.ts').DevConfig} 生效后的最新开发配置。
   */
  updateDevConfig(input) {
    const validated = botConfigWriter.校验与规整Dev配置({
      existingDev: this.config.dev,
      input,
    });
    if (!this.hasInlineConfigYaml && fs.existsSync(this.configPath)) {
      const diskYamlText = fs.readFileSync(this.configPath, 'utf8');
      const nextYamlText = botConfigWriter.无损写回DevYaml({
        yamlText: diskYamlText,
        patch: validated.patch,
      });
      botConfigWriter.原子写入文件({ filePath: this.configPath, content: nextYamlText });
      this.reloadConfig();
      if (this.config.dev !== undefined) return this.config.dev;

      return validated.nextDev;
    }

    const nextConfig = botConfigWriter.内存更新Dev配置快照({
      config: this.config,
      nextDev: validated.nextDev,
      patch: validated.patch,
    });
    this.config = nextConfig;
    if (this.bus !== undefined) {
      this.bus.Emit({
        from: 'resources',
        event: 'resources/config-reloaded',
        mode: 'emit',
        payload: nextConfig,
        reason: '内存模式下更新开发配置并广播最新配置快照',
      });
    }
    return validated.nextDev;
  }

  /**
   * 统一解析目标机器人身份、默认工作区、生效模型标识与外置工作节点（收口全仓重复兜底链）：
   * 1. Bot 优先级：显式 botId（strictBot=true 时未命中抛 404）→ fallbackBotId → 系统首个机器人 → default 占位；
   * 2. 模型优先级：显式 model → 机器人 model → 全局 default_model → 外置中继占位 relay/external。
   * 调用方：由 bots/ChannelInbox.js、workspaces/WorkspaceSessionGuards.js、Cli.js 与 session-store 调用。
   * @param {import('./types/Types.ts').ResolveBotAndModelInput} [input] 可选机器人、兜底机器人、模型与校验选项。
   * @returns {import('./types/Types.ts').ResolvedBotAndModel} 规整后的机器人与生效模型摘要。
   */
  resolveBotAndModel(input = {}) {

    //==========================================================
    //  1. 按「显式 botId -> fallbackBotId -> 首个机器人」顺序定位目标 Bot
    //==========================================================
    let explicitBotId = '';                                                    // 显式指定的目标机器人标识
    if (typeof input.botId === 'string' && input.botId.trim().length > 0) {
      explicitBotId = input.botId.trim();
    }
    let fallbackBotId = '';                                                    // 可选兜底机器人标识（如工作区默认 Bot）
    if (typeof input.fallbackBotId === 'string' && input.fallbackBotId.trim().length > 0) {
      fallbackBotId = input.fallbackBotId.trim();
    }

    /** 命中的机器人配置对象 @type {import('./types/Types.ts').BotConfig | undefined} */
    let pickedBot;
    if (explicitBotId.length > 0) {
      pickedBot = this.pickBot(explicitBotId);
      if (pickedBot === undefined && input.strictBot === true) {
        const notFoundErr = /** @type {Error & { statusCode?: number }} */ (
          new Error(`指定的机器人不存在：${explicitBotId}`)
        );
        notFoundErr.statusCode = 404;
        throw notFoundErr;
      }
    }
    if (explicitBotId.length === 0 && fallbackBotId.length > 0) {
      pickedBot = this.pickBot(fallbackBotId);
      if (pickedBot === undefined) {
        console.warn(`[resources] 兜底机器人 ${fallbackBotId} 不存在，将回退系统默认 Bot`);
      }
    }
    if (explicitBotId.length === 0 && pickedBot === undefined) {
      pickedBot = this.pickBot(undefined);
    }

    //==========================================================
    //  2. 提取机器人基础信息与外置中继工作节点标识
    //==========================================================
    let botId = 'default';                                                     // 生效机器人唯一 ID
    let botName = '默认助手';                                                  // 生效机器人展示名称
    let workspace = 'default';                                                 // 生效默认工作区名称
    let activeModel = '';                                                      // 生效模型标识（provider/model）
    let relayWorker = '';                                                      // 绑定的外置中继工作节点标识
    let matched = false;                                                       // 是否命中 config.bots 显式配置
    if (pickedBot !== undefined) {
      matched = true;
      botId = pickedBot.id;
      botName = pickedBot.name;
      workspace = pickedBot.workspace;
      activeModel = pickedBot.model;
      if (pickedBot.relayWorker !== undefined && pickedBot.relayWorker.length > 0) {
        relayWorker = pickedBot.relayWorker;
      }
    }

    //==========================================================
    //  3. 按优先级解析生效模型（显式 > 机器人 > 全局 default_model > 外置占位）
    //==========================================================
    if (typeof input.model === 'string' && input.model.trim().length > 0) {
      activeModel = input.model.trim();
    }
    if (activeModel.length === 0) {
      activeModel = recordUtils.readStringField({
        record: this.config.raw,
        keys: ['default_model', 'defaultModel'],
      });
    }
    if (activeModel.length === 0 && relayWorker.length > 0) {
      activeModel = 'relay/external';
    }
    if (activeModel.length === 0 && input.allowEmptyModel !== true) {
      const missingModelErr = /** @type {Error & { statusCode?: number }} */ (
        new Error('未指定模型且机器人配置缺少 model 字段')
      );
      missingModelErr.statusCode = 400;
      throw missingModelErr;
    }

    //==========================================================
    //  4. 若生效模型归属 external-relay 供应商，动态绑定外置工作节点
    //==========================================================
    const resolvedTarget = this.resolveModel(activeModel);                     // 解析后的上游供应商与模型名
    if (resolvedTarget !== undefined && resolvedTarget.provider.api === 'external-relay') {
      relayWorker = resolvedTarget.modelId;
    }
    if (
      resolvedTarget !== undefined
      && resolvedTarget.provider.api !== 'external-relay'
      && typeof input.model === 'string'
      && input.model.trim().length > 0
    ) {
      relayWorker = '';
    }

    return {
      botId,
      botName,
      workspace,
      model: activeModel,
      relayWorker,
      matched,
    };
  }

  /**
   * 登记已挂载插件的在线或失败状态（同名插件覆盖原记录，防止重复堆积）。
   * 调用方：由 src/Bus.ts 的 mount 方法在插件挂载结束时自动登记。
   * @param {import('./types/Types.ts').PluginStatus} status 插件挂载状态记录。
   */
  recordPluginStatus(status) {
    const existingIndex = this.pluginStatus.findIndex((entry) => entry.name === status.name);
    if (existingIndex >= 0) {
      this.pluginStatus[existingIndex] = status;
      return;
    }
    this.pluginStatus.push(status);
  }

  /**
   * 登记插件能力声明（按插件名幂等去重，并随调用方 ctx.effect 卸载自动注销）。
   * 调用方：由 src/Bus.ts（mount）、src/Main.js（登记 APP_MANIFEST）与本类构造器调用。
   * @param {import('./types/Types.ts').ModuleManifest} manifest 插件能力声明。
   * @returns {boolean} 首次登记成功返回 true；已存在同名声明返回 false。
   */
  recordModuleManifest(manifest) {

    //==========================================================
    //  1. 幂等校验并随插件生命周期自动注销能力声明
    //==========================================================
    // 同名插件能力声明已存在时幂等返回 false，避免重复挂载产生重复条目。
    if (this.moduleManifests.some((entry) => entry.name === manifest.name)) return false;

    const manifests = this.moduleManifests;  // 供卸载回调捕获清单数组引用
    this.ctx.effect(() => {
      manifests.push(manifest);
      return () => {
        const index = manifests.indexOf(manifest);
        if (index >= 0) {
          manifests.splice(index, 1);
        }
      };
    });

    //==========================================================
    //  2. 将 manifest.listens 自动同步登记至事件绑定表
    //==========================================================
    for (const listenSpec of manifest.listens) {
      this.recordEventBinding({
        event: listenSpec.event,        /** 监听的事件名称 */
        module: manifest.name,          /** 所属插件名称 */
        handler: listenSpec.handler,    /** 响应方法名称 */
      });
    }
    return true;
  }

  /**
   * 查询全部已挂载插件的能力声明（含 emits / listens / exports）。
   * 调用方：由 src/Bus.ts（运行时导出校验）与 src/Check_App.ts 自检探针调用。
   * @returns {readonly import('./types/Types.ts').ModuleManifest[]} 当前在线插件能力声明的只读浅拷贝数组。
   */
  listModuleManifests() {
    return [...this.moduleManifests];
  }

  /**
   * 登记某插件对指定事件的响应函数（按三元组幂等去重，随 ctx.effect 卸载自动注销）。
   * 调用方：由 src/Bus.ts（on 注册监听时）与本类 recordModuleManifest 调用。
   * @param {import('./types/Types.ts').EventBinding} binding 事件名、所属插件名与响应函数名。
   */
  recordEventBinding(binding) {
    const exists = this.eventBindings.some(
      (item) => item.event === binding.event && item.module === binding.module && item.handler === binding.handler,
    );
    if (exists) return;

    const bindings = this.eventBindings;  // 供卸载回调捕获登记表引用
    this.ctx.effect(() => {
      bindings.push(binding);
      return () => {
        const index = bindings.indexOf(binding);
        if (index >= 0) {
          bindings.splice(index, 1);
        }
      };
    });
  }

  /**
   * 查询指定事件（或全部事件）上当前挂载的所有插件与响应函数清单。
   * 调用方：由 src/Check_App.ts 及运维诊断接口经 bus.callFn 调用。
   * @param {string} [eventName] 可选事件名过滤（省略则返回全部）。
   * @returns {readonly import('./types/Types.ts').EventBinding[]} 匹配的事件响应绑定列表。
   */
  listEventBindings(eventName) {
    if (eventName !== undefined) {
      return this.eventBindings.filter((entry) => entry.event === eventName);
    }
    return [...this.eventBindings];
  }

  /**
   * 单函数查询当前在线插件状态列表（供外部渠道一次读取）。
   * 调用方：由 ch_web_api/ApiRoutes.js、本类 isPluginOnline 及自检探针调用。
   * @returns {readonly import('./types/Types.ts').PluginStatus[]} 状态为 ok 的已挂载插件记录列表。
   */
  listOnlinePlugins() {
    return this.pluginStatus.filter((entry) => entry.state === 'ok');
  }

  /**
   * 判断指定插件当前是否在线。
   * 调用方：由 ch_web_api/RelayRoutes.js、bots/ChannelInbox.js 等跨插件调用前检测。
   * @param {string} pluginName 目标插件名称（如 'ch_feishu'、'store'）。
   * @returns {boolean} 在线返回 true，否则返回 false。
   */
  isPluginOnline(pluginName) {
    return this.listOnlinePlugins().some((entry) => entry.name === pluginName);
  }

  /**
   * 获取并按需创建运行时子目录（入口拦截 .. 与绝对路径防止目录穿越）。
   * 调用方：由 store、session-store、workspaces、ch_feishu 等插件初始化时经 bus.callFn 调用。
   * @param {string} subDir 相对数据根目录的子目录名。
   * @returns {string} 确保存在的子目录绝对路径。
   */
  getRuntimeDir(subDir) {

    //==========================================================
    //  1. 校验子目录相对路径安全性，拦截越权与盘符穿越
    //==========================================================
    const segments = subDir.split(/[\\/]/u);                         // 按路径分隔符拆分的路径段
    const hasInvalidPrefix = subDir.length === 0 || subDir.startsWith('\\') || /^[A-Za-z]:/u.test(subDir);
    // 拦截空路径、盘符绝对路径与 .. 越权段，杜绝目录穿越逃逸出数据根目录。
    if (hasInvalidPrefix || path.isAbsolute(subDir) || segments.includes('..')) {
      throw new Error(`非法运行时子目录名：${subDir}`);
    }

    //==========================================================
    //  2. 按需递归创建并返回目标子目录绝对路径
    //==========================================================
    const targetDir = path.join(this.root, subDir);                  // 目标运行时子目录绝对路径
    fs.mkdirSync(targetDir, { recursive: true });
    return targetDir;
  }
}
