// @ts-check
/**
 * 积木 AI 工作清单（Checklist）SQLite 表结构定义与行映射工具：
 * 1. 核心职责：定义 checklist_items 与 checklist_blocks 两张极简表的 Drizzle Schema、建表 DDL 与索引；
 * 2. 数据规整：提供标签归一化（去前导 #、去重、去空）及数据库行到对外契约对象的无损转换；
 * 3. 核心导出：checklistItemsTable / checklistBlocksTable / ensureChecklistSchema / normalizeTags / rowToItem 等。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';

/** 工作清单主任务表 Drizzle Schema（主键为 20 位毫秒有序数字编号）。 */
export const checklistItemsTable = sqliteCore.sqliteTable('checklist_items', {
  id: sqliteCore.text('id').primaryKey(),                          /** 任务 20 位毫秒有序唯一编号 */
  parentId: sqliteCore.text('parent_id').notNull().default(''),    /** 父任务编号（根任务为空串） */
  title: sqliteCore.text('title').notNull(),                       /** 任务标题 */
  content: sqliteCore.text('content').notNull().default(''),       /** 任务 Markdown 正文内容 */
  tagsJson: sqliteCore.text('tags_json').notNull().default('[]'),  /** 归一化标签数组 JSON 字符串 */
  done: sqliteCore.integer('done').notNull().default(0),           /** 完成标记（0 未完成 / 1 已完成） */
  sortOrder: sqliteCore.integer('sort_order').notNull().default(0),/** 手动排序权重（越小越靠前） */
  createdAt: sqliteCore.integer('created_at').notNull(),           /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),           /** 最近更新毫秒时间戳 */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),    /** 预留扩展字段 JSON */
});

/** 工作清单任务记录块表 Drizzle Schema（主键为 blk_<10hex> 唯一编号）。 */
export const checklistBlocksTable = sqliteCore.sqliteTable('checklist_blocks', {
  id: sqliteCore.text('id').primaryKey(),                             /** 记录块唯一编号（blk_<10hex>） */
  itemId: sqliteCore.text('item_id').notNull(),                       /** 所属任务编号 */
  type: sqliteCore.text('type').notNull().default('markdown'),        /** 记录块展示类型（默认 markdown） */
  title: sqliteCore.text('title').notNull().default(''),              /** 记录块可选标题 */
  author: sqliteCore.text('author').notNull().default(''),            /** 记录块署名作者 */
  authorRole: sqliteCore.text('author_role').notNull().default('human'), /** 作者角色（human / ai） */
  content: sqliteCore.text('content').notNull().default(''),          /** 记录块正文内容 */
  createdAt: sqliteCore.integer('created_at').notNull(),              /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),              /** 最近更新毫秒时间戳 */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),       /** 预留扩展字段 JSON */
});

/** checklist_items 表幂等建表 DDL（每列换行对齐中文注释，预留 ext_json 扩展列）。 */
export const CHECKLIST_ITEMS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS checklist_items (
  id          TEXT    PRIMARY KEY,                    -- 任务 20 位毫秒有序唯一编号
  parent_id   TEXT    NOT NULL DEFAULT '',            -- 父任务编号（顶层根任务为空串）
  title       TEXT    NOT NULL,                       -- 任务标题
  content     TEXT    NOT NULL DEFAULT '',            -- 任务 Markdown 正文说明
  tags_json   TEXT    NOT NULL DEFAULT '[]',          -- 归一化后的标签字符串数组 JSON（不含前导 #）
  done        INTEGER NOT NULL DEFAULT 0,             -- 完成状态（0 未完成 / 1 已完成）
  sort_order  INTEGER NOT NULL DEFAULT 0,             -- 手动排序权重（数值越小越靠前）
  created_at  INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at  INTEGER NOT NULL,                       -- 最近更新毫秒时间戳
  ext_json    TEXT    NOT NULL DEFAULT '{}'           -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
);`.trim();

/** checklist_items 表查询加速索引 DDL 列表。 */
export const CHECKLIST_ITEMS_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_checklist_items_done_updated ON checklist_items (done, updated_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items (parent_id);',
];

/** checklist_blocks 表幂等建表 DDL（每列换行对齐中文注释，预留 ext_json 扩展列）。 */
export const CHECKLIST_BLOCKS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS checklist_blocks (
  id           TEXT    PRIMARY KEY,                   -- 记录块唯一编号（格式为 blk_<10hex>）
  item_id      TEXT    NOT NULL,                      -- 所属任务编号（关联 checklist_items.id）
  type         TEXT    NOT NULL DEFAULT 'markdown',   -- 记录块展示类型（默认 markdown）
  title        TEXT    NOT NULL DEFAULT '',           -- 记录块可选标题
  author       TEXT    NOT NULL DEFAULT '',           -- 记录块署名作者（人名或 AI 名称）
  author_role  TEXT    NOT NULL DEFAULT 'human',      -- 作者角色（human / ai）
  content      TEXT    NOT NULL DEFAULT '',           -- 记录块正文内容
  created_at   INTEGER NOT NULL,                      -- 创建毫秒时间戳
  updated_at   INTEGER NOT NULL,                      -- 最近更新毫秒时间戳
  ext_json     TEXT    NOT NULL DEFAULT '{}'          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
);`.trim();

/** checklist_blocks 表按所属任务与时间升序查询的复合索引 DDL 列表。 */
export const CHECKLIST_BLOCKS_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_checklist_blocks_item_created ON checklist_blocks (item_id, created_at ASC);',
];

/**
 * 幂等注册工作清单两张核心数据表与全部查询索引。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.constructor 在插件初始化阶段调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 * @returns {void} 无返回值。
 */
export function ensureChecklistSchema(input) {

  //==========================================================
  //  1. 登记工作清单主任务表（checklist_items）与状态/父级索引
  //==========================================================
  input.bus.CallFn({
    from: 'checklist',
    plugin: 'store',
    fn: 'registerTable',
    args: [
      {
        plugin: 'checklist',
        name: 'checklist_items',
        createSql: CHECKLIST_ITEMS_CREATE_SQL,
        indexes: CHECKLIST_ITEMS_INDEXES_SQL,
      },
    ],
    reason: '初始化：注册工作清单主任务表 checklist_items 及其索引',
  });

  //==========================================================
  //  2. 登记工作清单记录块表（checklist_blocks）与任务块索引
  //==========================================================
  input.bus.CallFn({
    from: 'checklist',
    plugin: 'store',
    fn: 'registerTable',
    args: [
      {
        plugin: 'checklist',
        name: 'checklist_blocks',
        createSql: CHECKLIST_BLOCKS_CREATE_SQL,
        indexes: CHECKLIST_BLOCKS_INDEXES_SQL,
      },
    ],
    reason: '初始化：注册工作清单记录块表 checklist_blocks 及其索引',
  });
}

/**
 * 归一化单个标签字符串：去除首尾空白与全部前导 # 字符。
 * 调用方：由本文件 normalizeTags 及 src/plugins/checklist/ChecklistOps.js 标签筛选逻辑调用。
 * @param {unknown} rawTag 待归一化的原始标签值。
 * @returns {string} 去除前导 # 与首尾空白后的标签文本（无效或空串返回 ''）。
 */
export function normalizeSingleTag(rawTag) {
  if (typeof rawTag !== 'string') return '';

  return rawTag.trim().replace(/^#+/u, '').trim();
}

/**
 * 归一化标签数组：去前导 #、去首尾空白、去空项并按大小写不敏感规则去重保序。
 * 调用方：由 src/plugins/checklist/ChecklistOps.js（创建与更新任务）及本文件 parseTagsJson 调用。
 * @param {unknown} rawTags 原始标签数组或未知输入值。
 * @returns {string[]} 清洗并去重保序后的标签字符串数组。
 */
export function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];

  /** 已收录的小写标签去重集合 @type {Set<string>} */
  const seenLower = new Set();
  /** 清洗去重后的结果标签列表 @type {string[]} */
  const normalized = [];

  for (const entry of rawTags) {
    const cleaned = normalizeSingleTag(entry);                                // 剥离前导 # 后的单个标签
    if (cleaned.length === 0) {
      continue;
    }
    const lowerKey = cleaned.toLowerCase();                                   // 用于不区分大小写判重的键
    if (seenLower.has(lowerKey)) {
      continue;
    }
    seenLower.add(lowerKey);
    normalized.push(cleaned);
  }
  return normalized;
}

/**
 * 安全反序列化数据库中存储的 tags_json 列文本为标签字符串数组。
 * 调用方：由本文件 rowToItem 在组装对外任务对象时调用。
 * @param {string} rawTagsJson 数据库 tags_json 列原始字符串。
 * @returns {string[]} 解析并归一化后的标签数组（损坏 JSON 兜底返回空数组）。
 */
export function parseTagsJson(rawTagsJson) {
  if (rawTagsJson.trim().length === 0) return [];

  try {
    /** JSON 反序列化后的原始未知值 @type {unknown} */
    const parsed = JSON.parse(rawTagsJson);
    return normalizeTags(parsed);
  } catch {
    return [];
  }
}

/**
 * 将 Drizzle 查询出的 checklist_blocks 表行转换为对外 ChecklistBlock 对象。
 * 调用方：由 src/plugins/checklist/ChecklistOps.js 在查询列表、详情与块变更返回时调用。
 * @param {typeof checklistBlocksTable.$inferSelect} dbRow 数据库记录块行对象。
 * @returns {import('../../types/Types.ts').ChecklistBlock} 规整后的对外记录块结构。
 */
export function rowToBlock(dbRow) {
  return {
    id: dbRow.id,
    type: dbRow.type,
    title: dbRow.title,
    author: dbRow.author,
    authorRole: dbRow.authorRole,
    content: dbRow.content,
    createdAt: dbRow.createdAt,
    updatedAt: dbRow.updatedAt,
  };
}

/**
 * 将 Drizzle 查询出的 checklist_items 表行与对应记录块数组组装为对外 ChecklistItem 对象。
 * 调用方：由 src/plugins/checklist/ChecklistOps.js 在列表查询、单条详情及增改返回时调用。
 * @param {{
 *   readonly row: typeof checklistItemsTable.$inferSelect,
 *   readonly blocks: readonly import('../../types/Types.ts').ChecklistBlock[],
 * }} input 任务数据库行与按时间升序排列的记录块数组。
 * @returns {import('../../types/Types.ts').ChecklistItem} 完整对外任务对象。
 */
export function rowToItem(input) {
  return {
    id: input.row.id,
    parentId: input.row.parentId,
    title: input.row.title,
    content: input.row.content,
    tags: parseTagsJson(input.row.tagsJson),
    done: input.row.done === 1,
    sortOrder: input.row.sortOrder,
    blocks: input.blocks,
    createdAt: input.row.createdAt,
    updatedAt: input.row.updatedAt,
  };
}
