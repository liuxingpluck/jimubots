/**
 * Bots 人类可读 Markdown 双轨留档渲染与脱敏模块（归属 `agent-core/bots` L2 层）：
 * 负责将完整会话轨迹按轮次格式化为安全脱敏的原生 Markdown 文档及单段安全文件名。
 */
import * as crypto from 'node:crypto';
import type { SessionMessage, SessionMeta, SessionState } from '../../../Sessions.ts';
import * as checks from '../../../utils/Checks.ts';
import * as security from '../../../utils/Security.ts';
import * as traceDebug from './TraceDebug.ts';
import type { BotSessionKind, MessageChannel } from './Types.ts';

/** 人类可读 Markdown 双轨留档子目录名称（位于 `<dataDir>/sessions-md/`）。 */
export const SESSIONS_MD_SUBDIR = 'sessions-md';

/** Markdown 双轨留档中工具调用参数预览最大字符数上限。 */
const MAX_MD_TOOL_ARGS_CHARS = 360;

/** Markdown 双轨留档中单条工具输出预览最大字符数上限。 */
const MAX_MD_TOOL_OUTPUT_CHARS = 800;

/** 匹配行内裸露 `sk-*` API 密钥用于 Markdown 双轨留档 SEC-02 脱敏。 */
const MD_SK_SECRET_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 匹配 PEM 格式私钥块用于 Markdown 双轨留档 SEC-02 脱敏。 */
const MD_PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;

/**
 * 保留多行可读排版地对人类可读 Markdown 留档文本执行 `SEC-02` 密钥脱敏（拦截 PEM 私钥、Bearer、sk-* 与敏感键值）。
 * @param rawText 原始文本字符串。
 * @returns 已脱敏的可读文本。
 */
export function scrubMarkdownSecretText(rawText: string): string {
  if (rawText.length === 0) return '';

  let cleaned = rawText.replace(MD_PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  cleaned = cleaned.replace(traceDebug.DEBUG_BEARER_SECRET_RE, `$1 ${traceDebug.DEBUG_REDACTED_TOKEN}`);
  cleaned = cleaned.replace(MD_SK_SECRET_RE, traceDebug.DEBUG_REDACTED_TOKEN);
  cleaned = cleaned.replace(
    traceDebug.DEBUG_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === traceDebug.DEBUG_REDACTED_TOKEN) {
          return fullMatch;
        }

        return `${prefix}"${traceDebug.DEBUG_REDACTED_TOKEN}"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === traceDebug.DEBUG_REDACTED_TOKEN) {
          return fullMatch;
        }

        return `${prefix}'${traceDebug.DEBUG_REDACTED_TOKEN}'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === traceDebug.DEBUG_REDACTED_TOKEN) {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}${traceDebug.DEBUG_REDACTED_TOKEN}`;
    },
  );
  return cleaned;
}

/**
 * 将毫秒时间戳格式化为本地人类易读时间 `YYYY-MM-DD HH:mm:ss`。
 * @param epochMs 毫秒时间戳。
 * @returns 格式化日期时间字符串。
 */
function formatMarkdownLocalTimestamp(epochMs: number): string {
  let safeMs = Date.now();
  if (Number.isFinite(epochMs) && epochMs >= 0) {
    safeMs = epochMs;
  }
  const dateObj = new Date(safeMs);
  const yyyy = String(dateObj.getFullYear());
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');
  const hh = String(dateObj.getHours()).padStart(2, '0');
  const mi = String(dateObj.getMinutes()).padStart(2, '0');
  const ss = String(dateObj.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * 将任意 sessionId 规范化为 `SEC-03` 安全的 `<safeSessionId>.md` 单段文件名（严防 `..` 与路径分隔符）。
 * @param sessionId 原始会话唯一 ID。
 * @returns 单段安全的 Markdown 文件名。
 */
export function buildSafeSessionMdFileName(sessionId: string): string {
  const normalized = sessionId.trim().replace(/[^A-Za-z0-9._-]/gu, '_').replace(/\.{2,}/gu, '_');
  let safeStem = normalized;
  if (safeStem.length === 0 || safeStem === '.' || safeStem === '..' || safeStem.startsWith('.')) {
    const hash = crypto.createHash('sha1').update(sessionId, 'utf8').digest('hex').slice(0, 10);
    safeStem = `session_${hash}`;
  }
  if (safeStem.length > 110) {
    const suffixHash = crypto.createHash('sha1').update(sessionId, 'utf8').digest('hex').slice(0, 8);
    safeStem = `${safeStem.slice(0, 96)}_${suffixHash}`;
  }
  return `${safeStem}.md`;
}

/**
 * 脱敏并截断工具调用参数 JSON，供 Markdown `<details>` 折叠块可读展示（`SEC-02` 保护）。
 * @param rawArgs 原始工具入参对象。
 * @returns 脱敏后的单行 JSON 摘要字符串。
 */
function formatMarkdownToolArgs(rawArgs: Record<string, unknown>): string {
  const safeCopy = traceDebug.normalizeSafeDebugValue(rawArgs, new WeakSet<object>(), 0);
  const masked = security.maskSecretKeys(safeCopy);
  const serialized = scrubMarkdownSecretText(JSON.stringify(masked) ?? '{}');
  if (serialized.length <= MAX_MD_TOOL_ARGS_CHARS) return serialized;

  return `${serialized.slice(0, MAX_MD_TOOL_ARGS_CHARS)}…`;
}

/**
 * 组装完整的人类可读原生 Markdown 双轨会话留档文本（按轮次顺序保留脉络、时间戳、角色、关键回复与折叠工具摘要）。
 * @param input 会话完整上下文快照与最新消息列表。
 * @returns 已通过 `SEC-02` 脱敏的人类可读 Markdown 正文。
 */
export function renderSessionDualTrackMarkdown(input: {
  readonly sessionId: string;                      /** 会话 ID */
  readonly botId: string;                          /** 机器人 ID */
  readonly botName: string;                        /** 机器人显示名 */
  readonly workspace: string;                      /** 工作区名称 */
  readonly model: string;                          /** 当前模型标识 */
  readonly kind: BotSessionKind;                   /** 会话类型（front / background） */
  readonly channel: MessageChannel;                /** 来源渠道（feishu / http） */
  readonly state: SessionState;                    /** 当前会话状态 */
  readonly reply: string;                          /** 最新会话 reply 摘要 */
  readonly meta: SessionMeta;                      /** 会话元数据 */
  readonly messages: readonly SessionMessage[];    /** 完整消息轨迹 */
  readonly updatedAt: number;                      /** 更新毫秒时间戳 */
}): string {
  const lines: string[] = [
    `# 会话留档：${input.sessionId}`,
    '',
    `- **机器人**：${input.botName} (\`${input.botId}\`)`,
    `- **工作区**：\`${input.workspace}\``,
    `- **模型**：\`${input.model}\``,
    `- **渠道**：${input.channel} | **会话类型**：${input.kind} | **状态**：${input.state}`,
    `- **最近更新**：${formatMarkdownLocalTimestamp(input.updatedAt)}`,
  ];

  if (typeof input.meta.brief === 'string' && input.meta.brief.trim().length > 0) {
    lines.push(`- **任务简报**：${scrubMarkdownSecretText(input.meta.brief.trim())}`);
  }
  lines.push('', '---', '');

  //M 按 user -> [中间 toolCall / toolResult]* -> 最终 assistant 归组渲染每一轮对话脉络。
  const resultMap = new Map<string, { readonly text: string; readonly isError: boolean }>();
  for (const entry of input.messages) {
    if (entry.role === 'toolResult' && entry.toolCallId !== undefined) {
      resultMap.set(entry.toolCallId, {
        text: entry.text,
        isError: entry.isError === true,
      });
    }
  }

  let turnOrder = 0;
  let idx = 0;
  while (idx < input.messages.length) {
    const current = input.messages[idx];
    if (current.role === 'user') {
      turnOrder += 1;
      const msgChannel = current.channel ?? input.channel;
      let channelLabel = 'HTTP';
      if (msgChannel === 'feishu') {
        channelLabel = '飞书';
      }
      let fromText = '';
      if (typeof current.from === 'string' && current.from.trim().length > 0) {
        fromText = ` · ${scrubMarkdownSecretText(current.from.trim())}`;
      }
      const userTimeLabel = formatMarkdownLocalTimestamp(current.timestamp);
      lines.push(
        `## 第 ${String(turnOrder)} 轮 · 用户 (${channelLabel}${fromText}) · \`${userTimeLabel}\``,
      );
      lines.push('');
      lines.push(scrubMarkdownSecretText(current.text));
      if (current.attachments !== undefined && current.attachments.length > 0) {
        lines.push('');
        for (const att of current.attachments) {
          lines.push(`- 附件：\`${scrubMarkdownSecretText(att.name)}\` (${att.kind}, ${String(att.size)} bytes)`);
        }
      }
      lines.push('');

      //M 收集紧随该用户消息之后的中间工具调用与最终助手回复。
      idx += 1;
      const turnToolCalls: Array<{
        readonly name: string;                          /** 工具名称 */
        readonly arguments: Record<string, unknown>;    /** 工具入参对象 */
        readonly output: string;                        /** 工具输出文本 */
        readonly isError: boolean;                      /** 工具是否失败 */
      }> = [];
      let finalReplyMsg: SessionMessage | undefined;

      while (idx < input.messages.length && input.messages[idx].role !== 'user') {
        const inner = input.messages[idx];
        if (inner.role === 'assistant' && inner.toolCalls !== undefined && inner.toolCalls.length > 0) {
          for (const call of inner.toolCalls) {
            const outcome = resultMap.get(call.id);
            turnToolCalls.push({
              name: call.name,
              arguments: call.arguments,
              output: outcome?.text ?? '',
              isError: outcome?.isError ?? false,
            });
          }
          idx += 1;
          continue;
        }
        if (inner.role === 'toolResult') {
          idx += 1;
          continue;
        }
        if (inner.role === 'assistant') {
          finalReplyMsg = inner;
          idx += 1;
          continue;
        }
        idx += 1;
      }

      if (turnToolCalls.length > 0) {
        const toolNamesSummary = turnToolCalls.map((item) => item.name).join(', ');
        lines.push('<details>');
        lines.push(`<summary>工具调用明细（${String(turnToolCalls.length)} 次：${toolNamesSummary}）</summary>`);
        lines.push('');
        for (let tIdx = 0; tIdx < turnToolCalls.length; tIdx += 1) {
          const rec = turnToolCalls[tIdx];
          let statusLabel = '成功';
          if (rec.isError) {
            statusLabel = '失败';
          }
          const safeArgs = formatMarkdownToolArgs(rec.arguments);
          let safeOut = scrubMarkdownSecretText(rec.output).trim();
          if (safeOut.length > MAX_MD_TOOL_OUTPUT_CHARS) {
            safeOut = `${safeOut.slice(0, MAX_MD_TOOL_OUTPUT_CHARS)}…（已截断，全量保留于机器轨）`;
          }
          if (safeOut.length === 0) {
            safeOut = '（无返回文本）';
          }
          lines.push(`${String(tIdx + 1)}. **\`${rec.name}\`**（${statusLabel}）`);
          lines.push(`   - 参数：\`${safeArgs}\``);
          lines.push(`   - 结果摘要：${safeOut.replace(/\r?\n/gu, ' ')}`);
        }
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }

      if (finalReplyMsg !== undefined) {
        lines.push(
          `### ${input.botName} 回复 · \`${formatMarkdownLocalTimestamp(finalReplyMsg.timestamp)}\``,
        );
        lines.push('');
        lines.push(scrubMarkdownSecretText(finalReplyMsg.text));
        lines.push('');
      }
      continue;
    }

    if (current.role === 'assistant') {
      lines.push(`### ${input.botName} · \`${formatMarkdownLocalTimestamp(current.timestamp)}\``);
      lines.push('');
      lines.push(scrubMarkdownSecretText(current.text));
      lines.push('');
    }
    idx += 1;
  }

  const relayPending = input.meta.relayPending;
  if (checks.isRecord(relayPending) && typeof relayPending.displayName === 'string') {
    lines.push(`> 协同处理中：已转发至 **${scrubMarkdownSecretText(relayPending.displayName)}**，等待回信。`);
    lines.push('');
  }
  if ((input.state === 'stopped' || input.state === 'failed') && input.reply.trim().length > 0) {
    lines.push(`> 本轮终态（${input.state}）：${scrubMarkdownSecretText(input.reply.trim())}`);
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
