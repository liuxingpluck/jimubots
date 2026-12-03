// @ts-check
/**
 * 积木 AI 插件导出与内置插件装配总表（供 Main.js 统一装配，保持单向依赖边界）。
 */
import * as botsMod from './bots/Index.js';
import * as feishuConfigMod from './ch_feishu/Config.js';
import * as feishuMod from './ch_feishu/Index.js';
import * as webApiMod from './ch_web_api/Index.js';
import * as eventTraceMod from './event-trace/Index.js';
import * as modelRunnerMod from './model-runner/Index.js';
import * as sessionStoreMod from './session-store/Index.js';
import * as storeMod from './store/Index.js';
import * as workspacesMod from './workspaces/Index.js';

export * from './bots/Index.js';
export * from './ch_feishu/Index.js';
export * from './ch_web_api/Index.js';
export * from './event-trace/Index.js';
export * from './model-runner/Index.js';
export * from './session-store/Index.js';
export * from './store/Index.js';
export * from './workspaces/Index.js';

/**
 * 装配内置插件：按依赖顺序统一挂载内置插件（Store / SessionStore / EventTrace / ModelRunner / Bots / ch_web_api / ch_feishu）及扩展插件。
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

  if (options.enableStore !== false) {
    await bus.mount({
      plugin: workspacesMod.Workspaces,
      config: { bus },
      manifest: workspacesMod.Workspaces.manifest,
      reason: '初始化：挂载多工作区登记、安全文件清单与树形会话分支插件',
    });
  }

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

  // 按配置条件挂载纯 Bun 飞书渠道插件（依赖 store，CLI 或显式关闭时绝不拨号）。
  const feishuOpt = options.feishu;
  if (options.enableStore !== false && (feishuOpt === undefined || feishuOpt.enabled !== false)) {
    const loadedConfig = bus.readVal({
      from: 'app',
      plugin: 'resources',
      key: 'config',
      reason: '初始化：读取 config.yaml 判断是否按配置挂载 ch_feishu 渠道',
    });
    const mountByOpt = feishuOpt !== undefined && feishuOpt.enabled === true;
    if (mountByOpt || feishuConfigMod.shouldMountFeishuChannel({ config: loadedConfig })) {
      let autoConnect = true;
      if (feishuOpt !== undefined && feishuOpt.autoConnect !== undefined) {
        autoConnect = feishuOpt.autoConnect;
      }
      /** @type {import('./ch_feishu/ClientRuntime.js').FeishuSdkFactory | undefined} */
      let sdkFactory;
      if (feishuOpt !== undefined && feishuOpt.sdkFactory !== undefined) {
        sdkFactory = /** @type {import('./ch_feishu/ClientRuntime.js').FeishuSdkFactory} */ (feishuOpt.sdkFactory);
      }
      await bus.mount({
        plugin: feishuMod.ChFeishu,
        config: { bus, autoConnect, sdkFactory },
        manifest: feishuMod.ChFeishu.manifest,
        reason: '初始化：按配置条件挂载纯 Bun 飞书 WS 长连接渠道插件',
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