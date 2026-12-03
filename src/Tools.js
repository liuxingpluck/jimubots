// @ts-check
/**
 * 积木 AI 工具骨架服务（Cordis Service: tools）：
 * 管工具登记表与执行调度，执行前通过 bus.emit('session/before-tool') 走关口三拦门。
 */
import * as cordis from 'cordis';
import * as builtinTools from './utils/BuiltinTools.js';
import * as sessionUtils from './utils/SessionUtils.js';

/** Cordis 工具注册与执行服务。 */
export class Tools extends cordis.Service {
  /**
   * 模块自声明能力清单：声明关口三事件与允许外部调用的工具管理方法白名单。
   * @type {import('./Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'tools',                                           /** 模块唯一名称 */
    serviceKey: 'tools',                                     /** 挂载到 Cordis 上下文的服务键名 */
    summary: '管理工具定义登记表并在执行前经 session/before-tool 关口三拦门',    /** 模块核心职责 */
    inject: [],                                              /** 无前置依赖服务 */
    emits: [
      { event: 'session/before-tool', mode: 'serial', description: '关口三：执行工具前串行审查 deny 或 stop' },
    ],                                                                            /** 发出事件清单 */
    listens: [],                                                                  /** 监听事件清单 */
    exports: [
      { name: 'register', kind: 'method', description: '登记工具定义并随调用方插件卸载自动注销' },
      { name: 'listForKind', kind: 'method', description: '按会话类型过滤并列出可见工具摘要' },
      { name: 'listAll', kind: 'method', description: '列出全部已注册工具目录元数据（含归属模块与会话范围）' },
      { name: 'execute', kind: 'method', description: '经关口三审查后安全执行单个工具调用' },
    ],                                                                            /** 对外服务成员白名单 */
  };

  /**
   * 初始化工具注册与执行服务并持有总线门面句柄。
   * @param {import('cordis').Context} ctx Cordis 上下文句柄。
   * @param {{ readonly bus: import('./Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'tools');
    /** @private @readonly @type {import('./Bus.ts').Bus} */
    this.bus = config.bus;
    /** @private @readonly @type {Map<string, import('./Types.ts').ToolSpec>} */
    this.toolSpecs = new Map();

    // 初始化时自动装配 7 个内建工作区与工作子会话工具。
    for (const spec of builtinTools.构造内建工具清单({ bus: this.bus })) {
      this.register(spec);
    }
  }

  /**
   * 登记工具定义并绑定到插件 effect 生命周期，插件卸载时自动注销；禁止同名静默覆盖。
   * @param {import('./Types.ts').ToolSpec} toolSpec 工具元数据、参数 Schema 与执行回调。
   */
  register(toolSpec) {
    // 禁止同名工具静默覆盖，保障工具登记表归属唯一。
    if (this.toolSpecs.has(toolSpec.name)) {
      throw new Error(`工具 ${toolSpec.name} 已经登记过了`);
    }
    const registeredSpecs = this.toolSpecs;
    this.ctx.effect(() => {
      registeredSpecs.set(toolSpec.name, toolSpec);
      return () => {
        registeredSpecs.delete(toolSpec.name);
      };
    });
  }

  /**
   * 列出指定会话类型可见的工具摘要清单（供模型声明使用）。
   * @param {string} sessionKind 会话类型标识（如 front / work）。
   * @returns {import('./Types.ts').ToolSummary[]} 过滤后的工具摘要数组。
   */
  listForKind(sessionKind) {
    /** @type {import('./Types.ts').ToolSummary[]} */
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
   * 列出全部已注册工具的目录元数据（含归属模块与允许会话类型，不含执行回调）。
   * @returns {import('./Types.ts').ToolCatalogItem[]} 全量工具目录条目数组。
   */
  listAll() {
    /** @type {import('./Types.ts').ToolCatalogItem[]} */
    const items = [];
    for (const spec of this.toolSpecs.values()) {
      let ownerName = 'unknown';
      if (typeof spec.owner === 'string' && spec.owner.trim().length > 0) {
        ownerName = spec.owner.trim();
      }
      items.push({
        name: spec.name,                      /** 工具唯一名称 */
        description: spec.description,        /** 工具功能说明 */
        sessionKinds: [...spec.sessionKinds], /** 允许调用的会话类型 */
        owner: ownerName,                     /** 工具归属模块名称 */
      });
    }
    return items;
  }

  /**
   * 执行单个工具调用：先经关口三（session/before-tool）串行检查 deny/stop，再校验权限并执行。
   * @param {import('./Types.ts').ToolExecuteInput} input 工具调用载荷、所属会话与中止控制信号。
   * @returns {Promise<import('./Types.ts').ToolOutcome>} 工具执行产出或拦截摘要。
   */
  async execute(input) {
    const toolCall = input.call;
    const session = input.session;
    const abortSignal = input.signal;
    // 会话已退出运行态或中止信号触发时直接拒执行。
    if (session.row.state !== 'running' || abortSignal.aborted) {
      return { text: '未执行：会话已停止', isError: true };
    }

    /** @type {import('./Types.ts').ToolGate} */
    const toolGate = { session, call: toolCall };
    // 关口三：顺序询问安全/策略插件是否拒单次(deny)或喊停整轮(stop)。
    await this.bus.emit({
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

    const toolSpec = this.toolSpecs.get(toolCall.name);
    if (toolSpec === undefined) return { text: `没有这个工具：${toolCall.name}`, isError: true };

    // 工具未向当前会话类型开放时收敛为可读错误结果。
    if (!toolSpec.sessionKinds.includes(session.row.kind)) {
      return { text: `没有这个工具：${toolCall.name}`, isError: true };
    }
    return sessionUtils.安全执行工具({
      requiredParams: toolSpec.requiredParams,
      toolCall,
      runner: () => toolSpec.run({ args: toolCall.arguments, session, signal: abortSignal }),
    });
  }
}
