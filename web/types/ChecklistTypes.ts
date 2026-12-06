/**
 * 积木 AI 前端「工作清单 / 工作台」核心强类型契约定义（归位 web/types/）：
 * 1. 与后端 /api/checklist/* 接口严格对齐，覆盖任务条目、进展记录块、筛选状态与全部请求/响应载荷；
 * 2. 供 web/core/ChecklistApi.ts、web/stores/ChecklistStore.ts 与 web/plugins/checklist/* 共用。
 */

/** 工作清单任务状态筛选枚举（未完成 / 全部 / 已完成）。 */
export type ChecklistStatusFilter = 'todo' | 'all' | 'done';

/** 工作清单进展记录块的署名身份角色枚举（人工填写 / AI 追加）。 */
export type ChecklistBlockAuthorRole = 'human' | 'ai';

/** 单条任务下挂载的进展或记录块数据结构。 */
export interface ChecklistBlock {
  /** 记录块全局唯一标识。 */
  readonly id: string;
  /** 记录块内容类型标识（默认 markdown）。 */
  readonly type: string;
  /** 可选记录块小标题（为空时不单独显示标题栏）。 */
  readonly title: string;
  /** 署名作者名称（人工显示名或 AI 机器人名称）。 */
  readonly author: string;
  /** 署名作者角色类型（human 为人工，ai 为智能体）。 */
  readonly authorRole: ChecklistBlockAuthorRole;
  /** 记录块 Markdown 正文内容。 */
  readonly content: string;
  /** 记录块创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 记录块最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** 单条工作清单任务卡片完整数据结构。 */
export interface ChecklistItem {
  /** 任务条目唯一标识。 */
  readonly id: string;
  /** 可选父任务唯一标识（顶层任务为 null）。 */
  readonly parentId: string | null;
  /** 任务简明标题。 */
  readonly title: string;
  /** 任务 Markdown 详细说明正文。 */
  readonly content: string;
  /** 任务标签数组（纯标签词，不含井号前缀）。 */
  readonly tags: readonly string[];
  /** 任务是否已完成勾选状态。 */
  readonly done: boolean;
  /** 列表展示排序权重数值。 */
  readonly sortOrder: number;
  /** 任务下按顺序排列的全部进展记录块。 */
  readonly blocks: readonly ChecklistBlock[];
  /** 任务创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 任务最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** GET ./api/checklist/items 查询入参对象。 */
export interface FetchChecklistItemsInput {
  /** 可选按完成状态过滤（all / todo / done）。 */
  readonly status?: ChecklistStatusFilter;
  /** 可选按单个标签名过滤（不含井号前缀）。 */
  readonly tag?: string;
  /** 可选按关键词模糊过滤。 */
  readonly q?: string;
  /** 是否静默本次前端 HTTP 日志输出。 */
  readonly silent?: boolean;
}

/** GET ./api/checklist/items 返回的任务集合响应。 */
export interface ChecklistItemsResponse {
  /** 接口请求是否成功。 */
  readonly ok: boolean;
  /** 返回任务条目总数量。 */
  readonly count: number;
  /** 规范化后的任务条目只读数组。 */
  readonly items: readonly ChecklistItem[];
}

/** POST ./api/checklist/items 新建任务入参对象。 */
export interface CreateChecklistItemInput {
  /** 新建任务的标题（必填，非空文本）。 */
  readonly title: string;
  /** 可选任务初始 Markdown 正文说明。 */
  readonly content?: string;
  /** 可选初始标签数组（自动去除井号并去重）。 */
  readonly tags?: readonly string[];
  /** 可选初始完成状态（默认 false）。 */
  readonly done?: boolean;
  /** 可选父任务编号（默认顶层任务）。 */
  readonly parentId?: string | null;
  /** 创建后是否保持当前详情面板选中项不跳转（快速添子任务时设为 true）。 */
  readonly preserveSelection?: boolean;
}

/** PATCH ./api/checklist/items/:id 局部更新任务入参对象。 */
export interface UpdateChecklistItemInput {
  /** 目标任务唯一标识。 */
  readonly id: string;
  /** 可选更新后的任务标题。 */
  readonly title?: string;
  /** 可选更新后的 Markdown 正文内容。 */
  readonly content?: string;
  /** 可选全量替换后的标签列表。 */
  readonly tags?: readonly string[];
  /** 可选切换后的完成勾选状态。 */
  readonly done?: boolean;
  /** 可选调整后的父任务编号。 */
  readonly parentId?: string | null;
  /** 可选调整后的排序权重值。 */
  readonly sortOrder?: number;
}

/** DELETE ./api/checklist/items/:id 删除任务响应结果。 */
export interface DeleteChecklistItemResult {
  /** 接口请求是否成功。 */
  readonly ok: boolean;
  /** 目标任务是否已被删除。 */
  readonly deleted: boolean;
  /** 已删除任务的唯一标识。 */
  readonly id: string;
}

/** POST ./api/checklist/items/:id/blocks 追加进展记录块入参对象。 */
export interface CreateChecklistBlockInput {
  /** 所属目标任务的唯一标识。 */
  readonly itemId: string;
  /** 记录块内容类型（默认 markdown）。 */
  readonly type?: string;
  /** 可选记录块小标题。 */
  readonly title?: string;
  /** 署名作者名称。 */
  readonly author?: string;
  /** 署名作者身份角色（前端提交默认 human）。 */
  readonly authorRole?: ChecklistBlockAuthorRole;
  /** 记录块 Markdown 正文内容（必填）。 */
  readonly content: string;
}

/** POST ./api/checklist/items/:id/blocks 追加记录块响应载荷。 */
export interface CreateChecklistBlockResult {
  /** 接口请求是否成功。 */
  readonly ok: boolean;
  /** 追加完成后的最新完整任务对象（若服务端一并返回）。 */
  readonly item: ChecklistItem | undefined;
  /** 新建成功的进展记录块对象。 */
  readonly block: ChecklistBlock;
}

/** PATCH ./api/checklist/items/:id/blocks/:blockId 修改记录块入参对象。 */
export interface UpdateChecklistBlockInput {
  /** 所属目标任务的唯一标识。 */
  readonly itemId: string;
  /** 待修改记录块的唯一标识。 */
  readonly blockId: string;
  /** 可选更新后的记录块小标题。 */
  readonly title?: string;
  /** 可选更新后的记录块 Markdown 正文。 */
  readonly content?: string;
}

/** PATCH ./api/checklist/items/:id/blocks/:blockId 修改记录块响应载荷。 */
export interface UpdateChecklistBlockResult {
  /** 接口请求是否成功。 */
  readonly ok: boolean;
  /** 更新后的完整任务对象（若服务端返回）。 */
  readonly item: ChecklistItem | undefined;
  /** 更新后的单个记录块对象（若服务端返回）。 */
  readonly block: ChecklistBlock | undefined;
}

/** DELETE ./api/checklist/items/:id/blocks/:blockId 删除记录块入参对象。 */
export interface DeleteChecklistBlockInput {
  /** 所属目标任务的唯一标识。 */
  readonly itemId: string;
  /** 待删除记录块的唯一标识。 */
  readonly blockId: string;
}

/** DELETE ./api/checklist/items/:id/blocks/:blockId 删除记录块响应载荷。 */
export interface DeleteChecklistBlockResult {
  /** 接口请求是否成功。 */
  readonly ok: boolean;
  /** 记录块是否确认已删除。 */
  readonly deleted: boolean;
  /** 删除后的最新完整任务对象（若服务端返回）。 */
  readonly item: ChecklistItem | undefined;
  /** 已删除记录块的唯一标识。 */
  readonly blockId: string;
}

/** 左侧标签筛选云单条聚合统计结构。 */
export interface ChecklistTagCountItem {
  /** 归一化后的纯标签名称（不含井号）。 */
  readonly tag: string;
  /** 持有该标签的任务条数。 */
  readonly count: number;
}
