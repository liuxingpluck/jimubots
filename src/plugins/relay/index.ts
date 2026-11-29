/**
 * 远端机器人适配器插件向后兼容垫片（Cordis Service: relay）：
 * 核心实现已收编至 `../collab/Relay.ts`，本入口保留 `'relay'` 插件名并仅幂等委托挂载 relay 服务，
 * 确保既有 `import ... from '../src/plugins/relay/index.ts'` 与 `plugins: ['relay']` 零回归。
 */
import type * as cordis from 'cordis';
import * as relayMod from '../collab/Relay.ts';

export * from '../collab/RelaySchema.ts';
export * from '../collab/Relay.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'relay';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖配置资源与数据库持久化底座，tools 按需获取）。 */
export const inject = ['resources', 'db'] as const;

/**
 * 挂载 relay 兼容垫片并异步完成 `#762` schema_version 校验、工具注册与路由挂载。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  await relayMod.mountRelay({ ctx, rawConfig });
}
