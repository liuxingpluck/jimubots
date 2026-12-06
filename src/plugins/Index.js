// @ts-check
/**
 * 积木 AI 内置插件装配总表（供 Main.js 统一装配，保持单向依赖边界）。
 */
import * as aobbPlugin from './aobb/Index.js';
import * as botsPlugin from './bots/Index.js';
import * as builtinToolsPlugin from './builtin-tools/Index.js';
import * as feishuConfig from './ch_feishu/Config.js';
import * as feishuPlugin from './ch_feishu/Index.js';
import * as webApiPlugin from './ch_web_api/Index.js';
import * as checklistPlugin from './checklist/Index.js';
import * as decisionPlugin from './decision/Index.js';
import * as modelRunnerPlugin from './model-runner/Index.js';
import * as schedulerPlugin from './scheduler/Index.js';
import * as sessionStorePlugin from './session-store/Index.js';
import * as storePlugin from './store/Index.js';
import * as workspacesPlugin from './workspaces/Index.js';

/**
 * 装配内置插件：按依赖顺序统一挂载 BuiltinTools / Store / SessionStore / ModelRunner / Bots /
 * Workspaces / Checklist / Scheduler / ch_web_api / ch_feishu 及扩展插件。
 * 调用方：由 src/Main.js 的 createApp 在核心骨架插件挂载完成后调用。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly options: import('../types/Types.ts').CreateAppOptions,
 * }} params 总线强类型门面实例与应用装配可选配置。
 * @returns {Promise<void>} 全部插件挂载与就绪承诺。
 */
export async function mountBuiltinPlugins(params) {
  const bus = params.bus;                                                      // 强类型总线门面实例
  const options = params.options;                                              // 应用启动装配可选配置

  //==========================================================
  //  1. 挂载内建工具、存储底座（Store / SessionStore）与模型/机器人核心插件
  //==========================================================
  // ── 步骤 1.1：优先挂载内建文件/子会话工具与 AOBB 浏览器自动化工具（向 Tools 骨架登记工具集）──
  await bus.Mount({
    plugin: builtinToolsPlugin.BuiltinTools,
    config: { bus },
    manifest: builtinToolsPlugin.BuiltinTools.manifest,
    reason: '初始化：挂载内建工作区文件与工作子会话工具插件',
  });
  await bus.Mount({
    plugin: aobbPlugin.AobbPlugin,
    config: { bus },
    manifest: aobbPlugin.AobbPlugin.manifest,
    reason: '初始化：挂载 AOBB 多开浏览器控制插件及 6 个自动化工具',
  });

  // ── 步骤 1.2：按配置挂载 SQLite 存储底座与会话/消息自动持久化插件（单测禁用 store 时可跳过）──
  if (options.enableStore !== false) {
    await bus.Mount({
      plugin: storePlugin.Store,
      config: { bus, dbPath: options.dbPath },
      manifest: storePlugin.Store.manifest,
      reason: '初始化：挂载 bun:sqlite + Drizzle 存储底座服务',
    });
    await bus.Mount({
      plugin: sessionStorePlugin.SessionStore,
      config: { bus },
      manifest: sessionStorePlugin.SessionStore.manifest,
      reason: '初始化：挂载默认会话与消息自动持久化插件',
    });
  }

  // ── 步骤 1.3：挂载模型路由运行器（监听 session/call-model）与机器人管理插件（收件合帧与提示词注入）──
  await bus.Mount({
    plugin: modelRunnerPlugin.ModelRunner,
    config: { bus },
    manifest: modelRunnerPlugin.ModelRunner.manifest,
    reason: '初始化：挂载事件驱动模型运行插件（响应 session/call-model）',
  });

  await bus.Mount({
    plugin: botsPlugin.Bots,
    config: { bus },
    manifest: botsPlugin.Bots.manifest,
    reason: '初始化：挂载机器人提示词注入、运行中会话感知与连发合并插件',
  });

  //==========================================================
  //  2. 按需挂载工作区、工作清单与 HTTP/飞书渠道及扩展插件
  //==========================================================

  if (options.enableStore !== false) {
    await bus.Mount({
      plugin: workspacesPlugin.Workspaces,
      config: { bus },
      manifest: workspacesPlugin.Workspaces.manifest,
      reason: '初始化：挂载多工作区登记、安全文件清单与树形会话分支插件',
    });
    await bus.Mount({
      plugin: checklistPlugin.Checklist,
      config: { bus },
      manifest: checklistPlugin.Checklist.manifest,
      reason: '初始化：挂载极简工作清单任务与进展记录块持久化插件',
    });
    await bus.Mount({
      plugin: decisionPlugin.Decision,
      config: { bus },
      manifest: decisionPlugin.Decision.manifest,
      reason: '初始化：挂载实时语音与会话地图智能决策插件',
    });
    let schedulerAutoStart = true;                                             // 是否自动启动 30 秒定时扫描循环
    /** 可选覆盖的定时扫描轮询间隔毫秒数 @type {number | undefined} */
    let schedulerScanIntervalMs;
    if (options.scheduler !== undefined) {
      if (options.scheduler.autoStart !== undefined) {
        schedulerAutoStart = options.scheduler.autoStart;
      }
      schedulerScanIntervalMs = options.scheduler.scanIntervalMs;
    }
    await bus.Mount({
      plugin: schedulerPlugin.Scheduler,
      config: { bus, autoStart: schedulerAutoStart, scanIntervalMs: schedulerScanIntervalMs },
      manifest: schedulerPlugin.Scheduler.manifest,
      reason: '初始化：挂载极简后台定时扫描与自动任务触发插件',
    });
  }

  // ── 步骤 2.2：按配置挂载 Fastify HTTP 渠道（ch_web_api），autoListen 为真时立即绑定监听端口 ──
  if (options.webApi !== undefined && options.webApi.enabled === true) {
    await bus.Mount({
      plugin: webApiPlugin.WebApiChannel,
      config: { bus, host: options.webApi.host, port: options.webApi.port },
      manifest: webApiPlugin.WebApiChannel.manifest,
      reason: '初始化：挂载纯净 HTTP 对话与前端托管渠道插件',
    });
    if (options.webApi.autoListen !== false) {
      await bus.CallFn({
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
    const loadedConfig = bus.ReadVal({
      from: 'app',
      plugin: 'resources',
      key: 'config',
      reason: '初始化：读取 config.yaml 判断是否按配置挂载 ch_feishu 渠道',
    });
    // 命令行或测试显式开启，或 config.yaml 中 channels.feishu.enabled=true 时才挂载飞书渠道。
    const mountByOpt = feishuOpt !== undefined && feishuOpt.enabled === true;
    const mountByConfig = feishuConfig.parseFeishuConfig({ config: loadedConfig }).enabled;
    if (mountByOpt || mountByConfig) {
      let autoConnect = true;
      if (feishuOpt !== undefined && feishuOpt.autoConnect !== undefined) {
        autoConnect = feishuOpt.autoConnect;
      }
      /**
       * 可选注入的离线飞书 SDK 工厂（仅离线自检探针场景传入）。
       * @type {import('./ch_feishu/ClientRuntime.js').FeishuSdkFactory | undefined}
       */
      let sdkFactory;
      if (feishuOpt !== undefined && feishuOpt.sdkFactory !== undefined) {
        sdkFactory = /** @type {import('./ch_feishu/ClientRuntime.js').FeishuSdkFactory} */ (feishuOpt.sdkFactory);
      }
      await bus.Mount({
        plugin: feishuPlugin.ChFeishu,
        config: { bus, autoConnect, sdkFactory },
        manifest: feishuPlugin.ChFeishu.manifest,
        reason: '初始化：按配置条件挂载纯 Bun 飞书 WS 长连接渠道插件',
      });
    }
  }

  if (options.extraPlugins !== undefined) {
    for (const extraPlugin of options.extraPlugins) {
      await bus.Mount({
        plugin: extraPlugin.plugin,
        config: extraPlugin.config,
        manifest: extraPlugin.manifest,
        reason: extraPlugin.reason,
      });
    }
  }
}