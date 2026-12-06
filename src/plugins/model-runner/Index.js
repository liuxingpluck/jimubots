// @ts-check
/**
 * 积木 AI 模型运行服务插件（Cordis Service: model，插件名 model-runner）：
 * 以标准 Service 类挂载，仅通过 bus.on('session/call-model') 响应会话推理请求，
 * 经 bus.callFn 调用 Resources.resolveModel 解析供应商并请求上游 OpenAI 兼容接口回写 request.answer。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as agyCliRunner from './AgyCliRunner.js';
import * as openAiCodec from './OpenAiCodec.js';

export { buildOpenAiMessages } from './OpenAiCodec.js';

/** 默认单次上游模型请求超时毫秒数（120 秒）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/** 轻量单轮补全（如会话自动标题提炼）的总超时毫秒数（15 秒，不重试）。 */
const COMPLETE_SIMPLE_TIMEOUT_MS = 15_000;

/** 遇到瞬态限流或网关错误时允许的最大重试次数。 */
const MAX_RETRY_COUNT = 2;

/** 指数退避基础等待毫秒数。 */
const BASE_RETRY_DELAY_MS = 1000;

/** 指数退避与 Retry-After 封顶等待毫秒数（8 秒）。 */
const MAX_RETRY_DELAY_MS = 8000;

/** 允许按退避策略重试的上游瞬态 HTTP 状态码集合。 */
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

/** 本地思考强度档位到标准 OpenAI reasoning_effort 请求参数的映射表（off 归一为 none，其余原样透传）。 */
const REASONING_EFFORT_MAP = {
  none: 'none',
  off: 'none',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  ultra: 'ultra',
};

/**
 * 解析供应商请求超时毫秒数（默认 120000，支持 provider.timeout_ms 覆盖）。
 * 建议英文：resolveRequestTimeoutMs
 * @param {import('../../types/Types.ts').ProviderConfig} provider 供应商配置。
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
  const scrubbed = recordUtils.scrubSecretText({ text: rawText });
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
  /**
   * 传给原生 fetch 的上游模型请求参数对象。
   * @type {RequestInit & { proxy?: string }}
   */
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
 * 构造 OpenAI Chat Completions 完整请求端点与标准 HTTP 请求头。
 * 建议英文：buildOpenAiEndpointAndHeaders
 * @param {import('../../types/Types.ts').ProviderConfig} provider 供应商配置。
 * @returns {{ readonly endpoint: string, readonly headers: Record<string, string> }} 请求端点与头字典。
 */
function 构造OpenAi请求配置(provider) {
  const cleanBase = provider.baseUrl.replace(/\/+$/u, '');
  let endpoint = `${cleanBase}/chat/completions`;
  // 兼容配置中已包含完整 /chat/completions 路径的上游供应商地址。
  if (cleanBase.endsWith('/chat/completions')) {
    endpoint = cleanBase;
  }
  /**
   * 上游模型请求 HTTP 头字典。
   * @type {Record<string, string>}
   */
  const headers = {
    'content-type': 'application/json',  /** JSON 请求体类型 */
  };
  if (provider.apiKey.length > 0) {
    headers.authorization = `Bearer ${provider.apiKey}`;
  }
  return { endpoint, headers };
}

/**
 * 识别上游 HTTP 400 响应是否明确提示不支持 reasoning_effort 参数（用于零崩溃自动剥离降级重试）。
 * @param {{ readonly status: number, readonly responseText: string }} input 响应状态码与响应正文。
 * @returns {boolean} 命中不支持思考档位报错特征返回 true。
 */
function 是否不支持思考档位400报错(input) {
  if (input.status !== 400) return false;

  const lower = input.responseText.toLowerCase();
  return lower.includes('reasoning_effort') || lower.includes('unknown field') || lower.includes('invalid');
}

/**
 * 解析并映射当前会话的思考强度为标准 OpenAI `reasoning_effort` 参数值（default 不下发）。
 * @param {import('../../types/Types.ts').ChatRequest} request 对话请求载荷。
 * @returns {string | undefined} 标准 reasoning_effort 取值或 undefined。
 */
function 解析透传思考强度参数(request) {
  let rawEffort = request.session.读取扩展数据('thinkingEffort');
  if (rawEffort === undefined) {
    rawEffort = request.thinkingEffort;
  }
  const effort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
  if (effort === 'default') return undefined;

  return REASONING_EFFORT_MAP[effort];
}

/**
 * 向 OpenAI 兼容供应商发起一次非流式 Chat Completions 请求（带思考参数 400 自动剥离与瞬态退避重试）。
 * 建议英文：callOpenAiCompatible
 * @param {{
 *   readonly provider: import('../../types/Types.ts').ProviderConfig,
 *   readonly modelId: string,
 *   readonly request: import('../../types/Types.ts').ChatRequest,
 * }} input 上游供应商配置、纯模型名称与对话请求载荷。
 * @returns {Promise<import('../../types/Types.ts').ModelAnswer>} 模型回复结果。
 */
async function 请求兼容模型接口(input) {
  const provider = input.provider;
  const request = input.request;
  const { endpoint, headers } = 构造OpenAi请求配置(provider);
  /**
   * 发送给上游 OpenAI 兼容接口的 JSON 请求体结构。
   * @type {Record<string, unknown>}
   */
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
  const mappedEffort = 解析透传思考强度参数(request);
  if (mappedEffort !== undefined) {
    bodyPayload.reasoning_effort = mappedEffort;
  }

  const timeoutMs = 解析请求超时毫秒(provider);
  const proxyUrl = 解析供应商代理(provider.proxy);
  let currentBodyJson = JSON.stringify(bodyPayload);                           // 当前尝试发送的序列化请求体
  let reasoningStripped = false;                                               // 是否已触发过 HTTP 400 剥离降级重试
  let transientAttempts = 0;                                                   // 已发生的瞬态错误重试次数

  for (;;) {
    const res = await 发起单次上游请求({
      endpoint,
      headers,
      bodyJson: currentBodyJson,
      timeoutMs,
      proxyUrl,
      signal: request.signal,
    });
    if (res.ok) {
      /**
       * 上游模型接口返回的反序列化原始 JSON 值。
       * @type {unknown}
       */
      const parsedJson = JSON.parse(res.text);
      return openAiCodec.parseOpenAiResponse(parsedJson);
    }

    const shouldFallbackReasoning = Object.hasOwn(bodyPayload, 'reasoning_effort')
      && !reasoningStripped
      && !request.signal.aborted
      && 是否不支持思考档位400报错({ status: res.status, responseText: res.text });
    if (shouldFallbackReasoning) {
      delete bodyPayload.reasoning_effort;
      reasoningStripped = true;
      currentBodyJson = JSON.stringify(bodyPayload);
      continue;
    }

    const canRetry = RETRYABLE_HTTP_STATUSES.has(res.status)
      && transientAttempts < MAX_RETRY_COUNT
      && !request.signal.aborted;
    // 仅对 429/502/503/504 且会话未中止时做退避重试；其余非 2xx 脱敏后立即抛错。
    if (!canRetry) {
      throw new Error(`上游模型接口报错（HTTP ${String(res.status)}）：${脱敏上游错误文本(res.text)}`);
    }
    const delayMs = 计算重试等待毫秒({ retryAfterHeader: res.retryAfter, attempt: transientAttempts });
    transientAttempts += 1;
    await 可中止休眠({ delayMs, signal: request.signal });
  }
}

/**
 * Cordis 模型运行服务：响应 session/call-model 事件并对外提供轻量单轮补全能力。
 * 调用方：由 src/plugins/Index.js 在装配阶段按事件驱动挂载。
 */
export class ModelRunner extends cordis.Service {
  /** 声明前置依赖 resources 服务。 */
  static inject = ['resources'];

  /**
   * 插件自声明能力清单：响应 session/call-model 并导出 completeSimple 轻量补全接口。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'model-runner',                                            /** 插件唯一名称 */
    serviceKey: 'model',                                             /** 挂载到 Cordis 上下文的服务键名 */
    summary: '监听 session/call-model 调用上游大模型，并提供轻量单轮 completeSimple 接口', /** 插件核心职责 */
    inject: ['resources'],                                           /** 依赖 resources 服务解析供应商 */
    emits: [],                                                       /** 本插件不主动发出事件 */
    listens: [
      {
        event: 'session/call-model',                            /** 监听的事件名称 */
        handler: 'handleCallModel',                             /** 内部响应方法名 */
        description: '解析上游供应商并调用 OpenAI 兼容接口，回写 answer 后收口',    /** 响应职责说明 */
      },
    ],                                                                           /** 监听事件清单 */
    exports: [
      { name: 'completeSimple', kind: 'method', description: '轻量单轮文本补全（15 秒总超时、不重试）' },
    ],                                                                           /** 对外服务成员白名单 */
  };

  /**
   * 构造并挂载模型运行服务：通过 bus.on 注册 session/call-model 响应函数。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 通过 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'model');
    /**
     * 强类型总线显式门面实例（用于监听模型调用事件并经 resources 解析供应商配置）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    this.bus.On({
      module: 'model-runner',
      event: 'session/call-model',
      handlerName: 'handleCallModel',
      reason: '监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer',
      handler: (request) => this.handleCallModel(request),
    });
  }

  /**
   * 解析并校验目标模型对应的上游供应商与纯模型名。
   * @private
   * @param {string} fullModel 完整模型标识（provider/model）。
   * @returns {import('../../types/Types.ts').ResolvedModelTarget} 解析后的供应商配对目标。
   */
  解析并校验目标模型(fullModel) {
    const target = this.bus.CallFn({
      from: 'model-runner',
      plugin: 'resources',
      fn: 'resolveModel',
      args: [fullModel],
      reason: '按 provider/model 解析上游供应商配置与纯模型名',
    });
    if (target === undefined) {
      throw new Error(`在 config.yaml 的 providers 中找不到模型对应的供应商：${fullModel}`);
    }
    if (target.provider.api !== 'agy-cli' && target.provider.baseUrl.length === 0) {
      throw new Error(`供应商 ${target.provider.id} 缺少 base_url 配置`);
    }
    return target;
  }

  /**
   * 轻量单轮纯文本补全：单次 HTTP POST、15 秒总超时、零重试，不走工具循环（供自动标题等后台轻量任务调用）。
   * 调用方：由 plugins/bots/SessionTitleHelper.js 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').CompleteSimpleInput} input 模型标识、系统提示词、用户提示词与可选上限。
   * @returns {Promise<string>} 上游模型返回的纯文本回复。
   */
  async completeSimple(input) {
    if (!recordUtils.isPlainObject(input)) {
      throw new Error('completeSimple 入参必须为对象');
    }
    if (typeof input.model !== 'string' || input.model.trim().length === 0) {
      throw new Error('completeSimple 必须提供非空 model 参数');
    }
    if (typeof input.systemPrompt !== 'string') {
      throw new Error('completeSimple 必须提供字符串类型 systemPrompt');
    }
    if (typeof input.userPrompt !== 'string' || input.userPrompt.trim().length === 0) {
      throw new Error('completeSimple 必须提供非空 userPrompt 参数');
    }

    const target = this.解析并校验目标模型(input.model.trim());
    let signal = input.signal;                                                   // 本次请求外部中止信号
    if (signal === undefined) {
      signal = new AbortController().signal;
    }
    if (target.provider.api === 'agy-cli') {
      return agyCliRunner.callAgyCliSimple({
        provider: target.provider,
        modelId: target.modelId,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        timeoutMs: COMPLETE_SIMPLE_TIMEOUT_MS,
        signal,
      });
    }
    const { endpoint, headers } = 构造OpenAi请求配置(target.provider);
    /** 发送给上游接口的轻量单轮 JSON 请求体 @type {Record<string, unknown>} */
    const bodyPayload = {
      model: target.modelId,
      messages: openAiCodec.buildOpenAiMessages({
        systemPrompts: [input.systemPrompt],
        messages: [{ role: 'user', text: input.userPrompt, timestamp: Date.now() }],
      }),
      stream: false,
    };
    if (typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens) && input.maxTokens > 0) {
      bodyPayload.max_tokens = Math.floor(input.maxTokens);
    }

    const res = await 发起单次上游请求({
      endpoint,
      headers,
      bodyJson: JSON.stringify(bodyPayload),
      timeoutMs: COMPLETE_SIMPLE_TIMEOUT_MS,
      proxyUrl: 解析供应商代理(target.provider.proxy),
      signal,
    });
    if (!res.ok) {
      throw new Error(`轻量模型请求报错（HTTP ${String(res.status)}）：${脱敏上游错误文本(res.text)}`);
    }
    /** 上游模型响应 JSON 反序列化对象 @type {unknown} */
    const parsedJson = JSON.parse(res.text);
    const answer = openAiCodec.parseOpenAiResponse(parsedJson);
    return answer.text;
  }

  /**
   * 响应 session/call-model 事件：解析供应商并请求上游模型，写回 request.answer 后返回 true 立即收口。
   * @private
   * @param {import('../../types/Types.ts').ChatRequest} request 会话传来的对话请求载荷。
   * @returns {Promise<boolean>} 已处理并收口时返回 true。
   */
  async handleCallModel(request) {
    // 若前置或同级监听器已填充回复或写入 stop，直接返回 true 收口避免重复发起上游请求。
    if (request.answer !== undefined || request.stop !== undefined) return true;

    const target = this.解析并校验目标模型(request.model);
    if (target.provider.api === 'agy-cli') {
      request.answer = await agyCliRunner.callAgyCliSession({
        provider: target.provider,
        modelId: target.modelId,
        request,
      });
      return true;
    }
    request.answer = await 请求兼容模型接口({
      provider: target.provider,
      modelId: target.modelId,
      request,
    });
    return true;
  }
}
