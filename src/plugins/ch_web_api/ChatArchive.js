// @ts-check
/**
 * 积木 AI Web 渠道按天可读聊天记录归档（归属 ch_web_api 插件目录）：
 * 监听 session/new-message，只归档 channel 为 http 的消息，
 * 按本地自然日串行追加写入 <dataDir>/channels/web/<botId>/YYYY-MM-DD.md。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as traceFormat from '../../utils/TraceFormat.js';

/** 需要归档的会话渠道标识。 */
const ARCHIVE_CHANNEL = 'http';

/** 单条工具结果写入归档的最大字符数。 */
const MAX_TOOL_TEXT_CHARS = 2000;

/** 机器人 ID 白名单：只允许 Unicode 字母、数字、下划线与连字符，长度 1~64（拒绝点/斜杠/冒号/空字符）。 */
const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/** 消息角色对应的中文标题。 */
const ROLE_TITLES = { user: '用户', assistant: '助手', toolResult: '工具结果' };

/**
 * 格式化本地日期（建议英文：formatLocalDate）。
 * @param {{ readonly date: Date }} input 时间对象。
 * @returns {string} 本地 YYYY-MM-DD 日期字符串。
 */
function 格式化本地日期(input) {
  const yyyy = String(input.date.getFullYear());
  const mm = String(input.date.getMonth() + 1).padStart(2, '0');
  const dd = String(input.date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 解析归档路径：白名单校验 botId，再用 path.resolve 前缀二次确认未逃出归档根目录（建议英文：resolveArchivePath）。
 * @param {{ readonly rootDir: string, readonly botId: string, readonly timestamp: number }} input 根目录、机器人与时间。
 * @returns {string} 归档文件绝对路径；botId 非法或越界时返回空串。
 */
export function 解析归档路径(input) {
  if (!SAFE_BOT_ID_RE.test(input.botId)) return '';

  const rootDir = path.resolve(input.rootDir);
  const dayText = 格式化本地日期({ date: new Date(input.timestamp) });
  const filePath = path.resolve(rootDir, input.botId, `${dayText}.md`);
  if (!filePath.startsWith(`${rootDir}${path.sep}`)) return '';

  return filePath;
}

/**
 * 格式化归档段落：将消息排版为 Markdown 段落（建议英文：formatArchiveBlock）。
 * @param {{ readonly sessionId: string, readonly message: import('../../Types.ts').SessionMessage }} input 会话与消息。
 * @returns {string} Markdown 段落文本。
 */
export function 格式化归档段落(input) {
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

  lines.push(`### ${clock} · ${ROLE_TITLES[message.role]} · 会话 ${input.sessionId}`, '');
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
 * 追加到文件：自动建父目录，新文件先写标题行（建议英文：appendToFile）。
 * @param {{ readonly filePath: string, readonly botId: string, readonly text: string }} input 目标文件、机器人与段落。
 * @returns {Promise<void>} 写盘完成承诺。
 */
async function 追加到文件(input) {
  await fsp.mkdir(path.dirname(input.filePath), { recursive: true });
  let header = '';
  if (!fs.existsSync(input.filePath)) {
    const dayText = path.basename(input.filePath, '.md');
    header = `# ${input.botId} · ${dayText} 聊天记录\n\n`;
  }
  await fsp.appendFile(input.filePath, `${header}${input.text}\n`, 'utf8');
}

/**
 * Web 渠道聊天归档器：按目标文件维护 Promise 串行链（建议英文：WebChatArchive）。
 */
export class 网页聊天归档 {
  /**
   * 构造归档器并确保归档根目录存在。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
   */
  constructor(deps) {
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = deps.bus;
    /** @private @readonly @type {string} */
    this.rootDir = this.bus.callFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir',
      args: ['channels/web'], reason: '初始化：确保 Web 渠道聊天归档根目录存在',
    });
    /** @private @readonly @type {Map<string, Promise<void>>} */
    this.writeTails = new Map();
    /** @private @type {boolean} */
    this.closed = false;
  }

  /** 开始监听 session/new-message 并归档 Web 渠道消息。 */
  start() {
    this.bus.on({
      module: 'ch_web_api', event: 'session/new-message', handlerName: 'archiveWebChat',
      reason: 'Web 渠道会话新增消息时按天追加写入可读 Markdown 归档',
      handler: (payload) => { this.归档一条消息(payload); },
    });
  }

  /**
   * 关闭归档器：拒收新消息并等待在途写盘结束。
   * @returns {Promise<void>} 全部写完承诺。
   */
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.writeTails.values()]);
  }

  /**
   * 归档一条消息：过滤渠道、校验路径并加入文件串行链（建议英文：archiveOneMessage）。
   * @private
   * @param {import('../../Types.ts').SessionNewMessagePayload} payload 新消息事件载荷。
   */
  归档一条消息(payload) {
    if (this.closed) return;
    if (payload.session.读取扩展数据('channel') !== ARCHIVE_CHANNEL) return;

    let botId = 'default';
    const rawBotId = payload.session.读取扩展数据('botId');
    if (typeof rawBotId === 'string') botId = rawBotId;
    const filePath = 解析归档路径({ rootDir: this.rootDir, botId, timestamp: payload.message.timestamp });
    if (filePath.length === 0) {
      console.error(`[ch_web_api] 拒绝归档：机器人 ID 不安全 ${JSON.stringify(botId)}`);
      return;
    }
    const text = 格式化归档段落({ sessionId: payload.session.row.id, message: payload.message });
    this.串行追加({ filePath, botId, text });
  }

  /**
   * 串行追加：同文件严格顺序写入，写完释放链尾（建议英文：appendInOrder）。
   * @private
   * @param {{ readonly filePath: string, readonly botId: string, readonly text: string }} input 目标文件、机器人与段落。
   */
  串行追加(input) {
    let prev = this.writeTails.get(input.filePath);
    if (prev === undefined) prev = Promise.resolve();
    const written = prev.then(() => 追加到文件(input));
    const next = written.catch((error) => {
      console.error(`[ch_web_api] 聊天归档写入失败：${String(error)}`);
    });
    this.writeTails.set(input.filePath, next);
    void next.finally(() => {
      if (this.writeTails.get(input.filePath) === next) this.writeTails.delete(input.filePath);
    });
  }
}
