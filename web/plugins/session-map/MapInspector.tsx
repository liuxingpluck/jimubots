/**
 * 积木 AI 机器人会话地图右侧检查面板（MapInspector）：
 * 1. 选中卡片时按需懒加载完整会话详情，复用 web/shared/session-map/MapInspectorParts 的 SessionMetaHeader 与 InspectorReadView；
 * 2. 提供「定位到对话流」「查看 Timeline 轨迹」「链路矩阵」「停止该并发会话」联动能力；
 * 3. 内置「从此节点分叉新并发会话」指令输入框，提交防重入锁定且失败保留草稿；
 * 4. 挂载方：web/plugins/session-map/SessionMapPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as thinkingGraphApi from '../../core/ThinkingGraphApi.ts';
import * as composerKeyHelper from '../../shared/ComposerKeyHelper.ts';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as thinkingEffortSelect from '../../shared/ThinkingEffortSelect.tsx';
import * as inspectorParts from '../../shared/session-map/MapInspectorParts.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';

/** 检查面板组件属性。 */
export interface MapInspectorProps {
  /** 当前选中的会话节点。 */
  readonly node: mapTypes.SessionMapNode | undefined;
  /** 当前机器人 ID。 */
  readonly botId: string;
  /** 当前机器人展示名称。 */
  readonly botName: string;
  /** 外部点击分叉微按钮触发聚焦的脉冲计数器。 */
  readonly focusForkTick: number;
  /** 关闭右侧检查面板回调。 */
  readonly onClose: () => void;
  /** 跳转到指定节点回调。 */
  readonly onSelectNode: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 定位到对话流视图回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 打开执行轨迹抽屉回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
    /** 可选初始视图模式。 */
    readonly viewMode?: types.SessionLogViewMode;
  }) => void;
  /** 停止运行中会话回调。 */
  readonly onStopSession: (input: {
    /** 目标待停止 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 分叉提交成功回调。 */
  readonly onForkSubmitted: (input: {
    /** 新分叉出的 20 位会话编号。 */
    readonly newSessionId: string;
  }) => void;
  /** 节点标题/备注/划掉元信息更新成功后的刷新回调。 */
  readonly onMapMetaUpdated?: () => void;
  /** 可选思考图主题节点列表（供当前会话一键挂载所属思考主题）。 */
  readonly thinkingNodes?: readonly mapTypes.ThinkingNodeItem[];
}

/**
 * 渲染机器人会话地图右侧轻量检查与分叉创建面板。
 * 挂载方：web/plugins/session-map/SessionMapPane.tsx。
 * @param props 检查面板属性。
 * @returns 面板 JSX 元素或空。
 */
export function MapInspector(props: MapInspectorProps): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 初始化详情懒加载状态、分叉防重入锁与拖拽改宽控制
  //==========================================================
  const [detail, setDetail] = react.useState<types.SessionDetail | undefined>(undefined);
  const [loadingDetail, setLoadingDetail] = react.useState<boolean>(false);
  const [forkDraft, setForkDraft] = react.useState<string>('');
  const [forkSubmitting, setForkSubmitting] = react.useState<boolean>(false);
  const [noteDraft, setNoteDraft] = react.useState<string>('');
  const [savingMeta, setSavingMeta] = react.useState<boolean>(false);
  const forkInputRef = react.useRef<HTMLTextAreaElement | null>(null);
  /** 分叉提交同步防重入互斥锁引用（拦截双击或 Enter 连敲）。 */
  const forkLockRef = react.useRef<boolean>(false);
  /** 会话地图检查面板容器引用（用于同步父舞台 --jb-smap-inspector-w 宽度变量）。 */
  const asideRef = react.useRef<HTMLElement | null>(null);
  const bots = botStoreMod.useBotStore((state) => state.bots);
  const models = botStoreMod.useBotStore((state) => state.models);
  const selectedModelByBot = botStoreMod.useBotStore((state) => state.selectedModelByBot);
  const sendMessage = chatStoreMod.useChatStore((state) => state.sendMessage);

  let forkActiveModel = '';
  const savedForkModel = selectedModelByBot[props.botId];
  if (typeof savedForkModel === 'string' && savedForkModel.trim().length > 0) {
    forkActiveModel = savedForkModel.trim();
  }
  if (forkActiveModel.length === 0) {
    const matchedBot = bots.find((item) => item.id === props.botId);
    if (matchedBot !== undefined && matchedBot.model.trim().length > 0) {
      forkActiveModel = matchedBot.model.trim();
    }
  }
  const forkModelSpec = react.useMemo(
    () => thinkingEffortSelect.resolveModelReasoningSpec({ models, modelId: forkActiveModel }),
    [models, forkActiveModel],
  );

  let forkEffortScope = '';
  if (props.botId.trim().length > 0) {
    forkEffortScope = `bot:${props.botId.trim()}`;
  }
  const { thinkingEffort: forkEffort, setThinkingEffort: setForkEffort } =
    thinkingEffortSelect.useScopedThinkingEffort({
      scopeKey: forkEffortScope,
      modelId: forkActiveModel,
      reasoningLevels: forkModelSpec.reasoningLevels,
      defaultLevel: forkModelSpec.defaultReasoningLevel,
    });
  const inspectorResize = paneResize.usePaneResize({
    storageKey: paneResize.INSPECTOR_WIDTH_STORAGE_KEY,
    defaultWidth: paneResize.DEFAULT_INSPECTOR_WIDTH,
    minWidth: paneResize.MIN_INSPECTOR_WIDTH,
    getMaxWidth: () => Math.floor(window.innerWidth * paneResize.MAX_INSPECTOR_VIEWPORT_RATIO),
    edge: 'left',
  });

  const node = props.node;
  let selectedId = '';
  let selectedState: types.SessionState = 'idle';
  let selectedMessageCount = 0;
  let selectedSteps = 0;
  if (node !== undefined) {
    selectedId = node.id;
    selectedState = node.state;
    selectedMessageCount = node.messageCount;
    selectedSteps = node.steps;
  }

  //==========================================================
  //  2. 同步面板 CSS 宽度变量、按需加载会话详情并聚焦分叉输入框
  //==========================================================
  react.useEffect(() => {
    if (node === undefined || asideRef.current === null) return undefined;

    const parentEl = asideRef.current.parentElement;
    if (parentEl === null) return undefined;

    parentEl.style.setProperty('--jb-smap-inspector-w', `${String(inspectorResize.width)}px`);
    return () => {
      parentEl.style.removeProperty('--jb-smap-inspector-w');
    };
  }, [node, inspectorResize.width]);

  react.useEffect(() => {
    if (selectedId.length === 0) {
      setDetail(undefined);
      return undefined;
    }

    let cancelled = false;
    setLoadingDetail(true);
    void apiClient.fetchSessionDetail({ sessionId: selectedId, silent: true }).then(
      (loaded) => {
        if (!cancelled) {
          setDetail(loaded);
          setLoadingDetail(false);
        }
      },
      () => {
        if (!cancelled) {
          setLoadingDetail(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedState, selectedMessageCount, selectedSteps]);

  react.useEffect(() => {
    if (node !== undefined && typeof node.note === 'string') {
      setNoteDraft(node.note);
    }
    if (node === undefined || typeof node.note !== 'string') {
      setNoteDraft('');
    }
  }, [selectedId, node]);

  react.useEffect(() => {
    if (props.focusForkTick > 0 && forkInputRef.current !== null) {
      forkInputRef.current.focus();
    }
  }, [props.focusForkTick]);

  if (node === undefined) return null;

  //==========================================================
  //  3. 组装分叉提交处理器与共享节点元信息头
  //==========================================================
  const handleSubmitFork = async (): Promise<void> => {
    const cleanText = forkDraft.trim();
    if (cleanText.length === 0 || forkLockRef.current || forkSubmitting || props.botId.length === 0) {
      return;
    }

    let forkPayloadText = cleanText;
    let contextSnippet = node.replyPreview.trim();
    if (contextSnippet.length === 0) {
      contextSnippet = node.promptPreview.trim();
    }
    if (contextSnippet.length > 0) {
      const singleLine = contextSnippet.replace(/\s+/gu, ' ').slice(0, 120);
      forkPayloadText = `【回复的消息：${singleLine}】\n${cleanText}`;
    }

    forkLockRef.current = true;
    setForkSubmitting(true);
    try {
      const createdId = await sendMessage({
        botId: props.botId,
        botName: props.botName,
        thinkingEffort: forkEffort,
        text: forkPayloadText,
        forkFromSessionId: node.id,
      });
      if (createdId !== undefined && createdId.length > 0) {
        setForkDraft('');
        void antdMsg.success(`已从该节点分叉新并发会话 ${createdId.slice(-6)}`);
        props.onForkSubmitted({ newSessionId: createdId });
      }
    } finally {
      forkLockRef.current = false;
      setForkSubmitting(false);
    }
  };

  const isArchived = node.archived === true || node.state === 'archived' || node.struck === true;

  const handleRenameNodeTitle = async (args: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 修改后的简短标题文本。 */
    readonly nextTitle: string;
  }): Promise<void> => {
    if (isArchived) return;

    setSavingMeta(true);
    try {
      await apiClient.patchSessionMapMeta({ sessionId: args.sessionId, title: args.nextTitle });
      void antdMsg.success('已更新节点标题');
      if (props.onMapMetaUpdated !== undefined) {
        props.onMapMetaUpdated();
      }
    } finally {
      setSavingMeta(false);
    }
  };

  const handleToggleArchive = async (): Promise<void> => {
    if (savingMeta) return;

    const nextArchived = !isArchived;
    let nextStruckReason = '';
    if (nextArchived) {
      nextStruckReason = '已归档（灰掉留痕 · 禁止编辑或再发新对话）';
    }
    setSavingMeta(true);
    try {
      await Promise.all([
        apiClient.patchSession({ sessionId: node.id, archived: nextArchived }),
        apiClient.patchSessionMapMeta({
          sessionId: node.id,
          struck: nextArchived,
          struckReason: nextStruckReason,
        }),
      ]);
      if (nextArchived) {
        void antdMsg.success('已归档该对话（灰掉保留在时间线并锁定只读）');
      }
      if (!nextArchived) {
        void antdMsg.success('已取消归档并恢复可编辑状态');
      }
      if (props.onMapMetaUpdated !== undefined) {
        props.onMapMetaUpdated();
      }
    } finally {
      setSavingMeta(false);
    }
  };

  const handleSaveNote = async (): Promise<void> => {
    if (savingMeta || isArchived) return;

    setSavingMeta(true);
    try {
      await apiClient.patchSessionMapMeta({ sessionId: node.id, note: noteDraft.trim() });
      void antdMsg.success('已保存节点备注');
      if (props.onMapMetaUpdated !== undefined) {
        props.onMapMetaUpdated();
      }
    } finally {
      setSavingMeta(false);
    }
  };

  /** 会话地图检查面板容器样式类。 */
  let inspectorClass = 'jb-smap-inspector';
  /** 左侧边缘可视拖拽把手样式类。 */
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--left';
  if (inspectorResize.isResizing) {
    inspectorClass += ' is-resizing';
    resizerClass += ' is-active';
  }
  /** 本节点实际执行模型名称（节点摘要为空时由详情兜底）。 */
  let displayModel = node.model.trim();
  if (displayModel.length === 0 && detail !== undefined && detail.model.trim().length > 0) {
    displayModel = detail.model.trim();
  }
  let displayThinkingEffort = node.thinkingEffort;
  if (detail !== undefined && detail.thinkingEffort !== undefined) {
    displayThinkingEffort = detail.thinkingEffort;
  }

  let archiveBtnLabel = '归档（灰掉）';
  let archiveBtnIcon = <antdIcons.InboxOutlined />;
  if (isArchived) {
    archiveBtnLabel = '取消归档';
    archiveBtnIcon = <antdIcons.UndoOutlined />;
  }

  let renameTitleHandler:
    | ((args: { readonly sessionId: string; readonly nextTitle: string }) => Promise<void>)
    | undefined = handleRenameNodeTitle;
  if (isArchived) {
    renameTitleHandler = undefined;
  }

  let forkFootClass = 'jb-smap-inspector__fork-foot';
  if (forkModelSpec.reasoningLevels.length > 0) {
    forkFootClass = 'jb-smap-inspector__fork-foot jb-smap-inspector__fork-foot--split';
  }

  return (
    <aside
      ref={asideRef}
      className={inspectorClass}
      style={{ width: inspectorResize.width }}
      aria-label="会话节点检查面板"
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      <div
        className={resizerClass}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整会话检查面板宽度（双击恢复默认）"
        title="拖动调整检查面板宽度，双击恢复默认"
        onPointerDown={inspectorResize.handlePointerDown}
        onDoubleClick={inspectorResize.handleResetWidth}
      />
      <header className="jb-smap-inspector__head">
        <inspectorParts.SessionMetaHeader
          node={node}
          effectiveState={node.state}
          steps={node.steps}
          messageCount={node.messageCount}
          displayModel={displayModel}
          displayThinkingEffort={displayThinkingEffort}
          workParentPrefix="派生自前台父节点"
          onSelectNode={props.onSelectNode}
          onRenameTitle={renameTitleHandler}
          titleAction={
            <antd.Button
              type="text"
              size="small"
              icon={<antdIcons.CloseOutlined />}
              aria-label="关闭检查面板"
              onClick={props.onClose}
            />
          }
        />
      </header>

      <inspectorParts.InspectorReadView node={node} detail={detail} loadingDetail={loadingDetail} />

      <div className="jb-smap-inspector__actions">
        <antd.Button
          size="small"
          icon={<antdIcons.MessageOutlined />}
          onClick={() => props.onLocateChat({ sessionId: node.id })}
        >
          定位到对话流
        </antd.Button>
        <antd.Button
          size="small"
          icon={<antdIcons.ProfileOutlined />}
          onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'timeline' })}
        >
          查看 Timeline 轨迹
        </antd.Button>
        <antd.Button
          size="small"
          icon={<antdIcons.TableOutlined />}
          onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'matrix' })}
        >
          链路矩阵
        </antd.Button>
        <antd.Button
          size="small"
          icon={archiveBtnIcon}
          loading={savingMeta}
          onClick={() => void handleToggleArchive()}
        >
          {archiveBtnLabel}
        </antd.Button>
        {node.state === 'running' && (
          <antd.Button
            size="small"
            danger
            icon={<antdIcons.StopOutlined />}
            onClick={() => props.onStopSession({ sessionId: node.id })}
          >
            停止该并发会话
          </antd.Button>
        )}
      </div>

      <div className="jb-smap-inspector__note-box">
        <antd.Input
          size="small"
          value={noteDraft}
          disabled={isArchived}
          maxLength={400}
          placeholder="编辑节点备注（Ctrl/Enter 确认保存）…"
          onChange={(ev) => setNoteDraft(ev.target.value)}
          onPressEnter={() => void handleSaveNote()}
          suffix={
            <antd.Button
              type="link"
              size="small"
              disabled={isArchived}
              loading={savingMeta}
              onClick={() => void handleSaveNote()}
            >
              保存备注
            </antd.Button>
          }
        />
        {isArchived && (
          <div className="jb-smap-inspector__muted">
            已归档对话灰掉留痕，仍可关联右侧知识图谱，不可再编辑或发起新对话
          </div>
        )}
      </div>

      {props.thinkingNodes !== undefined && props.thinkingNodes.length > 0 && (
        <div className="jb-smap-inspector__note-box">
          <antd.Select<string>
            size="small"
            showSearch={{ optionFilterProp: 'label' }}
            placeholder="将该会话关联到中心主题 / 子主题…"
            options={props.thinkingNodes
              .filter((t) => !t.sessionIds.includes(node.id))
              .map((t) => ({ value: t.id, label: t.title }))}
            onChange={(topicId: string) => {
              if (topicId.length === 0) return;

              const topicList = props.thinkingNodes;
              if (topicList === undefined) return;

              const matched = topicList.find((t) => t.id === topicId);
              if (matched === undefined) return;

              void thinkingGraphApi
                .upsertThinkingNode({
                  id: matched.id,
                  botId: matched.botId,
                  title: matched.title,
                  linkSessionId: node.id,
                })
                .then(() => {
                  void antdMsg.success(`已关联到「${matched.title}」`);
                  if (props.onMapMetaUpdated !== undefined) {
                    props.onMapMetaUpdated();
                  }
                });
            }}
          />
        </div>
      )}

      <div className="jb-smap-inspector__fork-box">
        <div className="jb-smap-inspector__fork-head">
          <antdIcons.ForkOutlined className="jb-icon-cyan" />
          <span>从此节点分叉新并发会话（不改原历史）</span>
        </div>
        <antd.Input.TextArea
          ref={(inst) => {
            let textEl: HTMLTextAreaElement | null = null;
            if (inst !== null && inst.resizableTextArea !== undefined) {
              textEl = inst.resizableTextArea.textArea;
            }
            forkInputRef.current = textEl;
          }}
          value={forkDraft}
          disabled={isArchived}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder="输入分叉后的新指令，将继承本节点摘要并在地图旁路并发运行…"
          onChange={(ev) => setForkDraft(ev.target.value)}
          onKeyDown={(ev) => {
            if (isArchived) return;

            composerKeyHelper.handleEnterSubmitKeyDown({
              event: ev,
              onSubmit: () => void handleSubmitFork(),
            });
          }}
        />
        <div className={forkFootClass}>
          <thinkingEffortSelect.ThinkingEffortSelect
            value={forkEffort}
            reasoningLevels={forkModelSpec.reasoningLevels}
            defaultLevel={forkModelSpec.defaultReasoningLevel}
            disabled={isArchived || props.botId.length === 0}
            onChange={setForkEffort}
          />
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.ForkOutlined />}
            loading={forkSubmitting}
            disabled={isArchived || forkDraft.trim().length === 0 || props.botId.length === 0}
            onClick={() => void handleSubmitFork()}
          >
            发送分叉
          </antd.Button>
        </div>
      </div>
    </aside>
  );
}
