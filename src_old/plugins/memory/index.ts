/**
 * 轻量记忆底座插件（Cordis Service: memory）：
 * 1. 基于 drizzle-orm（SQLite FTS5 unicode61 中英文分词 + memory_doc_tags 精准索引，兼容 MySQL）提供单对象入参（#783）记忆 CRUD；
 * 2. 强制贯彻 SEC-02（入库与返回双保险脱敏）、#762（ensureSchemaVersion Fail-Fast 版本守卫）及 SEC-01（HTTP 路由强核验）；
 * 3. 集成 jimumem（Rust VGR 向量图谱记忆引擎）进程/HTTP 协议适配（fast/hybrid/graph 三模式检索、/health 探活与 GET /api/memory/jimumem/status），
 *    严格经 SEC-05 校验受信任服务端点並在离线/超时/异常时 100% 平滑回退至本地内置存储；
 * 4. 向 ctx.tools 注册 3 个受控 AI 工具：memory_put、memory_search、memory_invalidate。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Session } from '../../Sessions.ts';
import type { TurnPolicy } from '../../types/AgentCore.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { PluginContract } from '../Contract.ts';
import * as jimumemClient from './JimuMemClient.ts';
import * as schema from './Schema.ts';
import type { MemoryDocRow, MemoryDocStatus } from './Schema.ts';

export {
  MEMORY_LATEST_DDL,
  MEMORY_SCHEMA_COMPONENT,
  MEMORY_SCHEMA_VERSION,
  memoryDocTags,
  memoryDocTagsMysql,
  memoryDocTagsTable,
  memoryDocs,
  memoryDocsMysql,
  memoryDocsTable,
} from './Schema.ts';
export type { MemoryDocRow, MemoryDocStatus, MemoryDocTagRow } from './Schema.ts';
export {
  JIMUMEM_DEFAULT_ENDPOINT,
  JIMUMEM_DEFAULT_PORT,
  JIMUMEM_DEFAULT_TIMEOUT_MS,
  JIMUMEM_PROGRAM_NAME,
  JIMUMEM_SEARCH_MODES,
  JimuMemClient,
  buildJimuMemProgramConfigExample,
  mapJimuScopeToVgrFields,
  normalizeAndValidateJimuMemUrl,
  normalizeJimuMemSearchMode,
  parseJimuMemHealthPayload,
  parseJimuMemSearchHits,
  parseJimuMemSearchMeta,
  resolveJimuMemEndpointFromPrograms,
} from './JimuMemClient.ts';
export type {
  JimuMemClientOptions,
  JimuMemEmbedInput,
  JimuMemEmbedResult,
  JimuMemEndpointSource,
  JimuMemFetchFn,
  JimuMemHealthDetail,
  JimuMemHealthState,
  JimuMemIngestDocInput,
  JimuMemIngestInput,
  JimuMemProbeResult,
  JimuMemProgramConfigExample,
  JimuMemQueryInput,
  JimuMemRemoveInput,
  JimuMemSearchMode,
  JimuMemStatusSnapshot,
  ParsedJimuMemHit,
  ParsedJimuMemSearchMeta,
} from './JimuMemClient.ts';

/** 插件唯一标识名称。 */
export const name = 'memory';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖 resources 配置、db 持久化底座及 tools 工具注册表）。 */
export const inject = ['resources', 'db', 'tools'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L2',
    summary: 'FTS5 轻量记忆底座、标签检索、SEC-02 脱敏与 jimumem VGR 优雅降级插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: [],
    coreServices: ['resources', 'tools'],
  },
  reads: {
    configKeys: ['config.programs', 'config.raw.memory', 'plugins[memory].*'],
    envVars: [],
    tables: ['memory_docs', 'memory_doc_tags', 'memory_docs_fts'],
    events: ['config/reloaded', 'http/register'],
  },
  writes: {
    tables: ['memory_docs', 'memory_doc_tags', 'memory_docs_fts'],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: ['memory'],
  },
  exits: {
    routes: [
      'GET /api/memory/jimumem/status',
      'GET /api/memory/search',
      'GET /api/memory/:docId',
      'POST /api/memory/put',
      'POST /api/memory/invalidate',
    ],
    tools: ['memory_put', 'memory_search', 'memory_invalidate'],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 memory.dispose() 中止全部在途 VGR 请求；3 个记忆工具由 Tools.ts 自动注销，HTTP 路由需重启生效。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    memory: MemoryService;  /** 轻量记忆底座与 VGR 多跳检索适配服务 */
  }
}

/** 记忆检索默认返回条数上限。 */
const DEFAULT_SEARCH_LIMIT = 20;

/** 记忆检索硬上限条数。 */
const MAX_SEARCH_LIMIT = 100;

/** 外部 VGR 请求默认超时时间（毫秒）。 */
const DEFAULT_VGR_TIMEOUT_MS = 1500;

/** 允许的 VGR 多跳最大跳数。 */
const MAX_VGR_HOPS = 5;

/** 记忆主键与 scope 最大允许字符长度（兼容 MySQL VARCHAR(191) 主键）。 */
const MAX_KEY_FIELD_LEN = 191;

/** 脱敏归一化最大递归深度。 */
const MAX_SANITIZE_DEPTH = 12;

/** 校验正整数文本正则。 */
const POSITIVE_INT_RE = /^[1-9]\d*$/u;

/** 匹配行内 Bearer 鉴权凭证文本的正则。 */
const BEARER_SECRET_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配裸露 sk-* 密钥串的正则（防直接粘贴密钥进记忆正文）。 */
const SK_SECRET_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 匹配明文文本或 KV/JSON 片段中常见敏感键值赋值的正则（保留键名，掩码值）。 */
const INLINE_KV_SECRET_RE = new RegExp(
  '(["\']?(?:password_scrypt|password_sha256|password|passwd|passphrase|api_key|apiKey|apikey|api_keys|apiKeys|'
    + 'app_secret|appSecret|access_token|accessToken|refresh_token|refreshToken|verification_token|verificationToken|'
    + 'encrypt_key|encryptKey|client_secret|clientSecret|private_key|privateKey|secret|token|authorization)'
    + '["\']?\\s*[:=]\\s*)(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/** CJK 汉字匹配正则（用于中英文混合分词）。 */
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/gu;

/** 提取英文单词/数字片段与连续 CJK 片段的检索分词正则。 */
const QUERY_TOKEN_SEGMENT_RE = /[a-z0-9_]+|[\u3400-\u9fff\uf900-\ufaff]+/gu;

/** 校验整段是否为纯 CJK 字符的正则。 */
const PURE_CJK_SEGMENT_RE = /^[\u3400-\u9fff\uf900-\ufaff]+$/u;

/** VGR / jimumem 外部 HTTP 调用函数签名（默认使用 globalThis.fetch，测试可注入离线桩）。 */
export type VgrFetchFn = jimumemClient.JimuMemFetchFn;

/** jimumem 嵌套配置节（对应 `config.yaml -> memory.jimumem`）。 */
export interface MemoryJimuMemSectionConfig {
  readonly endpoint?: string;                           /** 可选 jimumem 服务根地址（如 http://127.0.0.1:30188） */
  readonly timeoutMs?: number;                          /** 可选单次请求超时毫秒数 */
  readonly mode?: jimumemClient.JimuMemSearchMode;      /** 可选默认检索模式（fast/hybrid/graph） */
  readonly token?: string;                              /** 可选内部访问令牌（SEC-02 永不外泄） */
  readonly allowLan?: boolean;                          /** 是否允许局域网 RFC1918 地址的 jimumem 引擎 */
  readonly trustedLocalServices?: readonly string[];    /** 显式受信任服务端点白名单 */
}

/** memory 插件挂载可选配置项。 */
export interface MemoryPluginConfig {
  readonly vgrEndpoint?: string;                                    /** 可选外部 VGR（如 :30188）服务根地址 */
  readonly vgrTimeoutMs?: number;                                   /** 可选 VGR 请求超时毫秒数（默认 1500ms） */
  readonly jimumemEndpoint?: string;                                /** 可选外部 jimumem 引擎根地址（与 vgrEndpoint 等价，优先读取） */
  readonly jimumemTimeoutMs?: number;                               /** 可选 jimumem 请求超时毫秒数（默认 1500ms） */
  readonly jimumemDefaultMode?: jimumemClient.JimuMemSearchMode;    /** 可选 jimumem 默认检索模式 */
  readonly jimumemToken?: string;                                   /** 可选 jimumem 访问令牌（仅内部持用） */
  readonly jimumem?: MemoryJimuMemSectionConfig;                    /** 可选嵌套 jimumem 配置对象 */
  readonly allowLanVgr?: boolean;                                   /** 是否允许局域网 RFC1918 地址的 VGR 服务（默认 false） */
  readonly trustedLocalServices?: readonly string[];                /** 显式配置允许的本机/局域网受信任服务根地址白名单 */
  readonly defaultLimit?: number;                                   /** 检索默认返回条数（默认 20） */
  readonly maxLimit?: number;                                       /** 检索最大允许条数（默认 100） */
  readonly fetchImpl?: VgrFetchFn;                                  /** 可选自定义 fetch 桩（单测超时/离线模拟用） */
  readonly lookupFn?: security.DnsLookupFn;                         /** 可选自定义 DNS 解析桩（SEC-05 复验用） */
}

/** `memory.put` 单对象入参契约（`#783`）。 */
export interface MemoryPutInput {
  readonly docId?: string;                         /** 显式归档键（如 proj/jimubots/arch-v2；省略则自动生成） */
  readonly scope?: string;                         /** 隔离域（global / workspace:<name> / bot:<id> / session:<id>） */
  readonly title?: string;                         /** 记忆标题（可选） */
  readonly content: string;                        /** 记忆正文内容（必填，入库前强制过 SEC-02 脱敏） */
  readonly tags?: readonly string[];               /** 精准标签数组 */
  readonly source?: string;                        /** 来源标识（如 user / bot:alpha / session:s1） */
  readonly metadata?: Record<string, unknown>;     /** 扩展元数据字典（强制过 SEC-02 脱敏） */
  readonly meta?: Record<string, unknown>;         /** metadata 兼容别名（对齐架构白皮书字段名） */
}

/** `memory.search` 单对象入参契约（`#783`）。 */
export interface MemorySearchInput {
  readonly query?: string;                            /** 检索关键词（支持中英文；省略时按条件浏览） */
  readonly scope?: string;                            /** 可选隔离域精确过滤 */
  readonly tags?: readonly string[];                  /** 可选标签过滤（多标签取交集） */
  readonly includeInvalidated?: boolean;              /** 是否包含已逻辑失效文档（默认 false） */
  readonly limit?: number;                            /** 最大返回条数（默认 20，硬上限 100） */
  readonly hops?: number;                             /** 可选 VGR 多跳图谱推理跳数（默认 1，上限 5） */
  readonly mode?: jimumemClient.JimuMemSearchMode;    /** 可选 jimumem 检索模式（fast/hybrid/graph） */
  readonly useVgr?: boolean;                          /** 是否启用 VGR 增强检索（配置可用时默认 true） */
  readonly vgrEndpoint?: string;                      /** 可选单次覆盖 VGR 根地址（须通过 SEC-05 校验） */
}

/** `memory.get` 单对象入参契约（`#783`）。 */
export interface MemoryGetInput {
  readonly docId: string;                   /** 目标记忆文档主键 */
  readonly includeInvalidated?: boolean;    /** 是否允许返回已失效文档（默认 true） */
}

/** `memory.invalidate` 单对象入参契约（`#783`）。 */
export interface MemoryInvalidateInput {
  readonly docId: string;      /** 待逻辑失效的记忆文档主键 */
  readonly reason?: string;    /** 失效或作废原因说明 */
}

/** 对外返回的标准化脱敏记忆文档。 */
export interface MemoryDocument {
  readonly docId: string;                        /** 文档显式归档主键 */
  readonly scope: string;                        /** 所属隔离域 */
  readonly title: string;                        /** 脱敏后文档标题 */
  readonly content: string;                      /** 脱敏后记忆正文 */
  readonly tags: readonly string[];              /** 归一化标签列表 */
  readonly source: string;                       /** 脱敏后来源标识 */
  readonly status: MemoryDocStatus;              /** 激活状态（active / invalidated） */
  readonly version: number;                      /** 递增整数版本号 */
  readonly metadata: Record<string, unknown>;    /** 脱敏后扩展元数据对象 */
  readonly invalidatedReason: string | null;     /** 失效原因（未失效为 null） */
  readonly createdAt: number;                    /** 创建毫秒时间戳 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
  readonly invalidatedAt: number | null;         /** 失效毫秒时间戳（未失效为 null） */
}

/** `memory.put` 写入结果（扩展创建标志与 VGR 同步标志）。 */
export interface MemoryPutResult extends MemoryDocument {
  readonly created: boolean;      /** 本次是否为新建（false 表示同 docId 覆写升版） */
  readonly vgrSynced: boolean;    /** 是否已成功同步至外部 VGR 服务 */
}

/** 单条检索命中记录（在标准文档上附带得分与命中引擎来源）。 */
export interface MemorySearchHit extends MemoryDocument {
  readonly score: number;                           /** 相关性评分（越大越相关） */
  readonly matchSource: 'fts5' | 'like' | 'vgr';    /** 本条命中的检索引擎来源 */
  readonly hopsUsed?: number;                       /** VGR 多跳推理实际跳数 */
  readonly graphRelations?: readonly string[];      /** VGR 返回的关联实体或路径摘要 */
}

/** `memory.search` 检索响应结构。 */
export interface MemorySearchResult {
  readonly ok: boolean;                                              /** 检索是否成功 */
  readonly engine: 'fts5' | 'vgr+fts5';                              /** 实际使用的检索引擎 */
  readonly degraded: boolean;                                        /** 是否发生 VGR / jimumem 超时或不可用降级 */
  readonly warning?: string;                                         /** 降级原因告警说明 */
  readonly modeRequested?: jimumemClient.JimuMemSearchMode;          /** 请求期望的检索模式（fast/hybrid/graph） */
  readonly modeActual?: 'fts5' | jimumemClient.JimuMemSearchMode;    /** 实际执行降级或命中后的检索模式 */
  readonly degradedReason?: string;                                  /** 结构化降级原因文本 */
  readonly jimumemWarnings?: readonly string[];                      /** jimumem 引擎返回的脱敏附加告警列表 */
  readonly total: number;                                            /** 本次返回条数 */
  readonly items: readonly MemorySearchHit[];                        /** 按相关度降序排列的命中列表 */
}

/** `memory.invalidate` 软删除结果。 */
export interface MemoryInvalidateResult {
  readonly ok: boolean;                         /** 操作是否成功 */
  readonly docId: string;                       /** 目标文档主键 */
  readonly found: boolean;                      /** 目标文档是否存在 */
  readonly status: MemoryDocStatus | null;      /** 更新后状态（不存在为 null） */
  readonly invalidatedReason: string | null;    /** 脱敏后失效原因 */
  readonly invalidatedAt: number | null;        /** 失效毫秒时间戳 */
  readonly document?: MemoryDocument;           /** 失效后的文档完整快照 */
}

/** 外部 VGR / jimumem 连接配置及 SEC-05 核验状态快照。 */
export interface VgrStatusSnapshot {
  readonly enabled: boolean;                            /** 是否已配置外部 VGR 地址 */
  readonly endpoint: string | null;                     /** 归一化后的 VGR 根地址 */
  readonly state: 'disabled' | 'ready' | 'blocked';     /** 当前可用状态（未配置 / 就绪 / SEC-05 拦截） */
  readonly lastError: string;                           /** 最近一次拦截或降级错误摘要 */
  readonly timeoutMs: number;                           /** 单次外联请求超时毫秒数 */
}

/** SQLite FTS5 查询返回行结构。 */
interface FtsQueryRow extends Record<string, unknown> {
  readonly doc_id: string;                       /** 主键列 */
  readonly scope: string;                        /** 隔离域列 */
  readonly title: string;                        /** 标题列 */
  readonly content: string;                      /** 正文列 */
  readonly tags: string;                         /** 标签 JSON 列 */
  readonly source: string;                       /** 来源列 */
  readonly status: string;                       /** 状态列 */
  readonly version: number;                      /** 版本号列 */
  readonly metadata: string;                     /** 元数据 JSON 列 */
  readonly invalidated_reason: string | null;    /** 失效原因列 */
  readonly created_at: number;                   /** 创建时间戳列 */
  readonly updated_at: number;                   /** 更新时间戳列 */
  readonly invalidated_at: number | null;        /** 失效时间戳列 */
  readonly bm25_rank?: number;                   /** FTS5 BM25 得分列 */
}

/** 内部解析后的外部 VGR / jimumem 单条检索命中结构。 */
type ParsedVgrHit = jimumemClient.ParsedJimuMemHit;

/**
 * 将任意运行时值归一化为无环、无原型链污染键的安全 JSON 结构。
 * @param value 任意待序列化值。
 * @param seen 循环引用检测集合。
 * @param depth 当前递归深度。
 * @returns 安全的纯 JSON 兼容值。
 */
function normalizeSafeJsonValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;

  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;

    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'symbol' || typeof value === 'function') return `[${typeof value}]`;
  if (depth >= MAX_SANITIZE_DEPTH) return '[MaxDepth]';
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return '[Unsupported]';
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => normalizeSafeJsonValue(entry, seen, depth + 1));
    }

    const sanitizedObj: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined || typeof entry === 'function') {
        continue;
      }
      sanitizedObj[key] = normalizeSafeJsonValue(entry, seen, depth + 1);
    }
    return sanitizedObj;
  } finally {
    seen.delete(value);
  }
}

/**
 * 清洗明文文本中的内联密钥赋值、Bearer 凭证及裸露 sk-* 密钥串（SEC-02）。
 * @param rawText 待脱敏文本。
 * @returns 脱敏后文本。
 */
function maskPlainSecretText(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  let scrubbed = rawText.replace(BEARER_SECRET_RE, '$1 ***');
  scrubbed = scrubbed.replace(SK_SECRET_RE, '***');
  scrubbed = scrubbed.replace(
    INLINE_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === '***') return fullMatch;

        return `${prefix}"***"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === '***') return fullMatch;

        return `${prefix}'***'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === '***') {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}***`;
    },
  );
  return scrubbed;
}

/**
 * 递归清洗脱敏后对象中的全部字符串叶子节点（兼容 JSON 串与普通文本）。
 * @param value 已经过 maskSecretKeys 处理的对象。
 * @returns 双重脱敏后的安全值。
 */
function scrubMaskedStrings(value: unknown): unknown {
  if (typeof value === 'string') return scrubMemoryText(value);
  if (Array.isArray(value)) return value.map((entry) => scrubMaskedStrings(entry));
  if (value === null || typeof value !== 'object') return value;

  const cleanedRecord: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    cleanedRecord[key] = scrubMaskedStrings(entry);
  }
  return cleanedRecord;
}

/**
 * 对记忆元数据或嵌套值执行完整 SEC-02 脱敏。
 * @param value 原始对象值。
 * @returns 脱敏后的安全深拷贝值。
 */
export function sanitizeMemoryValue(value: unknown): unknown {
  const safeNormalized = normalizeSafeJsonValue(value, new WeakSet<object>(), 0);
  const keyMasked = security.maskSecretKeys(safeNormalized);
  return scrubMaskedStrings(keyMasked);
}

/**
 * 对记忆标题、正文或失效原因文本执行 SEC-02 脱敏（JSON 串先按结构化字段脱敏）。
 * @param rawText 原始文本。
 * @returns 脱敏后文本。
 */
export function scrubMemoryText(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const sanitized = sanitizeMemoryValue(parsed);
      return JSON.stringify(sanitized);
    } catch {
      //G 非合法 JSON 时回落普通文本正则脱敏。
    }
  }
  return maskPlainSecretText(rawText);
}

/**
 * 归一化并脱敏结构化元数据字典。
 * @param rawMetadata 原始元数据输入（可选）。
 * @returns 安全脱敏后的纯字典对象。
 */
function sanitizeMetadataRecord(rawMetadata: unknown): Record<string, unknown> {
  if (rawMetadata === undefined || rawMetadata === null) return {};

  if (!checks.isRecord(rawMetadata)) {
    throw new Error('memory：metadata 必须为普通 JSON 对象');
  }

  const sanitized = sanitizeMemoryValue(rawMetadata);
  if (checks.isRecord(sanitized)) return sanitized;

  return {};
}

/**
 * 归一化、去重并脱敏标签列表。
 * @param rawTags 原始标签数组。
 * @returns 清洁后的标签字符串数组。
 */
function normalizeMemoryTags(rawTags: unknown): string[] {
  if (rawTags === undefined || rawTags === null) return [];

  if (!Array.isArray(rawTags)) {
    throw new Error('memory：tags 必须为字符串数组');
  }

  const uniqueTags = new Set<string>();
  for (const rawEntry of rawTags) {
    if (typeof rawEntry !== 'string') {
      throw new Error('memory：tags 数组元素必须全部为字符串');
    }
    const cleanedTag = scrubMemoryText(rawEntry.trim());
    if (cleanedTag.length > 0 && cleanedTag.length <= MAX_KEY_FIELD_LEN) {
      uniqueTags.add(cleanedTag);
    }
  }
  return [...uniqueTags];
}

/**
 * 校验并规整键字段（docId / scope），禁止控制字符与超长键值。
 * @param rawValue 原始键字段字符串。
 * @param fieldName 字段名称（用于报错定位）。
 * @returns 去掉首尾空白后的合法键字符串。
 */
function validateKeyField(rawValue: string, fieldName: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    throw new Error(`memory：${fieldName} 不能为空`);
  }
  if (/[\0\r\n]/u.test(trimmed)) {
    throw new Error(`memory：${fieldName} 不能包含空字节或换行符`);
  }
  if (trimmed.length > MAX_KEY_FIELD_LEN) {
    throw new Error(`memory：${fieldName} 长度不能超过 ${String(MAX_KEY_FIELD_LEN)} 字符`);
  }
  return trimmed;
}

/**
 * 将文本处理为适用于 SQLite FTS5 unicode61 的中英文混合检索词元串（汉字逐字切分、英文小写保留整词）。
 * @param rawText 待索引原文。
 * @returns 空格分隔的 FTS5 词元字符串。
 */
function tokenizeForFtsIndex(rawText: string): string {
  const spacedCjk = rawText.toLowerCase().replace(CJK_CHAR_RE, (ch) => ` ${ch} `);
  return spacedCjk.replace(/[^a-z0-9_\u3400-\u9fff\uf900-\ufaff]+/gu, ' ').trim();
}

/**
 * 将用户检索问句安全编译为 FTS5 MATCH 表达式（彻底隔离特殊符号与 AND/OR/NOT 操作符注入）。
 * @param rawQuery 用户原始检索词。
 * @returns 安全的 FTS5 MATCH 查询串；无法提取有效词元时返回空串。
 */
function buildFtsMatchExpression(rawQuery: string): string {
  const segments = rawQuery.toLowerCase().match(QUERY_TOKEN_SEGMENT_RE);
  if (segments === null || segments.length === 0) return '';

  const matchParts: string[] = [];
  for (const segment of segments) {
    if (PURE_CJK_SEGMENT_RE.test(segment)) {
      const charSequence = Array.from(segment).join(' ');
      matchParts.push(`"${charSequence}"`);
      continue;
    }
    matchParts.push(`"${segment}"`);
  }
  return matchParts.join(' ');
}

/**
 * 转义 SQL LIKE 模式串中的通配符与转义符（配合 ESCAPE '\'）。
 * @param rawTerm 原始查询子串。
 * @returns 转义后的 LIKE 子串。
 */
function escapeSqlLikeTerm(rawTerm: string): string {
  return rawTerm.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * 安全反序列化标签 JSON 数组并执行二次 SEC-02 脱敏。
 * @param rawJson 数据库 tags JSON 字符串。
 * @returns 脱敏后的标签字符串数组。
 */
function parseStoredTags(rawJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string') {
        const cleaned = scrubMemoryText(entry.trim());
        if (cleaned.length > 0) {
          out.push(cleaned);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 安全反序列化元数据 JSON 对象并执行二次 SEC-02 脱敏。
 * @param rawJson 数据库 metadata JSON 字符串。
 * @returns 脱敏后的字典对象。
 */
function parseStoredMetadata(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!checks.isRecord(parsed)) return {};

    const sanitized = sanitizeMemoryValue(parsed);
    if (checks.isRecord(sanitized)) return sanitized;
  } catch {
    //G 元数据损坏时安全回落空字典。
  }
  return {};
}

/**
 * 将数据库持久化的 MemoryDocRow 转换为对外脱敏 MemoryDocument。
 * @param row 原始数据库行。
 * @returns 标准化脱敏记忆文档。
 */
function toMemoryDocumentFromRow(row: MemoryDocRow): MemoryDocument {
  let docStatus: MemoryDocStatus = 'active';
  if (row.status === 'invalidated') {
    docStatus = 'invalidated';
  }

  let reason: string | null = null;
  if (typeof row.invalidatedReason === 'string' && row.invalidatedReason.length > 0) {
    reason = scrubMemoryText(row.invalidatedReason);
  }

  return {
    docId: row.docId,                                 /** 显式归档主键 */
    scope: row.scope,                                 /** 隔离域标识 */
    title: scrubMemoryText(row.title),                /** 二次脱敏后文档标题 */
    content: scrubMemoryText(row.content),            /** 二次脱敏后记忆正文 */
    tags: parseStoredTags(row.tags),                  /** 脱敏后标签列表 */
    source: scrubMemoryText(row.source),              /** 脱敏后来源标识 */
    status: docStatus,                                /** 激活/失效状态 */
    version: row.version,                             /** 递增整数版本号 */
    metadata: parseStoredMetadata(row.metadata),      /** 二次脱敏后元数据字典 */
    invalidatedReason: reason,                        /** 失效原因（可空） */
    createdAt: row.createdAt,                         /** 创建毫秒时间戳 */
    updatedAt: row.updatedAt,                         /** 更新毫秒时间戳 */
    invalidatedAt: row.invalidatedAt ?? null,         /** 失效毫秒时间戳（可空） */
  };
}

/**
 * 将底层原生 SQL 查询行转换为标准 MemoryDocument。
 * @param rawRow SQLite/MySQL 原始列名行对象。
 * @returns 标准化脱敏记忆文档。
 */
function toMemoryDocumentFromSqlRow(rawRow: FtsQueryRow): MemoryDocument {
  let docStatus: MemoryDocStatus = 'active';
  if (rawRow.status === 'invalidated') {
    docStatus = 'invalidated';
  }

  let invalidatedAt: number | null = null;
  if (typeof rawRow.invalidated_at === 'number' && Number.isFinite(rawRow.invalidated_at)) {
    invalidatedAt = rawRow.invalidated_at;
  }

  let reason: string | null = null;
  if (typeof rawRow.invalidated_reason === 'string' && rawRow.invalidated_reason.length > 0) {
    reason = scrubMemoryText(rawRow.invalidated_reason);
  }

  return {
    docId: rawRow.doc_id,                                      /** 显式归档主键 */
    scope: rawRow.scope,                                       /** 隔离域标识 */
    title: scrubMemoryText(rawRow.title ?? ''),                /** 脱敏后标题 */
    content: scrubMemoryText(rawRow.content ?? ''),            /** 脱敏后正文 */
    tags: parseStoredTags(rawRow.tags ?? '[]'),                /** 脱敏后标签列表 */
    source: scrubMemoryText(rawRow.source ?? ''),              /** 脱敏后来源 */
    status: docStatus,                                         /** 状态枚举 */
    version: Number(rawRow.version ?? 1),                      /** 版本号 */
    metadata: parseStoredMetadata(rawRow.metadata ?? '{}'),    /** 脱敏后元数据 */
    invalidatedReason: reason,                                 /** 失效原因 */
    createdAt: Number(rawRow.created_at ?? 0),                 /** 创建时间戳 */
    updatedAt: Number(rawRow.updated_at ?? 0),                 /** 更新时间戳 */
    invalidatedAt,                                             /** 失效时间戳 */
  };
}

/**
 * 规整正整数可选参数到指定上下限。
 * @param rawNum 原始数值。
 * @param fieldName 字段名称。
 * @param defaultValue 默认值。
 * @param maxLimit 允许最大值。
 * @returns 规整后的正整数。
 */
function normalizeBoundedInt(
  rawNum: number | undefined,
  fieldName: string,
  defaultValue: number,
  maxLimit: number,
): number {
  if (rawNum === undefined) return defaultValue;

  if (!Number.isInteger(rawNum) || rawNum < 1) {
    throw new Error(`memory：${fieldName} 必须为正整数`);
  }
  return Math.min(rawNum, maxLimit);
}

/**
 * 去除 URL 末尾多余斜杠并执行 SEC-05 受信任伴生服务合规校验（放行本机 VGR / jimumem :30188 与显式授权端点）。
 * @param rawUrl 待校验的外部 VGR 根地址。
 * @param options 可选局域网放行与显式白名单配置。
 * @returns 校验通过的规范化根地址（无尾随斜杠）。
 */
function normalizeAndValidateVgrUrl(
  rawUrl: string,
  options?: security.TrustedLocalServiceOptions,
): string {
  return jimumemClient.normalizeAndValidateJimuMemUrl({
    rawUrl,
    trustedOptions: options,
  });
}

/**
 * 归一化配置中的受信任本机/局域网服务端点白名单列表。
 * @param rawList 配置原始值。
 * @returns 清理去重后的字符串数组。
 */
function normalizeTrustedLocalServices(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];

  const uniqueList = new Set<string>();
  for (const rawEntry of rawList) {
    if (typeof rawEntry !== 'string') {
      continue;
    }
    const cleaned = rawEntry.trim().replace(/\/+$/u, '');
    if (cleaned.length > 0) {
      uniqueList.add(cleaned);
    }
  }
  return [...uniqueList];
}

/**
 * 解析 HTTP 布尔查询参数（支持 true/false/1/0）。
 * @param rawValue 原始查询字段值。
 * @param fieldName 参数名称。
 * @param defaultValue 缺省默认值。
 * @returns 布尔结果。
 */
function parseHttpBooleanParam(rawValue: unknown, fieldName: string, defaultValue: boolean): boolean {
  if (rawValue === undefined || rawValue === '') return defaultValue;

  if (typeof rawValue !== 'string') {
    throw new Error(`${fieldName} 必须为布尔字符串（true / false）`);
  }

  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;

  throw new Error(`${fieldName} 只能为 true 或 false`);
}

/**
 * 解析 HTTP tags 查询参数（支持逗号分隔或重复键传参）。
 * @param rawValue 原始 query.tags 值。
 * @returns 归一化标签数组或 undefined。
 */
function parseHttpTagsParam(rawValue: unknown): string[] | undefined {
  if (rawValue === undefined || rawValue === '') return undefined;

  const rawItems: string[] = [];
  if (typeof rawValue === 'string') {
    for (const part of rawValue.split(',')) {
      const cleaned = part.trim();
      if (cleaned.length > 0) {
        rawItems.push(cleaned);
      }
    }
    return rawItems;
  }
  if (Array.isArray(rawValue)) {
    for (const entry of rawValue) {
      if (typeof entry !== 'string') {
        throw new Error('tags 查询参数必须全部为字符串');
      }
      const cleaned = entry.trim();
      if (cleaned.length > 0) {
        rawItems.push(cleaned);
      }
    }
    return rawItems;
  }
  throw new Error('tags 查询参数格式非法');
}

/**
 * 安全提取外部 VGR / jimumem `/v1/search` 响应体中的命中条目数组，并过 SEC-02 脱敏。
 * @param payload 外部 VGR JSON 响应对象。
 * @param defaultScope 缺省隔离域。
 * @returns 规范化后的 VGR 命中条目数组。
 */
function parseVgrSearchHits(payload: unknown, defaultScope: string): ParsedVgrHit[] {
  return jimumemClient.parseJimuMemSearchHits({
    payload,
    defaultScope,
    scrubText: scrubMemoryText,
    sanitizeMeta: sanitizeMetadataRecord,
    normalizeTags: normalizeMemoryTags,
  });
}

/**
 * 轻量记忆底座服务（Cordis Service: memory）：
 * 管理 SQLite FTS5 + Tag 精准索引记忆库、SEC-02 入出库双保险脱敏、jimumem（Rust VGR）混合检索引擎接入与无感降级。
 */
export class MemoryService extends cordis.Service {
  private readonly writeQueue = new sessionHelpers.SerialKeyQueue();         /** 按 docId 串行化写入防版本号竞态 */
  private readonly inflightControllers = new Set<AbortController>();         /** 追踪在途 jimumem 外联控制器便于停机清理 */
  private readonly defaultLimit: number;                                     /** 检索默认条数上限 */
  private readonly maxLimit: number;                                         /** 检索硬条数上限 */
  private readonly vgrTimeoutMs: number;                                     /** jimumem 请求超时毫秒数 */
  private readonly allowLanVgr: boolean;                                     /** 是否允许局域网 RFC1918 的 jimumem 服务 */
  private readonly trustedLocalServices: readonly string[];                  /** 显式配置的受信任本机/局域网服务端点白名单 */
  private readonly defaultSearchMode: jimumemClient.JimuMemSearchMode;       /** 默认 jimumem 检索档位 */
  private readonly jimumemClient: jimumemClient.JimuMemClient;               /** jimumem 协议 HTTP 客户端 */
  private readonly hasExplicitMemoryEndpoint: boolean;                       /** 启动时是否在 memory 段显式指定了端点 */
  private manuallyOverriddenEndpoint = false;                                /** 是否被运行期 API 显式覆写端点 */
  private endpointSource: jimumemClient.JimuMemEndpointSource = 'none';      /** 当前端点配置来源 */
  private vgrEndpoint: string | undefined;                                   /** 校验通过的外部 jimumem / VGR 根地址 */
  private vgrBlockedError: string | undefined;                               /** 若配置被 SEC-05 拦截则记录错误原因 */
  private vgrDegraded = false;                                               /** 最近是否因不可用/超时发生降级 */
  private vgrLastError = '';                                                 /** 最近一次脱敏后的外部降级/拦截错误摘要 */
  private vgrLastProbeAt: number | null = null;                              /** 最近一次探活完成毫秒时间戳 */
  private vgrLastSuccessAt: number | null = null;                            /** 最近一次成功通信毫秒时间戳 */
  private vgrLastProbeLatencyMs: number | null = null;                       /** 最近一次探活耗时毫秒数 */
  private vgrLastHealth: jimumemClient.JimuMemHealthDetail | null = null;    /** 最近一次 /health 详情快照 */
  private disposed = false;                                                  /** 服务是否已卸载 */

  /**
   * 构造 MemoryService：解析配置与 `programs` 托管 `jimumem` 发现、经 SEC-05 预检端点，并挂载路由与卸载钩子。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'memory');

    const cfgRecord = this.resolveInitialConfigRecord(rawConfig);
    let nestedSection: Record<string, unknown> = {};
    if (checks.isRecord(cfgRecord.jimumem)) {
      nestedSection = cfgRecord.jimumem;
    }

    let configuredDefaultLimit = DEFAULT_SEARCH_LIMIT;
    if (typeof cfgRecord.defaultLimit === 'number' && Number.isInteger(cfgRecord.defaultLimit)) {
      configuredDefaultLimit = Math.max(1, Math.min(cfgRecord.defaultLimit, MAX_SEARCH_LIMIT));
    }
    let configuredMaxLimit = MAX_SEARCH_LIMIT;
    if (typeof cfgRecord.maxLimit === 'number' && Number.isInteger(cfgRecord.maxLimit) && cfgRecord.maxLimit >= 1) {
      configuredMaxLimit = Math.min(cfgRecord.maxLimit, 500);
    }

    let configuredTimeout = DEFAULT_VGR_TIMEOUT_MS;
    const rawTimeout =
      nestedSection.timeoutMs
      ?? nestedSection.timeout_ms
      ?? cfgRecord.jimumemTimeoutMs
      ?? cfgRecord.jimumem_timeout_ms
      ?? cfgRecord.vgrTimeoutMs
      ?? cfgRecord.vgr_timeout_ms;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 10) {
      configuredTimeout = Math.floor(rawTimeout);
    }

    let configuredDefaultMode: jimumemClient.JimuMemSearchMode = 'hybrid';
    const rawDefaultMode =
      nestedSection.mode
      ?? cfgRecord.jimumemDefaultMode
      ?? cfgRecord.jimumem_default_mode;
    if (rawDefaultMode === 'fast' || rawDefaultMode === 'hybrid' || rawDefaultMode === 'graph') {
      configuredDefaultMode = rawDefaultMode;
    }

    let configuredToken = '';
    const rawToken = nestedSection.token ?? cfgRecord.jimumemToken ?? cfgRecord.jimumem_token;
    if (typeof rawToken === 'string' && rawToken.trim().length > 0) {
      configuredToken = rawToken.trim();
    }

    const programDiscovery = jimumemClient.resolveJimuMemEndpointFromPrograms(
      this.ctx.resources?.config?.programs,
    );
    const allowLanFlag =
      (nestedSection.allowLan ?? nestedSection.allow_lan ?? cfgRecord.allowLanVgr ?? cfgRecord.allow_lan_vgr)
      === true;

    this.defaultLimit = Math.min(configuredDefaultLimit, configuredMaxLimit);
    this.maxLimit = configuredMaxLimit;
    this.vgrTimeoutMs = configuredTimeout;
    this.defaultSearchMode = configuredDefaultMode;
    this.allowLanVgr = allowLanFlag || (programDiscovery?.allowLan ?? false);

    const rawTrustedList =
      nestedSection.trustedLocalServices
      ?? nestedSection.trusted_local_services
      ?? cfgRecord.trustedLocalServices
      ?? cfgRecord.trusted_local_services;
    this.trustedLocalServices = normalizeTrustedLocalServices(rawTrustedList);

    let customFetch: VgrFetchFn = (input: string, init?: RequestInit) => globalThis.fetch(input, init);
    if (typeof cfgRecord.fetchImpl === 'function') {
      customFetch = cfgRecord.fetchImpl as VgrFetchFn;
    }
    let customLookup: security.DnsLookupFn | undefined;
    if (typeof cfgRecord.lookupFn === 'function') {
      customLookup = cfgRecord.lookupFn as security.DnsLookupFn;
    }

    this.jimumemClient = new jimumemClient.JimuMemClient({
      fetchImpl: customFetch,
      lookupFn: customLookup,
      timeoutMs: this.vgrTimeoutMs,
      allowLan: this.allowLanVgr,
      trustedLocalServices: this.trustedLocalServices,
      authToken: configuredToken,
      inflightControllers: this.inflightControllers,
      isDisposed: () => this.disposed,
      scrubErrorText: scrubMemoryText,
    });

    const rawEndpoint =
      nestedSection.endpoint
      ?? cfgRecord.jimumemEndpoint
      ?? cfgRecord.jimumem_endpoint
      ?? cfgRecord.vgrEndpoint
      ?? cfgRecord.vgr_endpoint;
    let hasExplicitEndpoint = false;
    if (typeof rawEndpoint === 'string' && rawEndpoint.trim().length > 0) {
      hasExplicitEndpoint = true;
      this.endpointSource = 'config';
      this.applyStartupVgrEndpoint(rawEndpoint);
    }
    if (!hasExplicitEndpoint && programDiscovery !== undefined) {
      this.endpointSource = 'programs';
      this.applyStartupVgrEndpoint(programDiscovery.endpoint);
    }
    this.hasExplicitMemoryEndpoint = hasExplicitEndpoint;

    ctx.on('config/reloaded', (nextConfig: checks.JimuConfig) => {
      this.handleConfigReloaded(nextConfig);
    });
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 启动校验数据库 schema_version 版本（严守 `#762` Fail-Fast 铁律）并向 ctx.tools 注册 3 个记忆工具。
   */
  async init(): Promise<void> {
    await this.ctx.db.ensureSchemaVersion(
      schema.MEMORY_SCHEMA_COMPONENT,
      schema.MEMORY_SCHEMA_VERSION,
      async () => {
        await this.ctx.db.executeDdl(schema.MEMORY_LATEST_DDL);
      },
      async () => {
        const hasDocs = await this.ctx.db.tableExists(schema.memoryDocsTable.tableName);
        if (hasDocs) return true;

        const hasTags = await this.ctx.db.tableExists(schema.memoryDocTagsTable.tableName);
        if (hasTags) return true;

        if (this.ctx.db.dialect === 'sqlite') return this.ctx.db.tableExists('memory_docs_fts');

        return false;
      },
    );

    this.registerTools();
  }

  /**
   * 停机清理：标记已卸载并中止全部在途外部 jimumem / VGR 请求。
   */
  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    for (const controller of this.inflightControllers) {
      controller.abort();
    }
    this.inflightControllers.clear();
  }

  /**
   * 读取当前外挂 VGR / jimumem 的配置与 SEC-05 核验状态快照。
   * @returns VGR 状态快照对象。
   */
  getVgrStatus(): VgrStatusSnapshot {
    if (this.vgrBlockedError !== undefined) {
      return {
        enabled: true,                         /** 已配置外部地址 */
        endpoint: null,                        /** 未通过 SEC-05 故不保留外联地址 */
        state: 'blocked',                      /** 被 SEC-05 阻断 */
        lastError: this.vgrBlockedError,       /** SEC-05 拦截原因 */
        timeoutMs: this.vgrTimeoutMs,          /** 配置超时毫秒数 */
      };
    }
    if (this.vgrEndpoint === undefined) {
      return {
        enabled: false,                        /** 未启用 VGR */
        endpoint: null,                        /** 无外部地址 */
        state: 'disabled',                     /** 轻量 SQLite FTS5 模式 */
        lastError: '',                         /** 无错误 */
        timeoutMs: this.vgrTimeoutMs,          /** 默认超时毫秒数 */
      };
    }
    return {
      enabled: true,                           /** 已启用外部 VGR */
      endpoint: this.vgrEndpoint,              /** 校验通过的根地址 */
      state: 'ready',                          /** 就绪状态 */
      lastError: this.vgrLastError,            /** 最近一次脱敏告警（正常为空串） */
      timeoutMs: this.vgrTimeoutMs,            /** 配置超时毫秒数 */
    };
  }

  /**
   * 获取标准 `programs`（name: jimumem）配置范例对象与 YAML 片段，确保 100% 通过 `Checks.checkProgramsConfig`。
   * @returns jimumem 托管与外探配置范例集合。
   */
  getJimuMemProgramExample(): jimumemClient.JimuMemProgramConfigExample {
    return jimumemClient.buildJimuMemProgramConfigExample();
  }

  /**
   * 读取 `jimumem` 记忆引擎完整运行状态快照（默认触发一次有界 `/health` 实时探活，传 `{ probe: false }` 读缓存）。
   * @param input 可选探活触发开关。
   * @returns 包含在线状态、降级标记、模型/图谱详情及 `programs` 配置范例的快照。
   */
  async getJimuMemStatus(input?: {
    readonly probe?: boolean;    /** 是否实时探测远端 `/health`（默认 true） */
  }): Promise<jimumemClient.JimuMemStatusSnapshot> {
    const programExample = this.getJimuMemProgramExample();
    if (this.vgrBlockedError !== undefined) {
      return {
        name: jimumemClient.JIMUMEM_PROGRAM_NAME,
        enabled: true,
        endpoint: null,
        endpointSource: this.endpointSource,
        state: 'blocked',
        healthState: 'blocked',
        online: false,
        degraded: true,
        lastError: scrubMemoryText(this.vgrBlockedError),
        lastProbeAt: this.vgrLastProbeAt,
        lastSuccessAt: this.vgrLastSuccessAt,
        lastProbeLatencyMs: this.vgrLastProbeLatencyMs,
        timeoutMs: this.vgrTimeoutMs,
        defaultMode: this.defaultSearchMode,
        health: null,
        programExample,
      };
    }
    if (this.vgrEndpoint === undefined) {
      return {
        name: jimumemClient.JIMUMEM_PROGRAM_NAME,
        enabled: false,
        endpoint: null,
        endpointSource: 'none',
        state: 'disabled',
        healthState: 'disabled',
        online: false,
        degraded: false,
        lastError: '',
        lastProbeAt: this.vgrLastProbeAt,
        lastSuccessAt: this.vgrLastSuccessAt,
        lastProbeLatencyMs: this.vgrLastProbeLatencyMs,
        timeoutMs: this.vgrTimeoutMs,
        defaultMode: this.defaultSearchMode,
        health: null,
        programExample,
      };
    }

    if (input?.probe !== false) {
      const probeResult = await this.jimumemClient.probeHealth({
        endpoint: this.vgrEndpoint,
      });
      const probeAt = Date.now();
      this.vgrLastProbeAt = probeAt;
      this.vgrLastProbeLatencyMs = probeResult.latencyMs;
      if (probeResult.ok) {
        this.vgrDegraded = false;
        this.vgrLastError = '';
        this.vgrLastSuccessAt = probeAt;
        this.vgrLastHealth = probeResult.health;
      }
      if (!probeResult.ok) {
        this.vgrDegraded = true;
        this.vgrLastError = scrubMemoryText(probeResult.error);
      }
    }

    const isOnline = !this.vgrDegraded && (this.vgrLastSuccessAt !== null || this.vgrLastHealth !== null);
    let healthState: jimumemClient.JimuMemHealthState = 'degraded';
    if (isOnline) {
      healthState = 'online';
    }

    return {
      name: jimumemClient.JIMUMEM_PROGRAM_NAME,
      enabled: true,
      endpoint: this.vgrEndpoint,
      endpointSource: this.endpointSource,
      state: 'ready',
      healthState,
      online: isOnline,
      degraded: this.vgrDegraded,
      lastError: this.vgrLastError,
      lastProbeAt: this.vgrLastProbeAt,
      lastSuccessAt: this.vgrLastSuccessAt,
      lastProbeLatencyMs: this.vgrLastProbeLatencyMs,
      timeoutMs: this.vgrTimeoutMs,
      defaultMode: this.defaultSearchMode,
      health: this.vgrLastHealth,
      programExample,
    };
  }

  /**
   * 运行期显式设置或清空外部 jimumem / VGR 根地址（强制过 SEC-05 外链校验，非法 URL 直接抛错）。
   * @param endpoint 新的根地址，传入 undefined 或空串清空外挂。
   * @returns 更新后的状态快照。
   */
  setVgrEndpoint(endpoint: string | undefined): VgrStatusSnapshot {
    this.manuallyOverriddenEndpoint = true;
    this.vgrDegraded = false;
    this.vgrLastError = '';
    this.vgrLastHealth = null;
    this.vgrLastSuccessAt = null;
    this.vgrLastProbeAt = null;
    this.vgrLastProbeLatencyMs = null;

    if (endpoint === undefined || endpoint.trim().length === 0) {
      this.vgrEndpoint = undefined;
      this.vgrBlockedError = undefined;
      this.endpointSource = 'none';
      return this.getVgrStatus();
    }

    const validated = normalizeAndValidateVgrUrl(endpoint, {
      allowLan: this.allowLanVgr,
      trustedLocalServices: this.trustedLocalServices,
    });
    this.vgrEndpoint = validated;
    this.vgrBlockedError = undefined;
    this.endpointSource = 'override';
    return this.getVgrStatus();
  }

  /**
   * 运行期显式设置或清空 `jimumem` 服务根地址（`#783` 命名等价入口，强制过 SEC-05 校验）。
   * @param input 含可选 endpoint 的单对象或字符串地址。
   * @returns 更新后的 VGR/jimumem 状态快照。
   */
  setJimuMemEndpoint(
    input?: { readonly endpoint?: string } | string,
  ): VgrStatusSnapshot {
    if (typeof input === 'string' || input === undefined) return this.setVgrEndpoint(input);

    return this.setVgrEndpoint(input.endpoint);
  }

  /**
   * 幂等写入或按 docId 覆写升版一条记忆文档（单对象入参 `#783`），强制执行 SEC-02 敏感信息脱敏。
   * @param input 记忆写入载荷（docId 可选，content 必填）。
   * @returns 落库并脱敏后的完整文档及 created/vgrSynced 标志。
   */
  async put(input: MemoryPutInput): Promise<MemoryPutResult> {
    if (typeof input.content !== 'string' || input.content.trim().length === 0) {
      throw new Error('memory：content 不能为空');
    }

    let resolvedDocId = `mem_${crypto.randomUUID()}`;
    if (input.docId !== undefined) {
      resolvedDocId = validateKeyField(input.docId, 'docId');
    }

    let resolvedScope = 'global';
    if (input.scope !== undefined) {
      resolvedScope = validateKeyField(input.scope, 'scope');
    }

    let rawTitle = '';
    if (input.title !== undefined) {
      if (typeof input.title !== 'string') {
        throw new Error('memory：title 必须为字符串');
      }
      rawTitle = input.title.trim();
    }

    let rawSource = '';
    if (input.source !== undefined) {
      if (typeof input.source !== 'string') {
        throw new Error('memory：source 必须为字符串');
      }
      rawSource = input.source.trim();
    }

    const cleanTags = normalizeMemoryTags(input.tags);
    const cleanTitle = scrubMemoryText(rawTitle);
    const cleanContent = scrubMemoryText(input.content);
    const cleanSource = scrubMemoryText(rawSource);
    const cleanMetadata = sanitizeMetadataRecord(input.metadata ?? input.meta);

    const tagsJson = JSON.stringify(cleanTags);
    const metadataJson = JSON.stringify(cleanMetadata);

    const persisted = await this.writeQueue.run(resolvedDocId, async () => {
      return this.ctx.db.transaction(async (tx) => {
        const existing = await tx.findOne(schema.memoryDocsTable, { docId: resolvedDocId });
        const now = Date.now();
        let nextVersion = 1;
        let createdAt = now;
        let isCreated = true;

        if (existing !== undefined) {
          nextVersion = existing.version + 1;
          createdAt = existing.createdAt;
          isCreated = false;
        }

        const nextRow: MemoryDocRow = {
          docId: resolvedDocId,        /** 记忆文档主键 */
          scope: resolvedScope,        /** 隔离域 */
          title: cleanTitle,           /** 脱敏后标题 */
          content: cleanContent,       /** 脱敏后正文 */
          tags: tagsJson,              /** 标签 JSON 数组 */
          source: cleanSource,         /** 脱敏后来源 */
          status: 'active',            /** 写入/覆写激活状态 */
          version: nextVersion,        /** 递增版本号 */
          metadata: metadataJson,      /** 脱敏后元数据 JSON */
          invalidatedReason: null,     /** 清空历史失效原因 */
          createdAt,                   /** 首次创建毫秒时间戳 */
          updatedAt: now,              /** 本次更新毫秒时间戳 */
          invalidatedAt: null,         /** 清空历史失效时间戳 */
        };

        await tx.upsert(
          schema.memoryDocsTable,
          nextRow,
          'docId',
          [
            'scope',
            'title',
            'content',
            'tags',
            'source',
            'status',
            'version',
            'metadata',
            'invalidatedReason',
            'updatedAt',
            'invalidatedAt',
          ],
        );

        await tx.execute('DELETE FROM `memory_doc_tags` WHERE `doc_id` = ?', [resolvedDocId]);
        for (const tag of cleanTags) {
          await tx.insert(schema.memoryDocTagsTable, {
            docId: resolvedDocId,    /** 关联文档主键 */
            tag,                     /** 归一化标签 */
            scope: resolvedScope,    /** 隔离域 */
            updatedAt: now,          /** 写入时间戳 */
          });
        }

        if (this.ctx.db.dialect === 'sqlite') {
          await tx.execute('DELETE FROM `memory_docs_fts` WHERE `doc_id` = ?', [resolvedDocId]);
          const titleTokens = tokenizeForFtsIndex(cleanTitle);
          const contentTokens = tokenizeForFtsIndex(cleanContent);
          const tagsTokens = tokenizeForFtsIndex(cleanTags.join(' '));
          await tx.execute(
            'INSERT INTO `memory_docs_fts` (`doc_id`, `title_tokens`, `content_tokens`, `tags_tokens`) '
              + 'VALUES (?, ?, ?, ?)',
            [resolvedDocId, titleTokens, contentTokens, tagsTokens],
          );
        }

        return {
          document: toMemoryDocumentFromRow(nextRow),    /** 标准化脱敏文档对象 */
          created: isCreated,                            /** 是否为首次新建标志 */
        };
      });
    });

    //M 若已配置外部 VGR 端点，则同步推送；超时或失败仅打告警绝不抛错。
    const vgrSynced = await this.trySyncVgrPut(persisted.document);
    return {
      ...persisted.document,
      created: persisted.created,
      vgrSynced,
    };
  }

  /**
   * 按 docId 读取单条记忆文档（单对象入参 `#783`）。
   * @param input 查询主键及是否包含失效文档选项。
   * @returns 脱敏后的记忆文档，不存在或过滤后返回 undefined。
   */
  async get(input: MemoryGetInput): Promise<MemoryDocument | undefined> {
    const cleanDocId = validateKeyField(input.docId, 'docId');
    const row = await this.ctx.db.findOne(schema.memoryDocsTable, { docId: cleanDocId });
    if (row === undefined) return undefined;
    if (input.includeInvalidated === false && row.status === 'invalidated') return undefined;

    return toMemoryDocumentFromRow(row);
  }

  /**
   * 按 docId 逻辑失效一条记忆（软删除：记录 reason 与 invalidatedAt，默认 search 不再返回）。
   * @param input 目标 docId 与失效原因。
   * @returns 软删除结果状态及更新后文档快照。
   */
  async invalidate(input: MemoryInvalidateInput): Promise<MemoryInvalidateResult> {
    const cleanDocId = validateKeyField(input.docId, 'docId');
    let cleanReason = '';
    if (input.reason !== undefined) {
      if (typeof input.reason !== 'string') {
        throw new Error('memory：reason 必须为字符串');
      }
      cleanReason = scrubMemoryText(input.reason.trim());
    }

    const updatedDoc = await this.writeQueue.run(cleanDocId, async () => {
      return this.ctx.db.transaction(async (tx) => {
        const existing = await tx.findOne(schema.memoryDocsTable, { docId: cleanDocId });
        if (existing === undefined) return undefined;

        const now = Date.now();
        const nextRow: MemoryDocRow = {
          ...existing,
          status: 'invalidated',                               /** 置为逻辑失效状态 */
          invalidatedReason: cleanReason || null,              /** 记录脱敏后的失效原因 */
          invalidatedAt: now,                                  /** 记录失效毫秒时间戳 */
          updatedAt: now,                                      /** 更新最近修改时间戳 */
        };
        await tx.updateWhere(
          schema.memoryDocsTable,
          {
            status: 'invalidated',
            invalidatedReason: nextRow.invalidatedReason,
            invalidatedAt: now,
            updatedAt: now,
          },
          { docId: cleanDocId },
        );
        return toMemoryDocumentFromRow(nextRow);
      });
    });

    if (updatedDoc === undefined) {
      return {
        ok: false,                  /** 目标文档不存在 */
        docId: cleanDocId,          /** 请求的文档主键 */
        found: false,               /** 未找到标志 */
        status: null,               /** 无状态 */
        invalidatedReason: null,    /** 无原因 */
        invalidatedAt: null,        /** 无时间戳 */
      };
    }

    await this.trySyncVgrInvalidate(cleanDocId, cleanReason);
    return {
      ok: true,                                           /** 逻辑失效操作成功 */
      docId: cleanDocId,                                  /** 目标文档主键 */
      found: true,                                        /** 文档存在标志 */
      status: updatedDoc.status,                          /** 更新后状态（invalidated） */
      invalidatedReason: updatedDoc.invalidatedReason,    /** 记录的失效原因 */
      invalidatedAt: updatedDoc.invalidatedAt,            /** 失效毫秒时间戳 */
      document: updatedDoc,                               /** 失效后文档完整快照 */
    };
  }

  /**
   * 混合检索记忆库（单对象入参 `#783`）：
   * 支持中英文 SQLite FTS5 + Tag 精准索引，可选叠加 VGR 多跳检索并在不可用/超时时无感降级。
   * @param input 检索条件对象。
   * @returns 含 engine/degraded 标记与脱敏命中条目的检索结果。
   */
  async search(input: MemorySearchInput): Promise<MemorySearchResult> {
    let cleanQuery = '';
    if (input.query !== undefined) {
      if (typeof input.query !== 'string') {
        throw new Error('memory：query 必须为字符串');
      }
      cleanQuery = input.query.trim();
    }

    let cleanScope: string | undefined;
    if (input.scope !== undefined) {
      cleanScope = validateKeyField(input.scope, 'scope');
    }

    let requestedMode: jimumemClient.JimuMemSearchMode = this.defaultSearchMode;
    if (input.mode !== undefined) {
      requestedMode = jimumemClient.normalizeJimuMemSearchMode(input.mode);
    }

    const cleanTags = normalizeMemoryTags(input.tags);
    const includeInvalidated = input.includeInvalidated === true;
    const limit = normalizeBoundedInt(input.limit, 'limit', this.defaultLimit, this.maxLimit);
    const hops = normalizeBoundedInt(input.hops, 'hops', 1, MAX_VGR_HOPS);

    //G 若调用方显式指定单次 vgrEndpoint，则入口立即执行 SEC-05 校验，非法地址直接拒收。
    let overrideVgrEndpoint: string | undefined;
    if (input.vgrEndpoint !== undefined) {
      overrideVgrEndpoint = normalizeAndValidateVgrUrl(input.vgrEndpoint, {
        allowLan: this.allowLanVgr,
        trustedLocalServices: this.trustedLocalServices,
      });
    }

    //M 1. 先执行本地 SQLite FTS5 + Tag 精准索引检索（始终兜底保底可用）。
    const localHits = await this.searchLocalDocs({
      query: cleanQuery,
      scope: cleanScope,
      tags: cleanTags,
      includeInvalidated,
      limit,
    });

    //M 2. 判断是否需要尝试外挂 jimumem / VGR 多跳检索。
    if (input.useVgr === false) {
      return {
        ok: true,                   /** 检索成功 */
        engine: 'fts5',             /** 仅使用本地 FTS5 引擎 */
        degraded: false,            /** 未发生降级 */
        modeRequested: requestedMode,
        modeActual: 'fts5',
        total: localHits.length,    /** 命中条数 */
        items: localHits,           /** 命中结果集 */
      };
    }

    const activeEndpoint = overrideVgrEndpoint ?? this.vgrEndpoint;
    if (activeEndpoint === undefined) {
      //G 配置阶段因 SEC-05 被阻断或调用方显式要求 useVgr=true 但未配置端点时，无感降级并返回告警。
      if (this.vgrBlockedError !== undefined || input.useVgr === true) {
        let warningMsg = 'jimumem / VGR endpoint 未配置，已自动降级为 SQLite FTS5';
        if (this.vgrBlockedError !== undefined) {
          warningMsg = this.vgrBlockedError;
        }
        return {
          ok: true,
          engine: 'fts5',
          degraded: true,
          warning: warningMsg,
          degradedReason: warningMsg,
          modeRequested: requestedMode,
          modeActual: 'fts5',
          total: localHits.length,
          items: localHits,
        };
      }
      return {
        ok: true,
        engine: 'fts5',
        degraded: false,
        modeRequested: requestedMode,
        modeActual: 'fts5',
        total: localHits.length,
        items: localHits,
      };
    }

    //M 3. 尝试叠加 jimumem / VGR 多跳检索；超时、网络错误或异常响应一律零报错降级为本地结果。
    try {
      const vgrResponse = await this.queryVgrSearch(activeEndpoint, {
        query: cleanQuery,
        scope: cleanScope,
        tags: cleanTags,
        includeInvalidated,
        hops,
        limit,
        mode: requestedMode,
      });
      if (overrideVgrEndpoint === undefined) {
        this.vgrDegraded = false;
        this.vgrLastError = '';
        this.vgrLastSuccessAt = Date.now();
      }

      const mergedHits = await this.mergeVgrAndLocalHits(
        vgrResponse.hits,
        localHits,
        cleanScope,
        cleanTags,
        includeInvalidated,
        limit,
      );
      const modeActual = vgrResponse.meta.modeActual ?? requestedMode;
      const resultPayload: MemorySearchResult = {
        ok: true,
        engine: 'vgr+fts5',
        degraded: false,
        modeRequested: requestedMode,
        modeActual,
        total: mergedHits.length,
        items: mergedHits,
      };
      if (vgrResponse.meta.warnings.length > 0) {
        return {
          ...resultPayload,
          jimumemWarnings: vgrResponse.meta.warnings,
        };
      }
      return resultPayload;
    } catch (error: unknown) {
      const reason = scrubMemoryText(sessionHelpers.getErrorSummary(error));
      if (overrideVgrEndpoint === undefined) {
        this.vgrDegraded = true;
        this.vgrLastError = reason;
      }
      const warning = `jimumem / VGR 检索不可用，已无感降级为 SQLite FTS5：${reason}`;
      console.warn(`[降级告警:memory] ${warning}`);
      return {
        ok: true,
        engine: 'fts5',
        degraded: true,
        warning,
        degradedReason: reason,
        modeRequested: requestedMode,
        modeActual: 'fts5',
        total: localHits.length,
        items: localHits,
      };
    }
  }

  /**
   * 挂载受 SEC-01/SEC-02 `requireBossAdmin` 保护的五条记忆与 `jimumem` 状态 REST 路由。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 0. GET /api/memory/jimumem/status：读取 jimumem 进程/HTTP 健康状态与 programs 配置范例（受 SEC-01/SEC-02 保护）。
    app.get('/api/memory/jimumem/status', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));

      const rawQuery = (req.query ?? {}) as Record<string, unknown>;
      let shouldProbe: boolean;
      try {
        shouldProbe = parseHttpBooleanParam(rawQuery.probe, 'probe', true);
      } catch (error: unknown) {
        await reply.code(400).send({ ok: false, error: sessionHelpers.getErrorSummary(error) });
        return;
      }

      const statusSnapshot = await this.getJimuMemStatus({ probe: shouldProbe });
      await reply.code(200).send({
        ok: true,
        ...statusSnapshot,
      });
    });

    //M 1. GET /api/memory/search：按关键词/scope/tags 检索记忆（受 SEC-01/SEC-02 保护）。
    app.get('/api/memory/search', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));

      const rawQuery = (req.query ?? {}) as Record<string, unknown>;
      let searchInput: MemorySearchInput;
      try {
        searchInput = this.parseHttpSearchQuery(rawQuery);
      } catch (error: unknown) {
        await reply.code(400).send({ ok: false, error: sessionHelpers.getErrorSummary(error) });
        return;
      }

      const result = await this.search(searchInput);
      await reply.code(200).send(result);
    });

    //M 2. GET /api/memory/:docId：按主键读取单条记忆（兼容 %2F 编码路径键，受 SEC-01/SEC-02 保护）。
    app.get<{ Params: { docId: string } }>('/api/memory/:docId', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));

      const rawDocId = req.params.docId.trim();
      if (rawDocId.length === 0) {
        await reply.code(400).send({ ok: false, error: 'docId 不能为空' });
        return;
      }

      const rawQuery = (req.query ?? {}) as Record<string, unknown>;
      let includeInvalidated: boolean;
      try {
        includeInvalidated = parseHttpBooleanParam(rawQuery.includeInvalidated, 'includeInvalidated', true);
      } catch (error: unknown) {
        await reply.code(400).send({ ok: false, error: sessionHelpers.getErrorSummary(error) });
        return;
      }

      const doc = await this.get({ docId: rawDocId, includeInvalidated });
      if (doc === undefined) {
        await reply.code(404).send({ ok: false, error: 'memory_doc_not_found' });
        return;
      }

      await reply.code(200).send({
        ok: true,    /** 查询成功标志 */
        doc,         /** 脱敏后的记忆文档 */
      });
    });

    //M 3. POST /api/memory/put：幂等写入或覆写升版记忆（受 SEC-01/SEC-02 保护）。
    app.post('/api/memory/put', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));

      if (!checks.isRecord(req.body)) {
        await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
        return;
      }

      const body = req.body;
      if (typeof body.content !== 'string' || body.content.trim().length === 0) {
        await reply.code(400).send({ ok: false, error: '缺少非空字段 content' });
        return;
      }

      try {
        const putInput = this.parseHttpPutBody(body);
        const result = await this.put(putInput);
        await reply.code(200).send({
          ok: true,                       /** 写入成功标志 */
          created: result.created,        /** 是否新建 */
          vgrSynced: result.vgrSynced,    /** 是否已同步 VGR */
          doc: result,                    /** 落库并脱敏后的完整文档 */
        });
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        await reply.code(400).send({ ok: false, error: sessionHelpers.getErrorSummary(error) });
      }
    });

    //M 4. POST /api/memory/invalidate：逻辑失效记忆文档（受 SEC-01/SEC-02 保护）。
    app.post('/api/memory/invalidate', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));

      if (!checks.isRecord(req.body)) {
        await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
        return;
      }

      const body = req.body;
      if (typeof body.docId !== 'string' || body.docId.trim().length === 0) {
        await reply.code(400).send({ ok: false, error: '缺少非空字段 docId' });
        return;
      }

      let reason: string | undefined;
      if (body.reason !== undefined) {
        if (typeof body.reason !== 'string') {
          await reply.code(400).send({ ok: false, error: '字段 reason 必须为字符串' });
          return;
        }
        reason = body.reason;
      }

      try {
        const result = await this.invalidate({ docId: body.docId, reason });
        if (!result.found) {
          await reply.code(404).send({ ok: false, error: 'memory_doc_not_found', docId: result.docId });
          return;
        }
        await reply.code(200).send({
          ok: true,                                       /** 失效成功标志 */
          docId: result.docId,                            /** 文档主键 */
          status: result.status,                          /** 失效状态 */
          invalidatedReason: result.invalidatedReason,    /** 脱敏失效原因 */
          invalidatedAt: result.invalidatedAt,            /** 失效时间戳 */
          doc: result.document,                           /** 更新后文档快照 */
        });
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        await reply.code(400).send({ ok: false, error: sessionHelpers.getErrorSummary(error) });
      }
    });
  }

  /**
   * 响应 `config/reloaded` 热重载通知：当未手工覆写或插件显式硬绑定时，同步刷新 `jimumem` 端点发现结果。
   * @param nextConfig 最新校验通过的全局配置快照。
   */
  private handleConfigReloaded(nextConfig: checks.JimuConfig): void {
    if (this.manuallyOverriddenEndpoint || this.hasExplicitMemoryEndpoint) return;

    const rawMemory = nextConfig.raw?.memory;
    let reloadedEndpoint: unknown;
    if (checks.isRecord(rawMemory)) {
      let nested: Record<string, unknown> = {};
      if (checks.isRecord(rawMemory.jimumem)) {
        nested = rawMemory.jimumem;
      }
      reloadedEndpoint =
        nested.endpoint
        ?? rawMemory.jimumemEndpoint
        ?? rawMemory.jimumem_endpoint
        ?? rawMemory.vgrEndpoint
        ?? rawMemory.vgr_endpoint;
    }

    if (typeof reloadedEndpoint === 'string' && reloadedEndpoint.trim().length > 0) {
      this.endpointSource = 'config';
      this.applyStartupVgrEndpoint(reloadedEndpoint);
      return;
    }

    const fromPrograms = jimumemClient.resolveJimuMemEndpointFromPrograms(nextConfig.programs);
    if (fromPrograms !== undefined) {
      this.endpointSource = 'programs';
      this.applyStartupVgrEndpoint(fromPrograms.endpoint);
      return;
    }

    this.vgrEndpoint = undefined;
    this.vgrBlockedError = undefined;
    this.endpointSource = 'none';
  }

  /**
   * 合并插件传入配置与 config.yaml 的 memory 段配置。
   * @param rawConfig 插件挂载入参。
   * @returns 归一化后的配置记录对象。
   */
  private resolveInitialConfigRecord(rawConfig: unknown): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    const yamlMemorySection = this.ctx.resources?.config?.raw?.memory;
    if (checks.isRecord(yamlMemorySection)) {
      for (const [key, entry] of Object.entries(yamlMemorySection)) {
        merged[key] = entry;
      }
    }
    if (checks.isRecord(rawConfig)) {
      for (const [key, entry] of Object.entries(rawConfig)) {
        merged[key] = entry;
      }
    }
    return merged;
  }

  /**
   * 启动阶段校验配置中的 VGR / jimumem 地址：合规即启用，命中 SEC-05 时隔离记录并优雅降级，绝不阻断启动。
   * @param rawEndpoint 配置的外部地址。
   */
  private applyStartupVgrEndpoint(rawEndpoint: string): void {
    try {
      this.vgrEndpoint = normalizeAndValidateVgrUrl(rawEndpoint, {
        allowLan: this.allowLanVgr,
        trustedLocalServices: this.trustedLocalServices,
      });
      this.vgrBlockedError = undefined;
      this.vgrDegraded = false;
      this.vgrLastError = '';
    } catch (error: unknown) {
      const reason = scrubMemoryText(sessionHelpers.getErrorSummary(error));
      this.vgrEndpoint = undefined;
      this.vgrBlockedError = reason;
      this.vgrDegraded = true;
      this.vgrLastError = reason;
      console.warn(`[降级告警:memory] 外部 jimumem / VGR 配置未通过 SEC-05 校验，已降级为 SQLite FTS5：${reason}`);
    }
  }

  /**
   * 解析 HTTP GET /api/memory/search 的查询参数。
   * @param rawQuery Fastify req.query 对象。
   * @returns 校验通过的 MemorySearchInput。
   */
  private parseHttpSearchQuery(rawQuery: Record<string, unknown>): MemorySearchInput {
    let queryText: string | undefined;
    if (typeof rawQuery.query === 'string') {
      queryText = rawQuery.query;
    }
    if (queryText === undefined && typeof rawQuery.q === 'string') {
      queryText = rawQuery.q;
    }

    let scope: string | undefined;
    if (rawQuery.scope !== undefined && rawQuery.scope !== '') {
      if (typeof rawQuery.scope !== 'string') {
        throw new Error('scope 必须为字符串');
      }
      scope = rawQuery.scope;
    }

    let mode: jimumemClient.JimuMemSearchMode | undefined;
    if (rawQuery.mode !== undefined && rawQuery.mode !== '') {
      if (typeof rawQuery.mode !== 'string') {
        throw new Error('mode 必须为字符串');
      }
      mode = jimumemClient.normalizeJimuMemSearchMode(rawQuery.mode.trim());
    }

    const tags = parseHttpTagsParam(rawQuery.tags);
    const includeInvalidated = parseHttpBooleanParam(rawQuery.includeInvalidated, 'includeInvalidated', false);

    let useVgr: boolean | undefined;
    if (rawQuery.useVgr !== undefined && rawQuery.useVgr !== '') {
      useVgr = parseHttpBooleanParam(rawQuery.useVgr, 'useVgr', true);
    }

    let limit: number | undefined;
    if (rawQuery.limit !== undefined && rawQuery.limit !== '') {
      if (typeof rawQuery.limit !== 'string' || !POSITIVE_INT_RE.test(rawQuery.limit.trim())) {
        throw new Error('limit 必须为正整数');
      }
      limit = Number(rawQuery.limit.trim());
    }

    let hops: number | undefined;
    if (rawQuery.hops !== undefined && rawQuery.hops !== '') {
      if (typeof rawQuery.hops !== 'string' || !POSITIVE_INT_RE.test(rawQuery.hops.trim())) {
        throw new Error('hops 必须为正整数');
      }
      hops = Number(rawQuery.hops.trim());
    }

    return {
      query: queryText,
      scope,
      tags,
      includeInvalidated,
      limit,
      hops,
      mode,
      useVgr,
    };
  }

  /**
   * 解析并校验 HTTP POST /api/memory/put 请求体。
   * @param body JSON 请求体对象。
   * @returns 校验通过的 MemoryPutInput。
   */
  private parseHttpPutBody(body: Record<string, unknown>): MemoryPutInput {
    let docId: string | undefined;
    if (body.docId !== undefined) {
      if (typeof body.docId !== 'string') {
        throw new Error('字段 docId 必须为字符串');
      }
      docId = body.docId;
    }

    let scope: string | undefined;
    if (body.scope !== undefined) {
      if (typeof body.scope !== 'string') {
        throw new Error('字段 scope 必须为字符串');
      }
      scope = body.scope;
    }

    let title: string | undefined;
    if (body.title !== undefined) {
      if (typeof body.title !== 'string') {
        throw new Error('字段 title 必须为字符串');
      }
      title = body.title;
    }

    let source: string | undefined;
    if (body.source !== undefined) {
      if (typeof body.source !== 'string') {
        throw new Error('字段 source 必须为字符串');
      }
      source = body.source;
    }

    let tags: string[] | undefined;
    if (body.tags !== undefined) {
      tags = normalizeMemoryTags(body.tags);
    }

    const rawMetadata = body.metadata ?? body.meta;
    let metadata: Record<string, unknown> | undefined;
    if (rawMetadata !== undefined) {
      if (!checks.isRecord(rawMetadata)) {
        throw new Error('字段 metadata 必须为 JSON 对象');
      }
      metadata = rawMetadata;
    }

    return {
      docId,
      scope,
      title,
      content: body.content as string,
      tags,
      source,
      metadata,
    };
  }

  /**
   * 构造针对 memory_docs 表的公共 WHERE 过滤条件（scope / status / tags 精准交集）。
   * @param scope 可选隔离域过滤。
   * @param tags 归一化标签过滤列表。
   * @param includeInvalidated 是否包含已失效文档。
   * @returns WHERE 条件 SQL 片段列表与位置参数列表。
   */
  private buildDocFilterClauses(
    scope: string | undefined,
    tags: readonly string[],
    includeInvalidated: boolean,
  ): { conditions: string[]; params: unknown[] } {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (!includeInvalidated) {
      conditions.push("d.`status` = 'active'");
    }
    if (scope !== undefined) {
      conditions.push('d.`scope` = ?');
      params.push(scope);
    }
    if (tags.length > 0) {
      const placeholders = tags.map(() => '?').join(', ');
      conditions.push(
        'd.`doc_id` IN ('
          + `SELECT t.\`doc_id\` FROM \`memory_doc_tags\` AS t WHERE t.\`tag\` IN (${placeholders}) `
          + 'GROUP BY t.`doc_id` HAVING COUNT(DISTINCT t.`tag`) = ?)',
      );
      for (const tag of tags) {
        params.push(tag);
      }
      params.push(tags.length);
    }

    return { conditions, params };
  }

  /**
   * 在本地数据库执行 FTS5 全文检索（含 Tag 精准过滤与安全 LIKE 子串兜底）。
   * @param options 本地检索参数。
   * @returns 按相关度降序排列的脱敏命中条目列表。
   */
  private async searchLocalDocs(options: {
    readonly query: string;                  /** 检索关键词（可为空） */
    readonly scope: string | undefined;      /** 隔离域过滤 */
    readonly tags: readonly string[];        /** 标签交集过滤 */
    readonly includeInvalidated: boolean;    /** 是否包含已失效文档 */
    readonly limit: number;                  /** 条数上限 */
  }): Promise<MemorySearchHit[]> {
    const baseFilter = this.buildDocFilterClauses(options.scope, options.tags, options.includeInvalidated);

    //M 1. 无 query 时直接按过滤条件倒序浏览最新记忆。
    if (options.query.length === 0) {
      let whereSql = '';
      if (baseFilter.conditions.length > 0) {
        whereSql = ` WHERE ${baseFilter.conditions.join(' AND ')}`;
      }
      const sqlText = [
        'SELECT d.`doc_id`, d.`scope`, d.`title`, d.`content`, d.`tags`, d.`source`,',
        '  d.`status`, d.`version`, d.`metadata`, d.`invalidated_reason`,',
        '  d.`created_at`, d.`updated_at`, d.`invalidated_at`',
        'FROM `memory_docs` AS d',
        whereSql,
        'ORDER BY d.`updated_at` DESC LIMIT ?',
      ].join(' ');
      const rows = await this.ctx.db.query<FtsQueryRow>(sqlText, [...baseFilter.params, options.limit]);
      return rows.map((row) => ({
        ...toMemoryDocumentFromSqlRow(row),
        score: 1,
        matchSource: 'fts5',
      }));
    }

    const hits: MemorySearchHit[] = [];
    const seenDocIds = new Set<string>();

    //M 2. SQLite 方言优先走 FTS5 unicode61 全文检索引擎 + BM25 排序。
    if (this.ctx.db.dialect === 'sqlite') {
      const ftsExpr = buildFtsMatchExpression(options.query);
      if (ftsExpr.length > 0) {
        const allConditions = ['memory_docs_fts MATCH ?', ...baseFilter.conditions];
        const sqlText = [
          'SELECT d.`doc_id`, d.`scope`, d.`title`, d.`content`, d.`tags`, d.`source`,',
          '  d.`status`, d.`version`, d.`metadata`, d.`invalidated_reason`,',
          '  d.`created_at`, d.`updated_at`, d.`invalidated_at`,',
          '  bm25(memory_docs_fts) AS bm25_rank',
          'FROM `memory_docs_fts`',
          'JOIN `memory_docs` AS d ON d.`doc_id` = `memory_docs_fts`.`doc_id`',
          `WHERE ${allConditions.join(' AND ')}`,
          'ORDER BY bm25_rank ASC, d.`updated_at` DESC LIMIT ?',
        ].join(' ');
        const ftsRows = await this.ctx.db.query<FtsQueryRow>(sqlText, [
          ftsExpr,
          ...baseFilter.params,
          options.limit,
        ]);
        for (const row of ftsRows) {
          const doc = toMemoryDocumentFromSqlRow(row);
          seenDocIds.add(doc.docId);
          const rawRank = Number(row.bm25_rank ?? 0);
          const score = Number((1 + Math.max(0, -rawRank)).toFixed(6));
          hits.push({
            ...doc,
            score,
            matchSource: 'fts5',
          });
        }
      }
    }

    //M 3. MySQL 方言或 FTS5 未填满时（例如英文前缀子串或特殊符号查询），使用安全参数化 LIKE 补全检索。
    if (hits.length < options.limit) {
      const likeHits = await this.searchBySafeLike(
        options.query,
        baseFilter.conditions,
        baseFilter.params,
        options.limit,
      );
      for (const likeHit of likeHits) {
        if (hits.length >= options.limit) {
          break;
        }
        if (seenDocIds.has(likeHit.docId)) {
          continue;
        }
        seenDocIds.add(likeHit.docId);
        hits.push(likeHit);
      }
    }

    return hits;
  }

  /**
   * 执行参数化转义 LIKE 安全检索（支持部分英文词缀与非 SQLite 方言兜底）。
   * @param query 检索词。
   * @param baseConditions 基础 WHERE 条件列表。
   * @param baseParams 基础条件绑定参数。
   * @param limit 条数上限。
   * @returns 命中的脱敏记忆列表。
   */
  private async searchBySafeLike(
    query: string,
    baseConditions: readonly string[],
    baseParams: readonly unknown[],
    limit: number,
  ): Promise<MemorySearchHit[]> {
    const terms = query
      .split(/\s+/u)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .slice(0, 8);
    if (terms.length === 0) return [];

    const conditions = [...baseConditions];
    const params = [...baseParams];
    for (const term of terms) {
      const pattern = `%${escapeSqlLikeTerm(term.toLowerCase())}%`;
      conditions.push(
        "(LOWER(d.`title`) LIKE ? ESCAPE '\\' OR LOWER(d.`content`) LIKE ? ESCAPE '\\' "
          + "OR LOWER(d.`tags`) LIKE ? ESCAPE '\\' OR LOWER(d.`doc_id`) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const sqlText = [
      'SELECT d.`doc_id`, d.`scope`, d.`title`, d.`content`, d.`tags`, d.`source`,',
      '  d.`status`, d.`version`, d.`metadata`, d.`invalidated_reason`,',
      '  d.`created_at`, d.`updated_at`, d.`invalidated_at`',
      'FROM `memory_docs` AS d',
      `WHERE ${conditions.join(' AND ')}`,
      'ORDER BY d.`updated_at` DESC LIMIT ?',
    ].join(' ');
    const rows = await this.ctx.db.query<FtsQueryRow>(sqlText, [...params, limit]);
    return rows.map((row) => ({
      ...toMemoryDocumentFromSqlRow(row),
      score: 0.5,
      matchSource: 'like',
    }));
  }

  /**
   * 尝试将新写入或升版的脱敏记忆文档同步至外部 jimumem / VGR；任何失败仅打告警，绝不抛出异常。
   * @param doc 已脱敏的记忆文档。
   * @returns 同步成功返回 true，未配置或降级返回 false。
   */
  private async trySyncVgrPut(doc: MemoryDocument): Promise<boolean> {
    if (this.vgrEndpoint === undefined) return false;

    try {
      await this.jimumemClient.ingestDocs({
        endpoint: this.vgrEndpoint,
        docs: [
          {
            docId: doc.docId,
            scope: doc.scope,
            title: doc.title,
            content: doc.content,
            tags: doc.tags,
            source: doc.source,
            version: doc.version,
            metadata: doc.metadata,
            updatedAt: doc.updatedAt,
          },
        ],
      });
      this.vgrDegraded = false;
      this.vgrLastError = '';
      this.vgrLastSuccessAt = Date.now();
      return true;
    } catch (error: unknown) {
      const reason = scrubMemoryText(sessionHelpers.getErrorSummary(error));
      this.vgrDegraded = true;
      this.vgrLastError = reason;
      console.warn(`[降级告警:memory] jimumem / VGR 同步 docId=${doc.docId} 失败，已保留本地落库：${reason}`);
      return false;
    }
  }

  /**
   * 尝试通知外部 jimumem / VGR 摘除已逻辑失效的记忆；失败仅打告警绝不抛错。
   * @param docId 文档主键。
   * @param reason 失效原因。
   */
  private async trySyncVgrInvalidate(docId: string, reason: string): Promise<void> {
    if (this.vgrEndpoint === undefined) return;

    try {
      await this.jimumemClient.removeDoc({
        endpoint: this.vgrEndpoint,
        docId,
        reason,
      });
      this.vgrDegraded = false;
      this.vgrLastError = '';
      this.vgrLastSuccessAt = Date.now();
    } catch (error: unknown) {
      const errDetail = scrubMemoryText(sessionHelpers.getErrorSummary(error));
      this.vgrDegraded = true;
      this.vgrLastError = errDetail;
      console.warn(`[降级告警:memory] jimumem / VGR 失效通知 docId=${docId} 失败，已忽略：${errDetail}`);
    }
  }

  /**
   * 调用外部 jimumem / VGR `/v1/search` 执行快速/混合/多跳图谱检索。
   * @param endpoint jimumem 根地址。
   * @param params 检索条件与模式档位。
   * @returns 解析并脱敏后的命中列表及引擎实际执行模式元信息。
   */
  private async queryVgrSearch(
    endpoint: string,
    params: {
      readonly query: string;                            /** 检索关键词 */
      readonly scope: string | undefined;                /** 隔离域 */
      readonly tags: readonly string[];                  /** 标签列表 */
      readonly includeInvalidated: boolean;              /** 是否含失效文档 */
      readonly hops: number;                             /** 图谱推理跳数 */
      readonly limit: number;                            /** 条数上限 */
      readonly mode: jimumemClient.JimuMemSearchMode;    /** 期望检索档位 */
    },
  ): Promise<{
    readonly hits: ParsedVgrHit[];                           /** 命中列表 */
    readonly meta: jimumemClient.ParsedJimuMemSearchMeta;    /** 引擎实际模式与告警元数据 */
  }> {
    const payload = await this.jimumemClient.search({
      endpoint,
      query: params.query,
      scope: params.scope,
      tags: params.tags,
      includeInvalidated: params.includeInvalidated,
      hops: params.hops,
      limit: params.limit,
      mode: params.mode,
    });
    const hits = parseVgrSearchHits(payload, params.scope ?? 'global');
    const meta = jimumemClient.parseJimuMemSearchMeta({
      payload,
      scrubText: scrubMemoryText,
    });
    return { hits, meta };
  }

  /**
   * 合并外部 VGR 命中与本地 SQLite FTS5 命中，严格校核本地失效状态、scope 隔离与 tags 过滤。
   * @param vgrHits 外部 VGR 返回的命中列表。
   * @param localHits 本地 SQLite FTS5 命中列表。
   * @param scopeFilter 隔离域过滤条件。
   * @param tagsFilter 标签交集过滤条件。
   * @param includeInvalidated 是否包含已失效文档。
   * @param limit 条数上限。
   * @returns 去重合并并按相关度排序后的最终命中列表。
   */
  private async mergeVgrAndLocalHits(
    vgrHits: readonly ParsedVgrHit[],
    localHits: readonly MemorySearchHit[],
    scopeFilter: string | undefined,
    tagsFilter: readonly string[],
    includeInvalidated: boolean,
    limit: number,
  ): Promise<MemorySearchHit[]> {
    const mergedMap = new Map<string, MemorySearchHit>();

    for (const vgrHit of vgrHits) {
      const localDoc = await this.get({ docId: vgrHit.docId, includeInvalidated: true });
      if (localDoc !== undefined) {
        if (!includeInvalidated && localDoc.status === 'invalidated') {
          continue;
        }
        if (scopeFilter !== undefined && localDoc.scope !== scopeFilter) {
          continue;
        }
        if (tagsFilter.length > 0 && !tagsFilter.every((reqTag) => localDoc.tags.includes(reqTag))) {
          continue;
        }
        mergedMap.set(vgrHit.docId, {
          ...localDoc,
          score: vgrHit.score,
          matchSource: 'vgr',
          hopsUsed: vgrHit.hopsUsed,
          graphRelations: vgrHit.graphRelations,
        });
        continue;
      }

      if (!includeInvalidated && vgrHit.status === 'invalidated') {
        continue;
      }
      if (scopeFilter !== undefined && vgrHit.scope !== scopeFilter) {
        continue;
      }
      if (tagsFilter.length > 0 && !tagsFilter.every((reqTag) => vgrHit.tags.includes(reqTag))) {
        continue;
      }

      const now = Date.now();
      mergedMap.set(vgrHit.docId, {
        docId: vgrHit.docId,
        scope: vgrHit.scope,
        title: vgrHit.title,
        content: vgrHit.content,
        tags: vgrHit.tags,
        source: vgrHit.source,
        status: vgrHit.status,
        version: 1,
        metadata: vgrHit.metadata,
        invalidatedReason: null,
        createdAt: now,
        updatedAt: now,
        invalidatedAt: null,
        score: vgrHit.score,
        matchSource: 'vgr',
        hopsUsed: vgrHit.hopsUsed,
        graphRelations: vgrHit.graphRelations,
      });
    }

    for (const localHit of localHits) {
      if (mergedMap.has(localHit.docId)) {
        continue;
      }
      mergedMap.set(localHit.docId, localHit);
    }

    const sorted = [...mergedMap.values()].sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;

      return right.updatedAt - left.updatedAt;
    });
    return sorted.slice(0, limit);
  }

  /**
   * 向 ctx.tools 注册 3 个受控记忆 AI 工具（memory_put / memory_search / memory_invalidate）。
   */
  private registerTools(): void {
    this.ctx.tools.register({
      name: 'memory_put',
      description: '写入或按 docId 覆写更新一条记忆文档（自动执行 SEC-02 敏感信息脱敏）',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: '可选显式归档键（如 proj/jimubots/arch-v2）' },
          scope: { type: 'string', description: '隔离域（如 global / workspace:<name> / bot:<id>）' },
          title: { type: 'string', description: '可选记忆标题' },
          content: { type: 'string', description: '记忆正文内容（必填）' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签数组' },
          source: { type: 'string', description: '可选来源标识' },
          metadata: { type: 'object', description: '可选结构化元数据对象' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      requiredParams: ['content'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 memory_put 工具调用，入库前强制过 SEC-02 脱敏，并拦截非主人 guest 写入。 */
      run: async (args, session) => {
        const turnPolicy = readMemoryTurnPolicy(session);
        if (turnPolicy !== undefined && turnPolicy.role === 'guest') {
          throw new security.SecurityError('SEC-01', 403, '非主人访客轮次禁止写入长期记忆');
        }
        if (typeof args.content !== 'string') {
          throw new Error('参数 content 必须为字符串');
        }

        let docId: string | undefined;
        if (typeof args.docId === 'string' && args.docId.trim().length > 0) {
          docId = args.docId;
        }
        let scope: string | undefined;
        if (typeof args.scope === 'string' && args.scope.trim().length > 0) {
          scope = args.scope;
        }
        let title: string | undefined;
        if (typeof args.title === 'string') {
          title = args.title;
        }
        let source = `session:${session.row.id}`;
        if (typeof args.source === 'string' && args.source.trim().length > 0) {
          source = args.source;
        }

        let tags: string[] | undefined;
        if (args.tags !== undefined) {
          tags = normalizeMemoryTags(args.tags);
        }

        let metadata: Record<string, unknown> | undefined;
        if (args.metadata !== undefined) {
          if (!checks.isRecord(args.metadata)) {
            throw new Error('参数 metadata 必须为对象');
          }
          metadata = args.metadata;
        }

        const result = await this.put({
          docId,
          scope,
          title,
          content: args.content,
          tags,
          source,
          metadata,
        });
        return JSON.stringify(result);
      },
    });

    this.ctx.tools.register({
      name: 'memory_search',
      description: '检索长期记忆文档（支持中英文关键词、scope 隔离、tags 过滤与 jimumem 三模式切换）',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词（可选；省略时按条件浏览）' },
          scope: { type: 'string', description: '可选隔离域精确过滤' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选标签交集过滤' },
          includeInvalidated: { type: 'boolean', description: '是否包含已失效记忆（默认 false）' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_LIMIT, description: '返回条数上限' },
          hops: { type: 'integer', minimum: 1, maximum: MAX_VGR_HOPS, description: '可选 VGR 多跳跳数' },
          mode: {
            type: 'string',
            enum: ['fast', 'hybrid', 'graph'],
            description: '可选 jimumem 检索档位（fast/hybrid/graph）',
          },
        },
        additionalProperties: false,
      },
      requiredParams: [],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 memory_search 工具调用（受 TurnPolicy memoryScopes 强制约束，禁止 guest 越权全局搜索）。 */
      run: async (args, session) => {
        const turnPolicy = readMemoryTurnPolicy(session);
        let query: string | undefined;
        if (args.query !== undefined) {
          if (typeof args.query !== 'string') {
            throw new Error('参数 query 必须为字符串');
          }
          query = args.query;
        }

        let scope: string | undefined;
        if (args.scope !== undefined) {
          if (typeof args.scope !== 'string') {
            throw new Error('参数 scope 必须为字符串');
          }
          if (args.scope.trim().length > 0) {
            scope = args.scope.trim();
          }
        }

        if (turnPolicy !== undefined) {
          const allowedScopes = turnPolicy.memoryScopes ?? [];
          if (allowedScopes.length > 0) {
            if (scope === undefined || !allowedScopes.includes(scope)) {
              scope = allowedScopes[0];
            }
          }
          if (allowedScopes.length === 0 && (turnPolicy.role === 'guest' || !turnPolicy.privateContext)) {
            throw new security.SecurityError('SEC-01', 403, '当前隔离轮次未授权记忆检索作用域，禁止全局搜索');
          }
        }

        let tags: string[] | undefined;
        if (args.tags !== undefined) {
          tags = normalizeMemoryTags(args.tags);
        }

        let includeInvalidated = false;
        if (args.includeInvalidated !== undefined) {
          if (typeof args.includeInvalidated !== 'boolean') {
            throw new Error('参数 includeInvalidated 必须为布尔值');
          }
          includeInvalidated = args.includeInvalidated;
        }

        let limit: number | undefined;
        if (args.limit !== undefined) {
          if (typeof args.limit !== 'number') {
            throw new Error('参数 limit 必须为整数');
          }
          limit = args.limit;
        }

        let hops: number | undefined;
        if (args.hops !== undefined) {
          if (typeof args.hops !== 'number') {
            throw new Error('参数 hops 必须为整数');
          }
          hops = args.hops;
        }

        let mode: jimumemClient.JimuMemSearchMode | undefined;
        if (args.mode !== undefined) {
          if (typeof args.mode !== 'string') {
            throw new Error('参数 mode 必须为字符串');
          }
          mode = jimumemClient.normalizeJimuMemSearchMode(args.mode);
        }

        const result = await this.search({
          query,
          scope,
          tags,
          includeInvalidated,
          limit,
          hops,
          mode,
        });
        return JSON.stringify(result);
      },
    });

    this.ctx.tools.register({
      name: 'memory_invalidate',
      description: '按 docId 逻辑失效一条过期或错误的记忆（软删除并保留原因）',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: '待失效的记忆文档主键' },
          reason: { type: 'string', description: '失效或替代原因说明' },
        },
        required: ['docId'],
        additionalProperties: false,
      },
      requiredParams: ['docId'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 memory_invalidate 工具调用（严禁非主人 guest 删除或失效主人记忆）。 */
      run: async (args, session) => {
        const turnPolicy = readMemoryTurnPolicy(session);
        if (turnPolicy !== undefined && turnPolicy.role === 'guest') {
          throw new security.SecurityError('SEC-01', 403, '非主人访客轮次禁止失效或删除长期记忆');
        }
        if (typeof args.docId !== 'string' || args.docId.trim().length === 0) {
          throw new Error('参数 docId 必须为非空字符串');
        }

        let reason: string | undefined;
        if (args.reason !== undefined) {
          if (typeof args.reason !== 'string') {
            throw new Error('参数 reason 必须为字符串');
          }
          reason = args.reason;
        }

        const result = await this.invalidate({
          docId: args.docId,
          reason,
        });
        if (!result.found) {
          throw new Error(`未找到记忆文档：${result.docId}`);
        }
        return JSON.stringify(result);
      },
    });
  }
}

/**
 * 从会话扩展元数据安全读取单轮 `TurnPolicy` 隔离策略（用于非主人/非受信群记忆权限与 scope 强制约束）。
 * @param session 当前工具调用所属会话实例。
 * @returns 校验通过的 `TurnPolicy` 对象或 undefined。
 */
function readMemoryTurnPolicy(session: Session): TurnPolicy | undefined {
  const raw = session.getMeta<unknown>('turnPolicy');
  if (!checks.isRecord(raw)) return undefined;
  if (raw.role !== 'owner' && raw.role !== 'guest') return undefined;
  if (typeof raw.privateContext !== 'boolean') return undefined;

  let memoryScopes: string[] | undefined;
  if (Array.isArray(raw.memoryScopes)) {
    memoryScopes = [];
    for (const entry of raw.memoryScopes) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        memoryScopes.push(entry.trim());
      }
    }
  }
  return {
    role: raw.role,
    privateContext: raw.privateContext,
    ...(memoryScopes !== undefined && { memoryScopes }),
  };
}

/**
 * 挂载 memory 插件并异步完成 `#762` schema_version 校验与受控 AI 工具注册。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  const service = new MemoryService(ctx, rawConfig);
  await service.init();
}
