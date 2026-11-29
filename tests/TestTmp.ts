/**
 * 跨平台测试临时目录与符号链接辅助模块：
 * 统一将测试临时目录收敛到 `<repoRoot>/cache/test-tmp/` 下并稳健清理，确保 Windows 下对 `C:\` 写入 0 字节；
 * 若非 Windows 宿主的只读/虚拟共享文件系统（如 vmhgfs-fuse）报 ENOTSUP 不支持 symlink，
 * 仅对需要真实 OS 符号链接的用例回落到 POSIX `/tmp` 并在清理后移除。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** JimuBots 仓库根目录（当前模块位于 `tests/`）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 全仓库测试临时目录总根（受 `.gitignore` 的 `cache/` 忽略）。 */
const TEST_TMP_ROOT = path.join(REPO_ROOT, 'cache', 'test-tmp');

/** POSIX 共享挂载文件系统不支持 symlink 时的兜底根目录（严禁在 Windows 下使用）。 */
const POSIX_SYMLINK_FALLBACK_ROOT = '/tmp';

/** 登记由 POSIX 兜底路径创建的临时目录，防止 removeTestTempDir 越权清理无关路径。 */
const trackedFallbackDirs = new Set<string>();

/**
 * 校验临时目录前缀合法性（非空且禁止包含路径分隔符或 `..`）。
 * @param prefix 目录名前缀。
 * @returns 清理后的前缀文本。
 */
function normalizeTempPrefix(prefix: string): string {
  const cleanPrefix = prefix.trim();
  if (cleanPrefix.length === 0 || cleanPrefix.includes('..') || /[\\/]/u.test(cleanPrefix)) {
    throw new Error(`非法测试临时目录前缀：${prefix}`);
  }
  return cleanPrefix;
}

/**
 * 获取并确保存在测试临时目录根路径（`<repoRoot>/cache/test-tmp`）。
 * @returns 规范化后的测试临时目录根路径。
 */
export function getTestTmpRoot(): string {
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return TEST_TMP_ROOT;
}

/**
 * 在 `<repoRoot>/cache/test-tmp/` 下创建唯一隔离临时目录。
 * @param prefix 目录名前缀（禁止包含路径分隔符或 `..`）。
 * @returns 新建临时目录的绝对路径。
 */
export function createTestTempDir(prefix: string = 'jimu-test-'): string {
  const cleanPrefix = normalizeTempPrefix(prefix);
  const rootDir = getTestTmpRoot();
  return fs.mkdtempSync(path.join(rootDir, cleanPrefix));
}

/**
 * 判断异常是否为 POSIX 共享文件系统（如 vmhgfs-fuse）不支持 symlink 的错误。
 * @param error 捕获的异常对象。
 * @returns 命中非 Windows 的 `ENOTSUP` / `EOPNOTSUPP` 时返回 true。
 */
function isPosixSymlinkUnsupportedError(error: unknown): boolean {
  if (process.platform === 'win32') return false;
  if (typeof error !== 'object' || error === null) return false;

  const errCode = (error as { code?: unknown }).code;
  return errCode === 'ENOTSUP' || errCode === 'EOPNOTSUPP';
}

/**
 * 创建支持符号链接测试的隔离临时目录：
 * 优先在 `<repoRoot>/cache/test-tmp/` 创建（Windows 用 junction 无需管理员且 0 字节写 `C:\`）；
 * 仅在非 Windows 文件系统明确报 ENOTSUP 不支持 symlink 时，才回落到 POSIX `/tmp`。
 * @param prefix 目录名前缀。
 * @returns 支持符号链接测试的隔离临时目录路径。
 */
export function createSymlinkTestTempDir(prefix: string = 'jimu-sym-'): string {
  const cleanPrefix = normalizeTempPrefix(prefix);
  const candidateDir = createTestTempDir(cleanPrefix);
  if (process.platform === 'win32') return candidateDir;

  const probeTarget = path.join(candidateDir, '.sym-target');
  const probeLink = path.join(candidateDir, '.sym-link');
  fs.mkdirSync(probeTarget);
  try {
    fs.symlinkSync(probeTarget, probeLink, 'dir');
    fs.rmSync(probeLink, { force: true });
    fs.rmSync(probeTarget, { recursive: true, force: true });
    return candidateDir;
  } catch (error: unknown) {
    removeTestTempDir(candidateDir);
    if (!isPosixSymlinkUnsupportedError(error)) {
      throw error;
    }

    const fallbackDir = fs.mkdtempSync(path.join(POSIX_SYMLINK_FALLBACK_ROOT, cleanPrefix));
    trackedFallbackDirs.add(path.resolve(fallbackDir));
    return fallbackDir;
  }
}

/**
 * 递归删除由本模块创建的测试临时目录（带 Windows 句柄释放重试）。
 * @param targetDir 待清理的临时目录路径。
 */
export function removeTestTempDir(targetDir: string | undefined): void {
  if (targetDir === undefined || targetDir.trim().length === 0) return;

  const resolvedTarget = path.resolve(targetDir);
  const rootPrefix = `${TEST_TMP_ROOT}${path.sep}`;
  const isTrackedFallback = trackedFallbackDirs.has(resolvedTarget);
  //G 仅允许删除 `cache/test-tmp/` 下目录或已登记的 POSIX 符号链接兜底目录，防止误删仓库其他文件。
  if (!resolvedTarget.startsWith(rootPrefix) && !isTrackedFallback) {
    throw new Error(`拒绝清理非测试临时目录：${resolvedTarget}`);
  }

  fs.rmSync(resolvedTarget, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
  if (isTrackedFallback) {
    trackedFallbackDirs.delete(resolvedTarget);
  }
}

/**
 * 判断异常是否为 Windows 无管理员/开发者模式权限不足导致的符号链接错误。
 * @param error 捕获的异常对象。
 * @returns 命中 Windows `EPERM`/`EACCES` 时返回 true。
 */
function isWindowsSymlinkPermissionError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  if (typeof error !== 'object' || error === null) return false;

  const errCode = (error as { code?: unknown }).code;
  return errCode === 'EPERM' || errCode === 'EACCES';
}

/**
 * 创建跨平台目录符号链接（Windows 使用无需管理员权限的 `junction`，POSIX 使用 `dir`）。
 * @param targetDir 目标目录路径。
 * @param linkPath 待创建的符号链接路径。
 */
export function createDirSymlink(targetDir: string, linkPath: string): void {
  if (process.platform === 'win32') {
    fs.symlinkSync(path.resolve(targetDir), linkPath, 'junction');
    return;
  }

  fs.symlinkSync(targetDir, linkPath, 'dir');
}

/**
 * 尝试创建文件符号链接；若在 Windows 非管理员/未开开发者模式下报 EPERM/EACCES 则返回 false。
 * @param targetFile 目标文件路径。
 * @param linkPath 待创建的文件符号链接路径。
 * @returns 创建成功返回 true；Windows 权限受限跳过返回 false。
 */
export function tryCreateFileSymlink(targetFile: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(targetFile, linkPath, 'file');
    return true;
  } catch (error: unknown) {
    if (isWindowsSymlinkPermissionError(error)) return false;

    throw error;
  }
}
