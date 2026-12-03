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
  BusOptions, CallFnParams, EmitParams, MountParams, OnParams, ReadValParams,
} from './BusTypes.ts';
import type {
  BusEventMap, BusEventName, BusServiceMap, EventDispatchMode, EventNamesByMode,
  ModuleManifest, ResourcesApi, ServiceExportSpec, ServiceFnKey, ServiceKey, ServiceMethod, ServiceValKey,
} from './Types.ts';
import * as recordUtils from './utils/RecordUtils.js';
import * as traceFormat from './utils/TraceFormat.js';
import * as traceSummary from './utils/TraceSummary.js';

export type { BusOptions, CallFnParams, EmitParams, MountParams, OnParams, ReadValParams } from './BusTypes.ts';

/** 默认数据目录名（与 Main.js 保持一致）。 */
const DEFAULT_DATA_DIR = 'jimubotsData';

/** 动态定位应用源码根目录绝对路径（零硬编码绝对路径）。 */
const APP_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 总日志与切片日志会话编号安全格式校验正则。 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/u;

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
  private readonly logDirPath: string;                                             /** 日志根目录绝对路径 */
  private readonly sessionsLogDirPath: string;                                     /** 单会话切片日志目录绝对路径 */
  private readonly manifestsByName = new Map<string, ModuleManifest>();            /** 模块名 → 清单索引 */
  private readonly announcedSessions = new Set<string>();                          /** 已在总日志登记指针的会话集合 */
  private readonly sessionStorage = new asyncHooks.AsyncLocalStorage<string>();    /** 异步透传当前会话 ID */
  private readonly silentStorage = new asyncHooks.AsyncLocalStorage<boolean>();    /** 异步透传高频轮询静默标记 */
  /** 异步透传当前事件派发语义（仅 serial 吞掉监听返回值防短路）。 */
  private readonly dispatchModeStorage = new asyncHooks.AsyncLocalStorage<EventDispatchMode>();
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

    // 委托纯辅助函数推导总日志与切片日志路径，启用写盘时预先建好 logs 根目录。
    const paths = traceFormat.解析总线日志路径({ options, defaultDataDir: DEFAULT_DATA_DIR });
    if (paths.resolvedDir.length > 0) {
      fs.mkdirSync(paths.resolvedDir, { recursive: true });
    }
    this.logDirPath = paths.resolvedDir;
    this.sessionsLogDirPath = paths.sessionsLogDirPath;
    this.logFilePath = paths.logFilePath;
  }

  /**
   * 在指定会话上下文内执行回调，使异步调用链内所有 Bus 日志自动归属对应会话切片日志文件。
   * @template T
   * @param params 包含会话编号与待执行回调的单对象参数。
   * @returns 回调返回值。
   */
  runWithSession<T>(params: { readonly sessionId: string; readonly fn: () => T }): T {
    if (!SAFE_SESSION_ID_RE.test(params.sessionId)) return params.fn();

    return this.sessionStorage.run(params.sessionId, params.fn);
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
    const location = traceFormat.抓取调用位置({ stackText: new Error().stack, rootDir: APP_DIR });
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
      const line = traceFormat.formatBusLine({
        kind: 'MOUNT',
        info: {
          module: params.manifest.name, reason: params.reason,
          location, durationMs: traceFormat.formatElapsedMs(startMs), error: errMsg,
        },
      });
      this.writeLog({ line, sessionId: '' });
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
    const location = traceFormat.抓取调用位置({ stackText: new Error().stack, rootDir: APP_DIR });
    this.assertExportAllowed({
      serviceKey: params.plugin, memberName: params.fn, expectedKind: 'method',
      from: params.from, reason: params.reason,
    });
    const serviceObj = this.getServiceObject({ serviceKey: params.plugin, from: params.from });
    const fnRef = serviceObj[params.fn];
    if (typeof fnRef !== 'function') {
      throw new Error(`[Bus] 成员 ${params.plugin}.${params.fn} 不是可执行方法`);
    }

    const activeSid = this.resolveCallSessionId({ plugin: params.plugin, args: params.args });
    const argsSummary = traceSummary.提炼入参摘要(params.args);
    const startMs = performance.now();
    const typedFn = fnRef as (...args: readonly unknown[]) => unknown;
    return recordUtils.observeExecution({
      runner: () => Reflect.apply(typedFn, serviceObj, params.args),
      onDone: (result, error) => {
        if (!this.enableLog || this.silentStorage.getStore() === true) return;

        let out = '';
        if (error === undefined) {
          out = traceSummary.提炼值摘要(result);
        }
        let targetSid = activeSid;
        if (targetSid.length === 0 && error === undefined) {
          targetSid = traceSummary.提取会话编号(result);
        }
        if (params.plugin === 'sessions' && params.fn === 'create' && error === undefined && targetSid.length > 0) {
          const entryLine = traceFormat.格式化可选入口行({ args: params.args });
          if (entryLine.length > 0 && !this.announcedSessions.has(targetSid)) {
            this.writeLog({ line: entryLine, sessionId: targetSid });
          }
        }
        const line = traceFormat.formatBusLine({
          kind: 'CALL',
          info: {
            from: params.from, plugin: params.plugin, fn: params.fn, reason: params.reason,
            location, argsSummary, outSummary: out, durationMs: traceFormat.formatElapsedMs(startMs),
            error, logDir: this.logDirPath, sessionId: targetSid, rawArgs: params.args, rawResult: result,
          },
        });
        this.writeLog({ line, sessionId: targetSid });
      },
    }) as ReturnType<ServiceMethod<P, K>>;
  }

  /**
   * 强类型跨模块读取其他服务只读属性：对照 manifest.exports 校验并输出 [READ] 竖线日志。
   * @template P, K
   * @param params 源模块、目标服务、属性名与读取理由。
   * @returns 目标服务只读属性值。
   */
  readVal<P extends ServiceKey, K extends ServiceValKey<P>>(params: ReadValParams<P, K>): BusServiceMap[P][K] {
    const location = traceFormat.抓取调用位置({ stackText: new Error().stack, rootDir: APP_DIR });
    this.assertExportAllowed({
      serviceKey: params.plugin, memberName: params.key, expectedKind: 'readonly',
      from: params.from, reason: params.reason,
    });
    const serviceObj = this.getServiceObject({ serviceKey: params.plugin, from: params.from });
    const value = serviceObj[params.key] as BusServiceMap[P][K];
    const line = traceFormat.formatBusLine({
      kind: 'READ',
      info: {
        from: params.from,
        plugin: params.plugin,
        key: params.key,
        reason: params.reason,
        location,
        valSummary: traceSummary.提炼值摘要(value),
      },
    });
    this.writeLog({ line, sessionId: this.getCurrentSessionId() });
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
    const location = traceFormat.抓取调用位置({ stackText: new Error().stack, rootDir: APP_DIR });
    this.assertEmitDeclared({ moduleName: params.from, eventName: params.event, mode: params.mode });
    let targetSid = this.getCurrentSessionId();
    if (targetSid.length === 0) {
      targetSid = traceSummary.提取会话编号(params.payload);
    }

    if (this.enableLog && this.silentStorage.getStore() !== true) {
      const payloadSummary = traceSummary.提炼事件摘要({ eventName: params.event, args: [params.payload] });
      const line = traceFormat.formatBusLine({
        kind: 'EMIT',
        info: {
          from: params.from,
          event: params.event,
          mode: params.mode,
          reason: params.reason,
          location,
          payloadSummary,
          logDir: this.logDirPath,
          sessionId: targetSid,
          rawPayload: params.payload,
        },
      });
      this.writeLog({ line, sessionId: targetSid });
    }

    if (params.mode === 'emit') {
      this.dispatchModeStorage.run('emit', () => {
        this.ctx.emit(params.event as never, params.payload as never);
      });
      return;
    }
    if (params.mode === 'serial') {
      const runSerial = () => this.ctx.serial(params.event as never, params.payload as never);
      return this.dispatchModeStorage.run('serial', runSerial);
    }

    return this.dispatchFirst({ event: params.event, payload: params.payload });
  }

  /**
   * 注册事件监听并自动同步写入 eventBindings，触发时输出缩进 [HANDLE] 日志且绝不篡改返回值。
   * @template E
   * @param params 注册模块、事件名、处理函数名、业务理由与监听回调。
   * @returns 取消监听的清理函数。
   */
  on<E extends BusEventName>(params: OnParams<E>): () => boolean {
    const location = traceFormat.抓取调用位置({ stackText: new Error().stack, rootDir: APP_DIR });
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
        return this.runWithSession({
          sessionId: sid,
          fn: () => params.handler(payload as BusEventMap[E]['payload']),
        });
      };
      // 用观察包装记录 [HANDLE] 耗时并原样透传返回值，绝不干扰 first 语义短路判断。
      const observed = recordUtils.observeExecution({
        runner: invokeHandler,
        onDone: (result, error) => {
          const ms = traceFormat.formatElapsedMs(startMs);
          const line = traceFormat.formatBusLine({
            kind: 'HANDLE',
            info: {
              module: params.module, handlerName: params.handlerName, reason: params.reason,
              location, durationMs: ms, result, error,
            },
          });
          this.writeLog({ line, sessionId: sid });
        },
      });
      // serial 派发吞掉监听返回值防 Cordis 短路；first 与 emit 原样透传。
      if (this.dispatchModeStorage.getStore() !== 'serial') return observed;
      return Promise.resolve(observed).then(() => undefined);
    });
  }

  /**
   * 以 first 语义派发事件：首个监听者返回真值即收口返回 true，否则返回 false。
   * @private
   * @param params 标准事件名称与事件载荷对象。
   * @returns 任意监听者收口返回 true，否则返回 false。
   */
  private async dispatchFirst(params: { readonly event: BusEventName; readonly payload: unknown }): Promise<boolean> {
    const runFirst = () => this.ctx.serial(params.event as never, params.payload as never);
    const result: unknown = await this.dispatchModeStorage.run('first', runFirst);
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
   * @param params 目标服务键名与方法实参列表。
   * @returns 会话编号或空串。
   */
  private resolveCallSessionId(params: { readonly plugin: ServiceKey; readonly args: readonly unknown[] }): string {
    const activeSid = this.getCurrentSessionId();
    if (activeSid.length > 0) return activeSid;

    for (const arg of params.args) {
      if (typeof arg === 'string') {
        // 仅对 sessions/sessionStore 的首参字符串按会话 ID 匹配，防文件路径误匹配。
        if (params.plugin === 'sessions' || params.plugin === 'sessionStore') {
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
   * @param params 目标服务键名与调用源模块名。
   * @returns 服务对象记录。
   */
  private getServiceObject(params: { readonly serviceKey: string; readonly from: string }): Record<string, unknown> {
    const serviceObj = (this.ctx as unknown as Record<string, unknown>)[params.serviceKey];
    if (typeof serviceObj !== 'object' || serviceObj === null) {
      throw new Error(`[Bus] 目标服务 "${params.serviceKey}" 尚未挂载（调用方：${params.from}）`);
    }
    return serviceObj as Record<string, unknown>;
  }

  /**
   * 运行时对照 manifest.exports 校验跨模块调用或只读读取是否合法，未声明直接抛错。
   * @private
   * @param params 服务键名、成员名、期望访问类别、发起模块与理由。
   */
  private assertExportAllowed(params: {
    readonly serviceKey: string;                         /** 目标服务键名 */
    readonly memberName: string;                         /** 目标成员名 */
    readonly expectedKind: ServiceExportSpec['kind'];    /** 期望访问类别 */
    readonly from: string;                               /** 发起调用的源模块 */
    readonly reason: string;                             /** 业务调用理由 */
  }): void {
    const manifest = this.findManifest({ key: params.serviceKey, byService: true });
    if (manifest === undefined) {
      throw new Error(`[Bus] 拒绝访问未登记服务 "${params.serviceKey}"（调用方：${params.from}）`);
    }
    const spec = manifest.exports.find((item) => item.name === params.memberName);
    if (spec === undefined) {
      const target = `${params.serviceKey}.${params.memberName}`;
      throw new Error(`[Bus] 拒绝访问未导出成员 ${target}（调用方：${params.from}，理由：${params.reason}）`);
    }
    if (spec.kind !== params.expectedKind) {
      const target = `${params.serviceKey}.${params.memberName}`;
      throw new Error(`[Bus] 成员 ${target} 类别为 ${spec.kind}，禁止按 ${params.expectedKind} 方式访问`);
    }
  }

  /**
   * 运行时对照 manifest.emits 校验事件发出是否合法且投递语义一致。
   * @private
   * @param params 发出模块名称、标准事件名与投递语义。
   */
  private assertEmitDeclared(params: {
    readonly moduleName: string;         /** 发出事件的模块名称 */
    readonly eventName: string;          /** 标准事件名称 */
    readonly mode: EventDispatchMode;    /** 事件投递语义 */
  }): void {
    const manifest = this.findManifest({ key: params.moduleName, byService: false });
    if (manifest === undefined) {
      throw new Error(`[Bus] 拒绝发出事件：模块 "${params.moduleName}" 未登记 manifest`);
    }
    const emitSpec = manifest.emits.find((item) => item.event === params.eventName);
    if (emitSpec === undefined) {
      throw new Error(`[Bus] 拒绝发出未声明事件：${params.moduleName} 未声明 "${params.eventName}"`);
    }
    if (emitSpec.mode !== params.mode) {
      throw new Error(`[Bus] 事件语义不匹配：${params.eventName} 应为 ${emitSpec.mode}`);
    }
  }

  /**
   * 按服务键名或模块名查找清单（优先本地索引，回落 Resources 清单表）。
   * @private
   * @param params 查找键名与匹配维度开关。
   * @returns 命中的 ModuleManifest 或 undefined。
   */
  private findManifest(params: { readonly key: string; readonly byService: boolean }): ModuleManifest | undefined {
    const local = [...this.manifestsByName.values()];
    if (params.byService) {
      const localMatch = local.find((item) => item.serviceKey === params.key);
      if (localMatch !== undefined) return localMatch;

      const resources = this.getResourcesService();
      if (resources === undefined) return undefined;
      return resources.listModuleManifests().find((item) => item.serviceKey === params.key);
    }

    const directMatch = this.manifestsByName.get(params.key);
    if (directMatch !== undefined) return directMatch;

    const resources = this.getResourcesService();
    if (resources === undefined) return undefined;
    return resources.listModuleManifests().find((item) => item.name === params.key);
  }

  /**
   * 向终端、测试观察回调及指定日志路径写入一行文本。
   * @private
   * @param params 已格式化的单行日志与目标落盘文件绝对路径。
   */
  private emitLineToOutputs(params: { readonly line: string; readonly targetFile: string }): void {
    if (this.consoleLog) {
      console.log(params.line);
    }
    if (params.targetFile.length > 0) {
      fs.appendFileSync(params.targetFile, `${params.line}\n`, 'utf8');
    }
    if (this.onLog !== undefined) {
      this.onLog(params.line);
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
    const pointerLine = traceFormat.格式化会话指针行({
      sessionId,
      relativeLogPath: `logs/sessions/${sessionId}.log`,
    });
    this.emitLineToOutputs({ line: pointerLine, targetFile: this.logFilePath });
  }

  /**
   * 在静默日志上下文内执行回调（供前端高频只读轮询跳过总线日志输出）。
   * @template T
   * @param fn 待执行的同步或异步回调。
   * @returns 回调返回值。
   */
  runSilent<T>(fn: () => T): T { return this.silentStorage.run(true, fn); }

  /**
   * 输出渠道 HTTP 入口竖线记录（归属会话时写入切片日志，否则写入总日志）。
   * @param params 包含 HTTP 信息字典与可选关联会话编号。
   */
  logHttp(params: { readonly info: Record<string, unknown>; readonly sessionId?: string }): void {
    const location = traceFormat.抓取调用位置({ stackText: new Error().stack, rootDir: APP_DIR });
    let targetSid = '';
    if (params.sessionId !== undefined && SAFE_SESSION_ID_RE.test(params.sessionId)) {
      targetSid = params.sessionId;
    }
    if (targetSid.length === 0) {
      targetSid = this.getCurrentSessionId();
    }
    this.writeLog({
      line: traceFormat.formatBusLine({ kind: 'HTTP', info: { ...params.info, location } }),
      sessionId: targetSid,
    });
  }

  /**
   * 按两级日志路由输出总线竖线日志：有会话编号归入切片文件，全局调用归入每日总日志。
   * @private
   * @param params 单行日志文本与关联会话编号。
   */
  private writeLog(params: { readonly line: string; readonly sessionId: string }): void {
    if (!this.enableLog || this.silentStorage.getStore() === true) return;

    // 有归属会话时：总日志仅打一次 [SESSION] 指针行，细节全量路由到单会话切片文件。
    if (params.sessionId.length > 0) {
      this.announceSessionPointer(params.sessionId);
      let sessionLogFile = '';
      if (this.sessionsLogDirPath.length > 0) {
        if (!this.sessionsDirReady) {
          fs.mkdirSync(this.sessionsLogDirPath, { recursive: true });
          this.sessionsDirReady = true;
        }
        sessionLogFile = this.getSessionLogPath(params.sessionId);
      }
      this.emitLineToOutputs({ line: params.line, targetFile: sessionLogFile });
      return;
    }

    this.emitLineToOutputs({ line: params.line, targetFile: this.logFilePath });
  }
}
