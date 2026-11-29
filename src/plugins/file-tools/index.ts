/**
 * 受控工作区文件工具插件向后兼容垫片（Cordis Service: fileTools）：
 * 核心实现已收编至 `../runtime-tools/FileTools.ts`，本入口保留 `'file-tools'` 插件名并幂等委托挂载，
 * 确保既有 `import ... from '../src/plugins/file-tools/index.ts'` 与 `plugins: ['file-tools']` 零回归。
 */
import type * as cordis from 'cordis';
import * as fileToolsMod from '../runtime-tools/FileTools.ts';

export * from '../runtime-tools/FileTools.ts';

/** 插件唯一标识名称（向后兼容旧版细粒度插件名）。 */
export const name = 'file-tools';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖 tools 登记表与 workspaces 安全工作区服务）。 */
export const inject = ['tools', 'workspaces'] as const;

/**
 * 挂载 file-tools 兼容垫片并幂等提供 ctx.fileTools 安全工作区文件工具服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  fileToolsMod.mountFileTools({ ctx, rawConfig });
}
