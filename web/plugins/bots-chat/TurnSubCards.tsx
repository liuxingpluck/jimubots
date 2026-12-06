/**
 * 积木 AI 并发运行态迷你胶囊与工具回执条子组件：
 * 1. RunningTurnCard 委托共用 RunningStatusTurnCard 渲染紧凑单行 `[Spin] [模型名]` 胶囊 + 极轻轨迹/停止图标；
 * 2. ToolResultCard 渲染孤立工具返回卡片并关联 20 位并发会话轨迹；
 * 3. 挂载方：web/plugins/bots-chat/MessageBubble.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as chatTurnCards from '../../shared/ChatTurnCards.tsx';
import type * as types from '../../types/Types.ts';
import * as effortUtils from '../../utils/ThinkingEffortUtils.ts';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

/** 并发运行态条目属性。 */
export interface RunningTurnCardProps {
  /** 运行中流条目数据。 */
  readonly entry: types.ChatStreamEntry;
  /** 当前机器人展示名。 */
  readonly botName: string;
  /** 是否已选中打开轨迹日志。 */
  readonly isLogSelected: boolean;
  /** 是否处于地图定位高亮状态。 */
  readonly isLocated?: boolean;
  /** 是否处于原消息/回复跳转高亮状态。 */
  readonly isJumpHighlighted?: boolean;
  /** 是否存在可点击跳回的原消息条目。 */
  readonly hasOriginTarget?: boolean;
  /** 点击引用条跳回原消息回调。 */
  readonly onJumpToOrigin?: () => void;
  /** 查看实时轨迹日志回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 独立终止该会话回调。 */
  readonly onStopSession: (input: {
    /** 待终止的 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}

/** 工具输出回执条目属性。 */
export interface ToolResultCardProps {
  /** 工具回执流条目数据。 */
  readonly entry: types.ChatStreamEntry;
  /** 本地时钟格式化文本。 */
  readonly clockStr: string;
  /** 是否已选中打开轨迹日志。 */
  readonly isLogSelected: boolean;
  /** 是否处于地图定位高亮状态。 */
  readonly isLocated?: boolean;
  /** 是否处于原消息/回复跳转高亮状态。 */
  readonly isJumpHighlighted?: boolean;
  /** 点击轨迹按钮直跳工作区查看该会话执行轨迹回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}

/**
 * 渲染单条并发运行中迷你胶囊（Spin + 模型名 + 极轻轨迹与停止图标，支持上方可点击小引用条）。
 * 挂载方：web/plugins/bots-chat/MessageBubble.tsx。
 * @param props 运行态条目及跳转/停止/查日志回调。
 * @returns 运行中迷你胶囊 JSX 元素。
 */
export function RunningTurnCard(props: RunningTurnCardProps): react.JSX.Element {

  //==========================================================
  //  1. 解析运行步数、执行模型与悬浮详情提示
  //==========================================================
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  let stepNum = 0;
  if (entry.steps !== undefined) {
    stepNum = entry.steps;
  }
  let runModel = '';
  if (entry.sessionModel !== undefined && entry.sessionModel.trim().length > 0) {
    runModel = entry.sessionModel.trim();
  }
  let tooltipParts = `${props.botName} 正在运行`;
  if (runModel.length > 0) {
    tooltipParts = `模型：${runModel}`;
  }
  if (stepNum > 0) {
    tooltipParts = `${tooltipParts} · 第 ${String(stepNum)} 步`;
  }
  if (entry.thinkingEffort !== undefined && effortUtils.isConcreteThinkingEffort({ effort: entry.thinkingEffort })) {
    const effortText = effortUtils.formatThinkingEffortLabel({ effort: entry.thinkingEffort });
    tooltipParts = `${tooltipParts} · 思考强度：${effortText}`;
  }

  //==========================================================
  //  2. 组装极轻轨迹入口图标与停止图标并委托迷你胶囊组件渲染
  //==========================================================
  const actions = (
    <>
      {hasSid && (
        <antd.Tooltip title={`查看实时轨迹（会话 #${entry.sessionId.slice(-8)}）`}>
          <button
            type="button"
            className="jb-running-turn__icon-btn"
            data-active={props.isLogSelected}
            aria-label="查看实时轨迹"
            onClick={(ev) => {
              ev.stopPropagation();
              props.onInspectLog({ sessionId: entry.sessionId });
            }}
          >
            <antdIcons.ProfileOutlined />
          </button>
        </antd.Tooltip>
      )}
      {hasSid && (
        <antd.Tooltip title="停止生成">
          <button
            type="button"
            className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
            aria-label="停止生成"
            onClick={(ev) => {
              ev.stopPropagation();
              props.onStopSession({ sessionId: entry.sessionId });
            }}
          >
            <span className="jb-running-turn__stop-sq" aria-hidden="true" />
          </button>
        </antd.Tooltip>
      )}
    </>
  );

  return (
    <chatTurnCards.RunningStatusTurnCard
      className="jb-turn jb-turn--assistant"
      traceActive={props.isLogSelected}
      located={props.isLocated === true}
      jumpHighlighted={props.isJumpHighlighted === true}
      ariaLabel="并发运行中回合"
      quoteLine={
        <quoteHelper.ReplyOriginQuoteLine
          text={entry.replyToText}
          jumpable={props.hasOriginTarget === true}
          onJumpOrigin={props.onJumpToOrigin}
        />
      }
      model={runModel}
      fallbackLabel={props.botName}
      modelTitle={tooltipParts}
      thinkingEffort={entry.thinkingEffort}
      actions={actions}
    />
  );
}

/**
 * 渲染单条工具执行回执卡片（继承透明流头部风格与 20 位并发会话轨迹直跳按钮）。
 * 挂载方：web/plugins/bots-chat/MessageBubble.tsx。
 * @param props 工具回执数据与时钟属性。
 * @returns 工具结果 JSX 元素。
 */
export function ToolResultCard(props: ToolResultCardProps): react.JSX.Element {
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  let statusBadge = '工具返回';
  if (entry.isError === true) {
    statusBadge = '工具异常';
  }
  let callIdPart = '';
  if (entry.toolCallId !== undefined && entry.toolCallId.length > 0) {
    callIdPart = `#${entry.toolCallId}`;
  }

  let metaExtra: react.ReactNode;
  if (hasSid) {
    metaExtra = (
      <antd.Tooltip title={`直跳工作区查看会话 ${entry.sessionId} 完整执行轨迹`}>
        <button
          type="button"
          className="jb-turn__foot-btn jb-turn__foot-btn--trace"
          data-active={props.isLogSelected}
          onClick={(ev) => {
            ev.stopPropagation();
            props.onInspectLog({ sessionId: entry.sessionId });
          }}
        >
          <antdIcons.ProfileOutlined />
          <span>会话 #{entry.sessionId.slice(-8)} · 轨迹</span>
        </button>
      </antd.Tooltip>
    );
  }

  return (
    <chatTurnCards.ToolResultTurnCard
      className="jb-turn jb-turn--assistant"
      traceActive={props.isLogSelected}
      located={props.isLocated === true}
      jumpHighlighted={props.isJumpHighlighted === true}
      statusLabel={statusBadge}
      callLabel={callIdPart}
      metaExtra={metaExtra}
      clockStr={props.clockStr}
      isError={entry.isError === true}
      text={entry.text}
    />
  );
}
