// @ts-check
/**
 * 积木 AI Workspaces 老库兼容性与离线升级自检辅助探针：
 * 校验老版本 SQLite sessions 表在线启动补齐 workspace_id 列、Db_Upgrade 离线升级以及按 meta_json.workspace 兼容读取。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import * as dbUpgradeMod from '../../scripts/Db_Upgrade.js';
import * as mainMod from '../Main.js';

/** 不含 workspace_id 等新列的老版本 SQLite 建表脚本。 */
const LEGACY_WS_DDL = [
  'CREATE TABLE sessions (',
  '  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, workspace TEXT NOT NULL,',
  '  kind TEXT NOT NULL, channel TEXT NOT NULL, model TEXT NOT NULL, state TEXT NOT NULL,',
  '  steps INTEGER NOT NULL, reply TEXT NOT NULL, meta_json TEXT NOT NULL,',
  '  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL',
  ');',
  'CREATE TABLE messages (',
  '  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,',
  '  text TEXT NOT NULL, tool_calls_json TEXT NOT NULL, tool_call_id TEXT NOT NULL,',
  '  is_error INTEGER NOT NULL, timestamp INTEGER NOT NULL',
  ');',
  'CREATE TABLE bot_messages (',
  "  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',",
  "  sender TEXT NOT NULL DEFAULT 'user', role TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'web',",
  "  content TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, ext_json TEXT NOT NULL DEFAULT '{}'",
  ');',
].join('\n');

/**
 * 验证老库 sessions 表在线补 workspace_id 列、Db_Upgrade 兼容升级与按 meta_json.workspace 兼容读取。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
export async function 检查老库工作区兼容迁移(input) {
  const errors = input.errors;
  const tempOnline = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-ws-legacy-on-'));
  const tempScript = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-ws-legacy-cli-'));
  const legacySid = '20230501000000000009';
  const legacyMeta = JSON.stringify({ workspace: 'legacy-ws', botId: 'demo-bot' });
  const seedLegacy = (/** @type {string} */ dbPath) => {
    const db = new Database(dbPath);
    try {
      db.exec(LEGACY_WS_DDL);
      const cols = 'id, bot_id, bot_name, workspace, kind, channel, model, state, steps, reply, '
        + 'meta_json, created_at, updated_at';
      const stmt = db.prepare(`INSERT INTO sessions (${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      try {
        stmt.run(
          legacySid, 'demo-bot', '老助手', 'default', 'front', 'http', 'demo/m1', 'done', 1, 'ok', legacyMeta, 500, 600,
        );
      } finally {
        stmt.finalize();
      }
    } finally {
      db.close(true);
    }
  };
  try {
    seedLegacy(path.join(tempOnline, 'jimu.db'));
    seedLegacy(path.join(tempScript, 'jimu.db'));
    const cfgYaml = 'workspaces:\n  legacy-ws:\n    name: 历史工作区';
    const app = await mainMod.createApp({
      dataDir: tempOnline, configYaml: cfgYaml, logDir: '', consoleLog: false, enableLog: false,
    });
    try {
      const cols = app.bus.callFn({
        from: 'check', plugin: 'store', fn: 'queryAll', args: [{ sql: 'PRAGMA table_info("sessions");' }],
        reason: '自检：确认老库在线启动后 sessions 表已补 workspace_id 列',
      });
      if (!cols.some((c) => c.name === 'workspace_id')) {
        errors.push('[老库在线补列失败] sessions 表缺少 workspace_id');
      }
      const wsMap = await app.bus.callFn({
        from: 'check', plugin: 'workspaces', fn: 'buildWorkspaceSessionMap',
        args: [{ workspaceId: 'legacy-ws', limit: 50 }],
        reason: '自检：验证老数据按 meta_json.workspace 归入工作区地图',
      });
      if (!wsMap.nodes.some((n) => n.id === legacySid)) {
        errors.push(`[老数据兼容失败] legacy-ws 地图未包含 ${legacySid}：${JSON.stringify(wsMap)}`);
      }
    } finally {
      await app.close();
    }

    const scriptDb = path.join(tempScript, 'jimu.db');
    const dry = dbUpgradeMod.runDbUpgrade({ dbPath: scriptDb, dryRun: true });
    const apply = dbUpgradeMod.runDbUpgrade({ dbPath: scriptDb, dryRun: false });
    const rerun = dbUpgradeMod.runDbUpgrade({ dbPath: scriptDb, dryRun: false });
    const hasPlannedWs = dry.actions.some((a) => a.includes('workspace_id'));
    if (dry.status !== 'planned' || !hasPlannedWs || apply.status !== 'upgraded' || rerun.status !== 'up-to-date') {
      errors.push(`[Db_Upgrade workspace_id 异常] dry=${dry.status} apply=${apply.status} rerun=${rerun.status}`);
    }
  } finally {
    fs.rmSync(tempOnline, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(tempScript, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
