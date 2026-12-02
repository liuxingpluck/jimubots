/**
 * 工具骨架服务（Cordis Service: tools）：
 * 管工具登记表与执行调度，执行前通过 ctx.serial('session/before-tool') 走关口三拦门。
 */
import * as cordis from 'cordis';
import type { Session } from './Sessions.ts';
import * as sessionHelpers from './utils/SessionHelpers.ts';
import type { ToolCall, ToolOutcome, ToolSummary } from './utils/SessionHelpers.ts';

export type { ToolCall, ToolOutcome, ToolSummary } from './utils/SessionHelpers.ts';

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
  ): Promise<string> | string;  /** 执行工具 */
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

/** Cordis 工具注册与执行服务。 */
export class Tools extends cordis.Service {
  private readonly toolSpecs = new Map<string, ToolSpec>();  /** 工具名 → 工具定义登记表 */

  /**
   * 初始化工具注册与执行服务。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'tools');
  }

  /**
   * 登记工具定义并绑定到当前插件的 Cordis effect 生命周期，插件卸载时自动注销；禁止同名静默覆盖。
   * @param toolSpec 工具元数据、参数 Schema 与执行回调。
   */
  register(toolSpec: ToolSpec): void {
    //G 禁止静默覆盖同名工具。
    if (this.toolSpecs.has(toolSpec.name)) {
      throw new Error(`工具 ${toolSpec.name} 已经登记过了`);
    }

    const registeredSpecs = this.toolSpecs;  //M 供 Cordis effect 卸载回调捕获工具表引用
    //M 绑定到插件作用域的 effect，插件卸载时自动注销该工具以支持热插拔。
    this.ctx.effect(() => {
      registeredSpecs.set(toolSpec.name, toolSpec);
      return () => {
        registeredSpecs.delete(toolSpec.name);
      };
    });
  }

  /**
   * 列出指定会话类型可见的工具摘要与参数 Schema 清单（供模型调用声明使用）。
   * @param sessionKind 会话类型标识（如 front / work）。
   * @returns 过滤后的工具摘要数组。
   */
  listForKind(sessionKind: string): ToolSummary[] {
    const toolSummaryList: ToolSummary[] = [];  //M 当前会话类型可见的工具摘要清单
    for (const toolSpec of this.toolSpecs.values()) {
      //G 跳过当前会话类型无权使用的工具定义。
      if (!toolSpec.sessionKinds.includes(sessionKind)) {
        continue;
      }
      toolSummaryList.push({
        name: toolSpec.name,                        /** 工具唯一标识名 */
        description: toolSpec.description,          /** 透传给模型的工具功能描述 */
        parameters: toolSpec.parameters,            /** 入参 JSON Schema 定义 */
        requiredParams: toolSpec.requiredParams,    /** 必填入参字段清单 */
      });
    }
    return toolSummaryList;
  }

  /**
   * 执行单个工具调用：先经关口三（session/before-tool）串行检查 deny/stop，再校验权限与必填参数并安全执行。
   * @param toolCall 模型发起的工具调用载荷。
   * @param session 所属会话实例。
   * @param abortSignal 本轮运行的中止控制信号。
   * @returns 工具执行产出或拦截/报错摘要（ToolOutcome）。
   */
  async execute(toolCall: ToolCall, session: Session, abortSignal: AbortSignal): Promise<ToolOutcome> {
    //==========================================================
    //M 关口三：询问 session/before-tool（可 deny 或 stop）
    //==========================================================
    //G 会话已非运行态或中止信号已触发时直接拒执。
    if (session.row.state !== 'running' || abortSignal.aborted) {
      return { text: '未执行：会话已停止', isError: true };
    }

    //M 串行通知安全/审批插件审查本次工具调用（可写入 stop 或 deny）。
    const toolGate: ToolGate = { session, call: toolCall };  //M 供插件写入 deny/stop 的关口载荷
    await this.ctx.serial('session/before-tool', toolGate);
    if (abortSignal.aborted) return { text: '未执行：会话已停止', isError: true };

    //G 关口插件要求喊停整轮会话时，先停会话再返回错误摘要。
    if (toolGate.stop !== undefined) {
      session.stop(toolGate.stop);
      return { text: `未执行：${toolGate.stop}`, isError: true };
    }
    //G 关口插件仅拦截本次工具调用时，返回拒绝原因而不终止会话。
    if (toolGate.deny !== undefined) return { text: `未执行：${toolGate.deny}`, isError: true };

    //==========================================================
    //M 校验工具存在性、会话权限与必填参数后执行
    //==========================================================
    const toolSpec = this.toolSpecs.get(toolCall.name);  //M 查找已登记的目标工具定义
    //G 未登记或当前会话类型无权访问的工具一律拒绝。
    if (toolSpec === undefined || !toolSpec.sessionKinds.includes(session.row.kind)) {
      return { text: `没有这个工具：${toolCall.name}`, isError: true };
    }
    //M 校验必填参数并捕获执行期异常，统一收敛为 ToolOutcome。
    return sessionHelpers.runToolSafely(toolSpec.requiredParams, toolCall, () =>
      toolSpec.run(toolCall.arguments, session, abortSignal),
    );
  }
}
