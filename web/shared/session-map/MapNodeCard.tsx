/**
 * 积木 AI 会话地图单节点卡片组件（归位 web/shared/session-map/）：
 * 1. 清晰区分「前台」主干节点与「后台」work 分支节点，复用 BotAttributionUtils 展示多 Bot 归属轨迹；
 * 2. 缩放低于 0.58 时自动切换概览 LOD 模式，复用 FormatUtils 格式化短 ID 与耗时；
 * 3. 支持按住卡片顶栏拖拽微调世界坐标，并提供定位/轨迹/分叉/停止微按钮；
 * 4. 挂载方：web/shared/session-map/SessionMapCanvas.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 节点卡片组件属性。 */
export interface MapNodeCardProps {
  /** 排版后的节点数据与世界坐标。 */
  readonly item: mapTypes.MapLayoutNode;
  /** 是否处于缩放概览 LOD 模式。 */
  readonly isOverview: boolean;
  /** 是否为当前选中节点。 */
  readonly isSelected: boolean;
  /** 是否处于当前血缘高亮链。 */
  readonly isHighlighted: boolean;
  /** 存在血缘高亮时非相关节点是否淡化。 */
  readonly isDimmed: boolean;
  /** 当前卡片是否正在被用户拖拽。 */
  readonly isDragging?: boolean;
  /** 选中节点回调。 */
  readonly onSelect: (input: {
    /** 被选中的 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 定位到机器人对话流回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 打开执行轨迹抽屉回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 聚焦从此节点分叉回调。 */
  readonly onForkNode: (input: {
    /** 目标父会话 20 位 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 停止运行中会话回调。 */
  readonly onStopSession: (input: {
    /** 目标待停止 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 按住卡片顶部栏开始拖拽回调。 */
  readonly onDragStart: (input: {
    /** 被拖拽节点 20 位会话 ID。 */
    readonly sessionId: string;
    /** 按下瞬间指针水平视口坐标。 */
    readonly clientX: number;
    /** 按下瞬间指针垂直视口坐标。 */
    readonly clientY: number;
    /** 按下瞬间卡片起始世界坐标。 */
    readonly startPos: mapTypes.MapPosition;
  }) => void;
}

/** 状态语义文案与样式修饰名查表。 */
const STATE_BADGE_MAP: Readonly<
  Record<types.SessionState, {
    /** 状态中文标签。 */
    readonly label: string;
    /** CSS 样式修饰后缀。 */
    readonly mod: string;
  }>
> = {
  idle: { label: '空闲', mod: 'idle' },
  running: { label: '运行中', mod: 'running' },
  done: { label: '已完成', mod: 'done' },
  stopped: { label: '已停止', mod: 'stopped' },
  failed: { label: '失败', mod: 'failed' },
  archived: { label: '已归档', mod: 'archived' },
};

/**
 * 渲染单张会话地图二维卡片（支持详细模式、前后台类型分层与缩放概览 LOD 模式）。
 * @param props 卡片状态与交互回调属性。
 * @returns 卡片 JSX 元素。
 */
function MapNodeCardInner(props: MapNodeCardProps): react.JSX.Element {

  //==========================================================
  //  1. 计算卡片运行状态、前后台类型样式与正文摘要文本
  //==========================================================
  const node = props.item.node;
  const pos = props.item.position;
  const isThinking = node.kind === 'thinking';
  const isWork = node.kind === 'work';
  const isArchivedSession =
    !isThinking && (node.archived === true || node.state === 'archived' || node.struck === true);
  let stateMeta = STATE_BADGE_MAP.idle;
  const matchedMeta = STATE_BADGE_MAP[node.state];
  if (matchedMeta !== undefined) {
    stateMeta = matchedMeta;
  }

  let cardClass = `jb-smap-card jb-smap-card--${stateMeta.mod}`;
  if (isThinking) {
    let roleSlug = 'topic';
    if (node.graphRole === 'constraint' || node.graphRole === 'execution') {
      roleSlug = node.graphRole;
    }
    cardClass += ` jb-smap-card--kind-thinking jb-smap-card--tg-${roleSlug}`;
  }
  if (!isThinking && isWork) {
    cardClass += ' jb-smap-card--kind-work';
  }
  if (!isThinking && !isWork) {
    cardClass += ' jb-smap-card--kind-front';
  }
  if (props.isOverview) {
    cardClass += ' is-overview';
  }
  if (props.isSelected) {
    cardClass += ' is-selected';
  }
  if (props.isHighlighted) {
    cardClass += ' is-highlighted';
  }
  if (props.isDimmed) {
    cardClass += ' is-dimmed';
  }
  if (props.isDragging === true) {
    cardClass += ' is-dragging';
  }
  if (isArchivedSession) {
    if (node.state !== 'archived') {
      cardClass += ' jb-smap-card--archived';
    }
    cardClass += ' jb-smap-card--struck';
  }

  let titleText = '空白会话（等待提问）';
  if (typeof node.title === 'string' && node.title.trim().length > 0) {
    titleText = node.title.trim();
  }
  if (titleText === '空白会话（等待提问）' && node.promptPreview.length > 0) {
    titleText = node.promptPreview;
  }

  const cardTimeLabel = formatUtils.formatSessionCardTimeLabel({
    updatedAt: node.updatedAt,
    createdAt: node.createdAt,
    elapsedMs: node.elapsedMs,
    state: node.state,
  });

  let replyText = '等待模型回复…';
  if (node.replyPreview.length > 0) {
    replyText = node.replyPreview;
  }
  if (node.replyPreview.length === 0 && node.state === 'running') {
    replyText = `正在并发推理（第 ${String(node.steps)} 步 · ${cardTimeLabel}）…`;
  }
  if (node.replyPreview.length === 0 && node.state === 'done') {
    replyText = '已完成（点击查看详情）';
    if (isThinking) {
      replyText = '点击右侧展开主题分支、约束检查与关联会话';
    }
  }

  let statusLabel = stateMeta.label;
  if (node.state === 'running') {
    statusLabel = `运行 · ${String(node.steps)}步`;
  }
  if (isArchivedSession) {
    statusLabel = '已归档';
  }
  if (isThinking) {
    let linkedCnt = 0;
    if (node.linkedSessionIds !== undefined) {
      linkedCnt = node.linkedSessionIds.length;
    }
    statusLabel = `关联 ${String(linkedCnt)} 会话`;
    if (node.graphRole === 'constraint' && node.checkStats !== undefined) {
      statusLabel = `遵循 ${String(node.checkStats.followed)} / 豁免 ${String(node.checkStats.waived)}`;
    }
  }

  //==========================================================
  //  2. 解析节点归属标签与卡片头部拖拽启动事件处理函数
  //==========================================================
  let kindLabel = '前台';
  let kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--front';
  let kindTitle = '前台对话主干会话';
  if (isThinking) {
    kindLabel = '子主题';
    if (node.forkFromSessionId === null) {
      kindLabel = '中心主题';
    }
    kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--topic';
    kindTitle = '思考图主题节点';
    if (node.graphRole === 'constraint') {
      kindLabel = '强行约束';
      kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--constraint';
      kindTitle = '防注意力稀释：强行检查规则节点';
    }
    if (node.graphRole === 'execution') {
      kindLabel = '执行分支';
      kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--execution';
      kindTitle = '主题执行详情与成果分支';
    }
  }
  if (!isThinking && isWork) {
    kindLabel = '后台';
    kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--work';
    kindTitle = '后台 work 任务分支';
    if (node.forkFromSessionId !== null) {
      kindTitle = `后台 work 任务分支（派生自 ${node.forkFromSessionId}）`;
    }
  }
  const showManualForkChip = !isThinking && node.forkFromSessionId !== null && !isWork;
  const botAttr = botAttrUtils.resolveBotAttribution({ node });
  let botPillCls = 'jb-smap-card__bot-pill';
  if (botAttr.isMulti) {
    botPillCls += ' jb-smap-card__bot-pill--multi';
  }

  const handleCardPointerDown = (ev: react.PointerEvent<HTMLElement>): void => {
    if (ev.button !== 0) return;

    const rawTarget = ev.target;
    if (
      rawTarget instanceof HTMLElement
      && rawTarget.closest('button, a, input, textarea, select, .ant-btn, .jb-smap-card__foot') !== null
    ) {
      return;
    }
    ev.stopPropagation();
    ev.preventDefault();
    props.onDragStart({
      sessionId: node.id,
      clientX: ev.clientX,
      clientY: ev.clientY,
      startPos: pos,
    });
  };

  //==========================================================
  //  3. 渲染二维会话地图节点卡片头部、正文与底部微操作栏
  //==========================================================
  return (
    <article
      className={cardClass}
      style={{
        left: `${String(pos.x)}px`,
        top: `${String(pos.y)}px`,
        width: `${String(props.item.width)}px`,
        height: `${String(props.item.height)}px`,
      }}
      data-session-id={node.id}
      onPointerDown={handleCardPointerDown}
      onClick={(ev) => {
        ev.stopPropagation();
        props.onSelect({ sessionId: node.id });
      }}
    >
      <div
        className="jb-smap-card__head"
        title="按住卡片任意空白区可自由拖拽位置"
      >
        <div className="jb-smap-card__id-wrap">
          <antdIcons.HolderOutlined className="jb-smap-card__grip" />
          <span className={kindChipCls} title={kindTitle}>
            {kindLabel}
          </span>
          <span className="jb-smap-card__id" title={node.id}>
            {formatUtils.formatShortSessionId({ sessionId: node.id })}
          </span>
          {showManualForkChip && (
            <span className="jb-smap-card__fork-chip" title={`分叉自 ${String(node.forkFromSessionId)}`}>
              分叉
            </span>
          )}
        </div>

        <div className="jb-smap-card__badges">
          {node.struck === true && (
            <span className="jb-smap-card__struck-chip" title={node.struckReason}>
              已划掉
            </span>
          )}
          {!props.isOverview && node.toolCallCount > 0 && (
            <span className="jb-smap-card__tool-chip">工具 {String(node.toolCallCount)}</span>
          )}
          <span className={`jb-smap-badge jb-smap-badge--${stateMeta.mod}`}>
            {node.state === 'running' && <span className="jb-smap-badge__pulse" aria-hidden="true" />}
            <span>{statusLabel}</span>
          </span>
        </div>
      </div>

      <div className="jb-smap-card__body">
        <div className="jb-smap-card__prompt" title={titleText}>
          {titleText}
        </div>
        {!props.isOverview && typeof node.note === 'string' && node.note.trim().length > 0 && (
          <div className="jb-smap-card__note" title={node.note}>
            备注：{node.note.trim()}
          </div>
        )}
        {!props.isOverview && (
          <div className="jb-smap-card__reply" title={replyText}>
            {replyText}
          </div>
        )}
        {props.isOverview && (
          <div className="jb-smap-card__overview-meta">
            <span>{cardTimeLabel}</span>
            <span>·</span>
            <span>{String(node.messageCount)} 条消息</span>
          </div>
        )}
      </div>

      {!props.isOverview && !isThinking && (
        <footer
          className="jb-smap-card__foot"
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          <div className="jb-smap-card__foot-meta">
            <span className="jb-smap-card__clock">{cardTimeLabel}</span>
            {botAttr.compactLabel.length > 0 && (
              <span className={botPillCls} title={botAttr.tooltip}>
                {botAttr.compactLabel}
              </span>
            )}
          </div>
          <div className="jb-smap-card__actions">
            <antd.Tooltip title="定位到对话流">
              <button
                type="button"
                className="jb-smap-micro-btn"
                aria-label="定位到对话流"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onLocateChat({ sessionId: node.id });
                }}
              >
                <antdIcons.MessageOutlined />
              </button>
            </antd.Tooltip>
            <antd.Tooltip title="查看执行轨迹">
              <button
                type="button"
                className="jb-smap-micro-btn"
                aria-label="查看执行轨迹"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onInspectLog({ sessionId: node.id });
                }}
              >
                <antdIcons.ProfileOutlined />
              </button>
            </antd.Tooltip>
            {!isArchivedSession && (
              <antd.Tooltip title="从此节点分叉新并发会话">
                <button
                  type="button"
                  className="jb-smap-micro-btn jb-smap-micro-btn--fork"
                  aria-label="分叉新并发会话"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    props.onForkNode({ sessionId: node.id });
                  }}
                >
                  <antdIcons.ForkOutlined />
                </button>
              </antd.Tooltip>
            )}
            {node.state === 'running' && (
              <antd.Tooltip title="停止该并发会话">
                <button
                  type="button"
                  className="jb-smap-micro-btn jb-smap-micro-btn--stop"
                  aria-label="停止该并发会话"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    props.onStopSession({ sessionId: node.id });
                  }}
                >
                  <antdIcons.StopOutlined />
                </button>
              </antd.Tooltip>
            )}
          </div>
        </footer>
      )}
    </article>
  );
}

/** 记忆化会话地图节点卡片组件，减少视口缩放和平移时的无效重绘。 */
export const MapNodeCard = react.memo(MapNodeCardInner);
