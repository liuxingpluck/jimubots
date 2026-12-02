/**
 * src8 模块契约与运行时边界防火墙：
 * 1. 基于 manifest.exports 拦截一切未声明服务成员的外部访问（模块内部 this 互调零损耗）；
 * 2. 统一登记模块自声明清单与事件监听绑定（消除手工双份登记）；
 * 3. 提供异步 first 派发器（首个监听者有效收口后立即停止，不再调用后续监听者）。
 */
import * as cordis from 'cordis';
import type { EventBinding, ModuleManifest, ServiceExportSpec } from './Types.ts';

/** 供契约登记函数复用的最小资源服务写入视图。 */
export interface ManifestRegistryTarget {
  recordModuleManifest(manifest: ModuleManifest): boolean;  /** 登记模块自声明清单（首次登记返回 true） */
  recordEventBinding(binding: EventBinding): void;          /** 登记单条事件监听绑定记录 */
}

/** 运行时边界拦截报错前缀（供静态与运行时测试统一断言）。 */
export const BOUNDARY_ERROR_PREFIX = '[src8 边界拦截]';

/**
 * 依据模块 manifest.exports 构建服务成员白名单索引表。
 * @param manifest 模块自声明能力清单。
 * @returns 成员名 → 对外导出声明项映射表。
 */
function buildExportMap(manifest: ModuleManifest): Map<string, ServiceExportSpec> {
  const exportMap = new Map<string, ServiceExportSpec>();  //M 对外暴露成员白名单索引
  for (const spec of manifest.exports) {
    exportMap.set(spec.name, spec);
  }
  return exportMap;
}

/**
 * 从 Cordis 追踪代理的 receiver 上提取调用方上下文（若不可用则回落为服务自身上下文）。
 * @param receiver Proxy get 捕获器收到的接收者对象。
 * @param boundaryProxy 当前边界代理实例本身（避免自递归读取）。
 * @param fallbackCtx 服务定义时绑定的默认上下文。
 * @returns 用于绑定方法 this.ctx 的有效 Cordis 上下文。
 */
function resolveCallerContext(
  receiver: unknown,
  boundaryProxy: object,
  fallbackCtx: cordis.Context,
): cordis.Context {
  //G 若接收者不是对象或是代理本身，直接回落到服务自身上下文避免递归。
  if (typeof receiver !== 'object' || receiver === null || receiver === boundaryProxy) {
    return fallbackCtx;
  }
  //M 若调用方代理携带独立 Cordis Context，则沿用其上下文以保留 ctx.effect 归属。
  const candidate: unknown = Reflect.get(receiver, 'ctx');
  if (cordis.Context.is(candidate)) return candidate;

  return fallbackCtx;
}

/**
 * 为 Cordis Service 实例构建运行时边界防火墙代理：
 * 外部通过 ctx.<serviceKey> 仅允许访问 manifest.exports 白名单成员，模块内部 this 调用仍直达真实实例。
 * @param service 已构造完成的 Cordis Service 真实实例。
 * @param manifest 该服务类自声明的 ModuleManifest。
 * @returns 带有白名单访问拦截的边界代理对象。
 */
export function createServiceBoundaryProxy<T extends cordis.Service>(
  service: T,
  manifest: ModuleManifest,
): T {
  const exportMap = buildExportMap(manifest);  //M 外部可访问成员白名单
  const nullTarget: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const serviceCtx = Reflect.get(service, 'ctx', service) as cordis.Context;

  //M 使用无原型空对象作为 Proxy 目标，确保 Cordis createTraceable 无法经原型链绕过白名单检查。
  const boundaryProxy = new Proxy(nullTarget, {
    /**
     * 声明代理无原型链，防止外部通过 getPrototypeOf 逃逸访问未声明原型方法。
     * @returns 固定返回 null。
     */
    getPrototypeOf(): null {
      return null;
    },

    /**
     * 仅向 Cordis 内部暴露 tracker 符号与 ctx 描述符，其余字符串成员一律交由 get 捕获器校验。
     * @param _target 无原型占位目标对象。
     * @param prop 待查询的属性键或 Symbol。
     * @returns 放行成员的属性描述符，其余返回 undefined。
     */
    getOwnPropertyDescriptor(
      _target: Record<string, unknown>,
      prop: string | symbol,
    ): PropertyDescriptor | undefined {
      //M 放行 Cordis 追踪器内部符号，保障框架上下文代理机制正常运作。
      if (prop === cordis.Service.tracker) {
        return {
          value: Reflect.get(service, cordis.Service.tracker, service),  /** Cordis 追踪器配置对象 */
          writable: false,                                               /** 禁止外部改写追踪器 */
          enumerable: false,                                             /** 隐藏内部追踪符号 */
          configurable: true,                                            /** 满足 Proxy 不变量要求 */
        };
      }
      //M 放行服务只读 ctx 描述符，供 Cordis 内部识别服务归属上下文。
      if (prop === 'ctx') {
        return { value: serviceCtx, writable: false, enumerable: false, configurable: true };
      }
      return undefined;
    },

    /**
     * 拦截外部属性读取：仅放行 Symbol 内部键、then 探测、ctx 与 manifest.exports 白名单。
     * @param _target 无原型占位目标对象。
     * @param prop 读取的属性键或 Symbol。
     * @param receiver 实际触发属性读取的接收者代理。
     * @returns 白名单成员值或已绑定真实实例与调用方 ctx 的包装方法。
     */
    get(_target: Record<string, unknown>, prop: string | symbol, receiver: unknown): unknown {
      //G 放行 JS/Cordis 内部 Symbol 协议键（如 inspect / tracker）。
      if (typeof prop === 'symbol') return Reflect.get(service, prop, service);

      //G Promise.resolve / await 检测 thenable 时会探测 then，返回 undefined 避免误判。
      if (prop === 'then') return undefined;

      //G 放行只读 ctx 引用供 Cordis 框架与上下文检查使用。
      if (prop === 'ctx') return serviceCtx;

      //G 未在 manifest.exports 声明的成员一律抛出边界拦截异常。
      if (!exportMap.has(prop)) {
        throw new Error(
          `${BOUNDARY_ERROR_PREFIX} 模块 ${manifest.name} 未在 manifest.exports 中声明对外成员 "${prop}"，禁止外部直接访问！`,
        );
      }

      const rawValue: unknown = Reflect.get(service, prop, service);
      //G 只读属性直接返回原值，无需方法绑定包装。
      if (typeof rawValue !== 'function') return rawValue;

      //M 将方法 this 绑定到真实 service + 调用方 ctx：内部私有字段与方法零阻碍，同时保留 ctx.effect 归属。
      const callerCtx = resolveCallerContext(receiver, boundaryProxy, serviceCtx);
      const boundTarget: unknown = cordis.withProps(service, { ctx: callerCtx });
      const rawMethod = rawValue as (...args: unknown[]) => unknown;
      return (...args: unknown[]): unknown => Reflect.apply(rawMethod, boundTarget, args);
    },

    /**
     * 禁止外部向服务对象写入任何未声明成员或覆盖只读契约成员。
     * @param _target 无原型占位目标对象。
     * @param prop 待写入的属性键或 Symbol。
     * @param value 待写入的值。
     * @returns 仅 Symbol 内部键透传写入结果，其余字符串键一律抛错。
     */
    set(_target: Record<string, unknown>, prop: string | symbol, value: unknown): boolean {
      //G 仅放行框架内部 Symbol 写入，所有字符串键均受边界写保护。
      if (typeof prop === 'symbol') return Reflect.set(service, prop, value, service);

      if (!exportMap.has(prop)) {
        throw new Error(
          `${BOUNDARY_ERROR_PREFIX} 模块 ${manifest.name} 未在 manifest.exports 中声明对外成员 "${prop}"，禁止外部直接写入！`,
        );
      }
      throw new Error(
        `${BOUNDARY_ERROR_PREFIX} 模块 ${manifest.name} 对外成员 "${prop}" 为只读契约，禁止外部覆盖赋值！`,
      );
    },

    /**
     * 仅对白名单成员与 Cordis 内部键返回存在性为 true。
     * @param _target 无原型占位目标对象。
     * @param prop 待探测的属性键或 Symbol。
     * @returns 允许外部感知该成员存在时返回 true。
     */
    has(_target: Record<string, unknown>, prop: string | symbol): boolean {
      if (typeof prop === 'symbol') return Reflect.has(service, prop);

      if (prop === 'ctx') return true;

      return exportMap.has(prop);
    },

    /**
     * 枚举服务键时仅暴露 manifest.exports 中声明的对外白名单。
     * @returns 白名单成员名数组。
     */
    ownKeys(): string[] {
      return [...exportMap.keys()];
    },
  });

  return boundaryProxy as unknown as T;
}

/**
 * 在 Service 构造完成后立刻把 Cordis 服务槽位替换为边界防火墙代理。
 * @param ctx 当前 Service 的 Cordis 上下文句柄。
 * @param service Service 真实实例（this）。
 * @param manifest 该服务类的自声明 ModuleManifest。
 */
export function installServiceBoundary<T extends cordis.Service>(
  ctx: cordis.Context,
  service: T,
  manifest: ModuleManifest,
): void {
  //G 缺少 serviceKey 时无法定位 Cordis 服务槽位，启动即显式报错阻断。
  if (manifest.serviceKey === undefined || manifest.serviceKey.length === 0) {
    throw new Error(`${BOUNDARY_ERROR_PREFIX} 模块 ${manifest.name} 缺少 serviceKey，无法安装服务边界代理！`);
  }
  const guardedProxy = createServiceBoundaryProxy(service, manifest);
  ctx.reflect.set(manifest.serviceKey, guardedProxy);
}

/**
 * 将模块自声明清单写入 Resources，并自动由 manifest.listens 派生事件响应登记表（零手工重复）。
 * @param resources Resources 服务实例（或外部代理）。
 * @param manifest 模块自声明能力清单。
 */
export function registerModuleManifest(
  resources: ManifestRegistryTarget,
  manifest: ModuleManifest,
): void {
  const isFirstRegistration = resources.recordModuleManifest(manifest);
  //G 同名模块清单已登记时幂等返回，避免重复写入事件绑定。
  if (!isFirstRegistration) return;

  for (const listenSpec of manifest.listens) {
    resources.recordEventBinding({
      event: listenSpec.event,      /** 监听的 Cordis 事件名 */
      module: manifest.name,        /** 所属模块唯一名称 */
      handler: listenSpec.handler,  /** 负责响应的方法或函数名 */
    });
  }
}

/**
 * 以 first 语义派发异步事件：借助 Cordis 4 的 ctx.serial 逐个等待监听者，
 * 首个返回真值（非 undefined / false / null）即立即收口，不再调用后续监听者。
 * @param ctx Cordis 上下文句柄。
 * @param eventName 目标事件名称。
 * @param args 透传给监听者的事件参数列表。
 * @returns 已有监听者收口返回 true，无监听者收口返回 false。
 */
export async function dispatchFirst<K extends keyof cordis.Events>(
  ctx: cordis.Context,
  eventName: K,
  ...args: cordis.Parameters<cordis.Events[K]>
): Promise<boolean> {
  const bailedResult: unknown = await ctx.serial(eventName, ...args);
  return bailedResult !== undefined && bailedResult !== false && bailedResult !== null;
}
