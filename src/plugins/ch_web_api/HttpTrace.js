// @ts-check
/**
 * 积木 AI HTTP 渠道请求日志与轮询静默钩子（归属 ch_web_api 插件目录）：
 * 1. 自动静默前端高频只读轮询（/api/health、/api/sessions 等）避免刷屏总日志；
 * 2. 为有意义的页面打开、对话提交与设置变更补齐顶层 [HTTP] 入口竖线记录。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 精确匹配的静默高频只读路径集合（GET 请求）。 */
const SILENT_EXACT_GET_PATHS = new Set([
  '/api/health',
  '/api/programs',
  '/api/auth/me',
  '/api/bots',
  '/api/models',
  '/api/tools',
  '/api/sessions',
  '/api/sessions/map',
  '/api/workspaces',
  '/api/checklist/meta',
  '/api/relay/inbox',
  '/api/approvals',
  '/favicon.ico',
]);

/**
 * 常见业务路由中文理由映射表（按 METHOD + 路径前缀匹配）。
 * @type {readonly { readonly method: string, readonly prefix: string, readonly reason: string }[]}
 */
const ROUTE_REASON_TABLE = [
  { method: 'POST', prefix: '/api/message/async', reason: '前端提交异步对话消息' },
  { method: 'PATCH', prefix: '/api/bots/', reason: '前端更新机器人配置并写回 config.yaml' },
  { method: 'POST', prefix: '/api/relay/inbox', reason: '外部投递待外置程序处理的中继消息' },
  { method: 'POST', prefix: '/api/relay/reply', reason: '外置程序提交动态多渠道中继回复' },
  { method: 'PATCH', prefix: '/api/sessions/', reason: '前端更新会话归档隐藏状态或标题' },
  { method: 'POST', prefix: '/api/sessions/', reason: '前端操作指定会话生命周期' },
  { method: 'POST', prefix: '/api/workspaces/', reason: '前端在工作区内新建或分叉会话' },
  { method: 'POST', prefix: '/api/workspaces', reason: '前端新建受控工作区' },
  { method: 'GET', prefix: '/api/workspaces/', reason: '前端浏览工作区相对文件清单' },
  { method: 'GET', prefix: '/api/checklist/items', reason: '前端或外部脚本读取工作清单任务' },
  { method: 'POST', prefix: '/api/checklist/items', reason: '前端或外部脚本新建工作清单任务或记录块' },
  { method: 'PATCH', prefix: '/api/checklist/items/', reason: '前端更新工作清单任务或记录块' },
  { method: 'DELETE', prefix: '/api/checklist/items/', reason: '前端删除工作清单任务或记录块' },
  { method: 'GET', prefix: '/api/scheduler/jobs', reason: '前端或脚本查询后台定时扫描任务列表' },
  { method: 'POST', prefix: '/api/scheduler/jobs', reason: '前端或脚本新建或立即试跑后台定时任务' },
  { method: 'PATCH', prefix: '/api/scheduler/jobs/', reason: '前端或脚本更新或启停后台定时任务' },
  { method: 'DELETE', prefix: '/api/scheduler/jobs/', reason: '前端或脚本删除后台定时任务' },
  { method: 'PATCH', prefix: '/api/auth/preferences', reason: '前端保存界面或引导偏好' },
  { method: 'GET', prefix: '/api/auth/preferences', reason: '前端加载界面与引导偏好' },
  { method: 'POST', prefix: '/api/attachments', reason: '前端上传图片或文件附件' },
  { method: 'GET', prefix: '/api/attachments/', reason: '前端读取或下载托管附件' },
  { method: 'DELETE', prefix: '/api/attachments/', reason: '前端删除托管附件' },
  { method: 'GET', prefix: '/api/settings', reason: '前端打开系统设置页' },
  { method: 'POST', prefix: '/api/settings/reload', reason: '前端重载磁盘系统设置' },
  { method: 'PATCH', prefix: '/api/settings/dev', reason: '前端更新本地源码与编辑器配置' },
  { method: 'POST', prefix: '/api/dev/open-in-vscode', reason: '本机在 VSCode 打开轨迹源码位置' },
  { method: 'GET', prefix: '/api/kb/docs', reason: '检索层次化知识库文档列表与详情' },
  { method: 'POST', prefix: '/api/kb/docs', reason: '保存知识库文档并同步 Obsidian 仓库' },
  { method: 'POST', prefix: '/api/kb/import', reason: '批量幂等导入知识库树形文档' },
  { method: 'POST', prefix: '/api/kb/sync-disk', reason: '同步知识库全量节点到磁盘 Markdown 仓库' },
  { method: 'DELETE', prefix: '/api/kb/docs/', reason: '级联删除知识库文档与磁盘镜像' },
  { method: 'GET', prefix: '/vgr/api/health', reason: '查询 VGR 记忆库运行健康状态与统计计数' },
  { method: 'POST', prefix: '/vgr/api/ingest', reason: '向 VGR 记忆库写入知识或对话片段' },
  { method: 'POST', prefix: '/vgr/api/search', reason: '检索 VGR 记忆库语义与图谱记忆' },
  { method: 'POST', prefix: '/vgr/api/remove', reason: '按来源删除 VGR 记忆库文档片段' },
  { method: 'POST', prefix: '/vgr/api/embed', reason: '调用 VGR 本地模型计算文本嵌入向量' },
  { method: 'GET', prefix: '/vgr/api/passages/', reason: '读取 VGR 记忆片段原文与关联三元组' },
  { method: 'POST', prefix: '/vgr/api/graph/retry', reason: '重抽 VGR 记忆库失败的关系图谱任务' },
  { method: 'GET', prefix: '/vgr/api/docs', reason: '列出 VGR 记忆库最近入库文档片段摘要' },
  { method: 'GET', prefix: '/vgr/api/graph', reason: '读取 VGR 记忆库知识图谱实体与关系' },
];

/**
 * 脱敏 HTTP 请求 URL 中的敏感 token 查询参数（将 ?token=... 与 &token=... 替换为 token=***）。
 * 调用方：由本文件 挂载请求日志钩子 的 preHandler 钩子及离线安全探针调用。
 * 建议英文：sanitizeRequestUrl
 * @param {string} rawUrl 原始请求 URL 字符串。
 * @returns {string} 脱敏后的安全 URL 字符串。
 */
export function 脱敏请求网址(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';

  return rawUrl.replace(/[\r\n]+/gu, '').replace(/([?&]token=)[^&#\s]*/giu, '$1***');
}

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
 * 调用方：由本文件 挂载请求日志钩子 的 onRequest / preHandler 钩子调用。
 * 建议英文：isSilentPollingRequest
 * @param {{ readonly method: string, readonly pathname: string }} input HTTP 方法与请求路径。
 * @returns {boolean} 命中静默规则返回 true。
 */
export function 是否静默轮询请求(input) {
  if (input.method === 'POST' && input.pathname === '/api/client-logs') return true;
  if (input.method !== 'GET') return false;
  if (SILENT_EXACT_GET_PATHS.has(input.pathname)) return true;
  if (input.pathname.startsWith('/assets/')) return true;
  if (input.pathname.startsWith('/m/assets/')) return true;
  if (input.pathname.startsWith('/api/logs/payload/')) return true;
  if (input.pathname.startsWith('/api/bots/') && input.pathname.endsWith('/messages')) return true;
  if (input.pathname.startsWith('/api/workspaces/') && input.pathname.endsWith('/sessions/map')) return true;
  if (input.pathname.startsWith('/api/sessions/')) return true;

  return false;
}

/**
 * 匹配请求理由：按请求方法与路径提炼简洁中文业务理由。
 * @param {{ readonly method: string, readonly pathname: string }} input HTTP 方法与请求路径。
 * @returns {string} 可读中文路由说明。
 */
function getHttpReason(input) {
  if (input.method === 'GET' && input.pathname === '/') return '浏览器打开前端对话页面';
  if (input.method === 'GET' && (input.pathname === '/m' || input.pathname === '/m/')) {
    return '浏览器打开手机版前端对话页面';
  }
  if (input.method === 'GET' && input.pathname === '/m/index.html') return '浏览器打开手机版前端对话页面';
  if (input.method === 'GET' && (input.pathname === '/vgr' || input.pathname === '/vgr/')) {
    return '浏览器打开 VGR 记忆库独立界面';
  }
  if (input.method === 'GET' && input.pathname === '/vgr/index.html') return '浏览器打开 VGR 记忆库独立界面';
  if (input.method === 'OPTIONS' && input.pathname.startsWith('/vgr/api/')) {
    return '处理 VGR 开放接口跨域预检请求';
  }

  for (const item of ROUTE_REASON_TABLE) {
    if (item.method === input.method && input.pathname.startsWith(item.prefix)) return item.reason;
  }
  return '前端发起 HTTP 接口请求';
}

/**
 * 提取请求会话编号：仅在会话路由或显式 sessionId 字段中提取合法会话编号（避免误伤附件/清单/定时任务 ID）。
 * @param {{ readonly req: import('fastify').FastifyRequest, readonly pathname: string }} input 请求与纯路径。
 * @returns {string} 合法会话编号，未携带时返回空串。
 */
function readHttpSessionId(input) {
  const paramsObj = recordUtils.toPlainObject(input.req.params);               // 规范化路径参数对象
  if (input.pathname.startsWith('/api/sessions/')) {
    const fromParam = recordUtils.readStringField({ record: paramsObj, keys: ['id', 'sessionId'] });
    if (recordUtils.SAFE_SESSION_ID_RE.test(fromParam)) return fromParam;
  }
  const explicitParam = recordUtils.readStringField({ record: paramsObj, keys: ['sessionId'] });
  if (recordUtils.SAFE_SESSION_ID_RE.test(explicitParam)) return explicitParam;

  const bodyObj = recordUtils.toPlainObject(input.req.body);                   // 规范化请求体对象
  const fromBody = recordUtils.readStringField({ record: bodyObj, keys: ['sessionId'] });
  if (recordUtils.SAFE_SESSION_ID_RE.test(fromBody)) return fromBody;

  return '';
}

/**
 * 提取会话入站入口请求的结构化参数，供 Bus.runTraceEntry 开启 depth = 0 根调用树上下文。
 * @param {{
 *   readonly req: import('fastify').FastifyRequest,
 *   readonly pathname: string,
 *   readonly location: string,
 *   readonly sessionId: string,
 * }} input 请求对象、纯路径、相对源码位置与可选已知会话编号。
 * @returns {import('../../types/BusTypes.ts').BusTraceEntryInput | undefined} 命中会话入口路由时返回结构化入口，否则 undefined。
 */
function extractSessionEntryInfo(input) {
  if (input.req.method !== 'POST') return undefined;

  let apiLabel = '';                                                           // 规范化后的会话入口接口标识
  if (input.pathname === '/api/message/async') {
    apiLabel = 'POST /api/message/async';
  }
  if (apiLabel.length === 0 && /^\/api\/sessions\/[^/]+\/messages$/u.test(input.pathname)) {
    apiLabel = 'POST /api/sessions/:id/messages';
  }
  if (apiLabel.length === 0 && /^\/api\/workspaces\/[^/]+\/sessions$/u.test(input.pathname)) {
    apiLabel = 'POST /api/workspaces/:workspaceId/sessions';
  }
  if (apiLabel.length === 0) return undefined;

  const bodyObj = recordUtils.toPlainObject(input.req.body);
  const paramsObj = recordUtils.toPlainObject(input.req.params);
  const message = recordUtils.readStringField({ record: bodyObj, keys: ['text', 'message'] });
  const botId = recordUtils.readStringField({ record: bodyObj, keys: ['botId', 'bot'] });
  const model = recordUtils.readStringField({ record: bodyObj, keys: ['model'] });
  let workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
  if (workspaceId.length === 0) {
    workspaceId = recordUtils.readStringField({ record: bodyObj, keys: ['workspaceId'] });
  }
  return {
    api: apiLabel,
    message,
    botId,
    model,
    workspaceId,
    location: input.location,
    channel: 'ch_web_api',
    scopeId: input.sessionId,
  };
}

/**
 * 在 Fastify 实例上挂载两级请求日志钩子：静默高频轮询、为有意义请求输出顶层 [HTTP] 竖线入口并开启会话树根。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配最前端调用。
 * 建议英文：attachHttpLogHooks
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与强类型总线门面。
 * @returns {void} 无返回值。
 */
export function 挂载请求日志钩子(deps) {

  //==========================================================
  //  1. onRequest 钩子：高频只读轮询切入 AsyncLocalStorage 静默域
  //==========================================================
  deps.app.addHook('onRequest', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);                                    // 剥离查询串后的纯路径
    if (是否静默轮询请求({ method: req.method, pathname })) {
      deps.bus.RunSilent(() => {
        done();
      });
      return;
    }
    done();
  });

  //==========================================================
  //  2. preHandler 钩子：输出顶层 [HTTP] 竖线入口并在会话入口开启调用树根层级
  //==========================================================
  deps.app.addHook('preHandler', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);                                    // 剥离查询串后的纯路径
    if (是否静默轮询请求({ method: req.method, pathname })) {
      done();
      return;
    }
    const safeUrl = 脱敏请求网址(req.url);                                     // 脱敏 token 查询参数后的请求 URL
    const sid = readHttpSessionId({ req, pathname });                          // 可选关联的 20 位会话 ID
    const location = tracer.ResolveEntryLocation('HTTP_TRACE');              // AST 静态映射的 HTTP 入口源码定位
    const httpLine = tracer.FormatBusLine({
      kind: 'HTTP',
      info: {
        method: req.method,
        url: safeUrl,
        module: 'ch_web_api',
        reason: getHttpReason({ method: req.method, pathname }),
        location,
      },
    });
    deps.bus.EmitCustomLine({ line: httpLine, scopeId: sid });

    const entryInfo = extractSessionEntryInfo({ req, pathname, location, sessionId: sid });
    if (entryInfo !== undefined) {
      deps.bus.RunTraceEntry({
        entry: entryInfo,
        fn: () => {
          done();
        },
      });
      return;
    }
    done();
  });
}
