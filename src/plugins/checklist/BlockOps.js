// @ts-check
/**
 * 积木 AI 工作清单（Checklist）记录块业务操作辅助工具：
 * 1. 核心职责：承接任务下进展/讨论记录块的追加（addBlock）、局部编辑（updateBlock）与删除（deleteBlock）；
 * 2. 拆出原因：与 ChecklistOps.js 的主任务 CRUD 解耦，确保两文件职责清晰且舒展可读；
 * 3. 核心导出：addChecklistBlock / updateChecklistBlock / deleteChecklistBlock（由 checklist/Index.js 调用）。
 */
import * as drizzle from 'drizzle-orm';
import * as checklistOps from './ChecklistOps.js';
import * as checklistSchema from './Schema.js';

/**
 * 向指定任务追加一条进展或讨论记录块（自动生成 blk_<10hex> 并刷新主任务 updated_at）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.addBlock 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').ChecklistAddBlockInput,
 * }} params 共享 Drizzle 实例与新增记录块入参。
 * @returns {import('../../types/Types.ts').ChecklistBlockResult} 更新后的完整任务与新记录块。
 */
export function addChecklistBlock(params) {

  //==========================================================
  //  1. 校验目标任务存在性与记录块非空正文
  //==========================================================
  const payload = params.input;                                               // 新增记录块入参对象
  const cleanItemId = payload.itemId.trim();                                  // 目标任务编号
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema
  const targetItem = params.db.select().from(itemTbl).where(drizzle.eq(itemTbl.id, cleanItemId)).get();
  if (targetItem === undefined) {
    throw new Error(`任务不存在：${cleanItemId}`);
  }
  if (payload.content.trim().length === 0) {
    throw new Error('记录块内容不能为空');
  }

  let cleanTitle = '';                                                        // 记录块可选标题
  if (typeof payload.title === 'string') {
    cleanTitle = payload.title.trim();
  }
  let cleanAuthor = '';                                                       // 记录块署名作者
  if (typeof payload.author === 'string') {
    cleanAuthor = payload.author.trim();
  }

  //==========================================================
  //  2. 生成 blk_<10hex> 编号并同事务写入记录块与主任务更新时间
  //==========================================================
  const nowMs = Date.now();                                                   // 记录块创建与主任务刷新时间戳
  const blockId = checklistOps.generateBlockId();                             // 新记录块唯一编号
  const blockRecord = {
    id: blockId,
    itemId: targetItem.id,
    type: checklistOps.resolveBlockType(payload.type),
    title: cleanTitle,
    author: cleanAuthor,
    authorRole: checklistOps.resolveAuthorRole(payload.authorRole),
    content: payload.content,
    createdAt: nowMs,
    updatedAt: nowMs,
  };

  params.db.transaction((tx) => {
    tx.insert(blockTbl).values(blockRecord).run();
    tx.update(itemTbl).set({ updatedAt: nowMs }).where(drizzle.eq(itemTbl.id, targetItem.id)).run();
  });

  //==========================================================
  //  3. 回读完整任务并组合返回最新任务与新增记录块
  //==========================================================
  const updatedItem = checklistOps.getChecklistItem({ db: params.db, id: targetItem.id });
  if (updatedItem === undefined) {
    throw new Error('追加记录块后回读任务失败');
  }
  return {
    item: updatedItem,
    block: {
      id: blockRecord.id,
      type: blockRecord.type,
      title: blockRecord.title,
      author: blockRecord.author,
      authorRole: blockRecord.authorRole,
      content: blockRecord.content,
      createdAt: blockRecord.createdAt,
      updatedAt: blockRecord.updatedAt,
    },
  };
}

/**
 * 局部编辑指定任务下的已有记录块（同步刷新块与主任务 updated_at）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.updateBlock 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').ChecklistUpdateBlockInput,
 * }} params 共享 Drizzle 实例与编辑记录块入参。
 * @returns {import('../../types/Types.ts').ChecklistBlockResult} 更新后的完整任务与记录块。
 */
export function updateChecklistBlock(params) {

  //==========================================================
  //  1. 校验所属任务与目标记录块存在性
  //==========================================================
  const payload = params.input;                                               // 编辑记录块入参对象
  const cleanItemId = payload.itemId.trim();                                  // 所属任务编号
  const cleanBlockId = payload.blockId.trim();                                // 目标记录块编号
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema

  const existingBlock = params.db
    .select()
    .from(blockTbl)
    .where(drizzle.and(drizzle.eq(blockTbl.id, cleanBlockId), drizzle.eq(blockTbl.itemId, cleanItemId)))
    .get();
  if (existingBlock === undefined) {
    throw new Error(`记录块不存在：${cleanBlockId}`);
  }

  let nextType = existingBlock.type;                                          // 更新后的记录块展示类型
  if (payload.type !== undefined) {
    nextType = checklistOps.resolveBlockType(payload.type);
  }
  let nextTitle = existingBlock.title;                                        // 更新后的记录块标题
  if (payload.title !== undefined) {
    nextTitle = payload.title.trim();
  }
  let nextContent = existingBlock.content;                                    // 更新后的记录块正文
  if (payload.content !== undefined) {
    if (payload.content.trim().length === 0) {
      throw new Error('记录块内容不能为空');
    }
    nextContent = payload.content;
  }

  //==========================================================
  //  2. 同事务写回记录块改动与主任务 updated_at 并回读
  //==========================================================
  const nowMs = Date.now();                                                   // 本次编辑统一毫秒时间戳
  params.db.transaction((tx) => {
    tx.update(blockTbl)
      .set({
        type: nextType,
        title: nextTitle,
        content: nextContent,
        updatedAt: nowMs,
      })
      .where(drizzle.and(drizzle.eq(blockTbl.id, existingBlock.id), drizzle.eq(blockTbl.itemId, cleanItemId)))
      .run();
    tx.update(itemTbl).set({ updatedAt: nowMs }).where(drizzle.eq(itemTbl.id, cleanItemId)).run();
  });

  const updatedItem = checklistOps.getChecklistItem({ db: params.db, id: cleanItemId });
  const updatedBlock = params.db
    .select()
    .from(blockTbl)
    .where(drizzle.eq(blockTbl.id, existingBlock.id))
    .get();
  if (updatedItem === undefined || updatedBlock === undefined) {
    throw new Error('编辑记录块后回读失败');
  }
  return {
    item: updatedItem,
    block: checklistSchema.rowToBlock(updatedBlock),
  };
}

/**
 * 删除指定任务下的单个记录块并刷新主任务 updated_at。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.deleteBlock 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').ChecklistDeleteBlockInput,
 * }} params 共享 Drizzle 实例与删除记录块入参。
 * @returns {import('../../types/Types.ts').ChecklistDeleteBlockResult} 删除确认与最新任务对象。
 */
export function deleteChecklistBlock(params) {

  //==========================================================
  //  1. 校验记录块存在并在同事务删除记录块且刷新主任务时间戳
  //==========================================================
  const cleanItemId = params.input.itemId.trim();                             // 所属任务编号
  const cleanBlockId = params.input.blockId.trim();                           // 待删记录块编号
  const itemTbl = checklistSchema.checklistItemsTable;                        // 主任务表 Drizzle Schema
  const blockTbl = checklistSchema.checklistBlocksTable;                      // 记录块表 Drizzle Schema
  const nowMs = Date.now();                                                   // 主任务刷新毫秒时间戳

  params.db.transaction((tx) => {
    const existingBlock = tx
      .select()
      .from(blockTbl)
      .where(drizzle.and(drizzle.eq(blockTbl.id, cleanBlockId), drizzle.eq(blockTbl.itemId, cleanItemId)))
      .get();
    if (existingBlock === undefined) {
      throw new Error(`记录块不存在：${cleanBlockId}`);
    }
    tx.delete(blockTbl)
      .where(drizzle.and(drizzle.eq(blockTbl.id, existingBlock.id), drizzle.eq(blockTbl.itemId, cleanItemId)))
      .run();
    tx.update(itemTbl).set({ updatedAt: nowMs }).where(drizzle.eq(itemTbl.id, cleanItemId)).run();
  });

  //==========================================================
  //  2. 回读最新任务对象并返回删除确认
  //==========================================================
  const updatedItem = checklistOps.getChecklistItem({ db: params.db, id: cleanItemId });
  if (updatedItem === undefined) {
    throw new Error('删除记录块后回读任务失败');
  }
  return {
    deleted: true,
    blockId: cleanBlockId,
    item: updatedItem,
  };
}
