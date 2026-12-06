/**
 * 积木 AI 工作区节点分叉表单组件（WorkspaceForkBox）：
 * 1. 在工作区右侧多轮聊天面板的折叠「从此节点分叉」区域内提供「执行 Bot」选择与新分支指令输入；
 * 2. 复用 BotAttributionUtils.buildBotSelectOptions 与 ComposerKeyHelper，以常规对话（front）从当前节点分叉；
 * 3. 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as composerKeyHelper from '../../shared/ComposerKeyHelper.ts';
import * as thinkingEffortSelect from '../../shared/ThinkingEffortSelect.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';

/** 节点分叉表单组件属性契约。 */
export interface WorkspaceForkBoxProps {
  /** 当前所属工作区唯一 ID。 */
  readonly workspaceId: string;
  /** 工作区默认机器人 ID。 */
  readonly defaultBotId: string;
  /** 被分叉的来源 20 位会话编号。 */
  readonly sourceSessionId: string;
  /** 来自当前节点优先推断的机器人 ID。 */
  readonly defaultBotGuess: string;
  /** 外部点击树行分叉按钮触发的聚焦脉冲计数。 */
  readonly focusTick: number;
  /** 来源会话是否已归档（归档后禁止分叉）。 */
  readonly isArchived?: boolean;
  /** 分叉成功后的可选通知回调（便于父面板收起折叠分叉区）。 */
  readonly onForked?: (input: {
    /** 新分叉出的 20 位子会话编号。 */
    readonly newSessionId: string;
  }) => void;
}

/**
 * 渲染工作区节点「从此节点分叉」嵌入式表单。
 * 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param props 分叉表单属性。
 * @returns 分叉表单 JSX 元素。
 */
export function WorkspaceForkBox(props: WorkspaceForkBoxProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 初始化分叉输入草稿与默认执行 Bot
  //==========================================================
  /** 分叉首条任务指令草稿。 */
  const [forkDraft, setForkDraft] = react.useState<string>('');
  /** 执行新分叉会话的机器人 ID。 */
  const [forkBotId, setForkBotId] = react.useState<string>('');
  /** 分叉请求是否提交中。 */
  const [submitting, setSubmitting] = react.useState<boolean>(false);
  /** 分叉文本框 DOM 引用（响应外部聚焦脉冲）。 */
  const forkInputRef = react.useRef<HTMLTextAreaElement | null>(null);
  /** 同步防重入提交互斥引用。 */
  const submitLockRef = react.useRef<boolean>(false);
  /** 组件挂载态标记，避免卸载后更新本地状态。 */
  const mountedRef = react.useRef<boolean>(true);

  /** 可用机器人目录列表。 */
  const bots = botStoreMod.useBotStore((state) => state.bots);
  /** 可用模型目录列表。 */
  const models = botStoreMod.useBotStore((state) => state.models);
  /** 工作区发起或分叉会话 Store 动作。 */
  const startOrForkSession = workspaceStoreMod.useWorkspaceStore((state) => state.startOrForkSession);

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  react.useEffect(() => {
    /** 按「节点推断 Bot -> 工作区默认 Bot -> 首个可用 Bot」回退计算默认执行 Bot。 */
    let preferred = props.defaultBotGuess.trim();
    if (preferred.length === 0) {
      preferred = props.defaultBotId.trim();
    }
    if (preferred.length === 0 && bots[0] !== undefined) {
      preferred = bots[0].id;
    }
    setForkBotId(preferred);
  }, [props.sourceSessionId, props.defaultBotGuess, props.defaultBotId, bots]);

  react.useEffect(() => {
    if (props.focusTick > 0 && forkInputRef.current !== null) {
      forkInputRef.current.focus();
    }
  }, [props.focusTick]);

  /** 执行 Bot 下拉选择器选项列表（复用 BotAttributionUtils）。 */
  const botOptions = react.useMemo(() => {
    return botAttrUtils.buildBotSelectOptions({ bots });
  }, [bots]);

  /** 来源会话是否处于已归档禁止分叉状态。 */
  const archivedDisabled = props.isArchived === true;

  let forkBotModel = '';
  const matchedForkBot = bots.find((item) => item.id === forkBotId);
  if (matchedForkBot !== undefined && matchedForkBot.model.trim().length > 0) {
    forkBotModel = matchedForkBot.model.trim();
  }
  const forkModelSpec = react.useMemo(
    () => thinkingEffortSelect.resolveModelReasoningSpec({ models, modelId: forkBotModel }),
    [models, forkBotModel],
  );
  let wsEffortScope = '';
  if (props.workspaceId.trim().length > 0) {
    wsEffortScope = `workspace:${props.workspaceId.trim()}`;
  }
  const { thinkingEffort, setThinkingEffort } = thinkingEffortSelect.useScopedThinkingEffort({
    scopeKey: wsEffortScope,
    modelId: forkBotModel,
    reasoningLevels: forkModelSpec.reasoningLevels,
    defaultLevel: forkModelSpec.defaultReasoningLevel,
  });

  //==========================================================
  //  2. 提交分叉分支并在成功后重置草稿与回调通知
  //==========================================================
  /** 校验输入并从当前节点分叉出新对话分支。 */
  const handleSubmitFork = async (): Promise<void> => {
    const cleanText = forkDraft.trim();
    if (archivedDisabled || cleanText.length === 0 || props.workspaceId.length === 0) return;
    if (submitLockRef.current || submitting) return;

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      const started = await startOrForkSession({
        workspaceId: props.workspaceId,
        text: cleanText,
        kind: 'front',
        botId: forkBotId,
        thinkingEffort,
        forkFromSessionId: props.sourceSessionId,
      });
      if (mountedRef.current) {
        setForkDraft('');
      }
      const suffix = props.sourceSessionId.slice(-4);
      const nextSuffix = started.sessionId.slice(-4);
      void antdMsg.success(`已从节点 #${suffix} 分叉新对话 #${nextSuffix}`);
      if (props.onForked !== undefined) {
        props.onForked({ newSessionId: started.sessionId });
      }
    } catch (err: unknown) {
      void antdMsg.error(`分叉失败：${errorUtils.extractErrorMessage({ err })}`);
    } finally {
      submitLockRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  /** 受控选中的执行 Bot 值。 */
  let selectedBotVal: string | undefined;
  if (forkBotId.length > 0) {
    selectedBotVal = forkBotId;
  }

  /** 分叉输入框占位引导文案。 */
  let placeholderText = '输入分叉指令，立即从此节点长出独立对话分支…';
  if (archivedDisabled) {
    placeholderText = '已归档会话处于冻结状态，禁止继续分叉';
  }

  return (
    <div className="jb-smap-inspector__fork-box jb-ws-chat-fork-box">
      <div className="jb-smap-inspector__fork-head">
        <antdIcons.ForkOutlined className="jb-icon-cyan" />
        <span>从此节点分叉（基于当前上下文开启新分支）</span>
      </div>
      <div className="jb-ws-fork-controls">
        <antd.Select
          size="small"
          disabled={submitting || archivedDisabled}
          className="jb-ws-fork-controls__bot"
          placeholder="选择执行 Bot"
          value={selectedBotVal}
          options={botOptions}
          onChange={(val) => {
            if (typeof val === 'string') {
              setForkBotId(val);
            }
          }}
        />
        <thinkingEffortSelect.ThinkingEffortSelect
          value={thinkingEffort}
          reasoningLevels={forkModelSpec.reasoningLevels}
          defaultLevel={forkModelSpec.defaultReasoningLevel}
          disabled={submitting || archivedDisabled}
          onChange={setThinkingEffort}
        />
      </div>
      <antd.Input.TextArea
        ref={(inst) => {
          let textEl: HTMLTextAreaElement | null = null;
          if (inst !== null && inst.resizableTextArea !== undefined) {
            textEl = inst.resizableTextArea.textArea;
          }
          forkInputRef.current = textEl;
        }}
        disabled={submitting || archivedDisabled}
        value={forkDraft}
        autoSize={{ minRows: 2, maxRows: 4 }}
        placeholder={placeholderText}
        onChange={(ev) => setForkDraft(ev.target.value)}
        onKeyDown={(ev) => {
          composerKeyHelper.handleEnterSubmitKeyDown({
            event: ev,
            onSubmit: () => void handleSubmitFork(),
          });
        }}
      />
      <div className="jb-smap-inspector__fork-foot">
        <antd.Button
          type="primary"
          size="small"
          icon={<antdIcons.ForkOutlined />}
          loading={submitting}
          disabled={archivedDisabled || forkDraft.trim().length === 0 || props.workspaceId.length === 0}
          onClick={() => void handleSubmitFork()}
        >
          立即分叉
        </antd.Button>
      </div>
    </div>
  );
}
