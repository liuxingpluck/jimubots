/**
 * JimuBots v0.8.041 架构画布 4 链路历次历史持久化采集与严格脱敏快照聚合器：
 * 1. 在 `ready` 生命周期自动记录每次启动历史并持久化至 `<dataDir>/data/arch_boot_history.json`（保留最近 20 次）；
 * 2. 非阻塞旁听巡检派发与决策卡创建事件并落盘至 `<dataDir>/data/arch_patrol_history.json`；
 * 3. 从 `trace_events` + `context_blobs` + `sessions` 聚合最近 N 次 `#debug` 消息回放，叠加运行时基础参数；
 * 4. 聚合实时日志追踪与 SSE 推送批次摘要，读取可选 `webApi.getSseRuntimeStats()` 在线客户端数与 seq 范围；
 * 5. 全量字段与文本递归强脱敏（api_key/secret/token/password/authorization/cookie/sk-* 一律替换为 ***REDACTED***）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type {
  ArchPluginMountState,
  ArchPluginSummary,
  PluginContractSnapshot,
} from '../../types/PluginContract.ts';
import * as checks from '../../utils/Checks.ts';
import * as pluginContractRegistry from '../../utils/PluginContractRegistry.ts';
import * as security from '../../utils/Security.ts';
import * as versionMod from '../../utils/Version.ts';
import type { TraceEventItem, TraceStorageStats } from './index.ts';

export type { ArchPluginMountState, ArchPluginSummary, PluginContractSnapshot };

/** 持久化启动历史文件名（存放于 `<dataDir>/data/` 目录）。 */
const BOOT_HISTORY_FILE_NAME = 'arch_boot_history.json';

/** 持久化巡检历史文件名（存放于 `<dataDir>/data/` 目录）。 */
const PATROL_HISTORY_FILE_NAME = 'arch_patrol_history.json';

/** 持久化历史保留最大条数上限。 */
const MAX_PERSISTED_HISTORY = 20;

/** 脱敏递归最大深度上限。 */
const MAX_REDACT_DEPTH = 12;

/** 单条预览字符串最大展示字符数。 */
const MAX_PREVIEW_LEN = 220;

/** 统一架构快照脱敏占位符。 */
export const ARCH_REDACTED_VALUE = '***REDACTED***';

/** 额外强制脱敏字段名集合（与 `security.isSensitiveKeyName` 叠加兜底）。 */
const EXTRA_SENSITIVE_KEY_NAMES = new Set([
  'api_key',
  'apikey',
  'api_keys',
  'secret',
  'app_secret',
  'appsecret',
  'token',
  'worker_token',
  'workertoken',
  'password',
  'passwd',
  'passphrase',
  'authorization',
  'cookie',
  'cookies',
  'set-cookie',
  'set_cookie',
  'access_token',
  'refresh_token',
  'client_secret',
  'private_key',
  'encrypt_key',
  'verification_token',
]);

/** 巡检原始载荷单条字符串裁剪上限（防大载荷撑爆持久化 JSON）。 */
const MAX_PATROL_RAW_STRING_LEN = 320;

/** 巡检原始载荷对象最大保留键数上限。 */
const MAX_PATROL_RAW_KEYS = 24;

/** 巡检原始载荷数组最大保留元素数上限。 */
const MAX_PATROL_RAW_ARRAY_ITEMS = 16;

/** 巡检原始载荷最大递归裁剪深度。 */
const MAX_PATROL_RAW_DEPTH = 4;

/** 匹配 PEM 格式私钥块的正则（覆盖 RSA / EC / OPENSSH / ENCRYPTED 等各类 PRIVATE KEY）。 */
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu;

/** 匹配 URL 内嵌用户名与密码凭证（http/https/socks5/socks5h/ws/wss）的正则。 */
const URL_CREDENTIALS_RE = /(\b(?:https?|socks5h?|wss?):\/\/)([^:@/\s]+):([^@/\s]+)@/giu;

/** 匹配裸三段 JWT（eyJ...）的正则。 */
const RAW_JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;

/** 匹配裸密钥前缀（`sk-*`、`ghp_*`、`gho_*`、`github_pat_*`、`xoxb-*`、`xoxp-*`、`glpat-*`、`AKIA*`）的正则。 */
const RAW_SECRET_PREFIX_RE = new RegExp(
  '\\b(?:sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|'
    + 'xoxb-[A-Za-z0-9-]{8,}|xoxp-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16})\\b',
  'gu',
);

/** 匹配 Bearer / Basic 认证头的正则。 */
const AUTH_SCHEME_SECRET_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配 Cookie / Set-Cookie 头部或赋值串整行（防 `;` 截断导致后续 `sid=...` 漏网）。 */
const COOKIE_INLINE_RE = /\b(set-cookie|cookie)\s*[:=]\s*[^\r\n]+/giu;

/** 匹配内联键值对敏感赋值的正则（对齐 Security.ts 全量驼峰/蛇形键名，并兼容转义引号 `\"`）。 */
const KV_SECRET_RE = new RegExp(
  '((?:\\\\"|["\'])?(?:password_scrypt|password_sha256|password|passwd|passphrase|'
    + 'api_key|apiKey|apikey|api_keys|apiKeys|app_secret|appSecret|access_token|accessToken|'
    + 'refresh_token|refreshToken|verification_token|verificationToken|worker_token|workerToken|'
    + 'encrypt_key|encryptKey|client_secret|clientSecret|private_key|privateKey|'
    + 'secret|token|authorization|set-cookie|set_cookie|cookie|cookies)(?:\\\\"|["\'])?\\s*[:=]\\s*)'
    + '(?:\\\\"((?:(?!\\\\")[^\\r\\n])*)\\\\"|"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|'
    + '((?:(?!\\\\["\'])[^\\s,;}\\]"\'\\r\\n])+))',
  'giu',
);

/** CLI 短标志中需要脱敏值的固定集合（-t / -k / -p）。 */
const SENSITIVE_CLI_SHORT_FLAGS = new Set(['-t', '-k', '-p']);

/** 匹配任意携带敏感关键词的 CLI 标志（--token / -k / --auth-header / --cookie 等）。 */
const SENSITIVE_CLI_FLAG_RE = /^--?.*(?:token|secret|key|pass|auth|cookie)/iu;

/** 合法架构链路 ID 白名单集合（用于持久化历史文件严格结构校验）。 */
const VALID_ARCH_CHAIN_IDS = new Set<ArchChainId>(['boot', 'channel', 'patrol', 'trace']);

/** 架构画布四条核心链路标识类型。 */
export type ArchChainId = 'boot' | 'channel' | 'patrol' | 'trace';

/** 单个节点在一次真实运行中的脱敏变量与耗时快照。 */
export interface ArchNodeLiveValue {
  readonly hit: boolean;                           /** 本次运行是否真实命中该节点 */
  readonly hitCount?: number;                      /** 本次运行命中次数 */
  readonly durationMs?: number;                    /** 本次运行耗时毫秒数（可选） */
  readonly status?: string;                        /** 节点执行状态摘要（如 ok / done / running） */
  readonly fields: Record<string, unknown>;        /** 节点核心属性与变量的已脱敏键值表 */
  readonly raw?: unknown;                          /** 可选脱敏后的完整原始载荷（供检查器折叠展开） */
}

/** 当前/关联启动的运行时基础参数（自动叠加至消息、巡检与推流回放记录）。 */
export interface ArchRuntimeBase {
  readonly bootId: string;                         /** 关联启动记录唯一 ID */
  readonly version: string;                        /** 平台版本号 */
  readonly host: string;                           /** 监听宿主地址 */
  readonly port: number;                           /** 实际监听端口 */
  readonly dataDirName: string;                    /** 运行时数据目录名称 */
  readonly pluginCount: number;                    /** 已加载插件数量 */
  readonly botCount: number;                       /** 已配置机器人数量 */
  readonly workspaceCount: number;                 /** 已授权工作区数量 */
  readonly feishuChannelCount: number;             /** 已启用飞书通道数量 */
  readonly webEnabled: boolean;                    /** 网页控制台接口是否已启用 */
  readonly recordMode: string;                     /** 当前 trace 录制模式 */
  readonly startedAt: number;                      /** 启动完成毫秒时间戳 */
}

/** 架构画布单条历次运行历史快照记录（4 大链路统一数据结构）。 */
export interface ArchSnapshotRecord {
  readonly id: string;                                         /** 记录唯一主键 ID */
  readonly chainId: ArchChainId;                               /** 归属链路 ID（boot / channel / patrol / trace） */
  readonly label: string;                                      /** 下拉选择器可读中文标签 */
  readonly summary: string;                                    /** 一句话本次运行摘要 */
  readonly timestamp: number;                                  /** 记录生成毫秒时间戳 */
  readonly durationMs?: number;                                /** 本次链路总耗时毫秒数（可选） */
  readonly sessionId?: string;                                 /** 关联会话 ID（消息/推流链路可选） */
  readonly version?: string;                                   /** 关联内核版本号 */
  readonly runtimeBase?: ArchRuntimeBase;                      /** 叠加展示的运行时基础参数 */
  readonly hitNodeIds: readonly string[];                      /** 本次运行真实命中的画布节点 ID 列表 */
  readonly hitEdgeIds: readonly string[];                      /** 本次运行真实经过的画布连线 ID 列表 */
  readonly nodeValues: Record<string, ArchNodeLiveValue>;      /** 节点 ID → 实时变量与属性脱敏值映射 */
}

/** `GET /api/arch/snapshots` 四大链路聚合响应体。 */
export interface ArchSnapshotsPayload {
  readonly ok: boolean;                                                          /** 请求成功标记 */
  readonly generatedAt: number;                                                  /** 聚合快照生成毫秒时间戳 */
  readonly version: string;                                                      /** 当前服务端版本号 */
  readonly recordMode: string;                                                   /** 当前 trace 录制模式 */
  readonly currentBootId: string;                                                /** 当前进程启动 ID */
  readonly runtimeBase: ArchRuntimeBase;                                         /** 当前运行时基础参数 */
  readonly plugins: readonly ArchPluginSummary[];                                /** 内置插件运行状态与静态契约汇总 */
  readonly pluginContracts: Readonly<Record<string, PluginContractSnapshot>>;    /** 插件名 → 静态契约快速查表 */
  readonly boots: readonly ArchSnapshotRecord[];                                 /** 链路 1：历次启动与装配历史 */
  readonly messages: readonly ArchSnapshotRecord[];                              /** 链路 2：历次 #debug 消息收发回放 */
  readonly patrols: readonly ArchSnapshotRecord[];                               /** 链路 3：历次定时巡检与自动派单历史 */
  readonly streams: readonly ArchSnapshotRecord[];                               /** 链路 4：历次日志追踪与网页推流摘要 */
}

/** `WebApiService` 可选暴露的 SSE 运行态统计快照接口。 */
export interface WebApiSseRuntimeStats {
  readonly activeClients: number;                              /** 当前在线 SSE 客户端连接数 */
  readonly activeSessions: readonly string[];                  /** 当前存在活跃 SSE 订阅的会话 ID 列表 */
  readonly totalConnections: number;                           /** 本次启动累计建立的 SSE 连接总数 */
  readonly totalFramesSent: number;                            /** 本次启动累计发出的 SSE 帧总数 */
  readonly recentSessions: readonly {
    readonly sessionId: string;                                /** 最近建立过 SSE 流的会话 ID */
    readonly connectedAt: number;                              /** 建立连接毫秒时间戳 */
    readonly lastSeq: number;                                  /** 该连接最近推送到的事件序号 */
  }[];                                                         /** 最近 SSE 推送会话摘要清单 */
}

/** 构造 `ArchSnapshotsPayload` 的查询选项（单对象入参）。 */
export interface BuildArchSnapshotsInput {
  readonly limit: number;                                                  /** 每条链路最多返回条数上限 */
  readonly isAdmin: boolean;                                               /** 调用者是否为管理员（非管理员过滤 guest/peer_） */
  readonly stats: TraceStorageStats;                                       /** 当前 trace 存储统计快照 */
  readonly traceEvents: readonly TraceEventItem[];                         /** 最近轨迹事件列表（倒序或升序均可） */
  readonly loadBlobText: (hash: string) => Promise<string | undefined>;    /** 按哈希读取已脱敏快照正文回调 */
}

/** 数据库 `sessions` 表只读元数据行（用于丰富 `#debug` 消息回放信息）。 */
interface SessionMetaRow extends Record<string, unknown> {
  readonly id?: unknown;            /** 会话主键 ID */
  readonly bot_id?: unknown;        /** 机器人 ID */
  readonly bot_name?: unknown;      /** 机器人名称 */
  readonly workspace?: unknown;     /** 绑定工作区 */
  readonly model?: unknown;         /** 模型标识 */
  readonly state?: unknown;         /** 会话状态 */
  readonly steps?: unknown;         /** 累计步数 */
  readonly reply?: unknown;         /** 回复正文 */
  readonly kind?: unknown;          /** 会话类型 */
  readonly updated_at?: unknown;    /** 最近更新时间戳 */
}

/**
 * 判断字段键名是否必须执行架构快照强脱敏。
 * @param key 字段名称。
 * @returns 需要强制脱敏返回 true。
 */
export function isArchSensitiveKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (lower.length === 0) return false;
  if (EXTRA_SENSITIVE_KEY_NAMES.has(lower)) return true;
  if (lower.includes('cookie')) return true;

  return security.isSensitiveKeyName(key);
}

/**
 * 对任意纯文本字符串执行严格凭证脱敏（覆盖 PEM 私钥、URL 内嵌密码、JWT、常见前缀 Token、Bearer/Basic、整行 Cookie 及转义 JSON/KV 键值对）。
 * @param rawText 原始字符串。
 * @returns 严格脱敏后的字符串。
 */
export function redactArchString(rawText: string): string {
  if (rawText.length === 0 || rawText === ARCH_REDACTED_VALUE) return rawText;

  let cleaned = rawText.replace(PEM_PRIVATE_KEY_RE, ARCH_REDACTED_VALUE);
  cleaned = cleaned.replace(URL_CREDENTIALS_RE, `$1$2:${ARCH_REDACTED_VALUE}@`);
  cleaned = cleaned.replace(RAW_JWT_RE, ARCH_REDACTED_VALUE);
  cleaned = cleaned.replace(RAW_SECRET_PREFIX_RE, ARCH_REDACTED_VALUE);
  cleaned = cleaned.replace(AUTH_SCHEME_SECRET_RE, `$1 ${ARCH_REDACTED_VALUE}`);
  cleaned = cleaned.replace(COOKIE_INLINE_RE, `$1: ${ARCH_REDACTED_VALUE}`);
  cleaned = cleaned.replace(
    KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      escapedDoubleQuoted: string | undefined,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (escapedDoubleQuoted !== undefined) {
        if (escapedDoubleQuoted.length === 0 || escapedDoubleQuoted === ARCH_REDACTED_VALUE) {
          return fullMatch;
        }

        return `${prefix}\\"${ARCH_REDACTED_VALUE}\\"`;
      }
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === ARCH_REDACTED_VALUE) return fullMatch;

        return `${prefix}"${ARCH_REDACTED_VALUE}"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === ARCH_REDACTED_VALUE) return fullMatch;

        return `${prefix}'${ARCH_REDACTED_VALUE}'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === ARCH_REDACTED_VALUE) {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}${ARCH_REDACTED_VALUE}`;
    },
  );
  return cleaned;
}

/**
 * 内部递归脱敏实现（防循环引用、防原型污染、限深 12 层）。
 * @param value 待脱敏任意值。
 * @param seen 循环引用集合。
 * @param depth 当前递归层级。
 * @returns 安全无敏感凭证的纯 JSON 值。
 */
function redactArchValueInner(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return redactArchString(value);
  if (typeof value === 'boolean') return value;

  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;

    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (depth >= MAX_REDACT_DEPTH) return '[MaxDepth]';

  if (value instanceof Date) return value.toISOString();

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactArchString(value.message),
    };
  }
  if (typeof value !== 'object') return '[Unsupported]';
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactArchValueInner(item, seen, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined || typeof entry === 'function') {
        continue;
      }
      if (isArchSensitiveKey(key)) {
        if (typeof entry === 'string' && entry.trim().length === 0) {
          out[key] = '';
          continue;
        }
        out[key] = ARCH_REDACTED_VALUE;
        continue;
      }
      out[key] = redactArchValueInner(entry, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * 对任意架构快照对象执行全量递归密钥脱敏（所有敏感键与 `sk-*` 值一律替换为 `***REDACTED***`）。
 * @param value 原始对象或数组。
 * @returns 深拷贝且完全脱敏后的安全值。
 */
export function redactArchValue<T>(value: T): T {
  return redactArchValueInner(value, new WeakSet<object>(), 0) as T;
}

/**
 * 判断单个 CLI 标志名是否携带敏感凭证语义（覆盖 `-t` / `-k` / `-p` 及含 token/secret/key/pass/auth/cookie 的标志）。
 * @param rawFlag 命令行标志名（不含 `=` 右值）。
 * @returns 命中敏感标志返回 true。
 */
function isSensitiveCliFlag(rawFlag: string): boolean {
  const lower = rawFlag.trim().toLowerCase();
  if (SENSITIVE_CLI_SHORT_FLAGS.has(lower)) return true;

  return SENSITIVE_CLI_FLAG_RE.test(lower);
}

/**
 * 对 CLI 参数数组进行全量通用脱敏清洗：
 * 识别 `-t`/`-k`/`-p` 及所有含 token/secret/key/pass/auth/cookie 的标志与 `=` 赋值，并对所有项叠加 `redactArchString`。
 * @param rawArgv 原始命令行参数数组。
 * @returns 脱敏后的参数数组。
 */
export function redactCliArgv(rawArgv: readonly string[]): string[] {
  const safeArgs: string[] = [];
  let redactNext = false;
  for (const rawItem of rawArgv) {
    if (redactNext) {
      safeArgs.push(ARCH_REDACTED_VALUE);
      redactNext = false;
      continue;
    }

    const eqIdx = rawItem.indexOf('=');
    if (eqIdx > 0) {
      const flagPart = rawItem.slice(0, eqIdx);
      if (isSensitiveCliFlag(flagPart)) {
        safeArgs.push(`${redactArchString(flagPart)}=${ARCH_REDACTED_VALUE}`);
        continue;
      }
      safeArgs.push(redactArchString(rawItem));
      continue;
    }

    if (isSensitiveCliFlag(rawItem)) {
      safeArgs.push(redactArchString(rawItem));
      redactNext = true;
      continue;
    }

    safeArgs.push(redactArchString(rawItem));
  }
  return safeArgs;
}

/**
 * 截断并脱敏文本用于节点预览展示。
 * @param rawText 原始文本。
 * @param maxLen 最大长度（默认 220）。
 * @returns 脱敏截断后的单行或精简文本。
 */
function toSafePreview(rawText: string, maxLen = MAX_PREVIEW_LEN): string {
  const scrubbed = redactArchString(rawText).replace(/\s+/gu, ' ').trim();
  if (scrubbed.length <= maxLen) return scrubbed;

  return `${scrubbed.slice(0, maxLen)}…`;
}

/**
 * 格式化紧凑时间戳字符串（如 `11-28 21:14:05`）用于历史下拉展示。
 * @param timestampMs 毫秒时间戳。
 * @returns 紧凑本地时间文本。
 */
function formatCompactTime(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * 递归裁剪巡检原始载荷体积与嵌套深度（单串限长、键数/数组限宽、深层折叠），防止巨型事件撑爆持久化历史文件。
 * @param value 已脱敏的原始巡检载荷值。
 * @param depth 当前递归深度。
 * @returns 裁剪限长后的安全结构。
 */
function trimPatrolRawPayload(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    if (value.length <= MAX_PATROL_RAW_STRING_LEN) return value;

    return `${value.slice(0, MAX_PATROL_RAW_STRING_LEN)}…[truncated:${String(value.length)}]`;
  }
  if (depth >= MAX_PATROL_RAW_DEPTH) return '[TrimmedDepth]';

  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_PATROL_RAW_ARRAY_ITEMS).map((item) => trimPatrolRawPayload(item, depth + 1));
    if (value.length > MAX_PATROL_RAW_ARRAY_ITEMS) {
      sliced.push(`…[+${String(value.length - MAX_PATROL_RAW_ARRAY_ITEMS)} items]`);
    }
    return sliced;
  }
  if (!checks.isRecord(value)) return '[Unsupported]';

  const entries = Object.entries(value);
  const out: Record<string, unknown> = {};
  const limit = Math.min(entries.length, MAX_PATROL_RAW_KEYS);
  for (let idx = 0; idx < limit; idx += 1) {
    const [k, v] = entries[idx];
    out[k] = trimPatrolRawPayload(v, depth + 1);
  }
  if (entries.length > MAX_PATROL_RAW_KEYS) {
    out._truncatedKeys = entries.length - MAX_PATROL_RAW_KEYS;
  }
  return out;
}

/**
 * 校验未知对象是否满足 `ArchSnapshotRecord` 完整运行期结构契约（严格核验数组、字符串与 nodeValues.fields）。
 * @param candidate 待检验的原始 JSON 条目。
 * @returns 结构完整合法返回 true，残缺记录返回 false。
 */
function isValidPersistedSnapshotRecord(candidate: unknown): candidate is ArchSnapshotRecord {
  if (!checks.isRecord(candidate)) return false;
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) return false;
  if (typeof candidate.label !== 'string' || typeof candidate.summary !== 'string') return false;
  if (!checks.isRecord(candidate.nodeValues)) return false;

  if (typeof candidate.chainId !== 'string' || !VALID_ARCH_CHAIN_IDS.has(candidate.chainId as ArchChainId)) {
    return false;
  }
  if (typeof candidate.timestamp !== 'number' || !Number.isFinite(candidate.timestamp)) {
    return false;
  }
  if (!Array.isArray(candidate.hitNodeIds) || !candidate.hitNodeIds.every((id) => typeof id === 'string')) {
    return false;
  }
  if (!Array.isArray(candidate.hitEdgeIds) || !candidate.hitEdgeIds.every((id) => typeof id === 'string')) {
    return false;
  }

  for (const nodeVal of Object.values(candidate.nodeValues)) {
    if (!checks.isRecord(nodeVal) || typeof nodeVal.hit !== 'boolean' || !checks.isRecord(nodeVal.fields)) {
      return false;
    }
  }
  return true;
}

/**
 * 安全读取并严格校验磁盘 JSON 历史记录数组（文件缺失、损坏或残缺条目自动跳过，绝不崩溃）。
 * @param filePath 历史 JSON 文件绝对路径。
 * @returns 经过结构校验与二次脱敏的快照记录数组。
 */
export function readPersistedHistoryFile(filePath: string): ArchSnapshotRecord[] {
  try {
    if (!fs.existsSync(filePath)) return [];

    const raw = fs.readFileSync(filePath, 'utf8');
    if (raw.trim().length === 0) return [];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const valid: ArchSnapshotRecord[] = [];
    for (const item of parsed) {
      if (!isValidPersistedSnapshotRecord(item)) {
        continue;
      }
      valid.push(redactArchValue(item));
    }
    return valid.slice(0, MAX_PERSISTED_HISTORY);
  } catch {
    return [];
  }
}

/**
 * 将已脱敏的历史快照数组原子写入目标 JSON 文件（临时文件附带随机十六进制后缀，异常时自动清理防残留）。
 * @param filePath 历史 JSON 文件绝对路径。
 * @param records 待持久化的快照数组（最新在前）。
 */
function writePersistedHistoryFile(filePath: string, records: readonly ArchSnapshotRecord[]): void {
  let tmpPath = '';
  try {
    const dirPath = path.dirname(filePath);
    fs.mkdirSync(dirPath, { recursive: true });
    const safeRecords = redactArchValue(records.slice(0, MAX_PERSISTED_HISTORY));
    const randHex = crypto.randomBytes(4).toString('hex');
    tmpPath = `${filePath}.${String(process.pid)}.${String(Date.now())}.${randHex}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(safeRecords, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (error: unknown) {
    if (tmpPath.length > 0) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        //G 清理残留临时文件失败时静默忽略，不掩盖原始写入告警。
      }
    }
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    console.warn(`[arch-snapshot] 持久化历史文件失败（已跳过）：${reason}`);
  }
}

/**
 * 统计当前配置中已启用的飞书通道应用数量。
 * @param cfg 当前已校验配置快照。
 * @returns 已启用飞书应用通道数。
 */
function countEnabledFeishuChannels(cfg: checks.JimuConfig): number {
  const feishuPlugin = cfg.plugins.find((entry) => entry.name === 'feishu');
  if (feishuPlugin === undefined) return 0;

  let rawFeishuCfg: unknown = feishuPlugin.config;
  if (rawFeishuCfg === undefined && checks.isRecord(cfg.raw)) {
    const rawChannels = cfg.raw.channels;
    if (checks.isRecord(rawChannels) && checks.isRecord(rawChannels.feishu)) {
      rawFeishuCfg = rawChannels.feishu;
    }
    if (rawFeishuCfg === undefined) {
      rawFeishuCfg = cfg.raw.feishu;
    }
  }
  if (!checks.isRecord(rawFeishuCfg)) return 1;

  if (Array.isArray(rawFeishuCfg.apps) && rawFeishuCfg.apps.length > 0) {
    const enabledCount = rawFeishuCfg.apps.filter(
      (app) => checks.isRecord(app) && app.enabled !== false,
    ).length;
    if (enabledCount > 0) return enabledCount;

    return 0;
  }
  if (rawFeishuCfg.enabled === false) return 0;

  return 1;
}

/**
 * 判定目标会话是否属于受限访客会话（非管理员成员必须过滤）。
 * @param sessionId 会话 ID。
 * @param sessionKind 会话类型。
 * @returns 属于 guest 或 `peer_` 隔离会话返回 true。
 */
function isGuestOrPeerSession(sessionId: string, sessionKind?: string): boolean {
  const lower = sessionId.trim().toLowerCase();
  if (lower.startsWith('peer_')) return true;

  return sessionKind === 'guest';
}

/**
 * 提取一条 `RuntimeConfig` 强脱敏结构摘要（展示服务器、插件、机器人、工作区与供应商结构且绝不外泄密钥）。
 * @param cfg 当前已校验配置快照。
 * @returns 已递归脱敏的配置摘要对象。
 */
function buildRedactedConfigSummary(cfg: checks.JimuConfig): Record<string, unknown> {
  const providerEntries: Record<string, unknown> = {};
  for (const [providerId, providerCfg] of Object.entries(cfg.providers)) {
    providerEntries[providerId] = {
      api: providerCfg.api,
      base_url: providerCfg.baseUrl,
      api_key: ARCH_REDACTED_VALUE,
      modelCount: providerCfg.models.length,
      models: providerCfg.models.slice(0, 8),
    };
  }

  let serverTokenMask = '(unset)';
  if (cfg.server.token.length > 0) {
    serverTokenMask = ARCH_REDACTED_VALUE;
  }
  let workerTokenMask = '(unset)';
  if (cfg.server.workerToken.length > 0) {
    workerTokenMask = ARCH_REDACTED_VALUE;
  }

  return redactArchValue({
    server: {
      host: cfg.server.host,
      port: cfg.server.port,
      token: serverTokenMask,
      workerToken: workerTokenMask,
    },
    plugins: cfg.plugins.map((entry) => entry.name),
    bots: cfg.bots.map((bot) => ({
      id: bot.id,
      name: bot.name,
      model: bot.model,
      workspace: bot.workspace,
    })),
    workspaces: Object.keys(cfg.workspaces),
    providers: providerEntries,
  });
}

/**
 * 架构画布 4 链路历次历史采集与脱敏快照聚合服务（由 `TraceService` 持有，零侵入核心骨架）。
 */
export class ArchSnapshotCollector {
  private readonly ctx: cordis.Context;                             /** Cordis 上下文句柄 */
  private readonly getRecordMode: () => string;                     /** 获取当前 trace 录制模式回调 */
  private mountedServer: JimuHttpServer | undefined;                /** 已挂载的 HTTP 服务实例 */
  private currentBootId: string;                                    /** 当前进程启动记录 ID */
  private currentRuntimeBase: ArchRuntimeBase;                      /** 当前进程运行时基础参数 */
  private bootHistory: ArchSnapshotRecord[] = [];                   /** 内存缓存的历次启动历史（最新在前） */
  private patrolHistory: ArchSnapshotRecord[] = [];                 /** 内存缓存的历次巡检历史（最新在前） */
  private bootRecorded = false;                                     /** 当前进程是否已完成启动落盘 */

  /**
   * 构造架构快照采集器并加载磁盘已有历史。
   * @param ctx Cordis 上下文。
   * @param getRecordMode 获取当前 trace 录制模式函数。
   */
  constructor(ctx: cordis.Context, getRecordMode: () => string) {
    this.ctx = ctx;
    this.getRecordMode = getRecordMode;
    this.currentBootId = `boot_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    this.currentRuntimeBase = this.buildRuntimeBaseSnapshot(Date.now());
    this.bootHistory = readPersistedHistoryFile(this.getBootHistoryPath());
    this.patrolHistory = readPersistedHistoryFile(this.getPatrolHistoryPath());
  }

  /**
   * 绑定当前运行的 `JimuHttpServer` 实例（由 `http/register` 回调调用）。
   * @param server Fastify HTTP 服务句柄。
   */
  attachServer(server: JimuHttpServer): void {
    this.mountedServer = server;
    this.currentRuntimeBase = this.buildRuntimeBaseSnapshot(this.currentRuntimeBase.startedAt);
  }

  /**
   * 在 `ready` 事件到来时采集并持久化本次启动的完整脱敏快照（幂等，单次进程仅落盘 1 条）。
   * @param rawArgv 透传给 `ready` 事件的命令行参数数组。
   */
  recordBootReady(rawArgv: readonly string[]): void {
    if (this.bootRecorded) return;

    this.bootRecorded = true;
    const nowMs = Date.now();
    const cfg = this.ctx.resources.config;
    const safeArgv = redactCliArgv(rawArgv);
    const runtimeBase = this.buildRuntimeBaseSnapshot(nowMs);
    this.currentRuntimeBase = runtimeBase;

    const pluginStatuses = this.ctx.resources.pluginStatus.map((item) => ({
      name: item.name,
      state: item.state,
      error: item.error,
    }));
    const loadedPlugins = pluginStatuses.filter((item) => item.state === 'ok').map((item) => item.name);
    const failedPlugins = pluginStatuses.filter((item) => item.state === 'failed').map((item) => item.name);
    const hasWebApi = loadedPlugins.includes('web-api') || this.ctx.get('webApi') !== undefined;

    let subcommand = 'serve';
    if (safeArgv.length > 0 && !safeArgv[0].startsWith('-')) {
      subcommand = safeArgv[0];
    }

    const hitNodeIds: string[] = [
      'boot-cli-argv',
      'boot-parse-cli',
      'boot-runtime-config',
      'boot-load-plugins',
      'boot-event-ready',
      'boot-http-bots',
    ];
    const hitEdgeIds: string[] = [
      'edge-boot-1',
      'edge-boot-2',
      'edge-boot-3',
      'edge-boot-4',
      'edge-boot-5',
    ];
    if (hasWebApi) {
      hitNodeIds.push('boot-http-gzip');
      hitEdgeIds.push('edge-boot-6');
    }

    const redactedCfg = buildRedactedConfigSummary(cfg);
    const botNames = cfg.bots.map((bot) => `${bot.name}(${bot.id})`);
    const workspaceNames = Object.keys(cfg.workspaces);

    let loadPluginsStatus = 'all_ok';
    if (failedPlugins.length > 0) {
      loadPluginsStatus = 'partial';
    }
    let httpStatus = 'embedded';
    if (this.mountedServer !== undefined) {
      httpStatus = 'listening';
    }

    const nodeValues: Record<string, ArchNodeLiveValue> = {
      'boot-cli-argv': {
        hit: true,
        hitCount: 1,
        status: 'captured',
        fields: {
          'argv[0]': subcommand,
          '--host': runtimeBase.host,
          '--port': runtimeBase.port,
          '--data': runtimeBase.dataDirName,
          rawCount: safeArgv.length,
        },
        raw: { argv: safeArgv },
      },
      'boot-parse-cli': {
        hit: true,
        hitCount: 1,
        status: 'ok',
        fields: {
          host: runtimeBase.host,
          port: runtimeBase.port,
          dataDirName: runtimeBase.dataDirName,
          configLoaded: fs.existsSync(this.ctx.resources.configPath),
        },
      },
      'boot-runtime-config': {
        hit: true,
        hitCount: 1,
        status: 'frozen',
        fields: {
          server: `${runtimeBase.host}:${String(runtimeBase.port)}`,
          plugins: `${String(loadedPlugins.length)} 个插件`,
          bots: botNames.join('、') || '0 个',
          workspaces: workspaceNames.join('、') || 'default',
          providers: `${String(Object.keys(cfg.providers).length)} 个供应商`,
        },
        raw: redactedCfg,
      },
      'boot-load-plugins': {
        hit: true,
        hitCount: loadedPlugins.length,
        status: loadPluginsStatus,
        fields: {
          loadedCount: loadedPlugins.length,
          failedCount: failedPlugins.length,
          orderedPlugins: loadedPlugins.join(', '),
        },
        raw: { pluginStatus: pluginStatuses },
      },
      'boot-event-ready': {
        hit: true,
        hitCount: 1,
        status: 'emitted',
        fields: {
          eventName: 'ready',
          bootId: this.currentBootId,
          version: runtimeBase.version,
          argv: safeArgv.join(' ') || '(default)',
        },
      },
      'boot-http-bots': {
        hit: true,
        hitCount: 1,
        status: httpStatus,
        fields: {
          listenAddr: `${runtimeBase.host}:${String(runtimeBase.port)}`,
          botCount: runtimeBase.botCount,
          feishuChannels: runtimeBase.feishuChannelCount,
          webEnabled: runtimeBase.webEnabled,
        },
        raw: {
          bots: cfg.bots.map((bot) => ({ id: bot.id, name: bot.name, model: bot.model, workspace: bot.workspace })),
        },
      },
    };

    if (hasWebApi) {
      nodeValues['boot-http-gzip'] = {
        hit: true,
        hitCount: 1,
        status: 'mounted',
        fields: {
          minPayloadBytes: 1024,
          sseExcluded: true,
          rfc9110Vary: 'Accept-Encoding',
        },
      };
    }

    const bootHistoryPath = this.getBootHistoryPath();
    const latestDiskBoots = readPersistedHistoryFile(bootHistoryPath);
    const mergedExistingBoots: ArchSnapshotRecord[] = [];
    const seenBootIds = new Set<string>([this.currentBootId]);
    for (const item of [...latestDiskBoots, ...this.bootHistory]) {
      if (seenBootIds.has(item.id)) {
        continue;
      }
      seenBootIds.add(item.id);
      mergedExistingBoots.push(item);
    }

    const nextIndex = mergedExistingBoots.length + 1;
    const bootRecord: ArchSnapshotRecord = redactArchValue({
      id: this.currentBootId,
      chainId: 'boot',
      label: `启动 #${String(nextIndex)} · v${runtimeBase.version} · ${formatCompactTime(nowMs)}`,
      summary:
        `${String(loadedPlugins.length)} 插件 · ${String(runtimeBase.botCount)} 机器人 · `
        + `${String(runtimeBase.workspaceCount)} 工作区 · ${runtimeBase.host}:${String(runtimeBase.port)}`,
      timestamp: nowMs,
      version: runtimeBase.version,
      runtimeBase,
      hitNodeIds,
      hitEdgeIds,
      nodeValues,
    });

    this.bootHistory = [bootRecord, ...mergedExistingBoots].slice(0, MAX_PERSISTED_HISTORY);
    writePersistedHistoryFile(bootHistoryPath, this.bootHistory);
  }

  /**
   * 非阻塞记录一条巡检派单或人工决策卡创建事件至巡检历次历史（保留最近 20 条）。
   * @param eventName 触发事件名（`swarm/patrol-dispatched` 或 `ctlist/decision-created`）。
   * @param rawPayload 事件原始载荷。
   */
  recordPatrolEvent(eventName: string, rawPayload: unknown): void {
    const nowMs = Date.now();
    const safePayload = redactArchValue(rawPayload);
    let rec: Record<string, unknown> = {};
    if (checks.isRecord(safePayload)) {
      rec = safePayload;
    }
    const runtimeBase = this.buildRuntimeBaseSnapshot(this.currentRuntimeBase.startedAt);

    let taskId = '';
    if (typeof rec.taskId === 'string') {
      taskId = rec.taskId;
    }
    if (taskId.length === 0 && typeof rec.itemId === 'string') {
      taskId = rec.itemId;
    }
    let outcome = 'dispatched';
    if (typeof rec.outcome === 'string' && rec.outcome.length > 0) {
      outcome = rec.outcome;
    }
    let childSessionId = '';
    if (typeof rec.childSessionId === 'string') {
      childSessionId = rec.childSessionId;
    }

    const isDecision = eventName === 'ctlist/decision-created';
    const hitNodeIds: string[] = [
      'patrol-timer',
      'patrol-event-tick',
      'patrol-scan-pool',
      'patrol-action-plan',
      'patrol-claim-decide',
    ];
    const hitEdgeIds: string[] = [
      'edge-patrol-1',
      'edge-patrol-2',
      'edge-patrol-3',
      'edge-patrol-4',
    ];
    if (isDecision) {
      hitNodeIds.push('patrol-event-decision');
      hitEdgeIds.push('edge-patrol-5', 'edge-patrol-loop');
    }

    let claimStatus = outcome;
    if (isDecision) {
      claimStatus = 'decision_created';
    }
    let reasonPreview = '';
    if (typeof rec.reason === 'string') {
      reasonPreview = toSafePreview(rec.reason, 120);
    }

    const trimmedPayload = trimPatrolRawPayload(safePayload);
    const claimDecideNode: ArchNodeLiveValue = {
      hit: true,
      hitCount: 1,
      status: claimStatus,
      fields: {
        outcome,
        childSessionId: childSessionId || '(none)',
        reason: reasonPreview,
      },
    };
    const nodeValues: Record<string, ArchNodeLiveValue> = {
      'patrol-timer': {
        hit: true,
        hitCount: 1,
        status: 'triggered',
        fields: { triggerEvent: eventName, timestamp: formatCompactTime(nowMs) },
      },
      'patrol-event-tick': {
        hit: true,
        hitCount: 1,
        status: outcome,
        fields: { eventName, taskId: taskId || '(auto)', outcome },
      },
      'patrol-scan-pool': {
        hit: true,
        hitCount: 1,
        status: 'matched',
        fields: { matchedTaskId: taskId || '(unknown)', patrolMode: 'auto' },
      },
      'patrol-action-plan': {
        hit: true,
        hitCount: 1,
        status: 'locked',
        fields: {
          taskId: taskId || '(unknown)',
          patrolSessionId: childSessionId || '(none)',
          lockMode: 'write',
        },
      },
      'patrol-claim-decide': claimDecideNode,
    };
    if (!isDecision) {
      nodeValues['patrol-claim-decide'] = {
        ...claimDecideNode,
        raw: trimmedPayload,
      };
    }
    if (isDecision) {
      nodeValues['patrol-event-decision'] = {
        hit: true,
        hitCount: 1,
        status: 'emitted',
        fields: {
          itemId: taskId || '(unknown)',
          eventName,
        },
        raw: trimmedPayload,
      };
    }

    let labelTag = '自动派单';
    if (isDecision) {
      labelTag = '生成决策卡';
    }
    const patrolRecord: ArchSnapshotRecord = redactArchValue({
      id: `patrol_${nowMs}_${crypto.randomBytes(2).toString('hex')}`,
      chainId: 'patrol',
      label: `巡检 · ${labelTag} · ${taskId || formatCompactTime(nowMs)}`,
      summary: `${eventName} · 状态=${outcome} · ${formatCompactTime(nowMs)}`,
      timestamp: nowMs,
      sessionId: childSessionId || undefined,
      version: runtimeBase.version,
      runtimeBase,
      hitNodeIds,
      hitEdgeIds,
      nodeValues,
    });

    const patrolHistoryPath = this.getPatrolHistoryPath();
    const latestDiskPatrols = readPersistedHistoryFile(patrolHistoryPath);
    const mergedPatrols: ArchSnapshotRecord[] = [patrolRecord];
    const seenPatrolIds = new Set<string>([patrolRecord.id]);
    for (const item of [...this.patrolHistory, ...latestDiskPatrols]) {
      if (seenPatrolIds.has(item.id)) {
        continue;
      }
      seenPatrolIds.add(item.id);
      mergedPatrols.push(item);
    }
    this.patrolHistory = mergedPatrols.slice(0, MAX_PERSISTED_HISTORY);
    writePersistedHistoryFile(patrolHistoryPath, this.patrolHistory);
  }

  /**
   * 聚合返回四大链路的脱敏历次运行历史快照（供 `GET /api/arch/snapshots` 响应）。
   * @param input 查询条数上限、调用者角色与 trace 数据源。
   * @returns 完整脱敏的四链路聚合快照。
   */
  async buildSnapshotsPayload(input: BuildArchSnapshotsInput): Promise<ArchSnapshotsPayload> {
    if (!this.bootRecorded) {
      this.recordBootReady([]);
    }

    const limit = Math.max(1, Math.min(input.limit, MAX_PERSISTED_HISTORY));
    const runtimeBase = this.buildRuntimeBaseSnapshot(this.currentRuntimeBase.startedAt);
    this.currentRuntimeBase = runtimeBase;

    const boots = this.bootHistory.slice(0, limit).map((item) => redactArchValue(item));
    const sessionMetaMap = await this.loadSessionMetaMap(input.traceEvents);
    const messages = await this.buildMessageSnapshots({
      limit,
      isAdmin: input.isAdmin,
      runtimeBase,
      traceEvents: input.traceEvents,
      sessionMetaMap,
      loadBlobText: input.loadBlobText,
    });
    const patrols = this.buildPatrolSnapshots({
      limit,
      runtimeBase,
      traceEvents: input.traceEvents,
    });
    const streams = this.buildStreamSnapshots({
      limit,
      isAdmin: input.isAdmin,
      runtimeBase,
      stats: input.stats,
      traceEvents: input.traceEvents,
      sessionMetaMap,
    });

    const pluginData = this.buildPluginContractSummaries();
    const redactedRuntimePart = redactArchValue({
      ok: true,
      generatedAt: Date.now(),
      version: runtimeBase.version,
      recordMode: runtimeBase.recordMode,
      currentBootId: this.currentBootId,
      runtimeBase,
      boots,
      messages,
      patrols,
      streams,
    });

    //G 静态插件契约中 configKeys / sessionMetaKeys 为结构元信息键名而非运行时凭证值，逐字符串脱敏后直接装配防键名误杀。
    return {
      ...redactedRuntimePart,
      plugins: pluginData.plugins,
      pluginContracts: pluginData.pluginContracts,
    };
  }

  /**
   * 汇总全量内置插件的挂载状态与 10 秒静态契约快照（对失败错误文本与契约字符串执行文本脱敏，保留键名完整）。
   * @returns 逐插件摘要数组与按名称索引的静态契约字典。
   */
  private buildPluginContractSummaries(): {
    readonly plugins: readonly ArchPluginSummary[];                                /** 逐插件状态与静态契约摘要列表 */
    readonly pluginContracts: Readonly<Record<string, PluginContractSnapshot>>;    /** 插件名 → 静态契约映射 */
  } {
    const statusByName = new Map<string, { readonly state: 'ok' | 'failed'; readonly error: string }>();
    for (const item of this.ctx.resources.pluginStatus) {
      statusByName.set(item.name, { state: item.state, error: item.error });
    }

    const plugins: ArchPluginSummary[] = [];
    const pluginContracts: Record<string, PluginContractSnapshot> = {};
    const seenNames = new Set<string>();

    for (const entry of pluginContractRegistry.listPluginContractEntries()) {
      seenNames.add(entry.name);
      const status = statusByName.get(entry.name);
      let state: ArchPluginMountState = 'unloaded';
      if (status !== undefined) {
        state = status.state;
      }

      let safeContract: PluginContractSnapshot | undefined;
      if (entry.contract !== undefined) {
        safeContract = sanitizePluginContractSnapshot(entry.contract);
        pluginContracts[entry.name] = safeContract;
      }

      let safeError: string | undefined;
      if (status !== undefined && status.error.length > 0) {
        safeError = redactArchString(status.error);
      }

      const summaryItem: ArchPluginSummary = {
        name: entry.name,
        version: entry.version,
        tier: entry.tier,
        mounted: state === 'ok',
        state,
        error: safeError,
        contract: safeContract,
      };
      plugins.push(summaryItem);
    }

    //M 补齐运行期出现但未登记于静态注册表的插件状态记录（防未知插件静默丢失）。
    for (const item of this.ctx.resources.pluginStatus) {
      if (seenNames.has(item.name)) {
        continue;
      }
      let extraError: string | undefined;
      if (item.error.length > 0) {
        extraError = redactArchString(item.error);
      }
      plugins.push({
        name: item.name,
        version: '',
        tier: 'extension',
        mounted: item.state === 'ok',
        state: item.state,
        error: extraError,
      });
    }

    return { plugins, pluginContracts };
  }

  /**
   * 解析启动历史持久化文件路径（`<dataDir>/data/arch_boot_history.json`）。
   * @returns 绝对路径。
   */
  private getBootHistoryPath(): string {
    return path.join(this.ctx.resources.getRuntimeDir('data'), BOOT_HISTORY_FILE_NAME);
  }

  /**
   * 解析巡检历史持久化文件路径（`<dataDir>/data/arch_patrol_history.json`）。
   * @returns 绝对路径。
   */
  private getPatrolHistoryPath(): string {
    return path.join(this.ctx.resources.getRuntimeDir('data'), PATROL_HISTORY_FILE_NAME);
  }

  /**
   * 构造当前进程运行时基础参数快照。
   * @param startedAt 启动毫秒时间戳。
   * @returns 已脱敏运行时基础参数。
   */
  private buildRuntimeBaseSnapshot(startedAt: number): ArchRuntimeBase {
    const cfg = this.ctx.resources.config;
    const host = this.mountedServer?.getHost() ?? cfg.server.host;
    const port = this.mountedServer?.getPort() ?? cfg.server.port;
    const dataDirName = this.mountedServer?.getDataDirName() ?? path.basename(this.ctx.resources.root);
    const loadedPlugins = this.ctx.resources.pluginStatus.filter((item) => item.state === 'ok');
    let pluginCount = loadedPlugins.length;
    if (pluginCount === 0) {
      pluginCount = cfg.plugins.length;
    }

    return {
      bootId: this.currentBootId,
      version: versionMod.APP_VERSION,
      host,
      port,
      dataDirName,
      pluginCount,
      botCount: cfg.bots.length,
      workspaceCount: Object.keys(cfg.workspaces).length,
      feishuChannelCount: countEnabledFeishuChannels(cfg),
      webEnabled: this.ctx.get('webApi') !== undefined || cfg.plugins.some((p) => p.name === 'web-api'),
      recordMode: this.getRecordMode(),
      startedAt,
    };
  }

  /**
   * 批量读取轨迹涉及会话的 `sessions` 表元数据（用于补齐模型、工作区、渠道与最终回复预览）。
   * @param traceEvents 轨迹事件列表。
   * @returns `sessionId -> SessionMetaRow` 映射表。
   */
  private async loadSessionMetaMap(
    traceEvents: readonly TraceEventItem[],
  ): Promise<Map<string, SessionMetaRow>> {
    const metaMap = new Map<string, SessionMetaRow>();
    const hasTable = await this.ctx.db.tableExists('sessions');
    if (!hasTable) return metaMap;

    const sessionIds = new Set<string>();
    for (const ev of traceEvents) {
      if (ev.sessionId !== null && ev.sessionId.trim().length > 0) {
        sessionIds.add(ev.sessionId.trim());
      }
      if (sessionIds.size >= 40) {
        break;
      }
    }
    if (sessionIds.size === 0) return metaMap;

    const idList = [...sessionIds];
    const placeholders = idList.map(() => '?').join(', ');
    const rows = await this.ctx.db.query<SessionMetaRow>(
      'SELECT `id`, `bot_id`, `bot_name`, `workspace`, `model`, `state`, `steps`, `reply`, `kind`, `updated_at` '
        + `FROM \`sessions\` WHERE \`id\` IN (${placeholders})`,
      idList,
    );
    for (const row of rows) {
      if (typeof row.id === 'string' && row.id.length > 0) {
        metaMap.set(row.id, row);
      }
    }
    return metaMap;
  }

  /**
   * 从 `trace_events` + `context_blobs` 聚合最近 N 次 `#debug` 消息全链路回放记录，并自动叠加运行时基础参数。
   * @param params 聚合所需事件、会话元数据与脱敏快照读取回调。
   * @returns 消息链路回放记录数组（最新在前）。
   */
  private async buildMessageSnapshots(params: {
    readonly limit: number;                                                  /** 最大返回条数 */
    readonly isAdmin: boolean;                                               /** 是否为管理员 */
    readonly runtimeBase: ArchRuntimeBase;                                   /** 当前运行时基础参数 */
    readonly traceEvents: readonly TraceEventItem[];                         /** 原始轨迹事件列表 */
    readonly sessionMetaMap: ReadonlyMap<string, SessionMetaRow>;            /** 会话元数据表 */
    readonly loadBlobText: (hash: string) => Promise<string | undefined>;    /** 按哈希加载快照文本 */
  }): Promise<ArchSnapshotRecord[]> {
    const grouped = new Map<string, TraceEventItem[]>();
    for (const ev of params.traceEvents) {
      if (ev.sessionId === null || ev.sessionId.trim().length === 0) {
        continue;
      }
      const sid = ev.sessionId.trim();
      const metaRow = params.sessionMetaMap.get(sid);
      let sessionKind: string | undefined;
      if (typeof metaRow?.kind === 'string') {
        sessionKind = metaRow.kind;
      }
      if (!params.isAdmin && isGuestOrPeerSession(sid, sessionKind)) {
        continue;
      }
      let bucket = grouped.get(sid);
      if (bucket === undefined) {
        bucket = [];
        grouped.set(sid, bucket);
      }
      bucket.push(ev);
    }

    const sessionBatches = [...grouped.entries()].map(([sid, events]) => {
      const sortedAsc = [...events].sort((left, right) => left.seq - right.seq);
      const latestTs = sortedAsc[sortedAsc.length - 1]?.createdAt ?? 0;
      return { sessionId: sid, events: sortedAsc, latestTs };
    });
    sessionBatches.sort((left, right) => right.latestTs - left.latestTs);

    const records: ArchSnapshotRecord[] = [];
    for (const batch of sessionBatches.slice(0, params.limit)) {
      const metaRow = params.sessionMetaMap.get(batch.sessionId);
      const record = await this.buildSingleMessageRecord({
        sessionId: batch.sessionId,
        events: batch.events,
        metaRow,
        runtimeBase: params.runtimeBase,
        loadBlobText: params.loadBlobText,
      });
      records.push(record);
    }
    return records;
  }

  /**
   * 将单个会话的轨迹事件与去重快照映射为画布各节点的实时变量值对象。
   * @param params 单会话事件列表、元数据与运行时基础参数。
   * @returns 单条消息链路快照记录。
   */
  private async buildSingleMessageRecord(params: {
    readonly sessionId: string;                                              /** 目标会话 ID */
    readonly events: readonly TraceEventItem[];                              /** 升序排列的轨迹事件 */
    readonly metaRow: SessionMetaRow | undefined;                            /** 可选数据库会话元数据 */
    readonly runtimeBase: ArchRuntimeBase;                                   /** 运行时基础参数 */
    readonly loadBlobText: (hash: string) => Promise<string | undefined>;    /** 读取快照正文 */
  }): Promise<ArchSnapshotRecord> {
    const firstEv = params.events[0];
    const lastEv = params.events[params.events.length - 1];
    const startMs = firstEv?.createdAt ?? Date.now();
    const endMs = lastEv?.createdAt ?? startMs;
    const durationMs = Math.max(0, endMs - startMs);

    const modelCalls: TraceEventItem[] = [];
    const toolCalls: string[] = [];
    const changedKeySet = new Set<string>();
    const blobHashes = new Set<string>();
    let latestModel = '';
    if (typeof params.metaRow?.model === 'string') {
      latestModel = params.metaRow.model;
    }
    let latestState = 'done';
    if (typeof params.metaRow?.state === 'string') {
      latestState = params.metaRow.state;
    }
    let latestSteps = Number(params.metaRow?.steps ?? 0);
    let systemCount = 0;
    let toolCount = 0;
    let messageCount = 0;
    let answerTextLen = 0;
    let userInputPreview = '';
    let latestBeforeModelBlobHash: string | undefined;

    for (const ev of params.events) {
      if (ev.blobHash !== null) {
        blobHashes.add(ev.blobHash);
      }
      for (const k of ev.changedKeys) {
        changedKeySet.add(k);
      }
      if (typeof ev.facts.model === 'string' && ev.facts.model.length > 0) {
        latestModel = ev.facts.model;
      }
      if (typeof ev.facts.state === 'string' && ev.facts.state.length > 0) {
        latestState = ev.facts.state;
      }
      if (typeof ev.facts.step === 'number' && ev.facts.step > latestSteps) {
        latestSteps = ev.facts.step;
      }
      if (ev.eventName === 'session/before-model') {
        modelCalls.push(ev);
        systemCount = Number(ev.facts.systemCount ?? systemCount);
        toolCount = Number(ev.facts.toolCount ?? toolCount);
        messageCount = Number(ev.facts.messageCount ?? messageCount);
        if (ev.blobHash !== null) {
          latestBeforeModelBlobHash = ev.blobHash;
        }
      }
      if (ev.eventName === 'session/after-model') {
        answerTextLen = Number(ev.facts.answerTextLen ?? answerTextLen);
      }
      if (ev.eventName === 'session/before-tool' && typeof ev.facts.toolName === 'string') {
        toolCalls.push(ev.facts.toolName);
      }
    }

    if (latestBeforeModelBlobHash !== undefined) {
      const rawBlob = await params.loadBlobText(latestBeforeModelBlobHash);
      if (rawBlob !== undefined) {
        userInputPreview = extractLatestUserMessageFromBlob(rawBlob);
      }
    }

    const isFeishu = params.sessionId.startsWith('ses_feishu_') || params.sessionId.startsWith('feishu_');
    let channelName = 'http';
    if (isFeishu) {
      channelName = 'feishu';
    }
    let botId = 'default';
    if (typeof params.metaRow?.bot_id === 'string' && params.metaRow.bot_id.length > 0) {
      botId = params.metaRow.bot_id;
    }
    let botName = botId;
    if (typeof params.metaRow?.bot_name === 'string' && params.metaRow.bot_name.length > 0) {
      botName = params.metaRow.bot_name;
    }
    let workspace = 'default';
    if (typeof params.metaRow?.workspace === 'string' && params.metaRow.workspace.length > 0) {
      workspace = params.metaRow.workspace;
    }
    let sessionKind = 'front';
    if (typeof params.metaRow?.kind === 'string' && params.metaRow.kind.length > 0) {
      sessionKind = params.metaRow.kind;
    }
    let rawReply = '';
    if (typeof params.metaRow?.reply === 'string') {
      rawReply = params.metaRow.reply;
    }
    let maxThinkingEffort = 'high';
    if (sessionKind === 'front') {
      maxThinkingEffort = 'medium';
    }
    const replyPreview = toSafePreview(rawReply, 140);
    const seqMin = firstEv?.seq ?? 0;
    const seqMax = lastEv?.seq ?? 0;

    const hitNodeIds: string[] = [
      'msg-ingress',
      'msg-event-inbound',
      'msg-route-relay',
      'msg-envelope-state',
      'msg-bots-model',
      'msg-event-send',
      'msg-egress',
      'trace-exec-point',
      'trace-event-step',
      'trace-span-duallog',
    ];
    const hitEdgeIds: string[] = [
      'edge-channel-1',
      'edge-channel-2',
      'edge-channel-3',
      'edge-channel-4',
      'edge-channel-5',
      'edge-channel-6',
      'edge-trace-1',
      'edge-trace-2',
    ];

    const lowerTools = toolCalls.map((name) => name.toLowerCase());
    if (lowerTools.some((t) => t.includes('vision'))) {
      hitNodeIds.push('msg-vision-sidecar');
      hitEdgeIds.push('edge-channel-7');
    }
    if (lowerTools.some((t) => t.includes('mem'))) {
      hitNodeIds.push('msg-jimumem-client');
      hitEdgeIds.push('edge-channel-8');
    }
    if (lowerTools.some((t) => t.includes('kb') || t.includes('knowledge'))) {
      hitNodeIds.push('kb-backlink-index');
      hitEdgeIds.push('edge-channel-9');
    }
    if (lowerTools.some((t) => t.includes('fast'))) {
      hitNodeIds.push('msg-fast-decision');
      hitEdgeIds.push('edge-channel-10');
    }

    const nodeValues: Record<string, ArchNodeLiveValue> = {
      'boot-runtime-config': {
        hit: false,
        status: 'runtime_base',
        fields: {
          server: `${params.runtimeBase.host}:${String(params.runtimeBase.port)}`,
          plugins: `${String(params.runtimeBase.pluginCount)} 个插件`,
          bots: `${String(params.runtimeBase.botCount)} 个机器人`,
          workspaces: `${String(params.runtimeBase.workspaceCount)} 个工作区`,
        },
        raw: params.runtimeBase,
      },
      'msg-ingress': {
        hit: true,
        hitCount: 1,
        status: 'received',
        fields: {
          channel: channelName,
          sessionId: params.sessionId,
          inputPreview: userInputPreview || '(详见轨迹快照)',
        },
      },
      'msg-event-inbound': {
        hit: true,
        hitCount: 1,
        status: 'dispatched',
        fields: {
          channel: channelName,
          botId,
          sessionId: params.sessionId,
          handled: false,
        },
      },
      'msg-route-relay': {
        hit: true,
        hitCount: 1,
        status: 'direct_to_bot',
        fields: {
          routedBot: botName,
          handledByRelay: false,
          workspace,
        },
      },
      'msg-envelope-state': {
        hit: true,
        hitCount: 1,
        status: latestState,
        fields: {
          sessionId: params.sessionId,
          kind: sessionKind,
          maxThinkingEffort,
          transcript: `${String(Math.max(messageCount, params.events.length))} 条消息/事件`,
        },
        raw: {
          sessionId: params.sessionId,
          botId,
          botName,
          workspace,
          model: latestModel,
          kind: sessionKind,
          state: latestState,
          steps: latestSteps,
        },
      },
      'msg-bots-model': {
        hit: true,
        hitCount: Math.max(1, modelCalls.length),
        durationMs,
        status: latestState,
        fields: {
          model: latestModel || '(default)',
          steps: latestSteps,
          systemCount,
          toolCount,
          toolCalls: toolCalls.join(', ') || '无工具调用',
          durationMs: `${String(durationMs)}ms`,
        },
        raw: {
          model: latestModel,
          steps: latestSteps,
          toolCalls,
          answerTextLen,
          eventCount: params.events.length,
        },
      },
      'msg-event-send': {
        hit: true,
        hitCount: 1,
        status: 'emitted',
        fields: {
          channel: channelName,
          sessionId: params.sessionId,
          text: replyPreview || `(${String(answerTextLen)} 字符)`,
        },
      },
      'msg-egress': {
        hit: true,
        hitCount: 1,
        status: latestState,
        fields: {
          channel: channelName,
          replyLen: rawReply.length || answerTextLen,
          replyPreview: replyPreview || '(空)',
        },
      },
      'trace-exec-point': {
        hit: true,
        hitCount: params.events.length,
        status: 'captured',
        fields: {
          capturedEvents: params.events.length,
          toolCalls: toolCalls.length,
          modelRounds: modelCalls.length,
        },
      },
      'trace-event-step': {
        hit: true,
        hitCount: params.events.length,
        status: 'recorded',
        fields: {
          eventName: lastEv?.eventName ?? 'session/change',
          changedKeys: [...changedKeySet].slice(0, 8).join(', '),
        },
      },
      'trace-span-duallog': {
        hit: true,
        hitCount: params.events.length,
        status: 'persisted',
        fields: {
          seq: `${String(seqMin)}..${String(seqMax)}`,
          blobHash: `${String(blobHashes.size)} 个去重快照`,
          changedKeys: `${String(changedKeySet.size)} 项变更`,
        },
        raw: {
          seqRange: [seqMin, seqMax],
          eventNames: params.events.map((ev) => `#${String(ev.seq)} ${ev.eventName}`).slice(-12),
          changedKeys: [...changedKeySet],
        },
      },
    };

    return redactArchValue({
      id: `msg_${params.sessionId}_${String(seqMax)}`,
      chainId: 'channel',
      label: `#debug · ${botName} · ${params.sessionId.slice(0, 18)} (${formatCompactTime(endMs)})`,
      summary:
        `模型 ${latestModel || 'default'} · ${String(params.events.length)} 条轨迹 · `
        + `${String(toolCalls.length)} 次工具 · ${String(durationMs)}ms`,
      timestamp: endMs,
      durationMs,
      sessionId: params.sessionId,
      version: params.runtimeBase.version,
      runtimeBase: params.runtimeBase,
      hitNodeIds,
      hitEdgeIds,
      nodeValues,
    });
  }

  /**
   * 汇总巡检链路历史记录（优先使用持久化的巡检派单历史，并用轨迹表中的 `swarm/*` 或 `ses_patrol_*` 补齐）。
   * @param params 条数上限、运行时参数与轨迹事件。
   * @returns 巡检链路历次历史列表。
   */
  private buildPatrolSnapshots(params: {
    readonly limit: number;                             /** 最大返回条数 */
    readonly runtimeBase: ArchRuntimeBase;              /** 运行时基础参数 */
    readonly traceEvents: readonly TraceEventItem[];    /** 轨迹事件列表 */
  }): ArchSnapshotRecord[] {
    const combined: ArchSnapshotRecord[] = [...this.patrolHistory];
    const seenIds = new Set(combined.map((item) => item.id));

    for (const ev of params.traceEvents) {
      const isPatrolTrace =
        ev.eventName.startsWith('swarm/')
        || ev.eventName.startsWith('ctlist/')
        || (ev.sessionId !== null && ev.sessionId.startsWith('ses_patrol_'));
      if (!isPatrolTrace) {
        continue;
      }
      const syntheticId = `patrol_seq_${String(ev.seq)}`;
      if (seenIds.has(syntheticId)) {
        continue;
      }
      seenIds.add(syntheticId);
      combined.push({
        id: syntheticId,
        chainId: 'patrol',
        label: `巡检轨迹 #${String(ev.seq)} · ${ev.eventName} (${formatCompactTime(ev.createdAt)})`,
        summary: `${ev.eventName} · ${ev.source}`,
        timestamp: ev.createdAt,
        sessionId: ev.sessionId ?? undefined,
        version: params.runtimeBase.version,
        runtimeBase: params.runtimeBase,
        hitNodeIds: [
          'patrol-timer',
          'patrol-event-tick',
          'patrol-scan-pool',
          'patrol-action-plan',
          'patrol-claim-decide',
        ],
        hitEdgeIds: ['edge-patrol-1', 'edge-patrol-2', 'edge-patrol-3', 'edge-patrol-4'],
        nodeValues: {
          'patrol-event-tick': {
            hit: true,
            hitCount: 1,
            status: 'recorded',
            fields: { eventName: ev.eventName, seq: ev.seq, source: ev.source },
            raw: ev.facts,
          },
          'patrol-action-plan': {
            hit: true,
            hitCount: 1,
            status: 'captured',
            fields: {
              patrolSessionId: ev.sessionId ?? '(global)',
              lockMode: 'write',
              changedKeys: ev.changedKeys.join(', '),
            },
            raw: ev.facts,
          },
        },
      });
    }

    combined.sort((left, right) => right.timestamp - left.timestamp);
    return combined.slice(0, params.limit);
  }

  /**
   * 汇总实时日志追踪与网页 SSE 推流快照（含当前实时总览 + 最近录制会话推流摘要）。
   * @param params 查询参数、统计与轨迹事件。
   * @returns 追踪与推流链路历史列表。
   */
  private buildStreamSnapshots(params: {
    readonly limit: number;                                          /** 最大返回条数 */
    readonly isAdmin: boolean;                                       /** 调用者是否管理员 */
    readonly runtimeBase: ArchRuntimeBase;                           /** 运行时基础参数 */
    readonly stats: TraceStorageStats;                               /** 存储统计快照 */
    readonly traceEvents: readonly TraceEventItem[];                 /** 轨迹事件列表 */
    readonly sessionMetaMap: ReadonlyMap<string, SessionMetaRow>;    /** 会话元数据表 */
  }): ArchSnapshotRecord[] {
    const webApiSvc = this.ctx.get('webApi') as { getSseRuntimeStats?(): WebApiSseRuntimeStats } | undefined;
    const sseStats: WebApiSseRuntimeStats = webApiSvc?.getSseRuntimeStats?.() ?? {
      activeClients: 0,
      activeSessions: [],
      totalConnections: 0,
      totalFramesSent: 0,
      recentSessions: [],
    };

    const visibleEvents = params.traceEvents.filter((ev) => {
      if (params.isAdmin) return true;
      if (ev.sessionId === null) return false;

      const metaRow = params.sessionMetaMap.get(ev.sessionId);
      let kind: string | undefined;
      if (typeof metaRow?.kind === 'string') {
        kind = metaRow.kind;
      }
      return !isGuestOrPeerSession(ev.sessionId, kind);
    });

    let minSeq = 0;
    let maxSeq = 0;
    for (const ev of visibleEvents) {
      if (minSeq === 0 || ev.seq < minSeq) {
        minSeq = ev.seq;
      }
      if (ev.seq > maxSeq) {
        maxSeq = ev.seq;
      }
    }

    let sseBusStatus = 'standby';
    if (sseStats.activeClients > 0) {
      sseBusStatus = 'streaming';
    }

    const nowMs = Date.now();
    const liveOverview: ArchSnapshotRecord = {
      id: 'stream_live_overview',
      chainId: 'trace',
      label:
        `实时推流总览 · 在线 SSE ${String(sseStats.activeClients)} · `
        + `落盘 ${String(params.stats.eventCount)} 条`,
      summary:
        `模式=${params.stats.recordMode} · seq=${String(minSeq)}..${String(maxSeq)} · `
        + `累计推帧 ${String(sseStats.totalFramesSent)}`,
      timestamp: nowMs,
      version: params.runtimeBase.version,
      runtimeBase: params.runtimeBase,
      hitNodeIds: [
        'trace-exec-point',
        'trace-event-step',
        'trace-span-duallog',
        'trace-sse-bus',
        'trace-workbench-ui',
      ],
      hitEdgeIds: ['edge-trace-1', 'edge-trace-2', 'edge-trace-3', 'edge-trace-4'],
      nodeValues: {
        'trace-exec-point': {
          hit: true,
          hitCount: params.stats.eventCount,
          status: params.stats.recordMode,
          fields: {
            recordMode: params.stats.recordMode,
            capturedEvents: params.stats.eventCount,
            sessionCount: params.stats.sessionCount,
          },
        },
        'trace-event-step': {
          hit: true,
          hitCount: visibleEvents.length,
          status: 'active',
          fields: {
            seqRange: `${String(minSeq)}..${String(maxSeq)}`,
            recentEventCount: visibleEvents.length,
          },
        },
        'trace-span-duallog': {
          hit: true,
          hitCount: params.stats.eventCount,
          status: 'persisted',
          fields: {
            seq: maxSeq,
            blobHash: `${String(params.stats.blobCount)} 个快照块 (${String(params.stats.blobBytes)}B)`,
            orphanBlobs: params.stats.orphanBlobCount,
          },
          raw: params.stats,
        },
        'trace-sse-bus': {
          hit: true,
          hitCount: sseStats.totalConnections,
          status: sseBusStatus,
          fields: {
            activeClients: sseStats.activeClients,
            totalConnections: sseStats.totalConnections,
            totalFramesSent: sseStats.totalFramesSent,
          },
          raw: sseStats,
        },
        'trace-workbench-ui': {
          hit: true,
          hitCount: sseStats.activeClients,
          status: 'synced',
          fields: {
            traceEvents: `${String(visibleEvents.length)} 条可见`,
            blobCache: `${String(params.stats.blobCount)} 块`,
            latestSeq: maxSeq,
          },
        },
      },
    };

    const records: ArchSnapshotRecord[] = [liveOverview];
    for (const recent of sseStats.recentSessions) {
      if (records.length >= params.limit) {
        break;
      }
      const metaRow = params.sessionMetaMap.get(recent.sessionId);
      let kind: string | undefined;
      if (typeof metaRow?.kind === 'string') {
        kind = metaRow.kind;
      }
      if (!params.isAdmin && isGuestOrPeerSession(recent.sessionId, kind)) {
        continue;
      }
      records.push({
        id: `stream_ses_${recent.sessionId}_${String(recent.connectedAt)}`,
        chainId: 'trace',
        label: `SSE 推流 · ${recent.sessionId.slice(0, 18)} · seq≤${String(recent.lastSeq)}`,
        summary: `连接时间 ${formatCompactTime(recent.connectedAt)} · 最新推送 seq=${String(recent.lastSeq)}`,
        timestamp: recent.connectedAt,
        sessionId: recent.sessionId,
        version: params.runtimeBase.version,
        runtimeBase: params.runtimeBase,
        hitNodeIds: ['trace-span-duallog', 'trace-sse-bus', 'trace-workbench-ui'],
        hitEdgeIds: ['edge-trace-3', 'edge-trace-4'],
        nodeValues: {
          'trace-sse-bus': {
            hit: true,
            hitCount: 1,
            status: 'connected',
            fields: {
              sessionId: recent.sessionId,
              lastSeq: recent.lastSeq,
              connectedAt: formatCompactTime(recent.connectedAt),
            },
          },
          'trace-workbench-ui': {
            hit: true,
            hitCount: 1,
            status: 'received',
            fields: {
              sessionId: recent.sessionId,
              latestSeq: recent.lastSeq,
            },
          },
        },
      });
    }
    return records.slice(0, params.limit);
  }
}

/**
 * 对静态插件契约快照内的字符串字段做文本级凭证脱敏（保留 `configKeys`、`sessionMetaKeys` 等结构键名不被误伤）。
 * @param contract 原始静态插件契约快照。
 * @returns 深拷贝且所有字符串均过文本脱敏的契约快照。
 */
function sanitizePluginContractSnapshot(contract: PluginContractSnapshot): PluginContractSnapshot {
  const scrubList = (items: readonly string[]): string[] => items.map((text) => redactArchString(text));

  return {
    name: redactArchString(contract.name),
    version: redactArchString(contract.version),
    layer: redactArchString(contract.layer),
    summary: redactArchString(contract.summary),
    entryFunction: contract.entryFunction,
    inject: scrubList(contract.inject),
    optionalInject: scrubList(contract.optionalInject),
    coreServices: scrubList(contract.coreServices),
    reads: {
      configKeys: scrubList(contract.reads.configKeys),
      envVars: scrubList(contract.reads.envVars),
      tables: scrubList(contract.reads.tables),
      events: scrubList(contract.reads.events),
    },
    writes: {
      tables: scrubList(contract.writes.tables),
      sessionMetaKeys: scrubList(contract.writes.sessionMetaKeys),
      spawnsSessions: scrubList(contract.writes.spawnsSessions),
      events: scrubList(contract.writes.events),
      services: scrubList(contract.writes.services),
    },
    exits: {
      routes: scrubList(contract.exits.routes),
      tools: scrubList(contract.exits.tools),
      gates: scrubList(contract.exits.gates),
      lifecycle: contract.exits.lifecycle,
    },
    cleanup: redactArchString(contract.cleanup),
  };
}

/**
 * 从脱敏后的 `before-model` 快照 JSON 文本中提取最新一条用户提问摘要（绝不外泄敏感凭证）。
 * @param rawBlobJson 快照 JSON 字符串。
 * @returns 截断脱敏的用户提问预览（失败返回空串）。
 */
function extractLatestUserMessageFromBlob(rawBlobJson: string): string {
  try {
    const parsed: unknown = JSON.parse(rawBlobJson);
    if (!checks.isRecord(parsed) || !Array.isArray(parsed.messages)) return '';

    for (let idx = parsed.messages.length - 1; idx >= 0; idx -= 1) {
      const msg: unknown = parsed.messages[idx];
      if (!checks.isRecord(msg) || msg.role !== 'user') {
        continue;
      }
      if (typeof msg.text === 'string' && msg.text.trim().length > 0) {
        return toSafePreview(msg.text, 120);
      }
      if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
        return toSafePreview(msg.content, 120);
      }
    }
    return '';
  } catch {
    return '';
  }
}
