/**
 * 积木 AI 执行轨迹时间线步骤卡片组件：
 * 渲染顶层总线事件卡片与缩进子监听卡片，并将相对源码位置渲染为可点击跳转 VSCode 按钮。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as traceParser from './TraceTimelineParser.ts';

/**
 * 依据步骤标签返回 Ant Design Timeline 圆点与徽章颜色。
 * @param input 步骤标签与错误标志。
 * @returns 色彩标识文本。
 */
export function resolveTagColor(input: { readonly tag: string; readonly isError: boolean }): string {
  if (input.isError) return 'red';
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') return 'blue';
  if (input.tag === 'EMIT') return 'green';
  if (input.tag === 'HANDLE') return 'purple';
  if (input.tag === 'CALL' || input.tag === 'READ') return 'cyan';

  return 'default';
}

/**
 * 渲染可点击打开本地 VSCode 的相对源码位置按钮（绝不显示宿主机绝对路径）。
 * @param input 相对位置文本与点击跳转回调。
 * @returns 位置按钮行 JSX 元素。
 */
function TraceLocationRow(input: {
  readonly location: string;                          /** 相对 src/ 的文件与行号 */
  readonly onOpenLocation: (location: string) => void; /** 打开 VSCode 回调 */
}): react.JSX.Element {
  return (
    <div className="jb-trace-loc-row">
      <span>位置：</span>
      <antd.Tooltip title="在本地 VSCode 中打开该代码位置">
        <button
          type="button"
          className="jb-trace-loc-btn"
          onClick={(evt) => {
            evt.stopPropagation();
            input.onOpenLocation(input.location);
          }}
        >
          <antdIcons.CodeOutlined />
          <span>{input.location}</span>
        </button>
      </antd.Tooltip>
    </div>
  );
}

/**
 * 渲染单个缩进子步骤卡片（[HANDLE] 监听回调）。
 * @param input 子步骤节点、是否展开、切换展开回调与打开位置回调。
 * @returns 缩进子步骤 JSX 元素。
 */
function TraceChildCard(input: {
  readonly node: traceParser.TraceStepNode;             /** 子步骤结构化节点 */
  readonly expanded: boolean;                           /** 当前是否展开详情 */
  readonly onToggle: () => void;                        /** 切换展开状态回调 */
  readonly onOpenLocation: (location: string) => void;  /** 在 VSCode 中打开位置回调 */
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
            {node.location.length > 0 && (
              <TraceLocationRow location={node.location} onOpenLocation={input.onOpenLocation} />
            )}
            {node.detail.length > 0 && <div>数据：{node.detail}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 渲染单个顶层时间轨迹节点及其缩进子调用列表。
 * @param input 顶层节点、展开状态表、切换展开、查看 JSON 与跳转 VSCode 回调。
 * @returns 时间轨迹单步 JSX 元素。
 */
export function TraceRootCard(input: {
  readonly node: traceParser.TraceStepNode;                              /** 顶层轨迹节点 */
  readonly expandedIds: Readonly<Record<string, true>>;                  /** 已展开详情的节点表 */
  readonly onToggle: (id: string) => void;                               /** 切换指定节点展开状态 */
  readonly onInspectPayload: (ref: traceParser.TracePayloadRef) => void; /** 点击查看完整脱敏 JSON */
  readonly onOpenLocation: (location: string) => void;                   /** 点击打开 VSCode 代码位置 */
}): react.JSX.Element {
  const node = input.node;
  const isExpanded = input.expandedIds[node.id] === true;
  const isEntryStep = node.tag === 'ENTRY' || node.tag === 'HTTP';
  let entryEndpoint = '';
  if (node.entryEndpoint !== undefined) {
    entryEndpoint = node.entryEndpoint;
  }
  const hasDetail =
    node.detail.length > 0
    || node.payloadRef !== undefined
    || (!isEntryStep && node.location.length > 0);
  return (
    <div className="jb-trace-node">
      <div className="jb-trace-card" onClick={() => input.onToggle(node.id)}>
        <div className="jb-trace-card__head">
          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>
          {isEntryStep && <span className="jb-trace-step0-badge">步骤 0 · 入口受理</span>}
          <span className="jb-trace-card__target">{node.target}</span>
          {node.durationMs.length > 0 && <span className="jb-trace-card__dur">{node.durationMs}</span>}
          {node.time.length > 0 && <span className="jb-trace-card__time">{node.time}</span>}
        </div>
        {node.reason.length > 0 && <div className="jb-trace-card__reason">{node.reason}</div>}
        {isEntryStep && (
          <div className="jb-trace-entry-box">
            {entryEndpoint.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">入口 API：</span>
                <code className="jb-trace-entry-api">{entryEndpoint}</code>
              </div>
            )}
            {node.callChain !== undefined && node.callChain.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">经过的函数链：</span>
                <span className="jb-trace-entry-chain">
                  {node.callChain.map((fnName, idx) => (
                    <react.Fragment key={`${fnName}-${String(idx)}`}>
                      {idx > 0 && <span className="jb-trace-entry-arrow">→</span>}
                      <code className="jb-trace-entry-hop">{fnName}</code>
                    </react.Fragment>
                  ))}
                </span>
              </div>
            )}
            {node.location.length > 0 && (
              <TraceLocationRow location={node.location} onOpenLocation={input.onOpenLocation} />
            )}
          </div>
        )}
        {isExpanded && hasDetail && (
          <div className="jb-trace-card__detail">
            {!isEntryStep && node.location.length > 0 && (
              <TraceLocationRow location={node.location} onOpenLocation={input.onOpenLocation} />
            )}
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
              onOpenLocation={input.onOpenLocation}
            />
          ))}
        </div>
      )}
    </div>
  );
}
