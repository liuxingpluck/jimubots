// @ts-check
/**
 * 积木 AI 首选纯净 HTTP 渠道插件（Cordis Service: webApi，模块名 ch_web_api）：
 * 基于 Fastify 5 挂载 dist/web/ 前端（暗黑科技风 / Bot 对话 / 设置 / 刷新 / 交互式引导），
 * 默认独立开发端口 127.0.0.1:30086（严禁默认占用 30186）。
 */
import * as cordis from 'cordis';
import * as fastifyMod from 'fastify';
import * as apiRoutes from './ApiRoutes.js';
import * as catalogRoutes from './CatalogRoutes.js';
import * as chatArchive from './ChatArchive.js';
import * as chatHelpers from './ChatHelpers.js';
import * as devRoutes from './DevRoutes.js';
import * as httpTrace from './HttpTrace.js';
import * as sessionMapRoute from './SessionMapRoute.js';
import * as sessionRoutes from './SessionRoutes.js';
import * as sseHubMod from './SseHub.js';
import * as staticServe from './StaticServe.js';

/** 默认绑定主机地址。 */
const DEFAULT_HTTP_HOST = '127.0.0.1';

/** 默认独立开发端口号（严格与线上 30186 隔离）。 */
const DEFAULT_HTTP_PORT = 30086;

/** web_preferences 表建表 SQL（由 ch_web_api 自行定义并交 Store 登记，预留 ext_json 扩展列）。 */
const WEB_PREFS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS web_preferences (
  pref_key    TEXT    PRIMARY KEY,                    -- 前端偏好配置唯一键名（如 console_prefs）
  value_json  TEXT    NOT NULL,                       -- 序列化后的偏好配置 JSON 内容
  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  updated_at  INTEGER NOT NULL                        -- 最近保存毫秒时间戳
);`.trim();

/** Cordis HTTP 渠道服务（遵循 ch_ 前缀规范）。 */
export class WebApiChannel extends cordis.Service {
  static inject = ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots'];  /** 依赖骨架、存储与机器人服务 */

  /**
   * 模块自声明能力清单：暴露绑定主机、端口、基址与启动监听方法。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'ch_web_api',                                                        /** 模块唯一名称 */
    serviceKey: 'webApi',                                                      /** 挂载到 Cordis 的服务键名 */
    summary: '提供纯粹 HTTP+JSON/SSE 对话后端并托管 dist/web/ 前端界面',       /** 模块核心职责 */
    inject: ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots'], /** 前置服务依赖 */
    emits: [],                                                                 /** 本渠道不主动发业务事件 */
    listens: [
      { event: 'session/new-message', handler: 'archiveWebChat', description: 'Web 渠道消息按天追加写入可读归档' },
      { event: 'session/change', handler: 'pushSseSessionChange', description: '会话状态变更时向 SSE 客户端推帧' },
    ],                                                                         /** 监听事件清单 */
    exports: [
      { name: 'host', kind: 'readonly', description: '当前 HTTP 服务监听主机地址' },
      { name: 'port', kind: 'readonly', description: '当前 HTTP 服务实际监听端口号' },
      { name: 'baseUrl', kind: 'readonly', description: '当前 HTTP 服务完整监听基址' },
      { name: 'startListening', kind: 'method', description: '启动监听：绑定并启动 Fastify HTTP 监听端口' },
    ],                                                                         /** 对外暴露成员白名单 */
  };

  /**
   * 构造 HTTP 渠道插件：注册偏好表、装配 Fastify 路由、挂接总线监听并绑定卸载清理。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{
   *   readonly bus: import('../../Bus.ts').Bus,
   *   readonly host?: string,
   *   readonly port?: number,
   * }} config 总线句柄与可选端口配置。
   */
  constructor(ctx, config) {
    super(ctx, 'webApi');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;
    /** @readonly @type {string} */
    this.host = DEFAULT_HTTP_HOST;
    if (config.host !== undefined && config.host.trim().length > 0) {
      this.host = config.host.trim();
    }
    /** @type {number} */
    this.port = DEFAULT_HTTP_PORT;
    if (config.port !== undefined && Number.isInteger(config.port) && config.port >= 0) {
      this.port = config.port;
    }
    /** @type {string} */
    this.baseUrl = `http://${this.host}:${String(this.port)}`;
    /** @private @readonly @type {sseHubMod.WebSseHub} */
    this.sseHub = new sseHubMod.WebSseHub();
    /** @private @readonly @type {chatArchive.网页聊天归档} */
    this.chatArchive = new chatArchive.网页聊天归档({ bus: this.bus });
    this.chatArchive.start();
    /** @private @readonly @type {string | undefined} */
    this.webDistDir = staticServe.findWebDir();
    /** @private @readonly @type {string} */
    this.appVersion = chatHelpers.readPackageVersion();

    // 向 Store 自声明并幂等注册 web_preferences 表，独立管理前端界面引导偏好。
    this.bus.callFn({
      from: 'ch_web_api',
      plugin: 'store',
      fn: 'registerTable',
      args: [
        {
          plugin: 'ch_web_api',
          name: 'web_preferences',
          createSql: WEB_PREFS_CREATE_SQL,
        },
      ],
      reason: '初始化：注册前端引导与界面偏好持久化表',
    });

    // 创建无噪声 Fastify 实例并挂载来源校验与日志钩子，按静态资源 -> 系统配置 -> 会话对话顺序注册路由。
    /** @private @readonly @type {import('fastify').FastifyInstance} */
    this.app = fastifyMod.fastify({ logger: false });
    // 第一道请求钩子：非回环 Host 或跨站 Origin 写请求直接 403，不进入后续日志钩子与业务路由。
    this.app.addHook('onRequest', (req, reply, done) => {
      if (!chatHelpers.是否可信本机请求({ req })) {
        reply.code(403).send({ ok: false, error: 'forbidden_host_or_origin' });
        return;
      }
      done();
    });
    httpTrace.挂载请求日志钩子({ app: this.app, bus: this.bus });
    staticServe.挂载前端静态路由({ app: this.app, webDistDir: this.webDistDir });
    apiRoutes.注册系统与配置路由({
      app: this.app,
      bus: this.bus,
      getPort: () => this.port,
      appVersion: this.appVersion,
    });
    catalogRoutes.注册目录查询路由({
      app: this.app,
      bus: this.bus,
    });
    devRoutes.注册开发调试路由({
      app: this.app,
    });
    sessionMapRoute.注册会话地图路由({
      app: this.app,
      bus: this.bus,
    });
    sessionRoutes.注册会话与对话路由({
      app: this.app,
      bus: this.bus,
      sseHub: this.sseHub,
    });

    this.bus.on({
      module: 'ch_web_api',
      event: 'session/change',
      handlerName: 'pushSseSessionChange',
      reason: '推送会话状态迁移帧至在线 SSE 客户端',
      handler: (payload) => {
        this.sseHub.broadcastSessionChange({ session: payload.session, prevState: payload.prevState });
      },
    });

    const sseHubRef = this.sseHub;
    const fastifyRef = this.app;
    const archiveRef = this.chatArchive;
    this.ctx.effect(() => {
      return async () => {
        sseHubRef.closeAll();
        await fastifyRef.close();
        await archiveRef.close();
      };
    });
  }

  /**
   * 启动监听：绑定并启动 Fastify TCP 端口监听，兼容 port=0 临时端口并更新实际端口号。
   * @returns {Promise<void>} 监听就绪承诺。
   */
  async startListening() {
    await this.app.listen({ host: this.host, port: this.port });
    // 当传入 port=0 申请临时端口时，回写系统分配的真实端口与完整基址。
    const addr = this.app.server.address();
    if (addr !== null && typeof addr !== 'string') {
      this.port = addr.port;
      this.baseUrl = `http://${this.host}:${String(this.port)}`;
    }
  }

  /**
   * 暴露底层 Fastify 实例（供 Check_App 使用 inject() 进行无端口路由自检）。
   * @returns {import('fastify').FastifyInstance} Fastify 实例。
   */
  getFastifyForTest() {
    return this.app;
  }
}
