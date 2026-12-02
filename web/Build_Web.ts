/**
 * JimuBots 主聊天与控制台前端原生 Bun.build 打包脚本：
 * 将 web/index.html、web/Main.tsx 与 web/Chat.css 打包输出到 dist/web/，
 * 并内置 antd / @ant-design/icons 子路径树摇重写插件，零 Vite/Webpack 新依赖、零外部 CDN。
 */
import type { BunPlugin } from 'bun';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as genSkeletonSpine from '../scripts/Gen_Skeleton_Spine.ts';

/** 前端源码目录（本脚本位于 web/ 下）。 */
const WEB_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录（含 node_modules 与 dist/）。 */
const REPO_ROOT = path.resolve(WEB_ROOT, '..');

/** 前端构建输出目录（仅清理并写入 dist/web/，严禁触碰同级其它构建产物）。 */
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'web');

/** 用于静态分析纯运行时代码的转译器。 */
const tsTranspiler = new Bun.Transpiler();

/** 字符串字面量剥离正则（避免注释或字符串中出现库名干扰静态成员识别）。 */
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
function createAntdSubpathPlugin(repoRoot: string): BunPlugin {
  const antdEntry = path.join(repoRoot, 'node_modules', 'antd', 'es', 'index.js');
  const iconsEntry = path.join(repoRoot, 'node_modules', '@ant-design', 'icons', 'es', 'icons', 'index.js');
  const antdMap = loadSubpathExports(antdEntry, 'antd/es/');
  const iconsMap = loadSubpathExports(iconsEntry, '@ant-design/icons/es/icons/');

  return {
    name: 'jimubots-web-antd-subpath',    /** 插件名称标识 */
    /** 注册 Bun 构建期源码加载拦截器，把命名空间导入改写为子路径树摇导入。 */
    setup(build) {
      //M 将 @web/* 别名稳健映射到 web/*.tsx 或 web/*.ts 模块（兼容 JM006 导入约束）。
      const webAliasFileMap: Readonly<Record<string, string>> = {
        ArchNavMenu: 'ArchNavMenu.tsx',
        ContextPanel: 'ContextPanel.tsx',
        CausalArchZones: 'CausalArchZones.ts',
        CausalArchInternal: 'CausalArchInternal.ts',
        CausalArchWalkthrough: 'CausalArchWalkthrough.ts',
        CausalArchData: 'CausalArchData.ts',
        CausalArchView: 'CausalArchView.tsx',
        SkeletonSpineGenerated: 'SkeletonSpineGenerated.ts',
        SkeletonSpineGraph: 'SkeletonSpineGraph.ts',
        SkeletonSpineView: 'SkeletonSpineView.tsx',
        NativeLinks: 'NativeLinks.ts',
        NativeShell: 'NativeShell.ts',
        ResizableColumns: 'ResizableColumns.tsx',
        SharedUi: 'SharedUi.tsx',
        Theme: 'Theme.ts',
        TitleBar: 'TitleBar.tsx',
        TiptapComposer: 'TiptapComposer.tsx',
        TasksView: 'TasksView.tsx',
        WorkspaceView: 'WorkspaceView.tsx',
        TutorialView: 'TutorialView.tsx',
        InteractiveGuide: 'InteractiveGuide.tsx',
        GuideData: 'GuideData.ts',
        PeerNodeModal: 'PeerNodeModal.tsx',
        ReplyAckDrawer: 'ReplyAckDrawer.tsx',
        BotsSidebar: 'BotsSidebar.tsx',
        BotSessionsTab: 'BotSessionsTab.tsx',
        BotSelectionHelpers: 'BotSelectionHelpers.ts',
        ChatTurnHelpers: 'ChatTurnHelpers.ts',
        DesktopAttention: 'DesktopAttention.ts',
        ReplyAutoAck: 'ReplyAutoAck.ts',
        ReplyQuoteBar: 'ReplyQuoteBar.tsx',
      };
      const webAliasNames = Object.keys(webAliasFileMap).join('|');
      const webAliasRegex = new RegExp(`^@web/(?:${webAliasNames})$`, 'u');
      build.onResolve(
        {
          filter: webAliasRegex,
        },
        (args) => {
          const moduleName = args.path.slice('@web/'.length);
          const fileName = webAliasFileMap[moduleName] ?? `${moduleName}.tsx`;
          return {
            path: path.join(WEB_ROOT, fileName),
          };
        },
      );

      build.onLoad({ filter: /[\\/]web[\\/][^\\/]+\.(?:ts|tsx)$/u }, (args) => {
        const rawSource = fs.readFileSync(args.path, 'utf8');
        let loaderKind: 'ts' | 'tsx' = 'ts';
        if (args.path.endsWith('.tsx')) {
          loaderKind = 'tsx';
        }
        //M 未引入 antd 或图标库的源码文件直接原样透传，减少额外文本扫描开销。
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
 * 执行 JimuBots 主聊天前端打包，默认输出静态资源到 dist/web/（测试可传自定义隔离目录）。
 * @param options 可选构建参数（含自定义输出目录 outDir）。
 * @returns 打包产物目录与文件数量。
 */
export async function buildChatWeb(options?: {
  readonly outDir?: string;    /** 可选自定义输出目录（默认 dist/web/） */
}): Promise<{
  readonly outDir: string;       /** 构建产物输出目录 */
  readonly fileCount: number;    /** 产物文件总数 */
}> {
  //M 仅当仓库存在旧版 TS 骨架（src/Main.ts）时重生成骨架竖图快照；切换至总线骨架（Main.js）后保留现有静态快照。
  if (fs.existsSync(path.join(REPO_ROOT, 'src', 'Main.ts'))) {
    genSkeletonSpine.generateSkeletonSpineData(REPO_ROOT);
  }

  let targetOutDir = OUT_DIR;
  if (options?.outDir !== undefined && options.outDir.trim().length > 0) {
    targetOutDir = path.resolve(options.outDir);
  }

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  const buildResult = await Bun.build({
    entrypoints: [path.join(WEB_ROOT, 'index.html')],     /** 主聊天页 HTML 构建入口 */
    outdir: targetOutDir,                                 /** 构建静态产物输出根目录 */
    root: WEB_ROOT,                                       /** 相对路径基准目录 */
    target: 'browser',                                    /** 面向浏览器环境打包 */
    splitting: false,                                     /** 禁用代码分割以产出自包含单包 */
    minify: true,                                         /** 启用生产级压缩混淆 */
    plugins: [createAntdSubpathPlugin(REPO_ROOT)],        /** 挂载 antd / icons 树摇重写插件 */
    naming: {
      entry: '[dir]/[name].[ext]',                        /** 保留入口 HTML 文件原路径 */
      chunk: 'assets/[name]-[hash].[ext]',                /** JS chunk 输出至 assets/ 并附内容哈希 */
      asset: 'assets/[name]-[hash].[ext]',                /** CSS 与静态资源输出至 assets/ 并附哈希 */
    },
    define: { 'process.env.NODE_ENV': '"production"' },   /** 注入生产模式环境变量 */
  });

  if (!buildResult.success) {
    for (const logItem of buildResult.logs) {
      console.error(logItem);
    }
    throw new Error('web/Build_Web.ts：前端构建失败');
  }

  //G 确认产物根目录成功生成 index.html，防止空构建静默放行。
  const indexHtmlPath = path.join(targetOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error('web/Build_Web.ts：缺少 index.html 产物');
  }

  //M 复制面向外部 AI / CLI 的静态技能说明（web/public/SKILL.md -> dist/web/SKILL.md）。
  const skillSrcPath = path.join(WEB_ROOT, 'public', 'SKILL.md');
  let extraCopiedCount = 0;
  if (fs.existsSync(skillSrcPath)) {
    fs.copyFileSync(skillSrcPath, path.join(targetOutDir, 'SKILL.md'));
    extraCopiedCount = 1;
  }

  for (const outputArtifact of buildResult.outputs) {
    const relOutput = path.relative(REPO_ROOT, outputArtifact.path);
    const sizeKb = (outputArtifact.size / 1024).toFixed(1);
    console.log(`${relOutput}  ${sizeKb} KiB`);
  }
  return {
    outDir: targetOutDir,                                     /** 产物输出根目录 */
    fileCount: buildResult.outputs.length + extraCopiedCount, /** 本次构建输出文件数 */
  };
}

//M 支持通过 `bun web/Build_Web.ts` 直接独立执行前端构建。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await buildChatWeb();
}
