/**
 * 积木 AI 左侧工作区紧凑树形会话目录组件（WorkspaceSessionTree）：
 * 1. 树形层级数据组装委托同目录 WorkspaceTreeHelper.ts；
 * 2. 优先展示简短标题（node.title），无标题时剥离引用前缀并回退首句摘要；
 * 3. 悬停展示轻量行级操作（重命名、分叉、删除归档/恢复），顶部提供紧凑搜索与「显示已删除」开关；
 * 4. 挂载方：web/plugins/workspaces/WorkspaceSidebar.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as effortUtils from '../../utils/ThinkingEffortUtils.ts';
import * as treeHelper from './WorkspaceTreeHelper.ts';

/** 左侧树形目录最大视觉缩进层级（防止超深嵌套挤压标题阅读空间）。 */
const MAX_VISUAL_INDENT_DEPTH = 4;

/**
 * 为树形会话行生成克制精简的活跃时间戳（当日显示 HH:mm，跨日显示相对时间或日期）。
 * @param input 包含目标毫秒时间戳的参数对象。
 * @returns 精简时间戳文案。
 */
function formatTreeRowTime(input: {
  /** 待格式化的毫秒时间戳。 */
  readonly timestampMs: number;
}): string {
  const ts = input.timestampMs;
  if (!Number.isFinite(ts) || ts <= 0) return '';

  const target = new Date(ts);
  const now = new Date();
  const sameDay =
    target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate();
  if (sameDay) {
    const clock = formatUtils.formatClockTime({ timestampMs: ts });
    if (clock.length >= 5) return clock.slice(0, 5);
  }
  return formatUtils.formatRelativeTimeLabel({ timestamp: ts });
}

/** 工作区树形会话目录组件属性契约。 */
export interface WorkspaceSessionTreeProps {
  /** 当前工作区会话节点列表。 */
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 当前工作区会话边集合（用于兜底还原父子血缘）。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
  /** 是否仅渲染纯树形列表而不展示局部过滤栏（工作区全局过滤由外层 WorkspaceSidebar 承接）。 */
  readonly hideFilterBar?: boolean;
  /** 可选服务端统计的已归档会话总数。 */
  readonly archivedCount?: number | undefined;
  /** 当前选中的 20 位会话编号。 */
  readonly selectedNodeId: string;
  /** 当前关键词搜索文本。 */
  readonly searchKeyword: string;
  /** 是否显示已删除/已归档会话开关。 */
  readonly includeArchived: boolean;
  /** 是否正在加载会话目录。 */
  readonly loadingMap: boolean;
  /** 加载会话目录失败时的错误提示。 */
  readonly mapError: string;
  /** 点击选中指定会话回调。 */
  readonly onSelectNode: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 点击树行「分叉」快捷动作回调。 */
  readonly onForkNode: (input: {
    /** 待分叉的父会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 可选更新搜索关键词回调（仅保留给独立悬浮树等自带过滤栏场景）。 */
  readonly onSearchChange?: (input: {
    /** 最新搜索关键词。 */
    readonly keyword: string;
  }) => void;
  /** 可选切换是否显示已删除/已归档开关回调（仅保留给独立悬浮树等自带过滤栏场景）。 */
  readonly onToggleIncludeArchived?: (input: {
    /** 目标开关状态。 */
    readonly includeArchived: boolean;
  }) => void;
  /** 行内重命名提交回调。 */
  readonly onRenameSession: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 更新后的简短标题。 */
    readonly title: string;
  }) => Promise<void>;
  /** 点击归档删除或恢复会话回调。 */
  readonly onArchiveSession: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** true 表示归档隐藏，false 表示恢复显示。 */
    readonly archived: boolean;
  }) => Promise<void>;
}

/**
 * 渲染工作区左侧紧凑树形会话列表（支持层级引导线、悬停重命名/分叉/归档恢复及已删除开关）。
 * 挂载方：web/plugins/workspaces/WorkspaceSidebar.tsx。
 * @param props 会话树数据、过滤状态与交互回调属性。
 * @returns 树形会话列表 JSX 元素。
 */
export function WorkspaceSessionTree(props: WorkspaceSessionTreeProps): react.JSX.Element {

  //==========================================================
  //  1. 维护行内重命名编辑态与树形扁平列表缓存
  //==========================================================
  /** 当前正处于行内重命名的会话 ID。 */
  const [editingId, setEditingId] = react.useState<string>('');
  /** 重命名输入框当前草稿。 */
  const [editDraft, setEditDraft] = react.useState<string>('');
  /** 当前提交重命名或归档操作中的会话 ID。 */
  const [busySessionId, setBusySessionId] = react.useState<string>('');
  /** 防止 Enter 与 Blur 连续触发二次提交重命名的同步锁。 */
  const renameLockRef = react.useRef<boolean>(false);
  /** 行内编辑输入框 DOM 引用。 */
  const editInputRef = react.useRef<HTMLInputElement | null>(null);

  react.useEffect(() => {
    if (editingId.length > 0 && editInputRef.current !== null) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const treeRows = react.useMemo(() => {
    return treeHelper.buildSessionTreeRows({
      nodes: props.nodes,
      edges: props.edges,
      searchKeyword: props.searchKeyword,
      includeArchived: props.includeArchived,
    });
  }, [props.nodes, props.edges, props.searchKeyword, props.includeArchived]);

  /** 归档数量徽标后缀文本（服务端已知时显示 `(N)`）。 */
  let archivedCountLabel = '';
  if (typeof props.archivedCount === 'number' && props.archivedCount >= 0) {
    archivedCountLabel = ` (${String(props.archivedCount)})`;
  }

  //==========================================================
  //  2. 处理行内重命名提交、取消与归档/恢复动作
  //==========================================================
  /** 进入指定会话行的标题行内编辑态。 */
  const startRename = (node: mapTypes.SessionMapNode): void => {
    const initialTitle = formatUtils.getSessionDisplayTitle({
      title: node.title,
      promptPreview: node.promptPreview,
      fallback: '',
    });
    setEditingId(node.id);
    setEditDraft(initialTitle);
  };

  /** 提交行内标题改名并退出编辑态。 */
  const commitRename = async (node: mapTypes.SessionMapNode): Promise<void> => {
    if (renameLockRef.current || editingId !== node.id) return;

    const cleanNext = editDraft.trim();
    const prevTitle = formatUtils.getSessionDisplayTitle({
      title: node.title,
      promptPreview: node.promptPreview,
      fallback: '',
    });
    if (cleanNext.length === 0 || cleanNext === prevTitle) {
      setEditingId('');
      return;
    }

    renameLockRef.current = true;
    setBusySessionId(node.id);
    try {
      await props.onRenameSession({ sessionId: node.id, title: cleanNext });
    } finally {
      renameLockRef.current = false;
      setBusySessionId('');
      setEditingId('');
    }
  };

  /** 提交归档隐藏或恢复显示会话请求。 */
  const handleToggleArchive = async (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 目标归档状态。 */
    readonly archived: boolean;
  }): Promise<void> => {
    if (busySessionId.length > 0) return;

    setBusySessionId(input.sessionId);
    try {
      await props.onArchiveSession(input);
    } finally {
      setBusySessionId('');
    }
  };

  const showInlineFilter =
    props.hideFilterBar !== true
    && props.onSearchChange !== undefined
    && props.onToggleIncludeArchived !== undefined;

  //==========================================================
  //  3. 渲染可选内联过滤栏与纯树形会话行
  //==========================================================
  return (
    <div className="jb-ws-tree" role="tree" aria-label="工作区树形会话目录">
      {showInlineFilter && props.onSearchChange !== undefined && props.onToggleIncludeArchived !== undefined && (
        <div className="jb-ws-tree__filter">
          <antd.Input
            size="small"
            allowClear
            className="jb-ws-tree__search"
            prefix={<antdIcons.SearchOutlined />}
            placeholder="筛选对话标题或编号…"
            value={props.searchKeyword}
            onChange={(ev) => {
              if (props.onSearchChange !== undefined) {
                props.onSearchChange({ keyword: ev.target.value });
              }
            }}
          />
          <label className="jb-ws-tree__arch-toggle">
            <antd.Checkbox
              checked={props.includeArchived}
              onChange={(ev) => {
                if (props.onToggleIncludeArchived !== undefined) {
                  props.onToggleIncludeArchived({ includeArchived: ev.target.checked });
                }
              }}
            >
              <span>显示已删除{archivedCountLabel}</span>
            </antd.Checkbox>
          </label>
        </div>
      )}

      {props.mapError.length > 0 && (
        <div className="jb-ws-tree__err" role="alert">
          {props.mapError}
        </div>
      )}

      {props.loadingMap && treeRows.length === 0 && (
        <div className="jb-ws-tree__empty">
          <antd.Spin size="small" />
          <span>加载会话目录…</span>
        </div>
      )}

      {!props.loadingMap && props.mapError.length === 0 && treeRows.length === 0 && (
        <div className="jb-ws-tree__empty">
          {props.searchKeyword.trim().length > 0 && '未找到匹配会话，可清空筛选词'}
          {props.searchKeyword.trim().length === 0 && '暂无历史对话，可在右侧直接提问'}
        </div>
      )}

      {treeRows.length > 0 && (
        <div className="jb-ws-tree__rows">
          {treeRows.map((row) => {
            const node = row.node;
            const archived = treeHelper.isNodeArchived(node);
            const selected = props.selectedNodeId === node.id;
            const isEditing = editingId === node.id;
            const isBusy = busySessionId === node.id;
            const visualDepth = Math.min(row.depth, MAX_VISUAL_INDENT_DEPTH);

            let dotClass = 'jb-ws-tree-row__dot jb-ws-tree-row__dot--done';
            if (node.state === 'running') {
              dotClass = 'jb-ws-tree-row__dot jb-ws-tree-row__dot--running';
            }
            if (node.state === 'failed') {
              dotClass = 'jb-ws-tree-row__dot jb-ws-tree-row__dot--failed';
            }
            if (node.state === 'stopped') {
              dotClass = 'jb-ws-tree-row__dot jb-ws-tree-row__dot--stopped';
            }
            if (archived) {
              dotClass = 'jb-ws-tree-row__dot jb-ws-tree-row__dot--archived';
            }

            const titleText = formatUtils.getSessionDisplayTitle({
              title: node.title,
              promptPreview: node.promptPreview,
              fallback: `会话 #${node.id.slice(-4)}`,
            });
            let activeTs = node.updatedAt;
            if (!Number.isFinite(activeTs) || activeTs <= 0) {
              activeTs = node.createdAt;
            }
            const compactTime = formatTreeRowTime({ timestampMs: activeTs });
            const fullTimeTooltip = formatUtils.formatSessionTimeTooltip({
              updatedAt: node.updatedAt,
              createdAt: node.createdAt,
            });
            let rowTooltip = `${titleText}\nID: ${node.id}`;
            if (fullTimeTooltip.length > 0) {
              rowTooltip = `${titleText}\n${fullTimeTooltip} · ${node.id}`;
            }

            let effortNormalized: types.ThinkingEffort | undefined;
            let effortFullLabel = '';
            let effortTreeTag = '';
            if (node.thinkingEffort !== undefined) {
              effortNormalized = effortUtils.normalizeThinkingEffort({ value: node.thinkingEffort });
              effortFullLabel = effortUtils.formatThinkingEffortLabel({ effort: effortNormalized });
              effortTreeTag = effortUtils.formatThinkingEffortTreeLabel({ effort: effortNormalized });
              if (effortTreeTag.length > 0) {
                rowTooltip = `${rowTooltip}\n思考强度：${effortFullLabel}`;
              }
            }

            const isWork = node.kind === 'work';
            const showForkTag = !isWork && (row.hasParent || node.forkFromSessionId !== null);
            const guideLevels = row.guideContinues.slice(0, Math.max(0, visualDepth - 1));

            let rowClass = 'jb-ws-tree-row';
            if (archived) {
              rowClass += ' is-archived';
            }
            if (isEditing) {
              rowClass += ' is-editing';
            }

            return (
              <div
                key={node.id}
                role="treeitem"
                aria-selected={selected}
                aria-level={row.depth + 1}
                className={rowClass}
                data-active={selected}
              >
                {visualDepth > 0 && (
                  <span className="jb-ws-tree-row__guides" aria-hidden="true">
                    {guideLevels.map((continues, gIdx) => {
                      let guideCls = 'jb-ws-tree-row__guide-col';
                      if (continues) {
                        guideCls += ' has-line';
                      }
                      return <span key={String(gIdx)} className={guideCls} />;
                    })}
                    <span className="jb-ws-tree-row__elbow" data-last={row.isLastChild} />
                  </span>
                )}

                {!isEditing && (
                  <button
                    type="button"
                    className="jb-ws-tree-row__main"
                    title={rowTooltip}
                    onClick={() => props.onSelectNode({ sessionId: node.id })}
                  >
                    <span className={dotClass} aria-hidden="true" />
                    <span className="jb-ws-tree-row__title">{titleText}</span>
                    <span className="jb-ws-tree-row__tags">
                      {isWork && <span className="jb-ws-tree-tag jb-ws-tree-tag--work">后台</span>}
                      {effortNormalized !== undefined && effortTreeTag.length > 0 && (
                        <antd.Tooltip title={`思考强度：${effortFullLabel}`}>
                          <span className={`jb-ws-tree-tag jb-ws-tree-tag--effort-${effortNormalized}`}>
                            {effortTreeTag}
                          </span>
                        </antd.Tooltip>
                      )}
                      {showForkTag && <span className="jb-ws-tree-tag jb-ws-tree-tag--fork">分叉</span>}
                      {node.state === 'running' && (
                        <span className="jb-ws-tree-tag jb-ws-tree-tag--run">运行中</span>
                      )}
                      {node.state === 'failed' && (
                        <span className="jb-ws-tree-tag jb-ws-tree-tag--fail">失败</span>
                      )}
                      {archived && <span className="jb-ws-tree-tag jb-ws-tree-tag--arch">已归档</span>}
                    </span>
                    {compactTime.length > 0 && (
                      <span className="jb-ws-tree-row__time">{compactTime}</span>
                    )}
                  </button>
                )}

                {isEditing && (
                  <div className="jb-ws-tree-row__edit-wrap" onClick={(ev) => ev.stopPropagation()}>
                    <input
                      ref={editInputRef}
                      type="text"
                      className="jb-ws-tree-row__rename-input"
                      value={editDraft}
                      disabled={isBusy}
                      maxLength={120}
                      aria-label="重命名会话标题"
                      onChange={(ev) => setEditDraft(ev.target.value)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter') {
                          ev.preventDefault();
                          void commitRename(node);
                          return;
                        }
                        if (ev.key === 'Escape') {
                          ev.preventDefault();
                          setEditingId('');
                        }
                      }}
                      onBlur={() => void commitRename(node)}
                    />
                  </div>
                )}

                {!isEditing && (
                  <span className="jb-ws-tree-row__actions" onClick={(ev) => ev.stopPropagation()}>
                    <antd.Tooltip title="重命名">
                      <button
                        type="button"
                        className="jb-ws-tree-act"
                        aria-label="重命名会话"
                        disabled={isBusy}
                        onClick={() => startRename(node)}
                      >
                        <antdIcons.EditOutlined />
                      </button>
                    </antd.Tooltip>
                    {!archived && (
                      <antd.Tooltip title="从此节点分叉">
                        <button
                          type="button"
                          className="jb-ws-tree-act jb-ws-tree-act--fork"
                          aria-label="从此节点分叉"
                          disabled={isBusy}
                          onClick={() => props.onForkNode({ sessionId: node.id })}
                        >
                          <antdIcons.ForkOutlined />
                        </button>
                      </antd.Tooltip>
                    )}
                    {!archived && (
                      <antd.Tooltip title="删除（归档隐藏）">
                        <button
                          type="button"
                          className="jb-ws-tree-act jb-ws-tree-act--del"
                          aria-label="删除并归档会话"
                          disabled={isBusy}
                          onClick={() => void handleToggleArchive({ sessionId: node.id, archived: true })}
                        >
                          <antdIcons.DeleteOutlined />
                        </button>
                      </antd.Tooltip>
                    )}
                    {archived && (
                      <antd.Tooltip title="恢复会话">
                        <button
                          type="button"
                          className="jb-ws-tree-act jb-ws-tree-act--restore"
                          aria-label="恢复已归档会话"
                          disabled={isBusy}
                          onClick={() => void handleToggleArchive({ sessionId: node.id, archived: false })}
                        >
                          <antdIcons.RollbackOutlined />
                        </button>
                      </antd.Tooltip>
                    )}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
