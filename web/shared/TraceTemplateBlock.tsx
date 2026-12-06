/**
 * 积木 AI 执行轨迹卡片预设精简信息块渲染组件（TraceTemplateBlock）：
 * 1. 直出老板最关心的 4 类预设精简信息块：
 *    - entry：入口受理消息正文 + API / Bot / 模型 / 工作区胶囊；
 *    - state_change：显眼彩色徽章直出「原状态 → 新状态」 + 步数 + 模型；
 *    - tools_list / tool_exec：清晰工具名标签组、工具执行名 + 入参/返回摘要；
 *    - prompt_inject：提示词目录 prompts/ + 各段序号/名称/路径与字数；
 * 2. 兼容呈现 message（消息角色预览）与 model_call（模型与消息条数）；
 * 3. 挂载方：web/shared/TraceStepCards.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import type * as types from '../types/Types.ts';

/** 预设模板渲染组件属性。 */
export interface TraceTemplateBlockProps {
  /** 结构化轨迹节点附带的精简模板对象。 */
  readonly template: types.TraceStepTemplate;
}

/** 会话状态编码到语义展示文案与颜色后缀的查表。 */
const STATE_STYLE_MAP: Readonly<
  Record<string, {
    /** 状态中文标签。 */
    readonly label: string;
    /** 颜色语义修饰名。 */
    readonly tone: string;
  }>
> = {
  idle: { label: 'idle · 空闲', tone: 'neutral' },
  running: { label: 'running · 运行中', tone: 'running' },
  done: { label: 'done · 已完成', tone: 'ok' },
  stopped: { label: 'stopped · 已停止', tone: 'warn' },
  failed: { label: 'failed · 失败', tone: 'err' },
  archived: { label: 'archived · 已归档', tone: 'neutral' },
};

/** 消息角色编码到中文标签的查表。 */
const ROLE_LABEL_MAP: Readonly<Record<string, string>> = {
  user: '用户提问',
  assistant: '助手回复',
  toolResult: '工具返回',
  system: '系统指令',
};

/**
 * 提取预设模板类型判别标识（同时兼容 template.type 与 template.kind）。
 * @param template 精简模板载荷。
 * @returns 规范化模板类型文本。
 */
function resolveTemplateKind(template: types.TraceStepTemplate): string {
  const rec = template as unknown as Record<string, unknown>;
  if (typeof rec.type === 'string' && rec.type.trim().length > 0) return rec.type.trim();
  if (typeof rec.kind === 'string' && rec.kind.trim().length > 0) return rec.kind.trim();

  return '';
}

/**
 * 渲染单个会话状态彩色徽章。
 * @param stateName 原始状态名。
 * @returns 彩色状态徽章 JSX 元素。
 */
function renderStateBadge(stateName: string): react.JSX.Element {
  const clean = stateName.trim() || 'unknown';
  const mapped = STATE_STYLE_MAP[clean];
  let label = clean;
  let tone = 'neutral';
  if (mapped !== undefined) {
    label = mapped.label;
    tone = mapped.tone;
  }
  return <span className={`jb-trace-state-badge jb-trace-state-badge--${tone}`}>{label}</span>;
}

/**
 * 渲染入口受理模板块：发送的消息正文 + API / Bot / 模型 / 工作区胶囊。
 * @param tpl 入口受理模板载荷。
 * @returns 入口信息块 JSX 元素。
 */
function EntryTemplateCard(tpl: types.TraceEntryTemplate): react.JSX.Element {
  return (
    <div className="jb-trace-tpl jb-trace-tpl--entry">
      <div className="jb-trace-tpl__title">
        <antdIcons.ThunderboltOutlined className="jb-icon-cyan" />
        <span>入口受理详情</span>
      </div>
      {tpl.message.trim().length > 0 && (
        <div className="jb-trace-tpl__msg-box">
          <span className="jb-trace-tpl__msg-label">消息正文</span>
          <div className="jb-trace-tpl__msg-text">{tpl.message}</div>
        </div>
      )}
      <div className="jb-trace-tpl__pills">
        {tpl.api.length > 0 && <span className="jb-trace-pill jb-trace-pill--api">API: {tpl.api}</span>}
        {tpl.botId.length > 0 && <span className="jb-trace-pill">Bot: {tpl.botId}</span>}
        {tpl.model.length > 0 && <span className="jb-trace-pill jb-trace-pill--cyan">模型: {tpl.model}</span>}
        {tpl.workspaceId.length > 0 && <span className="jb-trace-pill">工作区: {tpl.workspaceId}</span>}
      </div>
    </div>
  );
}

/**
 * 渲染状态变更模板块：原状态 → 新状态彩色徽章 + 步数 + 模型。
 * @param tpl 状态变更模板载荷。
 * @returns 状态变更信息块 JSX 元素。
 */
function StateChangeTemplateCard(tpl: types.TraceStateChangeTemplate): react.JSX.Element {
  return (
    <div className="jb-trace-tpl jb-trace-tpl--state">
      <div className="jb-trace-tpl__state-row">
        <span className="jb-trace-tpl__state-label">状态迁移</span>
        {renderStateBadge(tpl.fromState)}
        <span className="jb-trace-tpl__arrow">→</span>
        {renderStateBadge(tpl.toState)}
        <span className="jb-trace-pill">第 {String(tpl.steps)} 步</span>
        {tpl.model.length > 0 && <span className="jb-trace-pill jb-trace-pill--cyan">{tpl.model}</span>}
      </div>
    </div>
  );
}

/**
 * 渲染可用工具清单标签组模板块。
 * @param tpl 工具清单模板载荷。
 * @returns 工具清单信息块 JSX 元素。
 */
function ToolsListTemplateCard(tpl: types.TraceToolsListTemplate): react.JSX.Element {
  return (
    <div className="jb-trace-tpl jb-trace-tpl--tools">
      <div className="jb-trace-tpl__title">
        <antdIcons.AppstoreOutlined className="jb-icon-cyan" />
        <span>可用工具清单（{String(tpl.count)} 个）</span>
      </div>
      <div className="jb-trace-tpl__tool-tags">
        {tpl.tools.map((toolName, idx) => (
          <code key={`${toolName}-${String(idx)}`} className="jb-trace-tool-tag">
            {toolName}
          </code>
        ))}
      </div>
    </div>
  );
}

/**
 * 渲染工具单次执行入参/返回摘要模板块。
 * @param tpl 工具执行模板载荷。
 * @returns 工具执行信息块 JSX 元素。
 */
function ToolExecTemplateCard(tpl: types.TraceToolExecTemplate): react.JSX.Element {
  let blockClass = 'jb-trace-tpl jb-trace-tpl--tool-exec';
  if (tpl.isError) {
    blockClass += ' is-error';
  }
  return (
    <div className={blockClass}>
      <div className="jb-trace-tpl__title">
        <antdIcons.ToolOutlined className="jb-icon-cyan" />
        <span>执行工具：</span>
        <code className="jb-trace-tool-tag jb-trace-tool-tag--active">{tpl.toolName}</code>
        {tpl.isError && <span className="jb-trace-state-badge jb-trace-state-badge--err">执行异常</span>}
      </div>
      {tpl.argsPreview.trim().length > 0 && (
        <div className="jb-trace-tpl__io-row">
          <span className="jb-trace-tpl__io-key">入参摘要</span>
          <pre className="jb-trace-tpl__io-pre">{tpl.argsPreview}</pre>
        </div>
      )}
      {tpl.resultPreview.trim().length > 0 && (
        <div className="jb-trace-tpl__io-row">
          <span className="jb-trace-tpl__io-key">返回摘要</span>
          <pre className="jb-trace-tpl__io-pre">{tpl.resultPreview}</pre>
        </div>
      )}
    </div>
  );
}

/**
 * 渲染系统提示词分段注入模板块（目录 prompts/ 与各段名称、相对路径与字数）。
 * @param tpl 提示词注入模板载荷。
 * @returns 提示词注入清单块 JSX 元素。
 */
function PromptInjectTemplateCard(tpl: types.TracePromptInjectTemplate): react.JSX.Element {
  let dirLabel = 'prompts/';
  if (tpl.promptDir.trim().length > 0) {
    dirLabel = tpl.promptDir.trim();
  }
  let totalChars = 0;
  for (const seg of tpl.segments) {
    totalChars += seg.chars;
  }

  return (
    <div className="jb-trace-tpl jb-trace-tpl--prompt">
      <div className="jb-trace-tpl__title">
        <antdIcons.FileTextOutlined className="jb-icon-cyan" />
        <span>提示词目录：</span>
        <code className="jb-trace-tpl__dir-code">{dirLabel}</code>
        <span className="jb-trace-tpl__stat">
          {String(tpl.segments.length)} 段 · {String(totalChars)} 字符
        </span>
      </div>
      <div className="jb-trace-tpl__prompt-list">
        {tpl.segments.map((seg, idx) => (
          <div key={`${seg.path}-${String(idx)}`} className="jb-trace-tpl__prompt-row">
            <span className="jb-trace-tpl__prompt-name">
              {String(seg.order)}. {seg.name}
            </span>
            <code className="jb-trace-tpl__prompt-path">{seg.path}</code>
            <span className="jb-trace-tpl__prompt-chars">{String(seg.chars)} 字</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 渲染消息写入或模型调用精简辅助模板块。
 * @param kind 模板类型标识。
 * @param template 原始模板载荷。
 * @returns 精简信息块 JSX 元素或 null。
 */
function renderAuxTemplate(kind: string, template: types.TraceStepTemplate): react.JSX.Element | null {
  if (kind === 'message') {
    const msgTpl = template as types.TraceMessageTemplate;
    let roleLabel = msgTpl.role;
    const mapped = ROLE_LABEL_MAP[msgTpl.role];
    if (mapped !== undefined) {
      roleLabel = mapped;
    }
    return (
      <div className="jb-trace-tpl jb-trace-tpl--msg">
        <div className="jb-trace-tpl__msg-inline">
          <span className="jb-trace-pill">{roleLabel}</span>
          <span className="jb-trace-tpl__msg-preview">{msgTpl.preview}</span>
        </div>
      </div>
    );
  }
  if (kind === 'model_call') {
    const callTpl = template as types.TraceModelCallTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--model">
        <div className="jb-trace-tpl__pills">
          <span className="jb-trace-pill jb-trace-pill--cyan">模型: {callTpl.model}</span>
          <span className="jb-trace-pill">携带消息: {String(callTpl.messageCount)} 条</span>
        </div>
      </div>
    );
  }
  return null;
}

/**
 * 根据轨迹节点的预设 template 类型分派渲染对应高可读信息卡片。
 * 挂载方：web/shared/TraceStepCards.tsx。
 * @param props 包含 template 联合对象的属性。
 * @returns 预设信息块 JSX 元素或 null。
 */
export function TraceTemplateBlock(props: TraceTemplateBlockProps): react.JSX.Element | null {
  const kind = resolveTemplateKind(props.template);
  if (kind === 'entry') return EntryTemplateCard(props.template as types.TraceEntryTemplate);

  if (kind === 'state_change') {
    return StateChangeTemplateCard(props.template as types.TraceStateChangeTemplate);
  }
  if (kind === 'tools_list') {
    return ToolsListTemplateCard(props.template as types.TraceToolsListTemplate);
  }
  if (kind === 'tool_exec') {
    return ToolExecTemplateCard(props.template as types.TraceToolExecTemplate);
  }
  if (kind === 'prompt_inject') {
    return PromptInjectTemplateCard(props.template as types.TracePromptInjectTemplate);
  }
  return renderAuxTemplate(kind, props.template);
}
