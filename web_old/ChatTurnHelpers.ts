/**
 * 聊天回合组装与应答方身份解析纯函数模块：
 * 1. `buildTurnDisplayItems`：将底层 `SessionMessage[]` 轨迹聚合为用户气泡与助手回合卡片，并自动关联每轮回复的原提问文本（`#421`）；
 * 2. `resolveResponderIdentity`：统一推断内部 Bot 与外部 Relay / 远程友机应答身份。
 */
import type * as types from './Types.ts';

/** 单行引用预览默认最大字符数上限（与飞书引用预览对齐）。 */
export const DEFAULT_QUOTE_PREVIEW_MAX_CHARS = 160;

/** 匹配已有前导 `【回复的消息：...】` 引用块正则（避免套娃叠加多层引用头）。 */
const LEADING_QUOTE_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;

/** 选中待引用回复的消息摘要引用。 */
export interface QuotedMessageRef {
  readonly id: string;             /** 被引用消息唯一 ID */
  readonly senderLabel: string;    /** 发送者展示标签（如「你」或机器人/外部 AI 名） */
  readonly preview: string;        /** 单行清洗后的引用预览正文 */
}

/**
 * 将任意多行消息文本清洗并截断为单行紧凑引用预览（去除前导套娃引用头并折叠空白）。
 * @param rawText 原始消息文本。
 * @param maxChars 最大保留 Unicode 字符数（默认 160）。
 * @returns 单行截断后的引用预览文本。
 */
export function extractQuotePreview(rawText: string, maxChars = DEFAULT_QUOTE_PREVIEW_MAX_CHARS): string {
  const withoutNestedQuote = rawText.trim().replace(LEADING_QUOTE_PREFIX_RE, '');
  const singleLine = withoutNestedQuote.replace(/\s+/gu, ' ').trim();
  if (singleLine.length === 0) return '';

  const safeLimit = Math.max(8, Math.floor(maxChars));
  const codePoints = Array.from(singleLine);
  if (codePoints.length <= safeLimit) return singleLine;

  return `${codePoints.slice(0, safeLimit).join('')}…`;
}

/**
 * 构造发送给后端与飞书完全一致的引用回复前缀：`【回复的消息：<单行预览>】\n`。
 * @param quote 待引用的消息摘要引用。
 * @returns 格式化后的引用前缀字符串（预览为空时返回空串）。
 */
export function buildQuotedMessagePrefix(quote: QuotedMessageRef): string {
  const preview = extractQuotePreview(quote.preview, DEFAULT_QUOTE_PREVIEW_MAX_CHARS);
  if (preview.length === 0) return '';

  return `【回复的消息：${preview}】\n`;
}

/** 统一应答方身份展示模型（区分内部 Bot 与外部 Relay 协同 AI）。 */
export interface ResponderIdentity {
  readonly kind: 'internal' | 'relay';    /** 应答方类型 */
  readonly label: string;                 /** 统一对外展示标签（外部 AI 统一为「外部 AI · X」） */
  readonly workerName?: string;           /** 外部 AI 展示名 */
}

/** 应答方身份解析入参（单对象 `#783`）。 */
export interface ResolveResponderIdentityInput {
  readonly botName: string;                                  /** 当前机器人展示名 */
  readonly exclusiveHelper?: types.BotExclusiveHelperInfo;   /** 可选外部独占接管 AI 信息 */
  readonly relayPending?: types.RelayPendingMeta;            /** 可选会话级外部 Relay 挂起元信息 */
  readonly ackRef?: types.SessionReplyAckRef;                /** 可选待阅回复引用 */
  readonly turnFrom?: string;                                /** 可选单条消息发信方标识 */
  readonly turnChannel?: string;                             /** 可选单条消息渠道标识 */
  readonly allowSessionFallback?: boolean;                   /** 是否允许回落到会话级接管态 */
}

/**
 * 将底层持久化的 `SessionMessage[]` 轨迹组装为按回合展示的用户气泡与助手卡片数组，
 * 并记录每轮助手回复对应的前置用户原提问文本（供 `#421` 单行引用条展示）。
 * @param transcript 原始会话消息轨迹。
 * @param sessionState 会话当前状态。
 * @param sessionReply 会话最终回复或错误摘要。
 * @returns 按回合组织好的 UI 展示数组。
 */
export function buildTurnDisplayItems(
  transcript: readonly types.SessionMessage[],
  sessionState: types.SessionState,
  sessionReply: string,
): types.ChatTurnDisplayItem[] {
  const displayItems: types.ChatTurnDisplayItem[] = [];
  let cursor = 0;
  let lastUserPromptText: string | undefined;

  while (cursor < transcript.length) {
    const currentMsg = transcript[cursor];
    if (currentMsg === undefined) {
      cursor += 1;
      continue;
    }

    //M 用户消息独立成气泡展示节点，并刷新最近用户提问文本。
    if (currentMsg.role === 'user') {
      if (currentMsg.text.trim().length > 0) {
        lastUserPromptText = currentMsg.text;
      }
      displayItems.push({
        id: `user-${String(cursor)}-${String(currentMsg.timestamp)}`,
        role: 'user',
        text: currentMsg.text,
        preambles: [],
        toolTraces: [],
        timestamp: currentMsg.timestamp,
        channel: currentMsg.channel,
        from: currentMsg.from,
        attachments: currentMsg.attachments,
      });
      cursor += 1;
      continue;
    }

    //M 将下一条 user 消息之前的连续助手推理与 toolResult 归并为同一助手回合。
    const turnStart = cursor;
    while (cursor < transcript.length && transcript[cursor]?.role !== 'user') {
      cursor += 1;
    }
    const turnSlice = transcript.slice(turnStart, cursor);
    const isLastTurn = cursor === transcript.length;

    const toolResultMap = new Map<string, { readonly text: string; readonly isError: boolean }>();
    const assistantMessages: types.SessionMessage[] = [];
    for (const sliceMsg of turnSlice) {
      if (sliceMsg.role === 'toolResult' && sliceMsg.toolCallId !== undefined) {
        toolResultMap.set(sliceMsg.toolCallId, {
          text: sliceMsg.text,
          isError: sliceMsg.isError === true,
        });
      }
      if (sliceMsg.role === 'assistant') {
        assistantMessages.push(sliceMsg);
      }
    }

    const toolTraces: types.ChatToolTraceItem[] = [];
    for (const assistantMsg of assistantMessages) {
      for (const toolCall of assistantMsg.toolCalls ?? []) {
        const matchedResult = toolResultMap.get(toolCall.id);
        toolTraces.push({
          callId: toolCall.id,
          name: toolCall.name,
          arguments: toolCall.arguments,
          output: matchedResult?.text ?? '',
          isError: matchedResult?.isError === true,
          hasOutput: matchedResult !== undefined,
        });
      }
    }

    const preambles: string[] = [];
    let finalReplyText = '';
    const lastAssistant = assistantMessages[assistantMessages.length - 1];
    for (let idx = 0; idx < assistantMessages.length; idx += 1) {
      const msgEntry = assistantMessages[idx];
      if (msgEntry === undefined) {
        continue;
      }
      const isFinalStep = idx === assistantMessages.length - 1;
      const lastSliceMsg = turnSlice[turnSlice.length - 1];
      const endedAfterToolResult = lastSliceMsg?.role === 'toolResult';

      if (isFinalStep && !endedAfterToolResult) {
        finalReplyText = msgEntry.text;
        continue;
      }
      if (msgEntry.text.trim().length > 0) {
        preambles.push(msgEntry.text);
      }
    }

    let errorNotice: string | undefined;
    let statusBadge: types.SessionState | undefined;
    if (isLastTurn && (sessionState === 'failed' || sessionState === 'stopped')) {
      statusBadge = sessionState;
      if (sessionReply.trim().length > 0 && sessionReply.trim() !== finalReplyText.trim()) {
        errorNotice = sessionReply;
      }
    }

    const displayTimestamp = lastAssistant?.timestamp ?? turnSlice[turnSlice.length - 1]?.timestamp ?? Date.now();
    displayItems.push({
      id: `assistant-${String(turnStart)}-${String(displayTimestamp)}`,
      role: 'assistant',
      text: finalReplyText,
      preambles,
      toolTraces,
      timestamp: displayTimestamp,
      channel: lastAssistant?.channel,
      from: lastAssistant?.from,
      errorNotice,
      statusBadge,
      replyToText: lastUserPromptText,
    });
  }

  //G 若请求在尚未产生助手消息前即失败/中止（轨迹末尾仍是 user），补一张尾部错误卡片确保用户可见原因。
  const lastTranscriptMsg = transcript[transcript.length - 1];
  if (
    lastTranscriptMsg?.role === 'user'
    && (sessionState === 'failed' || sessionState === 'stopped')
    && sessionReply.trim().length > 0
  ) {
    displayItems.push({
      id: `assistant-tail-error-${String(lastTranscriptMsg.timestamp)}`,
      role: 'assistant',
      text: '',
      preambles: [],
      toolTraces: [],
      timestamp: lastTranscriptMsg.timestamp,
      errorNotice: sessionReply,
      statusBadge: sessionState,
      replyToText: lastUserPromptText,
    });
  }

  return displayItems;
}

/**
 * 解析当前头部或单条助手气泡的统一应答方身份，确保外部 Relay 回信与内部 Bot 回复视觉清晰可辨。
 * @param input 应答方推断上下文（优先消费单条消息 from/channel 与待阅 ackRef，其次回落会话接管态）。
 * @returns 归一化后的应答方身份对象。
 */
export function resolveResponderIdentity(input: ResolveResponderIdentityInput): ResponderIdentity {
  const rawFrom = (input.turnFrom ?? '').trim();
  if (rawFrom.toLowerCase().startsWith('peer-owner:')) {
    const ownerTag = rawFrom.slice('peer-owner:'.length).trim() || '主机负责人';
    return {
      kind: 'relay',
      label: `远程主机 · ${ownerTag}`,
      workerName: ownerTag,
    };
  }
  if (rawFrom.toLowerCase().startsWith('peer-remote:')) {
    const remoteTag = rawFrom.slice('peer-remote:'.length).trim() || input.botName;
    return {
      kind: 'relay',
      label: `远程助手 · ${remoteTag}`,
      workerName: remoteTag,
    };
  }
  if (rawFrom.toLowerCase().startsWith('relay:')) {
    const rawWorkerId = rawFrom.slice('relay:'.length).trim();
    let workerTag = rawWorkerId;
    if (workerTag.length > 0 && input.exclusiveHelper?.workerId === workerTag) {
      workerTag = input.exclusiveHelper.displayName.trim() || workerTag;
    }
    if (workerTag.length > 0 && input.relayPending?.workerId === workerTag) {
      workerTag = input.relayPending.displayName.trim() || workerTag;
    }
    if (workerTag.length === 0) {
      workerTag = input.relayPending?.displayName || input.exclusiveHelper?.displayName || '协同节点';
    }
    return {
      kind: 'relay',
      label: `外部 AI · ${workerTag}`,
      workerName: workerTag,
    };
  }
  if ((input.turnChannel ?? '').trim().toLowerCase() === 'relay') {
    const workerTag =
      input.relayPending?.displayName
      ?? input.exclusiveHelper?.displayName
      ?? input.botName;
    return {
      kind: 'relay',
      label: `外部 AI · ${workerTag}`,
      workerName: workerTag,
    };
  }
  if (input.ackRef !== undefined) {
    if (input.ackRef.isExternalRelay) {
      const cleanedSource = input.ackRef.sourceLabel
        .replace(/\s*·\s*外部\s*AI\s*$/iu, '')
        .replace(/^外部\s*AI\s*·\s*/iu, '')
        .trim();
      const workerTag = cleanedSource || input.exclusiveHelper?.displayName || '协同节点';
      return {
        kind: 'relay',
        label: `外部 AI · ${workerTag}`,
        workerName: workerTag,
      };
    }
    return {
      kind: 'internal',
      label: input.botName,
    };
  }
  if (input.allowSessionFallback !== false) {
    if (input.relayPending !== undefined) {
      const workerTag = input.relayPending.displayName.trim() || input.relayPending.workerId;
      return {
        kind: 'relay',
        label: `外部 AI · ${workerTag}`,
        workerName: workerTag,
      };
    }
    if (input.exclusiveHelper !== undefined) {
      const workerTag = input.exclusiveHelper.displayName.trim() || input.exclusiveHelper.workerId;
      return {
        kind: 'relay',
        label: `外部 AI · ${workerTag}`,
        workerName: workerTag,
      };
    }
  }
  return {
    kind: 'internal',
    label: input.botName,
  };
}
