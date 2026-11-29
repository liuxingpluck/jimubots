/**
 * 积木AI工作台（清单版）独立命令行启动入口：
 * 支持 `version` 与 `serve [--data <dir>] [--host 127.0.0.1] [--port 30184] [--token <token>] [--import <file>]`。
 */
import * as path from 'node:path';
import * as mainSyncMod from './MainSync.ts';
import * as security from './Security.ts';
import * as serverMod from './Server.ts';
import * as taskStoreMod from './TaskStore.ts';

/** 默认数据目录名（与 JimuBots 主仓隔离策略对齐）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';

/** 解析后的 CLI 启动参数。 */
export interface WorkbenchCliOptions {
  readonly command: 'version' | 'serve';    /** 子命令名称 */
  readonly dataDir: string;                 /** 任务数据目录路径 */
  readonly host: string;                    /** HTTP 监听地址 */
  readonly port: number;                    /** HTTP 监听端口 */
  readonly token: string;                   /** 远端访问固定鉴权令牌 */
  readonly importFile?: string;             /** 启动前可选只读导入的 JSON 副本路径 */
  readonly mainApiUrl?: string;             /** 可选 JimuBots 主服务 /api/tasks 接口地址 */
}

/** 运行时生命周期钩子（供自动化测试传入中止信号并捕获启动地址）。 */
export interface RunWorkbenchOptions {
  readonly signal?: AbortSignal;                                          /** 可控退出信号 */
  readonly webDistDir?: string;                                           /** 可选覆盖静态前端目录 */
  readonly mainApiUrl?: string;                                           /** 可选覆盖主服务 /api/tasks 地址 */
  readonly autoSyncMain?: boolean;                                        /** 启动时是否自动探测并同步主服务（默认 true） */
  readonly onStarted?: (info: { host: string; port: number }) => void;    /** 监听就绪回调 */
}

/**
 * 解析并校验端口号字符串。
 * @param rawPort 原始端口字符串。
 * @returns 合法端口号（0..65535）。
 */
function parsePortNumber(rawPort: string): number {
  const trimmedPort = rawPort.trim();
  if (!/^\d+$/u.test(trimmedPort)) {
    throw new Error(`非法端口参数：${rawPort}`);
  }

  const parsedPort = Number(trimmedPort);
  if (parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`端口超出 0~65535 允许范围：${rawPort}`);
  }

  return parsedPort;
}

/**
 * 校验监听主机字符串（禁止空白或换行）。
 * @param rawHost 原始 host 参数。
 * @returns 合法 host 字符串。
 */
function parseHostString(rawHost: string): string {
  const trimmedHost = rawHost.trim();
  if (trimmedHost.length === 0 || /[\s\r\n]/u.test(trimmedHost)) {
    throw new Error(`非法监听地址 host：${rawHost}`);
  }

  return trimmedHost;
}

/**
 * 读取命令行成对参数值（支持 `--flag value` 与 `--flag=value`）。
 * @param argv 参数数组。
 * @param index 当前下标。
 * @param flagName 参数名。
 * @returns 参数值与推进后的下标。
 */
function readFlagValue(argv: readonly string[], index: number, flagName: string): { value: string; nextIndex: number } {
  const currentArg = argv[index] ?? '';
  const eqPrefix = `${flagName}=`;
  if (currentArg.startsWith(eqPrefix)) {
    return { value: currentArg.slice(eqPrefix.length), nextIndex: index };
  }

  const nextArg = argv[index + 1];
  if (nextArg === undefined) {
    throw new Error(`参数 ${flagName} 缺少对应取值`);
  }

  return { value: nextArg, nextIndex: index + 1 };
}

/**
 * 解析并一次性校验工作台命令行参数。
 * @param argv 命令行参数切片（不含运行时和脚本路径）。
 * @returns 强类型 CLI 启动配置。
 */
export function parseWorkbenchCliArgs(argv: readonly string[]): WorkbenchCliOptions {
  const firstArg = argv[0] ?? 'serve';
  if (firstArg === 'version' || firstArg === '--version' || firstArg === '-v') {
    return {
      command: 'version',                     /** 版本查询子命令 */
      dataDir: DEFAULT_DATA_DIR,              /** 默认数据目录 */
      host: serverMod.DEFAULT_WORKBENCH_HOST, /** 默认回环监听地址 */
      port: serverMod.DEFAULT_WORKBENCH_PORT, /** 默认独立工作台端口 */
      token: '',                              /** 默认空令牌 */
    };
  }
  if (firstArg !== 'serve') {
    throw new Error(`不支持的子命令：${firstArg}（支持 version | serve）`);
  }

  let dataDir = DEFAULT_DATA_DIR;
  let host = serverMod.DEFAULT_WORKBENCH_HOST;
  let port = serverMod.DEFAULT_WORKBENCH_PORT;
  let token = '';
  let importFile: string | undefined;
  let mainApiUrl: string | undefined;

  for (let idx = 1; idx < argv.length; idx += 1) {
    const tokenArg = argv[idx] ?? '';
    if (tokenArg === '--data' || tokenArg.startsWith('--data=')) {
      const parsed = readFlagValue(argv, idx, '--data');
      dataDir = security.checkSafeDataDir(parsed.value);
      idx = parsed.nextIndex;
      continue;
    }
    if (tokenArg === '--host' || tokenArg.startsWith('--host=')) {
      const parsed = readFlagValue(argv, idx, '--host');
      host = parseHostString(parsed.value);
      idx = parsed.nextIndex;
      continue;
    }
    if (tokenArg === '--port' || tokenArg.startsWith('--port=')) {
      const parsed = readFlagValue(argv, idx, '--port');
      port = parsePortNumber(parsed.value);
      idx = parsed.nextIndex;
      continue;
    }
    if (tokenArg === '--token' || tokenArg.startsWith('--token=')) {
      const parsed = readFlagValue(argv, idx, '--token');
      token = parsed.value.trim();
      idx = parsed.nextIndex;
      continue;
    }
    if (tokenArg === '--import' || tokenArg.startsWith('--import=')) {
      const parsed = readFlagValue(argv, idx, '--import');
      importFile = parsed.value.trim();
      idx = parsed.nextIndex;
      continue;
    }
    if (tokenArg === '--main-api' || tokenArg.startsWith('--main-api=')) {
      const parsed = readFlagValue(argv, idx, '--main-api');
      mainApiUrl = security.resolveSafeMainApiTasksUrl(parsed.value);
      idx = parsed.nextIndex;
      continue;
    }
    throw new Error(`未识别的命令行参数：${tokenArg}`);
  }

  return {
    command: 'serve',    /** 启动 HTTP 服务子命令 */
    dataDir,             /** 解析并校验后的数据目录 */
    host,                /** 监听主机地址（默认 127.0.0.1） */
    port,                /** 监听端口（默认 30184） */
    token,               /** 远端访问固定令牌 */
    importFile,          /** 可选启动前只读导入文件 */
    mainApiUrl,          /** 可选主服务 tasks 接口地址 */
  };
}

/**
 * 执行独立工作台主流程：处理 version 或启动 HTTP 服务并监听退出信号。
 * @param argv 命令行参数切片。
 * @param runtimeOptions 可选生命周期与静态路径钩子。
 * @returns 进程退出码（0 正常，2 参数错误）。
 */
export async function runWorkbenchMain(
  argv: readonly string[],
  runtimeOptions: RunWorkbenchOptions = {},
): Promise<number> {
  let cliOptions: WorkbenchCliOptions;
  try {
    cliOptions = parseWorkbenchCliArgs(argv);
  } catch (parseError: unknown) {
    let errorText = String(parseError);
    if (parseError instanceof Error) {
      errorText = parseError.message;
    }
    console.error(`参数错误：${errorText}`);
    return 2;
  }

  if (cliOptions.command === 'version') {
    console.log(`jimubots-workbench v${serverMod.WORKBENCH_VERSION}`);
    return 0;
  }

  const taskStore = new taskStoreMod.TaskStore(cliOptions.dataDir);
  if (cliOptions.importFile !== undefined && cliOptions.importFile !== '') {
    const imported = taskStore.importFromReadOnlyFile(cliOptions.importFile, 'merge');
    const summaryText = `已只读导入 ${String(imported.importedCount)} 条，共 ${String(imported.totalCount)} 条`;
    console.log(`${summaryText}（rev=${String(imported.revision)}）`);
  }

  const targetMainApiUrl = runtimeOptions.mainApiUrl ?? cliOptions.mainApiUrl;
  let initialMainSyncOnline = false;
  if (runtimeOptions.autoSyncMain !== false) {
    try {
      const startupSync = await mainSyncMod.syncWithMainTasksService(taskStore, {
        mainApiUrl: targetMainApiUrl,
        timeoutMs: 1200,
      });
      initialMainSyncOnline = startupSync.online;
      if (startupSync.online && startupSync.synced) {
        console.log(`${startupSync.message}（${startupSync.mainApiUrl}）`);
      }
    } catch {
      initialMainSyncOnline = false;
    }
  }

  const workbenchServer = new serverMod.WorkbenchServer(taskStore, {
    host: cliOptions.host,
    port: cliOptions.port,
    token: cliOptions.token,
    dataDirName: path.basename(path.resolve(cliOptions.dataDir)),
    webDistDir: runtimeOptions.webDistDir,
    mainApiUrl: targetMainApiUrl,
    initialMainSyncOnline,
  });

  const listenInfo = await workbenchServer.start();
  console.log(
    `积木AI工作台（清单版）已启动：http://${listenInfo.host}:${String(listenInfo.port)}/ （数据目录：${taskStore.getFilePath()}）`,
  );
  runtimeOptions.onStarted?.(listenInfo);

  await new Promise<void>((resolveStop) => {
    let settled = false;
    const triggerStop = (): void => {
      if (settled) return;

      settled = true;
      resolveStop();
    };
    if (runtimeOptions.signal !== undefined) {
      if (runtimeOptions.signal.aborted) {
        triggerStop();
        return;
      }
      runtimeOptions.signal.addEventListener('abort', triggerStop, { once: true });
    }
    process.once('SIGINT', triggerStop);
    process.once('SIGTERM', triggerStop);
  });

  await workbenchServer.close();
  return 0;
}

/**
 * 判断当前模块是否作为进程主入口直接执行。
 * @returns 直接运行返回 true。
 */
function isDirectEntry(): boolean {
  const entryScript = process.argv[1];
  if (entryScript === undefined) return false;

  return path.resolve(entryScript) === path.resolve(import.meta.filename);
}

if (isDirectEntry()) {
  const exitCode = await runWorkbenchMain(process.argv.slice(2));
  process.exit(exitCode);
}
