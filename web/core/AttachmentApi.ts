/**
 * 积木 AI 全站统一附件上传与鉴权 URL 解析客户端模块（AttachmentApi）：
 * 1. 通过 FileReader 将浏览器 File 转 base64 并调用 POST ./api/attachments 落盘；
 * 2. 统一解析 ./api/attachments/<id> 与 /api/attachments/<id>，兼容反代子路径 /s8/，
 *    并在本地存有 Bearer 令牌时自动拼接 ?token=<encodeURIComponent(token)> 与可选 &download=1；
 * 3. 提供标准化 Markdown 格式化与文件图片类型判定纯函数；
 * 4. 调用方：MarkdownBody.tsx、AttachmentLightbox.tsx、RichTextNodeViews.tsx、
 *           RichTextEditor.tsx、ChatComposerAttachments.tsx。
 */
import type * as types from '../types/Types.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as httpBase from './HttpBase.ts';

/** 图片文件扩展名匹配正则（MIME 为空时的扩展名兜底识别）。 */
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/iu;

/** 识别站内附件路由（兼容 ./api/attachments/、/api/attachments/ 及带反代前缀的 /*\/api/attachments/）。 */
const INTERNAL_ATTACHMENT_PATH_RE = /^(?:\.\/|\/(?:[^/?#]+\/)*)api\/attachments\/[^/?#]+/u;

/** 附件上传最大单文件体积保护提示阈值（100 MiB，与服务端对齐）。 */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/**
 * 判断浏览器文件对象是否属于图片类型。
 * 调用方：RichTextEditor.tsx、ChatComposerAttachments.tsx。
 * @param input 包含浏览器 File 对象的参数。
 * @returns 属于常见图片 MIME 或扩展名时返回 true。
 */
export function isImageFile(input: {
  /** 待判别的浏览器文件对象。 */
  readonly file: File;
}): boolean {
  if (input.file.type.toLowerCase().startsWith('image/')) return true;

  return IMAGE_EXT_RE.test(input.file.name);
}

/**
 * 判断给定地址是否为站内附件接口 URL（避免将 Bearer 令牌拼接到外部第三方链接）。
 * 调用方：MarkdownBody.tsx、AttachmentLightbox.tsx、本模块 resolveAttachmentHref。
 * @param input 原始 URL 字符串参数。
 * @returns 命中站内附件路由特征返回 true。
 */
export function isAttachmentApiUrl(input: {
  /** 待检查的原始链接地址。 */
  readonly rawUrl: string;
}): boolean {
  const clean = input.rawUrl.trim();
  if (clean.length === 0) return false;
  if (INTERNAL_ATTACHMENT_PATH_RE.test(clean)) return true;

  if (typeof window !== 'undefined' && /^https?:\/\//iu.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (parsed.origin === window.location.origin) {
        return /(?:^|\/)api\/attachments\/[^/?#]+/u.test(parsed.pathname);
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 将本地 File 对象异步读取为纯 base64 字符串（自动剥离 DataURL 头部前缀）。
 * @param input 包含 File 对象的参数。
 * @returns 纯 base64 编码字符串。
 */
function readFileAsBase64(input: {
  /** 待读取的浏览器 File 对象。 */
  readonly file: File;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('读取文件内容失败'));
        return;
      }
      const commaIdx = reader.result.indexOf(',');
      if (commaIdx >= 0) {
        resolve(reader.result.slice(commaIdx + 1));
        return;
      }
      resolve(reader.result);
    };
    reader.onerror = () => {
      reject(new Error(`读取文件「${input.file.name}」失败`));
    };
    reader.readAsDataURL(input.file);
  });
}

/**
 * 规整后端 POST ./api/attachments 返回的未知附件对象为强类型 UploadedAttachment。
 * @param input 服务端返回的未知对象与原始上传文件元信息兜底。
 * @returns 强类型 UploadedAttachment 对象。
 */
function normalizeUploadedAttachment(input: {
  /** 服务端返回的原始附件字段对象。 */
  readonly raw: unknown;
  /** 本地上传文件原始名称兜底。 */
  readonly fallbackName: string;
  /** 本地上传文件 MIME 兜底。 */
  readonly fallbackMime: string;
  /** 本地上传文件字节数兜底。 */
  readonly fallbackSize: number;
  /** 本地判定的图片标记兜底。 */
  readonly fallbackIsImage: boolean;
}): types.UploadedAttachment {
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

  let isImage = input.fallbackIsImage;
  if (typeof rec.isImage === 'boolean') {
    isImage = rec.isImage;
  }

  let apiPath = '';
  if (typeof rec.apiPath === 'string' && rec.apiPath.trim().length > 0) {
    apiPath = rec.apiPath.trim();
  }
  if (apiPath.length === 0 && id.length > 0) {
    apiPath = `/api/attachments/${encodeURIComponent(id)}`;
  }

  let url = '';
  if (typeof rec.url === 'string' && rec.url.trim().length > 0) {
    url = rec.url.trim();
  }
  if (url.length === 0 && id.length > 0) {
    url = `./api/attachments/${encodeURIComponent(id)}`;
  }

  let createdAt = Date.now();
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
    createdAt = rec.createdAt;
  }

  return { id, fileName, mimeType, size, isImage, url, apiPath, createdAt };
}

/**
 * 上传单个浏览器 File 文件到后端持久化附件存储（POST ./api/attachments）。
 * 调用方：RichTextEditor.tsx、ChatComposerAttachments.tsx。
 * @param input 包含 File 对象的参数。
 * @returns 上传并落盘后的强类型附件元数据。
 */
export async function uploadAttachmentFile(input: {
  /** 待上传的浏览器 File 实例。 */
  readonly file: File;
}): Promise<types.UploadedAttachment> {

  //==========================================================
  //  1. 校验文件大小并读取 base64 编码载荷
  //==========================================================
  const file = input.file;
  if (file.size > MAX_UPLOAD_BYTES) {
    const limitLabel = formatUtils.formatFileSize({ bytes: MAX_UPLOAD_BYTES });
    throw new Error(`文件「${file.name}」超过 ${limitLabel} 上限`);
  }

  let fileName = 'attachment';
  if (file.name.trim().length > 0) {
    fileName = file.name.trim();
  }
  let mimeType = 'application/octet-stream';
  if (file.type.trim().length > 0) {
    mimeType = file.type.trim();
  }

  const dataBase64 = await readFileAsBase64({ file });

  //==========================================================
  //  2. 调用 POST ./api/attachments 落盘并规整响应结构
  //==========================================================
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly attachment?: unknown;
  }>({
    path: './api/attachments',
    method: 'POST',
    body: {
      fileName,
      mimeType,
      dataBase64,
    },
    reason: `上传附件「${fileName}」`,
  });

  const normalized = normalizeUploadedAttachment({
    raw: res.attachment,
    fallbackName: fileName,
    fallbackMime: mimeType,
    fallbackSize: file.size,
    fallbackIsImage: isImageFile({ file }),
  });
  if (normalized.url.length === 0) {
    throw new Error('附件上传成功但服务端未返回有效访问地址');
  }
  return normalized;
}

/**
 * 统一解析附件或图片 URL：兼容根路径 `/` 与反代子路径 `/s8/`，
 * 若本地存在 Bearer 令牌则对站内附件自动拼接 `?token=...`，并支持按需附加 `&download=1`。
 * 调用方：MarkdownBody.tsx、AttachmentLightbox.tsx、RichTextNodeViews.tsx。
 * @param input 原始地址与可选下载标识。
 * @returns 可直接用于 `<img src>` 或 `<a href>` 的安全请求地址。
 */
export function resolveAttachmentHref(input: {
  /** 原始链接或图片地址。 */
  readonly rawUrl: string;
  /** 是否附加 `?download=1` 触发浏览器附件下载。 */
  readonly download?: boolean;
}): string {

  //==========================================================
  //  1. 清洗原始地址并拦截非站内附件的外链或内联协议
  //==========================================================
  const clean = input.rawUrl.trim();
  if (clean.length === 0) return '';

  if (!isAttachmentApiUrl({ rawUrl: clean })) return clean;

  //==========================================================
  //  2. 将裸 `/api/attachments/` 归一化为 `./api/attachments/` 以兼容 `/s8/` 反代子路径
  //==========================================================
  let normalizedBase = clean;
  if (normalizedBase.startsWith('/api/attachments/')) {
    normalizedBase = `.${normalizedBase}`;
  }

  const qIdx = normalizedBase.indexOf('?');
  let pathPart = normalizedBase;
  let rawQuery = '';
  if (qIdx >= 0) {
    pathPart = normalizedBase.slice(0, qIdx);
    rawQuery = normalizedBase.slice(qIdx + 1);
  }

  const params = new URLSearchParams(rawQuery);
  if (input.download === true) {
    params.set('download', '1');
  }

  const token = httpBase.getSavedAuthToken();
  if (token.length > 0) {
    params.set('token', token);
  }

  const pairs: string[] = [];
  for (const [key, val] of params.entries()) {
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(val)}`);
  }
  if (pairs.length === 0) return pathPart;

  return `${pathPart}?${pairs.join('&')}`;
}

/**
 * 清洗待嵌入 Markdown 方括号内的文件名或描述，防止破坏 `![alt](url)` 与 `[text](url)` 语法结构。
 * @param input 原始文本参数。
 * @returns 转义方括号并折叠换行后的安全文本。
 */
function sanitizeMarkdownLabel(input: {
  /** 原始文件名或标题文本。 */
  readonly text: string;
}): string {
  return input.text.replace(/[\r\n]+/gu, ' ').replace(/[[\]]/gu, ' ').trim();
}

/**
 * 按统一规范将已上传附件格式化为 Markdown 图片或附件卡片链接语法。
 * 调用方：RichTextEditor.tsx、ChatComposerAttachments.tsx。
 * @param input 已上传附件对象参数。
 * @returns 规范化 Markdown 片段字符串。
 */
export function formatAttachmentMarkdown(input: {
  /** 服务端返回的已上传附件对象。 */
  readonly attachment: types.UploadedAttachment;
}): string {
  const att = input.attachment;
  const safeName = sanitizeMarkdownLabel({ text: att.fileName });
  let displayName = '附件';
  if (safeName.length > 0) {
    displayName = safeName;
  }

  if (att.isImage) return `![${displayName}](${att.url})`;

  const sizeLabel = formatUtils.formatFileSize({ bytes: att.size });
  return `[📎 ${displayName} (${sizeLabel})](${att.url})`;
}
