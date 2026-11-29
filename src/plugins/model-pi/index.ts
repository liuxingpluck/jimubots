/**
 * 多供应商模型适配插件向后兼容垫片（Cordis Service: modelPi）：
 * 核心实现已收编至 `../agent-core/ModelPi.ts`，本入口保留 `'model-pi'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/model-pi/index.ts'` 与 `plugins: ['model-pi']` 零回归。
 */
import type * as cordis from 'cordis';
import * as modelPiMod from '../agent-core/ModelPi.ts';

export * from '../agent-core/ModelPi.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'model-pi';

/** 插件语义化版本号。 */
export const version = '0.2.0';

/** Cordis 注入依赖（需等待 resources 与 sessions 骨架服务就绪）。 */
export const inject = ['resources', 'sessions'] as const;

/**
 * 挂载 model-pi 兼容垫片并幂等提供 ctx.modelPi 多供应商模型调度服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  modelPiMod.mountModelPi({ ctx, rawConfig });
}
