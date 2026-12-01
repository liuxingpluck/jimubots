/**
 * JimuBots 单文件可执行程序编译流水线：
 * 经 pre-build 规则与类型检查门禁后，使用 Bun.build({ compile }) 将 src/CliEntry.ts 编译为单文件二进制。
 *
 * 用法：bun scripts/Build.ts [--out <输出目录>] [--target <bun目标>] [--skip-checks]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认构建产物输出目录名。 */
const DEFAULT_OUT_DIR_NAME = 'dist';

/** 单文件可执行程序产物基础文件名。 */
const BINARY_BASENAME = 'jimubots-server';

/** 禁止作为路径段出现的旧版受保护数据目录名（小写归一化比较）。 */
const FORBIDDEN_SEGMENTS = new Set([
  'legacydata',    /** 受保护的历史旧版数据目录名 */
]);

/** 禁止写入系统 C 盘的路径匹配器（不写盘符斜杠字面量以遵守 JM007）。 */
const SYSTEM_C_DRIVE_PATTERN = /^c:/iu;

/** `@earendil-works/*` 包顶层导入匹配器（用于绕过 Bun 1.3.14 sideEffects 误剪裁）。 */
const PI_AI_SCOPE_IMPORT_PATTERN = /^@earendil-works\//u;

/** `@earendil-works/*` 目录路径匹配器（用于识别包内相对导入）。 */
const PI_AI_SCOPE_DIR_PATTERN = /[\\/]@earendil-works[\\/]/u;

/** 相对路径导入匹配器。 */
const RELATIVE_IMPORT_PATTERN = /^\./u;

/** `@earendil-works/pi-ai` 遥测模块绝对路径匹配器。 */
const PI_AI_TELEMETRY_JS_PATTERN = /[\\/]@earendil-works[\\/]pi-ai[\\/]dist[\\/]telemetry\.js$/u;

/**
 * 构造修复 Bun 1.3.14 打包编译 `@earendil-works/pi-ai` 时触发 `instrumentCache` 未初始化崩溃的构建插件：
 * 1. 通过 `onResolve` 拦截 `@earendil-works/*` 及其内部相对导入，阻止 Bun 因不完整 `sideEffects` 数组
 *    跳过 `init_models` / `init_telemetry` / `init_noop` 模块初始化调用；
 * 2. 通过 `onLoad` 将 `pi-ai/dist/telemetry.js` 顶层 `instrumentCache` 改写为函数内懒初始化的
 *    `__piAiInstrumentCache`，提供双保险防止未来打包器优化再次剥离。
 * @returns 可直接传入 `Bun.build({ plugins: [...] })` 的标准 BunPlugin。
 */
export function createPiAiTelemetryFixPlugin(): Bun.BunPlugin {
  return {
    name: 'jimubots-pi-ai-telemetry-fix',    /** 修复 pi-ai 遥测与 ESM 初始化被误剪裁的构建插件名 */
    /** 注册 `@earendil-works/*` 解析保活钩子与 `telemetry.js` 懒初始化改写钩子。 */
    setup(build): void {
      build.onResolve({ filter: PI_AI_SCOPE_IMPORT_PATTERN }, (args) => {
        try {
          return {
            path: Bun.resolveSync(args.path, args.resolveDir),    /** 显式解析后的绝对模块路径 */
          };
        } catch {
          return undefined;
        }
      });

      build.onResolve({ filter: RELATIVE_IMPORT_PATTERN }, (args) => {
        if (!PI_AI_SCOPE_DIR_PATTERN.test(args.resolveDir)) return undefined;

        try {
          return {
            path: Bun.resolveSync(args.path, args.resolveDir),    /** 包内相对导入解析后的绝对路径 */
          };
        } catch {
          return undefined;
        }
      });

      build.onLoad({ filter: PI_AI_TELEMETRY_JS_PATTERN }, (args) => {
        const source = fs.readFileSync(args.path, 'utf8');
        const lazyGuard = [
          'if (!__piAiInstrumentCache) {',
          '        __piAiInstrumentCache = new WeakMap();',
          '    }',
          '    let instruments = __piAiInstrumentCache.get(adapter);',
        ].join('\n');
        const patched = source
          .replace('const instrumentCache = new WeakMap();', 'let __piAiInstrumentCache;')
          .replace('let instruments = instrumentCache.get(adapter);', lazyGuard)
          .replace('instrumentCache.set(adapter, instruments);', '__piAiInstrumentCache.set(adapter, instruments);');
        return {
          contents: patched,    /** 改写为懒初始化后的 telemetry.js 源码 */
          loader: 'js',         /** 标准 JS 加载器 */
        };
      });
    },
  };
}

/** 解析后的构建 CLI 参数。 */
export interface BuildCliOptions {
  readonly outDir: string;                                 /** 归一化后的构建输出目录绝对路径 */
  readonly target: Bun.Build.CompileTarget | undefined;    /** 可选交叉编译目标（省略按当前平台） */
  readonly skipChecks: boolean;                            /** 是否跳过构建前 ESLint / 骨架 / TS 门禁 */
}

/** 一次编译产物的实证元数据。 */
export interface BuildArtifactInfo {
  readonly outputPath: string;        /** 最终落盘的单文件可执行程序路径 */
  readonly sizeBytes: number;         /** 编译产物字节大小 */
  readonly sha256: string;            /** 产物字节流十六进制 SHA-256 摘要 */
  readonly versionOutput: string;     /** 产物自检 `version` 命令输出结果 */
  readonly elapsedSeconds: string;    /** 本次编译阶段耗时（秒） */
}

/**
 * 判断候选路径是否与受保护目录相同或位于其内部（大小写不敏感以兼容 Windows）。
 * @param candidate 归一化绝对路径。
 * @param blockedRoot 受保护根目录绝对路径。
 * @returns 命中受保护路径返回 true。
 */
function isSameOrInside(candidate: string, blockedRoot: string): boolean {
  const normCandidate = path.resolve(candidate).toLowerCase();
  const normBlocked = path.resolve(blockedRoot).toLowerCase();
  if (normCandidate === normBlocked) return true;

  return normCandidate.startsWith(normBlocked + path.sep);
}

/**
 * 校验构建输出目录安全性：严禁写入系统 C 盘、受保护历史数据目录（legacyData）或相邻受保护仓库。
 * @param rawOut 原始传入的 --out 字符串。
 * @param resolvedOut 解析后的绝对路径。
 * @param repoRoot JimuBots 仓库根目录。
 * @returns 命中护栏时返回中文错误说明，安全返回 undefined。
 */
export function getBlockedOutReason(rawOut: string, resolvedOut: string, repoRoot: string): string | undefined {
  const trimmed = rawOut.trim();
  if (trimmed.length === 0) return '输出目录 --out 不能为空';

  const parsedRoot = path.parse(resolvedOut).root;
  //G 严禁向系统 C 盘写入构建产物或临时工作文件。
  if (
    SYSTEM_C_DRIVE_PATTERN.test(trimmed)
    || SYSTEM_C_DRIVE_PATTERN.test(resolvedOut)
    || SYSTEM_C_DRIVE_PATTERN.test(parsedRoot)
  ) {
    return `路径护栏拦截：严禁向系统 C 盘输出构建产物（${resolvedOut}）`;
  }

  //G 拦截任何包含受保护历史数据目录段的路径，防止误覆盖现役运行数据。
  for (const inputPath of [trimmed, resolvedOut]) {
    const segments = inputPath.split(/[\\/]+/u);
    for (const seg of segments) {
      if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) {
        return `路径护栏拦截：严禁写入受保护目录 ${seg}（${resolvedOut}）`;
      }
    }
  }

  //G 保护同级历史仓库与受保护旧版数据根路径不被构建输出污染。
  const sourceRoot = path.resolve(repoRoot, '..');
  const workspaceParentRoot = path.resolve(repoRoot, '..', '..');
  const protectedDirs = [
    path.join(sourceRoot, 'jmbots'),                             /** 受保护的旧版主源码仓库 */
    path.join(sourceRoot, 'jimubox'),                            /** 受保护的相邻配套仓库 */
    path.join(workspaceParentRoot, 'JimuBots', 'legacyData'),    /** 受保护的旧版生产数据目录 */
  ];
  for (const dir of protectedDirs) {
    if (isSameOrInside(resolvedOut, dir)) return `路径护栏拦截：严禁写入受保护目录 ${dir}`;
  }

  return undefined;
}

/**
 * 解析 `scripts/Build.ts` 命令行参数。
 * @param args 命令行参数切片（不含运行时与脚本路径）。
 * @param repoRoot 仓库根目录，默认 REPO_ROOT。
 * @returns 规范化构建参数。
 */
export function parseBuildArgs(args: readonly string[], repoRoot: string = REPO_ROOT): BuildCliOptions {
  let rawOut = path.join(repoRoot, DEFAULT_OUT_DIR_NAME);
  let target: Bun.Build.CompileTarget | undefined;
  let skipChecks = false;

  //M 逐个解析 --skip-checks、--out 与 --target（同时支持空格与 `=` 两种传参格式）。
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--skip-checks' || arg === '--skip_checks') {
      const next = args[i + 1];
      if (next === 'yes' || next === 'true' || next === 'no' || next === 'false') {
        skipChecks = next === 'yes' || next === 'true';
        i += 1;
        continue;
      }
      skipChecks = true;
      continue;
    }

    if (arg.startsWith('--skip-checks=') || arg.startsWith('--skip_checks=')) {
      const val = arg.split('=')[1] ?? '';
      skipChecks = val === 'yes' || val === 'true' || val === '1';
      continue;
    }

    if (arg === '--out') {
      const val = args[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new Error('--out 后面必须指定输出目录');
      }
      rawOut = val;
      i += 1;
      continue;
    }

    if (arg.startsWith('--out=')) {
      rawOut = arg.slice('--out='.length);
      continue;
    }

    if (arg === '--target') {
      const val = args[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new Error('--target 后面必须指定编译目标');
      }
      target = val as Bun.Build.CompileTarget;
      i += 1;
      continue;
    }

    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length) as Bun.Build.CompileTarget;
      continue;
    }

    throw new Error(`不支持的构建参数：${arg}`);
  }

  //G 对最终解析出的输出目录执行安全护栏校验，越界立即阻断构建。
  const outDir = path.resolve(repoRoot, rawOut.trim());
  const blocked = getBlockedOutReason(rawOut, outDir, repoRoot);
  if (blocked !== undefined) {
    throw new Error(blocked);
  }

  return {
    outDir,        /** 构建产物目标目录 */
    target,        /** 可选交叉编译目标 */
    skipChecks,    /** 是否跳过预检门禁 */
  };
}

/**
 * 解析目标平台应使用的可执行文件后缀名。
 * @param target 编译目标（省略时按当前宿主平台推导）。
 * @param platform 可选宿主平台覆盖（默认 `process.platform`）。
 * @returns `.exe` 或空字符串。
 */
export function getExeSuffix(
  target: Bun.Build.CompileTarget | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (target !== undefined) {
    if (target.includes('windows')) return '.exe';

    return '';
  }
  if (platform === 'win32') return '.exe';

  return '';
}

/** 计算编译后后端单文件可执行程序名（遵循 `#783` 单对象入参）。 */
export interface OutputBinaryNameInput {
  readonly target?: Bun.Build.CompileTarget;    /** 可选交叉编译目标（如 bun-darwin-arm64） */
  readonly platform?: NodeJS.Platform;          /** 可选宿主平台覆盖（默认 process.platform） */
}

/**
 * 依据编译目标或宿主平台推导后端产物文件名（Windows 附 `.exe`，macOS/Linux 无后缀）。
 * @param input 目标与平台配置单对象。
 * @returns `jimubots-server.exe` 或 `jimubots-server`。
 */
export function getOutputBinaryName(input: OutputBinaryNameInput = {}): string {
  const exeSuffix = getExeSuffix(input.target, input.platform ?? process.platform);
  return `${BINARY_BASENAME}${exeSuffix}`;
}

/** 判定编译目标是否与当前宿主可直接执行自检的平台一致的入参。 */
export interface HostTargetMatchInput {
  readonly target?: Bun.Build.CompileTarget;    /** 编译目标（省略表示本机原生编译） */
  readonly platform?: NodeJS.Platform;          /** 宿主平台（默认 process.platform） */
  readonly arch?: string;                       /** 宿主 CPU 架构（默认 process.arch） */
}

/**
 * 判断编译产物能否在当前宿主机现场运行 `version` 自检（如 macOS arm64 编译 `bun-darwin-arm64`）。
 * @param input 目标与宿主平台描述对象。
 * @returns 可本机直接执行返回 true，交叉编译返回 false。
 */
export function isRunnableOnCurrentHost(input: HostTargetMatchInput): boolean {
  if (input.target === undefined) return true;

  const hostPlatform = input.platform ?? process.platform;
  const hostArch = input.arch ?? process.arch;
  const platformTokenMap: Readonly<Record<string, string>> = {
    win32: 'windows',     /** Windows 宿主对应 bun-windows-* */
    darwin: 'darwin',     /** macOS 宿主对应 bun-darwin-* */
    linux: 'linux',       /** Linux 宿主对应 bun-linux-* */
  };
  const expectedPlatformToken = platformTokenMap[hostPlatform];
  if (expectedPlatformToken === undefined) return false;
  if (!input.target.includes(expectedPlatformToken)) return false;

  const archTokenMap: Readonly<Record<string, string>> = {
    x64: 'x64',           /** x86_64 架构标记 */
    arm64: 'arm64',       /** Apple Silicon / ARM64 架构标记 */
  };
  const expectedArchToken = archTokenMap[hostArch];
  if (expectedArchToken === undefined) return false;

  return input.target.includes(expectedArchToken);
}

/**
 * 将毫秒耗时格式化为保留一位小数的秒数文本。
 * @param startedAt 起始时间戳（毫秒）。
 * @returns 秒数字符串。
 */
function formatSeconds(startedAt: number): string {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

/**
 * 运行单个门禁子进程，失败时立即报错退出。
 * @param label 步骤中文名称。
 * @param cmd 完整命令行数组。
 * @param repoRoot 仓库根目录。
 * @param env 额外环境变量。
 */
function runCheckStep(
  label: string,
  cmd: readonly string[],
  repoRoot: string,
  env: Record<string, string>,
): void {
  const startedAt = Date.now();
  const proc = Bun.spawnSync([...cmd], {
    cwd: repoRoot,        /** 在仓库根目录执行门禁命令 */
    env,                  /** 注入隔离后的 TEMP/TMP 环境变量 */
    stdout: 'inherit',    /** 实时透传标准输出到终端 */
    stderr: 'inherit',    /** 实时透传错误输出到终端 */
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${label} 未通过（退出码 ${String(proc.exitCode)}）`);
  }
  console.log(`[build] ${label} 通过（${formatSeconds(startedAt)}s）`);
}

/**
 * 运行构建前三大静态门禁（ESLint 10 + 骨架行数 + TypeScript strict）。
 * @param repoRoot 仓库根目录。
 * @param env 隔离后的子进程环境变量。
 */
function runPreBuildChecks(repoRoot: string, env: Record<string, string>): void {
  //M 依次运行 ESLint 硬规则检查、四件套骨架纯代码行数审计与 TS 严格类型检查。
  const nodeBin = Bun.which('node') ?? process.execPath;
  runCheckStep(
    'ESLint 10 + JM001~JM012',
    [
      nodeBin,                                                       /** Node.js 可执行路径 */
      path.join('node_modules', 'eslint', 'bin', 'eslint.js'),       /** 本地 ESLint 10 入口 */
      'src/**/*.ts',                                                 /** 核心与插件源码 */
      'scripts/**/*.ts',                                             /** 构建与运维脚本 */
      'tests/**/*.ts',                                               /** 单元测试代码 */
      'ztools/**/*.{ts,mjs}',                                        /** 内置规则工具源码 */
      'eslint.config.mjs',                                           /** 仓库级 ESLint 配置 */
    ],
    repoRoot,
    env,
  );
  runCheckStep('四件套骨架行数检查', [nodeBin, path.join('ztools', 'check-rules', 'Check_Skeleton.ts')], repoRoot, env);
  runCheckStep(
    'TypeScript 严格类型检查',
    [nodeBin, path.join('node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '-p', 'tsconfig.json'],
    repoRoot,
    env,
  );
}

/**
 * 构造隔离的构建临时环境变量，避免污染系统目录或 C 盘临时目录。
 * @param tmpDir 位于仓库 cache/ 下的临时目录。
 * @returns 合并后的环境变量记录。
 */
function getBuildEnv(tmpDir: string): Record<string, string> {
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      baseEnv[k] = v;
    }
  }
  baseEnv.TEMP = tmpDir;
  baseEnv.TMP = tmpDir;
  return baseEnv;
}

/**
 * 计算文件字节内容的十六进制 SHA-256 摘要。
 * @param filePath 目标文件路径。
 * @returns 小写 64 位 SHA-256 字符串。
 */
function getFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * 格式化构建日志文本数组为可读错误详情。
 * @param logs Bun.build 返回的日志条目。
 * @returns 拼接后的错误摘要。
 */
function formatBuildLogs(logs: ReadonlyArray<BuildMessage | ResolveMessage>): string {
  if (logs.length === 0) return '未知 Bun.build 错误';

  return logs.map((item) => item.message).join('\n');
}

/**
 * 安全清理临时构建目录：在 Windows 上允许短暂重试并把 OS 文件锁降级为告警，避免误杀已生成的产物。
 * @param dir 待删除的临时目录路径。
 */
function removeWorkDirSafely(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: unknown) {
    //G Windows 杀毒软件短暂占用临时 exe 句柄时降级为告警，避免误杀已生成的正式产物。
    let detail = String(error);
    if (error instanceof Error) {
      detail = error.message;
    }
    console.warn(`[build] 警告：临时构建目录清理跳过（${detail}）`);
  }
}

/**
 * 编译 JimuBots 单文件可执行程序并原子输出到目标目录。
 * @param opts 已解析的构建参数。
 * @param repoRoot 仓库根目录，默认 REPO_ROOT。
 * @returns 产物实证元数据。
 */
export async function buildSingleBinary(
  opts: BuildCliOptions,
  repoRoot: string = REPO_ROOT,
): Promise<BuildArtifactInfo> {
  //M 在仓库 cache/ 下准备隔离的临时编译目录，严禁依赖系统盘临时路径。
  const tmpDir = path.join(repoRoot, 'cache', 'build-tmp');
  const workDir = path.join(repoRoot, 'cache', 'build-work');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(workDir, { recursive: true });

  const env = getBuildEnv(tmpDir);
  if (!opts.skipChecks) {
    runPreBuildChecks(repoRoot, env);
  }

  const exeSuffix = getExeSuffix(opts.target);
  const fileName = getOutputBinaryName({ target: opts.target });
  const builtPath = path.join(workDir, fileName);
  const finalPath = path.join(opts.outDir, fileName);
  const entryPath = path.join(repoRoot, 'src', 'CliEntry.ts');

  const compileStartedAt = Date.now();
  try {
    const compileOpts: Bun.CompileBuildOptions = {
      outfile: builtPath,       /** 先输出至隔离临时工作目录 */
      autoloadDotenv: false,    /** 禁止运行时自动读取工程外 .env 文件 */
      autoloadBunfig: false,    /** 禁止运行时自动读取外部 bunfig.toml */
    };
    if (opts.target !== undefined) {
      compileOpts.target = opts.target;
    }

    const buildResult = await Bun.build({
      entrypoints: [entryPath],                    /** JimuBots 单文件 CLI 入口模块 */
      target: 'bun',                               /** 面向 Bun 运行时打包编译 */
      compile: compileOpts,                        /** 单文件可执行程序编译配置 */
      sourcemap: 'linked',                         /** 内联生成关联 sourcemap 方便排障 */
      plugins: [createPiAiTelemetryFixPlugin()],   /** 注入 pi-ai 遥测与 ESM 初始化保活修复插件 */
    });
    if (!buildResult.success) {
      throw new Error(`Bun 单文件编译失败：\n${formatBuildLogs(buildResult.logs)}`);
    }

    //M 先原子发布到目标目录，再对最终产物做 version 自检，避免在 Windows 上锁住 workDir 里的临时 exe。
    fs.mkdirSync(opts.outDir, { recursive: true });
    const atomicTmp = `${finalPath}.tmp.${String(process.pid)}`;
    fs.copyFileSync(builtPath, atomicTmp);
    fs.renameSync(atomicTmp, finalPath);
    if (exeSuffix === '' && process.platform !== 'win32') {
      fs.chmodSync(finalPath, 0o755);
    }

    let versionOutput = '(cross-compiled)';
    //M 本机原生目标或与当前宿主同架构目标时现场验证 `version` 子命令，确保二进制可执行且版本正常。
    if (isRunnableOnCurrentHost({ target: opts.target })) {
      const probe = Bun.spawnSync([finalPath, 'version'], {
        cwd: opts.outDir,    /** 在产物所在目录执行探针 */
        env,                 /** 传入隔离环境变量 */
        stdout: 'pipe',      /** 捕获标准输出验证版本号前缀 */
        stderr: 'pipe',      /** 捕获错误输出用于诊断 */
      });
      if (probe.exitCode !== 0) {
        const stderrText = probe.stderr.toString().slice(-1500);
        removeWorkDirSafely(finalPath);
        throw new Error(`产物自检 version 失败（退出码 ${String(probe.exitCode)}）：${stderrText}`);
      }
      versionOutput = probe.stdout.toString().trim();
      //G 自检输出必须以 jimubots v 开头，否则视为坏包并立即清理。
      if (!versionOutput.startsWith('jimubots v')) {
        removeWorkDirSafely(finalPath);
        throw new Error(`产物 version 输出异常：${versionOutput}`);
      }
    }

    const stat = fs.statSync(finalPath);
    const sha256 = getFileSha256(finalPath);
    const elapsedSeconds = formatSeconds(compileStartedAt);
    return {
      outputPath: finalPath,    /** 最终发布的单文件产物路径 */
      sizeBytes: stat.size,     /** 产物字节总大小 */
      sha256,                   /** 产物 SHA-256 校验摘要 */
      versionOutput,            /** version 自检文本或交叉编译标记 */
      elapsedSeconds,           /** 编译阶段总耗时（秒） */
    };
  } finally {
    removeWorkDirSafely(workDir);
    removeWorkDirSafely(tmpDir);
  }
}

/**
 * CLI 主入口：解析构建参数、编译单文件产物并打印大小与 SHA-256 实证摘要。
 */
async function main(): Promise<void> {
  const opts = parseBuildArgs(process.argv.slice(2));
  const info = await buildSingleBinary(opts);
  const kbText = (info.sizeBytes / 1024).toFixed(1);
  const mbText = (info.sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(`[build] 编译成功（${info.elapsedSeconds}s）`);
  console.log(`[build] 版本自检：${info.versionOutput}`);
  console.log(`[build] 产物路径：${info.outputPath}`);
  console.log(`[build] 产物大小：${String(info.sizeBytes)} bytes (${kbText} KB / ${mbText} MB)`);
  console.log(`[build] SHA-256：${info.sha256}`);
}

//M 仅作为主脚本直接运行时自动触发 CLI 构建入口（被单测 import 时静默）。
if (import.meta.main) {
  main().catch((err: unknown) => {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[build] 失败：${detail}`);
    process.exit(1);
  });
}
