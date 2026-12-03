// @ts-check
/**
 * 积木 AI HTTP 渠道多工作区接口模块（归属 ch_web_api 插件目录）：
 * 提供工作区列表、创建、安全文件清单、工作区会话树形地图与发起/任意节点分叉 5 条 REST 路由；
 * 全量校验本机/Bearer 鉴权且绝不向响应体泄露任何宿主机绝对路径。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as traceFormat from '../../utils/TraceFormat.js';
import * as chatHelpers from './ChatHelpers.js';

/** 默认工作区会话地图返回节点上限。 */
const DEFAULT_WORKSPACE_MAP_LIMIT = 200;

/** 允许单次请求的最大地图节点上限。 */
const MAX_WORKSPACE_MAP_LIMIT = 400;

/** 创建工作区显示名称最大长度。 */
const MAX_WS_NAME_LENGTH = 80;

/** 创建工作区描述文本最大长度。 */
const MAX_WS_DESC_LENGTH = 500;

/** 机器人/模型/发言人/分叉 ID 等标识字段最大长度。 */
const MAX_WS_FIELD_LENGTH = 128;

/** 文件清单相对子路径最大长度（前置拦截超长路径触发 ENAMETOOLONG）。 */
const MAX_WS_SUBPATH_LENGTH = 512;

/** 工作区会话首条消息正文最大长度。 */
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
const SAFE_CLIENT_STATUS_CODES = new Set([400, 404, 409, 429]);

/**
 * 擦除异常文本中的宿主机绝对路径片段。
 * @param {string} rawText 原始文本。
 * @returns {string} 脱敏后的安全文本。
 */
function stripHostPaths(rawText) {
  return rawText.replace(ABS_PATH_SANITIZE_RE, '<path>');
}

/**
 * 构造携带指定 HTTP 状态码的路由校验错误。
 * @param {{ readonly statusCode: number, readonly message: string }} input 状态码与安全提示。
 * @returns {Error & { statusCode: number }} 错误实例。
 */
function createRouteError(input) {
  const err = /** @type {Error & { statusCode: number }} */ (new Error(input.message));
  err.statusCode = input.statusCode;
  return err;
}

/**
 * 检查 workspaces 服务是否已挂载在线。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面依赖。
 * @returns {boolean} 已挂载且在线时返回 true。
 */
function 是否工作区服务在线(input) {
  const onlinePlugins = input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'listOnlinePlugins',
    args: [],
    reason: '查询在线插件清单判断 workspaces 是否已挂载',
  });
  return onlinePlugins.some((item) => item.name === 'workspaces' && item.state === 'ok');
}

/**
 * 将工作区业务错误映射为语义准确的 HTTP 状态码，并彻底擦除未知底层异常中的宿主机绝对路径。
 * @param {unknown} err 捕获的错误对象。
 * @returns {{ readonly statusCode: number, readonly errorText: string }} 状态码与安全错误文本。
 */
function mapWorkspaceError(err) {
  const rawMsg = recordUtils.getErrorMessage(err);
  const safeMsg = stripHostPaths(rawMsg);
  let errCode = '';
  let explicitStatus = 0;
  if (typeof err === 'object' && err !== null) {
    /** @type {unknown} */
    const rawCode = Reflect.get(err, 'code');
    if (typeof rawCode === 'string') errCode = rawCode;
    /** @type {unknown} */
    const rawStatus = Reflect.get(err, 'statusCode');
    if (typeof rawStatus === 'number' && Number.isInteger(rawStatus)) explicitStatus = rawStatus;
  }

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
  if (rawMsg.includes('已达上限')) {
    return { statusCode: 429, errorText: safeMsg };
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
    || rawMsg.includes('不是有效目录')
    || rawMsg.includes('缺少 model')
    || rawMsg.includes('超出限制')
  ) {
    return { statusCode: 400, errorText: safeMsg };
  }

  console.error(`[ch_web_api/workspaces] internal error: ${safeMsg}`);
  return { statusCode: 500, errorText: '工作区内部处理失败，请稍后重试' };
}

/**
 * 从请求体安全读取可选非空字符串字段并校验最大字符上限。
 * @param {{
 *   readonly body: Record<string, unknown>,
 *   readonly keys: readonly string[],
 *   readonly maxLength: number,
 *   readonly label: string,
 * }} input 请求体、候选键名、最大长度与中文字段名。
 * @returns {string | undefined} 非空文本或 undefined。
 */
function readOptionalBoundedString(input) {
  for (const key of input.keys) {
    const rawVal = input.body[key];
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'string') {
      throw createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为字符串` });
    }
    if (rawVal.length > input.maxLength) {
      throw createRouteError({
        statusCode: 400,
        message: `参数 ${input.label} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
      });
    }
    const trimmed = rawVal.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/**
 * 从请求体读取必填文本字段并提前拦截超长输入（不截断或吞并超长文本）。
 * @param {{
 *   readonly body: Record<string, unknown>,
 *   readonly keys: readonly string[],
 *   readonly maxLength: number,
 *   readonly label: string,
 * }} input 请求体、候选键名、最大长度与字段名称。
 * @returns {string} 裁剪后的文本（为空串时由下游或路由校验拒绝）。
 */
function readRequiredBoundedString(input) {
  for (const key of input.keys) {
    const rawVal = input.body[key];
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'string') {
      throw createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为字符串` });
    }
    if (rawVal.length > input.maxLength) {
      throw createRouteError({
        statusCode: 400,
        message: `参数 ${input.label} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
      });
    }
    const trimmed = rawVal.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

/**
 * 从 Fastify query 安全读取单个标量字符串（显式拦截重复多值数组参数与超长路径，不擅自 trim）。
 * @param {{
 *   readonly query: Record<string, unknown>,
 *   readonly key: string,
 *   readonly maxLength: number,
 * }} input 查询参数对象、键名与最大长度。
 * @returns {string | undefined} 原始标量字符串或 undefined。
 */
function readScalarQueryString(input) {
  const rawVal = input.query[input.key];
  if (rawVal === undefined) return undefined;
  if (Array.isArray(rawVal) || typeof rawVal !== 'string') {
    throw createRouteError({ statusCode: 400, message: `查询参数 ${input.key} 格式非法，禁止重复多值参数` });
  }
  if (rawVal.length > input.maxLength) {
    throw createRouteError({
      statusCode: 400,
      message: `查询参数 ${input.key} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
    });
  }
  return rawVal;
}

/**
 * 注册全部 `/api/workspaces*` HTTP 路由（统一鉴权、入参边界校验与 100% 异常脱敏收口）。
 * 建议英文：registerWorkspaceRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册工作区路由(deps) {
  const app = deps.app;
  const bus = deps.bus;

  app.get('/api/workspaces', async (req, reply) => {
    try {
      chatHelpers.assertSessionRequestAuthorized({ bus, req });
      if (!是否工作区服务在线({ bus })) {
        await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
        return;
      }

      const workspaces = await bus.callFn({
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
      chatHelpers.assertSessionRequestAuthorized({ bus, req });
      if (!是否工作区服务在线({ bus })) {
        await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
        return;
      }

      const body = recordUtils.toPlainObject(req.body);
      const id = readRequiredBoundedString({
        body, keys: ['id'], maxLength: MAX_WS_FIELD_LENGTH, label: 'id',
      });
      const name = readOptionalBoundedString({
        body, keys: ['name', 'title'], maxLength: MAX_WS_NAME_LENGTH, label: 'name',
      });
      const description = readOptionalBoundedString({
        body, keys: ['description'], maxLength: MAX_WS_DESC_LENGTH, label: 'description',
      });
      const defaultBotId = readOptionalBoundedString({
        body, keys: ['defaultBotId', 'default_bot_id'], maxLength: MAX_WS_FIELD_LENGTH, label: 'defaultBotId',
      });

      const workspace = await bus.callFn({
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

  app.get('/api/workspaces/:workspaceId/files', async (req, reply) => {
    try {
      chatHelpers.assertSessionRequestAuthorized({ bus, req });
      if (!是否工作区服务在线({ bus })) {
        await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
        return;
      }

      const paramsObj = recordUtils.toPlainObject(req.params);
      const queryObj = recordUtils.toPlainObject(req.query);
      const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
      const subPath = readScalarQueryString({
        query: queryObj,
        key: 'path',
        maxLength: MAX_WS_SUBPATH_LENGTH,
      });

      const result = await bus.callFn({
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
      chatHelpers.assertSessionRequestAuthorized({ bus, req });
      if (!是否工作区服务在线({ bus })) {
        await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
        return;
      }

      const paramsObj = recordUtils.toPlainObject(req.params);
      const queryObj = recordUtils.toPlainObject(req.query);
      const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
      const rawLimit = readScalarQueryString({ query: queryObj, key: 'limit', maxLength: 16 });
      let limit = DEFAULT_WORKSPACE_MAP_LIMIT;
      if (rawLimit !== undefined && rawLimit.trim().length > 0) {
        const parsedLimit = Number(rawLimit.trim());
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
          throw createRouteError({ statusCode: 400, message: '查询参数 limit 必须为正整数' });
        }
        limit = Math.min(parsedLimit, MAX_WORKSPACE_MAP_LIMIT);
      }

      const mapResult = await bus.callFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'buildWorkspaceSessionMap',
        args: [{ workspaceId, limit }],
        reason: '组装工作区内全部会话的树形分层地图快照',
      });
      await reply.code(200).send(mapResult);
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.post('/api/workspaces/:workspaceId/sessions', async (req, reply) => {
    try {
      chatHelpers.assertSessionRequestAuthorized({ bus, req });
      if (!是否工作区服务在线({ bus })) {
        await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
        return;
      }

      const paramsObj = recordUtils.toPlainObject(req.params);
      const body = recordUtils.toPlainObject(req.body);
      const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
      const text = readRequiredBoundedString({
        body, keys: ['text', 'message'], maxLength: MAX_WS_TEXT_LENGTH, label: 'text',
      });
      const botId = readOptionalBoundedString({
        body, keys: ['botId', 'bot'], maxLength: MAX_WS_FIELD_LENGTH, label: 'botId',
      });
      const model = readOptionalBoundedString({
        body, keys: ['model'], maxLength: MAX_WS_FIELD_LENGTH, label: 'model',
      });
      const kind = readOptionalBoundedString({
        body, keys: ['kind'], maxLength: 32, label: 'kind',
      });
      const forkFromSessionId = readOptionalBoundedString({
        body, keys: ['forkFromSessionId'], maxLength: 64, label: 'forkFromSessionId',
      });
      const sender = readOptionalBoundedString({
        body, keys: ['sender'], maxLength: MAX_WS_FIELD_LENGTH, label: 'sender',
      });

      const sourceLocation = traceFormat.捕捉入口源码位置();
      const started = await bus.callFn({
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
