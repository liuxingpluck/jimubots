/**
 * 积木 AI 独立手机端全站图片与附件托管上传及路径解析客户端：
 * 1. uploadMobileAttachment：将浏览器 File 读取为 Base64 并调用 POST ${prefix}/api/attachments 落盘；
 * 2. resolveMobileAttachmentHref：兼容直连 `/m/` 与子路径反代 `/s8/m/`，自动附加 Bearer `?token=` 与 `?download=1`；
 * 3. formatAttachmentMarkdown / parseAttachmentLink：统一图片与附件链接的 Markdown 编码与卡片识别；
 * 4. 调用方：MarkdownBody.tsx、MobileRichTextExtensions.ts、MobileRichTextEditor.tsx、MobileComposerAttachments.tsx。
 */
import * as formatUtils from '../utils/FormatUtils.ts';
import * as httpBase from './HttpBase.ts';
import * as logger from './Logger.ts';

/** 允许单次上传的最大文件二进制字节数（100 MiB，与服务端上限对齐）。 */
export const MAX_MOBILE_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** 附件上传 HTTP 请求超时时长（120 秒，兼顾弱网手机大图上传）。 */
const UPLOAD_TIMEOUT_MS = 120_000;

/** 匹配危险脚本协议的正则。 */
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data:text\/html):/iu;

/** 匹配外部 HTTP/HTTPS 协议前缀的正则。 */
const HTTP_ORIGIN_RE = /^https?:\/\//iu;

/** 提取附件名称末尾大小标签（如 `demo.pdf (12.4 KB)`）的正则。 */
const TRAILING_SIZE_RE = /^(.*)\s+\(([^()]+)\)$/u;

/** 服务端返回的已托管附件完整元数据契约。 */
export interface UploadedAttachment {
  /** 服务端生成的唯一附件 ID（如 att_20261204_xxxxxx）。 */
  readonly id: string;
  /** 清洗后的安全文件名。 */
  readonly fileName: string;
  /** 附件 MIME 类型字符串。 */
  readonly mimeType: string;
  /** 文件二进制字节大小。 */
  readonly size: number;
  /** 是否属于可内联预览的图片附件。 */
  readonly isImage: boolean;
  /** 服务端返回的便携相对路径（./api/attachments/<id>）。 */
  readonly url: string;
  /** 服务端返回的根接口路径（/api/attachments/<id>）。 */
  readonly apiPath: string;
  /** 附件创建毫秒时间戳。 */
  readonly createdAt: number;
}

/** 解析链接是否为下载附件卡片的结果结构。 */
export interface ParsedAttachmentLink {
  /** 是否识别为附件卡片链接。 */
  readonly isAttachment: boolean;
  /** 提取到的纯文件名。 */
  readonly fileName: string;
  /** 提取到的文件大小标签（无大小信息时为空串）。 */
  readonly sizeLabel: string;
}

/**
 * 使用 FileReader 将浏览器 File 对象读取为 DataURL Base64 字符串。
 * @param file 待读取的浏览器 File 对象。
 * @returns 完整 DataURL 字符串。
 */
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.length > 0) {
        resolve(reader.result);
        return;
      }
      reject(new Error('读取文件内容为空，请重新选择文件'));
    };
    reader.onerror = () => {
      reject(new Error('读取本地文件失败，请检查文件权限后重试'));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 清洗将写入 Markdown 方括号标题中的文件名，防止括号与换行破坏语法。
 * @param rawName 原始文件名。
 * @returns 安全的单行文件名。
 */
function sanitizeMarkdownLabel(rawName: string): string {
  const cleaned = rawName
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/[[\]]/gu, '_')
    .trim();
  if (cleaned.length > 0) return cleaned;

  return '附件';
}

/**
 * 根据 MIME 类型与文件名推导安全默认文件名（兼容剪贴板粘贴无名图片）。
 * @param file 浏览器 File 对象。
 * @returns 非空安全文件名字符串。
 */
function resolveUploadFileName(file: File): string {
  const rawName = file.name.trim();
  if (rawName.length > 0) return rawName;

  const mime = file.type.toLowerCase();
  const stamp = String(Date.now());
  if (mime === 'image/jpeg' || mime === 'image/jpg') return `pasted-image-${stamp}.jpg`;
  if (mime === 'image/webp') return `pasted-image-${stamp}.webp`;
  if (mime === 'image/gif') return `pasted-image-${stamp}.gif`;
  if (mime.startsWith('image/')) return `pasted-image-${stamp}.png`;

  return `attachment-${stamp}.bin`;
}

/**
 * 将服务端返回的未知附件对象规范化为强类型 UploadedAttachment。
 * @param input 原始未知对象与兜底信息。
 * @returns 结构完整的 UploadedAttachment 对象。
 */
function normalizeUploadedAttachment(input: {
  /** 服务端返回的原始未知对象。 */
  readonly raw: unknown;
  /** 客户端读取的兜底文件名。 */
  readonly fallbackName: string;
  /** 客户端读取的兜底 MIME 类型。 */
  readonly fallbackMime: string;
  /** 客户端读取的兜底字节大小。 */
  readonly fallbackSize: number;
}): UploadedAttachment {
  let rec: Record<string, unknown> = {};
  if (input.raw !== null && typeof input.raw === 'object') {
    rec = input.raw as Record<string, unknown>;
  }

  let id = '';
  if (typeof rec.id === 'string') {
    id = rec.id.trim();
  }

  let fileName = input.fallbackName;
  if (typeof rec.fileName === 'string' && rec.fileName.trim().length > 0) {
    fileName = rec.fileName.trim();
  }

  let mimeType = input.fallbackMime;
  if (typeof rec.mimeType === 'string' && rec.mimeType.trim().length > 0) {
    mimeType = rec.mimeType.trim();
  }

  let size = input.fallbackSize;
  if (typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0) {
    size = rec.size;
  }

  let apiPath = '';
  if (typeof rec.apiPath === 'string' && rec.apiPath.trim().length > 0) {
    apiPath = rec.apiPath.trim();
  }
  if (apiPath.length === 0 && id.length > 0) {
    apiPath = `/api/attachments/${id}`;
  }

  let url = '';
  if (typeof rec.url === 'string' && rec.url.trim().length > 0) {
    url = rec.url.trim();
  }
  if (url.length === 0 && apiPath.length > 0) {
    url = `.${apiPath}`;
  }

  let createdAt = Date.now();
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
    createdAt = rec.createdAt;
  }

  return {
    id,
    fileName,
    mimeType,
    size,
    isImage: rec.isImage === true || mimeType.toLowerCase().startsWith('image/'),
    url,
    apiPath,
    createdAt,
  };
}

/**
 * 上传图片或任意附件文件到后端 `/api/attachments` 托管存储。
 * 调用方：MobileRichTextEditor.tsx、MobileComposerAttachments.tsx。
 * @param input 包含浏览器 File 对象的包装入参。
 * @returns 服务端托管后的完整附件元数据。
 */
export async function uploadMobileAttachment(input: {
  /** 待上传的浏览器 File 实例。 */
  readonly file: File;
}): Promise<UploadedAttachment> {

  //==========================================================
  //  1. 校验单文件大小上限并将文件内容读取为 Base64
  //==========================================================
  const file = input.file;
  if (file.size <= 0) {
    throw new Error('不能上传空文件');
  }
  if (file.size > MAX_MOBILE_ATTACHMENT_BYTES) {
    const limitLabel = formatUtils.formatFileSize({ bytes: MAX_MOBILE_ATTACHMENT_BYTES });
    throw new Error(`文件超出单文件 ${limitLabel} 上限`);
  }

  const fileName = resolveUploadFileName(file);
  let mimeType = file.type.trim();
  if (mimeType.length === 0) {
    mimeType = 'application/octet-stream';
  }
  const dataUrl = await readFileAsDataUrl(file);
  const commaIdx = dataUrl.indexOf(',');
  let dataBase64 = dataUrl;
  if (commaIdx >= 0) {
    dataBase64 = dataUrl.slice(commaIdx + 1);
  }
  if (dataBase64.trim().length === 0) {
    throw new Error('文件编码内容为空，无法上传');
  }

  //==========================================================
  //  2. 调用 POST /api/attachments 上传并规整返回元数据
  //==========================================================
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly attachment?: unknown }>({
    path: '/api/attachments',
    method: 'POST',
    body: { fileName, mimeType, dataBase64 },
    reason: `手机端上传附件 ${fileName}`,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });

  const normalized = normalizeUploadedAttachment({
    raw: res.attachment,
    fallbackName: fileName,
    fallbackMime: mimeType,
    fallbackSize: file.size,
  });
  if (normalized.id.length === 0 || normalized.url.length === 0) {
    throw new Error('附件上传成功但服务端返回元数据不完整');
  }

  logger.logLine({
    tag: 'ACTION',
    from: 'MobileAttachmentApi',
    target: 'uploadMobileAttachment',
    reason: '手机端成功上传图片或文件附件',
    detail: `${normalized.id} · ${normalized.fileName} (${String(normalized.size)}B)`,
  });
  return normalized;
}

/**
 * 判断原始链接地址是否指向积木附件托管路由（`/api/attachments/...`）。
 * 调用方：MarkdownBody.tsx、MobileRichTextExtensions.ts 及本模块。
 * @param input 包含原始 URL 的包装对象。
 * @returns 指向附件托管接口返回 true。
 */
export function isAttachmentUrl(input: {
  /** 待检查的原始 URL 文本。 */
  readonly rawUrl: string;
}): boolean {
  const clean = input.rawUrl.trim();
  if (clean.length === 0) return false;

  if (
    clean.startsWith('./api/attachments/')
    || clean.startsWith('/api/attachments/')
    || clean.startsWith('api/attachments/')
  ) {
    return true;
  }

  if (HTTP_ORIGIN_RE.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (typeof window !== 'undefined' && parsed.origin !== window.location.origin) return false;

      return parsed.pathname.includes('/api/attachments/');
    } catch {
      return false;
    }
  }

  return clean.includes('/api/attachments/');
}

/**
 * 解析并规范化手机端附件或图片访问地址：
 * 1. 将 `./api/attachments/<id>` 或 `/api/attachments/<id>` 解析为 `${prefix}/api/attachments/<id>`；
 * 2. 若已存 Bearer 令牌自动拼接 `?token=...`，下载场景附加 `download=1`；
 * 3. 外链第三方域名原样返回（绝不泄露本机 Bearer 令牌），危险协议拦截为空串。
 * 调用方：MarkdownBody.tsx、MobileRichTextExtensions.ts、MobileComposerAttachments.tsx。
 * @param input 原始地址与可选下载标记。
 * @returns 可直接用于 `<img>`、`<a>` 的安全 URL 字符串。
 */
export function resolveMobileAttachmentHref(input: {
  /** Markdown 中保存的原始图片或附件地址。 */
  readonly rawUrl: string;
  /** 是否附加 `?download=1` 触发浏览器附件下载。 */
  readonly download?: boolean;
}): string {

  //==========================================================
  //  1. 安全拦截危险脚本协议并直通内联 data:image / blob 地址
  //==========================================================
  const clean = input.rawUrl.trim();
  if (clean.length === 0 || DANGEROUS_SCHEME_RE.test(clean)) return '';

  if (clean.startsWith('data:image/') || clean.startsWith('blob:')) return clean;

  //==========================================================
  //  2. 提取同源附件或平台 `/api/` 相对路由，外链直接原样放行
  //==========================================================
  let apiRelPath = '';
  if (HTTP_ORIGIN_RE.test(clean)) {
    try {
      const parsedOriginUrl = new URL(clean);
      const isSameOrigin = typeof window !== 'undefined' && parsedOriginUrl.origin === window.location.origin;
      const attMarker = '/api/attachments/';
      const attIdx = parsedOriginUrl.pathname.indexOf(attMarker);
      if (isSameOrigin && attIdx >= 0) {
        apiRelPath = `${parsedOriginUrl.pathname.slice(attIdx)}${parsedOriginUrl.search}`;
      }
      if (!isSameOrigin || attIdx < 0) return clean;
    } catch {
      return '';
    }
  }

  if (apiRelPath.length === 0) {
    const attMarker = '/api/attachments/';
    const attIdx = clean.indexOf(attMarker);
    if (attIdx >= 0) {
      apiRelPath = clean.slice(attIdx);
    }
    if (attIdx < 0 && clean.startsWith('api/attachments/')) {
      apiRelPath = `/${clean}`;
    }
    if (apiRelPath.length === 0 && clean.startsWith('./api/')) {
      apiRelPath = clean.slice(1);
    }
    if (apiRelPath.length === 0 && clean.startsWith('/api/')) {
      apiRelPath = clean;
    }
  }

  if (apiRelPath.length === 0) return clean;

  //==========================================================
  //  3. 拼接子路径前缀、Bearer `?token=` 及可选 `?download=1`
  //==========================================================
  const basePrefix = logger.resolveMobileBasePrefix();
  const fullPath = `${basePrefix}${apiRelPath}`;
  const urlBuilder = new URL(fullPath, 'http://mobile.invalid');
  const savedToken = httpBase.getSavedAuthToken();
  if (savedToken.length > 0) {
    urlBuilder.searchParams.set('token', savedToken);
  }
  if (input.download === true) {
    urlBuilder.searchParams.set('download', '1');
  }
  return `${urlBuilder.pathname}${urlBuilder.search}${urlBuilder.hash}`;
}

/**
 * 将已托管上传的附件格式化为便携标准 Markdown 片段（使用 `./api/attachments/<id>`）。
 * 调用方：MobileRichTextEditor.tsx、MobileComposerAttachments.tsx。
 * @param input 包含已上传附件元数据的包装对象。
 * @returns 图片 `![name](url)` 或文件 `[📎 name (size)](url)` 字符串。
 */
export function formatAttachmentMarkdown(input: {
  /** 已上传成功的附件元数据对象。 */
  readonly attachment: UploadedAttachment;
}): string {
  const safeName = sanitizeMarkdownLabel(input.attachment.fileName);
  if (input.attachment.isImage) return `![${safeName}](${input.attachment.url})`;

  const sizeLabel = formatUtils.formatFileSize({ bytes: input.attachment.size });
  return `[📎 ${safeName} (${sizeLabel})](${input.attachment.url})`;
}

/**
 * 识别 Markdown 链接是否属于附件下载卡片，并拆出纯文件名与大小标签。
 * 调用方：MarkdownBody.tsx、MobileRichTextExtensions.ts。
 * @param input 链接原始地址与展示文本。
 * @returns 识别标记及拆分后的文件名与文件尺寸。
 */
export function parseAttachmentLink(input: {
  /** 链接原始 href 字符串。 */
  readonly rawHref: string;
  /** 链接展示文本内容。 */
  readonly labelText: string;
}): ParsedAttachmentLink {
  const cleanHref = input.rawHref.trim();
  const cleanText = input.labelText.trim();
  const matchedAttachment = isAttachmentUrl({ rawUrl: cleanHref }) || cleanText.startsWith('📎');
  if (!matchedAttachment || cleanHref.length === 0) {
    return { isAttachment: false, fileName: '', sizeLabel: '' };
  }

  let withoutClip = cleanText.replace(/^📎\s*/u, '').trim();
  if (withoutClip.length === 0) {
    withoutClip = '附件下载';
  }
  let fileName = withoutClip;
  let sizeLabel = '';
  const sizeMatched = TRAILING_SIZE_RE.exec(withoutClip);
  if (sizeMatched !== null) {
    const namePart = sizeMatched[1];
    const sizePart = sizeMatched[2];
    if (namePart !== undefined && namePart.trim().length > 0 && sizePart !== undefined) {
      fileName = namePart.trim();
      sizeLabel = sizePart.trim();
    }
  }
  return {
    isAttachment: true,
    fileName,
    sizeLabel,
  };
}
