// @ts-check
/**
 * 积木 AI 上游模型能力探测与默认思考档位缓存助手（归属 ch_web_api 插件目录）：
 * 1. 按 provider.id + baseUrl 维护 60 秒成功态 / 15 秒失败态内存 TTL 缓存，探测 GET <baseUrl>/models；
 * 2. 优先匹配实时能力（reasoning / reasoning_levels / supported_reasoning_levels[].effort），
 *    未命中回退读取 config.raw.providers[providerId].model_meta[modelId].thinking；
 * 3. 对 external-relay 或空思考档位返回 [] 与 ''，其余计算最高档之下的第二档（次高档）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

const PROBE_TIMEOUT_MS = 1200;       /** 单次探测上游 /models 超时毫秒数 */
const SUCCESS_CACHE_TTL_MS = 60_000; /** 探测成功态缓存有效期（60 秒） */
const FAILURE_CACHE_TTL_MS = 15_000; /** 探测失败态缓存有效期（15 秒） */

/** @typedef {import('../../types/Types.ts').ConfigSnapshot} ConfigSnapshot */
/** @typedef {Exclude<import('../../types/SessionTypes.ts').ThinkingEffort, 'default'>} SelectableEffort */
/** @typedef {{ readonly reasoning: boolean, readonly levels: readonly SelectableEffort[] }} LiveCapability */
/** @typedef {{ expiresAt: number, ok: boolean, models: ReadonlyMap<string, LiveCapability> }} CacheEntry */
/** @typedef {{ config: ConfigSnapshot, fullModel: string }} CachedQuery */
/** @typedef {SelectableEffort | ''} MaybeEffort */
/** @typedef {{ hasExplicitSpec: boolean, levels: SelectableEffort[], defaultLevel: MaybeEffort }} ResolvedCap */
/**
 * @typedef {{
 *   readonly id: string, readonly provider: string, readonly model: string, readonly api: string,
 *   readonly reasoningLevels: readonly string[], readonly defaultReasoningLevel: string,
 * }} CatalogModelItem
 */

const providerCapabilitiesCache = /** @type {Map<string, CacheEntry>} */ (new Map());
const pendingCapabilityProbes = /** @type {Map<string, Promise<CacheEntry>>} */ (new Map());

/**
 * 构造上游模型列表探测地址与缓存键。
 * @param {{ readonly providerId: string, readonly baseUrl: string }} input 供应商 ID 与基础地址。
 * @returns {{ readonly cacheKey: string, readonly endpoint: string }} 缓存键与完整探测 URL。
 */
function buildEndpointAndKey(input) {
  const cleanBase = input.baseUrl.trim().replace(/\/+$/u, '');
  const trimmedPath = cleanBase.replace(/(?:\/chat\/completions|\/models)$/u, '');
  return { cacheKey: `${input.providerId}::${cleanBase}`, endpoint: `${trimmedPath}/models` };
}

/**
 * 从 config.raw 读取指定模型的静态 model_meta.thinking 思考档位配置。
 * @param {{ readonly config: ConfigSnapshot, readonly providerId: string, readonly modelName: string }} input 入参。
 * @returns {{ readonly hasMeta: boolean, readonly levels: SelectableEffort[] }} 是否声明及升序档位数组。
 */
function readStaticThinking(input) {
  const rawProviders = recordUtils.toPlainObject(input.config.raw.providers);
  const rawEntry = recordUtils.toPlainObject(
    recordUtils.toPlainObject(recordUtils.toPlainObject(rawProviders[input.providerId]).model_meta)[input.modelName],
  );
  if (!Array.isArray(rawEntry.thinking)) return { hasMeta: false, levels: [] };

  return { hasMeta: true, levels: recordUtils.normalizeThinkingLevelList(rawEntry.thinking) };
}

/**
 * 解析上游 GET /models 响应 JSON 载荷为模型能力映射表（格式非法返回 undefined）。
 * @param {unknown} parsedJson 上游响应 JSON 对象。
 * @returns {Map<string, LiveCapability> | undefined} 模型能力映射表。
 */
function parseUpstreamModelsPayload(parsedJson) {
  const root = recordUtils.toPlainObject(parsedJson);
  if (!Array.isArray(root.data)) return undefined;

  const modelMap = /** @type {Map<string, LiveCapability>} */ (new Map());
  for (const rawItem of root.data) {
    const item = recordUtils.toPlainObject(rawItem);
    const modelId = recordUtils.readStringField({ record: item, keys: ['id'] });
    if (modelId.length === 0) {
      continue;
    }
    if (item.reasoning === false) {
      modelMap.set(modelId, { reasoning: false, levels: [] });
      continue;
    }
    let levels = recordUtils.normalizeThinkingLevelList(item.reasoning_levels);
    if (levels.length === 0 && Array.isArray(item.supported_reasoning_levels)) {
      const effortList = item.supported_reasoning_levels.map((e) => recordUtils.toPlainObject(e).effort);
      levels = recordUtils.normalizeThinkingLevelList(effortList);
    }
    modelMap.set(modelId, { reasoning: item.reasoning === true || levels.length > 0, levels });
  }
  return modelMap;
}

/**
 * 写入失败态缓存条目（15 秒 TTL）并返回空能力映射快照。
 * @param {string} cacheKey 供应商能力缓存键。
 * @returns {CacheEntry} 失败态缓存条目。
 */
function cacheProbeFailure(cacheKey) {
  const entry = { expiresAt: Date.now() + FAILURE_CACHE_TTL_MS, ok: false, models: new Map() };
  providerCapabilitiesCache.set(cacheKey, entry);
  return entry;
}

/**
 * 探测单个 openai-completions 供应商的 /models 能力列表（60s 成功 / 15s 失败缓存 + 1.2s 超时）。
 * @param {import('../../types/Types.ts').ProviderConfig} provider 供应商配置。
 * @returns {Promise<CacheEntry>} 探测或命中缓存的能力条目。
 */
async function probeProviderCapabilities(provider) {
  const { cacheKey, endpoint } = buildEndpointAndKey({ providerId: provider.id, baseUrl: provider.baseUrl });
  const cached = providerCapabilitiesCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached;

  const inflight = pendingCapabilityProbes.get(cacheKey);
  if (inflight !== undefined) return inflight;

  //==========================================================
  //  1. 校验目标 URL 并使用 AbortSignal.timeout(1200) 拉取 /models
  //==========================================================
  const task = (async () => {
    try {
      const parsedUrl = new URL(endpoint);
      const isHttp = parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
      if (!isHttp) return cacheProbeFailure(cacheKey);

      /** @type {Record<string, string>} */
      const headers = { accept: 'application/json' };
      const cleanKey = provider.apiKey.trim();
      if (cleanKey.length > 0) {
        headers.authorization = `Bearer ${cleanKey}`;
      }
      const res = await fetch(endpoint, { method: 'GET', headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!res.ok) return cacheProbeFailure(cacheKey);

      /** @type {unknown} */
      const rawJson = await res.json();
      const parsedMap = parseUpstreamModelsPayload(rawJson);
      if (parsedMap === undefined) return cacheProbeFailure(cacheKey);

      const okEntry = { expiresAt: Date.now() + SUCCESS_CACHE_TTL_MS, ok: true, models: parsedMap };
      providerCapabilitiesCache.set(cacheKey, okEntry);
      return okEntry;
    } catch {
      return cacheProbeFailure(cacheKey);
    } finally {
      pendingCapabilityProbes.delete(cacheKey);
    }
  })();
  pendingCapabilityProbes.set(cacheKey, task);
  return task;
}

/**
 * 统一解析单个模型的能力档位（优先 liveMap，未命中回退静态 model_meta）。
 * @param {{
 *   readonly config: ConfigSnapshot, readonly providerId: string,
 *   readonly providerApi: string, readonly modelName: string, readonly liveMap?: ReadonlyMap<string, LiveCapability>,
 * }} input 配置、供应商与可选实时能力表。
 * @returns {ResolvedCap} 能力档位摘要。
 */
function resolveLevelsWithFallback(input) {
  if (input.providerApi === 'external-relay') {
    return { hasExplicitSpec: true, levels: [], defaultLevel: '' };
  }

  if (input.liveMap !== undefined) {
    const liveEntry = input.liveMap.get(input.modelName);
    if (liveEntry !== undefined) {
      const levels = [...liveEntry.levels];
      return { hasExplicitSpec: true, levels, defaultLevel: recordUtils.computeSecondHighestThinkingLevel({ levels }) };
    }
  }
  const st = readStaticThinking({ config: input.config, providerId: input.providerId, modelName: input.modelName });
  const defaultLevel = recordUtils.computeSecondHighestThinkingLevel({ levels: st.levels });
  return { hasExplicitSpec: st.hasMeta, levels: st.levels, defaultLevel };
}

/**
 * 并发探测全部 openai-completions 供应商并构建脱敏模型目录（含思考档位与次高档）。
 * 调用方：由 src/plugins/ch_web_api/CatalogRoutes.js（GET /api/models）调用。
 * @param {{ readonly config: ConfigSnapshot }} input 只读全局配置快照。
 * @returns {Promise<CatalogModelItem[]>} 含思考档位能力的脱敏模型清单。
 */
export async function buildSanitizedModelCatalog(input) {
  //==========================================================
  //  1. 并发探测配置中启用的 openai-completions 供应商
  //==========================================================
  const providers = Object.values(input.config.providers);
  const targets = providers.filter(
    (p) => p.api === 'openai-completions' && p.baseUrl.trim().length > 0 && p.models.some((m) => m.trim().length > 0),
  );
  const probeEntries = await Promise.all(targets.map((p) => probeProviderCapabilities(p)));
  const liveByProvider = /** @type {Map<string, ReadonlyMap<string, LiveCapability>>} */ (new Map());
  targets.forEach((p, idx) => liveByProvider.set(p.id, probeEntries[idx].models));

  //==========================================================
  //  2. 组装脱敏目录项并计算 reasoningLevels 与 defaultReasoningLevel
  //==========================================================
  const models = [];
  const seen = new Set();
  for (const provider of providers) {
    const liveMap = liveByProvider.get(provider.id);
    for (const modelName of provider.models.map((m) => m.trim()).filter((m) => m.length > 0)) {
      const fullId = `${provider.id}/${modelName}`;
      if (!seen.has(fullId)) {
        seen.add(fullId);
        const cap = resolveLevelsWithFallback({
          config: input.config, providerId: provider.id, providerApi: provider.api, modelName, liveMap,
        });
        models.push({
          id: fullId, provider: provider.id, model: modelName, api: provider.api,
          reasoningLevels: cap.levels, defaultReasoningLevel: cap.defaultLevel,
        });
      }
    }
  }
  return models;
}

/**
 * 同步检查目标模型的缓存能力或静态 model_meta（区分「未命中」与「显式无思考能力」）。
 * 调用方：由 ToolSpecs.js 与本文件 resolveCachedDefaultThinkingLevel 调用。
 * @param {CachedQuery} input 全局配置快照与完整模型标识（provider/model）。
 * @returns {{ readonly hasExplicitSpec: boolean, readonly defaultReasoningLevel: MaybeEffort }} 能力摘要。
 */
export function inspectCachedModelThinking(input) {
  const empty = { hasExplicitSpec: false, defaultReasoningLevel: /** @type {const} */ ('') };
  if (!recordUtils.isPlainObject(input) || typeof input.fullModel !== 'string') return empty;

  const slashIndex = input.fullModel.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= input.fullModel.length - 1) return empty;

  const providerId = input.fullModel.slice(0, slashIndex).trim();
  const modelName = input.fullModel.slice(slashIndex + 1).trim();
  const provider = input.config.providers[providerId];
  let providerApi = '';                                                      // 目标供应商协议标识
  /** 已缓存的实时能力映射表 @type {ReadonlyMap<string, LiveCapability> | undefined} */
  let liveMap;
  if (provider !== undefined) {
    providerApi = provider.api;
    if (provider.api === 'openai-completions' && provider.baseUrl.trim().length > 0) {
      const { cacheKey } = buildEndpointAndKey({ providerId: provider.id, baseUrl: provider.baseUrl });
      const cached = providerCapabilitiesCache.get(cacheKey);
      if (cached !== undefined && cached.ok && cached.expiresAt > Date.now()) {
        liveMap = cached.models;
      }
    }
  }
  const { hasExplicitSpec, defaultLevel } = resolveLevelsWithFallback({
    config: input.config, providerId, providerApi, modelName, liveMap,
  });
  return { hasExplicitSpec, defaultReasoningLevel: defaultLevel };
}

/**
 * 轻量同步解析目标模型的默认次高思考档位（优先缓存实时能力，未命中回退静态 model_meta）。
 * 调用方：由 ChannelInbox.js、SessionRoutes.js、WorkspaceSessionOps.js 与 ToolSpecs.js 调用。
 * @param {CachedQuery} input 全局配置快照与完整模型标识（provider/model）。
 * @returns {MaybeEffort} 默认次高档位（不支持或未配置时返回空串）。
 */
export function resolveCachedDefaultThinkingLevel(input) {
  return inspectCachedModelThinking(input).defaultReasoningLevel;
}
