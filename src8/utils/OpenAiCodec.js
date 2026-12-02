// @ts-check
/**
 * 积木 AI OpenAI 兼容协议编解码工具集：
 * 负责将内部会话消息与工具定义序列化为 Chat Completions 请求载荷，并将响应解析为 ModelAnswer。
 */
import * as recordUtils from './RecordUtils.js';

/**
 * OpenAI 兼容助手消息携带的单条工具调用结构。
 * @typedef {{
 *   readonly id: string,
 *   readonly type: 'function',
 *   readonly function: { readonly name: string, readonly arguments: string },
 * }} OpenAiToolCallPayload
 */

/**
 * OpenAI 兼容聊天消息体结构（完整保留助手 tool_calls 与工具回传 tool_call_id）。
 * @typedef {{
 *   readonly role: 'system' | 'user' | 'assistant' | 'tool',
 *   readonly content: string,
 *   readonly tool_calls?: readonly OpenAiToolCallPayload[],
 *   readonly tool_call_id?: string,
 * }} OpenAiMessagePayload
 */

/**
 * OpenAI 兼容工具声明体结构。
 * @typedef {{
 *   readonly type: 'function',
 *   readonly function: {
 *     readonly name: string,
 *     readonly description: string,
 *     readonly parameters: Record<string, unknown>,
 *   },
 * }} OpenAiToolPayload
 */

/**
 * 将 积木 AI 会话消息列表与系统提示词转换为 OpenAI Chat Completions 消息数组。
 * 关键不变量：序列化 assistant 消息时必须保留 tool_calls，确保多步工具调用上下文合法。
 * @param {readonly string[]} systemPrompts 系统提示词列表。
 * @param {readonly import('../Types.ts').SessionMessage[]} messages 会话历史消息列表。
 * @returns {OpenAiMessagePayload[]} 标准 OpenAI messages 请求数组。
 */
export function buildOpenAiMessages(systemPrompts, messages) {
  /** @type {OpenAiMessagePayload[]} */
  const result = [];  //M 待发送给上游的消息序列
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
      /** @type {OpenAiToolCallPayload[]} */
      const serializedCalls = item.toolCalls.map((call) => ({
        id: call.id,                                  /** 工具调用唯一 ID */
        type: 'function',                             /** 工具调用类型固定为 function */
        function: {
          name: call.name,                              /** 目标工具名称 */
          arguments: JSON.stringify(call.arguments),    /** JSON 序列化后的工具入参 */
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
 * 将 积木 AI 工具摘要清单转换为 OpenAI function tools 数组。
 * @param {readonly import('../Types.ts').ToolSummary[]} tools 当前会话可见的工具摘要清单。
 * @returns {OpenAiToolPayload[]} OpenAI 协议 tools 声明数组。
 */
export function buildOpenAiTools(tools) {
  return tools.map((tool) => ({
    type: 'function',                                                                   /** 函数工具类型 */
    function: {
      name: tool.name,                                                                    /** 工具唯一名 */
      description: tool.description,                                                      /** 工具功能描述 */
      parameters: tool.parameters ?? { type: 'object', properties: {}, required: [] },    /** 入参 Schema */
    },                                                                                  /** 工具函数签名定义 */
  }));
}

/**
 * 解析上游 OpenAI Chat Completions 响应 JSON 为标准 ModelAnswer。
 * @param {unknown} rawJson 上游返回的解析后 JSON 对象。
 * @returns {import('../Types.ts').ModelAnswer} 结构化的文本回复与工具调用清单。
 */
export function parseOpenAiResponse(rawJson) {
  const root = recordUtils.转为普通对象(rawJson);
  /** @type {unknown[]} */
  let choices = [];
  if (Array.isArray(root.choices)) {
    choices = root.choices;
  }
  const firstChoice = recordUtils.转为普通对象(choices[0]);
  const message = recordUtils.转为普通对象(firstChoice.message);

  let replyText = '';
  if (typeof message.content === 'string') {
    replyText = message.content;
  }
  /** @type {unknown[]} */
  let rawToolCalls = [];
  if (Array.isArray(message.tool_calls)) {
    rawToolCalls = message.tool_calls;
  }
  /** @type {import('../Types.ts').ToolCall[]} */
  const toolCalls = [];  //M 解析出的工具调用列表
  for (const rawItem of rawToolCalls) {
    if (typeof rawItem !== 'object' || rawItem === null) {
      continue;
    }
    const item = recordUtils.转为普通对象(rawItem);
    const fn = recordUtils.转为普通对象(item.function);
    let toolName = '';
    if (typeof fn.name === 'string') {
      toolName = fn.name;
    }
    //G 忽略缺少工具名的畸形调用项，防止生成无效工具调用。
    if (toolName.length === 0) {
      continue;
    }
    /** @type {Record<string, unknown>} */
    let parsedArgs = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim().length > 0) {
      try {
        /** @type {unknown} */
        const decoded = JSON.parse(fn.arguments);
        parsedArgs = recordUtils.转为普通对象(decoded);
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
      id: callId,               /** 工具调用 ID */
      name: toolName,           /** 工具名称 */
      arguments: parsedArgs,    /** 入参对象 */
    });
  }
  return { text: replyText, toolCalls };
}
