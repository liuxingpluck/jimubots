/**
 * Bots 会话分叉节点对齐与快照切片模块（归属 `agent-core/bots` L3 层）：
 * 负责将 `messages` 表持久化轮次与 `transcript` 完整轨迹精确对齐（含二跳分叉继承前缀处理），生成隔离分叉快照。
 */
import type { SessionMessage } from '../../../Sessions.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as traceDebug from './TraceDebug.ts';
import type { StoredMessageRecord, StoredSessionRecord } from './Types.ts';

/**
 * 在消息轨迹中从指定起始位置匹配单条持久化消息记录所覆盖的 `[start, end)` 区间。
 * @param transcript 完整消息轨迹数组。
 * @param row 待匹配的消息表行。
 * @param startIndex 起始搜索下标。
 * @returns 匹配成功返回结束下标（不含），失败返回 -1。
 */
function matchSingleTurnEndIndex(
  transcript: readonly SessionMessage[],
  row: StoredMessageRecord,
  startIndex: number,
): number {
  if (startIndex >= transcript.length) return -1;

  const startMsg = transcript[startIndex];
  const userTextMatched =
    startMsg.text === row.text || startMsg.text === traceDebug.parseInlineTraceDebugTag(row.text).promptText;
  if (startMsg.role !== 'user' || !userTextMatched) return -1;

  //M 跳过本轮产生的全部 toolCall assistant 与 toolResult 中间步骤，定位本轮最终回复。
  const expectedCallIds = new Set(row.toolRecords.map((rec) => rec.callId));
  let cursor = startIndex + 1;
  while (cursor < transcript.length) {
    const msg = transcript[cursor];
    if (msg.role === 'toolResult') {
      if (msg.toolCallId !== undefined) {
        expectedCallIds.delete(msg.toolCallId);
      }
      cursor += 1;
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      cursor += 1;
      continue;
    }
    if (msg.role === 'assistant' && row.status === 'done') {
      if (expectedCallIds.size === 0 && msg.text === row.reply) return cursor + 1;

      return -1;
    }
    if (msg.role === 'user') return cursor;

    cursor += 1;
  }

  if (row.status !== 'done') return cursor;

  return -1;
}

/**
 * 尝试从给定起点下标开始连续对齐全部源消息行，返回每行对应的轨迹截断下标映射。
 * @param transcript 源会话完整轨迹。
 * @param rows 按时间升序排列的源消息表记录。
 * @param startOffset 起始对齐下标（非分叉为 0，分叉会话可跳过继承前缀）。
 * @returns 对齐成功返回每条消息对应的轨迹长度数组；无法完整对齐返回 undefined。
 */
function tryAlignTurnsFromOffset(
  transcript: readonly SessionMessage[],
  rows: readonly StoredMessageRecord[],
  startOffset: number,
): number[] | undefined {
  const endIndices: number[] = [];
  let cursor = startOffset;
  for (const row of rows) {
    const nextEnd = matchSingleTurnEndIndex(transcript, row, cursor);
    if (nextEnd < 0) return undefined;

    endIndices.push(nextEnd);
    cursor = nextEnd;
  }
  if (cursor !== transcript.length) return undefined;

  return endIndices;
}

/**
 * 计算源会话在全部消息行上的轨迹切片边界映射（支持普通会话与二跳分叉会话）。
 * @param source 源会话完整记录。
 * @param rows 源会话自己的消息表行列表。
 * @returns 起始前缀边界与每条消息行结束下标数组。
 */
function computeTurnAlignments(
  source: StoredSessionRecord,
  rows: readonly StoredMessageRecord[],
): { readonly prefixEndIndex: number; readonly turnEndIndices: readonly number[] } {
  if (rows.length === 0) {
    return {
      prefixEndIndex: source.transcript.length,    /** 无本会话新增轮次时全部轨迹均为继承前缀 */
      turnEndIndices: [],                          /** 无新增消息截断下标 */
    };
  }

  //M 非分叉会话一定从下标 0 开始顺序匹配。
  if (source.originSessionId.length === 0) {
    const direct = tryAlignTurnsFromOffset(source.transcript, rows, 0);
    if (direct !== undefined) {
      return {
        prefixEndIndex: 0,         /** 原始根会话无继承前缀 */
        turnEndIndices: direct,    /** 各轮结束轨迹下标 */
      };
    }
  }

  //M 二跳分叉会话需跳过继承自父会话的前缀消息，优先按时间戳对齐最后一段连续区间。
  const firstRow = rows[0];
  const firstPromptText = traceDebug.parseInlineTraceDebugTag(firstRow.text).promptText;
  const candidateStarts: number[] = [];
  for (let i = 0; i < source.transcript.length; i += 1) {
    const msg = source.transcript[i];
    if (msg.role === 'user' && (msg.text === firstRow.text || msg.text === firstPromptText)) {
      candidateStarts.push(i);
    }
  }

  //M 先尝试时间戳完全满足 `msg.timestamp >= firstRow.createdAt` 的最靠后匹配，防止同文撞车。
  for (let idx = candidateStarts.length - 1; idx >= 0; idx -= 1) {
    const startPos = candidateStarts[idx];
    if (source.transcript[startPos].timestamp < firstRow.createdAt) {
      continue;
    }
    const aligned = tryAlignTurnsFromOffset(source.transcript, rows, startPos);
    if (aligned !== undefined) {
      return {
        prefixEndIndex: startPos,    /** 继承自源会话的前缀截断长度 */
        turnEndIndices: aligned,     /** 本会话新增各轮的结束下标 */
      };
    }
  }

  for (let idx = candidateStarts.length - 1; idx >= 0; idx -= 1) {
    const startPos = candidateStarts[idx];
    const aligned = tryAlignTurnsFromOffset(source.transcript, rows, startPos);
    if (aligned !== undefined) {
      return {
        prefixEndIndex: startPos,    /** 兼容人工构造时间戳的继承前缀截断长度 */
        turnEndIndices: aligned,     /** 本会话新增各轮的结束下标 */
      };
    }
  }

  return {
    prefixEndIndex: 0,
    turnEndIndices: rows.map(() => source.transcript.length),
  };
}

/**
 * 依据可选 `forkFromNodeId` 解析源会话的截断消息快照与实际分叉节点 ID。
 * @param source 源会话持久化记录。
 * @param rows 按时间升序排列的源会话消息记录。
 * @param requestedNodeId 请求锚定的分叉节点 ID（省略则取最新节点）。
 * @returns 截断后的消息快照切片与实际分叉节点 ID。
 */
export function resolveForkSnapshot(
  source: StoredSessionRecord,
  rows: readonly StoredMessageRecord[],
  requestedNodeId?: string,
): { readonly snapshotMessages: SessionMessage[]; readonly resolvedNodeId: string } {
  const cleanNodeId = requestedNodeId?.trim() ?? '';

  //M 未指定分叉节点时：截取源会话完整最新轨迹，并回填最新已完结节点的 turnNodeId。
  if (cleanNodeId.length === 0) {
    let latestNodeId = source.forkFromNodeId;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].turnNodeId.length > 0) {
        latestNodeId = rows[i].turnNodeId;
        break;
      }
    }
    return {
      snapshotMessages: sessionCodec.deepCloneMessages(source.transcript),    /** 完整最新轨迹深拷贝 */
      resolvedNodeId: latestNodeId,                                           /** 源会话最新完结节点 ID */
    };
  }

  const alignment = computeTurnAlignments(source, rows);
  //M 若锚点恰好等于源会话继承的 forkFromNodeId（尚未污染继承前缀），直接返回继承前缀快照。
  if (source.forkFromNodeId.length > 0 && cleanNodeId === source.forkFromNodeId) {
    const hasOwnTarget = rows.some((row) => row.turnNodeId === cleanNodeId);
    if (!hasOwnTarget) {
      return {
        snapshotMessages: sessionCodec.deepCloneMessages(source.transcript.slice(0, alignment.prefixEndIndex)),
        resolvedNodeId: cleanNodeId,
      };
    }
  }

  const hitIdx = rows.findIndex((row) => row.turnNodeId === cleanNodeId);
  if (hitIdx < 0) {
    throw new Error(`未找到源会话 ${source.id} 的分叉节点：${cleanNodeId}`);
  }

  const sliceEnd = alignment.turnEndIndices[hitIdx] ?? source.transcript.length;
  return {
    snapshotMessages: sessionCodec.deepCloneMessages(source.transcript.slice(0, sliceEnd)),
    resolvedNodeId: cleanNodeId,
  };
}
