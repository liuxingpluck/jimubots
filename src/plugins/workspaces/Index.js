// @ts-check
/**
 * 积木 AI 多工作区插件（Cordis Service: workspaces）：
 * 与 bots 平行正交于 sessions 之上，管理受控工作区登记、AI 自建与列举工作区极简工具、
 * 安全相对文件清单、工作区内根会话/任意节点多级分叉与工作区会话树形地图组装（严禁对外暴露宿主机绝对路径）。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as workspaceSchema from './Schema.js';
import * as workspaceOps from './WorkspaceOps.js';
import * as workspaceSessionOps from './WorkspaceSessionOps.js';

/** 允许调用工作区管理工具的会话类型列表（同时对 front 与 work 常规会话开放）。 */
const WORKSPACE_TOOL_SESSION_KINDS = ['front', 'work'];

/** 仅传 name 自动生成工作区目录短标识时的最大字符长度。 */
const MAX_AUTO_SLUG_CHARS = 32;

/**
 * 解析建区工具的目标工作区短标识：优先使用显式 id，仅传 name 时自动生成简单安全目录 id。
 * 建议英文：resolveToolWorkspaceId
 * @param {{ readonly id: string, readonly name: string }} input 去除首尾空白后的 id 与 name。
 * @returns {string} 可交给 createWorkspace 校验的工作区目录短标识。
 */
function 解析工作区工具标识(input) {
  if (input.id.length > 0) return input.id;
  if (input.name.length === 0) throw new Error('参数 id 与 name 不能同时为空');

  const slug = input.name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_AUTO_SLUG_CHARS);
  if (slug.length > 0) return slug;

  return `ws-${String(Date.now())}`;
}

/**
 * Cordis 多工作区服务。
 * 调用方：由 src/plugins/Index.js 在启用 enableStore 时挂载，全仓经 Bus 访问。
 */
export class Workspaces extends cordis.Service {
  /** 依赖资源、会话、存储与工具服务。 */
  static inject = ['resources', 'sessions', 'store', 'sessionStore', 'tools'];

  /**
   * 插件自声明能力清单：暴露全部多工作区查询、安全创建、文件列举与会话分叉方法白名单。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'workspaces',                                                                    /** 插件唯一名称 */
    serviceKey: 'workspaces',                                                              /** 挂载到 Cordis 的服务键名 */
    summary: '管理受控多工作区登记、AI 工作区工具、安全文件清单、工作区内多级树形分叉会话与地图快照',
    inject: ['resources', 'sessions', 'store', 'sessionStore', 'tools'],                   /** 前置依赖服务 */
    emits: [],                                                                             /** 暂不发出新事件 */
    listens: [],                                                                           /** 不监听外部事件 */
    exports: [
      { name: 'listWorkspaces', kind: 'method', description: '列出工作区及关联会话统计（零宿主机路径）' },
      { name: 'createWorkspace', kind: 'method', description: '校验安全标识并新建受控工作区目录与记录' },
      { name: 'listWorkspaceFiles', kind: 'method', description: '安全列出工作区内相对文件与目录清单' },
      { name: 'startOrForkSession', kind: 'method', description: '在工作区内新开根会话或从任意节点分叉子会话' },
      { name: 'buildWorkspaceSessionMap', kind: 'method', description: '组装工作区内全部会话的树形分层地图' },
    ],                                                                                     /** 对外白名单导出 */
  };

  /**
   * 构造 Workspaces 服务：建表兼容老库、读取共享 Drizzle 实例、同步配置声明工作区并登记 AI 工具。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段通过 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'workspaces');

    //==========================================================
    //  1. 绑定总线门面、确保工作区表结构并读取共享数据库实例
    //==========================================================
    /**
     * 强类型总线显式门面实例（用于读存储底座、查询会话与登记工作区工具）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    workspaceSchema.ensureWorkspacesSchema({ bus: this.bus });
    /**
     * 共享 Drizzle SQLite ORM 实例（用于读写 workspaces 数据表）。
     * @private
     * @readonly
     * @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase}
     */
    this.db = this.bus.ReadVal({
      from: 'workspaces',
      plugin: 'store',
      key: 'db',
      reason: '初始化：获取共享 Drizzle ORM 实例操作 workspaces 表',
    });

    //==========================================================
    //  2. 同步配置声明工作区（保持 default 默认工作区不变）
    //==========================================================
    workspaceOps.syncConfiguredWorkspaces({ bus: this.bus, db: this.db });

    //==========================================================
    //  3. 向 tools 登记 AI 自建与列举工作区极简工具
    //==========================================================
    this.登记工作区工具();
  }

  /**
   * 向 tools 登记 create_workspace 与 list_workspaces 两个极简工具（随 tools effect 生命周期自动卸载）。
   * 调用方：由本类 constructor 在工作区同步完成后调用。
   * 建议英文：registerWorkspaceTools
   * @private
   */
  登记工作区工具() {

    //==========================================================
    //  1. 登记 create_workspace：允许 AI 在数据目录内新建受控工作区
    //==========================================================
    this.bus.CallFn({
      from: 'workspaces',
      plugin: 'tools',
      fn: 'register',
      args: [{
        name: 'create_workspace',
        owner: 'workspaces',
        description: '在受控数据目录内新建工作区，仅返回相对路径与基础信息（支持传 id 或仅传 name 自动生成目录 id）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选：工作区安全短标识（1-48 位字母/数字/_/-），缺省时按 name 生成' },
            name: { type: 'string', description: '可选：工作区显示名称（仅传 name 时自动生成安全目录 id）' },
            description: { type: 'string', description: '可选：工作区用途说明' },
          },
          required: [],
        },
        sessionKinds: WORKSPACE_TOOL_SESSION_KINDS,
        run: async (toolInput) => {
          const rawId = recordUtils.readStringField({ record: toolInput.args, keys: ['id'] });
          const rawName = recordUtils.readStringField({ record: toolInput.args, keys: ['name'] });
          const rawDesc = recordUtils.readStringField({ record: toolInput.args, keys: ['description'] });
          const targetId = 解析工作区工具标识({ id: rawId, name: rawName });            // 最终用于建区的目录 ID
          const created = await this.createWorkspace({
            id: targetId,
            name: rawName,
            description: rawDesc,
          });
          return JSON.stringify({
            ok: true,
            workspace: {
              id: created.id,
              name: created.name,
              rootRelPath: created.rootRelPath,
              description: created.description,
            },
          });
        },
      }],
      reason: '初始化：登记 create_workspace 工具供 AI 在受控目录自建工作区',
    });

    //==========================================================
    //  2. 登记 list_workspaces：允许 AI 建区前查看已有工作区清单
    //==========================================================
    this.bus.CallFn({
      from: 'workspaces',
      plugin: 'tools',
      fn: 'register',
      args: [{
        name: 'list_workspaces',
        owner: 'workspaces',
        description: '列出当前已登记的工作区精简清单（含 id、name、rootRelPath、description，零宿主机绝对路径）。',
        parameters: { type: 'object', properties: {}, required: [] },
        sessionKinds: WORKSPACE_TOOL_SESSION_KINDS,
        run: async () => {
          const rows = await this.listWorkspaces();
          return JSON.stringify({
            ok: true,
            workspaces: rows.map((item) => ({
              id: item.id,
              name: item.name,
              rootRelPath: item.rootRelPath,
              description: item.description,
            })),
          });
        },
      }],
      reason: '初始化：登记 list_workspaces 工具供 AI 查询已有工作区清单',
    });
  }

  /**
   * 列出全部工作区及其关联会话总数、运行中数量与最近活跃时间戳（零宿主机绝对路径）。
   * 调用方：由 ch_web_api/WorkspaceRoutes.js（GET /api/workspaces）与本类 list_workspaces 工具调用。
   * @returns {Promise<import('../../types/Types.ts').WorkspaceSummary[]>} 工作区摘要数组。
   */
  listWorkspaces() {
    return workspaceOps.listWorkspaces({ bus: this.bus, db: this.db });
  }

  /**
   * 安全校验 ID 并在受控目录创建工作区及持久化入库。
   * 调用方：由 ch_web_api/WorkspaceRoutes.js（POST /api/workspaces）与本类 create_workspace 工具调用。
   * @param {import('../../types/Types.ts').CreateWorkspaceInput} input 工作区 ID、显示名、描述与默认 Bot。
   * @returns {Promise<import('../../types/Types.ts').WorkspaceSummary>} 新建工作区摘要。
   */
  createWorkspace(input) {
    return workspaceOps.createWorkspace({ bus: this.bus, db: this.db, input });
  }

  /**
   * 安全列出工作区内相对文件与目录（过滤敏感目录、符号链接与深度/条数上限保护）。
   * 调用方：由 ch_web_api/WorkspaceRoutes.js（GET /api/workspaces/:workspaceId/files）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').WorkspaceFilesQuery} input 工作区 ID 与可选相对子路径。
   * @returns {Promise<import('../../types/Types.ts').WorkspaceFilesResult>} 受控文件条目清单。
   */
  listWorkspaceFiles(input) {
    return workspaceOps.listWorkspaceFiles({ bus: this.bus, db: this.db, input });
  }

  /**
   * 在指定工作区内新开根会话或从任意同工作区节点分叉新并发会话并异步运行。
   * 调用方：由 ch_web_api/WorkspaceRoutes.js（POST /api/workspaces/:workspaceId/sessions）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').WorkspaceSessionInput} input 会话指令、类型、Bot/模型与可选分叉来源。
   * @returns {Promise<import('../../types/Types.ts').WorkspaceSessionStartResult>} 会话创建与启动摘要。
   */
  startOrForkSession(input) {
    return workspaceSessionOps.startOrForkSession({ bus: this.bus, db: this.db, input });
  }

  /**
   * 组装指定工作区内全部会话的树形分层地图节点与血缘连线。
   * 调用方：由 ch_web_api/WorkspaceRoutes.js（GET /api/workspaces/:workspaceId/sessions/map）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').WorkspaceSessionMapQuery} input 工作区 ID 与可选节点数上限。
   * @returns {Promise<import('../../types/Types.ts').WorkspaceSessionMapResult>} 工作区会话地图快照。
   */
  buildWorkspaceSessionMap(input) {
    return workspaceSessionOps.buildWorkspaceSessionMap({ bus: this.bus, db: this.db, input });
  }
}

//==========================================================
//  后续待完善提醒（当前保持第一版极简实现，后续按需提醒老板完善）
//==========================================================
// 1. 工作区数量上限与配额：当前未限制 AI 通过 create_workspace 新建工作区的总数量与磁盘配额，
//    后续如开放给高频自动化任务，需补充工作区数量上限或回收策略。
// 2. 并发建同名区幂等：当前复用 createWorkspace 对同名或大小写碰撞直接报错返回，
//    后续若需支持多会话并发建同名工作区幂等返回（或仅传纯中文名同毫秒自动 ID 冲突重试），需按业务语义补齐。
// 3. AI 建区后跨区切换会话的权限边界：当前 create_workspace 仅新建目录与入库登记，不切换当前会话绑定的工作区；
//    后续如允许 AI 跨区切换或向新建工作区派生会话，需明确主人域与访客隔离的授权边界。
// 4. 异常崩溃清理：若磁盘目录已创建但入库前进程异常中断，可能遗留未登记空目录，
//    后续可按需在启动同步或运维脚本中补充孤儿目录巡检与清理。
