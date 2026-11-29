/**
 * CTList 统一内容与任务插件（合并 checklist 单文件 JSON 独立清单 + tasks 统一任务控制面）：
 * - 无条件幂等提供 `ctx.checklist` 服务（零 DB 依赖，可脱离数据库独立启动并托管 `/ctlist/` + `/checklist/` 双前缀）；
 * - 当 `ctx.db` 已就绪且未显式传入 `enableTasks: false` 时，自动幂等提供 `ctx.tasks` 服务（`tasks` 表 v1）；
 * - 支持与旧版细粒度插件名 `'checklist'` / `'tasks'` 混配并保持 100% 幂等与零回归。
 */
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import type { PluginContract } from '../Contract.ts';
import * as checklistMod from './Checklist.ts';
import * as checklistToolsMod from './ChecklistTools.ts';
import * as tasksMod from './Tasks.ts';

export * from './Checklist.ts';
export * from './ChecklistTools.ts';
export * from './TasksSchema.ts';
export * from './Tasks.ts';

/** 插件正式唯一标识名称。 */
export const name = 'ctlist';

/** 插件语义化版本号。 */
export const version = '0.8.20';

/** Cordis 强依赖注入声明（仅需 resources 骨架提供数据根目录，确保无 db 时可独立启动）。 */
export const inject = ['resources'] as const;

/** Cordis 可选协同依赖注入声明（若启用 db 则优先等待 db 就绪以便双挂 tasks 控制面）。 */
export const optionalInject = ['db'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L2',
    summary: '统一内容清单与任务控制面插件（checklist 零库 JSON 清单 + tasks 数据库任务面）',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['db', 'auth', 'bots', 'relay', 'notifyDesktop'],
    coreServices: ['resources', 'tools'],
  },
  reads: {
    configKeys: ['plugins[ctlist].checklist', 'plugins[ctlist].tasks', 'plugins[ctlist].enableTasks'],
    envVars: ['CTLIST_AGENT', 'CTLIST_URL', 'JIMUBOTS_TOKEN'],
    tables: ['tasks'],
    events: ['http/register', 'ready'],
  },
  writes: {
    tables: ['tasks'],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [
      'ctlist/decision-created',
      'ctlist/decision-resolved',
      'ctlist/item-dispatched',
      'task/created',
      'task/updated',
      'task/deleted',
      'task/dispatched',
      'task/completed',
    ],
    services: ['checklist', 'tasks'],
  },
  exits: {
    routes: [
      '/ctlist/*',
      '/checklist/*',
      '/decisions/*',
      '/api/ctlist/*',
      '/api/checklist/*',
      '/api/tasks/*',
    ],
    tools: [
      'ctlist_list_items',
      'ctlist_create_item',
      'ctlist_add_block',
      'ctlist_update_item',
      'task_list',
      'task_create',
      'task_update',
    ],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.tools.register 工具经 Tools.ts ctx.effect 自动注销；checklist SSE 流随 dispose 关闭，HTTP 路由需重启生效。',
} as const satisfies PluginContract;

/**
 * 挂载 ctlist 统一内容与任务插件：
 * 1. 无条件幂等挂载 checklist（单文件 JSON 独立清单，零 DB 依赖）；
 * 2. 仅当 `ctx.get('db') !== undefined && enableTasks !== false` 时，幂等挂载 tasks 统一任务控制面。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象（支持平铺配置或 `{ checklist?, tasks?, enableTasks? }` 分段配置）。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  let checklistConfig: unknown = rawConfig;
  let tasksConfig: unknown = rawConfig;
  let enableTasks = true;
  if (checks.isRecord(rawConfig)) {
    if (checks.isRecord(rawConfig.checklist)) {
      checklistConfig = rawConfig.checklist;
    }
    if (checks.isRecord(rawConfig.tasks)) {
      tasksConfig = rawConfig.tasks;
    }
    if (rawConfig.enableTasks === false) {
      enableTasks = false;
    }
  }

  checklistMod.mountChecklist({ ctx, rawConfig: checklistConfig });
  checklistToolsMod.mountChecklistTools({ ctx });

  if (ctx.get('db') !== undefined && enableTasks) {
    await tasksMod.mountTasks({ ctx, rawConfig: tasksConfig });
  }
}
