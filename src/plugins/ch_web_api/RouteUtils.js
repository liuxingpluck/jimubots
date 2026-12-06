// @ts-check
/**
 * 积木 AI HTTP 渠道公共路由样板辅助工具（归属 ch_web_api 插件目录）：
 * 1. 核心职责：统一收口带状态码的路由错误构造、错误状态码提取、插件在线前置守卫（鉴权 + 503），
 *    以及请求体/查询字符串与布尔字段有界读取，避免各业务路由文件重复造轮子；
 * 2. 核心导出：createRouteError / readErrorStatusCode / isPluginOnline / guardPluginRoute /
 *    readOptionalBodyString / readOptionalBoolean / readScalarQueryString。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';

/** 默认归属 400 参数错误的业务提示关键词列表。 */
const DEFAULT_BAD_REQUEST_HINTS = ['不能为空', '必须为', '非法'];

/**
 * 构造携带指定 HTTP 状态码的路由参数或业务错误。
 * 调用方：由 WorkspaceRoutes.js、ChecklistRoutes.js 及本文件入参校验函数调用。
 * @param {{ readonly statusCode: number, readonly message: string }} input HTTP 状态码与安全中文提示。
 * @returns {Error & { statusCode: number }} 附带 statusCode 属性的错误实例。
 */
export function createRouteError(input) {
  const err = /** @type {Error & { statusCode: number }} */ (new Error(input.message));
  err.statusCode = input.statusCode;
  return err;
}

/**
 * 从未知异常对象中提取显式附着的整数 HTTP 状态码（不存在或非整数时返回 0）。
 * 调用方：由 WorkspaceRoutes.js（mapWorkspaceError）与本文件 mapPluginRouteError 调用。
 * @param {unknown} err 捕获的未知异常值。
 * @returns {number} 整数状态码或 0。
 */
export function readErrorStatusCode(err) {
  if (typeof err !== 'object' || err === null) return 0;

  /** 反射读取异常对象上的可选状态码字段 @type {unknown} */
  const rawStatus = Reflect.get(err, 'statusCode');
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus)) return rawStatus;

  return 0;
}

/**
 * 统一将插件业务或参数校验异常映射为语义准确的 HTTP 状态码与安全错误文本。
 * 调用方：由 ChecklistRoutes.js 与 SchedulerRoutes.js 全部路由错误处理调用。
 * @param {{
 *   readonly err: unknown,
 *   readonly fallbackMessage: string,
 *   readonly extraBadRequestHints?: readonly string[],
 * }} input 捕获的未知异常、500 兜底文案与可选附加 400 关键词数组。
 * @returns {{ readonly statusCode: number, readonly errorText: string }} 映射后的 HTTP 状态码与错误文案。
 */
export function mapPluginRouteError(input) {
  const rawMsg = recordUtils.getErrorMessage(input.err);                       // 原始异常文本摘要
  const explicitStatus = readErrorStatusCode(input.err);                       // 显式附着在异常上的状态码

  if (explicitStatus === 401) {
    return { statusCode: 401, errorText: '未授权的远端请求' };
  }
  if (explicitStatus === 400 || explicitStatus === 404) {
    return { statusCode: explicitStatus, errorText: rawMsg };
  }
  if (rawMsg.includes('不存在') || rawMsg.includes('未找到')) {
    return { statusCode: 404, errorText: rawMsg };
  }

  let hints = DEFAULT_BAD_REQUEST_HINTS;
  if (input.extraBadRequestHints !== undefined && input.extraBadRequestHints.length > 0) {
    hints = [...DEFAULT_BAD_REQUEST_HINTS, ...input.extraBadRequestHints];
  }
  if (hints.some((token) => rawMsg.includes(token))) {
    return { statusCode: 400, errorText: rawMsg };
  }

  return { statusCode: 500, errorText: input.fallbackMessage };
}

/**
 * 统一经 resources.isPluginOnline 查询目标插件当前是否已挂载在线。
 * 调用方：由 FeishuRoutes.js、RelayHelpers.js 及本文件 guardPluginRoute 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly pluginName: string,
 *   readonly reason?: string,
 * }} input 总线门面、目标插件名称与可选日志理由。
 * @returns {boolean} 插件已挂载且状态为 ok 时返回 true。
 */
export function isPluginOnline(input) {
  let reason = `检查 ${input.pluginName} 插件服务当前是否已挂载在线`;            // 总线调用中文理由
  if (input.reason !== undefined && input.reason.trim().length > 0) {
    reason = input.reason.trim();
  }
  return input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'isPluginOnline',
    args: [input.pluginName],
    reason,
  });
}

/**
 * 统一执行 HTTP 请求鉴权（本机放行 / 远端 Bearer 401）与插件在线检查（离线时直接回复 503）。
 * 调用方：由 WorkspaceRoutes.js 与 ChecklistRoutes.js 全部路由入口调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly req: import('fastify').FastifyRequest,
 *   readonly reply: import('fastify').FastifyReply,
 *   readonly pluginName: string,
 *   readonly unavailableError: string,
 * }} input 总线门面、请求/响应对象、目标插件名与 503 不可用错误码。
 * @returns {Promise<boolean>} 鉴权通过且插件在线返回 true；已发送 503 响应返回 false。
 */
export async function guardPluginRoute(input) {
  httpAuth.assertSessionRequestAuthorized({ bus: input.bus, req: input.req });
  if (!isPluginOnline({ bus: input.bus, pluginName: input.pluginName })) {
    await input.reply.code(503).send({ ok: false, error: input.unavailableError });
    return false;
  }
  return true;
}

/**
 * 从请求体安全读取可选字符串字段（支持多别名、类型拦截、null 转空串与可选最大长度上限，入口统一校验一次）。
 * 调用方：由 WorkspaceRoutes.js（开启 trimNonEmpty + maxLength）、SchedulerRoutes.js 与 ChecklistRoutes.js 调用。
 * @param {{
 *   readonly body: Record<string, unknown>,
 *   readonly keys: readonly string[],
 *   readonly label: string,
 *   readonly maxLength?: number,
 *   readonly trimNonEmpty?: boolean,
 *   readonly nullAsEmpty?: boolean,
 * }} input 请求体、候选键名列表、中文字段标签、可选最大字符上限、是否裁剪空白及 null 是否转为清空空串。
 * @returns {string | undefined} 校验通过的字符串值或 undefined。
 */
export function readOptionalBodyString(input) {
  for (const key of input.keys) {
    const rawVal = input.body[key];                                            // 请求体中候选键对应的原始值
    if (rawVal === undefined) {
      continue;
    }
    if (rawVal === null) {
      if (input.nullAsEmpty === true) return '';
      continue;
    }
    if (typeof rawVal !== 'string') {
      throw createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为字符串` });
    }
    if (input.maxLength !== undefined && rawVal.length > input.maxLength) {
      throw createRouteError({
        statusCode: 400,
        message: `参数 ${input.label} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
      });
    }
    if (input.trimNonEmpty === true) {
      const trimmed = rawVal.trim();                                           // 去除首尾空白后的字段文本
      if (trimmed.length > 0) return trimmed;
      continue;
    }
    return rawVal;
  }
  return undefined;
}

/**
 * 从请求体安全读取可选布尔值字段（未传或为 null 返回 undefined，非布尔值时抛出 400）。
 * 调用方：由 ChecklistRoutes.js 与 SchedulerRoutes.js 写路由入参解析调用。
 * @param {{ readonly body: Record<string, unknown>, readonly key: string }} input 请求体与字段键名。
 * @returns {boolean | undefined} 布尔值或 undefined。
 */
export function readOptionalBoolean(input) {
  const rawVal = input.body[input.key];                                        // 请求体原始布尔字段值
  if (rawVal === undefined || rawVal === null) return undefined;
  if (typeof rawVal !== 'boolean') {
    throw createRouteError({ statusCode: 400, message: `参数 ${input.key} 必须为布尔值` });
  }
  return rawVal;
}

/**
 * 从 Fastify query 安全读取单个标量字符串（显式拦截重复多值数组参数与可选最大长度，不擅自 trim）。
 * 调用方：由 WorkspaceRoutes.js 与 ChecklistRoutes.js 查询路由调用。
 * @param {{
 *   readonly query: Record<string, unknown>,
 *   readonly key: string,
 *   readonly maxLength?: number,
 * }} input 查询参数对象、键名与可选最大字符上限。
 * @returns {string | undefined} 原始标量字符串或 undefined。
 */
export function readScalarQueryString(input) {
  const rawVal = input.query[input.key];                                       // 查询参数原始字段值
  if (rawVal === undefined) return undefined;
  if (Array.isArray(rawVal) || typeof rawVal !== 'string') {
    throw createRouteError({ statusCode: 400, message: `查询参数 ${input.key} 格式非法，必须为单个字符串` });
  }
  if (input.maxLength !== undefined && rawVal.length > input.maxLength) {
    throw createRouteError({
      statusCode: 400,
      message: `查询参数 ${input.key} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
    });
  }
  return rawVal;
}
