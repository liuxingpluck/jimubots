/**
 * src8 资源骨架服务（Cordis Service: resources）：
 * 统一负责无损加载 config.yaml、提供供应商/机器人/在线插件与模块清单查询及运行目录管理。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type {
  BotConfig, ConfigSnapshot, EventBinding, ModuleManifest,
  PluginStatus, ResolvedModelTarget,
} from './Types.ts';
import * as configParser from './utils/ConfigParser.ts';

declare module 'cordis' {
  interface Context {
    resources: Resources;  /** 资源骨架服务实例 */
  }
  interface Events {
    'resources/config-reloaded'(config: ConfigSnapshot): void;  /** 配置重载完成通知事件 */
  }
}

/** Resources 插件初始化参数。 */
export interface ResourcesConfig {
  readonly dir: string;            /** 数据根目录路径 */
  readonly configPath?: string;    /** 可选显式指定 config.yaml 路径（优先于 dir/config.yaml） */
  readonly configYaml?: string;    /** 可选内联 YAML 文本（优先于磁盘文件） */
}

/** 数据根目录下主配置文件默认文件名。 */
const CONFIG_FILE_NAME = 'config.yaml';

/** Cordis 资源服务：直读 config.yaml、提供供应商/机器人/在线插件与模块清单查询及运行目录管理。 */
export class Resources extends cordis.Service {
  /** 模块自声明能力清单：声明配置广播事件与全部允许外部调用的成员白名单。 */
  static readonly manifest: ModuleManifest = {
    name: 'resources',                                                           /** 模块唯一名称 */
    serviceKey: 'resources',                                                     /** 挂载到 Cordis 上下文的服务键名 */
    summary: '无损加载 config.yaml，提供配置解析、目录管理与模块/事件清单查询',  /** 模块核心职责 */
    inject: [],                                                                  /** 无前置依赖服务 */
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

  readonly root: string;                              /** 数据根目录绝对路径 */
  readonly configPath: string;                        /** config.yaml 完整磁盘路径 */
  config: ConfigSnapshot;                             /** 当前只读加载的配置快照 */
  readonly pluginStatus: PluginStatus[] = [];         /** 已挂载插件状态表 */
  readonly eventBindings: EventBinding[] = [];        /** 事件 → 响应模块/函数登记表 */
  readonly moduleManifests: ModuleManifest[] = [];    /** 已挂载模块自声明能力清单表 */

  /**
   * 初始化资源骨架服务：无损加载配置、安装边界防火墙并自登记模块能力清单。
   * @param ctx Cordis 上下文句柄。
   * @param options 数据目录与可选配置路径参数。
   */
  constructor(ctx: cordis.Context, options: ResourcesConfig) {
    super(ctx, 'resources');
    this.root = path.resolve(options.dir);
    let resolvedConfigPath = path.join(this.root, CONFIG_FILE_NAME);
    if (options.configPath !== undefined) {
      resolvedConfigPath = path.resolve(options.configPath);
    }
    this.configPath = resolvedConfigPath;
    this.config = configParser.loadInitialConfig({
      configPath: this.configPath,      /** 磁盘 config.yaml 路径 */
      configYaml: options.configYaml,   /** 可选内联 YAML 文本 */
    });
    this.recordModuleManifest(Resources.manifest);
  }

  /**
   * 从磁盘重新读取 config.yaml 并广播 resources/config-reloaded 事件通知插件刷新。
   * @returns 最新解析的配置快照。
   */
  reloadConfig(): ConfigSnapshot {
    const nextConfig = configParser.parseConfigYaml(fs.readFileSync(this.configPath, 'utf8'));
    this.config = nextConfig;
    this.ctx.emit('resources/config-reloaded', nextConfig);
    return nextConfig;
  }

  /**
   * 按完整模型标识（格式 `provider/model`，支持嵌套斜杠）解析上游供应商配置与纯模型名。
   * @param fullModel 完整模型标识字符串。
   * @returns 命中的供应商与纯模型名；未找到时返回 undefined。
   */
  resolveModel(fullModel: string): ResolvedModelTarget | undefined {
    const slashIndex = fullModel.indexOf('/');
    //G 必须包含有效 provider/model 分隔斜杠，缺失前缀或模型名直接返回未命中。
    if (slashIndex <= 0 || slashIndex >= fullModel.length - 1) return undefined;

    const providerId = fullModel.slice(0, slashIndex).trim();  //M 第一段作为供应商 ID
    const modelId = fullModel.slice(slashIndex + 1).trim();    //M 剩余部分作为上游模型名
    const provider = this.config.providers[providerId];
    //G 配置中不存在对应供应商时返回 undefined，由上游调用方显式报错。
    if (provider === undefined) return undefined;

    return {
      provider,    /** 命中的供应商配置 */
      modelId,     /** 上游纯模型名称 */
      fullModel,   /** 原始完整模型标识 */
    };
  }

  /**
   * 按 ID 或显示名定位机器人配置（省略时默认取第一个机器人）。
   * @param botId 可选机器人 ID 或显示名。
   * @returns 命中的 BotConfig 或 undefined。
   */
  pickBot(botId?: string): BotConfig | undefined {
    if (botId !== undefined) {
      return this.config.bots.find((bot) => bot.id === botId || bot.name === botId);
    }
    return this.config.bots[0];
  }

  /**
   * 登记已挂载插件的在线或失败状态（同名插件覆盖原记录，防止重复堆积）。
   * @param status 插件挂载状态记录。
   */
  recordPluginStatus(status: PluginStatus): void {
    const existingIndex = this.pluginStatus.findIndex((entry) => entry.name === status.name);
    if (existingIndex >= 0) {
      this.pluginStatus[existingIndex] = status;
      return;
    }
    this.pluginStatus.push(status);
  }

  /**
   * 登记模块自声明能力清单（按模块名幂等去重，并随调用方 ctx.effect 卸载自动注销）。
   * @param manifest 模块自声明能力清单。
   * @returns 首次登记成功返回 true；已存在同名清单返回 false。
   */
  recordModuleManifest(manifest: ModuleManifest): boolean {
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
        event: listenSpec.event,      /** 监听的事件名称 */
        module: manifest.name,        /** 所属模块名称 */
        handler: listenSpec.handler,  /** 响应方法名称 */
      });
    }
    return true;
  }

  /**
   * 查询全部已挂载模块的自声明能力清单（含 emits / listens / exports）。
   * @returns 当前在线模块能力清单的只读浅拷贝数组。
   */
  listModuleManifests(): readonly ModuleManifest[] {
    return [...this.moduleManifests];
  }

  /**
   * 登记某模块对指定事件的响应函数（随调用方 ctx.effect 卸载自动注销）。
   * @param binding 事件名、所属模块名与响应函数名。
   */
  recordEventBinding(binding: EventBinding): void {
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
   * @param eventName 可选事件名过滤（省略则返回全部）。
   * @returns 匹配的事件响应绑定列表。
   */
  listEventBindings(eventName?: string): readonly EventBinding[] {
    if (eventName !== undefined) {
      return this.eventBindings.filter((entry) => entry.event === eventName);
    }
    return [...this.eventBindings];
  }

  /**
   * 单函数查询当前在线插件状态列表（供外部渠道一次读取）。
   * @returns 状态为 ok 的已挂载插件记录列表。
   */
  listOnlinePlugins(): readonly PluginStatus[] {
    return this.pluginStatus.filter((entry) => entry.state === 'ok');
  }

  /**
   * 获取并按需创建运行时子目录（入口拦截 .. 与绝对路径防止目录穿越）。
   * @param subDir 相对数据根目录的子目录名。
   * @returns 确保存在的子目录绝对路径。
   */
  getRuntimeDir(subDir: string): string {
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
