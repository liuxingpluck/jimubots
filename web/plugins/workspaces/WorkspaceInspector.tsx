/**
 * 积木 AI 工作区地图右侧节点详情与多级分叉面板（WorkspaceInspector）：
 * 1. 复用 MapInspectorParts 展示会话元数据、多 Bot 归属与 Markdown 问答内容；
 * 2. 一键打开共用的 SessionLogDrawer「时间轨迹」或「链路矩阵」视图；
 * 3. 内嵌 WorkspaceForkBox 组件，支持选择「前台 / 后台」与执行 Bot 在任意节点分叉。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import type * as types from '../../core/Types.ts';
import * as inspectorParts from '../session-map/MapInspectorParts.tsx';
import type * as mapTypes from '../session-map/MapTypes.ts';
import * as forkBox from './WorkspaceForkBox.tsx';

/** 工作区节点详情面板属性。 */
export interface WorkspaceInspectorProps {
  readonly workspaceId: string;                                                /** 当前工作区 ID */
  readonly defaultBotId: string;                                               /** 工作区默认机器人 ID */
  readonly node: mapTypes.SessionMapNode | undefined;                          /** 当前选中节点 */
  readonly focusForkTick: number;                                              /** 外部点击分叉微按钮触发聚焦 */
  readonly onClose: () => void;                                                /** 关闭面板回调 */
  readonly onSelectNode: (input: { readonly sessionId: string }) => void;      /** 跳转节点回调 */
  readonly onLocateChat: (input: { readonly sessionId: string }) => void;      /** 跳至 Bot 聊天流回调 */
  readonly onInspectLog: (input: {
    readonly sessionId: string;
    readonly viewMode?: types.SessionLogViewMode;
  }) => void;                                                                  /** 打开共用执行轨迹抽屉 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;     /** 停止运行中会话 */
}

/**
 * 渲染工作区树形地图右侧节点详情、轨迹入口与任意节点分叉表单。
 * @param props 检查面板属性。
 * @returns 检查面板 JSX 元素或空。
 */
export function WorkspaceInspector(props: WorkspaceInspectorProps): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();
  const [detail, setDetail] = react.useState<types.SessionDetail | undefined>(undefined);
  const [loadingDetail, setLoadingDetail] = react.useState<boolean>(false);
  const prevSelectedIdRef = react.useRef<string>('');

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
    const nodeChanged = prevSelectedIdRef.current !== selectedId;
    prevSelectedIdRef.current = selectedId;
    if (nodeChanged) {
      setDetail(undefined);
    }
    if (selectedId.length === 0) {
      setLoadingDetail(false);
      return undefined;
    }

    let cancelled = false;
    if (nodeChanged) {
      setLoadingDetail(true);
    }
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

  if (node === undefined) return null;

  let statusMeta = inspectorParts.INSPECTOR_STATUS_MAP.idle;
  const matchedStatus = inspectorParts.INSPECTOR_STATUS_MAP[node.state];
  if (matchedStatus !== undefined) {
    statusMeta = matchedStatus;
  }

  let defaultBotGuess = node.currentBotId.trim();
  if (defaultBotGuess.length === 0) {
    defaultBotGuess = node.botId.trim();
  }

  const isWork = node.kind === 'work';
  let kindTagColor = 'cyan';
  let kindTagLabel = '前台主干';
  let parentPrefix = '分叉自父节点';
  if (isWork) {
    kindTagColor = 'gold';
    kindTagLabel = '后台分支';
    parentPrefix = '派生自父节点';
  }

  return (
    <aside
      className="jb-smap-inspector"
      aria-label="工作区会话节点详情面板"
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
                void navigator.clipboard.writeText(node.id).then(
                  () => {
                    void antdMsg.success('已复制 20 位会话 ID');
                  },
                  () => {
                    void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
                  },
                );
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
              {parentPrefix} #{node.forkFromSessionId.slice(-6)}
            </span>
          </button>
        )}
      </header>

      <inspectorParts.InspectorReadView node={node} detail={detail} loadingDetail={loadingDetail} />

      <div className="jb-smap-inspector__actions">
        <antd.Button
          size="small"
          icon={<antdIcons.ProfileOutlined />}
          onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'timeline' })}
        >
          时间轨迹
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
          icon={<antdIcons.MessageOutlined />}
          onClick={() => props.onLocateChat({ sessionId: node.id })}
        >
          Bot 对话流
        </antd.Button>
        {node.state === 'running' && (
          <antd.Button
            size="small"
            danger
            icon={<antdIcons.StopOutlined />}
            onClick={() => props.onStopSession({ sessionId: node.id })}
          >
            停止会话
          </antd.Button>
        )}
      </div>

      <forkBox.WorkspaceForkBox
        key={`${props.workspaceId}:${node.id}`}
        workspaceId={props.workspaceId}
        defaultBotId={props.defaultBotId}
        sourceSessionId={node.id}
        defaultBotGuess={defaultBotGuess}
        focusTick={props.focusForkTick}
        isArchived={node.state === 'archived'}
      />
    </aside>
  );
}
