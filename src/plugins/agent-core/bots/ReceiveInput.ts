/**
 * Bots 入站参数规整、权限边界检查与调用树追踪参数构造模块（归属 `agent-core/bots` L11 层）：
 * 为 `BotsService.receiveMessage` 在进入 `spanContext.traceFn` 前完成全部输入校验、机器人与工作区解析及安全检查。
 */
import * as crypto from 'node:crypto';
import * as paramDiff from '../../../utils/ParamDiff.ts';
import * as security from '../../../utils/Security.ts';
import * as access from './Access.ts';
import * as channelInput from './ChannelInput.ts';
import type { DispatchReceiveMessageContext } from './Dispatch.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import * as traceDebug from './TraceDebug.ts';
import type { MessageChannel, ReceiveMessageInput } from './Types.ts';

/** `normalizeReceiveInput` 输出的标准化分派上下文与追踪参数包。 */
export interface NormalizedReceiveInput {
  readonly dispatchCtx: DispatchReceiveMessageContext;    /** 已校验的分派执行上下文 */
  readonly traceParams: Record<string, unknown>;          /** 传入 traceFn 的初始脱敏追踪字段 */
  readonly isDebug: boolean;                              /** 本轮是否具备且启用了调试采集 */
}

/**
 * 校验并规整 `receiveMessage` 入参：清洗文本/附件、验证模型/会话类型/思考强度、解析目标机器人与工作区、
 * 执行 `actor` 归属与白名单纵深防御校验，并组装 `traceFn` 所需的初始追踪参数。
 * @param rt Bots 运行时状态容器。
 * @param input 原始入站消息入参对象。
 * @returns 已规整的分派上下文与追踪参数对象。
 */
export async function normalizeReceiveInput(
  rt: BotsRuntime,
  input: ReceiveMessageInput,
): Promise<NormalizedReceiveInput> {
  //G 入口校验：附件安全规整、非空消息文本（携带附件允许留空自动补全）、模型覆盖与思考强度。
  const normalizedAttachments = channelInput.normalizeChatAttachments(input.attachments);
  const rawCleanText = input.text.trim();
  if (rawCleanText.length === 0 && normalizedAttachments.length === 0) {
    throw new Error('消息文本 text 不能为空');
  }
  let cleanText = rawCleanText;
  if (cleanText.length === 0) {
    cleanText = `用户发送了 ${String(normalizedAttachments.length)} 个附件，请结合附件内容回复。`;
  }

  const overrideModel = channelInput.normalizeModelOverride(input.model);
  const requestedKind = input.kind;
  if (requestedKind !== undefined) {
    sessionCodec.normalizeSessionKind(requestedKind);
  }
  const requestedEffort = sessionCodec.parseThinkingEffort(input.thinkingEffort, true);

  let targetSessionId = `ses_${crypto.randomBytes(4).toString('hex')}`;
  if (input.sessionId !== undefined && input.sessionId.trim().length > 0) {
    targetSessionId = input.sessionId.trim();
  }

  const existingSession = await store.getSession(rt, targetSessionId);
  const memCached = rt.ctx.sessions.get(targetSessionId);
  if (existingSession?.kind === 'guest' || memCached?.row.kind === 'guest' || targetSessionId.startsWith('peer_')) {
    throw new security.SecurityError('SEC-01', 403, 'PeerApi 访客隔离会话禁止经常规对话接口续聊');
  }

  let botLookupKey = input.bot;
  if (botLookupKey === undefined && existingSession !== undefined) {
    botLookupKey = existingSession.botId;
  }

  const bot = rt.getBot(botLookupKey);
  if (bot === undefined) {
    throw new Error(`未找到指定机器人：${String(botLookupKey)}`);
  }

  const memWsRaw = memCached?.getMeta('workspace');
  let defaultWs = bot.workspace;
  if (existingSession !== undefined && existingSession.workspace.trim().length > 0) {
    defaultWs = existingSession.workspace;
  }
  if (typeof existingSession?.meta?.workspace === 'string' && existingSession.meta.workspace.trim().length > 0) {
    defaultWs = existingSession.meta.workspace.trim();
  }
  if (typeof memWsRaw === 'string' && memWsRaw.trim().length > 0) {
    defaultWs = memWsRaw.trim();
  }
  const hasExplicitWorkspace = input.workspace !== undefined && input.workspace.trim().length > 0;
  const wsName = (input.workspace ?? defaultWs).trim();
  const wsInfo = rt.ctx.workspaces.getWorkspace(wsName);
  if (wsInfo === undefined) {
    throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${wsName}`);
  }

  if (input.actor !== undefined) {
    access.assertActorReceiveMessageAllowed(rt, {
      actor: input.actor,
      sessionId: targetSessionId,
      workspace: wsInfo.name,
      existingSession,
      memSession: memCached,
    });
  }

  const sender = (input.from ?? 'anonymous').trim();
  let messageChannel: MessageChannel = input.channel ?? channelInput.resolveChannelFromSender(sender);
  //G R-01：携带 HTTP 鉴权上下文（input.actor）且未显式声明内部渠道时强制视为 http，严禁借伪造 `from: "peer:..."` 绕过 A1 封口。
  if (input.channel === undefined && input.actor !== undefined) {
    messageChannel = 'http';
  }

  let validatedMessageId: string | undefined;
  if (input.messageId !== undefined && input.messageId.trim().length > 0) {
    const cleanMessageId = input.messageId.trim();
    if (!/^msg_[0-9a-f]{12}$/u.test(cleanMessageId)) {
      throw new Error(`非法的消息主键格式 messageId：${cleanMessageId}`);
    }
    validatedMessageId = cleanMessageId;
  }
  let cleanClientMsgId: string | undefined;
  if (input.clientMsgId !== undefined && input.clientMsgId.trim().length > 0) {
    cleanClientMsgId = input.clientMsgId.trim();
  }

  const debugAuthorized = traceDebug.isTraceDebugAuthorized({
    messageChannel,
    sessionId: targetSessionId,
    turnPolicy: input.turnPolicy,
    actor: input.actor,
  });
  const isDebug = debugAuthorized && (paramDiff.isStackDocDebugText(cleanText) || input.debug === true);
  const parsedCmdMatch = /^(?:\/\S+|#\S+)/u.exec(cleanText.trim());
  const memHistoryCount = rt.ctx.sessions.get(targetSessionId)?.messages.length ?? 0;
  let systemPromptCount = 0;
  if (bot.systemPrompt.trim().length > 0) {
    systemPromptCount = 1;
  }
  const safeUserText = paramDiff.redactParamString(cleanText, 2000).text;
  const toolsSvc = rt.ctx.get('tools');
  let availableToolNames: string[] = [];
  if (toolsSvc !== undefined) {
    availableToolNames = toolsSvc
      .listForKind(requestedKind ?? 'front')
      .map((tool) => tool.name)
      .sort();
  }
  const traceParams: Record<string, unknown> = {
    botId: bot.id,
    sessionId: targetSessionId,
    channel: messageChannel,
    workspace: wsInfo.name,
    model: overrideModel ?? bot.model,
    userText: safeUserText,
    userTextPreview: paramDiff.buildRedactedTextPreview(cleanText, 120),
    isDebug,
    historyCount: memHistoryCount,
    toolNames: availableToolNames,
    textLength: cleanText.length,
    attachmentCount: normalizedAttachments.length,
    status: 'running',
    ...(isDebug && {
      systemPromptCount,
      ...(parsedCmdMatch !== null && { parsedCommand: parsedCmdMatch[0] }),
    }),
  };

  return {
    dispatchCtx: {
      input,
      cleanText,
      normalizedAttachments,
      overrideModel,
      requestedKind,
      requestedEffort,
      targetSessionId,
      existingSession,
      bot,
      workspaceName: wsInfo.name,
      hasExplicitWorkspace,
      sender,
      messageChannel,
      validatedMessageId,
      cleanClientMsgId,
    },
    traceParams,
    isDebug,
  };
}
