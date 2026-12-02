/**
 * 插件静态契约快照跨插件纯类型协议（零运行时代码）：
 * 供 `PluginContractRegistry`、`trace/ArchSnapshot.ts` 与架构画布快照接口统一传输插件 10 秒速读契约。
 */

/** 插件注册层级分类（正式生产 / 可选扩展 / 测试辅助）。 */
export type ArchPluginTier = 'canonical' | 'extension' | 'test';

/** 单个插件在当前运行实例中的挂载状态。 */
export type ArchPluginMountState = 'ok' | 'failed' | 'unloaded';

/** 插件静态契约只读触点快照（读什么）。 */
export interface PluginContractReadsSnapshot {
  readonly configKeys: readonly string[];    /** 读取的配置键路径列表 */
  readonly envVars: readonly string[];       /** 读取的进程环境变量名列表 */
  readonly tables: readonly string[];        /** 只读查询的数据库表名列表 */
  readonly events: readonly string[];        /** 监听消费的 Cordis 事件名列表 */
}

/** 插件静态契约写入与暴露触点快照（改什么、供什么）。 */
export interface PluginContractWritesSnapshot {
  readonly tables: readonly string[];             /** 建表或写入的数据库表名列表 */
  readonly sessionMetaKeys: readonly string[];    /** 写入或变更的 session.row.meta 键名列表 */
  readonly spawnsSessions: readonly string[];     /** 派生创建的子会话类型列表 */
  readonly events: readonly string[];             /** 主动发射的 Cordis 事件名列表 */
  readonly services: readonly string[];           /** 向 Cordis 容器提供的服务名列表 */
}

/** 插件静态契约对外出口快照（吐什么、挂哪道关口、能否热重载）。 */
export interface PluginContractExitsSnapshot {
  readonly routes: readonly string[];                       /** 注册的 HTTP / SSE / WebSocket 路由列表 */
  readonly tools: readonly string[];                        /** 注册的 AI 工具名列表 */
  readonly gates: readonly string[];                        /** 挂载的核心四关口事件名列表 */
  readonly lifecycle: 'hot-reloadable' | 'restart-only';    /** 热重载生命周期模式 */
}

/** 面向架构画布（ArchCanvas）的单个插件 10 秒速读静态契约快照。 */
export interface PluginContractSnapshot {
  readonly name: string;                             /** 插件唯一标识名称 */
  readonly version: string;                          /** 插件语义化版本号 */
  readonly layer: string;                            /** 插件架构分层（L0~L4 / ext / test / lib） */
  readonly summary: string;                          /** 一句话功能摘要 */
  readonly entryFunction: 'apply';                   /** 固定 Cordis 入口函数名 */
  readonly inject: readonly string[];                /** 强依赖前置服务清单 */
  readonly optionalInject: readonly string[];        /** 可选协同前置服务清单 */
  readonly coreServices: readonly string[];          /** 实际触达的核心骨架服务清单 */
  readonly reads: PluginContractReadsSnapshot;       /** 读入触点清单 */
  readonly writes: PluginContractWritesSnapshot;     /** 写入与暴露触点清单 */
  readonly exits: PluginContractExitsSnapshot;       /** 出口路由、工具、关口与生命周期 */
  readonly cleanup: string;                          /** 卸载清理与资源释放说明 */
}

/** 原始插件静态契约结构化入参视图（与 `src/plugins/Contract.ts` 的 `PluginContract` 结构兼容，零插件导入）。 */
export interface PluginContractSourceLike {
  readonly identity: {
    readonly name: string;                           /** 插件唯一标识名称 */
    readonly version: string;                        /** 插件语义化版本号 */
    readonly layer: string;                          /** 插件架构分层 */
    readonly summary: string;                        /** 一句话功能摘要 */
  };                                                 /** 身份标识段 */
  readonly entry: {
    readonly function: 'apply';                      /** 固定 Cordis 入口函数名 */
    readonly inject: readonly string[];              /** 强依赖前置服务清单 */
    readonly optionalInject: readonly string[];      /** 可选协同前置服务清单 */
    readonly coreServices: readonly string[];        /** 核心骨架服务清单 */
  };                                                 /** 入口与依赖注入段 */
  readonly reads: PluginContractReadsSnapshot;       /** 读入触点段 */
  readonly writes: PluginContractWritesSnapshot;     /** 写入与暴露触点段 */
  readonly exits: PluginContractExitsSnapshot;       /** 出口路由、工具、关口与生命周期段 */
  readonly cleanup: string;                          /** 卸载清理说明 */
}

/** 架构画布快照中单个插件条目的运行态与静态契约聚合摘要。 */
export interface ArchPluginSummary {
  readonly name: string;                         /** 插件唯一标识名称 */
  readonly version: string;                      /** 插件语义化版本号 */
  readonly tier: ArchPluginTier;                 /** 插件注册层级（canonical / extension / test） */
  readonly mounted: boolean;                     /** 当前进程是否已挂载启用该插件 */
  readonly state: ArchPluginMountState;          /** 当前挂载状态（ok / failed / unloaded） */
  readonly error?: string;                       /** 挂载失败时的脱敏错误摘要（可选） */
  readonly contract?: PluginContractSnapshot;    /** 插件静态契约 10 秒速读快照（可选） */
}
