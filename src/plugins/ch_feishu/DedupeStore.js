// @ts-check
/**
 * 飞书入站消息 SQLite 去重存储模块（归属 ch_feishu 插件目录）：
 * 向 Store 注册 feishu_dedupe 表（(app_id, message_id) 复合主键、多行对齐中文注释与 ext_json 扩展列），
 * 自动在线平滑迁移旧单列主键表，提供 tryClaim / releaseClaim 原子抢占与释放，并支持定期清理 7 天前旧记录。
 */

/** 默认去重记录保留时长（7 天，毫秒）。 */
export const DEFAULT_DEDUPE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 默认定期清理定时器间隔（6 小时，毫秒）。 */
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * 构造飞书去重表建表 SQL（支持指定表名以复用迁移临时表 DDL）。
 * @param {{ readonly tableName: string }} input 目标物理表名。
 * @returns {string} 幂等建表 SQL 语句。
 */
export function buildFeishuDedupeCreateSql(input) {
  return `
CREATE TABLE IF NOT EXISTS ${input.tableName} (
  app_id      TEXT    NOT NULL,                       -- 接收消息的飞书应用 ID（复合主键首列）
  message_id  TEXT    NOT NULL,                       -- 飞书入站消息唯一 ID（复合主键次列）
  chat_id     TEXT    NOT NULL,                       -- 所属飞书聊天 ID
  created_at  INTEGER NOT NULL,                       -- 首次原子抢占入库毫秒时间戳
  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  PRIMARY KEY (app_id, message_id)
);`.trim();
}

/** 飞书消息去重表幂等建表 SQL（每列附多行对齐中文注释，复合主键 (app_id, message_id)）。 */
export const FEISHU_DEDUPE_CREATE_SQL = buildFeishuDedupeCreateSql({ tableName: 'feishu_dedupe' });

/** 飞书消息去重表索引 DDL 列表。 */
export const FEISHU_DEDUPE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
];

/**
 * 检测 PRAGMA table_info 结果是否已使用 (app_id, message_id) 复合主键。
 * @param {{ readonly columns: readonly Record<string, unknown>[] }} input PRAGMA table_info 查询结果。
 * @returns {boolean} 同时包含 app_id 与 message_id 主键列返回 true。
 */
export function hasCompositeDedupePrimaryKey(input) {
  let appPk = 0;
  let msgPk = 0;
  for (const col of input.columns) {
    if (col.name === 'app_id') appPk = Number(col.pk);
    if (col.name === 'message_id') msgPk = Number(col.pk);
  }
  return appPk > 0 && msgPk > 0;
}

/** 飞书入站消息原子去重存储器。 */
export class FeishuDedupeStore {
  /**
   * 构造去重存储器、向 Store 幂等登记 feishu_dedupe 表并在线兼容迁移旧单列主键表。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线强类型门面实例。
   */
  constructor(deps) {
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = deps.bus;
    /** @private @type {ReturnType<typeof setInterval> | undefined} */
    this.cleanupTimer = undefined;

    this.registerDedupeTable();
    this.migrateLegacySinglePkIfNeeded();
  }

  /**
   * 向 Store 登记 feishu_dedupe 表及索引。
   * @private
   */
  registerDedupeTable() {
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
   * 检测旧版单列主键 feishu_dedupe 表并事务级平滑重建为复合主键 (app_id, message_id)。
   * @private
   */
  migrateLegacySinglePkIfNeeded() {
    const infoRows = this.bus.callFn({
      from: 'ch_feishu',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: 'PRAGMA table_info("feishu_dedupe");' }],
      reason: '自检 feishu_dedupe 主键结构以兼容旧库平滑迁移',
    });
    if (hasCompositeDedupePrimaryKey({ columns: infoRows })) return;

    let hasExtJson = false;
    for (const col of infoRows) {
      if (col.name === 'ext_json') hasExtJson = true;
    }
    let extExpr = "'{}'";
    if (hasExtJson) extExpr = "COALESCE(ext_json, '{}')";

    const tempTable = 'feishu_dedupe_v2';
    const migrateSteps = [
      `DROP TABLE IF EXISTS ${tempTable};`,
      buildFeishuDedupeCreateSql({ tableName: tempTable }),
      [
        `INSERT OR IGNORE INTO ${tempTable} (app_id, message_id, chat_id, created_at, ext_json)`,
        `SELECT COALESCE(app_id, ''), message_id, COALESCE(chat_id, ''), COALESCE(created_at, 0), ${extExpr}`,
        "FROM feishu_dedupe WHERE message_id IS NOT NULL AND message_id != '';",
      ].join(' '),
      'DROP TABLE feishu_dedupe;',
      `ALTER TABLE ${tempTable} RENAME TO feishu_dedupe;`,
    ];

    this.bus.callFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{ sql: 'BEGIN IMMEDIATE;' }], reason: '开启事务在线迁移旧版 feishu_dedupe 单列主键表',
    });
    try {
      for (const stepSql of migrateSteps) {
        this.bus.callFn({
          from: 'ch_feishu', plugin: 'store', fn: 'runSql',
          args: [{ sql: stepSql }], reason: '执行 feishu_dedupe 复合主键表结构重建步骤',
        });
      }
      this.bus.callFn({
        from: 'ch_feishu', plugin: 'store', fn: 'runSql',
        args: [{ sql: 'COMMIT;' }], reason: '提交 feishu_dedupe 复合主键表迁移事务',
      });
    } catch (err) {
      try {
        this.bus.callFn({
          from: 'ch_feishu', plugin: 'store', fn: 'runSql',
          args: [{ sql: 'ROLLBACK;' }], reason: '回滚 feishu_dedupe 复合主键表迁移事务',
        });
      } catch {
        // 忽略回滚兜底异常，保留原始迁移报错。
      }
      throw err;
    }
    this.registerDedupeTable();
  }

  /**
   * 按 (appId, messageId) 原子抢占消息去重键：仅首次插入（changes === 1）返回 true，重复投递返回 false。
   * @param {{
   *   readonly messageId: string,
   *   readonly appId: string,
   *   readonly chatId: string,
   *   readonly nowMs?: number,
   * }} input 消息编号、应用编号、聊天编号与可选毫秒时间戳。
   * @returns {boolean} 抢占成功返回 true，已存在重复记录或参数非法返回 false。
   */
  tryClaim(input) {
    const cleanMsgId = input.messageId.trim();
    const cleanAppId = input.appId.trim();
    if (cleanMsgId.length === 0 || cleanAppId.length === 0) return false;

    let createdAt = Date.now();
    if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) {
      createdAt = Math.floor(input.nowMs);
    }

    const sql = [
      'INSERT OR IGNORE INTO feishu_dedupe (app_id, message_id, chat_id, created_at)',
      'VALUES (?, ?, ?, ?);',
    ].join(' ');
    const result = this.bus.callFn({
      from: 'ch_feishu',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql, params: [cleanAppId, cleanMsgId, input.chatId, createdAt] }],
      reason: '按应用与消息复合主键原子抢占飞书入站去重键',
    });
    return result.changes === 1;
  }

  /**
   * 按 (appId, messageId) 释放去重键（用于成功交付 bots.receiveMessage 前发生瞬时异常时回滚防吞消息）。
   * @param {{ readonly appId: string, readonly messageId: string }} input 应用编号与消息编号。
   * @returns {boolean} 存在对应记录并成功删除返回 true。
   */
  releaseClaim(input) {
    const cleanAppId = input.appId.trim();
    const cleanMsgId = input.messageId.trim();
    if (cleanAppId.length === 0 || cleanMsgId.length === 0) return false;

    const sql = 'DELETE FROM feishu_dedupe WHERE app_id = ? AND message_id = ?;';
    const result = this.bus.callFn({
      from: 'ch_feishu',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql, params: [cleanAppId, cleanMsgId] }],
      reason: '入站前置处理瞬时失败，释放飞书消息去重键避免永久吞消息',
    });
    return result.changes > 0;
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
