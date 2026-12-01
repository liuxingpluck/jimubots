/**
 * 积木AI独立知识库服务 CLI 启动入口（`:30187`）：
 * 支持 `version` 与 `serve --data <dir> [--host 127.0.0.1] [--port 30187] [--token <token>]`；
 * 未显式指定 `--token` 时可只读复用 `<dataDir>/config.yaml` 中的 `server.token`（绝不打印令牌）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import * as serverMod from './Server.ts';
import * as storeMod from './Store.ts';

/** 默认数据目录名称（与主仓隔离策略一致）。 */
export const DEFAULT_KNOWLEDGE_DATA_DIR = 'jimubotsData';

/** 解析后的知识库 CLI 启动参数。 */
export interface KnowledgeCliOptions {
  readonly command: 'version' | 'serve';    /** 子命令名称 */
  readonly dataDir: string;                 /** 知识库数据根目录路径 */
  readonly host: string;                    /** HTTP 监听主机地址 */
  readonly port: number;                    /** HTTP 监听端口 */
  readonly token: string;                   /** 显式传入的远端鉴权令牌（空串表示未显式指定） */
}

/** 知识库主流程运行时钩子（供自动化测试传入退出信号与捕获绑定端口）。 */
export interface RunKnowledgeMainOptions {
  readonly signal?: AbortSignal;                                          /** 可控中止信号 */
  readonly webDistDir?: string;                                           /** 可选静态前端目录覆盖路径 */
  readonly onStarted?: (info: { host: string; port: number }) => void;    /** 监听就绪回调 */
}

/**
 * 校验数据目录参数，禁止空串与目录穿越段 `..`（SEC-03）。
 * @param rawDataDir 原始 `--data` 参数值。
 * @returns 去空白后的安全目录文本。
 */
export function checkSafeKnowledgeDataDir(rawDataDir: string): string {
  const trimmedDir = rawDataDir.trim();
  if (trimmedDir.length === 0) {
    throw new Error('数据目录 --data 不能为空');
  }

  const dirSegments = trimmedDir.split(/[\\/]+/u);
  if (dirSegments.includes('..')) {
    throw new Error(`数据目录禁止包含穿越段 \`..\`：${trimmedDir}`);
  }
  return trimmedDir;
}

/**
 * 解析并校验端口号字符串（支持 0 作为测试随机端口）。
 * @param rawPort 原始端口字符串。
 * @returns 合法整数端口号（0..65535）。
 */
function parseKnowledgePort(rawPort: string): number {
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
 * 校验监听主机地址字符串（禁止空串与空白换行字符）。
 * @param rawHost 原始 host 字符串。
 * @returns 合法监听地址。
 */
function parseKnowledgeHost(rawHost: string): string {
  const trimmedHost = rawHost.trim();
  if (trimmedHost.length === 0 || /[\s\r\n]/u.test(trimmedHost)) {
    throw new Error(`非法监听地址 host：${rawHost}`);
  }
  return trimmedHost;
}

/**
 * 读取命令行成对参数值（支持 `--flag value` 与 `--flag=value`）。
 * @param input 参数数组、当前下标与参数名。
 * @returns 解析取值与推进后的新下标。
 */
function readCliFlagValue(input: {
  readonly argv: readonly string[];    /** 命令行参数数组 */
  readonly index: number;              /** 当前游标下标 */
  readonly flagName: string;           /** 目标参数名 */
}): { readonly value: string; readonly nextIndex: number } {
  const currentArg = input.argv[input.index] ?? '';
  const eqPrefix = `${input.flagName}=`;
  if (currentArg.startsWith(eqPrefix)) {
    return { value: currentArg.slice(eqPrefix.length), nextIndex: input.index };
  }

  const nextArg = input.argv[input.index + 1];
  if (nextArg === undefined) {
    throw new Error(`参数 ${input.flagName} 缺少对应取值`);
  }
  return { value: nextArg, nextIndex: input.index + 1 };
}

/**
 * 只读读取 `<dataDir>/config.yaml` 中的 `server.token` 供局域网/公网一致鉴权。
 * 绝不修改配置文件，也绝不将令牌输出到任何日志（SEC-02）。
 * @param dataDir 数据根目录路径。
 * @returns 复用令牌文本，缺失或解析失败返回空字符串。
 */
export function readServerTokenFromConfigYaml(dataDir: string): string {
  const configFilePath = path.join(path.resolve(dataDir), 'config.yaml');
  if (!fs.existsSync(configFilePath)) return '';

  try {
    const rawYamlText = fs.readFileSync(configFilePath, 'utf8');
    const parsedConfig: unknown = yaml.parse(rawYamlText);
    if (typeof parsedConfig !== 'object' || parsedConfig === null || Array.isArray(parsedConfig)) {
      return '';
    }

    const serverSection = (parsedConfig as Record<string, unknown>).server;
    if (typeof serverSection !== 'object' || serverSection === null || Array.isArray(serverSection)) {
      return '';
    }

    const rawServerToken = (serverSection as Record<string, unknown>).token;
    if (typeof rawServerToken !== 'string') return '';

    return rawServerToken.trim();
  } catch {
    return '';
  }
}

/**
 * 解析并一次性校验知识库独立服务命令行参数。
 * @param argv 命令行参数切片（不含运行时和脚本路径）。
 * @returns 强类型 CLI 启动配置。
 */
export function parseKnowledgeCliArgs(argv: readonly string[]): KnowledgeCliOptions {
  const firstArg = argv[0] ?? 'serve';
  if (firstArg === 'version' || firstArg === '--version' || firstArg === '-v') {
    return {
      command: 'version',                          /** 版本查询子命令 */
      dataDir: DEFAULT_KNOWLEDGE_DATA_DIR,         /** 默认数据目录 */
      host: serverMod.DEFAULT_KNOWLEDGE_HOST,      /** 默认回环主机 */
      port: serverMod.DEFAULT_KNOWLEDGE_PORT,      /** 默认知识库端口 */
      token: '',                                   /** 默认空令牌 */
    };
  }
  if (firstArg !== 'serve') {
    throw new Error(`不支持的子命令：${firstArg}（支持 version | serve）`);
  }

  let dataDir = DEFAULT_KNOWLEDGE_DATA_DIR;
  let host = serverMod.DEFAULT_KNOWLEDGE_HOST;
  let port = serverMod.DEFAULT_KNOWLEDGE_PORT;
  let token = '';

  for (let idx = 1; idx < argv.length; idx += 1) {
    const currentFlag = argv[idx] ?? '';
    if (currentFlag === '--data' || currentFlag.startsWith('--data=')) {
      const parsedFlag = readCliFlagValue({ argv, index: idx, flagName: '--data' });
      dataDir = checkSafeKnowledgeDataDir(parsedFlag.value);
      idx = parsedFlag.nextIndex;
      continue;
    }
    if (currentFlag === '--host' || currentFlag.startsWith('--host=')) {
      const parsedFlag = readCliFlagValue({ argv, index: idx, flagName: '--host' });
      host = parseKnowledgeHost(parsedFlag.value);
      idx = parsedFlag.nextIndex;
      continue;
    }
    if (currentFlag === '--port' || currentFlag.startsWith('--port=')) {
      const parsedFlag = readCliFlagValue({ argv, index: idx, flagName: '--port' });
      port = parseKnowledgePort(parsedFlag.value);
      idx = parsedFlag.nextIndex;
      continue;
    }
    if (currentFlag === '--token' || currentFlag.startsWith('--token=')) {
      const parsedFlag = readCliFlagValue({ argv, index: idx, flagName: '--token' });
      token = parsedFlag.value.trim();
      idx = parsedFlag.nextIndex;
      continue;
    }
    throw new Error(`未识别的命令行参数：${currentFlag}`);
  }

  return {
    command: 'serve',    /** 启动独立知识库 HTTP 服务 */
    dataDir,             /** 已校验的数据根目录 */
    host,                /** 监听主机地址（默认 127.0.0.1） */
    port,                /** 监听端口（默认 30187） */
    token,               /** 显式传入的远端访问令牌 */
  };
}

/**
 * 执行独立知识库主流程：处理 version 或启动 HTTP 服务并监听 SIGINT / SIGTERM 优雅退出。
 * @param argv 命令行参数切片。
 * @param runtimeOptions 可选生命周期钩子。
 * @returns 进程退出码（0 正常，2 参数错误）。
 */
export async function runKnowledgeMain(
  argv: readonly string[],
  runtimeOptions: RunKnowledgeMainOptions = {},
): Promise<number> {
  let cliOptions: KnowledgeCliOptions;
  try {
    cliOptions = parseKnowledgeCliArgs(argv);
  } catch (parseError: unknown) {
    let errorMessage = String(parseError);
    if (parseError instanceof Error) {
      errorMessage = parseError.message;
    }
    console.error(`参数错误：${errorMessage}`);
    return 2;
  }

  if (cliOptions.command === 'version') {
    console.log(`${serverMod.KNOWLEDGE_SERVICE_NAME} v${serverMod.KNOWLEDGE_VERSION}`);
    return 0;
  }

  //M 仅当命令行未显式指定 --token 时，只读回落复用 <dataDir>/config.yaml 的 server.token。
  let resolvedToken = cliOptions.token;
  if (resolvedToken.length === 0) {
    resolvedToken = readServerTokenFromConfigYaml(cliOptions.dataDir);
  }

  const kbStore = new storeMod.KnowledgeStore({ dataDir: cliOptions.dataDir });

  let triggerGracefulStop: (() => void) | undefined;
  const kbServer = new serverMod.KnowledgeServer({
    store: kbStore,
    host: cliOptions.host,
    port: cliOptions.port,
    token: resolvedToken,
    dataDirName: path.basename(path.resolve(cliOptions.dataDir)),
    webDistDir: runtimeOptions.webDistDir,
    onShutdownRequested: () => {
      triggerGracefulStop?.();
    },
  });

  const listenInfo = await kbServer.start();
  //G 日志绝不输出令牌值，仅打印监听地址与数据库文件路径（SEC-02）。
  console.log(
    `积木AI知识库服务已启动：http://${listenInfo.host}:${String(listenInfo.port)}/ （存储：${kbStore.getDbFilePath()}）`,
  );
  runtimeOptions.onStarted?.(listenInfo);

  await new Promise<void>((resolveStop) => {
    let settled = false;
    const stopOnce = (): void => {
      if (settled) return;

      settled = true;
      process.removeListener('SIGINT', stopOnce);
      process.removeListener('SIGTERM', stopOnce);
      resolveStop();
    };
    triggerGracefulStop = stopOnce;

    if (runtimeOptions.signal !== undefined) {
      if (runtimeOptions.signal.aborted) {
        stopOnce();
        return;
      }
      runtimeOptions.signal.addEventListener('abort', stopOnce, { once: true });
    }
    process.once('SIGINT', stopOnce);
    process.once('SIGTERM', stopOnce);
  });

  await kbServer.close();
  return 0;
}

/**
 * 判断当前模块是否作为独立进程入口直接执行。
 * @returns 直接运行返回 true。
 */
function isDirectEntry(): boolean {
  const entryScript = process.argv[1];
  if (entryScript === undefined) return false;

  return path.resolve(entryScript) === path.resolve(import.meta.filename);
}

if (isDirectEntry()) {
  const exitCode = await runKnowledgeMain(process.argv.slice(2));
  process.exit(exitCode);
}
