/**
 * 积木 AI 「知识库」知识画布工作舞台组件（KnowledgeCanvasStage）：
 * 1. 顶部工具条挂载「卡片墙 | 知识画布」双视图分段切换与当前作用域提示；
 * 2. 主区渲染多形态 KnowledgeDotCanvas（默认 tree-lr 左→右思维树、隐藏无关工具节点 defaultShowTools=false）；
 * 3. 点击画布内任意主题/子主题节点时，在右侧平滑打开可调宽 KnowledgeEditorPane 详情编辑抽屉（零新弹窗）。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as knowledgeDotCanvas from '../../shared/knowledge-graph/KnowledgeDotCanvas.tsx';
import type * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as deepLinkUtils from '../../utils/DeepLinkUtils.ts';
import * as knowBoard from './KnowledgeBoard.tsx';
import * as editorPane from './KnowledgeEditorPane.tsx';

const CANVAS_DRAWER_STORAGE_KEY = 'jb:knowledge:canvas-drawer-width';
const CANVAS_DRAWER_DEFAULT_WIDTH = 560;
const CANVAS_DRAWER_MIN_WIDTH = 400;
const CANVAS_DRAWER_MAX_WIDTH = 860;

/** 知识画布舞台组件属性契约。 */
export interface KnowledgeCanvasStageProps {
  readonly activeBotId: string;                                           /** 当前作用域机器人 ID 或 'all' */
  readonly activeBotLabel: string;                                        /** 当前作用域可读名称 */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];                /** 全量知识文档列表 */
  readonly canvasNodes: readonly mapTypes.ThinkingNodeItem[];             /** 经目录过滤后传入画布的节点列表 */
  readonly tools: readonly types.ToolCatalogEntry[];                      /** 注册工具目录 */
  readonly activeNode: mapTypes.ThinkingNodeItem | undefined;             /** 当前右侧抽屉打开的知识节点 */
  readonly selectedNodeId: string;                                        /** 当前选中节点 ID */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];              /** 关联检查台账 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];              /** 同机器人会话目录 */
  readonly botNameById?: ReadonlyMap<string, string>;                     /** 可选机器人 ID 到名称映射表 */
  readonly selectedCategory?: string;                                     /** 当前激活分类名称 */
  readonly viewMode: knowBoard.KnowledgeViewMode;                         /** 当前主舞台视图模式 */
  readonly initialLayout?: hierarchyLayout.KnowledgeCanvasLayoutMode;     /** 从 URL 传入的画布形态 */
  readonly masteryFilter: hierarchyLayout.KnowledgeMasteryFilter;         /** 当前掌握度筛选 */
  readonly loading: boolean;                                              /** 是否正在刷新加载 */
  readonly onChangeViewMode: (input: { readonly mode: knowBoard.KnowledgeViewMode }) => void; /** 切换视图 */
  readonly onChangeLayout?: (input: {                                     /** 画布形态切换回调 */
    readonly layout: hierarchyLayout.KnowledgeCanvasLayoutMode;
  }) => void;
  readonly onChangeMasteryFilter: (input: {                              /** 切换掌握度筛选 */
    readonly filter: hierarchyLayout.KnowledgeMasteryFilter;
  }) => void;
  readonly onSelectNode: (input: { readonly nodeId: string }) => void;    /** 选中或收起详情节点 */
  readonly onRefresh: () => void;                                         /** 刷新知识库 */
  readonly onOpenCreate: () => void;                                      /** 打开新建知识弹窗 */
  readonly onJumpSession: (input: { readonly botId: string; readonly sessionId: string }) => void; /** 跳回会话 */
  readonly onDeleted: (input: { readonly deletedIds: readonly string[] }) => void; /** 删除清理回调 */
  readonly onGraphMutated: () => void;                                    /** 增删改后刷新回调 */
}

/**
 * 渲染知识库「知识画布」双形态主舞台与右侧滑出正文编辑抽屉。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 * @param props 当前作用域节点、画布配置、选中详情节点与交互回调。
 * @returns 知识画布舞台 JSX 元素。
 */
export function KnowledgeCanvasStage(props: KnowledgeCanvasStageProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const drawerResize = paneResize.usePaneResize({
    storageKey: CANVAS_DRAWER_STORAGE_KEY,
    defaultWidth: CANVAS_DRAWER_DEFAULT_WIDTH,
    minWidth: CANVAS_DRAWER_MIN_WIDTH,
    getMaxWidth: () => Math.min(CANVAS_DRAWER_MAX_WIDTH, Math.floor(window.innerWidth * 0.56)),
    edge: 'left',
  });

  const resolvedLayout: hierarchyLayout.KnowledgeCanvasLayoutMode = props.initialLayout ?? 'tree-lr';
  const handleCopyCanvasLink = async (): Promise<void> => {
    const url = deepLinkUtils.buildKnowledgeCanvasUrl({
      category: props.selectedCategory,
      layout: resolvedLayout,
    });
    const copied = await clipboardUtils.copyTextSafe({ text: url });
    if (copied) {
      void antdMsg.success('已复制画布直达链接');
    }
  };

  let activeBotName: string | undefined;
  if (props.activeNode !== undefined && props.botNameById !== undefined) {
    activeBotName = props.botNameById.get(props.activeNode.botId);
  }

  const hasDrawer = props.activeNode !== undefined;
  let drawerCls = 'jb-know-canvas-drawer';
  let resizerCls = 'jb-pane-resizer jb-pane-resizer--left';
  if (drawerResize.isResizing) {
    drawerCls += ' is-resizing';
    resizerCls += ' is-active';
  }

  return (
    <main className="jb-know-canvas-stage" aria-label="知识库多形态知识画布">
      <header className="jb-know-canvas-stage__topbar">
        <div className="jb-know-canvas-stage__title-wrap">
          <antdIcons.PartitionOutlined className="jb-icon-cyan-md" />
          <h2 className="jb-know-board__title">知识画布</h2>
          <span className="jb-mono-chip">
            {props.activeBotLabel} · {String(props.canvasNodes.length)} 篇
          </span>
        </div>

        <div className="jb-know-canvas-stage__actions">
          <antd.Button
            size="small"
            icon={<antdIcons.LinkOutlined />}
            title="复制当前知识画布的站内直达链接"
            onClick={() => void handleCopyCanvasLink()}
          >
            复制链接
          </antd.Button>
          <knowBoard.KnowledgeViewModeSwitch value={props.viewMode} onChange={props.onChangeViewMode} />
        </div>
      </header>

      <div className="jb-know-canvas-stage__body">
        <knowledgeDotCanvas.KnowledgeDotCanvas
          botId={props.activeBotId}
          thinkingNodes={props.canvasNodes}
          tools={props.tools}
          checks={props.allChecks}
          activeSessionId=""
          selectedDotId={props.selectedNodeId}
          loading={props.loading}
          hasInspector={hasDrawer}
          layoutMode={resolvedLayout}
          defaultLayoutMode={resolvedLayout}
          onChangeLayoutMode={({ mode }) => {
            if (props.onChangeLayout !== undefined) {
              props.onChangeLayout({ layout: mode });
            }
          }}
          defaultShowTools={false}
          masteryFilter={props.masteryFilter}
          onChangeMasteryFilter={props.onChangeMasteryFilter}
          onSelectDot={({ nodeId }) => props.onSelectNode({ nodeId })}
          onRefresh={props.onRefresh}
          onNodeCreated={({ nodeId }) => {
            props.onGraphMutated();
            props.onSelectNode({ nodeId });
          }}
          onRequestCreate={props.onOpenCreate}
        />

        {props.activeNode !== undefined && (
          <aside
            className={drawerCls}
            style={{ width: drawerResize.width, flexBasis: drawerResize.width }}
            aria-label="画布节点详情阅读与编辑抽屉"
          >
            <div
              className={resizerCls}
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整右侧知识详情面板宽度（双击恢复默认）"
              title="拖动调整详情宽度，双击恢复默认"
              onPointerDown={drawerResize.handlePointerDown}
              onDoubleClick={drawerResize.handleResetWidth}
            />
            <editorPane.KnowledgeEditorPane
              node={props.activeNode}
              allNodes={props.allNodes}
              allChecks={props.allChecks}
              sessionNodes={props.sessionNodes}
              botName={activeBotName}
              isDrawer
              backLabel="收起详情"
              onBackToBoard={() => props.onSelectNode({ nodeId: '' })}
              onSelectNode={props.onSelectNode}
              onJumpSession={props.onJumpSession}
              onDeleted={props.onDeleted}
              onGraphMutated={props.onGraphMutated}
            />
          </aside>
        )}
      </div>
    </main>
  );
}
