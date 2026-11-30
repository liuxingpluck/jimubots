/**
 * 内置插件总装索引（仅允许由 src/Main.ts 显式导入，严守 JM010 单向依赖边界）：
 * 维护三层内置插件注册表（正式生产插件 / 可选扩展插件 / 测试辅助插件）、
 * 服务到正式插件数组的依赖反查表及支持 inject + optionalInject 的拓扑排序装配工具。
 */
import type * as cordis from 'cordis';
import type { ArchPluginTier, PluginContractSnapshot } from '../types/PluginContract.ts';
import * as pluginContractRegistry from '../utils/PluginContractRegistry.ts';
import * as agentCorePlugin from './agent-core/index.ts';
import * as authPlugin from './auth/index.ts';
import * as collabPlugin from './collab/index.ts';
import type { PluginContract } from './Contract.ts';
import * as ctlistPlugin from './ctlist/index.ts';
import * as dbPlugin from './db/index.ts';
import * as feishuPlugin from './feishu/index.ts';
import * as jevDecisionPlugin from './jev-decision/index.ts';
import * as memoryPlugin from './memory/index.ts';
import * as mockEchoPlugin from './mock-echo/index.ts';
import * as peerNodePlugin from './peer-node/index.ts';
import * as playgroundPlugin from './playground/index.ts';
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
  readonly contract?: PluginContract;                                                 /** 可选 10 秒可读静态契约协议 */
  readonly apply: (ctx: cordis.Context, config?: unknown) => void | Promise<void>;    /** Cordis 插件挂载入口函数 */
}

/** 第一层：JimuBots 正式内置生产插件注册表（使用 Map 防止原型链污染，严格收敛为 12 项生产插件）。 */
const CANONICAL_PLUGINS = new Map<string, BuiltinPluginModule>([
  ['db', dbPlugin],                         /** L0 数据库连接与持久化基座插件 */
  ['auth', authPlugin],                     /** L1 多账号登录认证与会话隔离插件 */
  ['security-gate', securityGatePlugin],    /** L1 安全审批统一闸门插件（decision + approval） */
  ['programs', programsPlugin],             /** L1 外部托管程序生命周期管理插件 */
  ['runtime-tools', runtimeToolsPlugin],    /** L2 运行时工具统一插件（workspaces + file-tools + exec + media-gen + vision） */
  ['trace', tracePlugin],                   /** L2 全量内外事件 seq 快照与去重旁路插件 */
  ['memory', memoryPlugin],                 /** L2 轻量 FTS5 记忆底座与 VGR 优雅降级插件 */
  ['ctlist', ctlistPlugin],                 /** L2 统一内容与任务插件（checklist 独立清单 + tasks 任务控制面） */
  ['agent-core', agentCorePlugin],          /** L3 智能体核心统一插件（bots + model-pi + context-fit + subsessions） */
  ['collab', collabPlugin],                 /** L4 多机与蜂群协同统一插件（relay + swarm + personas + fast-decision） */
  ['feishu', feishuPlugin],                 /** L4 飞书单入口渠道路由与异步回发插件 */
  ['web-api', webApiPlugin],                /** L4 纯后端管理与对话 JSON API 插件 */
]);

/** 第二层：可选按需启用的扩展能力插件注册表（保持核心 12 生产插件基线纯净）。 */
const EXTENSION_PLUGINS = new Map<string, BuiltinPluginModule>([
  ['jev-decision', jevDecisionPlugin],    /** JEV × AOBB 三层解耦极速决策与双环控制插件 */
  ['peer-node', peerNodePlugin],          /** Hub-and-Spoke 远端友机节点安全互联扩展插件 */
  ['playground', playgroundPlugin],       /** Playground 插件 X 光与载荷对比联调诊断扩展插件 */
]);

/** 第三层：仅供自动化测试按需启用的辅助插件注册表（绝不进入生产默认配置）。 */
const TEST_HELPER_PLUGINS = new Map<string, BuiltinPluginModule>([
  ['mock-echo', mockEchoPlugin],    /** 离线回声与四关口验证测试辅助插件 */
]);

/**
 * 将指定层级内置插件注册表中的静态契约同步至共享只读契约注册表（供架构画布零跨插件导入消费）。
 * @param pluginMap 插件注册表。
 * @param tier 插件注册层级标识。
 */
function registerTierContracts(
  pluginMap: ReadonlyMap<string, BuiltinPluginModule>,
  tier: ArchPluginTier,
): void {
  for (const [pluginKey, pluginModule] of pluginMap.entries()) {
    let contractSnapshot: PluginContractSnapshot | undefined;
    if (pluginModule.contract !== undefined) {
      contractSnapshot = pluginContractRegistry.toPluginContractSnapshot(pluginModule.contract);
    }
    pluginContractRegistry.registerPluginContractEntry({
      name: pluginKey,
      version: pluginModule.version,
      tier,
      contract: contractSnapshot,
    });
  }
}

registerTierContracts(CANONICAL_PLUGINS, 'canonical');
registerTierContracts(EXTENSION_PLUGINS, 'extension');
registerTierContracts(TEST_HELPER_PLUGINS, 'test');
pluginContractRegistry.sealPluginContractRegistry();

/** Cordis 服务名到所属正式插件名数组的依赖反查表。 */
const SERVICE_TO_PLUGINS = new Map<string, readonly string[]>([
  ['db', ['db']],                         /** db 服务 -> db 基座插件 */
  ['auth', ['auth']],                     /** auth 服务 -> auth 多账号认证插件 */
  ['decision', ['security-gate']],        /** decision 服务 -> security-gate 统一安全闸门插件 */
  ['approval', ['security-gate']],        /** approval 服务 -> security-gate 统一安全闸门插件 */
  ['programs', ['programs']],             /** programs 服务 -> programs 托管插件 */
  ['workspaces', ['runtime-tools']],      /** workspaces 服务 -> runtime-tools 统一运行时工具插件 */
  ['fileTools', ['runtime-tools']],       /** fileTools 服务 -> runtime-tools 统一运行时工具插件 */
  ['exec', ['runtime-tools']],            /** exec 服务 -> runtime-tools 统一运行时工具插件 */
  ['mediaGen', ['runtime-tools']],        /** mediaGen 服务 -> runtime-tools 统一运行时工具插件 */
  ['vision', ['runtime-tools']],          /** vision 服务 -> runtime-tools 统一运行时工具插件 */
  ['trace', ['trace']],                   /** trace 服务 -> trace 全量轨迹快照插件 */
  ['memory', ['memory']],                 /** memory 服务 -> memory 轻量记忆底座插件 */
  ['ctlist', ['ctlist']],                 /** ctlist 服务 -> ctlist 统一内容与任务插件 */
  ['checklist', ['ctlist']],              /** checklist 服务 -> ctlist 统一内容与任务插件 */
  ['tasks', ['ctlist']],                  /** tasks 服务 -> ctlist 统一内容与任务插件 */
  ['bots', ['agent-core']],               /** bots 服务 -> agent-core 智能体核心统一插件 */
  ['modelPi', ['agent-core']],            /** modelPi 服务 -> agent-core 智能体核心统一插件 */
  ['contextFit', ['agent-core']],         /** contextFit 服务 -> agent-core 智能体核心统一插件 */
  ['subsessions', ['agent-core']],        /** subsessions 服务 -> agent-core 智能体核心统一插件 */
  ['relay', ['collab']],                  /** relay 服务 -> collab 多机与蜂群协同统一插件 */
  ['swarm', ['collab']],                  /** swarm 服务 -> collab 多机与蜂群协同统一插件 */
  ['personas', ['collab']],               /** personas 服务 -> collab 多机与蜂群协同统一插件 */
  ['fastDecision', ['collab']],           /** fastDecision 服务 -> collab 多机与蜂群协同统一插件 */
  ['playground', ['playground']],         /** playground 服务 -> playground 联调诊断扩展插件 */
  ['feishu', ['feishu']],                 /** feishu 服务 -> feishu 单入口渠道插件 */
  ['webApi', ['web-api']],                /** webApi 服务 -> web-api 路由插件 */
  ['jevDecision', ['jev-decision']],      /** jevDecision 服务 -> jev-decision 扩展插件 */
  ['peerNode', ['peer-node']],            /** peerNode 服务 -> peer-node 扩展插件 */
]);

/**
 * 按名称查找内置插件定义（按 正式生产插件 → 可选扩展插件 → 测试辅助插件 顺序解析）。
 * @param pluginName 配置中的插件名。
 * @returns 匹配的插件模块；不存在时返回 undefined。
 */
export function getPlugin(pluginName: string): BuiltinPluginModule | undefined {
  const canonicalPlugin = CANONICAL_PLUGINS.get(pluginName);
  if (canonicalPlugin !== undefined) return canonicalPlugin;

  const extensionPlugin = EXTENSION_PLUGINS.get(pluginName);
  if (extensionPlugin !== undefined) return extensionPlugin;

  return TEST_HELPER_PLUGINS.get(pluginName);
}

/** 拓扑依赖图排序单对象入参（遵循 `#783` 规范，便于运行期与单元测试复用环检测）。 */
export interface SortPluginDependencyGraphInput {
  readonly pluginNames: readonly string[];                                           /** 待排序插件名称列表 */
  readonly resolveDepPlugins: (pluginName: string) => readonly string[];             /** 返回硬依赖前置插件名集合（成环立即抛错） */
  readonly resolveOptionalDepPlugins?: (pluginName: string) => readonly string[];    /** 可选软依赖排序偏好集合（遇环跳过不崩溃） */
}

/**
 * 对任意插件依赖图执行深度优先拓扑排序（保序去重）：
 * 仅对硬依赖（`resolveDepPlugins`）执行严格成环抛错（G18/G13）；
 * 软依赖（`resolveOptionalDepPlugins`）作为优先排序参考并自动跳过自环与回边，避免可选互依赖阻断启动。
 * @param input 待排序插件列表与硬/软依赖解析回调。
 * @returns 按前置依赖优先排列的插件名列表。
 */
export function sortPluginDependencyGraph(input: SortPluginDependencyGraphInput): string[] {
  const selectedPluginSet = new Set(input.pluginNames);    //M 仅对本次启用集合内的依赖做排序
  const visitedPluginSet = new Set<string>();              //M 已完成拓扑归档的插件集合（保序去重）
  const visitingPluginSet = new Set<string>();             //M 当前 DFS 递归栈（用于精准检测并抛出硬依赖环）
  const orderedPluginNames: string[] = [];                 //M 最终按依赖先后排列的插件名列表

  const visitPlugin = (pluginName: string): void => {
    if (visitedPluginSet.has(pluginName)) return;

    if (visitingPluginSet.has(pluginName)) {
      const cycleChain = [...visitingPluginSet, pluginName].join(' -> ');
      throw new Error(`[contract] 检测到插件依赖环：${cycleChain}`);
    }

    visitingPluginSet.add(pluginName);
    const hardDeps = input.resolveDepPlugins(pluginName);
    for (const depPluginName of hardDeps) {
      if (depPluginName === pluginName) {
        continue;
      }
      if (selectedPluginSet.has(depPluginName)) {
        visitPlugin(depPluginName);
      }
    }
    const optionalDeps = input.resolveOptionalDepPlugins?.(pluginName) ?? [];
    for (const optDepPluginName of optionalDeps) {
      if (optDepPluginName === pluginName || visitingPluginSet.has(optDepPluginName)) {
        continue;
      }
      if (selectedPluginSet.has(optDepPluginName)) {
        visitPlugin(optDepPluginName);
      }
    }
    visitingPluginSet.delete(pluginName);
    visitedPluginSet.add(pluginName);
    orderedPluginNames.push(pluginName);
  };

  for (const pluginName of input.pluginNames) {
    visitPlugin(pluginName);
  }
  return orderedPluginNames;
}

/**
 * 将插件声明的服务依赖名解析为对应候选插件名数组（自动过滤自依赖边）。
 * @param selfPluginName 当前插件名称。
 * @param declaredServices 声明的服务名列表。
 * @returns 去重后的前置插件名称列表。
 */
function resolveServiceNamesToPlugins(
  selfPluginName: string,
  declaredServices: readonly string[],
): string[] {
  const depPlugins: string[] = [];
  for (const depServiceName of declaredServices) {
    const candidatePluginNames = SERVICE_TO_PLUGINS.get(depServiceName);
    if (candidatePluginNames === undefined) {
      continue;
    }
    for (const candidatePluginName of candidatePluginNames) {
      if (candidatePluginName === selfPluginName) {
        continue;
      }
      depPlugins.push(candidatePluginName);
    }
  }
  return depPlugins;
}

/**
 * 依据插件声明的 inject（硬依赖）与 optionalInject（软排序偏好）做拓扑排序，确保被依赖服务先挂载就绪。
 * @param rawPluginNames 配置中声明的插件名称列表。
 * @returns 按依赖顺序排列的插件名列表。
 */
export function sortPluginsByDependencies(rawPluginNames: readonly string[]): string[] {
  return sortPluginDependencyGraph({
    pluginNames: rawPluginNames,
    resolveDepPlugins: (pluginName) => {
      const pluginModule = getPlugin(pluginName);
      return resolveServiceNamesToPlugins(pluginName, pluginModule?.inject ?? []);
    },
    resolveOptionalDepPlugins: (pluginName) => {
      const pluginModule = getPlugin(pluginName);
      return resolveServiceNamesToPlugins(pluginName, pluginModule?.optionalInject ?? []);
    },
  });
}

/**
 * 列出所有正式内置生产插件名称与版本号（仅返回 CANONICAL_PLUGINS，不含扩展插件与测试辅助插件）。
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

/**
 * 按名称查询内置插件的静态契约快照（覆盖正式生产、扩展与测试辅助三层全部插件）。
 * @param pluginName 插件唯一标识名称。
 * @returns 静态契约快照；未找到或未声明时返回 undefined。
 */
export function getPluginContract(pluginName: string): PluginContractSnapshot | undefined {
  return pluginContractRegistry.getPluginContract(pluginName);
}

/**
 * 列出全量内置插件的静态契约字典（pluginName -> PluginContractSnapshot）。
 * @returns 只读静态契约映射表。
 */
export function listPluginContracts(): Readonly<Record<string, PluginContractSnapshot>> {
  return pluginContractRegistry.getPluginContractsMap();
}
