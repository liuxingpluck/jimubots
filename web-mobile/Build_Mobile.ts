/**
 * 积木 AI 独立手机端前端构建脚本（原生 Bun.build + Sass 编译 + AntD/Icons 子路径树摇）：
 * 将 web-mobile/index.html、web-mobile/Main.tsx 与 web-mobile/styles/main.scss
 * 打包输出到仓库内 dist/web-mobile/（HTML 静态资源统一使用 ./assets/...，适配 /m/ 与公网映射）。
 */
import type { BunPlugin } from 'bun';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sass from 'sass';

/** 手机端源码目录绝对路径。 */
const MOBILE_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(MOBILE_ROOT, '..');

/** 默认手机端静态产物输出目录（仅写入仓内 dist/web-mobile/）。 */
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'web-mobile');

/** 纯运行时代码分析用的 Bun 转译器实例。 */
const tsTranspiler = new Bun.Transpiler();

/** 字符串字面量剥离正则（防止误替换字符串文本中的包名或成员）。 */
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;

/**
 * 从 node_modules 包入口读取默认导出子路径映射字典。
 * @param input 包入口文件路径与目标子路径前缀。
 * @returns 导出符号名到子路径模块的映射表。
 */
function loadSubpathExports(input: {
  /** 包 ES 模块主入口绝对路径。 */
  readonly entryFilePath: string;
  /** 目标子路径前缀（如 antd/es/）。 */
  readonly targetPrefix: string;
}): Map<string, string> {
  const exportMap = new Map<string, string>();
  if (!fs.existsSync(input.entryFilePath)) return exportMap;

  const entrySource = fs.readFileSync(input.entryFilePath, 'utf8');
  const exportPattern = /export\s+\{\s*default\s+as\s+(\w+)\s*\}\s+from\s+['"]\.\/([^'"]+)['"]/gu;
  for (const matched of entrySource.matchAll(exportPattern)) {
    const symbolName = matched[1];
    const subpathName = matched[2];
    if (symbolName !== undefined && subpathName !== undefined) {
      exportMap.set(symbolName, `${input.targetPrefix}${subpathName}`);
    }
  }
  return exportMap;
}

/**
 * 提取剥离注释、类型注解与字符串字面量后的纯运行时文本。
 * @param input 源文件路径与去除 import 后的代码文本。
 * @returns 纯运行时分析字符串。
 */
function getRuntimeCodeText(input: {
  /** 源文件磁盘路径。 */
  readonly filePath: string;
  /** 剥离目标 import 语句后的源码文本。 */
  readonly sourceWithoutImport: string;
}): string {
  let loaderKind: 'ts' | 'tsx' = 'ts';
  if (input.filePath.endsWith('.tsx')) {
    loaderKind = 'tsx';
  }
  const transformed = tsTranspiler.transformSync(input.sourceWithoutImport, loaderKind);
  return transformed.replace(QUOTED_LITERAL_RE, (literal) => ' '.repeat(literal.length));
}

/**
 * 将命名空间导入改写为按需子路径默认导入，大幅缩减手机端打包体积。
 * @param input 文件路径、源码、目标包名、子路径映射表与本地别名前缀。
 * @returns 改写后的源码字符串。
 */
function rewriteNamespaceToSubpaths(input: {
  /** 源文件磁盘路径。 */
  readonly filePath: string;
  /** 当前文件源码文本。 */
  readonly sourceText: string;
  /** 需要按需重写的包名。 */
  readonly packageName: string;
  /** 包内符号到子路径的映射表。 */
  readonly subpathMap: ReadonlyMap<string, string>;
  /** 本地按需导入别名前缀。 */
  readonly aliasPrefix: string;
}): string {
  const escapedPkg = input.packageName.replaceAll('/', '\\/');
  const nsImportRe = new RegExp(`^import\\s+\\*\\s+as\\s+(\\w+)\\s+from\\s+['"]${escapedPkg}['"]\\s*;?`, 'mu');
  const nsMatch = nsImportRe.exec(input.sourceText);
  if (nsMatch === null) return input.sourceText;

  const nsAlias = nsMatch[1];
  if (nsAlias === undefined) return input.sourceText;

  const withoutImport = input.sourceText.replace(nsImportRe, '');
  const runtimeCode = getRuntimeCodeText({ filePath: input.filePath, sourceWithoutImport: withoutImport });
  const bareUseRe = new RegExp(`(?<![.\\w$])${nsAlias}(?!\\s*\\.)\\b`, 'u');
  if (bareUseRe.test(runtimeCode)) return input.sourceText;

  const memberAccessRe = new RegExp(`(?<![.\\w$])${nsAlias}\\.(\\w+)\\b`, 'gu');
  const usedMembers = new Set<string>();
  for (const hit of runtimeCode.matchAll(memberAccessRe)) {
    const memberName = hit[1];
    if (memberName !== undefined && input.subpathMap.has(memberName)) {
      usedMembers.add(memberName);
    }
  }

  const rewrittenLines = [`import type * as ${nsAlias} from '${input.packageName}';`];
  for (const memberName of usedMembers) {
    const targetSubpath = input.subpathMap.get(memberName);
    if (targetSubpath !== undefined) {
      rewrittenLines.push(`import ${input.aliasPrefix}${memberName} from '${targetSubpath}';`);
    }
  }

  let rewrittenBody = input.sourceText.replace(nsImportRe, rewrittenLines.join('\n'));
  for (const memberName of usedMembers) {
    const memberReplaceRe = new RegExp(`(?<![.\\w$])${nsAlias}\\.${memberName}\\b`, 'gu');
    rewrittenBody = rewrittenBody.replace(memberReplaceRe, `${input.aliasPrefix}${memberName}`);
  }
  return rewrittenBody;
}

/**
 * 构造 Sass 编译插件（将 .scss 编译为标准压缩 CSS，零 Tailwind）。
 * @returns BunPlugin 实例。
 */
function createSassPlugin(): BunPlugin {
  return {
    name: 'jimubots-mobile-sass-compiler',
    /** 注册 .scss 文件拦截编译钩子。 */
    setup(build): void {
      build.onLoad({ filter: /\.scss$/u }, (args) => {
        const compiled = sass.compile(args.path, { style: 'compressed' });
        return {
          contents: compiled.css,
          loader: 'css',
        };
      });
    },
  };
}

/**
 * 构造 Ant Design 6 与图标库按需子路径重写插件。
 * @param input 仓库根目录路径。
 * @returns BunPlugin 实例。
 */
function createAntdSubpathPlugin(input: {
  /** 仓库根目录绝对路径。 */
  readonly repoRoot: string;
}): BunPlugin {
  const antdEntry = path.join(input.repoRoot, 'node_modules', 'antd', 'es', 'index.js');
  const iconsEntry = path.join(input.repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js');
  const antdMap = loadSubpathExports({ entryFilePath: antdEntry, targetPrefix: 'antd/es/' });
  const iconsMap = loadSubpathExports({
    entryFilePath: iconsEntry,
    targetPrefix: '@ant-design/icons/es/icons/',
  });

  return {
    name: 'jimubots-mobile-antd-subpath',
    /** 拦截 web-mobile/ 下 TS/TSX 源码重写命名空间导入。 */
    setup(build): void {
      build.onLoad({ filter: /[\\/]web-mobile[\\/].+\.(?:ts|tsx)$/u }, (args) => {
        if (args.path.endsWith('Build_Mobile.ts')) return undefined;

        const rawSource = fs.readFileSync(args.path, 'utf8');
        let loaderKind: 'ts' | 'tsx' = 'ts';
        if (args.path.endsWith('.tsx')) {
          loaderKind = 'tsx';
        }
        if (!rawSource.includes('antd') && !rawSource.includes('@ant-design/icons')) {
          return { contents: rawSource, loader: loaderKind };
        }

        let updated = rewriteNamespaceToSubpaths({
          filePath: args.path,
          sourceText: rawSource,
          packageName: 'antd',
          subpathMap: antdMap,
          aliasPrefix: '__antd_',
        });
        updated = rewriteNamespaceToSubpaths({
          filePath: args.path,
          sourceText: updated,
          packageName: '@ant-design/icons',
          subpathMap: iconsMap,
          aliasPrefix: '__icon_',
        });
        return { contents: updated, loader: loaderKind };
      });
    },
  };
}

/**
 * 规范化输出 index.html 中的静态资源引用为 `./assets/...`（兼容 `/m/` 与 `/m/index.html` 子路径托管）。
 * @param input 打包生成的 index.html 磁盘绝对路径。
 * @returns 无返回值。
 */
function normalizeIndexHtmlAssetPaths(input: {
  /** index.html 产物绝对路径。 */
  readonly indexHtmlPath: string;
}): void {
  const rawHtml = fs.readFileSync(input.indexHtmlPath, 'utf8');
  const normalized = rawHtml
    .replaceAll('href="/assets/', 'href="./assets/')
    .replaceAll('src="/assets/', 'src="./assets/')
    .replaceAll('href="assets/', 'href="./assets/')
    .replaceAll('src="assets/', 'src="./assets/');
  if (normalized !== rawHtml) {
    fs.writeFileSync(input.indexHtmlPath, normalized, 'utf8');
  }
}

/**
 * 执行独立手机端前端构建并输出静态资源至仓库 dist/web-mobile/ 目录。
 * 调用方：由 `npm run build:mobile` 或外部构建脚本直接执行。
 * @param options 可选自定义输出目录配置。
 * @returns 输出目录与产物总数。
 */
export async function buildMobileWeb(options?: {
  /** 可选自定义构建产物输出目录。 */
  readonly outDir?: string;
}): Promise<{
  /** 实际产物输出目录绝对路径。 */
  readonly outDir: string;
  /** 生成的文件总数量。 */
  readonly fileCount: number;
}> {

  //==========================================================
  //  1. 解析输出目录、清空旧产物并启动 Bun.build 全量打包
  //==========================================================
  let targetOutDir = OUT_DIR;
  if (options !== undefined && options.outDir !== undefined && options.outDir.trim().length > 0) {
    targetOutDir = path.resolve(options.outDir);
  }

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(MOBILE_ROOT, 'index.html')],
    outdir: targetOutDir,
    root: MOBILE_ROOT,
    target: 'browser',
    splitting: false,
    minify: true,
    plugins: [createSassPlugin(), createAntdSubpathPlugin({ repoRoot: REPO_ROOT })],
    naming: {
      entry: '[dir]/[name].[ext]',
      chunk: 'assets/[name]-[hash].[ext]',
      asset: 'assets/[name]-[hash].[ext]',
    },
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  //==========================================================
  //  2. 校验构建产物、规整相对路径引用并打印产物体积统计
  //==========================================================
  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error('web-mobile/Build_Mobile.ts：手机端前端构建失败');
  }

  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('web-mobile/Build_Mobile.ts：缺少 index.html 产物');
  }

  normalizeIndexHtmlAssetPaths({ indexHtmlPath });

  for (const outputArtifact of buildResult.outputs) {
    const relOutput = path.relative(REPO_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`${relOutput}  ${sizeKb} KiB`);
  }
  return {
    outDir: targetOutDir,
    fileCount: buildResult.outputs.length,
  };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await buildMobileWeb();
}
