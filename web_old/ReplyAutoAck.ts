/**
 * 待阅回复自动已读控制器（`#417`）：
 * 1. 用户在当前会话发送新消息时，立即将该会话名下全部未读 AI 回复自动标为已读；
 * 2. 当桌面窗口处于可见且聚焦态、且用户位于当前会话底部查看时，经约 1.2 秒温和防抖自动标为已读；
 * 3. 后台失焦状态或非当前会话的新回复保持未读，配合 `#413` 任务栏闪烁提醒用户。
 */

/** 活跃聚焦查看时自动确认已读的温和防抖延迟（毫秒）。 */
export const AUTO_ACK_ACTIVE_VIEW_DELAY_MS = 1_200;

/** 调度活跃聚焦查看自动已读的入参对象（单对象 `#783`）。 */
export interface ScheduleAutoAckInput {
  readonly sessionId: string;        /** 当前激活会话 ID */
  readonly enabled: boolean;         /** 「待阅回复」模式是否开启 */
  readonly atBottom: boolean;        /** 聊天消息流是否滚动停留在底部附近 */
  readonly unreadCount: number;      /** 当前会话尚未已读的回复条数 */
}

/** 构造自动已读控制器的入参对象（单对象 `#783`）。 */
export interface ReplyAutoAckOptions {
  readonly isWindowActive: () => boolean;                                  /** 查询窗口是否可见且聚焦 */
  readonly onAckSession: (sessionId: string) => Promise<void> | void;      /** 执行指定会话批量已读的回调 */
  readonly delayMs?: number;                                               /** 可选聚焦查看防抖毫秒数（默认 1200） */
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;    /** 可选定时器注入 */
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;                    /** 可选清理定时器注入 */
}

/** 待阅回复自动已读控制器对外接口。 */
export interface ReplyAutoAckController {
  readonly ackSessionOnSend: (sessionId: string, enabled: boolean) => void;    /** 发送消息时立即自动已读该会话 */
  readonly scheduleActiveViewAck: (input: ScheduleAutoAckInput) => void;       /** 聚焦停底时温和防抖自动已读 */
  readonly cancel: () => void;                                                 /** 取消挂起中的自动已读定时器 */
  readonly dispose: () => void;                                                /** 卸载清理资源 */
}

/**
 * 创建待阅回复自动已读控制器（防重复并发提交，仅在活跃聚焦或主动发信时自动结清）。
 * @param options 活跃态探针、批量已读回调与可选防抖配置。
 * @returns 可复用的自动已读控制器实例。
 */
export function createReplyAutoAckController(options: ReplyAutoAckOptions): ReplyAutoAckController {
  const delayMs = options.delayMs ?? AUTO_ACK_ACTIVE_VIEW_DELAY_MS;
  const setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimerFn = options.clearTimer ?? ((id) => clearTimeout(id));

  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSessionId = '';
  const inFlightSessions = new Set<string>();

  /** 清除挂起中的聚焦防抖定时器。 */
  const cancel = (): void => {
    if (pendingTimer !== undefined) {
      clearTimerFn(pendingTimer);
      pendingTimer = undefined;
    }
    pendingSessionId = '';
  };

  /** 执行单个会话的去重防重入批量已读提交。 */
  const runAckForSession = (sessionId: string): void => {
    const cleanSid = sessionId.trim();
    if (cleanSid.length === 0 || inFlightSessions.has(cleanSid)) return;

    inFlightSessions.add(cleanSid);
    void Promise.resolve()
      .then(() => options.onAckSession(cleanSid))
      .catch(() => undefined)
      .finally(() => {
        inFlightSessions.delete(cleanSid);
      });
  };

  return {
    ackSessionOnSend: (sessionId: string, enabled: boolean): void => {
      if (!enabled) return;

      const cleanSid = sessionId.trim();
      if (cleanSid.length === 0) return;

      if (pendingSessionId === cleanSid) {
        cancel();
      }
      runAckForSession(cleanSid);
    },
    scheduleActiveViewAck: (input: ScheduleAutoAckInput): void => {
      const cleanSid = input.sessionId.trim();
      if (!input.enabled || cleanSid.length === 0 || !input.atBottom || input.unreadCount <= 0) {
        cancel();
        return;
      }
      if (!options.isWindowActive()) {
        cancel();
        return;
      }
      if (pendingTimer !== undefined && pendingSessionId === cleanSid) return;

      cancel();
      pendingSessionId = cleanSid;
      pendingTimer = setTimerFn(() => {
        const targetSid = pendingSessionId;
        pendingTimer = undefined;
        pendingSessionId = '';
        if (targetSid.length === 0 || !options.isWindowActive()) return;

        runAckForSession(targetSid);
      }, delayMs);
    },
    cancel,
    dispose: (): void => {
      cancel();
      inFlightSessions.clear();
    },
  };
}
