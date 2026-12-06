// @ts-check
/**
 * 飞书入站消息 SQLite 去重存储辅助类（归属 ch_feishu 插件）：
 * 注册 feishu_dedupe 表并提供 tryClaim / releaseClaim / cleanupExpired 等原子操作。
 */

export const DEFAULT_DEDUPE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 飞书消息去重表建表 SQL（复合主键 (app_id, message_id)）。 */
export const FEISHU_DEDUPE_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS feishu_dedupe (
  app_id      TEXT    NOT NULL,                       -- 接收消息的飞书应用 ID（复合主键首列）
  message_id  TEXT    NOT NULL,                       -- 飞书入站消息唯一 ID（复合主键次列）
  chat_id     TEXT    NOT NULL,                       -- 所属飞书聊天 ID
  created_at  INTEGER NOT NULL,                       -- 首次原子抢占入库毫秒时间戳
  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  PRIMARY KEY (app_id, message_id)
);`.trim();

export const FEISHU_DEDUPE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
];

/**
 * 飞书入站消息原子去重存储器。
 * 调用方：由 ch_feishu/Index.js 的 ChFeishu.constructor 实例化及离线安全探针直接验证。
 */
export class FeishuDedupeStore {
  /**
   * 构造飞书入站消息原子去重存储器并幂等注册 feishu_dedupe 表。
   * 调用方：由 ch_feishu/Index.js 与 CheckFeishuProbes.js 实例化。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线门面实例。
   */
  constructor(deps) {
    /**
     * 强类型总线显式门面实例（用于访问 store 服务读写去重表）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = deps.bus;
    /**
     * 后台定期清理过期去重记录的定时器句柄（未启动或停止后为 undefined）。
     * @private
     * @type {ReturnType<typeof setInterval> | undefined}
     */
    this.cleanupTimer = undefined;
    this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'registerTable',
      args: [{
        plugin: 'ch_feishu', name: 'feishu_dedupe',
        createSql: FEISHU_DEDUPE_CREATE_SQL, indexes: FEISHU_DEDUPE_INDEXES,
      }],
      reason: '初始化：注册飞书入站消息原子去重表 feishu_dedupe',
    });
  }

  /**
   * 按 (appId, messageId) 原子抢占去重键。
   * 调用方：由 ch_feishu/Index.js（入站事件去重）与离线探针调用。
   * @param {{
   *   readonly messageId: string,
   *   readonly appId: string,
   *   readonly chatId: string,
   *   readonly nowMs?: number,
   * }} input 飞书应用编号、消息编号、聊天编号与可选抢占时间戳。
   * @returns {boolean} 首次抢占成功返回 true，已存在返回 false。
   */
  tryClaim(input) {
    const cleanMsgId = input.messageId.trim();                                  // 归一化飞书消息 ID
    const cleanAppId = input.appId.trim();                                      // 归一化飞书应用 ID
    if (cleanMsgId.length === 0 || cleanAppId.length === 0) return false;

    let createdAt = Date.now();                                                 // 首次抢占入库时间戳
    if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) {
      createdAt = Math.floor(input.nowMs);
    }
    const sql = 'INSERT OR IGNORE INTO feishu_dedupe (app_id, message_id, chat_id, created_at) VALUES (?, ?, ?, ?);';
    const result = this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{ sql, params: [cleanAppId, cleanMsgId, input.chatId, createdAt] }],
      reason: '按应用与消息复合主键原子抢占飞书入站去重键',
    });
    return result.changes === 1;
  }

  /**
   * 按 (appId, messageId) 释放去重键。
   * 调用方：由 ch_feishu/Index.js 在交付 Bots 前的前置异常恢复路径调用。
   * @param {{ readonly appId: string, readonly messageId: string }} input 应用编号与消息编号。
   * @returns {boolean} 删除既有去重记录返回 true。
   */
  releaseClaim(input) {
    const cleanAppId = input.appId.trim();
    const cleanMsgId = input.messageId.trim();
    if (cleanAppId.length === 0 || cleanMsgId.length === 0) return false;

    const result = this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{
        sql: 'DELETE FROM feishu_dedupe WHERE app_id = ? AND message_id = ?;',
        params: [cleanAppId, cleanMsgId],
      }],
      reason: '入站前置处理瞬时失败，释放飞书消息去重键',
    });
    return result.changes > 0;
  }

  /**
   * 清理过期去重记录。
   * 调用方：由本类 startAutoCleanup 定时器及离线探针调用。
   * @param {{ readonly nowMs?: number, readonly maxAgeMs?: number }} [input] 可选基准时间与保留时长。
   * @returns {number} 本次清理的过期去重行数。
   */
  cleanupExpired(input = {}) {
    let nowMs = Date.now();
    if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) {
      nowMs = Math.floor(input.nowMs);
    }
    let maxAgeMs = DEFAULT_DEDUPE_MAX_AGE_MS;
    if (typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0) {
      maxAgeMs = Math.floor(input.maxAgeMs);
    }
    return this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{ sql: 'DELETE FROM feishu_dedupe WHERE created_at < ?;', params: [nowMs - maxAgeMs] }],
      reason: '清理过期的飞书入站消息去重历史记录',
    }).changes;
  }

  /**
   * 启动后台定期清理定时器。
   * 调用方：由 ch_feishu/Index.js 的 ChFeishu.constructor 在初始化期调用。
   * @param {{ readonly intervalMs?: number }} [input] 可选扫描周期毫秒数。
   */
  startAutoCleanup(input = {}) {
    this.stop();
    let intervalMs = DEFAULT_CLEANUP_INTERVAL_MS;
    if (typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs) && input.intervalMs > 0) {
      intervalMs = Math.floor(input.intervalMs);
    }
    const timer = setInterval(() => {
      try {
        this.cleanupExpired();
      } catch (err) {
        console.warn(`[ch_feishu] 清理去重失败：${String(err)}`);
      }
    }, intervalMs);
    timer.unref();
    this.cleanupTimer = timer;
  }

  /**
   * 停止定期清理定时器。
   * 调用方：由 ch_feishu/Index.js 的 ctx.effect 停机卸载回调及本类 startAutoCleanup 调用。
   */
  stop() {
    if (this.cleanupTimer !== undefined) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }
}
