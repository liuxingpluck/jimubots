/**
 * Bots 会话状态、思考强度护栏、JSON 安全反序列化与库表行编解码模块（归属 `agent-core/bots` L2 层）：
 * 提供零副作用的元数据归一化、Relay 挂起态清洗、工具记录提取与数据库行到领域对象的纯转换函数。
 */
import type { SessionMessage, SessionMeta, SessionState } from '../../../Sessions.ts';
import * as checks from '../../../utils/Checks.ts';
import type { BotConfig } from '../../../utils/Checks.ts';
import type { BotMessageRow, BotSessionRow } from '../BotsSchema.ts';
import * as channelInput from './ChannelInput.ts';
import type {
  BotSessionKind,
  RelayPendingMeta,
  StoredMessageRecord,
  StoredSessionRecord,
  ThinkingEffort,
  ToolExecutionRecord,
} from './Types.ts';
import * as types from './Types.ts';

/** 兜底通用默认机器人配置（未配置 bots 段时使用，严禁写死特定人名）。 */
export const FALLBACK_BOT: BotConfig = {
  id: 'default',           /** 默认兜底机器人配置 ID */
  name: '助手',              /** 默认通用机器人显示名称 */
  model: 'mock/echo',      /** 默认使用的回声离线模型标识 */
  systemPrompt: '',        /** 默认系统提示词（为空不额外注入） */
  workspace: 'default',    /** 默认绑定的授权工作区名称 */
};

/** 合法会话状态白名单集合（用于将数据库文本安全规整为 SessionState）。 */
const VALID_SESSION_STATES = new Set<SessionState>(['idle', 'running', 'done', 'stopped', 'failed']);

/** 思考强度档位有序权重映射表（用于前/后台护栏封顶比较）。 */
const THINKING_EFFORT_RANK: Readonly<Record<ThinkingEffort, number>> = {
  minimal: 1,    /** 极简思考 */
  low: 2,        /** 低思考强度 */
  medium: 3,     /** 中等思考强度（前台默认封顶档） */
  high: 4,       /** 高思考强度（仅后台可用） */
  xhigh: 5,      /** 极高深度思考（仅后台可用） */
};

/**
 * 规整写入 session.meta.relayPending 的外部协同转发态元数据（剔除空串并保证可 JSON 序列化）。
 * @param raw 原始外部 AI 转发态信息。
 * @returns 规范化后的 RelayPendingMeta 快照。
 */
export function sanitizeRelayPendingMeta(raw: RelayPendingMeta): RelayPendingMeta {
  const workerId = channelInput.stripControlChars(raw.workerId).slice(0, 191);
  let displayName = channelInput.stripControlChars(raw.displayName).slice(0, 255);
  if (displayName.length === 0) {
    displayName = workerId;
  }

  let forwardedAt = Date.now();
  if (typeof raw.forwardedAt === 'number' && Number.isFinite(raw.forwardedAt) && raw.forwardedAt >= 0) {
    forwardedAt = Math.floor(raw.forwardedAt);
  }

  const sanitized: { -readonly [K in keyof RelayPendingMeta]: RelayPendingMeta[K] } = {
    workerId,
    displayName,
    forwardedAt,
  };
  if (typeof raw.helperName === 'string' && raw.helperName.trim().length > 0) {
    sanitized.helperName = channelInput.stripControlChars(raw.helperName).slice(0, 191);
  }
  if (Array.isArray(raw.prefixes)) {
    const cleanPrefixes = raw.prefixes
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim())
      .slice(0, 32);
    if (cleanPrefixes.length > 0) {
      sanitized.prefixes = cleanPrefixes;
    }
  }
  if (typeof raw.matchedPrefix === 'string' && raw.matchedPrefix.trim().length > 0) {
    sanitized.matchedPrefix = channelInput.stripControlChars(raw.matchedPrefix).slice(0, 128);
  }
  if (typeof raw.description === 'string' && raw.description.trim().length > 0) {
    sanitized.description = channelInput.stripControlChars(raw.description).slice(0, 255);
  }
  if (typeof raw.kind === 'string' && raw.kind.trim().length > 0) {
    sanitized.kind = channelInput.stripControlChars(raw.kind).slice(0, 128);
  }
  if (Array.isArray(raw.capabilities)) {
    const cleanCaps = raw.capabilities
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => channelInput.stripControlChars(entry).slice(0, 64))
      .slice(0, 32);
    if (cleanCaps.length > 0) {
      sanitized.capabilities = cleanCaps;
    }
  }
  if (typeof raw.relayMessageId === 'number' && Number.isSafeInteger(raw.relayMessageId) && raw.relayMessageId > 0) {
    sanitized.relayMessageId = raw.relayMessageId;
  }
  return sanitized;
}

/**
 * 将数据库持久化的会话状态文本安全规整为 SessionState（遇到未知异常状态时降级为 idle）。
 * @param rawState 状态文本。
 * @returns 合法 SessionState。
 */
export function toSessionState(rawState: string): SessionState {
  if (VALID_SESSION_STATES.has(rawState as SessionState)) return rawState as SessionState;

  return 'idle';
}

/**
 * 校验并规整会话类型（front / background），未传时按 fallback 处理。
 * @param rawKind 原始会话类型字符串。
 * @param fallback 默认兜底会话类型。
 * @returns 合法 BotSessionKind。
 */
export function normalizeSessionKind(rawKind: unknown, fallback: BotSessionKind = 'front'): BotSessionKind {
  if (rawKind === undefined || rawKind === null || rawKind === '') return fallback;
  if (rawKind === 'front' || rawKind === 'background') return rawKind;

  throw new Error(`非法的会话类型 kind：${JSON.stringify(rawKind) ?? typeof rawKind}（仅支持 front | background）`);
}

/**
 * 解析思考强度枚举值；支持别名 `'max'` 归一为 `'xhigh'`，strict=true 时拒绝未知取值。
 * @param rawEffort 原始思考强度取值。
 * @param strict 是否对未知字符串直接抛出校验错误。
 * @returns 规整后的 ThinkingEffort 或 undefined。
 */
export function parseThinkingEffort(rawEffort: unknown, strict: boolean): ThinkingEffort | undefined {
  if (rawEffort === undefined || rawEffort === null || rawEffort === '') return undefined;

  if (typeof rawEffort === 'string') {
    const normalized = rawEffort.trim().toLowerCase();
    if (normalized.length === 0) return undefined;
    if (normalized === 'max') return 'xhigh';
    if (Object.hasOwn(THINKING_EFFORT_RANK, normalized)) return normalized as ThinkingEffort;
  }

  if (strict) {
    throw new Error(`非法的思考强度 thinkingEffort：${JSON.stringify(rawEffort) ?? typeof rawEffort}`);
  }
  return undefined;
}

/**
 * 依据会话类型校验并封顶思考强度：`front` 会话默认 `'medium'` 且严禁超过 `'medium'`，`background` 放行高思考档。
 * @param kind 会话类型。
 * @param requested 可选期望思考强度。
 * @returns 合规的思考强度档位。
 */
export function clampThinkingEffortForKind(kind: BotSessionKind, requested?: ThinkingEffort): ThinkingEffort {
  if (kind === 'background') return requested ?? 'high';
  if (requested === undefined) return types.FRONT_MAX_THINKING_EFFORT;

  if (THINKING_EFFORT_RANK[requested] > THINKING_EFFORT_RANK[types.FRONT_MAX_THINKING_EFFORT]) {
    return types.FRONT_MAX_THINKING_EFFORT;
  }

  return requested;
}

/**
 * 读取并计算持久化会话当前生效的思考强度上限。
 * @param kind 会话类型。
 * @param meta 扩展元数据对象。
 * @returns 生效的 ThinkingEffort。
 */
export function resolveEffectiveMaxThinking(kind: BotSessionKind, meta: SessionMeta): ThinkingEffort {
  const fromMax = parseThinkingEffort(meta.maxThinkingEffort, false);
  const fromThinking = parseThinkingEffort(meta.thinkingEffort, false);
  return clampThinkingEffortForKind(kind, fromMax ?? fromThinking);
}

/**
 * 对前台会话执行思考档封顶护栏：强制 `meta.maxThinkingEffort <= 'medium'` 并截断过高 `thinkingEffort`。
 * @param meta 待守护的 SessionMeta 对象。
 * @returns 如果原本存在越限字段并发生钳制改写则返回 true。
 */
export function guardFrontSessionMeta(meta: SessionMeta): boolean {
  let clampedHigh = false;
  const rawMax = parseThinkingEffort(meta.maxThinkingEffort, false);
  if (rawMax !== undefined && THINKING_EFFORT_RANK[rawMax] > THINKING_EFFORT_RANK[types.FRONT_MAX_THINKING_EFFORT]) {
    clampedHigh = true;
  }

  const rawCur = parseThinkingEffort(meta.thinkingEffort, false);
  if (rawCur !== undefined && THINKING_EFFORT_RANK[rawCur] > THINKING_EFFORT_RANK[types.FRONT_MAX_THINKING_EFFORT]) {
    meta.thinkingEffort = types.FRONT_MAX_THINKING_EFFORT;
    clampedHigh = true;
  }

  meta.maxThinkingEffort = clampThinkingEffortForKind('front', rawMax);
  return clampedHigh;
}

/**
 * 从会话消息轨迹中提取配对的工具调用与执行结果记录。
 * @param messages 本轮新增消息切片。
 * @returns 工具调用摘要数组。
 */
export function extractToolRecords(messages: readonly SessionMessage[]): ToolExecutionRecord[] {
  //M 先索引全部 toolResult 回执，再按 assistant 工具调用顺序配对组装摘要。
  const resultMap = new Map<string, { text: string; isError: boolean }>();
  for (const msg of messages) {
    if (msg.role === 'toolResult' && msg.toolCallId !== undefined) {
      resultMap.set(msg.toolCallId, {
        text: msg.text,                   /** 工具返回文本 */
        isError: msg.isError === true,    /** 是否执行出错 */
      });
    }
  }

  const records: ToolExecutionRecord[] = [];  //M 本轮完整工具调用明细列表
  for (const msg of messages) {
    if (msg.role !== 'assistant' || msg.toolCalls === undefined) {
      continue;
    }
    for (const call of msg.toolCalls) {
      const outcome = resultMap.get(call.id);
      records.push({
        callId: call.id,                       /** 工具调用唯一 ID */
        name: call.name,                       /** 被调用的工具名 */
        arguments: call.arguments,             /** 工具调用入参对象 */
        output: outcome?.text ?? '',           /** 工具执行输出文本 */
        isError: outcome?.isError ?? false,    /** 工具执行是否失败 */
      });
    }
  }
  return records;
}

/**
 * 安全反序列化 JSON 数组，防止历史异常数据导致查询崩溃。
 * @param rawJson JSON 字符串。
 * @returns 解析出的数组或空数组。
 */
export function parseJsonArray<T>(rawJson: string): T[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (Array.isArray(parsed)) return parsed as T[];
  } catch {
    //G 损坏的历史 JSON 降级为空数组返回。
  }
  return [];
}

/**
 * 安全反序列化 JSON 对象，防止损坏历史 meta_json 或原型污染键导致恢复崩溃。
 * @param rawJson JSON 字符串。
 * @returns 安全的会话扩展元数据对象。
 */
export function parseJsonObject(rawJson: string): SessionMeta {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!checks.isRecord(parsed)) return {};

    //G 逐键过滤原型链保留字（__proto__/constructor/prototype），阻断反序列化污染。
    const safeMeta: SessionMeta = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (checks.RESERVED_PROTO_KEYS.has(key)) {
        continue;
      }
      safeMeta[key] = value;
    }
    return safeMeta;
  } catch {
    //G 损坏的历史 JSON 降级为空对象返回。
    return {};
  }
}

/**
 * 深拷贝会话消息轨迹切片，确保分叉会话后续改写与源会话完全物理隔离。
 * @param messages 待拷贝的消息切片。
 * @returns 独立的消息数组副本。
 */
export function deepCloneMessages(messages: readonly SessionMessage[]): SessionMessage[] {
  return JSON.parse(JSON.stringify(messages)) as SessionMessage[];
}

/**
 * 深拷贝会话元数据并剔除原型链保留键，隔离分叉会话与源会话引用。
 * @param rawMeta 源元数据对象。
 * @returns 独立的安全元数据副本。
 */
export function cloneSafeMeta(rawMeta: SessionMeta): SessionMeta {
  const cloned = JSON.parse(JSON.stringify(rawMeta)) as Record<string, unknown>;
  const safeMeta: SessionMeta = {};
  for (const [key, value] of Object.entries(cloned)) {
    if (checks.RESERVED_PROTO_KEYS.has(key)) {
      continue;
    }
    safeMeta[key] = value;
  }
  return safeMeta;
}

/**
 * 规整可选标签列表（去空白、去重并保持稳定顺序）。
 * @param rawTags 原始标签字符串数组。
 * @returns 规整后的标签列表。
 */
export function normalizeTags(rawTags: readonly string[] | undefined): string[] {
  if (rawTags === undefined) return [];

  const result: string[] = [];
  const seen = new Set<string>();
  for (const tag of rawTags) {
    const clean = tag.trim();
    if (clean.length === 0 || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

/**
 * 将持久化的会话行转换为对外 StoredSessionRecord。
 * @param row 数据库原始会话行。
 * @returns 带反序列化消息轨迹、分叉血缘与扩展 meta 的查询记录。
 */
export function toStoredSessionRecord(row: BotSessionRow): StoredSessionRecord {
  const meta = parseJsonObject(row.metaJson);
  const transcript = parseJsonArray<SessionMessage>(row.transcriptJson);
  let kind: BotSessionKind = 'front';
  if (row.kind === 'background') {
    kind = 'background';
  }
  if (row.kind === 'guest') {
    kind = 'guest';
  }
  const channel = channelInput.resolveSessionChannel({
    sessionId: row.id,    /** 会话主键 ID */
    meta,                 /** 扩展元数据对象 */
    transcript,           /** 完整消息轨迹 */
  });
  return {
    id: row.id,                                                    /** 会话主键 ID */
    botId: row.botId,                                              /** 机器人配置 ID */
    botName: row.botName,                                          /** 机器人显示名 */
    workspace: row.workspace,                                      /** 绑定工作区名 */
    model: row.model,                                              /** 当前模型标识 */
    state: row.state,                                              /** 会话当前状态 */
    steps: row.steps,                                              /** 累计推理步数 */
    reply: row.reply,                                              /** 最近回复文本 */
    transcript,                                                    /** 完整消息轨迹 */
    meta,                                                          /** 扩展元数据对象 */
    kind,                                                          /** 会话类型 */
    channel,                                                       /** 会话来源渠道标识 */
    originSessionId: row.originSessionId ?? '',                    /** 最初源会话 ID */
    forkFromNodeId: row.forkFromNodeId ?? '',                      /** 分叉来源节点 ID */
    taskId: row.taskId ?? '',                                      /** 可选关联任务 ID */
    maxThinkingEffort: resolveEffectiveMaxThinking(kind, meta),    /** 当前生效思考强度上限 */
    createdAt: row.createdAt,                                      /** 创建毫秒时间戳 */
    updatedAt: row.updatedAt,                                      /** 更新毫秒时间戳 */
  };
}

/**
 * 将持久化的消息行转换为对外 StoredMessageRecord。
 * @param row 数据库原始消息行。
 * @returns 带反序列化工具执行明细与轮次节点 ID 的查询记录。
 */
export function toStoredMessageRecord(row: BotMessageRow): StoredMessageRecord {
  return {
    id: row.id,                                                               /** 消息主键 ID */
    sessionId: row.sessionId,                                                 /** 所属会话 ID */
    botId: row.botId,                                                         /** 机器人 ID */
    botName: row.botName,                                                     /** 机器人名称 */
    sender: row.sender,                                                       /** 发送方标识 */
    from: row.sender,                                                         /** 入站来源标识 */
    channel: channelInput.resolveChannelFromSender(row.sender),               /** 入站渠道标识 */
    workspace: row.workspace,                                                 /** 生效工作区名称 */
    text: row.text,                                                           /** 用户入站消息文本 */
    reply: row.reply,                                                         /** 机器人回复文本 */
    status: row.status,                                                       /** 消息处理状态 */
    toolRecords: parseJsonArray<ToolExecutionRecord>(row.toolRecordsJson),    /** 工具调用明细 */
    turnNodeId: row.turnNodeId ?? '',                                         /** 本轮完结可寻址节点 ID */
    createdAt: row.createdAt,                                                 /** 创建毫秒时间戳 */
    updatedAt: row.updatedAt,                                                 /** 更新毫秒时间戳 */
  };
}
