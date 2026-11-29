/**
 * 原生文生图与文本配音工具核心模块（Cordis Service: mediaGen，归属 runtime-tools 插件）：
 * 1. 向 ctx.tools 注册 `image_generate` 与 `tts_generate` 两个单对象入参工具（`#783`）；
 * 2. 自动解析 OpenAI 兼容供应商（默认优先 `openai_gifted`），强制经 `NetProxy.createProviderFetch`
 *    透传供应商级出站代理策略（如 `http://127.0.0.1:7892` 或 `direct`），彻底避免全局 `HTTP_PROXY` 污染；
 * 3. 严格执行 SEC-02（错误/日志全量脱敏 apiKey）、SEC-03（单段安全文件名 + realpath 边界核验 + 原子写盘）
 *    与 SEC-05（外联 URL 校验 + 禁 3xx 重定向 + 32MB 体积上限与 MIME 白名单校验）；
 * 4. 统一落盘至 `<dataDir>/media-gen/YYYY-MM-DD/<safeName>.<ext>` 并输出 `[图片] @<absPath>` / `[音频] @<absPath>`。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Session } from '../../Sessions.ts';
import * as checks from '../../utils/Checks.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as security from '../../utils/Security.ts';

declare module 'cordis' {
  interface Context {
    mediaGen: MediaGenService;  /** 原生文生图与文本配音工具服务 */
  }
}

/** 媒体文件相对数据目录的统一落盘根目录名。 */
export const MEDIA_GEN_ROOT_SUBDIR = 'media-gen';

/** 默认文生图模型名称。 */
export const DEFAULT_IMAGE_MODEL = 'gpt-image-2.6-sunburst';

/** 默认文本配音（TTS）模型名称。 */
export const DEFAULT_TTS_MODEL = 'gpt-4o-mini-tts';

/** 默认 TTS 发音人音色。 */
export const DEFAULT_TTS_VOICE = 'alloy';

/** 默认 TTS 输出音频格式。 */
export const DEFAULT_TTS_FORMAT: TtsAudioFormat = 'mp3';

/** 文生图提示词最大字符长度上限（对齐 GPT Image 系列 32000 字符上限）。 */
const MAX_IMAGE_PROMPT_CHARS = 32_000;

/** 文本配音输入最大字符长度上限（对齐 OpenAI TTS 4096 字符上限）。 */
const MAX_TTS_INPUT_CHARS = 4_096;

/** TTS 语音风格指令最大字符长度上限。 */
const MAX_TTS_INSTRUCTIONS_CHARS = 4_096;

/** 媒体接口请求默认超时上限（120 秒）。 */
const DEFAULT_MEDIA_REQUEST_TIMEOUT_MS = 120_000;

/** 文生图 JSON 响应体读取字节上限（48MB，容纳 32MB 图片经 Base64 膨胀约 4/3 倍的载荷）。 */
const MAX_IMAGE_JSON_RESPONSE_BYTES = 48 * 1024 * 1024;

/** 上游非 2xx 错误响应读取的最大字节数（仅摘取安全摘要防内存膨胀）。 */
const MAX_ERROR_BODY_BYTES = 16 * 1024;

/** 单条错误摘要对外暴露的最大字符数。 */
const MAX_ERROR_SUMMARY_CHARS = 400;

/** 安全输出文件名主干最大保留字符数。 */
const MAX_SAFE_FILE_STEM_CHARS = 80;

/** 允许的文生图尺寸集合。 */
export type ImageGenerateSize = '1024x1024' | '1024x1536' | '1536x1024';

/** 允许的文生图质量档位集合。 */
export type ImageGenerateQuality = 'low' | 'medium' | 'high' | 'auto';

/** 允许的 TTS 输出音频格式集合。 */
export type TtsAudioFormat = 'mp3' | 'wav';

/** 文生图尺寸白名单集合。 */
const ALLOWED_IMAGE_SIZES = new Set<string>(['1024x1024', '1024x1536', '1536x1024']);

/** 文生图质量档位白名单集合。 */
const ALLOWED_IMAGE_QUALITIES = new Set<string>(['low', 'medium', 'high', 'auto']);

/** TTS 输出音频格式白名单集合。 */
const ALLOWED_TTS_FORMATS = new Set<string>(['mp3', 'wav']);

/** 支持 OpenAI 兼容 `/images/generations` 与 `/audio/speech` 的供应商协议集合。 */
const OPENAI_COMPATIBLE_APIS = new Set<string>([
  'openai-completions',        /** OpenAI Chat Completions 兼容端点 */
  'openai-responses',          /** OpenAI Responses 兼容端点 */
  'openai-codex-responses',    /** OpenAI Codex Responses 兼容端点 */
  'openai',                    /** 通用 OpenAI 兼容标识 */
]);

/** 可下载远程图片 MIME 到安全扩展名的映射表。 */
const IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',      /** PNG 位图 */
  'image/jpeg': 'jpg',     /** JPEG 图片 */
  'image/webp': 'webp',    /** WebP 图片 */
  'image/gif': 'gif',      /** GIF 动图 */
};

/** TTS 格式到标准校验 MIME 与扩展名的映射表。 */
const TTS_FORMAT_TO_MIME: Readonly<Record<TtsAudioFormat, string>> = {
  mp3: 'audio/mpeg',    /** MP3 音频标准 MIME */
  wav: 'audio/wav',     /** WAV 音频标准 MIME */
};

/** 媒体文件下载与工具结果中需要剥离的已知媒体扩展名正则。 */
const KNOWN_MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|gif|mp3|wav|opus|ogg|m4a)$/iu;

/** 匹配常见 `Bearer <token>` 凭据文本（用于 SEC-02 错误日志全量脱敏）。 */
const BEARER_SECRET_RE = /Bearer\s+[A-Za-z0-9._\-+/=]+/giu;

/** 匹配常见 `sk-*` API 密钥格式文本（用于 SEC-02 错误日志兜底脱敏）。 */
const SK_TOKEN_SECRET_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/gu;

/** 媒体生成运行时可选配置。 */
interface MediaGenRuntimeConfig {
  readonly requestTimeoutMs: number;    /** 上游生图/配音请求超时毫秒数 */
}

/** `image_generate` 工具与服务单对象入参（遵循 `#783` 规范）。 */
export interface ImageGenerateInput {
  readonly session?: Session;                  /** 可选关联会话实例（辅助推导默认供应商） */
  readonly prompt: string;                     /** 生成图片的文本提示词（必填，非空） */
  readonly model?: string;                     /** 可选生图模型（默认 gpt-image-2.6-sunburst） */
  readonly provider?: string;                  /** 可选供应商 ID（默认优先 openai_gifted） */
  readonly size?: ImageGenerateSize;           /** 可选图片尺寸 */
  readonly quality?: ImageGenerateQuality;     /** 可选画质档位 */
  readonly filename?: string;                  /** 可选单段输出文件名（禁穿越与分隔符） */
  readonly signal?: AbortSignal;               /** 可选外部中止信号 */
}

/** `tts_generate` 工具与服务单对象入参（遵循 `#783` 规范）。 */
export interface TtsGenerateInput {
  readonly session?: Session;          /** 可选关联会话实例（辅助推导默认供应商） */
  readonly input: string;              /** 待合成为语音的文本内容（必填，非空） */
  readonly model?: string;             /** 可选 TTS 模型（默认 gpt-4o-mini-tts） */
  readonly provider?: string;          /** 可选供应商 ID（默认优先 openai_gifted） */
  readonly voice?: string;             /** 可选发音人音色（默认 alloy） */
  readonly instructions?: string;      /** 可选语音风格或语速情绪指令 */
  readonly format?: TtsAudioFormat;    /** 可选音频格式（mp3 / wav，默认 mp3） */
  readonly filename?: string;          /** 可选单段输出文件名（禁穿越与分隔符） */
  readonly signal?: AbortSignal;       /** 可选外部中止信号 */
}

/** 文生图与文本配音执行成功的结构化结果。 */
export interface MediaGenResult {
  readonly filePath: string;        /** 落盘文件的绝对真实路径 */
  readonly relativePath: string;    /** 相对数据目录的路径（media-gen/YYYY-MM-DD/<safeName>） */
  readonly providerId: string;      /** 实际使用的供应商 ID */
  readonly model: string;           /** 实际使用的模型名称 */
  readonly mimeType: string;        /** 产出媒体 MIME 类型 */
  readonly byteLength: number;      /** 落盘文件字节数 */
  readonly tagLine: string;         /** 规范输出标签（`[图片] @<absPath>` 或 `[音频] @<absPath>`） */
}

/** `mountMediaGen` 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountMediaGenInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** 解析后的供应商请求上下文。 */
interface ResolvedMediaProvider {
  readonly providerConfig: checks.ProviderConfig;        /** 已匹配的供应商配置 */
  readonly proxyPolicy: netProxy.ProviderProxyPolicy;    /** 归一化出站代理策略 */
}

/** 构造请求级 fetch 与目标 URL 的单对象入参（遵循 `#783` 规范）。 */
interface ExecuteMediaRequestInput {
  readonly endpointUrl: string;                          /** 校验通过的接口完整 URL */
  readonly method: 'POST' | 'GET';                       /** HTTP 请求方法 */
  readonly headers?: Record<string, string>;             /** 请求头映射 */
  readonly body?: string;                                /** 可选 JSON 请求体文本 */
  readonly proxyPolicy: netProxy.ProviderProxyPolicy;    /** 供应商出站代理策略 */
  readonly apiKey: string;                               /** 供应商访问密钥（仅用于错误脱敏） */
  readonly timeoutMs: number;                            /** 请求超时毫秒数 */
  readonly signal?: AbortSignal;                         /** 可选外部中止信号 */
  readonly allowQuery?: boolean;                         /** 是否显式放行 URL 查询串（远程图片签名链接用） */
}

/** 原子落盘单对象入参（遵循 `#783` 规范）。 */
interface WriteGeneratedMediaFileInput {
  readonly ctx: cordis.Context;       /** Cordis 上下文句柄 */
  readonly bytes: Buffer;             /** 已过 32MB/MIME 校验的媒体字节缓冲 */
  readonly safeFileName: string;      /** 单段安全文件名 */
}

/**
 * 解析并校验 media-gen 模块运行期配置。
 * @param rawConfig 可选插件配置对象。
 * @returns 归一化配置快照。
 */
function parseMediaGenConfig(rawConfig: unknown): MediaGenRuntimeConfig {
  let requestTimeoutMs = DEFAULT_MEDIA_REQUEST_TIMEOUT_MS;
  if (checks.isRecord(rawConfig)) {
    const rawTimeout = rawConfig.requestTimeoutMs ?? rawConfig.request_timeout_ms;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      requestTimeoutMs = Math.floor(rawTimeout);
    }
  }
  return {
    requestTimeoutMs,    /** 上游媒体生成请求超时上限 */
  };
}

/**
 * 对错误文本与上游异常摘要执行 SEC-02 全量脱敏，严禁泄露任何 apiKey 或 Bearer 凭据。
 * @param rawText 原始错误文本。
 * @param apiKey 供应商 API Key（可为空串）。
 * @returns 已脱敏并截断至安全长度的错误描述。
 */
export function sanitizeMediaErrorText(rawText: string, apiKey: string): string {
  let sanitized = rawText.replace(/[\r\n]+/gu, ' ').trim();
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length > 0) {
    sanitized = sanitized.replaceAll(trimmedKey, '***');
    const encodedKey = encodeURIComponent(trimmedKey);
    if (encodedKey.length > 0) {
      sanitized = sanitized.replaceAll(encodedKey, '***');
    }
  }
  sanitized = sanitized.replace(BEARER_SECRET_RE, 'Bearer ***');
  sanitized = sanitized.replace(SK_TOKEN_SECRET_RE, '***');
  if (sanitized.length > MAX_ERROR_SUMMARY_CHARS) {
    return `${sanitized.slice(0, MAX_ERROR_SUMMARY_CHARS)}...`;
  }
  return sanitized;
}

/**
 * 从未知异常中提取经 SEC-02 脱敏的安全错误消息。
 * @param error 捕获的异常对象。
 * @param apiKey 需要遮蔽的供应商密钥。
 * @returns 脱敏后的错误文本。
 */
function getSanitizedErrorMessage(error: unknown, apiKey: string): string {
  let rawMessage = String(error);
  if (error instanceof Error) {
    rawMessage = error.message;
  }
  return sanitizeMediaErrorText(rawMessage, apiKey);
}

/**
 * 生成按天分片的日期目录名 `YYYY-MM-DD`。
 * @param nowMs 毫秒时间戳。
 * @returns `YYYY-MM-DD` 目录名。
 */
function formatMediaDateFolder(nowMs: number): string {
  const dt = new Date(nowMs);
  const year = String(dt.getFullYear());
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 将本地落盘路径格式化为前端内联媒体可识别的 `@<路径>` 令牌（含空白符时自动加双引号）。
 * @param savedPath 磁盘绝对路径。
 * @returns `@<路径>` 或 `@"<路径>"`。
 */
function formatMediaMentionPath(savedPath: string): string {
  if (/\s/u.test(savedPath)) return `@"${savedPath}"`;

  return `@${savedPath}`;
}

/**
 * 校验并构造 SEC-03 单段安全媒体文件名，严厉拦截 `..`、斜杠/反斜杠、盘符与空字节。
 * @param input 用户可选 filename、默认前缀、目标扩展名与毫秒时间戳。
 * @returns 单段安全文件名（必定不含任何目录分隔符）。
 */
function buildSafeMediaFileName(input: {
  readonly rawFilename?: string;      /** 用户可选自定义文件名 */
  readonly defaultPrefix: string;     /** 自动生成文件名前缀 */
  readonly extension: string;         /** 规范小写扩展名（不含点号） */
  readonly nowMs: number;             /** 当前毫秒时间戳 */
}): string {
  const cleanExt = input.extension.replace(/^\.+/u, '').toLowerCase();
  if (input.rawFilename === undefined) {
    const randomTag = crypto.randomBytes(3).toString('hex');
    return `${input.defaultPrefix}_${String(input.nowMs)}_${randomTag}.${cleanExt}`;
  }

  if (input.rawFilename.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '文件名禁止包含非法空字节');
  }

  const trimmed = input.rawFilename.trim();
  if (trimmed.length === 0) {
    const randomTag = crypto.randomBytes(3).toString('hex');
    return `${input.defaultPrefix}_${String(input.nowMs)}_${randomTag}.${cleanExt}`;
  }

  //G SEC-03：拒绝任何目录穿越段 `..`、正反斜杠、Windows 盘符或单点 `.` 路径。
  const hasTraversalOrSep =
    trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('..')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /^[A-Za-z]:/u.test(trimmed);
  if (hasTraversalOrSep) {
    throw new security.SecurityError('SEC-03', 403, `禁止在 filename 中包含路径穿越段或路径分隔符：${trimmed}`);
  }

  const withoutKnownExt = trimmed.replace(KNOWN_MEDIA_EXT_RE, '');
  const sanitizedStem = withoutKnownExt
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/gu, '_')
    .replace(/_+/gu, '_')
    .replace(/^[._]+|[._]+$/gu, '')
    .slice(0, MAX_SAFE_FILE_STEM_CHARS);
  if (sanitizedStem.length === 0 || sanitizedStem === '.' || sanitizedStem === '..') {
    throw new security.SecurityError('SEC-03', 400, `非法的输出文件名：${trimmed}`);
  }

  return `${sanitizedStem}.${cleanExt}`;
}

/**
 * 依据图片二进制魔数推断安全图片 MIME 与扩展名，未识别时默认按 PNG 处理。
 * @param imageBytes 解码后的图片字节缓冲。
 * @returns 安全的 `{ mimeType, extension }`。
 */
function detectDecodedImageFormat(imageBytes: Buffer): { readonly mimeType: string; readonly extension: string } {
  //M PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    imageBytes.byteLength >= 8
    && imageBytes[0] === 0x89
    && imageBytes[1] === 0x50
    && imageBytes[2] === 0x4e
    && imageBytes[3] === 0x47
  ) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  //M JPEG: FF D8 FF
  if (imageBytes.byteLength >= 3 && imageBytes[0] === 0xff && imageBytes[1] === 0xd8 && imageBytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  //M WEBP: RIFF....WEBP
  if (
    imageBytes.byteLength >= 12
    && imageBytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && imageBytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  //M GIF: GIF87a / GIF89a
  if (imageBytes.byteLength >= 6 && imageBytes.subarray(0, 4).toString('ascii') === 'GIF8') {
    return { mimeType: 'image/gif', extension: 'gif' };
  }
  return { mimeType: 'image/png', extension: 'png' };
}

/**
 * 归一化并校验音频响应 MIME 类型（防夹带 HTML/SVG/脚本等危险响应）。
 * @param rawContentType HTTP `Content-Type` 响应头原文。
 * @param expectedFormat 期望的 TTS 输出格式（`mp3` / `wav`）。
 * @returns 归整后的安全标准音频 MIME。
 */
function normalizeAudioContentType(rawContentType: string, expectedFormat: TtsAudioFormat): string {
  const baseMime = rawContentType.split(';')[0].trim().toLowerCase();
  if (baseMime === 'audio/mp3' || baseMime === 'audio/x-mpeg') return 'audio/mpeg';
  if (baseMime === 'audio/wave' || baseMime === 'audio/x-wav') return 'audio/wav';
  if (baseMime.length > 0) return baseMime;

  return TTS_FORMAT_TO_MIME[expectedFormat];
}

/**
 * 从可选会话当前模型标识中提取前缀供应商 ID（形如 `providerId/modelId`）。
 * @param session 可选会话实例。
 * @returns 提取出的供应商 ID 或 undefined。
 */
function getSessionProviderId(session: Session | undefined): string | undefined {
  if (session === undefined) return undefined;

  const modelText = session.row.model.trim();
  const slashIdx = modelText.indexOf('/');
  if (slashIdx <= 0) return undefined;

  return modelText.slice(0, slashIdx).trim();
}

/**
 * 判断供应商配置是否为有效的 OpenAI 兼容端点（具备非空 `baseUrl` 且协议兼容）。
 * @param cfg 供应商配置对象。
 * @returns 可用于生图/配音返回 true。
 */
function isUsableOpenAiProvider(cfg: checks.ProviderConfig | undefined): cfg is checks.ProviderConfig {
  if (cfg === undefined) return false;
  if (cfg.baseUrl.trim().length === 0) return false;

  return OPENAI_COMPATIBLE_APIS.has(cfg.api.trim());
}

/**
 * 依据显式 `provider` 入参或自动优先级解析供应商配置与代理策略。
 * @param providers 全部已加载供应商映射表。
 * @param requestedProvider 用户显式传入的供应商 ID（可选）。
 * @param session 可选会话实例。
 * @returns 已校验代理策略的供应商解析结果。
 */
function resolveMediaProvider(
  providers: Readonly<Record<string, checks.ProviderConfig>>,
  requestedProvider: string | undefined,
  session: Session | undefined,
): ResolvedMediaProvider {
  let chosen: checks.ProviderConfig | undefined;

  if (requestedProvider !== undefined && requestedProvider.trim().length > 0) {
    const cleanId = requestedProvider.trim();
    if (!Object.hasOwn(providers, cleanId)) {
      throw new Error(`未找到指定的模型供应商：${cleanId}`);
    }
    chosen = providers[cleanId];
    if (chosen.baseUrl.trim().length === 0) {
      throw new security.SecurityError('SEC-05', 400, `供应商 ${cleanId} 缺少 base_url 配置`);
    }
    if (!OPENAI_COMPATIBLE_APIS.has(chosen.api.trim())) {
      throw new Error(`供应商 ${cleanId} 的协议（${chosen.api}）不支持 OpenAI 兼容生图/配音接口`);
    }
  }

  if (chosen === undefined) {
    //M 优先级：openai_gifted -> openai -> 会话绑定供应商 -> 带 apiKey 的 OpenAI 兼容供应商 -> 任意可用供应商。
    const candidateIds: string[] = ['openai_gifted', 'openai'];
    const sessionProviderId = getSessionProviderId(session);
    if (sessionProviderId !== undefined) {
      candidateIds.push(sessionProviderId);
    }
    for (const candidateId of candidateIds) {
      if (!Object.hasOwn(providers, candidateId)) {
        continue;
      }
      const candidate = providers[candidateId];
      if (isUsableOpenAiProvider(candidate)) {
        chosen = candidate;
        break;
      }
    }
  }

  if (chosen === undefined) {
    const allProviders = Object.values(providers);
    for (const candidate of allProviders) {
      if (isUsableOpenAiProvider(candidate) && candidate.apiKey.trim().length > 0) {
        chosen = candidate;
        break;
      }
    }
    if (chosen === undefined) {
      for (const candidate of allProviders) {
        if (isUsableOpenAiProvider(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
  }

  if (chosen === undefined) {
    throw new Error('未找到可用的 OpenAI 兼容生图/配音供应商（请配置 providers.openai_gifted 或指定 provider）');
  }

  const proxyPolicy = netProxy.resolveProviderProxyPolicy({
    rawProxy: chosen.proxy,    /** 供应商独立出站代理配置 */
    providerId: chosen.id,     /** 所属供应商 ID */
  });
  return {
    providerConfig: chosen,    /** 选定的供应商配置 */
    proxyPolicy,               /** 归一化后的代理策略 */
  };
}

/**
 * 拼接并校验 OpenAI 兼容子路径 URL（`SEC-05` 外链与代理目标协议校验）。
 * @param baseUrl 供应商根地址。
 * @param endpointPath 子接口相对路径（如 `/images/generations`）。
 * @param proxyPolicy 当前供应商代理策略。
 * @returns 校验通过的标准端点 URL 字符串。
 */
function buildValidatedEndpointUrl(
  baseUrl: string,
  endpointPath: string,
  proxyPolicy: netProxy.ProviderProxyPolicy,
): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/u, '');
  const rawEndpoint = `${cleanBase}${endpointPath}`;
  const parsed = security.validateOutboundUrl(rawEndpoint);
  if (proxyPolicy.mode === 'url') {
    netProxy.assertProxiedTargetAllowed(parsed.toString());
  }
  return parsed.toString();
}

/**
 * 按字节上限安全读取 Fetch 响应体，预先核验 `Content-Length` 并在流式接收中随时熔断防内存 DoS。
 * @param response HTTP Fetch 响应对象。
 * @param maxBytes 允许的最大字节上限。
 * @param apiKey 需要遮蔽的密钥（异常兜底脱敏用）。
 * @returns 完整字节缓冲。
 */
async function readResponseBytesWithLimit(response: Response, maxBytes: number, apiKey: string): Promise<Buffer> {
  const contentLenHeader = response.headers.get('content-length');
  if (contentLenHeader !== null && /^\d+$/u.test(contentLenHeader.trim())) {
    const declaredLen = Number(contentLenHeader.trim());
    if (declaredLen > maxBytes) {
      throw new security.SecurityError(
        'SEC-05',
        413,
        `远端媒体响应体积超出上限（${String(declaredLen)} > ${String(maxBytes)} bytes）`,
      );
    }
  }

  if (response.body === null) {
    const rawArrayBuf = await response.arrayBuffer();
    const fallbackBuf = Buffer.from(rawArrayBuf);
    if (fallbackBuf.byteLength > maxBytes) {
      throw new security.SecurityError('SEC-05', 413, `远端媒体响应体积超出上限：${String(fallbackBuf.byteLength)} bytes`);
    }
    return fallbackBuf;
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
      const chunk = step.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new security.SecurityError(
          'SEC-05',
          413,
          `远端媒体流式响应体积超出上限（>${String(maxBytes)} bytes）`,
        );
      }
      chunks.push(chunk);
    }
  } catch (err: unknown) {
    if (err instanceof security.SecurityError) {
      throw err;
    }
    throw new Error(`读取上游媒体响应流失败：${getSanitizedErrorMessage(err, apiKey)}`, { cause: err });
  }

  return Buffer.concat(chunks);
}

/**
 * 从上游错误响应体中提取经 SEC-02 脱敏的可读错误信息。
 * @param response 非 2xx HTTP 响应对象。
 * @param apiKey 供应商 API Key。
 * @returns 脱敏后的错误描述字符串。
 */
async function readSanitizedHttpError(response: Response, apiKey: string): Promise<string> {
  let bodyText: string;
  try {
    const rawBuf = await readResponseBytesWithLimit(response, MAX_ERROR_BODY_BYTES, apiKey);
    bodyText = rawBuf.toString('utf8').trim();
  } catch (err: unknown) {
    bodyText = getSanitizedErrorMessage(err, apiKey);
  }

  if (bodyText.length === 0) return `HTTP ${String(response.status)} ${response.statusText}`.trim();

  try {
    const parsedJson: unknown = JSON.parse(bodyText);
    const maskedJson = security.maskSecretKeys(parsedJson);
    const isErrObj =
      checks.isRecord(maskedJson) && checks.isRecord(maskedJson.error) && typeof maskedJson.error.message === 'string';
    if (isErrObj) {
      const errMsg = (maskedJson.error as { readonly message: string }).message;
      return `HTTP ${String(response.status)}: ${sanitizeMediaErrorText(errMsg, apiKey)}`;
    }
    if (checks.isRecord(maskedJson) && typeof maskedJson.message === 'string') {
      return `HTTP ${String(response.status)}: ${sanitizeMediaErrorText(maskedJson.message, apiKey)}`;
    }
    return `HTTP ${String(response.status)}: ${sanitizeMediaErrorText(JSON.stringify(maskedJson), apiKey)}`;
  } catch {
    return `HTTP ${String(response.status)}: ${sanitizeMediaErrorText(bodyText, apiKey)}`;
  }
}

/**
 * 通过 `NetProxy.createProviderFetch` 发起单次受 SEC-05 保护的 HTTP 请求（禁自动 3xx 跳转 + 超时熔断 + 脱敏）。
 * @param input 请求方法、目标 URL、代理策略、请求头与超时配置。
 * @returns 已拦截 3xx 重定向的 Response 对象。
 */
async function executeMediaRequest(input: ExecuteMediaRequestInput): Promise<Response> {
  const parsedUrl = security.validateOutboundUrl(input.endpointUrl, { allowQuery: input.allowQuery });
  if (input.proxyPolicy.mode === 'url') {
    if (parsedUrl.protocol !== 'https:') {
      throw new security.SecurityError('SEC-05', 403, '经代理访问的目标 URL 必须使用 https: 协议');
    }
    if (security.isBlockedOutboundHost(parsedUrl.hostname) || security.isLoopbackHostLiteral(parsedUrl.hostname)) {
      throw new security.SecurityError('SEC-05', 403, `经代理出站禁止访问回环或受禁地址：${parsedUrl.hostname}`);
    }
  }

  if (input.proxyPolicy.mode !== 'url') {
    await security.assertSafeResolvedAddress(parsedUrl.hostname);
  }

  //M 构造请求级 fetch：proxy=url/direct 严格走 NetProxy.createProviderFetch；inherit 回环走 fetchLoopbackDirect。
  type SimpleFetchRunner = (resource: RequestInfo | URL, reqInit?: RequestInit) => Promise<Response>;
  const providerFetch = netProxy.createProviderFetch({ policy: input.proxyPolicy });
  let doFetch: SimpleFetchRunner = globalThis.fetch;
  if (providerFetch !== undefined) {
    doFetch = providerFetch;
  }
  if (providerFetch === undefined && security.isLoopbackHostLiteral(parsedUrl.hostname)) {
    doFetch = netProxy.fetchLoopbackDirect;
  }

  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    timeoutController.abort();
  }, input.timeoutMs);
  const onParentAbort = (): void => {
    timeoutController.abort();
  };
  input.signal?.addEventListener('abort', onParentAbort, { once: true });
  if (input.signal?.aborted === true) {
    timeoutController.abort();
  }

  try {
    const response = await doFetch(parsedUrl.toString(), {
      method: input.method,                /** HTTP 方法 */
      headers: input.headers,              /** 安全请求头 */
      body: input.body,                    /** 可选 JSON 请求体 */
      signal: timeoutController.signal,    /** 组合超时与外部中止信号 */
      redirect: 'manual',                  /** SEC-05：严禁自动跟随 3xx 跳转 */
    });
    security.assertNoOutboundRedirect(response);
    return response;
  } catch (err: unknown) {
    if (err instanceof security.SecurityError) {
      throw err;
    }
    throw new Error(`上游媒体请求失败：${getSanitizedErrorMessage(err, input.apiKey)}`, { cause: err });
  } finally {
    clearTimeout(timeoutHandle);
    input.signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * 将校验通过的媒体字节缓冲原子落盘至 `<dataDir>/media-gen/YYYY-MM-DD/<safeFileName>`，
 * 并通过 `realpathSync` 与 `lstatSync` 严格防止符号链接逃逸（SEC-03）。
 * @param input Cordis 上下文、媒体字节缓冲与安全单段文件名。
 * @returns 真实绝对路径与相对路径。
 */
function writeGeneratedMediaFile(input: WriteGeneratedMediaFileInput): {
  readonly realFilePath: string;    /** 经 realpath 核验后的落盘文件绝对路径 */
  readonly relativePath: string;    /** 相对 dataDir 的规范路径 */
} {
  const mediaGenRoot = input.ctx.resources.getRuntimeDir(MEDIA_GEN_ROOT_SUBDIR);
  const realMediaGenRoot = fs.realpathSync(mediaGenRoot);
  const dateFolder = formatMediaDateFolder(Date.now());
  const dateDirPath = path.join(realMediaGenRoot, dateFolder);
  fs.mkdirSync(dateDirPath, { recursive: true });

  const realDateDirPath = fs.realpathSync(dateDirPath);
  const rootPrefix = realMediaGenRoot + path.sep;
  if (realDateDirPath !== realMediaGenRoot && !realDateDirPath.startsWith(rootPrefix)) {
    throw new security.SecurityError('SEC-03', 403, `媒体落盘日期目录越界：${dateFolder}`);
  }

  const targetAbsPath = path.join(realDateDirPath, input.safeFileName);
  let existingStat: fs.Stats | undefined;
  try {
    existingStat = fs.lstatSync(targetAbsPath);
  } catch {
    existingStat = undefined;
  }
  if (existingStat !== undefined) {
    if (existingStat.isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, `禁止向符号链接覆盖写入媒体文件：${input.safeFileName}`);
    }
    if (existingStat.isDirectory()) {
      throw new security.SecurityError('SEC-03', 400, `目标路径是目录，无法写入媒体文件：${input.safeFileName}`);
    }
  }

  const tmpName = `.tmp_${crypto.randomBytes(6).toString('hex')}_${input.safeFileName}`;
  const tmpPath = path.join(realDateDirPath, tmpName);
  try {
    fs.writeFileSync(tmpPath, input.bytes);
    fs.renameSync(tmpPath, targetAbsPath);
  } catch (err: unknown) {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
    throw err;
  }

  const realFilePath = fs.realpathSync(targetAbsPath);
  if (!realFilePath.startsWith(rootPrefix)) {
    throw new security.SecurityError('SEC-03', 403, `媒体文件最终路径越出 media-gen 边界：${input.safeFileName}`);
  }
  const relativePath = `${MEDIA_GEN_ROOT_SUBDIR}/${dateFolder}/${input.safeFileName}`;
  return {
    realFilePath,    /** 物理落盘真实绝对路径 */
    relativePath,    /** 相对数据目录的路径 */
  };
}

/**
 * 原生文生图与文本配音工具服务（Cordis Service: mediaGen）。
 */
export class MediaGenService extends cordis.Service {
  private readonly requestTimeoutMs: number;    /** 媒体接口请求超时上限（毫秒） */

  /**
   * 初始化媒体生成服务并向 `ctx.tools` 注册 `image_generate` 与 `tts_generate` 工具。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'mediaGen');
    const parsedConfig = parseMediaGenConfig(rawConfig);
    this.requestTimeoutMs = parsedConfig.requestTimeoutMs;
    this.registerTools();
  }

  /**
   * 调用 OpenAI 兼容 `/images/generations` 接口生成图片并安全落盘至 `<dataDir>/media-gen/YYYY-MM-DD/`。
   * @param input 文生图单对象入参（遵循 `#783` 规范）。
   * @returns 落盘路径、`[图片] @<absPath>` 预览标签与元信息。
   */
  async generateImage(input: ImageGenerateInput): Promise<MediaGenResult> {
    const trimmedPrompt = input.prompt.trim();
    if (trimmedPrompt.length === 0) {
      throw new Error('参数 prompt 不能为空');
    }
    if (trimmedPrompt.length > MAX_IMAGE_PROMPT_CHARS) {
      throw new Error(`参数 prompt 长度超出 ${String(MAX_IMAGE_PROMPT_CHARS)} 字符上限`);
    }

    if (input.size !== undefined && !ALLOWED_IMAGE_SIZES.has(input.size)) {
      throw new Error(`不支持的图片尺寸 size：${String(input.size)}`);
    }
    if (input.quality !== undefined && !ALLOWED_IMAGE_QUALITIES.has(input.quality)) {
      throw new Error(`不支持的画质档位 quality：${String(input.quality)}`);
    }

    let targetModel = DEFAULT_IMAGE_MODEL;
    if (input.model !== undefined) {
      const trimmedModel = input.model.trim();
      if (trimmedModel.length === 0) {
        throw new Error('参数 model 不能为空字符串');
      }
      targetModel = trimmedModel;
    }

    const { providerConfig, proxyPolicy } = resolveMediaProvider(
      this.ctx.resources.config.providers,
      input.provider,
      input.session,
    );
    const endpointUrl = buildValidatedEndpointUrl(providerConfig.baseUrl, '/images/generations', proxyPolicy);

    //M 提前构造请求体（省略 response_format 以同时兼容 gpt-image-* 与通用 OpenAI 兼容中转）。
    const requestPayload: Record<string, unknown> = {
      model: targetModel,       /** 目标文生图模型 */
      prompt: trimmedPrompt,    /** 提示词 */
      n: 1,                     /** 单次生成一张图片 */
    };
    if (input.size !== undefined) {
      requestPayload.size = input.size;
    }
    if (input.quality !== undefined) {
      requestPayload.quality = input.quality;
    }

    const requestHeaders: Record<string, string> = {
      'content-type': 'application/json',    /** JSON 请求载荷 */
    };
    if (providerConfig.apiKey.trim().length > 0) {
      requestHeaders.authorization = `Bearer ${providerConfig.apiKey.trim()}`;
    }

    //M 前置校验自定义 filename，防止在耗时远端生图结束后才发现路径穿越。
    buildSafeMediaFileName({
      rawFilename: input.filename,
      defaultPrefix: 'img',
      extension: 'png',
      nowMs: Date.now(),
    });

    const response = await executeMediaRequest({
      endpointUrl,
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(requestPayload),
      proxyPolicy,
      apiKey: providerConfig.apiKey,
      timeoutMs: this.requestTimeoutMs,
      signal: input.signal,
    });
    if (!response.ok) {
      const errorDetail = await readSanitizedHttpError(response, providerConfig.apiKey);
      throw new Error(`生图接口请求失败（${errorDetail}）`);
    }

    const jsonBytes = await readResponseBytesWithLimit(response, MAX_IMAGE_JSON_RESPONSE_BYTES, providerConfig.apiKey);
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(jsonBytes.toString('utf8'));
    } catch (err: unknown) {
      throw new Error(`生图响应 JSON 解析失败：${getSanitizedErrorMessage(err, providerConfig.apiKey)}`, { cause: err });
    }

    if (!checks.isRecord(parsedBody) || !Array.isArray(parsedBody.data) || parsedBody.data.length === 0) {
      throw new Error('生图响应缺少有效的 data 数组');
    }

    const dataList: unknown[] = parsedBody.data;
    const firstImageItem: unknown = dataList[0];
    if (!checks.isRecord(firstImageItem)) {
      throw new Error('生图响应 data[0] 结构非法');
    }

    let imageBytes: Buffer | undefined;
    let imageMime = 'image/png';
    let imageExt = 'png';

    //M 分支 A：优先直接解码 data[0].b64_json，避免额外的远程下载跳数。
    if (typeof firstImageItem.b64_json === 'string' && firstImageItem.b64_json.trim().length > 0) {
      const cleanB64 = firstImageItem.b64_json
        .trim()
        .replace(/^data:image\/[a-z0-9+.-]+;base64,/iu, '')
        .replace(/\s+/gu, '');
      const decodedBytes = Buffer.from(cleanB64, 'base64');
      if (decodedBytes.byteLength === 0) {
        throw new Error('生图响应 data[0].b64_json 解码结果为空');
      }
      const detected = detectDecodedImageFormat(decodedBytes);
      security.validateMediaResponse(decodedBytes.byteLength, detected.mimeType);
      imageBytes = decodedBytes;
      imageMime = detected.mimeType;
      imageExt = detected.extension;
    }

    //M 分支 B：未返回 b64_json 时，走 SEC-05 外链校验与 32MB/MIME 校验下载 data[0].url。
    if (imageBytes === undefined && typeof firstImageItem.url === 'string' && firstImageItem.url.trim().length > 0) {
      const remoteUrl = firstImageItem.url.trim();
      const downloadRes = await executeMediaRequest({
        endpointUrl: remoteUrl,
        method: 'GET',
        proxyPolicy,
        apiKey: providerConfig.apiKey,
        timeoutMs: this.requestTimeoutMs,
        signal: input.signal,
        allowQuery: true,
      });
      if (!downloadRes.ok) {
        const errorDetail = await readSanitizedHttpError(downloadRes, providerConfig.apiKey);
        throw new Error(`下载生图远程链接失败（${errorDetail}）`);
      }

      const downloadedBytes = await readResponseBytesWithLimit(
        downloadRes,
        security.MAX_REMOTE_MEDIA_BYTES,
        providerConfig.apiKey,
      );
      if (downloadedBytes.byteLength === 0) {
        throw new Error('下载的远程图片内容为空');
      }
      const rawContentType = downloadRes.headers.get('content-type') ?? '';
      security.validateMediaResponse(downloadedBytes.byteLength, rawContentType);

      const cleanMime = rawContentType.split(';')[0].trim().toLowerCase();
      const matchedExt = IMAGE_MIME_TO_EXT[cleanMime];
      if (matchedExt === undefined) {
        throw new security.SecurityError('SEC-05', 415, `生图远程 URL 返回非图片 MIME 类型：${cleanMime}`);
      }
      imageBytes = downloadedBytes;
      imageMime = cleanMime;
      imageExt = matchedExt;
    }

    if (imageBytes === undefined) {
      throw new Error('生图响应缺少可用的图片数据（data[0].b64_json 或 data[0].url）');
    }

    const safeFileName = buildSafeMediaFileName({
      rawFilename: input.filename,
      defaultPrefix: 'img',
      extension: imageExt,
      nowMs: Date.now(),
    });
    const saved = writeGeneratedMediaFile({
      ctx: this.ctx,
      bytes: imageBytes,
      safeFileName,
    });
    const tagLine = `[图片] ${formatMediaMentionPath(saved.realFilePath)}`;

    return {
      filePath: saved.realFilePath,
      relativePath: saved.relativePath,
      providerId: providerConfig.id,
      model: targetModel,
      mimeType: imageMime,
      byteLength: imageBytes.byteLength,
      tagLine,
    };
  }

  /**
   * 调用 OpenAI 兼容 `/audio/speech` 接口合成语音并安全落盘至 `<dataDir>/media-gen/YYYY-MM-DD/`。
   * @param input 文本配音单对象入参（遵循 `#783` 规范）。
   * @returns 落盘路径、`[音频] @<absPath>` 试听标签与元信息。
   */
  async generateSpeech(input: TtsGenerateInput): Promise<MediaGenResult> {
    const trimmedText = input.input.trim();
    if (trimmedText.length === 0) {
      throw new Error('参数 input 不能为空');
    }
    if (trimmedText.length > MAX_TTS_INPUT_CHARS) {
      throw new Error(`参数 input 长度超出 ${String(MAX_TTS_INPUT_CHARS)} 字符上限`);
    }

    let targetFormat: TtsAudioFormat = DEFAULT_TTS_FORMAT;
    if (input.format !== undefined) {
      if (!ALLOWED_TTS_FORMATS.has(input.format)) {
        throw new Error(`不支持的音频格式 format：${String(input.format)}（仅支持 mp3 / wav）`);
      }
      targetFormat = input.format;
    }

    let targetModel = DEFAULT_TTS_MODEL;
    if (input.model !== undefined) {
      const trimmedModel = input.model.trim();
      if (trimmedModel.length === 0) {
        throw new Error('参数 model 不能为空字符串');
      }
      targetModel = trimmedModel;
    }

    let targetVoice = DEFAULT_TTS_VOICE;
    if (input.voice !== undefined) {
      const trimmedVoice = input.voice.trim();
      if (trimmedVoice.length === 0) {
        throw new Error('参数 voice 不能为空字符串');
      }
      targetVoice = trimmedVoice;
    }

    let cleanInstructions: string | undefined;
    if (input.instructions !== undefined) {
      const trimmedInstructions = input.instructions.trim();
      if (trimmedInstructions.length > MAX_TTS_INSTRUCTIONS_CHARS) {
        throw new Error(`参数 instructions 长度超出 ${String(MAX_TTS_INSTRUCTIONS_CHARS)} 字符上限`);
      }
      if (trimmedInstructions.length > 0) {
        cleanInstructions = trimmedInstructions;
      }
    }

    //M 前置校验自定义 filename，防止请求发出后才被路径穿越检查拦回。
    const safeFileName = buildSafeMediaFileName({
      rawFilename: input.filename,
      defaultPrefix: 'tts',
      extension: targetFormat,
      nowMs: Date.now(),
    });

    const { providerConfig, proxyPolicy } = resolveMediaProvider(
      this.ctx.resources.config.providers,
      input.provider,
      input.session,
    );
    const endpointUrl = buildValidatedEndpointUrl(providerConfig.baseUrl, '/audio/speech', proxyPolicy);

    const requestPayload: Record<string, unknown> = {
      model: targetModel,               /** 目标 TTS 模型 */
      input: trimmedText,               /** 待合成文本 */
      voice: targetVoice,               /** 发音人音色 */
      response_format: targetFormat,    /** 音频编码格式 */
    };
    if (cleanInstructions !== undefined) {
      requestPayload.instructions = cleanInstructions;
    }

    const requestHeaders: Record<string, string> = {
      'content-type': 'application/json',    /** JSON 请求载荷 */
    };
    if (providerConfig.apiKey.trim().length > 0) {
      requestHeaders.authorization = `Bearer ${providerConfig.apiKey.trim()}`;
    }

    const response = await executeMediaRequest({
      endpointUrl,
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(requestPayload),
      proxyPolicy,
      apiKey: providerConfig.apiKey,
      timeoutMs: this.requestTimeoutMs,
      signal: input.signal,
    });
    if (!response.ok) {
      const errorDetail = await readSanitizedHttpError(response, providerConfig.apiKey);
      throw new Error(`配音接口请求失败（${errorDetail}）`);
    }

    const audioBytes = await readResponseBytesWithLimit(
      response,
      security.MAX_REMOTE_MEDIA_BYTES,
      providerConfig.apiKey,
    );
    if (audioBytes.byteLength === 0) {
      throw new Error('配音接口返回音频内容为空');
    }

    const rawContentType = response.headers.get('content-type') ?? '';
    const normalizedMime = normalizeAudioContentType(rawContentType, targetFormat);
    security.validateMediaResponse(audioBytes.byteLength, normalizedMime);
    if (!normalizedMime.startsWith('audio/')) {
      throw new security.SecurityError('SEC-05', 415, `配音接口返回非音频 MIME 类型：${normalizedMime}`);
    }

    const saved = writeGeneratedMediaFile({
      ctx: this.ctx,
      bytes: audioBytes,
      safeFileName,
    });
    const tagLine = `[音频] ${formatMediaMentionPath(saved.realFilePath)}`;

    return {
      filePath: saved.realFilePath,
      relativePath: saved.relativePath,
      providerId: providerConfig.id,
      model: targetModel,
      mimeType: normalizedMime,
      byteLength: audioBytes.byteLength,
      tagLine,
    };
  }

  /**
   * 向 `ctx.tools` 注册 `image_generate` 与 `tts_generate` 两个原生媒体生成工具。
   */
  private registerTools(): void {
    this.ctx.tools.register({
      name: 'image_generate',
      description:
        '根据文本提示词生成图片并安全落盘（支持 gpt-image-2.6-sunburst 等模型），返回 [图片] @<absPath> 供聊天直接内联出图',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '生成图片的详细提示词（必填，非空）' },
          model: {
            type: 'string',
            description:
              '可选生图模型（默认 gpt-image-2.6-sunburst；支持 gpt-image-2.5-sunburst / gpt-image-2 / '
              + 'gpt-image-1.5 / gpt-image-1-mini / chatgpt-image-latest）',
          },
          provider: {
            type: 'string',
            description: '可选模型供应商 ID（默认优先 openai_gifted，否则自动查找已配置 OpenAI 兼容供应商）',
          },
          size: {
            type: 'string',
            enum: ['1024x1024', '1024x1536', '1536x1024'],
            description: '可选图片分辨率尺寸',
          },
          quality: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'auto'],
            description: '可选生图质量档位',
          },
          filename: {
            type: 'string',
            description: '可选单段安全输出文件名（严禁包含 .. 或路径分隔符）',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      requiredParams: ['prompt'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 image_generate 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.prompt !== 'string') {
          throw new Error('参数 prompt 必须为字符串');
        }
        let model: string | undefined;
        if (args.model !== undefined) {
          if (typeof args.model !== 'string') {
            throw new Error('参数 model 必须为字符串');
          }
          model = args.model;
        }
        let provider: string | undefined;
        if (args.provider !== undefined) {
          if (typeof args.provider !== 'string') {
            throw new Error('参数 provider 必须为字符串');
          }
          provider = args.provider;
        }
        let size: ImageGenerateSize | undefined;
        if (args.size !== undefined) {
          if (typeof args.size !== 'string') {
            throw new Error('参数 size 必须为字符串');
          }
          size = args.size as ImageGenerateSize;
        }
        let quality: ImageGenerateQuality | undefined;
        if (args.quality !== undefined) {
          if (typeof args.quality !== 'string') {
            throw new Error('参数 quality 必须为字符串');
          }
          quality = args.quality as ImageGenerateQuality;
        }
        let filename: string | undefined;
        if (args.filename !== undefined) {
          if (typeof args.filename !== 'string') {
            throw new Error('参数 filename 必须为字符串');
          }
          filename = args.filename;
        }

        const result = await this.generateImage({
          session,
          prompt: args.prompt,
          model,
          provider,
          size,
          quality,
          filename,
          signal,
        });
        return result.tagLine;
      },
    });

    this.ctx.tools.register({
      name: 'tts_generate',
      description:
        '将文本合成为 MP3 或 WAV 语音文件并安全落盘（默认 gpt-4o-mini-tts + alloy），返回 [音频] @<absPath> 供聊天直接试听',
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: '待合成为语音的文本内容（必填，非空）' },
          model: {
            type: 'string',
            description: '可选语音模型（默认 gpt-4o-mini-tts，支持 tts-1-hd / tts-1）',
          },
          provider: {
            type: 'string',
            description: '可选模型供应商 ID（默认优先 openai_gifted，否则自动查找已配置 OpenAI 兼容供应商）',
          },
          voice: { type: 'string', description: '可选发音人音色（默认 alloy）' },
          instructions: { type: 'string', description: '可选语音风格、语速或情绪指令' },
          format: {
            type: 'string',
            enum: ['mp3', 'wav'],
            description: '可选音频格式（默认 mp3，支持 mp3 / wav）',
          },
          filename: {
            type: 'string',
            description: '可选单段安全输出文件名（严禁包含 .. 或路径分隔符）',
          },
        },
        required: ['input'],
        additionalProperties: false,
      },
      requiredParams: ['input'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 tts_generate 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.input !== 'string') {
          throw new Error('参数 input 必须为字符串');
        }
        let model: string | undefined;
        if (args.model !== undefined) {
          if (typeof args.model !== 'string') {
            throw new Error('参数 model 必须为字符串');
          }
          model = args.model;
        }
        let provider: string | undefined;
        if (args.provider !== undefined) {
          if (typeof args.provider !== 'string') {
            throw new Error('参数 provider 必须为字符串');
          }
          provider = args.provider;
        }
        let voice: string | undefined;
        if (args.voice !== undefined) {
          if (typeof args.voice !== 'string') {
            throw new Error('参数 voice 必须为字符串');
          }
          voice = args.voice;
        }
        let instructions: string | undefined;
        if (args.instructions !== undefined) {
          if (typeof args.instructions !== 'string') {
            throw new Error('参数 instructions 必须为字符串');
          }
          instructions = args.instructions;
        }
        let format: TtsAudioFormat | undefined;
        if (args.format !== undefined) {
          if (typeof args.format !== 'string') {
            throw new Error('参数 format 必须为字符串');
          }
          format = args.format as TtsAudioFormat;
        }
        let filename: string | undefined;
        if (args.filename !== undefined) {
          if (typeof args.filename !== 'string') {
            throw new Error('参数 filename 必须为字符串');
          }
          filename = args.filename;
        }

        const result = await this.generateSpeech({
          session,
          input: args.input,
          model,
          provider,
          voice,
          instructions,
          format,
          filename,
          signal,
        });
        return result.tagLine;
      },
    });
  }
}

/**
 * 幂等挂载 mediaGen 原生文生图与文本配音工具服务（已挂载时直接返回，防止重复注册工具）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountMediaGen(input: MountMediaGenInput): void {
  if (input.ctx.get('mediaGen') !== undefined) return;

  new MediaGenService(input.ctx, input.rawConfig);
}
