// @ts-check
/**
 * 积木 AI 极简装配主入口（Cordis 4 骨架 + Bus 强类型显式门面 + 事件插件装配）。
 */
import * as cordis from 'cordis';
import * as busMod from './Bus.ts';
import * as pluginsMod from './plugins/Index.js';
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
  ],                                                                 /** 发出事件清单 */
  listens: [],                                                       /** 监听事件清单 */
  exports: [],                                                       /** 应用入口非 Service，不暴露上下文服务成员 */
};

/** 默认数据目录名（与线上 jimubotsData 保持一致）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';

/**
 * 装配纯净 Cordis 4 骨架（Resources / Tools / Sessions）、Bus 门面与内置插件，并广播 app/ready。
 * @param {import('./Types.ts').CreateAppOptions} [options] 启动目录、配置文件路径、日志开关与扩展插件参数。
 * @returns {Promise<import('./Bus.ts').JimuApp>} 已就绪的 JimuApp 控制句柄（含 ctx 与 bus）。
 */
export async function createApp(options = {}) {
  let dataDir = DEFAULT_DATA_DIR;
  if (options.dataDir !== undefined && options.dataDir.length > 0) {
    dataDir = options.dataDir;
  }

  const ctx = new cordis.Context();
  const bus = new busMod.Bus(ctx, {
    dataDir,
    logDir: options.logDir,
    consoleLog: options.consoleLog,
    enableLog: options.enableLog,
    onLog: options.onLog,
  });
  if (bus.logFilePath.length > 0 && options.consoleLog !== false && options.enableLog !== false) {
    console.log(`[jimu] 日志落盘：${bus.logFilePath}`);
  }

  try {
    // 按前置依赖序挂载三件核心骨架服务：Resources -> Tools -> Sessions。
    await bus.mount({
      plugin: resourcesMod.Resources,
      config: { dir: dataDir, configPath: options.configPath, configYaml: options.configYaml, bus },
      manifest: resourcesMod.Resources.manifest,
      reason: '初始化：挂载资源骨架服务并无损加载 config.yaml',
    });
    await bus.mount({
      plugin: toolsMod.Tools,
      config: { bus },
      manifest: toolsMod.Tools.manifest,
      reason: '初始化：挂载工具登记与前置关口骨架服务',
    });
    await bus.mount({
      plugin: sessionsMod.Sessions,
      config: { bus },
      manifest: sessionsMod.Sessions.manifest,
      reason: '初始化：挂载会话状态机与主循环骨架服务',
    });

    bus.callFn({
      from: 'app',
      plugin: 'resources',
      fn: 'recordModuleManifest',
      args: [APP_MANIFEST],
      reason: '初始化：集中登记应用总装入口模块自声明能力清单',
    });

    // 委托插件总表挂载内置存储、模型运行器与可选 HTTP 渠道等业务插件。
    await pluginsMod.mountBuiltinPlugins({ bus, options });
  } catch (startupError) {
    // 启动阶段任一插件挂载失败时，释放已挂载的 Cordis 容器防止半初始化泄漏。
    await ctx.fiber.dispose();
    throw startupError;
  }

  let readyArgv = /** @type {string[]} */ ([]);
  if (options.argv !== undefined) {
    readyArgv = [...options.argv];
  }
  bus.emit({
    from: 'app',
    event: 'app/ready',
    mode: 'emit',
    payload: { argv: readyArgv },
    reason: '初始化：全部骨架服务与内置插件装配完毕，广播开工通知',
  });
  let closed = false;
  return {
    ctx,    /** 已装配完成的 Cordis 4 容器实例 */
    bus,    /** 已初始化的强类型总线门面实例 */
    /**
     * 优雅关闭应用：先中止全部运行中会话防渠道关停挂死，再释放全部插件与事件监听。
     * @returns {Promise<void>} 释放完成承诺。
     */
    async close() {
      if (closed) return;

      closed = true;
      const sessionRows = bus.callFn({
        from: 'app',
        plugin: 'sessions',
        fn: 'list',
        args: [],
        reason: '停机卸载前查询运行中会话清单',
      });
      for (const row of sessionRows) {
        if (row.state !== 'running') {
          continue;
        }
        const liveSession = bus.callFn({
          from: 'app',
          plugin: 'sessions',
          fn: 'get',
          args: [row.id],
          reason: '停机卸载前主动停止运行中会话防止挂死',
        });
        if (liveSession !== undefined) {
          liveSession.stop('服务停机');
        }
      }
      await ctx.fiber.dispose();
    },
  };
}
