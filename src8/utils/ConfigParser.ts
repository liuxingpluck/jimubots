/**
 * src8 config.yaml 无损解析工具集：
 * 仅负责将原始 YAML 文本解析为结构化快照并完整保留 raw 字典，不执行任何落盘写入。
 */
import * as fs from 'node:fs';
import * as yaml from 'yaml';
import type { BotConfig, ConfigSnapshot, PluginMountConfig, ProviderConfig } from '../Types.ts';
import * as recordUtils from './RecordUtils.ts';

/** 初始配置加载入参。 */
export interface LoadConfigInput {
  readonly configPath: string;     /** 磁盘 config.yaml 完整路径 */
  readonly configYaml?: string;    /** 可选内联 YAML 文本（优先于磁盘文件） */
}

/**
 * 从原始 config.yaml 对象中提取 providers 供应商配置表。
 * @param rawProviders 原始 providers 字段。
 * @returns 规整后的供应商映射表。
 */
export function parseProviders(rawProviders: unknown): Record<string, ProviderConfig> {
  if (!recordUtils.isPlainRecord(rawProviders)) return {};

  const providers: Record<string, ProviderConfig> = {};  //M 供应商 ID → 规范配置映射
  for (const [rawId, entry] of Object.entries(rawProviders)) {
    const providerId = rawId.trim();
    //G 忽略空 ID、原型污染保留键及非对象供应商项，防止配置污染对象原型。
    if (
      providerId.length === 0
      || recordUtils.RESERVED_PROTO_KEYS.has(providerId)
      || !recordUtils.isPlainRecord(entry)
    ) {
      continue;
    }
    providers[providerId] = {
      id: providerId,                                                              /** 供应商唯一 ID */
      api: recordUtils.readStringField(entry, ['api']) || 'openai-completions',    /** 协议标识 */
      baseUrl: recordUtils.readStringField(entry, ['base_url', 'baseUrl']),        /** 上游 API 根地址 */
      apiKey: recordUtils.readStringField(entry, ['api_key', 'apiKey']),           /** 上游访问密钥 */
      models: recordUtils.readStringList(entry.models),                            /** 模型清单 */
      proxy: recordUtils.readStringField(entry, ['proxy']) || undefined,           /** 可选代理策略 */
    };
  }
  return providers;
}

/**
 * 从原始 config.yaml 对象中提取 bots 机器人配置数组。
 * @param rawBots 原始 bots 字段。
 * @returns 规整后的机器人配置清单。
 */
export function parseBots(rawBots: unknown): BotConfig[] {
  if (!Array.isArray(rawBots)) return [];

  const bots: BotConfig[] = [];  //M 已解析的机器人清单
  for (const item of rawBots) {
    if (!recordUtils.isPlainRecord(item)) {
      continue;
    }
    const botName = recordUtils.readStringField(item, ['name', 'id']);
    if (botName.length === 0) {
      continue;
    }
    const fallbackModels = recordUtils.readStringList(item.fallbackModels ?? item.fallback_models);
    let resolvedFallbacks: readonly string[] | undefined;
    if (fallbackModels.length > 0) {
      resolvedFallbacks = fallbackModels;
    }
    bots.push({
      id: recordUtils.readStringField(item, ['id']) || botName,                            /** 机器人配置唯一 ID */
      name: botName,                                                                       /** 机器人显示名称 */
      model: recordUtils.readStringField(item, ['model']),                                 /** 默认使用的模型标识 */
      fallbackModels: resolvedFallbacks,                                                   /** 可选备用模型链 */
      systemPrompt: recordUtils.readStringField(item, ['systemPrompt', 'system_prompt']),  /** 机器人专属系统提示词 */
      workspace: recordUtils.readStringField(item, ['workspace']) || 'default',            /** 默认工作区名 */
    });
  }
  return bots;
}

/**
 * 从原始 config.yaml 对象中提取 plugins 插件挂载声明列表。
 * @param rawPlugins 原始 plugins 字段。
 * @returns 规整后的插件挂载项列表。
 */
export function parsePlugins(rawPlugins: unknown): PluginMountConfig[] {
  if (!Array.isArray(rawPlugins)) return [];

  const plugins: PluginMountConfig[] = [];  //M 插件挂载配置清单
  for (const item of rawPlugins) {
    //M 支持纯字符串简写（视为无参插件）与带 config 字段的对象完整声明两种格式。
    if (typeof item === 'string' && item.trim().length > 0) {
      plugins.push({ name: item.trim(), config: {} });
      continue;
    }
    if (!recordUtils.isPlainRecord(item)) {
      continue;
    }
    const name = recordUtils.readStringField(item, ['name']);
    if (name.length === 0) {
      continue;
    }
    let pluginConfig: Record<string, unknown> = {};
    if (recordUtils.isPlainRecord(item.config)) {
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
export function parseConfigYaml(yamlText: string): ConfigSnapshot {
  const parsed: unknown = yaml.parse(yamlText);
  const rawRecord = recordUtils.asRecord(parsed);
  return {
    providers: parseProviders(rawRecord.providers),    /** 上游模型供应商映射表 */
    bots: parseBots(rawRecord.bots),                   /** 机器人配置清单 */
    plugins: parsePlugins(rawRecord.plugins),          /** 插件挂载清单 */
    raw: rawRecord,                                    /** 原始完整配置键值 */
  };
}

/**
 * 按优先级加载初始配置快照：内联 YAML > 磁盘 config.yaml > 空配置。
 * @param input 磁盘路径与可选内联 YAML 参数。
 * @returns 初始只读配置快照。
 */
export function loadInitialConfig(input: LoadConfigInput): ConfigSnapshot {
  //M 优先级 1：显式注入的内联 YAML 文本。
  if (input.configYaml !== undefined) return parseConfigYaml(input.configYaml);

  //M 优先级 2：直接从磁盘无损读取 config.yaml。
  if (fs.existsSync(input.configPath)) {
    return parseConfigYaml(fs.readFileSync(input.configPath, 'utf8'));
  }

  //G 优先级 3：尚无配置文件时回落为空配置快照。
  return parseConfigYaml('');
}
