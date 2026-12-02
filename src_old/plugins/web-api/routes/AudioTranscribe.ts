/**
 * 语音转文字兜底接口模块（`POST /api/audio/transcribe`）：
 * 负责 Base64 音频解码校验（≤10 MiB）、OpenAI 兼容供应商挑选、SEC-02/SEC-05 防护与上游 multipart 转写请求。
 */
import * as checks from '../../../utils/Checks.ts';
import * as netProxy from '../../../utils/NetProxy.ts';
import * as security from '../../../utils/Security.ts';
import * as parsers from './Parsers.ts';
import type * as routeTypes from './Types.ts';

/** POST /api/audio/transcribe 解码后音频字节硬上限（10 MiB）。 */
const MAX_AUDIO_TRANSCRIBE_BYTES = 10 * 1024 * 1024;

/** POST /api/audio/transcribe 允许的单请求体上限（16 MiB JSON，容纳 10 MiB 音频 Base64 与元数据）。 */
const AUDIO_TRANSCRIBE_ROUTE_BODY_LIMIT = 16 * 1024 * 1024;

/** 10 MiB 音频对应的紧凑 Base64 最大字符长度（预截断超长载荷防 OOM）。 */
const MAX_AUDIO_BASE64_CHARS = Math.ceil(MAX_AUDIO_TRANSCRIBE_BYTES / 3) * 4 + 4;

/** 语音转写请求超时毫秒数与上游响应体字节上限（2 MiB）。 */
const STT_REQUEST_TIMEOUT_MS = 45_000;
const STT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** 默认首选与回退语音转写模型名称。 */
const STT_DEFAULT_MODEL = 'gpt-4o-mini-transcribe';
const STT_FALLBACK_MODEL = 'whisper-1';

/** 支持 OpenAI 兼容 `/audio/transcriptions` 接口的供应商协议集合。 */
const OPENAI_STT_COMPATIBLE_APIS = new Set<string>([
  'openai-completions',        /** OpenAI Chat Completions 兼容端点 */
  'openai-responses',          /** OpenAI Responses 兼容端点 */
  'openai-codex-responses',    /** OpenAI Codex Responses 兼容端点 */
  'openai',                    /** 通用 OpenAI 兼容标识 */
]);

/** 常见合法音频 MIME 到 multipart 上传扩展名的映射表（遵循 JM003 禁 switch）。 */
const AUDIO_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'audio/webm': 'webm',     /** WebM 音频 */
  'video/webm': 'webm',     /** WebM 音视频容器 */
  'audio/mp4': 'm4a',       /** MP4 / M4A 音频 */
  'audio/m4a': 'm4a',       /** M4A 音频 */
  'audio/x-m4a': 'm4a',     /** M4A 兼容 MIME */
  'audio/mpeg': 'mp3',      /** MP3 音频 */
  'audio/mp3': 'mp3',       /** MP3 兼容 MIME */
  'audio/ogg': 'ogg',       /** OGG 音频 */
  'audio/opus': 'opus',     /** Opus 音频 */
  'audio/wav': 'wav',       /** WAV 音频 */
  'audio/wave': 'wav',      /** WAV 兼容 MIME */
  'audio/x-wav': 'wav',     /** WAV 兼容 MIME */
  'audio/aac': 'aac',       /** AAC 音频 */
  'audio/flac': 'flac',     /** FLAC 无损音频 */
  'audio/amr': 'amr',       /** AMR 语音 */
};

/** 合法音频/语音 MIME 基础格式白名单正则（放行 audio/* 与 video/webm）。 */
const ALLOWED_AUDIO_BASE_MIME_RE = /^(?:audio\/[a-z0-9.+-]+|video\/webm)$/u;

/** 校验语音语言代码格式（如 zh / zh-CN / en）。 */
const SAFE_STT_LANGUAGE_RE = /^[A-Za-z0-9_-]{1,32}$/u;

/** 匹配错误文本中的 Bearer 与 sk- 密钥占位（SEC-02 脱敏用）。 */
const STT_BEARER_SECRET_RE = /Bearer\s+[A-Za-z0-9._\-+/=]+/giu;
const STT_SK_SECRET_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/gu;

/** 解析并核验后的 POST /api/audio/transcribe 入参载荷。 */
interface ParsedAudioTranscribeBody {
  readonly audioBytes: Buffer;     /** 解码后且 ≤10 MiB 的音频二进制缓冲 */
  readonly baseMime: string;       /** 归一化基础 MIME 类型（如 audio/webm） */
  readonly language?: string;      /** 可选语音语言提示（如 zh / en） */
  readonly providerId?: string;    /** 可选显式指定的供应商 ID */
}

/** `parseAudioTranscribeBody` 结构化校验结果。 */
type ParseAudioTranscribeResult =
  | { readonly ok: true; readonly value: ParsedAudioTranscribeBody }
  | { readonly ok: false; readonly statusCode: number; readonly code: string; readonly error: string };

/** 解析后的 STT 供应商配置结果。 */
type ResolveSttProviderResult =
  | { readonly ok: true; readonly provider: checks.ProviderConfig }
  | { readonly ok: false; readonly statusCode: number; readonly code: string; readonly error: string };

/** 语音转写上游请求使用的 Fetch 运行器签名（兼容代理包装器与回环直连）。 */
type SttFetchRunner = (resource: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** 单次向上游 `/audio/transcriptions` 发起转写请求入参（#783 单对象入参）。 */
interface RequestUpstreamTranscriptionInput {
  readonly endpointUrl: string;                /** 已通过 SEC-05 校验的目标 URL */
  readonly doFetch: SttFetchRunner;            /** 按代理策略绑定的 Fetch 实现 */
  readonly provider: checks.ProviderConfig;    /** 供应商配置（含 apiKey） */
  readonly audioBytes: Buffer;                 /** 解码后的音频字节 */
  readonly baseMime: string;                   /** 归一化音频 MIME */
  readonly modelName: string;                  /** 转写模型名称 */
  readonly language?: string;                  /** 可选语言提示 */
}

/**
 * 校验并解析 POST /api/audio/transcribe 单对象入参，严格拦截超 10 MiB 音频、畸形 Base64 与非法 MIME。
 * @param rawBody Fastify 请求体。
 * @returns 校验通过后的解码音频载荷或对应 400/413 错误描述。
 */
function parseAudioTranscribeBody(rawBody: unknown): ParseAudioTranscribeResult {
  if (!checks.isRecord(rawBody)) {
    return { ok: false, statusCode: 400, code: 'INVALID_AUDIO_INPUT', error: '请求体必须为 JSON 对象' };
  }
  if (typeof rawBody.audioBase64 !== 'string' || rawBody.audioBase64.trim().length === 0) {
    return { ok: false, statusCode: 400, code: 'INVALID_AUDIO_INPUT', error: '缺少非空字段 audioBase64' };
  }

  let rawBase64 = rawBody.audioBase64.trim();
  let inferredMimeFromDataUrl: string | undefined;
  if (rawBase64.slice(0, 5).toLowerCase() === 'data:') {
    const headerScanWindow = rawBase64.slice(0, 256).toLowerCase();
    const base64MarkerIdx = headerScanWindow.indexOf(';base64,');
    if (base64MarkerIdx > 5) {
      const headerMeta = rawBase64.slice(5, base64MarkerIdx);
      const maybeMime = headerMeta.split(';')[0]?.trim();
      if (maybeMime !== undefined && maybeMime.length > 0) {
        inferredMimeFromDataUrl = maybeMime;
      }
      rawBase64 = rawBase64.slice(base64MarkerIdx + ';base64,'.length).trim();
    }
  }

  let rawMime = inferredMimeFromDataUrl ?? 'audio/webm';
  if (rawBody.mimeType !== undefined && rawBody.mimeType !== null) {
    if (typeof rawBody.mimeType !== 'string' || rawBody.mimeType.trim().length === 0) {
      return { ok: false, statusCode: 400, code: 'INVALID_AUDIO_MIME', error: '非法的音频 mimeType 参数' };
    }
    rawMime = rawBody.mimeType.trim();
  }

  const baseMime = (rawMime.split(';')[0] ?? '').trim().toLowerCase();
  if (
    !ALLOWED_AUDIO_BASE_MIME_RE.test(baseMime)
    || baseMime.includes('xml')
    || baseMime.includes('html')
  ) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_AUDIO_MIME',
      error: `不支持的音频 MIME 类型：${rawMime}（仅支持 audio/* 或 video/webm）`,
    };
  }

  const compactBase64 = rawBase64.replace(/\s+/gu, '');
  if (compactBase64.length === 0) {
    return { ok: false, statusCode: 400, code: 'INVALID_AUDIO_INPUT', error: 'audioBase64 内容不能为空' };
  }
  //G 在调用 Buffer.from 分配大块内存前先按 Base64 字符上限截断拦截，防畸形大包 OOM。
  if (compactBase64.length > MAX_AUDIO_BASE64_CHARS) {
    return { ok: false, statusCode: 413, code: 'AUDIO_TOO_LARGE', error: '音频数据超过 10 MiB 大小限制' };
  }
  if (compactBase64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(compactBase64)) {
    return { ok: false, statusCode: 400, code: 'INVALID_AUDIO_BASE64', error: '无效的 audioBase64 编码格式' };
  }

  const audioBytes = Buffer.from(compactBase64, 'base64');
  if (audioBytes.byteLength === 0) {
    return { ok: false, statusCode: 400, code: 'INVALID_AUDIO_INPUT', error: '解码后的音频数据为空' };
  }
  if (audioBytes.byteLength > MAX_AUDIO_TRANSCRIBE_BYTES) {
    return { ok: false, statusCode: 413, code: 'AUDIO_TOO_LARGE', error: '音频大小不能超过 10 MiB' };
  }

  let language: string | undefined;
  if (rawBody.language !== undefined && rawBody.language !== null) {
    if (typeof rawBody.language !== 'string') {
      return { ok: false, statusCode: 400, code: 'INVALID_STT_LANGUAGE', error: '参数 language 必须为字符串' };
    }
    const cleanLang = rawBody.language.trim();
    if (cleanLang.length > 0) {
      if (!SAFE_STT_LANGUAGE_RE.test(cleanLang)) {
        return { ok: false, statusCode: 400, code: 'INVALID_STT_LANGUAGE', error: '参数 language 格式非法' };
      }
      language = cleanLang;
    }
  }

  let providerId: string | undefined;
  if (rawBody.providerId !== undefined && rawBody.providerId !== null) {
    if (typeof rawBody.providerId !== 'string') {
      return { ok: false, statusCode: 400, code: 'INVALID_STT_PROVIDER', error: '参数 providerId 必须为字符串' };
    }
    const cleanProvider = rawBody.providerId.trim();
    if (cleanProvider.length > 0) {
      if (cleanProvider.length > 128 || /[\0\r\n/\\]/u.test(cleanProvider)) {
        return { ok: false, statusCode: 400, code: 'INVALID_STT_PROVIDER', error: '参数 providerId 格式非法' };
      }
      providerId = cleanProvider;
    }
  }

  return {
    ok: true,
    value: {
      audioBytes,    /** 解码后的音频字节缓冲 */
      baseMime,      /** 归一化音频 MIME */
      language,      /** 可选语言标识 */
      providerId,    /** 可选显式供应商 ID */
    },
  };
}

/**
 * 判断单个模型供应商是否具备 OpenAI 兼容语音转写所需配置（合法协议 + 非空 baseUrl + 非空 apiKey）。
 * @param cfg 供应商配置对象。
 * @returns 可用于调用 `/audio/transcriptions` 返回 true。
 */
function isUsableOpenAiSttProvider(cfg: checks.ProviderConfig | undefined): cfg is checks.ProviderConfig {
  if (cfg === undefined) return false;
  if (!OPENAI_STT_COMPATIBLE_APIS.has(cfg.api.trim())) return false;
  if (cfg.baseUrl.trim().length === 0) return false;

  const trimmedKey = cfg.apiKey.trim();
  return trimmedKey.length > 0 && trimmedKey !== '***';
}

/**
 * 判断单个模型供应商配置中是否显式声明了语音转写模型（名称含 `whisper` 或 `transcribe`）。
 * @param cfg 供应商配置对象。
 * @returns 配置了专用 STT 模型返回 true。
 */
function hasDeclaredSttModel(cfg: checks.ProviderConfig): boolean {
  return cfg.models.some((modelId) => /transcribe|whisper/iu.test(modelId.trim()));
}

/**
 * 使用 `new URL` 规范拼接 `/audio/transcriptions` 路径，完整保留原 `baseUrl` 查询参数（如 `?api-version=`）。
 * @param rawBaseUrl 供应商配置的 `base_url` 原文。
 * @returns 通过 SEC-05 校验的目标 URL 对象。
 */
function buildSttTranscriptionEndpointUrl(rawBaseUrl: string): URL {
  const validatedBase = security.validateOutboundUrl(rawBaseUrl.trim(), { allowQuery: true });
  const cleanPathname = validatedBase.pathname.replace(/\/+$/u, '');
  validatedBase.pathname = `${cleanPathname}/audio/transcriptions`;
  return security.validateOutboundUrl(validatedBase.toString(), { allowQuery: true });
}

/**
 * 解析用于语音转文字的 OpenAI 兼容模型供应商：
 * 1) 优先显式 `providerId`；2) 其次优先配置了 `whisper`/`transcribe` 模型的供应商；
 * 3) 其次选择 `openai`/`openai_gifted`；4) 最后回退任意可用的通用 OpenAI 兼容供应商。
 * @param input 供应商映射表与可选显式 providerId（#783 单对象入参）。
 * @returns 选中的供应商配置或 501/400 降级说明。
 */
function resolveSttProvider(input: {
  readonly providers: Readonly<Record<string, checks.ProviderConfig>>;    /** 已加载的模型供应商映射表 */
  readonly requestedProviderId?: string;                                  /** 可选显式指定的供应商 ID */
}): ResolveSttProviderResult {
  if (input.requestedProviderId !== undefined) {
    if (!Object.hasOwn(input.providers, input.requestedProviderId)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'STT_PROVIDER_NOT_FOUND',
        error: `未找到指定的语音转写供应商：${input.requestedProviderId}`,
      };
    }
    const explicitCfg = input.providers[input.requestedProviderId];
    if (!isUsableOpenAiSttProvider(explicitCfg)) {
      return {
        ok: false,
        statusCode: 501,
        code: 'STT_NOT_CONFIGURED',
        error: '当前未配置支持语音转文字的供应商，请先在设置中配置语音转写服务',
      };
    }
    return { ok: true, provider: explicitCfg };
  }

  const preferredIds = ['openai', 'openai_gifted'] as const;
  const usableProviders = Object.values(input.providers).filter((cfg) => isUsableOpenAiSttProvider(cfg));

  //M 1. 优先筛选配置了 whisper/transcribe 专职转写模型的可用供应商（其中优先 openai / openai_gifted）。
  for (const preferredId of preferredIds) {
    const preferredCfg = input.providers[preferredId];
    if (Object.hasOwn(input.providers, preferredId) && isUsableOpenAiSttProvider(preferredCfg)) {
      if (hasDeclaredSttModel(preferredCfg)) return { ok: true, provider: preferredCfg };
    }
  }
  for (const candidate of usableProviders) {
    if (hasDeclaredSttModel(candidate)) return { ok: true, provider: candidate };
  }

  //M 2. 其次选择默认 OpenAI 供应商（openai / openai_gifted）。
  for (const preferredId of preferredIds) {
    if (!Object.hasOwn(input.providers, preferredId)) {
      continue;
    }
    const preferredCfg = input.providers[preferredId];
    if (isUsableOpenAiSttProvider(preferredCfg)) return { ok: true, provider: preferredCfg };
  }

  //M 3. 最后回退通用 OpenAI 兼容供应商。
  const fallbackProvider = usableProviders[0];
  if (fallbackProvider !== undefined) return { ok: true, provider: fallbackProvider };

  return {
    ok: false,
    statusCode: 501,
    code: 'STT_NOT_CONFIGURED',
    error: '当前未配置支持语音转文字的供应商，请先在设置中配置语音转写服务',
  };
}

/**
 * 按供应商声明列表挑选语音转写模型名（默认 `gpt-4o-mini-transcribe`）。
 * @param provider 已选定的供应商配置。
 * @returns 默认使用的 STT 模型名。
 */
function pickInitialSttModel(provider: checks.ProviderConfig): string {
  if (provider.models.includes(STT_DEFAULT_MODEL)) return STT_DEFAULT_MODEL;
  if (provider.models.includes(STT_FALLBACK_MODEL)) return STT_FALLBACK_MODEL;

  for (const modelId of provider.models) {
    const clean = modelId.trim();
    if (/transcribe|whisper/iu.test(clean)) return clean;
  }
  return STT_DEFAULT_MODEL;
}

/**
 * 脱敏语音转写上游错误文本（SEC-02：遮蔽 apiKey、Bearer 与 sk-* 凭证）。
 * @param rawText 原始异常或响应文本。
 * @param apiKey 供应商 API Key。
 * @returns 已脱敏并截断的安全错误信息。
 */
function sanitizeSttErrorText(rawText: string, apiKey: string): string {
  let sanitized = rawText.replace(/[\r\n]+/gu, ' ').trim();
  const cleanKey = apiKey.trim();
  if (cleanKey.length > 0) {
    sanitized = sanitized.replaceAll(cleanKey, '***');
    const encodedKey = encodeURIComponent(cleanKey);
    if (encodedKey.length > 0) {
      sanitized = sanitized.replaceAll(encodedKey, '***');
    }
  }
  sanitized = sanitized.replace(STT_BEARER_SECRET_RE, 'Bearer ***');
  sanitized = sanitized.replace(STT_SK_SECRET_RE, '***');
  if (sanitized.length > 320) return `${sanitized.slice(0, 320)}...`;

  return sanitized;
}

/**
 * 按字节上限安全读取语音转写上游响应正文并执行 UTF-8 解码。
 * @param response Fetch HTTP 响应对象。
 * @param apiKey 需要遮蔽的密钥。
 * @returns UTF-8 响应文本。
 */
async function readSttResponseText(response: Response, apiKey: string): Promise<string> {
  const lenHeader = response.headers.get('content-length');
  if (lenHeader !== null && /^\d+$/u.test(lenHeader.trim())) {
    if (Number(lenHeader.trim()) > STT_MAX_RESPONSE_BYTES) {
      throw new security.SecurityError('SEC-05', 502, '语音转写上游响应体积超出安全上限');
    }
  }
  if (response.body === null) {
    const rawArrayBuf = await response.arrayBuffer();
    const buf = Buffer.from(rawArrayBuf);
    if (buf.byteLength > STT_MAX_RESPONSE_BYTES) {
      throw new security.SecurityError('SEC-05', 502, '语音转写上游响应体积超出安全上限');
    }
    return buf.toString('utf8');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) {
        break;
      }
      totalBytes += step.value.byteLength;
      if (totalBytes > STT_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new security.SecurityError('SEC-05', 502, '语音转写上游流式响应超出安全上限');
      }
      chunks.push(step.value);
    }
  } catch (err: unknown) {
    if (err instanceof security.SecurityError) {
      throw err;
    }
    const safeMsg = sanitizeSttErrorText(parsers.getErrorMessage(err), apiKey);
    throw new Error(`读取语音转写响应失败：${safeMsg}`, { cause: err });
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 发起单次 multipart/form-data 语音转写请求并解析结果或脱敏错误。
 * @param input 请求上下文与音频字节缓冲。
 * @returns HTTP 状态码与解析文本或脱敏错误详情。
 */
async function requestUpstreamTranscription(
  input: RequestUpstreamTranscriptionInput,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly statusCode: number; readonly errorText: string }
> {
  const fileExt = AUDIO_MIME_TO_EXT[input.baseMime] ?? 'webm';
  const formData = new FormData();
  const audioBlob = new Blob([new Uint8Array(input.audioBytes)], { type: input.baseMime });
  formData.append('file', audioBlob, `recording.${fileExt}`);
  formData.append('model', input.modelName);
  if (input.language !== undefined && input.language.length > 0) {
    formData.append('language', input.language);
  }

  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    timeoutController.abort();
  }, STT_REQUEST_TIMEOUT_MS);
  timeoutHandle.unref();

  try {
    const upstreamRes = await input.doFetch(input.endpointUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.provider.apiKey}`,
        accept: 'application/json',
      },
      body: formData,
      signal: timeoutController.signal,
      redirect: 'manual',
    });
    security.assertNoOutboundRedirect(upstreamRes);

    const rawText = await readSttResponseText(upstreamRes, input.provider.apiKey);
    if (!upstreamRes.ok) {
      let errDetail = sanitizeSttErrorText(rawText, input.provider.apiKey);
      if (errDetail.length === 0) {
        errDetail = `HTTP ${String(upstreamRes.status)}`;
      }
      return { ok: false, statusCode: upstreamRes.status, errorText: errDetail };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return { ok: false, statusCode: 502, errorText: '语音转写服务返回了非 JSON 响应' };
    }
    if (!checks.isRecord(parsedJson) || typeof parsedJson.text !== 'string') {
      return { ok: false, statusCode: 502, errorText: '语音转写响应缺少有效 text 字段' };
    }
    return { ok: true, text: parsedJson.text.trim() };
  } catch (err: unknown) {
    if (err instanceof security.SecurityError) {
      throw err;
    }
    return {
      ok: false,
      statusCode: 502,
      errorText: `语音转写请求失败：${sanitizeSttErrorText(parsers.getErrorMessage(err), input.provider.apiKey)}`,
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * 注册 `POST /api/audio/transcribe` 语音转文字路由。
 * @param deps 路由共享依赖对象。
 */
export function registerAudioTranscribeRoute(deps: routeTypes.WebApiRouteDeps): void {
  const app = deps.server.getFastify();

  //M 8. POST /api/audio/transcribe：受 SEC-01 保护的语音转文字兜底接口（拒 guest/worker_relay，≤10 MiB）。
  app.post('/api/audio/transcribe', { bodyLimit: AUDIO_TRANSCRIBE_ROUTE_BODY_LIMIT }, async (req, reply) => {
    const requestAuth = deps.server.getRequestAuth(req);
    security.requireVerified(requestAuth);
    if (requestAuth.role === 'guest' || requestAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, '当前角色无权使用语音转文字接口');
    }

    const parsedAudio = parseAudioTranscribeBody(req.body);
    if (!parsedAudio.ok) {
      await reply.code(parsedAudio.statusCode).send({
        ok: false,
        code: parsedAudio.code,
        error: parsedAudio.error,
      });
      return;
    }

    const resolvedProvider = resolveSttProvider({
      providers: deps.ctx.resources.config.providers,
      requestedProviderId: parsedAudio.value.providerId,
    });
    if (!resolvedProvider.ok) {
      await reply.code(resolvedProvider.statusCode).send({
        ok: false,
        code: resolvedProvider.code,
        error: resolvedProvider.error,
      });
      return;
    }

    const provider = resolvedProvider.provider;
    const parsedUrl = buildSttTranscriptionEndpointUrl(provider.baseUrl);
    const proxyPolicy = netProxy.resolveProviderProxyPolicy({
      rawProxy: provider.proxy,
      providerId: provider.id,
    });
    if (proxyPolicy.mode === 'url') {
      netProxy.assertProxiedTargetAllowed(parsedUrl.toString(), { allowQuery: true });
    }
    if (proxyPolicy.mode !== 'url') {
      await security.assertSafeResolvedAddress(parsedUrl.hostname);
    }

    const providerFetch = netProxy.createProviderFetch({ policy: proxyPolicy });
    let doFetch: SttFetchRunner = globalThis.fetch;
    if (providerFetch !== undefined) {
      doFetch = providerFetch;
    }
    if (providerFetch === undefined && security.isLoopbackHostLiteral(parsedUrl.hostname)) {
      doFetch = netProxy.fetchLoopbackDirect;
    }

    let modelName = pickInitialSttModel(provider);
    let sttResult = await requestUpstreamTranscription({
      endpointUrl: parsedUrl.toString(),
      doFetch,
      provider,
      audioBytes: parsedAudio.value.audioBytes,
      baseMime: parsedAudio.value.baseMime,
      modelName,
      language: parsedAudio.value.language,
    });

    const shouldRetryWithWhisper =
      !sttResult.ok
      && modelName === STT_DEFAULT_MODEL
      && (sttResult.statusCode === 400 || sttResult.statusCode === 404)
      && /model/iu.test(sttResult.errorText);
    if (shouldRetryWithWhisper) {
      modelName = STT_FALLBACK_MODEL;
      sttResult = await requestUpstreamTranscription({
        endpointUrl: parsedUrl.toString(),
        doFetch,
        provider,
        audioBytes: parsedAudio.value.audioBytes,
        baseMime: parsedAudio.value.baseMime,
        modelName,
        language: parsedAudio.value.language,
      });
    }

    if (!sttResult.ok) {
      await reply.code(502).send({
        ok: false,
        code: 'STT_UPSTREAM_ERROR',
        error: sttResult.errorText,
      });
      return;
    }

    await reply.code(200).send({
      ok: true,
      text: sttResult.text,
      providerId: provider.id,
      model: modelName,
    });
  });
}
