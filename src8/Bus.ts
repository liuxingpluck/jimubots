/**
 * src8 TypeScript 强类型总线显式门面（零 Proxy、零 AST、零反注入）：
 * 统一封装 mount / callFn / readVal / emit / on 五大跨模块原语，运行时对照 manifest 强制校验边界，
 * 并在终端与按天切分日志文件中输出带业务理由与精确定位（文件:行号）的竖线时间轴。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as cordis from 'cordis';
import type {
  BusEventMap, BusEventName, BusServiceMap, EventDispatchMode, EventNamesByMode,
  ModuleManifest, ResourcesApi, ServiceExportSpec, ServiceFnKey, ServiceKey, ServiceMethod, ServiceValKey,
} from './Types.ts';
import * as recordUtils from './utils/RecordUtils.js';
import * as traceFormat from './utils/TraceFormat.js';

/** 默认数据目录名（与 Main.js 保持一致）。 */
const DEFAULT_DATA_DIR = 'jimubotsData';

/** 动态定位 src8 目录绝对路径（零硬编码绝对路径）。 */
const SRC8_DIR = path.dirname(url.fileURLToPath(import.meta.url));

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

/** 已装配就绪的 src8 运行时句柄。 */
export interface JimuApp8 {
  readonly ctx: cordis.Context;    /** Cordis 4 插件运行时容器 */
  readonly bus: Bus;               /** 总线强类型显式门面实例 */
  close(): Promise<void>;          /** 优雅释放所有插件与事件监听 */
}

/** src8 总线显式门面类：收口全部跨模块调用、只读读取、插件挂载与事件派发/监听。 */
export class Bus {
  readonly logFilePath: string;                                            /** 按天切分日志绝对路径（禁用为空串） */
  private readonly ctx: cordis.Context;                                    /** 底层 Cordis 4 容器 */
  private readonly consoleLog: boolean;                                    /** 是否打印竖线日志到控制台 */
  private readonly enableLog: boolean;                                     /** 是否启用日志记录 */
  private readonly onLog: ((line: string) => void) | undefined;            /** 可选测试观察回调 */
  private readonly manifestsByName = new Map<string, ModuleManifest>();    /** 模块名 → 清单索引 */

  /**
   * 构造总线显式门面并按需初始化按天切分日志目录。
   * @param ctx Cordis 4 运行时容器。
   * @param options 日志路径、控制台开关与测试回调配置。
   */
  constructor(ctx: cordis.Context, options: BusOptions = {}) {
    this.ctx = ctx;
    this.consoleLog = options.consoleLog !== false;
    this.enableLog = options.enableLog !== false;
    this.onLog = options.onLog;

    const rawLogDir = options.logDir ?? path.join(path.resolve(options.dataDir ?? DEFAULT_DATA_DIR), 'logs');
    if (this.enableLog && rawLogDir.length > 0) {
      const resolvedDir = path.resolve(rawLogDir);
      fs.mkdirSync(resolvedDir, { recursive: true });
      this.logFilePath = path.join(resolvedDir, traceFormat.生成日志文件名称(new Date()));
      return;
    }
    this.logFilePath = '';
  }

  /** 挂载 Cordis 插件（合三为一：ctx.plugin + recordModuleManifest + recordPluginStatus）并输出 [MOUNT] 日志。 */
  async mount<TConfig = undefined>(params: MountParams<TConfig>): Promise<void> {
    const location = traceFormat.抓取调用位置(new Error().stack, SRC8_DIR);
    const startMs = performance.now();
    const finishMount = (errMsg?: string): void => {
      const resources = this.getResourcesService();
      if (resources !== undefined) {
        if (errMsg === undefined) { resources.recordModuleManifest(params.manifest); }
        let state: 'ok' | 'failed' = 'ok';
        if (errMsg !== undefined) { state = 'failed'; }
        resources.recordPluginStatus({ name: params.manifest.name, state, error: errMsg ?? '' });
      }
      const ms = traceFormat.formatElapsedMs(startMs);
      this.writeLog(traceFormat.formatBusLine('MOUNT', {
        module: params.manifest.name, reason: params.reason, location, durationMs: ms, error: errMsg,
      }));
    };
    try {
      await this.ctx.plugin(params.plugin as cordis.Plugin<unknown>, params.config);
      this.manifestsByName.set(params.manifest.name, params.manifest);
      finishMount();
    } catch (mountError: unknown) {
      finishMount(recordUtils.getErrorMessage(mountError));
      throw mountError;
    }
  }

  /**
   * 强类型跨模块调用其他服务导出方法：对照 manifest.exports 校验并输出 [CALL] 竖线日志。
   * @param params 源模块、目标服务、方法名、实参元组与调用理由。
   * @returns 目标服务方法的真实返回值。
   */
  callFn<P extends ServiceKey, K extends ServiceFnKey<P>>(
    params: CallFnParams<P, K>,
  ): ReturnType<ServiceMethod<P, K>> {
    const location = traceFormat.抓取调用位置(new Error().stack, SRC8_DIR);
    this.assertExportAllowed(params.plugin, params.fn, 'method', params.from, params.reason);
    const serviceObj = this.getServiceObject(params.plugin, params.from);
    const fnRef = serviceObj[params.fn];
    if (typeof fnRef !== 'function') {
      throw new Error(`[Bus] 成员 ${params.plugin}.${params.fn} 不是可执行方法`);
    }

    const argsSummary = traceFormat.提炼入参摘要(params.args);
    const startMs = performance.now();
    const typedFn = fnRef as (...args: readonly unknown[]) => unknown;
    return recordUtils.观察执行结果(
      () => Reflect.apply(typedFn, serviceObj, params.args),
      (result, error) => {
        let out = '';
        if (error === undefined) { out = traceFormat.提炼值摘要(result); }
        const ms = traceFormat.formatElapsedMs(startMs);
        this.writeLog(traceFormat.formatBusLine('CALL', {
          from: params.from, plugin: params.plugin, fn: params.fn, reason: params.reason,
          location, argsSummary, outSummary: out, durationMs: ms, error,
        }));
      },
    ) as ReturnType<ServiceMethod<P, K>>;
  }

  /**
   * 强类型跨模块读取其他服务只读属性：对照 manifest.exports 校验并输出 [READ] 竖线日志。
   * @param params 源模块、目标服务、属性名与读取理由。
   * @returns 目标服务只读属性值。
   */
  readVal<P extends ServiceKey, K extends ServiceValKey<P>>(params: ReadValParams<P, K>): BusServiceMap[P][K] {
    const location = traceFormat.抓取调用位置(new Error().stack, SRC8_DIR);
    this.assertExportAllowed(params.plugin, params.key, 'readonly', params.from, params.reason);
    const serviceObj = this.getServiceObject(params.plugin, params.from);
    const value = serviceObj[params.key] as BusServiceMap[P][K];
    this.writeLog(traceFormat.formatBusLine('READ', {
      from: params.from, plugin: params.plugin, key: params.key,
      reason: params.reason, location, valSummary: traceFormat.提炼值摘要(value),
    }));
    return value;
  }

  /** 广播纯通知事件（emit 语义，同步触发且无返回值）。 */
  emit<E extends EventNamesByMode<'emit'>>(params: EmitParams<E, 'emit'>): void;

  /** 串行派发关口事件（serial 语义，按序等待全部监听者处理完成）。 */
  emit<E extends EventNamesByMode<'serial'>>(params: EmitParams<E, 'serial'>): Promise<void>;

  /** 首响应收口派发事件（first 语义，首个监听者返回 true 立即短路停止）。 */
  emit<E extends EventNamesByMode<'first'>>(params: EmitParams<E, 'first'>): Promise<boolean>;

  /**
   * 统一收口 emit / serial / first 三种派发：对照 manifest.emits 校验并输出 [EMIT] 竖线日志。
   * @param params 事件发出者、事件名、投递模式、载荷与业务理由。
   * @returns emit 无返回；serial 返回 Promise<void>；first 返回 Promise<boolean>。
   */
  emit(params: EmitParams<BusEventName, EventDispatchMode>): void | Promise<void> | Promise<boolean> {
    const location = traceFormat.抓取调用位置(new Error().stack, SRC8_DIR);
    this.assertEmitDeclared(params.from, params.event, params.mode);
    const payloadSummary = traceFormat.提炼事件摘要(params.event, [params.payload]);
    this.writeLog(traceFormat.formatBusLine('EMIT', {
      from: params.from, event: params.event, mode: params.mode, reason: params.reason, location, payloadSummary,
    }));
    if (params.mode === 'emit') {
      this.ctx.emit(params.event as never, params.payload as never);
      return;
    }
    if (params.mode === 'serial') {
      return this.ctx.serial(params.event as never, params.payload as never);
    }

    return this.dispatchFirst(params.event, params.payload);
  }

  /**
   * 注册事件监听并自动同步写入 eventBindings，触发时输出缩进 [HANDLE] 日志且绝不篡改返回值。
   * @param params 注册模块、事件名、处理函数名、业务理由与监听回调。
   * @returns 取消监听的清理函数。
   */
  on<E extends BusEventName>(params: OnParams<E>): () => boolean {
    const location = traceFormat.抓取调用位置(new Error().stack, SRC8_DIR);
    this.getResourcesService()?.recordEventBinding({
      event: params.event, module: params.module, handler: params.handlerName,
    });
    return this.ctx.on(params.event as never, (payload: unknown) => {
      const startMs = performance.now();
      return recordUtils.观察执行结果(
        () => params.handler(payload as BusEventMap[E]['payload']),
        (result, error) => {
          const ms = traceFormat.formatElapsedMs(startMs);
          this.writeLog(traceFormat.formatBusLine('HANDLE', {
            module: params.module, handlerName: params.handlerName, reason: params.reason,
            location, durationMs: ms, result, error,
          }));
        },
      );
    });
  }

  /** 以 first 语义派发事件：首个监听者返回真值即收口返回 true，否则返回 false。 */
  private async dispatchFirst(event: BusEventName, payload: unknown): Promise<boolean> {
    const result: unknown = await this.ctx.serial(event as never, payload as never);
    return result !== undefined && result !== false;
  }

  /** 尝试获取已挂载的 Resources 服务实例（挂载首位之前返回 undefined）。 */
  private getResourcesService(): ResourcesApi | undefined {
    const candidate = (this.ctx as unknown as Record<string, unknown>).resources;
    if (typeof candidate === 'object' && candidate !== null) return candidate as ResourcesApi;

    return undefined;
  }

  /** 读取并校验目标服务实例已挂载到 Cordis 上下文。 */
  private getServiceObject(serviceKey: string, from: string): Record<string, unknown> {
    const serviceObj = (this.ctx as unknown as Record<string, unknown>)[serviceKey];
    if (typeof serviceObj !== 'object' || serviceObj === null) {
      throw new Error(`[Bus] 目标服务 "${serviceKey}" 尚未挂载（调用方：${from}）`);
    }
    return serviceObj as Record<string, unknown>;
  }

  /** 运行时对照 manifest.exports 校验跨模块调用或只读读取是否合法，未声明直接抛错。 */
  private assertExportAllowed(
    serviceKey: string, memberName: string, expectedKind: ServiceExportSpec['kind'], from: string, reason: string,
  ): void {
    const manifest = this.findManifest(serviceKey, true);
    if (manifest === undefined) { throw new Error(`[Bus] 拒绝访问未登记服务 "${serviceKey}"（调用方：${from}）`); }
    const spec = manifest.exports.find((item) => item.name === memberName);
    if (spec === undefined) {
      throw new Error(`[Bus] 拒绝访问未导出成员 ${serviceKey}.${memberName}（调用方：${from}，理由：${reason}）`);
    }
    if (spec.kind !== expectedKind) {
      throw new Error(`[Bus] 成员 ${serviceKey}.${memberName} 类别为 ${spec.kind}，禁止按 ${expectedKind} 方式访问`);
    }
  }

  /** 运行时对照 manifest.emits 校验事件发出是否合法且投递语义一致。 */
  private assertEmitDeclared(moduleName: string, eventName: string, mode: EventDispatchMode): void {
    const manifest = this.findManifest(moduleName, false);
    if (manifest === undefined) { throw new Error(`[Bus] 拒绝发出事件：模块 "${moduleName}" 未登记 manifest`); }
    const emitSpec = manifest.emits.find((item) => item.event === eventName);
    if (emitSpec === undefined) { throw new Error(`[Bus] 拒绝发出未声明事件：${moduleName} 未声明 "${eventName}"`); }
    if (emitSpec.mode !== mode) { throw new Error(`[Bus] 事件语义不匹配：${eventName} 应为 ${emitSpec.mode}`); }
  }

  /** 按服务键名或模块名查找清单（优先本地索引，回落 Resources 清单表）。 */
  private findManifest(key: string, byService: boolean): ModuleManifest | undefined {
    const local = [...this.manifestsByName.values()];
    if (byService) {
      return local.find((i) => i.serviceKey === key)
        ?? this.getResourcesService()?.listModuleManifests().find((i) => i.serviceKey === key);
    }
    return this.manifestsByName.get(key)
      ?? this.getResourcesService()?.listModuleManifests().find((i) => i.name === key);
  }

  /** 输出一条总线竖线日志到控制台、按天日志文件与测试观察回调。 */
  private writeLog(line: string): void {
    if (!this.enableLog) return;

    if (this.consoleLog) { console.log(line); }
    if (this.logFilePath.length > 0) { fs.appendFileSync(this.logFilePath, `${line}\n`, 'utf8'); }
    if (this.onLog !== undefined) { this.onLog(line); }
  }
}
