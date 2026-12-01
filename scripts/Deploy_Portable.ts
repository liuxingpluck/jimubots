/**
 * JimuBots v0.8 便携版统一部署脚本：
 * 将仓库构建出的 `dist/jimubots.exe`、`dist/jimubots-server.exe` 与静态前端资源
 * （`dist/web`、`dist/checklist`、`dist/playground` 及可选 `dist/knowledge`、`dist/program`）
 * 干净同步到便携运行目录（默认读取 `JIMUBOTS_PORTABLE_DIR` 或推导为同级 `../../JimuBots`）。
 *
 * 支持两种目录布局：
 * - `--layout flat`（默认，向后兼容）：二进制与静态目录平铺在 `<dest>/` 与 `<dest>/dist/`；
 * - `--layout runtime`（清爽目录）：根目录仅留 `jimubots.exe`、`runtime/` 与现有 `jimubotsData/`，
 *   后端与静态资源全收敛至 `<dest>/runtime/`，并安全清理根目录历史残留项。
 *
 * 用法：
 *   bun scripts/Deploy_Portable.ts [--dest <dir>] [--layout flat|runtime] [--dry-run] [--skip-missing]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 部署目录布局模式。 */
export type DeployPortableLayout = 'flat' | 'runtime';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** `runtime` 布局下保留在目标根目录的单文件入口清单。 */
export const ROOT_BINARIES = ['jimubots.exe'] as const;

/** `runtime` 布局下移入 `<dest>/runtime/` 的后端可执行文件清单。 */
export const RUNTIME_BINARIES = ['jimubots-server.exe'] as const;

/** `flat` 兼容布局下部署到目标根目录的全量二进制清单。 */
const REQUIRED_BINARY_FILES = [...ROOT_BINARIES, ...RUNTIME_BINARIES] as const;

/** 常规静态前端产物子目录（缺省报错，传 --skip-missing 时允许跳过）。 */
const STANDARD_STATIC_SUBDIRS = ['web', 'checklist', 'playground'] as const;

/** 可选静态前端产物子目录（存在即同步，不存在自动跳过）。 */
const OPTIONAL_STATIC_SUBDIRS = ['knowledge', 'program'] as const;

/** `runtime` 布局升级时允许从根目录安全清理的白名单历史残留条目（严禁包含 `jimubots.exe` 与数据目录）。 */
export const LEGACY_ROOT_CLEAN_ENTRIES = [
  'jimubots-server.exe',
  'web',
  'checklist',
  'playground',
  'knowledge',
  'program',
  'dist',
] as const;

/** `runtime` 布局下必须被迁入 `runtime/` 而绝不允许残留在根目录的旧引擎条目小写集合。 */
const LEGACY_ROOT_ENTRY_SET = new Set<string>(LEGACY_ROOT_CLEAN_ENTRIES.map((entry) => entry.toLowerCase()));

/** 禁止作为部署目标或覆盖对象的运行时数据目录段（小写归一化比较）。 */
const PROTECTED_DATA_DIR_SEGMENTS = new Set([
  'jimubotsdata',    /** v0.8 独立运行时数据目录 */
  'legacydata',      /** 受保护的历史旧版数据目录 */
]);

/** `runtime` 清爽目录根目录自检允许保留的条目（小写归一化）。 */
const ALLOWED_RUNTIME_ROOT_ENTRIES = new Set<string>([
  'jimubots.exe',
  'runtime',
  ...PROTECTED_DATA_DIR_SEGMENTS,
]);

/** 禁止写入系统 C 盘的路径特征匹配器（遵循 JM007 不硬编码盘符斜杠）。 */
const SYSTEM_C_DRIVE_PATTERN = /^c:/iu;

/** CLI 帮助文本。 */
const DEPLOY_PORTABLE_USAGE = [
  '用法：',
  '  bun scripts/Deploy_Portable.ts [--dest <dir>] [--layout flat|runtime] [--dry-run] [--skip-missing]',
  '',
  '参数：',
  '  --dest <dir>              指定部署目标根目录（默认读取 JIMUBOTS_PORTABLE_DIR 或推导为 ../../JimuBots）',
  '  --layout flat|runtime     目录布局：flat 为兼容平铺（默认），runtime 为根目录极简收纳模式',
  '  --dry-run                 预演部署计划并打印摘要，不实际写入或删除目标文件',
  '  --skip-missing            允许跳过尚未编出的可选静态目录（web / checklist / playground）',
  '  -h, --help                显示本帮助信息',
].join('\n');

/** 解析后的便携版部署 CLI 参数。 */
export interface DeployPortableCliOptions {
  readonly destDir: string;
  readonly sourceDistDir: string;
  readonly layout: DeployPortableLayout;
  readonly dryRun: boolean;
  readonly skipMissing: boolean;
  readonly showHelp: boolean;
}

/** 单个二进制文件同步摘要。 */
export interface SyncedBinarySummary {
  readonly fileName: string;
  readonly sourcePath: string;
  readonly destPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dryRun: boolean;
}

/** 单个静态目录同步摘要。 */
export interface SyncedStaticDirSummary {
  readonly subdir: string;
  readonly sourceDir: string;
  readonly destTargets: readonly string[];
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly dryRun: boolean;
}

/** `deployPortable` 执行结果汇总。 */
export interface DeployPortableResult {
  readonly destDir: string;
  readonly sourceDistDir: string;
  readonly layout: DeployPortableLayout;
  readonly dryRun: boolean;
  readonly cleanedLegacyEntries: readonly string[];
  readonly binaries: readonly SyncedBinarySummary[];
  readonly syncedDirs: readonly SyncedStaticDirSummary[];
  readonly syncedDocs: readonly SyncedBinarySummary[];
  readonly skippedDirs: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * 判断候选路径是否与受保护根目录相同或位于其内部（大小写不敏感以兼容 Windows NTFS）。
 * @param candidate 归一化绝对路径。
 * @param blockedRoot 受保护根目录绝对路径。
 * @returns 命中受保护路径返回 true。
 */
function isSameOrInsidePath(candidate: string, blockedRoot: string): boolean {
  const normCandidate = path.resolve(candidate).toLowerCase();
  const normBlocked = path.resolve(blockedRoot).toLowerCase();
  if (normCandidate === normBlocked) return true;

  return normCandidate.startsWith(normBlocked + path.sep);
}

/**
 * 校验部署目标目录安全性：拒绝空值、系统 C 盘、仓根内部及 `jimubotsData` / `legacyData` 数据目录。
 * @param input 包含原始目标文本、解析后绝对路径与可选仓根的路径校验单对象入参。
 * @returns 命中安全护栏时返回中文拦截说明，安全返回 undefined。
 */
export function getBlockedDeployDestReason(input: {
  readonly rawDest: string;
  readonly resolvedDest: string;
  readonly repoRoot?: string;
}): string | undefined {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const trimmed = input.rawDest.trim();
  if (trimmed.length === 0) return '部署目标目录 --dest 不能为空';

  const parsedRoot = path.parse(input.resolvedDest).root;
  if (
    SYSTEM_C_DRIVE_PATTERN.test(trimmed)
    || SYSTEM_C_DRIVE_PATTERN.test(input.resolvedDest)
    || SYSTEM_C_DRIVE_PATTERN.test(parsedRoot)
  ) {
    return `路径安全护栏拦截：严禁部署到系统 C 盘（${input.resolvedDest}）`;
  }

  //G 严禁把部署产物同步到 jimubots 源码仓库内部，防止污染仓内源码与 Git 工作树。
  if (isSameOrInsidePath(input.resolvedDest, repoRoot)) {
    return `路径安全护栏拦截：禁止将便携产物部署到仓库内部（${input.resolvedDest}）`;
  }

  //G 严禁目标路径本身落入受保护数据目录或旧版兄弟源码仓库。
  for (const candidateText of [trimmed, input.resolvedDest]) {
    const segments = candidateText.split(/[\\/]+/u);
    for (const seg of segments) {
      if (PROTECTED_DATA_DIR_SEGMENTS.has(seg.toLowerCase())) {
        return `路径安全护栏拦截：严禁覆盖或写入数据目录 ${seg}（${input.resolvedDest}）`;
      }
    }
  }

  const sourceParentRoot = path.resolve(repoRoot, '..');
  const protectedRepos = [
    path.join(sourceParentRoot, 'jmbots'),
    path.join(sourceParentRoot, 'jimubox'),
  ];
  for (const protectedRepo of protectedRepos) {
    if (isSameOrInsidePath(input.resolvedDest, protectedRepo)) {
      return `路径安全护栏拦截：严禁部署到受保护仓库 ${protectedRepo}`;
    }
  }

  return undefined;
}

/**
 * 校验并返回规范化布局模式参数。
 * @param rawLayout 原始布局文本。
 * @returns `'flat'` 或 `'runtime'`。
 */
function parseDeployLayoutValue(rawLayout: string): DeployPortableLayout {
  const normalized = rawLayout.trim().toLowerCase();
  if (normalized === 'flat') return 'flat';
  if (normalized === 'runtime') return 'runtime';

  throw new Error(`不支持的 --layout 取值：${rawLayout}（仅支持 flat 或 runtime）`);
}

/**
 * 解析 `scripts/Deploy_Portable.ts` 命令行参数（遵循 `#783` 单对象入参）。
 * @param input 包含参数切片与可选仓库根目录覆盖的单对象入参。
 * @returns 校验并归一化后的部署配置。
 */
export function parseDeployArgs(input: {
  readonly args: readonly string[];
  readonly repoRoot?: string;
}): DeployPortableCliOptions {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const envPortableDir = process.env.JIMUBOTS_PORTABLE_DIR?.trim();
  let rawDest = path.resolve(repoRoot, '..', '..', 'JimuBots');
  if (envPortableDir !== undefined && envPortableDir.length > 0) {
    rawDest = envPortableDir;
  }
  let layout: DeployPortableLayout = 'flat';
  let dryRun = false;
  let skipMissing = false;
  let showHelp = false;

  for (let idx = 0; idx < input.args.length; idx += 1) {
    const arg = input.args[idx];
    if (arg === undefined) {
      continue;
    }

    if (arg === '--help' || arg === '-h') {
      showHelp = true;
      continue;
    }

    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }

    if (arg === '--skip-missing') {
      skipMissing = true;
      continue;
    }

    if (arg === '--layout') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--layout 后面必须指定 flat 或 runtime');
      }
      layout = parseDeployLayoutValue(nextVal);
      idx += 1;
      continue;
    }

    if (arg.startsWith('--layout=')) {
      layout = parseDeployLayoutValue(arg.slice('--layout='.length));
      continue;
    }

    if (arg === '--dest') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--dest 后面必须指定目标目录路径');
      }
      rawDest = nextVal;
      idx += 1;
      continue;
    }

    if (arg.startsWith('--dest=')) {
      rawDest = arg.slice('--dest='.length);
      continue;
    }

    throw new Error(`不支持的部署参数：${arg}`);
  }

  const trimmedDest = rawDest.trim();
  if (trimmedDest.length === 0) {
    throw new Error('部署目标目录 --dest 不能为空');
  }

  const destDir = path.resolve(trimmedDest);
  const blockedReason = getBlockedDeployDestReason({
    rawDest: trimmedDest,
    resolvedDest: destDir,
    repoRoot,
  });
  if (blockedReason !== undefined) {
    throw new Error(blockedReason);
  }

  return {
    destDir,
    sourceDistDir: path.join(repoRoot, 'dist'),
    layout,
    dryRun,
    skipMissing,
    showHelp,
  };
}

/**
 * 流式计算磁盘文件的 64 位小写十六进制 SHA-256 摘要。
 * @param filePath 目标文件路径。
 * @returns SHA-256 摘要字符串。
 */
function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(65_536);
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
 * 递归统计目录内文件数量与总字节数。
 * @param dirPath 待统计的目录绝对路径。
 * @returns 文件个数与总字节数。
 */
function collectDirectoryStats(dirPath: string): { readonly fileCount: number; readonly totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = collectDirectoryStats(entryPath);
      fileCount += nested.fileCount;
      totalBytes += nested.totalBytes;
      continue;
    }
    if (entry.isFile()) {
      const stat = fs.statSync(entryPath);
      fileCount += 1;
      totalBytes += stat.size;
    }
  }
  return { fileCount, totalBytes };
}

/**
 * 原子复制单个二进制文件到目标路径（先写 `.tmp.<pid>` 再原子重命名）。
 * @param input 包含源文件、目标文件与演习标志的单对象入参。
 */
function copyBinaryAtomically(input: {
  readonly sourceFile: string;
  readonly targetFile: string;
  readonly dryRun: boolean;
}): void {
  if (input.dryRun) return;

  fs.mkdirSync(path.dirname(input.targetFile), { recursive: true });
  const stagePath = `${input.targetFile}.tmp.${String(process.pid)}`;
  try {
    fs.copyFileSync(input.sourceFile, stagePath);
    fs.renameSync(stagePath, input.targetFile);
  } finally {
    if (fs.existsSync(stagePath)) {
      fs.rmSync(stagePath, { force: true });
    }
  }
}

/**
 * 干净同步单个静态产物子目录到目标路径（临时暂存目录完整拷贝后替换，消除历史哈希 chunk 残留）。
 * @param input 包含源目录、目标目录与演习标志的单对象入参。
 */
function syncStaticDirectoryClean(input: {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly dryRun: boolean;
}): void {
  const leafLower = path.basename(input.targetDir).toLowerCase();
  if (PROTECTED_DATA_DIR_SEGMENTS.has(leafLower)) {
    throw new Error(`安全护栏阻断：拒绝覆盖受保护数据目录 ${input.targetDir}`);
  }
  if (input.dryRun) return;

  fs.mkdirSync(path.dirname(input.targetDir), { recursive: true });
  const stageDir = `${input.targetDir}.staging.${String(process.pid)}`;
  fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try {
    fs.cpSync(input.sourceDir, stageDir, { recursive: true, force: true });
    fs.rmSync(input.targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.renameSync(stageDir, input.targetDir);
  } finally {
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

/**
 * 在 `runtime` 清爽目录模式下安全清理根目录白名单历史残留条目，绝不触碰 `jimubots.exe` 或受保护数据目录。
 * @param input 目标根目录与演习标志单对象入参。
 * @returns 实际命中并清理的历史条目名数组。
 */
function cleanLegacyRootEntries(input: {
  readonly destDir: string;
  readonly dryRun: boolean;
}): readonly string[] {
  if (!fs.existsSync(input.destDir)) return [];

  const cleaned: string[] = [];
  for (const entryName of LEGACY_ROOT_CLEAN_ENTRIES) {
    const lowerName = entryName.toLowerCase();
    if (lowerName === 'jimubots.exe' || PROTECTED_DATA_DIR_SEGMENTS.has(lowerName)) {
      continue;
    }
    const candidatePath = path.join(input.destDir, entryName);
    if (!fs.existsSync(candidatePath)) {
      continue;
    }
    if (!input.dryRun) {
      fs.rmSync(candidatePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    cleaned.push(entryName);
  }
  return cleaned;
}

/**
 * 校验 `runtime` 模式部署后的目标根目录：
 * - 仅对仍残留在根目录的旧引擎条目（`LEGACY_ROOT_CLEAN_ENTRIES`）抛出硬错误；
 * - 对用户自建文件或目录仅记录清晰警告，避免误伤便携目录内的用户说明或日志。
 * @param destDir 部署目标根目录。
 * @returns 根目录发现的非标准用户自建条目名数组（无则为空数组）。
 */
export function verifyCleanRuntimeRootEntries(destDir: string): readonly string[] {
  if (!fs.existsSync(destDir)) {
    throw new Error(`部署后目标根目录不存在：${destDir}`);
  }
  const rootEntries = fs.readdirSync(destDir);
  const legacyRemaining: string[] = [];
  const userCustomEntries: string[] = [];
  for (const entry of rootEntries) {
    const lowerEntry = entry.toLowerCase();
    if (ALLOWED_RUNTIME_ROOT_ENTRIES.has(lowerEntry)) {
      continue;
    }
    if (LEGACY_ROOT_ENTRY_SET.has(lowerEntry)) {
      legacyRemaining.push(entry);
      continue;
    }
    userCustomEntries.push(entry);
  }
  if (legacyRemaining.length > 0) {
    throw new Error(`runtime 布局自检失败：根目录仍残留未迁移旧引擎条目 [${legacyRemaining.join(', ')}]`);
  }
  if (userCustomEntries.length > 0) {
    console.warn(
      `[deploy-portable] 警告：根目录存在用户自建或非标准条目（已保留未触碰）：[${userCustomEntries.join(', ')}]`,
    );
  }
  return userCustomEntries;
}

/**
 * 执行 JimuBots v0.8 便携版构建产物部署同步：
 * - `flat` 布局（默认兼容）：复制全量二进制至 `<dest>/`，同步静态目录至 `<dest>/<subdir>` 与 `<dest>/dist/<subdir>`；
 * - `runtime` 布局（清爽目录）：清理根目录历史残留后，仅留 `jimubots.exe` 在根目录，
 *   将 `jimubots-server.exe` 与全部静态资源收敛进 `<dest>/runtime/`，绝不触碰 `<dest>/jimubotsData`。
 * @param options 解析并校验后的部署参数。
 * @returns 部署执行摘要对象。
 */
export function deployPortable(options: DeployPortableCliOptions): DeployPortableResult {
  if (!fs.existsSync(options.sourceDistDir)) {
    throw new Error(`源构建目录不存在：${options.sourceDistDir}，请先完成构建`);
  }

  let cleanedLegacyEntries: readonly string[] = [];
  if (options.layout === 'runtime') {
    cleanedLegacyEntries = cleanLegacyRootEntries({
      destDir: options.destDir,
      dryRun: options.dryRun,
    });
    if (!options.dryRun) {
      fs.mkdirSync(path.join(options.destDir, 'runtime'), { recursive: true });
    }
  }

  const binarySpecs: Array<{ readonly fileName: string; readonly destDir: string }> = [];
  if (options.layout === 'runtime') {
    for (const rootBin of ROOT_BINARIES) {
      binarySpecs.push({ fileName: rootBin, destDir: options.destDir });
    }
    const runtimeDir = path.join(options.destDir, 'runtime');
    for (const runtimeBin of RUNTIME_BINARIES) {
      binarySpecs.push({ fileName: runtimeBin, destDir: runtimeDir });
    }
  }
  if (options.layout !== 'runtime') {
    for (const fileName of REQUIRED_BINARY_FILES) {
      binarySpecs.push({ fileName, destDir: options.destDir });
    }
  }

  const binaries: SyncedBinarySummary[] = [];
  for (const binSpec of binarySpecs) {
    const sourcePath = path.join(options.sourceDistDir, binSpec.fileName);
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(`缺少必需便携二进制产物：${sourcePath}（请先构建后再执行部署）`);
    }

    const destPath = path.join(binSpec.destDir, binSpec.fileName);
    const stat = fs.statSync(sourcePath);
    const sha256 = computeFileSha256(sourcePath);
    copyBinaryAtomically({
      sourceFile: sourcePath,
      targetFile: destPath,
      dryRun: options.dryRun,
    });
    binaries.push({
      fileName: binSpec.fileName,
      sourcePath,
      destPath,
      sizeBytes: stat.size,
      sha256,
      dryRun: options.dryRun,
    });
  }

  const optionalSet = new Set<string>(OPTIONAL_STATIC_SUBDIRS);
  const allSubdirs = [...STANDARD_STATIC_SUBDIRS, ...OPTIONAL_STATIC_SUBDIRS];
  const syncedDirs: SyncedStaticDirSummary[] = [];
  const skippedDirs: string[] = [];

  for (const subdir of allSubdirs) {
    const sourceDir = path.join(options.sourceDistDir, subdir);
    const existsDir = fs.existsSync(sourceDir) && fs.statSync(sourceDir).isDirectory();
    if (!existsDir) {
      if (optionalSet.has(subdir) || options.skipMissing) {
        skippedDirs.push(subdir);
        continue;
      }
      throw new Error(`缺少静态前端构建目录：${sourceDir}（如需先跳过可传 --skip-missing）`);
    }

    const stats = collectDirectoryStats(sourceDir);
    const destTargets: string[] = [];
    if (options.layout === 'runtime') {
      destTargets.push(path.join(options.destDir, 'runtime', subdir));
    }
    if (options.layout !== 'runtime') {
      destTargets.push(path.join(options.destDir, subdir), path.join(options.destDir, 'dist', subdir));
    }

    for (const targetDir of destTargets) {
      syncStaticDirectoryClean({ sourceDir, targetDir, dryRun: options.dryRun });
    }
    syncedDirs.push({
      subdir,
      sourceDir,
      destTargets,
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
      dryRun: options.dryRun,
    });
  }

  const syncedDocs: SyncedBinarySummary[] = [];
  const warnings: string[] = [];
  if (options.layout === 'runtime') {
    const sourceArchMapPath = path.resolve(options.sourceDistDir, '..', 'docs', 'architecture-map.html');
    const targetArchMapPath = path.join(options.destDir, 'runtime', 'docs', 'architecture-map.html');
    if (fs.existsSync(sourceArchMapPath) && fs.statSync(sourceArchMapPath).isFile()) {
      const docStat = fs.statSync(sourceArchMapPath);
      const docSha256 = computeFileSha256(sourceArchMapPath);
      copyBinaryAtomically({
        sourceFile: sourceArchMapPath,
        targetFile: targetArchMapPath,
        dryRun: options.dryRun,
      });
      syncedDocs.push({
        fileName: 'architecture-map.html',
        sourcePath: sourceArchMapPath,
        destPath: targetArchMapPath,
        sizeBytes: docStat.size,
        sha256: docSha256,
        dryRun: options.dryRun,
      });
    }
    if (!fs.existsSync(sourceArchMapPath)) {
      const missingMsg = `未找到架构图谱文档 ${sourceArchMapPath}，已跳过同步 runtime/docs/architecture-map.html`;
      warnings.push(missingMsg);
      console.warn(`[deploy-portable] 警告：${missingMsg}`);
    }
  }

  if (options.layout === 'runtime' && !options.dryRun) {
    const customRootEntries = verifyCleanRuntimeRootEntries(options.destDir);
    if (customRootEntries.length > 0) {
      warnings.push(`根目录保留非标准用户条目: ${customRootEntries.join(', ')}`);
    }
  }

  return {
    destDir: options.destDir,
    sourceDistDir: options.sourceDistDir,
    layout: options.layout,
    dryRun: options.dryRun,
    cleanedLegacyEntries,
    binaries,
    syncedDirs,
    syncedDocs,
    skippedDirs,
    warnings,
  };
}

/**
 * 格式化并打印便携版部署摘要。
 * @param result 部署结果汇总对象。
 */
function printDeploySummary(result: DeployPortableResult): void {
  let modeLabel = 'LIVE (已写入)';
  if (result.dryRun) {
    modeLabel = 'DRY-RUN (仅预演，未改动磁盘)';
  }

  console.log(`[deploy-portable] 模式: ${modeLabel} | layout=${result.layout}`);
  console.log(`[deploy-portable] 源构建目录: ${result.sourceDistDir}`);
  console.log(`[deploy-portable] 部署目标目录: ${result.destDir}`);
  if (result.layout === 'runtime') {
    console.log(`[deploy-portable] cleaned legacy root entries: ${String(result.cleanedLegacyEntries.length)}`);
  }

  for (const bin of result.binaries) {
    const mbText = (bin.sizeBytes / (1024 * 1024)).toFixed(2);
    console.log(
      `[deploy-portable] 二进制: ${bin.fileName} -> ${bin.destPath} (${mbText} MiB, sha256=${bin.sha256.slice(0, 12)})`,
    );
  }

  for (const dirItem of result.syncedDirs) {
    const kbText = (dirItem.totalBytes / 1024).toFixed(1);
    console.log(
      `[deploy-portable] 静态目录: ${dirItem.subdir} (${String(dirItem.fileCount)} files, ${kbText} KB) -> `
        + dirItem.destTargets.join(' | '),
    );
  }

  for (const docItem of result.syncedDocs) {
    const kbText = (docItem.sizeBytes / 1024).toFixed(1);
    console.log(`[deploy-portable] 架构文档: ${docItem.fileName} (${kbText} KB) -> ${docItem.destPath}`);
  }

  if (result.skippedDirs.length > 0) {
    console.log(`[deploy-portable] 跳过缺失/可选目录: ${result.skippedDirs.join(', ')}`);
  }
  console.log('[deploy-portable] 数据目录保护: jimubotsData / legacyData 未触碰');
}

/**
 * CLI 主入口：解析参数并执行便携版部署同步。
 */
function main(): void {
  const options = parseDeployArgs({ args: process.argv.slice(2) });
  if (options.showHelp) {
    console.log(DEPLOY_PORTABLE_USAGE);
    return;
  }

  const result = deployPortable(options);
  printDeploySummary(result);
}

if (import.meta.main) {
  try {
    main();
  } catch (err: unknown) {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[deploy-portable] 失败：${detail}`);
    process.exit(1);
  }
}
