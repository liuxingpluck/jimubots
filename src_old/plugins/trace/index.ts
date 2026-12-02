/**
 * 全量事件轨迹与快照去重观测插件（Cordis Service: trace）：
 * 1. 旁听 Cordis `internal/dispatch`（自动过滤 `trace/*` 与 `internal/*` 防递归）及显式 `trace/record` 自定义快照事件；
 * 2. 分配全局单调递增整数 `seq` 对齐顺序，逐会话比对提取关键运行变量变化 `changedKeys`；
 * 3. 完整快照按 SHA-256 去重存入 `context_blobs` 降容 95%，全部落库与返回数据强制过 `SEC-02` 脱敏；
 * 4. 严守 `src7 v1.3.7` 旁听铁律：异常仅打简洁告警日志，绝不向主业务抛出异常；
 * 5. 挂载受 `SEC-01` `requireVerified` 保护的只读 HTTP 路由供聊天页右侧面板消费。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { AnsweredRequest, ChatRequest, Session, SessionMessage } from '../../Sessions.ts';
import type { ToolDone, ToolGate } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { PluginContract } from '../Contract.ts';
import * as archSnapshot from './ArchSnapshot.ts';
import * as schema from './Schema.ts';
import type { ContextBlobRow, TraceEventRow } from './Schema.ts';
import * as stackSpansMod from './StackSpans.ts';

export {
  ARCH_REDACTED_VALUE,
  ArchSnapshotCollector,
  isArchSensitiveKey,
  readPersistedHistoryFile,
  redactArchString,
  redactArchValue,
  redactCliArgv,
} from './ArchSnapshot.ts';
export type {
  ArchChainId,
  ArchNodeLiveValue,
  ArchPluginMountState,
  ArchPluginSummary,
  ArchRuntimeBase,
  ArchSnapshotRecord,
  ArchSnapshotsPayload,
  PluginContractSnapshot,
} from './ArchSnapshot.ts';

export {
  contextBlobs,
  contextBlobsMysql,
  contextBlobsTable,
  TRACE_LATEST_DDL,
  TRACE_SCHEMA_COMPONENT,
  TRACE_SCHEMA_VERSION,
  traceEvents,
  traceEventsMysql,
  traceEventsTable,
} from './Schema.ts';
export type { ContextBlobRow, TraceEventRow } from './Schema.ts';

/** 插件唯一标识名称。 */
export const name = 'trace';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖 resources 与 db 持久化底座）。 */
export const inject = ['resources', 'db'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L2',
    summary: '全量内外事件 seq 轨迹录制、SHA-256 快照去重、脱敏观测与架构快照插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['bots', 'webApi'],
    coreServices: ['resources', 'sessions'],
  },
  reads: {
    configKeys: ['config.raw.trace', 'config.db.file', 'plugins[trace].recordMode'],
    envVars: [],
    tables: ['trace_events', 'context_blobs', 'sessions'],
    events: ['config/reloaded', 'http/register', 'ready', 'internal/dispatch', 'trace/record', 'stackdoc/collect'],
  },
  writes: {
    tables: ['trace_events', 'context_blobs'],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: ['trace'],
  },
  exits: {
    routes: [
      'GET /api/sessions/:id/trace',
      'DELETE /api/sessions/:id/trace',
      'GET /api/trace/events',
      'GET /api/trace/stats',
      'POST /api/trace/prune',
      'GET /api/trace/blobs/:hash',
      'GET /api/arch/snapshots',
    ],
    tools: [],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 标记 disposed 停止新轨迹落库；HTTP 路由与 ready 架构快照采集需重启生效。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    trace: TraceService;  /** 全量事件轨迹与快照去重观测服务 */
  }
  interface Events {
    'trace/record'(payload: TraceRecordPayload): void;  /** 自定义快照与上下文装配记录事件 */
  }
}

/** 查询单次轨迹默认条数上限。 */
const DEFAULT_TRACE_LIMIT = 200;

/** 查询单次轨迹硬上限条数。 */
const MAX_TRACE_LIMIT = 1000;

/** 内存中保留最近会话变量快照的 LRU 上限（防长跑内存无限增长）。 */
const MAX_CACHED_SESSIONS = 2000;

/** 事件轨迹默认录制模式（生产默认按需录制，根治数据库膨胀）。 */
const DEFAULT_TRACE_RECORD_MODE: TraceRecordMode = 'on_demand';

/** 脱敏归一化最大递归深度。 */
const MAX_SANITIZE_DEPTH = 12;

/** 提取普通事件顶层标量字段时的最大字符串长度。 */
const MAX_SCALAR_FACT_LEN = 240;

/** 校验十六进制哈希格式正则（用于 GET /api/trace/blobs/:hash 参数守卫）。 */
const VALID_BLOB_HASH = /^[a-f0-9]{16,128}$/iu;

/** 校验非负整数查询参数正则。 */
const NON_NEGATIVE_INT_TEXT = /^\d+$/u;

/** 一天对应的毫秒数常量（用于按天清理历史轨迹）。 */
const MS_PER_DAY = 86_400_000;

/** `olderThanDays` 允许的最大保留天数上限（100 年，防止超大数值乘以毫秒溢出为 NaN/Infinity）。 */
const MAX_PRUNE_OLDER_THAN_DAYS = 36_500;

/** 跳过自身路径以定位实际触发事件调用点。 */
const TRACE_SKIP_DIRS = ['plugins/trace/', 'node_modules/'];

/** 匹配行内 Bearer 鉴权凭证文本的正则。 */
const BEARER_SECRET_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配明文文本或 YAML/KV 串中常见敏感键值赋值的正则（保留键名，掩码值）。 */
const INLINE_KV_SECRET_RE = new RegExp(
  '(["\']?(?:password_scrypt|password_sha256|password|passwd|passphrase|api_key|apikey|api_keys|'
    + 'app_secret|access_token|refresh_token|verification_token|encrypt_key|client_secret|private_key|'
    + 'secret|token|authorization)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/** 事件轨迹录制模式（on_demand 按需录制 / all 全量录制）。 */
export type TraceRecordMode = 'on_demand' | 'all';

/** 事件轨迹查询排序方向（asc 按 seq 升序 / desc 按 seq 倒序最新在顶）。 */
export type TraceSortOrder = 'asc' | 'desc';

/** trace 插件可选配置项（支持在 config.yaml plugins[].config 或顶层 trace 段声明）。 */
export interface TracePluginConfig {
  readonly recordMode?: TraceRecordMode;     /** 事件轨迹录制模式（camelCase） */
  readonly record_mode?: TraceRecordMode;    /** 事件轨迹录制模式（snake_case） */
  readonly mode?: TraceRecordMode;           /** 兼容别名：事件轨迹录制模式 */
}

/** 自定义 `trace/record` 事件及 `recordEvent` 服务的单对象入参契约（`#783`）。 */
export interface TraceRecordPayload {
  readonly sessionId?: string;                   /** 关联会话唯一 ID（全局事件可省略） */
  readonly eventName: string;                    /** 事件名称（如 context-fit/assemble） */
  readonly kind: string;                         /** 事件分类标识（如 dispatch / context-fit / snapshot） */
  readonly source: string;                       /** 事件来源模块、文件或函数标识 */
  readonly facts?: Record<string, unknown>;      /** 提取出的关键运行变量字典 */
  readonly snapshot?: unknown;                   /** 完整原始快照载荷（将脱敏并按 SHA-256 去重落库） */
}

/** 查询单场会话事件轨迹的单对象入参（`#783`）。 */
export interface QuerySessionTraceInput {
  readonly sessionId: string;         /** 目标会话唯一 ID */
  readonly afterSeq?: number;         /** 增量游标：仅返回 seq > afterSeq 的记录 */
  readonly beforeSeq?: number;        /** 向前翻页游标：仅返回 seq < beforeSeq 的更早记录 */
  readonly limit?: number;            /** 最大返回条数（默认 200，上限 1000） */
  readonly onlyKeyVars?: boolean;     /** 为 true 时仅返回发生关键变量变化（changedKeys 非空）的事件 */
  readonly order?: TraceSortOrder;    /** 排序方向（默认 asc；传 desc 最新事件排最前） */
}

/** 通用事件轨迹查询的单对象入参（`#783`，支持可选 sessionId 与升/倒序排列）。 */
export interface QueryTraceEventsInput {
  readonly sessionId?: string;        /** 可选目标会话唯一 ID（传入时严格隔离过滤） */
  readonly afterSeq?: number;         /** 增量游标：仅返回 seq > afterSeq 的记录 */
  readonly beforeSeq?: number;        /** 向前翻页游标：仅返回 seq < beforeSeq 的更早记录 */
  readonly limit?: number;            /** 最大返回条数（默认 200，上限 1000） */
  readonly onlyKeyVars?: boolean;     /** 为 true 时仅返回发生关键变量变化（changedKeys 非空）的事件 */
  readonly order?: TraceSortOrder;    /** 排序方向（默认 asc；传 desc 最新事件排最前） */
}

/** 事件轨迹分页查询结构化返回（含是否有更早/更多记录及最小序号游标）。 */
export interface TraceEventsPageResult {
  readonly events: readonly TraceEventItem[];    /** 当前批次脱敏事件轨迹列表 */
  readonly hasMore: boolean;                     /** 是否仍有更多未返回的连续记录 */
  readonly oldestSeq: number | null;             /** 本批次返回的最早事件 seq（为空时为 null） */
}

/** 事件轨迹与快照去重表存储统计快照。 */
export interface TraceStorageStats {
  readonly eventCount: number;             /** trace_events 表总事件行数 */
  readonly sessionCount: number;           /** 含轨迹事件的不同会话数量 */
  readonly blobCount: number;              /** context_blobs 表快照块总数 */
  readonly orphanBlobCount: number;        /** 无任何 trace_events 引用的孤儿快照块数 */
  readonly blobBytes: number;              /** context_blobs 表总字节数 */
  readonly recordMode: TraceRecordMode;    /** 当前生效的轨迹录制模式 */
  readonly dbFileBytes: number | null;     /** SQLite 主库文件字节大小（不可读或非文件库为 null） */
  readonly walFileBytes: number | null;    /** SQLite WAL 文件字节大小（不存在或不可读为 null） */
}

/** 管理员执行事件轨迹瘦身与孤儿快照回收的单对象入参（`#783`）。 */
export interface PruneTraceStorageInput {
  readonly olderThanDays?: number;    /** 按天删除早于指定天数的历史轨迹（非负有限数） */
  readonly clearAll?: boolean;        /** 为 true 时清空全部 trace_events 记录 */
  readonly compactWal?: boolean;      /** 事务提交后是否安全执行 WAL 日志截断整理 */
}

/** 管理员执行事件轨迹瘦身与孤儿快照回收的结果对象。 */
export interface PruneTraceStorageResult {
  readonly deletedEvents: number;            /** 实际删除的 trace_events 记录条数 */
  readonly deletedOrphanBlobs: number;       /** 实际回收的孤儿 context_blobs 快照块数 */
  readonly walCompacted: boolean;            /** 是否成功执行 WAL checkpoint 收敛 */
  readonly statsAfter: TraceStorageStats;    /** 清理完成后的最新存储统计快照 */
}

/** 按会话管理临时调试轮次的引用计数入参（`#783`）。 */
export interface SessionDebugTurnInput {
  readonly sessionId: string;    /** 目标会话唯一 ID */
}

/** 同步单会话持久调试录制状态的入参（`#783`）。 */
export interface SetSessionTraceEnabledInput {
  readonly sessionId: string;    /** 目标会话唯一 ID */
  readonly enabled: boolean;     /** 是否持久开启调试录制 */
}

/** 清空单会话事件轨迹的单对象入参（`#783`）。 */
export interface ClearSessionTraceInput {
  readonly sessionId: string;    /** 目标会话唯一 ID */
}

/** 清空单会话事件轨迹的结果对象。 */
export interface ClearSessionTraceResult {
  readonly deletedCount: number;    /** 实际删除的 trace_events 记录条数 */
}

/** 按内容哈希读取去重快照的单对象入参（`#783`）。 */
export interface GetSnapshotBlobInput {
  readonly hash: string;  /** 快照内容 SHA-256 哈希主键 */
}

/** 对外返回的脱敏结构化事件轨迹条目。 */
export interface TraceEventItem {
  readonly seq: number;                          /** 全局单调递增事件序号 */
  readonly sessionId: string | null;             /** 关联会话 ID（无关联会话为 null） */
  readonly eventName: string;                    /** 事件名称 */
  readonly kind: string;                         /** 事件分类标识 */
  readonly source: string;                       /** 事件来源位置或模块 */
  readonly facts: Record<string, unknown>;       /** 已脱敏的关键运行变量字典 */
  readonly changedKeys: readonly string[];       /** 相比同会话历史发生变化的变量键名列表 */
  readonly blobHash: string | null;              /** 关联去重快照哈希（无快照为 null） */
  readonly createdAt: number;                    /** 事件入库毫秒时间戳 */
}

/** 对外返回的脱敏去重快照内容记录。 */
export interface TraceBlobRecord {
  readonly hash: string;         /** 快照内容 SHA-256 哈希主键 */
  readonly content: string;      /** 已过 SEC-02 脱敏的快照完整文本 */
  readonly byteLen: number;      /** 快照文本 UTF-8 字节长度 */
  readonly createdAt: number;    /** 首次存入毫秒时间戳 */
}

/** 内部解析出的事件萃取结构体。 */
interface ExtractedDispatchInfo {
  readonly sessionId: string | undefined;      /** 提取出的关联会话 ID */
  readonly facts: Record<string, unknown>;     /** 提取出的关键运行变量 */
  readonly snapshot: unknown;                  /** 待去重存储的快照载荷 */
}

/**
 * 清洗文本串中可能出现的内联密钥赋值与 Bearer 凭证（如 `api_key=sk-...`、`Bearer xyz`）。
 * @param rawText 待脱敏文本。
 * @returns 已脱敏文本。
 */
function maskPlainSecretText(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  let scrubbed = rawText.replace(BEARER_SECRET_RE, '$1 ***');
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
      //G 值本身为 JSON 对象/数组起头符号或 Bearer/Basic 认证前缀时不做误伤，密钥已由结构化与 Bearer 规则脱敏。
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}***`;
    },
  );
  return scrubbed;
}

/**
 * 若文本本身是 JSON 对象或数组串，先按结构化对象过 `SEC-02` 脱敏后再序列化，否则执行内联文本脱敏。
 * @param rawText 待清洗文本。
 * @returns 经 SEC-02 脱敏后的文本。
 */
function maskSecretText(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const masked = sanitizeTraceValue(parsed);
      return canonicalJsonStringify(masked);
    } catch {
      //G 非法 JSON 文本继续走常规文本密钥正则脱敏。
    }
  }
  return maskPlainSecretText(rawText);
}

/**
 * 将任意运行时对象安全归一化为无环、无原型污染键的可序列化 JSON 结构（阻断循环引用与函数泄漏）。
 * @param value 任意待序列化值。
 * @param seen 循环引用检测集合。
 * @param depth 当前递归深度。
 * @returns 安全的纯 JSON 兼容值。
 */
function normalizeSafeJsonValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value;

  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;

    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'symbol' || typeof value === 'function') return `[${typeof value}]`;
  if (depth >= MAX_SANITIZE_DEPTH) return '[MaxDepth]';

  if (value instanceof Error) {
    return {
      name: value.name,          /** 异常类型名称 */
      message: value.message,    /** 异常摘要文本 */
    };
  }
  if (value instanceof AbortSignal) return `[AbortSignal aborted=${String(value.aborted)}]`;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return '[Unsupported]';

  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeSafeJsonValue(item, seen, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined || typeof entry === 'function') {
        continue;
      }
      out[key] = normalizeSafeJsonValue(entry, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * 递归清洗脱敏后结构中的字符串叶子节点，消除文本内夹带的密钥。
 * @param value 已经过 security.maskSecretKeys 处理的值。
 * @returns 双重脱敏后的安全值。
 */
function scrubMaskedStrings(value: unknown): unknown {
  if (typeof value === 'string') return maskSecretText(value);
  if (Array.isArray(value)) return value.map((item) => scrubMaskedStrings(item));
  if (value === null || typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = scrubMaskedStrings(entry);
  }
  return out;
}

/**
 * 对任意快照或变量值执行完整 SEC-02 脱敏：先隔离循环引用，再过 `security.maskSecretKeys`，再清洗内联文本密钥。
 * @param value 原始载荷或变量对象。
 * @returns 严格脱敏后的深拷贝值。
 */
export function sanitizeTraceValue(value: unknown): unknown {
  const safeNormalized = normalizeSafeJsonValue(value, new WeakSet<object>(), 0);
  const keyMasked = security.maskSecretKeys(safeNormalized);
  return scrubMaskedStrings(keyMasked);
}

/**
 * 稳定按字典序排列对象键的确定性 JSON 序列化（保证同内容快照与同值变量生成完全一致的哈希与对比结果）。
 * @param value 已脱敏的 JSON 兼容值。
 * @returns 确定性 JSON 字符串。
 */
function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';

  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJsonStringify(item));
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of sortedKeys) {
    const entry = record[key];
    if (entry === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entry)}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * 计算输入字符串的 SHA-256 十六进制摘要（用于 context_blobs 内容寻址去重）。
 * @param text 脱敏序列化后的快照字符串。
 * @returns 64 位小写十六进制 SHA-256 字符串。
 */
function computeSha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 将已脱敏的原始快照载荷编码为唯一正文文本并计算其内容哈希与 UTF-8 字节长度。
 * @param snapshot 原始快照对象或字符串。
 * @returns 标准化正文、SHA-256 哈希与字节数。
 */
function serializeSnapshotForBlob(snapshot: unknown): {
  readonly content: string;    /** 经 SEC-02 脱敏的快照完整文本 */
  readonly hash: string;       /** SHA-256 内容寻址主键 */
  readonly byteLen: number;    /** UTF-8 字节长度 */
} {
  const sanitized = sanitizeTraceValue(snapshot);
  let content = '';
  if (typeof sanitized === 'string') {
    content = sanitized;
  }
  if (typeof sanitized !== 'string') {
    content = canonicalJsonStringify(sanitized);
  }
  const hash = computeSha256Hex(content);
  const byteLen = Buffer.byteLength(content, 'utf8');
  return { content, hash, byteLen };
}

/**
 * 解析当前调用栈并定位触发事件派发的首个业务代码位置（跳过 node_modules 与 trace 插件自身）。
 * @returns 相对仓库根的 `file:line` 字符串，无法识别时返回 `'unknown'`。
 */
function getTraceCallSite(): string {
  const stack = new Error().stack ?? '';
  for (const rawFrame of stack.split('\n')) {
    const match = /^\s*at (?:.*\()?(.+?):(\d+):\d+\)?$/u.exec(rawFrame);
    if (match === null) {
      continue;
    }

    const filePath = (match[1] ?? '').replaceAll('\\', '/');
    if (filePath.length === 0) {
      continue;
    }
    if (TRACE_SKIP_DIRS.some((skipPart) => filePath.includes(skipPart))) {
      continue;
    }

    const rel = path.relative(process.cwd(), filePath).replaceAll('\\', '/');
    return `${rel}:${match[2] ?? '0'}`;
  }
  return 'unknown';
}

/**
 * 判定未知值是否为 JimuBots Session 实例或其兼容结构。
 * @param candidate 待检测对象。
 * @returns 拥有有效 `row.id` 时返回 Session 视图，否则返回 undefined。
 */
function asSessionLike(candidate: unknown): Session | undefined {
  if (!checks.isRecord(candidate)) return undefined;

  const row = candidate.row;
  if (!checks.isRecord(row) || typeof row.id !== 'string' || row.id.trim().length === 0) {
    return undefined;
  }

  return candidate as unknown as Session;
}

/**
 * 判断事件参数中携带的 Session 实例是否在 metadata 中显式开启了 `traceEnabled`。
 * @param args Cordis 事件原始参数列表。
 * @returns 任一 Session 参数显式声明 `traceEnabled === true` 时返回 true。
 */
function hasTraceEnabledMetaInArgs(args: readonly unknown[]): boolean {
  for (const arg of args) {
    const directSession = asSessionLike(arg);
    if (directSession !== undefined && directSession.row.meta?.traceEnabled === true) return true;

    if (!checks.isRecord(arg)) {
      continue;
    }

    const nestedSession = asSessionLike(arg.session);
    if (nestedSession !== undefined && nestedSession.row.meta?.traceEnabled === true) return true;
  }
  return false;
}

/**
 * 解析 `trace` 插件生效的录制模式（优先级：插件局部配置 -> 顶层 `trace` 配置 -> 默认 `'on_demand'`）。
 * @param rawPluginConfig 传给 `apply(ctx, config)` 的插件配置对象。
 * @param rawRootConfig 可选的根配置 `config.yaml` 原始对象。
 * @returns 校验通过的 `TraceRecordMode`。
 */
function resolveTraceRecordMode(rawPluginConfig: unknown, rawRootConfig?: Record<string, unknown>): TraceRecordMode {
  let rawModeValue: unknown;
  if (checks.isRecord(rawPluginConfig)) {
    rawModeValue = rawPluginConfig.recordMode ?? rawPluginConfig.record_mode ?? rawPluginConfig.mode;
  }
  if (rawModeValue === undefined && checks.isRecord(rawRootConfig) && checks.isRecord(rawRootConfig.trace)) {
    const rootTrace = rawRootConfig.trace;
    rawModeValue = rootTrace.recordMode ?? rootTrace.record_mode ?? rootTrace.mode;
  }
  if (rawModeValue === undefined || rawModeValue === null || rawModeValue === '') {
    return DEFAULT_TRACE_RECORD_MODE;
  }
  if (typeof rawModeValue !== 'string') {
    throw new Error('trace：配置项 recordMode 必须为 on_demand 或 all');
  }

  const normalized = rawModeValue.trim().toLowerCase();
  if (normalized === 'on_demand' || normalized === 'all') return normalized;

  throw new Error(`trace：不支持的录制模式 recordMode=${rawModeValue}（仅允许 on_demand 或 all）`);
}

/**
 * 从普通事件参数对象中安全提炼紧凑的顶层标量变量用于 `facts` 变化对比。
 * @param record 事件首个参数记录对象。
 * @returns 精简后的标量事实键值对。
 */
function extractFlatScalarFacts(record: Record<string, unknown>): Record<string, unknown> {
  const facts: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (checks.RESERVED_PROTO_KEYS.has(key)) {
      continue;
    }
    if (typeof entry === 'boolean' || typeof entry === 'number') {
      if (typeof entry === 'number' && !Number.isFinite(entry)) {
        continue;
      }
      facts[key] = entry;
      continue;
    }
    if (typeof entry === 'string') {
      if (entry.length > MAX_SCALAR_FACT_LEN) {
        facts[key] = `${entry.slice(0, MAX_SCALAR_FACT_LEN)}...`;
        continue;
      }
      facts[key] = entry;
    }
  }
  return facts;
}

/**
 * 从事件参数数组中尽最大可能提取关联的 `sessionId`。
 * @param args Cordis 事件原始参数列表。
 * @returns 关联会话 ID，无关联返回 undefined。
 */
function extractSessionIdFromArgs(args: readonly unknown[]): string | undefined {
  for (const arg of args) {
    const directSession = asSessionLike(arg);
    if (directSession !== undefined) return directSession.row.id;

    if (!checks.isRecord(arg)) {
      continue;
    }

    const nestedSession = asSessionLike(arg.session);
    if (nestedSession !== undefined) return nestedSession.row.id;

    if (typeof arg.sessionId === 'string' && arg.sessionId.trim().length > 0) {
      return arg.sessionId.trim();
    }
    if (typeof arg.session === 'string' && arg.session.trim().length > 0) return arg.session.trim();
  }
  return undefined;
}

/**
 * 按事件名精细萃取结构化关键变量 `facts` 与去重快照载荷 `snapshot`（不含易漂移毫秒时间戳）。
 * @param mode Cordis 派发模式（emit / serial 等）。
 * @param event 事件名称。
 * @param args 事件参数列表。
 * @returns 萃取后的会话 ID、关键变量与快照对象。
 */
function extractDispatchEvent(mode: string, event: string, args: readonly unknown[]): ExtractedDispatchInfo {
  const firstArg = args[0];
  const sessionId = extractSessionIdFromArgs(args);

  if (event === 'session/before-model' && checks.isRecord(firstArg)) {
    const req = firstArg as unknown as ChatRequest;
    const ses = asSessionLike(req.session);
    return {
      sessionId,
      facts: {
        sessionKind: ses?.row.kind ?? 'unknown',
        model: req.model,
        step: ses?.row.steps ?? 0,
        state: ses?.row.state ?? 'unknown',
        systemCount: req.system.length,
        toolCount: req.tools.length,
        messageCount: req.messages.length,
      },
      snapshot: {
        kind: 'before-model',
        mode,
        model: req.model,
        system: [...req.system],
        tools: req.tools.map((tool) => tool.name),
        messages: req.messages,
      },
    };
  }

  if (event === 'session/after-model' && checks.isRecord(firstArg)) {
    const req = firstArg as unknown as AnsweredRequest;
    const ses = asSessionLike(req.session);
    return {
      sessionId,
      facts: {
        sessionKind: ses?.row.kind ?? 'unknown',
        model: req.model,
        step: ses?.row.steps ?? 0,
        state: ses?.row.state ?? 'unknown',
        systemCount: req.system.length,
        toolCount: req.tools.length,
        messageCount: req.messages.length,
        answerTextLen: req.answer.text.length,
        toolCalls: req.answer.toolCalls.map((call) => call.name),
      },
      snapshot: {
        kind: 'after-model',
        mode,
        model: req.model,
        system: [...req.system],
        tools: req.tools.map((tool) => tool.name),
        messages: req.messages,
        answer: req.answer,
      },
    };
  }

  if (event === 'session/before-tool' && checks.isRecord(firstArg)) {
    const gate = firstArg as unknown as ToolGate;
    const ses = asSessionLike(gate.session);
    return {
      sessionId,
      facts: {
        sessionKind: ses?.row.kind ?? 'unknown',
        model: ses?.row.model ?? '',
        step: ses?.row.steps ?? 0,
        toolName: gate.call.name,
        toolCallId: gate.call.id,
      },
      snapshot: {
        kind: 'before-tool',
        mode,
        call: gate.call,
      },
    };
  }

  if (event === 'session/after-tool' && checks.isRecord(firstArg)) {
    const done = firstArg as unknown as ToolDone;
    const ses = asSessionLike(done.session);
    return {
      sessionId,
      facts: {
        sessionKind: ses?.row.kind ?? 'unknown',
        model: ses?.row.model ?? '',
        step: ses?.row.steps ?? 0,
        toolName: done.call.name,
        toolCallId: done.call.id,
        toolError: done.outcome.isError,
        outputLen: done.outcome.text.length,
      },
      snapshot: {
        kind: 'after-tool',
        mode,
        call: done.call,
        outcome: done.outcome,
      },
    };
  }

  if (event === 'session/new-message') {
    const ses = asSessionLike(args[0]);
    const msg = args[1] as SessionMessage | undefined;
    return {
      sessionId,
      facts: {
        sessionKind: ses?.row.kind ?? 'unknown',
        model: ses?.row.model ?? '',
        step: ses?.row.steps ?? 0,
        state: ses?.row.state ?? 'unknown',
        messageRole: msg?.role ?? 'unknown',
        messageCount: ses?.messages.length ?? 0,
        textLen: msg?.text.length ?? 0,
        toolCallCount: msg?.toolCalls?.length ?? 0,
        isError: msg?.isError === true,
      },
      snapshot: {
        kind: 'new-message',
        mode,
        message: msg ?? null,
      },
    };
  }

  if (event === 'session/change') {
    const ses = asSessionLike(args[0]);
    let prevState = '';
    if (typeof args[1] === 'string') {
      prevState = args[1];
    }
    return {
      sessionId,
      facts: {
        sessionKind: ses?.row.kind ?? 'unknown',
        model: ses?.row.model ?? '',
        step: ses?.row.steps ?? 0,
        prevState,
        state: ses?.row.state ?? 'unknown',
        replyLen: ses?.row.reply.length ?? 0,
        messageCount: ses?.messages.length ?? 0,
      },
      snapshot: {
        kind: 'session-change',
        mode,
        prevState,
        state: ses?.row.state ?? 'unknown',
        reply: ses?.row.reply ?? '',
        meta: ses?.row.meta ?? {},
      },
    };
  }

  //M 其他自定义或平台事件：提取首参数标量字段作为 facts，完整 args 脱敏后作为去重快照。
  let genericFacts: Record<string, unknown> = {};
  if (checks.isRecord(firstArg)) {
    genericFacts = extractFlatScalarFacts(firstArg);
  }
  let snapshot: unknown;
  if (args.length > 0) {
    snapshot = { eventName: event, mode, args };
  }
  return { sessionId, facts: genericFacts, snapshot };
}

/**
 * 安全反序列化并二次脱敏数据库中的 JSON 对象字段。
 * @param rawJson 数据库 JSON 字符串。
 * @returns 脱敏后的变量字典对象。
 */
function parseSanitizedFactsJson(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!checks.isRecord(parsed)) return {};

    const masked = sanitizeTraceValue(parsed);
    if (checks.isRecord(masked)) return masked;
  } catch {
    //G 损坏 JSON 安全降级为空字典。
  }
  return {};
}

/**
 * 安全反序列化字符串数组 JSON 字段。
 * @param rawJson 数据库 JSON 字符串。
 * @returns 字符串数组。
 */
function parseStringArrayJson(rawJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** 数据库原始 SQL 查询返回的 trace_events 列行结构。 */
interface RawTraceEventDbRow extends Record<string, unknown> {
  readonly seq: unknown;                  /** 全局单调递增事件序号列 */
  readonly session_id: unknown;           /** 关联会话 ID 列 */
  readonly event_name: unknown;           /** 事件名称列 */
  readonly kind: unknown;                 /** 事件分类列 */
  readonly source: unknown;               /** 事件来源列 */
  readonly facts_json: unknown;           /** 关键变量 JSON 列 */
  readonly changed_keys_json: unknown;    /** 变化变量键数组 JSON 列 */
  readonly blob_hash: unknown;            /** 关联快照哈希列 */
  readonly created_at: unknown;           /** 入库毫秒时间戳列 */
}

/**
 * 将原始参数化 SQL 查询行转换为对外脱敏 `TraceEventItem`。
 * @param raw 数据库原始列名行对象。
 * @returns 脱敏结构化事件条目。
 */
function toTraceEventItemFromRawRow(raw: RawTraceEventDbRow): TraceEventItem {
  let sessionId: string | null = null;
  if (typeof raw.session_id === 'string' && raw.session_id.length > 0) {
    sessionId = raw.session_id;
  }
  let blobHash: string | null = null;
  if (typeof raw.blob_hash === 'string' && raw.blob_hash.length > 0) {
    blobHash = raw.blob_hash;
  }
  let factsJson = '{}';
  if (typeof raw.facts_json === 'string') {
    factsJson = raw.facts_json;
  }
  let changedKeysJson = '[]';
  if (typeof raw.changed_keys_json === 'string') {
    changedKeysJson = raw.changed_keys_json;
  }

  let eventName = '';
  if (typeof raw.event_name === 'string') {
    eventName = raw.event_name;
  }
  let kind = '';
  if (typeof raw.kind === 'string') {
    kind = raw.kind;
  }
  let source = '';
  if (typeof raw.source === 'string') {
    source = raw.source;
  }

  return {
    seq: Number(raw.seq ?? 0),                                   /** 全局单调递增事件序号 */
    sessionId,                                                   /** 关联会话 ID */
    eventName,                                                   /** 事件名称 */
    kind,                                                        /** 事件分类标识 */
    source,                                                      /** 事件来源 */
    facts: parseSanitizedFactsJson(factsJson),                   /** 经 SEC-02 二次脱敏的关键变量 */
    changedKeys: parseStringArrayJson(changedKeysJson),          /** 变化变量键名列表 */
    blobHash,                                                    /** 关联去重快照哈希 */
    createdAt: Number(raw.created_at ?? 0),                      /** 入库毫秒时间戳 */
  };
}

/**
 * 校验并解析轨迹查询参数（afterSeq、beforeSeq、limit、onlyKeyVars、order）。
 * @param query Fastify 请求 query 对象。
 * @returns 校验通过的查询选项或可读错误原因。
 */
function parseTraceQueryParams(query: Record<string, unknown>):
  | {
      readonly ok: true;                 /** 参数校验成功标志 */
      readonly afterSeq?: number;        /** 增量起始序号游标 */
      readonly beforeSeq?: number;       /** 向前翻页上界序号游标（正整数） */
      readonly limit: number;            /** 最大返回条数 */
      readonly onlyKeyVars: boolean;     /** 是否仅保留关键变量变化步 */
      readonly order: TraceSortOrder;    /** 排序方向（asc / desc） */
    }
  | {
      readonly ok: false;              /** 参数校验失败标志 */
      readonly error: string;          /** 400 错误提示文本 */
    } {
  let afterSeq: number | undefined;
  if (query.afterSeq !== undefined && query.afterSeq !== '') {
    if (typeof query.afterSeq !== 'string' || !NON_NEGATIVE_INT_TEXT.test(query.afterSeq.trim())) {
      return { ok: false, error: 'afterSeq 必须为非负整数' };
    }
    afterSeq = Number(query.afterSeq.trim());
    if (!Number.isSafeInteger(afterSeq)) return { ok: false, error: 'afterSeq 超出安全整数范围' };
  }

  let beforeSeq: number | undefined;
  if (query.beforeSeq !== undefined && query.beforeSeq !== '') {
    if (typeof query.beforeSeq !== 'string' || !NON_NEGATIVE_INT_TEXT.test(query.beforeSeq.trim())) {
      return { ok: false, error: 'beforeSeq 必须为正整数' };
    }
    beforeSeq = Number(query.beforeSeq.trim());
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) {
      return { ok: false, error: 'beforeSeq 必须为大于 0 的整数' };
    }
  }
  if (afterSeq !== undefined && beforeSeq !== undefined) {
    return { ok: false, error: 'afterSeq 与 beforeSeq 不能同时指定' };
  }

  let limit = DEFAULT_TRACE_LIMIT;
  if (query.limit !== undefined && query.limit !== '') {
    if (typeof query.limit !== 'string' || !NON_NEGATIVE_INT_TEXT.test(query.limit.trim())) {
      return { ok: false, error: 'limit 必须为正整数' };
    }
    const parsedLimit = Number(query.limit.trim());
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      return { ok: false, error: 'limit 必须为大于 0 的整数' };
    }
    limit = Math.min(parsedLimit, MAX_TRACE_LIMIT);
  }

  let onlyKeyVars = false;
  if (query.onlyKeyVars !== undefined && query.onlyKeyVars !== '') {
    if (typeof query.onlyKeyVars !== 'string') {
      return { ok: false, error: 'onlyKeyVars 必须为布尔字符串（true / false）' };
    }
    const normalized = query.onlyKeyVars.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      onlyKeyVars = true;
    }
    if (normalized !== 'true' && normalized !== '1' && normalized !== 'false' && normalized !== '0') {
      return { ok: false, error: 'onlyKeyVars 只能为 true 或 false' };
    }
  }

  let order: TraceSortOrder = 'asc';
  if (query.order !== undefined && query.order !== '') {
    if (typeof query.order !== 'string') return { ok: false, error: 'order 必须为 asc 或 desc' };

    const normalizedOrder = query.order.trim().toLowerCase();
    if (normalizedOrder !== 'asc' && normalizedOrder !== 'desc') {
      return { ok: false, error: 'order 仅支持 asc 或 desc' };
    }
    order = normalizedOrder;
  }

  return { ok: true, afterSeq, beforeSeq, limit, onlyKeyVars, order };
}

/**
 * 校验并解析管理员轨迹瘦身接口（POST /api/trace/prune）请求体。
 * @param rawBody Fastify 请求体。
 * @returns 校验通过的清理参数对象或 400 错误提示。
 */
function parseTracePruneBody(rawBody: unknown):
  | {
      readonly ok: true;                          /** 校验通过标志 */
      readonly input: PruneTraceStorageInput;     /** 规整后的清理入参 */
    }
  | {
      readonly ok: false;                         /** 校验失败标志 */
      readonly error: string;                     /** 400 错误提示文本 */
    } {
  if (!checks.isRecord(rawBody)) return { ok: false, error: '请求体必须为 JSON 对象' };

  let olderThanDays: number | undefined;
  if (rawBody.olderThanDays !== undefined) {
    if (
      typeof rawBody.olderThanDays !== 'number'
      || !Number.isFinite(rawBody.olderThanDays)
      || rawBody.olderThanDays < 0
      || rawBody.olderThanDays > MAX_PRUNE_OLDER_THAN_DAYS
    ) {
      return {
        ok: false,
        error: `olderThanDays 必须为 0 至 ${String(MAX_PRUNE_OLDER_THAN_DAYS)} 之间的有限数字`,
      };
    }
    const previewCutoffMs = Date.now() - rawBody.olderThanDays * MS_PER_DAY;
    if (!Number.isFinite(previewCutoffMs)) return { ok: false, error: 'olderThanDays 截止时间计算溢出' };

    olderThanDays = rawBody.olderThanDays;
  }

  let clearAll: boolean | undefined;
  if (rawBody.clearAll !== undefined) {
    if (typeof rawBody.clearAll !== 'boolean') return { ok: false, error: 'clearAll 必须为布尔值' };

    clearAll = rawBody.clearAll;
  }

  let compactWal: boolean | undefined;
  if (rawBody.compactWal !== undefined) {
    if (typeof rawBody.compactWal !== 'boolean') return { ok: false, error: 'compactWal 必须为布尔值' };

    compactWal = rawBody.compactWal;
  }

  if (clearAll !== true && olderThanDays === undefined && compactWal !== true) {
    return { ok: false, error: '请至少指定 clearAll、olderThanDays 或 compactWal 之一' };
  }

  return {
    ok: true,
    input: {
      olderThanDays,    /** 按天清理阈值 */
      clearAll,         /** 是否清空全部历史轨迹 */
      compactWal,       /** 是否整理 WAL 文件 */
    },
  };
}

/** 轨迹路由校验所需的会话访问元数据快照（T1 多租户归属与工作区边界）。 */
interface TraceSessionAccessInfo {
  readonly kind?: string;                        /** 会话类型（front / background / guest） */
  readonly workspace?: string;                   /** 所属工作区名称 */
  readonly meta?: Record<string, unknown>;       /** 会话扩展元数据（含 ownerRole / ownerUserId / workspace） */
}

/**
 * 校验轨迹与快照 HTTP 路由的访问身份：要求已核验身份，明确拒绝 `guest` 与 `worker_relay`（403 SEC-01），
 * 并对非管理员 `member` 强制执行 guest/peer_ 隔离、归属隔离与工作区白名单边界（T1）。
 * @param rawAuth 请求鉴权上下文。
 * @param targetSessionId 可选目标会话 ID（guest 访客会话仅允许 boss_admin 访问）。
 * @param sessionInfo 可选目标会话访问元数据快照。
 */
function assertTraceRouteAllowed(
  rawAuth: security.AuthContext,
  targetSessionId?: string,
  sessionInfo?: TraceSessionAccessInfo,
): void {
  security.requireVerified(rawAuth);
  if (rawAuth.role === 'guest' || rawAuth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问事件轨迹接口');
  }
  const cleanSessionId = targetSessionId?.trim() ?? '';
  if (
    (cleanSessionId.startsWith('peer_') || cleanSessionId.startsWith('ses_peer_') || sessionInfo?.kind === 'guest')
    && rawAuth.role !== 'boss_admin'
  ) {
    throw new security.SecurityError('SEC-01', 403, '访客隔离会话轨迹仅允许管理员查看或清理');
  }
  if (rawAuth.role === 'boss_admin') return;

  if (cleanSessionId.length > 0 && (sessionInfo === undefined || sessionInfo.kind === undefined)) {
    throw new security.SecurityError('SEC-01', 403, '目标会话不存在或当前成员无权查看该会话的事件轨迹');
  }

  if (sessionInfo !== undefined) {
    const meta = sessionInfo.meta;
    if (meta !== undefined) {
      let ownerRole = '';
      if (typeof meta.ownerRole === 'string') {
        ownerRole = meta.ownerRole.trim();
      }
      if (ownerRole === 'boss_admin') {
        throw new security.SecurityError('SEC-01', 403, '当前成员无权查看管理员会话的事件轨迹');
      }
      let ownerUserId = '';
      if (typeof meta.ownerUserId === 'string') {
        ownerUserId = meta.ownerUserId.trim();
      }
      let authUserId = '';
      if (typeof rawAuth.userId === 'string') {
        authUserId = rawAuth.userId.trim();
      }
      if (ownerUserId.length > 0 && (authUserId.length === 0 || ownerUserId !== authUserId)) {
        throw new security.SecurityError('SEC-01', 403, '当前成员无权查看其他用户的事件轨迹');
      }
      let ownerUsername = '';
      if (typeof meta.ownerUsername === 'string') {
        ownerUsername = meta.ownerUsername.trim();
      }
      let authUsername = '';
      if (typeof rawAuth.username === 'string') {
        authUsername = rawAuth.username.trim();
      }
      if (ownerUsername.length > 0 && authUsername.length > 0 && ownerUsername !== authUsername) {
        throw new security.SecurityError('SEC-01', 403, '当前成员无权查看其他用户的事件轨迹');
      }
    }

    const allowedWs = rawAuth.allowedWorkspaces;
    if (allowedWs !== undefined && allowedWs.length > 0) {
      let targetWs = (sessionInfo.workspace ?? '').trim();
      if (targetWs.length === 0 && typeof meta?.workspace === 'string') {
        targetWs = meta.workspace.trim();
      }
      if (targetWs.length === 0 || !allowedWs.includes(targetWs)) {
        throw new security.SecurityError('SEC-01', 403, '当前成员无权查看未授权工作区下的事件轨迹');
      }
    }
  }
}

/**
 * 计算事件轨迹集合中的最大事件序号 `seq`；为空时回落 `fallbackSeq`（兼容 asc 与 desc 排序）。
 * @param events 已返回事件轨迹数组。
 * @param fallbackSeq 无事件时的兜底游标值（通常为 afterSeq ?? 0）。
 * @returns 最大事件序号。
 */
function computeMaxTraceSeq(events: readonly TraceEventItem[], fallbackSeq: number): number {
  let maxSeq = fallbackSeq;
  for (const item of events) {
    if (item.seq > maxSeq) {
      maxSeq = item.seq;
    }
  }
  return maxSeq;
}

/**
 * 计算事件轨迹集合中的最小事件序号 `seq`；空集合返回 null（供向前翻页 `beforeSeq` 游标使用）。
 * @param events 已返回事件轨迹数组。
 * @returns 最小事件序号或 null。
 */
function computeMinTraceSeq(events: readonly TraceEventItem[]): number | null {
  if (events.length === 0) return null;

  let minSeq = events[0].seq;
  for (let idx = 1; idx < events.length; idx += 1) {
    if (events[idx].seq < minSeq) {
      minSeq = events[idx].seq;
    }
  }
  return minSeq;
}

/**
 * 安全读取磁盘文件字节大小，文件缺失或不可读时返回 null。
 * @param filePath 目标文件路径。
 * @returns 文件字节数或 null。
 */
function readFileSizeOrNull(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;

    return stat.size;
  } catch {
    return null;
  }
}

/**
 * 事件轨迹与快照去重观测服务：
 * 负责按需（`on_demand`）/全量（`all`）策略录制、单调递增 `seq` 分配、
 * 关键变量变化检测、`context_blobs` 哈希去重、`SEC-02` 脱敏及 HTTP 面板接口。
 */
export class TraceService extends cordis.Service {
  private nextSeq = 1;                                                                /** 下一个待分配的全局单调递增 seq */
  private recordMode: TraceRecordMode;                                                /** 当前生效的事件轨迹录制模式 */
  private writeTail: Promise<void> = Promise.resolve();                               /** 串行化写库、清理与变化比对队列尾指针 */
  private readonly sessionFactsCache = new Map<string, Record<string, unknown>>();    /** 会话变量快照 */
  private readonly activeDebugTurnCounts = new Map<string, number>();                 /** 本轮调试计数 */
  private readonly sessionTraceEnabledCache = new Map<string, boolean>();             /** 持久开关缓存 */
  private readonly mountedServers = new WeakSet<JimuHttpServer>();                    /** 已挂服务集合 */
  private readonly archSnapshots: archSnapshot.ArchSnapshotCollector;                 /** 架构快照采集器 */
  private readonly stackSpans: stackSpansMod.StackSpanCollector;                      /** 调用栈跨度采集器 */
  private listenersAttached = false;                                                  /** 旁听已挂载 */
  private inDispatchHook = false;                                                     /** 防重入守卫 */
  private disposed = false;                                                           /** 服务已卸载 */

  /**
   * 构造 Trace 服务：初始化录制模式、挂载配置热重载监听、http/register 路由钩子并在 Cordis 停机时标记卸载。
   * @param ctx Cordis 上下文句柄。
   * @param recordMode 初始录制模式（默认 `on_demand`）。
   */
  constructor(ctx: cordis.Context, recordMode: TraceRecordMode = DEFAULT_TRACE_RECORD_MODE) {
    super(ctx, 'trace');
    this.recordMode = recordMode;
    this.archSnapshots = new archSnapshot.ArchSnapshotCollector(ctx, () => this.recordMode);
    this.stackSpans = new stackSpansMod.StackSpanCollector(ctx);
    ctx.on('config/reloaded', (nextCfg: checks.JimuConfig) => {
      const tracePluginCfg = nextCfg.plugins.find((entry) => entry.name === 'trace')?.config;
      this.recordMode = resolveTraceRecordMode(tracePluginCfg, nextCfg.raw);
    });
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.archSnapshots.attachServer(server);
      this.registerRoutes(server);
    });
    ctx.on('ready', (argv: string[]) => {
      if (this.disposed) return;

      this.archSnapshots.recordBootReady(argv);
    });
    ctx.effect(() => {
      return () => {
        this.disposed = true;
      };
    });
  }

  /**
   * 暴露调用栈跨度采集器（供运行期诊断与单元测试读取活跃会话摘要）。
   * @returns 当前绑定的 StackSpanCollector 实例。
   */
  getStackSpanCollector(): stackSpansMod.StackSpanCollector {
    return this.stackSpans;
  }

  /**
   * 获取当前生效的轨迹录制模式（`'on_demand' | 'all'`）。
   * @returns 当前录制模式。
   */
  getRecordMode(): TraceRecordMode {
    return this.recordMode;
  }

  /**
   * 动态切换当前服务实例的轨迹录制模式（支持测试及运行期切换）。
   * @param mode 目标录制模式。
   */
  setRecordMode(mode: TraceRecordMode): void {
    this.recordMode = mode;
  }

  /**
   * 为指定会话开启一轮临时 `#调试` / `debug: true` 录制引用计数，使其执行期间完整捕获轨迹。
   * @param input 目标会话单对象入参（`#783`）。
   */
  beginSessionDebugTurn(input: SessionDebugTurnInput): void {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return;

    const current = this.activeDebugTurnCounts.get(cleanSessionId) ?? 0;
    this.activeDebugTurnCounts.set(cleanSessionId, current + 1);
  }

  /**
   * 结束指定会话的一轮临时 `#调试` 录制引用计数（归零后自动恢复按需策略）。
   * @param input 目标会话单对象入参（`#783`）。
   */
  endSessionDebugTurn(input: SessionDebugTurnInput): void {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return;

    const current = this.activeDebugTurnCounts.get(cleanSessionId) ?? 0;
    if (current <= 1) {
      this.activeDebugTurnCounts.delete(cleanSessionId);
      return;
    }
    this.activeDebugTurnCounts.set(cleanSessionId, current - 1);
  }

  /**
   * 同步更新指定会话的持久调试录制开关缓存（与 `session.meta.traceEnabled` 保持即时一致）。
   * @param input 会话 ID 与启用开关对象（`#783`）。
   */
  setSessionTraceEnabled(input: SetSessionTraceEnabledInput): void {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return;

    this.sessionTraceEnabledCache.set(cleanSessionId, input.enabled);
  }

  /**
   * 查询指定会话当前持久调试录制开关缓存值（未登记返回 undefined）。
   * @param input 目标会话 ID 入参（`#783`）。
   * @returns 缓存开关状态或 undefined。
   */
  getSessionTraceEnabledCached(input: SessionDebugTurnInput): boolean | undefined {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return undefined;

    return this.sessionTraceEnabledCache.get(cleanSessionId);
  }

  /**
   * 串行清空指定会话在 `trace_events` 中的全部轨迹记录（绝不影响其他会话或共享快照表）。
   * @param input 目标会话 ID 单对象入参（`#783`）。
   * @returns 实际删除的记录条数。
   */
  async clearSessionTrace(input: ClearSessionTraceInput): Promise<ClearSessionTraceResult> {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) {
      throw new Error('trace：sessionId 不能为空');
    }

    const op = async (): Promise<ClearSessionTraceResult> => {
      this.sessionFactsCache.delete(cleanSessionId);
      const res = await this.ctx.db.transaction(async (tx) => {
        const deleted = await tx.execute(
          'DELETE FROM `trace_events` WHERE `session_id` = ?',
          [cleanSessionId],
        );
        return deleted;
      });
      return { deletedCount: res.changes };
    };
    const nextOperation = this.writeTail.then(op, op);
    this.writeTail = nextOperation.then(
      () => undefined,
      () => undefined,
    );
    return nextOperation;
  }

  /**
   * 初始化数据库表结构版本（严守 `#762`）、恢复全局单调 `seq` 起点并挂载非阻塞旁听器。
   */
  async init(): Promise<void> {
    await this.ctx.db.ensureSchemaVersion(
      schema.TRACE_SCHEMA_COMPONENT,
      schema.TRACE_SCHEMA_VERSION,
      async () => {
        await this.ctx.db.executeDdl(schema.TRACE_LATEST_DDL);
      },
      async () => {
        const hasBlobs = await this.ctx.db.tableExists(schema.contextBlobsTable.tableName);
        if (hasBlobs) return true;

        return this.ctx.db.tableExists(schema.traceEventsTable.tableName);
      },
    );

    //M 重启恢复：从已有 trace_events 读取最大 seq，确保重启后 seq 严格单调递增不碰撞。
    const latestRows = await this.ctx.db.findMany(schema.traceEventsTable, {
      orderBy: 'seq',
      orderDir: 'desc',
      limit: 1,
    });
    const maxStoredSeq = latestRows[0]?.seq ?? 0;
    if (Number.isSafeInteger(maxStoredSeq) && maxStoredSeq >= this.nextSeq) {
      this.nextSeq = maxStoredSeq + 1;
    }

    this.attachPassiveListeners();
  }

  /**
   * 记录一条轨迹事件（单对象入参 `#783`）：同步分配递增 `seq`，异步串行完成脱敏、去重与变更计算。
   * @param input 事件载荷（sessionId 可选，snapshot 将按内容哈希去重存库）。
   * @returns 落库并经 SEC-02 脱敏后的结构化轨迹条目。
   */
  async recordEvent(input: TraceRecordPayload): Promise<TraceEventItem> {
    const cleanEventName = input.eventName.trim();
    if (cleanEventName.length === 0) {
      throw new Error('trace：eventName 不能为空');
    }

    const seq = this.allocateNextSeq();
    const createdAt = Date.now();
    return this.enqueueWrite(seq, input, createdAt, false) as Promise<TraceEventItem>;
  }

  /**
   * 通用事件轨迹分页查询接口（单对象入参 `#783`）：
   * 支持 `sessionId` 过滤、`afterSeq` 向后增量、`beforeSeq` 向前翻页无跳帧、`limit`、`onlyKeyVars` 与升/倒序排列，
   * 并精确返回 `hasMore` 与 `oldestSeq`。
   * @param input 查询条件对象。
   * @returns 分页轨迹结果（含 `events`、`hasMore`、`oldestSeq`）。
   */
  async queryTraceEventsPage(input: QueryTraceEventsInput = {}): Promise<TraceEventsPageResult> {
    //M 查询前先排空挂起的异步旁听写入，消除刚发完事件即刻查询的竞态空窗。
    await this.flush();

    let cleanSessionId: string | undefined;
    if (input.sessionId !== undefined) {
      const trimmedSessionId = input.sessionId.trim();
      if (trimmedSessionId.length === 0) {
        throw new Error('trace：sessionId 不能为空');
      }
      cleanSessionId = trimmedSessionId;
    }

    if (input.afterSeq !== undefined && input.beforeSeq !== undefined) {
      throw new Error('trace：afterSeq 与 beforeSeq 不能同时指定');
    }
    if (input.beforeSeq !== undefined && (!Number.isSafeInteger(input.beforeSeq) || input.beforeSeq < 1)) {
      throw new Error('trace：beforeSeq 必须为正整数');
    }

    let limit = DEFAULT_TRACE_LIMIT;
    if (input.limit !== undefined && Number.isInteger(input.limit) && input.limit > 0) {
      limit = Math.min(input.limit, MAX_TRACE_LIMIT);
    }

    let orderDir: TraceSortOrder = 'asc';
    if (input.order === 'desc') {
      orderDir = 'desc';
    }

    const hasAfterSeq = input.afterSeq !== undefined;
    const hasBeforeSeq = input.beforeSeq !== undefined;
    const onlyKeyVars = input.onlyKeyVars === true;

    //M 游标翻页防跳帧策略：
    //M - 带 beforeSeq 时库端必须按 seq DESC 扫描紧邻 beforeSeq 之下的连续窗口；
    //M - 带 afterSeq 时库端必须按 seq ASC 扫描紧邻 afterSeq 之上的连续窗口；
    //M - 无游标时直接按请求的 orderDir 扫描。
    let scanDirSql = 'ASC';
    if (orderDir === 'desc') {
      scanDirSql = 'DESC';
    }
    if (hasAfterSeq) {
      scanDirSql = 'ASC';
    }
    if (hasBeforeSeq) {
      scanDirSql = 'DESC';
    }

    const selectPrefix =
      'SELECT `seq`, `session_id`, `event_name`, `kind`, `source`, '
      + '`facts_json`, `changed_keys_json`, `blob_hash`, `created_at` '
      + 'FROM `trace_events`';
    const items: TraceEventItem[] = [];
    let hasMore = false;

    if (!onlyKeyVars) {
      const whereClauses: string[] = [];
      const params: unknown[] = [];
      if (cleanSessionId !== undefined) {
        whereClauses.push('`session_id` = ?');
        params.push(cleanSessionId);
      }
      if (input.afterSeq !== undefined) {
        whereClauses.push('`seq` > ?');
        params.push(input.afterSeq);
      }
      if (input.beforeSeq !== undefined) {
        whereClauses.push('`seq` < ?');
        params.push(input.beforeSeq);
      }
      const sqlParts = [selectPrefix];
      if (whereClauses.length > 0) {
        sqlParts.push(`WHERE ${whereClauses.join(' AND ')}`);
      }
      sqlParts.push(`ORDER BY \`seq\` ${scanDirSql}`);
      sqlParts.push('LIMIT ?');
      params.push(limit + 1);

      const rawRows = await this.ctx.db.query<RawTraceEventDbRow>(sqlParts.join(' '), params);
      for (const rawRow of rawRows) {
        const item = toTraceEventItemFromRawRow(rawRow);
        if (items.length >= limit) {
          hasMore = true;
          break;
        }
        items.push(item);
      }
    }

    if (onlyKeyVars) {
      //M 仅看关键变量变更时，按 seq 游标分批小窗扫描，严禁无 LIMIT 全表同步拉入内存。
      const batchSize = Math.min(Math.max(limit * 4, 200), 1000);
      let cursorAfterSeq = input.afterSeq;
      let cursorBeforeSeq = input.beforeSeq;
      let scanDone = false;

      while (!scanDone) {
        const whereClauses: string[] = [];
        const params: unknown[] = [];
        if (cleanSessionId !== undefined) {
          whereClauses.push('`session_id` = ?');
          params.push(cleanSessionId);
        }
        if (cursorAfterSeq !== undefined) {
          whereClauses.push('`seq` > ?');
          params.push(cursorAfterSeq);
        }
        if (cursorBeforeSeq !== undefined) {
          whereClauses.push('`seq` < ?');
          params.push(cursorBeforeSeq);
        }

        const sqlParts = [selectPrefix];
        if (whereClauses.length > 0) {
          sqlParts.push(`WHERE ${whereClauses.join(' AND ')}`);
        }
        sqlParts.push(`ORDER BY \`seq\` ${scanDirSql}`);
        sqlParts.push('LIMIT ?');
        params.push(batchSize);

        const rawRows = await this.ctx.db.query<RawTraceEventDbRow>(sqlParts.join(' '), params);
        if (rawRows.length === 0) {
          break;
        }

        for (const rawRow of rawRows) {
          const item = toTraceEventItemFromRawRow(rawRow);
          if (item.changedKeys.length === 0) {
            continue;
          }
          if (items.length >= limit) {
            hasMore = true;
            scanDone = true;
            break;
          }
          items.push(item);
        }

        if (scanDone || rawRows.length < batchSize) {
          break;
        }

        const lastRow = rawRows[rawRows.length - 1];
        const lastSeq = Number(lastRow?.seq);
        if (!Number.isSafeInteger(lastSeq)) {
          break;
        }
        if (scanDirSql === 'DESC') {
          cursorBeforeSeq = lastSeq;
        }
        if (scanDirSql === 'ASC') {
          cursorAfterSeq = lastSeq;
        }
      }
    }

    if (hasAfterSeq && orderDir === 'desc') {
      items.reverse();
    }
    if (hasBeforeSeq && orderDir === 'asc') {
      items.reverse();
    }

    return {
      events: items,                           /** 当前批次脱敏事件列表 */
      hasMore,                                 /** 是否仍有更多连续历史/增量记录 */
      oldestSeq: computeMinTraceSeq(items),    /** 本批次最小 seq 游标（空为 null） */
    };
  }

  /**
   * 通用事件轨迹查询接口（单对象入参 `#783`）：支持可选精确 `sessionId` 过滤、`afterSeq`/`beforeSeq`、`limit`、`onlyKeyVars` 与升/倒序排列。
   * @param input 查询条件对象。
   * @returns 按指定方向（默认 `asc`）排列的脱敏轨迹列表。
   */
  async queryTraceEvents(input: QueryTraceEventsInput = {}): Promise<TraceEventItem[]> {
    const page = await this.queryTraceEventsPage(input);
    return [...page.events];
  }

  /**
   * 按会话 ID 增量或向前翻页查询事件轨迹（单对象入参 `#783`），支持 `afterSeq`、`beforeSeq`、`limit`、仅变化筛选及升/倒序。
   * @param input 查询条件（sessionId 必填）。
   * @returns 按指定方向（默认 `asc`）排列的脱敏轨迹列表。
   */
  async querySessionTrace(input: QuerySessionTraceInput): Promise<TraceEventItem[]> {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) {
      throw new Error('trace：sessionId 不能为空');
    }

    return this.queryTraceEvents({
      sessionId: cleanSessionId,
      afterSeq: input.afterSeq,
      beforeSeq: input.beforeSeq,
      limit: input.limit,
      onlyKeyVars: input.onlyKeyVars,
      order: input.order,
    });
  }

  /**
   * 统计当前数据库中的轨迹事件总数、涉及会话数、去重快照数、孤儿快照数、估算字节数及 SQLite 主库/WAL 文件大小。
   * @returns 当前存储统计快照。
   */
  async getTraceStats(): Promise<TraceStorageStats> {
    await this.flush();
    return this.collectStorageStatsInternal();
  }

  /**
   * 在串行写链与数据库事务内执行历史轨迹清理、孤儿 `context_blobs` 回收及可选 WAL 截断整理（`#783` 单对象入参）。
   * @param input 清理策略参数（支持 `clearAll`、`olderThanDays` 与 `compactWal`）。
   * @returns 删除条数、WAL 整理结果及清理后最新存储统计。
   */
  async pruneTraceStorage(input: PruneTraceStorageInput): Promise<PruneTraceStorageResult> {
    if (input.olderThanDays !== undefined) {
      if (
        !Number.isFinite(input.olderThanDays)
        || input.olderThanDays < 0
        || input.olderThanDays > MAX_PRUNE_OLDER_THAN_DAYS
      ) {
        throw new Error(`trace：olderThanDays 必须为 0 至 ${String(MAX_PRUNE_OLDER_THAN_DAYS)} 之间的有限数字`);
      }
      const previewCutoffMs = Date.now() - input.olderThanDays * MS_PER_DAY;
      if (!Number.isFinite(previewCutoffMs)) {
        throw new Error('trace：olderThanDays 截止时间计算溢出');
      }
    }
    if (input.clearAll !== true && input.olderThanDays === undefined && input.compactWal !== true) {
      throw new Error('trace：请至少指定 clearAll、olderThanDays 或 compactWal 之一');
    }

    const op = async (): Promise<PruneTraceStorageResult> => {
      const txResult = await this.ctx.db.transaction(async (tx) => {
        let deletedEvents = 0;
        if (input.clearAll === true) {
          const cleared = await tx.execute('DELETE FROM `trace_events`');
          deletedEvents = cleared.changes;
          this.sessionFactsCache.clear();
        }
        if (input.clearAll !== true && input.olderThanDays !== undefined) {
          const cutoffMs = Date.now() - input.olderThanDays * MS_PER_DAY;
          if (!Number.isFinite(cutoffMs)) {
            throw new Error('trace：olderThanDays 截止时间计算溢出');
          }
          const pruned = await tx.execute(
            'DELETE FROM `trace_events` WHERE `created_at` < ?',
            [cutoffMs],
          );
          deletedEvents = pruned.changes;
          this.sessionFactsCache.clear();
        }

        //M 仅回收不再被任何残余 trace_events.blob_hash 引用的孤儿快照，绝不误删仍在引用的去重块。
        const orphanRes = await tx.execute(
          'DELETE FROM `context_blobs` WHERE NOT EXISTS ('
            + 'SELECT 1 FROM `trace_events` e WHERE e.`blob_hash` = `context_blobs`.`hash`'
            + ')',
        );
        return {
          deletedEvents,
          deletedOrphanBlobs: orphanRes.changes,
        };
      });

      let walCompacted = false;
      if (input.compactWal === true && this.ctx.db.dialect === 'sqlite') {
        try {
          //G 使用无阻塞 PASSIVE checkpoint，避免 TRUNCATE 在高并发读写下持写锁冻结主线程。
          const ckptRows = await this.ctx.db.query<{
            readonly busy?: unknown;            /** 非 0 表示有活跃读事务阻止完整检查点 */
            readonly log?: unknown;             /** WAL 日志中待回写帧总数 */
            readonly checkpointed?: unknown;    /** 本次实际回写主库的帧数 */
          }>('PRAGMA wal_checkpoint(PASSIVE)');
          const firstRow = ckptRows[0];
          const busyFlag = Number(firstRow?.busy ?? 0);
          const logFrames = Number(firstRow?.log ?? 0);
          const checkpointedFrames = Number(firstRow?.checkpointed ?? 0);
          walCompacted = busyFlag === 0 && checkpointedFrames >= logFrames;
        } catch (error: unknown) {
          const reason = sessionHelpers.getErrorSummary(error);
          console.warn(`[trace] WAL checkpoint 执行失败（已提交清理不受影响）：${reason}`);
        }
      }

      const statsAfter = await this.collectStorageStatsInternal();
      return {
        deletedEvents: txResult.deletedEvents,
        deletedOrphanBlobs: txResult.deletedOrphanBlobs,
        walCompacted,
        statsAfter,
      };
    };

    const nextOperation = this.writeTail.then(op, op);
    this.writeTail = nextOperation.then(
      () => undefined,
      () => undefined,
    );
    return nextOperation;
  }

  /**
   * 按内容哈希懒加载去重存储的完整原始快照（单对象入参 `#783`），返回前强制过 `SEC-02` 脱敏。
   * @param input 快照哈希查询对象。
   * @returns 匹配的快照记录，不存在返回 undefined。
   */
  async getSnapshotBlob(input: GetSnapshotBlobInput): Promise<TraceBlobRecord | undefined> {
    const cleanHash = input.hash.trim();
    if (cleanHash.length === 0) {
      throw new Error('trace：blob hash 不能为空');
    }

    await this.flush();

    const row = await this.ctx.db.findOne(schema.contextBlobsTable, { hash: cleanHash });
    if (row === undefined) return undefined;

    const safeContent = maskSecretText(row.content);
    return {
      hash: row.hash,                                     /** SHA-256 哈希主键 */
      content: safeContent,                               /** 经 SEC-02 二次校验脱敏后的快照内容 */
      byteLen: Buffer.byteLength(safeContent, 'utf8'),    /** 脱敏后快照字节长度 */
      createdAt: row.createdAt,                           /** 首次入库毫秒时间戳 */
    };
  }

  /**
   * 等待当前所有已入队的旁听写库任务完成（供测试与一致性查询调用）。
   */
  async flush(): Promise<void> {
    await this.writeTail;
  }

  /**
   * 挂载受 `SEC-01` `requireVerified` 保护的 HTTP 轨迹查询、快照懒加载与单会话清理路由（拒 `guest` / `worker_relay` 403）。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    if (this.mountedServers.has(server)) return;

    this.mountedServers.add(server);
    const app = server.getFastify();

    //M 1. GET /api/sessions/:id/trace：按 seq 返回单会话轨迹（支持 order=asc|desc，受 SEC-01 保护）。
    app.get<{ Params: { id: string } }>('/api/sessions/:id/trace', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        assertTraceRouteAllowed(requestAuth);
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      const sessionInfo = await this.resolveSessionAccessInfoAsync(sessionId);
      assertTraceRouteAllowed(requestAuth, sessionId, sessionInfo);

      const rawQuery = (req.query ?? {}) as Record<string, unknown>;
      const parsedQuery = parseTraceQueryParams(rawQuery);
      if (!parsedQuery.ok) {
        await reply.code(400).send({ ok: false, error: parsedQuery.error });
        return;
      }

      const page = await this.queryTraceEventsPage({
        sessionId,
        afterSeq: parsedQuery.afterSeq,
        beforeSeq: parsedQuery.beforeSeq,
        limit: parsedQuery.limit,
        onlyKeyVars: parsedQuery.onlyKeyVars,
        order: parsedQuery.order,
      });
      const latestSeq = computeMaxTraceSeq(page.events, parsedQuery.afterSeq ?? 0);
      await reply.code(200).send({
        ok: true,                        /** 请求成功标志 */
        sessionId,                       /** 查询的目标会话 ID */
        order: parsedQuery.order,        /** 本次返回排序方向 */
        count: page.events.length,       /** 本次返回轨迹条数 */
        latestSeq,                       /** 本批次最大 seq 游标 */
        oldestSeq: page.oldestSeq,       /** 本批次最小 seq 游标（空为 null） */
        hasMore: page.hasMore,           /** 是否仍有更多更早或后续记录 */
        events: page.events,             /** 脱敏事件轨迹列表 */
      });
    });

    //M 1b. GET /api/trace/events：支持严格按 sessionId 过滤、beforeSeq 向前翻页与 order=desc|asc（缺省 sessionId 仅允许 boss_admin）。
    app.get('/api/trace/events', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      const rawQuery = (req.query ?? {}) as Record<string, unknown>;
      let sessionId: string | undefined;
      if (rawQuery.sessionId !== undefined && rawQuery.sessionId !== null) {
        if (typeof rawQuery.sessionId !== 'string' || rawQuery.sessionId.trim().length === 0) {
          assertTraceRouteAllowed(requestAuth);
          await reply.code(400).send({ ok: false, error: 'sessionId 必须为非空字符串' });
          return;
        }
        sessionId = rawQuery.sessionId.trim();
      }
      if (sessionId === undefined) {
        security.requireBossAdmin(requestAuth);
      }

      let sessionInfo: TraceSessionAccessInfo | undefined;
      if (sessionId !== undefined) {
        sessionInfo = await this.resolveSessionAccessInfoAsync(sessionId);
      }
      assertTraceRouteAllowed(requestAuth, sessionId, sessionInfo);

      const parsedQuery = parseTraceQueryParams(rawQuery);
      if (!parsedQuery.ok) {
        await reply.code(400).send({ ok: false, error: parsedQuery.error });
        return;
      }

      const page = await this.queryTraceEventsPage({
        sessionId,
        afterSeq: parsedQuery.afterSeq,
        beforeSeq: parsedQuery.beforeSeq,
        limit: parsedQuery.limit,
        onlyKeyVars: parsedQuery.onlyKeyVars,
        order: parsedQuery.order,
      });
      const latestSeq = computeMaxTraceSeq(page.events, parsedQuery.afterSeq ?? 0);
      await reply.code(200).send({
        ok: true,                        /** 请求成功标志 */
        sessionId: sessionId ?? null,    /** 查询目标会话 ID（未传为 null） */
        order: parsedQuery.order,        /** 本次返回排序方向 */
        count: page.events.length,       /** 本次返回轨迹条数 */
        latestSeq,                       /** 本批次最大 seq 游标 */
        oldestSeq: page.oldestSeq,       /** 本批次最小 seq 游标（空为 null） */
        hasMore: page.hasMore,           /** 是否仍有更多更早或后续记录 */
        events: page.events,             /** 脱敏事件轨迹列表 */
      });
    });

    //M 1c. DELETE /api/sessions/:id/trace：清空指定 sessionId 的审计轨迹（T1 修复：严限 boss_admin，防低权删日志）。
    app.delete<{ Params: { id: string } }>('/api/sessions/:id/trace', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);

      const sessionId = req.params.id.trim();
      if (sessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }

      const cleared = await this.clearSessionTrace({ sessionId });
      await reply.code(200).send({
        ok: true,                              /** 清空成功标志 */
        sessionId,                             /** 目标会话 ID */
        deletedCount: cleared.deletedCount,    /** 实际删除的事件条数 */
      });
    });

    //M 1d. GET /api/trace/stats：管理员轨迹存储统计（严格仅 boss_admin，其余角色一律 403）。
    app.get('/api/trace/stats', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);

      const stats = await this.getTraceStats();
      await reply.code(200).send({
        ok: true,                                   /** 统计查询成功标志 */
        eventCount: stats.eventCount,               /** trace_events 表总事件行数 */
        sessionCount: stats.sessionCount,           /** 包含轨迹事件的不同会话数 */
        blobCount: stats.blobCount,                 /** context_blobs 总快照块数 */
        orphanBlobCount: stats.orphanBlobCount,     /** 孤儿快照块数量 */
        blobBytes: stats.blobBytes,                 /** 去重快照估算总字节数 */
        recordMode: stats.recordMode,               /** 当前生效录制模式 */
        dbFileBytes: stats.dbFileBytes,             /** 主数据库文件字节大小 */
        walFileBytes: stats.walFileBytes,           /** WAL 文件字节大小 */
      });
    });

    //M 1e. POST /api/trace/prune：管理员一键瘦身与孤儿缓存回收（严格仅 boss_admin，其余角色一律 403）。
    app.post('/api/trace/prune', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);

      const parsedBody = parseTracePruneBody(req.body);
      if (!parsedBody.ok) {
        await reply.code(400).send({ ok: false, error: parsedBody.error });
        return;
      }

      const pruned = await this.pruneTraceStorage(parsedBody.input);
      await reply.code(200).send({
        ok: true,                                          /** 清理操作成功标志 */
        deletedEvents: pruned.deletedEvents,               /** 实际删除的轨迹事件条数 */
        deletedOrphanBlobs: pruned.deletedOrphanBlobs,     /** 实际回收的孤儿快照块数 */
        walCompacted: pruned.walCompacted,                 /** 是否已执行 WAL 日志收敛 */
        statsAfter: pruned.statsAfter,                     /** 清理后最新存储统计快照 */
      });
    });

    //M 2. GET /api/trace/blobs/:hash：按需懒加载去重快照正文（受 SEC-01 保护；非管理员禁止越权读取 guest/peer_ 快照）。
    app.get<{ Params: { hash: string } }>('/api/trace/blobs/:hash', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      assertTraceRouteAllowed(requestAuth);

      const cleanHash = req.params.hash.trim();
      if (!VALID_BLOB_HASH.test(cleanHash)) {
        await reply.code(400).send({ ok: false, error: '非法的快照哈希格式' });
        return;
      }

      if (requestAuth.role !== 'boss_admin') {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        let explicitSessionId: string | undefined;
        if (rawQuery.sessionId !== undefined && rawQuery.sessionId !== null) {
          if (typeof rawQuery.sessionId !== 'string' || rawQuery.sessionId.trim().length === 0) {
            await reply.code(400).send({ ok: false, error: 'sessionId 必须为非空字符串' });
            return;
          }
          explicitSessionId = rawQuery.sessionId.trim();
          const explicitInfo = await this.resolveSessionAccessInfoAsync(explicitSessionId);
          assertTraceRouteAllowed(requestAuth, explicitSessionId, explicitInfo);
        }

        const accessible = await this.isBlobAccessibleToMember(cleanHash, requestAuth, explicitSessionId);
        if (!accessible) {
          const existingBlob = await this.getSnapshotBlob({ hash: cleanHash });
          if (existingBlob === undefined) {
            await reply.code(404).send({ ok: false, error: 'blob_not_found' });
            return;
          }
          throw new security.SecurityError('SEC-01', 403, '仅允许管理员或已核验非访客会话读取该快照');
        }
      }

      const blob = await this.getSnapshotBlob({ hash: cleanHash });
      if (blob === undefined) {
        await reply.code(404).send({ ok: false, error: 'blob_not_found' });
        return;
      }

      await reply.code(200).send({
        ok: true,    /** 查询成功标志 */
        blob,        /** 经 SEC-02 脱敏后的完整去重快照记录 */
      });
    });

    //M 3. GET /api/arch/snapshots：架构画布 4 链路聚合快照（严格 requireBossAdmin，匿名 401，非管理员一律 403）。
    app.get('/api/arch/snapshots', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);

      const rawQuery = (req.query ?? {}) as Record<string, unknown>;
      let limit = 20;
      if (rawQuery.limit !== undefined && rawQuery.limit !== '') {
        if (typeof rawQuery.limit !== 'string' || !NON_NEGATIVE_INT_TEXT.test(rawQuery.limit.trim())) {
          await reply.code(400).send({ ok: false, error: 'limit 必须为正整数' });
          return;
        }
        const parsedLimit = Number(rawQuery.limit.trim());
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
          await reply.code(400).send({ ok: false, error: 'limit 必须为大于 0 的整数' });
          return;
        }
        limit = Math.min(parsedLimit, 50);
      }

      const payload = await this.getArchSnapshots({
        limit,
        isAdmin: true,
      });
      await reply.code(200).send(payload);
    });
  }

  /**
   * 聚合返回 4 大架构链路的历次运行历史与实时脱敏变量快照（供 `/api/arch/snapshots` 与测试调用）。
   * @param input 条数上限与调用者是否管理员标志。
   * @returns 全量脱敏的四链路聚合快照。
   */
  async getArchSnapshots(input: {
    readonly limit?: number;       /** 每条链路最多返回条数上限（默认 20） */
    readonly isAdmin?: boolean;    /** 是否为管理员（默认 true；非管理员过滤访客会话） */
  } = {}): Promise<archSnapshot.ArchSnapshotsPayload> {
    await this.flush();
    const stats = await this.collectStorageStatsInternal();
    const recentPage = await this.queryTraceEventsPage({
      limit: 400,
      order: 'desc',
    });
    return this.archSnapshots.buildSnapshotsPayload({
      limit: input.limit ?? 20,
      isAdmin: input.isAdmin !== false,
      stats,
      traceEvents: recentPage.events,
      loadBlobText: async (hash: string) => {
        const blob = await this.getSnapshotBlob({ hash });
        return blob?.content;
      },
    });
  }

  /**
   * 核查目标会话的访问元数据（`kind` / `workspace` / `meta`，先查内存 `ctx.sessions`，未命中则核查 `bots` 与 `sessions` 表），
   * 供 T1 归属/工作区白名单及 P0-3 Fail-Closed 校验使用。
   * @param sessionId 可选目标会话 ID。
   * @returns 会话访问元数据快照。
   */
  private async resolveSessionAccessInfoAsync(sessionId: string | undefined): Promise<TraceSessionAccessInfo> {
    const cleanId = sessionId?.trim() ?? '';
    if (cleanId.length === 0) return {};

    const sessionsSvc = this.ctx.get('sessions') as { get?(id: string): Session | undefined } | undefined;
    const memSession = sessionsSvc?.get?.(cleanId);
    if (memSession !== undefined) {
      let memMeta: Record<string, unknown> | undefined;
      if (checks.isRecord(memSession.row.meta)) {
        memMeta = memSession.row.meta;
      }
      let memWs: string | undefined;
      if (typeof memMeta?.workspace === 'string' && memMeta.workspace.trim().length > 0) {
        memWs = memMeta.workspace.trim();
      }
      return {
        kind: memSession.row.kind,
        workspace: memWs,
        meta: memMeta,
      };
    }

    const botsSvc = this.ctx.get('bots') as
      | {
          getSession?(id: string): Promise<TraceSessionAccessInfo | undefined>;    /** 读取持久化会话访问元数据 */
        }
      | undefined;
    if (typeof botsSvc?.getSession === 'function') {
      const stored = await botsSvc.getSession(cleanId);
      if (stored !== undefined) {
        return {
          kind: stored.kind,
          workspace: stored.workspace,
          meta: stored.meta,
        };
      }
    }

    const hasSessionsTable = await this.ctx.db.tableExists('sessions');
    if (!hasSessionsTable) return {};

    const rows = await this.ctx.db.query<{ kind?: unknown; workspace?: unknown; meta_json?: unknown }>(
      'SELECT `kind`, `workspace`, `meta_json` FROM `sessions` WHERE `id` = ? LIMIT 1',
      [cleanId],
    );
    const firstRow = rows[0];
    if (firstRow === undefined) return {};

    let dbKind: string | undefined;
    if (typeof firstRow.kind === 'string' && firstRow.kind.length > 0) {
      dbKind = firstRow.kind;
    }
    let dbWorkspace: string | undefined;
    if (typeof firstRow.workspace === 'string' && firstRow.workspace.trim().length > 0) {
      dbWorkspace = firstRow.workspace.trim();
    }
    let dbMeta: Record<string, unknown> | undefined;
    if (typeof firstRow.meta_json === 'string' && firstRow.meta_json.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(firstRow.meta_json);
        if (checks.isRecord(parsed)) {
          dbMeta = parsed;
        }
      } catch {
        //M 忽略异常 JSON。
      }
    }
    return {
      kind: dbKind,
      workspace: dbWorkspace,
      meta: dbMeta,
    };
  }

  /**
   * 判定指定会话的访问元数据对普通 `member` 是否可见（复用 T1 归属与工作区白名单规则）。
   * @param auth 当前请求鉴权上下文。
   * @param sessionId 目标会话 ID。
   * @param info 会话访问元数据快照。
   * @returns 可见返回 true。
   */
  private isSessionInfoAllowedForMember(
    auth: security.AuthContext,
    sessionId: string,
    info: TraceSessionAccessInfo,
  ): boolean {
    if (info.kind === undefined || info.kind === 'guest') return false;

    try {
      assertTraceRouteAllowed(auth, sessionId, info);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 无额外 flush 等待的内部存储统计聚合方法（供 `getTraceStats` 与 `pruneTraceStorage` 串行队列内复用，避免自死锁）。
   * @returns 当前存储统计快照。
   */
  private async collectStorageStatsInternal(): Promise<TraceStorageStats> {
    const eventRows = await this.ctx.db.query<{
      readonly eventCount?: unknown;      /** 事件总行数 */
      readonly sessionCount?: unknown;    /** 不同会话总数 */
    }>(
      'SELECT COUNT(*) AS eventCount, COUNT(DISTINCT `session_id`) AS sessionCount FROM `trace_events`',
    );
    const blobRows = await this.ctx.db.query<{
      readonly blobCount?: unknown;    /** 快照块总数 */
      readonly blobBytes?: unknown;    /** 快照总字节数 */
    }>(
      'SELECT COUNT(*) AS blobCount, COALESCE(SUM(`byte_len`), 0) AS blobBytes FROM `context_blobs`',
    );
    const orphanRows = await this.ctx.db.query<{
      readonly orphanBlobCount?: unknown;    /** 孤儿快照块数 */
    }>(
      'SELECT COUNT(*) AS orphanBlobCount FROM `context_blobs` b WHERE NOT EXISTS ('
        + 'SELECT 1 FROM `trace_events` e WHERE e.`blob_hash` = b.`hash`'
        + ')',
    );

    let dbFileBytes: number | null = null;
    let walFileBytes: number | null = null;
    const dbLocation = this.ctx.db.location.trim();
    if (this.ctx.db.dialect === 'sqlite' && dbLocation.length > 0 && dbLocation !== ':memory:') {
      dbFileBytes = readFileSizeOrNull(dbLocation);
      walFileBytes = readFileSizeOrNull(`${dbLocation}-wal`);
    }

    return {
      eventCount: Number(eventRows[0]?.eventCount ?? 0),               /** trace_events 总行数 */
      sessionCount: Number(eventRows[0]?.sessionCount ?? 0),           /** 含轨迹事件的不同会话数 */
      blobCount: Number(blobRows[0]?.blobCount ?? 0),                  /** context_blobs 总块数 */
      orphanBlobCount: Number(orphanRows[0]?.orphanBlobCount ?? 0),    /** 孤儿快照块数 */
      blobBytes: Number(blobRows[0]?.blobBytes ?? 0),                  /** 快照总字节数 */
      recordMode: this.recordMode,                                     /** 当前录制模式 */
      dbFileBytes,                                                     /** SQLite 主库字节大小 */
      walFileBytes,                                                    /** SQLite WAL 字节大小 */
    };
  }

  /**
   * 校验指定去重快照哈希是否归属至少一条可被普通成员访问的非访客且授权工作区可见的会话轨迹，
   * 防止 `member` 越权拉取仅属于 `guest` / `peer_`、管理员、未授权工作区或无主状态的底层快照。
   * @param hash 快照内容 SHA-256 哈希。
   * @param auth 当前请求鉴权上下文。
   * @param explicitSessionId 可选查询参数传入的所属会话 ID。
   * @returns 对非管理员成员允许访问返回 true。
   */
  private async isBlobAccessibleToMember(
    hash: string,
    auth: security.AuthContext,
    explicitSessionId?: string,
  ): Promise<boolean> {
    await this.flush();
    if (explicitSessionId !== undefined) {
      const cleanExplicitId = explicitSessionId.trim();
      if (cleanExplicitId.length === 0 || cleanExplicitId.startsWith('peer_')) return false;

      const explicitInfo = await this.resolveSessionAccessInfoAsync(cleanExplicitId);
      //G P0-3 + T1 fail-closed：无法正向核验非访客会话及工作区/归属可见性时一律拒绝。
      if (!this.isSessionInfoAllowedForMember(auth, cleanExplicitId, explicitInfo)) return false;

      const matchedRows = await this.ctx.db.query<{ session_id?: unknown }>(
        'SELECT `session_id` AS session_id FROM `trace_events`'
          + ' WHERE `blob_hash` = ? AND `session_id` = ? LIMIT 1',
        [hash, cleanExplicitId],
      );
      return matchedRows.length > 0;
    }

    const ownerRows = await this.ctx.db.query<{ session_id?: unknown }>(
      'SELECT DISTINCT `session_id` AS session_id FROM `trace_events` WHERE `blob_hash` = ?',
      [hash],
    );
    for (const row of ownerRows) {
      if (typeof row.session_id !== 'string') {
        continue;
      }
      const cleanSid = row.session_id.trim();
      if (cleanSid.length === 0 || cleanSid.startsWith('peer_')) {
        continue;
      }

      const sessionInfo = await this.resolveSessionAccessInfoAsync(cleanSid);
      //G P0-3 + T1 fail-closed：仅当会话正向证实为非访客且命中工作区与归属边界时放行。
      if (this.isSessionInfoAllowedForMember(auth, cleanSid, sessionInfo)) return true;
    }
    return false;
  }

  /**
   * 依据当前录制模式判定是否应当录制指定旁听事件：
   * `all` 模式全量录制；`on_demand` 模式仅在存在有效 `sessionId` 且该会话处于本轮 `#调试` / `debug: true`
   * 或在 `session.meta.traceEnabled` 中显式开启持续录制时放行，彻底杜绝无关全局快照膨胀数据库。
   * @param sessionId 关联会话 ID。
   * @param args 可选 Cordis 事件原始参数列表（直接携带 Session 实例时零查找即时感知）。
   * @returns 应当录制返回 true。
   */
  private shouldRecordPassiveEvent(sessionId: string | undefined, args?: readonly unknown[]): boolean {
    if (this.recordMode === 'all') return true;
    if (sessionId === undefined || sessionId.length === 0) return false;

    const activeTurnCount = this.activeDebugTurnCounts.get(sessionId) ?? 0;
    if (activeTurnCount > 0) return true;

    const sessionsSvc = this.ctx.get('sessions') as { get?(id: string): Session | undefined } | undefined;
    const memSession = sessionsSvc?.get?.(sessionId);
    if (memSession !== undefined) return memSession.getMeta<unknown>('traceEnabled') === true;

    if (args !== undefined && hasTraceEnabledMetaInArgs(args)) return true;

    return this.sessionTraceEnabledCache.get(sessionId) === true;
  }

  /**
   * 挂接非阻塞旁听监听：`internal/dispatch` 与 `trace/record`，严守“旁听异常永不拦正事”。
   */
  private attachPassiveListeners(): void {
    if (this.listenersAttached) return;

    this.listenersAttached = true;
    //M 1. 旁听全量 Cordis 事件派发（跳过 trace、trace/* 与 internal/* 防止自激死循环，按需门控落库）。
    this.ctx.on('internal/dispatch', (mode, event, args: unknown[]) => {
      if (this.disposed || this.inDispatchHook) return;
      if (typeof event !== 'string') return;

      if (
        event === 'trace'
        || event.startsWith('trace/')
        || event.startsWith('internal/')
        || event.startsWith('stackdoc/')
      ) {
        return;
      }

      this.inDispatchHook = true;
      try {
        if (event === 'swarm/patrol-dispatched' || event === 'ctlist/decision-created') {
          this.archSnapshots.recordPatrolEvent(event, args[0]);
        }
        const extracted = extractDispatchEvent(mode, event, args);
        if (!this.shouldRecordPassiveEvent(extracted.sessionId, args)) return;

        const callSite = getTraceCallSite();
        const seq = this.allocateNextSeq();
        const createdAt = Date.now();
        void this.enqueueWrite(
          seq,
          {
            sessionId: extracted.sessionId,
            eventName: event,
            kind: 'dispatch',
            source: callSite,
            facts: extracted.facts,
            snapshot: extracted.snapshot,
          },
          createdAt,
          true,
        );
      } catch (error: unknown) {
        const reason = sessionHelpers.getErrorSummary(error);
        console.warn(`[旁听异常:trace] 捕获事件 ${event} 失败，已跳过：${reason}`);
      } finally {
        this.inDispatchHook = false;
      }
    });

    //M 2. 旁听显式发出的 trace/record 自定义快照事件（如 context-fit 指标与提示词拼装轨迹）。
    this.ctx.on('trace/record', (payload: TraceRecordPayload) => {
      if (this.disposed) return;

      try {
        if (!checks.isRecord(payload) || typeof payload.eventName !== 'string' || payload.eventName.trim() === '') {
          return;
        }
        let targetSessionId: string | undefined;
        if (typeof payload.sessionId === 'string' && payload.sessionId.trim().length > 0) {
          targetSessionId = payload.sessionId.trim();
        }
        if (!this.shouldRecordPassiveEvent(targetSessionId)) return;

        const seq = this.allocateNextSeq();
        const createdAt = Date.now();
        void this.enqueueWrite(seq, payload, createdAt, true);
      } catch (error: unknown) {
        const reason = sessionHelpers.getErrorSummary(error);
        console.warn(`[旁听异常:trace] 捕获 trace/record 失败，已跳过：${reason}`);
      }
    });
  }

  /**
   * 同步分配全局单调递增整数序号。
   * @returns 严格递增的正整数 seq。
   */
  private allocateNextSeq(): number {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    return seq;
  }

  /**
   * 将事件脱敏、变量差分与落库写入排入 FIFO 串行链，确保 seq 顺序与数据库写入完全一致。
   * @param seq 已分配的单调序号。
   * @param input 事件载荷。
   * @param createdAt 事件触发毫秒时间戳。
   * @param swallowError 旁听通道为 true（出错仅打日志绝不抛出），显式调用为 false。
   * @returns 完成后的轨迹条目；旁听吞错失败时返回 undefined。
   */
  private enqueueWrite(
    seq: number,
    input: TraceRecordPayload,
    createdAt: number,
    swallowError: boolean,
  ): Promise<TraceEventItem | undefined> {
    const task = async (): Promise<TraceEventItem> => {
      return this.persistEvent(seq, input, createdAt);
    };
    const nextOperation = this.writeTail.then(task, task);
    this.writeTail = nextOperation.then(
      () => undefined,
      () => undefined,
    );

    if (swallowError) {
      return nextOperation.catch((error: unknown) => {
        const reason = sessionHelpers.getErrorSummary(error);
        console.warn(`[旁听异常:trace] 事件 ${input.eventName} 落库失败，已跳过：${reason}`);
        return undefined;
      });
    }
    return nextOperation;
  }

  /**
   * 执行单条轨迹事件的 SEC-02 脱敏、同会话变量差分计算、`context_blobs` 去重及事务入库。
   * @param seq 事件序号。
   * @param input 事件载荷。
   * @param createdAt 入库毫秒时间戳。
   * @returns 落库完成后的脱敏轨迹条目。
   */
  private async persistEvent(seq: number, input: TraceRecordPayload, createdAt: number): Promise<TraceEventItem> {
    const cleanEventName = input.eventName.trim();
    const cleanKind = input.kind.trim() || 'snapshot';
    const cleanSource = input.source.trim() || 'unknown';
    let sessionId: string | null = null;
    if (input.sessionId !== undefined && input.sessionId.trim().length > 0) {
      sessionId = input.sessionId.trim();
    }

    //M 1. 对关键变量 facts 强制执行 SEC-02 脱敏并归一化为纯字典对象。
    let rawFacts: Record<string, unknown> = {};
    if (checks.isRecord(input.facts)) {
      rawFacts = input.facts;
    }
    const sanitizedFactsRaw = sanitizeTraceValue(rawFacts);
    let maskedFacts: Record<string, unknown> = {};
    if (checks.isRecord(sanitizedFactsRaw)) {
      maskedFacts = sanitizedFactsRaw;
    }

    //M 2. 计算相比同会话历史发生变化的变量键列表 changedKeys（首步或无会话事件计全部键）。
    const changedKeys = await this.computeChangedKeys(sessionId, maskedFacts);

    //M 3. 对完整快照载荷执行 SEC-02 脱敏与 SHA-256 哈希去重准备。
    let blobRow: ContextBlobRow | undefined;
    let blobHash: string | null = null;
    if (input.snapshot !== undefined) {
      const preparedBlob = serializeSnapshotForBlob(input.snapshot);
      blobHash = preparedBlob.hash;
      blobRow = {
        hash: preparedBlob.hash,           /** SHA-256 内容主键 */
        content: preparedBlob.content,     /** 已脱敏快照正文 */
        byteLen: preparedBlob.byteLen,     /** UTF-8 字节长度 */
        createdAt,                         /** 首次入库毫秒时间戳 */
      };
    }

    const eventRow: TraceEventRow = {
      seq,                                                 /** 全局单调递增事件序号 */
      sessionId,                                           /** 关联会话 ID（可空） */
      eventName: cleanEventName,                           /** 事件名称 */
      kind: cleanKind,                                     /** 事件分类 */
      source: cleanSource,                                 /** 事件来源 */
      factsJson: canonicalJsonStringify(maskedFacts),      /** 脱敏关键变量 JSON */
      changedKeysJson: JSON.stringify(changedKeys),        /** 变化变量键名列表 JSON */
      blobHash,                                            /** 关联快照哈希（可空） */
      createdAt,                                           /** 入库毫秒时间戳 */
    };

    //M 4. 事务内去重落库 context_blobs（同内容仅存 1 份）并写入 trace_events。
    await this.ctx.db.transaction(async (tx) => {
      if (blobRow !== undefined) {
        await tx.upsert(schema.contextBlobsTable, blobRow, 'hash', []);
      }
      await tx.insert(schema.traceEventsTable, eventRow);
    });

    return {
      seq,
      sessionId,
      eventName: cleanEventName,
      kind: cleanKind,
      source: cleanSource,
      facts: maskedFacts,
      changedKeys,
      blobHash,
      createdAt,
    };
  }

  /**
   * 计算当前事件的关键变量相对于同会话此前最新状态的变化键名列表，并更新 LRU 缓存。
   * @param sessionId 会话 ID（为 null 时直接返回当前全部变量键）。
   * @param nextFacts 本步已脱敏的关键变量字典。
   * @returns 发生新增或值变更的键名数组。
   */
  private async computeChangedKeys(
    sessionId: string | null,
    nextFacts: Record<string, unknown>,
  ): Promise<string[]> {
    const factKeys = Object.keys(nextFacts);
    if (sessionId === null) return factKeys;

    let prevFacts = this.sessionFactsCache.get(sessionId);
    if (prevFacts === undefined) {
      //M 缓存未命中时从数据库回溯该会话近期变量快照并按 seq 升序叠合，保证跨重启后变化检测依然连续。
      prevFacts = {};
      const recentRows = await this.ctx.db.findMany(schema.traceEventsTable, {
        where: { sessionId },
        orderBy: 'seq',
        orderDir: 'desc',
        limit: 20,
      });
      for (let idx = recentRows.length - 1; idx >= 0; idx -= 1) {
        const rowFacts = parseSanitizedFactsJson(recentRows[idx].factsJson);
        for (const [key, entry] of Object.entries(rowFacts)) {
          prevFacts[key] = entry;
        }
      }
    }

    const changedKeys: string[] = [];
    for (const key of factKeys) {
      const nextVal = nextFacts[key];
      const hasPrev = Object.hasOwn(prevFacts, key);
      if (!hasPrev || canonicalJsonStringify(prevFacts[key]) !== canonicalJsonStringify(nextVal)) {
        changedKeys.push(key);
      }
      prevFacts[key] = nextVal;
    }

    sessionHelpers.touchLruEntry(this.sessionFactsCache, sessionId, prevFacts);
    if (this.sessionFactsCache.size > MAX_CACHED_SESSIONS) {
      const oldestKey = this.sessionFactsCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessionFactsCache.delete(oldestKey);
      }
    }
    return changedKeys;
  }
}

/**
 * 挂载 trace 插件并异步完成 `#762` schema_version 校验与旁听器装配（支持可选 `recordMode: 'on_demand' | 'all'`）。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  const recordMode = resolveTraceRecordMode(rawConfig, ctx.resources.config.raw);
  const service = new TraceService(ctx, recordMode);
  await service.init();
}
