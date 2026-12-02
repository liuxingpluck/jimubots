/**
 * src8 OpenAI 兼容协议编解码工具集：
 * 负责将内部会话消息与工具定义序列化为 Chat Completions 请求载荷，并将响应解析为 ModelAnswer。
 */
import type { ModelAnswer, SessionMessage, ToolCall, ToolSummary } from '../Types.ts';
import * as recordUtils from './RecordUtils.ts';

/** OpenAI 兼容助手消息携带的单条工具调用结构。 */
export interface OpenAiToolCallPayload {
  readonly id: string;           /** 工具调用唯一 ID */
  readonly type: 'function';     /** 固定为 function 类型 */
  readonly function: {
    readonly name: string;       /** 目标工具名称 */
    readonly arguments: string;  /** JSON 序列化后的工具入参字符串 */
  };                             /** 工具函数调用体 */
}

/** OpenAI 兼容聊天消息体结构（完整保留助手 tool_calls 与工具回传 tool_call_id）。 */
export interface OpenAiMessagePayload {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';  /** 消息角色 */
  readonly content: string;                                 /** 消息文本内容 */
  readonly tool_calls?: readonly OpenAiToolCallPayload[];   /** 助手消息发起的工具调用清单 */
  readonly tool_call_id?: string;                           /** 工具结果对应的调用 ID */
}

/** OpenAI 兼容工具声明体结构。 */
export interface OpenAiToolPayload {
  readonly type: 'function';                          /** 工具类型固定为 function */
  readonly function: {
    readonly name: string;                            /** 工具名称 */
    readonly description: string;                     /** 工具说明 */
    readonly parameters: Record<string, unknown>;     /** 入参 JSON Schema */
  };                                                  /** 函数签名定义 */
}

/**
 * 将 src8 会话消息列表与系统提示词转换为 OpenAI Chat Completions 消息数组。
 * 关键不变量：序列化 assistant 消息时必须保留 tool_calls，确保多步工具调用上下文合法。
 * @param systemPrompts 系统提示词列表。
 * @param messages 会话历史消息列表。
 * @returns 标准 OpenAI messages 请求数组。
 */
export function buildOpenAiMessages(
  systemPrompts: readonly string[],
  messages: readonly SessionMessage[],
): OpenAiMessagePayload[] {
  const result: OpenAiMessagePayload[] = [];  //M 待发送给上游的消息序列
  const mergedSystem = systemPrompts
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n\n');
  if (mergedSystem.length > 0) {
    result.push({ role: 'system', content: mergedSystem });
  }
  for (const item of messages) {
    //M 将工具执行结果映射为 OpenAI 协议的 role=tool 消息。
    if (item.role === 'toolResult') {
      result.push({ role: 'tool', content: item.text, tool_call_id: item.toolCallId ?? '' });
      continue;
    }
    //M 保留助手消息的 tool_calls，避免后续 role=tool 消息因缺少前置 tool_calls 导致上游 400 报错。
    if (item.role === 'assistant' && item.toolCalls !== undefined && item.toolCalls.length > 0) {
      const serializedCalls: OpenAiToolCallPayload[] = item.toolCalls.map((call) => ({
        id: call.id,                                  /** 工具调用唯一 ID */
        type: 'function',                             /** 工具调用类型固定为 function */
        function: {
          name: call.name,                            /** 目标工具名称 */
          arguments: JSON.stringify(call.arguments),  /** JSON 序列化后的工具入参 */
        },                                            /** 函数调用载荷 */
      }));
      result.push({ role: 'assistant', content: item.text, tool_calls: serializedCalls });
      continue;
    }
    result.push({ role: item.role, content: item.text });
  }
  return result;
}

/**
 * 将 src8 工具摘要清单转换为 OpenAI function tools 数组。
 * @param tools 当前会话可见的工具摘要清单。
 * @returns OpenAI 协议 tools 声明数组。
 */
export function buildOpenAiTools(tools: readonly ToolSummary[]): OpenAiToolPayload[] {
  return tools.map((tool) => ({
    type: 'function',                                                                   /** 函数工具类型 */
    function: {
      name: tool.name,                                                                  /** 工具唯一名 */
      description: tool.description,                                                    /** 工具功能描述 */
      parameters: tool.parameters ?? { type: 'object', properties: {}, required: [] },  /** 入参 Schema */
    },                                                                                  /** 工具函数签名定义 */
  }));
}

/**
 * 解析上游 OpenAI Chat Completions 响应 JSON 为标准 ModelAnswer。
 * @param rawJson 上游返回的解析后 JSON 对象。
 * @returns 结构化的文本回复与工具调用清单。
 */
export function parseOpenAiResponse(rawJson: unknown): ModelAnswer {
  const root = recordUtils.asRecord(rawJson);
  let choices: unknown[] = [];
  if (Array.isArray(root.choices)) {
    choices = root.choices;
  }
  const firstChoice = recordUtils.asRecord(choices[0]);
  const message = recordUtils.asRecord(firstChoice.message);

  let replyText = '';
  if (typeof message.content === 'string') {
    replyText = message.content;
  }
  let rawToolCalls: unknown[] = [];
  if (Array.isArray(message.tool_calls)) {
    rawToolCalls = message.tool_calls;
  }
  const toolCalls: ToolCall[] = [];  //M 解析出的工具调用列表
  for (const rawItem of rawToolCalls) {
    if (typeof rawItem !== 'object' || rawItem === null) {
      continue;
    }
    const item = recordUtils.asRecord(rawItem);
    const fn = recordUtils.asRecord(item.function);
    let toolName = '';
    if (typeof fn.name === 'string') {
      toolName = fn.name;
    }
    //G 忽略缺少工具名的畸形调用项，防止生成无效工具调用。
    if (toolName.length === 0) {
      continue;
    }
    let parsedArgs: Record<string, unknown> = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim().length > 0) {
      try {
        const decoded: unknown = JSON.parse(fn.arguments);
        parsedArgs = recordUtils.asRecord(decoded);
      } catch {
        //G 上游模型返回非法 JSON 工具参数时兜底回落为空对象，交给工具参数校验层给出清晰提示。
        parsedArgs = {};
      }
    }
    let callId = `call_${String(toolCalls.length + 1)}`;
    if (typeof item.id === 'string' && item.id.length > 0) {
      callId = item.id;
    }
    toolCalls.push({
      id: callId,             /** 工具调用 ID */
      name: toolName,         /** 工具名称 */
      arguments: parsedArgs,  /** 入参对象 */
    });
  }
  return { text: replyText, toolCalls };
}
