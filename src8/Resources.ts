/**
 * src8 资源骨架服务（Cordis Service: resources）：
 * 统一负责无损读取 config.yaml（不删改未用字段）、解析供应商/机器人配置、管理运行目录与在线插件表。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as yaml from 'yaml';
import type {
  BotConfig,
  ConfigSnapshot,
  EventBinding,
  PluginMountConfig,
  PluginStatus,
  ProviderConfig,
  ResolvedModelTarget,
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
 * 从原始 config.yaml 对象中提取 providers 供应商配置表。
 * @param rawProviders 原始 providers 字段。
 * @returns 规整后的供应商映射表。
 */
function parseProviders(rawProviders: unknown): Record<string, ProviderConfig> {
  if (!isPlainRecord(rawProviders)) return {};

  const providers: Record<string, ProviderConfig> = {};  //M 供应商 ID → 规范配置映射
  for (const [rawId, entry] of Object.entries(rawProviders)) {
    const providerId = rawId.trim();
    if (providerId.length === 0 || RESERVED_PROTO_KEYS.has(providerId) || !isPlainRecord(entry)) {
      continue;
    }
    const api = readStringField(entry, ['api']) || 'openai-completions';
    const baseUrl = readStringField(entry, ['base_url', 'baseUrl']);
    const apiKey = readStringField(entry, ['api_key', 'apiKey']);
    const proxy = readStringField(entry, ['proxy']) || undefined;
    const models: string[] = [];  //M 预声明模型名称清单
    if (Array.isArray(entry.models)) {
      for (const modelItem of entry.models) {
        if (typeof modelItem === 'string' && modelItem.trim().length > 0) {
          models.push(modelItem.trim());
        }
      }
    }
    providers[providerId] = {
      id: providerId,    /** 供应商唯一 ID */
      api,               /** 协议标识 */
      baseUrl,           /** 上游 API 根地址 */
      apiKey,            /** 上游访问密钥 */
      models,            /** 模型清单 */
      proxy,             /** 可选代理策略 */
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
    if (!isPlainRecord(item)) {
      continue;
    }
    const botName = readStringField(item, ['name', 'id']);
    if (botName.length === 0) {
      continue;
    }
    const id = readStringField(item, ['id']) || botName;
    const model = readStringField(item, ['model']);
    const systemPrompt = readStringField(item, ['systemPrompt', 'system_prompt']);
    const workspace = readStringField(item, ['workspace']) || 'default';
    const rawFallbacks = item.fallbackModels ?? item.fallback_models;
    const fallbackModels: string[] = [];  //M 可选备用模型链
    if (Array.isArray(rawFallbacks)) {
      for (const candidate of rawFallbacks) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          fallbackModels.push(candidate.trim());
        }
      }
    }
    let resolvedFallbacks: readonly string[] | undefined;
    if (fallbackModels.length > 0) {
      resolvedFallbacks = fallbackModels;
    }
    bots.push({
      id,                                 /** 机器人配置唯一 ID */
      name: botName,                      /** 机器人显示名称 */
      model,                              /** 默认使用的模型标识 */
      fallbackModels: resolvedFallbacks,  /** 可选备用模型链 */
      systemPrompt,                       /** 机器人专属系统提示词 */
      workspace,                          /** 默认工作区名 */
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
    if (typeof item === 'string' && item.trim().length > 0) {
      plugins.push({ name: item.trim(), config: {} });
      continue;
    }
    if (!isPlainRecord(item)) {
      continue;
    }
    const name = readStringField(item, ['name']);
    if (name.length === 0) {
      continue;
    }
    let pluginConfig: Record<string, unknown> = {};
    if (isPlainRecord(item.config)) {
      pluginConfig = item.config;
    }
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
  if (isPlainRecord(parsed)) {
    rawRecord = parsed;
  }
  return {
    providers: parseProviders(rawRecord.providers),    /** 上游模型供应商映射表 */
    bots: parseBots(rawRecord.bots),                   /** 机器人配置清单 */
    plugins: parsePlugins(rawRecord.plugins),          /** 插件挂载清单 */
    raw: rawRecord,                                    /** 原始完整配置键值 */
  };
}

/** Cordis 资源服务：直读 config.yaml、提供供应商/机器人/在线插件查询及运行目录管理。 */
export class Resources extends cordis.Service {
  readonly root: string;                         /** 数据根目录绝对路径 */
  readonly configPath: string;                   /** config.yaml 完整磁盘路径 */
  config: ConfigSnapshot;                        /** 当前只读加载的配置快照 */
  readonly pluginStatus: PluginStatus[] = [];    /** 已挂载插件状态表 */
  readonly eventBindings: EventBinding[] = [];   /** 事件 → 响应模块/函数登记表 */

  /**
   * 初始化资源骨架服务：直接按优先级加载内联 YAML、磁盘 config.yaml 或空默认配置（绝不改动原文件）。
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

    //M 优先级 1：显式注入的内联 YAML 文本。
    if (options.configYaml !== undefined) {
      this.config = parseConfigYaml(options.configYaml);
      return;
    }

    //M 优先级 2：直接从磁盘无损读取 config.yaml。
    if (fs.existsSync(this.configPath)) {
      this.config = parseConfigYaml(fs.readFileSync(this.configPath, 'utf8'));
      return;
    }

    //G 优先级 3：尚无配置文件时回落为空配置快照。
    this.config = parseConfigYaml('');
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
    if (slashIndex <= 0 || slashIndex >= fullModel.length - 1) return undefined;

    const providerId = fullModel.slice(0, slashIndex).trim();  //M 第一段作为供应商 ID
    const modelId = fullModel.slice(slashIndex + 1).trim();    //M 剩余部分作为上游模型名
    const provider = this.config.providers[providerId];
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
   * 登记某模块对指定事件的响应函数（随调用方 ctx.effect 卸载自动注销，方便随时追踪事件流向）。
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
   * @returns 当前状态为 ok 的在线插件列表。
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
    if (hasInvalidPrefix || path.isAbsolute(subDir) || segments.includes('..')) {
      throw new Error(`非法运行时子目录名：${subDir}`);
    }
    const targetDir = path.join(this.root, subDir);
    fs.mkdirSync(targetDir, { recursive: true });
    return targetDir;
  }
}
