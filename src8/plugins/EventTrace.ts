/**
 * src8 可选事件追踪旁听插件（Cordis Service: trace，模块名 event-trace）：
 * 默认关闭；仅在显式开启（--trace 或 TRACE_EVENTS=1）时挂载，按已登记清单订阅全部框架事件，
 * 以一条竖线时间轴实时打印每次事件（并支持可选 JSONL 落盘），绝不修改载荷、绝不短路 first 事件。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { ModuleManifest } from '../Types.ts';
import * as traceFormat from '../utils/TraceFormat.ts';

declare module 'cordis' {
  interface Context {
    trace: EventTrace;  /** 可选事件追踪旁听服务实例 */
  }
}

/** EventTrace 插件可选配置项。 */
export interface EventTraceConfig {
  readonly filePath?: string;        /** 可选 JSONL 事件落盘路径（留空则仅输出终端） */
  readonly silentConsole?: boolean;  /** 为 true 时静默终端输出（供单测与纯落盘场景使用） */
  readonly onRecord?: (line: string, eventName: string) => void;  /** 可选自定义观察回调 */
}

/** Cordis 纯旁听事件追踪服务：汇总所有清单事件并在统一入口打印竖线时间轴。 */
export class EventTrace extends cordis.Service {
  static readonly inject = ['resources'];  /** 依赖 resources 服务读取全量模块事件清单 */

  /** 模块自声明能力清单：纯旁听服务，不发新事件、不暴露额外写接口。 */
  static readonly manifest: ModuleManifest = {
    name: 'event-trace',                                                          /** 模块唯一名称 */
    serviceKey: 'trace',                                                          /** 挂载到 Cordis 的服务键名 */
    summary: '默认关闭的纯旁听事件追踪插件，按清单订阅全框架事件并输出竖线时间轴', /** 模块核心职责 */
    inject: ['resources'],                                                        /** 依赖 resources 读取清单 */
    emits: [],                                                                    /** 本模块不主动发出事件 */
    listens: [],                                                                  /** 启动时按模块清单动态旁听 */
    exports: [
      { name: 'events', kind: 'readonly', description: '当前已挂载旁听的全部事件名只读列表' },
    ],                                                                            /** 仅暴露只读订阅列表 */
  };

  readonly events: readonly string[];        /** 已挂载旁听的全部事件名列表 */
  private readonly traceConfig: EventTraceConfig;  /** 插件运行配置 */

  /**
   * 构造并挂载事件追踪插件：读取所有已登记模块的 emits 清单并统一注册只读旁听。
   * @param ctx Cordis 上下文容器。
   * @param config 可选落盘与输出控制参数。
   */
  constructor(ctx: cordis.Context, config: EventTraceConfig = {}) {
    super(ctx, 'trace');
    this.traceConfig = config;
    ctx.resources.recordModuleManifest(EventTrace.manifest);

    if (config.filePath !== undefined && config.filePath.length > 0) {
      fs.mkdirSync(path.dirname(path.resolve(config.filePath)), { recursive: true });
    }

    const subscribed = new Set<string>();  //M 去重收集全部模块声明发出的标准事件名
    for (const manifest of ctx.resources.listModuleManifests()) {
      for (const emitSpec of manifest.emits) {
        subscribed.add(emitSpec.event);
      }
    }
    this.events = [...subscribed];

    for (const eventName of this.events) {
      ctx.on(eventName as never, (...args: unknown[]) => {
        this.onEvent(eventName, args);
      });
    }
  }

  /**
   * 统一事件旁听回调：在此方法内打 1 个断点即可拦住全框架所有事件。
   * @param eventName 触发的标准 `<模块>/<事件>` 名称。
   * @param args 该次事件的原始参数列表（只读观察，不返回任何值以免短路 first 事件）。
   */
  private onEvent(eventName: string, args: readonly unknown[]): void {
    const now = new Date();
    const line = traceFormat.formatTraceLine(eventName, args, now);
    //M 调试断点推荐位：此处打 1 个断点（或条件 eventName === 'session/call-model'）即可拦截所有事件。
    if (this.traceConfig.silentConsole !== true) {
      console.log(line);
    }
    if (this.traceConfig.filePath !== undefined && this.traceConfig.filePath.length > 0) {
      fs.appendFileSync(this.traceConfig.filePath, `${traceFormat.formatTraceJsonl(eventName, args, now)}\n`, 'utf8');
    }
    if (this.traceConfig.onRecord !== undefined) {
      this.traceConfig.onRecord(line, eventName);
    }
  }
}
