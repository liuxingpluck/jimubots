/**
 * JimuBots 右栏严格按 Bot 隔离的「会话」页签与聊天头一键快速切换器（Boss #170 重构）：
 * 1. `BotSessionsTab`：仅展示当前 `botId` 归属的「正在运行」置顶高亮区（每秒刷新耗时）、
 *    前台会话列表（支持筛选、按 sessionId 显式定位、「从列表隐藏」）以及后台子会话派发与分组追踪；
 * 2. `SessionQuickSwitcher`：聊天头 1 键幽灵按钮弹出的轻量快速切换浮层（支持搜索、↑↓/Enter/Esc 键盘导航与后台跳转）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as sharedUi from '@web/SharedUi';
import * as sessionModel from './SessionModel.ts';
import type * as types from './Types.ts';

/** 打开会话统一入参（区分前台、后台与子会话来源，决定是否展示返回主会话面包屑）。 */
export interface OpenBotSessionInput {
  readonly sessionId: string;                                       /** 目标会话 ID */
  readonly source: 'front' | 'background' | 'subsession';           /** 来源分组 */
  readonly parentSessionId?: string;                                /** 后台子会话所属父会话 ID */
}

/** 后台子会话派发面板数据与动作契约（由 ContextPanel 注入并复用同一轮询数据源）。 */
export interface BotSessionsSubSessionControls {
  readonly available: boolean;                                      /** 后端是否挂载 subsessions 接口 */
  readonly loading: boolean;                                        /** 是否正在加载子会话 */
  readonly spawning: boolean;                                       /** 是否正在提交派发请求 */
  readonly canSpawnForCurrentSession: boolean;                      /** 当前会话归属与选中 Bot 一致时才允许派发 */
  readonly selectableWorkspaces: readonly string[];                 /** 可选工作区列表 */
  readonly defaultWorkspace: string;                                /** 默认工作区名称 */
  readonly onSpawn: (input: { readonly task: string; readonly workspace: string }) => Promise<boolean>;
}

/** 右栏「会话」页签组件属性：所有列表必须已按 `botId` 严格过滤。 */
export interface BotSessionsTabProps {
  readonly botId: string;                                                                 /** 当前 Bot ID（唯一真相源） */
  readonly botName: string;                                                               /** 当前 Bot 展示名 */
  readonly frontSessions: readonly types.LocalSessionSummary[];                           /** 本 Bot 前台会话 */
  readonly backgroundSessions: readonly types.LocalSessionSummary[];                      /** 本 Bot 后台会话 */
  readonly childSubSessions: readonly types.SubSessionSummary[];                          /** 当前会话派生的后台子会话 */
  readonly activeSessionId: string | undefined;                                           /** 当前激活会话 ID */
  readonly loading: boolean;                                                              /** 列表加载中 */
  readonly loadingSessionId: string | undefined;                                          /** 正在打开的会话 ID */
  readonly unackedCountBySession: ReadonlyMap<string, number>;                            /** 每会话待阅数 */
  readonly newSessionNotice?: string;                                                     /** 外部渠道新会话轻量提醒 */
  readonly subSessionControls?: BotSessionsSubSessionControls;                            /** 可选后台子会话派发控制 */
  readonly onNewSession: () => void;                                                      /** 新建空白会话 */
  readonly onOpenSession: (input: OpenBotSessionInput) => void;                           /** 打开指定会话 */
  readonly onLookupSession: (input: { readonly sessionId: string }) => Promise<void>;     /** 按 ID 定位会话 */
  readonly onHideSession: (input: { readonly sessionId: string }) => void;                /** 从列表隐藏会话 */
  readonly onRefresh: () => Promise<void>;                                                /** 刷新本 Bot 会话列表 */
}

/** 聊天头会话快速切换浮层属性。 */
export interface SessionQuickSwitcherProps {
  readonly botName: string;                                         /** 当前 Bot 展示名 */
  readonly frontSessions: readonly types.LocalSessionSummary[];     /** 本 Bot 前台会话（取前 8 条） */
  readonly runningBackgroundCount: number;                          /** 运行中后台任务数 */
  readonly activeSessionId: string | undefined;                     /** 当前激活会话 ID */
  readonly newSessionNotice?: string;                               /** 可选外部渠道新会话轻量提示 */
  readonly onPick: (input: OpenBotSessionInput) => void;            /** 选中会话回调 */
  readonly onNewSession: () => void;                                /** 新会话回调 */
  readonly onOpenAllInPanel: () => void;                            /** 展开右栏「会话」页签回调 */
  readonly onClose: () => void;                                     /** 关闭浮层回调 */
}

/** 后台子会话状态展示元信息查表（遵循 JM003 禁 switch）。 */
const SUB_STATUS_META: Readonly<
  Record<types.SubSessionStatus, { readonly label: string; readonly badgeClass: string }>
> = {
  running: { label: '运行中', badgeClass: 'jb-ctx-badge--running' },
  done: { label: '已完成', badgeClass: 'jb-ctx-badge--done' },
  error: { label: '失败', badgeClass: 'jb-ctx-badge--error' },
};

/** 正在运行高亮条目模型（聚合本 Bot 运行中的前台、后台与子任务）。 */
interface RunningHighlightItem {
  readonly id: string;
  readonly title: string;
  readonly kindLabel: string;
  readonly source: 'front' | 'background' | 'subsession';
  readonly parentSessionId?: string;
  readonly startedAt: number;
  readonly subLabel: string;
}

/**
 * 将已运行毫秒数格式化为「12 秒」「1 分 30 秒」紧凑时长文案。
 * @param elapsedMs 已运行时长毫秒数。
 * @returns 可读中文时长字符串。
 */
function formatRunningElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.round(elapsedMs / 1000));
  if (totalSec < 60) return `${String(totalSec)} 秒`;

  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${String(minutes)} 分 ${String(seconds)} 秒`;
}

/**
 * 渲染单条本 Bot 前台会话行（含状态点、渠道/分叉标签、未读数与「从列表隐藏」操作）。
 * @param input 会话条目与状态/操作回调。
 * @returns 会话条目元素。
 */
function renderFrontSessionRow(input: {
  readonly sessionSummary: types.LocalSessionSummary;
  readonly isActive: boolean;
  readonly isPinnedCurrent: boolean;
  readonly unackedCount: number;
  readonly onOpen: () => void;
  readonly onHide: () => void;
}): react.JSX.Element {
  const { sessionSummary, isActive, isPinnedCurrent, unackedCount } = input;
  const stateMeta = sessionModel.SESSION_STATE_META[sessionSummary.state] ?? sessionModel.SESSION_STATE_META.idle;
  const isForked = (sessionSummary.originSessionId ?? '').length > 0;
  const isFeishu = sessionModel.isFeishuSessionMeta(sessionSummary.id, sessionSummary.channel);
  const isRunningLocally = sessionSummary.state === 'running' && sessionSummary.relayPending === undefined;
  const isRelayWaiting = sessionSummary.relayPending !== undefined;

  let rowClass = 'jb-bot-sess-row';
  if (isPinnedCurrent) {
    rowClass = 'jb-bot-sess-row jb-bot-sess-row--pinned';
  }

  let currentAttr: 'true' | undefined;
  if (isActive) {
    currentAttr = 'true';
  }

  const hideBtn = (
    <antd.Button
      type="text"
      size="small"
      className="jb-bot-sess-row__hide"
      icon={<antdIcons.EyeInvisibleOutlined />}
      aria-label={`从列表隐藏 ${sessionSummary.title}`}
      onClick={(ev) => {
        ev.stopPropagation();
        if (!isRunningLocally) {
          input.onHide();
        }
      }}
    />
  );

  return (
    <div
      key={sessionSummary.id}
      className={rowClass}
      data-active={isActive}
      aria-current={currentAttr}
      role="button"
      tabIndex={0}
      onClick={input.onOpen}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          input.onOpen();
        }
      }}
    >
      <div className="jb-bot-sess-row__main">
        <div className="jb-bot-sess-row__title-line">
          <span className="jb-bot-sess-row__title" title={sessionSummary.title}>
            {sessionSummary.title}
          </span>
          {unackedCount > 0 && (
            <span className="jb-bot-sess-row__unacked" title={`${String(unackedCount)} 条待阅回复`}>
              {String(unackedCount)}
            </span>
          )}
        </div>
        <div className="jb-bot-sess-row__meta">
          <span className={`jb-status-dot ${stateMeta.dotClass}`} />
          {isPinnedCurrent && <span className="jb-session-mini-tag">当前</span>}
          {isFeishu && <span className="jb-session-mini-tag jb-session-mini-tag--feishu">飞书</span>}
          {isForked && <span className="jb-session-mini-tag jb-session-mini-tag--fork">分叉</span>}
          {isRelayWaiting && <span className="jb-session-mini-tag jb-session-mini-tag--relay">外部AI处理中</span>}
          <span>{String(sessionSummary.steps)} 步</span>
          <span>·</span>
          <span>{sharedUi.formatCompactTime(sessionSummary.updatedAt)}</span>
        </div>
      </div>

      {isRunningLocally && (
        <span onClick={(ev) => ev.stopPropagation()}>
          <antd.Popconfirm
            title="隐藏不会停止运行"
            description="仅从当前列表隐藏，后台任务会继续执行。"
            okText="隐藏"
            cancelText="取消"
            onConfirm={input.onHide}
          >
            <antd.Tooltip title="从列表隐藏（不会停止运行）">{hideBtn}</antd.Tooltip>
          </antd.Popconfirm>
        </span>
      )}
      {!isRunningLocally && <antd.Tooltip title="从列表隐藏">{hideBtn}</antd.Tooltip>}
    </div>
  );
}

/**
 * 右栏「会话」页签（同时复用于移动端底部 70% 会话切换抽屉）：
 * 严格按当前 Bot 隔离展示正在运行任务、前台会话、本会话后台任务与该 Bot 其它后台任务。
 * @param props 会话页签属性。
 * @returns 会话管理视图元素。
 */
export function BotSessionsTab(props: BotSessionsTabProps): react.JSX.Element {
  const [lookupVisible, setLookupVisible] = react.useState<boolean>(false);
  const [lookupSessionId, setLookupSessionId] = react.useState<string>('');
  const [lookingUp, setLookingUp] = react.useState<boolean>(false);
  const [filterText, setFilterText] = react.useState<string>('');
  const [otherBgExpanded, setOtherBgExpanded] = react.useState<boolean>(false);
  const [spawnFormOpen, setSpawnFormOpen] = react.useState<boolean>(false);
  const [spawnTaskDraft, setSpawnTaskDraft] = react.useState<string>('');
  const [spawnWorkspaceDraft, setSpawnWorkspaceDraft] = react.useState<string>(
    props.subSessionControls?.defaultWorkspace ?? '',
  );
  const [nowMs, setNowMs] = react.useState<number>(() => Date.now());

  const defaultWs = props.subSessionControls?.defaultWorkspace ?? '';
  react.useEffect(() => {
    setSpawnWorkspaceDraft(defaultWs);
  }, [defaultWs]);

  //M 聚合当前 Bot 正在运行的全部前/后台与子任务，用于在顶部醒目展示（无任务时不占空间）。
  const runningHighlights = react.useMemo<readonly RunningHighlightItem[]>(() => {
    const items: RunningHighlightItem[] = [];
    const seenIds = new Set<string>();

    for (const sub of props.childSubSessions) {
      if (sub.status !== 'running' || seenIds.has(sub.subSessionId)) {
        continue;
      }
      seenIds.add(sub.subSessionId);
      items.push({
        id: sub.subSessionId,
        title: sub.title || sub.subSessionId,
        kindLabel: '子任务',
        source: 'subsession',
        parentSessionId: sub.parentSessionId,
        startedAt: sub.createdAt,
        subLabel: sub.workspace,
      });
    }

    for (const front of props.frontSessions) {
      if (front.state !== 'running' || front.relayPending !== undefined || seenIds.has(front.id)) {
        continue;
      }
      seenIds.add(front.id);
      let kindText = '前台';
      if (sessionModel.isFeishuSessionMeta(front.id, front.channel)) {
        kindText = '前台 · 飞书';
      }
      items.push({
        id: front.id,
        title: front.title || front.id,
        kindLabel: kindText,
        source: 'front',
        startedAt: front.updatedAt,
        subLabel: `${String(front.steps)} 步`,
      });
    }

    for (const bg of props.backgroundSessions) {
      if (bg.state !== 'running' || bg.relayPending !== undefined || seenIds.has(bg.id)) {
        continue;
      }
      seenIds.add(bg.id);
      items.push({
        id: bg.id,
        title: bg.title || bg.id,
        kindLabel: '后台',
        source: 'background',
        startedAt: bg.updatedAt,
        subLabel: bg.workspace,
      });
    }

    return items;
  }, [props.childSubSessions, props.frontSessions, props.backgroundSessions]);

  react.useEffect(() => {
    if (runningHighlights.length === 0) return undefined;

    setNowMs(Date.now());
    const tickTimer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(tickTimer);
  }, [runningHighlights.length]);

  const activeFrontEntry = react.useMemo(() => {
    if (props.activeSessionId === undefined) return undefined;

    return props.frontSessions.find((entry) => entry.id === props.activeSessionId);
  }, [props.frontSessions, props.activeSessionId]);

  const cleanFilter = filterText.trim().toLowerCase();
  const otherFrontSessions = react.useMemo(() => {
    const rest = props.frontSessions.filter((entry) => entry.id !== activeFrontEntry?.id);
    if (cleanFilter.length === 0) return rest;

    return rest.filter((entry) => {
      return (
        entry.title.toLowerCase().includes(cleanFilter)
        || entry.id.toLowerCase().includes(cleanFilter)
        || entry.workspace.toLowerCase().includes(cleanFilter)
      );
    });
  }, [props.frontSessions, activeFrontEntry, cleanFilter]);

  const childSubIdSet = react.useMemo(() => {
    return new Set(props.childSubSessions.map((entry) => entry.subSessionId));
  }, [props.childSubSessions]);

  const otherBackgroundSessions = react.useMemo(() => {
    return props.backgroundSessions.filter((entry) => !childSubIdSet.has(entry.id));
  }, [props.backgroundSessions, childSubIdSet]);

  const hasRunningChildSubs = props.childSubSessions.some((entry) => entry.status === 'running');

  /** 提交按 sessionId 定位查询。 */
  const handleLookupSubmit = async (): Promise<void> => {
    const cleanId = lookupSessionId.trim();
    if (cleanId.length === 0 || lookingUp) return;

    setLookingUp(true);
    try {
      await props.onLookupSession({ sessionId: cleanId });
      setLookupSessionId('');
      setLookupVisible(false);
    } finally {
      setLookingUp(false);
    }
  };

  /** 提交后台子会话派发请求。 */
  const handleSubmitSpawn = async (): Promise<void> => {
    if (props.subSessionControls === undefined) return;
    if (props.subSessionControls.spawning) return;

    const cleanTask = spawnTaskDraft.trim();
    if (cleanTask.length === 0) return;

    const ok = await props.subSessionControls.onSpawn({
      task: cleanTask,
      workspace: spawnWorkspaceDraft.trim(),
    });
    if (ok) {
      setSpawnTaskDraft('');
      setSpawnFormOpen(false);
    }
  };

  let spawnBtnTooltip = '派发新的后台子会话';
  if (props.activeSessionId === undefined) {
    spawnBtnTooltip = '请先发送消息建立会话';
  }
  if (props.subSessionControls !== undefined && !props.subSessionControls.canSpawnForCurrentSession) {
    spawnBtnTooltip = '当前会话与选中机器人归属不一致，暂不可派发';
  }

  let otherBgChevronStyle: react.CSSProperties | undefined;
  if (otherBgExpanded) {
    otherBgChevronStyle = { transform: 'rotate(180deg)' };
  }

  return (
    <div className="jb-bot-sessions-tab" aria-label={`${props.botName} 会话管理`}>
      {/* 1. 置顶「正在运行」高亮区（借鉴 S7 RunningTasks：无任务时不渲染） */}
      {runningHighlights.length > 0 && (
        <section className="jb-bot-running-box" role="region" aria-label="正在运行">
          <div className="jb-bot-running-box__head">
            <span className="jb-bot-running-box__title">
              <span className="jb-ctx-pulse-dot" aria-hidden="true" />
              <span>正在运行</span>
            </span>
            <antd.Tag color="green" style={{ marginInlineEnd: 0 }}>
              {String(runningHighlights.length)}
            </antd.Tag>
          </div>
          <div className="jb-bot-running-box__list">
            {runningHighlights.map((item) => {
              const isCurrent = item.id === props.activeSessionId;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="jb-bot-running-item"
                  data-active={isCurrent}
                  title={`${item.title} (${item.id})`}
                  onClick={() =>
                    props.onOpenSession({
                      sessionId: item.id,
                      source: item.source,
                      parentSessionId: item.parentSessionId,
                    })
                  }
                >
                  <div className="jb-bot-running-item__top">
                    <span className="jb-bot-running-item__title">{item.title}</span>
                    <span className="jb-bot-running-item__time">
                      {formatRunningElapsed(nowMs - item.startedAt)}
                    </span>
                  </div>
                  <div className="jb-bot-running-item__meta">
                    <span className="jb-session-mini-tag">{item.kindLabel}</span>
                    <span>{item.subLabel}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 2. 当前 Bot 前台会话区块 */}
      <section className="jb-ctx-card jb-bot-sessions-card" aria-label="当前机器人会话列表">
        <div className="jb-ctx-card__head">
          <span className="jb-ctx-card__title">
            <antdIcons.HistoryOutlined />
            <span>{props.botName} · 会话</span>
            <span className="jb-ctx-count-pill">{String(props.frontSessions.length)}</span>
          </span>
          <span className="jb-bot-sessions-card__actions">
            <antd.Tooltip title="按 sessionId 定位会话">
              <antd.Button
                type="text"
                size="small"
                icon={<antdIcons.SearchOutlined />}
                aria-label="按会话ID定位"
                onClick={() => setLookupVisible((prev) => !prev)}
              />
            </antd.Tooltip>
            <antd.Tooltip title="刷新当前机器人会话列表">
              <antd.Button
                type="text"
                size="small"
                loading={props.loading}
                icon={<antdIcons.ReloadOutlined />}
                aria-label="刷新本 Bot 会话列表"
                onClick={() => void props.onRefresh()}
              />
            </antd.Tooltip>
            <antd.Button
              type="primary"
              size="small"
              icon={<antdIcons.PlusOutlined />}
              onClick={props.onNewSession}
            >
              新会话
            </antd.Button>
          </span>
        </div>

        {props.newSessionNotice !== undefined && props.newSessionNotice.length > 0 && (
          <div className="jb-bot-sessions-notice" role="status">
            <antdIcons.BellOutlined />
            <span>{props.newSessionNotice}</span>
          </div>
        )}

        {lookupVisible && (
          <div className="jb-bot-sessions-lookup">
            <antd.Input
              size="small"
              value={lookupSessionId}
              placeholder="输入 ses_xxxx 回车定位…"
              aria-label="输入会话 ID"
              onChange={(ev) => setLookupSessionId(ev.target.value)}
              onPressEnter={() => void handleLookupSubmit()}
            />
            <antd.Button
              size="small"
              type="primary"
              loading={lookingUp || props.loadingSessionId !== undefined}
              onClick={() => void handleLookupSubmit()}
            >
              定位
            </antd.Button>
          </div>
        )}

        {props.frontSessions.length > 0 && (
          <div className="jb-bot-sessions-filter">
            <antd.Input
              size="small"
              allowClear
              prefix={<antdIcons.FilterOutlined />}
              value={filterText}
              placeholder={`筛选 ${props.botName} 的会话…`}
              aria-label="筛选当前机器人会话"
              autoComplete="off"
              onChange={(ev) => setFilterText(ev.target.value)}
            />
          </div>
        )}

        {activeFrontEntry !== undefined && (
          <div className="jb-bot-sessions-pinned">
            {renderFrontSessionRow({
              sessionSummary: activeFrontEntry,
              isActive: true,
              isPinnedCurrent: true,
              unackedCount: props.unackedCountBySession.get(activeFrontEntry.id) ?? 0,
              onOpen: () => props.onOpenSession({ sessionId: activeFrontEntry.id, source: 'front' }),
              onHide: () => props.onHideSession({ sessionId: activeFrontEntry.id }),
            })}
          </div>
        )}

        {props.frontSessions.length === 0 && (
          <div className="jb-ctx-empty">
            {props.loading && '正在同步该机器人会话…'}
            {!props.loading && `暂无 ${props.botName} 的历史会话，发送首条消息即可建立`}
          </div>
        )}

        {props.frontSessions.length > 0 && otherFrontSessions.length === 0 && cleanFilter.length > 0 && (
          <div className="jb-bot-sessions-filter-empty">
            <span>未找到匹配的会话</span>
            <antd.Button type="link" size="small" onClick={() => setFilterText('')}>
              清空筛选
            </antd.Button>
          </div>
        )}

        {otherFrontSessions.length > 0 && (
          <div className="jb-bot-sessions-list" role="listbox" aria-label={`${props.botName} 历史会话`}>
            {otherFrontSessions.map((entry) =>
              renderFrontSessionRow({
                sessionSummary: entry,
                isActive: entry.id === props.activeSessionId,
                isPinnedCurrent: false,
                unackedCount: props.unackedCountBySession.get(entry.id) ?? 0,
                onOpen: () => props.onOpenSession({ sessionId: entry.id, source: 'front' }),
                onHide: () => props.onHideSession({ sessionId: entry.id }),
              }),
            )}
          </div>
        )}
      </section>

      {/* 3. 本会话后台任务（从原「状态与设置」迁入，支持直接派发与追踪） */}
      {props.subSessionControls !== undefined && (
        <section className="jb-ctx-card" aria-label="本会话后台任务">
          <div className="jb-ctx-card__head">
            <span className="jb-ctx-card__title">
              <antdIcons.BranchesOutlined />
              <span>本会话后台任务</span>
              <span className="jb-ctx-count-pill">{String(props.childSubSessions.length)}</span>
              {hasRunningChildSubs && (
                <span className="jb-ctx-pulse-dot" title="存在运行中子会话，每 3 秒自动刷新" />
              )}
            </span>
            <antd.Tooltip title={spawnBtnTooltip}>
              <button
                type="button"
                className="jb-ctx-mini-action"
                disabled={
                  props.activeSessionId === undefined
                  || !props.subSessionControls.available
                  || !props.subSessionControls.canSpawnForCurrentSession
                }
                onClick={() => setSpawnFormOpen((prevOpen) => !prevOpen)}
              >
                <antdIcons.PlusOutlined />
                <span>派发</span>
              </button>
            </antd.Tooltip>
          </div>

          {spawnFormOpen && props.activeSessionId !== undefined && (
            <div className="jb-ctx-spawn-form">
              <textarea
                className="jb-ctx-spawn-form__textarea"
                rows={2}
                value={spawnTaskDraft}
                placeholder="输入后台子会话任务指令（Ctrl+Enter 派发）…"
                disabled={props.subSessionControls.spawning}
                onChange={(ev) => setSpawnTaskDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
                    ev.preventDefault();
                    void handleSubmitSpawn();
                  }
                }}
              />
              <div className="jb-ctx-spawn-form__row">
                <select
                  className="jb-ctx-spawn-form__select"
                  aria-label="选择目标工作区"
                  value={spawnWorkspaceDraft}
                  disabled={props.subSessionControls.spawning}
                  onChange={(ev) => setSpawnWorkspaceDraft(ev.target.value)}
                >
                  {props.subSessionControls.selectableWorkspaces.length === 0 && (
                    <option value="">默认工作区</option>
                  )}
                  {props.subSessionControls.selectableWorkspaces.map((wsName) => (
                    <option key={wsName} value={wsName}>
                      {wsName}
                    </option>
                  ))}
                </select>
                <div className="jb-ctx-spawn-form__btns">
                  <button
                    type="button"
                    className="jb-ctx-ghost-btn"
                    disabled={props.subSessionControls.spawning}
                    onClick={() => setSpawnFormOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="jb-ctx-primary-btn"
                    disabled={props.subSessionControls.spawning || spawnTaskDraft.trim().length === 0}
                    onClick={() => void handleSubmitSpawn()}
                  >
                    {props.subSessionControls.spawning && '派发中…'}
                    {!props.subSessionControls.spawning && '派发'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {props.activeSessionId === undefined && (
            <div className="jb-ctx-empty">发送首条消息建立会话后，可在此派发后台子会话</div>
          )}
          {props.activeSessionId !== undefined && !props.subSessionControls.available && (
            <div className="jb-ctx-empty">当前后端未挂载后台子会话接口</div>
          )}
          {props.activeSessionId !== undefined
            && props.subSessionControls.available
            && props.childSubSessions.length === 0 && (
              <div className="jb-ctx-empty">
                {props.subSessionControls.loading && '正在加载后台子会话…'}
                {!props.subSessionControls.loading && '暂无后台子会话，点击右上角「派发」启动异步任务'}
              </div>
            )}

          {props.childSubSessions.length > 0 && (
            <div className="jb-ctx-sub-list">
              {props.childSubSessions.map((subEntry) => {
                const statusMeta = SUB_STATUS_META[subEntry.status] ?? SUB_STATUS_META.running;
                const displayTimeMs = subEntry.finishedAt ?? subEntry.createdAt;
                const previewText = subEntry.error ?? subEntry.replyPreview;
                let previewClass = 'jb-ctx-sub-item__preview';
                if (subEntry.status === 'error') {
                  previewClass = 'jb-ctx-sub-item__preview jb-ctx-sub-item__preview--err';
                }
                return (
                  <button
                    key={subEntry.subSessionId}
                    type="button"
                    className="jb-ctx-sub-item"
                    title={`点击查看后台子会话 ${subEntry.subSessionId}`}
                    onClick={() =>
                      props.onOpenSession({
                        sessionId: subEntry.subSessionId,
                        source: 'subsession',
                        parentSessionId: subEntry.parentSessionId,
                      })
                    }
                  >
                    <div className="jb-ctx-sub-item__top">
                      <span className="jb-ctx-sub-item__title">{subEntry.title}</span>
                      <span className={`jb-ctx-badge ${statusMeta.badgeClass}`}>
                        {subEntry.status === 'running' && (
                          <span className="jb-ctx-badge__dot" aria-hidden="true" />
                        )}
                        <span>{statusMeta.label}</span>
                      </span>
                    </div>
                    <div className="jb-ctx-sub-item__meta">
                      <span>{subEntry.bot}</span>
                      <span>·</span>
                      <span className="jb-ctx-sub-item__ws">{subEntry.workspace}</span>
                      <span>·</span>
                      <span>{sharedUi.formatCompactTime(displayTimeMs)}</span>
                    </div>
                    {previewText !== undefined && previewText.length > 0 && (
                      <div className={previewClass}>{previewText}</div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 4. 该 Bot 其它后台任务（默认折叠） */}
      {otherBackgroundSessions.length > 0 && (
        <section className="jb-ctx-card" aria-label="该 Bot 其它后台任务">
          <div className="jb-ctx-card__head">
            <button
              type="button"
              className="jb-ctx-collapse-trigger"
              aria-expanded={otherBgExpanded}
              onClick={() => setOtherBgExpanded((prev) => !prev)}
            >
              <span className="jb-ctx-card__title">
                <antdIcons.DeploymentUnitOutlined />
                <span>该 Bot 其它后台任务</span>
                <span className="jb-ctx-count-pill">{String(otherBackgroundSessions.length)}</span>
              </span>
              <antdIcons.DownOutlined
                className="jb-ctx-collapse-trigger__icon"
                style={otherBgChevronStyle}
              />
            </button>
          </div>
          {otherBgExpanded && (
            <div className="jb-bot-sessions-list">
              {otherBackgroundSessions.map((bgEntry) => {
                const bgStateMeta =
                  sessionModel.SESSION_STATE_META[bgEntry.state] ?? sessionModel.SESSION_STATE_META.idle;
                return (
                  <button
                    key={bgEntry.id}
                    type="button"
                    className="jb-bot-sess-row"
                    data-active={bgEntry.id === props.activeSessionId}
                    onClick={() =>
                      props.onOpenSession({
                        sessionId: bgEntry.id,
                        source: 'background',
                      })
                    }
                  >
                    <div className="jb-bot-sess-row__main">
                      <div className="jb-bot-sess-row__title">{bgEntry.title}</div>
                      <div className="jb-bot-sess-row__meta">
                        <span className={`jb-status-dot ${bgStateMeta.dotClass}`} />
                        <span className="jb-session-mini-tag">后台</span>
                        <span>{String(bgEntry.steps)} 步</span>
                        <span>·</span>
                        <span>{sharedUi.formatCompactTime(bgEntry.updatedAt)}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

/**
 * 聊天头一键会话快速切换浮层（1366/1280 窄屏零重排 2 次点击切会话，支持 ↑↓/Enter/Esc 键盘操作）。
 * @param props 快速切换器属性。
 * @returns Popover 内容元素。
 */
export function SessionQuickSwitcher(props: SessionQuickSwitcherProps): react.JSX.Element {
  const [keyword, setKeyword] = react.useState<string>('');
  const [focusedIndex, setFocusedIndex] = react.useState<number>(0);
  const inputRef = react.useRef<antd.InputRef | null>(null);

  react.useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, []);

  const cleanKeyword = keyword.trim().toLowerCase();
  const visibleSessions = react.useMemo(() => {
    if (cleanKeyword.length === 0) return props.frontSessions.slice(0, 8);

    return props.frontSessions
      .filter((entry) => {
        return (
          entry.title.toLowerCase().includes(cleanKeyword)
          || entry.id.toLowerCase().includes(cleanKeyword)
          || entry.workspace.toLowerCase().includes(cleanKeyword)
        );
      })
      .slice(0, 8);
  }, [props.frontSessions, cleanKeyword]);

  //M 选项 0 固定为「+ 新会话」，1..N 为可见前台会话。
  const totalSelectable = 1 + visibleSessions.length;
  react.useEffect(() => {
    setFocusedIndex(0);
  }, [cleanKeyword, props.botName]);

  const handleKeyDown = (ev: react.KeyboardEvent<HTMLDivElement>): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      props.onClose();
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setFocusedIndex((prev) => (prev + 1) % totalSelectable);
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setFocusedIndex((prev) => (prev - 1 + totalSelectable) % totalSelectable);
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (focusedIndex === 0) {
        props.onNewSession();
        props.onClose();
        return;
      }
      const picked = visibleSessions[focusedIndex - 1];
      if (picked !== undefined) {
        props.onPick({ sessionId: picked.id, source: 'front' });
        props.onClose();
      }
    }
  };

  return (
    <div
      className="jb-switcher-pop"
      role="dialog"
      aria-label={`切换 ${props.botName} 的会话`}
      onKeyDown={handleKeyDown}
    >
      <div className="jb-switcher-pop__search">
        <antd.Input
          ref={inputRef}
          size="small"
          allowClear
          prefix={<antdIcons.SearchOutlined />}
          value={keyword}
          placeholder={`搜索 ${props.botName} 的会话…`}
          aria-label={`搜索 ${props.botName} 的会话`}
          onChange={(ev) => setKeyword(ev.target.value)}
        />
      </div>

      {props.newSessionNotice !== undefined && props.newSessionNotice.length > 0 && (
        <div className="jb-bot-sessions-notice" role="status">
          <antdIcons.BellOutlined />
          <span>{props.newSessionNotice}</span>
        </div>
      )}

      <div className="jb-switcher-pop__list" role="listbox">
        <button
          type="button"
          role="option"
          aria-selected={focusedIndex === 0}
          className="jb-switcher-pop__item jb-switcher-pop__item--new"
          data-focused={focusedIndex === 0}
          onMouseEnter={() => setFocusedIndex(0)}
          onClick={() => {
            props.onNewSession();
            props.onClose();
          }}
        >
          <antdIcons.PlusOutlined />
          <span>新会话</span>
          <span className="jb-switcher-pop__kbd">Ctrl/⌘+Shift+O</span>
        </button>

        {visibleSessions.length === 0 && (
          <div className="jb-switcher-pop__empty">暂无匹配的 {props.botName} 会话</div>
        )}

        {visibleSessions.map((entry, idx) => {
          const itemIndex = idx + 1;
          const isCurrent = entry.id === props.activeSessionId;
          const stateMeta =
            sessionModel.SESSION_STATE_META[entry.state] ?? sessionModel.SESSION_STATE_META.idle;
          const isFeishu = sessionModel.isFeishuSessionMeta(entry.id, entry.channel);
          return (
            <button
              key={entry.id}
              type="button"
              role="option"
              aria-selected={isCurrent}
              className="jb-switcher-pop__item"
              data-active={isCurrent}
              data-focused={focusedIndex === itemIndex}
              onMouseEnter={() => setFocusedIndex(itemIndex)}
              onClick={() => {
                props.onPick({ sessionId: entry.id, source: 'front' });
                props.onClose();
              }}
            >
              <span className={`jb-status-dot ${stateMeta.dotClass}`} />
              <span className="jb-switcher-pop__title">{entry.title}</span>
              {isFeishu && <span className="jb-session-mini-tag jb-session-mini-tag--feishu">飞书</span>}
              <span className="jb-switcher-pop__time">{sharedUi.formatCompactTime(entry.updatedAt)}</span>
            </button>
          );
        })}
      </div>

      <div className="jb-switcher-pop__foot">
        {props.runningBackgroundCount > 0 && (
          <button
            type="button"
            className="jb-switcher-pop__foot-btn jb-switcher-pop__foot-btn--bg"
            onClick={() => {
              props.onOpenAllInPanel();
              props.onClose();
            }}
          >
            <span className="jb-ctx-pulse-dot" aria-hidden="true" />
            <span>后台任务 · {String(props.runningBackgroundCount)} 运行中</span>
          </button>
        )}
        <button
          type="button"
          className="jb-switcher-pop__foot-btn"
          onClick={() => {
            props.onOpenAllInPanel();
            props.onClose();
          }}
        >
          <span>全部会话 →</span>
        </button>
      </div>
    </div>
  );
}
