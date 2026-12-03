/**
 * 积木 AI 会话地图右侧检查面板（MapInspector）：
 * 1. 选中卡片时按需懒加载完整会话详情并渲染 Markdown 问答正文；
 * 2. 提供「定位到对话流」「查看 Timeline 轨迹」「停止该并发会话」联动能力；
 * 3. 内置「从此节点分叉新并发会话」指令输入框，提交后携 forkFromSessionId 派生新并发节点。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import type * as types from '../../core/Types.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as inspectorParts from './MapInspectorParts.tsx';
import type * as mapTypes from './MapTypes.ts';

/** 检查面板组件属性。 */
export interface MapInspectorProps {
  readonly node: mapTypes.SessionMapNode | undefined;                        /** 当前选中的会话节点 */
  readonly botId: string;                                                    /** 当前机器人 ID */
  readonly botName: string;                                                  /** 当前机器人展示名称 */
  readonly focusForkTick: number;                                            /** 外部点击分叉微按钮触发聚焦 */
  readonly onClose: () => void;                                              /** 关闭右侧检查面板回调 */
  readonly onSelectNode: (input: { readonly sessionId: string }) => void;    /** 跳转到指定节点回调 */
  readonly onLocateChat: (input: { readonly sessionId: string }) => void;    /** 定位到对话流视图回调 */
  readonly onInspectLog: (input: {
    readonly sessionId: string;
    readonly viewMode?: types.SessionLogViewMode;
  }) => void;                                                                /** 打开执行轨迹抽屉回调 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;   /** 停止运行中会话回调 */
  readonly onForkSubmitted: (input: {
    readonly newSessionId: string;
  }) => void;                                                                /** 分叉提交成功回调 */
}

/**
 * 渲染会话地图右侧轻量检查与分叉创建面板。
 * @param props 检查面板属性。
 * @returns 面板 JSX 元素或空。
 */
export function MapInspector(props: MapInspectorProps): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();
  const [detail, setDetail] = react.useState<types.SessionDetail | undefined>(undefined);
  const [loadingDetail, setLoadingDetail] = react.useState<boolean>(false);
  const [forkDraft, setForkDraft] = react.useState<string>('');
  const [forkSubmitting, setForkSubmitting] = react.useState<boolean>(false);
  const forkInputRef = react.useRef<HTMLTextAreaElement | null>(null);
  const sendMessage = chatStoreMod.useChatStore((state) => state.sendMessage);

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
    if (props.focusForkTick > 0 && forkInputRef.current !== null) {
      forkInputRef.current.focus();
    }
  }, [props.focusForkTick]);

  if (node === undefined) return null;

  let statusMeta = inspectorParts.INSPECTOR_STATUS_MAP.idle;
  const matchedStatus = inspectorParts.INSPECTOR_STATUS_MAP[node.state];
  if (matchedStatus !== undefined) {
    statusMeta = matchedStatus;
  }

  const handleSubmitFork = async (): Promise<void> => {
    const cleanText = forkDraft.trim();
    if (cleanText.length === 0 || forkSubmitting || props.botId.length === 0) return;

    let forkPayloadText = cleanText;
    let contextSnippet = node.replyPreview.trim();
    if (contextSnippet.length === 0) {
      contextSnippet = node.promptPreview.trim();
    }
    if (contextSnippet.length > 0) {
      const singleLine = contextSnippet.replace(/\s+/gu, ' ').slice(0, 120);
      forkPayloadText = `【回复的消息：${singleLine}】\n${cleanText}`;
    }

    setForkSubmitting(true);
    try {
      const createdId = await sendMessage({
        botId: props.botId,
        botName: props.botName,
        text: forkPayloadText,
        forkFromSessionId: node.id,
      });
      setForkDraft('');
      if (createdId !== undefined && createdId.length > 0) {
        void antdMsg.success(`已从该节点分叉新并发会话 ${createdId.slice(-6)}`);
        props.onForkSubmitted({ newSessionId: createdId });
      }
    } finally {
      setForkSubmitting(false);
    }
  };

  const isWork = node.kind === 'work';
  let kindTagColor = 'cyan';
  let kindTagLabel = '前台主干';
  let parentActionPrefix = '分叉自父节点';
  if (isWork) {
    kindTagColor = 'gold';
    kindTagLabel = '后台分支';
    parentActionPrefix = '派生自前台父节点';
  }

  return (
    <aside
      className="jb-smap-inspector"
      aria-label="会话节点检查面板"
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      <header className="jb-smap-inspector__head">
        <div className="jb-smap-inspector__title-row">
          <div className="jb-smap-inspector__chips">
            <antd.Tag color={kindTagColor} style={{ marginInlineEnd: 0 }}>
              {kindTagLabel}
            </antd.Tag>
            <antd.Tag color={statusMeta.color} style={{ marginInlineEnd: 0 }}>
              {statusMeta.label}
            </antd.Tag>
            <button
              type="button"
              className="jb-mono-chip jb-mono-chip--btn"
              title="复制完整 20 位会话编号"
              onClick={() => {
                void navigator.clipboard.writeText(node.id).then(() => {
                  void antdMsg.success('已复制 20 位会话 ID');
                });
              }}
            >
              <span>{node.id}</span>
              <antdIcons.CopyOutlined />
            </button>
          </div>
          <antd.Button
            type="text"
            size="small"
            icon={<antdIcons.CloseOutlined />}
            aria-label="关闭检查面板"
            onClick={props.onClose}
          />
        </div>

        <div className="jb-smap-inspector__meta">
          <span>耗时 {inspectorParts.formatElapsedLabel({ ms: node.elapsedMs })}</span>
          <span>·</span>
          <span>{String(node.steps)} 步</span>
          <span>·</span>
          <span>{String(node.messageCount)} 条消息</span>
          {node.model.length > 0 && (
            <>
              <span>·</span>
              <span className="jb-smap-inspector__model">{node.model}</span>
            </>
          )}
        </div>

        <inspectorParts.InspectorBotAttribution node={node} />

        {node.forkFromSessionId !== null && (
          <button
            type="button"
            className="jb-smap-inspector__parent-link"
            onClick={() => {
              if (node.forkFromSessionId !== null) {
                props.onSelectNode({ sessionId: node.forkFromSessionId });
              }
            }}
          >
            <antdIcons.ForkOutlined />
            <span>
              {parentActionPrefix} #{node.forkFromSessionId.slice(-6)}
            </span>
          </button>
        )}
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

      <div className="jb-smap-inspector__fork-box">
        <div className="jb-smap-inspector__fork-head">
          <antdIcons.ForkOutlined style={{ color: 'var(--jb-cyan)' }} />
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
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder="输入分叉后的新指令，将继承本节点摘要并在地图旁路并发运行…"
          onChange={(ev) => setForkDraft(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
              ev.preventDefault();
              void handleSubmitFork();
            }
          }}
        />
        <div className="jb-smap-inspector__fork-foot">
          <antd.Button
            type="primary"
            size="small"
            icon={<antdIcons.ForkOutlined />}
            loading={forkSubmitting}
            disabled={forkDraft.trim().length === 0 || props.botId.length === 0}
            onClick={() => void handleSubmitFork()}
          >
            发送分叉
          </antd.Button>
        </div>
      </div>
    </aside>
  );
}
