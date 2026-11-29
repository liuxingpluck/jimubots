/**
 * 插件静态契约只读注册表（共享无状态工具层 `src/utils/`）：
 * - 由 `src/plugins/Index.ts` 在总装加载时登记全部内置插件的编译期静态契约快照；
 * - 供 `src/plugins/trace/ArchSnapshot.ts` 零跨插件导入地查询全量 16 个插件的 10 秒速读契约；
 * - 严禁导入任何具体插件实现，确保单向依赖铁律（0 cross-plugin value imports）。
 */
import type {
  ArchPluginTier,
  PluginContractSnapshot,
  PluginContractSourceLike,
} from '../types/PluginContract.ts';

/** 单个已登记插件契约注册表条目。 */
export interface PluginContractRegistryEntry {
  readonly name: string;                         /** 插件唯一标识名称 */
  readonly version: string;                      /** 插件语义化版本号 */
  readonly tier: ArchPluginTier;                 /** 插件注册层级（canonical / extension / test） */
  readonly contract?: PluginContractSnapshot;    /** 归一化后的静态契约快照（未声明时省略） */
}

/** 全局只读视图支撑的内置插件静态契约内存表（按登记顺序保留）。 */
const REGISTRY_ENTRIES = new Map<string, PluginContractRegistryEntry>();

/**
 * 将编译期 `PluginContract` 转换为面向 ArchCanvas 的纯 JSON `PluginContractSnapshot`。
 * @param contract 插件导出的静态契约对象。
 * @returns 展平身份与入口字段后的纯 JSON 契约快照。
 */
export function toPluginContractSnapshot(contract: PluginContractSourceLike): PluginContractSnapshot {
  return {
    name: contract.identity.name,
    version: contract.identity.version,
    layer: contract.identity.layer,
    summary: contract.identity.summary,
    entryFunction: contract.entry.function,
    inject: [...contract.entry.inject],
    optionalInject: [...contract.entry.optionalInject],
    coreServices: [...contract.entry.coreServices],
    reads: {
      configKeys: [...contract.reads.configKeys],
      envVars: [...contract.reads.envVars],
      tables: [...contract.reads.tables],
      events: [...contract.reads.events],
    },
    writes: {
      tables: [...contract.writes.tables],
      sessionMetaKeys: [...contract.writes.sessionMetaKeys],
      spawnsSessions: [...contract.writes.spawnsSessions],
      events: [...contract.writes.events],
      services: [...contract.writes.services],
    },
    exits: {
      routes: [...contract.exits.routes],
      tools: [...contract.exits.tools],
      gates: [...contract.exits.gates],
      lifecycle: contract.exits.lifecycle,
    },
    cleanup: contract.cleanup,
  };
}

/**
 * 登记单个插件的静态契约元数据条目（由 `src/plugins/Index.ts` 在模块装载时调用）。
 * @param entry 插件注册层级、版本与可选静态契约快照。
 */
export function registerPluginContractEntry(entry: PluginContractRegistryEntry): void {
  const cleanName = entry.name.trim();
  if (cleanName.length === 0) return;

  REGISTRY_ENTRIES.set(cleanName, {
    name: cleanName,
    version: entry.version,
    tier: entry.tier,
    contract: entry.contract,
  });
}

/**
 * 按插件名称查询其静态契约快照。
 * @param pluginName 插件唯一标识名称。
 * @returns 匹配的契约快照；未登记或无契约时返回 undefined。
 */
export function getPluginContract(pluginName: string): PluginContractSnapshot | undefined {
  return REGISTRY_ENTRIES.get(pluginName)?.contract;
}

/**
 * 列出所有已登记的插件契约条目（保持 canonical → extension → test 登记顺序）。
 * @returns 只读插件契约条目数组。
 */
export function listPluginContractEntries(): readonly PluginContractRegistryEntry[] {
  return [...REGISTRY_ENTRIES.values()];
}

/**
 * 构造 `pluginName -> PluginContractSnapshot` 纯对象映射表（供架构快照 API 直接序列化返回）。
 * @returns 插件名到契约快照的映射字典。
 */
export function getPluginContractsMap(): Readonly<Record<string, PluginContractSnapshot>> {
  const result: Record<string, PluginContractSnapshot> = {};
  for (const entry of REGISTRY_ENTRIES.values()) {
    if (entry.contract !== undefined) {
      result[entry.name] = entry.contract;
    }
  }
  return result;
}
