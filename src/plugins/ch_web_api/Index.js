// @ts-check
/**
 * 积木 AI 首选纯净 HTTP 渠道插件（Cordis Service: webApi，插件名 ch_web_api）：
 * 基于 Fastify 5 挂载 dist/web/ 前端（暗黑科技风 / Bot 对话 / 设置 / 刷新 / 交互式引导），
 * 默认独立开发端口 127.0.0.1:30086（严禁默认占用 30186）。
 */
import * as cordis from 'cordis';
import * as fastify from 'fastify';
import * as configParser from '../../utils/ConfigParser.js';
import * as apiRoutes from './ApiRoutes.js';
import * as approvalRoutes from './ApprovalRoutes.js';
import * as attachmentRoutes from './AttachmentRoutes.js';
import * as catalogRoutes from './CatalogRoutes.js';
import * as checklistRoutes from './ChecklistRoutes.js';
import * as devRoutes from './DevRoutes.js';
import * as feishuRoutes from './FeishuRoutes.js';
import * as httpTrace from './HttpTrace.js';
import * as knowledgeApiRoutes from './KnowledgeApiRoutes.js';
import * as relayRoutes from './RelayRoutes.js';
import * as schedulerRoutes from './SchedulerRoutes.js';
import * as sessionArtifactRoutes from './SessionArtifactRoutes.js';
import * as sessionMapRoute from './SessionMapRoute.js';
import * as sessionRoutes from './SessionRoutes.js';
import * as staticServe from './StaticServe.js';
import * as thinkingGraphRoutes from './ThinkingGraphRoutes.js';
import * as vgrRoutes from './VgrRoutes.js';
import * as voiceDecisionRoutes from './VoiceDecisionRoutes.js';
import * as workspaceRoutes from './WorkspaceRoutes.js';

/** 默认绑定主机地址。 */
const DEFAULT_HTTP_HOST = '127.0.0.1';

/** 默认独立开发端口号（严格与线上 30186 隔离）。 */
const DEFAULT_HTTP_PORT = 30086;

/** Fastify 单次 HTTP 请求体最大允许字节上限（150 MiB，支撑约 100 MiB 原文件经 Base64 上传）。 */
const MAX_HTTP_BODY_BYTES = 150 * 1024 * 1024;

/** web_preferences 表建表 SQL（由 ch_web_api 自行定义并交 Store 登记，预留 ext_json 扩展列）。 */
const WEB_PREFS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS web_preferences (
  pref_key    TEXT    PRIMARY KEY,                    -- 前端偏好配置唯一键名（如 console_prefs）
  value_json  TEXT    NOT NULL,                       -- 序列化后的偏好配置 JSON 内容
  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  updated_at  INTEGER NOT NULL                        -- 最近保存毫秒时间戳
);`.trim();

/**
 * Cordis HTTP 渠道服务（遵循 ch_ 前缀规范）。
 * 调用方：由 src/plugins/Index.js 在启用 webApi 时挂载，全仓经 Bus 访问。
 */
export class WebApiChannel extends cordis.Service {
  /** 依赖骨架、存储、决策与机器人服务。 */
  static inject = ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots', 'decision'];

  /**
   * 插件自声明能力清单：暴露绑定主机、端口、基址与启动监听方法。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'ch_web_api',                                                        /** 插件唯一名称 */
    serviceKey: 'webApi',                                                      /** 挂载到 Cordis 的服务键名 */
    summary: '提供纯粹 HTTP+JSON 对话后端并托管 dist/web/ 前端界面',           /** 插件核心职责 */
    inject: ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots', 'decision'], /** 前置服务依赖 */
    emits: [],                                                                 /** 本渠道不主动发业务事件 */
    listens: [
      { event: 'relay/inbox-created', handler: 'wakeRelayWaiters', description: '收到中继新消息事件后立即唤醒对应长轮询等待器' },
    ],                                                                         /** 监听事件清单 */
    exports: [
      { name: 'host', kind: 'readonly', description: '当前 HTTP 服务监听主机地址' },
      { name: 'port', kind: 'readonly', description: '当前 HTTP 服务实际监听端口号' },
      { name: 'baseUrl', kind: 'readonly', description: '当前 HTTP 服务完整监听基址' },
      { name: 'startListening', kind: 'method', description: '启动监听：绑定并启动 Fastify HTTP 监听端口' },
    ],                                                                         /** 对外暴露成员白名单 */
  };

  /**
   * 构造 HTTP 渠道插件：注册偏好表、装配 Fastify 路由并绑定卸载清理。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段按配置挂载实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{
   *   readonly bus: import('../../Bus.ts').Bus,
   *   readonly host?: string,
   *   readonly port?: number,
   * }} config 总线句柄与可选端口配置。
   */
  constructor(ctx, config) {
    super(ctx, 'webApi');

    //==========================================================
    //  1. 绑定总线句柄并解析监听主机、端口、前端目录与包版本号
    //==========================================================
    /**
     * 强类型总线显式门面实例。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * HTTP 服务监听主机地址。
     * @readonly
     * @type {string}
     */
    this.host = DEFAULT_HTTP_HOST;
    if (config.host !== undefined && config.host.trim().length > 0) {
      this.host = config.host.trim();
    }
    /**
     * HTTP 服务实际监听端口号。
     * @type {number}
     */
    this.port = DEFAULT_HTTP_PORT;
    if (config.port !== undefined && Number.isInteger(config.port) && config.port >= 0) {
      this.port = config.port;
    }
    /**
     * HTTP 服务完整监听基址。
     * @type {string}
     */
    this.baseUrl = `http://${this.host}:${String(this.port)}`;
    /**
     * 前端静态构建产物根目录绝对路径（直接调用统一探测函数，消除单次调用包装）。
     * @private
     * @readonly
     * @type {string | undefined}
     */
    this.webDistDir = staticServe.findStaticDirByName('web');
    /**
     * 独立手机版前端静态构建产物根目录绝对路径。
     * @private
     * @readonly
     * @type {string | undefined}
     */
    this.mobileWebDistDir = staticServe.findStaticDirByName('web-mobile');
    /**
     * 当前应用包版本号（直接读取 ConfigParser，消除单调用透传函数）。
     * @private
     * @readonly
     * @type {string}
     */
    this.appVersion = configParser.readPackageVersion();

    //==========================================================
    //  2. 向 Store 幂等登记前端偏好持久化表（web_preferences）
    //==========================================================
    this.bus.CallFn({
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

    //==========================================================
    //  3. 创建 Fastify 实例并按序装配钩子、静态目录与全量业务路由
    //==========================================================
    /**
     * 底层 Fastify 5 HTTP 服务实例。
     * @private
     * @readonly
     * @type {import('fastify').FastifyInstance}
     */
    this.app = fastify.fastify({ logger: false, bodyLimit: MAX_HTTP_BODY_BYTES });
    httpTrace.挂载请求日志钩子({ app: this.app, bus: this.bus });
    staticServe.挂载前端静态路由({
      app: this.app,
      webDistDir: this.webDistDir,
      mobileWebDistDir: this.mobileWebDistDir,
    });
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
    feishuRoutes.注册飞书控制路由({
      app: this.app,
      bus: this.bus,
    });
    approvalRoutes.注册命令审核与闪烁路由({
      app: this.app,
      bus: this.bus,
    });
    devRoutes.注册开发调试路由({
      app: this.app,
      bus: this.bus,
    });
    sessionMapRoute.注册会话地图路由({
      app: this.app,
      bus: this.bus,
    });
    workspaceRoutes.注册工作区路由({
      app: this.app,
      bus: this.bus,
    });
    checklistRoutes.注册工作清单路由({
      app: this.app,
      bus: this.bus,
    });
    schedulerRoutes.注册定时任务路由({
      app: this.app,
      bus: this.bus,
    });
    sessionRoutes.注册会话与对话路由({
      app: this.app,
      bus: this.bus,
    });
    sessionArtifactRoutes.注册会话产物路由({
      app: this.app,
      bus: this.bus,
    });
    relayRoutes.注册外置中继路由({
      app: this.app,
      bus: this.bus,
    });
    attachmentRoutes.注册附件托管路由({
      app: this.app,
      bus: this.bus,
    });
    vgrRoutes.注册Vgr记忆库路由({
      app: this.app,
      bus: this.bus,
    });
    voiceDecisionRoutes.注册语音与决策路由({
      app: this.app,
      bus: this.bus,
    });
    thinkingGraphRoutes.注册思考图路由({
      app: this.app,
      bus: this.bus,
    });
    knowledgeApiRoutes.注册知识库路由({
      app: this.app,
      bus: this.bus,
    });

    //==========================================================
    //  4. 登记 Cordis 卸载钩子确保停机时优雅关闭 Fastify 端口
    //==========================================================
    const fastifyRef = this.app;                                               // 供卸载回调捕获 Fastify 实例引用
    this.ctx.effect(() => {
      return async () => {
        await fastifyRef.close();
      };
    });
  }

  /**
   * 启动监听：绑定并启动 Fastify TCP 端口监听，兼容 port=0 临时端口并更新实际端口号。
   * 调用方：由 src/plugins/Index.js（autoListen 时）及 src/Serve.js 经 bus.callFn 调用。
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
   * 暴露底层 Fastify 实例（仅用于离线自检无端口 inject 测试）。
   * 调用方：由 src/Check_App.ts 的 resolveWebApiFastify 辅助函数调用。
   * @returns {import('fastify').FastifyInstance} Fastify 实例。
   */
  getFastifyForTest() {
    return this.app;
  }
}

// 第一版已砍掉 SSE 流推送，前端改为极简轮询整块刷新；若后续需要逐字流式输出或服务端主动推送，再按需评估恢复。
