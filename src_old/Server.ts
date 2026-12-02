/**
 * Stage 1/2 HTTP 服务：基于 Fastify 5 构建，内置本机免令牌/远端固定令牌鉴权、SEC-01 路由与插件路由挂接事件。
 */
import * as fastifyMod from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServeOptions } from './utils/Checks.ts';
import * as security from './utils/Security.ts';
import * as sourceDir from './utils/SourceDir.ts';
import * as versionMod from './utils/Version.ts';
import * as webStatic from './utils/WebStatic.ts';

declare module 'cordis' {
  interface Events {
    'http/register'(server: JimuHttpServer): void | Promise<void>;  /** HTTP 监听前供插件挂接路由 */
  }
}

/** 当前 JimuBots 平台版本号（沿用 0.x.xxx 三位迭代号规范，统一来自仓根 version.json）。 */
export const APP_VERSION = versionMod.APP_VERSION;

/** 当前 JimuBots 桌面壳子版本号（统一来自仓根 version.json）。 */
export const SHELL_VERSION = versionMod.SHELL_VERSION;

/** 项目标识名。 */
export const PROJECT_NAME = 'jimubots';

/** 生效编码规则摘要条目。 */
export interface RuleSummaryItem {
  readonly id: string;         /** 规则编号（如 JM001） */
  readonly name: string;       /** ESLint 规则短名 */
  readonly summary: string;    /** 规则一句话中文说明 */
}

/** 生效安全铁律摘要条目。 */
export interface SecurityInvariantItem {
  readonly id: string;         /** 安全铁律编号（如 SEC-01） */
  readonly title: string;      /** 安全铁律标题 */
  readonly summary: string;    /** 安全防线核心要求摘要 */
}

/** 与 rules/RULES_MANIFEST.md 对齐的 12 条硬规则摘要。 */
export const ACTIVE_RULES: readonly RuleSummaryItem[] = [
  { id: 'JM001', name: 'no-ternary', summary: '禁止三元运算符' },
  { id: 'JM002', name: 'no-else', summary: '禁止 else 与 else if' },
  { id: 'JM003', name: 'no-switch', summary: '禁止 switch 语句' },
  { id: 'JM004', name: 'single-line-guard-if', summary: '单行简单 return 无大括号，其余 if 与循环必带大括号' },
  { id: 'JM005', name: 'blank-line-rhythm', summary: '单行守卫组后空一行，顶层函数/类间留空行，禁 3+ 空行' },
  { id: 'JM006', name: 'namespace-import-and-ext', summary: '命名空间导入 + import type + 显式相对扩展名' },
  { id: 'JM007', name: 'no-abs-path', summary: '禁止源码字面量硬编码机器绝对路径' },
  { id: 'JM008', name: 'naming-get-prefix', summary: '禁止 xxxOf 命名，统一使用 getXxx' },
  { id: 'JM009', name: 'line-width-and-readability', summary: '单行不超 120 字符，调用参数内禁嵌套 await' },
  { id: 'JM010', name: 'skeleton-boundary', summary: '骨架禁反向依赖 plugins，核心 4 文件去注释纯代码不超 600 行' },
  { id: 'JM011', name: 'member-trailing-comment', summary: 'src/ 接口与类型成员加行尾 /** */ 注释且连续行尾注释纵列对齐' },
  { id: 'JM012', name: 'require-function-jsdoc', summary: 'src/ 函数与全部类方法（含 private 与构造）须附带 /** */ JSDoc' },
];

/** 与 rules/SECURITY_INVARIANTS.md 对齐的 5 条 P0 原生安全铁律摘要。 */
export const ACTIVE_SECURITY_INVARIANTS: readonly SecurityInvariantItem[] = [
  { id: 'SEC-01', title: '防自审批 RCE', summary: '审批与执行统一 requireVerified，decideApproval 强制拦截 !verified' },
  { id: 'SEC-02', title: '配置写鉴权与防密钥劫持', summary: '配置写/重启强鉴权，脱敏含密码哈希，改 base_url 禁复用旧 Key' },
  { id: 'SEC-03', title: '文件检索防目录穿越', summary: '入口拒 .. 与绝对路径，结果逐条 realpath 核验工作区边界' },
  { id: 'SEC-04', title: '命令白名单防注入', summary: 'cwd 锁死仓根，禁剥离 cd &&，含换行/$/反引号/% 一律拒' },
  { id: 'SEC-05', title: '外联拉取防 SSRF', summary: '统一外链校验器禁内网元数据与运维端口，媒体限 32MB 与 MIME' },
];

/**
 * 读取 HTTP 头单值字符串（忽略数组头的多余项）。
 * @param headerValue Fastify 请求头值。
 * @returns 单字符串或 undefined。
 */
function getHeaderText(headerValue: string | string[] | undefined): string | undefined {
  if (typeof headerValue === 'string') return headerValue;
  if (Array.isArray(headerValue)) return headerValue[0];

  return undefined;
}

/** 可插拔账号会话令牌解析器签名（将原始 Bearer/Header 令牌同步映射为已核验 AuthContext）。 */
export type SessionTokenResolver = (rawToken: string) => security.AuthContext | undefined;

/** JimuBots（积木Bot）基于 Fastify 5 的核心 HTTP 服务类。 */
export class JimuHttpServer {
  private readonly serveOptions: ServeOptions;                          /** 已通过入口校验的服务监听与目录配置 */
  private readonly fastifyApp: FastifyInstance;                         /** 底层 Fastify 5 HTTP 实例 */
  private activeToken: string;                                          /** 当前生效的远端主鉴权固定令牌（boss_admin） */
  private activeWorkerToken: string;                                    /** 当前生效的外部协同专用令牌（worker_relay） */
  private boundPort: number;                                            /** 实际绑定的监听端口号 */
  private isListening = false;                                          /** HTTP 服务是否已进入监听状态 */
  private shutdownHandler: (() => Promise<void> | void) | undefined;    /** 服务优雅停机回调（由启动入口注入） */
  private sessionTokenResolver: SessionTokenResolver | undefined;       /** 可插拔账号会话令牌解析器（由 auth 注入） */

  /**
   * 创建 Fastify HTTP 服务实例（入参已由 Checks.checkServeOptions 完成一次性校验）。
   * @param serveOptions 已校验的服务配置。
   */
  constructor(serveOptions: ServeOptions) {
    this.serveOptions = serveOptions;
    this.activeToken = serveOptions.token;
    this.activeWorkerToken = serveOptions.workerToken;
    this.boundPort = serveOptions.port;
    this.fastifyApp = fastifyMod.fastify({ logger: false });
    this.registerRoutes();
  }

  /**
   * 获取当前实际绑定的监听端口。
   * @returns 端口号。
   */
  getPort(): number {
    return this.boundPort;
  }

  /**
   * 获取当前服务监听地址。
   * @returns 监听 host。
   */
  getHost(): string {
    return this.serveOptions.host;
  }

  /**
   * 获取当前数据目录名。
   * @returns 数据目录名称。
   */
  getDataDirName(): string {
    return this.serveOptions.dataDirName;
  }

  /**
   * 暴露底层 Fastify 实例（供插件挂载路由及无端口 inject 单测使用）。
   * @returns FastifyInstance 实例。
   */
  getFastify(): FastifyInstance {
    return this.fastifyApp;
  }

  /**
   * 在配置安全重读后更新生效中的远端鉴权令牌（可选同步刷新外部协同令牌）。
   * @param nextToken 新主令牌字符串。
   * @param nextWorkerToken 可选新外部协同令牌字符串。
   */
  updateToken(nextToken: string, nextWorkerToken?: string): void {
    this.activeToken = nextToken.trim();
    if (nextWorkerToken !== undefined) {
      this.activeWorkerToken = nextWorkerToken.trim();
    }
  }

  /**
   * 在配置安全重读后更新生效中的外部协同专用令牌（worker_relay）。
   * @param nextWorkerToken 新外部协同令牌字符串。
   */
  updateWorkerToken(nextWorkerToken: string): void {
    this.activeWorkerToken = nextWorkerToken.trim();
  }

  /**
   * 注入服务优雅停机回调（供 POST /api/admin/shutdown 在返回 200 后异步触发完整停机退出）。
   * @param handler 异步或同步优雅停机处理函数（传入 undefined 可清除回调）。
   */
  setShutdownHandler(handler: (() => Promise<void> | void) | undefined): void {
    this.shutdownHandler = handler;
  }

  /**
   * 注入可插拔账号会话令牌解析器（供 auth 插件在 http/register 挂载，传 undefined 可清除）。
   * @param resolver 账号会话令牌解析回调函数或 undefined。
   */
  setSessionTokenResolver(resolver: ((rawToken: string) => security.AuthContext | undefined) | undefined): void {
    this.sessionTokenResolver = resolver;
  }

  /**
   * 按本机免令牌、远端双令牌分权与可插拔账号会话规则构建请求鉴权上下文。
   * @param httpRequest Fastify 请求对象。
   * @returns 鉴权上下文。
   */
  getRequestAuth(httpRequest: FastifyRequest): security.AuthContext {
    const authHeader = getHeaderText(httpRequest.headers.authorization);
    const tokenHeader = getHeaderText(httpRequest.headers['x-jimu-token']);
    const baseAuth = security.verifyRequestAuth({
      remoteAddress: httpRequest.ip,                    /** 客户端远端 IP 地址 */
      authHeader,                                       /** Authorization 请求头 */
      tokenHeader,                                      /** x-jimu-token 请求头 */
      configuredToken: this.activeToken,                /** 服务端配置的主鉴权令牌 */
      configuredWorkerToken: this.activeWorkerToken,    /** 服务端配置的外部协同令牌 */
    });

    //G 即使源自本机回环，若请求显式携带 server.workerToken，也必须降权并锁死为 worker_relay 角色。
    if (
      baseAuth.isLocal
      && security.matchExplicitWorkerToken({
        authHeader,
        tokenHeader,
        configuredToken: this.activeToken,
        configuredWorkerToken: this.activeWorkerToken,
      })
    ) {
      return {
        verified: true,
        isLocal: true,
        role: 'worker_relay',
        reason: 'worker_token_verified',
      };
    }

    //M 远端未命中固定令牌或本机回环显式携带有效账号会话令牌时，优先解析出具体登录账号上下文。
    if (this.sessionTokenResolver !== undefined) {
      const providedToken = security.extractRequestToken(authHeader, tokenHeader);
      if (providedToken.length > 0 && (!baseAuth.verified || baseAuth.isLocal)) {
        const sessionAuth = this.sessionTokenResolver(providedToken);
        if (sessionAuth !== undefined && sessionAuth.verified) {
          return {
            ...sessionAuth,
            isLocal: baseAuth.isLocal,    /** 沿用底层套接字本机回环判定 */
          };
        }
      }
    }

    return baseAuth;
  }

  /**
   * 启动 Fastify HTTP 监听并返回实际绑定的 host 与 port。
   * @returns 监听地址信息。
   */
  async start(): Promise<{ host: string; port: number }> {
    if (this.isListening) return { host: this.serveOptions.host, port: this.boundPort };

    await this.fastifyApp.listen({ host: this.serveOptions.host, port: this.serveOptions.port });
    //M 兼容 port=0 随机临时端口场景：从实际监听地址回读系统分配的端口号。
    const boundAddress = this.fastifyApp.server.address();  //M 读取实际绑定端口（兼容 port=0 临时端口）
    if (boundAddress !== null && typeof boundAddress !== 'string') {
      this.boundPort = boundAddress.port;
    }
    this.isListening = true;
    return { host: this.serveOptions.host, port: this.boundPort };
  }

  /**
   * 优雅关闭 Fastify 服务并释放监听套接字。
   */
  async close(): Promise<void> {
    if (!this.isListening) {
      await this.fastifyApp.close();
      return;
    }

    this.isListening = false;
    await this.fastifyApp.close();
  }

  /**
   * 统一将 SecurityError 与 Fastify/业务 4xx 错误映射为标准 JSON 状态码响应（不吞掉 400/413 等 4xx）。
   * @param error 捕获的异常对象。
   * @param reply Fastify 响应对象。
   */
  private handleError(error: unknown, reply: FastifyReply): void {
    //G 优先透传原生 P0 安全拦截异常，附带 SEC-01~SEC-05 编号与对应 HTTP 状态码。
    if (error instanceof security.SecurityError) {
      void reply.code(error.statusCode).send({
        ok: false,               /** 请求失败标志 */
        code: error.code,        /** 安全铁律拦截编号 */
        error: error.message,    /** 安全拦截原因详情 */
      });
      return;
    }

    //M 保留 Fastify 解析层自带的 4xx 状态码（如 JSON 语法错误 400、请求体过大 413）。
    let statusCode = 500;
    let errorCode: string | undefined;
    if (typeof error === 'object' && error !== null) {
      const errorFields = error as { statusCode?: unknown; code?: unknown };  //M 保留 Fastify 原生 4xx 状态码与错误码
      if (typeof errorFields.statusCode === 'number' && errorFields.statusCode >= 400 && errorFields.statusCode < 500) {
        statusCode = errorFields.statusCode;
      }
      if (typeof errorFields.code === 'string' && errorFields.code.length > 0) {
        errorCode = errorFields.code;
      }
    }

    let errorDetail = String(error);
    if (error instanceof Error) {
      errorDetail = error.message;
    }

    const errorPayload: Record<string, unknown> = { ok: false, error: errorDetail };
    if (errorCode !== undefined) {
      errorPayload.code = errorCode;
    }
    void reply.code(statusCode).send(errorPayload);
  }

  /**
   * 注册健康探针、规则元数据与受保护安全演示路由。
   */
  private registerRoutes(): void {
    this.fastifyApp.setErrorHandler((error, _httpRequest, reply) => {
      this.handleError(error, reply);
    });

    //G Opus 5.5 P0 R1：对本机回环免令牌请求核验 Host 与 Origin/Sec-Fetch-Site，阻断回环 CSRF 与 DNS Rebinding。
    this.fastifyApp.addHook('onRequest', async (httpRequest) => {
      const requestAuth = this.getRequestAuth(httpRequest);
      const rawSocket = httpRequest.raw.socket as { readonly localPort?: number } | undefined;
      const allowSyntheticInjectHost = rawSocket?.localPort === undefined;
      security.assertLoopbackRequestTrusted({
        auth: requestAuth,                                                       /** 当前请求的鉴权上下文 */
        method: httpRequest.method,                                              /** HTTP 请求方法 */
        hostHeader: getHeaderText(httpRequest.headers.host),                     /** HTTP Host 请求头 */
        originHeader: getHeaderText(httpRequest.headers.origin),                 /** HTTP Origin 请求头 */
        fetchSiteHeader: getHeaderText(httpRequest.headers['sec-fetch-site']),   /** HTTP Sec-Fetch-Site 请求头 */
        boundPort: this.boundPort,                                               /** 服务实际监听端口号 */
        allowSyntheticInjectHost,                                                /** 仅测试 MockSocket 注入放行 localhost:80 */
      });

      //G SEC-01 协同令牌最小权限收缩：worker_relay 仅放行 /api/relay/*、/api/ctlist/*、/api/checklist/* 与 /api/decisions*。
      if (requestAuth.role === 'worker_relay') {
        security.assertWorkerRelayRouteAllowed({ rawUrl: httpRequest.raw.url ?? httpRequest.url });
      }
    });

    //M 健康探针接口：返回项目标识、源码目录、数据目录名、实际端口与引擎类型。
    this.fastifyApp.get('/api/health', async () => {
      return {
        ok: true,                                      /** 健康检查成功标志 */
        project: PROJECT_NAME,                         /** 平台项目标识名 */
        engine: 'fastify',                             /** 底层 HTTP 引擎标识 */
        sourceDir: sourceDir.SOURCE_DIR,               /** 后端源码根目录名 */
        dataDirName: this.serveOptions.dataDirName,    /** 当前运行数据目录名 */
        port: this.boundPort,                          /** 实际监听端口号 */
        version: APP_VERSION,                          /** 平台语义化版本号 */
        shellVersion: SHELL_VERSION,                   /** 桌面壳子语义化版本号 */
      };
    });

    //M 规则与安全铁律元数据接口：暴露 12 条硬规则与 5 条原生 P0 安全底线。
    this.fastifyApp.get('/api/meta/rules', async () => {
      return {
        ok: true,                                                      /** 元数据查询成功标志 */
        project: PROJECT_NAME,                                         /** 平台项目标识名 */
        rulesCount: ACTIVE_RULES.length,                               /** 生效编码规则总数 */
        securityInvariantsCount: ACTIVE_SECURITY_INVARIANTS.length,    /** 生效 P0 安全铁律总数 */
        rules: ACTIVE_RULES,                                           /** 12 条硬规则摘要列表 */
        securityInvariants: ACTIVE_SECURITY_INVARIANTS,                /** 5 条 P0 安全铁律摘要列表 */
      };
    });

    //M Stage 1 受保护演示路由：强制走 requireVerified，供本机/远端鉴权实测。
    this.fastifyApp.post('/api/admin/verify-check', async (httpRequest) => {
      const requestAuth = this.getRequestAuth(httpRequest);
      security.requireVerified(requestAuth);
      return {
        ok: true,                          /** 鉴权测试成功标志 */
        verified: requestAuth.verified,    /** 是否已通过核验 */
        isLocal: requestAuth.isLocal,      /** 是否来自本机回环 */
        role: requestAuth.role,            /** 鉴权角色（boss_admin / worker_relay） */
        reason: requestAuth.reason,        /** 鉴权判定原因编码 */
      };
    });

    //M Stage 1 审批决议演示路由：强制走 SEC-01 decideApproval，禁止未核验自批。
    this.fastifyApp.post('/api/admin/approval-decide', async (httpRequest) => {
      const requestAuth = this.getRequestAuth(httpRequest);
      const approvalBody = (httpRequest.body ?? {}) as Partial<security.ApprovalDecisionInput>;
      const approvalDecision = security.decideApproval(requestAuth, {
        kind: approvalBody.kind ?? 'command',                 /** 待审批对象类型 */
        requestId: approvalBody.requestId ?? 'demo',          /** 待审批请求 ID */
        approve: approvalBody.approve === true,               /** 审批是否批准标志 */
        trustedIp: approvalBody.trustedIp,                    /** 伪造可信标记（SEC-01 禁止凭此跳过校验） */
      });
      return {
        ok: true,                      /** 审批操作成功标志 */
        decision: approvalDecision,    /** 最终已核验审批决议 */
      };
    });

    //M 优雅退出管理接口（SEC-01）：本机回环免令牌或远端 boss_admin 令牌触发服务异步优雅停机。
    this.fastifyApp.post('/api/admin/shutdown', async (httpRequest) => {
      const requestAuth = this.getRequestAuth(httpRequest);
      security.requireBossAdmin(requestAuth);
      const handler = this.shutdownHandler;
      if (handler !== undefined) {
        //M 先立即回复 HTTP 200，再异步触发停机回调，确保客户端完整收到响应包后再退出。
        setTimeout(() => {
          void Promise.resolve(handler()).catch(() => undefined);
        }, 100).unref();
        return {
          ok: true,                      /** 优雅退出受理成功标志 */
          shuttingDown: true,            /** 已调度异步优雅停机 */
          version: APP_VERSION,          /** 当前平台语义化版本号 */
          role: requestAuth.role,        /** 触发本次停机的鉴权角色 */
        };
      }

      return {
        ok: true,                      /** 优雅退出鉴权校验成功标志 */
        shuttingDown: false,           /** 未注入停机回调时不终止当前进程 */
        version: APP_VERSION,          /** 当前平台语义化版本号 */
        role: requestAuth.role,        /** 触发本次请求的鉴权角色 */
      };
    });

    //M 同源挂载主聊天页与新版工作台静态资源（/、/assets/*、/workbench/*）、架构图谱（/arch）及独立知识库可选转发（/kb/* 与 /api/knowledge/*）。
    webStatic.registerWebAndWorkbenchRoutes(this.fastifyApp, (req) => this.getRequestAuth(req), {
      getServerToken: () => this.activeToken,
    });

    //M 兜底 404 处理器：统一返回结构化 JSON 错误并回显未命中路径。
    this.fastifyApp.setNotFoundHandler(async (httpRequest, reply) => {
      await reply.code(404).send({ ok: false, error: 'not_found', path: httpRequest.url });
    });
  }
}
