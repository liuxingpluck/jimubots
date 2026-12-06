/**
 * 积木 AI 独立手机端共用对话流消息卡片原语组件：
 * 1. 沉淀机器人流与工作区多轮聊天区共用的 4 种卡片（用户气泡 / 助手回复 / 孤立工具回执 / 32px 迷你转圈胶囊）；
 * 2. 原生支持触控长按手势触发快捷菜单（移动超过 10px 自动取消以防误触滑动）；
 * 3. 挂载方：web-mobile/views/bots/MobileBotsView.tsx、
 *           web-mobile/views/workspaces/MobileWorkspaceSessionView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as markdownBody from './MarkdownBody.tsx';
import * as toolExecCard from './ToolExecutionCard.tsx';

/** 长按弹出快捷操作菜单的按住阈值（毫秒）。 */
const LONG_PRESS_DURATION_MS = 450;

/** 长按判定期间允许的微动容差（像素）。 */
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

/** 共用用户消息气泡卡片组件属性。 */
export interface UserTurnCardProps {
  /** 外层容器自定义样式类名。 */
  readonly className?: string;
  /** 是否处于双向跳转短暂高亮态。 */
  readonly jumpHighlighted?: boolean;
  /** 可选前导原提问引用提示元素。 */
  readonly quoteLine?: react.ReactNode;
  /** 用户消息正文 Markdown 文本。 */
  readonly markdownText: string;
  /** 可选本地格式化时钟文本（HH:mm:ss）。 */
  readonly clockStr?: string;
  /** 可选底栏追加操作或状态说明元素。 */
  readonly footerExtra?: react.ReactNode;
  /** 可选长按气泡触发快捷操作回调。 */
  readonly onLongPress?: () => void;
}

/** 共用助手回复卡片组件属性。 */
export interface AssistantTurnCardProps {
  /** 外层容器自定义样式类名。 */
  readonly className?: string;
  /** 是否处于双向跳转短暂高亮态。 */
  readonly jumpHighlighted?: boolean;
  /** 当前回复归属机器人展示名称。 */
  readonly botName: string;
  /** 可选本次回复生效模型标识。 */
  readonly model?: string;
  /** 可选模型徽章悬停提示文案。 */
  readonly modelTitle?: string;
  /** 可选异常或终止状态标签文案。 */
  readonly statusTagLabel?: string;
  /** 可选异常或终止状态标签颜色。 */
  readonly statusTagColor?: string;
  /** 可选卡片右上角快捷操作按钮区（如 ⋯ 菜单按钮）。 */
  readonly headActions?: react.ReactNode;
  /** 可选前导原提问引用提示元素。 */
  readonly quoteLine?: react.ReactNode;
  /** 可选本轮配对工具调用与返回结果列表。 */
  readonly tools?: readonly types.PairedToolExecution[];
  /** 助手回复 Markdown 正文文本。 */
  readonly markdownText: string;
  /** 可选卡片底部栏内容。 */
  readonly footerContent?: react.ReactNode;
  /** 可选长按卡片触发快捷操作回调。 */
  readonly onLongPress?: () => void;
}

/** 共用独立工具返回回执卡片组件属性。 */
export interface ToolResultTurnCardProps {
  /** 外层容器自定义样式类名。 */
  readonly className?: string;
  /** 工具状态说明文案。 */
  readonly statusLabel: string;
  /** 可选工具状态 AntD Tag 色彩。 */
  readonly statusTagColor?: string;
  /** 可选关联工具调用 ID 标签。 */
  readonly callLabel?: string;
  /** 可选头部右侧附加元信息元素。 */
  readonly metaExtra?: react.ReactNode;
  /** 可选本地格式化时钟文本。 */
  readonly clockStr?: string;
  /** 工具调用是否返回错误。 */
  readonly isError?: boolean;
  /** 工具输出正文文本。 */
  readonly text: string;
}

/** 共用运行中 32px 迷你转圈胶囊组件属性。 */
export interface RunningStatusTurnCardProps {
  /** 外层容器自定义样式类名。 */
  readonly className?: string;
  /** 胶囊无障碍朗读标签。 */
  readonly ariaLabel: string;
  /** 可选前导原提问引用提示元素。 */
  readonly quoteLine?: react.ReactNode;
  /** 模型标识未就绪时的兜底短文案。 */
  readonly fallbackLabel?: string;
  /** 可选正在执行的模型标识。 */
  readonly model?: string;
  /** 可选模型胶囊悬停提示文案。 */
  readonly modelTitle?: string;
  /** 可选右侧轻量图标按钮组（如停止 ■ 按钮）。 */
  readonly actions?: react.ReactNode;
}

/**
 * 封装移动端无扰长按手势探测器（垂直滚动或拖动超出 10px 自动取消）。
 * @param onLongPress 长按命中回调。
 * @returns 可绑定到卡片的 Touch 事件处理器。
 */
function useLongPressGesture(onLongPress: (() => void) | undefined): {
  readonly onTouchStart: (ev: react.TouchEvent) => void;
  readonly onTouchMove: (ev: react.TouchEvent) => void;
  readonly onTouchEnd: () => void;
  readonly onTouchCancel: () => void;
} {
  const timerRef = react.useRef<number | null>(null);
  const startPosRef = react.useRef<{ readonly x: number; readonly y: number } | null>(null);

  const clearTimer = react.useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPosRef.current = null;
  }, []);

  react.useEffect(() => {
    return () => clearTimer();
  }, [clearTimer]);

  const onTouchStart = (ev: react.TouchEvent): void => {
    if (onLongPress === undefined || ev.touches.length !== 1) return;

    const t = ev.touches[0];
    if (t === undefined) return;

    clearTimer();
    startPosRef.current = { x: t.clientX, y: t.clientY };
    timerRef.current = window.setTimeout(() => {
      clearTimer();
      onLongPress();
    }, LONG_PRESS_DURATION_MS);
  };

  const onTouchMove = (ev: react.TouchEvent): void => {
    const start = startPosRef.current;
    const t = ev.touches[0];
    if (start === null || t === undefined) return;

    if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE_PX) {
      clearTimer();
    }
  };

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd: clearTimer,
    onTouchCancel: clearTimer,
  };
}

/**
 * 渲染手机端共用用户消息气泡卡片。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx。
 * @param props 用户气泡内容与交互属性。
 * @returns 用户消息气泡 JSX 元素。
 */
export function UserTurnCard(props: UserTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--user';
  if (props.className !== undefined && props.className.length > 0) {
    outerClass = props.className;
  }
  const longPressHandlers = useLongPressGesture(props.onLongPress);

  return (
    <div
      className={outerClass}
      data-jump-highlighted={props.jumpHighlighted}
    >
      <div
        className="jb-user-bubble"
        onTouchStart={longPressHandlers.onTouchStart}
        onTouchMove={longPressHandlers.onTouchMove}
        onTouchEnd={longPressHandlers.onTouchEnd}
        onTouchCancel={longPressHandlers.onTouchCancel}
      >
        {props.quoteLine}
        <markdownBody.MarkdownBody markdownText={props.markdownText} />
      </div>
      <div className="jb-turn__foot">
        <span>我</span>
        {props.clockStr !== undefined && props.clockStr.length > 0 && (
          <>
            <span>·</span>
            <span>{props.clockStr}</span>
          </>
        )}
        {props.footerExtra}
      </div>
    </div>
  );
}

/**
 * 渲染手机端共用助手回复通透卡片（含模型徽章、配对工具折叠卡、Markdown 正文与长按快捷操作）。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx。
 * @param props 助手回复内容、工具列表与扩展属性。
 * @returns 助手回复卡片 JSX 元素。
 */
export function AssistantTurnCard(props: AssistantTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--assistant';
  if (props.className !== undefined && props.className.length > 0) {
    outerClass = props.className;
  }
  let modelName = '';
  if (props.model !== undefined) {
    modelName = props.model.trim();
  }
  let modelTitle = modelName;
  if (props.modelTitle !== undefined && props.modelTitle.length > 0) {
    modelTitle = props.modelTitle;
  }
  let tagColor = 'default';
  if (props.statusTagColor !== undefined && props.statusTagColor.length > 0) {
    tagColor = props.statusTagColor;
  }
  const hasTools = props.tools !== undefined && props.tools.length > 0;
  const hasBody = props.markdownText.trim().length > 0;
  const longPressHandlers = useLongPressGesture(props.onLongPress);

  return (
    <div
      className={outerClass}
      data-jump-highlighted={props.jumpHighlighted}
    >
      <div
        className="jb-assistant-card"
        onTouchStart={longPressHandlers.onTouchStart}
        onTouchMove={longPressHandlers.onTouchMove}
        onTouchEnd={longPressHandlers.onTouchEnd}
        onTouchCancel={longPressHandlers.onTouchCancel}
      >
        <div className="jb-assistant-card__head">
          <span className="jb-assistant-card__who">
            <antdIcons.RobotOutlined className="jb-icon-cyan" />
            <span>{props.botName}</span>
            {modelName.length > 0 && (
              <span className="jb-model-badge" title={modelTitle}>
                <antdIcons.ApiOutlined />
                <span>{modelName}</span>
              </span>
            )}
            {props.statusTagLabel !== undefined && props.statusTagLabel.length > 0 && (
              <antd.Tag color={tagColor} className="jb-tag-tight">
                {props.statusTagLabel}
              </antd.Tag>
            )}
          </span>
          {props.headActions !== undefined && (
            <span className="jb-assistant-card__meta">{props.headActions}</span>
          )}
        </div>

        {props.quoteLine}

        {hasTools && props.tools !== undefined && (
          <toolExecCard.ToolExecutionList tools={props.tools} compact />
        )}

        {hasBody && <markdownBody.MarkdownBody markdownText={props.markdownText} />}
      </div>
      {props.footerContent !== undefined && <div className="jb-turn__foot">{props.footerContent}</div>}
    </div>
  );
}

/**
 * 渲染手机端共用孤立工具输出回执卡片。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx。
 * @param props 工具回执状态、编号、时间与正文属性。
 * @returns 工具输出回执卡片 JSX 元素。
 */
export function ToolResultTurnCard(props: ToolResultTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--assistant';
  if (props.className !== undefined && props.className.length > 0) {
    outerClass = props.className;
  }
  let toolClass = 'jb-tool-pill';
  if (props.isError === true) {
    toolClass = 'jb-tool-pill jb-tool-pill--error';
  }
  let cleanCall = '';
  if (props.callLabel !== undefined) {
    cleanCall = props.callLabel.trim();
  }
  const hasMeta = props.metaExtra !== undefined || (props.clockStr !== undefined && props.clockStr.length > 0);

  return (
    <div className={outerClass}>
      <div className="jb-assistant-card">
        <div className="jb-assistant-card__head">
          <span className="jb-assistant-card__who">
            <antdIcons.ToolOutlined />
            {props.statusTagColor !== undefined && props.statusTagColor.length > 0 && (
              <>
                <antd.Tag color={props.statusTagColor} className="jb-tag-tight">
                  {props.statusLabel}
                </antd.Tag>
                {cleanCall.length > 0 && <span className="jb-mono-chip">{cleanCall}</span>}
              </>
            )}
            {(props.statusTagColor === undefined || props.statusTagColor.length === 0) && (
              <span>
                {props.statusLabel}
                {cleanCall.length > 0 && ` ${cleanCall}`}
              </span>
            )}
          </span>
          {hasMeta && (
            <span className="jb-assistant-card__meta">
              {props.metaExtra}
              {props.clockStr !== undefined && props.clockStr.length > 0 && <span>{props.clockStr}</span>}
            </span>
          )}
        </div>
        <pre className={toolClass}>{props.text}</pre>
      </div>
    </div>
  );
}

/**
 * 渲染高度严格控制在 32px 的共用迷你转圈胶囊（`[Spin] [模型名]` + 右侧停止/追踪按钮）。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx。
 * @param props 模型信息、可选引用条与极轻操作按钮属性。
 * @returns 迷你单行运行胶囊 JSX 元素。
 */
export function RunningStatusTurnCard(props: RunningStatusTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--assistant jb-running-turn-wrap';
  if (props.className !== undefined && props.className.length > 0) {
    outerClass = `${props.className} jb-running-turn-wrap`;
  }
  let pillLabel = '';
  if (props.model !== undefined) {
    pillLabel = props.model.trim();
  }
  if (pillLabel.length === 0 && props.fallbackLabel !== undefined) {
    pillLabel = props.fallbackLabel.trim();
  }
  if (pillLabel.length === 0) {
    pillLabel = '思考中';
  }
  let modelTitle = pillLabel;
  if (props.modelTitle !== undefined && props.modelTitle.length > 0) {
    modelTitle = props.modelTitle;
  }

  return (
    <div className={outerClass}>
      {props.quoteLine}
      <div className="jb-running-turn" role="status" aria-label={props.ariaLabel} title={modelTitle}>
        <span className="jb-running-turn__spin" aria-hidden="true">
          <antd.Spin size="small" />
        </span>
        <span className="jb-running-turn__model">{pillLabel}</span>
        {props.actions !== undefined && <span className="jb-running-turn__actions">{props.actions}</span>}
      </div>
    </div>
  );
}
