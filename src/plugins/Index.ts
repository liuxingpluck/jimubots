/**
 * 内置插件总装索引（仅允许由 src/Main.ts 显式导入，严守 JM010 单向依赖边界）：
 * 维护三层内置插件注册表（正式生产插件 / 旧兼容别名 / 测试辅助插件）、
 * 服务到候选插件数组的依赖反查表及支持 inject + optionalInject 的拓扑排序装配工具。
 */
import type * as cordis from 'cordis';
import * as agentCorePlugin from './agent-core/index.ts';
import * as authPlugin from './auth/index.ts';
import * as collabPlugin from './collab/index.ts';
import * as ctlistPlugin from './ctlist/index.ts';
import * as dbPlugin from './db/index.ts';
import * as feishuPlugin from './feishu/index.ts';
import * as jevDecisionPlugin from './jev-decision/index.ts';
import * as memoryPlugin from './memory/index.ts';
import * as mockEchoPlugin from './mock-echo/index.ts';
import * as peerNodePlugin from './peer-node/index.ts';
import * as programsPlugin from './programs/index.ts';
import * as runtimeToolsPlugin from './runtime-tools/index.ts';
import * as securityGatePlugin from './security-gate/index.ts';
import * as tracePlugin from './trace/index.ts';
import * as webApiPlugin from './web-api/index.ts';

/** 单个可挂载的 Cordis 插件模块约定（必须导出 name、version 与 apply）。 */
export interface BuiltinPluginModule {
  readonly name: string;                                                              /** 插件唯一标识名称 */
  readonly version: string;                                                           /** 插件语义化版本号 */
  readonly inject?: readonly string[];                                                /** 强依赖前置就绪的 Cordis 服务名列表 */
  readonly optionalInject?: readonly string[];                                        /** 可选协同前置就绪的 Cordis 服务名列表 */
  readonly apply: (ctx: cordis.Context, config?: unknown) => void | Promise<void>;    /** Cordis 插件挂载入口函数 */
}

/** 合并主插件各独立子能力挂载函数的统一单对象入参契约。 */
interface LegacyMountInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选旧版插件局部配置对象 */
}

/** 旧版细粒度插件兼容别名构造描述符（全部内联委托至 5 组合并主插件）。 */
interface LegacyAliasSpec {
  readonly name: string;                                                 /** 旧版兼容插件唯一标识名称 */
  readonly version: string;                                              /** 旧版兼容语义化版本号 */
  readonly inject: readonly string[];                                    /** 强依赖前置就绪的 Cordis 服务名列表 */
  readonly mount: (input: LegacyMountInput) => void | Promise<void>;     /** 对应合并主插件的子能力幂等挂载入口 */
}

/**
 * 构造内联旧版细粒度插件兼容别名模块，幂等委托至对应合并主插件导出的挂载函数。
 * @param spec 旧版别名元信息与目标挂载函数描述符。
 * @returns 可直接传入 `ctx.plugin(...)` 的插件模块对象。
 */
function createLegacyAliasPlugin(spec: LegacyAliasSpec): BuiltinPluginModule {
  return {
    name: spec.name,
    version: spec.version,
    inject: spec.inject,
    /**
     * 挂载旧版兼容插件别名并幂等委托至合并主插件子能力入口。
     * @param ctx Cordis 插件上下文句柄。
     * @param rawConfig 可选插件配置对象。
     */
    apply(ctx: cordis.Context, rawConfig?: unknown): void | Promise<void> {
      return spec.mount({ ctx, rawConfig });
    },
  };
}

/** 第一层：JimuBots 正式内置生产插件注册表（使用 Map 防止原型链污染，严格收敛为 12 项生产插件）。 */
const CANONICAL_PLUGINS = new Map<string, BuiltinPluginModule>([
  ['db', dbPlugin],                         /** L0 数据库连接与持久化基座插件 */
  ['auth', authPlugin],                     /** L1 多账号登录认证与会话隔离插件 */
  ['security-gate', securityGatePlugin],    /** L1 安全审批统一闸门插件（合并 decision + approval） */
  ['programs', programsPlugin],             /** L1 外部托管程序生命周期管理插件 */
  ['runtime-tools', runtimeToolsPlugin],    /** L2 运行时工具统一插件（合并 workspaces + file-tools + exec） */
  ['trace', tracePlugin],                   /** L2 全量内外事件 seq 快照与去重旁路插件 */
  ['memory', memoryPlugin],                 /** L2 轻量 FTS5 记忆底座与 VGR 优雅降级插件 */
  ['ctlist', ctlistPlugin],                 /** L2 统一内容与任务插件（合并 checklist 独立清单 + tasks 任务控制面） */
  ['agent-core', agentCorePlugin],          /** L3 智能体核心统一插件（合并 bots + model-pi + context-fit） */
  ['collab', collabPlugin],                 /** L4 多机与蜂群协同统一插件（合并 relay 远端协同 + swarm 后台蜂群） */
  ['feishu', feishuPlugin],                 /** L4 飞书单入口渠道路由与异步回发插件 */
  ['web-api', webApiPlugin],                /** L4 纯后端管理与对话 JSON API 插件 */
]);

/** 第二层：向后兼容的旧版细粒度插件别名注册表（内联委托至 5 组合并主插件，保持 100% 零回归）。 */
const LEGACY_PLUGIN_ALIASES = new Map<string, BuiltinPluginModule>([
  [
    'checklist',
    createLegacyAliasPlugin({
      name: 'checklist',                   /** CTList 向后兼容别名（仅挂载 checklist，严守零建表契约） */
      version: '0.8.18',
      inject: ['resources'],
      mount: ctlistPlugin.mountChecklist,
    }),
  ],
  [
    'decision',
    createLegacyAliasPlugin({
      name: 'decision',                    /** 低思考风险预审旧版细粒度兼容别名（委托 security-gate） */
      version: '0.8.0',
      inject: [],
      mount: securityGatePlugin.mountDecision,
    }),
  ],
  [
    'approval',
    createLegacyAliasPlugin({
      name: 'approval',                    /** SEC-01 人工审批旧版细粒度兼容别名（委托 security-gate） */
      version: '0.8.0',
      inject: [],
      mount: securityGatePlugin.mountApproval,
    }),
  ],
  [
    'workspaces',
    createLegacyAliasPlugin({
      name: 'workspaces',                  /** 安全工作区旧版细粒度兼容别名（委托 runtime-tools） */
      version: '0.2.0',
      inject: ['resources'],
      mount: runtimeToolsPlugin.mountWorkspaces,
    }),
  ],
  [
    'file-tools',
    createLegacyAliasPlugin({
      name: 'file-tools',                  /** SEC-03 工作区文件工具旧版细粒度兼容别名（委托 runtime-tools） */
      version: '0.8.0',
      inject: ['tools', 'workspaces'],
      mount: runtimeToolsPlugin.mountFileTools,
    }),
  ],
  [
    'exec',
    createLegacyAliasPlugin({
      name: 'exec',                        /** SEC-04 白名单命令执行旧版细粒度兼容别名（委托 runtime-tools） */
      version: '0.8.0',
      inject: ['tools', 'workspaces'],
      mount: runtimeToolsPlugin.mountExec,
    }),
  ],
  [
    'bots',
    createLegacyAliasPlugin({
      name: 'bots',                        /** 动态机器人路由旧版细粒度兼容别名（委托 agent-core） */
      version: '0.4.0',
      inject: ['resources', 'sessions', 'workspaces', 'db'],
      mount: agentCorePlugin.mountBots,
    }),
  ],
  [
    'model-pi',
    createLegacyAliasPlugin({
      name: 'model-pi',                    /** 多供应商 pi-ai 模型旧版细粒度兼容别名（委托 agent-core） */
      version: '0.2.0',
      inject: ['resources', 'sessions'],
      mount: agentCorePlugin.mountModelPi,
    }),
  ],
  [
    'context-fit',
    createLegacyAliasPlugin({
      name: 'context-fit',                 /** MD5 缓存裁剪旧版细粒度兼容别名（委托 agent-core） */
      version: '0.8.0',
      inject: ['resources'],
      mount: agentCorePlugin.mountContextFit,
    }),
  ],
  [
    'tasks',
    createLegacyAliasPlugin({
      name: 'tasks',                       /** 统一任务底座旧版细粒度兼容别名（委托 ctlist） */
      version: '0.8.0',
      inject: ['resources', 'db'],
      mount: ctlistPlugin.mountTasks,
    }),
  ],
  [
    'relay',
    createLegacyAliasPlugin({
      name: 'relay',                       /** 远端协同适配器旧版细粒度兼容别名（委托 collab） */
      version: '0.8.0',
      inject: ['resources', 'db'],
      mount: collabPlugin.mountRelay,
    }),
  ],
  [
    'swarm',
    createLegacyAliasPlugin({
      name: 'swarm',                       /** 后台蜂群巡检旧版细粒度兼容别名（委托 collab） */
      version: '0.8.0',
      inject: ['resources', 'db'],
      mount: collabPlugin.mountSwarm,
    }),
  ],
]);

/** 第三层：可选按需启用的扩展能力插件注册表（保持核心 12 生产插件基线纯净）。 */
const EXTENSION_PLUGINS = new Map<string, BuiltinPluginModule>([
  ['jev-decision', jevDecisionPlugin],    /** JEV × AOBB 三层解耦极速决策与双环控制插件 */
  ['peer-node', peerNodePlugin],          /** Hub-and-Spoke 远端友机节点安全互联扩展插件 */
]);

/** 第四层：仅供自动化测试按需启用的辅助插件注册表（绝不进入生产默认配置）。 */
const TEST_HELPER_PLUGINS = new Map<string, BuiltinPluginModule>([
  ['mock-echo', mockEchoPlugin],    /** 离线回声与四关口验证测试辅助插件 */
]);

/** Cordis 服务名到候选内置插件名数组的依赖反查表（支持合并插件与旧兼容垫片按需匹配）。 */
const SERVICE_TO_PLUGINS = new Map<string, readonly string[]>([
  ['db', ['db']],                                      /** db 服务 -> db 基座插件 */
  ['auth', ['auth']],                                  /** auth 服务 -> auth 多账号认证插件 */
  ['workspaces', ['runtime-tools', 'workspaces']],     /** workspaces 服务 -> runtime-tools 或旧兼容垫片 */
  ['bots', ['agent-core', 'bots']],                    /** bots 服务 -> agent-core 或旧兼容垫片 */
  ['modelPi', ['agent-core', 'model-pi']],             /** modelPi 服务 -> agent-core 或旧兼容垫片 */
  ['webApi', ['web-api']],                             /** webApi 服务 -> web-api 路由插件 */
  ['programs', ['programs']],                          /** programs 服务 -> programs 托管插件 */
  ['decision', ['security-gate', 'decision']],         /** decision 服务 -> security-gate 或旧兼容垫片 */
  ['approval', ['security-gate', 'approval']],         /** approval 服务 -> security-gate 或旧兼容垫片 */
  ['fileTools', ['runtime-tools', 'file-tools']],      /** fileTools 服务 -> runtime-tools 或旧兼容垫片 */
  ['exec', ['runtime-tools', 'exec']],                 /** exec 服务 -> runtime-tools 或旧兼容垫片 */
  ['trace', ['trace']],                                /** trace 服务 -> trace 全量轨迹快照插件 */
  ['contextFit', ['agent-core', 'context-fit']],       /** contextFit 服务 -> agent-core 或旧兼容垫片 */
  ['tasks', ['ctlist', 'tasks']],                      /** tasks 服务 -> ctlist 主插件或旧兼容垫片 */
  ['memory', ['memory']],                              /** memory 服务 -> memory 轻量记忆底座插件 */
  ['feishu', ['feishu']],                              /** feishu 服务 -> feishu 单入口渠道插件 */
  ['relay', ['collab', 'relay']],                      /** relay 服务 -> collab 主插件或旧兼容垫片 */
  ['swarm', ['collab', 'swarm']],                      /** swarm 服务 -> collab 主插件或旧兼容垫片 */
  ['ctlist', ['ctlist', 'checklist']],                 /** ctlist 服务 -> ctlist 主插件或旧别名 checklist */
  ['checklist', ['ctlist', 'checklist']],              /** checklist 服务 -> ctlist 主插件或旧别名 checklist */
  ['jevDecision', ['jev-decision']],                   /** jevDecision 服务 -> jev-decision 扩展插件 */
  ['peerNode', ['peer-node']],                         /** peerNode 服务 -> peer-node 扩展插件 */
]);

/**
 * 按名称查找内置插件定义（按 正式生产插件 → 旧兼容别名 → 可选扩展插件 → 测试辅助插件 顺序解析）。
 * @param pluginName 配置中的插件名。
 * @returns 匹配的插件模块；不存在时返回 undefined。
 */
export function getPlugin(pluginName: string): BuiltinPluginModule | undefined {
  const canonicalPlugin = CANONICAL_PLUGINS.get(pluginName);
  if (canonicalPlugin !== undefined) return canonicalPlugin;

  const legacyAliasPlugin = LEGACY_PLUGIN_ALIASES.get(pluginName);
  if (legacyAliasPlugin !== undefined) return legacyAliasPlugin;

  const extensionPlugin = EXTENSION_PLUGINS.get(pluginName);
  if (extensionPlugin !== undefined) return extensionPlugin;

  return TEST_HELPER_PLUGINS.get(pluginName);
}

/**
 * 依据插件声明的 inject 与 optionalInject 依赖关系做拓扑排序，确保被依赖服务先挂载就绪（保序去重）。
 * @param rawPluginNames 配置中声明的插件名称列表。
 * @returns 按依赖顺序排列的插件名列表。
 */
export function sortPluginsByDependencies(rawPluginNames: readonly string[]): string[] {
  const selectedPluginSet = new Set(rawPluginNames);    //M 仅对本次启用集合内的依赖做排序
  const visitedPluginSet = new Set<string>();           //M 已完成拓扑归档的插件集合（保序去重）
  const visitingPluginSet = new Set<string>();          //M 当前 DFS 递归栈（用于拦截环依赖）
  const orderedPluginNames: string[] = [];              //M 最终按依赖先后排列的插件名列表

  //M 深度优先遍历强依赖与可选协同服务对应的候选插件，确保所有命中的前置依赖先于当前插件入列。
  const visitPlugin = (pluginName: string): void => {
    if (visitedPluginSet.has(pluginName) || visitingPluginSet.has(pluginName)) return;

    visitingPluginSet.add(pluginName);
    const pluginModule = getPlugin(pluginName);
    const declaredDepServices: string[] = [
      ...(pluginModule?.inject ?? []),
      ...(pluginModule?.optionalInject ?? []),
    ];
    for (const depServiceName of declaredDepServices) {
      const candidatePluginNames = SERVICE_TO_PLUGINS.get(depServiceName);
      if (candidatePluginNames === undefined) {
        continue;
      }
      //M 先查用户启用集合中命中哪一个候选插件，再沿依赖 DAG 提前递归挂载。
      for (const candidatePluginName of candidatePluginNames) {
        if (selectedPluginSet.has(candidatePluginName)) {
          visitPlugin(candidatePluginName);
        }
      }
    }
    visitingPluginSet.delete(pluginName);
    visitedPluginSet.add(pluginName);
    orderedPluginNames.push(pluginName);
  };

  for (const pluginName of rawPluginNames) {
    visitPlugin(pluginName);
  }
  return orderedPluginNames;
}

/**
 * 列出所有正式内置生产插件名称与版本号（仅返回 CANONICAL_PLUGINS，不含测试辅助插件与旧兼容别名）。
 * @returns 正式内置插件摘要列表。
 */
export function listBuiltinPlugins(): Array<{ name: string; version: string }> {
  const canonicalSummaries: Array<{ name: string; version: string }> = [];
  for (const pluginModule of CANONICAL_PLUGINS.values()) {
    canonicalSummaries.push({
      name: pluginModule.name,          /** 插件唯一名称 */
      version: pluginModule.version,    /** 插件语义化版本号 */
    });
  }
  return canonicalSummaries;
}
