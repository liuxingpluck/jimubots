/**
 * 积木 AI 机器人视图「思考网」全屏工作台组件（SessionMapPane）：
 * 1. 底层 KnowledgeDotCanvas 占满 100% 宽高，彻底删除底部重复「去对话流」按钮与顺序条；
 * 2. 悬浮对话树交由 FloatingSessionTree 实现自由拖动、调宽（240~560px）与折叠胶囊；
 * 3. 右侧按需滑出 ThinkingNodeInspector 展示工具调用明细、节点编辑、双链同步与演进时间轴。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as composerKeyHelper from '../../shared/ComposerKeyHelper.ts';
import * as knowledgeDotCanvas from '../../shared/knowledge-graph/KnowledgeDotCanvas.tsx';
import * as thinkingGraphSync from '../../shared/knowledge-graph/useThinkingGraphData.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as storageUtils from '../../utils/StorageUtils.ts';
import * as treeHelper from '../workspaces/WorkspaceTreeHelper.ts';
import * as floatingTreeMod from './FloatingSessionTree.tsx';
import * as thinkingNodeInspector from './ThinkingNodeInspector.tsx';

const MAP_LIVE_POLL_MS = 2_000;
const FLOATING_SAFE_GAP_PX = 12;

/** 判断一条会话节点是否包含有效对话内容（非空白占坑会话）。 */
function isNonEmptySessionNode(input: { readonly node: mapTypes.SessionMapNode }): boolean {
  const n = input.node;
  if (n.messageCount > 0 || n.promptPreview.trim().length > 0 || n.replyPreview.trim().length > 0) {
    return true;
  }
  return typeof n.title === 'string' && n.title.trim().length > 0;
}

/** 提取会话节点最新活跃时间（用于自动选中顶部最新会话）。 */
function getSessionRecentTime(node: mapTypes.SessionMapNode): number {
  let updated = 0;
  if (Number.isFinite(node.updatedAt) && node.updatedAt > 0) { updated = node.updatedAt; }
  let created = 0;
  if (Number.isFinite(node.createdAt) && node.createdAt > 0) { created = node.createdAt; }
  return Math.max(updated, created);
}

/**
 * 渲染机器人「思考网」全屏画布、自由浮动对话树与按需滑出的节点检查演进面板。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 * @returns 思考网工作台 JSX 元素。
 */
export function SessionMapPane(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  // ==================== 1. 订阅机器人/对话/思考网 Store 并维护悬浮对话树状态 ====================
  const [activeSessionId, setActiveSessionId] = react.useState<string>('');
  const [selectedDotId, setSelectedDotId] = react.useState<string>('');
  const [sessionSearch, setSessionSearch] = react.useState<string>('');
  const [includeArchived, setIncludeArchived] = react.useState<boolean>(false);
  const [forkTargetId, setForkTargetId] = react.useState<string>('');
  const [forkDraft, setForkDraft] = react.useState<string>('');
  const [forkSubmitting, setForkSubmitting] = react.useState<boolean>(false);
  const [floatingTree, setFloatingTree] = react.useState<floatingTreeMod.FloatingTreeState>(() => (
    floatingTreeMod.loadFloatingTreeState()
  ));
  const [layoutSize, setLayoutSize] = react.useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  });

  const layoutRef = react.useRef<HTMLDivElement | null>(null);
  const layoutSizeRef = react.useRef(layoutSize);
  layoutSizeRef.current = layoutSize;

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const tools = botStoreMod.useBotStore((state) => state.tools);
  const selectedBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const runningTurns = chatStoreMod.useChatStore((state) => state.runningTurns);
  const locateSessionInStream = chatStoreMod.useChatStore((state) => state.locateSessionInStream);
  const sendMessage = chatStoreMod.useChatStore((state) => state.sendMessage);

  const snapshot = mapStoreMod.useMapStore((state) => state.snapshot);
  const loadingMap = mapStoreMod.useMapStore((state) => state.loadingMap);
  const mapError = mapStoreMod.useMapStore((state) => state.mapError);
  const setWorkspaceView = mapStoreMod.useMapStore((state) => state.setWorkspaceView);
  const loadMapSnapshot = mapStoreMod.useMapStore((state) => state.loadMapSnapshot);

  const {
    thinkingNodes: activeThinkingNodes,
    thinkingChecks: activeThinkingChecks,
    loadingThinking,
    refreshThinkingGraph,
  } = thinkingGraphSync.useThinkingGraphData({ botId: selectedBotId });

  const selectedBot = react.useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  let botName = '默认助手';
  if (selectedBot !== undefined) { botName = selectedBot.name; }

  // ==================== 2. 维护容器尺寸监听、会话树 2 秒轮询与切机器人重置 ====================
  react.useEffect(() => {
    const el = layoutRef.current;
    if (el === null) return undefined;

    const updateRect = (): void => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setLayoutSize({ width: w, height: h });
        setFloatingTree((prev) => floatingTreeMod.clampFloatingTree({ state: prev, containerW: w, containerH: h }));
      }
    };
    updateRect();
    const obs = new ResizeObserver(updateRect);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  react.useEffect(() => {
    setActiveSessionId('');
    setSelectedDotId('');
    setSessionSearch('');
    if (selectedBotId.length === 0) return;

    void loadMapSnapshot({ botId: selectedBotId, silent: false });
  }, [selectedBotId, loadMapSnapshot]);

  react.useEffect(() => {
    if (selectedBotId.length === 0) return undefined;

    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    }, MAP_LIVE_POLL_MS);
    const onGlobalRefresh = (): void => {
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    };
    window.addEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    };
  }, [selectedBotId, loadMapSnapshot]);

  // ==================== 3. 合并实时会话列表并自动锁定最新活跃对话 ====================
  const matchedSnapshot = react.useMemo(() => {
    if (snapshot === undefined || snapshot.botId !== selectedBotId) return undefined;

    return snapshot;
  }, [snapshot, selectedBotId]);

  const mergedSessionNodes = react.useMemo(() => mapStoreMod.mergeSnapshotWithLiveTurns({
    snapshot: matchedSnapshot,
    botId: selectedBotId,
    runningTurns,
  }), [matchedSnapshot, selectedBotId, runningTurns]);

  const rawSessionEdges = react.useMemo(() => {
    if (matchedSnapshot !== undefined) return matchedSnapshot.edges;

    return [];
  }, [matchedSnapshot]);

  react.useEffect(() => {
    if (selectedBotId.length === 0 || mergedSessionNodes.length === 0) return;

    const stillExists = activeSessionId.length > 0 && mergedSessionNodes.some((n) => n.id === activeSessionId);
    if (stillExists) return;

    const candidates = mergedSessionNodes
      .filter((n) => n.kind !== 'thinking' && !treeHelper.isNodeArchived(n))
      .sort((a, b) => {
        const diff = getSessionRecentTime(b) - getSessionRecentTime(a);
        if (diff !== 0) return diff;

        return b.id.localeCompare(a.id);
      });
    const nonEmpty = candidates.find((n) => isNonEmptySessionNode({ node: n }));
    if (nonEmpty !== undefined) { setActiveSessionId(nonEmpty.id); return; }
    if (candidates[0] !== undefined) { setActiveSessionId(candidates[0].id); }
  }, [selectedBotId, mergedSessionNodes, activeSessionId]);

  // ==================== 4. 组装悬浮对话树持久化与会话重命名/归档/分叉处理器 ====================
  const commitFloatingState = (next: floatingTreeMod.FloatingTreeState): void => {
    const clamped = floatingTreeMod.clampFloatingTree({
      state: next,
      containerW: layoutSizeRef.current.width,
      containerH: layoutSizeRef.current.height,
    });
    setFloatingTree(clamped);
    storageUtils.writeStorageJson({ key: floatingTreeMod.FLOATING_TREE_STORAGE_KEY, value: clamped });
  };

  const handleRenameSession = async (args: { readonly sessionId: string; readonly title: string }): Promise<void> => {
    try {
      await apiClient.patchSession({ sessionId: args.sessionId, title: args.title });
      void antdMsg.success('已更新会话标题');
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '重命名会话失败' }));
    }
  };

  const handleArchiveSession = async (args: {
    readonly sessionId: string;
    readonly archived: boolean;
  }): Promise<void> => {
    try {
      await apiClient.patchSession({ sessionId: args.sessionId, archived: args.archived });
      let tip = '已恢复会话显示';
      if (args.archived) {
        tip = '已归档隐藏，可在「显示已删除」中恢复';
        if (!includeArchived && activeSessionId === args.sessionId) { setActiveSessionId(''); }
      }
      void antdMsg.success(tip);
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新会话归档状态失败' }));
    }
  };

  const handleSubmitFork = async (): Promise<void> => {
    const cleanText = forkDraft.trim();
    if (cleanText.length === 0 || forkTargetId.length === 0 || selectedBotId.length === 0 || forkSubmitting) {
      return;
    }

    const parentNode = mergedSessionNodes.find((n) => n.id === forkTargetId);
    let payload = cleanText;
    if (parentNode !== undefined) {
      let snippet = parentNode.replyPreview.trim();
      if (snippet.length === 0) { snippet = parentNode.promptPreview.trim(); }
      if (snippet.length > 0) { payload = `【回复的消息：${snippet.replace(/\s+/gu, ' ').slice(0, 120)}】\n${cleanText}`; }
    }
    setForkSubmitting(true);
    try {
      const createdId = await sendMessage({
        botId: selectedBotId,
        botName,
        text: payload,
        forkFromSessionId: forkTargetId,
      });
      setForkTargetId('');
      setForkDraft('');
      if (createdId !== undefined && createdId.length > 0) { setActiveSessionId(createdId); }
      void antdMsg.success('已从该节点分叉新对话');
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '分叉对话失败' }));
    } finally {
      setForkSubmitting(false);
    }
  };

  // ==================== 5. 解析选中节点与左侧安全留白并渲染全屏思考网工作台 ====================
  const selectedThinkingNode = react.useMemo(() => {
    if (selectedDotId.length === 0) return undefined;

    return activeThinkingNodes.find((item) => item.id === selectedDotId);
  }, [activeThinkingNodes, selectedDotId]);

  const selectedVirtualTool = react.useMemo((): types.ToolCatalogEntry | undefined => {
    if (selectedThinkingNode !== undefined || !selectedDotId.startsWith('vtool::')) {
      return undefined;
    }
    return tools.find((tool) => `vtool::${tool.name.trim()}` === selectedDotId);
  }, [selectedThinkingNode, selectedDotId, tools]);

  const hasInspector = selectedThinkingNode !== undefined || selectedVirtualTool !== undefined;
  let archivedCount: number | undefined;
  if (matchedSnapshot !== undefined) { archivedCount = matchedSnapshot.archivedCount; }
  const activeSessionNode = mergedSessionNodes.find((n) => n.id === activeSessionId);
  let activeSessionLabel = '尚未选定会话';
  if (activeSessionNode !== undefined) {
    activeSessionLabel = formatUtils.getSessionDisplayTitle({
      title: activeSessionNode.title,
      promptPreview: activeSessionNode.promptPreview,
      fallback: `#${activeSessionNode.id.slice(-6)}`,
    });
  }

  let safeLeftInsetPx = 0;
  if (!floatingTree.collapsed && floatingTree.x < 180) {
    safeLeftInsetPx = floatingTree.x + floatingTree.width + FLOATING_SAFE_GAP_PX;
  }

  return (
    <div ref={layoutRef} className="jb-kb-layout" aria-label="机器人思考网全屏工作台">
      <floatingTreeMod.FloatingSessionTree
        botName={botName}
        activeSessionLabel={activeSessionLabel}
        nodes={mergedSessionNodes}
        edges={rawSessionEdges}
        archivedCount={archivedCount}
        activeSessionId={activeSessionId}
        searchKeyword={sessionSearch}
        includeArchived={includeArchived}
        loadingMap={loadingMap}
        mapError={mapError}
        floating={floatingTree}
        layoutSize={layoutSize}
        onChangeFloating={setFloatingTree}
        onCommitFloating={commitFloatingState}
        onSelectNode={({ sessionId }) => setActiveSessionId(sessionId)}
        onForkNode={({ sessionId }) => { setForkTargetId(sessionId); setForkDraft(''); }}
        onSearchChange={({ keyword }) => setSessionSearch(keyword)}
        onToggleIncludeArchived={({ includeArchived: next }) => setIncludeArchived(next)}
        onRenameSession={handleRenameSession}
        onArchiveSession={handleArchiveSession}
      />

      <div className="jb-kb-stage-main">
        <knowledgeDotCanvas.KnowledgeDotCanvas
          botId={selectedBotId}
          thinkingNodes={activeThinkingNodes}
          tools={tools}
          checks={activeThinkingChecks}
          activeSessionId={activeSessionId}
          selectedDotId={selectedDotId}
          loading={loadingMap || loadingThinking}
          hasInspector={hasInspector}
          safeLeftInsetPx={safeLeftInsetPx}
          onSelectDot={({ nodeId }) => setSelectedDotId(nodeId)}
          onRefresh={() => {
            void loadMapSnapshot({ botId: selectedBotId, silent: false });
            refreshThinkingGraph({ silent: false });
            void antdMsg.success('已刷新对话树与思考网图谱');
          }}
          onNodeCreated={({ nodeId }) => {
            refreshThinkingGraph({ silent: true });
            setSelectedDotId(nodeId);
          }}
        />

        {hasInspector && (
          <thinkingNodeInspector.ThinkingNodeInspector
            botId={selectedBotId}
            node={selectedThinkingNode}
            virtualTool={selectedVirtualTool}
            activeSessionId={activeSessionId}
            allThinkingNodes={activeThinkingNodes}
            allChecks={activeThinkingChecks}
            sessionNodes={mergedSessionNodes}
            onClose={() => setSelectedDotId('')}
            onSelectDot={({ nodeId }) => setSelectedDotId(nodeId)}
            onSelectSession={({ sessionId }) => setActiveSessionId(sessionId)}
            onLocateChat={({ sessionId }) => {
              setWorkspaceView({ view: 'chat' });
              locateSessionInStream({ sessionId });
            }}
            onGraphMutated={() => {
              refreshThinkingGraph({ silent: true });
              void loadMapSnapshot({ botId: selectedBotId, silent: true });
            }}
          />
        )}
      </div>

      <antd.Modal
        title={`从此对话分叉（#${forkTargetId.slice(-6)}）`}
        open={forkTargetId.length > 0}
        confirmLoading={forkSubmitting}
        okText="发送分叉"
        cancelText="取消"
        onCancel={() => { if (!forkSubmitting) { setForkTargetId(''); } }}
        onOk={() => void handleSubmitFork()}
        okButtonProps={{ disabled: forkDraft.trim().length === 0 }}
      >
        <antd.Input.TextArea
          value={forkDraft}
          autoSize={{ minRows: 3, maxRows: 5 }}
          placeholder="输入分叉后的新指令（Ctrl+Enter 提交）…"
          onChange={(ev) => setForkDraft(ev.target.value)}
          onKeyDown={(ev) => {
            composerKeyHelper.handleEnterSubmitKeyDown({ event: ev, onSubmit: () => void handleSubmitFork() });
          }}
        />
      </antd.Modal>
    </div>
  );
}
