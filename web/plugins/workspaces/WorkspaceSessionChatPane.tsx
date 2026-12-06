/**
 * 积木 AI 工作区右侧宽屏真多轮 Harness 聊天与会话级内嵌「思考网」组件（WorkspaceSessionChatPane）：
 * 1. 占满工作区两栏布局右侧全部剩余宽度，顶栏同步提供「对话 (Chat) / 思考网」切换 Segmented；
 * 2. 对话模式下展示新对话态或完整多轮上下文与底部输入栏；
 * 3. 思考网模式下以当前选中会话（selectedNodeId）与归属 botId 渲染内嵌 KnowledgeDotCanvas 与按需滑出的
 *    ThinkingNodeInspector（无悬浮对话树），并支持在检查面板点击「回对话流」切回工作区对话。
 * 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as knowledgeDotCanvas from '../../shared/knowledge-graph/KnowledgeDotCanvas.tsx';
import * as thinkingGraphSync from '../../shared/knowledge-graph/useThinkingGraphData.ts';
import * as inspectorParts from '../../shared/session-map/MapInspectorParts.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as thinkingNodeInspector from '../session-map/ThinkingNodeInspector.tsx';
import * as turnListMod from './WorkspaceChatTurnList.tsx';
import * as forkBox from './WorkspaceForkBox.tsx';
import * as composerMod from './WorkspaceSessionComposer.tsx';
import * as detailHookMod from './useWorkspaceSessionDetail.ts';

/** 自动滚到底部时允许距离底部的吸附像素阈值。 */
const SCROLL_STICKY_THRESHOLD_PX = 120;

/** 工作区右侧真多轮聊天面板组件属性契约。 */
export interface WorkspaceSessionChatPaneProps {
  /** 当前激活的工作区唯一 ID。 */
  readonly workspaceId: string;
  /** 当前工作区显示名称。 */
  readonly workspaceTitle: string;
  /** 当前工作区安全相对路径。 */
  readonly workspaceRelPath: string;
  /** 当前工作区默认执行机器人 ID。 */
  readonly defaultBotId: string;
  /** 当前工作区运行中会话数。 */
  readonly runningCount: number;
  /** 当前选中的会话节点（未选中时直接进入常规新对话界面）。 */
  readonly node: mapTypes.SessionMapNode | undefined;
  /** 当前工作区全部会话节点（供思考网检查面板解析会话标题与历史副本）。 */
  readonly workspaceNodes: readonly mapTypes.SessionMapNode[];
  /** 外部点击树行分叉快捷图标时递增的脉冲计数（自动展开并聚焦分叉框）。 */
  readonly focusForkTick: number;
  /** 打开右侧「工作区文件」抽屉回调。 */
  readonly onOpenFiles: () => void;
  /** 切换选中指定会话节点回调（传空串回到新对话界面）。 */
  readonly onSelectNode: (input: {
    /** 目标 20 位会话 ID（空串表示回到新对话界面）。 */
    readonly sessionId: string;
  }) => void;
  /** 跳转至「机器人对话流」定位该会话回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 打开统一执行轨迹抽屉回调（支持时间轨迹与链路矩阵）。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 可选初始视图模式。 */
    readonly viewMode?: types.SessionLogViewMode;
  }) => void;
  /** 停止正在运行的会话回调。 */
  readonly onStopSession: (input: {
    /** 待终止的 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}

/**
 * 渲染工作区右侧占满剩余宽屏的真多轮对话与会话级内嵌「思考网」主舞台。
 * 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 * @param props 当前工作区信息、选中节点与协同操作回调。
 * @returns 工作区右侧主舞台 JSX 元素。
 */
export function WorkspaceSessionChatPane(props: WorkspaceSessionChatPaneProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅会话更新动作、对话/思考网子视图态、分叉开关与滚动引用
  //==========================================================
  /** 右侧主舞台子视图模式（对话 chat / 思考网 map）。 */
  const [paneView, setPaneView] = react.useState<'chat' | 'map'>('chat');
  /** 内嵌思考网画布当前选中的知识或工具圆点 ID。 */
  const [selectedDotId, setSelectedDotId] = react.useState<string>('');
  /** 是否展开「从此节点分叉」折叠操作区。 */
  const [forkBoxOpen, setForkBoxOpen] = react.useState<boolean>(false);
  /** 归档或恢复请求提交中标记。 */
  const [archiving, setArchiving] = react.useState<boolean>(false);
  /** 滚动消息区 DOM 容器引用（用于智能吸附滚底）。 */
  const scrollContainerRef = react.useRef<HTMLDivElement | null>(null);

  const tools = botStoreMod.useBotStore((state) => state.tools);
  const patchSession = workspaceStoreMod.useWorkspaceStore((state) => state.patchSession);
  const node = props.node;

  //==========================================================
  //  2. 委托详情 Hook 同步多轮转录并按需同步当前归属机器人思考网
  //==========================================================
  const detailCtrl = detailHookMod.useWorkspaceSessionDetail({
    workspaceId: props.workspaceId,
    defaultBotId: props.defaultBotId,
    node,
  });

  const {
    thinkingNodes: activeThinkingNodes,
    thinkingChecks: activeThinkingChecks,
    loadingThinking,
    refreshThinkingGraph,
  } = thinkingGraphSync.useThinkingGraphData({
    botId: detailCtrl.resolvedBotId,
    enabled: paneView === 'map',
  });

  //==========================================================
  //  3. 同步外部聚焦分叉脉冲、切工作区/Bot 重置选中圆点与滚底吸附
  //==========================================================
  react.useEffect(() => {
    setSelectedDotId('');
  }, [props.workspaceId, detailCtrl.resolvedBotId]);

  react.useEffect(() => {
    if (props.focusForkTick > 0 && detailCtrl.selectedId.length > 0) {
      setPaneView('chat');
      setForkBoxOpen(true);
    }
  }, [props.focusForkTick, detailCtrl.selectedId]);

  react.useEffect(() => {
    setForkBoxOpen(false);
  }, [props.workspaceId, detailCtrl.selectedId]);

  react.useEffect(() => {
    if (paneView !== 'chat') return;

    const el = scrollContainerRef.current;
    if (el === null) return;

    const distToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distToBottom <= SCROLL_STICKY_THRESHOLD_PX || detailCtrl.optimisticTurns.length > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    paneView,
    detailCtrl.selectedId,
    detailCtrl.turnItems.length,
    detailCtrl.optimisticTurns.length,
    detailCtrl.isRunning,
  ]);

  //==========================================================
  //  4. 组装头部重命名、归档操作、内嵌思考网节点解析与主舞台界面
  //==========================================================
  const handleRenameTitle = async (input: {
    readonly sessionId: string;
    readonly nextTitle: string;
  }): Promise<void> => {
    try {
      await patchSession({ sessionId: input.sessionId, title: input.nextTitle });
      void antdMsg.success('已更新会话标题');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新会话标题失败' }));
    }
  };

  const handleToggleArchive = async (nextArchived: boolean): Promise<void> => {
    if (node === undefined || archiving) return;

    setArchiving(true);
    try {
      await patchSession({ sessionId: node.id, archived: nextArchived });
      let tipText = '已恢复会话';
      if (nextArchived) {
        tipText = '已归档隐藏，可在左侧勾选「显示已删除」恢复';
      }
      void antdMsg.success(tipText);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新会话状态失败' }));
    } finally {
      setArchiving(false);
    }
  };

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

  let forkBtnType: 'primary' | 'default' = 'default';
  if (forkBoxOpen) {
    forkBtnType = 'primary';
  }

  const viewSegmented = (
    <antd.Segmented
      size="small"
      value={paneView}
      options={[
        { label: '对话 (Chat)', value: 'chat', icon: <antdIcons.MessageOutlined /> },
        { label: '思考网', value: 'map', icon: <antdIcons.DeploymentUnitOutlined /> },
      ]}
      onChange={(val) => {
        if (val === 'chat' || val === 'map') {
          setPaneView(val);
        }
      }}
    />
  );

  return (
    <main className="jb-chat-stage jb-ws-chat-pane" aria-label="工作区多轮对话与思考网主舞台">
      {node === undefined && (
        <header className="jb-context-bar jb-ws-chat-pane__new-bar">
          <div className="jb-context-bar__bot">
            <antdIcons.FolderOpenOutlined className="jb-icon-cyan-md" />
            <span className="jb-context-bar__bot-name">{props.workspaceTitle}</span>
            {props.workspaceRelPath.length > 0 && (
              <span className="jb-mono-chip" title="工作区相对隔离目录">
                workspaces/{props.workspaceRelPath}
              </span>
            )}
          </div>

          <div className="jb-context-bar__switch">{viewSegmented}</div>

          <div className="jb-context-bar__actions">
            {props.runningCount > 0 && (
              <antd.Tag color="processing" className="jb-tag-tight">
                运行中 {String(props.runningCount)} 路
              </antd.Tag>
            )}
            <antd.Button
              size="small"
              icon={<antdIcons.FolderOutlined />}
              disabled={props.workspaceId.length === 0}
              onClick={props.onOpenFiles}
            >
              工作区文件
            </antd.Button>
          </div>
        </header>
      )}

      {node !== undefined && (
        <header className="jb-ws-chat-pane__head">
          <inspectorParts.SessionMetaHeader
            node={node}
            sessionTitle={detailCtrl.displayTitle}
            effectiveState={detailCtrl.effectiveState}
            steps={detailCtrl.shownSteps}
            messageCount={detailCtrl.shownMessageCount}
            displayModel={detailCtrl.displayModel}
            displayThinkingEffort={detailCtrl.displayThinkingEffort}
            titleRowClassName="jb-ws-chat-pane__title-row"
            inlineAttributionRow
            onSelectNode={props.onSelectNode}
            onRenameTitle={handleRenameTitle}
            titleAction={
              <div className="jb-ws-chat-pane__head-right">
                {viewSegmented}
                <span className="jb-mono-chip" title="当前所属工作区">
                  {props.workspaceTitle}
                </span>
                <antd.Tooltip title="浏览当前工作区文件">
                  <antd.Button
                    size="small"
                    icon={<antdIcons.FolderOutlined />}
                    onClick={props.onOpenFiles}
                  >
                    文件
                  </antd.Button>
                </antd.Tooltip>
                <antd.Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<antdIcons.PlusOutlined />}
                  onClick={() => props.onSelectNode({ sessionId: '' })}
                >
                  新对话
                </antd.Button>
              </div>
            }
          />

          <div className="jb-ws-chat-pane__actions">
            <antd.Button
              size="small"
              icon={<antdIcons.ProfileOutlined />}
              onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'timeline' })}
            >
              时间轨迹
            </antd.Button>
            <antd.Button
              size="small"
              icon={<antdIcons.TableOutlined />}
              onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'matrix' })}
            >
              链路矩阵
            </antd.Button>
            <antd.Button
              size="small"
              type={forkBtnType}
              ghost={forkBoxOpen}
              icon={<antdIcons.ForkOutlined />}
              disabled={detailCtrl.isArchived}
              onClick={() => {
                setPaneView('chat');
                setForkBoxOpen((prev) => !prev);
              }}
            >
              从此节点分叉
            </antd.Button>
            {!detailCtrl.isArchived && (
              <antd.Button
                size="small"
                icon={<antdIcons.DeleteOutlined />}
                loading={archiving}
                onClick={() => void handleToggleArchive(true)}
              >
                删除
              </antd.Button>
            )}
            {detailCtrl.isArchived && (
              <antd.Button
                size="small"
                type="primary"
                ghost
                icon={<antdIcons.RollbackOutlined />}
                loading={archiving}
                onClick={() => void handleToggleArchive(false)}
              >
                恢复
              </antd.Button>
            )}
            <antd.Button
              size="small"
              icon={<antdIcons.MessageOutlined />}
              onClick={() => props.onLocateChat({ sessionId: node.id })}
            >
              Bot 对话流
            </antd.Button>
            {detailCtrl.isRunning && (
              <antd.Button
                size="small"
                danger
                icon={<antdIcons.StopOutlined />}
                onClick={() => props.onStopSession({ sessionId: node.id })}
              >
                停止会话
              </antd.Button>
            )}
          </div>

          {forkBoxOpen && paneView === 'chat' && (
            <div className="jb-ws-chat-pane__fork-collapse">
              <forkBox.WorkspaceForkBox
                key={`${props.workspaceId}:${node.id}`}
                workspaceId={props.workspaceId}
                defaultBotId={props.defaultBotId}
                sourceSessionId={node.id}
                defaultBotGuess={detailCtrl.resolvedBotId}
                focusTick={props.focusForkTick}
                isArchived={detailCtrl.isArchived}
                onForked={() => setForkBoxOpen(false)}
              />
            </div>
          )}
        </header>
      )}

      {paneView === 'map' && (
        <div className="jb-kb-stage-main jb-ws-thinking-stage" aria-label="工作区会话级思考网画布">
          <knowledgeDotCanvas.KnowledgeDotCanvas
            botId={detailCtrl.resolvedBotId}
            thinkingNodes={activeThinkingNodes}
            tools={tools}
            checks={activeThinkingChecks}
            activeSessionId={detailCtrl.selectedId}
            selectedDotId={selectedDotId}
            loading={loadingThinking}
            hasInspector={hasInspector}
            safeLeftInsetPx={0}
            onSelectDot={({ nodeId }) => setSelectedDotId(nodeId)}
            onRefresh={() => {
              refreshThinkingGraph({ silent: false });
              void antdMsg.success('已刷新思考网图谱');
            }}
            onNodeCreated={({ nodeId }) => {
              refreshThinkingGraph({ silent: true });
              setSelectedDotId(nodeId);
            }}
          />

          {hasInspector && (
            <thinkingNodeInspector.ThinkingNodeInspector
              botId={detailCtrl.resolvedBotId}
              node={selectedThinkingNode}
              virtualTool={selectedVirtualTool}
              activeSessionId={detailCtrl.selectedId}
              allThinkingNodes={activeThinkingNodes}
              allChecks={activeThinkingChecks}
              sessionNodes={props.workspaceNodes}
              locateLabel="回对话流"
              onClose={() => setSelectedDotId('')}
              onSelectDot={({ nodeId }) => setSelectedDotId(nodeId)}
              onSelectSession={({ sessionId }) => props.onSelectNode({ sessionId })}
              onLocateChat={({ sessionId }) => {
                setPaneView('chat');
                if (sessionId.length > 0 && sessionId !== detailCtrl.selectedId) {
                  props.onSelectNode({ sessionId });
                }
              }}
              onGraphMutated={() => refreshThinkingGraph({ silent: true })}
            />
          )}
        </div>
      )}

      {paneView === 'chat' && (
        <>
          <div ref={scrollContainerRef} className="jb-ws-chat-pane__stream" aria-label="多轮对话消息记录">
            {node !== undefined && (
              <div className="jb-ws-turns-inner">
                <turnListMod.WorkspaceChatTurnList
                  node={node}
                  turnItems={detailCtrl.turnItems}
                  optimisticTurns={detailCtrl.optimisticTurns}
                  loadingDetail={detailCtrl.loadingDetail}
                  detailError={detailCtrl.detailError}
                  isRunning={detailCtrl.isRunning}
                  botDisplayName={detailCtrl.botDisplayName}
                  displayModel={detailCtrl.displayModel}
                  displayThinkingEffort={detailCtrl.displayThinkingEffort}
                  onRetryLoadDetail={detailCtrl.retryLoadDetail}
                  onInspectLog={props.onInspectLog}
                  onStopSession={props.onStopSession}
                />
              </div>
            )}
          </div>

          <composerMod.WorkspaceSessionComposer
            workspaceId={props.workspaceId}
            selectedSessionId={detailCtrl.selectedId}
            resolvedBotId={detailCtrl.resolvedBotId}
            botDefaultModel={detailCtrl.botDefaultModel}
            displayModel={detailCtrl.displayModel}
            isArchived={detailCtrl.isArchived}
            baselineTranscriptLen={detailCtrl.baselineTranscriptLen}
            onAppendAccepted={detailCtrl.markAppendAccepted}
          />
        </>
      )}
    </main>
  );
}
