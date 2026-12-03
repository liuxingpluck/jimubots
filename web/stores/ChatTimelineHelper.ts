/**
 * 积木 AI 机器人统一连续聊天流条目组装与并发回合更新纯函数辅助模块：
 * 负责将后端 GET /api/bots/:botId/messages 返回的历史连续聊天记录转为 Virtuoso 流条目，
 * 并在多会话并发跑时精确局部更新对应 20 位并发回合。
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
 * 将后端机器人统一连续聊天记录转换为 Virtuoso 消息流条目与待接管 running 回合元数据。
 * @param input 连续聊天记录数组与当前机器人标识信息。
 * @returns 规范化流条目列表与活跃运行态字典。
 */
export function buildEntriesFromBotMessages(input: {
  readonly messages: readonly types.BotChatMessage[];
  readonly botId: string;
  readonly botName: string;
}): {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
} {
  const out: types.ChatStreamEntry[] = [];
  const lastPromptBySession = new Map<string, string>();
  const msgCountBySession = new Map<string, number>();
  const lastRoleBySession = new Map<string, string>();
  const sessionInfoById = new Map<
    string,
    {
      readonly state: types.SessionState | undefined;
      readonly steps: number | undefined;
      readonly model: string | undefined;
      readonly updatedAt: number;
    }
  >();
  const orderedSessionIds: string[] = [];

  for (const msg of input.messages) {
    const sid = msg.sessionId;
    if (sid.length > 0) {
      let prevCount = 0;
      const existingCount = msgCountBySession.get(sid);
      if (existingCount !== undefined) {
        prevCount = existingCount;
      }
      msgCountBySession.set(sid, prevCount + 1);
      lastRoleBySession.set(sid, msg.role);
      if (!sessionInfoById.has(sid)) {
        orderedSessionIds.push(sid);
      }
      sessionInfoById.set(sid, {
        state: msg.sessionState,
        steps: msg.sessionSteps,
        model: msg.sessionModel,
        updatedAt: msg.createdAt,
      });
    }

    if (msg.role === 'user') {
      if (sid.length > 0 && msg.content.trim().length > 0) {
        lastPromptBySession.set(sid, msg.content);
      }
      out.push({
        id: msg.id,
        sessionId: sid,
        role: 'user',
        text: msg.content,
        timestamp: msg.createdAt,
        turnState: msg.sessionState,
        steps: msg.sessionSteps,
        sessionModel: msg.sessionModel,
        channel: msg.channel,
        sender: msg.sender,
      });
      continue;
    }

    let entryRole: types.ChatStreamRole = 'assistant';
    if (msg.role === 'toolResult') {
      entryRole = 'toolResult';
    }
    let replyOrigin: string | undefined;
    if (entryRole === 'assistant' && sid.length > 0) {
      const originPrompt = lastPromptBySession.get(sid);
      if (originPrompt !== undefined && originPrompt.trim().length > 0) {
        replyOrigin = originPrompt;
      }
    }
    out.push({
      id: msg.id,
      sessionId: sid,
      role: entryRole,
      text: msg.content,
      timestamp: msg.createdAt,
      toolCalls: msg.toolCalls,
      toolCallId: msg.toolCallId,
      isError: msg.isError,
      replyToText: replyOrigin,
      turnState: msg.sessionState,
      steps: msg.sessionSteps,
      sessionModel: msg.sessionModel,
      channel: msg.channel,
      sender: msg.sender,
    });
  }

  const runningTurns: Record<string, types.RunningTurnMeta> = {};
  for (const sid of orderedSessionIds) {
    const info = sessionInfoById.get(sid);
    if (info === undefined) {
      continue;
    }
    let promptText = '';
    const savedPrompt = lastPromptBySession.get(sid);
    if (savedPrompt !== undefined) {
      promptText = savedPrompt;
    }

    if (info.state === 'running') {
      let stepNum = 0;
      if (info.steps !== undefined) {
        stepNum = info.steps;
      }
      let modelStr = '';
      if (info.model !== undefined) {
        modelStr = info.model;
      }
      let baseLen = 0;
      const counted = msgCountBySession.get(sid);
      if (counted !== undefined) {
        baseLen = counted;
      }
      const runEntryId = `run-${sid}`;
      out.push({
        id: runEntryId,
        sessionId: sid,
        role: 'running-turn',
        text: '',
        timestamp: info.updatedAt,
        replyToText: promptText,
        turnState: 'running',
        steps: stepNum,
        sessionModel: modelStr,
      });
      runningTurns[sid] = {
        sessionId: sid,
        botId: input.botId,
        botName: input.botName,
        model: modelStr,
        state: 'running',
        steps: stepNum,
        liveReplyPreview: '',
        promptText,
        entryId: runEntryId,
        baseTranscriptLen: baseLen,
        startedAt: info.updatedAt,
      };
      continue;
    }

    if ((info.state === 'stopped' || info.state === 'failed') && lastRoleBySession.get(sid) === 'user') {
      let noticeText = '已停止生成';
      if (info.state === 'failed') {
        noticeText = '执行失败';
      }
      out.push({
        id: `${sid}-tail-status`,
        sessionId: sid,
        role: 'assistant',
        text: noticeText,
        timestamp: info.updatedAt,
        replyToText: promptText,
        turnState: info.state,
        steps: info.steps,
        sessionModel: info.model,
        isError: info.state === 'failed',
      });
    }
  }

  return { entries: out, runningTurns };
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
  readonly model?: string;
}): readonly types.ChatStreamEntry[] {
  return input.entries.map((item) => {
    if (item.id === input.userEntryId || item.id === input.runEntryId) {
      let nextModel = item.sessionModel;
      if (input.model !== undefined && input.model.trim().length > 0) {
        nextModel = input.model.trim();
      }
      return { ...item, sessionId: input.sessionId, sessionModel: nextModel };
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

    let nextModel = item.sessionModel;
    if (input.frame.model !== undefined && input.frame.model.trim().length > 0) {
      nextModel = input.frame.model.trim();
    }
    return {
      ...item,
      sessionId: input.frame.sessionId,
      text: input.frame.reply,
      steps: input.frame.steps,
      turnState: input.frame.state,
      sessionModel: nextModel,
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
      sessionModel: detail.model,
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
      sessionModel: detail.model,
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
