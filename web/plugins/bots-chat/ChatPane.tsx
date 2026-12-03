/**
 * 积木 AI 右侧主对话区组件：
 * 1. 基于 react-virtuoso 虚拟滚动渲染 Bot 统一连续聊天流（无多余框线，保留全部历史对话并随新消息自动追加）；
 * 2. 支持不阻塞输入框的无限并发连发，每条跨秒消息产生独立 20 位并发会话并带 Spin + 独立「终止」按钮；
 * 3. 每条消息/回复均关联对应 20 位会话轨迹，并支持从「会话地图」跳转滚动高亮定位。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import type * as types from '../../core/Types.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../session-map/MapStore.ts';
import * as sessionMapPane from '../session-map/SessionMapPane.tsx';
import * as contextBar from './ChatContextBar.tsx';
import * as welcomeCard from './ChatWelcomeCard.tsx';
import * as messageBubble from './MessageBubble.tsx';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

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

/**
 * 渲染主对话舞台、上下文顶栏、Virtuoso 连续流、引用横幅与非阻塞底部输入框。
 * @returns 主对话区 JSX 元素。
 */
export function ChatPane(): react.JSX.Element {
  const [draft, setDraft] = react.useState<string>('');
  const [quotedMsg, setQuotedMsg] = react.useState<types.QuotedMessageRef | null>(null);
  const [showScrollBottom, setShowScrollBottom] = react.useState<boolean>(false);
  const virtuosoRef = react.useRef<virtuoso.VirtuosoHandle | null>(null);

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
  const logDrawerOpen = chatStoreMod.useChatStore((state) => state.logDrawerOpen);
  const logTargetSessionId = chatStoreMod.useChatStore((state) => state.logTargetSessionId);

  const sendMessage = chatStoreMod.useChatStore((state) => state.sendMessage);
  const stopSessionById = chatStoreMod.useChatStore((state) => state.stopSessionById);
  const openSessionLog = chatStoreMod.useChatStore((state) => state.openSessionLog);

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

  const runningCount = Object.keys(runningTurns).length;

  const locateTargetIndex = react.useMemo(() => {
    if (highlightedSessionId.length === 0) return -1;

    const userIdx = timelineEntries.findIndex(
      (item) => item.sessionId === highlightedSessionId && item.role === 'user',
    );
    if (userIdx >= 0) return userIdx;

    return timelineEntries.findIndex((item) => item.sessionId === highlightedSessionId);
  }, [timelineEntries, highlightedSessionId]);

  react.useEffect(() => {
    if (workspaceView !== 'chat' || locateTargetIndex < 0) return undefined;

    const rafId = window.requestAnimationFrame(() => {
      if (virtuosoRef.current !== null) {
        virtuosoRef.current.scrollToIndex({ index: locateTargetIndex, align: 'center', behavior: 'smooth' });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [workspaceView, locateTick, locateTargetIndex]);

  /** 非阻塞提交输入消息（自动合并当前引用回复前缀并立即清框）。 */
  const handleSubmit = async (overrideText?: string): Promise<void> => {
    let rawText = draft;
    if (overrideText !== undefined) {
      rawText = overrideText;
    }
    const clean = rawText.trim();
    if (clean.length === 0 || selectedBotId.length === 0) return;

    let finalPayloadText = clean;
    if (overrideText === undefined && quotedMsg !== null) {
      const prefix = quoteHelper.buildQuotedMessagePrefix({ quote: quotedMsg });
      finalPayloadText = `${prefix}${clean}`;
      setQuotedMsg(null);
    }
    if (overrideText === undefined) {
      setDraft('');
    }
    const createdId = await sendMessage({
      botId: selectedBotId,
      botName,
      model: activeModel,
      text: finalPayloadText,
    });
    if (workspaceView === 'map') {
      if (createdId !== undefined && createdId.length > 0) {
        mapStoreMod.useMapStore.getState().selectNode({ sessionId: createdId });
      }
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    }
    window.requestAnimationFrame(() => {
      if (virtuosoRef.current !== null) {
        virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
      }
    });
  };

  /** 点击引用某条历史或刚发出的消息。 */
  const handleQuoteMessage = react.useCallback((quote: types.QuotedMessageRef): void => {
    const cleaned = quoteHelper.extractQuotePreview({ rawText: quote.preview });
    if (cleaned.length === 0) return;

    setQuotedMsg({ id: quote.id, senderLabel: quote.senderLabel, preview: cleaned });
  }, []);

  /** 点击回到底部按钮平滑滚至消息最末条。 */
  const handleScrollToBottom = (): void => {
    if (virtuosoRef.current !== null) {
      virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
    }
  };

  let initialScrollTarget: { readonly index: number | 'LAST'; readonly align: 'center' | 'end' } = {
    index: 'LAST',
    align: 'end',
  };
  if (locateTargetIndex >= 0) {
    initialScrollTarget = { index: locateTargetIndex, align: 'center' };
  }

  let virtuosoKey = selectedBotId;
  if (activeBotId.length > 0) {
    virtuosoKey = activeBotId;
  }

  return (
    <main className="jb-chat-stage" aria-label="主对话区域">
      <contextBar.ChatContextBar
        botId={selectedBotId}
        botName={botName}
        botWorkspace={botWorkspace}
        selectedModel={activeModel}
        defaultBotModel={defaultBotModel}
        models={models}
        tools={tools}
        runningCount={runningCount}
        workspaceView={workspaceView}
        onChangeModel={(args) => selectBotModel({ botId: selectedBotId, model: args.model })}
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

          {!loadingMessages && timelineEntries.length === 0 && (
            <welcomeCard.ChatWelcomeCard
              botName={botName}
              disabled={selectedBotId.length === 0}
              onSendPrompt={(promptText) => void handleSubmit(promptText)}
            />
          )}

          {timelineEntries.length > 0 && (
            <virtuoso.Virtuoso
              key={virtuosoKey}
              ref={virtuosoRef}
              className="jb-virtuoso-list"
              data={timelineEntries}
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
                const selectedForLog =
                  logDrawerOpen && item.sessionId.length > 0 && item.sessionId === logTargetSessionId;
                const located = highlightedSessionId.length > 0 && item.sessionId === highlightedSessionId;
                return (
                  <div className="jb-turn-vrow">
                    <div className="jb-turn-vrow__inner">
                      <messageBubble.MessageBubble
                        entry={item}
                        botName={botName}
                        isLogSelected={selectedForLog}
                        isLocated={located}
                        onQuote={handleQuoteMessage}
                        onInspectLog={(args) => void openSessionLog(args)}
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
        <quoteHelper.ReplyQuoteBar quote={quotedMsg} onClear={() => setQuotedMsg(null)} />
        <div className="jb-composer">
          <antd.Input.TextArea
            value={draft}
            disabled={selectedBotId.length === 0}
            autoSize={{ minRows: 2, maxRows: 6 }}
            placeholder={`向 ${botName} 发送消息（Enter 立即连发，无需等待上句完成）…`}
            aria-label="聊天消息输入框"
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                void handleSubmit();
              }
            }}
          />
          <div className="jb-composer__foot">
            <span className="jb-composer__hint">
              右键消息可「引用回复」 · 点击「会话 #后8位 · 轨迹」查看执行堆栈 · 支持多会话并发直跑
            </span>
            <span className="jb-composer__actions">
              <antd.Button
                type="primary"
                icon={<antdIcons.SendOutlined />}
                disabled={draft.trim().length === 0 || selectedBotId.length === 0}
                onClick={() => void handleSubmit()}
              >
                发送
              </antd.Button>
            </span>
          </div>
        </div>
      </footer>
    </main>
  );
}
