// @ts-check
/**
 * 积木 AI HTTP 渠道请求日志与轮询静默钩子（归属 ch_web_api 插件目录）：
 * 1. 自动静默前端高频只读轮询（/api/health、/api/sessions 等）避免刷屏总日志；
 * 2. 为有意义的页面打开、对话提交与设置变更补齐顶层 [HTTP] 入口竖线记录。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 会话编号合法性校验正则（仅允许字母数字、下划线与连字符）。 */
const SAFE_SID_RE = /^[A-Za-z0-9_-]{4,64}$/u;

/** 精确匹配的静默高频只读路径集合（GET 请求）。 */
const SILENT_EXACT_GET_PATHS = new Set([
  '/api/health',
  '/api/auth/me',
  '/api/bots',
  '/api/models',
  '/api/tools',
  '/api/sessions',
  '/api/sessions/map',
  '/api/workspaces',
  '/favicon.ico',
]);

/** 常见业务路由中文理由映射表（按 METHOD + 路径匹配）。 */
/** @type {readonly { readonly method: string, readonly prefix: string, readonly reason: string }[]} */
const ROUTE_REASON_TABLE = [
  { method: 'GET', prefix: '/api/sessions/', reason: '前端订阅或读取单会话事件流' },
  { method: 'POST', prefix: '/api/message/async', reason: '前端提交异步对话消息' },
  { method: 'POST', prefix: '/api/chat', reason: '前端发起同步对话请求' },
  { method: 'POST', prefix: '/api/sessions/', reason: '前端操作指定会话生命周期' },
  { method: 'POST', prefix: '/api/sessions', reason: '前端新建会话' },
  { method: 'DELETE', prefix: '/api/sessions/', reason: '前端删除指定会话' },
  { method: 'POST', prefix: '/api/workspaces/', reason: '前端在工作区内新建或分叉会话' },
  { method: 'POST', prefix: '/api/workspaces', reason: '前端新建受控工作区' },
  { method: 'GET', prefix: '/api/workspaces/', reason: '前端浏览工作区相对文件清单' },
  { method: 'PATCH', prefix: '/api/auth/preferences', reason: '前端保存界面或引导偏好' },
  { method: 'GET', prefix: '/api/auth/preferences', reason: '前端加载界面与引导偏好' },
  { method: 'GET', prefix: '/api/settings', reason: '前端打开系统设置页' },
  { method: 'POST', prefix: '/api/settings', reason: '前端保存系统设置' },
  { method: 'POST', prefix: '/api/dev/open-in-vscode', reason: '本机在 VSCode 打开轨迹源码位置' },
];

/**
 * 提取纯路径：剥离查询串提取规范请求路径。
 * @param {string} rawUrl Fastify 请求原始 URL。
 * @returns {string} 不含查询串的路径部分。
 */
function parseUrlPath(rawUrl) {
  const qIndex = rawUrl.indexOf('?');
  if (qIndex >= 0) return rawUrl.slice(0, qIndex);

  return rawUrl;
}

/**
 * 判断该 HTTP 请求是否属于静态资源或高频只读轮询（应静默总线日志）。
 * 建议英文：isSilentPollingRequest
 * @param {{ readonly method: string, readonly pathname: string }} input HTTP 方法与请求路径。
 * @returns {boolean} 命中静默规则返回 true。
 */
export function 是否静默轮询请求(input) {
  if (input.method === 'POST' && input.pathname === '/api/client-logs') return true;
  if (input.method !== 'GET') return false;
  if (SILENT_EXACT_GET_PATHS.has(input.pathname)) return true;
  if (input.pathname.startsWith('/assets/')) return true;
  if (input.pathname.startsWith('/api/logs/payload/')) return true;
  if (input.pathname.startsWith('/api/bots/') && input.pathname.endsWith('/messages')) return true;
  if (input.pathname.startsWith('/api/workspaces/') && input.pathname.endsWith('/sessions/map')) return true;
  if (input.pathname.startsWith('/api/sessions/') && input.pathname.endsWith('/log')) return true;
  if (input.pathname.startsWith('/api/sessions/') && !input.pathname.endsWith('/events')) return true;

  return false;
}

/**
 * 匹配请求理由：按请求方法与路径提炼简洁中文业务理由。
 * @param {{ readonly method: string, readonly pathname: string }} input HTTP 方法与请求路径。
 * @returns {string} 可读中文路由说明。
 */
function getHttpReason(input) {
  if (input.method === 'GET' && input.pathname === '/') return '浏览器打开前端对话页面';

  for (const item of ROUTE_REASON_TABLE) {
    if (item.method === input.method && input.pathname.startsWith(item.prefix)) return item.reason;
  }
  return '前端发起 HTTP 接口请求';
}

/**
 * 提取请求会话编号：从 Fastify 请求参数或请求体中尽力提取合法的会话编号。
 * @param {import('fastify').FastifyRequest} req Fastify 请求对象。
 * @returns {string} 合法会话编号，未携带时返回空串。
 */
function readHttpSessionId(req) {
  const paramsObj = recordUtils.toPlainObject(req.params);
  const fromParam = recordUtils.readStringField({ record: paramsObj, keys: ['id', 'sessionId'] });
  if (SAFE_SID_RE.test(fromParam)) return fromParam;

  const bodyObj = recordUtils.toPlainObject(req.body);
  const fromBody = recordUtils.readStringField({ record: bodyObj, keys: ['sessionId'] });
  if (SAFE_SID_RE.test(fromBody)) return fromBody;

  return '';
}

/**
 * 在 Fastify 实例上挂载两级请求日志钩子：静默高频轮询、为有意义请求输出顶层 [HTTP] 竖线入口。
 * 建议英文：attachHttpLogHooks
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与强类型总线门面。
 * @returns {void} 无返回值。
 */
export function 挂载请求日志钩子(deps) {
  // onRequest 阶段利用 AsyncLocalStorage 静默高频只读轮询的整条异步链路，绝不污染总日志。
  deps.app.addHook('onRequest', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);
    if (是否静默轮询请求({ method: req.method, pathname })) {
      deps.bus.runSilent(() => {
        done();
      });
      return;
    }
    done();
  });

  // preHandler 阶段已完成路径与请求体解析，提前打印顶层 [HTTP] 入口行排在下游 [CALL]/[EMIT] 之前。
  deps.app.addHook('preHandler', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);
    if (是否静默轮询请求({ method: req.method, pathname })) {
      done();
      return;
    }
    const sid = readHttpSessionId(req);
    deps.bus.logHttp({
      info: {
        method: req.method,
        url: pathname,
        module: 'ch_web_api',
        reason: getHttpReason({ method: req.method, pathname }),
      },
      sessionId: sid,
    });
    done();
  });
}
