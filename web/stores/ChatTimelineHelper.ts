/**
 * 积木 AI 聊天流条目组装与并发回合更新纯函数辅助模块：
 * 负责将后端 SessionDetail 轨迹转为 Virtuoso 流条目，并在多会话并发跑时精确局部更新对应回合。
 */
import type * as types from '../core/Types.ts';

/** 局部生成唯一行主键的递增序号。 */
let localTurnSeq = 0;

/**
 * 生成前端临时局部消息主键前缀（确保并发连发永不冲突）。
 * @returns 唯一键名字符串。
 */
export function createLocalTurnKey(): string {
  localTurnSeq += 1;
  return `${String(Date.now())}-${String(localTurnSeq)}`;
}

/**
 * 提取未知异常中的可读错误文本。
 * @param input 包含未知错误对象的入参。
 * @returns 可读错误字符串。
 */
export function readErrorText(input: { readonly err: unknown }): string {
  if (input.err instanceof Error) return input.err.message;

  return String(input.err);
}

/**
 * 将历史会话详情转换为带 1 行原提问引用的 Virtuoso 消息流条目数组。
 * @param input 包含会话详情对象的入参。
 * @returns 规范化后的流条目数组。
 */
export function buildEntriesFromDetail(input: {
  readonly detail: types.SessionDetail;
}): readonly types.ChatStreamEntry[] {
  const detail = input.detail;
  const out: types.ChatStreamEntry[] = [];
  let lastUserPrompt = '';
  let lastRole = '';

  for (let idx = 0; idx < detail.transcript.length; idx += 1) {
    const msg = detail.transcript[idx];
    if (msg === undefined) {
      continue;
    }
    lastRole = msg.role;
    if (msg.role === 'user') {
      if (msg.text.trim().length > 0) {
        lastUserPrompt = msg.text;
      }
      out.push({
        id: `${detail.id}-u-${String(idx)}-${String(msg.timestamp)}`,
        sessionId: detail.id,
        role: 'user',
        text: msg.text,
        timestamp: msg.timestamp,
      });
      continue;
    }

    let replyOrigin: string | undefined;
    if (msg.role === 'assistant' && lastUserPrompt.trim().length > 0) {
      replyOrigin = lastUserPrompt;
    }
    out.push({
      id: `${detail.id}-${msg.role}-${String(idx)}-${String(msg.timestamp)}`,
      sessionId: detail.id,
      role: msg.role,
      text: msg.text,
      timestamp: msg.timestamp,
      toolCalls: msg.toolCalls,
      toolCallId: msg.toolCallId,
      isError: msg.isError,
      replyToText: replyOrigin,
      turnState: detail.state,
      steps: detail.steps,
    });
  }

  if (detail.state === 'running') {
    out.push({
      id: `run-${detail.id}`,
      sessionId: detail.id,
      role: 'running-turn',
      text: detail.reply,
      timestamp: detail.updatedAt,
      replyToText: lastUserPrompt,
      turnState: 'running',
      steps: detail.steps,
    });
    return out;
  }

  if ((detail.state === 'stopped' || detail.state === 'failed') && lastRole === 'user') {
    let noticeText = '已停止生成';
    if (detail.reply.trim().length > 0) {
      noticeText = detail.reply.trim();
    }
    if (detail.state === 'failed' && detail.reply.trim().length === 0) {
      noticeText = '执行失败';
    }
    out.push({
      id: `${detail.id}-tail-status`,
      sessionId: detail.id,
      role: 'assistant',
      text: noticeText,
      timestamp: detail.updatedAt,
      replyToText: lastUserPrompt,
      turnState: detail.state,
      steps: detail.steps,
      isError: detail.state === 'failed',
    });
  }

  return out;
}

/**
 * 为已受理的乐观发送条目回填真实 20 位会话编号。
 * @param input 当前流条目列表、目标用户条目 ID、运行条目 ID 与正式会话编号。
 * @returns 更新会话编号后的新列表。
 */
export function bindSessionIdToEntries(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly userEntryId: string;
  readonly runEntryId: string;
  readonly sessionId: string;
}): readonly types.ChatStreamEntry[] {
  return input.entries.map((item) => {
    if (item.id === input.userEntryId || item.id === input.runEntryId) {
      return { ...item, sessionId: input.sessionId };
    }
    return item;
  });
}

/**
 * 移除已并入批次的冗余运行占位并为用户气泡回填合并目标会话编号。
 * @param input 当前流条目列表、用户条目 ID、运行条目 ID 与目标会话编号。
 * @returns 处理后的新流条目列表。
 */
export function dropRunAndBindUser(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly userEntryId: string;
  readonly runEntryId: string;
  readonly sessionId: string;
}): readonly types.ChatStreamEntry[] {
  const out: types.ChatStreamEntry[] = [];
  for (const item of input.entries) {
    if (item.id === input.runEntryId) {
      continue;
    }
    if (item.id === input.userEntryId) {
      out.push({ ...item, sessionId: input.sessionId });
      continue;
    }
    out.push(item);
  }
  return out;
}

/**
 * 根据 SSE 进度帧实时刷新对应运行条目上的步数、预览文本与状态。
 * @param input 当前流条目列表、运行条目 ID 与最新 SSE 帧载荷。
 * @returns 更新后的流条目列表。
 */
export function patchRunningEntryByFrame(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runEntryId: string;
  readonly frame: types.SseSessionFrame;
}): readonly types.ChatStreamEntry[] {
  return input.entries.map((item) => {
    if (item.id !== input.runEntryId) return item;

    return {
      ...item,
      sessionId: input.frame.sessionId,
      text: input.frame.reply,
      steps: input.frame.steps,
      turnState: input.frame.state,
    };
  });
}

/**
 * 从会话详情中截取本轮新产生的助手与工具消息并替换对应运行占位条目。
 * @param input 包含当前流条目列表、运行条目 ID、原提问文本、切片起点与详情快照。
 * @returns 完成替换后的流条目列表。
 */
export function finalizeRunningEntryFromDetail(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runEntryId: string;
  readonly promptText: string;
  readonly baseTranscriptLen: number;
  readonly detail: types.SessionDetail;
}): readonly types.ChatStreamEntry[] {
  const detail = input.detail;
  const tailSlice = detail.transcript.slice(input.baseTranscriptLen);
  const replacement: types.ChatStreamEntry[] = [];
  let skippedOwnUser = false;

  for (let idx = 0; idx < tailSlice.length; idx += 1) {
    const msg = tailSlice[idx];
    if (msg === undefined) {
      continue;
    }
    if (msg.role === 'user' && !skippedOwnUser) {
      skippedOwnUser = true;
      continue;
    }
    let replyOrigin: string | undefined;
    if (msg.role === 'assistant' && input.promptText.trim().length > 0) {
      replyOrigin = input.promptText;
    }
    replacement.push({
      id: `${input.runEntryId}-done-${String(idx)}-${String(msg.timestamp)}`,
      sessionId: detail.id,
      role: msg.role,
      text: msg.text,
      timestamp: msg.timestamp,
      toolCalls: msg.toolCalls,
      toolCallId: msg.toolCallId,
      isError: msg.isError,
      replyToText: replyOrigin,
      turnState: detail.state,
      steps: detail.steps,
    });
  }

  if (replacement.length === 0) {
    let fallbackText = detail.reply.trim();
    if (fallbackText.length === 0 && detail.state === 'stopped') {
      fallbackText = '已由用户手动终止生成';
    }
    if (fallbackText.length === 0 && detail.state === 'failed') {
      fallbackText = '本轮对话执行失败';
    }
    if (fallbackText.length === 0) {
      fallbackText = '(无文本回复)';
    }
    replacement.push({
      id: `${input.runEntryId}-final`,
      sessionId: detail.id,
      role: 'assistant',
      text: fallbackText,
      timestamp: detail.updatedAt,
      replyToText: input.promptText,
      turnState: detail.state,
      steps: detail.steps,
      isError: detail.state === 'failed',
    });
  }

  const nextEntries: types.ChatStreamEntry[] = [];
  let replaced = false;
  for (const item of input.entries) {
    if (item.id === input.runEntryId) {
      for (const created of replacement) {
        nextEntries.push(created);
      }
      replaced = true;
      continue;
    }
    nextEntries.push(item);
  }
  if (!replaced) return input.entries;

  return nextEntries;
}

/**
 * 将异常或失败占位结果替换到指定运行条目位置。
 * @param input 当前流条目列表、运行条目 ID、会话 ID 与错误提示文本。
 * @returns 替换后的流条目列表。
 */
export function failRunningEntry(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runEntryId: string;
  readonly sessionId: string;
  readonly errorText: string;
}): readonly types.ChatStreamEntry[] {
  return input.entries.map((item) => {
    if (item.id !== input.runEntryId) return item;

    return {
      ...item,
      id: `${input.runEntryId}-failed`,
      sessionId: input.sessionId,
      role: 'assistant',
      text: input.errorText,
      turnState: 'failed',
      isError: true,
    };
  });
}
