// @ts-check
/**
 * 积木 AI 多工作区插件（Cordis Service: workspaces）：
 * 与 bots 平行正交于 sessions 之上，管理受控工作区登记、安全相对文件清单、
 * 工作区内根会话/任意节点多级分叉与工作区会话树形地图组装（严禁对外暴露宿主机绝对路径）。
 */
import * as cordis from 'cordis';
import * as workspaceSchema from './Schema.js';
import * as workspaceOps from './WorkspaceOps.js';
import * as workspaceSessionOps from './WorkspaceSessionOps.js';

/** Cordis 多工作区服务。 */
export class Workspaces extends cordis.Service {
  static inject = ['resources', 'sessions', 'store', 'sessionStore'];  /** 依赖资源、会话、存储底座与持久化服务 */

  /**
   * 模块自声明能力清单：暴露全部多工作区查询、安全创建、文件列举与会话分叉方法白名单。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'workspaces',                                                                    /** 模块唯一名称 */
    serviceKey: 'workspaces',                                                              /** 挂载到 Cordis 的服务键名 */
    summary: '管理受控多工作区登记、安全文件清单、工作区内多级树形分叉会话与地图快照',
    inject: ['resources', 'sessions', 'store', 'sessionStore'],                            /** 前置依赖服务 */
    emits: [],                                                                             /** Phase 1 暂不发新事件 */
    listens: [],                                                                           /** 不监听外部事件 */
    exports: [
      { name: 'listWorkspaces', kind: 'method', description: '列出工作区及关联会话统计（零宿主机路径）' },
      { name: 'getWorkspace', kind: 'method', description: '按安全标识获取单个工作区记录' },
      { name: 'createWorkspace', kind: 'method', description: '校验安全标识并新建受控工作区目录与记录' },
      { name: 'listWorkspaceFiles', kind: 'method', description: '安全列出工作区内相对文件与目录清单' },
      { name: 'startOrForkSession', kind: 'method', description: '在工作区内新开根会话或从任意节点分叉子会话' },
      { name: 'buildWorkspaceSessionMap', kind: 'method', description: '组装工作区内全部会话的树形分层地图' },
    ],                                                                                     /** 对外白名单导出 */
  };

  /**
   * 构造 Workspaces 服务：建表兼容老库、读取共享 Drizzle 实例并同步 config.yaml 工作区声明。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'workspaces');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;

    workspaceSchema.ensureWorkspacesSchema({ bus: this.bus });

    /** @private @readonly @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase} */
    this.db = this.bus.readVal({
      from: 'workspaces',
      plugin: 'store',
      key: 'db',
      reason: '初始化：获取共享 Drizzle ORM 实例操作 workspaces 表',
    });

    workspaceOps.syncConfiguredWorkspaces({ bus: this.bus, db: this.db });
  }

  /**
   * 列出全部工作区及其关联会话总数、运行中数量与最近活跃时间戳（零宿主机绝对路径）。
   * @returns {Promise<import('../../Types.ts').WorkspaceSummary[]>} 工作区摘要数组。
   */
  listWorkspaces() {
    return workspaceOps.listWorkspaces({ bus: this.bus, db: this.db });
  }

  /**
   * 按 ID 获取单个工作区基础记录（不存在返回 undefined，零宿主机绝对路径）。
   * @param {string} workspaceId 工作区安全标识。
   * @returns {import('../../Types.ts').WorkspaceRecord | undefined} 工作区记录或 undefined。
   */
  getWorkspace(workspaceId) {
    return workspaceOps.getWorkspaceRecord({ db: this.db, workspaceId });
  }

  /**
   * 安全校验 ID 并在受控目录创建工作区及持久化入库。
   * @param {import('../../Types.ts').CreateWorkspaceInput} input 工作区 ID、显示名、描述与默认 Bot。
   * @returns {Promise<import('../../Types.ts').WorkspaceSummary>} 新建工作区摘要。
   */
  createWorkspace(input) {
    return workspaceOps.createWorkspace({ bus: this.bus, db: this.db, input });
  }

  /**
   * 安全列出工作区内相对文件与目录（过滤敏感目录、符号链接与深度/条数上限保护）。
   * @param {import('../../Types.ts').WorkspaceFilesQuery} input 工作区 ID 与可选相对子路径。
   * @returns {Promise<import('../../Types.ts').WorkspaceFilesResult>} 受控文件条目清单。
   */
  listWorkspaceFiles(input) {
    return workspaceOps.listWorkspaceFiles({ bus: this.bus, db: this.db, input });
  }

  /**
   * 在指定工作区内新开根会话或从任意同工作区节点分叉新并发会话并异步运行。
   * @param {import('../../Types.ts').WorkspaceSessionInput} input 会话指令、类型、Bot/模型与可选分叉来源。
   * @returns {Promise<import('../../Types.ts').WorkspaceSessionStartResult>} 会话创建与启动摘要。
   */
  startOrForkSession(input) {
    return workspaceSessionOps.startOrForkSession({ bus: this.bus, db: this.db, input });
  }

  /**
   * 组装指定工作区内全部会话的树形分层地图节点与血缘连线。
   * @param {import('../../Types.ts').WorkspaceSessionMapQuery} input 工作区 ID 与可选节点数上限。
   * @returns {Promise<import('../../Types.ts').WorkspaceSessionMapResult>} 工作区会话地图快照。
   */
  buildWorkspaceSessionMap(input) {
    return workspaceSessionOps.buildWorkspaceSessionMap({ bus: this.bus, db: this.db, input });
  }
}
