/**
 * 多机协同与评审统一插件（合并 relay 远端机器人适配器 + personas 无状态评审 + fastDecision System 1 极速网页决策引擎）：
 * 同时提供 `ctx.relay`、`ctx.personas` 与 `ctx.fastDecision` 三个 Cordis 服务，
 * 严守 `#762` 零运行时迁移红线（`relay=v1`），
 * 保持 100% 幂等与零跨插件值导入（playground 已解耦为独立扩展插件注册于 `src/plugins/Index.ts`）。
 */
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import type { PluginContract } from '../Contract.ts';
import * as fastDecisionMod from './FastDecision.ts';
import * as personasMod from './Personas.ts';
import * as relayMod from './Relay.ts';

export * from './FastDecision.ts';
export * from './Personas.ts';
export * from './RelaySchema.ts';
export * from './Relay.ts';

/** 插件正式唯一标识名称。 */
export const name = 'collab';

/** 插件语义化版本号。 */
export const version = '0.8.040';

/** Cordis 强依赖注入声明（依赖配置资源与数据库持久化底座）。 */
export const inject = ['resources', 'db'] as const;

/** Cordis 可选协同依赖注入声明（按需优先等待工作区、机器人路由、模型调度、任务与工具底座就绪）。 */
export const optionalInject = ['workspaces', 'bots', 'modelPi', 'tasks', 'tools'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L4',
    summary: '多机协同与评审统一插件（relay 跨机中继 + personas 评审 + fastDecision）',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject,
    coreServices: ['resources', 'sessions', 'tools'],
  },
  reads: {
    configKeys: [
      'config.server.workerToken',
      'config.raw.relay',
      'plugins[collab].relay',
      'plugins[collab].personas',
      'plugins[collab].fastDecision',
    ],
    envVars: [],
    tables: ['relay_workers', 'relay_messages'],
    events: [
      'http/register',
      'channel/after-receive',
      'config/reloaded',
      'ready',
    ],
  },
  writes: {
    tables: ['relay_workers', 'relay_messages'],
    sessionMetaKeys: ['relayPending'],
    spawnsSessions: [],
    events: [
      'personas/reviewed',
      'relay/worker-registered',
      'relay/worker-stale',
      'relay/message-enqueued',
      'relay/message-replied',
      'relay/peer-sent',
      'channel/send',
      'session/change',
    ],
    services: ['relay', 'personas', 'fastDecision'],
  },
  exits: {
    routes: [
      'POST /api/collab/fast-decide',
      'GET /api/personas',
      'POST /api/personas/review',
      'POST /api/relay/register',
      'POST /api/relay/heartbeat',
      'GET /api/relay/workers',
      'GET /api/relay/inbox',
      'POST /api/relay/enqueue',
      'POST /api/relay/reply',
      'POST /api/relay/peer-send',
    ],
    tools: [
      'fast_web_decide',
      'relay_peer_send',
      'relay_list_workers',
      'relay_send',
    ],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 清理 relay 巡检定时器；工具由 Tools.ts 自动注销，HTTP 路由需重启生效。',
} as const satisfies PluginContract;

/**
 * 挂载 collab 多机协同与评审统一插件：依次幂等挂载 relay、personas 与 fastDecision 三个协同服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象（支持平铺配置或 `{ relay?, personas?, fastDecision? }` 分段配置）。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  let relayConfig: unknown = rawConfig;
  let personasConfig: unknown = rawConfig;
  let fastDecisionConfig: unknown = rawConfig;
  if (checks.isRecord(rawConfig)) {
    if (checks.isRecord(rawConfig.relay)) {
      relayConfig = rawConfig.relay;
    }
    if (checks.isRecord(rawConfig.personas)) {
      personasConfig = rawConfig.personas;
    }
    if (checks.isRecord(rawConfig.fastDecision)) {
      fastDecisionConfig = rawConfig.fastDecision;
    }
  }

  await relayMod.mountRelay({ ctx, rawConfig: relayConfig });
  personasMod.mountPersonas({ ctx, rawConfig: personasConfig });
  fastDecisionMod.mountFastDecision({ ctx, rawConfig: fastDecisionConfig });
}
