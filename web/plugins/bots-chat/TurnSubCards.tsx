/**
 * 积木 AI 并发运行态条与工具回执条子组件：
 * 从 MessageBubble 拆出并发 Spin+独立终止行与工具输出卡片，清晰关联 20 位并发会话轨迹。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

/** 并发运行态条目属性。 */
export interface RunningTurnCardProps {
  readonly entry: types.ChatStreamEntry;                                     /** 运行中流条目 */
  readonly botName: string;                                                  /** 当前机器人展示名 */
  readonly isLogSelected: boolean;                                           /** 是否已选中打开轨迹日志 */
  readonly isLocated?: boolean;                                              /** 是否处于地图定位高亮状态 */
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;    /** 查看实时轨迹日志回调 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;   /** 独立终止该会话回调 */
}

/** 工具输出回执条目属性。 */
export interface ToolResultCardProps {
  readonly entry: types.ChatStreamEntry;                                     /** 工具回执流条目 */
  readonly clockStr: string;                                                 /** 本地时钟文本 */
  readonly isLogSelected: boolean;                                           /** 是否已选中打开轨迹日志 */
  readonly isLocated?: boolean;                                              /** 是否处于地图定位高亮状态 */
  readonly onInspect: () => void;                                            /** 点击整行看轨迹日志回调 */
}

/**
 * 渲染单条并发运行中会话条（内置 Spin 转圈、步数预览、关联会话轨迹与独立「终止」按钮）。
 * @param props 运行态条目及停止/查日志回调。
 * @returns 运行中对话条 JSX 元素。
 */
export function RunningTurnCard(props: RunningTurnCardProps): react.JSX.Element {
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  let stepNum = 0;
  if (entry.steps !== undefined) {
    stepNum = entry.steps;
  }
  const previewTrimmed = entry.text.trim();
  let statusLabel = `${props.botName} 正在思考执行（第 ${String(stepNum)} 步）…`;
  if (previewTrimmed.length > 0) {
    statusLabel = previewTrimmed;
  }

  return (
    <div
      className="jb-turn jb-turn--assistant jb-turn--inspectable"
      data-log-selected={props.isLogSelected}
      data-trace-active={props.isLogSelected}
      data-located={props.isLocated === true}
      onClick={() => {
        if (hasSid) {
          props.onInspectLog({ sessionId: entry.sessionId });
        }
      }}
    >
      <div className="jb-running-turn" role="status" aria-label="并发运行中回合">
        <div className="jb-running-turn__main">
          <antd.Spin size="small" />
          <div className="jb-running-turn__text">
            <quoteHelper.ReplyOriginQuoteLine text={entry.replyToText} />
            <div className="jb-running-turn__status">{statusLabel}</div>
          </div>
        </div>
        <div className="jb-running-turn__actions">
          {hasSid && (
            <antd.Button
              size="small"
              type="text"
              className="jb-turn__foot-btn jb-turn__foot-btn--trace"
              data-active={props.isLogSelected}
              icon={<antdIcons.ProfileOutlined />}
              onClick={(ev) => {
                ev.stopPropagation();
                props.onInspectLog({ sessionId: entry.sessionId });
              }}
            >
              会话 #{entry.sessionId.slice(-8)} · 轨迹
            </antd.Button>
          )}
          {hasSid && (
            <antd.Button
              size="small"
              danger
              icon={<antdIcons.StopOutlined />}
              onClick={(ev) => {
                ev.stopPropagation();
                props.onStopSession({ sessionId: entry.sessionId });
              }}
            >
              终止
            </antd.Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 渲染单条工具执行回执卡片（继承透明流头部风格与 20 位并发会话日志联动）。
 * @param props 工具回执数据与时钟属性。
 * @returns 工具结果 JSX 元素。
 */
export function ToolResultCard(props: ToolResultCardProps): react.JSX.Element {
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  let toolClass = 'jb-tool-pill';
  let statusBadge = '工具返回';
  if (entry.isError === true) {
    toolClass = 'jb-tool-pill jb-tool-pill--error';
    statusBadge = '工具异常';
  }
  let callIdPart = '';
  if (entry.toolCallId !== undefined && entry.toolCallId.length > 0) {
    callIdPart = ` #${entry.toolCallId}`;
  }

  return (
    <div
      className="jb-turn jb-turn--assistant jb-turn--inspectable"
      data-log-selected={props.isLogSelected}
      data-trace-active={props.isLogSelected}
      data-located={props.isLocated === true}
      onClick={props.onInspect}
    >
      <div className="jb-assistant-card">
        <div className="jb-assistant-card__head">
          <span className="jb-assistant-card__who">
            <antdIcons.ToolOutlined />
            <span>{statusBadge}{callIdPart}</span>
          </span>
          <span className="jb-assistant-card__meta">
            {hasSid && (
              <span
                className="jb-turn__foot-btn jb-turn__foot-btn--trace"
                data-active={props.isLogSelected}
              >
                <antdIcons.ProfileOutlined />
                <span>会话 #{entry.sessionId.slice(-8)} · 轨迹</span>
              </span>
            )}
            <span>{props.clockStr}</span>
          </span>
        </div>
        <pre className={toolClass}>{entry.text}</pre>
      </div>
    </div>
  );
}
