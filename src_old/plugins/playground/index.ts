/**
 * Playground 联调诊断插件（Cordis Service: playground）：
 * 1. GET /api/playground/plugins-xray（受 SEC-01 requireVerified 保护，拒 guest/worker_relay）：
 *    返回已挂载插件 DAG 拓扑、注册路由数、工具数、依赖关系与脱敏健康态快照；
 * 2. POST /api/playground/payload-diff（受 SEC-01 requireVerified 保护，拒 guest/worker_relay）：
 *    对两次模型调用/请求载荷执行字段级结构化对比并自动脱敏敏感凭据字段。
 */
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { PluginContract } from '../Contract.ts';
import * as payloadDiffMod from './PayloadDiff.ts';
import type { ComputePayloadDiffInput, PayloadDiffResult } from './PayloadDiff.ts';
import * as xrayMod from './PluginsXray.ts';
import type { PluginsXraySnapshot } from './PluginsXray.ts';
import * as stackDocRoutes from './StackDocRoutes.ts';

export * from './PayloadDiff.ts';
export * from './PluginsXray.ts';
export * from './StackDocRoutes.ts';

declare module 'cordis' {
  interface Context {
    playground: PlaygroundService;  /** Playground 联调诊断服务（插件 X 光 + 载荷结构化对比） */
  }
}

/** 插件唯一标识名称。 */
export const name = 'playground';

/** 插件语义化版本号。 */
export const version = '0.8.34';

/** Cordis 强依赖声明（保持极简无强耦合，按需协同现有核心服务）。 */
export const inject = [] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'ext',
    summary: 'Playground 插件 DAG X 光透视与模型载荷脱敏结构化对比联调诊断扩展插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['modelPi'],
    coreServices: ['resources', 'sessions', 'tools'],
  },
  reads: {
    configKeys: ['config.raw.playground.source_root'],
    envVars: ['JIMUBOTS_SOURCE_ROOT'],
    tables: [],
    events: ['http/register'],
  },
  writes: {
    tables: [],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: ['stackdoc/collect'],
    services: ['playground'],
  },
  exits: {
    routes: [
      'GET /api/playground/plugins-xray',
      'POST /api/playground/payload-diff',
      'GET /stack-doc',
      'GET /stack-doc/',
      'GET /stack-doc/index.html',
      'GET /stack-doc/assets/*',
      'GET /api/playground/stack-doc',
      'GET /api/playground/stack-doc/sessions',
      'GET /api/playground/stack-doc/manifest',
    ],
    tools: [],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: '无后台定时器或独立持久状态，仅挂载 Fastify 诊断路由；路由释放需重启生效。',
} as const satisfies PluginContract;

/** 挂载 playground 服务的单对象入参（遵循 `#783` 规范）。 */
export interface MountPlaygroundInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** POST /api/playground/payload-diff 单请求体最大字节上限（2 MiB）。 */
const PAYLOAD_DIFF_BODY_LIMIT = 2 * 1024 * 1024;

/**
 * 检验当前请求是否允许访问 Playground 联调接口（须通过 requireVerified 且拒绝 guest / worker_relay）。
 * @param server JimuHttpServer 实例。
 * @param rawAuth 请求鉴权上下文。
 */
function assertPlaygroundAccessAllowed(rawAuth: security.AuthContext): void {
  security.requireVerified(rawAuth);
  if (rawAuth.role === 'guest' || rawAuth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问联调诊断接口');
  }
}

/**
 * Playground 联调诊断服务（Cordis Service: playground）。
 */
export class PlaygroundService extends cordis.Service {
  private mountedServer: JimuHttpServer | undefined;    /** 已挂接的 Fastify HTTP 服务实例 */
  private readonly stackDocDistDir?: string;            /** 可选覆盖 dist/stack-doc 产物目录 */
  private readonly sourceRoot?: string;                 /** 可选本机源码根路径（用于 VS Code 跳转） */

  /**
   * 构造 Playground 联调诊断服务并订阅 http/register 挂载安全 API 路由。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象（支持测试覆盖 stackDocDistDir 与 source_root）。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'playground');
    if (checks.isRecord(rawConfig)) {
      if (typeof rawConfig.stackDocDistDir === 'string') {
        this.stackDocDistDir = rawConfig.stackDocDistDir;
      }
      if (typeof rawConfig.source_root === 'string') {
        this.sourceRoot = rawConfig.source_root;
      }
      if (this.sourceRoot === undefined && typeof rawConfig.sourceRoot === 'string') {
        this.sourceRoot = rawConfig.sourceRoot;
      }
    }
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.mountedServer = server;
      this.registerRoutes(server);
    });
  }

  /**
   * 采集当前已挂载插件 DAG 拓扑、路由数、工具数、依赖关系与脱敏健康态快照。
   * @param input 可选显式覆盖 HTTP 服务实例的单对象入参。
   * @returns 完整脱敏后的插件 X 光快照。
   */
  getPluginsXray(input?: { readonly server?: JimuHttpServer }): PluginsXraySnapshot {
    return xrayMod.buildPluginsXraySnapshot({
      ctx: this.ctx,
      server: input?.server ?? this.mountedServer,
    });
  }

  /**
   * 对两次模型调用/请求载荷执行字段级结构化对比与敏感字段脱敏。
   * @param input 两侧载荷与可选对比参数（`#783` 单对象入参）。
   * @returns 结构化字段对比结果与脱敏副本。
   */
  diffPayloads(input: ComputePayloadDiffInput): PayloadDiffResult {
    return payloadDiffMod.computePayloadDiff(input);
  }

  /**
   * 向 Fastify 5 服务挂载受 SEC-01 保护的 Playground 联调诊断接口。
   * @param server JimuHttpServer 实例。
   */
  private registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/playground/plugins-xray：返回插件 DAG 拓扑、路由数、工具数与脱敏健康态。
    app.get('/api/playground/plugins-xray', async (req) => {
      assertPlaygroundAccessAllowed(server.getRequestAuth(req));
      const snapshot = this.getPluginsXray({ server });
      return {
        ok: true,
        ...snapshot,
      };
    });

    //M 2. POST /api/playground/payload-diff：对两次请求/模型载荷做字段级对比并自动脱敏敏感字段。
    app.post('/api/playground/payload-diff', { bodyLimit: PAYLOAD_DIFF_BODY_LIMIT }, async (req, reply) => {
      assertPlaygroundAccessAllowed(server.getRequestAuth(req));
      const rawBody = req.body;
      if (!checks.isRecord(rawBody)) {
        await reply.code(400).send({
          ok: false,
          code: 'BAD_INPUT',
          error: '请求体必须为 JSON 对象',
        });
        return;
      }

      const leftVal = rawBody.left ?? rawBody.before ?? rawBody.payloadA;
      const rightVal = rawBody.right ?? rawBody.after ?? rawBody.payloadB;
      if (leftVal === undefined || rightVal === undefined) {
        await reply.code(400).send({
          ok: false,
          code: 'BAD_INPUT',
          error: '请提供待对比的 left 与 right 载荷对象',
        });
        return;
      }

      let includeUnchanged = true;
      if (typeof rawBody.includeUnchanged === 'boolean') {
        includeUnchanged = rawBody.includeUnchanged;
      }
      let maxDepth: number | undefined;
      if (typeof rawBody.maxDepth === 'number') {
        maxDepth = rawBody.maxDepth;
      }

      const diffResult = this.diffPayloads({
        left: leftVal,
        right: rightVal,
        includeUnchanged,
        maxDepth,
      });
      await reply.code(200).send({
        ok: true,
        ...diffResult,
      });
    });

    //M 3. 挂载 #266 独立实验调用栈文档页面与运行时合流诊断路由（零跨插件导入）。
    stackDocRoutes.registerStackDocRoutes({
      ctx: this.ctx,
      server,
      stackDocDistDir: this.stackDocDistDir,
      sourceRoot: this.sourceRoot,
    });
  }
}

/**
 * 幂等挂载 playground 联调诊断服务（已挂载时直接返回，支持多次复用零冲突）。
 * @param input 包含 Cordis 上下文句柄的挂载入参对象。
 */
export function mountPlayground(input: MountPlaygroundInput): void {
  if (input.ctx.get('playground') !== undefined) return;

  new PlaygroundService(input.ctx, input.rawConfig);
}

/**
 * Cordis 插件标准装配入口：幂等挂载 playground 联调诊断服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  mountPlayground({ ctx, rawConfig });
}
