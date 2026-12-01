/**
 * JimuBots #266 外部可导入调用栈分层文档插件构建脚本（apps/stack-doc/Build_Stack_Doc.ts）：
 * 1. 先运行 `Gen_Stack_Doc.ts` 实时从 TS/Rust AST 生成 `stack-doc.static.json` 与 `stack-doc.functions.json`；
 * 2. 使用 `Bun.build({ format: 'iife', minify: true })` 打包 React 19 页面至 `dist/stack-doc/assets/`（兼容 `file://`）；
 * 3. 输出外部插件清单 `dist/stack-doc/plugin.json`，并采用纯标准 Deflate ZIP 打包 `dist/plugins/stack-doc-plugin.zip`。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as genStackDoc from '../../scripts/Gen_Stack_Doc.ts';

/** StackDoc 前端源码目录。 */
const STACK_DOC_APP_ROOT = path.resolve(import.meta.dirname);

/** 仓库根目录。 */
const REPO_ROOT = path.resolve(STACK_DOC_APP_ROOT, '..', '..');

/** 默认输出目录（dist/stack-doc/）。 */
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'stack-doc');

/** 默认外部可导入插件包 ZIP 输出路径（dist/plugins/stack-doc-plugin.zip）。 */
const DEFAULT_ZIP_OUT_PATH = path.join(REPO_ROOT, 'dist', 'plugins', 'stack-doc-plugin.zip');

/** 外部 CDN 静态资产红线检测正则。 */
const EXTERNAL_CDN_RE =
  /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu;

/** 根绝对路径静态资产引用检测正则。 */
const ROOT_ABSOLUTE_ASSET_RE = /(?:src|href)=["']\/(?:assets|static|stack-doc)\//iu;

/** 构建入参选项。 */
export interface BuildStackDocOptions {
  readonly outDir?: string;        /** 可选覆盖输出目录（默认 dist/stack-doc/） */
  readonly zipOutPath?: string;    /** 可选覆盖插件 ZIP 输出路径（默认仅构建默认目录时输出至 dist/plugins/） */
}

/** 构建输出结果摘要。 */
export interface BuildStackDocResult {
  readonly outDir: string;          /** 输出根目录 */
  readonly jsAsset: string;         /** 生成的 IIFE 脚本相对路径 */
  readonly cssAsset: string;        /** 生成的样式表相对路径 */
  readonly manifestPath: string;    /** 生成的 plugin.json 路径 */
  readonly zipPath: string;         /** 生成的可导入 ZIP 路径（未生成时为空串） */
  readonly totalBytes: number;      /** 产物总字节数 */
}

/** 外部插件清单 JSON 结构。 */
export interface StackDocPluginManifestFile {
  readonly name: string;           /** 插件包唯一标识 */
  readonly displayName: string;    /** 展示名称 */
  readonly version: string;        /** 语义化版本号 */
  readonly entry: string;          /** 入口页面文件名 */
  readonly route: string;          /** 挂载路由路径 */
  readonly type: string;           /** 外部检视插件类型 */
}

/** 预计算的 IEEE CRC32 查找表（供标准 ZIP 打包使用，零外部依赖）。 */
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * 计算字节缓冲的 IEEE 802.3 CRC32 校验值。
 * @param data 原始字节缓冲。
 * @returns 无符号 32 位 CRC32 值。
 */
function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    const byteVal = data[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byteVal) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 递归枚举目录下全部文件，返回按 POSIX 相对路径字典序排序的条目列表。
 * @param rootDir 待遍历根目录。
 * @param relPrefix 当前相对前缀。
 * @returns 文件绝对路径与 POSIX 相对路径数组。
 */
function collectFilesSorted(
  rootDir: string,
  relPrefix = '',
): Array<{ readonly absPath: string; readonly relPath: string }> {
  const out: Array<{ readonly absPath: string; readonly relPath: string }> = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const absPath = path.join(rootDir, entry.name);
    const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFilesSorted(absPath, relPath));
    } else if (entry.isFile()) {
      out.push({ absPath, relPath });
    }
  }
  return out;
}

/**
 * 将指定目录打包为跨平台标准 Deflate ZIP 压缩包（零外部命令依赖，兼容所有解压器）。
 * @param sourceDir 待打包源目录。
 * @param zipOutPath 目标 ZIP 文件路径。
 * @returns 写入后的 ZIP 字节大小。
 */
export function writeDirectoryAsZip(sourceDir: string, zipOutPath: string): number {
  const files = collectFilesSorted(sourceDir);
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file.absPath);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const crc = computeCrc32(raw);
    const nameBuf = Buffer.from(file.relPath, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(zipOutPath), { recursive: true });
  const zipBuffer = Buffer.concat([...localChunks, centralDirBuf, eocd]);
  fs.writeFileSync(zipOutPath, zipBuffer);
  return zipBuffer.length;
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
 * 构建外部可导入调用栈分层文档插件包（输出 `dist/stack-doc/` + `plugin.json` + `dist/plugins/stack-doc-plugin.zip`）。
 * @param options 可选输出目录与 ZIP 路径覆盖。
 * @returns 构建结果摘要。
 */
export async function buildStackDocApp(options?: BuildStackDocOptions): Promise<BuildStackDocResult> {
  const isDefaultTarget = options?.outDir === undefined || options.outDir.trim().length === 0;
  let targetOutDir = DEFAULT_OUT_DIR;
  if (!isDefaultTarget && options?.outDir !== undefined) {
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

  //M 5. 生成外部可导入插件包清单 plugin.json（部署于 <dataDir>/plugins/stack-doc/，严禁放入 runtime/）。
  const manifestData: StackDocPluginManifestFile = {
    name: 'stack-doc',
    displayName: '调用栈分层文档',
    version: genResult.bundle.meta.appVersion,
    entry: 'index.html',
    route: '/stack-doc/',
    type: 'external-inspector-plugin',
  };
  const manifestPath = path.join(targetOutDir, 'plugin.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifestData, null, 2)}\n`, 'utf8');

  //M 6. 打包外部可导入 ZIP 压缩包（默认输出 dist/plugins/stack-doc-plugin.zip）。
  let zipPath = '';
  let zipBytes = 0;
  if (options?.zipOutPath !== undefined && options.zipOutPath.trim().length > 0) {
    zipPath = path.resolve(options.zipOutPath);
  } else if (isDefaultTarget) {
    zipPath = DEFAULT_ZIP_OUT_PATH;
  }
  if (zipPath.length > 0) {
    zipBytes = writeDirectoryAsZip(targetOutDir, zipPath);
  }

  const totalBytes =
    fs.statSync(indexHtmlPath).size
    + fs.statSync(path.join(targetOutDir, jsRelPath)).size
    + fs.statSync(path.join(targetOutDir, cssRelPath)).size
    + fs.statSync(manifestPath).size;

  const zipSummary = zipPath.length > 0 ? `, zip=${path.relative(REPO_ROOT, zipPath)} (${(zipBytes / 1024).toFixed(1)} KiB)` : '';
  console.log(
    `[stack-doc] 构建完成：${path.relative(REPO_ROOT, targetOutDir)} `
      + `(js=./${jsRelPath}, css=./${cssRelPath}, total=${(totalBytes / 1024).toFixed(1)} KiB${zipSummary})`,
  );

  return {
    outDir: targetOutDir,
    jsAsset: `./${jsRelPath}`,
    cssAsset: `./${cssRelPath}`,
    manifestPath,
    zipPath,
    totalBytes,
  };
}

const isCli =
  process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  await buildStackDocApp();
}
