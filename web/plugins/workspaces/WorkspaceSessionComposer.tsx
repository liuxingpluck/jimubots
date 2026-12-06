/**
 * 积木 AI 工作区右侧多轮聊天底部机器人/模型选择与发送栏组件（WorkspaceSessionComposer）：
 * 1. 未选会话（新对话态）提供「可选机器人 Bot + 模型下拉 + 输入框 + 发送按钮」，打字回车即开启新根对话；
 * 2. 已选历史会话时提供「模型动态切换 + 多轮续聊输入」；
 * 3. 自托管草稿、同步防重入锁与跨工作区/节点切屏草稿保护；
 * 4. 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as logger from '../../core/Logger.ts';
import * as chatComposerAttachments from '../../shared/ChatComposerAttachments.tsx';
import * as thinkingEffortSelect from '../../shared/ThinkingEffortSelect.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as composerVoiceDock from '../voice/ComposerVoiceDock.tsx';

/** 底部机器人/模型选择与消息发送栏组件属性契约。 */
export interface WorkspaceSessionComposerProps {
  /** 当前工作区唯一 ID（为空时禁用发送）。 */
  readonly workspaceId: string;
  /** 当前选中 20 位会话编号（空串表示将在工作区开启新根对话）。 */
  readonly selectedSessionId: string;
  /** 当前节点或工作区默认推断的机器人 ID。 */
  readonly resolvedBotId: string;
  /** 当前归属机器人的默认模型配置。 */
  readonly botDefaultModel: string;
  /** 当前会话有效展示模型标识。 */
  readonly displayModel: string;
  /** 当前选中会话是否已归档冻结。 */
  readonly isArchived: boolean;
  /** 当前选中会话已知服务端 transcript 长度基线。 */
  readonly baselineTranscriptLen: number;
  /** 续聊消息被服务端受理后通知详情 Hook 登记乐观消息并刷新。 */
  readonly onAppendAccepted: (input: {
    /** 发起续聊的 20 位会话编号。 */
    readonly sessionId: string;
    /** 本轮发送的用户正文。 */
    readonly text: string;
    /** 提交瞬间服务端已知 transcript 长度基线。 */
    readonly baselineLen: number;
    /** 服务端受理回执返回的模型名称。 */
    readonly responseModel: string;
    /** 本轮实际提交的思考强度档位。 */
    readonly responseThinkingEffort?: types.ThinkingEffort;
  }) => void;
}

/**
 * 渲染工作区右侧聊天面板底部的可选机器人/模型选择器、输入框与发送按钮，并托管提交请求与切屏防护。
 * 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param props 当前工作区、选中会话、归属机器人与受理通知属性。
 * @returns 底部输入与模型选择条 JSX 元素。
 */
export function WorkspaceSessionComposer(props: WorkspaceSessionComposerProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅机器人与可用模型目录，并初始化输入草稿与发送状态
  //==========================================================
  const bots: readonly types.BotProfile[] = botStoreMod.useBotStore((state) => state.bots);
  const models: readonly types.ModelOptionItem[] = botStoreMod.useBotStore((state) => state.models);
  const startOrForkSession = workspaceStoreMod.useWorkspaceStore((state) => state.startOrForkSession);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);

  /** 底部多轮聊天输入框草稿正文。 */
  const [composerText, setComposerText] = react.useState<string>('');
  /** 待随消息一并发送的已上传附件队列。 */
  const [pendingAttachments, setPendingAttachments] = react.useState<
    readonly types.UploadedAttachment[]
  >([]);
  /** 新对话态下用户手动选择的执行机器人 ID。 */
  const [selectedBotId, setSelectedBotId] = react.useState<string>('');
  /** 用户是否已手动切换过执行机器人。 */
  const [botTouched, setBotTouched] = react.useState<boolean>(false);
  /** 当前底部选中的本轮执行模型（空串表示跟随当前会话/机器人默认模型）。 */
  const [selectedModel, setSelectedModel] = react.useState<string>('');
  /** 是否已由用户手动切过当前会话的模型选择器。 */
  const [modelTouched, setModelTouched] = react.useState<boolean>(false);
  /** 发送消息 HTTP 请求是否正在提交中。 */
  const [sending, setSending] = react.useState<boolean>(false);
  /** 发送失败的轻提示文本。 */
  const [sendError, setSendError] = react.useState<string>('');

  /** 底部输入框 DOM 引用。 */
  const composerInputRef = react.useRef<HTMLTextAreaElement | null>(null);
  /** 发送请求同步防重入互斥引用。 */
  const sendLockRef = react.useRef<boolean>(false);
  /** 组件挂载态标记，防止卸载后写入状态。 */
  const mountedRef = react.useRef<boolean>(true);
  /** 当前活跃上下文快照引用（在途异步请求完成时校验未切走工作区或节点）。 */
  const activeContextRef = react.useRef<{
    /** 当前工作区编号。 */
    readonly workspaceId: string;
    /** 当前会话节点编号。 */
    readonly sessionId: string;
  }>({ workspaceId: props.workspaceId, sessionId: props.selectedSessionId });
  activeContextRef.current = { workspaceId: props.workspaceId, sessionId: props.selectedSessionId };

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  react.useEffect(() => {
    setBotTouched(false);
    setSelectedBotId('');
    setModelTouched(false);
    setSelectedModel('');
    setSendError('');
  }, [props.workspaceId, props.selectedSessionId]);

  //==========================================================
  //  2. 组装机器人与模型下拉候选列表、占位引导文案与禁用态
  //==========================================================
  const isNewConversation = props.selectedSessionId.length === 0;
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

  let resolvedModelForEffort = effectiveModelChoice.trim();
  if (resolvedModelForEffort.length === 0 && !isNewConversation) {
    resolvedModelForEffort = props.displayModel.trim();
  }
  if (resolvedModelForEffort.length === 0) {
    resolvedModelForEffort = effectiveBotDefaultModel.trim();
  }

  const modelSpec = react.useMemo(
    () => thinkingEffortSelect.resolveModelReasoningSpec({ models, modelId: resolvedModelForEffort }),
    [models, resolvedModelForEffort],
  );
  let wsEffortScope = '';
  if (props.workspaceId.trim().length > 0) {
    wsEffortScope = `workspace:${props.workspaceId.trim()}`;
  }
  const { thinkingEffort, setThinkingEffort } = thinkingEffortSelect.useScopedThinkingEffort({
    scopeKey: wsEffortScope,
    modelId: resolvedModelForEffort,
    reasoningLevels: modelSpec.reasoningLevels,
    defaultLevel: modelSpec.defaultReasoningLevel,
  });

  /** 新对话可选执行机器人下拉选项列表。 */
  const botOptions = react.useMemo(() => {
    return botAttrUtils.buildBotSelectOptions({ bots });
  }, [bots]);

  /** 模型下拉选择器候选列表（复用 BotAttributionUtils 统一去重排序）。 */
  const modelOptions = react.useMemo(() => {
    let defaultLabel = '跟随机器人默认模型';
    if (!isNewConversation) {
      defaultLabel = '跟随当前会话默认模型';
    }
    return botAttrUtils.buildModelSelectOptions({
      models,
      preferredModel: effectiveModelChoice,
      defaultModel: effectiveBotDefaultModel,
      defaultOptionLabel: defaultLabel,
    });
  }, [models, effectiveModelChoice, effectiveBotDefaultModel, isNewConversation]);

  /** 底部输入框占位引导文本。 */
  let inputPlaceholder = '向当前工作区发起新对话（Enter 发送，Shift+Enter 换行）…';
  if (!isNewConversation) {
    inputPlaceholder = `向当前会话继续提问（可切换模型，Enter 发送，Shift+Enter 换行）…`;
  }
  if (!isNewConversation && props.isArchived) {
    inputPlaceholder = '该会话已归档，恢复后可继续对话';
  }

  /** 底部输入框与发送按钮禁用状态。 */
  const composerDisabled =
    props.workspaceId.length === 0 || sending || (!isNewConversation && props.isArchived);

  //==========================================================
  //  3. 处理发送新根对话与已有会话多轮续聊（带切屏草稿保护）
  //==========================================================
  const handleSendMessage = async (): Promise<void> => {
    const cleanText = chatComposerAttachments.mergeMessageWithAttachments({
      text: composerText,
      attachments: pendingAttachments,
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
          thinkingEffort,
        });
        const stillSameWs = activeContextRef.current.workspaceId === reqWsId;
        const stillRootOrStarted =
          activeContextRef.current.sessionId.length === 0
          || activeContextRef.current.sessionId === started.sessionId;
        if (mountedRef.current && stillSameWs && stillRootOrStarted) {
          setComposerText('');
          setPendingAttachments([]);
        }
        return;
      }

      let appendModel: string | undefined;
      if (chosenModel.length > 0) {
        appendModel = chosenModel;
      }
      const baselineLen = props.baselineTranscriptLen;
      const chosenEffort = thinkingEffort;
      const res = await apiClient.appendSessionMessage({
        sessionId: reqSessionId,
        text: cleanText,
        model: appendModel,
        thinkingEffort: chosenEffort,
      });

      const stillSameContext =
        activeContextRef.current.workspaceId === reqWsId
        && activeContextRef.current.sessionId === reqSessionId;
      if (mountedRef.current && stillSameContext) {
        setComposerText('');
        setPendingAttachments([]);
        let acceptedEffort: types.ThinkingEffort | undefined = chosenEffort;
        if (res.thinkingEffort !== undefined) {
          acceptedEffort = res.thinkingEffort;
        }
        props.onAppendAccepted({
          sessionId: reqSessionId,
          text: cleanText,
          baselineLen,
          responseModel: res.model,
          responseThinkingEffort: acceptedEffort,
        });
      }

      logger.logLine({
        tag: 'ACTION',
        from: 'WorkspaceSessionChatPane',
        target: 'appendSessionMessage',
        reason: '用户在工作区右侧真多轮聊天区续发消息',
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

  //==========================================================
  //  4. 渲染统一嵌入式输入面板（Bot/模型/思考强度/语音内置于底栏）
  //==========================================================
  return (
    <footer className="jb-ws-chat-pane__composer" aria-label="多轮消息输入与模型选择区">
      <div className="jb-ws-composer-inner">
        {sendError.length > 0 && (
          <antd.Alert
            type="error"
            showIcon
            closable
            message={sendError}
            onClose={() => setSendError('')}
            className="jb-ws-chat-pane__error-alert"
          />
        )}

        <chatComposerAttachments.ChatComposerPanel
          draft={composerText}
          onChangeDraft={setComposerText}
          attachments={pendingAttachments}
          onChangeAttachments={setPendingAttachments}
          disabled={composerDisabled}
          sending={sending}
          autoSize={{ minRows: 2, maxRows: 8 }}
          placeholder={inputPlaceholder}
          ariaLabel="输入工作区多轮对话消息"
          textAreaRef={(el) => {
            composerInputRef.current = el;
          }}
          voiceSlot={(
            <composerVoiceDock.ComposerVoiceDock
              draft={composerText}
              onChangeDraft={setComposerText}
              botId={effectiveBotId}
              disabled={composerDisabled}
            />
          )}
          toolbarExtra={
            <>
              {isNewConversation && (
                <antd.Select
                  size="small"
                  className="jb-ws-chat-pane__bot-select"
                  showSearch={{ optionFilterProp: 'label' }}
                  popupMatchSelectWidth={false}
                  disabled={composerDisabled || botOptions.length === 0}
                  value={botSelectValue}
                  options={botOptions}
                  placeholder="选择执行 Bot"
                  aria-label="选择执行 Bot"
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
                className="jb-ws-chat-pane__model-select"
                showSearch={{ optionFilterProp: 'label' }}
                popupMatchSelectWidth={false}
                disabled={composerDisabled}
                value={effectiveModelChoice}
                options={modelOptions}
                placeholder="选择本轮执行模型"
                aria-label="选择本轮执行模型"
                onChange={(val) => {
                  if (typeof val === 'string') {
                    setSelectedModel(val);
                    setModelTouched(true);
                  }
                }}
              />

              <thinkingEffortSelect.ThinkingEffortSelect
                value={thinkingEffort}
                reasoningLevels={modelSpec.reasoningLevels}
                defaultLevel={modelSpec.defaultReasoningLevel}
                disabled={composerDisabled}
                onChange={setThinkingEffort}
              />
            </>
          }
          onSubmit={() => void handleSendMessage()}
        />
      </div>
    </footer>
  );
}
