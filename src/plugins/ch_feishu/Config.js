// @ts-check
/**
 * 飞书渠道精简配置解析与密钥脱敏模块（归属 ch_feishu 插件目录）：
 * 支持 enabled、owner_open_ids、allow_all_users、ping_timeout_sec、liveness_check_sec、
 * stale_event_sec 与 apps（enabled/app_id/app_secret/bot_id/allowed_open_ids/allow_all_users），
 * 严禁在日志或状态接口回显 app_secret 明文。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** WS 心跳超时、保活检查与静默重连默认秒数及 appId 脱敏前缀长度。 */
export const DEFAULT_PING_TIMEOUT_SEC = 10;
export const DEFAULT_LIVENESS_CHECK_SEC = 30;
export const DEFAULT_STALE_EVENT_SEC = 0;
const MIN_PING_TIMEOUT_SEC = 1;
const MAX_PING_TIMEOUT_SEC = 300;
const MIN_LIVENESS_CHECK_SEC = 5;
const MAX_LIVENESS_CHECK_SEC = 300;
const MIN_STALE_EVENT_SEC = 10;
const MAX_STALE_EVENT_SEC = 86400;
const APP_ID_PREFIX_CHARS = 6;

/** 匹配行内 Bearer 凭据、sk-* 与敏感键值赋值正则。 */
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;
const SK_KEY_RE = /\bsk-[A-Za-z0-9._-]+\b/gu;
const INLINE_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app_secret|appSecret|encrypt_key|encryptKey|api_key|apiKey|token|secret)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/**
 * 单个飞书应用与渠道总配置结构定义。
 * @typedef {{
 *   readonly enabled: boolean, readonly appId: string, readonly appSecret: string,
 *   readonly botId: string, readonly allowedOpenIds: readonly string[],
 *   readonly allowAllUsers?: boolean,
 * }} FeishuAppConfig
 * @typedef {{
 *   readonly enabled: boolean, readonly ownerOpenIds: readonly string[],
 *   readonly allowAllUsers?: boolean, readonly pingTimeoutSec: number,
 *   readonly livenessCheckSec?: number, readonly staleEventSec?: number,
 *   readonly apps: readonly FeishuAppConfig[],
 * }} FeishuConfig
 */

/**
 * 读取多别名布尔字段。
 * @param {{
 *   readonly rec: Record<string, unknown>, readonly keys: readonly string[], readonly fallback: boolean,
 * }} input 参数。
 * @returns {boolean} 布尔结果。
 */
function readBooleanAliasField(input) {
  for (const key of input.keys) {
    if (typeof input.rec[key] === 'boolean') return input.rec[key];
  }
  return input.fallback;
}

/**
 * 读取并钳位多别名整数配置字段。
 * @param {{
 *   readonly rec: Record<string, unknown>, readonly keys: readonly string[],
 *   readonly fallback: number, readonly min: number, readonly max: number, readonly allowZero?: boolean,
 * }} input 参数。
 * @returns {number} 钳位后的整数秒数。
 */
function readClampedIntField(input) {
  for (const key of input.keys) {
    const val = input.rec[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      const floored = Math.floor(val);
      if (input.allowZero === true && floored <= 0) return 0;

      return Math.min(input.max, Math.max(input.min, floored));
    }
  }
  return input.fallback;
}

/** 读取多别名字符串列表。 @param {{ readonly rec: Record<string, unknown>, readonly keys: readonly string[] }} input */
function readStringListField(input) {
  for (const key of input.keys) {
    if (Array.isArray(input.rec[key])) return recordUtils.readStringList(input.rec[key]);
  }
  return [];
}

/** 从配置快照提取原始 channels.feishu 记录。 @param {{ readonly config: import('../../Types.ts').ConfigSnapshot }} input */
function readRawFeishuRecord(input) {
  if (recordUtils.isPlainObject(input.config.channels) && recordUtils.isPlainObject(input.config.channels.feishu)) {
    return input.config.channels.feishu;
  }
  const rawChannels = input.config.raw.channels;
  if (recordUtils.isPlainObject(rawChannels) && recordUtils.isPlainObject(rawChannels.feishu)) {
    return rawChannels.feishu;
  }
  return undefined;
}

/**
 * 解析单个飞书应用配置条目。
 * @param {{ readonly rawApp: Record<string, unknown>, readonly defaultAllowAllUsers: boolean }} input 参数。
 * @returns {FeishuAppConfig} 单个应用配置。
 */
function parseSingleApp(input) {
  const rec = input.rawApp;
  return {
    enabled: readBooleanAliasField({ rec, keys: ['enabled'], fallback: true }),
    appId: recordUtils.readStringField({ record: rec, keys: ['app_id', 'appId'] }),
    appSecret: recordUtils.readStringField({ record: rec, keys: ['app_secret', 'appSecret'] }),
    botId: recordUtils.readStringField({ record: rec, keys: ['bot_id', 'botId', 'bot', 'default_bot'] }),
    allowedOpenIds: readStringListField({ rec, keys: ['allowed_open_ids', 'allowedOpenIds'] }),
    allowAllUsers: readBooleanAliasField({
      rec, keys: ['allow_all_users', 'allowAllUsers'], fallback: input.defaultAllowAllUsers,
    }),
  };
}

/**
 * 解析 config.yaml 的 channels.feishu 精简配置（默认 fail-closed 白名单，丢弃旧版废参数）。
 * @param {{ readonly config: import('../../Types.ts').ConfigSnapshot }} input 全局配置快照。
 * @returns {FeishuConfig} 归一化后的飞书配置。
 */
export function parseFeishuConfig(input) {
  const rawRecord = readRawFeishuRecord({ config: input.config });
  if (rawRecord === undefined) {
    return {
      enabled: false, ownerOpenIds: [], allowAllUsers: false, pingTimeoutSec: DEFAULT_PING_TIMEOUT_SEC,
      livenessCheckSec: DEFAULT_LIVENESS_CHECK_SEC, staleEventSec: DEFAULT_STALE_EVENT_SEC, apps: [],
    };
  }
  const enabled = readBooleanAliasField({ rec: rawRecord, keys: ['enabled'], fallback: false });
  const ownerOpenIds = readStringListField({ rec: rawRecord, keys: ['owner_open_ids', 'ownerOpenIds'] });
  const allowAllUsers = readBooleanAliasField({
    rec: rawRecord, keys: ['allow_all_users', 'allowAllUsers'], fallback: false,
  });
  const pingTimeoutSec = readClampedIntField({
    rec: rawRecord, keys: ['ping_timeout_sec', 'pingTimeoutSec'],
    fallback: DEFAULT_PING_TIMEOUT_SEC, min: MIN_PING_TIMEOUT_SEC, max: MAX_PING_TIMEOUT_SEC,
  });
  const livenessCheckSec = readClampedIntField({
    rec: rawRecord, keys: ['liveness_check_sec', 'livenessCheckSec'],
    fallback: DEFAULT_LIVENESS_CHECK_SEC, min: MIN_LIVENESS_CHECK_SEC, max: MAX_LIVENESS_CHECK_SEC,
  });
  const staleEventSec = readClampedIntField({
    rec: rawRecord, keys: ['stale_event_sec', 'staleEventSec'],
    fallback: DEFAULT_STALE_EVENT_SEC, min: MIN_STALE_EVENT_SEC, max: MAX_STALE_EVENT_SEC, allowZero: true,
  });
  /** @type {FeishuAppConfig[]} */
  const apps = [];
  if (Array.isArray(rawRecord.apps)) {
    for (const item of rawRecord.apps) {
      if (recordUtils.isPlainObject(item)) {
        apps.push(parseSingleApp({ rawApp: item, defaultAllowAllUsers: allowAllUsers }));
      }
    }
  }
  if (!Array.isArray(rawRecord.apps)) {
    const singleApp = parseSingleApp({ rawApp: rawRecord, defaultAllowAllUsers: allowAllUsers });
    if (singleApp.appId.length > 0 || singleApp.appSecret.length > 0 || singleApp.botId.length > 0) {
      apps.push(singleApp);
    }
  }
  if (enabled) {
    for (const app of apps) {
      if (app.enabled && (app.appId.length === 0 || app.appSecret.length === 0 || app.botId.length === 0)) {
        throw new Error('channels.feishu 已启用的应用缺少必填字段 app_id / app_secret / bot_id');
      }
    }
  }
  return { enabled, ownerOpenIds, allowAllUsers, pingTimeoutSec, livenessCheckSec, staleEventSec, apps };
}

/** 判断启动阶段是否应自动挂载 ch_feishu。 @param {{ readonly config: import('../../Types.ts').ConfigSnapshot }} input */
export function shouldMountFeishuChannel(input) {
  const rawRecord = readRawFeishuRecord({ config: input.config });
  if (rawRecord === undefined) return false;

  return readBooleanAliasField({ rec: rawRecord, keys: ['enabled'], fallback: false });
}

/** 生成飞书应用 ID 脱敏前缀（前 6 位）。 @param {{ readonly appId: string }} input */
export function maskAppId(input) {
  const clean = input.appId.trim();
  if (clean.length === 0) return '';

  return `${clean.slice(0, APP_ID_PREFIX_CHARS)}****`;
}

/** 对文本擦除所有敏感密钥。 @param {{ readonly text: string, readonly secrets?: readonly string[] }} input */
export function sanitizeSecretText(input) {
  if (input.text.length === 0) return '';

  let sanitized = input.text;
  if (input.secrets !== undefined) {
    for (const secret of input.secrets) {
      if (secret.length > 0) sanitized = sanitized.replaceAll(secret, '***');
    }
  }
  return sanitized.replace(BEARER_TOKEN_RE, '$1 ***').replace(SK_KEY_RE, '***').replace(INLINE_SECRET_KV_RE, '$1***');
}

/** 脱敏飞书配置快照（完整打码 app_secret）。 @param {{ readonly feishuConfig: FeishuConfig }} input */
export function maskFeishuConfig(input) {
  const maskedApps = input.feishuConfig.apps.map((app) => {
    let secretMask = '';
    if (app.appSecret.length > 0) secretMask = '***';
    return {
      enabled: app.enabled, app_id: maskAppId({ appId: app.appId }),
      app_secret: secretMask, bot_id: app.botId, allowed_open_ids: [...app.allowedOpenIds],
      allow_all_users: app.allowAllUsers === true,
    };
  });
  return {
    enabled: input.feishuConfig.enabled, owner_open_ids: [...input.feishuConfig.ownerOpenIds],
    allow_all_users: input.feishuConfig.allowAllUsers === true,
    ping_timeout_sec: input.feishuConfig.pingTimeoutSec, apps: maskedApps,
  };
}
