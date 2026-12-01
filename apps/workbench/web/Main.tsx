/**
 * 积木AI工作台（清单版）前端主应用：
 * React 19 + Ant Design 6（默认深色主题并支持一键深浅切换）+ react-markdown + remark-gfm，
 * 实现桌面端三栏清单布局与手机端（<768px）Drawer 响应式抽屉布局，
 * 并在 `/workbench/` 挂载子路径下展示「返回聊天 v0.8」快捷入口。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactDomClient from 'react-dom/client';
import * as reactMarkdown from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as api from './Api.ts';
import type * as types from './Types.ts';
import * as utils from './WorkbenchUtils.ts';

/** 浏览器本地保存深浅主题偏好的存储键。 */
const THEME_STORAGE_KEY = 'jimubots.workbench.theme';

/** 手机端窄屏响应式断点媒体查询（< 768px）。 */
const MOBILE_BREAKPOINT_QUERY = '(max-width: 767px)';

/** 左侧智能视图导航条目定义。 */
interface SmartNavItemDef {
  readonly key: types.SmartNavKey;    /** 智能视图键值 */
  readonly label: string;             /** 中文展示标题 */
  readonly icon: string;              /** 前缀图标 Emoji */
}

/** 时间线事件下拉选项定义。 */
interface EventKindOptionDef {
  readonly value: types.ControlTaskEventKind;    /** 事件类型枚举 */
  readonly label: string;                        /** 下拉展示文本 */
}

/** 左侧智能视图导航定义。 */
const SMART_NAV_ITEMS: readonly SmartNavItemDef[] = [
  { key: 'all', label: '全部任务', icon: '🗂️' },
  { key: 'pending_decision', label: '待拍板', icon: '⏳' },
  { key: 'running', label: '执行中', icon: '⚡' },
  { key: 'ready', label: '可直接干', icon: '📋' },
  { key: 'blocked', label: '已阻塞/暂缓', icon: '🧊' },
  { key: 'done', label: '已完成', icon: '✅' },
];

/** 时间线事件下拉选项。 */
const EVENT_KIND_OPTIONS: readonly EventKindOptionDef[] = [
  { value: 'note', label: '📝 备注批示' },
  { value: 'heartbeat', label: '💓 进展心跳' },
  { value: 'scope_change', label: '🔧 范围调整' },
  { value: 'principle_update', label: '📌 原则更新' },
];

/**
 * 监听视口宽度是否处于手机端窄屏断点（< 768px）。
 * @returns 当前是否处于手机端窄屏模式。
 */
function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = react.useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;

    return window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches;
  });

  react.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mediaList = window.matchMedia(MOBILE_BREAKPOINT_QUERY);
    setIsMobile(mediaList.matches);
    const onMediaChange = (event: MediaQueryListEvent): void => {
      setIsMobile(event.matches);
    };
    mediaList.addEventListener('change', onMediaChange);
    return () => {
      mediaList.removeEventListener('change', onMediaChange);
    };
  }, []);

  return isMobile;
}

/**
 * 读取本地存储的主题偏好，默认使用深色模式（dark）。
 * @returns 主题模式 dark 或 light。
 */
function readStoredThemeMode(): types.WorkbenchThemeMode {
  try {
    const savedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme === 'light') return 'light';

    return 'dark';
  } catch {
    return 'dark';
  }
}

/**
 * 将主题模式写入 localStorage 与根节点 data-theme 属性。
 * @param themeMode 目标主题模式。
 */
function persistThemeMode(themeMode: types.WorkbenchThemeMode): void {
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', themeMode);
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
  } catch {
    return;
  }
}

/**
 * 提取可读的异常错误消息。
 * @param caughtError 捕获到的错误对象。
 * @returns 中文错误描述。
 */
function getReadableError(caughtError: unknown): string {
  if (caughtError instanceof Error) return caughtError.message;

  return String(caughtError);
}

/**
 * 把文本复制到系统剪贴板（HTTP 非安全上下文降级使用隐藏输入框）。
 * @param rawText 待复制纯文本。
 * @returns 是否复制成功。
 */
async function copyTextSafe(rawText: string): Promise<boolean> {
  if (rawText.length === 0) return false;

  try {
    await navigator.clipboard.writeText(rawText);
    return true;
  } catch {
    //G 非 HTTPS 环境下 clipboard API 不可用时，使用临时只读文本域回退复制。
    const helperArea = document.createElement('textarea');
    helperArea.value = rawText;
    helperArea.setAttribute('readonly', 'true');
    helperArea.style.position = 'fixed';
    helperArea.style.left = '-9999px';
    document.body.appendChild(helperArea);
    helperArea.select();
    const copySuccess = document.execCommand('copy');
    document.body.removeChild(helperArea);
    return copySuccess;
  }
}

/** Markdown 渲染组件入参。 */
interface MarkdownPreviewProps {
  readonly markdownText: string;    /** 待渲染的 Markdown 源码 */
}

/**
 * 使用 react-markdown + remark-gfm 渲染支持表格、代码块与任务清单的 Markdown 内容。
 * @param props 组件属性。
 * @returns Markdown 渲染区块。
 */
function MarkdownPreview(props: MarkdownPreviewProps): react.JSX.Element {
  return (
    <div className="wb-markdown">
      <reactMarkdown.default
        remarkPlugins={[remarkGfm.default]}
        components={{
          /** 外链安全新窗口打开。 */
          a: (anchorProps) => (
            <a href={anchorProps.href} target="_blank" rel="noreferrer">
              {anchorProps.children}
            </a>
          ),
        }}
      >
        {props.markdownText}
      </reactMarkdown.default>
    </div>
  );
}

/** 左侧智能视图、四象限与清单导航栏入参。 */
interface LeftSidebarProps {
  readonly snapshot: types.TaskBoardSnapshot | undefined;          /** 当前任务板完整快照 */
  readonly activeScope: types.WorkbenchScope;                      /** 当前激活的导航范围 */
  readonly inDrawer?: boolean;                                     /** 是否挂载在手机端 Drawer 内 */
  readonly onSelectScope: (next: types.WorkbenchScope) => void;    /** 切换范围回调 */
  readonly onCreateList: (listName: string) => Promise<void>;      /** 新建自定义清单回调 */
}

/**
 * 左栏组件：展示智能视图（含待拍板红/橙高亮计数）、四象限快捷视图、清单分组与活跃占坑锁概览。
 * @param props 组件属性。
 * @returns 左栏 DOM 结构。
 */
function LeftSidebar(props: LeftSidebarProps): react.JSX.Element {
  const { snapshot, activeScope, inDrawer, onSelectScope, onCreateList } = props;
  const [addingList, setAddingList] = react.useState(false);
  const [newListName, setNewListName] = react.useState('');

  const statusCounts = snapshot?.counts;
  const quadrantCounts = snapshot?.quadrantCounts;
  const listCounts = snapshot?.listCounts ?? {};
  const taskLists = snapshot?.lists ?? [];
  const activeLocks = snapshot?.activeLocks ?? {};
  const lockEntries = Object.entries(activeLocks);

  let totalActiveCount = 0;
  if (statusCounts !== undefined) {
    totalActiveCount =
      statusCounts.pending_decision
      + statusCounts.running
      + statusCounts.ready
      + statusCounts.blocked
      + statusCounts.done;
  }

  let sidebarClassName = 'wb-sidebar';
  if (inDrawer === true) {
    sidebarClassName = 'wb-sidebar wb-sidebar--drawer';
  }

  /**
   * 校验并提交新建自定义清单名称。
   */
  const submitNewList = async (): Promise<void> => {
    const cleaned = newListName.trim();
    if (cleaned.length === 0) return;

    setNewListName('');
    setAddingList(false);
    await onCreateList(cleaned);
  };

  return (
    <aside className={sidebarClassName} aria-label="智能视图与清单导航">
      <div className="wb-sidebar__scroll">
        {/* 1. 智能视图 */}
        <section className="wb-nav-section">
          <div className="wb-nav-section__head">
            <span>智能视图</span>
          </div>
          {SMART_NAV_ITEMS.map((navEntry) => {
            const isSelected = activeScope.kind === 'smart' && activeScope.key === navEntry.key;
            let itemCount = totalActiveCount;
            if (navEntry.key !== 'all' && statusCounts !== undefined) {
              itemCount = statusCounts[navEntry.key];
            }

            let countBadgeClass = 'wb-nav-count';
            if (navEntry.key === 'pending_decision' && itemCount > 0) {
              countBadgeClass = 'wb-nav-count wb-nav-count--urgent';
            }
            if (navEntry.key === 'running' && itemCount > 0) {
              countBadgeClass = 'wb-nav-count wb-nav-count--blue';
            }

            return (
              <button
                key={navEntry.key}
                type="button"
                className="wb-nav-item"
                data-active={isSelected}
                onClick={() => onSelectScope({ kind: 'smart', key: navEntry.key })}
              >
                <span className="wb-nav-item__icon">{navEntry.icon}</span>
                <span className="wb-nav-item__label">{navEntry.label}</span>
                {itemCount > 0 && <span className={countBadgeClass}>{String(itemCount)}</span>}
              </button>
            );
          })}
        </section>

        {/* 2. 四象限快捷视图 */}
        <section className="wb-nav-section">
          <div className="wb-nav-section__head">
            <span>四象限视图</span>
          </div>
          {utils.QUADRANT_META_LIST.map((quadMeta) => {
            const isSelected = activeScope.kind === 'quadrant' && activeScope.quadrant === quadMeta.key;
            const quadCount = quadrantCounts?.[quadMeta.key] ?? 0;
            return (
              <button
                key={quadMeta.key}
                type="button"
                className="wb-nav-item"
                data-active={isSelected}
                onClick={() => onSelectScope({ kind: 'quadrant', quadrant: quadMeta.key })}
              >
                <span className="wb-quad-dot" style={{ backgroundColor: quadMeta.color }} />
                <span className="wb-nav-item__label">
                  {quadMeta.code} · {quadMeta.label}
                </span>
                {quadCount > 0 && <span className="wb-nav-count">{String(quadCount)}</span>}
              </button>
            );
          })}
        </section>

        {/* 3. 自定义清单分组 */}
        <section className="wb-nav-section">
          <div className="wb-nav-section__head">
            <span>清单分组</span>
            <antd.Button
              type="text"
              size="small"
              icon={<antdIcons.PlusOutlined />}
              aria-label="新建清单"
              onClick={() => setAddingList((prev) => !prev)}
            />
          </div>

          {addingList && (
            <div className="wb-add-list-box">
              <antd.Input
                size="small"
                placeholder="新清单名，回车创建"
                value={newListName}
                onChange={(ev) => setNewListName(ev.target.value)}
                onPressEnter={() => void submitNewList()}
              />
              <antd.Button size="small" type="primary" onClick={() => void submitNewList()}>
                添加
              </antd.Button>
            </div>
          )}

          {taskLists.map((listDef) => {
            const isSelected = activeScope.kind === 'list' && activeScope.listName === listDef.name;
            const listCount = listCounts[listDef.name] ?? 0;
            return (
              <button
                key={listDef.id}
                type="button"
                className="wb-nav-item"
                data-active={isSelected}
                onClick={() => onSelectScope({ kind: 'list', listName: listDef.name })}
              >
                <span className="wb-nav-item__icon">{listDef.icon ?? '📋'}</span>
                <span className="wb-nav-item__label">{listDef.name}</span>
                {listCount > 0 && <span className="wb-nav-count">{String(listCount)}</span>}
              </button>
            );
          })}
        </section>
      </div>

      {/* 左栏底部：实时占坑锁状态概览 */}
      <div className="wb-sidebar__footer">
        <div className="wb-locks-summary">
          <strong>
            <antdIcons.LockOutlined /> 活跃占坑锁 ({String(lockEntries.length)})
          </strong>
          {lockEntries.length === 0 && <div>当前无互斥资源被 running 占用</div>}
          {lockEntries.length > 0 && (
            <div className="wb-locks-chip-row">
              {lockEntries.map(([lockTag, holder]) => (
                <antd.Tooltip key={lockTag} title={`${holder.owner || '未署名'} · ${holder.title}`}>
                  <antd.Tag color="volcano" style={{ marginInlineEnd: 0 }}>
                    {lockTag}
                  </antd.Tag>
                </antd.Tooltip>
              ))}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

/** 单张任务卡片入参。 */
interface TaskCardItemProps {
  readonly taskRecord: types.ControlTask;                                     /** 任务对象 */
  readonly selected: boolean;                                                 /** 是否被选中 */
  readonly waitMs: number;                                                    /** 待拍板等待毫秒数 */
  readonly todayStr: string;                                                  /** 本地今天 YYYY-MM-DD */
  readonly onSelect: (taskId: string) => void;                                /** 选中卡片回调 */
  readonly onToggleDone: (taskRecord: types.ControlTask) => Promise<void>;    /** 切换完成态回调 */
  readonly onToggleCheckIn: (taskId: string) => Promise<void>;                /** 今日打卡回调 */
}

/**
 * 中栏单张任务卡片组件：展示优先级色标、标题、状态标签、负责人、占坑锁、待拍板等待时长与打卡按钮。
 * @param props 组件属性。
 * @returns 任务卡片 DOM。
 */
function TaskCardItem(props: TaskCardItemProps): react.JSX.Element {
  const { taskRecord, selected, waitMs, todayStr, onSelect, onToggleDone, onToggleCheckIn } = props;
  const statusMeta = utils.STATUS_META_MAP[taskRecord.status];
  const prioColor = utils.PRIORITY_COLORS[taskRecord.priority];
  const isDone = taskRecord.status === 'done';
  const showHabitBtn = utils.isHabitCapableTask(taskRecord);
  const checkedToday = (taskRecord.checkIns ?? []).includes(todayStr);
  const streakDays = utils.getHabitStreakDays(taskRecord.checkIns, todayStr);
  const taskTags = taskRecord.tags ?? [];

  let habitBtnLabel = '今日打卡';
  let habitBtnType: 'primary' | 'default' = 'default';
  if (checkedToday) {
    habitBtnLabel = `已打卡 · 连续${String(streakDays)}天`;
    habitBtnType = 'primary';
  }

  return (
    <div
      className="wb-task-card"
      data-selected={selected}
      data-done={isDone}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(taskRecord.id)}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onSelect(taskRecord.id);
        }
      }}
    >
      <span className="wb-task-card__prio-strip" style={{ backgroundColor: prioColor }} />
      <div
        className="wb-task-card__check"
        onClick={(ev) => {
          ev.stopPropagation();
        }}
      >
        <antd.Checkbox
          checked={isDone}
          aria-label={`完成 ${taskRecord.title}`}
          onChange={() => void onToggleDone(taskRecord)}
        />
      </div>

      <div className="wb-task-card__main">
        <div className="wb-task-card__top">
          <span className="wb-task-card__title">{taskRecord.title}</span>
          <antd.Tag color={prioColor} style={{ marginInlineEnd: 0, fontWeight: 700 }}>
            {taskRecord.priority}
          </antd.Tag>
        </div>

        <div className="wb-task-card__badges">
          <antd.Tag color={statusMeta.color} style={{ marginInlineEnd: 0 }}>
            {statusMeta.icon} {statusMeta.shortLabel}
          </antd.Tag>

          {taskRecord.humanOnly && <span className="wb-human-only-pill">🔒 仅人工</span>}

          {taskRecord.executor === 'bot' && <span className="wb-bot-pill">🤖 AI 任务</span>}

          {taskRecord.patrol === 'watch' && (
            <span className="wb-patrol-pill" data-mode="watch">
              👁️ 巡检 watch
            </span>
          )}

          {taskRecord.patrol === 'auto' && (
            <span className="wb-patrol-pill" data-mode="auto">
              🔄 巡检 auto
            </span>
          )}

          {taskRecord.status === 'pending_decision' && (
            <span className="wb-wait-pill">
              <antdIcons.ClockCircleOutlined /> {utils.formatPendingWaitLabel(waitMs)}
            </span>
          )}

          {taskRecord.owner !== '' && <span className="wb-meta-chip">👤 {taskRecord.owner}</span>}

          {taskRecord.lockTags.map((lockTag) => (
            <span key={lockTag} className="wb-lock-pill">
              🔒 {lockTag}
            </span>
          ))}

          {taskRecord.list !== undefined && taskRecord.list !== '' && (
            <span className="wb-meta-chip">{taskRecord.list}</span>
          )}

          {taskRecord.dueDate !== undefined && taskRecord.dueDate !== null && taskRecord.dueDate !== '' && (
            <span className="wb-meta-chip">📅 {taskRecord.dueDate}</span>
          )}

          {taskTags.slice(0, 3).map((tagText) => (
            <span key={tagText} className="wb-meta-chip">
              #{tagText}
            </span>
          ))}

          {showHabitBtn && (
            <antd.Button
              size="small"
              type={habitBtnType}
              icon={<antdIcons.FireOutlined />}
              onClick={(ev) => {
                ev.stopPropagation();
                void onToggleCheckIn(taskRecord.id);
              }}
            >
              {habitBtnLabel}
            </antd.Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 中栏任务列表组件入参。 */
interface CenterTaskListProps {
  readonly scopeMeta: utils.ScopeTitleMeta;                                        /** 当前视图标题图标 */
  readonly activeScope: types.WorkbenchScope;                                    /** 当前范围 */
  readonly executorFilter: types.ExecutorFilterMode;                             /** 当前顶部执行主体筛选 */
  readonly taskLists: readonly types.TaskListDef[];                              /** 可选清单列表 */
  readonly visibleTasks: readonly types.ControlTask[];                           /** 过滤后的任务数组 */
  readonly pendingWaitMsById: Readonly<Record<string, number>>;                  /** 待拍板等待时长表 */
  readonly selectedTaskId: string | undefined;                                   /** 选中任务 ID */
  readonly todayStr: string;                                                     /** 今天日期 */
  readonly onSelectTask: (taskId: string) => void;                               /** 选中任务回调 */
  readonly onOpenCreateDrawer: () => void;                                       /** 打开新建任务抽屉回调 */
  readonly onCreateTask: (payload: types.CreateTaskPayload) => Promise<void>;    /** 极速新建任务回调 */
  readonly onToggleDone: (taskRecord: types.ControlTask) => Promise<void>;       /** 切换完成态回调 */
  readonly onToggleCheckIn: (taskId: string) => Promise<void>;                   /** 切换打卡回调 */
}

/**
 * 中栏组件：顶部极速录入栏（回车即建，支持选优先级/状态/执行主体/负责人/清单与抽屉新建） + 分组清单卡片流。
 * @param props 组件属性。
 * @returns 中栏 DOM。
 */
function CenterTaskList(props: CenterTaskListProps): react.JSX.Element {
  const {
    scopeMeta,
    activeScope,
    executorFilter,
    taskLists,
    visibleTasks,
    pendingWaitMsById,
    selectedTaskId,
    todayStr,
    onSelectTask,
    onOpenCreateDrawer,
    onCreateTask,
    onToggleDone,
    onToggleCheckIn,
  } = props;

  const [quickTitle, setQuickTitle] = react.useState('');
  const [quickPriority, setQuickPriority] = react.useState<types.ControlTaskPriority>('P1');
  const [quickStatus, setQuickStatus] = react.useState<types.ControlTaskStatus>('ready');
  const [quickExecutor, setQuickExecutor] = react.useState<types.ControlTaskExecutor>('human');
  const [quickOwner, setQuickOwner] = react.useState('');
  const [quickListName, setQuickListName] = react.useState('工作任务');
  const [creating, setCreating] = react.useState(false);
  const [doneExpanded, setDoneExpanded] = react.useState(true);

  react.useEffect(() => {
    if (activeScope.kind === 'list') {
      setQuickListName(activeScope.listName);
    }
  }, [activeScope]);

  react.useEffect(() => {
    if (executorFilter === 'bot') {
      setQuickExecutor('bot');
      return;
    }
    if (executorFilter === 'human') {
      setQuickExecutor('human');
    }
  }, [executorFilter]);

  /**
   * 抽取标题中的 `#标签` 并提交极速新建任务请求。
   */
  const submitQuickCreate = async (): Promise<void> => {
    const parsedInput = utils.parseQuickTitleAndTags(quickTitle);
    if (parsedInput.title.length === 0 || creating) return;

    setCreating(true);
    try {
      let targetKind: types.ControlTaskKind = 'task';
      if (quickListName === '日常习惯') {
        targetKind = 'habit';
      }
      let targetQuadrant: types.ControlTaskQuadrant | undefined;
      if (activeScope.kind === 'quadrant') {
        targetQuadrant = activeScope.quadrant;
      }

      await onCreateTask({
        title: parsedInput.title,        /** 解析后的纯标题 */
        priority: quickPriority,         /** 选中的优先级 */
        status: quickStatus,             /** 选中的初始状态 */
        executor: quickExecutor,         /** 选中的执行主体 */
        owner: quickOwner.trim(),        /** 负责人或 AI 节点 */
        list: quickListName,             /** 所属清单名称 */
        quadrant: targetQuadrant,        /** 当前四象限上下文（如有） */
        tags: parsedInput.tags,          /** 自动抽取的 #标签 */
        kind: targetKind,                /** 任务类型（习惯清单自动设 habit） */
        by: 'boss',                      /** 默认创建操作人 */
      });
      setQuickTitle('');
    } finally {
      setCreating(false);
    }
  };

  const pendingDecisionTasks = visibleTasks.filter((taskEntry) => taskEntry.status === 'pending_decision');
  const activeExecutionTasks = visibleTasks.filter(
    (taskEntry) => taskEntry.status !== 'pending_decision' && taskEntry.status !== 'done',
  );
  const completedTasks = visibleTasks.filter((taskEntry) => taskEntry.status === 'done');

  const listSelectOptions = taskLists.map((listDef) => ({
    value: listDef.name,                                   /** 清单名称值 */
    label: `${listDef.icon ?? '📋'} ${listDef.name}`,      /** 带图标的清单展示文本 */
  }));

  const statusSelectOptions = utils.STATUS_META_LIST.filter((st) => st.key !== 'done' && st.key !== 'cancelled').map(
    (st) => ({
      value: st.key,                          /** 状态枚举值 */
      label: `${st.icon} ${st.shortLabel}`,   /** 状态图标与中文简称 */
    }),
  );

  return (
    <main className="wb-center" aria-label="任务清单主区">
      <header className="wb-center__head">
        <div className="wb-center__title-wrap">
          <span aria-hidden="true">{scopeMeta.icon}</span>
          <h2 className="wb-center__title">{scopeMeta.title}</h2>
          <span className="wb-center__count">共 {String(visibleTasks.length)} 项</span>
        </div>
      </header>

      {/* 一键极速新建任务栏 */}
      <section className="wb-quick-create" aria-label="快速新建任务">
        <div className="wb-quick-create__row">
          <antd.Input
            className="wb-quick-create__input"
            value={quickTitle}
            placeholder="输入任务标题回车即建（支持 #标签 自动识别）…"
            prefix={<antdIcons.PlusOutlined />}
            allowClear
            onChange={(ev) => setQuickTitle(ev.target.value)}
            onPressEnter={() => void submitQuickCreate()}
          />
          <antd.Button
            type="primary"
            loading={creating}
            icon={<antdIcons.PlusOutlined />}
            onClick={() => void submitQuickCreate()}
          >
            新建任务
          </antd.Button>
          <antd.Tooltip title="打开完整新建任务抽屉（配置执行主体、巡检与仅人工锁）">
            <antd.Button icon={<antdIcons.FormOutlined />} onClick={onOpenCreateDrawer}>
              抽屉新建
            </antd.Button>
          </antd.Tooltip>
        </div>

        <div className="wb-quick-create__meta">
          <antd.Select
            size="small"
            value={quickExecutor}
            className="wb-quick-create__executor"
            aria-label="新任务执行主体"
            options={[...utils.EXECUTOR_SELECT_OPTIONS]}
            onChange={(nextVal) => setQuickExecutor(nextVal)}
          />
          <antd.Select
            size="small"
            value={quickPriority}
            className="wb-quick-create__prio"
            aria-label="新任务优先级"
            options={[
              { value: 'P0', label: '🔴 P0' },
              { value: 'P1', label: '🟠 P1' },
              { value: 'P2', label: '🔵 P2' },
            ]}
            onChange={(nextVal) => setQuickPriority(nextVal)}
          />
          <antd.Select
            size="small"
            value={quickStatus}
            className="wb-quick-create__status"
            aria-label="新任务状态"
            options={statusSelectOptions}
            onChange={(nextVal) => setQuickStatus(nextVal)}
          />
          <antd.Select
            size="small"
            value={quickListName}
            className="wb-quick-create__list"
            aria-label="新任务所属清单"
            options={listSelectOptions}
            onChange={(nextVal) => setQuickListName(nextVal)}
          />
          <antd.Input
            size="small"
            value={quickOwner}
            className="wb-quick-create__owner"
            placeholder="负责人 (如 Agent-A)"
            onChange={(ev) => setQuickOwner(ev.target.value)}
            onPressEnter={() => void submitQuickCreate()}
          />
        </div>
      </section>

      {/* 清单卡片流 */}
      <div className="wb-list-scroll">
        {visibleTasks.length === 0 && (
          <antd.Empty
            image={antd.Empty.PRESENTED_IMAGE_SIMPLE}
            description="当前视图下暂无任务，可在上方极速录入框回车新建"
          />
        )}

        {pendingDecisionTasks.length > 0 && (
          <div className="wb-group-block">
            <div className="wb-group-head">
              <span>⏳ 待拍板决策 ({String(pendingDecisionTasks.length)})</span>
            </div>
            {pendingDecisionTasks.map((taskItem) => (
              <TaskCardItem
                key={taskItem.id}
                taskRecord={taskItem}
                selected={taskItem.id === selectedTaskId}
                waitMs={pendingWaitMsById[taskItem.id] ?? 0}
                todayStr={todayStr}
                onSelect={onSelectTask}
                onToggleDone={onToggleDone}
                onToggleCheckIn={onToggleCheckIn}
              />
            ))}
          </div>
        )}

        {activeExecutionTasks.length > 0 && (
          <div className="wb-group-block">
            <div className="wb-group-head">
              <span>📋 推进与待办队列 ({String(activeExecutionTasks.length)})</span>
            </div>
            {activeExecutionTasks.map((taskItem) => (
              <TaskCardItem
                key={taskItem.id}
                taskRecord={taskItem}
                selected={taskItem.id === selectedTaskId}
                waitMs={pendingWaitMsById[taskItem.id] ?? 0}
                todayStr={todayStr}
                onSelect={onSelectTask}
                onToggleDone={onToggleDone}
                onToggleCheckIn={onToggleCheckIn}
              />
            ))}
          </div>
        )}

        {completedTasks.length > 0 && (
          <div className="wb-group-block">
            <div className="wb-group-head">
              <antd.Button
                type="text"
                size="small"
                onClick={() => setDoneExpanded((prev) => !prev)}
              >
                {doneExpanded && `▾ 已完成 (${String(completedTasks.length)})`}
                {!doneExpanded && `▸ 已完成 (${String(completedTasks.length)})`}
              </antd.Button>
            </div>
            {doneExpanded &&
              completedTasks.map((taskItem) => (
                <TaskCardItem
                  key={taskItem.id}
                  taskRecord={taskItem}
                  selected={taskItem.id === selectedTaskId}
                  waitMs={0}
                  todayStr={todayStr}
                  onSelect={onSelectTask}
                  onToggleDone={onToggleDone}
                  onToggleCheckIn={onToggleCheckIn}
                />
              ))}
          </div>
        )}
      </div>
    </main>
  );
}

/** 右侧详情面板组件入参。 */
interface RightDetailPaneProps {
  readonly taskRecord: types.ControlTask | undefined;                                       /** 当前选中的任务 */
  readonly taskLists: readonly types.TaskListDef[];                                         /** 可用清单分组 */
  readonly waitMs: number;                                                                  /** 当前等待毫秒数 */
  readonly todayStr: string;                                                                /** 本地日期 YYYY-MM-DD */
  readonly lockConflictError: string | undefined;                                           /** 409 锁冲突提示 */
  readonly isMobileDrawer?: boolean;                                                        /** 是否运行在手机全宽抽屉内 */
  readonly onBackToList?: () => void;                                                       /** 手机端返回列表回调 */
  readonly onClearConflictError: () => void;                                                /** 清除 409 提示 */
  readonly onPatchTask: (id: string, patch: types.PatchTaskPayload) => Promise<boolean>;    /** 更新字段 */
  /** 追加时间线事件 */
  readonly onAppendEvent: (taskId: string, payload: types.AppendEventPayload) => Promise<boolean>;
  readonly onToggleCheckIn: (taskId: string, dateStr?: string) => Promise<void>;    /** 切换打卡 */
  readonly onDeleteTask: (taskId: string) => Promise<void>;                         /** 删除任务 */
}

/**
 * 右栏详情面板：字段实时编辑、习惯打卡记录、Markdown 方案简报预览/编辑切换、时间线动态流与备注追加。
 * @param props 组件属性。
 * @returns 右栏详情面板 JSX。
 */
function RightDetailPane(props: RightDetailPaneProps): react.JSX.Element {
  const {
    taskRecord,
    taskLists,
    waitMs,
    todayStr,
    lockConflictError,
    isMobileDrawer,
    onBackToList,
    onClearConflictError,
    onPatchTask,
    onAppendEvent,
    onToggleCheckIn,
    onDeleteTask,
  } = props;

  const [titleDraft, setTitleDraft] = react.useState('');
  const [ownerDraft, setOwnerDraft] = react.useState('');
  const [sessionDraft, setSessionDraft] = react.useState('');
  const [originSessionDraft, setOriginSessionDraft] = react.useState('');
  const [locksDraft, setLocksDraft] = react.useState('');
  const [tagsDraft, setTagsDraft] = react.useState('');
  const [criteriaDraft, setCriteriaDraft] = react.useState('');
  const [summaryDraft, setSummaryDraft] = react.useState('');
  const [summaryMode, setSummaryMode] = react.useState<'preview' | 'edit'>('preview');
  const [eventOrder, setEventOrder] = react.useState<'desc' | 'asc'>('desc');
  const [newEventKind, setNewEventKind] = react.useState<types.ControlTaskEventKind>('note');
  const [newEventText, setNewEventText] = react.useState('');
  const [copiedSummary, setCopiedSummary] = react.useState(false);

  const lastSyncedTaskIdRef = react.useRef<string | undefined>(undefined);

  react.useEffect(() => {
    if (taskRecord === undefined) {
      lastSyncedTaskIdRef.current = undefined;
      return;
    }

    //M 切换不同任务时重置编辑草稿与简报预览模式。
    const switchedTask = lastSyncedTaskIdRef.current !== taskRecord.id;
    lastSyncedTaskIdRef.current = taskRecord.id;
    setTitleDraft(taskRecord.title);
    setOwnerDraft(taskRecord.owner);
    setSessionDraft(taskRecord.sessionId ?? '');
    setOriginSessionDraft(taskRecord.originSessionId ?? '');
    setLocksDraft(taskRecord.lockTags.join(', '));
    setTagsDraft((taskRecord.tags ?? []).join(', '));
    setCriteriaDraft(taskRecord.doneCriteria);
    setSummaryDraft(taskRecord.summary);
    if (switchedTask) {
      setNewEventText('');
      setCopiedSummary(false);
      if (taskRecord.summary.trim().length === 0) {
        setSummaryMode('edit');
      }
      if (taskRecord.summary.trim().length > 0) {
        setSummaryMode('preview');
      }
    }
  }, [taskRecord]);

  if (taskRecord === undefined) {
    return (
      <aside className="wb-detail wb-detail--empty" aria-label="任务详情面板">
        <antd.Empty description="点选中间任一任务卡片，即可编辑属性、阅读方案简报与追加时间线进展" />
      </aside>
    );
  }

  let detailClassName = 'wb-detail';
  if (isMobileDrawer === true) {
    detailClassName = 'wb-detail wb-detail--drawer';
  }

  const effectiveQuadrant = utils.getEffectiveQuadrant(taskRecord);
  const showHabitCard = utils.isHabitCapableTask(taskRecord);
  const recentDays = utils.getRecentDateCells(todayStr, 7);
  const streakDays = utils.getHabitStreakDays(taskRecord.checkIns, todayStr);
  const checkInSet = new Set(taskRecord.checkIns ?? []);

  const checkedToday = checkInSet.has(todayStr);
  let todayHabitBtnType: 'primary' | 'default' = 'default';
  let todayHabitBtnLabel = '今日打卡';
  if (checkedToday) {
    todayHabitBtnType = 'primary';
    todayHabitBtnLabel = '✓ 今日已打卡';
  }
  let copySummaryIcon = <antdIcons.CopyOutlined />;
  if (copiedSummary) {
    copySummaryIcon = <antdIcons.CheckOutlined />;
  }

  const orderedEvents = [...taskRecord.events];
  if (eventOrder === 'desc') {
    orderedEvents.reverse();
  }

  /**
   * 校验并提交任务标题修改，空标题回滚到原值。
   */
  const saveTitleChange = async (): Promise<void> => {
    const cleaned = titleDraft.trim();
    if (cleaned.length === 0) {
      setTitleDraft(taskRecord.title);
      return;
    }
    if (cleaned === taskRecord.title) return;

    await onPatchTask(taskRecord.id, { title: cleaned, by: 'boss' });
  };

  /**
   * 提交方案简报内容并切回 Markdown 预览态。
   */
  const saveSummaryChange = async (): Promise<void> => {
    await onPatchTask(taskRecord.id, { summary: summaryDraft, by: 'boss' });
    setSummaryMode('preview');
  };

  /**
   * 提交底部时间线事件，成功后清空输入框。
   */
  const submitTimelineEvent = async (): Promise<void> => {
    const cleanedText = newEventText.trim();
    if (cleanedText.length === 0 && newEventKind !== 'heartbeat') return;

    const ok = await onAppendEvent(taskRecord.id, {
      kind: newEventKind,    /** 事件类型 */
      text: cleanedText,     /** 事件正文 */
      by: 'boss',            /** 操作人 */
    });
    if (ok) {
      setNewEventText('');
    }
  };

  /**
   * 复制方案简报 Markdown 全文并显示短暂成功反馈。
   */
  const copySummaryText = async (): Promise<void> => {
    const ok = await copyTextSafe(taskRecord.summary);
    if (ok) {
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 1500);
    }
  };

  return (
    <aside className={detailClassName} aria-label="任务详情面板">
      <header className="wb-detail__head">
        {isMobileDrawer === true && onBackToList !== undefined && (
          <antd.Button
            size="small"
            className="wb-detail__back-btn"
            icon={<antdIcons.ArrowLeftOutlined />}
            onClick={onBackToList}
          >
            返回列表
          </antd.Button>
        )}
        <antd.Input
          value={titleDraft}
          variant="borderless"
          className="wb-detail__title-input"
          style={{ fontSize: 16, fontWeight: 700, paddingInline: 4 }}
          onChange={(ev) => setTitleDraft(ev.target.value)}
          onBlur={() => void saveTitleChange()}
          onPressEnter={() => void saveTitleChange()}
        />
        <antd.Popconfirm
          title="确认删除这张任务卡？"
          description="删除后不可恢复，确定继续吗？"
          okText="确认删除"
          cancelText="取消"
          onConfirm={() => void onDeleteTask(taskRecord.id)}
        >
          <antd.Button danger type="text" icon={<antdIcons.DeleteOutlined />} aria-label="删除任务" />
        </antd.Popconfirm>
      </header>

      <div className="wb-detail__scroll">
        {lockConflictError !== undefined && (
          <antd.Alert
            type="error"
            showIcon
            closable
            title="409 占坑防撞锁拦截"
            description={lockConflictError}
            onClose={onClearConflictError}
          />
        )}

        {taskRecord.status === 'pending_decision' && (
          <antd.Alert
            type="warning"
            showIcon
            title={`该任务正在等待老板拍板（${utils.formatPendingWaitLabel(waitMs)}）`}
          />
        )}

        {taskRecord.humanOnly && (
          <antd.Alert
            type="info"
            showIcon
            title="🔒 已开启「仅人工确认」（禁止 AI 代点完成或自动巡检）"
          />
        )}

        {/* 属性实时编辑区 */}
        <section className="wb-detail__props" aria-label="任务核心属性">
          <div className="wb-prop-field">
            <span className="wb-prop-label">执行主体</span>
            <antd.Select
              size="small"
              value={taskRecord.executor}
              disabled={taskRecord.humanOnly}
              aria-label="编辑任务执行主体"
              options={[...utils.EXECUTOR_SELECT_OPTIONS]}
              onChange={(nextExec) => {
                if (nextExec === 'human') {
                  void onPatchTask(taskRecord.id, { executor: 'human', patrol: 'none', by: 'boss' });
                  return;
                }
                void onPatchTask(taskRecord.id, { executor: 'bot', by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">巡检模式</span>
            <antd.Select
              size="small"
              value={taskRecord.patrol}
              disabled={taskRecord.humanOnly || taskRecord.executor === 'human'}
              aria-label="编辑任务巡检模式"
              options={[...utils.PATROL_SELECT_OPTIONS]}
              onChange={(nextPatrol) => void onPatchTask(taskRecord.id, { patrol: nextPatrol, by: 'boss' })}
            />
          </div>

          <div className="wb-prop-field wb-prop-field--full">
            <div className="wb-human-lock-box">
              <div className="wb-human-lock-box__text">
                <span className="wb-prop-label">🔒 仅人工确认（禁止 AI 代点）</span>
                <span className="wb-human-lock-box__hint">
                  开启后锁定为人工执行、关闭巡检，并拦截 AI/bot 的 403 越权修改
                </span>
              </div>
              <antd.Switch
                size="small"
                checked={taskRecord.humanOnly}
                aria-label="仅人工确认开关"
                onChange={(checked) => {
                  if (checked) {
                    void onPatchTask(taskRecord.id, {
                      humanOnly: true,
                      executor: 'human',
                      patrol: 'none',
                      by: 'boss',
                    });
                    return;
                  }
                  void onPatchTask(taskRecord.id, { humanOnly: false, by: 'boss' });
                }}
              />
            </div>
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">状态</span>
            <antd.Select
              size="small"
              value={taskRecord.status}
              options={utils.STATUS_META_LIST.map((st) => ({
                value: st.key,                    /** 状态键值 */
                label: `${st.icon} ${st.label}`,  /** 状态中文展示文本 */
              }))}
              onChange={(nextStatus) => void onPatchTask(taskRecord.id, { status: nextStatus, by: 'boss' })}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">优先级</span>
            <antd.Select
              size="small"
              value={taskRecord.priority}
              options={[
                { value: 'P0', label: '🔴 P0 紧急最高' },
                { value: 'P1', label: '🟠 P1 重要推进' },
                { value: 'P2', label: '🔵 P2 常规排期' },
              ]}
              onChange={(nextPrio) => void onPatchTask(taskRecord.id, { priority: nextPrio, by: 'boss' })}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">四象限</span>
            <antd.Select
              size="small"
              value={effectiveQuadrant}
              options={utils.QUADRANT_META_LIST.map((qMeta) => ({
                value: qMeta.key,                             /** 象限键值 */
                label: `${qMeta.code} · ${qMeta.label}`,      /** 象限编号与中文名称 */
              }))}
              onChange={(nextQuad) => {
                const suggestedPrio = utils.QUADRANT_META_MAP[nextQuad].defaultPriority;
                void onPatchTask(taskRecord.id, { quadrant: nextQuad, priority: suggestedPrio, by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">所属清单</span>
            <antd.Select
              size="small"
              value={taskRecord.list ?? '工作任务'}
              options={taskLists.map((listDef) => ({
                value: listDef.name,                              /** 清单名称 */
                label: `${listDef.icon ?? '📋'} ${listDef.name}`, /** 带图标的清单选项 */
              }))}
              onChange={(nextList) => void onPatchTask(taskRecord.id, { list: nextList, by: 'boss' })}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">负责人 / AI 节点</span>
            <antd.Input
              size="small"
              value={ownerDraft}
              placeholder="如 Agent-A / Agent-B"
              onChange={(ev) => setOwnerDraft(ev.target.value)}
              onBlur={() => {
                if (ownerDraft.trim() !== taskRecord.owner) {
                  void onPatchTask(taskRecord.id, { owner: ownerDraft.trim(), by: 'boss' });
                }
              }}
              onPressEnter={() => void onPatchTask(taskRecord.id, { owner: ownerDraft.trim(), by: 'boss' })}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">到期日期 (YYYY-MM-DD)</span>
            <antd.Input
              size="small"
              type="date"
              value={taskRecord.dueDate ?? ''}
              onChange={(ev) => {
                const rawDate = ev.target.value.trim();
                let nextDueDate: string | null = rawDate;
                if (rawDate.length === 0) {
                  nextDueDate = null;
                }
                void onPatchTask(taskRecord.id, { dueDate: nextDueDate, by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">执行会话 sessionId</span>
            <antd.Input
              size="small"
              value={sessionDraft}
              placeholder="可选绑定会话 ID"
              onChange={(ev) => setSessionDraft(ev.target.value)}
              onBlur={() => {
                const nextSessionVal = sessionDraft.trim();
                const currentSessionVal = taskRecord.sessionId ?? '';
                if (nextSessionVal !== currentSessionVal) {
                  let nullableSession: string | null = nextSessionVal;
                  if (nextSessionVal.length === 0) {
                    nullableSession = null;
                  }
                  void onPatchTask(taskRecord.id, { sessionId: nullableSession, by: 'boss' });
                }
              }}
              onPressEnter={() => {
                const nextSessionVal = sessionDraft.trim();
                let nullableSession: string | null = nextSessionVal;
                if (nextSessionVal.length === 0) {
                  nullableSession = null;
                }
                void onPatchTask(taskRecord.id, { sessionId: nullableSession, by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field">
            <span className="wb-prop-label">源会话 originSessionId</span>
            <antd.Input
              size="small"
              value={originSessionDraft}
              placeholder="可选来源会话 ID"
              onChange={(ev) => setOriginSessionDraft(ev.target.value)}
              onBlur={() => {
                const nextOriginVal = originSessionDraft.trim();
                const currentOriginVal = taskRecord.originSessionId ?? '';
                if (nextOriginVal !== currentOriginVal) {
                  let nullableOrigin: string | null = nextOriginVal;
                  if (nextOriginVal.length === 0) {
                    nullableOrigin = null;
                  }
                  void onPatchTask(taskRecord.id, { originSessionId: nullableOrigin, by: 'boss' });
                }
              }}
              onPressEnter={() => {
                const nextOriginVal = originSessionDraft.trim();
                let nullableOrigin: string | null = nextOriginVal;
                if (nextOriginVal.length === 0) {
                  nullableOrigin = null;
                }
                void onPatchTask(taskRecord.id, { originSessionId: nullableOrigin, by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field wb-prop-field--full">
            <span className="wb-prop-label">占坑互斥锁 lockTags（逗号分隔）</span>
            <antd.Input
              size="small"
              prefix={<antdIcons.LockOutlined />}
              value={locksDraft}
              placeholder="如 repo:jimubots, port:30184"
              onChange={(ev) => setLocksDraft(ev.target.value)}
              onBlur={() => {
                const nextLocks = utils.splitCommaTags(locksDraft);
                if (JSON.stringify(nextLocks) !== JSON.stringify(taskRecord.lockTags)) {
                  void onPatchTask(taskRecord.id, { lockTags: nextLocks, by: 'boss' });
                }
              }}
              onPressEnter={() => {
                const nextLocks = utils.splitCommaTags(locksDraft);
                void onPatchTask(taskRecord.id, { lockTags: nextLocks, by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field wb-prop-field--full">
            <span className="wb-prop-label">标签 tags（逗号分隔）</span>
            <antd.Input
              size="small"
              value={tagsDraft}
              placeholder="如 清单版, P0重点"
              onChange={(ev) => setTagsDraft(ev.target.value)}
              onBlur={() => {
                const nextTags = utils.splitCommaTags(tagsDraft);
                if (JSON.stringify(nextTags) !== JSON.stringify(taskRecord.tags ?? [])) {
                  void onPatchTask(taskRecord.id, { tags: nextTags, by: 'boss' });
                }
              }}
              onPressEnter={() => {
                const nextTags = utils.splitCommaTags(tagsDraft);
                void onPatchTask(taskRecord.id, { tags: nextTags, by: 'boss' });
              }}
            />
          </div>

          <div className="wb-prop-field wb-prop-field--full">
            <span className="wb-prop-label">验收标准 doneCriteria</span>
            <antd.Input
              size="small"
              value={criteriaDraft}
              placeholder="可验证的完成判据…"
              onChange={(ev) => setCriteriaDraft(ev.target.value)}
              onBlur={() => {
                if (criteriaDraft.trim() !== taskRecord.doneCriteria) {
                  void onPatchTask(taskRecord.id, { doneCriteria: criteriaDraft.trim(), by: 'boss' });
                }
              }}
              onPressEnter={() => void onPatchTask(taskRecord.id, { doneCriteria: criteriaDraft.trim(), by: 'boss' })}
            />
          </div>
        </section>

        {/* 习惯打卡近 7 天轨迹 */}
        {showHabitCard && (
          <section className="wb-section-card" aria-label="习惯打卡记录">
            <div className="wb-section-card__head">
              <span className="wb-section-card__title">
                🔥 习惯打卡 · 连续 {String(streakDays)} 天（累计 {String(checkInSet.size)} 次）
              </span>
              <antd.Button
                size="small"
                type={todayHabitBtnType}
                onClick={() => void onToggleCheckIn(taskRecord.id, todayStr)}
              >
                {todayHabitBtnLabel}
              </antd.Button>
            </div>
            <div className="wb-habit-days">
              {recentDays.map((dayCell) => {
                const isChecked = checkInSet.has(dayCell.dateStr);
                return (
                  <button
                    key={dayCell.dateStr}
                    type="button"
                    className="wb-habit-day-btn"
                    data-checked={isChecked}
                    onClick={() => void onToggleCheckIn(taskRecord.id, dayCell.dateStr)}
                  >
                    {dayCell.isToday && '今天'}
                    {!dayCell.isToday && dayCell.shortLabel}
                    {isChecked && ' ✓'}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 方案简报（Markdown 美观预览 / 编辑切换） */}
        <section className="wb-section-card" aria-label="方案简报">
          <div className="wb-section-card__head">
            <span className="wb-section-card__title">📄 方案简报</span>
            <antd.Space size={6}>
              <antd.Button
                size="small"
                icon={copySummaryIcon}
                onClick={() => void copySummaryText()}
              >
                {copiedSummary && '已复制'}
                {!copiedSummary && '复制'}
              </antd.Button>
              <antd.Segmented
                size="small"
                value={summaryMode}
                options={[
                  { value: 'preview', label: '预览', icon: <antdIcons.EyeOutlined /> },
                  { value: 'edit', label: '编辑', icon: <antdIcons.EditOutlined /> },
                ]}
                onChange={(nextMode) => setSummaryMode(nextMode as 'preview' | 'edit')}
              />
            </antd.Space>
          </div>

          {summaryMode === 'preview' && taskRecord.summary.trim().length === 0 && (
            <antd.Empty
              image={antd.Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无方案简报，点右上「编辑」添加 Markdown 方案、表格或任务清单"
            />
          )}

          {summaryMode === 'preview' && taskRecord.summary.trim().length > 0 && (
            <MarkdownPreview markdownText={taskRecord.summary} />
          )}

          {summaryMode === 'edit' && (
            <>
              <antd.Input.TextArea
                rows={6}
                value={summaryDraft}
                placeholder="支持 Markdown 标题、表格、代码块与任务清单（- [ ] ...）…"
                onChange={(ev) => setSummaryDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
                    ev.preventDefault();
                    void saveSummaryChange();
                  }
                }}
              />
              <antd.Space>
                <antd.Button type="primary" size="small" onClick={() => void saveSummaryChange()}>
                  保存简报
                </antd.Button>
                <antd.Button
                  size="small"
                  onClick={() => {
                    setSummaryDraft(taskRecord.summary);
                    setSummaryMode('preview');
                  }}
                >
                  取消
                </antd.Button>
              </antd.Space>
            </>
          )}
        </section>

        {/* 时间线动态流 */}
        <section className="wb-section-card" aria-label="时间线动态流">
          <div className="wb-section-card__head">
            <span className="wb-section-card__title">
              🕒 时间线动态 ({String(taskRecord.events.length)})
            </span>
            <antd.Segmented
              size="small"
              value={eventOrder}
              options={[
                { value: 'desc', label: '最新在前' },
                { value: 'asc', label: '正序' },
              ]}
              onChange={(nextOrder) => setEventOrder(nextOrder as 'desc' | 'asc')}
            />
          </div>

          {orderedEvents.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--wb-text-muted)' }}>暂无事件记录</div>
          )}

          {orderedEvents.length > 0 && (
            <div className="wb-events-list">
              {orderedEvents.map((eventItem, idx) => (
                <div key={`${String(eventItem.at)}-${String(idx)}`} className="wb-event-item">
                  <div className="wb-event-item__meta">
                    <div className="wb-event-item__left">
                      <antd.Tag style={{ marginInlineEnd: 0 }}>
                        {utils.EVENT_KIND_LABELS[eventItem.kind] ?? eventItem.kind}
                      </antd.Tag>
                      <strong>{eventItem.by}</strong>
                    </div>
                    <span>{utils.formatEventTime(eventItem.at)}</span>
                  </div>
                  <MarkdownPreview markdownText={eventItem.text} />
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* 底部追加事件输入框 */}
      <div className="wb-event-composer">
        <antd.Input.TextArea
          rows={2}
          value={newEventText}
          placeholder="输入进展备注或心跳说明，Ctrl+Enter 追加到时间线…"
          onChange={(ev) => setNewEventText(ev.target.value)}
          onKeyDown={(ev) => {
            if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
              ev.preventDefault();
              void submitTimelineEvent();
            }
          }}
        />
        <div className="wb-event-composer__foot">
          <antd.Select
            size="small"
            value={newEventKind}
            style={{ width: 136 }}
            options={[...EVENT_KIND_OPTIONS]}
            onChange={(nextKind) => setNewEventKind(nextKind)}
          />
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.SendOutlined />}
            onClick={() => void submitTimelineEvent()}
          >
            追加事件
          </antd.Button>
        </div>
      </div>
    </aside>
  );
}

/** 远端访问令牌弹窗属性。 */
interface TokenAuthModalProps {
  readonly open: boolean;                                /** 是否打开 */
  readonly onSubmitToken: (tokenVal: string) => void;    /** 提交令牌回调 */
  readonly onCancel: () => void;                         /** 关闭弹窗回调 */
}

/**
 * 远端无令牌返回 401 时弹出的令牌输入框。
 * @param props 组件属性。
 * @returns AntD Modal 组件。
 */
function TokenAuthModal(props: TokenAuthModalProps): react.JSX.Element {
  const [tokenInput, setTokenInput] = react.useState(() => api.getSavedAuthToken());

  return (
    <antd.Modal
      open={props.open}
      title="需要远端访问令牌 (SEC-01)"
      okText="保存并重试"
      cancelText="取消"
      onOk={() => props.onSubmitToken(tokenInput)}
      onCancel={props.onCancel}
    >
      <p style={{ marginBottom: 10 }}>
        当前访问来自非本机地址，请输入服务端启动时设置的 `--token` 令牌：
      </p>
      <antd.Input.Password
        value={tokenInput}
        placeholder="输入 Bearer 令牌…"
        onChange={(ev) => setTokenInput(ev.target.value)}
        onPressEnter={() => props.onSubmitToken(tokenInput)}
      />
    </antd.Modal>
  );
}

/** 新建任务抽屉组件属性。 */
interface CreateTaskDrawerProps {
  readonly open: boolean;                                                       /** 是否打开抽屉 */
  readonly isMobileViewport: boolean;                                           /** 是否为移动端窄屏 */
  readonly defaultExecutor: types.ControlTaskExecutor;                          /** 初始执行主体 */
  readonly defaultListName: string;                                             /** 初始清单名称 */
  readonly defaultQuadrant?: types.ControlTaskQuadrant;                         /** 初始四象限 */
  readonly taskLists: readonly types.TaskListDef[];                             /** 可选清单分组 */
  readonly onClose: () => void;                                                 /** 关闭抽屉回调 */
  readonly onSubmitCreate: (payload: types.CreateTaskPayload) => Promise<boolean>; /** 提交新建任务 */
}

/**
 * 完整新建任务抽屉：支持选择执行主体（人工 / AI）、巡检模式（不巡检 / 观察 / 自动巡检）、
 * 「仅人工确认（禁止 AI 代点）」开关、会话绑定与验收标准。
 * @param props 组件属性。
 * @returns AntD Drawer 组件。
 */
function CreateTaskDrawer(props: CreateTaskDrawerProps): react.JSX.Element {
  const {
    open,
    isMobileViewport,
    defaultExecutor,
    defaultListName,
    defaultQuadrant,
    taskLists,
    onClose,
    onSubmitCreate,
  } = props;

  const [title, setTitle] = react.useState('');
  const [executor, setExecutor] = react.useState<types.ControlTaskExecutor>(defaultExecutor);
  const [patrol, setPatrol] = react.useState<types.ControlTaskPatrolMode>('none');
  const [humanOnly, setHumanOnly] = react.useState(false);
  const [status, setStatus] = react.useState<types.ControlTaskStatus>('ready');
  const [priority, setPriority] = react.useState<types.ControlTaskPriority>('P1');
  const [quadrant, setQuadrant] = react.useState<types.ControlTaskQuadrant | undefined>(defaultQuadrant);
  const [listName, setListName] = react.useState(defaultListName);
  const [owner, setOwner] = react.useState('');
  const [dueDate, setDueDate] = react.useState('');
  const [locksText, setLocksText] = react.useState('');
  const [tagsText, setTagsText] = react.useState('');
  const [sessionId, setSessionId] = react.useState('');
  const [originSessionId, setOriginSessionId] = react.useState('');
  const [doneCriteria, setDoneCriteria] = react.useState('');
  const [summary, setSummary] = react.useState('');
  const [submitting, setSubmitting] = react.useState(false);

  react.useEffect(() => {
    if (!open) return;

    setTitle('');
    setExecutor(defaultExecutor);
    setPatrol('none');
    setHumanOnly(false);
    setStatus('ready');
    setPriority('P1');
    setQuadrant(defaultQuadrant);
    setListName(defaultListName);
    setOwner('');
    setDueDate('');
    setLocksText('');
    setTagsText('');
    setSessionId('');
    setOriginSessionId('');
    setDoneCriteria('');
    setSummary('');
  }, [open, defaultExecutor, defaultListName, defaultQuadrant]);

  let drawerSize: string | number = 460;
  if (isMobileViewport) {
    drawerSize = '100%';
  }

  /**
   * 校验必填标题并提交抽屉内组装的完整新建任务载荷。
   */
  const handleConfirmCreate = async (): Promise<void> => {
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0 || submitting) return;

    setSubmitting(true);
    try {
      let targetKind: types.ControlTaskKind = 'task';
      if (listName === '日常习惯') {
        targetKind = 'habit';
      }

      const ok = await onSubmitCreate({
        title: cleanTitle,
        summary: summary.trim(),
        status,
        priority,
        executor,
        patrol,
        humanOnly,
        owner: owner.trim(),
        sessionId: sessionId.trim() || null,
        originSessionId: originSessionId.trim() || null,
        lockTags: utils.splitCommaTags(locksText),
        tags: utils.splitCommaTags(tagsText),
        list: listName,
        quadrant,
        doneCriteria: doneCriteria.trim(),
        dueDate: dueDate.trim() || null,
        kind: targetKind,
        by: 'boss',
      });
      if (ok) {
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <antd.Drawer
      open={open}
      size={drawerSize}
      placement="right"
      title="新建任务"
      onClose={onClose}
      footer={
        <div className="wb-drawer-footer">
          <antd.Button onClick={onClose}>取消</antd.Button>
          <antd.Button
            type="primary"
            loading={submitting}
            disabled={title.trim().length === 0}
            onClick={() => void handleConfirmCreate()}
          >
            创建任务
          </antd.Button>
        </div>
      }
    >
      <div className="wb-drawer-form">
        <div className="wb-prop-field wb-prop-field--full">
          <span className="wb-prop-label">任务标题（必填）</span>
          <antd.Input
            value={title}
            placeholder="输入清晰可执行的任务标题…"
            onChange={(ev) => setTitle(ev.target.value)}
            onPressEnter={() => void handleConfirmCreate()}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">执行主体</span>
          <antd.Select
            value={executor}
            disabled={humanOnly}
            aria-label="抽屉选择执行主体"
            options={[...utils.EXECUTOR_SELECT_OPTIONS]}
            onChange={(nextExec) => {
              setExecutor(nextExec);
              if (nextExec === 'human') {
                setPatrol('none');
              }
            }}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">巡检模式</span>
          <antd.Select
            value={patrol}
            disabled={humanOnly || executor === 'human'}
            aria-label="抽屉选择巡检模式"
            options={[...utils.PATROL_SELECT_OPTIONS]}
            onChange={(nextPatrol) => setPatrol(nextPatrol)}
          />
        </div>

        <div className="wb-prop-field wb-prop-field--full">
          <div className="wb-human-lock-box">
            <div className="wb-human-lock-box__text">
              <span className="wb-prop-label">🔒 仅人工确认（禁止 AI 代点）</span>
              <span className="wb-human-lock-box__hint">
                开启后自动设为人工任务并关闭巡检，拦截 AI 越权操作
              </span>
            </div>
            <antd.Switch
              checked={humanOnly}
              aria-label="抽屉仅人工确认开关"
              onChange={(checked) => {
                setHumanOnly(checked);
                if (checked) {
                  setExecutor('human');
                  setPatrol('none');
                }
              }}
            />
          </div>
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">初始状态</span>
          <antd.Select
            value={status}
            options={utils.STATUS_META_LIST.filter((st) => st.key !== 'cancelled').map((st) => ({
              value: st.key,                    /** 状态枚举值 */
              label: `${st.icon} ${st.label}`,  /** 状态中文展示文本 */
            }))}
            onChange={(nextStatus) => setStatus(nextStatus)}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">优先级</span>
          <antd.Select
            value={priority}
            options={[
              { value: 'P0', label: '🔴 P0 紧急最高' },
              { value: 'P1', label: '🟠 P1 重要推进' },
              { value: 'P2', label: '🔵 P2 常规排期' },
            ]}
            onChange={(nextPrio) => setPriority(nextPrio)}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">所属清单</span>
          <antd.Select
            value={listName}
            options={taskLists.map((listDef) => ({
              value: listDef.name,                              /** 清单名称 */
              label: `${listDef.icon ?? '📋'} ${listDef.name}`, /** 带图标的清单选项 */
            }))}
            onChange={(nextList) => setListName(nextList)}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">四象限</span>
          <antd.Select
            allowClear
            placeholder="按优先级自动"
            value={quadrant}
            options={utils.QUADRANT_META_LIST.map((qMeta) => ({
              value: qMeta.key,                             /** 象限编码 */
              label: `${qMeta.code} · ${qMeta.label}`,      /** 象限中文名 */
            }))}
            onChange={(nextQuad) => setQuadrant(nextQuad)}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">负责人 / AI 节点</span>
          <antd.Input value={owner} placeholder="如 Agent-A / 个人" onChange={(ev) => setOwner(ev.target.value)} />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">到期日期</span>
          <antd.Input type="date" value={dueDate} onChange={(ev) => setDueDate(ev.target.value)} />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">执行会话 sessionId</span>
          <antd.Input
            value={sessionId}
            placeholder="可选绑定会话 ID"
            onChange={(ev) => setSessionId(ev.target.value)}
          />
        </div>

        <div className="wb-prop-field">
          <span className="wb-prop-label">源会话 originSessionId</span>
          <antd.Input
            value={originSessionId}
            placeholder="可选来源会话 ID"
            onChange={(ev) => setOriginSessionId(ev.target.value)}
          />
        </div>

        <div className="wb-prop-field wb-prop-field--full">
          <span className="wb-prop-label">占坑互斥锁 lockTags（逗号分隔）</span>
          <antd.Input
            value={locksText}
            placeholder="如 repo:jimubots, port:30184"
            onChange={(ev) => setLocksText(ev.target.value)}
          />
        </div>

        <div className="wb-prop-field wb-prop-field--full">
          <span className="wb-prop-label">标签 tags（逗号分隔）</span>
          <antd.Input value={tagsText} placeholder="如 清单版, 巡检" onChange={(ev) => setTagsText(ev.target.value)} />
        </div>

        <div className="wb-prop-field wb-prop-field--full">
          <span className="wb-prop-label">验收标准 doneCriteria</span>
          <antd.Input
            value={doneCriteria}
            placeholder="可验证的完成判据…"
            onChange={(ev) => setDoneCriteria(ev.target.value)}
          />
        </div>

        <div className="wb-prop-field wb-prop-field--full">
          <span className="wb-prop-label">方案简报（支持 Markdown）</span>
          <antd.Input.TextArea
            rows={4}
            value={summary}
            placeholder="任务详细方案、约束或备注…"
            onChange={(ev) => setSummary(ev.target.value)}
          />
        </div>
      </div>
    </antd.Drawer>
  );
}

/** 工作台主体组件属性。 */
interface WorkbenchBodyProps {
  readonly themeMode: types.WorkbenchThemeMode;                /** 当前主题模式 */
  readonly onToggleTheme: (nextDark: boolean) => void;         /** 切换深浅主题回调 */
}

/**
 * 工作台内部主容器（挂载在 AntD App 上下文内以使用 message 提示）。
 * @param props 组件属性。
 * @returns 完整桌面三栏或手机端响应式工作台布局。
 */
function WorkbenchBody(props: WorkbenchBodyProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const isMobileViewport = useIsMobileViewport();
  const isSubpathMounted = utils.isWorkbenchSubpathMounted();
  const [snapshot, setSnapshot] = react.useState<types.TaskBoardSnapshot | undefined>(undefined);
  const [activeScope, setActiveScope] = react.useState<types.WorkbenchScope>({ kind: 'smart', key: 'all' });
  const [executorFilter, setExecutorFilter] = react.useState<types.ExecutorFilterMode>('all');
  const [searchKeyword, setSearchKeyword] = react.useState('');
  const [priorityFilter, setPriorityFilter] = react.useState<'all' | types.ControlTaskPriority>('all');
  const [selectedTaskId, setSelectedTaskId] = react.useState<string | undefined>(undefined);
  const [lockConflictError, setLockConflictError] = react.useState<string | undefined>(undefined);
  const [loading, setLoading] = react.useState(true);
  const [syncingMain, setSyncingMain] = react.useState(false);
  const [createDrawerOpen, setCreateDrawerOpen] = react.useState(false);
  const [authModalOpen, setAuthModalOpen] = react.useState(false);
  const [mobileNavOpen, setMobileNavOpen] = react.useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = react.useState(false);

  const importFileInputRef = react.useRef<HTMLInputElement | null>(null);
  const todayStr = utils.getLocalDateStr();

  /**
   * 刷新工作台任务板完整快照并维护选中焦点。
   * @param preferSelectId 可选指定刷新后保留或跳转的任务 ID。
   */
  const refreshBoard = react.useCallback(
    async (preferSelectId?: string): Promise<void> => {
      setLoading(true);
      try {
        const boardData = await api.fetchTaskBoard();
        setSnapshot(boardData);
        setSelectedTaskId((currentId) => {
          if (preferSelectId !== undefined) return preferSelectId;

          if (currentId !== undefined && boardData.tasks.some((taskEntry) => taskEntry.id === currentId)) {
            return currentId;
          }
          return boardData.tasks[0]?.id;
        });
      } catch (fetchError: unknown) {
        void message.error(`加载失败：${getReadableError(fetchError)}`);
      } finally {
        setLoading(false);
      }
    },
    [message],
  );

  react.useEffect(() => {
    void refreshBoard();
  }, [refreshBoard]);

  react.useEffect(() => {
    const onUnauthorized = (): void => setAuthModalOpen(true);
    window.addEventListener('workbench:unauthorized', onUnauthorized);
    return () => window.removeEventListener('workbench:unauthorized', onUnauthorized);
  }, []);

  //M 切回桌面端宽屏时自动关闭移动端抽屉状态，避免状态残留。
  react.useEffect(() => {
    if (!isMobileViewport) {
      setMobileNavOpen(false);
      setMobileDetailOpen(false);
    }
  }, [isMobileViewport]);

  const allTasks = snapshot?.tasks ?? [];
  const executorCounts = react.useMemo(() => {
    return utils.countTasksByExecutor(allTasks, activeScope, searchKeyword, priorityFilter);
  }, [allTasks, activeScope, searchKeyword, priorityFilter]);

  const visibleTasks = react.useMemo(() => {
    return allTasks.filter((taskEntry) =>
      utils.matchesWorkbenchViewFilter(taskEntry, activeScope, searchKeyword, priorityFilter, executorFilter),
    );
  }, [allTasks, activeScope, searchKeyword, priorityFilter, executorFilter]);

  const selectedTask = allTasks.find((taskEntry) => taskEntry.id === selectedTaskId);
  const scopeMeta = utils.getScopeTitleMeta(activeScope, snapshot?.lists ?? []);
  let selectedWaitMs = 0;
  if (selectedTask !== undefined) {
    selectedWaitMs = snapshot?.pendingWaitMsById[selectedTask.id] ?? 0;
  }

  let defaultCreateExecutor: types.ControlTaskExecutor = 'human';
  if (executorFilter === 'bot') {
    defaultCreateExecutor = 'bot';
  }
  let defaultCreateList = '工作任务';
  if (activeScope.kind === 'list') {
    defaultCreateList = activeScope.listName;
  }
  let defaultCreateQuadrant: types.ControlTaskQuadrant | undefined;
  if (activeScope.kind === 'quadrant') {
    defaultCreateQuadrant = activeScope.quadrant;
  }

  /**
   * 创建任务并刷新任务板（409 撞锁时在详情区展示冲突明细）。
   * @param payload 新建任务参数。
   * @returns 创建是否成功。
   */
  const handleCreateTask = async (payload: types.CreateTaskPayload): Promise<boolean> => {
    try {
      setLockConflictError(undefined);
      const createResult = await api.createTask(payload);
      void message.success('任务已创建');
      await refreshBoard(createResult.task.id);
      return true;
    } catch (createError: unknown) {
      if (createError instanceof api.WorkbenchApiError && createError.statusCode === 409) {
        setLockConflictError(createError.message);
      }
      void message.error(getReadableError(createError));
      return false;
    }
  };

  /**
   * 创建任务包装器（供极速录入框调用）。
   * @param payload 新建任务参数。
   */
  const handleQuickCreateTask = async (payload: types.CreateTaskPayload): Promise<void> => {
    await handleCreateTask(payload);
  };

  /**
   * 触发与主服务 `tasks` 表的双向同步（主服务离线时平滑提示并保持本地运行）。
   */
  const handleSyncMainTasks = async (): Promise<void> => {
    if (syncingMain) return;

    setSyncingMain(true);
    try {
      const syncResult = await api.syncMainTasks('both');
      if (!syncResult.online || !syncResult.synced) {
        void message.info(syncResult.message);
        return;
      }
      void message.success(syncResult.message);
      await refreshBoard();
    } catch (syncError: unknown) {
      void message.error(`同步异常：${getReadableError(syncError)}`);
    } finally {
      setSyncingMain(false);
    }
  };

  /**
   * 局部更新任务字段并刷新工作台快照。
   * @param taskId 目标任务 ID。
   * @param patch 变更字段集合。
   * @returns 更新是否成功。
   */
  const handlePatchTask = async (taskId: string, patch: types.PatchTaskPayload): Promise<boolean> => {
    try {
      setLockConflictError(undefined);
      await api.patchTask(taskId, patch);
      await refreshBoard(taskId);
      return true;
    } catch (patchError: unknown) {
      if (patchError instanceof api.WorkbenchApiError && patchError.statusCode === 409) {
        setLockConflictError(patchError.message);
      }
      void message.error(getReadableError(patchError));
      return false;
    }
  };

  /**
   * 快捷勾选任务完成或恢复为可执行态。
   * @param taskRecord 目标任务对象。
   */
  const handleToggleDone = async (taskRecord: types.ControlTask): Promise<void> => {
    let nextStatus: types.ControlTaskStatus = 'done';
    if (taskRecord.status === 'done') {
      nextStatus = 'ready';
    }
    await handlePatchTask(taskRecord.id, { status: nextStatus, by: 'boss' });
  };

  /**
   * 为指定任务追加时间线事件。
   * @param taskId 目标任务 ID。
   * @param payload 事件类型与正文。
   * @returns 追加是否成功。
   */
  const handleAppendEvent = async (taskId: string, payload: types.AppendEventPayload): Promise<boolean> => {
    try {
      await api.appendTaskEvent(taskId, payload);
      void message.success('已追加时间线事件');
      await refreshBoard(taskId);
      return true;
    } catch (eventError: unknown) {
      void message.error(getReadableError(eventError));
      return false;
    }
  };

  /**
   * 切换习惯任务指定日期（默认今天）的打卡状态。
   * @param taskId 目标任务 ID。
   * @param dateStr 可选 YYYY-MM-DD 日期。
   */
  const handleToggleCheckIn = async (taskId: string, dateStr?: string): Promise<void> => {
    try {
      await api.toggleTaskCheckIn(taskId, dateStr);
      void message.success('打卡状态已更新');
      await refreshBoard(taskId);
    } catch (checkError: unknown) {
      void message.error(getReadableError(checkError));
    }
  };

  /**
   * 永久删除任务卡并自动退回手机端详情抽屉。
   * @param taskId 目标任务 ID。
   */
  const handleDeleteTask = async (taskId: string): Promise<void> => {
    try {
      await api.deleteTask(taskId);
      setMobileDetailOpen(false);
      void message.success('任务已删除');
      await refreshBoard();
    } catch (deleteError: unknown) {
      void message.error(getReadableError(deleteError));
    }
  };

  /**
   * 新建自定义清单分组并切换到该清单视图。
   * @param listName 清单名称。
   */
  const handleCreateList = async (listName: string): Promise<void> => {
    try {
      await api.createTaskList({ name: listName, icon: '📋' });
      void message.success(`已新建清单「${listName}」`);
      await refreshBoard();
      setActiveScope({ kind: 'list', listName });
      setMobileNavOpen(false);
    } catch (listError: unknown) {
      void message.error(getReadableError(listError));
    }
  };

  /**
   * 处理浏览器本地选择 control-plane-tasks.json 导入副本。
   * @param ev 文件输入框变更事件。
   */
  const handleImportJsonFile = async (ev: react.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const pickedFile = ev.target.files?.[0];
    ev.target.value = '';
    if (pickedFile === undefined) return;

    try {
      const fileText = await pickedFile.text();
      const parsedSnapshot = JSON.parse(fileText) as unknown;
      const imported = await api.importTasksSnapshot(parsedSnapshot, 'merge');
      void message.success(`已导入 ${String(imported.importedCount)} 条任务，当前共 ${String(imported.totalCount)} 条`);
      await refreshBoard();
    } catch (importError: unknown) {
      void message.error(`导入失败：${getReadableError(importError)}`);
    }
  };

  const isDarkTheme = props.themeMode === 'dark';

  return (
    <div className="wb-shell">
      <input
        ref={importFileInputRef}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={(ev) => void handleImportJsonFile(ev)}
      />

      {/* 顶部控制栏 */}
      <header className="wb-topbar">
        <div className="wb-topbar__brand">
          {isMobileViewport && (
            <antd.Button
              size="small"
              className="wb-topbar__menu-btn"
              icon={<antdIcons.MenuOutlined />}
              aria-label="打开清单导航"
              onClick={() => setMobileNavOpen(true)}
            />
          )}
          <div className="wb-topbar__logo" aria-hidden="true">
            🧩
          </div>
          <h1 className="wb-topbar__title">积木AI工作台 · 清单版 v0.8.001</h1>
          <span className="wb-topbar__rev">rev #{String(snapshot?.revision ?? 0)}</span>
        </div>

        <div className="wb-topbar__tools">
          <div className="wb-executor-pills" role="tablist" aria-label="任务执行主体筛选">
            {utils.EXECUTOR_FILTER_OPTIONS.map((pillOpt) => {
              const isActive = executorFilter === pillOpt.key;
              const pillCount = executorCounts[pillOpt.key];
              return (
                <button
                  key={pillOpt.key}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="wb-executor-pill"
                  data-active={isActive}
                  onClick={() => setExecutorFilter(pillOpt.key)}
                >
                  <span>{pillOpt.label}</span>
                  <span className="wb-executor-pill__count">{String(pillCount)}</span>
                </button>
              );
            })}
          </div>

          <antd.Input
            size="small"
            className="wb-topbar__search"
            value={searchKeyword}
            placeholder="搜索标题、摘要、负责人、#标签…"
            prefix={<antdIcons.SearchOutlined />}
            allowClear
            onChange={(ev) => setSearchKeyword(ev.target.value)}
          />

          <antd.Segmented
            size="small"
            className="wb-topbar__prio"
            value={priorityFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'P0', label: 'P0' },
              { value: 'P1', label: 'P1' },
              { value: 'P2', label: 'P2' },
            ]}
            onChange={(nextVal) => setPriorityFilter(nextVal as 'all' | types.ControlTaskPriority)}
          />

          <div className="wb-topbar__actions">
            {isSubpathMounted && (
              <antd.Button
                size="small"
                className="wb-back-chat-btn"
                icon={<antdIcons.RollbackOutlined />}
                href={utils.getBackToChatHref()}
              >
                返回聊天 v0.8
              </antd.Button>
            )}

            <antd.Tooltip title="双向同步主服务 tasks 表（离线时自动使用本地存储）">
              <antd.Button
                size="small"
                icon={<antdIcons.SyncOutlined />}
                loading={syncingMain}
                onClick={() => void handleSyncMainTasks()}
              >
                同步主库
              </antd.Button>
            </antd.Tooltip>

            <antd.Tooltip title="只读导入一份 control-plane-tasks.json 副本">
              <antd.Button
                size="small"
                icon={<antdIcons.UploadOutlined />}
                onClick={() => importFileInputRef.current?.click()}
              >
                导入 JSON
              </antd.Button>
            </antd.Tooltip>

            <antd.Switch
              checked={isDarkTheme}
              checkedChildren={<antdIcons.MoonOutlined />}
              unCheckedChildren={<antdIcons.SunOutlined />}
              aria-label="切换深色或浅色主题"
              onChange={(checked) => props.onToggleTheme(checked)}
            />

            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={loading}
              onClick={() => void refreshBoard()}
            >
              刷新
            </antd.Button>
          </div>
        </div>
      </header>

      {/* 桌面三栏 / 手机端单栏主舞台 */}
      <div className="wb-columns">
        {!isMobileViewport && (
          <LeftSidebar
            snapshot={snapshot}
            activeScope={activeScope}
            onSelectScope={(nextScope) => {
              setActiveScope(nextScope);
              setLockConflictError(undefined);
            }}
            onCreateList={handleCreateList}
          />
        )}

        <CenterTaskList
          scopeMeta={scopeMeta}
          activeScope={activeScope}
          executorFilter={executorFilter}
          taskLists={snapshot?.lists ?? []}
          visibleTasks={visibleTasks}
          pendingWaitMsById={snapshot?.pendingWaitMsById ?? {}}
          selectedTaskId={selectedTaskId}
          todayStr={todayStr}
          onSelectTask={(taskId) => {
            setSelectedTaskId(taskId);
            setLockConflictError(undefined);
            if (isMobileViewport) {
              setMobileDetailOpen(true);
            }
          }}
          onOpenCreateDrawer={() => setCreateDrawerOpen(true)}
          onCreateTask={handleQuickCreateTask}
          onToggleDone={handleToggleDone}
          onToggleCheckIn={(taskId) => handleToggleCheckIn(taskId)}
        />

        {!isMobileViewport && (
          <RightDetailPane
            taskRecord={selectedTask}
            taskLists={snapshot?.lists ?? []}
            waitMs={selectedWaitMs}
            todayStr={todayStr}
            lockConflictError={lockConflictError}
            onClearConflictError={() => setLockConflictError(undefined)}
            onPatchTask={handlePatchTask}
            onAppendEvent={handleAppendEvent}
            onToggleCheckIn={handleToggleCheckIn}
            onDeleteTask={handleDeleteTask}
          />
        )}
      </div>

      {/* 手机端（<768px）左侧导航抽屉 */}
      {isMobileViewport && (
        <antd.Drawer
          placement="left"
          size={280}
          open={mobileNavOpen}
          title="智能视图与清单导航"
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
          onClose={() => setMobileNavOpen(false)}
        >
          <LeftSidebar
            snapshot={snapshot}
            activeScope={activeScope}
            inDrawer={true}
            onSelectScope={(nextScope) => {
              setActiveScope(nextScope);
              setLockConflictError(undefined);
              setMobileNavOpen(false);
            }}
            onCreateList={handleCreateList}
          />
        </antd.Drawer>
      )}

      {/* 手机端（<768px）全宽右侧任务详情抽屉 */}
      {isMobileViewport && (
        <antd.Drawer
          placement="right"
          size="100%"
          open={mobileDetailOpen && selectedTask !== undefined}
          closable={false}
          styles={{
            header: { display: 'none' },
            body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' },
          }}
          onClose={() => setMobileDetailOpen(false)}
        >
          <RightDetailPane
            taskRecord={selectedTask}
            taskLists={snapshot?.lists ?? []}
            waitMs={selectedWaitMs}
            todayStr={todayStr}
            lockConflictError={lockConflictError}
            isMobileDrawer={true}
            onBackToList={() => setMobileDetailOpen(false)}
            onClearConflictError={() => setLockConflictError(undefined)}
            onPatchTask={handlePatchTask}
            onAppendEvent={handleAppendEvent}
            onToggleCheckIn={handleToggleCheckIn}
            onDeleteTask={handleDeleteTask}
          />
        </antd.Drawer>
      )}

      <CreateTaskDrawer
        open={createDrawerOpen}
        isMobileViewport={isMobileViewport}
        defaultExecutor={defaultCreateExecutor}
        defaultListName={defaultCreateList}
        defaultQuadrant={defaultCreateQuadrant}
        taskLists={snapshot?.lists ?? []}
        onClose={() => setCreateDrawerOpen(false)}
        onSubmitCreate={handleCreateTask}
      />

      <TokenAuthModal
        open={authModalOpen}
        onCancel={() => setAuthModalOpen(false)}
        onSubmitToken={(tokenVal) => {
          api.saveAuthToken(tokenVal);
          setAuthModalOpen(false);
          void refreshBoard();
        }}
      />
    </div>
  );
}

/**
 * 积木AI工作台（清单版）顶层应用组件，默认深色主题并支持一键切换深/浅主题色。
 * @returns 顶层 ConfigProvider + App 根节点。
 */
export function WorkbenchApp(): react.JSX.Element {
  const [themeMode, setThemeMode] = react.useState<types.WorkbenchThemeMode>(() => readStoredThemeMode());

  react.useEffect(() => {
    persistThemeMode(themeMode);
  }, [themeMode]);

  let algorithm = antd.theme.darkAlgorithm;
  if (themeMode === 'light') {
    algorithm = antd.theme.defaultAlgorithm;
  }

  return (
    <antd.ConfigProvider
      theme={{
        algorithm,                           /** 动态深色或浅色主题算法 */
        token: {
          colorPrimary: '#4c7ef3',           /** 工作台品牌主色 */
          borderRadius: 8,                   /** 统一圆角半径 */
        },
      }}
    >
      <antd.App>
        <WorkbenchBody
          themeMode={themeMode}
          onToggleTheme={(nextDark) => {
            if (nextDark) {
              setThemeMode('dark');
              return;
            }
            setThemeMode('light');
          }}
        />
      </antd.App>
    </antd.ConfigProvider>
  );
}

const rootElement = document.getElementById('root');
if (rootElement !== null) {
  const reactRoot = reactDomClient.createRoot(rootElement);
  reactRoot.render(<WorkbenchApp />);
}
