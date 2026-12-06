// @ts-check
/**
 * 积木 AI AOBB HTTP 控制端与实例解析客户端辅助模块（归属 aobb 插件目录）：
 * 1. 核心职责：解析 AOBB 服务基址、执行受 AbortSignal 与超时控制的 JSON 请求、提取实例清单与按需 ensure 实例；
 * 2. 拆出原因：保持 AobbTools.js 严格 <= 320 行；
 * 3. 核心导出：resolveAobbBaseUrl / requestAobbJson / extractInstanceIds / resolveTargetInstanceId。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 默认 AOBB 控制台基础地址（固定本机回环）。 */
const DEFAULT_AOBB_BASE_URL = 'http://127.0.0.1:30098';

/** 默认单次 AOBB HTTP 控制请求超时毫秒数。 */
const AOBB_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 从全局配置快照推导当前生效的 AOBB 控制台基础地址（支持 aobb.base_url 或 programs[aobb-console].url）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 强类型总线门面实例。
 * @returns {string} 去除末尾斜杠的 AOBB 服务基址。
 */
export function resolveAobbBaseUrl(input) {
  const cfg = input.bus.ReadVal({
    from: 'aobb',
    plugin: 'resources',
    key: 'config',
    reason: '读取配置快照解析 AOBB 控制台 HTTP 基础地址',
  });
  const aobbRaw = recordUtils.toPlainObject(cfg.raw.aobb);
  const directUrl = recordUtils.readStringField({ record: aobbRaw, keys: ['base_url', 'baseUrl', 'url'] });
  if (/^https?:\/\//iu.test(directUrl)) return directUrl.replace(/\/+$/u, '');

  if (Array.isArray(cfg.raw.programs)) {
    for (const rawProg of cfg.raw.programs) {
      if (!recordUtils.isPlainObject(rawProg)) {
        continue;
      }
      const progName = recordUtils.readStringField({ record: rawProg, keys: ['name'] });
      if (progName !== 'aobb-console' && progName !== 'aobb-dock') {
        continue;
      }
      const progUrl = recordUtils.readStringField({ record: rawProg, keys: ['url'] });
      if (/^https?:\/\//iu.test(progUrl)) return progUrl.replace(/\/+$/u, '');
    }
  }
  return DEFAULT_AOBB_BASE_URL;
}

/**
 * 向 AOBB HTTP 服务发起 JSON 请求，受超时与会话 AbortSignal 双重控制。
 * @param {{
 *   readonly baseUrl: string,
 *   readonly routePath: string,
 *   readonly method: 'GET' | 'POST',
 *   readonly body?: Record<string, unknown>,
 *   readonly signal?: AbortSignal,
 *   readonly timeoutMs?: number,
 * }} input 请求目标、方法、可选载荷与中止信号。
 * @returns {Promise<Record<string, unknown>>} 解析后的 JSON 响应对象。
 */
export async function requestAobbJson(input) {
  const controller = new AbortController();
  let timeoutMs = AOBB_REQUEST_TIMEOUT_MS;
  if (typeof input.timeoutMs === 'number' && input.timeoutMs > 0) timeoutMs = input.timeoutMs;
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  const onParentAbort = () => {
    controller.abort();
  };
  if (input.signal !== undefined) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      throw new Error('AOBB 请求已被会话中止');
    }
    input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    /** @type {Record<string, string>} */
    const headers = {};
    /** @type {string | undefined} */
    let encodedBody;
    if (input.body !== undefined) {
      headers['content-type'] = 'application/json';
      encodedBody = JSON.stringify(input.body);
    }
    const resp = await fetch(`${input.baseUrl}${input.routePath}`, {
      method: input.method,
      headers,
      body: encodedBody,
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`AOBB HTTP ${String(resp.status)}: ${text.slice(0, 240)}`);
    }
    if (text.trim().length === 0) return {};

    /** @type {unknown} */
    const parsed = JSON.parse(text);
    if (recordUtils.isPlainObject(parsed)) return parsed;

    return { data: parsed };
  } finally {
    clearTimeout(timer);
    if (input.signal !== undefined) {
      input.signal.removeEventListener('abort', onParentAbort);
    }
  }
}

/**
 * 从 AOBB 实例列表中提取全部实例 ID 列表（兼容数组或 `{ instances: [...] }` 包裹结构）。
 * @param {Record<string, unknown>} payload `/api/v1/ai/instances` 接口返回对象。
 * @returns {string[]} 实例唯一编号数组。
 */
export function extractInstanceIds(payload) {
  let rawList = payload.instances;
  if (!Array.isArray(rawList) && Array.isArray(payload.data)) rawList = payload.data;
  if (!Array.isArray(rawList)) return [];

  /** @type {string[]} */
  const ids = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      ids.push(item.trim());
      continue;
    }
    if (recordUtils.isPlainObject(item)) {
      if (item.running === false) {
        continue;
      }
      const id = recordUtils.readStringField({ record: item, keys: ['id', 'instanceId'] });
      if (id.length > 0) ids.push(id);
    }
  }
  return ids;
}

/**
 * 解析目标 AOBB 实例 ID；若需启动或未显式指定，则调用 `POST /api/v1/ai/ensure` 拉起并获取实例 ID。
 * @param {{
 *   readonly baseUrl: string,
 *   readonly explicitId?: string,
 *   readonly forceEnsure?: boolean,
 *   readonly signal?: AbortSignal,
 * }} input 基址、可选显式实例 ID、是否强制 ensure 与信号。
 * @returns {Promise<string>} 可用的浏览器实例 ID。
 */
export async function resolveTargetInstanceId(input) {
  const cleanId = (input.explicitId ?? '').trim();
  if (cleanId.length > 0 && input.forceEnsure !== true) return cleanId;

  /** @type {Record<string, unknown>} */
  const ensureBody = {};
  if (cleanId.length > 0) {
    ensureBody.id = cleanId;
    ensureBody.instanceId = cleanId;
  }
  const ensured = await requestAobbJson({
    baseUrl: input.baseUrl,
    routePath: '/api/v1/ai/ensure',
    method: 'POST',
    body: ensureBody,
    signal: input.signal,
  });
  let ensuredId = recordUtils.readStringField({ record: ensured, keys: ['instanceId', 'id'] });
  if (ensuredId.length === 0 && recordUtils.isPlainObject(ensured.instance)) {
    ensuredId = recordUtils.readStringField({ record: ensured.instance, keys: ['id', 'instanceId'] });
  }
  if (ensuredId.length > 0) return ensuredId;
  if (cleanId.length > 0) return cleanId;

  const listPayload = await requestAobbJson({
    baseUrl: input.baseUrl,
    routePath: '/api/v1/ai/instances',
    method: 'GET',
    signal: input.signal,
  });
  const ids = extractInstanceIds(listPayload);
  if (ids.length > 0) return ids[0];

  throw new Error('未能获取到可用的 AOBB 浏览器实例 ID');
}
