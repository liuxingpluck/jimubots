/**
 * src8 无损配置读取器：只读加载现有 config.yaml，绝不删改任何尚未使用的配置字段。
 */
import * as fs from 'node:fs';
import * as yaml from 'yaml';
import type { BotConfig, ConfigSnapshot, PluginMountConfig, ProviderConfig, ResolvedModelTarget } from './Types.ts';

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
    const model = readStringField(item, ['model']) || 'mock/echo';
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
 * 解析 YAML 配置文本为无损 ConfigSnapshot（保留 raw 全量键值，不丢弃任何未用字段）。
 * @param yamlText YAML 配置文本。
 * @returns 结构化且保留原始键值的配置快照。
 */
export function parseConfigYaml(yamlText: string): ConfigSnapshot {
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

/**
 * 从磁盘只读加载 config.yaml 并解析为 ConfigSnapshot（绝不修改原文件）。
 * @param configPath config.yaml 完整文件路径。
 * @returns 解析后的配置快照。
 */
export function readConfigFile(configPath: string): ConfigSnapshot {
  const yamlText = fs.readFileSync(configPath, 'utf8');
  return parseConfigYaml(yamlText);
}

/**
 * 依据完整模型标识（格式 `provider/model`，支持嵌套斜杠如 `magpie/workbuddy/deepseek`）解析上游供应商与纯模型名。
 * @param config 当前配置快照。
 * @param fullModel 完整模型标识字符串。
 * @returns 命中的供应商与纯模型名；未找到时返回 undefined。
 */
export function resolveModelTarget(config: ConfigSnapshot, fullModel: string): ResolvedModelTarget | undefined {
  const slashIndex = fullModel.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= fullModel.length - 1) return undefined;

  const providerId = fullModel.slice(0, slashIndex).trim();  //M 第一段作为供应商 ID
  const modelId = fullModel.slice(slashIndex + 1).trim();    //M 剩余部分作为上游模型 ID
  const provider = config.providers[providerId];
  if (provider === undefined) return undefined;

  return {
    provider,      /** 命中的供应商配置 */
    modelId,       /** 上游纯模型名称 */
    fullModel,     /** 原始完整模型标识 */
  };
}
