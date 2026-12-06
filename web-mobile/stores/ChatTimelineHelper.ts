/**
 * 积木 AI 独立手机端机器人统一连续聊天流条目组装与并发回合更新纯函数模块：
 * 1. 将后端 GET /api/bots/:botId/messages 返回的历史连续聊天记录转为纯净对话流条目；
 * 2. 机器人聊天模式极致纯净：过滤工具调用中间态与 toolResult 回执，仅保留用户提问、最终助手正文回复与运行胶囊；
 * 3. 调用方：ChatStore.ts、ChatDispatchHelper.ts、ChatPollHelper.ts。
 */
import type * as types from '../types/Types.ts';

/** 局部生成唯一行主键的递增序号。 */
let localTurnSeq = 0;

/**
 * 生成前端临时局部消息主键前缀（确保并发连发永不冲突）。
 * 调用方：web-mobile/stores/ChatDispatchHelper.ts。
 * @returns 唯一键名字符串。
 */
export function createLocalTurnKey(): string {
  localTurnSeq += 1;
  return `${String(Date.now())}-${String(localTurnSeq)}`;
}

/**
 * 将后端机器人统一连续聊天记录转换为消息流条目与待接管 running 回合元数据。
 * 调用方：web-mobile/stores/ChatStore.ts（loadBotMessages）。
 * @param input 连续聊天记录数组与当前机器人标识信息。
 * @returns 规范化流条目列表与活跃运行态字典。
 */
export function buildEntriesFromBotMessages(input: {
  /** 服务端返回的按时间升序排列消息数组。 */
  readonly messages: readonly types.BotChatMessage[];
  /** 当前机器人 ID。 */
  readonly botId: string;
  /** 当前机器人展示名称。 */
  readonly botName: string;
}): {
  /** 已完成工具配对的聊天流条目列表。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 当前仍在运行中的并发回合字典。 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
} {

  //==========================================================
  //  1. 遍历历史连续消息，建立按会话汇总状态并仅输出纯净问答条目
  //==========================================================
  const out: types.ChatStreamEntry[] = [];
  const lastPromptBySession = new Map<string, string>();
  const msgCountBySession = new Map<string, number>();
  const hasVisibleReplyAfterUser = new Map<string, boolean>();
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
      if (sid.length > 0) {
        hasVisibleReplyAfterUser.set(sid, false);
        if (msg.content.trim().length > 0) {
          lastPromptBySession.set(sid, msg.content);
        }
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

    if (msg.role === 'toolResult') {
      continue;
    }

    const hasToolCalls = msg.toolCalls !== undefined && msg.toolCalls.length > 0;
    if (hasToolCalls || msg.content.trim().length === 0) {
      continue;
    }

    if (sid.length > 0) {
      hasVisibleReplyAfterUser.set(sid, true);
    }
    let replyOrigin: string | undefined;
    if (sid.length > 0) {
      const originPrompt = lastPromptBySession.get(sid);
      if (originPrompt !== undefined && originPrompt.trim().length > 0) {
        replyOrigin = originPrompt;
      }
    }
    out.push({
      id: msg.id,
      sessionId: sid,
      role: 'assistant',
      text: msg.content,
      timestamp: msg.createdAt,
      isError: msg.isError,
      replyToText: replyOrigin,
      turnState: msg.sessionState,
      steps: msg.sessionSteps,
      sessionModel: msg.sessionModel,
      channel: msg.channel,
      sender: msg.sender,
    });
  }

  //==========================================================
  //  2. 为运行中会话追加占位条，并为异常中断会话补齐纯净终态提示
  //==========================================================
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

    if ((info.state === 'stopped' || info.state === 'failed') && hasVisibleReplyAfterUser.get(sid) === false) {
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
 * 调用方：web-mobile/stores/ChatDispatchHelper.ts。
 * @param input 当前流条目列表、目标用户条目 ID、运行条目 ID 与正式会话编号。
 * @returns 更新会话编号后的新列表。
 */
export function bindSessionIdToEntries(input: {
  /** 当前连续聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 乐观用户气泡主键。 */
  readonly userEntryId: string;
  /** 乐观运行占位主键。 */
  readonly runEntryId: string;
  /** 后端分配的 20 位正式会话编号。 */
  readonly sessionId: string;
  /** 可选实际生效模型标识。 */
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
 * 调用方：web-mobile/stores/ChatDispatchHelper.ts。
 * @param input 当前流条目列表、用户条目 ID、运行条目 ID 与目标会话编号。
 * @returns 处理后的新流条目列表。
 */
export function dropRunAndBindUser(input: {
  /** 当前连续聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 乐观用户气泡主键。 */
  readonly userEntryId: string;
  /** 需移除的冗余运行占位主键。 */
  readonly runEntryId: string;
  /** 合并目标 20 位会话编号。 */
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
 * 根据 2 秒轮询拉回的最新会话详情，刷新对应运行条目上的步数与模型信息。
 * 调用方：web-mobile/stores/ChatPollHelper.ts。
 * @param input 当前流条目列表、运行条目 ID 与最新会话详情快照。
 * @returns 更新后的流条目列表。
 */
export function patchRunningEntryByDetail(input: {
  /** 当前连续聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 待更新的运行占位条目 ID。 */
  readonly runEntryId: string;
  /** 服务端最新会话详情快照。 */
  readonly detail: types.SessionDetail;
}): readonly types.ChatStreamEntry[] {
  return input.entries.map((item) => {
    if (item.id !== input.runEntryId) return item;

    let nextModel = item.sessionModel;
    if (input.detail.model.trim().length > 0) {
      nextModel = input.detail.model.trim();
    }
    return {
      ...item,
      sessionId: input.detail.id,
      text: input.detail.reply,
      steps: input.detail.steps,
      turnState: input.detail.state,
      sessionModel: nextModel,
    };
  });
}

/**
 * 从会话详情中截取本轮新产生的助手与工具消息并替换对应运行占位条目。
 * 调用方：web-mobile/stores/ChatPollHelper.ts、web-mobile/stores/ChatDispatchHelper.ts。
 * @param input 包含当前流条目列表、运行条目 ID、原提问文本、切片起点与详情快照。
 * @returns 完成替换并完成工具配对后的流条目列表。
 */
export function finalizeRunningEntryFromDetail(input: {
  /** 当前连续聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 待替换的运行占位条目 ID。 */
  readonly runEntryId: string;
  /** 本轮触发提问的用户原文。 */
  readonly promptText: string;
  /** 本轮前的历史消息条数起点。 */
  readonly baseTranscriptLen: number;
  /** 服务端终态会话详情快照。 */
  readonly detail: types.SessionDetail;
}): readonly types.ChatStreamEntry[] {

  //==========================================================
  //  1. 从终态会话详情切片提取本轮最终纯净助手回复正文（过滤工具中间步骤）
  //==========================================================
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
    if (msg.role === 'toolResult') {
      continue;
    }
    if (msg.role === 'assistant') {
      const hasToolCalls = msg.toolCalls !== undefined && msg.toolCalls.length > 0;
      if (hasToolCalls || msg.text.trim().length === 0) {
        continue;
      }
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
      isError: msg.isError,
      replyToText: replyOrigin,
      turnState: detail.state,
      steps: detail.steps,
      sessionModel: detail.model,
    });
  }

  //==========================================================
  //  2. 切片无最终正文时按终态生成兜底摘要回复条目
  //==========================================================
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

  //==========================================================
  //  3. 将最终纯净回复条目回填原运行占位条目位置
  //==========================================================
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
 * 调用方：web-mobile/stores/ChatDispatchHelper.ts。
 * @param input 当前流条目列表、运行条目 ID、会话 ID 与错误提示文本。
 * @returns 替换后的流条目列表。
 */
export function failRunningEntry(input: {
  /** 当前连续聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 待标记失败的运行占位条目 ID。 */
  readonly runEntryId: string;
  /** 可选关联会话编号。 */
  readonly sessionId: string;
  /** 可读失败提示文案。 */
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
