/**
 * 积木 AI 工作区右侧单会话无遮罩执行轨迹分栏面板组件（归位 web/shared/）：
 * 1. 仅在「工作区」视图针对当前选中具体会话按需展开（零遮罩、不压暗左侧工作区对话流）；
 * 2. 时间轨迹模式升级为纯 DOM + Sass N 层线条分块树形调用视图，直出 4 类精简预设模板卡片；
 * 3. 全面交由 web/shared/PaneResizeHook.ts 接管双模式记宽与 85% 大屏放大拖拽；
 * 4. 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import * as botStoreMod from '../stores/BotStore.ts';
import * as sessionLogStoreMod from '../stores/SessionLogStore.ts';
import type * as types from '../types/Types.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as paneResize from './PaneResizeHook.ts';
import * as sessionReadableMdPane from './SessionReadableMdPane.tsx';
import * as traceMatrixView from './TraceMatrixView.tsx';
import * as stepCards from './TraceStepCards.tsx';
import * as traceParser from './TraceTimelineParser.ts';
import * as traceTreeBuilder from './TraceTreeBuilder.ts';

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

/** 拖拽调整分栏宽度允许占用的最大视口比例（放宽至 88%，便于浏览宽表格）。 */
const MAX_TRACE_VIEWPORT_RATIO = 0.88;

/** 一键大屏放大模式占用的视口宽度比例（85%）。 */
const EXPANDED_VIEWPORT_RATIO = 0.85;

/** 时间轨迹与原始日志持久化宽度键名。 */
const TRACE_TIMELINE_WIDTH_KEY = 'jb:layout:trace-timeline-width';

/** 链路矩阵持久化宽度键名。 */
const TRACE_MATRIX_WIDTH_KEY = 'jb:layout:trace-matrix-width';

/**
 * 渲染工作区右侧单会话 20 位 ID 无遮罩按需执行轨迹分栏面板。
 * 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 * @returns 右侧执行轨迹分栏 JSX 元素（未开启时不占用任何界面宽度）。
 */
export function SessionLogDrawer(): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅执行轨迹全局状态与本地分支展开/载荷弹窗状态
  //==========================================================
  /** 树形视图下各分支节点折叠/展开状态映射。 */
  const [branchExpandedIds, setBranchExpandedIds] = react.useState<Record<string, true>>({});
  /** 树形视图下各节点原文摘要展开状态映射。 */
  const [detailExpandedIds, setDetailExpandedIds] = react.useState<Record<string, true>>({});
  /** 可读详情 (.md) 页签专用手动刷新脉冲计数。 */
  const [readableRefreshTick, setReadableRefreshTick] = react.useState<number>(0);
  /** 当前抽屉已缓存的可读 Markdown 正文（供顶栏复制按钮在可读详情页签复用）。 */
  const [cachedReadableMd, setCachedReadableMd] = react.useState<{
    /** 缓存归属的 20 位会话编号。 */
    readonly sessionId: string;
    /** 已加载的 Markdown 正文文本。 */
    readonly markdown: string;
  }>({ sessionId: '', markdown: '' });
  /** 标记已完成默认关键主干初始化展开的会话编号，防止 1.5s 轮询覆盖用户手工折叠。 */
  const initBranchSidRef = react.useRef<string>('');
  /** 当前弹窗展示的完整脱敏 JSON 载荷快照。 */
  const [payloadModal, setPayloadModal] = react.useState<
    | {
        /** 载荷快照文件名标题。 */
        readonly title: string;
        /** 格式化截断后的 JSON 正文文本。 */
        readonly text: string;
      }
    | undefined
  >(undefined);

  const open = sessionLogStoreMod.useSessionLogStore((state) => state.open);
  const sourceAvailable = botStoreMod.useBotStore((state) => state.health?.sourceAvailable === true);
  const sessionId = sessionLogStoreMod.useSessionLogStore((state) => state.targetSessionId);
  const sessionModel = sessionLogStoreMod.useSessionLogStore((state) => state.sessionModel);
  const isTargetRunning = sessionLogStoreMod.useSessionLogStore((state) => state.targetRunning);
  const viewMode = sessionLogStoreMod.useSessionLogStore((state) => state.viewMode);
  const logLines = sessionLogStoreMod.useSessionLogStore((state) => state.lines);
  const treeSteps = sessionLogStoreMod.useSessionLogStore((state) => state.treeSteps);
  const loadingLog = sessionLogStoreMod.useSessionLogStore((state) => state.loading);
  const logError = sessionLogStoreMod.useSessionLogStore((state) => state.error);
  const isExpandedWide = sessionLogStoreMod.useSessionLogStore((state) => state.expanded);
  const setViewMode = sessionLogStoreMod.useSessionLogStore((state) => state.setViewMode);
  const toggleExpanded = sessionLogStoreMod.useSessionLogStore((state) => state.toggleExpanded);
  const setExpanded = sessionLogStoreMod.useSessionLogStore((state) => state.setExpanded);
  const refreshSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.refreshSessionLog);
  const closeSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.closeSessionLog);

  //==========================================================
  //  2. 委托扩展 PaneResizeHook 接管宽度、构造 N 层树形轨迹并维护主干展开态
  //==========================================================
  let activeStorageKey = TRACE_TIMELINE_WIDTH_KEY;
  let activeDefaultWidth = DEFAULT_TRACE_PANE_WIDTH;
  if (viewMode === 'matrix') {
    activeStorageKey = TRACE_MATRIX_WIDTH_KEY;
    activeDefaultWidth = DEFAULT_MATRIX_PANE_WIDTH;
  }

  const traceResize = paneResize.usePaneResize({
    storageKey: activeStorageKey,
    defaultWidth: activeDefaultWidth,
    minWidth: MIN_TRACE_PANE_WIDTH,
    getMaxWidth: () => Math.max(MIN_TRACE_PANE_WIDTH, Math.floor(window.innerWidth * MAX_TRACE_VIEWPORT_RATIO)),
    edge: 'left',
    disabled: !open,
    expanded: isExpandedWide,
    expandedViewportRatio: EXPANDED_VIEWPORT_RATIO,
    onExitExpanded: () => setExpanded({ expanded: false }),
  });

  const traceRoots = react.useMemo(() => {
    return traceTreeBuilder.buildTraceTree({ treeSteps, lines: logLines });
  }, [treeSteps, logLines]);

  const treeStats = react.useMemo(() => {
    return traceTreeBuilder.computeTreeStats({ roots: traceRoots });
  }, [traceRoots]);

  const matrixNodes = react.useMemo(() => {
    if (logLines.length > 0) return traceParser.parseTraceTimeline({ lines: logLines });

    return traceTreeBuilder.convertTreeToMatrixNodes({ roots: traceRoots });
  }, [logLines, traceRoots]);

  react.useEffect(() => {
    initBranchSidRef.current = '';
    setBranchExpandedIds({});
    setDetailExpandedIds({});
    setCachedReadableMd({ sessionId: '', markdown: '' });
  }, [sessionId]);

  react.useEffect(() => {
    if (sessionId.length === 0 || traceRoots.length === 0) return;
    if (initBranchSidRef.current === sessionId) return;

    initBranchSidRef.current = sessionId;
    setBranchExpandedIds(traceTreeBuilder.collectDefaultExpandedBranchIds({ roots: traceRoots }));
  }, [sessionId, traceRoots]);

  react.useEffect(() => {
    if (!open || !isTargetRunning) return undefined;

    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;

      void refreshSessionLog({ silent: true });
    }, LIVE_LOG_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [open, isTargetRunning, refreshSessionLog]);

  //==========================================================
  //  3. 绑定分支折叠/展开、一键全展与主干视图、载荷 JSON 查看及 VSCode 跳转回调
  //==========================================================
  const toggleBranch = react.useCallback((id: string) => {
    setBranchExpandedIds((prev) => {
      const next: Record<string, true> = { ...prev };
      if (next[id] === true) {
        delete next[id];
        return next;
      }
      next[id] = true;
      return next;
    });
  }, []);

  const toggleDetail = react.useCallback((id: string) => {
    setDetailExpandedIds((prev) => {
      const next: Record<string, true> = { ...prev };
      if (next[id] === true) {
        delete next[id];
        return next;
      }
      next[id] = true;
      return next;
    });
  }, []);

  const expandAllBranches = react.useCallback(() => {
    const allMap: Record<string, true> = {};
    for (const branchId of treeStats.branchIds) {
      allMap[branchId] = true;
    }
    setBranchExpandedIds(allMap);
  }, [treeStats.branchIds]);

  const expandMainlineBranches = react.useCallback(() => {
    setBranchExpandedIds(traceTreeBuilder.collectDefaultExpandedBranchIds({ roots: traceRoots }));
  }, [traceRoots]);

  const collapseAllBranches = react.useCallback(() => {
    setBranchExpandedIds({});
  }, []);

  const inspectPayload = react.useCallback(
    (ref: types.TracePayloadRef) => {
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
    },
    [antdMsg],
  );

  const handleOpenLocation = react.useCallback(
    (location: string) => {
      if (!stepCards.canShowSourceLocation({ location, sourceAvailable })) return;

      void apiClient.openInVscode({ location }).then(
        (res) => {
          void antdMsg.success(`已在 VSCode 打开 ${res.opened}`);
        },
        (err: unknown) => {
          void antdMsg.error(`打开 VSCode 失败：${errorUtils.extractErrorMessage({ err })}`);
        },
      );
    },
    [antdMsg, sourceAvailable],
  );

  if (!open) return null;

  let modalTitle = '载荷快照';
  let modalText = '';
  if (payloadModal !== undefined) {
    modalTitle = `载荷快照：${payloadModal.title}`;
    modalText = payloadModal.text;
  }

  let paneClass = 'jb-trace-pane jb-trace-pane--open';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--left jb-trace-pane__resizer';
  if (traceResize.isResizing) {
    paneClass += ' is-resizing';
    resizerClass += ' is-active';
  }

  let bodyClass = 'jb-trace-pane__body';
  let sessionLogClass = 'jb-session-log';
  if (viewMode === 'matrix') {
    bodyClass += ' jb-trace-pane__body--matrix';
    sessionLogClass += ' jb-session-log--matrix';
  }

  let expandBtnLabel = '放大';
  let expandBtnTip = '展开至大屏宽度（85% 视口），方便浏览宽链路矩阵表格';
  let expandBtnIcon = <antdIcons.FullscreenOutlined />;
  if (isExpandedWide) {
    expandBtnLabel = '还原';
    expandBtnTip = '还原为上次轨迹分栏宽度';
    expandBtnIcon = <antdIcons.FullscreenExitOutlined />;
  }

  const hasTraceData = traceRoots.length > 0 || logLines.length > 0;
  let copyText = logLines.join('\n');
  if (copyText.length === 0 && treeSteps.length > 0) {
    copyText = JSON.stringify(treeSteps, null, 2);
  }
  let copyBtnTip = '复制完整会话轨迹日志';
  let copySuccessTip = '已复制完整会话轨迹日志';
  if (viewMode === 'readable') {
    copyBtnTip = '复制当前会话可读详情 (.md)';
    copySuccessTip = '已复制可读详情 Markdown';
    if (cachedReadableMd.sessionId === sessionId) {
      copyText = cachedReadableMd.markdown;
    }
    if (cachedReadableMd.sessionId !== sessionId) {
      copyText = '';
    }
  }

  let treeTipText = '垂直与折角线展示嵌套调用链';
  if (sourceAvailable) {
    treeTipText = '垂直与折角线展示嵌套调用链 · 点击位置直达 VSCode';
  }

  return (
    <aside
      className={paneClass}
      style={{ width: traceResize.width }}
      aria-label="工作区会话右侧执行轨迹分栏面板"
    >
      <div
        className={resizerClass}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整执行轨迹分栏宽度（双击恢复默认）"
        title="拖动调整宽度，双击恢复默认宽度"
        onPointerDown={traceResize.handlePointerDown}
        onDoubleClick={traceResize.handleResetWidth}
      />

      <div className="jb-trace-pane__inner">
        <header className="jb-trace-pane__header">
          <div className="jb-session-log__title">
            <antdIcons.BranchesOutlined className="jb-icon-cyan" />
            <span>执行轨迹</span>
            {isTargetRunning && <antd.Tag color="processing">实时追踪</antd.Tag>}
          </div>

          <div className="jb-trace-pane__controls">
            <antd.Segmented
              size="small"
              value={viewMode}
              options={[
                { label: '树形轨迹', value: 'timeline' },
                { label: '链路矩阵', value: 'matrix' },
                { label: '可读详情 (.md)', value: 'readable' },
                { label: '原始日志', value: 'raw' },
              ]}
              onChange={(val) => {
                if (val === 'timeline' || val === 'matrix' || val === 'readable' || val === 'raw') {
                  setViewMode({ viewMode: val });
                }
              }}
            />
            <antd.Tooltip title={expandBtnTip}>
              <antd.Button
                size="small"
                icon={expandBtnIcon}
                aria-label={expandBtnTip}
                onClick={toggleExpanded}
              >
                {expandBtnLabel}
              </antd.Button>
            </antd.Tooltip>
            <antd.Tooltip title={copyBtnTip}>
              <antd.Button
                size="small"
                icon={<antdIcons.CopyOutlined />}
                disabled={copyText.length === 0}
                onClick={() => {
                  void clipboardUtils.copyTextSafe({ text: copyText }).then((copied) => {
                    if (copied) {
                      void antdMsg.success(copySuccessTip);
                      return;
                    }
                    void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
                  });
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
                onClick={() => {
                  if (viewMode === 'readable') {
                    setReadableRefreshTick((prev) => prev + 1);
                    void refreshSessionLog({ silent: true });
                    return;
                  }
                  void refreshSessionLog({ silent: false });
                }}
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

        <div className={bodyClass}>
          <div className={sessionLogClass}>
            <div className="jb-session-log__meta">
              <span className="jb-mono-chip">会话：{sessionId}</span>
              {sessionModel.length > 0 && <span className="jb-mono-chip">模型：{sessionModel}</span>}
              <span className="jb-mono-chip">
                节点：{String(treeStats.totalCount)} · {String(treeStats.maxDepth + 1)} 层
              </span>
            </div>

            {viewMode !== 'readable' && logError.length > 0 && (
              <antd.Alert type="error" showIcon message="加载轨迹失败" description={logError} />
            )}

            {viewMode !== 'readable' && loadingLog && !hasTraceData && (
              <div className="jb-pending-card">
                <antd.Spin size="small" />
                <span>正在读取执行轨迹…</span>
              </div>
            )}

            {viewMode !== 'readable' && !loadingLog && !hasTraceData && logError.length === 0 && (
              <div className="jb-empty-hint">当前会话尚未产生执行轨迹记录。</div>
            )}

            {viewMode === 'readable' && (
              <sessionReadableMdPane.SessionReadableMdPane
                sessionId={sessionId}
                isTargetRunning={isTargetRunning}
                externalRefreshTick={readableRefreshTick}
                onMarkdownLoaded={(loaded) => setCachedReadableMd(loaded)}
              />
            )}

            {hasTraceData && viewMode === 'timeline' && (
              <div className="jb-trace-tree-wrap">
                {treeStats.branchIds.length > 0 && (
                  <div className="jb-trace-tree__toolbar">
                    <span className="jb-trace-tip">{treeTipText}</span>
                    <div className="jb-trace-tree__tool-btns">
                      <antd.Button size="small" type="text" onClick={expandMainlineBranches}>
                        关键主干
                      </antd.Button>
                      <antd.Button size="small" type="text" onClick={expandAllBranches}>
                        全部展开
                      </antd.Button>
                      <antd.Button size="small" type="text" onClick={collapseAllBranches}>
                        全部折叠
                      </antd.Button>
                    </div>
                  </div>
                )}

                <stepCards.TraceTreeView
                  roots={traceRoots}
                  branchExpandedIds={branchExpandedIds}
                  detailExpandedIds={detailExpandedIds}
                  onToggleBranch={toggleBranch}
                  onToggleDetail={toggleDetail}
                  onInspectPayload={inspectPayload}
                  onOpenLocation={handleOpenLocation}
                  sourceAvailable={sourceAvailable}
                />
              </div>
            )}

            {hasTraceData && viewMode === 'matrix' && (
              <traceMatrixView.TraceMatrixView
                nodes={matrixNodes}
                onInspectPayload={inspectPayload}
                onOpenLocation={handleOpenLocation}
              />
            )}

            {hasTraceData && viewMode === 'raw' && (
              <div className="jb-session-log__lines" role="log" aria-label="单会话原始轨迹日志">
                {logLines.length === 0 && (
                  <div className="jb-empty-hint">当前仅有结构化 JSON 轨迹，尚无纯文本切片行。</div>
                )}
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
