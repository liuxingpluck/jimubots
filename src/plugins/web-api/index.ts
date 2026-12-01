/**
 * 纯后端管理与对话 JSON API 插件（Cordis Service: webApi）：
 * 挂接现有 Fastify 5 服务，全部读写接口强制 SEC-01/SEC-02/SEC-03 原生鉴权与配置写前全量预校验，
 * 并提供同步对话（POST /api/message）、异步受理（POST /api/message/async -> 202 Accepted）
 * 与实时 SSE seq 增量断线续传流（GET /api/sessions/:id/events）。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type { Session, SessionState } from '../../Sessions.ts';
import * as checks from '../../utils/Checks.ts';
import * as configIO from '../../utils/ConfigIO.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as paramDiff from '../../utils/ParamDiff.ts';
import * as security from '../../utils/Security.ts';
import * as channelHelpers from '../../utils/ChannelHelpers.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import * as spanContext from '../../utils/SpanContext.ts';
import type {
  BotSessionKind,
  ChatAttachment,
  MessageChannel,
  ReceiveMessageInput,
  ReceiveMessageResult,
  RelayPendingMeta,
  SessionOwnerMeta,
  StoredSessionRecord,
  ThinkingEffort,
} from '../../types/AgentCore.ts';
import type { RelayExclusiveHelperInfo, RelayMessageRecord } from '../../types/Collab.ts';
import type { RemotePeerBotProfile } from '../../types/PeerNode.ts';
import type { TraceEventItem, TraceRecordPayload } from '../../types/Trace.ts';
import type {
  EnqueueResult,
  PersistedActor,
  QueueChange,
  QueueSettled,
} from '../agent-core/SessionQueue.ts';
import type { SwarmService } from '../collab/index.ts';
import type {} from '../peer-node/index.ts';
import type { TraceService } from '../trace/index.ts';
import type { PluginContract } from '../Contract.ts';
import * as compressionMod from './Compression.ts';
import * as notifyMod from './Notify.ts';
import * as replyAckMod from './ReplyAck.ts';
import * as sessionExportMod from './SessionExport.ts';

export * from './Compression.ts';
export * from './Notify.ts';
export * from './ReplyAck.ts';
export * from './SessionExport.ts';

/** 插件唯一标识名称。 */
export const name = 'web-api';

/** 插件语义化版本号。 */
export const version = '0.3.0';

/** Cordis 注入依赖（需等待 resources、bots、sessions 与 workspaces 就绪）。 */
export const inject = ['resources', 'bots', 'sessions', 'workspaces'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L4',
    summary: '纯后端管理与对话 JSON API、SSE 实时推流、待阅回复确认与桌面通知路由插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['db', 'modelPi', 'trace', 'swarm', 'relay', 'sessionQueue', 'peerNode'],
    coreServices: ['resources', 'sessions', 'tools'],
  },
  reads: {
    configKeys: [
      'config.server.token',
      'config.server.workerToken',
      'config.providers',
      'config.raw',
      'config.raw.ui.require_reply_ack',
      'config.raw.ports.shell',
      'plugins[web-api].sseHeartbeatMs',
    ],
    envVars: [],
    tables: ['reply_acks', 'reply_ack_settings', 'messages', 'sessions', 'relay_messages', 'relay_workers'],
    events: [
      'http/register',
      'config/reloaded',
      'ready',
      'internal/dispatch',
      'trace/record',
      'session/change',
      'session-queue/changed',
      'session-queue/settled',
      'relay/message-replied',
      'relay/message-closed',
    ],
  },
  writes: {
    tables: ['reply_acks', 'reply_ack_settings'],
    sessionMetaKeys: ['traceEnabled', 'ownerUserId', 'ownerUsername', 'ownerRole', 'workspace', 'botId', 'botName'],
    spawnsSessions: [],
    events: [],
    services: ['webApi', 'notifyDesktop'],
  },
  exits: {
    routes: [
      '/api/bots',
      '/api/models/health',
      '/api/peer/message',
      '/api/message',
      '/api/message/async',
      '/api/messages/:id',
      '/api/sessions/*',
      '/api/settings/*',
      '/api/media/inbox',
      '/api/audio/transcribe',
      '/api/system/notify',
      '/api/ui/reply-ack/settings',
      '/api/replies/*',
    ],
    tools: ['send_desktop_notify'],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 webApi.dispose() 关闭全部活跃 SSE 流并清心跳定时器，同时挂接 Fastify preClose 兜底；HTTP 路由与 gzip 钩子需重启生效。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    webApi: WebApiService;  /** 纯后端 JSON API 与 SSE 实时推送服务 */
  }
}

/** 默认 SSE 心跳间隔（毫秒，防止 Nginx / frp 代理长连接空闲断开）。 */
const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

/** 挂载 ctx.trace 时兜底轮询新轨迹事件的间隔（毫秒，捕获直调 trace.recordEvent）。 */
const TRACE_FALLBACK_POLL_MS = 200;

/** 单次拉取会话增量轨迹条数上限。 */
const TRACE_BATCH_LIMIT = 200;

/** 内存中最多保留的已完成异步受理状态记录数（LRU 淘汰防止长跑泄漏）。 */
const MAX_CACHED_ASYNC_RUNS = 1000;

/** GET /api/sessions 列表接口默认返回条数上限。 */
const DEFAULT_SESSIONS_LIST_LIMIT = 100;

/** GET /api/sessions 列表接口最大允许返回条数上限。 */
const MAX_SESSIONS_LIST_LIMIT = 500;

/** POST /api/message 与 POST /api/message/async 允许的单请求体上限（16MB，支持多张粘贴截图 Base64）。 */
const MESSAGE_ROUTE_BODY_LIMIT = 16 * 1024 * 1024;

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

/** 校验非负整数字符串正则（用于 afterSeq 与 Last-Event-ID 解析）。 */
const NON_NEGATIVE_INT_RE = /^\d+$/u;

/** 支持的模型思考强度合法集合（含别名 max）。 */
const THINKING_EFFORT_MAP: Readonly<Record<string, ThinkingEffort>> = {
  minimal: 'minimal',    /** 极简思考 */
  low: 'low',            /** 低思考强度 */
  medium: 'medium',      /** 中等思考强度 */
  high: 'high',          /** 高思考强度 */
  xhigh: 'xhigh',        /** 极高思考强度 */
  max: 'xhigh',          /** max 别名映射为 xhigh */
};

/** 终端会话状态集合（达到任一状态后 SSE 发送 done 并干净关闭）。 */
const TERMINAL_SESSION_STATES = new Set<string>(['done', 'stopped', 'failed']);

/** `GET /api/media/inbox` 允许读取的本地白名单媒体后缀与 MIME 映射表（SEC-03 + SEC-05，严禁 svg/html/脚本）。 */
const INBOX_MEDIA_EXT_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',           /** PNG 位图图片 */
  '.jpg': 'image/jpeg',          /** JPEG 图片 */
  '.jpeg': 'image/jpeg',         /** JPEG 图片 */
  '.webp': 'image/webp',         /** WebP 图片 */
  '.gif': 'image/gif',           /** GIF 动图 */
  '.bmp': 'image/bmp',           /** BMP 位图 */
  '.avif': 'image/avif',         /** AVIF 图片 */
  '.mp3': 'audio/mpeg',          /** MP3 音频 */
  '.wav': 'audio/wav',           /** WAV 音频 */
  '.ogg': 'audio/ogg',           /** OGG 音频 */
  '.opus': 'audio/opus',         /** Opus 音频 */
  '.m4a': 'audio/mp4',           /** M4A 音频 */
  '.aac': 'audio/aac',           /** AAC 音频 */
  '.flac': 'audio/flac',         /** FLAC 无损音频 */
  '.amr': 'audio/amr',           /** AMR 语音 */
  '.mp4': 'video/mp4',           /** MP4 视频 */
  '.m4v': 'video/mp4',           /** M4V 视频 */
  '.webm': 'video/webm',         /** WebM 音视频 */
  '.mov': 'video/quicktime',     /** QuickTime 视频 */
  '.mkv': 'video/x-matroska',    /** MKV 视频 */
  '.avi': 'video/x-msvideo',     /** AVI 视频 */
};

/** 匹配标准单段 HTTP Range 请求头（bytes=start-end）。 */
const SINGLE_BYTE_RANGE_RE = /^bytes=(\d+)-(\d*)$/iu;

/** POST /api/peer/message 独立访客客服入站校验参数。 */
interface ParsedPeerMessageBody {
  readonly botId: string;        /** 目标客服机器人配置 ID */
  readonly channel: string;      /** 外部渠道标识（如 yucang / pinduoduo / ins） */
  readonly accountId: string;    /** 外部渠道账号 ID */
  readonly peerId: string;       /** 外部客户访客 ID */
  readonly text: string;         /** 访客入站咨询纯文本 */
  readonly model?: string;       /** 可选模型覆盖标识 */
}

/** POST /api/peer/message 唯一允许的入参白名单键名集合。 */
const ALLOWED_PEER_MESSAGE_KEYS = new Set(['botId', 'channel', 'accountId', 'peerId', 'text', 'model']);

/** POST /api/peer/message 最大允许请求体字节数（64 KiB，拒收超长或附件注入载荷）。 */
const PEER_ROUTE_BODY_LIMIT = 64 * 1024;

/**
 * 严格校验并提取 POST /api/peer/message 入参 `{ botId, channel, accountId, peerId, text, model? }`，
 * 拒绝任何 sessionId/workspace/tools/attachments/systemPrompt 等越权覆盖字段。
 * @param rawBody Fastify 请求体。
 * @returns 校验通过的访客消息载荷或可读 400 错误提示。
 */
function parsePeerMessageBody(
  rawBody: unknown,
): { readonly ok: true; readonly value: ParsedPeerMessageBody } | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawBody)) return { ok: false, error: '请求体必须为 JSON 对象' };

  for (const rawKey of Object.keys(rawBody)) {
    if (!ALLOWED_PEER_MESSAGE_KEYS.has(rawKey)) {
      return { ok: false, error: `PeerApi 禁止传入未授权或越权控制字段：${rawKey}` };
    }
  }

  const fieldSpecs: Array<{ readonly key: 'botId' | 'channel' | 'accountId' | 'peerId'; readonly label: string }> = [
    { key: 'botId', label: 'botId' },
    { key: 'channel', label: 'channel' },
    { key: 'accountId', label: 'accountId' },
    { key: 'peerId', label: 'peerId' },
  ];
  const parsedIds: Record<string, string> = {};
  for (const spec of fieldSpecs) {
    const rawVal = rawBody[spec.key];
    if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
      return { ok: false, error: `缺少非空标识字段 ${spec.label}` };
    }
    const cleanVal = rawVal.trim();
    if (cleanVal.length > 128 || /[\0\r\n/\\]/u.test(cleanVal)) {
      return { ok: false, error: `标识字段 ${spec.label} 长度超限或包含非法控制字符/路径分隔符` };
    }
    parsedIds[spec.key] = cleanVal;
  }

  if (typeof rawBody.text !== 'string' || rawBody.text.trim().length === 0) {
    return { ok: false, error: '缺少非空纯文本消息字段 text' };
  }
  const cleanText = rawBody.text.trim();
  if (cleanText.length > 4000) return { ok: false, error: '访客消息正文 text 超出 4000 字符上限' };

  let model: string | undefined;
  if (rawBody.model !== undefined && rawBody.model !== null && rawBody.model !== '') {
    try {
      model = channelHelpers.normalizeModelOverride(rawBody.model);
    } catch (error: unknown) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  return {
    ok: true,
    value: {
      botId: parsedIds.botId,
      channel: parsedIds.channel,
      accountId: parsedIds.accountId,
      peerId: parsedIds.peerId,
      text: cleanText,
      model,
    },
  };
}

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
    throw new Error(`读取语音转写响应失败：${sanitizeSttErrorText(getErrorMessage(err), apiKey)}`, { cause: err });
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 语音转写上游请求使用的 Fetch 运行器签名（兼容代理包装器与回环直连）。 */
type SttFetchRunner = (resource: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** 单次向上游 `/audio/transcriptions` 发起转写请求入参（#783 单对象入参）。 */
interface RequestUpstreamTranscriptionInput {
  readonly endpointUrl: string;                         /** 已通过 SEC-05 校验的目标 URL */
  readonly doFetch: SttFetchRunner;                     /** 按代理策略绑定的 Fetch 实现 */
  readonly provider: checks.ProviderConfig;             /** 供应商配置（含 apiKey） */
  readonly audioBytes: Buffer;                          /** 解码后的音频字节 */
  readonly baseMime: string;                            /** 归一化音频 MIME */
  readonly modelName: string;                           /** 转写模型名称 */
  readonly language?: string;                           /** 可选语言提示 */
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
      errorText: `语音转写请求失败：${sanitizeSttErrorText(getErrorMessage(err), input.provider.apiKey)}`,
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/** 解析后的消息入站载荷。 */
interface ParsedMessageBody {
  readonly text: string;                               /** 原始消息正文（携带附件时允许为空串） */
  readonly bot?: string;                               /** 可选目标机器人 ID 或名称 */
  readonly from?: string;                              /** 可选发信来源标识 */
  readonly workspace?: string;                         /** 可选覆盖工作区名称 */
  readonly sessionId?: string;                         /** 可选指定续聊会话 ID */
  readonly kind?: BotSessionKind;                      /** 可选会话类型（front / background） */
  readonly taskId?: string;                            /** 可选关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;            /** 可选思考强度要求 */
  readonly model?: string;                             /** 可选单轮模型覆盖标识 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选图片或文本文件附件列表 */
  readonly debug?: boolean;                            /** 可选显式单轮开启全链路事件轨迹调试录制 */
  readonly traceEnabled?: boolean;                     /** 可选新建会话时直接持久化开启本会话调试录制 */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID（≤64 位 [A-Za-z0-9_-]） */
}

/** 跨端会话列表条目摘要（供 GET /api/sessions 返回，避免携带巨量 transcript）。 */
interface SessionListSummaryItem {
  readonly id: string;                              /** 会话主键 ID */
  readonly botId: string;                           /** 机器人配置 ID */
  readonly botName: string;                         /** 机器人显示名 */
  readonly workspace: string;                       /** 绑定工作区名称 */
  readonly model: string;                           /** 使用模型标识 */
  readonly kind: BotSessionKind;                    /** 会话类型（front / background） */
  readonly channel: MessageChannel;                 /** 会话来源渠道标识（feishu / http） */
  readonly state: string;                           /** 当前运行或终态状态 */
  readonly steps: number;                           /** 累计推理步数 */
  readonly reply: string;                           /** 最近一轮回复或摘要文本 */
  readonly taskId: string;                          /** 关联任务 ID（未关联为空串） */
  readonly originSessionId: string;                 /** 最初源会话 ID（非分叉为空串） */
  readonly forkFromNodeId: string;                  /** 分叉锚点节点 ID */
  readonly maxThinkingEffort: ThinkingEffort;       /** 生效思考强度上限 */
  readonly relayPending?: RelayPendingMeta;         /** 可选正在等待外部 Relay AI 回信的转发挂起态 */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly updatedAt: number;                       /** 最近更新毫秒时间戳 */
}

/** GET /api/sessions 解析后的筛选参数。 */
interface ParsedSessionsListQuery {
  readonly botId?: string;           /** 可选按机器人 ID 筛选 */
  readonly workspace?: string;       /** 可选按工作区名称筛选 */
  readonly kind?: BotSessionKind;    /** 可选按会话类型筛选 */
  readonly limit: number;            /** 返回条数上限 */
}

/** 后台异步会话运行状态追踪条目。 */
interface AsyncRunState {
  readonly sessionId: string;           /** 所属会话 ID */
  botId: string;                        /** 受理机器人 ID */
  botName: string;                      /** 受理机器人显示名 */
  workspace: string;                    /** 生效工作区名称 */
  readonly kind: BotSessionKind;        /** 会话类型（front / background） */
  channel: MessageChannel;              /** 来源渠道标识（feishu / http） */
  readonly owner?: SessionOwnerMeta;    /** 首次受理时由服务端鉴权上下文锁定的只读归属元信息 */
  activeCount: number;                  /** 当前排队或执行中的异步轮次计数 */
  stopEpoch: number;                    /** 单调递增停止代次（C3/C6：防止旧轮次收尾扣减新轮次计数或复活已停止会话） */
  status: SessionState;                 /** 追踪状态（running / done / stopped / failed） */
  lastResult?: ReceiveMessageResult;    /** 最近一轮完成返回结果 */
  lastError?: string;                   /** 最近一轮异常失败摘要 */
  readonly createdAt: number;           /** 首次受理毫秒时间戳 */
  updatedAt: number;                    /** 最近状态变更毫秒时间戳 */
}

/**
 * 严格依据服务端已核验的 `requestAuth` 生成只读会话归属元信息（绝不采信请求体字段）。
 * 本机无账号免令牌回环（`local_loopback`）不额外注入 meta 键以保持既有无主回环元数据契约（导出层 Fail-Closed 天然拦截 member）。
 * @param auth 当前请求的 SEC-01 鉴权上下文。
 * @returns 只读会话归属元信息对象或 undefined。
 */
function buildSessionOwnerFromAuth(auth: security.AuthContext): SessionOwnerMeta | undefined {
  let ownerUserId: string | undefined;
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) {
    ownerUserId = auth.userId.trim();
  }
  let ownerUsername: string | undefined;
  if (typeof auth.username === 'string' && auth.username.trim().length > 0) {
    ownerUsername = auth.username.trim();
  }
  if (auth.reason === 'local_loopback' && ownerUserId === undefined && ownerUsername === undefined) {
    return undefined;
  }
  return {
    ...(ownerUserId !== undefined && { ownerUserId }),
    ...(ownerUsername !== undefined && { ownerUsername }),
    ownerRole: auth.role,
  };
}

/** SSE `event: session` 推送载荷。 */
interface SseSessionEventPayload {
  readonly sessionId: string;                         /** 会话唯一 ID */
  readonly state: string;                             /** 会话当前运行状态 */
  readonly status: string;                            /** 状态兼容字段 */
  readonly prevState?: string;                        /** 变更前旧状态（状态变更事件附带） */
  readonly botId?: string;                            /** 所属机器人 ID */
  readonly botName?: string;                          /** 所属机器人显示名 */
  readonly steps: number;                             /** 累计模型推理步数 */
  readonly reply: string;                             /** 当前回复或摘要文本 */
  readonly model?: string;                            /** 当前绑定模型标识 */
  readonly kind?: string;                             /** 会话类型 */
  readonly relayPending?: RelayPendingMeta | null;    /** 外部 Relay AI 挂起态（null 表示已清除） */
  readonly updatedAt: number;                         /** 事件生成毫秒时间戳 */
}

/** SSE `event: done` 终态推送载荷。 */
interface SseDoneEventPayload {
  readonly ok: boolean;                               /** 是否以 done 正常完成 */
  readonly sessionId: string;                         /** 会话唯一 ID */
  readonly state: string;                             /** 终态状态（done / stopped / failed） */
  readonly status: string;                            /** 状态兼容字段 */
  readonly botId?: string;                            /** 处理机器人 ID */
  readonly botName?: string;                          /** 处理机器人显示名 */
  readonly steps: number;                             /** 累计推理步数 */
  readonly reply: string;                             /** 最终回复或失败摘要 */
  readonly messageId?: string;                        /** 持久化消息 ID（如有） */
  readonly turnNodeId?: string;                       /** 完结轮次可寻址节点 ID（如有） */
  readonly relayPending?: RelayPendingMeta | null;    /** 外部 Relay AI 挂起态（null 表示已清除） */
  readonly error?: string;                            /** 失败错误摘要（如有） */
  readonly updatedAt: number;                         /** 完结毫秒时间戳 */
}

/**
 * 判断单个 server 令牌字段是否发生真实变化（在原子写盘分支中保留非空旧令牌的 `"***"` 掩码不算变更）。
 * @param prevToken 旧配置中的令牌值。
 * @param nextToken 待检验配置中的令牌值。
 * @param allowMaskedPlaceholder 是否允许复用 `"***"` 掩码占位符。
 * @returns 发生真实变化返回 true。
 */
function isServerTokenChanged(prevToken: string, nextToken: string, allowMaskedPlaceholder: boolean): boolean {
  if (allowMaskedPlaceholder && prevToken.length > 0 && nextToken === '***') return false;

  return prevToken !== nextToken;
}

/**
 * 判断两份配置快照的 server 段是否发生变化（用于 SEC-02 限制仅本机可改 server 段）。
 * @param prev 旧配置快照。
 * @param next 新配置快照。
 * @param allowMaskedPlaceholder 是否允许 `"***"` 掩码占位符（仅原子写盘回填场景为 true）。
 * @returns server 监听地址、端口或任一鉴权令牌变更返回 true。
 */
function hasServerSectionChanged(
  prev: checks.JimuConfig,
  next: checks.JimuConfig,
  allowMaskedPlaceholder: boolean,
): boolean {
  //M 只要监听地址、端口、主令牌或外部协同令牌任一真实改变，即判定为修改了 server 敏感段。
  if (prev.server.host !== next.server.host) return true;
  if (prev.server.port !== next.server.port) return true;

  if (isServerTokenChanged(prev.server.token, next.server.token, allowMaskedPlaceholder)) {
    return true;
  }

  return isServerTokenChanged(prev.server.workerToken, next.server.workerToken, allowMaskedPlaceholder);
}

/**
 * 预校验配置更新权限与工作区路径合法性（远端请求禁止配置绝对路径或盘符工作区）。
 * @param auth 请求鉴权上下文。
 * @param current 当前内存中的生效配置。
 * @param preview 待应用的配置预览。
 * @param allowMaskedPlaceholder 是否处于允许回填 `"***"` 掩码的写盘场景。
 */
function assertReloadAllowed(
  auth: security.AuthContext,
  current: checks.JimuConfig,
  preview: checks.JimuConfig,
  allowMaskedPlaceholder: boolean,
): void {
  //G SEC-02：修改 server 监听或令牌段额外强制限定本机回环来源（isLocal）。
  if (hasServerSectionChanged(current, preview, allowMaskedPlaceholder)) {
    security.assertConfigWriteAllowed(auth, 'server');
  }

  //G SEC-03：远端请求禁止将工作区指向宿主机绝对路径或 Windows 盘符路径。
  if (!auth.isLocal) {
    for (const [wsName, wsPath] of Object.entries(preview.workspaces)) {
      if (checks.isAbsoluteOrDrivePath(wsPath)) {
        throw new security.SecurityError('SEC-03', 403, `远端请求禁止配置绝对路径或盘符工作区：${wsName}`);
      }
    }
  }

  //G SEC-02：预校验供应商配置变更，严禁改 base_url 后自动复用或传 "***" 掩码旧密钥。
  configIO.verifyProviderSecretUpdates(current.providers, preview.providers);
}

/**
 * 从异常对象提取安全可读的错误文本。
 * @param error 捕获的异常。
 * @returns 错误详情字符串。
 */
function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;

  return String(error);
}

/**
 * 解析插件配置中的 SSE 心跳间隔毫秒数（缺省使用 15000ms）。
 * @param rawConfig 插件挂载配置。
 * @returns 合法的心跳间隔毫秒数。
 */
function parseSseHeartbeatMs(rawConfig: unknown): number {
  if (checks.isRecord(rawConfig)) {
    const rawInterval = rawConfig.sseHeartbeatMs ?? rawConfig.sse_heartbeat_ms;
    if (typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 20) {
      return Math.floor(rawInterval);
    }
  }
  return DEFAULT_SSE_HEARTBEAT_MS;
}

/**
 * 校验并提取 POST /api/message 与 POST /api/message/async 共用入参字段。
 * @param rawBody Fastify 请求体。
 * @returns 校验通过的载荷或可读 400 错误提示。
 */
function parseMessageBody(
  rawBody: unknown,
): { readonly ok: true; readonly value: ParsedMessageBody } | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawBody)) return { ok: false, error: '请求体必须为 JSON 对象' };

  let attachments: readonly ChatAttachment[] | undefined;
  if (rawBody.attachments !== undefined && rawBody.attachments !== null) {
    try {
      const normalizedAttachments = channelHelpers.normalizeChatAttachments(rawBody.attachments);
      if (normalizedAttachments.length > 0) {
        attachments = normalizedAttachments;
      }
    } catch (error: unknown) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  let text = '';
  if (rawBody.text !== undefined && rawBody.text !== null) {
    if (typeof rawBody.text !== 'string') return { ok: false, error: '缺少非空字段 text' };

    text = rawBody.text;
  }
  if (text.trim().length === 0 && (attachments === undefined || attachments.length === 0)) {
    return { ok: false, error: '缺少非空字段 text' };
  }

  let bot: string | undefined;
  if (typeof rawBody.bot === 'string') {
    bot = rawBody.bot;
  }
  let from: string | undefined;
  if (typeof rawBody.from === 'string') {
    const normalizedFrom = rawBody.from.trim().toLowerCase();
    //G R-01：严禁 HTTP 客户端通过伪造内部保留来源前缀（peer:/feishu:/subsession:）绕过 A1 隔离门禁。
    if (
      normalizedFrom === 'peer'
      || normalizedFrom.startsWith('peer:')
      || normalizedFrom === 'feishu'
      || normalizedFrom.startsWith('feishu:')
      || normalizedFrom === 'subsession'
      || normalizedFrom.startsWith('subsession:')
    ) {
      return { ok: false, error: 'HTTP 入口禁止伪造内部保留来源前缀（peer:/feishu:/subsession:）' };
    }
    from = rawBody.from;
  }
  let workspace: string | undefined;
  if (typeof rawBody.workspace === 'string') {
    workspace = rawBody.workspace;
  }
  let sessionId: string | undefined;
  if (typeof rawBody.sessionId === 'string') {
    sessionId = rawBody.sessionId;
  }
  let taskId: string | undefined;
  if (typeof rawBody.taskId === 'string') {
    taskId = rawBody.taskId;
  }

  let model: string | undefined;
  if (rawBody.model !== undefined && rawBody.model !== null && rawBody.model !== '') {
    try {
      model = channelHelpers.normalizeModelOverride(rawBody.model);
    } catch (error: unknown) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  let kind: BotSessionKind | undefined;
  if (rawBody.kind !== undefined && rawBody.kind !== null && rawBody.kind !== '') {
    if (rawBody.kind !== 'front' && rawBody.kind !== 'background') {
      return { ok: false, error: '非法的会话类型 kind（仅支持 front | background）' };
    }
    kind = rawBody.kind;
  }

  let thinkingEffort: ThinkingEffort | undefined;
  if (rawBody.thinkingEffort !== undefined && rawBody.thinkingEffort !== null && rawBody.thinkingEffort !== '') {
    if (typeof rawBody.thinkingEffort !== 'string') {
      return { ok: false, error: '非法的思考强度 thinkingEffort' };
    }
    const normalizedEffort = rawBody.thinkingEffort.trim().toLowerCase();
    if (normalizedEffort.length > 0) {
      if (!Object.hasOwn(THINKING_EFFORT_MAP, normalizedEffort)) {
        return { ok: false, error: `非法的思考强度 thinkingEffort：${rawBody.thinkingEffort}` };
      }
      thinkingEffort = THINKING_EFFORT_MAP[normalizedEffort];
    }
  }

  let debug: boolean | undefined;
  if (rawBody.debug !== undefined && rawBody.debug !== null) {
    if (typeof rawBody.debug !== 'boolean') return { ok: false, error: '参数 debug 必须为布尔值' };

    debug = rawBody.debug;
  }

  let traceEnabled: boolean | undefined;
  if (rawBody.traceEnabled !== undefined && rawBody.traceEnabled !== null) {
    if (typeof rawBody.traceEnabled !== 'boolean') {
      return { ok: false, error: '参数 traceEnabled 必须为布尔值' };
    }
    traceEnabled = rawBody.traceEnabled;
  }

  let clientMsgId: string | undefined;
  if (rawBody.clientMsgId !== undefined && rawBody.clientMsgId !== null && rawBody.clientMsgId !== '') {
    if (typeof rawBody.clientMsgId !== 'string') {
      return { ok: false, error: '参数 clientMsgId 必须为字符串' };
    }
    const cleanClientMsgId = rawBody.clientMsgId.trim();
    if (cleanClientMsgId.length > 0) {
      if (!/^[A-Za-z0-9_-]{1,64}$/u.test(cleanClientMsgId)) {
        return { ok: false, error: '参数 clientMsgId 须为 1-64 位字母、数字、下划线或短横线' };
      }
      clientMsgId = cleanClientMsgId;
    }
  }

  return {
    ok: true,
    value: {
      text,               /** 原始消息正文（携带附件时可为空串） */
      bot,                /** 可选目标机器人 */
      from,               /** 可选发送方 */
      workspace,          /** 可选工作区 */
      sessionId,          /** 可选会话 ID */
      kind,               /** 可选会话类型 */
      taskId,             /** 可选任务 ID */
      thinkingEffort,     /** 可选思考强度 */
      model,              /** 可选单轮模型覆盖标识 */
      attachments,        /** 可选图片或文本文件附件列表 */
      debug,              /** 可选单轮开启全链路事件轨迹调试录制 */
      traceEnabled,       /** 可选新建会话时直接持久化开启本会话调试录制 */
      clientMsgId,        /** 可选客户端幂等消息 ID */
    },
  };
}

/**
 * 将已核验 HTTP 鉴权上下文投影为不含令牌的最小可持久化队列鉴权对象。
 * @param auth 服务端核验后的 AuthContext。
 * @returns 最小鉴权投影或 undefined。
 */
function buildPersistedQueueActor(auth: security.AuthContext): PersistedActor | undefined {
  if (!auth.verified) return undefined;

  return {
    verified: true,
    isLocal: auth.isLocal,
    role: auth.role,
    ...(auth.userId !== undefined && { userId: auth.userId }),
    ...(auth.username !== undefined && { username: auth.username }),
    ...(auth.allowedWorkspaces !== undefined && { allowedWorkspaces: [...auth.allowedWorkspaces] }),
  };
}

/**
 * 校验并提取 GET /api/sessions 查询参数（支持 ?botId=&workspace=&kind=&limit=100）。
 * @param rawQuery Fastify 请求 query 对象。
 * @returns 校验通过的查询条件或可读 400 错误提示。
 */
function parseSessionsListQuery(
  rawQuery: unknown,
): { readonly ok: true; readonly value: ParsedSessionsListQuery } | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawQuery)) {
    return { ok: true, value: { limit: DEFAULT_SESSIONS_LIST_LIMIT } };
  }

  let botId: string | undefined;
  if (typeof rawQuery.botId === 'string' && rawQuery.botId.trim().length > 0) {
    botId = rawQuery.botId.trim();
  }

  let workspace: string | undefined;
  if (typeof rawQuery.workspace === 'string' && rawQuery.workspace.trim().length > 0) {
    workspace = rawQuery.workspace.trim();
  }

  let kind: BotSessionKind | undefined;
  if (typeof rawQuery.kind === 'string' && rawQuery.kind.trim().length > 0) {
    const cleanKind = rawQuery.kind.trim();
    if (cleanKind !== 'front' && cleanKind !== 'background' && cleanKind !== 'guest') {
      return { ok: false, error: '非法的会话类型 kind（仅支持 front | background | guest）' };
    }
    kind = cleanKind;
  }

  let limit = DEFAULT_SESSIONS_LIST_LIMIT;
  if (rawQuery.limit !== undefined && rawQuery.limit !== '') {
    if (typeof rawQuery.limit !== 'string' || !NON_NEGATIVE_INT_RE.test(rawQuery.limit.trim())) {
      return { ok: false, error: 'limit 必须为正整数' };
    }
    const parsedLimit = Number(rawQuery.limit.trim());
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_SESSIONS_LIST_LIMIT) {
      return { ok: false, error: `limit 必须为 1~${String(MAX_SESSIONS_LIST_LIMIT)} 的整数` };
    }
    limit = parsedLimit;
  }

  return {
    ok: true,
    value: {
      botId,        /** 可选机器人 ID 过滤 */
      workspace,    /** 可选工作区名称过滤 */
      kind,         /** 可选会话类型过滤 */
      limit,        /** 返回条数上限 */
    },
  };
}

/**
 * 解析 SSE 断线续传游标（`Last-Event-ID` 有效非负整数优先于 `?afterSeq=`，避免 EventSource 重连回放重复帧）。
 * @param req Fastify 请求对象。
 * @returns 非负整数起点游标或 400 错误提示。
 */
function parseSseAfterSeq(
  req: FastifyRequest,
): { readonly ok: true; readonly afterSeq: number } | { readonly ok: false; readonly error: string } {
  //G 红军 P2-2：浏览器 EventSource 重连会携带原 URL（含 ?afterSeq=0）与最新 Last-Event-ID，必须优先采用 Last-Event-ID。
  const rawLastEventId = req.headers['last-event-id'];
  let lastEventText: string | undefined;
  if (typeof rawLastEventId === 'string') {
    lastEventText = rawLastEventId.trim();
  }
  if (Array.isArray(rawLastEventId) && typeof rawLastEventId[0] === 'string') {
    lastEventText = rawLastEventId[0].trim();
  }
  if (lastEventText !== undefined && lastEventText.length > 0 && NON_NEGATIVE_INT_RE.test(lastEventText)) {
    const parsedHeaderSeq = Number(lastEventText);
    if (Number.isSafeInteger(parsedHeaderSeq)) return { ok: true, afterSeq: parsedHeaderSeq };
  }

  if (checks.isRecord(req.query) && req.query.afterSeq !== undefined && req.query.afterSeq !== '') {
    if (typeof req.query.afterSeq !== 'string' || !NON_NEGATIVE_INT_RE.test(req.query.afterSeq.trim())) {
      return { ok: false, error: 'afterSeq 必须为非负整数' };
    }
    const parsedQuerySeq = Number(req.query.afterSeq.trim());
    if (!Number.isSafeInteger(parsedQuerySeq)) return { ok: false, error: 'afterSeq 超出安全整数范围' };

    return { ok: true, afterSeq: parsedQuerySeq };
  }

  return { ok: true, afterSeq: 0 };
}

/**
 * 从 Cordis `internal/dispatch` 事件参数数组中尽力提取关联的 `sessionId`。
 * @param args Cordis 事件原始参数列表。
 * @returns 关联会话 ID；无关联返回 undefined。
 */
function extractSessionIdFromArgs(args: readonly unknown[]): string | undefined {
  for (const arg of args) {
    if (!checks.isRecord(arg)) {
      continue;
    }
    if (checks.isRecord(arg.row) && typeof arg.row.id === 'string' && arg.row.id.trim().length > 0) {
      return arg.row.id.trim();
    }
    if (checks.isRecord(arg.session) && checks.isRecord(arg.session.row) && typeof arg.session.row.id === 'string') {
      const nestedId = arg.session.row.id.trim();
      if (nestedId.length > 0) return nestedId;
    }
    if (typeof arg.sessionId === 'string' && arg.sessionId.trim().length > 0) {
      return arg.sessionId.trim();
    }
    if (typeof arg.session === 'string' && arg.session.trim().length > 0) return arg.session.trim();
  }
  return undefined;
}

/**
 * 从可选内存 Session 与数据库会话快照中提取外部 Relay AI 转发挂起态元信息（仅含非空 workerId 时有效）。
 * @param memSession 可选内存 Session 实例。
 * @param storedSession 可选数据库持久化会话记录。
 * @returns 有效 RelayPendingMeta 或 undefined。
 */
function readRelayPendingFromSessions(
  memSession: Session | undefined,
  storedSession: StoredSessionRecord | undefined,
): RelayPendingMeta | undefined {
  const memVal = memSession?.getMeta<unknown>('relayPending');
  if (checks.isRecord(memVal) && typeof memVal.workerId === 'string' && memVal.workerId.trim().length > 0) {
    return memVal as unknown as RelayPendingMeta;
  }

  const storedVal = storedSession?.meta?.relayPending;
  if (storedVal !== undefined && typeof storedVal.workerId === 'string' && storedVal.workerId.trim().length > 0) {
    return storedVal;
  }
  return undefined;
}

/**
 * 校验工作区名称参数，拒绝任何目录穿越或分隔符（SEC-03）。
 * @param rawWorkspace 原始工作区查询参数。
 * @returns 校验通过的合法工作区名称。
 */
function parseSafeMediaWorkspaceParam(rawWorkspace: string): string {
  const cleanWorkspace = rawWorkspace.trim();
  if (
    cleanWorkspace.includes('..')
    || cleanWorkspace.includes('/')
    || cleanWorkspace.includes('\\')
    || !checks.SAFE_WORKSPACE_NAME.test(cleanWorkspace)
  ) {
    throw new security.SecurityError('SEC-03', 403, `非法的媒体工作区名称：${rawWorkspace}`);
  }
  return cleanWorkspace;
}

/**
 * 校验并解析本地白名单媒体文件的物理路径（SEC-03 防目录穿越与符号链接逃逸，仅放行 channels/、media-gen/ 与已授权工作区）。
 * @param input Cordis 上下文与查询参数 path / workspace。
 * @returns 经 realpath 核验的真实物理路径与对应白名单 MIME 类型。
 */
function resolveSafeInboxMediaFile(input: {
  readonly ctx: cordis.Context;      /** Cordis 插件上下文句柄 */
  readonly rawPath: unknown;         /** 查询参数 path 原文 */
  readonly rawWorkspace: unknown;    /** 可选查询参数 workspace 原文 */
}): { readonly realFilePath: string; readonly mimeType: string } {
  if (typeof input.rawPath !== 'string') {
    throw new security.SecurityError('SEC-03', 400, '缺少媒体文件路径参数 path');
  }

  const trimmedPath = input.rawPath.trim();
  if (trimmedPath.length === 0 || trimmedPath.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '媒体文件路径不能为空或包含非法空字节');
  }
  if (checks.isAbsoluteOrDrivePath(trimmedPath) || path.isAbsolute(trimmedPath)) {
    throw new security.SecurityError('SEC-03', 403, `禁止传入绝对路径、反斜杠根或盘符：${trimmedPath}`);
  }

  const normalizedRel = trimmedPath.replace(/\\/gu, '/');
  const segments = normalizedRel.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new security.SecurityError('SEC-03', 403, `媒体路径包含非法目录穿越或空段：${trimmedPath}`);
    }
  }

  const extName = path.posix.extname(normalizedRel).toLowerCase();
  const mimeType = INBOX_MEDIA_EXT_MIME_MAP[extName];
  if (mimeType === undefined) {
    throw new security.SecurityError('SEC-03', 403, `仅允许读取白名单图片/音频/视频文件：${extName || '(无后缀)'}`);
  }

  if (typeof input.rawWorkspace === 'string' && input.rawWorkspace.trim().length > 0) {
    const cleanWsName = parseSafeMediaWorkspaceParam(input.rawWorkspace);
    const wsInfo = input.ctx.workspaces.getWorkspace(cleanWsName);
    if (wsInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWsName}`);
    }
    const realFilePath = security.resolveSafeWorkspacePath(wsInfo.root, normalizedRel);
    return { realFilePath, mimeType };
  }

  //M 放行数据目录下只读媒体子目录（channels/ 入站媒体 与 media-gen/ 原生生图配音输出），逐条经 realpath 校验边界。
  for (const dataSubdir of ['channels', 'media-gen'] as const) {
    const dirPrefix = `${dataSubdir}/`;
    if (!normalizedRel.startsWith(dirPrefix)) {
      continue;
    }
    const subRel = normalizedRel.slice(dirPrefix.length);
    const mediaDirRoot = path.join(input.ctx.resources.root, dataSubdir);
    if (!fsSync.existsSync(mediaDirRoot)) {
      throw new security.SecurityError('SEC-03', 404, `目标媒体目录不存在：${trimmedPath}`);
    }
    const realFilePath = security.resolveSafeWorkspacePath(mediaDirRoot, subRel);
    return { realFilePath, mimeType };
  }

  if (normalizedRel.startsWith('workspace/')) {
    const subRel = normalizedRel.slice('workspace/'.length);
    const defaultWs = input.ctx.workspaces.getWorkspace('default');
    if (defaultWs === undefined) {
      throw new security.SecurityError('SEC-03', 404, '默认工作区未登记');
    }
    const realFilePath = security.resolveSafeWorkspacePath(defaultWs.root, subRel);
    return { realFilePath, mimeType };
  }

  if (normalizedRel.startsWith('workspaces/')) {
    const rest = normalizedRel.slice('workspaces/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) {
      throw new security.SecurityError('SEC-03', 403, `非法工作区媒体路径：${trimmedPath}`);
    }
    const cleanWsName = parseSafeMediaWorkspaceParam(rest.slice(0, slashIdx));
    const subRel = rest.slice(slashIdx + 1);
    const wsInfo = input.ctx.workspaces.getWorkspace(cleanWsName);
    if (wsInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWsName}`);
    }
    const realFilePath = security.resolveSafeWorkspacePath(wsInfo.root, subRel);
    return { realFilePath, mimeType };
  }

  throw new security.SecurityError(
    'SEC-03',
    403,
    `仅允许读取 channels/、media-gen/ 或已授权工作区内的媒体文件：${trimmedPath}`,
  );
}

/**
 * 解析 HTTP `Range: bytes=start-end` 单区间请求头（支持音视频进度条拖动）。
 * @param rangeHeader 原始 Range 请求头文本。
 * @param fileSize 目标文件总字节数。
 * @returns 合法区间起止字节，无 Range 返回 undefined，非法区间返回 `'invalid'`。
 */
function parseByteRangeHeader(
  rangeHeader: string | string[] | undefined,
  fileSize: number,
): { readonly start: number; readonly end: number } | 'invalid' | undefined {
  let rawRange: string | undefined;
  if (typeof rangeHeader === 'string') {
    rawRange = rangeHeader.trim();
  }
  if (Array.isArray(rangeHeader) && typeof rangeHeader[0] === 'string') {
    rawRange = rangeHeader[0].trim();
  }
  if (rawRange === undefined || rawRange.length === 0) return undefined;

  const matched = SINGLE_BYTE_RANGE_RE.exec(rawRange);
  if (matched === null) return 'invalid';

  const start = Number(matched[1]);
  let end = fileSize - 1;
  if (matched[2] !== undefined && matched[2].length > 0) {
    end = Math.min(Number(matched[2]), fileSize - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= fileSize) {
    return 'invalid';
  }
  return { start, end };
}

/**
 * 规整状态字符串为终态或运行态。
 * @param rawStatus 原始状态文本。
 * @returns 合法的 SessionState。
 */
function toNormalizedState(rawStatus: string): SessionState {
  if (rawStatus === 'running' || rawStatus === 'done' || rawStatus === 'stopped' || rawStatus === 'failed') {
    return rawStatus;
  }
  return 'idle';
}

/**
 * 构造单条标准 SSE 数据帧字符串。
 * @param input 事件名、可选序号 ID 与 JSON 载荷。
 * @returns 符合 `text/event-stream` 规范的帧文本。
 */
function formatSseFrame(input: {
  readonly id?: string;       /** 可选事件序号 ID */
  readonly event: string;     /** 事件类型名 */
  readonly data: unknown;     /** JSON 序列化载荷 */
}): string {
  let frame = '';
  if (input.id !== undefined) {
    frame += `id: ${input.id}\n`;
  }
  frame += `event: ${input.event}\n`;
  frame += `data: ${JSON.stringify(input.data)}\n\n`;
  return frame;
}

/**
 * 单个会话的实时 SSE 推送流控制器：
 * 负责串行化 `ctx.trace` 增量 `seq` 推送、会话状态广播、心跳保活，并在客户端断开或插件停机时彻底释放资源。
 */
class SseSessionStream {
  readonly sessionId: string;                                            /** 订阅的目标会话 ID */
  private readonly req: FastifyRequest;                                  /** 原始请求对象（用于监听 close） */
  private readonly reply: FastifyReply;                                  /** Fastify 响应对象（hijack 后直写 raw） */
  private readonly getTraceService: () => TraceService | undefined;      /** 按需获取可选 trace 服务 */
  private readonly allowTrace: boolean;                                  /** T0 安全开关：guest 账号严禁推送 event: trace */
  private readonly onClosed: (stream: SseSessionStream) => void;         /** 清理注销回调 */
  private readonly onFrameSent: (() => void) | undefined;                /** 实际发出 SSE 数据帧时的统计回调 */
  private lastSentSeq: number;                                           /** 当前流已发出的最大 trace seq 游标 */
  private closed = false;                                                /** 流是否已关闭 */
  private finalizing = false;                                            /** 流是否已进入终态收尾阶段 */
  private sentTerminalSession = false;                                   /** 是否已向该流发出终态 session 事件 */
  private sentDoneEvent = false;                                         /** 是否已发出 done 事件 */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;    /** 定期心跳定时器 */
  private pollTimer: ReturnType<typeof setInterval> | undefined;         /** 可选 trace 兜底轮询定时器 */
  private pumpTail: Promise<void> = Promise.resolve();                   /** 串行化 trace 查询与推送的 Promise 链 */
  private pumpQueued = false;                                            /** 是否有尚未启动的待排空请求 */
  private readonly handleRawClose: () => void;                           /** 绑定到 req.raw / reply.raw 的断开清理句柄 */

  /**
   * 构造单个 SSE 会话流控制器。
   * @param params 会话 ID、Fastify 请求/响应对象、起始游标与清理回调。
   */
  constructor(params: {
    readonly sessionId: string;                                      /** 目标会话 ID */
    readonly req: FastifyRequest;                                    /** Fastify 请求对象 */
    readonly reply: FastifyReply;                                    /** Fastify 响应对象 */
    readonly afterSeq: number;                                       /** 断线续传起始游标 */
    readonly getTraceService: () => TraceService | undefined;        /** 可选 trace 服务访问器 */
    readonly allowTrace?: boolean;                                   /** 是否允许推送 event: trace（guest 必须为 false） */
    readonly onClosed: (stream: SseSessionStream) => void;           /** 流关闭注销回调 */
    readonly onFrameSent?: () => void;                               /** 可选真实发送 SSE 帧计数回调 */
  }) {
    this.sessionId = params.sessionId;
    this.req = params.req;
    this.reply = params.reply;
    this.lastSentSeq = params.afterSeq;
    this.getTraceService = params.getTraceService;
    this.allowTrace = params.allowTrace !== false;
    this.onClosed = params.onClosed;
    this.onFrameSent = params.onFrameSent;
    this.handleRawClose = (): void => {
      this.close();
    };
  }

  /**
   * 启动 SSE 响应头传输、挂接断开监听器并启动心跳与轨迹增量推送定时器。
   * @param heartbeatMs 心跳间隔毫秒数。
   */
  start(heartbeatMs: number): void {
    this.reply.hijack();
    this.reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',    /** 标准 SSE 媒体类型 */
      'cache-control': 'no-cache, no-transform',             /** 禁止代理缓存或改写流 */
      connection: 'keep-alive',                              /** 保持长连接 */
      'x-accel-buffering': 'no',                             /** 禁用 Nginx 响应缓冲 */
    });
    this.reply.raw.flushHeaders?.();
    //M 立即发送轻量 SSE 注释帧，使反向代理与客户端 fetch 在首条模型输出前即刻就绪。
    this.writeRaw(': stream-open\n\n');

    //M 监听底层连接关闭与响应结束事件，第一时间回收定时器防泄漏。
    this.req.raw.on('close', this.handleRawClose);
    this.reply.raw.on('close', this.handleRawClose);

    this.heartbeatTimer = setInterval(() => {
      this.writeRaw(': ping\n\n');
    }, heartbeatMs);
    this.heartbeatTimer.unref();

    if (this.allowTrace && this.getTraceService() !== undefined) {
      this.pollTimer = setInterval(() => {
        this.schedulePump();
      }, TRACE_FALLBACK_POLL_MS);
      this.pollTimer.unref();
    }
  }

  /**
   * 获取当前已发送的最大 trace seq 游标（供架构观测统计读取）。
   * @returns 最近推送的 seq 游标。
   */
  getLastSentSeq(): number {
    return this.lastSentSeq;
  }

  /**
   * 判定流是否已经关闭。
   * @returns 已关闭返回 true。
   */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * 判定是否已进入终态收尾阶段。
   * @returns 正在或已完成收尾返回 true。
   */
  isFinalizing(): boolean {
    return this.finalizing;
  }

  /**
   * 调度一次异步串行 trace 增量拉取并推送给客户端（同流合并抖动、绝不并发重发）。
   */
  schedulePump(): void {
    if (!this.allowTrace || this.closed || this.finalizing || this.pumpQueued) return;
    if (this.getTraceService() === undefined) return;

    this.pumpQueued = true;
    this.pumpTail = this.pumpTail
      .then(async () => {
        this.pumpQueued = false;
        await this.drainTraceEvents();
      })
      .catch(() => {
        //G 忽略流终止过程中产生的查询或写入竞态异常，确保链不断裂。
      });
  }

  /**
   * 向客户端推送一条 `event: session` 状态更新帧。
   * @param payload 会话状态载荷。
   * @param isTerminal 是否属于终态状态更新。
   */
  sendSessionEvent(payload: SseSessionEventPayload, isTerminal: boolean): void {
    if (this.closed) return;

    if (isTerminal) {
      this.sentTerminalSession = true;
    }
    this.writeRaw(formatSseFrame({ event: 'session', data: payload }), true);
  }

  /**
   * 向客户端推送一条 `event: queue` 持久化队列状态变化帧。
   * @param payload 队列状态变化载荷。
   */
  sendQueueEvent(payload: QueueChange): void {
    if (this.closed) return;

    this.writeRaw(formatSseFrame({ event: 'queue', data: payload }), true);
  }

  /**
   * 排空所有挂起 trace 事件，并在需要时补发终态 `session` 事件与 `done` 事件后干净关闭连接。
   * @param sessionPayload 终态会话快照载荷。
   * @param donePayload 终态完成载荷。
   */
  async flushAndFinalize(sessionPayload: SseSessionEventPayload, donePayload: SseDoneEventPayload): Promise<void> {
    if (this.closed || this.finalizing) return;

    this.finalizing = true;
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }

    this.pumpTail = this.pumpTail
      .then(async () => {
        if (!this.allowTrace) return;

        const traceService = this.getTraceService();
        if (traceService !== undefined && !this.closed) {
          await traceService.flush();
          await this.drainTraceEvents();
        }
      })
      .catch(() => {
        //G 终态收尾阶段的 trace 异常绝不阻碍 done 发送与连接关闭。
      });
    await this.pumpTail;

    if (this.closed) return;

    if (!this.sentTerminalSession) {
      this.sendSessionEvent(sessionPayload, true);
    }
    if (!this.sentDoneEvent) {
      this.sentDoneEvent = true;
      this.writeRaw(formatSseFrame({ event: 'done', data: donePayload }), true);
    }
    this.close();
  }

  /**
   * 彻底清理心跳/轮询定时器、摘除事件监听并安全关闭底层 HTTP 响应流。
   */
  close(): void {
    if (this.closed) return;

    this.closed = true;
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.req.raw.off('close', this.handleRawClose);
    this.reply.raw.off('close', this.handleRawClose);
    this.onClosed(this);

    if (!this.reply.raw.writableEnded && !this.reply.raw.destroyed) {
      try {
        this.reply.raw.end();
      } catch {
        //G 忽略已半开/断开套接字的收尾异常。
      }
    }
  }

  /**
   * 按 `lastSentSeq` 增量拉取并发送全部尚未推送的 `TraceEventItem`（严格单调去重）。
   */
  private async drainTraceEvents(): Promise<void> {
    if (!this.allowTrace) return;

    const traceService = this.getTraceService();
    if (traceService === undefined || this.closed) return;

    while (!this.closed) {
      const batch: TraceEventItem[] = await traceService.querySessionTrace({
        sessionId: this.sessionId,
        afterSeq: this.lastSentSeq,
        limit: TRACE_BATCH_LIMIT,
      });
      if (this.closed || batch.length === 0) {
        break;
      }
      for (const item of batch) {
        if (this.closed) {
          break;
        }
        if (item.seq <= this.lastSentSeq) {
          continue;
        }
        this.lastSentSeq = item.seq;
        this.writeRaw(
          formatSseFrame({
            id: String(item.seq),
            event: 'trace',
            data: item,
          }),
          true,
        );
      }
      if (batch.length < TRACE_BATCH_LIMIT) {
        break;
      }
    }
  }

  /**
   * 安全写入原始 SSE 文本块；若底层套接字已关闭则自动触发资源清理，实际发出数据帧时触发帧计数回调。
   * @param chunk SSE 文本块。
   * @param isDataFrame 是否属于真实业务 SSE 数据帧（session / trace / done；注释心跳为 false）。
   */
  private writeRaw(chunk: string, isDataFrame = false): void {
    if (this.closed) return;

    if (this.reply.raw.writableEnded || this.reply.raw.destroyed) {
      this.close();
      return;
    }

    try {
      this.reply.raw.write(chunk);
      if (isDataFrame) {
        this.onFrameSent?.();
      }
    } catch {
      this.close();
    }
  }
}

/**
 * 纯后端 JSON API 与 SSE 实时推送服务：
 * 在 Fastify 监听前通过 http/register 挂接全部核心路由、异步 202 接口及 SSE 事件流。
 */
export class WebApiService extends cordis.Service {
  private mountedServer: JimuHttpServer | undefined;                                  /** Fastify HTTP 服务实例 */
  private readonly sseHeartbeatMs: number;                                            /** SSE 心跳周期毫秒数 */
  private readonly asyncRuns = new Map<string, AsyncRunState>();                      /** sessionId -> 异步状态 */
  private readonly pendingRelayRuns = new Map<number, AsyncRunState>();               /** relayId -> 挂起状态 */
  private readonly settledRelayRunIds = new Set<number>();                            /** C3/C4 已结清去重集合，杜绝双重递减 */
  private readonly sseStreamsBySession = new Map<string, Set<SseSessionStream>>();    /** sessionId -> 活跃 SSE 流 */
  private totalSseConnections = 0;                                                    /** 累计 SSE 连接数 */
  private totalSseFramesSent = 0;                                                     /** 累计 SSE 推送帧数 */
  private recentSseSessions: Array<{
    readonly sessionId: string;                                                       /** 会话 ID */
    readonly connectedAt: number;                                                     /** 建立连接时间 */
    readonly lastSeq: number;                                                         /** 最近推送序号 */
  }> = [];                                                                            /** 最近 SSE 推送会话清单 */
  private disposed = false;                                                           /** 服务已卸载标志 */

  /**
   * 初始化纯后端 JSON API 服务：监听 http/register 挂载路由，并在 config/reloaded 与会话/轨迹事件中同步状态。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'webApi');
    this.sseHeartbeatMs = parseSseHeartbeatMs(rawConfig);
    notifyMod.mountDesktopNotify({ ctx });

    //M HTTP 服务进入监听前触发 http/register，挂载纯后端 JSON 与 SSE 路由。
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    //M 配置重载成功后热更新 HTTP 服务持有的双令牌，无需重启进程。
    ctx.on('config/reloaded', (next: checks.JimuConfig) => {
      if (this.mountedServer !== undefined) {
        this.mountedServer.updateToken(next.server.token, next.server.workerToken);
      }
    });

    //M 旁听 Cordis 全量事件派发与 trace/record，仅当存在该会话 SSE 订阅时唤醒增量推送。
    ctx.on('internal/dispatch', (_mode, eventName, args: unknown[]) => {
      if (this.disposed || this.sseStreamsBySession.size === 0) return;
      if (typeof eventName !== 'string') return;

      if (eventName === 'trace' || eventName.startsWith('trace/') || eventName.startsWith('internal/')) {
        return;
      }

      const targetSessionId = extractSessionIdFromArgs(args);
      if (targetSessionId !== undefined && this.sseStreamsBySession.has(targetSessionId)) {
        queueMicrotask(() => {
          this.pumpStreamsForSession(targetSessionId);
        });
      }
    });

    ctx.on('trace/record', (payload: TraceRecordPayload) => {
      if (this.disposed || this.sseStreamsBySession.size === 0) return;
      if (!checks.isRecord(payload) || typeof payload.sessionId !== 'string') return;

      const targetSessionId = payload.sessionId.trim();
      if (targetSessionId.length > 0 && this.sseStreamsBySession.has(targetSessionId)) {
        queueMicrotask(() => {
          this.pumpStreamsForSession(targetSessionId);
        });
      }
    });

    ctx.on('session/change', (session: Session, prevState: SessionState) => {
      if (this.disposed) return;

      this.handleSessionChange(session, prevState);
    });

    ctx.on('session-queue/changed', (change: QueueChange) => {
      if (this.disposed) return;

      this.handleQueueChanged(change);
    });

    ctx.on('session-queue/settled', (settled: QueueSettled) => {
      if (this.disposed) return;

      void this.handleQueueSettled(settled);
    });

    ctx.on('relay/message-replied', (repliedMessage: RelayMessageRecord) => {
      if (this.disposed) return;

      this.handleRelayMessageReplied(repliedMessage);
    });

    ctx.on('relay/message-closed', (closedMessage: RelayMessageRecord) => {
      if (this.disposed) return;

      this.handleRelayMessageClosed(closedMessage);
    });

    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 关闭并清理当前所有活跃 SSE 长连接及其定时器和监听器。
   */
  private closeAllSseStreams(): void {
    for (const streamSet of this.sseStreamsBySession.values()) {
      for (const stream of [...streamSet]) {
        stream.close();
      }
    }
    this.sseStreamsBySession.clear();
  }

  /**
   * 返回当前 SSE 实时推流运行态脱敏统计（供架构画布观测接口只读消费）。
   * @returns 在线连接数、累计连接/推帧计数与最近会话摘要。
   */
  getSseRuntimeStats(): {
    readonly activeClients: number;                /** 当前在线 SSE 客户端连接数 */
    readonly activeSessions: readonly string[];    /** 当前活跃 SSE 会话 ID 列表 */
    readonly totalConnections: number;             /** 累计建立的 SSE 连接总数 */
    readonly totalFramesSent: number;              /** 累计推送的 SSE 帧计数 */
    readonly recentSessions: ReadonlyArray<{
      readonly sessionId: string;                 /** 最近建立 SSE 流的会话 ID */
      readonly connectedAt: number;               /** 建立连接毫秒时间戳 */
      readonly lastSeq: number;                   /** 最近推送到的事件序号 */
    }>;                                           /** 最近 SSE 推送会话摘要清单 */
  } {
    let activeClients = 0;
    const activeSessions: string[] = [];
    for (const [sid, streamSet] of this.sseStreamsBySession.entries()) {
      if (streamSet.size > 0) {
        activeClients += streamSet.size;
        activeSessions.push(sid);
      }
    }
    return {
      activeClients,
      activeSessions,
      totalConnections: this.totalSseConnections,
      totalFramesSent: this.totalSseFramesSent,
      recentSessions: [...this.recentSseSessions],
    };
  }

  /**
   * 插件卸载或容器关闭时彻底关闭全部活跃 SSE 流并清空定时器与追踪缓存。
   */
  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    this.closeAllSseStreams();
    this.pendingRelayRuns.clear();
    this.settledRelayRunIds.clear();
    this.asyncRuns.clear();
  }

  /**
   * 将全部 Stage 2 / Stage 4 纯后端 JSON 与 SSE 路由注册到 Fastify 5 实例。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    this.mountedServer = server;
    const app = server.getFastify();
    compressionMod.registerGzipCompressionHook({ server });
    notifyMod.registerNotifyRoute({ server, ctx: this.ctx });
    replyAckMod.registerReplyAckRoutes({ server, ctx: this.ctx });

    //M HTTP 关停前立即关闭全部活跃 SSE 流与心跳定时器，避免 Fastify close() 被长连接挂死。
    app.addHook('preClose', () => {
      this.closeAllSseStreams();
    });

    //M 1. GET /api/bots：返回动态机器人名单（受 SEC-01 requireVerified 保护），自动附带 exclusive_bots 与 Spoke 合成远程 Bot。
    app.get('/api/bots', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      const relaySvc = this.ctx.get('relay');
      const bots: Array<
        ReturnType<typeof this.ctx.bots.listBots>[number] & {
          readonly exclusiveHelper?: RelayExclusiveHelperInfo;             /** 可选外部 AI 独占接管摘要 */
          readonly isRemotePeer?: true;                                    /** 可选远程友机机器人标记 */
          readonly remoteStatus?: RemotePeerBotProfile['remoteStatus'];    /** 可选远程友机连接状态 */
        }
      > = this.ctx.bots.listBots().map((botItem) => {
        const exclusiveHelper: RelayExclusiveHelperInfo | undefined = relaySvc?.getExclusiveHelperInfo(botItem.id);
        if (exclusiveHelper === undefined) return botItem;

        return {
          ...botItem,
          exclusiveHelper,
        };
      });
      const peerNodeSvc = this.ctx.get('peerNode');
      const remoteBot = peerNodeSvc?.getRemoteBotProfile();
      if (remoteBot !== undefined && !bots.some((item) => item.id === remoteBot.id)) {
        bots.push(remoteBot);
      }
      return {
        ok: true,    /** 请求成功标志 */
        bots,        /** 配置中已注册的机器人列表（独占机器人含 exclusiveHelper，Spoke 含合成远程 Bot） */
      };
    });

    //M 1b. GET /api/models/health：查看各模型熔断冷却态、健康度与内存 Token 用量统计（受 SEC-01 requireVerified 保护）。
    app.get('/api/models/health', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      const modelPiSvc = this.ctx.get('modelPi');
      if (modelPiSvc === undefined) {
        return {
          ok: true,
          available: false,
          generatedAt: Date.now(),
          totalModels: 0,
          activeCooldownCount: 0,
          models: [],
        };
      }
      return {
        ok: true,
        available: true,
        ...modelPiSvc.getModelHealthSnapshot(),
      };
    });

    //M 1c. POST /api/peer/message：独立访客客服接口（受 SEC-01 requireBossAdmin 保护，强制 guest 零工具物理隔离）。
    app.post('/api/peer/message', { bodyLimit: PEER_ROUTE_BODY_LIMIT }, async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));

      const parsedPeer = parsePeerMessageBody(req.body);
      if (!parsedPeer.ok) {
        await reply.code(400).send({ ok: false, error: parsedPeer.error });
        return;
      }

      const payload = parsedPeer.value;
      try {
        const peerResult = await this.ctx.bots.receivePeerMessage({
          botId: payload.botId,
          channel: payload.channel,
          accountId: payload.accountId,
          peerId: payload.peerId,
          text: payload.text,
          model: payload.model,
        });
        if (!peerResult.ok) {
          await reply.code(502).send({
            ok: false,
            sessionId: peerResult.sessionId,
            error: peerResult.reply || '客服模型响应异常，请稍后重试',
          });
          return;
        }
        await reply.code(200).send(peerResult);
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        const safeErr = channelHelpers.sanitizeGuestPeerText(getErrorMessage(error));
        await reply.code(400).send({ ok: false, error: safeErr });
      }
    });

    //M 2. POST /api/message：收消息并经 bots + sessions 四关口闭环持久化（受 SEC-01 P0-1 归属与工作区白名单保护）。
    app.post('/api/message', { bodyLimit: MESSAGE_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权调用对话接口');
      }

      const parsedBody = parseMessageBody(req.body);
      if (!parsedBody.ok) {
        await reply.code(400).send({ ok: false, error: parsedBody.error });
        return;
      }

      const payload = parsedBody.value;
      const serverOwner = buildSessionOwnerFromAuth(requestAuth);

      //G P0-1 入口预检：若指定续聊已有会话，先校验会话归属与工作区权限，阻断跨租户会话劫持。
      const requestedSid = payload.sessionId?.trim() ?? '';
      let existingStoredForSync: StoredSessionRecord | undefined;
      let memSessionForSync: Session | undefined;
      let existingAsyncForSync: AsyncRunState | undefined;
      if (requestedSid.length > 0) {
        existingStoredForSync = await this.ctx.bots.getSession(requestedSid);
        memSessionForSync = this.ctx.sessions.get(requestedSid);
        existingAsyncForSync = this.asyncRuns.get(requestedSid);
        if (
          existingStoredForSync !== undefined
          || memSessionForSync !== undefined
          || existingAsyncForSync !== undefined
          || requestedSid.startsWith('peer_')
          || channelHelpers.isPeerSessionId(requestedSid)
        ) {
          this.assertTenantSessionAccess({
            auth: requestAuth,
            sessionId: requestedSid,
            storedSession: existingStoredForSync,
            memSession: memSessionForSync,
            asyncRun: existingAsyncForSync,
          });
        }
      }

      //G P0-1 入口工作区白名单预检：无论显式传 workspace 还是沿用机器人默认工作区均受 allowedWorkspaces 约束。
      let syncBotLookup = payload.bot;
      if (syncBotLookup === undefined && existingStoredForSync !== undefined) {
        syncBotLookup = existingStoredForSync.botId;
      }
      if (syncBotLookup === undefined && existingAsyncForSync !== undefined) {
        syncBotLookup = existingAsyncForSync.botId;
      }

      //M Spoke 远程机器人主框直发路径（Mode A 非流式：写入本地会话并经反向 WS 发送 chat_send，立即返回处理中回执）。
      const peerNodeForSync = this.ctx.get('peerNode');
      const remoteBotForSync = peerNodeForSync?.getRemoteBotProfile();
      if (
        peerNodeForSync !== undefined
        && remoteBotForSync !== undefined
        && syncBotLookup === remoteBotForSync.id
      ) {
        try {
          let remoteSyncSid: string | undefined;
          if (requestedSid.length > 0) {
            remoteSyncSid = requestedSid;
          }
          const dispatched = await peerNodeForSync.dispatchRemoteBotChat({
            sessionId: remoteSyncSid,
            text: payload.text,
            from: payload.from,
            clientMsgId: payload.clientMsgId,
            owner: serverOwner,
          });
          await reply.code(200).send({
            ok: true,
            messageId: dispatched.messageId,
            sessionId: dispatched.sessionId,
            turnNodeId: '',
            bot: dispatched.botName,
            reply: dispatched.statusMessage,
            status: 'running',
            steps: 0,
            toolRecords: [],
            channel: 'http',
            routedTo: `remote:${remoteBotForSync.remoteStatus.nodeId}`,
          });
          return;
        } catch (error: unknown) {
          if (error instanceof security.SecurityError) {
            throw error;
          }
          await reply.code(400).send({ ok: false, error: getErrorMessage(error) });
          return;
        }
      }

      const previewBot = this.ctx.bots.getBot(syncBotLookup);
      let previewWs = payload.workspace?.trim() ?? '';
      if (previewWs.length === 0) {
        previewWs = this.resolveSessionWorkspace(existingStoredForSync, memSessionForSync, existingAsyncForSync);
      }
      if (previewWs.length === 0 && previewBot !== undefined) {
        previewWs = previewBot.workspace.trim();
      }
      const hasAllowedWorkspaceLimit =
        requestAuth.allowedWorkspaces !== undefined && requestAuth.allowedWorkspaces.length > 0;
      if (previewWs.length > 0 || hasAllowedWorkspaceLimit) {
        sessionExportMod.assertWorkspaceAllowedForAuth({
          auth: requestAuth,
          workspace: previewWs,
        });
      }

      //M 调度机器人收消息并持久化全链路记录（优先经 sessionQueue 共用同会话 FIFO）；SecurityError 交由统一错误处理器映射状态码。
      try {
        const requestArrivedAt = Date.now();
        const sessionQueueSvc = this.ctx.get('sessionQueue');
        const isAdminDebugAllowed = requestAuth.verified && requestAuth.role === 'boss_admin';
        const effectiveDebugFlag = isAdminDebugAllowed && payload.debug === true;
        const isDebug = isAdminDebugAllowed && (paramDiff.isStackDocDebugText(payload.text) || effectiveDebugFlag);
        const syncTraceParams: Record<string, unknown> = {
          channel: 'web',
          endpoint: '/api/message',
          botId: payload.bot ?? '',
          sessionId: payload.sessionId ?? '',
          workspace: payload.workspace ?? '',
          model: payload.model ?? '',
          userText: paramDiff.redactParamString(payload.text, 2000).text,
          userTextPreview: paramDiff.buildRedactedTextPreview(payload.text, 120),
          isDebug,
          attachmentCount: payload.attachments?.length ?? 0,
          textLength: payload.text.length,
          status: 'running',
        };
        const syncResult = await spanContext.traceFn({
          anchorKey: 'turn/src/plugins/web-api/index.ts#WebApiService',
          sessionId: payload.sessionId?.trim() ?? '',
          params: syncTraceParams,
          run: async (): Promise<ReceiveMessageResult> => {
            let result: ReceiveMessageResult | undefined;
            if (sessionQueueSvc !== undefined) {
              let syncSessionId = `ses_${crypto.randomBytes(4).toString('hex')}`;
              if (payload.sessionId !== undefined && payload.sessionId.trim().length > 0) {
                syncSessionId = payload.sessionId.trim();
              }
              let syncClaimKey = `web:sync:${crypto.randomBytes(8).toString('hex')}`;
              if (payload.clientMsgId !== undefined) {
                syncClaimKey = `web:${requestAuth.userId ?? 'local'}:${payload.clientMsgId}`;
              }
              const handle = await sessionQueueSvc.enqueue({
                sessionId: syncSessionId,
                claimKey: syncClaimKey,
                kind: 'user',
                observedAt: requestArrivedAt,
                awaitResult: true,
                origin: {
                  channel: 'http',
                  ...(payload.clientMsgId !== undefined && { clientMsgId: payload.clientMsgId }),
                },
                input: {
                  text: payload.text,
                  bot: payload.bot,
                  from: payload.from,
                  channel: 'http',
                  workspace: payload.workspace,
                  kind: payload.kind,
                  taskId: payload.taskId,
                  thinkingEffort: payload.thinkingEffort,
                  model: payload.model,
                  attachments: payload.attachments,
                  debug: effectiveDebugFlag,
                  traceEnabled: payload.traceEnabled,
                  owner: serverOwner,
                  actor: buildPersistedQueueActor(requestAuth),
                },
              });
              const settled = await handle.settled;
              if (settled.error !== undefined) {
                if (settled.error instanceof Error) {
                  throw settled.error;
                }
                throw new Error(getErrorMessage(settled.error));
              }
              result = settled.receiveResult ?? {
                ok: settled.outcome.ok,
                messageId: settled.outcome.messageId,
                sessionId: handle.item.sessionId,
                turnNodeId: settled.outcome.turnNodeId ?? '',
                bot: previewBot?.name ?? payload.bot ?? 'default',
                reply: settled.outcome.reply,
                status: settled.outcome.status,
                steps: 0,
                toolRecords: [],
                channel: 'http',
                routedTo: settled.outcome.routedTo,
                relayMessageId: settled.outcome.relayMessageId,
              };
            }
            if (result === undefined) {
              result = await this.ctx.bots.receiveMessage({
                text: payload.text,                        /** 用户发送的原始消息文本 */
                bot: payload.bot,                          /** 可选目标机器人名称或 ID */
                from: payload.from,                        /** 可选发信来源或发送者标识 */
                channel: 'http',                           /** 服务端强制声明 HTTP 渠道（防 R-01 伪造 from 绕过 A1） */
                workspace: payload.workspace,              /** 可选覆盖绑定的工作区名称 */
                sessionId: payload.sessionId,              /** 可选复用的历史会话 ID */
                kind: payload.kind,                        /** 可选会话类型 */
                taskId: payload.taskId,                    /** 可选任务 ID */
                thinkingEffort: payload.thinkingEffort,    /** 可选思考强度 */
                model: payload.model,                      /** 可选单轮模型覆盖标识 */
                attachments: payload.attachments,          /** 可选图片或文本文件附件列表 */
                debug: effectiveDebugFlag,                 /** 仅 boss_admin 允许单轮开启全链路事件轨迹调试录制 */
                traceEnabled: payload.traceEnabled,        /** 可选新建会话时直接持久化开启调试录制 */
                owner: serverOwner,                        /** 服务端依据 requestAuth 强制写入的只读会话归属信息 */
                actor: requestAuth,                        /** 服务端鉴权上下文（服务层纵深校验归属与工作区边界） */
                clientMsgId: payload.clientMsgId,          /** 可选客户端幂等消息 ID */
              });
            }
            syncTraceParams.sessionId = result.sessionId;
            syncTraceParams.status = result.status;
            syncTraceParams.replyLength = result.reply.length;
            syncTraceParams.replyText = paramDiff.redactParamString(result.reply, 4000).text;
            syncTraceParams.replyPreview = paramDiff.buildRedactedTextPreview(result.reply, 120);
            let routeDecision = `local:${result.bot}`;
            if (result.routedTo !== undefined && result.routedTo.length > 0) {
              routeDecision = `route:${result.routedTo}`;
            }
            syncTraceParams.routeDecision = routeDecision;
            if (result.routedTo !== undefined && result.routedTo.length > 0) {
              syncTraceParams.routeTarget = result.routedTo;
            }
            return result;
          },
        });
        await reply.code(200).send(syncResult);
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        await reply.code(400).send({ ok: false, error: getErrorMessage(error) });
      }
    });

    //M 2b. POST /api/message/async：校验入参后先落库 session_queue 持久化再秒回 HTTP 202 Accepted（重复 clientMsgId 幂等回 200）。
    app.post('/api/message/async', { bodyLimit: MESSAGE_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const requestArrivedAt = Date.now();
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权调用异步对话接口');
      }
      if (this.disposed) {
        await reply.code(503).send({ ok: false, error: 'service_disposed' });
        return;
      }

      const parsedBody = parseMessageBody(req.body);
      if (!parsedBody.ok) {
        await reply.code(400).send({ ok: false, error: parsedBody.error });
        return;
      }

      const payload = parsedBody.value;
      const serverOwner = buildSessionOwnerFromAuth(requestAuth);
      let targetSessionId = `ses_${crypto.randomBytes(4).toString('hex')}`;
      if (payload.sessionId !== undefined && payload.sessionId.trim().length > 0) {
        targetSessionId = payload.sessionId.trim();
      }

      const existingStored = await this.ctx.bots.getSession(targetSessionId);
      const existingAsync = this.asyncRuns.get(targetSessionId);
      const memSession = this.ctx.sessions.get(targetSessionId);
      let existingKind: BotSessionKind | undefined = existingStored?.kind;
      if (existingKind === undefined && memSession !== undefined) {
        const rawMemKind = memSession.row.kind;
        if (rawMemKind === 'front' || rawMemKind === 'background' || rawMemKind === 'guest') {
          existingKind = rawMemKind;
        }
      }
      if (existingKind === undefined && existingAsync !== undefined) {
        existingKind = existingAsync.kind;
      }
      if (existingKind === 'guest' || targetSessionId.startsWith('peer_')) {
        throw new security.SecurityError('SEC-01', 403, 'PeerApi 访客隔离会话禁止经常规异步对话接口续聊');
      }
      //G P0-1：续聊已有会话或 Mode A 友机隔离会话前必须通过多租户归属与工作区校验，阻断跨租户会话劫持。
      if (
        existingStored !== undefined
        || memSession !== undefined
        || existingAsync !== undefined
        || channelHelpers.isPeerSessionId(targetSessionId)
      ) {
        this.assertTenantSessionAccess({
          auth: requestAuth,
          sessionId: targetSessionId,
          storedSession: existingStored,
          memSession,
          asyncRun: existingAsync,
        });
      }
      if (payload.kind !== undefined && existingKind !== undefined && payload.kind !== existingKind) {
        await reply.code(400).send({
          ok: false,
          error: `会话 ${targetSessionId} 类型为 ${existingKind}，不可切换为 ${payload.kind}`,
        });
        return;
      }

      let botLookupKey = payload.bot;
      if (botLookupKey === undefined && existingStored !== undefined) {
        botLookupKey = existingStored.botId;
      }
      if (botLookupKey === undefined && existingAsync !== undefined) {
        botLookupKey = existingAsync.botId;
      }

      //M Spoke 远程机器人主框异步直发路径（Mode A 非流式：落本地会话 + 发 chat_send，立即秒回 202 Accepted）。
      const peerNodeForAsync = this.ctx.get('peerNode');
      const remoteBotForAsync = peerNodeForAsync?.getRemoteBotProfile();
      if (
        peerNodeForAsync !== undefined
        && remoteBotForAsync !== undefined
        && botLookupKey === remoteBotForAsync.id
      ) {
        try {
          let explicitSid: string | undefined;
          if (payload.sessionId !== undefined && payload.sessionId.trim().length > 0) {
            explicitSid = payload.sessionId.trim();
          }
          const dispatched = await peerNodeForAsync.dispatchRemoteBotChat({
            sessionId: explicitSid,
            text: payload.text,
            from: payload.from,
            clientMsgId: payload.clientMsgId,
            owner: serverOwner,
          });
          await reply.code(202).send({
            ok: true,
            accepted: true,
            sessionId: dispatched.sessionId,
            botId: dispatched.botId,
            botName: dispatched.botName,
            status: 'running',
            messageId: dispatched.messageId,
          });
          return;
        } catch (error: unknown) {
          if (error instanceof security.SecurityError) {
            throw error;
          }
          await reply.code(400).send({ ok: false, error: getErrorMessage(error) });
          return;
        }
      }

      const resolvedBot = this.ctx.bots.getBot(botLookupKey);
      if (resolvedBot === undefined) {
        await reply.code(400).send({ ok: false, error: `未找到指定机器人：${String(botLookupKey)}` });
        return;
      }

      let defaultWs = resolvedBot.workspace;
      if (existingStored !== undefined && existingStored.workspace.trim().length > 0) {
        defaultWs = existingStored.workspace;
      }
      if (typeof existingStored?.meta?.workspace === 'string' && existingStored.meta.workspace.trim().length > 0) {
        defaultWs = existingStored.meta.workspace.trim();
      }
      const memWsRaw = this.ctx.sessions.get(targetSessionId)?.getMeta('workspace');
      if (typeof memWsRaw === 'string' && memWsRaw.trim().length > 0) {
        defaultWs = memWsRaw.trim();
      }
      if (existingStored === undefined && existingAsync !== undefined) {
        defaultWs = existingAsync.workspace;
      }

      const wsName = (payload.workspace ?? defaultWs).trim();
      //G P0-1：先校验目标工作区是否在调用者 allowedWorkspaces 白名单内（403），再校验工作区登记存在性。
      sessionExportMod.assertWorkspaceAllowedForAuth({
        auth: requestAuth,
        workspace: wsName,
      });
      const wsInfo = this.ctx.workspaces.getWorkspace(wsName);
      if (wsInfo === undefined) {
        throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${wsName}`);
      }

      const effectiveKind: BotSessionKind = payload.kind ?? existingKind ?? 'front';
      let effectiveChannel: MessageChannel = 'http';
      if (channelHelpers.isFeishuSessionId(targetSessionId)) {
        effectiveChannel = 'feishu';
      }

      const isAdminDebugAllowed = requestAuth.verified && requestAuth.role === 'boss_admin';
      const effectiveDebugFlag = isAdminDebugAllowed && payload.debug === true;
      const asyncInput: ReceiveMessageInput & { readonly actor?: security.AuthContext } = {
        text: payload.text,
        bot: resolvedBot.id,
        from: payload.from,
        channel: 'http',
        workspace: wsInfo.name,
        sessionId: targetSessionId,
        kind: payload.kind,
        taskId: payload.taskId,
        thinkingEffort: payload.thinkingEffort,
        model: payload.model,
        attachments: payload.attachments,
        debug: effectiveDebugFlag,
        traceEnabled: payload.traceEnabled,
        owner: serverOwner,
        actor: requestAuth,
        clientMsgId: payload.clientMsgId,
      };

      const sessionQueueSvc = this.ctx.get('sessionQueue');
      let queueHandle: EnqueueResult | undefined;
      if (sessionQueueSvc !== undefined) {
        let claimKey = `web:async:${crypto.randomBytes(8).toString('hex')}`;
        if (payload.clientMsgId !== undefined) {
          claimKey = `web:${requestAuth.userId ?? 'local'}:${payload.clientMsgId}`;
        }
        queueHandle = await sessionQueueSvc.enqueue({
          sessionId: targetSessionId,
          claimKey,
          kind: 'user',
          observedAt: requestArrivedAt,
          awaitResult: true,
          origin: {
            channel: 'http',
            ...(payload.clientMsgId !== undefined && { clientMsgId: payload.clientMsgId }),
          },
          input: {
            text: payload.text,
            bot: resolvedBot.id,
            from: payload.from,
            channel: 'http',
            workspace: wsInfo.name,
            kind: payload.kind,
            taskId: payload.taskId,
            thinkingEffort: payload.thinkingEffort,
            model: payload.model,
            attachments: payload.attachments,
            debug: effectiveDebugFlag,
            traceEnabled: payload.traceEnabled,
            owner: serverOwner,
            actor: buildPersistedQueueActor(requestAuth),
          },
        });
        if (queueHandle.duplicate) {
          let dupStatus = queueHandle.item.status;
          if (dupStatus === 'pending' || dupStatus === 'processing') {
            dupStatus = 'running' as typeof dupStatus;
          }
          await reply.code(200).send({
            ok: true,
            duplicate: true,
            accepted: true,
            sessionId: queueHandle.item.sessionId,
            botId: resolvedBot.id,
            botName: resolvedBot.name,
            status: dupStatus,
            messageId: queueHandle.item.messageId,
            queueItemId: queueHandle.item.id,
            queueStatus: queueHandle.item.status,
            position: queueHandle.position,
          });
          return;
        }
      }

      const runState = this.markAsyncRunStarted({
        sessionId: targetSessionId,    /** 新建或续接的会话唯一 ID */
        botId: resolvedBot.id,         /** 受理机器人 ID */
        botName: resolvedBot.name,     /** 受理机器人显示名 */
        workspace: wsInfo.name,        /** 已核验工作区名 */
        kind: effectiveKind,           /** 会话类型 */
        channel: effectiveChannel,     /** 来源渠道标识 */
        ...(existingStored === undefined && memSession === undefined && { owner: serverOwner }),
      });

      if (existingStored === undefined && memSession === undefined && payload.traceEnabled === true) {
        this.ctx.bots.setPendingTraceEnabled({ sessionId: targetSessionId, enabled: true });
        this.getTraceService()?.setSessionTraceEnabled({ sessionId: targetSessionId, enabled: true });
      }

      //M 后台异步启动执行循环，严禁 await 阻塞当前 HTTP 请求响应（彻底消除 60s 网关超时）。
      void this.executeAsyncMessage(runState, asyncInput, queueHandle);

      await reply.code(202).send({
        ok: true,                                                          /** 异步受理成功标志 */
        accepted: true,                                                    /** 请求已进入后台异步执行标志 */
        sessionId: targetSessionId,                                        /** 所属会话 ID */
        botId: resolvedBot.id,                                             /** 实际受理机器人 ID */
        botName: resolvedBot.name,                                         /** 实际受理机器人显示名 */
        status: 'running',                                                 /** 初始执行状态 */
        ...(queueHandle !== undefined && {
          messageId: queueHandle.item.messageId,                           /** 预分配服务端消息 ID */
          queueItemId: queueHandle.item.id,                                /** 持久化队列项主键 ID */
          queueStatus: queueHandle.item.status,                            /** 队列当前状态 */
          position: queueHandle.position,                                  /** 同会话 pending 排位 */
        }),
      });
    });

    //M 3. GET /api/messages/:id：按 ID 异步查询持久化消息、回复与工具执行记录（受 SEC-01 P0-1 租户隔离保护）。
    app.get<{ Params: { id: string } }>('/api/messages/:id', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      const record = await this.ctx.bots.getMessage(req.params.id);
      if (record === undefined) {
        await reply.code(404).send({ ok: false, error: 'message_not_found' });
        return;
      }
      const parentSession = await this.ctx.bots.getSession(record.sessionId);
      const memSession = this.ctx.sessions.get(record.sessionId);
      const asyncRun = this.asyncRuns.get(record.sessionId);
      this.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId: record.sessionId,
        storedSession: parentSession,
        memSession,
        asyncRun,
        fallbackWorkspace: record.workspace,
      });
      await reply.code(200).send({
        ok: true,           /** 查询成功标志 */
        message: record,    /** 消息及关联工具执行记录 */
      });
    });

    //M 3b. GET /api/sessions：跨端查询持久化与运行中会话列表（P0-1：按鉴权身份严格过滤可见会话）。
    app.get('/api/sessions', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权查询会话列表');
      }
      const parsedQuery = parseSessionsListQuery(req.query);
      if (!parsedQuery.ok) {
        await reply.code(400).send({ ok: false, error: parsedQuery.error });
        return;
      }

      const filter = parsedQuery.value;
      if (filter.kind === 'guest') {
        security.requireBossAdmin(requestAuth);
      }

      let dbQueryLimit = filter.limit;
      if (requestAuth.role !== 'boss_admin') {
        dbQueryLimit = MAX_SESSIONS_LIST_LIMIT;
      }

      const storedSessions = await this.ctx.bots.listSessions({
        botId: filter.botId,
        workspace: filter.workspace,
        kind: filter.kind,
        excludeGuest: filter.kind !== 'guest',
        limit: dbQueryLimit,
      });

      const summaryMap = new Map<string, SessionListSummaryItem>();
      for (const stored of storedSessions) {
        if (filter.kind !== 'guest' && stored.kind === 'guest') {
          continue;
        }
        const memSession = this.ctx.sessions.get(stored.id);
        const asyncRun = this.asyncRuns.get(stored.id);
        if (
          !this.isTenantSessionVisible({
            auth: requestAuth,
            sessionId: stored.id,
            storedSession: stored,
            memSession,
            asyncRun,
          })
        ) {
          continue;
        }
        let liveState = stored.state;
        if (memSession?.row.state === 'running' || (asyncRun !== undefined && asyncRun.activeCount > 0)) {
          liveState = 'running';
        }
        const relayPending = readRelayPendingFromSessions(memSession, stored);
        summaryMap.set(stored.id, {
          id: stored.id,                                   /** 会话主键 ID */
          botId: stored.botId,                             /** 机器人配置 ID */
          botName: stored.botName,                         /** 机器人显示名 */
          workspace: stored.workspace,                     /** 绑定工作区名 */
          model: stored.model,                             /** 当前模型标识 */
          kind: stored.kind,                               /** 会话类型 */
          channel: stored.channel,                         /** 会话来源渠道标识 */
          state: liveState,                                /** 综合运行状态 */
          steps: memSession?.row.steps ?? stored.steps,    /** 累计推理步数 */
          reply: stored.reply,                             /** 最近一轮回复摘要 */
          taskId: stored.taskId,                           /** 关联任务 ID */
          originSessionId: stored.originSessionId,         /** 最初源会话 ID */
          forkFromNodeId: stored.forkFromNodeId,           /** 分叉锚点节点 ID */
          maxThinkingEffort: stored.maxThinkingEffort,     /** 思考强度上限 */
          relayPending,                                    /** 可选外部 Relay AI 挂起态 */
          createdAt: stored.createdAt,                     /** 创建毫秒时间戳 */
          updatedAt: stored.updatedAt,                     /** 更新毫秒时间戳 */
        });
      }

      //M 补齐刚通过 /api/message/async 受理但尚未完成首次落库的活跃会话，确保跨端立刻可见（同样受 P0-1 过滤）。
      for (const asyncRun of this.asyncRuns.values()) {
        if (summaryMap.has(asyncRun.sessionId)) {
          continue;
        }
        if (filter.kind !== 'guest' && asyncRun.kind === 'guest') {
          continue;
        }
        if (filter.botId !== undefined && asyncRun.botId !== filter.botId) {
          continue;
        }
        if (filter.workspace !== undefined && asyncRun.workspace !== filter.workspace) {
          continue;
        }
        if (filter.kind !== undefined && asyncRun.kind !== filter.kind) {
          continue;
        }
        const memSession = this.ctx.sessions.get(asyncRun.sessionId);
        if (
          !this.isTenantSessionVisible({
            auth: requestAuth,
            sessionId: asyncRun.sessionId,
            memSession,
            asyncRun,
          })
        ) {
          continue;
        }
        const relayPending = readRelayPendingFromSessions(memSession, undefined);
        let asyncLiveState: SessionState = memSession?.row.state ?? asyncRun.status;
        if (asyncRun.activeCount > 0) {
          asyncLiveState = 'running';
        }
        summaryMap.set(asyncRun.sessionId, {
          id: asyncRun.sessionId,
          botId: asyncRun.botId,
          botName: asyncRun.botName,
          workspace: asyncRun.workspace,
          model: memSession?.row.model ?? '',
          kind: asyncRun.kind,
          channel: asyncRun.channel,
          state: asyncLiveState,
          steps: memSession?.row.steps ?? asyncRun.lastResult?.steps ?? 0,
          reply: memSession?.row.reply ?? asyncRun.lastResult?.reply ?? asyncRun.lastError ?? '',
          taskId: '',
          originSessionId: '',
          forkFromNodeId: '',
          maxThinkingEffort: 'medium',
          relayPending,
          createdAt: asyncRun.createdAt,
          updatedAt: asyncRun.updatedAt,
        });
      }

      const sessions = [...summaryMap.values()]
        .sort((itemA, itemB) => itemB.updatedAt - itemA.updatedAt)
        .slice(0, filter.limit);
      await reply.code(200).send({
        ok: true,                    /** 查询成功标志 */
        count: sessions.length,      /** 返回会话条数 */
        sessions,                    /** 会话摘要列表 */
      });
    });

    //M 4. GET /api/sessions/:id：按 ID 异步查询持久化会话轨迹与状态（P0-1 Fail-Closed 多租户校验）。
    app.get<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      const sessionId = req.params.id;
      const record = await this.ctx.bots.getSession(sessionId);
      const memSession = this.ctx.sessions.get(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);
      if (record === undefined && memSession === undefined && asyncRun === undefined) {
        if (
          (sessionId.trim().startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId.trim()))
          && requestAuth.role !== 'boss_admin'
        ) {
          security.requireBossAdmin(requestAuth);
        }
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }
      this.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId,
        storedSession: record,
        memSession,
        asyncRun,
      });

      if (record !== undefined) {
        const memRelayPending = readRelayPendingFromSessions(memSession, undefined);
        let mergedMeta = record.meta;
        if (memRelayPending !== undefined && record.meta.relayPending === undefined) {
          mergedMeta = { ...record.meta, relayPending: memRelayPending };
        }
        let nextState = record.state;
        if (memSession?.row.state === 'running' || (asyncRun !== undefined && asyncRun.activeCount > 0)) {
          nextState = 'running';
        }
        let sessionSnapshot = record;
        if (nextState !== record.state || mergedMeta !== record.meta) {
          sessionSnapshot = { ...record, state: nextState, meta: mergedMeta };
        }
        await reply.code(200).send({
          ok: true,                      /** 查询成功标志 */
          session: sessionSnapshot,      /** 会话轨迹与状态快照 */
        });
        return;
      }

      if (asyncRun !== undefined) {
        const memMeta: Record<string, unknown> = { ...(memSession?.row.meta ?? {}) };
    const asyncOwner = asyncRun?.owner;
    if (asyncOwner !== undefined) {
      const hasOwnerInMem =
        Object.hasOwn(memMeta, 'ownerUserId')
        || Object.hasOwn(memMeta, 'ownerUsername')
        || Object.hasOwn(memMeta, 'ownerRole');
      if (!hasOwnerInMem) {
        if (asyncOwner.ownerUserId !== undefined) {
          memMeta.ownerUserId = asyncOwner.ownerUserId;
        }
        if (asyncOwner.ownerUsername !== undefined) {
          memMeta.ownerUsername = asyncOwner.ownerUsername;
        }
        if (asyncOwner.ownerRole !== undefined) {
          memMeta.ownerRole = asyncOwner.ownerRole;
        }
      }
    }
        let asyncDetailState: SessionState = memSession?.row.state ?? asyncRun.status;
        if (asyncRun.activeCount > 0) {
          asyncDetailState = 'running';
        }
        await reply.code(200).send({
          ok: true,
          session: {
            id: asyncRun.sessionId,
            botId: asyncRun.botId,
            botName: asyncRun.botName,
            workspace: asyncRun.workspace,
            model: memSession?.row.model ?? '',
            state: asyncDetailState,
            steps: memSession?.row.steps ?? asyncRun.lastResult?.steps ?? 0,
            reply: memSession?.row.reply ?? asyncRun.lastResult?.reply ?? asyncRun.lastError ?? '',
            transcript: memSession?.messages ?? [],
            meta: memMeta,
            kind: asyncRun.kind,
            channel: asyncRun.channel,
            originSessionId: '',
            forkFromNodeId: '',
            taskId: '',
            maxThinkingEffort: 'medium',
            createdAt: asyncRun.createdAt,
            updatedAt: asyncRun.updatedAt,
          },
        });
        return;
      }

      await reply.code(404).send({ ok: false, error: 'session_not_found' });
    });

    //M 4.1. GET /api/sessions/:id/export：一键导出会话为 Obsidian Markdown 或脱敏 JSON（严守 SEC-01 角色与会话归属边界）。
    app.get<{ Params: { id: string } }>('/api/sessions/:id/export', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      const sessionId = req.params.id.trim();

      //G 先行执行匿名/角色预检：匿名返回 401，guest / worker_relay 先验返回 403，绝不触发后续会话探测。
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'guest' || requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, '当前角色无权导出会话记录');
      }

      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      const parsedFormat = sessionExportMod.parseSessionExportFormat(req.query);
      if (!parsedFormat.ok) {
        await reply.code(400).send({ ok: false, error: parsedFormat.error });
        return;
      }

      //G 对 member 访问 peer_* / ses_peer_* 统一返回 404，与无权/不存在会话保持完全一致的状态码与错误体，消除存在性 Oracle。
      if (
        requestAuth.role === 'member'
        && (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
      ) {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }

      const storedSession = await this.ctx.bots.getSession(sessionId);
      const memSession = this.ctx.sessions.get(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);

      if (storedSession === undefined && memSession === undefined && asyncRun === undefined) {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }

      const snapshot = this.buildExportableSessionSnapshot({
        sessionId,
        storedSession,
        memSession,
        asyncRun,
      });

      //G 对 member 执行严格 Fail-Closed 归属与工作区校验；无权时统一收敛为 404 消除 403/404 存在性 Oracle。
      try {
        sessionExportMod.assertSessionExportAllowed({
          auth: requestAuth,
          sessionId,
          storedKind: storedSession?.kind,
          memKind: memSession?.row.kind,
          asyncKind: asyncRun?.kind,
          workspace: snapshot.workspace,
          sessionMeta: snapshot.meta,
        });
      } catch (err: unknown) {
        if (err instanceof security.SecurityError && requestAuth.role === 'member') {
          await reply.code(404).send({ ok: false, error: 'session_not_found' });
          return;
        }
        throw err;
      }

      const exportHeaders = sessionExportMod.buildSessionExportHeaders({
        sessionId,
        format: parsedFormat.format,
      });

      if (parsedFormat.format === 'json') {
        const jsonPayload = sessionExportMod.formatSessionAsJson({ session: snapshot });
        await reply.code(200).headers(exportHeaders).send(JSON.stringify(jsonPayload, null, 2));
        return;
      }

      const markdownDoc = sessionExportMod.formatSessionAsMarkdown({ session: snapshot });
      await reply.code(200).headers(exportHeaders).send(markdownDoc);
    });

    //M 4a. GET /api/sessions/:id/messages：按会话 ID 查询持久化消息明细列表（guest 会话强制 boss_admin）。
    app.get<{ Params: { id: string } }>('/api/sessions/:id/messages', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      const storedSession = await this.ctx.bots.getSession(sessionId);
      const memSession = this.ctx.sessions.get(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);
      if (storedSession === undefined && memSession === undefined && asyncRun === undefined) {
        if (
          (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
          && requestAuth.role !== 'boss_admin'
        ) {
          security.requireBossAdmin(requestAuth);
        }
        if (requestAuth.role !== 'boss_admin') {
          await reply.code(404).send({ ok: false, error: 'session_not_found' });
          return;
        }
      }
      if (storedSession !== undefined || memSession !== undefined || asyncRun !== undefined) {
        this.assertTenantSessionAccess({
          auth: requestAuth,
          sessionId,
          storedSession,
          memSession,
          asyncRun,
        });
      }
      const messages = await this.ctx.bots.listSessionMessages(sessionId);
      if (
        storedSession === undefined
        && memSession === undefined
        && asyncRun === undefined
        && messages.length === 0
      ) {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }

      let sessionChannel: MessageChannel = 'http';
      if (channelHelpers.isFeishuSessionId(sessionId)) {
        sessionChannel = 'feishu';
      }
      if (storedSession !== undefined) {
        sessionChannel = storedSession.channel;
      }
      if (storedSession === undefined && asyncRun !== undefined) {
        sessionChannel = asyncRun.channel;
      }

      await reply.code(200).send({
        ok: true,                   /** 查询成功标志 */
        sessionId,                  /** 目标会话 ID */
        channel: sessionChannel,    /** 会话来源渠道标识 */
        count: messages.length,     /** 消息记录条数 */
        messages,                   /** 按时间升序排列的持久化消息列表 */
      });
    });

    //M 4b. GET /api/sessions/:id/events：实时 SSE 事件流（受 SEC-01 P0-1 归属隔离与 T0 guest 禁推 trace 保护）。
    app.get<{ Params: { id: string } }>('/api/sessions/:id/events', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权订阅会话 SSE 流');
      }
      if (this.disposed) {
        await reply.code(503).send({ ok: false, error: 'service_disposed' });
        return;
      }

      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      const parsedCursor = parseSseAfterSeq(req);
      if (!parsedCursor.ok) {
        await reply.code(400).send({ ok: false, error: parsedCursor.error });
        return;
      }

      const storedSession = await this.ctx.bots.getSession(sessionId);
      const memSession = this.ctx.sessions.get(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);
      if (storedSession === undefined && memSession === undefined && asyncRun === undefined) {
        if (
          (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
          && requestAuth.role !== 'boss_admin'
        ) {
          security.requireBossAdmin(requestAuth);
        }
      }
      if (storedSession !== undefined || memSession !== undefined || asyncRun !== undefined) {
        this.assertTenantSessionAccess({
          auth: requestAuth,
          sessionId,
          storedSession,
          memSession,
          asyncRun,
        });
      }
      const traceService = this.getTraceService();
      let hasTraceHistory = false;
      if (
        requestAuth.role === 'boss_admin'
        && storedSession === undefined
        && memSession === undefined
        && asyncRun === undefined
        && traceService !== undefined
      ) {
        const probeEvents = await traceService.querySessionTrace({ sessionId, limit: 1 });
        hasTraceHistory = probeEvents.length > 0;
      }

      if (storedSession === undefined && memSession === undefined && asyncRun === undefined && !hasTraceHistory) {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }

      //G T0 核心修复：严禁向 guest 角色推送 event: trace（含 blobHash 与内部执行轨迹）。
      const allowTraceFrames = requestAuth.role !== 'guest';

      //M 建立并接管 SSE 长连接流：先排空历史增量 seq，再按实时状态推进或直接终结。
      const stream = new SseSessionStream({
        sessionId,
        req,
        reply,
        afterSeq: parsedCursor.afterSeq,
        getTraceService: () => this.getTraceService(),
        allowTrace: allowTraceFrames,
        onClosed: (closedStream) => {
          this.unregisterStream(closedStream);
        },
        onFrameSent: () => {
          this.totalSseFramesSent += 1;
        },
      });
      this.registerStream(stream);
      stream.start(this.sseHeartbeatMs);

      const snapshot = this.buildSessionSnapshot(sessionId, memSession, storedSession);
      const isRunningAsync = asyncRun !== undefined && asyncRun.activeCount > 0;
      if (!isRunningAsync && TERMINAL_SESSION_STATES.has(snapshot.state)) {
        await stream.flushAndFinalize(snapshot.sessionPayload, snapshot.donePayload);
        return;
      }

      stream.sendSessionEvent(snapshot.sessionPayload, false);
      if (allowTraceFrames) {
        stream.schedulePump();
      }
    });

    //M 4c. POST /api/sessions/:id/stop：停止运行中会话、级联中止活跃蜂群并清理卡死 Relay 挂单（P0-1 + C6）。
    app.post<{ Params: { id: string } }>('/api/sessions/:id/stop', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权中止会话');
      }
      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      let stopReason = 'user_cancelled';
      if (checks.isRecord(req.body) && typeof req.body.reason === 'string' && req.body.reason.trim().length > 0) {
        stopReason = req.body.reason.trim();
      }

      const memSession = this.ctx.sessions.get(sessionId);
      const storedSession = await this.ctx.bots.getSession(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);
      if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
        if (
          (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
          && requestAuth.role !== 'boss_admin'
        ) {
          security.requireBossAdmin(requestAuth);
        }
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }
      this.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId,
        storedSession,
        memSession,
        asyncRun,
      });

      let stopped = false;
      const isMemRunningBefore = memSession !== undefined && memSession.row.state === 'running';
      const isAsyncRunningBefore = asyncRun !== undefined && asyncRun.activeCount > 0;

      //G 0. 先于 Relay 关单与 Session.stop 持久化作废全部 pending 队列项并写 stop 标记，阻断后续排队轮次与迟到子会话结果。
      const sessionQueueSvc = this.ctx.get('sessionQueue');
      if (sessionQueueSvc !== undefined) {
        try {
          const cancelRes = await sessionQueueSvc.cancelPending({
            sessionId,
            reason: stopReason,
          });
          if (cancelRes.cancelledIds.length > 0 || cancelRes.abortedInFlight === true) {
            stopped = true;
          }
        } catch {
          //G 队列作废异常绝不阻碍主停止流程继续执行。
        }
      }

      //G C6 修复：清理该会话名下全部挂起的 pendingRelayRuns 与数据库 pending 协同消息，避免会话永久卡死在 running。
      const clearedPendingRelayIds: number[] = [];
      for (const [relayMsgId, linkedRun] of [...this.pendingRelayRuns.entries()]) {
        if (linkedRun.sessionId === sessionId) {
          if (this.trySettlePendingRelayRun(relayMsgId) !== undefined) {
            clearedPendingRelayIds.push(relayMsgId);
          }
        }
      }
      const relaySvc = this.ctx.get('relay');
      let dbClosedRelayCount = 0;
      if (relaySvc !== undefined) {
        try {
          const dbClosedIds = await relaySvc.closePendingMessagesForSession({
            sessionId,
            closeNote: stopReason,
          });
          dbClosedRelayCount = dbClosedIds.length;
          for (const closedId of dbClosedIds) {
            this.markRelayRunSettled(closedId);
          }
          if (dbClosedIds.length > 0) {
            stopped = true;
          }
        } catch {
          //G 忽略单个 relay 关单异常，继续完成本地会话停止与计数回收。
        }
      }
      const hadRelayPending =
        clearedPendingRelayIds.length > 0
        || dbClosedRelayCount > 0
        || memSession?.getMeta<unknown>('relayPending') !== undefined
        || storedSession?.meta?.relayPending !== undefined;
      if (memSession !== undefined && Object.hasOwn(memSession.row.meta, 'relayPending')) {
        delete memSession.row.meta.relayPending;
      }
      if (hadRelayPending) {
        try {
          await this.ctx.bots.clearSessionRelayPending({
            sessionId,
            nextState: 'stopped',
          });
        } catch {
          //G 忽略清理异常，继续完成停止响应。
        }
      }

      if (asyncRun !== undefined && clearedPendingRelayIds.length > 0) {
        asyncRun.activeCount = Math.max(0, asyncRun.activeCount - clearedPendingRelayIds.length);
        asyncRun.updatedAt = Date.now();
      }

      const isMemStillRunning = memSession !== undefined && memSession.row.state === 'running';
      if (isMemStillRunning) {
        memSession.stop(stopReason);
        if (asyncRun !== undefined) {
          //G C3 修复：递增 stopEpoch 并清零本代次计数，使正在退出的旧轮次 T1 绝不会误扣减后续新轮次 T2 的 activeCount。
          asyncRun.stopEpoch += 1;
          asyncRun.activeCount = 0;
          asyncRun.status = 'stopped';
          asyncRun.updatedAt = Date.now();
        }
        stopped = true;
      }
      if (!isMemStillRunning && (isMemRunningBefore || isAsyncRunningBefore || hadRelayPending)) {
        if (memSession !== undefined && memSession.row.state !== 'stopped') {
          memSession.stop(stopReason);
        }
        if (asyncRun !== undefined) {
          asyncRun.stopEpoch += 1;
          asyncRun.activeCount = 0;
          asyncRun.status = 'stopped';
          asyncRun.updatedAt = Date.now();
        }
        stopped = true;
        if (!this.disposed) {
          await this.finalizeStreamsForSession(sessionId);
        }
      }

      //M 若已挂载 swarm 插件且该会话名下存在运行中蜂群批次，安全触发级联中止并释放工作区锁。
      let abortedBatches = 0;
      const swarmService = this.getSwarmService();
      if (swarmService !== undefined) {
        const runningBatches = await swarmService.listBatches({
          parentSessionId: sessionId,
          status: 'running',
        });
        for (const batchItem of runningBatches) {
          await swarmService.abortBatch({
            batchId: batchItem.id,
            reason: stopReason,
          });
          abortedBatches += 1;
        }
        if (abortedBatches > 0) {
          stopped = true;
        }
      }

      let finalState = storedSession?.state ?? 'idle';
      if (asyncRun !== undefined) {
        finalState = asyncRun.status;
      }
      if (memSession !== undefined) {
        finalState = memSession.row.state;
      }

      await reply.code(200).send({
        ok: true,                  /** 停止请求处理成功标志 */
        sessionId,                 /** 目标会话 ID */
        stopped,                   /** 是否真实触发了停止（已终结会话为 false） */
        state: finalState,         /** 会话当前状态 */
        abortedBatches,            /** 同步级联中止的活跃蜂群批次数 */
      });
    });

    //M 4c2. GET /api/sessions/:id/queue：查询指定会话的持久化队列项状态（供刷新页面后与乐观气泡对账）。
    app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
      '/api/sessions/:id/queue',
      async (req, reply) => {
        const requestAuth = server.getRequestAuth(req);
        security.requireVerified(requestAuth);
        if (requestAuth.role === 'worker_relay') {
          throw new security.SecurityError('SEC-01', 403, 'worker_relay 令牌无权查询会话队列');
        }
        const sessionId = req.params.id.trim();
        if (sessionId.length === 0) {
          await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
          return;
        }
        const memSession = this.ctx.sessions.get(sessionId);
        const storedSession = await this.ctx.bots.getSession(sessionId);
        const asyncRun = this.asyncRuns.get(sessionId);
        if (memSession !== undefined || storedSession !== undefined || asyncRun !== undefined) {
          this.assertTenantSessionAccess({
            auth: requestAuth,
            sessionId,
            storedSession,
            memSession,
            asyncRun,
          });
        }
        if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
          if (requestAuth.role !== 'boss_admin') {
            throw new security.SecurityError('SEC-01', 403, '会话不存在或无权访问');
          }
        }
        let limit = 50;
        const rawLimit = req.query?.limit;
        if (typeof rawLimit === 'string' && rawLimit.trim().length > 0) {
          const parsedLimit = Number(rawLimit);
          if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
            limit = Math.min(parsedLimit, 200);
          }
        }
        const sessionQueueSvc = this.ctx.get('sessionQueue');
        let queueItems: Array<{
          readonly id: number;              /** 队列项主键 ID */
          readonly kind: string;            /** 队列项类型 */
          readonly status: string;          /** 当前状态 */
          readonly attempts: number;        /** 认领次数 */
          readonly messageId: string;       /** 预分配消息 ID */
          readonly clientMsgId?: string;    /** 客户端幂等 ID */
          readonly returnTo: string;        /** 回传父会话 ID */
          readonly outcome?: unknown;       /** 终态结果摘要 */
          readonly createdAt: number;       /** 入队时间戳 */
        }> = [];
        if (sessionQueueSvc !== undefined) {
          const rows = await sessionQueueSvc.listForSession({ sessionId, limit });
          queueItems = rows.map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            status: entry.status,
            attempts: entry.attempts,
            messageId: entry.messageId,
            ...(entry.origin.clientMsgId !== undefined && { clientMsgId: entry.origin.clientMsgId }),
            returnTo: entry.returnTo,
            ...(entry.outcome !== undefined && { outcome: entry.outcome }),
            createdAt: entry.createdAt,
          }));
        }
        await reply.code(200).send({
          ok: true,
          sessionId,
          items: queueItems,
        });
      },
    );

    //M 4d. GET /api/sessions/:id/trace-mode：查询单会话按需调试录制状态（受 SEC-01 保护，拒 guest/worker_relay）。
    app.get<{ Params: { id: string } }>('/api/sessions/:id/trace-mode', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      this.assertTraceControlAllowed(requestAuth);

      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      const memSession = this.ctx.sessions.get(sessionId);
      const storedSession = await this.ctx.bots.getSession(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);
      if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
        if (
          (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
          && requestAuth.role !== 'boss_admin'
        ) {
          security.requireBossAdmin(requestAuth);
        }
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }
      this.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId,
        storedSession,
        memSession,
        asyncRun,
      });

      const traceService = this.getTraceService();
      let enabled = false;
      if (memSession !== undefined) {
        enabled = memSession.getMeta<unknown>('traceEnabled') === true;
      }
      if (memSession === undefined && storedSession !== undefined) {
        enabled = storedSession.meta.traceEnabled === true;
      }
      if (memSession === undefined && storedSession === undefined && traceService !== undefined) {
        enabled = traceService.getSessionTraceEnabledCached({ sessionId }) === true;
      }

      await reply.code(200).send({
        ok: true,                                                    /** 查询成功标志 */
        sessionId,                                                   /** 目标会话 ID */
        enabled,                                                     /** 该会话是否持久开启事件轨迹录制 */
        recordMode: traceService?.getRecordMode() ?? 'on_demand',    /** 服务端全局 trace 录制模式 */
      });
    });

    //M 4e. POST /api/sessions/:id/trace-mode：持久化切换单会话按需调试录制开关（受 SEC-01 保护，即时生效）。
    app.post<{ Params: { id: string } }>('/api/sessions/:id/trace-mode', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      this.assertTraceControlAllowed(requestAuth);

      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }
      if (!checks.isRecord(req.body) || typeof req.body.enabled !== 'boolean') {
        await reply.code(400).send({ ok: false, error: '参数 enabled 必须为布尔值' });
        return;
      }

      const memSession = this.ctx.sessions.get(sessionId);
      const storedSession = await this.ctx.bots.getSession(sessionId);
      const asyncRun = this.asyncRuns.get(sessionId);
      if (memSession === undefined && storedSession === undefined && asyncRun === undefined) {
        if (
          (sessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(sessionId))
          && requestAuth.role !== 'boss_admin'
        ) {
          security.requireBossAdmin(requestAuth);
        }
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }
      this.assertTenantSessionAccess({
        auth: requestAuth,
        sessionId,
        storedSession,
        memSession,
        asyncRun,
      });

      const enabled = req.body.enabled;
      const updateResult = await this.ctx.bots.setSessionTraceEnabled({ sessionId, enabled });
      const traceService = this.getTraceService();
      if (!updateResult.found && asyncRun !== undefined) {
        this.ctx.bots.setPendingTraceEnabled({ sessionId, enabled });
        traceService?.setSessionTraceEnabled({ sessionId, enabled });
      }

      await reply.code(200).send({
        ok: true,                                                    /** 更新成功标志 */
        sessionId,                                                   /** 目标会话 ID */
        enabled,                                                     /** 更新后的开关状态 */
        recordMode: traceService?.getRecordMode() ?? 'on_demand',    /** 服务端全局 trace 录制模式 */
      });
    });

    //M 5. GET /api/settings：返回经 SEC-02 严格脱敏后的配置快照（受 SEC-01 保护）。
    app.get('/api/settings', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      const masked = security.maskSecretKeys(this.ctx.resources.config.raw);
      const enriched = await replyAckMod.attachReplyAckToSettingsSnapshot({
        ctx: this.ctx,
        maskedSettings: masked,
      });
      return {
        ok: true,              /** 查询成功标志 */
        settings: enriched,    /** 经 SEC-02 脱敏后的配置快照 */
      };
    });

    //M 6. POST /api/settings/reload：全量预校验（YAML/Checks/工作区权限/SEC-02）全部通过后再原子写盘与刷新内存。
    app.post('/api/settings/reload', async (req, reply) => {
      //G SEC-02：配置写与重载必须先通过 boss_admin 身份核验（禁止 worker_relay 改配置）。
      const auth = server.getRequestAuth(req);
      security.assertConfigWriteAllowed(auth, 'settings');

      const body = req.body;
      let incomingYaml: string | undefined;
      if (checks.isRecord(body) && typeof body.yaml === 'string') {
        incomingYaml = body.yaml;
      }

      //M 分支 A：携带新 yaml 文本 -> 全部预校验通过 -> 回填 "***" 原子写盘 -> 刷新内存与广播重载。
      if (incomingYaml !== undefined) {
        let preview: checks.JimuConfig;
        try {
          preview = configIO.parseAndCheckConfigYaml(incomingYaml);
        } catch (error: unknown) {
          await reply.code(400).send({ ok: false, error: getErrorMessage(error) });
          return;
        }

        //G 在写盘之前预校验 server 改写权限、工作区路径及 SEC-02 供应商密钥。
        assertReloadAllowed(auth, this.ctx.resources.config, preview, true);

        const written = configIO.writeConfigAtomic(
          this.ctx.resources.configPath,
          incomingYaml,
          this.ctx.resources.config.providers,
          this.ctx.resources.config.raw,
        );
        this.ctx.resources.applyConfig(written);
        await reply.code(200).send({
          ok: true,                                            /** 重载成功标志 */
          reloaded: true,                                      /** 内存配置已刷新标志 */
          written: true,                                       /** 新配置已原子落盘标志 */
          settings: security.maskSecretKeys(written.raw),      /** 脱敏后的最新配置快照 */
        });
        return;
      }

      //M 分支 B：仅重读磁盘 config.yaml -> 预校验失败保留旧内存配置与令牌不变。
      try {
        const previewDisk = configIO.readConfigFromDisk(this.ctx.resources.configPath);
        assertReloadAllowed(auth, this.ctx.resources.config, previewDisk, false);
        const reloaded = this.ctx.resources.reloadConfig();
        await reply.code(200).send({
          ok: true,                                            /** 重载成功标志 */
          reloaded: true,                                      /** 内存配置已刷新标志 */
          written: false,                                      /** 未改写磁盘文件标志 */
          settings: security.maskSecretKeys(reloaded.raw),     /** 脱敏后的磁盘配置快照 */
        });
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        await reply.code(400).send({ ok: false, error: getErrorMessage(error) });
      }
    });

    //M 7. GET /api/media/inbox：受 SEC-01 + SEC-03 严格保护的只读本地媒体流接口（支持 Range 拖动，禁穿越与 svg/html）。
    app.get('/api/media/inbox', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      let rawQuery: Record<string, unknown> = {};
      if (checks.isRecord(req.query)) {
        rawQuery = req.query;
      }

      try {
        const resolved = resolveSafeInboxMediaFile({
          ctx: this.ctx,
          rawPath: rawQuery.path,
          rawWorkspace: rawQuery.workspace,
        });
        const fileStat = await fs.stat(resolved.realFilePath);
        if (!fileStat.isFile()) {
          await reply.code(404).send({ ok: false, error: 'media_not_found' });
          return;
        }
        if (fileStat.size > security.MAX_REMOTE_MEDIA_BYTES) {
          throw new security.SecurityError('SEC-05', 413, '媒体文件超出 32MB 安全传输上限');
        }

        const byteRange = parseByteRangeHeader(req.headers.range, fileStat.size);
        if (byteRange === 'invalid') {
          await reply
            .code(416)
            .header('content-range', `bytes */${String(fileStat.size)}`)
            .send({ ok: false, error: 'invalid_range' });
          return;
        }

        if (byteRange !== undefined && fileStat.size > 0) {
          const chunkLength = byteRange.end - byteRange.start + 1;
          return reply
            .code(206)
            .headers({
              'content-type': resolved.mimeType,
              'x-content-type-options': 'nosniff',
              'accept-ranges': 'bytes',
              'cache-control': 'private, max-age=300',
              'content-range': `bytes ${String(byteRange.start)}-${String(byteRange.end)}/${String(fileStat.size)}`,
              'content-length': String(chunkLength),
            })
            .send(fsSync.createReadStream(resolved.realFilePath, { start: byteRange.start, end: byteRange.end }));
        }

        return reply
          .code(200)
          .headers({
            'content-type': resolved.mimeType,
            'x-content-type-options': 'nosniff',
            'accept-ranges': 'bytes',
            'cache-control': 'private, max-age=300',
            'content-length': String(fileStat.size),
          })
          .send(fsSync.createReadStream(resolved.realFilePath));
      } catch (thrownErr: unknown) {
        if (thrownErr instanceof security.SecurityError) {
          throw thrownErr;
        }
        if (checks.isRecord(thrownErr) && thrownErr.code === 'ENOENT') {
          await reply.code(404).send({ ok: false, error: 'media_not_found' });
          return;
        }
        throw thrownErr;
      }
    });

    //M 8. POST /api/audio/transcribe：受 SEC-01 保护的语音转文字兜底接口（拒 guest/worker_relay，≤10 MiB）。
    app.post('/api/audio/transcribe', { bodyLimit: AUDIO_TRANSCRIBE_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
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
        providers: this.ctx.resources.config.providers,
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

  /**
   * 校验轨迹调试模式接口访问权限：要求已核验身份，且明确拦截 `guest` 与 `worker_relay`（403 SEC-01）。
   * @param auth 当前请求鉴权上下文。
   */
  private assertTraceControlAllowed(auth: security.AuthContext): void {
    security.requireVerified(auth);
    if (auth.role === 'guest' || auth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, '当前角色无权查看或修改事件轨迹录制设置');
    }
  }

  /**
   * 合并持久化记录、内存会话与异步受理记录中的元数据字典（供多租户归属与工作区校验使用）。
   * @param storedSession 可选数据库持久化会话记录。
   * @param memSession 可选内存会话实例。
   * @param asyncRun 可选异步受理记录。
   * @returns 合并后的只读会话元数据对象。
   */
  private mergeSessionMetaForAccess(
    storedSession?: StoredSessionRecord,
    memSession?: Session,
    asyncRun?: AsyncRunState,
  ): Record<string, unknown> {
    const merged: Record<string, unknown> = {
      ...(memSession?.row.meta ?? {}),
      ...(storedSession?.meta ?? {}),
    };
    const asyncOwner = asyncRun?.owner;
    if (asyncOwner !== undefined) {
      const hasOwner =
        Object.hasOwn(merged, 'ownerUserId')
        || Object.hasOwn(merged, 'ownerUsername')
        || Object.hasOwn(merged, 'ownerRole');
      if (!hasOwner) {
        if (asyncOwner.ownerUserId !== undefined) {
          merged.ownerUserId = asyncOwner.ownerUserId;
        }
        if (asyncOwner.ownerUsername !== undefined) {
          merged.ownerUsername = asyncOwner.ownerUsername;
        }
        if (asyncOwner.ownerRole !== undefined) {
          merged.ownerRole = asyncOwner.ownerRole;
        }
      }
    }
    return merged;
  }

  /**
   * 从持久化记录、内存会话与异步受理记录推导目标会话所属工作区名。
   * @param storedSession 可选数据库持久化会话记录。
   * @param memSession 可选内存会话实例。
   * @param asyncRun 可选异步受理记录。
   * @param fallbackWorkspace 可选兜底工作区名。
   * @returns 工作区名或空串。
   */
  private resolveSessionWorkspace(
    storedSession?: StoredSessionRecord,
    memSession?: Session,
    asyncRun?: AsyncRunState,
    fallbackWorkspace?: string,
  ): string {
    const memWs = memSession?.getMeta<unknown>('workspace');
    if (typeof memWs === 'string' && memWs.trim().length > 0) return memWs.trim();

    if (typeof storedSession?.meta?.workspace === 'string' && storedSession.meta.workspace.trim().length > 0) {
      return storedSession.meta.workspace.trim();
    }
    if (storedSession !== undefined && storedSession.workspace.trim().length > 0) {
      return storedSession.workspace.trim();
    }
    if (asyncRun !== undefined && asyncRun.workspace.trim().length > 0) {
      return asyncRun.workspace.trim();
    }
    return (fallbackWorkspace ?? '').trim();
  }

  /**
   * 执行统一 P0-1 Fail-Closed 多租户会话访问校验（复用 `SessionExport.assertSessionAccessAllowed`）。
   * @param input 鉴权上下文、会话 ID 与可选持久化/内存/异步记录（`#783` 单对象入参）。
   */
  private assertTenantSessionAccess(input: {
    readonly auth: security.AuthContext;             /** 当前请求的 SEC-01 鉴权上下文 */
    readonly sessionId: string;                      /** 目标会话主键 ID */
    readonly storedSession?: StoredSessionRecord;    /** 可选持久化会话记录 */
    readonly memSession?: Session;                   /** 可选内存会话实例 */
    readonly asyncRun?: AsyncRunState;               /** 可选异步受理追踪记录 */
    readonly fallbackWorkspace?: string;             /** 可选兜底工作区名称 */
  }): void {
    const mergedMeta = this.mergeSessionMetaForAccess(input.storedSession, input.memSession, input.asyncRun);
    const workspace = this.resolveSessionWorkspace(
      input.storedSession,
      input.memSession,
      input.asyncRun,
      input.fallbackWorkspace,
    );
    sessionExportMod.assertSessionAccessAllowed({
      auth: input.auth,
      sessionId: input.sessionId,
      storedKind: input.storedSession?.kind,
      memKind: input.memSession?.row.kind,
      asyncKind: input.asyncRun?.kind,
      workspace,
      sessionMeta: mergedMeta,
    });
  }

  /**
   * 以布尔方式判定目标会话对当前鉴权上下文是否可见（供 `GET /api/sessions` 列表过滤使用）。
   * @param input 鉴权上下文、会话 ID 与可选持久化/内存/异步记录。
   * @returns 可见返回 true。
   */
  private isTenantSessionVisible(input: {
    readonly auth: security.AuthContext;             /** 当前请求的 SEC-01 鉴权上下文 */
    readonly sessionId: string;                      /** 目标会话主键 ID */
    readonly storedSession?: StoredSessionRecord;    /** 可选持久化会话记录 */
    readonly memSession?: Session;                   /** 可选内存会话实例 */
    readonly asyncRun?: AsyncRunState;               /** 可选异步受理追踪记录 */
  }): boolean {
    try {
      this.assertTenantSessionAccess(input);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 将指定 Relay 消息 ID 记入有界已结清集合（C3/C4 去重守卫，最多保留 5000 条防内存增长）。
   * @param relayMessageId 协同消息整数 ID。
   */
  private markRelayRunSettled(relayMessageId: number): void {
    this.settledRelayRunIds.add(relayMessageId);
    if (this.settledRelayRunIds.size > 5000) {
      const oldest = this.settledRelayRunIds.values().next().value;
      if (oldest !== undefined) {
        this.settledRelayRunIds.delete(oldest);
      }
    }
  }

  /**
   * 原子认领并结清一条挂起中的 Relay 异步追踪（C3/C4 核心不变量：同一 relayMessageId 最多返回一次非空 runState）。
   * @param relayMessageId 协同消息整数 ID。
   * @returns 首次认领成功时返回对应的 AsyncRunState；已被其他路径结清或未登记返回 undefined。
   */
  private trySettlePendingRelayRun(relayMessageId: number): AsyncRunState | undefined {
    if (this.settledRelayRunIds.has(relayMessageId)) {
      this.pendingRelayRuns.delete(relayMessageId);
      return undefined;
    }
    const runState = this.pendingRelayRuns.get(relayMessageId);
    if (runState === undefined) return undefined;

    this.pendingRelayRuns.delete(relayMessageId);
    this.markRelayRunSettled(relayMessageId);
    return runState;
  }

  /**
   * 获取可选挂载的 trace 服务实例（未挂载时返回 undefined）。
   * @returns TraceService 实例或 undefined。
   */
  private getTraceService(): TraceService | undefined {
    return this.ctx.get('trace');
  }

  /**
   * 获取可选挂载的 swarm 服务实例（未挂载时返回 undefined）。
   * @returns SwarmService 实例或 undefined。
   */
  private getSwarmService(): SwarmService | undefined {
    return this.ctx.get('swarm');
  }

  /**
   * 登记并递增指定会话的后台异步受理状态（超出容量时仅淘汰已终结的旧记录）。
   * @param params 会话受理元信息。
   * @returns 更新后的 AsyncRunState 引用。
   */
  private markAsyncRunStarted(params: {
    readonly sessionId: string;           /** 会话 ID */
    readonly botId: string;               /** 受理机器人 ID */
    readonly botName: string;             /** 受理机器人名 */
    readonly workspace: string;           /** 工作区名 */
    readonly kind: BotSessionKind;        /** 会话类型 */
    readonly channel: MessageChannel;     /** 来源渠道标识 */
    readonly owner?: SessionOwnerMeta;    /** 首次新建会话时的服务端只读归属元信息 */
  }): AsyncRunState {
    const now = Date.now();
    const existing = this.asyncRuns.get(params.sessionId);
    if (existing !== undefined) {
      existing.botId = params.botId;
      existing.botName = params.botName;
      existing.workspace = params.workspace;
      existing.channel = params.channel;
      existing.activeCount += 1;
      existing.status = 'running';
      existing.lastResult = undefined;
      existing.lastError = undefined;
      existing.updatedAt = now;
      sessionHelpers.touchLruEntry(this.asyncRuns, params.sessionId, existing);
      return existing;
    }

    const created: AsyncRunState = {
      sessionId: params.sessionId,
      botId: params.botId,
      botName: params.botName,
      workspace: params.workspace,
      kind: params.kind,
      channel: params.channel,
      ...(params.owner !== undefined && { owner: params.owner }),
      activeCount: 1,
      stopEpoch: 0,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    };
    sessionHelpers.touchLruEntry(this.asyncRuns, params.sessionId, created);
    this.pruneFinishedAsyncRuns();
    return created;
  }

  /**
   * 在容量超出上限时淘汰最早的已终结异步受理缓存记录（永不淘汰 activeCount > 0 的运行中记录）。
   */
  private pruneFinishedAsyncRuns(): void {
    if (this.asyncRuns.size <= MAX_CACHED_ASYNC_RUNS) return;

    for (const [runSessionId, runEntry] of this.asyncRuns.entries()) {
      if (this.asyncRuns.size <= MAX_CACHED_ASYNC_RUNS) {
        break;
      }
      if (runEntry.activeCount > 0) {
        continue;
      }
      this.asyncRuns.delete(runSessionId);
    }
  }

  /**
   * 在后台异步执行单轮机器人对话，结束后更新运行状态并收尾该会话所有 SSE 流。
   * @param runState 异步受理状态引用。
   * @param input 传给 bots.receiveMessage 的单对象参数。
   */
  private async executeAsyncMessage(
    runState: AsyncRunState,
    input: ReceiveMessageInput & { readonly actor?: security.AuthContext },
    queueHandle?: EnqueueResult,
  ): Promise<void> {
    const turnEpoch = runState.stopEpoch;
    let handedOffToRelay = false;
    let turnTerminalState: SessionState = 'done';
    try {
      const isAdminDebugAllowed = input.actor?.verified === true && input.actor.role === 'boss_admin';
      const isDebug = isAdminDebugAllowed && (paramDiff.isStackDocDebugText(input.text) || input.debug === true);
      const asyncTraceParams: Record<string, unknown> = {
        channel: 'web',
        endpoint: '/api/message/async',
        botId: runState.botId,
        sessionId: runState.sessionId,
        workspace: runState.workspace,
        model: input.model ?? '',
        userText: paramDiff.redactParamString(input.text, 2000).text,
        userTextPreview: paramDiff.buildRedactedTextPreview(input.text, 120),
        isDebug,
        attachmentCount: input.attachments?.length ?? 0,
        textLength: input.text.length,
        status: 'running',
      };
      const result = await spanContext.traceFn({
        anchorKey: 'turn/src/plugins/web-api/index.ts#WebApiService',
        sessionId: runState.sessionId,
        params: asyncTraceParams,
        run: async (): Promise<ReceiveMessageResult> => {
          let turnResult: ReceiveMessageResult | undefined;
          if (queueHandle !== undefined) {
            const settled = await queueHandle.settled;
            if (settled.error !== undefined) {
              if (settled.error instanceof Error) {
                throw settled.error;
              }
              throw new Error(getErrorMessage(settled.error));
            }
            turnResult = settled.receiveResult ?? {
              ok: settled.outcome.ok,
              messageId: settled.outcome.messageId,
              sessionId: runState.sessionId,
              turnNodeId: settled.outcome.turnNodeId ?? '',
              bot: runState.botName,
              reply: settled.outcome.reply,
              status: settled.outcome.status,
              steps: 0,
              toolRecords: [],
              channel: runState.channel,
              routedTo: settled.outcome.routedTo,
              relayMessageId: settled.outcome.relayMessageId,
            };
          }
          if (turnResult === undefined) {
            turnResult = await this.ctx.bots.receiveMessage(input);
          }
          asyncTraceParams.status = turnResult.status;
          asyncTraceParams.replyLength = turnResult.reply.length;
          asyncTraceParams.replyText = paramDiff.redactParamString(turnResult.reply, 4000).text;
          asyncTraceParams.replyPreview = paramDiff.buildRedactedTextPreview(turnResult.reply, 120);
          let routeDecision = `local:${runState.botId}`;
          if (turnResult.routedTo !== undefined && turnResult.routedTo.length > 0) {
            routeDecision = `route:${turnResult.routedTo}`;
          }
          asyncTraceParams.routeDecision = routeDecision;
          if (turnResult.routedTo !== undefined && turnResult.routedTo.length > 0) {
            asyncTraceParams.routeTarget = turnResult.routedTo;
          }
          return turnResult;
        },
      });
      if (this.disposed) return;

      //G C3/C6 防复活与防代次串扣：若在 receiveMessage 期间触发了 /stop，新产生的外发 relay 消息必须立即关单，且不覆写后续新轮次状态。
      if (runState.stopEpoch !== turnEpoch) {
        if (result.status === 'running' && result.relayMessageId !== undefined) {
          const relaySvcForStop = this.ctx.get('relay');
          this.markRelayRunSettled(result.relayMessageId);
          if (relaySvcForStop !== undefined) {
            try {
              await relaySvcForStop.closePendingMessagesForSession({
                sessionId: runState.sessionId,
                closeNote: 'stopped_during_dispatch',
              });
            } catch {
              //G 忽略并发关单异常。
            }
          }
          try {
            await this.ctx.bots.clearSessionRelayPending({
              sessionId: runState.sessionId,
              nextState: 'stopped',
              relayMessageId: result.relayMessageId,
            });
          } catch {
            //G 忽略清理异常。
          }
        }
        return;
      }

      runState.lastResult = result;
      runState.lastError = undefined;
      turnTerminalState = toNormalizedState(result.status);
      runState.updatedAt = Date.now();

      if (result.status === 'running' && result.relayMessageId !== undefined) {
        const relayMsgId = result.relayMessageId;
        //M 先同步登记 pendingRelayRuns 再核查状态，避免并发 replyMessage 错过通知。
        if (!this.settledRelayRunIds.has(relayMsgId)) {
          this.pendingRelayRuns.set(relayMsgId, runState);
        }
        const relaySvc = this.ctx.get('relay');
        const currentRelay = await relaySvc?.getMessage({ id: relayMsgId });
        if (this.disposed) return;

        if (runState.stopEpoch !== turnEpoch) {
          this.trySettlePendingRelayRun(relayMsgId);
          return;
        }

        if (currentRelay === undefined || currentRelay.state === 'pending') {
          if (this.pendingRelayRuns.has(relayMsgId) && !this.settledRelayRunIds.has(relayMsgId)) {
            handedOffToRelay = true;
            runState.status = 'running';
          }
          if (!this.pendingRelayRuns.has(relayMsgId) || this.settledRelayRunIds.has(relayMsgId)) {
            //G C3 修复：await 期间已被事件处理器或 stop 认领并扣减 activeCount，跳过 finally 再次递减。
            handedOffToRelay = true;
          }
        }
        if (currentRelay !== undefined && currentRelay.state !== 'pending') {
          //G C3 + C4 修复：只要 state !== 'pending'（replied 或 closed），均经 trySettlePendingRelayRun 原子认领；
          //G 若返回 undefined 说明事件处理器已结清并递减，必须置 handedOffToRelay = true 绝不双重递减！
          const claimed = this.trySettlePendingRelayRun(relayMsgId);
          if (claimed === undefined) {
            handedOffToRelay = true;
          }
          if (claimed !== undefined && currentRelay.state === 'replied') {
            turnTerminalState = 'done';
            runState.lastResult = {
              ...result,
              ok: true,
              status: 'done',
              reply: currentRelay.replyText ?? '',
              steps: Math.max(1, result.steps),
            };
            runState.updatedAt = Date.now();
          }
          if (claimed !== undefined && currentRelay.state !== 'replied') {
            turnTerminalState = 'done';
            runState.updatedAt = Date.now();
          }
        }
      }
    } catch (error: unknown) {
      if (this.disposed) return;

      if (runState.stopEpoch === turnEpoch) {
        runState.lastError = getErrorMessage(error);
        turnTerminalState = 'failed';
        runState.updatedAt = Date.now();
      }
    } finally {
      if (runState.stopEpoch !== turnEpoch) {
        //G C3 修复：该轮次已被 /stop 提前结算，绝不可扣减后续新轮次 T2 的 activeCount；仅当无新轮次时收尾 SSE。
        if (runState.activeCount === 0 && !this.disposed) {
          await this.finalizeStreamsForSession(runState.sessionId);
        }
      }
      if (runState.stopEpoch === turnEpoch && !handedOffToRelay) {
        runState.activeCount = Math.max(0, runState.activeCount - 1);
        runState.updatedAt = Date.now();
        if (runState.activeCount > 0) {
          //M 同会话仍有排队中的后续轮次或待回信 Relay，保持 running 绝不提前翻转终态。
          runState.status = 'running';
        }
        if (runState.activeCount === 0) {
          runState.status = turnTerminalState;
          if (!this.disposed) {
            await this.finalizeStreamsForSession(runState.sessionId);
          }
        }
      }
    }
  }

  /**
   * 响应 Relay 外部 AI 回信事件：若存在挂起的异步 `@@` / `exclusive_bots` 运行追踪，更新终态回复并收尾全部 SSE 订阅流。
   * @param repliedMessage 已回执的协同消息记录。
   */
  private handleRelayMessageReplied(repliedMessage: RelayMessageRecord): void {
    const runState = this.trySettlePendingRelayRun(repliedMessage.id);
    if (runState === undefined) return;

    const prevResult = runState.lastResult;
    const replyText = repliedMessage.replyText ?? '';
    runState.lastError = undefined;
    runState.updatedAt = Date.now();
    runState.lastResult = {
      ok: true,
      messageId: prevResult?.messageId ?? '',
      sessionId: runState.sessionId,
      turnNodeId: prevResult?.turnNodeId ?? '',
      bot: repliedMessage.toWorker,
      reply: replyText,
      status: 'done',
      steps: Math.max(1, prevResult?.steps ?? 1),
      toolRecords: prevResult?.toolRecords ?? [],
      channel: runState.channel,
      routedTo: repliedMessage.toWorker,
      relayMessageId: repliedMessage.id,
    };
    runState.activeCount = Math.max(0, runState.activeCount - 1);
    if (runState.activeCount === 0) {
      runState.status = 'done';
      if (!this.disposed) {
        void this.finalizeStreamsForSession(runState.sessionId);
      }
      return;
    }

    runState.status = 'running';
    void this.reconcileClosedPendingRelayRuns(runState);
  }

  /**
   * 响应 `relay/message-closed` 事件（C5 修复：支持跨会话 `alsoCloseIds` 与 stop 关单）：
   * 原子结清挂起计数、清理过期 `relayPending` 并在 `activeCount` 归零时收尾 SSE。
   * @param closedMessage 被关闭的协同消息记录。
   */
  private handleRelayMessageClosed(closedMessage: RelayMessageRecord): void {
    const runState = this.trySettlePendingRelayRun(closedMessage.id);
    if (runState === undefined) return;

    const memSession = this.ctx.sessions.get(runState.sessionId);
    const pendingMeta = readRelayPendingFromSessions(memSession, undefined);
    if (memSession !== undefined && pendingMeta?.relayMessageId === closedMessage.id) {
      delete memSession.row.meta.relayPending;
    }

    runState.activeCount = Math.max(0, runState.activeCount - 1);
    runState.updatedAt = Date.now();
    if (runState.activeCount === 0) {
      if (runState.status !== 'stopped') {
        runState.status = 'done';
      }
      if (!this.disposed) {
        void this.finalizeStreamsForSession(runState.sessionId);
      }
      return;
    }

    runState.status = 'running';
    void this.reconcileClosedPendingRelayRuns(runState);
  }

  /**
   * 核对同会话名下其余挂起的 Relay 协同消息：若已被 `alsoCloseIds` 批量关单，经原子去重结清并回收计数。
   * @param runState 所属会话的异步运行状态引用。
   */
  private async reconcileClosedPendingRelayRuns(runState: AsyncRunState): Promise<void> {
    const relaySvc = this.ctx.get('relay');
    if (relaySvc === undefined || this.disposed) return;

    const siblingRelayIds: number[] = [];
    for (const [relayMsgId, linkedRun] of this.pendingRelayRuns.entries()) {
      if (linkedRun === runState) {
        siblingRelayIds.push(relayMsgId);
      }
    }
    if (siblingRelayIds.length === 0) return;

    let settledCount = 0;
    for (const siblingId of siblingRelayIds) {
      if (this.disposed || !this.pendingRelayRuns.has(siblingId)) {
        continue;
      }
      try {
        const msgRecord = await relaySvc.getMessage({ id: siblingId });
        if (msgRecord === undefined || msgRecord.state !== 'pending') {
          if (this.trySettlePendingRelayRun(siblingId) !== undefined) {
            settledCount += 1;
          }
        }
      } catch {
        //G 忽略单条状态核查异常，留待后续回信或轮询同步。
      }
    }

    if (settledCount === 0 || this.disposed) return;

    runState.activeCount = Math.max(0, runState.activeCount - settledCount);
    runState.updatedAt = Date.now();
    if (runState.activeCount === 0) {
      if (runState.status !== 'stopped') {
        runState.status = 'done';
      }
      await this.finalizeStreamsForSession(runState.sessionId);
    }
  }

  /**
   * 注册一个活跃 SSE 流到按 `sessionId` 索引的订阅集合中。
   * @param stream SSE 会话流控制器。
   */
  private registerStream(stream: SseSessionStream): void {
    let streamSet = this.sseStreamsBySession.get(stream.sessionId);
    if (streamSet === undefined) {
      streamSet = new Set<SseSessionStream>();
      this.sseStreamsBySession.set(stream.sessionId, streamSet);
    }
    streamSet.add(stream);
    this.totalSseConnections += 1;
    this.recentSseSessions = [
      { sessionId: stream.sessionId, connectedAt: Date.now(), lastSeq: stream.getLastSentSeq() },
      ...this.recentSseSessions.filter((item) => item.sessionId !== stream.sessionId),
    ].slice(0, 20);
  }

  /**
   * 从订阅索引集合中注销已关闭的 SSE 流。
   * @param stream 已关闭的 SSE 会话流控制器。
   */
  private unregisterStream(stream: SseSessionStream): void {
    const streamSet = this.sseStreamsBySession.get(stream.sessionId);
    if (streamSet === undefined) return;

    const finalSeq = stream.getLastSentSeq();
    if (finalSeq > 0) {
      this.recentSseSessions = this.recentSseSessions.map((item) => {
        if (item.sessionId !== stream.sessionId) return item;

        return { ...item, lastSeq: Math.max(item.lastSeq, finalSeq) };
      });
    }
    streamSet.delete(stream);
    if (streamSet.size === 0) {
      this.sseStreamsBySession.delete(stream.sessionId);
    }
  }

  /**
   * 触发指定会话下全部活跃 SSE 流拉取并推送最新 `trace` 增量事件。
   * @param sessionId 目标会话 ID。
   */
  private pumpStreamsForSession(sessionId: string): void {
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined) return;

    for (const stream of [...streamSet]) {
      stream.schedulePump();
    }
  }

  /**
   * 处理 `session/change` 实时通知：向订阅流推送 `event: session`，并在非异步托管终态时触发收尾。
   * @param session 会话内存实例。
   * @param prevState 变更前状态。
   */
  private handleSessionChange(session: Session, prevState: SessionState): void {
    const sessionId = session.row.id;
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    const asyncRun = this.asyncRuns.get(sessionId);
    const currentState = session.row.state;
    const hasQueuedAsyncSibling = asyncRun !== undefined && asyncRun.activeCount > 1;
    let broadcastState: SessionState = currentState;
    if (hasQueuedAsyncSibling && TERMINAL_SESSION_STATES.has(currentState)) {
      broadcastState = 'running';
    }
    const isTerminal = TERMINAL_SESSION_STATES.has(broadcastState);
    const relayPending = readRelayPendingFromSessions(session, undefined) ?? null;
    const sessionPayload: SseSessionEventPayload = {
      sessionId,
      state: broadcastState,
      status: broadcastState,
      prevState,
      botId: asyncRun?.botId,
      botName: asyncRun?.botName,
      steps: session.row.steps,
      reply: session.row.reply,
      model: session.row.model,
      kind: session.row.kind,
      relayPending,
      updatedAt: Date.now(),
    };

    for (const stream of [...streamSet]) {
      stream.schedulePump();
      stream.sendSessionEvent(sessionPayload, isTerminal);
    }

    //M 若当前会话正由 POST /api/message/async 托管运行，等 bots DB 事务落库后再由 executeAsyncMessage 收尾 done。
    if (isTerminal && (asyncRun === undefined || asyncRun.activeCount === 0)) {
      void this.finalizeStreamsForSession(sessionId);
    }
  }

  /**
   * 响应 `session-queue/changed`：向目标会话的全部活跃 SSE 流推送 `event: queue` 实时排位与状态帧。
   * @param change 队列项状态变化载荷。
   */
  private handleQueueChanged(change: QueueChange): void {
    const streamSet = this.sseStreamsBySession.get(change.sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    for (const stream of [...streamSet]) {
      stream.sendQueueEvent(change);
    }
  }

  /**
   * 响应 `session-queue/settled`：当该会话已无待处理队列项且内存会话非运行态时，收尾活跃 SSE 流防永久转圈。
   * @param settled 队列项终态通知载荷。
   */
  private async handleQueueSettled(settled: QueueSettled): Promise<void> {
    const sessionId = settled.item.sessionId;
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    const asyncRun = this.asyncRuns.get(sessionId);
    if (asyncRun !== undefined && asyncRun.activeCount > 0) return;

    const memSession = this.ctx.sessions.get(sessionId);
    if (memSession !== undefined && memSession.row.state === 'running') return;

    const sessionQueueSvc = this.ctx.get('sessionQueue');
    if (sessionQueueSvc !== undefined) {
      const stillActive = await sessionQueueSvc.hasActiveItems(sessionId);
      if (stillActive) return;
    }

    if (!this.disposed) {
      await this.finalizeStreamsForSession(sessionId);
    }
  }

  /**
   * 将指定会话的所有活跃 SSE 流排空 `trace` 后发送 `done` 并干净关闭。
   * @param sessionId 目标会话 ID。
   */
  private async finalizeStreamsForSession(sessionId: string): Promise<void> {
    const streamSet = this.sseStreamsBySession.get(sessionId);
    if (streamSet === undefined || streamSet.size === 0) return;

    const memSession = this.ctx.sessions.get(sessionId);
    const snapshot = this.buildSessionSnapshot(sessionId, memSession);
    const tasks: Array<Promise<void>> = [];
    for (const stream of [...streamSet]) {
      tasks.push(stream.flushAndFinalize(snapshot.sessionPayload, snapshot.donePayload));
    }
    await Promise.allSettled(tasks);
  }

  /**
   * 汇总异步受理记录、内存会话与数据库持久化快照，构造标准化的 `session` 与 `done` 事件载荷。
   * @param sessionId 会话 ID。
   * @param memSession 可选内存 Session 实例。
   * @param storedSession 可选数据库持久化会话记录。
   * @returns 汇总后的状态文本、session 载荷与 done 载荷。
   */
  private buildSessionSnapshot(
    sessionId: string,
    memSession: Session | undefined,
    storedSession?: StoredSessionRecord,
  ): {
    readonly state: string;                             /** 当前综合状态 */
    readonly sessionPayload: SseSessionEventPayload;    /** event: session 载荷 */
    readonly donePayload: SseDoneEventPayload;          /** event: done 载荷 */
  } {
    const asyncRun = this.asyncRuns.get(sessionId);
    let state = 'idle';
    if (storedSession !== undefined) {
      state = storedSession.state;
    }
    if (memSession !== undefined && (memSession.row.state !== 'idle' || storedSession === undefined)) {
      state = memSession.row.state;
    }
    if (storedSession?.state === 'running' && memSession?.row.state === 'idle') {
      state = 'running';
    }
    if (asyncRun !== undefined) {
      state = asyncRun.status;
      if (asyncRun.activeCount > 0) {
        state = 'running';
      }
    }
    if (asyncRun !== undefined && asyncRun.activeCount === 0 && asyncRun.lastResult !== undefined) {
      state = asyncRun.lastResult.status;
    }

    let steps = storedSession?.steps ?? 0;
    if (memSession !== undefined) {
      steps = memSession.row.steps;
    }
    if (asyncRun?.lastResult !== undefined) {
      steps = asyncRun.lastResult.steps;
    }

    let reply = storedSession?.reply ?? '';
    if (memSession !== undefined && memSession.row.reply.length > 0) {
      reply = memSession.row.reply;
    }
    if (asyncRun?.lastResult !== undefined) {
      reply = asyncRun.lastResult.reply;
    }
    if (reply.length === 0 && asyncRun?.lastError !== undefined) {
      reply = asyncRun.lastError;
    }

    const botId = asyncRun?.botId ?? storedSession?.botId;
    const botName = asyncRun?.botName ?? storedSession?.botName;
    const model = memSession?.row.model ?? storedSession?.model;
    const kind = memSession?.row.kind ?? asyncRun?.kind ?? storedSession?.kind;
    const relayPending = readRelayPendingFromSessions(memSession, storedSession) ?? null;
    const updatedAt = asyncRun?.updatedAt ?? storedSession?.updatedAt ?? Date.now();
    const sessionPayload: SseSessionEventPayload = {
      sessionId,
      state,
      status: state,
      botId,
      botName,
      steps,
      reply,
      model,
      kind,
      relayPending,
      updatedAt,
    };
    const donePayload: SseDoneEventPayload = {
      ok: state === 'done',
      sessionId,
      state,
      status: state,
      botId,
      botName,
      steps,
      reply,
      messageId: asyncRun?.lastResult?.messageId,
      turnNodeId: asyncRun?.lastResult?.turnNodeId,
      relayPending,
      error: asyncRun?.lastError,
      updatedAt,
    };
    return { state, sessionPayload, donePayload };
  }

  /**
   * 汇总持久化记录、内存会话与后台异步受理状态，构建供会话导出模块消费的标准快照。
   * @param input 会话 ID 及可选持久化/内存/异步记录（`#783` 单对象入参）。
   * @returns 归一化后的 ExportableSessionSnapshot。
   */
  private buildExportableSessionSnapshot(input: {
    readonly sessionId: string;                      /** 目标会话主键 ID */
    readonly storedSession?: StoredSessionRecord;    /** 可选数据库持久化会话记录 */
    readonly memSession?: Session;                   /** 可选内存会话实例 */
    readonly asyncRun?: AsyncRunState;               /** 可选异步受理追踪记录 */
  }): sessionExportMod.ExportableSessionSnapshot {
    const { sessionId, storedSession, memSession, asyncRun } = input;
    const nowTs = Date.now();
    if (storedSession !== undefined) {
      let mergedMeta = storedSession.meta;
      if (memSession !== undefined) {
        mergedMeta = { ...memSession.row.meta, ...storedSession.meta };
      }
      let effectiveTranscript = storedSession.transcript;
      if (memSession !== undefined && memSession.messages.length > storedSession.transcript.length) {
        effectiveTranscript = memSession.messages;
      }
      let effectiveState = storedSession.state;
      if (memSession?.row.state === 'running' || (asyncRun !== undefined && asyncRun.activeCount > 0)) {
        effectiveState = 'running';
      }
      return {
        id: storedSession.id,
        botId: storedSession.botId,
        botName: storedSession.botName,
        workspace: storedSession.workspace,
        model: storedSession.model,
        state: effectiveState,
        kind: storedSession.kind,
        channel: storedSession.channel,
        steps: memSession?.row.steps ?? storedSession.steps,
        reply: storedSession.reply,
        transcript: effectiveTranscript,
        meta: mergedMeta,
        createdAt: storedSession.createdAt,
        updatedAt: storedSession.updatedAt,
      };
    }

    const memMeta: Record<string, unknown> = { ...(memSession?.row.meta ?? {}) };
    const asyncOwner = asyncRun?.owner;
    if (asyncOwner !== undefined) {
      const hasOwnerInMem =
        Object.hasOwn(memMeta, 'ownerUserId')
        || Object.hasOwn(memMeta, 'ownerUsername')
        || Object.hasOwn(memMeta, 'ownerRole');
      if (!hasOwnerInMem) {
        if (asyncOwner.ownerUserId !== undefined) {
          memMeta.ownerUserId = asyncOwner.ownerUserId;
        }
        if (asyncOwner.ownerUsername !== undefined) {
          memMeta.ownerUsername = asyncOwner.ownerUsername;
        }
        if (asyncOwner.ownerRole !== undefined) {
          memMeta.ownerRole = asyncOwner.ownerRole;
        }
      }
    }
    let resolvedWorkspace = asyncRun?.workspace ?? 'default';
    if (typeof memMeta.workspace === 'string' && memMeta.workspace.trim().length > 0) {
      resolvedWorkspace = memMeta.workspace.trim();
    }
    let resolvedBotId = asyncRun?.botId ?? '';
    if (resolvedBotId.length === 0 && typeof memMeta.botId === 'string') {
      resolvedBotId = memMeta.botId.trim();
    }
    let resolvedBotName = asyncRun?.botName ?? '';
    if (resolvedBotName.length === 0 && typeof memMeta.botName === 'string') {
      resolvedBotName = memMeta.botName.trim();
    }
    if (resolvedBotName.length === 0) {
      resolvedBotName = resolvedBotId || '助手';
    }

    return {
      id: sessionId,
      botId: resolvedBotId,
      botName: resolvedBotName,
      workspace: resolvedWorkspace,
      model: memSession?.row.model ?? '',
      state: memSession?.row.state ?? asyncRun?.status ?? 'idle',
      kind: memSession?.row.kind ?? asyncRun?.kind ?? 'front',
      channel: asyncRun?.channel ?? 'http',
      steps: memSession?.row.steps ?? asyncRun?.lastResult?.steps ?? 0,
      reply: memSession?.row.reply ?? asyncRun?.lastResult?.reply ?? asyncRun?.lastError ?? '',
      transcript: memSession?.messages ?? [],
      meta: memMeta,
      createdAt: asyncRun?.createdAt ?? nowTs,
      updatedAt: asyncRun?.updatedAt ?? nowTs,
    };
  }
}

/**
 * 挂载 web-api 插件并提供 ctx.webApi 服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  new WebApiService(ctx, rawConfig);
}
