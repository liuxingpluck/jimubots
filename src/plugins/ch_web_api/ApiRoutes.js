// @ts-check
/**
 * 积木 AI HTTP 渠道系统与配置路由注册工具（归属 ch_web_api 插件目录）：
 * 负责 /api/health、/api/auth/*、/api/bots 与 /api/settings/*（会话与对话路由见 SessionRoutes.js）。
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as companionProbe from './CompanionProbeHelper.js';
import * as devRoutes from './DevRoutes.js';
import * as httpAuth from './HttpAuth.js';
import * as routeUtils from './RouteUtils.js';
import * as traceClientLog from './TraceClientLog.js';

/** 单批前端日志写入允许的最大条目数上限。 */
const MAX_CLIENT_LOG_BATCH = 100;

/** 前端日志单行落盘允许的最大字符长度上限。 */
const MAX_CLIENT_LOG_LINE_LENGTH = 500;

/** 飞书应用 ID 脱敏前缀字符数（与 ch_feishu/Config.js 保持一致，严禁外泄 app_secret）。 */
const FEISHU_APP_ID_PREFIX_CHARS = 6;

/**
 * 从配置快照安全提取指定机器人关联的飞书应用脱敏绑定状态（绝不读取或暴露 app_secret）。
 * @param {{
 *   readonly config: import('../../types/Types.ts').ConfigSnapshot,
 *   readonly bot: import('../../types/Types.ts').BotConfig,
 * }} input 全局配置快照与目标机器人配置。
 * @returns {{ readonly enabled: boolean, readonly appIdMasked: string }} 脱敏后的飞书绑定摘要。
 */
function resolveBotFeishuBinding(input) {
  let channelsObj = recordUtils.toPlainObject(input.config.channels);
  if (Object.keys(channelsObj).length === 0) {
    channelsObj = recordUtils.toPlainObject(input.config.raw.channels);
  }
  const feishuRaw = recordUtils.toPlainObject(channelsObj.feishu);
  if (Object.keys(feishuRaw).length === 0) {
    return { enabled: false, appIdMasked: '' };
  }

  const channelEnabled = feishuRaw.enabled === true;                           // 飞书渠道总开关是否启用
  /** 候选飞书应用条目列表 @type {Record<string, unknown>[]} */
  const candidates = [];
  if (Array.isArray(feishuRaw.apps)) {
    for (const rawApp of feishuRaw.apps) {
      if (recordUtils.isPlainObject(rawApp)) {
        candidates.push(rawApp);
      }
    }
  }
  if (!Array.isArray(feishuRaw.apps)) {
    candidates.push(feishuRaw);
  }

  /** 匹配到的最佳飞书应用条目 @type {Record<string, unknown> | undefined} */
  let matchedApp;
  for (const appRec of candidates) {
    const targetBot = recordUtils.readStringField({
      record: appRec,
      keys: ['bot_id', 'botId', 'bot', 'default_bot'],
    });
    if (targetBot !== input.bot.id && targetBot !== input.bot.name) {
      continue;
    }
    if (matchedApp === undefined || appRec.enabled !== false) {
      matchedApp = appRec;
    }
    if (appRec.enabled !== false) {
      break;
    }
  }
  if (matchedApp === undefined) {
    return { enabled: false, appIdMasked: '' };
  }

  const rawAppId = recordUtils.readStringField({ record: matchedApp, keys: ['app_id', 'appId'] });
  let appIdMasked = '';                                                        // 仅保留前 6 位的脱敏 App ID
  if (rawAppId.length > 0) {
    appIdMasked = `${rawAppId.slice(0, FEISHU_APP_ID_PREFIX_CHARS)}****`;
  }
  const enabled = channelEnabled && matchedApp.enabled !== false;
  return { enabled, appIdMasked };
}

/**
 * 组装返回给前端的丰富化 Bot 详情（含提示词相对路径、Webhook、飞书脱敏状态，绝不含任何密钥与绝对路径）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly config: import('../../types/Types.ts').ConfigSnapshot,
 *   readonly bot: import('../../types/Types.ts').BotConfig,
 * }} input 总线门面、配置快照与机器人配置对象。
 * @returns {Record<string, unknown>} 安全丰富的机器人详情字典。
 */
function buildRichBotProfile(input) {
  let relayWorker = '';                                                        // 可选外置中继节点标识
  if (input.bot.relayWorker !== undefined) {
    relayWorker = input.bot.relayWorker;
  }
  /** 当前配置的出站 Webhook 数组拷贝 @type {import('../../types/Types.ts').BotWebhookConfig[]} */
  let webhooks = [];
  if (input.bot.webhooks !== undefined) {
    webhooks = input.bot.webhooks.map((hook) => ({ ...hook }));
  }
  const promptFiles = input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'bots',
    fn: 'getPromptFiles',
    args: [input.bot.id],
    reason: '查询机器人当前实际生效的独立提示词相对路径列表',
  });
  return {
    id: input.bot.id,
    name: input.bot.name,
    model: input.bot.model,
    workspace: input.bot.workspace,
    systemPrompt: input.bot.systemPrompt,
    relayWorker,
    webhooks,
    feishu: resolveBotFeishuBinding({ config: input.config, bot: input.bot }),
    promptDir: 'prompts/',
    promptFiles,
  };
}

/**
 * 构造精简前端所需的功能与能力开关矩阵（动态联动 workspaces 与 checklist 插件在线状态）。
 * 建议英文：buildWebCapabilities
 * @param {{
 *   readonly workspaceEnabled: boolean,
 *   readonly checklistEnabled: boolean,
 * }} input 工作区与工作清单插件在线状态。
 * @returns {Record<string, boolean>} 能力布尔开关映射表。
 */
function 构造前端能力开关(input) {
  return {
    bots: true,
    workspace: input.workspaceEnabled,
    checklist: input.checklistEnabled,
    settings: true,
    guide: true,
    theme: true,
    // 以下 2 项由 CheckRuntimeProbes.js 能力门控探针显式断言恒为 false，保留以兼容既有探针契约。
    tasks: false,
    arch: false,
  };
}

/**
 * 注册健康探针、身份探测、偏好读写、机器人名单与配置快照路由。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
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
    const rootDir = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'root',
      reason: '读取数据根目录名称返回健康摘要',
    });
    const dbPath = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'store',
      key: 'dbPath',
      reason: '返回 SQLite 数据库文件路径',
    });
    const onlinePlugins = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'listOnlinePlugins',
      args: [],
      reason: '返回当前在线插件清单',
    });
    /**
     * 当前在线插件名称列表。
     * @type {string[]}
     */
    const pluginNames = [];
    for (const item of onlinePlugins) {
      pluginNames.push(item.name);
    }

    const nowDate = new Date();
    const busLogFile = `logs/${tracer.GetDailyLogFileName(nowDate)}`;
    const webLogFile = `logs/${traceClientLog.生成前端日志名称(nowDate)}`;
    const safeDbName = path.basename(dbPath);
    const workspaceEnabled = pluginNames.includes('workspaces');
    const checklistEnabled = pluginNames.includes('checklist');
    const enabledNavs = ['bots'];
    if (workspaceEnabled) {
      enabledNavs.push('workspace');
    }
    if (checklistEnabled) {
      enabledNavs.push('checklist');
    }

    const sourceStatus = devRoutes.resolveEffectiveSourceRoot({ bus });

    return {
      ok: true,
      project: 'jimubots',
      engine: 'fastify',
      sourceDir: 'src',
      sourceAvailable: sourceStatus.available,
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
      capabilities: 构造前端能力开关({ workspaceEnabled, checklistEnabled }),
    };
  });

  app.get('/api/programs', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    return companionProbe.probeCompanionPrograms();
  });

  app.get('/api/auth/me', async (req, reply) => {
    const config = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '探测当前请求登录态与身份',
    });
    const auth = httpAuth.checkHttpAuth({ req, config });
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
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const row = bus.CallFn({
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
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const patchPrefs = recordUtils.toPlainObject(body.preferences);
    const existingRow = bus.CallFn({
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
    bus.CallFn({
      from: 'ch_web_api',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql: upsertSql, params: ['default', JSON.stringify(merged), Date.now()] }],
      reason: '持久化前端引导与界面偏好至 SQLite',
    });
    return { ok: true, persisted: true, username: 'boss', preferences: merged };
  });

  app.get('/api/bots', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取 config.yaml 机器人配置清单',
    });
    /**
     * 丰富化后的机器人信息清单（含提示词相对路径、Webhook 与飞书脱敏摘要，绝无密钥与绝对路径）。
     * @type {Array<Record<string, unknown>>}
     */
    const bots = [];
    for (const bot of config.bots) {
      bots.push(buildRichBotProfile({ bus, config, bot }));
    }
    return { ok: true, bots };
  });

  app.patch('/api/bots/:botId', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });

    const paramsObj = recordUtils.toPlainObject(req.params);
    const botId = recordUtils.readStringField({ record: paramsObj, keys: ['botId'] });
    if (botId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'botId 不能为空' });
      return;
    }
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    /** 待提交给 Resources.updateBotConfig 的局部补丁 @type {Record<string, unknown>} */
    const patch = {};
    for (const key of ['name', 'model', 'workspace', 'systemPrompt', 'relayWorker', 'webhooks']) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
        patch[key] = body[key];
      }
    }
    if (Object.keys(patch).length === 0) {
      await reply.code(400).send({ ok: false, error: '至少需要提供一个可更新字段' });
      return;
    }

    try {
      const updatedBot = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'resources',
        fn: 'updateBotConfig',
        args: [{ botId, patch }],
        reason: '局部更新机器人配置并无损写回 config.yaml 后热重载生效',
      });
      const latestConfig = bus.ReadVal({
        from: 'ch_web_api',
        plugin: 'resources',
        key: 'config',
        reason: '读取热重载后的配置快照以组装最新机器人详情',
      });
      await reply.code(200).send({
        ok: true,
        bot: buildRichBotProfile({ bus, config: latestConfig, bot: updatedBot }),
      });
    } catch (err) {
      const statusCode = routeUtils.readErrorStatusCode(err);
      let httpStatus = 500;                                                    // 语义化 HTTP 错误状态码
      if (statusCode === 400 || statusCode === 404) {
        httpStatus = statusCode;
      }
      await reply.code(httpStatus).send({ ok: false, error: recordUtils.getErrorMessage(err) });
    }
  });

  app.get('/api/settings', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照并脱敏返还给设置面板',
    });
    return { ok: true, settings: httpAuth.脱敏配置对象({ value: config.raw }) };
  });

  app.post('/api/settings/reload', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const nextConfig = bus.CallFn({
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
      settings: httpAuth.脱敏配置对象({ value: nextConfig.raw }),
    };
  });

  app.patch('/api/settings/dev', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    /** @type {string | undefined} */
    let sourceDir;
    if (Object.prototype.hasOwnProperty.call(body, 'sourceDir')) {
      sourceDir = /** @type {string} */ (body.sourceDir);
    }
    if (sourceDir === undefined && Object.prototype.hasOwnProperty.call(body, 'source_dir')) {
      sourceDir = /** @type {string} */ (body.source_dir);
    }
    /** @type {string | undefined} */
    let editorPath;
    if (Object.prototype.hasOwnProperty.call(body, 'editorPath')) {
      editorPath = /** @type {string} */ (body.editorPath);
    }
    if (editorPath === undefined && Object.prototype.hasOwnProperty.call(body, 'editor_path')) {
      editorPath = /** @type {string} */ (body.editor_path);
    }

    try {
      bus.CallFn({
        from: 'ch_web_api',
        plugin: 'resources',
        fn: 'updateDevConfig',
        args: [{ sourceDir, editorPath }],
        reason: '更新开发源码目录与编辑器路径并热重载 config.yaml',
      });
      const nextConfig = bus.ReadVal({
        from: 'ch_web_api',
        plugin: 'resources',
        key: 'config',
        reason: '读取更新后的配置快照以返还脱敏设置与源码可用状态',
      });
      const sourceStatus = devRoutes.resolveEffectiveSourceRoot({ bus });
      await reply.code(200).send({
        ok: true,
        sourceAvailable: sourceStatus.available,
        settings: httpAuth.脱敏配置对象({ value: nextConfig.raw }),
      });
    } catch (err) {
      const statusCode = routeUtils.readErrorStatusCode(err);
      let httpStatus = 500;
      if (statusCode === 400 || statusCode === 404) {
        httpStatus = statusCode;
      }
      await reply.code(httpStatus).send({ ok: false, error: recordUtils.getErrorMessage(err) });
    }
  });

  app.post('/api/client-logs', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    if (!Array.isArray(body.entries)) {
      await reply.code(400).send({ ok: false, error: 'entries 必须为数组' });
      return;
    }

    const bounded = body.entries.slice(0, MAX_CLIENT_LOG_BATCH);
    /**
     * 格式化后的前端客户端日志文本行数组。
     * @type {string[]}
     */
    const lines = [];
    for (const rawItem of bounded) {
      if (!recordUtils.isPlainObject(rawItem)) {
        continue;
      }
      lines.push(traceClientLog.格式化前端日志行({ entry: rawItem, maxLineLength: MAX_CLIENT_LOG_LINE_LENGTH }));
    }

    const logsDir = bus.CallFn({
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
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const datePart = recordUtils.readStringField({ record: paramsObj, keys: ['date'] });
    const filePart = recordUtils.readStringField({ record: paramsObj, keys: ['file'] });
    if (!/^\d{8}$/u.test(datePart) || !/^[A-Za-z0-9_-]{4,80}\.json$/u.test(filePart)) {
      await reply.code(400).send({ ok: false, error: '非法的载荷快照路径参数' });
      return;
    }

    const logsDir = bus.CallFn({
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
      /**
       * 从快照文件反序列化出的脱敏 JSON 数据。
       * @type {unknown}
       */
      const parsedData = JSON.parse(rawText);
      await reply.code(200).send({ ok: true, relPath: `payloads/${datePart}/${filePart}`, data: parsedData });
    } catch {
      await reply.code(404).send({ ok: false, error: 'payload_not_found' });
    }
  });
}
