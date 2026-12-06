// @ts-check
/**
 * 积木 AI 内建文件与工作子会话工具插件（Cordis Service: builtinTools，插件名 builtin-tools）：
 * 1. 核心职责：显式声明依赖 tools / resources / sessions，启动时向 tools 骨架注册 6 个工作区文件工具
 *    与 1 个 work 子会话派生工具，彻底消除 Tools.js 骨架隐式依赖 resources/sessions 的架构倒挂；
 * 2. 协作拆分：路径解析守卫在 SessionPathGuard.js，文件原子读写与检索在 FileToolOps.js，
 *    工具 Schema 清单在 ToolSpecs.js；
 * 3. 核心导出：BuiltinTools 服务类（暴露 listRegisteredToolNames 供只读自省与清单校验）。
 */
import * as cordis from 'cordis';
import * as approvalStoreMod from './CommandApprovalStore.js';
import * as toolSpecs from './ToolSpecs.js';

/**
 * Cordis 内建工具装配插件：显式依赖 tools / resources / sessions 并在构造期注册全部 7 个内建工具。
 * 调用方：由 src/plugins/Index.js 在装配阶段挂载。
 */
export class BuiltinTools extends cordis.Service {
  /** 显式前置依赖：工具登记表、工作区目录解析与会话派生能力。 */
  static inject = ['tools', 'resources', 'sessions'];

  /**
   * 插件自声明能力清单：明确声明前置依赖与内建工具名只读自省方法。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'builtin-tools',                                                              /** 插件唯一名称 */
    serviceKey: 'builtinTools',                                                         /** 挂载到 Cordis 的服务键名 */
    summary: '向 tools 骨架注册受控工作区文件工具与 work 子会话派生工具（显式声明依赖边界）', /** 插件核心职责 */
    inject: ['tools', 'resources', 'sessions'],                                         /** 显式前置依赖服务 */
    emits: [],                                                                          /** 本插件不主动发出事件 */
    listens: [],                                                                        /** 本插件不监听外部事件 */
    exports: [
      { name: 'listRegisteredToolNames', kind: 'method', description: '列出本内置插件已登记的全部内建工具名称' },
      { name: 'listPendingApprovals', kind: 'method', description: '列出当前挂起等待用户确认的 CLI 命令审核卡片' },
      { name: 'decideApproval', kind: 'method', description: '提交用户对 CLI 命令审核卡片的允许或拒绝裁决' },
    ],                                                                                  /** 对外服务成员白名单 */
  };

  /**
   * 构造内建工具插件：构造全部 7 个内建工具定义并经 Bus 向 tools 骨架登记。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在核心骨架就绪后通过 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线门面依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'builtinTools');

    //==========================================================
    //  1. 绑定强类型总线门面并初始化已注册工具名快照
    //==========================================================
    /**
     * 强类型总线显式门面实例。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 本插件成功登记至 tools 骨架的内建工具名数组。
     * @private
     * @readonly
     * @type {string[]}
     */
    this.registeredToolNames = [];
    /**
     * 内置 CLI 命令审核卡片内存状态机（随插件卸载自动清理挂起项）。
     * @private
     * @readonly
     * @type {approvalStoreMod.CommandApprovalStore}
     */
    this.approvalStore = new approvalStoreMod.CommandApprovalStore({ bus: this.bus });
    const storeRef = this.approvalStore;
    this.ctx.effect(() => {
      return () => {
        storeRef.disposeAll();
      };
    });

    //==========================================================
    //  2. 向 tools 骨架逐一登记全部内建工作区、命令执行与工作子会话工具
    //==========================================================
    const specs = toolSpecs.构造内建工具清单({ bus: this.bus, approvalStore: this.approvalStore });
    for (const spec of specs) {
      this.bus.CallFn({
        from: 'builtin-tools',
        plugin: 'tools',
        fn: 'register',
        args: [spec],
        reason: `初始化：向 tools 骨架登记内建工具 ${spec.name}`,
      });
      this.registeredToolNames.push(spec.name);
    }
  }

  /**
   * 返回本内置插件已登记至 tools 骨架的全部内建工具名称列表副本。
   * 调用方：由离线架构探针与运行时自省逻辑经 bus.callFn 调用。
   * @returns {readonly string[]} 已登记的内建工具名称只读数组。
   */
  listRegisteredToolNames() {
    return [...this.registeredToolNames];
  }

  /**
   * 列出当前挂起等待用户确认的 CLI 命令审核卡片（支持按 botId / sessionId 过滤）。
   * 调用方：由 ch_web_api/ApprovalRoutes.js（GET /api/approvals）经 bus.CallFn 调用。
   * @param {import('../../types/Types.ts').ListPendingApprovalsInput | undefined} query 可选过滤条件。
   * @returns {import('../../types/Types.ts').ToolApprovalItem[]} 待审核卡片数组。
   */
  listPendingApprovals(query) {
    return this.approvalStore.listPending(query);
  }

  /**
   * 提交用户对单条 CLI 命令审核卡片的允许或拒绝裁决。
   * 调用方：由 ch_web_api/ApprovalRoutes.js（POST /api/approvals/:id/decide）经 bus.CallFn 调用。
   * @param {import('../../types/Types.ts').DecideApprovalInput} input 卡片 ID、裁决动作与可选备注。
   * @returns {import('../../types/Types.ts').DecideApprovalResponse} 裁决处理回执。
   */
  decideApproval(input) {
    return this.approvalStore.decide(input);
  }
}
