/**
 * Bots 数据库只读查询、子会话落库与工作区边界缓存模块（归属 `agent-core/bots` L4 层）：
 * 封装 `sessions` / `messages` 表读写边界、中断消息收敛、完整轨迹加载及有界 LRU 工作区白名单缓存。
 */
import type { SessionMessage, SessionMeta } from '../../../Sessions.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import * as schema from '../BotsSchema.ts';
import type { BotSessionRow } from '../BotsSchema.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import type { ListSessionsInput, StoredMessageRecord, StoredSessionRecord } from './Types.ts';

/**
 * 按消息 ID 从数据库异步查询持久化消息、最终回复与工具调用记录。
 * @param rt Bots 运行时状态容器。
 * @param id 消息 ID。
 * @returns 消息记录或 undefined。
 */
export async function getMessage(rt: BotsRuntime, id: string): Promise<StoredMessageRecord | undefined> {
  const row = await rt.ctx.db.findOne(schema.botMessagesTable, { id });
  if (row === undefined) return undefined;

  return sessionCodec.toStoredMessageRecord(row);
}

/**
 * 按会话 ID 查询全部持久化消息明细（按创建时间升序）。
 * @param rt Bots 运行时状态容器。
 * @param sessionId 会话唯一 ID。
 * @returns 消息记录数组。
 */
export async function listSessionMessages(rt: BotsRuntime, sessionId: string): Promise<StoredMessageRecord[]> {
  const rows = await rt.ctx.db.findMany(schema.botMessagesTable, {
    where: { sessionId },
    orderBy: 'createdAt',
  });
  return rows.map((row) => sessionCodec.toStoredMessageRecord(row));
}

/**
 * 持久化一条由协同蜂群等上游服务派生的初始子会话记录到 sessions 表（封装写表边界，避免跨插件值导入 BotsSchema）。
 * @param rt Bots 运行时状态容器。
 * @param row 完整子会话物理行记录。
 */
export async function persistSeededChildSession(rt: BotsRuntime, row: BotSessionRow): Promise<void> {
  await rt.ctx.db.insert(schema.botSessionsTable, row);
}

/**
 * 将因服务重启中断而滞留在 `pending` 的消息标记为 `failed`，并在对应会话仍滞留 `running` 时一并收敛终态。
 * @param rt Bots 运行时状态容器。
 * @param input 目标消息 ID 与中断原因单对象入参（`#783`）。
 */
export async function markInterruptedMessage(
  rt: BotsRuntime,
  input: {
    readonly messageId: string;    /** 中断消息主键 ID */
    readonly reason: string;       /** 中文中断原因说明 */
  },
): Promise<void> {
  const cleanId = input.messageId.trim();
  if (cleanId.length === 0) return;

  const now = Date.now();
  const msgRow = await rt.ctx.db.findOne(schema.botMessagesTable, { id: cleanId });
  if (msgRow === undefined) return;

  await rt.ctx.db.transaction(async (tx) => {
    await tx.updateWhere(
      schema.botMessagesTable,
      {
        status: 'failed',
        reply: input.reason,
        updatedAt: now,
      },
      { id: cleanId },
    );
    await tx.updateWhere(
      schema.botSessionsTable,
      {
        state: 'failed',
        reply: input.reason,
        updatedAt: now,
      },
      { id: msgRow.sessionId, state: 'running' },
    );
  });

  const memSession = rt.ctx.sessions.get(msgRow.sessionId);
  if (memSession !== undefined && memSession.row.state === 'running') {
    const prevState = memSession.row.state;
    memSession.row.state = 'failed';
    memSession.row.reply = input.reason;
    rt.ctx.emit('session/change', memSession, prevState);
  }
}

/**
 * 按会话 ID 从数据库异步查询持久化会话状态、完整消息轨迹与分叉溯源字段。
 * @param rt Bots 运行时状态容器。
 * @param id 会话 ID。
 * @returns 会话记录或 undefined。
 */
export async function getSession(rt: BotsRuntime, id: string): Promise<StoredSessionRecord | undefined> {
  const row = await rt.ctx.db.findOne(schema.botSessionsTable, { id });
  if (row === undefined) return undefined;

  return sessionCodec.toStoredSessionRecord(row);
}

/**
 * 仅读取指定会话的 `meta_json` 扩展元数据（避免加载数十 MB 的 `transcript_json`，供恢复与补偿路径毫秒级扫描）。
 * @param rt Bots 运行时状态容器。
 * @param id 会话 ID。
 * @returns 反序列化后的 `SessionMeta` 或 undefined（会话不存在时）。
 */
export async function getSessionMeta(rt: BotsRuntime, id: string): Promise<SessionMeta | undefined> {
  const cleanId = id.trim();
  if (cleanId.length === 0) return undefined;

  const rows = await rt.ctx.db.query<{ readonly meta_json?: unknown }>(
    'SELECT meta_json FROM sessions WHERE id = ? LIMIT 1',
    [cleanId],
  );
  const firstRow = rows[0];
  if (firstRow === undefined) return undefined;

  let rawMeta = '{}';
  if (typeof firstRow.meta_json === 'string' && firstRow.meta_json.length > 0) {
    rawMeta = firstRow.meta_json;
  }
  return sessionCodec.parseJsonObject(rawMeta);
}

/**
 * 列出数据库中已持久化的会话记录（省略参数时按创建时间升序全量返回；传入筛选对象时按更新时间降序返回）。
 * @param rt Bots 运行时状态容器。
 * @param input 可选筛选与条数限制参数对象（`#783`）。
 * @returns 会话记录列表。
 */
export async function listSessions(rt: BotsRuntime, input?: ListSessionsInput): Promise<StoredSessionRecord[]> {
  if (input === undefined) {
    const rows = await rt.ctx.db.findMany(schema.botSessionsTable, { orderBy: 'createdAt' });
    return rows.map((row) => sessionCodec.toStoredSessionRecord(row));
  }
  if (input.excludeGuest === true && input.kind === 'guest') return [];

  const dbWhere: { botId?: string; workspace?: string; kind?: string } = {};
  if (input.botId !== undefined && input.botId.trim().length > 0) {
    dbWhere.botId = input.botId.trim();
  }
  if (input.workspace !== undefined && input.workspace.trim().length > 0) {
    dbWhere.workspace = input.workspace.trim();
  }
  if (input.kind !== undefined) {
    if (input.kind === 'guest') {
      dbWhere.kind = 'guest';
    }
    if (input.kind !== 'guest') {
      dbWhere.kind = sessionCodec.normalizeSessionKind(input.kind);
    }
  }

  let limit: number | undefined;
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new Error(`listSessions 的 limit 必须为正整数：${String(input.limit)}`);
    }
    limit = input.limit;
  }

  if (input.excludeGuest === true && input.kind === undefined) {
    const allRows = await rt.ctx.db.findMany(schema.botSessionsTable, {
      where: dbWhere,
      orderBy: 'updatedAt',
      orderDir: 'desc',
    });
    const nonGuestRows = allRows.filter((row) => row.kind !== 'guest');
    let boundedRows = nonGuestRows;
    if (limit !== undefined) {
      boundedRows = nonGuestRows.slice(0, limit);
    }
    return boundedRows.map((row) => sessionCodec.toStoredSessionRecord(row));
  }

  const rows = await rt.ctx.db.findMany(schema.botSessionsTable, {
    where: dbWhere,
    orderBy: 'updatedAt',
    orderDir: 'desc',
    limit,
  });
  return rows.map((row) => sessionCodec.toStoredSessionRecord(row));
}

/**
 * 按会话 ID 读取完整持久化（或内存回退）消息轨迹数组。
 * @param rt Bots 运行时状态容器。
 * @param sessionId 目标会话 ID。
 * @returns 完整消息轨迹数组。
 */
export async function loadSessionTranscript(rt: BotsRuntime, sessionId: string): Promise<readonly SessionMessage[]> {
  const stored = await getSession(rt, sessionId);
  if (stored !== undefined) return stored.transcript;

  const cached = rt.ctx.sessions.get(sessionId);
  if (cached !== undefined) return cached.messages;

  throw new Error(`未找到历史查询目标会话：${sessionId}`);
}

/**
 * 查询指定会话关联的授权工作区白名单边界（优先内存 LRU 缓存，次选内存与持久化 `meta.ownerAllowedWorkspaces`）。
 * @param rt Bots 运行时状态容器。
 * @param sessionId 目标会话唯一 ID。
 * @param stored 可选已查得的持久化会话记录（避免重复读库）。
 * @returns 非空工作区白名单数组或 undefined（无限制）。
 */
export function getSessionAllowedWorkspaces(
  rt: BotsRuntime,
  sessionId: string,
  stored?: StoredSessionRecord,
): readonly string[] | undefined {
  const cleanId = sessionId.trim();
  if (cleanId.length === 0) return undefined;

  const cachedBoundary = rt.sessionAllowedWorkspaces.get(cleanId);
  if (cachedBoundary !== undefined && cachedBoundary.length > 0) return cachedBoundary;

  const memSession = rt.ctx.sessions.get(cleanId);
  const rawMetaAllowed: unknown =
    memSession?.getMeta<unknown>('ownerAllowedWorkspaces') ?? stored?.meta?.ownerAllowedWorkspaces;
  if (!Array.isArray(rawMetaAllowed)) return undefined;

  const cleanedBoundary = rawMetaAllowed
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
  if (cleanedBoundary.length === 0) return undefined;

  return cleanedBoundary;
}

/**
 * 在有界 LRU 字典中登记指定会话的工作区白名单边界（最多保留 2000 条，防止长跑内存无界增长）。
 * @param rt Bots 运行时状态容器。
 * @param sessionId 目标会话 ID。
 * @param allowedWorkspaces 已核验的非空工作区白名单列表。
 */
export function recordSessionAllowedWorkspaces(
  rt: BotsRuntime,
  sessionId: string,
  allowedWorkspaces: readonly string[],
): void {
  if (allowedWorkspaces.length === 0) return;

  sessionHelpers.touchLruEntry(rt.sessionAllowedWorkspaces, sessionId, [...allowedWorkspaces]);
  if (rt.sessionAllowedWorkspaces.size > 2000) {
    const oldestKey = rt.sessionAllowedWorkspaces.keys().next().value;
    if (oldestKey !== undefined) {
      rt.sessionAllowedWorkspaces.delete(oldestKey);
    }
  }
}
