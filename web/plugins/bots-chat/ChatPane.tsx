/**
 * 积木 AI 右侧主对话区组件：
 * 1. 基于 react-virtuoso 虚拟滚动渲染 Bot 统一连续聊天流（无多余框线，保留全部历史对话并随新消息自动追加）；
 * 2. 支持不阻塞输入框的无限并发连发，新发用户消息进入时间线后即时滚底不等接口返回；
 * 3. 支持「原消息 ↔ 对应回复」双向一键滚跳定位并触发 ~1.8 秒短暂闪烁高亮（多条回复可循环跳转）；
 * 4. 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import type * as approvalApi from '../../core/ApprovalApi.ts';
import * as chatComposerAttachments from '../../shared/ChatComposerAttachments.tsx';
import * as thinkingEffortSelect from '../../shared/ThinkingEffortSelect.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as workspaceJumpHelper from '../../stores/WorkspaceJumpHelper.ts';
import type * as types from '../../types/Types.ts';
import * as attentionFlashUtils from '../../utils/AttentionFlashUtils.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as sessionMapPane from '../session-map/SessionMapPane.tsx';
import * as contextBar from './ChatContextBar.tsx';
import * as welcomeCard from './ChatWelcomeCard.tsx';
import * as messageBubble from './MessageBubble.tsx';
import * as quoteHelper from './ReplyQuoteHelper.tsx';
import * as toolApprovalCards from './ToolApprovalCards.tsx';
import * as composerVoiceDock from '../voice/ComposerVoiceDock.tsx';

/** 原消息/回复跳转定位后的短暂闪烁高亮持续时间（毫秒）。 */
const JUMP_HIGHLIGHT_DURATION_MS = 1_800;

/**
 * 虚拟消息列表顶部占位留白（替代容器 padding-top 确保 Virtuoso 高度测量精准）。
 * @returns 顶部留白元素。
 */
function ChatTimelineHead(): react.JSX.Element {
  return <div className="jb-messages-head" />;
}

/**
 * 虚拟消息列表底部占位留白（与输入栏留出呼吸间距）。
 * @returns 底部留白元素。
 */
function ChatTimelineFoot(): react.JSX.Element {
  return <div className="jb-messages-foot" />;
}

/** 模块级 Virtuoso 部件配置（防止渲染重绘导致虚拟列表重建）。 */
const CHAT_VIRTUOSO_PARTS: virtuoso.Components<types.ChatStreamEntry> = {
  Header: ChatTimelineHead,
  Footer: ChatTimelineFoot,
};

/** 主对话区组件属性契约。 */
export interface ChatPaneProps {
  /** 右侧机器人配置管理抽屉当前是否展开。 */
  readonly configOpen?: boolean;
  /** 点击顶部机器人头像/名称切换配置抽屉显隐回调。 */
  readonly onToggleConfig?: () => void;
}

/**
 * 渲染主对话舞台、上下文顶栏、Virtuoso 连续流、引用横幅与非阻塞底部输入框。
 * 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 * @param props 可选右侧机器人管理抽屉状态与切换回调。
 * @returns 主对话区 JSX 元素。
 */
export function ChatPane(props: ChatPaneProps): react.JSX.Element {

  //==========================================================
  //  1. 订阅机器人、连续流、执行轨迹与会话地图 Store 状态
  //==========================================================
  /** 底部输入框草稿正文。 */
  const [draft, setDraft] = react.useState<string>('');
  /** 待随消息一并发送的已上传附件队列。 */
  const [pendingAttachments, setPendingAttachments] = react.useState<
    readonly types.UploadedAttachment[]
  >([]);
  /** 当前等待合并发送的引用消息摘要。 */
  const [quotedMsg, setQuotedMsg] = react.useState<types.QuotedMessageRef | null>(null);
  /** 是否显示右下「回到底部」悬浮按钮。 */
  const [showScrollBottom, setShowScrollBottom] = react.useState<boolean>(false);
  /** 对话 CLI 工具执行模式（approve 审核确认 / auto 自动放行）。 */
  const [executionMode, setExecutionMode] = react.useState<approvalApi.ExecutionMode>(
    () => attentionFlashUtils.readExecutionMode(),
  );
  /** 双向跳转短暂高亮状态（entryId 非空时激活 ~1.8s 闪烁）。 */
  const [jumpHighlight, setJumpHighlight] = react.useState<{
    /** 当前闪烁高亮的流条目主键。 */
    readonly entryId: string;
    /** 递增重放脉冲计数。 */
    readonly tick: number;
  }>({ entryId: '', tick: 0 });
  /** Virtuoso 虚拟列表控制句柄引用。 */
  const virtuosoRef = react.useRef<virtuoso.VirtuosoHandle | null>(null);
  /** 标记用户刚触发发送，等待乐观用户消息进入时间线后立即滚底。 */
  const pendingScrollBottomRef = react.useRef<boolean>(false);
  /** 原消息/回复高亮超时清除定时器句柄。 */
  const jumpTimerRef = react.useRef<number | undefined>(undefined);
  /** 同一原消息重复跳向同一目标时的重放动画帧句柄。 */
  const jumpRafRef = react.useRef<number | undefined>(undefined);
  /** 多条回复循环跳转的游标字典（targetEntryId -> 上次跳转下标）。 */
  const replyCycleCursorRef = react.useRef<Map<string, number>>(new Map());
  /** 当前会话内右键引用的摘要到原消息 ID 精确提示字典。 */
  const quoteOriginHintRef = react.useRef<Map<string, string>>(new Map());

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const models = botStoreMod.useBotStore((state) => state.models);
  const tools = botStoreMod.useBotStore((state) => state.tools);
  const selectedBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const selectedModelByBot = botStoreMod.useBotStore((state) => state.selectedModelByBot);
  const selectBotModel = botStoreMod.useBotStore((state) => state.selectBotModel);

  const activeBotId = chatStoreMod.useChatStore((state) => state.activeBotId);
  const timelineEntries = chatStoreMod.useChatStore((state) => state.timelineEntries);
  const runningTurns = chatStoreMod.useChatStore((state) => state.runningTurns);
  const loadingMessages = chatStoreMod.useChatStore((state) => state.loadingMessages);
  const highlightedSessionId = chatStoreMod.useChatStore((state) => state.highlightedSessionId);
  const locateTick = chatStoreMod.useChatStore((state) => state.locateTick);
  const errorMessage = chatStoreMod.useChatStore((state) => state.errorMessage);
  const sendMessage = chatStoreMod.useChatStore((state) => state.sendMessage);
  const stopSessionById = chatStoreMod.useChatStore((state) => state.stopSessionById);

  const workspaceView = mapStoreMod.useMapStore((state) => state.workspaceView);
  const setWorkspaceView = mapStoreMod.useMapStore((state) => state.setWorkspaceView);
  const loadMapSnapshot = mapStoreMod.useMapStore((state) => state.loadMapSnapshot);

  const selectedBot = react.useMemo(() => {
    return bots.find((item) => item.id === selectedBotId);
  }, [bots, selectedBotId]);

  let botName = '默认助手';
  let defaultBotModel = '';
  let botWorkspace = 'default';
  if (selectedBot !== undefined) {
    botName = selectedBot.name;
    defaultBotModel = selectedBot.model;
    botWorkspace = selectedBot.workspace;
  }

  let activeModel = defaultBotModel;
  const savedBotModel = selectedModelByBot[selectedBotId];
  if (typeof savedBotModel === 'string' && savedBotModel.trim().length > 0) {
    activeModel = savedBotModel.trim();
  }

  const modelSpec = react.useMemo(
    () => thinkingEffortSelect.resolveModelReasoningSpec({ models, modelId: activeModel }),
    [models, activeModel],
  );

  let botEffortScope = '';
  if (selectedBotId.trim().length > 0) {
    botEffortScope = `bot:${selectedBotId.trim()}`;
  }
  const { thinkingEffort, setThinkingEffort } = thinkingEffortSelect.useScopedThinkingEffort({
    scopeKey: botEffortScope,
    modelId: activeModel,
    reasoningLevels: modelSpec.reasoningLevels,
    defaultLevel: modelSpec.defaultReasoningLevel,
  });

  //==========================================================
  //  2. 解析激活机器人模型、预建双向跳转索引并处理定位滚底
  //==========================================================
  const runningCount = Object.keys(runningTurns).length;

  const modelOptions = react.useMemo(() => {
    return botAttrUtils.buildModelSelectOptions({
      models,
      defaultModel: defaultBotModel,
      preferredModel: activeModel,
    });
  }, [models, defaultBotModel, activeModel]);

  let selectModelValue: string | undefined;
  if (activeModel.trim().length > 0) {
    selectModelValue = activeModel.trim();
  }

  /** 机器人聊天模式极致纯净：过滤工具返回与纯工具调用中间气泡，仅保留用户消息、运行胶囊与 AI 正文结果。 */
  const visibleEntries = react.useMemo(() => {
    return timelineEntries.filter((item) => {
      if (item.role === 'toolResult') return false;

      if (
        item.role === 'assistant'
        && item.text.trim().length === 0
        && item.turnState !== 'failed'
        && item.turnState !== 'stopped'
      ) {
        return false;
      }
      return true;
    });
  }, [timelineEntries]);

  /** 预先建立「原消息 ↔ 对应回复/引用」双向快速索引映射表。 */
  const replyJumpMaps = react.useMemo(() => {
    return quoteHelper.buildReplyJumpMaps({
      entries: visibleEntries,
      quoteOriginHintByPreview: quoteOriginHintRef.current,
    });
  }, [visibleEntries]);

  const locateTargetIndex = react.useMemo(() => {
    if (highlightedSessionId.length === 0) return -1;

    const userIdx = visibleEntries.findIndex(
      (item) => item.sessionId === highlightedSessionId && item.role === 'user',
    );
    if (userIdx >= 0) return userIdx;

    return visibleEntries.findIndex((item) => item.sessionId === highlightedSessionId);
  }, [visibleEntries, highlightedSessionId]);

  let virtuosoKey = selectedBotId;
  if (activeBotId.length > 0) {
    virtuosoKey = activeBotId;
  }

  react.useEffect(() => {
    return () => {
      if (jumpTimerRef.current !== undefined) {
        window.clearTimeout(jumpTimerRef.current);
      }
      if (jumpRafRef.current !== undefined) {
        window.cancelAnimationFrame(jumpRafRef.current);
      }
    };
  }, []);

  react.useEffect(() => {
    replyCycleCursorRef.current.clear();
    quoteOriginHintRef.current.clear();
    if (jumpTimerRef.current !== undefined) {
      window.clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = undefined;
    }
    if (jumpRafRef.current !== undefined) {
      window.cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = undefined;
    }
    setJumpHighlight({ entryId: '', tick: 0 });
  }, [virtuosoKey]);

  react.useEffect(() => {
    if (workspaceView !== 'chat' || locateTargetIndex < 0) return undefined;

    const rafId = window.requestAnimationFrame(() => {
      if (virtuosoRef.current !== null) {
        virtuosoRef.current.scrollToIndex({ index: locateTargetIndex, align: 'center', behavior: 'smooth' });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [workspaceView, locateTick, locateTargetIndex]);

  /** 监听新发用户消息进入时间线后即刻触发平滑滚底（无需等待服务端返回）。 */
  react.useEffect(() => {
    if (!pendingScrollBottomRef.current || workspaceView !== 'chat') return undefined;
    if (visibleEntries.length === 0) return undefined;

    pendingScrollBottomRef.current = false;
    const rafId = window.requestAnimationFrame(() => {
      if (virtuosoRef.current !== null) {
        virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [workspaceView, visibleEntries]);

  //==========================================================
  //  3. 处理双向滚跳高亮、非阻塞提交发送、引用消息与回到底部控制
  //==========================================================
  /** 立即滚跳至指定流条目并触发 ~1.8 秒闪烁高亮。 */
  const triggerJumpToEntry = react.useCallback(
    (targetEntryId: string): void => {
      const targetIdx = replyJumpMaps.indexByEntryId.get(targetEntryId);
      if (targetIdx === undefined || targetIdx < 0) return;

      if (virtuosoRef.current !== null) {
        virtuosoRef.current.scrollToIndex({ index: targetIdx, align: 'center', behavior: 'smooth' });
      }
      if (jumpTimerRef.current !== undefined) {
        window.clearTimeout(jumpTimerRef.current);
      }
      if (jumpRafRef.current !== undefined) {
        window.cancelAnimationFrame(jumpRafRef.current);
      }

      setJumpHighlight((prev) => {
        if (prev.entryId !== targetEntryId) return { entryId: targetEntryId, tick: prev.tick + 1 };

        jumpRafRef.current = window.requestAnimationFrame(() => {
          jumpRafRef.current = undefined;
          setJumpHighlight((latest) => ({ entryId: targetEntryId, tick: latest.tick + 1 }));
        });
        return { entryId: '', tick: prev.tick };
      });

      jumpTimerRef.current = window.setTimeout(() => {
        jumpTimerRef.current = undefined;
        setJumpHighlight({ entryId: '', tick: 0 });
      }, JUMP_HIGHLIGHT_DURATION_MS);
    },
    [replyJumpMaps],
  );

  /** 从回复/引用条跳回原消息并高亮。 */
  const handleJumpToOrigin = react.useCallback(
    (replyEntryId: string): void => {
      const originId = replyJumpMaps.originIdByReplyId.get(replyEntryId);
      if (originId !== undefined) {
        triggerJumpToEntry(originId);
      }
    },
    [replyJumpMaps, triggerJumpToEntry],
  );

  /** 从原消息跳往对应回复（多条回复时连续点击循环切换）。 */
  const handleJumpToReply = react.useCallback(
    (targetEntryId: string): void => {
      const replyIds = replyJumpMaps.replyIdsByTargetId.get(targetEntryId);
      if (replyIds === undefined || replyIds.length === 0) return;

      let nextCursor = 0;
      const prevCursor = replyCycleCursorRef.current.get(targetEntryId);
      if (prevCursor !== undefined) {
        nextCursor = (prevCursor + 1) % replyIds.length;
      }
      replyCycleCursorRef.current.set(targetEntryId, nextCursor);
      const targetReplyId = replyIds[nextCursor];
      if (targetReplyId !== undefined) {
        triggerJumpToEntry(targetReplyId);
      }
    },
    [replyJumpMaps, triggerJumpToEntry],
  );

  /** 非阻塞提交输入消息（自动拼合附件 Markdown、合并引用前缀、立即清框并触发即时滚底）。 */
  const handleSubmit = async (overrideText?: string): Promise<void> => {
    let clean = '';
    if (overrideText !== undefined) {
      clean = overrideText.trim();
    }
    if (overrideText === undefined) {
      clean = chatComposerAttachments.mergeMessageWithAttachments({
        text: draft,
        attachments: pendingAttachments,
      });
    }
    if (clean.length === 0 || selectedBotId.length === 0) return;

    let finalPayloadText = clean;
    if (overrideText === undefined && quotedMsg !== null) {
      const prefix = quoteHelper.buildQuotedMessagePrefix({ quote: quotedMsg });
      finalPayloadText = `${prefix}${clean}`;
      setQuotedMsg(null);
    }
    if (overrideText === undefined) {
      setDraft('');
      setPendingAttachments([]);
    }
    if (workspaceView === 'chat') {
      pendingScrollBottomRef.current = true;
    }
    const createdId = await sendMessage({
      botId: selectedBotId,
      botName,
      model: activeModel,
      thinkingEffort,
      executionMode,
      text: finalPayloadText,
    });
    if (workspaceView === 'map') {
      if (createdId !== undefined && createdId.length > 0) {
        mapStoreMod.useMapStore.getState().selectNode({ sessionId: createdId });
      }
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    }
  };

  /** 右键引用某条历史或刚发出的消息，并记录精确原消息 ID 提示。 */
  const handleQuoteMessage = react.useCallback((quote: types.QuotedMessageRef): void => {
    const cleaned = quoteHelper.extractQuotePreview({ rawText: quote.preview });
    if (cleaned.length === 0) return;

    quoteOriginHintRef.current.set(cleaned, quote.id);
    setQuotedMsg({ id: quote.id, senderLabel: quote.senderLabel, preview: cleaned });
  }, []);

  /** 点击回到底部按钮平滑滚至消息最末条。 */
  const handleScrollToBottom = (): void => {
    if (virtuosoRef.current !== null) {
      virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
    }
  };

  //==========================================================
  //  4. 渲染上下文顶栏、会话地图或虚拟消息流及底部输入栏
  //==========================================================
  let initialScrollTarget: { readonly index: number | 'LAST'; readonly align: 'center' | 'end' } = {
    index: 'LAST',
    align: 'end',
  };
  if (locateTargetIndex >= 0) {
    initialScrollTarget = { index: locateTargetIndex, align: 'center' };
  }

  return (
    <main className="jb-chat-stage" aria-label="主对话区域">
      <contextBar.ChatContextBar
        botId={selectedBotId}
        botName={botName}
        botWorkspace={botWorkspace}
        tools={tools}
        runningCount={runningCount}
        workspaceView={workspaceView}
        configOpen={props.configOpen === true}
        onToggleConfig={props.onToggleConfig}
        onChangeView={setWorkspaceView}
      />

      {workspaceView === 'map' && <sessionMapPane.SessionMapPane />}

      {workspaceView === 'chat' && (
        <div className="jb-messages-shell" aria-label="虚拟滚动消息区">
          {loadingMessages && (
            <div className="jb-messages-loading-pill" role="status">
              <antd.Spin size="small" />
              <span>正在加载机器人连续对话记录…</span>
            </div>
          )}

          {!loadingMessages && visibleEntries.length === 0 && (
            <div className="jb-welcome-wrap">
              <welcomeCard.ChatWelcomeCard
                botName={botName}
                disabled={selectedBotId.length === 0}
                onSendPrompt={(promptText) => void handleSubmit(promptText)}
              />
            </div>
          )}

          {visibleEntries.length > 0 && (
            <virtuoso.Virtuoso
              key={virtuosoKey}
              ref={virtuosoRef}
              className="jb-virtuoso-list"
              data={visibleEntries}
              components={CHAT_VIRTUOSO_PARTS}
              computeItemKey={(_index, item) => item.id}
              initialTopMostItemIndex={initialScrollTarget}
              followOutput={(isAtBottom) => {
                if (isAtBottom) return 'smooth';

                return false;
              }}
              atBottomThreshold={48}
              atBottomStateChange={(isAtBottom) => setShowScrollBottom(!isAtBottom)}
              increaseViewportBy={600}
              itemContent={(_index, item) => {
                const located = highlightedSessionId.length > 0 && item.sessionId === highlightedSessionId;
                const jumpFlash = jumpHighlight.entryId === item.id && jumpHighlight.tick > 0;
                const itemRunning = item.sessionId.length > 0 && runningTurns[item.sessionId] !== undefined;
                const hasOrigin = replyJumpMaps.originIdByReplyId.has(item.id);
                const replyList = replyJumpMaps.replyIdsByTargetId.get(item.id);
                let replyCount = 0;
                if (replyList !== undefined) {
                  replyCount = replyList.length;
                }
                return (
                  <div className="jb-turn-vrow">
                    <div className="jb-turn-vrow__inner">
                      <messageBubble.MessageBubble
                        entry={item}
                        botName={botName}
                        isLogSelected={false}
                        isLocated={located}
                        isJumpHighlighted={jumpFlash}
                        hasOriginTarget={hasOrigin}
                        replyCount={replyCount}
                        onQuote={handleQuoteMessage}
                        onJumpToOrigin={() => handleJumpToOrigin(item.id)}
                        onJumpToReply={() => handleJumpToReply(item.id)}
                        onInspectLog={(args) =>
                          void workspaceJumpHelper.jumpToWorkspaceSessionTrace({
                            sessionId: args.sessionId,
                            fallbackWorkspaceId: botWorkspace,
                            botId: selectedBotId,
                            model: item.sessionModel,
                            isRunning: itemRunning,
                            viewMode: 'timeline',
                          })
                        }
                        onStopSession={(args) => void stopSessionById(args)}
                      />
                    </div>
                  </div>
                );
              }}
            />
          )}

          {showScrollBottom && timelineEntries.length > 0 && (
            <button
              type="button"
              className="jb-scroll-bottom-btn"
              onClick={handleScrollToBottom}
            >
              <antdIcons.ArrowDownOutlined />
              <span>回到底部</span>
            </button>
          )}
        </div>
      )}

      {errorMessage.length > 0 && (
        <div className="jb-error-banner">
          <antd.Alert type="error" showIcon message="对话执行提示" description={errorMessage} />
        </div>
      )}

      <footer className="jb-composer-wrap">
        <div className="jb-composer-wrap__inner">
          <toolApprovalCards.PendingApprovalCardsBar
            botId={selectedBotId}
            runningCount={runningCount}
            onSwitchedToAuto={() => {
              setExecutionMode('auto');
              attentionFlashUtils.writeExecutionMode({ mode: 'auto' });
            }}
          />
          <chatComposerAttachments.ChatComposerPanel
            draft={draft}
            onChangeDraft={setDraft}
            attachments={pendingAttachments}
            onChangeAttachments={setPendingAttachments}
            disabled={selectedBotId.length === 0}
            placeholder={`向 ${botName} 发送消息（Enter 发送，点 + 或拖拽上传图片/文件，Ctrl+V 贴图）…`}
            ariaLabel="聊天消息输入框"
            topControls={<quoteHelper.ReplyQuoteBar quote={quotedMsg} onClear={() => setQuotedMsg(null)} />}
            voiceSlot={(
              <composerVoiceDock.ComposerVoiceDock
                draft={draft}
                onChangeDraft={setDraft}
                botId={selectedBotId}
                disabled={selectedBotId.length === 0}
              />
            )}
            toolbarExtra={
              <>
                <antd.Select
                  size="small"
                  showSearch={{ optionFilterProp: 'label' }}
                  popupMatchSelectWidth={false}
                  className="jb-composer__model-select"
                  placeholder="选择模型"
                  aria-label="选择当前对话模型"
                  value={selectModelValue}
                  disabled={selectedBotId.length === 0 || modelOptions.length === 0}
                  options={modelOptions}
                  onChange={(val) => {
                    if (typeof val === 'string' && val.trim().length > 0) {
                      selectBotModel({ botId: selectedBotId, model: val.trim() });
                    }
                  }}
                />
                <thinkingEffortSelect.ThinkingEffortSelect
                  value={thinkingEffort}
                  reasoningLevels={modelSpec.reasoningLevels}
                  defaultLevel={modelSpec.defaultReasoningLevel}
                  disabled={selectedBotId.length === 0}
                  onChange={setThinkingEffort}
                />
                <toolApprovalCards.ExecutionModeToggle
                  mode={executionMode}
                  disabled={selectedBotId.length === 0}
                  onChange={({ mode }) => {
                    setExecutionMode(mode);
                    attentionFlashUtils.writeExecutionMode({ mode });
                  }}
                />
              </>
            }
            onSubmit={() => void handleSubmit()}
          />
        </div>
      </footer>
    </main>
  );
}
