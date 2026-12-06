/**
 * 积木 AI 全新前端构建脚本（原生 Bun.build + Sass 编译 + AntD/Icons 子路径树摇）：
 * 将 web/index.html、web/Main.tsx 与 web/styles/main.scss 打包输出到仓库内 dist/web/。
 */
import type { BunPlugin } from 'bun';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sass from 'sass';

/** 前端源码目录。 */
const WEB_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录。 */
const REPO_ROOT = path.resolve(WEB_ROOT, '..');

/** 默认前端静态产物输出目录（仅写入仓内 dist/web/）。 */
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'web');

/** 纯运行时代码分析用的 Bun 转译器。 */
const tsTranspiler = new Bun.Transpiler();

/** 字符串字面量剥离正则。 */
const QUOTED_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;

/**
 * 从 node_modules 中读取包的默认导出子路径映射表。
 * @param input 入口绝对路径与子路径前缀。
 * @returns 导出名到子路径模块的映射字典。
 */
function loadSubpathExports(input: {
  readonly entryFilePath: string;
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
 * 提取剥离注释、类型注解与字面量后的纯运行时文本，防止误改非代码文本。
 * @param input 源文件路径与剥离 import 后的代码文本。
 * @returns 纯运行时分析字符串。
 */
function getRuntimeCodeText(input: {
  readonly filePath: string;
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
 * 将命名空间导入改写为按需子路径默认导入以减小打包体积。
 * @param input 文件路径、源码、目标包名、子路径映射表与本地别名前缀。
 * @returns 改写后的源码字符串。
 */
function rewriteNamespaceToSubpaths(input: {
  readonly filePath: string;
  readonly sourceText: string;
  readonly packageName: string;
  readonly subpathMap: ReadonlyMap<string, string>;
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
 * 构造 Sass 编译插件（将 .scss 编译为标准压缩 CSS，零 Tailwind 与原子化类）。
 * @returns BunPlugin 实例。
 */
function createSassPlugin(): BunPlugin {
  return {
    name: 'jimubots-sass-compiler',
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
function createAntdSubpathPlugin(input: { readonly repoRoot: string }): BunPlugin {
  const antdEntry = path.join(input.repoRoot, 'node_modules', 'antd', 'es', 'index.js');
  const iconsEntry = path.join(input.repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js');
  const antdMap = loadSubpathExports({ entryFilePath: antdEntry, targetPrefix: 'antd/es/' });
  const iconsMap = loadSubpathExports({
    entryFilePath: iconsEntry,
    targetPrefix: '@ant-design/icons/es/icons/',
  });

  return {
    name: 'jimubots-antd-subpath',
    /** 拦截 web/ 下 TS/TSX 源码重写命名空间导入。 */
    setup(build): void {
      build.onLoad({ filter: /[\\/]web[\\/].+\.(?:ts|tsx)$/u }, (args) => {
        if (args.path.endsWith('Build_Web.ts')) return undefined;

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
 * 执行全新前端构建并输出静态资源至仓库 dist/web/ 目录。
 * @param options 可选自定义输出目录配置。
 * @returns 输出目录与产物总数。
 */
export async function buildChatWeb(options?: {
  readonly outDir?: string;
}): Promise<{ readonly outDir: string; readonly fileCount: number }> {

  //==========================================================
  //  1. 解析输出目录、清空旧产物并启动 Bun.build 全量打包
  //==========================================================
  let targetOutDir = OUT_DIR;
  if (options !== undefined && options.outDir !== undefined && options.outDir.trim().length > 0) {
    targetOutDir = path.resolve(options.outDir);
  }

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(WEB_ROOT, 'index.html')],
    outdir: targetOutDir,
    root: WEB_ROOT,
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
  //  2. 校验构建结果、复制公开静态资源并打印产物体积统计
  //==========================================================
  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error('web/Build_Web.ts：前端构建失败');
  }

  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('web/Build_Web.ts：缺少 index.html 产物');
  }

  const skillSrcPath = path.join(WEB_ROOT, 'public', 'SKILL.md');
  let extraCount = 0;
  if (fs.existsSync(skillSrcPath)) {
    fs.copyFileSync(skillSrcPath, path.join(targetOutDir, 'SKILL.md'));
    extraCount = 1;
  }

  for (const outputArtifact of buildResult.outputs) {
    const relOutput = path.relative(REPO_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`${relOutput}  ${sizeKb} KiB`);
  }
  return {
    outDir: targetOutDir,
    fileCount: buildResult.outputs.length + extraCount,
  };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await buildChatWeb();
}
