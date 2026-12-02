// @ts-check
/**
 * 积木 AI HTTP 服务独立启动入口：
 * 解析 --data / --config / --host / --port（默认 127.0.0.1:30086，严禁默认占用线上 30186），
 * 装配全套骨架、Store 与 ch_web_api 并对外提供完整前后端服务。
 */
import * as util from 'node:util';
import * as mainMod from './Main.js';

/** 默认 HTTP 监听主机。 */
const DEFAULT_SERVE_HOST = '127.0.0.1';

/** 默认 HTTP 独立开发端口号（严格与线上 30186 隔离）。 */
const DEFAULT_SERVE_PORT = 30086;

/**
 * 解析服务端命令行启动参数。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {{
 *   readonly dataDir: string,
 *   readonly configPath?: string,
 *   readonly dbPath?: string,
 *   readonly host: string,
 *   readonly port: number,
 * }} 解析后的服务启动配置。
 */
export function parseServeArgs(argv) {
  const parsed = util.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      data: { type: 'string' },      /** 数据目录路径 */
      config: { type: 'string' },    /** 可选显式 config.yaml 路径 */
      db: { type: 'string' },        /** 可选 SQLite 数据库文件路径 */
      host: { type: 'string' },      /** 监听主机地址 */
      port: { type: 'string' },      /** 监听端口号 */
    },
  });

  let dataDir = mainMod.DEFAULT_DATA_DIR;
  if (parsed.values.data !== undefined && parsed.values.data.length > 0) {
    dataDir = parsed.values.data;
  }
  let host = DEFAULT_SERVE_HOST;
  if (parsed.values.host !== undefined && parsed.values.host.length > 0) {
    host = parsed.values.host;
  }
  let port = DEFAULT_SERVE_PORT;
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
    port,
  };
}

/**
 * 启动 HTTP 服务并绑定优雅退出信号。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {Promise<import('./Bus.ts').JimuApp>} 启动就绪的 JimuApp 实例。
 */
export async function runServe(argv) {
  const opts = parseServeArgs(argv);
  const app = await mainMod.createApp({
    dataDir: opts.dataDir,
    configPath: opts.configPath,
    dbPath: opts.dbPath,
    argv,
    webApi: {
      enabled: true,
      host: opts.host,
      port: opts.port,
      autoListen: true,
    },
  });

  const baseUrl = app.bus.readVal({
    from: 'serve',
    plugin: 'webApi',
    key: 'baseUrl',
    reason: '读取 HTTP 服务实际监听地址并打印启动横幅',
  });
  console.log(`[jimu] HTTP 服务已启动：${baseUrl}`);
  return app;
}

if (import.meta.main) {
  runServe(process.argv.slice(2))
    .then((app) => {
      let closing = false;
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
    })
    .catch((/** @type {unknown} */ error) => {
      // 兜底捕获服务启动失败异常并打印简洁中文错误后非零退出。
      let detail = String(error);
      if (error instanceof Error) {
        detail = error.message;
      }
      console.error(`[jimu] HTTP 服务启动失败：${detail}`);
      process.exit(1);
    });
}
