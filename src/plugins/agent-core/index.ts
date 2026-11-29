/**
 * 智能体核心统一插件（合并 bots 动态机器人与会话分叉 + model-pi 多供应商模型调度 + context-fit 缓存裁剪）：
 * 同时提供 `ctx.bots`、`ctx.modelPi` 与 `ctx.contextFit` 三个 Cordis 服务，支持与旧版细粒度插件名
 * `'bots'` / `'model-pi'` / `'context-fit'` 混配且保持 100% 幂等与零回归。
 *
 * 关口一（`session/before-model`）确定性顺序锁死：
 * 因 `ContextFitService` 与 `BotsService` 均以 `{ prepend: true }` 注册钩子，`apply` 严格按
 * `mountContextFit` → `mountBots` → `mountModelPi` 顺序挂载，保证运行时执行链恒为：
 * `bots`（系统词/简报/隐藏工具/思考档封顶）→ `contextFit`（工具排序/MD5 缓存/80% 裁剪）→ `modelPi`（模型调用）。
 */
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import * as botsMod from './Bots.ts';
import * as contextFitMod from './ContextFit.ts';
import * as genesMod from './Genes.ts';
import * as modelPiMod from './ModelPi.ts';
import * as subSessionsMod from './SubSessions.ts';

export * from './BotsSchema.ts';
export * from './Bots.ts';
export * from './Genes.ts';
export * from './HarnessPrompt.ts';
export * from './ModelPi.ts';
export * from './ContextFit.ts';
export * from './SubSessions.ts';

/** 插件唯一标识名称。 */
export const name = 'agent-core';

/** 插件语义化版本号。 */
export const version = '0.8.20';

/** Cordis 强依赖注入声明（依次依赖配置资源、会话主循环、授权工作区与数据库服务）。 */
export const inject = ['resources', 'sessions', 'workspaces', 'db'] as const;

/**
 * 挂载 agent-core 智能体核心统一插件：严格按 contextFit → bots → modelPi 顺序幂等挂载，
 * 确保关口一 `session/before-model` 运行期恒按 `bots → contextFit → modelPi` 链式执行。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象（支持平铺配置或 `{ bots?, modelPi?, contextFit? }` 分段配置）。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  let botsConfig: unknown = rawConfig;
  let modelPiConfig: unknown = rawConfig;
  let contextFitConfig: unknown = rawConfig;
  if (checks.isRecord(rawConfig)) {
    if (checks.isRecord(rawConfig.bots)) {
      botsConfig = rawConfig.bots;
    }
    if (checks.isRecord(rawConfig.modelPi)) {
      modelPiConfig = rawConfig.modelPi;
    }
    if (checks.isRecord(rawConfig.contextFit)) {
      contextFitConfig = rawConfig.contextFit;
    }
  }

  //M 1. 先以 prepend 挂载 contextFit，再以 prepend 挂载 bots（压到队首），随后挂载 genes、modelPi 与 subsessions。
  contextFitMod.mountContextFit({ ctx, rawConfig: contextFitConfig });
  genesMod.mountGenes({ ctx });
  await botsMod.mountBots({ ctx, rawConfig: botsConfig });
  modelPiMod.mountModelPi({ ctx, rawConfig: modelPiConfig });
  subSessionsMod.mountSubSessions({ ctx });
}
