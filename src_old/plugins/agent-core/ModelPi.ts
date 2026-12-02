/**
 * 多供应商模型适配核心模块（Cordis Service: modelPi，归属 agent-core 插件）：
 * 基于预批 @earendil-works/pi-ai 构建真实多协议流分派、工具 Schema 透传、多供应商隔离加载与离线可注入 transport。
 */
import * as piAi from '@earendil-works/pi-ai';
import * as anthropicMessagesLazy from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import * as azureResponsesLazy from '@earendil-works/pi-ai/api/azure-openai-responses.lazy';
import * as googleGenAiLazy from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import * as googleVertexLazy from '@earendil-works/pi-ai/api/google-vertex.lazy';
import * as mistralConversationsLazy from '@earendil-works/pi-ai/api/mistral-conversations.lazy';
import * as openaiCodexLazy from '@earendil-works/pi-ai/api/openai-codex-responses.lazy';
import * as openaiCompletionsLazy from '@earendil-works/pi-ai/api/openai-completions.lazy';
import * as openaiResponsesLazy from '@earendil-works/pi-ai/api/openai-responses.lazy';
import * as piMessagesLazy from '@earendil-works/pi-ai/api/pi-messages.lazy';
import * as cordis from 'cordis';
import type { ChatRequest, ModelAnswer, SessionMessage } from '../../Sessions.ts';
import type { ToolCall, ToolSummary } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import type { ProviderConfig } from '../../utils/Checks.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as security from '../../utils/Security.ts';

declare module 'cordis' {
  interface Context {
    modelPi: ModelPiService;  /** 基于 @earendil-works/pi-ai 的多供应商模型调度服务 */
  }
}

declare module '../../Sessions.ts' {
  interface ChatRequest {
    botId?: string;                         /** 可选当前轮次归属机器人配置 ID */
    fallbackModels?: readonly string[];     /** 可选当前轮次显式透传的备用模型链 */
  }
}

/** 单个供应商的加载状态记录（单家失效隔离，不拖垮整体服务启动）。 */
export interface ProviderStatusItem {
  readonly id: string;                   /** 供应商配置唯一 ID */
  readonly api: string;                  /** 使用的 pi-ai 流协议标识 */
  readonly baseUrl: string;              /** 供应商接口根地址 */
  readonly proxy: string;                /** 出站代理策略展示值（inherit / direct / origin） */
  readonly state: 'ok' | 'failed';       /** 挂载状态（ok 可用 / failed 隔离失败） */
  readonly error: string;                /** 挂载失败时的错误说明 */
  readonly models: readonly string[];    /** 已声明的模型 ID 列表 */
}

/** 单个模型熔断健康状态。 */
export type ModelHealthState = 'healthy' | 'cooldown';

/** Token 用量统计来源（upstream 上游实测 / estimated 字符估算 / mixed 混合 / none 尚无记录）。 */
export type ModelUsageSource = 'none' | 'upstream' | 'estimated' | 'mixed';

/** 单个模型的健康度、冷却状态与内存用量统计快照条目。 */
export interface ModelHealthEntry {
  readonly model: string;                      /** 完整模型标识（provider/modelId） */
  readonly providerId: string;                 /** 所属供应商 ID */
  readonly modelId: string;                    /** 模型 ID */
  readonly state: ModelHealthState;            /** 当前健康状态（healthy / cooldown） */
  readonly totalCalls: number;                 /** 累计调用尝试次数 */
  readonly successCount: number;               /** 累计成功次数 */
  readonly failureCount: number;               /** 累计失败次数 */
  readonly consecutiveFailures: number;        /** 当前连续可熔断失败次数 */
  readonly cooldownUntil: number | null;       /** 冷却截止毫秒时间戳（健康时为 null） */
  readonly cooldownRemainingMs: number;        /** 距离冷却结束的剩余毫秒数 */
  readonly lastError: string;                  /** 最近一次失败原因摘要（无为空串） */
  readonly lastStatusCode: number | null;      /** 最近一次 HTTP 状态码（如有） */
  readonly lastUsedAt: number | null;          /** 最近一次调用毫秒时间戳 */
  readonly inputTokens: number;                /** 累计输入 Token（优先真实 usage，缺省按字符估算） */
  readonly outputTokens: number;               /** 累计输出 Token（优先真实 usage，缺省按字符估算） */
  readonly totalTokens: number;                /** 累计总 Token 数 */
  readonly usageSource: ModelUsageSource;      /** 用量统计来源标识 */
  readonly estimatedCost: number;              /** 累计估算或实测费用 */
}

/** 全局模型健康度、熔断冷却与 Token 用量汇总快照。 */
export interface ModelHealthSnapshot {
  readonly generatedAt: number;                    /** 快照生成毫秒时间戳 */
  readonly totalModels: number;                    /** 已登记或已统计的模型数量 */
  readonly activeCooldownCount: number;            /** 当前处于冷却熔断状态的模型数 */
  readonly models: readonly ModelHealthEntry[];    /** 按模型标识排序的健康度列表 */
}

/** 配置指定模型备用模型链的单对象入参（遵循 `#783` 规范）。 */
export interface SetFallbackModelsInput {
  readonly model: string;                        /** 主模型完整标识（provider/modelId） */
  readonly fallbackModels: readonly string[];    /** 按优先顺序排列的备用模型链 */
}

/** 离线或自定义模型传输层入参。 */
export interface ModelPiTransportInput {
  readonly providerId: string;                 /** 目标供应商 ID */
  readonly model: piAi.Model<piAi.Api>;        /** 目标 pi-ai 模型元数据 */
  readonly context: piAi.TranscriptContext;    /** 转换后的 pi-ai 对话上下文 */
  readonly apiKey: string;                     /** 鉴权 API Key（仅内部流转） */
  readonly signal: AbortSignal | undefined;    /** 请求中止信号 */
  readonly fetch?: piAi.FetchFunction;         /** 本次请求注入的请求级 fetch 实现 */
  readonly transport?: piAi.Transport;         /** 本次请求指定的传输方式（如 codex 代理强制 sse） */
}

/** 可注入的离线传输回调（供 bun test 零费用、零联网走完完整 pi-ai 链路）。 */
export type ModelPiTransport = (
  input: ModelPiTransportInput,
) => Promise<piAi.AssistantMessage> | piAi.AssistantMessage;

/** 模型工具调用 JSON 参数解析失败结构化异常（禁止静默填 `{}` 执行工具）。 */
export class ToolCallArgumentsError extends Error {
  readonly toolName: string;          /** 参数解析失败的工具名称 */
  readonly callId: string;            /** 工具调用唯一 ID */
  readonly argumentsError: string;    /** JSON 参数解析失败原因详情 */

  /**
   * 构造工具调用参数解析失败异常实例。
   * @param toolName 目标工具名称。
   * @param callId 工具调用唯一 ID。
   * @param argumentsError JSON 参数解析错误原文。
   */
  constructor(toolName: string, callId: string, argumentsError: string) {
    super(`工具 ${toolName}（${callId}）参数解析失败：${argumentsError}`);
    this.name = 'ToolCallArgumentsError';
    this.toolName = toolName;
    this.callId = callId;
    this.argumentsError = argumentsError;
  }
}

/** @earendil-works/pi-ai 真实协议懒加载工厂注册表（按 cfg.api 分派，共 9 种干净协议）。 */
const REAL_API_FACTORY_MAP = new Map<string, () => piAi.ProviderStreams>([
  ['openai-completions', () => openaiCompletionsLazy.openAICompletionsApi()],             /** OpenAI Chat Completions */
  ['openai-responses', () => openaiResponsesLazy.openAIResponsesApi()],                   /** OpenAI Responses API */
  ['anthropic-messages', () => anthropicMessagesLazy.anthropicMessagesApi()],             /** Anthropic Messages API */
  ['azure-openai-responses', () => azureResponsesLazy.azureOpenAIResponsesApi()],         /** Azure OpenAI Responses */
  ['openai-codex-responses', () => openaiCodexLazy.openAICodexResponsesApi()],            /** OpenAI Codex Responses */
  ['google-generative-ai', () => googleGenAiLazy.googleGenerativeAIApi()],                /** Google Gemini GenAI */
  ['google-vertex', () => googleVertexLazy.googleVertexApi()],                            /** Google Cloud Vertex AI */
  ['mistral-conversations', () => mistralConversationsLazy.mistralConversationsApi()],    /** Mistral Conversations */
  ['pi-messages', () => piMessagesLazy.piMessagesApi()],                                  /** Pi Messages 标准协议 */
]);

/** 支持的真实 pi-ai 协议清单。 */
export const SUPPORTED_MODEL_APIS: readonly string[] = [...REAL_API_FACTORY_MAP.keys()];

/**
 * 按协议名获取 @earendil-works/pi-ai 真实流实现。
 * @param api 配置中的协议标识（如 openai-completions、anthropic-messages）。
 * @returns pi-ai ProviderStreams 实例。
 */
export function getRealApiStreams(api: string): piAi.ProviderStreams {
  const factory = REAL_API_FACTORY_MAP.get(api);
  //G 未知或拼写错误的流协议在装配期即显式拦截。
  if (factory === undefined) {
    throw new Error(`model-pi：不支持的模型协议 api：${api}`);
  }
  return factory();
}

/** 拒绝注入自定义 fetch 的 Google 协议集合（op.5.5 R6：google-generative-ai / google-vertex）。 */
const NON_CUSTOM_FETCH_APIS = new Set(['google-generative-ai', 'google-vertex']);

/** 仅允许安全位图格式的图片 Base64 Data URL 解析正则（严防 SVG/HTML XSS）。 */
const SAFE_IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/iu;

/** 单张安全图片 Data URL 字符长度硬上限（与 Bots.ts 对齐，约 4MB 原图）。 */
const MAX_SAFE_IMAGE_DATA_URL_LEN = 6 * 1024 * 1024;

/** 默认零成本计费占位对象（用于拼装历史 assistant 消息与离线错误兜底）。 */
const ZERO_USAGE: piAi.Usage = {
  input: 0,                                                                /** 输入 token 数 */
  output: 0,                                                               /** 输出 token 数 */
  cacheRead: 0,                                                            /** 提示词缓存读取 token 数 */
  cacheWrite: 0,                                                           /** 提示词缓存写入 token 数 */
  totalTokens: 0,                                                          /** 合计消耗 token 数 */
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },    /** 各维度计费费用明细 */
};

/**
 * 构建带标准字段的 pi-ai 模型元数据定义（放开 text + image 多模态输入）。
 * @param cfg 供应商配置。
 * @param modelId 模型 ID。
 * @returns pi-ai Model 对象。
 */
function buildPiModel(cfg: ProviderConfig, modelId: string): piAi.Model<piAi.Api> {
  return {
    id: modelId,                                                   /** 模型唯一 ID */
    name: modelId,                                                 /** 模型展示名称 */
    api: cfg.api,                                                  /** 遵循的 pi-ai 流协议 */
    provider: cfg.id,                                              /** 所属供应商 ID */
    baseUrl: cfg.baseUrl,                                          /** 上游接口根地址 */
    input: ['text', 'image'],                                      /** 支持文本与安全图片多模态输入 */
    reasoning: false,                                              /** 是否默认开启深度思考模式 */
    contextWindow: 128000,                                         /** 默认上下文窗口大小 */
    maxTokens: 4096,                                               /** 单次响应最大输出 token */
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },    /** 默认零计费费率配置 */
  };
}

/**
 * 从会话用户消息附件中提取安全位图图片内容块（严禁 SVG/HTML 及超限 Data URL）。
 * @param attachments 会话消息可选附件列表。
 * @returns 标准 pi-ai ImageContent 数组。
 */
function extractSafeImageBlocks(attachments: SessionMessage['attachments']): piAi.ImageContent[] {
  if (attachments === undefined || attachments.length === 0) return [];

  const images: piAi.ImageContent[] = [];
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || typeof attachment.dataUrl !== 'string') {
      continue;
    }

    const trimmedUrl = attachment.dataUrl.trim();
    if (trimmedUrl.length === 0 || trimmedUrl.length > MAX_SAFE_IMAGE_DATA_URL_LEN) {
      continue;
    }

    const matched = SAFE_IMAGE_DATA_URL_RE.exec(trimmedUrl);
    if (matched === null) {
      continue;
    }

    let mimeType = matched[1].toLowerCase();
    if (mimeType === 'image/jpg') {
      mimeType = 'image/jpeg';
    }
    const base64Body = matched[2].replace(/\s+/gu, '');
    if (base64Body.length === 0) {
      continue;
    }

    images.push({
      type: 'image',          /** 多模态图片内容块类型 */
      data: base64Body,       /** 剥离前缀后的纯 Base64 图像载荷 */
      mimeType,               /** 归一化位图 MIME 类型 */
    });
  }
  return images;
}

/**
 * 将任意工具参数对象规整为 pi-ai JsonObject。
 * @param rawArgs 原始参数记录。
 * @returns JsonObject 副本。
 */
function toJsonObject(rawArgs: Record<string, unknown>): piAi.JsonObject {
  const serialized = JSON.stringify(rawArgs);
  return JSON.parse(serialized) as piAi.JsonObject;
}

/**
 * 将 JimuBots 工具摘要转换为标准 JSON Schema，优先透传真实 JSON Schema，退化时亦保留 requiredParams 字段。
 * @param tool 工具摘要。
 * @returns 兼容 pi-ai 1.7+ Tool.parameters 的标准 JSON Schema 对象。
 */
function resolvePiToolParameters(tool: ToolSummary): Record<string, unknown> {
  //M 优先透传工具注册时声明的完整 JSON Schema 副本。
  if (tool.parameters !== undefined) return { ...tool.parameters };

  const required = [...(tool.requiredParams ?? [])];
  if (required.length === 0) {
    return {
      type: 'object',                /** 无参数工具根节点对象类型 */
      properties: {},                /** 空属性定义表 */
      additionalProperties: true,    /** 允许工具扩展未显式声明字段 */
    };
  }

  //M 未传完整 Schema 时，依据必填参数列表兜底构造 string 属性约束，确保模型知晓传参字段。
  const properties: Record<string, Record<string, unknown>> = {};
  for (const key of required) {
    properties[key] = { type: 'string' };
  }
  return {
    type: 'object',                  /** 兜底入参对象根节点类型 */
    properties,                      /** 从 requiredParams 推导的字段定义 */
    required,                        /** 必填入参字段清单 */
    additionalProperties: true,      /** 允许工具扩展其余未显式声明字段 */
  };
}

/**
 * 根据历史消息查找某 toolCallId 对应的工具名称。
 * @param messages 会话消息列表。
 * @param toolCallId 工具调用 ID。
 * @returns 匹配的工具名或默认占位名。
 */
function getToolNameByCallId(messages: readonly SessionMessage[], toolCallId: string): string {
  for (const msg of messages) {
    if (msg.role !== 'assistant' || msg.toolCalls === undefined) {
      continue;
    }
    for (const call of msg.toolCalls) {
      if (call.id === toolCallId) return call.name;
    }
  }
  return 'unknown_tool';
}

/**
 * 将 JimuBots 会话 ChatRequest 转换为标准 @earendil-works/pi-ai Context（含系统提示词、真实工具 Schema 与消息历史）。
 * @param req JimuBots 会话请求。
 * @param model 目标 pi-ai 模型元数据。
 * @returns 标准 pi-ai Context。
 */
export function buildPiContext(req: ChatRequest, model: piAi.Model<piAi.Api>): piAi.Context {
  //M 1. 转换当前会话可见工具清单为 pi-ai Tool 数组（含完整 JSON Schema）。
  const piTools: piAi.Tool[] = req.tools.map((tool) => ({
    name: tool.name,                              /** 工具唯一名称 */
    description: tool.description,                /** 工具功能描述 */
    parameters: resolvePiToolParameters(tool),    /** 转换后的 pi-ai 入参 Schema */
  }));

  //M 2. 依次转换 user / assistant / toolResult 三类历史消息。
  const piMessages: piAi.Message[] = [];
  for (const msg of req.messages) {
    if (msg.role === 'user') {
      if (model.input.includes('image')) {
        const imageBlocks = extractSafeImageBlocks(msg.attachments);
        if (imageBlocks.length > 0) {
          const userContent: Array<piAi.TextContent | piAi.ImageContent> = [];
          if (msg.text.length > 0) {
            userContent.push({ type: 'text', text: msg.text });
          }
          userContent.push(...imageBlocks);
          piMessages.push({
            role: 'user',                  /** 用户多模态输入消息角色 */
            content: userContent,          /** 文本与安全图片内容块列表 */
            timestamp: msg.timestamp,      /** 消息毫秒时间戳 */
          });
          continue;
        }
      }

      piMessages.push({
        role: 'user',                  /** 用户输入消息角色 */
        content: msg.text,             /** 用户文本正文 */
        timestamp: msg.timestamp,      /** 消息毫秒时间戳 */
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: Array<piAi.TextContent | piAi.ToolCall> = [];
      if (msg.text.length > 0) {
        blocks.push({ type: 'text', text: msg.text });
      }
      //M 存在 toolCalls 时同步把 stopReason 标为 toolUse，供多轮工具对话协议对齐。
      let stopReason: piAi.StopReason = 'stop';
      if (msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
        stopReason = 'toolUse';
        for (const call of msg.toolCalls) {
          blocks.push({
            type: 'toolCall',                           /** 工具调用内容块类型 */
            id: call.id,                                /** 工具调用 ID */
            name: call.name,                            /** 目标工具名称 */
            arguments: toJsonObject(call.arguments),    /** 规整后的 JSON 参数对象 */
          });
        }
      }
      piMessages.push({
        role: 'assistant',           /** 助手消息角色 */
        content: blocks,             /** 文本与工具调用内容块列表 */
        api: model.api,              /** 本步关联的协议标识 */
        provider: model.provider,    /** 所属供应商 ID */
        model: model.id,             /** 所属模型 ID */
        usage: ZERO_USAGE,           /** 历史消息占位计费信息 */
        stopReason,                  /** 该步停止原因 */
        timestamp: msg.timestamp,    /** 消息毫秒时间戳 */
      });
      continue;
    }

    //M 工具结果消息：从历史 assistant 调用中反查 toolName，补齐 pi-ai 协议必填字段。
    const callId = msg.toolCallId ?? '';
    piMessages.push({
      role: 'toolResult',                                     /** 工具执行结果角色 */
      toolCallId: callId,                                     /** 关联的工具调用 ID */
      toolName: getToolNameByCallId(req.messages, callId),    /** 反查到的工具名称 */
      content: [{ type: 'text', text: msg.text }],            /** 工具输出文本内容块 */
      isError: msg.isError === true,                          /** 是否为错误结果标志 */
      timestamp: msg.timestamp,                               /** 消息毫秒时间戳 */
    });
  }

  //M 3. 合并所有插件注入的系统提示词段落（若为空则保持 undefined）。
  let systemPrompt: string | undefined;
  if (req.system.length > 0) {
    systemPrompt = req.system.join('\n\n');
  }

  return {
    systemPrompt,            /** 拼接后的最终系统提示词 */
    messages: piMessages,    /** 转换后的 pi-ai 消息序列 */
    tools: piTools,          /** 可供模型调用的工具 Schema 列表 */
  };
}

/**
 * 将 @earendil-works/pi-ai 的 AssistantMessage 解析为 JimuBots 标准 ModelAnswer（存在坏 JSON 参数时抛结构化错误）。
 * @param message pi-ai 返回的助手消息。
 * @returns JimuBots 会话可直接消费的 ModelAnswer。
 */
export function parsePiAssistantMessage(message: piAi.AssistantMessage): ModelAnswer {
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];

  for (const block of message.content) {
    if (block.type === 'text') {
      texts.push(block.text);
      continue;
    }
    if (block.type === 'toolCall') {
      //G 检测到流式 JSON 参数解析损坏时，立即抛 ToolCallArgumentsError，绝不静默传 {} 执行。
      if (block.argumentsError !== undefined && block.argumentsError.length > 0) {
        throw new ToolCallArgumentsError(block.name, block.id, block.argumentsError);
      }
      toolCalls.push({
        id: block.id,                  /** 工具调用 ID */
        name: block.name,              /** 目标工具名 */
        arguments: block.arguments,    /** 已解析的结构化入参 */
      });
    }
  }

  return {
    text: texts.join(''),    /** 拼接后的助手自然语言文本 */
    toolCalls,               /** 解析确认的工具调用清单 */
  };
}

/**
 * 构造基于 pi-ai EventStream 的真实协议 + 离线可注入旁路混合流接口：
 * 仅当 getTransport() 返回非空函数时走离线 transport，否则直接分派给 @earendil-works/pi-ai 真实流实现。
 * @param providerId 供应商 ID。
 * @param realStreams 按协议分派得到的 pi-ai 真实 ProviderStreams。
 * @param getTransport 读取当前离线 transport 回调的函数。
 * @param getApiKey 读取当前供应商密钥的函数。
 * @returns 符合 pi-ai ProviderStreams 契约的流接口。
 */
function buildProviderStreams(
  providerId: string,
  realStreams: piAi.ProviderStreams,
  getTransport: () => ModelPiTransport | undefined,
  getApiKey: () => string,
): piAi.ProviderStreams {
  //M 离线测试旁路：将自定义 transport 返回值包装为标准 pi-ai EventStream 事件序列。
  const dispatchOffline = (
    model: piAi.Model<piAi.Api>,
    context: piAi.TranscriptContext,
    transport: ModelPiTransport,
    options?: piAi.StreamOptions,
  ): piAi.AssistantMessageEventStream => {
    const stream = piAi.createAssistantMessageEventStream();
    void Promise.resolve()
      .then(() =>
        transport({
          providerId,                                  /** 目标供应商唯一 ID */
          model,                                       /** pi-ai 模型元数据 */
          context,                                     /** 转换后的对话上下文 */
          apiKey: options?.apiKey ?? getApiKey(),      /** 生效的鉴权 API Key */
          signal: options?.signal,                     /** 可选请求中止信号 */
          fetch: options?.fetch,                       /** 可选请求级代理 fetch */
          transport: options?.transport,               /** 可选显式传输方式 */
        }),
      )
      .then((assistant) => {
        //G 若离线桩直接返回 error / aborted，先发 error 事件再结束流。
        if (assistant.stopReason === 'error' || assistant.stopReason === 'aborted') {
          stream.push({ type: 'error', reason: assistant.stopReason, error: assistant });
          stream.end(assistant);
          return;
        }

        //M 正常返回时依次发送 start 与 done 事件，保留 toolUse/length/deferred 结束原因。
        stream.push({ type: 'start', partial: assistant });
        let doneReason: 'stop' | 'length' | 'toolUse' | 'deferred' = 'stop';
        if (assistant.stopReason === 'toolUse') {
          doneReason = 'toolUse';
        }
        if (assistant.stopReason === 'length' || assistant.stopReason === 'deferred') {
          doneReason = assistant.stopReason;
        }
        stream.push({ type: 'done', reason: doneReason, message: assistant });
        stream.end(assistant);
      })
      .catch((error: unknown) => {
        //G 离线桩抛出异常时转换为标准 AssistantMessage 错误事件，防止流永久挂起。
        let detail = String(error);
        if (error instanceof Error) {
          detail = error.message;
        }
        const errMsg: piAi.AssistantMessage = {
          role: 'assistant',           /** 助手错误消息角色 */
          content: [],                 /** 失败时内容块置空 */
          api: model.api,              /** 关联协议标识 */
          provider: model.provider,    /** 供应商 ID */
          model: model.id,             /** 模型 ID */
          usage: ZERO_USAGE,           /** 零计费占位 */
          stopReason: 'error',         /** 错误终止原因 */
          errorMessage: detail,        /** 异常摘要详情 */
          timestamp: Date.now(),       /** 错误发生时间戳 */
        };
        stream.push({ type: 'error', reason: 'error', error: errMsg });
        stream.end(errMsg);
      });

    return stream;
  };

  return {
    /** 完整流调用入口：未注入离线桩时直连真实 pi-ai 协议流。 */
    stream(model, context, options) {
      const transport = getTransport();
      if (transport === undefined) return realStreams.stream(model, context, options);

      return dispatchOffline(model, context, transport, options);
    },
    /** 简化流调用入口：未注入离线桩时直连真实 pi-ai 协议流。 */
    streamSimple(model, context, options) {
      const transport = getTransport();
      if (transport === undefined) return realStreams.streamSimple(model, context, options);

      return dispatchOffline(model, context, transport, options);
    },
  };
}

/**
 * 解析 `<providerId>/<modelId>` 格式的模型标识。
 * @param spec 模型配置字符串。
 * @returns 拆出的供应商与模型 ID；格式不匹配返回 undefined。
 */
function parseModelSpec(spec: string): { providerId: string; modelId: string } | undefined {
  const slash = spec.indexOf('/');
  //G 必须包含有效 `/` 分隔符且左右两段皆非空。
  if (slash <= 0 || slash === spec.length - 1) return undefined;

  return {
    providerId: spec.slice(0, slash).trim(),    /** 解析出的供应商 ID */
    modelId: spec.slice(slash + 1).trim(),      /** 解析出的模型 ID */
  };
}

/** 指数退避冷却初始窗口（30 秒）。 */
const COOLDOWN_BASE_MS = 30_000;

/** 指数退避冷却最大封顶窗口（5 分钟）。 */
const COOLDOWN_MAX_MS = 5 * 60 * 1000;

/** 单次推理最多串联的候选模型总数上限（主模型 + 备用链）。 */
const MAX_CANDIDATE_MODELS = 8;

/** 可触发冷却与备用切换的瞬态网络错误码集合。 */
const RETRYABLE_NET_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'TIMEOUT_ERROR',
]);

/** 内部可变的单模型健康状态与用量统计记录。 */
interface MutableModelHealthRecord {
  readonly model: string;                      /** 完整模型标识（provider/modelId） */
  readonly providerId: string;                 /** 所属供应商 ID */
  readonly modelId: string;                    /** 模型 ID */
  generation: number;                          /** 状态代次号（防旧探针回调覆盖新状态） */
  totalCalls: number;                          /** 累计尝试次数 */
  successCount: number;                        /** 累计成功次数 */
  failureCount: number;                        /** 累计失败次数 */
  consecutiveFailures: number;                 /** 连续可熔断失败计数 */
  cooldownUntil: number | null;                /** 冷却截止毫秒时间戳（未冷却为 null） */
  lastError: string;                           /** 最近一次失败原因摘要 */
  lastStatusCode: number | null;               /** 最近一次 HTTP 状态码 */
  lastUsedAt: number | null;                   /** 最近一次调用毫秒时间戳 */
  inputTokens: number;                         /** 累计输入 Token 数 */
  outputTokens: number;                        /** 累计输出 Token 数 */
  totalTokens: number;                         /** 累计总 Token 数 */
  hasUpstreamUsage: boolean;                   /** 是否记录过上游真实 usage */
  hasEstimatedUsage: boolean;                  /** 是否记录过估算用量 */
  estimatedCost: number;                       /** 累计费用 */
}

/** 模型调用失败分类结论。 */
interface ClassifiedModelFailure {
  readonly kind: 'aborted' | 'retryable' | 'non_retryable';    /** 故障类别（中止 / 可回退冷却 / 禁盲退） */
  readonly statusCode: number | null;                          /** 解析出的 HTTP 状态码 */
  readonly retryAfterMs: number | null;                        /** 上游显式返回的 Retry-After 毫秒数 */
  readonly message: string;                                    /** 错误摘要文本 */
}

/**
 * 归一化备用模型字符串列表（去除空串并保持顺序去重）。
 * @param rawList 未知待解析列表。
 * @returns 去重后的有效模型标识数组。
 */
function parseFallbackStringList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];

  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (typeof entry !== 'string') {
      continue;
    }
    const clean = entry.trim();
    if (clean.length === 0 || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

/**
 * 从错误对象结构字段或错误文本提取 HTTP 状态码（优先读取 `status` / `statusCode` 数值字段）。
 * @param error 捕获的异常对象。
 * @param message 错误摘要文本。
 * @returns 3 位 HTTP 状态码或 null。
 */
function extractHttpStatusCode(error: unknown, message: string): number | null {
  if (checks.isRecord(error)) {
    const rawStatus = error.statusCode ?? error.status;
    if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
      return rawStatus;
    }
  }
  const msgMatch = /\b(?:http\s*)?(400|401|403|404|422|429|5\d{2})\b/iu.exec(message);
  if (msgMatch !== null) return Number(msgMatch[1]);

  return null;
}

/**
 * 从错误对象读取上游显式指定的重试等待时间（毫秒，缺失返回 null）。
 * @param error 捕获的异常对象。
 * @returns 等待毫秒数或 null。
 */
function extractRetryAfterMs(error: unknown): number | null {
  if (!checks.isRecord(error)) return null;

  const rawRetryAfterMs = error.retryAfterMs;
  if (typeof rawRetryAfterMs === 'number' && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 0) {
    return Math.ceil(rawRetryAfterMs);
  }
  return null;
}

/**
 * 严格判定模型调用异常归类：
 * 1. 用户中止 / AbortError 立即停机不冷却不切换；
 * 2. 400 / 401 / 403 / 404 / 422、参数校验/鉴权错误及损坏工具 JSON 参数绝不盲目乱退；
 * 3. 429、5xx（500~599）、超时与明确网络断开故障进入指数冷却与备用链回退。
 * @param error 捕获的模型调用异常。
 * @param message 错误文本。
 * @param signalAborted 会话中止信号是否已触发。
 * @returns 结构化故障分类。
 */
function classifyModelFailure(error: unknown, message: string, signalAborted: boolean): ClassifiedModelFailure {
  if (signalAborted || (error instanceof Error && error.name === 'AbortError')) {
    return { kind: 'aborted', statusCode: null, retryAfterMs: null, message };
  }
  if (error instanceof ToolCallArgumentsError || error instanceof security.SecurityError) {
    return { kind: 'non_retryable', statusCode: null, retryAfterMs: null, message };
  }

  const statusCode = extractHttpStatusCode(error, message);
  const retryAfterMs = extractRetryAfterMs(error);
  if (statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 422) {
    return { kind: 'non_retryable', statusCode, retryAfterMs: null, message };
  }

  const authOrBadParamRe = new RegExp(
    '\\b(?:unauthorized|invalid_api_key|invalid api key|authentication_error|'
      + 'invalid_request_error|bad request|permission_denied)\\b',
    'iu',
  );
  if (authOrBadParamRe.test(message)) {
    return { kind: 'non_retryable', statusCode, retryAfterMs: null, message };
  }

  if (statusCode === 429 || (statusCode !== null && statusCode >= 500 && statusCode <= 599)) {
    return { kind: 'retryable', statusCode, retryAfterMs, message };
  }

  if (checks.isRecord(error) && typeof error.code === 'string') {
    if (RETRYABLE_NET_ERROR_CODES.has(error.code.trim().toUpperCase())) {
      return { kind: 'retryable', statusCode, retryAfterMs, message };
    }
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { kind: 'retryable', statusCode, retryAfterMs, message };
  }

  const transientRe = new RegExp(
    '\\b(?:rate[_ ]limit|too many requests|timed?\\s*out|timeout|fetch failed|econnreset|'
      + 'econnrefused|etimedout|enotfound|eai_again|service unavailable|bad gateway|'
      + 'gateway timeout|overloaded|socket hang up|network error)\\b',
    'iu',
  );
  if (transientRe.test(message)) return { kind: 'retryable', statusCode, retryAfterMs, message };

  return { kind: 'non_retryable', statusCode, retryAfterMs: null, message };
}

/**
 * 基于已转换后的 pi-ai Context 字符总量估算本次输入 Token 数（仅在无真实 usage 时兜底）。
 * @param piContext 发送给模型的 pi-ai 对话上下文。
 * @returns 非负估算输入 Token 数。
 */
function estimateContextInputTokens(piContext: piAi.Context): number {
  let totalChars = 0;
  if (typeof piContext.systemPrompt === 'string') {
    totalChars += piContext.systemPrompt.length;
  }
  if (Array.isArray(piContext.messages)) {
    totalChars += JSON.stringify(piContext.messages).length;
  }
  if (Array.isArray(piContext.tools) && piContext.tools.length > 0) {
    totalChars += JSON.stringify(piContext.tools).length;
  }
  if (totalChars <= 0) return 0;

  return Math.max(1, Math.ceil(totalChars / 4));
}

/**
 * 基于模型返回的文本与工具调用 JSON 长度估算输出 Token 数（仅在无真实 usage 时兜底）。
 * @param assistant pi-ai 返回的助手消息对象。
 * @returns 非负估算输出 Token 数。
 */
function estimateAssistantOutputTokens(assistant: piAi.AssistantMessage): number {
  let totalChars = 0;
  for (const block of assistant.content) {
    if (block.type === 'text') {
      totalChars += block.text.length;
      continue;
    }
    if (block.type === 'toolCall') {
      totalChars += block.name.length + JSON.stringify(block.arguments ?? {}).length;
    }
  }
  if (totalChars <= 0) return 0;

  return Math.max(1, Math.ceil(totalChars / 4));
}

/**
 * 计算统计来源状态标识（none / upstream / estimated / mixed）。
 * @param hasUpstream 是否存在上游真实计量。
 * @param hasEstimated 是否存在本地字符估算计量。
 * @returns 归一化来源标签。
 */
function resolveUsageSource(hasUpstream: boolean, hasEstimated: boolean): ModelUsageSource {
  if (hasUpstream && hasEstimated) return 'mixed';
  if (hasUpstream) return 'upstream';
  if (hasEstimated) return 'estimated';

  return 'none';
}

/**
 * 多供应商模型调度服务：管理 pi-ai Models 注册表、隔离单家失败、自动熔断冷却、备用模型链回退、用量统计与 SEC-02/SEC-05 防护。
 */
export class ModelPiService extends cordis.Service {
  readonly models: piAi.MutableModels;                                                /** pi-ai 可变多供应商模型注册表 */
  private readonly rawConfig: unknown;                                                /** 插件可选原始挂载配置 */
  private readonly providers = new Map<string, ProviderConfig>();                     /** providerId → 已挂载配置 */
  private readonly providerFetchMap = new Map<string, piAi.FetchFunction>();          /** providerId → 请求级代理 */
  private readonly statusList: ProviderStatusItem[] = [];                             /** 供应商隔离加载状态列表 */
  private readonly explicitFallbackChains = new Map<string, readonly string[]>();     /** 显式配置的备用模型链 */
  private readonly configBotFallbackChains = new Map<string, readonly string[]>();    /** 单 Bot 主模型备用链 */
  private readonly configBotFallbackChainsByBotId = new Map<
    string,
    { readonly model: string; readonly chain: readonly string[] }
  >();                                                                           /** 按 botId 索引的备用模型链 */
  private readonly configuredBotIds = new Set<string>();                         /** 已配置的机器人 ID 集合 */
  private readonly globalFallbackModels: string[] = [];                          /** 全局默认备用模型链 */
  private readonly modelHealth = new Map<string, MutableModelHealthRecord>();    /** 模型健康度与用量统计 */
  private readonly probingModels = new Set<string>();                            /** 半开恢复探测并发独占锁 */
  private nowFn: () => number = () => Date.now();                                /** 可注入时钟函数 */
  private transport: ModelPiTransport | undefined;                               /** 可注入离线测试传输回调 */

  /**
   * 初始化多供应商模型调度服务：加载初始供应商与备用链清单并监听 config/reloaded 与 session/before-model。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'modelPi');
    this.rawConfig = rawConfig;
    this.models = piAi.createModels();
    this.initPluginFallbackConfig();
    this.reloadFromConfig();

    //M 配置重载时重新隔离装载全部供应商，保持模型注册表与备用链同步最新配置。
    ctx.on('config/reloaded', () => {
      this.reloadFromConfig();
    });

    //M 关口一（session/before-model）：命中已注册供应商时走 pi-ai 请求装配、熔断备用链与用量统计。
    ctx.on('session/before-model', async (req: ChatRequest) => {
      //G 已有回答或已喊停的请求直接跳过。
      if (req.answer !== undefined || req.stop !== undefined) return;

      const parsed = parseModelSpec(req.model);
      if (parsed === undefined) return;

      //G 未注册在本插件内的供应商前缀（如 mock/*）跳过放行。
      if (!this.providers.has(parsed.providerId)) return;

      await this.handleBeforeModel(req);
    });
  }

  /**
   * 解析并初始化插件挂载配置中的备用模型链配置。
   */
  private initPluginFallbackConfig(): void {
    if (!checks.isRecord(this.rawConfig)) return;

    const rawFallbacks = this.rawConfig.fallbackModels ?? this.rawConfig.fallback_models;
    if (Array.isArray(rawFallbacks)) {
      this.globalFallbackModels.push(...parseFallbackStringList(rawFallbacks));
      return;
    }
    if (checks.isRecord(rawFallbacks)) {
      for (const [modelKey, rawChain] of Object.entries(rawFallbacks)) {
        const cleanKey = modelKey.trim();
        const parsedChain = parseFallbackStringList(rawChain);
        if (cleanKey.length > 0 && parsedChain.length > 0) {
          this.explicitFallbackChains.set(cleanKey, parsedChain);
        }
      }
    }
  }

  /**
   * 注入可替换的离线传输回调（测试中零费用、零联网跑完 model-pi 全链路）。
   * @param transport 传输函数或 undefined。
   */
  setTransport(transport: ModelPiTransport | undefined): void {
    this.transport = transport;
  }

  /**
   * 注入可控时钟函数（用于单测精确步进验证 30s → 60s → 120s 封顶 5min 指数冷却窗口；传 undefined 恢复真实时钟）。
   * @param nowFn 返回毫秒时间戳的时钟函数或 undefined。
   */
  setClock(nowFn: (() => number) | undefined): void {
    if (nowFn === undefined) {
      this.nowFn = () => Date.now();
      return;
    }
    this.nowFn = nowFn;
  }

  /**
   * 为指定主模型显式设置或覆盖备用模型链（`#783` 单对象入参）。
   * @param input 含主模型标识与备用模型数组的单对象配置。
   */
  setFallbackModels(input: SetFallbackModelsInput): void {
    const cleanModel = input.model.trim();
    if (cleanModel.length === 0) return;

    const cleanedChain = parseFallbackStringList(input.fallbackModels);
    if (cleanedChain.length === 0) {
      this.explicitFallbackChains.delete(cleanModel);
      return;
    }
    this.explicitFallbackChains.set(cleanModel, cleanedChain);
  }

  /**
   * 返回各模型当前健康状态、熔断冷却截止时间与内存 Token 用量统计快照（纯内存零 DB 迁移）。
   * @returns 汇总模型健康度与用量快照。
   */
  getModelHealthSnapshot(): ModelHealthSnapshot {
    const nowMs = this.nowFn();
    const entries: ModelHealthEntry[] = [];
    let activeCooldownCount = 0;

    const sortedRecords = [...this.modelHealth.values()].sort((itemA, itemB) =>
      itemA.model.localeCompare(itemB.model),
    );
    for (const rec of sortedRecords) {
      let cooldownUntil = rec.cooldownUntil;
      let cooldownRemainingMs = 0;
      let state: ModelHealthState = 'healthy';
      if (cooldownUntil !== null && cooldownUntil > nowMs) {
        state = 'cooldown';
        cooldownRemainingMs = cooldownUntil - nowMs;
        activeCooldownCount += 1;
      }
      if (cooldownUntil !== null && cooldownUntil <= nowMs) {
        cooldownUntil = rec.cooldownUntil;
      }
      entries.push({
        model: rec.model,
        providerId: rec.providerId,
        modelId: rec.modelId,
        state,
        totalCalls: rec.totalCalls,
        successCount: rec.successCount,
        failureCount: rec.failureCount,
        consecutiveFailures: rec.consecutiveFailures,
        cooldownUntil,
        cooldownRemainingMs,
        lastError: rec.lastError,
        lastStatusCode: rec.lastStatusCode,
        lastUsedAt: rec.lastUsedAt,
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        totalTokens: rec.totalTokens,
        usageSource: resolveUsageSource(rec.hasUpstreamUsage, rec.hasEstimatedUsage),
        estimatedCost: Number(rec.estimatedCost.toFixed(8)),
      });
    }

    return {
      generatedAt: nowMs,
      totalModels: entries.length,
      activeCooldownCount,
      models: entries,
    };
  }

  /**
   * 从 Resources 配置重装全部供应商与机器人备用链；单家配置非法仅记为 failed，绝不拖垮其他供应商或服务启动。
   */
  reloadFromConfig(): void {
    //M 清空内存旧模型注册表、代理缓存与状态记录后，逐个隔离装载配置中的供应商。
    this.models.clearProviders();
    this.providers.clear();
    this.providerFetchMap.clear();
    this.statusList.length = 0;
    this.configBotFallbackChains.clear();
    this.configBotFallbackChainsByBotId.clear();
    this.configuredBotIds.clear();

    const configured = this.ctx.resources.config.providers;
    for (const cfg of Object.values(configured)) {
      this.registerProviderIsolated(cfg);
      for (const mId of cfg.models) {
        this.getOrCreateHealthRecord(`${cfg.id}/${mId}`, cfg.id, mId);
      }
    }

    const configuredBots = this.ctx.resources.config.bots;
    const modelBotCounts = new Map<string, number>();
    for (const botCfg of configuredBots) {
      this.configuredBotIds.add(botCfg.id);
      modelBotCounts.set(botCfg.model, (modelBotCounts.get(botCfg.model) ?? 0) + 1);
      if (botCfg.fallbackModels !== undefined && botCfg.fallbackModels.length > 0) {
        const cleanFallbacks = parseFallbackStringList(botCfg.fallbackModels);
        if (cleanFallbacks.length > 0) {
          this.configBotFallbackChainsByBotId.set(botCfg.id, {
            model: botCfg.model,
            chain: cleanFallbacks,
          });
          if (!this.configBotFallbackChains.has(botCfg.model)) {
            this.configBotFallbackChains.set(botCfg.model, cleanFallbacks);
          }
        }
      }
    }
    //G 多 Bot 共用同一主模型时清空 model 级共享映射，防止先配置 Bot 静默劫持后配置 Bot 的备用链。
    for (const [modelSpec, botCount] of modelBotCounts.entries()) {
      if (botCount > 1) {
        this.configBotFallbackChains.delete(modelSpec);
      }
    }
  }

  /**
   * 返回经 SEC-02 严格脱敏后的供应商状态与配置快照（绝不泄露 api_key 明文）。
   * @returns 脱敏供应商列表。
   */
  getProvidersSnapshot(): Array<Record<string, unknown>> {
    const items: Array<Record<string, unknown>> = [];
    for (const status of this.statusList) {
      const cfg = this.providers.get(status.id);
      const raw = {
        id: status.id,                  /** 供应商唯一 ID */
        api: status.api,                /** 协议标识 */
        base_url: status.baseUrl,       /** 接口根地址 */
        api_key: cfg?.apiKey ?? '',     /** 原始访问密钥（紧随下步脱敏） */
        proxy: status.proxy,            /** 出站代理策略（inherit / direct / origin） */
        state: status.state,            /** 当前加载状态 */
        error: status.error,            /** 加载失败错误摘要 */
        models: [...status.models],     /** 声明模型 ID 列表 */
      };
      //G SEC-02：输出前统一经过 maskSecretKeys，确保 api_key 变为 "***"。
      items.push(security.maskSecretKeys(raw) as Record<string, unknown>);
    }
    return items;
  }

  /**
   * 获取所有供应商加载状态（用于观测单家配置失效隔离结果）。
   * @returns 状态记录副本。
   */
  getProviderStatus(): ProviderStatusItem[] {
    return [...this.statusList];
  }

  /**
   * 更新单个供应商配置（强制 SEC-02 改 base_url/proxy 禁复用旧密钥 + SEC-05 外链与代理防 SSRF）。
   * @param providerId 供应商 ID。
   * @param incoming 待更新的 base_url / api_key / proxy / api / models。
   * @returns 脱敏后的更新状态。
   */
  updateProvider(
    providerId: string,
    incoming: { base_url?: string; api_key?: string; proxy?: string; api?: string; models?: readonly string[] },
  ): Record<string, unknown> {
    const existing = this.providers.get(providerId);
    if (existing === undefined) {
      throw new security.SecurityError('SEC-02', 404, `未找到供应商：${providerId}`);
    }

    //G SEC-02：改 base_url 或引入新代理 URL 时严禁复用旧 api_key 或传 '***'。
    const merged = security.mergeProviderUpdate(
      { base_url: existing.baseUrl, api_key: existing.apiKey, proxy: existing.proxy },
      { base_url: incoming.base_url, api_key: incoming.api_key, proxy: incoming.proxy },
    );

    //G SEC-05：更新后的 base_url 与 proxy 必须通过统一外链/代理防 SSRF 校验（放行 ?api-version=... 等合法查询串）。
    security.validateOutboundUrl(merged.base_url, { allowQuery: true });

    const nextCfg: ProviderConfig = {
      id: existing.id,                               /** 供应商唯一 ID */
      api: incoming.api ?? existing.api,             /** 协议标识 */
      baseUrl: merged.base_url,                      /** 校验通过的新接口根地址 */
      apiKey: merged.api_key,                        /** 校验通过的新访问密钥 */
      models: incoming.models ?? existing.models,    /** 模型 ID 列表 */
      proxy: merged.proxy,                           /** 校验通过的新代理设置 */
    };
    const proxyPolicy = this.resolveAndValidateProviderProxy(nextCfg);
    const proxyDisplay = netProxy.formatProxyPolicyDisplay(proxyPolicy);
    this.mountValidProvider(nextCfg, proxyPolicy);
    this.upsertStatus({
      id: nextCfg.id,              /** 供应商 ID */
      api: nextCfg.api,            /** 协议标识 */
      baseUrl: nextCfg.baseUrl,    /** 接口根地址 */
      proxy: proxyDisplay,         /** 代理策略展示值 */
      state: 'ok',                 /** 更新后置为可用状态 */
      error: '',                   /** 清空历史错误信息 */
      models: nextCfg.models,      /** 模型 ID 列表 */
    });

    const masked = security.maskSecretKeys({
      id: nextCfg.id,                 /** 供应商 ID */
      api: nextCfg.api,               /** 协议标识 */
      base_url: nextCfg.baseUrl,      /** 接口根地址 */
      api_key: nextCfg.apiKey,        /** 访问密钥（经 maskSecretKeys 脱敏） */
      proxy: proxyDisplay,            /** 出站代理策略 */
      models: [...nextCfg.models],    /** 模型 ID 列表 */
    });
    return masked as Record<string, unknown>;
  }

  /**
   * 校验供应商出站代理策略及其与协议/目标 URL 的安全兼容性（R6 / SEC-05）。
   * @param cfg 供应商配置。
   * @returns 规范化代理策略。
   */
  private resolveAndValidateProviderProxy(cfg: ProviderConfig): netProxy.ProviderProxyPolicy {
    const policy = netProxy.resolveProviderProxyPolicy({
      rawProxy: cfg.proxy,    /** 原始代理配置字符串 */
      providerId: cfg.id,     /** 所属供应商 ID */
    });
    if (policy.mode === 'url') {
      netProxy.assertProxiedTargetAllowed(cfg.baseUrl, { allowQuery: true });
    }
    if (policy.mode === 'direct' && typeof Bun === 'undefined') {
      throw new security.SecurityError('SEC-05', 500, '当前运行时非 Bun，direct 直连代理模式不可用');
    }
    if (policy.mode !== 'inherit' && NON_CUSTOM_FETCH_APIS.has(cfg.api)) {
      throw new security.SecurityError(
        'SEC-05',
        400,
        '该协议不支持按供应商代理，请改用 OpenAI 兼容端点或 inherit',
      );
    }
    return policy;
  }

  /**
   * 隔离校验并挂载单个供应商配置。
   * @param cfg 供应商配置。
   */
  private registerProviderIsolated(cfg: ProviderConfig): void {
    try {
      //G SEC-05：每个自定义 base_url 与代理策略必须先过防 SSRF 校验器（允许 Azure OpenAI ?api-version=... 查询串）。
      if (cfg.baseUrl.length === 0) {
        throw new security.SecurityError('SEC-05', 400, `供应商 ${cfg.id} 缺少 base_url`);
      }
      security.validateOutboundUrl(cfg.baseUrl, { allowQuery: true });
      const proxyPolicy = this.resolveAndValidateProviderProxy(cfg);
      this.mountValidProvider(cfg, proxyPolicy);
      this.upsertStatus({
        id: cfg.id,                                               /** 供应商 ID */
        api: cfg.api,                                             /** 协议标识 */
        baseUrl: cfg.baseUrl,                                     /** 接口根地址 */
        proxy: netProxy.formatProxyPolicyDisplay(proxyPolicy),    /** 代理策略展示值 */
        state: 'ok',                                              /** 挂载成功状态 */
        error: '',                                                /** 无错误摘要 */
        models: cfg.models,                                       /** 模型 ID 列表 */
      });
    } catch (error: unknown) {
      //G 单家供应商失败隔离：仅记录 failed 状态与错误详情，绝不向上抛错影响其他家或服务启动。
      let detail = String(error);
      if (error instanceof Error) {
        detail = error.message;
      }
      this.upsertStatus({
        id: cfg.id,                        /** 供应商 ID */
        api: cfg.api,                      /** 协议标识 */
        baseUrl: cfg.baseUrl,              /** 接口根地址 */
        proxy: cfg.proxy ?? 'inherit',     /** 失败时的代理配置文本 */
        state: 'failed',                   /** 隔离标记为失败状态 */
        error: detail,                     /** 失败原因说明 */
        models: cfg.models,                /** 模型 ID 列表 */
      });
    }
  }

  /**
   * 将校验通过的供应商挂载到 pi-ai MutableModels 注册表，按 cfg.api 分派真实协议流并缓存请求级 fetch。
   * @param cfg 已通过 SEC-05 校验的供应商配置。
   * @param proxyPolicy 已校验的出站代理策略。
   */
  private mountValidProvider(cfg: ProviderConfig, proxyPolicy: netProxy.ProviderProxyPolicy): void {
    //M 按配置协议获取真实流工厂，未声明具体模型列表时回落一个 default 模型占位。
    const realStreams = getRealApiStreams(cfg.api);
    this.providers.set(cfg.id, cfg);
    const providerFetch = netProxy.createProviderFetch({ policy: proxyPolicy });
    if (providerFetch !== undefined) {
      this.providerFetchMap.set(cfg.id, providerFetch);
    }
    if (providerFetch === undefined) {
      this.providerFetchMap.delete(cfg.id);
    }

    let modelIds: readonly string[] = ['default'];
    if (cfg.models.length > 0) {
      modelIds = cfg.models;
    }
    const piModels = modelIds.map((mId) => buildPiModel(cfg, mId));

    const provider = piAi.createProvider({
      id: cfg.id,                /** 供应商唯一 ID */
      name: cfg.id,              /** 供应商展示名称 */
      baseUrl: cfg.baseUrl,      /** 上游 API 根地址 */
      auth: {
        apiKey: {
          name: `${cfg.id} API key`,    /** 鉴权方案名称 */
          /** 动态解析该供应商当前的密钥与接口地址。 */
          async resolve() {
            return {
              auth: { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl },    /** 认证凭证对象 */
              source: 'config.yaml',                                 /** 密钥来源标识 */
            };
          },
        },
      },
      models: piModels,          /** 注册的模型元数据列表 */
      api: buildProviderStreams(
        cfg.id,
        realStreams,
        () => this.transport,
        () => this.providers.get(cfg.id)?.apiKey ?? '',
      ),
    });
    this.models.setProvider(provider);
  }

  /**
   * 写入或更新单个供应商的加载状态记录（按 id 幂等覆盖）。
   * @param item 供应商状态条目。
   */
  private upsertStatus(item: ProviderStatusItem): void {
    const idx = this.statusList.findIndex((entry) => entry.id === item.id);
    if (idx >= 0) {
      this.statusList[idx] = item;
      return;
    }
    this.statusList.push(item);
  }

  /**
   * 获取或按需初始化单个模型的健康度与内存用量统计记录。
   * @param fullSpec 完整模型标识（provider/modelId）。
   * @param providerId 供应商 ID。
   * @param modelId 模型 ID。
   * @returns 可变健康状态记录引用。
   */
  private getOrCreateHealthRecord(fullSpec: string, providerId: string, modelId: string): MutableModelHealthRecord {
    const existing = this.modelHealth.get(fullSpec);
    if (existing !== undefined) return existing;

    const created: MutableModelHealthRecord = {
      model: fullSpec,
      providerId,
      modelId,
      generation: 0,
      totalCalls: 0,
      successCount: 0,
      failureCount: 0,
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastError: '',
      lastStatusCode: null,
      lastUsedAt: null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      hasUpstreamUsage: false,
      hasEstimatedUsage: false,
      estimatedCost: 0,
    };
    this.modelHealth.set(fullSpec, created);
    return created;
  }

  /**
   * 按优先级（会话元数据 > 当前请求上下文 > 显式配置 > 按 botId/主模型匹配的 Bot 备用链 > 全局备用链）解析健康候选链。
   * @param req 当前会话请求。
   * @returns 去重且所属供应商已注册的候选 `<providerId>/<modelId>` 列表。
   */
  private resolveCandidateModels(req: ChatRequest): string[] {
    const ordered: string[] = [req.model];
    const seen = new Set<string>([req.model]);

    const fromSessionMeta = parseFallbackStringList(req.session.getMeta<unknown>('fallbackModels'));
    const fromReqContext = parseFallbackStringList(req.fallbackModels);
    const fromExplicit = this.explicitFallbackChains.get(req.model) ?? [];
    let fromBotCfg: readonly string[] = [];
    if (typeof req.botId === 'string' && req.botId.trim().length > 0) {
      const botEntry = this.configBotFallbackChainsByBotId.get(req.botId.trim());
      if (botEntry !== undefined && botEntry.model === req.model) {
        fromBotCfg = botEntry.chain;
      }
    }
    if (req.botId === undefined || req.botId.trim().length === 0) {
      fromBotCfg = this.configBotFallbackChains.get(req.model) ?? [];
    }
    const candidateSources = [fromSessionMeta, fromReqContext, fromExplicit, fromBotCfg, this.globalFallbackModels];

    for (const sourceList of candidateSources) {
      for (const candidateSpec of sourceList) {
        if (ordered.length >= MAX_CANDIDATE_MODELS) {
          break;
        }
        if (seen.has(candidateSpec)) {
          continue;
        }
        const parsed = parseModelSpec(candidateSpec);
        if (parsed === undefined || !this.providers.has(parsed.providerId)) {
          continue;
        }
        seen.add(candidateSpec);
        ordered.push(candidateSpec);
      }
      if (ordered.length >= MAX_CANDIDATE_MODELS) {
        break;
      }
    }
    return ordered;
  }

  /**
   * 记录模型调用成功后的健康恢复与用量统计（优先使用上游真实 usage，缺省按上下文/回复字符估算）。
   * @param state 模型健康记录。
   * @param generationAtStart 发起本次尝试时的代次号（防旧请求回写覆盖）。
   * @param piContext 发送给模型的上下文。
   * @param assistant 模型返回的消息对象。
   */
  private recordSuccessMetrics(
    state: MutableModelHealthRecord,
    generationAtStart: number,
    piContext: piAi.Context,
    assistant: piAi.AssistantMessage,
  ): void {
    if (state.generation === generationAtStart) {
      state.generation += 1;
      state.consecutiveFailures = 0;
      state.cooldownUntil = null;
      state.lastError = '';
      state.lastStatusCode = null;
    }
    state.successCount += 1;

    const usage = assistant.usage;
    const hasRealUsage = usage.input > 0 || usage.output > 0 || usage.totalTokens > 0;
    if (hasRealUsage) {
      const inTok = Math.max(0, usage.input);
      const outTok = Math.max(0, usage.output);
      let totTok = inTok + outTok;
      if (usage.totalTokens > 0) {
        totTok = usage.totalTokens;
      }
      state.inputTokens += inTok;
      state.outputTokens += outTok;
      state.totalTokens += totTok;
      state.hasUpstreamUsage = true;
      if (usage.cost !== undefined && Number.isFinite(usage.cost.total)) {
        state.estimatedCost += usage.cost.total;
      }
      return;
    }

    const estIn = estimateContextInputTokens(piContext);
    const estOut = estimateAssistantOutputTokens(assistant);
    state.inputTokens += estIn;
    state.outputTokens += estOut;
    state.totalTokens += estIn + estOut;
    if (estIn > 0 || estOut > 0) {
      state.hasEstimatedUsage = true;
    }
  }

  /**
   * 执行单个候选模型的上下文转换、流式请求与响应解析。
   * @param req 会话请求对象。
   * @param providerId 目标供应商 ID。
   * @param modelId 目标模型 ID。
   * @returns 已构建的 piContext、上游 AssistantMessage 及解析后的 ModelAnswer（中止时 aborted 为 true）。
   */
  private async invokeSingleModel(
    req: ChatRequest,
    providerId: string,
    modelId: string,
  ): Promise<{
    readonly aborted: boolean;                    /** 本次尝试是否因中止信号结束 */
    readonly stopMessage?: string;                /** 中止说明文本 */
    readonly piContext: piAi.Context;             /** 发送给上游模型的上下文对象 */
    readonly assistant: piAi.AssistantMessage;    /** 上游返回的助手消息 */
    readonly answer?: ModelAnswer;                /** 解析出的 JimuBots 模型响应 */
  }> {
    const cfg = this.providers.get(providerId);
    if (cfg === undefined) {
      throw new Error(`未找到已注册的模型供应商：${providerId}`);
    }

    let piModel = this.models.getModel(providerId, modelId);
    if (piModel === undefined) {
      piModel = buildPiModel(cfg, modelId);
    }

    const piContext = buildPiContext(req, piModel);
    const providerFetch = this.providerFetchMap.get(providerId);
    const proxyPolicy = netProxy.resolveProviderProxyPolicy({
      rawProxy: cfg.proxy,
      providerId,
    });
    const streamOptions: piAi.SimpleStreamOptions = {
      apiKey: cfg.apiKey,
      signal: req.signal,
    };
    if (providerFetch !== undefined) {
      streamOptions.fetch = providerFetch;
    }
    if (cfg.api === 'openai-codex-responses' && proxyPolicy.mode !== 'inherit') {
      streamOptions.transport = 'sse';
    }

    const assistant = await this.models.completeSimple(piModel, piContext, streamOptions);
    if (assistant.stopReason === 'aborted') {
      return {
        aborted: true,
        stopMessage: assistant.errorMessage ?? '模型调用已中止（aborted）',
        piContext,
        assistant,
      };
    }
    if (assistant.stopReason === 'error') {
      const errorDetail = assistant.errorMessage ?? '模型调用失败（error）';
      const upstreamErr = new Error(errorDetail) as Error & { statusCode?: number };
      const parsedCode = extractHttpStatusCode(undefined, errorDetail);
      if (parsedCode !== null) {
        upstreamErr.statusCode = parsedCode;
      }
      throw upstreamErr;
    }

    const answer = parsePiAssistantMessage(assistant);
    return {
      aborted: false,
      piContext,
      assistant,
      answer,
    };
  }

  /**
   * 通过 @earendil-works/pi-ai 执行熔断冷却检查、按序备用模型回退、半开探测与内存用量累计。
   * @param req JimuBots 会话请求。
   */
  private async handleBeforeModel(req: ChatRequest): Promise<void> {
    const candidates = this.resolveCandidateModels(req);
    const hasFallbackChain = candidates.length > 1;
    let lastRetryableError: Error | undefined;
    let skippedCooldownCount = 0;

    for (const candidateSpec of candidates) {
      if (req.signal.aborted) {
        req.stop = '模型调用已中止（aborted）';
        return;
      }

      const parsed = parseModelSpec(candidateSpec);
      if (parsed === undefined) {
        continue;
      }
      const cfg = this.providers.get(parsed.providerId);
      if (cfg === undefined) {
        continue;
      }

      const state = this.getOrCreateHealthRecord(candidateSpec, parsed.providerId, parsed.modelId);
      const nowMs = this.nowFn();
      const isInCooldown = state.cooldownUntil !== null && nowMs < state.cooldownUntil;
      if (hasFallbackChain && isInCooldown) {
        skippedCooldownCount += 1;
        continue;
      }

      const isHalfOpenProbe = state.cooldownUntil !== null && nowMs >= state.cooldownUntil;
      if (hasFallbackChain && isHalfOpenProbe && this.probingModels.has(candidateSpec)) {
        skippedCooldownCount += 1;
        continue;
      }

      if (isHalfOpenProbe) {
        this.probingModels.add(candidateSpec);
      }

      const attemptGeneration = state.generation;
      state.totalCalls += 1;
      state.lastUsedAt = nowMs;

      try {
        const result = await this.invokeSingleModel(req, parsed.providerId, parsed.modelId);
        if (result.aborted) {
          req.stop = result.stopMessage ?? '模型调用已中止（aborted）';
          return;
        }
        this.recordSuccessMetrics(state, attemptGeneration, result.piContext, result.assistant);
        req.answer = result.answer;
        return;
      } catch (thrownErr: unknown) {
        let errorMessage = String(thrownErr);
        let thrownErrorObj: Error;
        if (thrownErr instanceof Error) {
          errorMessage = thrownErr.message;
          thrownErrorObj = thrownErr;
        }
        if (!(thrownErr instanceof Error)) {
          thrownErrorObj = new Error(errorMessage);
        }
        const classified = classifyModelFailure(thrownErr, errorMessage, req.signal.aborted);

        if (classified.kind === 'aborted') {
          req.stop = classified.message || '模型调用已中止（aborted）';
          return;
        }

        if (classified.kind === 'non_retryable') {
          state.failureCount += 1;
          state.generation += 1;
          state.lastError = classified.message;
          state.lastStatusCode = classified.statusCode;
          throw thrownErrorObj!;
        }

        //G 仅 429 / 5xx / 超时网络故障触发指数冷却（30s -> 60s -> 120s ... 封顶 5min）并按序回退下一备用模型。
        state.failureCount += 1;
        if (state.generation === attemptGeneration) {
          state.generation += 1;
          state.consecutiveFailures += 1;
          const backoffExponent = Math.min(state.consecutiveFailures - 1, 4);
          let cooldownMs = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * (2 ** backoffExponent));
          if (classified.retryAfterMs !== null && classified.retryAfterMs > cooldownMs) {
            cooldownMs = classified.retryAfterMs;
          }
          state.cooldownUntil = this.nowFn() + cooldownMs;
          state.lastError = classified.message;
          state.lastStatusCode = classified.statusCode;
        }
        lastRetryableError = thrownErrorObj!;
      } finally {
        if (isHalfOpenProbe) {
          this.probingModels.delete(candidateSpec);
        }
      }
    }

    if (lastRetryableError !== undefined) {
      throw lastRetryableError;
    }
    if (skippedCooldownCount > 0) {
      throw new Error(`模型 ${req.model} 及全部备用模型均处于冷却熔断窗口内，请稍后再试`);
    }
  }
}

/** mountModelPi 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountModelPiInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/**
 * 幂等挂载 modelPi 多供应商模型调度服务（已挂载时直接返回，防止与 agent-core 混配时重复挂钩）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountModelPi(input: MountModelPiInput): void {
  if (input.ctx.get('modelPi') !== undefined) return;

  new ModelPiService(input.ctx, input.rawConfig);
}
