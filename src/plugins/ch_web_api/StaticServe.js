// @ts-check
/**
 * 积木 AI 静态前端文件托管工具（归属 ch_web_api 插件目录）：
 * 仅安全托管由 `npm run build:web` 构建输出到仓库 `dist/web/` 的前端静态资源（绝不触碰线上 runtime/web）。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';

/** 常见前端静态资源扩展名到 Content-Type 映射表。 */
const STATIC_MIME_MAP = /** @type {Readonly<Record<string, string>>} */ ({
  '.html': 'text/html; charset=utf-8',                 /** HTML 主入口页面 */
  '.js': 'application/javascript; charset=utf-8',      /** 打包后的 JS 脚本 */
  '.mjs': 'application/javascript; charset=utf-8',     /** ESM 模块脚本 */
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
});

/** 当前工具文件所在目录绝对路径。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 前端入口 HTML 内容安全策略（禁止外链脚本、图片外发及页面嵌套）。 */
const INDEX_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

/**
 * 解析前端静态目录：定位仓库根目录下 `dist/web/` 构建产物目录（存在 `index.html` 时返回绝对路径）。
 * @returns {string | undefined} 存在 `index.html` 的目录绝对路径，缺失返回 undefined。
 */
export function findWebDir() {
  const candidates = [
    path.resolve(MODULE_DIR, '..', '..', '..', 'dist', 'web'),
    path.resolve(process.cwd(), 'dist', 'web'),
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
 * 发送前端静态文件：校验并发送 `dist/web/` 目录内单个静态文件（含防 `..` 与 `realpath` 越权守卫）。
 * @param {{
 *   readonly webDistDir: string | undefined,
 *   readonly relativePath: string,
 *   readonly reply: import('fastify').FastifyReply,
 * }} input 静态根目录、相对路径与 Fastify 响应对象。
 * @returns {Promise<boolean>} 成功发送或拦截返回 true，文件不存在返回 false。
 */
export async function sendWebFile(input) {
  const webDistDir = input.webDistDir;
  const relativePath = input.relativePath;
  const reply = input.reply;
  if (webDistDir === undefined) return false;

  // 拦截空字节、父级目录穿越与反斜杠路径，防止任意本地文件读取。
  if (relativePath.includes('\0') || relativePath.includes('..') || relativePath.includes('\\')) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }
  if (path.isAbsolute(relativePath)) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }

  const candidatePath = path.resolve(webDistDir, relativePath);
  const relCheck = path.relative(webDistDir, candidatePath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }

  try {
    const fileStat = await fs.stat(candidatePath);
    if (!fileStat.isFile()) return false;

    // 二次经 realpath 校验符号链接真实目标，阻止 symlink 越权逃逸出 dist/web。
    const realRoot = await fs.realpath(webDistDir);
    const realTarget = await fs.realpath(candidatePath);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      await reply.code(403).send({ ok: false, error: 'symlink_escape_blocked' });
      return true;
    }

    const buffer = await fs.readFile(realTarget);
    let cacheControl = 'no-cache';
    if (relativePath.startsWith('assets/')) {
      cacheControl = 'public, max-age=3600';
    }
    void reply.header('content-type', getStaticMimeType(realTarget));
    void reply.header('cache-control', cacheControl);
    void reply.header('x-content-type-options', 'nosniff');
    if (relativePath === 'index.html') {
      void reply.header('x-frame-options', 'DENY');
      void reply.header('content-security-policy', INDEX_CSP);
    }
    await reply.code(200).send(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * 向 Fastify 实例挂载 `/`、`/index.html`、`/assets/*` 与 `/SKILL.md` 静态资源路由。
 * 建议英文：registerStaticWebRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly webDistDir: string | undefined,
 * }} deps Fastify 实例与前端构建静态目录绝对路径。
 * @returns {void} 无返回值。
 */
export function 挂载前端静态路由(deps) {
  /**
   * 统一响应前端入口 HTML，缺少构建产物时返回 503 构建引导提示。
   * @param {import('fastify').FastifyReply} reply Fastify 响应对象。
   * @returns {Promise<void>} 响应发送完成承诺。
   */
  const serveIndexPage = async (reply) => {
    const served = await sendWebFile({ webDistDir: deps.webDistDir, relativePath: 'index.html', reply });
    if (served) return;

    await reply
      .code(503)
      .header('content-type', 'text/html; charset=utf-8')
      .send('<!doctype html><html><body><h3>未检测到 dist/web/ 构建产物，请先运行 npm run build:web</h3></body></html>');
  };

  deps.app.get('/', async (_req, reply) => {
    await serveIndexPage(reply);
  });

  deps.app.get('/index.html', async (_req, reply) => {
    await serveIndexPage(reply);
  });

  deps.app.get('/SKILL.md', async (_req, reply) => {
    const served = await sendWebFile({ webDistDir: deps.webDistDir, relativePath: 'SKILL.md', reply });
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'not_found' });
    }
  });

  deps.app.get('/assets/*', async (req, reply) => {
    const rawParams = /** @type {Record<string, unknown>} */ (req.params);
    let assetSubPath = '';
    if (typeof rawParams['*'] === 'string') {
      assetSubPath = rawParams['*'];
    }
    const served = await sendWebFile({
      webDistDir: deps.webDistDir,
      relativePath: `assets/${assetSubPath}`,
      reply,
    });
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'asset_not_found' });
    }
  });
}
