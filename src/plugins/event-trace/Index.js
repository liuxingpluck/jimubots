// @ts-check
/**
 * 积木 AI 可选独立事件追踪旁听插件（Cordis Service: trace，模块名 event-trace）：
 * 默认不挂载；原生竖线时间轴与按天日志落盘已由 Bus.ts 覆盖。
 * 仅在需要独立 JSONL 事件落盘或测试回调旁听时按需挂载，绝不修改载荷、绝不短路 first 事件。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as traceFormat from '../../utils/TraceFormat.js';

/** Cordis 纯旁听事件追踪服务：按需订阅清单事件并输出独立 JSONL 观察流。 */
export class EventTrace extends cordis.Service {
  static inject = ['resources'];  /** 依赖 resources 服务读取全量模块事件清单 */

  /**
   * 模块自声明能力清单：纯旁听服务，不发新事件、不暴露额外写接口。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'event-trace',                           /** 模块唯一名称 */
    serviceKey: 'trace',                           /** 挂载到 Cordis 的服务键名 */
    summary: '默认不挂载的可选独立 JSONL 旁听插件，仅作独立观察器保留',    /** 模块核心职责 */
    inject: ['resources'],                         /** 依赖 resources 读取清单 */
    emits: [],                                     /** 本模块不主动发出事件 */
    listens: [],                                   /** 启动时按模块清单动态旁听 */
    exports: [
      { name: 'events', kind: 'readonly', description: '当前已挂载旁听的全部事件名只读列表' },
    ],                                             /** 仅暴露只读订阅列表 */
  };

  /**
   * 构造并挂载独立事件观察器：读取已登记模块的 emits 清单并统一注册只读旁听。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {import('../../Types.ts').EventTraceConfig} [config] 可选落盘与输出控制参数。
   */
  constructor(ctx, config = {}) {
    super(ctx, 'trace');
    /** @private @readonly @type {import('../../Types.ts').EventTraceConfig} */
    this.traceConfig = config;

    if (config.filePath !== undefined && config.filePath.length > 0) {
      fs.mkdirSync(path.dirname(path.resolve(config.filePath)), { recursive: true });
    }

    /** @type {Set<string>} */
    const subscribed = new Set();
    for (const manifest of ctx.resources.listModuleManifests()) {
      for (const emitSpec of manifest.emits) {
        subscribed.add(emitSpec.event);
      }
    }
    /** @readonly @type {readonly string[]} */
    this.events = [...subscribed];

    // 遍历在线模块清单全部 emits，动态挂载只读旁听观察函数。
    for (const eventName of this.events) {
      ctx.on(/** @type {never} */ (eventName), (/** @type {unknown[]} */ ...args) => {
        this.onEvent({ eventName, args });
      });
    }
  }

  /**
   * 统一事件旁听回调（只读观察，不返回任何值以免短路 first 事件）。
   * @private
   * @param {{ readonly eventName: string, readonly args: readonly unknown[] }} input 事件名与参数列表。
   */
  onEvent(input) {
    const now = new Date();
    const line = traceFormat.formatTraceLine({ eventName: input.eventName, args: input.args, now });
    if (this.traceConfig.silentConsole !== true) {
      console.log(line);
    }
    if (this.traceConfig.filePath !== undefined && this.traceConfig.filePath.length > 0) {
      const jsonl = traceFormat.formatTraceJsonl({ eventName: input.eventName, args: input.args, now });
      fs.appendFileSync(this.traceConfig.filePath, `${jsonl}\n`, 'utf8');
    }
    if (this.traceConfig.onRecord !== undefined) {
      this.traceConfig.onRecord(line, input.eventName);
    }
  }
}
