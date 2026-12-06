// @ts-check
/**
 * 积木 AI config.yaml 无损解析工具集：
 * 仅负责将原始 YAML 文本解析为结构化快照并完整保留 raw 字典，不执行任何落盘写入。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as yaml from 'yaml';
import * as recordUtils from './RecordUtils.js';

/** 当前配置文件解析工具所在目录绝对路径。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 无法从构建常量或磁盘 package.json 读取版本号时的安全兜底版本号。 */
const FALLBACK_APP_VERSION = '0.8.103';

/** 合法 HTTP 监听主机字符串校验正则（拒绝空白字符、斜杠、查询符、锚点与空字节）。 */
const SAFE_LISTEN_HOST_RE = /^[^\s/?#\0]+$/u;

/**
 * 从原始 config.yaml 对象中提取 providers 供应商配置表。
 * 调用方：由本文件 parseConfigYaml 在解析全局配置快照时调用。
 * @param {unknown} rawProviders 原始 providers 字段。
 * @returns {Record<string, import('../types/Types.ts').ProviderConfig>} 规整后的供应商映射表。
 */
export function parseProviders(rawProviders) {
  if (!recordUtils.isPlainObject(rawProviders)) return {};

  /** 规整后的供应商配置映射表 @type {Record<string, import('../types/Types.ts').ProviderConfig>} */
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
 * 从单个机器人原始配置对象中提取可选 webhooks 回调列表。
 * @param {unknown} rawWebhooks 原始 webhooks 字段。
 * @returns {import('../types/Types.ts').BotWebhookConfig[] | undefined} 规整后的 Webhook 数组或 undefined。
 */
function parseBotWebhooks(rawWebhooks) {
  if (!Array.isArray(rawWebhooks)) return undefined;

  /** 规整后的 Webhook 配置项数组 @type {import('../types/Types.ts').BotWebhookConfig[]} */
  const list = [];
  for (const item of rawWebhooks) {
    if (!recordUtils.isPlainObject(item)) {
      continue;
    }
    const name = recordUtils.readStringField({ record: item, keys: ['name'] });
    const url = recordUtils.readStringField({ record: item, keys: ['url'] });
    if (name.length === 0 || url.length === 0) {
      continue;
    }
    let id = recordUtils.readStringField({ record: item, keys: ['id'] });
    if (id.length === 0) {
      id = `wh_${String(list.length + 1)}`;
    }
    let enabled = true;                                                        // Webhook 默认启用状态
    if (typeof item.enabled === 'boolean') {
      enabled = item.enabled;
    }
    list.push({ id, name, url, enabled });
  }
  return list;
}

/**
 * 从原始 config.yaml 对象中提取 bots 机器人配置数组。
 * 调用方：由本文件 parseConfigYaml 在解析全局配置快照时调用。
 * @param {unknown} rawBots 原始 bots 字段。
 * @returns {import('../types/Types.ts').BotConfig[]} 规整后的机器人配置清单。
 */
export function parseBots(rawBots) {
  if (!Array.isArray(rawBots)) return [];

  /** 规整后的机器人配置数组 @type {import('../types/Types.ts').BotConfig[]} */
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
    /** 规整后的备用模型列表（无备用模型时为 undefined） @type {readonly string[] | undefined} */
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
    const rawRelayWorker = recordUtils.readStringField({
      record: item,
      keys: ['relayWorker', 'relay_worker', 'externalWorker', 'external_worker'],
    });                                                                        // 可选外置中继工作节点原始值
    /** 绑定的外置中继工作节点标识（未配置时为 undefined） @type {string | undefined} */
    let relayWorker;
    if (rawRelayWorker.length > 0) {
      relayWorker = rawRelayWorker;
    }
    const webhooks = parseBotWebhooks(item.webhooks);
    bots.push({
      id: botId,                                                                                  /** 机器人配置唯一 ID */
      name: botName,                                                                              /** 机器人显示名称 */
      model: recordUtils.readStringField({ record: item, keys: ['model'] }),                      /** 默认模型标识 */
      fallbackModels: resolvedFallbacks,                                                          /** 可选备用模型链 */
      systemPrompt: recordUtils.readStringField({ record: item, keys: ['systemPrompt', 'system_prompt'] }),
      workspace,                                                                                  /** 默认工作区名 */
      relayWorker,                                                                                /** 可选外置中继工作节点 */
      webhooks,                                                                                   /** 可选 Webhook 配置列表 */
    });
  }
  return bots;
}

/**
 * 从原始 config.yaml 对象中提取 channels 渠道配置字典（保留 channels.feishu 等渠道字段并过滤原型保留键）。
 * 调用方：由本文件 parseConfigYaml 在解析全局配置快照时调用。
 * @param {unknown} rawChannels 原始 channels 字段。
 * @returns {Record<string, unknown>} 规整后的渠道配置字典。
 */
export function parseChannels(rawChannels) {
  if (!recordUtils.isPlainObject(rawChannels)) return {};

  /** 过滤原型保留键后的渠道配置字典 @type {Record<string, unknown>} */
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
 * 从原始 config.yaml 对象中提取 dev 本地开发配置（含可选 editor_path 与 source_dir）。
 * 调用方：由本文件 parseConfigYaml 在解析全局配置快照时调用。
 * @param {unknown} rawDev 原始 dev 字段。
 * @returns {import('../types/Types.ts').DevConfig} 规整后的开发配置对象。
 */
export function parseDevConfig(rawDev) {
  if (!recordUtils.isPlainObject(rawDev)) return { editorPath: '', sourceDir: '' };

  const editorPath = recordUtils.readStringField({
    record: rawDev,
    keys: ['editor_path', 'editorPath'],
  });
  const sourceDir = recordUtils.readStringField({
    record: rawDev,
    keys: ['source_dir', 'sourceDir'],
  });
  return { editorPath, sourceDir };
}

/**
 * 将 YAML 文本无损解析为 ConfigSnapshot（保留 raw 全量键值，不丢弃任何未用字段）。
 * 调用方：由 src/Resources.js（reloadConfig）及本文件 加载初始配置 调用。
 * @param {string} yamlText YAML 配置文本。
 * @returns {import('../types/Types.ts').ConfigSnapshot} 结构化且保留原始键值的配置快照。
 */
export function parseConfigYaml(yamlText) {
  /** YAML 反序列化后的未知根值 @type {unknown} */
  const parsed = yaml.parse(yamlText);
  const rawRecord = recordUtils.toPlainObject(parsed);
  return {
    providers: parseProviders(rawRecord.providers),    /** 上游模型供应商映射表 */
    bots: parseBots(rawRecord.bots),                   /** 机器人配置清单 */
    channels: parseChannels(rawRecord.channels),       /** 渠道配置字典（含 channels.feishu） */
    dev: parseDevConfig(rawRecord.dev),                /** 本地开发与编辑器配置 */
    raw: rawRecord,                                    /** 原始完整配置键值 */
  };
}

/**
 * 读取应用语义化版本号（优先读取编译期注入常量，其次读取仓根 package.json，最后回退安全默认值）。
 * 调用方：由 src/Serve.js（formatServeVersionLine）与 ch_web_api/Index.js 调用。
 * @returns {string} 语义化版本号字符串。
 */
export function readPackageVersion() {
  const injectedVersion = process.env.JIMUBOTS_PKG_VERSION;                    // 编译期通过 define 注入的应用版本号
  if (typeof injectedVersion === 'string' && injectedVersion.trim().length > 0) {
    return injectedVersion.trim();
  }

  const candidates = [
    path.resolve(MODULE_DIR, '..', '..', 'package.json'),
    path.resolve(path.dirname(process.execPath), 'package.json'),
    path.resolve(path.dirname(process.execPath), '..', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    if (!fs.existsSync(pkgPath)) {
      continue;
    }
    try {
      const parsed = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(pkgPath, 'utf8')));
      const rawVer = recordUtils.readStringField({ record: parsed, keys: ['version'] });
      if (parsed.name === 'jimubots' && rawVer.length > 0) {
        return rawVer;
      }
    } catch {
      continue;
    }
  }
  return FALLBACK_APP_VERSION;
}

/**
 * 从磁盘 config.yaml 安全读取可选 `server.host` 监听主机地址（缺失、为空或格式非法时返回 undefined）。
 * 调用方：由 src/Serve.js 的 runServe 在命令行未显式传入 `--host` 时调用。
 * @param {string} configPath 磁盘 config.yaml 完整路径。
 * @returns {string | undefined} 合法非空监听主机字符串或 undefined。
 */
export function readServerHostFromConfig(configPath) {
  try {
    if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
      return undefined;
    }

    const yamlText = fs.readFileSync(configPath, 'utf8');                      // 磁盘配置文件原始内容
    /** YAML 反序列化后的未知根值 @type {unknown} */
    const parsed = yaml.parse(yamlText);
    const rawRecord = recordUtils.toPlainObject(parsed);                       // 规整后的配置根对象
    const serverObj = recordUtils.toPlainObject(rawRecord.server);             // server 配置段落对象
    const rawHost = recordUtils.readStringField({ record: serverObj, keys: ['host'] });
    if (rawHost.length === 0 || !SAFE_LISTEN_HOST_RE.test(rawHost)) {
      return undefined;
    }
    return rawHost;
  } catch {
    return undefined;
  }
}
