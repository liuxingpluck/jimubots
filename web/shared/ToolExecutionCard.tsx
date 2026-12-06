/**
 * 积木 AI 全站共用可折叠工具调用与返回结果卡片组件（归位 web/shared/）：
 * 1. 头部一眼呈现工具名、执行状态徽章（成功/失败/待返回）与精简单行参数摘要；
 * 2. 点击展开查看格式化缩进 JSON 入参与完整返回结果（复用 ClipboardUtils 一键复制，不误触外层点击）；
 * 3. 挂载方：MessageBubble.tsx、MapInspectorParts.tsx、WorkspaceSessionChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';

/** 头部单行参数摘要最大字符数。 */
const COMPACT_ARGS_MAX_CHARS = 96;

/** 单条工具摘要中最多拼装的入参键值对个数。 */
const COMPACT_ARGS_MAX_KEYS = 3;

/** 工具执行卡片列表组件属性。 */
export interface ToolExecutionListProps {
  /** 已配对的工具调用与执行结果数组。 */
  readonly tools: readonly types.PairedToolExecution[];
  /** 是否启用紧凑间距模式（如右侧面板或工作区聊天流）。 */
  readonly compact?: boolean;
}

/**
 * 将单个参数值格式化为适合单行头部展示的精简文本（内部辅助）。
 * @param input 原始参数值包装对象。
 * @returns 截断后的精简单行值文本。
 */
function formatArgValuePreview(input: {
  /** 单个参数键值。 */
  readonly value: unknown;
}): string {
  const val = input.value;
  if (typeof val === 'string') {
    const oneLine = val.replace(/\s+/gu, ' ').trim();
    if (oneLine.length > 36) return `"${oneLine.slice(0, 36)}…"`;

    return `"${oneLine}"`;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);

  if (val === null || val === undefined) return 'null';

  try {
    const raw = JSON.stringify(val);
    if (typeof raw !== 'string') return '';
    if (raw.length > 36) return `${raw.slice(0, 36)}…`;

    return raw;
  } catch {
    return '[对象]';
  }
}

/**
 * 提取工具入参字典的前若干关键字段生成头部精简单行摘要（内部辅助）。
 * @param input 结构化工具入参字典包装对象。
 * @returns 单行参数摘要文本（空对象返回「无入参」）。
 */
function buildCompactArgsSummary(input: {
  /** 结构化工具入参字典。 */
  readonly args: Record<string, unknown>;
}): string {
  const entries = Object.entries(input.args);
  if (entries.length === 0) return '无入参';

  const parts: string[] = [];
  const limit = Math.min(entries.length, COMPACT_ARGS_MAX_KEYS);
  for (let idx = 0; idx < limit; idx += 1) {
    const pair = entries[idx];
    if (pair === undefined) {
      continue;
    }
    parts.push(`${pair[0]}=${formatArgValuePreview({ value: pair[1] })}`);
  }
  if (entries.length > COMPACT_ARGS_MAX_KEYS) {
    parts.push(`+${String(entries.length - COMPACT_ARGS_MAX_KEYS)} 项`);
  }
  const joined = parts.join(', ');
  if (joined.length > COMPACT_ARGS_MAX_CHARS) return `${joined.slice(0, COMPACT_ARGS_MAX_CHARS)}…`;

  return joined;
}

/**
 * 将工具入参对象安全序列化为格式化缩进 JSON 文本（内部辅助）。
 * @param input 结构化入参字典包装对象。
 * @returns 缩进后的 JSON 字符串。
 */
function formatPrettyArguments(input: {
  /** 结构化工具入参字典。 */
  readonly args: Record<string, unknown>;
}): string {
  try {
    const formatted: unknown = JSON.stringify(input.args, null, 2);
    if (typeof formatted === 'string') return formatted;
  } catch {
    return '{}';
  }
  return '{}';
}

/**
 * 格式化工具返回结果文本（若本身为合法 JSON 对象或数组则自动漂亮缩进，否则原样保留）。
 * @param input 工具原始返回文本包装对象。
 * @returns 适合阅读的返回结果字符串。
 */
function formatToolResultText(input: {
  /** 工具原始输出文本。 */
  readonly text: string;
}): string {
  const trimmed = input.text.trim();
  if (trimmed.length === 0) return '（空返回）';

  const looksJson =
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (!looksJson) return input.text;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const pretty: unknown = JSON.stringify(parsed, null, 2);
    if (typeof pretty === 'string') return pretty;
  } catch {
    return input.text;
  }
  return input.text;
}

/**
 * 渲染单张可折叠的工具执行详情卡片（含头部摘要、JSON 入参与完整返回结果）。
 * @param props 单条配对工具数据与紧凑样式开关。
 * @returns 单张工具执行卡片 JSX 元素。
 */
function SingleToolExecCard(props: {
  /** 单条已配对工具执行记录。 */
  readonly tool: types.PairedToolExecution;
  /** 是否使用紧凑间距样式。 */
  readonly compact: boolean;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  /** 当前工具卡片是否处于展开态。 */
  const [expanded, setExpanded] = react.useState<boolean>(false);
  const tool = props.tool;

  //==========================================================
  //  1. 计算状态徽章样式、头部精简参数摘要与展开文本
  //==========================================================
  let statusColor = 'processing';
  let statusText = '待返回';
  if (tool.isError) {
    statusColor = 'error';
    statusText = '失败';
  }
  if (!tool.isError && tool.hasResult) {
    statusColor = 'success';
    statusText = '成功';
  }

  let cardClass = 'jb-tool-exec';
  if (tool.isError) {
    cardClass += ' jb-tool-exec--error';
  }
  if (props.compact) {
    cardClass += ' jb-tool-exec--compact';
  }

  const compactArgs = react.useMemo(() => buildCompactArgsSummary({ args: tool.arguments }), [tool.arguments]);
  const prettyArgs = react.useMemo(() => {
    if (!expanded) return '';

    return formatPrettyArguments({ args: tool.arguments });
  }, [expanded, tool.arguments]);

  const formattedResult = react.useMemo(() => {
    if (!expanded || !tool.hasResult || tool.resultText === undefined) return '';

    return formatToolResultText({ text: tool.resultText });
  }, [expanded, tool.hasResult, tool.resultText]);

  /** 复制指定代码区文本并弹出轻量反馈。 */
  const handleCopyBlock = (input: {
    /** 待复制文本。 */
    readonly text: string;
    /** 提示文案对象名称。 */
    readonly label: string;
  }): void => {
    void clipboardUtils.copyTextSafe({ text: input.text }).then((ok) => {
      if (ok) {
        void antdMsg.success(`已复制${input.label}`);
      }
    });
  };

  //==========================================================
  //  2. 渲染可点击展开的头部与详情面板（阻止冒泡免误开日志抽屉）
  //==========================================================
  return (
    <div
      className={cardClass}
      data-expanded={expanded}
      onClick={(ev) => ev.stopPropagation()}
    >
      <button
        type="button"
        className="jb-tool-exec__head"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="jb-tool-exec__caret" aria-hidden="true">
          {expanded && <antdIcons.DownOutlined />}
          {!expanded && <antdIcons.RightOutlined />}
        </span>
        <antdIcons.ToolOutlined className="jb-tool-exec__icon" />
        <span className="jb-tool-exec__name">{tool.name}</span>
        <antd.Tag color={statusColor} className="jb-tool-exec__status">
          {statusText}
        </antd.Tag>
        <span className="jb-tool-exec__args-preview" title={compactArgs}>
          {compactArgs}
        </span>
      </button>

      {expanded && (
        <div className="jb-tool-exec__body">
          <div className="jb-tool-exec__section">
            <div className="jb-tool-exec__section-head">
              <span>请求入参（JSON）</span>
              <antd.Button
                type="text"
                size="small"
                icon={<antdIcons.CopyOutlined />}
                onClick={() => handleCopyBlock({ text: prettyArgs, label: '工具入参' })}
              >
                复制
              </antd.Button>
            </div>
            <pre className="jb-tool-exec__pre">{prettyArgs}</pre>
          </div>

          <div className="jb-tool-exec__section">
            <div className="jb-tool-exec__section-head">
              <span>返回结果</span>
              {tool.hasResult && (
                <antd.Button
                  type="text"
                  size="small"
                  icon={<antdIcons.CopyOutlined />}
                  onClick={() => handleCopyBlock({ text: formattedResult, label: '工具返回结果' })}
                >
                  复制
                </antd.Button>
              )}
            </div>
            {tool.hasResult && (
              <pre className="jb-tool-exec__pre jb-tool-exec__pre--result">{formattedResult}</pre>
            )}
            {!tool.hasResult && (
              <div className="jb-tool-exec__empty">尚未收到该工具调用的返回结果</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 渲染配对后的工具调用与返回结果折叠卡片列表。
 * 挂载方：MessageBubble.tsx、MapInspectorParts.tsx、WorkspaceSessionChatPane.tsx。
 * @param props 配对工具列表与紧凑展示开关。
 * @returns 工具调用卡片集合 JSX 元素，空列表返回 null。
 */
export function ToolExecutionList(props: ToolExecutionListProps): react.JSX.Element | null {
  if (props.tools.length === 0) return null;

  const isCompact = props.compact === true;
  return (
    <div className="jb-traces-wrap">
      {props.tools.map((tool) => (
        <SingleToolExecCard key={tool.id} tool={tool} compact={isCompact} />
      ))}
    </div>
  );
}
