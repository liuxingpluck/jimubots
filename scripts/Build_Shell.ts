/**
 * JimuBots Tauri 桌面壳子发布构建包装脚本：
 * 1. 动态推导当前构建机的仓库根、Cargo/Rustup 与可选共享 target 目录，通过 `CARGO_ENCODED_RUSTFLAGS`
 *    注入 `--remap-path-prefix`（零本机路径硬编码，且原生兼容含空格路径）；
 * 2. 防止开发机绝对路径经 `core::panic::Location` 泄露进发布二进制产物；
 * 3. 透传全部 CLI 参数给 `bunx tauri build`。
 *
 * 用法：
 *   bun scripts/Build_Shell.ts [--bundles ...] [--target ...]
 */
import * as os from 'node:os';
import * as path from 'node:path';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 构建 `--remap-path-prefix` 参数列表的纯函数入参。 */
export interface BuildRemapRustflagsInput {
  readonly repoRoot: string;              /** 仓库根目录绝对路径 */
  readonly cargoHome: string;             /** Cargo 主目录绝对路径 */
  readonly rustupHome: string;            /** Rustup 主目录绝对路径 */
  readonly targetDir?: string;            /** 可选外部 CARGO_TARGET_DIR 绝对路径 */
  readonly platform?: NodeJS.Platform;    /** 目标宿主机平台（默认 process.platform） */
  readonly existingEncoded?: string;      /** 已有 CARGO_ENCODED_RUSTFLAGS 原始值 */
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

/**
 * CLI 主入口：注入路径重映射环境变量后调用 `tauri build`。
 */
function main(): void {
  const cargoHome = process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo');
  const rustupHome = process.env.RUSTUP_HOME ?? path.join(os.homedir(), '.rustup');
  const targetDir = process.env.CARGO_TARGET_DIR;
  const { encoded } = buildRemapRustflags({
    repoRoot: REPO_ROOT,
    cargoHome,
    rustupHome,
    targetDir,
    existingEncoded: process.env.CARGO_ENCODED_RUSTFLAGS,
  });

  //M 过滤旧 RUSTFLAGS 避免与 CARGO_ENCODED_RUSTFLAGS 冲突（Cargo 规定后者优先）。
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: encoded,
  };
  delete spawnEnv.RUSTFLAGS;

  const extraArgs = process.argv.slice(2);
  const shellDir = path.join(REPO_ROOT, 'apps', 'shell');
  const result = Bun.spawnSync(['bunx', 'tauri', 'build', ...extraArgs], {
    cwd: shellDir,
    env: spawnEnv,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  process.exit(result.exitCode ?? 1);
}

if (import.meta.main) {
  main();
}
