/**
 * JimuBots v0.8 独立知识库前端原生 Bun.build 打包脚本：
 * 将 apps/knowledge/web/index.html、Main.tsx 与 Knowledge.css 打包输出到 dist/knowledge/，
 * 内置 antd / @ant-design/icons 子路径树摇重写插件，零外部 CDN、零根绝对路径硬编码。
 */
import type { BunPlugin } from 'bun';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 独立知识库前端源码根目录（本脚本位于 apps/knowledge/web/ 下）。 */
const KB_WEB_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录（含 node_modules 与 dist/）。 */
const REPO_ROOT = path.resolve(KB_WEB_ROOT, '..', '..', '..');

/** 默认构建产物输出目录（仅清理并写入 dist/knowledge/）。 */
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'knowledge');

/** 用于静态分析纯运行时代码的转译器。 */
const tsTranspiler = new Bun.Transpiler();

/** 字符串字面量剥离正则（防止注释与字符串中出现库名干扰成员访问分析）。 */
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;

/** 外部 CDN 与根绝对路径静态资产红线检测正则。 */
const EXTERNAL_CDN_RE = /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu;

/** 根绝对路径静态资产引用检测正则。 */
const ROOT_ABSOLUTE_ASSET_RE = /(?:src|href)=["']\/(?:assets|static|kb)\//iu;

/**
 * 从 ES 桶入口源码解析 `export { default as Name } from './subpath'` 映射。
 * @param entryFilePath node_modules 内 ES 入口绝对路径。
 * @param targetPrefix 子路径导入前缀（如 `antd/es/`）。
 * @returns 导出名到子路径模块的映射表。
 */
function loadSubpathExports(entryFilePath: string, targetPrefix: string): Map<string, string> {
  const exportMap = new Map<string, string>();
  if (!fs.existsSync(entryFilePath)) return exportMap;

  //M 匹配 ES 入口桶导出的 `export { default as Name } from './subpath'` 映射。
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
 * 提取剥离注释、类型与普通字符串后的纯运行时代码文本。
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

  //M 剥离原命名空间导入语句后提取纯运行时代码，避免注释或类型位置干扰成员识别。
  const withoutImport = sourceText.replace(nsImportRe, '');
  const runtimeCode = getRuntimeCodeText(filePath, withoutImport);

  //G 若命名空间对象被整体传递而非仅访问静态成员，保守跳过重写保证语义等价。
  const bareUseRe = new RegExp(`(?<![.\\w$])${nsAlias}(?!\\s*\\.)\\b`, 'u');
  if (bareUseRe.test(runtimeCode)) return sourceText;

  //M 收集运行时实际访问的子模块成员名，并保留纯类型 import type 以维持类型检查兼容。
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
 * 构建期将 antd 与 @ant-design/icons 命名空间导入拆成子路径直连，减小首屏体积。
 * @param repoRoot 仓库根目录路径。
 * @returns Bun 构建插件对象。
 */
function createKbAntdSubpathPlugin(repoRoot: string): BunPlugin {
  const antdEntry = path.join(repoRoot, 'node_modules', 'antd', 'es', 'index.js');
  const iconsEntry = path.join(repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js');
  const antdMap = loadSubpathExports(antdEntry, 'antd/es/');
  const iconsMap = loadSubpathExports(iconsEntry, '@ant-design/icons/es/icons/');

  return {
    name: 'jimubots-kb-antd-subpath',    /** 知识库前端树摇插件标识 */
    /** 注册 Bun 构建期源码加载拦截器，把命名空间导入改写为子路径树摇导入。 */
    setup(build) {
      build.onLoad({ filter: /[\\/]apps[\\/]knowledge[\\/]web[\\/][^\\/]+\.(?:ts|tsx)$/u }, (args) => {
        const rawSource = fs.readFileSync(args.path, 'utf8');
        let loaderKind: 'ts' | 'tsx' = 'ts';
        if (args.path.endsWith('.tsx')) {
          loaderKind = 'tsx';
        }
        //M 未引入 antd 或图标库的源码文件直接原样透传，减少额外扫描开销。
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

/**
 * 执行 JimuBots 独立知识库前端打包，默认输出静态资源到 dist/knowledge/。
 * @param options 可选构建参数（含自定义隔离输出目录 outDir）。
 * @returns 打包产物目录与文件数量。
 */
export async function buildKnowledgeWeb(options?: {
  readonly outDir?: string;    /** 可选自定义输出目录（默认 dist/knowledge/） */
}): Promise<{
  readonly outDir: string;       /** 构建产物输出根目录 */
  readonly fileCount: number;    /** 产物文件总数 */
}> {
  let targetOutDir = DEFAULT_OUT_DIR;
  if (options?.outDir !== undefined && options.outDir.trim().length > 0) {
    targetOutDir = path.resolve(options.outDir);
  }

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(KB_WEB_ROOT, 'index.html')],     /** 知识库前端 HTML 构建入口 */
    outdir: targetOutDir,                                    /** 静态产物输出根目录 */
    root: KB_WEB_ROOT,                                       /** 相对路径基准目录 */
    target: 'browser',                                       /** 面向浏览器环境打包 */
    splitting: false,                                        /** 禁用代码分割产出自包含单包 */
    minify: true,                                            /** 启用生产级压缩混淆 */
    plugins: [createKbAntdSubpathPlugin(REPO_ROOT)],         /** 挂载 antd / icons 子路径树摇插件 */
    naming: {
      entry: '[dir]/[name].[ext]',                           /** 保留入口 HTML 文件名 */
      chunk: 'assets/[name]-[hash].[ext]',                   /** JS 产物输出至 assets/ 并附内容哈希 */
      asset: 'assets/[name]-[hash].[ext]',                   /** CSS 与静态资源输出至 assets/ 并附哈希 */
    },
    define: { 'process.env.NODE_ENV': '"production"' },      /** 注入生产模式环境变量 */
  });

  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error('apps/knowledge/web/Build_Kb.ts：知识库前端构建失败');
  }

  //G 校验产物入口 index.html 存在、零外部 CDN 且零根绝对路径硬编码。
  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('apps/knowledge/web/Build_Kb.ts：缺少 index.html 产物');
  }
  const builtHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (EXTERNAL_CDN_RE.test(builtHtml)) {
    throw new Error('apps/knowledge/web/Build_Kb.ts：产物 index.html 检测到外部 CDN 引用');
  }
  if (ROOT_ABSOLUTE_ASSET_RE.test(builtHtml)) {
    throw new Error('apps/knowledge/web/Build_Kb.ts：产物 index.html 检测到根绝对路径硬编码');
  }

  for (const outputArtifact of buildResult.outputs) {
    const relOutput = path.relative(REPO_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`${relOutput}  ${sizeKb} KiB`);
  }
  return {
    outDir: targetOutDir,                     /** 产物输出根目录 */
    fileCount: buildResult.outputs.length,    /** 本次构建输出文件数 */
  };
}

//M 支持通过 `bun apps/knowledge/web/Build_Kb.ts` 直接独立执行构建。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await buildKnowledgeWeb();
}
