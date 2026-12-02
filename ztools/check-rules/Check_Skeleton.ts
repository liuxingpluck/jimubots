/**
 * 主线骨架四件套体量体检工具（JM010 配套输出）：
 * 仅统计去除注释与空行后的纯代码行数并强制校验合计 ≤ 600 行，同时打印含注释总行数供参考。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as jimubotsPlugin from '../eslint-plugin-jimubots/index.mjs';

/** 主线骨架四件套基路径清单（优先匹配 .ts，不存在则匹配 .js）。 */
export const SKELETON_CORE_BASES: readonly string[] = [
  'src/Main',
  'src/Resources',
  'src/Sessions',
  'src/Tools',
];

/**
 * 解析当前生效的主线骨架四件套文件路径（兼容 TS 骨架与 JS+JSDoc 骨架）。
 * @param repoRoot 仓库根目录。
 * @returns 实际存在的四件套相对路径清单。
 */
function resolveSkeletonFiles(repoRoot: string): string[] {
  const files: string[] = [];
  for (const base of SKELETON_CORE_BASES) {
    const tsPath = `${base}.ts`;
    if (fs.existsSync(path.resolve(repoRoot, tsPath))) {
      files.push(tsPath);
      continue;
    }
    files.push(`${base}.js`);
  }
  return files;
}

/** 主线骨架四件套去注释纯代码合计行数红线。 */
export const SKELETON_LINE_BUDGET = 600;

/**
 * 计算文本有效总行数（含注释与空行，忽略文件尾换行产生的空尾行）。
 * @param text 文件全文。
 * @returns 总行数。
 */
export function countSourceLines(text: string): number {
  return jimubotsPlugin.countSourceLines(text);
}

/**
 * 统计仓库四件套纯代码行数与含注释总行数，并核验纯代码是否越界。
 * @param repoRoot 仓库根目录。
 * @param budget 纯代码行数红线，默认 600。
 * @returns 逐文件明细、纯代码合计、含注释总行数与是否通过。
 */
export function checkSkeletonLines(
  repoRoot: string,
  budget: number = SKELETON_LINE_BUDGET,
): {
  items: Array<{ file: string; pureLines: number; rawLines: number }>;
  total: number;
  rawTotal: number;
  ok: boolean;
} {
  const items: Array<{ file: string; pureLines: number; rawLines: number }> = [];
  let total = 0;
  let rawTotal = 0;

  for (const file of resolveSkeletonFiles(repoRoot)) {
    const abs = path.resolve(repoRoot, file);
    let pureLines = 0;
    let rawLines = 0;
    if (fs.existsSync(abs)) {
      const content = fs.readFileSync(abs, 'utf8');
      pureLines = jimubotsPlugin.countPureCodeLines(content);
      rawLines = jimubotsPlugin.countSourceLines(content);
    }
    items.push({ file, pureLines, rawLines });
    total += pureLines;
    rawTotal += rawLines;
  }

  return { items, total, rawTotal, ok: total <= budget };
}

const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isMain) {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const report = checkSkeletonLines(repoRoot);
  const detail = report.items
    .map((item) => `${path.basename(item.file)}=${item.pureLines}/${item.rawLines}`)
    .join(', ');
  const summary = `四件套纯代码 ${report.total}/${SKELETON_LINE_BUDGET} 行（含注释共 ${report.rawTotal} 行；${detail}）`;
  const message = `[check:skeleton] ${summary}`;
  if (!report.ok) {
    console.error(`${message} — 超出红线！`);
    process.exit(1);
  }
  console.log(message);
}
