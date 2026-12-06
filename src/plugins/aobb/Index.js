// @ts-check
/**
 * 积木 AI AOBB 多开浏览器控制插件（Cordis Service: aobb，插件名 aobb）：
 * 1. 核心职责：按配置或回环默认端口对接本地 AOBB 浏览器控制面，并向 Tools 注册 6 个浏览器自动化工具；
 * 2. 边界规范：通过 Bus 读写 Resources / Tools，提供严格声明的 ModuleManifest 与只读工具清单查询接口；
 * 3. 核心导出：AobbPlugin（及静态能力声明 AobbPlugin.manifest）。
 */
import * as cordis from 'cordis';
import * as aobbClient from './AobbClient.js';
import * as aobbTools from './AobbTools.js';

/**
 * Cordis AOBB 多开浏览器控制插件服务。
 * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段挂载。
 */
export class AobbPlugin extends cordis.Service {
  /** 声明前置依赖 resources 与 tools 骨架服务。 */
  static inject = ['resources', 'tools'];

  /**
   * 插件自声明能力清单：声明服务键名、依赖服务及对外只读属性/方法白名单。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'aobb',                                                              /** 插件唯一名称 */
    serviceKey: 'aobb',                                                        /** 挂载到 Cordis 上下文的服务键名 */
    summary: '对接本地 AOBB 多开浏览器控制面，提供 6 个浏览器自动化控制工具', /** 插件核心职责 */
    inject: ['resources', 'tools'],                                            /** 依赖 resources 与 tools 服务 */
    emits: [],                                                                 /** 本插件不主动发新事件 */
    listens: [],                                                               /** 按需经工具回调执行 */
    exports: [
      { name: 'baseUrl', kind: 'readonly', description: '当前解析生效的 AOBB 控制台基础地址' },
      { name: 'listRegisteredToolNames', kind: 'method', description: '列出本插件注册的全部 AOBB 工具名称' },
    ],                                                                         /** 对外服务成员白名单 */
  };

  /**
   * 构造 AOBB 插件并向 Tools 骨架登记全部 6 个浏览器工具。
   * @param {import('cordis').Context} ctx Cordis 上下文句柄。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'aobb');
    /**
     * 强类型总线门面实例。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 当前解析生效的 AOBB 控制台 HTTP 基础地址。
     * @readonly
     * @type {string}
     */
    this.baseUrl = aobbClient.resolveAobbBaseUrl({ bus: this.bus });
    aobbTools.registerAobbTools({ bus: this.bus });
  }

  /**
   * 列出本插件注册的全部 AOBB 浏览器工具名称清单。
   * 调用方：由自检探针与诊断接口经 bus.callFn 调用。
   * @returns {readonly string[]} 已注册工具名称只读数组。
   */
  listRegisteredToolNames() {
    return [...aobbTools.AOBB_TOOL_NAMES];
  }
}
