/**
 * JimuBots 极简独立清单前端原生 Bun.build 打包脚本：
 * 将 apps/checklist/index.html、App.tsx 与 Checklist.css 打包输出到 dist/checklist/，
 * 零外部 CDN、零根绝对路径硬编码、纯 React 19 超轻量体积（秒开）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 清单前端源码根目录（本脚本位于 apps/checklist/ 下）。 */
const CHECKLIST_APP_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录（含 node_modules 与 dist/）。 */
const REPO_ROOT = path.resolve(CHECKLIST_APP_ROOT, '..', '..');

/** 默认构建产物输出目录（dist/checklist/）。 */
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'checklist');

/** 外部 CDN 静态资产红线检测正则。 */
const EXTERNAL_CDN_RE = /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu;

/** 根绝对路径静态资产引用检测正则。 */
const ROOT_ABSOLUTE_ASSET_RE = /(?:src|href)=["']\/(?:assets|static|checklist)\//iu;

/** 构建入参选项。 */
export interface BuildChecklistOptions {
  readonly outDir?: string;    /** 可选自定义隔离输出目录（默认 dist/checklist/） */
}

/** 构建输出结果摘要。 */
export interface BuildChecklistResult {
  readonly outDir: string;        /** 构建产物输出根目录 */
  readonly fileCount: number;     /** 产物文件总数 */
  readonly totalBytes: number;    /** 产物总字节数 */
}

/**
 * 执行极简独立清单前端打包，默认输出静态资源到 dist/checklist/。
 * @param options 可选构建参数（含自定义隔离输出目录 outDir）。
 * @returns 打包产物目录、文件数与总字节数。
 */
export async function buildChecklistWeb(options?: BuildChecklistOptions): Promise<BuildChecklistResult> {
  let targetOutDir = DEFAULT_OUT_DIR;
  if (options?.outDir !== undefined && options.outDir.trim().length > 0) {
    targetOutDir = path.resolve(options.outDir);
  }

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(CHECKLIST_APP_ROOT, 'index.html')],
    outdir: targetOutDir,
    root: CHECKLIST_APP_ROOT,
    target: 'browser',
    splitting: false,
    minify: true,
    naming: {
      entry: '[dir]/[name].[ext]',
      chunk: 'assets/[name]-[hash].[ext]',
      asset: 'assets/[name]-[hash].[ext]',
    },
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  if (!buildResult.success) {
    for (const logEntry of buildResult.logs) {
      console.error(logEntry);
    }
    throw new Error('apps/checklist/Build_Checklist.ts：清单前端构建失败');
  }

  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('apps/checklist/Build_Checklist.ts：缺少 index.html 产物');
  }

  //G 校验产物入口 index.html 零外部 CDN 且零根绝对路径硬编码。
  const builtHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (EXTERNAL_CDN_RE.test(builtHtml)) {
    throw new Error('apps/checklist/Build_Checklist.ts：产物 index.html 检测到外部 CDN 引用');
  }
  if (ROOT_ABSOLUTE_ASSET_RE.test(builtHtml)) {
    throw new Error('apps/checklist/Build_Checklist.ts：产物 index.html 检测到根绝对路径硬编码');
  }

  let totalBytes = 0;
  for (const outputArtifact of buildResult.outputs) {
    totalBytes += outputArtifact.size;
    const relOutput = path.relative(REPO_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`${relOutput}  ${sizeKb} KiB`);
  }

  return {
    outDir: targetOutDir,
    fileCount: buildResult.outputs.length,
    totalBytes,
  };
}

//M 支持通过 `bun apps/checklist/Build_Checklist.ts` 直接独立执行构建。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await buildChecklistWeb();
}
