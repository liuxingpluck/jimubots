/**
 * 积木 AI 执行链路「插件 × 步骤」二维矩阵视图组件：
 * 横轴按逻辑步骤展示（含步骤号与总耗时），纵轴固定首列展示参与插件，单元格呈现动作摘要、调用标签、
 * 参数/返回预览与耗时，并支持一键打开 VSCode 源码位置及弹窗查看完整脱敏 JSON 快照。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as matrixParser from './TraceMatrixParser.ts';
import * as stepCards from './TraceStepCards.tsx';
import type * as traceParser from './TraceTimelineParser.ts';

/** 链路矩阵组件属性。 */
export interface TraceMatrixViewProps {
  readonly nodes: readonly traceParser.TraceStepNode[];                  /** 解析后的顶层轨迹节点列表 */
  readonly onInspectPayload: (ref: traceParser.TracePayloadRef) => void; /** 点击查看完整脱敏 JSON */
  readonly onOpenLocation: (location: string) => void;                   /** 点击跳转 VSCode 源码位置 */
}

/** 常见核心插件显示色标查表。 */
const PLUGIN_ACCENT_CLASS: Readonly<Record<string, string>> = {
  ch_web_api: 'is-web',
  ch_feishu: 'is-bots',
  bots: 'is-bots',
  sessions: 'is-sessions',
  'model-runner': 'is-model',
  tools: 'is-tools',
  'session-store': 'is-store',
  resources: 'is-resources',
};

/**
 * 渲染单元格内的单条执行动作条目（标签、动作名、说明、预览与源码/JSON 交互按钮）。
 * @param props 条目数据与跳转/弹窗回调。
 * @returns 动作条目卡片 JSX 元素。
 */
function MatrixEntryCard(props: {
  readonly entry: matrixParser.MatrixCellEntry;
  readonly onInspectPayload: (ref: traceParser.TracePayloadRef) => void;
  readonly onOpenLocation: (location: string) => void;
}): react.JSX.Element {
  const entry = props.entry;
  let itemClass = 'jb-trace-matrix__entry';
  if (entry.isError) {
    itemClass += ' is-error';
  }

  return (
    <div className={itemClass}>
      <div className="jb-trace-matrix__entry-head">
        <antd.Tag
          color={stepCards.resolveTagColor({ tag: entry.tag, isError: entry.isError })}
          className="jb-trace-tag"
        >
          {entry.tag}
        </antd.Tag>
        {entry.durationMs.length > 0 && <span className="jb-trace-matrix__dur">{entry.durationMs}</span>}
      </div>

      <div className="jb-trace-matrix__action" title={entry.reason}>
        {entry.action}
      </div>

      {entry.callChain !== undefined && entry.callChain.length > 0 && (
        <div className="jb-trace-matrix__chain" title={entry.callChain.join(' → ')}>
          {entry.callChain.join(' → ')}
        </div>
      )}

      {entry.reason.length > 0 && (
        <div className="jb-trace-matrix__reason" title={entry.reason}>
          {entry.reason}
        </div>
      )}

      {entry.preview.length > 0 && (
        <div className="jb-trace-matrix__preview" title={entry.preview}>
          {entry.preview}
        </div>
      )}

      {(entry.location.length > 0 || entry.payloadRef !== undefined) && (
        <div className="jb-trace-matrix__entry-foot">
          {entry.location.length > 0 && (
            <antd.Tooltip title={`在 VSCode 打开 ${entry.location}`}>
              <button
                type="button"
                className="jb-trace-loc-btn"
                onClick={() => props.onOpenLocation(entry.location)}
              >
                <antdIcons.CodeOutlined />
                <span>{entry.location}</span>
              </button>
            </antd.Tooltip>
          )}
          {entry.payloadRef !== undefined && (
            <button
              type="button"
              className="jb-trace-matrix__json-btn"
              onClick={() => {
                if (entry.payloadRef !== undefined) {
                  props.onInspectPayload(entry.payloadRef);
                }
              }}
            >
              JSON
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染「插件 × 步骤」二维执行链路矩阵表。
 * @param props 轨迹节点树与位置/JSON 交互回调。
 * @returns 二维链路矩阵 JSX 元素。
 */
export function TraceMatrixView(props: TraceMatrixViewProps): react.JSX.Element {
  const matrix = react.useMemo(() => {
    return matrixParser.buildTraceMatrix({ nodes: props.nodes });
  }, [props.nodes]);

  if (matrix.columns.length === 0 || matrix.plugins.length === 0) {
    return <div className="jb-empty-hint">当前轨迹暂无可展示的执行链路步骤。</div>;
  }

  return (
    <div className="jb-trace-matrix-wrap">
      <div className="jb-trace-matrix__summary">
        <span>共 {String(matrix.plugins.length)} 个参与插件 · {String(matrix.columns.length)} 个逻辑步骤</span>
        <span className="jb-trace-tip">首列固定，横向滚动浏览全链路；点击源码位置或 JSON 可直达现场</span>
      </div>

      <div className="jb-trace-matrix-scroll" role="region" aria-label="插件与步骤执行链路矩阵表">
        <table className="jb-trace-matrix">
          <thead>
            <tr>
              <th scope="col" className="jb-trace-matrix__corner">
                插件 \ 步骤
              </th>
              {matrix.columns.map((col) => (
                <th key={col.key} scope="col" className="jb-trace-matrix__col-head">
                  <div className="jb-trace-matrix__col-top">
                    <span className="jb-trace-matrix__step-badge">步骤 {String(col.stepNo)}</span>
                    {col.totalDurationLabel.length > 0 && (
                      <span className="jb-trace-card__dur">{col.totalDurationLabel}</span>
                    )}
                  </div>
                  <div className="jb-trace-matrix__col-title">{col.title}</div>
                  {col.startTime.length > 0 && <div className="jb-trace-matrix__col-time">{col.startTime}</div>}
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {matrix.plugins.map((plugin) => {
              const pluginMod = PLUGIN_ACCENT_CLASS[plugin];
              let pluginChipClass = 'jb-trace-matrix__plugin-chip';
              if (pluginMod !== undefined) {
                pluginChipClass += ` ${pluginMod}`;
              }
              const rowMap = matrix.cells[plugin];
              return (
                <tr key={plugin}>
                  <th scope="row" className="jb-trace-matrix__plugin">
                    <span className={pluginChipClass}>{plugin}</span>
                  </th>
                  {matrix.columns.map((col) => {
                    let entries: readonly matrixParser.MatrixCellEntry[] = [];
                    if (rowMap !== undefined) {
                      const found = rowMap[col.key];
                      if (found !== undefined) {
                        entries = found;
                      }
                    }
                    return (
                      <td key={`${plugin}-${col.key}`} className="jb-trace-matrix__cell">
                        {entries.length === 0 && <span className="jb-trace-matrix__empty">·</span>}
                        {entries.length > 0 && (
                          <div className="jb-trace-matrix__cell-list">
                            {entries.map((entry) => (
                              <MatrixEntryCard
                                key={entry.id}
                                entry={entry}
                                onInspectPayload={props.onInspectPayload}
                                onOpenLocation={props.onOpenLocation}
                              />
                            ))}
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
