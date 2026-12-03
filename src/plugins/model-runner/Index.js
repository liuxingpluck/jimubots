// @ts-check
/**
 * 积木 AI 模型运行服务插件（Cordis Service: model，模块名 model-runner）：
 * 以标准 Service 类挂载，仅通过 bus.on('session/call-model') 响应会话推理请求，
 * 经 bus.callFn 调用 Resources.resolveModel 解析供应商并请求上游 OpenAI 兼容接口回写 request.answer。
 */
import * as cordis from 'cordis';
import * as openAiCodec from './OpenAiCodec.js';

export { buildOpenAiMessages } from './OpenAiCodec.js';

/** 默认单次上游模型请求超时毫秒数（120 秒）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/** 遇到瞬态限流或网关错误时允许的最大重试次数。 */
const MAX_RETRY_COUNT = 2;

/** 指数退避基础等待毫秒数。 */
const BASE_RETRY_DELAY_MS = 1000;

/** 指数退避与 Retry-After 封顶等待毫秒数（8 秒）。 */
const MAX_RETRY_DELAY_MS = 8000;

/** 允许按退避策略重试的上游瞬态 HTTP 状态码集合。 */
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

/**
 * 解析供应商请求超时毫秒数（默认 120000，支持 provider.timeout_ms 覆盖）。
 * 建议英文：resolveRequestTimeoutMs
 * @param {import('../../Types.ts').ProviderConfig} provider 供应商配置。
 * @returns {number} 合法正整数超时毫秒数。
 */
function 解析请求超时毫秒(provider) {
  if (
    provider.timeout_ms !== undefined
    && Number.isFinite(provider.timeout_ms)
    && provider.timeout_ms > 0
  ) {
    return Math.floor(provider.timeout_ms);
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * 计算重试前等待毫秒数（优先解析 Retry-After 响应头，回退指数退避并封顶 8 秒）。
 * 建议英文：computeRetryDelayMs
 * @param {{ readonly retryAfterHeader: string | null, readonly attempt: number }} input 响应头与当前重试轮次。
 * @returns {number} 封顶 8000ms 的等待毫秒数。
 */
function 计算重试等待毫秒(input) {
  if (input.retryAfterHeader !== null && input.retryAfterHeader.trim().length > 0) {
    const cleanHeader = input.retryAfterHeader.trim();
    const numericSeconds = Number(cleanHeader);
    if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(numericSeconds * 1000));
    }
    const targetEpochMs = Date.parse(cleanHeader);
    if (Number.isFinite(targetEpochMs)) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, targetEpochMs - Date.now()));
    }
  }
  const expDelay = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * (2 ** input.attempt));
  const jitterMs = Math.floor(Math.random() * 200);
  return Math.min(MAX_RETRY_DELAY_MS, expDelay + jitterMs);
}

/**
 * 支持中止信号的可取消休眠等待，防止停机或主动喊停时挂起退避定时器。
 * 建议英文：sleepWithAbort
 * @param {{ readonly delayMs: number, readonly signal: AbortSignal }} input 等待毫秒数与中止信号。
 * @returns {Promise<void>} 休眠结束承诺。
 */
function 可中止休眠(input) {
  if (input.signal.aborted) {
    return Promise.reject(new Error('上游模型请求已中止'));
  }
  if (input.delayMs <= 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    /** 收到会话中止信号时立即取消退避定时器。 */
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('上游模型请求已中止'));
    };
    const timer = setTimeout(() => {
      input.signal.removeEventListener('abort', onAbort);
      resolve();
    }, input.delayMs);
    input.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 解析并校验供应商级代理地址（支持 http/https，显式拦截 socks5 并给出 Clash HTTP 端口指引）。
 * 建议英文：resolveProviderProxy
 * @param {string | undefined} rawProxy 供应商配置的原始代理字段。
 * @returns {string | undefined} 合法 HTTP(S) 代理地址，直连返回 undefined。
 */
function 解析供应商代理(rawProxy) {
  if (typeof rawProxy !== 'string') return undefined;

  const trimmed = rawProxy.trim();
  if (trimmed.length === 0) return undefined;

  const lower = trimmed.toLowerCase();
  if (lower === 'direct' || lower === 'none') return undefined;
  if (lower.startsWith('socks5://') || lower.startsWith('socks5h://')) {
    throw new Error('暂不支持 socks5 代理协议，请改用 Clash mixed-port 的 http:// 代理地址');
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    throw new Error('无效的供应商代理协议，仅支持 http:// 或 https://');
  }
  return trimmed;
}

/**
 * 脱敏上游模型报错摘要（剥离 Bearer 令牌、sk- 密钥与代理 URL 凭据），防止写库或推 SSE 泄漏。
 * 建议英文：sanitizeUpstreamErrorText
 * @param {string} rawText 上游接口原始报错正文。
 * @returns {string} 脱敏且截断至 300 字符的报错文本。
 */
function 脱敏上游错误文本(rawText) {
  const scrubbed = rawText
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/giu, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, 'sk-***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/giu, '$1***@');
  return scrubbed.slice(0, 300);
}

/**
 * 发起单次带超时、可选供应商代理与会话中止合成信号的 HTTP POST 请求。
 * 建议英文：sendSingleModelRequest
 * @param {{
 *   readonly endpoint: string,
 *   readonly headers: Record<string, string>,
 *   readonly bodyJson: string,
 *   readonly timeoutMs: number,
 *   readonly proxyUrl?: string,
 *   readonly signal: AbortSignal,
 * }} input 请求目标、头、体、超时、可选代理与中止信号。
 * @returns {Promise<{
 *   readonly ok: boolean,
 *   readonly status: number,
 *   readonly retryAfter: string | null,
 *   readonly text: string,
 * }>} 原始 HTTP 响应摘要。
 */
async function 发起单次上游请求(input) {
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  const mergedSignal = AbortSignal.any([input.signal, timeoutSignal]);
  /** @type {RequestInit & { proxy?: string }} */
  const fetchInit = {
    method: 'POST',               /** HTTP POST 调用 */
    headers: input.headers,       /** 鉴权与内容头 */
    body: input.bodyJson,         /** 序列化后的请求体 */
    signal: mergedSignal,         /** 关联会话中止与单次请求超时合成信号 */
  };
  if (input.proxyUrl !== undefined) {
    fetchInit.proxy = input.proxyUrl;
  }
  try {
    const response = await fetch(input.endpoint, fetchInit);
    const responseText = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      text: responseText,
    };
  } catch (fetchError) {
    if (timeoutSignal.aborted && !input.signal.aborted) {
      throw new Error(`上游模型接口请求超时（>${String(input.timeoutMs)}ms）`, { cause: fetchError });
    }
    throw fetchError;
  }
}

/**
 * 向 OpenAI 兼容供应商发起一次非流式 Chat Completions 请求（带超时与瞬态错误退避重试）。
 * 建议英文：callOpenAiCompatible
 * @param {{
 *   readonly provider: import('../../Types.ts').ProviderConfig,
 *   readonly modelId: string,
 *   readonly request: import('../../Types.ts').ChatRequest,
 * }} input 上游供应商配置、纯模型名称与对话请求载荷。
 * @returns {Promise<import('../../Types.ts').ModelAnswer>} 模型回复结果。
 */
async function 请求兼容模型接口(input) {
  const provider = input.provider;
  const request = input.request;
  const cleanBase = provider.baseUrl.replace(/\/+$/u, '');
  let endpoint = `${cleanBase}/chat/completions`;
  // 兼容配置中已包含完整 /chat/completions 路径的上游供应商地址。
  if (cleanBase.endsWith('/chat/completions')) {
    endpoint = cleanBase;
  }
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',  /** JSON 请求体类型 */
  };
  if (provider.apiKey.length > 0) {
    headers.authorization = `Bearer ${provider.apiKey}`;
  }
  /** @type {Record<string, unknown>} */
  const bodyPayload = {
    model: input.modelId,                                                                 /** 上游纯模型 ID */
    messages: openAiCodec.buildOpenAiMessages({
      systemPrompts: request.system,
      messages: request.messages,
    }),                                                                                   /** 完整对话上下文 */
    stream: false,                                                                        /** 首版采用非流式直返 */
  };
  if (request.tools.length > 0) {
    bodyPayload.tools = openAiCodec.buildOpenAiTools(request.tools);
  }
  const timeoutMs = 解析请求超时毫秒(provider);
  const proxyUrl = 解析供应商代理(provider.proxy);
  const bodyJson = JSON.stringify(bodyPayload);
  for (let attempt = 0; attempt <= MAX_RETRY_COUNT; attempt += 1) {
    const res = await 发起单次上游请求({
      endpoint,
      headers,
      bodyJson,
      timeoutMs,
      proxyUrl,
      signal: request.signal,
    });
    if (res.ok) {
      /** @type {unknown} */
      const parsedJson = JSON.parse(res.text);
      return openAiCodec.parseOpenAiResponse(parsedJson);
    }
    const canRetry = RETRYABLE_HTTP_STATUSES.has(res.status)
      && attempt < MAX_RETRY_COUNT
      && !request.signal.aborted;
    // 仅对 429/502/503/504 且会话未中止时做退避重试；其余非 2xx 脱敏后立即抛错。
    if (!canRetry) {
      throw new Error(`上游模型接口报错（HTTP ${String(res.status)}）：${脱敏上游错误文本(res.text)}`);
    }
    const delayMs = 计算重试等待毫秒({ retryAfterHeader: res.retryAfter, attempt });
    await 可中止休眠({ delayMs, signal: request.signal });
  }
  throw new Error('上游模型接口重试耗尽');
}

/** Cordis 模型运行服务：响应 session/call-model 事件并把回复写回事件载荷后收口返回 true。 */
export class ModelRunner extends cordis.Service {
  static inject = ['resources'];  /** 声明前置依赖 resources 服务 */

  /**
   * 模块自声明能力清单：纯事件驱动服务，不对外暴露直接调用方法。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'model-runner',                                            /** 模块唯一名称 */
    serviceKey: 'model',                                             /** 挂载到 Cordis 上下文的服务键名 */
    summary: '监听 session/call-model 并调用上游大模型接口回写 request.answer',    /** 模块核心职责 */
    inject: ['resources'],                                           /** 依赖 resources 服务解析供应商 */
    emits: [],                                                       /** 本模块不主动发出事件 */
    listens: [
      {
        event: 'session/call-model',                            /** 监听的事件名称 */
        handler: 'handleCallModel',                             /** 内部响应方法名 */
        description: '解析上游供应商并调用 OpenAI 兼容接口，回写 answer 后收口',    /** 响应职责说明 */
      },
    ],                                                                           /** 监听事件清单 */
    exports: [],                                                                 /** 纯事件驱动，禁止外部直调内部成员 */
  };

  /**
   * 构造并挂载模型运行服务：通过 bus.on 注册 session/call-model 响应函数。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'model');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;
    this.bus.on({
      module: 'model-runner',
      event: 'session/call-model',
      handlerName: 'handleCallModel',
      reason: '监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer',
      handler: (request) => this.handleCallModel(request),
    });
  }

  /**
   * 响应 session/call-model 事件：解析供应商并请求上游模型，写回 request.answer 后返回 true 立即收口。
   * @private
   * @param {import('../../Types.ts').ChatRequest} request 会话传来的对话请求载荷。
   * @returns {Promise<boolean>} 已处理并收口时返回 true。
   */
  async handleCallModel(request) {
    // 若前置或同级监听器已填充回复或写入 stop，直接返回 true 收口避免重复发起上游请求。
    if (request.answer !== undefined || request.stop !== undefined) return true;

    const target = this.bus.callFn({
      from: 'model-runner',
      plugin: 'resources',
      fn: 'resolveModel',
      args: [request.model],
      reason: '按 provider/model 解析上游供应商配置与纯模型名',
    });
    // 找不到对应供应商或缺少 base_url 时直接显式报错，严禁假回复兜底。
    if (target === undefined) {
      throw new Error(`在 config.yaml 的 providers 中找不到模型对应的供应商：${request.model}`);
    }
    if (target.provider.baseUrl.length === 0) {
      throw new Error(`供应商 ${target.provider.id} 缺少 base_url 配置`);
    }
    request.answer = await 请求兼容模型接口({
      provider: target.provider,
      modelId: target.modelId,
      request,
    });
    return true;
  }
}
