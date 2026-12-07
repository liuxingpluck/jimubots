// @ts-check
/**
 * 积木 AI HTTP 渠道全站图片与文件附件托管路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：提供 POST /api/attachments（Base64 上传）、GET /api/attachments/:id（及 /:fileName 预览下载）
 *    与 DELETE /api/attachments/:id 三条路由，文件直接按日期落盘至 <dataDir>/attachments/<YYYYMMDD>/，零新增表；
 * 2. 安全防线：严格 ID 正则防目录穿越、PathGuard 边界复核、100 MiB 大小限制、SVG/HTML 强制 attachment 防脚本执行，
 *    以及兼容公网 <img src> / <a download> 的 ?token= 严格比对鉴权，响应绝不泄露宿主机绝对路径；
 * 3. 核心导出：注册附件托管路由（由 src/plugins/ch_web_api/Index.js 在构造期路由装配阶段调用）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as tracer from '../../trace/Tracer.ts';
import * as channelPathUtils from '../../utils/ChannelPathUtils.js';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';
import * as routeUtils from './RouteUtils.js';

/** 单个附件解码后的最大二进制字节上限（100 MiB）。 */
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** 清洗后保留的文件名最大字符长度上限。 */
const MAX_FILE_NAME_LENGTH = 120;

/** 附件编号严格匹配正则（8 位日期 + 12 位小写十六进制随机数，天然防目录穿越）。 */
const ATTACHMENT_ID_RE = /^att_(\d{8})_([a-f0-9]{12})$/u;

/** 校验磁盘存储扩展名正则（点号开头接 1~16 位小写字母或数字）。 */
const SAFE_STORAGE_EXT_RE = /^\.[a-z0-9]{1,16}$/u;

/** 校验请求携带的 MIME 类型基础格式正则。 */
const SAFE_MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:;\s*charset=[a-z0-9_-]+)?$/iu;

/** 允许默认 inline 预览的安全非脚本 MIME 集合（显式排除 image/svg+xml 与 text/html 等可执行类型）。 */
const INLINE_SAFE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
  'image/x-icon', 'image/tiff', 'application/pdf', 'text/plain', 'text/markdown',
  'text/csv', 'application/json',
]);

/** 常见图片 MIME 类型集合（用于计算 isImage 布尔标记）。 */
const IMAGE_MIME_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
  'image/bmp', 'image/avif', 'image/x-icon', 'image/tiff',
]);

/** 常见文件扩展名到标准 MIME 类型映射表。 */
const EXT_TO_MIME_MAP = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.svg', 'image/svg+xml'], ['.bmp', 'image/bmp'], ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'], ['.tif', 'image/tiff'], ['.tiff', 'image/tiff'], ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain'], ['.log', 'text/plain'], ['.md', 'text/markdown'], ['.csv', 'text/csv'],
  ['.json', 'application/json'], ['.xml', 'application/xml'], ['.yaml', 'application/yaml'],
  ['.yml', 'application/yaml'], ['.zip', 'application/zip'], ['.gz', 'application/gzip'],
  ['.tar', 'application/x-tar'], ['.7z', 'application/x-7z-compressed'], ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'], ['.m4a', 'audio/mp4'], ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'], ['.mov', 'video/quicktime'], ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]);

/**
 * 清洗上传附件文件名：剥离路径分隔符与控制字符，保留中文/英文/数字/点/下划线/横杠并限制最大长度。
 * 建议英文：sanitizeAttachmentFileName
 * @param {string} rawName 客户端传入的原始文件名。
 * @returns {string} 安全可控的展示文件名。
 */
function 清洗附件文件名(rawName) {
  let noCtrl = '';                                                             // 剥离 ASCII 控制字符后的文件名
  for (const ch of rawName) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) {
      noCtrl += ch;
    }
  }
  const segments = noCtrl.trim().split(/[/\\]+/u).filter((p) => p.length > 0 && p !== '.' && p !== '..');
  let baseName = '';                                                           // 剥离目录层级后的末段文件名
  if (segments.length > 0) {
    baseName = segments[segments.length - 1];
  }
  const normalized = baseName
    .replace(/\s+/gu, '_')
    .replace(/[^\p{Script=Han}A-Za-z0-9._-]/gu, '')
    .replace(/\.{2,}/gu, '.')
    .replace(/^\.+/u, '');
  if (normalized.length === 0) return 'attachment.bin';
  if (normalized.length <= MAX_FILE_NAME_LENGTH) return normalized;

  const dotIdx = normalized.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = normalized.slice(dotIdx);
    if (SAFE_STORAGE_EXT_RE.test(ext) && ext.length < MAX_FILE_NAME_LENGTH) {
      return `${normalized.slice(0, MAX_FILE_NAME_LENGTH - ext.length)}${ext}`;
    }
  }
  return normalized.slice(0, MAX_FILE_NAME_LENGTH);
}

/**
 * 从清洗后的安全文件名提取磁盘存储扩展名（无合法扩展名时统一回退 .bin）。
 * 建议英文：resolveStorageExtension
 * @param {string} cleanFileName 清洗后的文件名。
 * @returns {string} 以点号开头的小写扩展名（如 .png 或 .bin）。
 */
function 解析存储扩展名(cleanFileName) {
  const ext = path.posix.extname(cleanFileName).toLowerCase();
  if (SAFE_STORAGE_EXT_RE.test(ext)) return ext;

  return '.bin';
}

/**
 * 通过文件魔数前缀嗅探常见二进制图片或 PDF 的 MIME 类型（仅用于缺省扩展名兜底）。
 * 建议英文：sniffMagicMimeType
 * @param {Buffer} buf 解码后的文件二进制缓冲。
 * @returns {string} 命中的 MIME 类型，未识别返回空串。
 */
function 嗅探魔数类型(buf) {
  const headHex = buf.subarray(0, 12).toString('hex');
  if (headHex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (headHex.startsWith('ffd8ff')) return 'image/jpeg';

  const headAscii = buf.subarray(0, 12).toString('ascii');
  if (headAscii.startsWith('GIF87a') || headAscii.startsWith('GIF89a')) return 'image/gif';
  if (headAscii.startsWith('RIFF') && headAscii.slice(8, 12) === 'WEBP') return 'image/webp';
  if (headAscii.startsWith('%PDF-')) return 'application/pdf';

  return '';
}

/**
 * 综合显式 mimeType、DataURL 头部类型、扩展名与魔数，推断最终安全 MIME 类型与 isImage 标记。
 * 建议英文：resolveAttachmentMime
 * @param {{
 *   readonly explicitMime: string | undefined,
 *   readonly dataUrlMime: string,
 *   readonly storageExt: string,
 *   readonly buffer: Buffer,
 * }} input 请求指定类型、DataURL 类型、存储扩展名与二进制缓冲。
 * @returns {{ readonly mimeType: string, readonly isImage: boolean }} 归一化 MIME 类型与是否为图片标记。
 */
function 推断附件类型(input) {
  let mimeType = '';                                                           // 最终推断得到的标准 MIME 类型
  if (input.explicitMime !== undefined) {
    const cleanExplicit = input.explicitMime.replace(/[\r\n]+/gu, '').trim().toLowerCase();
    if (cleanExplicit.length > 0 && cleanExplicit !== 'application/octet-stream' && SAFE_MIME_RE.test(cleanExplicit)) {
      mimeType = cleanExplicit;
    }
  }
  if (
    mimeType.length === 0
    && input.dataUrlMime.length > 0
    && input.dataUrlMime !== 'application/octet-stream'
    && SAFE_MIME_RE.test(input.dataUrlMime)
  ) {
    mimeType = input.dataUrlMime;
  }
  if (mimeType.length === 0) {
    const extMime = EXT_TO_MIME_MAP.get(input.storageExt);
    if (extMime !== undefined) {
      mimeType = extMime;
    }
  }
  if (mimeType.length === 0) {
    mimeType = 嗅探魔数类型(input.buffer);
  }
  if (mimeType.length === 0) {
    mimeType = 'application/octet-stream';
  }

  const baseMime = mimeType.split(';')[0].trim().toLowerCase();                // 剥离 charset 参数后的基础 MIME
  return { mimeType, isImage: IMAGE_MIME_TYPES.has(baseMime) || baseMime.startsWith('image/') };
}

/**
 * 解析并严格校验 Base64 上传载荷（自动剥离可选 data:...;base64, 前缀并拦截空数据或超 100 MiB 载荷）。
 * 建议英文：parseBase64AttachmentPayload
 * @param {{ readonly rawDataBase64: unknown }} input 原始 dataBase64 字段值。
 * @returns {{ readonly buffer: Buffer, readonly dataUrlMime: string }} 二进制缓冲与可选 DataURL 类型。
 */
function 解析Base64载荷(input) {
  if (typeof input.rawDataBase64 !== 'string') {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 dataBase64 必须为非空字符串' });
  }

  let dataUrlMime = '';                                                        // DataURL 前缀携带的 MIME 类型
  let base64Body = input.rawDataBase64.trim();                                 // 剥离 DataURL 前缀后的 Base64 主体
  if (base64Body.toLowerCase().startsWith('data:')) {
    const dataMatch = /^data:([^;,]*)(?:;[^,]*)*;base64,([\s\S]*)$/iu.exec(base64Body);
    if (dataMatch === null) {
      throw routeUtils.createRouteError({ statusCode: 400, message: 'dataBase64 前缀格式非法，仅支持 base64 编码' });
    }
    dataUrlMime = dataMatch[1].trim().toLowerCase();
    base64Body = dataMatch[2];
  }

  const compact = base64Body.replace(/\s+/gu, '');                             // 去除空白与换行后的紧凑 Base64
  if (compact.length === 0) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '附件数据不能为空' });
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(compact) || compact.length % 4 === 1) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 dataBase64 不是有效的 Base64 编码' });
  }

  // 解码成 Buffer 前先按 Base64 字符长度粗筛，避免超大恶意载荷在解码阶段翻倍消耗内存。
  const maxEncodedChars = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4;
  if (compact.length > maxEncodedChars) {
    throw routeUtils.createRouteError({ statusCode: 413, message: '附件大小超过 100 MiB 上限' });
  }

  const buffer = Buffer.from(compact, 'base64');                               // 解码后的原始文件二进制内容
  if (buffer.length === 0) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '附件数据不能为空' });
  }
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw routeUtils.createRouteError({ statusCode: 413, message: '附件大小超过 100 MiB 上限' });
  }

  return { buffer, dataUrlMime };
}

/**
 * 同目录临时文件原子写入二进制或文本内容，失败时尽力清理残留临时文件。
 * 建议英文：writeAttachmentFileAtomic
 * @param {{ readonly targetPath: string, readonly content: Buffer | string }} input 目标路径与写入内容。
 * @returns {Promise<void>} 落盘完成承诺。
 */
async function 原子落盘附件(input) {
  const dirPath = path.dirname(input.targetPath);
  await fs.mkdir(dirPath, { recursive: true });
  const tempPath = path.join(dirPath, `.tmp-jimu-${String(process.pid)}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fs.writeFile(tempPath, input.content);
    await fs.rename(tempPath, input.targetPath);
  } catch (err) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // 忽略清理临时文件失败，保持原写入异常透传。
    }
    throw err;
  }
}

/**
 * 校验附件 ID 格式并解析其在 channels/ch_bot_<bot>_master/YYYY-MM-DD/attachments/ 的安全边界路径。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly rawId: string, readonly botId?: string }} input
 */
function 校验附件路径边界(input) {
  const match = ATTACHMENT_ID_RE.exec(input.rawId);
  if (match === null) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '非法的附件编号' });
  }
  const dp = match[1];
  const dayFolder = `${dp.slice(0, 4)}-${dp.slice(4, 6)}-${dp.slice(6, 8)}`;
  const safeBot = channelPathUtils.sanitizeChannelSegment(input.botId || 'default') || 'default';
  const attachmentsRoot = input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['channels'],
    reason: '定位 channels 统一附件托管根目录',
  });
  const dayDir = path.resolve(attachmentsRoot, `ch_bot_${safeBot}_master`, dayFolder, 'attachments');
  const metaPath = path.resolve(dayDir, `${input.rawId}.meta.json`);
  if (!pathGuard.严格位于目录内({ rootPath: attachmentsRoot, targetPath: metaPath, allowRoot: false })) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '非法的附件编号' });
  }
  return { id: input.rawId, dayFolder, dayDir, metaPath, attachmentsRoot };
}

/**
 * 在 channels/ch_bot_*\/<YYYY-MM-DD>/attachments/ 中查找并加载附件元数据与安全实体路径。
 * @param {{ readonly id: string, readonly dayFolder: string, readonly dayDir: string, readonly metaPath: string, readonly attachmentsRoot: string }} input
 */
async function 查找落盘附件(input) {
  let activeDayDir = input.dayDir;
  let rawMetaText = '';
  try {
    rawMetaText = await fs.readFile(input.metaPath, 'utf8');
  } catch {
    try {
      const chEntries = await fs.readdir(input.attachmentsRoot, { withFileTypes: true });
      for (const ch of chEntries) {
        if (!ch.isDirectory() || (!ch.name.startsWith('ch_bot_') && !ch.name.startsWith('ws_'))) continue;
        const candDayDir = path.resolve(input.attachmentsRoot, ch.name, input.dayFolder, 'attachments');
        const candMeta = path.resolve(candDayDir, `${input.id}.meta.json`);
        try {
          rawMetaText = await fs.readFile(candMeta, 'utf8');
          activeDayDir = candDayDir;
          break;
        } catch {
          // 继续检查下一个渠道目录
        }
      }
    } catch {
      return undefined;
    }
    if (rawMetaText.length === 0) return undefined;
  }

  const metaObj = recordUtils.toPlainObject(JSON.parse(rawMetaText));
  const fileName = recordUtils.readStringField({ record: metaObj, keys: ['fileName'] }) || 'attachment.bin';
  const mimeType = recordUtils.readStringField({ record: metaObj, keys: ['mimeType'] }) || 'application/octet-stream';
  const preferredPath = path.resolve(activeDayDir, `${input.id}${解析存储扩展名(fileName)}`);
  let entityPath = '';
  try {
    if ((await fs.stat(preferredPath)).isFile()) entityPath = preferredPath;
  } catch {
    // 扫描当日附件目录兜底
  }
  if (entityPath.length === 0) {
    try {
      const entries = await fs.readdir(activeDayDir, { withFileTypes: true });
      const metaBaseName = `${input.id}.meta.json`;
      const prefix = `${input.id}.`;
      for (const entry of entries) {
        if (entry.isFile() && entry.name.startsWith(prefix) && entry.name !== metaBaseName) {
          entityPath = path.resolve(activeDayDir, entry.name);
          break;
        }
      }
    } catch {
      return undefined;
    }
  }
  if (entityPath.length === 0) return undefined;

  try {
    const realRoot = await fs.realpath(input.attachmentsRoot);
    const realEntity = await fs.realpath(entityPath);
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realEntity, allowRoot: false })) {
      return undefined;
    }
    return { fileName, mimeType, entityPath: realEntity, metaPath: path.resolve(activeDayDir, `${input.id}.meta.json`) };
  } catch {
    return undefined;
  }
}

/**
 * 构造严格的 Content-Disposition 响应头（SVG 与 HTML 强制 attachment，其余安全类型支持 inline 或 ?download=1）。
 * 建议英文：buildContentDispositionHeader
 * @param {{ readonly fileName: string, readonly mimeType: string, readonly forceDownload: boolean }} input 参数。
 * @returns {string} 完整的 Content-Disposition 响应头值。
 */
function 构造下载头值(input) {
  const baseMime = input.mimeType.split(';')[0].trim().toLowerCase();          // 剥离参数的纯 MIME 标识
  const isSvgFile = input.fileName.toLowerCase().endsWith('.svg') || baseMime.includes('svg');
  const allowInline = !input.forceDownload && !isSvgFile && INLINE_SAFE_MIMES.has(baseMime);
  let disposition = 'attachment';                                              // 默认强制以附件形式下载
  if (allowInline) {
    disposition = 'inline';
  }
  const asciiFallback = input.fileName.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_');
  const utf8Encoded = encodeURIComponent(input.fileName).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

/**
 * 核验附件读取与下载请求鉴权：优先复用 checkHttpAuth，远端无 Authorization 头时按 ?token= 严格比对。
 * 建议英文：verifyAttachmentReadAuth
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly req: import('fastify').FastifyRequest }} input 总线与请求。
 * @returns {void} 鉴权失败时抛出 401 异常。
 */
function 核验附件下载鉴权(input) {
  const config = input.bus.ReadVal({
    from: 'ch_web_api',
    plugin: 'resources',
    key: 'config',
    reason: '读取配置快照核验附件访问鉴权边界',
  });
  const auth = httpAuth.checkHttpAuth({ req: input.req, config });
  if (auth.verified) return;

  const authHeader = input.req.headers.authorization;                          // 请求携带的 Authorization 头
  const hasAuthHeader = typeof authHeader === 'string' && authHeader.trim().length > 0;
  const serverObj = recordUtils.toPlainObject(config.raw.server);              // config.server 原始配置字典
  const expectedToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  const rawQueryToken = recordUtils.toPlainObject(input.req.query).token;      // URL 查询串中的 token 原始值
  if (
    !auth.isLocal
    && !hasAuthHeader
    && expectedToken.length > 0
    && typeof rawQueryToken === 'string'
    && rawQueryToken.length > 0
    && rawQueryToken === expectedToken
  ) {
    return;
  }

  throw routeUtils.createRouteError({ statusCode: 401, message: '未授权的远端请求' });
}

/**
 * 将附件处理异常收敛为安全的 HTTP 状态码与零宿主机路径泄漏的错误文本。
 * 建议英文：mapAttachmentRouteError
 * @param {unknown} err 捕获的未知异常值。
 * @returns {{ readonly statusCode: number, readonly errorText: string }} 映射后的状态码与安全错误提示。
 */
function 映射附件路由错误(err) {
  const status = routeUtils.readErrorStatusCode(err);
  if (status === 401) return { statusCode: 401, errorText: '未授权的远端请求' };
  if (status === 400 || status === 404 || status === 413) {
    return { statusCode: status, errorText: recordUtils.getErrorMessage(err) };
  }

  return { statusCode: 500, errorText: '附件服务内部处理失败，请稍后重试' };
}

/**
 * 注册全站图片与通用文件附件托管路由（POST / GET /:id / GET /:id/:fileName / DELETE /:id）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerAttachmentRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify HTTP 实例与强类型总线门面。
 * @returns {void} 无返回值。
 */
export function 注册附件托管路由(deps) {
  const app = deps.app;                                                        // Fastify HTTP 实例引用
  const bus = deps.bus;                                                        // 强类型总线门面引用

  //==========================================================
  //  1. 附件 Base64 上传与元数据落盘路由（POST /api/attachments）
  //==========================================================
  app.post('/api/attachments', async (req, reply) => {
    try {
      httpAuth.assertSessionRequestAuthorized({ bus, req });
      if (!recordUtils.isPlainObject(req.body)) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
      }
      const body = req.body;                                                   // 已校验类型的 JSON 请求体对象
      const rawFileName = routeUtils.readOptionalBodyString({ body, keys: ['fileName'], label: 'fileName' });
      let safeInputName = '';                                                  // 可选传入的文件名原始文本
      if (rawFileName !== undefined) {
        safeInputName = rawFileName;
      }
      const cleanFileName = 清洗附件文件名(safeInputName);                     // 清洗截断后的安全文件名
      const explicitMime = routeUtils.readOptionalBodyString({
        body,
        keys: ['mimeType'],
        label: 'mimeType',
        maxLength: 160,
      });
      const parsedPayload = 解析Base64载荷({ rawDataBase64: body.dataBase64 });
      const storageExt = 解析存储扩展名(cleanFileName);                        // 落盘实体扩展名（无则 .bin）
      const mimeInfo = 推断附件类型({
        explicitMime,
        dataUrlMime: parsedPayload.dataUrlMime,
        storageExt,
        buffer: parsedPayload.buffer,
      });

      const rawBotId = routeUtils.readOptionalBodyString({ body, keys: ['botId'], label: 'botId' });
      const createdAt = Date.now();                                            // 上传成功毫秒时间戳
      const dateStr = tracer.FormatDateStamp({ date: new Date(createdAt) });
      const id = `att_${dateStr}_${crypto.randomBytes(6).toString('hex')}`;    // 严格防穿越附件唯一编号
      const paths = 校验附件路径边界({ bus, rawId: id, botId: rawBotId });
      const entityPath = path.resolve(paths.dayDir, `${id}${storageExt}`);
      if (!pathGuard.严格位于目录内({ rootPath: paths.attachmentsRoot, targetPath: entityPath, allowRoot: false })) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '非法的附件存储路径' });
      }

      const metaRecord = {
        id,
        fileName: cleanFileName,
        mimeType: mimeInfo.mimeType,
        size: parsedPayload.buffer.length,
        isImage: mimeInfo.isImage,
        createdAt,
      };
      // 先原子写入文件实体，再落盘 .meta.json，确保元数据出现时实体字节已完整就绪。
      await 原子落盘附件({ targetPath: entityPath, content: parsedPayload.buffer });
      await 原子落盘附件({ targetPath: paths.metaPath, content: JSON.stringify(metaRecord, null, 2) });

      await reply.code(201).send({
        ok: true,
        attachment: { ...metaRecord, url: `./api/attachments/${id}`, apiPath: `/api/attachments/${id}` },
      });
    } catch (err) {
      const mapped = 映射附件路由错误(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  2. 附件读取与浏览器下载路由（GET /api/attachments/:id 与 /:id/:fileName）
  //==========================================================
  /**
   * 统一处理附件预览与下载请求（校验鉴权、ID 与符号链接安全边界并输出防嗅探安全响应头）。
   * @param {import('fastify').FastifyRequest} req Fastify 请求对象。
   * @param {import('fastify').FastifyReply} reply Fastify 响应对象。
   * @returns {Promise<void>} 响应发送完成承诺。
   */
  const handleGetAttachment = async (req, reply) => {
    try {
      核验附件下载鉴权({ bus, req });
      const rawId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const paths = 校验附件路径边界({ bus, rawId });
      const stored = await 查找落盘附件(paths);
      if (stored === undefined) {
        await reply.code(404).send({ ok: false, error: 'attachment_not_found' });
        return;
      }

      const queryObj = recordUtils.toPlainObject(req.query);                   // 规范化查询参数字典
      const rawDownload = routeUtils.readScalarQueryString({ query: queryObj, key: 'download', maxLength: 16 });
      const forceDownload = rawDownload === '1' || rawDownload === 'true';
      const contentDisposition = 构造下载头值({
        fileName: stored.fileName,
        mimeType: stored.mimeType,
        forceDownload,
      });
      const fileBuffer = await fs.readFile(stored.entityPath);                 // 磁盘附件完整二进制字节

      void reply.header('content-type', stored.mimeType);
      void reply.header('content-disposition', contentDisposition);
      void reply.header('x-content-type-options', 'nosniff');
      void reply.header('cache-control', 'private, max-age=86400');
      await reply.code(200).send(fileBuffer);
    } catch (err) {
      const mapped = 映射附件路由错误(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  };

  app.get('/api/attachments/:id', handleGetAttachment);
  app.get('/api/attachments/:id/:fileName', handleGetAttachment);

  //==========================================================
  //  3. 附件物理清理删除路由（DELETE /api/attachments/:id）
  //==========================================================
  app.delete('/api/attachments/:id', async (req, reply) => {
    try {
      httpAuth.assertSessionRequestAuthorized({ bus, req });
      const rawId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const paths = 校验附件路径边界({ bus, rawId });
      const found = await 查找落盘附件(paths);
      if (found === undefined) {
        await reply.code(404).send({ ok: false, error: 'attachment_not_found' });
        return;
      }
      const targetDayDir = path.dirname(found.metaPath);

      /** 待物理清理的同名附件前缀文件列表 @type {string[]} */
      const targetsToDelete = [];
      try {
        const entries = await fs.readdir(targetDayDir, { withFileTypes: true });
        const prefix = `${paths.id}.`;
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.startsWith(prefix)) {
            continue;
          }
          const fullFile = path.resolve(targetDayDir, entry.name);
          if (pathGuard.严格位于目录内({ rootPath: paths.attachmentsRoot, targetPath: fullFile, allowRoot: false })) {
            targetsToDelete.push(fullFile);
          }
        }
      } catch {
        await reply.code(404).send({ ok: false, error: 'attachment_not_found' });
        return;
      }

      if (targetsToDelete.length === 0) {
        await reply.code(404).send({ ok: false, error: 'attachment_not_found' });
        return;
      }

      for (const filePath of targetsToDelete) {
        await fs.unlink(filePath);
      }
      await reply.code(200).send({ ok: true, id: paths.id });
    } catch (err) {
      const mapped = 映射附件路由错误(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });
}
