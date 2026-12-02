// @ts-check
/**
 * 积木 AI 插件导出与内置插件装配总表（供 Main.js 统一装配，保持单向依赖边界）。
 */
import * as botsMod from './bots/Index.js';
import * as eventTraceMod from './event-trace/Index.js';
import * as modelRunnerMod from './model-runner/Index.js';
import * as sessionStoreMod from './session-store/Index.js';
import * as storeMod from './store/Index.js';
import * as webApiMod from './ch_web_api/Index.js';

export * from './bots/Index.js';
export * from './event-trace/Index.js';
export * from './model-runner/Index.js';
export * from './session-store/Index.js';
export * from './store/Index.js';
export * from './ch_web_api/Index.js';

/**
 * 装配内置插件：按依赖顺序统一挂载内置插件（Store / SessionStore / EventTrace / ModelRunner / Bots / ch_web_api）及扩展插件。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly options: import('../Types.ts').CreateAppOptions,
 * }} params 总线强类型门面实例与应用装配可选配置。
 * @returns {Promise<void>} 全部插件挂载与就绪承诺。
 */
export async function mountBuiltinPlugins(params) {
  const bus = params.bus;
  const options = params.options;
  // 按依赖序装配：存储底座(Store/SessionStore) -> 可选旁听(EventTrace) -> 模型与机器人 -> 渠道与外部扩展。
  if (options.enableStore !== false) {
    await bus.mount({
      plugin: storeMod.Store,
      config: { bus, dbPath: options.dbPath },
      manifest: storeMod.Store.manifest,
      reason: '初始化：挂载 bun:sqlite + Drizzle 存储底座服务',
    });
    await bus.mount({
      plugin: sessionStoreMod.SessionStore,
      config: { bus },
      manifest: sessionStoreMod.SessionStore.manifest,
      reason: '初始化：挂载默认会话与消息自动持久化插件',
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
      reason: '初始化：挂载可选独立 JSONL 事件旁听观察器',
    });
  }

  await bus.mount({
    plugin: modelRunnerMod.ModelRunner,
    config: { bus },
    manifest: modelRunnerMod.ModelRunner.manifest,
    reason: '初始化：挂载事件驱动模型运行插件（响应 session/call-model）',
  });

  await bus.mount({
    plugin: botsMod.Bots,
    config: { bus },
    manifest: botsMod.Bots.manifest,
    reason: '初始化：挂载机器人提示词注入、运行中会话感知与连发合并插件',
  });

  if (options.webApi !== undefined && options.webApi.enabled === true) {
    await bus.mount({
      plugin: webApiMod.WebApiChannel,
      config: { bus, host: options.webApi.host, port: options.webApi.port },
      manifest: webApiMod.WebApiChannel.manifest,
      reason: '初始化：挂载纯净 HTTP 对话与前端托管渠道插件',
    });
    if (options.webApi.autoListen !== false) {
      await bus.callFn({
        from: 'app',
        plugin: 'webApi',
        fn: 'startListening',
        args: [],
        reason: '初始化：启动 ch_web_api Fastify HTTP 服务端口监听',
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
