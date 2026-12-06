/**
 * 积木 AI 独立手机端全屏 5 层树形执行轨迹弹层组件：
 * 1. 以 100vw × 100vh 全屏安全区模态弹层呈现指定 20 位会话的 N 层树形轨迹与原始日志；
 * 2. 内置「关键主干 / 全部展开 / 全部折叠」快捷栏与「树形轨迹 / 原始日志」分段切换；
 * 3. 运行中会话每 1.5 秒自动静默追帧（切至后台 document.hidden 时自动暂停）；
 * 4. 挂载方：web-mobile/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactDom from 'react-dom';
import * as apiClient from '../core/ApiClient.ts';
import * as sessionLogStoreMod from '../stores/SessionLogStore.ts';
import type * as types from '../types/Types.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';
import * as stepCards from './TraceStepCards.tsx';
import * as traceTreeBuilder from './TraceTreeBuilder.ts';

/** 轨迹弹层开启且会话尚在运行时的自动刷新间隔（1.5 秒）。 */
const LIVE_LOG_POLL_MS = 1500;

/** 载荷 JSON 弹窗最大展示字符上限（64KB，防超大文本卡死手机浏览器）。 */
const MAX_PAYLOAD_PREVIEW_CHARS = 65_536;

/**
 * 渲染手机端全屏 5 层线条树形执行轨迹弹层。
 * 挂载方：web-mobile/App.tsx。
 * @returns 全屏轨迹弹层 Portal 或 null。
 */
export function MobileTraceOverlay(): react.ReactPortal | null {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅全屏轨迹状态切片并维护本地展开与 JSON 弹窗状态
  //==========================================================
  const [branchExpandedIds, setBranchExpandedIds] = react.useState<Record<string, true>>({});
  const [detailExpandedIds, setDetailExpandedIds] = react.useState<Record<string, true>>({});
  const initBranchSidRef = react.useRef<string>('');
  const [jsonModal, setJsonModal] = react.useState<
    | {
        readonly title: string;
        readonly text: string;
      }
    | undefined
  >(undefined);

  const open = sessionLogStoreMod.useSessionLogStore((state) => state.open);
  const sessionId = sessionLogStoreMod.useSessionLogStore((state) => state.targetSessionId);
  const sessionModel = sessionLogStoreMod.useSessionLogStore((state) => state.sessionModel);
  const isTargetRunning = sessionLogStoreMod.useSessionLogStore((state) => state.targetRunning);
  const viewMode = sessionLogStoreMod.useSessionLogStore((state) => state.viewMode);
  const logLines = sessionLogStoreMod.useSessionLogStore((state) => state.lines);
  const treeSteps = sessionLogStoreMod.useSessionLogStore((state) => state.treeSteps);
  const loadingLog = sessionLogStoreMod.useSessionLogStore((state) => state.loading);
  const logError = sessionLogStoreMod.useSessionLogStore((state) => state.error);
  const setViewMode = sessionLogStoreMod.useSessionLogStore((state) => state.setViewMode);
  const refreshSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.refreshSessionLog);
  const closeSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.closeSessionLog);

  //==========================================================
  //  2. 构建 N 层调用树、初始化关键主干展开态与 1.5s 运行追帧轮询
  //==========================================================
  const traceRoots = react.useMemo(() => {
    return traceTreeBuilder.buildTraceTree({ treeSteps, lines: logLines });
  }, [treeSteps, logLines]);

  const treeStats = react.useMemo(() => {
    return traceTreeBuilder.computeTreeStats({ roots: traceRoots });
  }, [traceRoots]);

  react.useEffect(() => {
    initBranchSidRef.current = '';
    setBranchExpandedIds({});
    setDetailExpandedIds({});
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
  //  3. 交互回调函数（分支展开折叠、载荷与步骤 JSON 弹窗）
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
          setJsonModal({ title: `载荷快照：${ref.file}`, text: shownText });
        },
        () => {
          void antdMsg.error('读取载荷 JSON 快照失败');
        },
      );
    },
    [antdMsg],
  );

  const inspectStepJson = react.useCallback((node: traceTreeBuilder.TraceTreeNode) => {
    let payload: unknown = node.rawStep;
    if (payload === undefined) {
      payload = {
        id: node.id,
        time: node.time,
        tag: node.tag,
        from: node.from,
        target: node.target,
        source: node.source,
        reason: node.reason,
        durationText: node.durationText,
        summary: node.summary,
        template: node.template,
      };
    }
    let formatted = '';
    try {
      const raw = JSON.stringify(payload, null, 2);
      if (typeof raw === 'string') {
        formatted = raw;
      }
    } catch {
      formatted = String(payload);
    }
    setJsonModal({
      title: `步骤 JSON · ${node.tag}`,
      text: formatted,
    });
  }, []);

  if (!open || typeof document === 'undefined') return null;

  const hasTraceData = traceRoots.length > 0 || logLines.length > 0;
  let copyText = logLines.join('\n');
  if (copyText.length === 0 && treeSteps.length > 0) {
    copyText = JSON.stringify(treeSteps, null, 2);
  }

  let modalTitle = '完整 JSON';
  let modalText = '';
  if (jsonModal !== undefined) {
    modalTitle = jsonModal.title;
    modalText = jsonModal.text;
  }

  return reactDom.createPortal(
    <div
      className="jb-m-trace-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="会话全屏执行轨迹"
    >
      <header className="jb-m-trace-overlay__head">
        <button
          type="button"
          className="jb-m-icon-btn"
          aria-label="关闭执行轨迹"
          onClick={closeSessionLog}
        >
          <antdIcons.LeftOutlined />
        </button>
        <div className="jb-m-trace-overlay__title-wrap">
          <span className="jb-m-trace-overlay__title">
            <antdIcons.BranchesOutlined className="jb-icon-cyan" />
            <span>执行轨迹</span>
          </span>
          {isTargetRunning && <antd.Tag color="processing">追踪中</antd.Tag>}
        </div>
        <div className="jb-m-trace-overlay__actions">
          <antd.Button
            size="small"
            icon={<antdIcons.CopyOutlined />}
            disabled={copyText.length === 0}
            aria-label="复制完整轨迹"
            onClick={() => {
              void clipboardUtils.copyTextSafe({ text: copyText }).then((copied) => {
                if (copied) {
                  void antdMsg.success('已复制完整会话轨迹');
                  return;
                }
                void antdMsg.error('复制失败，请手动选中复制');
              });
            }}
          >
            复制
          </antd.Button>
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={loadingLog}
            aria-label="刷新执行轨迹"
            onClick={() => void refreshSessionLog({ silent: false })}
          />
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.CloseOutlined />}
            aria-label="关闭轨迹弹层"
            onClick={closeSessionLog}
          />
        </div>
      </header>

      <div className="jb-m-trace-overlay__subbar">
        <antd.Segmented
          size="small"
          block
          value={viewMode}
          options={[
            { label: '树形轨迹', value: 'timeline' },
            { label: '原始日志', value: 'raw' },
          ]}
          onChange={(val) => {
            if (val === 'timeline' || val === 'raw') {
              setViewMode({ viewMode: val });
            }
          }}
        />
        <div className="jb-m-trace-overlay__meta">
          <button
            type="button"
            className="jb-mono-chip jb-mono-chip--btn"
            onClick={() => {
              void clipboardUtils.copyTextSafe({ text: sessionId }).then((ok) => {
                if (ok) {
                  void antdMsg.success('已复制会话 ID');
                }
              });
            }}
          >
            会话：{sessionId.slice(0, 8)}…
          </button>
          {sessionModel.length > 0 && <span className="jb-mono-chip">{sessionModel}</span>}
          <span className="jb-mono-chip">
            {String(treeStats.totalCount)} 步 · {String(treeStats.maxDepth + 1)} 层
          </span>
        </div>
      </div>

      <div className="jb-m-trace-overlay__body">
        {logError.length > 0 && (
          <antd.Alert type="error" showIcon message="加载轨迹失败" description={logError} />
        )}

        {loadingLog && !hasTraceData && (
          <div className="jb-pending-card">
            <antd.Spin size="small" />
            <span>正在读取执行轨迹…</span>
          </div>
        )}

        {!loadingLog && !hasTraceData && logError.length === 0 && (
          <div className="jb-empty-hint">当前会话尚未产生执行轨迹记录。</div>
        )}

        {hasTraceData && viewMode === 'timeline' && (
          <div className="jb-trace-tree-wrap">
            {treeStats.branchIds.length > 0 && (
              <div className="jb-trace-tree__toolbar">
                <antd.Button size="small" onClick={expandMainlineBranches}>
                  关键主干
                </antd.Button>
                <antd.Button size="small" onClick={expandAllBranches}>
                  全部展开
                </antd.Button>
                <antd.Button size="small" onClick={collapseAllBranches}>
                  全部折叠
                </antd.Button>
              </div>
            )}

            <stepCards.TraceTreeView
              roots={traceRoots}
              branchExpandedIds={branchExpandedIds}
              detailExpandedIds={detailExpandedIds}
              onToggleBranch={toggleBranch}
              onToggleDetail={toggleDetail}
              onInspectPayload={inspectPayload}
              onInspectStepJson={inspectStepJson}
            />
          </div>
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

      <antd.Modal
        title={modalTitle}
        open={jsonModal !== undefined}
        onCancel={() => setJsonModal(undefined)}
        width="94vw"
        footer={(
          <antd.Button
            type="primary"
            icon={<antdIcons.CopyOutlined />}
            onClick={() => {
              void clipboardUtils.copyTextSafe({ text: modalText }).then((ok) => {
                if (ok) {
                  void antdMsg.success('JSON 内容已复制');
                }
              });
            }}
          >
            复制 JSON
          </antd.Button>
        )}
      >
        <pre className="jb-trace-json-pre">{modalText}</pre>
      </antd.Modal>
    </div>,
    document.body,
  );
}
