/**
 * 积木 AI 并发多会话 2 秒静默轮询管理器：
 * 1. 按 sessionId 维护轻量定时轮询句柄，运行中更新步数与简洁状态，进入终态后一次性整块刷新回复；
 * 2. 直接通过 Zustand get / set 读写句柄操作 ChatStore，终态直连引导进度、会话地图与执行轨迹 Store；
 * 3. 调用方：web/stores/ChatStore.ts、web/stores/ChatDispatchHelper.ts。
 */
import * as apiClient from '../core/ApiClient.ts';
import type * as types from '../types/Types.ts';
import * as attentionFlashUtils from '../utils/AttentionFlashUtils.ts';
import * as botStoreMod from './BotStore.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';
import * as mapStoreMod from './MapStore.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as uiStoreMod from './UiStore.ts';

/** 单会话状态静默轮询间隔（毫秒）。 */
const SESSION_POLL_MS = 2_000;

/** 当前活跃的多会话轮询取消句柄映射表（键为 20 位 sessionId）。 */
const pollersBySession = new Map<string, () => void>();

/** ChatStore 核心可变数据切片视图（供轮询与派发辅助模块直接读写）。 */
export interface ChatMutableSlice {
  /** 当前连续聊天流归属的机器人 ID。 */
  readonly activeBotId: string;
  /** 主聊天流展示条目数组。 */
  readonly timelineEntries: readonly types.ChatStreamEntry[];
  /** 当前并发运行中的会话状态字典。 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
  /** 最近一次对话错误提示文本。 */
  readonly errorMessage: string;
}

/** 传给辅助模块的精简 Zustand get / set 读写句柄（彻底消除多层闭包回调链）。 */
export interface ChatStoreAccess {
  /** 读取当前最新聊天切片状态快照。 */
  readonly get: () => ChatMutableSlice;
  /** 直接提交聊天切片状态补丁或函数式更新。 */
  readonly set: (
    partial:
      | Partial<ChatMutableSlice>
      | ((state: ChatMutableSlice) => Partial<ChatMutableSlice>),
  ) => void;
}

/** 启动并发单会话轮询所需的会话元信息与 Store 句柄。 */
export interface StartConcurrentPollInput {
  /** 20 位并发会话唯一 ID。 */
  readonly sessionId: string;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 连续聊天流中对应运行占位行的 ID。 */
  readonly runEntryId: string;
  /** 本轮触发提问的用户原文。 */
  readonly promptText: string;
  /** 发送前既有会话消息条数起点。 */
  readonly baseTranscriptLen: number;
  /** 底层 ChatStore 的 Zustand get / set 读写句柄。 */
  readonly store: ChatStoreAccess;
}

/**
 * 停止并释放指定单个会话的轮询定时器句柄。
 * 调用方：ChatDispatchHelper.stopSingleSession、本模块轮询收口流程。
 * @param input 目标会话编号包装对象。
 * @returns 无返回值。
 */
export function stopPollForSession(input: {
  /** 待停止轮询的 20 位会话编号。 */
  readonly sessionId: string;
}): void {
  const cleanup = pollersBySession.get(input.sessionId);
  if (cleanup !== undefined) {
    pollersBySession.delete(input.sessionId);
    cleanup();
  }
}

/**
 * 停止并释放全部正在运行的并发会话轮询定时器句柄。
 * 调用方：ChatStore.clearForBotSwitch、ChatStore.loadBotMessages、ChatStore.disposePolls。
 * @returns 无返回值。
 */
export function stopAllPolls(): void {
  const cleanups = [...pollersBySession.values()];
  pollersBySession.clear();
  for (const cleanup of cleanups) {
    cleanup();
  }
}

/**
 * 移除运行态索引中的指定会话条目。
 * 调用方：ChatDispatchHelper.stopSingleSession、本模块孤立运行态与终态清理。
 * @param input 当前运行态字典与待清理会话 ID。
 * @returns 清理后的新字典。
 */
export function removeRunningTurnRecord(input: {
  /** 当前并发运行中回合字典。 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
  /** 待移除的 20 位会话 ID。 */
  readonly sessionId: string;
}): Readonly<Record<string, types.RunningTurnMeta>> {
  const nextMap: Record<string, types.RunningTurnMeta> = {};
  for (const [key, val] of Object.entries(input.runningTurns)) {
    if (key !== input.sessionId) {
      nextMap[key] = val;
    }
  }
  return nextMap;
}

/**
 * 检查指定运行占位条目当前是否仍留存在对话流中（内部辅助）。
 * @param input 当前流条目列表与目标运行条目 ID。
 * @returns 仍存在返回 true。
 */
function hasRunEntry(input: {
  /** 当前对话流条目列表。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 待检索的运行占位条目 ID。 */
  readonly runEntryId: string;
}): boolean {
  return input.entries.some((item) => item.id === input.runEntryId);
}

/**
 * 当运行占位已被切走清除时，顺手清理残留的 runningTurns 记录以防计数残留（内部辅助）。
 * @param args 包含轮询配置的包装对象。
 * @returns 无返回值。
 */
function cleanupOrphanRunningTurn(args: {
  /** 轮询任务上下文配置。 */
  readonly input: StartConcurrentPollInput;
}): void {
  const currentRunning = args.input.store.get().runningTurns;
  if (currentRunning[args.input.sessionId] === undefined) return;

  const cleaned = removeRunningTurnRecord({
    runningTurns: currentRunning,
    sessionId: args.input.sessionId,
  });
  args.input.store.set({ runningTurns: cleaned });
}

/**
 * 根据一次轮询返回的运行中详情，更新占位条上的简洁状态、步数与模型信息（内部辅助）。
 * @param args 轮询配置与最新会话详情。
 * @returns 无返回值。
 */
function applyRunningDetail(args: {
  /** 轮询任务上下文配置。 */
  readonly input: StartConcurrentPollInput;
  /** 后端返回的最新运行中会话详情。 */
  readonly detail: types.SessionDetail;
}): void {
  const { input, detail } = args;
  const stateNow = input.store.get();
  if (!hasRunEntry({ entries: stateNow.timelineEntries, runEntryId: input.runEntryId })) return;

  const prevMeta = stateNow.runningTurns[input.sessionId];
  const nextRunning: Record<string, types.RunningTurnMeta> = { ...stateNow.runningTurns };
  if (prevMeta !== undefined) {
    let nextModel = prevMeta.model;
    if (detail.model.trim().length > 0) {
      nextModel = detail.model.trim();
    }
    let nextEffort = prevMeta.thinkingEffort;
    if (detail.thinkingEffort !== undefined) {
      nextEffort = detail.thinkingEffort;
    }
    nextRunning[input.sessionId] = {
      ...prevMeta,
      model: nextModel,
      thinkingEffort: nextEffort,
      state: detail.state,
      steps: detail.steps,
      liveReplyPreview: detail.reply,
    };
  }

  const patchedEntries = timelineHelper.patchRunningEntryByDetail({
    entries: stateNow.timelineEntries,
    runEntryId: input.runEntryId,
    detail,
  });
  input.store.set({
    timelineEntries: patchedEntries,
    runningTurns: nextRunning,
  });

  if (detail.model.trim().length > 0) {
    sessionLogStoreMod.useSessionLogStore.getState().syncSessionStatus({
      sessionId: input.sessionId,
      isRunning: true,
      model: detail.model,
    });
  }
}

/**
 * 回合进入终态后，依据最新会话详情一次性整块替换运行占位并直连更新引导、轨迹与地图（内部辅助）。
 * @param args 轮询配置与服务端终态会话详情。
 * @returns 无返回值。
 */
function finalizeSessionTurn(args: {
  /** 轮询任务上下文配置。 */
  readonly input: StartConcurrentPollInput;
  /** 后端返回的终态会话详情快照。 */
  readonly detail: types.SessionDetail;
}): void {

  //==========================================================
  //  1. 替换聊天流运行占位条目并清理 runningTurns 记录
  //==========================================================
  const { input, detail } = args;
  const stateNow = input.store.get();
  if (!hasRunEntry({ entries: stateNow.timelineEntries, runEntryId: input.runEntryId })) {
    cleanupOrphanRunningTurn({ input });
  }
  if (hasRunEntry({ entries: stateNow.timelineEntries, runEntryId: input.runEntryId })) {
    const nextEntries = timelineHelper.finalizeRunningEntryFromDetail({
      entries: stateNow.timelineEntries,
      runEntryId: input.runEntryId,
      promptText: input.promptText,
      baseTranscriptLen: input.baseTranscriptLen,
      detail,
    });
    const nextRunning = removeRunningTurnRecord({
      runningTurns: stateNow.runningTurns,
      sessionId: input.sessionId,
    });
    input.store.set({
      timelineEntries: nextEntries,
      runningTurns: nextRunning,
    });
  }

  //==========================================================
  //  2. 触发新消息桌面任务栏/标题闪烁、点亮新手引导、同步轨迹抽屉与地图
  //==========================================================
  attentionFlashUtils.triggerNewMessageAttention({ label: '🔔 新消息' });
  uiStoreMod.useUiStore.getState().completeGuideStep({ stepId: 'send-first-chat' });

  const logStore = sessionLogStoreMod.useSessionLogStore.getState();
  logStore.syncSessionStatus({
    sessionId: input.sessionId,
    isRunning: false,
    model: detail.model,
  });
  if (logStore.open && logStore.targetSessionId === input.sessionId) {
    void logStore.refreshSessionLog({ silent: true });
  }

  const mapStore = mapStoreMod.useMapStore.getState();
  const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
  if (mapStore.workspaceView === 'map' && activeBotId === input.botId) {
    void mapStore.loadMapSnapshot({ botId: input.botId, silent: true });
  }
}

/**
 * 为指定并发会话启动 2 秒静默轮询，运行中更新步数，终态到达后一次性整块刷新回复。
 * 调用方：ChatStore.loadBotMessages、ChatDispatchHelper.dispatchConcurrentMessage。
 * @param input 会话元信息与 Store 读写句柄。
 * @returns 无返回值。
 */
export function startConcurrentSessionPoll(input: StartConcurrentPollInput): void {

  //==========================================================
  //  1. 清理同会话旧轮询句柄并初始化防重入状态
  //==========================================================
  stopPollForSession({ sessionId: input.sessionId });
  /** 当前会话轮询是否已被主动终止。 */
  let stopped = false;
  /** 当前是否已有在途 GET /api/sessions/:id 请求（防重叠并发）。 */
  let inFlight = false;

  //==========================================================
  //  2. 定义单拍轮询执行函数（运行中更步数，终态一次性整块刷新）
  //==========================================================
  /** 单次向服务端查询会话详情，按运行态或终态更新聊天流。 */
  const pollOnce = async (): Promise<void> => {
    if (stopped || inFlight) return;

    if (!hasRunEntry({ entries: input.store.get().timelineEntries, runEntryId: input.runEntryId })) {
      stopPollForSession({ sessionId: input.sessionId });
      cleanupOrphanRunningTurn({ input });
      return;
    }

    inFlight = true;
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId: input.sessionId, silent: true });
      if (stopped) return;

      if (detail.state === 'running') {
        applyRunningDetail({ input, detail });
        return;
      }

      stopPollForSession({ sessionId: input.sessionId });
      finalizeSessionTurn({ input, detail });
    } catch {
      return;
    } finally {
      inFlight = false;
    }
  };

  //==========================================================
  //  3. 启动 2 秒定时轮询并登记释放句柄
  //==========================================================
  /** 2 秒周期轮询浏览器定时器句柄（页签切后台时静默跳过）。 */
  const timerId = window.setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;

    void pollOnce();
  }, SESSION_POLL_MS);

  pollersBySession.set(input.sessionId, () => {
    stopped = true;
    window.clearInterval(timerId);
  });
}
