/**
 * JimuBots Tauri 桌面壳子发布构建包装脚本：
 * 1. 动态推导当前构建机的仓库根、Cargo/Rustup 与共享 target 目录，通过 `CARGO_ENCODED_RUSTFLAGS`
 *    注入 `--remap-path-prefix`（零本机路径硬编码，且原生兼容含空格路径）；
 * 2. 防止开发机绝对路径经 `core::panic::Location` 泄露进发布二进制产物；
 * 3. 支持 `--no-bundle` 直调 `cargo build --release`（Windows 自动探测 MSVC `vcvars64`）与 `--out <路径>` 原子落盘，
 *    其余参数透传给 Tauri CLI。
 *
 * 用法：
 *   bun scripts/Build_Shell.ts [--no-bundle] [--offline] [--out <目标可执行文件>] [--bundles ...] [--target ...]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认 CPU 并发上限（与 `.cargo/config.toml` 的 `jobs = 2` 对齐）。 */
const DEFAULT_BUILD_JOBS = '2';

/** 构建 `--remap-path-prefix` 参数列表的纯函数入参。 */
export interface BuildRemapRustflagsInput {
  readonly repoRoot: string;              /** 仓库根目录绝对路径 */
  readonly cargoHome: string;             /** Cargo 主目录绝对路径 */
  readonly rustupHome: string;            /** Rustup 主目录绝对路径 */
  readonly targetDir?: string;            /** 可选外部 CARGO_TARGET_DIR 绝对路径 */
  readonly platform?: NodeJS.Platform;    /** 目标宿主机平台（默认 process.platform） */
  readonly existingEncoded?: string;      /** 已有 CARGO_ENCODED_RUSTFLAGS 原始值 */
}

/** 解析后的脚本 CLI 选项。 */
interface ShellBuildCliOptions {
  readonly noBundle: boolean;
  readonly offline: boolean;
  readonly outFile?: string;
  readonly targetTriple?: string;
  readonly tauriArgs: readonly string[];
}

/**
 * 生成以 ASCII Unit Separator (`0x1f`) 拼接的 `CARGO_ENCODED_RUSTFLAGS` 字符串，
 * 确保开发机绝对路径（含 Windows 反斜杠与正斜杠双形式）在 release 二进制中全部重映射为匿名虚拟前缀。
 * @param input 路径与平台单对象入参。
 * @returns `CARGO_ENCODED_RUSTFLAGS` 值与拆解后的参数列表。
 */
export function buildRemapRustflags(input: BuildRemapRustflagsInput): {
  readonly flags: readonly string[];
  readonly encoded: string;
} {
  const hostPlatform = input.platform ?? process.platform;
  const pairs: Array<readonly [string, string]> = [
    [path.resolve(input.rustupHome), '/rustup'],
    [path.resolve(input.cargoHome), '/cargo'],
    [path.resolve(input.repoRoot), '/jimubots'],
  ];

  //G rustc 以最后一条命中的 --remap-path-prefix 为准，更具体的 targetDir 置于 repoRoot 之后。
  if (input.targetDir !== undefined && input.targetDir.trim().length > 0) {
    pairs.push([path.resolve(input.targetDir), '/target']);
  }

  const remapFlags: string[] = [];
  for (const [fromPath, virtualPrefix] of pairs) {
    remapFlags.push(`--remap-path-prefix=${fromPath}=${virtualPrefix}`);
    if (hostPlatform === 'win32') {
      const slashForm = fromPath.replaceAll('\\', '/');
      if (slashForm !== fromPath) {
        remapFlags.push(`--remap-path-prefix=${slashForm}=${virtualPrefix}`);
      }
    }
  }

  const existing = (input.existingEncoded ?? '')
    .split('\x1f')
    .filter((item) => item.length > 0);
  const combined = [...existing, ...remapFlags];
  return {
    flags: combined,
    encoded: combined.join('\x1f'),
  };
}

function isWindowsCDrivePath(candidate: string): boolean {
  const norm = path.resolve(candidate).replaceAll('\\', '/').toLowerCase();
  return norm === 'c:' || norm.startsWith('c:/');
}

function parseShellBuildArgs(args: readonly string[]): ShellBuildCliOptions {
  let noBundle = false;
  let offline = false;
  let outFile: string | undefined;
  let targetTriple: string | undefined;
  const tauriArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--no-bundle') {
      noBundle = true;
      tauriArgs.push(arg);
      continue;
    }
    if (arg === '--offline') {
      offline = true;
      continue;
    }
    if (arg === '--out') {
      const nextVal = args[i + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--out 后面必须指定输出文件路径');
      }
      outFile = path.resolve(REPO_ROOT, nextVal);
      i += 1;
      continue;
    }
    if (arg.startsWith('--out=')) {
      const rawVal = arg.slice('--out='.length);
      if (rawVal.trim().length === 0) {
        throw new Error('--out= 不能为空');
      }
      outFile = path.resolve(REPO_ROOT, rawVal);
      continue;
    }
    if (arg === '--target' && args[i + 1] !== undefined) {
      targetTriple = args[i + 1];
      tauriArgs.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    if (arg.startsWith('--target=')) {
      targetTriple = arg.slice('--target='.length);
    }
    tauriArgs.push(arg);
  }

  if (outFile !== undefined && process.platform === 'win32' && isWindowsCDrivePath(outFile)) {
    throw new Error(`零 C 盘护栏拦截：禁止将输出产物写入 C 盘（${outFile}）`);
  }

  return {
    noBundle,
    offline,
    outFile,
    targetTriple,
    tauriArgs,
  };
}

function setEnvCaseInsensitive(envMap: Record<string, string | undefined>, key: string, value: string): void {
  const lower = key.toLowerCase();
  for (const existing of Object.keys(envMap)) {
    if (existing.toLowerCase() === lower && existing !== key) {
      delete envMap[existing];
    }
  }
  envMap[key] = value;
}

function getEnvCaseInsensitive(envMap: Record<string, string | undefined>, key: string): string {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(envMap)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return '';
}

function findExecutableOnPath(exeName: string, pathEnv: string): boolean {
  for (const entry of pathEnv.split(path.delimiter)) {
    const cleanDir = entry.trim();
    if (cleanDir.length === 0) {
      continue;
    }
    if (fs.existsSync(path.join(cleanDir, exeName))) {
      return true;
    }
  }
  return false;
}

function discoverWinVcvars64(): string | undefined {
  const driveLetters = ['D', 'E', 'F', 'C'];
  const vswhereCandidates: string[] = [];
  for (const drive of driveLetters) {
    const driveRoot = `${drive}:${path.sep}`;
    vswhereCandidates.push(
      path.join(driveRoot, 'Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
      path.join(driveRoot, 'Program Files', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
    );
  }

  for (const vswhere of vswhereCandidates) {
    if (!fs.existsSync(vswhere)) {
      continue;
    }
    const probe = Bun.spawnSync([vswhere, '-latest', '-products', '*', '-property', 'installationPath'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (probe.exitCode === 0) {
      const installRoot = probe.stdout.toString().trim();
      if (installRoot.length > 0) {
        const vcvars = path.join(installRoot, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(vcvars)) {
          return vcvars;
        }
      }
    }
  }
  return undefined;
}

function loadWinVcvarsEnv(vcvarsPath: string, tmpDir: string): Record<string, string> {
  fs.mkdirSync(tmpDir, { recursive: true });
  const helperCmd = path.join(tmpDir, `_build_shell_vc_${String(process.pid)}.cmd`);
  fs.writeFileSync(
    helperCmd,
    `@echo off\r\ncall "${vcvarsPath}" >nul 2>&1\r\nif errorlevel 1 exit /b %errorlevel%\r\nset\r\n`,
    'utf8',
  );
  try {
    const initEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        initEnv[k] = v;
      }
    }
    initEnv.TEMP = tmpDir;
    initEnv.TMP = tmpDir;
    const res = Bun.spawnSync(['cmd.exe', '/d', '/c', helperCmd], {
      env: initEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (res.exitCode !== 0) {
      throw new Error(`执行 vcvars64.bat 失败：${res.stderr.toString() || res.stdout.toString()}`);
    }
    const captured: Record<string, string> = {};
    for (const line of res.stdout.toString().split(/\r?\n/u)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        captured[line.slice(0, idx)] = line.slice(idx + 1);
      }
    }
    return captured;
  } finally {
    fs.rmSync(helperCmd, { force: true });
  }
}

function resolveToolchainHomes(): {
  readonly cargoHome: string;
  readonly rustupHome: string;
  readonly extraCargoBins: readonly string[];
} {
  const defaultCargo = path.join(os.homedir(), '.cargo');
  const defaultRustup = path.join(os.homedir(), '.rustup');
  const portableRoot = path.resolve(REPO_ROOT, '..', 'jimubox', 'vmos', 'cache', 'rust');
  const portableCargo = path.join(portableRoot, 'cargo');
  const portableRustup = path.join(portableRoot, 'rustup');

  let cargoHome = process.env.CARGO_HOME ?? '';
  if (cargoHome.trim().length === 0) {
    cargoHome = fs.existsSync(portableCargo) ? portableCargo : defaultCargo;
  }
  let rustupHome = process.env.RUSTUP_HOME ?? '';
  if (rustupHome.trim().length === 0) {
    rustupHome = fs.existsSync(portableRustup) ? portableRustup : defaultRustup;
  }

  const extraCargoBins = [
    path.join(cargoHome, 'bin'),
    path.join(defaultCargo, 'bin'),
  ].filter((dir) => fs.existsSync(dir));

  return { cargoHome, rustupHome, extraCargoBins };
}

function resolveReleaseExePath(targetDir: string, targetTriple?: string): string {
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const binName = `jimubots${exeSuffix}`;
  if (targetTriple !== undefined && targetTriple.trim().length > 0) {
    return path.join(targetDir, targetTriple.trim(), 'release', binName);
  }
  return path.join(targetDir, 'release', binName);
}

/**
 * CLI 主入口：注入路径重映射与零 C 盘环境变量后执行编译与可选输出。
 */
function main(): void {
  const opts = parseShellBuildArgs(process.argv.slice(2));
  const { cargoHome, rustupHome, extraCargoBins } = resolveToolchainHomes();
  const targetDir =
    process.env.CARGO_TARGET_DIR !== undefined && process.env.CARGO_TARGET_DIR.trim().length > 0
      ? path.resolve(process.env.CARGO_TARGET_DIR)
      : path.join(REPO_ROOT, 'cache', 'rust-target');
  const tmpDir = path.join(REPO_ROOT, 'cache', 'tmp');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const spawnEnv: Record<string, string | undefined> = { ...process.env };
  if (process.platform === 'win32') {
    const currentPath = getEnvCaseInsensitive(spawnEnv, 'PATH');
    if (!findExecutableOnPath('link.exe', currentPath)) {
      const vcvars = discoverWinVcvars64();
      if (vcvars !== undefined) {
        const vcEnv = loadWinVcvarsEnv(vcvars, tmpDir);
        for (const [k, v] of Object.entries(vcEnv)) {
          setEnvCaseInsensitive(spawnEnv, k, v);
        }
      }
    }
  }

  const mergedPath = [...extraCargoBins, getEnvCaseInsensitive(spawnEnv, 'PATH')]
    .filter((item) => item.length > 0)
    .join(path.delimiter);
  setEnvCaseInsensitive(spawnEnv, 'PATH', mergedPath);
  setEnvCaseInsensitive(spawnEnv, 'CARGO_HOME', cargoHome);
  setEnvCaseInsensitive(spawnEnv, 'RUSTUP_HOME', rustupHome);
  setEnvCaseInsensitive(spawnEnv, 'CARGO_TARGET_DIR', targetDir);
  setEnvCaseInsensitive(spawnEnv, 'CARGO_BUILD_JOBS', process.env.CARGO_BUILD_JOBS ?? DEFAULT_BUILD_JOBS);
  if (process.platform === 'win32') {
    const curTemp = getEnvCaseInsensitive(spawnEnv, 'TEMP');
    if (curTemp.length === 0 || isWindowsCDrivePath(curTemp)) {
      setEnvCaseInsensitive(spawnEnv, 'TEMP', tmpDir);
      setEnvCaseInsensitive(spawnEnv, 'TMP', tmpDir);
    }
  }

  const { encoded } = buildRemapRustflags({
    repoRoot: REPO_ROOT,
    cargoHome,
    rustupHome,
    targetDir,
    existingEncoded: process.env.CARGO_ENCODED_RUSTFLAGS,
  });
  setEnvCaseInsensitive(spawnEnv, 'CARGO_ENCODED_RUSTFLAGS', encoded);
  delete spawnEnv.RUSTFLAGS;

  const shellDir = path.join(REPO_ROOT, 'apps', 'shell');
  const shellTauriDir = path.join(shellDir, 'src-tauri');

  if (opts.noBundle) {
    const cargoArgs = ['build', '--release', '-j', getEnvCaseInsensitive(spawnEnv, 'CARGO_BUILD_JOBS')];
    if (opts.offline) {
      cargoArgs.push('--offline');
    }
    if (opts.targetTriple !== undefined && opts.targetTriple.trim().length > 0) {
      cargoArgs.push('--target', opts.targetTriple.trim());
    }
    const cargoBin = findExecutableOnPath(process.platform === 'win32' ? 'cargo.exe' : 'cargo', mergedPath)
      ? 'cargo'
      : path.join(cargoHome, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');

    const result = Bun.spawnSync([cargoBin, ...cargoArgs], {
      cwd: shellTauriDir,
      env: spawnEnv,
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if ((result.exitCode ?? 1) !== 0) {
      process.exit(result.exitCode ?? 1);
    }
  } else {
    const bunxCmd = process.platform === 'win32' ? 'bunx.cmd' : 'bunx';
    const result = Bun.spawnSync([bunxCmd, 'tauri', 'build', ...opts.tauriArgs], {
      cwd: shellDir,
      env: spawnEnv,
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if ((result.exitCode ?? 1) !== 0) {
      process.exit(result.exitCode ?? 1);
    }
  }

  const builtExe = resolveReleaseExePath(targetDir, opts.targetTriple);
  if (opts.outFile !== undefined) {
    if (!fs.existsSync(builtExe)) {
      throw new Error(`未找到编译产物：${builtExe}`);
    }
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });
    const atomicTmp = `${opts.outFile}.tmp.${String(process.pid)}`;
    fs.copyFileSync(builtExe, atomicTmp);
    fs.renameSync(atomicTmp, opts.outFile);

    const bytes = fs.readFileSync(opts.outFile);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    console.log(`[build:shell] 输出产物：${opts.outFile}`);
    console.log(`[build:shell] 大小：${String(bytes.length)} bytes`);
    console.log(`[build:shell] SHA-256：${sha256}`);
  }
}

if (import.meta.main) {
  main();
}
