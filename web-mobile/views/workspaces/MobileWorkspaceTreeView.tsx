/**
 * 积木 AI 独立手机端工作区一级树形目录视图组件：
 * 1. 顶部提供可横向滑动工作区切换栏（优先 default）与「+ 新建」工作区按钮；
 * 2. 提供「+ 新对话」「📁 文件」、关键词搜索框与「显示已删除 (N)」开关；
 * 3. 树形缩进会话列表带垂直/折角连线、短标题、状态圆点与「后台/分叉/已删除」标签，
 *    点击行钻取进入二级对话，点击右侧 ⋯ 打开底部操作表（进对话/看轨迹/改名/分叉/删除恢复）；
 * 4. 挂载方：web-mobile/views/workspaces/MobileWorkspacesView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as mobileBottomSheet from '../../shared/MobileBottomSheet.tsx';
import * as jumpHelper from '../../stores/JumpHelper.ts';
import * as sessionLogStoreMod from '../../stores/SessionLogStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import type * as wsTypes from '../../types/WorkspaceTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as forkSheetMod from './MobileWorkspaceForkSheet.tsx';
import * as treeHelper from './WorkspaceTreeHelper.ts';

/** 手机端工作区一级目录属性契约。 */
export interface MobileWorkspaceTreeViewProps {
  /** 点击顶部「+ 新建」工作区按钮回调。 */
  readonly onOpenCreateWorkspace: () => void;
}

/** 会话状态对应中文标签与修饰后缀映射表。 */
const STATE_DOT_CLASS_MAP: Readonly<Record<types.SessionState, string>> = {
  running: 'is-running',
  done: 'is-done',
  stopped: 'is-stopped',
  failed: 'is-failed',
  idle: 'is-idle',
  archived: 'is-archived',
};

/**
 * 渲染手机端工作区一级树形目录视图。
 * 挂载方：web-mobile/views/workspaces/MobileWorkspacesView.tsx。
 * @param props 新建工作区回调。
 * @returns 工作区一级目录 JSX 元素。
 */
export function MobileWorkspaceTreeView(props: MobileWorkspaceTreeViewProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅工作区与会话树状态并管理本地快捷菜单/改名/分叉弹层
  //==========================================================
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const mapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);
  const loadingMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadingMap);
  const mapError = workspaceStoreMod.useWorkspaceStore((state) => state.mapError);
  const searchKeyword = workspaceStoreMod.useWorkspaceStore((state) => state.searchKeyword);
  const includeArchived = workspaceStoreMod.useWorkspaceStore((state) => state.includeArchived);
  const selectWorkspace = workspaceStoreMod.useWorkspaceStore((state) => state.selectWorkspace);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const enterSessionView = workspaceStoreMod.useWorkspaceStore((state) => state.enterSessionView);
  const enterNewSessionView = workspaceStoreMod.useWorkspaceStore((state) => state.enterNewSessionView);
  const openFilesDrawer = workspaceStoreMod.useWorkspaceStore((state) => state.openFilesDrawer);
  const setSearchKeyword = workspaceStoreMod.useWorkspaceStore((state) => state.setSearchKeyword);
  const setIncludeArchived = workspaceStoreMod.useWorkspaceStore((state) => state.setIncludeArchived);
  const patchSession = workspaceStoreMod.useWorkspaceStore((state) => state.patchSession);
  const openSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.openSessionLog);

  const [menuNode, setMenuNode] = react.useState<wsTypes.SessionMapNode | null>(null);
  const [renameTarget, setRenameTarget] = react.useState<wsTypes.SessionMapNode | null>(null);
  const [renameDraft, setRenameDraft] = react.useState<string>('');
  const [renameSaving, setRenameSaving] = react.useState<boolean>(false);
  const [forkTarget, setForkTarget] = react.useState<wsTypes.SessionMapNode | null>(null);
  const [busySessionId, setBusySessionId] = react.useState<string>('');

  const selectedWs = react.useMemo(() => {
    return workspaces.find((item) => item.id === selectedWorkspaceId);
  }, [workspaces, selectedWorkspaceId]);

  let defaultBotId = '';
  if (selectedWs !== undefined) {
    defaultBotId = selectedWs.defaultBotId;
  }

  let nodes: readonly wsTypes.SessionMapNode[] = [];
  let edges: readonly wsTypes.SessionMapEdge[] = [];
  let archivedCount = 0;
  if (mapSnapshot !== undefined && mapSnapshot.workspaceId === selectedWorkspaceId) {
    nodes = mapSnapshot.nodes;
    edges = mapSnapshot.edges;
    if (typeof mapSnapshot.archivedCount === 'number') {
      archivedCount = mapSnapshot.archivedCount;
    }
    if (typeof mapSnapshot.archivedCount !== 'number') {
      archivedCount = nodes.filter((n) => treeHelper.isNodeArchived(n)).length;
    }
  }

  const treeRows = react.useMemo(() => {
    return treeHelper.buildSessionTreeRows({
      nodes,
      edges,
      searchKeyword,
      includeArchived,
    });
  }, [nodes, edges, searchKeyword, includeArchived]);

  //==========================================================
  //  2. 处理重命名保存、归档删除与恢复操作
  //==========================================================
  const openRenameModal = (node: wsTypes.SessionMapNode): void => {
    const curTitle = formatUtils.getSessionDisplayTitle({
      title: node.title,
      promptPreview: node.promptPreview,
      fallback: `会话 #${node.id.slice(-4)}`,
    });
    setRenameDraft(curTitle);
    setRenameTarget(node);
    setMenuNode(null);
  };

  const handleConfirmRename = async (): Promise<void> => {
    if (renameTarget === null) return;

    const cleanTitle = renameDraft.trim();
    if (cleanTitle.length === 0) {
      void antdMsg.warning('会话标题不能为空');
      return;
    }
    setRenameSaving(true);
    try {
      await patchSession({ sessionId: renameTarget.id, title: cleanTitle });
      void antdMsg.success('已重命名会话');
      setRenameTarget(null);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '重命名失败' }));
    } finally {
      setRenameSaving(false);
    }
  };

  const handleToggleArchive = async (node: wsTypes.SessionMapNode, nextArchived: boolean): Promise<void> => {
    setMenuNode(null);
    setBusySessionId(node.id);
    try {
      await patchSession({ sessionId: node.id, archived: nextArchived });
      let tip = '已恢复会话';
      if (nextArchived) {
        tip = '已删除并归档该会话';
      }
      void antdMsg.success(tip);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新归档状态失败' }));
    } finally {
      setBusySessionId('');
    }
  };

  //==========================================================
  //  3. 渲染横向工作区栏、操作按钮、搜索/已删除开关与树形目录列表
  //==========================================================
  let archivedCountText = '';
  if (archivedCount > 0) {
    archivedCountText = ` (${String(archivedCount)})`;
  }

  let menuTitle = '';
  let menuSubtitle: string | undefined;
  if (menuNode !== null) {
    menuTitle = formatUtils.getSessionDisplayTitle({
      title: menuNode.title,
      promptPreview: menuNode.promptPreview,
      fallback: `会话 #${menuNode.id.slice(-4)}`,
    });
    menuSubtitle = `会话 #${menuNode.id.slice(-8)}`;
  }

  let emptyTreeHint = '该工作区暂无会话记录，点击上方「+ 新对话」立即开始。';
  if (searchKeyword.trim().length > 0) {
    emptyTreeHint = '未搜到匹配会话，可清空搜索词或开启「显示已删除」。';
  }

  let forkTitle = '';
  let forkBotGuess = '';
  let forkSessionId = '';
  if (forkTarget !== null) {
    forkSessionId = forkTarget.id;
    forkBotGuess = forkTarget.currentBotId || forkTarget.botId;
    forkTitle = formatUtils.getSessionDisplayTitle({
      title: forkTarget.title,
      promptPreview: forkTarget.promptPreview,
      fallback: `会话 #${forkTarget.id.slice(-4)}`,
    });
  }

  return (
    <section className="jb-m-ws-tree-view" aria-label="工作区树形会话目录">
      <div className="jb-m-ws-strip" role="tablist" aria-label="切换工作区">
        {workspaces.map((ws) => {
          const active = ws.id === selectedWorkspaceId;
          let pillClass = 'jb-m-ws-pill';
          if (active) {
            pillClass += ' is-active';
          }
          return (
            <button
              key={ws.id}
              type="button"
              className={pillClass}
              onClick={() => selectWorkspace({ workspaceId: ws.id })}
            >
              <span>{ws.name}</span>
              {ws.runningCount > 0 && (
                <span className="jb-m-ws-pill__run">{String(ws.runningCount)}</span>
              )}
            </button>
          );
        })}
        <button
          type="button"
          className="jb-m-ws-pill jb-m-ws-pill--add"
          onClick={props.onOpenCreateWorkspace}
        >
          <antdIcons.PlusOutlined />
          <span>新建</span>
        </button>
      </div>

      <div className="jb-m-ws-toolbar">
        <div className="jb-m-ws-toolbar__btns">
          <antd.Button
            type="primary"
            icon={<antdIcons.PlusOutlined />}
            className="jb-m-ws-new-btn"
            disabled={selectedWorkspaceId.length === 0}
            onClick={enterNewSessionView}
          >
            新对话
          </antd.Button>
          <antd.Button
            icon={<antdIcons.FolderOpenOutlined />}
            disabled={selectedWorkspaceId.length === 0}
            onClick={openFilesDrawer}
          >
            文件
          </antd.Button>
        </div>

        <div className="jb-m-ws-toolbar__search-row">
          <antd.Input
            allowClear
            prefix={<antdIcons.SearchOutlined />}
            placeholder="搜索标题、提示词或会话编号…"
            value={searchKeyword}
            onChange={(ev) => setSearchKeyword({ keyword: ev.target.value })}
          />
          <button
            type="button"
            className="jb-m-ws-arch-toggle"
            data-active={includeArchived}
            aria-pressed={includeArchived}
            onClick={() => setIncludeArchived({ includeArchived: !includeArchived })}
          >
            <span>显示已删除{archivedCountText}</span>
          </button>
        </div>
      </div>

      {mapError.length > 0 && (
        <div className="jb-m-alert-wrap">
          <antd.Alert
            type="error"
            showIcon
            message={mapError}
            action={
              <antd.Button
                size="small"
                onClick={() => void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: false })}
              >
                重试
              </antd.Button>
            }
          />
        </div>
      )}

      <div className="jb-m-ws-tree-list" role="tree" aria-label="工作区会话树列表">
        {loadingMap && treeRows.length === 0 && (
          <div className="jb-m-center-state">
            <antd.Spin size="small" />
            <span>正在加载工作区会话树…</span>
          </div>
        )}

        {!loadingMap && treeRows.length === 0 && mapError.length === 0 && (
          <div className="jb-m-ws-empty">
            <antdIcons.BranchesOutlined className="jb-m-ws-empty__icon" />
            <p className="jb-m-ws-empty__text">{emptyTreeHint}</p>
          </div>
        )}

        {treeRows.map((row) => {
          const { node } = row;
          const isArchived = treeHelper.isNodeArchived(node);
          const isFork = row.hasParent || node.forkFromSessionId !== null;
          const isWork = node.kind === 'work';
          const shortTitle = formatUtils.getSessionDisplayTitle({
            title: node.title,
            promptPreview: node.promptPreview,
            fallback: `会话 #${node.id.slice(-4)}`,
          });
          const dotTone = STATE_DOT_CLASS_MAP[node.state];
          const timeText = formatUtils.formatRelativeTimeLabel({
            timestamp: node.updatedAt || node.createdAt,
          });
          const compactModel = formatUtils.formatCompactModelName({ model: node.model });
          let rowClass = 'jb-m-ws-row';
          if (isArchived) {
            rowClass += ' is-archived';
          }
          if (busySessionId === node.id) {
            rowClass += ' is-busy';
          }

          return (
            <div
              key={node.id}
              className={rowClass}
              data-depth={row.depth}
              role="treeitem"
              aria-level={row.depth + 1}
            >
              {row.depth > 0 && (
                <div className="jb-m-ws-row__guides" aria-hidden="true">
                  {row.guideContinues.map((cont, gIdx) => {
                    let gClass = 'jb-m-ws-guide-slot';
                    if (cont) {
                      gClass += ' is-line';
                    }
                    return <span key={`${node.id}-g-${String(gIdx)}`} className={gClass} />;
                  })}
                  <span
                    className="jb-m-ws-guide-elbow"
                    data-last={row.isLastChild}
                  />
                </div>
              )}

              <button
                type="button"
                className="jb-m-ws-row__main"
                onClick={() => enterSessionView({ sessionId: node.id })}
              >
                <div className="jb-m-ws-row__top">
                  <span className={`jb-m-ws-dot ${dotTone}`} aria-hidden="true" />
                  <span className="jb-m-ws-row__title">{shortTitle}</span>
                </div>
                <div className="jb-m-ws-row__meta">
                  {isWork && <antd.Tag color="purple" className="jb-tag-tight">后台</antd.Tag>}
                  {isFork && <antd.Tag color="cyan" className="jb-tag-tight">分叉</antd.Tag>}
                  {isArchived && <antd.Tag className="jb-tag-tight">已删除</antd.Tag>}
                  <span>{compactModel}</span>
                  <span>·</span>
                  <span>{timeText}</span>
                  {node.steps > 0 && (
                    <>
                      <span>·</span>
                      <span>{String(node.steps)} 步</span>
                    </>
                  )}
                </div>
              </button>

              <button
                type="button"
                className="jb-m-ws-row__more"
                aria-label={`操作会话 ${shortTitle}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  setMenuNode(node);
                }}
              >
                <antdIcons.MoreOutlined />
              </button>
            </div>
          );
        })}
      </div>

      <mobileBottomSheet.MobileBottomSheet
        open={menuNode !== null}
        title={menuTitle}
        subtitle={menuSubtitle}
        onClose={() => setMenuNode(null)}
      >
        {menuNode !== null && (
          <div className="jb-m-action-sheet">
            <button
              type="button"
              className="jb-m-action-sheet__btn is-primary"
              onClick={() => {
                const targetId = menuNode.id;
                setMenuNode(null);
                enterSessionView({ sessionId: targetId });
              }}
            >
              <antdIcons.MessageOutlined />
              <span>进入对话</span>
            </button>

            <button
              type="button"
              className="jb-m-action-sheet__btn"
              onClick={() => {
                const target = menuNode;
                setMenuNode(null);
                jumpHelper.jumpToWorkspaceSessionTrace({
                  sessionId: target.id,
                  workspaceId: selectedWorkspaceId,
                  botId: target.botId,
                  model: target.model,
                  isRunning: target.state === 'running',
                  openTrace: false,
                });
                void openSessionLog({
                  sessionId: target.id,
                  viewMode: 'timeline',
                  model: target.model,
                  isRunning: target.state === 'running',
                });
              }}
            >
              <antdIcons.BranchesOutlined />
              <span>查看 5 层树形轨迹</span>
            </button>

            <button
              type="button"
              className="jb-m-action-sheet__btn"
              onClick={() => openRenameModal(menuNode)}
            >
              <antdIcons.EditOutlined />
              <span>重命名会话</span>
            </button>

            {!treeHelper.isNodeArchived(menuNode) && (
              <button
                type="button"
                className="jb-m-action-sheet__btn"
                onClick={() => {
                  const target = menuNode;
                  setMenuNode(null);
                  setForkTarget(target);
                }}
              >
                <antdIcons.ForkOutlined />
                <span>从此节点分叉</span>
              </button>
            )}

            {!treeHelper.isNodeArchived(menuNode) && (
              <button
                type="button"
                className="jb-m-action-sheet__btn is-danger"
                onClick={() => void handleToggleArchive(menuNode, true)}
              >
                <antdIcons.DeleteOutlined />
                <span>删除（移入已删除）</span>
              </button>
            )}

            {treeHelper.isNodeArchived(menuNode) && (
              <button
                type="button"
                className="jb-m-action-sheet__btn is-primary"
                onClick={() => void handleToggleArchive(menuNode, false)}
              >
                <antdIcons.UndoOutlined />
                <span>恢复会话</span>
              </button>
            )}
          </div>
        )}
      </mobileBottomSheet.MobileBottomSheet>

      <antd.Modal
        title="重命名会话"
        open={renameTarget !== null}
        onCancel={() => setRenameTarget(null)}
        confirmLoading={renameSaving}
        okText="保存标题"
        cancelText="取消"
        width="90vw"
        onOk={() => void handleConfirmRename()}
      >
        <div className="jb-m-modal-form">
          <antd.Input
            value={renameDraft}
            maxLength={80}
            placeholder="输入简短清晰的会话标题…"
            onChange={(ev) => setRenameDraft(ev.target.value)}
          />
        </div>
      </antd.Modal>

      <forkSheetMod.MobileWorkspaceForkSheet
        open={forkTarget !== null}
        workspaceId={selectedWorkspaceId}
        defaultBotId={defaultBotId}
        sourceSessionId={forkSessionId}
        sourceTitle={forkTitle}
        defaultBotGuess={forkBotGuess}
        onClose={() => setForkTarget(null)}
      />
    </section>
  );
}
