// @ts-check
/**
 * 积木 AI HTTP 渠道会话路由辅助函数模块（归属 ch_web_api 插件目录）：
 * 承担切片日志尾部受控读取、请求体字段安全提取与内存运行态合并，保持 SessionRoutes.js 精简专注路由注册。
 */
import * as fs from 'node:fs/promises';

/**
 * 仅读取日志文件尾部指定字节窗口并按行切分，防止超大日志文件占满内存。
 * 建议英文：readLogFileTailLines
 * @param {{ readonly filePath: string, readonly maxBytes: number }} input 文件路径与最大字节上限。
 * @returns {Promise<string[]>} 尾部完整日志行数组。
 */
export async function 读取日志文件尾部(input) {
  const handle = await fs.open(input.filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size <= 0) return [];

    const readBytes = Math.min(stat.size, input.maxBytes);
    const offset = stat.size - readBytes;
    const buffer = Buffer.allocUnsafe(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes) {
      const chunk = await handle.read(buffer, totalRead, readBytes - totalRead, offset + totalRead);
      if (chunk.bytesRead <= 0) {
        break;
      }
      totalRead += chunk.bytesRead;
    }
    let rawText = buffer.subarray(0, totalRead).toString('utf8');
    // 从文件中间截断时丢弃首段残缺行，避免半个多字节字符或残行污染解析结果。
    if (offset > 0) {
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) {
        rawText = rawText.slice(firstNewline + 1);
      }
    }
    const splitLines = rawText.split(/\r?\n/u);
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === '') {
      splitLines.pop();
    }
    return splitLines;
  } finally {
    await handle.close();
  }
}

/**
 * 从未知请求体安全读取字符串字段（非字符串或空白返回 undefined）。
 * @param {{ readonly body: Record<string, unknown>, readonly key: string }} input 请求体对象与字段键名。
 * @returns {string | undefined} 非空字符串或 undefined。
 */
export function readOptionalString(input) {
  const value = input.body[input.key];
  if (typeof value === 'string' && value.trim().length > 0) return value;

  return undefined;
}

/**
 * 从请求体兼容读取机器人标识（优先 botId，回落 bot 字段）。
 * @param {Record<string, unknown>} body 请求体字典。
 * @returns {string | undefined} 机器人 ID 或 undefined。
 */
export function readOptionalBotId(body) {
  const direct = readOptionalString({ body, key: 'botId' });
  if (direct !== undefined) return direct;

  return readOptionalString({ body, key: 'bot' });
}

/**
 * 构建内存会话兜底快照响应对象（用于刚创建尚未完成首次落库时的瞬间读取）。
 * @param {import('../../Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {Record<string, unknown>} 兼容前端 StoredSessionRecord 的字典。
 */
export function buildMemorySessionSnapshot(memSession) {
  let botId = 'default';
  const rawBotId = memSession.读取扩展数据('botId');
  if (typeof rawBotId === 'string' && rawBotId.length > 0) {
    botId = rawBotId;
  }
  let botName = '助手';
  const rawBotName = memSession.读取扩展数据('botName');
  if (typeof rawBotName === 'string' && rawBotName.length > 0) {
    botName = rawBotName;
  }
  let workspace = 'default';
  const rawWorkspace = memSession.读取扩展数据('workspace');
  if (typeof rawWorkspace === 'string' && rawWorkspace.length > 0) {
    workspace = rawWorkspace;
  }
  let channel = 'http';
  const rawChannel = memSession.读取扩展数据('channel');
  if (typeof rawChannel === 'string' && rawChannel.length > 0) {
    channel = rawChannel;
  }
  const nowMs = Date.now();
  return {
    id: memSession.row.id,
    botId,
    botName,
    originBotId: memSession.row.originBotId,
    currentBotId: memSession.row.currentBotId,
    handledBotIds: memSession.row.handledBotIds,
    workspace,
    kind: memSession.row.kind,
    channel,
    model: memSession.row.model,
    state: memSession.row.state,
    steps: memSession.row.steps,
    reply: memSession.row.reply,
    transcript: memSession.messages,
    meta: memSession.row.meta,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

/**
 * 把内存中活跃 running 会话的最新 state/steps/model 合并进机器人聊天消息列表。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly messages: readonly import('../../Types.ts').BotChatMessage[],
 * }} input 总线与持久化消息列表。
 * @returns {import('../../Types.ts').BotChatMessage[]} 合并运行态后的聊天消息列表。
 */
export function mergeLiveSessionStateIntoBotMessages(input) {
  /** @type {Map<string, import('../../Types.ts').SessionInstance | undefined>} */
  const memById = new Map();
  /** @type {import('../../Types.ts').BotChatMessage[]} */
  const out = [];

  for (const msg of input.messages) {
    let sessionState = msg.sessionState;
    let sessionSteps = msg.sessionSteps;
    let sessionModel = msg.sessionModel;

    if (msg.sessionId.length > 0) {
      if (!memById.has(msg.sessionId)) {
        const memSession = input.bus.callFn({
          from: 'ch_web_api',
          plugin: 'sessions',
          fn: 'get',
          args: [msg.sessionId],
          reason: '合并内存中活跃并发会话状态至机器人连续聊天流',
        });
        memById.set(msg.sessionId, memSession);
      }
      const liveMem = memById.get(msg.sessionId);
      if (liveMem !== undefined && (liveMem.row.state === 'running' || sessionState === undefined)) {
        sessionState = liveMem.row.state;
        sessionSteps = liveMem.row.steps;
        sessionModel = liveMem.row.model;
      }
    }

    out.push({
      ...msg,
      sessionState,
      sessionSteps,
      sessionModel,
    });
  }
  return out;
}
