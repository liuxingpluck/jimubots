/**
 * 积木 AI 独立第 4 主导航「知识库」工作台主视图容器组件（KnowledgeView）：
 * 1. 全库模式（activeBotId = 'all'）默认进入列表卡片墙，支持 URL 深度直达（doc / cat / view / layout）与地址栏同步；
 * 2. 左侧可拖宽 Obsidian 文件夹树支持 N 标签且/或组合筛选与拖拽调整知识父子层级挂载；
 * 3. 支持「列表卡片墙 / 多形态知识画布」双视图切换及居中 84% 宽屏编辑区。
 * 挂载方：web/App.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import * as thinkingGraphApi from '../../core/ThinkingGraphApi.ts';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as deepLinkUtils from '../../utils/DeepLinkUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as knowBoard from './KnowledgeBoard.tsx';
import * as canvasStageMod from './KnowledgeCanvasStage.tsx';
import * as createModalMod from './KnowledgeCreateModal.tsx';
import * as editorPane from './KnowledgeEditorPane.tsx';
import * as footerPanelMod from './KnowledgeFooterPanel.tsx';
import * as parentHelper from './KnowledgeParentHelper.ts';
import * as sidebarMod from './KnowledgeSidebar.tsx';

const KNOW_SIDEBAR_STORAGE_KEY = 'jb:knowledge:sidebar-width';
const KNOW_SIDEBAR_DEFAULT_WIDTH = 304;
const KNOW_SIDEBAR_MIN_WIDTH = 236;
const KNOW_SIDEBAR_MAX_WIDTH = 460;
const KB_POLL_INTERVAL_MS = 20_000;

/** 知识库主视图组件属性契约。 */
export interface KnowledgeViewProps {
  readonly mobileSidebarOpen: boolean;     /** 窄屏移动端下左侧目录抽屉开关 */
  readonly onCloseMobileSidebar: () => void; /** 关闭窄屏目录抽屉回调 */
}

/** 从当前 URL 查询串读取知识库初始深度直达参数。 */
function readInitialKnowledgeDeepLink(): {
  readonly selectedNodeId: string;
  readonly selectedCategory: string;
  readonly viewMode: knowBoard.KnowledgeViewMode;
  readonly canvasLayout: hierarchyLayout.KnowledgeCanvasLayoutMode;
} {
  const link = deepLinkUtils.readDeepLinkFromSearch();
  if (link.nav !== undefined && link.nav !== 'knowledge') {
    return { selectedNodeId: '', selectedCategory: '', viewMode: 'board', canvasLayout: 'tree-lr' };
  }
  return {
    selectedNodeId: link.doc ?? '',
    selectedCategory: link.cat ?? '',
    viewMode: link.view ?? 'board',
    canvasLayout: link.layout ?? 'tree-lr',
  };
}

/**
 * 渲染左侧知识库主导航工作台（Obsidian 折叠拖拽目录树 + 列表卡片墙 + 多形态知识画布 + 宽屏编辑区）。
 * 挂载方：web/App.tsx。
 * @param props 窄屏抽屉开关与关闭回调。
 * @returns 知识库工作台 JSX 元素。
 */
export function KnowledgeView(props: KnowledgeViewProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅机器人目录、初始化深度直达态与挂载可拖宽侧栏
  //==========================================================
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const tools = botStoreMod.useBotStore((state) => state.tools);
  const storeBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const locateSessionInStream = chatStoreMod.useChatStore((state) => state.locateSessionInStream);
  const setWorkspaceView = mapStoreMod.useMapStore((state) => state.setWorkspaceView);
  const setActiveNav = uiStoreMod.useUiStore((state) => state.setActiveNav);

  const activeBotId = 'all';
  const initialDeepLink = react.useMemo(() => readInitialKnowledgeDeepLink(), []);
  const [selectedNodeId, setSelectedNodeId] = react.useState<string>(initialDeepLink.selectedNodeId);
  const [viewMode, setViewMode] = react.useState<knowBoard.KnowledgeViewMode>(initialDeepLink.viewMode);
  const [canvasLayout, setCanvasLayout] = react.useState<hierarchyLayout.KnowledgeCanvasLayoutMode>(
    initialDeepLink.canvasLayout,
  );
  const [masteryFilter, setMasteryFilter] = react.useState<hierarchyLayout.KnowledgeMasteryFilter>('all');
  const [selectedCategory, setSelectedCategory] = react.useState<string>(initialDeepLink.selectedCategory);
  const [selectedTags, setSelectedTags] = react.useState<readonly string[]>([]);
  const [tagMatchMode, setTagMatchMode] = react.useState<parentHelper.KnowledgeTagMatchMode>('and');
  const [searchKeyword, setSearchKeyword] = react.useState<string>('');

  const [kbNodes, setKbNodes] = react.useState<readonly mapTypes.ThinkingNodeItem[]>([]);
  const [loadingKb, setLoadingKb] = react.useState<boolean>(true);
  const [thinkingChecks, setThinkingChecks] = react.useState<readonly mapTypes.ThinkingCheckItem[]>([]);
  const [sessionNodes, setSessionNodes] = react.useState<readonly mapTypes.SessionMapNode[]>([]);
  const [createDraft, setCreateDraft] = react.useState<createModalMod.KnowledgeCreateDraft>(
    createModalMod.INIT_KNOW_CREATE_DRAFT,
  );

  const sidebarResize = paneResize.usePaneResize({
    storageKey: KNOW_SIDEBAR_STORAGE_KEY,
    defaultWidth: KNOW_SIDEBAR_DEFAULT_WIDTH,
    minWidth: KNOW_SIDEBAR_MIN_WIDTH,
    getMaxWidth: () => KNOW_SIDEBAR_MAX_WIDTH,
    edge: 'right',
  });

  //==========================================================
  //  2. 基于 fetchKbDocs 加载全库知识并监听 URL 深度直达与地址栏同步
  //==========================================================
  const reqSeqRef = react.useRef<number>(0);
  const botsRef = react.useRef(bots);
  botsRef.current = bots;

  const loadKbDocs = react.useCallback(async (input?: {
    readonly silent?: boolean;
  }): Promise<void> => {
    const silent = input !== undefined && input.silent === true;
    reqSeqRef.current += 1;
    const mySeq = reqSeqRef.current;
    if (!silent) { setLoadingKb(true); }

    try {
      const res = await thinkingGraphApi.fetchKbDocs({ botId: activeBotId, silent });
      if (mySeq !== reqSeqRef.current) return;

      setKbNodes(res.items);
      setLoadingKb(false);
    } catch (err: unknown) {
      if (mySeq !== reqSeqRef.current) return;

      if (err instanceof httpBase.WebApiError && err.statusCode === 404) {
        try {
          const snaps = await Promise.all(
            botsRef.current.map((b) => thinkingGraphApi.fetchThinkingGraph({ botId: b.id, silent: true })),
          );
          if (mySeq !== reqSeqRef.current) return;

          setKbNodes(snaps.flatMap((s) => s.nodes));
        } catch {
          if (mySeq === reqSeqRef.current) { setKbNodes([]); }
        }
      }
      if (mySeq === reqSeqRef.current) { setLoadingKb(false); }
    }
  }, []);

  react.useEffect(() => {
    void loadKbDocs({ silent: false });
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      void loadKbDocs({ silent: true });
    }, KB_POLL_INTERVAL_MS);
    const onGlobalRefresh = (): void => { void loadKbDocs({ silent: false }); };
    window.addEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    };
  }, [loadKbDocs]);

  react.useEffect(() => {
    const applyDeepLink = (): void => {
      const next = deepLinkUtils.readDeepLinkFromSearch();
      if (next.nav !== undefined && next.nav !== 'knowledge') return;

      setSelectedNodeId(next.doc ?? '');
      setSelectedCategory(next.cat ?? '');
      setViewMode(next.view ?? 'board');
      if (next.layout !== undefined) {
        setCanvasLayout(next.layout);
      }
    };
    window.addEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLink);
    window.addEventListener('popstate', applyDeepLink);
    return () => {
      window.removeEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLink);
      window.removeEventListener('popstate', applyDeepLink);
    };
  }, []);

  react.useEffect(() => {
    let layoutToSync: deepLinkUtils.DeepLinkKnowledgeLayout | undefined;
    if (viewMode === 'canvas') {
      layoutToSync = canvasLayout;
    }
    deepLinkUtils.syncDeepLinkToUrl({
      nav: 'knowledge',
      doc: selectedNodeId,
      cat: selectedCategory,
      view: viewMode,
      layout: layoutToSync,
    });
  }, [selectedNodeId, selectedCategory, viewMode, canvasLayout]);

  const activeNode = react.useMemo(() => {
    if (selectedNodeId.length === 0) return undefined;

    return kbNodes.find((item) => item.id === selectedNodeId);
  }, [kbNodes, selectedNodeId]);

  let activeNodeBotId = '';
  if (activeNode !== undefined) { activeNodeBotId = activeNode.botId; }

  react.useEffect(() => {
    if (activeNodeBotId.length === 0) {
      setThinkingChecks([]);
      setSessionNodes([]);
      return undefined;
    }
    let cancelled = false;
    void Promise.all([
      thinkingGraphApi.fetchThinkingGraph({ botId: activeNodeBotId, silent: true })
        .then((snap) => snap.checks, () => []),
      apiClient.fetchSessionMap({ botId: activeNodeBotId, limit: 120, includeArchived: true, silent: true })
        .then((snap) => snap.nodes, () => []),
    ]).then(([checks, sessions]) => {
      if (!cancelled) {
        setThinkingChecks(checks);
        setSessionNodes(sessions);
      }
    });
    return () => { cancelled = true; };
  }, [activeNodeBotId]);

  //==========================================================
  //  3. 聚合标签频次、分类候选与支持 AND/OR 的多维过滤排序结果
  //==========================================================
  const tagSelectOptions = react.useMemo(
    () => parentHelper.buildKnowledgeTagOptions({ nodes: kbNodes }),
    [kbNodes],
  );
  const allTagNames = react.useMemo(() => tagSelectOptions.map((o) => o.rawTag), [tagSelectOptions]);
  const botNameById = react.useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);

  const baseFilteredNodes = react.useMemo(
    () => parentHelper.filterAndSortKnowledgeNodes({
      nodes: kbNodes,
      selectedCategory,
      selectedTags,
      tagMatchMode,
      searchKeyword,
    }),
    [kbNodes, selectedCategory, selectedTags, tagMatchMode, searchKeyword],
  );

  const masteryCounts = react.useMemo(
    () => hierarchyLayout.countNodesByMastery({ nodes: baseFilteredNodes }),
    [baseFilteredNodes],
  );

  const sortedFilteredNodes = react.useMemo(
    () => parentHelper.filterNodesByMastery({ nodes: baseFilteredNodes, masteryFilter }),
    [baseFilteredNodes, masteryFilter],
  );

  //==========================================================
  //  4. 处理新建知识、拖拽调整上级、视图切换与响应式侧栏
  //==========================================================
  const resolveDefaultCreateBotId = (): string => {
    if (storeBotId.length > 0) return storeBotId;
    if (bots[0] !== undefined) return bots[0].id;

    return 'default';
  };

  const openCreateDialog = (parentNode?: mapTypes.ThinkingNodeItem): void => {
    if (parentNode !== undefined) {
      setCreateDraft({
        ...createModalMod.INIT_KNOW_CREATE_DRAFT,
        open: true,
        botId: parentNode.botId,
        parentId: parentNode.id,
        parentTitle: parentNode.title,
      });
      return;
    }
    setCreateDraft({
      ...createModalMod.INIT_KNOW_CREATE_DRAFT,
      open: true,
      botId: resolveDefaultCreateBotId(),
    });
  };

  const handleReparentNode = async (input: {
    readonly nodeId: string;
    readonly nextParentId: string;
  }): Promise<void> => {
    const target = kbNodes.find((n) => n.id === input.nodeId);
    if (target === undefined) return;

    const cleanNext = input.nextParentId.trim();
    if (target.parentId.trim() === cleanNext) return;

    if (!parentHelper.isValidReparentTarget({ allNodes: kbNodes, nodeId: target.id, nextParentId: cleanNext })) {
      void antdMsg.warning('不能将知识挂载到自身或子孙条目下');
      return;
    }
    try {
      const saved = await footerPanelMod.saveKbNode({
        id: target.id,
        botId: target.botId,
        title: target.title,
        parentId: cleanNext,
        actor: 'human/manual',
      });
      setKbNodes((prev) => prev.map((n) => {
        if (n.id === saved.id) return saved;

        return n;
      }));
      void loadKbDocs({ silent: true });
      if (cleanNext.length === 0) {
        void antdMsg.success(`已将「${target.title}」设为顶层知识`);
        return;
      }
      const parentObj = kbNodes.find((n) => n.id === cleanNext);
      let parentTitle = cleanNext;
      if (parentObj !== undefined) { parentTitle = parentObj.title; }
      void antdMsg.success(`已将「${target.title}」挂载到「${parentTitle}」下`);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '调整所属上级失败' }));
    }
  };

  const handleToggleTag = (input: { readonly tag: string }): void => {
    setSelectedTags((prev) => {
      if (prev.includes(input.tag)) return prev.filter((t) => t !== input.tag);

      return [...prev, input.tag];
    });
  };

  const handleToggleTagMatchMode = (): void => {
    setTagMatchMode((prev) => {
      if (prev === 'or') return 'and';

      return 'or';
    });
  };

  const handleClearFilters = (): void => {
    setSelectedCategory('');
    setSelectedTags([]);
    setTagMatchMode('and');
    setSearchKeyword('');
    setMasteryFilter('all');
  };

  const handleChangeViewMode = (input: { readonly mode: knowBoard.KnowledgeViewMode }): void => {
    setViewMode(input.mode);
    if (input.mode === 'board') {
      setSelectedNodeId('');
    }
  };

  const handleJumpSession = (input: { readonly botId: string; readonly sessionId: string }): void => {
    if (input.botId.length > 0) {
      chatStoreMod.switchActiveBot({ botId: input.botId });
    }
    setWorkspaceView({ view: 'chat' });
    setActiveNav({ nav: 'bots' });
    locateSessionInStream({ sessionId: input.sessionId });
  };

  let sidebarClass = 'jb-sidebar jb-know-sidebar';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--right';
  if (sidebarResize.isResizing) {
    sidebarClass += ' is-resizing';
    resizerClass += ' is-active';
  }

  let activeBotLabel = '全库知识';
  if (selectedCategory.trim().length > 0) { activeBotLabel = selectedCategory.trim(); }
  let activeNodeBotName: string | undefined;
  if (activeNode !== undefined) { activeNodeBotName = botNameById.get(activeNode.botId); }

  const renderSidebar = (closeOnPick: boolean): react.JSX.Element => (
    <sidebarMod.KnowledgeSidebar
      totalCount={kbNodes.length}
      allNodes={kbNodes}
      filteredNodes={sortedFilteredNodes}
      selectedNodeId={selectedNodeId}
      tagOptions={tagSelectOptions}
      selectedTags={selectedTags}
      tagMatchMode={tagMatchMode}
      selectedCategory={selectedCategory}
      searchKeyword={searchKeyword}
      loading={loadingKb}
      onChangeTags={({ tags }) => setSelectedTags(tags)}
      onToggleTagMatchMode={handleToggleTagMatchMode}
      onChangeSearch={({ keyword }) => setSearchKeyword(keyword)}
      onSelectNode={({ nodeId }) => {
        setSelectedNodeId(nodeId);
        if (closeOnPick) { props.onCloseMobileSidebar(); }
      }}
      onOpenCreate={() => openCreateDialog()}
      onQuickAddChild={({ parentNode }) => {
        openCreateDialog(parentNode);
        if (closeOnPick) { props.onCloseMobileSidebar(); }
      }}
      onReparentNode={(args) => void handleReparentNode(args)}
    />
  );

  return (
    <div className="jb-workspace jb-know-workspace" aria-label="知识库管理工作台">
      <aside
        className={sidebarClass}
        style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }}
        aria-label="知识库目录侧边栏"
      >
        {renderSidebar(false)}
        <div
          className={resizerClass}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整知识库目录宽度（双击恢复默认）"
          title="拖动调整目录栏宽度，双击恢复默认"
          onPointerDown={sidebarResize.handlePointerDown}
          onDoubleClick={sidebarResize.handleResetWidth}
        />
      </aside>

      <antd.Drawer
        title="知识库目录"
        placement="left"
        size={304}
        open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
        {renderSidebar(true)}
      </antd.Drawer>

      {viewMode === 'board' && activeNode === undefined && (
        <knowBoard.KnowledgeBoard
          bots={bots}
          activeBotId={activeBotId}
          allNodes={kbNodes}
          filteredNodes={sortedFilteredNodes}
          allTagNames={allTagNames}
          selectedCategory={selectedCategory}
          selectedTags={selectedTags}
          tagMatchMode={tagMatchMode}
          searchKeyword={searchKeyword}
          viewMode={viewMode}
          masteryFilter={masteryFilter}
          masteryCounts={masteryCounts}
          loading={loadingKb}
          onChangeViewMode={handleChangeViewMode}
          onChangeMasteryFilter={({ filter }) => setMasteryFilter(filter)}
          onChangeSearch={({ keyword }) => setSearchKeyword(keyword)}
          onToggleTag={handleToggleTag}
          onApplyCardFilter={({ tags, tagMode, category }) => {
            setSelectedTags(tags);
            setSelectedCategory(category);
            if (tagMode !== undefined) { setTagMatchMode(tagMode); }
          }}
          onClearFilters={handleClearFilters}
          onRefresh={() => void loadKbDocs({ silent: false })}
          onSelectNode={({ nodeId }) => setSelectedNodeId(nodeId)}
          onOpenCreate={() => openCreateDialog()}
          onQuickAddChild={({ parentNode }) => openCreateDialog(parentNode)}
        />
      )}

      {viewMode === 'board' && activeNode !== undefined && (
        <editorPane.KnowledgeEditorPane
          node={activeNode}
          allNodes={kbNodes}
          allChecks={thinkingChecks}
          sessionNodes={sessionNodes}
          botName={activeNodeBotName}
          onBackToBoard={() => setSelectedNodeId('')}
          onSelectNode={({ nodeId }) => setSelectedNodeId(nodeId)}
          onJumpSession={handleJumpSession}
          onDeleted={({ deletedIds }) => {
            if (deletedIds.includes(selectedNodeId)) { setSelectedNodeId(''); }
          }}
          onGraphMutated={() => void loadKbDocs({ silent: true })}
        />
      )}

      {viewMode === 'canvas' && (
        <canvasStageMod.KnowledgeCanvasStage
          activeBotId={activeBotId}
          activeBotLabel={activeBotLabel}
          allNodes={kbNodes}
          canvasNodes={baseFilteredNodes}
          tools={tools}
          activeNode={activeNode}
          selectedNodeId={selectedNodeId}
          allChecks={thinkingChecks}
          sessionNodes={sessionNodes}
          botNameById={botNameById}
          selectedCategory={selectedCategory}
          viewMode={viewMode}
          initialLayout={canvasLayout}
          masteryFilter={masteryFilter}
          loading={loadingKb}
          onChangeViewMode={handleChangeViewMode}
          onChangeLayout={({ layout }) => setCanvasLayout(layout)}
          onChangeMasteryFilter={({ filter }) => setMasteryFilter(filter)}
          onSelectNode={({ nodeId }) => setSelectedNodeId(nodeId)}
          onRefresh={() => void loadKbDocs({ silent: false })}
          onOpenCreate={() => openCreateDialog()}
          onJumpSession={handleJumpSession}
          onDeleted={({ deletedIds }) => {
            if (deletedIds.includes(selectedNodeId)) { setSelectedNodeId(''); }
          }}
          onGraphMutated={() => void loadKbDocs({ silent: true })}
        />
      )}

      <createModalMod.KnowledgeCreateModal
        draft={createDraft}
        bots={bots}
        onChangeDraft={setCreateDraft}
        onCreated={({ node }) => {
          setSelectedNodeId(node.id);
          void loadKbDocs({ silent: true });
        }}
      />
    </div>
  );
}
