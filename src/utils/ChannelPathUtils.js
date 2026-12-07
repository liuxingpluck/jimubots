// @ts-check
/**
 * 积木 AI 全渠道目录与按人头归属纯解析工具（归属 src/utils 公共层，零跨插件耦合）：
 * 1. 核心职责：将配置/发送者解析为统一的人头标识（master 或 friend_<人名>），
 *    并统一映射平铺的 channels/ 一级子目录名（ch_feishu_* / ch_bot_* / sc_* / ws_*）；
 * 2. 安全边界：所有目录段均经严格白名单与防穿越校验，绝不放行 `..` 或路径分隔符。
 */
import * as recordUtils from './RecordUtils.js';

/** 目录段安全白名单：只允许 Unicode 字母、数字、下划线与连字符，长度 1~64。 */
export const SAFE_CHANNEL_SEGMENT_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/** 常见好友英文代号到中文展示名映射表。 */
const FRIEND_ALIAS_MAP = new Map([
  ['chenguangliang', '陈广亮'],
  ['lizi', '黎子'],
  ['lizigroup', '黎子群'],
  ['zhangmengmeng', '张萌萌'],
]);

/**
 * 清洗任意名称为安全平铺目录段（含 .. 或路径分隔符直接返回空串）。
 * @param {unknown} raw 原始名称。
 * @returns {string} 安全目录段或空串。
 */
export function sanitizeChannelSegment(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.length === 0 || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return '';
  }
  const clean = trimmed.replace(/\s+/gu, '_');
  return SAFE_CHANNEL_SEGMENT_RE.test(clean) ? clean : '';
}

/**
 * 解析发送者对应的按人头归档标签（master 或 friend_<人名>）。
 * @param {{
 *   readonly config?: import('../types/Types.ts').ConfigSnapshot,
 *   readonly sender?: string,
 *   readonly chatId?: string,
 *   readonly isOwner?: boolean,
 *   readonly personTag?: string,
 * }} input 配置快照与发送者信息。
 * @returns {string} 规范化人头标签（master 或 friend_<人名>）。
 */
export function resolvePersonTag(input) {
  if (typeof input.personTag === 'string' && SAFE_CHANNEL_SEGMENT_RE.test(input.personTag.trim())) {
    return input.personTag.trim();
  }
  if (input.isOwner === true) return 'master';

  const sender = typeof input.sender === 'string' ? input.sender.trim() : '';
  const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  if (sender.length === 0 || sender === 'user' || sender === 'assistant' || sender === 'toolResult') {
    return 'master';
  }

  const rawCfg = input.config && recordUtils.isPlainObject(input.config.raw) ? input.config.raw : {};
  const channelsObj = recordUtils.toPlainObject(rawCfg.channels);
  const feishuObj = recordUtils.toPlainObject(channelsObj.feishu);
  const owners = Array.isArray(feishuObj.owner_open_ids) ? feishuObj.owner_open_ids : [];
  if (owners.some((oid) => String(oid || '').trim() === sender)) {
    return 'master';
  }

  const relayObj = recordUtils.toPlainObject(rawCfg.relay);
  const p2pRules = Array.isArray(relayObj.sender_p2p_direct) ? relayObj.sender_p2p_direct : [];
  for (const rule of p2pRules) {
    const rObj = recordUtils.toPlainObject(rule);
    if (String(rObj.open_id || '').trim() === sender) {
      const stripped = String(rObj.name || rObj.helper || '').trim().replace(/^friend[_-]?/iu, '');
      const mapped = FRIEND_ALIAS_MAP.get(stripped.toLowerCase()) || stripped;
      const safeFriend = sanitizeChannelSegment(mapped);
      if (safeFriend.length > 0) return `friend_${safeFriend}`;
    }
  }
  const groupRules = Array.isArray(relayObj.group_direct) ? relayObj.group_direct : [];
  for (const rule of groupRules) {
    const rObj = recordUtils.toPlainObject(rule);
    if (chatId.length > 0 && String(rObj.chat_id || '').trim() === chatId) {
      const stripped = String(rObj.name || rObj.helper || '').trim().replace(/^friend[_-]?/iu, '');
      const mapped = FRIEND_ALIAS_MAP.get(stripped.toLowerCase()) || stripped;
      const safeFriend = sanitizeChannelSegment(mapped);
      if (safeFriend.length > 0) return `friend_${safeFriend}`;
    }
  }

  if (sender.startsWith('ou_') || sender.startsWith('oc_')) {
    const safeShort = sanitizeChannelSegment(sender.slice(0, 18));
    return safeShort.length > 0 ? `friend_${safeShort}` : 'friend_guest';
  }
  return 'master';
}

/**
 * 解析平铺的 channels 一级子目录名（ch_feishu_* / ch_bot_* / sc_* / ws_*）。
 * @param {{
 *   readonly botId: string,
 *   readonly channel?: string,
 *   readonly personTag?: string,
 *   readonly workspaceId?: string,
 *   readonly silent?: boolean,
 * }} input 归档路由上下文。
 * @returns {string} 安全一级目录名，botId 非法返回空串。
 */
export function resolveChannelDirName(input) {
  const safeBot = sanitizeChannelSegment(input.botId);
  if (safeBot.length === 0) return '';

  const ch = typeof input.channel === 'string' ? input.channel.trim().toLowerCase() : 'web';
  if (input.silent === true || ch === 'scheduler') {
    return `sc_${safeBot}`;
  }
  if (ch === 'workspace') {
    const safeWs = sanitizeChannelSegment(input.workspaceId || 'default') || 'default';
    return `ws_${safeWs}`;
  }
  const person = sanitizeChannelSegment(input.personTag || 'master') || 'master';
  if (ch === 'feishu') {
    return `ch_feishu_${safeBot}_${person}`;
  }
  return `ch_bot_${safeBot}_${person}`;
}
