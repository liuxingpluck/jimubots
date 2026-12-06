/**
 * 积木 AI 会话工具调用与返回结果统一配对纯函数模块：
 * 1. pairSessionTools：合并机器人连续聊天流中 assistant.toolCalls 与对应 toolResult 为折叠卡片清单（幂等、防跨会话碰撞）；
 * 2. buildSessionTurnItems：将单会话完整 transcript 转为工作区右侧真多轮聊天流条目（按轮次顺序完整配对工具入参与结果）；
 * 3. collectTranscriptPairedTools：从单会话 transcript 聚合全部工具执行清单，供地图检查面板复用；
 * 4. 彻底合并原 ChatTimelineHelper 与 MapInspectorParts 两份 90 行重复配对代码；
 * 5. 调用方：ChatTimelineHelper.ts、MapInspectorParts.tsx、WorkspaceSessionChatPane.tsx。
 */
import type * as types from '../types/Types.ts';

/** 单会话多轮聊天流渲染条目结构（供工作区右侧多轮聊天面板逐轮展示）。 */
export interface SessionTurnDisplayItem {
  /** 稳定 React 渲染唯一键。 */
  readonly id: string;
  /** 条目角色类型（用户提问 / 助手回复 / 孤立工具返回）。 */
  readonly role: 'user' | 'assistant' | 'toolResult';
  /** 消息正文或工具输出文本。 */
  readonly text: string;
  /** 消息写入毫秒时间戳。 */
  readonly timestamp: number;
  /** 助手消息配对完成的可折叠工具执行清单。 */
  readonly pairedTools: readonly types.PairedToolExecution[];
  /** 孤立工具返回关联的调用 ID（仅 toolResult 角色使用）。 */
  readonly toolCallId?: string;
  /** 可选该轮对话使用的思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 是否执行报错标记。 */
  readonly isError: boolean;
}

/**
 * 构造按会话隔离的工具调用配对索引键，避免并发多会话短 toolCallId 碰撞。
 * @param input 会话编号与工具调用编号。
 * @returns 组合配对键字符串。
 */
function buildToolMatchKey(input: {
  /** 归属 20 位会话编号（单会话模式可为空串）。 */
  readonly sessionId: string;
  /** 规范化后的工具调用 ID。 */
  readonly toolCallId: string;
}): string {
  return `${input.sessionId}::${input.toolCallId}`;
}

/**
 * 将聊天流条目中的 assistant.toolCalls 与对应 toolResult 配对吸纳为折叠工具执行清单（幂等）。
 * 1. 已成功配对到调用方的 toolResult 会合并到该 assistant 条目的 pairedTools，不再散落为孤立卡片；
 * 2. 未匹配到调用方的孤立 toolResult 仍完整保留以便温和兜底展示；
 * 3. 对已包含 pairedTools 的条目重复执行绝不丢失历史已配对结果。
 * 调用方：web/stores/ChatTimelineHelper.ts。
 * @param input 待配对合并的聊天流条目列表。
 * @returns 配对合并后的新聊天流条目只读数组。
 */
export function pairSessionTools(input: {
  /** 待执行工具调用与结果配对的聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
}): readonly types.ChatStreamEntry[] {

  //==========================================================
  //  1. 扫描所有 toolResult 条目建立精确（含会话 ID）与兜底索引表
  //==========================================================
  /** 按「会话 ID::工具调用 ID」精确索引的工具结果条目映射表。 */
  const resultByCompositeKey = new Map<string, types.ChatStreamEntry>();
  /** 按纯「工具调用 ID」兜底索引的工具结果条目映射表（兼容缺省 sessionId 场景）。 */
  const resultByCallId = new Map<string, types.ChatStreamEntry>();

  for (const item of input.entries) {
    if (item.role !== 'toolResult') {
      continue;
    }
    if (item.toolCallId === undefined || item.toolCallId.trim().length === 0) {
      continue;
    }
    const cleanCallId = item.toolCallId.trim();
    resultByCompositeKey.set(buildToolMatchKey({ sessionId: item.sessionId, toolCallId: cleanCallId }), item);
    resultByCallId.set(cleanCallId, item);
  }

  //==========================================================
  //  2. 为包含 toolCalls 的 assistant 条目配对结果并登记已吸纳条目 ID
  //==========================================================
  /** 已被 assistant 卡片成功配对吸纳的 toolResult 条目主键集合。 */
  const consumedResultIds = new Set<string>();
  /** 配对更新后的聊天流条目数组。 */
  const pairedEntries = input.entries.map((entry) => {
    if (entry.role !== 'assistant' || entry.toolCalls === undefined || entry.toolCalls.length === 0) {
      return entry;
    }

    /** 读取已有配对缓存，确保幂等重复执行时不覆盖历史已吸纳结果。 */
    const prevPairedById = new Map<string, types.PairedToolExecution>();
    if (entry.pairedTools !== undefined) {
      for (const prevTool of entry.pairedTools) {
        prevPairedById.set(prevTool.id, prevTool);
      }
    }

    /** 本条助手消息关联的配对工具执行列表。 */
    const pairedTools: types.PairedToolExecution[] = [];
    for (const tc of entry.toolCalls) {
      const cleanCallId = tc.id.trim();
      /** 当前调用的「会话 ID::工具调用 ID」精确匹配键。 */
      const matchKey = buildToolMatchKey({ sessionId: entry.sessionId, toolCallId: cleanCallId });
      let matched = resultByCompositeKey.get(matchKey);
      if (matched === undefined && entry.sessionId.length === 0) {
        matched = resultByCallId.get(cleanCallId);
      }

      if (matched !== undefined) {
        consumedResultIds.add(matched.id);
        pairedTools.push({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
          resultText: matched.text,
          hasResult: true,
          isError: matched.isError === true,
        });
        continue;
      }

      const prevSaved = prevPairedById.get(tc.id);
      if (prevSaved !== undefined && prevSaved.hasResult) {
        pairedTools.push(prevSaved);
        continue;
      }

      pairedTools.push({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
        hasResult: false,
        isError: false,
      });
    }

    return { ...entry, pairedTools };
  });

  //==========================================================
  //  3. 过滤已被吸纳的 toolResult，保留未匹配孤立结果温和兜底
  //==========================================================
  if (consumedResultIds.size === 0) return pairedEntries;

  return pairedEntries.filter((entry) => !(entry.role === 'toolResult' && consumedResultIds.has(entry.id)));
}

/**
 * 将单会话完整 transcript 转换为按时间顺序排列的多轮展示条目（含每条助手回复内嵌的配对工具列表）。
 * 调用方：WorkspaceSessionChatPane.tsx、本模块 collectTranscriptPairedTools。
 * @param input 单会话持久化消息数组。
 * @returns 可直接渲染的多轮对话条目列表。
 */
export function buildSessionTurnItems(input: {
  /** 单会话按时间顺序排列的持久化消息轨迹。 */
  readonly transcript: readonly types.SessionMessage[];
}): readonly SessionTurnDisplayItem[] {

  //==========================================================
  //  1. 转为统一流条目并复用 pairSessionTools 执行配对吸纳
  //==========================================================
  /** 临时包装为 ChatStreamEntry 的消息数组。 */
  const rawEntries: types.ChatStreamEntry[] = input.transcript.map((msg, idx) => ({
    id: `turn-${String(idx)}-${String(msg.timestamp)}-${msg.role}`,
    sessionId: '',
    role: msg.role,
    text: msg.text,
    timestamp: msg.timestamp,
    toolCalls: msg.toolCalls,
    toolCallId: msg.toolCallId,
    thinkingEffort: msg.thinkingEffort,
    isError: msg.isError,
  }));
  const paired = pairSessionTools({ entries: rawEntries });

  //==========================================================
  //  2. 映射为精简的多轮渲染展示条目结构
  //==========================================================
  const items: SessionTurnDisplayItem[] = [];
  for (const entry of paired) {
    if (entry.role === 'running-turn') {
      continue;
    }
    let tools: readonly types.PairedToolExecution[] = [];
    if (entry.pairedTools !== undefined) {
      tools = entry.pairedTools;
    }
    items.push({
      id: entry.id,
      role: entry.role,
      text: entry.text,
      timestamp: entry.timestamp,
      pairedTools: tools,
      toolCallId: entry.toolCallId,
      thinkingEffort: entry.thinkingEffort,
      isError: entry.isError === true,
    });
  }
  return items;
}

/**
 * 从单会话完整 transcript 提取扁平化的全部配对工具执行清单（含孤立 toolResult 兜底）。
 * 调用方：web/shared/session-map/MapInspectorParts.tsx。
 * @param input 单会话持久化消息数组。
 * @returns 按执行顺序排列的全部工具调用与返回结果数组。
 */
export function collectTranscriptPairedTools(input: {
  /** 单会话持久化消息数组。 */
  readonly transcript: readonly types.SessionMessage[];
}): readonly types.PairedToolExecution[] {
  const turnItems = buildSessionTurnItems({ transcript: input.transcript });
  /** 扁平汇总后的工具执行列表。 */
  const allTools: types.PairedToolExecution[] = [];
  /** 孤立工具返回递增兜底序号。 */
  let orphanIdx = 0;

  for (const item of turnItems) {
    if (item.role === 'assistant' && item.pairedTools.length > 0) {
      for (const tool of item.pairedTools) {
        allTools.push(tool);
      }
      continue;
    }
    if (item.role === 'toolResult') {
      orphanIdx += 1;
      let displayId = `orphan-result-${String(orphanIdx)}`;
      if (item.toolCallId !== undefined && item.toolCallId.trim().length > 0) {
        displayId = item.toolCallId.trim();
      }
      allTools.push({
        id: displayId,
        name: `工具返回 #${displayId}`,
        arguments: {},
        resultText: item.text,
        hasResult: true,
        isError: item.isError,
      });
    }
  }
  return allTools;
}
