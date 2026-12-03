// @ts-check
/**
 * 飞书入站消息 SQLite 去重存储模块（归属 ch_feishu 插件目录）：
 * 向 Store 注册 feishu_dedupe 表（含多行对齐中文注释与 ext_json 扩展列），
 * 通过原子 INSERT OR IGNORE 防止 WS 重连或重推导致的重复处理，并支持定期清理 7 天前旧记录。
 */

/** 默认去重记录保留时长（7 天，毫秒）。 */
export const DEFAULT_DEDUPE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 默认定期清理定时器间隔（6 小时，毫秒）。 */
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 飞书消息去重表幂等建表 SQL（每列附多行对齐中文注释，预留 ext_json 扩展列）。 */
export const FEISHU_DEDUPE_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS feishu_dedupe (
  message_id  TEXT    PRIMARY KEY,                    -- 飞书入站消息唯一 ID（主键防重入）
  app_id      TEXT    NOT NULL,                       -- 接收消息的飞书应用 ID
  chat_id     TEXT    NOT NULL,                       -- 所属飞书聊天 ID
  created_at  INTEGER NOT NULL,                       -- 首次原子抢占入库毫秒时间戳
  ext_json    TEXT    NOT NULL DEFAULT '{}'           -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
);`.trim();

/** 飞书消息去重表索引 DDL 列表。 */
export const FEISHU_DEDUPE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
];

/** 飞书入站消息原子去重存储器。 */
export class FeishuDedupeStore {
  /**
   * 构造去重存储器并向 Store 幂等登记 feishu_dedupe 表。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线强类型门面实例。
   */
  constructor(deps) {
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = deps.bus;
    /** @private @type {ReturnType<typeof setInterval> | undefined} */
    this.cleanupTimer = undefined;

    this.bus.callFn({
      from: 'ch_feishu',
      plugin: 'store',
      fn: 'registerTable',
      args: [
        {
          plugin: 'ch_feishu',
          name: 'feishu_dedupe',
          createSql: FEISHU_DEDUPE_CREATE_SQL,
          indexes: FEISHU_DEDUPE_INDEXES,
        },
      ],
      reason: '初始化：注册飞书入站消息原子去重表 feishu_dedupe',
    });
  }

  /**
   * 原子抢占消息去重键：仅首次插入（changes === 1）返回 true，重复投递直接返回 false。
   * @param {{
   *   readonly messageId: string,
   *   readonly appId: string,
   *   readonly chatId: string,
   *   readonly nowMs?: number,
   * }} input 消息编号、应用编号、聊天编号与可选毫秒时间戳。
   * @returns {boolean} 抢占成功返回 true，已存在重复记录返回 false。
   */
  tryClaim(input) {
    const cleanMsgId = input.messageId.trim();
    if (cleanMsgId.length === 0) return false;

    let createdAt = Date.now();
    if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) {
      createdAt = Math.floor(input.nowMs);
    }

    const sql = [
      'INSERT OR IGNORE INTO feishu_dedupe (message_id, app_id, chat_id, created_at)',
      'VALUES (?, ?, ?, ?);',
    ].join(' ');
    const result = this.bus.callFn({
      from: 'ch_feishu',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql, params: [cleanMsgId, input.appId, input.chatId, createdAt] }],
      reason: '原子抢占飞书入站消息去重键防 WS 重推重复处理',
    });
    return result.changes === 1;
  }

  /**
   * 清理早于保留窗口的过期去重记录（默认清理 7 天前旧记录）。
   * @param {{ readonly nowMs?: number, readonly maxAgeMs?: number }} [input] 可选当前时间戳与保留窗口毫秒数。
   * @returns {number} 本次清理删除的记录条数。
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
    const cutoff = nowMs - maxAgeMs;
    const result = this.bus.callFn({
      from: 'ch_feishu',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql: 'DELETE FROM feishu_dedupe WHERE created_at < ?;', params: [cutoff] }],
      reason: '清理过期的飞书入站消息去重历史记录',
    });
    return result.changes;
  }

  /**
   * 启动非阻塞后台定期清理定时器（自动调用 unref 避免阻止进程退出）。
   * @param {{ readonly intervalMs?: number }} [input] 可选清理轮询间隔毫秒数。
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
        console.warn(`[ch_feishu] 清理过期去重记录失败：${String(err)}`);
      }
    }, intervalMs);
    timer.unref();
    this.cleanupTimer = timer;
  }

  /**
   * 停止定期清理定时器并释放引用。
   */
  stop() {
    if (this.cleanupTimer !== undefined) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }
}
