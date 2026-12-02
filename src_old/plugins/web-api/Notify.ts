/**
 * 本机桌面原生通知桥接模块（归属 web-api 插件）：
 * - 向 Cordis 容器提供 `ctx.notifyDesktop({ title, body, url? })` 服务方法，2 秒超时 POST 托盘控制接口
 *   `http://127.0.0.1:<ports.shell>/shell/notify`，托盘未运行时优雅降级返回 `shell_offline` 且绝不抛异常；
 * - 注册受 SEC-01 `requireVerified` 保护的开放接口 `POST /api/system/notify`；
 * - 幂等注册 Bot 原生工具 `send_desktop_notify`，允许智能体在关键节点主动向老板弹出右下角通知。
 */
import type * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools, ToolSpec } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';

declare module 'cordis' {
  interface Context {
    notifyDesktop: DesktopNotifyFn;    /** 向本机桌面托盘发送原生右下角通知的服务方法 */
  }
}

/** 桌面通知入参对象（遵循 `#783` 单对象入参规范）。 */
export interface DesktopNotifyInput {
  readonly title: string;    /** 通知标题（最长截断至 120 字符） */
  readonly body: string;     /** 通知正文（最长截断至 500 字符） */
  readonly url?: string;     /** 可选跳转链接（仅允许 http:// 或 https://，最长 512 字符） */
}

/** 桌面通知发送结果对象。 */
export interface DesktopNotifyResult {
  readonly ok: boolean;           /** 接口调用是否正常完成（托盘离线降级仍为 true） */
  readonly delivered: boolean;    /** 桌面托盘是否成功接收并派发弹窗 */
  readonly reason?: string;       /** 未送达时的稳定原因编码（如 shell_offline） */
}

/** 桌面主窗口任务栏闪烁提醒结果对象（`#413`）。 */
export interface DesktopAttentionResult {
  readonly ok: boolean;         /** 接口调用是否正常完成（托盘离线降级仍为 true） */
  readonly flashed: boolean;    /** 桌面主窗口是否实际触发了任务栏温和闪烁 */
  readonly reason?: string;     /** 未闪烁时的稳定原因编码（如 shell_offline） */
}

/** 挂于 `ctx.notifyDesktop` 的通知派发函数签名。 */
export type DesktopNotifyFn = (input: DesktopNotifyInput) => Promise<DesktopNotifyResult>;

/** 挂载桌面通知服务与 Bot 工具的入参对象（遵循 `#783` 规范）。 */
export interface MountDesktopNotifyInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
}

/** 注册 `POST /api/system/notify` 路由的入参对象（遵循 `#783` 规范）。 */
export interface RegisterNotifyRouteInput {
  readonly server: JimuHttpServer;    /** Fastify 5 核心 HTTP 服务实例 */
  readonly ctx: cordis.Context;       /** Cordis 插件上下文句柄 */
}

/** 校验并归一化后的桌面通知载荷。 */
interface SanitizedNotifyPayload {
  readonly title: string;    /** 清洗并截断后的标题 */
  readonly body: string;     /** 清洗并截断后的正文 */
  readonly url?: string;     /** 清洗并校验协议后的可选链接 */
}

/** 默认桌面托盘本机控制 API 端口（对应 `config.yaml` 中 `ports.shell`）。 */
export const DEFAULT_SHELL_CONTROL_PORT = 30185;

/** 通知转发至托盘本机控制端口的超时上限（毫秒）。 */
const SHELL_NOTIFY_TIMEOUT_MS = 2000;

/** 通知标题最大字符数上限。 */
const MAX_NOTIFY_TITLE_CHARS = 120;

/** 通知正文最大字符数上限。 */
const MAX_NOTIFY_BODY_CHARS = 500;

/** 通知可选链接最大字符数上限。 */
const MAX_NOTIFY_URL_CHARS = 512;

/** 纯正整数端口字符串正则。 */
const PORT_DIGITS_RE = /^\d+$/u;

/** 允许的通知链接协议前缀正则（严格限制 http/https）。 */
const SAFE_NOTIFY_URL_SCHEME_RE = /^https?:\/\//iu;

/** 允许调用 `send_desktop_notify` 工具的会话类型列表。 */
const NOTIFY_TOOL_SESSION_KINDS: readonly string[] = ['front', 'work', 'background'];

/** 已绑定过延迟工具注册钩子的上下文集合（防重复注册）。 */
const hookedNotifyContexts = new WeakSet<cordis.Context>();

/** 已挂载 `POST /api/system/notify` 路由的 HTTP 服务集合（防重复挂路由）。 */
const mountedNotifyServers = new WeakSet<JimuHttpServer>();

/**
 * 按 Unicode 码点安全截断字符串并剔除空字节，避免多字节中文被截断破坏。
 * @param input 原始字符串与最大字符数上限。
 * @returns 安全截断后的字符串。
 */
function sanitizeAndTruncateText(input: {
  readonly text: string;        /** 待处理原始文本 */
  readonly maxChars: number;    /** 最大允许字符数 */
}): string {
  const cleaned = input.text.replaceAll('\0', '').trim();
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= input.maxChars) return cleaned;

  return codePoints.slice(0, input.maxChars).join('');
}

/**
 * 校验并归一化桌面通知入参对象（严格类型核验、长度截断与 http/https 协议白名单）。
 * @param rawPayload 原始未知入参（来自 HTTP 请求体、工具入参或内部服务调用）。
 * @returns 校验通过的安全载荷或可读中文错误提示。
 */
export function parseNotifyPayload(
  rawPayload: unknown,
): { readonly ok: true; readonly value: SanitizedNotifyPayload } | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawPayload)) return { ok: false, error: '请求体必须为 JSON 对象' };

  let rawTitle = '';
  if (rawPayload.title !== undefined && rawPayload.title !== null) {
    if (typeof rawPayload.title !== 'string') return { ok: false, error: '参数 title 必须为字符串' };

    rawTitle = rawPayload.title;
  }

  let rawBody = '';
  if (rawPayload.body !== undefined && rawPayload.body !== null) {
    if (typeof rawPayload.body !== 'string') return { ok: false, error: '参数 body 必须为字符串' };

    rawBody = rawPayload.body;
  }

  const title = sanitizeAndTruncateText({ text: rawTitle, maxChars: MAX_NOTIFY_TITLE_CHARS });
  const body = sanitizeAndTruncateText({ text: rawBody, maxChars: MAX_NOTIFY_BODY_CHARS });
  if (title.length === 0 && body.length === 0) {
    return { ok: false, error: '参数 title 与 body 不能同时为空' };
  }

  let url: string | undefined;
  if (rawPayload.url !== undefined && rawPayload.url !== null) {
    if (typeof rawPayload.url !== 'string') return { ok: false, error: '参数 url 必须为字符串' };

    const trimmedUrl = rawPayload.url.trim();
    if (trimmedUrl.length > 0) {
      if (/[\r\n\0]/u.test(trimmedUrl)) return { ok: false, error: '参数 url 不能包含换行或空字节' };

      if (!SAFE_NOTIFY_URL_SCHEME_RE.test(trimmedUrl)) {
        return { ok: false, error: '参数 url 仅允许 http:// 或 https:// 协议' };
      }
      url = sanitizeAndTruncateText({ text: trimmedUrl, maxChars: MAX_NOTIFY_URL_CHARS });
    }
  }

  return {
    ok: true,
    value: {
      title,    /** 安全标题 */
      body,     /** 安全正文 */
      url,      /** 可选安全链接 */
    },
  };
}

/**
 * 从当前配置快照 `config.raw.ports.shell` 解析桌面托盘控制 API 端口（缺省回落 `30185`）。
 * @param ctx Cordis 插件上下文句柄。
 * @returns 合法本机端口号（1~65535）。
 */
export function resolveShellControlPort(ctx: cordis.Context): number {
  const resourcesSvc = ctx.get('resources') as { readonly config?: { readonly raw?: unknown } } | undefined;
  const rawConfig = resourcesSvc?.config?.raw;
  if (!checks.isRecord(rawConfig) || !checks.isRecord(rawConfig.ports)) {
    return DEFAULT_SHELL_CONTROL_PORT;
  }

  const rawShellPort = rawConfig.ports.shell;
  if (typeof rawShellPort === 'number' && Number.isInteger(rawShellPort)) {
    if (rawShellPort >= 1 && rawShellPort <= 65535) return rawShellPort;
  }

  if (typeof rawShellPort === 'string') {
    const trimmedPort = rawShellPort.trim();
    if (PORT_DIGITS_RE.test(trimmedPort)) {
      const parsedPort = Number(trimmedPort);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) return parsedPort;
    }
  }

  return DEFAULT_SHELL_CONTROL_PORT;
}

/**
 * 判断配置中是否显式指定了 `ports.shell` 端口（未显式指定时默认回落本机托盘 `30185`）。
 * @param rawConfig 原始配置对象。
 * @returns 显式配置了有效端口时返回 true。
 */
function hasExplicitShellPort(rawConfig: unknown): boolean {
  if (!checks.isRecord(rawConfig) || !checks.isRecord(rawConfig.ports)) return false;

  const rawShellPort = rawConfig.ports.shell;
  if (typeof rawShellPort === 'number' && Number.isInteger(rawShellPort)) {
    return rawShellPort >= 1 && rawShellPort <= 65535;
  }
  if (typeof rawShellPort === 'string') {
    const trimmedPort = rawShellPort.trim();
    if (PORT_DIGITS_RE.test(trimmedPort)) {
      const parsedPort = Number(trimmedPort);
      return Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535;
    }
  }
  return false;
}

/**
 * 判断当前是否处于单元测试运行态或显式禁用了桌面弹窗通知（防止单测误打真实托盘 30185 弹窗）。
 * @returns 应静默跳过默认托盘端口投递时返回 true。
 */
function isTestShellNotifySuppressed(): boolean {
  if (process.env.JIMUBOTS_DISABLE_SHELL_NOTIFY === '1') return true;

  if (process.env.NODE_ENV === 'test' || process.env.BUN_ENV === 'test' || process.env.VITEST === 'true') {
    return true;
  }
  return process.argv.some((arg) => arg === 'test' || /\.test\.[cm]?[jt]sx?$/iu.test(arg));
}

/**
 * 通过 2 秒超时本机回环 HTTP POST 向托盘壳子 `/shell/notify` 发送通知（离线优雅降级，绝不抛异常）。
 * @param input Cordis 上下文与通知参数对象。
 * @returns 标准化投递结果（托盘离线返回 `{ ok: true, delivered: false, reason: 'shell_offline' }`）。
 */
export async function sendDesktopNotification(input: {
  readonly ctx: cordis.Context;            /** Cordis 上下文句柄 */
  readonly payload: DesktopNotifyInput;    /** 桌面通知入参 */
}): Promise<DesktopNotifyResult> {
  const parsed = parseNotifyPayload(input.payload);
  if (!parsed.ok) return { ok: false, delivered: false, reason: 'invalid_payload' };

  const resourcesSvc = input.ctx.get('resources') as { readonly config?: { readonly raw?: unknown } } | undefined;
  const rawConfig = resourcesSvc?.config?.raw;
  if (isTestShellNotifySuppressed() && !hasExplicitShellPort(rawConfig)) {
    return { ok: true, delivered: false, reason: 'shell_offline' };
  }

  const shellPort = resolveShellControlPort(input.ctx);
  const endpointUrl = `http://127.0.0.1:${String(shellPort)}/shell/notify`;
  const requestBody: Record<string, string> = {
    title: parsed.value.title,
    body: parsed.value.body,
  };
  if (parsed.value.url !== undefined) {
    requestBody.url = parsed.value.url;
  }

  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    abortController.abort();
  }, SHELL_NOTIFY_TIMEOUT_MS);
  timeoutHandle.unref();

  try {
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: abortController.signal,
    });
    if (!response.ok) return { ok: true, delivered: false, reason: 'shell_error' };

    let responseData: unknown;
    try {
      responseData = await response.json();
    } catch {
      return { ok: true, delivered: false, reason: 'shell_invalid_response' };
    }
    if (checks.isRecord(responseData) && responseData.delivered === true) {
      return { ok: true, delivered: true };
    }
    return { ok: true, delivered: false, reason: 'shell_rejected' };
  } catch {
    //G 托盘未启动、端口拒绝连接或 2 秒超时一律静默降级，严禁影响主业务。
    return { ok: true, delivered: false, reason: 'shell_offline' };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * 向本机桌面壳子 `POST /shell/attention` 发送任务栏温和闪烁提醒（单测态静默抑制，托盘离线优雅降级绝不抛异常）。
 * @param ctx Cordis 插件上下文句柄。
 * @returns 标准化任务栏闪烁结果对象。
 */
export async function requestDesktopAttention(ctx: cordis.Context): Promise<DesktopAttentionResult> {
  const resourcesSvc = ctx.get('resources') as { readonly config?: { readonly raw?: unknown } } | undefined;
  const rawConfig = resourcesSvc?.config?.raw;
  if (isTestShellNotifySuppressed() && !hasExplicitShellPort(rawConfig)) {
    return { ok: true, flashed: false, reason: 'shell_offline' };
  }

  const shellPort = resolveShellControlPort(ctx);
  const endpointUrl = `http://127.0.0.1:${String(shellPort)}/shell/attention`;
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    abortController.abort();
  }, SHELL_NOTIFY_TIMEOUT_MS);
  timeoutHandle.unref();

  try {
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: '{}',
      signal: abortController.signal,
    });
    if (!response.ok) return { ok: true, flashed: false, reason: 'shell_error' };

    let responseData: unknown;
    try {
      responseData = await response.json();
    } catch {
      return { ok: true, flashed: false, reason: 'shell_invalid_response' };
    }
    if (checks.isRecord(responseData) && responseData.flashed === true) {
      return { ok: true, flashed: true };
    }
    return { ok: true, flashed: false };
  } catch {
    //G 托盘未启动、端口拒绝连接或超时一律静默降级，严禁影响主业务。
    return { ok: true, flashed: false, reason: 'shell_offline' };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * 幂等向 `ctx.tools` 注册 `send_desktop_notify` Bot 原生工具。
 * @param ctx Cordis 插件上下文句柄。
 */
function registerDesktopNotifyToolIfAvailable(ctx: cordis.Context): void {
  const toolsSvc: Tools | undefined = ctx.get('tools');
  if (toolsSvc === undefined) return;

  const existingTools = toolsSvc.listForKind('front');
  if (existingTools.some((entry) => entry.name === 'send_desktop_notify')) return;

  const notifyToolSpec: ToolSpec = {
    name: 'send_desktop_notify',
    description: '向老板本机桌面右下角弹出原生系统通知（用于任务完成、阻塞或重要告警提醒）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '通知标题（最多 120 字符）' },
        body: { type: 'string', description: '通知正文摘要（最多 500 字符）' },
        url: { type: 'string', description: '可选相关链接（仅允许 http:// 或 https://）' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
    requiredParams: ['title', 'body'],
    sessionKinds: NOTIFY_TOOL_SESSION_KINDS,
    run: async (args) => {
      const parsed = parseNotifyPayload(args);
      if (!parsed.ok) {
        throw new Error(parsed.error);
      }
      const notifyFn = ctx.get('notifyDesktop');
      if (typeof notifyFn === 'function') {
        const result = await notifyFn(parsed.value);
        return JSON.stringify(result);
      }
      const fallbackResult = await sendDesktopNotification({ ctx, payload: parsed.value });
      return JSON.stringify(fallbackResult);
    },
  };
  toolsSvc.register(notifyToolSpec);
}

/**
 * 幂等挂载桌面原生通知能力：在 Cordis 容器上提供 `ctx.notifyDesktop` 并注册 `send_desktop_notify` 工具。
 * @param input 包含 Cordis 上下文的单对象入参（遵循 `#783` 规范）。
 */
export function mountDesktopNotify(input: MountDesktopNotifyInput): void {
  const { ctx } = input;
  if (ctx.get('notifyDesktop') === undefined) {
    const notifyFn: DesktopNotifyFn = (payload) => sendDesktopNotification({ ctx, payload });
    ctx.provide('notifyDesktop', notifyFn);
  }

  registerDesktopNotifyToolIfAvailable(ctx);
  if (hookedNotifyContexts.has(ctx)) return;

  hookedNotifyContexts.add(ctx);
  ctx.on('ready', () => {
    registerDesktopNotifyToolIfAvailable(ctx);
  });
}

/**
 * 幂等向 Fastify 5 服务注册受 SEC-01 `requireVerified` 保护的 `POST /api/system/notify` 路由。
 * @param input 包含 Fastify HTTP 服务与 Cordis 上下文的单对象入参（遵循 `#783` 规范）。
 */
export function registerNotifyRoute(input: RegisterNotifyRouteInput): void {
  const { server, ctx } = input;
  if (mountedNotifyServers.has(server)) return;

  mountedNotifyServers.add(server);
  const fastifyApp = server.getFastify();

  //M 开放原生桌面通知接口（SEC-01 强鉴权，供已认证用户、外部脚本或外部 AI 触发右下角弹窗）。
  fastifyApp.post('/api/system/notify', async (req, reply) => {
    security.requireVerified(server.getRequestAuth(req));
    const parsed = parseNotifyPayload(req.body);
    if (!parsed.ok) {
      await reply.code(400).send({ ok: false, error: parsed.error });
      return;
    }

    const notifyFn = ctx.get('notifyDesktop');
    if (typeof notifyFn === 'function') {
      const result = await notifyFn(parsed.value);
      await reply.code(200).send(result);
      return;
    }

    const fallbackResult = await sendDesktopNotification({ ctx, payload: parsed.value });
    await reply.code(200).send(fallbackResult);
  });

  //M 触发本机桌面壳子任务栏温和闪烁提醒（仅允许已认证 boss_admin 调用，`#413`）。
  fastifyApp.post('/api/system/attention', async (req, reply) => {
    security.requireBossAdmin(server.getRequestAuth(req));
    const result = await requestDesktopAttention(ctx);
    await reply.code(200).send(result);
  });
}
