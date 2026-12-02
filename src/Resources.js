// @ts-check
/**
 * 积木 AI 资源骨架服务（Cordis Service: resources）：
 * 统一负责无损加载 config.yaml、提供供应商/机器人/在线插件与模块清单查询及运行目录管理。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as configParser from './utils/ConfigParser.js';

/** 数据根目录下主配置文件默认文件名。 */
const CONFIG_FILE_NAME = 'config.yaml';

/** Cordis 资源服务：直读 config.yaml、提供供应商/机器人/在线插件与模块清单查询及运行目录管理。 */
export class Resources extends cordis.Service {
  /**
   * 模块自声明能力清单：声明配置广播事件与全部允许外部调用的成员白名单。
   * @type {import('./Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'resources',                                    /** 模块唯一名称 */
    serviceKey: 'resources',                              /** 挂载到 Cordis 上下文的服务键名 */
    summary: '无损加载 config.yaml，提供配置解析、目录管理与模块/事件清单查询',    /** 模块核心职责 */
    inject: [],                                           /** 无前置依赖服务 */
    emits: [
      { event: 'resources/config-reloaded', mode: 'emit', description: '磁盘配置重载完成后广播最新配置快照' },
    ],                                                                           /** 发出事件清单 */
    listens: [],                                                                 /** 监听事件清单 */
    exports: [
      { name: 'root', kind: 'readonly', description: '数据根目录绝对路径' },
      { name: 'configPath', kind: 'readonly', description: 'config.yaml 完整磁盘路径' },
      { name: 'config', kind: 'readonly', description: '当前只读加载的配置快照' },
      { name: 'pluginStatus', kind: 'readonly', description: '已挂载插件状态表' },
      { name: 'eventBindings', kind: 'readonly', description: '事件与响应函数实时登记表' },
      { name: 'moduleManifests', kind: 'readonly', description: '已挂载模块自声明清单表' },
      { name: 'reloadConfig', kind: 'method', description: '重载磁盘 config.yaml 并广播通知' },
      { name: 'resolveModel', kind: 'method', description: '按 provider/model 解析供应商与纯模型名' },
      { name: 'pickBot', kind: 'method', description: '按 ID 或名称定位机器人配置' },
      { name: 'recordPluginStatus', kind: 'method', description: '登记已挂载插件的在线或失败状态' },
      { name: 'recordModuleManifest', kind: 'method', description: '登记模块自声明清单并绑定卸载清理' },
      { name: 'listModuleManifests', kind: 'method', description: '查询全部已挂载模块的自声明清单' },
      { name: 'recordEventBinding', kind: 'method', description: '登记模块对指定事件的响应函数' },
      { name: 'listEventBindings', kind: 'method', description: '查询指定事件或全部事件的响应清单' },
      { name: 'listOnlinePlugins', kind: 'method', description: '单函数查询全部在线插件状态列表' },
      { name: 'getRuntimeDir', kind: 'method', description: '校验并按需创建运行时子目录' },
    ],                                                                           /** 对外服务成员白名单 */
  };

  /**
   * 初始化资源骨架服务：无损加载配置并自登记模块能力清单。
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
    /** @private @readonly @type {import('./Bus.ts').Bus | undefined} */
    this.bus = options.bus;
    /** @readonly @type {string} */
    this.root = path.resolve(options.dir);

    let resolvedConfigPath = path.join(this.root, CONFIG_FILE_NAME);
    if (options.configPath !== undefined) {
      resolvedConfigPath = path.resolve(options.configPath);
    }
    /** @readonly @type {string} */
    this.configPath = resolvedConfigPath;
    /** @type {import('./Types.ts').ConfigSnapshot} */
    this.config = configParser.加载初始配置({
      configPath: this.configPath,       /** 磁盘 config.yaml 路径 */
      configYaml: options.configYaml,    /** 可选内联 YAML 文本 */
    });
    /** @readonly @type {import('./Types.ts').PluginStatus[]} */
    this.pluginStatus = [];
    /** @readonly @type {import('./Types.ts').EventBinding[]} */
    this.eventBindings = [];
    /** @readonly @type {import('./Types.ts').ModuleManifest[]} */
    this.moduleManifests = [];
    this.recordModuleManifest(Resources.manifest);
  }

  /**
   * 从磁盘重新读取 config.yaml 并经总线广播 resources/config-reloaded 事件通知插件刷新。
   * @returns {import('./Types.ts').ConfigSnapshot} 最新解析的配置快照。
   */
  reloadConfig() {
    const nextConfig = configParser.parseConfigYaml(fs.readFileSync(this.configPath, 'utf8'));
    this.config = nextConfig;
    if (this.bus !== undefined) {
      this.bus.emit({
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
   * @param {string} fullModel 完整模型标识字符串。
   * @returns {import('./Types.ts').ResolvedModelTarget | undefined} 命中的供应商与纯模型名；未找到时返回 undefined。
   */
  resolveModel(fullModel) {
    const slashIndex = fullModel.indexOf('/');
    //G 必须包含有效 provider/model 分隔斜杠，缺失前缀或模型名直接返回未命中。
    if (slashIndex <= 0 || slashIndex >= fullModel.length - 1) return undefined;

    const providerId = fullModel.slice(0, slashIndex).trim();    //M 第一段作为供应商 ID
    const modelId = fullModel.slice(slashIndex + 1).trim();      //M 剩余部分作为上游模型名
    const provider = this.config.providers[providerId];
    //G 配置中不存在对应供应商时返回 undefined，由上游调用方显式报错。
    if (provider === undefined) return undefined;

    return {
      provider,     /** 命中的供应商配置 */
      modelId,      /** 上游纯模型名称 */
      fullModel,    /** 原始完整模型标识 */
    };
  }

  /**
   * 按 ID 或显示名定位机器人配置（省略时默认取第一个机器人）。
   * @param {string} [botId] 可选机器人 ID 或显示名。
   * @returns {import('./Types.ts').BotConfig | undefined} 命中的 BotConfig 或 undefined。
   */
  pickBot(botId) {
    if (botId !== undefined) {
      return this.config.bots.find((bot) => bot.id === botId || bot.name === botId);
    }
    return this.config.bots[0];
  }

  /**
   * 登记已挂载插件的在线或失败状态（同名插件覆盖原记录，防止重复堆积）。
   * @param {import('./Types.ts').PluginStatus} status 插件挂载状态记录。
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
   * 登记模块自声明能力清单（按模块名幂等去重，并随调用方 ctx.effect 卸载自动注销）。
   * @param {import('./Types.ts').ModuleManifest} manifest 模块自声明能力清单。
   * @returns {boolean} 首次登记成功返回 true；已存在同名清单返回 false。
   */
  recordModuleManifest(manifest) {
    //G 同名模块清单已存在时幂等返回 false，避免重复挂载产生重复条目。
    if (this.moduleManifests.some((entry) => entry.name === manifest.name)) return false;

    const manifests = this.moduleManifests;  //M 供卸载回调捕获清单数组引用
    this.ctx.effect(() => {
      manifests.push(manifest);
      return () => {
        const index = manifests.indexOf(manifest);
        if (index >= 0) {
          manifests.splice(index, 1);
        }
      };
    });
    //M 自动将 manifest.listens 同步登记到 eventBindings，消除手工重复登记。
    for (const listenSpec of manifest.listens) {
      this.recordEventBinding({
        event: listenSpec.event,        /** 监听的事件名称 */
        module: manifest.name,          /** 所属模块名称 */
        handler: listenSpec.handler,    /** 响应方法名称 */
      });
    }
    return true;
  }

  /**
   * 查询全部已挂载模块的自声明能力清单（含 emits / listens / exports）。
   * @returns {readonly import('./Types.ts').ModuleManifest[]} 当前在线模块能力清单的只读浅拷贝数组。
   */
  listModuleManifests() {
    return [...this.moduleManifests];
  }

  /**
   * 登记某模块对指定事件的响应函数（按三元组幂等去重，随 ctx.effect 卸载自动注销）。
   * @param {import('./Types.ts').EventBinding} binding 事件名、所属模块名与响应函数名。
   */
  recordEventBinding(binding) {
    const exists = this.eventBindings.some(
      (item) => item.event === binding.event && item.module === binding.module && item.handler === binding.handler,
    );
    if (exists) return;

    const bindings = this.eventBindings;  //M 供卸载回调捕获登记表引用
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
   * 查询指定事件（或全部事件）上当前挂载的所有模块与响应函数清单。
   * @param {string} [eventName] 可选事件名过滤（省略则返回全部）。
   * @returns {readonly import('./Types.ts').EventBinding[]} 匹配的事件响应绑定列表。
   */
  listEventBindings(eventName) {
    if (eventName !== undefined) {
      return this.eventBindings.filter((entry) => entry.event === eventName);
    }
    return [...this.eventBindings];
  }

  /**
   * 单函数查询当前在线插件状态列表（供外部渠道一次读取）。
   * @returns {readonly import('./Types.ts').PluginStatus[]} 状态为 ok 的已挂载插件记录列表。
   */
  listOnlinePlugins() {
    return this.pluginStatus.filter((entry) => entry.state === 'ok');
  }

  /**
   * 获取并按需创建运行时子目录（入口拦截 .. 与绝对路径防止目录穿越）。
   * @param {string} subDir 相对数据根目录的子目录名。
   * @returns {string} 确保存在的子目录绝对路径。
   */
  getRuntimeDir(subDir) {
    const segments = subDir.split(/[\\/]/u);
    const hasInvalidPrefix = subDir.length === 0 || subDir.startsWith('\\') || /^[A-Za-z]:/u.test(subDir);
    //G 拦截空路径、盘符绝对路径与 .. 越权段，杜绝目录穿越逃逸出数据根目录。
    if (hasInvalidPrefix || path.isAbsolute(subDir) || segments.includes('..')) {
      throw new Error(`非法运行时子目录名：${subDir}`);
    }
    const targetDir = path.join(this.root, subDir);
    fs.mkdirSync(targetDir, { recursive: true });
    return targetDir;
  }
}
