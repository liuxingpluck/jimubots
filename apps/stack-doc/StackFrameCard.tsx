/**
 * JimuBots #266 调用栈分层栈帧卡片组件（apps/stack-doc/StackFrameCard.tsx）：
 * 1. 纯净缩进层次（零左侧多层彩色竖线围栏），仅在卡片本体保留单条轻柔状态强调边；
 * 2. 零静态冗余徽章：仅当节点具备真实运行时捕获时，在右侧展示紧凑实测药丸（如 `⚡ 14.2ms` / `⚡ 3 vars` / `❌ err`）；
 * 3. 已捕获节点直接内联展示真实 `before ➔ after` 变量键值，并支持一键展开完整脱敏差异表与原始 JSON。
 */
import * as React from 'react';
import type {
  ParamDiffEntry,
  RedactedJson,
  StackDocExecKind,
  StackDocNode,
} from '../../src/types/StackDoc.ts';
import type { VisibleStackRow } from './StackDocView.ts';
import * as stackDocView from './StackDocView.ts';

/** 栈帧卡片属性。 */
export interface StackFrameCardProps {
  readonly row: VisibleStackRow;                        /** 当前可见行数据 */
  readonly isSelected: boolean;                         /** 键盘或鼠标选中的焦点态 */
  readonly copiedAnchorId: string;                      /** 刚复制完源码锚点的节点 ID */
  readonly onSelect: (nodeId: string) => void;          /** 选中当前节点回调 */
  readonly onToggleExpand: (nodeId: string) => void;    /** 展开/折叠当前节点回调 */
  readonly onCopySource: (node: StackDocNode) => void;  /** 点击源码行号锚点复制回调 */
}

/** 单层缩进像素宽度（上限 10 层防窄屏溢出）。 */
const INDENT_STEP_PX = 20;
const MAX_INDENT_DEPTH = 10;

/**
 * 将执行语义枚举映射为中文标签。
 * @param kind 执行语义分类。
 * @returns 可读中文徽章文案。
 */
function getExecLabel(kind: StackDocExecKind): string {
  if (kind === 'entry') return '入口 entry';
  if (kind === 'seq') return '顺序 seq';
  if (kind === 'parallel') return '并行 parallel';
  if (kind === 'gate') return '串行关口 gate';
  if (kind === 'event') return '广播事件 event';

  return 'Rust 壳层 shell';
}

/**
 * 格式化耗时毫秒数为人类可读文本（`12.4ms` 或 `1.69s`）。
 * @param ms 耗时毫秒数。
 * @returns 紧凑耗时字符串；未知为空串。
 */
function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;

  return `${ms.toFixed(1)}ms`;
}

/**
 * 将脱敏后的 JSON 值格式化为紧凑单行预览。
 * @param val 脱敏后的值。
 * @returns 单行预览字符串。
 */
function formatCompactJson(val: RedactedJson): string {
  if (val === null) return '—';
  if (typeof val === 'string') return JSON.stringify(val);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);

  const text = JSON.stringify(val);
  if (text.length <= 96) return text;

  return `${text.slice(0, 93)}…`;
}

/**
 * 将差异种类映射为紧凑标签。
 * @param kind 参数差异种类。
 * @returns 简短标记文本。
 */
function getDiffKindTag(kind: ParamDiffEntry['kind']): string {
  if (kind === 'added') return '+ 新增';
  if (kind === 'changed') return '~ 变更';
  if (kind === 'removed') return '- 删除';
  if (kind === 'redacted') return '🔒 脱敏';

  return '= 未变';
}

/**
 * 渲染单条调用栈分层文档卡片。
 * @param props 栈帧卡片属性。
 * @returns React 元素。
 */
export function StackFrameCard(props: StackFrameCardProps): React.ReactElement {
  const { row, isSelected, copiedAnchorId } = props;
  const { node, isExpanded, hasVisibleChildren, isMatchHighlight } = row;
  const [diffOpen, setDiffOpen] = React.useState<boolean>(false);
  const [rawMode, setRawMode] = React.useState<'none' | 'before' | 'after'>('none');

  const hasDiff = stackDocView.hasParamChanges(node);
  const hasRawSnapshots = node.paramsBefore !== null || node.paramsAfter !== null;
  const isNotObserved = node.runtimeEvidence?.status === 'not_observed';
  const hasLiveCapture = stackDocView.isCapturedNode(node);
  const durationLabel = formatDuration(node.runtimeEvidence?.durationMs);
  const varCount = hasLiveCapture ? stackDocView.countCapturedVariables(node) : 0;
  const inlineVars = React.useMemo(
    () => (hasLiveCapture ? stackDocView.extractNodeInlineVariables(node) : []),
    [hasLiveCapture, node],
  );

  //M 仅对真实运行时捕获节点构建紧凑右侧状态药丸（纯静态节点保持干净零徽章）。
  let livePillText = '';
  let livePillClass = 'is-live';
  if (hasLiveCapture && node.runtimeEvidence !== null) {
    const st = node.runtimeEvidence.status;
    if (st === 'error' || st === 'aborted') {
      livePillClass = 'is-error';
      livePillText = `❌ ${st === 'error' ? 'err' : 'aborted'}${durationLabel.length > 0 ? ` ${durationLabel}` : ''}`;
    } else if (st === 'bailed') {
      livePillClass = 'is-warn';
      livePillText = `⚡ bailed${durationLabel.length > 0 ? ` ${durationLabel}` : ''}`;
    } else {
      const parts: string[] = [];
      if (durationLabel.length > 0) {
        parts.push(durationLabel);
      }
      if (varCount > 0) {
        parts.push(`${String(varCount)} vars`);
      }
      livePillText = parts.length > 0 ? `⚡ ${parts.join(' · ')}` : '⚡ captured';
    }
  }

  let sourceLabel = node.file;
  if (node.startLine > 0) {
    sourceLabel = `${node.file}:${String(node.startLine)}-${String(node.endLine)}`;
  }
  if (copiedAnchorId === node.id) {
    sourceLabel = `✓ 已复制 ${sourceLabel}`;
  }

  const cardClasses: string[] = ['sd-card'];
  if (isSelected) {
    cardClasses.push('is-selected');
  }
  if (isMatchHighlight) {
    cardClasses.push('is-match');
  }
  if (isNotObserved) {
    cardClasses.push('is-not-observed');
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
  const showDiffArea = diffOpen && (hasDiff || hasRawSnapshots);

  return (
    <div
      className="sd-row"
      data-node-id={node.id}
      style={indentPx > 0 ? { paddingLeft: `${String(indentPx)}px` } : undefined}
    >
      <article
        className={cardClasses.join(' ')}
        onClick={() => props.onSelect(node.id)}
      >
        <div className="sd-card-top">
          <div className="sd-card-left">
            <button
              type="button"
              className={hasVisibleChildren ? 'sd-chevron' : 'sd-chevron is-leaf'}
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

            <span className={`sd-exec-badge sd-exec-${node.execKind}`}>
              {getExecLabel(node.execKind)}
            </span>

            {node.gateOrder !== undefined && (
              <span className="sd-gate-num">关口 {node.gateOrder}</span>
            )}

            <span className="sd-symbol sd-mono">{node.symbol}</span>

            {node.instancePath.length > 0 && (
              <span className="sd-inst-pill sd-mono">@{node.instancePath}</span>
            )}

            {node.repeat !== null && node.instancePath.length === 0 && (
              <span className="sd-repeat-pill">
                ×N（运行时展开{node.repeat.maxHint.length > 0 ? ` · 上限 ${node.repeat.maxHint}` : ''}）
              </span>
            )}
          </div>

          <div className="sd-card-right">
            {node.diffSummary.added > 0 && (
              <span className="sd-diff-pill is-add">+{node.diffSummary.added}</span>
            )}
            {node.diffSummary.changed > 0 && (
              <span className="sd-diff-pill is-chg">~{node.diffSummary.changed}</span>
            )}
            {node.diffSummary.removed > 0 && (
              <span className="sd-diff-pill is-rem">-{node.diffSummary.removed}</span>
            )}
            {node.diffSummary.redacted > 0 && (
              <span className="sd-diff-pill is-red">🔒 {node.diffSummary.redacted}</span>
            )}

            {livePillText.length > 0 && (
              <span className={`sd-ev-pill ${livePillClass} sd-mono`}>{livePillText}</span>
            )}

            {isNotObserved && (
              <span className="sd-ev-pill is-not_observed">◌ 未启用</span>
            )}

            {node.unanchored && (
              <span className="sd-unanchored-pill">⚠ 无静态锚点</span>
            )}
          </div>
        </div>

        <div className="sd-card-meta">
          <button
            type="button"
            className="sd-source-pill sd-mono"
            title="点击复制源码锚点路径"
            onClick={(ev) => {
              ev.stopPropagation();
              props.onCopySource(node);
            }}
          >
            {sourceLabel}
          </button>

          {node.docSummary.length > 0 && <span className="sd-doc">{node.docSummary}</span>}
          {node.docSummary.length === 0 && <span className="sd-doc is-empty">（无文档注释）</span>}

          {(hasDiff || hasRawSnapshots) && (
            <button
              type="button"
              className="sd-diff-toggle"
              onClick={(ev) => {
                ev.stopPropagation();
                setDiffOpen((prev) => !prev);
              }}
            >
              {diffOpen ? '收起 JSON 详情' : '查看 Before ➔ After JSON'}
            </button>
          )}
        </div>

        {hasLiveCapture && inlineVars.length > 0 && (
          <div className="sd-live-vars" onClick={(ev) => ev.stopPropagation()}>
            {inlineVars.map((item) => (
              <span
                key={`${node.id}-var-${item.key}`}
                className={`sd-var-chip is-${item.kind} sd-mono`}
              >
                <span className="sd-var-k">{item.key}</span>
                {item.kind === 'snapshot' && (
                  <span className="sd-var-v">={item.after}</span>
                )}
                {item.kind === 'added' && (
                  <span className="sd-var-after">+{item.after}</span>
                )}
                {item.kind === 'removed' && (
                  <span className="sd-var-before">-{item.before}</span>
                )}
                {item.kind === 'changed' && (
                  <>
                    <span className="sd-var-before">{item.before}</span>
                    <span className="sd-var-arrow">➔</span>
                    <span className="sd-var-after">{item.after}</span>
                  </>
                )}
                {item.kind === 'redacted' && (
                  <span className="sd-var-redacted">🔒 ***REDACTED***</span>
                )}
              </span>
            ))}
          </div>
        )}

        {showDiffArea && (
          <div className="sd-diff-box" onClick={(ev) => ev.stopPropagation()}>
            <div className="sd-diff-head">
              <span>参数差异（SEC-02 先脱敏再比较 · 共 {node.paramDiff.length} 条变化）</span>
              <div className="sd-toolbar-group">
                <button
                  type="button"
                  className={rawMode === 'before' ? 'sd-pill is-active' : 'sd-pill'}
                  onClick={() => setRawMode((cur) => (cur === 'before' ? 'none' : 'before'))}
                >
                  paramsBefore
                </button>
                <button
                  type="button"
                  className={rawMode === 'after' ? 'sd-pill is-active' : 'sd-pill'}
                  onClick={() => setRawMode((cur) => (cur === 'after' ? 'none' : 'after'))}
                >
                  paramsAfter
                </button>
              </div>
            </div>

            {node.paramDiff.length > 0 && (
              <table className="sd-diff-table">
                <tbody>
                  {node.paramDiff.map((entry) => (
                    <tr key={`${node.id}-diff-${entry.path}`}>
                      <td className="sd-diff-path sd-mono">{entry.path}</td>
                      <td className="sd-diff-kind">{getDiffKindTag(entry.kind)}</td>
                      <td className="sd-diff-before sd-mono">
                        {entry.kind === 'redacted' && <span className="sd-diff-redacted">🔒 ***REDACTED***</span>}
                        {entry.kind !== 'redacted' && formatCompactJson(entry.before)}
                      </td>
                      <td className="sd-diff-arrow">➔</td>
                      <td className="sd-diff-after sd-mono">
                        {entry.kind === 'redacted' && <span className="sd-diff-redacted">🔒 ***REDACTED***</span>}
                        {entry.kind !== 'redacted' && formatCompactJson(entry.after)}
                        {entry.truncated && <span className="sd-warn-pill"> …已截断</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {node.paramDiff.length === 0 && (
              <div className="sd-raw-pre">本次前后参数快照未检测到键值差异（unchanged={node.diffSummary.unchanged}）。</div>
            )}

            {rawMode === 'before' && (
              <pre className="sd-raw-pre sd-mono">{JSON.stringify(node.paramsBefore, null, 2)}</pre>
            )}
            {rawMode === 'after' && (
              <pre className="sd-raw-pre sd-mono">{JSON.stringify(node.paramsAfter, null, 2)}</pre>
            )}
          </div>
        )}
      </article>
    </div>
  );
}
