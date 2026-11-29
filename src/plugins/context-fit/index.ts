/**
 * 上下文组装、稳定前缀 MD5 缓存去重与压缩重锚插件向后兼容垫片（Cordis Service: contextFit）：
 * 核心实现已收编至 `../agent-core/ContextFit.ts`，本入口保留 `'context-fit'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/context-fit/index.ts'` 与 `plugins: ['context-fit']` 零回归。
 */
import type * as cordis from 'cordis';
import * as contextFitMod from '../agent-core/ContextFit.ts';

export * from '../agent-core/ContextFit.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'context-fit';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（仅依赖 resources 骨架，通过事件与 trace 解耦）。 */
export const inject = ['resources'] as const;

/**
 * 挂载 context-fit 兼容垫片并幂等提供 ctx.contextFit 上下文缓存拼装与压缩重锚服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置（支持 `ratio`、`fitRatio`、`keepRecent`、`contextWindow`）。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  contextFitMod.mountContextFit({ ctx, rawConfig });
}
