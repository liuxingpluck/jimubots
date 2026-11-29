/**
 * JimuBots 双形态学习系统与代码 Playground 原生 Bun.build 打包脚本：
 * 将 apps/playground/index.html、main.tsx、App.tsx、双形态模块与 Playground.css 打包至 dist/playground/，
 * 强制校验零外部 CDN 与零根绝对路径静态资产硬编码，确保纯 React 19 超轻量秒开。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Playground 前端源码根目录（本脚本位于 apps/playground/ 下）。 */
const PLAYGROUND_APP_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录（含 node_modules 与 dist/）。 */
const REPO_ROOT = path.resolve(PLAYGROUND_APP_ROOT, '..', '..');

/** 默认构建产物输出目录（dist/playground/）。 */
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'playground');

/** 外部 CDN 静态资产红线检测正则。 */
const EXTERNAL_CDN_RE =
  /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu;

/** 根绝对路径静态资产引用检测正则。 */
const ROOT_ABSOLUTE_ASSET_RE = /(?:src|href)=["']\/(?:assets|static|playground)\//iu;

/** 构建入参选项。 */
export interface BuildPlaygroundOptions {
  readonly outDir?: string;    /** 可选自定义隔离输出目录（默认 dist/playground/） */
}

/** 构建输出结果摘要。 */
export interface BuildPlaygroundResult {
  readonly outDir: string;        /** 构建产物输出根目录 */
  readonly fileCount: number;     /** 产物文件总数 */
  readonly totalBytes: number;    /** 产物总字节数 */
}

/**
 * 执行双形态学习系统前端打包，默认输出静态资源到 dist/playground/。
 * @param buildOptions 可选构建参数（含自定义隔离输出目录 outDir）。
 * @returns 打包产物目录、文件数与总字节数。
 */
export async function buildPlaygroundWeb(
  buildOptions?: BuildPlaygroundOptions,
): Promise<BuildPlaygroundResult> {
  let targetOutDir = DEFAULT_OUT_DIR;
  if (buildOptions?.outDir !== undefined && buildOptions.outDir.trim().length > 0) {
    targetOutDir = path.resolve(buildOptions.outDir);
  }

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(PLAYGROUND_APP_ROOT, 'index.html')],
    outdir: targetOutDir,
    root: PLAYGROUND_APP_ROOT,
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
    throw new Error('apps/playground/Build_Playground.ts：Playground 前端构建失败');
  }

  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('apps/playground/Build_Playground.ts：缺少 index.html 产物');
  }

  //G 校验产物入口 index.html 零外部 CDN 且零根绝对路径硬编码。
  const builtHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (EXTERNAL_CDN_RE.test(builtHtml)) {
    throw new Error('apps/playground/Build_Playground.ts：产物 index.html 检测到外部 CDN 引用');
  }
  if (ROOT_ABSOLUTE_ASSET_RE.test(builtHtml)) {
    throw new Error('apps/playground/Build_Playground.ts：产物 index.html 检测到根绝对路径硬编码');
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

//M 支持通过 `bun apps/playground/Build_Playground.ts` 直接独立执行构建。
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename)
) {
  await buildPlaygroundWeb();
}
