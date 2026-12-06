// @ts-check
/**
 * 积木 AI OpenAI 兼容协议编解码工具集（归属 model-runner 插件目录）：
 * 负责将内部会话消息与工具定义序列化为 Chat Completions 请求载荷，并将响应解析为 ModelAnswer。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/**
 * OpenAI 兼容函数调用内层签名描述。
 * @typedef {Object} OpenAiToolFunctionCall
 * @property {string} name 目标工具名称。
 * @property {string} arguments JSON 序列化后的工具入参字符串。
 */

/**
 * OpenAI 兼容助手消息携带的单条工具调用结构。
 * @typedef {Object} OpenAiToolCallPayload
 * @property {string} id 工具调用唯一 ID。
 * @property {'function'} type 工具调用类型，固定为 `'function'`。
 * @property {OpenAiToolFunctionCall} function 函数名称与入参结构。
 */

/**
 * OpenAI 兼容聊天消息体结构（完整保留助手 tool_calls 与工具回传 tool_call_id）。
 * @typedef {Object} OpenAiMessagePayload
 * @property {'system' | 'user' | 'assistant' | 'tool'} role 对话角色。
 * @property {string} content 消息正文文本。
 * @property {readonly OpenAiToolCallPayload[]} [tool_calls] 助手请求的工具调用清单。
 * @property {string} [tool_call_id] 工具输出关联的调用 ID。
 */

/**
 * OpenAI 兼容工具声明体中的函数元信息结构。
 * @typedef {Object} OpenAiToolFunctionDef
 * @property {string} name 工具唯一名称。
 * @property {string} description 工具功能说明。
 * @property {Record<string, unknown>} parameters 工具入参 JSON Schema。
 */

/**
 * OpenAI 兼容工具声明体结构。
 * @typedef {Object} OpenAiToolPayload
 * @property {'function'} type 工具类型，固定为 `'function'`。
 * @property {OpenAiToolFunctionDef} function 工具函数签名定义。
 */

/**
 * 将 积木 AI 会话消息列表与系统提示词转换为 OpenAI Chat Completions 消息数组。
 * 调用方：由 model-runner/Index.js 与 src/Check_App.ts 探针调用。
 * 关键不变量：序列化 assistant 消息时必须保留 tool_calls，确保多步工具调用上下文合法。
 * @param {{
 *   readonly systemPrompts: readonly string[],
 *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
 * }} input 系统提示词列表与会话历史消息列表。
 * @returns {OpenAiMessagePayload[]} 标准 OpenAI messages 请求数组。
 */
export function buildOpenAiMessages(input) {
  /**
   * 序列化后的 OpenAI 消息数组。
   * @type {OpenAiMessagePayload[]}
   */
  const result = [];
  /**
   * 过滤空白后的有效系统提示词片段列表。
   * @type {string[]}
   */
  const cleanPrompts = [];
  for (const line of input.systemPrompts) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      cleanPrompts.push(trimmed);
    }
  }
  const mergedSystem = cleanPrompts.join('\n\n');
  if (mergedSystem.length > 0) {
    result.push({ role: 'system', content: mergedSystem });
  }

  for (const item of input.messages) {
    // 将工具执行结果映射为 OpenAI 协议的 role=tool 消息。
    if (item.role === 'toolResult') {
      let toolCallId = '';
      if (item.toolCallId !== undefined) {
        toolCallId = item.toolCallId;
      }
      result.push({ role: 'tool', content: item.text, tool_call_id: toolCallId });
      continue;
    }

    // 保留助手消息的 tool_calls，避免后续 role=tool 消息因缺少前置 tool_calls 导致上游 400 报错。
    if (item.role === 'assistant' && item.toolCalls !== undefined && item.toolCalls.length > 0) {
      /**
       * 序列化后的助手工具调用列表。
       * @type {OpenAiToolCallPayload[]}
       */
      const serializedCalls = [];
      for (const call of item.toolCalls) {
        serializedCalls.push({
          id: call.id,                                  /** 工具调用唯一 ID */
          type: 'function',                             /** 工具调用类型固定为 function */
          function: {
            name: call.name,                              /** 目标工具名称 */
            arguments: JSON.stringify(call.arguments),    /** JSON 序列化后的工具入参 */
          },
        });
      }
      result.push({ role: 'assistant', content: item.text, tool_calls: serializedCalls });
      continue;
    }

    result.push({ role: item.role, content: item.text });
  }
  return result;
}

/**
 * 将 积木 AI 工具摘要清单转换为 OpenAI function tools 数组。
 * 调用方：由 model-runner/Index.js 在构造上游模型请求载荷时调用。
 * @param {readonly import('../../types/Types.ts').ToolSummary[]} tools 当前会话可见的工具摘要清单。
 * @returns {OpenAiToolPayload[]} OpenAI 协议 tools 声明数组。
 */
export function buildOpenAiTools(tools) {
  /**
   * 序列化后的 OpenAI 工具声明数组。
   * @type {OpenAiToolPayload[]}
   */
  const result = [];
  for (const tool of tools) {
    /**
     * 当前工具入参 JSON Schema 对象。
     * @type {Record<string, unknown>}
     */
    let parameters = { type: 'object', properties: {}, required: [] };
    if (tool.parameters !== undefined) {
      parameters = tool.parameters;
    }
    result.push({
      type: 'function',                   /** 函数工具类型 */
      function: {
        name: tool.name,                  /** 工具唯一名 */
        description: tool.description,    /** 工具功能描述 */
        parameters,                       /** 入参 Schema */
      },
    });
  }
  return result;
}

/**
 * 解析上游 OpenAI Chat Completions 响应 JSON 为标准 ModelAnswer。
 * 调用方：由 model-runner/Index.js（请求兼容模型接口）与 CheckP1Probes.js 调用。
 * @param {unknown} rawJson 上游返回的解析后 JSON 对象。
 * @returns {import('../../types/Types.ts').ModelAnswer} 结构化的文本回复与工具调用清单。
 */
export function parseOpenAiResponse(rawJson) {
  if (!recordUtils.isPlainObject(rawJson)) {
    throw new Error('上游模型响应格式异常，预期 JSON 对象');
  }
  if (!Array.isArray(rawJson.choices) || rawJson.choices.length === 0) {
    throw new Error('上游模型返回空 choices，缺少有效响应消息');
  }
  /** 上游模型响应候选列表 @type {unknown[]} */
  const choices = rawJson.choices;
  const firstChoice = choices[0];                                              // 上游返回的首条候选响应对象
  if (!recordUtils.isPlainObject(firstChoice) || !recordUtils.isPlainObject(firstChoice.message)) {
    throw new Error('上游模型响应缺少有效的 choice.message 对象');
  }
  const message = firstChoice.message;

  let replyText = '';
  if (typeof message.content === 'string') {
    replyText = message.content;
  }
  /**
   * 上游消息附带的原始工具调用列表。
   * @type {unknown[]}
   */
  let rawToolCalls = [];
  if (Array.isArray(message.tool_calls)) {
    rawToolCalls = message.tool_calls;
  }
  /**
   * 解析并校验后的内部结构化工具调用清单。
   * @type {import('../../types/Types.ts').ToolCall[]}
   */
  const toolCalls = [];
  for (const rawItem of rawToolCalls) {
    if (typeof rawItem !== 'object' || rawItem === null) {
      continue;
    }
    const item = recordUtils.toPlainObject(rawItem);
    const fn = recordUtils.toPlainObject(item.function);
    let toolName = '';
    if (typeof fn.name === 'string') {
      toolName = fn.name;
    }
    // 忽略缺少工具名的畸形调用项，防止生成无效工具调用。
    if (toolName.length === 0) {
      continue;
    }
    /**
     * 反序列化后的单个工具调用入参对象。
     * @type {Record<string, unknown>}
     */
    let parsedArgs = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim().length > 0) {
      try {
        /**
         * 从 JSON 字符串解码出的原始参数未知值。
         * @type {unknown}
         */
        const decoded = JSON.parse(fn.arguments);
        if (!recordUtils.isPlainObject(decoded)) {
          throw new Error(`模型返回的工具调用 ${toolName} 参数不是 JSON 对象`);
        }
        parsedArgs = decoded;
      } catch (parseError) {
        const msg = recordUtils.getErrorMessage(parseError);
        throw new Error(`模型返回的工具调用 ${toolName} 参数 JSON 解析失败（可能被截断）：${msg}`, { cause: parseError });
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
