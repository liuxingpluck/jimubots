/**
 * JimuBots 主装配入口（Cordis 4 骨架 + Fastify 5 + 插件总装 + CLI）。
 */
import * as cordis from 'cordis';
import * as dbMigrateMod from '../scripts/Db_Migrate.ts';
import * as pluginsIndex from './plugins/Index.ts';
import * as resourcesMod from './Resources.ts';
import * as serverMod from './Server.ts';
import * as sessionsMod from './Sessions.ts';
import * as toolsMod from './Tools.ts';
import * as checks from './utils/Checks.ts';
import * as sessionHelpers from './utils/SessionHelpers.ts';

declare module 'cordis' {
  interface Events {
    ready(argv: string[]): void;  /** 骨架与配置插件挂载完成后的开工通知事件 */
  }
}

export interface CreateAppOptions {
  readonly dataDir?: string;               /** 数据目录路径 */
  readonly configYaml?: string;            /** 配置文件 YAML 文本（可选，优先于磁盘文件） */
  readonly host?: string;                  /** HTTP 监听地址 */
  readonly port?: string | number;         /** HTTP 监听端口 */
  readonly token?: string;                 /** 远端请求鉴权固定令牌 */
  readonly startHttp?: boolean;            /** 是否启动 Fastify HTTP 服务 */
  readonly plugins?: readonly string[];    /** 覆盖启用的内置插件名称列表 */
  readonly argv?: readonly string[];       /** 传递给 ready 事件的命令行参数切片 */
}

export interface JimuApp {
  readonly ctx: cordis.Context;                             /** Cordis 运行时上下文容器 */
  readonly server: serverMod.JimuHttpServer | undefined;    /** 已启动的 Fastify 服务实例 */
  close(): Promise<void>;                                   /** 优雅关闭 HTTP 服务与 Cordis 容器 */
}

/**
 * 装配完整 Cordis 4 四件套骨架、内置插件与可选 Fastify 5 HTTP 服务，并广播 ready 开工事件。
 * @param appOptions 应用启动与插件装配配置（可选）。
 * @returns 已就绪的 JimuApp 控制句柄（含 Cordis 上下文、HTTP 服务实例与优雅关闭函数）。
 */
export async function createApp(appOptions: CreateAppOptions = {}): Promise<JimuApp> {
  //==========================================================
  //M 挂载 Cordis 4 三大基础骨架服务（顺序固定）
  //==========================================================
  const ctx = new cordis.Context();                        //M Cordis 4 插件运行时容器
  let httpServer: serverMod.JimuHttpServer | undefined;    //M 可选启动的 Fastify HTTP 服务实例
  try {
    await ctx.plugin(resourcesMod.Resources, {
      dir: appOptions.dataDir ?? checks.DEFAULT_DATA_DIR_NAME,
      configYaml: appOptions.configYaml,
    });
    await ctx.plugin(toolsMod.Tools);          //M 挂载工具登记与执行关口服务
    await ctx.plugin(sessionsMod.Sessions);    //M 挂载会话状态机与对话循环服务

    //==========================================================
    //M 经 plugins/Index.ts 按依赖顺序挂载配置的插件（严守 JM010）
    //==========================================================
    //M 插件名 → 对应插件配置表的映射
    const pluginConfigMap = new Map(
      ctx.resources.config.plugins.map((pluginEntry) => [pluginEntry.name, pluginEntry.config]),
    );
    //M 待按依赖排序的插件名清单
    const rawPluginNames = appOptions.plugins ?? ctx.resources.config.plugins.map((pluginEntry) => pluginEntry.name);
    //M 按依赖拓扑排好挂载顺序的插件名
    const orderedPluginNames = pluginsIndex.sortPluginsByDependencies(rawPluginNames);
    for (const pluginName of orderedPluginNames) {
      const pluginMountStatus: resourcesMod.PluginStatus = { name: pluginName, state: 'ok', error: '' };
      const pluginModule = pluginsIndex.getPlugin(pluginName);  //M 按名称查找内置插件模块定义
      if (pluginModule === undefined) {
        pluginMountStatus.state = 'failed';
        pluginMountStatus.error = `未找到内置插件：${pluginName}`;
        ctx.resources.pluginStatus.push(pluginMountStatus);
        continue;
      }
      await ctx.plugin(pluginModule, pluginConfigMap.get(pluginName));
      ctx.resources.pluginStatus.push(pluginMountStatus);
    }

    //==========================================================
    //M 可选启动 Fastify 5 HTTP 服务并发出 ready 开工事件
    //==========================================================
    if (appOptions.startHttp === true) {
      const serveOptions = checks.resolveServeStartupOptions(appOptions, ctx.resources.config);
      httpServer = new serverMod.JimuHttpServer(serveOptions);
      await ctx.serial('http/register', httpServer);  //M 启动前通知 web-api 等插件挂载路由
      await httpServer.start();
    }
  } catch (startupError: unknown) {
    if (httpServer !== undefined) {
      await httpServer.close();
    }
    await ctx.fiber.dispose();
    throw startupError;
  }

  ctx.emit('ready', [...(appOptions.argv ?? [])]);
  return {
    ctx,
    server: httpServer,
    async close(): Promise<void> {
      if (httpServer !== undefined) {
        await httpServer.close();
      }
      await ctx.fiber.dispose();
    },
  };
}

/** CLI runMain 可选生命周期钩子（供自动化测试注入可控退出信号）。 */
export interface RunMainRuntimeOptions {
  readonly signal?: AbortSignal;                      /** 外部中止退出信号（测试可控关停用） */
  readonly onStarted?: (jimuApp: JimuApp) => void;    /** HTTP 服务就绪后回调钩子 */
}

/**
 * 执行 JimuBots 命令行主入口（支持 version、serve 与 db-migrate 子命令），阻塞等待退出信号并优雅关停服务。
 * @param argv 命令行参数切片（不含 node/bun 与脚本路径）。
 * @param runtimeOptions 可选生命周期钩子（用于注入可控中止信号与就绪回调）。
 * @returns 进程退出码（0 表示正常结束，2 表示参数错误）。
 */
export async function runMain(argv: readonly string[], runtimeOptions?: RunMainRuntimeOptions): Promise<number> {
  const cliCommand = argv[0] ?? 'version';  //M 解析子命令（默认输出版本号）
  if (cliCommand === 'version' || cliCommand === '--version' || cliCommand === '-v') {
    console.log(`${serverMod.PROJECT_NAME} v${serverMod.APP_VERSION}`);
    return 0;
  }
  if (cliCommand === 'db-migrate') return dbMigrateMod.runDbMigrateCli(argv.slice(1));

  if (cliCommand !== 'serve') {
    console.error(
      `不支持的命令：${cliCommand}（可用命令：version | serve [--data <dir>] [--port <port>]`
        + ' [--host <host>] | db-migrate [--data <dir>] [--dry-run]）',
    );
    return 2;
  }

  //G 仅把 CLI 显式提供的字段传给 createApp，未传保持 undefined 由 config.yaml 兜底。
  const cliServeInput = checks.parseServeArgs(argv.slice(1));
  checks.checkServeOptions(cliServeInput);
  const jimuApp = await createApp({ ...cliServeInput, startHttp: true, argv: argv.slice(1) });
  const listenHost = jimuApp.server?.getHost() ?? checks.DEFAULT_HOST;
  const listenPort = jimuApp.server?.getPort() ?? checks.DEFAULT_PORT;
  const dataDirName = jimuApp.server?.getDataDirName() ?? checks.DEFAULT_DATA_DIR_NAME;
  console.log(`[jimubots] listening on http://${listenHost}:${listenPort}/api/health (data=${dataDirName})`);

  //M 注入优雅退出回调：HTTP 200 返回后经 Cordis dispose() 关闭 DB 与托管子程序并退出 0。
  jimuApp.server?.setShutdownHandler(async () => {
    await jimuApp.close();
    process.exit(0);
  });
  runtimeOptions?.onStarted?.(jimuApp);
  await sessionHelpers.waitForShutdown(() => jimuApp.close(), runtimeOptions?.signal);
  return 0;
}

const isMainEntry = import.meta.main;
if (isMainEntry) {
  runMain(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((startupError: unknown) => {
      let errorDetail = String(startupError);
      if (startupError instanceof Error) {
        errorDetail = startupError.message;
      }
      console.error(`[jimubots] 启动失败：${errorDetail}`);
      process.exit(1);
    });
}
