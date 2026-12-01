/**
 * JimuBots #266 / #351 极简调用栈栈帧卡片组件（apps/stack-doc/StackFrameCard.tsx）：
 * 1. 保持每张卡片高度紧凑清爽：仅展示符号名、执行语义、`file:line`、简短文档摘要与极简实测角标（如 `2.4ms · 6 变量`）；
 * 2. 零卡片内大块 JSON 堆砌：点击任意卡片即高亮选中并打开右侧浮动变量检视面板。
 */
import * as React from 'react';
import type { StackDocNode } from '../../src/types/StackDoc.ts';
import * as stackDocFilter from './StackDocFilter.ts';
import type { VisibleStackRow } from './StackDocView.ts';
import * as stackDocView from './StackDocView.ts';

/** 栈帧卡片属性。 */
export interface StackFrameCardProps {
  readonly row: VisibleStackRow;                        /** 当前可见行数据 */
  readonly hasRuntimeSpans: boolean;                    /** 当前调用链是否包含运行时跨度 */
  readonly isSelected: boolean;                         /** 当前是否被选中（右侧检视面板打开） */
  readonly onSelect: (nodeId: string) => void;          /** 点击选中当前卡片回调 */
  readonly onToggleExpand: (nodeId: string) => void;    /** 展开/折叠子节点回调 */
}

/** 单层缩进像素宽度（上限 10 层防窄屏溢出）。 */
const INDENT_STEP_PX = 18;
const MAX_INDENT_DEPTH = 10;

/**
 * 格式化节点源码位置为紧凑 `file:line`。
 * @param node 目标栈帧节点。
 * @returns 源码锚点字符串。
 */
function formatSourceBrief(node: StackDocNode): string {
  if (node.startLine > 0) {
    return `${node.file}:${String(node.startLine)}`;
  }
  return node.file;
}

/**
 * 渲染单条极简调用栈栈帧卡片。
 * @param props 栈帧卡片属性。
 * @returns React 元素。
 */
export function StackFrameCard(props: StackFrameCardProps): React.ReactElement {
  const { row, hasRuntimeSpans, isSelected } = props;
  const { node, isExpanded, hasVisibleChildren, isMatchHighlight } = row;

  const isNotObserved = node.runtimeEvidence?.status === 'not_observed';
  const hasLiveCapture = stackDocView.isCapturedNode(node);
  const isExecuted = stackDocFilter.isExecutedRuntimeNode(node);
  const onionLayer = stackDocView.classifyOnionLayer(node);
  const coreCheckpoint = stackDocView.getCoreCheckpointInfo(node);
  const highlightCore = stackDocFilter.shouldHighlightCoreCheckpoint({ node, hasRuntimeSpans });
  const isUnexecutedMuted = hasRuntimeSpans && !isExecuted && !isNotObserved;
  const durationLabel = stackDocView.formatDurationCompact(node.runtimeEvidence?.durationMs);
  const varCount = hasLiveCapture ? stackDocView.countCapturedVariables(node) : 0;

  let liveBadgeText = '';
  let liveBadgeClass = 'is-live';
  if (hasLiveCapture && node.runtimeEvidence !== null) {
    const st = node.runtimeEvidence.status;
    if (st === 'error' || st === 'aborted') {
      liveBadgeClass = 'is-error';
      liveBadgeText = `${st === 'error' ? '异常' : '中止'}${durationLabel.length > 0 ? ` · ${durationLabel}` : ''}`;
    } else if (st === 'bailed') {
      liveBadgeClass = 'is-warn';
      liveBadgeText = `短路${durationLabel.length > 0 ? ` · ${durationLabel}` : ''}`;
    } else {
      const parts: string[] = [];
      if (durationLabel.length > 0) {
        parts.push(durationLabel);
      }
      if (varCount > 0) {
        parts.push(`${String(varCount)} 变量`);
      }
      liveBadgeText = parts.length > 0 ? parts.join(' · ') : '已捕获';
    }
  }

  const cardClasses: string[] = ['sd-card'];
  if (highlightCore) {
    cardClasses.push('is-core-checkpoint');
  }
  if (isSelected) {
    cardClasses.push('is-selected');
  }
  if (isMatchHighlight) {
    cardClasses.push('is-match');
  }
  if (isNotObserved) {
    cardClasses.push('is-not-observed');
  }
  if (isUnexecutedMuted) {
    cardClasses.push('is-unexecuted');
  }
  if (hasLiveCapture) {
    cardClasses.push('is-captured');
  }
  if (node.parallelGroupId.startsWith('event:') && node.execKind !== 'event') {
    cardClasses.push('is-event-child');
  }
  if (node.parallelGroupId.startsWith('parallel:')) {
    cardClasses.push('is-parallel-child');
  }

  let chevronText = '·';
  if (hasVisibleChildren && isExpanded) {
    chevronText = '▾';
  }
  if (hasVisibleChildren && !isExpanded) {
    chevronText = '▸';
  }

  const indentPx = Math.min(node.depth, MAX_INDENT_DEPTH) * INDENT_STEP_PX;

  return (
    <div
      className="sd-row"
      data-node-id={node.id}
      style={indentPx > 0 ? { paddingLeft: `${String(indentPx)}px` } : undefined}
    >
      <article
        className={cardClasses.join(' ')}
        onClick={() => {
          props.onSelect(node.id);
          if (hasVisibleChildren && (!isExpanded || isSelected)) {
            props.onToggleExpand(node.id);
          }
        }}
      >
        <div className="sd-card-top">
          <div className="sd-card-left">
            <button
              type="button"
              className={
                hasVisibleChildren
                  ? `sd-chevron${isExpanded ? '' : ' is-collapsed'}`
                  : 'sd-chevron is-leaf'
              }
              disabled={!hasVisibleChildren}
              aria-label={isExpanded ? '折叠子节点' : '展开子节点'}
              onClick={(ev) => {
                ev.stopPropagation();
                if (hasVisibleChildren) {
                  props.onToggleExpand(node.id);
                }
              }}
            >
              {chevronText}
            </button>

            <span className={`sd-onion-badge ${onionLayer.cssClass}`}>
              {onionLayer.label}
            </span>

            {coreCheckpoint !== null && (
              <span className={highlightCore ? 'sd-core-badge' : 'sd-core-badge is-muted'}>
                {coreCheckpoint.label}
              </span>
            )}

            <span className={`sd-exec-badge sd-exec-${node.execKind}`}>
              {stackDocFilter.formatExecKindLabel(node.execKind, node.dispatchMode)}
            </span>

            {node.gateOrder !== undefined && (
              <span className="sd-gate-num">关口 {node.gateOrder}</span>
            )}

            <span className="sd-symbol sd-mono">{node.symbol}</span>

            {hasVisibleChildren && !isExpanded && (
              <span className="sd-collapsed-hint sd-mono">
                点击展开
              </span>
            )}

            {node.instancePath.length > 0 && (
              <span className="sd-inst-pill sd-mono">@{node.instancePath}</span>
            )}
          </div>

          <div className="sd-card-right">
            {liveBadgeText.length > 0 && (
              <span className={`sd-ev-pill ${liveBadgeClass} sd-mono`}>{liveBadgeText}</span>
            )}

            {isNotObserved && (
              <span className="sd-ev-pill is-not_observed">未启用</span>
            )}

            {node.unanchored && (
              <span className="sd-unanchored-pill">动态节点</span>
            )}
          </div>
        </div>

        <div className="sd-card-meta">
          <span className="sd-source-tag sd-mono">{formatSourceBrief(node)}</span>
          {node.docSummary.length > 0 && <span className="sd-doc">{node.docSummary}</span>}
        </div>
      </article>
    </div>
  );
}
