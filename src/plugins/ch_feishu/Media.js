// @ts-check
/**
 * 飞书媒体附件下载、引用父消息拉取与 3500 字出站分片回复辅助工具（归属 ch_feishu 插件）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as feishuConfig from './Config.js';
import * as messageParser from './MessageParser.js';

/** 单条飞书媒体附件允许下载的最大字节数（20MB）。 */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
/** 单条飞书回复分片允许的最大字符数。 */
export const DEFAULT_REPLY_CHUNK_CHARS = 3500;
const MAX_QUOTED_CHARS = 500;
const MIME_TO_EXT = new Map([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['application/pdf', '.pdf'], ['audio/wav', '.wav'], ['audio/opus', '.opus'], ['audio/ogg', '.ogg'],
  ['video/mp4', '.mp4'], ['text/plain', '.txt'],
]);

/**
 * 净化单段文件名（移除危险斜杠与控制字符）。
 * @param {{ readonly rawText: string, readonly fallback: string, readonly maxLen: number }} input 原始段名、兜底串与最大长度。
 * @returns {string} 净化后的安全文件段名。
 */
function sanitizeSegment(input) {
  const tail = input.rawText.trim().split(/[\\/]+/u).pop();
  let base = input.fallback;
  if (typeof tail === 'string' && tail.trim().length > 0) base = tail.trim();
  const clean = base.replace(/\.\./gu, '_').replace(/[<>:"/\\|?*\r\n\t\0]/gu, '_').trim().slice(0, input.maxLen);
  if (clean.length === 0) return input.fallback;

  return clean;
}

/**
 * 流式读取有界二进制资源到临时文件。
 * @param {{ readonly response: unknown, readonly maxBytes: number, readonly tempPath: string }} input 响应对象、上限与路径。
 * @returns {Promise<{ readonly totalBytes: number, readonly contentType: string }>} 实际字节数与 MIME 类型。
 */
async function streamResourceToTemp(input) {
  const resObj = recordUtils.toPlainObject(input.response);                      // 飞书 SDK 资源响应对象
  const headers = recordUtils.toPlainObject(resObj.headers);                     // HTTP 响应头映射
  let contentType = '';                                                          // 响应声明的 MIME 类型
  if (typeof headers['content-type'] === 'string') contentType = headers['content-type'].split(';')[0].trim();
  const rawLen = headers['content-length'];
  if (typeof rawLen === 'string' && /^\d+$/u.test(rawLen.trim()) && Number(rawLen.trim()) > input.maxBytes) {
    throw new Error('附件体积超出 20MB 上限');
  }
  if (Buffer.isBuffer(resObj.data)) {
    if (resObj.data.byteLength > input.maxBytes) throw new Error('附件体积超出 20MB 上限');
    fs.writeFileSync(input.tempPath, resObj.data, { mode: 0o600, flag: 'wx' });
    return { totalBytes: resObj.data.byteLength, contentType };
  }
  if (typeof resObj.getReadableStream !== 'function') throw new Error('飞书资源响应缺少可读流接口');
  /**
   * 飞书资源可读流工厂函数类型定义。
   * @typedef {() => AsyncIterable<Uint8Array> & { destroy?: () => void }} StreamFactory
   */
  const stream = (/** 飞书资源流获取方法 @type {StreamFactory} */ (resObj.getReadableStream)).call(resObj);
  let totalBytes = 0;                                                            // 累计接收字节数
  let completed = false;                                                         // 是否完整落盘成功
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
      await fileHandle.write(bufChunk, 0, bufChunk.byteLength);
    }
    completed = true;
  } finally {
    await fileHandle.close();
    if (!completed) fs.rmSync(input.tempPath, { force: true });
  }
  return { totalBytes, contentType };
}

/**
 * 拉取引用父消息摘要文本。
 * 调用方：由本文件 resolveInboundContent 与离线安全探针 CheckFeishuProbes.js 调用。
 * @param {{
 *   readonly client: import('@larksuiteoapi/node-sdk').Client | undefined,
 *   readonly parentId: string, readonly botOpenId?: string, readonly botName?: string,
 * }} input 客户端、父消息编号与机器人标识参数。
 * @returns {Promise<string>} 引用摘要前缀（无引用或拉取失败返回空串）。
 */
export async function fetchQuotedParentSummary(input) {
  const cleanParentId = input.parentId.trim();                                   // 被引用父消息 ID
  if (input.client === undefined || cleanParentId.length === 0) return '';

  try {
    const res = await input.client.im.v1.message.get({
      path: { message_id: cleanParentId }, params: { user_id_type: 'open_id' },
    });
    const resData = recordUtils.toPlainObject(res.data);
    if (!Array.isArray(resData.items) || resData.items.length === 0) return '';
    const firstObj = recordUtils.toPlainObject(resData.items[0]);
    if (firstObj.deleted === true) return '【回复的消息：已撤回】';
    const parsed = messageParser.parseMessageContent({
      messageType: recordUtils.readTextWithFallback({ record: firstObj, keys: ['msg_type'], fallback: 'text' }),
      content: recordUtils.readStringField({ record: recordUtils.toPlainObject(firstObj.body), keys: ['content'] }),
      mentions: firstObj.mentions, botOpenId: input.botOpenId, botName: input.botName,
    });
    const clean = parsed.text.replaceAll('【', '[').replaceAll('】', ']').trim().slice(0, MAX_QUOTED_CHARS);
    if (clean.length === 0) return '';

    return `【回复的消息：${clean}】`;
  } catch {
    return '';
  }
}

/**
 * 解析并下载入站消息附件与引用父消息，拼装相对路径文本（绝不暴露宿主机绝对路径）。
 * 调用方：由 ch_feishu/Index.js（handleInboundEvent）与离线安全探针调用。
 * @param {{
 *   readonly client: import('@larksuiteoapi/node-sdk').Client | undefined,
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly parsed: import('./MessageParser.js').ParsedFeishuInbound,
 *   readonly botOpenId?: string,
 *   readonly botName?: string,
 *   readonly personTag?: string,
 *   readonly secrets?: readonly string[],
 * }} input 飞书客户端、总线、机器人与入站消息解析快照。
 * @returns {Promise<{ readonly text: string, readonly attachments: Array<Record<string, unknown>> }>} 正文与附件清单。
 */
export async function resolveInboundContent(input) {

  //==========================================================
  //  1. 拉取引用父消息摘要
  //==========================================================
  const quotePrefix = await fetchQuotedParentSummary({
    client: input.client, parentId: input.parsed.parentId,
    botOpenId: input.botOpenId, botName: input.botName,
  });
  /**
   * 成功落盘的附件元数据列表。
   * @type {Array<Record<string, unknown>>}
   */
  const attachments = [];
  /**
   * 正文末尾拼入的附件说明列表。
   * @type {string[]}
   */
  const mediaNotes = [];
  const safeBotId = sanitizeSegment({ rawText: input.botId, fallback: 'default', maxLen: 64 });
  const safePerson = sanitizeSegment({ rawText: input.personTag || (input.parsed.isOwner ? 'master' : 'friend_guest'), fallback: 'master', maxLen: 64 });
  const dayDirStr = tracer.FormatDateStamp({ separator: '-' });                // 当天自然日目录名 YYYY-MM-DD
  const channelDirName = `ch_feishu_${safeBotId}_${safePerson}`;

  //==========================================================
  //  2. 下载附件到 channels/ch_feishu_<名>_<人头>/YYYY-MM-DD/attachments/
  //==========================================================
  if (input.parsed.mediaRefs.length > 0 && input.client !== undefined) {
    const mediaDir = input.bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir',
      args: [`channels/${channelDirName}/${dayDirStr}/attachments`], reason: '确保飞书入站媒体落盘目录存在',
    });
    const msgPrefix = sanitizeSegment({ rawText: input.parsed.messageId, fallback: 'msg', maxLen: 48 });
    for (let idx = 0; idx < input.parsed.mediaRefs.length; idx += 1) {
      const ref = input.parsed.mediaRefs[idx];
      const tempPath = path.resolve(mediaDir, `.tmp_${msgPrefix}_${String(idx + 1)}_${recordUtils.generateId20()}`);
      try {
        const res = await input.client.im.v1.messageResource.get({
          path: { message_id: input.parsed.messageId, file_key: ref.fileKey }, params: { type: ref.resourceType },
        });
        const loaded = await streamResourceToTemp({ response: res, maxBytes: MAX_MEDIA_BYTES, tempPath });
        const ext = MIME_TO_EXT.get(loaded.contentType.toLowerCase()) || '.bin';
        const fallbackName = `${ref.kind}_${String(idx + 1)}${ext}`;
        const safeName = sanitizeSegment({ rawText: ref.fileName || fallbackName, fallback: fallbackName, maxLen: 96 });
        const diskName = `${msgPrefix}_${safeName}`;
        fs.renameSync(tempPath, path.resolve(mediaDir, diskName));
        const relPath = `channels/${channelDirName}/${dayDirStr}/attachments/${diskName}`;
        attachments.push({
          kind: ref.kind, fileKey: ref.fileKey, fileName: diskName,
          mimeType: loaded.contentType || 'application/octet-stream', sizeBytes: loaded.totalBytes, relPath,
        });
        mediaNotes.push(`[附件已保存: ${relPath}]`);
      } catch (err) {
        fs.rmSync(tempPath, { force: true });
        const rawErr = recordUtils.getErrorMessage(err);
        const safeErr = feishuConfig.sanitizeSecretText({ text: rawErr, secrets: input.secrets });
        mediaNotes.push(`[附件下载失败(${ref.kind}): ${safeErr.replaceAll(mediaDir, '').trim()}]`);
      }
    }
  }

  //==========================================================
  //  3. 合并引用、正文与媒体说明
  //==========================================================
  /**
   * 待按换行拼接的最终入站文本片段数组。
   * @type {string[]}
   */
  const parts = [];
  if (quotePrefix.length > 0) parts.push(quotePrefix);
  if (input.parsed.text.length > 0) parts.push(input.parsed.text);
  parts.push(...mediaNotes);
  return { text: parts.join('\n').trim(), attachments };
}

/**
 * 按 Unicode 码点切分超长回复（默认 3500 字）。
 * 调用方：由本文件 sendReply 与离线消息分片探针调用。
 * @param {{ readonly text: string, readonly maxChars?: number }} input 回复正文与单片最大字符数。
 * @returns {string[]} 切分后的非空分片数组。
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

  /**
   * 切分后的安全长度文本分片列表。
   * @type {string[]}
   */
  const chunks = [];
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
 * 分片发送飞书纯文本（首片优先 reply，失败回退 create）。
 * 调用方：由 ch_feishu/Index.js（sendText 与 handleInboundEvent 回复投递）调用。
 * @param {{
 *   readonly client: import('@larksuiteoapi/node-sdk').Client,
 *   readonly chatId: string,
 *   readonly text: string,
 *   readonly replyToMessageId?: string,
 * }} input 飞书客户端、目标聊天 ID、回复正文与可选引用消息 ID。
 * @returns {Promise<{ readonly chunks: string[], readonly messageIds: string[] }>} 实际发送分片与消息 ID。
 */
export async function sendReply(input) {
  const chunks = splitReplyChunks({ text: input.text });                         // 切分后的安全长度文本分片
  /**
   * 成功发出的飞书消息 ID 数组。
   * @type {string[]}
   */
  const messageIds = [];
  /**
   * 目标接收标识类型（群聊/会话为 chat_id，单聊直发为 open_id）。
   * @type {'chat_id' | 'open_id'}
   */
  let receiveIdType = 'chat_id';
  if (input.chatId.startsWith('ou_')) receiveIdType = 'open_id';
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
        if (r.code === undefined || r.code === 0) {
          sentMsgId = recordUtils.readTextWithFallback({
            record: recordUtils.toPlainObject(r.data),
            keys: ['message_id'],
            fallback: 'ok',
          });
        }
      } catch {
        sentMsgId = '';
      }
    }
    if (sentMsgId.length === 0) {
      const c = await input.client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: { receive_id: input.chatId, msg_type: 'text', content: contentJson },
      });
      if (typeof c.code === 'number' && c.code !== 0) throw new Error(`飞书发送失败: code=${String(c.code)}`);
      sentMsgId = recordUtils.readStringField({ record: recordUtils.toPlainObject(c.data), keys: ['message_id'] });
    }
    if (sentMsgId.length > 0 && sentMsgId !== 'ok') messageIds.push(sentMsgId);
  }
  return { chunks, messageIds };
}
