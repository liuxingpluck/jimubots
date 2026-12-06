/**
 * 积木 AI 共用对话流消息卡片原语组件（归属 web/shared/）：
 * 1. 沉淀机器人连续流与工作区多轮聊天区共用的 4 种卡片骨架（用户气泡 / 助手回复 / 工具回执 / 运行中等待条）；
 * 2. 完整保留既有语义 Sass 类名、可折叠工具卡、模型徽章与数据属性；
 * 3. 挂载方：MessageBubble.tsx、TurnSubCards.tsx、WorkspaceChatTurnList.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as markdownBody from './MarkdownBody.tsx';
import * as thinkingEffortSelect from './ThinkingEffortSelect.tsx';
import * as toolExecCard from './ToolExecutionCard.tsx';

/** 共用用户消息气泡卡片组件属性。 */
export interface UserTurnCardProps {
  /** 外层容器自定义样式类名（默认 jb-turn jb-turn--user）。 */
  readonly className?: string;
  /** 是否处于当前执行轨迹选中高亮态。 */
  readonly traceActive?: boolean;
  /** 是否处于会话地图定位高亮态。 */
  readonly located?: boolean;
  /** 是否处于原消息/回复双向跳转短暂高亮态。 */
  readonly jumpHighlighted?: boolean;
  /** 点击整行消息容器时的回调（例如打开右侧执行轨迹）。 */
  readonly onClick?: () => void;
  /** 可选前导原提问引用提示元素。 */
  readonly quoteLine?: react.ReactNode;
  /** 用户消息正文 Markdown 文本。 */
  readonly markdownText: string;
  /** 可选气泡外层包装函数（如挂载右键上下文菜单）。 */
  readonly wrapBubble?: (bubbleEl: react.JSX.Element) => react.ReactElement;
  /** 可选本地格式化时钟文本（HH:mm:ss）。 */
  readonly clockStr?: string;
  /** 可选底栏追加操作或状态说明元素。 */
  readonly footerExtra?: react.ReactNode;
}

/** 共用助手回复卡片组件属性。 */
export interface AssistantTurnCardProps {
  /** 外层容器自定义样式类名（默认 jb-turn jb-turn--assistant）。 */
  readonly className?: string;
  /** 是否处于当前执行轨迹选中高亮态。 */
  readonly traceActive?: boolean;
  /** 是否处于会话地图定位高亮态。 */
  readonly located?: boolean;
  /** 是否处于原消息/回复双向跳转短暂高亮态。 */
  readonly jumpHighlighted?: boolean;
  /** 点击整行消息容器时的回调。 */
  readonly onClick?: () => void;
  /** 当前回复归属机器人展示名称。 */
  readonly botName: string;
  /** 可选本次回复生效模型标识。 */
  readonly model?: string;
  /** 可选模型徽章悬停提示文案。 */
  readonly modelTitle?: string;
  /** 可选本轮思考强度档位（渲染于模型胶囊旁）。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 可选异常或终止状态标签文案（如「已终止」「失败」「异常」）。 */
  readonly statusTagLabel?: string;
  /** 可选异常或终止状态标签颜色。 */
  readonly statusTagColor?: string;
  /** 可选回复时间短文本（HH:mm:ss，统一渲染于底部元信息栏）。 */
  readonly clockStr?: string;
  /** 可选卡片底部右侧快捷操作按钮区（如复制按钮）。 */
  readonly headActions?: react.ReactNode;
  /** 可选前导原提问引用提示元素。 */
  readonly quoteLine?: react.ReactNode;
  /** 可选本轮配对工具调用与返回结果列表。 */
  readonly tools?: readonly types.PairedToolExecution[];
  /** 工具执行卡片是否启用紧凑布局。 */
  readonly compactTools?: boolean;
  /** 助手回复 Markdown 正文文本。 */
  readonly markdownText: string;
  /** 可选卡片主体外层包装函数（如挂载右键上下文菜单）。 */
  readonly wrapCard?: (cardEl: react.JSX.Element) => react.ReactElement;
  /** 可选卡片底部栏扩展链接或状态节点（如轨迹直跳与回复跳转）。 */
  readonly footerContent?: react.ReactNode;
}

/** 共用独立工具返回回执卡片组件属性。 */
export interface ToolResultTurnCardProps {
  /** 外层容器自定义样式类名（默认 jb-turn jb-turn--assistant）。 */
  readonly className?: string;
  /** 是否处于当前执行轨迹选中高亮态。 */
  readonly traceActive?: boolean;
  /** 是否处于会话地图定位高亮态。 */
  readonly located?: boolean;
  /** 是否处于原消息/回复双向跳转短暂高亮态。 */
  readonly jumpHighlighted?: boolean;
  /** 点击整行消息容器时的回调。 */
  readonly onClick?: () => void;
  /** 工具状态说明文案（如「工具返回」「工具异常」「工具报错」）。 */
  readonly statusLabel: string;
  /** 可选工具状态 AntD Tag 色彩（传入时以 Tag 展示，缺省以纯文本展示）。 */
  readonly statusTagColor?: string;
  /** 可选关联工具调用 ID 标签（如 `#call_1`）。 */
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

/** 共用运行中并发迷你胶囊组件属性。 */
export interface RunningStatusTurnCardProps {
  /** 外层容器自定义样式类名（默认 jb-turn jb-turn--assistant）。 */
  readonly className?: string;
  /** 是否处于当前执行轨迹选中高亮态。 */
  readonly traceActive?: boolean;
  /** 是否处于会话地图定位高亮态。 */
  readonly located?: boolean;
  /** 是否处于原消息/回复双向跳转短暂高亮态。 */
  readonly jumpHighlighted?: boolean;
  /** 点击整行运行胶囊容器时的回调。 */
  readonly onClick?: () => void;
  /** 胶囊无障碍朗读标签。 */
  readonly ariaLabel: string;
  /** 可选前导原提问引用提示元素（贴在胶囊上方极轻一行）。 */
  readonly quoteLine?: react.ReactNode;
  /** 模型标识未就绪时的兜底短文案（如机器人名或「思考中」）。 */
  readonly fallbackLabel?: string;
  /** 可选正在执行的模型标识。 */
  readonly model?: string;
  /** 可选模型胶囊悬停提示文案（可含步数或预览详情）。 */
  readonly modelTitle?: string;
  /** 可选当前运行会话的思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 可选右侧轻量图标按钮组（如轨迹图标、小停止图标）。 */
  readonly actions?: react.ReactNode;
}

/**
 * 渲染共用用户消息气泡卡片（含可选引用条、右键菜单包装与底栏）。
 * 挂载方：MessageBubble.tsx、WorkspaceChatTurnList.tsx。
 * @param props 用户气泡内容与交互回调属性。
 * @returns 用户消息气泡 JSX 元素。
 */
export function UserTurnCard(props: UserTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--user';
  if (props.className !== undefined && props.className.length > 0) {
    outerClass = props.className;
  }

  let bubbleEl: react.ReactElement = (
    <div className="jb-user-bubble">
      {props.quoteLine}
      <markdownBody.MarkdownBody markdownText={props.markdownText} />
    </div>
  );
  if (props.wrapBubble !== undefined) {
    bubbleEl = props.wrapBubble(bubbleEl);
  }

  return (
    <div
      className={outerClass}
      data-trace-active={props.traceActive}
      data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted}
      onClick={props.onClick}
    >
      {bubbleEl}
      <div className="jb-turn__foot">
        {props.clockStr !== undefined && props.clockStr.length > 0 && (
          <span>{props.clockStr}</span>
        )}
        {props.footerExtra}
      </div>
    </div>
  );
}

/**
 * 渲染共用 Grok-Bot 风格助手回复块（无顶部多余头栏，直接呈现实心深灰内容块与底部统一元信息行）。
 * 挂载方：MessageBubble.tsx、WorkspaceChatTurnList.tsx。
 * @param props 助手回复内容、工具列表、时钟、模型标识与底部操作属性。
 * @returns 助手回复卡片 JSX 元素。
 */
export function AssistantTurnCard(props: AssistantTurnCardProps): react.JSX.Element {

  //==========================================================
  //  1. 规整外层类名、机器人名、时间、模型与状态标签元数据
  //==========================================================
  let outerClass = 'jb-turn jb-turn--assistant';
  if (props.className !== undefined && props.className.length > 0) {
    outerClass = props.className;
  }
  let cleanClock = '';
  if (props.clockStr !== undefined) {
    cleanClock = props.clockStr.trim();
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
  const hasStatusTag = props.statusTagLabel !== undefined && props.statusTagLabel.length > 0;
  const hasTools = props.tools !== undefined && props.tools.length > 0;
  const hasBody = props.markdownText.trim().length > 0;
  const hasFooter =
    cleanClock.length > 0
    || modelName.length > 0
    || hasStatusTag
    || props.footerContent !== undefined
    || props.headActions !== undefined
    || hasBody;

  //==========================================================
  //  2. 直接渲染引用条、工具卡与 Markdown 正文内容块，将全量元信息收口至底栏
  //==========================================================
  let cardEl: react.ReactElement = (
    <div className="jb-assistant-card">
      {props.quoteLine}

      {hasTools && props.tools !== undefined && (
        <toolExecCard.ToolExecutionList tools={props.tools} compact={props.compactTools} />
      )}

      {hasBody && <markdownBody.MarkdownBody markdownText={props.markdownText} />}
    </div>
  );
  if (props.wrapCard !== undefined) {
    cardEl = props.wrapCard(cardEl);
  }

  return (
    <div
      className={outerClass}
      data-trace-active={props.traceActive}
      data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted}
      onClick={props.onClick}
    >
      {cardEl}
      {hasFooter && (
        <div className="jb-turn__foot">
          {cleanClock.length > 0 && <span>{cleanClock}</span>}
          {modelName.length > 0 && (
            <span className="jb-turn__foot-model" title={modelTitle}>
              {modelName}
            </span>
          )}
          <thinkingEffortSelect.ThinkingEffortBadge
            effort={props.thinkingEffort}
            showMutedIconWhenNone
            compact
          />
          {hasStatusTag && (
            <antd.Tag color={tagColor} className="jb-tag-tight">
              {props.statusTagLabel}
            </antd.Tag>
          )}
          {props.footerContent}
          {props.headActions !== undefined && (
            <span className="jb-turn__foot-actions">{props.headActions}</span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染共用孤立工具输出回执卡片（支持错误红框与可选轨迹/编号徽章）。
 * 挂载方：TurnSubCards.tsx、WorkspaceChatTurnList.tsx。
 * @param props 工具回执状态、编号、时间与正文属性。
 * @returns 工具输出回执卡片 JSX 元素。
 */
export function ToolResultTurnCard(props: ToolResultTurnCardProps): react.JSX.Element {

  //==========================================================
  //  1. 计算卡片外层样式、工具错误徽章及调用标识文本
  //==========================================================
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

  //==========================================================
  //  2. 渲染工具输出回执卡片头部状态标签与等宽正文区
  //==========================================================
  return (
    <div
      className={outerClass}
      data-trace-active={props.traceActive}
      data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted}
      onClick={props.onClick}
    >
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
 * 渲染共用运行中极简迷你转圈胶囊（紧贴内容宽度的单行 `[Spin] [模型名]` + 极轻轨迹/停止图标）。
 * 挂载方：TurnSubCards.tsx、WorkspaceChatTurnList.tsx。
 * @param props 模型信息、可选引用条与极轻图标操作按钮属性。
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
  let displayLabel = '正在思考中…';
  if (pillLabel.length > 0) {
    displayLabel = `${pillLabel} · 正在思考中…`;
  }
  let modelTitle = displayLabel;
  if (props.modelTitle !== undefined && props.modelTitle.length > 0) {
    modelTitle = props.modelTitle;
  }

  return (
    <div
      className={outerClass}
      data-trace-active={props.traceActive}
      data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted}
      onClick={props.onClick}
    >
      {props.quoteLine}
      <div className="jb-running-turn" role="status" aria-label={props.ariaLabel} title={modelTitle}>
        <span className="jb-running-turn__spin" aria-hidden="true">
          <antd.Spin size="small" />
        </span>
        <span className="jb-running-turn__model">{displayLabel}</span>
        {props.thinkingEffort !== undefined && (
          <thinkingEffortSelect.ThinkingEffortBadge effort={props.thinkingEffort} compact />
        )}
        {props.actions !== undefined && <span className="jb-running-turn__actions">{props.actions}</span>}
      </div>
    </div>
  );
}
