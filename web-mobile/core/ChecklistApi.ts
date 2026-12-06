/**
 * 积木 AI 独立手机端「工作清单」HTTP 接口客户端：
 * 1. 全部请求强制走根相对路径 /api/checklist/*；
 * 2. 调用方：web-mobile/stores/ChecklistStore.ts。
 */
import type * as checklistTypes from '../types/ChecklistTypes.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as httpBase from './HttpBase.ts';

/**
 * 将后端返回的未知进展记录块对象规范化为强类型 ChecklistBlock。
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
  let rec: Record<string, unknown> = {};
  if (input.raw !== null && typeof input.raw === 'object') {
    rec = input.raw as Record<string, unknown>;
  }

  let id = '';
  if (typeof rec.id === 'string') {
    id = rec.id;
  }

  let type = 'markdown';
  if (typeof rec.type === 'string' && rec.type.trim().length > 0) {
    type = rec.type.trim();
  }

  let title = '';
  if (typeof rec.title === 'string') {
    title = rec.title;
  }

  let author = '成员';
  if (typeof rec.author === 'string' && rec.author.trim().length > 0) {
    author = rec.author.trim();
  }

  let authorRole: checklistTypes.ChecklistBlockAuthorRole = 'human';
  if (rec.authorRole === 'ai') {
    authorRole = 'ai';
  }

  //==========================================================
  //  2. 提取 Markdown 正文与创建/更新时间戳
  //==========================================================
  let content = '';
  if (typeof rec.content === 'string') {
    content = rec.content;
  }

  let createdAt = 0;
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
    createdAt = rec.createdAt;
  }

  let updatedAt = createdAt;
  if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)) {
    updatedAt = rec.updatedAt;
  }

  return { id, type, title, author, authorRole, content, createdAt, updatedAt };
}

/**
 * 将后端返回的未知任务对象规范化为强类型 ChecklistItem。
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
  let rec: Record<string, unknown> = {};
  if (input.raw !== null && typeof input.raw === 'object') {
    rec = input.raw as Record<string, unknown>;
  }

  let id = '';
  if (typeof rec.id === 'string') {
    id = rec.id;
  }

  let parentId: string | null = null;
  if (typeof rec.parentId === 'string' && rec.parentId.trim().length > 0) {
    parentId = rec.parentId.trim();
  }

  let title = '';
  if (typeof rec.title === 'string') {
    title = rec.title;
  }

  let content = '';
  if (typeof rec.content === 'string') {
    content = rec.content;
  }

  //==========================================================
  //  2. 提取排序时间字段并递归规整进展记录块数组
  //==========================================================
  let sortOrder = 0;
  if (typeof rec.sortOrder === 'number' && Number.isFinite(rec.sortOrder)) {
    sortOrder = rec.sortOrder;
  }

  let createdAt = 0;
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
    createdAt = rec.createdAt;
  }

  let updatedAt = createdAt;
  if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)) {
    updatedAt = rec.updatedAt;
  }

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
 * 拉取工作清单任务列表（GET /api/checklist/items）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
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

  let requestPath = '/api/checklist/items';
  const queryString = params.toString();
  if (queryString.length > 0) {
    requestPath = `/api/checklist/items?${queryString}`;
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
 * 创建一条新的工作清单任务（POST /api/checklist/items）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
 * @param input 任务标题、可选正文、标签列表、完成状态与父任务 ID。
 * @returns 创建成功后的最新任务对象。
 */
export async function createChecklistItem(
  input: checklistTypes.CreateChecklistItemInput,
): Promise<checklistTypes.ChecklistItem> {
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

  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly item?: unknown }>({
    path: '/api/checklist/items',
    method: 'POST',
    body,
    reason: '新建工作清单任务条目',
  });
  return normalizeChecklistItem({ raw: res.item });
}

/**
 * 局部更新单条工作清单任务字段（PATCH /api/checklist/items/:id）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
 * @param input 目标任务 ID 与待更新的局部字段补丁。
 * @returns 更新完成后的最新任务对象。
 */
export async function updateChecklistItem(
  input: checklistTypes.UpdateChecklistItemInput,
): Promise<checklistTypes.ChecklistItem> {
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

  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly item?: unknown }>({
    path: `/api/checklist/items/${safeId}`,
    method: 'PATCH',
    body,
    reason: `更新任务条目 ${input.id}`,
  });
  return normalizeChecklistItem({ raw: res.item });
}

/**
 * 删除指定工作清单任务及其下属记录块（DELETE /api/checklist/items/:id）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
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
    path: `/api/checklist/items/${safeId}`,
    method: 'DELETE',
    reason: `删除工作清单任务 ${input.id}`,
  });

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
 * 为指定任务追加一条进展记录块（POST /api/checklist/items/:id/blocks）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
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
    path: `/api/checklist/items/${safeItemId}/blocks`,
    method: 'POST',
    body,
    reason: `为任务 ${input.itemId} 追加进展记录块`,
  });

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
 * 修改指定任务下的单条进展记录块（PATCH /api/checklist/items/:id/blocks/:blockId）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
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
    path: `/api/checklist/items/${safeItemId}/blocks/${safeBlockId}`,
    method: 'PATCH',
    body,
    reason: `更新任务 ${input.itemId} 的进展记录块 ${input.blockId}`,
  });

  let item: checklistTypes.ChecklistItem | undefined;
  if (res.item !== undefined && res.item !== null) {
    item = normalizeChecklistItem({ raw: res.item });
  }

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
 * 删除指定任务下的单条进展记录块（DELETE /api/checklist/items/:id/blocks/:blockId）。
 * 调用方：web-mobile/stores/ChecklistStore.ts。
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
    path: `/api/checklist/items/${safeItemId}/blocks/${safeBlockId}`,
    method: 'DELETE',
    reason: `删除任务 ${input.itemId} 的进展记录块 ${input.blockId}`,
  });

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
