/**
 * 安全工作区管理插件向后兼容垫片（Cordis Service: workspaces）：
 * 核心实现已收编至 `../runtime-tools/Workspaces.ts`，本入口保留 `'workspaces'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/workspaces/index.ts'` 与 `plugins: ['workspaces']` 零回归。
 */
import type * as cordis from 'cordis';
import * as workspacesMod from '../runtime-tools/Workspaces.ts';

export * from '../runtime-tools/Workspaces.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'workspaces';

/** 插件语义化版本号。 */
export const version = '0.2.0';

/** Cordis 注入依赖（需等待 resources 骨架服务就绪）。 */
export const inject = ['resources'] as const;

/**
 * 挂载 workspaces 兼容垫片并幂等提供 ctx.workspaces 安全工作区管理服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  workspacesMod.mountWorkspaces({ ctx, rawConfig });
}
