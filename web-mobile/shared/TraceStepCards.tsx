/**
 * 积木 AI 独立手机端 N 层线条分块树形执行轨迹组件（纯 DOM + Sass）：
 * 1. 采用纯 DOM 嵌套容器 + Sass 垂直/圆角折角引导线展现 N/5 层调用关系；
 * 2. 支持分支一键展开/折叠、4 类预设模板卡片直出、payloadRef 完整 JSON 快照与单步完整 JSON 查看；
 * 3. 挂载方：web-mobile/shared/MobileTraceOverlay.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as traceTemplateBlock from './TraceTemplateBlock.tsx';
import type * as traceTreeBuilder from './TraceTreeBuilder.ts';

/**
 * 依据步骤标签返回 Ant Design 徽章颜色名称。
 * 调用方：本模块 TraceTreeItem。
 * @param input 步骤标签与错误标志。
 * @returns 色彩标识文本。
 */
export function resolveTagColor(input: {
  /** 日志类别标签文本。 */
  readonly tag: string;
  /** 是否存在执行错误。 */
  readonly isError: boolean;
}): string {
  if (input.isError) return 'red';
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') return 'blue';
  if (input.tag === 'EMIT') return 'green';
  if (input.tag === 'HANDLE') return 'purple';
  if (input.tag === 'CALL' || input.tag === 'READ') return 'cyan';

  return 'default';
}

/**
 * 统计指定节点的全部子孙数量。
 * @param node 树节点。
 * @returns 子孙总数。
 */
function countDescendants(node: traceTreeBuilder.TraceTreeNode): number {
  let total = node.children.length;
  for (const child of node.children) {
    total += countDescendants(child);
  }
  return total;
}

/** N 层树形单节点组件属性。 */
interface TraceTreeItemProps {
  /** 结构化或回退解析树节点。 */
  readonly node: traceTreeBuilder.TraceTreeNode;
  /** 是否为同层兄弟中的最后一项。 */
  readonly isLast: boolean;
  /** 已展开子树分支的节点 ID 集合。 */
  readonly branchExpandedIds: Readonly<Record<string, true>>;
  /** 已展开详情原文的节点 ID 集合。 */
  readonly detailExpandedIds: Readonly<Record<string, true>>;
  /** 切换子树分支折叠/展开回调。 */
  readonly onToggleBranch: (id: string) => void;
  /** 切换单卡片原文详情展开回调。 */
  readonly onToggleDetail: (id: string) => void;
  /** 查看关联 payloadRef 完整脱敏 JSON 回调。 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
  /** 点击查看当前轨迹步骤完整结构化 JSON 回调。 */
  readonly onInspectStepJson: (node: traceTreeBuilder.TraceTreeNode) => void;
}

/**
 * 递归渲染单个树形轨迹节点、精简模板卡片及其 N 层带垂直/折角连线的子节点容器。
 * @param props 当前树节点、折叠/展开集合及交互回调。
 * @returns 树形节点块 JSX 元素。
 */
function TraceTreeItem(props: TraceTreeItemProps): react.JSX.Element {
  const node = props.node;
  const hasChildren = node.children.length > 0;
  const isBranchExpanded = props.branchExpandedIds[node.id] === true;
  const isDetailExpanded = props.detailExpandedIds[node.id] === true;
  const isEntryStep = (node.tag === 'ENTRY' || node.tag === 'HTTP') && node.depth === 0;
  const hasTemplate = node.template !== undefined;
  const hasHandledEvent = node.handledEvent !== undefined && node.handledEvent.length > 0;
  const showFromPrefix =
    node.from.length > 0
    && node.from !== node.target
    && !node.target.includes(' -> ')
    && !node.target.includes(' → ');

  let cardClass = 'jb-trace-card';
  if (node.depth === 0) {
    cardClass += ' jb-trace-card--root';
  }
  if (node.depth > 0) {
    cardClass += ' jb-trace-card--nested';
  }
  if (node.isError) {
    cardClass += ' jb-trace-card--error';
  }

  let entryEndpoint = '';
  if (node.entryEndpoint !== undefined) {
    entryEndpoint = node.entryEndpoint;
  }
  const hasLegacyEntryBox = !hasTemplate && isEntryStep && (
    entryEndpoint.length > 0 || (node.callChain !== undefined && node.callChain.length > 0)
  );
  const descendantCount = countDescendants(node);
  let branchBtnAriaLabel = '展开子调用分支';
  if (isBranchExpanded) {
    branchBtnAriaLabel = '折叠子调用分支';
  }
  let detailToggleText = '原文摘要';
  if (isDetailExpanded) {
    detailToggleText = '收起摘要';
  }

  return (
    <div
      className="jb-trace-tree__item"
      data-last={props.isLast}
      data-depth={node.depth}
      data-root={node.depth === 0}
    >
      <div className={cardClass} onClick={() => props.onToggleDetail(node.id)}>
        <div className="jb-trace-card__head">
          {hasChildren && (
            <button
              type="button"
              className="jb-trace-tree__toggle"
              aria-expanded={isBranchExpanded}
              aria-label={branchBtnAriaLabel}
              onClick={(evt) => {
                evt.stopPropagation();
                props.onToggleBranch(node.id);
              }}
            >
              {isBranchExpanded && <antdIcons.DownOutlined />}
              {!isBranchExpanded && <antdIcons.RightOutlined />}
              <span className="jb-trace-tree__branch-cnt">{String(node.children.length)}</span>
            </button>
          )}

          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>

          {isEntryStep && <span className="jb-trace-step0-badge">入口</span>}

          {showFromPrefix && (
            <>
              <span className="jb-trace-from-chip">{node.from}</span>
              <span className="jb-trace-entry-arrow">→</span>
            </>
          )}

          <span className="jb-trace-card__target">{node.target}</span>

          {hasHandledEvent && node.handledEvent !== undefined && (
            <span className="jb-trace-event-pill">响应 {node.handledEvent}</span>
          )}

          {node.durationText.length > 0 && <span className="jb-trace-card__dur">{node.durationText}</span>}
          {node.time.length > 0 && <span className="jb-trace-card__time">{node.time}</span>}
        </div>

        {node.reason.length > 0 && <div className="jb-trace-card__reason">{node.reason}</div>}

        {node.template !== undefined && <traceTemplateBlock.TraceTemplateBlock template={node.template} />}

        {hasLegacyEntryBox && (
          <div className="jb-trace-entry-box">
            {entryEndpoint.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">入口 API：</span>
                <code className="jb-trace-entry-api">{entryEndpoint}</code>
              </div>
            )}
            {node.callChain !== undefined && node.callChain.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">函数链：</span>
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
          </div>
        )}

        {!hasTemplate && node.summary.length > 0 && (
          <div className="jb-trace-card__summary">{node.summary}</div>
        )}

        {isDetailExpanded && hasTemplate && node.summary.length > 0 && (
          <div className="jb-trace-card__detail">
            <div>摘要：{node.summary}</div>
          </div>
        )}

        <div className="jb-trace-card__foot">
          {node.source.length > 0 && (
            <span className="jb-trace-loc-chip">
              <antdIcons.CodeOutlined />
              <span>{node.source}</span>
            </span>
          )}
          {node.payloadRef !== undefined && (
            <button
              type="button"
              className="jb-trace-json-chip-btn"
              onClick={(evt) => {
                evt.stopPropagation();
                if (node.payloadRef !== undefined) {
                  props.onInspectPayload(node.payloadRef);
                }
              }}
            >
              <antdIcons.FileTextOutlined />
              <span>载荷 JSON</span>
            </button>
          )}
          <button
            type="button"
            className="jb-trace-json-chip-btn"
            onClick={(evt) => {
              evt.stopPropagation();
              props.onInspectStepJson(node);
            }}
          >
            <antdIcons.EyeOutlined />
            <span>步骤 JSON</span>
          </button>
          {hasTemplate && node.summary.length > 0 && (
            <button
              type="button"
              className="jb-trace-detail-toggle"
              onClick={(evt) => {
                evt.stopPropagation();
                props.onToggleDetail(node.id);
              }}
            >
              {detailToggleText}
            </button>
          )}
        </div>
      </div>

      {hasChildren && !isBranchExpanded && (
        <div className="jb-trace-tree__children jb-trace-tree__children--collapsed">
          <div className="jb-trace-tree__item" data-last="true">
            <button
              type="button"
              className="jb-trace-tree__collapsed-hint"
              onClick={() => props.onToggleBranch(node.id)}
            >
              <antdIcons.PlusSquareOutlined />
              <span>已折叠 {String(descendantCount)} 个子调用（点击展开）</span>
            </button>
          </div>
        </div>
      )}

      {hasChildren && isBranchExpanded && (
        <div className="jb-trace-tree__children">
          {node.children.map((child, idx) => (
            <TraceTreeItem
              key={child.id}
              node={child}
              isLast={idx === node.children.length - 1}
              branchExpandedIds={props.branchExpandedIds}
              detailExpandedIds={props.detailExpandedIds}
              onToggleBranch={props.onToggleBranch}
              onToggleDetail={props.onToggleDetail}
              onInspectPayload={props.onInspectPayload}
              onInspectStepJson={props.onInspectStepJson}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** N 层树形轨迹视图组件属性契约。 */
export interface TraceTreeViewProps {
  /** 顶层 N 层树根节点数组。 */
  readonly roots: readonly traceTreeBuilder.TraceTreeNode[];
  /** 已展开子分支的节点 ID 映射表。 */
  readonly branchExpandedIds: Readonly<Record<string, true>>;
  /** 已展开细节摘要的节点 ID 映射表。 */
  readonly detailExpandedIds: Readonly<Record<string, true>>;
  /** 切换指定节点分支折叠/展开状态回调。 */
  readonly onToggleBranch: (id: string) => void;
  /** 切换指定节点细节摘要折叠/展开状态回调。 */
  readonly onToggleDetail: (id: string) => void;
  /** 点击查看完整脱敏载荷 JSON 回调。 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
  /** 点击查看当前步骤完整结构化 JSON 回调。 */
  readonly onInspectStepJson: (node: traceTreeBuilder.TraceTreeNode) => void;
}

/**
 * 渲染纯 DOM + Sass N 层调用树视图。
 * 挂载方：web-mobile/shared/MobileTraceOverlay.tsx。
 * @param props 树根节点、折叠状态集合与 JSON 查看回调。
 * @returns N 层调用树容器 JSX 元素。
 */
export function TraceTreeView(props: TraceTreeViewProps): react.JSX.Element {
  return (
    <div className="jb-trace-tree" role="tree" aria-label="N 层树形执行轨迹">
      {props.roots.map((root, idx) => (
        <TraceTreeItem
          key={root.id}
          node={root}
          isLast={idx === props.roots.length - 1}
          branchExpandedIds={props.branchExpandedIds}
          detailExpandedIds={props.detailExpandedIds}
          onToggleBranch={props.onToggleBranch}
          onToggleDetail={props.onToggleDetail}
          onInspectPayload={props.onInspectPayload}
          onInspectStepJson={props.onInspectStepJson}
        />
      ))}
    </div>
  );
}
