/**
 * 积木 AI 独立手机端结构化执行轨迹树与精简模板强类型契约定义：
 * 1. 对齐后端 GET /api/sessions/:id/log 返回的 treeSteps 树形结构化步骤；
 * 2. 覆盖入口受理、状态变更、消息预览、工具清单、工具执行、提示词注入与模型调用 7 类模板；
 * 3. 调用方：web-mobile/types/Types.ts、web-mobile/core/ApiClient.ts、
 *           web-mobile/stores/SessionLogStore.ts、web-mobile/shared/TraceTreeBuilder.ts、
 *           web-mobile/shared/TraceStepCards.tsx。
 */

/** 可点击查看完整脱敏 JSON 快照的引用描述符。 */
export interface TracePayloadRef {
  /** 日期子目录（YYYYMMDD）。 */
  readonly date: string;
  /** 快照 JSON 文件名。 */
  readonly file: string;
  /** 日志中的相对路径文本。 */
  readonly relPath: string;
}

/** 入口受理精简模板（template.type = 'entry'）。 */
export interface TraceEntryTemplate {
  /** 模板类型标识。 */
  readonly type?: 'entry';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'entry';
  /** 入口 HTTP API 或渠道标识。 */
  readonly api: string;
  /** 发送的原始消息正文。 */
  readonly message: string;
  /** 目标受理机器人 ID。 */
  readonly botId: string;
  /** 目标或解析后的模型标识。 */
  readonly model: string;
  /** 归属工作区 ID。 */
  readonly workspaceId: string;
}

/** 会话状态迁移精简模板（template.type = 'state_change'）。 */
export interface TraceStateChangeTemplate {
  /** 模板类型标识。 */
  readonly type?: 'state_change';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'state_change';
  /** 变更前会话状态。 */
  readonly fromState: string;
  /** 变更后新会话状态。 */
  readonly toState: string;
  /** 当前累计推理步数。 */
  readonly steps: number;
  /** 当前绑定模型标识。 */
  readonly model: string;
}

/** 会话消息写入精简模板（template.type = 'message'）。 */
export interface TraceMessageTemplate {
  /** 模板类型标识。 */
  readonly type?: 'message';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'message';
  /** 消息角色（user / assistant / toolResult）。 */
  readonly role: string;
  /** 裁剪后的消息正文预览。 */
  readonly preview: string;
}

/** 可用工具清单声明精简模板（template.type = 'tools_list'）。 */
export interface TraceToolsListTemplate {
  /** 模板类型标识。 */
  readonly type?: 'tools_list';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'tools_list';
  /** 可用工具总数量。 */
  readonly count: number;
  /** 可用工具唯一名称列表。 */
  readonly tools: readonly string[];
}

/** 单次工具实际执行精简模板（template.type = 'tool_exec'）。 */
export interface TraceToolExecTemplate {
  /** 模板类型标识。 */
  readonly type?: 'tool_exec';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'tool_exec';
  /** 执行的目标工具名称。 */
  readonly toolName: string;
  /** 工具入参精简摘要。 */
  readonly argsPreview: string;
  /** 工具执行返回精简摘要。 */
  readonly resultPreview: string;
  /** 工具执行是否发生报错。 */
  readonly isError: boolean;
}

/** 单段注入提示词文件描述项。 */
export interface TracePromptSegmentItem {
  /** 注入顺序编号（1 起）。 */
  readonly order: number;
  /** 提示词段中文名称。 */
  readonly name: string;
  /** 提示词相对文件路径（如 prompts/01_dsh_base.md）。 */
  readonly path: string;
  /** 该段提示词字符数。 */
  readonly chars: number;
}

/** 系统提示词分段注入精简模板（template.type = 'prompt_inject'）。 */
export interface TracePromptInjectTemplate {
  /** 模板类型标识。 */
  readonly type?: 'prompt_inject';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'prompt_inject';
  /** 生效提示词根目录（如 prompts/）。 */
  readonly promptDir: string;
  /** 按顺序注入的各段提示词路径与字数列表。 */
  readonly segments: readonly TracePromptSegmentItem[];
}

/** 模型单次调用请求精简模板（template.type = 'model_call'）。 */
export interface TraceModelCallTemplate {
  /** 模板类型标识。 */
  readonly type?: 'model_call';
  /** 兼容可选 kind 别名标识。 */
  readonly kind?: 'model_call';
  /** 调用的模型标识。 */
  readonly model: string;
  /** 携带的上下文消息条数。 */
  readonly messageCount: number;
}

/** 轨迹步骤附带的精简模板联合类型。 */
export type TraceStepTemplate =
  | TraceEntryTemplate
  | TraceStateChangeTemplate
  | TraceMessageTemplate
  | TraceToolsListTemplate
  | TraceToolExecTemplate
  | TracePromptInjectTemplate
  | TraceModelCallTemplate;

/** 后端返回的单个结构化 N 层调用树步骤（来自 <sessionId>.trace.jsonl）。 */
export interface StructuredTraceStep {
  /** 递增步骤序号。 */
  readonly seq: number;
  /** 当前调用跨度唯一 ID。 */
  readonly spanId: string;
  /** 父级调用跨度 ID（根步骤为空串或 null）。 */
  readonly parentSpanId?: string | null;
  /** 调用树嵌套深度（0 为根层）。 */
  readonly depth: number;
  /** 触发时刻文本（HH:mm:ss.SSS）。 */
  readonly time: string;
  /** 节点日志类别（ENTRY / CALL / EMIT / HANDLE / HTTP / READ / ERROR 等）。 */
  readonly kind: string;
  /** 发起调用的插件或来源标识。 */
  readonly from: string;
  /** 目标函数、插件方法或事件名称。 */
  readonly target: string;
  /** 相对 src/ 的源码文件与行号位置。 */
  readonly source: string;
  /** 中文业务原因说明。 */
  readonly reason: string;
  /** 可选执行耗时（毫秒数字或带单位字符串）。 */
  readonly durationMs?: number | string;
  /** 可选补充返回值或执行摘要文本。 */
  readonly summary?: string;
  /** 可选脱敏 JSON 载荷路径或结构引用。 */
  readonly payloadRef?: string | TracePayloadRef;
  /** 可选预设精简展示模板数据。 */
  readonly template?: TraceStepTemplate;
}
