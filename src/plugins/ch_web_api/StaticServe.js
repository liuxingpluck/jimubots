// @ts-check
/**
 * 积木 AI 静态前端文件托管工具（归属 ch_web_api 插件目录）：
 * 1. 自动按可执行文件邻近目录（`web` / `runtime/web`）与仓库构建产物目录（`dist/web`、`dist/web-mobile`）探测静态资源；
 * 2. 挂载桌面端（`/`、`/index.html`、`/assets/*`、`/SKILL.md`）与独立手机版（`/m`、`/m/`、`/m/index.html`、`/m/assets/*`）；
 * 3. 严格拦截 `..`、空字节、反斜杠与符号链接逃逸，命中越界路径一律返回 403。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';
import * as pathGuard from '../../utils/PathGuard.js';

/**
 * 常见前端静态资源扩展名到 Content-Type 映射表。
 * @type {Readonly<Record<string, string>>}
 */
const STATIC_MIME_MAP = {
  '.html': 'text/html; charset=utf-8',                 /** HTML 主入口页面 */
  '.js': 'application/javascript; charset=utf-8',      /** 打包后的 JS 脚本 */
  '.mjs': 'application/javascript; charset=utf-8',     /** ESM 运行脚本 */
  '.css': 'text/css; charset=utf-8',                   /** 全局样式表 */
  '.json': 'application/json; charset=utf-8',          /** JSON 资源清单 */
  '.svg': 'image/svg+xml',                             /** SVG 矢量图标 */
  '.png': 'image/png',                                 /** PNG 图标 */
  '.jpg': 'image/jpeg',                                /** JPEG 图片 */
  '.jpeg': 'image/jpeg',                               /** JPEG 图片 */
  '.ico': 'image/x-icon',                              /** Favicon 图标 */
  '.woff': 'font/woff',                                /** WOFF 字体 */
  '.woff2': 'font/woff2',                              /** WOFF2 字体 */
  '.md': 'text/markdown; charset=utf-8',               /** Markdown 技能说明 */
  '.txt': 'text/plain; charset=utf-8',                 /** 纯文本说明 */
};

/** 当前工具文件所在目录绝对路径。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 未检测到桌面端静态产物时返回的 503 中文引导 HTML。 */
const PC_MISSING_HTML = [
  '<!doctype html><html><body>',
  '<h3>未检测到 dist/web/ 构建产物，请先运行 npm run build:web</h3>',
  '</body></html>',
].join('');

/** 未检测到独立手机版静态产物时返回的 503 中文引导 HTML。 */
const MOBILE_MISSING_HTML = [
  '<!doctype html><html><body>',
  '<h3>未检测到 dist/web-mobile/ 构建产物，请先运行 npm run build:mobile</h3>',
  '</body></html>',
].join('');

/**
 * 按顺序探测前端静态产物目录：可执行文件同级 `<dirName>`、同级 `runtime/<dirName>`、仓库 `dist/<dirName>` 与 cwd `dist/<dirName>`。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 分别探测 web 与 web-mobile 目录。
 * @param {string} dirName 静态目录名称（如 `web` 或 `web-mobile`）。
 * @returns {string | undefined} 存在 `index.html` 的目录绝对路径，缺失返回 undefined。
 */
export function findStaticDirByName(dirName) {
  const execDir = path.dirname(process.execPath);                               // 当前运行二进制或解释器所在目录
  const candidates = [
    path.resolve(execDir, dirName),
    path.resolve(execDir, 'runtime', dirName),
    path.resolve(MODULE_DIR, '..', '..', '..', 'dist', dirName),
    path.resolve(process.cwd(), 'dist', dirName),
  ];
  for (const dirPath of candidates) {
    const indexFile = path.join(dirPath, 'index.html');
    if (fsSync.existsSync(indexFile)) return dirPath;
  }
  return undefined;
}

/**
 * 根据文件扩展名返回安全的 MIME 响应头类型。
 * @param {string} filePath 磁盘文件路径。
 * @returns {string} MIME 字符串。
 */
function getStaticMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const matched = STATIC_MIME_MAP[ext];
  if (matched !== undefined) return matched;

  return 'application/octet-stream';
}

/**
 * 校验相对静态路径是否命中目录穿越、空字节、反斜杠或绝对路径特征（含 URI 解码后二次核验）。
 * @param {string} rawRelativePath 原始相对静态路径。
 * @returns {boolean} 命中非法路径特征返回 true。
 */
function isForbiddenRelativePath(rawRelativePath) {
  if (
    rawRelativePath.includes('\0')
    || rawRelativePath.includes('..')
    || rawRelativePath.includes('\\')
    || path.isAbsolute(rawRelativePath)
  ) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(rawRelativePath);
    if (
      decoded.includes('\0')
      || decoded.includes('..')
      || decoded.includes('\\')
      || path.isAbsolute(decoded)
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * 发送前端静态文件：校验并发送指定静态目录内的单个静态文件（防 `..`、空字节与符号链接穿越）。
 * 调用方：由本文件 挂载前端静态路由 的页面与通配资源路由回调调用。
 * @param {{
 *   readonly webDistDir: string | undefined,
 *   readonly relativePath: string,
 *   readonly reply: import('fastify').FastifyReply,
 * }} input 静态根目录、相对路径与 Fastify 响应对象。
 * @returns {Promise<boolean>} 成功发送或拦截返回 true，文件不存在返回 false。
 */
export async function sendWebFile(input) {
  const webDistDir = input.webDistDir;                                          // 前端构建产物根目录
  const relativePath = input.relativePath;                                      // 待访问相对静态文件路径
  const reply = input.reply;                                                    // Fastify 响应句柄

  //==========================================================
  //  1. 拦截目录穿越与非法路径（先于目录空值判断，确保未构建时越界同样返回 403）
  //==========================================================
  if (isForbiddenRelativePath(relativePath)) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }
  if (webDistDir === undefined) return false;

  const candidatePath = path.resolve(webDistDir, relativePath);                 // 解析到静态根目录内的磁盘路径
  const relCheck = path.relative(webDistDir, candidatePath);                    // 验证仍处于静态根目录内
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }

  //==========================================================
  //  2. 复核真实路径防符号链接逃逸并读取静态文件响应
  //==========================================================
  try {
    const fileStat = await fs.stat(candidatePath);
    if (!fileStat.isFile()) return false;

    const realRoot = await fs.realpath(webDistDir);                             // 静态根目录真实磁盘路径
    const realFile = await fs.realpath(candidatePath);                          // 目标文件真实磁盘路径
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realFile, allowRoot: false })) {
      await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
      return true;
    }

    const buffer = await fs.readFile(realFile);                                 // 静态资源二进制内容
    let cacheControl = 'no-cache';                                              // HTML 主页面禁用强缓存
    if (relativePath.startsWith('assets/')) {
      cacheControl = 'public, max-age=3600';
    }
    void reply.header('content-type', getStaticMimeType(realFile));
    void reply.header('cache-control', cacheControl);
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * 统一响应指定静态目录的入口 `index.html`，缺少构建产物时返回 503 构建引导 HTML。
 * @param {{
 *   readonly webDistDir: string | undefined,
 *   readonly missingHtml: string,
 *   readonly reply: import('fastify').FastifyReply,
 * }} input 静态目录路径、缺失提示页面 HTML 与 Fastify 响应对象。
 * @returns {Promise<void>} 响应发送完成承诺。
 */
async function serveIndexPage(input) {
  const served = await sendWebFile({
    webDistDir: input.webDistDir,
    relativePath: 'index.html',
    reply: input.reply,
  });
  if (served) return;

  await input.reply
    .code(503)
    .header('content-type', 'text/html; charset=utf-8')
    .send(input.missingHtml);
}

/**
 * 统一响应 `/assets/*` 与 `/m/assets/*` 通配静态资源请求。
 * @param {{
 *   readonly req: import('fastify').FastifyRequest,
 *   readonly reply: import('fastify').FastifyReply,
 *   readonly webDistDir: string | undefined,
 * }} input Fastify 请求、响应对象与静态构建根目录。
 * @returns {Promise<void>} 响应发送完成承诺。
 */
async function serveAssetRequest(input) {
  const rawParams = /** 强转为键值对象 读取通配符路径 @type {Record<string, unknown>} */ (input.req.params);
  let assetSubPath = '';                                                        // 剥离 assets 前缀后的通配子路径
  if (typeof rawParams['*'] === 'string') {
    assetSubPath = rawParams['*'];
  }
  const served = await sendWebFile({
    webDistDir: input.webDistDir,
    relativePath: `assets/${assetSubPath}`,
    reply: input.reply,
  });
  if (!served) {
    await input.reply.code(404).send({ ok: false, error: 'asset_not_found' });
  }
}

/**
 * 向 Fastify 实例挂载桌面端（`/`、`/index.html`、`/assets/*`、`/SKILL.md`）
 * 与独立手机版（`/m` 302、`/m/`、`/m/index.html`、`/m/assets/*`）静态资源路由。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 调用。
 * 建议英文：registerStaticWebRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly webDistDir: string | undefined,
 *   readonly mobileWebDistDir?: string | undefined,
 * }} deps Fastify 实例、桌面端与手机版构建静态目录绝对路径。
 * @returns {void} 无返回值。
 */
export function 挂载前端静态路由(deps) {

  //==========================================================
  //  1. 桌面端静态入口与资产路由（dist/web）
  //==========================================================
  deps.app.get('/', async (_req, reply) => {
    await serveIndexPage({ webDistDir: deps.webDistDir, missingHtml: PC_MISSING_HTML, reply });
  });

  deps.app.get('/index.html', async (_req, reply) => {
    await serveIndexPage({ webDistDir: deps.webDistDir, missingHtml: PC_MISSING_HTML, reply });
  });

  deps.app.get('/SKILL.md', async (_req, reply) => {
    const served = await sendWebFile({ webDistDir: deps.webDistDir, relativePath: 'SKILL.md', reply });
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'not_found' });
    }
  });

  deps.app.get('/assets/*', async (req, reply) => {
    await serveAssetRequest({ req, reply, webDistDir: deps.webDistDir });
  });

  //==========================================================
  //  2. 独立手机版静态入口与资产路由（dist/web-mobile -> /m/）
  //==========================================================
  deps.app.get('/m', async (_req, reply) => {
    await reply.redirect('/m/', 302);
  });

  deps.app.get('/m/', async (_req, reply) => {
    await serveIndexPage({ webDistDir: deps.mobileWebDistDir, missingHtml: MOBILE_MISSING_HTML, reply });
  });

  deps.app.get('/m/index.html', async (_req, reply) => {
    await serveIndexPage({ webDistDir: deps.mobileWebDistDir, missingHtml: MOBILE_MISSING_HTML, reply });
  });

  deps.app.get('/m/assets/*', async (req, reply) => {
    await serveAssetRequest({ req, reply, webDistDir: deps.mobileWebDistDir });
  });
}
