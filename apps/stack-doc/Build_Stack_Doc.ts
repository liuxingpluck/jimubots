/**
 * JimuBots #266 独立实验调用栈分层文档构建脚本（apps/stack-doc/Build_Stack_Doc.ts）：
 * 1. 先运行 `Gen_Stack_Doc.ts` 实时从 TS/Rust AST 生成 `stack-doc.static.json` 与 `stack-doc.functions.json`；
 * 2. 使用 `Bun.build({ format: 'iife', minify: true })` 打包 React 19 页面至 `dist/stack-doc/assets/`（兼容 `file://`）；
 * 3. 将 `<` 转义为 `\u003c` 后的静态 JSON 内联注入 `dist/stack-doc/index.html`，强校验零外部 CDN 与零根绝对路径。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as genStackDoc from '../../scripts/Gen_Stack_Doc.ts';

/** StackDoc 前端源码目录。 */
const STACK_DOC_APP_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录。 */
const REPO_ROOT = path.resolve(STACK_DOC_APP_ROOT, '..', '..');

/** 默认输出目录（dist/stack-doc/）。 */
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'stack-doc');

/** 外部 CDN 静态资产红线检测正则。 */
const EXTERNAL_CDN_RE =
  /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu;

/** 根绝对路径静态资产引用检测正则。 */
const ROOT_ABSOLUTE_ASSET_RE = /(?:src|href)=["']\/(?:assets|static|stack-doc)\//iu;

/** 构建入参选项。 */
export interface BuildStackDocOptions {
  readonly outDir?: string;    /** 可选覆盖输出目录（默认 dist/stack-doc/） */
}

/** 构建输出结果摘要。 */
export interface BuildStackDocResult {
  readonly outDir: string;        /** 输出根目录 */
  readonly jsAsset: string;       /** 生成的 IIFE 脚本相对路径 */
  readonly cssAsset: string;      /** 生成的样式表相对路径 */
  readonly totalBytes: number;    /** 产物总字节数 */
}

/**
 * 安全转义内联 JSON 文本中的 `<` 为 `\u003c`，防止 `</script` 或 `<!--` 截断 HTML。
 * @param jsonText 原始 JSON 字符串。
 * @returns 可安全写入 `<script type="application/json">` 的文本。
 */
export function escapeInlineJsonForHtml(jsonText: string): string {
  return jsonText.replaceAll('<', '\\u003c');
}

/**
 * 构建独立调用栈分层文档产物至 `dist/stack-doc/`（支持 `file://` 直接打开与 Fastify 同源托管）。
 * @param options 可选输出目录覆盖。
 * @returns 构建结果摘要。
 */
export async function buildStackDocApp(options?: BuildStackDocOptions): Promise<BuildStackDocResult> {
  let targetOutDir = DEFAULT_OUT_DIR;
  if (options?.outDir !== undefined && options.outDir.trim().length > 0) {
    targetOutDir = path.resolve(options.outDir);
  }
  const assetsDir = path.join(targetOutDir, 'assets');
  fs.rmSync(targetOutDir, { recursive: true, force: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  //M 1. 先执行静态 AST + Rust 扫描，生成最新零漂移 stack-doc.static.json 与 stack-doc.functions.json。
  const genResult = genStackDoc.runGenStackDoc({
    repoRoot: REPO_ROOT,
    outDir: targetOutDir,
    checkOnly: false,
  });

  //M 2. 使用 IIFE 格式打包 React 19 前端（保证 Chrome/Edge 在 file:// 协议下无 CORS 阻断）。
  const buildResult = await Bun.build({
    entrypoints: [path.join(STACK_DOC_APP_ROOT, 'Main.tsx')],
    outdir: targetOutDir,
    target: 'browser',
    format: 'iife',
    splitting: false,
    minify: true,
    naming: 'assets/[name]-[hash].[ext]',
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error('apps/stack-doc/Build_Stack_Doc.ts：StackDoc 前端 IIFE 打包失败');
  }

  const jsOutput = buildResult.outputs.find((item) => item.path.endsWith('.js'));
  if (jsOutput === undefined) {
    throw new Error('apps/stack-doc/Build_Stack_Doc.ts：未产出 .js IIFE 文件');
  }
  const jsRelPath = path.relative(targetOutDir, jsOutput.path).split(path.sep).join('/');

  //M 3. 为 StackDoc.css 计算内容短哈希并输出至 assets/。
  const cssSource = fs.readFileSync(path.join(STACK_DOC_APP_ROOT, 'StackDoc.css'), 'utf8');
  const cssHash = crypto.createHash('sha256').update(cssSource, 'utf8').digest('hex').slice(0, 8);
  const cssRelPath = `assets/stack-doc-${cssHash}.css`;
  fs.writeFileSync(path.join(targetOutDir, cssRelPath), cssSource, 'utf8');

  //M 4. 组装 dist/stack-doc/index.html：内联转义后的静态 JSON + 相对路径 CSS/IIFE JS。
  const templateHtml = fs.readFileSync(path.join(STACK_DOC_APP_ROOT, 'index.html'), 'utf8');
  const escapedJson = escapeInlineJsonForHtml(JSON.stringify(genResult.bundle));
  const finalHtml = templateHtml
    .replace('<!--STACK_DOC_CSS-->', `<link rel="stylesheet" href="./${cssRelPath}" />`)
    .replace('<!--STACK_DOC_STATIC-->', escapedJson)
    .replace('<!--STACK_DOC_JS-->', `<script defer src="./${jsRelPath}"></script>`);

  if (EXTERNAL_CDN_RE.test(finalHtml)) {
    throw new Error('apps/stack-doc/Build_Stack_Doc.ts：产物 index.html 检测到外部 CDN 引用');
  }
  if (ROOT_ABSOLUTE_ASSET_RE.test(finalHtml)) {
    throw new Error('apps/stack-doc/Build_Stack_Doc.ts：产物 index.html 检测到根绝对路径硬编码');
  }

  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  fs.writeFileSync(indexHtmlPath, finalHtml, 'utf8');

  const totalBytes =
    fs.statSync(indexHtmlPath).size
    + fs.statSync(path.join(targetOutDir, jsRelPath)).size
    + fs.statSync(path.join(targetOutDir, cssRelPath)).size;

  console.log(
    `[stack-doc] 构建完成：${path.relative(REPO_ROOT, targetOutDir)} `
      + `(js=./${jsRelPath}, css=./${cssRelPath}, total=${(totalBytes / 1024).toFixed(1)} KiB)`,
  );

  return {
    outDir: targetOutDir,
    jsAsset: `./${jsRelPath}`,
    cssAsset: `./${cssRelPath}`,
    totalBytes,
  };
}

const isCli =
  process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  await buildStackDocApp();
}
