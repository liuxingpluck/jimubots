/**
 * 多机与蜂群协同统一插件（合并 relay 远端机器人适配器 + swarm 后台蜂群协同与零 Token 巡检
 * + personas 无状态评审 + fastDecision System 1 极速网页决策引擎）：
 * 同时提供 `ctx.relay`、`ctx.swarm`、`ctx.personas` 与 `ctx.fastDecision` 四个 Cordis 服务，
 * 严守 `#762` 零运行时迁移红线（`relay=v1`、`swarm=v1`），
 * 保持 100% 幂等与零跨插件值导入（playground 已解耦为独立扩展插件注册于 `src/plugins/Index.ts`）。
 */
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import type { PluginContract } from '../Contract.ts';
import * as fastDecisionMod from './FastDecision.ts';
import * as personasMod from './Personas.ts';
import * as relayMod from './Relay.ts';
import * as swarmMod from './Swarm.ts';

export * from './FastDecision.ts';
export * from './Personas.ts';
export * from './RelaySchema.ts';
export * from './Relay.ts';
export * from './SwarmSchema.ts';
export * from './Swarm.ts';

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
    summary: '多机与蜂群协同统一插件（relay 跨机中继 + swarm 蜂群巡检 + personas 评审 + fastDecision）',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['workspaces', 'bots', 'modelPi', 'tasks', 'tools', 'feishu'],
    coreServices: ['resources', 'sessions', 'tools'],
  },
  reads: {
    configKeys: [
      'config.server.workerToken',
      'config.raw.relay',
      'plugins[collab].relay',
      'plugins[collab].swarm',
      'plugins[collab].personas',
      'plugins[collab].fastDecision',
    ],
    envVars: [],
    tables: ['relay_workers', 'relay_messages', 'swarm_batches', 'swarm_members'],
    events: [
      'http/register',
      'channel/after-receive',
      'config/reloaded',
      'ready',
      'session/before-model',
      'session/change',
    ],
  },
  writes: {
    tables: ['relay_workers', 'relay_messages', 'swarm_batches', 'swarm_members'],
    sessionMetaKeys: ['relayPending'],
    spawnsSessions: ['background'],
    events: [
      'personas/reviewed',
      'relay/worker-registered',
      'relay/worker-stale',
      'relay/message-enqueued',
      'relay/message-replied',
      'relay/peer-sent',
      'channel/send',
      'session/change',
      'swarm/batch-started',
      'swarm/patrol-dispatched',
      'swarm/batch-completed',
      'swarm/batch-aborted',
    ],
    services: ['relay', 'swarm', 'personas', 'fastDecision'],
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
      'GET /api/swarm/batches',
      'GET /api/swarm/batches/:id',
      'POST /api/swarm/batches/:id/abort',
      'GET /api/swarm/locks',
      'POST /api/swarm/patrol/tick',
    ],
    tools: [
      'fast_web_decide',
      'relay_peer_send',
      'relay_list_workers',
      'relay_send',
      'swarm_spawn',
      'swarm_wait',
      'swarm_abort',
      'swarm_status',
    ],
    gates: ['session/before-model'],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 清理 relay/swarm 巡检定时器并级联中止在途蜂群子任务；工具由 Tools.ts 自动注销，HTTP 路由需重启生效。',
} as const satisfies PluginContract;

/**
 * 挂载 collab 多机与蜂群协同统一插件：依次幂等挂载 relay、swarm、personas 与 fastDecision 四个协同服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象（支持平铺配置或 `{ relay?, swarm?, personas?, fastDecision? }` 分段配置）。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  let relayConfig: unknown = rawConfig;
  let swarmConfig: unknown = rawConfig;
  let personasConfig: unknown = rawConfig;
  let fastDecisionConfig: unknown = rawConfig;
  if (checks.isRecord(rawConfig)) {
    if (checks.isRecord(rawConfig.relay)) {
      relayConfig = rawConfig.relay;
    }
    if (checks.isRecord(rawConfig.swarm)) {
      swarmConfig = rawConfig.swarm;
    }
    if (checks.isRecord(rawConfig.personas)) {
      personasConfig = rawConfig.personas;
    }
    if (checks.isRecord(rawConfig.fastDecision)) {
      fastDecisionConfig = rawConfig.fastDecision;
    }
  }

  await relayMod.mountRelay({ ctx, rawConfig: relayConfig });
  await swarmMod.mountSwarm({ ctx, rawConfig: swarmConfig });
  personasMod.mountPersonas({ ctx, rawConfig: personasConfig });
  fastDecisionMod.mountFastDecision({ ctx, rawConfig: fastDecisionConfig });
}
