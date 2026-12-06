// @ts-check
/**
 * 积木 AI 极简工作清单 / 工作台后端插件（Cordis Service: checklist）：
 * 1. 核心职责：托管 checklist_items 与 checklist_blocks 两张极简 SQLite 表，维护单调递增修订号 revision，
 *    并向 tools 骨架登记 4 个工作清单极简 AI 工具（checklist_list / create / update / add_block）；
 * 2. 协作拆分：建表与行映射收敛于 Schema.js，主任务业务见 ChecklistOps.js，记录块业务见 BlockOps.js，
 *    AI 工具注册收敛于 ChecklistTools.js；
 * 3. 核心导出：Checklist 服务类（暴露 getMeta / listItems / getItem / createItem / updateItem /
 *    deleteItem / addBlock / updateBlock / deleteBlock 共 9 个核心方法）。
 */
import * as cordis from 'cordis';
import * as blockOps from './BlockOps.js';
import * as checklistOps from './ChecklistOps.js';
import * as checklistTools from './ChecklistTools.js';
import * as checklistSchema from './Schema.js';

/**
 * Cordis 极简工作清单服务：统一管理工作清单任务、进展记录块、轻量变更修订号与 AI 清单工具。
 * 调用方：由 src/plugins/Index.js 在开启 enableStore 时挂载，全仓经 Bus 访问。
 */
export class Checklist extends cordis.Service {
  /** 前置依赖的存储底座与工具骨架服务清单。 */
  static inject = ['store', 'tools'];

  /**
   * 插件自声明能力清单：暴露全部任务与记录块增删改查及轻量元数据查询方法白名单。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'checklist',                                                                  /** 插件唯一名称 */
    serviceKey: 'checklist',                                                            /** 挂载到 Cordis 的服务键名 */
    summary: '提供极简工作清单任务、进展记录块持久化、单调递增修订号查询与 AI 清单工具', /** 插件核心职责 */
    inject: ['store', 'tools'],                                                         /** 前置依赖服务清单 */
    emits: [],                                                                          /** 第一版不主动发出业务事件 */
    listens: [],                                                                        /** 第一版不监听外部业务事件 */
    exports: [
      { name: 'getMeta', kind: 'method', description: '查询轻量任务总数、单调递增修订号与最近更新时间' },
      { name: 'listItems', kind: 'method', description: '按状态、标签与关键词筛选并列出完整任务列表' },
      { name: 'getItem', kind: 'method', description: '按编号读取单条完整任务（含全部进展记录块）' },
      { name: 'createItem', kind: 'method', description: '新建工作清单任务（自动生成 20 位有序编号）' },
      { name: 'updateItem', kind: 'method', description: '局部更新任务标题、正文、标签、完成状态、父级或排序' },
      { name: 'deleteItem', kind: 'method', description: '同事务删除任务并将直接子任务升至被删项父级' },
      { name: 'addBlock', kind: 'method', description: '向指定任务追加署名进展或讨论记录块' },
      { name: 'updateBlock', kind: 'method', description: '局部编辑指定任务下的已有记录块' },
      { name: 'deleteBlock', kind: 'method', description: '删除指定任务下的单个记录块并刷新主任务时间' },
    ],                                                                                  /** 对外服务成员白名单 */
  };

  /**
   * 构造工作清单服务：幂等登记两张 SQLite 数据表、获取共享 Drizzle 实例、初始化修订号并注册 4 个 AI 工具。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段经 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线门面依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'checklist');

    //==========================================================
    //  1. 绑定强类型总线门面并初始化单调递增修订号下界
    //==========================================================
    /**
     * 强类型总线显式门面实例（用于访问 store 建表与读取共享 Drizzle 实例）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 单调递增修订号（以启动毫秒时间戳为下界，供外部脚本轻量轮询检测变更）。
     * @private
     * @type {number}
     */
    this.revision = Date.now();

    //==========================================================
    //  2. 向 Store 幂等登记 checklist_items 与 checklist_blocks 表
    //==========================================================
    checklistSchema.ensureChecklistSchema({ bus: this.bus });

    //==========================================================
    //  3. 读取共享 Drizzle ORM 实例供后续同步读写与事务操作使用
    //==========================================================
    /**
     * 共享 Drizzle SQLite ORM 实例（用于执行工作清单表读写与事务）。
     * @private
     * @readonly
     * @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase}
     */
    this.db = this.bus.ReadVal({
      from: 'checklist',
      plugin: 'store',
      key: 'db',
      reason: '初始化：获取共享 Drizzle ORM 实例操作工作清单数据表',
    });

    //==========================================================
    //  4. 向 tools 骨架服务登记 4 个极简工作清单 AI 工具
    //==========================================================
    checklistTools.registerChecklistTools({ bus: this.bus, checklist: this });
  }

  /**
   * 递增工作清单变更修订号（保证即便同毫秒内连续写盘也严格单调递增）。
   * 调用方：由本类全部写入与删除方法在落库成功后内部调用。
   * @private
   * @returns {number} 递增后的最新修订号。
   */
  bumpRevision() {
    const nowMs = Date.now();                                                 // 当前系统毫秒时间戳
    let nextRev = this.revision + 1;                                          // 严格高于旧值的最小候选修订号
    if (nowMs > nextRev) {
      nextRev = nowMs;
    }
    this.revision = nextRev;
    return this.revision;
  }

  /**
   * 查询工作清单轻量元数据快照（任务总数、当前修订号与最近更新时间）。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（GET /api/checklist/meta）与自检探针经 bus.callFn 调用。
   * @returns {import('../../types/Types.ts').ChecklistMeta} 轻量元数据快照。
   */
  getMeta() {
    return checklistOps.getChecklistMeta({ db: this.db, revision: this.revision });
  }

  /**
   * 按状态、标签与关键词筛选并列出全部匹配工作清单任务。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（GET /api/checklist/items）与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ChecklistListQuery} [input] 可选状态、标签与关键词筛选条件。
   * @returns {import('../../types/Types.ts').ChecklistListResult} 命中筛选条件的任务列表与计数。
   */
  listItems(input) {
    return checklistOps.listChecklistItems({ db: this.db, query: input });
  }

  /**
   * 按任务编号读取单条完整任务（含关联记录块，不存在返回 undefined）。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（GET /api/checklist/items/:id）与自检探针经 bus.callFn 调用。
   * @param {string} id 目标任务编号。
   * @returns {import('../../types/Types.ts').ChecklistItem | undefined} 完整任务对象或 undefined。
   */
  getItem(id) {
    return checklistOps.getChecklistItem({ db: this.db, id });
  }

  /**
   * 新建一条工作清单任务（自动生成 20 位毫秒有序编号并递增修订号）。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（POST /api/checklist/items）与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ChecklistCreateInput} input 标题、正文、标签、父级与可选初始块。
   * @returns {import('../../types/Types.ts').ChecklistItem} 新建完成的完整任务对象。
   */
  createItem(input) {
    const created = checklistOps.createChecklistItem({ db: this.db, input });
    this.bumpRevision();
    return created;
  }

  /**
   * 局部更新指定工作清单任务字段并递增修订号。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（PATCH /api/checklist/items/:id）与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ChecklistUpdateInput} input 目标任务编号与待更新局部字段。
   * @returns {import('../../types/Types.ts').ChecklistItem} 更新后的完整任务对象。
   */
  updateItem(input) {
    const updated = checklistOps.updateChecklistItem({ db: this.db, input });
    this.bumpRevision();
    return updated;
  }

  /**
   * 同事务删除指定任务（自动提升直接子任务父级并清理其全部记录块），随后递增修订号。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（DELETE /api/checklist/items/:id）与自检探针经 bus.callFn 调用。
   * @param {string} id 待删除的目标任务编号。
   * @returns {import('../../types/Types.ts').ChecklistDeleteResult} 删除结果对象。
   */
  deleteItem(id) {
    const deleted = checklistOps.deleteChecklistItem({ db: this.db, id });
    this.bumpRevision();
    return deleted;
  }

  /**
   * 向指定任务追加一条署名记录块、刷新主任务更新时间并递增修订号。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（POST /api/checklist/items/:id/blocks）与自检探针经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ChecklistAddBlockInput} input 所属任务编号、类型、标题、作者与正文。
   * @returns {import('../../types/Types.ts').ChecklistBlockResult} 更新后的完整任务与新记录块。
   */
  addBlock(input) {
    const result = blockOps.addChecklistBlock({ db: this.db, input });
    this.bumpRevision();
    return result;
  }

  /**
   * 局部编辑指定任务下的已有记录块、刷新主任务更新时间并递增修订号。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（PATCH /api/checklist/items/:id/blocks/:blockId）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ChecklistUpdateBlockInput} input 任务编号、记录块编号与待改字段。
   * @returns {import('../../types/Types.ts').ChecklistBlockResult} 更新后的完整任务与记录块。
   */
  updateBlock(input) {
    const result = blockOps.updateChecklistBlock({ db: this.db, input });
    this.bumpRevision();
    return result;
  }

  /**
   * 删除指定任务下的单个记录块、刷新主任务更新时间并递增修订号。
   * 调用方：由 src/plugins/ch_web_api/ChecklistRoutes.js（DELETE /api/checklist/items/:id/blocks/:blockId）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').ChecklistDeleteBlockInput} input 任务编号与待删除记录块编号。
   * @returns {import('../../types/Types.ts').ChecklistDeleteBlockResult} 删除确认与最新任务对象。
   */
  deleteBlock(input) {
    const result = blockOps.deleteChecklistBlock({ db: this.db, input });
    this.bumpRevision();
    return result;
  }
}

//==========================================================
//  后续待完善风险提醒（第一版保持极简，暂未实现以下 6 项，后续按需提醒老板评估补齐）
//==========================================================
// 1. 并发编辑覆盖风险：当前未引入任务级版本号乐观锁（expectedUpdatedAt）或 ETag/If-Match 校验，
//    若多个终端或人机同时编辑同一条任务或同一记录块，后写操作会直接覆盖先写内容。
// 2. 多 AI 并发协作互斥：当前未实现占坑租约锁（claim/release 与 409 冲突）及多 AI 抢标/票选仲裁状态机，
//    多台外部 Worker 同时监听相同 #status.ready 标签时可能重复领取同一任务。
// 3. 外部 Worker 独立鉴权与最小权限：当前复用主 HTTP 鉴权（本机放行、远端验 server.token），
//    尚未实现独立 Worker 令牌（chk_tok_*）签发吊销与目录子树级 ACL 权限隔离。
// 4. 内容体积与总量配额限制：当前未对单条任务正文/记录块大小、单任务块总数及清单总条数设硬上限，
//    高频自动化脚本持续追加大块文本时可能引起 SQLite 体积与查询耗时增长。
// 5. 软删回收站、审计历史与父子成环检测：当前 deleteItem 为物理删除且 updateItem 仅拦截自身互为父级，
//    尚未覆盖误删恢复（软删回收站）及多跳祖先循环引用（A -> B -> A）环检测。
// 6. 实时推送与高级富内容能力：当前采用轻量 GET /api/checklist/meta 轮询与纯 Markdown 记录块，
//    尚未包含 SSE 实时推送、决策拍板中心（/api/decisions）、@ 自动派单、块级审校与图片上传。
