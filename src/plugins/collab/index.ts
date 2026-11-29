/**
 * 多机与蜂群协同统一插件（合并 relay 远端机器人适配器 + swarm 后台蜂群协同与零 Token 巡检
 * + personas 无状态评审 + fastDecision System 1 极速网页决策引擎）：
 * 同时提供 `ctx.relay`、`ctx.swarm`、`ctx.personas` 与 `ctx.fastDecision` 四个 Cordis 服务，
 * 严守 `#762` 零运行时迁移红线（`relay=v1`、`swarm=v1`），
 * 支持与旧版细粒度插件名 `'relay'` / `'swarm'` 混配且保持 100% 幂等与零回归。
 */
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import * as playgroundMod from '../playground/index.ts';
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

/**
 * 挂载 collab 多机与蜂群协同统一插件：依次幂等挂载 relay、swarm、personas、fastDecision 与 playground 联调诊断服务。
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
  playgroundMod.mountPlayground({ ctx });
}
