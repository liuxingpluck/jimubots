/**
 * 动态机器人名单与消息分派插件向后兼容垫片（Cordis Service: bots）：
 * 核心实现已收编至 `../agent-core/Bots.ts`，本入口保留 `'bots'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/bots/index.ts'` 与 `plugins: ['bots']` 零回归。
 */
import type * as cordis from 'cordis';
import * as botsMod from '../agent-core/Bots.ts';

export * from '../agent-core/Bots.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'bots';

/** 插件语义化版本号。 */
export const version = '0.4.0';

/** Cordis 前置依赖注入声明（依次依赖配置资源、会话主循环、授权工作区与数据库服务）。 */
export const inject = ['resources', 'sessions', 'workspaces', 'db'] as const;

/**
 * 挂载 bots 兼容垫片并幂等提供 ctx.bots 机器人编排与持久化服务（含 `#762` schema_version 校验）。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  await botsMod.mountBots({ ctx, rawConfig });
}
