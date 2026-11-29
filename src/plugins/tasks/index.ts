/**
 * 统一任务底座插件向后兼容垫片（Cordis Service: tasks）：
 * 核心实现已收编至 `../ctlist/Tasks.ts`，本入口保留 `'tasks'` 插件名并仅幂等委托挂载 tasks 服务，
 * 确保既有 `import ... from '../src/plugins/tasks/index.ts'` 与 `plugins: ['tasks']` 零回归。
 */
import type * as cordis from 'cordis';
import * as tasksMod from '../ctlist/Tasks.ts';

export * from '../ctlist/TasksSchema.ts';
export * from '../ctlist/Tasks.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'tasks';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖 resources 与 db 持久化底座）。 */
export const inject = ['resources', 'db'] as const;

/**
 * 挂载 tasks 兼容垫片并幂等执行 `#762` schema_version 校验与工具注册。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  await tasksMod.mountTasks({ ctx, rawConfig });
}
