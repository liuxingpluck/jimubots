/**
 * 积木 AI 思考网与知识节点右侧全尺寸 Markdown 检查编辑面板（ThinkingNodeInspector）：
 * 1. 默认宽度 540px（400~min(860, 56vw) 可拖拽调宽），以 Markdown 交接正文为绝对主角（占 ~80% 可视高度）；
 * 2. 紧凑双行顶栏直接提供节点类别下拉、行内标题直改、保存状态微提示、删除关闭与 #标签 增删；
 * 3. 主体核心区按 activeNode.id 隔离撤销栈直接嵌入 RichTextEditor（1.2s 自动保存 + 失焦保存 + Ctrl+Enter 立即保存）；
 * 4. 双链关联、本轮命中备注与历史版本全部下沉至底部默认折叠次级栏（ThinkingInspectorFooter）。
 * 挂载方：web/plugins/session-map/SessionMapPane.tsx、web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as richTextEditor from '../../shared/RichTextEditor.tsx';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as footerMod from './ThinkingInspectorFooter.tsx';
import * as parts from './ThinkingNodeInspectorParts.tsx';
import * as stateHook from './useThinkingNodeInspectorState.ts';

/** 思考网节点检查面板专用持久化宽度键名。 */
const THINKING_INSPECTOR_STORAGE_KEY = 'jb:layout:thinking-inspector-width';

/** 思考网节点检查面板默认宽度（像素）。 */
const THINKING_INSPECTOR_DEFAULT_WIDTH = 540;

/** 思考网节点检查面板最小宽度（像素）。 */
const THINKING_INSPECTOR_MIN_WIDTH = 400;

/** 思考网节点检查面板最大绝对宽度（像素）。 */
const THINKING_INSPECTOR_MAX_WIDTH = 860;

/** 思考网节点检查面板最大视口宽度占比。 */
const THINKING_INSPECTOR_MAX_VIEWPORT_RATIO = 0.56;

/** 知识节点右侧检查面板属性契约。 */
export interface ThinkingNodeInspectorProps {
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 当前选中的正式知识节点。 */
  readonly node: mapTypes.ThinkingNodeItem | undefined;
  /** 当前选中的未建档虚拟工具。 */
  readonly virtualTool: types.ToolCatalogEntry | undefined;
  /** 当前选中的 20 位会话 ID。 */
  readonly activeSessionId: string;
  /** 同机器人全部正式知识节点。 */
  readonly allThinkingNodes: readonly mapTypes.ThinkingNodeItem[];
  /** 同机器人全部用法与约束台账。 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  /** 同机器人或工作区全部会话节点。 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];
  /** 跳回对话流按钮文案（默认「看对话」）。 */
  readonly locateLabel?: string;
  /** 关闭右侧面板回调。 */
  readonly onClose: () => void;
  /** 选中另一知识圆点回调。 */
  readonly onSelectDot: (input: {
    /** 目标知识节点 ID。 */
    readonly nodeId: string;
  }) => void;
  /** 切换高亮会话回调。 */
  readonly onSelectSession: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 跳往对话流定位回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 增删改登记成功刷新回调。 */
  readonly onGraphMutated: () => void;
}

/**
 * 渲染思考网右侧以 Markdown 交接正文为主角的全尺寸编辑与演进检查面板。
 * 挂载方：web/plugins/session-map/SessionMapPane.tsx、web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param props 选中节点/虚工具、当前会话、全量图谱与交互回调。
 * @returns 检查面板 JSX 元素或空。
 */
export function ThinkingNodeInspector(props: ThinkingNodeInspectorProps): react.JSX.Element | null {
  const node = props.node;
  const virtualTool = props.virtualTool;

  let activeId = '';
  if (node !== undefined) { activeId = node.id; }
  if (node === undefined && virtualTool !== undefined) { activeId = `vtool::${virtualTool.name}`; }

  // ==================== 1. 初始化面板拖拽改宽与状态编排 Hook ====================
  const asideRef = react.useRef<HTMLElement | null>(null);
  const inspectorResize = paneResize.usePaneResize({
    storageKey: THINKING_INSPECTOR_STORAGE_KEY,
    defaultWidth: THINKING_INSPECTOR_DEFAULT_WIDTH,
    minWidth: THINKING_INSPECTOR_MIN_WIDTH,
    getMaxWidth: () =>
      Math.min(THINKING_INSPECTOR_MAX_WIDTH, Math.floor(window.innerWidth * THINKING_INSPECTOR_MAX_VIEWPORT_RATIO)),
    edge: 'left',
  });

  const ctrl = stateHook.useThinkingNodeInspectorState({
    botId: props.botId,
    node,
    virtualTool,
    activeId,
    activeSessionId: props.activeSessionId,
    allThinkingNodes: props.allThinkingNodes,
    allChecks: props.allChecks,
    sessionNodes: props.sessionNodes,
    onSelectDot: props.onSelectDot,
    onGraphMutated: props.onGraphMutated,
  });

  react.useEffect(() => {
    if (activeId.length === 0 || asideRef.current === null) return undefined;

    const parentEl = asideRef.current.parentElement;
    if (parentEl === null) return undefined;

    parentEl.style.setProperty('--jb-smap-inspector-w', `${String(inspectorResize.width)}px`);
    return () => { parentEl.style.removeProperty('--jb-smap-inspector-w'); };
  }, [activeId, inspectorResize.width]);

  if (node === undefined && virtualTool === undefined) return null;

  let locateBtnText = '看对话';
  if (props.locateLabel !== undefined && props.locateLabel.trim().length > 0) {
    locateBtnText = props.locateLabel.trim();
  }
  const hasExplicitBackLabel = props.locateLabel !== undefined && props.locateLabel.trim().length > 0;

  const resizeHandle = (
    <div
      className="jb-resize-handle jb-resize-handle--left"
      data-dragging={inspectorResize.isResizing}
      onPointerDown={inspectorResize.handlePointerDown}
      onDoubleClick={inspectorResize.handleResetWidth}
    />
  );

  // ==================== 2. 未建档虚工具分支：展示本轮调用明细与一键转存正式节点 ====================
  if (node === undefined && virtualTool !== undefined) {
    const virtualChecks = parts.filterAndSortToolChecks({
      allChecks: props.allChecks,
      activeSessionId: props.activeSessionId,
      nodeId: `vtool::${virtualTool.name}`,
      toolName: virtualTool.name,
    });
    return (
      <parts.VirtualToolInspectorPane
        asideRef={asideRef}
        width={inspectorResize.width}
        resizeHandle={resizeHandle}
        virtualTool={virtualTool}
        activeSessionId={props.activeSessionId}
        checks={virtualChecks}
        locateBtnText={locateBtnText}
        showBackButton={hasExplicitBackLabel}
        submitting={ctrl.submitting}
        onClose={props.onClose}
        onLocateChat={props.onLocateChat}
        onPromote={ctrl.handlePromoteVirtualTool}
      />
    );
  }

  // ==================== 3. 正式节点：紧凑双行顶栏 + 全尺寸 Markdown 编辑主角 + 折叠底栏 ====================
  const activeNode = node as mapTypes.ThinkingNodeItem;
  let saveStateLabel = '已自动保存';
  let saveStateClass = 'jb-know-save-pill';
  if (ctrl.savingBody) {
    saveStateLabel = '保存中…';
    saveStateClass = 'jb-know-save-pill is-saving';
  }
  if (!ctrl.savingBody && ctrl.hasUnsavedBody) {
    saveStateLabel = '待保存';
    saveStateClass = 'jb-know-save-pill is-dirty';
  }

  return (
    <aside
      ref={asideRef}
      className="jb-smap-inspector jb-tg-inspector"
      style={{ width: `${String(inspectorResize.width)}px` }}
      aria-label="思考网节点详情与 Markdown 交接正文编辑面板"
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      {resizeHandle}
      <header className="jb-smap-inspector__head jb-tg-inspector__head">
        <div className="jb-tg-inspector__head-row">
          <antd.Select
            size="small"
            className="jb-tg-inspector__type-select"
            value={activeNode.nodeType}
            options={parts.NODE_TYPE_OPTIONS}
            disabled={ctrl.mutatingMeta}
            onChange={(val) => {
              if (val !== activeNode.nodeType) {
                void ctrl.handleUpdateField({ nodeType: val, mandatory: val === 'constraint' });
              }
            }}
          />
          <antd.Input
            size="small"
            className="jb-tg-inspector__title-input"
            value={ctrl.titleDraft}
            maxLength={60}
            placeholder="节点标题…"
            aria-label="思考节点标题"
            onChange={(ev) => ctrl.setTitleDraft(ev.target.value)}
            onBlur={() => void ctrl.handleCommitTitle()}
            onPressEnter={(ev) => ev.currentTarget.blur()}
          />
          <span className={saveStateClass}>{saveStateLabel}</span>
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.SaveOutlined />}
            loading={ctrl.savingBody}
            disabled={!ctrl.hasUnsavedBody}
            onClick={() => void ctrl.commitSummaryDraft({ showToast: true })}
          >
            保存
          </antd.Button>
          <span className="jb-tg-inspector__head-actions">
            <antd.Popconfirm title="确认删除此知识节点？" onConfirm={() => void ctrl.handleDeleteNode()}>
              <antd.Button type="text" size="small" danger icon={<antdIcons.DeleteOutlined />} aria-label="删除节点" />
            </antd.Popconfirm>
            <antd.Button
              type="text"
              size="small"
              icon={<antdIcons.CloseOutlined />}
              aria-label="关闭检查面板"
              onClick={props.onClose}
            />
          </span>
        </div>

        <div className="jb-tg-inspector__tags-bar">
          <antdIcons.TagOutlined className="jb-tg-inspector__tag-icon" />
          {activeNode.tags.map((tag) => (
            <antd.Tag
              key={tag}
              color="blue"
              closable
              className="jb-tag-tight"
              onClose={(ev) => {
                ev.preventDefault();
                void ctrl.handleUpdateField({ tags: activeNode.tags.filter((t) => t !== tag) });
              }}
            >
              #{tag}
            </antd.Tag>
          ))}
          <antd.Input
            size="small"
            className="jb-tg-inspector__tag-input"
            value={ctrl.tagDraft}
            placeholder="+ 标签回车…"
            aria-label="新增知识标签"
            onChange={(ev) => ctrl.setTagDraft(ev.target.value)}
            onPressEnter={() => void ctrl.handleAddTag()}
          />
          {activeNode.toolName.length > 0 && (
            <antd.Tag color="orange" className="jb-tag-tight">工具：{activeNode.toolName}</antd.Tag>
          )}
        </div>
      </header>

      <div className="jb-tg-inspector__main">
        {activeNode.nodeType === 'tool' && ctrl.toolInvocations.length > 0 && (
          <parts.ToolInvocationSection
            checks={ctrl.toolInvocations}
            activeSessionId={props.activeSessionId}
            linkedInSession={
              props.activeSessionId.length > 0 && activeNode.sessionIds.includes(props.activeSessionId)
            }
            compact
          />
        )}

        <div className="jb-tg-inspector__editor-wrap">
          <richTextEditor.RichTextEditor
            key={activeNode.id}
            value={ctrl.summaryDraft}
            placeholder="沉淀 Markdown 交接正文、约束规则或工具手册（支持粘贴截图/拖入附件，停手 1.2s 自动保存，Ctrl+Enter 立即保存）…"
            ariaLabel="思考网节点 Markdown 交接正文编辑器"
            minHeightPx={280}
            onChange={ctrl.handleSummaryChange}
            onBlur={ctrl.handleSummaryBlur}
            onSubmitShortcut={() => void ctrl.commitSummaryDraft({ showToast: true })}
          />
        </div>
      </div>

      <footerMod.ThinkingInspectorFooter
        activeTab={ctrl.activeTab}
        onChangeTab={ctrl.setActiveTab}
        activeSessionId={props.activeSessionId}
        activeSessionText={ctrl.activeSessionText}
        locateBtnText={locateBtnText}
        showFooterBackBtn={hasExplicitBackLabel}
        linkedNodes={ctrl.linkedNodes}
        linkableOptions={ctrl.linkableOptions}
        nodeChecks={ctrl.nodeChecks}
        sortedRevisions={ctrl.sortedRevisions}
        submitting={ctrl.submitting}
        onSelectDot={props.onSelectDot}
        onSelectSession={props.onSelectSession}
        onLocateChat={props.onLocateChat}
        onAddLink={ctrl.handleAddLink}
        onRemoveLink={ctrl.handleRemoveLink}
        onRegisterCheck={ctrl.handleRegisterCheck}
      />
    </aside>
  );
}
