/**
 * 积木 AI 前端轻量强类型插件与事件总线（WebBus）：
 * 借鉴后端 Bus 显式原语思想（零 Cordis 容器、零 React 生命周期冲突），
 * 提供 registerPlugin / callAction / emit / on 全单对象传参原语，并自动输出竖线日志。
 */
import * as logger from './Logger.ts';
import type * as types from './Types.ts';

/** 内部事件监听登记项结构。 */
interface RegisteredListener<E extends types.WebBusEventName> {
  readonly module: string;                                                /** 监听所属插件或模块名 */
  readonly handlerName: string;                                           /** 响应函数可读名称 */
  readonly reason: string;                                                /** 订阅业务说明 */
  readonly handler: (payload: types.WebBusEventMap[E]) => void;           /** 回调函数本体 */
}

/** 前端插件与事件总线的强类型运行期实现类。 */
export class WebBus {
  /** 已注册插件清单映射表（按插件 ID 索引）。 */
  private readonly manifestsById = new Map<types.PluginId, types.WebPluginManifest>();

  /** 按事件名分组的监听列表映射表。 */
  private readonly listenersByEvent = new Map<string, RegisteredListener<types.WebBusEventName>[]>();

  /**
   * 注册前端插件清单与暴露动作，并输出 [MOUNT] 竖线日志。
   * @param input 包含插件自声明清单的单对象入参。
   * @returns 无返回值。
   */
  registerPlugin(input: { readonly manifest: types.WebPluginManifest }): void {
    const manifest = input.manifest;
    this.manifestsById.set(manifest.id, manifest);
    const actionNames = Object.keys(manifest.actions).join(', ');
    logger.logLine({
      tag: 'MOUNT',
      from: 'WebBus',
      target: manifest.id,
      reason: `初始化：注册插件「${manifest.name}」`,
      detail: `actions=[${actionNames}]`,
    });
  }

  /**
   * 跨插件调用已注册动作，校验插件与动作白名单并自动输出 [ACTION] 竖线日志。
   * @param input 发起方、目标插件、动作名、可选载荷与业务说明。
   * @returns 动作执行结果 Promise。
   */
  async callAction(input: {
    readonly from: string;                       /** 发起调用方名称 */
    readonly plugin: types.PluginId;             /** 目标插件标识 */
    readonly action: string;                     /** 目标动作名称 */
    readonly payload?: Record<string, unknown>;  /** 可选动作参数字典 */
    readonly reason: string;                     /** 业务调用原因说明 */
  }): Promise<unknown> {
    const manifest = this.manifestsById.get(input.plugin);
    if (manifest === undefined) {
      const msg = `目标插件未注册：${input.plugin}`;
      logger.logLine({ tag: 'ERROR', from: input.from, target: input.plugin, reason: msg });
      throw new Error(msg);
    }

    const handler = manifest.actions[input.action];
    if (handler === undefined) {
      const msg = `插件 ${input.plugin} 未导出动作 ${input.action}`;
      logger.logLine({ tag: 'ERROR', from: input.from, target: `${input.plugin}.${input.action}`, reason: msg });
      throw new Error(msg);
    }

    let safePayload: Record<string, unknown> = {};
    if (input.payload !== undefined) {
      safePayload = input.payload;
    }
    const detailKeys = Object.keys(safePayload).join(',');
    let actionDetail = 'empty';
    if (detailKeys.length > 0) {
      actionDetail = `keys=[${detailKeys}]`;
    }
    logger.logLine({
      tag: 'ACTION',
      from: input.from,
      target: `${input.plugin}.${input.action}`,
      reason: input.reason,
      detail: actionDetail,
    });

    return handler(safePayload);
  }

  /**
   * 广播强类型业务事件，输出 [EMIT] 并逐个执行订阅者输出 [HANDLE] 竖线日志。
   * @template E
   * @param input 发送方、事件名、强类型载荷与业务说明。
   * @returns 无返回值。
   */
  emit<E extends types.WebBusEventName>(input: {
    readonly from: string;                     /** 事件发送模块名 */
    readonly event: E;                         /** 标准事件名称 */
    readonly payload: types.WebBusEventMap[E]; /** 强类型事件载荷 */
    readonly reason: string;                   /** 广播业务原因 */
  }): void {
    logger.logLine({
      tag: 'EMIT',
      from: input.from,
      target: input.event,
      reason: input.reason,
      detail: JSON.stringify(input.payload),
    });

    const group = this.listenersByEvent.get(input.event);
    if (group === undefined || group.length === 0) return;

    for (const listener of [...group]) {
      try {
        listener.handler(input.payload);
        logger.logLine({
          tag: 'HANDLE',
          from: listener.module,
          target: `${listener.handlerName}(${input.event})`,
          reason: listener.reason,
        });
      } catch (err: unknown) {
        let errText = String(err);
        if (err instanceof Error) {
          errText = err.message;
        }
        logger.logLine({
          tag: 'ERROR',
          from: listener.module,
          target: `${listener.handlerName}(${input.event})`,
          reason: '事件处理异常',
          detail: errText,
        });
      }
    }
  }

  /**
   * 订阅强类型总线事件并返回幂等注销函数。
   * @template E
   * @param input 订阅模块名、事件名、处理函数名、说明与回调本体。
   * @returns 取消订阅清理函数。
   */
  on<E extends types.WebBusEventName>(input: {
    readonly module: string;                                          /** 订阅模块标识 */
    readonly event: E;                                                /** 目标事件名称 */
    readonly handlerName: string;                                     /** 响应函数名称 */
    readonly reason: string;                                          /** 监听业务说明 */
    readonly handler: (payload: types.WebBusEventMap[E]) => void;     /** 强类型事件回调 */
  }): () => void {
    let group = this.listenersByEvent.get(input.event);
    if (group === undefined) {
      group = [];
      this.listenersByEvent.set(input.event, group);
    }

    const entry: RegisteredListener<types.WebBusEventName> = {
      module: input.module,
      handlerName: input.handlerName,
      reason: input.reason,
      handler: input.handler as (payload: types.WebBusEventMap[types.WebBusEventName]) => void,
    };
    group.push(entry);

    return () => {
      const currentGroup = this.listenersByEvent.get(input.event);
      if (currentGroup === undefined) return;

      const idx = currentGroup.indexOf(entry);
      if (idx >= 0) {
        currentGroup.splice(idx, 1);
      }
    };
  }

  /**
   * 列出当前已注册的全部前端插件清单（供设置面板与调试核查）。
   * @returns 只读插件清单数组。
   */
  listManifests(): readonly types.WebPluginManifest[] {
    return [...this.manifestsById.values()];
  }
}

/** 全局唯一前端 WebBus 实例（供各插件与 Store 统一通信）。 */
export const webBus = new WebBus();
