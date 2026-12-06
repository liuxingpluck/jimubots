/**
 * 积木 AI 独立共享执行轨迹抽屉状态切片（Zustand 5）：
 * 1. 仅归属「工作区 · 具体选中会话」，管理右侧轨迹分栏的开关、目标会话、日志行、结构化树步骤与放大态；
 * 2. 关闭面板、切离工作区视图、切走工作区或清空选中会话时自动收起，绝不全局常驻挤占聊天宽屏；
 * 3. 调用方：SessionLogDrawer.tsx、WorkspacesView.tsx、WorkspaceStore.ts、
 *           UiStore.ts、WorkspaceJumpHelper.ts、ChatPollHelper.ts、ChatDispatchHelper.ts、App.tsx。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';

/** 独立执行轨迹抽屉 Zustand 5 状态与动作契约。 */
export interface SessionLogStoreState {
  /** 右侧执行轨迹抽屉当前是否展开显示。 */
  readonly open: boolean;
  /** 当前抽屉正在查看的 20 位会话唯一编号。 */
  readonly targetSessionId: string;
  /** 当前查看会话关联的模型标识文本（用于顶栏元信息徽章展示）。 */
  readonly sessionModel: string;
  /** 当前查看会话是否仍处于运行态（驱动抽屉 1.5 秒实时追踪轮询）。 */
  readonly targetRunning: boolean;
  /** 当前执行轨迹展示视图模式（时间轨迹 / 链路矩阵 / 可读详情 / 原始日志）。 */
  readonly viewMode: types.SessionLogViewMode;
  /** 从后端拉取到的按行切分执行轨迹日志数组。 */
  readonly lines: readonly string[];
  /** 从后端拉取到的 N 层结构化树形调用轨迹步骤。 */
  readonly treeSteps: readonly types.StructuredTraceStep[];
  /** 是否正在请求服务端执行轨迹日志。 */
  readonly loading: boolean;
  /** 最近一次拉取轨迹日志失败的可读错误提示。 */
  readonly error: string;
  /** 是否处于一键大屏宽表放大模式（占 ~85% 视口宽度）。 */
  readonly expanded: boolean;
  /** 打开右侧轨迹抽屉并加载目标会话的完整执行日志。 */
  readonly openSessionLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 可选初始展示视图模式（默认时间轨迹）。 */
    readonly viewMode?: types.SessionLogViewMode;
    /** 可选已知会话模型标识。 */
    readonly model?: string;
    /** 可选已知会话是否处于运行态。 */
    readonly isRunning?: boolean;
  }) => Promise<void>;
  /** 切换执行轨迹展示视图模式（时间轨迹 / 链路矩阵 / 可读详情 / 原始日志）。 */
  readonly setViewMode: (input: {
    /** 目标展示视图模式。 */
    readonly viewMode: types.SessionLogViewMode;
  }) => void;
  /** 一键切换大屏宽表放大与还原状态。 */
  readonly toggleExpanded: () => void;
  /** 显式设置大屏宽表放大状态（如拖拽边界或双击还原时退出大屏）。 */
  readonly setExpanded: (input: {
    /** 目标大屏放大开关。 */
    readonly expanded: boolean;
  }) => void;
  /** 刷新当前抽屉打开会话的最新执行轨迹日志。 */
  readonly refreshSessionLog: (input?: {
    /** 是否静默刷新（静默模式下无变化时不触发状态重绘）。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 同步目标会话的最新运行态与模型信息（会话收口或轮询同步时调用）。 */
  readonly syncSessionStatus: (input: {
    /** 发生状态变化的 20 位会话编号。 */
    readonly sessionId: string;
    /** 最新是否仍在运行。 */
    readonly isRunning: boolean;
    /** 可选最新模型标识。 */
    readonly model?: string;
  }) => void;
  /** 主动收起右侧执行轨迹分栏（关闭或切走工作区/清选中会话时触发）。 */
  readonly closeSessionLog: () => void;
}

/** 正在拉取日志的会话编号集合（防止 1.5 秒定时追踪叠加重复请求）。 */
const inFlightLogSessionIds = new Set<string>();

/** 正在核实运行态的会话编号集合（防止并发核实同一会话详情）。 */
const inFlightStatusSessionIds = new Set<string>();

/**
 * 独立共享执行轨迹抽屉 Zustand 5 Store 实例。
 * 调用方：SessionLogDrawer.tsx、ChatPane.tsx、SessionMapCanvas.tsx、
 *        UiStore.ts、ChatPollHelper.ts、ChatDispatchHelper.ts、App.tsx。
 */
export const useSessionLogStore = zustand.create<SessionLogStoreState>((set, get) => {

  /**
   * 静默查询服务端会话详情并核实真实运行态，已非 running 时立即将 targetRunning 置为 false 止停轮询。
   * @param input 目标 20 位会话编号。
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
      // 静默状态核实网络抖动不打断日志阅读，下次刷新再重试。
    } finally {
      inFlightStatusSessionIds.delete(cleanId);
    }
  };

  /**
   * 拉取指定 20 位会话的服务端切片执行轨迹日志并更新抽屉状态（供打开与刷新复用）。
   * @param input 目标会话编号与是否静默标记。
   * @returns 日志加载完成承诺。
   */
  const fetchAndApplySessionLog = async (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 是否静默拉取（静默模式下末行未变则跳过写入）。 */
    readonly silent: boolean;
  }): Promise<void> => {

    //==========================================================
    //  1. 校验会话编号并登记在途去重锁，防止并发轮询叠加
    //==========================================================
    /** 清洗后的目标 20 位会话编号。 */
    const cleanId = input.sessionId.trim();
    if (cleanId.length === 0) return;
    if (inFlightLogSessionIds.has(cleanId)) return;

    inFlightLogSessionIds.add(cleanId);

    //==========================================================
    //  2. 请求服务端切片轨迹接口并校验当前抽屉仍锁定同一会话
    //==========================================================
    try {
      /** 服务端返回的会话切片日志与结构化树步骤响应。 */
      const res = await apiClient.fetchSessionLog({ sessionId: cleanId, silent: input.silent });
      if (get().targetSessionId !== cleanId) return;

      let nextSteps: readonly types.StructuredTraceStep[] = [];
      if (res.treeSteps !== undefined && Array.isArray(res.treeSteps)) {
        nextSteps = res.treeSteps;
      }

      /** 抽屉当前已渲染的历史日志行列表与结构化树步骤。 */
      const prevLines = get().lines;
      const prevSteps = get().treeSteps;
      /** 静默刷新下长度与尾条均一致时直接跳过，避免无意义重绘。 */
      const sameLen = prevLines.length === res.lines.length && prevSteps.length === nextSteps.length;
      const sameLineTail = prevLines[prevLines.length - 1] === res.lines[res.lines.length - 1];
      const prevStepTail = prevSteps[prevSteps.length - 1];
      const nextStepTail = nextSteps[nextSteps.length - 1];
      let sameStepTail = prevStepTail === undefined && nextStepTail === undefined;
      if (prevStepTail !== undefined && nextStepTail !== undefined) {
        sameStepTail = prevStepTail.seq === nextStepTail.seq && prevStepTail.spanId === nextStepTail.spanId;
      }
      if (input.silent && (prevLines.length > 0 || prevSteps.length > 0) && sameLen && sameLineTail && sameStepTail) {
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
    expanded: false,

    /** 打开右侧轨迹抽屉并拉取对应 20 位会话完整服务端执行轨迹。 */
    async openSessionLog(input): Promise<void> {

      //==========================================================
      //  1. 规范化会话编号、目标视图与可选元信息
      //==========================================================
      /** 清洗后的目标 20 位会话编号。 */
      const cleanId = input.sessionId.trim();
      if (cleanId.length === 0) return;

      /** 本次打开采用的展示视图模式（缺省回退时间轨迹）。 */
      let nextViewMode: types.SessionLogViewMode = 'timeline';
      if (input.viewMode !== undefined) {
        nextViewMode = input.viewMode;
      }
      /** 已知模型标识文本（同会话未重传时沿用已有缓存）。 */
      let nextModel = '';
      if (input.model !== undefined && input.model.trim().length > 0) {
        nextModel = input.model.trim();
      }
      if (nextModel.length === 0 && get().targetSessionId === cleanId) {
        nextModel = get().sessionModel;
      }
      /** 已知运行态标记（未显式传入时默认 false，由外部状态同步补齐）。 */
      let nextRunning = false;
      if (input.isRunning !== undefined) {
        nextRunning = input.isRunning;
      }
      if (input.isRunning === undefined && get().targetSessionId === cleanId) {
        nextRunning = get().targetRunning;
      }

      //==========================================================
      //  2. 记录低频关键操作日志、立即展开抽屉并拉取服务端轨迹
      //==========================================================
      logger.logLine({
        tag: 'ACTION',
        from: 'SessionLogStore',
        target: 'openSessionLog',
        reason: '用户打开工作区会话执行轨迹分栏',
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

    /** 切换执行轨迹展示视图模式（时间轨迹 / 链路矩阵 / 可读详情 / 原始日志）。 */
    setViewMode(input): void {
      if (get().viewMode === input.viewMode) return;

      set({ viewMode: input.viewMode });
    },

    /** 一键切换大屏宽表放大与还原状态。 */
    toggleExpanded(): void {
      set((prev) => ({ expanded: !prev.expanded }));
    },

    /** 显式设置大屏宽表放大开关状态。 */
    setExpanded(input): void {
      if (get().expanded === input.expanded) return;

      set({ expanded: input.expanded });
    },

    /** 刷新当前抽屉所查看会话的最新执行轨迹日志（运行中顺带静默核实真实会话状态）。 */
    async refreshSessionLog(input): Promise<void> {
      const targetId = get().targetSessionId;
      if (!get().open || targetId.length === 0) return;

      /** 本次刷新是否静默执行（默认非静默）。 */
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

    /** 同步当前查看会话的最新运行态与模型标识（不匹配目标会话时忽略）。 */
    syncSessionStatus(input): void {
      const cleanId = input.sessionId.trim();
      if (cleanId.length === 0 || get().targetSessionId !== cleanId) return;

      /** 合并后的最新模型标识（仅当新值非空时覆盖）。 */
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

    /** 主动收起右侧执行轨迹分栏并复位大屏放大状态。 */
    closeSessionLog(): void {
      if (!get().open) return;

      set({
        open: false,
        expanded: false,
      });
    },
  };
});
