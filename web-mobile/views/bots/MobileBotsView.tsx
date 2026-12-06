/**
 * 积木 AI 独立手机端「机器人」全屏对话主视图组件：
 * 1. 顶部机器人上下文栏：点击 Bot 头像+名称唤起底部切换抽屉，点击紧凑模型胶囊切换模型，⚙️ 唤起全屏管理抽屉；
 * 2. Virtuoso 虚拟连续聊天流：界面极致纯净，仅渲染用户问答、最终助手正文、内嵌触控 SVG 画布、双向引用与 32px 运行胶囊；
 * 3. 长按消息或点击 ⋯ 弹出底部快捷菜单（引用回复 / 复制全文 / 查看轨迹直达工作区与 5 层树形轨迹）；
 * 4. 挂载方：web-mobile/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import * as composerAttachments from '../../shared/MobileComposerAttachments.tsx';
import * as richTextEditor from '../../shared/MobileRichTextEditor.tsx';
import * as botStore from '../../stores/BotStore.ts';
import * as chatStore from '../../stores/ChatStore.ts';
import * as jumpHelper from '../../stores/JumpHelper.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as adminDrawer from './MobileBotAdminDrawer.tsx';
import * as botPickers from './MobileBotPickers.tsx';
import * as messageBubble from './MobileMessageBubble.tsx';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

/** 原消息/回复跳转定位后的短暂闪烁高亮持续时间（毫秒）。 */
const JUMP_HIGHLIGHT_DURATION_MS = 1_800;

/** 手机端欢迎区一键体验示例指令。 */
const SAMPLE_PROMPTS: readonly string[] = [
  '帮我用思维导图梳理当前工作区目标与关键步骤',
  '总结我目前未完成的工作清单优先级',
];

/** 虚拟列表顶部留白占位。 */
function MobileChatTimelineHead(): react.JSX.Element {
  return <div className="jb-m-messages-head" />;
}

/** 虚拟列表底部留白占位。 */
function MobileChatTimelineFoot(): react.JSX.Element {
  return <div className="jb-m-messages-foot" />;
}

/** 模块级 Virtuoso 部件配置（防列表重建）。 */
const MOBILE_CHAT_PARTS: virtuoso.Components<types.ChatStreamEntry> = {
  Header: MobileChatTimelineHead,
  Footer: MobileChatTimelineFoot,
};

/**
 * 渲染手机端「机器人」全屏对话页面。
 * 挂载方：web-mobile/App.tsx。
 * @returns 机器人对话页 JSX 元素。
 */
export function MobileBotsView(): react.JSX.Element {
  //==========================================================
  //  1. 订阅机器人与聊天流 Store 状态并管理手机端抽屉/引用/高亮态
  //==========================================================
  const [draft, setDraft] = react.useState<string>('');
  const [quotedMsg, setQuotedMsg] = react.useState<types.QuotedMessageRef | null>(null);
  const [botPickerOpen, setBotPickerOpen] = react.useState<boolean>(false);
  const [modelPickerOpen, setModelPickerOpen] = react.useState<boolean>(false);
  const [adminDrawerOpen, setAdminDrawerOpen] = react.useState<boolean>(false);
  const [showScrollBottom, setShowScrollBottom] = react.useState<boolean>(false);
  const [actionTarget, setActionTarget] = react.useState<messageBubble.MobileMessageActionTarget | null>(null);
  const [jumpHighlight, setJumpHighlight] = react.useState<{
    readonly entryId: string;
    readonly tick: number;
  }>({ entryId: '', tick: 0 });

  const virtuosoRef = react.useRef<virtuoso.VirtuosoHandle | null>(null);
  const pendingScrollBottomRef = react.useRef<boolean>(false);
  const jumpTimerRef = react.useRef<number | undefined>(undefined);
  const jumpRafRef = react.useRef<number | undefined>(undefined);
  const replyCycleCursorRef = react.useRef<Map<string, number>>(new Map());
  const quoteOriginHintRef = react.useRef<Map<string, string>>(new Map());

  const bots = botStore.useBotStore((state) => state.bots);
  const models = botStore.useBotStore((state) => state.models);
  const selectedBotId = botStore.useBotStore((state) => state.selectedBotId);
  const selectedModelByBot = botStore.useBotStore((state) => state.selectedModelByBot);
  const selectBotModel = botStore.useBotStore((state) => state.selectBotModel);

  const activeBotId = chatStore.useChatStore((state) => state.activeBotId);
  const timelineEntries = chatStore.useChatStore((state) => state.timelineEntries);
  const runningTurns = chatStore.useChatStore((state) => state.runningTurns);
  const loadingMessages = chatStore.useChatStore((state) => state.loadingMessages);
  const errorMessage = chatStore.useChatStore((state) => state.errorMessage);
  const sendMessage = chatStore.useChatStore((state) => state.sendMessage);
  const stopSessionById = chatStore.useChatStore((state) => state.stopSessionById);

  const composerAtt = composerAttachments.useComposerAttachments({
    disabled: selectedBotId.length === 0,
  });

  //==========================================================
  //  2. 解析激活机器人模型、预建双向跳转索引与滚底控制
  //==========================================================
  const selectedBot = react.useMemo(() => {
    return bots.find((item) => item.id === selectedBotId);
  }, [bots, selectedBotId]);

  let botName = '默认助手';
  let defaultBotModel = '';
  let botWorkspace = 'default';
  if (selectedBot !== undefined) {
    botName = selectedBot.name;
    defaultBotModel = selectedBot.model;
    botWorkspace = selectedBot.workspace || 'default';
  }

  let activeModel = defaultBotModel;
  const savedBotModel = selectedModelByBot[selectedBotId];
  if (typeof savedBotModel === 'string' && savedBotModel.trim().length > 0) {
    activeModel = savedBotModel.trim();
  }

  const runningCount = Object.keys(runningTurns).length;

  const replyJumpMaps = react.useMemo(() => {
    return quoteHelper.buildReplyJumpMaps({
      entries: timelineEntries,
      quoteOriginHintByPreview: quoteOriginHintRef.current,
    });
  }, [timelineEntries]);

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
    setQuotedMsg(null);
    setActionTarget(null);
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
    if (!pendingScrollBottomRef.current || timelineEntries.length === 0) return undefined;

    pendingScrollBottomRef.current = false;
    const rafId = window.requestAnimationFrame(() => {
      if (virtuosoRef.current !== null) {
        virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [timelineEntries]);

  //==========================================================
  //  3. 处理双向滚跳高亮、发送消息、快捷操作与轨迹直跳
  //==========================================================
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

  const handleJumpToOrigin = react.useCallback(
    (replyEntryId: string): void => {
      const originId = replyJumpMaps.originIdByReplyId.get(replyEntryId);
      if (originId !== undefined) {
        triggerJumpToEntry(originId);
      }
    },
    [replyJumpMaps, triggerJumpToEntry],
  );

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

  const handleSubmit = async (overrideText?: string): Promise<void> => {
    let clean = '';
    if (overrideText !== undefined) {
      clean = overrideText.trim();
    }
    if (overrideText === undefined) {
      if (composerAtt.uploadingCount > 0) return;

      clean = composerAttachments.composeMessageWithAttachments({
        text: draft,
        attachments: composerAtt.pendingAttachments,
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
      composerAtt.clearAttachments();
    }
    pendingScrollBottomRef.current = true;

    let modelArg: string | undefined;
    if (activeModel.trim().length > 0) {
      modelArg = activeModel.trim();
    }

    await sendMessage({
      botId: selectedBotId,
      botName,
      model: modelArg,
      text: finalPayloadText,
    });
  };

  const handleInspectTrace = (input: {
    readonly sessionId: string;
    readonly model?: string;
    readonly isRunning?: boolean;
  }): void => {
    jumpHelper.jumpToWorkspaceSessionTrace({
      sessionId: input.sessionId,
      workspaceId: botWorkspace,
      botId: selectedBotId,
      model: input.model,
      isRunning: input.isRunning,
      openTrace: true,
    });
  };

  //==========================================================
  //  4. 渲染机器人上下文栏、消息流、吸底输入框与快捷菜单抽屉
  //==========================================================
  const initialChar = botName.trim().slice(0, 1);
  let avatarChar = '机';
  if (initialChar.length > 0) {
    avatarChar = initialChar;
  }
  const hasDraftOrFiles = draft.trim().length > 0 || composerAtt.pendingAttachments.length > 0;
  const canSend = hasDraftOrFiles && selectedBotId.length > 0 && composerAtt.uploadingCount === 0;

  return (
    <section className="jb-m-bots-view" aria-label="机器人对话视图">
      <div className="jb-m-bots-contextbar">
        <button
          type="button"
          className="jb-m-bot-pill"
          aria-label="切换对话机器人"
          onClick={() => setBotPickerOpen(true)}
        >
          <span className="jb-m-bot-pill__avatar" aria-hidden="true">
            {avatarChar}
          </span>
          <span className="jb-m-bot-pill__name">{botName}</span>
          {runningCount > 0 && (
            <span className="jb-m-bot-pill__run">{String(runningCount)} 并发</span>
          )}
          <antdIcons.DownOutlined className="jb-m-bot-pill__caret" />
        </button>

        <div className="jb-m-bots-contextbar__right">
          <button
            type="button"
            className="jb-m-model-pill"
            aria-label="切换对话模型"
            onClick={() => setModelPickerOpen(true)}
          >
            <antdIcons.ApiOutlined />
            <span>{formatUtils.formatCompactModelName({ model: activeModel })}</span>
            <antdIcons.DownOutlined />
          </button>

          <button
            type="button"
            className="jb-m-icon-btn"
            aria-label="打开机器人管理配置"
            title="机器人配置与定时任务"
            onClick={() => setAdminDrawerOpen(true)}
          >
            <antdIcons.SettingOutlined />
          </button>
        </div>
      </div>

      {errorMessage.length > 0 && (
        <div className="jb-m-alert-wrap">
          <antd.Alert type="error" showIcon message={errorMessage} />
        </div>
      )}

      <div className="jb-m-bots-stream-wrap">
        {loadingMessages && timelineEntries.length === 0 && (
          <div className="jb-m-center-state">
            <antd.Spin size="small" />
            <span>正在加载历史对话记录…</span>
          </div>
        )}

        {!loadingMessages && timelineEntries.length === 0 && (
          <div className="jb-m-welcome">
            <div className="jb-m-welcome__avatar">{avatarChar}</div>
            <h2 className="jb-m-welcome__title">{botName}</h2>
            <p className="jb-m-welcome__desc">
              默认工作区 <code>{botWorkspace}</code> · 支持并发对话与内嵌触控导图画布，点「轨迹」可直达工作区查看完整工具过程。
            </p>
            <div className="jb-m-welcome__prompts">
              {SAMPLE_PROMPTS.map((promptText) => (
                <button
                  key={promptText}
                  type="button"
                  className="jb-m-welcome__chip"
                  onClick={() => void handleSubmit(promptText)}
                >
                  <antdIcons.ThunderboltOutlined />
                  <span>{promptText}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {timelineEntries.length > 0 && (
          <virtuoso.Virtuoso<types.ChatStreamEntry>
            key={virtuosoKey}
            ref={virtuosoRef}
            className="jb-m-virtuoso"
            data={timelineEntries}
            components={MOBILE_CHAT_PARTS}
            computeItemKey={(_idx, item) => item.id}
            initialTopMostItemIndex={timelineEntries.length - 1}
            followOutput="smooth"
            atBottomThreshold={48}
            atBottomStateChange={(atBottom) => setShowScrollBottom(!atBottom)}
            itemContent={(_idx, entry) => {
              const hasOriginTarget = replyJumpMaps.originIdByReplyId.has(entry.id);
              const replyList = replyJumpMaps.replyIdsByTargetId.get(entry.id);
              let replyCount = 0;
              if (replyList !== undefined) {
                replyCount = replyList.length;
              }
              return (
                <messageBubble.MobileMessageBubble
                  entry={entry}
                  botName={botName}
                  isJumpHighlighted={jumpHighlight.entryId === entry.id}
                  hasOriginTarget={hasOriginTarget}
                  replyCount={replyCount}
                  onJumpToOrigin={() => handleJumpToOrigin(entry.id)}
                  onJumpToReply={() => handleJumpToReply(entry.id)}
                  onOpenActions={(target) => setActionTarget(target)}
                  onInspectLog={handleInspectTrace}
                  onStopSession={(stopIn) => void stopSessionById({ sessionId: stopIn.sessionId })}
                />
              );
            }}
          />
        )}

        {showScrollBottom && timelineEntries.length > 0 && (
          <button
            type="button"
            className="jb-m-scroll-bottom-btn"
            aria-label="回到底部最新消息"
            onClick={() => {
              if (virtuosoRef.current !== null) {
                virtuosoRef.current.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
              }
            }}
          >
            <antdIcons.VerticalAlignBottomOutlined />
          </button>
        )}
      </div>

      <footer className="jb-m-composer">
        <quoteHelper.ReplyQuoteBar
          quote={quotedMsg}
          onClear={() => setQuotedMsg(null)}
        />
        <composerAttachments.MobileComposerPendingStrip
          attachments={composerAtt.pendingAttachments}
          uploadingCount={composerAtt.uploadingCount}
          onRemove={composerAtt.removeAttachment}
        />

        {!composerAtt.richTextMode && (
          <div className="jb-m-composer__row">
            <composerAttachments.MobileComposerLeftActions
              disabled={selectedBotId.length === 0}
              richTextMode={false}
              onToggleRichText={() => composerAtt.setRichTextMode(true)}
              onPickFiles={(files) => void composerAtt.uploadFiles(files)}
            />
            <antd.Input.TextArea
              className="jb-m-composer__input"
              autoSize={{ minRows: 1, maxRows: 5 }}
              placeholder={`向 ${botName} 发送消息…`}
              value={draft}
              onChange={(ev) => setDraft(ev.target.value)}
              onPaste={composerAtt.handlePaste}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
                  ev.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            <antd.Button
              type="primary"
              className="jb-m-composer__send"
              disabled={!canSend}
              icon={<antdIcons.SendOutlined />}
              aria-label="发送消息"
              onClick={() => void handleSubmit()}
            />
          </div>
        )}

        {composerAtt.richTextMode && (
          <div className="jb-m-composer-rte-box">
            <richTextEditor.MobileRichTextEditor
              compact
              disabled={selectedBotId.length === 0}
              value={draft}
              placeholder={`向 ${botName} 编写富文本、传图或挂附件…`}
              onChange={setDraft}
            />
            <div className="jb-m-composer-rte-box__foot">
              <composerAttachments.MobileComposerLeftActions
                disabled={selectedBotId.length === 0}
                richTextMode
                onToggleRichText={() => composerAtt.setRichTextMode(false)}
                onPickFiles={(files) => void composerAtt.uploadFiles(files)}
              />
              <antd.Button
                type="primary"
                className="jb-m-composer__send"
                disabled={!canSend}
                icon={<antdIcons.SendOutlined />}
                aria-label="发送消息"
                onClick={() => void handleSubmit()}
              />
            </div>
          </div>
        )}
      </footer>

      <botPickers.BotPickerSheet
        open={botPickerOpen}
        bots={bots}
        selectedBotId={selectedBotId}
        onClose={() => setBotPickerOpen(false)}
        onSelectBot={(nextBotId) => chatStore.switchActiveBot({ botId: nextBotId })}
      />

      <botPickers.ModelPickerSheet
        open={modelPickerOpen}
        models={models}
        activeModel={activeModel}
        defaultModel={defaultBotModel}
        onClose={() => setModelPickerOpen(false)}
        onSelectModel={(nextModel) => {
          if (selectedBotId.length > 0) {
            selectBotModel({ botId: selectedBotId, model: nextModel });
          }
        }}
      />

      <adminDrawer.MobileBotAdminDrawer
        open={adminDrawerOpen}
        onClose={() => setAdminDrawerOpen(false)}
      />

      <botPickers.MessageActionSheet
        target={actionTarget}
        onClose={() => setActionTarget(null)}
        onQuote={(target) => {
          const cleanPrev = quoteHelper.extractQuotePreview({ rawText: target.quoteBody });
          if (cleanPrev.length > 0) {
            quoteOriginHintRef.current.set(cleanPrev, target.entryId);
          }
          setQuotedMsg({
            id: target.entryId,
            senderLabel: target.senderLabel,
            preview: target.quoteBody,
          });
        }}
        onInspectTrace={handleInspectTrace}
      />
    </section>
  );
}
