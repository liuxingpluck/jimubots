/**
 * 积木 AI 独立手机端工作区二级页面底部输入与机器人/模型选择栏：
 * 1. 新对话态（selectedSessionId 为空）提供「执行 Bot + 模型切换 + 输入框 + 发送」，开启新根对话；
 * 2. 已有会话态提供「本轮模型切换 + 多轮续聊输入」；
 * 3. 挂载方：web-mobile/views/workspaces/MobileWorkspaceSessionView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as logger from '../../core/Logger.ts';
import * as composerAttachments from '../../shared/MobileComposerAttachments.tsx';
import * as richTextEditor from '../../shared/MobileRichTextEditor.tsx';
import * as botStore from '../../stores/BotStore.ts';
import * as workspaceStore from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';

/** 手机端工作区会话底部输入栏属性契约。 */
export interface MobileWorkspaceSessionComposerProps {
  /** 当前工作区唯一 ID。 */
  readonly workspaceId: string;
  /** 当前选中 20 位会话编号（空串表示新建根对话态）。 */
  readonly selectedSessionId: string;
  /** 当前节点或工作区默认推断的机器人 ID。 */
  readonly resolvedBotId: string;
  /** 归属机器人的默认模型配置。 */
  readonly botDefaultModel: string;
  /** 当前会话有效展示模型标识。 */
  readonly displayModel: string;
  /** 当前会话是否已归档冻结。 */
  readonly isArchived: boolean;
  /** 当前已知服务端 transcript 条目长度基线。 */
  readonly baselineTranscriptLen: number;
  /** 续聊消息被受理后通知详情 Hook 登记乐观消息。 */
  readonly onAppendAccepted: (input: {
    readonly sessionId: string;
    readonly text: string;
    readonly baselineLen: number;
    readonly responseModel: string;
  }) => void;
}

/**
 * 渲染工作区二级会话页面底部机器人/模型选择器与吸底安全区输入发送栏。
 * 挂载方：web-mobile/views/workspaces/MobileWorkspaceSessionView.tsx。
 * @param props 工作区、会话、机器人与受理回调属性。
 * @returns 底部输入栏 JSX 元素。
 */
export function MobileWorkspaceSessionComposer(props: MobileWorkspaceSessionComposerProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const bots: readonly types.BotProfile[] = botStore.useBotStore((state) => state.bots);
  const models: readonly types.ModelOptionItem[] = botStore.useBotStore((state) => state.models);
  const startOrForkSession = workspaceStore.useWorkspaceStore((state) => state.startOrForkSession);
  const loadWorkspaceMap = workspaceStore.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const loadWorkspaces = workspaceStore.useWorkspaceStore((state) => state.loadWorkspaces);

  const [composerText, setComposerText] = react.useState<string>('');
  const [selectedBotId, setSelectedBotId] = react.useState<string>('');
  const [botTouched, setBotTouched] = react.useState<boolean>(false);
  const [selectedModel, setSelectedModel] = react.useState<string>('');
  const [modelTouched, setModelTouched] = react.useState<boolean>(false);
  const [sending, setSending] = react.useState<boolean>(false);
  const [sendError, setSendError] = react.useState<string>('');

  const sendLockRef = react.useRef<boolean>(false);
  const mountedRef = react.useRef<boolean>(true);
  const activeContextRef = react.useRef<{
    readonly workspaceId: string;
    readonly sessionId: string;
  }>({ workspaceId: props.workspaceId, sessionId: props.selectedSessionId });
  activeContextRef.current = { workspaceId: props.workspaceId, sessionId: props.selectedSessionId };

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isNewConversation = props.selectedSessionId.length === 0;
  const composerDisabled =
    props.workspaceId.length === 0 || sending || (!isNewConversation && props.isArchived);
  const composerAtt = composerAttachments.useComposerAttachments({ disabled: composerDisabled });
  const clearComposerAttachments = composerAtt.clearAttachments;

  react.useEffect(() => {
    setBotTouched(false);
    setSelectedBotId('');
    setModelTouched(false);
    setSelectedModel('');
    setSendError('');
    clearComposerAttachments();
  }, [props.workspaceId, props.selectedSessionId, clearComposerAttachments]);
  let effectiveBotId = props.resolvedBotId;
  if (isNewConversation && botTouched && selectedBotId.trim().length > 0) {
    effectiveBotId = selectedBotId.trim();
  }

  let effectiveBotDefaultModel = props.botDefaultModel;
  if (isNewConversation && botTouched) {
    const matchedBot = bots.find((item) => item.id === effectiveBotId);
    if (matchedBot !== undefined && matchedBot.model.trim().length > 0) {
      effectiveBotDefaultModel = matchedBot.model.trim();
    }
  }

  let effectiveModelChoice = selectedModel;
  if (!modelTouched) {
    effectiveModelChoice = props.displayModel;
    if (isNewConversation && botTouched) {
      effectiveModelChoice = effectiveBotDefaultModel;
    }
  }

  const botOptions = react.useMemo(() => {
    return botAttrUtils.buildBotSelectOptions({ bots });
  }, [bots]);

  const modelOptions = react.useMemo(() => {
    let defaultLabel = '跟随 Bot 默认';
    if (!isNewConversation) {
      defaultLabel = '跟随会话默认';
    }
    return botAttrUtils.buildModelSelectOptions({
      models,
      preferredModel: effectiveModelChoice,
      defaultModel: effectiveBotDefaultModel,
      defaultOptionLabel: defaultLabel,
    });
  }, [models, effectiveModelChoice, effectiveBotDefaultModel, isNewConversation]);

  let inputPlaceholder = '发起新对话（选择上方 Bot 与模型后直接发送）…';
  if (!isNewConversation) {
    inputPlaceholder = '向当前会话继续提问…';
  }
  if (!isNewConversation && props.isArchived) {
    inputPlaceholder = '该会话已删除归档，请恢复后再继续对话';
  }

  const handleSendMessage = async (): Promise<void> => {
    if (composerAtt.uploadingCount > 0) return;

    const cleanText = composerAttachments.composeMessageWithAttachments({
      text: composerText,
      attachments: composerAtt.pendingAttachments,
    });
    const reqWsId = props.workspaceId;
    const reqSessionId = props.selectedSessionId;
    if (cleanText.length === 0 || reqWsId.length === 0) return;
    if (sendLockRef.current || sending) return;

    if (reqSessionId.length > 0 && props.isArchived) {
      void antdMsg.warning('已归档会话处于冻结状态，请先恢复或开启新对话');
      return;
    }

    sendLockRef.current = true;
    setSending(true);
    setSendError('');
    const chosenModel = effectiveModelChoice.trim();

    try {
      if (reqSessionId.length === 0) {
        const started = await startOrForkSession({
          workspaceId: reqWsId,
          text: cleanText,
          kind: 'front',
          botId: effectiveBotId,
          model: chosenModel,
        });
        const stillSameWs = activeContextRef.current.workspaceId === reqWsId;
        const stillRootOrStarted =
          activeContextRef.current.sessionId.length === 0
          || activeContextRef.current.sessionId === started.sessionId;
        if (mountedRef.current && stillSameWs && stillRootOrStarted) {
          setComposerText('');
          composerAtt.clearAttachments();
        }
        return;
      }

      let appendModel: string | undefined;
      if (chosenModel.length > 0) {
        appendModel = chosenModel;
      }
      const baselineLen = props.baselineTranscriptLen;
      const res = await apiClient.appendSessionMessage({
        sessionId: reqSessionId,
        text: cleanText,
        model: appendModel,
      });

      const stillSameContext =
        activeContextRef.current.workspaceId === reqWsId
        && activeContextRef.current.sessionId === reqSessionId;
      if (mountedRef.current && stillSameContext) {
        setComposerText('');
        composerAtt.clearAttachments();
        props.onAppendAccepted({
          sessionId: reqSessionId,
          text: cleanText,
          baselineLen,
          responseModel: res.model,
        });
      }

      logger.logLine({
        tag: 'ACTION',
        from: 'MobileWorkspaceSessionComposer',
        target: 'appendSessionMessage',
        reason: '用户在手机端工作区多轮聊天区续发消息',
        detail: `ws=${reqWsId} session=${reqSessionId} model=${res.model}`,
      });

      void loadWorkspaceMap({ workspaceId: reqWsId, silent: true });
      void loadWorkspaces({ silent: true });
    } catch (err: unknown) {
      const msg = errorUtils.extractErrorMessage({ err, fallback: '发送消息失败，请稍后重试' });
      const stillSameContext =
        activeContextRef.current.workspaceId === reqWsId
        && activeContextRef.current.sessionId === reqSessionId;
      if (mountedRef.current && stillSameContext) {
        setSendError(msg);
      }
      void antdMsg.error(msg);
    } finally {
      sendLockRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  let botSelectValue: string | undefined;
  if (effectiveBotId.length > 0) {
    botSelectValue = effectiveBotId;
  }

  const hasDraftOrFiles = composerText.trim().length > 0 || composerAtt.pendingAttachments.length > 0;
  const canSend = !composerDisabled && composerAtt.uploadingCount === 0 && hasDraftOrFiles;

  return (
    <footer className="jb-m-composer jb-m-ws-composer" aria-label="工作区多轮消息输入与模型选择">
      {sendError.length > 0 && (
        <antd.Alert
          type="error"
          showIcon
          closable
          message={sendError}
          onClose={() => setSendError('')}
        />
      )}

      <div className="jb-m-ws-composer__selects">
        {isNewConversation && (
          <antd.Select
            size="small"
            className="jb-m-ws-composer__bot"
            popupMatchSelectWidth={false}
            disabled={composerDisabled || botOptions.length === 0}
            value={botSelectValue}
            options={botOptions}
            placeholder="选择 Bot"
            onChange={(val) => {
              if (typeof val === 'string') {
                setSelectedBotId(val);
                setBotTouched(true);
              }
            }}
          />
        )}

        <antd.Select
          size="small"
          className="jb-m-ws-composer__model"
          showSearch={{ optionFilterProp: 'label' }}
          popupMatchSelectWidth={false}
          disabled={composerDisabled}
          value={effectiveModelChoice}
          options={modelOptions}
          onChange={(val) => {
            if (typeof val === 'string') {
              setSelectedModel(val);
              setModelTouched(true);
            }
          }}
        />
      </div>

      <composerAttachments.MobileComposerPendingStrip
        attachments={composerAtt.pendingAttachments}
        uploadingCount={composerAtt.uploadingCount}
        onRemove={composerAtt.removeAttachment}
      />

      {!composerAtt.richTextMode && (
        <div className="jb-m-composer__row">
          <composerAttachments.MobileComposerLeftActions
            disabled={composerDisabled}
            richTextMode={false}
            onToggleRichText={() => composerAtt.setRichTextMode(true)}
            onPickFiles={(files) => void composerAtt.uploadFiles(files)}
          />
          <antd.Input.TextArea
            className="jb-m-composer__input"
            disabled={composerDisabled}
            value={composerText}
            autoSize={{ minRows: 1, maxRows: 5 }}
            placeholder={inputPlaceholder}
            onChange={(ev) => setComposerText(ev.target.value)}
            onPaste={composerAtt.handlePaste}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
                ev.preventDefault();
                void handleSendMessage();
              }
            }}
          />
          <antd.Button
            type="primary"
            className="jb-m-composer__send"
            loading={sending}
            disabled={!canSend}
            icon={<antdIcons.SendOutlined />}
            aria-label="发送工作区消息"
            onClick={() => void handleSendMessage()}
          />
        </div>
      )}

      {composerAtt.richTextMode && (
        <div className="jb-m-composer-rte-box">
          <richTextEditor.MobileRichTextEditor
            compact
            disabled={composerDisabled}
            value={composerText}
            placeholder={inputPlaceholder}
            onChange={setComposerText}
          />
          <div className="jb-m-composer-rte-box__foot">
            <composerAttachments.MobileComposerLeftActions
              disabled={composerDisabled}
              richTextMode
              onToggleRichText={() => composerAtt.setRichTextMode(false)}
              onPickFiles={(files) => void composerAtt.uploadFiles(files)}
            />
            <antd.Button
              type="primary"
              className="jb-m-composer__send"
              loading={sending}
              disabled={!canSend}
              icon={<antdIcons.SendOutlined />}
              aria-label="发送工作区消息"
              onClick={() => void handleSendMessage()}
            />
          </div>
        </div>
      )}
    </footer>
  );
}
