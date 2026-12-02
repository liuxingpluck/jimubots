/**
 * src8 资源骨架服务（Cordis Service: resources）：
 * 统一负责无损读取 config.yaml（不删改未用字段）、解析供应商/机器人配置、管理运行目录与在线插件表。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as yaml from 'yaml';
import * as contractMod from './Contract.ts';
import type {
  BotConfig, ConfigSnapshot, EventBinding, ModuleManifest,
  PluginMountConfig, PluginStatus, ProviderConfig, ResolvedModelTarget,
} from './Types.ts';

declare module 'cordis' {
  interface Context {
    resources: Resources;  /** 资源骨架服务实例 */
  }
  interface Events {
    'config/reloaded'(config: ConfigSnapshot): void;  /** 配置重载完成通知事件 */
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

/** 防止原型链污染的保留键名集合。 */
const RESERVED_PROTO_KEYS = new Set<string>([
  '__proto__',      /** 阻止写入原型链指针 */
  'constructor',    /** 阻止覆盖构造函数引用 */
  'prototype',      /** 阻止污染对象原型属性 */
]);

/**
 * 判断未知值是否为普通键值对象（排除 null 与数组）。
 * @param value 待检测的未知值。
 * @returns 为普通对象时返回 true。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 安全读取字符串字段（支持多别名兼容蛇形与驼峰，未命中返回空串）。
 * @param record 原始配置对象。
 * @param keys 按优先级排列的候选字段名列表。
 * @returns 去除首尾空白后的字符串。
 */
function readStringField(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const rawValue = record[key];
    if (typeof rawValue === 'string' && rawValue.trim().length > 0) return rawValue.trim();
  }
  return '';
}

/**
 * 从未知数组字段中提取非空字符串列表（忽略非字符串或空白项）。
 * @param rawList 原始字段值。
 * @returns 规整后的非空字符串数组。
 */
function readStringList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];

  const items: string[] = [];  //M 过滤后的有效字符串集合
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      items.push(item.trim());
    }
  }
  return items;
}

/**
 * 从原始 config.yaml 对象中提取 providers 供应商配置表。
 * @param rawProviders 原始 providers 字段。
 * @returns 规整后的供应商映射表。
 */
function parseProviders(rawProviders: unknown): Record<string, ProviderConfig> {
  if (!isPlainRecord(rawProviders)) return {};

  const providers: Record<string, ProviderConfig> = {};  //M 供应商 ID → 规范配置映射
  for (const [rawId, entry] of Object.entries(rawProviders)) {
    const providerId = rawId.trim();
    //G 忽略空 ID、原型污染保留键及非对象供应商项，防止配置污染对象原型。
    if (providerId.length === 0 || RESERVED_PROTO_KEYS.has(providerId) || !isPlainRecord(entry)) {
      continue;
    }
    providers[providerId] = {
      id: providerId,                                                  /** 供应商唯一 ID */
      api: readStringField(entry, ['api']) || 'openai-completions',    /** 协议标识 */
      baseUrl: readStringField(entry, ['base_url', 'baseUrl']),        /** 上游 API 根地址 */
      apiKey: readStringField(entry, ['api_key', 'apiKey']),           /** 上游访问密钥 */
      models: readStringList(entry.models),                            /** 模型清单 */
      proxy: readStringField(entry, ['proxy']) || undefined,           /** 可选代理策略 */
    };
  }
  return providers;
}

/**
 * 从原始 config.yaml 对象中提取 bots 机器人配置数组。
 * @param rawBots 原始 bots 字段。
 * @returns 规整后的机器人配置清单。
 */
function parseBots(rawBots: unknown): BotConfig[] {
  if (!Array.isArray(rawBots)) return [];

  const bots: BotConfig[] = [];  //M 已解析的机器人清单
  for (const item of rawBots) {
    if (!isPlainRecord(item)) { continue; }
    const botName = readStringField(item, ['name', 'id']);
    if (botName.length === 0) { continue; }
    const fallbackModels = readStringList(item.fallbackModels ?? item.fallback_models);
    let resolvedFallbacks: readonly string[] | undefined;
    if (fallbackModels.length > 0) { resolvedFallbacks = fallbackModels; }
    bots.push({
      id: readStringField(item, ['id']) || botName,                            /** 机器人配置唯一 ID */
      name: botName,                                                           /** 机器人显示名称 */
      model: readStringField(item, ['model']),                                 /** 默认使用的模型标识 */
      fallbackModels: resolvedFallbacks,                                       /** 可选备用模型链 */
      systemPrompt: readStringField(item, ['systemPrompt', 'system_prompt']),  /** 机器人专属系统提示词 */
      workspace: readStringField(item, ['workspace']) || 'default',            /** 默认工作区名 */
    });
  }
  return bots;
}

/**
 * 从原始 config.yaml 对象中提取 plugins 插件挂载声明列表。
 * @param rawPlugins 原始 plugins 字段。
 * @returns 规整后的插件挂载项列表。
 */
function parsePlugins(rawPlugins: unknown): PluginMountConfig[] {
  if (!Array.isArray(rawPlugins)) return [];

  const plugins: PluginMountConfig[] = [];  //M 插件挂载配置清单
  for (const item of rawPlugins) {
    //M 支持纯字符串简写（视为无参插件）与带 config 字段的对象完整声明两种格式。
    if (typeof item === 'string' && item.trim().length > 0) {
      plugins.push({ name: item.trim(), config: {} });
      continue;
    }
    if (!isPlainRecord(item)) { continue; }
    const name = readStringField(item, ['name']);
    if (name.length === 0) { continue; }
    let pluginConfig: Record<string, unknown> = {};
    if (isPlainRecord(item.config)) { pluginConfig = item.config; }
    plugins.push({ name, config: pluginConfig });
  }
  return plugins;
}

/**
 * 将 YAML 文本无损解析为 ConfigSnapshot（保留 raw 全量键值，不丢弃任何未用字段）。
 * @param yamlText YAML 配置文本。
 * @returns 结构化且保留原始键值的配置快照。
 */
function parseConfigYaml(yamlText: string): ConfigSnapshot {
  const parsed: unknown = yaml.parse(yamlText);
  let rawRecord: Record<string, unknown> = {};
  if (isPlainRecord(parsed)) { rawRecord = parsed; }
  return {
    providers: parseProviders(rawRecord.providers),    /** 上游模型供应商映射表 */
    bots: parseBots(rawRecord.bots),                   /** 机器人配置清单 */
    plugins: parsePlugins(rawRecord.plugins),          /** 插件挂载清单 */
    raw: rawRecord,                                    /** 原始完整配置键值 */
  };
}

/**
 * 按优先级加载初始配置快照：内联 YAML > 磁盘 config.yaml > 空配置。
 * @param options Resources 启动选项。
 * @param configPath 已解析的 config.yaml 完整路径。
 * @returns 初始只读配置快照。
 */
function loadInitialConfig(options: ResourcesConfig, configPath: string): ConfigSnapshot {
  //M 优先级 1：显式注入的内联 YAML 文本。
  if (options.configYaml !== undefined) return parseConfigYaml(options.configYaml);

  //M 优先级 2：直接从磁盘无损读取 config.yaml。
  if (fs.existsSync(configPath)) return parseConfigYaml(fs.readFileSync(configPath, 'utf8'));

  //G 优先级 3：尚无配置文件时回落为空配置快照。
  return parseConfigYaml('');
}

/** Cordis 资源服务：直读 config.yaml、提供供应商/机器人/在线插件与模块清单查询及运行目录管理。 */
export class Resources extends cordis.Service {
  /** 模块自声明能力清单：声明配置广播事件与全部允许外部调用的成员白名单。 */
  static readonly manifest: ModuleManifest = {
    name: 'resources',                                    /** 模块唯一名称 */
    serviceKey: 'resources',                              /** 挂载到 Cordis 上下文的服务键名 */
    summary: '无损加载 config.yaml，提供配置解析、目录管理与模块/事件清单查询',    /** 模块核心职责 */
    inject: [],                                           /** 无前置依赖服务 */
    emits: [
      { event: 'config/reloaded', mode: 'emit', description: '磁盘配置重载完成后广播最新配置快照' },
    ],                                                    /** 发出事件清单 */
    listens: [],                                          /** 监听事件清单 */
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
    ],                                                    /** 对外服务成员白名单 */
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
    this.config = loadInitialConfig(options, this.configPath);
    contractMod.installServiceBoundary(ctx, this, Resources.manifest);
    contractMod.registerModuleManifest(this, Resources.manifest);
  }

  /**
   * 从磁盘重新读取 config.yaml 并广播 config/reloaded 事件通知插件刷新。
   * @returns 最新解析的配置快照。
   */
  reloadConfig(): ConfigSnapshot {
    const nextConfig = parseConfigYaml(fs.readFileSync(this.configPath, 'utf8'));
    this.config = nextConfig;
    this.ctx.emit('config/reloaded', nextConfig);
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
        if (index >= 0) { manifests.splice(index, 1); }
      };
    });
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
        if (index >= 0) { bindings.splice(index, 1); }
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
