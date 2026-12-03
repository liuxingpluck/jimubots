// @ts-check
/**
 * 积木 AI 机器人按天可读聊天记录归档（归属 session-store 插件目录）：
 * 与渠道解耦，随 bot_messages 持久化按本地自然日串行追加写入 <dataDir>/bots/<botId>/chats/YYYY-MM-DD.md。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as traceFormat from '../../utils/TraceFormat.js';

/** 单条工具结果写入归档的最大字符数。 */
const MAX_TOOL_TEXT_CHARS = 2000;

/** 机器人 ID 白名单：只允许 Unicode 字母、数字、下划线与连字符，长度 1~64（拒绝点/斜杠/冒号/空字符）。 */
const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/** 消息角色对应的中文标题。 */
const ROLE_TITLES = { user: '用户', assistant: '助手', toolResult: '工具结果' };

/**
 * 格式化本地日期。
 * @param {{ readonly date: Date }} input 时间对象。
 * @returns {string} 本地 YYYY-MM-DD 日期字符串。
 */
function formatLocalDate(input) {
  const yyyy = String(input.date.getFullYear());
  const mm = String(input.date.getMonth() + 1).padStart(2, '0');
  const dd = String(input.date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 解析归档路径：白名单校验 botId，再用 path.resolve 前缀二次确认未逃出 bots 根目录。
 * @param {{ readonly rootDir: string, readonly botId: string, readonly timestamp: number }} input 根目录、机器人与时间。
 * @returns {string} 归档文件绝对路径（<rootDir>/<botId>/chats/YYYY-MM-DD.md）；botId 非法或越界时返回空串。
 */
export function resolveArchivePath(input) {
  if (!SAFE_BOT_ID_RE.test(input.botId)) return '';

  const rootDir = path.resolve(input.rootDir);
  const dayText = formatLocalDate({ date: new Date(input.timestamp) });
  const filePath = path.resolve(rootDir, input.botId, 'chats', `${dayText}.md`);
  if (!filePath.startsWith(`${rootDir}${path.sep}`)) return '';

  return filePath;
}

/**
 * 格式化归档段落：将消息排版为 Markdown 段落。
 * @param {{
 *   readonly sessionId: string,
 *   readonly channel: string,
 *   readonly message: import('../../Types.ts').SessionMessage,
 * }} input 会话、渠道与消息。
 * @returns {string} Markdown 段落文本。
 */
export function formatArchiveBlock(input) {
  const message = input.message;
  const clock = traceFormat.formatClockMs(new Date(message.timestamp)).slice(0, 8);
  /** @type {string[]} */
  const lines = [];
  if (message.role === 'toolResult') {
    let callId = '';
    if (message.toolCallId !== undefined) callId = message.toolCallId;
    let resultLabel = '成功';
    if (message.isError === true) resultLabel = '失败';
    lines.push(`### ${clock} · 工具结果 · ${callId} · ${resultLabel}`, '');
    lines.push('````text', message.text.slice(0, MAX_TOOL_TEXT_CHARS), '````', '');
    return lines.join('\n');
  }

  lines.push(`### ${clock} · ${ROLE_TITLES[message.role]} · ${input.channel} · 会话 ${input.sessionId}`, '');
  if (message.text.trim().length > 0) lines.push(message.text.trim(), '');
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    for (const call of message.toolCalls) {
      lines.push(`- 调用工具 \`${call.name}\`（${call.id}）：\`${JSON.stringify(call.arguments)}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** 机器人聊天按天归档器：按目标文件维护 Promise 串行链，统一服务全部渠道。 */
export class BotChatArchive {
  /**
   * 构造机器人按天归档器。
   * @param {{ readonly rootDir: string }} deps 机器人归档根目录（<dataDir>/bots）。
   */
  constructor(deps) {
    /** @private @readonly @type {string} */
    this.rootDir = deps.rootDir;
    /** @private @readonly @type {Map<string, Promise<void>>} */
    this.writeTails = new Map();
    /** @private @readonly @type {Set<string>} */
    this.ensuredDirs = new Set();
    /** @private @readonly @type {Set<string>} */
    this.ensuredFiles = new Set();
    /** @private @type {boolean} */
    this.closed = false;
  }

  /**
   * 归档一条消息：校验 botId 安全性并加入目标天文件串行追加链。
   * @param {{
   *   readonly botId: string,
   *   readonly sessionId: string,
   *   readonly channel: string,
   *   readonly message: import('../../Types.ts').SessionMessage,
   * }} input 机器人编号、会话编号、渠道与消息。
   */
  archiveMessage(input) {
    if (this.closed) return;

    const filePath = resolveArchivePath({
      rootDir: this.rootDir,
      botId: input.botId,
      timestamp: input.message.timestamp,
    });
    if (filePath.length === 0) {
      console.error(`[session-store] 拒绝归档：机器人 ID 不安全 ${JSON.stringify(input.botId)}`);
      return;
    }

    const text = formatArchiveBlock({
      sessionId: input.sessionId,
      channel: input.channel,
      message: input.message,
    });
    this.appendInOrder({ filePath, botId: input.botId, text });
  }

  /**
   * 等待当前全部在途写盘任务完成（供读取前对齐）。
   * @returns {Promise<void>} 全部写入完成承诺。
   */
  async flush() {
    while (this.writeTails.size > 0) {
      await Promise.allSettled([...this.writeTails.values()]);
    }
  }

  /**
   * 关闭归档器：拒收新消息并等待在途写盘结束。
   * @returns {Promise<void>} 全部写完承诺。
   */
  async close() {
    this.closed = true;
    await this.flush();
  }

  /**
   * 串行追加：同文件严格顺序写入，写完释放链尾。
   * @private
   * @param {{ readonly filePath: string, readonly botId: string, readonly text: string }} input 目标文件、机器人与段落。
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
   * 追加到文件：缓存已建目录与标题状态，新文件先写标题行。
   * @private
   * @param {{ readonly filePath: string, readonly botId: string, readonly text: string }} input 目标文件、机器人与段落。
   * @returns {Promise<void>} 写盘完成承诺。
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
        const dayText = path.basename(input.filePath, '.md');
        header = `# ${input.botId} · ${dayText} 聊天记录\n\n`;
      }
      this.ensuredFiles.add(input.filePath);
    }
    await fsp.appendFile(input.filePath, `${header}${input.text}\n`, 'utf8');
  }
}
