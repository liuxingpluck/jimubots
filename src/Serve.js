// @ts-check
/**
 * 积木 AI HTTP 服务独立启动入口：
 * 1. 核心职责：解析启动参数（兼容 `serve` / `version` / `--version`）并装配全套骨架与业务插件提供 HTTP 服务；
 * 2. 主机解析：显式 `--host` 优先，否则回读 `<dataDir>/config.yaml` 的 `server.host`（支持 `0.0.0.0`），缺省回退 `127.0.0.1`；
 * 3. 核心导出：parseServeArgs / formatServeVersionLine / runServe，主进程托管 SIGINT/SIGTERM 优雅停机。
 */
import * as path from 'node:path';
import * as url from 'node:url';
import * as util from 'node:util';
import * as mainEntry from './Main.js';
import * as configParser from './utils/ConfigParser.js';

/** 默认 HTTP 监听主机地址。 */
const DEFAULT_SERVE_HOST = '127.0.0.1';

/** 默认 HTTP 独立开发端口号（严格与线上 30186 隔离）。 */
const DEFAULT_SERVE_PORT = 30086;

/**
 * 解析服务端命令行启动参数（支持 `serve` 位置子命令与 `version` / `--version` 版本查询）。
 * 调用方：由本文件 runServe、startServeMain 及回归自检探针调用。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {{
 *   readonly dataDir: string,
 *   readonly configPath?: string,
 *   readonly dbPath?: string,
 *   readonly host: string,
 *   readonly hostExplicit: boolean,
 *   readonly port: number,
 *   readonly showVersion: boolean,
 * }} 解析后的服务启动配置。
 */
export function parseServeArgs(argv) {

  //==========================================================
  //  1. 解析命令行命名参数与位置子命令
  //==========================================================
  const parsed = util.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      data: { type: 'string' },                  /** 数据目录路径 */
      config: { type: 'string' },                /** 可选显式 config.yaml 路径 */
      db: { type: 'string' },                    /** 可选 SQLite 数据库文件路径 */
      host: { type: 'string' },                  /** 监听主机地址 */
      port: { type: 'string' },                  /** 监听端口号 */
      version: { type: 'boolean', short: 'v' },  /** 输出版本信息并退出 0 */
    },
  });

  //==========================================================
  //  2. 识别版本查询、规整数据目录与监听主机并校验端口范围
  //==========================================================
  const showVersion = parsed.values.version === true || parsed.positionals[0] === 'version';
  let dataDir = mainEntry.DEFAULT_DATA_DIR;                                    // 生效的数据目录路径
  if (parsed.values.data !== undefined && parsed.values.data.length > 0) {
    dataDir = parsed.values.data;
  }
  let host = DEFAULT_SERVE_HOST;                                               // 生效的监听主机地址
  let hostExplicit = false;                                                    // 命令行是否显式传入 --host
  if (parsed.values.host !== undefined && parsed.values.host.trim().length > 0) {
    host = parsed.values.host.trim();
    hostExplicit = true;
  }
  let port = DEFAULT_SERVE_PORT;                                               // 生效的监听端口号
  if (parsed.values.port !== undefined) {
    const parsedPort = Number(parsed.values.port);
    // 严格拦截非整数或越界端口号，防止底层 Fastify 抛出模糊绑定异常。
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new Error(`非法端口号：${parsed.values.port}`);
    }
    port = parsedPort;
  }

  return {
    dataDir,
    configPath: parsed.values.config,
    dbPath: parsed.values.db,
    host,
    hostExplicit,
    port,
    showVersion,
  };
}

/**
 * 格式化服务端版本号输出行（供 `version` 与 `--version` 子命令打印）。
 * 调用方：由本文件 startServeMain 及回归自检探针调用。
 * @returns {string} 标准版本号输出行（形如 `jimubots v0.8.047`）。
 */
export function formatServeVersionLine() {
  return `jimubots v${configParser.readPackageVersion()}`;
}

/**
 * 启动 HTTP 服务并输出实际监听基址横幅。
 * 调用方：由本文件 startServeMain 及端到端自检探针调用。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {Promise<import('./Bus.ts').JimuApp>} 启动就绪的 JimuApp 实例。
 */
export async function runServe(argv) {

  //==========================================================
  //  1. 解析启动参数并内联解析生效的监听主机（显式 --host 优先，否则回读 config.yaml）
  //==========================================================
  const opts = parseServeArgs(argv);                                           // 解析后的服务监听配置
  let effectiveHost = opts.host;                                               // 最终生效的 HTTP 监听主机
  if (!opts.hostExplicit) {
    let targetConfigPath = path.join(path.resolve(opts.dataDir), 'config.yaml');
    if (opts.configPath !== undefined && opts.configPath.trim().length > 0) {
      targetConfigPath = path.resolve(opts.configPath);
    }
    const configuredHost = configParser.readServerHostFromConfig(targetConfigPath);
    if (configuredHost !== undefined) {
      effectiveHost = configuredHost;
    }
  }

  //==========================================================
  //  2. 调用 createApp 装配三大骨架与全部内置业务插件并开启 HTTP 监听
  //==========================================================
  const app = await mainEntry.createApp({
    dataDir: opts.dataDir,
    configPath: opts.configPath,
    dbPath: opts.dbPath,
    argv,
    webApi: {
      enabled: true,
      host: effectiveHost,
      port: opts.port,
      autoListen: true,
    },
  });

  //==========================================================
  //  3. 经总线 ReadVal 读取实际监听地址（兼容 port=0 随机端口）并打印横幅
  //==========================================================
  const baseUrl = app.bus.ReadVal({
    from: 'serve',
    plugin: 'webApi',
    key: 'baseUrl',
    reason: '读取 HTTP 服务实际监听地址并打印启动横幅',
  });
  console.log(`[jimu] HTTP 服务已启动：${baseUrl}`);
  return app;
}

/**
 * CLI 进程入口：优先响应 `version`/`--version` 快速退出，否则启动 HTTP 服务并托管信号停机。
 * @returns {Promise<void>} 服务启动或版本输出完成承诺。
 */
async function startServeMain() {
  const rawArgv = process.argv.slice(2);                                       // 命令行原始参数切片
  const preOpts = parseServeArgs(rawArgv);                                     // 预解析后的参数配置
  if (preOpts.showVersion) {
    console.log(formatServeVersionLine());
    process.exit(0);
    return;
  }

  const app = await runServe(rawArgv);                                         // 已启动并绑定端口的 JimuApp 实例
  let closing = false;                                                         // 幂等停机标记，二次信号立即强退
  /**
   * 幂等响应 SIGINT/SIGTERM 退出信号，优雅释放所有插件与数据库连接后退出进程。
   * @returns {void} 无返回值。
   */
  const handleShutdown = () => {
    // 收到第二次 SIGINT/SIGTERM 时不再等待优雅退出，立即非零退出防止停机挂死。
    if (closing) {
      console.error('[jimu] 收到第二次退出信号，立即强制退出');
      process.exit(1);
    }

    closing = true;
    void app.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);
}

//==========================================================
//  直接运行入口：判定主模块（兼容 Bun 源码直跑与单文件编译二进制）并托管信号停机
//==========================================================
let isDirectEntry = import.meta.main;                                          // 是否作为进程入口直接执行
if (!isDirectEntry && typeof process.argv[1] === 'string' && process.argv[1].length > 0) {
  try {
    isDirectEntry = path.resolve(process.argv[1]) === path.resolve(url.fileURLToPath(import.meta.url));
  } catch {
    isDirectEntry = false;
  }
}

if (isDirectEntry) {
  startServeMain().catch((/** HTTP 服务启动失败异常 @type {unknown} */ error) => {
    // 兜底捕获服务启动失败异常并打印简洁中文错误后非零退出。
    let detail = String(error);                                                // 格式化后的启动错误摘要
    if (error instanceof Error) {
      detail = error.message;
    }
    console.error(`[jimu] HTTP 服务启动失败：${detail}`);
    process.exit(1);
  });
}
