/**
 * 积木 AI 会话地图状态持久化与实时流合并辅助函数：
 * 1. 安全读写浏览器 localStorage 中按 botId 分组的手动拖拽坐标；
 * 2. 将 ChatStore.runningTurns 实时状态合并进图谱快照，做到 0ms 并发跳动响应。
 */
import type * as types from '../../core/Types.ts';
import type * as mapTypes from './MapTypes.ts';

/** localStorage 存储各机器人手动拖拽坐标的键名。 */
const MAP_POSITIONS_STORAGE_KEY = 'jimubots.session-map.positions.v1';

/**
 * 从 localStorage 安全恢复按 botId 分组的手动节点坐标表。
 * @returns 坐标映射字典。
 */
export function loadSavedPositionsFromStorage(): Readonly<
  Record<string, Readonly<Record<string, mapTypes.MapPosition>>>
> {
  try {
    if (typeof window === 'undefined') return {};

    const raw = window.localStorage.getItem(MAP_POSITIONS_STORAGE_KEY);
    if (raw === null || raw.trim().length === 0) return {};

    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

    const out: Record<string, Record<string, mapTypes.MapPosition>> = {};
    for (const [botId, botMap] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof botMap !== 'object' || botMap === null || Array.isArray(botMap)) {
        continue;
      }
      const cleanBot: Record<string, mapTypes.MapPosition> = {};
      for (const [sid, rawPos] of Object.entries(botMap as Record<string, unknown>)) {
        if (typeof rawPos !== 'object' || rawPos === null || Array.isArray(rawPos)) {
          continue;
        }
        const posObj = rawPos as { readonly x?: unknown; readonly y?: unknown };
        if (typeof posObj.x === 'number' && typeof posObj.y === 'number') {
          if (Number.isFinite(posObj.x) && Number.isFinite(posObj.y)) {
            cleanBot[sid] = { x: Math.round(posObj.x), y: Math.round(posObj.y) };
          }
        }
      }
      out[botId] = cleanBot;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 将最新手动节点坐标表写入浏览器 localStorage。
 * @param input 按 botId 分组的坐标字典。
 */
export function persistPositionsToStorage(input: {
  readonly data: Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>>;
}): void {
  try {
    if (typeof window === 'undefined') return;

    window.localStorage.setItem(MAP_POSITIONS_STORAGE_KEY, JSON.stringify(input.data));
  } catch {
    return;
  }
}

/**
 * 将实时 runningTurns 并发状态与最新回复预览无延迟合并进地图快照节点。
 * @param input 当前地图快照、目标机器人 ID 与 ChatStore 活跃运行态字典。
 * @returns 合并实时态后的会话节点列表。
 */
export function mergeSnapshotWithLiveTurns(input: {
  readonly snapshot: mapTypes.SessionMapSnapshot | undefined;
  readonly botId: string;
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
}): readonly mapTypes.SessionMapNode[] {
  let baseNodes: readonly mapTypes.SessionMapNode[] = [];
  if (input.snapshot !== undefined) {
    baseNodes = input.snapshot.nodes;
  }
  const liveById = new Map<string, types.RunningTurnMeta>();
  for (const turn of Object.values(input.runningTurns)) {
    if (turn.botId === input.botId) {
      liveById.set(turn.sessionId, turn);
    }
  }
  if (liveById.size === 0) return baseNodes;

  const nowMs = Date.now();
  const seen = new Set<string>();
  const merged: mapTypes.SessionMapNode[] = [];
  for (const node of baseNodes) {
    const live = liveById.get(node.id);
    seen.add(node.id);
    if (live === undefined) {
      merged.push(node);
      continue;
    }
    let nextReply = node.replyPreview;
    if (live.liveReplyPreview.trim().length > 0) {
      nextReply = live.liveReplyPreview.trim().slice(0, 200);
    }
    merged.push({
      ...node,
      state: live.state,
      steps: Math.max(node.steps, live.steps),
      replyPreview: nextReply,
      elapsedMs: Math.max(node.elapsedMs, Math.max(0, nowMs - live.startedAt)),
      updatedAt: Math.max(node.updatedAt, nowMs),
    });
  }

  let latestGroup = 'wave-1';
  if (merged.length > 0) {
    const lastNode = merged[merged.length - 1];
    if (lastNode !== undefined && nowMs - lastNode.createdAt <= 15_000) {
      latestGroup = lastNode.concurrentGroup;
    }
    if (lastNode !== undefined && nowMs - lastNode.createdAt > 15_000) {
      latestGroup = `wave-live-${String(lastNode.createdAt)}`;
    }
  }

  for (const live of liveById.values()) {
    if (seen.has(live.sessionId)) {
      continue;
    }
    let liveOrigin = live.botId;
    if (typeof live.originBotId === 'string' && live.originBotId.trim().length > 0) {
      liveOrigin = live.originBotId.trim();
    }
    let liveCurrent = live.botId;
    if (typeof live.currentBotId === 'string' && live.currentBotId.trim().length > 0) {
      liveCurrent = live.currentBotId.trim();
    }
    let liveHandled: readonly string[] = [live.botId];
    if (Array.isArray(live.handledBotIds) && live.handledBotIds.length > 0) {
      liveHandled = live.handledBotIds;
    }
    let liveKind = 'front';
    if (typeof live.kind === 'string' && live.kind.trim().length > 0) {
      liveKind = live.kind.trim();
    }
    let liveModel = '';
    if (typeof live.model === 'string') {
      liveModel = live.model;
    }
    merged.push({
      id: live.sessionId,
      botId: live.botId,
      botName: live.botName,
      originBotId: liveOrigin,
      currentBotId: liveCurrent,
      handledBotIds: liveHandled,
      kind: liveKind,
      state: live.state,
      steps: live.steps,
      model: liveModel,
      createdAt: live.startedAt,
      updatedAt: nowMs,
      elapsedMs: Math.max(0, nowMs - live.startedAt),
      promptPreview: live.promptText.trim().slice(0, 160),
      replyPreview: live.liveReplyPreview.trim().slice(0, 200),
      messageCount: 1,
      toolCallCount: 0,
      forkFromSessionId: null,
      concurrentGroup: latestGroup,
    });
  }
  return merged;
}

/**
 * 合并持久化的手动坐标与拖拽中的临时坐标覆盖。
 * @param input 按 botId 分组的坐标表、当前机器人 ID 与拖拽临时位置。
 * @returns 合并后的单层坐标映射表。
 */
export function mergeManualAndDragPositions(input: {
  readonly manualPositionsByBot: Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>>;
  readonly botId: string;
  readonly dragOverride: { readonly sessionId: string; readonly position: mapTypes.MapPosition } | null;
}): Readonly<Record<string, mapTypes.MapPosition>> {
  const base = input.manualPositionsByBot[input.botId];
  const out: Record<string, mapTypes.MapPosition> = {};
  if (base !== undefined) {
    for (const [k, v] of Object.entries(base)) {
      out[k] = v;
    }
  }
  if (input.dragOverride !== null) {
    out[input.dragOverride.sessionId] = input.dragOverride.position;
  }
  return out;
}
