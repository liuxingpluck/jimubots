/**
 * 「待阅回复」可配置未读确认与已读勾选模块（归属 web-api 插件）：
 * - 遵守 Boss `#145` / `#147` 原则：`require_reply_ack` 默认 `false`（零打扰），
 *   支持从 `config.yaml` (`ui.require_reply_ack`) 读取默认配置，并通过独立持久化表
 *   `reply_ack_settings` 支持 Web/桌面设置页实时热切换而不篡改 `config.yaml`；
 * - 统一追踪全部 AI 回复（内部 Bot 回复 + 外部 Relay 节点如 WorkerA / WorkerB / Claude 回信），
 *   经 `reply_acks` 表记录单条已读/撤销与批量全部已读；
 * - 全量 REST 接口强制 SEC-01 `requireVerified` 鉴权并拒绝 `guest` 与 `worker_relay`（403），
 *   默认排除 `guest` / `peer_*` 访客隔离会话。
 */
import type * as cordis from 'cordis';
import type { FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { DbService, DbTableSchema, DialectSql } from '../db/index.ts';

/** 默认列表条数上限。 */
const DEFAULT_UNACKED_LIMIT = 100;

/** 允许查询的最大条数上限。 */
const MAX_UNACKED_LIMIT = 500;

/** 会话标题摘要最大字符数。 */
const MAX_SESSION_TITLE_CHARS = 48;

/** 单条消息 ID 最大允许长度。 */
const MAX_MESSAGE_ID_LEN = 191;

/** 配置持久化主表默认主键名。 */
const SETTINGS_DEFAULT_KEY = 'default';

/** 批量标记已读允许单次传入的最大 messageIds 数量。 */
const MAX_BATCH_ACK_IDS = 1000;

/** 纯正整数查询参数校验正则。 */
const POSITIVE_INT_RE = /^\d+$/u;

/** 匹配入站文本前导 `@@worker` 外部 AI 路由前缀。 */
const LEADING_RELAY_AT_RE = /^@@([^\s:：,，;；]+)/u;

/** `reply_acks` 物理行记录结构。 */
export interface ReplyAckRow {
  readonly messageId: string;    /** 消息主键 ID（messages.id 或 relay_<id>） */
  readonly sessionId: string;    /** 所属会话 ID */
  readonly ackedAt: number;      /** 确认已读毫秒时间戳 */
  readonly ackedBy: string;      /** 确认已读操作者标识 */
}

/** `reply_ack_settings` 物理行记录结构。 */
export interface ReplyAckSettingRow {
  readonly settingKey: string;              /** 配置项主键（固定为 default） */
  readonly enabled: number;                 /** 是否开启待阅确认（0=关闭，1=开启） */
  readonly enabledSince: number | null;     /** 可选起始追踪毫秒时间戳（null 表示不限起点） */
  readonly updatedAt: number;               /** 最近更新毫秒时间戳 */
  readonly updatedBy: string;               /** 最近更新操作者标识 */
}

/** `reply_acks` 方言无关仓储描述符。 */
export const replyAcksTable: DbTableSchema<ReplyAckRow> = {
  tableName: 'reply_acks',           /** 物理表名：AI 回复已读确认记录表 */
  columns: {                         /** JS 属性到数据库列名映射 */
    messageId: 'message_id',         /** 消息主键 ID 列 */
    sessionId: 'session_id',         /** 所属会话 ID 列 */
    ackedAt: 'acked_at',             /** 已读确认毫秒时间戳列 */
    ackedBy: 'acked_by',             /** 操作者标识列 */
  },
};

/** `reply_ack_settings` 方言无关仓储描述符。 */
export const replyAckSettingsTable: DbTableSchema<ReplyAckSettingRow> = {
  tableName: 'reply_ack_settings',       /** 物理表名：待阅确认功能开关持久化表 */
  columns: {                             /** JS 属性到数据库列名映射 */
    settingKey: 'setting_key',           /** 配置主键列 */
    enabled: 'enabled',                  /** 开关整数列（0/1） */
    enabledSince: 'enabled_since',       /** 可选起始追踪时间戳列 */
    updatedAt: 'updated_at',             /** 最近更新时间戳列 */
    updatedBy: 'updated_by',             /** 最近更新者标识列 */
  },
};

/** SQLite 方言 `reply_acks` 与 `reply_ack_settings` 幂等建表 DDL。 */
const REPLY_ACK_SQLITE_DDL = [
  'CREATE TABLE IF NOT EXISTS `reply_acks` (',
  '  `message_id` text PRIMARY KEY NOT NULL,',
  '  `session_id` text NOT NULL,',
  '  `acked_at` integer NOT NULL,',
  '  `acked_by` text NOT NULL',
  ');',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_reply_acks_session_id`',
  '  ON `reply_acks` (`session_id`);',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `reply_ack_settings` (',
  '  `setting_key` text PRIMARY KEY NOT NULL,',
  '  `enabled` integer NOT NULL DEFAULT 0,',
  '  `enabled_since` integer,',
  '  `updated_at` integer NOT NULL,',
  "  `updated_by` text NOT NULL DEFAULT ''",
  ');',
].join('\n');

/** MySQL 方言 `reply_acks` 与 `reply_ack_settings` 幂等建表 DDL。 */
const REPLY_ACK_MYSQL_DDL = [
  'CREATE TABLE IF NOT EXISTS `reply_acks` (',
  '  `message_id` VARCHAR(191) NOT NULL PRIMARY KEY,',
  '  `session_id` VARCHAR(191) NOT NULL,',
  '  `acked_at` BIGINT NOT NULL,',
  '  `acked_by` VARCHAR(191) NOT NULL,',
  '  INDEX `idx_reply_acks_session_id` (`session_id`)',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `reply_ack_settings` (',
  '  `setting_key` VARCHAR(64) NOT NULL PRIMARY KEY,',
  '  `enabled` TINYINT NOT NULL DEFAULT 0,',
  '  `enabled_since` BIGINT NULL,',
  '  `updated_at` BIGINT NOT NULL,',
  "  `updated_by` VARCHAR(191) NOT NULL DEFAULT ''",
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
].join('\n');

/** 跨方言建表 DDL（SQLite / MySQL 均幂等）。 */
export const REPLY_ACK_DDL: DialectSql = {
  sqlite: REPLY_ACK_SQLITE_DDL,    /** SQLite 幂等建表语句 */
  mysql: REPLY_ACK_MYSQL_DDL,      /** MySQL 幂等建表语句 */
};

/** 生效的「待阅回复」配置状态快照。 */
export interface ReplyAckSettingsSnapshot {
  readonly enabled: boolean;                  /** 当前是否开启 AI 回复人工已读确认 */
  readonly enabledSince: number | null;       /** 可选起始追踪毫秒时间戳（null 表示不限制历史） */
  readonly source: 'db' | 'config';           /** 当前生效值来源（db 持久化覆盖或 config 默认值） */
  readonly configDefault: boolean;            /** config.yaml 中 ui.require_reply_ack 默认值 */
}

/** 单条未读/待阅 AI 回复问答对结构。 */
export interface UnackedReplyItem {
  readonly messageId: string;           /** 回复消息唯一主键（msg_xxx 或 relay_<id>） */
  readonly sessionId: string;           /** 所属会话 ID（独立 relay 无会话时为空串） */
  readonly sessionTitle: string;        /** 所属会话摘要标题 */
  readonly botId: string;               /** 内部 Bot ID 或外部 Relay Worker ID */
  readonly botName: string;             /** 内部 Bot 显示名或外部 AI 展示名 */
  readonly sourceLabel: string;         /** 展示用来源标签（如「萧和大管家 · 外部AI」或内部 Bot 名） */
  readonly channel: string;             /** 来源渠道标识（http / feishu / relay） */
  readonly questionText: string;        /** 用户提问原文 */
  readonly replyText: string;           /** AI 回复原文 */
  readonly createdAt: number;           /** 回复完成毫秒时间戳 */
  readonly isExternalRelay: boolean;    /** 是否来自外部 Relay AI 节点 */
  readonly workerId?: string;           /** 可选外部 Relay Worker ID */
}

/** 单会话内各 AI 回复的已读状态引用（供聊天消息气泡精准渲染勾选徽章）。 */
export interface SessionReplyAckRef {
  readonly messageId: string;           /** 消息唯一主键 ID */
  readonly sessionId: string;           /** 所属会话 ID */
  readonly questionText: string;        /** 用户提问原文 */
  readonly replyText: string;           /** AI 回复原文 */
  readonly createdAt: number;           /** 回复完成毫秒时间戳 */
  readonly acked: boolean;              /** 是否已被人工确认已读 */
  readonly ackedAt: number | null;      /** 确认已读毫秒时间戳（未读为 null） */
  readonly isExternalRelay: boolean;    /** 是否来自外部 Relay AI */
  readonly sourceLabel: string;         /** 来源展示标签 */
}

/** `GET /api/replies/unacked` 结构化查询结果。 */
export interface UnackedRepliesQueryResult {
  readonly enabled: boolean;                                  /** 当前是否开启待阅确认 */
  readonly enabledSince: number | null;                       /** 当前起始追踪时间戳 */
  readonly totalCount: number;                                /** 未读回复总条数（截断前） */
  readonly items: readonly UnackedReplyItem[];                /** 按最新回复时间降序排列的未读问答列表 */
  readonly ackedMessageIds: readonly string[];                /** 已确认已读的消息 ID 列表 */
  readonly sessionReplies?: readonly SessionReplyAckRef[];    /** 指定 sessionId 时返回该会话全部回复已读状态 */
}

/** 注册 ReplyAck 路由的单对象入参（遵循 `#783` 规范）。 */
export interface RegisterReplyAckRoutesInput {
  readonly server: JimuHttpServer;    /** Fastify 5 核心 HTTP 服务实例 */
  readonly ctx: cordis.Context;       /** Cordis 插件上下文句柄 */
}

/** 内部数据库查询：messages JOIN sessions 行结构。 */
interface RawJoinedMessageRow extends Record<string, unknown> {
  readonly id?: unknown;                         /** 消息主键 */
  readonly session_id?: unknown;                 /** 会话主键 */
  readonly bot_id?: unknown;                     /** 机器人 ID */
  readonly bot_name?: unknown;                   /** 机器人名 */
  readonly sender?: unknown;                     /** 发送者 */
  readonly workspace?: unknown;                  /** 工作区名 */
  readonly text?: unknown;                       /** 用户提问 */
  readonly reply?: unknown;                      /** 助手回复 */
  readonly status?: unknown;                     /** 状态 */
  readonly created_at?: unknown;                 /** 创建时间戳 */
  readonly updated_at?: unknown;                 /** 更新时间戳 */
  readonly session_kind?: unknown;               /** 会话类型 */
  readonly session_meta_json?: unknown;          /** 会话元数据 JSON */
  readonly session_transcript_json?: unknown;    /** 会话轨迹 JSON */
}

/** 内部数据库查询：relay_messages 已回执行结构。 */
interface RawRelayReplyRow extends Record<string, unknown> {
  readonly id?: unknown;             /** 协同消息整数主键 */
  readonly direction?: unknown;      /** 流向 */
  readonly from_worker?: unknown;    /** 发送方 */
  readonly to_worker?: unknown;      /** 目标外部 AI 节点 */
  readonly session_id?: unknown;     /** 关联会话 ID */
  readonly text?: unknown;           /** 提问正文 */
  readonly reply_text?: unknown;     /** 回执正文 */
  readonly created_at?: unknown;     /** 入队时间戳 */
  readonly replied_at?: unknown;     /** 回执时间戳 */
}

/** 内部解析后的外部 Relay 回执条目。 */
interface NormalizedRelayReply {
  readonly id: number;               /** 协同消息整数 ID */
  readonly toWorker: string;         /** 目标外部 AI 节点 ID */
  readonly sessionId: string;        /** 关联会话 ID（无则空串） */
  readonly text: string;             /** 提问正文 */
  readonly replyText: string;        /** 回执正文 */
  readonly createdAt: number;        /** 入队时间戳 */
  readonly repliedAt: number;        /** 回执时间戳 */
}

/** 已初始化建表的 DbService 缓存，避免重复执行 DDL。 */
const initializedDbPromises = new WeakMap<DbService, Promise<void>>();

/** 已挂载 ReplyAck 路由的 HTTP 服务集合（防重复挂路由）。 */
const mountedReplyAckServers = new WeakSet<JimuHttpServer>();

/**
 * 校验访问「待阅回复」接口的 SEC-01 鉴权边界：必须已认证，且明确禁止 `guest` 与 `worker_relay`（403）。
 * @param auth 当前请求的 SEC-01 鉴权上下文。
 */
export function assertReplyAckAuthAllowed(auth: security.AuthContext): void {
  security.requireVerified(auth);
  if (auth.role === 'guest' || auth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问或修改待阅回复确认设置');
  }
}

/**
 * 读取 `config.yaml` 中 `ui.require_reply_ack`（兼容 `ui.requireReplyAck`）的默认配置值（缺省 `false`）。
 * @param ctx Cordis 上下文句柄。
 * @returns 配置文件声明的默认开关状态。
 */
export function readConfigDefaultRequireReplyAck(ctx: cordis.Context): boolean {
  const resourcesSvc = ctx.get('resources') as { readonly config?: { readonly raw?: unknown } } | undefined;
  const rawConfig = resourcesSvc?.config?.raw;
  if (!checks.isRecord(rawConfig) || !checks.isRecord(rawConfig.ui)) return false;

  if (typeof rawConfig.ui.require_reply_ack === 'boolean') return rawConfig.ui.require_reply_ack;
  if (typeof rawConfig.ui.requireReplyAck === 'boolean') return rawConfig.ui.requireReplyAck;

  return false;
}

/**
 * 获取当前上下文中已就绪的数据库服务句柄（未挂载时返回 undefined）。
 * @param ctx Cordis 上下文句柄。
 * @returns DbService 实例或 undefined。
 */
function getDbService(ctx: cordis.Context): DbService | undefined {
  return ctx.get('db');
}

/**
 * 幂等初始化 `reply_acks` 与 `reply_ack_settings` 表结构（按 DbService 实例去重并发安全）。
 * @param db 数据库服务实例。
 */
export async function ensureReplyAckTables(db: DbService): Promise<void> {
  const existingPromise = initializedDbPromises.get(db);
  if (existingPromise !== undefined) {
    await existingPromise;
    return;
  }

  const initTask = (async (): Promise<void> => {
    await db.executeDdl(REPLY_ACK_DDL);
  })();
  initializedDbPromises.set(db, initTask);
  try {
    await initTask;
  } catch (err: unknown) {
    initializedDbPromises.delete(db);
    throw err;
  }
}

/**
 * 从鉴权上下文解析可读的操作者标识（用于记录 `acked_by` / `updated_by`）。
 * @param auth SEC-01 鉴权上下文。
 * @returns 非空操作者标识字符串。
 */
function getAckActorLabel(auth: security.AuthContext): string {
  if (typeof auth.username === 'string' && auth.username.trim().length > 0) {
    return auth.username.trim().slice(0, 128);
  }
  if (typeof auth.displayName === 'string' && auth.displayName.trim().length > 0) {
    return auth.displayName.trim().slice(0, 128);
  }
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) {
    return auth.userId.trim().slice(0, 128);
  }
  if (auth.isLocal) return 'local_boss';

  return auth.role;
}

/**
 * 读取当前生效的「待阅回复」配置状态（优先读取 `reply_ack_settings` 持久化覆盖，缺省回落 `config.yaml`）。
 * @param input 包含 Cordis 上下文的单对象入参（遵循 `#783` 规范）。
 * @returns 生效配置快照。
 */
export async function getEffectiveReplyAckSetting(input: {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
}): Promise<ReplyAckSettingsSnapshot> {
  const configDefault = readConfigDefaultRequireReplyAck(input.ctx);
  const db = getDbService(input.ctx);
  if (db === undefined) {
    return {
      enabled: configDefault,
      enabledSince: null,
      source: 'config',
      configDefault,
    };
  }

  await ensureReplyAckTables(db);
  const storedRow = await db.findOne(replyAckSettingsTable, { settingKey: SETTINGS_DEFAULT_KEY });
  if (storedRow === undefined) {
    return {
      enabled: configDefault,
      enabledSince: null,
      source: 'config',
      configDefault,
    };
  }

  let enabledSince: number | null = null;
  if (typeof storedRow.enabledSince === 'number' && Number.isFinite(storedRow.enabledSince)) {
    enabledSince = storedRow.enabledSince;
  }
  return {
    enabled: storedRow.enabled === 1,
    enabledSince,
    source: 'db',
    configDefault,
  };
}

/**
 * 将生效的 `ui.require_reply_ack` 合并注入脱敏后的 `/api/settings` 响应对象中（不修改原始内存配置对象）。
 * @param input 包含 Cordis 上下文与已脱敏 settings 对象的单对象入参。
 * @returns 包含 `ui.require_reply_ack` 的浅拷贝配置快照。
 */
export async function attachReplyAckToSettingsSnapshot(input: {
  readonly ctx: cordis.Context;        /** Cordis 插件上下文句柄 */
  readonly maskedSettings: unknown;    /** 经 SEC-02 脱敏后的配置快照 */
}): Promise<unknown> {
  if (!checks.isRecord(input.maskedSettings)) return input.maskedSettings;

  const effective = await getEffectiveReplyAckSetting({ ctx: input.ctx });
  let existingUi: Record<string, unknown> = {};
  if (checks.isRecord(input.maskedSettings.ui)) {
    existingUi = input.maskedSettings.ui;
  }
  return {
    ...input.maskedSettings,
    ui: {
      ...existingUi,
      require_reply_ack: effective.enabled,
    },
  };
}

/**
 * 持久化更新「待阅回复」配置开关与可选 `enabledSince` 起始时间（不修改 `config.yaml`）。
 * @param input 包含上下文、新开关值、可选起始时间戳与操作者的单对象入参。
 * @returns 更新后的生效配置快照。
 */
export async function saveReplyAckSetting(input: {
  readonly ctx: cordis.Context;                  /** Cordis 上下文句柄 */
  readonly enabled: boolean;                     /** 目标开启状态 */
  readonly enabledSince?: number | null;         /** 可选显式指定起始时间戳（undefined 保留原值） */
  readonly actor: string;                        /** 操作者标识 */
}): Promise<ReplyAckSettingsSnapshot> {
  const configDefault = readConfigDefaultRequireReplyAck(input.ctx);
  const db = getDbService(input.ctx);
  if (db === undefined) {
    throw new Error('数据库服务尚未就绪，无法保存待阅回复配置');
  }

  await ensureReplyAckTables(db);
  const existingRow = await db.findOne(replyAckSettingsTable, { settingKey: SETTINGS_DEFAULT_KEY });
  let wasEnabled = configDefault;
  if (existingRow !== undefined) {
    wasEnabled = existingRow.enabled === 1;
  }

  let nextEnabledSince: number | null = null;
  if (existingRow !== undefined && typeof existingRow.enabledSince === 'number') {
    nextEnabledSince = existingRow.enabledSince;
  }
  if (input.enabledSince !== undefined) {
    nextEnabledSince = input.enabledSince;
  }
  //M 从关闭态切换为开启态（或尚未记录起点）且调用方未显式传入 enabledSince 时，自动以当前毫秒为起点，防止历史旧回复瞬间刷屏。
  if (input.enabled && input.enabledSince === undefined && (!wasEnabled || nextEnabledSince === null)) {
    nextEnabledSince = Date.now();
  }

  let enabledInt = 0;
  if (input.enabled) {
    enabledInt = 1;
  }
  await db.upsert(
    replyAckSettingsTable,
    {
      settingKey: SETTINGS_DEFAULT_KEY,
      enabled: enabledInt,
      enabledSince: nextEnabledSince,
      updatedAt: Date.now(),
      updatedBy: input.actor,
    },
    'settingKey',
    ['enabled', 'enabledSince', 'updatedAt', 'updatedBy'],
  );

  return {
    enabled: input.enabled,
    enabledSince: nextEnabledSince,
    source: 'db',
    configDefault,
  };
}

/**
 * 将任意文本归一化为单行紧凑标题摘要。
 * @param rawText 原始正文。
 * @returns 截断至 48 字符的标题摘要。
 */
function buildCompactTitle(rawText: string): string {
  const singleLine = rawText.replace(/\s+/gu, ' ').trim();
  if (singleLine.length === 0) return '新对话';

  const chars = Array.from(singleLine);
  if (chars.length <= MAX_SESSION_TITLE_CHARS) return singleLine;

  return `${chars.slice(0, MAX_SESSION_TITLE_CHARS).join('')}…`;
}

/**
 * 安全解析字符串字段，非字符串回落为空串。
 * @param raw 原始数据库列值。
 * @returns 字符串值。
 */
function readStringCol(raw: unknown): string {
  if (typeof raw === 'string') return raw;

  return '';
}

/**
 * 安全解析有限数字字段，无效值回落为默认值。
 * @param raw 原始数据库列值。
 * @param fallback 默认回落值。
 * @returns 有效数字。
 */
function readNumberCol(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;

  return fallback;
}

/**
 * 从会话 ID、会话元数据 JSON 与消息发送者综合推导渠道标识（优先识别显式桌面/HTTP 与飞书发送方）。
 * @param input 会话 ID、元数据 JSON 与发送者标识。
 * @returns 归一化渠道标识（如 feishu / http）。
 */
function resolveReplyChannel(input: {
  readonly sessionId: string;        /** 会话 ID */
  readonly metaJson: string;         /** 会话元数据 JSON */
  readonly sender: string;           /** 消息发送方 */
}): string {
  const cleanSender = input.sender.trim().toLowerCase();
  if (cleanSender.startsWith('feishu:')) return 'feishu';
  if (cleanSender.length > 0 && !cleanSender.startsWith('feishu')) return 'http';

  if (input.metaJson.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(input.metaJson);
      if (checks.isRecord(parsed) && typeof parsed.channel === 'string' && parsed.channel.trim().length > 0) {
        return parsed.channel.trim();
      }
    } catch {
      //M 元数据 JSON 解析失败时继续使用兜底推导。
    }
  }
  if (input.sessionId.startsWith('feishu_') || input.sessionId.startsWith('ses_feishu_')) {
    return 'feishu';
  }

  return 'http';
}

/**
 * 格式化外部 Relay AI 来源展示标签（如「萧和大管家 · 外部AI」）。
 * @param displayName 外部节点展示名。
 * @param workerId 外部节点唯一 ID。
 * @returns 可读来源标签。
 */
function formatExternalSourceLabel(displayName: string, workerId: string): string {
  const cleanName = displayName.trim() || workerId.trim() || '外部AI';
  return `${cleanName} · 外部AI`;
}

/**
 * 校验当前账号是否有权查看指定工作区的会话回复（P0-3 / R1：对 `member` 角色严格遵循 Fail-Closed 工作区白名单）。
 * @param auth SEC-01 鉴权上下文。
 * @param workspace 消息所属工作区名。
 * @returns 有权查看返回 true。
 */
function isWorkspaceVisibleToAuth(auth: security.AuthContext, workspace: string): boolean {
  if (auth.role === 'boss_admin') return true;
  if (auth.allowedWorkspaces === undefined || auth.allowedWorkspaces.length === 0) return true;

  const cleanWs = workspace.trim();
  if (cleanWs.length === 0) return false;

  return auth.allowedWorkspaces.includes(cleanWs);
}

/**
 * 校验当前账号是否有权查看指定会话元数据对应的回复（阻断普通成员读取管理员或他人归属会话）。
 * @param auth SEC-01 鉴权上下文。
 * @param metaJson 会话 `meta_json` 原始字符串。
 * @returns 有权查看返回 true。
 */
function isSessionMetaVisibleToAuth(auth: security.AuthContext, metaJson: string): boolean {
  if (auth.role === 'boss_admin') return true;
  if (metaJson.trim().length === 0) return true;

  try {
    const parsed: unknown = JSON.parse(metaJson);
    if (!checks.isRecord(parsed)) return true;

    let ownerRole = '';
    if (typeof parsed.ownerRole === 'string') {
      ownerRole = parsed.ownerRole.trim();
    }
    if (ownerRole === 'boss_admin') return false;

    let ownerUserId = '';
    if (typeof parsed.ownerUserId === 'string') {
      ownerUserId = parsed.ownerUserId.trim();
    }
    let authUserId = '';
    if (typeof auth.userId === 'string') {
      authUserId = auth.userId.trim();
    }
    if (ownerUserId.length > 0 && (authUserId.length === 0 || ownerUserId !== authUserId)) {
      return false;
    }

    let ownerUsername = '';
    if (typeof parsed.ownerUsername === 'string') {
      ownerUsername = parsed.ownerUsername.trim();
    }
    let authUsername = '';
    if (typeof auth.username === 'string') {
      authUsername = auth.username.trim();
    }
    if (ownerUsername.length > 0 && authUsername.length > 0 && ownerUsername !== authUsername) {
      return false;
    }
  } catch {
    //G P0-3 Fail-Closed：非管理员遇到损坏的会话元数据 JSON 时拒绝放行，防止异常数据绕过归属隔离。
    return false;
  }
  return true;
}

/**
 * 读取全部已注册外部 Relay 节点的 `workerId -> displayName` 展示名映射表。
 * @param db 数据库服务实例。
 * @returns 节点展示名映射表。
 */
async function loadRelayWorkerNameMap(db: DbService): Promise<Map<string, string>> {
  const nameMap = new Map<string, string>();
  const hasWorkersTable = await db.tableExists('relay_workers');
  if (!hasWorkersTable) return nameMap;

  const rows = await db.query<Record<string, unknown>>(
    'SELECT worker_id, display_name FROM relay_workers',
  );
  for (const row of rows) {
    const workerId = readStringCol(row.worker_id).trim();
    const displayName = readStringCol(row.display_name).trim();
    if (workerId.length > 0) {
      nameMap.set(workerId, displayName || workerId);
    }
  }
  return nameMap;
}

/**
 * 读取全部已回执且带非空回复正文的外部 Relay 消息（用于丰富 `messages` 归属及补齐独立 Relay 回信）。
 * @param db 数据库服务实例。
 * @returns 按回执时间降序排列的已回执外部协同消息数组。
 */
async function loadRepliedRelayMessages(db: DbService): Promise<NormalizedRelayReply[]> {
  const hasRelayTable = await db.tableExists('relay_messages');
  if (!hasRelayTable) return [];

  const rows = await db.query<RawRelayReplyRow>(
    [
      'SELECT id, direction, from_worker, to_worker, session_id, text, reply_text, created_at, replied_at',
      'FROM relay_messages',
      "WHERE state = 'replied' AND reply_text IS NOT NULL AND TRIM(reply_text) != ''",
      'ORDER BY COALESCE(replied_at, created_at) DESC',
      'LIMIT 500',
    ].join(' '),
  );
  const out: NormalizedRelayReply[] = [];
  for (const row of rows) {
    const id = readNumberCol(row.id, 0);
    if (id <= 0) {
      continue;
    }
    const createdAt = readNumberCol(row.created_at, 0);
    const repliedAt = readNumberCol(row.replied_at, createdAt);
    out.push({
      id,
      toWorker: readStringCol(row.to_worker).trim() || 'external',
      sessionId: readStringCol(row.session_id).trim(),
      text: readStringCol(row.text),
      replyText: readStringCol(row.reply_text),
      createdAt,
      repliedAt,
    });
  }
  return out;
}

/**
 * 尝试将一条 `messages` 持久化消息匹配到对应的已回执外部 `relay_messages` 条目（避免双计数并识别外部 AI 身份）。
 * @param input 消息行摘要、按会话索引的外部回执表与已消费集合。
 * @returns 命中的外部回执条目或 undefined。
 */
function matchMirroredRelayReply(input: {
  readonly sessionId: string;                                              /** 会话 ID */
  readonly replyText: string;                                              /** 消息回复正文 */
  readonly relayBySession: ReadonlyMap<string, NormalizedRelayReply[]>;    /** 按会话索引的外部回执表 */
  readonly consumedRelayIds: ReadonlySet<number>;                          /** 已消费的 relay_messages 主键集合 */
}): NormalizedRelayReply | undefined {
  const candidates = input.relayBySession.get(input.sessionId);
  if (candidates === undefined || candidates.length === 0) return undefined;

  const trimmedReply = input.replyText.trim();
  for (const candidate of candidates) {
    if (input.consumedRelayIds.has(candidate.id)) {
      continue;
    }
    if (candidate.replyText.trim() === trimmedReply) return candidate;
  }
  return undefined;
}

/**
 * 查询全部未读 AI 回复问答对（同时覆盖内部 Bot 回复与外部 Relay AI 回信），并附带已读 ID 集合与可选单会话明细。
 * @param input 包含上下文、鉴权信息、返回上限与可选会话过滤的单对象入参。
 * @returns 标准化未读回复列表与已读状态查询结果。
 */
export async function queryUnackedReplies(input: {
  readonly ctx: cordis.Context;           /** Cordis 上下文句柄 */
  readonly auth: security.AuthContext;    /** 当前请求 SEC-01 鉴权上下文 */
  readonly limit?: number;                /** 返回最大条数（默认 100，最大 500） */
  readonly sessionId?: string;            /** 可选目标会话 ID（附带返回该会话全部回复已读状态） */
  readonly includeAll?: boolean;          /** 是否忽略 enabledSince 过滤（默认 false） */
}): Promise<UnackedRepliesQueryResult> {
  const settings = await getEffectiveReplyAckSetting({ ctx: input.ctx });
  const db = getDbService(input.ctx);
  if (db === undefined) {
    return {
      enabled: settings.enabled,
      enabledSince: settings.enabledSince,
      totalCount: 0,
      items: [],
      ackedMessageIds: [],
    };
  }

  await ensureReplyAckTables(db);
  const ackRows = await db.findMany(replyAcksTable);
  const ackMap = new Map<string, ReplyAckRow>();
  for (const ackRow of ackRows) {
    ackMap.set(ackRow.messageId, ackRow);
  }
  //G P0-3 / R1：仅收集当前账号可见会话内的已读消息 ID，严禁跨租户下发全局 reply_acks ID 列表。
  const visibleAckedSet = new Set<string>();

  const workerNameMap = await loadRelayWorkerNameMap(db);
  const relayReplies = await loadRepliedRelayMessages(db);
  const relayBySession = new Map<string, NormalizedRelayReply[]>();
  for (const relayEntry of relayReplies) {
    if (relayEntry.sessionId.length === 0) {
      continue;
    }
    let list = relayBySession.get(relayEntry.sessionId);
    if (list === undefined) {
      list = [];
      relayBySession.set(relayEntry.sessionId, list);
    }
    list.push(relayEntry);
  }

  const consumedRelayIds = new Set<number>();
  const unackedItems: UnackedReplyItem[] = [];
  const filterSessionId = input.sessionId?.trim() ?? '';
  const sessionReplies: SessionReplyAckRef[] = [];
  const effectiveSince = settings.enabledSince;
  const applySinceFilter = input.includeAll !== true && effectiveSince !== null && effectiveSince > 0;

  const hasMessagesTable = await db.tableExists('messages');
  const hasSessionsTable = await db.tableExists('sessions');
  if (hasMessagesTable) {
    let sql = [
      'SELECT m.id, m.session_id, m.bot_id, m.bot_name, m.sender, m.workspace, m.text, m.reply,',
      'm.status, m.created_at, m.updated_at',
      'FROM messages m',
      "WHERE TRIM(m.reply) != '' AND m.status != 'pending'",
      'ORDER BY m.updated_at DESC',
      'LIMIT 500',
    ].join(' ');
    if (hasSessionsTable) {
      //M 严禁在 LEFT JOIN 中拉取巨型 sessions.transcript_json（百条消息 × 几十 MB 轨迹会瞬间引发 OOM）。
      sql = [
        'SELECT m.id, m.session_id, m.bot_id, m.bot_name, m.sender, m.workspace, m.text, m.reply,',
        'm.status, m.created_at, m.updated_at,',
        's.kind AS session_kind, s.meta_json AS session_meta_json',
        'FROM messages m',
        'LEFT JOIN sessions s ON s.id = m.session_id',
        "WHERE TRIM(m.reply) != '' AND m.status != 'pending'",
        'ORDER BY m.updated_at DESC',
        'LIMIT 500',
      ].join(' ');
    }

    const msgRows = await db.query<RawJoinedMessageRow>(sql);
    for (const row of msgRows) {
      const messageId = readStringCol(row.id).trim();
      const sessionId = readStringCol(row.session_id).trim();
      const replyText = readStringCol(row.reply);
      if (messageId.length === 0 || replyText.trim().length === 0) {
        continue;
      }

      //G P0-3 / R1 核心修复：先执行 matchMirroredRelayReply 并登记 consumedRelayIds，
      //G 再做工作区/租户过滤，防止不可见工作区的镜像外部回复逃逸到下方独立 relayReplies 补齐循环造成跨租户泄露！
      const matchedRelay = matchMirroredRelayReply({
        sessionId,
        replyText,
        relayBySession,
        consumedRelayIds,
      });
      if (matchedRelay !== undefined) {
        consumedRelayIds.add(matchedRelay.id);
      }

      const sessionKind = readStringCol(row.session_kind).trim();
      if (sessionKind === 'guest' || sessionId.startsWith('peer_')) {
        continue;
      }

      const workspace = readStringCol(row.workspace).trim();
      if (!isWorkspaceVisibleToAuth(input.auth, workspace)) {
        continue;
      }

      const metaJson = readStringCol(row.session_meta_json);
      if (!isSessionMetaVisibleToAuth(input.auth, metaJson)) {
        continue;
      }

      const questionText = readStringCol(row.text);
      const botId = readStringCol(row.bot_id).trim();
      const botName = readStringCol(row.bot_name).trim() || botId || '助手';
      const sender = readStringCol(row.sender).trim();
      const createdAt = readNumberCol(row.created_at, 0);
      const updatedAt = readNumberCol(row.updated_at, createdAt);
      let replyTimestamp = updatedAt;
      if (replyTimestamp <= 0) {
        replyTimestamp = createdAt;
      }

      let isExternalRelay = false;
      let workerId: string | undefined;
      let resolvedBotId = botId;
      let resolvedBotName = botName;
      let sourceLabel = botName;
      let channel = resolveReplyChannel({ sessionId, metaJson, sender });

      if (matchedRelay !== undefined) {
        isExternalRelay = true;
        workerId = matchedRelay.toWorker;
        resolvedBotId = matchedRelay.toWorker;
        resolvedBotName = workerNameMap.get(matchedRelay.toWorker) ?? matchedRelay.toWorker;
        sourceLabel = formatExternalSourceLabel(resolvedBotName, matchedRelay.toWorker);
      }

      if (matchedRelay === undefined) {
        const relayPrefixMatch = LEADING_RELAY_AT_RE.exec(questionText.trim());
        if (relayPrefixMatch !== null && relayPrefixMatch[1] !== undefined) {
          const alias = relayPrefixMatch[1].trim();
          if (alias.length > 0) {
            isExternalRelay = true;
            workerId = alias;
            resolvedBotName = workerNameMap.get(alias) ?? alias;
            sourceLabel = formatExternalSourceLabel(resolvedBotName, alias);
          }
        }
      }

      if (channel.length === 0) {
        channel = 'http';
      }

      const ackRecord = ackMap.get(messageId);
      if (ackRecord !== undefined) {
        visibleAckedSet.add(messageId);
      }
      if (filterSessionId.length > 0 && sessionId === filterSessionId) {
        sessionReplies.push({
          messageId,
          sessionId,
          questionText,
          replyText,
          createdAt: replyTimestamp,
          acked: ackRecord !== undefined,
          ackedAt: ackRecord?.ackedAt ?? null,
          isExternalRelay,
          sourceLabel,
        });
      }

      if (ackRecord !== undefined) {
        continue;
      }
      if (applySinceFilter && replyTimestamp < effectiveSince) {
        continue;
      }

      const sessionTitle = buildCompactTitle(questionText);
      const item: UnackedReplyItem = {
        messageId,
        sessionId,
        sessionTitle,
        botId: resolvedBotId,
        botName: resolvedBotName,
        sourceLabel,
        channel,
        questionText,
        replyText,
        createdAt: replyTimestamp,
        isExternalRelay,
        ...(workerId !== undefined && { workerId }),
      };
      unackedItems.push(item);
    }
  }

  //M 补齐未镜像进 messages 表的独立外部 Relay AI 回信（如直调 /api/relay/reply 产生的结果）。
  //G P0-3 / R1 Fail-Closed：非 boss_admin 严禁看到无会话归属的独立 relay_<id>；
  //G 带 session_id 的记录必须正向证实其关联会话存在、非 guest、命中工作区白名单且归属可见。
  const linkedRelaySessions = new Map<
    string,
    { readonly kind: string; readonly workspace: string; readonly metaJson: string }
  >();
  if (input.auth.role !== 'boss_admin' && hasSessionsTable) {
    const candidateSessionIds = new Set<string>();
    for (const relayEntry of relayReplies) {
      if (!consumedRelayIds.has(relayEntry.id) && relayEntry.sessionId.length > 0) {
        candidateSessionIds.add(relayEntry.sessionId);
      }
    }
    for (const candidateSid of candidateSessionIds) {
      const sRows = await db.query<Record<string, unknown>>(
        'SELECT kind, workspace, meta_json FROM sessions WHERE id = ? LIMIT 1',
        [candidateSid],
      );
      if (sRows.length > 0) {
        linkedRelaySessions.set(candidateSid, {
          kind: readStringCol(sRows[0].kind).trim(),
          workspace: readStringCol(sRows[0].workspace).trim(),
          metaJson: readStringCol(sRows[0].meta_json),
        });
      }
    }
  }

  for (const relayEntry of relayReplies) {
    if (consumedRelayIds.has(relayEntry.id)) {
      continue;
    }
    if (relayEntry.sessionId.startsWith('peer_')) {
      continue;
    }
    if (input.auth.role !== 'boss_admin') {
      if (relayEntry.sessionId.length === 0) {
        continue;
      }
      const linkedSession = linkedRelaySessions.get(relayEntry.sessionId);
      if (linkedSession === undefined || linkedSession.kind === 'guest') {
        continue;
      }
      if (!isWorkspaceVisibleToAuth(input.auth, linkedSession.workspace)) {
        continue;
      }
      if (!isSessionMetaVisibleToAuth(input.auth, linkedSession.metaJson)) {
        continue;
      }
    }

    const syntheticId = `relay_${String(relayEntry.id)}`;
    const displayName = workerNameMap.get(relayEntry.toWorker) ?? relayEntry.toWorker;
    const sourceLabel = formatExternalSourceLabel(displayName, relayEntry.toWorker);
    const ackRecord = ackMap.get(syntheticId);
    if (ackRecord !== undefined) {
      visibleAckedSet.add(syntheticId);
    }

    if (filterSessionId.length > 0 && relayEntry.sessionId === filterSessionId) {
      sessionReplies.push({
        messageId: syntheticId,
        sessionId: relayEntry.sessionId,
        questionText: relayEntry.text,
        replyText: relayEntry.replyText,
        createdAt: relayEntry.repliedAt,
        acked: ackRecord !== undefined,
        ackedAt: ackRecord?.ackedAt ?? null,
        isExternalRelay: true,
        sourceLabel,
      });
    }

    if (ackRecord !== undefined) {
      continue;
    }
    if (applySinceFilter && relayEntry.repliedAt < effectiveSince) {
      continue;
    }

    unackedItems.push({
      messageId: syntheticId,
      sessionId: relayEntry.sessionId,
      sessionTitle: buildCompactTitle(relayEntry.text),
      botId: relayEntry.toWorker,
      botName: displayName,
      sourceLabel,
      channel: 'relay',
      questionText: relayEntry.text,
      replyText: relayEntry.replyText,
      createdAt: relayEntry.repliedAt,
      isExternalRelay: true,
      workerId: relayEntry.toWorker,
    });
  }

  unackedItems.sort((a, b) => b.createdAt - a.createdAt);
  let effectiveLimit = DEFAULT_UNACKED_LIMIT;
  if (typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0) {
    effectiveLimit = Math.min(input.limit, MAX_UNACKED_LIMIT);
  }

  let resultSessionReplies: readonly SessionReplyAckRef[] | undefined;
  if (filterSessionId.length > 0) {
    sessionReplies.sort((a, b) => a.createdAt - b.createdAt);
    resultSessionReplies = sessionReplies;
  }

  return {
    enabled: settings.enabled,
    enabledSince: settings.enabledSince,
    totalCount: unackedItems.length,
    items: unackedItems.slice(0, effectiveLimit),
    ackedMessageIds: [...visibleAckedSet],
    ...(resultSessionReplies !== undefined && { sessionReplies: resultSessionReplies }),
  };
}

/** 单条消息多租户可见性判定结果（P0-3 Fail-Closed）。 */
interface MessageVisibilityResolution {
  readonly found: boolean;        /** 目标消息是否存在于 messages 或 relay_messages */
  readonly visible: boolean;      /** 当前鉴权上下文是否有权查看与修改该消息已读状态 */
  readonly sessionId: string;     /** 关联会话 ID（仅在鉴权通过后可返回给调用方） */
}

/**
 * 校验指定会话 ID 对当前鉴权上下文是否可见（Fail-Closed：不存在或 guest/peer_/越界工作区/他人归属一律返回 false）。
 * @param db 数据库服务实例。
 * @param auth 当前请求 SEC-01 鉴权上下文。
 * @param sessionId 目标会话 ID。
 * @returns 允许访问返回 true。
 */
async function isSessionIdVisibleToAuth(
  db: DbService,
  auth: security.AuthContext,
  sessionId: string,
): Promise<boolean> {
  if (auth.role === 'boss_admin') return true;

  const cleanSid = sessionId.trim();
  if (cleanSid.length === 0 || cleanSid.startsWith('peer_')) return false;
  if (!(await db.tableExists('sessions'))) return false;

  const sRows = await db.query<Record<string, unknown>>(
    'SELECT kind, workspace, meta_json FROM sessions WHERE id = ? LIMIT 1',
    [cleanSid],
  );
  if (sRows.length === 0) return false;

  const kind = readStringCol(sRows[0].kind).trim();
  if (kind.length === 0 || kind === 'guest') return false;

  const workspace = readStringCol(sRows[0].workspace).trim();
  if (!isWorkspaceVisibleToAuth(auth, workspace)) return false;

  const metaJson = readStringCol(sRows[0].meta_json);
  return isSessionMetaVisibleToAuth(auth, metaJson);
}

/**
 * 校验指定消息 ID（`messages.id` 或 `relay_<id>`）的存在性与当前账号的多租户可见性（P0-3 Fail-Closed）。
 * @param db 数据库服务实例。
 * @param auth 当前请求 SEC-01 鉴权上下文。
 * @param messageId 目标消息主键 ID。
 * @returns 消息存在性、可见性及真实关联 `sessionId`。
 */
async function resolveMessageVisibilityForAuth(
  db: DbService,
  auth: security.AuthContext,
  messageId: string,
): Promise<MessageVisibilityResolution> {
  if (messageId.startsWith('relay_')) {
    const rawNum = messageId.slice('relay_'.length);
    if (!POSITIVE_INT_RE.test(rawNum) || !(await db.tableExists('relay_messages'))) {
      return { found: false, visible: false, sessionId: '' };
    }
    const rows = await db.query<Record<string, unknown>>(
      'SELECT session_id FROM relay_messages WHERE id = ? LIMIT 1',
      [Number(rawNum)],
    );
    if (rows.length === 0) return { found: false, visible: false, sessionId: '' };

    const sessionId = readStringCol(rows[0].session_id).trim();
    if (auth.role === 'boss_admin') return { found: true, visible: true, sessionId };

    if (sessionId.length === 0 || sessionId.startsWith('peer_')) {
      return { found: true, visible: false, sessionId };
    }
    const visible = await isSessionIdVisibleToAuth(db, auth, sessionId);
    return { found: true, visible, sessionId };
  }

  if (!(await db.tableExists('messages'))) return { found: false, visible: false, sessionId: '' };

  const hasSessionsTable = await db.tableExists('sessions');
  let sql = 'SELECT m.session_id, m.workspace FROM messages m WHERE m.id = ? LIMIT 1';
  if (hasSessionsTable) {
    sql = [
      'SELECT m.session_id, m.workspace, s.kind AS session_kind, s.meta_json AS session_meta_json',
      'FROM messages m',
      'LEFT JOIN sessions s ON s.id = m.session_id',
      'WHERE m.id = ? LIMIT 1',
    ].join(' ');
  }
  const rows = await db.query<Record<string, unknown>>(sql, [messageId]);
  if (rows.length === 0) return { found: false, visible: false, sessionId: '' };

  const sessionId = readStringCol(rows[0].session_id).trim();
  if (auth.role === 'boss_admin') return { found: true, visible: true, sessionId };

  if (sessionId.length === 0 || sessionId.startsWith('peer_')) {
    return { found: true, visible: false, sessionId };
  }
  const sessionKind = readStringCol(rows[0].session_kind).trim();
  if (sessionKind === 'guest' || (hasSessionsTable && sessionKind.length === 0)) {
    return { found: true, visible: false, sessionId };
  }
  const workspace = readStringCol(rows[0].workspace).trim();
  if (!isWorkspaceVisibleToAuth(auth, workspace)) return { found: true, visible: false, sessionId };

  const metaJson = readStringCol(rows[0].session_meta_json);
  if (!isSessionMetaVisibleToAuth(auth, metaJson)) {
    return { found: true, visible: false, sessionId };
  }
  return { found: true, visible: true, sessionId };
}

/**
 * 按消息 ID 反查其关联的 `session_id`（兼容 `messages` 表与 `relay_<id>` 独立回信）。
 * @param db 数据库服务实例。
 * @param messageId 目标消息主键 ID。
 * @returns 查得的会话 ID（未找到返回空串）。
 */
async function lookupSessionIdForMessage(db: DbService, messageId: string): Promise<string> {
  if (messageId.startsWith('relay_')) {
    const rawNum = messageId.slice('relay_'.length);
    if (POSITIVE_INT_RE.test(rawNum) && (await db.tableExists('relay_messages'))) {
      const rows = await db.query<Record<string, unknown>>(
        'SELECT session_id FROM relay_messages WHERE id = ? LIMIT 1',
        [Number(rawNum)],
      );
      if (rows.length > 0) return readStringCol(rows[0].session_id).trim();
    }
    return '';
  }

  if (await db.tableExists('messages')) {
    const rows = await db.query<Record<string, unknown>>(
      'SELECT session_id FROM messages WHERE id = ? LIMIT 1',
      [messageId],
    );
    if (rows.length > 0) return readStringCol(rows[0].session_id).trim();
  }
  return '';
}

/**
 * 标记单条 AI 回复为已读确认，或撤销其已读确认（`acked: false`）。
 * @param input 包含上下文、消息 ID、可选会话 ID、目标已读态与操作者的单对象入参。
 * @returns 更新后的单条已读状态。
 */
export async function setSingleReplyAck(input: {
  readonly ctx: cordis.Context;            /** Cordis 上下文句柄 */
  readonly auth?: security.AuthContext;    /** 可选请求鉴权上下文（非 boss_admin 强制 Fail-Closed 校验） */
  readonly messageId: string;              /** 目标消息主键 ID */
  readonly sessionId?: string;             /** 可选所属会话 ID */
  readonly acked: boolean;                 /** true=确认已读，false=撤销已读 */
  readonly actor: string;                  /** 操作者标识 */
}): Promise<{
  readonly messageId: string;         /** 目标消息主键 ID */
  readonly sessionId: string;         /** 所属会话 ID */
  readonly acked: boolean;            /** 最新已读状态 */
  readonly ackedAt: number | null;    /** 确认已读毫秒时间戳（撤销为 null） */
  readonly ackedBy: string | null;    /** 操作者标识（撤销为 null） */
}> {
  const db = getDbService(input.ctx);
  if (db === undefined) {
    throw new Error('数据库服务尚未就绪');
  }

  await ensureReplyAckTables(db);
  let resolvedSessionId = input.sessionId?.trim() ?? '';

  //G P0-3 Fail-Closed：非 boss_admin 操作单条已读/撤销前必须正向证实消息存在且归属可见会话，绝不回显未授权 sessionId！
  if (input.auth !== undefined && input.auth.role !== 'boss_admin') {
    const vis = await resolveMessageVisibilityForAuth(db, input.auth, input.messageId);
    if (!vis.found) {
      throw new security.SecurityError('SEC-01', 404, '目标回复消息不存在');
    }
    if (!vis.visible) {
      throw new security.SecurityError('SEC-01', 403, '无权查看或修改该回复消息的已读状态');
    }
    resolvedSessionId = vis.sessionId;
  }

  if (resolvedSessionId.length === 0) {
    resolvedSessionId = await lookupSessionIdForMessage(db, input.messageId);
  }

  if (!input.acked) {
    await db.execute('DELETE FROM reply_acks WHERE message_id = ?', [input.messageId]);
    return {
      messageId: input.messageId,
      sessionId: resolvedSessionId,
      acked: false,
      ackedAt: null,
      ackedBy: null,
    };
  }

  const now = Date.now();
  await db.upsert(
    replyAcksTable,
    {
      messageId: input.messageId,
      sessionId: resolvedSessionId,
      ackedAt: now,
      ackedBy: input.actor,
    },
    'messageId',
    ['sessionId', 'ackedAt', 'ackedBy'],
  );

  return {
    messageId: input.messageId,
    sessionId: resolvedSessionId,
    acked: true,
    ackedAt: now,
    ackedBy: input.actor,
  };
}

/**
 * 一键批量确认全部待阅回复为已读（支持按 `messageIds[]`、`sessionId` 或全局全部未读）。
 * @param input 包含上下文、鉴权上下文、可选过滤范围与操作者的单对象入参。
 * @returns 本次实际确认的条数与消息 ID 列表。
 */
export async function ackAllReplies(input: {
  readonly ctx: cordis.Context;                /** Cordis 上下文句柄 */
  readonly auth: security.AuthContext;         /** 当前请求鉴权上下文 */
  readonly sessionId?: string;                 /** 可选仅确认指定会话的未读回复 */
  readonly messageIds?: readonly string[];     /** 可选显式指定批量确认的消息 ID 列表 */
  readonly actor: string;                      /** 操作者标识 */
}): Promise<{
  readonly ackedCount: number;                    /** 本次成功标记已读的消息条数 */
  readonly ackedMessageIds: readonly string[];    /** 本次成功标记已读的消息 ID 集合 */
}> {
  const db = getDbService(input.ctx);
  if (db === undefined) {
    throw new Error('数据库服务尚未就绪');
  }

  await ensureReplyAckTables(db);
  const targets: Array<{ readonly messageId: string; readonly sessionId: string }> = [];
  const seen = new Set<string>();
  const cleanSessionFilter = input.sessionId?.trim() ?? '';

  //G P0-3 Fail-Closed：非 boss_admin 指定 sessionId 时必须先通过会话可见性校验。
  if (cleanSessionFilter.length > 0 && input.auth.role !== 'boss_admin') {
    const canAccessSession = await isSessionIdVisibleToAuth(db, input.auth, cleanSessionFilter);
    if (!canAccessSession) {
      throw new security.SecurityError('SEC-01', 403, '无权批量修改该会话的已读状态');
    }
  }

  if (input.messageIds !== undefined && input.messageIds.length > 0) {
    for (const rawId of input.messageIds.slice(0, MAX_BATCH_ACK_IDS)) {
      const cleanId = rawId.trim();
      if (cleanId.length === 0 || cleanId.length > MAX_MESSAGE_ID_LEN || seen.has(cleanId)) {
        continue;
      }
      seen.add(cleanId);
      if (input.auth.role !== 'boss_admin') {
        const vis = await resolveMessageVisibilityForAuth(db, input.auth, cleanId);
        if (!vis.found || !vis.visible) {
          throw new security.SecurityError('SEC-01', 403, '无权批量修改包含未授权或不存在消息的已读状态');
        }
        if (cleanSessionFilter.length > 0 && vis.sessionId !== cleanSessionFilter) {
          throw new security.SecurityError('SEC-01', 403, '无权批量修改其他会话的消息已读状态');
        }
        targets.push({ messageId: cleanId, sessionId: vis.sessionId });
        continue;
      }
      const foundSid = await lookupSessionIdForMessage(db, cleanId);
      targets.push({ messageId: cleanId, sessionId: foundSid });
    }
  }

  if (input.messageIds === undefined || input.messageIds.length === 0) {
    const unackedSnapshot = await queryUnackedReplies({
      ctx: input.ctx,
      auth: input.auth,
      limit: MAX_UNACKED_LIMIT,
      includeAll: true,
    });
    for (const item of unackedSnapshot.items) {
      if (cleanSessionFilter.length > 0 && item.sessionId !== cleanSessionFilter) {
        continue;
      }
      if (seen.has(item.messageId)) {
        continue;
      }
      seen.add(item.messageId);
      targets.push({ messageId: item.messageId, sessionId: item.sessionId });
    }
  }

  const now = Date.now();
  const ackedIds: string[] = [];
  if (targets.length > 0) {
    await db.transaction(async (tx) => {
      for (const target of targets) {
        await tx.upsert(
          replyAcksTable,
          {
            messageId: target.messageId,
            sessionId: target.sessionId,
            ackedAt: now,
            ackedBy: input.actor,
          },
          'messageId',
          ['sessionId', 'ackedAt', 'ackedBy'],
        );
        ackedIds.push(target.messageId);
      }
    });
  }

  return {
    ackedCount: ackedIds.length,
    ackedMessageIds: ackedIds,
  };
}

/**
 * 校验并提取 `GET /api/replies/unacked` 查询参数。
 * @param req Fastify 请求对象。
 * @returns 解析后的查询选项或可读 400 错误提示。
 */
function parseUnackedQuery(req: FastifyRequest):
  | { readonly ok: true; readonly limit: number; readonly sessionId?: string; readonly includeAll: boolean }
  | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(req.query)) {
    return { ok: true, limit: DEFAULT_UNACKED_LIMIT, includeAll: false };
  }

  let limit = DEFAULT_UNACKED_LIMIT;
  const rawLimit = req.query.limit;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    if (typeof rawLimit !== 'string' || !POSITIVE_INT_RE.test(rawLimit.trim())) {
      return { ok: false, error: '参数 limit 必须为正整数' };
    }
    const parsedLimit = Number(rawLimit.trim());
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      return { ok: false, error: '参数 limit 必须大于等于 1' };
    }
    limit = Math.min(parsedLimit, MAX_UNACKED_LIMIT);
  }

  let sessionId: string | undefined;
  const rawSessionId = req.query.sessionId;
  if (typeof rawSessionId === 'string' && rawSessionId.trim().length > 0) {
    sessionId = rawSessionId.trim();
  }

  const includeAll = req.query.includeAll === '1' || req.query.includeAll === 'true';
  return { ok: true, limit, sessionId, includeAll };
}

/**
 * 校验消息 ID 路径参数，拦截空串、超长或控制字符。
 * @param rawMessageId 原始路径参数。
 * @returns 清洗后的安全消息 ID 或 undefined。
 */
function parseSafeMessageId(rawMessageId: string): string | undefined {
  const clean = rawMessageId.trim();
  if (clean.length === 0 || clean.length > MAX_MESSAGE_ID_LEN) return undefined;
  if (/[\0\r\n]/u.test(clean)) return undefined;

  return clean;
}

/**
 * 幂等向 Fastify 5 服务挂载全部「待阅回复」配置与已读确认 REST 路由（全量受 SEC-01 鉴权保护）。
 * @param input 包含 Fastify HTTP 服务与 Cordis 上下文的单对象入参（遵循 `#783` 规范）。
 */
export function registerReplyAckRoutes(input: RegisterReplyAckRoutesInput): void {
  const { server, ctx } = input;
  if (mountedReplyAckServers.has(server)) return;

  mountedReplyAckServers.add(server);
  const app = server.getFastify();

  //M 1. GET /api/ui/reply-ack/settings：读取当前生效的「待阅回复」配置开关与起点时间。
  app.get('/api/ui/reply-ack/settings', async (req, reply) => {
    const auth = server.getRequestAuth(req);
    assertReplyAckAuthAllowed(auth);

    const snapshot = await getEffectiveReplyAckSetting({ ctx });
    await reply.code(200).send({
      ok: true,
      ...snapshot,
    });
  });

  //M 2. PUT /api/ui/reply-ack/settings：持久化更新全局「待阅回复」配置开关（R2 修复：严限 boss_admin）。
  app.put('/api/ui/reply-ack/settings', async (req, reply) => {
    const auth = server.getRequestAuth(req);
    security.requireBossAdmin(auth);

    if (!checks.isRecord(req.body) || typeof req.body.enabled !== 'boolean') {
      await reply.code(400).send({ ok: false, error: '参数 enabled 必须为布尔值' });
      return;
    }

    let enabledSince: number | null | undefined;
    if (Object.hasOwn(req.body, 'enabledSince')) {
      const rawSince = req.body.enabledSince;
      if (rawSince === null) {
        enabledSince = null;
      }
      if (rawSince !== null && rawSince !== undefined) {
        if (typeof rawSince !== 'number' || !Number.isSafeInteger(rawSince) || rawSince < 0) {
          await reply.code(400).send({ ok: false, error: '参数 enabledSince 必须为非负整数毫秒时间戳或 null' });
          return;
        }
        enabledSince = rawSince;
      }
    }

    const updated = await saveReplyAckSetting({
      ctx,
      enabled: req.body.enabled,
      enabledSince,
      actor: getAckActorLabel(auth),
    });
    await reply.code(200).send({
      ok: true,
      ...updated,
    });
  });

  //M 3. GET /api/replies/unacked：查询全部待阅 AI 回复（覆盖内部 Bot 与外部 Relay 回信）。
  app.get('/api/replies/unacked', async (req, reply) => {
    const auth = server.getRequestAuth(req);
    assertReplyAckAuthAllowed(auth);

    const parsedQuery = parseUnackedQuery(req);
    if (!parsedQuery.ok) {
      await reply.code(400).send({ ok: false, error: parsedQuery.error });
      return;
    }

    const result = await queryUnackedReplies({
      ctx,
      auth,
      limit: parsedQuery.limit,
      sessionId: parsedQuery.sessionId,
      includeAll: parsedQuery.includeAll,
    });
    await reply.code(200).send({
      ok: true,
      ...result,
    });
  });

  //M 4. POST /api/replies/ack-all：一键批量确认全部或指定会话/指定 ID 集合的回复为已读。
  app.post('/api/replies/ack-all', async (req, reply) => {
    const auth = server.getRequestAuth(req);
    assertReplyAckAuthAllowed(auth);

    let sessionId: string | undefined;
    let messageIds: string[] | undefined;
    if (checks.isRecord(req.body)) {
      if (typeof req.body.sessionId === 'string' && req.body.sessionId.trim().length > 0) {
        sessionId = req.body.sessionId.trim();
      }
      if (req.body.messageIds !== undefined) {
        if (!Array.isArray(req.body.messageIds)) {
          await reply.code(400).send({ ok: false, error: '参数 messageIds 必须为字符串数组' });
          return;
        }
        const cleanedList: string[] = [];
        for (const entry of req.body.messageIds) {
          if (typeof entry !== 'string' || entry.trim().length === 0) {
            await reply.code(400).send({ ok: false, error: '参数 messageIds 每项必须为非空字符串' });
            return;
          }
          cleanedList.push(entry.trim());
        }
        messageIds = cleanedList;
      }
    }

    const ackResult = await ackAllReplies({
      ctx,
      auth,
      sessionId,
      messageIds,
      actor: getAckActorLabel(auth),
    });
    await reply.code(200).send({
      ok: true,
      ...ackResult,
    });
  });

  //M 5. POST /api/replies/:messageId/ack：单条确认已读或撤销已读（body.acked 默认 true，传 false 撤销）。
  app.post<{ Params: { messageId: string } }>('/api/replies/:messageId/ack', async (req, reply) => {
    const auth = server.getRequestAuth(req);
    assertReplyAckAuthAllowed(auth);

    const messageId = parseSafeMessageId(req.params.messageId);
    if (messageId === undefined) {
      await reply.code(400).send({ ok: false, error: '非法的消息 ID 参数 messageId' });
      return;
    }

    let acked = true;
    let sessionId: string | undefined;
    if (checks.isRecord(req.body)) {
      if (req.body.acked !== undefined) {
        if (typeof req.body.acked !== 'boolean') {
          await reply.code(400).send({ ok: false, error: '参数 acked 必须为布尔值' });
          return;
        }
        acked = req.body.acked;
      }
      if (typeof req.body.sessionId === 'string' && req.body.sessionId.trim().length > 0) {
        sessionId = req.body.sessionId.trim();
      }
    }

    const updated = await setSingleReplyAck({
      ctx,
      auth,
      messageId,
      sessionId,
      acked,
      actor: getAckActorLabel(auth),
    });
    await reply.code(200).send({
      ok: true,
      ...updated,
    });
  });
}
