// @ts-check
/**
 * 积木 AI HTTP 渠道多工作区接口路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：提供工作区列表、创建、安全文件清单、工作区会话树形地图与发起/任意节点分叉 5 条 REST 路由；
 * 2. 边界收口：复用 RouteUtils.js 统一执行鉴权、插件在线检查与 HTTP 入口唯一一次长度上限校验，
 *    且对全部异常执行宿主机绝对路径擦除，绝不向外泄露本机目录。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as routeUtils from './RouteUtils.js';

/** 默认工作区会话地图返回节点上限。 */
const DEFAULT_WORKSPACE_MAP_LIMIT = 200;

/** 允许单次请求的最大地图节点上限。 */
const MAX_WORKSPACE_MAP_LIMIT = 400;

/** 创建工作区显示名称最大长度（入口唯一校验点）。 */
const MAX_WS_NAME_LENGTH = 80;

/** 创建工作区描述文本最大长度（入口唯一校验点）。 */
const MAX_WS_DESC_LENGTH = 500;

/** 机器人/模型/发言人/分叉 ID 等标识字段最大长度（入口唯一校验点）。 */
const MAX_WS_FIELD_LENGTH = 128;

/** 文件清单相对子路径最大长度（前置拦截超长路径触发 ENAMETOOLONG）。 */
const MAX_WS_SUBPATH_LENGTH = 512;

/** 工作区会话首条消息正文最大长度（入口唯一校验点）。 */
const MAX_WS_TEXT_LENGTH = 32768;

/** 匹配 Windows 盘符、UNC 与 POSIX 系统绝对路径的脱敏正则。 */
const ABS_PATH_SANITIZE_RE = new RegExp(
  [
    '[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);

/** 明确允许对外透传安全提示的 4xx 状态码集合。 */
const SAFE_CLIENT_STATUS_CODES = new Set([400, 404, 409]);

/**
 * 擦除异常文本中的宿主机绝对路径片段。
 * @param {string} rawText 原始文本。
 * @returns {string} 脱敏后的安全文本。
 */
function stripHostPaths(rawText) {
  return rawText.replace(ABS_PATH_SANITIZE_RE, '<path>');
}

/**
 * 将工作区业务错误映射为语义准确的 HTTP 状态码，并彻底擦除未知底层异常中的宿主机绝对路径。
 * @param {unknown} err 捕获的错误对象。
 * @returns {{ readonly statusCode: number, readonly errorText: string }} 状态码与安全错误文本。
 */
function mapWorkspaceError(err) {
  const rawMsg = recordUtils.getErrorMessage(err);                             // 原始异常文本
  const safeMsg = stripHostPaths(rawMsg);                                      // 擦除宿主机路径后的安全文本
  let errCode = '';                                                            // 底层系统/SQLite 错误码
  if (typeof err === 'object' && err !== null) {
    /** 反射读取异常对象上的系统错误码 @type {unknown} */
    const rawCode = Reflect.get(err, 'code');
    if (typeof rawCode === 'string') {
      errCode = rawCode;
    }
  }
  const explicitStatus = routeUtils.readErrorStatusCode(err);                  // 显式附着的 HTTP 状态码

  if (explicitStatus === 401) {
    return { statusCode: 401, errorText: '未授权的远端请求' };
  }
  if (errCode === 'ENAMETOOLONG') {
    return { statusCode: 400, errorText: '路径长度超出系统允许上限' };
  }
  if (errCode.startsWith('E') || errCode.startsWith('SQLITE_')) {
    console.error(`[ch_web_api/workspaces] system error (${errCode}): ${safeMsg}`);
    return { statusCode: 500, errorText: '工作区内部处理失败，请稍后重试' };
  }
  if (SAFE_CLIENT_STATUS_CODES.has(explicitStatus)) {
    return { statusCode: explicitStatus, errorText: safeMsg };
  }

  // 优先匹配「不存在/未找到」，避免路径或名称含「已存在」时误判为 409。
  if (rawMsg.includes('不存在') || rawMsg.includes('未找到')) {
    return { statusCode: 404, errorText: safeMsg };
  }
  if (rawMsg.includes('已存在') || rawMsg.includes('禁止跨工作区') || rawMsg.includes('已归档')) {
    return { statusCode: 409, errorText: safeMsg };
  }
  if (
    rawMsg.includes('非法')
    || rawMsg.includes('禁止')
    || rawMsg.includes('不能为空')
    || rawMsg.includes('无效')
    || rawMsg.includes('必须为')
    || rawMsg.includes('越界')
    || rawMsg.includes('逃逸')
    || rawMsg.includes('层级过深')
    || rawMsg.includes('不是目录')
    || rawMsg.includes('缺少 model')
    || rawMsg.includes('超出限制')
  ) {
    return { statusCode: 400, errorText: safeMsg };
  }

  console.error(`[ch_web_api/workspaces] internal error: ${safeMsg}`);
  return { statusCode: 500, errorText: '工作区内部处理失败，请稍后重试' };
}

/**
 * 注册全部 `/api/workspaces*` HTTP 路由（统一鉴权、入口唯一一次长度边界校验与 100% 异常脱敏收口）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerWorkspaceRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册工作区路由(deps) {
  const app = deps.app;                                                        // Fastify HTTP 实例引用
  const bus = deps.bus;                                                        // 强类型总线门面引用
  const workspaceGuardInput = { pluginName: 'workspaces', unavailableError: 'workspaces_unavailable' };

  //==========================================================
  //  1. 工作区列表与新建路由（GET / POST /api/workspaces）
  //==========================================================
  app.get('/api/workspaces', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...workspaceGuardInput });
      if (!ready) return;

      const workspaces = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'listWorkspaces',
        args: [],
        reason: '读取多工作区摘要列表与关联会话统计',
      });
      await reply.code(200).send({ ok: true, workspaces });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.post('/api/workspaces', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...workspaceGuardInput });
      if (!ready) return;

      const body = recordUtils.toPlainObject(req.body);
      let id = routeUtils.readOptionalBodyString({
        body, keys: ['id'], maxLength: MAX_WS_FIELD_LENGTH, label: 'id', trimNonEmpty: true,
      });
      if (id === undefined) id = '';
      const name = routeUtils.readOptionalBodyString({
        body, keys: ['name', 'title'], maxLength: MAX_WS_NAME_LENGTH, label: 'name', trimNonEmpty: true,
      });
      const description = routeUtils.readOptionalBodyString({
        body, keys: ['description'], maxLength: MAX_WS_DESC_LENGTH, label: 'description', trimNonEmpty: true,
      });
      const defaultBotId = routeUtils.readOptionalBodyString({
        body,
        keys: ['defaultBotId', 'default_bot_id'],
        maxLength: MAX_WS_FIELD_LENGTH,
        label: 'defaultBotId',
        trimNonEmpty: true,
      });

      const workspace = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'createWorkspace',
        args: [{ id, name, description, defaultBotId }],
        reason: 'HTTP 请求安全创建新工作区目录与记录',
      });
      await reply.code(201).send({ ok: true, workspace });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  2. 工作区安全文件清单与树形会话地图路由（GET /files & /sessions/map）
  //==========================================================
  app.get('/api/workspaces/:workspaceId/files', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...workspaceGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);
      const queryObj = recordUtils.toPlainObject(req.query);
      const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
      const subPath = routeUtils.readScalarQueryString({
        query: queryObj,
        key: 'path',
        maxLength: MAX_WS_SUBPATH_LENGTH,
      });

      const result = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'listWorkspaceFiles',
        args: [{ workspaceId, subPath }],
        reason: '安全读取工作区相对文件与目录清单',
      });
      await reply.code(200).send({ ok: true, ...result });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.get('/api/workspaces/:workspaceId/sessions/map', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...workspaceGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);
      const queryObj = recordUtils.toPlainObject(req.query);
      const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
      const rawLimit = routeUtils.readScalarQueryString({ query: queryObj, key: 'limit', maxLength: 16 });
      let limit = DEFAULT_WORKSPACE_MAP_LIMIT;                                 // 本次工作区地图节点返回上限
      if (rawLimit !== undefined && rawLimit.trim().length > 0) {
        const parsedLimit = Number(rawLimit.trim());
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
          throw routeUtils.createRouteError({ statusCode: 400, message: '查询参数 limit 必须为正整数' });
        }
        limit = Math.min(parsedLimit, MAX_WORKSPACE_MAP_LIMIT);
      }
      const rawIncludeArchived = routeUtils.readScalarQueryString({
        query: queryObj,
        key: 'includeArchived',
        maxLength: 16,
      });
      let includeArchived = false;                                             // 是否包含已归档隐藏会话
      if (rawIncludeArchived !== undefined) {
        const normFlag = rawIncludeArchived.trim().toLowerCase();
        includeArchived = normFlag === '1' || normFlag === 'true';
      }

      const mapResult = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'buildWorkspaceSessionMap',
        args: [{ workspaceId, limit, includeArchived }],
        reason: '组装工作区内全部会话的树形分层地图快照',
      });
      await reply.code(200).send(mapResult);
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  3. 工作区新开会话与任意节点分叉路由（POST /sessions）
  //==========================================================
  app.post('/api/workspaces/:workspaceId/sessions', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...workspaceGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);
      const body = recordUtils.toPlainObject(req.body);
      const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
      let text = routeUtils.readOptionalBodyString({
        body, keys: ['text', 'message'], maxLength: MAX_WS_TEXT_LENGTH, label: 'text', trimNonEmpty: true,
      });
      if (text === undefined) text = '';
      const botId = routeUtils.readOptionalBodyString({
        body, keys: ['botId', 'bot'], maxLength: MAX_WS_FIELD_LENGTH, label: 'botId', trimNonEmpty: true,
      });
      const model = routeUtils.readOptionalBodyString({
        body, keys: ['model'], maxLength: MAX_WS_FIELD_LENGTH, label: 'model', trimNonEmpty: true,
      });
      const kind = routeUtils.readOptionalBodyString({
        body, keys: ['kind'], maxLength: 32, label: 'kind', trimNonEmpty: true,
      });
      const forkFromSessionId = routeUtils.readOptionalBodyString({
        body, keys: ['forkFromSessionId'], maxLength: 64, label: 'forkFromSessionId', trimNonEmpty: true,
      });
      const sender = routeUtils.readOptionalBodyString({
        body, keys: ['sender'], maxLength: MAX_WS_FIELD_LENGTH, label: 'sender', trimNonEmpty: true,
      });
      const rawThinkingEffort = routeUtils.readOptionalBodyString({
        body,
        keys: ['thinkingEffort'],
        maxLength: 32,
        label: 'thinkingEffort',
        trimNonEmpty: true,
      });
      const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawThinkingEffort });

      const sourceLocation = tracer.ResolveEntryLocation('POST /api/workspaces/:workspaceId/sessions');
      const started = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'startOrForkSession',
        args: [
          {
            workspaceId,
            text,
            botId,
            model,
            kind,
            forkFromSessionId,
            sender,
            thinkingEffort,
            entryTrace: {
              channel: 'workspace',
              endpoint: 'POST /api/workspaces/:workspaceId/sessions',
              handler: 'WorkspaceRoutes.postWorkspaceSession',
              sourceLocation,
              callChain: ['WorkspaceRoutes.postWorkspaceSession', 'workspaces.startOrForkSession'],
            },
          },
        ],
        reason: 'HTTP 请求在工作区内发起根会话或从任意节点分叉新并发会话',
      });
      await reply.code(202).send({ ok: true, accepted: true, ...started });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });
}
