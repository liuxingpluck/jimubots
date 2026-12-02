/**
 * Bots 只读历史翻查服务与 `read_session_history` 工具注册模块（归属 `agent-core/bots` L6 层）：
 * 支持按关键词或向前游标翻查超出最近 100 条活跃窗口的历史轨迹，并严格限定跨会话读取边界（P0-1）。
 */
import type { Tools } from '../../../Tools.ts';
import * as security from '../../../utils/Security.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as store from './Store.ts';
import type { ReadSessionHistoryInput, ReadSessionHistoryResult, SessionHistoryEntry } from './Types.ts';
import * as types from './Types.ts';

/**
 * 按关键词或向前游标翻查指定会话（或分叉源会话）的更早历史消息，突破默认最近 100 条截断限制。
 * @param rt Bots 运行时状态容器。
 * @param input 翻查历史消息参数（单对象入参 `#783`）。
 * @returns 命中的历史消息列表、原始下标与下一页游标。
 */
export async function readSessionHistory(
  rt: BotsRuntime,
  input: ReadSessionHistoryInput,
): Promise<ReadSessionHistoryResult> {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) {
    throw new Error('readSessionHistory 要求非空 sessionId');
  }

  let limit = types.DEFAULT_HISTORY_PAGE_LIMIT;
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > types.MAX_HISTORY_PAGE_LIMIT) {
      throw new Error(
        `readSessionHistory 的 limit 必须为 1~${String(types.MAX_HISTORY_PAGE_LIMIT)} 的整数`,
      );
    }
    limit = input.limit;
  }

  const transcript = await store.loadSessionTranscript(rt, cleanSessionId);

  let endExclusive = transcript.length;
  if (input.beforeIndex !== undefined) {
    if (!Number.isInteger(input.beforeIndex) || input.beforeIndex < 0) {
      throw new Error(`readSessionHistory 的 beforeIndex 必须为非负整数：${String(input.beforeIndex)}`);
    }
    endExclusive = Math.min(input.beforeIndex, transcript.length);
  }

  const cleanQuery = input.query?.trim().toLowerCase() ?? '';
  const matchedEntries: SessionHistoryEntry[] = [];
  for (let idx = 0; idx < endExclusive; idx += 1) {
    const msg = transcript[idx];
    if (cleanQuery.length > 0) {
      const textHit = msg.text.toLowerCase().includes(cleanQuery);
      let toolsHit = false;
      if (!textHit && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
        toolsHit = JSON.stringify(msg.toolCalls).toLowerCase().includes(cleanQuery);
      }
      if (!textHit && !toolsHit) {
        continue;
      }
    }
    matchedEntries.push({
      index: idx,                  /** 原始消息轨迹下标 */
      role: msg.role,              /** 消息角色 */
      text: msg.text,              /** 消息正文 */
      timestamp: msg.timestamp,    /** 写入毫秒时间戳 */
    });
  }

  const sliceStart = Math.max(0, matchedEntries.length - limit);
  const pageItems = matchedEntries.slice(sliceStart);
  const hasMore = sliceStart > 0;
  let nextBeforeIndex: number | null = null;
  if (hasMore && pageItems.length > 0) {
    nextBeforeIndex = pageItems[0].index;
  }

  return {
    sessionId: cleanSessionId,            /** 实际查阅的目标会话 ID */
    totalMessages: transcript.length,     /** 目标会话总消息数 */
    nextBeforeIndex,                      /** 下一页向前翻页游标 */
    hasMore,                              /** 是否仍有更早记录 */
    items: pageItems,                     /** 命中的历史消息列表 */
  };
}

/**
 * 可选向 ctx.tools 注册只读历史消息翻查工具 read_session_history（支持关键词检索与游标翻页）。
 * @param rt Bots 运行时状态容器。
 */
export function registerHistoryTool(rt: BotsRuntime): void {
  if (rt.historyToolRegistered) return;

  const toolsService: Tools | undefined = rt.ctx.get('tools');
  if (toolsService === undefined) return;

  rt.historyToolRegistered = true;
  toolsService.register({
    name: 'read_session_history',
    description:
      '按关键词或 beforeIndex 游标只读翻查原会话/源会话历史消息，用于查阅超过最近 100 条截断限制的更早上下文。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '可选目标会话 ID；省略时分叉会话默认回溯源会话 originSessionId，否则查当前会话',
        },
        query: { type: 'string', description: '可选关键词过滤（大小写不敏感匹配消息正文或工具调用）' },
        beforeIndex: { type: 'integer', minimum: 0, description: '可选游标：仅返回下标小于该值的更早消息' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: types.MAX_HISTORY_PAGE_LIMIT,
          description: '可选单页最大返回条数（默认 20，最大 100）',
        },
      },
      additionalProperties: false,
    },
    requiredParams: [],
    sessionKinds: ['front', 'work', 'background'],
    /** 执行只读历史消息翻查，严格限定仅可查阅当前会话或其血缘源会话 originSessionId（P0-1 防跨会话读取）。 */
    run: async (args, session) => {
      const currentStored = await store.getSession(rt, session.row.id);
      const allowedSessionIds = new Set<string>([session.row.id]);
      if (currentStored !== undefined && currentStored.originSessionId.length > 0) {
        allowedSessionIds.add(currentStored.originSessionId);
      }

      let targetSessionId: string | undefined;
      if (typeof args.sessionId === 'string' && args.sessionId.trim().length > 0) {
        const requestedId = args.sessionId.trim();
        if (!allowedSessionIds.has(requestedId)) {
          throw new security.SecurityError(
            'SEC-01',
            403,
            `当前会话无权跨会话读取历史记录：${requestedId}`,
          );
        }
        targetSessionId = requestedId;
      }
      if (targetSessionId === undefined) {
        if (currentStored !== undefined && currentStored.originSessionId.length > 0) {
          targetSessionId = currentStored.originSessionId;
        }
      }
      if (targetSessionId === undefined) {
        targetSessionId = session.row.id;
      }

      let query: string | undefined;
      if (typeof args.query === 'string') {
        query = args.query;
      }
      let beforeIndex: number | undefined;
      if (typeof args.beforeIndex === 'number') {
        beforeIndex = args.beforeIndex;
      }
      let limit: number | undefined;
      if (typeof args.limit === 'number') {
        limit = args.limit;
      }

      const result = await readSessionHistory(rt, {
        sessionId: targetSessionId,    /** 实际查阅的目标会话 ID */
        query,                         /** 可选关键词 */
        beforeIndex,                   /** 可选游标 */
        limit,                         /** 可选条数上限 */
      });
      return JSON.stringify(result, null, 2);
    },
  });
}
