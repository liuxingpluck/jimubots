/**
 * src8 模型服务插件（Cordis Service: model）：
 * 以标准 Service 类方式挂载，仅响应 session/call-model 事件，依据 Resources 中的 providers 配置调用上游模型并回写 request.answer。
 */
import * as cordis from 'cordis';
import type { ChatRequest } from '../Sessions.ts';
import type { ModelAnswer, ProviderConfig, SessionMessage, ToolCall, ToolSummary } from '../Types.ts';

declare module 'cordis' {
  interface Context {
    model: ModelHttp;  /** 模型调用服务实例 */
  }
}

/** OpenAI 兼容聊天消息体结构。 */
interface OpenAiMessagePayload {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';    /** 消息角色 */
  readonly content: string;                                   /** 消息文本内容 */
  readonly tool_call_id?: string;                             /** 工具结果对应的调用 ID */
}

/** OpenAI 兼容工具声明体结构。 */
interface OpenAiToolPayload {
  readonly type: 'function';                            /** 工具类型固定为 function */
  readonly function: {
    readonly name: string;                              /** 工具名称 */
    readonly description: string;                       /** 工具说明 */
    readonly parameters: Record<string, unknown>;       /** 入参 JSON Schema */
  };                                                    /** 函数签名定义 */
}

/**
 * 安全将未知值规整为普通键值对象（非对象返回空对象）。
 * @param value 待规整的未知值。
 * @returns 普通键值对象。
 */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/**
 * 将 src8 会话消息列表与系统提示词转换为 OpenAI Chat Completions 消息数组。
 * @param systemPrompts 系统提示词列表。
 * @param messages 会话历史消息列表。
 * @returns 标准 OpenAI messages 请求数组。
 */
function buildOpenAiMessages(
  systemPrompts: readonly string[],
  messages: readonly SessionMessage[],
): OpenAiMessagePayload[] {
  const result: OpenAiMessagePayload[] = [];  //M 待发送给上游的消息序列
  const mergedSystem = systemPrompts.map((line) => line.trim()).filter((line) => line.length > 0).join('\n\n');
  if (mergedSystem.length > 0) {
    result.push({ role: 'system', content: mergedSystem });
  }
  for (const item of messages) {
    if (item.role === 'toolResult') {
      result.push({ role: 'tool', content: item.text, tool_call_id: item.toolCallId ?? '' });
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
function buildOpenAiTools(tools: readonly ToolSummary[]): OpenAiToolPayload[] {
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
function parseOpenAiResponse(rawJson: unknown): ModelAnswer {
  const root = asRecord(rawJson);
  let choices: unknown[] = [];
  if (Array.isArray(root.choices)) {
    choices = root.choices;
  }
  const firstChoice = asRecord(choices[0]);
  const message = asRecord(firstChoice.message);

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
    const item = asRecord(rawItem);
    const fn = asRecord(item.function);
    let toolName = '';
    if (typeof fn.name === 'string') {
      toolName = fn.name;
    }
    if (toolName.length === 0) {
      continue;
    }
    let parsedArgs: Record<string, unknown> = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim().length > 0) {
      try {
        const decoded: unknown = JSON.parse(fn.arguments);
        parsedArgs = asRecord(decoded);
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

/**
 * 向 OpenAI 兼容供应商发起一次非流式 Chat Completions 请求。
 * @param provider 命中的上游供应商配置。
 * @param modelId 上游纯模型名称。
 * @param request 当前会话的对话请求载荷。
 * @returns 模型回复结果。
 */
async function callOpenAiCompatible(
  provider: ProviderConfig,
  modelId: string,
  request: ChatRequest,
): Promise<ModelAnswer> {
  const cleanBase = provider.baseUrl.replace(/\/+$/u, '');
  let endpoint = `${cleanBase}/chat/completions`;
  if (cleanBase.endsWith('/chat/completions')) {
    endpoint = cleanBase;
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json',  /** JSON 请求体类型 */
  };
  if (provider.apiKey.length > 0) {
    headers.authorization = `Bearer ${provider.apiKey}`;
  }
  const bodyPayload: Record<string, unknown> = {
    model: modelId,                                                   /** 上游纯模型 ID */
    messages: buildOpenAiMessages(request.system, request.messages),  /** 完整对话上下文 */
    stream: false,                                                    /** 首版采用非流式直返 */
  };
  if (request.tools.length > 0) {
    bodyPayload.tools = buildOpenAiTools(request.tools);
  }
  const response = await fetch(endpoint, {
    method: 'POST',                     /** HTTP POST 调用 */
    headers,                            /** 鉴权与内容头 */
    body: JSON.stringify(bodyPayload),  /** 序列化后的请求体 */
    signal: request.signal,             /** 关联会话中止信号 */
  });
  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(`上游模型接口报错（HTTP ${String(response.status)}）：${responseText.slice(0, 300)}`);
  }
  const parsedJson: unknown = JSON.parse(responseText);
  return parseOpenAiResponse(parsedJson);
}

/** Cordis 模型调用服务：响应 session/call-model 事件并把回复写回事件载荷。 */
export class ModelHttp extends cordis.Service {
  static readonly inject = ['resources'];  /** 声明前置依赖 resources 服务 */

  /**
   * 构造并挂载模型服务，向事件总线注册 session/call-model 响应函数。
   * @param ctx Cordis 上下文容器。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'model');
    ctx.resources.recordEventBinding({
      event: 'session/call-model',  /** 响应模型调用事件 */
      module: 'model-http',         /** 所属模块名称 */
      handler: 'handleCallModel',   /** 响应方法名 */
    });
    ctx.on('session/call-model', (request: ChatRequest) => this.handleCallModel(request));
  }

  /**
   * 响应 session/call-model 事件：按 Resources 解析供应商并请求上游模型，把结果写入 request.answer。
   * @param request 会话传来的对话请求载荷。
   */
  async handleCallModel(request: ChatRequest): Promise<void> {
    //G 若前置或同级监听器已填充回复或写入 stop，直接跳过避免重复发起上游请求。
    if (request.answer !== undefined || request.stop !== undefined) return;

    const target = this.ctx.resources.resolveModel(request.model);
    if (target === undefined) {
      throw new Error(`在 config.yaml 的 providers 中找不到模型对应的供应商：${request.model}`);
    }
    if (target.provider.baseUrl.length === 0) {
      throw new Error(`供应商 ${target.provider.id} 缺少 base_url 配置`);
    }
    request.answer = await callOpenAiCompatible(target.provider, target.modelId, request);
  }
}
