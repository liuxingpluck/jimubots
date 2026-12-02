/**
 * 积木 AI Bus 总线原语入参类型定义（独立拆出以保持 Bus.ts 清爽易读）：
 * 供 Bus.ts 与各业务模块 JSDoc 统一引用。
 */
import type * as cordis from 'cordis';
import type {
  BusEventMap, BusEventName, EventDispatchMode, ModuleManifest,
  ServiceFnKey, ServiceKey, ServiceMethod, ServiceValKey,
} from './Types.ts';

/** Bus 构造配置项。 */
export interface BusOptions {
  readonly dataDir?: string;                  /** 数据目录路径（用于推导默认 <dataDir>/logs） */
  readonly logDir?: string;                   /** 显式日志目录（传空串禁用写盘） */
  readonly consoleLog?: boolean;              /** 是否向控制台输出竖线时间轴（默认 true） */
  readonly enableLog?: boolean;               /** 是否开启竖线日志总开关（默认 true） */
  readonly onLog?: (line: string) => void;    /** 可选日志行观察回调（测试用） */
}

/** bus.mount 挂载插件入参结构。 */
export interface MountParams<TConfig = undefined> {
  readonly plugin: cordis.Plugin<TConfig>;    /** Cordis 插件类或应用函数 */
  readonly config?: TConfig;                  /** 传递给插件的配置对象 */
  readonly manifest: ModuleManifest;          /** 模块自声明能力清单 */
  readonly reason: string;                    /** 挂载该模块的业务理由 */
}

/** bus.callFn 跨模块调用方法入参结构。 */
export interface CallFnParams<P extends ServiceKey, K extends ServiceFnKey<P>> {
  readonly from: string;                             /** 发起调用的源模块名 */
  readonly plugin: P;                                /** 目标服务键名 */
  readonly fn: K;                                    /** 目标导出方法名 */
  readonly args: Parameters<ServiceMethod<P, K>>;    /** 强类型方法实参列表 */
  readonly reason: string;                           /** 本次跨模块调用的业务理由 */
}

/** bus.readVal 跨模块读取只读属性入参结构。 */
export interface ReadValParams<P extends ServiceKey, K extends ServiceValKey<P>> {
  readonly from: string;      /** 发起读取的源模块名 */
  readonly plugin: P;         /** 目标服务键名 */
  readonly key: K;            /** 目标导出只读属性名 */
  readonly reason: string;    /** 本次属性读取的业务理由 */
}

/** bus.emit 按事件契约派发事件入参结构。 */
export interface EmitParams<E extends BusEventName, M extends EventDispatchMode> {
  readonly from: string;                          /** 发出事件的源模块名 */
  readonly event: E;                              /** 标准事件名称 */
  readonly mode: M;                               /** 投递语义（emit / serial / first） */
  readonly payload: BusEventMap[E]['payload'];    /** 强类型事件载荷 */
  readonly reason: string;                        /** 发出该事件的业务理由 */
}

/** bus.on 注册事件监听入参结构。 */
export interface OnParams<E extends BusEventName> {
  readonly module: string;                                                               /** 注册监听的模块名称 */
  readonly event: E;                                                                     /** 监听的标准事件名 */
  readonly handlerName: string;                                                          /** 响应函数名称 */
  readonly reason: string;                                                               /** 监听该事件的业务理由 */
  readonly handler: (payload: BusEventMap[E]['payload']) => BusEventMap[E]['result'];    /** 强类型事件响应回调 */
}
