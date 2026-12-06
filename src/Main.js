// @ts-check
/**
 * 积木 AI 应用总装主入口：
 * 1. 核心职责：创建 Cordis 4 运行时容器与 Bus 强类型总线，按依赖序装配核心骨架与内置业务插件并广播 app/ready；
 * 2. 导入插件：Bus（总线门面）、Resources / Tools / Sessions（三大骨架插件）、plugins/Index.js（内置插件总表）；
 * 3. 核心导出：APP_MANIFEST（能力声明）、DEFAULT_DATA_DIR（默认运行时数据存储目录名）、createApp（总装主函数）。
 */
import * as cordis from 'cordis';
import * as busService from './Bus.ts';
import * as pluginsLoader from './plugins/Index.js';
import * as resourcesPlugin from './Resources.js';
import * as sessionsPlugin from './sessions/Sessions.js';
import * as toolsPlugin from './Tools.js';

/**
 * 应用总装主入口能力声明（声明 app/ready 广播事件）。
 * @type {import('./types/Types.ts').ModuleManifest}
 */
export const APP_MANIFEST = {
  name: 'app',                                                                        /** 插件唯一名称 */
  summary: '装配 Cordis 4 骨架插件与内置插件，经 Bus 统一登记能力声明并在就绪后广播 app/ready',  /** 插件核心职责 */
  inject: ['resources', 'tools', 'sessions', 'model'],                                /** 装配依赖的核心服务集合 */
  emits: [
    { event: 'app/ready', mode: 'emit', description: '所有骨架插件与业务插件装配完毕后广播开工通知' },
  ],                                                                                  /** 发出事件清单 */
  listens: [],                                                                        /** 监听事件清单 */
  exports: [],                                                                        /** 应用入口非 Service，不暴露服务成员 */
};

/** 默认运行时数据存储目录名（存放 config.yaml、数据库与日志，与线上 jimubotsData 保持一致）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';

/**
 * 装配纯净 Cordis 4 骨架插件（Resources / Tools / Sessions）、Bus 门面与内置业务插件，并广播 app/ready。
 * 调用方：由 src/Cli.js、src/Serve.js 与 src/Check_App.ts（全应用装配入口）调用。
 * @param {import('./types/Types.ts').CreateAppOptions} [options] 启动目录、配置文件路径、日志开关与扩展插件参数。
 * @returns {Promise<import('./Bus.ts').JimuApp>} 已就绪的 JimuApp 控制句柄（含 ctx、bus 与优雅停机方法 close）。
 */
export async function createApp(options = {}) {

  //==========================================================
  //  1. 前置检查：解析运行时数据目录（缺省回退默认目录名）
  //==========================================================
  let dataDir = DEFAULT_DATA_DIR;                                    // 当前生效的运行时数据目录
  if (options.dataDir !== undefined && options.dataDir.length > 0) {
    dataDir = options.dataDir;
  }

  //==========================================================
  //  2. 初始化 Cordis 4 插件运行时容器
  //==========================================================
  const ctx = new cordis.Context();                                  // Cordis 4 底层容器实例

  //==========================================================
  //  3. 初始化 Bus 强类型总线门面并打印总日志落盘路径
  //==========================================================
  const bus = new busService.Bus(ctx, {
    dataDir,
    logDir: options.logDir,
    consoleLog: options.consoleLog,
    enableLog: options.enableLog,
    onLog: options.onLog,
  });
  if (bus.logFilePath.length > 0 && options.consoleLog !== false && options.enableLog !== false) {
    console.log(`[jimu] 日志落盘：${bus.logFilePath}`);
  }

  //==========================================================
  //  4. 按前置依赖序挂载核心骨架插件（Resources -> Tools -> Sessions）
  //==========================================================
  try {
    // ── 步骤 4.1：先挂载 Resources（配置与台账底座），其他所有插件依赖它查配置与登记状态 ──
    await bus.Mount({
      plugin: resourcesPlugin.Resources,
      config: { dir: dataDir, configPath: options.configPath, configYaml: options.configYaml, bus },
      manifest: resourcesPlugin.Resources.manifest,
      reason: '初始化：挂载资源骨架插件并无损加载 config.yaml',
    });
    // ── 步骤 4.2：挂载 Tools（工具登记与关口三审查），供业务插件在构造期向其登记工具 ──
    await bus.Mount({
      plugin: toolsPlugin.Tools,
      config: { bus },
      manifest: toolsPlugin.Tools.manifest,
      reason: '初始化：挂载工具登记与前置关口骨架插件',
    });
    // ── 步骤 4.3：挂载 Sessions（会话状态机与单会话切片日志接管器），把 Bus 切片分流器插上总线 ──
    await bus.Mount({
      plugin: sessionsPlugin.Sessions,
      config: { bus },
      manifest: sessionsPlugin.Sessions.manifest,
      reason: '初始化：挂载会话状态机与主循环骨架插件',
    });

    // 应用主入口 app 不是 Cordis Service，不会走 bus.Mount，因此必须先手动登记 APP_MANIFEST 才能通过下方 Emit 校验。
    bus.RegisterManifest(APP_MANIFEST);
    bus.CallFn({
      from: 'app',
      plugin: 'resources',
      fn: 'recordModuleManifest',
      args: [APP_MANIFEST],
      reason: '初始化：集中登记应用总装入口插件能力声明',
    });

    //==========================================================
    //  5. 委托插件总表挂载内置业务插件与外部扩展插件
    //==========================================================
    await pluginsLoader.mountBuiltinPlugins({ bus, options });
  } catch (startupError) {
    // 启动阶段任一插件挂载失败时，释放已挂载的 Cordis 容器防止半初始化泄漏。
    await ctx.fiber.dispose();
    throw startupError;
  }

  //==========================================================
  //  6. 广播 app/ready 开工事件，通知渠道等插件启动长连接
  //==========================================================
  let readyArgv = /** @type {string[]} */ ([]);                      // 透传给 app/ready 的命令行参数切片
  if (options.argv !== undefined) {
    readyArgv = [...options.argv];
  }
  bus.Emit({
    from: 'app',
    event: 'app/ready',
    mode: 'emit',
    payload: { argv: readyArgv },
    reason: '初始化：全部骨架插件与内置业务插件装配完毕，广播开工通知',
  });

  //==========================================================
  //  7. 返回已就绪的 JimuApp 控制句柄（含优雅停机方法 close）
  //==========================================================
  // close 调用方：生产由 Cli.js（单次命令结束/异常 finally）与 Serve.js（收到 SIGINT/SIGTERM 停机）调用，
  // 自检探针（Check_App.ts / Check*Probes.js）在 finally 调用释放数据库文件锁；
  // 内部先中止全部 running 会话，再 ctx.fiber.dispose() 级联关停渠道、归档队列并刷盘闭库。
  let closed = false;                                                // 幂等关停标记，防止重复释放容器
  return {
    ctx,    /** 已装配完成的 Cordis 4 容器实例 */
    bus,    /** 已初始化的强类型总线门面实例 */
    /**
     * 优雅关闭应用（供 Cli.js / Serve.js 及自检探针 finally 调用）：
     * 先中止全部 running 会话防渠道关停挂死，再 ctx.fiber.dispose() 级联关停渠道、归档队列并刷盘闭库。
     * @returns {Promise<void>} 释放完成承诺。
     */
    async close() {
      if (closed) return;

      closed = true;
      bus.CallFn({
        from: 'app',
        plugin: 'sessions',
        fn: 'stopAllRunning',
        args: ['服务停机'],
        reason: '停机卸载前一键停止全部运行中会话防止挂死',
      });
      await ctx.fiber.dispose();
    },
  };
}
