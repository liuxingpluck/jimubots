/**
 * 积木 AI TypeScript 强类型总线显式门面（零 Proxy、零 AST、零反注入）：
 * 统一封装 mount / callFn / readVal / emit / on 五大跨模块原语，运行时对照 manifest 强制校验边界，
 * 并在终端与两级日志文件（总日志 jimu-YYYYMMDD.log + 单会话切片日志 logs/sessions/<id>.log）输出竖线时间轴。
 */
import * as asyncHooks from 'node:async_hooks';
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
import * as traceSummary from './utils/TraceSummary.js';

/** 默认数据目录名（与 Main.js 保持一致）。 */
const DEFAULT_DATA_DIR = 'jimubotsData';

/** 动态定位应用源码根目录绝对路径（零硬编码绝对路径）。 */
const APP_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 总日志与切片日志会话编号安全格式校验正则。 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/u;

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

/** 已装配就绪的应用运行时句柄。 */
export interface JimuApp {
  readonly ctx: cordis.Context;    /** Cordis 4 插件运行时容器 */
  readonly bus: Bus;               /** 总线强类型显式门面实例 */
  close(): Promise<void>;          /** 优雅释放所有插件与事件监听 */
}

/** 总线显式门面类：收口全部跨模块调用、只读读取、插件挂载与事件派发/监听。 */
export class Bus {
  readonly logFilePath: string;                                                    /** 总日志绝对路径（禁用为空串） */
  private readonly ctx: cordis.Context;                                            /** 底层 Cordis 4 容器 */
  private readonly consoleLog: boolean;                                            /** 是否打印竖线日志到控制台 */
  private readonly enableLog: boolean;                                             /** 是否启用日志记录 */
  private readonly onLog: ((line: string) => void) | undefined;                    /** 可选测试观察回调 */
  private readonly sessionsLogDirPath: string;                                     /** 单会话切片日志目录绝对路径 */
  private readonly manifestsByName = new Map<string, ModuleManifest>();            /** 模块名 → 清单索引 */
  private readonly announcedSessions = new Set<string>();                          /** 已在总日志登记指针的会话集合 */
  private readonly sessionStorage = new asyncHooks.AsyncLocalStorage<string>();    /** 异步透传当前会话 ID */
  private sessionsDirReady = false;                                                /** 会话日志子目录是否已创建 */

  /**
   * 构造总线显式门面并按需初始化总日志与单会话切片日志目录。
   * @param ctx Cordis 4 运行时容器。
   * @param options 日志路径、控制台开关与测试回调配置。
   */
  constructor(ctx: cordis.Context, options: BusOptions = {}) {
    this.ctx = ctx;
    this.consoleLog = options.consoleLog !== false;
    this.enableLog = options.enableLog !== false;
    this.onLog = options.onLog;

    //M 委托纯辅助函数推导总日志与切片日志路径，启用写盘时预先建好 logs 根目录。
    const paths = traceFormat.解析总线日志路径(options, DEFAULT_DATA_DIR);
    if (paths.resolvedDir.length > 0) {
      fs.mkdirSync(paths.resolvedDir, { recursive: true });
    }
    this.sessionsLogDirPath = paths.sessionsLogDirPath;
    this.logFilePath = paths.logFilePath;
  }

  /**
   * 在指定会话上下文内执行回调，使异步调用链内所有 Bus 日志自动归属对应会话切片日志文件。
   * @template T
   * @param sessionId 当前活跃会话编号。
   * @param fn 待执行的同步或异步回调函数。
   * @returns 回调返回值。
   */
  runWithSession<T>(sessionId: string, fn: () => T): T {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) return fn();

    return this.sessionStorage.run(sessionId, fn);
  }

  /**
   * 获取指定会话对应的单会话切片日志绝对路径（禁用落盘或编号非法时返回空串）。
   * @param sessionId 会话编号。
   * @returns 切片日志绝对路径或空串。
   */
  getSessionLogPath(sessionId: string): string {
    if (this.sessionsLogDirPath.length === 0) return '';
    if (!SAFE_SESSION_ID_RE.test(sessionId)) return '';

    return path.join(this.sessionsLogDirPath, `${sessionId}.log`);
  }

  /**
   * 挂载 Cordis 插件（合三为一：ctx.plugin + recordModuleManifest + recordPluginStatus）并输出 [MOUNT] 日志。
   * @template TConfig
   * @param params 插件构造函数、配置、自声明清单与挂载理由。
   * @returns 插件挂载与状态登记完成承诺。
   */
  async mount<TConfig = undefined>(params: MountParams<TConfig>): Promise<void> {
    const location = traceFormat.抓取调用位置(new Error().stack, APP_DIR);
    const startMs = performance.now();
    /**
     * 挂载结束时统一登记模块清单与插件状态，并输出 [MOUNT] 竖线日志。
     * @param errMsg 挂载失败时的错误文本（成功时省略）。
     */
    const finishMount = (errMsg?: string): void => {
      const resources = this.getResourcesService();
      if (resources !== undefined) {
        if (errMsg === undefined) {
          resources.recordModuleManifest(params.manifest);
        }
        let state: 'ok' | 'failed' = 'ok';
        let errorText = '';
        if (errMsg !== undefined) {
          state = 'failed';
          errorText = errMsg;
        }
        resources.recordPluginStatus({ name: params.manifest.name, state, error: errorText });
      }
      const ms = traceFormat.formatElapsedMs(startMs);
      const line = traceFormat.formatBusLine('MOUNT', {
        module: params.manifest.name,
        reason: params.reason,
        location,
        durationMs: ms,
        error: errMsg,
      });
      this.writeLog(line, '');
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
   * @template P, K
   * @param params 源模块、目标服务、方法名、实参元组与调用理由。
   * @returns 目标服务方法的真实返回值。
   */
  callFn<P extends ServiceKey, K extends ServiceFnKey<P>>(
    params: CallFnParams<P, K>,
  ): ReturnType<ServiceMethod<P, K>> {
    const location = traceFormat.抓取调用位置(new Error().stack, APP_DIR);
    this.assertExportAllowed(params.plugin, params.fn, 'method', params.from, params.reason);
    const serviceObj = this.getServiceObject(params.plugin, params.from);
    const fnRef = serviceObj[params.fn];
    if (typeof fnRef !== 'function') {
      throw new Error(`[Bus] 成员 ${params.plugin}.${params.fn} 不是可执行方法`);
    }

    const activeSid = this.resolveCallSessionId(params.plugin, params.args);
    const argsSummary = traceSummary.提炼入参摘要(params.args);
    const startMs = performance.now();
    const typedFn = fnRef as (...args: readonly unknown[]) => unknown;
    return recordUtils.观察执行结果(
      () => Reflect.apply(typedFn, serviceObj, params.args),
      (result, error) => {
        let out = '';
        if (error === undefined) {
          out = traceSummary.提炼值摘要(result);
        }
        //M 若当前无 ALS 会话上下文（如 sessions.create 新建瞬间），尝试从返回值提炼会话 ID。
        let targetSid = activeSid;
        if (targetSid.length === 0 && error === undefined) {
          targetSid = traceSummary.提取会话编号(result);
        }
        const ms = traceFormat.formatElapsedMs(startMs);
        const line = traceFormat.formatBusLine('CALL', {
          from: params.from,
          plugin: params.plugin,
          fn: params.fn,
          reason: params.reason,
          location,
          argsSummary,
          outSummary: out,
          durationMs: ms,
          error,
        });
        this.writeLog(line, targetSid);
      },
    ) as ReturnType<ServiceMethod<P, K>>;
  }

  /**
   * 强类型跨模块读取其他服务只读属性：对照 manifest.exports 校验并输出 [READ] 竖线日志。
   * @template P, K
   * @param params 源模块、目标服务、属性名与读取理由。
   * @returns 目标服务只读属性值。
   */
  readVal<P extends ServiceKey, K extends ServiceValKey<P>>(params: ReadValParams<P, K>): BusServiceMap[P][K] {
    const location = traceFormat.抓取调用位置(new Error().stack, APP_DIR);
    this.assertExportAllowed(params.plugin, params.key, 'readonly', params.from, params.reason);
    const serviceObj = this.getServiceObject(params.plugin, params.from);
    const value = serviceObj[params.key] as BusServiceMap[P][K];
    const line = traceFormat.formatBusLine('READ', {
      from: params.from,
      plugin: params.plugin,
      key: params.key,
      reason: params.reason,
      location,
      valSummary: traceSummary.提炼值摘要(value),
    });
    this.writeLog(line, this.getCurrentSessionId());
    return value;
  }

  /**
   * 广播纯通知事件（emit 语义，同步触发且无返回值）。
   * @param params 广播事件参数包（from / event / mode / payload / reason）。
   * @returns 无返回值。
   */
  emit<E extends EventNamesByMode<'emit'>>(params: EmitParams<E, 'emit'>): void;

  /**
   * 串行派发关口事件（serial 语义，按序等待全部监听者处理完成）。
   * @param params 串行事件参数包（from / event / mode / payload / reason）。
   * @returns 全部监听者顺序执行完成承诺。
   */
  emit<E extends EventNamesByMode<'serial'>>(params: EmitParams<E, 'serial'>): Promise<void>;

  /**
   * 首响应收口派发事件（first 语义，首个监听者返回 true 立即短路停止）。
   * @param params 首响应事件参数包（from / event / mode / payload / reason）。
   * @returns 任意监听者收口返回 true，全部跳过则返回 false。
   */
  emit<E extends EventNamesByMode<'first'>>(params: EmitParams<E, 'first'>): Promise<boolean>;

  /**
   * 统一收口 emit / serial / first 三种派发：对照 manifest.emits 校验并输出 [EMIT] 竖线日志。
   * @param params 事件发出者、事件名、投递模式、载荷与业务理由。
   * @returns emit 无返回；serial 返回 Promise<void>；first 返回 Promise<boolean>。
   */
  emit(params: EmitParams<BusEventName, EventDispatchMode>): void | Promise<void> | Promise<boolean> {
    const location = traceFormat.抓取调用位置(new Error().stack, APP_DIR);
    this.assertEmitDeclared(params.from, params.event, params.mode);
    let targetSid = this.getCurrentSessionId();
    if (targetSid.length === 0) {
      targetSid = traceSummary.提取会话编号(params.payload);
    }

    const payloadSummary = traceSummary.提炼事件摘要(params.event, [params.payload]);
    const line = traceFormat.formatBusLine('EMIT', {
      from: params.from,
      event: params.event,
      mode: params.mode,
      reason: params.reason,
      location,
      payloadSummary,
    });
    this.writeLog(line, targetSid);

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
   * @template E
   * @param params 注册模块、事件名、处理函数名、业务理由与监听回调。
   * @returns 取消监听的清理函数。
   */
  on<E extends BusEventName>(params: OnParams<E>): () => boolean {
    const location = traceFormat.抓取调用位置(new Error().stack, APP_DIR);
    const resources = this.getResourcesService();
    if (resources !== undefined) {
      resources.recordEventBinding({
        event: params.event,
        module: params.module,
        handler: params.handlerName,
      });
    }

    return this.ctx.on(params.event as never, (payload: unknown) => {
      let sid = this.getCurrentSessionId();
      if (sid.length === 0) {
        sid = traceSummary.提取会话编号(payload);
      }
      const startMs = performance.now();
      /**
       * 在会话 ALS 上下文内执行真实监听回调，确保内部子调用自动写入该会话切片日志。
       * @returns 原监听函数返回值（用于透传 first 短路信号）。
       */
      const invokeHandler = (): BusEventMap[E]['result'] => {
        return this.runWithSession(sid, () => params.handler(payload as BusEventMap[E]['payload']));
      };
      //G 用观察包装记录 [HANDLE] 耗时并原样透传返回值，绝不干扰 first 语义短路判断。
      return recordUtils.观察执行结果(invokeHandler, (result, error) => {
        const ms = traceFormat.formatElapsedMs(startMs);
        const line = traceFormat.formatBusLine('HANDLE', {
          module: params.module,
          handlerName: params.handlerName,
          reason: params.reason,
          location,
          durationMs: ms,
          result,
          error,
        });
        this.writeLog(line, sid);
      });
    });
  }

  /**
   * 以 first 语义派发事件：首个监听者返回真值即收口返回 true，否则返回 false。
   * @private
   * @param event 标准事件名称。
   * @param payload 事件载荷对象。
   * @returns 任意监听者收口返回 true，否则返回 false。
   */
  private async dispatchFirst(event: BusEventName, payload: unknown): Promise<boolean> {
    const result: unknown = await this.ctx.serial(event as never, payload as never);
    return result !== undefined && result !== false;
  }

  /**
   * 获取当前异步上下文中绑定的会话编号（未绑定返回空串）。
   * @private
   * @returns 当前会话编号或空串。
   */
  private getCurrentSessionId(): string {
    const storedId = this.sessionStorage.getStore();
    if (storedId !== undefined && SAFE_SESSION_ID_RE.test(storedId)) return storedId;

    return '';
  }

  /**
   * 从跨模块方法调用上下文与实参列表提取归属会话编号。
   * @private
   * @param plugin 目标服务键名。
   * @param args 方法实参列表。
   * @returns 会话编号或空串。
   */
  private resolveCallSessionId(plugin: ServiceKey, args: readonly unknown[]): string {
    const activeSid = this.getCurrentSessionId();
    if (activeSid.length > 0) return activeSid;

    for (const arg of args) {
      if (typeof arg === 'string') {
        //G 仅对 sessions/sessionStore 的首参字符串按会话 ID 匹配，防文件路径误匹配。
        if (plugin === 'sessions' || plugin === 'sessionStore') {
          const directSid = traceSummary.提取会话编号(arg);
          if (directSid.length > 0) return directSid;
        }
        continue;
      }
      const extractedSid = traceSummary.提取会话编号(arg);
      if (extractedSid.length > 0) return extractedSid;
    }
    return '';
  }

  /**
   * 尝试获取已挂载的 Resources 服务实例（挂载首位之前返回 undefined）。
   * @private
   * @returns Resources 服务实例或 undefined。
   */
  private getResourcesService(): ResourcesApi | undefined {
    const candidate = (this.ctx as unknown as Record<string, unknown>).resources;
    if (typeof candidate === 'object' && candidate !== null) return candidate as ResourcesApi;

    return undefined;
  }

  /**
   * 读取并校验目标服务实例已挂载到 Cordis 上下文。
   * @private
   * @param serviceKey 目标服务键名。
   * @param from 调用源模块名。
   * @returns 服务对象记录。
   */
  private getServiceObject(serviceKey: string, from: string): Record<string, unknown> {
    const serviceObj = (this.ctx as unknown as Record<string, unknown>)[serviceKey];
    if (typeof serviceObj !== 'object' || serviceObj === null) {
      throw new Error(`[Bus] 目标服务 "${serviceKey}" 尚未挂载（调用方：${from}）`);
    }
    return serviceObj as Record<string, unknown>;
  }

  /**
   * 运行时对照 manifest.exports 校验跨模块调用或只读读取是否合法，未声明直接抛错。
   * @private
   * @param serviceKey 目标服务键名。
   * @param memberName 目标成员名。
   * @param expectedKind 期望访问类别（method / readonly）。
   * @param from 发起方模块名。
   * @param reason 调用理由。
   */
  private assertExportAllowed(
    serviceKey: string,
    memberName: string,
    expectedKind: ServiceExportSpec['kind'],
    from: string,
    reason: string,
  ): void {
    const manifest = this.findManifest(serviceKey, true);
    if (manifest === undefined) {
      throw new Error(`[Bus] 拒绝访问未登记服务 "${serviceKey}"（调用方：${from}）`);
    }
    const spec = manifest.exports.find((item) => item.name === memberName);
    if (spec === undefined) {
      throw new Error(`[Bus] 拒绝访问未导出成员 ${serviceKey}.${memberName}（调用方：${from}，理由：${reason}）`);
    }
    if (spec.kind !== expectedKind) {
      throw new Error(`[Bus] 成员 ${serviceKey}.${memberName} 类别为 ${spec.kind}，禁止按 ${expectedKind} 方式访问`);
    }
  }

  /**
   * 运行时对照 manifest.emits 校验事件发出是否合法且投递语义一致。
   * @private
   * @param moduleName 发出模块名称。
   * @param eventName 标准事件名。
   * @param mode 投递语义。
   */
  private assertEmitDeclared(moduleName: string, eventName: string, mode: EventDispatchMode): void {
    const manifest = this.findManifest(moduleName, false);
    if (manifest === undefined) {
      throw new Error(`[Bus] 拒绝发出事件：模块 "${moduleName}" 未登记 manifest`);
    }
    const emitSpec = manifest.emits.find((item) => item.event === eventName);
    if (emitSpec === undefined) {
      throw new Error(`[Bus] 拒绝发出未声明事件：${moduleName} 未声明 "${eventName}"`);
    }
    if (emitSpec.mode !== mode) {
      throw new Error(`[Bus] 事件语义不匹配：${eventName} 应为 ${emitSpec.mode}`);
    }
  }

  /**
   * 按服务键名或模块名查找清单（优先本地索引，回落 Resources 清单表）。
   * @private
   * @param key 服务键名或模块名。
   * @param byService 为 true 按 serviceKey 匹配，否则按 module name 匹配。
   * @returns 命中的 ModuleManifest 或 undefined。
   */
  private findManifest(key: string, byService: boolean): ModuleManifest | undefined {
    const local = [...this.manifestsByName.values()];
    if (byService) {
      const localMatch = local.find((item) => item.serviceKey === key);
      if (localMatch !== undefined) return localMatch;

      const resources = this.getResourcesService();
      if (resources === undefined) return undefined;

      const remoteList = resources.listModuleManifests();
      return remoteList.find((item) => item.serviceKey === key);
    }

    const directMatch = this.manifestsByName.get(key);
    if (directMatch !== undefined) return directMatch;

    const resources = this.getResourcesService();
    if (resources === undefined) return undefined;

    const remoteList = resources.listModuleManifests();
    return remoteList.find((item) => item.name === key);
  }

  /**
   * 向终端、测试观察回调及指定日志路径写入一行文本。
   * @private
   * @param line 已格式化的单行日志文本。
   * @param targetFile 目标落盘文件绝对路径（为空则跳过写盘）。
   */
  private emitLineToOutputs(line: string, targetFile: string): void {
    if (this.consoleLog) {
      console.log(line);
    }
    if (targetFile.length > 0) {
      fs.appendFileSync(targetFile, `${line}\n`, 'utf8');
    }
    if (this.onLog !== undefined) {
      this.onLog(line);
    }
  }

  /**
   * 确保单会话首次产生日志时，在总日志记入一条清晰指针行。
   * @private
   * @param sessionId 会话编号。
   */
  private announceSessionPointer(sessionId: string): void {
    if (this.announcedSessions.has(sessionId)) return;

    this.announcedSessions.add(sessionId);
    const pointerLine = traceFormat.格式化会话指针行(sessionId, `logs/sessions/${sessionId}.log`);
    this.emitLineToOutputs(pointerLine, this.logFilePath);
  }

  /**
   * 按两级日志路由输出总线竖线日志：有会话编号归入切片文件，全局调用归入每日总日志。
   * @private
   * @param line 已格式化的单行日志。
   * @param sessionId 关联会话编号（无会话归属传空串）。
   */
  private writeLog(line: string, sessionId: string): void {
    if (!this.enableLog) return;

    //M 有归属会话时：总日志仅打一次 [SESSION] 指针行，细节全量路由到单会话切片文件。
    if (sessionId.length > 0) {
      this.announceSessionPointer(sessionId);
      let sessionLogFile = '';
      if (this.sessionsLogDirPath.length > 0) {
        if (!this.sessionsDirReady) {
          fs.mkdirSync(this.sessionsLogDirPath, { recursive: true });
          this.sessionsDirReady = true;
        }
        sessionLogFile = this.getSessionLogPath(sessionId);
      }
      this.emitLineToOutputs(line, sessionLogFile);
      return;
    }

    this.emitLineToOutputs(line, this.logFilePath);
  }
}
