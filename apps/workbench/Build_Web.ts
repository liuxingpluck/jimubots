/**
 * 积木AI工作台（清单版）前端原生 Bun.build 打包脚本：
 * 将 web/index.html、web/Main.tsx 与 web/Workbench.css 打包输出到 apps/workbench/dist/web/，
 * 并内置 antd / @ant-design/icons 子路径树摇插件，零 Vite/Webpack 新依赖、零外部 CDN。
 */
import type { BunPlugin } from 'bun';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 工作台根目录（本脚本位于 apps/workbench/ 下）。 */
const WORKBENCH_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录（含 node_modules）。 */
const REPO_ROOT = path.resolve(WORKBENCH_ROOT, '..', '..');

/** 前端打包输出目录。 */
const OUT_DIR = path.join(WORKBENCH_ROOT, 'dist', 'web');

/** 用于静态分析纯运行时代码的转译器。 */
const tsTranspiler = new Bun.Transpiler();

/** 字符串字面量剥离正则（避免注释或字符串中出现库名干扰判断）。 */
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;

/**
 * 从 ES 桶入口源码解析 `export { default as Name } from './subpath'` 映射。
 * @param entryFilePath node_modules 内 ES 入口绝对路径。
 * @param targetPrefix 子路径导入前缀（如 `antd/es/`）。
 * @returns 导出名到子路径模块的映射表。
 */
function loadSubpathExports(entryFilePath: string, targetPrefix: string): Map<string, string> {
  const exportMap = new Map<string, string>();
  if (!fs.existsSync(entryFilePath)) return exportMap;

  const entrySource = fs.readFileSync(entryFilePath, 'utf8');
  const exportPattern = /export\s+\{\s*default\s+as\s+(\w+)\s*\}\s+from\s+['"]\.\/([^'"]+)['"]/gu;
  for (const matched of entrySource.matchAll(exportPattern)) {
    const symbolName = matched[1];
    const subpathName = matched[2];
    if (symbolName !== undefined && subpathName !== undefined) {
      exportMap.set(symbolName, `${targetPrefix}${subpathName}`);
    }
  }
  return exportMap;
}

/**
 * 提取剥离注释、类型与普通字符串后的运行时代码文本。
 * @param filePath 源文件路径。
 * @param sourceWithoutImport 移除目标 import 语句后的源码。
 * @returns 纯运行时分析文本。
 */
function getRuntimeCodeText(filePath: string, sourceWithoutImport: string): string {
  let loaderKind: 'ts' | 'tsx' = 'ts';
  if (filePath.endsWith('.tsx')) {
    loaderKind = 'tsx';
  }
  const transformed = tsTranspiler.transformSync(sourceWithoutImport, loaderKind);
  return transformed.replace(QUOTED_LITERAL_RE, (literal) => ' '.repeat(literal.length));
}

/**
 * 将 `import * as ns from '<pkg>'` 按实际用到的成员重写为精确子路径默认导入。
 * @param filePath 源文件路径。
 * @param sourceText 原始源码。
 * @param packageName 目标包名。
 * @param subpathMap 导出子路径表。
 * @param aliasPrefix 本地别名防冲突前缀。
 * @returns 重写后的源码文本。
 */
function rewriteNamespaceToSubpaths(
  filePath: string,
  sourceText: string,
  packageName: string,
  subpathMap: ReadonlyMap<string, string>,
  aliasPrefix: string,
): string {
  const escapedPkg = packageName.replaceAll('/', '\\/');
  const nsImportRe = new RegExp(`^import\\s+\\*\\s+as\\s+(\\w+)\\s+from\\s+['"]${escapedPkg}['"]\\s*;?`, 'mu');
  const nsMatch = nsImportRe.exec(sourceText);
  if (nsMatch === null) return sourceText;

  const nsAlias = nsMatch[1];
  if (nsAlias === undefined) return sourceText;

  const withoutImport = sourceText.replace(nsImportRe, '');
  const runtimeCode = getRuntimeCodeText(filePath, withoutImport);

  //G 若命名空间对象被整体传递而非仅访问静态成员，保守跳过重写保证语义等价。
  const bareUseRe = new RegExp(`(?<![.\\w$])${nsAlias}(?!\\s*\\.)\\b`, 'u');
  if (bareUseRe.test(runtimeCode)) return sourceText;

  const memberAccessRe = new RegExp(`(?<![.\\w$])${nsAlias}\\.(\\w+)\\b`, 'gu');
  const usedMembers = new Set<string>();
  for (const hit of runtimeCode.matchAll(memberAccessRe)) {
    const memberName = hit[1];
    if (memberName !== undefined && subpathMap.has(memberName)) {
      usedMembers.add(memberName);
    }
  }

  const rewrittenLines = [`import type * as ${nsAlias} from '${packageName}';`];
  for (const memberName of usedMembers) {
    const targetSubpath = subpathMap.get(memberName);
    if (targetSubpath !== undefined) {
      rewrittenLines.push(`import ${aliasPrefix}${memberName} from '${targetSubpath}';`);
    }
  }

  let rewrittenBody = sourceText.replace(nsImportRe, rewrittenLines.join('\n'));
  for (const memberName of usedMembers) {
    const memberReplaceRe = new RegExp(`(?<![.\\w$])${nsAlias}\\.${memberName}\\b`, 'gu');
    rewrittenBody = rewrittenBody.replace(memberReplaceRe, `${aliasPrefix}${memberName}`);
  }
  return rewrittenBody;
}

/**
 * 构建期把 antd 与 @ant-design/icons 命名空间导入拆成子路径直连，减小首屏体积。
 * @param repoRoot 仓库根目录路径。
 * @returns Bun 构建插件对象。
 */
function createAntdSubpathPlugin(repoRoot: string): BunPlugin {
  const antdEntry = path.join(repoRoot, 'node_modules', 'antd', 'es', 'index.js');
  const iconsEntry = path.join(repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js');
  const antdMap = loadSubpathExports(antdEntry, 'antd/es/');
  const iconsMap = loadSubpathExports(iconsEntry, '@ant-design/icons/es/icons/');

  return {
    name: 'workbench-antd-subpath',
    setup(build) {
      build.onLoad({ filter: /[\\/]apps[\\/]workbench[\\/]web[\\/].*\.(?:ts|tsx)$/u }, (args) => {
        const rawSource = fs.readFileSync(args.path, 'utf8');
        let loaderKind: 'ts' | 'tsx' = 'ts';
        if (args.path.endsWith('.tsx')) {
          loaderKind = 'tsx';
        }
        if (!rawSource.includes('antd') && !rawSource.includes('@ant-design/icons')) {
          return { contents: rawSource, loader: loaderKind };
        }

        let updatedSource = rewriteNamespaceToSubpaths(args.path, rawSource, 'antd', antdMap, '__antd_');
        updatedSource = rewriteNamespaceToSubpaths(
          args.path,
          updatedSource,
          '@ant-design/icons',
          iconsMap,
          '__icon_',
        );
        return { contents: updatedSource, loader: loaderKind };
      });
    },
  };
}

/** 前端打包结果摘要。 */
export interface WorkbenchWebBuildResult {
  readonly outDir: string;      /** 打包输出目录绝对路径 */
  readonly fileCount: number;   /** 输出产物文件总数 */
}

/**
 * 执行独立工作台前端打包，输出静态资源到 apps/workbench/dist/web/。
 * @returns 打包产物数量与输出目录。
 */
export async function buildWorkbenchWeb(): Promise<WorkbenchWebBuildResult> {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(WORKBENCH_ROOT, 'web', 'index.html')],
    outdir: OUT_DIR,
    root: path.join(WORKBENCH_ROOT, 'web'),
    target: 'browser',
    splitting: false,
    minify: true,
    plugins: [createAntdSubpathPlugin(REPO_ROOT)],
    naming: { entry: '[dir]/[name].[ext]', chunk: 'assets/[name]-[hash].[ext]', asset: 'assets/[name]-[hash].[ext]' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error('Build_Web.ts：前端构建失败');
  }

  const indexHtmlPath = path.join(OUT_DIR, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('Build_Web.ts：缺少 dist/web/index.html 产物');
  }

  for (const outputArtifact of buildResult.outputs) {
    const relOutput = path.relative(WORKBENCH_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`${relOutput}  ${sizeKb} KiB`);
  }
  return { outDir: OUT_DIR, fileCount: buildResult.outputs.length };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await buildWorkbenchWeb();
}
