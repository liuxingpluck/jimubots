/**
 * 积木 AI 独立手机端工作区单会话完整多轮详情拉取与 2 秒静默轮询 Hook：
 * 1. 管理详情快照、首次加载态、可重试首次加载报错 detailError、乐观消息队列与运行态轮询；
 * 2. 切换工作区或会话节点时自动作废过期请求并清理状态；
 * 3. 调用方：web-mobile/views/workspaces/MobileWorkspaceSessionView.tsx。
 */
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as sessionLogStoreMod from '../../stores/SessionLogStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import type * as wsTypes from '../../types/WorkspaceTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as sessionToolUtils from '../../utils/SessionToolUtils.ts';

/** 尚未落盘到服务端 transcript 前的乐观用户消息条目结构。 */
export interface OptimisticUserTurn {
  /** 本地临时唯一标识键。 */
  readonly id: string;
  /** 用户刚发送的提问正文。 */
  readonly text: string;
  /** 本地提交时的毫秒时间戳。 */
  readonly timestamp: number;
  /** 提交瞬间已拉取到的服务端 transcript 长度基线。 */
  readonly baselineTranscriptLen: number;
}

/** 当前选中会话运行期间的详情后台静默轮询周期（2 秒）。 */
const WS_SESSION_DETAIL_POLL_MS = 2_000;

/** 工作区单会话详情同步 Hook 入参契约。 */
export interface UseWorkspaceSessionDetailInput {
  /** 当前激活工作区 ID。 */
  readonly workspaceId: string;
  /** 当前工作区默认执行机器人 ID。 */
  readonly defaultBotId: string;
  /** 当前选中的会话节点 ID。 */
  readonly selectedSessionId: string;
  /** 当前选中的会话地图节点（未命中或新建态时为空）。 */
  readonly node: wsTypes.SessionMapNode | undefined;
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
  readonly optimisticTurns: readonly OptimisticUserTurn[];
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
  /** 当前会话简短展示标题。 */
  readonly displayTitle: string;
  /** 结合实时详情与节点摘要的有效会话状态。 */
  readonly effectiveState: types.SessionState;
  /** 当前是否处于活跃运行中或刚提交等待回执状态。 */
  readonly isRunning: boolean;
  /** 当前会话是否已归档冻结。 */
  readonly isArchived: boolean;
  /** 头部展示的累计步数。 */
  readonly shownSteps: number;
  /** 头部展示的最近活跃时间标签。 */
  readonly activityLabel: string;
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
  }) => void;
  /** 首次加载失败后手动点击重试加载详情。 */
  readonly retryLoadDetail: () => void;
}

/**
 * 托管工作区二级会话页面完整多轮详情拉取、Bot/模型解析与运行期 2 秒静默轮询。
 * 调用方：web-mobile/views/workspaces/MobileWorkspaceSessionView.tsx。
 * @param input 当前工作区、默认机器人及选中会话编号与地图节点。
 * @returns 详情数据、归属解析结果、加载/错误状态及续聊受理通知回调。
 */
export function useWorkspaceSessionDetail(
  input: UseWorkspaceSessionDetailInput,
): UseWorkspaceSessionDetailResult {
  const { workspaceId, defaultBotId, selectedSessionId, node } = input;
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);

  const selectedId = selectedSessionId.trim();
  let nodeState: types.SessionState = 'idle';
  let nodeSteps = 0;
  let nodeMessageCount = 0;
  let nodeArchived: boolean | undefined;
  if (node !== undefined) {
    nodeState = node.state;
    nodeSteps = node.steps;
    nodeMessageCount = node.messageCount;
    nodeArchived = node.archived;
  }

  const [detail, setDetail] = react.useState<types.SessionDetail | undefined>(undefined);
  const [loadingDetail, setLoadingDetail] = react.useState<boolean>(false);
  const [detailError, setDetailError] = react.useState<string>('');
  const [optimisticTurns, setOptimisticTurns] = react.useState<readonly OptimisticUserTurn[]>([]);
  const [awaitingTurn, setAwaitingTurn] = react.useState<boolean>(false);
  const [runtimeModelOverride, setRuntimeModelOverride] = react.useState<string>('');

  const prevContextKeyRef = react.useRef<string>('');
  const activeSessionRef = react.useRef<string>('');
  const loadedDetailSessionIdRef = react.useRef<string>('');
  const detailInFlightRef = react.useRef<boolean>(false);
  const detailReqSeqRef = react.useRef<number>(0);
  const prevRunningRef = react.useRef<boolean>(false);
  const mountedRef = react.useRef<boolean>(true);
  const delayedPullTimerRef = react.useRef<number | undefined>(undefined);

  activeSessionRef.current = selectedId;

  const pullSessionDetail = react.useCallback(
    async (args: {
      readonly targetSessionId: string;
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

  const markAppendAccepted = react.useCallback(
    (args: {
      readonly sessionId: string;
      readonly text: string;
      readonly baselineLen: number;
      readonly responseModel: string;
    }): void => {
      if (!mountedRef.current || activeSessionRef.current !== args.sessionId) return;

      detailReqSeqRef.current += 1;
      detailInFlightRef.current = false;
      setLoadingDetail(false);
      setDetailError('');
      const optimisticEntry: OptimisticUserTurn = {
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

  const retryLoadDetail = react.useCallback((): void => {
    if (selectedId.length === 0) return;

    void pullSessionDetail({ targetSessionId: selectedId, showSpinner: true });
  }, [selectedId, pullSessionDetail]);

  let resolvedBotId = '';
  if (node !== undefined) {
    resolvedBotId = node.currentBotId.trim();
    if (resolvedBotId.length === 0) {
      resolvedBotId = node.botId.trim();
    }
  }
  if (resolvedBotId.length === 0 && detail !== undefined && detail.id === selectedId) {
    resolvedBotId = detail.botId.trim();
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

  let shownSteps = nodeSteps;
  let baselineTranscriptLen = 0;
  let updatedAt = 0;
  let createdAt = 0;
  if (node !== undefined) {
    updatedAt = node.updatedAt;
    createdAt = node.createdAt;
  }
  if (hasDetailMatch && detail !== undefined) {
    shownSteps = detail.steps;
    baselineTranscriptLen = detail.transcript.length;
    updatedAt = detail.updatedAt;
    createdAt = detail.createdAt;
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

  const activityLabel = formatUtils.formatSessionActivityLabel({ updatedAt, createdAt });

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
    displayTitle,
    effectiveState,
    isRunning,
    isArchived,
    shownSteps,
    activityLabel,
    baselineTranscriptLen,
    turnItems,
    markAppendAccepted,
    retryLoadDetail,
  };
}
