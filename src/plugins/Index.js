// @ts-check
/**
 * 积木 AI 插件导出与内置插件装配总表（供 Main.js 唯一合法装配，遵守 JM010 单向依赖边界）。
 */
import * as eventTraceMod from './EventTrace.js';
import * as modelRunnerMod from './ModelRunner.js';
import * as sessionStoreMod from './SessionStore.js';
import * as storeMod from './Store.js';
import * as webApiMod from './ch_web_api.js';

export * from './EventTrace.js';
export * from './ModelRunner.js';
export * from './SessionStore.js';
export * from './Store.js';
export * from './ch_web_api.js';

/**
 * 按依赖顺序统一挂载内置插件（Store / SessionStore / EventTrace / ModelRunner / ch_web_api）及扩展插件。
 * 建议英文：mountBuiltinPlugins
 * @param {import('../Bus.ts').Bus} bus 总线强类型门面实例。
 * @param {import('../Types.ts').CreateAppOptions} options 应用装配可选配置。
 * @returns {Promise<void>} 全部插件挂载与就绪承诺。
 */
export async function 装配内置插件(bus, options) {
  //M 按依赖序装配：存储底座(Store/SessionStore) -> 可选旁听(EventTrace) -> 模型与渠道 -> 外部扩展。
  if (options.enableStore !== false) {
    await bus.mount({
      plugin: storeMod.Store,
      config: { bus, dbPath: options.dbPath },
      manifest: storeMod.Store.manifest,
      reason: '挂载 SQLite + Drizzle 存储底座服务',
    });
    await bus.mount({
      plugin: sessionStoreMod.SessionStore,
      config: { bus },
      manifest: sessionStoreMod.SessionStore.manifest,
      reason: '挂载默认会话与消息自动持久化插件',
    });
  }

  if (options.traceEvents === true) {
    let silentConsole = true;
    if (options.traceSilent !== undefined) {
      silentConsole = options.traceSilent;
    }
    await bus.mount({
      plugin: eventTraceMod.EventTrace,
      config: { filePath: options.traceFile, silentConsole, onRecord: options.onTraceRecord },
      manifest: eventTraceMod.EventTrace.manifest,
      reason: '挂载可选独立 JSONL 事件旁听观察器',
    });
  }

  await bus.mount({
    plugin: modelRunnerMod.ModelRunner,
    config: { bus },
    manifest: modelRunnerMod.ModelRunner.manifest,
    reason: '挂载事件驱动模型运行插件（响应 session/call-model）',
  });

  if (options.webApi !== undefined && options.webApi.enabled === true) {
    await bus.mount({
      plugin: webApiMod.WebApiChannel,
      config: { bus, host: options.webApi.host, port: options.webApi.port },
      manifest: webApiMod.WebApiChannel.manifest,
      reason: '挂载纯净 HTTP 对话与前端托管渠道插件',
    });
    if (options.webApi.autoListen !== false) {
      await bus.callFn({
        from: 'app',
        plugin: 'webApi',
        fn: '启动监听',
        args: [],
        reason: '启动 ch_web_api Fastify HTTP 服务端口监听',
      });
    }
  }

  if (options.extraPlugins !== undefined) {
    for (const extraPlugin of options.extraPlugins) {
      await bus.mount({
        plugin: extraPlugin.plugin,
        config: extraPlugin.config,
        manifest: extraPlugin.manifest,
        reason: extraPlugin.reason,
      });
    }
  }
}
