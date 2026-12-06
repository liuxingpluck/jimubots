/**
 * 积木 AI 工作清单（Checklist）插件强类型契约定义：
 * 1. 核心职责：定义工作清单条目、进展记录块、元数据快照与全部增删改查单对象入参/出参类型；
 * 2. 兼容口径：字段名（id / parentId / title / content / tags / done / blocks / createdAt / updatedAt）
 *    与现有 Checklist_Worker.mjs 保持 100% 对齐；
 * 3. 核心导出：ChecklistBlock / ChecklistItem / ChecklistMeta / ChecklistApi 等 14 个契约接口。
 */

/** 单条任务下的进展或讨论记录块对外结构。 */
export interface ChecklistBlock {
  readonly id: string;            /** 记录块唯一编号（格式为 blk_<10hex>） */
  readonly type: string;          /** 记录块展示类型（默认 markdown） */
  readonly title: string;         /** 记录块可选标题（无标题时为空串） */
  readonly author: string;        /** 记录块署名作者（人名或 AI 名称） */
  readonly authorRole: string;    /** 作者角色（human 或 ai） */
  readonly content: string;       /** 记录块正文内容 */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
  readonly updatedAt: number;     /** 最近更新毫秒时间戳 */
}

/** 工作清单单条完整任务对外结构（含关联记录块列表）。 */
export interface ChecklistItem {
  readonly id: string;                           /** 20 位毫秒有序任务唯一编号 */
  readonly parentId: string;                     /** 父任务编号（顶层根任务为空串） */
  readonly title: string;                        /** 任务标题 */
  readonly content: string;                      /** 任务 Markdown 正文说明 */
  readonly tags: readonly string[];              /** 归一化后的标签列表（不含前导 #、已去重） */
  readonly done: boolean;                        /** 完成状态（true 已完成 / false 未完成） */
  readonly sortOrder: number;                    /** 手动排序权重（数值越小越靠前） */
  readonly blocks: readonly ChecklistBlock[];    /** 按创建时间升序排列的进展记录块列表 */
  readonly createdAt: number;                    /** 创建毫秒时间戳 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
}

/** 清单轻量元数据快照（供外部脚本低开销轮询检测修订号变化）。 */
export interface ChecklistMeta {
  readonly ok: boolean;          /** 查询成功标记 */
  readonly count: number;        /** 当前清单任务总条数 */
  readonly revision: number;     /** 单调递增修订号（以服务启动毫秒时间戳为下界） */
  readonly updatedAt: number;    /** 最近一次任务变更毫秒时间戳（无任务时为 0） */
}

/** 查询工作清单列表单对象入参。 */
export interface ChecklistListQuery {
  readonly status?: string;    /** 可选状态过滤：all（全部）/ todo（未完成）/ done（已完成） */
  readonly tag?: string;       /** 可选标签过滤（支持前导 # 与逗号分隔多标签 AND 筛选） */
  readonly q?: string;         /** 可选关键词全文模糊筛选（匹配标题、正文、标签与记录块） */
}

/** 查询工作清单列表返回结果。 */
export interface ChecklistListResult {
  readonly ok: boolean;                        /** 查询成功标记 */
  readonly count: number;                      /** 命中筛选条件的任务条数 */
  readonly items: readonly ChecklistItem[];    /** 符合条件的完整任务数组 */
}

/** 建任务时可选附带的初始记录块入参。 */
export interface ChecklistSeedBlockInput {
  readonly type?: string;          /** 可选记录块类型（默认 markdown） */
  readonly title?: string;         /** 可选记录块标题 */
  readonly author?: string;        /** 可选记录块作者 */
  readonly authorRole?: string;    /** 可选作者角色（human / ai） */
  readonly content: string;        /** 记录块正文内容 */
}

/** 新建工作清单任务单对象入参。 */
export interface ChecklistCreateInput {
  readonly title: string;                                  /** 任务标题（必填非空） */
  readonly content?: string;                               /** 可选任务 Markdown 正文 */
  readonly tags?: readonly string[];                       /** 可选标签列表（自动去前导 # 与去重） */
  readonly done?: boolean;                                 /** 可选初始完成状态（默认 false） */
  readonly parentId?: string;                              /** 可选父任务编号（空串为根任务） */
  readonly sortOrder?: number;                             /** 可选排序权重整数（默认 0） */
  readonly blocks?: readonly ChecklistSeedBlockInput[];    /** 可选随任务一同落库的初始记录块 */
}

/** 局部更新工作清单任务单对象入参。 */
export interface ChecklistUpdateInput {
  readonly id: string;                   /** 目标任务唯一编号 */
  readonly title?: string;               /** 可选新标题（传入时不能为空白） */
  readonly content?: string;             /** 可选新正文内容 */
  readonly tags?: readonly string[];     /** 可选新标签数组（全量替换并归一化） */
  readonly done?: boolean;               /** 可选新完成状态 */
  readonly parentId?: string;            /** 可选新父任务编号（空串提升为根任务） */
  readonly sortOrder?: number;           /** 可选新排序权重整数 */
}

/** 删除任务返回结果。 */
export interface ChecklistDeleteResult {
  readonly deleted: boolean;    /** 删除完成标记 */
  readonly id: string;          /** 已删除的目标任务编号 */
}

/** 追加任务记录块单对象入参。 */
export interface ChecklistAddBlockInput {
  readonly itemId: string;         /** 所属目标任务编号 */
  readonly type?: string;          /** 可选记录块类型（默认 markdown） */
  readonly title?: string;         /** 可选记录块标题 */
  readonly author?: string;        /** 可选记录块署名作者 */
  readonly authorRole?: string;    /** 可选作者角色（ai 或 human，默认 human） */
  readonly content: string;        /** 记录块正文内容（必填非空） */
}

/** 编辑任务记录块单对象入参。 */
export interface ChecklistUpdateBlockInput {
  readonly itemId: string;      /** 所属目标任务编号 */
  readonly blockId: string;     /** 目标记录块编号 */
  readonly type?: string;       /** 可选新记录块类型 */
  readonly title?: string;      /** 可选新记录块标题 */
  readonly content?: string;    /** 可选新记录块正文内容 */
}

/** 删除任务记录块单对象入参。 */
export interface ChecklistDeleteBlockInput {
  readonly itemId: string;     /** 所属目标任务编号 */
  readonly blockId: string;    /** 待删除的记录块编号 */
}

/** 新增或编辑记录块后的组合返回结构。 */
export interface ChecklistBlockResult {
  readonly item: ChecklistItem;      /** 刷新 updatedAt 后的最新完整任务对象 */
  readonly block: ChecklistBlock;    /** 新增或编辑后的最新记录块对象 */
}

/** 删除记录块后的组合返回结构。 */
export interface ChecklistDeleteBlockResult {
  readonly deleted: boolean;        /** 删除完成标记 */
  readonly blockId: string;         /** 已删除的记录块编号 */
  readonly item: ChecklistItem;     /** 移除该块并刷新 updatedAt 后的完整任务对象 */
}

/** Checklist 工作清单服务对外暴露的白名单接口（与 manifest.exports 严格一致）。 */
export interface ChecklistApi {
  getMeta(): ChecklistMeta;                                                     /** 查询轻量元数据与修订号 */
  listItems(input?: ChecklistListQuery): ChecklistListResult;                   /** 按条件筛选并列出任务 */
  getItem(id: string): ChecklistItem | undefined;                               /** 按编号查询单条完整任务 */
  createItem(input: ChecklistCreateInput): ChecklistItem;                       /** 新建任务与可选初始记录块 */
  updateItem(input: ChecklistUpdateInput): ChecklistItem;                       /** 局部更新任务核心字段 */
  deleteItem(id: string): ChecklistDeleteResult;                                /** 同事务删任务并提升子任务 */
  addBlock(input: ChecklistAddBlockInput): ChecklistBlockResult;                /** 追加任务进展或讨论记录块 */
  updateBlock(input: ChecklistUpdateBlockInput): ChecklistBlockResult;          /** 局部编辑已有任务记录块 */
  deleteBlock(input: ChecklistDeleteBlockInput): ChecklistDeleteBlockResult;    /** 删除指定任务记录块 */
}
