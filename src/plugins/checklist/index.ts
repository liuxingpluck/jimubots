/**
 * 极简独立清单插件向后兼容垫片（Cordis Service: checklist）：
 * 核心实现已收编至 `../ctlist/Checklist.ts`，本入口保留 `'checklist'` 插件名且仅挂载 checklist 服务
 * （绝不触发 tasks 建表，严守 `plugins: ['db', 'checklist']` 零建表契约）。
 */
import type * as cordis from 'cordis';
import * as checklistMod from '../ctlist/Checklist.ts';

export * from '../ctlist/Checklist.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'checklist';

/** 插件语义化版本号。 */
export const version = '0.8.18';

/** Cordis 注入依赖（仅需 resources 骨架提供数据根目录）。 */
export const inject = ['resources'] as const;

/**
 * 挂载 checklist 兼容垫片并仅幂等提供 ctx.checklist 单文件 JSON 清单服务（不触碰数据库）。
 * @param ctx Cordis 上下文句柄。
 * @param pluginConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, pluginConfig?: unknown): void {
  checklistMod.mountChecklist({ ctx, rawConfig: pluginConfig });
}
