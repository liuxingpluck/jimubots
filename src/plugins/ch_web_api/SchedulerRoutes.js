// @ts-check
/**
 * 积木 AI HTTP 渠道后台定时扫描路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：注册 5 条极简 `/api/scheduler/jobs*` REST 路由（列表、创建、局部更新、删除、手动立即试跑）；
 * 2. 边界收口：复用 RouteUtils.js 统一执行鉴权、scheduler 插件在线守卫、错误构造与字符串入参读取；
 * 3. 核心导出：注册定时任务路由（由 src/plugins/ch_web_api/Index.js 在构造期路由装配阶段调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as routeUtils from './RouteUtils.js';

/**
 * 读取请求体中的可选正整数分钟数字段（支持驼峰与下划线别名，非法时抛出 400）。
 * @param {{
 *   readonly body: Record<string, unknown>,
 *   readonly keys: readonly string[],
 *   readonly label: string,
 * }} input 请求体、候选键名列表与字段标签。
 * @returns {number | undefined} 合法正整数或 undefined。
 */
function readOptionalIntervalMinutes(input) {
  for (const key of input.keys) {
    const rawVal = input.body[key];                                           // 候选间隔分钟数字段原值
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'number' || !Number.isInteger(rawVal) || rawVal < 1) {
      throw routeUtils.createRouteError({
        statusCode: 400,
        message: `参数 ${input.label} 必须为不小于 1 的整数`,
      });
    }
    return rawVal;
  }
  return undefined;
}

/**
 * 解析查询参数中的可选 enabled 布尔值（支持 true/false/1/0，非法值抛出 400）。
 * @param {string | undefined} rawEnabled 标量查询参数原始值。
 * @returns {boolean | undefined} 解析后的布尔值或 undefined。
 */
function parseOptionalEnabledQuery(rawEnabled) {
  if (rawEnabled === undefined || rawEnabled.trim().length === 0) return undefined;

  const lower = rawEnabled.trim().toLowerCase();                              // 规整小写后的查询值
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'false' || lower === '0') return false;

  throw routeUtils.createRouteError({ statusCode: 400, message: '查询参数 enabled 必须为 true 或 false' });
}

/**
 * 注册全部 5 条极简 `/api/scheduler/jobs*` REST 路由（列表、新建、更新、删除、手动试跑）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerSchedulerRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify HTTP 实例与强类型总线门面。
 * @returns {void} 无返回值。
 */
export function 注册定时任务路由(deps) {
  const app = deps.app;                                                       // Fastify HTTP 路由注册实例
  const bus = deps.bus;                                                       // 强类型总线显式门面实例
  const schedulerGuardInput = { pluginName: 'scheduler', unavailableError: 'scheduler_unavailable' };
  const schedulerErrCfg = {
    fallbackMessage: '定时任务内部处理失败，请稍后重试',
    extraBadRequestHints: ['未指定模型'],
  };

  //==========================================================
  //  1. 定时任务列表查询路由（GET /api/scheduler/jobs）
  //==========================================================
  app.get('/api/scheduler/jobs', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...schedulerGuardInput });
      if (!ready) return;

      const queryObj = recordUtils.toPlainObject(req.query);                  // 规范化查询参数对象
      const rawEnabled = routeUtils.readScalarQueryString({ query: queryObj, key: 'enabled' });
      const enabled = parseOptionalEnabledQuery(rawEnabled);                  // 可选启停过滤条件
      const workspaceId = routeUtils.readScalarQueryString({ query: queryObj, key: 'workspaceId' });
      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'scheduler',
        fn: 'listJobs',
        args: [{ enabled, workspaceId }],
        reason: 'HTTP 请求列出后台定时扫描任务规则',
      });
      await reply.code(200).send(result);
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...schedulerErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  2. 新建定时任务路由（POST /api/scheduler/jobs）
  //==========================================================
  app.post('/api/scheduler/jobs', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...schedulerGuardInput });
      if (!ready) return;

      const body = recordUtils.toPlainObject(req.body);                       // 规范化新建任务请求体
      const name = routeUtils.readOptionalBodyString({ body, keys: ['name'], label: 'name' });
      if (name === undefined || name.trim().length === 0) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '定时任务名称不能为空' });
      }
      const intervalMinutes = readOptionalIntervalMinutes({
        body,
        keys: ['intervalMinutes', 'interval_minutes'],
        label: 'intervalMinutes',
      });
      if (intervalMinutes === undefined) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '参数 intervalMinutes 不能为空' });
      }
      const prompt = routeUtils.readOptionalBodyString({ body, keys: ['prompt'], label: 'prompt' });
      if (prompt === undefined || prompt.trim().length === 0) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '定时任务指令 prompt 不能为空' });
      }
      const workspaceId = routeUtils.readOptionalBodyString({
        body,
        keys: ['workspaceId', 'workspace_id'],
        label: 'workspaceId',
        nullAsEmpty: true,
      });
      const botId = routeUtils.readOptionalBodyString({
        body,
        keys: ['botId', 'bot_id'],
        label: 'botId',
        nullAsEmpty: true,
      });
      const model = routeUtils.readOptionalBodyString({
        body,
        keys: ['model'],
        label: 'model',
        nullAsEmpty: true,
      });
      const createdFromSessionId = routeUtils.readOptionalBodyString({
        body,
        keys: ['createdFromSessionId', 'created_from_session_id'],
        label: 'createdFromSessionId',
      });
      const enabled = routeUtils.readOptionalBoolean({ body, key: 'enabled' });

      const job = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'scheduler',
        fn: 'createJob',
        args: [{ name, intervalMinutes, prompt, workspaceId, botId, model, createdFromSessionId, enabled }],
        reason: 'HTTP 请求新建后台定时扫描任务',
      });
      await reply.code(201).send({ ok: true, job });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...schedulerErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  3. 局部更新与启停切换路由（PATCH /api/scheduler/jobs/:id）
  //==========================================================
  app.patch('/api/scheduler/jobs/:id', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...schedulerGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const body = recordUtils.toPlainObject(req.body);                       // 规范化局部更新请求体
      const id = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const name = routeUtils.readOptionalBodyString({ body, keys: ['name'], label: 'name' });
      const intervalMinutes = readOptionalIntervalMinutes({
        body,
        keys: ['intervalMinutes', 'interval_minutes'],
        label: 'intervalMinutes',
      });
      const prompt = routeUtils.readOptionalBodyString({ body, keys: ['prompt'], label: 'prompt' });
      const workspaceId = routeUtils.readOptionalBodyString({
        body,
        keys: ['workspaceId', 'workspace_id'],
        label: 'workspaceId',
        nullAsEmpty: true,
      });
      const botId = routeUtils.readOptionalBodyString({
        body,
        keys: ['botId', 'bot_id'],
        label: 'botId',
        nullAsEmpty: true,
      });
      const model = routeUtils.readOptionalBodyString({
        body,
        keys: ['model'],
        label: 'model',
        nullAsEmpty: true,
      });
      const enabled = routeUtils.readOptionalBoolean({ body, key: 'enabled' });

      const job = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'scheduler',
        fn: 'updateJob',
        args: [{ id, name, intervalMinutes, prompt, workspaceId, botId, model, enabled }],
        reason: 'HTTP 请求局部更新后台定时扫描任务',
      });
      await reply.code(200).send({ ok: true, job });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...schedulerErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  4. 删除定时任务路由（DELETE /api/scheduler/jobs/:id）
  //==========================================================
  app.delete('/api/scheduler/jobs/:id', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...schedulerGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const id = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'scheduler',
        fn: 'deleteJob',
        args: [id],
        reason: 'HTTP 请求删除后台定时扫描任务',
      });
      await reply.code(200).send({ ok: true, deleted: result.deleted, id: result.id });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...schedulerErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  5. 手动立即试跑路由（POST /api/scheduler/jobs/:id/run）
  //==========================================================
  app.post('/api/scheduler/jobs/:id/run', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...schedulerGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const id = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'scheduler',
        fn: 'triggerJobNow',
        args: [id],
        reason: 'HTTP 请求手动立即试跑指定后台定时任务',
      });
      await reply.code(200).send(result);
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...schedulerErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });
}
