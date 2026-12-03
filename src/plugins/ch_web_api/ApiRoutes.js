// @ts-check
/**
 * 积木 AI HTTP 渠道系统与配置路由注册模块（归属 ch_web_api 插件目录）：
 * 负责 /api/health、/api/auth/*、/api/bots 与 /api/settings/*（会话与对话路由见 SessionRoutes.js）。
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as traceClientLog from '../../utils/TraceClientLog.js';
import * as traceFormat from '../../utils/TraceFormat.js';
import * as chatHelpers from './ChatHelpers.js';

/** 单批前端日志写入允许的最大条目数上限。 */
const MAX_CLIENT_LOG_BATCH = 100;

/** 前端日志单行落盘允许的最大字符长度上限。 */
const MAX_CLIENT_LOG_LINE_LENGTH = 500;

/**
 * 构造精简前端所需的模块与能力开关矩阵（动态联动 workspaces 插件在线状态）。
 * 建议英文：buildWebCapabilities
 * @param {{ readonly workspaceEnabled: boolean }} input 工作区插件在线状态。
 * @returns {Record<string, boolean>} 能力布尔开关映射表。
 */
function 构造前端能力开关(input) {
  return {
    bots: true,
    tasks: false,
    workspace: input.workspaceEnabled,
    arch: false,
    settings: true,
    guide: true,
    theme: true,
    programs: false,
    approvals: false,
    trace: false,
    replyAck: false,
    modelsHealth: false,
    subSessions: false,
    ctlist: false,
    peerNode: false,
    userMgmt: false,
    exportSession: false,
  };
}

/**
 * 核验请求鉴权状态，未授权时抛带 401 状态码的错误。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly req: import('fastify').FastifyRequest }} input 总线与请求对象。
 * @returns {void} 无返回值，鉴权失败时直接抛出 401 异常。
 */
function assertAuthorized(input) {
  const config = input.bus.readVal({
    from: 'ch_web_api',
    plugin: 'resources',
    key: 'config',
    reason: '读取配置快照校验请求鉴权边界',
  });
  const auth = chatHelpers.checkHttpAuth({ req: input.req, config });
  // 远端请求未携带合法 Bearer token 时立即抛出 401 终止后续路由处理。
  if (!auth.verified) {
    const err = /** @type {Error & { statusCode?: number }} */ (new Error('未授权的远端请求'));
    err.statusCode = 401;
    throw err;
  }
}

/**
 * 注册健康探针、身份探测、偏好读写、机器人名单与配置快照路由。
 * 建议英文：registerSystemAndConfigRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly getPort: () => number,
 *   readonly appVersion: string,
 * }} deps Fastify 实例与总线依赖。
 * @returns {void} 无返回值。
 */
export function 注册系统与配置路由(deps) {
  const app = deps.app;
  const bus = deps.bus;

  app.get('/api/health', async () => {
    const rootDir = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'root',
      reason: '读取数据根目录名称返回健康摘要',
    });
    const dbPath = bus.readVal({
      from: 'ch_web_api',
      plugin: 'store',
      key: 'dbPath',
      reason: '返回 SQLite 数据库文件路径',
    });
    const onlinePlugins = bus.callFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'listOnlinePlugins',
      args: [],
      reason: '返回当前在线插件清单',
    });
    /** @type {string[]} */
    const pluginNames = [];
    for (const item of onlinePlugins) {
      pluginNames.push(item.name);
    }

    const nowDate = new Date();
    const busLogFile = `logs/${traceFormat.生成日志文件名称(nowDate)}`;
    const webLogFile = `logs/${traceClientLog.生成前端日志名称(nowDate)}`;
    const safeDbName = path.basename(dbPath);
    const workspaceEnabled = pluginNames.includes('workspaces');
    const enabledNavs = ['bots'];
    if (workspaceEnabled) {
      enabledNavs.push('workspace');
    }

    return {
      ok: true,
      project: 'jimubots',
      engine: 'fastify',
      sourceDir: 'src',
      dataDirName: path.basename(rootDir),
      port: deps.getPort(),
      version: deps.appVersion,
      shellVersion: '',
      dbPath: safeDbName,
      logDir: 'logs',
      busLogFile,
      webLogFile,
      plugins: pluginNames,
      enabledNavs,
      capabilities: 构造前端能力开关({ workspaceEnabled }),
    };
  });

  app.get('/api/auth/me', async (req, reply) => {
    const config = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '探测当前请求登录态与身份',
    });
    const auth = chatHelpers.checkHttpAuth({ req, config });
    if (!auth.verified) {
      await reply.code(401).send({ ok: false, authenticated: false, error: 'unauthorized' });
      return;
    }
    await reply.code(200).send({
      ok: true,
      authenticated: true,
      role: 'boss_admin',
      isLocal: auth.isLocal,
      user: {
        id: 'local-boss',
        username: 'boss',
        displayName: '本机老板',
        role: 'boss_admin',
        status: 'active',
        allowedWorkspaces: [],
      },
    });
  });

  app.get('/api/auth/preferences', async (req) => {
    assertAuthorized({ bus, req });
    const row = bus.callFn({
      from: 'ch_web_api',
      plugin: 'store',
      fn: 'queryOne',
      args: [{ sql: 'SELECT value_json FROM web_preferences WHERE pref_key = ?', params: ['default'] }],
      reason: '读取界面引导完成进度偏好',
    });
    let prefs = {};
    if (row !== undefined && typeof row.value_json === 'string') {
      try {
        prefs = recordUtils.toPlainObject(JSON.parse(row.value_json));
      } catch {
        prefs = {};
      }
    }
    return { ok: true, persisted: true, username: 'boss', preferences: prefs };
  });

  app.patch('/api/auth/preferences', async (req) => {
    assertAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const patchPrefs = recordUtils.toPlainObject(body.preferences);
    const existingRow = bus.callFn({
      from: 'ch_web_api',
      plugin: 'store',
      fn: 'queryOne',
      args: [{ sql: 'SELECT value_json FROM web_preferences WHERE pref_key = ?', params: ['default'] }],
      reason: '增量合并前端引导进度偏好前读取现有记录',
    });
    let merged = {};
    if (existingRow !== undefined && typeof existingRow.value_json === 'string') {
      try {
        merged = recordUtils.toPlainObject(JSON.parse(existingRow.value_json));
      } catch {
        merged = {};
      }
    }
    merged = { ...merged, ...patchPrefs };
    const upsertSql = [
      'INSERT INTO web_preferences (pref_key, value_json, updated_at) VALUES (?, ?, ?)',
      'ON CONFLICT(pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;',
    ].join(' ');
    bus.callFn({
      from: 'ch_web_api',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql: upsertSql, params: ['default', JSON.stringify(merged), Date.now()] }],
      reason: '持久化前端引导与界面偏好至 SQLite',
    });
    return { ok: true, persisted: true, username: 'boss', preferences: merged };
  });

  app.get('/api/bots', async (req) => {
    assertAuthorized({ bus, req });
    const config = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取 config.yaml 机器人配置清单',
    });
    /** @type {Array<{ id: string, name: string, model: string, workspace: string }>} */
    const bots = [];
    for (const bot of config.bots) {
      bots.push({ id: bot.id, name: bot.name, model: bot.model, workspace: bot.workspace });
    }
    return { ok: true, bots };
  });

  app.get('/api/settings', async (req) => {
    assertAuthorized({ bus, req });
    const config = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照并脱敏返还给设置面板',
    });
    return { ok: true, settings: chatHelpers.脱敏配置对象({ value: config.raw }) };
  });

  app.post('/api/settings/reload', async (req) => {
    assertAuthorized({ bus, req });
    const nextConfig = bus.callFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'reloadConfig',
      args: [],
      reason: '响应设置抽屉请求重读磁盘 config.yaml',
    });
    return {
      ok: true,
      reloaded: true,
      written: false,
      settings: chatHelpers.脱敏配置对象({ value: nextConfig.raw }),
    };
  });

  app.post('/api/client-logs', async (req, reply) => {
    assertAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    if (!Array.isArray(body.entries)) {
      await reply.code(400).send({ ok: false, error: 'entries 必须为数组' });
      return;
    }

    const bounded = body.entries.slice(0, MAX_CLIENT_LOG_BATCH);
    /** @type {string[]} */
    const lines = [];
    for (const rawItem of bounded) {
      if (!recordUtils.isPlainObject(rawItem)) {
        continue;
      }
      lines.push(traceClientLog.格式化前端日志行({ entry: rawItem, maxLineLength: MAX_CLIENT_LOG_LINE_LENGTH }));
    }

    const logsDir = bus.callFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'getRuntimeDir',
      args: ['logs'],
      reason: '解析并确保前端日志落盘目录 logs 存在',
    });
    const webLogName = traceClientLog.生成前端日志名称(new Date());
    const logFile = path.join(logsDir, webLogName);
    if (lines.length > 0) {
      await fs.appendFile(logFile, `${lines.join('\n')}\n`, 'utf8');
    }
    await reply.code(200).send({ ok: true, written: lines.length, logFile: `logs/${webLogName}` });
  });

  app.get('/api/logs/payload/:date/:file', async (req, reply) => {
    assertAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const datePart = recordUtils.readStringField({ record: paramsObj, keys: ['date'] });
    const filePart = recordUtils.readStringField({ record: paramsObj, keys: ['file'] });
    if (!/^\d{8}$/u.test(datePart) || !/^[A-Za-z0-9_-]{4,80}\.json$/u.test(filePart)) {
      await reply.code(400).send({ ok: false, error: '非法的载荷快照路径参数' });
      return;
    }

    const logsDir = bus.callFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'getRuntimeDir',
      args: ['logs'],
      reason: '解析日志根目录读取脱敏载荷 JSON 快照',
    });
    const payloadsRoot = path.resolve(logsDir, 'payloads');
    const targetPath = path.resolve(payloadsRoot, datePart, filePart);
    if (!targetPath.startsWith(`${payloadsRoot}${path.sep}`)) {
      await reply.code(403).send({ ok: false, error: '路径越界拦截' });
      return;
    }

    try {
      const rawText = await fs.readFile(targetPath, 'utf8');
      /** @type {unknown} */
      const parsedData = JSON.parse(rawText);
      await reply.code(200).send({ ok: true, relPath: `payloads/${datePart}/${filePart}`, data: parsedData });
    } catch {
      await reply.code(404).send({ ok: false, error: 'payload_not_found' });
    }
  });
}
