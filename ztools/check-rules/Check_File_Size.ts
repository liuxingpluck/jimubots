/**
 * 单文件 600 行只降不升棘轮门禁工具（`check:file-size`）：
 * 扫描 `src/`、`web/`、`apps/` 目录下全部 `.ts` / `.tsx` / `.rs` 源码文件（跳过构建产物、测试、静态资源与自动生成文件），
 * 强制新文件与常规文件 ≤ 600 行；历史超标白名单 `File_Size_Baseline.json` 中的文件仅允许保持或缩小，严禁膨胀。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as jimubotsPlugin from '../eslint-plugin-jimubots/index.mjs';

/** 单文件源码行数硬上限。 */
export const FILE_SIZE_LINE_LIMIT = 600;

/** 需要扫描的顶层源码根目录列表。 */
export const SCAN_ROOT_DIRS: readonly string[] = ['src', 'web', 'apps'];

/** 纳入单文件行数审计的源码扩展名集合。 */
export const SCANNED_EXTENSIONS = new Set<string>(['.ts', '.tsx', '.rs']);

/** 递归扫描时直接跳过的目录名集合。 */
export const SKIPPED_DIR_NAMES = new Set<string>([
  'node_modules',    /** 第三方依赖目录 */
  'dist',            /** 编译构建产物目录 */
  'target',          /** Rust Cargo 编译产物目录 */
  'tests',           /** 自动化测试目录 */
  'assets',          /** 静态资源目录 */
  '.git',            /** Git 版本库元数据目录 */
]);

/** 跳过行数审计的自动生成文件相对路径集合（统一正斜杠）。 */
export const SKIPPED_REL_FILES = new Set<string>([
  'web/SkeletonSpineGenerated.ts',    /** 由 scripts/Gen_Skeleton_Spine.ts 自动生成的骨架竖图快照 */
]);

/** 历史超标白名单基线文件相对路径。 */
export const BASELINE_REL_PATH = 'ztools/check-rules/File_Size_Baseline.json';

/** 单条单文件行数越界违例记录。 */
export interface FileSizeViolation {
  readonly file: string;                                  /** 相对仓库根目录的正斜杠文件路径 */
  readonly actualLines: number;                           /** 当前文件有效总行数 */
  readonly maxAllowedLines: number;                       /** 允许的最大行数（600 或历史基线值） */
  readonly kind: 'new-exceeds-limit' | 'baseline-grew';   /** 违例类型（新文件超 600 / 历史文件膨胀） */
}

/** 单文件行数棘轮检查汇总报告。 */
export interface FileSizeCheckReport {
  readonly ok: boolean;                              /** 是否全部通过校验 */
  readonly limit: number;                            /** 生效的新文件行数硬上限 */
  readonly scannedFiles: number;                     /** 实际纳入审计的源码文件总数 */
  readonly baselineCount: number;                    /** 历史超标白名单登记文件总数 */
  readonly violations: readonly FileSizeViolation[]; /** 全部违例明细列表 */
}

/**
 * 将磁盘绝对路径转换为相对仓库根的正斜杠路径。
 * @param repoRoot 仓库根目录。
 * @param absPath 目标文件绝对路径。
 * @returns 归一化正斜杠相对路径。
 */
function toRelPosixPath(repoRoot: string, absPath: string): string {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

/**
 * 递归收集指定目录下所有纳入行数审计的源码相对路径（按字典序稳定排列）。
 * @param repoRoot 仓库根目录。
 * @param currentDir 当前递归目录绝对路径。
 * @param out 结果数组。
 */
function collectSourceFiles(repoRoot: string, currentDir: string, out: string[]): void {
  if (!fs.existsSync(currentDir)) return;

  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((entryA, entryB) => entryA.name.localeCompare(entryB.name));

  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      collectSourceFiles(repoRoot, absPath, out);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (!SCANNED_EXTENSIONS.has(ext)) {
      continue;
    }
    const relPath = toRelPosixPath(repoRoot, absPath);
    if (SKIPPED_REL_FILES.has(relPath)) {
      continue;
    }
    out.push(relPath);
  }
}

/**
 * 读取并校验 `File_Size_Baseline.json` 中的历史超标白名单映射表。
 * @param baselinePath 基线文件绝对路径。
 * @returns 相对路径到历史最大允许行数的只读映射表。
 */
export function loadFileSizeBaseline(baselinePath: string): ReadonlyMap<string, number> {
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`[check:file-size] 缺失历史超标基线文件：${baselinePath}`);
  }
  const rawText = fs.readFileSync(baselinePath, 'utf8');
  const parsed: unknown = JSON.parse(rawText);
  if (typeof parsed !== 'object' || parsed === null || !('files' in parsed)) {
    throw new Error('[check:file-size] File_Size_Baseline.json 格式非法：缺少 files 对象');
  }
  const filesObj = (parsed as { readonly files: unknown }).files;
  if (typeof filesObj !== 'object' || filesObj === null || Array.isArray(filesObj)) {
    throw new Error('[check:file-size] File_Size_Baseline.json 格式非法：files 必须为键值对象');
  }

  const baselineMap = new Map<string, number>();
  for (const [rawKey, rawVal] of Object.entries(filesObj as Record<string, unknown>)) {
    const normKey = rawKey.split('\\').join('/');
    if (typeof rawVal !== 'number' || !Number.isInteger(rawVal) || rawVal <= 0) {
      throw new Error(`[check:file-size] 基线条目 ${normKey} 的行数上限必须为正整数`);
    }
    baselineMap.set(normKey, rawVal);
  }
  return baselineMap;
}

/**
 * 执行全仓单文件 600 行只降不升棘轮审计。
 * @param repoRoot 仓库根目录。
 * @param options 可选行数上限与基线路径覆盖（供测试复用）。
 * @returns 结构化审计报告。
 */
export function checkFileSizeRatchet(
  repoRoot: string,
  options?: {
    readonly limit?: number;          /** 可选覆盖单文件行数上限（默认 600） */
    readonly baselinePath?: string;   /** 可选覆盖基线文件绝对路径 */
  },
): FileSizeCheckReport {
  const limit = options?.limit ?? FILE_SIZE_LINE_LIMIT;
  const baselinePath = options?.baselinePath ?? path.resolve(repoRoot, BASELINE_REL_PATH);
  const baselineMap = loadFileSizeBaseline(baselinePath);

  const relFiles: string[] = [];
  for (const rootDir of SCAN_ROOT_DIRS) {
    collectSourceFiles(repoRoot, path.resolve(repoRoot, rootDir), relFiles);
  }

  const violations: FileSizeViolation[] = [];
  for (const relFile of relFiles) {
    const absFile = path.resolve(repoRoot, relFile);
    const content = fs.readFileSync(absFile, 'utf8');
    const actualLines = jimubotsPlugin.countSourceLines(content);
    const baselineLines = baselineMap.get(relFile);

    if (baselineLines === undefined) {
      if (actualLines > limit) {
        violations.push({
          file: relFile,
          actualLines,
          maxAllowedLines: limit,
          kind: 'new-exceeds-limit',
        });
      }
      continue;
    }

    if (actualLines > baselineLines) {
      violations.push({
        file: relFile,
        actualLines,
        maxAllowedLines: baselineLines,
        kind: 'baseline-grew',
      });
    }
  }

  return {
    ok: violations.length === 0,
    limit,
    scannedFiles: relFiles.length,
    baselineCount: baselineMap.size,
    violations,
  };
}

/**
 * 格式化单条违例的可读中文告警行。
 * @param violation 单条行数违例记录。
 * @returns 可读中文错误说明。
 */
function formatViolationLine(violation: FileSizeViolation): string {
  let reason = `新文件/常规文件超过 ${String(FILE_SIZE_LINE_LIMIT)} 行上限`;
  if (violation.kind === 'baseline-grew') {
    reason = '历史超标白名单文件膨胀，违反只降不升棘轮';
  }
  return (
    `  - ${violation.file}: 当前 ${String(violation.actualLines)} 行，`
    + `允许上限 ${String(violation.maxAllowedLines)} 行（${reason}）`
  );
}

const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isMain) {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const report = checkFileSizeRatchet(repoRoot);
  if (!report.ok) {
    console.error(
      `[check:file-size] 失败：发现 ${String(report.violations.length)} 个文件超出单文件行数红线`
      + `（共扫描 ${String(report.scannedFiles)} 个源码文件）：`,
    );
    for (const violation of report.violations) {
      console.error(formatViolationLine(violation));
    }
    process.exit(1);
  }
  console.log(
    `[check:file-size] 通过：全部新文件 ≤ ${String(report.limit)} 行，`
    + `历史超标白名单 ${String(report.baselineCount)} 个文件均未膨胀`
    + `（共扫描 ${String(report.scannedFiles)} 个源码文件）`,
  );
}
