/**
 * JimuBots #266 调用栈分层栈帧卡片组件（apps/stack-doc/StackFrameCard.tsx）：
 * 1. 左侧绘制 6 色可点击垂直缩进轨道，点击任意一层轨道即可折叠该层所属祖先作用域；
 * 2. 卡片直接展示执行语义徽章、四关口序号、真实耗时/证据药丸、源码行号锚点与 AST 抽取 JSDoc 摘要；
 * 3. 内联展开 `Before ➔ After` 参数差异块（支持原始脱敏 JSON 切换，全程无侧边抽屉、无 dangerouslySetInnerHTML）。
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
  readonly onCollapseScope: (scopeId: string) => void;  /** 点击左侧缩进轨道折叠祖先回调 */
  readonly onCopySource: (node: StackDocNode) => void;  /** 点击源码行号锚点复制回调 */
}

/** 6 种缩进轨道颜色 CSS 变量名。 */
const RAIL_VARS: readonly string[] = [
  'var(--rail-0)',
  'var(--rail-1)',
  'var(--rail-2)',
  'var(--rail-3)',
  'var(--rail-4)',
  'var(--rail-5)',
];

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
  const { node, isExpanded, hasVisibleChildren, isMatchHighlight, ancestorIds } = row;
  const [diffOpen, setDiffOpen] = React.useState<boolean>(false);
  const [rawMode, setRawMode] = React.useState<'none' | 'before' | 'after'>('none');

  const hasDiff = stackDocView.hasParamChanges(node);
  const hasRawSnapshots = node.paramsBefore !== null || node.paramsAfter !== null;
  const isNotObserved = node.runtimeEvidence?.status === 'not_observed';
  const durationLabel = formatDuration(node.runtimeEvidence?.durationMs);

  let evidenceLabel = '○ 静态 AST';
  let evidenceClass = 'is-static_ast';
  if (isNotObserved) {
    evidenceLabel = '◌ 未启用 / 未观测';
    evidenceClass = 'is-not_observed';
  }
  if (!isNotObserved && node.evidenceSource === 'runtime_captured') {
    evidenceLabel = `● 真实捕获 ${durationLabel}`.trim();
    evidenceClass = 'is-runtime_captured';
  }
  if (!isNotObserved && node.evidenceSource === 'hybrid_merged') {
    evidenceLabel = `◐ AST+实测 ${durationLabel}`.trim();
    evidenceClass = 'is-hybrid_merged';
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

  const showDiffArea = diffOpen && (hasDiff || hasRawSnapshots);

  return (
    <div className="sd-row" data-node-id={node.id}>
      {ancestorIds.length > 0 && (
        <div className="sd-rails" aria-hidden="false">
          {ancestorIds.map((ancestorId, depthIdx) => {
            const railColor = RAIL_VARS[depthIdx % RAIL_VARS.length];
            return (
              <button
                key={`${node.id}-rail-${String(depthIdx)}`}
                type="button"
                className="sd-rail"
                style={{ ['--rail-color' as string]: railColor }}
                title="点击折叠该层父作用域"
                aria-label={`折叠第 ${String(depthIdx + 1)} 层父作用域`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onCollapseScope(ancestorId);
                }}
              />
            );
          })}
        </div>
      )}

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
              <span className="sd-diff-pill is-add">+{node.diffSummary.added} added</span>
            )}
            {node.diffSummary.changed > 0 && (
              <span className="sd-diff-pill is-chg">~{node.diffSummary.changed} changed</span>
            )}
            {node.diffSummary.removed > 0 && (
              <span className="sd-diff-pill is-rem">-{node.diffSummary.removed} removed</span>
            )}
            {node.diffSummary.redacted > 0 && (
              <span className="sd-diff-pill is-red">🔒 {node.diffSummary.redacted} redacted</span>
            )}

            <span className={`sd-ev-pill ${evidenceClass}`}>{evidenceLabel}</span>

            {node.runtimeEvidence?.status === 'bailed' && (
              <span className="sd-unanchored-pill">⚡ bailed 提前终止</span>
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
              {diffOpen ? '收起参数差异' : '展开 Before ➔ After 参数差异'}
            </button>
          )}
        </div>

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
                  查看原始 paramsBefore
                </button>
                <button
                  type="button"
                  className={rawMode === 'after' ? 'sd-pill is-active' : 'sd-pill'}
                  onClick={() => setRawMode((cur) => (cur === 'after' ? 'none' : 'after'))}
                >
                  查看原始 paramsAfter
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
