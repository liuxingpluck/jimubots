/**
 * JimuBots S8 纯 Bun 服务端单文件二进制编译脚本：
 * 1. 通过 Bun.build({ compile }) 将 `src/Serve.js` 编译为独立单文件 Windows `.exe`（零 C 盘写入）；
 * 2. 对齐便携运行目录结构：产出 `<out>/runtime/<name>.exe` 并同步复制 `dist/web/` 与 `dist/web-mobile/`；
 * 3. 编译后现场实测 `<name>.exe --version` 退出码 0 与版本号前缀，并打印字节大小与 SHA-256 摘要。
 *
 * 用法：
 *   bun scripts/Build_S8_Server.ts [--name <基础名>] [--out <输出目录>]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 仓库根目录绝对路径（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认单文件服务端可执行程序基础名。 */
const DEFAULT_BINARY_BASE_NAME = 'jimubotsS8-server';

/** 默认输出目录相对仓库根路径。 */
const DEFAULT_OUT_REL_DIR = path.join('dist', 's8-portable');

/** 无法读取 package.json 时的安全兜底版本号。 */
const FALLBACK_APP_VERSION = '0.8.105';

/** 合法可执行基础名白名单正则。 */
const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/u;

/** 禁止写入系统 C 盘的路径匹配器。 */
const SYSTEM_C_DRIVE_PATTERN = /^c:/iu;

/** 禁止作为构建输出目录路径段的受保护数据目录名集合（小写归一化）。 */
const PROTECTED_DIR_SEGMENTS = new Set(['jimubotsdata', 'legacydata']);

/** CLI 用法说明文本。 */
const BUILD_USAGE_TEXT = [
  '用法：',
  '  bun scripts/Build_S8_Server.ts [--name <基础名>] [--out <输出目录>]',
  '',
  '参数：',
  `  --name <name>    输出二进制基础名（默认 ${DEFAULT_BINARY_BASE_NAME}）`,
  '  --out <dir>      输出根目录（默认 dist/s8-portable，产物落入 <out>/runtime/，严禁 C 盘）',
  '  -h, --help       显示本帮助信息',
].join('\n');

/** 解析后的 S8 服务端构建命令行选项。 */
export interface BuildS8ServerOptions {
  readonly baseName: string;    /** 归一化后的二进制基础名称（不含 .exe 后缀） */
  readonly outDir: string;      /** 归一化后的输出根目录绝对路径 */
  readonly showHelp: boolean;   /** 是否仅显示帮助信息并退出 */
}

/** 单次构建产物与自检摘要信息。 */
export interface BuildS8ServerResult {
  readonly exePath: string;                    /** 最终落盘的 runtime/<name>.exe 绝对路径 */
  readonly runtimeDir: string;                 /** 输出目录内 runtime 根目录绝对路径 */
  readonly sizeBytes: number;                  /** 编译产物字节大小 */
  readonly sha256: string;                     /** 编译产物小写十六进制 SHA-256 摘要 */
  readonly versionOutput: string;              /** `--version` 现场自检输出文本 */
  readonly copiedStaticDirs: readonly string[]; /** 成功复制到 runtime/ 的静态子目录列表 */
  readonly elapsedSeconds: string;             /** 构建全流程耗时（秒） */
}

/**
 * 判断候选路径是否与受保护目录相同或位于其内部（Windows 大小写不敏感）。
 * @param input 待检测路径与受保护根目录路径单对象参数。
 * @returns 命中受保护路径返回 true。
 */
function isSameOrInsidePath(input: { readonly candidate: string; readonly blockedRoot: string }): boolean {
  const normCandidate = path.resolve(input.candidate).toLowerCase();
  const normBlocked = path.resolve(input.blockedRoot).toLowerCase();
  if (normCandidate === normBlocked) return true;

  return normCandidate.startsWith(`${normBlocked}${path.sep}`);
}

/**
 * 判断字符串或解析后路径是否指向系统 C 盘。
 * @param targetPath 待校验路径文本。
 * @returns 指向 C 盘返回 true。
 */
function isSystemCDrivePath(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) return false;

  const resolved = path.resolve(trimmed);
  const parsedRoot = path.parse(resolved).root;
  return (
    SYSTEM_C_DRIVE_PATTERN.test(trimmed)
    || SYSTEM_C_DRIVE_PATTERN.test(resolved)
    || SYSTEM_C_DRIVE_PATTERN.test(parsedRoot)
  );
}

/**
 * 校验输出根目录安全性：严禁写入系统 C 盘、受保护数据目录及兄弟敏感仓库。
 * @param input 原始 --out 字符串、解析后绝对路径与仓库根目录。
 * @returns 命中护栏时返回中文错误说明，安全返回 undefined。
 */
export function getBlockedS8OutReason(input: {
  readonly rawOut: string;
  readonly resolvedOut: string;
  readonly repoRoot?: string;
}): string | undefined {
  let repoRoot = REPO_ROOT;
  if (input.repoRoot !== undefined) {
    repoRoot = input.repoRoot;
  }
  const trimmed = input.rawOut.trim();
  if (trimmed.length === 0) return '输出目录 --out 不能为空';
  if (isSystemCDrivePath(trimmed) || isSystemCDrivePath(input.resolvedOut)) {
    return `路径安全护栏拦截：严禁向系统 C 盘写入构建产物（${input.resolvedOut}）`;
  }

  for (const candidateText of [trimmed, input.resolvedOut]) {
    const segments = candidateText.split(/[\\/]+/u);
    for (const seg of segments) {
      if (PROTECTED_DIR_SEGMENTS.has(seg.toLowerCase())) {
        return `路径安全护栏拦截：严禁写入受保护数据目录 ${seg}（${input.resolvedOut}）`;
      }
    }
  }

  const sourceRoot = path.resolve(repoRoot, '..');
  for (const siblingName of ['jmbots', 'jimubox']) {
    const protectedDir = path.join(sourceRoot, siblingName);
    if (isSameOrInsidePath({ candidate: input.resolvedOut, blockedRoot: protectedDir })) {
      return `路径安全护栏拦截：严禁写入受保护仓库 ${protectedDir}`;
    }
  }
  return undefined;
}

/**
 * 规整并校验二进制基础名（支持自动剥离尾部 `.exe` 并拦截路径穿越字符）。
 * @param rawName 原始 `--name` 参数值。
 * @returns 校验通过的基础文件名。
 */
function normalizeBinaryBaseName(rawName: string): string {
  let cleanName = rawName.trim();
  if (cleanName.toLowerCase().endsWith('.exe')) {
    cleanName = cleanName.slice(0, -4);
  }
  if (
    cleanName.length === 0
    || cleanName === '.'
    || cleanName === '..'
    || cleanName.includes('..')
    || !SAFE_BINARY_NAME_RE.test(cleanName)
  ) {
    throw new Error(`非法的二进制名称 --name：${rawName}`);
  }
  return cleanName;
}

/**
 * 解析 `scripts/Build_S8_Server.ts` 命令行参数（支持 `--name`、`--out` 与 `-h`/`--help`）。
 * @param input 命令行参数切片与可选仓库根目录覆盖。
 * @returns 规整且校验通过的构建参数对象。
 */
export function parseS8BuildArgs(input: {
  readonly args: readonly string[];
  readonly repoRoot?: string;
}): BuildS8ServerOptions {
  let repoRoot = REPO_ROOT;
  if (input.repoRoot !== undefined) {
    repoRoot = input.repoRoot;
  }
  let rawName = DEFAULT_BINARY_BASE_NAME;
  let rawOut = path.join(repoRoot, DEFAULT_OUT_REL_DIR);
  let showHelp = false;

  //==========================================================
  //  1. 逐项解析 --name、--out 与帮助开关
  //==========================================================
  for (let idx = 0; idx < input.args.length; idx += 1) {
    const arg = input.args[idx];
    if (arg === undefined) {
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      showHelp = true;
      continue;
    }
    if (arg === '--name') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--name 后面必须指定二进制基础名称');
      }
      rawName = nextVal;
      idx += 1;
      continue;
    }
    if (arg.startsWith('--name=')) {
      rawName = arg.slice('--name='.length);
      continue;
    }
    if (arg === '--out') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--out 后面必须指定输出目录路径');
      }
      rawOut = nextVal;
      idx += 1;
      continue;
    }
    if (arg.startsWith('--out=')) {
      rawOut = arg.slice('--out='.length);
      continue;
    }
    throw new Error(`不支持的构建参数：${arg}`);
  }

  //==========================================================
  //  2. 执行二进制名称与零 C 盘路径安全校验
  //==========================================================
  const baseName = normalizeBinaryBaseName(rawName);
  const outDir = path.resolve(repoRoot, rawOut.trim());
  const blockedReason = getBlockedS8OutReason({ rawOut, resolvedOut: outDir, repoRoot });
  if (blockedReason !== undefined) {
    throw new Error(blockedReason);
  }

  return { baseName, outDir, showHelp };
}

/**
 * 从仓根 `package.json` 读取当前应用语义化版本号（失败安全回退默认版本号）。
 * @param repoRoot 仓库根目录绝对路径。
 * @returns 语义化版本号字符串。
 */
function readRepoPackageVersion(repoRoot: string): string {
  const pkgPath = path.join(repoRoot, 'package.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    return FALLBACK_APP_VERSION;
  }
  return FALLBACK_APP_VERSION;
}

/**
 * 计算磁盘文件的小写十六进制 SHA-256 摘要。
 * @param filePath 目标文件绝对路径。
 * @returns 64 位 SHA-256 字符串。
 */
function computeSha256Hex(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * 安全删除临时构建工作目录（在 Windows 文件锁竞争时短暂重试，失败降级为警告）。
 * @param dirPath 待清理目录路径。
 */
function removeDirSafely(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: unknown) {
    let detail = String(error);
    if (error instanceof Error) {
      detail = error.message;
    }
    console.warn(`[build:s8-server] 警告：临时目录清理跳过（${detail}）`);
  }
}

/**
 * 干净同步静态资源子目录到 `<runtimeDir>/<subDir>`（先写暂存目录再替换，消除旧构建残留）。
 * @param input 源构建目录、目标 runtime 目录与子目录名称。
 * @returns 实际复制成功返回 true，源目录缺失返回 false。
 */
function syncStaticSubdirToRuntime(input: {
  readonly sourceDistDir: string;
  readonly runtimeDir: string;
  readonly subDir: string;
}): boolean {
  const srcDir = path.join(input.sourceDistDir, input.subDir);
  const srcIndex = path.join(srcDir, 'index.html');
  if (!fs.existsSync(srcIndex)) {
    return false;
  }

  const targetDir = path.join(input.runtimeDir, input.subDir);
  const stageDir = `${targetDir}.staging.${String(process.pid)}`;
  fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try {
    fs.cpSync(srcDir, stageDir, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.renameSync(stageDir, targetDir);
  } finally {
    if (fs.existsSync(stageDir)) {
      removeDirSafely(stageDir);
    }
  }
  return true;
}

/**
 * 构造隔离的纯非 C 盘子进程环境变量字典（锁定 TEMP / TMP）。
 * @param tmpDir 位于仓库 `cache/` 下的临时目录路径。
 * @returns 隔离后的环境变量映射表。
 */
function createZeroCTempEnv(tmpDir: string): Record<string, string> {
  const envMap: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined) {
      envMap[key] = val;
    }
  }
  envMap.TEMP = tmpDir;
  envMap.TMP = tmpDir;
  return envMap;
}

/**
 * 编译 `src/Serve.js` 为单文件 Windows `.exe`，并装配 `<out>/runtime/` 结构与 `--version` 现场自检。
 * 调用方：由本文件 CLI 主入口及自动化构建脚本调用。
 * @param input 已校验的构建参数与可选仓库根目录覆盖。
 * @returns 编译产物路径、大小、SHA-256 与自检输出摘要。
 */
export async function buildS8ServerBinary(input: {
  readonly options: BuildS8ServerOptions;
  readonly repoRoot?: string;
}): Promise<BuildS8ServerResult> {
  let repoRoot = REPO_ROOT;
  if (input.repoRoot !== undefined) {
    repoRoot = input.repoRoot;
  }
  const startedAt = Date.now();
  const tmpDir = path.join(repoRoot, 'cache', 's8-build-tmp');
  const workDir = path.join(repoRoot, 'cache', 's8-build-work');
  if (isSystemCDrivePath(tmpDir) || isSystemCDrivePath(workDir)) {
    throw new Error('零 C 盘护栏拦截：临时构建目录禁止位于系统 C 盘');
  }

  //==========================================================
  //  1. 准备非 C 盘隔离临时目录并注入编译期版本号
  //==========================================================
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(workDir, { recursive: true });
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;

  const pkgVersion = readRepoPackageVersion(repoRoot);
  const exeFileName = `${input.options.baseName}.exe`;
  const builtExePath = path.join(workDir, exeFileName);
  const runtimeDir = path.join(input.options.outDir, 'runtime');
  const finalExePath = path.join(runtimeDir, exeFileName);
  const entryPath = path.join(repoRoot, 'src', 'Serve.js');
  const spawnEnv = createZeroCTempEnv(tmpDir);

  try {

    //==========================================================
    //  2. 使用 Bun.build({ compile }) 编译单文件服务端可执行程序
    //==========================================================
    const buildResult = await Bun.build({
      entrypoints: [entryPath],
      target: 'bun',
      minify: false,
      bytecode: false,
      sourcemap: 'inline',
      compile: {
        outfile: builtExePath,
        autoloadDotenv: false,
        autoloadBunfig: false,
      },
      define: {
        'process.env.JIMUBOTS_PKG_VERSION': JSON.stringify(pkgVersion),
      },
    });
    if (!buildResult.success) {
      const msgLines = buildResult.logs.map((item) => item.message).join('\n');
      throw new Error(`Bun 单文件编译失败：\n${msgLines}`);
    }

    //==========================================================
    //  3. 原子发布至 <out>/runtime/<name>.exe 并同步静态前端目录
    //==========================================================
    fs.mkdirSync(runtimeDir, { recursive: true });
    const atomicTmp = `${finalExePath}.tmp.${String(process.pid)}`;
    fs.copyFileSync(builtExePath, atomicTmp);
    fs.renameSync(atomicTmp, finalExePath);

    const copiedStaticDirs: string[] = [];
    const distDir = path.join(repoRoot, 'dist');
    for (const staticSubDir of ['web', 'web-mobile']) {
      const copied = syncStaticSubdirToRuntime({
        sourceDistDir: distDir,
        runtimeDir,
        subDir: staticSubDir,
      });
      if (copied) {
        copiedStaticDirs.push(`runtime/${staticSubDir}`);
      }
      if (!copied) {
        console.log(`[build:s8-server] 提示：未检测到 dist/${staticSubDir}/index.html，已跳过同步`);
      }
    }

    //==========================================================
    //  4. 自检运行 <name>.exe --version 并计算产物大小与 SHA-256
    //==========================================================
    const versionProbe = Bun.spawnSync([finalExePath, '--version'], {
      cwd: runtimeDir,
      env: spawnEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (versionProbe.exitCode !== 0) {
      const errTail = versionProbe.stderr.toString().slice(-1500);
      removeDirSafely(finalExePath);
      throw new Error(`产物自检 --version 失败（退出码 ${String(versionProbe.exitCode)}）：${errTail}`);
    }
    const versionOutput = versionProbe.stdout.toString().trim();
    if (!versionOutput.startsWith('jimubots v') || !versionOutput.includes(pkgVersion)) {
      removeDirSafely(finalExePath);
      throw new Error(`产物 --version 输出异常：${versionOutput}`);
    }

    const stat = fs.statSync(finalExePath);
    const sha256 = computeSha256Hex(finalExePath);
    const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    return {
      exePath: finalExePath,
      runtimeDir,
      sizeBytes: stat.size,
      sha256,
      versionOutput,
      copiedStaticDirs,
      elapsedSeconds,
    };
  } finally {
    if (prevTemp !== undefined) {
      process.env.TEMP = prevTemp;
    }
    if (prevTemp === undefined) {
      delete process.env.TEMP;
    }
    if (prevTmp !== undefined) {
      process.env.TMP = prevTmp;
    }
    if (prevTmp === undefined) {
      delete process.env.TMP;
    }
    removeDirSafely(workDir);
    removeDirSafely(tmpDir);
  }
}

/**
 * CLI 主入口：解析参数、执行编译自检并打印体积与 SHA-256 实证摘要。
 */
async function main(): Promise<void> {
  const options = parseS8BuildArgs({ args: process.argv.slice(2) });
  if (options.showHelp) {
    console.log(BUILD_USAGE_TEXT);
    return;
  }

  const info = await buildS8ServerBinary({ options });
  const mbText = (info.sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(`[build:s8-server] 编译通过（${info.elapsedSeconds}s）`);
  console.log(`[build:s8-server] 版本自检：${info.versionOutput}`);
  console.log(`[build:s8-server] 产物路径：${info.exePath}`);
  console.log(`[build:s8-server] 产物大小：${String(info.sizeBytes)} bytes (${mbText} MiB)`);
  console.log(`[build:s8-server] SHA-256：${info.sha256}`);
  let staticSummary = '(无)';
  if (info.copiedStaticDirs.length > 0) {
    staticSummary = info.copiedStaticDirs.join(', ');
  }
  console.log(`[build:s8-server] 同步静态：${staticSummary}`);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[build:s8-server] 失败：${detail}`);
    process.exit(1);
  });
}
