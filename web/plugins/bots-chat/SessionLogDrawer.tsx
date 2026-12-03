/**
 * 积木 AI 右侧单会话完整执行轨迹抽屉组件：
 * 默认使用 Ant Design Timeline + 缩进调用堆栈树渲染执行步骤，支持点击展开入参/出参/代码位置及切换原始文本。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as traceParser from './TraceTimelineParser.ts';

/** 抽屉开启且会话尚在运行时的轨迹自动刷新间隔（1.5 秒）。 */
const LIVE_LOG_POLL_MS = 1500;

/** 载荷 JSON 弹窗最大展示字符上限（64KB，防超大文本卡死渲染）。 */
const MAX_PAYLOAD_PREVIEW_CHARS = 65_536;

/**
 * 依据步骤标签返回 Ant Design Timeline 圆点与徽章颜色。
 * @param input 步骤标签与错误标志。
 * @returns 色彩标识文本。
 */
function resolveTagColor(input: { readonly tag: string; readonly isError: boolean }): string {
  if (input.isError) return 'red';
  if (input.tag === 'HTTP') return 'blue';
  if (input.tag === 'EMIT') return 'green';
  if (input.tag === 'HANDLE') return 'purple';
  if (input.tag === 'CALL' || input.tag === 'READ') return 'cyan';

  return 'default';
}

/**
 * 渲染单个缩进子步骤卡片（[HANDLE] 监听回调）。
 * @param input 子步骤节点、是否展开与切换展开回调。
 * @returns 缩进子步骤 JSX 元素。
 */
function TraceChildCard(input: {
  readonly node: traceParser.TraceStepNode;   /** 子步骤结构化节点 */
  readonly expanded: boolean;                 /** 当前是否展开详情 */
  readonly onToggle: () => void;              /** 切换展开状态回调 */
}): react.JSX.Element {
  const node = input.node;
  const hasDetail = node.detail.length > 0 || node.location.length > 0;
  return (
    <div className="jb-trace-child">
      <div className="jb-trace-card jb-trace-card--child" onClick={input.onToggle}>
        <div className="jb-trace-card__head">
          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>
          <span className="jb-trace-card__target">{node.target}</span>
          {node.durationMs.length > 0 && <span className="jb-trace-card__dur">{node.durationMs}</span>}
        </div>
        {node.reason.length > 0 && <div className="jb-trace-card__reason">{node.reason}</div>}
        {input.expanded && hasDetail && (
          <div className="jb-trace-card__detail">
            {node.location.length > 0 && <div>位置：{node.location}</div>}
            {node.detail.length > 0 && <div>数据：{node.detail}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 渲染单个顶层时间轨迹节点及其缩进子调用列表。
 * @param input 顶层节点、展开状态表与切换展开回调。
 * @returns 时间轨迹单步 JSX 元素。
 */
function TraceRootCard(input: {
  readonly node: traceParser.TraceStepNode;              /** 顶层轨迹节点 */
  readonly expandedIds: Readonly<Record<string, true>>;  /** 已展开详情的节点表 */
  readonly onToggle: (id: string) => void;               /** 切换指定节点展开状态 */
  readonly onInspectPayload: (ref: traceParser.TracePayloadRef) => void; /** 点击查看完整脱敏 JSON */
}): react.JSX.Element {
  const node = input.node;
  const isExpanded = input.expandedIds[node.id] === true;
  const hasDetail = node.detail.length > 0 || node.location.length > 0 || node.payloadRef !== undefined;
  return (
    <div className="jb-trace-node">
      <div className="jb-trace-card" onClick={() => input.onToggle(node.id)}>
        <div className="jb-trace-card__head">
          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>
          <span className="jb-trace-card__target">{node.target}</span>
          {node.durationMs.length > 0 && <span className="jb-trace-card__dur">{node.durationMs}</span>}
          {node.time.length > 0 && <span className="jb-trace-card__time">{node.time}</span>}
        </div>
        {node.reason.length > 0 && <div className="jb-trace-card__reason">{node.reason}</div>}
        {isExpanded && hasDetail && (
          <div className="jb-trace-card__detail">
            {node.location.length > 0 && <div>位置：{node.location}</div>}
            {node.detail.length > 0 && <div>数据：{node.detail}</div>}
            {node.payloadRef !== undefined && (
              <div style={{ marginTop: 4 }}>
                <antd.Button
                  size="small"
                  type="link"
                  style={{ padding: 0, height: 'auto', fontSize: 12 }}
                  onClick={(evt) => {
                    evt.stopPropagation();
                    if (node.payloadRef !== undefined) {
                      input.onInspectPayload(node.payloadRef);
                    }
                  }}
                >
                  查看完整 JSON（{node.payloadRef.file}）
                </antd.Button>
              </div>
            )}
          </div>
        )}
      </div>
      {node.children.length > 0 && (
        <div className="jb-trace-children">
          {node.children.map((child) => (
            <TraceChildCard
              key={child.id}
              node={child}
              expanded={input.expandedIds[child.id] === true}
              onToggle={() => input.onToggle(child.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染右侧单会话 20 位 ID 执行轨迹抽屉（默认时间轨迹堆栈，可一键切原始文本）。
 * @returns 右侧执行轨迹抽屉 JSX 元素。
 */
export function SessionLogDrawer(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [viewMode, setViewMode] = react.useState<'timeline' | 'raw'>('timeline');
  const [expandedIds, setExpandedIds] = react.useState<Record<string, true>>({});
  const [payloadModal, setPayloadModal] = react.useState<{
    readonly title: string;
    readonly text: string;
  } | undefined>(undefined);

  const open = chatStoreMod.useChatStore((state) => state.logDrawerOpen);
  const sessionId = chatStoreMod.useChatStore((state) => state.logTargetSessionId);
  const logLines = chatStoreMod.useChatStore((state) => state.logLines);
  const loadingLog = chatStoreMod.useChatStore((state) => state.loadingLog);
  const logError = chatStoreMod.useChatStore((state) => state.logError);
  const runningTurns = chatStoreMod.useChatStore((state) => state.runningTurns);
  const refreshSessionLog = chatStoreMod.useChatStore((state) => state.refreshSessionLog);
  const closeSessionLog = chatStoreMod.useChatStore((state) => state.closeSessionLog);

  const isTargetRunning = sessionId.length > 0 && runningTurns[sessionId] !== undefined;
  const traceNodes = react.useMemo(() => traceParser.parseTraceTimeline({ lines: logLines }), [logLines]);

  react.useEffect(() => {
    if (!open || !isTargetRunning) return undefined;

    const timerId = window.setInterval(() => {
      void refreshSessionLog({ silent: true });
    }, LIVE_LOG_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [open, isTargetRunning, refreshSessionLog]);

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

  const timelineItems = react.useMemo(() => {
    return traceNodes.map((node) => ({
      key: node.id,
      color: resolveTagColor({ tag: node.tag, isError: node.isError }),
      content: (
        <TraceRootCard
          node={node}
          expandedIds={expandedIds}
          onToggle={toggleNode}
          onInspectPayload={inspectPayload}
        />
      ),
    }));
  }, [traceNodes, expandedIds, toggleNode, inspectPayload]);

  let modalTitle = '载荷快照';
  let modalText = '';
  if (payloadModal !== undefined) {
    modalTitle = `载荷快照：${payloadModal.title}`;
    modalText = payloadModal.text;
  }

  return (
    <antd.Drawer
      title={
        <div className="jb-session-log__title">
          <antdIcons.BranchesOutlined style={{ color: 'var(--jb-cyan)' }} />
          <span>执行轨迹</span>
          {isTargetRunning && <antd.Tag color="processing">实时追踪</antd.Tag>}
        </div>
      }
      placement="right"
      size={560}
      open={open}
      onClose={closeSessionLog}
      extra={
        <antd.Space size={6}>
          <antd.Segmented
            size="small"
            value={viewMode}
            options={[
              { label: '时间轨迹', value: 'timeline' },
              { label: '原始日志', value: 'raw' },
            ]}
            onChange={(val) => {
              if (val === 'timeline' || val === 'raw') {
                setViewMode(val);
              }
            }}
          />
          <antd.Button
            size="small"
            icon={<antdIcons.CopyOutlined />}
            disabled={logLines.length === 0}
            onClick={() => {
              void navigator.clipboard.writeText(logLines.join('\n')).then(() => {
                void antdMsg.success('已复制完整会话轨迹日志');
              });
            }}
          >
            复制
          </antd.Button>
          <antd.Button
            size="small"
            icon={<antdIcons.ReloadOutlined />}
            loading={loadingLog}
            onClick={() => void refreshSessionLog({ silent: false })}
          />
        </antd.Space>
      }
    >
      <div className="jb-session-log">
        <div className="jb-session-log__meta">
          <span className="jb-mono-chip">会话：{sessionId}</span>
          <span className="jb-mono-chip">步骤：{String(traceNodes.length)}</span>
          <span className="jb-trace-tip">点击任意节点可展开变量与代码行号</span>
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
      <antd.Modal
        title={modalTitle}
        open={payloadModal !== undefined}
        onCancel={() => setPayloadModal(undefined)}
        footer={null}
        width={680}
      >
        <pre className="jb-trace-json-pre">{modalText}</pre>
      </antd.Modal>
    </antd.Drawer>
  );
}
