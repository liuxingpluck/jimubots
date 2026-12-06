// @ts-check
/**
 * 积木 AI 工具骨架插件（Cordis Service: tools）：
 * 1. 核心职责：纯净管理工具定义登记表、按会话类型过滤可见工具，并在执行前经 session/before-tool 关口三拦门；
 * 2. 边界纯化：零依赖 resources / sessions，全部内建文件与工作子会话工具由独立插件 plugins/builtin-tools/ 装配登记；
 * 3. 核心导出：Tools（及静态能力声明 Tools.manifest），方法：register / listForKind / listAll / execute。
 */
import * as cordis from 'cordis';
import * as recordUtils from './utils/RecordUtils.js';

/**
 * Cordis 工具注册与执行骨架插件。
 * 调用方：由 src/Main.js 的 createApp 及 src/Check_App.ts 通过 bus.Mount 挂载实例化。
 */
export class Tools extends cordis.Service {
  /**
   * 插件能力声明：声明关口三事件与允许外部调用的工具管理方法白名单。
   * @type {import('./types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'tools',                                                              /** 插件唯一名称 */
    serviceKey: 'tools',                                                        /** 挂载到 Cordis 上下文的服务键名 */
    summary: '纯净管理工具定义登记表并在执行前经 session/before-tool 关口三拦门', /** 插件核心职责 */
    inject: [],                                                                 /** 零前置依赖服务 */
    emits: [
      { event: 'session/before-tool', mode: 'serial', description: '关口三：执行工具前串行审查 deny 或 stop' },
    ],                                                                          /** 发出事件清单 */
    listens: [],                                                                /** 监听事件清单 */
    exports: [
      { name: 'register', kind: 'method', description: '登记工具定义并随调用方插件卸载自动注销' },
      { name: 'listForKind', kind: 'method', description: '按会话类型过滤并列出可见工具摘要' },
      { name: 'listAll', kind: 'method', description: '列出全部已注册工具目录元数据（含归属插件与会话范围）' },
      { name: 'execute', kind: 'method', description: '经关口三审查后安全执行单个工具调用' },
    ],                                                                          /** 对外服务成员白名单 */
  };

  /**
   * 初始化工具注册与执行骨架插件并持有总线门面句柄。
   * 调用方：由 src/Main.js 的 createApp 在骨架启动阶段通过 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文句柄。
   * @param {{ readonly bus: import('./Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'tools');

    /**
     * 总线显式门面实例。
     * @private
     * @readonly
     * @type {import('./Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 工具名 -> 完整工具定义映射表。
     * @private
     * @readonly
     * @type {Map<string, import('./types/Types.ts').ToolSpec>}
     */
    this.toolSpecs = new Map();
  }

  /**
   * 登记工具定义并绑定到插件 effect 生命周期，插件卸载时自动注销；禁止同名静默覆盖。
   * 调用方：由 builtin-tools、bots、workspaces、checklist 等业务插件经 bus.callFn 调用。
   * @param {import('./types/Types.ts').ToolSpec} toolSpec 工具元数据、参数 Schema 与执行回调。
   */
  register(toolSpec) {
    // 禁止同名工具静默覆盖，保障工具登记表归属唯一。
    if (this.toolSpecs.has(toolSpec.name)) {
      throw new Error(`工具 ${toolSpec.name} 已经登记过了`);
    }
    const registeredSpecs = this.toolSpecs;                                    // 供卸载回调捕获的工具表引用
    this.ctx.effect(() => {
      registeredSpecs.set(toolSpec.name, toolSpec);
      return () => {
        registeredSpecs.delete(toolSpec.name);
      };
    });
  }

  /**
   * 列出指定会话类型可见的工具摘要清单（供模型声明使用）。
   * 调用方：由 src/SessionLoopHelper.js（执行单步模型循环）与自检探针经 bus.callFn 调用。
   * @param {string} sessionKind 会话类型标识（如 front / work）。
   * @returns {import('./types/Types.ts').ToolSummary[]} 过滤后的工具摘要数组。
   */
  listForKind(sessionKind) {
    /** 当前会话类型可见的工具摘要列表 @type {import('./types/Types.ts').ToolSummary[]} */
    const summaries = [];
    for (const spec of this.toolSpecs.values()) {
      if (!spec.sessionKinds.includes(sessionKind)) {
        continue;
      }

      summaries.push({
        name: spec.name,                        /** 工具唯一名称 */
        description: spec.description,          /** 工具功能说明 */
        parameters: spec.parameters,            /** 入参 JSON Schema */
        requiredParams: spec.requiredParams,    /** 必填参数列表 */
      });
    }
    return summaries;
  }

  /**
   * 列出全部已注册工具的目录元数据（含归属插件与允许会话类型，不含执行回调）。
   * 调用方：由 ch_web_api/CatalogRoutes.js（GET /api/tools）与自检探针经 bus.callFn 调用。
   * @returns {import('./types/Types.ts').ToolCatalogItem[]} 全量工具目录条目数组。
   */
  listAll() {
    /** 全量脱敏工具目录条目列表 @type {import('./types/Types.ts').ToolCatalogItem[]} */
    const items = [];
    for (const spec of this.toolSpecs.values()) {
      let ownerName = 'unknown';                                               // 工具归属插件名称
      if (typeof spec.owner === 'string' && spec.owner.trim().length > 0) {
        ownerName = spec.owner.trim();
      }
      items.push({
        name: spec.name,                      /** 工具唯一名称 */
        description: spec.description,        /** 工具功能说明 */
        parameters: spec.parameters,          /** 工具入参 JSON Schema */
        requiredParams: spec.requiredParams,  /** 必填参数名称列表 */
        sessionKinds: [...spec.sessionKinds], /** 允许调用的会话类型 */
        owner: ownerName,                     /** 工具归属插件名称 */
      });
    }
    return items;
  }

  /**
   * 执行单个工具调用：先经关口三（session/before-tool）串行检查 deny/stop，再校验权限并执行。
   * 调用方：由 src/SessionLoopHelper.js（执行工具调用链）与自检探针经 bus.callFn 调用。
   * @param {import('./types/Types.ts').ToolExecuteInput} input 工具调用载荷、所属会话与中止控制信号。
   * @returns {Promise<import('./types/Types.ts').ToolOutcome>} 工具执行产出或拦截摘要。
   */
  async execute(input) {

    //==========================================================
    //  1. 前置校验：拦截已停止会话或已触发中止信号的工具调用
    //==========================================================
    const toolCall = input.call;                                               // 待执行的模型工具调用载荷
    const session = input.session;                                             // 发起调用的所属会话实例
    const abortSignal = input.signal;                                          // 本轮运行的中止控制信号
    // 会话已退出运行态或中止信号触发时直接拒执行。
    if (session.row.state !== 'running' || abortSignal.aborted) {
      return { text: '未执行：会话已停止', isError: true };
    }

    //==========================================================
    //  2. 关口三：串行询问安全与策略插件是否 deny 或 stop
    //==========================================================
    /** 传递给关口三监听插件的审查载荷 @type {import('./types/Types.ts').ToolGate} */
    const toolGate = { session, call: toolCall };
    await this.bus.Emit({
      from: 'tools',
      event: 'session/before-tool',
      mode: 'serial',
      payload: toolGate,
      reason: '关口三：执行工具前串行审查 deny 或 stop',
    });
    // 关口三等待期间若外部已喊停会话，立即终止本次执行。
    if (abortSignal.aborted) return { text: '未执行：会话已停止', isError: true };

    // 区分 stop（喊停整轮会话）与 deny（仅拦截本次工具调用）两类关口裁决。
    if (toolGate.stop !== undefined) {
      session.stop(toolGate.stop);
      return { text: `未执行：${toolGate.stop}`, isError: true };
    }
    if (toolGate.deny !== undefined) return { text: `未执行：${toolGate.deny}`, isError: true };

    //==========================================================
    //  3. 查表核验会话类型权限、校验必填参数并内联执行工具回调
    //==========================================================
    const toolSpec = this.toolSpecs.get(toolCall.name);                        // 命中的已登记工具定义
    if (toolSpec === undefined) return { text: `没有这个工具：${toolCall.name}`, isError: true };

    // 工具未向当前会话类型开放时收敛为可读错误结果。
    if (!toolSpec.sessionKinds.includes(session.row.kind)) {
      return { text: `没有这个工具：${toolCall.name}`, isError: true };
    }

    // 校验必填参数（单次调用逻辑已直接内联，避免为了 15 行代码跨函数跳转）。
    if (toolSpec.requiredParams !== undefined) {
      for (const paramName of toolSpec.requiredParams) {
        if (toolCall.arguments[paramName] === undefined) {
          return { text: `参数校验失败：缺少必填字段 ${paramName}`, isError: true };
        }
      }
    }

    // 执行工具本体并将任意异常安全收敛为 isError，防止单个工具故障拖垮会话主循环。
    try {
      const outputText = await toolSpec.run({ args: toolCall.arguments, session, signal: abortSignal });
      return { text: outputText, isError: false };
    } catch (error) {
      return { text: `出错：${recordUtils.getErrorMessage(error)}`, isError: true };
    }
  }
}
