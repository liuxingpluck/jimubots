// @ts-check
/**
 * 积木 AI config.yaml 无损解析工具集：
 * 仅负责将原始 YAML 文本解析为结构化快照并完整保留 raw 字典，不执行任何落盘写入。
 */
import * as fs from 'node:fs';
import * as yaml from 'yaml';
import * as recordUtils from './RecordUtils.js';

/**
 * 从原始 config.yaml 对象中提取 providers 供应商配置表。
 * @param {unknown} rawProviders 原始 providers 字段。
 * @returns {Record<string, import('../Types.ts').ProviderConfig>} 规整后的供应商映射表。
 */
export function parseProviders(rawProviders) {
  if (!recordUtils.isPlainObject(rawProviders)) return {};

  /** @type {Record<string, import('../Types.ts').ProviderConfig>} */
  const providers = {};
  for (const [rawId, entry] of Object.entries(rawProviders)) {
    const providerId = rawId.trim();
    // 忽略空 ID、原型污染保留键及非对象供应商项，防止配置污染对象原型。
    if (
      providerId.length === 0
      || recordUtils.RESERVED_PROTO_KEYS.has(providerId)
      || !recordUtils.isPlainObject(entry)
    ) {
      continue;
    }
    let apiType = recordUtils.readStringField({ record: entry, keys: ['api'] });
    if (apiType.length === 0) {
      apiType = 'openai-completions';
    }
    let proxyUrl;
    const rawProxy = recordUtils.readStringField({ record: entry, keys: ['proxy'] });
    if (rawProxy.length > 0) {
      proxyUrl = rawProxy;
    }
    let timeoutMs;
    let rawTimeout = entry.timeout_ms;
    if (rawTimeout === undefined) {
      rawTimeout = entry.timeoutMs;
    }
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      timeoutMs = Math.floor(rawTimeout);
    }
    providers[providerId] = {
      id: providerId,                                                                 /** 供应商唯一 ID */
      api: apiType,                                                                   /** 协议标识 */
      baseUrl: recordUtils.readStringField({ record: entry, keys: ['base_url', 'baseUrl'] }),
      apiKey: recordUtils.readStringField({ record: entry, keys: ['api_key', 'apiKey'] }),
      models: recordUtils.readStringList(entry.models),                               /** 模型清单 */
      proxy: proxyUrl,                                                                /** 可选代理策略 */
      timeout_ms: timeoutMs,                                                          /** 可选单次请求超时毫秒数 */
    };
  }
  return providers;
}

/**
 * 从原始 config.yaml 对象中提取 bots 机器人配置数组。
 * @param {unknown} rawBots 原始 bots 字段。
 * @returns {import('../Types.ts').BotConfig[]} 规整后的机器人配置清单。
 */
export function parseBots(rawBots) {
  if (!Array.isArray(rawBots)) return [];

  /** @type {import('../Types.ts').BotConfig[]} */
  const bots = [];
  for (const item of rawBots) {
    if (!recordUtils.isPlainObject(item)) {
      continue;
    }
    const botName = recordUtils.readStringField({ record: item, keys: ['name', 'id'] });
    if (botName.length === 0) {
      continue;
    }
    let rawFallbackField = item.fallbackModels;
    if (rawFallbackField === undefined) {
      rawFallbackField = item.fallback_models;
    }
    const fallbackModels = recordUtils.readStringList(rawFallbackField);
    /** @type {readonly string[] | undefined} */
    let resolvedFallbacks;
    if (fallbackModels.length > 0) {
      resolvedFallbacks = fallbackModels;
    }
    let botId = recordUtils.readStringField({ record: item, keys: ['id'] });
    if (botId.length === 0) {
      botId = botName;
    }
    let workspace = recordUtils.readStringField({ record: item, keys: ['workspace'] });
    if (workspace.length === 0) {
      workspace = 'default';
    }
    bots.push({
      id: botId,                                                                                  /** 机器人配置唯一 ID */
      name: botName,                                                                              /** 机器人显示名称 */
      model: recordUtils.readStringField({ record: item, keys: ['model'] }),                      /** 默认模型标识 */
      fallbackModels: resolvedFallbacks,                                                          /** 可选备用模型链 */
      systemPrompt: recordUtils.readStringField({ record: item, keys: ['systemPrompt', 'system_prompt'] }),
      workspace,                                                                                  /** 默认工作区名 */
    });
  }
  return bots;
}

/**
 * 从原始 config.yaml 对象中提取 plugins 插件挂载声明列表。
 * @param {unknown} rawPlugins 原始 plugins 字段。
 * @returns {import('../Types.ts').PluginMountConfig[]} 规整后的插件挂载项列表。
 */
export function parsePlugins(rawPlugins) {
  if (!Array.isArray(rawPlugins)) return [];

  /** @type {import('../Types.ts').PluginMountConfig[]} */
  const plugins = [];
  for (const item of rawPlugins) {
    // 支持纯字符串简写（视为无参插件）与带 config 字段的对象完整声明两种格式。
    if (typeof item === 'string' && item.trim().length > 0) {
      plugins.push({ name: item.trim(), config: {} });
      continue;
    }
    if (!recordUtils.isPlainObject(item)) {
      continue;
    }
    const name = recordUtils.readStringField({ record: item, keys: ['name'] });
    if (name.length === 0) {
      continue;
    }
    /** @type {Record<string, unknown>} */
    let pluginConfig = {};
    if (recordUtils.isPlainObject(item.config)) {
      pluginConfig = item.config;
    }
    plugins.push({ name, config: pluginConfig });
  }
  return plugins;
}

/**
 * 从原始 config.yaml 对象中提取 channels 渠道配置字典（保留 channels.feishu 等渠道字段并过滤原型保留键）。
 * @param {unknown} rawChannels 原始 channels 字段。
 * @returns {Record<string, unknown>} 规整后的渠道配置字典。
 */
export function parseChannels(rawChannels) {
  if (!recordUtils.isPlainObject(rawChannels)) return {};

  /** @type {Record<string, unknown>} */
  const channels = {};
  for (const [rawName, rawVal] of Object.entries(rawChannels)) {
    const channelName = rawName.trim();
    if (channelName.length === 0 || recordUtils.RESERVED_PROTO_KEYS.has(channelName)) {
      continue;
    }
    channels[channelName] = rawVal;
  }
  return channels;
}

/**
 * 从原始 config.yaml 对象中提取 dev 本地开发配置（含可选 editor_path）。
 * @param {unknown} rawDev 原始 dev 字段。
 * @returns {import('../Types.ts').DevConfig} 规整后的开发配置对象。
 */
export function parseDevConfig(rawDev) {
  if (!recordUtils.isPlainObject(rawDev)) return { editorPath: '' };

  const editorPath = recordUtils.readStringField({
    record: rawDev,
    keys: ['editor_path', 'editorPath'],
  });
  return { editorPath };
}

/**
 * 将 YAML 文本无损解析为 ConfigSnapshot（保留 raw 全量键值，不丢弃任何未用字段）。
 * @param {string} yamlText YAML 配置文本。
 * @returns {import('../Types.ts').ConfigSnapshot} 结构化且保留原始键值的配置快照。
 */
export function parseConfigYaml(yamlText) {
  /** @type {unknown} */
  const parsed = yaml.parse(yamlText);
  const rawRecord = recordUtils.toPlainObject(parsed);
  return {
    providers: parseProviders(rawRecord.providers),    /** 上游模型供应商映射表 */
    bots: parseBots(rawRecord.bots),                   /** 机器人配置清单 */
    plugins: parsePlugins(rawRecord.plugins),          /** 插件挂载清单 */
    channels: parseChannels(rawRecord.channels),       /** 渠道配置字典（含 channels.feishu） */
    dev: parseDevConfig(rawRecord.dev),                /** 本地开发与编辑器配置 */
    raw: rawRecord,                                    /** 原始完整配置键值 */
  };
}

/**
 * 按优先级加载初始配置快照：内联 YAML > 磁盘 config.yaml > 空配置。
 * 建议英文：loadInitialConfig
 * @param {{ readonly configPath: string, readonly configYaml?: string }} input 磁盘路径与可选内联 YAML 参数。
 * @returns {import('../Types.ts').ConfigSnapshot} 初始只读配置快照。
 */
export function 加载初始配置(input) {
  // 优先级 1：显式注入的内联 YAML 文本。
  if (input.configYaml !== undefined) return parseConfigYaml(input.configYaml);

  // 优先级 2：直接从磁盘无损读取 config.yaml。
  if (fs.existsSync(input.configPath)) {
    return parseConfigYaml(fs.readFileSync(input.configPath, 'utf8'));
  }

  // 优先级 3：尚无配置文件时回落为空配置快照。
  return parseConfigYaml('');
}
