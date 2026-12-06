/**
 * 积木 AI 独立手机端全屏 5 层树形执行轨迹弹层状态切片（Zustand 5）：
 * 1. 支持在工作区会话页面与机器人消息流快捷操作后打开全屏执行轨迹弹层；
 * 2. 管理目标 20 位会话编号、运行中 1.5 秒静默追踪、树形/原始日志双模式与 N 层步骤列表；
 * 3. 调用方：MobileTraceOverlay.tsx、UiStore.ts、WorkspaceStore.ts、
 *           ChatPollHelper.ts、ChatDispatchHelper.ts、JumpHelper.ts。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';

/** 手机端全屏执行轨迹弹层 Zustand 5 状态与动作契约。 */
export interface SessionLogStoreState {
  /** 全屏执行轨迹弹层当前是否展开显示。 */
  readonly open: boolean;
  /** 当前正在查看的 20 位会话唯一编号。 */
  readonly targetSessionId: string;
  /** 当前查看会话关联的模型标识文本（用于顶栏胶囊展示）。 */
  readonly sessionModel: string;
  /** 当前查看会话是否仍处于运行态（驱动 1.5 秒实时追踪轮询）。 */
  readonly targetRunning: boolean;
  /** 当前执行轨迹展示视图模式（树形轨迹 / 原始日志）。 */
  readonly viewMode: types.MobileTraceViewMode;
  /** 从后端拉取到的按行切分执行轨迹日志数组。 */
  readonly lines: readonly string[];
  /** 从后端拉取到的 N 层结构化树形调用轨迹步骤。 */
  readonly treeSteps: readonly types.StructuredTraceStep[];
  /** 是否正在请求服务端执行轨迹日志。 */
  readonly loading: boolean;
  /** 最近一次拉取轨迹日志失败的可读错误提示。 */
  readonly error: string;
  /** 打开全屏轨迹弹层并加载目标会话的完整执行日志。 */
  readonly openSessionLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 可选初始展示视图模式（默认 timeline 树形轨迹）。 */
    readonly viewMode?: types.MobileTraceViewMode;
    /** 可选已知会话模型标识。 */
    readonly model?: string;
    /** 可选已知会话是否处于运行态。 */
    readonly isRunning?: boolean;
  }) => Promise<void>;
  /** 切换执行轨迹展示视图模式（树形轨迹 / 原始日志）。 */
  readonly setViewMode: (input: {
    /** 目标展示视图模式。 */
    readonly viewMode: types.MobileTraceViewMode;
  }) => void;
  /** 刷新当前弹层打开会话的最新执行轨迹日志。 */
  readonly refreshSessionLog: (input?: {
    /** 是否静默刷新（静默模式下无变化时不触发重绘）。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 同步当前查看会话的最新运行态与模型信息。 */
  readonly syncSessionStatus: (input: {
    /** 发生状态变化的 20 位会话编号。 */
    readonly sessionId: string;
    /** 最新是否仍在运行。 */
    readonly isRunning: boolean;
    /** 可选最新模型标识。 */
    readonly model?: string;
  }) => void;
  /** 主动关闭全屏执行轨迹弹层。 */
  readonly closeSessionLog: () => void;
}

/** 正在拉取日志的会话编号集合（防止 1.5 秒定时追踪叠加重复请求）。 */
const inFlightLogSessionIds = new Set<string>();

/** 正在核实运行态的会话编号集合（防止并发核实同一会话详情）。 */
const inFlightStatusSessionIds = new Set<string>();

/**
 * 手机端全屏执行轨迹弹层 Zustand 5 Store 实例。
 * 调用方：MobileTraceOverlay.tsx、UiStore.ts、WorkspaceStore.ts、ChatPollHelper.ts、JumpHelper.ts。
 */
export const useSessionLogStore = zustand.create<SessionLogStoreState>((set, get) => {

  /**
   * 静默查询服务端会话详情核实真实运行态，已非 running 时立即将 targetRunning 置为 false。
   * @param input 目标 20 位会话编号包装。
   * @returns 状态核实完成承诺。
   */
  const reconcileRunningStatus = async (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }): Promise<void> => {
    const cleanId = input.sessionId.trim();
    if (cleanId.length === 0) return;
    if (inFlightStatusSessionIds.has(cleanId)) return;

    inFlightStatusSessionIds.add(cleanId);
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId: cleanId, silent: true });
      if (get().targetSessionId !== cleanId) return;

      const isRunningNow = detail.state === 'running';
      let nextModel = get().sessionModel;
      if (detail.model.trim().length > 0) {
        nextModel = detail.model.trim();
      }
      if (get().targetRunning !== isRunningNow || get().sessionModel !== nextModel) {
        set({
          targetRunning: isRunningNow,
          sessionModel: nextModel,
        });
      }
    } catch {
      return;
    } finally {
      inFlightStatusSessionIds.delete(cleanId);
    }
  };

  /**
   * 拉取指定 20 位会话的服务端切片执行轨迹日志并更新弹层状态。
   * @param input 目标会话编号与是否静默标记。
   * @returns 日志加载完成承诺。
   */
  const fetchAndApplySessionLog = async (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 是否静默拉取（静默模式下末条未变则跳过写入）。 */
    readonly silent: boolean;
  }): Promise<void> => {

    //==========================================================
    //  1. 校验会话编号并登记在途去重锁，防止并发轮询叠加
    //==========================================================
    const cleanId = input.sessionId.trim();
    if (cleanId.length === 0) return;
    if (inFlightLogSessionIds.has(cleanId)) return;

    inFlightLogSessionIds.add(cleanId);

    //==========================================================
    //  2. 请求服务端切片轨迹接口并校验当前弹层仍锁定同一会话
    //==========================================================
    try {
      const res = await apiClient.fetchSessionLog({ sessionId: cleanId, silent: input.silent });
      if (get().targetSessionId !== cleanId) return;

      let nextSteps: readonly types.StructuredTraceStep[] = [];
      if (res.treeSteps !== undefined && Array.isArray(res.treeSteps)) {
        nextSteps = res.treeSteps;
      }

      const prevLines = get().lines;
      const prevSteps = get().treeSteps;
      const sameLen = prevLines.length === res.lines.length && prevSteps.length === nextSteps.length;
      const sameLineTail = prevLines[prevLines.length - 1] === res.lines[res.lines.length - 1];
      const prevStepTail = prevSteps[prevSteps.length - 1];
      const nextStepTail = nextSteps[nextSteps.length - 1];
      let sameStepTail = prevStepTail === undefined && nextStepTail === undefined;
      if (prevStepTail !== undefined && nextStepTail !== undefined) {
        sameStepTail = prevStepTail.seq === nextStepTail.seq && prevStepTail.spanId === nextStepTail.spanId;
      }
      if (
        input.silent
        && (prevLines.length > 0 || prevSteps.length > 0)
        && sameLen
        && sameLineTail
        && sameStepTail
      ) {
        return;
      }

      set({
        lines: res.lines,
        treeSteps: nextSteps,
        loading: false,
        error: '',
      });
    } catch (err: unknown) {
      if (get().targetSessionId !== cleanId) return;

      set({
        loading: false,
        error: errorUtils.extractErrorMessage({ err, fallback: '加载会话执行轨迹失败' }),
      });
    } finally {
      inFlightLogSessionIds.delete(cleanId);
    }
  };

  return {
    open: false,
    targetSessionId: '',
    sessionModel: '',
    targetRunning: false,
    viewMode: 'timeline',
    lines: [],
    treeSteps: [],
    loading: false,
    error: '',

    /** 打开全屏轨迹弹层并拉取对应 20 位会话完整服务端执行轨迹。 */
    async openSessionLog(input): Promise<void> {

      //==========================================================
      //  1. 规范化会话编号、目标视图与可选元信息
      //==========================================================
      const cleanId = input.sessionId.trim();
      if (cleanId.length === 0) return;

      let nextViewMode: types.MobileTraceViewMode = 'timeline';
      if (input.viewMode !== undefined) {
        nextViewMode = input.viewMode;
      }
      let nextModel = '';
      if (input.model !== undefined && input.model.trim().length > 0) {
        nextModel = input.model.trim();
      }
      if (nextModel.length === 0 && get().targetSessionId === cleanId) {
        nextModel = get().sessionModel;
      }
      let nextRunning = false;
      if (input.isRunning !== undefined) {
        nextRunning = input.isRunning;
      }
      if (input.isRunning === undefined && get().targetSessionId === cleanId) {
        nextRunning = get().targetRunning;
      }

      //==========================================================
      //  2. 记录低频关键操作日志、立即打开弹层并拉取服务端轨迹
      //==========================================================
      logger.logLine({
        tag: 'ACTION',
        from: 'MobileSessionLogStore',
        target: 'openSessionLog',
        reason: '用户在手机端打开会话执行轨迹弹层',
        detail: `${cleanId} (${nextViewMode})`,
      });
      set({
        open: true,
        targetSessionId: cleanId,
        sessionModel: nextModel,
        targetRunning: nextRunning,
        viewMode: nextViewMode,
        lines: [],
        treeSteps: [],
        loading: true,
        error: '',
      });
      await fetchAndApplySessionLog({ sessionId: cleanId, silent: false });
    },

    /** 切换执行轨迹展示视图模式（树形轨迹 / 原始日志）。 */
    setViewMode(input): void {
      if (get().viewMode === input.viewMode) return;

      set({ viewMode: input.viewMode });
    },

    /** 刷新当前弹层所查看会话的最新执行轨迹日志。 */
    async refreshSessionLog(input): Promise<void> {
      const targetId = get().targetSessionId;
      if (!get().open || targetId.length === 0) return;

      const silent = input !== undefined && input.silent === true;
      if (!silent) {
        set({ loading: true, error: '' });
      }
      if (get().targetRunning) {
        await reconcileRunningStatus({ sessionId: targetId });
      }
      if (!get().open || get().targetSessionId !== targetId) return;

      await fetchAndApplySessionLog({ sessionId: targetId, silent });
    },

    /** 同步当前查看会话的最新运行态与模型标识。 */
    syncSessionStatus(input): void {
      const cleanId = input.sessionId.trim();
      if (cleanId.length === 0 || get().targetSessionId !== cleanId) return;

      let nextModel = get().sessionModel;
      if (input.model !== undefined && input.model.trim().length > 0) {
        nextModel = input.model.trim();
      }
      if (get().targetRunning === input.isRunning && get().sessionModel === nextModel) return;

      set({
        targetRunning: input.isRunning,
        sessionModel: nextModel,
      });
    },

    /** 主动关闭全屏执行轨迹弹层并停止运行态追踪标记。 */
    closeSessionLog(): void {
      if (!get().open) return;

      set({ open: false, targetRunning: false });
    },
  };
});
