/**
 * 积木 AI 会话地图单节点卡片组件：
 * 1. 清晰区分「前台」主干节点与「后台」work 分支节点，并在多 Bot 协作时展示紧凑归属轨迹；
 * 2. 缩放低于 0.58 时自动切换概览 LOD 模式；
 * 3. 支持按住卡片顶栏拖拽微调世界坐标，并提供定位/轨迹/分叉/停止微按钮。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import type * as mapTypes from './MapTypes.ts';

/** 节点卡片组件属性。 */
export interface MapNodeCardProps {
  readonly item: mapTypes.MapLayoutNode;                                    /** 排版后的节点数据与坐标 */
  readonly isOverview: boolean;                                             /** 是否处于缩放概览 LOD 模式 */
  readonly isSelected: boolean;                                             /** 是否为当前选中节点 */
  readonly isHighlighted: boolean;                                          /** 是否处于当前血缘高亮链 */
  readonly isDimmed: boolean;                                               /** 存在血缘高亮时非相关节点淡化 */
  readonly onSelect: (input: { readonly sessionId: string }) => void;       /** 选中节点回调 */
  readonly onLocateChat: (input: { readonly sessionId: string }) => void;   /** 定位到对话流回调 */
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;   /** 打开执行轨迹抽屉回调 */
  readonly onForkNode: (input: { readonly sessionId: string }) => void;     /** 聚焦从此节点分叉回调 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;  /** 停止运行中会话回调 */
  readonly onDragStart: (input: {
    readonly sessionId: string;
    readonly clientX: number;
    readonly clientY: number;
    readonly startPos: mapTypes.MapPosition;
  }) => void;                                                               /** 按住顶部栏开始拖拽回调 */
}

/** 状态语义文案与样式修饰名查表。 */
const STATE_BADGE_MAP: Readonly<
  Record<types.SessionState, { readonly label: string; readonly mod: string }>
> = {
  idle: { label: '空闲', mod: 'idle' },
  running: { label: '运行中', mod: 'running' },
  done: { label: '已完成', mod: 'done' },
  stopped: { label: '已停止', mod: 'stopped' },
  failed: { label: '失败', mod: 'failed' },
  archived: { label: '已归档', mod: 'archived' },
};

/**
 * 格式化 20 位时间编号为紧凑短标签（HH:mm:ss #末4位）。
 * @param input 原始 20 位会话编号。
 * @returns 可读短 ID 标签。
 */
function formatShortId20(input: { readonly sessionId: string }): string {
  const sid = input.sessionId;
  if (sid.length < 18) return sid;

  return `${sid.slice(8, 10)}:${sid.slice(10, 12)}:${sid.slice(12, 14)} #${sid.slice(-4)}`;
}

/**
 * 格式化耗时毫秒为紧凑可读文本。
 * @param input 毫秒数值。
 * @returns 秒或毫秒级时长标签。
 */
function formatDurationCompact(input: { readonly ms: number }): string {
  if (input.ms < 1000) return `${String(Math.max(0, Math.round(input.ms)))}ms`;

  const sec = input.ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;

  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${String(mins)}m${String(remSec)}s`;
}

/**
 * 构建卡片底部展示的多 Bot 归属摘要（单 Bot 简洁展示，多 Bot 展示流转协作轨迹）。
 * @param input 会话地图节点。
 * @returns 展示文案、多 Bot 标识与悬停详情提示。
 */
function buildCardBotSummary(input: { readonly node: mapTypes.SessionMapNode }): {
  readonly label: string;
  readonly isMulti: boolean;
  readonly tooltip: string;
} {
  const node = input.node;
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const cand of [node.originBotId, ...node.handledBotIds, node.currentBotId, node.botId]) {
    const clean = cand.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      chain.push(clean);
    }
  }
  const firstBot = chain[0];
  if (firstBot === undefined) return { label: '', isMulti: false, tooltip: '' };

  if (chain.length === 1) {
    return {
      label: firstBot,
      isMulti: false,
      tooltip: `处理机器人：${firstBot}`,
    };
  }

  let origin = firstBot;
  if (node.originBotId.trim().length > 0) {
    origin = node.originBotId.trim();
  }
  const tailBot = chain[chain.length - 1];
  let current = origin;
  if (tailBot !== undefined) {
    current = tailBot;
  }
  if (node.currentBotId.trim().length > 0) {
    current = node.currentBotId.trim();
  }
  let label = `${origin} → ${current}`;
  if (chain.length > 2) {
    label = `${origin} → ${current} (${String(chain.length)})`;
  }
  const tooltip = `来源：${origin} ｜ 当前：${current} ｜ 轨迹：${chain.join(' → ')}`;
  return { label, isMulti: true, tooltip };
}

/**
 * 渲染单张会话地图二维卡片（支持详细模式、前后台类型分层与缩放概览 LOD 模式）。
 * @param props 卡片状态与交互回调属性。
 * @returns 卡片 JSX 元素。
 */
function MapNodeCardInner(props: MapNodeCardProps): react.JSX.Element {
  const node = props.item.node;
  const pos = props.item.position;
  const isWork = node.kind === 'work';
  let stateMeta = STATE_BADGE_MAP.idle;
  const matchedMeta = STATE_BADGE_MAP[node.state];
  if (matchedMeta !== undefined) {
    stateMeta = matchedMeta;
  }

  let cardClass = `jb-smap-card jb-smap-card--${stateMeta.mod}`;
  if (isWork) {
    cardClass += ' jb-smap-card--kind-work';
  }
  if (!isWork) {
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

  let titleText = '空白会话（等待提问）';
  if (node.promptPreview.length > 0) {
    titleText = node.promptPreview;
  }

  let replyText = '等待模型回复…';
  if (node.replyPreview.length > 0) {
    replyText = node.replyPreview;
  }
  if (node.replyPreview.length === 0 && node.state === 'running') {
    replyText = `正在并发推理（第 ${String(node.steps)} 步 · ${formatDurationCompact({ ms: node.elapsedMs })}）…`;
  }
  if (node.replyPreview.length === 0 && node.state === 'done') {
    replyText = '已完成（点击查看详情）';
  }

  let statusLabel = stateMeta.label;
  if (node.state === 'running') {
    statusLabel = `运行 · ${String(node.steps)}步`;
  }

  let kindLabel = '前台';
  let kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--front';
  let kindTitle = '前台对话主干会话';
  if (isWork) {
    kindLabel = '后台';
    kindChipCls = 'jb-smap-card__kind-chip jb-smap-card__kind-chip--work';
    kindTitle = '后台 work 任务分支';
    if (node.forkFromSessionId !== null) {
      kindTitle = `后台 work 任务分支（派生自 ${node.forkFromSessionId}）`;
    }
  }
  const showManualForkChip = node.forkFromSessionId !== null && !isWork;
  const botSummary = buildCardBotSummary({ node });
  let botPillCls = 'jb-smap-card__bot-pill';
  if (botSummary.isMulti) {
    botPillCls += ' jb-smap-card__bot-pill--multi';
  }

  const handleHeadPointerDown = (ev: React.PointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0) return;

    ev.stopPropagation();
    props.onDragStart({
      sessionId: node.id,
      clientX: ev.clientX,
      clientY: ev.clientY,
      startPos: pos,
    });
  };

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
      onPointerDown={(ev) => {
        ev.stopPropagation();
      }}
      onClick={(ev) => {
        ev.stopPropagation();
        props.onSelect({ sessionId: node.id });
      }}
    >
      <div
        className="jb-smap-card__head"
        title="按住可拖拽调整卡片位置"
        onPointerDown={handleHeadPointerDown}
      >
        <div className="jb-smap-card__id-wrap">
          <antdIcons.HolderOutlined className="jb-smap-card__grip" />
          <span className={kindChipCls} title={kindTitle}>
            {kindLabel}
          </span>
          <span className="jb-smap-card__id" title={node.id}>
            {formatShortId20({ sessionId: node.id })}
          </span>
          {showManualForkChip && (
            <span className="jb-smap-card__fork-chip" title={`分叉自 ${String(node.forkFromSessionId)}`}>
              分叉
            </span>
          )}
        </div>

        <div className="jb-smap-card__badges">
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
        {!props.isOverview && (
          <div className="jb-smap-card__reply" title={replyText}>
            {replyText}
          </div>
        )}
        {props.isOverview && (
          <div className="jb-smap-card__overview-meta">
            <span>{formatDurationCompact({ ms: node.elapsedMs })}</span>
            <span>·</span>
            <span>{String(node.messageCount)} 条消息</span>
          </div>
        )}
      </div>

      {!props.isOverview && (
        <footer
          className="jb-smap-card__foot"
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          <div className="jb-smap-card__foot-meta">
            <span className="jb-smap-card__clock">
              {formatDurationCompact({ ms: node.elapsedMs })}
            </span>
            {botSummary.label.length > 0 && (
              <span className={botPillCls} title={botSummary.tooltip}>
                {botSummary.label}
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
