/**
 * 积木 AI 工作区单会话完整多轮详情拉取与 2 秒静默轮询 Hook（归属 web/plugins/workspaces/）：
 * 1. 管理详情快照、首次加载态、可重试首次加载报错 detailError、乐观消息队列与运行态轮询；
 * 2. 切换工作区或节点时自动作废过期请求并清理状态，运行结束瞬间联动刷新左半地图与工作区列表；
 * 3. 调用方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as sessionLogStoreMod from '../../stores/SessionLogStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as sessionToolUtils from '../../utils/SessionToolUtils.ts';
import type * as turnListMod from './WorkspaceChatTurnList.tsx';

/** 当前选中会话运行期间的详情后台静默轮询周期（2 秒）。 */
const WS_SESSION_DETAIL_POLL_MS = 2_000;

/** 工作区单会话详情同步 Hook 入参契约。 */
export interface UseWorkspaceSessionDetailInput {
  /** 当前激活工作区 ID。 */
  readonly workspaceId: string;
  /** 当前工作区默认执行机器人 ID。 */
  readonly defaultBotId: string;
  /** 当前选中的会话地图节点（未选中时为空）。 */
  readonly node: mapTypes.SessionMapNode | undefined;
}

/** 工作区单会话详情同步 Hook 返回值契约。 */
export interface UseWorkspaceSessionDetailResult {
  /** 当前选中 20 位会话编号（未选中时为空串）。 */
  readonly selectedId: string;
  /** 当前选中会话的完整服务端详情。 */
  readonly detail: types.SessionDetail | undefined;
  /** 是否正在首次加载或重试加载会话详情。 */
  readonly loadingDetail: boolean;
  /** 首次加载或手动重试会话详情失败时的中文错误文本。 */
  readonly detailError: string;
  /** 尚未落盘到服务端 transcript 前的乐观用户消息列表。 */
  readonly optimisticTurns: readonly turnListMod.OptimisticUserTurn[];
  /** 已受理续聊消息后等待服务端回传新回复的活跃标记。 */
  readonly awaitingTurn: boolean;
  /** 推断出的归属执行机器人 ID。 */
  readonly resolvedBotId: string;
  /** 归属机器人显示名称。 */
  readonly botDisplayName: string;
  /** 归属机器人默认模型标识。 */
  readonly botDefaultModel: string;
  /** 当前会话有效展示模型标识。 */
  readonly displayModel: string;
  /** 当前会话有效思考强度档位（详情优先于节点摘要）。 */
  readonly displayThinkingEffort: types.ThinkingEffort | undefined;
  /** 当前会话简短展示标题（优先后端提炼或手动重命名，回退首句摘要）。 */
  readonly displayTitle: string;
  /** 结合实时详情与节点摘要的有效会话状态。 */
  readonly effectiveState: types.SessionState;
  /** 当前是否处于活跃运行中或刚提交等待回执状态。 */
  readonly isRunning: boolean;
  /** 当前会话是否已归档冻结。 */
  readonly isArchived: boolean;
  /** 头部展示的累计步数。 */
  readonly shownSteps: number;
  /** 头部展示的消息条数。 */
  readonly shownMessageCount: number;
  /** 当前详情对应的基线 transcript 条目长度。 */
  readonly baselineTranscriptLen: number;
  /** 已配对工具输出的多轮对话展示条目列表。 */
  readonly turnItems: readonly sessionToolUtils.SessionTurnDisplayItem[];
  /** 续聊消息被服务端受理后登记乐观气泡、等待状态并延迟拉取最新详情。 */
  readonly markAppendAccepted: (input: {
    /** 发起续聊的 20 位会话编号。 */
    readonly sessionId: string;
    /** 本轮发送的用户正文。 */
    readonly text: string;
    /** 提交瞬间服务端已知 transcript 长度基线。 */
    readonly baselineLen: number;
    /** 服务端受理回执返回的模型名称。 */
    readonly responseModel: string;
    /** 本轮受理时生效的思考强度档位。 */
    readonly responseThinkingEffort?: types.ThinkingEffort;
  }) => void;
  /** 首次加载失败后手动点击重试加载详情。 */
  readonly retryLoadDetail: () => void;
}

/**
 * 托管工作区右侧单会话完整多轮详情拉取、Bot/模型解析与运行期 2 秒静默轮询。
 * 调用方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param input 当前工作区、默认机器人及选中地图节点。
 * @returns 详情数据、归属解析结果、加载/错误状态及续聊受理通知回调。
 */
export function useWorkspaceSessionDetail(
  input: UseWorkspaceSessionDetailInput,
): UseWorkspaceSessionDetailResult {
  const { workspaceId, defaultBotId, node } = input;
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);

  let selectedId = '';
  let nodeState: types.SessionState = 'idle';
  let nodeSteps = 0;
  let nodeMessageCount = 0;
  let nodeArchived: boolean | undefined;
  if (node !== undefined) {
    selectedId = node.id;
    nodeState = node.state;
    nodeSteps = node.steps;
    nodeMessageCount = node.messageCount;
    nodeArchived = node.archived;
  }

  //==========================================================
  //  1. 初始化详情快照、错误重试态与防乱序并发请求引用
  //==========================================================
  /** 当前选中会话完整详情（含完整多轮 transcript）。 */
  const [detail, setDetail] = react.useState<types.SessionDetail | undefined>(undefined);
  /** 首次切换节点或点击重试时的加载状态。 */
  const [loadingDetail, setLoadingDetail] = react.useState<boolean>(false);
  /** 首次切换节点或手动重试失败时的可读错误信息。 */
  const [detailError, setDetailError] = react.useState<string>('');
  /** 刚提交尚未出现在 transcript 中的乐观用户消息列表。 */
  const [optimisticTurns, setOptimisticTurns] = react.useState<readonly turnListMod.OptimisticUserTurn[]>([]);
  /** 已成功触发 POST /messages 后等待服务端回传新回复的活跃标记。 */
  const [awaitingTurn, setAwaitingTurn] = react.useState<boolean>(false);
  /** 本次追加消息后服务端回执返回的实时生效模型。 */
  const [runtimeModelOverride, setRuntimeModelOverride] = react.useState<string>('');
  /** 本次追加消息后服务端回执返回的实时思考强度覆盖。 */
  const [runtimeEffortOverride, setRuntimeEffortOverride] = react.useState<
    types.ThinkingEffort | undefined
  >(undefined);

  /** 上一次选中的上下文复合键（工作区 + 会话），识别切屏动作。 */
  const prevContextKeyRef = react.useRef<string>('');
  /** 当前激活的会话编号引用（供异步回调校验未切走）。 */
  const activeSessionRef = react.useRef<string>('');
  /** 已成功拉取过完整详情的会话编号引用（避免轮询时误显骨架屏）。 */
  const loadedDetailSessionIdRef = react.useRef<string>('');
  /** 在途详情拉取防重入锁引用。 */
  const detailInFlightRef = react.useRef<boolean>(false);
  /** 详情拉取单调递增请求序号引用（识别并丢弃过期响应）。 */
  const detailReqSeqRef = react.useRef<number>(0);
  /** 上一次拉取时会话是否运行中（捕获刚结束瞬间触发画布刷新）。 */
  const prevRunningRef = react.useRef<boolean>(false);
  /** 组件挂载态标记。 */
  const mountedRef = react.useRef<boolean>(true);
  /** 续聊后延迟补充拉取定时器句柄。 */
  const delayedPullTimerRef = react.useRef<number | undefined>(undefined);

  activeSessionRef.current = selectedId;

  //==========================================================
  //  2. 定义单会话详情拉取逻辑（显式首次失败报可见错误，后台轮询静默）
  //==========================================================
  const pullSessionDetail = react.useCallback(
    async (args: {
      /** 目标 20 位会话编号。 */
      readonly targetSessionId: string;
      /** 是否展示首次/重试加载态（为 true 时失败会写入可重试 detailError）。 */
      readonly showSpinner: boolean;
    }): Promise<void> => {
      if (args.targetSessionId.length === 0 || detailInFlightRef.current) return;

      const reqSeq = detailReqSeqRef.current + 1;
      detailReqSeqRef.current = reqSeq;
      detailInFlightRef.current = true;
      if (args.showSpinner) {
        setLoadingDetail(true);
        setDetailError('');
      }
      try {
        const loaded = await apiClient.fetchSessionDetail({
          sessionId: args.targetSessionId,
          silent: true,
        });
        if (
          !mountedRef.current
          || detailReqSeqRef.current !== reqSeq
          || activeSessionRef.current !== args.targetSessionId
        ) {
          return;
        }

        loadedDetailSessionIdRef.current = loaded.id;
        setDetail(loaded);
        setDetailError('');
        const currentLen = loaded.transcript.length;
        setOptimisticTurns((prevList) => {
          if (prevList.length === 0) return prevList;

          return prevList.filter((item) => currentLen <= item.baselineTranscriptLen);
        });

        const isTerminal =
          loaded.state === 'done'
          || loaded.state === 'failed'
          || loaded.state === 'stopped'
          || loaded.state === 'archived';
        if (isTerminal) {
          setAwaitingTurn(false);
        }

        const logState = sessionLogStoreMod.useSessionLogStore.getState();
        if (logState.open && logState.targetSessionId === loaded.id) {
          const runningNow = loaded.state === 'running';
          if (logState.targetRunning !== runningNow) {
            logState.syncSessionStatus({
              sessionId: loaded.id,
              isRunning: runningNow,
              model: loaded.model,
            });
            if (!runningNow) {
              void logState.refreshSessionLog({ silent: true });
            }
          }
        }

        const wasRunning = prevRunningRef.current;
        const nowRunning = loaded.state === 'running';
        prevRunningRef.current = nowRunning;
        if (wasRunning && !nowRunning && workspaceId.length > 0) {
          void loadWorkspaceMap({ workspaceId, silent: true });
          void loadWorkspaces({ silent: true });
        }
      } catch (err: unknown) {
        if (
          !mountedRef.current
          || detailReqSeqRef.current !== reqSeq
          || activeSessionRef.current !== args.targetSessionId
        ) {
          return;
        }
        if (args.showSpinner) {
          setDetailError(
            errorUtils.extractErrorMessage({ err, fallback: '加载会话多轮记录失败，请点击重试' }),
          );
        }
      } finally {
        if (detailReqSeqRef.current === reqSeq) {
          detailInFlightRef.current = false;
          if (mountedRef.current && activeSessionRef.current === args.targetSessionId) {
            setLoadingDetail(false);
          }
        }
      }
    },
    [workspaceId, loadWorkspaceMap, loadWorkspaces],
  );

  //==========================================================
  //  3. 挂载清理、切节点重置、摘要联动同步与运行态 2 秒轮询
  //==========================================================
  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailReqSeqRef.current += 1;
      detailInFlightRef.current = false;
      if (delayedPullTimerRef.current !== undefined) {
        window.clearTimeout(delayedPullTimerRef.current);
        delayedPullTimerRef.current = undefined;
      }
    };
  }, []);

  react.useEffect(() => {
    const contextKey = `${workspaceId}:${selectedId}`;
    if (prevContextKeyRef.current === contextKey) return;

    prevContextKeyRef.current = contextKey;
    loadedDetailSessionIdRef.current = '';
    detailReqSeqRef.current += 1;
    detailInFlightRef.current = false;
    prevRunningRef.current = false;
    if (delayedPullTimerRef.current !== undefined) {
      window.clearTimeout(delayedPullTimerRef.current);
      delayedPullTimerRef.current = undefined;
    }
    setDetail(undefined);
    setDetailError('');
    setOptimisticTurns([]);
    setAwaitingTurn(false);
    setRuntimeModelOverride('');
    setRuntimeEffortOverride(undefined);
  }, [workspaceId, selectedId]);

  react.useEffect(() => {
    if (selectedId.length === 0) {
      setLoadingDetail(false);
      return;
    }

    const needSpinner = loadedDetailSessionIdRef.current !== selectedId;
    void pullSessionDetail({ targetSessionId: selectedId, showSpinner: needSpinner });
  }, [selectedId, nodeState, nodeSteps, nodeMessageCount, nodeArchived, pullSessionDetail]);

  let effectiveState: types.SessionState = nodeState;
  if (detail !== undefined && detail.id === selectedId) {
    effectiveState = detail.state;
  }
  if (nodeArchived === true) {
    effectiveState = 'archived';
  }
  if (nodeArchived === false && effectiveState === 'archived') {
    effectiveState = nodeState;
  }
  const isRunning = selectedId.length > 0 && (effectiveState === 'running' || awaitingTurn);

  react.useEffect(() => {
    if (!isRunning || selectedId.length === 0) return undefined;

    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      void pullSessionDetail({ targetSessionId: selectedId, showSpinner: false });
    }, WS_SESSION_DETAIL_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [isRunning, selectedId, pullSessionDetail]);

  /** 续聊消息被服务端受理后登记乐观气泡、激活等待卡片并调度一次延迟刷新。 */
  const markAppendAccepted = react.useCallback(
    (args: {
      /** 发起续聊的 20 位会话编号。 */
      readonly sessionId: string;
      /** 本轮发送的用户正文。 */
      readonly text: string;
      /** 提交瞬间服务端已知 transcript 长度基线。 */
      readonly baselineLen: number;
      /** 服务端受理回执返回的模型名称。 */
      readonly responseModel: string;
      /** 本轮受理时生效的思考强度档位。 */
      readonly responseThinkingEffort?: types.ThinkingEffort;
    }): void => {
      if (!mountedRef.current || activeSessionRef.current !== args.sessionId) return;

      detailReqSeqRef.current += 1;
      detailInFlightRef.current = false;
      setLoadingDetail(false);
      setDetailError('');
      const optimisticEntry: turnListMod.OptimisticUserTurn = {
        id: `opt-${String(Date.now())}-${String(Math.random()).slice(2, 6)}`,
        text: args.text,
        timestamp: Date.now(),
        baselineTranscriptLen: args.baselineLen,
      };
      setOptimisticTurns((prev) => [...prev, optimisticEntry]);
      setAwaitingTurn(true);
      prevRunningRef.current = true;
      if (args.responseModel.trim().length > 0) {
        setRuntimeModelOverride(args.responseModel.trim());
      }
      if (args.responseThinkingEffort !== undefined) {
        setRuntimeEffortOverride(args.responseThinkingEffort);
      }
      if (delayedPullTimerRef.current !== undefined) {
        window.clearTimeout(delayedPullTimerRef.current);
      }
      delayedPullTimerRef.current = window.setTimeout(() => {
        delayedPullTimerRef.current = undefined;
        if (mountedRef.current && activeSessionRef.current === args.sessionId) {
          void pullSessionDetail({ targetSessionId: args.sessionId, showSpinner: false });
        }
      }, 450);
    },
    [pullSessionDetail],
  );

  /** 首次加载失败时手动重试拉取完整会话详情。 */
  const retryLoadDetail = react.useCallback((): void => {
    if (selectedId.length === 0) return;

    void pullSessionDetail({ targetSessionId: selectedId, showSpinner: true });
  }, [selectedId, pullSessionDetail]);

  //==========================================================
  //  4. 解析节点归属机器人、当前展示模型与已配对多轮对话条目
  //==========================================================
  let resolvedBotId = '';
  if (node !== undefined) {
    resolvedBotId = node.currentBotId.trim();
    if (resolvedBotId.length === 0) {
      resolvedBotId = node.botId.trim();
    }
  }
  if (resolvedBotId.length === 0) {
    resolvedBotId = defaultBotId.trim();
  }
  if (resolvedBotId.length === 0 && bots[0] !== undefined) {
    resolvedBotId = bots[0].id;
  }

  const resolvedBot = react.useMemo(() => {
    return bots.find((item) => item.id === resolvedBotId);
  }, [bots, resolvedBotId]);

  let botDisplayName = '默认助手';
  let botDefaultModel = '';
  if (resolvedBot !== undefined) {
    botDisplayName = resolvedBot.name;
    botDefaultModel = resolvedBot.model.trim();
  }
  if (resolvedBot === undefined && resolvedBotId.length > 0) {
    botDisplayName = resolvedBotId;
  }

  let displayModel = runtimeModelOverride.trim();
  const hasDetailMatch = detail !== undefined && detail.id === selectedId;
  if (displayModel.length === 0 && hasDetailMatch && detail !== undefined && detail.model.trim().length > 0) {
    displayModel = detail.model.trim();
  }
  if (displayModel.length === 0 && node !== undefined && node.model.trim().length > 0) {
    displayModel = node.model.trim();
  }
  if (displayModel.length === 0) {
    displayModel = botDefaultModel;
  }

  let displayThinkingEffort = runtimeEffortOverride;
  if (displayThinkingEffort === undefined && hasDetailMatch && detail !== undefined) {
    displayThinkingEffort = detail.thinkingEffort;
  }
  if (displayThinkingEffort === undefined && node !== undefined) {
    displayThinkingEffort = node.thinkingEffort;
  }

  let shownSteps = nodeSteps;
  let shownMessageCount = nodeMessageCount;
  let baselineTranscriptLen = 0;
  if (hasDetailMatch && detail !== undefined) {
    shownSteps = detail.steps;
    shownMessageCount = detail.transcript.length;
    baselineTranscriptLen = detail.transcript.length;
  }
  let isArchived = effectiveState === 'archived';
  if (nodeArchived !== undefined) {
    isArchived = nodeArchived || nodeState === 'archived';
  }
  if (nodeArchived === undefined && hasDetailMatch && detail !== undefined && detail.archived === true) {
    isArchived = true;
  }

  let explicitTitle = '';
  if (node !== undefined && typeof node.title === 'string' && node.title.trim().length > 0) {
    explicitTitle = node.title.trim();
  }
  if (explicitTitle.length === 0 && hasDetailMatch && detail !== undefined && typeof detail.title === 'string') {
    explicitTitle = detail.title.trim();
  }
  let nodePromptFallback = '';
  if (node !== undefined) {
    nodePromptFallback = node.promptPreview;
  }
  const displayTitle = formatUtils.getSessionDisplayTitle({
    title: explicitTitle,
    promptPreview: nodePromptFallback,
    fallback: `会话 #${selectedId.slice(-4)}`,
  });

  const turnItems = react.useMemo(() => {
    if (detail === undefined || detail.id !== selectedId) return [];

    return sessionToolUtils.buildSessionTurnItems({ transcript: detail.transcript });
  }, [detail, selectedId]);

  return {
    selectedId,
    detail,
    loadingDetail,
    detailError,
    optimisticTurns,
    awaitingTurn,
    resolvedBotId,
    botDisplayName,
    botDefaultModel,
    displayModel,
    displayThinkingEffort,
    displayTitle,
    effectiveState,
    isRunning,
    isArchived,
    shownSteps,
    shownMessageCount,
    baselineTranscriptLen,
    turnItems,
    markAppendAccepted,
    retryLoadDetail,
  };
}
