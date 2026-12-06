/**
 * 积木 AI 思考网数据拉取与 2 秒静默轮询共用 Hook（归位 web/shared/knowledge-graph/）：
 * 1. 统一托管指定机器人知识节点与用法台账拉取、切机器人请求序号防乱序、全局事件监听与可见态轮询；
 * 2. 供 SessionMapPane、WorkspaceSessionChatPane 与 KnowledgeView 复用，消除重复拉取逻辑。
 */
import * as react from 'react';
import * as thinkingGraphApi from '../../core/ThinkingGraphApi.ts';
import type * as mapTypes from '../../types/MapTypes.ts';

/** 思考网后台静默同步轮询周期（2 秒）。 */
const THINKING_GRAPH_POLL_MS = 2_000;

/** 思考网数据同步 Hook 入参契约。 */
export interface UseThinkingGraphDataInput {
  /** 当前目标机器人 ID（为空时不发起请求）。 */
  readonly botId: string;
  /** 是否启用拉取与后台 2 秒轮询（默认 true）。 */
  readonly enabled?: boolean;
}

/** 思考网数据同步 Hook 返回结果契约。 */
export interface UseThinkingGraphDataResult {
  /** 匹配当前 botId 的思考与知识节点列表。 */
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];
  /** 匹配当前 botId 的用法启发与调用检查台账。 */
  readonly thinkingChecks: readonly mapTypes.ThinkingCheckItem[];
  /** 当前是否处于首次或手动触发的加载中态。 */
  readonly loadingThinking: boolean;
  /** 手动立即刷新思考网快照回调。 */
  readonly refreshThinkingGraph: (args?: {
    /** 是否静默刷新（不展示加载态）。 */
    readonly silent?: boolean;
  }) => void;
}

/**
 * 托管指定机器人思考网快照的加载、2 秒静默同步与全局刷新事件联动。
 * 调用方：SessionMapPane.tsx、WorkspaceSessionChatPane.tsx、KnowledgeView.tsx。
 * @param input 目标机器人 ID 与启用开关。
 * @returns 节点列表、台账列表、加载态及手动刷新方法。
 */
export function useThinkingGraphData(
  input: UseThinkingGraphDataInput,
): UseThinkingGraphDataResult {
  const cleanBotId = input.botId.trim();
  const isEnabled = input.enabled !== false;

  //==========================================================
  //  1. 维护快照状态、加载态与请求序号防乱序引用
  //==========================================================
  const [snapshot, setSnapshot] = react.useState<mapTypes.ThinkingGraphSnapshot | undefined>(undefined);
  const [loadingThinking, setLoadingThinking] = react.useState<boolean>(
    () => isEnabled && cleanBotId.length > 0,
  );
  const reqSeqRef = react.useRef<number>(0);
  const activeBotRef = react.useRef<string>(cleanBotId);
  activeBotRef.current = cleanBotId;
  const mountedRef = react.useRef<boolean>(true);

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  //==========================================================
  //  2. 定义防乱序单次拉取函数并挂载切机器人、事件与 2 秒轮询
  //==========================================================
  const fetchNow = react.useCallback((args: {
    /** 目标机器人 ID。 */
    readonly targetBotId: string;
    /** 是否静默拉取。 */
    readonly silent: boolean;
  }): void => {
    if (args.targetBotId.length === 0) return;

    reqSeqRef.current += 1;
    const mySeq = reqSeqRef.current;
    if (!args.silent) {
      setLoadingThinking(true);
    }

    void thinkingGraphApi
      .fetchThinkingGraph({ botId: args.targetBotId, silent: args.silent })
      .then((res) => {
        if (!mountedRef.current || reqSeqRef.current !== mySeq) return;
        if (activeBotRef.current !== args.targetBotId) return;

        setSnapshot(res);
        setLoadingThinking(false);
      })
      .catch(() => {
        if (!mountedRef.current || reqSeqRef.current !== mySeq) return;

        setLoadingThinking(false);
      });
  }, []);

  react.useEffect(() => {
    if (!isEnabled || cleanBotId.length === 0) {
      setLoadingThinking(false);
      return;
    }

    fetchNow({ targetBotId: cleanBotId, silent: false });
  }, [isEnabled, cleanBotId, fetchNow]);

  react.useEffect(() => {
    if (!isEnabled || cleanBotId.length === 0) return undefined;

    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      fetchNow({ targetBotId: cleanBotId, silent: true });
    }, THINKING_GRAPH_POLL_MS);

    const onGlobalRefresh = (): void => {
      fetchNow({ targetBotId: cleanBotId, silent: false });
    };
    window.addEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    };
  }, [isEnabled, cleanBotId, fetchNow]);

  const refreshThinkingGraph = react.useCallback(
    (args?: { readonly silent?: boolean }): void => {
      const silent = args !== undefined && args.silent === true;
      fetchNow({ targetBotId: cleanBotId, silent });
    },
    [cleanBotId, fetchNow],
  );

  //==========================================================
  //  3. 输出严格匹配当前机器人 ID 的规整快照数组
  //==========================================================
  let thinkingNodes: readonly mapTypes.ThinkingNodeItem[] = [];
  let thinkingChecks: readonly mapTypes.ThinkingCheckItem[] = [];
  if (snapshot !== undefined && snapshot.botId === cleanBotId) {
    thinkingNodes = snapshot.nodes;
    thinkingChecks = snapshot.checks;
  }

  return {
    thinkingNodes,
    thinkingChecks,
    loadingThinking,
    refreshThinkingGraph,
  };
}
