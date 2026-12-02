// @ts-check
/**
 * src8 极简装配主入口（Cordis 4 骨架 + Bus 强类型显式门面 + 事件插件装配）。
 */
import * as cordis from 'cordis';
import * as busMod from './Bus.ts';
import * as eventTracePlugin from './plugins/EventTrace.js';
import * as modelRunnerPlugin from './plugins/ModelRunner.js';
import * as resourcesMod from './Resources.js';
import * as sessionsMod from './Sessions.js';
import * as toolsMod from './Tools.js';

/**
 * 主入口模块自声明能力清单（声明 app/ready 广播事件）。
 * @type {import('./Types.ts').ModuleManifest}
 */
export const APP_MANIFEST = {
  name: 'app',                                                       /** 模块唯一名称 */
  summary: '装配 Cordis 4 骨架服务与内置插件，经 Bus 统一登记清单并在就绪后广播 app/ready',    /** 模块核心职责 */
  inject: ['resources', 'tools', 'sessions', 'model'],               /** 装配依赖的核心服务集合 */
  emits: [
    { event: 'app/ready', mode: 'emit', description: '所有骨架服务与插件装配完毕后广播开工通知' },
  ],                                                                              /** 发出事件清单 */
  listens: [],                                                                    /** 监听事件清单 */
  exports: [],                                                                    /** 应用入口非 Service，不暴露上下文服务成员 */
};

/** 默认数据目录名（与线上 jimubotsData 保持一致）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';

/**
 * 装配 src8 纯净 Cordis 4 骨架（Resources / Tools / Sessions）、Bus 门面与 ModelRunner 插件，并广播 app/ready。
 * @param {import('./Types.ts').CreateApp8Options} [options] 启动目录、配置文件路径、日志开关与扩展插件参数。
 * @returns {Promise<import('./Bus.ts').JimuApp8>} 已就绪的 JimuApp8 控制句柄（含 ctx 与 bus）。
 */
export async function createApp8(options = {}) {
  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  const ctx = new cordis.Context();  //M Cordis 4 运行时总线容器
  const bus = new busMod.Bus(ctx, {
    dataDir,                           /** 数据目录（用于推导默认 logs 目录） */
    logDir: options.logDir,            /** 可选显式日志目录 */
    consoleLog: options.consoleLog,    /** 可选控制台输出开关 */
    enableLog: options.enableLog,      /** 可选总线日志总开关 */
    onLog: options.onLog,              /** 可选测试观察回调 */
  });
  if (bus.logFilePath.length > 0 && options.consoleLog !== false && options.enableLog !== false) {
    console.log(`[src8] 日志落盘：${bus.logFilePath}`);
  }

  try {
    await bus.mount({
      plugin: resourcesMod.Resources,
      config: {
        dir: dataDir,                      /** 数据目录路径 */
        configPath: options.configPath,    /** 可选显式 config.yaml 路径 */
        configYaml: options.configYaml,    /** 可选内联 YAML 文本 */
        bus,                               /** 注入强类型总线门面 */
      },
      manifest: resourcesMod.Resources.manifest,
      reason: '挂载资源骨架服务并无损加载 config.yaml',
    });
    await bus.mount({
      plugin: toolsMod.Tools,
      config: { bus },
      manifest: toolsMod.Tools.manifest,
      reason: '挂载工具登记与前置关口（before-tool）骨架服务',
    });
    await bus.mount({
      plugin: sessionsMod.Sessions,
      config: { bus },
      manifest: sessionsMod.Sessions.manifest,
      reason: '挂载会话状态机与模型/工具三段式循环骨架服务',
    });

    bus.callFn({
      from: 'app',
      plugin: 'resources',
      fn: 'recordModuleManifest',
      args: [APP_MANIFEST],
      reason: '集中登记应用总装入口模块自声明能力清单',
    });

    //M 仅在显式开启 traceEvents 时挂载可选独立 JSONL 观察插件（默认静默控制台避免与 Bus 竖线重复）。
    if (options.traceEvents === true) {
      await bus.mount({
        plugin: eventTracePlugin.EventTrace,
        config: {
          filePath: options.traceFile,                   /** 可选事件 JSONL 落盘路径 */
          silentConsole: options.traceSilent ?? true,    /** 默认静默终端避免重复输出 */
          onRecord: options.onTraceRecord,               /** 可选测试观察回调 */
        },
        manifest: eventTracePlugin.EventTrace.manifest,
        reason: '挂载可选独立 JSONL 事件旁听观察器',
      });
    }

    await bus.mount({
      plugin: modelRunnerPlugin.ModelRunner,
      config: { bus },
      manifest: modelRunnerPlugin.ModelRunner.manifest,
      reason: '挂载事件驱动模型运行插件（响应 session/call-model）',
    });

    for (const extraPlugin of options.extraPlugins ?? []) {
      await bus.mount({
        plugin: extraPlugin.plugin,
        config: extraPlugin.config,
        manifest: extraPlugin.manifest,
        reason: extraPlugin.reason,
      });
    }
  } catch (startupError) {
    //G 启动阶段任一插件挂载失败时，释放已挂载的 Cordis 容器防止半初始化泄漏。
    await ctx.fiber.dispose();
    throw startupError;
  }

  bus.emit({
    from: 'app',
    event: 'app/ready',
    mode: 'emit',
    payload: { argv: [...(options.argv ?? [])] },
    reason: '全部骨架服务与内置插件装配完毕，广播开工通知',
  });
  return {
    ctx,    /** 已装配完成的 Cordis 4 容器实例 */
    bus,    /** 已初始化的强类型总线门面实例 */
    /**
     * 优雅关闭应用并释放所有插件与事件监听。
     * @returns {Promise<void>} 释放完成承诺。
     */
    async close() {
      await ctx.fiber.dispose();
    },
  };
}
