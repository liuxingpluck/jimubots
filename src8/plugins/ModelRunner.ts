/**
 * src8 模型运行服务插件（Cordis Service: model，模块名 model-runner）：
 * 以标准 Service 类挂载，仅通过 session/call-model（first 语义）响应会话推理请求，
 * 依据 Resources 中的 providers 配置调用上游 OpenAI 兼容接口并回写 request.answer。
 */
import * as cordis from 'cordis';
import * as contractMod from '../Contract.ts';
import type { ChatRequest } from '../Sessions.ts';
import type { ModelAnswer, ModuleManifest, ProviderConfig } from '../Types.ts';
import * as openAiCodec from '../utils/OpenAiCodec.ts';

export { buildOpenAiMessages } from '../utils/OpenAiCodec.ts';
export type { OpenAiMessagePayload, OpenAiToolCallPayload } from '../utils/OpenAiCodec.ts';

declare module 'cordis' {
  interface Context {
    model: ModelRunner;  /** 模型运行服务实例 */
  }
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
    model: modelId,                                                               /** 上游纯模型 ID */
    messages: openAiCodec.buildOpenAiMessages(request.system, request.messages),  /** 完整对话上下文 */
    stream: false,                                                                /** 首版采用非流式直返 */
  };
  if (request.tools.length > 0) {
    bodyPayload.tools = openAiCodec.buildOpenAiTools(request.tools);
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
  return openAiCodec.parseOpenAiResponse(parsedJson);
}

/** Cordis 模型运行服务：响应 session/call-model 事件并把回复写回事件载荷后收口返回 true。 */
export class ModelRunner extends cordis.Service {
  static readonly inject = ['resources'];  /** 声明前置依赖 resources 服务 */

  /** 模块自声明能力清单：纯事件驱动服务，不对外暴露直接调用方法。 */
  static readonly manifest: ModuleManifest = {
    name: 'model-runner',                                                        /** 模块唯一名称 */
    serviceKey: 'model',                                                         /** 挂载到 Cordis 上下文的服务键名 */
    summary: '监听 session/call-model 并调用上游大模型接口回写 request.answer',  /** 模块核心职责 */
    inject: ['resources'],                                                       /** 依赖 resources 服务解析供应商 */
    emits: [],                                                                   /** 本模块不主动发出事件 */
    listens: [
      {
        event: 'session/call-model',                                              /** 监听的事件名称 */
        handler: 'handleCallModel',                                               /** 内部响应方法名 */
        description: '解析上游供应商并调用 OpenAI 兼容接口，回写 answer 后收口',  /** 响应职责说明 */
      },
    ],                                                                           /** 监听事件清单 */
    exports: [],                                                                 /** 纯事件驱动，禁止外部直调内部成员 */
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
