/**
 * src8 模型运行服务插件（Cordis Service: model，模块名 model-runner）：
 * 以标准 Service 类挂载，仅通过 session/call-model（first 语义）响应会话推理请求，
 * 依据 Resources 中的 providers 配置调用上游 OpenAI 兼容接口并回写 request.answer。
 */
import * as cordis from 'cordis';
import * as contractMod from '../Contract.ts';
import type { ChatRequest } from '../Sessions.ts';
import type {
  ModelAnswer,
  ModuleManifest,
  ProviderConfig,
  SessionMessage,
  ToolCall,
  ToolSummary,
} from '../Types.ts';

declare module 'cordis' {
  interface Context {
    model: ModelRunner;  /** 模型运行服务实例 */
  }
}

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
interface OpenAiToolPayload {
  readonly type: 'function';                          /** 工具类型固定为 function */
  readonly function: {
    readonly name: string;                            /** 工具名称 */
    readonly description: string;                     /** 工具说明 */
    readonly parameters: Record<string, unknown>;     /** 入参 JSON Schema */
  };                                                  /** 函数签名定义 */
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
        id: call.id,                                /** 工具调用唯一 ID */
        type: 'function',                           /** 工具调用类型固定为 function */
        function: {
          name: call.name,                              /** 目标工具名称 */
          arguments: JSON.stringify(call.arguments),    /** JSON 序列化后的工具入参 */
        },                                          /** 函数调用载荷 */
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
    //G 忽略缺少工具名的畸形调用项，防止生成无效工具调用。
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
  //M 兼容配置中已包含完整 /chat/completions 路径的上游供应商地址。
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
  //G 上游非 2xx 响应直接截断正文并显式抛错，由会话主循环收敛为 failed。
  if (!response.ok) {
    throw new Error(`上游模型接口报错（HTTP ${String(response.status)}）：${responseText.slice(0, 300)}`);
  }
  const parsedJson: unknown = JSON.parse(responseText);
  return parseOpenAiResponse(parsedJson);
}

/** Cordis 模型运行服务：响应 session/call-model 事件并把回复写回事件载荷后收口返回 true。 */
export class ModelRunner extends cordis.Service {
  static readonly inject = ['resources'];  /** 声明前置依赖 resources 服务 */

  /** 模块自声明能力清单：纯事件驱动服务，不对外暴露直接调用方法。 */
  static readonly manifest: ModuleManifest = {
    name: 'model-runner',                                            /** 模块唯一名称 */
    serviceKey: 'model',                                             /** 挂载到 Cordis 上下文的服务键名 */
    summary: '监听 session/call-model 并调用上游大模型接口回写 request.answer',    /** 模块核心职责 */
    inject: ['resources'],                                           /** 依赖 resources 服务解析供应商 */
    emits: [],                                                       /** 本模块不主动发出事件 */
    listens: [
      {
        event: 'session/call-model',                            /** 监听的事件名称 */
        handler: 'handleCallModel',                             /** 内部响应方法名 */
        description: '解析上游供应商并调用 OpenAI 兼容接口，回写 answer 后收口',    /** 响应职责说明 */
      },
    ],                                                               /** 监听事件清单 */
    exports: [],                                                     /** 纯事件驱动，禁止外部直调内部成员 */
  };

  /**
   * 构造并挂载模型运行服务：安装边界防火墙、自登记清单并注册 session/call-model 响应函数。
   * @param ctx Cordis 上下文容器。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'model');
    contractMod.installServiceBoundary(ctx, this, ModelRunner.manifest);
    contractMod.registerModuleManifest(ctx.resources, ModelRunner.manifest);
    ctx.on('session/call-model', (request: ChatRequest) => this.handleCallModel(request));
  }

  /**
   * 响应 session/call-model 事件：解析供应商并请求上游模型，写回 request.answer 后返回 true 立即收口。
   * @param request 会话传来的对话请求载荷。
   * @returns 已处理并收口时返回 true。
   */
  private async handleCallModel(request: ChatRequest): Promise<boolean> {
    //G 若前置或同级监听器已填充回复或写入 stop，直接返回 true 收口避免重复发起上游请求。
    if (request.answer !== undefined || request.stop !== undefined) return true;

    const target = this.ctx.resources.resolveModel(request.model);
    //G 找不到对应供应商或缺少 base_url 时直接显式报错，严禁假回复兜底。
    if (target === undefined) {
      throw new Error(`在 config.yaml 的 providers 中找不到模型对应的供应商：${request.model}`);
    }
    if (target.provider.baseUrl.length === 0) {
      throw new Error(`供应商 ${target.provider.id} 缺少 base_url 配置`);
    }
    request.answer = await callOpenAiCompatible(target.provider, target.modelId, request);
    return true;
  }
}
