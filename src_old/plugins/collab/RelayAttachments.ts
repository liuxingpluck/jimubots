/**
 * Relay 桌面端 / Web 附件落盘与文本标记辅助模块（严守 SEC-03 防路径穿越与 SEC-05 32MB/MIME 白名单）：
 * 1. 将携带 `contentBase64` / `dataBase64` 的附件安全持久化到 `<dataDir>/channels/web/files/<YYYY-MM-DD>/<shortSha8>_<safeName>`；
 * 2. 回填 `localPath` 至 `RelayAttachmentRecord` 并在正文中追加 `[图片] @<absLocalPath>` / `[文件] @<absLocalPath>`；
 * 3. 从前端 `ChatAttachment` 提取符合 SEC-05 媒体白名单的安全 Relay 附件载荷。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { ChatAttachment } from '../agent-core/Bots.ts';
import type { RelayAttachmentRecord, ValidateAttachmentInput } from './Relay.ts';

/** 持久化目录相对 dataDir 的固定安全子路径。 */
const WEB_FILES_REL_DIR = path.join('channels', 'web', 'files');

/** 落盘安全文件名主体最大字符长度（不含 `<shortSha8>_` 前缀）。 */
const MAX_SAFE_FILENAME_LEN = 96;

/** 常见 MIME 到默认文件扩展名映射表（遵循 JM003 禁 switch）。 */
const MIME_TO_DEFAULT_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',                 /** PNG 图片 */
  'image/jpeg': '.jpg',                /** JPEG 图片 */
  'image/jpg': '.jpg',                 /** JPG 图片 */
  'image/webp': '.webp',               /** WebP 图片 */
  'image/gif': '.gif',                 /** GIF 动图 */
  'application/pdf': '.pdf',           /** PDF 文档 */
  'text/plain': '.txt',                /** 纯文本 */
  'text/markdown': '.md',              /** Markdown 文本 */
  'application/json': '.json',         /** JSON 文件 */
  'audio/mpeg': '.mp3',                /** MP3 音频 */
  'audio/wav': '.wav',                 /** WAV 音频 */
  'audio/ogg': '.ogg',                 /** OGG 音频 */
  'video/mp4': '.mp4',                 /** MP4 视频 */
};

/** 校验 64 位 SHA-256 十六进制摘要正则。 */
const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;

/** `persistRelayAttachments` 单对象入参（`#783`）。 */
export interface PersistRelayAttachmentsInput {
  readonly dataDir?: string;                                    /** 运行时数据根目录（ctx.resources.root） */
  readonly inputs?: readonly ValidateAttachmentInput[];         /** 原始附件入参列表（可含 contentBase64 / dataBase64） */
  readonly validated: readonly RelayAttachmentRecord[];         /** 已通过 validateAttachment 的附件元数据列表 */
  readonly text: string;                                        /** 已脱敏的 Relay 协同消息正文 */
  readonly timestampMs: number;                                 /** 入队毫秒时间戳（用于 YYYY-MM-DD 分目录） */
}

/** `persistRelayAttachments` 返回结果。 */
export interface PersistRelayAttachmentsResult {
  readonly attachments: readonly RelayAttachmentRecord[];    /** 回填 localPath 后的附件元数据列表 */
  readonly text: string;                                     /** 追加 `@<absLocalPath>` 标记后的消息正文 */
}

/**
 * 将毫秒时间戳格式化为本地日期字符串 `YYYY-MM-DD`。
 * @param timestampMs 毫秒时间戳。
 * @returns `YYYY-MM-DD` 日期段。
 */
function formatLocalDateFolder(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const pad2 = (num: number): string => String(num).padStart(2, '0');
  return `${String(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

/**
 * 将原始附件名严格净化为单段安全文件名（彻底剥离路径分隔符、`..`、盘符与控制字符）。
 * @param rawName 原始附件文件名或相对路径。
 * @param mimeType 归一化小写 MIME 类型（缺省后缀时兜底补齐）。
 * @returns 非空且不含任何目录穿越字符的单段文件名。
 */
export function sanitizeRelayAttachmentFileName(rawName: string, mimeType: string): string {
  const normalizedSlashes = rawName.replace(/\\/gu, '/');
  const rawSegments = normalizedSlashes.split('/');
  let baseName = '';
  for (let idx = rawSegments.length - 1; idx >= 0; idx -= 1) {
    const seg = rawSegments[idx]?.trim() ?? '';
    if (seg.length > 0 && seg !== '.' && seg !== '..') {
      baseName = seg;
      break;
    }
  }

  let cleaned = baseName
    .replace(/\.{2,}/gu, '_')
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/gu, '_')
    .replace(/^[_.-]+/gu, '')
    .replace(/[_.-]+$/gu, '');

  const defaultExt = MIME_TO_DEFAULT_EXT[mimeType.split(';')[0].trim().toLowerCase()] ?? '.bin';
  if (cleaned.length === 0) {
    cleaned = `attachment${defaultExt}`;
  }

  if (cleaned.length > MAX_SAFE_FILENAME_LEN) {
    const ext = path.extname(cleaned);
    if (ext.length > 0 && ext.length <= 12) {
      const stemBudget = Math.max(1, MAX_SAFE_FILENAME_LEN - ext.length);
      cleaned = `${cleaned.slice(0, stemBudget)}${ext}`;
    }
    if (cleaned.length > MAX_SAFE_FILENAME_LEN) {
      cleaned = cleaned.slice(0, MAX_SAFE_FILENAME_LEN);
    }
  }

  if (path.extname(cleaned).length === 0 && defaultExt.length > 0) {
    cleaned = `${cleaned}${defaultExt}`;
  }
  return cleaned;
}

/**
 * 从 `ctx.resources` 中安全读取数据根目录 `root`。
 * @param resourcesService Cordis 上下文挂载的 resources 服务对象。
 * @returns 非空数据目录绝对路径；不可用时返回 undefined。
 */
export function getResourcesDataDir(resourcesService: unknown): string | undefined {
  if (!checks.isRecord(resourcesService)) return undefined;
  if (typeof resourcesService.root !== 'string') return undefined;

  const trimmed = resourcesService.root.trim();
  if (trimmed.length === 0) return undefined;

  return trimmed;
}

/**
 * 从前端 `ChatAttachment` 数组中提取符合 SEC-05 媒体白名单（32MB / MIME）的安全 Relay 附件载荷。
 * @param chatAttachments 可选聊天附件数组。
 * @param maxAttachments 单条消息最大允许附件条数。
 * @returns 校验可用的 ValidateAttachmentInput 数组。
 */
export function extractSafeRelayAttachmentsFromChat(
  chatAttachments: readonly ChatAttachment[] | undefined,
  maxAttachments: number,
): ValidateAttachmentInput[] {
  if (chatAttachments === undefined || chatAttachments.length === 0) return [];

  const out: ValidateAttachmentInput[] = [];
  for (const att of chatAttachments) {
    if (out.length >= maxAttachments) {
      break;
    }
    const cleanMime = att.mimeType.split(';')[0].trim().toLowerCase();
    if (!security.ALLOWED_MEDIA_MIMES.has(cleanMime)) {
      continue;
    }
    if (att.dataUrl !== undefined && att.dataUrl.trim().length > 0) {
      const commaIdx = att.dataUrl.indexOf(',');
      if (commaIdx > 0) {
        const base64Body = att.dataUrl.slice(commaIdx + 1).trim();
        const decodedBytes = Buffer.from(base64Body, 'base64').byteLength;
        if (decodedBytes > 0 && decodedBytes <= security.MAX_REMOTE_MEDIA_BYTES) {
          const safeName = sanitizeRelayAttachmentFileName(att.name, cleanMime);
          out.push({
            name: safeName,
            mimeType: cleanMime,
            sizeBytes: decodedBytes,
            contentBase64: base64Body,
          });
        }
      }
    }
  }
  return out;
}

/**
 * 将携带二进制 Base64 内容的 Relay 附件安全落盘至 `<dataDir>/channels/web/files/<YYYY-MM-DD>/<shortSha8>_<safeName>`，
 * 回填 `localPath` 并在正文中幂等追加 `[图片] @<absLocalPath>` / `[文件] @<absLocalPath>`。
 * @param input 包含 dataDir、原始入参、校验后记录、消息正文与时间戳的单对象入参。
 * @returns 丰富后的附件清单与消息正文。
 */
export function persistRelayAttachments(input: PersistRelayAttachmentsInput): PersistRelayAttachmentsResult {
  const cleanDataDir = (input.dataDir ?? '').trim();
  if (cleanDataDir.length === 0 || input.validated.length === 0 || input.inputs === undefined) {
    return { attachments: input.validated, text: input.text };
  }

  const webFilesRoot = path.resolve(cleanDataDir, WEB_FILES_REL_DIR);
  const dateFolder = formatLocalDateFolder(input.timestampMs);
  const enriched: RelayAttachmentRecord[] = [];
  const markerLines: string[] = [];

  for (let idx = 0; idx < input.validated.length; idx += 1) {
    const record = input.validated[idx];
    const rawEntry = input.inputs[idx];
    const rawBase64 = rawEntry?.contentBase64 ?? rawEntry?.dataBase64;
    if (typeof rawBase64 !== 'string' || rawBase64.trim().length === 0) {
      enriched.push(record);
      continue;
    }

    const decodedBuf = Buffer.from(rawBase64.trim(), 'base64');
    //G SEC-05 落盘前再核验一次字节上限与 MIME 白名单，确保绝不写入越权载荷。
    security.validateMediaResponse(decodedBuf.byteLength, record.mimeType);

    let fullSha256 = record.sha256;
    if (!SHA256_HEX_RE.test(fullSha256)) {
      fullSha256 = crypto.createHash('sha256').update(decodedBuf).digest('hex');
    }
    const shortSha8 = fullSha256.slice(0, 8);
    const safeFileName = `${shortSha8}_${sanitizeRelayAttachmentFileName(record.name, record.mimeType)}`;
    const dateDirAbs = path.join(webFilesRoot, dateFolder);
    fs.mkdirSync(dateDirAbs, { recursive: true });

    //G SEC-03：先核验日期子目录位于 webFilesRoot 内，再落盘并以 resolveSafeWorkspacePath 校验最终文件真实路径。
    const verifiedDateDir = security.resolveSafeWorkspacePath(webFilesRoot, dateFolder);
    const targetFilePath = path.join(verifiedDateDir, safeFileName);
    if (!fs.existsSync(targetFilePath)) {
      fs.writeFileSync(targetFilePath, decodedBuf);
    }

    const verifiedRelPath = `${dateFolder}/${safeFileName}`;
    const verifiedAbsPath = security.resolveSafeWorkspacePath(webFilesRoot, verifiedRelPath);
    enriched.push({
      ...record,
      sha256: fullSha256,
      localPath: verifiedAbsPath,
    });

    let tag = '[文件]';
    if (record.mimeType.startsWith('image/')) {
      tag = '[图片]';
    }
    if (!input.text.includes(verifiedAbsPath)) {
      markerLines.push(`${tag} @${verifiedAbsPath}`);
    }
  }

  if (markerLines.length === 0) return { attachments: enriched, text: input.text };

  let nextText = markerLines.join('\n');
  if (input.text.length > 0) {
    nextText = `${input.text}\n${markerLines.join('\n')}`;
  }
  return {
    attachments: enriched,
    text: nextText,
  };
}
