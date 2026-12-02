/**
 * JimuBots 插件 10 秒可读静态契约协议（纯类型，零运行时开销）：
 * - 仅由插件入口 `src/plugins/<name>/index.ts` 通过 `import type` 引入，绝不产生运行时导入或 Proxy 拦截；
 * - 严禁被核心四件套骨架（`src/Main.ts` / `Resources.ts` / `Sessions.ts` / `Tools.ts`）导入；
 * - 配合 `scripts/Guard_Plugin_Contracts.ts` 在编译/CI 期静态解析 AST，实现「一屏 10 秒读懂插件 + 规则即代码」。
 */

/** 插件架构分层标识（正式生产 L0~L4 / 扩展 ext / 测试辅助 test / 共享库 lib）。 */
export type PluginLayer = 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | 'ext' | 'test' | 'lib';

/** 核心四件套骨架恒在服务名称集合。 */
export type CoreServiceName = 'resources' | 'sessions' | 'tools';

/** 核心四关口事件名称集合（对应 Sessions.ts 与 Tools.ts）。 */
export type GateHookName =
  | 'session/before-model'
  | 'session/after-model'
  | 'session/before-tool'
  | 'session/after-tool';

/** 插件热重载生命周期能力声明。 */
export type PluginLifecycleMode = 'hot-reloadable' | 'restart-only';

/** 插件基础身份段（我是谁）。 */
export interface PluginContractIdentity {
  readonly name: string;            /** 插件唯一标识名称（必须与 export const name 一致） */
  readonly version: string;         /** 插件语义化版本号（必须与 export const version 一致） */
  readonly layer: PluginLayer;      /** 插件架构分层（L0~L4 / ext / test / lib） */
  readonly summary: string;         /** 一句话功能摘要（供 10 秒速览与架构图展示） */
}

/** 插件入口与依赖注入段（怎么进、依赖谁）。 */
export interface PluginContractEntry {
  readonly function: 'apply';                           /** 固定 Cordis 插件入口函数名 */
  readonly inject: readonly string[];                   /** 强依赖服务清单（必须与 export const inject 一致） */
  readonly optionalInject: readonly string[];           /** 可选协同服务清单（按需通过 ctx.get 读取） */
  readonly coreServices: readonly CoreServiceName[];    /** 实际触达的核心骨架服务清单 */
}

/** 插件只读输入触点段（读什么）。 */
export interface PluginContractReads {
  readonly configKeys: readonly string[];    /** 读取的配置键路径（如 config.server.* / config.raw.*） */
  readonly envVars: readonly string[];       /** 读取的进程环境变量名（空数组表示零环境变量读取） */
  readonly tables: readonly string[];        /** 只读查询的数据库表名列表 */
  readonly events: readonly string[];        /** 监听消费的 Cordis 事件名列表 */
}

/** 插件写入与状态变更触点段（改什么、供什么）。 */
export interface PluginContractWrites {
  readonly tables: readonly string[];             /** 建表或写入的数据库物理表名列表 */
  readonly sessionMetaKeys: readonly string[];    /** 写入或变更的 session.row.meta 键名列表 */
  readonly spawnsSessions: readonly string[];     /** 派生创建的子会话类型列表（如 decision / work） */
  readonly events: readonly string[];             /** 主动发射（emit / serial）的 Cordis 事件名列表 */
  readonly services: readonly string[];           /** 向 Cordis 容器提供的服务名列表 */
}

/** 插件对外出口与生命周期段（吐什么、挂哪道关口、能否热重载）。 */
export interface PluginContractExits {
  readonly routes: readonly string[];          /** 注册的 HTTP / SSE / WebSocket 路由或路径前缀 */
  readonly tools: readonly string[];           /** 向 ctx.tools 注册的模型可调用工具名列表 */
  readonly gates: readonly GateHookName[];     /** 挂载的核心四关口列表（拉式闸门显式声明空数组） */
  readonly lifecycle: PluginLifecycleMode;     /** 热重载能力（hot-reloadable 或 restart-only） */
}

/** 已知架构债务显式豁免条目（供 AST 静态守卫可见化透出而非静默吞错）。 */
export interface PluginContractException {
  readonly rule: string;      /** 豁免的静态守卫规则标识（如 no-cross-plugin-value-import） */
  readonly target: string;    /** 豁免命中的目标路径或符号 */
  readonly reason: string;    /** 豁免原因与历史上下文说明 */
  readonly todo?: string;     /** 后续收敛整改计划 */
}

/** 插件完整静态契约头协议（供 `export const contract = { ... } as const satisfies PluginContract` 使用）。 */
export interface PluginContract {
  readonly identity: PluginContractIdentity;                        /** 身份标识段：名称、版本、分层与摘要 */
  readonly entry: PluginContractEntry;                              /** 入口与依赖注入段：apply、强弱依赖与骨架服务 */
  readonly reads: PluginContractReads;                              /** 只读触点段：配置键、环境变量、读表与监听事件 */
  readonly writes: PluginContractWrites;                            /** 写入触点段：写表、会话元数据、派生会话、发事件与供服务 */
  readonly exits: PluginContractExits;                              /** 对外出口段：路由、工具、关口与热重载生命周期 */
  readonly cleanup: string;                                         /** 卸载清理与资源释放行为说明 */
  readonly knownExceptions?: readonly PluginContractException[];    /** 可选已知架构债务豁免清单 */
}
