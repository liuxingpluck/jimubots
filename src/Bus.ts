/**
 * 积木 AI TypeScript 强类型总线显式门面（零 Proxy、零运行时 AST、零 Error.stack、零业务耦合）：
 * 1. 核心职责：统一封装 Mount / CallFn / ReadVal / Emit / On 五大跨插件原语，基于 O(1) 清单索引强制校验边界；
 * 2. 命名规范（Go 风格区分公开与私有）：外部高频公开方法全部首字母大写（PascalCase），内部私有方法全部首字母小写；
 * 3. 静态定位：源码行号及预计算定宽列完全由 srcTools/Gen_Ast_CallMap.ts 预生成的 StaticCallMap O(1) 查表给出；
 * 4. 通用追踪：异步作用域 / N 层 Span 树 / 分片日志落盘委托 src/trace/Tracer.ts 统一门面。
 */
import type * as cordis from 'cordis';
import * as tracer from './trace/Tracer.ts';
import type * as busTypes from './types/BusTypes.ts';
import type {
  BusEventMap,
  BusEventName,
  BusServiceMap,
  EventDispatchMode,
  EventNamesByMode,
  ModuleManifest,
  ResourcesApi,
  ServiceExportSpec,
  ServiceFnKey,
  ServiceKey,
  ServiceMethod,
  ServiceValKey,
} from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.js';

export type * from './types/BusTypes.ts';

/** 已装配就绪的应用运行时句柄。 */
export interface JimuApp {
  readonly ctx: cordis.Context;    /** Cordis 4 插件运行时容器 */
  readonly bus: Bus;               /** 总线强类型显式门面实例 */
  close(): Promise<void>;          /** 优雅释放所有插件与事件监听 */
}

/**
 * 总线显式门面类：收口全部跨插件调用、只读读取、插件挂载与事件派发/监听。
 * 命名约定：所有外部可调用方法首字母大写（如 Mount / CallFn / ReadVal / Emit / On），所有内部私有辅助方法首字母小写。
 * 调用方：由 src/Main.js 的 createApp 实例化并传入全部骨架与业务插件使用。
 */
export class Bus {
  readonly logDirPath: string;                                                   /** 日志根目录绝对路径（禁用为空串） */
  readonly logFilePath: string;                                                  /** 当日总日志绝对路径（禁用为空串） */
  private readonly ctx: cordis.Context;                                          /** 底层 Cordis 4 容器 */
  private readonly tracer: tracer.Tracer;                                        /** 追踪与切片日志控制器 */
  private readonly manifestsByName = new Map<string, ModuleManifest>();          /** 插件名 → 清单 O(1) 索引 */
  private readonly manifestsByServiceKey = new Map<string, ModuleManifest>();    /** 服务键名 → 清单 O(1) 索引 */

  /**
   * 构造总线显式门面并按需初始化日志根目录与当日总日志路径。
   * 调用方：由 src/Main.js 的 createApp 及 srcChecks/Check_App.ts 探针实例化。
   * @param ctx Cordis 4 运行时容器。
   * @param options 日志路径、控制台开关与测试回调配置。
   */
  constructor(ctx: cordis.Context, options: busTypes.BusOptions = {}) {
    this.ctx = ctx;                                                              // 持有底层 Cordis 4 插件容器引用
    this.tracer = new tracer.Tracer(options);                                    // 初始化追踪与分片日志控制器
    this.logDirPath = this.tracer.logDirPath;                                    // 对外暴露归一化后的日志根目录
    this.logFilePath = this.tracer.logFilePath;                                  // 对外暴露当日总日志落盘文件路径
  }

  /**
   * 【外部公开】将插件能力清单登记到 Bus 内部 O(1) 索引（按插件名与可选服务键名建立双表直查）。
   * 调用方：由本类 Mount 方法及 src/Main.js（登记 APP_MANIFEST）调用。
   * @param manifest 待登记的插件能力清单。
   */
  RegisterManifest(manifest: ModuleManifest): void {
    // 1. 按插件名登记（用于 Emit 时 O(1) 校验该插件是否有权发出某个事件）。
    this.manifestsByName.set(manifest.name, manifest);
    // 2. 若插件对外暴露服务键名，同步按 serviceKey 登记（用于 CallFn / ReadVal O(1) 白名单校验）。
    if (manifest.serviceKey !== undefined && manifest.serviceKey.length > 0) {
      this.manifestsByServiceKey.set(manifest.serviceKey, manifest);
    }
  }

  /**
   * 【外部公开】登记或注销外部通用追踪接管器（例如由 Sessions 挂载单会话切片日志接管器）。
   * @param sink 追踪接管器实例（传 undefined 注销）。
   */
  SetTraceSink(sink: busTypes.BusTraceSink | undefined): void {
    this.tracer.SetSink(sink);
  }

  /**
   * 【外部公开】在指定通用异步作用域内执行回调，使异步调用链内的总线日志自动携带该作用域标识。
   * @template T
   * @param params 包含通用作用域标识与待执行回调的单对象参数。
   * @returns 回调返回值。
   */
  RunWithScope<T>(params: busTypes.BusScopeRunParams<T>): T {
    return this.tracer.RunWithScope(params);
  }

  /**
   * 【外部公开】在会话入口根调用树上下文（depth = 0）内执行回调，为整条请求链路种下调用树根节点。
   * @template T
   * @param params 包含入口业务元信息与待执行回调的单对象参数。
   * @returns 回调返回值。
   */
  RunTraceEntry<T>(params: busTypes.BusTraceEntryRunParams<T>): T {
    return this.tracer.RunTraceEntry(params);
  }

  /**
   * 【外部公开】输出自定义格式化竖线日志行（如 HTTP 入口行或外置扩展轨迹行）。
   * @param params 已格式化的竖线日志文本与可选归属作用域标识。
   */
  EmitCustomLine(params: busTypes.BusCustomLineParams): void {
    this.tracer.EmitCustomLine(params);
  }

  /**
   * 【外部公开】向终端、测试观察回调及指定目标文件直写一行已格式化日志。
   * @param params 已格式化的单行日志与目标落盘文件绝对路径。
   */
  WriteDirectLine(params: busTypes.BusDirectLineParams): void {
    this.tracer.WriteDirectLine(params);
  }

  /**
   * 【外部公开】在静默日志上下文内执行回调（供前端高频只读轮询跳过总线日志输出）。
   * @template T
   * @param fn 待执行的同步或异步回调。
   * @returns 回调返回值。
   */
  RunSilent<T>(fn: () => T): T {
    return this.tracer.RunSilent(fn);
  }

  /**
   * 【外部公开】挂载 Cordis 插件（合三为一：预登记清单 + ctx.plugin 实例化 + 记入 Resources 台账与 [MOUNT] 日志）。
   * 若插件构造或启动期抛错，自动把预登记进两张 Map 的半成品清单精确回滚，防止留下脏白名单。
   * @template TConfig
   * @param params 插件构造函数、配置、自声明清单与挂载理由。
   * @returns 插件挂载与状态登记完成承诺。
   */
  async Mount<TConfig = undefined>(params: busTypes.MountParams<TConfig>): Promise<void> {
    // ── 步骤 1：通过 AST 静态映射表定位挂载调用源码行号及预计算定宽列 ──
    const callSite = tracer.ResolveCallSite({
      kind: 'MOUNT', from: params.manifest.name, target: params.manifest.name, reason: params.reason,
    });
    const startMs = performance.now();                                           // 记录挂载起始毫秒时间戳（供计算耗时）

    // ── 步骤 2：拍下挂载前的索引快照，便于失败时只回滚「本次新增」条目而不误删已有登记 ──
    const hadNameManifest = this.manifestsByName.has(params.manifest.name);      // 挂载前按插件名是否已存在登记
    const serviceKey = params.manifest.serviceKey;                               // 可选服务键名（非 Service 插件为空）
    const hadServiceManifest = serviceKey !== undefined && this.manifestsByServiceKey.has(serviceKey);

    /**
     * 挂载结束统一收尾闭包（成功与失败分支共用）：将挂载结果写入 Resources 台账并输出 [MOUNT] 日志。
     * 注：原单次调用的 BusValidate.recordMountOutcome 已按「单调用内联」原则直接内联于此，免除跨文件跳转。
     * @param errMsg 挂载失败时的错误文本（成功时省略）。
     */
    const finishMount = (errMsg?: string): void => {
      const resources = this.getResourcesService();                              // 尝试取已在线的 Resources 台账服务
      if (resources !== undefined) {
        // 仅在挂载成功时才把完整 manifest 写入台账，避免故障插件混入在线清单列表。
        if (errMsg === undefined) {
          resources.recordModuleManifest(params.manifest);
        }
        let state: 'ok' | 'failed' = 'ok';                                       // 插件最终挂载状态（成功为 ok）
        let errorText = '';                                                      // 失败时的精简错误摘要
        if (errMsg !== undefined) {
          state = 'failed';
          errorText = errMsg;
        }
        resources.recordPluginStatus({ name: params.manifest.name, state, error: errorText });
      }
      // 输出 [MOUNT] 竖线耗时日志（含静态源码位置与可选失败摘要）。
      this.tracer.RecordMount({
        moduleName: params.manifest.name,
        reason: params.reason,
        location: callSite.loc,
        cols: callSite.cols,
        startMs,
        error: errMsg,
      });
    };

    // ── 步骤 3：必须在 ctx.plugin() 之前预登记清单（因插件构造函数内部可能立刻通过 Bus 调其他插件或发事件）──
    this.RegisterManifest(params.manifest);

    // ── 步骤 4：交由 Cordis 容器实例化插件；若中途抛错则按步骤 2 快照精确回滚索引并登记 failed 状态 ──
    try {
      await this.ctx.plugin(params.plugin as cordis.Plugin<unknown>, params.config);
      finishMount();                                                             // 挂载成功：登记 ok 状态与耗时日志
    } catch (mountError: unknown) {
      // 仅删除本次预登记的新条目，保留原本已存在的清单，防止异常留下脏数据。
      if (!hadNameManifest) this.manifestsByName.delete(params.manifest.name);
      if (serviceKey !== undefined && !hadServiceManifest) this.manifestsByServiceKey.delete(serviceKey);
      finishMount(recordUtils.getErrorMessage(mountError));                      // 挂载失败：登记 failed 状态并记日志
      throw mountError;                                                          // 原样向上抛出让启动总装感知失败
    }
  }

  /**
   * 【外部公开】强类型跨插件调用其他服务导出方法：O(1) 白名单校验 + 可选静默直跑 + N 层 Span 耗时追踪。
   * @template P, K
   * @param params 源插件、目标服务、方法名、实参元组与调用理由。
   * @returns 目标服务方法的真实返回值。
   */
  CallFn<P extends ServiceKey, K extends ServiceFnKey<P>>(
    params: busTypes.CallFnParams<P, K>,
  ): ReturnType<ServiceMethod<P, K>> {
    // ── 步骤 1：O(1) 校验目标服务与方法是否已在 manifest.exports 白名单以 method 类别声明 ──
    this.checkExportAllowed({
      serviceKey: params.plugin,
      memberName: params.fn,
      expectedKind: 'method',
      from: params.from,
      reason: params.reason,
    });

    // ── 步骤 2：从 Cordis 容器取出目标服务实例并确认目标成员确为可执行函数 ──
    const serviceObj = this.getServiceObject({ serviceKey: params.plugin, from: params.from });
    const fnRef = serviceObj[params.fn];
    if (typeof fnRef !== 'function') {
      throw new Error(`[Bus] 成员 ${params.plugin}.${params.fn} 不是可执行方法`);
    }
    const typedFn = fnRef as (...args: readonly unknown[]) => unknown;

    // ── 步骤 3：静默快路径（如前端高频轮询）零查表、零摘要、零日志原速直跑 ──
    if (!this.tracer.IsActive()) {
      return Reflect.apply(typedFn, serviceObj, params.args) as ReturnType<ServiceMethod<P, K>>;
    }

    // ── 步骤 4：活跃追踪模式——静态 AST 定位源码行号、提炼入参摘要并分配子 Span 树节点 ──
    const callSite = tracer.ResolveCallSite({
      kind: 'CALL', from: params.from, target: `${params.plugin}.${params.fn}`, reason: params.reason,
    });
    const activeScope = this.tracer.ResolveScope({
      kind: 'CALL', plugin: params.plugin, member: params.fn, args: params.args,
    });
    // 单次调用内联：将实参列表提炼为逗号分隔的单行脱敏摘要。
    const argsSummary = params.args.map((item) => tracer.SummarizeValue(item)).join(', ');
    const startMs = performance.now();                                           // 方法调用起始毫秒时间戳
    const parentSpan = this.tracer.ReadCurrentSpan();                            // 读取父级 Span 用于挂接调用树
    const callSpanId = this.tracer.AllocateSpanId();                             // 分配本次调用唯一 Span ID
    const callDepth = parentSpan.parentDepth + 1;                                // 调用树深度加一
    const callTime = tracer.FormatClockMs();                                     // 记录本地时钟（HH:mm:ss.SSS）

    // ── 步骤 5：在子 Span 上下文中执行真实方法，无论同步返回还是 Promise 均在结束时统一记录 [CALL] 日志 ──
    return recordUtils.observeExecution({
      runner: () =>
        this.tracer.RunInSpan({
          depth: callDepth,
          spanId: callSpanId,
          rootEntry: parentSpan.rootEntry,
          fn: () => Reflect.apply(typedFn, serviceObj, params.args),
        }),
      onDone: (result, error) => {
        this.tracer.RecordCall({
          from: params.from, plugin: params.plugin, fn: params.fn, reason: params.reason,
          location: callSite.loc, cols: callSite.cols, args: params.args, argsSummary, activeScope,
          startMs, callSpanId, parentSpanId: parentSpan.parentSpanId, callDepth, callTime,
          rootEntry: parentSpan.rootEntry, result, error,
        });
      },
    }) as ReturnType<ServiceMethod<P, K>>;
  }

  /**
   * 【外部公开】强类型跨插件读取其他服务只读属性：O(1) 对照 manifest.exports 校验并输出 [READ] 竖线日志。
   * @template P, K
   * @param params 源插件、目标服务、属性名与读取理由。
   * @returns 目标服务只读属性值。
   */
  ReadVal<P extends ServiceKey, K extends ServiceValKey<P>>(params: busTypes.ReadValParams<P, K>): BusServiceMap[P][K] {
    // ── 步骤 1：O(1) 校验该属性是否在白名单中以 readonly 类别声明（防误把方法当属性读或偷读私有字段）──
    this.checkExportAllowed({
      serviceKey: params.plugin,
      memberName: params.key,
      expectedKind: 'readonly',
      from: params.from,
      reason: params.reason,
    });

    // ── 步骤 2：读取目标服务只读字段；若当前处于静默域则直接返回零开销 ──
    const serviceObj = this.getServiceObject({ serviceKey: params.plugin, from: params.from });
    const value = serviceObj[params.key] as BusServiceMap[P][K];
    if (!this.tracer.IsActive()) return value;

    // ── 步骤 3：静态查表定位源码行号及预计算定宽列并输出 [READ] 追踪日志 ──
    const callSite = tracer.ResolveCallSite({
      kind: 'READ', from: params.from, target: `${params.plugin}.${params.key}`, reason: params.reason,
    });
    this.tracer.RecordRead({
      from: params.from, plugin: params.plugin, key: params.key, reason: params.reason,
      location: callSite.loc, cols: callSite.cols, value,
    });
    return value;
  }

  /**
   * 【外部公开】广播纯通知事件（emit 语义，同步触发且无返回值）。
   * @param params 广播事件参数包（from / event / mode / payload / reason）。
   */
  Emit<E extends EventNamesByMode<'emit'>>(params: busTypes.EmitParams<E, 'emit'>): void;

  /**
   * 【外部公开】串行派发关口事件（serial 语义，按序等待全部监听者处理完成）。
   * @param params 串行事件参数包（from / event / mode / payload / reason）。
   * @returns 全部监听者顺序执行完成承诺。
   */
  Emit<E extends EventNamesByMode<'serial'>>(params: busTypes.EmitParams<E, 'serial'>): Promise<void>;

  /**
   * 【外部公开】首响应收口派发事件（first 语义，首个监听者返回 true 立即短路停止）。
   * @param params 首响应事件参数包（from / event / mode / payload / reason）。
   * @returns 任意监听者收口返回 true，全部跳过则返回 false。
   */
  Emit<E extends EventNamesByMode<'first'>>(params: busTypes.EmitParams<E, 'first'>): Promise<boolean>;

  /**
   * 【外部公开】统一收口 emit / serial / first 三种事件派发：内联白名单校验 + [EMIT] 追踪 + 按语义投递。
   * @param params 事件发出者、事件名、投递模式、载荷与业务理由。
   * @returns emit 无返回；serial 返回 Promise<void>；first 返回 Promise<boolean>。
   */
  Emit(params: busTypes.EmitParams<BusEventName, EventDispatchMode>): void | Promise<void> | Promise<boolean> {
    // ── 步骤 1：内联 O(1) 校验发出方清单是否已声明该事件及对应投递语义（原单调用函数直接内联）──
    const emitterManifest = this.manifestsByName.get(params.from);               // O(1) 定位发出插件清单
    if (emitterManifest === undefined) {
      throw new Error(`[Bus] 拒绝发出事件：插件 "${params.from}" 未登记 manifest`);
    }
    const emitSpec = emitterManifest.emits.find((item) => item.event === params.event);
    if (emitSpec === undefined) {
      throw new Error(`[Bus] 拒绝发出未声明事件：${params.from} 未声明 "${params.event}"`);
    }
    if (emitSpec.mode !== params.mode) {
      throw new Error(`[Bus] 事件语义不匹配：${params.event} 应为 ${emitSpec.mode}`);
    }

    // ── 步骤 2：若追踪开启，静态定位源码行号并写出 [EMIT] 日志行作为下游 [HANDLE] 的父级 Span ──
    const shouldTrace = this.tracer.IsActive();                                  // 当前是否需要记录追踪树
    const parentSpan = this.tracer.ReadCurrentSpan();                            // 读取父级 Span 节点
    const emitSpanId = this.tracer.AllocateSpanId();                             // 分配本次事件派发 Span ID
    const emitDepth = parentSpan.parentDepth + 1;                                // 事件节点深度
    const emitTime = tracer.FormatClockMs();                                     // 事件派发本地时钟
    if (shouldTrace) {
      const callSite = tracer.ResolveCallSite({
        kind: 'EMIT', from: params.from, target: params.event, reason: params.reason,
      });
      this.tracer.RecordEmit({
        from: params.from, event: params.event, mode: params.mode, payload: params.payload,
        reason: params.reason, location: callSite.loc, cols: callSite.cols,
        emitSpanId, parentSpanId: parentSpan.parentSpanId,
        emitDepth, emitTime, rootEntry: parentSpan.rootEntry,
      });
    }

    /**
     * 在当前 EMIT 节点的 span 上下文中执行事件监听器派发（静默模式原速直跑）。
     * @param fn 实际派发回调。
     * @returns 派发回调返回值。
     */
    const runUnderEmitSpan = <T>(fn: () => T): T => {
      if (!shouldTrace) return fn();

      return this.tracer.RunInSpan({
        depth: emitDepth, spanId: emitSpanId, rootEntry: parentSpan.rootEntry, fn,
      });
    };

    // ── 步骤 3：按 emit / serial / first 三种语义分别投递给底层 Cordis 监听链 ──
    if (params.mode === 'emit') {
      runUnderEmitSpan(() => {
        this.tracer.RunWithDispatchMode({
          mode: 'emit',
          fn: () => {
            this.ctx.emit(params.event as never, params.payload as never);
          },
        });
      });
      return;
    }
    if (params.mode === 'serial') {
      const runSerial = () => this.ctx.serial(params.event as never, params.payload as never);
      return runUnderEmitSpan(() => this.tracer.RunWithDispatchMode({ mode: 'serial', fn: runSerial }));
    }

    // first 模式：首个监听者返回真值即短路收口。
    return runUnderEmitSpan(() => this.dispatchFirst({ event: params.event, payload: params.payload }));
  }

  /**
   * 【外部公开】注册事件监听并自动写入 Resources 事件台账；触发时输出缩进 [HANDLE] 日志并防止 serial 误短路。
   * @template E
   * @param params 注册插件、事件名、处理函数名、业务理由与监听回调。
   * @returns 取消监听的清理函数。
   */
  On<E extends BusEventName>(params: busTypes.OnParams<E>): () => boolean {
    // ── 步骤 1：在注册期静态查表锁定监听注册源码位置，并向 Resources 登记事件绑定台账 ──
    const callSite = tracer.ResolveCallSite({
      kind: 'ON', from: params.module, target: `${params.event}#${params.handlerName}`, reason: params.reason,
    });
    const resources = this.getResourcesService();
    if (resources !== undefined) {
      resources.recordEventBinding({
        event: params.event,
        module: params.module,
        handler: params.handlerName,
      });
    }

    // ── 步骤 2：包装底层 Cordis 监听回调——追踪 Span 耗时，并在 serial 模式下吞掉返回值防提前截断 ──
    return this.ctx.on(params.event as never, (payload: unknown) => {
      /**
       * 直接调用业务事件监听回调并原样返回其结果。
       * @returns 原监听函数返回值。
       */
      const invokeDirect = (): BusEventMap[E]['result'] => {
        return params.handler(payload as BusEventMap[E]['payload']);
      };

      // 静默模式下跳过 Span 与日志，但仍必须遵守 serial 防误短路约束。
      if (!this.tracer.IsActive()) {
        const directResult = invokeDirect();
        if (this.tracer.GetDispatchMode() !== 'serial') return directResult;

        // Cordis ctx.serial 遇到非 undefined 返回值会提前中止后续监听者，因此串行关口必须归一化为 undefined。
        return Promise.resolve(directResult).then(() => undefined);
      }

      const scopeId = this.tracer.ResolveScope({ kind: 'HANDLE', payload });    // 推导当前事件归属会话作用域
      const startMs = performance.now();                                        // 记录监听函数开始执行时间
      const parentSpan = this.tracer.ReadCurrentSpan();                         // 挂接到上游 EMIT 父节点下
      const handleSpanId = this.tracer.AllocateSpanId();                        // 分配本次响应唯一 Span ID
      const handleDepth = parentSpan.parentDepth + 1;                           // 响应节点深度
      const handleTime = tracer.FormatClockMs();                                // 响应触发时钟

      /**
       * 在通用异步作用域与当前 HANDLE 子 span 内执行真实监听回调。
       * @returns 原监听函数返回值。
       */
      const invokeHandler = (): BusEventMap[E]['result'] => {
        return this.tracer.RunInSpan({
          depth: handleDepth,
          spanId: handleSpanId,
          rootEntry: parentSpan.rootEntry,
          fn: () => this.RunWithScope({ scopeId, fn: invokeDirect }),
        });
      };

      const observed = recordUtils.observeExecution({
        runner: invokeHandler,
        onDone: (result, error) => {
          this.tracer.RecordHandle({
            module: params.module, handlerName: params.handlerName, event: params.event,
            reason: params.reason, location: callSite.loc, cols: callSite.cols,
            scopeId, payload, startMs, handleSpanId,
            parentSpanId: parentSpan.parentSpanId, handleDepth, handleTime,
            rootEntry: parentSpan.rootEntry, result, error,
          });
        },
      });
      if (this.tracer.GetDispatchMode() !== 'serial') return observed;

      // 串行关口执行完毕后强制归一化返回 undefined，确保队列中排在后面的所有监听者全部执行完。
      return Promise.resolve(observed).then(() => undefined);
    });
  }

  /**
   * 【内部私有】运行时对照 manifest.exports 执行 O(1) 跨插件导出校验（由 CallFn 与 ReadVal 共用）。
   * @private
   * @param input 目标服务键名、成员名、期望类别、源插件与业务理由。
   */
  private checkExportAllowed(input: {
    readonly serviceKey: string;                         /** 目标服务键名 */
    readonly memberName: string;                         /** 待访问成员名称 */
    readonly expectedKind: ServiceExportSpec['kind'];    /** 期望导出类别（method / readonly） */
    readonly from: string;                               /** 发起调用的源插件名 */
    readonly reason: string;                             /** 本次跨插件访问业务理由 */
  }): void {
    // 1. O(1) 定位目标服务的 ModuleManifest（未登记直接阻断）。
    const manifest = this.manifestsByServiceKey.get(input.serviceKey);
    if (manifest === undefined) {
      throw new Error(`[Bus] 拒绝访问未登记服务 "${input.serviceKey}"（调用方：${input.from}）`);
    }
    // 2. 核对成员是否存在于白名单以及类别（method / readonly）是否匹配。
    const spec = manifest.exports.find((item) => item.name === input.memberName);
    if (spec === undefined) {
      const target = `${input.serviceKey}.${input.memberName}`;
      throw new Error(`[Bus] 拒绝访问未导出成员 ${target}（调用方：${input.from}，理由：${input.reason}）`);
    }
    if (spec.kind !== input.expectedKind) {
      const target = `${input.serviceKey}.${input.memberName}`;
      throw new Error(`[Bus] 成员 ${target} 类别为 ${spec.kind}，禁止按 ${input.expectedKind} 方式访问`);
    }
  }

  /**
   * 【内部私有】以 first 语义派发事件：首个监听者返回真值即收口返回 true，否则返回 false。
   * @private
   * @param params 标准事件名称与事件载荷对象。
   * @returns 任意监听者收口返回 true，否则返回 false。
   */
  private async dispatchFirst(params: { readonly event: BusEventName; readonly payload: unknown }): Promise<boolean> {
    const runFirst = () => this.ctx.serial(params.event as never, params.payload as never);
    const result: unknown = await this.tracer.RunWithDispatchMode({ mode: 'first', fn: runFirst });
    return result !== undefined && result !== false;
  }

  /**
   * 【内部私有】尝试获取已挂载的 Resources 服务实例（仅用于 Mount 状态台账与 On 绑定登记）。
   * @private
   * @returns Resources 服务实例或 undefined。
   */
  private getResourcesService(): ResourcesApi | undefined {
    const candidate = (this.ctx as unknown as Record<string, unknown>).resources;
    if (typeof candidate === 'object' && candidate !== null) return candidate as ResourcesApi;

    return undefined;
  }

  /**
   * 【内部私有】读取并校验目标服务实例已挂载到 Cordis 上下文。
   * @private
   * @param params 目标服务键名与调用源插件名。
   * @returns 服务对象记录。
   */
  private getServiceObject(params: { readonly serviceKey: string; readonly from: string }): Record<string, unknown> {
    const serviceObj = (this.ctx as unknown as Record<string, unknown>)[params.serviceKey];
    if (typeof serviceObj !== 'object' || serviceObj === null) {
      throw new Error(`[Bus] 目标服务 "${params.serviceKey}" 尚未挂载（调用方：${params.from}）`);
    }
    return serviceObj as Record<string, unknown>;
  }
}
