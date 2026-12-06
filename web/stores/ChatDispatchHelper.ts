/**
 * 积木 AI 非阻塞并发消息派发与独立停止辅助模块：
 * 1. 每次发消息均在连续聊天流底部追加乐观气泡并直开独立 20 位并发会话，绝不清屏阻塞输入；
 * 2. 直接接收 ChatStore 的 Zustand get / set 读写句柄，零多层闭包包装，复用 ErrorUtils 提取异常；
 * 3. 调用方：web/stores/ChatStore.ts。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as pollHelper from './ChatPollHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';

/** 派发并发消息的完整入参契约。 */
export interface DispatchMessageInput {
  /** 目标机器人唯一 ID。 */
  readonly botId: string;
  /** 目标机器人展示名称。 */
  readonly botName: string;
  /** 可选覆盖模型标识（未指定时回退机器人默认模型）。 */
  readonly model?: string;
  /** 可选思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 可选工具执行模式（approve 审核确认 / auto 自动放行）。 */
  readonly executionMode?: 'auto' | 'approve';
  /** 用户输入的原始消息正文。 */
  readonly text: string;
  /** 可选分叉血缘父会话 20 位编号。 */
  readonly forkFromSessionId?: string;
  /** 底层 ChatStore 的 Zustand get / set 读写句柄。 */
  readonly store: pollHelper.ChatStoreAccess;
}

/**
 * 非阻塞派发一条用户消息：在当前机器人连续聊天流底部追加乐观气泡与占位，后端直开独立 20 位并发会话。
 * 调用方：web/stores/ChatStore.ts（sendMessage）。
 * @param input 机器人信息、正文、可选分叉来源及 Store 读写句柄。
 * @returns 受理的新 20 位会话编号（失败返回 undefined）。
 */
export async function dispatchConcurrentMessage(input: DispatchMessageInput): Promise<string | undefined> {

  //==========================================================
  //  1. 校验输入并立即在聊天流底部追加乐观用户气泡与运行占位
  //==========================================================
  const cleanText = input.text.trim();
  if (cleanText.length === 0 || input.botId.trim().length === 0) return undefined;

  /** 清洗后的可选分叉父会话编号。 */
  let cleanForkId = '';
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.trim().length > 0) {
    cleanForkId = input.forkFromSessionId.trim();
  }

  /** 发送瞬间本地毫秒时间戳。 */
  const nowMs = Date.now();
  /** 本地乐观条目唯一键前缀（确保连发永不碰撞）。 */
  const turnKey = timelineHelper.createLocalTurnKey();
  /** 乐观用户气泡条目主键。 */
  const userEntryId = `user-${turnKey}`;
  /** 乐观运行占位条目主键。 */
  const runEntryId = `run-${turnKey}`;

  const userEntry: types.ChatStreamEntry = {
    id: userEntryId,
    sessionId: '',
    role: 'user',
    text: cleanText,
    timestamp: nowMs,
    sessionModel: input.model,
    thinkingEffort: input.thinkingEffort,
  };
  const runEntry: types.ChatStreamEntry = {
    id: runEntryId,
    sessionId: '',
    role: 'running-turn',
    text: '',
    timestamp: nowMs + 1,
    replyToText: cleanText,
    turnState: 'running',
    steps: 0,
    sessionModel: input.model,
    thinkingEffort: input.thinkingEffort,
  };

  input.store.set((prev) => ({
    timelineEntries: [...prev.timelineEntries, userEntry, runEntry],
    errorMessage: '',
  }));

  //==========================================================
  //  2. 调用 POST /api/message/async 受理并发会话并记录关键动作日志
  //==========================================================
  try {
    let forkOpt: string | undefined;
    if (cleanForkId.length > 0) {
      forkOpt = cleanForkId;
    }
    const accepted = await apiClient.sendMessageAsync({
      botId: input.botId,
      model: input.model,
      thinkingEffort: input.thinkingEffort,
      executionMode: input.executionMode,
      forkFromSessionId: forkOpt,
      text: cleanText,
    });
    const sid = accepted.sessionId;
    logger.logLine({
      tag: 'ACTION',
      from: 'ChatStore',
      target: 'sendMessage',
      reason: '用户发送对话消息并受理并发会话',
      detail: `bot=${input.botId} session=${sid}`,
    });

    /** 校验等待 202 期间用户是否已切走机器人或触发刷新重置了视图。 */
    const stillInView = input.store.get().timelineEntries.some((item) => item.id === runEntryId);
    if (!stillInView) return sid;

    //==========================================================
    //  3. 处理 1 秒合帧并入场景或绑定正式 20 位会话编号并启动轮询
    //==========================================================
    if (accepted.merged === true) {
      input.store.set((prev) => ({
        timelineEntries: timelineHelper.dropRunAndBindUser({
          entries: prev.timelineEntries,
          userEntryId,
          runEntryId,
          sessionId: sid,
        }),
      }));
      return sid;
    }

    let runBotId = input.botId;
    if (typeof accepted.botId === 'string' && accepted.botId.length > 0) {
      runBotId = accepted.botId;
    }
    let runBotName = input.botName;
    if (typeof accepted.botName === 'string' && accepted.botName.length > 0) {
      runBotName = accepted.botName;
    }
    let runState: types.SessionState = 'running';
    if (accepted.status !== 'merged') {
      runState = accepted.status;
    }
    let runModel = '';
    if (typeof accepted.model === 'string' && accepted.model.trim().length > 0) {
      runModel = accepted.model.trim();
    }
    if (runModel.length === 0 && input.model !== undefined && input.model.trim().length > 0) {
      runModel = input.model.trim();
    }

    let runEffort = input.thinkingEffort;
    if (accepted.thinkingEffort !== undefined) {
      runEffort = accepted.thinkingEffort;
    }

    const runMeta: types.RunningTurnMeta = {
      sessionId: sid,
      botId: runBotId,
      botName: runBotName,
      originBotId: runBotId,
      currentBotId: runBotId,
      handledBotIds: [runBotId],
      kind: 'front',
      model: runModel,
      thinkingEffort: runEffort,
      state: runState,
      steps: 0,
      liveReplyPreview: '',
      promptText: cleanText,
      entryId: runEntryId,
      baseTranscriptLen: 0,
      startedAt: nowMs,
    };

    input.store.set((prev) => ({
      runningTurns: { ...prev.runningTurns, [sid]: runMeta },
      timelineEntries: timelineHelper.bindSessionIdToEntries({
        entries: prev.timelineEntries,
        userEntryId,
        runEntryId,
        sessionId: sid,
        model: runModel,
        thinkingEffort: runEffort,
      }),
    }));

    pollHelper.startConcurrentSessionPoll({
      sessionId: sid,
      botId: input.botId,
      runEntryId,
      promptText: cleanText,
      baseTranscriptLen: 0,
      store: input.store,
    });
    return sid;
  } catch (err: unknown) {
    const stillInView = input.store.get().timelineEntries.some((item) => item.id === runEntryId);
    if (!stillInView) return undefined;

    const errText = `发送失败：${errorUtils.extractErrorMessage({ err })}`;
    input.store.set((prev) => ({
      errorMessage: errText,
      timelineEntries: timelineHelper.failRunningEntry({
        entries: prev.timelineEntries,
        runEntryId,
        sessionId: '',
        errorText: errText,
      }),
    }));
    return undefined;
  }
}

/**
 * 停止指定单个 20 位并发会话，并主动回查同步其终态消息轨迹与执行轨迹抽屉。
 * 调用方：web/stores/ChatStore.ts（stopSessionById）。
 * @param input 目标会话编号与 Store 读写句柄。
 * @returns 停止处理完成承诺。
 */
export async function stopSingleSession(input: {
  /** 待手动停止的 20 位会话编号。 */
  readonly sessionId: string;
  /** 底层 ChatStore 的 Zustand get / set 读写句柄。 */
  readonly store: pollHelper.ChatStoreAccess;
}): Promise<void> {

  //==========================================================
  //  1. 向服务端提交停止指令并记录低频显式动作日志
  //==========================================================
  const cleanId = input.sessionId.trim();
  if (cleanId.length === 0) return;

  logger.logLine({
    tag: 'ACTION',
    from: 'ChatStore',
    target: 'stopSessionById',
    reason: '用户手动停止运行中会话',
    detail: cleanId,
  });

  try {
    await apiClient.stopSession({ sessionId: cleanId });

    //==========================================================
    //  2. 同步独立执行轨迹抽屉状态与最新切片日志
    //==========================================================
    const logStore = sessionLogStoreMod.useSessionLogStore.getState();
    logStore.syncSessionStatus({ sessionId: cleanId, isRunning: false });
    if (logStore.open && logStore.targetSessionId === cleanId) {
      void logStore.refreshSessionLog({ silent: true });
    }

    //==========================================================
    //  3. 回查会话终态并原地收口连续聊天流中的运行占位
    //==========================================================
    const snap = input.store.get();
    const meta = snap.runningTurns[cleanId];
    if (meta === undefined) return;

    const detail = await apiClient.fetchSessionDetail({ sessionId: cleanId, silent: true });
    if (detail.state === 'running') return;

    pollHelper.stopPollForSession({ sessionId: cleanId });
    const snapNow = input.store.get();
    const nextRunning = pollHelper.removeRunningTurnRecord({
      runningTurns: snapNow.runningTurns,
      sessionId: cleanId,
    });
    const runStillPresent = snapNow.timelineEntries.some((item) => item.id === meta.entryId);
    if (!runStillPresent) {
      if (snapNow.runningTurns[cleanId] !== undefined) {
        input.store.set({ runningTurns: nextRunning });
      }
      return;
    }

    const nextEntries = timelineHelper.finalizeRunningEntryFromDetail({
      entries: snapNow.timelineEntries,
      runEntryId: meta.entryId,
      promptText: meta.promptText,
      baseTranscriptLen: meta.baseTranscriptLen,
      detail,
    });
    input.store.set({ timelineEntries: nextEntries, runningTurns: nextRunning });
  } catch (err: unknown) {
    input.store.set({ errorMessage: errorUtils.extractErrorMessage({ err }) });
  }
}
