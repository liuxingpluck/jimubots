/**
 * 低思考决策预审插件向后兼容垫片（Cordis Service: decision）：
 * 核心实现已收编至 `../security-gate/Decision.ts`，本入口保留 `'decision'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/decision/index.ts'` 与 `plugins: ['decision']` 零回归。
 */
import type * as cordis from 'cordis';
import * as decisionMod from '../security-gate/Decision.ts';

export * from '../security-gate/Decision.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'decision';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（无强依赖，按需协同 sessions / approval）。 */
export const inject = [] as const;

/**
 * 挂载 decision 兼容垫片并幂等提供 ctx.decision 低思考预审服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  decisionMod.mountDecision({ ctx, rawConfig });
}
