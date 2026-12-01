/**
 * JimuBots 一键安全热发布脚本（#788 桌面壳自动试跑换版配套工具）：
 * 1. 复用 scripts/Build.ts 编译单文件后端二进制；
 * 2. 写入 <dataDir>/updates/jimubots-server(.exe).tmp → 计算 SHA-256 → 原子重命名并生成 pending.json；
 * 3. 自动轮询 http://127.0.0.1:30186/api/health 确认壳子完成试跑换版并回显新版本号与耗时。
 *
 * 用法：bun scripts/Release_Hot.ts [--data <dir>] [--port <port>] [--target <bun目标>] [--skip-checks] [--no-wait]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import * as buildMod from './Build.ts';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认主服务本地回环地址与端口。 */
const LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_MAIN_PORT = 30186;

/** 单文件后端二进制基名与热更新清单文件名。 */
const SERVER_BINARY_STEM = 'jimubots-server';
const PENDING_MANIFEST_FILE = 'pending.json';
const FAILED_MANIFEST_FILE = 'failed.json';
const LAST_ERROR_FILE = 'last-error.txt';

/** 默认等待壳子换版与探测轮询节奏（毫秒）。 */
const DEFAULT_WAIT_TIMEOUT_SECONDS = 35;
const NO_SHELL_GRACE_SECONDS = 5;
const POLL_INTERVAL_MS = 400;
const HEALTH_REQUEST_TIMEOUT_MS = 1500;

/** 一键热发布 CLI 帮助信息。 */
const RELEASE_HOT_USAGE = [
  '用法：',
  '  bun scripts/Release_Hot.ts [--data <dir>] [--port <port>] [--target <bun目标>] [--skip-checks] [--no-wait]',
  '',
  '参数：',
  '  --data <dir>     指定数据根目录（默认 JIMUBOTS_DATA_DIR 或 ../JimuBots/jimubotsData，严禁 C 盘与旧数据目录）',
  '  --port <port>    指定主服务健康探测端口（默认读取 <dataDir>/config.yaml 或 30186）',
  '  --target <name>  可选 Bun 交叉编译目标（如 bun-windows-x64）',
  '  --skip-checks    跳过构建前 ESLint / 骨架 / tsc 静态门禁',
  '  --timeout <sec>  等待壳子换版超时时间（秒，默认 35）',
  '  --no-wait        仅写入 updates/ 热更新包并立即退出，不轮询壳子换版结果',
  '  -h, --help       显示本帮助信息',
].join('\n');

/** 解析后的热发布 CLI 参数。 */
export interface ReleaseHotCliOptions {
  readonly dataDir: string;                                  /** 校验通过的目标数据根目录绝对路径 */
  readonly port: number | undefined;                         /** 可选显式覆盖的探测端口 */
  readonly target: Bun.Build.CompileTarget | undefined;      /** 可选 Bun 编译目标 */
  readonly skipChecks: boolean;                              /** 是否跳过构建前静态门禁 */
  readonly waitForSwap: boolean;                             /** 是否等待运行中壳子完成试跑换版 */
  readonly timeoutSeconds: number;                           /** 等待换版的总超时时间（秒） */
  readonly showHelp: boolean;                                /** 是否请求打印帮助文案 */
}

/** 写入 `<dataDir>/updates/pending.json` 的清单载荷（与壳子 supervisor.rs 协议一致）。 */
export interface PendingHotManifest {
  readonly binaryName: string;    /** 平台对应的后端可执行文件名 */
  readonly sha256: string;        /** 新版二进制小写 64 位 SHA-256 摘要 */
  readonly version: string;       /** 新版语义化版本号 */
  readonly buildId: string;       /** 本次热构建唯一标识 */
  readonly sizeBytes: number;     /** 二进制文件精确字节数 */
  readonly createdAt: string;     /** 清单生成 ISO 时间戳 */
}

/** `parseReleaseHotArgs` 单对象入参（遵循 `#783` 对象型入参规范）。 */
export interface ParseReleaseHotArgsInput {
  readonly args: readonly string[];    /** 命令行参数切片（不含运行时与脚本路径） */
  readonly repoRoot?: string;          /** 可选仓库根目录覆盖 */
}

/** `getSafeHotDataDir` 单对象入参。 */
export interface ResolveHotDataDirInput {
  readonly rawDataDir: string;    /** 原始数据目录输入 */
  readonly repoRoot: string;      /** 仓库根目录绝对路径 */
}

/** `resolveTargetPort` 单对象入参。 */
export interface ResolveTargetPortInput {
  readonly cliPort: number | undefined;    /** CLI 显式指定的端口号 */
  readonly dataDir: string;                /** 已校验的数据根目录 */
}

/** `writeAtomicFile` 单对象入参。 */
export interface WriteAtomicFileInput {
  readonly targetPath: string;    /** 最终目标文件路径 */
  readonly content: string;       /** 写入的 UTF-8 文本内容 */
}

/** `stageHotUpdateFiles` 单对象入参。 */
export interface StageHotUpdateFilesInput {
  readonly dataDir: string;                                  /** 数据根目录 */
  readonly target: Bun.Build.CompileTarget | undefined;      /** 可选 Bun 编译目标 */
  readonly skipChecks: boolean;                              /** 是否跳过构建前静态检查 */
  readonly repoRoot?: string;                                /** 可选仓库根目录覆盖 */
}

/** 阶段性热更新包落盘结果。 */
export interface StagedHotUpdateResult {
  readonly updatesDir: string;             /** updates 目录绝对路径 */
  readonly binaryPath: string;             /** 已原子落位的待换版二进制路径 */
  readonly pendingJsonPath: string;        /** 已原子落位的 pending.json 路径 */
  readonly manifest: PendingHotManifest;   /** 热更新描述清单 */
  readonly buildElapsedSeconds: string;    /** 编译耗时（秒） */
}

/** `waitForShellSwap` 单对象入参。 */
export interface WaitForShellSwapInput {
  readonly updatesDir: string;             /** updates 目录绝对路径 */
  readonly port: number;                   /** 主服务回环探测端口 */
  readonly manifest: PendingHotManifest;   /** 本次发布的清单对象 */
  readonly wasRunningInitially: boolean;   /** 发布前主服务是否已在线 */
  readonly timeoutSeconds: number;         /** 最大等待秒数 */
}

/** 壳子热换版轮询结论。 */
export interface ShellSwapOutcome {
  readonly swapped: boolean;               /** 运行中壳子是否已消费并完成换版 */
  readonly healthVersion: string;          /** 换版后 `/api/health` 回显的版本号 */
  readonly swapElapsedSeconds: string;     /** 等待壳子换版耗时（秒） */
  readonly message: string;                /** 可读中文结果提示 */
}

/** `runReleaseHot` 单对象入参。 */
export interface RunReleaseHotInput {
  readonly options: ReleaseHotCliOptions;    /** 解析后的热发布参数 */
  readonly repoRoot?: string;                /** 可选仓库根目录覆盖 */
}

/** 健康探针解析结果。 */
interface HealthCheckResult {
  readonly healthy: boolean;    /** 是否返回 HTTP 200 且 ok 为 true */
  readonly version: string;     /** 响应体中的版本号字段 */
}

/**
 * 判断未知值是否为普通键值记录对象。
 * @param value 待判定值。
 * @returns 非 null 且非数组的对象返回 true。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;

  return !Array.isArray(value);
}

/**
 * 异步休眠指定毫秒数。
 * @param delayMs 等待毫秒数。
 * @returns 等待结束后的 Promise。
 */
function sleepMs(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

/**
 * 计算文件内容的流式 SHA-256 十六进制摘要（小写 64 位）。
 * @param filePath 目标文件路径。
 * @returns 小写十六进制 SHA-256 摘要。
 */
export function getFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(65536);
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 获取当前发布目标应使用的二进制文件名。
 * @param target 可选 Bun 交叉编译目标。
 * @returns `jimubots-server.exe` 或 `jimubots-server`。
 */
function getTargetBinaryName(target: Bun.Build.CompileTarget | undefined): string {
  if (target !== undefined) {
    if (target.includes('windows')) return `${SERVER_BINARY_STEM}.exe`;

    return SERVER_BINARY_STEM;
  }
  if (process.platform === 'win32') return `${SERVER_BINARY_STEM}.exe`;

  return SERVER_BINARY_STEM;
}

/**
 * 从 `jimubots version` 输出中提取语义化版本号文本。
 * @param versionOutput 编译自检输出（如 `jimubots v0.8.0`）。
 * @returns 清理后的版本号字符串。
 */
function extractVersionText(versionOutput: string): string {
  const matched = /v(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)/u.exec(versionOutput);
  if (matched !== null && matched[1] !== undefined) return matched[1];

  return '0.8.0';
}

/**
 * 基于当前 UTC 时间戳与 SHA-256 前缀生成唯一构建标识。
 * @param sha256 文件 SHA-256 摘要。
 * @returns 形如 `20261124T133000Z-a1b2c3d4` 的 buildId。
 */
function createBuildId(sha256: string): string {
  const isoCompact = new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '');
  const shortHash = sha256.slice(0, 8);
  return `${isoCompact}-${shortHash}`;
}

/**
 * 推导默认热发布数据目录（优先 `JIMUBOTS_DATA_DIR`，否则 `../../JimuBots/jimubotsData`，绝不硬编码盘符或用户目录）。
 * @param repoRoot 仓库根目录绝对路径。
 * @returns 默认数据根目录绝对路径。
 */
function getDefaultHotDataDir(repoRoot: string): string {
  const envDir = process.env.JIMUBOTS_DATA_DIR?.trim();
  if (envDir !== undefined && envDir.length > 0) return envDir;

  return path.resolve(repoRoot, '..', '..', 'JimuBots', 'jimubotsData');
}

/**
 * 校验并解析热发布数据目录，拦截 `..` 目录穿越、系统 `C:` 盘及受保护旧版目录。
 * @param input 数据目录输入与仓库根目录。
 * @returns 校验通过的绝对路径。
 */
export function getSafeHotDataDir(input: ResolveHotDataDirInput): string {
  const trimmed = input.rawDataDir.trim();
  if (trimmed.length === 0) {
    throw new Error('数据目录 --data 不能为空字符串');
  }

  const rawSegments = trimmed.split(/[\\/]+/u);
  if (rawSegments.includes('..')) {
    throw new Error(`路径安全护栏拦截：--data 禁止包含目录穿越段 \`..\`（${trimmed}）`);
  }

  const resolved = path.resolve(input.repoRoot, trimmed);
  const blocked = buildMod.getBlockedOutReason(trimmed, resolved, input.repoRoot);
  if (blocked !== undefined) {
    throw new Error(blocked);
  }
  return resolved;
}

/**
 * 校验并解析正整数端口号。
 * @param rawPort 原始端口字符串。
 * @returns 1~65535 合法整数端口。
 */
function parsePositivePort(rawPort: string): number {
  const trimmed = rawPort.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`--port 必须为正整数：${rawPort}`);
  }
  const parsed = Number(trimmed);
  if (parsed < 1 || parsed > 65535) {
    throw new Error(`--port 超出合法范围 1~65535：${String(parsed)}`);
  }
  return parsed;
}

/**
 * 校验并解析超时间隔（秒）。
 * @param rawSeconds 原始秒数字符串。
 * @returns 正整数秒数。
 */
function parseTimeoutSeconds(rawSeconds: string): number {
  const trimmed = rawSeconds.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`--timeout 必须为正整数（秒）：${rawSeconds}`);
  }
  const parsed = Number(trimmed);
  if (parsed < 1 || parsed > 600) {
    throw new Error(`--timeout 必须在 1~600 秒之间：${String(parsed)}`);
  }
  return parsed;
}

/**
 * 解析 `scripts/Release_Hot.ts` 命令行参数并完成入口校验。
 * @param input CLI 参数切片与可选仓库根目录。
 * @returns 规范化后的热发布参数对象。
 */
export function parseReleaseHotArgs(input: ParseReleaseHotArgsInput): ReleaseHotCliOptions {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  let rawDataDir = getDefaultHotDataDir(repoRoot);
  let port: number | undefined;
  let target: Bun.Build.CompileTarget | undefined;
  let skipChecks = false;
  let waitForSwap = true;
  let timeoutSeconds = DEFAULT_WAIT_TIMEOUT_SECONDS;
  let showHelp = false;

  const args = input.args;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      showHelp = true;
      continue;
    }
    if (arg === '--no-wait') {
      waitForSwap = false;
      continue;
    }
    if (arg === '--skip-checks' || arg === '--skip_checks') {
      skipChecks = true;
      continue;
    }
    if (arg.startsWith('--skip-checks=') || arg.startsWith('--skip_checks=')) {
      const val = arg.split('=')[1] ?? '';
      skipChecks = val === 'yes' || val === 'true' || val === '1';
      continue;
    }
    if (arg === '--data') {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--data 后面必须指定数据目录');
      }
      rawDataDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--data=')) {
      rawDataDir = arg.slice('--data='.length);
      continue;
    }
    if (arg === '--port') {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--port 后面必须指定端口号');
      }
      port = parsePositivePort(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=')) {
      port = parsePositivePort(arg.slice('--port='.length));
      continue;
    }
    if (arg === '--target') {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--target 后面必须指定编译目标');
      }
      target = next as Bun.Build.CompileTarget;
      i += 1;
      continue;
    }
    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length) as Bun.Build.CompileTarget;
      continue;
    }
    if (arg === '--timeout') {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--timeout 后面必须指定秒数');
      }
      timeoutSeconds = parseTimeoutSeconds(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      timeoutSeconds = parseTimeoutSeconds(arg.slice('--timeout='.length));
      continue;
    }

    throw new Error(`不支持的热发布参数：${arg}`);
  }

  const dataDir = getSafeHotDataDir({ rawDataDir, repoRoot });
  return {
    dataDir,          /** 已校验的目标数据根目录 */
    port,             /** 可选覆盖探测端口 */
    target,           /** 可选交叉编译目标 */
    skipChecks,       /** 是否跳过静态检查 */
    waitForSwap,      /** 是否等待壳子换版 */
    timeoutSeconds,   /** 等待超时秒数 */
    showHelp,         /** 是否显示帮助 */
  };
}

/**
 * 解析最终轮询端口：CLI `--port` > `<dataDir>/config.yaml` `server.port` > 默认 `30186`。
 * @param input CLI 端口与数据根目录。
 * @returns 生效的回环探测端口。
 */
export function resolveTargetPort(input: ResolveTargetPortInput): number {
  if (input.cliPort !== undefined) return input.cliPort;

  const configPath = path.join(input.dataDir, 'config.yaml');
  if (!fs.existsSync(configPath)) return DEFAULT_MAIN_PORT;

  try {
    const rawText = fs.readFileSync(configPath, 'utf8');
    const parsed: unknown = yaml.parse(rawText);
    if (!isPlainObject(parsed) || !isPlainObject(parsed.server)) return DEFAULT_MAIN_PORT;

    const rawPort = parsed.server.port;
    if (typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) {
      return rawPort;
    }
    if (typeof rawPort === 'string' && /^\d+$/u.test(rawPort.trim())) {
      const numeric = Number(rawPort.trim());
      if (numeric >= 1 && numeric <= 65535) return numeric;
    }
  } catch {
    //G 配置文件不可读或格式损坏时静默回退默认端口，绝不打印配置文件内容。
  }
  return DEFAULT_MAIN_PORT;
}

/**
 * 探测指定 URL 的 `/api/health` 接口是否返回 HTTP 200 且 `ok: true`。
 * @param healthUrl 完整健康探测 URL。
 * @returns 健康状态与版本号摘要。
 */
async function probeHealthOnce(healthUrl: string): Promise<HealthCheckResult> {
  try {
    const response = await fetch(healthUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return { healthy: false, version: '' };
    }

    const rawPayload: unknown = await response.json();
    if (!isPlainObject(rawPayload)) return { healthy: false, version: '' };

    const isOk = rawPayload.ok === true;
    let version = '';
    if (typeof rawPayload.version === 'string') {
      version = rawPayload.version;
    }
    return { healthy: isOk, version };
  } catch {
    return { healthy: false, version: '' };
  }
}

/**
 * 通过 `.tmp` 临时文件与原子重命名写入文本文件，避免读者读到半截 JSON。
 * @param input 目标路径与文本内容。
 */
function writeAtomicFile(input: WriteAtomicFileInput): void {
  const dir = path.dirname(input.targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${input.targetPath}.tmp.${String(process.pid)}`;
  fs.writeFileSync(tmpPath, input.content, 'utf8');
  fs.renameSync(tmpPath, input.targetPath);
}

/**
 * 安全清理临时目录或旧标记文件（文件锁或不存在时不抛出异常）。
 * @param targetPath 待移除的文件或目录路径。
 */
function removePathQuietly(targetPath: string): void {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    //G 忽略清理阶段的瞬时文件缺失或锁冲突。
  }
}

/**
 * 复用 `scripts/Build.ts` 编译最新版单文件二进制并原子发布至 `<dataDir>/updates/`。
 * @param input 构建与目标目录参数。
 * @returns 已落盘的二进制与 `pending.json` 元数据。
 */
export async function stageHotUpdateFiles(input: StageHotUpdateFilesInput): Promise<StagedHotUpdateResult> {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const updatesDir = path.join(input.dataDir, 'updates');
  const stageOutDir = path.join(updatesDir, '.stage');
  fs.mkdirSync(updatesDir, { recursive: true });
  removePathQuietly(stageOutDir);

  const binaryName = getTargetBinaryName(input.target);
  const tmpBinaryPath = path.join(updatesDir, `${binaryName}.tmp`);
  const finalBinaryPath = path.join(updatesDir, binaryName);
  const pendingJsonPath = path.join(updatesDir, PENDING_MANIFEST_FILE);
  const failedJsonPath = path.join(updatesDir, FAILED_MANIFEST_FILE);
  const lastErrorPath = path.join(updatesDir, LAST_ERROR_FILE);

  let buildInfo: buildMod.BuildArtifactInfo;
  try {
    buildInfo = await buildMod.buildSingleBinary(
      {
        outDir: stageOutDir,       /** 临时编译暂存目录 */
        target: input.target,      /** 可选交叉编译目标 */
        skipChecks: input.skipChecks,
      },
      repoRoot,
    );

    //M 先写入 <dataDir>/updates/jimubots-server(.exe).tmp 并校验 SHA-256，再原子改名上线。
    removePathQuietly(tmpBinaryPath);
    fs.copyFileSync(buildInfo.outputPath, tmpBinaryPath);
    const sha256 = getFileSha256(tmpBinaryPath);
    const stat = fs.statSync(tmpBinaryPath);

    removePathQuietly(failedJsonPath);
    removePathQuietly(lastErrorPath);
    fs.renameSync(tmpBinaryPath, finalBinaryPath);

    const manifest: PendingHotManifest = {
      binaryName,
      sha256,
      version: extractVersionText(buildInfo.versionOutput),
      buildId: createBuildId(sha256),
      sizeBytes: stat.size,
      createdAt: new Date().toISOString(),
    };
    writeAtomicFile({
      targetPath: pendingJsonPath,
      content: `${JSON.stringify(manifest, null, 2)}\n`,
    });

    return {
      updatesDir,
      binaryPath: finalBinaryPath,
      pendingJsonPath,
      manifest,
      buildElapsedSeconds: buildInfo.elapsedSeconds,
    };
  } finally {
    removePathQuietly(stageOutDir);
  }
}

/**
 * 读取 `<dataDir>/updates/failed.json` 中记录的失败 buildId（仅在存在且可解析时返回）。
 * @param failedJsonPath `failed.json` 文件路径。
 * @returns 记录的 buildId 或 undefined。
 */
function readFailedBuildId(failedJsonPath: string): string | undefined {
  if (!fs.existsSync(failedJsonPath)) return undefined;

  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(failedJsonPath, 'utf8'));
    if (isPlainObject(parsed) && typeof parsed.buildId === 'string') return parsed.buildId;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * 轮询 `<dataDir>/updates/` 与 `http://127.0.0.1:<port>/api/health` 确认桌面壳子完成安全换版。
 * @param input 轮询所需的目录、端口与构建清单。
 * @returns 换版实证结果或未运行壳子的清晰提示。
 */
export async function waitForShellSwap(input: WaitForShellSwapInput): Promise<ShellSwapOutcome> {
  const startedAt = Date.now();
  const pendingPath = path.join(input.updatesDir, PENDING_MANIFEST_FILE);
  const failedPath = path.join(input.updatesDir, FAILED_MANIFEST_FILE);
  const lastErrorPath = path.join(input.updatesDir, LAST_ERROR_FILE);
  const healthUrl = `http://${LOOPBACK_HOST}:${String(input.port)}/api/health`;

  let effectiveTimeoutSec = input.timeoutSeconds;
  if (!input.wasRunningInitially && effectiveTimeoutSec > NO_SHELL_GRACE_SECONDS) {
    effectiveTimeoutSec = NO_SHELL_GRACE_SECONDS;
  }

  const deadline = startedAt + effectiveTimeoutSec * 1000;
  while (Date.now() < deadline) {
    const failedBuildId = readFailedBuildId(failedPath);
    if (failedBuildId === input.manifest.buildId) {
      let detail = '未知换版错误';
      if (fs.existsSync(lastErrorPath)) {
        detail = fs.readFileSync(lastErrorPath, 'utf8').trim();
      }
      throw new Error(`桌面壳子热更新试跑或重启失败（已自动回滚旧版）：\n${detail}`);
    }

    const pendingExists = fs.existsSync(pendingPath);
    if (!pendingExists) {
      const health = await probeHealthOnce(healthUrl);
      if (health.healthy) {
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        let resolvedVersion = input.manifest.version;
        if (health.version.length > 0) {
          resolvedVersion = health.version;
        }
        return {
          swapped: true,
          healthVersion: resolvedVersion,
          swapElapsedSeconds: elapsed,
          message: `桌面壳子已完成安全试跑与换版重启（v${resolvedVersion}, build=${input.manifest.buildId}）`,
        };
      }
    }

    await sleepMs(POLL_INTERVAL_MS);
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (fs.existsSync(pendingPath)) {
    return {
      swapped: false,
      healthVersion: input.manifest.version,
      swapElapsedSeconds: elapsed,
      message: [
        `未检测到运行中的 JimuBots 桌面壳子接管热更新（${healthUrl} 未进入换版流程）。`,
        `新版二进制与 pending.json 已原子就绪，下次启动桌面壳子或点击托盘「检查热更新」时将自动试跑并换版。`,
      ].join(' '),
    };
  }

  throw new Error(
    `桌面壳子已消费 pending.json，但 ${healthUrl} 在 ${String(effectiveTimeoutSec)}s 内未恢复 HTTP 200 ok=true`,
  );
}

/**
 * 执行完整热发布流水线：编译暂存 → 写入 updates/pending.json → 等待并验证壳子换版结果。
 * @param input 热发布命令行配置与可选仓库根目录。
 * @returns 构建结果与壳子换版结果摘要。
 */
export async function runReleaseHot(input: RunReleaseHotInput): Promise<{
  readonly staged: StagedHotUpdateResult;
  readonly outcome: ShellSwapOutcome;
}> {
  const port = resolveTargetPort({ cliPort: input.options.port, dataDir: input.options.dataDir });
  const healthUrl = `http://${LOOPBACK_HOST}:${String(port)}/api/health`;
  const initialHealth = await probeHealthOnce(healthUrl);

  const staged = await stageHotUpdateFiles({
    dataDir: input.options.dataDir,
    target: input.options.target,
    skipChecks: input.options.skipChecks,
    repoRoot: input.repoRoot,
  });

  console.log(`[release-hot] 编译与打包完成（${staged.buildElapsedSeconds}s）`);
  console.log(`[release-hot] 待换版二进制：${staged.binaryPath}`);
  console.log(`[release-hot] 清单已就绪：${staged.pendingJsonPath}`);
  console.log(`[release-hot] 版本 / buildId：v${staged.manifest.version} / ${staged.manifest.buildId}`);
  console.log(`[release-hot] SHA-256：${staged.manifest.sha256}`);

  if (!input.options.waitForSwap) {
    return {
      staged,
      outcome: {
        swapped: false,
        healthVersion: staged.manifest.version,
        swapElapsedSeconds: '0.0',
        message: '已按 --no-wait 模式写入 updates/，跳过轮询等待。',
      },
    };
  }

  const outcome = await waitForShellSwap({
    updatesDir: staged.updatesDir,
    port,
    manifest: staged.manifest,
    wasRunningInitially: initialHealth.healthy,
    timeoutSeconds: input.options.timeoutSeconds,
  });
  return { staged, outcome };
}

/** CLI 主入口。 */
async function main(): Promise<void> {
  const options = parseReleaseHotArgs({ args: process.argv.slice(2) });
  if (options.showHelp) {
    console.log(RELEASE_HOT_USAGE);
    return;
  }

  const result = await runReleaseHot({ options });
  console.log(`[release-hot] ${result.outcome.message}（换版耗时 ${result.outcome.swapElapsedSeconds}s）`);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[release-hot] 失败：${detail}`);
    process.exit(1);
  });
}
