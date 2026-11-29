/**
 * 积木AI工作台（清单版）独立 Fastify 5 HTTP 服务：
 * 默认监听 127.0.0.1:30184（trustProxy: false），提供完整 REST API 与 dist/web 静态托管，
 * 所有业务读写接口强制复现 SEC-01 本机免令牌 / 远端 Bearer 恒定时间强校验。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as fastifyMod from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as mainSyncMod from './MainSync.ts';
import * as security from './Security.ts';
import * as taskStoreMod from './TaskStore.ts';
import * as types from './Types.ts';

/** 独立工作台应用版本号。 */
export const WORKBENCH_VERSION = '0.1.0';

/** 独立工作台默认监听地址（仅限本机回环，避免触发 Windows 防火墙弹窗）。 */
export const DEFAULT_WORKBENCH_HOST = '127.0.0.1';

/** 独立工作台默认端口（独立于 30086 与 30186）。 */
export const DEFAULT_WORKBENCH_PORT = 30184;

/** 支持直接根路径访问与主服务 `/workbench/` 反代子路径透传的路由前缀列表。 */
const WORKBENCH_ROUTE_PREFIXES: readonly string[] = ['', '/workbench'];

/** 静态文件扩展名到 MIME 类型映射表。 */
const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',                  /** HTML 页面文档 */
  '.js': 'application/javascript; charset=utf-8',       /** ES 模块脚本 */
  '.mjs': 'application/javascript; charset=utf-8',      /** ESM 脚本文件 */
  '.css': 'text/css; charset=utf-8',                    /** 层叠样式表 */
  '.json': 'application/json; charset=utf-8',           /** JSON 数据文件 */
  '.svg': 'image/svg+xml',                              /** SVG 矢量图 */
  '.png': 'image/png',                                  /** PNG 位图 */
  '.ico': 'image/x-icon',                               /** 网站图标 */
  '.map': 'application/json; charset=utf-8',            /** 源码映射文件 */
};

/** Fastify 服务初始化配置项。 */
export interface WorkbenchServerOptions {
  readonly host: string;                      /** HTTP 服务监听地址 */
  readonly port: number;                      /** HTTP 服务监听端口（支持 0 作测试临时端口） */
  readonly token: string;                     /** 远端访问固定鉴权令牌 */
  readonly dataDirName: string;               /** 数据目录显示名 */
  readonly webDistDir?: string;               /** 可选静态前端构建产物目录路径 */
  readonly mainApiUrl?: string;               /** 可选主服务 /api/tasks 接口地址 */
  readonly mainApiToken?: string;             /** 可选主服务远端 Bearer 令牌 */
  readonly initialMainSyncOnline?: boolean;   /** 启动探测时记录的主服务在线状态 */
}

/** GET /api/workbench/tasks 查询参数定义。 */
interface TasksQuerystring {
  status?: string;            /** 状态过滤（支持逗号分隔多值） */
  executor?: string;          /** 执行主体过滤（human / bot） */
  patrol?: string;            /** 巡检模式过滤（none / watch / auto） */
  humanOnly?: string;         /** 仅人工确认过滤（true / false） */
  sessionId?: string;         /** 关联会话 ID 过滤 */
  list?: string;              /** 所属清单名称过滤 */
  quadrant?: string;          /** 四象限编码过滤（q1~q4） */
  priority?: string;          /** 优先级过滤（P0~P2） */
  tag?: string;               /** 标签过滤 */
  q?: string;                 /** 关键字模糊搜索词 */
  includeTrashed?: string;    /** 是否包含垃圾桶软删除项 */
}

/**
 * 读取 HTTP 请求头单值字符串。
 * @param headerValue Fastify 原始请求头值。
 * @returns 单串文本或 undefined。
 */
function getSingleHeader(headerValue: string | string[] | undefined): string | undefined {
  if (typeof headerValue === 'string') return headerValue;
  if (Array.isArray(headerValue)) return headerValue[0];

  return undefined;
}

/**
 * 读取路径参数中的必填任务 ID。
 * @param rawParams 路由参数对象。
 * @returns 去空白后的任务 ID。
 */
function readRequiredIdParam(rawParams: unknown): string {
  const paramMap = rawParams as Record<string, unknown> | null;
  const rawId = paramMap?.id;
  if (typeof rawId !== 'string' || rawId.trim().length === 0) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', '缺少有效的任务 ID');
  }

  return rawId.trim();
}

/**
 * 校验并解析查询参数中的单个枚举值。
 * @param rawVal 原始查询参数。
 * @param allowedList 允许枚举数组。
 * @param paramName 参数名称。
 * @returns 枚举值或 undefined。
 */
function parseOptionalQueryEnum<T extends string>(
  rawVal: string | undefined,
  allowedList: readonly T[],
  paramName: string,
): T | undefined {
  if (rawVal === undefined) return undefined;

  const trimmedVal = rawVal.trim();
  if (trimmedVal.length === 0) return undefined;

  for (const candidateVal of allowedList) {
    if (candidateVal === trimmedVal) return candidateVal;
  }

  throw new security.WorkbenchHttpError(
    400,
    'BAD_INPUT',
    `查询参数 ${paramName} 非法：${trimmedVal}`,
  );
}

/**
 * 解析逗号分隔的状态筛选查询参数。
 * @param rawStatus 原始 status 查询串。
 * @returns 合法状态数组或 undefined。
 */
function parseStatusFilterQuery(rawStatus: string | undefined): types.ControlTaskStatus[] | undefined {
  if (rawStatus === undefined || rawStatus.trim().length === 0) return undefined;

  const rawItems = rawStatus
    .split(',')
    .map((entryItem) => entryItem.trim())
    .filter((entryItem) => entryItem.length > 0);
  if (rawItems.length === 0) return undefined;

  const parsedStatuses: types.ControlTaskStatus[] = [];
  for (const statusItem of rawItems) {
    const validStatus = parseOptionalQueryEnum(statusItem, types.WORKBENCH_TASK_STATUSES, 'status');
    if (validStatus !== undefined) {
      parsedStatuses.push(validStatus);
    }
  }
  return parsedStatuses;
}

/**
 * 解析可选布尔查询参数（true/1 或 false/0）。
 * @param rawVal 原始查询参数。
 * @param paramName 参数名称。
 * @returns 布尔值或 undefined。
 */
function parseOptionalQueryBool(rawVal: string | undefined, paramName: string): boolean | undefined {
  if (rawVal === undefined) return undefined;

  const normalized = rawVal.trim().toLowerCase();
  if (normalized === '') return undefined;
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;

  throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `查询参数 ${paramName} 必须为 true 或 false`);
}

/**
 * 构建带筛选条件的 TaskQueryFilter。
 * @param queryObj Fastify 请求查询对象。
 * @returns 强类型任务查询条件。
 */
function buildTaskQueryFilter(queryObj: TasksQuerystring): types.TaskQueryFilter {
  const statuses = parseStatusFilterQuery(queryObj.status);
  const executor = parseOptionalQueryEnum(queryObj.executor, types.WORKBENCH_TASK_EXECUTORS, 'executor');
  const patrol = parseOptionalQueryEnum(queryObj.patrol, types.WORKBENCH_TASK_PATROL_MODES, 'patrol');
  const humanOnly = parseOptionalQueryBool(queryObj.humanOnly, 'humanOnly');
  const sessionId = queryObj.sessionId?.trim() || undefined;
  const quadrant = parseOptionalQueryEnum(queryObj.quadrant, types.WORKBENCH_TASK_QUADRANTS, 'quadrant');
  const priority = parseOptionalQueryEnum(queryObj.priority, types.WORKBENCH_TASK_PRIORITIES, 'priority');
  const listName = queryObj.list?.trim() || undefined;
  const tagName = queryObj.tag?.trim() || undefined;
  const keyword = queryObj.q?.trim() || undefined;
  const includeTrashed = queryObj.includeTrashed === 'true' || queryObj.includeTrashed === '1';

  return {
    statuses,
    executor,
    patrol,
    humanOnly,
    sessionId,
    list: listName,
    quadrant,
    priority,
    tag: tagName,
    keyword,
    includeTrashed,
  };
}

/**
 * 根据文件扩展名返回标准 Content-Type 响应头。
 * @param filePath 磁盘文件路径。
 * @returns MIME 字符串。
 */
function getMimeTypeForFile(filePath: string): string {
  const extName = path.extname(filePath).toLowerCase();
  return STATIC_MIME_TYPES[extName] ?? 'application/octet-stream';
}

/**
 * 积木AI工作台（清单版）Fastify 5 服务类。
 */
export class WorkbenchServer {
  private readonly serverOptions: WorkbenchServerOptions;    /** 已校验服务监听与目录选项 */
  private readonly taskStore: taskStoreMod.TaskStore;        /** 任务原子存储管理器 */
  private readonly fastifyApp: FastifyInstance;              /** 底层 Fastify 5 实例 */
  private readonly webDistDir: string;                       /** 前端静态产物根目录 */
  private boundPort: number;                                 /** 实际绑定的监听端口 */
  private isListening = false;                               /** 是否已启动 HTTP 监听 */
  private mainSyncOnline = false;                            /** 主服务 tasks API 最近探测在线状态 */

  /**
   * 构造工作台 HTTP 服务并挂接全部 API 与静态资源路由。
   * @param taskStore 任务原子存储实例。
   * @param serverOptions 服务监听、令牌与静态目录配置。
   */
  constructor(taskStore: taskStoreMod.TaskStore, serverOptions: WorkbenchServerOptions) {
    this.taskStore = taskStore;
    this.serverOptions = serverOptions;
    this.boundPort = serverOptions.port;
    this.mainSyncOnline = serverOptions.initialMainSyncOnline === true;
    this.webDistDir = serverOptions.webDistDir ?? path.resolve(import.meta.dirname, '..', 'dist', 'web');
    //G trustProxy 强制关闭，防止 X-Forwarded-For 伪造本机 IP 绕过 SEC-01。
    this.fastifyApp = fastifyMod.fastify({ logger: false, trustProxy: false });
    this.registerAllRoutes();
  }

  /**
   * 获取当前实际绑定的端口号。
   * @returns 监听端口号。
   */
  getPort(): number {
    return this.boundPort;
  }

  /**
   * 获取底层 Fastify 实例（供无端口 inject 测试使用）。
   * @returns FastifyInstance 实例。
   */
  getFastify(): FastifyInstance {
    return this.fastifyApp;
  }

  /**
   * 从当前 HTTP 请求构建 SEC-01 鉴权上下文。
   * @param httpRequest Fastify 请求对象。
   * @returns 鉴权结果上下文。
   */
  getRequestAuth(httpRequest: FastifyRequest): security.AuthContext {
    const customTokenHeader =
      getSingleHeader(httpRequest.headers['x-workbench-token'])
      ?? getSingleHeader(httpRequest.headers['x-jimu-token']);

    return security.verifyRequestAuth({
      remoteAddress: httpRequest.ip,
      authHeader: getSingleHeader(httpRequest.headers.authorization),
      tokenHeader: customTokenHeader,
      configuredToken: this.serverOptions.token,
    });
  }

  /**
   * 从 HTTP 请求头与可选请求体解析调用主体身份（human 或 bot）。
   * @param httpRequest Fastify 请求对象。
   * @returns 调用主体类型。
   */
  getRequestActor(httpRequest: FastifyRequest): security.WorkbenchTaskActor {
    let bodyActor: unknown;
    const rawBody = httpRequest.body;
    if (typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)) {
      const bodyMap = rawBody as Record<string, unknown>;
      bodyActor = bodyMap.actor ?? bodyMap.requestActor;
    }
    return security.resolveRequestActor({
      headers: httpRequest.headers,
      bodyActor,
    });
  }

  /**
   * 安全解析当前生效的主服务 tasks 接口地址用于健康探针展示。
   * @returns 规范化 URL 或默认回退地址。
   */
  private getResolvedMainApiUrlSafe(): string {
    try {
      return mainSyncMod.resolveMainTasksApiUrl(this.serverOptions.mainApiUrl);
    } catch {
      return mainSyncMod.DEFAULT_MAIN_TASKS_API;
    }
  }

  /**
   * 启动 HTTP 服务并返回真实绑定的 host 与 port。
   * @returns 监听地址信息。
   */
  async start(): Promise<{ readonly host: string; readonly port: number }> {
    if (this.isListening) return { host: this.serverOptions.host, port: this.boundPort };

    await this.fastifyApp.listen({ host: this.serverOptions.host, port: this.serverOptions.port });
    const boundAddress = this.fastifyApp.server.address();
    if (boundAddress !== null && typeof boundAddress !== 'string') {
      this.boundPort = boundAddress.port;
    }
    this.isListening = true;
    return { host: this.serverOptions.host, port: this.boundPort };
  }

  /**
   * 优雅关闭 Fastify 服务与底层套接字。
   */
  async close(): Promise<void> {
    this.isListening = false;
    await this.fastifyApp.close();
  }

  /**
   * 统一将异常映射为结构化 HTTP 响应（保留 400 / 401 / 403 / 404 / 409 状态码）。
   * @param thrownError 捕获的异常对象。
   * @param httpReply Fastify 响应句柄。
   */
  private handleRouteError(thrownError: unknown, httpReply: FastifyReply): void {
    if (thrownError instanceof security.LockConflictError) {
      void httpReply.code(409).send({
        ok: false,
        code: thrownError.code,
        error: thrownError.message,
        conflicts: thrownError.conflicts,
      });
      return;
    }
    if (thrownError instanceof security.WorkbenchHttpError) {
      void httpReply.code(thrownError.statusCode).send({
        ok: false,
        code: thrownError.code,
        error: thrownError.message,
      });
      return;
    }

    let statusCode = 500;
    if (typeof thrownError === 'object' && thrownError !== null) {
      const errMeta = thrownError as { statusCode?: unknown };
      if (typeof errMeta.statusCode === 'number' && errMeta.statusCode >= 400 && errMeta.statusCode < 500) {
        statusCode = errMeta.statusCode;
      }
    }

    let errorMessage = String(thrownError);
    if (thrownError instanceof Error) {
      errorMessage = thrownError.message;
    }
    void httpReply.code(statusCode).send({ ok: false, error: errorMessage });
  }

  /**
   * 安全读取并发送 dist/web 目录下的静态文件。
   * @param relativePath 相对静态根目录的文件路径。
   * @param httpReply Fastify 响应句柄。
   */
  private sendStaticFile(relativePath: string, httpReply: FastifyReply): FastifyReply {
    const resolvedPath = security.resolveSafeStaticPath(this.webDistDir, relativePath);
    if (resolvedPath === undefined || !fs.existsSync(resolvedPath) || fs.statSync(resolvedPath).isDirectory()) {
      return httpReply.code(404).send({ ok: false, error: '静态资源不存在' });
    }

    const fileBuffer = fs.readFileSync(resolvedPath);
    const mimeType = getMimeTypeForFile(resolvedPath);
    return httpReply.type(mimeType).send(fileBuffer);
  }

  /**
   * 挂载全部 REST API 路由与前端静态托管路由（同时兼容根路径 `/` 与反代前缀 `/workbench/`）。
   */
  private registerAllRoutes(): void {
    this.fastifyApp.setErrorHandler((thrownError, _req, httpReply) => {
      this.handleRouteError(thrownError, httpReply);
    });

    //G 兼容无尾斜杠直接访问 `/workbench`，重定向至 `/workbench/` 以保证相对静态资源路径不偏移。
    this.fastifyApp.get('/workbench', async (httpRequest, httpReply) => {
      const queryIndex = httpRequest.url.indexOf('?');
      let querySuffix = '';
      if (queryIndex >= 0) {
        querySuffix = httpRequest.url.slice(queryIndex);
      }
      return httpReply.redirect(`/workbench/${querySuffix}`);
    });

    for (const routePrefix of WORKBENCH_ROUTE_PREFIXES) {
      this.registerPrefixRoutes(routePrefix);
    }
  }

  /**
   * 在指定路由前缀下注册全套工作台 API 与静态页面资源路由。
   * @param routePrefix 路由前缀（空串表示根路径，`/workbench` 表示子路径反代透传）。
   */
  private registerPrefixRoutes(routePrefix: string): void {
    //M 1. 健康探针接口（返回服务版本、账本修订号与主服务连接状态，不含敏感信息）。
    this.fastifyApp.get(`${routePrefix}/api/workbench/health`, async () => {
      return {
        ok: true,                                         /** 健康检查成功标记 */
        service: 'jimubots-workbench',                    /** 独立工作台服务标识 */
        version: WORKBENCH_VERSION,                       /** 服务版本号 */
        host: this.serverOptions.host,                    /** 实际监听主机（默认 127.0.0.1） */
        port: this.boundPort,                             /** 实际监听端口（默认 30184） */
        dataDirName: this.serverOptions.dataDirName,      /** 数据目录显示名称 */
        revision: this.taskStore.getRevision(),           /** 当前账本修订号 */
        mainApiUrl: this.getResolvedMainApiUrlSafe(),     /** 探测的主服务 /api/tasks 地址 */
        mainSyncOnline: this.mainSyncOnline,              /** 最近一次探测/同步的主服务在线标志 */
      };
    });

    //M 2. 查询任务列表、多维筛选与工作台统计快照。
    this.fastifyApp.get<{ Querystring: TasksQuerystring }>(
      `${routePrefix}/api/workbench/tasks`,
      async (httpRequest) => {
        security.requireVerified(this.getRequestAuth(httpRequest));
        const queryFilter = buildTaskQueryFilter(httpRequest.query);
        return this.taskStore.listTasks(queryFilter);
      },
    );

    //M 3. 新建任务卡（进入 running 时校验 409 占坑防撞锁，AI 创建 humanOnly 终态返回 403）。
    this.fastifyApp.post(`${routePrefix}/api/workbench/tasks`, async (httpRequest) => {
      security.requireVerified(this.getRequestAuth(httpRequest));
      const actor = this.getRequestActor(httpRequest);
      const mutationResult = this.taskStore.createTask(httpRequest.body, actor);
      return { ok: true, ...mutationResult };
    });

    //M 4. 局部更新任务卡（支持 PATCH 与 PUT，撞锁返回 409，AI 改 humanOnly 返回 403）。
    this.fastifyApp.route<{ Params: { id: string } }>({
      method: ['PATCH', 'PUT'],
      url: `${routePrefix}/api/workbench/tasks/:id`,
      handler: async (httpRequest) => {
        security.requireVerified(this.getRequestAuth(httpRequest));
        const taskId = readRequiredIdParam(httpRequest.params);
        const actor = this.getRequestActor(httpRequest);
        const mutationResult = this.taskStore.patchTask(taskId, httpRequest.body, actor);
        return { ok: true, ...mutationResult };
      },
    });

    //M 5. 追加时间线进展事件并自动刷新心跳时间戳（humanOnly 任务拦死 AI/bot）。
    this.fastifyApp.post<{ Params: { id: string } }>(
      `${routePrefix}/api/workbench/tasks/:id/events`,
      async (httpRequest) => {
        security.requireVerified(this.getRequestAuth(httpRequest));
        const taskId = readRequiredIdParam(httpRequest.params);
        const actor = this.getRequestActor(httpRequest);
        const eventResult = this.taskStore.appendEvent(taskId, httpRequest.body, actor);
        return { ok: true, ...eventResult };
      },
    );

    //M 6. 切换习惯打卡日期（缺省为本地当天 YYYY-MM-DD，humanOnly 任务拦死 AI/bot）。
    this.fastifyApp.post<{ Params: { id: string } }>(
      `${routePrefix}/api/workbench/tasks/:id/checkin`,
      async (httpRequest) => {
        security.requireVerified(this.getRequestAuth(httpRequest));
        const taskId = readRequiredIdParam(httpRequest.params);
        const actor = this.getRequestActor(httpRequest);
        const checkinResult = this.taskStore.toggleCheckIn(taskId, httpRequest.body, actor);
        return { ok: true, ...checkinResult };
      },
    );

    //M 7. 永久删除指定任务卡（humanOnly 任务拦死 AI/bot）。
    this.fastifyApp.delete<{ Params: { id: string } }>(
      `${routePrefix}/api/workbench/tasks/:id`,
      async (httpRequest) => {
        security.requireVerified(this.getRequestAuth(httpRequest));
        const taskId = readRequiredIdParam(httpRequest.params);
        const actor = this.getRequestActor(httpRequest);
        const deleteResult = this.taskStore.deleteTask(taskId, actor);
        return { ok: true, ...deleteResult };
      },
    );

    //M 8. 新建自定义清单分组（同名幂等返回）。
    this.fastifyApp.post(`${routePrefix}/api/workbench/lists`, async (httpRequest) => {
      security.requireVerified(this.getRequestAuth(httpRequest));
      const listResult = this.taskStore.createList(httpRequest.body);
      return { ok: true, ...listResult };
    });

    //M 9. 主库同步桥接接口：双向同步 JimuBots 主服务 /api/tasks（离线平滑降级零报错）。
    this.fastifyApp.post(`${routePrefix}/api/workbench/sync-main-tasks`, async (httpRequest) => {
      const auth = this.getRequestAuth(httpRequest);
      security.requireVerified(auth);

      let reqBody: Record<string, unknown> = {};
      if (httpRequest.body !== undefined && httpRequest.body !== null) {
        if (typeof httpRequest.body !== 'object' || Array.isArray(httpRequest.body)) {
          throw new security.WorkbenchHttpError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        reqBody = httpRequest.body as Record<string, unknown>;
      }

      let overrideMainApiUrl = this.serverOptions.mainApiUrl;
      if (typeof reqBody.mainApiUrl === 'string' && reqBody.mainApiUrl.trim().length > 0) {
        //G 仅允许本机请求显式指定自定义同步地址，阻止远端请求引发 SSRF。
        security.requireLocalVerified(auth);
        overrideMainApiUrl = reqBody.mainApiUrl.trim();
      }

      let direction: mainSyncMod.MainSyncDirection = 'both';
      if (reqBody.direction !== undefined) {
        if (reqBody.direction !== 'both' && reqBody.direction !== 'pull' && reqBody.direction !== 'push') {
          throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'direction 必须为 both / pull / push');
        }
        direction = reqBody.direction;
      }

      let mainApiToken = this.serverOptions.mainApiToken;
      if (typeof reqBody.token === 'string' && reqBody.token.trim().length > 0) {
        mainApiToken = reqBody.token.trim();
      }

      const syncResult = await mainSyncMod.syncWithMainTasksService(this.taskStore, {
        mainApiUrl: overrideMainApiUrl,
        mainApiToken,
        direction,
      });
      this.mainSyncOnline = syncResult.online;
      return syncResult;
    });

    //M 10. 从前端上传或提交 JSON 快照导入（仅写入工作台自有数据目录，绝不修改源文件）。
    this.fastifyApp.post(`${routePrefix}/api/workbench/import`, async (httpRequest) => {
      security.requireVerified(this.getRequestAuth(httpRequest));
      const reqBody = (httpRequest.body ?? {}) as Record<string, unknown>;
      let importMode: 'merge' | 'replace' = 'merge';
      if (reqBody.mode === 'replace') {
        importMode = 'replace';
      }
      const snapshotPayload = reqBody.snapshot ?? reqBody;
      const importResult = this.taskStore.importSnapshot(snapshotPayload, importMode);
      return { ok: true, ...importResult };
    });

    //M 11. 本机专用只读导入本地指定 control-plane-tasks.json 路径副本（SEC-03 严格限制本机）。
    this.fastifyApp.post(`${routePrefix}/api/workbench/import-file`, async (httpRequest) => {
      security.requireLocalVerified(this.getRequestAuth(httpRequest));
      const reqBody = (httpRequest.body ?? {}) as Record<string, unknown>;
      if (typeof reqBody.filePath !== 'string' || reqBody.filePath.trim().length === 0) {
        throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'filePath 必须为非空路径字符串');
      }
      let importMode: 'merge' | 'replace' = 'merge';
      if (reqBody.mode === 'replace') {
        importMode = 'replace';
      }
      const importResult = this.taskStore.importFromReadOnlyFile(reqBody.filePath.trim(), importMode);
      return { ok: true, ...importResult };
    });

    //M 12. 静态页面入口（GET / 与 /index.html）及构建资源托管（dist/web）。
    this.fastifyApp.get(`${routePrefix}/`, async (_httpRequest, httpReply) => {
      return this.sendStaticFile('index.html', httpReply);
    });
    this.fastifyApp.get(`${routePrefix}/index.html`, async (_httpRequest, httpReply) => {
      return this.sendStaticFile('index.html', httpReply);
    });
    this.fastifyApp.get(`${routePrefix}/assets/*`, async (httpRequest, httpReply) => {
      const reqPath = (httpRequest.url.split('?')[0] ?? '').slice(routePrefix.length);
      return this.sendStaticFile(reqPath, httpReply);
    });
    this.fastifyApp.get(`${routePrefix}/:assetFile`, async (httpRequest, httpReply) => {
      const reqParams = httpRequest.params as { assetFile?: string };
      const assetFile = reqParams.assetFile ?? '';
      if (assetFile.startsWith('api')) {
        return httpReply.code(404).send({ ok: false, error: 'not_found' });
      }
      return this.sendStaticFile(assetFile, httpReply);
    });
  }
}
