// @ts-check
/**
 * 积木 AI 全渠道统一按天可读聊天记录归档（归属 session-store 插件目录）：
 * 全部聊天记录平铺归档至 <dataDir>/channels/<平铺目录>/YYYY-MM-DD/chat.md（定时与工作区按单场会话命名），
 * 与同日 attachments/ 平行存放，彻底取代旧版分散的 bots/<botId>/chats/ 目录。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as tracer from '../../trace/Tracer.ts';
import * as channelPathUtils from '../../utils/ChannelPathUtils.js';
import * as recordUtils from '../../utils/RecordUtils.js';

export const resolvePersonTag = channelPathUtils.resolvePersonTag;
export const resolveChannelDirName = channelPathUtils.resolveChannelDirName;

/** 单条工具结果写入归档的最大字符数。 */
const MAX_TOOL_TEXT_CHARS = 2000;

/** 消息角色对应的中文标题。 */
const ROLE_TITLES = { user: '用户', assistant: '助手', toolResult: '工具结果' };

/**
 * 格式化本地日期（YYYY-MM-DD）。
 * @param {{ readonly date: Date }} input 时间对象。
 * @returns {string} 本地 YYYY-MM-DD 日期字符串。
 */
function formatLocalDate(input) {
  return tracer.FormatDateStamp({ date: input.date, separator: '-' });
}

const sanitizeChannelSegment = channelPathUtils.sanitizeChannelSegment;

/**
 * 解析统一归档文件路径：平铺落在 <channelsRoot>/<dirName>/YYYY-MM-DD/<fileName>.md，严格拦截路径穿越。
 * 调用方：由本文件 BotChatArchive.archiveMessage 及 CheckP0Probes.js 调用。
 * @param {{
 *   readonly rootDir: string,
 *   readonly botId: string,
 *   readonly timestamp: number,
 *   readonly channel?: string,
 *   readonly personTag?: string,
 *   readonly workspaceId?: string,
 *   readonly sessionId?: string,
 *   readonly silent?: boolean,
 * }} input 根目录、机器人、时间与可选渠道/人头信息。
 * @returns {string} 归档文件绝对路径；非法或越界时返回空串。
 */
export function resolveArchivePath(input) {
  const dirName = resolveChannelDirName(input);
  if (dirName.length === 0) return '';

  const rootDir = path.resolve(input.rootDir);
  const dayText = formatLocalDate({ date: new Date(input.timestamp) });
  const ch = typeof input.channel === 'string' ? input.channel.trim().toLowerCase() : 'web';
  const safeSid = typeof input.sessionId === 'string' && recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)
    ? input.sessionId
    : '';
  let fileName = 'chat.md';
  if ((input.silent === true || ch === 'scheduler') && safeSid.length > 0) {
    fileName = `sc_${safeSid}.md`;
  } else if (ch === 'workspace' && safeSid.length > 0) {
    const safeBot = sanitizeChannelSegment(input.botId) || 'bot';
    fileName = `bot_${safeBot}_${safeSid}.md`;
  }

  const filePath = path.resolve(rootDir, dirName, dayText, fileName);
  if (!filePath.startsWith(`${rootDir}${path.sep}`)) return '';
  return filePath;
}

/**
 * 构造指向人类可读会话详细审计 Markdown 的安全相对链接（深度同为 3 层：channels/<dir>/<day>/file.md）。
 * @param {{ readonly botId?: string, readonly sessionId: string, readonly timestamp: number }} input 参数。
 * @returns {string} 相对归档文件的 `.md` 路径，不安全或缺失时返回空串。
 */
function buildReadableDocLink(input) {
  if (typeof input.botId !== 'string' || sanitizeChannelSegment(input.botId).length === 0) return '';
  if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return '';

  let dayText = formatLocalDate({ date: new Date(input.timestamp) });
  if (recordUtils.ID20_RE.test(input.sessionId)) {
    const sid = input.sessionId;
    dayText = `${sid.slice(0, 4)}-${sid.slice(4, 6)}-${sid.slice(6, 8)}`;
  }
  return `../../../logs/sessions/${dayText}/${input.botId}_${input.sessionId}.md`;
}

/**
 * 格式化归档段落：将消息排版为 Markdown 段落，并附带指向会话级详情审计文档的相对链接。
 * 调用方：由本文件 BotChatArchive.archiveMessage 及 CheckP0Probes.js 调用。
 * @param {{
 *   readonly botId?: string,
 *   readonly sessionId: string,
 *   readonly channel: string,
 *   readonly message: import('../../types/Types.ts').SessionMessage,
 * }} input 机器人（可选）、会话、渠道与消息。
 * @returns {string} Markdown 段落文本。
 */
export function formatArchiveBlock(input) {
  const message = input.message;
  const clock = tracer.FormatClockMs(new Date(message.timestamp)).slice(0, 8);
  /** @type {string[]} */
  const lines = [];
  if (message.role === 'toolResult') {
    const callId = message.toolCallId !== undefined ? message.toolCallId : '';
    const resultLabel = message.isError === true ? '失败' : '成功';
    lines.push(`### ${clock} · 工具结果 · ${callId} · ${resultLabel}`, '');
    lines.push('````text', message.text.slice(0, MAX_TOOL_TEXT_CHARS), '````', '');
    return lines.join('\n');
  }

  lines.push(`### ${clock} · ${ROLE_TITLES[message.role]} · ${input.channel} · 会话 ${input.sessionId}`);
  const detailLink = buildReadableDocLink({
    botId: input.botId,
    sessionId: input.sessionId,
    timestamp: message.timestamp,
  });
  if (detailLink.length > 0) {
    lines.push(`> 会话详细审计：[查看可读详情 (.md)](${detailLink})`);
  }
  lines.push('');
  if (message.text.trim().length > 0) lines.push(message.text.trim(), '');
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    for (const call of message.toolCalls) {
      lines.push(`- 调用工具 \`${call.name}\`（${call.id}）：\`${JSON.stringify(call.arguments)}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 全渠道按天聊天归档器：按目标文件维护 Promise 串行链，统一落盘至 <dataDir>/channels/。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.constructor 实例化及 CheckP0Probes.js 测试。
 */
export class BotChatArchive {
  /**
   * 构造统一聊天按天归档器。
   * @param {{ readonly rootDir: string }} deps 渠道归档根目录（<dataDir>/channels）。
   */
  constructor(deps) {
    this.rootDir = deps.rootDir;
    /** @type {Map<string, Promise<void>>} */
    this.writeTails = new Map();
    /** @type {Set<string>} */
    this.ensuredDirs = new Set();
    /** @type {Set<string>} */
    this.ensuredFiles = new Set();
    this.closed = false;
  }

  /**
   * 归档一条消息：按渠道与人头解析平铺路径并加入串行追加链。
   * 调用方：由 src/plugins/session-store/WriteHelper.js 调用。
   * @param {{
   *   readonly botId: string,
   *   readonly sessionId: string,
   *   readonly channel: string,
   *   readonly message: import('../../types/Types.ts').SessionMessage,
   *   readonly personTag?: string,
   *   readonly workspaceId?: string,
   *   readonly silent?: boolean,
   * }} input 归档入参。
   */
  archiveMessage(input) {
    if (this.closed) return;

    const filePath = resolveArchivePath({
      rootDir: this.rootDir,
      botId: input.botId,
      timestamp: input.message.timestamp,
      channel: input.channel,
      personTag: input.personTag,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      silent: input.silent,
    });
    if (filePath.length === 0) {
      console.error(`[session-store] 拒绝归档：目录标识不安全 ${JSON.stringify(input.botId)}`);
      return;
    }

    const text = formatArchiveBlock({
      botId: input.botId,
      sessionId: input.sessionId,
      channel: input.channel,
      message: input.message,
    });
    const label = resolveChannelDirName(input) || input.botId;
    this.appendInOrder({ filePath, label, text });
  }

  /** 等待当前全部在途写盘任务完成。 */
  async flush() {
    while (this.writeTails.size > 0) {
      await Promise.allSettled([...this.writeTails.values()]);
    }
  }

  /** 关闭归档器并等待在途写盘结束。 */
  async close() {
    this.closed = true;
    await this.flush();
  }

  /**
   * @private
   * @param {{ readonly filePath: string, readonly label: string, readonly text: string }} input
   */
  appendInOrder(input) {
    let prev = this.writeTails.get(input.filePath);
    if (prev === undefined) prev = Promise.resolve();
    const written = prev.then(() => this.appendToFile(input));
    const next = written.catch((error) => {
      console.error(`[session-store] 聊天归档写入失败：${String(error)}`);
    });
    this.writeTails.set(input.filePath, next);
    void next.finally(() => {
      if (this.writeTails.get(input.filePath) === next) {
        this.writeTails.delete(input.filePath);
      }
    });
  }

  /**
   * @private
   * @param {{ readonly filePath: string, readonly label: string, readonly text: string }} input
   */
  async appendToFile(input) {
    const dirPath = path.dirname(input.filePath);
    if (!this.ensuredDirs.has(dirPath)) {
      await fsp.mkdir(dirPath, { recursive: true });
      this.ensuredDirs.add(dirPath);
    }
    let header = '';
    if (!this.ensuredFiles.has(input.filePath)) {
      if (!fs.existsSync(input.filePath)) {
        const dayText = path.basename(dirPath);
        header = `# ${input.label} · ${dayText} 聊天记录\n\n`;
      }
      this.ensuredFiles.add(input.filePath);
    }
    await fsp.appendFile(input.filePath, `${header}${input.text}\n`, 'utf8');
  }
}
