/**
 * 后台蜂群协同与零 Token 巡检插件向后兼容垫片（Cordis Service: swarm）：
 * 核心实现已收编至 `../collab/Swarm.ts`，本入口保留 `'swarm'` 插件名并仅幂等委托挂载 swarm 服务，
 * 确保既有 `import ... from '../src/plugins/swarm/index.ts'` 与 `plugins: ['swarm']` 零回归。
 */
import type * as cordis from 'cordis';
import * as swarmMod from '../collab/Swarm.ts';

export * from '../collab/SwarmSchema.ts';
export * from '../collab/Swarm.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'swarm';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖 resources 与 db，其余协作服务按需安全获取）。 */
export const inject = ['resources', 'db'] as const;

/**
 * 挂载 swarm 兼容垫片并异步执行 `#762` schema_version 校验、工具注册与可选周期巡检启动。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  await swarmMod.mountSwarm({ ctx, rawConfig });
}
