// @ts-check
/**
 * 飞书入站事件与全类型消息正文解析工具（归属 ch_feishu 插件目录）：
 * 支持 text / post / image / file / audio / media / sticker / merge_forward 解析，
 * 过滤机器人自回环、群聊未 @ 机器人消息与 @ 占位符，执行 fail-closed 白名单并按聊型隔离 scopeKey。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

const MAX_POST_MEDIA_REFS = 16;
const AT_TAG_RE = /<at\b[^>]*user_id=["']([^"']*)["'][^>]*>([\s\S]*?)<\/at>/giu;
const SELF_CLOSING_AT_TAG_RE = /<at\b[^>]*\/>/giu;

/**
 * 飞书媒体引用描述符与入站事件解析结果类型。
 * @typedef {{
 *   readonly kind: 'image' | 'file' | 'audio' | 'media', readonly fileKey: string,
 *   readonly resourceType: 'image' | 'file', readonly fileName: string,
 *   readonly durationMs?: number, readonly token: string,
 * }} FeishuMediaDescriptor
 * @typedef {{
 *   readonly accepted: boolean, readonly reason: string, readonly messageId: string,
 *   readonly chatId: string, readonly chatType: string, readonly senderOpenId: string,
 *   readonly messageType: string, readonly parentId: string, readonly isOwner: boolean,
 *   readonly scopeKey: string, readonly mergeKey: string, readonly text: string,
 *   readonly mediaRefs: readonly FeishuMediaDescriptor[],
 * }} ParsedFeishuInbound
 */

/**
 * 定位 post 富文本对象内部的多语言正文容器。
 * @param {{ readonly record: Record<string, unknown> }} input 原始 post JSON 记录。
 * @returns {Record<string, unknown>} 归一化后的正文对象。
 */
function locatePostBody(input) {
  let rootObj = input.record;
  if (!Array.isArray(rootObj.content) && !Array.isArray(rootObj.files) && recordUtils.isPlainObject(rootObj.post)) {
    rootObj = rootObj.post;
  }
  let bodyObj = rootObj;
  if (!Array.isArray(bodyObj.content) && !Array.isArray(bodyObj.files)) {
    const hit = [rootObj.zh_cn, rootObj.en_us, ...Object.values(rootObj)].find((v) => {
      return recordUtils.isPlainObject(v)
        && (Array.isArray(v.content) || Array.isArray(v.files) || typeof v.title === 'string');
    });
    if (recordUtils.isPlainObject(hit)) bodyObj = hit;
  }
  return bodyObj;
}

/**
 * 剥离 <at user_id="...">...</at> 占位符与 @ 提及。
 * @param {{
 *   readonly text: string, readonly mentions: unknown, readonly botOpenId: string, readonly botName: string,
 * }} input 参数。
 * @returns {string} 清理后的文本。
 */
function stripAllMentions(input) {
  let cleaned = input.text;
  if (Array.isArray(input.mentions) && input.mentions.length > 0) {
    const sorted = input.mentions
      .filter((item) => recordUtils.isPlainObject(item))
      .sort(
        (l, r) => recordUtils.readNonEmptyText({ value: r.key }).length
          - recordUtils.readNonEmptyText({ value: l.key }).length,
      );
    for (const m of sorted) {
      const key = recordUtils.readNonEmptyText({ value: m.key });
      if (key.length === 0) continue;
      const name = recordUtils.readNonEmptyText({ value: m.name });
      const openId = recordUtils.readNonEmptyText({ value: recordUtils.toPlainObject(m.id).open_id });
      const hitsBot = (input.botOpenId.length > 0 && openId === input.botOpenId)
        || (input.botName.length > 0 && name.toLowerCase() === input.botName.toLowerCase());
      if (hitsBot) {
        cleaned = cleaned.replaceAll(key, '');
        if (name.length > 0) cleaned = cleaned.replaceAll(`@${name}`, '');
        continue;
      }
      if (key.startsWith('@_user_') && name.length > 0) cleaned = cleaned.replaceAll(key, `@${name}`);
    }
  }
  if (input.botName.length > 0) cleaned = cleaned.replaceAll(`@${input.botName}`, '');
  cleaned = cleaned.replace(AT_TAG_RE, (_full, rawUid, rawInner) => {
    const uid = String(rawUid).trim();
    const noAt = String(rawInner).trim().replace(/^@+/u, '').trim();
    if (input.botOpenId.length > 0 && uid === input.botOpenId) return '';
    if (input.botName.length > 0 && noAt.toLowerCase() === input.botName.toLowerCase()) return '';
    if (input.botOpenId.length === 0) return '';
    if (noAt.length > 0) return `@${noAt}`;

    return '';
  });
  return cleaned.replace(SELF_CLOSING_AT_TAG_RE, '');
}

/**
 * 解析飞书 post 富文本段落与内嵌多图/附件。
 * @param {{ readonly record: Record<string, unknown>, readonly botOpenId: string, readonly botName: string }} input 参数。
 * @returns {{ readonly text: string, readonly mediaRefs: readonly FeishuMediaDescriptor[] }} 文本与媒体清单。
 */
function extractPostBody(input) {
  const bodyObj = locatePostBody({ record: input.record });
  /**
   * 富文本中解析提取到的飞书媒体引用描述符数组。
   * @type {FeishuMediaDescriptor[]}
   */
  const mediaRefs = [];
  /**
   * 逐段解析并拼装后的纯文本行数组。
   * @type {string[]}
   */
  const lines = [];
  const title = recordUtils.readNonEmptyText({ value: bodyObj.title });
  if (title.length > 0) lines.push(title);
  if (Array.isArray(bodyObj.content)) {
    for (const para of bodyObj.content) {
      if (!Array.isArray(para)) continue;
      /**
       * 单段落内按行内元素顺序累加的文本片段列表。
       * @type {string[]}
       */
      const chunks = [];
      for (const el of para) {
        if (!recordUtils.isPlainObject(el)) continue;
        const tag = recordUtils.readNonEmptyText({ value: el.tag });
        if (tag === 'img' || (tag === 'media' && recordUtils.readNonEmptyText({ value: el.file_key }).length === 0)) {
          const imgKey = recordUtils.readNonEmptyText({ value: el.image_key });
          if (imgKey.length > 0 && mediaRefs.length < MAX_POST_MEDIA_REFS) {
            mediaRefs.push({ kind: 'image', fileKey: imgKey, resourceType: 'image', fileName: '', token: '[图片]' });
          }
          chunks.push('[图片]');
          continue;
        }
        if (tag === 'media') {
          const fKey = recordUtils.readNonEmptyText({ value: el.file_key });
          const fName = recordUtils.readNonEmptyText({ value: el.file_name });
          if (mediaRefs.length < MAX_POST_MEDIA_REFS) {
            mediaRefs.push({ kind: 'media', fileKey: fKey, resourceType: 'file', fileName: fName, token: '[视频]' });
          }
          chunks.push('[视频]');
          continue;
        }
        if (tag === 'at') {
          const uid = recordUtils.readNonEmptyText({ value: el.user_id });
          const uname = recordUtils.readNonEmptyText({ value: el.user_name });
          if (input.botOpenId.length > 0 && uid === input.botOpenId) continue;
          if (input.botName.length > 0 && uname.toLowerCase() === input.botName.toLowerCase()) continue;
          if (uname.length > 0) chunks.push(`@${uname.replace(/^@+/u, '')}`);
          continue;
        }
        const piece = recordUtils.readNonEmptyText({ value: el.text })
          || recordUtils.readNonEmptyText({ value: el.href });
        if (piece.length > 0) chunks.push(piece);
      }
      if (chunks.join('').trim().length > 0) lines.push(chunks.join('').trim());
    }
  }
  if (Array.isArray(bodyObj.files)) {
    for (const rawFile of bodyObj.files) {
      if (!recordUtils.isPlainObject(rawFile) || rawFile.is_folder === true) continue;
      const fileKey = recordUtils.readNonEmptyText({ value: rawFile.file_key });
      if (fileKey.length === 0) continue;
      const fileName = recordUtils.readNonEmptyText({ value: rawFile.file_name });
      if (mediaRefs.length < MAX_POST_MEDIA_REFS) {
        mediaRefs.push({ kind: 'file', fileKey, resourceType: 'file', fileName, token: '[文件]' });
      }
      if (fileName.length > 0) {
        lines.push(`[文件] ${fileName}`);
        continue;
      }
      lines.push('[文件]');
    }
  }
  return { text: lines.join('\n'), mediaRefs };
}

/**
 * 判定群聊消息是否真实 @ 了当前机器人 open_id（核验 mentions、text <at> 标签与 post at 元素）。
 * @param {{
 *   readonly msgObj: Record<string, unknown>, readonly messageType: string,
 *   readonly content: string, readonly botOpenId: string,
 * }} input 参数。
 * @returns {boolean} 命中机器人 @ 提及返回 true。
 */
function hasBotMention(input) {
  if (Array.isArray(input.msgObj.mentions)) {
    for (const item of input.msgObj.mentions) {
      if (!recordUtils.isPlainObject(item)) continue;
      const openId = recordUtils.readNonEmptyText({ value: recordUtils.toPlainObject(item.id).open_id });
      if (openId === input.botOpenId) return true;
    }
  }
  if (input.content.length === 0) return false;

  /**
   * 尝试反序列化后的消息 JSON 内容对象。
   * @type {unknown}
   */
  let parsedJson;
  let rawText = input.content;
  try {
    parsedJson = JSON.parse(input.content);
  } catch {
    if (input.messageType !== 'text') return false;

    for (const match of rawText.matchAll(AT_TAG_RE)) {
      if (String(match[1]).trim() === input.botOpenId) return true;
    }
    return false;
  }
  const rec = recordUtils.toPlainObject(parsedJson);
  if (input.messageType === 'text') {
    rawText = recordUtils.readNonEmptyText({ value: rec.text });
    for (const match of rawText.matchAll(AT_TAG_RE)) {
      if (String(match[1]).trim() === input.botOpenId) return true;
    }
    return false;
  }
  if (input.messageType === 'post') {
    const bodyObj = locatePostBody({ record: rec });
    if (!Array.isArray(bodyObj.content)) return false;

    for (const para of bodyObj.content) {
      if (!Array.isArray(para)) continue;
      for (const el of para) {
        if (!recordUtils.isPlainObject(el)) continue;
        if (
          recordUtils.readNonEmptyText({ value: el.tag }) === 'at'
          && recordUtils.readNonEmptyText({ value: el.user_id }) === input.botOpenId
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 解析消息内容 JSON（text / post / image / file / audio / media / sticker / merge_forward）。
 * 调用方：由本文件 parseInboundEvent、ch_feishu/Media.js（fetchQuotedParentSummary）与离线探针调用。
 * @param {{
 *   readonly messageType: string, readonly content: string,
 *   readonly mentions?: unknown, readonly botOpenId?: string, readonly botName?: string,
 * }} input 消息类型、原始内容 JSON 与提及列表参数。
 * @returns {{ readonly text: string, readonly mediaRefs: readonly FeishuMediaDescriptor[] }} 解析文本与附件描述。
 */
export function parseMessageContent(input) {
  const msgType = input.messageType.trim().toLowerCase();
  const botOpenId = recordUtils.readNonEmptyText({ value: input.botOpenId });
  const botName = recordUtils.readNonEmptyText({ value: input.botName });
  if (msgType === 'merge_forward') return { text: '[合并转发消息]', mediaRefs: [] };
  if (msgType === 'sticker') return { text: '[表情包]', mediaRefs: [] };
  if (input.content.trim().length === 0) return { text: '', mediaRefs: [] };

  /**
   * 尝试反序列化后的消息体 JSON 对象。
   * @type {unknown}
   */
  let parsedJson;
  try {
    parsedJson = JSON.parse(input.content);
  } catch {
    if (msgType !== 'text') return { text: '', mediaRefs: [] };

    const rawClean = stripAllMentions({ text: input.content, mentions: input.mentions, botOpenId, botName });
    return { text: rawClean.replace(/[ \t]+\n/gu, '\n').trim(), mediaRefs: [] };
  }
  const rec = recordUtils.toPlainObject(parsedJson);
  if (msgType === 'image') {
    const imgKey = recordUtils.readNonEmptyText({ value: rec.image_key });
    /**
     * 提取出的图片媒体引用描述列表。
     * @type {FeishuMediaDescriptor[]}
     */
    const refs = [];
    if (imgKey.length > 0) {
      refs.push({ kind: 'image', fileKey: imgKey, resourceType: 'image', fileName: '', token: '[图片]' });
    }
    return { text: '[图片]', mediaRefs: refs };
  }
  if (msgType === 'file' || msgType === 'audio' || msgType === 'media') {
    const fileKey = recordUtils.readNonEmptyText({ value: rec.file_key });
    const fileName = recordUtils.readNonEmptyText({ value: rec.file_name });
    let durationMs;
    if (typeof rec.duration === 'number' && Number.isFinite(rec.duration) && rec.duration > 0) {
      durationMs = Math.floor(rec.duration);
    }
    let token = '[视频]';
    if (msgType === 'file') token = '[文件]';
    if (msgType === 'audio') token = '[语音]';
    /**
     * 提取出的文件或音视频媒体引用描述列表。
     * @type {FeishuMediaDescriptor[]}
     */
    const refs = [];
    if (fileKey.length > 0) refs.push({ kind: msgType, fileKey, resourceType: 'file', fileName, durationMs, token });
    if (msgType === 'file' && fileName.length > 0) return { text: `[文件] ${fileName}`, mediaRefs: refs };
    return { text: token, mediaRefs: refs };
  }
  let bodyText = '';
  /**
   * 富文本 post 段落提取出的媒体引用描述列表。
   * @type {readonly FeishuMediaDescriptor[]}
   */
  let mediaRefs = [];
  if (msgType === 'text') bodyText = recordUtils.readNonEmptyText({ value: rec.text });
  if (msgType === 'post') {
    const postRes = extractPostBody({ record: rec, botOpenId, botName });
    bodyText = postRes.text;
    mediaRefs = postRes.mediaRefs;
  }
  const cleanText = stripAllMentions({ text: bodyText, mentions: input.mentions, botOpenId, botName });
  return { text: cleanText.replace(/[ \t]+\n/gu, '\n').trim(), mediaRefs };
}

/**
 * 解析 im.message.receive_v1 入站事件：校验自回环、群聊 @ 机器人与白名单并严格隔离群聊 scopeKey。
 * 调用方：由 ch_feishu/Index.js（handleInboundEvent）与离线安全探针调用。
 * @param {{
 *   readonly event: unknown, readonly appConfig: import('./Config.js').FeishuAppConfig,
 *   readonly ownerOpenIds: readonly string[], readonly botOpenId?: string, readonly botName?: string,
 * }} input 原始飞书事件、应用配置与白名单参数。
 * @returns {ParsedFeishuInbound} 完整解析与鉴权结果。
 */
export function parseInboundEvent(input) {
  const eventObj = recordUtils.toPlainObject(input.event);
  const senderObj = recordUtils.toPlainObject(eventObj.sender);
  const msgObj = recordUtils.toPlainObject(eventObj.message);
  const messageId = recordUtils.readNonEmptyText({ value: msgObj.message_id });
  const chatId = recordUtils.readNonEmptyText({ value: msgObj.chat_id });
  const chatType = recordUtils.readNonEmptyText({ value: msgObj.chat_type }).toLowerCase();
  const senderType = recordUtils.readNonEmptyText({ value: senderObj.sender_type }).toLowerCase();
  const senderOpenId = recordUtils.readNonEmptyText({ value: recordUtils.toPlainObject(senderObj.sender_id).open_id });
  const messageType = recordUtils.readNonEmptyText({ value: msgObj.message_type }).toLowerCase();
  const parentId = recordUtils.readNonEmptyText({ value: msgObj.parent_id });
  const botOpenId = recordUtils.readNonEmptyText({ value: input.botOpenId });
  const contentStr = recordUtils.readNonEmptyText({ value: msgObj.content });
  /**
   * 兜底拒绝返回值中空媒体列表占位。
   * @type {readonly FeishuMediaDescriptor[]}
   */
  const emptyMediaRefs = [];
  const base = {
    accepted: false, messageId, chatId, chatType, senderOpenId, messageType, parentId, isOwner: false,
    scopeKey: '', mergeKey: '', text: '', mediaRefs: emptyMediaRefs,
  };
  if (messageId.length === 0 || chatId.length === 0) return { ...base, reason: 'invalid_event' };
  if (senderType === 'app' || senderType === 'bot') return { ...base, reason: 'self_or_bot' };
  if (botOpenId.length > 0 && senderOpenId === botOpenId) return { ...base, reason: 'self_or_bot' };
  if (chatType === 'group' && botOpenId.length > 0
    && !hasBotMention({ msgObj, messageType, content: contentStr, botOpenId })) {
    return { ...base, reason: 'not_mentioned' };
  }
  const isOwner = senderOpenId.length > 0 && input.ownerOpenIds.includes(senderOpenId);
  const allowed = input.appConfig.allowedOpenIds;
  const allowAllUsers = input.appConfig.allowAllUsers === true;
  const isListedUser = senderOpenId.length > 0 && allowed.includes(senderOpenId);
  if (!isOwner && !allowAllUsers && !isListedUser) return { ...base, reason: 'not_allowed' };

  let scopeKey = `feishu:${chatId}:${senderOpenId}`;
  if (chatType !== 'p2p') scopeKey = `feishu:group:${chatId}`;
  if (chatType === 'p2p' && isOwner) scopeKey = '';
  const parsedBody = parseMessageContent({
    messageType, content: contentStr, mentions: msgObj.mentions,
    botOpenId, botName: recordUtils.readNonEmptyText({ value: input.botName }),
  });
  return {
    accepted: true, reason: 'ok', messageId, chatId, chatType, senderOpenId, messageType, parentId, isOwner,
    scopeKey, mergeKey: `feishu:${input.appConfig.appId}:${chatId}:${senderOpenId}`,
    text: parsedBody.text, mediaRefs: parsedBody.mediaRefs,
  };
}
