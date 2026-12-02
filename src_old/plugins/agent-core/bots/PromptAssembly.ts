/**
 * Bots 关口一提示词装配与活跃窗口模块（归属 `agent-core/bots` L6 层）：
 * 负责 `session/before-model` 前置钩子逻辑：访客物理隔离沙箱、磁盘基因包与 Harness 身份词拼装、
 * 默认 100 条活跃滚动窗口、附件上下文注入、工具可见性裁切、前台思考封顶、运行时自知及调试快照采集。
 */
import * as crypto from 'node:crypto';
import type { ChatRequest } from '../../../Sessions.ts';
import * as botIngressMod from '../BotIngress.ts';
import * as genesMod from '../Genes.ts';
import * as harnessPromptMod from '../HarnessPrompt.ts';
import * as turnPolicyMod from '../TurnPolicy.ts';
import * as channelInput from './ChannelInput.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import * as types from './Types.ts';

/**
 * 关口一（前置优先）处理器：先于 `contextFit` 与 `modelPi` 组装系统词、活跃窗口、附件上下文、工具边界与运行时自知。
 * @param rt Bots 运行时状态容器。
 * @param req 模型调用前的可变请求载荷。
 */
export async function applyBeforeModelGate(rt: BotsRuntime, req: ChatRequest): Promise<void> {
  const sid = req.session.row.id;
  const isGuestPeer = req.session.row.kind === 'guest' || rt.activeGuestPeerSessions.has(sid);
  if (isGuestPeer) {
    //G PeerApi 访客物理隔离守卫：清空全量工具清单、禁止加载宿主基因/路径自知、仅保留防泄露客服护栏。
    req.tools.length = 0;
    req.system.length = 0;
    const guestBotId = rt.activeTurnBotIds.get(sid) ?? 'default';
    const guestBot = rt.getBot(guestBotId);
    const guestHarnessEnabled = harnessPromptMod.isHarnessBasePromptEnabledForBot({
      rawBots: rt.ctx.resources.config.raw.bots,
      botId: guestBot?.id ?? guestBotId,
      botName: guestBot?.name,
    });
    if (guestHarnessEnabled) {
      req.system.push(harnessPromptMod.DEEPSEEK_HARNESS_BASE_PROMPT);
    }
    req.system.push(channelInput.PEER_GUEST_GUARD_SYSTEM_PROMPT);
    const resolvedGuestPrompt = harnessPromptMod.resolveBotConfiguredSystemPrompt({
      dataDir: rt.ctx.resources.root,
      botId: guestBot?.id ?? guestBotId,
      botName: guestBot?.name,
      fallbackInlinePrompt: rt.activeGuestRawPrompts.get(sid) ?? rt.sessionPrompts.get(sid) ?? '',
      rawBots: rt.ctx.resources.config.raw.bots,
    });
    const safeBotPrompt = channelInput.sanitizeGuestPeerText(resolvedGuestPrompt.text);
    if (safeBotPrompt.length > 0) {
      req.system.push(safeBotPrompt);
    }
    if (guestBot !== undefined) {
      req.botId = guestBot.id;
      if (
        guestBot.fallbackModels !== undefined
        && guestBot.fallbackModels.length > 0
        && (req.model === guestBot.model || req.model.length === 0)
      ) {
        req.fallbackModels = [...guestBot.fallbackModels];
      }
    }
    const guestWindowLimit = botIngressMod.resolveActiveWindowLimit({
      ctx: rt.ctx,
      botId: guestBotId,
      session: req.session,
      pluginRawConfig: rt.pluginRawConfig,
      defaultLimit: types.DEFAULT_RECENT_MESSAGES_LIMIT,
    });
    botIngressMod.applyActiveMessageWindow(req.messages, guestWindowLimit);
    return;
  }

  const storedSession = await store.getSession(rt, sid);
  const prompt = rt.sessionPrompts.get(sid);
  const brief = req.session.getMeta<unknown>('brief');
  const activeBotId = rt.activeTurnBotIds.get(sid) ?? storedSession?.botId ?? rt.getBot()?.id ?? 'default';
  const matchedBot = rt.getBot(activeBotId) ?? rt.getBot(storedSession?.botId);
  if (matchedBot !== undefined) {
    req.botId = matchedBot.id;
    if (
      matchedBot.fallbackModels !== undefined
      && matchedBot.fallbackModels.length > 0
      && (req.model === matchedBot.model || req.model.length === 0)
    ) {
      req.fallbackModels = [...matchedBot.fallbackModels];
    }
  }

  //M 1. 加载或复用本轮磁盘基因包（USER.md / 公共与个性 MEMORY.md / SOUL.md / SKILLS），缺失时优雅降级。
  const turnPolicy = rt.activeTurnPolicies.get(sid) ?? turnPolicyMod.readSessionTurnPolicy(req.session);
  const allowPrivateContext = turnPolicy === undefined || turnPolicy.privateContext;
  const isGuestTurnPolicy = turnPolicy?.role === 'guest';
  const genesSvc = genesMod.mountGenes({ ctx: rt.ctx });
  let geneBundle = rt.turnGeneBundles.get(sid);
  if (geneBundle === undefined) {
    geneBundle = genesSvc.loadBotGenes({ botId: activeBotId });
  }

  //M 2. 解析 DeepSeek Harness 基础身份词与 Bot 磁盘/内联系统提示词（自动与 bots/<botId>/SOUL.md 去重）。
  const harnessBaseEnabled = harnessPromptMod.isHarnessBasePromptEnabledForBot({
    rawBots: rt.ctx.resources.config.raw.bots,
    botId: matchedBot?.id ?? activeBotId,
    botName: matchedBot?.name,
  });
  let harnessBasePromptText = '';
  if (harnessBaseEnabled) {
    harnessBasePromptText = harnessPromptMod.DEEPSEEK_HARNESS_BASE_PROMPT;
  }

  const resolvedBotPrompt = harnessPromptMod.resolveBotConfiguredSystemPrompt({
    dataDir: rt.ctx.resources.root,
    botId: matchedBot?.id ?? activeBotId,
    botName: matchedBot?.name,
    fallbackInlinePrompt: prompt ?? matchedBot?.systemPrompt ?? '',
    rawBots: rt.ctx.resources.config.raw.bots,
  });
  const isSameAsGeneSoulFile =
    resolvedBotPrompt.realFilePath !== undefined
    && geneBundle.soulFilePath !== undefined
    && resolvedBotPrompt.realFilePath === geneBundle.soulFilePath;
  const isDuplicateSoulContent =
    resolvedBotPrompt.text.length > 0
    && geneBundle.soulText.trim().length > 0
    && resolvedBotPrompt.text.trim() === geneBundle.soulText.trim();
  let effectiveBotPromptText = resolvedBotPrompt.text;
  if (isSameAsGeneSoulFile || isDuplicateSoulContent) {
    effectiveBotPromptText = '';
  }

  //M 3. 确定性拼装系统提示词（接入 ContextFit.assemblePrompt 保持前缀稳定，无 ContextFit 时零污染 meta）。
  const hasBotPersona = effectiveBotPromptText.length > 0 || geneBundle.soulText.length > 0;
  const isManagedBotTurn = rt.activeTurnChannels.has(sid);
  const includeCompanionGuide = hasBotPersona || isManagedBotTurn || geneBundle.hasGeneDocs;
  const soulSections: string[] = [];
  if (effectiveBotPromptText.length > 0) {
    soulSections.push(effectiveBotPromptText);
  }
  if (geneBundle.soulText.length > 0) {
    soulSections.push(geneBundle.soulText);
  }
  if (includeCompanionGuide) {
    soulSections.push(geneBundle.companionGuide);
  }
  const combinedSoulText = soulSections.join('\n\n');

  let visibleChangeNotices: readonly string[] = geneBundle.changeNotices;
  let effectiveUserAndMemoryText = geneBundle.combinedUserAndMemoryText;
  let effectiveGenePrefix = geneBundle.stablePrefix;
  if (!allowPrivateContext) {
    visibleChangeNotices = geneBundle.changeNotices.filter(
      (noticeText) => !turnPolicyMod.isPrivateGeneNotice(noticeText),
    );
    effectiveUserAndMemoryText = '';
    effectiveGenePrefix = geneBundle.publicStablePrefix;
  }

  const contextFitSvc = rt.ctx.get('contextFit');
  if (contextFitSvc !== undefined) {
    const dynamicTailBlocks = visibleChangeNotices.map((noticeText, idx) => ({
      id: `gene_change_${String(idx + 1)}`,
      source: 'genes',
      content: noticeText,
      kind: 'custom' as const,
    }));
    const assembled = contextFitSvc.assemblePrompt({
      sessionMeta: req.session.row.meta,
      harnessBasePrompt: harnessBasePromptText,
      soulText: combinedSoulText,
      userText: effectiveUserAndMemoryText,
      skillCatalog: geneBundle.skillCatalog,
      tools: req.tools,
      dynamicTailBlocks,
      sessionId: sid,
    });
    if (assembled.systemPrefix.length > 0 && !req.system.includes(assembled.systemPrefix)) {
      req.system.push(assembled.systemPrefix);
    }
    if (assembled.tailText.length > 0 && !req.system.includes(assembled.tailText)) {
      req.system.push(assembled.tailText);
    }
  }
  if (contextFitSvc === undefined) {
    if (harnessBasePromptText.length > 0 && !req.system.includes(harnessBasePromptText)) {
      req.system.push(harnessBasePromptText);
    }
    if (effectiveBotPromptText.length > 0 && !req.system.includes(effectiveBotPromptText)) {
      req.system.push(effectiveBotPromptText);
    }
    if (effectiveGenePrefix.length > 0 && !req.system.includes(effectiveGenePrefix)) {
      req.system.push(effectiveGenePrefix);
    }
    if (includeCompanionGuide && !req.system.includes(geneBundle.companionGuide)) {
      req.system.push(geneBundle.companionGuide);
    }
    for (const notice of visibleChangeNotices) {
      if (!req.system.includes(notice)) {
        req.system.push(notice);
      }
    }
  }

  if (typeof brief === 'string' && brief.trim().length > 0) {
    const briefBlock = `[分叉任务简报]\n${brief.trim()}`;
    if (!req.system.includes(briefBlock)) {
      req.system.push(briefBlock);
    }
  }

  //M 3. 应用默认 100 条活跃消息滚动窗口（仅截断发往模型的 req.messages 副本，全量轨迹保留在 DB 与 MD 留档）。
  const activeWindowLimit = botIngressMod.resolveActiveWindowLimit({
    ctx: rt.ctx,
    botId: activeBotId,
    session: req.session,
    pluginRawConfig: rt.pluginRawConfig,
    defaultLimit: types.DEFAULT_RECENT_MESSAGES_LIMIT,
  });
  botIngressMod.applyActiveMessageWindow(req.messages, activeWindowLimit);

  //M 4. 将附带附件的 user 消息上下文安全注入本轮发往大模型的 req.messages 副本（不污染持久化原文本）。
  for (let msgIdx = 0; msgIdx < req.messages.length; msgIdx += 1) {
    const msgEntry = req.messages[msgIdx];
    if (msgEntry.role !== 'user' || msgEntry.attachments === undefined || msgEntry.attachments.length === 0) {
      continue;
    }
    const attachmentContext = channelInput.formatAttachmentsForModel(msgEntry.attachments);
    if (attachmentContext.length === 0) {
      continue;
    }
    let enrichedText = attachmentContext;
    if (msgEntry.text.length > 0) {
      enrichedText = `${msgEntry.text}\n\n${attachmentContext}`;
    }
    req.messages[msgIdx] = {
      ...msgEntry,
      text: enrichedText,
    };
  }

  //G 5. 非分叉且非后台的常规前台会话隐藏 read_session_history；未安装技能时同步隐藏 load_skill 保持基线纯净。
  if (req.session.row.kind === 'front' && !rt.forkedSessionIds.has(sid) && brief === undefined) {
    const toolIdx = req.tools.findIndex((tool) => tool.name === 'read_session_history');
    if (toolIdx >= 0) {
      req.tools.splice(toolIdx, 1);
    }
  }
  if (!geneBundle.hasSkills) {
    const loadSkillIdx = req.tools.findIndex((tool) => tool.name === 'load_skill');
    if (loadSkillIdx >= 0) {
      req.tools.splice(loadSkillIdx, 1);
    }
  }
  //G Spec #2 P0：非主人 guest 轮次剥离所有高危/主人工具（如 run_command、write_file、send_desktop_notify、memory_invalidate 等）。
  if (isGuestTurnPolicy) {
    turnPolicyMod.filterToolsForTurnPolicy({ tools: req.tools, policy: turnPolicy });
  }

  if (req.session.row.kind === 'front') {
    const wasClamped = sessionCodec.guardFrontSessionMeta(req.session.row.meta);
    if (wasClamped) {
      rt.clampedThinkingSessions.add(sid);
      rt.autoThinkingSessions.delete(sid);
    }
  }

  //M 6. 关口一运行时环境自知注入：紧随系统提示词追加真实模型、思考强度、工作区清单与飞书纯文本约束。
  const hasRuntimeBrief = req.system.some((entry) => entry.startsWith('[运行时环境自知]'));
  if (!hasRuntimeBrief) {
    const runtimeLines: string[] = ['[运行时环境自知]'];
    let botLabel = storedSession?.botId ?? '未绑定';
    if (matchedBot !== undefined) {
      botLabel = `${matchedBot.name} (${matchedBot.id})`;
    }
    runtimeLines.push(`- 当前机器人：${botLabel}`);

    let activeModel = req.model;
    if (activeModel.length === 0) {
      activeModel = req.session.row.model;
    }
    runtimeLines.push(`- 当前运行模型：${activeModel}`);

    const metaRecord = req.session.row.meta as Record<string, unknown>;
    let thinkingLabel = 'default';
    if (typeof metaRecord.thinkingEffort === 'string' && metaRecord.thinkingEffort.length > 0) {
      thinkingLabel = metaRecord.thinkingEffort;
    }
    if (typeof metaRecord.maxThinkingEffort === 'string' && metaRecord.maxThinkingEffort.length > 0) {
      thinkingLabel = `${thinkingLabel} (上限 ${metaRecord.maxThinkingEffort})`;
    }
    runtimeLines.push(`- 当前思考强度：${thinkingLabel}`);

    let currentWs = storedSession?.workspace ?? 'default';
    const metaWs = req.session.getMeta('workspace');
    if (typeof metaWs === 'string' && metaWs.trim().length > 0) {
      currentWs = metaWs.trim();
    }
    if (currentWs.length === 0) {
      currentWs = 'default';
    }
    if (isGuestTurnPolicy) {
      runtimeLines.push(
        '- 当前权限边界：非主人访客模式（仅限只读问答与当前作用域记忆检索，严禁泄露宿主机路径、主人私有画像或执行本机命令/文件操作）',
      );
    }
    if (!isGuestTurnPolicy) {
      const allWorkspaces = rt.ctx.workspaces.listWorkspaces().map((ws) => ws.name);
      runtimeLines.push(
        `- 已绑定当前工作区：${currentWs}（已绑定该工作区，调用 read_file/write_file/list_dir/search_files `
          + '文件工具时只需传工作区内相对路径，如 "index.html"、"docs/readme.md"，严禁传绝对路径或盘符；'
          + `全部已登记工作区：${allWorkspaces.join(', ')}；可随时用 list_workspaces 查看、`
          + 'create_workspace 创建并自动绑定、use_workspace 切换，或显式传 workspace 参数指定）',
      );
    }

    const activeTurnChannel = rt.activeTurnChannels.get(sid);
    if (channelInput.isFeishuSessionId(sid) || activeTurnChannel === 'feishu') {
      runtimeLines.push(
        '- 当前渠道：飞书文本聊天（严禁输出 **、###、反引号等任何 Markdown 符号，直接用清晰分段纯文本回复）',
      );
    }
    req.system.push(runtimeLines.join('\n'));
  }

  //M 7. 本轮开启行内调试追踪时，记录关口一真实模型、思考强度、工作区与系统词 12 位 MD5 指纹。
  if (rt.activeDebugSessions.has(sid)) {
    let debugModel = req.model;
    if (debugModel.length === 0) {
      debugModel = req.session.row.model;
    }
    const debugMeta = req.session.row.meta;
    let debugThinking = 'default';
    if (typeof debugMeta.thinkingEffort === 'string' && debugMeta.thinkingEffort.length > 0) {
      debugThinking = debugMeta.thinkingEffort;
    }
    if (typeof debugMeta.maxThinkingEffort === 'string' && debugMeta.maxThinkingEffort.length > 0) {
      debugThinking = `${debugThinking} (上限 ${debugMeta.maxThinkingEffort})`;
    }
    let debugWorkspace = 'default';
    const metaWsVal = req.session.getMeta('workspace');
    if (typeof metaWsVal === 'string' && metaWsVal.trim().length > 0) {
      debugWorkspace = metaWsVal.trim();
    }
    const cachedWs = storedSession?.workspace.trim() ?? '';
    if (debugWorkspace === 'default' && cachedWs.length > 0) {
      debugWorkspace = cachedWs;
    }
    const systemMd5 = crypto
      .createHash('md5')
      .update(req.system.join('\n\n'), 'utf8')
      .digest('hex')
      .slice(0, 12);
    rt.turnDebugSnapshots.set(sid, {
      model: debugModel,
      thinkingLabel: debugThinking,
      workspace: debugWorkspace,
      systemMd5,
    });
  }
}
