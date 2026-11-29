/**
 * 统一审批闸门插件向后兼容垫片（Cordis Service: approval）：
 * 核心实现已收编至 `../security-gate/Approval.ts`，本入口保留 `'approval'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/approval/index.ts'` 与 `plugins: ['approval']` 零回归。
 */
import type * as cordis from 'cordis';
import * as approvalMod from '../security-gate/Approval.ts';

export * from '../security-gate/Approval.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'approval';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（无强依赖，按需协同 decision 与 http/register）。 */
export const inject = [] as const;

/**
 * 挂载 approval 兼容垫片并幂等提供 ctx.approval 统一审批闸门服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  approvalMod.mountApproval({ ctx, rawConfig });
}
