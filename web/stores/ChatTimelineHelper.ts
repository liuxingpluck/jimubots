/**
 * 积木 AI 机器人统一连续聊天流条目组装与并发回合更新纯函数辅助模块：
 * 1. 将后端 GET /api/bots/:botId/messages 返回的历史连续聊天记录转为 Virtuoso 流条目；
 * 2. 复用 web/utils/SessionToolUtils.ts 的 pairSessionTools 统一完成工具调用与返回结果配对；
 * 3. 调用方：web/stores/ChatStore.ts、web/stores/ChatDispatchHelper.ts、web/stores/ChatPollHelper.ts。
 */
import type * as types from '../types/Types.ts';
import * as sessionToolUtils from '../utils/SessionToolUtils.ts';

/** 局部生成唯一行主键的递增序号。 */
let localTurnSeq = 0;

/**
 * 生成前端临时局部消息主键前缀（确保并发连发永不冲突）。
 * 调用方：web/stores/ChatDispatchHelper.ts。
 * @returns 唯一键名字符串。
 */
export function createLocalTurnKey(): string {
  localTurnSeq += 1;
  return `${String(Date.now())}-${String(localTurnSeq)}`;
}

/**
 * 将后端机器人统一连续聊天记录转换为 Virtuoso 消息流条目与待接管 running 回合元数据。
 * 调用方：web/stores/ChatStore.ts（loadBotMessages）。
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
  //  1. 遍历历史连续消息，建立按会话汇总的运行状态与原提问索引
  //==========================================================
  const out: types.ChatStreamEntry[] = [];
  const lastEntryIndexBySession = new Map<string, number>();
  const lastPromptBySession = new Map<string, string>();
  const msgCountBySession = new Map<string, number>();
  const lastRoleBySession = new Map<string, string>();
  const sessionInfoById = new Map<
    string,
    {
      readonly state: types.SessionState | undefined;
      readonly steps: number | undefined;
      readonly model: string | undefined;
      readonly thinkingEffort: types.ThinkingEffort | undefined;
      readonly updatedAt: number;
    }
  >();
  const orderedSessionIds: string[] = [];

  for (const msg of input.messages) {
    const sid = msg.sessionId;
    let resolvedEffort = msg.thinkingEffort;
    if (sid.length > 0) {
      let prevCount = 0;
      const existingCount = msgCountBySession.get(sid);
      if (existingCount !== undefined) {
        prevCount = existingCount;
      }
      msgCountBySession.set(sid, prevCount + 1);
      lastRoleBySession.set(sid, msg.role);
      const prevInfo = sessionInfoById.get(sid);
      if (prevInfo === undefined) {
        orderedSessionIds.push(sid);
      }
      if (resolvedEffort === undefined && prevInfo !== undefined) {
        resolvedEffort = prevInfo.thinkingEffort;
      }
      sessionInfoById.set(sid, {
        state: msg.sessionState,
        steps: msg.sessionSteps,
        model: msg.sessionModel,
        thinkingEffort: resolvedEffort,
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
        thinkingEffort: resolvedEffort,
        channel: msg.channel,
        sender: msg.sender,
      });
      if (sid.length > 0) {
        lastEntryIndexBySession.set(sid, out.length - 1);
      }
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
      thinkingEffort: resolvedEffort,
      channel: msg.channel,
      sender: msg.sender,
    });
    if (sid.length > 0) {
      lastEntryIndexBySession.set(sid, out.length - 1);
    }
  }

  //==========================================================
  //  2. 为运行中会话追加占位条、将异常终态卡归位到原会话后并配对工具结果
  //==========================================================
  const runningTurns: Record<string, types.RunningTurnMeta> = {};
  const runningEntries: types.ChatStreamEntry[] = [];
  const tailStatusByIndex = new Map<number, types.ChatStreamEntry>();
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
      runningEntries.push({
        id: runEntryId,
        sessionId: sid,
        role: 'running-turn',
        text: '',
        timestamp: info.updatedAt,
        replyToText: promptText,
        turnState: 'running',
        steps: stepNum,
        sessionModel: modelStr,
        thinkingEffort: info.thinkingEffort,
      });
      runningTurns[sid] = {
        sessionId: sid,
        botId: input.botId,
        botName: input.botName,
        model: modelStr,
        thinkingEffort: info.thinkingEffort,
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
      const tailCard: types.ChatStreamEntry = {
        id: `${sid}-tail-status`,
        sessionId: sid,
        role: 'assistant',
        text: noticeText,
        timestamp: info.updatedAt,
        replyToText: promptText,
        turnState: info.state,
        steps: info.steps,
        sessionModel: info.model,
        thinkingEffort: info.thinkingEffort,
        isError: info.state === 'failed',
      };
      const anchorIndex = lastEntryIndexBySession.get(sid);
      if (anchorIndex !== undefined) {
        tailStatusByIndex.set(anchorIndex, tailCard);
      }
      if (anchorIndex === undefined) {
        runningEntries.push(tailCard);
      }
    }
  }

  const finalOut: types.ChatStreamEntry[] = [];
  for (let i = 0; i < out.length; i += 1) {
    const row = out[i];
    if (row !== undefined) {
      finalOut.push(row);
    }
    const tailCard = tailStatusByIndex.get(i);
    if (tailCard !== undefined) {
      finalOut.push(tailCard);
    }
  }
  for (const runRow of runningEntries) {
    finalOut.push(runRow);
  }

  return { entries: sessionToolUtils.pairSessionTools({ entries: finalOut }), runningTurns };
}

/**
 * 为已受理的乐观发送条目回填真实 20 位会话编号。
 * 调用方：web/stores/ChatDispatchHelper.ts。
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
  /** 可选实际生效思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
}): readonly types.ChatStreamEntry[] {
  return input.entries.map((item) => {
    if (item.id === input.userEntryId || item.id === input.runEntryId) {
      let nextModel = item.sessionModel;
      if (input.model !== undefined && input.model.trim().length > 0) {
        nextModel = input.model.trim();
      }
      let nextEffort = item.thinkingEffort;
      if (input.thinkingEffort !== undefined) {
        nextEffort = input.thinkingEffort;
      }
      return {
        ...item,
        sessionId: input.sessionId,
        sessionModel: nextModel,
        thinkingEffort: nextEffort,
      };
    }
    return item;
  });
}

/**
 * 移除已并入批次的冗余运行占位并为用户气泡回填合并目标会话编号。
 * 调用方：web/stores/ChatDispatchHelper.ts。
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
 * 根据 2 秒轮询拉回的最新会话详情，刷新对应运行条目上的步数、简洁预览与模型信息。
 * 调用方：web/stores/ChatPollHelper.ts。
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
    let nextEffort = item.thinkingEffort;
    if (input.detail.thinkingEffort !== undefined) {
      nextEffort = input.detail.thinkingEffort;
    }
    return {
      ...item,
      sessionId: input.detail.id,
      text: input.detail.reply,
      steps: input.detail.steps,
      turnState: input.detail.state,
      sessionModel: nextModel,
      thinkingEffort: nextEffort,
    };
  });
}

/**
 * 从会话详情中截取本轮新产生的助手与工具消息并替换对应运行占位条目。
 * 调用方：web/stores/ChatPollHelper.ts、web/stores/ChatDispatchHelper.ts。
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
  //  1. 从终态会话详情切片提取本轮新产生的助手与工具消息
  //==========================================================
  const detail = input.detail;
  const runAnchor = input.entries.find((item) => item.id === input.runEntryId);
  let resolvedEffort = detail.thinkingEffort;
  if (resolvedEffort === undefined && runAnchor !== undefined) {
    resolvedEffort = runAnchor.thinkingEffort;
  }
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
    let msgEffort = msg.thinkingEffort;
    if (msgEffort === undefined) {
      msgEffort = resolvedEffort;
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
      thinkingEffort: msgEffort,
    });
  }

  //==========================================================
  //  2. 切片无新增记录时按终态生成兜底摘要回复条目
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
      fallbackText = '正在思考中…';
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
      thinkingEffort: resolvedEffort,
      isError: detail.state === 'failed',
    });
  }

  //==========================================================
  //  3. 将完整结果序列回填原运行占位条目位置并重配工具回执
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

  return sessionToolUtils.pairSessionTools({ entries: nextEntries });
}

/**
 * 将异常或失败占位结果替换到指定运行条目位置。
 * 调用方：web/stores/ChatDispatchHelper.ts。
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
