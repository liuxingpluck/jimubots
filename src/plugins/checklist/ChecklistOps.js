// @ts-check
/**
 * 积木 AI 工作清单（Checklist）主任务核心业务操作工具：
 * 1. 核心职责：承接清单元数据查询、任务筛选列表与主任务增删改（含删父升子级同事务）；
 * 2. 协作依赖：通过共享 Drizzle ORM 实例操作 checklist_items / checklist_blocks 表，记录块操作见 BlockOps.js；
 * 3. 核心导出：getChecklistMeta / listChecklistItems / getChecklistItem / createChecklistItem /
 *    updateChecklistItem / deleteChecklistItem 及记录块共享字段规整辅助函数。
 */
import * as crypto from 'node:crypto';
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as checklistSchema from './Schema.js';

/** 记录块随机编号前缀（固定拼接 10 位小写十六进制字符，形如 blk_a1b2c3d4e5）。 */
const BLOCK_ID_PREFIX = 'blk_';

/** 记录块随机编号字节数（5 字节 = 10 位十六进制字符）。 */
const BLOCK_ID_RANDOM_BYTES = 5;

/** 默认记录块展示类型。 */
const DEFAULT_BLOCK_TYPE = 'markdown';

/** 默认记录块作者角色。 */
const DEFAULT_AUTHOR_ROLE = 'human';

/** 允许的记录块作者角色集合。 */
const ALLOWED_AUTHOR_ROLES = new Set(['human', 'ai']);

/** 单批 SQL IN 查询参数个数上限（远离 SQLite 999 参数阈值）。 */
const SQL_IN_BATCH_SIZE = 90;

/**
 * 生成极简记录块唯一编号（格式为 blk_<10hex>）。
 * 调用方：由本文件 createChecklistItem 与 src/plugins/checklist/BlockOps.js 的 addChecklistBlock 调用。
 * @returns {string} 唯一记录块编号字符串。
 */
export function generateBlockId() {
  return `${BLOCK_ID_PREFIX}${crypto.randomBytes(BLOCK_ID_RANDOM_BYTES).toString('hex')}`;
}

/**
 * 规整记录块展示类型（空串或未传回退默认 markdown）。
 * 调用方：由本文件 createChecklistItem 与 src/plugins/checklist/BlockOps.js 的块增改逻辑调用。
 * @param {string | undefined} rawType 原始块类型文本。
 * @returns {string} 规整后的非空块类型文本。
 */
export function resolveBlockType(rawType) {
  if (typeof rawType === 'string' && rawType.trim().length > 0) {
    return rawType.trim();
  }
  return DEFAULT_BLOCK_TYPE;
}

/**
 * 规整记录块作者角色（仅认 ai / human，其余回退 human）。
 * 调用方：由本文件 createChecklistItem 与 src/plugins/checklist/BlockOps.js 的 addChecklistBlock 调用。
 * @param {string | undefined} rawRole 原始作者角色文本。
 * @returns {string} 规整后的角色标识。
 */
export function resolveAuthorRole(rawRole) {
  if (typeof rawRole === 'string') {
    const normalizedRole = rawRole.trim().toLowerCase();                      // 转小写后的作者角色候选
    if (ALLOWED_AUTHOR_ROLES.has(normalizedRole)) {
      return normalizedRole;
    }
  }
  return DEFAULT_AUTHOR_ROLE;
}

/**
 * 规整排序权重数值（非法或未传回退 0，有效有限数字取整）。
 * @param {number | undefined} rawOrder 原始排序权重入参。
 * @returns {number} 整数排序权重。
 */
function resolveSortOrder(rawOrder) {
  if (typeof rawOrder === 'number' && Number.isFinite(rawOrder)) {
    return Math.trunc(rawOrder);
  }
  return 0;
}

/**
 * 查询单个任务下按创建时间升序排列的全部记录块列表。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly itemId: string,
 * }} input Drizzle 实例与目标任务编号。
 * @returns {import('../../types/Types.ts').ChecklistBlock[]} 所属记录块数组。
 */
function loadBlocksForItem(input) {
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema
  const rows = input.db
    .select()
    .from(blockTbl)
    .where(drizzle.eq(blockTbl.itemId, input.itemId))
    .orderBy(drizzle.asc(blockTbl.createdAt), drizzle.asc(blockTbl.id))
    .all();

  /** 转换后的记录块数组 @type {import('../../types/Types.ts').ChecklistBlock[]} */
  const blocks = [];
  for (const row of rows) {
    blocks.push(checklistSchema.rowToBlock(row));
  }
  return blocks;
}

/**
 * 将筛选参数中的 tag 文本拆解为小写归一化标签列表（支持逗号分隔多标签 AND 过滤）。
 * @param {string | undefined} rawTagFilter 原始 tag 查询串。
 * @returns {string[]} 小写去重后的目标筛选标签数组。
 */
function parseTagFilters(rawTagFilter) {
  if (typeof rawTagFilter !== 'string' || rawTagFilter.trim().length === 0) return [];

  /** 小写去重后的筛选标签集合 @type {Set<string>} */
  const uniqueTags = new Set();
  for (const rawPart of rawTagFilter.split(',')) {
    const cleaned = checklistSchema.normalizeSingleTag(rawPart).toLowerCase(); // 剥离前导 # 并转小写
    if (cleaned.length > 0) {
      uniqueTags.add(cleaned);
    }
  }
  return [...uniqueTags];
}

/**
 * 判断单条完整任务是否命中关键词全文模糊筛选（覆盖标题、正文、标签与全部记录块）。
 * @param {{
 *   readonly item: import('../../types/Types.ts').ChecklistItem,
 *   readonly lowerQuery: string,
 * }} input 完整任务对象与已转小写的搜索关键词。
 * @returns {boolean} 命中任一文本字段返回 true。
 */
function matchesKeywordQuery(input) {
  const item = input.item;                                                    // 待匹配的单条任务对象
  const needle = input.lowerQuery;                                            // 已转小写的搜索子串
  if (item.title.toLowerCase().includes(needle)) return true;
  if (item.content.toLowerCase().includes(needle)) return true;

  for (const tag of item.tags) {
    if (tag.toLowerCase().includes(needle)) return true;
  }
  for (const block of item.blocks) {
    if (block.title.toLowerCase().includes(needle)) return true;
    if (block.content.toLowerCase().includes(needle)) return true;
    if (block.author.toLowerCase().includes(needle)) return true;
  }
  return false;
}

/**
 * 查询工作清单轻量元数据快照（任务总数、当前修订号与最近更新时间）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.getMeta 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly revision: number,
 * }} input 共享 Drizzle 实例与服务当前单调递增修订号。
 * @returns {import('../../types/Types.ts').ChecklistMeta} 轻量元数据快照。
 */
export function getChecklistMeta(input) {
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const summaryRow = input.db
    .select({
      count: drizzle.sql`COUNT(*)`,
      maxUpdatedAt: drizzle.sql`COALESCE(MAX(${itemTbl.updatedAt}), 0)`,
    })
    .from(itemTbl)
    .get();

  let count = 0;                                                              // 当前清单任务总条数
  let updatedAt = 0;                                                          // 最新任务更新时间戳
  if (summaryRow !== undefined) {
    const parsedCount = Number(summaryRow.count);                             // 统计出的任务数量数值
    const parsedUpdated = Number(summaryRow.maxUpdatedAt);                    // 聚合出的最新毫秒时间戳
    if (Number.isFinite(parsedCount)) {
      count = parsedCount;
    }
    if (Number.isFinite(parsedUpdated)) {
      updatedAt = parsedUpdated;
    }
  }
  return {
    ok: true,
    count,
    revision: input.revision,
    updatedAt,
  };
}

/**
 * 按可选状态、标签与关键词筛选并列出完整工作清单任务（含关联记录块）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.listItems 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly query?: import('../../types/Types.ts').ChecklistListQuery,
 * }} input 共享 Drizzle 实例与可选筛选条件。
 * @returns {import('../../types/Types.ts').ChecklistListResult} 筛选后的任务总数与完整数组。
 */
export function listChecklistItems(input) {

  //==========================================================
  //  1. 解析 status / tag / q 三个可选筛选条件
  //==========================================================
  let statusFilter = 'all';                                                   // 状态过滤模式（all / todo / done）
  let rawTagFilter = '';                                                      // 原始标签筛选文本
  let rawKeyword = '';                                                        // 原始关键词搜索文本
  if (input.query !== undefined) {
    if (typeof input.query.status === 'string' && input.query.status.trim().length > 0) {
      statusFilter = input.query.status.trim().toLowerCase();
    }
    if (typeof input.query.tag === 'string') {
      rawTagFilter = input.query.tag;
    }
    if (typeof input.query.q === 'string') {
      rawKeyword = input.query.q.trim().toLowerCase();
    }
  }
  const requiredTags = parseTagFilters(rawTagFilter);                         // 必须同时命中的小写标签数组

  //==========================================================
  //  2. 查询主任务并先按状态与标签过滤，再按命中 ID 条件加载关联记录块
  //==========================================================
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema
  const itemRows = input.db
    .select()
    .from(itemTbl)
    .orderBy(
      drizzle.asc(itemTbl.done),
      drizzle.asc(itemTbl.sortOrder),
      drizzle.desc(itemTbl.updatedAt),
      drizzle.desc(itemTbl.id),
    )
    .all();

  /** 通过状态与标签前置筛选的主任务数据库行数组 @type {typeof itemRows} */
  const candidateRows = [];
  for (const itemRow of itemRows) {
    const isDone = itemRow.done === 1;
    if (statusFilter === 'todo' && isDone) {
      continue;
    }
    if (statusFilter === 'done' && !isDone) {
      continue;
    }
    if (requiredTags.length > 0) {
      const rowTags = checklistSchema.parseTagsJson(itemRow.tagsJson);
      const lowerTagSet = new Set(rowTags.map((tag) => tag.toLowerCase()));
      const allTagsHit = requiredTags.every((targetTag) => lowerTagSet.has(targetTag));
      if (!allTagsHit) {
        continue;
      }
    }
    candidateRows.push(itemRow);
  }
  if (candidateRows.length === 0) {
    return { ok: true, count: 0, items: [] };
  }

  /** 按所属任务 ID 聚合的记录块映射表 @type {Map<string, import('../../types/Types.ts').ChecklistBlock[]>} */
  const blocksByItemId = new Map();
  const candidateIds = candidateRows.map((row) => row.id);                    // 命中前置筛选的主任务 ID 集合
  for (let offset = 0; offset < candidateIds.length; offset += SQL_IN_BATCH_SIZE) {
    const batchIds = candidateIds.slice(offset, offset + SQL_IN_BATCH_SIZE);
    const blockRows = input.db
      .select()
      .from(blockTbl)
      .where(drizzle.inArray(blockTbl.itemId, batchIds))
      .orderBy(drizzle.asc(blockTbl.createdAt), drizzle.asc(blockTbl.id))
      .all();
    for (const blockRow of blockRows) {
      let bucket = blocksByItemId.get(blockRow.itemId);                       // 目标任务已收集的记录块数组
      if (bucket === undefined) {
        bucket = [];
        blocksByItemId.set(blockRow.itemId, bucket);
      }
      bucket.push(checklistSchema.rowToBlock(blockRow));
    }
  }

  //==========================================================
  //  3. 组装任务并应用可选关键词过滤后输出最终结果
  //==========================================================
  /** 命中全部筛选条件的完整任务数组 @type {import('../../types/Types.ts').ChecklistItem[]} */
  const matchedItems = [];
  for (const itemRow of candidateRows) {
    const itemBlocks = blocksByItemId.get(itemRow.id);                        // 当前任务关联的记录块列表
    /** 当前任务规整后的记录块列表（缺省为空数组） @type {import('../../types/Types.ts').ChecklistBlock[]} */
    let resolvedBlocks = [];
    if (itemBlocks !== undefined) {
      resolvedBlocks = itemBlocks;
    }
    const item = checklistSchema.rowToItem({ row: itemRow, blocks: resolvedBlocks });
    if (rawKeyword.length > 0 && !matchesKeywordQuery({ item, lowerQuery: rawKeyword })) {
      continue;
    }
    matchedItems.push(item);
  }

  return {
    ok: true,
    count: matchedItems.length,
    items: matchedItems,
  };
}

/**
 * 按任务编号查询单条完整任务（含全部记录块，不存在返回 undefined）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.getItem 及本文件各写操作返回前调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly id: string,
 * }} input 共享 Drizzle 实例与目标任务编号。
 * @returns {import('../../types/Types.ts').ChecklistItem | undefined} 完整任务对象或 undefined。
 */
export function getChecklistItem(input) {
  const cleanId = input.id.trim();                                            // 裁剪首尾空白后的任务编号
  if (cleanId.length === 0) return undefined;

  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const row = input.db.select().from(itemTbl).where(drizzle.eq(itemTbl.id, cleanId)).get();
  if (row === undefined) return undefined;

  const blocks = loadBlocksForItem({ db: input.db, itemId: row.id });         // 任务关联记录块列表
  return checklistSchema.rowToItem({ row, blocks });
}

/**
 * 新建工作清单任务（自动生成 20 位毫秒有序 ID，支持附带初始记录块同事务落库）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.createItem 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').ChecklistCreateInput,
 * }} params 共享 Drizzle 实例与新建任务单对象入参。
 * @returns {import('../../types/Types.ts').ChecklistItem} 已落库的完整新建任务对象。
 */
export function createChecklistItem(params) {

  //==========================================================
  //  1. 校验必填标题、父任务引用并归一化标签与默认字段
  //==========================================================
  const payload = params.input;                                               // 新建任务入参对象
  const cleanTitle = payload.title.trim();                                    // 裁剪空白后的任务标题
  if (cleanTitle.length === 0) {
    throw new Error('任务标题不能为空');
  }

  let cleanParentId = '';                                                     // 归一化后的父任务编号
  if (typeof payload.parentId === 'string') {
    cleanParentId = payload.parentId.trim();
  }
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  if (cleanParentId.length > 0) {
    const parentRow = params.db.select().from(itemTbl).where(drizzle.eq(itemTbl.id, cleanParentId)).get();
    if (parentRow === undefined) {
      throw new Error(`父任务不存在：${cleanParentId}`);
    }
  }

  let contentText = '';                                                       // 任务正文说明
  if (typeof payload.content === 'string') {
    contentText = payload.content;
  }
  const normalizedTags = checklistSchema.normalizeTags(payload.tags);         // 归一化标签数组
  let doneFlag = 0;                                                           // 整数完成标志位（0 / 1）
  if (payload.done === true) {
    doneFlag = 1;
  }
  const sortOrder = resolveSortOrder(payload.sortOrder);                      // 排序权重整数

  //==========================================================
  //  2. 生成 20 位有序编号并同事务写入主任务与可选初始记录块
  //==========================================================
  const nowMs = Date.now();                                                   // 创建与更新统一毫秒时间戳
  const itemId = recordUtils.generateId20();                                  // 20 位毫秒有序唯一任务 ID
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema

  params.db.transaction((tx) => {
    tx.insert(itemTbl).values({
      id: itemId,
      parentId: cleanParentId,
      title: cleanTitle,
      content: contentText,
      tagsJson: JSON.stringify(normalizedTags),
      done: doneFlag,
      sortOrder,
      createdAt: nowMs,
      updatedAt: nowMs,
    }).run();

    if (payload.blocks !== undefined) {
      for (const seedBlock of payload.blocks) {
        let blockTitle = '';                                                  // 初始记录块标题
        if (typeof seedBlock.title === 'string') {
          blockTitle = seedBlock.title.trim();
        }
        let blockAuthor = '';                                                 // 初始记录块作者
        if (typeof seedBlock.author === 'string') {
          blockAuthor = seedBlock.author.trim();
        }
        tx.insert(blockTbl).values({
          id: generateBlockId(),
          itemId,
          type: resolveBlockType(seedBlock.type),
          title: blockTitle,
          author: blockAuthor,
          authorRole: resolveAuthorRole(seedBlock.authorRole),
          content: seedBlock.content,
          createdAt: nowMs,
          updatedAt: nowMs,
        }).run();
      }
    }
  });

  //==========================================================
  //  3. 回读并返回包含全部记录块的完整新建任务对象
  //==========================================================
  const createdItem = getChecklistItem({ db: params.db, id: itemId });        // 刚落库的完整任务对象
  if (createdItem === undefined) {
    throw new Error('新建任务落库后回读失败');
  }
  return createdItem;
}

/**
 * 局部更新已有工作清单任务的标题、正文、标签、完成状态、父级或排序权重。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.updateItem 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').ChecklistUpdateInput,
 * }} params 共享 Drizzle 实例与局部更新入参对象。
 * @returns {import('../../types/Types.ts').ChecklistItem} 更新后的完整任务对象。
 */
export function updateChecklistItem(params) {

  //==========================================================
  //  1. 定位目标任务并校验待修改字段的合法性
  //==========================================================
  const payload = params.input;                                               // 局部更新入参对象
  const cleanId = payload.id.trim();                                          // 目标任务编号
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const existingRow = params.db.select().from(itemTbl).where(drizzle.eq(itemTbl.id, cleanId)).get();
  if (existingRow === undefined) {
    throw new Error(`任务不存在：${cleanId}`);
  }

  let nextTitle = existingRow.title;                                          // 更新后的任务标题
  if (payload.title !== undefined) {
    const trimmedTitle = payload.title.trim();                                // 去除首尾空白的新标题
    if (trimmedTitle.length === 0) {
      throw new Error('任务标题不能为空');
    }
    nextTitle = trimmedTitle;
  }

  let nextContent = existingRow.content;                                      // 更新后的任务正文
  if (payload.content !== undefined) {
    nextContent = payload.content;
  }

  let nextTagsJson = existingRow.tagsJson;                                    // 更新后的标签 JSON 字符串
  if (payload.tags !== undefined) {
    nextTagsJson = JSON.stringify(checklistSchema.normalizeTags(payload.tags));
  }

  let nextDone = existingRow.done;                                            // 更新后的完成标志位
  if (payload.done !== undefined) {
    nextDone = 0;
    if (payload.done === true) {
      nextDone = 1;
    }
  }

  let nextParentId = existingRow.parentId;                                    // 更新后的父任务编号
  if (payload.parentId !== undefined) {
    const trimmedParentId = payload.parentId.trim();                          // 去除首尾空白的新父任务 ID
    if (trimmedParentId === existingRow.id) {
      throw new Error('不能将任务设为自身的父任务');
    }
    if (trimmedParentId.length > 0) {
      const parentRow = params.db.select().from(itemTbl).where(drizzle.eq(itemTbl.id, trimmedParentId)).get();
      if (parentRow === undefined) {
        throw new Error(`父任务不存在：${trimmedParentId}`);
      }
    }
    nextParentId = trimmedParentId;
  }

  let nextSortOrder = existingRow.sortOrder;                                  // 更新后的排序权重
  if (payload.sortOrder !== undefined) {
    nextSortOrder = resolveSortOrder(payload.sortOrder);
  }

  //==========================================================
  //  2. 原地写回更新字段与最新时间戳并回读完整任务
  //==========================================================
  const nowMs = Date.now();                                                   // 本次更新毫秒时间戳
  params.db
    .update(itemTbl)
    .set({
      title: nextTitle,
      content: nextContent,
      tagsJson: nextTagsJson,
      done: nextDone,
      parentId: nextParentId,
      sortOrder: nextSortOrder,
      updatedAt: nowMs,
    })
    .where(drizzle.eq(itemTbl.id, existingRow.id))
    .run();

  const updatedItem = getChecklistItem({ db: params.db, id: existingRow.id }); // 更新后的完整任务对象
  if (updatedItem === undefined) {
    throw new Error('更新任务后回读失败');
  }
  return updatedItem;
}

/**
 * 同事务删除指定任务：自动将其直接子任务的 parent_id 提升至被删项父级，并清理其全部记录块。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.deleteItem 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly id: string,
 * }} params 共享 Drizzle 实例与待删除任务编号。
 * @returns {import('../../types/Types.ts').ChecklistDeleteResult} 删除确认结果。
 */
export function deleteChecklistItem(params) {
  const cleanId = params.id.trim();                                           // 裁剪后的待删任务编号
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema
  const nowMs = Date.now();                                                   // 子任务升父级刷新时间戳

  //==========================================================
  //  1. 开启 SQLite 单事务：校验存在、升子任务父级、清块删主项
  //==========================================================
  params.db.transaction((tx) => {
    const targetRow = tx.select().from(itemTbl).where(drizzle.eq(itemTbl.id, cleanId)).get();
    if (targetRow === undefined) {
      throw new Error(`任务不存在：${cleanId}`);
    }

    // 将全部直接子任务的 parent_id 提升到被删项原本的父级（原根任务时子任务升为根任务）。
    tx.update(itemTbl)
      .set({ parentId: targetRow.parentId, updatedAt: nowMs })
      .where(drizzle.eq(itemTbl.parentId, targetRow.id))
      .run();

    // 删除该任务下挂的全部记录块后再删除主任务行。
    tx.delete(blockTbl).where(drizzle.eq(blockTbl.itemId, targetRow.id)).run();
    tx.delete(itemTbl).where(drizzle.eq(itemTbl.id, targetRow.id)).run();
  });

  return {
    deleted: true,
    id: cleanId,
  };
}
