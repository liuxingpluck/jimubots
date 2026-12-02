/**
 * src8 工具骨架服务（Cordis Service: tools）：
 * 管工具登记表与执行调度，执行前通过 ctx.serial('session/before-tool') 走关口三拦门。
 */
import * as cordis from 'cordis';
import * as contractMod from './Contract.ts';
import type { Session } from './Sessions.ts';
import type { ModuleManifest, ToolCall, ToolOutcome, ToolSummary } from './Types.ts';

declare module 'cordis' {
  interface Context {
    tools: Tools;  /** 工具骨架服务实例 */
  }
  interface Events {
    'session/before-tool'(gate: ToolGate): void | Promise<void>;  /** 关口三：执行工具前询问 deny/stop */
  }
}

/** 单个已注册工具的元数据、入参 Schema 与执行回调契约。 */
export interface ToolSpec {
  readonly name: string;                            /** 工具唯一名称 */
  readonly description: string;                     /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;    /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];      /** 必填参数名称列表 */
  readonly sessionKinds: readonly string[];         /** 允许调用该工具的会话类型列表 */
  run(
    args: Record<string, unknown>,
    session: Session,
    signal: AbortSignal,
  ): Promise<string> | string;                      /** 工具执行回调函数 */
}

/** 关口三（session/before-tool）传递给插件的拦截审查载荷。 */
export interface ToolGate {
  readonly session: Session;    /** 发起工具调用的会话实例 */
  readonly call: ToolCall;      /** 待审查的工具调用载荷 */
  stop?: string;                /** 写入非空原因以喊停整轮会话 */
  deny?: string;                /** 写入非空原因以仅拦截本次工具调用 */
}

/** 关口四（session/after-tool）传递给插件的工具执行结果审查载荷。 */
export interface ToolDone {
  readonly session: Session;    /** 发起工具调用的会话实例 */
  readonly call: ToolCall;      /** 已执行的工具调用载荷 */
  stop?: string;                /** 写入非空原因以喊停整轮会话 */
  outcome: ToolOutcome;         /** 工具执行产出结果（允许关口四改写） */
}

/**
 * 校验工具必填参数并安全执行工具回调，异常收敛为 isError 结果。
 * @param requiredParams 必填参数名列表。
 * @param toolCall 工具调用载荷。
 * @param runner 工具实际执行回调。
 * @returns 收敛后的工具执行结果。
 */
async function runToolSafely(
  requiredParams: readonly string[] | undefined,
  toolCall: ToolCall,
  runner: () => Promise<string> | string,
): Promise<ToolOutcome> {
  for (const paramName of requiredParams ?? []) {
    //G 缺失必填参数时直接收敛为错误结果，避免进入工具本体抛出未校验异常。
    if (toolCall.arguments[paramName] === undefined) {
      return { text: `参数校验失败：缺少必填字段 ${paramName}`, isError: true };
    }
  }
  try {
    const outputText = await runner();
    return { text: outputText, isError: false };
  } catch (error: unknown) {
    //G 工具本体抛出的异常统一收敛为 isError，防止单个工具故障拖垮会话主循环。
    let detail = String(error);
    if (error instanceof Error) {
      detail = error.message;
    }
    return { text: `出错：${detail}`, isError: true };
  }
}

/** Cordis 工具注册与执行服务。 */
export class Tools extends cordis.Service {
  /** 模块自声明能力清单：声明关口三事件与允许外部调用的工具管理方法白名单。 */
  static readonly manifest: ModuleManifest = {
    name: 'tools',                                           /** 模块唯一名称 */
    serviceKey: 'tools',                                     /** 挂载到 Cordis 上下文的服务键名 */
    summary: '管理工具定义登记表并在执行前经 session/before-tool 关口三拦门',    /** 模块核心职责 */
    inject: [],                                              /** 无前置依赖服务 */
    emits: [
      { event: 'session/before-tool', mode: 'serial', description: '关口三：执行工具前串行审查 deny 或 stop' },
    ],                                                       /** 发出事件清单 */
    listens: [],                                             /** 监听事件清单 */
    exports: [
      { name: 'register', kind: 'method', description: '登记工具定义并随调用方插件卸载自动注销' },
      { name: 'listForKind', kind: 'method', description: '按会话类型过滤并列出可见工具摘要' },
      { name: 'execute', kind: 'method', description: '经关口三审查后安全执行单个工具调用' },
    ],                                                       /** 对外服务成员白名单 */
  };

  private readonly toolSpecs = new Map<string, ToolSpec>();  /** 工具名 → 工具定义登记表 */

  /**
   * 初始化工具注册与执行服务并安装边界防火墙。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'tools');
    contractMod.installServiceBoundary(ctx, this, Tools.manifest);
  }

  /**
   * 登记工具定义并绑定到插件 effect 生命周期，插件卸载时自动注销；禁止同名静默覆盖。
   * @param toolSpec 工具元数据、参数 Schema 与执行回调。
   */
  register(toolSpec: ToolSpec): void {
    //G 禁止同名工具静默覆盖，保障工具登记表归属唯一。
    if (this.toolSpecs.has(toolSpec.name)) {
      throw new Error(`工具 ${toolSpec.name} 已经登记过了`);
    }
    const registeredSpecs = this.toolSpecs;  //M 供 effect 卸载回调引用登记表
    this.ctx.effect(() => {
      registeredSpecs.set(toolSpec.name, toolSpec);
      return () => {
        registeredSpecs.delete(toolSpec.name);
      };
    });
  }

  /**
   * 列出指定会话类型可见的工具摘要清单（供模型声明使用）。
   * @param sessionKind 会话类型标识（如 front / work）。
   * @returns 过滤后的工具摘要数组。
   */
  listForKind(sessionKind: string): ToolSummary[] {
    const summaries: ToolSummary[] = [];  //M 过滤后的工具摘要清单
    for (const spec of this.toolSpecs.values()) {
      if (!spec.sessionKinds.includes(sessionKind)) {
        continue;
      }

      summaries.push({
        name: spec.name,                      /** 工具唯一名称 */
        description: spec.description,        /** 工具功能说明 */
        parameters: spec.parameters,          /** 入参 JSON Schema */
        requiredParams: spec.requiredParams,  /** 必填参数列表 */
      });
    }
    return summaries;
  }

  /**
   * 执行单个工具调用：先经关口三（session/before-tool）串行检查 deny/stop，再校验权限并执行。
   * @param toolCall 模型发起的工具调用载荷。
   * @param session 所属会话实例。
   * @param abortSignal 本轮运行的中止控制信号。
   * @returns 工具执行产出或拦截摘要。
   */
  async execute(toolCall: ToolCall, session: Session, abortSignal: AbortSignal): Promise<ToolOutcome> {
    //G 会话已退出运行态或中止信号触发时直接拒执行。
    if (session.row.state !== 'running' || abortSignal.aborted) {
      return { text: '未执行：会话已停止', isError: true };
    }

    const toolGate: ToolGate = { session, call: toolCall };  //M 关口三载荷
    await this.ctx.serial('session/before-tool', toolGate);
    //G 关口三等待期间若外部已喊停会话，立即终止本次执行。
    if (abortSignal.aborted) return { text: '未执行：会话已停止', isError: true };

    //G 区分 stop（喊停整轮会话）与 deny（仅拦截本次工具调用）两类关口裁决。
    if (toolGate.stop !== undefined) {
      session.stop(toolGate.stop);
      return { text: `未执行：${toolGate.stop}`, isError: true };
    }
    if (toolGate.deny !== undefined) return { text: `未执行：${toolGate.deny}`, isError: true };

    const toolSpec = this.toolSpecs.get(toolCall.name);  //M 查找目标工具定义
    //G 工具未注册或未向当前会话类型开放时收敛为可读错误结果。
    if (toolSpec === undefined || !toolSpec.sessionKinds.includes(session.row.kind)) {
      return { text: `没有这个工具：${toolCall.name}`, isError: true };
    }
    return runToolSafely(toolSpec.requiredParams, toolCall, () =>
      toolSpec.run(toolCall.arguments, session, abortSignal),
    );
  }
}
