/**
 * 积木 AI 左侧工作区列表与全局跨工作区树形会话目录组件（WorkspaceSidebar）：
 * 1. 顶栏提供「工作区 (N)」标题 + 新建工作区与全量刷新图标按钮；
 * 2. 紧贴顶栏下方提供全局统一搜索框（「搜索全部工作区对话标题或编号…」）与「显示已删除 (总计 N)」复选框；
 * 3. 支持同时展开多个工作区（expandedIds），默认展开当前工作区，并在全局搜索或开启显示已删除时自动展开所有命中工作区；
 * 4. 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as wsTypes from '../../types/WorkspaceTypes.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as sessionTreeMod from './WorkspaceSessionTree.tsx';
import * as treeHelper from './WorkspaceTreeHelper.ts';

/** 工作区 ID 安全校验正则（与后端保持一致）。 */
const SAFE_WS_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;

/** Windows 系统保留设备名拦截正则。 */
const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

/** 左侧工作区栏组件属性契约。 */
export interface WorkspaceSidebarProps {
  /** 点击树行「分叉」快捷按钮回调（选中会话并通知右侧展开分叉框）。 */
  readonly onForkNode: (input: { readonly sessionId: string }) => void;
  /** 选中会话或触发新建后可选回调（如移动端收起抽屉）。 */
  readonly onAfterSelect?: () => void;
}

/**
 * 解析指定工作区在缓存映射中的最新会话快照（优先读 mapsByWorkspaceId，回退当前 mapSnapshot）。
 * @param input 工作区 ID、全量映射字典、当前选中 ID 与兼容单快照。
 * @returns 匹配的会话快照，未加载时返回 undefined。
 */
function resolveWorkspaceMapSnapshot(input: {
  readonly workspaceId: string;
  readonly mapsByWorkspaceId: Readonly<Record<string, wsTypes.WorkspaceSessionMapSnapshot>>;
  readonly selectedWorkspaceId: string;
  readonly mapSnapshot: wsTypes.WorkspaceSessionMapSnapshot | undefined;
}): wsTypes.WorkspaceSessionMapSnapshot | undefined {
  const fromMap = input.mapsByWorkspaceId[input.workspaceId];
  if (fromMap !== undefined) return fromMap;

  const isCurrent = input.workspaceId === input.selectedWorkspaceId && input.mapSnapshot !== undefined;
  if (isCurrent && input.mapSnapshot.workspaceId === input.workspaceId) return input.mapSnapshot;

  return undefined;
}

/**
 * 渲染左侧支持全局跨区批量检索、多工作区同时展开与行级操作的侧边栏及新建工作区弹窗。
 * 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 * @param props 侧栏分叉跳转与移动端收起回调属性。
 * @returns 工作区侧栏 JSX 元素。
 */
export function WorkspaceSidebar(props: WorkspaceSidebarProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅工作区/全局会话字典 Store 并维护多工作区展开状态
  //==========================================================
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const loadingWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadingWorkspaces);
  const mapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);
  const mapsByWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.mapsByWorkspaceId);
  const loadingMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadingMap);
  const mapError = workspaceStoreMod.useWorkspaceStore((state) => state.mapError);
  const selectedNodeId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedNodeId);
  const searchKeyword = workspaceStoreMod.useWorkspaceStore((state) => state.searchKeyword);
  const includeArchived = workspaceStoreMod.useWorkspaceStore((state) => state.includeArchived);

  const selectWorkspace = workspaceStoreMod.useWorkspaceStore((state) => state.selectWorkspace);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);
  const loadAllWorkspaceMaps = workspaceStoreMod.useWorkspaceStore((state) => state.loadAllWorkspaceMaps);
  const createWorkspace = workspaceStoreMod.useWorkspaceStore((state) => state.createWorkspace);
  const openFilesDrawer = workspaceStoreMod.useWorkspaceStore((state) => state.openFilesDrawer);
  const selectNode = workspaceStoreMod.useWorkspaceStore((state) => state.selectNode);
  const setSearchKeyword = workspaceStoreMod.useWorkspaceStore((state) => state.setSearchKeyword);
  const setIncludeArchived = workspaceStoreMod.useWorkspaceStore((state) => state.setIncludeArchived);
  const patchSession = workspaceStoreMod.useWorkspaceStore((state) => state.patchSession);

  /** 支持同时展开多个工作区折叠面板的映射表（默认展开当前选中工作区）。 */
  const [expandedIds, setExpandedIds] = react.useState<Readonly<Record<string, boolean>>>(() => {
    if (selectedWorkspaceId.length > 0) return { [selectedWorkspaceId]: true };

    return {};
  });
  /** 新建工作区弹窗是否展开。 */
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  /** 新建工作区唯一 ID 输入草稿。 */
  const [draftId, setDraftId] = react.useState<string>('');
  /** 新建工作区显示名称输入草稿。 */
  const [draftName, setDraftName] = react.useState<string>('');
  /** 新建工作区描述说明输入草稿。 */
  const [draftDesc, setDraftDesc] = react.useState<string>('');
  /** 新建工作区默认执行机器人 ID 草稿。 */
  const [draftBotId, setDraftBotId] = react.useState<string>('');
  /** 新建工作区请求是否提交中。 */
  const [creating, setCreating] = react.useState<boolean>(false);
  /** 表单校验或接口失败的中文错误提示。 */
  const [createErr, setCreateErr] = react.useState<string>('');
  /** 同步防重入提交互斥引用。 */
  const createLockRef = react.useRef<boolean>(false);
  /** 记录上一次自动展开对应的搜索词，允许用户在搜索结果内手动收起某个工作区。 */
  const autoSearchKeyRef = react.useRef<string>('');
  /** 当前搜索词下已完成自动展开的工作区 ID 集合。 */
  const autoSearchExpandedRef = react.useRef<Set<string>>(new Set());
  /** 上一次自动展开对应的 includeArchived 开关状态。 */
  const autoArchivedPrevRef = react.useRef<boolean>(false);
  /** 开启显示已删除后已完成自动展开的工作区 ID 集合。 */
  const autoArchivedExpandedRef = react.useRef<Set<string>>(new Set());

  react.useEffect(() => {
    if (selectedWorkspaceId.length === 0) return;

    setExpandedIds((prev) => {
      if (prev[selectedWorkspaceId] === true) return prev;

      return { ...prev, [selectedWorkspaceId]: true };
    });
  }, [selectedWorkspaceId]);

  react.useEffect(() => {
    const cleanKw = searchKeyword.trim();
    if (autoSearchKeyRef.current !== cleanKw) {
      autoSearchKeyRef.current = cleanKw;
      autoSearchExpandedRef.current.clear();
    }
    if (autoArchivedPrevRef.current !== includeArchived) {
      autoArchivedPrevRef.current = includeArchived;
      autoArchivedExpandedRef.current.clear();
    }
    if (cleanKw.length === 0 && !includeArchived) return;

    const toExpand: string[] = [];
    for (const ws of workspaces) {
      const snap = resolveWorkspaceMapSnapshot({
        workspaceId: ws.id,
        mapsByWorkspaceId,
        selectedWorkspaceId,
        mapSnapshot,
      });
      if (snap === undefined) {
        continue;
      }
      if (cleanKw.length > 0 && !autoSearchExpandedRef.current.has(ws.id)) {
        const matched = treeHelper.buildSessionTreeRows({
          nodes: snap.nodes,
          edges: snap.edges,
          searchKeyword: cleanKw,
          includeArchived,
        });
        if (matched.length > 0) {
          autoSearchExpandedRef.current.add(ws.id);
          toExpand.push(ws.id);
        }
      }
      if (includeArchived && !autoArchivedExpandedRef.current.has(ws.id)) {
        const hasArchivedCount = typeof snap.archivedCount === 'number' && snap.archivedCount > 0;
        const hasArchivedNode = snap.nodes.some((n) => treeHelper.isNodeArchived(n));
        if (hasArchivedCount || hasArchivedNode) {
          autoArchivedExpandedRef.current.add(ws.id);
          toExpand.push(ws.id);
        }
      }
    }
    if (toExpand.length === 0) return;

    setExpandedIds((prev) => {
      let changed = false;
      const next: Record<string, boolean> = { ...prev };
      for (const id of toExpand) {
        if (next[id] !== true) {
          next[id] = true;
          changed = true;
        }
      }
      if (!changed) return prev;

      return next;
    });
  }, [searchKeyword, includeArchived, workspaces, mapsByWorkspaceId, selectedWorkspaceId, mapSnapshot]);

  const botOptions = react.useMemo(() => {
    return botAttrUtils.buildBotSelectOptions({
      bots,
      defaultOptionLabel: '跟随系统默认 Bot',
    });
  }, [bots]);

  /** 汇总全部工作区的已归档/已删除会话总数。 */
  let totalArchivedCount = 0;
  let hasArchivedStats = false;
  for (const ws of workspaces) {
    const snap = resolveWorkspaceMapSnapshot({
      workspaceId: ws.id,
      mapsByWorkspaceId,
      selectedWorkspaceId,
      mapSnapshot,
    });
    if (snap !== undefined && typeof snap.archivedCount === 'number' && snap.archivedCount >= 0) {
      totalArchivedCount += snap.archivedCount;
      hasArchivedStats = true;
    }
  }
  let archivedCountLabel = '';
  if (hasArchivedStats) {
    archivedCountLabel = ` (总计 ${String(totalArchivedCount)})`;
  }

  //==========================================================
  //  2. 处理全量刷新、多工作区展开折叠、快捷动作与会话改名/归档恢复
  //==========================================================
  /** 刷新全部工作区摘要与全工作区树形会话目录。 */
  const handleRefreshAll = (): void => {
    void loadWorkspaces({ silent: false }).then(() => {
      void loadAllWorkspaceMaps({ silent: false });
    });
  };

  /** 独立切换指定工作区折叠/展开状态（不影响当前激活工作区）。 */
  const handleToggleExpandOnly = (wsId: string): void => {
    setExpandedIds((prev) => ({
      ...prev,
      [wsId]: prev[wsId] !== true,
    }));
  };

  /** 点击工作区标题行：未选中则切入并确保展开，已选中则切换展开/收起。 */
  const handleToggleWorkspaceRow = (wsId: string): void => {
    if (wsId !== selectedWorkspaceId) {
      setExpandedIds((prev) => ({ ...prev, [wsId]: true }));
      selectWorkspace({ workspaceId: wsId });
      return;
    }
    handleToggleExpandOnly(wsId);
  };

  /** 点击工作区行上的「+ 新对话」：切入并展开该工作区，清空选中节点进入右侧新对话态。 */
  const handleQuickNewChat = (wsId: string): void => {
    setExpandedIds((prev) => ({ ...prev, [wsId]: true }));
    if (wsId !== selectedWorkspaceId) {
      selectWorkspace({ workspaceId: wsId });
    }
    if (wsId === selectedWorkspaceId) {
      selectNode({ sessionId: '' });
    }
    if (props.onAfterSelect !== undefined) {
      props.onAfterSelect();
    }
  };

  /** 点击工作区行上的「工作区文件」图标：切入该工作区并打开文件抽屉。 */
  const handleQuickFiles = (wsId: string): void => {
    if (wsId !== selectedWorkspaceId) {
      selectWorkspace({ workspaceId: wsId });
    }
    openFilesDrawer();
    if (props.onAfterSelect !== undefined) {
      props.onAfterSelect();
    }
  };

  /** 树行重命名保存处理器。 */
  const handleRenameSession = async (input: { readonly sessionId: string; readonly title: string }): Promise<void> => {
    try {
      await patchSession({ sessionId: input.sessionId, title: input.title });
      void antdMsg.success('已更新会话标题');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '重命名失败' }));
    }
  };

  /** 树行归档删除或恢复处理器。 */
  const handleArchiveSession = async (input: {
    readonly sessionId: string;
    readonly archived: boolean;
  }): Promise<void> => {
    try {
      await patchSession({ sessionId: input.sessionId, archived: input.archived });
      let tipText = '已恢复会话';
      if (input.archived) {
        tipText = '已归档隐藏，可在「显示已删除」中恢复';
      }
      void antdMsg.success(tipText);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新会话状态失败' }));
    }
  };

  /** 重置草稿并打开新建工作区弹窗。 */
  const handleOpenCreate = (): void => {
    setDraftId('');
    setDraftName('');
    setDraftDesc('');
    setDraftBotId('');
    setCreateErr('');
    setCreateOpen(true);
  };

  /** 校验工作区 ID 安全性并提交新建工作区请求。 */
  const handleCreateSubmit = async (): Promise<void> => {
    const cleanId = draftId.trim();
    if (!SAFE_WS_ID_RE.test(cleanId) || RESERVED_DEVICE_RE.test(cleanId)) {
      setCreateErr('工作区 ID 仅允许 1~48 位字母、数字、下划线或短横线，且禁止系统保留设备名');
      return;
    }
    if (createLockRef.current || creating) return;

    createLockRef.current = true;
    setCreating(true);
    setCreateErr('');
    try {
      const created = await createWorkspace({
        id: cleanId,
        name: draftName.trim(),
        description: draftDesc.trim(),
        defaultBotId: draftBotId.trim(),
      });
      setCreateOpen(false);
      void antdMsg.success(`已创建工作区「${created.name}」`);
      if (props.onAfterSelect !== undefined) {
        props.onAfterSelect();
      }
    } catch (err: unknown) {
      setCreateErr(errorUtils.extractErrorMessage({ err, fallback: '创建工作区失败' }));
    } finally {
      createLockRef.current = false;
      setCreating(false);
    }
  };

  //==========================================================
  //  3. 渲染顶栏、全局统一搜索/已删除过滤栏、工作区目录组与新建弹窗
  //==========================================================
  return (
    <section className="jb-sidebar__bots jb-ws-sidebar" aria-label="工作区与树形会话目录">
      <div className="jb-section-head">
        <span className="jb-section-head__title">
          <antdIcons.FolderOpenOutlined />
          <span>工作区 ({String(workspaces.length)})</span>
        </span>
        <span className="jb-section-head__actions">
          <antd.Tooltip title="新建工作区">
            <antd.Button
              type="text"
              size="small"
              icon={<antdIcons.PlusOutlined />}
              aria-label="新建工作区"
              onClick={handleOpenCreate}
            />
          </antd.Tooltip>
          <antd.Tooltip title="刷新工作区与会话目录">
            <antd.Button
              type="text"
              size="small"
              loading={loadingWorkspaces || loadingMap}
              icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新工作区与会话目录"
              onClick={handleRefreshAll}
            />
          </antd.Tooltip>
        </span>
      </div>

      <div className="jb-ws-sidebar__filter">
        <antd.Input
          size="small"
          allowClear
          className="jb-ws-sidebar__search"
          prefix={<antdIcons.SearchOutlined />}
          placeholder="搜索全部工作区对话标题或编号…"
          value={searchKeyword}
          onChange={(ev) => setSearchKeyword({ keyword: ev.target.value })}
        />
        <label className="jb-ws-sidebar__arch-toggle">
          <antd.Checkbox
            checked={includeArchived}
            onChange={(ev) => setIncludeArchived({ includeArchived: ev.target.checked })}
          >
            <span>显示已删除{archivedCountLabel}</span>
          </antd.Checkbox>
        </label>
      </div>

      <div className="jb-scroll-list jb-ws-groups" role="list" aria-label="工作区目录列表">
        {workspaces.length === 0 && (
          <div className="jb-empty-hint">
            {loadingWorkspaces && '正在加载工作区列表…'}
            {!loadingWorkspaces && '暂无工作区，点击右上角 + 创建'}
          </div>
        )}

        {workspaces.map((ws) => {
          const isSelected = ws.id === selectedWorkspaceId;
          const isExpanded = expandedIds[ws.id] === true;
          const wsSnap = resolveWorkspaceMapSnapshot({
            workspaceId: ws.id,
            mapsByWorkspaceId,
            selectedWorkspaceId,
            mapSnapshot,
          });
          let wsNodes: readonly mapTypes.SessionMapNode[] = [];
          let wsEdges: readonly mapTypes.SessionMapEdge[] = [];
          let activeRunning = ws.runningCount;
          if (wsSnap !== undefined) {
            wsNodes = wsSnap.nodes;
            wsEdges = wsSnap.edges;
            activeRunning = wsSnap.nodes.filter((n) => n.state === 'running').length;
          }

          const initialChar = ws.name.trim().slice(0, 1);
          let avatarChar = '工';
          if (initialChar.length > 0) {
            avatarChar = initialChar;
          }

          let dirLabel = ws.id;
          if (ws.rootRelPath.trim().length > 0) {
            dirLabel = `workspaces/${ws.rootRelPath.trim()}`;
          }

          let activeNodeForTree = '';
          if (isSelected) {
            activeNodeForTree = selectedNodeId;
          }
          let treeError = '';
          if (isSelected) {
            treeError = mapError;
          }

          return (
            <div
              key={ws.id}
              role="listitem"
              className="jb-ws-group"
              data-active={isSelected}
              data-expanded={isExpanded}
            >
              <div className="jb-ws-group__head">
                <button
                  type="button"
                  className="jb-ws-group__chevron-btn"
                  aria-expanded={isExpanded}
                  aria-label={`展开或收起 ${ws.name}`}
                  onClick={() => handleToggleExpandOnly(ws.id)}
                >
                  {isExpanded && <antdIcons.DownOutlined />}
                  {!isExpanded && <antdIcons.RightOutlined />}
                </button>
                <button
                  type="button"
                  className="jb-ws-group__trigger"
                  title={`${ws.name} (${ws.id}) · ${dirLabel}`}
                  onClick={() => handleToggleWorkspaceRow(ws.id)}
                >
                  <span className="jb-ws-group__avatar" aria-hidden="true">
                    {avatarChar}
                  </span>
                  <span className="jb-ws-group__name">{ws.name}</span>
                </button>

                <span className="jb-ws-group__right">
                  {activeRunning > 0 && (
                    <span className="jb-ws-badge jb-ws-badge--run" title={`运行中 ${String(activeRunning)} 个会话`}>
                      <span className="jb-smap-badge__pulse" aria-hidden="true" />
                      <span>{String(activeRunning)}</span>
                    </span>
                  )}
                  <span className="jb-ws-group__count" title={`会话数：${String(ws.sessionCount)}`}>
                    {String(ws.sessionCount)}
                  </span>
                  <span className="jb-ws-group__quick">
                    <antd.Tooltip title="新建对话">
                      <button
                        type="button"
                        className="jb-ws-group__icon-btn"
                        aria-label={`在 ${ws.name} 发起新对话`}
                        onClick={(ev) => { ev.stopPropagation(); handleQuickNewChat(ws.id); }}
                      >
                        <antdIcons.PlusOutlined />
                      </button>
                    </antd.Tooltip>
                    <antd.Tooltip title="工作区文件">
                      <button
                        type="button"
                        className="jb-ws-group__icon-btn"
                        aria-label={`浏览 ${ws.name} 工作区文件`}
                        onClick={(ev) => { ev.stopPropagation(); handleQuickFiles(ws.id); }}
                      >
                        <antdIcons.FolderOutlined />
                      </button>
                    </antd.Tooltip>
                  </span>
                </span>
              </div>

              {isExpanded && (
                <div className="jb-ws-group__body">
                  <sessionTreeMod.WorkspaceSessionTree
                    hideFilterBar
                    nodes={wsNodes}
                    edges={wsEdges}
                    selectedNodeId={activeNodeForTree}
                    searchKeyword={searchKeyword}
                    includeArchived={includeArchived}
                    loadingMap={loadingMap && wsSnap === undefined}
                    mapError={treeError}
                    onSelectNode={(args) => {
                      if (ws.id !== selectedWorkspaceId) {
                        selectWorkspace({ workspaceId: ws.id });
                      }
                      selectNode(args);
                      if (props.onAfterSelect !== undefined) {
                        props.onAfterSelect();
                      }
                    }}
                    onForkNode={(args) => {
                      if (ws.id !== selectedWorkspaceId) {
                        selectWorkspace({ workspaceId: ws.id });
                      }
                      props.onForkNode(args);
                      if (props.onAfterSelect !== undefined) {
                        props.onAfterSelect();
                      }
                    }}
                    onRenameSession={handleRenameSession}
                    onArchiveSession={handleArchiveSession}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <antd.Modal
        title="新建工作区"
        open={createOpen}
        closable={!creating}
        maskClosable={!creating}
        cancelButtonProps={{ disabled: creating }}
        onCancel={() => { if (!creating) { setCreateOpen(false); } }}
        onOk={() => void handleCreateSubmit()}
        confirmLoading={creating}
        okText="创建工作区"
        cancelText="取消"
      >
        <div className="jb-modal-form">
          {createErr.length > 0 && <antd.Alert type="error" showIcon message={createErr} />}
          <div className="jb-modal-field">
            <label className="jb-modal-label">工作区标识 ID（必填）</label>
            <antd.Input
              disabled={creating}
              placeholder="例如 proj-alpha（仅字母、数字、_、-）"
              value={draftId}
              onChange={(ev) => setDraftId(ev.target.value)}
            />
          </div>
          <div className="jb-modal-field">
            <label className="jb-modal-label">显示名称</label>
            <antd.Input
              disabled={creating}
              placeholder="例如：研发主项目（留空默认同 ID）"
              value={draftName}
              onChange={(ev) => setDraftName(ev.target.value)}
            />
          </div>
          <div className="jb-modal-field">
            <label className="jb-modal-label">默认执行机器人</label>
            <antd.Select
              disabled={creating}
              value={draftBotId}
              options={botOptions}
              onChange={(val) => { if (typeof val === 'string') { setDraftBotId(val); } }}
            />
          </div>
          <div className="jb-modal-field">
            <label className="jb-modal-label">说明描述（可选）</label>
            <antd.Input.TextArea
              disabled={creating}
              autoSize={{ minRows: 2, maxRows: 3 }}
              placeholder="简要说明该工作区用途…"
              value={draftDesc}
              onChange={(ev) => setDraftDesc(ev.target.value)}
            />
          </div>
        </div>
      </antd.Modal>
    </section>
  );
}
