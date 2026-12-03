/**
 * 积木 AI 右侧单会话无遮罩常驻执行轨迹分栏面板组件：
 * 1. 嵌在主工作区右侧 Flex 分栏（零遮罩、不压暗左侧对话流，可随时点选切换任意会话轨迹）；
 * 2. 支持「时间轨迹 / 链路矩阵 / 原始日志」三视图，矩阵模式自动扩宽至 680px 并支持拖拽左边界调宽或一键收起；
 * 3. 原生呈现第 0 步入口 API 与经过函数链，支持脱敏载荷 JSON 弹窗与源码一键跳转 VSCode。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import type * as types from '../../core/Types.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as traceMatrixView from './TraceMatrixView.tsx';
import * as stepCards from './TraceStepCards.tsx';
import * as traceParser from './TraceTimelineParser.ts';

/** 分栏开启且会话尚在运行时的轨迹自动刷新间隔（1.5 秒）。 */
const LIVE_LOG_POLL_MS = 1500;

/** 载荷 JSON 弹窗最大展示字符上限（64KB，防超大文本卡死渲染）。 */
const MAX_PAYLOAD_PREVIEW_CHARS = 65_536;

/** 时间轨迹与原始日志默认分栏宽度（像素）。 */
const DEFAULT_TRACE_PANE_WIDTH = 560;

/** 链路矩阵默认自动扩宽分栏宽度（像素）。 */
const DEFAULT_MATRIX_PANE_WIDTH = 680;

/** 拖拽调整分栏宽度的最小像素下限。 */
const MIN_TRACE_PANE_WIDTH = 360;

/** 拖拽调整分栏宽度的最大像素上限。 */
const MAX_TRACE_PANE_WIDTH = 1120;

/**
 * 从当前连续聊天流条目或运行中元信息解析目标会话实际使用的模型标识。
 * @param input 会话编号、连续消息流条目与运行中回合表。
 * @returns 模型标识字符串（未知返回空串）。
 */
function resolveSessionModel(input: {
  readonly sessionId: string;
  readonly timelineEntries: readonly types.ChatStreamEntry[];
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
}): string {
  if (input.sessionId.length === 0) return '';

  const activeRun = input.runningTurns[input.sessionId];
  if (activeRun !== undefined && typeof activeRun.model === 'string' && activeRun.model.trim().length > 0) {
    return activeRun.model.trim();
  }
  const matchedEntry = input.timelineEntries.find((item) => {
    return (
      item.sessionId === input.sessionId
      && typeof item.sessionModel === 'string'
      && item.sessionModel.trim().length > 0
    );
  });
  if (matchedEntry !== undefined && matchedEntry.sessionModel !== undefined) {
    return matchedEntry.sessionModel.trim();
  }
  return '';
}

/**
 * 将拖拽目标宽度安全钳位在可读范围与当前视口可用空间内。
 * @param rawWidth 原始计算宽度（像素）。
 * @returns 钳位后的分栏宽度（像素）。
 */
function clampPaneWidth(rawWidth: number): number {
  const viewportCap = Math.max(MIN_TRACE_PANE_WIDTH, Math.floor(window.innerWidth * 0.72));
  const maxWidth = Math.min(MAX_TRACE_PANE_WIDTH, viewportCap);
  return Math.max(MIN_TRACE_PANE_WIDTH, Math.min(maxWidth, Math.round(rawWidth)));
}

/**
 * 渲染右侧单会话 20 位 ID 无遮罩常驻执行轨迹分栏面板。
 * @returns 右侧执行轨迹分栏 JSX 元素。
 */
export function SessionLogDrawer(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [expandedIds, setExpandedIds] = react.useState<Record<string, true>>({});
  const [timelineWidth, setTimelineWidth] = react.useState<number>(DEFAULT_TRACE_PANE_WIDTH);
  const [matrixWidth, setMatrixWidth] = react.useState<number>(DEFAULT_MATRIX_PANE_WIDTH);
  const [isResizing, setIsResizing] = react.useState<boolean>(false);
  const [payloadModal, setPayloadModal] = react.useState<{
    readonly title: string;
    readonly text: string;
  } | undefined>(undefined);
  const resizeCleanupRef = react.useRef<(() => void) | undefined>(undefined);

  const open = chatStoreMod.useChatStore((state) => state.logDrawerOpen);
  const sessionId = chatStoreMod.useChatStore((state) => state.logTargetSessionId);
  const viewMode = chatStoreMod.useChatStore((state) => state.logViewMode);
  const logLines = chatStoreMod.useChatStore((state) => state.logLines);
  const loadingLog = chatStoreMod.useChatStore((state) => state.loadingLog);
  const logError = chatStoreMod.useChatStore((state) => state.logError);
  const timelineEntries = chatStoreMod.useChatStore((state) => state.timelineEntries);
  const runningTurns = chatStoreMod.useChatStore((state) => state.runningTurns);
  const setLogViewMode = chatStoreMod.useChatStore((state) => state.setLogViewMode);
  const refreshSessionLog = chatStoreMod.useChatStore((state) => state.refreshSessionLog);
  const closeSessionLog = chatStoreMod.useChatStore((state) => state.closeSessionLog);
  const workspaceMapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);

  const wsMatchedNode = react.useMemo(() => {
    if (sessionId.length === 0 || workspaceMapSnapshot === undefined) return undefined;

    return workspaceMapSnapshot.nodes.find((item) => item.id === sessionId);
  }, [sessionId, workspaceMapSnapshot]);

  const isTargetRunning =
    sessionId.length > 0
    && (runningTurns[sessionId] !== undefined || (wsMatchedNode !== undefined && wsMatchedNode.state === 'running'));
  const sessionModel = react.useMemo(() => {
    const fromChat = resolveSessionModel({ sessionId, timelineEntries, runningTurns });
    if (fromChat.length > 0) return fromChat;

    if (wsMatchedNode !== undefined && wsMatchedNode.model.trim().length > 0) {
      return wsMatchedNode.model.trim();
    }
    return '';
  }, [sessionId, timelineEntries, runningTurns, wsMatchedNode]);
  const traceNodes = react.useMemo(() => traceParser.parseTraceTimeline({ lines: logLines }), [logLines]);

  react.useEffect(() => {
    setExpandedIds({});
  }, [sessionId]);

  react.useEffect(() => {
    if (!open || !isTargetRunning) return undefined;

    const timerId = window.setInterval(() => {
      void refreshSessionLog({ silent: true });
    }, LIVE_LOG_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [open, isTargetRunning, refreshSessionLog]);

  react.useEffect(() => {
    return () => {
      if (resizeCleanupRef.current !== undefined) {
        resizeCleanupRef.current();
      }
    };
  }, []);

  const toggleNode = react.useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next: Record<string, true> = { ...prev };
      if (next[id] === true) {
        delete next[id];
        return next;
      }
      next[id] = true;
      return next;
    });
  }, []);

  const inspectPayload = react.useCallback((ref: traceParser.TracePayloadRef) => {
    void apiClient.fetchLogPayload({ date: ref.date, file: ref.file }).then(
      (data) => {
        let fullText = '';
        const rawFormatted: unknown = JSON.stringify(data, null, 2);
        if (typeof rawFormatted === 'string') {
          fullText = rawFormatted;
        }
        let shownText = fullText;
        if (fullText.length > MAX_PAYLOAD_PREVIEW_CHARS) {
          const totalChars = String(fullText.length);
          shownText = `${fullText.slice(0, MAX_PAYLOAD_PREVIEW_CHARS)}\n…（已截断，共 ${totalChars} 字符）`;
        }
        setPayloadModal({ title: ref.file, text: shownText });
      },
      () => {
        void antdMsg.error('读取载荷 JSON 快照失败');
      },
    );
  }, [antdMsg]);

  const handleOpenLocation = react.useCallback((location: string) => {
    void apiClient.openInVscode({ location }).then(
      (res) => {
        void antdMsg.success(`已在 VSCode 打开 ${res.opened}`);
      },
      (err: unknown) => {
        let errText = String(err);
        if (err instanceof Error) {
          errText = err.message;
        }
        void antdMsg.error(`打开 VSCode 失败：${errText}`);
      },
    );
  }, [antdMsg]);

  let activeWidth = timelineWidth;
  if (viewMode === 'matrix') {
    activeWidth = matrixWidth;
  }

  const handleResizePointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (!open || ev.button !== 0) return;

    ev.preventDefault();
    if (resizeCleanupRef.current !== undefined) {
      resizeCleanupRef.current();
    }
    const startX = ev.clientX;
    const startWidth = activeWidth;
    const targetMode = viewMode;
    setIsResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const handleMove = (moveEv: PointerEvent): void => {
      const nextWidth = clampPaneWidth(startWidth + (startX - moveEv.clientX));
      if (targetMode === 'matrix') {
        setMatrixWidth(nextWidth);
        return;
      }
      setTimelineWidth(nextWidth);
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setIsResizing(false);
      resizeCleanupRef.current = undefined;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const handleResetWidth = (): void => {
    if (viewMode === 'matrix') {
      setMatrixWidth(DEFAULT_MATRIX_PANE_WIDTH);
      return;
    }
    setTimelineWidth(DEFAULT_TRACE_PANE_WIDTH);
  };

  const timelineItems = react.useMemo(() => {
    return traceNodes.map((node) => ({
      key: node.id,
      color: stepCards.resolveTagColor({ tag: node.tag, isError: node.isError }),
      content: (
        <stepCards.TraceRootCard
          node={node}
          expandedIds={expandedIds}
          onToggle={toggleNode}
          onInspectPayload={inspectPayload}
          onOpenLocation={handleOpenLocation}
        />
      ),
    }));
  }, [traceNodes, expandedIds, toggleNode, inspectPayload, handleOpenLocation]);

  let modalTitle = '载荷快照';
  let modalText = '';
  if (payloadModal !== undefined) {
    modalTitle = `载荷快照：${payloadModal.title}`;
    modalText = payloadModal.text;
  }

  let paneClass = 'jb-trace-pane';
  if (open) {
    paneClass += ' jb-trace-pane--open';
  }
  if (isResizing) {
    paneClass += ' is-resizing';
  }
  let paneWidth = 0;
  if (open) {
    paneWidth = activeWidth;
  }

  return (
    <aside
      className={paneClass}
      style={{ width: paneWidth }}
      aria-label="右侧执行轨迹分栏面板"
      aria-hidden={!open}
    >
      {open && (
        <div
          className="jb-trace-pane__resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整执行轨迹分栏宽度（双击恢复默认）"
          title="拖动调整宽度，双击恢复默认宽度"
          onPointerDown={handleResizePointerDown}
          onDoubleClick={handleResetWidth}
        />
      )}

      {open && (
        <div className="jb-trace-pane__inner">
          <header className="jb-trace-pane__header">
            <div className="jb-session-log__title">
              <antdIcons.BranchesOutlined style={{ color: 'var(--jb-cyan)' }} />
              <span>执行轨迹</span>
              {isTargetRunning && <antd.Tag color="processing">实时追踪</antd.Tag>}
            </div>

            <div className="jb-trace-pane__controls">
              <antd.Segmented
                size="small"
                value={viewMode}
                options={[
                  { label: '时间轨迹', value: 'timeline' },
                  { label: '链路矩阵', value: 'matrix' },
                  { label: '原始日志', value: 'raw' },
                ]}
                onChange={(val) => {
                  if (val === 'timeline' || val === 'matrix' || val === 'raw') {
                    setLogViewMode({ viewMode: val });
                  }
                }}
              />
              <antd.Tooltip title="复制完整会话轨迹日志">
                <antd.Button
                  size="small"
                  icon={<antdIcons.CopyOutlined />}
                  disabled={logLines.length === 0}
                  onClick={() => {
                    void navigator.clipboard.writeText(logLines.join('\n')).then(
                      () => {
                        void antdMsg.success('已复制完整会话轨迹日志');
                      },
                      () => {
                        void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
                      },
                    );
                  }}
                >
                  复制
                </antd.Button>
              </antd.Tooltip>
              <antd.Tooltip title="刷新执行轨迹">
                <antd.Button
                  size="small"
                  icon={<antdIcons.ReloadOutlined />}
                  loading={loadingLog}
                  aria-label="刷新执行轨迹"
                  onClick={() => void refreshSessionLog({ silent: false })}
                />
              </antd.Tooltip>
              <antd.Tooltip title="收起执行轨迹分栏">
                <antd.Button
                  size="small"
                  type="text"
                  icon={<antdIcons.CloseOutlined />}
                  aria-label="关闭执行轨迹面板"
                  onClick={closeSessionLog}
                />
              </antd.Tooltip>
            </div>
          </header>

          <div className="jb-trace-pane__body">
            <div className="jb-session-log">
              <div className="jb-session-log__meta">
                <span className="jb-mono-chip">会话：{sessionId}</span>
                {sessionModel.length > 0 && <span className="jb-mono-chip">模型：{sessionModel}</span>}
                <span className="jb-mono-chip">步骤：{String(traceNodes.length)}</span>
                <span className="jb-trace-tip">点击步骤可展开详情 · 点击位置直达 VSCode</span>
              </div>

              {logError.length > 0 && (
                <antd.Alert type="error" showIcon message="加载轨迹失败" description={logError} />
              )}

              {loadingLog && logLines.length === 0 && (
                <div className="jb-pending-card">
                  <antd.Spin size="small" />
                  <span>正在读取执行轨迹…</span>
                </div>
              )}

              {!loadingLog && logLines.length === 0 && logError.length === 0 && (
                <div className="jb-empty-hint">当前会话尚未产生执行轨迹记录。</div>
              )}

              {logLines.length > 0 && viewMode === 'timeline' && (
                <div className="jb-trace-timeline">
                  <antd.Timeline items={timelineItems} />
                </div>
              )}

              {logLines.length > 0 && viewMode === 'matrix' && (
                <traceMatrixView.TraceMatrixView
                  nodes={traceNodes}
                  onInspectPayload={inspectPayload}
                  onOpenLocation={handleOpenLocation}
                />
              )}

              {logLines.length > 0 && viewMode === 'raw' && (
                <div className="jb-session-log__lines" role="log" aria-label="单会话原始轨迹日志">
                  {logLines.map((lineText, idx) => (
                    <div key={`${String(idx)}-${lineText.slice(0, 24)}`} className="jb-log-line">
                      <span className="jb-log-line__no">{String(idx + 1).padStart(3, ' ')}</span>
                      <span className="jb-log-line__text">{lineText}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <antd.Modal
        title={modalTitle}
        open={payloadModal !== undefined}
        onCancel={() => setPayloadModal(undefined)}
        footer={null}
        width={680}
      >
        <pre className="jb-trace-json-pre">{modalText}</pre>
      </antd.Modal>
    </aside>
  );
}
