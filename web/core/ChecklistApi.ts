/**
 * 积木 AI 前端「工作清单 / 工作台」HTTP 接口客户端：
 * 1. 完整封装 /api/checklist/* 全部 7 条核心路由（全单对象传参），复用 FormatUtils 统一清洗标签；
 * 2. 调用方：web/stores/ChecklistStore.ts。
 */
import type * as checklistTypes from '../types/ChecklistTypes.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as httpBase from './HttpBase.ts';

/**
 * 将后端返回的未知进展记录块对象规范化为强类型 ChecklistBlock（内部辅助）。
 * @param input 原始记录块未知对象。
 * @returns 结构完整的 ChecklistBlock 对象。
 */
function normalizeChecklistBlock(input: {
  /** 服务端返回的原始记录块未知值。 */
  readonly raw: unknown;
}): checklistTypes.ChecklistBlock {

  //==========================================================
  //  1. 解析安全字典并规整记录块标识、类型与作者信息
  //==========================================================
  /** 安全转换后的原始键值记录。 */
  let rec: Record<string, unknown> = {};
  if (input.raw !== null && typeof input.raw === 'object') {
    rec = input.raw as Record<string, unknown>;
  }

  /** 记录块唯一标识。 */
  let id = '';
  if (typeof rec.id === 'string') {
    id = rec.id;
  }

  /** 记录块内容类型。 */
  let type = 'markdown';
  if (typeof rec.type === 'string' && rec.type.trim().length > 0) {
    type = rec.type.trim();
  }

  /** 记录块小标题。 */
  let title = '';
  if (typeof rec.title === 'string') {
    title = rec.title;
  }

  /** 署名作者名称。 */
  let author = '成员';
  if (typeof rec.author === 'string' && rec.author.trim().length > 0) {
    author = rec.author.trim();
  }

  /** 署名角色类型（默认归类为人工）。 */
  let authorRole: checklistTypes.ChecklistBlockAuthorRole = 'human';
  if (rec.authorRole === 'ai') {
    authorRole = 'ai';
  }

  //==========================================================
  //  2. 提取 Markdown 正文与创建/更新时间戳
  //==========================================================
  /** 记录块正文文本。 */
  let content = '';
  if (typeof rec.content === 'string') {
    content = rec.content;
  }

  /** 创建毫秒时间戳。 */
  let createdAt = 0;
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
    createdAt = rec.createdAt;
  }

  /** 最近更新毫秒时间戳。 */
  let updatedAt = createdAt;
  if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)) {
    updatedAt = rec.updatedAt;
  }

  return { id, type, title, author, authorRole, content, createdAt, updatedAt };
}

/**
 * 将后端返回的未知任务对象规范化为强类型 ChecklistItem（内部辅助）。
 * @param input 原始任务未知对象。
 * @returns 结构完整的 ChecklistItem 对象。
 */
function normalizeChecklistItem(input: {
  /** 服务端返回的原始任务未知值。 */
  readonly raw: unknown;
}): checklistTypes.ChecklistItem {

  //==========================================================
  //  1. 规整任务基础标识、父子关联与文本字段
  //==========================================================
  /** 安全转换后的原始任务记录。 */
  let rec: Record<string, unknown> = {};
  if (input.raw !== null && typeof input.raw === 'object') {
    rec = input.raw as Record<string, unknown>;
  }

  /** 任务唯一标识。 */
  let id = '';
  if (typeof rec.id === 'string') {
    id = rec.id;
  }

  /** 可选父任务标识。 */
  let parentId: string | null = null;
  if (typeof rec.parentId === 'string' && rec.parentId.trim().length > 0) {
    parentId = rec.parentId.trim();
  }

  /** 任务标题。 */
  let title = '';
  if (typeof rec.title === 'string') {
    title = rec.title;
  }

  /** 任务 Markdown 正文。 */
  let content = '';
  if (typeof rec.content === 'string') {
    content = rec.content;
  }

  //==========================================================
  //  2. 提取排序时间字段并递归规整进展记录块数组
  //==========================================================
  /** 任务排序权重。 */
  let sortOrder = 0;
  if (typeof rec.sortOrder === 'number' && Number.isFinite(rec.sortOrder)) {
    sortOrder = rec.sortOrder;
  }

  /** 任务创建时间。 */
  let createdAt = 0;
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
    createdAt = rec.createdAt;
  }

  /** 任务更新时间。 */
  let updatedAt = createdAt;
  if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)) {
    updatedAt = rec.updatedAt;
  }

  /** 规整后的任务进展记录块数组。 */
  const blocks: checklistTypes.ChecklistBlock[] = [];
  if (Array.isArray(rec.blocks)) {
    for (const rawBlock of rec.blocks) {
      blocks.push(normalizeChecklistBlock({ raw: rawBlock }));
    }
  }

  return {
    id,
    parentId,
    title,
    content,
    tags: formatUtils.normalizeTagList({ raw: rec.tags }),
    done: rec.done === true,
    sortOrder,
    blocks,
    createdAt,
    updatedAt,
  };
}

/**
 * 拉取工作清单任务列表（GET ./api/checklist/items）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 可选状态过滤、标签过滤、关键词与静默开关。
 * @returns 规整后的任务列表响应对象。
 */
export async function fetchChecklistItems(
  input?: checklistTypes.FetchChecklistItemsInput,
): Promise<checklistTypes.ChecklistItemsResponse> {

  //==========================================================
  //  1. 拼接可选状态、标签与关键词查询参数
  //==========================================================
  const params = new URLSearchParams();
  if (input !== undefined && input.status !== undefined) {
    params.set('status', input.status);
  }
  if (input !== undefined && input.tag !== undefined && input.tag.trim().length > 0) {
    params.set('tag', formatUtils.normalizeTagText({ raw: input.tag }));
  }
  if (input !== undefined && input.q !== undefined && input.q.trim().length > 0) {
    params.set('q', input.q.trim());
  }

  /** 最终请求路径（带或不带查询串）。 */
  let requestPath = './api/checklist/items';
  const queryString = params.toString();
  if (queryString.length > 0) {
    requestPath = `./api/checklist/items?${queryString}`;
  }

  //==========================================================
  //  2. 发起 HTTP 请求并规整返回的任务列表数据
  //==========================================================
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly count?: number;
    readonly items?: readonly unknown[];
  }>({
    path: requestPath,
    reason: '拉取工作清单全部任务条目与进展记录',
    silent: input !== undefined && input.silent === true,
  });

  /** 规范化后的任务数组。 */
  const items: checklistTypes.ChecklistItem[] = [];
  if (Array.isArray(res.items)) {
    for (const rawItem of res.items) {
      const normalized = normalizeChecklistItem({ raw: rawItem });
      if (normalized.id.length > 0) {
        items.push(normalized);
      }
    }
  }

  return {
    ok: res.ok === true,
    count: items.length,
    items,
  };
}

/**
 * 创建一条新的工作清单任务（POST ./api/checklist/items）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 任务标题、可选正文、标签列表、完成状态与父任务 ID。
 * @returns 创建成功后的最新任务对象。
 */
export async function createChecklistItem(
  input: checklistTypes.CreateChecklistItemInput,
): Promise<checklistTypes.ChecklistItem> {

  //==========================================================
  //  1. 组装创建请求体并清洗标签列表
  //==========================================================
  const body: Record<string, unknown> = {
    title: input.title.trim(),
  };
  if (input.content !== undefined) {
    body.content = input.content;
  }
  if (input.tags !== undefined) {
    body.tags = formatUtils.normalizeTagList({ raw: input.tags });
  }
  if (input.done !== undefined) {
    body.done = input.done;
  }
  if (input.parentId !== undefined) {
    body.parentId = input.parentId;
  }

  //==========================================================
  //  2. 提交创建请求并规整服务端返回的新任务
  //==========================================================
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly item?: unknown }>({
    path: './api/checklist/items',
    method: 'POST',
    body,
    reason: '新建工作清单任务条目',
  });
  return normalizeChecklistItem({ raw: res.item });
}

/**
 * 局部更新单条工作清单任务字段（PATCH ./api/checklist/items/:id）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 目标任务 ID 与待更新的局部字段补丁。
 * @returns 更新完成后的最新任务对象。
 */
export async function updateChecklistItem(
  input: checklistTypes.UpdateChecklistItemInput,
): Promise<checklistTypes.ChecklistItem> {

  //==========================================================
  //  1. 按需拼装待更新字段，避免误覆盖未修改属性
  //==========================================================
  const safeId = encodeURIComponent(input.id.trim());
  const body: Record<string, unknown> = {};
  if (input.title !== undefined) {
    body.title = input.title.trim();
  }
  if (input.content !== undefined) {
    body.content = input.content;
  }
  if (input.tags !== undefined) {
    body.tags = formatUtils.normalizeTagList({ raw: input.tags });
  }
  if (input.done !== undefined) {
    body.done = input.done;
  }
  if (input.parentId !== undefined) {
    body.parentId = input.parentId;
  }
  if (input.sortOrder !== undefined) {
    body.sortOrder = input.sortOrder;
  }

  //==========================================================
  //  2. 发起局部更新请求并规整返回结果
  //==========================================================
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly item?: unknown }>({
    path: `./api/checklist/items/${safeId}`,
    method: 'PATCH',
    body,
    reason: `更新任务条目 ${input.id}`,
  });
  return normalizeChecklistItem({ raw: res.item });
}

/**
 * 删除指定工作清单任务及其下属记录块（DELETE ./api/checklist/items/:id）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 目标任务唯一标识。
 * @returns 删除确认响应对象。
 */
export async function deleteChecklistItem(input: {
  /** 待删除任务的唯一标识。 */
  readonly id: string;
}): Promise<checklistTypes.DeleteChecklistItemResult> {
  const safeId = encodeURIComponent(input.id.trim());
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly deleted?: boolean;
    readonly id?: string;
  }>({
    path: `./api/checklist/items/${safeId}`,
    method: 'DELETE',
    reason: `删除工作清单任务 ${input.id}`,
  });

  /** 已删除的任务标识。 */
  let deletedId = input.id.trim();
  if (typeof res.id === 'string' && res.id.trim().length > 0) {
    deletedId = res.id.trim();
  }

  return {
    ok: res.ok === true,
    deleted: res.deleted !== false,
    id: deletedId,
  };
}

/**
 * 为指定任务追加一条进展记录块（POST ./api/checklist/items/:id/blocks）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 任务 ID、记录块类型、可选标题、署名信息与 Markdown 正文。
 * @returns 新增记录块及可选同步返回的完整任务对象。
 */
export async function createChecklistBlock(
  input: checklistTypes.CreateChecklistBlockInput,
): Promise<checklistTypes.CreateChecklistBlockResult> {
  const safeItemId = encodeURIComponent(input.itemId.trim());
  const body: Record<string, unknown> = {
    type: 'markdown',
    authorRole: 'human',
    content: input.content,
  };
  if (input.type !== undefined && input.type.trim().length > 0) {
    body.type = input.type.trim();
  }
  if (input.title !== undefined && input.title.trim().length > 0) {
    body.title = input.title.trim();
  }
  if (input.author !== undefined && input.author.trim().length > 0) {
    body.author = input.author.trim();
  }
  if (input.authorRole !== undefined) {
    body.authorRole = input.authorRole;
  }

  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly item?: unknown;
    readonly block?: unknown;
  }>({
    path: `./api/checklist/items/${safeItemId}/blocks`,
    method: 'POST',
    body,
    reason: `为任务 ${input.itemId} 追加进展记录块`,
  });

  /** 可选同步返回的完整任务对象。 */
  let item: checklistTypes.ChecklistItem | undefined;
  if (res.item !== undefined && res.item !== null) {
    item = normalizeChecklistItem({ raw: res.item });
  }

  return {
    ok: res.ok === true,
    item,
    block: normalizeChecklistBlock({ raw: res.block }),
  };
}

/**
 * 修改指定任务下的单条进展记录块（PATCH ./api/checklist/items/:id/blocks/:blockId）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 任务 ID、记录块 ID 与更新后的标题或正文。
 * @returns 更新后的任务对象或单条记录块对象。
 */
export async function updateChecklistBlock(
  input: checklistTypes.UpdateChecklistBlockInput,
): Promise<checklistTypes.UpdateChecklistBlockResult> {
  const safeItemId = encodeURIComponent(input.itemId.trim());
  const safeBlockId = encodeURIComponent(input.blockId.trim());
  const body: Record<string, unknown> = {};
  if (input.title !== undefined) {
    body.title = input.title.trim();
  }
  if (input.content !== undefined) {
    body.content = input.content;
  }

  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly item?: unknown;
    readonly block?: unknown;
  }>({
    path: `./api/checklist/items/${safeItemId}/blocks/${safeBlockId}`,
    method: 'PATCH',
    body,
    reason: `更新任务 ${input.itemId} 的进展记录块 ${input.blockId}`,
  });

  /** 可选返回的最新完整任务对象。 */
  let item: checklistTypes.ChecklistItem | undefined;
  if (res.item !== undefined && res.item !== null) {
    item = normalizeChecklistItem({ raw: res.item });
  }

  /** 可选返回的最新单条记录块对象。 */
  let block: checklistTypes.ChecklistBlock | undefined;
  if (res.block !== undefined && res.block !== null) {
    block = normalizeChecklistBlock({ raw: res.block });
  }

  return {
    ok: res.ok === true,
    item,
    block,
  };
}

/**
 * 删除指定任务下的单条进展记录块（DELETE ./api/checklist/items/:id/blocks/:blockId）。
 * 调用方：web/stores/ChecklistStore.ts。
 * @param input 任务 ID 与待删除记录块 ID。
 * @returns 删除确认与可选同步返回的最新完整任务对象。
 */
export async function deleteChecklistBlock(
  input: checklistTypes.DeleteChecklistBlockInput,
): Promise<checklistTypes.DeleteChecklistBlockResult> {
  const safeItemId = encodeURIComponent(input.itemId.trim());
  const safeBlockId = encodeURIComponent(input.blockId.trim());
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly deleted?: boolean;
    readonly item?: unknown;
  }>({
    path: `./api/checklist/items/${safeItemId}/blocks/${safeBlockId}`,
    method: 'DELETE',
    reason: `删除任务 ${input.itemId} 的进展记录块 ${input.blockId}`,
  });

  /** 可选返回的最新完整任务对象。 */
  let item: checklistTypes.ChecklistItem | undefined;
  if (res.item !== undefined && res.item !== null) {
    item = normalizeChecklistItem({ raw: res.item });
  }

  return {
    ok: res.ok === true,
    deleted: res.deleted !== false,
    item,
    blockId: input.blockId.trim(),
  };
}
