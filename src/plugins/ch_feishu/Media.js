// @ts-check
/**
 * 飞书媒体流式落盘、引用消息跨群校验与出站分片回复模块（ch_feishu）：
 * 入站附件直接流式写入临时文件（边读边累加字节，超 20MB 立即中止并清理，成功后原子 renameSync 落位），
 * 拉取引用父消息严格校验 chat_id === currentChatId 防跨群越权窥探，并支持 3500 字分片及本地媒体回传。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as configMod from './Config.js';
import * as parserMod from './MessageParser.js';

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const DEFAULT_REPLY_CHUNK_CHARS = 3500;
const MAGIC_HEADER_BYTES = 16;
const MAX_QUOTED_CHARS = 500;
const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;
const MIME_TO_EXT = new Map([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['application/pdf', '.pdf'], ['audio/wav', '.wav'], ['audio/opus', '.opus'], ['audio/ogg', '.ogg'],
  ['video/mp4', '.mp4'], ['text/plain', '.txt'],
]);
const EXT_TO_UPLOAD_TYPE = new Map([
  ['.opus', 'opus'], ['.ogg', 'opus'], ['.mp4', 'mp4'], ['.pdf', 'pdf'],
  ['.doc', 'doc'], ['.docx', 'doc'], ['.xls', 'xls'], ['.xlsx', 'xls'], ['.ppt', 'ppt'], ['.pptx', 'ppt'],
]);

/** 读取对象字符串字段。 @param {{ readonly obj: unknown, readonly key: string }} input */
function readField(input) {
  return recordUtils.readStringField({ record: recordUtils.toPlainObject(input.obj), keys: [input.key] });
}

/** 推断接收 ID 类型。 @param {{ readonly chatId: string }} input @returns {'chat_id' | 'open_id'} */
function resolveReceiveIdType(input) {
  if (input.chatId.startsWith('ou_')) return 'open_id';

  return 'chat_id';
}

/**
 * 净化单段文件名或消息 ID 前缀。
 * @param {{ readonly rawText: string, readonly fallback: string, readonly maxLen: number }} input 参数。
 */
function sanitizeSegment(input) {
  const segs = input.rawText.trim().split(/[\\/]+/u);
  const tail = segs[segs.length - 1];
  let base = input.fallback;
  if (typeof tail === 'string' && tail.trim().length > 0) base = tail.trim();
  const clean = base.replace(/\.\./gu, '_').replace(/[<>:"/\\|?*\r\n\t\0]/gu, '_').replace(/^\.+/u, '')
    .trim().slice(0, input.maxLen);
  if (clean.length === 0) return input.fallback;

  return clean;
}

/**
 * 根据文件头魔数与 Content-Type 推断 MIME。
 * @param {{ readonly buffer: Buffer, readonly contentType?: string, readonly kind: string }} input 参数。
 */
function detectMimeType(input) {
  const b = input.buffer;
  if (b.byteLength >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.byteLength >= 6 && b.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (b.byteLength >= 4 && b.subarray(0, 4).toString('ascii') === '%PDF') return 'application/pdf';
  if (typeof input.contentType === 'string') {
    const clean = input.contentType.split(';')[0].trim().toLowerCase();
    if (clean.length > 0 && clean !== 'application/octet-stream') return clean;
  }
  if (input.kind === 'image') return 'image/png';
  if (input.kind === 'audio') return 'audio/opus';
  if (input.kind === 'media') return 'video/mp4';

  return 'application/octet-stream';
}

/**
 * 流式读取有界二进制资源并直接落入临时文件（边读边计字节数，超 20MB 立刻中止并删临时文件，消除 2x OOM）。
 * @param {{ readonly response: unknown, readonly maxBytes: number, readonly tempPath: string }} input 参数。
 * @returns {Promise<{ readonly totalBytes: number, readonly headBuf: Buffer, readonly contentType?: string }>}
 */
async function streamBoundedResourceToTemp(input) {
  const resObj = recordUtils.toPlainObject(input.response);
  const headers = recordUtils.toPlainObject(resObj.headers);
  const rawLen = headers['content-length'];
  if (typeof rawLen === 'string' && /^\d+$/u.test(rawLen.trim()) && Number(rawLen.trim()) > input.maxBytes) {
    throw new Error('附件体积超出 20MB 上限');
  }
  let contentType;
  if (typeof headers['content-type'] === 'string' && headers['content-type'].trim().length > 0) {
    contentType = headers['content-type'].trim();
  }
  if (Buffer.isBuffer(resObj.data)) {
    if (resObj.data.byteLength > input.maxBytes) throw new Error('附件体积超出 20MB 上限');

    fs.writeFileSync(input.tempPath, resObj.data, { mode: 0o600, flag: 'wx' });
    return {
      totalBytes: resObj.data.byteLength,
      headBuf: resObj.data.subarray(0, MAGIC_HEADER_BYTES),
      contentType,
    };
  }
  if (typeof resObj.getReadableStream !== 'function') throw new Error('飞书资源响应缺少可读流接口');

  /** @typedef {() => AsyncIterable<Uint8Array> & { destroy?: () => void }} StreamFactory */
  const stream = (/** @type {StreamFactory} */ (resObj.getReadableStream)).call(resObj);
  const headBytes = /** @type {Buffer[]} */ ([]);
  let headLen = 0;
  let totalBytes = 0;
  let completed = false;
  const fileHandle = await fs.promises.open(input.tempPath, 'wx', 0o600);
  try {
    for await (const rawChunk of stream) {
      const bufChunk = Buffer.from(rawChunk);
      if (bufChunk.byteLength === 0) continue;
      totalBytes += bufChunk.byteLength;
      if (totalBytes > input.maxBytes) {
        if (typeof stream.destroy === 'function') stream.destroy();
        throw new Error('附件下载流超出 20MB 上限');
      }
      if (headLen < MAGIC_HEADER_BYTES) {
        const slice = bufChunk.subarray(0, MAGIC_HEADER_BYTES - headLen);
        headBytes.push(slice);
        headLen += slice.byteLength;
      }
      await fileHandle.write(bufChunk, 0, bufChunk.byteLength);
    }
    completed = true;
  } finally {
    await fileHandle.close();
    if (!completed) fs.rmSync(input.tempPath, { force: true });
  }
  return { totalBytes, headBuf: Buffer.concat(headBytes, headLen), contentType };
}

/**
 * 通过 im.v1.message.get 拉取 parent_id 被引用消息摘要（严格校验 chat_id 一致防跨群窥探）。
 * @param {{
 *   readonly client: import('@larksuiteoapi/node-sdk').Client | undefined,
 *   readonly parentId: string, readonly currentChatId: string,
 *   readonly botOpenId?: string, readonly botName?: string,
 * }} input 参数。
 */
export async function fetchQuotedParentSummary(input) {
  const cleanParentId = input.parentId.trim();
  const cleanChatId = input.currentChatId.trim();
  if (input.client === undefined || cleanParentId.length === 0 || cleanChatId.length === 0) return '';

  try {
    const res = await input.client.im.v1.message.get({
      path: { message_id: cleanParentId }, params: { user_id_type: 'open_id' },
    });
    const resData = recordUtils.toPlainObject(res.data);
    if (!Array.isArray(resData.items) || resData.items.length === 0) return '';

    const firstObj = recordUtils.toPlainObject(resData.items[0]);
    const parentChatId = readField({ obj: firstObj, key: 'chat_id' });
    if (parentChatId !== cleanChatId) {
      console.warn(`[ch_feishu] 拒绝拼入跨群引用消息 parent=${cleanParentId} chat=${cleanChatId}`);
      return '';
    }
    if (firstObj.deleted === true) return '【回复的消息：已撤回】';

    const parsed = parserMod.parseMessageContent({
      messageType: readField({ obj: firstObj, key: 'msg_type' }) || 'text',
      content: readField({ obj: firstObj.body, key: 'content' }),
      mentions: firstObj.mentions, botOpenId: input.botOpenId, botName: input.botName,
    });
    const clean = parsed.text.replaceAll('【', '[').replaceAll('】', ']').trim().slice(0, MAX_QUOTED_CHARS);
    if (clean.length === 0) return '';

    return `【回复的消息：${clean}】`;
  } catch { return ''; }
}

/**
 * 解析并流式下载入站消息附件与同群引用父消息，拼装相对路径文本（绝不暴露宿主机绝对路径）。
 * @param {{
 *   readonly client: import('@larksuiteoapi/node-sdk').Client | undefined, readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string, readonly parsed: import('./MessageParser.js').ParsedFeishuInbound,
 *   readonly botOpenId?: string, readonly botName?: string, readonly secrets?: readonly string[],
 * }} input 参数。
 */
export async function resolveInboundContent(input) {
  const quotePrefix = await fetchQuotedParentSummary({
    client: input.client, parentId: input.parsed.parentId, currentChatId: input.parsed.chatId,
    botOpenId: input.botOpenId, botName: input.botName,
  });
  const attachments = /** @type {Array<Record<string, unknown>>} */ ([]);
  const mediaNotes = /** @type {string[]} */ ([]);
  const safeBotId = input.botId.trim();
  const dt = new Date();
  const dateStr = `${String(dt.getFullYear())}${String(dt.getMonth() + 1).padStart(2, '0')}`
    + String(dt.getDate()).padStart(2, '0');
  if (input.parsed.mediaRefs.length > 0 && input.client !== undefined && !SAFE_BOT_ID_RE.test(safeBotId)) {
    mediaNotes.push('[附件保存跳过：无效的 botId]');
  }
  if (input.parsed.mediaRefs.length > 0 && input.client !== undefined && SAFE_BOT_ID_RE.test(safeBotId)) {
    const realDir = fs.realpathSync(input.bus.callFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir',
      args: [`bots/${safeBotId}/media/${dateStr}`], reason: '确保飞书入站媒体落盘目录存在',
    }));
    const msgPrefix = sanitizeSegment({ rawText: input.parsed.messageId, fallback: 'msg', maxLen: 48 });
    for (let idx = 0; idx < input.parsed.mediaRefs.length; idx += 1) {
      const ref = input.parsed.mediaRefs[idx];
      const tempName = `.tmp_${msgPrefix}_${String(idx + 1)}_${recordUtils.generateId20()}.part`;
      const tempPath = path.resolve(realDir, tempName);
      if (path.dirname(tempPath) !== realDir) {
        mediaNotes.push('[附件保存跳过：路径越界]');
        continue;
      }
      try {
        const res = await input.client.im.v1.messageResource.get({
          path: { message_id: input.parsed.messageId, file_key: ref.fileKey }, params: { type: ref.resourceType },
        });
        const loaded = await streamBoundedResourceToTemp({ response: res, maxBytes: MAX_MEDIA_BYTES, tempPath });
        const mimeType = detectMimeType({
          buffer: loaded.headBuf, contentType: loaded.contentType, kind: ref.kind,
        });
        const fallbackName = `${ref.kind}_${String(idx + 1)}${MIME_TO_EXT.get(mimeType) || '.bin'}`;
        const safeName = sanitizeSegment({ rawText: ref.fileName || fallbackName, fallback: fallbackName, maxLen: 96 });
        let diskName = `${msgPrefix}_${safeName}`;
        if (fs.existsSync(path.resolve(realDir, diskName))) {
          diskName = `${msgPrefix}_${String(idx + 1)}_${safeName}`;
        }
        const finalPath = path.resolve(realDir, diskName);
        if (path.dirname(finalPath) !== realDir) {
          fs.rmSync(tempPath, { force: true });
          mediaNotes.push('[附件保存跳过：路径越界]');
          continue;
        }
        fs.renameSync(tempPath, finalPath);
        const relPath = `media/${dateStr}/${diskName}`;
        attachments.push({
          kind: ref.kind, fileKey: ref.fileKey, fileName: diskName, mimeType, sizeBytes: loaded.totalBytes, relPath,
        });
        mediaNotes.push(`[附件已保存: ${relPath}]`);
      } catch (err) {
        fs.rmSync(tempPath, { force: true });
        const msg = recordUtils.getErrorMessage(err);
        const safeErr = configMod.sanitizeSecretText({ text: msg, secrets: input.secrets });
        const promptSafeErr = safeErr.replaceAll(realDir, '').trim();
        console.warn(`[ch_feishu] 下载媒体附件失败 (${ref.kind}): ${safeErr}`);
        mediaNotes.push(`[附件下载失败(${ref.kind}): ${promptSafeErr}]`);
      }
    }
  }
  const parts = /** @type {string[]} */ ([]);
  if (quotePrefix.length > 0) parts.push(quotePrefix);
  if (input.parsed.text.length > 0) parts.push(input.parsed.text);
  parts.push(...mediaNotes);
  return { text: parts.join('\n').trim(), attachments };
}

/**
 * 按 Unicode 码点切分超长回复（默认 3500 字，优先换行断行）。
 * @param {{ readonly text: string, readonly maxChars?: number }} input 参数。
 */
export function splitReplyChunks(input) {
  const trimmed = input.text.trim();
  if (trimmed.length === 0) return [];

  let maxChars = DEFAULT_REPLY_CHUNK_CHARS;
  if (typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars >= 10) {
    maxChars = Math.floor(input.maxChars);
  }
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= maxChars) return [trimmed];

  const chunks = /** @type {string[]} */ ([]);
  let cursor = 0;
  while (cursor < codePoints.length) {
    const end = Math.min(codePoints.length, cursor + maxChars);
    let splitAt = end;
    if (end < codePoints.length) {
      const sliceStr = codePoints.slice(cursor, end).join('');
      const nl = sliceStr.lastIndexOf('\n');
      if (nl >= Math.floor(sliceStr.length / 2)) splitAt = cursor + Array.from(sliceStr.slice(0, nl)).length + 1;
    }
    const piece = codePoints.slice(cursor, splitAt).join('').trim();
    if (piece.length > 0) chunks.push(piece);
    cursor = splitAt;
  }
  return chunks;
}

/**
 * 分片发送飞书纯文本（优先 im.v1.message.reply，失败回退 create）。
 * @param {{
 *   readonly client: import('@larksuiteoapi/node-sdk').Client,
 *   readonly chatId: string, readonly text: string, readonly replyToMessageId?: string,
 * }} input 参数。
 */
export async function sendReply(input) {
  const chunks = splitReplyChunks({ text: input.text });
  const messageIds = /** @type {string[]} */ ([]);
  const receiveIdType = resolveReceiveIdType({ chatId: input.chatId });
  let replyTarget = '';
  if (typeof input.replyToMessageId === 'string') replyTarget = input.replyToMessageId.trim();
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const contentJson = JSON.stringify({ text: chunks[idx] });
    let sentMsgId = '';
    if (idx === 0 && replyTarget.length > 0) {
      try {
        const r = await input.client.im.v1.message.reply({
          path: { message_id: replyTarget }, data: { msg_type: 'text', content: contentJson },
        });
        if (r.code === undefined || r.code === 0) sentMsgId = readField({ obj: r.data, key: 'message_id' }) || 'ok';
      } catch { sentMsgId = ''; }
    }
    if (sentMsgId.length === 0) {
      const c = await input.client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: { receive_id: input.chatId, msg_type: 'text', content: contentJson },
      });
      if (typeof c.code === 'number' && c.code !== 0) throw new Error(`飞书发送失败: code=${String(c.code)}`);
      sentMsgId = readField({ obj: c.data, key: 'message_id' });
    }
    if (sentMsgId.length > 0 && sentMsgId !== 'ok') messageIds.push(sentMsgId);
  }
  return { chunks, messageIds };
}

/**
 * 上传并回传 bots/<botId>/ 下相对路径图片或文件（防路径穿越）。
 * @param {{ readonly client: import('@larksuiteoapi/node-sdk').Client, readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string, readonly chatId: string, readonly relPath: string }} input 参数。
 */
export async function sendLocalMedia(input) {
  if (!SAFE_BOT_ID_RE.test(input.botId.trim())) throw new Error('无效的机器人 ID');

  const cleanRel = input.relPath.trim();
  if (cleanRel.length === 0 || path.isAbsolute(cleanRel) || cleanRel.includes('..')) throw new Error('非法相对路径');

  const botDirReal = fs.realpathSync(input.bus.callFn({
    from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir',
    args: [`bots/${input.botId.trim()}`], reason: '校验出站媒体目录',
  }));
  const targetReal = fs.realpathSync(path.resolve(botDirReal, cleanRel));
  if (!targetReal.startsWith(`${botDirReal}${path.sep}`)) throw new Error('媒体文件路径越界');

  const buf = fs.readFileSync(targetReal);
  if (buf.byteLength === 0 || buf.byteLength > MAX_MEDIA_BYTES) throw new Error('媒体文件大小超出合法范围');

  const ext = path.extname(targetReal).toLowerCase();
  const receiveIdType = resolveReceiveIdType({ chatId: input.chatId });
  let msgType = /** @type {'image' | 'file'} */ ('file');
  let content = '';
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif') {
    const imgRes = await input.client.im.v1.image.create({ data: { image_type: 'message', image: buf } });
    msgType = 'image';
    content = JSON.stringify({ image_key: readField({ obj: imgRes, key: 'image_key' }) });
  }
  if (msgType === 'file') {
    const rawType = EXT_TO_UPLOAD_TYPE.get(ext) || 'stream';
    const fileType = /** @type {'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream'} */ (rawType);
    const fileRes = await input.client.im.v1.file.create({
      data: { file_type: fileType, file_name: path.basename(targetReal), file: buf },
    });
    content = JSON.stringify({ file_key: readField({ obj: fileRes, key: 'file_key' }) });
  }
  const msgRes = await input.client.im.v1.message.create({
    params: { receive_id_type: receiveIdType }, data: { receive_id: input.chatId, msg_type: msgType, content },
  });
  return { messageId: readField({ obj: msgRes.data, key: 'message_id' }), msgType };
}
