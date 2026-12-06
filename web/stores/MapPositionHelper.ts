/**
 * 积木 AI 会话地图作用域坐标持久化、视口缩放与实时运行态合并辅助模块：
 * 1. 彻底合并原 MapStoreHelper.ts 与 WorkspaceStoreHelper.ts 两份重复坐标读写、更新、重置与锚点缩放逻辑；
 * 2. 统一以 scopeId 标识作用域（机器人 ID 或工作区 ID），完整保留 __proto__/constructor/prototype 防护；
 * 3. 提供 mergeSnapshotWithLiveTurns 与 mergeManualAndDragPositions 供机器人地图与工作区画布共用；
 * 4. 调用方：web/stores/MapStore.ts、web/stores/WorkspaceStore.ts、web/shared/session-map/SessionMapCanvas.tsx。
 */
import type * as mapTypes from '../types/MapTypes.ts';
import type * as types from '../types/Types.ts';
import * as storageUtils from '../utils/StorageUtils.ts';

/** 允许的画布最小缩放比例（与 MapGeometry 保持一致，避免 stores 依赖 shared UI 层）。 */
export const MAP_MIN_SCALE = 0.15;

/** 允许的画布最大缩放比例。 */
export const MAP_MAX_SCALE = 1.8;

/**
 * 从 localStorage 安全恢复按 scopeId（机器人 ID 或工作区 ID）分组的手动节点坐标表。
 * 内置原型链保留键（__proto__/constructor/prototype）过滤，防范恶意 JSON 原型污染。
 * 调用方：web/stores/MapStore.ts、web/stores/WorkspaceStore.ts。
 * @param input localStorage 持久化存储键名包装对象。
 * @returns 清洗后的按作用域分组坐标字典。
 */
export function loadScopedPositionsFromStorage(input: {
  /** localStorage 存储键名。 */
  readonly storageKey: string;
}): mapTypes.ScopedManualPositionsMap {
  const parsed = storageUtils.readStorageJsonObject({ key: input.storageKey });
  if (parsed === undefined) return {};

  /** 清洗校验后的作用域坐标总表。 */
  const out: Record<string, Record<string, mapTypes.MapPosition>> = {};
  for (const [scopeId, scopeMap] of Object.entries(parsed)) {
    if (storageUtils.isReservedProtoKey({ key: scopeId })) {
      continue;
    }
    if (typeof scopeMap !== 'object' || scopeMap === null || Array.isArray(scopeMap)) {
      continue;
    }
    const cleanScope: Record<string, mapTypes.MapPosition> = {};
    for (const [sid, rawPos] of Object.entries(scopeMap as Record<string, unknown>)) {
      if (storageUtils.isReservedProtoKey({ key: sid })) {
        continue;
      }
      if (typeof rawPos !== 'object' || rawPos === null || Array.isArray(rawPos)) {
        continue;
      }
      const posObj = rawPos as { readonly x?: unknown; readonly y?: unknown };
      if (typeof posObj.x === 'number' && typeof posObj.y === 'number') {
        if (Number.isFinite(posObj.x) && Number.isFinite(posObj.y)) {
          cleanScope[sid] = { x: Math.round(posObj.x), y: Math.round(posObj.y) };
        }
      }
    }
    out[scopeId] = cleanScope;
  }
  return out;
}

/**
 * 更新并持久化单个作用域下指定节点的手动覆盖坐标。
 * 调用方：web/stores/MapStore.ts、web/stores/WorkspaceStore.ts。
 * @param input 存储键名、原坐标映射表、作用域 ID、会话 ID 与新坐标。
 * @returns 更新后的全量作用域坐标映射表。
 */
export function updateScopedPositionMap(input: {
  /** localStorage 存储键名。 */
  readonly storageKey: string;
  /** 更新前的全量作用域坐标字典。 */
  readonly prevAll: mapTypes.ScopedManualPositionsMap;
  /** 目标作用域标识（机器人 ID 或工作区 ID）。 */
  readonly scopeId: string;
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 拖拽落点世界坐标。 */
  readonly position: mapTypes.MapPosition;
}): mapTypes.ScopedManualPositionsMap {
  if (storageUtils.isReservedProtoKey({ key: input.scopeId })) return input.prevAll;
  if (storageUtils.isReservedProtoKey({ key: input.sessionId })) return input.prevAll;

  let prevScope: Readonly<Record<string, mapTypes.MapPosition>> = {};
  const found = input.prevAll[input.scopeId];
  if (found !== undefined) {
    prevScope = found;
  }
  const nextScope: Record<string, mapTypes.MapPosition> = {
    ...prevScope,
    [input.sessionId]: { x: Math.round(input.position.x), y: Math.round(input.position.y) },
  };
  const nextAll: mapTypes.ScopedManualPositionsMap = { ...input.prevAll, [input.scopeId]: nextScope };
  storageUtils.writeStorageJson({ key: input.storageKey, value: nextAll });
  return nextAll;
}

/**
 * 清空指定作用域的全部手动覆盖坐标并回写持久化存储。
 * 调用方：web/stores/MapStore.ts、web/stores/WorkspaceStore.ts。
 * @param input 存储键名、原坐标映射表与待重置作用域 ID。
 * @returns 清理后的全量作用域坐标映射表。
 */
export function clearScopedPositionMap(input: {
  /** localStorage 存储键名。 */
  readonly storageKey: string;
  /** 清理前的全量作用域坐标字典。 */
  readonly prevAll: mapTypes.ScopedManualPositionsMap;
  /** 待重置布局的作用域 ID。 */
  readonly scopeId: string;
}): mapTypes.ScopedManualPositionsMap {
  const nextAll: Record<string, Readonly<Record<string, mapTypes.MapPosition>>> = {};
  for (const [key, val] of Object.entries(input.prevAll)) {
    if (key !== input.scopeId) {
      nextAll[key] = val;
    }
  }
  storageUtils.writeStorageJson({ key: input.storageKey, value: nextAll });
  return nextAll;
}

/**
 * 以锚点像素坐标为中心计算缩放后的新视口状态（缩放倍率钳位至 [0.25, 1.8]）。
 * 调用方：web/stores/MapStore.ts、web/stores/WorkspaceStore.ts。
 * @param input 原视口、目标缩放倍率与锚点像素坐标。
 * @returns 新视口状态（若钳位后倍率未变返回 undefined）。
 */
export function computeZoomedViewport(input: {
  /** 缩放前的视口状态。 */
  readonly prev: mapTypes.MapViewport;
  /** 期望缩放后的目标倍率。 */
  readonly nextScale: number;
  /** 缩放锚点相对容器左缘像素坐标。 */
  readonly anchorX: number;
  /** 缩放锚点相对容器顶缘像素坐标。 */
  readonly anchorY: number;
}): mapTypes.MapViewport | undefined {
  const clamped = Math.max(
    MAP_MIN_SCALE,
    Math.min(MAP_MAX_SCALE, Number(input.nextScale.toFixed(3))),
  );
  if (clamped === input.prev.scale) return undefined;

  const worldX = (input.anchorX - input.prev.x) / input.prev.scale;
  const worldY = (input.anchorY - input.prev.y) / input.prev.scale;
  return {
    x: Math.round(input.anchorX - worldX * clamped),
    y: Math.round(input.anchorY - worldY * clamped),
    scale: clamped,
  };
}

/**
 * 合并持久化的手动坐标与拖拽中的临时坐标覆盖（统一按 scopeId 取值）。
 * 调用方：web/shared/session-map/SessionMapCanvas.tsx。
 * @param input 按作用域分组的坐标表、当前作用域 ID 与拖拽临时覆盖位置。
 * @returns 合并后的单层会话坐标映射表。
 */
export function mergeManualAndDragPositions(input: {
  /** 按作用域 ID 分组的持久化坐标字典。 */
  readonly manualPositionsByScope: mapTypes.ScopedManualPositionsMap;
  /** 当前展示的作用域 ID（机器人 ID 或工作区 ID）。 */
  readonly scopeId: string;
  /** 拖拽中的节点临时坐标覆盖（未拖拽时为 null）。 */
  readonly dragOverride: {
    /** 正在拖拽的会话编号。 */
    readonly sessionId: string;
    /** 拖拽中的实时世界坐标。 */
    readonly position: mapTypes.MapPosition;
  } | null;
}): Readonly<Record<string, mapTypes.MapPosition>> {
  const base = input.manualPositionsByScope[input.scopeId];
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

/**
 * 将 ChatStore 实时 runningTurns 并发状态与最新回复预览无延迟合并进机器人会话地图快照节点。
 * 调用方：web/plugins/session-map/SessionMapPane.tsx。
 * @param input 当前地图快照、目标机器人 ID 与 ChatStore 活跃运行态字典。
 * @returns 合并实时态后的会话节点列表。
 */
export function mergeSnapshotWithLiveTurns(input: {
  /** 服务端返回的会话地图快照。 */
  readonly snapshot: mapTypes.SessionMapSnapshot | undefined;
  /** 目标机器人 ID。 */
  readonly botId: string;
  /** ChatStore 当前并发运行中的回合字典。 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
}): readonly mapTypes.SessionMapNode[] {

  //==========================================================
  //  1. 筛选归属当前机器人的实时运行中回合
  //==========================================================
  let baseNodes: readonly mapTypes.SessionMapNode[] = [];
  if (input.snapshot !== undefined) {
    baseNodes = input.snapshot.nodes;
  }
  /** 按会话编号索引的实时运行中回合映射表。 */
  const liveById = new Map<string, types.RunningTurnMeta>();
  for (const turn of Object.values(input.runningTurns)) {
    if (turn.botId === input.botId) {
      liveById.set(turn.sessionId, turn);
    }
  }
  if (liveById.size === 0) return baseNodes;

  //==========================================================
  //  2. 将实时步数与预览覆盖至既有节点，并补齐尚未落盘的新发会话
  //==========================================================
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
